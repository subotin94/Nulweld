// @ts-check
/**
 * Zero-dependency optional consumer `node_modules` ESM import-map discovery & safe `/__npm/*` resolver.
 * Uses ONLY Node 22 built-ins (`node:fs`, `node:path`).
 * Zero overhead when no `node_modules/` directory exists.
 */

import fs from 'node:fs';
import path from 'node:path';

const NPM_PREFIX = '/__npm/';
const VALID_PKG_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;
const VALID_SUBPATH_SEGMENT_RE = /^[a-zA-Z0-9._@-]+$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_NPM_BASENAMES = new Set([
  'package.json',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'npm-shrinkwrap.json',
  'tsconfig.json',
  'jsconfig.json',
]);
const ALLOWED_NPM_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.jsx',
  '.ts',
  '.mts',
  '.tsx',
  '.css',
  '.scss',
  '.json',
  '.map',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.avif',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.wasm',
]);
const DEFAULT_MAX_DEPTH = 10;
const DEFAULT_MAX_PACKAGES = 500;

/**
 * Validate an npm package name (unscoped `pkg` or scoped `@scope/pkg`).
 * Rejects traversal segments, prototype-pollution keys, backslashes, null bytes, and empty segments.
 * @param {string} name
 * @returns {boolean}
 */
function isValidPackageName(name) {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name.includes('\0') ||
    name.includes('\\') ||
    FORBIDDEN_KEYS.has(name)
  ) {
    return false;
  }
  if (name.startsWith('@')) {
    const parts = name.split('/');
    if (parts.length !== 2) return false;
    const scope = parts[0].slice(1);
    const pkg = parts[1];
    if (
      !scope ||
      !pkg ||
      scope === '.' ||
      scope === '..' ||
      pkg === '.' ||
      pkg === '..' ||
      FORBIDDEN_KEYS.has(scope) ||
      FORBIDDEN_KEYS.has(pkg)
    ) {
      return false;
    }
    return VALID_PKG_SEGMENT_RE.test(scope) && VALID_PKG_SEGMENT_RE.test(pkg);
  }
  if (name.includes('/') || name === '.' || name === '..') {
    return false;
  }
  return VALID_PKG_SEGMENT_RE.test(name);
}

/**
 * Validate a static package.json `exports` subpath key (`./sub/path`).
 * Rejects HTML/XSS breakout characters, wildcards, traversal segments, and prototype keys.
 * @param {string} subKey
 * @returns {boolean}
 */
function isValidExportSubpathKey(subKey) {
  if (
    typeof subKey !== 'string' ||
    !subKey.startsWith('./') ||
    subKey.includes('*') ||
    subKey.includes('\0') ||
    subKey.includes('\\')
  ) {
    return false;
  }
  const rest = subKey.slice(2);
  if (!rest) return false;
  const segments = rest.split('/');
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (
      !seg ||
      seg === '.' ||
      seg === '..' ||
      FORBIDDEN_KEYS.has(seg) ||
      !VALID_SUBPATH_SEGMENT_RE.test(seg)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Check whether a relative POSIX path inside an npm package is a safe frontend asset
 * allowed to be exposed via `/__npm/*`. Blocks dotfiles, manifests, lockfiles, `.d.ts`,
 * `.cjs`/`.cts`, native binaries, shell scripts, and other non-frontend files.
 * @param {string} relPosix
 * @returns {boolean}
 */
function isSafeNpmAssetPath(relPosix) {
  if (typeof relPosix !== 'string' || relPosix.length === 0 || relPosix.includes('\0') || relPosix.includes('\\')) {
    return false;
  }
  const segments = relPosix.split('/');
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) {
      return false;
    }
  }
  const baseLower = segments[segments.length - 1].toLowerCase();
  if (FORBIDDEN_NPM_BASENAMES.has(baseLower)) {
    return false;
  }
  if (baseLower.endsWith('.d.ts') || baseLower.endsWith('.d.mts') || baseLower.endsWith('.d.cts')) {
    return false;
  }
  const ext = path.posix.extname(baseLower);
  return ALLOWED_NPM_EXTENSIONS.has(ext);
}

/**
 * Verify that `targetPath` is equal to or strictly inside `baseDir`.
 * Handles Windows case-insensitive paths and avoids naive `startsWith` prefix bypasses.
 * @param {string} targetPath
 * @param {string} baseDir
 * @returns {boolean}
 */
function isInsideDir(targetPath, baseDir) {
  const normTarget = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
  const normBase = process.platform === 'win32' ? baseDir.toLowerCase() : baseDir;
  const rel = path.relative(normBase, normTarget);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

/**
 * Safely read and parse a JSON file, returning `null` if missing or invalid.
 * @param {string} filePath
 * @returns {Record<string, any> | null}
 */
function readJsonSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Convert a relative path inside `pkgDir` to a validated real file path inside BOTH `realPkgDir` and `realNodeModules`.
 * Returns `null` if invalid, missing, a directory, or escaping boundaries via `..` or symlinks.
 * @param {string} relTarget
 * @param {string} realPkgDir
 * @param {string} realNodeModules
 * @returns {string | null}
 */
function resolveSafePackageFile(relTarget, realPkgDir, realNodeModules) {
  if (typeof relTarget !== 'string' || relTarget.length === 0 || relTarget.includes('\0')) {
    return null;
  }
  const candidate = path.resolve(realPkgDir, relTarget);
  if (!isInsideDir(candidate, realPkgDir)) {
    return null;
  }
  try {
    const realFile = fs.realpathSync(candidate);
    if (!isInsideDir(realFile, realPkgDir) || !isInsideDir(realFile, realNodeModules)) {
      return null;
    }
    const stat = fs.statSync(realFile);
    if (!stat.isFile()) return null;
    return realFile;
  } catch {
    return null;
  }
}

const ACTIVE_EXPORT_CONDITIONS = new Set(['browser', 'import', 'module', 'default']);
const EXPLICIT_ESM_CONDITIONS = new Set(['browser', 'import', 'module']);

/**
 * Resolve a Node `exports` value in `Object.keys(obj)` order against active browser ESM conditions
 * (`browser`, `import`, `module`, `default`).
 * - Honors `"browser": false` / `null` (explicitly disabled for browser) without falling through.
 * - Rejects `.cjs` targets and `.js` targets under `default` or top-level string `exports` when `!isModuleType`,
 *   continuing to evaluate remaining fallback conditions instead of aborting early.
 * @param {unknown} exportValue
 * @param {{ isModuleType?: boolean, inEsmCondition?: boolean }} [options]
 * @returns {{ target: string | null, sawOnlyRequire: boolean, sawOnlyCjs: boolean, explicitlyDisabled: boolean }}
 */
function resolveExportCondition(exportValue, options = {}) {
  const isModuleType = Boolean(options.isModuleType);
  const inEsmCondition = Boolean(options.inEsmCondition);

  if (exportValue === false || exportValue === null) {
    return { target: null, sawOnlyRequire: false, sawOnlyCjs: false, explicitlyDisabled: true };
  }
  if (exportValue === undefined) {
    return { target: null, sawOnlyRequire: false, sawOnlyCjs: false, explicitlyDisabled: false };
  }
  if (typeof exportValue === 'string') {
    const lower = exportValue.toLowerCase();
    if (isCjsExtension(lower)) {
      return { target: null, sawOnlyRequire: false, sawOnlyCjs: true, explicitlyDisabled: false };
    }
    if (!isModuleType && !inEsmCondition && lower.endsWith('.js')) {
      return { target: null, sawOnlyRequire: false, sawOnlyCjs: true, explicitlyDisabled: false };
    }
    return { target: exportValue, sawOnlyRequire: false, sawOnlyCjs: false, explicitlyDisabled: false };
  }
  if (Array.isArray(exportValue)) {
    let sawOnlyRequire = false;
    let sawOnlyCjs = false;
    let explicitlyDisabled = false;
    for (let i = 0; i < exportValue.length; i++) {
      const res = resolveExportCondition(exportValue[i], { isModuleType, inEsmCondition });
      if (res.target) return res;
      if (res.sawOnlyRequire) sawOnlyRequire = true;
      if (res.sawOnlyCjs) sawOnlyCjs = true;
      if (res.explicitlyDisabled) explicitlyDisabled = true;
    }
    return { target: null, sawOnlyRequire, sawOnlyCjs, explicitlyDisabled };
  }
  if (typeof exportValue === 'object') {
    const obj = /** @type {Record<string, any>} */ (exportValue);
    let sawOnlyCjs = false;
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (!ACTIVE_EXPORT_CONDITIONS.has(key)) continue;
      const nextInEsm = inEsmCondition || EXPLICIT_ESM_CONDITIONS.has(key);
      const res = resolveExportCondition(obj[key], { isModuleType, inEsmCondition: nextInEsm });
      if (res.target) return res;
      if (res.explicitlyDisabled) {
        return { target: null, sawOnlyRequire: false, sawOnlyCjs: false, explicitlyDisabled: true };
      }
      if (res.sawOnlyCjs) sawOnlyCjs = true;
    }
    const hasRequire = Object.prototype.hasOwnProperty.call(obj, 'require');
    return { target: null, sawOnlyRequire: hasRequire && !sawOnlyCjs, sawOnlyCjs, explicitlyDisabled: false };
  }
  return { target: null, sawOnlyRequire: false, sawOnlyCjs: false, explicitlyDisabled: false };
}

/**
 * Check whether the top-level `"browser"` object field explicitly maps `targetRel` to `false`.
 * @param {Record<string, any>} pkgJson
 * @param {string} targetRel
 * @returns {boolean}
 */
function isBrowserDisabledTarget(pkgJson, targetRel) {
  const b = pkgJson.browser;
  if (b === false) return true;
  if (!b || typeof b !== 'object' || Array.isArray(b)) return false;
  const cleaned = targetRel.replace(/\\/g, '/');
  const withoutDot = cleaned.startsWith('./') ? cleaned.slice(2) : cleaned;
  const withDot = `./${withoutDot}`;
  return (
    (Object.prototype.hasOwnProperty.call(b, cleaned) && b[cleaned] === false) ||
    (Object.prototype.hasOwnProperty.call(b, withDot) && b[withDot] === false) ||
    (Object.prototype.hasOwnProperty.call(b, withoutDot) && b[withoutDot] === false)
  );
}

/**
 * Determine if a package.json `exports` object is a subpath map (`{ ".": ..., "./foo": ... }`)
 * vs a top-level condition map (`{ browser: ..., import: ..., default: ... }`).
 * @param {Record<string, any>} exportsObj
 * @returns {boolean}
 */
function isSubpathExportsMap(exportsObj) {
  const keys = Object.keys(exportsObj);
  return keys.length > 0 && keys.every((k) => k.startsWith('.'));
}

/**
 * Check whether a file looks like a CommonJS-only file (`.cjs` extension).
 * @param {string} targetPath
 * @returns {boolean}
 */
function isCjsExtension(targetPath) {
  return targetPath.toLowerCase().endsWith('.cjs');
}

/**
 * Locate a package directory by walking ancestor `node_modules` directories from `parentPkgDir`
 * up to `realNodeModules` (and finally `rootNodeModules`), enforcing that its realpath stays
 * strictly inside `realNodeModules`.
 * @param {string} pkgName
 * @param {string | null} parentPkgDir
 * @param {string} rootNodeModules
 * @param {string} realNodeModules
 * @returns {string | null}
 */
function locatePackageDir(pkgName, parentPkgDir, rootNodeModules, realNodeModules) {
  const segments = pkgName.split('/');
  /** @type {string[]} */
  const candidates = [];
  /** @type {Set<string>} */
  const seen = new Set();

  const pushCandidate = (cand) => {
    const key = process.platform === 'win32' ? cand.toLowerCase() : cand;
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(cand);
    }
  };

  if (parentPkgDir) {
    let cur = path.resolve(parentPkgDir);
    const normRootNm = process.platform === 'win32' ? realNodeModules.toLowerCase() : realNodeModules;
    while (isInsideDir(cur, realNodeModules)) {
      const normCur = process.platform === 'win32' ? cur.toLowerCase() : cur;
      if (normCur === normRootNm) {
        pushCandidate(path.join(cur, ...segments));
        break;
      }
      if (path.basename(cur) === 'node_modules') {
        pushCandidate(path.join(cur, ...segments));
      } else {
        pushCandidate(path.join(cur, 'node_modules', ...segments));
      }
      const next = path.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }
  pushCandidate(path.join(realNodeModules, ...segments));
  if (rootNodeModules !== realNodeModules) {
    pushCandidate(path.join(rootNodeModules, ...segments));
  }

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (!isInsideDir(candidate, realNodeModules) && !isInsideDir(candidate, rootNodeModules)) continue;
    try {
      const realDir = fs.realpathSync(candidate);
      if (!isInsideDir(realDir, realNodeModules)) continue;
      if (fs.statSync(realDir).isDirectory()) {
        return realDir;
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

/**
 * Resolve main and static subpath ESM entrypoints for an installed npm package.
 * Returns `true` if at least one browser-safe entry or subpath was registered.
 * @param {string} pkgName
 * @param {string} realPkgDir
 * @param {string} realNodeModules
 * @param {Record<string, any>} pkgJson
 * @param {Record<string, string>} imports
 * @param {string[]} warnings
 * @returns {boolean}
 */
function registerPackageExports(pkgName, realPkgDir, realNodeModules, pkgJson, imports, warnings) {
  if (pkgJson.browser === false) {
    warnings.push(
      `Package "${pkgName}" disables browser usage ("browser": false) and was skipped for browser ESM import map.`,
    );
    return false;
  }

  const isModuleType = pkgJson.type === 'module';
  let mainTarget = null;
  let mainCheckedViaExports = false;
  let mainDisabledForBrowser = false;
  let cjsReason = '';
  let registeredAny = false;

  const exportsField = pkgJson.exports;
  const hasExplicitExports = exportsField !== undefined && exportsField !== null;
  let allowPrefixExport = !hasExplicitExports;

  if (hasExplicitExports) {
    if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
      mainCheckedViaExports = true;
      const res = resolveExportCondition(exportsField, { isModuleType });
      mainTarget = res.target;
      if (res.explicitlyDisabled) {
        mainDisabledForBrowser = true;
      } else if (!mainTarget && res.sawOnlyRequire) {
        cjsReason = 'exports only defines a "require" (CommonJS) entry';
      } else if (!mainTarget && res.sawOnlyCjs) {
        cjsReason = 'exports only resolves to CommonJS (.cjs or .js without "type": "module")';
      }
    } else if (typeof exportsField === 'object') {
      if (isSubpathExportsMap(exportsField)) {
        let hasWildcardExport = false;
        let hasDisabledSubpath = false;
        if (Object.prototype.hasOwnProperty.call(exportsField, '.')) {
          mainCheckedViaExports = true;
          const dotRes = resolveExportCondition(exportsField['.'], { isModuleType });
          mainTarget = dotRes.target;
          if (dotRes.explicitlyDisabled) {
            mainDisabledForBrowser = true;
          } else if (!mainTarget && dotRes.sawOnlyRequire) {
            cjsReason = 'exports["."] only defines a "require" (CommonJS) entry';
          } else if (!mainTarget && dotRes.sawOnlyCjs) {
            cjsReason = 'exports["."] only resolves to CommonJS (.cjs or .js without "type": "module")';
          }
        }
        // Static string subpath exports (e.g. "./foo", "./styles.css") and encapsulation checks
        for (const [subKey, subVal] of Object.entries(exportsField)) {
          if (subKey === '.') continue;
          if (subKey === './*' || subKey === './') {
            if (subVal !== null && subVal !== false) {
              const wcRes = resolveExportCondition(subVal, {
                isModuleType: isModuleType || typeof subVal === 'string',
              });
              if (wcRes.explicitlyDisabled) {
                hasDisabledSubpath = true;
              } else if (wcRes.target && !isCjsExtension(wcRes.target)) {
                hasWildcardExport = true;
              }
            }
            continue;
          }
          if (subVal === null || subVal === false) {
            hasDisabledSubpath = true;
            continue;
          }
          if (!subKey.startsWith('./')) continue;
          if (subKey.includes('*')) {
            // Support directory prefix wildcards such as `"./components/*": "./components/*"`
            if (subKey.endsWith('/*') && subKey.indexOf('*') === subKey.length - 1) {
              const staticPrefix = subKey.slice(0, -2);
              if (!isValidExportSubpathKey(staticPrefix)) {
                warnings.push(`Skipped unsafe export subpath "${subKey}" in package "${pkgName}".`);
                continue;
              }
              const subPrefix = subKey.slice(2, -1); // e.g. "components/"
              const wcRes = resolveExportCondition(subVal, {
                isModuleType: isModuleType || typeof subVal === 'string',
              });
              if (
                wcRes.target &&
                typeof wcRes.target === 'string' &&
                wcRes.target.endsWith('/*') &&
                wcRes.target.indexOf('*') === wcRes.target.length - 1 &&
                !wcRes.target.includes('\0') &&
                !wcRes.target.includes('\\') &&
                !isCjsExtension(wcRes.target)
              ) {
                const dirRel = wcRes.target.slice(0, -2) || '.';
                const absDir = path.resolve(realPkgDir, dirRel);
                try {
                  if (isInsideDir(absDir, realPkgDir)) {
                    const realSubDir = fs.realpathSync(absDir);
                    if (
                      isInsideDir(realSubDir, realPkgDir) &&
                      isInsideDir(realSubDir, realNodeModules) &&
                      fs.statSync(realSubDir).isDirectory()
                    ) {
                      const relDirPosix = path.relative(realPkgDir, realSubDir).split(path.sep).join('/');
                      if (
                        relDirPosix &&
                        relDirPosix
                          .split('/')
                          .some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.'))
                      ) {
                        continue;
                      }
                      const fullSpecPrefix = `${pkgName}/${subPrefix}`;
                      if (!FORBIDDEN_KEYS.has(fullSpecPrefix)) {
                        imports[fullSpecPrefix] = relDirPosix
                          ? `${NPM_PREFIX}${pkgName}/${relDirPosix}/`
                          : `${NPM_PREFIX}${pkgName}/`;
                        registeredAny = true;
                      }
                    }
                  }
                } catch {}
              }
            }
            continue;
          }
          if (!isValidExportSubpathKey(subKey)) {
            warnings.push(`Skipped unsafe export subpath "${subKey}" in package "${pkgName}".`);
            continue;
          }
          const subRes = resolveExportCondition(subVal, { isModuleType });
          if (subRes.explicitlyDisabled) {
            hasDisabledSubpath = true;
            continue;
          }
          if (!subRes.target || isCjsExtension(subRes.target)) continue;
          if (isBrowserDisabledTarget(pkgJson, subRes.target)) continue;
          const realSub = resolveSafePackageFile(subRes.target, realPkgDir, realNodeModules);
          if (!realSub) continue;
          const relPosix = path.relative(realPkgDir, realSub).split(path.sep).join('/');
          if (!isSafeNpmAssetPath(relPosix)) continue;
          const fullSpec = `${pkgName}/${subKey.slice(2)}`;
          if (FORBIDDEN_KEYS.has(fullSpec)) continue;
          imports[fullSpec] = `${NPM_PREFIX}${pkgName}/${relPosix}`;
          registeredAny = true;
        }
        allowPrefixExport = hasWildcardExport && !hasDisabledSubpath;
      } else {
        mainCheckedViaExports = true;
        const res = resolveExportCondition(exportsField, { isModuleType });
        mainTarget = res.target;
        if (res.explicitlyDisabled) {
          mainDisabledForBrowser = true;
        } else if (!mainTarget && res.sawOnlyRequire) {
          cjsReason = 'exports only defines a "require" (CommonJS) entry';
        } else if (!mainTarget && res.sawOnlyCjs) {
          cjsReason = 'exports only resolves to CommonJS (.cjs or .js without "type": "module")';
        }
      }
    }
  }

  // Fallback chain when `exports` did not yield a `.` target
  if (!mainTarget && !mainCheckedViaExports) {
    const browserStr = typeof pkgJson.browser === 'string' && pkgJson.browser.length > 0 ? pkgJson.browser : null;
    const browserIsEsm =
      browserStr !== null &&
      (browserStr.toLowerCase().endsWith('.mjs') || (isModuleType && !isCjsExtension(browserStr)));

    if (browserIsEsm) {
      mainTarget = browserStr;
    } else if (
      typeof pkgJson.module === 'string' &&
      pkgJson.module.length > 0 &&
      !isCjsExtension(pkgJson.module)
    ) {
      mainTarget = pkgJson.module;
    } else if (browserStr !== null) {
      cjsReason = `browser "${browserStr}" is not an ES module (missing "exports"/"module" and "type": "module")`;
    } else if (typeof pkgJson.main === 'string' && pkgJson.main.length > 0) {
      const mainStr = pkgJson.main;
      if (mainStr.toLowerCase().endsWith('.mjs') || (isModuleType && !isCjsExtension(mainStr))) {
        mainTarget = mainStr;
      } else {
        cjsReason = `main "${mainStr}" is not an ES module (missing "exports"/"module" and "type": "module")`;
      }
    } else {
      // Check conventional index.mjs or (if type: "module") index.js
      if (resolveSafePackageFile('./index.mjs', realPkgDir, realNodeModules)) {
        mainTarget = './index.mjs';
      } else if (isModuleType && resolveSafePackageFile('./index.js', realPkgDir, realNodeModules)) {
        mainTarget = './index.js';
      } else if (resolveSafePackageFile('./index.js', realPkgDir, realNodeModules)) {
        cjsReason = 'only CJS index.js found without "type": "module"';
      }
    }
  }

  if (mainDisabledForBrowser || (mainTarget && isBrowserDisabledTarget(pkgJson, mainTarget))) {
    warnings.push(
      `Package "${pkgName}" disables browser entry ("browser": false) and was skipped for browser ESM import map.`,
    );
    return registeredAny;
  }

  if (mainTarget) {
    if (isCjsExtension(mainTarget)) {
      warnings.push(
        `Package "${pkgName}" resolved to CommonJS file "${mainTarget}" and cannot be loaded natively as a browser ES module.`,
      );
      return registeredAny;
    }
    const realMain = resolveSafePackageFile(mainTarget, realPkgDir, realNodeModules);
    if (realMain) {
      const relPosix = path.relative(realPkgDir, realMain).split(path.sep).join('/');
      if (!isSafeNpmAssetPath(relPosix)) {
        warnings.push(`Package "${pkgName}" entrypoint "${mainTarget}" is not a browser-safe frontend asset.`);
        return registeredAny;
      }
      imports[pkgName] = `${NPM_PREFIX}${pkgName}/${relPosix}`;
      if (allowPrefixExport) {
        imports[`${pkgName}/`] = `${NPM_PREFIX}${pkgName}/`;
      }
      registeredAny = true;
    } else {
      warnings.push(`Package "${pkgName}" entrypoint "${mainTarget}" could not be safely resolved inside package directory.`);
    }
  } else if (cjsReason) {
    warnings.push(
      `Package "${pkgName}" appears CommonJS-only (${cjsReason}) and was skipped for browser ESM import map.`,
    );
  }

  return registeredAny;
}

/**
 * Discover browser-compatible ESM packages installed in `<appDir>/node_modules/`
 * based on `<appDir>/package.json` `dependencies` (and their transitive `dependencies`).
 *
 * Returns empty null-prototype maps with zero overhead if `<appDir>/node_modules/` does not exist.
 *
 * @param {string} appDir
 * @param {{ maxDepth?: number, maxPackages?: number }} [options]
 * @returns {{ imports: Record<string, string>, packageDirs: Record<string, string>, warnings: string[] }}
 */
export function discoverNpmImports(appDir, options = {}) {
  /** @type {Record<string, string>} */
  const imports = Object.create(null);
  /** @type {Record<string, string>} */
  const packageDirs = Object.create(null);
  /** @type {string[]} */
  const warnings = [];

  if (typeof appDir !== 'string' || appDir.length === 0) {
    return { imports, packageDirs, warnings };
  }

  const absAppDir = path.resolve(appDir);
  const nodeModulesDir = path.join(absAppDir, 'node_modules');

  // Fast-path: zero-dep apps have no node_modules directory
  let realNodeModules;
  try {
    if (!fs.statSync(nodeModulesDir).isDirectory()) {
      return { imports, packageDirs, warnings };
    }
    realNodeModules = fs.realpathSync(nodeModulesDir);
  } catch {
    return { imports, packageDirs, warnings };
  }

  const rootPkg = readJsonSafe(path.join(absAppDir, 'package.json'));
  if (!rootPkg || !rootPkg.dependencies || typeof rootPkg.dependencies !== 'object') {
    return { imports, packageDirs, warnings };
  }

  const maxDepth = typeof options.maxDepth === 'number' && options.maxDepth >= 0
    ? options.maxDepth
    : DEFAULT_MAX_DEPTH;
  const maxPackages = typeof options.maxPackages === 'number' && options.maxPackages > 0
    ? options.maxPackages
    : DEFAULT_MAX_PACKAGES;

  /** @type {Array<{ name: string, parentDir: string | null, depth: number }>} */
  const queue = [];
  for (const depName of Object.keys(rootPkg.dependencies)) {
    queue.push({ name: depName, parentDir: null, depth: 0 });
  }

  /** @type {Set<string>} */
  const visited = new Set();

  while (queue.length > 0) {
    const item = queue.shift();
    if (!item) break;
    const { name, parentDir, depth } = item;

    if (depth > maxDepth) {
      warnings.push(`Max dependency discovery depth (${maxDepth}) exceeded at "${name}".`);
      continue;
    }
    if (!isValidPackageName(name)) {
      warnings.push(`Skipped invalid package name in dependencies: "${name}".`);
      continue;
    }
    if (visited.has(name)) continue;
    if (visited.size >= maxPackages) {
      warnings.push(`Max npm package discovery limit (${maxPackages}) reached.`);
      break;
    }
    visited.add(name);

    const realPkgDir = locatePackageDir(name, parentDir, nodeModulesDir, realNodeModules);
    if (!realPkgDir) {
      warnings.push(`Dependency "${name}" not found safely inside node_modules/.`);
      continue;
    }

    const pkgJson = readJsonSafe(path.join(realPkgDir, 'package.json'));
    if (!pkgJson) {
      warnings.push(`Dependency "${name}" is missing a valid package.json.`);
      continue;
    }

    const registered = registerPackageExports(name, realPkgDir, realNodeModules, pkgJson, imports, warnings);
    if (registered) {
      packageDirs[name] = realPkgDir;
      if (pkgJson.dependencies && typeof pkgJson.dependencies === 'object') {
        for (const childDep of Object.keys(pkgJson.dependencies)) {
          if (!visited.has(childDep)) {
            queue.push({ name: childDep, parentDir: realPkgDir, depth: depth + 1 });
          }
        }
      }
      // Also traverse installed peerDependencies (e.g. npm v7+ auto-installed @nulweld/web & @nulweld/styles)
      if (pkgJson.peerDependencies && typeof pkgJson.peerDependencies === 'object') {
        for (const peerDep of Object.keys(pkgJson.peerDependencies)) {
          if (visited.has(peerDep) || !isValidPackageName(peerDep)) continue;
          const peerDir = locatePackageDir(peerDep, realPkgDir, nodeModulesDir, realNodeModules);
          if (peerDir) {
            queue.push({ name: peerDep, parentDir: realPkgDir, depth: depth + 1 });
          }
        }
      }
    }
  }

  return { imports, packageDirs, warnings };
}

/**
 * Safely resolve a `/__npm/<pkg>/<subpath>` (including scoped `/__npm/@scope/pkg/<subpath>`)
 * URL path to an absolute real file path inside `packageDirs[pkg]`.
 * Returns `null` on traversal attempts, null bytes, symlink escapes, unknown packages, or missing files.
 *
 * @param {string} urlPath
 * @param {string} appDir
 * @param {Record<string, string>} packageDirs
 * @returns {string | null}
 */
export function resolveNpmRequest(urlPath, appDir, packageDirs) {
  if (typeof urlPath !== 'string' || !urlPath.startsWith(NPM_PREFIX)) {
    return null;
  }
  if (!packageDirs || typeof packageDirs !== 'object') {
    return null;
  }

  // Strip query string / fragment before checking path
  const rawPathname = urlPath.split(/[?#]/, 1)[0];

  // Raw pre-decode security checks (block encoded dots, backslashes, null bytes)
  if (
    rawPathname.includes('\0') ||
    rawPathname.includes('\\') ||
    /%00/i.test(rawPathname) ||
    /%2e/i.test(rawPathname) ||
    /%5c/i.test(rawPathname)
  ) {
    return null;
  }

  let decoded;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }

  if (!decoded.startsWith(NPM_PREFIX) || decoded.includes('\0') || decoded.includes('\\')) {
    return null;
  }

  const remainder = decoded.slice(NPM_PREFIX.length);
  if (!remainder) return null;

  const segments = remainder.split('/');
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || seg === '.' || seg === '..') {
      return null;
    }
  }

  let pkgName;
  let subSegments;
  if (segments[0].startsWith('@')) {
    if (segments.length < 3) return null;
    pkgName = `${segments[0]}/${segments[1]}`;
    subSegments = segments.slice(2);
  } else {
    if (segments.length < 2) return null;
    pkgName = segments[0];
    subSegments = segments.slice(1);
  }

  if (!isValidPackageName(pkgName) || FORBIDDEN_KEYS.has(pkgName)) {
    return null;
  }
  if (!Object.prototype.hasOwnProperty.call(packageDirs, pkgName)) {
    return null;
  }

  const requestedRelPosix = subSegments.join('/');
  if (!isSafeNpmAssetPath(requestedRelPosix)) {
    return null;
  }

  const registeredDir = packageDirs[pkgName];
  if (typeof registeredDir !== 'string' || !registeredDir) {
    return null;
  }

  let realPkgDir;
  try {
    realPkgDir = fs.realpathSync(registeredDir);
  } catch {
    return null;
  }

  // Enforce node_modules boundary when appDir is supplied
  let realNodeModules = null;
  if (typeof appDir === 'string' && appDir.length > 0) {
    try {
      realNodeModules = fs.realpathSync(path.join(path.resolve(appDir), 'node_modules'));
      if (!isInsideDir(realPkgDir, realNodeModules)) {
        return null;
      }
    } catch {
      return null;
    }
  }

  const candidate = path.resolve(realPkgDir, ...subSegments);
  if (!isInsideDir(candidate, realPkgDir)) {
    return null;
  }

  try {
    const realTarget = fs.realpathSync(candidate);
    if (!isInsideDir(realTarget, realPkgDir)) {
      return null;
    }
    if (realNodeModules && !isInsideDir(realTarget, realNodeModules)) {
      return null;
    }
    const realRelPosix = path.relative(realPkgDir, realTarget).split(path.sep).join('/');
    if (!isSafeNpmAssetPath(realRelPosix)) {
      return null;
    }
    if (!fs.statSync(realTarget).isFile()) {
      return null;
    }
    return realTarget;
  } catch {
    return null;
  }
}
