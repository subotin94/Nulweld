/**
 * Local content-addressed task computation cache (`.nulweld/cache`) for `@nulweld/cli`.
 * Deterministically hashes project inputs, transitive dependency files, global config,
 * Node runtime version, and task options; atomically stores & restores logs and `outputs`.
 * Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  assertSafeOutDir,
  isPathInside,
  sha256Hex,
  toPosix,
  validateSafeDiskPath,
  walkFiles,
} from './utils.mjs';
import { extractImportSpecifiers } from './lexer.mjs';
import { sameDiskPath } from './workspace.mjs';
import { GLYPHS, createStyler } from './terminal.mjs';

const HASH_IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  '.nulweld',
  'coverage',
  '.verify-dist',
  '.verify-vendor',
]);

const GLOBAL_INPUT_FILES = ['nulweld.json', 'nulweld.lint.mjs', 'package.json', 'tsconfig.json'];
const AUDIT_HASH_IGNORE_DIRS = new Set([
  '.git',
  'dist',
  '.nulweld',
  'coverage',
  '.verify-dist',
  '.verify-vendor',
]);

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function getCacheDir(workspace) {
  const rel = workspace?.cache?.dir || '.nulweld/cache';
  const resolved = validateSafeDiskPath(workspace.rootDir, path.resolve(workspace.rootDir, rel));
  if (!resolved) {
    throw new Error(`Unsafe workspace cache directory "${rel}" escapes workspace root.`);
  }
  return resolved;
}

function isExcludedHashPath(rootDir, absFile, excludeList) {
  if (!Array.isArray(excludeList) || excludeList.length === 0) return false;
  for (const relExcl of excludeList) {
    if (typeof relExcl !== 'string' || !relExcl.trim()) continue;
    const absExcl = path.resolve(rootDir, relExcl.trim());
    if (sameDiskPath(absExcl, absFile) || isPathInside(absExcl, absFile)) return true;
  }
  return false;
}

function hashDirectoryInto(
  hasher,
  baseDir,
  rootDir,
  { includeAuditAnomalies = false, exclude = null, ignorePaths = new Set() } = {}
) {
  if (!baseDir || !fs.existsSync(baseDir)) return;

  if (!includeAuditAnomalies) {
    const files = walkFiles(baseDir, HASH_IGNORE_DIRS, ignorePaths).sort();
    for (const file of files) {
      if (isExcludedHashPath(rootDir, file, exclude)) continue;
      const base = path.basename(file);
      if (/\.(db|db-wal|db-shm|sqlite|sqlite3|sqlite-wal|sqlite-shm|log)$/i.test(base)) continue;
      const rel = toPosix(path.relative(rootDir, file));
      hasher.update(`F:${rel}\0`);
      hasher.update(fs.readFileSync(file));
      hasher.update('\0');
    }
    return;
  }

  // Audit-aware directory hashing: record forbidden `node_modules` entries and symlinks
  // (including readable symlink target contents) so adding/modifying them always invalidates cache.
  const entriesToHash = [];
  function walkAudit(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (AUDIT_HASH_IGNORE_DIRS.has(entry.name) || entry.name.startsWith('.verify-')) continue;
      const full = path.join(dir, entry.name);
      if (ignorePaths.size > 0 && ignorePaths.has(path.resolve(full))) continue;
      const rel = toPosix(path.relative(rootDir, full));
      if (entry.isSymbolicLink()) {
        let linkTarget = '<unreadable>';
        let targetContent = null;
        try {
          linkTarget = fs.readlinkSync(full);
          const realTarget = fs.realpathSync(full);
          if (fs.statSync(realTarget).isFile()) {
            targetContent = fs.readFileSync(realTarget);
          }
        } catch {}
        entriesToHash.push({ kind: 'symlink', rel, linkTarget, targetContent });
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') {
          entriesToHash.push({ kind: 'node_modules', rel });
          continue;
        }
        walkAudit(full);
      } else if (entry.isFile()) {
        if (/\.(db|db-wal|db-shm|sqlite|sqlite3|sqlite-wal|sqlite-shm|log)$/i.test(entry.name)) continue;
        entriesToHash.push({ kind: 'file', rel, full });
      }
    }
  }

  walkAudit(baseDir);
  for (const item of entriesToHash) {
    if (item.kind === 'symlink') {
      hasher.update(`L:${item.rel}->${item.linkTarget}\0`);
      if (item.targetContent) {
        hasher.update(item.targetContent);
        hasher.update('\0');
      }
    } else if (item.kind === 'node_modules') {
      hasher.update(`NM:${item.rel}\0`);
    } else {
      hasher.update(`F:${item.rel}\0`);
      hasher.update(fs.readFileSync(item.full));
      hasher.update('\0');
    }
  }
}

function collectLocalTestHelperFiles(rootDir, seedFiles) {
  const seen = new Set();
  const queue = [];
  for (const abs of seedFiles) {
    const norm = path.resolve(abs);
    if (!seen.has(norm)) {
      seen.add(norm);
      queue.push(norm);
    }
  }
  const probeExts = ['.ts', '.tsx', '.js', '.mjs', '.jsx', '.mts', '.cjs'];
  while (queue.length > 0) {
    const cur = queue.shift();
    const ext = path.extname(cur).toLowerCase();
    if (!['.js', '.mjs', '.cjs', '.ts', '.mts', '.tsx', '.jsx'].includes(ext)) continue;
    let source;
    try {
      source = fs.readFileSync(cur, 'utf8');
    } catch {
      continue;
    }
    let specs;
    try {
      specs = extractImportSpecifiers(source);
    } catch {
      continue;
    }
    for (const s of specs) {
      if (!s.specifier || (!s.specifier.startsWith('./') && !s.specifier.startsWith('../'))) continue;
      const base = path.resolve(path.dirname(cur), s.specifier);
      let hit = null;
      if (fs.existsSync(base) && fs.statSync(base).isFile()) {
        hit = base;
      } else {
        for (const pExt of probeExts) {
          if (fs.existsSync(base + pExt) && fs.statSync(base + pExt).isFile()) {
            hit = base + pExt;
            break;
          }
        }
      }
      if (!hit) continue;
      const safeHit = validateSafeDiskPath(rootDir, hit);
      if (safeHit && !seen.has(safeHit)) {
        seen.add(safeHit);
        queue.push(safeHit);
      }
    }
  }
  return [...seen].sort();
}

function collectTransitiveProjectNames(graph, startProject) {
  const visited = new Set();
  const stack = [startProject];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (visited.has(cur)) continue;
    visited.add(cur);
    const deps = graph?.dependencies?.[cur];
    if (deps) {
      for (const d of deps) {
        if (!visited.has(d)) stack.push(d);
      }
    }
  }
  return [...visited].sort();
}

/**
 * Computes a deterministic SHA-256 cache key for `<projectName>:<targetName>`.
 */
export function computeTaskHash(workspace, graph, { projectName, targetName, target, cliOptions = {} }) {
  const hasher = crypto.createHash('sha256');
  const nodeMajorMinor = process.versions.node.split('.').slice(0, 2).join('.');

  hasher.update(`nulweld-cache-v1\0${process.platform}\0${nodeMajorMinor}\0`);
  hasher.update(`task:${projectName}:${targetName}\0`);
  hasher.update(`target:${stableStringify(target)}\0`);
  hasher.update(`cli:${stableStringify(cliOptions)}\0`);

  // Global workspace inputs
  for (const globalRel of GLOBAL_INPUT_FILES) {
    const full = path.join(workspace.rootDir, globalRel);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      hasher.update(`G:${globalRel}\0`);
      hasher.update(fs.readFileSync(full));
      hasher.update('\0');
    }
  }

  // Project + transitive dependency project files
  const includeAuditAnomalies = targetName === 'audit';
  const ignorePaths = workspace.distDir ? new Set([path.resolve(workspace.distDir)]) : new Set();
  const relevantProjects = collectTransitiveProjectNames(graph, projectName);
  for (const pName of relevantProjects) {
    const proj = workspace.projects[pName];
    if (!proj) continue;
    hashDirectoryInto(hasher, proj.rootDir, workspace.rootDir, { includeAuditAnomalies, ignorePaths });

    // Include explicit external test directories and local test helpers when hashing a `test` target
    if (targetName === 'test' && pName === projectName) {
      const testOpts = proj.targets?.test?.options;
      const testDirs = Array.isArray(testOpts?.testDirs)
        ? testOpts.testDirs
        : typeof testOpts?.testDir === 'string'
          ? [testOpts.testDir]
          : [];
      for (const relTestDir of testDirs) {
        const absTestDir = validateSafeDiskPath(workspace.rootDir, path.resolve(workspace.rootDir, relTestDir));
        if (absTestDir) {
          hashDirectoryInto(hasher, absTestDir, workspace.rootDir, { exclude: testOpts?.exclude, ignorePaths });
        }
      }
      if (Array.isArray(testOpts?.files)) {
        const seedFiles = [];
        for (const relFile of [...testOpts.files].sort()) {
          const absFile = validateSafeDiskPath(workspace.rootDir, path.resolve(workspace.rootDir, relFile));
          if (absFile && fs.existsSync(absFile) && fs.statSync(absFile).isFile()) {
            seedFiles.push(absFile);
          }
        }
        const testFilesWithHelpers = collectLocalTestHelperFiles(workspace.rootDir, seedFiles);
        for (const absFile of testFilesWithHelpers) {
          hasher.update(`TF:${toPosix(path.relative(workspace.rootDir, absFile))}\0`);
          hasher.update(fs.readFileSync(absFile));
          hasher.update('\0');
        }
      }
    }
  }

  return hasher.digest('hex');
}

function copyTree(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyTree(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

export function readCacheEntry(workspace, hash) {
  if (!workspace?.cache?.enabled || !hash) return null;
  const cacheDir = getCacheDir(workspace);
  const entryDir = validateSafeDiskPath(cacheDir, path.join(cacheDir, hash));
  if (!entryDir || !fs.existsSync(entryDir)) return null;

  const metaPath = path.join(entryDir, 'meta.json');
  if (!fs.existsSync(metaPath)) return null;

  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const stdout = fs.existsSync(path.join(entryDir, 'stdout.log'))
      ? fs.readFileSync(path.join(entryDir, 'stdout.log'), 'utf8')
      : '';
    const stderr = fs.existsSync(path.join(entryDir, 'stderr.log'))
      ? fs.readFileSync(path.join(entryDir, 'stderr.log'), 'utf8')
      : '';
    return { entryDir, meta, stdout, stderr };
  } catch {
    return null;
  }
}

function assertSafeCacheOutputPath(workspace, relOut, protectedDirs = []) {
  if (typeof relOut !== 'string' || !relOut.trim()) {
    throw new Error(`Refusing empty or invalid cache output path "${relOut}".`);
  }
  const cacheDir = getCacheDir(workspace);
  const safePath = validateSafeDiskPath(workspace.rootDir, path.resolve(workspace.rootDir, relOut.trim()));
  if (!safePath) {
    throw new Error(`Refusing unsafe cache output path "${relOut}" outside workspace root.`);
  }
  if (isPathInside(cacheDir, safePath)) {
    throw new Error(`Refusing unsafe cache output path "${relOut}" inside cache directory.`);
  }
  const guarded = [workspace.rootDir, cacheDir, ...protectedDirs].filter(Boolean);
  assertSafeOutDir(safePath, guarded);
  return safePath;
}

export function restoreCacheOutputs(workspace, entry, outputs = [], { protectedDirs = [] } = {}) {
  if (!entry || !Array.isArray(outputs) || outputs.length === 0) return true;
  const outputsBase = path.join(entry.entryDir, 'outputs');
  if (!fs.existsSync(outputsBase)) return false;

  // Validate all destination paths and verify every cached output exists BEFORE mutating disk
  const plan = [];
  for (const relOut of outputs) {
    const safeDest = assertSafeCacheOutputPath(workspace, relOut, protectedDirs);
    const key = sha256Hex(toPosix(relOut)).slice(0, 16);
    const cachedPath = path.join(outputsBase, key);
    if (!fs.existsSync(cachedPath)) return false;
    const stat = fs.statSync(cachedPath);
    plan.push({ safeDest, cachedPath, stat });
  }

  for (const { safeDest, cachedPath, stat } of plan) {
    fs.rmSync(safeDest, { recursive: true, force: true });
    if (stat.isDirectory()) {
      copyTree(cachedPath, safeDest);
    } else if (stat.isFile()) {
      fs.mkdirSync(path.dirname(safeDest), { recursive: true });
      fs.copyFileSync(cachedPath, safeDest);
    }
  }

  return true;
}

export function writeCacheEntry(
  workspace,
  hash,
  { meta = {}, stdout = '', stderr = '', outputs = [], protectedDirs = [] }
) {
  if (!workspace?.cache?.enabled || !hash) return false;
  const cacheDir = getCacheDir(workspace);
  fs.mkdirSync(cacheDir, { recursive: true });

  const finalDir = validateSafeDiskPath(cacheDir, path.join(cacheDir, hash));
  if (!finalDir) return false;

  // Validate all output paths up front so unsafe outputs (`"."`, `".nulweld"`, project root) are rejected cleanly
  const validatedOutputs = [];
  if (Array.isArray(outputs) && outputs.length > 0) {
    for (const relOut of outputs) {
      const safeSrc = assertSafeCacheOutputPath(workspace, relOut, protectedDirs);
      validatedOutputs.push({ relOut, safeSrc });
    }
  }

  const tmpDir = path.join(cacheDir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'meta.json'),
      JSON.stringify({ ...meta, hash, cachedAt: new Date().toISOString() }, null, 2) + '\n',
      'utf8'
    );
    fs.writeFileSync(path.join(tmpDir, 'stdout.log'), String(stdout || ''), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'stderr.log'), String(stderr || ''), 'utf8');

    if (validatedOutputs.length > 0) {
      const outputsBase = path.join(tmpDir, 'outputs');
      fs.mkdirSync(outputsBase, { recursive: true });
      for (const { relOut, safeSrc } of validatedOutputs) {
        if (!fs.existsSync(safeSrc)) continue;
        const key = sha256Hex(toPosix(relOut)).slice(0, 16);
        const dest = path.join(outputsBase, key);
        const stat = fs.statSync(safeSrc);
        if (stat.isDirectory()) {
          copyTree(safeSrc, dest);
        } else if (stat.isFile()) {
          fs.copyFileSync(safeSrc, dest);
        }
      }
    }

    // Content-addressed publishing: never delete an already-valid entry out from under concurrent readers.
    if (fs.existsSync(path.join(finalDir, 'meta.json'))) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return true;
    }

    try {
      fs.renameSync(tmpDir, finalDir);
      return true;
    } catch {
      if (fs.existsSync(path.join(finalDir, 'meta.json'))) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        return true;
      }
      // Replace partial/corrupt leftover directory and retry once
      fs.rmSync(finalDir, { recursive: true, force: true });
      fs.renameSync(tmpDir, finalDir);
      return true;
    }
  } catch {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
    return false;
  }
}

export function resetCache(workspace, { silent = false } = {}) {
  const cacheDir = getCacheDir(workspace);
  const existed = fs.existsSync(cacheDir);
  if (existed) {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
  if (!silent) {
    const c = createStyler();
    const rel = toPosix(path.relative(workspace.rootDir, cacheDir));
    console.log(
      existed
        ? `\n  ${c.green(GLYPHS.ok)} Nulweld cache cleared ${c.dim(`(${rel})`)}\n`
        : `\n  ${c.cyan(GLYPHS.info)} Nulweld cache already empty ${c.dim(`(${rel})`)}\n`,
    );
  }
  return { cleared: existed, cacheDir };
}
