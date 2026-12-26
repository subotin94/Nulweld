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
import { findWorkspaceRoot, isPathInside, toPosix } from './utils.mjs';
import { extractImportSpecifiers, extractRequireSpecifiers } from './lexer.mjs';
import { parseHtmlTagAttrs } from './html.mjs';
import { transformJsx } from '../tsx-compiler.mjs';

function isClientSubdir(relPath) {
  return /^packages\/[^/]+\/client\//.test(relPath);
}

/**
 * Determines whether a file is allowed to import `node:*` built-ins:
 * - Strictly FORBIDDEN in browser-only packages (`packages/core`, `router`, `i18n`, `http`, `schema`,
 *   `ui`, `styles` runtime, `demo/`, `demo-fullstack/web/`, and any `packages/∗/client/`).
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

function isAllowedImportSpecifier(spec, importsMap, isNodeModuleFile, workspacePkgs = null, isTypeOnly = false) {
  if (spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/')) {
    return true;
  }
  if (spec.startsWith('node:')) {
    return isNodeModuleFile;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(spec)) {
    return false;
  }
  if (Object.prototype.hasOwnProperty.call(importsMap, spec)) {
    return true;
  }
  for (const key of Object.keys(importsMap)) {
    if (key.endsWith('/') && spec.startsWith(key)) {
      return true;
    }
  }
  if ((isNodeModuleFile || isTypeOnly) && matchesWorkspacePackage(spec, workspacePkgs)) {
    return true;
  }
  return false;
}

function validateZeroDepPackageJson(fullPath, relPath, violations) {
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

  for (const field of FORBIDDEN_DEP_FIELDS) {
    const val = pkg[field];
    if (Array.isArray(val) && val.length > 0) {
      violations.push({
        type: 'external_dependency',
        file: relPath,
        field,
        message: `Forbidden non-empty "${field}" (${val.join(', ')}) in ${relPath}`,
      });
    } else if (val && typeof val === 'object' && Object.keys(val).length > 0) {
      violations.push({
        type: 'external_dependency',
        file: relPath,
        field,
        message: `Forbidden non-empty "${field}" (${Object.keys(val).join(', ')}) in ${relPath}`,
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

  if (pkg.peerDependencies && typeof pkg.peerDependencies === 'object') {
    for (const peer of Object.keys(pkg.peerDependencies)) {
      if (!peer.startsWith('@nulweld/')) {
        violations.push({
          type: 'external_peer_dependency',
          file: relPath,
          specifier: peer,
          message: `Non-@nulweld/* peerDependency "${peer}" is not allowed in ${relPath}`,
        });
      }
    }
  }
}

function isExternalCdnUrl(url) {
  return typeof url === 'string' && /^(?:https?:|\/\/)/i.test(url.trim());
}

function auditHtmlFile(html, relPath, importsMap, workspacePkgs, violations) {
  const stripped = html.replace(/<!--[\s\S]*?-->/g, '');

  // 1. Audit all <script> tags: external src, importmap URLs, module & classic dynamic imports
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = scriptRe.exec(stripped)) !== null) {
    const attrs = parseHtmlTagAttrs(m[1]);
    const inlineBody = m[2];

    if (attrs.src && isExternalCdnUrl(attrs.src)) {
      violations.push({
        type: 'external_cdn_asset',
        file: relPath,
        specifier: attrs.src,
        message: `External CDN <script src="${attrs.src}"> is forbidden in ${relPath}`,
      });
    }

    const scriptType = (attrs.type || '').trim().toLowerCase();
    if (scriptType === 'importmap') {
      if (!inlineBody.trim()) continue;
      try {
        const parsed = JSON.parse(inlineBody);
        const checkMap = (mapObj) => {
          if (!mapObj || typeof mapObj !== 'object') return;
          for (const target of Object.values(mapObj)) {
            if (isExternalCdnUrl(target)) {
              violations.push({
                type: 'external_importmap_url',
                file: relPath,
                specifier: target,
                message: `External CDN importmap URL "${target}" is forbidden in ${relPath}`,
              });
            }
          }
        };
        checkMap(parsed?.imports);
        if (parsed?.scopes && typeof parsed.scopes === 'object') {
          for (const scopeMap of Object.values(parsed.scopes)) {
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
      const specs = extractImportSpecifiers(inlineBody);
      for (const s of specs) {
        if (!isAllowedImportSpecifier(s.specifier, importsMap, false, workspacePkgs, false)) {
          violations.push({
            type: 'unmapped_import',
            file: relPath,
            line: s.line,
            specifier: s.specifier,
            message: `Unmapped inline ${isModuleScript ? 'module' : 'script'} import "${s.specifier}" in ${relPath}`,
          });
        }
      }
    }
  }

  // 2. Audit all <link> tags for external CDN hrefs
  const linkRe = /<link\b([^>]*)>/gi;
  while ((m = linkRe.exec(stripped)) !== null) {
    const attrs = parseHtmlTagAttrs(m[1]);
    if (!attrs.href || !isExternalCdnUrl(attrs.href)) continue;
    const relTokens = (attrs.rel || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    const isNonResource = relTokens.length > 0 && relTokens.every((r) => NON_RESOURCE_LINK_RELS.has(r));
    if (isNonResource) continue;
    violations.push({
      type: 'external_cdn_asset',
      file: relPath,
      specifier: attrs.href,
      message: `External CDN <link href="${attrs.href}"> is forbidden in ${relPath}`,
    });
  }
}

export function auditProject({ dir = '.', silent = false } = {}) {
  const targetDir = path.resolve(process.cwd(), dir);
  const detectedRoot = findWorkspaceRoot(targetDir);
  const workspaceRoot = isPathInside(detectedRoot, targetDir) ? detectedRoot : targetDir;

  let importsMap = {};
  const configCandidates = [path.join(workspaceRoot, 'nulweld.json')];
  if (path.resolve(targetDir) !== path.resolve(workspaceRoot)) {
    configCandidates.push(path.join(targetDir, 'nulweld.json'));
  }
  for (const cfgPath of configCandidates) {
    if (fs.existsSync(cfgPath)) {
      try {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (cfg?.imports && typeof cfg.imports === 'object') {
          importsMap = { ...importsMap, ...cfg.imports };
        }
      } catch {
        // ignore invalid nulweld.json
      }
    }
  }

  const workspacePkgs = discoverWorkspaceNulweldPackages(workspaceRoot);
  const violations = [];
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
      if (entry.name === '.git') continue;
      const fullPath = path.join(currentDir, entry.name);
      const relPath = toPosix(path.relative(workspaceRoot, fullPath));

      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      let resolvedDirRealPath = null;

      if (entry.isSymbolicLink()) {
        // Flag symlinked node_modules or forbidden lockfiles even if dangling
        if (entry.name === 'node_modules') {
          violations.push({
            type: 'node_modules',
            file: relPath,
            message: `Forbidden node_modules symlink found at ${relPath}`,
          });
          continue;
        }
        if (FORBIDDEN_LOCKFILES.has(entry.name)) {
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
        if (entry.name !== 'node_modules') {
          try {
            const realDir = fs.realpathSync(fullPath);
            if (activeRealDirs.has(realDir)) continue;
            resolvedDirRealPath = realDir;
          } catch {}
        }
      }

      if (isDir) {
        if (entry.name === 'node_modules') {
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

      if (FORBIDDEN_LOCKFILES.has(entry.name)) {
        violations.push({
          type: 'forbidden_lockfile',
          file: relPath,
          message: `Forbidden npm/yarn/pnpm lockfile found: ${relPath}`,
        });
        continue;
      }

      if (entry.name === 'package.json') {
        manifestsChecked++;
        validateZeroDepPackageJson(fullPath, relPath, violations);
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
        const isNodeFile = isNodeAllowedFile(relPath, ext);
        let scanSource = rawSource;
        if (ext === '.tsx' || ext === '.jsx') {
          try {
            scanSource = transformJsx(rawSource, { filename: relPath });
          } catch {
            scanSource = rawSource;
          }
        }
        const specs = extractImportSpecifiers(scanSource);
        if (ext === '.cjs' || ext === '.cts') {
          specs.push(...extractRequireSpecifiers(scanSource));
        }
        for (const s of specs) {
          if (!isAllowedImportSpecifier(s.specifier, importsMap, isNodeFile, workspacePkgs, Boolean(s.typeOnly))) {
            violations.push({
              type: 'unmapped_import',
              file: relPath,
              line: s.line,
              specifier: s.specifier,
              message: `Unmapped or external import "${s.specifier}" at ${relPath}:${s.line}`,
            });
          }
        }
      } else if (ext === '.html' || ext === '.htm') {
        const html = fs.readFileSync(fullPath, 'utf8');
        auditHtmlFile(html, relPath, importsMap, workspacePkgs, violations);
      }
    }
  }

  scanDir(targetDir);

  const ok = violations.length === 0;
  if (!silent) {
    if (ok) {
      console.log(`\n  Nulweld Audit PASSED`);
      console.log(`  Scanned:           ${filesScanned} files`);
      console.log(`  Zero-dep manifests:${manifestsChecked} package.json (0 external deps, 0 install scripts)`);
      console.log(`  node_modules:      0`);
      console.log(`  Lockfiles:         0`);
      console.log(`  Unmapped imports:  0\n`);
    } else {
      console.error(`\n  Nulweld Audit FAILED (${violations.length} violation${violations.length === 1 ? '' : 's'}):`);
      for (const v of violations) {
        console.error(`  - [${v.type}] ${v.message}`);
      }
      console.error('');
    }
  }

  return { ok, violations, filesScanned, manifestsChecked };
}
