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
  extractBoundDynamicImportSpecifiers,
  extractImportSpecifiers,
  extractRequireSpecifiers,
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

function isAllowedImportSpecifier(
  spec,
  importsMap,
  isNodeModuleFile,
  workspacePkgs = null,
  isTypeOnly = false,
  workspace = null
) {
  if (isExternalCdnUrl(spec)) {
    return false;
  }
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

  const isOfficialManifest =
    (typeof pkg.name === 'string' && (pkg.name === 'nulweld' || pkg.name.startsWith('@nulweld/'))) ||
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

  const importRe = /@import\s+(?:url\(\s*)?(['"])([^'"]+)\1/gi;
  let m;
  while ((m = importRe.exec(cleaned)) !== null) {
    if (isExternalCdnUrl(m[2])) {
      violations.push({
        type: 'external_cdn_asset',
        file: relPath,
        specifier: m[2],
        message: `External CDN @import "${m[2]}" is forbidden in ${relPath}`,
      });
    }
  }

  const urlRe = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
  while ((m = urlRe.exec(cleaned)) !== null) {
    if (isExternalCdnUrl(m[2])) {
      violations.push({
        type: 'external_cdn_asset',
        file: relPath,
        specifier: m[2],
        message: `External CDN url("${m[2]}") is forbidden in ${relPath}`,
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

function auditJsSecurityTokens(source, relPath, isNodeFile, violations) {
  const tokens = tokenizeJS(source);
  for (let i = 0; i < tokens.length; i++) {
    const prev = i > 0 ? tokens[i - 1] : null;
    const tok = tokens[i];
    const next = tokens[i + 1];

    // Direct eval(...), optional eval?.(...), and indirect (0, eval)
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
      if (prev?.type === 'punct' && prev.value === ',' && next?.type === 'punct' && next.value === ')') {
        violations.push({
          type: 'forbidden_security_sink',
          file: relPath,
          line: tok.line,
          message: `Forbidden indirect eval usage at ${relPath}:${tok.line}`,
        });
        continue;
      }
    }

    // globalThis/window/self .eval / .Function (dot, optional chain, or bracket access)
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
    }

    // new Function(...) / new globalThis.Function(...)
    if (tok.type === 'ident' && tok.value === 'new' && !tok.isPropAccess) {
      if (next?.type === 'ident' && next.value === 'Function' && tokens[i + 2]?.type === 'punct' && tokens[i + 2].value === '(') {
        violations.push({
          type: 'forbidden_security_sink',
          file: relPath,
          line: tok.line,
          message: `Forbidden new Function() call at ${relPath}:${tok.line}`,
        });
        i += 1;
        continue;
      }
    }

    // Bare Function(...) / Function?.(...) (without `new`)
    if (
      tok.type === 'ident' &&
      tok.value === 'Function' &&
      !tok.isPropAccess &&
      !(prev?.type === 'ident' && (prev.value === 'new' || prev.value === 'function' || prev.value === 'class'))
    ) {
      if (
        (next?.type === 'punct' && next.value === '(') ||
        (next?.type === 'punct' && next.value === '?.' && tokens[i + 2]?.type === 'punct' && tokens[i + 2].value === '(')
      ) {
        violations.push({
          type: 'forbidden_security_sink',
          file: relPath,
          line: tok.line,
          message: `Forbidden Function() call at ${relPath}:${tok.line}`,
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

      // Non-literal dynamic import(...) expressions (e.g. import('node:' + 'fs'), import(`${a}fs`), import(['node:','fs'].join('')))
      // while allowing static string/template literals (checked by extractImportSpecifiers) and simple single-identifier calls (e.g. import(resolvedUrl)).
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
        const isSafeStaticOrIdent =
          coreLen === 1 &&
          Boolean(
            firstCore &&
              (firstCore.type === 'string' ||
                firstCore.type === 'ident' ||
                (firstCore.type === 'template' && !firstCore.hasExpressions))
          );
        if (coreLen > 0 && !isSafeStaticOrIdent) {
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

    // 2. Audit all <link> tags for external CDN hrefs
    if (tag.name === 'link') {
      const attrs = parseHtmlTagAttrs(tag.rawAttrs);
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

export function auditProject({ dir = '.', silent = false, json = false, workspace = null, graph = null, projectName = null } = {}) {
  const targetDir = path.resolve(process.cwd(), dir);
  const detectedRoot = findWorkspaceRoot(targetDir);
  const workspaceRoot = isPathInside(detectedRoot, targetDir) ? detectedRoot : targetDir;

  const violations = [];
  let resolvedWorkspace = workspace;
  if (!resolvedWorkspace) {
    try {
      resolvedWorkspace = loadWorkspace(targetDir, { rootDir: workspaceRoot });
    } catch (err) {
      resolvedWorkspace = null;
      violations.push({
        type: 'invalid_manifest',
        file: 'nulweld.json',
        message: `Failed to load workspace manifests (refusing to skip boundary audit): ${err?.message || err}`,
      });
    }
  }

  const importsMap = Object.create(null);
  const configCandidates = [path.join(workspaceRoot, 'nulweld.json')];
  if (!sameDiskPath(targetDir, workspaceRoot)) {
    configCandidates.push(path.join(targetDir, 'nulweld.json'));
  }
  for (const cfgPath of configCandidates) {
    if (fs.existsSync(cfgPath)) {
      const cfgRel = toPosix(path.relative(workspaceRoot, cfgPath)) || 'nulweld.json';
      try {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (cfg?.imports && typeof cfg.imports === 'object' && !Array.isArray(cfg.imports)) {
          for (const [specKey, target] of Object.entries(cfg.imports)) {
            if (specKey === '__proto__' || specKey === 'constructor' || specKey === 'prototype') continue;
            if (isExternalCdnUrl(target)) {
              violations.push({
                type: 'external_importmap_url',
                file: cfgRel,
                specifier: target,
                message: `External CDN importmap URL "${target}" for "${specKey}" is forbidden in ${cfgRel}`,
              });
              continue;
            }
            importsMap[specKey] = target;
          }
        }
        if (cfg?.scopes && typeof cfg.scopes === 'object' && !Array.isArray(cfg.scopes)) {
          for (const [scopeKey, scopeMap] of Object.entries(cfg.scopes)) {
            if (isExternalCdnUrl(scopeKey)) {
              violations.push({
                type: 'external_importmap_url',
                file: cfgRel,
                specifier: scopeKey,
                message: `External CDN importmap scope "${scopeKey}" is forbidden in ${cfgRel}`,
              });
            }
            if (!scopeMap || typeof scopeMap !== 'object' || Array.isArray(scopeMap)) continue;
            for (const [specKey, target] of Object.entries(scopeMap)) {
              if (isExternalCdnUrl(target)) {
                violations.push({
                  type: 'external_importmap_url',
                  file: cfgRel,
                  specifier: target,
                  message: `External CDN scoped importmap URL "${target}" for "${specKey}" is forbidden in ${cfgRel}`,
                });
              }
            }
          }
        }
      } catch {
        // Malformed nulweld.json already reported above via loadWorkspace
      }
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
        violations.push({
          type: 'forbidden_lockfile',
          file: relPath,
          message: `Forbidden npm/yarn/pnpm lockfile found: ${relPath}`,
        });
        continue;
      }

      if (lowerName === 'package.json') {
        manifestsChecked++;
        validateZeroDepPackageJson(fullPath, relPath, violations);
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
