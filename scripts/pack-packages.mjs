#!/usr/bin/env node
/**
 * Zero-dependency publishable npm package stager for `@nulweld/*`.
 *
 * - Discovers all `@nulweld/*` packages under `packages/<pkg>/` using their `package.json`
 *   (`"files"` allowlist + `package.json` + `README.md` / `LICENSE*` when present).
 * - Stages each package into `<outDir>/<dirName>` (default `.nulweld/pack/<dirName>`).
 * - Rewrites all cross-package relative specifiers (`../core/index.js`, `../../core/index.js`,
 *   `../server/decorator-compiler.mjs`, `../cli/scss-compiler.mjs`, etc.) inside staged
 *   `.js`, `.mjs`, `.cjs`, `.mts`, `.d.ts`, and `.d.mts` files into canonical bare `@nulweld/*`
 *   specifiers using `@nulweld/cli`'s real tokenizer/specifier parser so comments and data strings
 *   are never corrupted.
 * - Validates every staged package after rewriting: asserts ZERO escaping relative imports and
 *   verifies every `main`, `types`, `style`, `bin`, and `exports` target exists on disk.
 *
 * Usage:
 *   node scripts/pack-packages.mjs [--out <dir>] [--root <dir>] [--include-wrappers] [--silent]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  applyTextReplacements,
  extractImportSpecifiers,
  extractRequireSpecifiers,
  tokenizeJS,
} from '../packages/cli/lib/lexer.mjs';
import { assertSafeOutDir } from '../packages/cli/lib/utils.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..');

const REWRITABLE_FILE_RE = /\.(?:m?js|cjs|mts|d\.ts|d\.mts)$/i;
const SKIP_COPY_NAMES = new Set(['.DS_Store', 'Thumbs.db']);
const PACK_EXCLUDED_TEST_RE = /\.(?:test|spec)\.(?:mjs|js|ts|mts|cts|cjs|tsx|jsx)$/i;

/**
 * Normalize path separators to POSIX forward slashes.
 * @param {string} value
 * @returns {string}
 */
function toPosix(value) {
  return value.split(path.sep).join('/');
}

/**
 * Case-aware containment check verifying `targetPath` stays inside `rootDir`.
 * @param {string} rootDir
 * @param {string} targetPath
 * @returns {boolean}
 */
function isPathInside(rootDir, targetPath) {
  const normRoot = process.platform === 'win32' ? path.resolve(rootDir).toLowerCase() : path.resolve(rootDir);
  const normTarget = process.platform === 'win32' ? path.resolve(targetPath).toLowerCase() : path.resolve(targetPath);
  const rel = path.relative(normRoot, normTarget);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

/**
 * Recursively collect string target paths from a `package.json` `exports` entry.
 * @param {unknown} node
 * @param {string[]} out
 */
function collectExportTargetStrings(node, out) {
  if (typeof node === 'string') {
    out.push(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      collectExportTargetStrings(item, out);
    }
    return;
  }
  if (node && typeof node === 'object') {
    for (const val of Object.values(node)) {
      collectExportTargetStrings(val, out);
    }
  }
}

/**
 * Normalize a manifest relative path to `./<posix>` form.
 * @param {string} rawPath
 * @returns {string}
 */
function normalizeManifestRel(rawPath) {
  const clean = toPosix(String(rawPath || '').trim()).replace(/^\.\//, '').replace(/^\/+/, '');
  return `./${clean}`;
}

/**
 * Discover all `@nulweld/*` packages under `<rootDir>/packages/<pkg>/` and build a reverse
 * file-to-bare-specifier catalog driven directly by each package's `package.json`.
 *
 * @param {string} rootDir
 */
export function buildPackageCatalog(rootDir) {
  const packagesDir = path.join(path.resolve(rootDir), 'packages');
  if (!fs.existsSync(packagesDir) || !fs.statSync(packagesDir).isDirectory()) {
    throw new Error(`Packages directory not found: ${packagesDir}`);
  }

  const entries = fs
    .readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  const packages = [];
  const byDirName = new Map();
  const byPackageName = new Map();

  for (const entry of entries) {
    const pkgDir = path.join(packagesDir, entry.name);
    const manifestPath = path.join(pkgDir, 'package.json');
    if (!fs.existsSync(manifestPath)) continue;

    const pkg = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (typeof pkg?.name !== 'string' || !pkg.name.startsWith('@nulweld/')) {
      continue;
    }

    /** @type {Map<string, string>} */
    const exactTargets = new Map();
    /** @type {Array<{ filePrefix: string, fileSuffix: string, specPrefix: string, specSuffix: string }>} */
    const wildcardTargets = [];

    const registerExact = (relTarget, bareSpec) => {
      if (typeof relTarget !== 'string' || !relTarget.startsWith('./')) return;
      const norm = normalizeManifestRel(relTarget);
      if (!exactTargets.has(norm)) {
        exactTargets.set(norm, bareSpec);
      }
    };

    // 1. Register root exports (`.`, `main`, `types`, `style`) first so root package specifiers win.
    if (typeof pkg.exports === 'string') {
      registerExact(pkg.exports, pkg.name);
    } else if (pkg.exports && typeof pkg.exports === 'object' && !Array.isArray(pkg.exports)) {
      if (Object.prototype.hasOwnProperty.call(pkg.exports, '.')) {
        const rootTargets = [];
        collectExportTargetStrings(pkg.exports['.'], rootTargets);
        for (const t of rootTargets) {
          registerExact(t, pkg.name);
        }
      }
    }
    if (typeof pkg.main === 'string') registerExact(pkg.main, pkg.name);
    if (typeof pkg.types === 'string') registerExact(pkg.types, pkg.name);
    if (typeof pkg.style === 'string') registerExact(pkg.style, pkg.name);

    // 2. Register subpath exports and wildcard pattern exports.
    if (pkg.exports && typeof pkg.exports === 'object' && !Array.isArray(pkg.exports)) {
      for (const [subpath, targetNode] of Object.entries(pkg.exports)) {
        if (subpath === '.' || !subpath.startsWith('./')) continue;
        const targets = [];
        collectExportTargetStrings(targetNode, targets);
        const starIdx = subpath.indexOf('*');
        if (starIdx !== -1) {
          const specPrefix = `${pkg.name}/${subpath.slice(2, starIdx)}`;
          const specSuffix = subpath.slice(starIdx + 1);
          for (const t of targets) {
            if (typeof t !== 'string' || !t.startsWith('./')) continue;
            const normT = normalizeManifestRel(t);
            const tStar = normT.indexOf('*');
            if (tStar === -1) continue;
            wildcardTargets.push({
              filePrefix: normT.slice(0, tStar),
              fileSuffix: normT.slice(tStar + 1),
              specPrefix,
              specSuffix,
            });
          }
        } else {
          const bareSpec = `${pkg.name}/${subpath.slice(2)}`;
          for (const t of targets) {
            registerExact(t, bareSpec);
          }
        }
      }
    }

    wildcardTargets.sort((a, b) => b.filePrefix.length - a.filePrefix.length);

    const record = {
      dirName: entry.name,
      name: pkg.name,
      pkgDir,
      manifestPath,
      pkg,
      exactTargets,
      wildcardTargets,
    };
    packages.push(record);
    byDirName.set(entry.name, record);
    byPackageName.set(pkg.name, record);
  }

  return { packagesDir, packages, byDirName, byPackageName };
}

/**
 * Resolve an absolute target path inside a sibling `@nulweld/*` package to its canonical
 * bare package specifier (e.g. `packages/core/index.js` -> `@nulweld/web`,
 * `packages/server/decorator-compiler.mjs` -> `@nulweld/server/decorator-compiler.mjs`).
 *
 * @param {ReturnType<typeof buildPackageCatalog>['packages'][number]} targetPkg
 * @param {string} absTargetPath
 * @returns {string}
 */
export function resolveBarePackageSpecifier(targetPkg, absTargetPath, { sourcePkg = null, verify = false } = {}) {
  const relPosix = normalizeManifestRel(path.relative(targetPkg.pkgDir, absTargetPath));
  let resolvedSpec = null;
  let matchedExport = false;

  if (relPosix === './' || relPosix === './.') {
    resolvedSpec = targetPkg.name;
    matchedExport = true;
  } else {
    const exactHit = targetPkg.exactTargets.get(relPosix);
    if (exactHit) {
      resolvedSpec = exactHit;
      matchedExport = true;
    } else {
      for (const rule of targetPkg.wildcardTargets) {
        if (
          relPosix.startsWith(rule.filePrefix) &&
          relPosix.endsWith(rule.fileSuffix) &&
          relPosix.length >= rule.filePrefix.length + rule.fileSuffix.length
        ) {
          const matched = relPosix.slice(
            rule.filePrefix.length,
            rule.fileSuffix.length > 0 ? relPosix.length - rule.fileSuffix.length : undefined,
          );
          resolvedSpec = `${rule.specPrefix}${matched}${rule.specSuffix}`;
          matchedExport = true;
          break;
        }
      }
    }
  }

  if (!resolvedSpec) {
    if (relPosix === './index.js' || relPosix === './index.mjs' || relPosix === './index.d.ts') {
      resolvedSpec = targetPkg.name;
      matchedExport = !targetPkg.pkg?.exports;
    } else {
      resolvedSpec = `${targetPkg.name}/${relPosix.slice(2)}`;
      matchedExport = !targetPkg.pkg?.exports;
    }
  }

  if (verify) {
    if (targetPkg.pkg?.exports && !matchedExport) {
      throw new Error(
        `Rewritten specifier "${resolvedSpec}" targets "${relPosix}" which is not exported by ${targetPkg.name}/package.json "exports"`,
      );
    }
    if (sourcePkg && sourcePkg.name !== targetPkg.name) {
      const peers = sourcePkg.pkg?.peerDependencies;
      if (!peers || !Object.prototype.hasOwnProperty.call(peers, targetPkg.name)) {
        throw new Error(
          `${sourcePkg.name} references "${resolvedSpec}" (${targetPkg.name}) which is missing from ${sourcePkg.name}/package.json "peerDependencies"`,
        );
      }
    }
  }

  return resolvedSpec;
}

/**
 * Extract string/template argument inside a call expression `fn(...)`, mirroring `lexer.mjs`
 * handling of optional wrapping parentheses.
 * @param {Array<any>} tokens
 * @param {number} openParenIdx
 */
function extractSingleCallStringArg(tokens, openParenIdx) {
  let argIdx = openParenIdx + 1;
  let extraParens = 0;
  while (tokens[argIdx]?.type === 'punct' && tokens[argIdx].value === '(') {
    extraParens++;
    argIdx++;
  }
  const arg = tokens[argIdx];
  if (!arg) return null;

  let closeIdx =
    arg.type === 'template' && typeof arg.endTokenIndex === 'number'
      ? arg.endTokenIndex
      : argIdx + 1;
  for (let p = 0; p < extraParens; p++) {
    if (!(tokens[closeIdx]?.type === 'punct' && tokens[closeIdx].value === ')')) {
      return null;
    }
    closeIdx++;
  }
  const afterArg = tokens[closeIdx];
  if (!afterArg || afterArg.type !== 'punct' || (afterArg.value !== ')' && afterArg.value !== ',')) {
    return null;
  }

  if (arg.type === 'string') {
    return {
      specifier: arg.value,
      start: arg.start,
      end: arg.end,
      quote: arg.quote,
      line: arg.line,
      rewritable: true,
    };
  }
  if (arg.type === 'template') {
    if (!arg.hasExpressions) {
      return {
        specifier: arg.value,
        start: arg.start,
        end: arg.end,
        quote: '`',
        line: arg.line,
        rewritable: true,
      };
    }
    if (arg.firstQuasi && /^\.\.?\//.test(arg.firstQuasi)) {
      return {
        specifier: arg.firstQuasi,
        start: arg.start,
        end: arg.end,
        quote: '`',
        line: arg.line,
        rewritable: false,
      };
    }
  }
  return null;
}

/**
 * Extract all `require(...)` calls AND calls to local bindings created via `createRequire(...)`
 * (e.g. `const requireFromHere = createRequire(import.meta.url); requireFromHere('../server/...')`).
 * Uses `tokenizeJS` so comments, regexes, and non-call string literals are never misidentified.
 *
 * @param {string} source
 */
export function extractRequireAndCreateRequireSpecifiers(source) {
  return extractRequireSpecifiers(source);
}

/**
 * Extract `new URL('<relative>', import.meta.url)` expressions using `tokenizeJS` so
 * cross-package relative URL references (e.g. `new URL('../core/index.js', import.meta.url)`)
 * can be rewritten to `import.meta.resolve(...)` and validated in staged packages.
 *
 * @param {string} source
 */
export function extractMetaUrlSpecifiers(source) {
  const tokens = tokenizeJS(source);
  const results = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== 'ident' || tok.isPropAccess || tok.value !== 'new') continue;
    const urlTok = tokens[i + 1];
    const openTok = tokens[i + 2];
    if (!urlTok || urlTok.type !== 'ident' || urlTok.value !== 'URL') continue;
    if (!openTok || openTok.type !== 'punct' || openTok.value !== '(') continue;

    // First argument: static string or expressionless template literal (optional parens)
    let argIdx = i + 3;
    let extraParens = 0;
    while (tokens[argIdx]?.type === 'punct' && tokens[argIdx].value === '(') {
      extraParens++;
      argIdx++;
    }
    const specTok = tokens[argIdx];
    if (!specTok) continue;
    let specifier = null;
    if (specTok.type === 'string') {
      specifier = specTok.value;
    } else if (specTok.type === 'template' && !specTok.hasExpressions) {
      specifier = specTok.value;
    } else {
      continue;
    }

    let k = argIdx + 1;
    let validParens = true;
    for (let p = 0; p < extraParens; p++) {
      if (tokens[k]?.type !== 'punct' || tokens[k].value !== ')') {
        validParens = false;
        break;
      }
      k++;
    }
    if (!validParens) continue;

    // Expect `, import.meta.url )`
    if (tokens[k]?.type !== 'punct' || tokens[k].value !== ',') continue;
    if (
      tokens[k + 1]?.type === 'ident' &&
      tokens[k + 1].value === 'import' &&
      tokens[k + 2]?.type === 'punct' &&
      tokens[k + 2].value === '.' &&
      tokens[k + 3]?.type === 'ident' &&
      tokens[k + 3].value === 'meta' &&
      tokens[k + 4]?.type === 'punct' &&
      tokens[k + 4].value === '.' &&
      tokens[k + 5]?.type === 'ident' &&
      tokens[k + 5].value === 'url' &&
      tokens[k + 6]?.type === 'punct' &&
      tokens[k + 6].value === ')'
    ) {
      results.push({
        specifier,
        start: tok.start,
        end: tokens[k + 6].end,
        specStart: specTok.start,
        specEnd: specTok.end,
        line: tok.line,
        kind: 'meta-url',
      });
    }
  }
  return results;
}

/**
 * Extract all ESM import/export specifiers and require/`createRequire` specifiers from JS/TS/d.ts source.
 * @param {string} source
 */
function extractAllModuleSpecifiers(source) {
  const combined = [
    ...extractImportSpecifiers(source),
    ...extractRequireAndCreateRequireSpecifiers(source),
  ];
  const seen = new Set();
  const deduped = [];
  for (const item of combined) {
    const key = `${item.start}:${item.end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  return deduped;
}

/**
 * Rewrite all cross-package relative specifiers inside a single staged source file
 * to canonical bare `@nulweld/*` package specifiers.
 *
 * @param {string} source
 * @param {{
 *   sourceAbsFile: string,
 *   sourcePkg: ReturnType<typeof buildPackageCatalog>['packages'][number],
 *   catalog: ReturnType<typeof buildPackageCatalog>,
 * }} context
 */
export function rewritePackageSource(source, { sourceAbsFile, sourcePkg, catalog }) {
  const specs = extractAllModuleSpecifiers(source);
  const metaUrls = extractMetaUrlSpecifiers(source);
  const replacements = [];
  const rewrites = [];
  const errors = [];
  const sourceDir = path.dirname(sourceAbsFile);
  const relSource = toPosix(path.relative(sourcePkg.pkgDir, sourceAbsFile));

  for (const entry of specs) {
    if (entry.rewritable === false) continue;
    const rawSpec = entry.specifier;
    if (!rawSpec.startsWith('./') && !rawSpec.startsWith('../')) continue;

    const suffixIdx = rawSpec.search(/[?#]/);
    const cleanSpec = suffixIdx === -1 ? rawSpec : rawSpec.slice(0, suffixIdx);
    const suffix = suffixIdx === -1 ? '' : rawSpec.slice(suffixIdx);

    const absTarget = path.resolve(sourceDir, cleanSpec);
    if (isPathInside(sourcePkg.pkgDir, absTarget)) {
      continue;
    }

    const targetPkg = catalog.packages.find((pkg) => isPathInside(pkg.pkgDir, absTarget));
    if (!targetPkg) {
      continue;
    }

    let bareBase;
    try {
      bareBase = resolveBarePackageSpecifier(targetPkg, absTarget, { sourcePkg, verify: true });
    } catch (err) {
      errors.push(`${sourcePkg.name} (${sourcePkg.dirName}) at ${relSource}:${entry.line}: ${err.message}`);
      bareBase = resolveBarePackageSpecifier(targetPkg, absTarget);
    }
    const bareSpec = bareBase + suffix;
    if (bareSpec !== rawSpec) {
      replacements.push({
        start: entry.start,
        end: entry.end,
        replacement: `${entry.quote}${bareSpec}${entry.quote}`,
      });
      rewrites.push({
        from: rawSpec,
        to: bareSpec,
        line: entry.line,
        kind: entry.kind,
      });
    }
  }

  for (const entry of metaUrls) {
    const rawSpec = entry.specifier;
    if (!rawSpec.startsWith('./') && !rawSpec.startsWith('../')) continue;

    const suffixIdx = rawSpec.search(/[?#]/);
    const cleanSpec = suffixIdx === -1 ? rawSpec : rawSpec.slice(0, suffixIdx);
    const suffix = suffixIdx === -1 ? '' : rawSpec.slice(suffixIdx);

    const absTarget = path.resolve(sourceDir, cleanSpec);
    if (isPathInside(sourcePkg.pkgDir, absTarget)) {
      continue;
    }

    const targetPkg = catalog.packages.find((pkg) => isPathInside(pkg.pkgDir, absTarget));
    if (!targetPkg) {
      continue;
    }

    let bareBase;
    try {
      bareBase = resolveBarePackageSpecifier(targetPkg, absTarget, { sourcePkg, verify: true });
    } catch (err) {
      errors.push(`${sourcePkg.name} (${sourcePkg.dirName}) at ${relSource}:${entry.line}: ${err.message}`);
      bareBase = resolveBarePackageSpecifier(targetPkg, absTarget);
    }
    const bareSpec = bareBase + suffix;
    const replacement = `(() => { try { return new URL(import.meta.resolve(${JSON.stringify(bareSpec)})); } catch { return new URL("./__unresolved_peer__", import.meta.url); } })()`;
    replacements.push({
      start: entry.start,
      end: entry.end,
      replacement,
    });
    rewrites.push({
      from: rawSpec,
      to: bareSpec,
      line: entry.line,
      kind: 'meta-url',
    });
  }

  return {
    code: applyTextReplacements(source, replacements),
    rewrites,
    errors,
  };
}

/**
 * Recursively copy a file or directory from `srcPath` to `destPath`, keeping all sources
 * strictly within `pkgDir`, guarding against directory symlink cycles, and skipping dotfiles
 * and test/spec files.
 * @param {string} pkgDir
 * @param {string} srcPath
 * @param {string} destPath
 * @param {Array<{ src: string, dest: string }>} copied
 * @param {Set<string>} [visitedRealDirs]
 */
function copyEntrySafe(pkgDir, srcPath, destPath, copied, visitedRealDirs = new Set()) {
  const resolvedSrc = path.resolve(srcPath);
  if (!isPathInside(pkgDir, resolvedSrc)) {
    throw new Error(`Refusing to copy path escaping package directory: ${srcPath}`);
  }
  const realRoot = fs.realpathSync(pkgDir);
  const realSrc = fs.realpathSync(resolvedSrc);
  if (!isPathInside(realRoot, realSrc)) {
    throw new Error(`Refusing to follow symlink escaping package directory: ${srcPath}`);
  }

  const stat = fs.statSync(resolvedSrc);
  if (stat.isDirectory()) {
    const dirKey = process.platform === 'win32' ? realSrc.toLowerCase() : realSrc;
    if (visitedRealDirs.has(dirKey)) {
      return;
    }
    visitedRealDirs.add(dirKey);
    try {
      fs.mkdirSync(destPath, { recursive: true });
      const children = fs
        .readdirSync(resolvedSrc, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const child of children) {
        if (
          SKIP_COPY_NAMES.has(child.name) ||
          child.name.startsWith('.') ||
          PACK_EXCLUDED_TEST_RE.test(child.name)
        ) {
          continue;
        }
        copyEntrySafe(
          pkgDir,
          path.join(resolvedSrc, child.name),
          path.join(destPath, child.name),
          copied,
          visitedRealDirs,
        );
      }
    } finally {
      visitedRealDirs.delete(dirKey);
    }
    return;
  }

  if (stat.isFile()) {
    const base = path.basename(resolvedSrc);
    if (SKIP_COPY_NAMES.has(base) || base.startsWith('.') || PACK_EXCLUDED_TEST_RE.test(base)) {
      return;
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(resolvedSrc, destPath);
    copied.push({ src: resolvedSrc, dest: path.resolve(destPath) });
  }
}

/**
 * Recursively list all files under `dir`.
 * @param {string} dir
 * @param {string[]} out
 * @returns {string[]}
 */
function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Validate a staged package directory:
 * 1. Asserts ZERO escaping relative imports/requires in any staged `.js`/`.mjs`/`.cjs`/`.mts`/`.d.ts`/`.d.mts` file.
 * 2. Asserts every `main`, `types`, `style`, `bin`, and `exports` target exists inside the staged package.
 *
 * @param {{ dirName: string, name: string, pkg: any }} pkgEntry
 * @param {string} stagedPkgDir
 * @returns {string[]} Validation errors (empty when valid).
 */
export function validateStagedPackage(pkgEntry, stagedPkgDir) {
  const errors = [];
  const pkgLabel = `${pkgEntry.name} (${pkgEntry.dirName})`;
  const stagedFiles = walkFiles(stagedPkgDir);

  const existsStagedFile = (candidatePath) => {
    if (!isPathInside(stagedPkgDir, candidatePath)) return false;
    try {
      return fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile();
    } catch {
      return false;
    }
  };

  // 1. Assert zero escaping relative imports/requires AND verify every local intra-package specifier resolves on disk
  for (const stagedFile of stagedFiles) {
    if (!REWRITABLE_FILE_RE.test(stagedFile)) continue;
    const relFile = toPosix(path.relative(stagedPkgDir, stagedFile));
    const isDtsFile = /\.d\.m?ts$/i.test(stagedFile);
    const content = fs.readFileSync(stagedFile, 'utf8');
    const moduleSpecs = extractAllModuleSpecifiers(content);
    const metaSpecs = extractMetaUrlSpecifiers(content);

    for (const entry of moduleSpecs) {
      const spec = entry.specifier;
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
      const cleanSpec = spec.split(/[?#]/, 1)[0];
      const resolved = path.resolve(path.dirname(stagedFile), cleanSpec);
      if (!isPathInside(stagedPkgDir, resolved)) {
        errors.push(`${pkgLabel}: escaping relative specifier "${spec}" at ${relFile}:${entry.line}`);
        continue;
      }
      if (entry.rewritable === false) continue;

      let targetExists = existsStagedFile(resolved);
      if (!targetExists && isDtsFile) {
        // TypeScript ESM declarations commonly import `./foo.js` or `./foo.mjs` (or extensionless `./foo`)
        // where only `./foo.d.ts` / `./foo.d.mts` (or `./foo.js` / `./foo.mjs`) is shipped.
        const dtsCandidates = [];
        if (cleanSpec.endsWith('.js') || cleanSpec.endsWith('.mjs')) {
          const stem = resolved.slice(0, resolved.lastIndexOf('.'));
          dtsCandidates.push(`${stem}.d.ts`, `${stem}.d.mts`, `${stem}.js`, `${stem}.mjs`);
        } else if (!path.extname(cleanSpec)) {
          dtsCandidates.push(
            `${resolved}.d.ts`,
            `${resolved}.d.mts`,
            `${resolved}.js`,
            `${resolved}.mjs`,
            path.join(resolved, 'index.d.ts'),
            path.join(resolved, 'index.js'),
          );
        }
        targetExists = dtsCandidates.some(existsStagedFile);
      }

      if (!targetExists) {
        errors.push(
          `${pkgLabel}: missing local relative specifier "${spec}" (resolved to ${toPosix(path.relative(stagedPkgDir, resolved))}) at ${relFile}:${entry.line}`,
        );
      }
    }

    // Check `new URL(..., import.meta.url)` for boundary escapes only (do not fail on synthetic
    // `./__unresolved_peer__` fallback sentinel emitted by rewritePackageSource).
    for (const entry of metaSpecs) {
      const spec = entry.specifier;
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
      const cleanSpec = spec.split(/[?#]/, 1)[0];
      const resolved = path.resolve(path.dirname(stagedFile), cleanSpec);
      if (!isPathInside(stagedPkgDir, resolved)) {
        errors.push(
          `${pkgLabel}: escaping relative new URL(..., import.meta.url) "${spec}" at ${relFile}:${entry.line}`,
        );
      }
    }
  }

  // 2. Assert every manifest entrypoint target exists in the staged package
  const manifestPath = path.join(stagedPkgDir, 'package.json');
  if (!fs.existsSync(manifestPath)) {
    errors.push(`${pkgLabel}: missing staged package.json`);
    return errors;
  }
  const stagedPkg = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  const checkTarget = (fieldLabel, targetRel) => {
    if (typeof targetRel !== 'string' || !targetRel.trim()) {
      errors.push(`${pkgLabel}: invalid empty ${fieldLabel} target`);
      return;
    }
    const cleanRel = targetRel.trim();
    const starIdx = cleanRel.indexOf('*');
    if (starIdx !== -1) {
      const prefix = cleanRel.slice(0, starIdx);
      const suffix = cleanRel.slice(starIdx + 1);
      const prefixDir = path.resolve(stagedPkgDir, prefix.replace(/\/$/, '') || '.');
      if (!isPathInside(stagedPkgDir, prefixDir) || !fs.existsSync(prefixDir) || !fs.statSync(prefixDir).isDirectory()) {
        errors.push(`${pkgLabel}: ${fieldLabel} wildcard target "${cleanRel}" directory missing in staged output`);
        return;
      }
      const matching = walkFiles(prefixDir).filter((file) => {
        const rel = normalizeManifestRel(path.relative(stagedPkgDir, file));
        return rel.startsWith(normalizeManifestRel(prefix).replace(/\/$/, '')) && rel.endsWith(suffix);
      });
      if (matching.length === 0) {
        errors.push(`${pkgLabel}: ${fieldLabel} wildcard target "${cleanRel}" matched 0 files in staged output`);
      }
      return;
    }

    const absTarget = path.resolve(stagedPkgDir, cleanRel);
    if (!isPathInside(stagedPkgDir, absTarget)) {
      errors.push(`${pkgLabel}: ${fieldLabel} target "${cleanRel}" escapes staged package directory`);
      return;
    }
    if (!fs.existsSync(absTarget) || !fs.statSync(absTarget).isFile()) {
      errors.push(`${pkgLabel}: ${fieldLabel} target "${cleanRel}" does not exist in staged package`);
    }
  };

  if (typeof stagedPkg.main === 'string') checkTarget('main', stagedPkg.main);
  if (typeof stagedPkg.types === 'string') checkTarget('types', stagedPkg.types);
  if (typeof stagedPkg.style === 'string') checkTarget('style', stagedPkg.style);

  if (typeof stagedPkg.bin === 'string') {
    checkTarget('bin', stagedPkg.bin);
  } else if (stagedPkg.bin && typeof stagedPkg.bin === 'object') {
    for (const [binName, binTarget] of Object.entries(stagedPkg.bin)) {
      checkTarget(`bin["${binName}"]`, binTarget);
    }
  }

  if (typeof stagedPkg.exports === 'string') {
    checkTarget('exports["."]', stagedPkg.exports);
  } else if (stagedPkg.exports && typeof stagedPkg.exports === 'object' && !Array.isArray(stagedPkg.exports)) {
    for (const [subpath, targetNode] of Object.entries(stagedPkg.exports)) {
      const targets = [];
      collectExportTargetStrings(targetNode, targets);
      for (const target of targets) {
        checkTarget(`exports["${subpath}"]`, target);
      }
    }
  }

  return errors;
}

/**
 * Discover, stage, rewrite, and validate all `@nulweld/*` packages for npm publication.
 *
 * @param {{
 *   rootDir?: string,
 *   outDir?: string,
 *   includeWrappers?: boolean,
 *   silent?: boolean,
 * }} [options]
 */
export function packPackages({
  rootDir = DEFAULT_ROOT_DIR,
  outDir = null,
  includeWrappers = false,
  silent = false,
} = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedOut = path.resolve(outDir || path.join(resolvedRoot, '.nulweld', 'pack'));
  const wrappersDir = path.join(resolvedRoot, 'npm');
  const catalog = buildPackageCatalog(resolvedRoot);

  if (catalog.packages.length === 0) {
    throw new Error(`No @nulweld/* packages discovered under ${catalog.packagesDir}`);
  }

  // Guard against destructive `--out` targeting packages/, npm/ wrappers, repo root, cwd, or subdirs thereof
  const tryRealPath = (p, depth = 0) => {
    const resolved = path.resolve(p);
    if (depth > 16) return resolved;
    let probe = resolved;
    const tail = [];
    while (true) {
      let lst = null;
      try {
        lst = fs.lstatSync(probe);
      } catch {
        lst = null;
      }
      if (lst) {
        try {
          const realAncestor = fs.realpathSync(probe);
          return tail.length > 0 ? path.join(realAncestor, ...tail.reverse()) : realAncestor;
        } catch {
          if (lst.isSymbolicLink()) {
            try {
              const linkTarget = path.resolve(path.dirname(probe), fs.readlinkSync(probe));
              const resolvedLink = tryRealPath(linkTarget, depth + 1);
              return tail.length > 0 ? path.join(resolvedLink, ...tail.reverse()) : resolvedLink;
            } catch {}
          }
          return resolved;
        }
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        return resolved;
      }
      tail.push(path.basename(probe));
      probe = parent;
    }
  };
  const realOut = tryRealPath(resolvedOut);
  const realPackagesDir = tryRealPath(catalog.packagesDir);
  const realWrappersDir = tryRealPath(wrappersDir);

  assertSafeOutDir(resolvedOut, [catalog.packagesDir, wrappersDir, resolvedRoot, process.cwd()]);
  assertSafeOutDir(realOut, [realPackagesDir, realWrappersDir, tryRealPath(resolvedRoot), tryRealPath(process.cwd())]);
  if (isPathInside(catalog.packagesDir, resolvedOut) || isPathInside(realPackagesDir, realOut)) {
    throw new Error(
      `Refusing to use output directory "${resolvedOut}" inside packages directory "${catalog.packagesDir}".`,
    );
  }
  if (isPathInside(wrappersDir, resolvedOut) || isPathInside(realWrappersDir, realOut)) {
    throw new Error(
      `Refusing to use output directory "${resolvedOut}" inside wrappers directory "${wrappersDir}".`,
    );
  }

  // Pre-discover unscoped npm wrappers and reject any dirName collision before touching resolvedOut
  const discoveredWrappers = [];
  if (includeWrappers && fs.existsSync(wrappersDir) && fs.statSync(wrappersDir).isDirectory()) {
    const packageDirMap = new Map(catalog.packages.map((p) => [p.dirName.toLowerCase(), p]));
    const entries = fs
      .readdirSync(wrappersDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const pkgDir = path.join(wrappersDir, entry.name);
      const manifestPath = path.join(pkgDir, 'package.json');
      if (!fs.existsSync(manifestPath)) continue;
      const pkg = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (typeof pkg?.name !== 'string' || !pkg.name.trim()) continue;
      const collidingPkg = packageDirMap.get(entry.name.toLowerCase());
      if (collidingPkg) {
        throw new Error(
          `Wrapper directory "${entry.name}" under "${wrappersDir}" collides with package directory "${collidingPkg.dirName}" (${collidingPkg.name}).`,
        );
      }
      discoveredWrappers.push({
        dirName: entry.name,
        name: pkg.name,
        pkgDir,
        manifestPath,
        pkg,
        exactTargets: new Map(),
        wildcardTargets: [],
      });
    }
  }

  fs.mkdirSync(resolvedOut, { recursive: true });

  const results = [];
  const wrapperResults = [];
  const allErrors = [];
  let totalFiles = 0;
  let totalRewrites = 0;

  const stageSinglePackage = (pkgEntry, targetList, { rewriteCrossPkg = true } = {}) => {
    const stagedPkgDir = path.resolve(resolvedOut, pkgEntry.dirName);
    const srcPkgDir = path.resolve(pkgEntry.pkgDir);
    if (isPathInside(srcPkgDir, stagedPkgDir) || isPathInside(stagedPkgDir, srcPkgDir)) {
      throw new Error(
        `Refusing to stage "${pkgEntry.name}" into "${stagedPkgDir}" because it overlaps source directory "${srcPkgDir}".`,
      );
    }
    fs.rmSync(stagedPkgDir, { recursive: true, force: true });
    fs.mkdirSync(stagedPkgDir, { recursive: true });

    /** @type {Array<{ src: string, dest: string }>} */
    const copied = [];
    const seenDest = new Set();

    const copyAllowlisted = (relEntry) => {
      const cleaned = toPosix(String(relEntry || '').trim()).replace(/^\.\//, '').replace(/\/+$/, '');
      if (!cleaned) return;
      const srcPath = path.resolve(pkgEntry.pkgDir, cleaned);
      if (!fs.existsSync(srcPath)) {
        allErrors.push(
          `${pkgEntry.name} (${pkgEntry.dirName}): allowlisted entry "${relEntry}" does not exist`,
        );
        return;
      }
      const destPath = path.resolve(stagedPkgDir, cleaned);
      const beforeCount = copied.length;
      copyEntrySafe(pkgEntry.pkgDir, srcPath, destPath, copied);
      for (let idx = beforeCount; idx < copied.length; idx++) {
        seenDest.add(copied[idx].dest);
      }
    };

    // Always include package.json
    copyAllowlisted('package.json');

    // Always include README.md and LICENSE* if present (standard npm pack behavior)
    let hasPackageLicense = false;
    for (const autoFile of ['README.md', 'LICENSE', 'LICENSE.md']) {
      if (fs.existsSync(path.join(pkgEntry.pkgDir, autoFile))) {
        copyAllowlisted(autoFile);
        if (autoFile === 'LICENSE' || autoFile === 'LICENSE.md') {
          hasPackageLicense = true;
        }
      }
    }

    // Fall back to repository root LICENSE so every published npm tarball ships a license file
    if (!hasPackageLicense) {
      for (const rootLicenseName of ['LICENSE', 'LICENSE.md']) {
        const rootLicenseSrc = path.join(resolvedRoot, rootLicenseName);
        if (fs.existsSync(rootLicenseSrc) && fs.statSync(rootLicenseSrc).isFile()) {
          const destLicense = path.join(stagedPkgDir, rootLicenseName);
          fs.copyFileSync(rootLicenseSrc, destLicense);
          copied.push({ src: path.resolve(rootLicenseSrc), dest: path.resolve(destLicense) });
          seenDest.add(path.resolve(destLicense));
          break;
        }
      }
    }

    // Copy every entry from `package.json`'s `"files"` allowlist
    if (Array.isArray(pkgEntry.pkg.files)) {
      for (const fileEntry of pkgEntry.pkg.files) {
        copyAllowlisted(fileEntry);
      }
    }

    // Deduplicate copied files (e.g. README.md listed in both auto-include and "files")
    const uniqueCopied = [];
    const uniqueSet = new Set();
    for (const pair of copied) {
      if (uniqueSet.has(pair.dest)) continue;
      uniqueSet.add(pair.dest);
      uniqueCopied.push(pair);
    }

    // Rewrite cross-package relative specifiers inside staged JS/MJS/DTS files
    const pkgRewrites = [];
    if (rewriteCrossPkg) {
      for (const pair of uniqueCopied) {
        if (!REWRITABLE_FILE_RE.test(pair.dest)) continue;
        const original = fs.readFileSync(pair.dest, 'utf8');
        const { code, rewrites, errors: rewriteErrors } = rewritePackageSource(original, {
          sourceAbsFile: pair.src,
          sourcePkg: pkgEntry,
          catalog,
        });
        if (rewriteErrors && rewriteErrors.length > 0) {
          allErrors.push(...rewriteErrors);
        }
        if (rewrites.length > 0) {
          fs.writeFileSync(pair.dest, code, 'utf8');
          const relFile = toPosix(path.relative(stagedPkgDir, pair.dest));
          for (const rw of rewrites) {
            pkgRewrites.push({ file: relFile, ...rw });
          }
        }
      }
    }

    // Validate staged package
    const pkgErrors = validateStagedPackage(pkgEntry, stagedPkgDir);
    allErrors.push(...pkgErrors);

    totalFiles += uniqueCopied.length;
    totalRewrites += pkgRewrites.length;

    targetList.push({
      dirName: pkgEntry.dirName,
      name: pkgEntry.name,
      version: pkgEntry.pkg.version,
      outDir: stagedPkgDir,
      fileCount: uniqueCopied.length,
      rewriteCount: pkgRewrites.length,
      rewrites: pkgRewrites,
      errors: pkgErrors,
    });
  };

  for (const pkgEntry of catalog.packages) {
    stageSinglePackage(pkgEntry, results, { rewriteCrossPkg: true });
  }

  // Optionally stage unscoped npm wrapper packages under `<rootDir>/npm/*` (`nulweld`, `create-nulweld`)
  for (const wrapperEntry of discoveredWrappers) {
    stageSinglePackage(wrapperEntry, wrapperResults, { rewriteCrossPkg: false });
  }

  if (allErrors.length > 0) {
    throw new Error(
      `Package staging validation failed with ${allErrors.length} error(s):\n  - ${allErrors.join('\n  - ')}`,
    );
  }

  if (!silent) {
    const allStaged = [...results, ...wrapperResults];
    console.log(`\nStaged ${allStaged.length} publishable package(s) into ${resolvedOut}:\n`);
    for (const r of allStaged) {
      console.log(
        `  OK  ${r.name.padEnd(20)} (${r.dirName.padEnd(14)})  ${String(r.fileCount).padStart(3)} files  ${String(r.rewriteCount).padStart(3)} rewritten imports`,
      );
    }
    console.log(`\nTotal: ${allStaged.length} packages, ${totalFiles} files, ${totalRewrites} rewritten imports (0 escaping relative imports).\n`);
  }

  return {
    ok: true,
    rootDir: resolvedRoot,
    outDir: resolvedOut,
    packages: results,
    wrappers: wrapperResults,
    totalFiles,
    totalRewrites,
  };
}

function parseCliArgs(argv) {
  const opts = { rootDir: DEFAULT_ROOT_DIR, outDir: null, includeWrappers: false, silent: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--silent' || arg === '-s') {
      opts.silent = true;
    } else if (arg === '--include-wrappers') {
      opts.includeWrappers = true;
    } else if (arg === '--out' && argv[i + 1]) {
      opts.outDir = path.resolve(process.cwd(), argv[++i]);
    } else if (arg.startsWith('--out=')) {
      opts.outDir = path.resolve(process.cwd(), arg.slice('--out='.length));
    } else if (arg === '--root' && argv[i + 1]) {
      opts.rootDir = path.resolve(process.cwd(), argv[++i]);
    } else if (arg.startsWith('--root=')) {
      opts.rootDir = path.resolve(process.cwd(), arg.slice('--root='.length));
    }
  }
  return opts;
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
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node scripts/pack-packages.mjs [--out <dir>] [--root <dir>] [--include-wrappers] [--silent]');
    process.exit(0);
  }
  try {
    packPackages(opts);
  } catch (err) {
    console.error(`\nError: ${err?.message || err}\n`);
    process.exit(1);
  }
}
