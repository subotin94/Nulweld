/**
 * Path-safety guards, workspace/config resolution, hashing, file walking,
 * and common CLI utilities for `@nulweld/cli`. Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { CLI_PACKAGES_DIR, CLI_REPO_ROOT, FORBIDDEN_LOCKFILES } from './constants.mjs';
import { discoverNpmImports } from '../npm-resolver.mjs';

const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function cloneSafeJsonValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => cloneSafeJsonValue(item));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_JSON_KEYS.has(k)) continue;
      out[k] = cloneSafeJsonValue(v);
    }
    return out;
  }
  return value;
}

export function toPosix(p) {
  return p.split(path.sep).join('/');
}

export function isScssPartialPath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return ext === '.scss' && path.basename(filePath).startsWith('_');
}

const SENSITIVE_SECRET_OR_DB_EXT_RE =
  /\.(?:pem|key|p12|pfx|crt|cer|jks|keystore|sqlite3?|sqlite[-_][a-z0-9]+|db3?|db[-_][a-z0-9]+)$/i;
const BUILD_EXCLUDED_MANIFESTS = new Set([
  'project.json',
  'nulweld.json',
  'nulweld.lock.json',
  'nulweld.lint.mjs',
  'tsconfig.json',
]);
const BUILD_EXCLUDED_TEST_RE = /\.(?:test|spec)\.(?:mjs|js|ts|mts|cts|cjs|tsx|jsx)$/i;
const BUILD_EXCLUDED_DTS_RE = /\.d\.[mc]?ts$/i;

/**
 * Shared security check for hidden dotfiles/dotdirs (exempting root `/.well-known/`
 * and valid non-traversal names starting with `..`) and sensitive key/cert/database/log files.
 */
export function isSensitiveOrHiddenPath(
  rootDir,
  targetPath,
  { allowWellKnown = true, includeLogs = true } = {},
) {
  if (!rootDir || !targetPath) return true;
  const rel = toPosix(path.relative(path.resolve(rootDir), path.resolve(targetPath)));
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('../')) return false;
  const segments = rel.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const lower = seg.toLowerCase();
    if (seg.startsWith('.') && !seg.startsWith('..')) {
      if (allowWellKnown && i === 0 && lower === '.well-known') continue;
      return true;
    }
  }
  const base = segments[segments.length - 1].toLowerCase();
  if (SENSITIVE_SECRET_OR_DB_EXT_RE.test(base)) return true;
  if (includeLogs && /\.log$/i.test(base)) return true;
  return false;
}

/**
 * Shared exclusion filter for production client (`buildProject`) and server (`compileServerProject`)
 * builds so dotfiles, secrets, databases, logs, manifests, declaration files (`.d.ts`/`.d.mts`/`.d.cts`),
 * test/spec files (`.test.tsx`, `.spec.jsx`, etc.), and SCSS partials never leak into `dist/`.
 */
export function isExcludedBuildFile(
  rootDir,
  filePath,
  { excludePackageJson = true, excludeScssPartials = true, allowWellKnown = true } = {},
) {
  if (isSensitiveOrHiddenPath(rootDir, filePath, { allowWellKnown, includeLogs: true })) {
    return true;
  }
  const base = path.basename(filePath);
  const lower = base.toLowerCase();
  if (BUILD_EXCLUDED_MANIFESTS.has(lower) || FORBIDDEN_LOCKFILES.has(lower)) {
    return true;
  }
  if (excludePackageJson && lower === 'package.json') {
    return true;
  }
  if (BUILD_EXCLUDED_DTS_RE.test(lower) || BUILD_EXCLUDED_TEST_RE.test(lower)) {
    return true;
  }
  if (excludeScssPartials && isScssPartialPath(filePath)) {
    return true;
  }
  return false;
}

/**
 * Inspects a raw HTTP request URL path BEFORE URL normalization so attempts
 * like /../secret, /%2e%2e/secret, /\..\secret, or null bytes are rejected.
 * Set `allowColon: true` ONLY for reverse-proxied API/WS/SSR routes (never static disk paths).
 */
export function hasUnsafeRawPath(rawUrl, { allowColon = false } = {}) {
  if (typeof rawUrl !== 'string') return true;
  const rawPath = rawUrl.split(/[?#]/, 1)[0];
  if (/[\x00-\x1f\x7f]/.test(rawPath) || /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(rawPath)) return true;
  if (rawPath.includes('\\') || /%5c/i.test(rawPath)) return true;
  if (!allowColon && (rawPath.includes(':') || /%3a/i.test(rawPath))) return true;

  const hasTraversalSegment = (p) => {
    for (const seg of p.split('/')) {
      if (seg === '..') return true;
      const lower = seg.toLowerCase();
      if (lower === '%2e%2e' || lower === '.%2e' || lower === '%2e.') return true;
    }
    return false;
  };

  if (hasTraversalSegment(rawPath)) return true;

  // Iteratively decode to catch double/multi-encoded traversal (%252e%252e, %255c, %253a, %2500, etc.)
  let current = rawPath;
  for (let pass = 0; pass < 5; pass++) {
    let next;
    try {
      next = decodeURIComponent(current);
    } catch {
      return true;
    }
    if (/[\x00-\x1f\x7f]/.test(next) || next.includes('\\') || (!allowColon && next.includes(':'))) return true;
    if (hasTraversalSegment(next)) return true;
    if (next === current) return false;
    current = next;
  }

  // Still changing after 5 decoding rounds -> reject excessive multi-encoding
  return true;
}

export function isPathInside(rootPath, targetPath) {
  const normRoot =
    process.platform === 'win32'
      ? path.resolve(rootPath).toLowerCase()
      : path.resolve(rootPath);
  const normTarget =
    process.platform === 'win32'
      ? path.resolve(targetPath).toLowerCase()
      : path.resolve(targetPath);
  const rel = path.relative(normRoot, normTarget);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

export function normalizeConnectHost(host) {
  const raw = String(host || '127.0.0.1').trim();
  const bare = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (bare === '0.0.0.0') return '127.0.0.1';
  if (bare === '::' || bare === '0:0:0:0:0:0:0:0') return '::1';
  return raw;
}

export function formatHostForUrl(host) {
  const h = String(host || '127.0.0.1').trim();
  if (h.includes(':') && !h.startsWith('[')) {
    return `[${h}]`;
  }
  return h;
}

export function parsePortOption(value, flagName = 'port') {
  if (typeof value === 'boolean' || value === '' || value === null || value === undefined) {
    throw new Error(`Invalid --${flagName} value: expected an integer between 0 and 65535.`);
  }
  const num = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(num) || num < 0 || num > 65535) {
    throw new Error(`Invalid --${flagName} value "${value}": expected an integer between 0 and 65535.`);
  }
  return num;
}

export function shouldIgnoreWatchPath(filename, allowedExts) {
  const raw = filename ? String(filename) : '';
  if (!raw) return true;
  const norm = raw.replace(/\\/g, '/');
  const segments = norm.split('/').filter(Boolean);
  if (segments.length === 0) return true;
  for (const seg of segments) {
    if (
      seg === '.git' ||
      seg === 'node_modules' ||
      seg === 'dist' ||
      seg === '.nulweld' ||
      seg === '.vscode' ||
      seg === '.idea' ||
      seg === '.vs' ||
      seg === 'coverage' ||
      seg.startsWith('.verify-')
    ) {
      return true;
    }
  }
  const base = segments[segments.length - 1];
  if (/\.(db|db-wal|db-shm|sqlite|sqlite3|sqlite-wal|sqlite-shm)$/i.test(base)) {
    return true;
  }
  if (base === '.nulweld-orm-snapshot.json') {
    return true;
  }
  if (
    base.endsWith('.d.ts') ||
    base.endsWith('.d.mts') ||
    /\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(base)
  ) {
    return true;
  }
  if (allowedExts.has('.env') && (base === '.env' || base.startsWith('.env.'))) {
    return false;
  }
  if (base.startsWith('.')) {
    return true;
  }
  const ext = path.extname(base).toLowerCase();
  if (!ext || !allowedExts.has(ext)) {
    return true;
  }
  return false;
}

export function assertSafeOutDir(outDir, protectedDirs = []) {
  const resolvedOut = path.resolve(outDir);
  if (path.dirname(resolvedOut) === resolvedOut) {
    throw new Error(`Refusing to clear filesystem root as output directory: ${resolvedOut}`);
  }
  if (resolvedOut.split(/[\\/]+/).some((seg) => seg.toLowerCase() === '.git')) {
    throw new Error(`Refusing to clear output directory "${resolvedOut}" because it targets .git metadata.`);
  }
  for (const dir of protectedDirs) {
    if (!dir) continue;
    const resolvedProt = path.resolve(dir);
    if (isPathInside(resolvedOut, resolvedProt)) {
      throw new Error(
        `Refusing to clear output directory "${resolvedOut}" because it overlaps or contains "${resolvedProt}". Choose a dedicated output subdirectory (e.g. --out dist).`
      );
    }
  }
}

/**
 * Validates that a resolved filesystem path stays strictly inside `rootDir`,
 * walking up via `lstatSync`/`realpathSync` to the nearest existing ancestor
 * without re-parsing URL query/fragment delimiters (`#`/`?`) or percent-encodings.
 */
export function validateSafeDiskPath(rootDir, candidateDiskPath) {
  if (
    typeof rootDir !== 'string' ||
    typeof candidateDiskPath !== 'string' ||
    rootDir.includes('\0') ||
    candidateDiskPath.includes('\0')
  ) {
    return null;
  }
  const rootResolved = path.resolve(rootDir);
  const resolved = path.resolve(candidateDiskPath);

  if (!isPathInside(rootResolved, resolved)) {
    return null;
  }

  if (fs.existsSync(rootResolved)) {
    let realRoot;
    try {
      realRoot = fs.realpathSync(rootResolved);
    } catch {
      return null;
    }

    // Walk up to the nearest existing path (target itself or closest existing ancestor directory)
    // using lstatSync so dangling symlinks are also caught, and verify realpath stays inside realRoot.
    let probe = resolved;
    while (true) {
      let lstat = null;
      try {
        lstat = fs.lstatSync(probe);
      } catch {
        lstat = null;
      }
      if (lstat) {
        try {
          const realProbe = fs.realpathSync(probe);
          if (!isPathInside(realRoot, realProbe)) {
            return null;
          }
        } catch {
          return null;
        }
        break;
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        return null;
      }
      probe = parent;
    }
  }

  return resolved;
}

/**
 * Resolves a request pathname safely inside rootDir.
 * Returns null if path traversal, null byte, backslash, malformed encoding,
 * or symlink escape (on target or nearest existing ancestor) is detected.
 */
export function resolveSafePath(rootDir, rawUrlPath) {
  if (hasUnsafeRawPath(rawUrlPath)) return null;
  const rawPath = rawUrlPath.split(/[?#]/, 1)[0];
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }

  const rootResolved = path.resolve(rootDir);
  const relSegment = decoded.replace(/^\/+/, '');
  const resolved = path.resolve(rootResolved, relSegment);
  return validateSafeDiskPath(rootResolved, resolved);
}

export function sha256Hex(bufferOrString) {
  return crypto.createHash('sha256').update(bufferOrString).digest('hex');
}

export function findWorkspaceRoot(startDir) {
  let cur = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(cur, 'nulweld.json'))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (fs.existsSync(path.join(CLI_REPO_ROOT, 'nulweld.json'))) {
    return CLI_REPO_ROOT;
  }
  return path.resolve(startDir);
}

export function readNulweldConfig(appDir, workspaceRoot) {
  const candidates = [
    path.join(appDir, 'nulweld.json'),
    path.join(workspaceRoot, 'nulweld.json'),
  ];
  for (const file of candidates) {
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { path: file, config: { imports: {} } };
        }
        const safe = cloneSafeJsonValue(parsed);
        if (!safe.imports || typeof safe.imports !== 'object' || Array.isArray(safe.imports)) {
          safe.imports = {};
        }
        return { path: file, config: safe };
      } catch {
        return { path: file, config: { imports: {} } };
      }
    }
  }
  return { path: null, config: { imports: {} } };
}

export function loadConsumerNpm(appDir, rootDir) {
  const fromApp = discoverNpmImports(appDir);
  if (Object.keys(fromApp.imports).length > 0 || Object.keys(fromApp.packageDirs).length > 0 || fromApp.warnings.length > 0) {
    return { npmBaseDir: appDir, ...fromApp };
  }
  if (rootDir && path.resolve(rootDir) !== path.resolve(appDir)) {
    const fromRoot = discoverNpmImports(rootDir);
    if (Object.keys(fromRoot.imports).length > 0 || Object.keys(fromRoot.packageDirs).length > 0 || fromRoot.warnings.length > 0) {
      return { npmBaseDir: rootDir, ...fromRoot };
    }
  }
  return { npmBaseDir: appDir, imports: Object.create(null), packageDirs: Object.create(null), warnings: [] };
}

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} kB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const PACKAGE_DIR_TO_NULWELD_NAME = Object.freeze(
  Object.assign(Object.create(null), {
    core: '@nulweld/web',
    web: '@nulweld/web',
    router: '@nulweld/router',
    i18n: '@nulweld/i18n',
    http: '@nulweld/http',
    schema: '@nulweld/schema',
    orm: '@nulweld/orm',
    server: '@nulweld/server',
    devtools: '@nulweld/devtools',
    admin: '@nulweld/admin',
    components: '@nulweld/components',
    styles: '@nulweld/styles',
    cli: '@nulweld/cli',
  }),
);

function resolveInstalledNulweldPackageDir(pkgName, baseDir = null) {
  if (typeof pkgName !== 'string' || !pkgName.startsWith('@nulweld/')) return null;
  const subName = pkgName.slice('@nulweld/'.length);
  const directCandidates = [
    baseDir ? path.join(baseDir, 'node_modules', '@nulweld', subName) : null,
    path.join(CLI_PACKAGES_DIR, subName),
  ].filter(Boolean);
  for (const cand of directCandidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) {
        return fs.realpathSync(cand);
      }
    } catch {}
  }

  // Try Node module resolution anchored at consumer workspace first (handles global/npx CLI)
  if (baseDir) {
    try {
      const req = createRequire(path.join(path.resolve(baseDir), 'package.json'));
      const resolvedPkgJson = req.resolve(`${pkgName}/package.json`);
      if (resolvedPkgJson && fs.existsSync(resolvedPkgJson)) {
        return fs.realpathSync(path.dirname(resolvedPkgJson));
      }
    } catch {}
  }

  // Fall back to ESM resolver relative to @nulweld/cli
  if (typeof import.meta.resolve === 'function') {
    const probeSpecifiers =
      pkgName === '@nulweld/styles'
        ? [`${pkgName}/tokens.css`, pkgName]
        : [pkgName];
    for (const spec of probeSpecifiers) {
      try {
        const resolvedUrl = import.meta.resolve(spec);
        if (resolvedUrl && resolvedUrl.startsWith('file:')) {
          const filePath = fileURLToPath(resolvedUrl);
          const dir = path.dirname(filePath);
          if (fs.existsSync(dir)) return fs.realpathSync(dir);
        }
      } catch {}
    }
  }
  return null;
}

/**
 * Resolve a `/packages/<subPath>` browser asset request safely.
 * Prefers direct files inside `packagesDir` (monorepo `packages/` or custom local fixtures),
 * then falls back cleanly to installed `node_modules/@nulweld/*` packages (mapping legacy
 * monorepo folder `/packages/core/*` -> `@nulweld/web` and `/packages/styles/*` -> `@nulweld/styles`).
 */
export function resolveOfficialPackageAsset(
  packagesDir,
  subPath,
  { npmBaseDir = null, packageDirs = null } = {},
) {
  const direct = resolveSafePath(packagesDir, subPath);
  if (direct === null) {
    return { disk: null, root: packagesDir, blocked: true };
  }
  if (fs.existsSync(direct)) {
    return { disk: direct, root: packagesDir, blocked: false };
  }

  const relPosix = toPosix(path.relative(packagesDir, direct));
  const slashIdx = relPosix.indexOf('/');
  const firstSeg = slashIdx === -1 ? relPosix : relPosix.slice(0, slashIdx);
  const restRel = slashIdx === -1 ? '' : relPosix.slice(slashIdx + 1);
  const pkgName = PACKAGE_DIR_TO_NULWELD_NAME[firstSeg];
  if (!pkgName) {
    return { disk: direct, root: packagesDir, blocked: false };
  }

  const candidateRoots = [];
  if (packageDirs && typeof packageDirs === 'object' && typeof packageDirs[pkgName] === 'string') {
    candidateRoots.push(packageDirs[pkgName]);
  }
  const installedRoot = resolveInstalledNulweldPackageDir(pkgName, npmBaseDir);
  if (installedRoot && !candidateRoots.includes(installedRoot)) {
    candidateRoots.push(installedRoot);
  }

  for (const root of candidateRoots) {
    if (!restRel) {
      if (fs.existsSync(root) && fs.statSync(root).isDirectory()) {
        return { disk: root, root, blocked: false };
      }
      continue;
    }
    const candDisk = resolveSafePath(root, '/' + restRel);
    if (candDisk === null) {
      return { disk: null, root, blocked: true };
    }
    if (fs.existsSync(candDisk)) {
      return { disk: candDisk, root, blocked: false };
    }
  }

  return { disk: direct, root: packagesDir, blocked: false };
}

function isInsideNodeModulesPath(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath) return false;
  return path.resolve(dirPath).split(path.sep).some((seg) => seg.toLowerCase() === 'node_modules');
}

/**
 * Filter `nulweld.json` `/packages/*` entries when an identical bare specifier is already
 * provided by consumer `node_modules/@nulweld/*` (`npmImports`) and no real local workspace
 * `packages/` directory provides a direct override. Preserves local overrides & monorepo mode
 * while preventing `CLI_PACKAGES_DIR` inside `node_modules/@nulweld` from splitting module graphs.
 */
export function filterShadowedPackageImports(
  resolveImports,
  npmImports,
  packagesDir,
  { hasLocalPackagesDir = undefined } = {},
) {
  const out = {};
  if (!resolveImports || typeof resolveImports !== 'object') return out;
  const hasNpm = npmImports && typeof npmImports === 'object';
  const canOverrideLocally =
    hasLocalPackagesDir !== undefined
      ? Boolean(hasLocalPackagesDir) && !isInsideNodeModulesPath(packagesDir)
      : Boolean(packagesDir) && !isInsideNodeModulesPath(packagesDir);
  for (const [spec, target] of Object.entries(resolveImports)) {
    if (
      hasNpm &&
      Object.prototype.hasOwnProperty.call(npmImports, spec) &&
      typeof target === 'string' &&
      target.startsWith('/packages/')
    ) {
      if (!canOverrideLocally) {
        continue;
      }
      const subPath = target.slice('/packages'.length);
      const localCheck = resolveSafePath(packagesDir, subPath);
      if (!localCheck || !fs.existsSync(localCheck)) {
        continue;
      }
    }
    out[spec] = target;
  }
  return out;
}

export function resolveWorkspacePackageFile(workspaceRoot, ...segments) {
  const pkgDirSeg = segments.length >= 1 ? String(segments[0]) : '';
  const pkgName = PACKAGE_DIR_TO_NULWELD_NAME[pkgDirSeg] || (pkgDirSeg ? `@nulweld/${pkgDirSeg}` : '');
  const npmSubFolder = pkgName.startsWith('@nulweld/') ? pkgName.slice('@nulweld/'.length) : pkgDirSeg;
  const restSegs = segments.slice(1);

  const candidates = [
    workspaceRoot ? path.join(workspaceRoot, 'packages', ...segments) : null,
    path.join(CLI_REPO_ROOT, 'packages', ...segments),
    workspaceRoot && npmSubFolder
      ? path.join(workspaceRoot, 'node_modules', '@nulweld', npmSubFolder, ...restSegs)
      : null,
    npmSubFolder ? path.join(CLI_PACKAGES_DIR, npmSubFolder, ...restSegs) : null,
  ].filter(Boolean);
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }

  // Fallback for standalone npm installs outside the monorepo using Node's resolver
  if (segments.length >= 1) {
    const pkgDir = String(segments[0]);
    const resolvedPkgName = PACKAGE_DIR_TO_NULWELD_NAME[pkgDir] || `@nulweld/${pkgDir}`;
    const rest = restSegs.join('/');
    const specifiers = [];
    if (!rest || rest === 'index.js' || rest === 'index.mjs' || rest === 'nulweld.mjs') {
      specifiers.push(resolvedPkgName);
    } else {
      const noExt = rest.replace(/\.(?:m?js|cjs)$/i, '');
      if (noExt !== rest) specifiers.push(`${resolvedPkgName}/${noExt}`);
      specifiers.push(`${resolvedPkgName}/${rest}`);
    }
    if (workspaceRoot) {
      try {
        const req = createRequire(path.join(path.resolve(workspaceRoot), 'package.json'));
        for (const spec of specifiers) {
          try {
            const hit = req.resolve(spec);
            if (hit && fs.existsSync(hit)) return hit;
          } catch {}
        }
      } catch {}
    }
    if (typeof import.meta.resolve === 'function') {
      for (const spec of specifiers) {
        try {
          const resolvedUrl = import.meta.resolve(spec);
          if (resolvedUrl && resolvedUrl.startsWith('file:')) {
            const resolvedPath = fileURLToPath(resolvedUrl);
            if (fs.existsSync(resolvedPath)) return resolvedPath;
          }
        } catch {}
      }
    }
  }

  return candidates[0];
}

function isExistingRegularFile(filePath) {
  if (typeof filePath !== 'string' || !filePath) return false;
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function sameResolvedPath(a, b) {
  if (!a || !b) return false;
  return process.platform === 'win32'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

function resolveDecoratorCompilerViaNode(baseDir) {
  if (typeof baseDir !== 'string' || !baseDir) return null;
  try {
    const req = createRequire(path.join(path.resolve(baseDir), 'package.json'));
    for (const spec of [
      '@nulweld/server/decorator-compiler.mjs',
      '@nulweld/server/decorator-compiler',
    ]) {
      try {
        const hit = req.resolve(spec);
        if (isExistingRegularFile(hit)) return hit;
      } catch {}
    }
  } catch {}
  return null;
}

/**
 * Resolve an existing regular file path to `@nulweld/server`'s `decorator-compiler.mjs`
 * across `packagesDir`, `appDir` (when distinct from `rootDir`), and `rootDir`.
 * Returns `null` when no regular file exists so callers never pass synthetic non-existent
 * paths or directories into `preloadDecoratorCompiler()`.
 */
export function resolveOptionalDecoratorCompilerPath(
  packagesDir = null,
  rootDir = null,
  appDir = null,
) {
  const normCliPackages = path.resolve(CLI_PACKAGES_DIR);
  const normPackagesDir = packagesDir ? path.resolve(packagesDir) : null;
  const normRootDir = rootDir ? path.resolve(rootDir) : null;
  const normAppDir = appDir ? path.resolve(appDir) : null;
  const hasExplicitLocalPackages =
    Boolean(normPackagesDir) && !sameResolvedPath(normPackagesDir, normCliPackages);

  const tryFile = (candidate) => (isExistingRegularFile(candidate) ? candidate : null);

  // 1. Explicit non-CLI packagesDir override (e.g. monorepo or custom packagesDir)
  if (hasExplicitLocalPackages) {
    const hit = tryFile(path.join(normPackagesDir, 'server', 'decorator-compiler.mjs'));
    if (hit) return hit;
  }

  // 2. App-local directory when distinct from rootDir
  if (normAppDir && !sameResolvedPath(normAppDir, normRootDir)) {
    const appPkgHit = tryFile(
      path.join(normAppDir, 'packages', 'server', 'decorator-compiler.mjs'),
    );
    if (appPkgHit) return appPkgHit;
    const appNmHit = tryFile(
      path.join(normAppDir, 'node_modules', '@nulweld', 'server', 'decorator-compiler.mjs'),
    );
    if (appNmHit) return appNmHit;
    const appNodeHit = resolveDecoratorCompilerViaNode(normAppDir);
    if (appNodeHit) return appNodeHit;
  }

  // 3. Workspace root (local packages/, node_modules/@nulweld/server, or Node resolver)
  if (normRootDir) {
    const rootPkgHit = tryFile(
      path.join(normRootDir, 'packages', 'server', 'decorator-compiler.mjs'),
    );
    if (rootPkgHit) return rootPkgHit;
    const rootNmHit = tryFile(
      path.join(normRootDir, 'node_modules', '@nulweld', 'server', 'decorator-compiler.mjs'),
    );
    if (rootNmHit) return rootNmHit;
    const wsHit = tryFile(
      resolveWorkspacePackageFile(normRootDir, 'server', 'decorator-compiler.mjs'),
    );
    if (wsHit) return wsHit;
  }

  // 4. Fallback to packagesDir (including CLI_PACKAGES_DIR) or CLI-relative resolution
  if (normPackagesDir) {
    const pkgHit = tryFile(path.join(normPackagesDir, 'server', 'decorator-compiler.mjs'));
    if (pkgHit) return pkgHit;
  }

  return tryFile(resolveWorkspacePackageFile(null, 'server', 'decorator-compiler.mjs'));
}

export function walkFiles(dir, ignoreDirs = new Set(), ignorePaths = new Set()) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (ignoreDirs.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (ignorePaths.size > 0 && ignorePaths.has(path.resolve(full))) continue;
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, ignoreDirs, ignorePaths));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Symlink/junction-aware file walker strictly contained inside `containmentRoot`,
 * using an active-ancestor `realpathSync` stack so cyclic links terminate while
 * intra-workspace symlinked/junctioned files & directories are still traversed.
 */
export function walkContainedFiles(
  dir,
  {
    ignoreDirs = new Set(),
    ignorePaths = new Set(),
    containmentRoot = dir,
  } = {},
) {
  const out = [];
  if (!dir || !fs.existsSync(dir)) return out;

  let realRoot;
  try {
    realRoot = fs.realpathSync(containmentRoot || dir);
  } catch {
    realRoot = path.resolve(containmentRoot || dir);
  }

  let startRealDir;
  try {
    startRealDir = fs.realpathSync(dir);
    if (!isPathInside(realRoot, startRealDir)) return out;
    if (!fs.statSync(startRealDir).isDirectory()) return out;
  } catch {
    return out;
  }

  const activeRealDirs = new Set([startRealDir]);

  function visit(currentDir) {
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (ignoreDirs.has(entry.name)) continue;
      const full = path.join(currentDir, entry.name);
      if (ignorePaths.size > 0 && ignorePaths.has(path.resolve(full))) continue;

      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      let isSymlink = entry.isSymbolicLink();
      if (!isDir && !isFile && !isSymlink) {
        try {
          const lst = fs.lstatSync(full);
          isSymlink = lst.isSymbolicLink();
          isDir = lst.isDirectory();
          isFile = lst.isFile();
        } catch {
          continue;
        }
      }

      if (isSymlink) {
        let realTarget;
        let st;
        try {
          realTarget = fs.realpathSync(full);
          if (!isPathInside(realRoot, realTarget)) continue;
          st = fs.statSync(realTarget);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          if (activeRealDirs.has(realTarget)) continue;
          activeRealDirs.add(realTarget);
          try {
            visit(full);
          } finally {
            activeRealDirs.delete(realTarget);
          }
        } else if (st.isFile()) {
          out.push(full);
        }
        continue;
      }

      if (isDir) {
        let realSub;
        try {
          realSub = fs.realpathSync(full);
          if (!isPathInside(realRoot, realSub)) continue;
          if (activeRealDirs.has(realSub)) continue;
        } catch {
          continue;
        }
        activeRealDirs.add(realSub);
        try {
          visit(full);
        } finally {
          activeRealDirs.delete(realSub);
        }
      } else if (isFile) {
        out.push(full);
      }
    }
  }

  visit(dir);
  return out;
}
