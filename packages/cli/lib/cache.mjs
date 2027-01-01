/**
 * Local content-addressed task computation cache (`.nulweld/cache`) for `@nulweld/cli`.
 * Deterministically hashes project inputs, transitive dependency files, global config,
 * Node runtime version, and task options; atomically stores & restores logs and `outputs`.
 * Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { CLI_PACKAGE_DIR, CLI_PACKAGES_DIR } from './constants.mjs';
import {
  assertSafeOutDir,
  isPathInside,
  readNulweldConfig,
  resolveWorkspacePackageFile,
  sha256Hex,
  toPosix,
  validateSafeDiskPath,
  walkFiles,
} from './utils.mjs';
import { extractImportSpecifiers } from './lexer.mjs';
import { findOwningProject, sameDiskPath } from './workspace.mjs';
import { GLYPHS, createStyler, getNulweldVersion } from './terminal.mjs';

const HASH_IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  '.nulweld',
  'coverage',
  '.verify-dist',
  '.verify-vendor',
]);

const GLOBAL_INPUT_FILES = [
  'nulweld.json',
  'nulweld.lock.json',
  'nulweld.lint.mjs',
  'package.json',
  'tsconfig.json',
];
const VALID_CACHE_HASH_RE = /^[0-9a-f]{64}$/i;
const AUDIT_HASH_IGNORE_DIRS = new Set([
  '.git',
  'dist',
  '.nulweld',
  'coverage',
  '.verify-dist',
  '.verify-vendor',
]);
const TRANSIENT_FS_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const SLEEP_WAIT_ARRAY =
  typeof SharedArrayBuffer === 'function' && typeof Atomics?.wait === 'function'
    ? new Int32Array(new SharedArrayBuffer(4))
    : null;

function sleepSyncMs(delayMs) {
  if (SLEEP_WAIT_ARRAY) {
    Atomics.wait(SLEEP_WAIT_ARRAY, 0, 0, delayMs);
  } else {
    const until = Date.now() + delayMs;
    while (Date.now() < until) { /* short bounded fallback wait */ }
  }
}

function renameSyncWithRetry(fromPath, toPath, { maxRetries = 5, baseDelayMs = 15, shouldRetry = null } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(fromPath, toPath);
      return;
    } catch (err) {
      const code = err?.code;
      if (
        TRANSIENT_FS_RETRY_CODES.has(code) &&
        attempt < maxRetries &&
        (!shouldRetry || shouldRetry(err, attempt))
      ) {
        sleepSyncMs(baseDelayMs * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

function readFileSyncWithRetry(filePath, encoding = undefined, { maxRetries = 4, baseDelayMs = 15 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return encoding !== undefined ? fs.readFileSync(filePath, encoding) : fs.readFileSync(filePath);
    } catch (err) {
      const code = err?.code;
      if (TRANSIENT_FS_RETRY_CODES.has(code) && attempt < maxRetries) {
        sleepSyncMs(baseDelayMs * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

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

function computeCliFingerprint(workspaceRoot = null) {
  const h = crypto.createHash('sha256');
  h.update(`v:${getNulweldVersion()}\0`);
  if (fs.existsSync(CLI_PACKAGE_DIR)) {
    const cliFiles = walkFiles(CLI_PACKAGE_DIR, HASH_IGNORE_DIRS).sort();
    for (const file of cliFiles) {
      const rel = toPosix(path.relative(CLI_PACKAGE_DIR, file));
      h.update(`C:${rel}\0`);
      try {
        h.update(readFileSyncWithRetry(file));
      } catch {}
      h.update('\0');
    }
  }
  const decoratorCompilerPath = resolveWorkspacePackageFile(workspaceRoot, 'server', 'decorator-compiler.mjs');
  if (decoratorCompilerPath && fs.existsSync(decoratorCompilerPath)) {
    h.update('D:packages/server/decorator-compiler.mjs\0');
    try {
      h.update(readFileSyncWithRetry(decoratorCompilerPath));
    } catch {}
    h.update('\0');
  }
  return h.digest('hex');
}

function normalizeIgnoreKey(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function hashDirectoryInto(
  hasher,
  baseDir,
  rootDir,
  { includeAuditAnomalies = false, exclude = null, ignorePaths = new Set(), collectedFiles = null } = {}
) {
  if (!baseDir || !fs.existsSync(baseDir)) return;
  const normIgnorePaths =
    ignorePaths && ignorePaths.size > 0
      ? new Set([...ignorePaths].map((p) => normalizeIgnoreKey(p)))
      : null;

  if (!includeAuditAnomalies) {
    const entriesToHash = [];
    let realRootDir = path.resolve(rootDir);
    try {
      realRootDir = fs.realpathSync(rootDir);
    } catch {}
    const activeRealDirs = new Set();
    try {
      activeRealDirs.add(fs.realpathSync(baseDir));
    } catch {
      activeRealDirs.add(path.resolve(baseDir));
    }

    function walkNormal(dir) {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (HASH_IGNORE_DIRS.has(entry.name) || entry.name.startsWith('.verify-')) continue;
        const full = path.join(dir, entry.name);
        if (normIgnorePaths && normIgnorePaths.has(normalizeIgnoreKey(full))) continue;
        if (isExcludedHashPath(rootDir, full, exclude)) continue;
        const rel = toPosix(path.relative(rootDir, full));

        if (entry.isSymbolicLink()) {
          let linkTarget = '<unreadable>';
          let targetContent = null;
          let targetDir = null;
          try {
            linkTarget = fs.readlinkSync(full);
            const realTarget = fs.realpathSync(full);
            if (isPathInside(realRootDir, realTarget) || isPathInside(rootDir, realTarget)) {
              const st = fs.statSync(realTarget);
              if (st.isFile()) {
                if (!/\.(db|db-wal|db-shm|sqlite|sqlite3|sqlite-wal|sqlite-shm|log)$/i.test(entry.name)) {
                  targetContent = fs.readFileSync(realTarget);
                  if (collectedFiles) collectedFiles.push(full);
                }
              } else if (st.isDirectory() && !activeRealDirs.has(realTarget)) {
                targetDir = realTarget;
              }
            }
          } catch {}
          entriesToHash.push({ kind: 'symlink', rel, linkTarget, targetContent });
          if (targetDir) {
            activeRealDirs.add(targetDir);
            try {
              walkNormal(full);
            } finally {
              activeRealDirs.delete(targetDir);
            }
          }
          continue;
        }

        if (entry.isDirectory()) {
          let realSub = null;
          try {
            realSub = fs.realpathSync(full);
            if (activeRealDirs.has(realSub)) continue;
          } catch {}
          if (realSub) activeRealDirs.add(realSub);
          try {
            walkNormal(full);
          } finally {
            if (realSub) activeRealDirs.delete(realSub);
          }
        } else if (entry.isFile()) {
          if (/\.(db|db-wal|db-shm|sqlite|sqlite3|sqlite-wal|sqlite-shm|log)$/i.test(entry.name)) continue;
          entriesToHash.push({ kind: 'file', rel, full });
          if (collectedFiles) collectedFiles.push(full);
        }
      }
    }

    walkNormal(baseDir);
    for (const item of entriesToHash) {
      if (item.kind === 'symlink') {
        hasher.update(`L:${item.rel}->${item.linkTarget}\0`);
        if (item.targetContent) {
          hasher.update(item.targetContent);
          hasher.update('\0');
        }
      } else {
        hasher.update(`F:${item.rel}\0`);
        hasher.update(fs.readFileSync(item.full));
        hasher.update('\0');
      }
    }
    return;
  }

  // Audit-aware directory hashing: record forbidden `node_modules` entries and symlinks
  // (including readable symlink target contents and intra-workspace symlinked directory trees)
  // so adding/modifying them always invalidates cache.
  const entriesToHash = [];
  let realRootDir = path.resolve(rootDir);
  try {
    realRootDir = fs.realpathSync(rootDir);
  } catch {}
  const activeRealDirs = new Set();
  try {
    activeRealDirs.add(fs.realpathSync(baseDir));
  } catch {
    activeRealDirs.add(path.resolve(baseDir));
  }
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
      if (normIgnorePaths && normIgnorePaths.has(normalizeIgnoreKey(full))) continue;
      const rel = toPosix(path.relative(rootDir, full));
      if (entry.isSymbolicLink()) {
        let linkTarget = '<unreadable>';
        let targetContent = null;
        let targetDir = null;
        try {
          linkTarget = fs.readlinkSync(full);
          const realTarget = fs.realpathSync(full);
          const st = fs.statSync(realTarget);
          if (st.isFile()) {
            targetContent = fs.readFileSync(realTarget);
          } else if (
            st.isDirectory() &&
            entry.name.toLowerCase() !== 'node_modules' &&
            isPathInside(realRootDir, realTarget) &&
            !activeRealDirs.has(realTarget)
          ) {
            targetDir = realTarget;
          }
        } catch {}
        entriesToHash.push({ kind: 'symlink', rel, linkTarget, targetContent });
        if (targetDir) {
          activeRealDirs.add(targetDir);
          try {
            walkAudit(full);
          } finally {
            activeRealDirs.delete(targetDir);
          }
        }
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') {
          entriesToHash.push({ kind: 'node_modules', rel });
          continue;
        }
        let realSub = null;
        try {
          realSub = fs.realpathSync(full);
          if (activeRealDirs.has(realSub)) continue;
        } catch {}
        if (realSub) activeRealDirs.add(realSub);
        try {
          walkAudit(full);
        } finally {
          if (realSub) activeRealDirs.delete(realSub);
        }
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
  const probeExts = ['.tsx', '.ts', '.js', '.mjs', '.jsx', '.mts', '.cjs'];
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
      const cleanSpec = s.specifier.split(/[?#]/, 1)[0];
      if (!cleanSpec) continue;
      const isTrailingSlash = cleanSpec.endsWith('/');
      const base = path.resolve(path.dirname(cur), cleanSpec);
      let hit = null;
      if (!isTrailingSlash && fs.existsSync(base) && fs.statSync(base).isFile()) {
        hit = base;
      } else {
        if (!isTrailingSlash) {
          for (const pExt of probeExts) {
            if (fs.existsSync(base + pExt) && fs.statSync(base + pExt).isFile()) {
              hit = base + pExt;
              break;
            }
          }
        }
        if (!hit && fs.existsSync(base) && fs.statSync(base).isDirectory()) {
          for (const pExt of probeExts) {
            const idxCand = path.join(base, 'index' + pExt);
            if (fs.existsSync(idxCand) && fs.statSync(idxCand).isFile()) {
              hit = idxCand;
              break;
            }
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
  const cliFingerprint = computeCliFingerprint(workspace.rootDir);

  hasher.update(
    `nulweld-cache-v2\0${process.platform}\0${process.arch}\0${process.versions.node}\0${process.env.NODE_ENV ?? ''}\0${cliFingerprint}\0`
  );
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

  // Project + transitive dependency project files (excluding task's own declared outputs)
  const includeAuditAnomalies = targetName === 'audit';
  const ignorePaths = workspace.distDir ? new Set([path.resolve(workspace.distDir)]) : new Set();
  const outputRelPaths = [];
  if (Array.isArray(target?.outputs)) {
    for (const relOut of target.outputs) {
      if (typeof relOut === 'string' && relOut.trim()) {
        outputRelPaths.push(relOut.trim());
        ignorePaths.add(path.resolve(workspace.rootDir, relOut.trim()));
      }
    }
  }
  if (typeof cliOptions?.out === 'string' && cliOptions.out.trim()) {
    const absCliOut = path.resolve(workspace.rootDir, cliOptions.out.trim());
    ignorePaths.add(absCliOut);
    if (isPathInside(workspace.rootDir, absCliOut)) {
      outputRelPaths.push(toPosix(path.relative(workspace.rootDir, absCliOut)));
    }
  }

  const relevantSet = new Set(collectTransitiveProjectNames(graph, projectName));
  const extraDirsMap = new Map(); // normKey -> absDir
  const addExtraDir = (dirPath) => {
    if (!dirPath || !fs.existsSync(dirPath)) return;
    try {
      if (!fs.statSync(dirPath).isDirectory()) return;
    } catch {
      return;
    }
    const resolved = path.resolve(dirPath);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (!extraDirsMap.has(key)) extraDirsMap.set(key, resolved);
  };

  // Include client build inputs (`api` / `apiProject`, `clientProject`, external `ssrEntry`,
  // root `vendor/`, and `nulweld.json`-enqueued `/packages/*`) for `nulweld:build` and full-stack `nulweld:build-server`.
  const mergedBuildOpts =
    target?.executor === 'nulweld:build' || target?.executor === 'nulweld:build-server'
      ? { ...(target.options || {}), ...(cliOptions || {}) }
      : null;
  const isClientBuild = target?.executor === 'nulweld:build';
  const isFullstackServerBuild =
    target?.executor === 'nulweld:build-server' &&
    typeof mergedBuildOpts?.clientProject === 'string' &&
    Boolean(mergedBuildOpts.clientProject.trim());

  if (isClientBuild || isFullstackServerBuild) {
    const mergedOpts = mergedBuildOpts;
    const clientProj = isFullstackServerBuild
      ? workspace.projects?.[mergedOpts.clientProject.trim()] || null
      : workspace.projects?.[projectName] || null;
    const appDir = isClientBuild && mergedOpts.dir
      ? path.resolve(workspace.rootDir, mergedOpts.dir)
      : clientProj?.rootDir || workspace.rootDir;

    if (isFullstackServerBuild && clientProj) {
      for (const name of collectTransitiveProjectNames(graph, clientProj.name)) {
        relevantSet.add(name);
      }
      const effectiveMinify =
        mergedOpts.minify !== undefined
          ? Boolean(mergedOpts.minify)
          : Boolean(clientProj.targets?.build?.options?.minify);
      hasher.update(`clientMinify:${effectiveMinify}\0`);
    }

    if (isClientBuild) {
      if (typeof mergedOpts.apiProject === 'string' && mergedOpts.apiProject && workspace.projects?.[mergedOpts.apiProject]) {
        for (const name of collectTransitiveProjectNames(graph, mergedOpts.apiProject)) {
          relevantSet.add(name);
        }
      } else if (typeof mergedOpts.api === 'string' && mergedOpts.api.trim()) {
        const absApi = validateSafeDiskPath(workspace.rootDir, path.resolve(workspace.rootDir, mergedOpts.api.trim()));
        if (absApi && fs.existsSync(absApi)) {
          const apiDir = fs.statSync(absApi).isFile() ? path.dirname(absApi) : absApi;
          addExtraDir(apiDir);
        }
      }
    }

    // Hash standalone `ssrEntry` if it resides outside `appDir`
    if (typeof mergedOpts.ssrEntry === 'string' && mergedOpts.ssrEntry.trim()) {
      const rawSsr = mergedOpts.ssrEntry.trim();
      const fromWs = path.resolve(workspace.rootDir, rawSsr);
      const fromApp = path.resolve(appDir, rawSsr);
      const candidate = fs.existsSync(fromWs) ? fromWs : (fs.existsSync(fromApp) ? fromApp : fromWs);
      const absSsr = validateSafeDiskPath(workspace.rootDir, candidate);
      if (absSsr && fs.existsSync(absSsr) && !isPathInside(appDir, absSsr)) {
        const owner = workspace.isWorkspace ? findOwningProject(workspace, absSsr) : null;
        if (owner) {
          for (const name of collectTransitiveProjectNames(graph, owner.name)) {
            relevantSet.add(name);
          }
        } else if (fs.statSync(absSsr).isFile()) {
          const ssrDir = path.dirname(absSsr);
          if (path.resolve(ssrDir) === path.resolve(workspace.rootDir)) {
            hasher.update(`SSR:${toPosix(path.relative(workspace.rootDir, absSsr))}\0`);
            hasher.update(fs.readFileSync(absSsr));
            hasher.update('\0');
          } else {
            addExtraDir(ssrDir);
          }
        } else {
          addExtraDir(absSsr);
        }
      }
    }

    // Hash workspace `<rootDir>/vendor/` when present (vendored assets referenced via `/vendor/*`)
    const rootVendorDir = path.join(workspace.rootDir, 'vendor');
    if (fs.existsSync(rootVendorDir)) {
      addExtraDir(rootVendorDir);
    }

    // Hash `nulweld.json`-enqueued `/packages/*` targets (e.g. `@nulweld/styles/` -> `/packages/styles/`)
    const { config: buildCfg } = readNulweldConfig(appDir, workspace.rootDir);
    const packagesDir = fs.existsSync(path.join(appDir, 'packages'))
      ? path.join(appDir, 'packages')
      : workspace.packagesDir && fs.existsSync(workspace.packagesDir)
        ? workspace.packagesDir
        : fs.existsSync(path.join(workspace.rootDir, 'packages'))
          ? path.join(workspace.rootDir, 'packages')
          : CLI_PACKAGES_DIR;
    const cfgImports = buildCfg?.imports && typeof buildCfg.imports === 'object' ? buildCfg.imports : {};
    const libsDir = workspace.libsDir || path.join(workspace.rootDir, 'libs');
    for (const rawTarget of Object.values(cfgImports)) {
      if (typeof rawTarget !== 'string') continue;
      const trimmed = rawTarget.trim();
      if (!trimmed || /^(?:https?:|data:|\/\/)/i.test(trimmed)) continue;
      const clean = path.posix.normalize(trimmed.startsWith('/') ? trimmed : '/' + trimmed);
      let absTarget = null;
      let isLibsTarget = false;
      if (clean.startsWith('/packages/')) {
        const subRel = clean.slice('/packages/'.length).replace(/\/+$/, '');
        if (!subRel) continue;
        absTarget = validateSafeDiskPath(packagesDir, path.resolve(packagesDir, subRel));
      } else if (clean.startsWith('/libs/')) {
        const subRel = clean.slice('/libs/'.length).replace(/\/+$/, '');
        if (!subRel) continue;
        absTarget = validateSafeDiskPath(libsDir, path.resolve(libsDir, subRel));
        isLibsTarget = true;
      } else {
        continue;
      }
      if (!absTarget || !fs.existsSync(absTarget)) continue;
      const owner = workspace.isWorkspace ? findOwningProject(workspace, absTarget) : null;
      if (owner) {
        if (isLibsTarget && owner.runtime === 'node') continue;
        for (const name of collectTransitiveProjectNames(graph, owner.name)) {
          relevantSet.add(name);
        }
      } else {
        const targetDir = fs.statSync(absTarget).isDirectory() ? absTarget : path.dirname(absTarget);
        addExtraDir(targetDir);
      }
    }
  }

  const relevantProjects = [...relevantSet].sort();
  for (const pName of relevantProjects) {
    const proj = workspace.projects[pName];
    if (!proj) continue;
    hashDirectoryInto(hasher, proj.rootDir, workspace.rootDir, {
      includeAuditAnomalies,
      exclude: outputRelPaths,
      ignorePaths,
    });

    // Include explicit external test directories and transitive local test helpers when hashing a `test` target
    if (targetName === 'test' && pName === projectName) {
      const testOpts = proj.targets?.test?.options;
      const testDirs = Array.isArray(testOpts?.testDirs)
        ? testOpts.testDirs
        : typeof testOpts?.testDir === 'string'
          ? [testOpts.testDir]
          : [];
      const testDirSeedFiles = [];
      for (const relTestDir of testDirs) {
        if (typeof relTestDir !== 'string' || !relTestDir.trim()) continue;
        const absTestDir = validateSafeDiskPath(workspace.rootDir, path.resolve(workspace.rootDir, relTestDir.trim()));
        if (absTestDir) {
          hashDirectoryInto(hasher, absTestDir, workspace.rootDir, {
            exclude: testOpts?.exclude,
            ignorePaths,
            collectedFiles: testDirSeedFiles,
          });
        }
      }
      const seedFiles = [...testDirSeedFiles];
      if (Array.isArray(testOpts?.files)) {
        for (const relFile of [...testOpts.files].sort()) {
          if (typeof relFile !== 'string' || !relFile.trim()) continue;
          const absFile = validateSafeDiskPath(workspace.rootDir, path.resolve(workspace.rootDir, relFile.trim()));
          if (absFile && fs.existsSync(absFile) && fs.statSync(absFile).isFile()) {
            seedFiles.push(absFile);
          }
        }
      }
      if (seedFiles.length > 0) {
        const testFilesWithHelpers = collectLocalTestHelperFiles(workspace.rootDir, seedFiles);
        const alreadyHashedFromTestDirs = new Set(testDirSeedFiles.map((f) => path.resolve(f)));
        for (const absFile of testFilesWithHelpers) {
          if (alreadyHashedFromTestDirs.has(path.resolve(absFile))) continue;
          hasher.update(`TF:${toPosix(path.relative(workspace.rootDir, absFile))}\0`);
          hasher.update(fs.readFileSync(absFile));
          hasher.update('\0');
        }
      }
    }
  }

  const extraDirs = [...extraDirsMap.values()].sort();
  for (const extraDir of extraDirs) {
    const labelRoot = isPathInside(workspace.rootDir, extraDir) ? workspace.rootDir : path.dirname(extraDir);
    hashDirectoryInto(hasher, extraDir, labelRoot, {
      includeAuditAnomalies: false,
      exclude: outputRelPaths,
      ignorePaths,
    });
  }

  return hasher.digest('hex');
}

function copyTree(srcDir, destDir, boundaryRoot = null) {
  const realBoundary = boundaryRoot ? fs.realpathSync(path.resolve(boundaryRoot)) : null;
  const srcLstat = fs.lstatSync(srcDir);
  if (srcLstat.isSymbolicLink() || !srcLstat.isDirectory()) {
    throw new Error(`Refusing to copy symbolic link or non-directory in cache: ${srcDir}`);
  }
  if (realBoundary) {
    const realSrc = fs.realpathSync(srcDir);
    if (!isPathInside(realBoundary, realSrc)) {
      throw new Error(`Refusing to copy cache path outside boundary: ${srcDir}`);
    }
  }
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const st = fs.lstatSync(srcPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to cache or restore symbolic link: ${srcPath}`);
    }
    if (st.isDirectory()) {
      copyTree(srcPath, destPath, boundaryRoot);
    } else if (st.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

export function readCacheEntry(workspace, hash) {
  if (!workspace?.cache?.enabled || typeof hash !== 'string' || !VALID_CACHE_HASH_RE.test(hash)) {
    return null;
  }
  const cacheDir = getCacheDir(workspace);
  const entryDir = validateSafeDiskPath(cacheDir, path.join(cacheDir, hash));
  if (!entryDir || !fs.existsSync(entryDir)) return null;

  const metaPath = path.join(entryDir, 'meta.json');
  if (!fs.existsSync(metaPath)) return null;

  try {
    const meta = JSON.parse(readFileSyncWithRetry(metaPath, 'utf8'));
    const stdout = fs.existsSync(path.join(entryDir, 'stdout.log'))
      ? readFileSyncWithRetry(path.join(entryDir, 'stdout.log'), 'utf8')
      : '';
    const stderr = fs.existsSync(path.join(entryDir, 'stderr.log'))
      ? readFileSyncWithRetry(path.join(entryDir, 'stderr.log'), 'utf8')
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
  const gitDir = path.join(workspace.rootDir, '.git');
  if (isPathInside(gitDir, safePath) || isPathInside(safePath, gitDir)) {
    throw new Error(`Refusing unsafe cache output path "${relOut}" overlapping .git directory.`);
  }

  const guarded = [workspace.rootDir, cacheDir, gitDir, ...protectedDirs].filter(Boolean);
  assertSafeOutDir(safePath, guarded);

  // Reject any cache output path overlapping any workspace project's rootDir or sourceRootDir
  // unless explicitly located inside `workspace.distDir`.
  const insideDist = Boolean(workspace.distDir && isPathInside(workspace.distDir, safePath));
  if (!insideDist && Array.isArray(workspace.projectList)) {
    for (const proj of workspace.projectList) {
      for (const projDir of [proj.rootDir, proj.sourceRootDir]) {
        if (!projDir) continue;
        if (isPathInside(projDir, safePath) || isPathInside(safePath, projDir)) {
          throw new Error(
            `Refusing unsafe cache output path "${relOut}" because it overlaps project "${proj.name}" directory "${proj.rootRel}".`
          );
        }
      }
    }
  }

  return safePath;
}

export function restoreCacheOutputs(workspace, entry, outputs = [], { protectedDirs = [] } = {}) {
  if (!entry || !Array.isArray(outputs) || outputs.length === 0) return true;
  const outputsBase = path.join(entry.entryDir, 'outputs');
  if (!fs.existsSync(outputsBase)) return false;

  let realOutputsBase;
  try {
    const baseLstat = fs.lstatSync(outputsBase);
    if (baseLstat.isSymbolicLink() || !baseLstat.isDirectory()) return false;
    realOutputsBase = fs.realpathSync(outputsBase);
  } catch {
    return false;
  }

  // Validate all destination paths and verify every cached output exists (without symlinks) BEFORE mutating disk
  const plan = [];
  for (const relOut of outputs) {
    const safeDest = assertSafeCacheOutputPath(workspace, relOut, protectedDirs);
    const key = sha256Hex(toPosix(relOut)).slice(0, 16);
    const cachedPath = path.join(outputsBase, key);
    let stat;
    try {
      stat = fs.lstatSync(cachedPath);
    } catch {
      return false;
    }
    if (stat.isSymbolicLink()) return false;
    try {
      const realCached = fs.realpathSync(cachedPath);
      if (!isPathInside(realOutputsBase, realCached)) return false;
    } catch {
      return false;
    }
    plan.push({ safeDest, cachedPath, stat });
  }

  // Stage every restored output in a sibling temp path (validating every nested file/symlink)
  // BEFORE replacing any `safeDest` so mid-copy failure never leaves destination directories wiped.
  const staged = [];
  const cleanupStaged = () => {
    for (const item of staged) {
      if (item.stagePath && fs.existsSync(item.stagePath)) {
        try { fs.rmSync(item.stagePath, { recursive: true, force: true }); } catch {}
      }
    }
  };

  for (const { safeDest, cachedPath, stat } of plan) {
    const parentDir = path.dirname(safeDest);
    fs.mkdirSync(parentDir, { recursive: true });
    const stagePath = path.join(
      parentDir,
      `.nulweld-restore-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
    );
    staged.push({ safeDest, stagePath });
    try {
      if (stat.isDirectory()) {
        copyTree(cachedPath, stagePath, realOutputsBase);
      } else if (stat.isFile()) {
        fs.copyFileSync(cachedPath, stagePath);
      } else {
        cleanupStaged();
        return false;
      }
    } catch {
      cleanupStaged();
      return false;
    }
  }

  // Atomically swap each validated staged output into place.
  // Keep every backup until the entire swap loop succeeds so any mid-loop error rolls back
  // all previously swapped entries in reverse order before deleting remaining staged temps.
  const swapped = [];
  const rollbackSwapped = () => {
    for (let idx = swapped.length - 1; idx >= 0; idx--) {
      const entry = swapped[idx];
      if (entry.placed) {
        try {
          if (fs.existsSync(entry.safeDest)) {
            fs.rmSync(entry.safeDest, { recursive: true, force: true });
          }
        } catch {}
      }
      if (entry.backupPath && fs.existsSync(entry.backupPath) && !fs.existsSync(entry.safeDest)) {
        try {
          renameSyncWithRetry(entry.backupPath, entry.safeDest);
        } catch {}
      }
    }
  };

  for (const item of staged) {
    const { safeDest, stagePath } = item;
    let backupPath = null;
    if (fs.existsSync(safeDest)) {
      backupPath = path.join(
        path.dirname(safeDest),
        `.nulweld-backup-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
      );
      try {
        renameSyncWithRetry(safeDest, backupPath);
      } catch {
        rollbackSwapped();
        cleanupStaged();
        return false;
      }
    }
    const swapEntry = { safeDest, backupPath, placed: false };
    swapped.push(swapEntry);
    try {
      renameSyncWithRetry(stagePath, safeDest);
      item.stagePath = null;
      swapEntry.placed = true;
    } catch {
      rollbackSwapped();
      cleanupStaged();
      return false;
    }
  }

  for (const entry of swapped) {
    if (entry.backupPath) {
      try { fs.rmSync(entry.backupPath, { recursive: true, force: true }); } catch {}
    }
  }

  return true;
}

function isCompleteCacheEntry(entryDir, outputs) {
  const metaPath = path.join(entryDir, 'meta.json');
  if (!fs.existsSync(metaPath)) return false;
  try {
    const parsed = JSON.parse(readFileSyncWithRetry(metaPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  } catch {
    return false;
  }
  return hasAllCachedOutputs(entryDir, outputs);
}

function hasAllCachedOutputs(entryDir, outputs) {
  if (!Array.isArray(outputs) || outputs.length === 0) return true;
  const outputsBase = path.join(entryDir, 'outputs');
  if (!fs.existsSync(outputsBase)) return false;
  for (const relOut of outputs) {
    const key = sha256Hex(toPosix(relOut)).slice(0, 16);
    if (!fs.existsSync(path.join(outputsBase, key))) return false;
  }
  return true;
}

function sweepStaleCacheTemps(cacheDir, maxAgeMs = 5 * 60 * 1000) {
  try {
    const now = Date.now();
    for (const entry of fs.readdirSync(cacheDir, { withFileTypes: true })) {
      if (!entry.name.startsWith('.tmp-') && !entry.name.startsWith('.stale-')) continue;
      const full = path.join(cacheDir, entry.name);
      try {
        const st = fs.lstatSync(full);
        if (now - st.mtimeMs > maxAgeMs) {
          fs.rmSync(full, { recursive: true, force: true });
        }
      } catch {}
    }
  } catch {}
}

export function writeCacheEntry(
  workspace,
  hash,
  { meta = {}, stdout = '', stderr = '', outputs = [], protectedDirs = [] }
) {
  if (!workspace?.cache?.enabled || typeof hash !== 'string' || !VALID_CACHE_HASH_RE.test(hash)) {
    return false;
  }
  const cacheDir = getCacheDir(workspace);
  fs.mkdirSync(cacheDir, { recursive: true });
  sweepStaleCacheTemps(cacheDir);

  const finalDir = validateSafeDiskPath(cacheDir, path.join(cacheDir, hash));
  if (!finalDir) return false;

  // Validate all output paths up front so unsafe outputs (`"."`, `".nulweld"`, `.git`, project root) are rejected cleanly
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

    if (validatedOutputs.length > 0) {
      const outputsBase = path.join(tmpDir, 'outputs');
      fs.mkdirSync(outputsBase, { recursive: true });
      const realWorkspaceRoot = fs.realpathSync(workspace.rootDir);
      for (const { relOut, safeSrc } of validatedOutputs) {
        let stat;
        try {
          stat = fs.lstatSync(safeSrc);
        } catch {
          // Missing declared output -> refuse to publish an incomplete cache entry
          fs.rmSync(tmpDir, { recursive: true, force: true });
          return false;
        }
        if (stat.isSymbolicLink()) {
          fs.rmSync(tmpDir, { recursive: true, force: true });
          return false;
        }
        const realSrc = fs.realpathSync(safeSrc);
        if (!isPathInside(realWorkspaceRoot, realSrc)) {
          fs.rmSync(tmpDir, { recursive: true, force: true });
          return false;
        }
        const key = sha256Hex(toPosix(relOut)).slice(0, 16);
        const dest = path.join(outputsBase, key);
        if (stat.isDirectory()) {
          copyTree(safeSrc, dest, realWorkspaceRoot);
        } else if (stat.isFile()) {
          fs.copyFileSync(safeSrc, dest);
        } else {
          fs.rmSync(tmpDir, { recursive: true, force: true });
          return false;
        }
      }
    }

    fs.writeFileSync(
      path.join(tmpDir, 'meta.json'),
      JSON.stringify({ ...meta, hash, cachedAt: new Date().toISOString() }, null, 2) + '\n',
      'utf8'
    );
    fs.writeFileSync(path.join(tmpDir, 'stdout.log'), String(stdout || ''), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'stderr.log'), String(stderr || ''), 'utf8');

    // Content-addressed lock-free atomic publish:
    // Never pre-delete `finalDir` (would race concurrent writers/readers). Rename directly;
    // on collision, keep complete entries intact or atomically swap incomplete leftovers aside.
    if (isCompleteCacheEntry(finalDir, outputs)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return true;
    }

    try {
      renameSyncWithRetry(tmpDir, finalDir, {
        // On Windows, renaming over an existing directory raises EPERM/EACCES rather than EEXIST/ENOTEMPTY.
        // Only treat EPERM/EACCES as a transient lock to retry directly when `finalDir` does not yet exist;
        // if `finalDir` already exists, break immediately into the collision/stale-swap handler below.
        shouldRetry: (err) => err?.code === 'EBUSY' || !fs.existsSync(finalDir),
      });
      return true;
    } catch (renameErr) {
      if (isCompleteCacheEntry(finalDir, outputs)) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        return true;
      }
      const code = renameErr?.code;
      const isCollision =
        code === 'EEXIST' ||
        code === 'ENOTEMPTY' ||
        code === 'EISDIR' ||
        ((code === 'EPERM' || code === 'EACCES') && fs.existsSync(finalDir));
      if (isCollision) {
        const staleDir = path.join(
          cacheDir,
          `.stale-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
        );
        let movedStale = false;
        try {
          renameSyncWithRetry(finalDir, staleDir);
          movedStale = true;
        } catch (staleErr) {
          if (isCompleteCacheEntry(finalDir, outputs)) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
            return true;
          }
          if (staleErr?.code !== 'ENOENT') {
            throw renameErr;
          }
        }
        try {
          renameSyncWithRetry(tmpDir, finalDir, {
            shouldRetry: (err) => err?.code === 'EBUSY' || !fs.existsSync(finalDir),
          });
          return true;
        } catch {
          if (isCompleteCacheEntry(finalDir, outputs)) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
            return true;
          }
          throw renameErr;
        } finally {
          if (movedStale) {
            try { fs.rmSync(staleDir, { recursive: true, force: true }); } catch {}
          }
        }
      }
      throw renameErr;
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
