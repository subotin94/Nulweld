/**
 * Zero-dependency auditor (`audit`) enforcing 0 external deps, 0 `node_modules`,
 * 0 forbidden lockfiles/install scripts, 0 external CDN URLs, and strict
 * browser-vs-Node `node:*` import boundaries.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  BROWSER_ONLY_PREFIXES,
  CLI_PACKAGES_DIR,
  FORBIDDEN_DEP_FIELDS,
  FORBIDDEN_INSTALL_SCRIPTS,
  FORBIDDEN_LOCKFILES,
  NODE_BACKEND_PREFIXES,
  NON_RESOURCE_LINK_RELS,
  OFFICIAL_NULWELD_BACKEND_PACKAGES,
} from './constants.mjs';
import { findWorkspaceRoot, isPathInside, sha256Hex, toPosix, validateSafeDiskPath } from './utils.mjs';
import {
  analyzeDynamicImportsFromTokens,
  extractBoundDynamicImportSpecifiers,
  extractImportSpecifiers,
  extractRequireSpecifiers,
  extractStyleReferences,
  stripStyleCommentsPreserveStringsAndUrls,
  tokenizeJS,
} from './lexer.mjs';
import { parseHtmlTagAttrs, scanHtmlTags } from './html.mjs';
import { transformJsx } from '../tsx-compiler.mjs';
import { loadWorkspace, resolveWorkspaceLibSpecifier, sameDiskPath } from './workspace.mjs';
import {
  checkWorkspaceBoundaries,
  isNodeAllowedByWorkspace,
  isTokenEnforcedByWorkspace,
} from './boundaries.mjs';
import {
  GLYPHS,
  createStyler,
  formatCard,
  getNulweldVersion,
  supportsColor,
} from './terminal.mjs';

function isClientSubdir(relPath) {
  return /^packages\/[^/]+\/client\//.test(relPath);
}

/**
 * Determines whether a file is allowed to import `node:*` built-ins:
 * - Strictly FORBIDDEN in browser-only packages (`packages/core`, `router`, `i18n`, `http`, `schema`,
 *   `components`, `styles` runtime, `demo/`, `demo-fullstack/web/`, and any `packages/∗/client/`).
 * - ALLOWED in Node-side backend packages (`packages/orm/`, `packages/server/`, `packages/cli/`,
 *   `packages/devtools/` server files, `packages/admin/` server files, `demo-fullstack/server/`,
 *   `server/`, `tests/`), and standalone `.mjs`/`.mts`/`.cjs`/`.cts` Node scripts outside browser dirs.
 */
export function isNodeAllowedFile(relPath, ext) {
  const posix = toPosix(relPath);
  if (isClientSubdir(posix)) return false;
  if (posix === 'packages/styles/sync-styles.mjs') return true;
  for (const prefix of BROWSER_ONLY_PREFIXES) {
    if (posix.startsWith(prefix)) return false;
  }
  if (ext === '.tsx' || ext === '.jsx') return false;
  for (const prefix of NODE_BACKEND_PREFIXES) {
    if (posix.startsWith(prefix)) return true;
  }
  if (ext === '.mjs' || ext === '.mts' || ext === '.cjs' || ext === '.cts') return true;
  return false;
}

function collectNulweldPackagesFromDir(packagesDir, exact, prefixes) {
  if (!packagesDir || !fs.existsSync(packagesDir) || !fs.statSync(packagesDir).isDirectory()) {
    return;
  }
  for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgPath = path.join(packagesDir, entry.name, 'package.json');
    if (!fs.existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (typeof pkg?.name !== 'string' || !pkg.name.startsWith('@nulweld/')) continue;
      exact.add(pkg.name);
      if (pkg.exports && typeof pkg.exports === 'object' && !Array.isArray(pkg.exports)) {
        for (const sub of Object.keys(pkg.exports)) {
          if (sub === '.') {
            exact.add(pkg.name);
          } else if (sub.startsWith('./')) {
            const cleanSub = sub.slice(2);
            if (cleanSub.endsWith('/*')) {
              prefixes.add(`${pkg.name}/${cleanSub.slice(0, -1)}`);
            } else {
              exact.add(`${pkg.name}/${cleanSub}`);
            }
          }
        }
      }
    } catch {
      // Malformed package.json will be caught by validateZeroDepPackageJson
    }
  }
}

function discoverWorkspaceNulweldPackages(targetDir) {
  const exact = new Set();
  const prefixes = new Set();
  const localPackagesDir = path.join(targetDir, 'packages');
  if (fs.existsSync(localPackagesDir) && fs.statSync(localPackagesDir).isDirectory()) {
    collectNulweldPackagesFromDir(localPackagesDir, exact, prefixes);
    return { exact, prefixes };
  }
  // Standalone project outside monorepo: recognize official @nulweld/* backend packages
  // (still only permitted in Node-side files or type-only imports — browser files cannot import them!)
  collectNulweldPackagesFromDir(CLI_PACKAGES_DIR, exact, prefixes);
  for (const spec of OFFICIAL_NULWELD_BACKEND_PACKAGES) {
    exact.add(spec);
  }
  return { exact, prefixes };
}

function matchesWorkspacePackage(spec, workspacePkgs) {
  if (!workspacePkgs) return false;
  if (workspacePkgs.exact.has(spec)) return true;
  for (const prefix of workspacePkgs.prefixes) {
    if (spec.startsWith(prefix)) return true;
  }
  return false;
}

function isAllowedImportSpecifier(
  spec,
  importsMap,
  isNodeModuleFile,
  workspacePkgs = null,
  isTypeOnly = false,
  workspace = null
) {
  if (spec.startsWith('node:')) {
    return isNodeModuleFile;
  }
  if (isExternalOrSchemeUrl(spec)) {
    return false;
  }
  if (spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/')) {
    return true;
  }
  if (Object.prototype.hasOwnProperty.call(importsMap, spec)) {
    return true;
  }
  for (const key of Object.keys(importsMap)) {
    if (key.endsWith('/') && spec.startsWith(key)) {
      return true;
    }
  }
  if (workspace?.isWorkspace) {
    const libHit = resolveWorkspaceLibSpecifier(workspace, spec);
    if (libHit) {
      if (isTypeOnly || isNodeModuleFile) return true;
      if (libHit.project.runtime === 'browser' || libHit.project.runtime === 'isomorphic') {
        return true;
      }
      return false;
    }
  }
  if ((isNodeModuleFile || isTypeOnly) && matchesWorkspacePackage(spec, workspacePkgs)) {
    return true;
  }
  return false;
}

function isMinimumNode24Range(range) {
  if (typeof range !== 'string') return false;
  const trimmed = range.trim();
  const match = /^(?:>=|\^)\s*(\d+)(?:\.\d+(?:\.\d+)?)?$/.exec(trimmed);
  if (!match) return false;
  return Number(match[1]) >= 24;
}

const OFFICIAL_FIRST_PARTY_NULWELD_PACKAGES = new Set([
  'nulweld',
  'create-nulweld',
  '@nulweld/web',
  '@nulweld/router',
  '@nulweld/i18n',
  '@nulweld/http',
  '@nulweld/schema',
  '@nulweld/orm',
  '@nulweld/server',
  '@nulweld/devtools',
  '@nulweld/admin',
  '@nulweld/styles',
  '@nulweld/components',
  '@nulweld/cli',
]);

const SEMVER_X = '(?:0|[1-9]\\d*|x|X|\\*)';
const SEMVER_PRERELEASE =
  '(?:-(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)(?:\\.(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*))*)?';
const SEMVER_BUILD = '(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?';
const PLAIN_SEMVER_RE = new RegExp(
  `^(?:\\*|[xX]|${SEMVER_X}(?:\\.${SEMVER_X}(?:\\.${SEMVER_X}${SEMVER_PRERELEASE}${SEMVER_BUILD})?)?)$`,
);
const SINGLE_SEMVER_COMPARATOR_RE = new RegExp(
  `^(?:\\*|[xX]|(?:\\^|~|>=|<=|>|<|=)?${SEMVER_X}(?:\\.${SEMVER_X}(?:\\.${SEMVER_X}${SEMVER_PRERELEASE}${SEMVER_BUILD})?)?)$`,
);
const EXACT_SEMVER_RE = new RegExp(
  `^(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)${SEMVER_PRERELEASE}${SEMVER_BUILD}$`,
);

function isFirstPartyNulweldPackage(name) {
  return typeof name === 'string' && OFFICIAL_FIRST_PARTY_NULWELD_PACKAGES.has(name);
}

function isValidExactSemver(version) {
  return typeof version === 'string' && version.length <= 128 && EXACT_SEMVER_RE.test(version.trim());
}

function isValidCleanSemverRange(spec) {
  if (typeof spec !== 'string') return false;
  const trimmed = spec.trim();
  if (!trimmed || trimmed.length > 128) return false;
  if (/[:/\\@#?\0\r\n]/.test(trimmed)) return false;
  const orParts = trimmed.split('||');
  for (const rawBranch of orParts) {
    const branch = rawBranch.trim();
    if (!branch) return false;
    if (/\s-\s/.test(branch)) {
      const bounds = branch.split(/\s+-\s+/);
      if (bounds.length !== 2) return false;
      if (!PLAIN_SEMVER_RE.test(bounds[0].trim()) || !PLAIN_SEMVER_RE.test(bounds[1].trim())) {
        return false;
      }
      continue;
    }
    const tokens = branch.split(/\s+/);
    for (const tok of tokens) {
      if (!SINGLE_SEMVER_COMPARATOR_RE.test(tok)) return false;
    }
  }
  return true;
}

function isAllowedLockfileResolvedUrl(expectedPkgName, resolved) {
  if (typeof resolved !== 'string' || !resolved.trim()) return false;
  let parsed;
  try {
    parsed = new URL(resolved);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return false;
  }
  if (decodedPath.includes('..') || decodedPath.includes('\\') || decodedPath.includes('\0')) {
    return false;
  }
  const shortName = expectedPkgName.startsWith('@nulweld/')
    ? expectedPkgName.slice('@nulweld/'.length)
    : expectedPkgName;
  const marker = '/-/';
  const markerIdx = decodedPath.lastIndexOf(marker);
  if (markerIdx === -1) return false;
  const beforeMarker = decodedPath.slice(0, markerIdx);
  const fileName = decodedPath.slice(markerIdx + marker.length);
  if (fileName.includes('/') || !fileName.endsWith('.tgz')) return false;
  const expectedPrefix = `${shortName}-`;
  if (!fileName.startsWith(expectedPrefix)) return false;
  const verPart = fileName.slice(expectedPrefix.length, -4);
  if (!isValidExactSemver(verPart)) return false;
  if (!beforeMarker.endsWith(`/${expectedPkgName}`)) return false;
  return true;
}

const CMD_SHIM_RE =
  /^@ECHO off\r?\nGOTO start\r?\n:find_dp0\r?\nSET dp0=%~dp0\r?\nEXIT \/b\r?\n:start\r?\nSETLOCAL\r?\nCALL :find_dp0\r?\n(?:(?:\r?\n|IF EXIST "%dp0%\\node\.exe" \(\r?\n|  SET "_prog=%dp0%\\node\.exe"\r?\n|\) ELSE \(\r?\n|  SET "_prog=node"\r?\n|  SET PATHEXT=%PATHEXT:;\.JS;=;%\r?\n|\)\r?\n)*)endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%"\s+"%dp0%\\([^"\r\n]+)"\s+%\*\r?\n?$/;
const PS1_SHIM_RE =
  /^#!\/usr\/bin\/env pwsh\r?\n\$basedir=Split-Path \$MyInvocation\.MyCommand\.Definition -Parent\r?\n[\r\n]+\$exe=""\r?\nif \(\$PSVersionTable\.PSVersion -lt "6\.0" -or \$IsWindows\) \{\r?\n(?:  #[^\r\n]*\r?\n)*  \$exe="\.exe"\r?\n\}\r?\n\$ret=0\r?\nif \(Test-Path "\$basedir\/node(?:\$exe|\.exe)?"\) \{\r?\n(?:  #[^\r\n]*\r?\n)*  if \(\$MyInvocation\.ExpectingInput\) \{\r?\n    \$input \| & "\$basedir\/node(?:\$exe|\.exe)?"\s+"\$basedir\/([^"\r\n]+)" \$args\r?\n  \} else \{\r?\n    & "\$basedir\/node(?:\$exe|\.exe)?"\s+"\$basedir\/([^"\r\n]+)" \$args\r?\n  \}\r?\n  \$ret=\$LASTEXITCODE\r?\n\} else \{\r?\n(?:  #[^\r\n]*\r?\n)*  if \(\$MyInvocation\.ExpectingInput\) \{\r?\n    \$input \| & "node(?:\$exe|\.exe)?"\s+"\$basedir\/([^"\r\n]+)" \$args\r?\n  \} else \{\r?\n    & "node(?:\$exe|\.exe)?"\s+"\$basedir\/([^"\r\n]+)" \$args\r?\n  \}\r?\n  \$ret=\$LASTEXITCODE\r?\n\}\r?\nexit \$ret\r?\n?$/;
const SH_SHIM_RE =
  /^#!\/bin\/sh\r?\nbasedir=\$\(dirname "\$\(echo "\$0" \| sed -e 's,\\\\,\/,g'\)"\)\r?\n\r?\ncase `uname` in\r?\n    \*CYGWIN\*\|\*MINGW\*\|\*MSYS\*\)\r?\n        if command -v cygpath > \/dev\/null 2>&1; then\r?\n            basedir=`cygpath -w "\$basedir"`\r?\n        fi\r?\n    ;;\r?\nesac\r?\n\r?\nif \[ -x "\$basedir\/node(?:\.exe)?" \]; then\r?\n  exec "\$basedir\/node(?:\.exe)?"\s+"\$basedir\/([^"\r\n]+)" "\$@"\r?\nelse ?\r?\n  exec node\s+"\$basedir\/([^"\r\n]+)" "\$@"\r?\nfi\r?\n?$/;

function isForbiddenBooleanBundleField(field, val) {
  return val === true && (field === 'bundledDependencies' || field === 'bundleDependencies');
}

function validatePeerDependenciesMap(peerDeps, filePath, violations, contextPrefix = '') {
  if (!peerDeps || typeof peerDeps !== 'object' || Array.isArray(peerDeps)) return;
  for (const [peer, peerRange] of Object.entries(peerDeps)) {
    if (!peer.startsWith('@nulweld/') || !isFirstPartyNulweldPackage(peer)) {
      violations.push({
        type: 'external_peer_dependency',
        file: filePath,
        specifier: peer,
        message: `Non-official peerDependency "${peer}" in ${contextPrefix}${filePath}`,
      });
    } else if (!isValidCleanSemverRange(peerRange)) {
      violations.push({
        type: 'external_peer_dependency',
        file: filePath,
        specifier: `${peer}@${typeof peerRange === 'string' ? peerRange : JSON.stringify(peerRange)}`,
        message: `Forbidden non-semver peerDependency "${peer}": ${JSON.stringify(peerRange)} in ${contextPrefix}${filePath}`,
      });
    }
  }
}

function validatePnpmOverrides(manifestObj, filePath, violations, contextPrefix = '') {
  if (!manifestObj?.pnpm || typeof manifestObj.pnpm !== 'object' || Array.isArray(manifestObj.pnpm)) return;
  const pnpmOverrides = manifestObj.pnpm.overrides;
  if (pnpmOverrides && typeof pnpmOverrides === 'object' && !Array.isArray(pnpmOverrides) && Object.keys(pnpmOverrides).length > 0) {
    violations.push({
      type: 'external_dependency',
      file: filePath,
      field: 'pnpm.overrides',
      message: `Forbidden non-empty "pnpm.overrides" (${Object.keys(pnpmOverrides).join(', ')}) in ${contextPrefix}${filePath}`,
    });
  }
}

function isInsideAuditedFirstPartyPackage(auditedPkgRealDirs, realTarget) {
  for (const pkgRealDir of auditedPkgRealDirs) {
    if (isPathInside(pkgRealDir, realTarget)) return true;
  }
  return false;
}

function extractNpmShimTargetRel(entryName, filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size === 0 || stat.size > 4096) return null;
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  const lower = entryName.toLowerCase();
  if (lower.endsWith('.cmd')) {
    const m = CMD_SHIM_RE.exec(content);
    return m ? m[1].replace(/\\/g, '/') : null;
  }
  if (lower.endsWith('.ps1')) {
    const m = PS1_SHIM_RE.exec(content);
    if (!m) return null;
    const targets = [m[1], m[2], m[3], m[4]].map((t) => t.replace(/\\/g, '/'));
    return targets.every((t) => t === targets[0]) ? targets[0] : null;
  }
  if (!path.extname(entryName)) {
    const m = SH_SHIM_RE.exec(content);
    if (!m) return null;
    const t1 = m[1].replace(/\\/g, '/');
    const t2 = m[2].replace(/\\/g, '/');
    return t1 === t2 ? t1 : null;
  }
  return null;
}

function auditNodeModulesBinDir(binDirPath, binRelPath, realNodeModules, auditedPkgRealDirs, violations) {
  let realBinDir;
  try {
    realBinDir = fs.realpathSync(binDirPath);
    if (!fs.statSync(realBinDir).isDirectory() || !isPathInside(realNodeModules, realBinDir)) {
      violations.push({
        type: 'node_modules',
        file: binRelPath,
        message: `Invalid or escaping node_modules/.bin directory at ${binRelPath}`,
      });
      return;
    }
  } catch {
    violations.push({
      type: 'node_modules',
      file: binRelPath,
      message: `Unreadable or broken node_modules/.bin directory at ${binRelPath}`,
    });
    return;
  }

  const binEntries = fs.readdirSync(realBinDir, { withFileTypes: true });
  for (const entry of binEntries) {
    const lowerName = entry.name.toLowerCase();
    const childPath = path.join(realBinDir, entry.name);
    const childRel = `${binRelPath}/${entry.name}`;

    if (lowerName === 'node_modules') {
      violations.push({
        type: 'node_modules',
        file: childRel,
        message: `Forbidden nested node_modules found inside ${binRelPath} at ${childRel}`,
      });
      continue;
    }

    if (entry.isSymbolicLink()) {
      let realTarget;
      try {
        realTarget = fs.realpathSync(childPath);
      } catch {
        violations.push({
          type: 'node_modules',
          file: childRel,
          message: `Broken symlink found in ${binRelPath} at ${childRel}`,
        });
        continue;
      }
      if (!isPathInside(realNodeModules, realTarget)) {
        violations.push({
          type: 'node_modules',
          file: childRel,
          message: `Symlink in ${binRelPath} escapes node_modules boundary: ${childRel}`,
        });
        continue;
      }
      let targetIsFile = false;
      try {
        targetIsFile = fs.statSync(realTarget).isFile();
      } catch {}
      if (!targetIsFile || !isInsideAuditedFirstPartyPackage(auditedPkgRealDirs, realTarget)) {
        violations.push({
          type: 'node_modules',
          file: childRel,
          message: `Entry in ${binRelPath} does not resolve to an audited first-party Nulweld package: ${childRel}`,
        });
      }
      continue;
    }

    if (entry.isDirectory()) {
      violations.push({
        type: 'node_modules',
        file: childRel,
        message: `Forbidden directory found inside ${binRelPath}: ${childRel}`,
      });
      continue;
    }

    if (entry.isFile()) {
      const targetRel = extractNpmShimTargetRel(entry.name, childPath);
      if (!targetRel) {
        violations.push({
          type: 'node_modules',
          file: childRel,
          message: `Unverified executable or non-shim file in ${binRelPath} does not target an audited first-party Nulweld package: ${childRel}`,
        });
        continue;
      }
      const candidateTarget = path.resolve(realBinDir, targetRel);
      let realTarget;
      try {
        realTarget = fs.realpathSync(candidateTarget);
      } catch {
        violations.push({
          type: 'node_modules',
          file: childRel,
          message: `Shim in ${binRelPath} points to missing target "${targetRel}": ${childRel}`,
        });
        continue;
      }
      if (!isPathInside(realNodeModules, realTarget)) {
        violations.push({
          type: 'node_modules',
          file: childRel,
          message: `Shim in ${binRelPath} escapes node_modules boundary: ${childRel}`,
        });
        continue;
      }
      let targetIsFile = false;
      try {
        targetIsFile = fs.statSync(realTarget).isFile();
      } catch {}
      if (!targetIsFile || !isInsideAuditedFirstPartyPackage(auditedPkgRealDirs, realTarget)) {
        violations.push({
          type: 'node_modules',
          file: childRel,
          message: `Shim in ${binRelPath} does not resolve inside an audited first-party Nulweld package: ${childRel}`,
        });
      }
      continue;
    }

    violations.push({
      type: 'node_modules',
      file: childRel,
      message: `Unsupported entry found inside ${binRelPath}: ${childRel}`,
    });
  }
}

function auditInstalledNulweldPackage(pkgDirPath, expectedPkgName, pkgRelPath, realNodeModules, violations) {
  let realPkgDir;
  try {
    realPkgDir = fs.realpathSync(pkgDirPath);
    if (!fs.statSync(realPkgDir).isDirectory()) {
      violations.push({
        type: 'node_modules',
        file: pkgRelPath,
        message: `Installed first-party entry "${pkgRelPath}" is not a directory`,
      });
      return null;
    }
  } catch {
    violations.push({
      type: 'node_modules',
      file: pkgRelPath,
      message: `Installed first-party entry "${pkgRelPath}" is unreadable or a broken symlink`,
    });
    return null;
  }

  if (!isPathInside(realNodeModules, realPkgDir)) {
    violations.push({
      type: 'node_modules',
      file: pkgRelPath,
      message: `Installed package "${pkgRelPath}" escapes workspace node_modules via symlink`,
    });
    return null;
  }

  const pkgJsonPath = path.join(realPkgDir, 'package.json');
  const safePkgJsonPath = validateSafeDiskPath(realPkgDir, pkgJsonPath);
  if (!safePkgJsonPath || !fs.existsSync(safePkgJsonPath) || !fs.statSync(safePkgJsonPath).isFile()) {
    violations.push({
      type: 'node_modules',
      file: `${pkgRelPath}/package.json`,
      message: `Installed package "${pkgRelPath}" is missing a valid package.json inside node_modules`,
    });
    return null;
  }

  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(safePkgJsonPath, 'utf8'));
  } catch (err) {
    violations.push({
      type: 'invalid_manifest',
      file: `${pkgRelPath}/package.json`,
      message: `Invalid JSON in ${pkgRelPath}/package.json: ${err.message}`,
    });
    return null;
  }

  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    violations.push({
      type: 'invalid_manifest',
      file: `${pkgRelPath}/package.json`,
      message: `Installed package.json must be a JSON object: ${pkgRelPath}/package.json`,
    });
    return null;
  }

  let isAuthenticFirstParty = true;
  if (pkg.name !== expectedPkgName || !isFirstPartyNulweldPackage(pkg.name)) {
    isAuthenticFirstParty = false;
    violations.push({
      type: 'node_modules',
      file: `${pkgRelPath}/package.json`,
      message: `Installed package at ${pkgRelPath} declares mismatched or non-first-party name ${JSON.stringify(pkg.name)} (expected "${expectedPkgName}")`,
    });
  }

  for (const field of FORBIDDEN_DEP_FIELDS) {
    const val = pkg[field];
    if (isForbiddenBooleanBundleField(field, val)) {
      violations.push({
        type: 'external_dependency',
        file: `${pkgRelPath}/package.json`,
        field,
        message: `Installed first-party package ${pkgRelPath} declares forbidden "${field}": true`,
      });
    } else if (Array.isArray(val) && val.length > 0) {
      violations.push({
        type: 'external_dependency',
        file: `${pkgRelPath}/package.json`,
        field,
        message: `Installed first-party package ${pkgRelPath} declares forbidden "${field}" (${val.join(', ')})`,
      });
    } else if (val && typeof val === 'object' && Object.keys(val).length > 0) {
      violations.push({
        type: 'external_dependency',
        file: `${pkgRelPath}/package.json`,
        field,
        message: `Installed first-party package ${pkgRelPath} declares forbidden "${field}" (${Object.keys(val).join(', ')})`,
      });
    }
  }

  validatePnpmOverrides(pkg, `${pkgRelPath}/package.json`, violations, 'installed package ');

  if (pkg.scripts && typeof pkg.scripts === 'object') {
    for (const scriptName of FORBIDDEN_INSTALL_SCRIPTS) {
      if (Object.prototype.hasOwnProperty.call(pkg.scripts, scriptName)) {
        violations.push({
          type: 'forbidden_install_script',
          file: `${pkgRelPath}/package.json`,
          script: scriptName,
          message: `Forbidden lifecycle install script "${scriptName}" in installed package ${pkgRelPath}/package.json`,
        });
      }
    }
  }

  validatePeerDependenciesMap(pkg.peerDependencies, `${pkgRelPath}/package.json`, violations, 'installed package ');

  const visitedRealDirs = new Set([realPkgDir]);
  function inspectSubtree(currentDir) {
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const lowerName = entry.name.toLowerCase();
      const childPath = path.join(currentDir, entry.name);
      const childRel = `${pkgRelPath}/${toPosix(path.relative(realPkgDir, childPath))}`;
      if (lowerName === 'node_modules') {
        violations.push({
          type: 'node_modules',
          file: childRel,
          message: `Forbidden nested node_modules found inside installed package at ${childRel}`,
        });
        continue;
      }
      if (entry.isSymbolicLink()) {
        let realTarget;
        try {
          realTarget = fs.realpathSync(childPath);
        } catch {
          violations.push({
            type: 'node_modules',
            file: childRel,
            message: `Broken symlink found inside installed package at ${childRel}`,
          });
          continue;
        }
        if (!isPathInside(realPkgDir, realTarget) || !isPathInside(realNodeModules, realTarget)) {
          violations.push({
            type: 'node_modules',
            file: childRel,
            message: `Symlink escaping installed package boundary found at ${childRel}`,
          });
          continue;
        }
        try {
          if (fs.statSync(realTarget).isDirectory() && !visitedRealDirs.has(realTarget)) {
            visitedRealDirs.add(realTarget);
            inspectSubtree(realTarget);
          }
        } catch {}
        continue;
      }
      if (entry.isDirectory()) {
        let realSub;
        try {
          realSub = fs.realpathSync(childPath);
        } catch {
          continue;
        }
        if (!visitedRealDirs.has(realSub)) {
          visitedRealDirs.add(realSub);
          inspectSubtree(realSub);
        }
      } else if (entry.isFile() && lowerName === 'package.json' && currentDir !== realPkgDir) {
        let subPkg;
        try {
          subPkg = JSON.parse(fs.readFileSync(childPath, 'utf8'));
        } catch (err) {
          violations.push({
            type: 'invalid_manifest',
            file: childRel,
            message: `Invalid JSON in nested manifest ${childRel}: ${err.message}`,
          });
          continue;
        }
        if (!subPkg || typeof subPkg !== 'object' || Array.isArray(subPkg)) {
          violations.push({
            type: 'invalid_manifest',
            file: childRel,
            message: `Nested manifest must be a JSON object: ${childRel}`,
          });
          continue;
        }
        if (subPkg.scripts && typeof subPkg.scripts === 'object') {
          for (const scriptName of FORBIDDEN_INSTALL_SCRIPTS) {
            if (Object.prototype.hasOwnProperty.call(subPkg.scripts, scriptName)) {
              violations.push({
                type: 'forbidden_install_script',
                file: childRel,
                script: scriptName,
                message: `Forbidden lifecycle install script "${scriptName}" in ${childRel}`,
              });
            }
          }
        }
        for (const field of FORBIDDEN_DEP_FIELDS) {
          const val = subPkg[field];
          const hasDeps =
            isForbiddenBooleanBundleField(field, val) ||
            (Array.isArray(val) && val.length > 0) ||
            (val && typeof val === 'object' && Object.keys(val).length > 0);
          if (hasDeps) {
            violations.push({
              type: 'external_dependency',
              file: childRel,
              field,
              message: `Forbidden non-empty "${field}" in nested manifest ${childRel}`,
            });
          }
        }
        validatePnpmOverrides(subPkg, childRel, violations, 'nested manifest ');
        validatePeerDependenciesMap(subPkg.peerDependencies, childRel, violations, 'nested manifest ');
      }
    }
  }
  inspectSubtree(realPkgDir);
  return isAuthenticFirstParty ? realPkgDir : null;
}

function validateAllowedNpmPackageLock(fullPath, relPath, violations) {
  let lockData;
  try {
    lockData = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  } catch (err) {
    violations.push({
      type: 'forbidden_lockfile',
      file: relPath,
      message: `Invalid JSON in ${relPath}: ${err.message}`,
    });
    return;
  }

  if (!lockData || typeof lockData !== 'object' || Array.isArray(lockData)) {
    violations.push({
      type: 'forbidden_lockfile',
      file: relPath,
      message: `Invalid ${relPath}: expected a JSON object`,
    });
    return;
  }

  if (!lockData.packages || typeof lockData.packages !== 'object' || Array.isArray(lockData.packages)) {
    violations.push({
      type: 'forbidden_lockfile',
      file: relPath,
      message: `Invalid ${relPath}: expected a lockfileVersion 2/3 "packages" map under --allow-nulweld-npm`,
    });
    return;
  }

  for (const [pkgKey, entry] of Object.entries(lockData.packages)) {
    if (pkgKey === '') {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        violations.push({
          type: 'forbidden_lockfile',
          file: relPath,
          message: `Malformed root lockfile entry "" in ${relPath}`,
        });
        continue;
      }
      if (entry.hasInstallScript) {
        violations.push({
          type: 'forbidden_install_script',
          file: relPath,
          message: `Root entry in ${relPath} sets hasInstallScript: true`,
        });
      }
      for (const depField of ['dependencies', 'devDependencies']) {
        const deps = entry[depField];
        if (deps && typeof deps === 'object' && !Array.isArray(deps)) {
          for (const [depName, depSpec] of Object.entries(deps)) {
            if (!isFirstPartyNulweldPackage(depName) || !isValidCleanSemverRange(depSpec)) {
              violations.push({
                type: 'forbidden_lockfile',
                file: relPath,
                specifier: depName,
                message: `Disallowed root ${depField} entry "${depName}": ${JSON.stringify(depSpec)} in ${relPath}`,
              });
            }
          }
        }
      }
      for (const forbiddenField of ['optionalDependencies', 'bundledDependencies', 'bundleDependencies', 'overrides']) {
        const val = entry[forbiddenField];
        const hasDisallowed =
          isForbiddenBooleanBundleField(forbiddenField, val) ||
          (Array.isArray(val) && val.length > 0) ||
          (val && typeof val === 'object' && Object.keys(val).length > 0);
        if (hasDisallowed) {
          violations.push({
            type: 'external_dependency',
            file: relPath,
            field: forbiddenField,
            message: `Root lockfile entry "" declares forbidden "${forbiddenField}" in ${relPath}`,
          });
        }
      }
      validatePnpmOverrides(entry, relPath, violations, 'root lockfile entry of ');
      validatePeerDependenciesMap(entry.peerDependencies, relPath, violations, 'root lockfile entry of ');
      continue;
    }

    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      violations.push({
        type: 'forbidden_lockfile',
        file: relPath,
        message: `Malformed lockfile package entry "${pkgKey}" in ${relPath}`,
      });
      continue;
    }

    if (!pkgKey.startsWith('node_modules/')) {
      violations.push({
        type: 'forbidden_lockfile',
        file: relPath,
        message: `Disallowed non-node_modules lockfile package entry "${pkgKey}" in ${relPath}`,
      });
      continue;
    }

    const pathPkgName = pkgKey.slice('node_modules/'.length);
    if (pathPkgName.includes('node_modules/') || !isFirstPartyNulweldPackage(pathPkgName)) {
      violations.push({
        type: 'forbidden_lockfile',
        file: relPath,
        specifier: pathPkgName,
        message: `Forbidden third-party or nested package "${pkgKey}" in ${relPath} (--allow-nulweld-npm permits only official first-party Nulweld packages)`,
      });
      continue;
    }

    if (entry.name !== undefined && (typeof entry.name !== 'string' || entry.name !== pathPkgName || !isFirstPartyNulweldPackage(entry.name))) {
      violations.push({
        type: 'forbidden_lockfile',
        file: relPath,
        specifier: String(entry.name),
        message: `Aliased or mismatched package name ${JSON.stringify(entry.name)} under "${pkgKey}" in ${relPath}`,
      });
    }

    if (entry.hasInstallScript) {
      violations.push({
        type: 'forbidden_install_script',
        file: relPath,
        specifier: pathPkgName,
        message: `Forbidden hasInstallScript: true on "${pkgKey}" in ${relPath}`,
      });
    }

    if (entry.link) {
      violations.push({
        type: 'forbidden_lockfile',
        file: relPath,
        specifier: pathPkgName,
        message: `Disallowed linked package entry "${pkgKey}" in ${relPath}`,
      });
    }

    if (entry.version !== undefined && !isValidExactSemver(entry.version)) {
      violations.push({
        type: 'forbidden_lockfile',
        file: relPath,
        specifier: pathPkgName,
        message: `Disallowed non-semver version ${JSON.stringify(entry.version)} on "${pkgKey}" in ${relPath}`,
      });
    }

    if (entry.resolved !== undefined && !isAllowedLockfileResolvedUrl(pathPkgName, entry.resolved)) {
      violations.push({
        type: 'forbidden_lockfile',
        file: relPath,
        specifier: String(entry.resolved),
        message: `Disallowed resolved URL ${JSON.stringify(entry.resolved)} for "${pkgKey}" in ${relPath}`,
      });
    }

    for (const depField of ['dependencies', 'devDependencies', 'optionalDependencies', 'bundledDependencies', 'bundleDependencies', 'overrides']) {
      const deps = entry[depField];
      const hasDeps =
        isForbiddenBooleanBundleField(depField, deps) ||
        (Array.isArray(deps) && deps.length > 0) ||
        (deps && typeof deps === 'object' && Object.keys(deps).length > 0);
      if (hasDeps) {
        violations.push({
          type: 'external_dependency',
          file: relPath,
          field: depField,
          specifier: pathPkgName,
          message: `Lockfile entry "${pkgKey}" declares forbidden "${depField}" in ${relPath}`,
        });
      }
    }

    validatePnpmOverrides(entry, relPath, violations, `lockfile entry "${pkgKey}" in `);
    validatePeerDependenciesMap(entry.peerDependencies, relPath, violations, `lockfile entry "${pkgKey}" in `);
  }

  if (lockData.dependencies && typeof lockData.dependencies === 'object' && !Array.isArray(lockData.dependencies)) {
    for (const [depName, depEntry] of Object.entries(lockData.dependencies)) {
      if (!isFirstPartyNulweldPackage(depName)) {
        violations.push({
          type: 'forbidden_lockfile',
          file: relPath,
          specifier: depName,
          message: `Forbidden third-party dependency "${depName}" in ${relPath}`,
        });
        continue;
      }
      if (!depEntry || typeof depEntry !== 'object' || Array.isArray(depEntry)) continue;
      if (depEntry.hasInstallScript) {
        violations.push({
          type: 'forbidden_install_script',
          file: relPath,
          specifier: depName,
          message: `Forbidden hasInstallScript: true on "${depName}" in ${relPath}`,
        });
      }
      if (depEntry.version !== undefined && !isValidExactSemver(depEntry.version)) {
        violations.push({
          type: 'forbidden_lockfile',
          file: relPath,
          specifier: depName,
          message: `Disallowed version ${JSON.stringify(depEntry.version)} on "${depName}" in ${relPath}`,
        });
      }
      if (depEntry.resolved !== undefined && !isAllowedLockfileResolvedUrl(depName, depEntry.resolved)) {
        violations.push({
          type: 'forbidden_lockfile',
          file: relPath,
          specifier: String(depEntry.resolved),
          message: `Disallowed resolved URL ${JSON.stringify(depEntry.resolved)} on "${depName}" in ${relPath}`,
        });
      }
      if (depEntry.dependencies && typeof depEntry.dependencies === 'object' && Object.keys(depEntry.dependencies).length > 0) {
        violations.push({
          type: 'external_dependency',
          file: relPath,
          specifier: depName,
          message: `Nested dependencies under "${depName}" are not allowed in ${relPath}`,
        });
      }
      if (depEntry.requires && typeof depEntry.requires === 'object' && !Array.isArray(depEntry.requires)) {
        for (const [reqName, reqSpec] of Object.entries(depEntry.requires)) {
          if (!isFirstPartyNulweldPackage(reqName) || !isValidCleanSemverRange(reqSpec)) {
            violations.push({
              type: 'external_dependency',
              file: relPath,
              field: 'requires',
              specifier: reqName,
              message: `Disallowed lockfile "requires" entry "${reqName}": ${JSON.stringify(reqSpec)} under "${depName}" in ${relPath}`,
            });
          }
        }
      }
      for (const bField of ['bundledDependencies', 'bundleDependencies']) {
        const bVal = depEntry[bField];
        if (isForbiddenBooleanBundleField(bField, bVal) || (Array.isArray(bVal) && bVal.length > 0)) {
          violations.push({
            type: 'external_dependency',
            file: relPath,
            field: bField,
            specifier: depName,
            message: `Lockfile legacy entry "${depName}" declares forbidden "${bField}" in ${relPath}`,
          });
        }
      }
    }
  }
}

function validateZeroDepPackageJson(fullPath, relPath, violations, { allowNulweldNpm = false } = {}) {
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  } catch (err) {
    violations.push({
      type: 'invalid_manifest',
      file: relPath,
      message: `Invalid JSON in ${relPath}: ${err.message}`,
    });
    return;
  }

  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    violations.push({
      type: 'invalid_manifest',
      file: relPath,
      message: `package.json must be a JSON object: ${relPath}`,
    });
    return;
  }

  const isOfficialManifest =
    isFirstPartyNulweldPackage(pkg.name) ||
    (pkg.engines && typeof pkg.engines === 'object' && Object.prototype.hasOwnProperty.call(pkg.engines, 'node'));
  if (isOfficialManifest) {
    const nodeRange = pkg.engines && typeof pkg.engines === 'object' ? pkg.engines.node : undefined;
    if (!isMinimumNode24Range(nodeRange)) {
      violations.push({
        type: 'invalid_engines_node',
        file: relPath,
        message: `Manifest ${relPath} must declare engines.node >= 24.0.0 (got ${JSON.stringify(nodeRange)})`,
      });
    }
  }

  for (const field of FORBIDDEN_DEP_FIELDS) {
    const val = pkg[field];
    if (isForbiddenBooleanBundleField(field, val)) {
      violations.push({
        type: 'external_dependency',
        file: relPath,
        field,
        message: `Forbidden "${field}": true in ${relPath}`,
      });
    } else if (Array.isArray(val) && val.length > 0) {
      violations.push({
        type: 'external_dependency',
        file: relPath,
        field,
        message: `Forbidden non-empty "${field}" (${val.join(', ')}) in ${relPath}`,
      });
    } else if (val && typeof val === 'object' && Object.keys(val).length > 0) {
      if (allowNulweldNpm && (field === 'dependencies' || field === 'devDependencies')) {
        const offending = [];
        const invalidVersions = [];
        for (const [k, v] of Object.entries(val)) {
          if (!isFirstPartyNulweldPackage(k)) {
            offending.push(k);
          } else if (!isValidCleanSemverRange(v)) {
            invalidVersions.push(`${k}@${typeof v === 'string' ? v : JSON.stringify(v)}`);
          }
        }
        if (offending.length > 0) {
          violations.push({
            type: 'external_dependency',
            file: relPath,
            field,
            message: `Forbidden non-empty "${field}" (${offending.join(', ')}) in ${relPath}`,
          });
        }
        if (invalidVersions.length > 0) {
          violations.push({
            type: 'external_dependency',
            file: relPath,
            field,
            message: `Forbidden non-semver dependency specifier (${invalidVersions.join(', ')}) in "${field}" of ${relPath}`,
          });
        }
      } else {
        const offending = Object.keys(val);
        violations.push({
          type: 'external_dependency',
          file: relPath,
          field,
          message: `Forbidden non-empty "${field}" (${offending.join(', ')}) in ${relPath}`,
        });
      }
    }
  }

  if (pkg.pnpm && typeof pkg.pnpm === 'object' && !Array.isArray(pkg.pnpm)) {
    const pnpmOverrides = pkg.pnpm.overrides;
    if (pnpmOverrides && typeof pnpmOverrides === 'object' && !Array.isArray(pnpmOverrides) && Object.keys(pnpmOverrides).length > 0) {
      violations.push({
        type: 'external_dependency',
        file: relPath,
        field: 'pnpm.overrides',
        message: `Forbidden non-empty "pnpm.overrides" (${Object.keys(pnpmOverrides).join(', ')}) in ${relPath}`,
      });
    }
  }

  if (pkg.scripts && typeof pkg.scripts === 'object') {
    for (const scriptName of FORBIDDEN_INSTALL_SCRIPTS) {
      if (Object.prototype.hasOwnProperty.call(pkg.scripts, scriptName)) {
        violations.push({
          type: 'forbidden_install_script',
          file: relPath,
          script: scriptName,
          message: `Forbidden lifecycle install script "${scriptName}" in ${relPath}`,
        });
      }
    }
  }

  if (pkg.peerDependencies && typeof pkg.peerDependencies === 'object' && !Array.isArray(pkg.peerDependencies)) {
    for (const [peer, peerRange] of Object.entries(pkg.peerDependencies)) {
      if (!peer.startsWith('@nulweld/') || !isFirstPartyNulweldPackage(peer)) {
        violations.push({
          type: 'external_peer_dependency',
          file: relPath,
          specifier: peer,
          message: `Non-@nulweld/* peerDependency "${peer}" is not allowed in ${relPath}`,
        });
      } else if (!isValidCleanSemverRange(peerRange)) {
        violations.push({
          type: 'external_peer_dependency',
          file: relPath,
          specifier: `${peer}@${typeof peerRange === 'string' ? peerRange : JSON.stringify(peerRange)}`,
          message: `Forbidden non-semver peerDependency specifier "${peer}": ${JSON.stringify(peerRange)} in ${relPath}`,
        });
      }
    }
  }
}

const ICON_LINK_PRIMARY_RELS = new Set([
  'icon',
  'apple-touch-icon',
  'apple-touch-icon-precomposed',
  'mask-icon',
]);

const ICON_LINK_ALLOWED_RELS = new Set([
  ...ICON_LINK_PRIMARY_RELS,
  'shortcut',
]);

function normalizeUrlForSchemeCheck(url) {
  if (typeof url !== 'string') return '';
  // WHATWG URL parser strips leading/trailing C0 controls & spaces and embedded ASCII tab/CR/LF
  return url.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '').replace(/[\t\r\n]+/g, '');
}

function isExternalOrSchemeUrl(url) {
  if (typeof url !== 'string') return false;
  return /^(?:\/\/|[a-zA-Z][a-zA-Z0-9+.-]*:)/.test(normalizeUrlForSchemeCheck(url));
}

function isHttpOrHttpsUrl(url) {
  if (typeof url !== 'string') return false;
  return /^https?:/i.test(normalizeUrlForSchemeCheck(url));
}

function isSafeDataImageUrl(url) {
  if (typeof url !== 'string') return false;
  return /^data:image\/[a-z0-9.+-]+(?:;\s*(?:utf-?8|base64|[a-z0-9.+-]+=[a-z0-9.+-]+))*,/i.test(
    normalizeUrlForSchemeCheck(url),
  );
}

function isSafeCssDataUrl(url) {
  if (typeof url !== 'string') return false;
  return /^data:(?:image|font)\/[a-z0-9.+-]+(?:;\s*(?:utf-?8|base64|[a-z0-9.+-]+=[a-z0-9.+-]+))*,/i.test(
    normalizeUrlForSchemeCheck(url),
  );
}

function isIconLinkRel(relTokens) {
  return (
    relTokens.length > 0 &&
    relTokens.some((r) => ICON_LINK_PRIMARY_RELS.has(r)) &&
    relTokens.every((r) => ICON_LINK_ALLOWED_RELS.has(r))
  );
}

const TOKEN_ENFORCED_STYLE_PREFIXES = [
  'demo/',
  'demo-fullstack/',
  'packages/devtools/client/',
  'packages/admin/client/',
];

function stripCssVarCalls(css) {
  let out = '';
  let i = 0;
  const len = css.length;
  while (i < len) {
    if (
      (css[i] === 'v' || css[i] === 'V') &&
      css.slice(i, i + 4).toLowerCase() === 'var(' &&
      (i === 0 || !/[a-zA-Z0-9_-]/.test(css[i - 1]))
    ) {
      let depth = 1;
      i += 4;
      while (i < len && depth > 0) {
        if (css[i] === '(') depth++;
        else if (css[i] === ')') depth--;
        i++;
      }
      out += ' ';
      continue;
    }
    out += css[i++];
  }
  return out;
}

function auditStylesheetFile(source, relPath, violations, enforceTokensOverride = null) {
  const posix = toPosix(relPath);
  const cleaned = stripStyleCommentsPreserveStringsAndUrls(source);

  const importRefs = extractStyleReferences(cleaned, {
    includeUseForward: false,
    includeImport: true,
    includeUrls: false,
    alreadyCleaned: true,
  });
  for (const item of importRefs) {
    const ref = item.specifier;
    if (isExternalOrSchemeUrl(ref)) {
      violations.push({
        type: 'external_cdn_asset',
        file: relPath,
        specifier: ref,
        message: `Forbidden external or scheme @import "${ref}" in ${relPath}`,
      });
    }
  }

  let m;
  const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^'")\s][^)]*))\s*\)/gi;
  while ((m = urlRe.exec(cleaned)) !== null) {
    const ref = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (isExternalOrSchemeUrl(ref) && !isSafeCssDataUrl(ref)) {
      violations.push({
        type: 'external_cdn_asset',
        file: relPath,
        specifier: ref,
        message: `Forbidden external or scheme url("${ref}") in ${relPath}`,
      });
    }
  }

  const enforceTokens =
    enforceTokensOverride !== null
      ? Boolean(enforceTokensOverride)
      : TOKEN_ENFORCED_STYLE_PREFIXES.some((p) => posix.startsWith(p));
  if (enforceTokens) {
    const withoutVars = stripCssVarCalls(cleaned);
    const rawColorRe = /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(/i;
    const hit = rawColorRe.exec(withoutVars);
    if (hit) {
      violations.push({
        type: 'hardcoded_color',
        file: relPath,
        message: `Hardcoded color literal "${hit[0]}" in ${relPath}; use design tokens from @nulweld/styles`,
      });
    }
  }
}

const GLOBAL_SECURITY_OWNERS = new Set(['globalThis', 'window', 'self', 'global']);
const FORBIDDEN_DOM_SINK_PROPS = new Set(['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'srcdoc']);
const FORBIDDEN_FUNCTION_INVOKERS = new Set(['call', 'apply', 'bind']);
const EVAL_DECL_PREV_KEYWORDS = new Set(['function', 'class', 'const', 'let', 'var', 'as', 'catch', 'import']);
const NON_EXPR_BEFORE_BRACKET = new Set([
  'return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete',
  'new', 'await', 'yield', 'else', 'const', 'let', 'var', 'export', 'default',
]);

function isStaticStringToken(tok) {
  return Boolean(tok && (tok.type === 'string' || (tok.type === 'template' && !tok.hasExpressions)));
}

function isBracketMemberPrev(prev) {
  if (!prev) return false;
  if (prev.type === 'ident') {
    return prev.isPropAccess || !NON_EXPR_BEFORE_BRACKET.has(prev.value);
  }
  return prev.type === 'punct' && (prev.value === ')' || prev.value === ']' || prev.value === '?.');
}

function unwrapEnclosingParens(tokens, idx) {
  let wrapCount = 0;
  while (
    idx - 1 - wrapCount >= 0 &&
    tokens[idx - 1 - wrapCount]?.type === 'punct' &&
    tokens[idx - 1 - wrapCount].value === '(' &&
    tokens[idx + 1 + wrapCount]?.type === 'punct' &&
    tokens[idx + 1 + wrapCount].value === ')'
  ) {
    wrapCount++;
  }
  return {
    wrapCount,
    before: idx - 1 - wrapCount >= 0 ? tokens[idx - 1 - wrapCount] : null,
    afterIdx: idx + 1 + wrapCount,
    after: tokens[idx + 1 + wrapCount] || null,
  };
}

function isTsTypePositionForIdent(tokens, idx) {
  const prev = idx > 0 ? tokens[idx - 1] : null;
  if (!prev) return false;
  if (prev.type === 'ident' && !prev.isPropAccess) {
    if (prev.value === 'extends' || prev.value === 'as' || prev.value === 'satisfies') {
      return true;
    }
    if (prev.value === 'is' && tokens[idx - 2]?.type === 'ident' && tokens[idx - 3]?.type === 'punct' && tokens[idx - 3].value === ':') {
      return true;
    }
  }
  if (prev.type === 'punct') {
    if (prev.value === '|' || prev.value === '&') return true;
    if (prev.value === '<') {
      const beforeAngle = tokens[idx - 2];
      return Boolean(beforeAngle && beforeAngle.type === 'ident');
    }
    if (prev.value === '=') {
      const nameTok = tokens[idx - 2];
      const kwTok = tokens[idx - 3];
      if (nameTok?.type === 'ident' && kwTok?.type === 'ident' && !kwTok.isPropAccess && kwTok.value === 'type') {
        return true;
      }
      return false;
    }
    if (prev.value === ',') {
      let depth = 0;
      for (let k = idx - 1; k >= 0; k--) {
        const t = tokens[k];
        if (t.type === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}' || t.value === '>')) {
          depth++;
        } else if (t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) {
          if (depth === 0) return false;
          depth--;
        } else if (t.type === 'punct' && t.value === '<') {
          if (depth === 0) {
            return Boolean(tokens[k - 1]?.type === 'ident');
          }
          depth--;
        } else if (depth === 0 && t.type === 'punct' && t.value === ';') {
          return false;
        }
      }
      return false;
    }
    if (prev.value === ':') {
      const beforeColon = tokens[idx - 2];
      if (beforeColon?.type === 'punct' && beforeColon.value === ')') return true;
      const isOptionalColon =
        beforeColon?.type === 'punct' &&
        beforeColon.value === '?' &&
        tokens[idx - 3]?.type === 'ident';
      if (!isOptionalColon) {
        let depth = 0;
        let sawExprSinceQ = false;
        for (let k = idx - 2; k >= 0; k--) {
          const t = tokens[k];
          if (t.type === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}')) {
            depth++;
            sawExprSinceQ = true;
          } else if (t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) {
            if (depth === 0) {
              if (t.value === '(') return true;
              if (t.value === '[') return false;
              const beforeBrace = tokens[k - 1];
              if (
                beforeBrace?.type === 'punct' &&
                (beforeBrace.value === '=' ||
                  beforeBrace.value === '(' ||
                  beforeBrace.value === '[' ||
                  beforeBrace.value === ',' ||
                  beforeBrace.value === ':' ||
                  beforeBrace.value === '?' ||
                  beforeBrace.value === '=>')
              ) {
                const isTypeAliasObj =
                  beforeBrace.value === '=' &&
                  tokens[k - 2]?.type === 'ident' &&
                  tokens[k - 3]?.type === 'ident' &&
                  !tokens[k - 3].isPropAccess &&
                  tokens[k - 3].value === 'type';
                return isTypeAliasObj;
              }
              if (
                beforeBrace?.type === 'ident' &&
                !beforeBrace.isPropAccess &&
                (beforeBrace.value === 'return' || beforeBrace.value === 'throw' || beforeBrace.value === 'yield' || beforeBrace.value === 'await')
              ) {
                return false;
              }
              return true;
            }
            depth--;
          } else if (depth === 0 && t.type === 'punct' && t.value === '?') {
            if (sawExprSinceQ) return false;
          } else if (depth === 0 && t.type === 'punct' && t.value === ';') {
            return true;
          } else if (
            depth === 0 &&
            t.type === 'ident' &&
            !t.isPropAccess &&
            (t.value === 'const' || t.value === 'let' || t.value === 'var')
          ) {
            return true;
          } else {
            sawExprSinceQ = true;
          }
        }
      }
      return true;
    }
    if (prev.value === '=>') {
      const closeParenIdx = idx - 2;
      if (tokens[closeParenIdx]?.type === 'punct' && tokens[closeParenIdx].value === ')') {
        let d = 0;
        let openParenIdx = -1;
        for (let k = closeParenIdx; k >= 0; k--) {
          if (tokens[k].type === 'punct' && tokens[k].value === ')') d++;
          else if (tokens[k].type === 'punct' && tokens[k].value === '(') {
            d--;
            if (d === 0) {
              openParenIdx = k;
              break;
            }
          }
        }
        if (openParenIdx > 0) {
          return isTsTypePositionForIdent(tokens, openParenIdx);
        }
      }
      return false;
    }
  }
  return false;
}

function auditJsSecurityTokens(source, relPath, isNodeFile, violations) {
  const tokens = tokenizeJS(source);
  const isDtsFile = /\.d\.[mc]?ts$/i.test(relPath);
  const isTsLikeFile = /\.[mc]?tsx?$/i.test(relPath);
  let dynamicImportAnalysis = null;
  for (let i = 0; i < tokens.length; i++) {
    const prev = i > 0 ? tokens[i - 1] : null;
    const tok = tokens[i];
    const next = tokens[i + 1];

    // Direct eval(...), optional eval?.(...), parenthesized (eval), indirect (0, eval), and value references (`const e = eval`, `[eval][0](...)`)
    if (tok.type === 'ident' && tok.value === 'eval' && !tok.isPropAccess) {
      if (
        (next?.type === 'punct' && next.value === '(') ||
        (next?.type === 'punct' && next.value === '?.' && tokens[i + 2]?.type === 'punct' && tokens[i + 2].value === '(')
      ) {
        violations.push({
          type: 'forbidden_security_sink',
          file: relPath,
          line: tok.line,
          message: `Forbidden eval() call at ${relPath}:${tok.line}`,
        });
        continue;
      }
      const isDeclOrBinding =
        prev?.type === 'ident' && !prev.isPropAccess && EVAL_DECL_PREV_KEYWORDS.has(prev.value);
      const isPropertyKey =
        prev?.type === 'punct' &&
        (prev.value === '{' || prev.value === ',' || prev.value === ';') &&
        next?.type === 'punct' &&
        (next.value === ':' || (next.value === '?' && tokens[i + 2]?.type === 'punct' && tokens[i + 2].value === ':'));
      if (!isDeclOrBinding && !isPropertyKey) {
        violations.push({
          type: 'forbidden_security_sink',
          file: relPath,
          line: tok.line,
          message: `Forbidden indirect eval usage at ${relPath}:${tok.line}`,
        });
        continue;
      }
    }

    // globalThis/window/self/global .eval / .Function (and .require in browser files)
    if (tok.type === 'ident' && GLOBAL_SECURITY_OWNERS.has(tok.value) && !tok.isPropAccess) {
      const isDot = next?.type === 'punct' && (next.value === '.' || next.value === '?.');
      const dotMember = isDot ? tokens[i + 2] : null;
      if (dotMember?.type === 'ident' && (dotMember.value === 'eval' || dotMember.value === 'Function')) {
        violations.push({
          type: 'forbidden_security_sink',
          file: relPath,
          line: tok.line,
          message: `Forbidden ${tok.value}.${dotMember.value} usage at ${relPath}:${tok.line}`,
        });
        i += 2;
        continue;
      }
      if (!isNodeFile && dotMember?.type === 'ident' && dotMember.value === 'require') {
        violations.push({
          type: 'browser_node_builtin',
          file: relPath,
          line: tok.line,
          message: `Forbidden ${tok.value}.require usage in browser file at ${relPath}:${tok.line}`,
        });
        i += 2;
        continue;
      }
      let brIdx = i + 1;
      if (tokens[brIdx]?.type === 'punct' && tokens[brIdx].value === '?.') brIdx++;
      if (
        tokens[brIdx]?.type === 'punct' &&
        tokens[brIdx].value === '[' &&
        isStaticStringToken(tokens[brIdx + 1]) &&
        (tokens[brIdx + 1].value === 'eval' || tokens[brIdx + 1].value === 'Function') &&
        tokens[brIdx + 2]?.type === 'punct' &&
        tokens[brIdx + 2].value === ']'
      ) {
        violations.push({
          type: 'forbidden_security_sink',
          file: relPath,
          line: tok.line,
          message: `Forbidden ${tok.value}['${tokens[brIdx + 1].value}'] usage at ${relPath}:${tok.line}`,
        });
        i = brIdx + 2;
        continue;
      }
      if (
        !isNodeFile &&
        tokens[brIdx]?.type === 'punct' &&
        tokens[brIdx].value === '[' &&
        isStaticStringToken(tokens[brIdx + 1]) &&
        tokens[brIdx + 1].value === 'require' &&
        tokens[brIdx + 2]?.type === 'punct' &&
        tokens[brIdx + 2].value === ']'
      ) {
        violations.push({
          type: 'browser_node_builtin',
          file: relPath,
          line: tok.line,
          message: `Forbidden ${tok.value}['require'] usage in browser file at ${relPath}:${tok.line}`,
        });
        i = brIdx + 2;
        continue;
      }
    }

    // Reflect.construct(Function, ...) / Reflect?.construct((Function), ...) / Reflect['construct'](Function, ...)
    if (tok.type === 'ident' && tok.value === 'Reflect' && !tok.isPropAccess) {
      let callOpenIdx = -1;
      if (
        next?.type === 'punct' &&
        (next.value === '.' || next.value === '?.') &&
        tokens[i + 2]?.type === 'ident' &&
        tokens[i + 2].value === 'construct'
      ) {
        let p = i + 3;
        if (tokens[p]?.type === 'punct' && tokens[p].value === '?.') p++;
        if (tokens[p]?.type === 'punct' && tokens[p].value === '(') callOpenIdx = p;
      } else {
        let brIdx = i + 1;
        if (tokens[brIdx]?.type === 'punct' && tokens[brIdx].value === '?.') brIdx++;
        if (
          tokens[brIdx]?.type === 'punct' &&
          tokens[brIdx].value === '[' &&
          isStaticStringToken(tokens[brIdx + 1]) &&
          tokens[brIdx + 1].value === 'construct' &&
          tokens[brIdx + 2]?.type === 'punct' &&
          tokens[brIdx + 2].value === ']'
        ) {
          let p = brIdx + 3;
          if (tokens[p]?.type === 'punct' && tokens[p].value === '?.') p++;
          if (tokens[p]?.type === 'punct' && tokens[p].value === '(') callOpenIdx = p;
        }
      }
      if (callOpenIdx !== -1) {
        let argIdx = callOpenIdx + 1;
        while (tokens[argIdx]?.type === 'punct' && tokens[argIdx].value === '(') argIdx++;
        const firstArg = tokens[argIdx];
        if (firstArg?.type === 'ident' && !firstArg.isPropAccess && firstArg.value === 'Function') {
          violations.push({
            type: 'forbidden_security_sink',
            file: relPath,
            line: tok.line,
            message: `Forbidden Reflect.construct(Function, ...) usage at ${relPath}:${tok.line}`,
          });
          continue;
        }
      }
    }

    // Function: direct calls, `new Function`, tagged templates, `.call`/`.apply`/`.bind`,
    // `Function.prototype.constructor`, and non-declaration/non-type value aliases (`const F = Function`, `[Function]`, `{ f: Function }`).
    if (tok.type === 'ident' && tok.value === 'Function' && !tok.isPropAccess) {
      const { before, afterIdx, after } = unwrapEnclosingParens(tokens, i);
      const isDeclOrBinding =
        before?.type === 'ident' && !before.isPropAccess && EVAL_DECL_PREV_KEYWORDS.has(before.value);
      const isPropertyKey =
        prev?.type === 'punct' &&
        (prev.value === '{' || prev.value === ',' || prev.value === ';') &&
        next?.type === 'punct' &&
        (next.value === ':' || (next.value === '?' && tokens[i + 2]?.type === 'punct' && tokens[i + 2].value === ':'));
      if (!isDeclOrBinding && !isPropertyKey) {
        if (before?.type === 'ident' && !before.isPropAccess && before.value === 'new') {
          violations.push({
            type: 'forbidden_security_sink',
            file: relPath,
            line: before.line,
            message: `Forbidden new Function() call at ${relPath}:${before.line}`,
          });
          continue;
        }
        if (
          (after?.type === 'punct' && after.value === '(') ||
          (after?.type === 'punct' && after.value === '?.' && tokens[afterIdx + 1]?.type === 'punct' && tokens[afterIdx + 1].value === '(')
        ) {
          violations.push({
            type: 'forbidden_security_sink',
            file: relPath,
            line: tok.line,
            message: `Forbidden Function() call at ${relPath}:${tok.line}`,
          });
          continue;
        }
        if (after?.type === 'template') {
          violations.push({
            type: 'forbidden_security_sink',
            file: relPath,
            line: tok.line,
            message: `Forbidden Function tagged template call at ${relPath}:${tok.line}`,
          });
          continue;
        }
        if (
          after?.type === 'punct' &&
          (after.value === '.' || after.value === '?.') &&
          tokens[afterIdx + 1]?.type === 'ident' &&
          FORBIDDEN_FUNCTION_INVOKERS.has(tokens[afterIdx + 1].value)
        ) {
          violations.push({
            type: 'forbidden_security_sink',
            file: relPath,
            line: tok.line,
            message: `Forbidden Function.${tokens[afterIdx + 1].value} usage at ${relPath}:${tok.line}`,
          });
          continue;
        }
        let brIdx = afterIdx;
        if (tokens[brIdx]?.type === 'punct' && tokens[brIdx].value === '?.') brIdx++;
        if (
          tokens[brIdx]?.type === 'punct' &&
          tokens[brIdx].value === '[' &&
          isStaticStringToken(tokens[brIdx + 1]) &&
          FORBIDDEN_FUNCTION_INVOKERS.has(tokens[brIdx + 1].value) &&
          tokens[brIdx + 2]?.type === 'punct' &&
          tokens[brIdx + 2].value === ']'
        ) {
          violations.push({
            type: 'forbidden_security_sink',
            file: relPath,
            line: tok.line,
            message: `Forbidden Function['${tokens[brIdx + 1].value}'] usage at ${relPath}:${tok.line}`,
          });
          continue;
        }
        const isInstanceOf = before?.type === 'ident' && !before.isPropAccess && before.value === 'instanceof';
        const isPrototypeAccess =
          after?.type === 'punct' &&
          (after.value === '.' || after.value === '?.') &&
          tokens[afterIdx + 1]?.type === 'ident' &&
          tokens[afterIdx + 1].value === 'prototype';
        const isPrototypeConstructor =
          isPrototypeAccess &&
          ((tokens[afterIdx + 2]?.type === 'punct' &&
            (tokens[afterIdx + 2].value === '.' || tokens[afterIdx + 2].value === '?.') &&
            tokens[afterIdx + 3]?.type === 'ident' &&
            tokens[afterIdx + 3].value === 'constructor') ||
            (tokens[afterIdx + 2]?.type === 'punct' &&
              tokens[afterIdx + 2].value === '[' &&
              isStaticStringToken(tokens[afterIdx + 3]) &&
              tokens[afterIdx + 3].value === 'constructor') ||
            (tokens[afterIdx + 2]?.type === 'punct' &&
              tokens[afterIdx + 2].value === '?.' &&
              tokens[afterIdx + 3]?.type === 'punct' &&
              tokens[afterIdx + 3].value === '[' &&
              isStaticStringToken(tokens[afterIdx + 4]) &&
              tokens[afterIdx + 4].value === 'constructor'));
        if (isPrototypeConstructor) {
          violations.push({
            type: 'forbidden_security_sink',
            file: relPath,
            line: tok.line,
            message: `Forbidden Function.prototype.constructor usage at ${relPath}:${tok.line}`,
          });
          continue;
        }
        if (isInstanceOf || isPrototypeAccess || isDtsFile) {
          continue;
        }
        if (isTsLikeFile && isTsTypePositionForIdent(tokens, i)) {
          continue;
        }
        violations.push({
          type: 'forbidden_security_sink',
          file: relPath,
          line: tok.line,
          message: `Forbidden indirect Function reference/alias at ${relPath}:${tok.line}`,
        });
        continue;
      }
    }

    // .innerHTML, .outerHTML, .insertAdjacentHTML, .srcdoc property access
    if (tok.type === 'ident' && tok.isPropAccess && FORBIDDEN_DOM_SINK_PROPS.has(tok.value)) {
      violations.push({
        type: 'forbidden_security_sink',
        file: relPath,
        line: tok.line,
        message: `Forbidden .${tok.value} usage at ${relPath}:${tok.line}`,
      });
      continue;
    }

    // Bracket DOM sink access: el['innerHTML'], el['outerHTML'], el['insertAdjacentHTML'], iframe['srcdoc']
    if (
      tok.type === 'punct' &&
      tok.value === '[' &&
      isBracketMemberPrev(prev) &&
      isStaticStringToken(next) &&
      FORBIDDEN_DOM_SINK_PROPS.has(next.value) &&
      tokens[i + 2]?.type === 'punct' &&
      tokens[i + 2].value === ']'
    ) {
      violations.push({
        type: 'forbidden_security_sink',
        file: relPath,
        line: tok.line,
        message: `Forbidden ['${next.value}'] DOM sink access at ${relPath}:${tok.line}`,
      });
      i += 2;
      continue;
    }

    // document.write / document.writeln (dot, optional chain, or bracket access)
    if (tok.type === 'ident' && tok.value === 'document' && !tok.isPropAccess) {
      const isDot = next?.type === 'punct' && (next.value === '.' || next.value === '?.');
      const dotMember = isDot ? tokens[i + 2] : null;
      if (dotMember?.type === 'ident' && (dotMember.value === 'write' || dotMember.value === 'writeln')) {
        violations.push({
          type: 'forbidden_security_sink',
          file: relPath,
          line: tok.line,
          message: `Forbidden document.${dotMember.value} usage at ${relPath}:${tok.line}`,
        });
        i += 2;
        continue;
      }
      let brIdx = i + 1;
      if (tokens[brIdx]?.type === 'punct' && tokens[brIdx].value === '?.') brIdx++;
      if (
        tokens[brIdx]?.type === 'punct' &&
        tokens[brIdx].value === '[' &&
        isStaticStringToken(tokens[brIdx + 1]) &&
        (tokens[brIdx + 1].value === 'write' || tokens[brIdx + 1].value === 'writeln') &&
        tokens[brIdx + 2]?.type === 'punct' &&
        tokens[brIdx + 2].value === ']'
      ) {
        violations.push({
          type: 'forbidden_security_sink',
          file: relPath,
          line: tok.line,
          message: `Forbidden document['${tokens[brIdx + 1].value}'] usage at ${relPath}:${tok.line}`,
        });
        i = brIdx + 2;
        continue;
      }
    }

    // Browser-only guards: process.getBuiltinModule, member .require(...), non-literal dynamic import(...)
    if (!isNodeFile) {
      if (tok.type === 'ident' && tok.value === 'getBuiltinModule' && tok.isPropAccess) {
        violations.push({
          type: 'browser_node_builtin',
          file: relPath,
          line: tok.line,
          message: `Forbidden process.getBuiltinModule usage in browser file at ${relPath}:${tok.line}`,
        });
        continue;
      }
      if (
        tok.type === 'ident' &&
        tok.value === 'process' &&
        !tok.isPropAccess
      ) {
        let brIdx = i + 1;
        if (tokens[brIdx]?.type === 'punct' && tokens[brIdx].value === '?.') brIdx++;
        if (
          tokens[brIdx]?.type === 'punct' &&
          tokens[brIdx].value === '[' &&
          isStaticStringToken(tokens[brIdx + 1]) &&
          tokens[brIdx + 1].value === 'getBuiltinModule'
        ) {
          violations.push({
            type: 'browser_node_builtin',
            file: relPath,
            line: tok.line,
            message: `Forbidden process['getBuiltinModule'] usage in browser file at ${relPath}:${tok.line}`,
          });
          continue;
        }
      }

      // Bare non-declaration `require` references/aliases in browser-only files (`const r = require;`, `[require]`, `(0, require)`)
      if (tok.type === 'ident' && tok.value === 'require' && !tok.isPropAccess && !isDtsFile) {
        const isDirectCall =
          (next?.type === 'punct' && next.value === '(') ||
          (next?.type === 'punct' && next.value === '?.' && tokens[i + 2]?.type === 'punct' && tokens[i + 2].value === '(');
        const isDeclOrBinding =
          prev?.type === 'ident' && !prev.isPropAccess && EVAL_DECL_PREV_KEYWORDS.has(prev.value);
        const isPropertyKey =
          prev?.type === 'punct' &&
          (prev.value === '{' || prev.value === ',' || prev.value === ';') &&
          next?.type === 'punct' &&
          (next.value === ':' || (next.value === '?' && tokens[i + 2]?.type === 'punct' && tokens[i + 2].value === ':'));
        if (!isDirectCall && !isDeclOrBinding && !isPropertyKey) {
          violations.push({
            type: 'browser_node_builtin',
            file: relPath,
            line: tok.line,
            message: `Forbidden bare require alias/reference in browser file at ${relPath}:${tok.line}`,
          });
          continue;
        }
      }

      // Member .require(...) / ['require'](...) in browser-only files
      if (
        tok.type === 'ident' &&
        tok.value === 'require' &&
        tok.isPropAccess &&
        ((next?.type === 'punct' && next.value === '(') ||
          (next?.type === 'punct' && next.value === '?.' && tokens[i + 2]?.type === 'punct' && tokens[i + 2].value === '('))
      ) {
        violations.push({
          type: 'browser_node_builtin',
          file: relPath,
          line: tok.line,
          message: `Forbidden member .require() call in browser file at ${relPath}:${tok.line}`,
        });
        continue;
      }
      if (
        tok.type === 'punct' &&
        tok.value === '[' &&
        isBracketMemberPrev(prev) &&
        isStaticStringToken(next) &&
        next.value === 'require' &&
        tokens[i + 2]?.type === 'punct' &&
        tokens[i + 2].value === ']' &&
        tokens[i + 3]?.type === 'punct' &&
        (tokens[i + 3].value === '(' ||
          (tokens[i + 3].value === '?.' && tokens[i + 4]?.type === 'punct' && tokens[i + 4].value === '('))
      ) {
        violations.push({
          type: 'browser_node_builtin',
          file: relPath,
          line: tok.line,
          message: `Forbidden ['require']() call in browser file at ${relPath}:${tok.line}`,
        });
        i += 2;
        continue;
      }

      // Non-literal and unverified dynamic import(...) expressions in browser files.
      // Allows static string/template literals (checked by extractImportSpecifiers),
      // statically verified literal bindings (checked by extractBoundDynamicImportSpecifiers),
      // plain pass-through runtime params, and the audited official admin extension loader.
      if (
        tok.type === 'ident' &&
        tok.value === 'import' &&
        !tok.isPropAccess &&
        next?.type === 'punct' &&
        next.value === '('
      ) {
        let depth = 1;
        let k = i + 2;
        const argTokens = [];
        while (k < tokens.length && depth > 0) {
          const t = tokens[k];
          if (t.type === 'punct' && t.value === '(') depth++;
          else if (t.type === 'punct' && t.value === ')') {
            depth--;
            if (depth === 0) break;
          } else if (depth === 1 && t.type === 'punct' && t.value === ',') {
            break;
          }
          argTokens.push(t);
          k++;
        }
        let startIdx = 0;
        let endIdx = argTokens.length - 1;
        while (
          startIdx < endIdx &&
          argTokens[startIdx]?.type === 'punct' &&
          argTokens[startIdx].value === '(' &&
          argTokens[endIdx]?.type === 'punct' &&
          argTokens[endIdx].value === ')'
        ) {
          let d = 0;
          let wrapsAll = true;
          for (let p = startIdx; p <= endIdx; p++) {
            if (argTokens[p].type === 'punct' && argTokens[p].value === '(') d++;
            else if (argTokens[p].type === 'punct' && argTokens[p].value === ')') {
              d--;
              if (d === 0 && p < endIdx) {
                wrapsAll = false;
                break;
              }
            }
          }
          if (!wrapsAll) break;
          startIdx++;
          endIdx--;
        }
        const coreLen = endIdx - startIdx + 1;
        const firstCore = argTokens[startIdx];
        const isStaticLiteral =
          coreLen === 1 &&
          Boolean(
            firstCore &&
              (firstCore.type === 'string' ||
                (firstCore.type === 'template' && !firstCore.hasExpressions)),
          );
        let isVerifiedIdent = false;
        if (coreLen === 1 && firstCore?.type === 'ident' && !firstCore.isPropAccess) {
          if (toPosix(relPath) === 'packages/admin/client/admin-app.js' && firstCore.value === 'resolvedUrl') {
            isVerifiedIdent = true;
          } else {
            if (!dynamicImportAnalysis) {
              dynamicImportAnalysis = analyzeDynamicImportsFromTokens(tokens);
            }
            const site = dynamicImportAnalysis.callSites.get(i);
            if (site && (site.status === 'verified' || site.status === 'param')) {
              isVerifiedIdent = true;
            }
          }
        }
        if (coreLen > 0 && !isStaticLiteral && !isVerifiedIdent) {
          violations.push({
            type: 'forbidden_dynamic_import',
            file: relPath,
            line: tok.line,
            message: `Forbidden non-literal dynamic import() expression in browser file at ${relPath}:${tok.line}`,
          });
        }
      }
    }
  }
}

function auditHtmlFile(html, relPath, importsMap, workspacePkgs, violations, workspace = null) {
  for (const tag of scanHtmlTags(html)) {
    if (tag.isClose) continue;

    // 1. Audit all <script> tags: external src, importmap URLs, module & classic dynamic imports
    if (tag.name === 'script') {
      const attrs = parseHtmlTagAttrs(tag.rawAttrs);
      const inlineBody = html.slice(tag.bodyStart, tag.bodyEnd);

      if (attrs.src && isExternalOrSchemeUrl(attrs.src)) {
        violations.push({
          type: 'external_cdn_asset',
          file: relPath,
          specifier: attrs.src,
          message: `Forbidden external or scheme <script src="${attrs.src}"> in ${relPath}`,
        });
      }

      const scriptType = (attrs.type || '').trim().toLowerCase();
      if (scriptType === 'importmap') {
        if (!inlineBody.trim()) continue;
        try {
          const parsed = JSON.parse(inlineBody);
          const checkMap = (mapObj) => {
            if (!mapObj || typeof mapObj !== 'object' || Array.isArray(mapObj)) return;
            for (const [specKey, target] of Object.entries(mapObj)) {
              if (specKey === '__proto__' || specKey === 'constructor' || specKey === 'prototype') continue;
              if (isExternalOrSchemeUrl(specKey)) {
                violations.push({
                  type: 'external_importmap_url',
                  file: relPath,
                  specifier: specKey,
                  message: `Forbidden external or scheme importmap key "${specKey}" in ${relPath}`,
                });
              }
              if (isExternalOrSchemeUrl(target)) {
                violations.push({
                  type: 'external_importmap_url',
                  file: relPath,
                  specifier: target,
                  message: `Forbidden external or scheme importmap URL "${target}" in ${relPath}`,
                });
              }
            }
          };
          checkMap(parsed?.imports);
          if (parsed?.scopes && typeof parsed.scopes === 'object' && !Array.isArray(parsed.scopes)) {
            for (const [scopeKey, scopeMap] of Object.entries(parsed.scopes)) {
              if (scopeKey === '__proto__' || scopeKey === 'constructor' || scopeKey === 'prototype') continue;
              if (isExternalOrSchemeUrl(scopeKey)) {
                violations.push({
                  type: 'external_importmap_url',
                  file: relPath,
                  specifier: scopeKey,
                  message: `Forbidden external or scheme importmap scope "${scopeKey}" in ${relPath}`,
                });
              }
              checkMap(scopeMap);
            }
          }
        } catch {
          // Malformed importmap JSON ignored here
        }
        continue;
      }

      if (!inlineBody.trim()) continue;

      const isModuleScript = scriptType === 'module';
      const isClassicJsScript =
        scriptType === '' ||
        scriptType === 'text/javascript' ||
        scriptType === 'application/javascript' ||
        scriptType === 'text/ecmascript' ||
        scriptType === 'application/ecmascript';

      if (isModuleScript || isClassicJsScript) {
        const specs = [
          ...extractImportSpecifiers(inlineBody),
          ...extractRequireSpecifiers(inlineBody),
          ...extractBoundDynamicImportSpecifiers(inlineBody),
        ];
        for (const s of specs) {
          if (!isAllowedImportSpecifier(s.specifier, importsMap, false, workspacePkgs, false, workspace)) {
            violations.push({
              type: 'unmapped_import',
              file: relPath,
              line: s.line,
              specifier: s.specifier,
              message: `Unmapped inline ${isModuleScript ? 'module' : 'script'} import "${s.specifier}" in ${relPath}`,
            });
          }
        }
        auditJsSecurityTokens(inlineBody, relPath, false, violations);
      }
      continue;
    }

    // 2. Audit all <link> tags for external CDN or forbidden scheme hrefs
    if (tag.name === 'link') {
      const attrs = parseHtmlTagAttrs(tag.rawAttrs);
      if (!attrs.href || !isExternalOrSchemeUrl(attrs.href)) continue;
      const relTokens = (attrs.rel || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
      const isNonResource = relTokens.length > 0 && relTokens.every((r) => NON_RESOURCE_LINK_RELS.has(r));
      if (isNonResource && isHttpOrHttpsUrl(attrs.href)) continue;
      if (isIconLinkRel(relTokens) && isSafeDataImageUrl(attrs.href)) continue;
      violations.push({
        type: 'external_cdn_asset',
        file: relPath,
        specifier: attrs.href,
        message: `Forbidden external or scheme <link href="${attrs.href}"> in ${relPath}`,
      });
    }
  }
}

function verifyVendoredLockfile(lockPath, lockRelPath, violations) {
  let lockData;
  try {
    lockData = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch (err) {
    violations.push({
      type: 'invalid_lockfile',
      file: lockRelPath,
      message: `Invalid JSON in ${lockRelPath}: ${err.message}`,
    });
    return;
  }

  if (!lockData || typeof lockData !== 'object' || Array.isArray(lockData) || !lockData.packages || typeof lockData.packages !== 'object' || Array.isArray(lockData.packages)) {
    violations.push({
      type: 'invalid_lockfile',
      file: lockRelPath,
      message: `Invalid nulweld.lock.json structure in ${lockRelPath}: expected object with "packages" map`,
    });
    return;
  }

  const baseDir = path.dirname(lockPath);
  for (const [specifier, entry] of Object.entries(lockData.packages)) {
    if (!entry || typeof entry !== 'object' || typeof entry.vendorDir !== 'string' || !entry.files || typeof entry.files !== 'object' || Array.isArray(entry.files)) {
      violations.push({
        type: 'integrity_mismatch',
        file: lockRelPath,
        specifier,
        message: `Malformed lockfile entry for "${specifier}" in ${lockRelPath}`,
      });
      continue;
    }

    const vendorAbsDir = validateSafeDiskPath(baseDir, path.resolve(baseDir, entry.vendorDir));
    if (!vendorAbsDir || !fs.existsSync(vendorAbsDir) || !fs.statSync(vendorAbsDir).isDirectory()) {
      violations.push({
        type: 'integrity_mismatch',
        file: lockRelPath,
        specifier,
        message: `Vendored directory "${entry.vendorDir}" for "${specifier}" is missing or escapes project root`,
      });
      continue;
    }

    const sortedFiles = Object.keys(entry.files).sort((a, b) => a.localeCompare(b));
    const actualHashes = [];
    let allFilesValid = true;
    for (const relFile of sortedFiles) {
      const expectedHash = entry.files[relFile];
      const fileDiskPath = validateSafeDiskPath(vendorAbsDir, path.resolve(vendorAbsDir, relFile));
      if (!fileDiskPath || !fs.existsSync(fileDiskPath) || !fs.statSync(fileDiskPath).isFile()) {
        allFilesValid = false;
        violations.push({
          type: 'integrity_mismatch',
          file: lockRelPath,
          specifier,
          message: `Locked vendored file "${entry.vendorDir}/${relFile}" for "${specifier}" is missing or escapes vendor root`,
        });
        continue;
      }
      const actualHash = `sha256-${sha256Hex(fs.readFileSync(fileDiskPath))}`;
      actualHashes.push([relFile, actualHash]);
      if (actualHash !== expectedHash) {
        allFilesValid = false;
        violations.push({
          type: 'integrity_mismatch',
          file: lockRelPath,
          specifier,
          message: `SHA-256 integrity mismatch for "${entry.vendorDir}/${relFile}" (${specifier}): expected ${expectedHash}, got ${actualHash}`,
        });
      }
    }

    if (allFilesValid) {
      const recomputedCombined = `sha256-${sha256Hex(
        actualHashes.map(([k, v]) => `${k}:${v}`).join('\n')
      )}`;
      if (typeof entry.integrity !== 'string' || entry.integrity !== recomputedCombined) {
        violations.push({
          type: 'integrity_mismatch',
          file: lockRelPath,
          specifier,
          message: `Combined SHA-256 integrity mismatch for "${specifier}" in ${lockRelPath}: expected ${String(entry.integrity)}, got ${recomputedCombined}`,
        });
      }
    }
  }
}

function getViolationHint(v) {
  if (!v || typeof v !== 'object') return null;
  if (v.hint) return v.hint;
  const spec = typeof v.specifier === 'string' ? v.specifier : '';
  if (v.type === 'unmapped_import') {
    if (spec === 'react' || spec === 'react-dom' || spec.startsWith('react/')) {
      return 'Nulweld uses @nulweld/web (@Component, @Signal, @Computed, @Effect) instead of React.';
    }
    if (spec === 'zod' || spec === 'yup' || spec === 'class-validator' || spec === 'class-transformer') {
      return 'Use @nulweld/schema (s.* and built-in class-validator/class-transformer decorators) instead.';
    }
    if (spec === 'typeorm' || spec === 'prisma' || spec === '@prisma/client' || spec === 'drizzle-orm') {
      return 'Use @nulweld/orm (@Entity, @Column, DataSource, Repository, QueryBuilder) instead.';
    }
    if (spec.startsWith('@nestjs/')) {
      return 'Use @nulweld/server (@Module, @Controller, @Injectable, @Get/@Post) instead of @nestjs/*.';
    }
    if (spec === 'axios') {
      return 'Use createTypedClient() or createHttpClient() from @nulweld/http instead of axios.';
    }
    if (spec.startsWith('node:') || spec === '@nulweld/orm' || spec === '@nulweld/server' || spec === '@nulweld/admin' || spec === '@nulweld/devtools') {
      return 'Browser/isomorphic files cannot import Node-only modules. Move shared DTOs/contracts to a runtime:isomorphic library in libs/.';
    }
    if (spec && !spec.startsWith('.') && !spec.startsWith('/')) {
      return `Map "${spec}" in nulweld.json "imports" or vendor it with: nulweld add <source> --as ${spec}`;
    }
  }
  if (v.type === 'boundary_app_to_app') {
    return 'Extract shared DTOs, types, or utilities into a library with: nulweld g lib <name> --runtime isomorphic';
  }
  if (v.type === 'node_modules' || v.type === 'forbidden_lockfile') {
    return 'Remove node_modules and external lockfiles; use zero-dep @nulweld/* APIs or "nulweld add" for SHA-256 vendoring.';
  }
  if (v.type === 'hardcoded_color' || v.type === 'raw_color') {
    return 'Replace hardcoded colors with var(--...) tokens from @nulweld/styles/tokens.css so Light and Dark themes stay in sync.';
  }
  return null;
}

export function auditProject({
  dir = '.',
  silent = false,
  json = false,
  workspace = null,
  graph = null,
  projectName = null,
  allowNulweldNpm = false,
} = {}) {
  const targetDir = path.resolve(process.cwd(), dir);
  const detectedRoot = findWorkspaceRoot(targetDir);
  const workspaceRoot = isPathInside(detectedRoot, targetDir) ? detectedRoot : targetDir;

  const violations = [];
  let resolvedWorkspace = workspace;
  let rootManifestErrorReported = false;
  if (!resolvedWorkspace) {
    try {
      resolvedWorkspace = loadWorkspace(targetDir, { rootDir: workspaceRoot });
    } catch (err) {
      resolvedWorkspace = null;
      rootManifestErrorReported = true;
      violations.push({
        type: 'invalid_manifest',
        file: 'nulweld.json',
        message: `Failed to load workspace manifests (refusing to skip boundary audit): ${err?.message || err}`,
      });
    }
  }

  const importsMap = Object.create(null);
  const auditedNulweldPaths = new Set();

  function auditNulweldManifest(cfgPath, cfgRel, { populateImportsMap = false } = {}) {
    const resolvedKey =
      process.platform === 'win32'
        ? path.resolve(cfgPath).toLowerCase()
        : path.resolve(cfgPath);
    if (auditedNulweldPaths.has(resolvedKey)) return;
    auditedNulweldPaths.add(resolvedKey);

    let cfg;
    try {
      cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch (err) {
      if (!(rootManifestErrorReported && cfgRel === 'nulweld.json')) {
        violations.push({
          type: 'invalid_manifest',
          file: cfgRel,
          message: `Invalid JSON in ${cfgRel}: ${err?.message || err}`,
        });
      }
      return;
    }

    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      if (!(rootManifestErrorReported && cfgRel === 'nulweld.json')) {
        violations.push({
          type: 'invalid_manifest',
          file: cfgRel,
          message: `Invalid manifest structure in ${cfgRel}: expected a JSON object`,
        });
      }
      return;
    }

    if (cfg.imports && typeof cfg.imports === 'object' && !Array.isArray(cfg.imports)) {
      for (const [specKey, target] of Object.entries(cfg.imports)) {
        if (specKey === '__proto__' || specKey === 'constructor' || specKey === 'prototype') continue;
        let rejected = false;
        if (isExternalOrSchemeUrl(specKey)) {
          violations.push({
            type: 'external_importmap_url',
            file: cfgRel,
            specifier: specKey,
            message: `Forbidden external or scheme importmap key "${specKey}" in ${cfgRel}`,
          });
          rejected = true;
        }
        if (isExternalOrSchemeUrl(target)) {
          violations.push({
            type: 'external_importmap_url',
            file: cfgRel,
            specifier: target,
            message: `Forbidden external or scheme importmap URL "${target}" for "${specKey}" in ${cfgRel}`,
          });
          rejected = true;
        }
        if (rejected) continue;
        if (populateImportsMap) {
          importsMap[specKey] = target;
        }
      }
    }

    if (cfg.scopes && typeof cfg.scopes === 'object' && !Array.isArray(cfg.scopes)) {
      for (const [scopeKey, scopeMap] of Object.entries(cfg.scopes)) {
        if (scopeKey === '__proto__' || scopeKey === 'constructor' || scopeKey === 'prototype') continue;
        if (isExternalOrSchemeUrl(scopeKey)) {
          violations.push({
            type: 'external_importmap_url',
            file: cfgRel,
            specifier: scopeKey,
            message: `Forbidden external or scheme importmap scope "${scopeKey}" in ${cfgRel}`,
          });
        }
        if (!scopeMap || typeof scopeMap !== 'object' || Array.isArray(scopeMap)) continue;
        for (const [specKey, target] of Object.entries(scopeMap)) {
          if (specKey === '__proto__' || specKey === 'constructor' || specKey === 'prototype') continue;
          if (isExternalOrSchemeUrl(specKey)) {
            violations.push({
              type: 'external_importmap_url',
              file: cfgRel,
              specifier: specKey,
              message: `Forbidden external or scheme scoped importmap key "${specKey}" in ${cfgRel}`,
            });
          }
          if (isExternalOrSchemeUrl(target)) {
            violations.push({
              type: 'external_importmap_url',
              file: cfgRel,
              specifier: target,
              message: `Forbidden external or scheme scoped importmap URL "${target}" for "${specKey}" in ${cfgRel}`,
            });
          }
        }
      }
    }
  }

  const configCandidates = [path.join(workspaceRoot, 'nulweld.json')];
  if (!sameDiskPath(targetDir, workspaceRoot)) {
    configCandidates.push(path.join(targetDir, 'nulweld.json'));
  }
  for (const cfgPath of configCandidates) {
    if (fs.existsSync(cfgPath)) {
      const cfgRel = toPosix(path.relative(workspaceRoot, cfgPath)) || 'nulweld.json';
      auditNulweldManifest(cfgPath, cfgRel, { populateImportsMap: true });
    }
  }

  const workspacePkgs = discoverWorkspaceNulweldPackages(workspaceRoot);
  const distRel = toPosix(resolvedWorkspace?.layout?.distDir || 'dist').replace(/^\/+|\/+$/g, '');
  let filesScanned = 0;
  let manifestsChecked = 0;
  // Active-ancestor recursion stack (NOT a global visited set) so symlink cycles terminate
  // without allowing a Node-allowed symlink to suppress auditing a browser-only directory later.
  const activeRealDirs = new Set();
  try {
    activeRealDirs.add(fs.realpathSync(targetDir));
  } catch {
    activeRealDirs.add(targetDir);
  }

  function scanDir(currentDir) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const lowerName = entry.name.toLowerCase();
      if (lowerName === '.git') continue;
      const fullPath = path.join(currentDir, entry.name);
      const relPath = toPosix(path.relative(workspaceRoot, fullPath));
      const relFromTarget = toPosix(path.relative(targetDir, fullPath));
      if (lowerName === '.nulweld' && (relPath.toLowerCase() === '.nulweld' || relFromTarget.toLowerCase() === '.nulweld')) {
        continue;
      }
      if (relPath === distRel && entry.isDirectory()) continue;

      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      let resolvedDirRealPath = null;

      if (entry.isSymbolicLink()) {
        // Flag symlinked node_modules or forbidden lockfiles even if dangling (case-insensitive)
        if (lowerName === 'node_modules') {
          violations.push({
            type: 'node_modules',
            file: relPath,
            message: `Forbidden node_modules symlink found at ${relPath}`,
          });
          continue;
        }
        if (FORBIDDEN_LOCKFILES.has(lowerName)) {
          violations.push({
            type: 'forbidden_lockfile',
            file: relPath,
            message: `Forbidden npm/yarn/pnpm lockfile symlink found: ${relPath}`,
          });
          continue;
        }
        try {
          const realTarget = fs.realpathSync(fullPath);
          const stat = fs.statSync(realTarget);
          if (stat.isDirectory()) {
            if (activeRealDirs.has(realTarget)) continue; // cycle guard
            resolvedDirRealPath = realTarget;
            isDir = true;
          } else if (stat.isFile()) {
            isFile = true;
          }
        } catch {
          continue; // broken symlink
        }
      } else if (isDir) {
        if (lowerName !== 'node_modules') {
          try {
            const realDir = fs.realpathSync(fullPath);
            if (activeRealDirs.has(realDir)) continue;
            resolvedDirRealPath = realDir;
          } catch {}
        }
      }

      if (isDir) {
        if (lowerName === 'node_modules') {
          if (allowNulweldNpm && relPath.toLowerCase() === 'node_modules') {
            // In consumer npm mode, permit top-level node_modules ONLY if every installed package
            // is an official first-party Nulweld package passing deep manifest & containment checks.
            let realNodeModules;
            try {
              realNodeModules = fs.realpathSync(fullPath);
            } catch {
              violations.push({
                type: 'node_modules',
                file: relPath,
                message: `Unable to resolve realpath of ${relPath}`,
              });
              continue;
            }
            const nmEntries = fs.readdirSync(fullPath, { withFileTypes: true });
            const auditedPkgRealDirs = new Set();
            let pendingBinDir = null;
            for (const nmEntry of nmEntries) {
              const nmName = nmEntry.name;
              const nmChildPath = path.join(fullPath, nmName);
              const nmChildRel = toPosix(path.join(relPath, nmName));
              if (nmName === '.bin' && nmEntry.isDirectory() && !nmEntry.isSymbolicLink()) {
                pendingBinDir = { path: nmChildPath, rel: nmChildRel };
                continue;
              }
              if (nmName === '.package-lock.json' && nmEntry.isFile() && !nmEntry.isSymbolicLink()) {
                validateAllowedNpmPackageLock(nmChildPath, nmChildRel, violations);
                continue;
              }
              if (nmName === '@nulweld') {
                let realScopeDir;
                try {
                  realScopeDir = fs.realpathSync(nmChildPath);
                  if (!fs.statSync(realScopeDir).isDirectory() || !isPathInside(realNodeModules, realScopeDir)) {
                    violations.push({
                      type: 'node_modules',
                      file: nmChildRel,
                      message: `Invalid or escaping @nulweld scope directory at ${nmChildRel}`,
                    });
                    continue;
                  }
                } catch {
                  violations.push({
                    type: 'node_modules',
                    file: nmChildRel,
                    message: `Unreadable or broken @nulweld scope directory at ${nmChildRel}`,
                  });
                  continue;
                }
                const scopedEntries = fs.readdirSync(realScopeDir, { withFileTypes: true });
                for (const scopedEntry of scopedEntries) {
                  const expectedPkgName = `@nulweld/${scopedEntry.name}`;
                  const scopedChildPath = path.join(realScopeDir, scopedEntry.name);
                  const scopedChildRel = toPosix(path.join(nmChildRel, scopedEntry.name));
                  if (!isFirstPartyNulweldPackage(expectedPkgName)) {
                    violations.push({
                      type: 'node_modules',
                      file: scopedChildRel,
                      message: `Forbidden unofficial package "${expectedPkgName}" found in ${relPath} (--allow-nulweld-npm permits only official first-party Nulweld packages)`,
                    });
                    continue;
                  }
                  const auditedDir = auditInstalledNulweldPackage(scopedChildPath, expectedPkgName, scopedChildRel, realNodeModules, violations);
                  if (auditedDir) auditedPkgRealDirs.add(auditedDir);
                }
                continue;
              }
              if (nmName === 'nulweld' || nmName === 'create-nulweld') {
                const auditedDir = auditInstalledNulweldPackage(nmChildPath, nmName, nmChildRel, realNodeModules, violations);
                if (auditedDir) auditedPkgRealDirs.add(auditedDir);
                continue;
              }
              violations.push({
                type: 'node_modules',
                file: nmChildRel,
                message: `Forbidden third-party entry "${nmName}" found in ${relPath} (--allow-nulweld-npm permits only official first-party Nulweld packages)`,
              });
            }
            if (pendingBinDir) {
              auditNodeModulesBinDir(pendingBinDir.path, pendingBinDir.rel, realNodeModules, auditedPkgRealDirs, violations);
            }
            continue;
          }
          violations.push({
            type: 'node_modules',
            file: relPath,
            message: `Forbidden node_modules directory found at ${relPath}`,
          });
          continue;
        }
        if (resolvedDirRealPath) activeRealDirs.add(resolvedDirRealPath);
        try {
          scanDir(fullPath);
        } finally {
          if (resolvedDirRealPath) activeRealDirs.delete(resolvedDirRealPath);
        }
        continue;
      }

      if (!isFile) continue;
      filesScanned++;

      if (FORBIDDEN_LOCKFILES.has(lowerName)) {
        if (allowNulweldNpm && lowerName === 'package-lock.json' && relPath.toLowerCase() === 'package-lock.json') {
          validateAllowedNpmPackageLock(fullPath, relPath, violations);
        } else {
          violations.push({
            type: 'forbidden_lockfile',
            file: relPath,
            message: `Forbidden npm/yarn/pnpm lockfile found: ${relPath}`,
          });
        }
        continue;
      }

      if (lowerName === 'package.json') {
        manifestsChecked++;
        validateZeroDepPackageJson(fullPath, relPath, violations, { allowNulweldNpm });
        continue;
      }

      if (lowerName === 'nulweld.json') {
        auditNulweldManifest(fullPath, relPath, { populateImportsMap: false });
        continue;
      }

      if (lowerName === 'nulweld.lock.json') {
        verifyVendoredLockfile(fullPath, relPath, violations);
        continue;
      }

      const ext = path.extname(entry.name).toLowerCase();
      if (
        ext === '.js' ||
        ext === '.mjs' ||
        ext === '.cjs' ||
        ext === '.ts' ||
        ext === '.mts' ||
        ext === '.cts' ||
        ext === '.tsx' ||
        ext === '.jsx'
      ) {
        const rawSource = fs.readFileSync(fullPath, 'utf8');
        const wsNodeDecision = isNodeAllowedByWorkspace(resolvedWorkspace, fullPath, relPath, ext);
        const isNodeFile = wsNodeDecision !== null ? wsNodeDecision : isNodeAllowedFile(relPath, ext);
        let scanSource = rawSource;
        if (ext === '.tsx' || ext === '.jsx') {
          try {
            scanSource = transformJsx(rawSource, { filename: relPath });
          } catch {
            scanSource = rawSource;
          }
        }
        const specs = [
          ...extractImportSpecifiers(scanSource),
          ...extractRequireSpecifiers(scanSource),
          ...extractBoundDynamicImportSpecifiers(scanSource),
        ];
        const isOfficialPackageRuntimeFile =
          /^packages\/[^/]+\//.test(relPath) &&
          !isClientSubdir(relPath) &&
          !relPath.endsWith('.d.ts') &&
          !relPath.endsWith('.d.mts');
        for (const s of specs) {
          if (
            isOfficialPackageRuntimeFile &&
            !s.typeOnly &&
            !(s.boundFrom && isNodeFile) &&
            s.specifier.startsWith('@nulweld/') &&
            !(relPath === 'packages/server/register.mjs' && s.specifier === '@nulweld/cli/tsx-compiler.mjs')
          ) {
            violations.push({
              type: 'bare_internal_package_import',
              file: relPath,
              line: s.line,
              specifier: s.specifier,
              message: `Official package file must use relative intra-repo imports instead of "${s.specifier}" at ${relPath}:${s.line}`,
            });
            continue;
          }
          if (!isAllowedImportSpecifier(s.specifier, importsMap, isNodeFile, workspacePkgs, Boolean(s.typeOnly), resolvedWorkspace)) {
            violations.push({
              type: 'unmapped_import',
              file: relPath,
              line: s.line,
              specifier: s.specifier,
              message: `Unmapped or external import "${s.specifier}" at ${relPath}:${s.line}`,
            });
          }
        }
        auditJsSecurityTokens(scanSource, relPath, isNodeFile, violations);
      } else if (ext === '.css' || ext === '.scss') {
        const css = fs.readFileSync(fullPath, 'utf8');
        const wsTokenDecision = isTokenEnforcedByWorkspace(resolvedWorkspace, fullPath, relPath);
        auditStylesheetFile(css, relPath, violations, wsTokenDecision);
      } else if (ext === '.html' || ext === '.htm') {
        const html = fs.readFileSync(fullPath, 'utf8');
        auditHtmlFile(html, relPath, importsMap, workspacePkgs, violations, resolvedWorkspace);
      }
    }
  }

  scanDir(targetDir);

  // Enforce workspace module boundaries when auditing a workspace (or a single project inside one)
  if (resolvedWorkspace?.isWorkspace && resolvedWorkspace.boundaries?.enforce) {
    let scopedProjects = null;
    if (projectName) {
      scopedProjects = [projectName];
    } else if (!sameDiskPath(targetDir, workspaceRoot)) {
      scopedProjects = resolvedWorkspace.projectList
        .filter((p) => isPathInside(targetDir, p.rootDir) || isPathInside(p.rootDir, targetDir))
        .map((p) => p.name);
    }
    if (scopedProjects === null || scopedProjects.length > 0) {
      const boundaryRes = checkWorkspaceBoundaries(resolvedWorkspace, {
        graph,
        projects: scopedProjects,
      });
      if (!boundaryRes.ok) {
        violations.push(...boundaryRes.violations);
      }
    }
  }

  for (const v of violations) {
    const hint = getViolationHint(v);
    if (hint && !v.hint) {
      v.hint = hint;
    }
  }

  const ok = violations.length === 0;
  if (json && !silent) {
    process.stdout.write(
      JSON.stringify(
        {
          ok,
          filesScanned,
          manifestsChecked,
          violationCount: violations.length,
          violations,
        },
        null,
        2,
      ) + '\n',
    );
  } else if (!silent) {
    if (ok) {
      const c = createStyler(supportsColor({ stream: process.stdout }));
      console.log(
        '\n' +
          formatCard({
            title: `NULWELD v${getNulweldVersion()}`,
            subtitle: 'audit',
            lines: [
              '',
              `  ${c.green(GLYPHS.ok)} ${c.bold(c.green('Nulweld Audit PASSED'))}`,
              '',
              `  ${c.dim('Files scanned'.padEnd(20))} ${c.white(String(filesScanned))}`,
              `  ${c.dim('Zero-dep manifests'.padEnd(20))} ${c.white(String(manifestsChecked))} ${c.dim('(0 external deps · 0 install scripts)')}`,
              `  ${c.dim('node_modules'.padEnd(20))} ${c.green('0')}`,
              `  ${c.dim('Lockfiles'.padEnd(20))} ${c.green('0')}`,
              `  ${c.dim('Unmapped imports'.padEnd(20))} ${c.green('0')}`,
              '',
            ],
          }) +
          '\n',
      );
    } else {
      const c = createStyler(supportsColor({ stream: process.stderr }));
      console.error(
        '\n' +
          formatCard({
            title: `NULWELD v${getNulweldVersion()}`,
            subtitle: 'audit',
            stream: process.stderr,
            lines: [
              '',
              `  ${c.red(GLYPHS.err)} ${c.bold(c.red(`Nulweld Audit FAILED (${violations.length} violation${violations.length === 1 ? '' : 's'})`))}`,
              '',
            ],
          }),
      );
      for (const v of violations) {
        console.error(`  ${c.red(GLYPHS.err)} ${c.yellow(`[${v.type}]`)} ${v.message}`);
        if (v.hint) {
          console.error(`    ${c.dim(GLYPHS.arrow)} ${c.cyan(v.hint)}`);
        }
      }
      console.error('');
    }
  }

  return { ok, violations, filesScanned, manifestsChecked };
}
