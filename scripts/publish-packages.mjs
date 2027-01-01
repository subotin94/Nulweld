#!/usr/bin/env node
/**
 * Zero-dependency release & npm publish orchestrator for Nulweld.
 *
 * Features:
 * - Lockstep version bumping (`--bump <x.y.z>`) across root manifests, all 12 `@nulweld/*`
 *   packages (including `@nulweld/*` peerDependencies ranges), and unscoped npm wrappers.
 * - Pre-publish manifest verification (`publishConfig.access === 'public'`, `LICENSE`, `repository`,
 *   `homepage`, `bugs`, `engines.node >= 24.0.0`, zero external deps, zero install scripts).
 * - Stages every package via `scripts/pack-packages.mjs` so source relative `../` imports are
 *   rewritten cleanly into canonical `@nulweld/*` bare specifiers.
 * - Real end-to-end `.tgz` consumer smoke test: runs `npm pack` on every staged package, installs
 *   all tarballs into an isolated temp directory, runs `create-nulweld` & `nulweld`, builds frontend
 *   + backend against `node_modules/@nulweld/*`, runs `audit --allow-nulweld-npm`, and imports
 *   every published runtime package natively via Node ESM.
 * - Publishes in strict topological dependency order (`--publish [--tag <tag>] [--provenance] [--skip-existing]`).
 *
 * Usage:
 *   node scripts/publish-packages.mjs --dry-run
 *   node scripts/publish-packages.mjs --smoke-only
 *   node scripts/publish-packages.mjs --bump 0.2.0
 *   node scripts/publish-packages.mjs --publish [--tag latest|next] [--provenance] [--otp 123456] [--skip-existing] [--registry <url>] [--no-wrappers]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { packPackages } from './pack-packages.mjs';
import { generateLlmsTxt } from './generate-llms-txt.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..');

/**
 * Exact topological publish order (leaves first, wrappers last) so every peer
 * exists on npm before dependents publish.
 */
export const TOPOLOGICAL_PUBLISH_ORDER = Object.freeze([
  // Wave 1: zero-peer leaves
  '@nulweld/web',
  '@nulweld/schema',
  '@nulweld/styles',
  // Wave 2: runtime plugins & ORM
  '@nulweld/router',
  '@nulweld/i18n',
  '@nulweld/http',
  '@nulweld/components',
  '@nulweld/orm',
  // Wave 3: backend kernel
  '@nulweld/server',
  // Wave 4: panels & CLI
  '@nulweld/devtools',
  '@nulweld/admin',
  '@nulweld/cli',
  // Wave 5: unscoped ergonomics wrappers
  'nulweld',
  'create-nulweld',
]);

const SEMVER_PRERELEASE =
  '(?:-(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)(?:\\.(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*))*)?';
const SEMVER_BUILD = '(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?';
export const SEMVER_RE = new RegExp(
  `^(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)${SEMVER_PRERELEASE}${SEMVER_BUILD}$`,
);
const DIST_TAG_RE = /^[A-Za-z0-9._-]+$/;
const OTP_RE = /^\d{6,8}$/;
const WIN_CMD_META_RE = /[&|<>^%!"\r\n\0]/;
const REGISTRY_UNSAFE_RE = /[\s\x00-\x1f\x7f&|<>^%!"'`$();\\]/;
const FORBIDDEN_SCRIPTS = new Set([
  'preinstall',
  'install',
  'postinstall',
  'preprepare',
  'prepare',
  'postprepare',
  'prepublish',
  'prepublishOnly',
]);
const FORBIDDEN_DEP_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'bundledDependencies',
  'bundleDependencies',
  'overrides',
];

function isMinimumNode24Range(range) {
  if (typeof range !== 'string') return false;
  const trimmed = range.trim();
  const match = /^(?:>=|\^)\s*(\d+)(?:\.\d+(?:\.\d+)?)?$/.exec(trimmed);
  if (!match) return false;
  return Number(match[1]) >= 24;
}

/**
 * Strictly validate an npm dist-tag (`--tag`).
 * @param {string} tag
 * @returns {string}
 */
export function validateDistTag(tag) {
  if (typeof tag !== 'string' || !tag || tag.startsWith('-') || !DIST_TAG_RE.test(tag)) {
    throw new Error(
      `Invalid --tag "${tag}": expected alphanumeric characters, '.', '_', or '-' (not starting with '-').`,
    );
  }
  return tag;
}

/**
 * Strictly validate an npm one-time password (`--otp`).
 * @param {string} otp
 * @returns {string}
 */
export function validateOtp(otp) {
  if (typeof otp !== 'string' || !OTP_RE.test(otp)) {
    throw new Error('Invalid --otp: expected a 6-8 digit numeric code.');
  }
  return otp;
}

/**
 * Redact sensitive CLI flag values (`--otp <val>` / `--otp=<val>`) before printing or throwing.
 * @param {string[]} args
 * @returns {string[]}
 */
export function redactSensitiveArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const str = String(args[i]);
    if (str === '--otp') {
      out.push('--otp');
      if (i + 1 < args.length) {
        out.push('******');
        i++;
      }
    } else if (str.startsWith('--otp=')) {
      out.push('--otp=******');
    } else {
      out.push(str);
    }
  }
  return out;
}

/**
 * Strictly validate an npm registry URL (`--registry`).
 * Rejects non-http(s) schemes, embedded credentials, whitespace, control characters, and shell metacharacters.
 * @param {string} rawUrl
 * @returns {string}
 */
export function validateRegistryUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl || REGISTRY_UNSAFE_RE.test(rawUrl)) {
    throw new Error(
      'Invalid --registry URL: expected a clean http:// or https:// URL without whitespace, control, or shell characters.',
    );
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid --registry URL: malformed URL.');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new Error('Invalid --registry URL: protocol must be http: or https: with a valid hostname.');
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      'Invalid --registry URL: embedded credentials (username/password) are forbidden. Configure npm auth tokens via .npmrc instead.',
    );
  }
  return rawUrl;
}

/**
 * Refuse invoking Windows `cmd.exe` (`shell: true`) if any argument contains cmd metacharacters or whitespace.
 * @param {string[]} args
 */
export function assertSafeWindowsShellArgs(args) {
  for (let i = 0; i < args.length; i++) {
    const str = String(args[i]);
    if (WIN_CMD_META_RE.test(str) || /\s/.test(str)) {
      const displayArg =
        (i > 0 && String(args[i - 1]) === '--otp') || str.startsWith('--otp=')
          ? '--otp ******'
          : str;
      throw new Error(
        `Refusing to invoke npm with shell: true because argument "${displayArg}" contains unsafe Windows cmd metacharacters or whitespace. ` +
          'Ensure Node/npm-cli.js is discoverable (or set npm_execpath) so npm runs with shell: false.',
      );
    }
  }
}

/**
 * Require a clean git working tree (`git status --porcelain`) before publishing to npm.
 * @param {string} [rootDir]
 */
export function assertCleanGitWorkingTree(rootDir = DEFAULT_ROOT_DIR) {
  const res = spawnSync('git', ['status', '--porcelain'], {
    cwd: rootDir,
    encoding: 'utf8',
  });
  if (res.error) {
    throw new Error(`Failed to verify git working tree cleanliness before --publish: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(
      `Failed to verify git working tree cleanliness before --publish (git exited ${res.status}): ${(res.stderr || res.stdout || '').trim()}`,
    );
  }
  const dirty = String(res.stdout || '').trim();
  if (dirty) {
    const preview = dirty.split(/\r?\n/).slice(0, 10).join('\n  ');
    throw new Error(
      `Refusing to --publish from a dirty git working tree. Commit or stash changes first (or pass --allow-dirty to override):\n  ${preview}`,
    );
  }
}

function isRegularFile(filePath) {
  try {
    return Boolean(filePath) && fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Locate Node's bundled `npm-cli.js` (via `npm_execpath`, `execPath`, or `PATH`-adjacent
 * Volta/Scoop/fnm/nvm-windows layouts) so we can execute `npm` via `process.execPath`
 * with `shell: false` safely across Windows, macOS, and Linux.
 *
 * @param {{ env?: Record<string, string | undefined>, execPath?: string, platform?: string }} [options]
 */
export function resolveNpmInvoker({
  env = process.env,
  execPath = process.execPath,
  platform = process.platform,
} = {}) {
  // 1. Direct `npm_execpath` when pointing to a JS npm CLI script (not yarn/pnpm/corepack)
  const rawNpmExecPath = env?.npm_execpath;
  if (typeof rawNpmExecPath === 'string' && rawNpmExecPath.trim()) {
    const npmExecPath = rawNpmExecPath.trim();
    if (
      /\.(?:m?js|cjs)$/i.test(npmExecPath) &&
      !/\b(?:yarn|pnpm|corepack)\b/i.test(path.basename(npmExecPath)) &&
      isRegularFile(npmExecPath)
    ) {
      return { command: execPath, prefixArgs: [npmExecPath], useShell: false };
    }
  }

  // 2. Sibling of `execPath` and its realpath (handles shims/symlinks)
  const execDirs = [];
  const pushUniqueDir = (dir) => {
    if (!dir) return;
    const norm = platform === 'win32' ? dir.toLowerCase() : dir;
    if (!execDirs.some((d) => (platform === 'win32' ? d.toLowerCase() : d) === norm)) {
      execDirs.push(dir);
    }
  };
  pushUniqueDir(path.dirname(execPath));
  try {
    pushUniqueDir(path.dirname(fs.realpathSync(execPath)));
  } catch {}

  for (const dir of execDirs) {
    const candidates = [
      path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      path.resolve(dir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      path.resolve(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ];
    for (const cand of candidates) {
      if (isRegularFile(cand)) {
        return { command: execPath, prefixArgs: [cand], useShell: false };
      }
    }
  }

  // 3. PATH-adjacent `node_modules/npm/bin/npm-cli.js` (Volta, Scoop, fnm, nvm-windows, Homebrew)
  const rawPath = env?.PATH ?? env?.Path ?? '';
  if (typeof rawPath === 'string' && rawPath) {
    const delim = platform === 'win32' ? ';' : ':';
    const seenPathDirs = new Set();
    for (const segment of rawPath.split(delim)) {
      const dir = segment.trim().replace(/^"(.*)"$/, '$1');
      if (!dir) continue;
      const key = platform === 'win32' ? dir.toLowerCase() : dir;
      if (seenPathDirs.has(key)) continue;
      seenPathDirs.add(key);

      const probeDirs = [dir];
      const npmShim = path.join(dir, platform === 'win32' ? 'npm.cmd' : 'npm');
      if (isRegularFile(npmShim)) {
        try {
          const realShimDir = path.dirname(fs.realpathSync(npmShim));
          if (realShimDir && realShimDir !== dir) probeDirs.push(realShimDir);
        } catch {}
      }

      for (const probeDir of probeDirs) {
        const candidates = [
          path.join(probeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
          path.resolve(probeDir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
          path.resolve(probeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        ];
        for (const cand of candidates) {
          if (isRegularFile(cand)) {
            return { command: execPath, prefixArgs: [cand], useShell: false };
          }
        }
      }
    }
  }

  return {
    command: platform === 'win32' ? 'npm.cmd' : 'npm',
    prefixArgs: [],
    useShell: platform === 'win32',
  };
}

function runNpm(args, { cwd, env = process.env, stdio = 'pipe' } = {}) {
  const invoker = resolveNpmInvoker({ env });
  const fullArgs = [...invoker.prefixArgs, ...args];
  if (invoker.useShell) {
    assertSafeWindowsShellArgs(fullArgs);
  }
  const res = spawnSync(invoker.command, fullArgs, {
    cwd,
    env,
    encoding: 'utf8',
    stdio,
    shell: invoker.useShell,
  });
  if (res.error) {
    throw new Error(`Failed to spawn npm ${redactSensitiveArgs(args).join(' ')}: ${res.error.message}`);
  }
  return res;
}

/**
 * Two-phase atomic lockstep version bump for `version` and every `@nulweld/*` `peerDependencies`
 * range (`^<version>`) across root `package.json`, `nulweld.json`, `packages/*\/package.json`,
 * and `npm/*\/package.json`. Parses and serializes every manifest in memory before writing any file.
 */
export function bumpWorkspaceVersions(newVersion, { rootDir = DEFAULT_ROOT_DIR, silent = false } = {}) {
  if (typeof newVersion !== 'string' || !SEMVER_RE.test(newVersion.trim())) {
    throw new Error(`Invalid semver version "${newVersion}". Expected e.g. "0.2.0" or "0.2.0-rc.1".`);
  }
  const version = newVersion.trim();
  const peerRange = `^${version}`;
  const resolvedRoot = path.resolve(rootDir);
  /** @type {Array<{ filePath: string, relPath: string, content: string }>} */
  const plannedWrites = [];

  // Phase 1: Read, parse, update, and serialize all manifests in memory (fail before touching disk)
  const stageJsonUpdate = (filePath, updater) => {
    if (!fs.existsSync(filePath)) return;
    const raw = fs.readFileSync(filePath, 'utf8');
    let data;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Failed to parse JSON manifest "${filePath}": ${err.message}`);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error(`Invalid JSON object in manifest "${filePath}".`);
    }
    updater(data);
    plannedWrites.push({
      filePath,
      relPath: path.relative(resolvedRoot, filePath).split(path.sep).join('/'),
      content: JSON.stringify(data, null, 2) + '\n',
    });
  };

  stageJsonUpdate(path.join(resolvedRoot, 'package.json'), (pkg) => {
    pkg.version = version;
  });
  stageJsonUpdate(path.join(resolvedRoot, 'nulweld.json'), (cfg) => {
    cfg.version = version;
  });
  stageJsonUpdate(path.join(resolvedRoot, 'plugins', 'nulweld', 'plugin.json'), (plugin) => {
    plugin.version = version;
  });
  stageJsonUpdate(path.join(resolvedRoot, 'plugins', 'nulweld', '.claude-plugin', 'plugin.json'), (plugin) => {
    plugin.version = version;
  });

  const lstatIfExists = (targetPath) => {
    try {
      return fs.lstatSync(targetPath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        return null;
      }
      throw err;
    }
  };

  // Keep apps/demo/version.ts (consumed by site header, i18n, SEO JSON-LD & components showcase) in lockstep.
  // Validate apps/, apps/demo/, and apps/demo/{version.ts,llms.txt,llms-full.txt} in Phase 1 so symlinked
  // ancestors or non-regular targets fail cleanly before Phase 2 mutates any manifest on disk.
  const appsDir = path.join(resolvedRoot, 'apps');
  const demoDir = path.join(appsDir, 'demo');
  const demoVersionPath = path.join(demoDir, 'version.ts');
  let hasDemoDir = false;

  const appsStat = lstatIfExists(appsDir);
  if (appsStat) {
    if (appsStat.isSymbolicLink()) {
      throw new Error(`Refusing to update demo files through symlinked path: ${appsDir}`);
    }
    if (appsStat.isDirectory()) {
      const demoStat = lstatIfExists(demoDir);
      if (demoStat) {
        if (demoStat.isSymbolicLink()) {
          throw new Error(`Refusing to update demo files through symlinked path: ${demoDir}`);
        }
        if (demoStat.isDirectory()) {
          hasDemoDir = true;
          const versionStat = lstatIfExists(demoVersionPath);
          if (versionStat) {
            if (versionStat.isSymbolicLink()) {
              throw new Error(`Refusing to update symlinked demo version file: ${demoVersionPath}`);
            }
            if (!versionStat.isFile()) {
              throw new Error(`Refusing to update non-regular demo version path: ${demoVersionPath}`);
            }
            plannedWrites.push({
              filePath: demoVersionPath,
              relPath: path.relative(resolvedRoot, demoVersionPath).split(path.sep).join('/'),
              content: `export const NULWELD_VERSION = '${version}';\n`,
            });
          }
          for (const llmsFile of [path.join(demoDir, 'llms.txt'), path.join(demoDir, 'llms-full.txt')]) {
            const llmsStat = lstatIfExists(llmsFile);
            if (!llmsStat) continue;
            if (llmsStat.isSymbolicLink()) {
              throw new Error(`Refusing to update symlinked llms output file: ${llmsFile}`);
            }
            if (!llmsStat.isFile()) {
              throw new Error(`Refusing to update non-regular llms output path: ${llmsFile}`);
            }
          }
        }
      }
    }
  }

  // Keep the runtime `VERSION` constant (`@nulweld/web`, reported by the official plugins) in lockstep.
  const coreVersionPath = path.join(resolvedRoot, 'packages', 'core', 'version.js');
  const coreVersionStat = lstatIfExists(coreVersionPath);
  if (coreVersionStat) {
    for (const ancestor of [path.join(resolvedRoot, 'packages'), path.join(resolvedRoot, 'packages', 'core')]) {
      if (lstatIfExists(ancestor)?.isSymbolicLink()) {
        throw new Error(`Refusing to update the core version file through symlinked path: ${ancestor}`);
      }
    }
    if (coreVersionStat.isSymbolicLink() || !coreVersionStat.isFile()) {
      throw new Error(`Refusing to update symlinked or non-regular core version file: ${coreVersionPath}`);
    }
    const currentSource = fs.readFileSync(coreVersionPath, 'utf8');
    const versionLineRe = /^export const VERSION = '[^']*';$/m;
    if (!versionLineRe.test(currentSource)) {
      throw new Error(`Cannot find "export const VERSION = '...';" in ${coreVersionPath}.`);
    }
    plannedWrites.push({
      filePath: coreVersionPath,
      relPath: path.relative(resolvedRoot, coreVersionPath).split(path.sep).join('/'),
      content: currentSource.replace(versionLineRe, `export const VERSION = '${version}';`),
    });
  }

  for (const parent of ['packages', 'npm']) {
    const parentDir = path.join(resolvedRoot, parent);
    if (!fs.existsSync(parentDir) || !fs.statSync(parentDir).isDirectory()) continue;
    const entries = fs
      .readdirSync(parentDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const manifestPath = path.join(parentDir, entry.name, 'package.json');
      stageJsonUpdate(manifestPath, (pkg) => {
        pkg.version = version;
        if (pkg.peerDependencies && typeof pkg.peerDependencies === 'object') {
          for (const peerName of Object.keys(pkg.peerDependencies)) {
            if (peerName.startsWith('@nulweld/')) {
              pkg.peerDependencies[peerName] = peerRange;
            }
          }
        }
      });
    }
  }

  // Phase 2: Atomic temp-file write + rename for every validated manifest
  const updatedFiles = [];
  for (const item of plannedWrites) {
    const tmpPath = `${item.filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      fs.writeFileSync(tmpPath, item.content, 'utf8');
      fs.renameSync(tmpPath, item.filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
      throw err;
    }
    updatedFiles.push(item.relPath);
  }

  // Keep apps/demo/llms.txt & llms-full.txt in lockstep with root package.json version
  if (hasDemoDir) {
    const llmsRes = generateLlmsTxt({ rootDir: resolvedRoot, outDir: demoDir, silent: true });
    updatedFiles.push(
      path.relative(resolvedRoot, llmsRes.llmsPath).split(path.sep).join('/'),
      path.relative(resolvedRoot, llmsRes.llmsFullPath).split(path.sep).join('/'),
    );
  }

  if (!silent) {
    console.log(`\nBumped ${updatedFiles.length} manifests to v${version} (peer range ${peerRange}):`);
    for (const f of updatedFiles) console.log(`  - ${f}`);
    console.log('');
  }
  return { version, peerRange, updatedFiles };
}

/**
 * Validate publish readiness of every staged package manifest & files.
 */
export function validatePublishablePackages(stagedRecords) {
  const errors = [];
  const versions = new Set();

  for (const rec of stagedRecords) {
    const manifestPath = path.join(rec.outDir, 'package.json');
    if (!fs.existsSync(manifestPath)) {
      errors.push(`${rec.name}: missing staged package.json`);
      continue;
    }
    const pkg = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    versions.add(pkg.version);

    if (pkg.private === true) {
      errors.push(`${rec.name}: package.json has "private": true`);
    }
    if (pkg.publishConfig?.access !== 'public') {
      errors.push(`${rec.name}: missing "publishConfig": { "access": "public" }`);
    }
    if (!pkg.license) {
      errors.push(`${rec.name}: missing "license"`);
    }
    if (!pkg.repository?.url) {
      errors.push(`${rec.name}: missing "repository.url"`);
    }
    if (!pkg.homepage) {
      errors.push(`${rec.name}: missing "homepage"`);
    }
    if (!pkg.bugs?.url) {
      errors.push(`${rec.name}: missing "bugs.url"`);
    }
    if (!fs.existsSync(path.join(rec.outDir, 'LICENSE')) && !fs.existsSync(path.join(rec.outDir, 'LICENSE.md'))) {
      errors.push(`${rec.name}: missing LICENSE file in staged output`);
    }
    if (!fs.existsSync(path.join(rec.outDir, 'README.md'))) {
      errors.push(`${rec.name}: missing README.md file in staged output`);
    }
    const nodeEngineRange = pkg.engines && typeof pkg.engines === 'object' ? pkg.engines.node : undefined;
    if (!isMinimumNode24Range(nodeEngineRange)) {
      errors.push(`${rec.name}: "engines.node" must require >= 24.0.0 (got ${JSON.stringify(nodeEngineRange)})`);
    }
    for (const depField of FORBIDDEN_DEP_FIELDS) {
      const val = pkg[depField];
      if (val === true) {
        errors.push(`${rec.name}: forbidden "${depField}": true in staged manifest`);
      } else if (Array.isArray(val) && val.length > 0) {
        errors.push(`${rec.name}: non-empty "${depField}" in staged manifest`);
      } else if (val && typeof val === 'object' && Object.keys(val).length > 0) {
        errors.push(`${rec.name}: non-empty "${depField}" in staged manifest`);
      }
    }
    if (pkg.pnpm && typeof pkg.pnpm === 'object' && !Array.isArray(pkg.pnpm)) {
      const pnpmOverrides = pkg.pnpm.overrides;
      if (
        pnpmOverrides &&
        typeof pnpmOverrides === 'object' &&
        !Array.isArray(pnpmOverrides) &&
        Object.keys(pnpmOverrides).length > 0
      ) {
        errors.push(`${rec.name}: non-empty "pnpm.overrides" in staged manifest`);
      }
    }
    for (const s of Object.keys(pkg.scripts || {})) {
      if (FORBIDDEN_SCRIPTS.has(s)) {
        errors.push(`${rec.name}: forbidden lifecycle script "${s}"`);
      }
    }
    if (pkg.peerDependencies && typeof pkg.peerDependencies === 'object') {
      const expectedPeer = `^${pkg.version}`;
      for (const [peer, range] of Object.entries(pkg.peerDependencies)) {
        if (!peer.startsWith('@nulweld/')) {
          errors.push(`${rec.name}: external peerDependency "${peer}" is not allowed`);
        } else if (range !== expectedPeer) {
          errors.push(`${rec.name}: peerDependency "${peer}" range "${range}" is out of lockstep with version "${pkg.version}" (expected "${expectedPeer}")`);
        }
      }
    }
  }

  if (versions.size > 1) {
    errors.push(`Packages are not lockstep-versioned (found versions: ${[...versions].join(', ')})`);
  }

  return {
    ok: errors.length === 0,
    version: [...versions][0] || null,
    errors,
  };
}

/**
 * Sort staged packages in exact topological publish order.
 */
export function sortForPublish(stagedRecords, onlySet = null) {
  const byName = new Map(stagedRecords.map((r) => [r.name, r]));
  if (onlySet !== null && onlySet !== undefined) {
    const requested = [...onlySet];
    if (requested.length === 0) {
      throw new Error('--only requires at least one package name.');
    }
    const unknown = requested.filter((name) => !byName.has(name));
    if (unknown.length > 0) {
      throw new Error(
        `Unknown package name(s) in --only: ${unknown.join(', ')}. Available: ${[...byName.keys()].sort().join(', ')}`,
      );
    }
  }
  const ordered = [];
  for (const name of TOPOLOGICAL_PUBLISH_ORDER) {
    const rec = byName.get(name);
    if (!rec) continue;
    if (onlySet && !onlySet.has(name)) continue;
    ordered.push(rec);
    byName.delete(name);
  }
  for (const rec of byName.values()) {
    if (onlySet && !onlySet.has(rec.name)) continue;
    ordered.push(rec);
  }
  return ordered;
}

/**
 * Real end-to-end `.tgz` consumer smoke test:
 * 1. Runs `npm pack` on every staged package into a temp tarball dir.
 * 2. Installs all `.tgz` tarballs via `npm install` into an isolated consumer directory.
 * 3. Verifies every runtime `@nulweld/*` ESM import loads cleanly from `node_modules/@nulweld/*`.
 * 4. Runs `create-nulweld` (or `@nulweld/cli init`) to scaffold a full-stack workspace with `@nulweld/*` deps.
 * 5. Runs `nulweld build` (frontend + backend AOT) and `nulweld audit . --allow-nulweld-npm` against `node_modules/@nulweld/*`.
 */
export function runTarballConsumerSmokeTest(stagedRecords, { silent = false } = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-npm-smoke-'));
  const tarballsDir = path.join(tmpRoot, 'tarballs');
  const consumerDir = path.join(tmpRoot, 'consumer');
  fs.mkdirSync(tarballsDir, { recursive: true });
  fs.mkdirSync(consumerDir, { recursive: true });

  const log = (msg) => {
    if (!silent) console.log(msg);
  };

  try {
    log(`\n[smoke] Packing ${stagedRecords.length} staged package tarballs...`);
    const tarballFiles = [];
    for (const rec of stagedRecords) {
      const packRes = runNpm(['pack', '--pack-destination', tarballsDir, '--silent'], { cwd: rec.outDir });
      if (packRes.status !== 0) {
        throw new Error(`npm pack failed for ${rec.name}:\n${packRes.stderr || packRes.stdout}`);
      }
      const lines = (packRes.stdout || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const tgzName = lines[lines.length - 1];
      const tgzPath = path.join(tarballsDir, tgzName);
      if (!tgzName || !fs.existsSync(tgzPath)) {
        throw new Error(`npm pack for ${rec.name} did not emit expected tarball (stdout: ${packRes.stdout})`);
      }
      tarballFiles.push({ name: rec.name, tgzPath });
    }

    // Create consumer project root and install all local tarballs offline (0 registry hits)
    fs.writeFileSync(
      path.join(consumerDir, 'package.json'),
      JSON.stringify(
        {
          name: 'nulweld-tarball-smoke',
          version: '0.1.0',
          private: true,
          type: 'module',
          engines: { node: '>=24.0.0' },
          dependencies: {},
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );

    log(`[smoke] Installing ${tarballFiles.length} tarballs into isolated consumer node_modules...`);
    const installRes = runNpm(
      [
        'install',
        '--no-audit',
        '--no-fund',
        '--offline',
        '--ignore-scripts',
        ...tarballFiles.map((t) => t.tgzPath),
      ],
      { cwd: consumerDir },
    );
    if (installRes.status !== 0) {
      throw new Error(`npm install of local tarballs failed:\n${installRes.stderr || installRes.stdout}`);
    }

    // 1. Verify zero third-party packages landed in node_modules
    const nmEntries = fs
      .readdirSync(path.join(consumerDir, 'node_modules'))
      .filter((n) => n !== '.bin' && !n.startsWith('.'));
    const unexpected = nmEntries.filter((n) => n !== '@nulweld' && n !== 'nulweld' && n !== 'create-nulweld');
    if (unexpected.length > 0) {
      throw new Error(`Unexpected third-party packages installed in consumer node_modules: ${unexpected.join(', ')}`);
    }

    // 2. Verify native Node ESM imports AND DevTools browser portal asset rewriting (H-1)
    log('[smoke] Verifying native Node ESM imports & DevTools browser portal assets...');
    const importCheckScript = `
      const checks = [
        ['@nulweld/web', 'signal'],
        ['@nulweld/router', 'createRouter'],
        ['@nulweld/i18n', 'createI18n'],
        ['@nulweld/http', 'createTypedClient'],
        ['@nulweld/schema', 's'],
        ['@nulweld/orm', 'DataSource'],
        ['@nulweld/server', 'createServer'],
        ['@nulweld/server/decorators', 'Controller'],
        ['@nulweld/server/testing', 'createTestingModule'],
        ['@nulweld/devtools', 'DevToolsModule'],
        ['@nulweld/admin', 'AdminModule'],
        ['@nulweld/components', 'NcButton'],
        ['@nulweld/components', 'NcDrawer'],
        ['@nulweld/cli', 'buildProject'],
      ];
      for (const [spec, sym] of checks) {
        const mod = await import(spec);
        if (!(sym in mod)) {
          throw new Error(\`Missing expected export "\${sym}" from \${spec}\`);
        }
      }

      // Verify @nulweld/devtools browser portal assets resolve zero bare @nulweld/* specifiers
      const devtools = await import('@nulweld/devtools');
      const { extractImportSpecifiers } = await import('@nulweld/cli/lib/lexer.mjs');
      const dtHtml = devtools.renderDevToolsHtml({ basePath: '/__devtools' });
      if (!dtHtml.includes('/__devtools/assets/devtools/client/app.js')) {
        throw new Error('renderDevToolsHtml() missing expected devtools/client/app.js script entry');
      }
      for (const assetSubpath of ['devtools/client/app.js', 'components/services.js', 'components/components/button.js']) {
        const fakeCtx = {
          method: 'GET',
          rawUrl: '/__devtools/assets/' + assetSubpath,
          url: { pathname: '/__devtools/assets/' + assetSubpath },
          request: { headers: new Headers() },
        };
        const res = await devtools.serveDevToolsAssetResponse(fakeCtx, assetSubpath);
        if (res.status !== 200) {
          throw new Error(\`DevTools asset "\${assetSubpath}" returned HTTP \${res.status}\`);
        }
        const jsBody = await res.text();
        const specs = extractImportSpecifiers(jsBody);
        const bare = specs.filter((entry) => entry.specifier.startsWith('@nulweld/'));
        if (bare.length > 0) {
          throw new Error(
            \`DevTools served asset "\${assetSubpath}" contains unresolved bare @nulweld/* specifier(s): \${bare.map((b) => b.specifier).join(', ')}\`,
          );
        }
        const contentLen = Number(res.headers.get('content-length'));
        const actualBytes = Buffer.byteLength(jsBody, 'utf8');
        if (!Number.isFinite(contentLen) || contentLen !== actualBytes) {
          throw new Error(
            \`DevTools served asset "\${assetSubpath}" Content-Length mismatch (header \${contentLen} vs body \${actualBytes})\`,
          );
        }
        const headRes = await devtools.serveDevToolsAssetResponse({ ...fakeCtx, method: 'HEAD' }, assetSubpath);
        if (headRes.status !== 200 || Number(headRes.headers.get('content-length')) !== actualBytes) {
          throw new Error(
            \`DevTools HEAD asset "\${assetSubpath}" failed or Content-Length mismatch (status \${headRes.status}, header \${headRes.headers.get('content-length')} vs \${actualBytes})\`,
          );
        }
      }

      console.log('ALL_ESM_IMPORTS_OK:' + checks.length);
    `;
    const esmRun = spawnSync(process.execPath, ['--input-type=module', '-e', importCheckScript], {
      cwd: consumerDir,
      encoding: 'utf8',
    });
    if (esmRun.status !== 0 || !esmRun.stdout.includes('ALL_ESM_IMPORTS_OK:')) {
      throw new Error(`Installed @nulweld/* ESM import verification failed:\n${esmRun.stderr || esmRun.stdout}`);
    }

    // 3. Scaffold a fullstack consumer workspace via `create-nulweld` (or `@nulweld/cli`)
    const createBin = path.join(consumerDir, 'node_modules', 'create-nulweld', 'bin.mjs');
    const nulweldBin = path.join(consumerDir, 'node_modules', 'nulweld', 'bin.mjs');
    const cliEntry = path.join(consumerDir, 'node_modules', '@nulweld', 'cli', 'nulweld.mjs');

    const appRoot = path.join(consumerDir, 'smoke-ws');
    const initEntry = fs.existsSync(createBin) ? createBin : cliEntry;
    const initArgs = fs.existsSync(createBin)
      ? [appRoot, '--preset', 'fullstack', '--render', 'spa', '--yes', '--no-ai']
      : ['init', appRoot, '--preset', 'fullstack', '--render', 'spa', '--yes', '--no-ai'];

    log(`[smoke] Scaffolding fullstack consumer workspace via ${path.basename(path.dirname(initEntry))}...`);
    const initRun = spawnSync(process.execPath, [initEntry, ...initArgs], {
      cwd: consumerDir,
      encoding: 'utf8',
    });
    if (initRun.status !== 0) {
      throw new Error(`Consumer init failed:\n${initRun.stderr || initRun.stdout}`);
    }

    const scaffoldedPkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
    if (!scaffoldedPkg.dependencies?.['@nulweld/web'] || !scaffoldedPkg.devDependencies?.['@nulweld/cli']) {
      throw new Error(
        `Expected npm-installed CLI init to declare @nulweld/* deps in package.json; got: ${JSON.stringify({
          dependencies: scaffoldedPkg.dependencies,
          devDependencies: scaffoldedPkg.devDependencies,
        })}`,
      );
    }

    // Copy installed node_modules into the scaffolded workspace so build/audit resolve cleanly.
    // `verbatimSymlinks: true` preserves relative POSIX `node_modules/.bin/*` symlinks (e.g.
    // `../nulweld/bin.mjs`) instead of resolving them back into `consumerDir/node_modules`.
    fs.cpSync(path.join(consumerDir, 'node_modules'), path.join(appRoot, 'node_modules'), {
      recursive: true,
      verbatimSymlinks: true,
    });

    // Rewrite local offline `file:../tarballs/*.tgz` resolved URLs in the smoke harness's hidden
    // `node_modules/.package-lock.json` to canonical registry URLs so `audit --allow-nulweld-npm`
    // exercises full hidden-lockfile validation without weakening `file:` URL rejection.
    const hiddenLockPath = path.join(appRoot, 'node_modules', '.package-lock.json');
    if (fs.existsSync(hiddenLockPath)) {
      const hiddenLock = JSON.parse(fs.readFileSync(hiddenLockPath, 'utf8'));
      if (hiddenLock?.packages && typeof hiddenLock.packages === 'object') {
        for (const [pkgKey, entry] of Object.entries(hiddenLock.packages)) {
          if (!pkgKey.startsWith('node_modules/') || !entry || typeof entry !== 'object') continue;
          if (typeof entry.resolved === 'string' && entry.resolved.startsWith('file:') && typeof entry.version === 'string') {
            const pkgName = pkgKey.slice('node_modules/'.length);
            const shortName = pkgName.startsWith('@nulweld/') ? pkgName.slice('@nulweld/'.length) : pkgName;
            entry.resolved = `https://registry.npmjs.org/${pkgName}/-/${shortName}-${entry.version}.tgz`;
          }
        }
      }
      fs.writeFileSync(hiddenLockPath, JSON.stringify(hiddenLock, null, 2) + '\n', 'utf8');
    }

    const runnerEntry = fs.existsSync(nulweldBin) ? nulweldBin : cliEntry;

    // 4. Verify `nulweld audit . --allow-nulweld-npm` passes with 0 violations
    log('[smoke] Running `nulweld audit . --allow-nulweld-npm`...');
    const auditRun = spawnSync(process.execPath, [runnerEntry, 'audit', '.', '--allow-nulweld-npm'], {
      cwd: appRoot,
      encoding: 'utf8',
    });
    if (auditRun.status !== 0) {
      throw new Error(`Consumer audit --allow-nulweld-npm failed:\n${auditRun.stderr || auditRun.stdout}`);
    }

    // 5. Verify production full-stack build (`nulweld build smoke-ws-api`) resolves node_modules/@nulweld/*
    log('[smoke] Building fullstack consumer workspace against node_modules/@nulweld/*...');
    const buildRun = spawnSync(process.execPath, [runnerEntry, 'build', 'smoke-ws-api'], {
      cwd: appRoot,
      encoding: 'utf8',
    });
    if (buildRun.status !== 0) {
      throw new Error(`Consumer fullstack build failed:\n${buildRun.stderr || buildRun.stdout}`);
    }

    const distHtmlPath = path.join(appRoot, 'dist', 'apps', 'smoke-ws-api', 'client', 'index.html');
    const distServerEntry = path.join(appRoot, 'dist', 'apps', 'smoke-ws-api', 'server', 'main.js');
    const distManifestPath = path.join(appRoot, 'dist', 'apps', 'smoke-ws-api', 'server', 'ssr-manifest.json');
    if (!fs.existsSync(distHtmlPath)) {
      throw new Error(`Consumer build did not produce ${distHtmlPath}\nstdout:\n${buildRun.stdout}`);
    }
    if (!fs.existsSync(distServerEntry)) {
      throw new Error(`Consumer build did not produce ${distServerEntry}\nstdout:\n${buildRun.stdout}`);
    }
    if (!fs.existsSync(distManifestPath)) {
      throw new Error(`Consumer build did not produce ${distManifestPath}\nstdout:\n${buildRun.stdout}`);
    }
    const distHtml = fs.readFileSync(distHtmlPath, 'utf8');
    if (!distHtml.includes('<script type="importmap">') || !distHtml.includes('nulweld-styles')) {
      throw new Error('Consumer production index.html is missing expected importmap or hashed nulweld-styles stylesheet');
    }
    if (!distHtml.includes('/__npm/@nulweld/web/')) {
      throw new Error(`Expected consumer production index.html importmap to resolve @nulweld/web via /__npm/@nulweld/web/, got:\n${distHtml}`);
    }

    log('[smoke] Consumer .tgz E2E smoke test PASSED (all ESM imports, init, audit, and fullstack build verified).\n');
    return {
      ok: true,
      tarballCount: tarballFiles.length,
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

/**
 * Interpret `npm view <pkg>@<version> version --json` output/status to determine
 * whether an exact package version already exists in the target registry.
 * Pure helper exported for unit testing.
 *
 * @param {{ status: number | null, stdout?: string, stderr?: string }} res
 * @param {string} packageName
 * @param {string} version
 * @returns {boolean}
 */
export function interpretRegistryVersionCheck(res, packageName, version) {
  const stdout = String(res?.stdout || '').trim();
  const stderr = String(res?.stderr || '').trim();
  if (res?.status === 0) {
    if (!stdout) return false;
    try {
      const parsed = JSON.parse(stdout);
      if (typeof parsed === 'string') return parsed === version;
      if (Array.isArray(parsed)) return parsed.includes(version);
      return false;
    } catch {
      return stdout === version || stdout === JSON.stringify(version);
    }
  }
  const combined = `${stderr}\n${stdout}`;
  if (/\bE?404\b|not in this registry|No match found for version/i.test(combined)) {
    return false;
  }
  throw new Error(
    `Failed to query registry for ${packageName}@${version} (exit code ${res?.status}):\n${stderr || stdout}`,
  );
}

/**
 * Query the target npm registry to check if `<packageName>@<version>` is already published.
 * @param {string} packageName
 * @param {string} version
 * @param {{ registry?: string | null, cwd?: string }} [options]
 * @returns {boolean}
 */
export function isPackageVersionPublished(packageName, version, { registry = null, cwd = DEFAULT_ROOT_DIR } = {}) {
  const args = ['view', `${packageName}@${version}`, 'version', '--json'];
  if (registry) {
    validateRegistryUrl(registry);
    args.push('--registry', registry);
  }
  const res = runNpm(args, { cwd });
  return interpretRegistryVersionCheck(res, packageName, version);
}

export function parseCliArgs(argv) {
  const opts = {
    rootDir: DEFAULT_ROOT_DIR,
    outDir: null,
    bump: null,
    publish: false,
    dryRun: false,
    smokeOnly: false,
    skipSmoke: false,
    skipExisting: false,
    allowDirty: false,
    includeWrappers: true,
    provenance: false,
    registry: null,
    tag: null,
    otp: null,
    only: null,
    help: false,
  };

  const requireFlagValue = (flagName, idx) => {
    if (idx + 1 >= argv.length) {
      throw new Error(`Missing value for ${flagName}`);
    }
    const val = argv[idx + 1];
    if (typeof val !== 'string' || !val.trim() || val.startsWith('-')) {
      throw new Error(
        flagName === '--otp'
          ? `Invalid or missing value for ${flagName}`
          : `Invalid or missing value "${val}" for ${flagName}`,
      );
    }
    return val;
  };

  const requireInlineValue = (flagName, rawVal) => {
    if (typeof rawVal !== 'string' || !rawVal.trim() || rawVal.startsWith('-')) {
      throw new Error(
        flagName === '--otp'
          ? `Invalid or missing value for ${flagName}`
          : `Invalid or missing value "${rawVal}" for ${flagName}`,
      );
    }
    return rawVal;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--publish') opts.publish = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--smoke-only') opts.smokeOnly = true;
    else if (arg === '--skip-smoke') opts.skipSmoke = true;
    else if (arg === '--skip-existing') opts.skipExisting = true;
    else if (arg === '--allow-dirty') opts.allowDirty = true;
    else if (arg === '--no-wrappers') opts.includeWrappers = false;
    else if (arg === '--include-wrappers') opts.includeWrappers = true;
    else if (arg === '--provenance') opts.provenance = true;
    else if (arg === '--registry') {
      opts.registry = requireFlagValue('--registry', i);
      i++;
    } else if (arg.startsWith('--registry=')) {
      opts.registry = requireInlineValue('--registry', arg.slice('--registry='.length));
    } else if (arg === '--bump') {
      opts.bump = requireFlagValue('--bump', i);
      i++;
    } else if (arg.startsWith('--bump=')) {
      opts.bump = requireInlineValue('--bump', arg.slice('--bump='.length));
    } else if (arg === '--tag') {
      opts.tag = requireFlagValue('--tag', i);
      i++;
    } else if (arg.startsWith('--tag=')) {
      opts.tag = requireInlineValue('--tag', arg.slice('--tag='.length));
    } else if (arg === '--otp') {
      opts.otp = requireFlagValue('--otp', i);
      i++;
    } else if (arg.startsWith('--otp=')) {
      opts.otp = requireInlineValue('--otp', arg.slice('--otp='.length));
    } else if (arg === '--only') {
      opts.only = requireFlagValue('--only', i);
      i++;
    } else if (arg.startsWith('--only=')) {
      opts.only = requireInlineValue('--only', arg.slice('--only='.length));
    } else if (arg === '--out') {
      opts.outDir = path.resolve(process.cwd(), requireFlagValue('--out', i));
      i++;
    } else if (arg.startsWith('--out=')) {
      opts.outDir = path.resolve(process.cwd(), requireInlineValue('--out', arg.slice('--out='.length)));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (opts.tag !== null) validateDistTag(opts.tag);
  if (opts.otp !== null) validateOtp(opts.otp);
  if (opts.registry !== null) validateRegistryUrl(opts.registry);

  return opts;
}

function printUsage() {
  console.log(`
Nulweld Release & npm Publish Orchestrator

Usage:
  node scripts/publish-packages.mjs --dry-run [--no-wrappers] [--skip-smoke]
  node scripts/publish-packages.mjs --smoke-only
  node scripts/publish-packages.mjs --bump <x.y.z>
  node scripts/publish-packages.mjs --publish [--tag latest|next] [--provenance] [--skip-existing] [--allow-dirty] [--registry <url>] [--otp <code>] [--only @nulweld/web,...]
`);
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  const invokedPath = path.resolve(process.argv[1]);
  try {
    const realSelf = fs.realpathSync(selfPath);
    const realInvoked = fs.realpathSync(invokedPath);
    return process.platform === 'win32'
      ? realSelf.toLowerCase() === realInvoked.toLowerCase()
      : realSelf === realInvoked;
  } catch {
    return import.meta.url === pathToFileURL(invokedPath).href;
  }
}

if (isExecutedDirectly()) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      printUsage();
      process.exit(0);
    }

    if (opts.bump) {
      bumpWorkspaceVersions(opts.bump, { rootDir: opts.rootDir });
      if (!opts.publish && !opts.dryRun && !opts.smokeOnly) {
        process.exit(0);
      }
    }

    if (opts.publish && !opts.allowDirty) {
      assertCleanGitWorkingTree(opts.rootDir);
    }

    const staged = packPackages({
      rootDir: opts.rootDir,
      outDir: opts.outDir,
      includeWrappers: opts.includeWrappers,
    });

    const allStaged = [...staged.packages, ...(staged.wrappers || [])];
    const validation = validatePublishablePackages(allStaged);
    if (!validation.ok) {
      throw new Error(
        `Pre-publish manifest validation failed:\n  - ${validation.errors.join('\n  - ')}`,
      );
    }

    const onlySet = opts.only
      ? new Set(
          opts.only
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        )
      : null;
    const ordered = sortForPublish(allStaged, onlySet);

    if (!opts.skipSmoke || opts.smokeOnly) {
      runTarballConsumerSmokeTest(allStaged);
    }
    if (opts.smokeOnly) {
      process.exit(0);
    }

    const effectiveTag =
      opts.tag || (validation.version && validation.version.includes('-') ? 'next' : 'latest');

    const publishFlags = ['publish', '--access', 'public', '--tag', effectiveTag];
    if (opts.registry) publishFlags.push('--registry', opts.registry);
    if (opts.provenance) publishFlags.push('--provenance');
    if (opts.otp) publishFlags.push('--otp', opts.otp);

    if (!opts.publish) {
      const displayFlags = redactSensitiveArgs(publishFlags);
      console.log(`Dry-run publish plan (v${validation.version}, tag="${effectiveTag}", ${ordered.length} packages):\n`);
      ordered.forEach((rec, idx) => {
        console.log(`  ${String(idx + 1).padStart(2)}. ${rec.name.padEnd(20)}  npm ${displayFlags.join(' ')}  (cwd: ${rec.outDir})`);
      });
      console.log('\nDry-run complete. Re-run with --publish to publish to npm.\n');
      process.exit(0);
    }

    console.log(`\nPublishing ${ordered.length} package(s) at v${validation.version} (tag="${effectiveTag}")...\n`);
    let publishedCount = 0;
    let skippedCount = 0;
    for (const rec of ordered) {
      if (
        opts.skipExisting &&
        isPackageVersionPublished(rec.name, rec.version, { registry: opts.registry, cwd: rec.outDir })
      ) {
        console.log(`  -> Skipping ${rec.name}@${rec.version} (already published)`);
        skippedCount++;
        continue;
      }
      console.log(`  -> Publishing ${rec.name}@${rec.version}...`);
      const res = runNpm(publishFlags, { cwd: rec.outDir, stdio: 'inherit' });
      if (res.status !== 0) {
        throw new Error(`npm publish failed for ${rec.name}@${rec.version} (exit code ${res.status})`);
      }
      publishedCount++;
    }
    if (publishedCount === 0 && skippedCount > 0) {
      console.log(
        `\nAll ${skippedCount} package(s) at v${validation.version} are already published. Run "node scripts/publish-packages.mjs --bump <next-version>" to cut a new release.\n`,
      );
    } else {
      console.log(
        `\nPublish complete at v${validation.version}: ${publishedCount} published, ${skippedCount} skipped.\n`,
      );
    }
  } catch (err) {
    console.error(`\nError: ${err?.message || err}\n`);
    process.exit(1);
  }
}
