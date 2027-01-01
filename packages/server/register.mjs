// @ts-check
/**
 * Transparent synchronous Node.js ESM loader hook (`module.registerHooks`) for:
 * 1. Compiling TypeScript classes using `@nulweld/server` & `@nulweld/orm` decorators
 *    and constructor parameter properties (`.ts` / `.mts`).
 * 2. Server-side rendering `.tsx` / `.jsx` components directly in Node via `@nulweld/cli`'s
 *    zero-dependency TSX compiler (lowering JSX + browser decorators against `@nulweld/web`).
 * 3. Stubbing `.css` / `.scss` style imports during Node SSR and resolving workspace
 *    `@nulweld/*` bare specifiers without requiring `node_modules`.
 *
 * CLI usage:
 *   node --import @nulweld/server/register server.ts
 *   node --import ./packages/server/register.mjs server.ts
 *
 * Programmatic usage:
 *   import { registerDecoratorHooks, registerSsrHooks, unregisterDecoratorHooks } from '@nulweld/server/register';
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  hasCodeDecorator,
  hasParameterProperties,
  needsDecoratorTransform,
  transformDecorators,
  transformDecoratorsDetailed,
  compileDecorators,
} from './decorator-compiler.mjs';

const DEFAULT_EXTENSIONS = ['.ts', '.mts'];
const TSX_EXTENSIONS = ['.tsx', '.jsx'];
const STYLE_EXTENSIONS = ['.css', '.scss'];
const DEFAULT_RUNTIME_IMPORT = new URL('./decorators.js', import.meta.url).href;
const MONOREPO_WEB_RUNTIME_URL = new URL('../core/index.js', import.meta.url);
let DEFAULT_WEB_RUNTIME_IMPORT;
if (fs.existsSync(fileURLToPath(MONOREPO_WEB_RUNTIME_URL))) {
  DEFAULT_WEB_RUNTIME_IMPORT = MONOREPO_WEB_RUNTIME_URL.href;
} else {
  try {
    DEFAULT_WEB_RUNTIME_IMPORT = import.meta.resolve('@nulweld/web');
  } catch {
    DEFAULT_WEB_RUNTIME_IMPORT = '@nulweld/web';
  }
}
const PACKAGES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requireFromHere = createRequire(import.meta.url);

/** @type {{ deregister: () => void, isActive: () => boolean } | null} */
let activeHook = null;

/** @type {{ compileTsx: Function, compileTs: Function, preloadDecoratorCompiler?: Function } | null} */
let cachedTsxCompiler = null;

// Preload `tsx-compiler.mjs` once during `--import @nulweld/server/register` startup so
// synchronous `load()` hooks never race with user graphs that also statically import `tsx-compiler.mjs`.
for (const specifier of ['../cli/tsx-compiler.mjs', '@nulweld/cli/tsx-compiler', '@nulweld/cli/tsx-compiler.mjs']) {
  try {
    cachedTsxCompiler = await import(specifier);
    if (typeof cachedTsxCompiler?.preloadDecoratorCompiler === 'function') {
      await cachedTsxCompiler
        .preloadDecoratorCompiler({
          compilerPath: new URL('./decorator-compiler.mjs', import.meta.url).href,
          required: false,
        })
        .catch(() => {});
    }
    break;
  } catch {
    cachedTsxCompiler = null;
  }
}

/** @type {{ exact: Map<string, string>, prefixes: Array<{ prefix: string, dir: string }> } | null} */
let cachedWorkspaceMap = null;

/** @type {Map<string, { exact: Map<string, string>, prefixes: Array<{ prefix: string, dir: string }>, fingerprint: string, libsDir: string | null }>} */
const workspaceLibMapCache = new Map();

/**
 * Checks whether `targetPath` is inside `rootPath` (case-insensitive on Windows).
 * @param {string} rootPath
 * @param {string} targetPath
 * @returns {boolean}
 */
function isPathInside(rootPath, targetPath) {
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

/**
 * Validates that `candidateDiskPath` stays strictly inside `rootDir`, resolving symlinks via `realpathSync`.
 * @param {string} rootDir
 * @param {string} candidateDiskPath
 * @returns {string | null}
 */
function validateSafeDiskPath(rootDir, candidateDiskPath) {
  const rootResolved = path.resolve(rootDir);
  const resolved = path.resolve(candidateDiskPath);
  if (!isPathInside(rootResolved, resolved)) return null;

  if (fs.existsSync(rootResolved)) {
    let realRoot;
    try {
      realRoot = fs.realpathSync(rootResolved);
    } catch {
      return null;
    }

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
          if (!isPathInside(realRoot, realProbe)) return null;
        } catch {
          return null;
        }
        break;
      }
      const parent = path.dirname(probe);
      if (parent === probe) return null;
      probe = parent;
    }
  }

  return resolved;
}

/**
 * Lazily load the zero-dep TSX compiler from sibling `../cli/tsx-compiler.mjs`
 * (or `@nulweld/cli/tsx-compiler.mjs` when installed in `node_modules`).
 */
function loadTsxCompiler() {
  if (cachedTsxCompiler) return cachedTsxCompiler;
  /** @type {any} */
  let lastErr = null;
  for (const specifier of ['../cli/tsx-compiler.mjs', '@nulweld/cli/tsx-compiler', '@nulweld/cli/tsx-compiler.mjs']) {
    try {
      cachedTsxCompiler = requireFromHere(specifier);
      return cachedTsxCompiler;
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `Failed to load Nulweld TSX compiler for Node SSR: ${lastErr?.message || lastErr}`,
  );
}

/**
 * Discover sibling `@nulweld/*` packages under `packages/` so Node SSR can import
 * `@nulweld/web`, `@nulweld/components`, `@nulweld/router`, `@nulweld/schema`, etc. with zero `node_modules`.
 */
function getWorkspacePackageMap() {
  if (cachedWorkspaceMap) return cachedWorkspaceMap;
  /** @type {Map<string, string>} */
  const exact = new Map();
  /** @type {Array<{ prefix: string, dir: string }>} */
  const prefixes = [];

  if (fs.existsSync(PACKAGES_DIR) && fs.statSync(PACKAGES_DIR).isDirectory()) {
    for (const entry of fs.readdirSync(PACKAGES_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgDir = path.join(PACKAGES_DIR, entry.name);
      const pkgPath = path.join(pkgDir, 'package.json');
      if (!fs.existsSync(pkgPath)) continue;
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const name = pkg?.name;
        if (typeof name !== 'string' || !name.startsWith('@nulweld/')) continue;
        const exportsField = pkg.exports;
        if (exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
          for (const [subKey, targetVal] of Object.entries(exportsField)) {
            const rawTarget =
              typeof targetVal === 'string'
                ? targetVal
                : (targetVal && typeof targetVal === 'object' ? (targetVal.default || targetVal.import) : null);
            if (typeof rawTarget !== 'string') continue;
            if (subKey === '.') {
              exact.set(name, path.resolve(pkgDir, rawTarget));
            } else if (subKey.startsWith('./')) {
              const cleanSub = subKey.slice(2);
              if (cleanSub.endsWith('/*') && rawTarget.endsWith('/*')) {
                prefixes.push({
                  prefix: `${name}/${cleanSub.slice(0, -1)}`,
                  dir: path.resolve(pkgDir, rawTarget.slice(0, -1)),
                });
              } else if (cleanSub === '*' && (rawTarget === './*' || rawTarget === '*')) {
                prefixes.push({
                  prefix: `${name}/`,
                  dir: path.resolve(pkgDir),
                });
              } else {
                exact.set(`${name}/${cleanSub}`, path.resolve(pkgDir, rawTarget));
              }
            }
          }
        } else if (typeof pkg.main === 'string') {
          exact.set(name, path.resolve(pkgDir, pkg.main));
        }
      } catch {
        // Ignore malformed package manifests
      }
    }
  }

  prefixes.sort((a, b) => b.prefix.length - a.prefix.length);
  cachedWorkspaceMap = { exact, prefixes };
  return cachedWorkspaceMap;
}

/**
 * Resolve a bare `@nulweld/*` specifier to a sibling workspace file path if present.
 * @param {string} specifier
 * @returns {string | null}
 */
export function resolveWorkspaceNulweldSpecifier(specifier) {
  if (typeof specifier !== 'string' || !specifier.startsWith('@nulweld/')) return null;
  const { exact, prefixes } = getWorkspacePackageMap();
  const hit = exact.get(specifier);
  if (hit && fs.existsSync(hit)) return hit;
  for (let i = 0; i < prefixes.length; i++) {
    const entry = prefixes[i];
    if (specifier.startsWith(entry.prefix)) {
      const rest = specifier.slice(entry.prefix.length);
      if (rest.includes('..') || rest.includes('\\') || rest.includes('\0')) return null;
      const candidate = validateSafeDiskPath(entry.dir, path.resolve(entry.dir, rest));
      if (candidate && fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Find the nearest ancestor containing `nulweld.json`.
 * @param {string} startDir
 * @returns {string | null}
 */
function findNearestNulweldRoot(startDir) {
  let cur = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(cur, 'nulweld.json'))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/**
 * Computes a cheap mtime fingerprint for `nulweld.json`, `libsDir`, and nested lib manifests
 * (up to depth 3) so creating `libs/`, adding nested libs, or editing `project.json` invalidates cache.
 * @param {string} rootDir
 * @param {string | null} libsDir
 * @returns {string}
 */
function computeWorkspaceLibsFingerprint(rootDir, libsDir) {
  /** @type {string[]} */
  const parts = [];
  try {
    parts.push(`cfg:${fs.statSync(path.join(rootDir, 'nulweld.json')).mtimeMs}`);
  } catch {
    parts.push('cfg:0');
  }
  if (!libsDir) {
    parts.push('libs:unsafe');
    return parts.join('|');
  }
  try {
    const libsStat = fs.statSync(libsDir);
    if (!libsStat.isDirectory()) {
      parts.push('libs:notdir');
      return parts.join('|');
    }
    parts.push(`libs:${libsStat.mtimeMs}`);
  } catch {
    parts.push('libs:0');
    return parts.join('|');
  }

  /**
   * @param {string} dir
   * @param {number} depth
   */
  const collect = (dir, depth) => {
    if (depth > 3) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.nulweld') {
        continue;
      }
      const child = validateSafeDiskPath(libsDir, path.join(dir, entry.name));
      if (!child) continue;
      const rel = path.relative(libsDir, child);
      const projPath = path.join(child, 'project.json');
      try {
        const projStat = fs.statSync(projPath);
        if (projStat.isFile()) {
          parts.push(`p:${rel}:${projStat.mtimeMs}`);
          continue;
        }
      } catch {}
      try {
        parts.push(`d:${rel}:${fs.statSync(child).mtimeMs}`);
      } catch {}
      collect(child, depth + 1);
    }
  };

  collect(libsDir, 1);
  return parts.join('|');
}

/**
 * Discover workspace `libs/*` `importPath` mappings declared in `project.json` files
 * under a workspace root so Node 24 can import `@workspace/erp-shared` (or `@my-org/shared`)
 * natively with zero `node_modules`.
 * @param {string} rootDir
 */
function loadWorkspaceLibMap(rootDir) {
  /** @type {Map<string, string>} */
  const exact = new Map();
  /** @type {Array<{ prefix: string, dir: string }>} */
  const prefixes = [];

  let libsDirName = 'libs';
  let scope = 'workspace';
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(rootDir, 'nulweld.json'), 'utf8'));
    if (typeof cfg?.workspace?.layout?.libsDir === 'string' && cfg.workspace.layout.libsDir.trim()) {
      libsDirName = cfg.workspace.layout.libsDir.trim();
    }
    const rawScope = cfg?.workspace?.scope || cfg?.name || 'workspace';
    scope = String(rawScope).trim().toLowerCase().replace(/^@/, '').replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'workspace';
  } catch {}

  const libsDir = validateSafeDiskPath(rootDir, path.resolve(rootDir, libsDirName));
  const fingerprint = computeWorkspaceLibsFingerprint(rootDir, libsDir);
  if (!libsDir || !fs.existsSync(libsDir) || !fs.statSync(libsDir).isDirectory()) {
    return { exact, prefixes, fingerprint, libsDir };
  }

  /**
   * @param {string} dir
   * @param {number} depth
   */
  const scan = (dir, depth) => {
    if (depth > 3) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.nulweld') {
        continue;
      }
      const child = validateSafeDiskPath(libsDir, path.join(dir, entry.name));
      if (!child) continue;
      const projPath = path.join(child, 'project.json');
      if (fs.existsSync(projPath) && fs.statSync(projPath).isFile()) {
        try {
          const proj = JSON.parse(fs.readFileSync(projPath, 'utf8'));
          const projName = typeof proj?.name === 'string' && proj.name.trim() ? proj.name.trim() : entry.name;
          const importPath =
            typeof proj?.importPath === 'string' && proj.importPath.trim()
              ? proj.importPath.trim()
              : `@${scope}/${projName}`;
          let entryFile = null;
          if (typeof proj?.entry === 'string' && proj.entry.trim()) {
            const cand = validateSafeDiskPath(child, path.resolve(rootDir, proj.entry.trim()));
            if (cand && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
              entryFile = cand;
            }
          }
          if (!entryFile) {
            for (const rel of [
              'index.tsx', 'index.ts', 'index.js', 'index.mjs',
              'src/index.tsx', 'src/index.ts', 'src/index.js', 'src/index.mjs',
            ]) {
              const cand = validateSafeDiskPath(child, path.join(child, ...rel.split('/')));
              if (cand && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
                entryFile = cand;
                break;
              }
            }
          }
          const cleanImportPath = importPath.replace(/\/+$/, '');
          if (cleanImportPath) {
            prefixes.push({ prefix: `${cleanImportPath}/`, dir: child });
            if (entryFile) {
              exact.set(cleanImportPath, entryFile);
            }
          }
        } catch {}
        continue;
      }
      scan(child, depth + 1);
    }
  };

  scan(libsDir, 1);
  prefixes.sort((a, b) => b.prefix.length - a.prefix.length);
  return { exact, prefixes, fingerprint, libsDir };
}

/**
 * Resolve a bare workspace library specifier (e.g. `@workspace/erp-shared`) to a disk path.
 * @param {string} specifier
 * @param {string | undefined} parentURL
 * @returns {string | null}
 */
export function resolveWorkspaceLibSpecifier(specifier, parentURL) {
  if (typeof specifier !== 'string' || !specifier) {
    return null;
  }
  const suffixIdx = specifier.search(/[?#]/);
  const cleanSpecifier = suffixIdx === -1 ? specifier : specifier.slice(0, suffixIdx);
  if (
    !cleanSpecifier ||
    cleanSpecifier.startsWith('.') ||
    cleanSpecifier.startsWith('/') ||
    cleanSpecifier.startsWith('node:')
  ) {
    return null;
  }
  const startDir =
    parentURL && parentURL.startsWith('file:')
      ? path.dirname(fileURLToPath(parentURL))
      : process.cwd();
  const rootDir = findNearestNulweldRoot(startDir);
  if (!rootDir) return null;

  const probeExts = ['.tsx', '.ts', '.js', '.mjs', '.jsx'];

  /**
   * @param {{ exact: Map<string, string>, prefixes: Array<{ prefix: string, dir: string }> }} map
   */
  const lookup = (map) => {
    const direct = map.exact.get(cleanSpecifier);
    if (direct && fs.existsSync(direct)) {
      const safeDirect = validateSafeDiskPath(rootDir, direct);
      if (safeDirect) return safeDirect;
    }
    for (let i = 0; i < map.prefixes.length; i++) {
      const entry = map.prefixes[i];
      if (!cleanSpecifier.startsWith(entry.prefix)) continue;
      const rest = cleanSpecifier.slice(entry.prefix.length);
      if (!rest || rest.startsWith('/') || rest.includes('..') || rest.includes('\\') || rest.includes('\0')) {
        return null;
      }
      const wantsDir = rest.endsWith('/');
      const base = validateSafeDiskPath(entry.dir, path.resolve(entry.dir, rest));
      if (!base) return null;
      if (!wantsDir) {
        if (fs.existsSync(base) && fs.statSync(base).isFile()) return base;
        for (const ext of probeExts) {
          const cand = validateSafeDiskPath(entry.dir, base + ext);
          if (cand && fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
        }
      }
      if (fs.existsSync(base) && fs.statSync(base).isDirectory()) {
        for (const ext of probeExts) {
          const idx = validateSafeDiskPath(entry.dir, path.join(base, 'index' + ext));
          if (idx && fs.existsSync(idx) && fs.statSync(idx).isFile()) return idx;
        }
      }
    }
    return null;
  };

  let map = workspaceLibMapCache.get(rootDir);
  if (map) {
    const currentFp = computeWorkspaceLibsFingerprint(rootDir, map.libsDir);
    if (currentFp === map.fingerprint) {
      return lookup(map);
    }
  }
  map = loadWorkspaceLibMap(rootDir);
  workspaceLibMapCache.set(rootDir, map);
  return lookup(map);
}

/**
 * Determine whether a file path matches any of the configured extensions
 * (always excluding `.d.ts` and `.d.mts` declaration files).
 * @param {string} pathname
 * @param {string[]} extensions
 * @returns {boolean}
 */
function matchesExtension(pathname, extensions) {
  const lower = pathname.toLowerCase();
  if (lower.endsWith('.d.ts') || lower.endsWith('.d.mts')) return false;
  for (let i = 0; i < extensions.length; i++) {
    if (lower.endsWith(extensions[i])) return true;
  }
  return false;
}

const WEB_RUNTIME_SPECIFIER_RE = /^(?:@nulweld\/web|\.\.?\/[^'"]*core\/index\.js)$/;
const NON_WEB_RUNTIME_SPECIFIER_RE =
  /^(?:@nulweld\/(?:server(?:\/decorators)?|orm|schema)|\.\.?\/[^'"]*(?:server\/(?:index|decorators)|orm\/index|schema\/index)\.js)$/;

/** Keywords after which a JS RegExp literal `/` may begin an expression operand. */
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'yield', 'await', 'throw', 'case', 'default', 'else', 'do',
  'in', 'of', 'instanceof', 'typeof', 'void', 'delete', 'new', 'extends',
]);

/** Control-flow keywords whose `(...)` header can precede a RegExp literal directly. */
const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

/**
 * Recognize all four ECMAScript LineTerminator code units: `\n`, `\r`, `\u2028`, `\u2029`.
 * @param {number} code
 * @returns {boolean}
 */
function isJsLineTerminator(code) {
  return code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
}

/**
 * Recognize JS whitespace and all four ECMAScript LineTerminators.
 * @param {number} code
 * @returns {boolean}
 */
function isJsWhitespace(code) {
  return (
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 13 ||
    code === 11 ||
    code === 12 ||
    code === 0xfeff ||
    code === 0x2028 ||
    code === 0x2029
  );
}

/**
 * Skip a JS single- or double-quoted string literal starting at `startIdx`,
 * stopping at the closing quote, unescaped `\n`/`\r`, or EOF.
 * @param {string} source
 * @param {number} startIdx
 * @returns {number}
 */
function skipQuotedString(source, startIdx) {
  const len = source.length;
  const quote = source[startIdx];
  let j = startIdx + 1;
  while (j < len) {
    const ch = source[j];
    if (ch === '\\') {
      if (j + 2 < len && source[j + 1] === '\r' && source[j + 2] === '\n') {
        j += 3;
      } else {
        j += 2;
      }
      continue;
    }
    if (ch === quote) return j + 1;
    if (ch === '\n' || ch === '\r') return j + 1;
    j++;
  }
  return len;
}

/**
 * Skip a JS RegExp literal starting at `/` at `startIdx`, handling `\` escapes and `[...]`
 * character classes, and stopping cleanly on any ECMAScript LineTerminator or EOF.
 * @param {string} source
 * @param {number} startIdx
 * @returns {number}
 */
function skipRegexLiteral(source, startIdx) {
  const len = source.length;
  let j = startIdx + 1;
  let inClass = false;
  while (j < len) {
    const code = source.charCodeAt(j);
    if (code === 92 /* '\\' */) {
      if (j + 1 < len && isJsLineTerminator(source.charCodeAt(j + 1))) {
        return j + 1;
      }
      j += 2;
      continue;
    }
    if (isJsLineTerminator(code)) {
      return j;
    }
    if (code === 91 /* '[' */) {
      inClass = true;
    } else if (code === 93 /* ']' */) {
      inClass = false;
    } else if (code === 47 /* '/' */ && !inClass) {
      j++;
      while (j < len && /[A-Za-z0-9_$]/.test(source[j])) j++;
      return j;
    }
    j++;
  }
  return len;
}

/**
 * Skip a JS numeric literal starting at `startIdx` (digit or `.` followed by digit).
 * @param {string} source
 * @param {number} startIdx
 * @returns {number}
 */
function skipNumericLiteral(source, startIdx) {
  const len = source.length;
  let j = startIdx + 1;
  while (j < len) {
    const ch = source[j];
    if ((ch === 'e' || ch === 'E') && j + 1 < len && (source[j + 1] === '+' || source[j + 1] === '-')) {
      j += 2;
      continue;
    }
    if (/[0-9A-Za-z_.]/.test(ch)) {
      j++;
      continue;
    }
    break;
  }
  return j;
}

/**
 * Skip a `${...}` template expression starting right after `${`, skipping quoted strings,
 * nested template literals, comments, and regex literals before counting `{`/`}`.
 * @param {string} source
 * @param {number} startIdx
 * @returns {number}
 */
function skipTemplateExpression(source, startIdx) {
  const len = source.length;
  let i = startIdx;
  let braceDepth = 1;
  let regexAllowed = true;
  let lastPunct = '';
  let lastKeyword = '';
  /** @type {boolean[]} */
  const parenStack = [];

  while (i < len && braceDepth > 0) {
    const code = source.charCodeAt(i);
    if (isJsWhitespace(code)) {
      i++;
      continue;
    }
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && !isJsLineTerminator(source.charCodeAt(i))) i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i = Math.min(i + 2, len);
      continue;
    }
    if (ch === '/' && regexAllowed) {
      i = skipRegexLiteral(source, i);
      lastPunct = '/';
      lastKeyword = '';
      regexAllowed = false;
      continue;
    }
    if (ch === "'" || ch === '"') {
      i = skipQuotedString(source, i);
      lastPunct = ch;
      lastKeyword = '';
      regexAllowed = false;
      continue;
    }
    if (ch === '`') {
      i = skipTemplateLiteral(source, i);
      lastPunct = '`';
      lastKeyword = '';
      regexAllowed = false;
      continue;
    }
    if ((code >= 48 && code <= 57) || (ch === '.' && i + 1 < len && source.charCodeAt(i + 1) >= 48 && source.charCodeAt(i + 1) <= 57)) {
      i = skipNumericLiteral(source, i);
      lastPunct = '';
      lastKeyword = '';
      regexAllowed = false;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(source[j])) j++;
      const word = source.slice(i, j);
      const precededByDot = lastPunct === '.';
      lastPunct = '';
      lastKeyword = precededByDot ? '' : word;
      regexAllowed = !precededByDot && REGEX_PRECEDING_KEYWORDS.has(word);
      i = j;
      continue;
    }
    if (ch === '{') {
      braceDepth++;
      lastPunct = '{';
      lastKeyword = '';
      regexAllowed = true;
      i++;
      continue;
    }
    if (ch === '}') {
      braceDepth--;
      i++;
      if (braceDepth === 0) return i;
      lastPunct = '}';
      lastKeyword = '';
      regexAllowed = true;
      continue;
    }
    if (ch === '(') {
      parenStack.push(CONTROL_PAREN_KEYWORDS.has(lastKeyword));
      lastPunct = '(';
      lastKeyword = '';
      regexAllowed = true;
      i++;
      continue;
    }
    if (ch === ')') {
      const wasControl = parenStack.length > 0 ? /** @type {boolean} */ (parenStack.pop()) : false;
      lastPunct = ')';
      lastKeyword = '';
      regexAllowed = wasControl;
      i++;
      continue;
    }
    if (ch === ']') {
      lastPunct = ']';
      lastKeyword = '';
      regexAllowed = false;
      i++;
      continue;
    }
    if ((ch === '+' && source[i + 1] === '+') || (ch === '-' && source[i + 1] === '-')) {
      lastPunct = ch + ch;
      lastKeyword = '';
      regexAllowed = false;
      i += 2;
      continue;
    }
    if (ch === '?' && source[i + 1] === '.' && !(i + 2 < len && source.charCodeAt(i + 2) >= 48 && source.charCodeAt(i + 2) <= 57)) {
      lastPunct = '.';
      lastKeyword = '';
      regexAllowed = false;
      i += 2;
      continue;
    }
    if (ch === '.' && source[i + 1] === '.' && source[i + 2] === '.') {
      lastPunct = '...';
      lastKeyword = '';
      regexAllowed = true;
      i += 3;
      continue;
    }
    if (ch === '.') {
      lastPunct = '.';
      lastKeyword = '';
      regexAllowed = false;
      i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '=') {
      lastPunct = '/=';
      lastKeyword = '';
      regexAllowed = true;
      i += 2;
      continue;
    }
    lastPunct = ch;
    lastKeyword = '';
    regexAllowed = true;
    i++;
  }
  return i;
}

/**
 * Skip a JS template literal starting at `` ` `` at `startIdx`, recursively handling nested
 * `${...}` expressions containing strings, nested templates, comments, and regex literals.
 * @param {string} source
 * @param {number} startIdx
 * @returns {number}
 */
function skipTemplateLiteral(source, startIdx) {
  const len = source.length;
  let i = startIdx + 1;
  while (i < len) {
    const ch = source[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') {
      return i + 1;
    }
    if (ch === '$' && source[i + 1] === '{') {
      i = skipTemplateExpression(source, i + 2);
      continue;
    }
    i++;
  }
  return len;
}

/**
 * Read the next lexical token starting at or after `idx`, skipping whitespace and comments.
 * @param {string} source
 * @param {number} idx
 * @returns {{ kind: 'ident' | 'string' | 'punct', val: string, end: number } | null}
 */
function readNextModuleToken(source, idx) {
  const len = source.length;
  let i = idx;
  while (i < len) {
    const code = source.charCodeAt(i);
    if (isJsWhitespace(code)) {
      i++;
      continue;
    }
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && !isJsLineTerminator(source.charCodeAt(i))) i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i = Math.min(i + 2, len);
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      let val = '';
      while (j < len && source[j] !== quote && source[j] !== '\n' && source[j] !== '\r') {
        if (source[j] === '\\' && j + 1 < len) {
          if (source[j + 1] === '\r' && j + 2 < len && source[j + 2] === '\n') {
            j += 3;
            continue;
          }
          if (source[j + 1] === '\n' || source[j + 1] === '\r') {
            j += 2;
            continue;
          }
          val += source[j + 1];
          j += 2;
          continue;
        }
        val += source[j];
        j++;
      }
      if (j >= len || source[j] !== quote) return null;
      return { kind: 'string', val, end: j + 1 };
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(source[j])) j++;
      return { kind: 'ident', val: source.slice(i, j), end: j };
    }
    return { kind: 'punct', val: ch, end: i + 1 };
  }
  return null;
}

/**
 * Parse the inside of a `{ ... }` import/export specifier block starting right after `{`.
 * Returns `{ endIdx, hasRuntimeSpecifier }` or `null` if malformed.
 * @param {string} source
 * @param {number} afterOpenBrace
 * @returns {{ endIdx: number, hasRuntimeSpecifier: boolean } | null}
 */
function parseNamedSpecifierBlock(source, afterOpenBrace) {
  let pos = afterOpenBrace;
  let hasRuntimeSpecifier = false;
  /** @type {Array<{ kind: 'ident' | 'string' | 'punct', val: string, end: number }>} */
  let itemTokens = [];

  const flushItem = () => {
    if (itemTokens.length === 0) return;
    // In TypeScript named import/export lists:
    // - 1 token (`Foo`, `type`) -> runtime value
    // - 2 tokens (`type Foo`) -> inline type-only specifier
    // - 3 tokens (`Foo as Bar`, `type as T`, `"x" as Bar`) -> runtime value
    // - 4 tokens (`type Foo as Bar`, `type "x" as Bar`) -> inline type-only specifier
    const isInlineType =
      (itemTokens.length === 2 && itemTokens[0].kind === 'ident' && itemTokens[0].val === 'type') ||
      (itemTokens.length === 4 &&
        itemTokens[0].kind === 'ident' &&
        itemTokens[0].val === 'type' &&
        itemTokens[2].kind === 'ident' &&
        itemTokens[2].val === 'as');
    if (!isInlineType) {
      hasRuntimeSpecifier = true;
    }
    itemTokens = [];
  };

  while (pos < source.length) {
    const tok = readNextModuleToken(source, pos);
    if (!tok) return null;
    pos = tok.end;
    if (tok.kind === 'punct' && tok.val === '}') {
      flushItem();
      return { endIdx: pos, hasRuntimeSpecifier };
    }
    if (tok.kind === 'punct' && tok.val === ',') {
      flushItem();
      continue;
    }
    if (tok.kind === 'punct') {
      return null;
    }
    itemTokens.push(tok);
  }
  return null;
}

/**
 * Parse a static ES/TS `import ... from '...'` or `export ... from '...'` statement starting
 * right after the `import` / `export` keyword, distinguishing runtime imports from type-only
 * `import type` / `export type` / `import { type ... }` declarations.
 * @param {string} source
 * @param {number} afterKeywordIdx
 * @param {'import' | 'export'} keyword
 * @returns {{ endIdx: number, specifier: string | null, isTypeOnly: boolean } | null}
 */
function tryParseImportOrExportFrom(source, afterKeywordIdx, keyword) {
  let tok = readNextModuleToken(source, afterKeywordIdx);
  if (!tok) return null;

  if (keyword === 'export') {
    let isTypeOnly = false;
    if (tok.kind === 'ident' && tok.val === 'type') {
      isTypeOnly = true;
      tok = readNextModuleToken(source, tok.end);
      if (!tok) return null;
      if (!(tok.kind === 'punct' && (tok.val === '{' || tok.val === '*'))) {
        return null;
      }
    }

    if (tok.kind === 'punct' && tok.val === '*') {
      let next = readNextModuleToken(source, tok.end);
      if (!next) return null;
      if (next.kind === 'ident' && next.val === 'as') {
        const alias = readNextModuleToken(source, next.end);
        if (!alias || (alias.kind !== 'ident' && alias.kind !== 'string')) return null;
        next = readNextModuleToken(source, alias.end);
        if (!next) return null;
      }
      if (next.kind === 'ident' && next.val === 'from') {
        const spec = readNextModuleToken(source, next.end);
        if (spec && spec.kind === 'string') {
          return { endIdx: spec.end, specifier: spec.val, isTypeOnly };
        }
      }
      return null;
    }

    if (tok.kind === 'punct' && tok.val === '{') {
      const block = parseNamedSpecifierBlock(source, tok.end);
      if (!block) return null;
      const fromTok = readNextModuleToken(source, block.endIdx);
      if (fromTok && fromTok.kind === 'ident' && fromTok.val === 'from') {
        const spec = readNextModuleToken(source, fromTok.end);
        if (spec && spec.kind === 'string') {
          return {
            endIdx: spec.end,
            specifier: spec.val,
            isTypeOnly: isTypeOnly || !block.hasRuntimeSpecifier,
          };
        }
      }
      return null;
    }

    return null;
  }

  // keyword === 'import'
  if (tok.kind === 'string') {
    return { endIdx: tok.end, specifier: null, isTypeOnly: false };
  }
  if (tok.kind === 'punct' && (tok.val === '(' || tok.val === '.')) {
    return null;
  }

  let isTypeOnly = false;
  let hasRuntimeBinding = false;

  if (tok.kind === 'ident' && tok.val === 'type') {
    const peek = readNextModuleToken(source, tok.end);
    if (!peek) return null;
    if (peek.kind === 'ident' && peek.val === 'from') {
      const spec = readNextModuleToken(source, peek.end);
      if (spec && spec.kind === 'string') {
        return { endIdx: spec.end, specifier: spec.val, isTypeOnly: false };
      }
      return null;
    }
    if (peek.kind === 'punct' && peek.val === ',') {
      hasRuntimeBinding = true;
      tok = readNextModuleToken(source, peek.end);
      if (!tok) return null;
    } else if (
      (peek.kind === 'punct' && (peek.val === '{' || peek.val === '*')) ||
      peek.kind === 'ident'
    ) {
      isTypeOnly = true;
      tok = peek;
    } else {
      return null;
    }
  }

  let afterClausePos = -1;

  if (tok.kind === 'ident') {
    if (!isTypeOnly) hasRuntimeBinding = true;
    const next = readNextModuleToken(source, tok.end);
    if (!next) return null;
    if (next.kind === 'ident' && next.val === 'from') {
      const spec = readNextModuleToken(source, next.end);
      if (spec && spec.kind === 'string') {
        return { endIdx: spec.end, specifier: spec.val, isTypeOnly: isTypeOnly || !hasRuntimeBinding };
      }
      return null;
    }
    if (next.kind === 'punct' && next.val === ',') {
      tok = readNextModuleToken(source, next.end);
      if (!tok) return null;
    } else {
      return null;
    }
  }

  if (tok.kind === 'punct' && tok.val === '*') {
    const asTok = readNextModuleToken(source, tok.end);
    if (!asTok || asTok.kind !== 'ident' || asTok.val !== 'as') return null;
    const aliasTok = readNextModuleToken(source, asTok.end);
    if (!aliasTok || aliasTok.kind !== 'ident') return null;
    if (!isTypeOnly) hasRuntimeBinding = true;
    afterClausePos = aliasTok.end;
  } else if (tok.kind === 'punct' && tok.val === '{') {
    const block = parseNamedSpecifierBlock(source, tok.end);
    if (!block) return null;
    if (!isTypeOnly && block.hasRuntimeSpecifier) hasRuntimeBinding = true;
    afterClausePos = block.endIdx;
  } else {
    return null;
  }

  const fromTok = readNextModuleToken(source, afterClausePos);
  if (!fromTok || fromTok.kind !== 'ident' || fromTok.val !== 'from') return null;
  const spec = readNextModuleToken(source, fromTok.end);
  if (!spec || spec.kind !== 'string') return null;
  return {
    endIdx: spec.end,
    specifier: spec.val,
    isTypeOnly: isTypeOnly || !hasRuntimeBinding,
  };
}

/**
 * Extract static runtime ES module `from '...'` specifiers while skipping comments, strings,
 * regex literals, template literals (including quoted/commented/nested `${...}`), and
 * TypeScript type-only `import type` / `export type` / `import { type ... }` declarations.
 * @param {string} source
 * @returns {string[]}
 */
function extractRuntimeImportFromSpecifiers(source) {
  /** @type {string[]} */
  const specifiers = [];
  const len = source.length;
  let i = 0;
  let lastPunct = '';
  let lastKeyword = '';
  let regexAllowed = true;
  /** @type {boolean[]} */
  const parenStack = [];

  while (i < len) {
    const code = source.charCodeAt(i);
    if (isJsWhitespace(code)) {
      i++;
      continue;
    }
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && !isJsLineTerminator(source.charCodeAt(i))) i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i = Math.min(i + 2, len);
      continue;
    }
    if (ch === '/' && regexAllowed) {
      i = skipRegexLiteral(source, i);
      lastPunct = '/';
      lastKeyword = '';
      regexAllowed = false;
      continue;
    }
    if (ch === "'" || ch === '"') {
      i = skipQuotedString(source, i);
      lastPunct = ch;
      lastKeyword = '';
      regexAllowed = false;
      continue;
    }
    if (ch === '`') {
      i = skipTemplateLiteral(source, i);
      lastPunct = '`';
      lastKeyword = '';
      regexAllowed = false;
      continue;
    }
    if ((code >= 48 && code <= 57) || (ch === '.' && i + 1 < len && source.charCodeAt(i + 1) >= 48 && source.charCodeAt(i + 1) <= 57)) {
      i = skipNumericLiteral(source, i);
      lastPunct = '';
      lastKeyword = '';
      regexAllowed = false;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(source[j])) j++;
      const word = source.slice(i, j);
      const precededByDot = lastPunct === '.';
      if (!precededByDot && (word === 'import' || word === 'export')) {
        const parsed = tryParseImportOrExportFrom(source, j, word);
        if (parsed !== null) {
          if (parsed.specifier !== null && !parsed.isTypeOnly) {
            specifiers.push(parsed.specifier);
          }
          lastPunct = '';
          lastKeyword = '';
          regexAllowed = true;
          i = parsed.endIdx;
          continue;
        }
      }
      lastPunct = '';
      lastKeyword = precededByDot ? '' : word;
      regexAllowed = !precededByDot && REGEX_PRECEDING_KEYWORDS.has(word);
      i = j;
      continue;
    }
    if (ch === '(') {
      parenStack.push(CONTROL_PAREN_KEYWORDS.has(lastKeyword));
      lastPunct = '(';
      lastKeyword = '';
      regexAllowed = true;
      i++;
      continue;
    }
    if (ch === ')') {
      const wasControl = parenStack.length > 0 ? /** @type {boolean} */ (parenStack.pop()) : false;
      lastPunct = ')';
      lastKeyword = '';
      regexAllowed = wasControl;
      i++;
      continue;
    }
    if (ch === ']') {
      lastPunct = ']';
      lastKeyword = '';
      regexAllowed = false;
      i++;
      continue;
    }
    if ((ch === '+' && source[i + 1] === '+') || (ch === '-' && source[i + 1] === '-')) {
      lastPunct = ch + ch;
      lastKeyword = '';
      regexAllowed = false;
      i += 2;
      continue;
    }
    if (ch === '?' && source[i + 1] === '.' && !(i + 2 < len && source.charCodeAt(i + 2) >= 48 && source.charCodeAt(i + 2) <= 57)) {
      lastPunct = '.';
      lastKeyword = '';
      regexAllowed = false;
      i += 2;
      continue;
    }
    if (ch === '.' && source[i + 1] === '.' && source[i + 2] === '.') {
      lastPunct = '...';
      lastKeyword = '';
      regexAllowed = true;
      i += 3;
      continue;
    }
    if (ch === '.') {
      lastPunct = '.';
      lastKeyword = '';
      regexAllowed = false;
      i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '=') {
      lastPunct = '/=';
      lastKeyword = '';
      regexAllowed = true;
      i += 2;
      continue;
    }
    lastPunct = ch;
    lastKeyword = '';
    regexAllowed = true;
    i++;
  }
  return specifiers;
}

/**
 * Detect whether a decorated `.ts`/`.mts` module imports frontend `@nulweld/web` decorators
 * (`@Component`, `@Signal`, `@Computed`, `@Effect`) exclusively (and does not import
 * `@nulweld/server`, `@nulweld/orm`, or `@nulweld/schema` at runtime; type-only
 * `import type` / `export type` references are ignored).
 * @param {string} source
 * @returns {boolean}
 */
function usesWebDecoratorsOnly(source) {
  const specifiers = extractRuntimeImportFromSpecifiers(source);
  let importsWeb = false;
  let importsNonWeb = false;
  for (let i = 0; i < specifiers.length; i++) {
    const spec = specifiers[i];
    if (WEB_RUNTIME_SPECIFIER_RE.test(spec)) importsWeb = true;
    if (NON_WEB_RUNTIME_SPECIFIER_RE.test(spec)) importsNonWeb = true;
  }
  return importsWeb && !importsNonWeb;
}

/**
 * Register the synchronous `module.registerHooks({ resolve, load })` decorator & SSR `.tsx` loader hook.
 * Idempotent by default: returns the existing handle if already registered unless `force: true`.
 *
 * @param {{
 *   extensions?: string[],
 *   tsx?: boolean,
 *   stubStyles?: boolean,
 *   resolveWorkspacePackages?: boolean,
 *   include?: (filename: string) => boolean,
 *   exclude?: (filename: string) => boolean,
 *   runtimeImport?: string,
 *   webRuntimeImport?: string,
 *   onWarning?: (warning: string) => void,
 *   force?: boolean,
 * }} [options={}]
 * @returns {{ deregister: () => void, isActive: () => boolean }}
 */
const KNOWN_RESOLVE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.jsx',
  '.ts', '.mts', '.cts', '.tsx',
  '.json', '.css', '.scss', '.sass', '.less',
  '.wasm', '.node',
]);

export function registerDecoratorHooks(options = {}) {
  const hasCustomOptions = Boolean(
    options &&
    typeof options === 'object' &&
    Object.keys(options).some((k) => k !== 'force' && /** @type {any} */ (options)[k] !== undefined),
  );
  if (activeHook && activeHook.isActive() && !options.force && !hasCustomOptions) {
    return activeHook;
  }
  if (activeHook && activeHook.isActive()) {
    activeHook.deregister();
  }

  if (typeof registerHooks !== 'function') {
    throw new Error(
      '@nulweld/server/register requires Node.js with module.registerHooks support (Node >= 22.15 / Node 24+).',
    );
  }

  const extensions = Array.isArray(options.extensions) && options.extensions.length > 0
    ? options.extensions.map((ext) => ext.toLowerCase())
    : DEFAULT_EXTENSIONS;
  const enableTsx = options.tsx !== false;
  const enableStubStyles = options.stubStyles !== false;
  const enableWorkspaceResolve = options.resolveWorkspacePackages !== false;
  const runtimeImport = options.runtimeImport ?? DEFAULT_RUNTIME_IMPORT;
  const webRuntimeImport = options.webRuntimeImport ?? DEFAULT_WEB_RUNTIME_IMPORT;
  const include = typeof options.include === 'function' ? options.include : null;
  const exclude = typeof options.exclude === 'function'
    ? options.exclude
    : (filename) => filename.includes('/node_modules/') || filename.includes('\\node_modules\\');
  const onWarning = typeof options.onWarning === 'function'
    ? options.onWarning
    : (msg) => { console.warn(msg); };

  let active = true;

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (!active || typeof specifier !== 'string') {
        return nextResolve(specifier, context);
      }

      try {
        return nextResolve(specifier, context);
      } catch (err) {
        // 1. Resolve bare `@nulweld/*` specifiers against sibling workspace `packages/` (zero node_modules)
        if (enableWorkspaceResolve && specifier.startsWith('@nulweld/')) {
          const target = resolveWorkspaceNulweldSpecifier(specifier);
          if (target) {
            return {
              url: pathToFileURL(target).href,
              shortCircuit: true,
            };
          }
        }

        // 1b. Resolve workspace library aliases (`libs/*/project.json` `importPath`, e.g. `@workspace/erp-shared`)
        if (enableWorkspaceResolve && !specifier.startsWith('./') && !specifier.startsWith('../') && !specifier.startsWith('node:')) {
          const libTarget = resolveWorkspaceLibSpecifier(specifier, context.parentURL);
          if (libTarget) {
            const suffixIdx = specifier.search(/[?#]/);
            const specSuffix = suffixIdx === -1 ? '' : specifier.slice(suffixIdx);
            return {
              url: pathToFileURL(libTarget).href + specSuffix,
              shortCircuit: true,
            };
          }
        }

        // 2. Resolve extensionless relative imports (including dotted filenames like `./orders.service`,
        //    query/hash suffixes like `./orders.service?v=1`, and directory `index.ts` / `index.tsx`)
        //    regardless of whether TSX compilation is enabled.
        if (
          (specifier.startsWith('./') || specifier.startsWith('../')) &&
          context.parentURL &&
          context.parentURL.startsWith('file:')
        ) {
          const suffixIdx = specifier.search(/[?#]/);
          const specPath = suffixIdx === -1 ? specifier : specifier.slice(0, suffixIdx);
          const specSuffix = suffixIdx === -1 ? '' : specifier.slice(suffixIdx);
          if (!KNOWN_RESOLVE_EXTENSIONS.has(path.posix.extname(specPath).toLowerCase())) {
            const parentDir = path.dirname(fileURLToPath(context.parentURL));
            const probeExts = enableTsx
              ? ['.tsx', '.ts', '.mts', '.jsx', '.js', '.mjs']
              : ['.ts', '.mts', '.js', '.mjs'];
            for (const ext of probeExts) {
              const candidate = path.resolve(parentDir, specPath + ext);
              if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
                return {
                  url: pathToFileURL(candidate).href + specSuffix,
                  shortCircuit: true,
                };
              }
            }
            const dirCandidate = path.resolve(parentDir, specPath);
            if (fs.existsSync(dirCandidate) && fs.statSync(dirCandidate).isDirectory()) {
              for (const ext of probeExts) {
                const indexCandidate = path.join(dirCandidate, 'index' + ext);
                if (fs.existsSync(indexCandidate) && fs.statSync(indexCandidate).isFile()) {
                  return {
                    url: pathToFileURL(indexCandidate).href + specSuffix,
                    shortCircuit: true,
                  };
                }
              }
            }
          }
        }

        throw err;
      }
    },

    load(url, context, nextLoad) {
      if (!active || typeof url !== 'string' || !url.startsWith('file:')) {
        return nextLoad(url, context);
      }

      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        return nextLoad(url, context);
      }

      const pathname = parsed.pathname;

      // 1. Stub `.css` / `.scss` side-effect imports cleanly in Node SSR
      if (enableStubStyles && matchesExtension(pathname, STYLE_EXTENSIONS)) {
        const filename = fileURLToPath(parsed);
        if (exclude && exclude(filename)) return nextLoad(url, context);
        if (include && !include(filename)) return nextLoad(url, context);
        return {
          format: 'module',
          source: 'export default "";\n',
          shortCircuit: true,
        };
      }

      // 2. Compile `.tsx` / `.jsx` natively for Node SSR (JSX -> h/Fragment + browser decorators)
      if (enableTsx && matchesExtension(pathname, TSX_EXTENSIONS)) {
        const filename = fileURLToPath(parsed);
        if (exclude && exclude(filename)) return nextLoad(url, context);
        if (include && !include(filename)) return nextLoad(url, context);
        const raw = fs.readFileSync(filename, 'utf8');
        const { compileTsx } = loadTsxCompiler();
        const compiled = compileTsx(raw, filename, {
          importSource: webRuntimeImport,
          runtimeImport: webRuntimeImport,
          onWarning,
        });
        return {
          format: 'module',
          source: compiled,
          shortCircuit: true,
        };
      }

      // 3. Lower decorated `.ts` / `.mts` files (server decorators or browser `@nulweld/web` decorators)
      if (!matchesExtension(pathname, extensions)) {
        return nextLoad(url, context);
      }

      const filename = fileURLToPath(parsed);
      if (exclude && exclude(filename)) {
        return nextLoad(url, context);
      }
      if (include && !include(filename)) {
        return nextLoad(url, context);
      }

      const raw = fs.readFileSync(filename, 'utf8');

      // Fast-path bailout: zero transform overhead for plain native TypeScript files
      if (!needsDecoratorTransform(raw)) {
        return nextLoad(url, context);
      }

      const targetRuntimeImport = usesWebDecoratorsOnly(raw) ? webRuntimeImport : runtimeImport;
      const compiled = compileDecorators(raw, filename, {
        importSource: targetRuntimeImport,
        onWarning,
      });

      return {
        format: 'module',
        source: compiled,
        shortCircuit: true,
      };
    },
  });

  const handle = {
    deregister() {
      if (!active) return;
      active = false;
      hooks.deregister();
      if (activeHook === handle) {
        activeHook = null;
      }
    },
    isActive() {
      return active;
    },
  };

  activeHook = handle;
  return handle;
}

/**
 * Semantic alias for `registerDecoratorHooks(options)` emphasizing Node `.tsx` / `.scss` / `@nulweld/*` SSR support.
 */
export const registerSsrHooks = registerDecoratorHooks;

/**
 * Unregister the active decorator/SSR loader hook, if registered.
 */
export function unregisterDecoratorHooks() {
  if (activeHook) {
    activeHook.deregister();
  }
}

/**
 * Check whether the decorator/SSR loader hook is currently active.
 * @returns {boolean}
 */
export function isDecoratorHookRegistered() {
  return Boolean(activeHook && activeHook.isActive());
}

// Re-export compiler utilities for programmatic / CLI (`nulweld build`) consumption
export {
  hasCodeDecorator,
  hasParameterProperties,
  needsDecoratorTransform,
  transformDecorators,
  transformDecoratorsDetailed,
  compileDecorators,
};

// Auto-register on import so `node --import @nulweld/server/register server.ts` works immediately
registerDecoratorHooks();
