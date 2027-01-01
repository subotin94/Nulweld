// @ts-check
/**
 * Zero-dependency `.tsx` compiler for Nulweld.
 * Real lexer + recursive-descent JSX -> `h()` / `Fragment` transformer,
 * followed by Node 22 built-in `stripTypeScriptTypes` and smart auto-imports.
 * Zero external dependencies, zero `eval` / `new Function`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** @typedef {{ transformDecoratorsDetailed: (src: string, opts?: any) => any, needsDecoratorTransform?: (src: string) => boolean }} DecoratorCompilerModule */

const requireFromHere = createRequire(import.meta.url);
/** @type {DecoratorCompilerModule | null} */
let cachedDecoratorCompiler = null;
/** @type {Map<string, DecoratorCompilerModule>} */
const cachedDecoratorCompilers = new Map();
/** @type {Map<string, Promise<DecoratorCompilerModule | null>>} */
const inFlightDecoratorLoads = new Map();

/**
 * Resolve a local filesystem path to its canonical real path when it exists on disk.
 * Uses `fs.realpathSync.native` when available so symlinks and Windows drive/path casing
 * canonicalize identically across callers.
 * @param {string} fsPath
 * @returns {string}
 */
function resolveRealCompilerPath(fsPath) {
  try {
    return typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(fsPath)
      : fs.realpathSync(fsPath);
  } catch {
    try {
      return fs.realpathSync(fsPath);
    } catch {
      return path.resolve(fsPath);
    }
  }
}

/**
 * Canonicalize a compiler file path or `file:` URL into a stable `file:` href so equivalent
 * targets (symlinks, relative segments, Windows drive casing) share a single cache and
 * in-flight promise key.
 * @param {string | URL} target
 * @returns {string}
 */
function canonicalizeCompilerHref(target) {
  if (target instanceof URL) {
    if (target.protocol !== 'file:') return target.href;
    try {
      const realPath = resolveRealCompilerPath(fileURLToPath(target));
      const realUrl = pathToFileURL(realPath);
      realUrl.search = target.search;
      realUrl.hash = target.hash;
      return realUrl.href;
    } catch {
      return target.href;
    }
  }
  if (typeof target === 'string' && target.startsWith('file:')) {
    try {
      const parsed = new URL(target);
      const realPath = resolveRealCompilerPath(fileURLToPath(parsed));
      const realUrl = pathToFileURL(realPath);
      realUrl.search = parsed.search;
      realUrl.hash = parsed.hash;
      return realUrl.href;
    } catch {
      return target;
    }
  }
  const resolved = path.resolve(String(target));
  return pathToFileURL(resolveRealCompilerPath(resolved)).href;
}

/**
 * Resolve the canonical `file:` href for the default `@nulweld/server` decorator compiler.
 * Keep the literal `new URL(..., import.meta.url)` expression intact so package staging
 * rewrites it cleanly to `import.meta.resolve(...)`.
 * @returns {string}
 */
function getDefaultDecoratorCompilerHref() {
  return canonicalizeCompilerHref(
    new URL('../server/decorator-compiler.mjs', import.meta.url),
  );
}

/**
 * Load a decorator compiler module by its canonical `file:` href, deduplicating concurrent
 * `import(href)` calls per canonical href and cleaning up finished entries in `.finally()`
 * so failures never poison other hrefs or future retries.
 *
 * Returns `null` ONLY on `ERR_MODULE_NOT_FOUND` / `ENOENT`; all other errors
 * (e.g. `ERR_UNSUPPORTED_DIR_IMPORT`, syntax errors) propagate cleanly.
 *
 * @param {string} href
 * @returns {Promise<DecoratorCompilerModule | null>}
 */
function loadDecoratorByHref(href) {
  const cached = cachedDecoratorCompilers.get(href);
  if (cached) {
    cachedDecoratorCompiler = cached;
    return Promise.resolve(cached);
  }
  const existing = inFlightDecoratorLoads.get(href);
  if (existing) {
    return existing;
  }
  const pending = import(href)
    .then((mod) => {
      const typedMod = /** @type {DecoratorCompilerModule} */ (mod);
      cachedDecoratorCompilers.set(href, typedMod);
      cachedDecoratorCompiler = typedMod;
      return typedMod;
    })
    .catch((err) => {
      const code = err && typeof err === 'object' ? /** @type {any} */ (err).code : undefined;
      if (code === 'ERR_MODULE_NOT_FOUND' || code === 'ENOENT') {
        return null;
      }
      throw err;
    })
    .finally(() => {
      if (inFlightDecoratorLoads.get(href) === pending) {
        inFlightDecoratorLoads.delete(href);
      }
    });
  inFlightDecoratorLoads.set(href, pending);
  return pending;
}

/**
 * Asynchronously preload `@nulweld/server`'s zero-dep decorator compiler via ESM `import()`
 * and share per-canonical-href in-flight promises across concurrent callers (`nulweld run-many -t build`,
 * `buildProject`, `compileServerProject`, `startDevServer`, `createWorkspaceWatcher`) so Node 24
 * never races an in-flight `import(decorator-compiler.mjs)` with synchronous `createRequire(decorator-compiler.mjs)`.
 *
 * Returns `null` when `@nulweld/server` is not installed (keeping it genuinely optional for
 * decorator-free frontends) unless `required: true` is passed.
 *
 * @param {{ compilerPath?: string | null, required?: boolean }} [options]
 * @returns {Promise<DecoratorCompilerModule | null>}
 */
export async function preloadDecoratorCompiler(options = {}) {
  const { compilerPath = null, required = false } = options || {};
  const defaultHref = getDefaultDecoratorCompilerHref();

  /** @type {DecoratorCompilerModule | null} */
  let mod = null;

  if (typeof compilerPath === 'string' && compilerPath) {
    const explicitHref = canonicalizeCompilerHref(compilerPath);
    mod = await loadDecoratorByHref(explicitHref);
    if (!mod && explicitHref !== defaultHref) {
      mod = await loadDecoratorByHref(defaultHref);
    }
  } else {
    mod = await loadDecoratorByHref(defaultHref);
  }

  if (mod) {
    return mod;
  }

  if (required) {
    throw new Error(
      'Failed to load decorator compiler (install optional peer "@nulweld/server" to compile TypeScript @Decorators).',
    );
  }
  return null;
}

/**
 * Lazily load `@nulweld/server`'s zero-dep decorator compiler only when source code
 * actually contains an `@` decorator outside strings, comments, templates, and regexes.
 * Keeps `@nulweld/server` genuinely optional for decorator-free frontends.
 */
function loadDecoratorCompiler() {
  if (cachedDecoratorCompiler) return cachedDecoratorCompiler;
  try {
    const loaded = /** @type {DecoratorCompilerModule} */ (
      requireFromHere('../server/decorator-compiler.mjs')
    );
    cachedDecoratorCompiler = loaded;
    cachedDecoratorCompilers.set(getDefaultDecoratorCompilerHref(), loaded);
    return cachedDecoratorCompiler;
  } catch (err) {
    throw new Error(
      `Failed to load decorator compiler (install optional peer "@nulweld/server" to compile TypeScript @Decorators): ${err?.message || err}`,
    );
  }
}

// ---------------------------------------------------------------------------
// HTML Entity Decoding & JSX Whitespace Normalization
// ---------------------------------------------------------------------------

/** @type {Record<string, string>} */
const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00A0',
  copy: '\u00A9',
  reg: '\u00AE',
  trade: '\u2122',
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
  bull: '\u2022',
  middot: '\u00B7',
  times: '\u00D7',
  divide: '\u00F7',
  plusmn: '\u00B1',
  larr: '\u2190',
  uarr: '\u2191',
  rarr: '\u2192',
  darr: '\u2193',
  harr: '\u2194',
  laquo: '\u00AB',
  raquo: '\u00BB',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201C',
  rdquo: '\u201D',
  euro: '\u20AC',
  pound: '\u00A3',
  yen: '\u00A5',
  cent: '\u00A2',
  deg: '\u00B0',
  sect: '\u00A7',
  para: '\u00B6',
  check: '\u2713',
  cross: '\u2717',
  star: '\u2606',
};

const ENTITY_RE = /&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z][a-zA-Z0-9]+));/g;

/**
 * Decode standard HTML entities in JSX text and JSX string attributes.
 * @param {string} text
 * @returns {string}
 */
function decodeHtmlEntities(text) {
  if (!text.includes('&')) return text;
  return text.replace(ENTITY_RE, (match, hex, dec, name) => {
    if (hex !== undefined) {
      const cp = parseInt(hex, 16);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    if (dec !== undefined) {
      const cp = parseInt(dec, 10);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, name)
      ? NAMED_ENTITIES[name]
      : match;
  });
}

/**
 * Official JSX multiline whitespace normalization:
 * - Single-line text (including single spaces like `<span>{a} {b}</span>`) is kept verbatim.
 * - Multiline text trims trailing spaces on line 0, leading spaces on the last line,
 *   both sides on interior lines, drops empty lines, and joins remaining lines with `' '`.
 * @param {string} raw
 * @returns {string}
 */
function normalizeJsxText(raw) {
  if (!raw) return '';
  if (!raw.includes('\n') && !raw.includes('\r')) {
    return raw;
  }
  const lines = raw.split(/\r\n|\n|\r/);
  /** @type {string[]} */
  const nonEmpty = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].replace(/\t/g, ' ');
    if (i > 0) {
      line = line.replace(/^ +/, '');
    }
    if (i < lines.length - 1) {
      line = line.replace(/ +$/, '');
    }
    if (line.length > 0) {
      nonEmpty.push(line);
    }
  }
  return nonEmpty.join(' ');
}

// ---------------------------------------------------------------------------
// Lexer & Grammar Helpers
// ---------------------------------------------------------------------------

/** Keywords after which a JS/TS expression operand (regex literal or JSX) can start.
 * Note: `of` is intentionally NOT here — it is only an expression-starting contextual keyword
 * inside a `for (...)` header after a valid LHS target (`for (x of /re/)`), not in `of / 2`. */
const EXPR_START_KEYWORDS = new Set([
  'return', 'yield', 'await', 'throw', 'case', 'default', 'else', 'do',
  'in', 'instanceof', 'typeof', 'void', 'delete', 'new', 'extends',
]);

/** Modifiers that can precede a class/object member or method name (e.g. `async delete<T>(...)`). */
const METHOD_MODIFIER_KEYWORDS = new Set([
  'async', 'static', 'public', 'private', 'protected',
  'override', 'abstract', 'declare', 'readonly', 'accessor', 'get', 'set',
]);

/** Declaration keywords that cannot precede a statement label (`const x: { ... }` is a TS type, not a label). */
const DECL_KEYWORDS = new Set(['const', 'let', 'var', 'function', 'class', 'interface', 'type', 'enum', 'import', 'export']);

/** Keywords after which `function` or `class` starts an expression (not a declaration). */
const EXPR_BEFORE_FN_CLASS_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'typeof', 'void', 'delete', 'new', 'await', 'yield', 'instanceof',
]);

/** Punctuators immediately before `{` that indicate a type/object brace rather than a function/class body. */
const NON_BODY_PREV_PUNCT = new Set([':', '|', '&', '<', ',', '=', '=>', '?']);

/** Declaration keywords that can never appear inside a TS return-type annotation (they end one that was left open by ASI). */
const RETURN_TYPE_END_KEYWORDS = new Set(['const', 'let', 'var', 'function', 'class', 'interface', 'enum', 'export']);

/** Maximum JSX element nesting depth (keeps the recursive-descent parser far below the JS call-stack limit). */
const MAX_JSX_DEPTH = 500;

/**
 * Determine whether a `function` or `class` token after `prev` begins an expression
 * rather than a declaration (so closing `}` sets `closeIsBlock = false`).
 * @param {{ type: string, value: string, colonIsLabel?: boolean, isTemplateExprStart?: boolean }} prev
 * @param {boolean} isExprRoot
 * @param {boolean} inObjectLiteral
 * @returns {boolean}
 */
function isExprBeforeFnOrClass(prev, isExprRoot, inObjectLiteral) {
  if (prev.type === 'start') return Boolean(isExprRoot);
  if (prev.type === 'punct') {
    if (prev.value === '{') return Boolean(prev.isTemplateExprStart);
    if (prev.value === ';' || prev.value === '}' || prev.value === ')') {
      return false;
    }
    if (prev.value === ',') {
      return !inObjectLiteral;
    }
    if (prev.value === ':') {
      return !prev.colonIsLabel;
    }
    return EXPR_START_PUNCTS.has(prev.value);
  }
  if (prev.type === 'keyword') {
    return prev.value === 'of' || EXPR_BEFORE_FN_CLASS_KEYWORDS.has(prev.value);
  }
  return false;
}

/** Control-flow keywords whose parenthesized header `(...)` can be followed by an expression/statement. */
const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

/**
 * Check whether `prev` can end a `for-of` loop LHS target (`ident`, `]`, or `}`),
 * excluding `const`/`let`/`var` (so `for (const of of /re/)` treats only the 2nd `of` as keyword).
 * @param {{ type: string, value: string }} prev
 * @returns {boolean}
 */
function isForOfLhsPrev(prev) {
  if (prev.type === 'ident') {
    return prev.value !== 'const' && prev.value !== 'let' && prev.value !== 'var';
  }
  return prev.type === 'punct' && (prev.value === ']' || prev.value === '}');
}

/** Punctuators after which an expression operand (regex literal or JSX) can start. */
const EXPR_START_PUNCTS = new Set([
  '(', '[', '{', ',', ':', '?', '=', '=>', ';',
  '&&', '||', '??', '!', '~',
  '+', '-', '*', '/', '%', '**',
  '|', '&', '^', '==', '!=', '===', '!==',
  '<', '>', '<=', '>=', '<<', '>>', '>>>',
  '+=', '-=', '*=', '/=', '%=', '**=',
  '&&=', '||=', '??=', '&=', '|=', '^=', '<<=', '>>=', '>>>=',
  '...',
]);

/** Multi-character JS/TS punctuators ordered longest-first. */
const MULTI_PUNCTS = [
  '>>>=', '===', '!==', '>>>', '<<=', '>>=', '**=', '&&=', '||=', '??=', '...',
  '=>', '<=', '>=', '==', '!=', '&&', '||', '??', '?.', '++', '--',
  '<<', '>>', '**', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
];

const JS_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * Check if character code is an ECMAScript LineTerminator (`\n`, `\r`, U+2028, U+2029).
 * @param {number} code
 */
function isLineTerminatorCode(code) {
  return code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
}

const UNICODE_WS_RE = /[\s\ufeff]/;

/**
 * Check if character code is ECMAScript whitespace or LineTerminator.
 * @param {number} code
 */
function isWhitespace(code) {
  if (
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 13 ||
    code === 12 ||
    code === 11
  ) {
    return true;
  }
  if (code < 128) return false;
  return (
    code === 0x00a0 ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0xfeff ||
    UNICODE_WS_RE.test(String.fromCharCode(code))
  );
}

/**
 * Check if character code can start a JS identifier.
 * @param {number} code
 */
function isIdentStart(code) {
  if (
    (code >= 65 && code <= 90) ||  // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 ||                 // _
    code === 36                    // $
  ) {
    return true;
  }
  return code >= 128 && !isWhitespace(code);
}

/**
 * Check if character code can continue a JS identifier.
 * @param {number} code
 */
function isIdentPart(code) {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

/**
 * Check if character code can continue a JSX tag or attribute name (allows `-` and `:`).
 * @param {number} code
 */
function isJsxNamePart(code) {
  return isIdentPart(code) || code === 45 || code === 58; // - or :
}

/**
 * Compute 1-based `{ line, col }` for a character offset in `source`.
 * @param {string} source
 * @param {number} offset
 * @returns {{ line: number, col: number }}
 */
function getLineCol(source, offset) {
  let line = 1;
  let lastLineStart = 0;
  const limit = Math.min(offset, source.length);
  for (let i = 0; i < limit; i++) {
    const ch = source.charCodeAt(i);
    if (ch === 10 || ch === 0x2028 || ch === 0x2029) {
      line++;
      lastLineStart = i + 1;
    } else if (ch === 13) {
      if (i + 1 < limit && source.charCodeAt(i + 1) === 10) {
        i++;
      }
      line++;
      lastLineStart = i + 1;
    }
  }
  return { line, col: limit - lastLineStart + 1 };
}

/** JS keywords that should be quoted as object literal keys to keep emitted JSX props unambiguous. */
const JS_RESERVED_PROP_KEYS = new Set([
  'class', 'for', 'default', 'delete', 'export', 'import', 'function',
  'return', 'new', 'in', 'of', 'typeof', 'void', 'with', 'do', 'if',
  'else', 'switch', 'case', 'break', 'continue', 'try', 'catch', 'finally',
  'throw', 'while', 'var', 'let', 'const', 'enum', 'extends', 'super',
  'this', 'true', 'false', 'null', 'debugger', 'yield', 'await',
]);

/**
 * Format an object property key safely for emitted JS.
 * @param {string} name
 * @returns {string}
 */
function formatPropKey(name) {
  return JS_IDENT_RE.test(name) && !JS_RESERVED_PROP_KEYS.has(name)
    ? name
    : JSON.stringify(name);
}

// ---------------------------------------------------------------------------
// TypeScript Generic Lookahead Disambiguator
// ---------------------------------------------------------------------------

/**
 * @typedef {{
 *   failedJsx: Set<number>,
 *   genericCache: Map<string, boolean>,
 *   depth: number,
 *   filename: string,
 * }} ScanState
 */

/**
 * Create a shared per-compilation lookahead state so generic/JSX disambiguation
 * memoizes results across the entire file and enforces `MAX_JSX_DEPTH` across all
 * mutually recursive lookahead helpers (`scanBalanced`, `trySkipJsxInBalanced`,
 * `skipTemplateLiteral`, `isTsGenericTypeParams`).
 * @param {string} [filename='input.tsx']
 * @returns {ScanState}
 */
function createScanState(filename = 'input.tsx') {
  return {
    failedJsx: new Set(),
    genericCache: new Map(),
    depth: 0,
    filename,
  };
}

/**
 * Guard recursive lookahead depth against `MAX_JSX_DEPTH` so deeply nested alternating
 * JSX/template/generic inputs throw a positioned SyntaxError instead of overflowing the V8 stack.
 * @param {string} src
 * @param {number} pos
 * @param {ScanState} state
 */
function checkScanDepth(src, pos, state) {
  if (state.depth >= MAX_JSX_DEPTH) {
    const { line, col } = getLineCol(src, pos);
    throw new SyntaxError(
      `${state.filename}:${line}:${col}: JSX is nested too deeply (more than ${MAX_JSX_DEPTH} levels)`,
    );
  }
}

/**
 * Skip whitespace and JS comments starting at `p`, returning the next index.
 * @param {string} src
 * @param {number} p
 * @returns {number}
 */
function skipWsAndComments(src, p) {
  const len = src.length;
  while (p < len) {
    const ch = src.charCodeAt(p);
    if (isWhitespace(ch)) {
      p++;
      continue;
    }
    if (ch === 47 && p + 1 < len) {
      const next = src.charCodeAt(p + 1);
      if (next === 47) { // //
        p += 2;
        while (p < len && !isLineTerminatorCode(src.charCodeAt(p))) p++;
        continue;
      }
      if (next === 42) { // /*
        p += 2;
        while (p + 1 < len && !(src.charCodeAt(p) === 42 && src.charCodeAt(p + 1) === 47)) p++;
        p = Math.min(p + 2, len);
        continue;
      }
    }
    break;
  }
  return p;
}

/**
 * Scan a string literal (`'...'` or `"..."`) starting at `p`, reporting both end offset and termination.
 * @param {string} src
 * @param {number} p
 * @returns {{ end: number, terminated: boolean }}
 */
function scanStringEnd(src, p) {
  const quote = src.charCodeAt(p);
  p++;
  const len = src.length;
  while (p < len) {
    const ch = src.charCodeAt(p);
    if (ch === 92) { // backslash escape (including escaped newline line continuation)
      if (p + 1 < len && src.charCodeAt(p + 1) === 13 && p + 2 < len && src.charCodeAt(p + 2) === 10) {
        p += 3;
      } else {
        p += 2;
      }
      continue;
    }
    if (ch === 10 || ch === 13) {
      return { end: p, terminated: false };
    }
    if (ch === quote) {
      return { end: p + 1, terminated: true };
    }
    p++;
  }
  return { end: len, terminated: false };
}

/**
 * Skip a string literal (`'...'` or `"..."`) starting at `p`.
 * @param {string} src
 * @param {number} p
 * @returns {number}
 */
function skipString(src, p) {
  return scanStringEnd(src, p).end;
}

/**
 * Skip a template literal (`` `...` ``) starting AT the opening backtick,
 * accurately balancing nested `${...}` expressions (including nested templates).
 * @param {string} src
 * @param {number} p
 * @param {ScanState} [state]
 * @returns {number}
 */
function skipTemplateLiteral(src, p, state = createScanState()) {
  const len = src.length;
  if (p >= len || src.charCodeAt(p) !== 96) return p;
  checkScanDepth(src, p, state);
  state.depth++;
  try {
    p++;
    while (p < len) {
      const tc = src.charCodeAt(p);
      if (tc === 92) { // backslash escape
        p += 2;
        continue;
      }
      if (tc === 96) {
        return p + 1;
      }
      if (tc === 36 && p + 1 < len && src.charCodeAt(p + 1) === 123) { // `${`
        const afterBrace = scanBalanced(src, p + 1, 123, 125, state);
        if (afterBrace === -1) return len;
        p = afterBrace;
        continue;
      }
      p++;
    }
    return len;
  } finally {
    state.depth--;
  }
}

/** Keywords that can directly precede a statement or class body `{ ... }` block. */
const BLOCK_HEADER_KEYWORDS = new Set(['class', 'extends', 'try', 'finally', 'catch', 'else', 'do']);

/** Valid ES2025 RegExp flag character codes (`d`, `g`, `i`, `m`, `s`, `u`, `v`, `y`). */
const VALID_REGEX_FLAGS = new Set([100, 103, 105, 109, 115, 117, 118, 121]);

/**
 * Attempt to skip a balanced JSX element (`<Tag ...>...</Tag>`, `<Tag ... />`) or fragment (`<>...</>`)
 * starting at `ltPos` inside `scanBalanced()`. Returns the index immediately after the JSX closing tag
 * (or `/>`), or `-1` if `src` at `ltPos` is not a balanced JSX element (e.g. a TS generic parameter list).
 * Uses `state.failedJsx` and `state.genericCache` to memoize results so scanning avoids exponential blowup.
 * @param {string} src
 * @param {number} ltPos
 * @param {ScanState} [state]
 * @returns {number}
 */
function trySkipJsxInBalanced(src, ltPos, state = createScanState()) {
  const len = src.length;
  if (ltPos >= len || src.charCodeAt(ltPos) !== 60) return -1;
  if (state.failedJsx.has(ltPos)) return -1;
  checkScanDepth(src, ltPos, state);

  const fail = () => {
    state.failedJsx.add(ltPos);
    return -1;
  };

  state.depth++;
  try {
    // Never consume a TypeScript generic arrow/function/method parameter list (`<T,>(...) => ...`) as JSX.
    if (isTsGenericTypeParams(src, ltPos, {}, state)) {
      return fail();
    }

    let q = skipWsAndComments(src, ltPos + 1);
    if (q >= len) return fail();

    let tagName = '';
    let isFragment = false;

    if (src.charCodeAt(q) === 62) {
      isFragment = true;
      q++;
    } else {
      if (!isIdentStart(src.charCodeAt(q))) return fail();
      const nameStart = q;
      q++;
      while (q < len && isJsxNamePart(src.charCodeAt(q))) q++;
      while (q < len && src.charCodeAt(q) === 46) { // `.Member`
        q++;
        if (q >= len || !isIdentStart(src.charCodeAt(q))) return fail();
        q++;
        while (q < len && isIdentPart(src.charCodeAt(q))) q++;
      }
      tagName = src.slice(nameStart, q);

      // Optional TS generic type arguments on JSX component tag (`<NcTable<Order> ... />`)
      const peekTypeArgs = skipWsAndComments(src, q);
      if (peekTypeArgs < len && src.charCodeAt(peekTypeArgs) === 60) {
        const afterTypeArgs = scanBalanced(src, peekTypeArgs, 60, 62, state);
        if (afterTypeArgs === -1) return fail();
        q = afterTypeArgs;
      }

      let selfClosing = false;
      let closedTag = false;
      while (q < len) {
        q = skipWsAndComments(src, q);
        if (q >= len) return fail();
        const ch = src.charCodeAt(q);
        if (ch === 62) { // `>`
          q++;
          closedTag = true;
          break;
        }
        if (ch === 47) { // `/>`
          if (q + 1 < len && src.charCodeAt(q + 1) === 62) {
            selfClosing = true;
            closedTag = true;
            q += 2;
            break;
          }
          return fail();
        }
        if (ch === 123) { // Spread attribute `{...expr}`
          const afterOpen = skipWsAndComments(src, q + 1);
          if (!src.startsWith('...', afterOpen)) return fail();
          const afterSpread = scanBalanced(src, q, 123, 125, state);
          if (afterSpread === -1) return fail();
          q = afterSpread;
          continue;
        }
        if (!isIdentStart(ch)) return fail();
        q++;
        while (q < len && isJsxNamePart(src.charCodeAt(q))) q++;
        q = skipWsAndComments(src, q);
        if (q < len && src.charCodeAt(q) === 61) { // `=`
          q = skipWsAndComments(src, q + 1);
          if (q >= len) return fail();
          const valChar = src.charCodeAt(q);
          if (valChar === 34 || valChar === 39) {
            const closeQ = src.indexOf(src[q], q + 1);
            if (closeQ === -1) return fail();
            q = closeQ + 1;
          } else if (valChar === 123) {
            const afterAttr = scanBalanced(src, q, 123, 125, state);
            if (afterAttr === -1) return fail();
            q = afterAttr;
          } else if (valChar === 60) {
            const afterNested = trySkipJsxInBalanced(src, q, state);
            if (afterNested === -1) return fail();
            q = afterNested;
          } else {
            return fail();
          }
        }
      }
      if (!closedTag) return fail();
      if (selfClosing) return q;
    }

    // Scan JSX children until matching `</tagName>` (or `</>` for fragment)
    while (q < len) {
      const ch = src.charCodeAt(q);
      if (ch === 123) { // `{expr}`
        const afterExpr = scanBalanced(src, q, 123, 125, state);
        if (afterExpr === -1) return fail();
        q = afterExpr;
        continue;
      }
      if (ch === 125) { // unmatched `}` cannot appear raw in JSX text
        return fail();
      }
      if (ch === 60) { // `<`
        const afterLt = skipWsAndComments(src, q + 1);
        if (afterLt < len && src.charCodeAt(afterLt) === 47) { // closing tag `</...>`
          let closeP = skipWsAndComments(src, afterLt + 1);
          if (isFragment) {
            if (closeP < len && src.charCodeAt(closeP) === 62) {
              return closeP + 1;
            }
            return fail();
          }
          if (src.startsWith(tagName, closeP)) {
            closeP += tagName.length;
            if (closeP >= len || (!isJsxNamePart(src.charCodeAt(closeP)) && src.charCodeAt(closeP) !== 46)) {
              closeP = skipWsAndComments(src, closeP);
              if (closeP < len && src.charCodeAt(closeP) === 62) {
                return closeP + 1;
              }
            }
          }
          return fail();
        }
        const afterChild = trySkipJsxInBalanced(src, q, state);
        if (afterChild === -1) return fail();
        q = afterChild;
        continue;
      }
      q++;
    }
    return fail();
  } finally {
    state.depth--;
  }
}

/**
 * Scan balanced delimiters (e.g. `(`..`)`, `<`..`>`, `{`..`}`, `[`..`]`) starting AT the opener.
 * Ignores `>` inside `=>` when scanning generic `<...>` arguments, skips strings, regex literals,
 * comments, embedded JSX elements/fragments, and balances nested `${...}` template literals.
 * Returns index immediately after matching closer, or -1 if unbalanced.
 * @param {string} src
 * @param {number} p
 * @param {number} openCode
 * @param {number} closeCode
 * @param {ScanState} [state]
 * @returns {number}
 */
function scanBalanced(src, p, openCode, closeCode, state = createScanState()) {
  const len = src.length;
  if (p >= len || src.charCodeAt(p) !== openCode) return -1;
  checkScanDepth(src, p, state);
  state.depth++;
  try {
    let depth = 0;
    let canStartRegex = true;
    let prevWasDot = false;
    let prevWasControlKw = false;
    let prevWasClassKw = false;
    let prevWasClassHeaderIdent = false;
    /** @type {boolean[]} */
    const parenCtrlStack = [];
    /** @type {boolean[]} */
    const braceBlockStack = [];
    let prevTokenType = 'start'; // 'start' | 'punct' | 'ident' | 'keyword' | 'value'
    let prevTokenVal = '';

    const isBraceBlockStart = (bracePos) => {
      const afterOpen = skipWsAndComments(src, bracePos + 1);
      if (src.startsWith('...', afterOpen)) return false;
      return (
        prevTokenType === 'start' ||
        (prevTokenType === 'punct' && (
          prevTokenVal === ')' ||
          prevTokenVal === '=>' ||
          prevTokenVal === ';' ||
          prevTokenVal === '}' ||
          (prevTokenVal === '{' && braceBlockStack.length > 0 && braceBlockStack[braceBlockStack.length - 1])
        )) ||
        ((prevTokenType === 'keyword' || prevTokenType === 'ident') && BLOCK_HEADER_KEYWORDS.has(prevTokenVal)) ||
        prevWasClassHeaderIdent
      );
    };

    while (p < len) {
      const ch = src.charCodeAt(p);
      if (isWhitespace(ch)) {
        p++;
        continue;
      }
      if (ch === 34 || ch === 39) {
        p = skipString(src, p);
        canStartRegex = false;
        prevWasDot = false;
        prevWasControlKw = false;
        prevWasClassKw = false;
        prevWasClassHeaderIdent = false;
        prevTokenType = 'value';
        prevTokenVal = '';
        continue;
      }
      if (ch === 96) { // template literal (with nested `${...}`) inside balanced type/expr
        p = skipTemplateLiteral(src, p, state);
        canStartRegex = false;
        prevWasDot = false;
        prevWasControlKw = false;
        prevWasClassKw = false;
        prevWasClassHeaderIdent = false;
        prevTokenType = 'value';
        prevTokenVal = '';
        continue;
      }
      if (ch === 60 && openCode !== 60 && canStartRegex) {
        const jsxEnd = trySkipJsxInBalanced(src, p, state);
        if (jsxEnd !== -1) {
          p = jsxEnd;
          canStartRegex = false;
          prevWasDot = false;
          prevWasControlKw = false;
          prevWasClassKw = false;
          prevWasClassHeaderIdent = false;
          prevTokenType = 'value';
          prevTokenVal = '';
          continue;
        }
      }
      if (ch === 47) {
        if (p + 1 < len) {
          const next = src.charCodeAt(p + 1);
          if (next === 47 || next === 42) {
            p = skipWsAndComments(src, p);
            continue;
          }
        }
        if (canStartRegex) {
          // Do NOT treat a JSX closing tag `</Tag>` or fragment `</>` as a regex literal inside balanced delimiters
          // (e.g. generic arrow params `<T,>(x: T, empty = <span>none</span>) => ...` or `{...}` JSX containers).
          const isJsxCloseSlash =
            prevTokenType === 'punct' &&
            prevTokenVal === '<' &&
            p > 0 &&
            src.charCodeAt(p - 1) === 60 &&
            /^(?:\s*>|\s*[A-Za-z_$][\w$.:-]*\s*>)/.test(src.slice(p + 1, Math.min(len, p + 128)));
          if (!isJsxCloseSlash) {
            // Attempt to scan a JS regex literal `/pattern/flags`
            let rp = p + 1;
            let inClass = false;
            let closed = false;
            while (rp < len) {
              const rc = src.charCodeAt(rp);
              if (rc === 92) { // backslash escape
                if (rp + 1 < len && isLineTerminatorCode(src.charCodeAt(rp + 1))) break;
                rp += 2;
                continue;
              }
              if (isLineTerminatorCode(rc)) break;
              if (rc === 91) inClass = true;
              else if (rc === 93) inClass = false;
              else if (rc === 47 && !inClass) {
                // Do not let a JSX closing tag `</Tag>` or `</>` falsely close a regex scan
                if (
                  rp > p + 1 &&
                  src.charCodeAt(rp - 1) === 60 &&
                  /^(?:\s*>|\s*[A-Za-z_$][\w$.:-]*\s*>)/.test(src.slice(rp + 1, Math.min(len, rp + 128)))
                ) {
                  break;
                }
                let fp = rp + 1;
                let flagsValid = true;
                /** @type {Set<number>} */
                const seenFlags = new Set();
                while (fp < len && isIdentPart(src.charCodeAt(fp))) {
                  const fc = src.charCodeAt(fp);
                  if (!VALID_REGEX_FLAGS.has(fc) || seenFlags.has(fc)) {
                    flagsValid = false;
                    break;
                  }
                  seenFlags.add(fc);
                  fp++;
                }
                if (flagsValid && !(seenFlags.has(117) && seenFlags.has(118))) {
                  rp = fp;
                  closed = true;
                }
                break;
              }
              rp++;
            }
            if (closed) {
              p = rp;
              canStartRegex = false;
              prevWasDot = false;
              prevWasControlKw = false;
              prevWasClassKw = false;
              prevWasClassHeaderIdent = false;
              prevTokenType = 'value';
              prevTokenVal = '';
              continue;
            }
          }
        }
      }
      // Inside `<...>` generic type arguments, `=>` is a function-type arrow, NOT a closing `>`.
      if (ch === 61 && p + 1 < len && src.charCodeAt(p + 1) === 62) {
        p += 2;
        canStartRegex = true;
        prevWasDot = false;
        prevWasControlKw = false;
        prevWasClassKw = false;
        prevWasClassHeaderIdent = false;
        prevTokenType = 'punct';
        prevTokenVal = '=>';
        continue;
      }
      if (ch === openCode) {
        depth++;
        if (ch === 40) {
          parenCtrlStack.push(prevWasControlKw);
        } else if (ch === 123) {
          braceBlockStack.push(depth === 1 ? false : isBraceBlockStart(p));
        }
        p++;
        canStartRegex = true;
        prevWasDot = false;
        prevWasControlKw = false;
        prevWasClassKw = false;
        prevWasClassHeaderIdent = false;
        prevTokenType = 'punct';
        prevTokenVal = src[p - 1];
        continue;
      }
      if (ch === closeCode) {
        depth--;
        p++;
        if (depth === 0) return p;
        if (ch === 41) {
          canStartRegex = Boolean(parenCtrlStack.length > 0 ? parenCtrlStack.pop() : false);
        } else if (ch === 125) {
          canStartRegex = Boolean(braceBlockStack.length > 0 ? braceBlockStack.pop() : false);
        } else {
          canStartRegex = false;
        }
        prevWasDot = false;
        prevWasControlKw = false;
        prevWasClassKw = false;
        prevWasClassHeaderIdent = false;
        prevTokenType = 'punct';
        prevTokenVal = src[p - 1];
        continue;
      }
      // Identifier / keyword
      if (isIdentStart(ch)) {
        const idStart = p;
        p++;
        while (p < len && isIdentPart(src.charCodeAt(p))) p++;
        const word = src.slice(idStart, p);
        const wasClassKw = prevWasClassKw;
        if (!prevWasDot && EXPR_START_KEYWORDS.has(word)) {
          canStartRegex = true;
          prevWasControlKw = false;
          prevWasClassKw = word === 'extends';
          prevWasClassHeaderIdent = false;
          prevTokenType = 'keyword';
        } else if (!prevWasDot && CONTROL_PAREN_KEYWORDS.has(word)) {
          canStartRegex = false;
          prevWasControlKw = true;
          prevWasClassKw = false;
          prevWasClassHeaderIdent = false;
          prevTokenType = 'keyword';
        } else {
          canStartRegex = false;
          prevWasControlKw = false;
          prevWasClassKw = !prevWasDot && word === 'class';
          prevWasClassHeaderIdent = !prevWasDot && wasClassKw;
          prevTokenType = 'ident';
        }
        prevTokenVal = word;
        prevWasDot = false;
        continue;
      }
      // Number literal
      if (ch >= 48 && ch <= 57) {
        p++;
        while (p < len && (isIdentPart(src.charCodeAt(p)) || src.charCodeAt(p) === 46)) p++;
        canStartRegex = false;
        prevWasDot = false;
        prevWasControlKw = false;
        prevWasClassKw = false;
        prevWasClassHeaderIdent = false;
        prevTokenType = 'value';
        prevTokenVal = '';
        continue;
      }
      // Track nested delimiters & punctuators for accurate regex vs division
      if (ch === 40) { // `(`
        parenCtrlStack.push(prevWasControlKw);
        canStartRegex = true;
        prevTokenVal = '(';
      } else if (ch === 41) { // `)`
        canStartRegex = Boolean(parenCtrlStack.length > 0 ? parenCtrlStack.pop() : false);
        prevTokenVal = ')';
      } else if (ch === 123) { // `{`
        braceBlockStack.push(isBraceBlockStart(p));
        canStartRegex = true;
        prevTokenVal = '{';
      } else if (ch === 125) { // `}`
        canStartRegex = Boolean(braceBlockStack.length > 0 ? braceBlockStack.pop() : false);
        prevTokenVal = '}';
      } else if (ch === 93) { // `]`
        canStartRegex = false;
        prevTokenVal = ']';
      } else if (ch === 46) { // `.`
        prevWasDot = true;
        canStartRegex = false;
        prevWasControlKw = false;
        prevWasClassKw = false;
        prevWasClassHeaderIdent = false;
        prevTokenType = 'punct';
        prevTokenVal = '.';
        p++;
        continue;
      } else if (ch === 63 && p + 1 < len && src.charCodeAt(p + 1) === 46) { // `?.`
        prevWasDot = true;
        canStartRegex = false;
        prevWasControlKw = false;
        prevWasClassKw = false;
        prevWasClassHeaderIdent = false;
        prevTokenType = 'punct';
        prevTokenVal = '?.';
        p += 2;
        continue;
      } else if ((ch === 43 || ch === 45) && p + 1 < len && src.charCodeAt(p + 1) === ch) { // `++` / `--`
        canStartRegex = false;
        prevWasDot = false;
        prevWasControlKw = false;
        prevWasClassKw = false;
        prevWasClassHeaderIdent = false;
        prevTokenType = 'punct';
        prevTokenVal = ch === 43 ? '++' : '--';
        p += 2;
        continue;
      } else if (ch === 33) { // `!` (postfix non-null if !canStartRegex)
        prevTokenVal = '!';
        // Leave canStartRegex unchanged: prefix `!` keeps true, postfix `!` keeps false
      } else {
        canStartRegex = true;
        prevTokenVal = src[p];
      }
      prevWasDot = false;
      prevWasControlKw = false;
      prevWasClassKw = false;
      prevWasClassHeaderIdent = false;
      prevTokenType = 'punct';
      p++;
    }
    return -1;
  } finally {
    state.depth--;
  }
}

/**
 * Check whether `src` at `pos` begins a JSX closing tag matching `tagName`
 * (allowing optional whitespace/comments around the tag name, e.g. `</div >` or `< /div >`).
 * @param {string} src
 * @param {number} pos
 * @param {string} tagName
 * @returns {boolean}
 */
function matchesJsxCloseTag(src, pos, tagName) {
  const len = src.length;
  if (pos >= len || src.charCodeAt(pos) !== 60) return false;
  let q = skipWsAndComments(src, pos + 1);
  if (q >= len || src.charCodeAt(q) !== 47) return false;
  q = skipWsAndComments(src, q + 1);
  if (!src.startsWith(tagName, q)) return false;
  q += tagName.length;
  if (q < len && isJsxNamePart(src.charCodeAt(q))) return false;
  q = skipWsAndComments(src, q);
  return q < len && src.charCodeAt(q) === 62;
}

const STATEMENT_START_KEYWORDS = new Set([
  'export', 'import', 'const', 'let', 'var', 'function', 'class',
  'interface', 'type', 'enum', 'return', 'if', 'for', 'while', 'switch', 'try',
]);

function countNewlines(src, start = 0, end = src.length) {
  let n = 0;
  for (let i = start; i < end; i++) {
    if (src.charCodeAt(i) === 10) n++;
  }
  return n;
}

function isStatementStartKeywordAt(src, pos) {
  const len = src.length;
  if (pos >= len || !isIdentStart(src.charCodeAt(pos))) return false;
  let wEnd = pos + 1;
  while (wEnd < len && isIdentPart(src.charCodeAt(wEnd))) wEnd++;
  const word = src.slice(pos, wEnd);
  if (!STATEMENT_START_KEYWORDS.has(word)) return false;
  if (wEnd >= len) return false;
  const after = src.charCodeAt(wEnd);
  return isWhitespace(after) || after === 40 || after === 123 || after === 42 || after === 34 || after === 39;
}

/**
 * Returns true if a matching `</tagName>` closing tag appears on the remainder of the current
 * line (starting at `fromPos`) outside balanced `{...}` expression containers and quoted literals.
 * Prevents JSX text containing `//` (e.g. `<code>(x) => x // comment</code>`) from being skipped
 * as a JS line comment during generic-vs-JSX disambiguation.
 * @param {string} src
 * @param {number} fromPos
 * @param {string} tagName
 * @param {ScanState} [state]
 * @returns {boolean}
 */
function hasJsxCloseTagOnCurrentLine(src, fromPos, tagName, state = createScanState()) {
  const len = src.length;
  let lineEnd = fromPos;
  while (lineEnd < len) {
    const c = src.charCodeAt(lineEnd);
    if (isLineTerminatorCode(c)) break;
    lineEnd++;
  }
  let p = fromPos;
  while (p < lineEnd) {
    const c = src.charCodeAt(p);
    if (c === 123) { // `{`
      const afterBrace = scanBalanced(src, p, 123, 125, state);
      if (afterBrace === -1 || afterBrace > lineEnd) {
        p++;
        continue;
      }
      p = afterBrace;
      continue;
    }
    if (c === 60 && matchesJsxCloseTag(src, p, tagName)) {
      const closeEnd = src.indexOf('>', p) + 1;
      const prevCh = p > 0 ? src.charCodeAt(p - 1) : -1;
      const nextCh = closeEnd < len ? src.charCodeAt(closeEnd) : -1;
      const isQuotedLiteral =
        (prevCh === 39 || prevCh === 34 || prevCh === 96) && nextCh === prevCh;
      if (!isQuotedLiteral) return true;
      p = closeEnd > p ? closeEnd : p + 1;
      continue;
    }
    p++;
  }
  return false;
}

/**
 * Scan forward from `startPos` (inside a candidate `<tagName>...</tagName>` body) to determine
 * whether a matching JSX closing tag `</tagName>` exists at nesting depth 0 before an unmatched `}`.
 * Tracks nested `<tagName ...>` / `</tagName>` pairs, skips balanced `{...}` JSX expression containers,
 * ignores `//` and `/* *\/` comments, single/double quoted strings, and template literals,
 * and bails out cleanly when a JS statement boundary is crossed after an arrow return type.
 * @param {string} src
 * @param {number} startPos
 * @param {string} tagName
 * @param {{ checkStmtBoundary?: boolean, state?: ScanState }} [options]
 * @returns {boolean}
 */
function hasMatchingJsxCloseTag(src, startPos, tagName, options = {}) {
  const checkStmtBoundary = Boolean(options.checkStmtBoundary);
  const state = options.state ?? createScanState();
  const len = src.length;
  let k = startPos;
  let tagDepth = 1;
  let hasBodyToken = false;
  let sawNewlineAfterToken = false;

  while (k < len) {
    const ch = src.charCodeAt(k);
    if (isWhitespace(ch)) {
      if (isLineTerminatorCode(ch) && hasBodyToken && tagDepth === 1) {
        sawNewlineAfterToken = true;
      }
      k++;
      continue;
    }
    // Skip `//` line comments (avoiding URL schemes like `http://` and single-line JSX text before `</tagName>`)
    if (ch === 47 && k + 1 < len && src.charCodeAt(k + 1) === 47) {
      const prevCh = k > 0 ? src.charCodeAt(k - 1) : -1;
      if (prevCh !== 58 && !hasJsxCloseTagOnCurrentLine(src, k + 2, tagName, state)) { // not `://` or JSX text
        k += 2;
        while (k < len && !isLineTerminatorCode(src.charCodeAt(k))) k++;
        if (hasBodyToken && tagDepth === 1) sawNewlineAfterToken = true;
        continue;
      }
      hasBodyToken = true;
      sawNewlineAfterToken = false;
      k += 2;
      continue;
    }
    // Skip `/* ... */` block comments when properly closed
    if (ch === 47 && k + 1 < len && src.charCodeAt(k + 1) === 42) {
      const closeComment = src.indexOf('*/', k + 2);
      if (closeComment !== -1) {
        if (hasBodyToken && tagDepth === 1 && /[\n\r\u2028\u2029]/.test(src.slice(k, closeComment + 2))) {
          sawNewlineAfterToken = true;
        }
        k = closeComment + 2;
        continue;
      }
    }
    // Skip single/double quoted strings (preserving apostrophes like `it's` in JSX text)
    if (ch === 34 || ch === 39) {
      const prevCh = k > 0 ? src.charCodeAt(k - 1) : -1;
      if (!isIdentPart(prevCh)) {
        let s = k + 1;
        let closed = false;
        while (s < len) {
          const sc = src.charCodeAt(s);
          if (sc === 92) { // `\`
            s += 2;
            continue;
          }
          if (sc === ch) {
            closed = true;
            s++;
            break;
          }
          if (sc === 10 || sc === 13) break;
          s++;
        }
        if (closed) {
          hasBodyToken = true;
          sawNewlineAfterToken = false;
          k = s;
          continue;
        }
      }
    }
    // Skip balanced template literals `` `...` ``
    if (ch === 96) {
      const afterTpl = skipTemplateLiteral(src, k, state);
      if (afterTpl > k + 1 && src.charCodeAt(afterTpl - 1) === 96) {
        hasBodyToken = true;
        sawNewlineAfterToken = false;
        k = afterTpl;
        continue;
      }
    }
    if (checkStmtBoundary && tagDepth === 1) {
      if (ch === 59) { // `;`
        const afterSemi = skipWsAndComments(src, k + 1);
        if (afterSemi >= len || isStatementStartKeywordAt(src, afterSemi)) {
          return false;
        }
        const between = src.slice(k + 1, afterSemi);
        if (/[\n\r\u2028\u2029]/.test(between) && !matchesJsxCloseTag(src, afterSemi, tagName)) {
          return false;
        }
      } else if (sawNewlineAfterToken && isStatementStartKeywordAt(src, k)) {
        return false;
      }
    }
    if (ch === 123) { // `{` — balanced JSX expression container
      const afterBrace = scanBalanced(src, k, 123, 125, state);
      if (afterBrace === -1) return false;
      hasBodyToken = true;
      sawNewlineAfterToken = false;
      k = afterBrace;
      continue;
    }
    if (ch === 125) { // unmatched `}` — invalid in JSX text, means we exited an enclosing JS block
      return false;
    }
    if (ch === 60) { // `<`
      if (matchesJsxCloseTag(src, k, tagName)) {
        // Compute end of closing tag to ignore quoted literal strings like `'</Box>'`
        const closeEnd = src.indexOf('>', k) + 1;
        const prevCh = k > 0 ? src.charCodeAt(k - 1) : -1;
        const nextCh = closeEnd < len ? src.charCodeAt(closeEnd) : -1;
        const isQuotedLiteral =
          (prevCh === 39 || prevCh === 34 || prevCh === 96) && nextCh === prevCh;
        if (!isQuotedLiteral) {
          tagDepth--;
          if (tagDepth === 0) return true;
        }
        k = closeEnd > k ? closeEnd : k + 1;
        continue;
      }
      // Check for nested opening `<tagName ...>` (skipping self-closing `<tagName ... />`)
      const afterLt = skipWsAndComments(src, k + 1);
      if (src.startsWith(tagName, afterLt)) {
        const nameEnd = afterLt + tagName.length;
        const afterName = nameEnd < len ? src.charCodeAt(nameEnd) : -1;
        if (afterName !== -1 && !isJsxNamePart(afterName) && afterName !== 46) {
          let p = nameEnd;
          let closedOpen = false;
          let selfClosing = false;
          let lastNonWs = -1;
          while (p < len) {
            const c = src.charCodeAt(p);
            if (isWhitespace(c)) { p++; continue; }
            if (c === 34 || c === 39) {
              const closeQ = src.indexOf(src[p], p + 1);
              if (closeQ === -1) break;
              p = closeQ + 1;
              lastNonWs = c;
              continue;
            }
            if (c === 123) {
              const afterExpr = scanBalanced(src, p, 123, 125, state);
              if (afterExpr === -1) break;
              p = afterExpr;
              lastNonWs = 125;
              continue;
            }
            if (c === 60 && p === skipWsAndComments(src, nameEnd)) {
              const afterArgs = scanBalanced(src, p, 60, 62, state);
              if (afterArgs === -1) break;
              p = afterArgs;
              lastNonWs = 62;
              continue;
            }
            if (c === 62) { // `>`
              closedOpen = true;
              selfClosing = lastNonWs === 47;
              p++;
              break;
            }
            if (c === 59 || c === 125) break; // not a valid JSX opening tag
            lastNonWs = c;
            p++;
          }
          if (closedOpen) {
            if (!selfClosing) tagDepth++;
            hasBodyToken = true;
            sawNewlineAfterToken = false;
            k = p;
            continue;
          }
        }
      }
    }
    hasBodyToken = true;
    sawNewlineAfterToken = false;
    k++;
  }
  return false;
}

/**
 * Bounded, memoized lookahead determining whether `<` at `ltPos` (in an expression-start position)
 * begins a TypeScript generic parameter list (`<T,>(x: T) => ...`, `<T extends Foo>(...) => ...`,
 * `<T = any>(...) => ...`, `<const T>(...) => ...`, generic method `<T>(...) { ... }` in method-name
 * position, or type-level `<T>(x: T) => R`) rather than a JSX element (`<div>...</div>`, `<NcButton />`).
 * @param {string} src
 * @param {number} ltPos
 * @param {{ allowMethodDef?: boolean }} [options]
 * @param {ScanState} [state]
 * @returns {boolean}
 */
function isTsGenericTypeParams(src, ltPos, options = {}, state = createScanState()) {
  const allowMethodDef = Boolean(options.allowMethodDef);
  const cacheKey = `${ltPos}:${allowMethodDef ? 1 : 0}`;
  const cached = state.genericCache.get(cacheKey);
  if (cached !== undefined) return cached;
  checkScanDepth(src, ltPos, state);
  state.depth++;
  let result = false;
  try {
    result = isTsGenericTypeParamsUncached(src, ltPos, allowMethodDef, state);
  } finally {
    state.depth--;
  }
  state.genericCache.set(cacheKey, result);
  return result;
}

/**
 * @param {string} src
 * @param {number} ltPos
 * @param {boolean} allowMethodDef
 * @param {ScanState} state
 * @returns {boolean}
 */
function isTsGenericTypeParamsUncached(src, ltPos, allowMethodDef, state) {
  const len = src.length;
  let p = skipWsAndComments(src, ltPos + 1);
  if (p >= len) return false;

  // `<>` is always a JSX Fragment, never a TS generic
  if (src.charCodeAt(p) === 62) return false;

  let paramCount = 0;
  let hasTsMarker = false; // trailing comma, multiple params, `extends`, `=`, or `const`/`in`/`out`
  let hasStrongTsMarker = false; // markers that cannot arise from `<in|out|const attr[=val]>` JSX tags
  let usedModifierOnFirst = false;
  let origFirstIdent = '';
  let singleIdent = '';

  while (p < len) {
    p = skipWsAndComments(src, p);
    if (p >= len) return false;

    // Closing `>` after trailing comma (`<T,>`)
    if (src.charCodeAt(p) === 62) {
      if (paramCount === 0) return false;
      p++;
      break;
    }

    // Read identifier (or `const` / `in` / `out` modifier)
    if (!isIdentStart(src.charCodeAt(p))) return false;
    const idStart = p;
    p++;
    while (p < len && isIdentPart(src.charCodeAt(p))) p++;
    let ident = src.slice(idStart, p);
    if (paramCount === 0) origFirstIdent = ident;

    // Dotted `<Ctx.Provider>` or hyphenated `<my-el>` is ALWAYS JSX
    if (p < len && (src.charCodeAt(p) === 46 || src.charCodeAt(p) === 45 || src.charCodeAt(p) === 58)) {
      return false;
    }

    // Handle TS 4.7+/5.0+ type parameter modifiers (including combinations like `in out T`, `const out T`, `const in out T`)
    const seenMods = new Set();
    while ((ident === 'const' || ident === 'in' || ident === 'out') && !seenMods.has(ident)) {
      const afterMod = skipWsAndComments(src, p);
      if (afterMod >= len || !isIdentStart(src.charCodeAt(afterMod))) break;
      const nextIdStart = afterMod;
      let q = afterMod + 1;
      while (q < len && isIdentPart(src.charCodeAt(q))) q++;
      const nextWord = src.slice(nextIdStart, q);
      // Only treat as modifier if next word is NOT followed by `/>` or `extends`
      const afterNext = skipWsAndComments(src, q);
      if (nextWord === 'extends' || afterNext >= len) break;
      const c = src.charCodeAt(afterNext);
      if (c === 44 || c === 62 || c === 61 || isIdentStart(c)) {
        seenMods.add(ident);
        hasTsMarker = true;
        if (paramCount === 0) usedModifierOnFirst = true;
        ident = nextWord;
        p = q;
      } else {
        break;
      }
    }

    paramCount++;
    if (paramCount === 1) singleIdent = ident;
    else {
      hasTsMarker = true;
      hasStrongTsMarker = true;
    }

    p = skipWsAndComments(src, p);
    if (p >= len) return false;

    // Self-closing `/>` -> definitely JSX
    if (src.charCodeAt(p) === 47) return false;

    // Optional `extends ConstraintType`
    if (src.startsWith('extends', p) && (p + 7 >= len || !isIdentPart(src.charCodeAt(p + 7)))) {
      const afterExt = skipWsAndComments(src, p + 7);
      // `<Comp extends />` or `<Comp extends="x">` or `<Comp extends>` is JSX boolean/attr
      if (afterExt >= len) return false;
      const extChar = src.charCodeAt(afterExt);
      if (extChar === 62 || extChar === 47 || extChar === 61) return false;
      hasTsMarker = true;
      hasStrongTsMarker = true;
      p = skipTypeExprUntil(src, afterExt, state);
      if (p === -1) return false;
      p = skipWsAndComments(src, p);
    }

    // Optional `= DefaultType`
    if (p < len && src.charCodeAt(p) === 61) {
      hasTsMarker = true;
      if (!(paramCount === 1 && usedModifierOnFirst)) {
        hasStrongTsMarker = true;
      }
      p = skipWsAndComments(src, p + 1);
      p = skipTypeExprUntil(src, p, state);
      if (p === -1) return false;
      p = skipWsAndComments(src, p);
    }

    if (p >= len) return false;
    const sep = src.charCodeAt(p);
    if (sep === 44) { // `,`
      hasTsMarker = true;
      hasStrongTsMarker = true;
      p++;
      continue;
    }
    if (sep === 62) { // `>`
      p++;
      break;
    }
    // Anything else (e.g. another identifier = JSX prop name!) -> JSX!
    return false;
  }

  // `p` is now right after the closing `>` of `<...>`.
  // A TS generic arrow function / function type / generic method MUST be followed by `(...)`.
  const afterGt = skipWsAndComments(src, p);
  if (afterGt >= len || src.charCodeAt(afterGt) !== 40) { // `(`
    return false;
  }

  // A TS function/arrow/method parameter list `(...)` can only begin with `)`, `...`, `{`, `[`, `@`, or an identifier.
  const firstParam = skipWsAndComments(src, afterGt + 1);
  if (firstParam >= len) return false;
  const firstParamCh = src.charCodeAt(firstParam);
  if (
    firstParamCh !== 41 && // `)`
    firstParamCh !== 123 && // `{`
    firstParamCh !== 91 && // `[`
    firstParamCh !== 64 && // `@`
    !isIdentStart(firstParamCh) &&
    !(firstParamCh === 46 && src.startsWith('...', firstParam))
  ) {
    return false;
  }

  const afterParen = scanBalanced(src, afterGt, 40, 41, state);
  if (afterParen === -1) return false;

  let q = skipWsAndComments(src, afterParen);
  let foundFnSignature = false;
  let signatureEnd = -1;
  let matchedViaArrow = false;
  let matchedViaMethodBody = false;

  if (src.startsWith('=>', q)) {
    foundFnSignature = true;
    matchedViaArrow = true;
    signatureEnd = q + 2;
  } else if (allowMethodDef && q < len && src.charCodeAt(q) === 123) {
    // Generic method definition without explicit return type: `delete<T>(id: string) { ... }`
    foundFnSignature = true;
    matchedViaMethodBody = true;
    signatureEnd = q;
  } else if (q < len && src.charCodeAt(q) === 58) {
    // Optional return type annotation `: ReturnType =>`, `: ReturnType {` (method), or `: ReturnType;` (call/method sig)
    q = skipWsAndComments(src, q + 1);
    let angleDepth = 0;
    let parenDepth = 0;
    let braceDepth = 0;
    let bracketDepth = 0;
    let sawTypeToken = false;
    let prevNonWsCode = 58; // `:`
    while (q < len) {
      const ch = src.charCodeAt(q);
      if (isWhitespace(ch)) {
        q++;
        continue;
      }
      if (ch === 34 || ch === 39) {
        sawTypeToken = true;
        prevNonWsCode = ch;
        q = skipString(src, q);
        continue;
      }
      if (ch === 96) {
        sawTypeToken = true;
        prevNonWsCode = ch;
        q = skipTemplateLiteral(src, q, state);
        continue;
      }
      if (ch === 47 && q + 1 < len && (src.charCodeAt(q + 1) === 47 || src.charCodeAt(q + 1) === 42)) {
        q = skipWsAndComments(src, q);
        continue;
      }
      if (angleDepth === 0 && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
        if (src.startsWith('=>', q)) {
          foundFnSignature = true;
          matchedViaArrow = true;
          signatureEnd = q + 2;
          break;
        }
        if (
          allowMethodDef &&
          ch === 123 &&
          sawTypeToken &&
          prevNonWsCode !== 38 && // `&` intersection type literal
          prevNonWsCode !== 124 && // `|` union type literal
          prevNonWsCode !== 58 && // `:`
          prevNonWsCode !== 61 && // `=`
          prevNonWsCode !== 63 // `?`
        ) {
          // Generic method definition with return type: `delete<T>(id: string): Promise<T> { ... }`
          foundFnSignature = true;
          matchedViaMethodBody = true;
          signatureEnd = q;
          break;
        }
        if (ch === 59 || ch === 125) {
          // Call/method signature inside interface/type literal: `<T>(x: T): ReturnType;`
          foundFnSignature = true;
          signatureEnd = q + 1;
          break;
        }
      }
      sawTypeToken = true;
      prevNonWsCode = ch;
      if (ch === 60) angleDepth++;
      else if (ch === 62) {
        if (q > 0 && src.charCodeAt(q - 1) === 61) { // `=>` inside nested fn type
          q++;
          continue;
        }
        if (angleDepth > 0) angleDepth--;
      } else if (ch === 40) parenDepth++;
      else if (ch === 41) { if (parenDepth > 0) parenDepth--; else break; }
      else if (ch === 123) braceDepth++;
      else if (ch === 125) { if (braceDepth > 0) braceDepth--; else break; }
      else if (ch === 91) bracketDepth++;
      else if (ch === 93) { if (bracketDepth > 0) bracketDepth--; else break; }
      q++;
    }
  }

  if (!foundFnSignature) return false;

  // If we have an explicit TS generic marker (`<T,>`, `<T, U>`, `<T extends ...>`, `<T = ...>`, `<const T>`),
  // it is a TS generic arrow/function/method — EXCEPT when the marker came solely from a `const`/`in`/`out`
  // prefix (with or without `=`), which is ambiguous with JSX like `<in x="1">(a) => b</in>` or `<const flag>(a) => b</const>`.
  if (hasTsMarker) {
    if (!hasStrongTsMarker && usedModifierOnFirst && origFirstIdent) {
      if (hasMatchingJsxCloseTag(src, signatureEnd, origFirstIdent, { checkStmtBoundary: matchedViaArrow, state })) {
        return false;
      }
    }
    return true;
  }

  // Single bare `<Ident>(...) { ... }` in method-name position:
  // confirm it is not JSX like `<Tag>(x) {y}</Tag>`.
  if (matchedViaMethodBody) {
    return !hasMatchingJsxCloseTag(src, signatureEnd, singleIdent, { state });
  }

  // Single bare `<Ident>(...) =>` or `<Ident>(...): ReturnType;`:
  // Distinguish type-level `<Box>(x: Box) => Box` (even if `<Box>...</Box>` appears later in the file!)
  // from JSX text like `<code>(a) => a, b</code>`, `<code>(a) => a; b</code>`, `<code>(a) => a = 1</code>`,
  // or `<div>(x) => y</div >`.
  if (!matchedViaArrow) {
    return !hasMatchingJsxCloseTag(src, signatureEnd, singleIdent, { state });
  }

  if (hasMatchingJsxCloseTag(src, signatureEnd, singleIdent, { checkStmtBoundary: true, state })) {
    return false;
  }

  // Scan the immediate return type/body expression after `=>` up to the first statement/type boundary.
  let r = signatureEnd;
  let angleDepth = 0;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let sawNewlineAfterToken = false;
  let hasBodyToken = false;

  while (r < len) {
    const ch = src.charCodeAt(r);
    if (isWhitespace(ch)) {
      if (isLineTerminatorCode(ch) && hasBodyToken && angleDepth === 0 && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
        sawNewlineAfterToken = true;
      }
      r++;
      continue;
    }
    if (ch === 47 && r + 1 < len && (src.charCodeAt(r + 1) === 47 || src.charCodeAt(r + 1) === 42)) {
      if (
        src.charCodeAt(r + 1) === 47 &&
        angleDepth === 0 &&
        parenDepth === 0 &&
        braceDepth === 0 &&
        bracketDepth === 0 &&
        hasJsxCloseTagOnCurrentLine(src, r + 2, singleIdent, state)
      ) {
        hasBodyToken = true;
        sawNewlineAfterToken = false;
        r += 2;
        continue;
      }
      const nextR = skipWsAndComments(src, r);
      if (/[\n\r\u2028\u2029]/.test(src.slice(r, nextR)) && hasBodyToken && angleDepth === 0 && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
        sawNewlineAfterToken = true;
      }
      r = nextR;
      continue;
    }
    if (ch === 34 || ch === 39) {
      hasBodyToken = true;
      sawNewlineAfterToken = false;
      r = skipString(src, r);
      continue;
    }
    if (ch === 96) {
      hasBodyToken = true;
      sawNewlineAfterToken = false;
      r = skipTemplateLiteral(src, r, state);
      continue;
    }

    if (angleDepth === 0 && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      if (ch === 60 && matchesJsxCloseTag(src, r, singleIdent)) {
        return false; // Immediate matching closing tag (`</Tag>` or `</Tag >`) -> JSX!
      }
      if (ch === 59) { // `;`
        const afterSemi = skipWsAndComments(src, r + 1);
        return !matchesJsxCloseTag(src, afterSemi, singleIdent);
      }
      if (ch === 41 || ch === 93 || ch === 125 || ch === 44) {
        return true; // `)`, `]`, `}`, `,` ends TS type expression
      }
      if (ch === 61 && src.charCodeAt(r + 1) !== 62 && src.charCodeAt(r + 1) !== 61) {
        return true; // `=` initializer after TS type annotation
      }
      if (sawNewlineAfterToken && isIdentStart(ch)) {
        let wEnd = r + 1;
        while (wEnd < len && isIdentPart(src.charCodeAt(wEnd))) wEnd++;
        const word = src.slice(r, wEnd);
        if (STATEMENT_START_KEYWORDS.has(word)) {
          return true; // New statement after ASI -> TS generic ended cleanly
        }
      }
    }

    hasBodyToken = true;
    sawNewlineAfterToken = false;

    if (ch === 61 && r + 1 < len && src.charCodeAt(r + 1) === 62) {
      r += 2;
      continue;
    }
    if (ch === 60) angleDepth++;
    else if (ch === 62) { if (angleDepth > 0) angleDepth--; }
    else if (ch === 40) parenDepth++;
    else if (ch === 41) { if (parenDepth > 0) parenDepth--; }
    else if (ch === 123) braceDepth++;
    else if (ch === 125) { if (braceDepth > 0) braceDepth--; }
    else if (ch === 91) bracketDepth++;
    else if (ch === 93) { if (bracketDepth > 0) bracketDepth--; }
    r++;
  }

  return true;
}

/**
 * Advance past a TS type expression inside `<T extends Type = Default>` until top-level `,`, `=`, or `>`.
 * @param {string} src
 * @param {number} p
 * @param {ScanState} [state]
 * @returns {number}
 */
function skipTypeExprUntil(src, p, state = createScanState()) {
  const len = src.length;
  let angle = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  while (p < len) {
    const ch = src.charCodeAt(p);
    if (ch === 34 || ch === 39) {
      p = skipString(src, p);
      continue;
    }
    if (ch === 96) {
      p = skipTemplateLiteral(src, p, state);
      continue;
    }
    if (ch === 47 && p + 1 < len && (src.charCodeAt(p + 1) === 47 || src.charCodeAt(p + 1) === 42)) {
      p = skipWsAndComments(src, p);
      continue;
    }
    // Handle `=>` as an atomic 2-char token BEFORE depth-0 `>` exit checks
    if (ch === 61 && p + 1 < len && src.charCodeAt(p + 1) === 62) {
      p += 2;
      continue;
    }
    if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
      if (ch === 44 || ch === 62) return p; // `,` or `>`
      if (ch === 61) return p; // `=`
      if (ch === 59) return -1; // `;` unexpected
    }
    if (ch === 60) angle++;
    else if (ch === 62) {
      if (p > 0 && src.charCodeAt(p - 1) === 61) {
        p++;
        continue;
      }
      if (angle > 0) angle--;
      else return p;
    } else if (ch === 40) paren++;
    else if (ch === 41) { if (paren > 0) paren--; else return -1; }
    else if (ch === 123) brace++;
    else if (ch === 125) { if (brace > 0) brace--; else return -1; }
    else if (ch === 91) bracket++;
    else if (ch === 93) { if (bracket > 0) bracket--; else return -1; }
    p++;
  }
  return -1;
}

/**
 * Finalize the code of a JSX `{expr}` container for splicing into an `h(...)` argument list or
 * props object. A top-level comma (sequence expression `{a, b}`) is parenthesized so it stays ONE
 * value instead of leaking extra arguments/properties; everything else is emitted unchanged.
 * @param {string} trimmed
 * @param {boolean} endsWithLineComment
 * @param {boolean} hasTopLevelComma
 * @returns {string}
 */
function wrapContainerExpr(trimmed, endsWithLineComment, hasTopLevelComma) {
  const tail = endsWithLineComment ? '\n' : '';
  if (!hasTopLevelComma) return `${trimmed}${tail}`;
  // Spread child `{...a, b}`: keep the spread outside the parentheses
  if (trimmed.startsWith('...')) return `...(${trimmed.slice(3)}${tail})`;
  return `(${trimmed}${tail})`;
}

// ---------------------------------------------------------------------------
// Recursive-Descent TSX/JSX Transformer
// ---------------------------------------------------------------------------

class TsxTransformer {
  /**
   * @param {string} source
   * @param {{ filename?: string, factory?: string, fragmentFactory?: string }} [options]
   */
  constructor(source, options = {}) {
    this.src = source;
    this.len = source.length;
    this.pos = 0;
    this.filename = options.filename ?? 'input.tsx';
    this.factory = options.factory ?? 'h';
    this.fragmentFactory = options.fragmentFactory ?? 'Fragment';
    this.usesH = false;
    this.usesFragment = false;
    this.jsxDepth = 0;
    this.scanState = createScanState(this.filename);
  }

  /**
   * Throw a SyntaxError formatted with `filename:line:col`.
   * @param {string} message
   * @param {number} [offset]
   * @returns {never}
   */
  syntaxError(message, offset = this.pos) {
    const { line, col } = getLineCol(this.src, offset);
    throw new SyntaxError(`${this.filename}:${line}:${col}: ${message}`);
  }

  /**
   * Transform the entire source file.
   * @returns {{ code: string, usesH: boolean, usesFragment: boolean, factory: string, fragmentFactory: string }}
   */
  transformAll() {
    const { code } = this.scanCode(false);
    return {
      code,
      usesH: this.usesH,
      usesFragment: this.usesFragment,
      factory: this.factory,
      fragmentFactory: this.fragmentFactory,
    };
  }

  /**
   * Scan JS/TS code, transforming any encountered JSX elements/fragments.
   * When `stopAtClosingBrace` is true, stops right AFTER consuming the matching `}`
   * at brace depth 0 (used for JSX `{expr}` attribute/child containers).
   * @param {boolean} stopAtClosingBrace
   * @returns {{ code: string, hasTokens: boolean, endsWithLineComment: boolean, hasTopLevelComma: boolean }}
   */
  scanCode(stopAtClosingBrace) {
    const src = this.src;
    const len = this.len;
    let out = '';
    let hasTokens = false;
    let sawLineBreak = false;
    let lastNonWsWasLineComment = false;

    /** @type {{ type: string, value: string, parenWasControl?: boolean, braceWasBlock?: boolean, colonIsLabel?: boolean, isLabelCandidate?: boolean, maybeMethodName?: boolean, isTemplateExprStart?: boolean }} */
    let prev = { type: 'start', value: '' };

    /** @type {Array<{ isControl: boolean, isForHeader: boolean, sawSemi: boolean }>} */
    const parenStack = [];
    /** @type {Array<{ isBlock: boolean, closeIsBlock: boolean, kind: 'block' | 'class' | 'object', parenDepth: number, bracketDepth: number, inCase: boolean, ternaryDepth: number }>} */
    const braceStack = [];
    const rootFrame = {
      isBlock: !stopAtClosingBrace,
      closeIsBlock: !stopAtClosingBrace,
      kind: /** @type {'block'} */ ('block'),
      parenDepth: 0,
      bracketDepth: 0,
      inCase: false,
      ternaryDepth: 0,
    };
    /** @type {Array<{ parenDepth: number, bracketDepth: number }>} */
    const pendingClassHeaders = [];
    /** @type {Array<{ kind: 'function' | 'class', sawParen: boolean, braceDepth: number, parenDepth: number, bracketDepth: number }>} */
    const pendingHeaderStack = [];
    /**
     * Open TS return-type annotations: pushed at the `:` that follows a signature's closing `)`
     * (`f(): T`, `m(): T`, `(): T =>`) and popped at the body `{`, at `;`, or when the enclosing
     * group closes. While one is open at the current depth, a `{` after a type-ending token
     * (`>`, `]`, a literal type, `void`) opens the function body instead of an object literal.
     * @type {Array<{ braceDepth: number, parenDepth: number, bracketDepth: number }>}
     */
    const returnTypeStack = [];
    /** @type {number[]} */
    const templateBraceDepthStack = [];
    let sawTopLevelComma = false;
    let braceDepth = 0;
    let bracketDepth = 0;
    let prevWasFor = false;
    let prevAsyncExprStart = false;

    const currentFrame = () => (braceStack.length > 0 ? braceStack[braceStack.length - 1] : rootFrame);

    const getMatchingPendingHeader = () => {
      if (pendingHeaderStack.length === 0) return null;
      const top = pendingHeaderStack[pendingHeaderStack.length - 1];
      return top.braceDepth === braceDepth &&
        top.parenDepth === parenStack.length &&
        top.bracketDepth === bracketDepth
        ? top
        : null;
    };

    const getMatchingReturnType = () => {
      if (returnTypeStack.length === 0) return null;
      const top = returnTypeStack[returnTypeStack.length - 1];
      return top.braceDepth === braceDepth &&
        top.parenDepth === parenStack.length &&
        top.bracketDepth === bracketDepth
        ? top
        : null;
    };

    const prunePendingHeaders = () => {
      while (returnTypeStack.length > 0) {
        const top = returnTypeStack[returnTypeStack.length - 1];
        if (
          top.braceDepth > braceDepth ||
          top.parenDepth > parenStack.length ||
          top.bracketDepth > bracketDepth
        ) {
          returnTypeStack.pop();
        } else {
          break;
        }
      }
      while (pendingHeaderStack.length > 0) {
        const top = pendingHeaderStack[pendingHeaderStack.length - 1];
        if (
          top.braceDepth > braceDepth ||
          top.parenDepth > parenStack.length ||
          top.bracketDepth > bracketDepth
        ) {
          pendingHeaderStack.pop();
        } else {
          break;
        }
      }
    };

    const canStartExpr = () => {
      if (prev.type === 'start') return true;
      if (prev.type === 'keyword') return prev.value === 'of' || EXPR_START_KEYWORDS.has(prev.value);
      if (prev.type === 'punct') {
        if (prev.value === ')') return Boolean(prev.parenWasControl);
        if (prev.value === '}') return Boolean(prev.braceWasBlock);
        return EXPR_START_PUNCTS.has(prev.value);
      }
      return false;
    };

    const scanTemplateRemainder = () => {
      let chunk = '';
      while (this.pos < len) {
        const ch = src.charCodeAt(this.pos);
        if (ch === 92) { // backslash escape
          chunk += src.slice(this.pos, this.pos + 2);
          this.pos = Math.min(this.pos + 2, len);
          continue;
        }
        if (ch === 96) { // closing backtick
          chunk += '`';
          this.pos++;
          prev = { type: 'template', value: '`' };
          return chunk;
        }
        if (ch === 36 && this.pos + 1 < len && src.charCodeAt(this.pos + 1) === 123) { // `${`
          chunk += '${';
          this.pos += 2;
          templateBraceDepthStack.push(braceDepth);
          braceDepth++;
          prev = { type: 'punct', value: '{', isTemplateExprStart: true };
          return chunk;
        }
        chunk += src[this.pos];
        this.pos++;
      }
      this.syntaxError('Unterminated template literal');
    };

    while (this.pos < len) {
      const startPos = this.pos;
      const ch = src.charCodeAt(this.pos);

      // Whitespace
      if (isWhitespace(ch)) {
        while (this.pos < len && isWhitespace(src.charCodeAt(this.pos))) {
          const wc = src.charCodeAt(this.pos);
          if (isLineTerminatorCode(wc)) sawLineBreak = true;
          this.pos++;
        }
        out += src.slice(startPos, this.pos);
        continue;
      }

      // Hashbang comment `#!...` at start of file
      if (this.pos === 0 && !stopAtClosingBrace && ch === 35 && src.charCodeAt(1) === 33) {
        this.pos += 2;
        while (this.pos < len && !isLineTerminatorCode(src.charCodeAt(this.pos))) {
          this.pos++;
        }
        out += src.slice(startPos, this.pos);
        lastNonWsWasLineComment = true;
        continue;
      }

      // Line or block comment
      if (ch === 47 && this.pos + 1 < len) {
        const next = src.charCodeAt(this.pos + 1);
        if (next === 47) { // //
          this.pos += 2;
          while (this.pos < len && !isLineTerminatorCode(src.charCodeAt(this.pos))) {
            this.pos++;
          }
          out += src.slice(startPos, this.pos);
          lastNonWsWasLineComment = true;
          continue;
        }
        if (next === 42) { // /* ... */
          this.pos += 2;
          let closed = false;
          while (this.pos + 1 < len) {
            const bc = src.charCodeAt(this.pos);
            if (isLineTerminatorCode(bc)) sawLineBreak = true;
            if (bc === 42 && src.charCodeAt(this.pos + 1) === 47) {
              this.pos += 2;
              closed = true;
              break;
            }
            this.pos++;
          }
          if (!closed) {
            this.syntaxError('Unterminated block comment', startPos);
          }
          out += src.slice(startPos, this.pos);
          lastNonWsWasLineComment = false;
          continue;
        }
      }

      // Closing `}` for JSX expression container or template `${...}`
      if (ch === 125) { // `}`
        if (stopAtClosingBrace && braceDepth === 0) {
          this.pos++;
          return { code: out, hasTokens, endsWithLineComment: lastNonWsWasLineComment, hasTopLevelComma: sawTopLevelComma };
        }
        hasTokens = true;
        sawLineBreak = false;
        lastNonWsWasLineComment = false;
        this.pos++;
        out += '}';
        if (
          templateBraceDepthStack.length > 0 &&
          braceDepth === templateBraceDepthStack[templateBraceDepthStack.length - 1] + 1
        ) {
          templateBraceDepthStack.pop();
          braceDepth--;
          out += scanTemplateRemainder();
        } else {
          if (braceDepth > 0) braceDepth--;
          prunePendingHeaders();
          const frame = braceStack.length > 0 ? braceStack.pop() : null;
          const wasBlock = frame ? frame.closeIsBlock : true;
          prev = { type: 'punct', value: '}', braceWasBlock: wasBlock };
        }
        prevWasFor = false;
        prevAsyncExprStart = false;
        continue;
      }

      const tokenHadLeadingLineBreak = sawLineBreak;
      sawLineBreak = false;
      lastNonWsWasLineComment = false;

      // Opening `{`
      if (ch === 123) {
        hasTokens = true;
        const topClass = pendingClassHeaders.length > 0 ? pendingClassHeaders[pendingClassHeaders.length - 1] : null;
        const isClassBody = Boolean(
          topClass &&
          topClass.parenDepth === parenStack.length &&
          topClass.bracketDepth === bracketDepth &&
          (prev.type === 'ident' || (prev.type === 'punct' && (prev.value === ')' || prev.value === '>')))
        );
        if (isClassBody) {
          pendingClassHeaders.pop();
        }
        let isExprBody = false;
        const ph = getMatchingPendingHeader();
        if (ph) {
          const prevIsNonBodyPunct = prev.type === 'punct' && NON_BODY_PREV_PUNCT.has(prev.value);
          if (ph.kind === 'function' && ph.sawParen && !prevIsNonBodyPunct) {
            isExprBody = true;
            pendingHeaderStack.pop();
          } else if (ph.kind === 'class' && !prevIsNonBodyPunct) {
            isExprBody = true;
            pendingHeaderStack.pop();
          }
        }
        let isBlock =
          isClassBody ||
          (prev.type === 'start' && !stopAtClosingBrace) ||
          (prev.type === 'punct' && (
            prev.value === ')' ||
            prev.value === '=>' ||
            prev.value === ';' ||
            prev.value === '}' ||
            (prev.value === ':' && Boolean(prev.colonIsLabel))
          )) ||
          (prev.type === 'keyword' && (prev.value === 'else' || prev.value === 'do')) ||
          (prev.type === 'ident' && !EXPR_START_KEYWORDS.has(prev.value));
        // Function/method body after a return type ending in `>`, `]`, a literal type or `void`
        // (`f(): VNode[] {`, `m(): Promise<T> {`, `f(): 'a' | 'b' {`): a block, never an object literal.
        if (getMatchingReturnType()) {
          if (
            !isBlock &&
            (
              prev.type === 'string' || prev.type === 'number' || prev.type === 'template' ||
              (prev.type === 'punct' && (prev.value === '>' || prev.value === '>>' || prev.value === '>>>' || prev.value === ']')) ||
              (prev.type === 'keyword' && prev.value === 'void')
            )
          ) {
            isBlock = true;
          }
          if (isBlock || isExprBody) returnTypeStack.pop();
        }
        const effectiveIsBlock = isExprBody ? true : isBlock;
        const closeIsBlock = isExprBody ? false : isBlock;
        const kind = isClassBody ? 'class' : (effectiveIsBlock ? 'block' : 'object');
        braceStack.push({
          isBlock: effectiveIsBlock,
          closeIsBlock,
          kind,
          parenDepth: parenStack.length,
          bracketDepth,
          inCase: false,
          ternaryDepth: 0,
        });
        braceDepth++;
        this.pos++;
        out += '{';
        prev = { type: 'punct', value: '{' };
        prevWasFor = false;
        prevAsyncExprStart = false;
        continue;
      }

      // String literal `'...'` or `"..."`
      if (ch === 34 || ch === 39) {
        hasTokens = true;
        const { end, terminated } = scanStringEnd(src, this.pos);
        if (!terminated) {
          this.syntaxError('Unterminated string literal', startPos);
        }
        out += src.slice(startPos, end);
        this.pos = end;
        prev = { type: 'string', value: '' };
        prevAsyncExprStart = false;
        continue;
      }

      // Template literal `` `...` ``
      if (ch === 96) {
        hasTokens = true;
        this.pos++;
        prevAsyncExprStart = false;
        out += '`' + scanTemplateRemainder();
        continue;
      }

      // Regex literal vs division operator `/`
      if (ch === 47 && canStartExpr()) {
        hasTokens = true;
        this.pos++; // skip opening `/`
        let inClass = false;
        let closed = false;
        while (this.pos < len) {
          const rc = src.charCodeAt(this.pos);
          if (rc === 92) { // escape
            if (this.pos + 1 < len && isLineTerminatorCode(src.charCodeAt(this.pos + 1))) break;
            this.pos += 2;
            continue;
          }
          if (isLineTerminatorCode(rc)) break;
          if (rc === 91) inClass = true;
          else if (rc === 93) inClass = false;
          else if (rc === 47 && !inClass) {
            this.pos++;
            while (this.pos < len && isIdentPart(src.charCodeAt(this.pos))) this.pos++;
            closed = true;
            break;
          }
          this.pos++;
        }
        if (!closed) {
          this.syntaxError('Unterminated regular expression literal', startPos);
        }
        out += src.slice(startPos, this.pos);
        prev = { type: 'regex', value: '' };
        prevAsyncExprStart = false;
        continue;
      }

      // Potential JSX element / fragment `<...` (allowing whitespace inside `< >` / `< Tag>`)
      if (ch === 60 && canStartExpr()) {
        const afterLt = skipWsAndComments(src, this.pos + 1);
        const nextChar = afterLt < len ? src.charCodeAt(afterLt) : -1;
        const looksLikeJsxStart = nextChar === 62 || isIdentStart(nextChar); // `<>`, `< >`, or `<Ident`
        const curFrame = currentFrame();
        const allowMethodDef =
          prev.type === 'keyword' &&
          (Boolean(prev.maybeMethodName) || curFrame.kind === 'class' || curFrame.kind === 'object');
        if (looksLikeJsxStart && !isTsGenericTypeParams(src, this.pos, { allowMethodDef }, this.scanState)) {
          hasTokens = true;
          out += this.parseJsxElement();
          prev = { type: 'ident', value: this.factory };
          prevAsyncExprStart = false;
          continue;
        }
      }

      // Number literal
      if ((ch >= 48 && ch <= 57) || (ch === 46 && this.pos + 1 < len && src.charCodeAt(this.pos + 1) >= 48 && src.charCodeAt(this.pos + 1) <= 57)) {
        hasTokens = true;
        const nextCh = this.pos + 1 < len ? src.charCodeAt(this.pos + 1) : -1;
        const isNonDecimal =
          ch === 48 &&
          (nextCh === 120 || nextCh === 88 || nextCh === 98 || nextCh === 66 || nextCh === 111 || nextCh === 79);
        this.pos++;
        while (this.pos < len) {
          const nc = src.charCodeAt(this.pos);
          if (isIdentPart(nc) || nc === 46) {
            // Handle scientific notation exponent sign (e.g. `1e-5`) ONLY on decimal literals (never 0x1e+...)
            if (
              !isNonDecimal &&
              (nc === 101 || nc === 69) &&
              (src.charCodeAt(this.pos + 1) === 43 || src.charCodeAt(this.pos + 1) === 45)
            ) {
              this.pos += 2;
              continue;
            }
            this.pos++;
          } else {
            break;
          }
        }
        out += src.slice(startPos, this.pos);
        prev = { type: 'number', value: '' };
        prevAsyncExprStart = false;
        continue;
      }

      // Identifier or keyword
      if (isIdentStart(ch)) {
        hasTokens = true;
        this.pos++;
        while (this.pos < len && isIdentPart(src.charCodeAt(this.pos))) this.pos++;
        const word = src.slice(startPos, this.pos);
        out += word;
        const isPropAccess = prev.type === 'punct' && (prev.value === '.' || prev.value === '?.');
        const topParen = parenStack.length > 0 ? parenStack[parenStack.length - 1] : null;
        const frame = currentFrame();
        const atFrameTop = parenStack.length === frame.parenDepth && bracketDepth === frame.bracketDepth;
        const nextNonWsIdx = skipWsAndComments(src, this.pos);
        const nextNonWsCode = nextNonWsIdx < len ? src.charCodeAt(nextNonWsIdx) : -1;

        const isContextualOf =
          !isPropAccess &&
          word === 'of' &&
          Boolean(topParen && topParen.isForHeader && !topParen.sawSemi && isForOfLhsPrev(prev));
        if (!isPropAccess && word === 'for') {
          prevWasFor = true;
        } else if (!isPropAccess && word === 'await' && prevWasFor) {
          prevWasFor = true;
        } else {
          prevWasFor = false;
        }

        if (!isPropAccess && RETURN_TYPE_END_KEYWORDS.has(word) && getMatchingReturnType()) {
          returnTypeStack.pop();
        }

        // Detect `class` declaration/expression headers so class bodies track member-name position
        if (!isPropAccess && word === 'class' && (nextNonWsCode === 123 || isIdentStart(nextNonWsCode))) {
          pendingClassHeaders.push({ parenDepth: parenStack.length, bracketDepth });
        }

        // Track function/class expressions so their closing `}` sets `braceWasBlock: false`
        const inObjectLiteral = frame.kind === 'object' && atFrameTop;
        if (!isPropAccess && word === 'async') {
          prevAsyncExprStart = isExprBeforeFnOrClass(prev, stopAtClosingBrace, inObjectLiteral);
        } else if (!isPropAccess && word === 'function') {
          const isFnExpr =
            prev.type === 'ident' && prev.value === 'async' && !tokenHadLeadingLineBreak
              ? prevAsyncExprStart
              : isExprBeforeFnOrClass(prev, stopAtClosingBrace, inObjectLiteral);
          if (isFnExpr) {
            pendingHeaderStack.push({
              kind: 'function',
              sawParen: false,
              braceDepth,
              parenDepth: parenStack.length,
              bracketDepth,
            });
          }
          prevAsyncExprStart = false;
        } else if (!isPropAccess && word === 'class') {
          if (isExprBeforeFnOrClass(prev, stopAtClosingBrace, inObjectLiteral)) {
            pendingHeaderStack.push({
              kind: 'class',
              sawParen: false,
              braceDepth,
              parenDepth: parenStack.length,
              bracketDepth,
            });
          }
          prevAsyncExprStart = false;
        } else {
          prevAsyncExprStart = false;
        }

        // Detect keyword used as a class/object method or property name (e.g. `delete<T>(...) {}`, `async delete<T>(...) {}`)
        const isAfterMemberModifier =
          !isPropAccess &&
          !tokenHadLeadingLineBreak &&
          prev.type === 'ident' &&
          METHOD_MODIFIER_KEYWORDS.has(prev.value);
        const isMemberDeclPos =
          !isPropAccess &&
          atFrameTop &&
          (
            (frame.kind === 'class' && (
              (prev.type === 'punct' && (prev.value === '{' || prev.value === ';' || prev.value === '}' || prev.value === '*' || prev.value === ')')) ||
              isAfterMemberModifier ||
              (tokenHadLeadingLineBreak && (prev.type === 'ident' || prev.type === 'number' || prev.type === 'string' || prev.type === 'template' || prev.type === 'regex' || prev.type === 'postfix-bang' || (prev.type === 'punct' && prev.value === ']')))
            )) ||
            (frame.kind === 'object' && (
              (prev.type === 'punct' && (prev.value === '{' || prev.value === ',' || prev.value === ';' || prev.value === '*')) ||
              isAfterMemberModifier
            ))
          );
        const followedByMemberSyntax =
          nextNonWsCode === 60 || // `<` generic method
          nextNonWsCode === 40 || // `(` method
          nextNonWsCode === 58 || // `:` prop / type
          nextNonWsCode === 63 || // `?` optional member
          nextNonWsCode === 33 || // `!` definite assignment
          nextNonWsCode === 61 || // `=` class field
          nextNonWsCode === 59;   // `;` field decl
        const isMethodOrMemberName =
          (isMemberDeclPos && followedByMemberSyntax) ||
          (isAfterMemberModifier && (
            nextNonWsCode === 60 ||
            nextNonWsCode === 40 ||
            (word !== 'in' && word !== 'instanceof' && word !== 'extends')
          ));

        const isAtStatementStart =
          !isPropAccess &&
          frame.isBlock &&
          frame.kind !== 'class' &&
          atFrameTop &&
          frame.ternaryDepth === 0 &&
          (
            prev.type === 'start' ||
            (prev.type === 'punct' && (
              prev.value === ';' ||
              prev.value === '{' ||
              (prev.value === '}' && Boolean(prev.braceWasBlock)) ||
              (prev.value === ')' && Boolean(prev.parenWasControl)) ||
              (prev.value === ':' && Boolean(prev.colonIsLabel))
            )) ||
            (prev.type === 'keyword' && (prev.value === 'else' || prev.value === 'do')) ||
            (tokenHadLeadingLineBreak && (
              (prev.type === 'ident' && !DECL_KEYWORDS.has(prev.value)) ||
              prev.type === 'number' ||
              prev.type === 'string' ||
              prev.type === 'template' ||
              prev.type === 'regex' ||
              prev.type === 'postfix-bang' ||
              (prev.type === 'punct' && (prev.value === ')' || prev.value === ']' || prev.value === '++' || prev.value === '--'))
            ))
          );

        if (!isPropAccess && !isMethodOrMemberName && word === 'case' && frame.isBlock && atFrameTop) {
          frame.inCase = true;
        }

        if (
          !isMethodOrMemberName &&
          (isContextualOf || (!isPropAccess && (EXPR_START_KEYWORDS.has(word) || CONTROL_PAREN_KEYWORDS.has(word))))
        ) {
          prev = { type: 'keyword', value: word, maybeMethodName: isMemberDeclPos };
        } else {
          prev = {
            type: 'ident',
            value: word,
            isLabelCandidate: isAtStatementStart && !DECL_KEYWORDS.has(word),
          };
        }
        continue;
      }

      // Multi-character punctuators
      hasTokens = true;
      let matchedPunct = '';
      for (let i = 0; i < MULTI_PUNCTS.length; i++) {
        const p = MULTI_PUNCTS[i];
        if (src.startsWith(p, this.pos)) {
          matchedPunct = p;
          break;
        }
      }
      if (matchedPunct) {
        this.pos += matchedPunct.length;
        out += matchedPunct;
        prevWasFor = false;
        prevAsyncExprStart = false;
        prev = { type: 'punct', value: matchedPunct };
        continue;
      }

      // Single-character punctuator
      const single = src[this.pos++];
      out += single;
      prevAsyncExprStart = false;
      const frame = currentFrame();
      const atFrameTop = parenStack.length === frame.parenDepth && bracketDepth === frame.bracketDepth;
      if (single === '(') {
        const isControl = prevWasFor || (prev.type === 'keyword' && CONTROL_PAREN_KEYWORDS.has(prev.value));
        parenStack.push({ isControl, isForHeader: prevWasFor, sawSemi: false });
        prevWasFor = false;
        prev = { type: 'punct', value: '(' };
      } else if (single === ')') {
        const parenFrame = parenStack.length > 0 ? parenStack.pop() : null;
        prunePendingHeaders();
        const ph = getMatchingPendingHeader();
        if (ph && ph.kind === 'function' && !ph.sawParen) {
          ph.sawParen = true;
        }
        prevWasFor = false;
        prev = { type: 'punct', value: ')', parenWasControl: Boolean(parenFrame?.isControl) };
      } else if (single === '[') {
        bracketDepth++;
        prevWasFor = false;
        prev = { type: 'punct', value: '[' };
      } else if (single === ']') {
        if (bracketDepth > 0) bracketDepth--;
        prunePendingHeaders();
        prevWasFor = false;
        prev = { type: 'punct', value: ']' };
      } else if (single === '?') {
        if (atFrameTop && this.pos < len && src.charCodeAt(this.pos) !== 58) { // ignore TS optional `?:`
          frame.ternaryDepth++;
        }
        prevWasFor = false;
        prev = { type: 'punct', value: '?' };
      } else if (single === ':') {
        const ph = getMatchingPendingHeader();
        if (
          ph &&
          prev.type === 'ident' &&
          ((ph.kind === 'class' && prev.value === 'class') ||
            (ph.kind === 'function' && !ph.sawParen && prev.value === 'function'))
        ) {
          pendingHeaderStack.pop();
        }
        let colonIsLabel = false;
        if (atFrameTop) {
          if (frame.ternaryDepth > 0) {
            frame.ternaryDepth--;
          } else if (frame.isBlock && frame.kind !== 'class') {
            if (frame.inCase) {
              frame.inCase = false;
              colonIsLabel = true;
            } else if ((prev.type === 'keyword' && prev.value === 'default') || Boolean(prev.isLabelCandidate)) {
              colonIsLabel = true;
            }
          }
        }
        if (
          !colonIsLabel &&
          prev.type === 'punct' && prev.value === ')' && !prev.parenWasControl &&
          !getMatchingReturnType()
        ) {
          returnTypeStack.push({ braceDepth, parenDepth: parenStack.length, bracketDepth });
        }
        prevWasFor = false;
        prev = { type: 'punct', value: ':', colonIsLabel };
      } else if (single === '!') {
        prevWasFor = false;
        // Distinguish TypeScript postfix non-null assertion (`o.fn!<T>(1)`, `a! < b`, `a! / b`)
        // from prefix logical NOT (`!x`, `!/re/.test(s)`, `!<Comp />`).
        if (!tokenHadLeadingLineBreak && !canStartExpr()) {
          prev = { type: 'postfix-bang', value: '!' };
        } else {
          prev = { type: 'punct', value: '!' };
        }
      } else {
        if (single === ';') {
          if (parenStack.length > 0 && parenStack[parenStack.length - 1].isForHeader) {
            parenStack[parenStack.length - 1].sawSemi = true;
          }
          if (atFrameTop) {
            frame.ternaryDepth = 0;
            frame.inCase = false;
          }
          if (getMatchingPendingHeader()) {
            pendingHeaderStack.pop();
          }
          if (getMatchingReturnType()) {
            returnTypeStack.pop();
          }
        } else if (single === ',') {
          if (stopAtClosingBrace && braceDepth === 0 && parenStack.length === 0 && bracketDepth === 0) {
            sawTopLevelComma = true;
          }
          const ph = getMatchingPendingHeader();
          if (
            ph &&
            prev.type === 'ident' &&
            ((ph.kind === 'class' && prev.value === 'class') ||
              (ph.kind === 'function' && !ph.sawParen && prev.value === 'function'))
          ) {
            pendingHeaderStack.pop();
          }
        }
        prevWasFor = false;
        prev = { type: 'punct', value: single };
      }
    }

    if (stopAtClosingBrace) {
      this.syntaxError('Unterminated JSX expression container `{...}`');
    }
    return { code: out, hasTokens, endsWithLineComment: lastNonWsWasLineComment, hasTopLevelComma: sawTopLevelComma };
  }

  /** Skip whitespace and JS comments inside a JSX opening tag. */
  skipTagWs() {
    this.pos = skipWsAndComments(this.src, this.pos);
  }

  /**
   * Parse a JSX tag name (`div`, `custom-el`, `NcButton`, `Ctx.Provider`, `a.b.c`).
   * @returns {string}
   */
  parseJsxTagName() {
    const start = this.pos;
    if (this.pos >= this.len || !isIdentStart(this.src.charCodeAt(this.pos))) {
      this.syntaxError('Expected JSX tag name');
    }
    this.pos++;
    while (this.pos < this.len && isJsxNamePart(this.src.charCodeAt(this.pos))) {
      this.pos++;
    }
    // Support member expressions (`Ctx.Provider`, `UI.Button.Group`)
    while (this.pos < this.len && this.src.charCodeAt(this.pos) === 46) { // `.`
      this.pos++;
      if (this.pos >= this.len || !isIdentStart(this.src.charCodeAt(this.pos))) {
        this.syntaxError('Expected identifier after `.` in JSX tag name');
      }
      this.pos++;
      while (this.pos < this.len && isIdentPart(this.src.charCodeAt(this.pos))) {
        this.pos++;
      }
    }
    return this.src.slice(start, this.pos);
  }

  /**
   * Parse a JSX element or fragment (`<>...</>` or `<Tag ...>...</Tag>` or `<Tag ... />`),
   * preserving exact newline counts & line alignment for multiline JSX elements.
   * @returns {string}
   */
  parseJsxElement() {
    const openPos = this.pos;
    if (this.jsxDepth >= MAX_JSX_DEPTH || this.scanState.depth >= MAX_JSX_DEPTH) {
      this.syntaxError(`JSX is nested too deeply (more than ${MAX_JSX_DEPTH} levels)`, openPos);
    }
    this.jsxDepth++;
    this.scanState.depth++;
    try {
      this.pos++; // consume `<`
      this.skipTagWs(); // allow whitespace/comments in `< >` and `< Tag>`

      const formatChildren = (header, children, endPos) => {
        let out = header;
        let emittedNl = countNewlines(out);
        for (let i = 0; i < children.length; i++) {
          const child = children[i];
          const wantedNl = countNewlines(this.src, openPos, child.pos);
          if (wantedNl > emittedNl) {
            out += ',' + '\n'.repeat(wantedNl - emittedNl) + child.code;
            emittedNl = wantedNl + countNewlines(child.code);
          } else {
            out += ', ' + child.code;
            emittedNl += countNewlines(child.code);
          }
        }
        const totalWanted = countNewlines(this.src, openPos, endPos);
        if (totalWanted > emittedNl) {
          out += '\n'.repeat(totalWanted - emittedNl);
        }
        return `${out})`;
      };

      // Fragment shorthand `<>...</>` or `< >...</>`
      if (this.pos < this.len && this.src.charCodeAt(this.pos) === 62) {
        this.pos++; // consume `>`
        this.usesH = true;
        this.usesFragment = true;
        const children = this.parseJsxChildren('', openPos);
        return formatChildren(`${this.factory}(${this.fragmentFactory}, null`, children, this.pos);
      }

      const tagName = this.parseJsxTagName();

      // Optional TS generic type arguments on component tag: `<NcTable<Order> ... />` or `<NcTable <Order> ... />`
      const peekTypeArgs = skipWsAndComments(this.src, this.pos);
      if (peekTypeArgs < this.len && this.src.charCodeAt(peekTypeArgs) === 60) {
        const afterTypeArgs = scanBalanced(this.src, peekTypeArgs, 60, 62, this.scanState);
        if (afterTypeArgs === -1) {
          this.syntaxError(`Unterminated type arguments on <${tagName}>`, peekTypeArgs);
        }
        this.pos = afterTypeArgs;
      }

      const { propsCode, selfClosing } = this.parseJsxAttributes(tagName, openPos);

      this.usesH = true;
      const isIntrinsic =
        tagName.includes(':') ||
        tagName.includes('-') ||
        (!tagName.includes('.') &&
          tagName.charCodeAt(0) >= 97 &&
          tagName.charCodeAt(0) <= 122);
      const tagExpr = isIntrinsic ? JSON.stringify(tagName) : tagName;

      if (selfClosing) {
        let out = `${this.factory}(${tagExpr}, ${propsCode}`;
        const totalWanted = countNewlines(this.src, openPos, this.pos);
        const emittedNl = countNewlines(out);
        if (totalWanted > emittedNl) {
          out += '\n'.repeat(totalWanted - emittedNl);
        }
        return `${out})`;
      }

      const children = this.parseJsxChildren(tagName, openPos);
      return formatChildren(`${this.factory}(${tagExpr}, ${propsCode}`, children, this.pos);
    } finally {
      this.jsxDepth--;
      this.scanState.depth--;
    }
  }

  /**
   * Parse JSX opening tag attributes until `>` or `/>`.
   * @param {string} tagName
   * @param {number} openPos
   * @returns {{ propsCode: string, selfClosing: boolean }}
   */
  parseJsxAttributes(tagName, openPos) {
    /** @type {Array<{ kind: 'prop', name: string, value: string, pos: number, valuePos: number } | { kind: 'spread', expr: string, pos: number }>} */
    const entries = [];
    let hasSpread = false;

    while (this.pos < this.len) {
      this.skipTagWs();
      if (this.pos >= this.len) {
        this.syntaxError(`Unterminated opening tag <${tagName}>`, openPos);
      }

      const ch = this.src.charCodeAt(this.pos);

      // End of opening tag `>`
      if (ch === 62) {
        const endPos = this.pos;
        this.pos++;
        return { propsCode: this.emitProps(entries, hasSpread, openPos, endPos), selfClosing: false };
      }

      // Self-closing `/>`
      if (ch === 47) {
        if (this.pos + 1 < this.len && this.src.charCodeAt(this.pos + 1) === 62) {
          const endPos = this.pos;
          this.pos += 2;
          return { propsCode: this.emitProps(entries, hasSpread, openPos, endPos), selfClosing: true };
        }
        this.syntaxError(`Unexpected '/' in opening tag <${tagName}>`);
      }

      // Spread attribute `{...expr}`
      if (ch === 123) {
        const braceStart = this.pos;
        this.pos++; // consume `{`
        this.skipTagWs();
        if (!this.src.startsWith('...', this.pos)) {
          this.syntaxError(`Expected spread attribute '{...expr}' in <${tagName}>`, braceStart);
        }
        this.pos += 3;
        const exprStartPos = skipWsAndComments(this.src, this.pos);
        const { code: spreadExpr, hasTokens, endsWithLineComment, hasTopLevelComma } = this.scanCode(true);
        if (!hasTokens) {
          this.syntaxError(`Empty spread attribute in <${tagName}>`, braceStart);
        }
        hasSpread = true;
        const trimmedSpread = spreadExpr.trim();
        entries.push({
          kind: 'spread',
          expr: wrapContainerExpr(trimmedSpread, endsWithLineComment, hasTopLevelComma),
          pos: exprStartPos,
        });
        continue;
      }

      // Attribute name
      if (!isIdentStart(ch)) {
        this.syntaxError(`Unexpected character '${this.src[this.pos]}' in <${tagName}> attributes`);
      }
      const attrStart = this.pos;
      this.pos++;
      while (this.pos < this.len && isJsxNamePart(this.src.charCodeAt(this.pos))) {
        this.pos++;
      }
      const attrName = this.src.slice(attrStart, this.pos);

      this.skipTagWs();

      // Check for `=`
      if (this.pos < this.len && this.src.charCodeAt(this.pos) === 61) {
        this.pos++; // consume `=`
        this.skipTagWs();
        if (this.pos >= this.len) {
          this.syntaxError(`Missing value for attribute '${attrName}' on <${tagName}>`, attrStart);
        }

        const valChar = this.src.charCodeAt(this.pos);
        if (valChar === 34 || valChar === 39) {
          // String attribute `"..."` or `'...'` (JSX strings do not treat `\` as escape)
          const quotePos = this.pos;
          this.pos++;
          const closeIdx = this.src.indexOf(this.src[quotePos], this.pos);
          if (closeIdx === -1) {
            this.syntaxError(`Unterminated string attribute '${attrName}' on <${tagName}>`, quotePos);
          }
          const rawStr = this.src.slice(this.pos, closeIdx);
          this.pos = closeIdx + 1;
          entries.push({
            kind: 'prop',
            name: attrName,
            value: JSON.stringify(decodeHtmlEntities(rawStr)),
            pos: attrStart,
            valuePos: quotePos,
          });
        } else if (valChar === 123) {
          // Expression attribute `{expr}`
          const exprStart = this.pos;
          this.pos++; // consume `{`
          const innerTokenPos = skipWsAndComments(this.src, this.pos);
          const { code: exprCode, hasTokens, endsWithLineComment, hasTopLevelComma } = this.scanCode(true);
          if (!hasTokens) {
            this.syntaxError(`Empty expression for attribute '${attrName}' on <${tagName}>`, exprStart);
          }
          const trimmedExpr = exprCode.trim();
          entries.push({
            kind: 'prop',
            name: attrName,
            value: wrapContainerExpr(trimmedExpr, endsWithLineComment, hasTopLevelComma),
            pos: attrStart,
            valuePos: innerTokenPos,
          });
        } else if (valChar === 60) {
          // JSX element directly as attribute value (`prop=<Icon />`)
          const jsxPos = this.pos;
          entries.push({ kind: 'prop', name: attrName, value: this.parseJsxElement(), pos: attrStart, valuePos: jsxPos });
        } else {
          this.syntaxError(`Expected string or '{expr}' for attribute '${attrName}' on <${tagName}>`);
        }
      } else {
        // Boolean attribute
        entries.push({ kind: 'prop', name: attrName, value: 'true', pos: attrStart, valuePos: attrStart });
      }
    }

    this.syntaxError(`Unterminated opening tag <${tagName}>`, openPos);
  }

  /**
   * Emit JSX attributes as `null`, `{ ... }`, or `Object.assign(...)` preserving exact order
   * and line alignment for multiline opening tags.
   * @param {Array<{ kind: 'prop', name: string, value: string, pos: number, valuePos: number } | { kind: 'spread', expr: string, pos: number }>} entries
   * @param {boolean} hasSpread
   * @param {number} openPos
   * @param {number} endPos
   * @returns {string}
   */
  emitProps(entries, hasSpread, openPos, endPos) {
    if (entries.length === 0) return 'null';
    const isMultiline = countNewlines(this.src, openPos, endPos) > 0;
    if (!isMultiline) {
      if (!hasSpread) {
        const pairs = entries.map((e) => {
          const p = /** @type {{ kind: 'prop', name: string, value: string }} */ (e);
          return `${formatPropKey(p.name)}: ${p.value}`;
        });
        return `{ ${pairs.join(', ')} }`;
      }
      /** @type {string[]} */
      const args = [];
      /** @type {string[]} */
      let currentObj = [];
      const flushObj = () => {
        if (currentObj.length > 0) {
          args.push(`{ ${currentObj.join(', ')} }`);
          currentObj = [];
        }
      };
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (entry.kind === 'prop') {
          currentObj.push(`${formatPropKey(entry.name)}: ${entry.value}`);
        } else {
          flushObj();
          args.push(entry.expr);
        }
      }
      flushObj();
      if (entries[0].kind === 'spread') {
        args.unshift('{}');
      }
      return `Object.assign(${args.join(', ')})`;
    }

    let emittedNl = 0;
    const padTo = (targetPos, fallbackSep = ' ') => {
      const wanted = countNewlines(this.src, openPos, targetPos);
      if (wanted > emittedNl) {
        const nl = '\n'.repeat(wanted - emittedNl);
        emittedNl = wanted;
        return nl;
      }
      return fallbackSep;
    };

    const formatProp = (p) => {
      const keyPart = `${formatPropKey(p.name)}:`;
      const valSep = padTo(p.valuePos, ' ');
      emittedNl += countNewlines(p.value);
      return `${keyPart}${valSep}${p.value}`;
    };

    if (!hasSpread) {
      let out = '{';
      for (let i = 0; i < entries.length; i++) {
        const p = /** @type {{ kind: 'prop', name: string, value: string, pos: number, valuePos: number }} */ (entries[i]);
        const sep = padTo(p.pos, ' ');
        out += (i > 0 ? ',' : '') + sep + formatProp(p);
      }
      out += padTo(endPos, ' ') + '}';
      return out;
    }

    let out = 'Object.assign(';
    let argCount = 0;
    let inObj = false;
    let objPropCount = 0;
    if (entries[0].kind === 'spread') {
      out += '{}';
      argCount = 1;
    }
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (entry.kind === 'prop') {
        if (!inObj) {
          const sep = padTo(entry.pos, argCount > 0 ? ' ' : '');
          out += (argCount > 0 ? ',' : '') + sep + '{ ';
          inObj = true;
          objPropCount = 0;
          argCount++;
        } else {
          out += ',' + padTo(entry.pos, ' ');
        }
        out += formatProp(entry);
        objPropCount++;
      } else {
        if (inObj) {
          out += ' }';
          inObj = false;
        }
        const sep = padTo(entry.pos, argCount > 0 ? ' ' : '');
        out += (argCount > 0 ? ',' : '') + sep + entry.expr;
        emittedNl += countNewlines(entry.expr);
        argCount++;
      }
    }
    if (inObj) {
      out += padTo(endPos, ' ') + '}';
    } else {
      out += padTo(endPos, '');
    }
    return out + ')';
  }

  /**
   * Parse JSX children until matching closing tag `</openTagName>` (or `</>` when `openTagName === ''`).
   * @param {string} openTagName
   * @param {number} openPos
   * @returns {Array<{ code: string, pos: number }>}
   */
  parseJsxChildren(openTagName, openPos) {
    /** @type {Array<{ code: string, pos: number }>} */
    const children = [];
    const src = this.src;
    const len = this.len;

    while (this.pos < len) {
      const ch = src.charCodeAt(this.pos);

      // Closing tag `</...>` (allowing whitespace like `</div >` or `< /div >`) or nested JSX element `<...>`
      if (ch === 60) {
        const afterLt = skipWsAndComments(src, this.pos + 1);
        if (afterLt < len && src.charCodeAt(afterLt) === 47) {
          // Closing tag
          const closeStart = this.pos;
          this.pos = afterLt + 1; // consume `<` + optional ws + `/`
          this.skipTagWs();
          let closeName = '';
          if (this.pos < len && src.charCodeAt(this.pos) !== 62) {
            closeName = this.parseJsxTagName();
            this.skipTagWs();
          }
          if (this.pos >= len || src.charCodeAt(this.pos) !== 62) {
            this.syntaxError(`Unterminated closing tag </${closeName}>`, closeStart);
          }
          this.pos++; // consume `>`

          if (closeName !== openTagName) {
            const expected = openTagName ? `</${openTagName}>` : '</>';
            const found = closeName ? `</${closeName}>` : '</>';
            this.syntaxError(`Mismatched JSX closing tag: expected ${expected}, found ${found}`, closeStart);
          }
          return children;
        }

        // Nested JSX element / fragment
        const childPos = this.pos;
        children.push({ code: this.parseJsxElement(), pos: childPos });
        continue;
      }

      // JSX expression container `{...}` (skip comment-only `{/* ... */}`)
      if (ch === 123) {
        this.pos++; // consume `{`
        const innerTokenPos = skipWsAndComments(src, this.pos);
        const { code: exprCode, hasTokens, endsWithLineComment, hasTopLevelComma } = this.scanCode(true);
        if (hasTokens) {
          const trimmed = exprCode.trim();
          if (trimmed.length > 0) {
            children.push({
              code: wrapContainerExpr(trimmed, endsWithLineComment, hasTopLevelComma),
              pos: innerTokenPos,
            });
          }
        }
        continue;
      }

      // JSX text run until next `<` or `{`
      const textStart = this.pos;
      while (this.pos < len) {
        const tc = src.charCodeAt(this.pos);
        if (tc === 60 || tc === 123) break;
        this.pos++;
      }
      const rawText = src.slice(textStart, this.pos);
      const normalized = normalizeJsxText(rawText);
      if (normalized.length > 0) {
        // Point to first non-whitespace char of text run for accurate line alignment
        let firstCharPos = textStart;
        while (firstCharPos < this.pos && isWhitespace(src.charCodeAt(firstCharPos))) firstCharPos++;
        children.push({ code: JSON.stringify(decodeHtmlEntities(normalized)), pos: firstCharPos });
      }
    }

    const label = openTagName ? `<${openTagName}>` : '<>';
    this.syntaxError(`Unclosed JSX element ${label}`, openPos);
  }
}

// ---------------------------------------------------------------------------
// Top-Level Binding Analysis & Auto-Import Injection
// ---------------------------------------------------------------------------

/**
 * Fast O(n) scan to detect whether source code contains an `@` decorator outside
 * strings, comments, template literals, and regular expression literals.
 * @param {string} source
 * @returns {boolean}
 */
export function hasCodeDecorator(source) {
  if (typeof source !== 'string' || !source.includes('@')) return false;

  const len = source.length;
  let p = 0;
  /** @type {{ type: string, value: string, parenWasControl?: boolean, colonIsLabel?: boolean, isLabelCandidate?: boolean, isTemplateExprStart?: boolean }} */
  let prev = { type: 'start', value: '' };
  /** @type {Array<{ isControl: boolean, isForHeader: boolean, sawSemi: boolean }>} */
  const parenStack = [];
  /** @type {Array<{ isBlock: boolean, closeIsBlock: boolean, parenDepth: number, bracketDepth: number, inCase: boolean, ternaryDepth: number }>} */
  const braceFrames = [];
  const rootFrame = { isBlock: true, closeIsBlock: true, parenDepth: 0, bracketDepth: 0, inCase: false, ternaryDepth: 0 };
  /** @type {Array<{ kind: 'function' | 'class', sawParen: boolean, braceDepth: number, parenDepth: number, bracketDepth: number }>} */
  const pendingHeaderStack = [];
  /** @type {number[]} */
  const tplBraceStack = [];
  let braceDepth = 0;
  let bracketDepth = 0;
  let sawLineBreak = false;
  let prevWasFor = false;
  let prevAsyncExprStart = false;

  const currentFrame = () => (braceFrames.length > 0 ? braceFrames[braceFrames.length - 1] : rootFrame);

  const getMatchingPendingHeader = () => {
    if (pendingHeaderStack.length === 0) return null;
    const top = pendingHeaderStack[pendingHeaderStack.length - 1];
    return top.braceDepth === braceDepth &&
      top.parenDepth === parenStack.length &&
      top.bracketDepth === bracketDepth
      ? top
      : null;
  };

  const prunePendingHeaders = () => {
    while (pendingHeaderStack.length > 0) {
      const top = pendingHeaderStack[pendingHeaderStack.length - 1];
      if (
        top.braceDepth > braceDepth ||
        top.parenDepth > parenStack.length ||
        top.bracketDepth > bracketDepth
      ) {
        pendingHeaderStack.pop();
      } else {
        break;
      }
    }
  };

  const canStartRegex = () => {
    if (prev.type === 'start') return true;
    if (prev.type === 'keyword') return prev.value === 'of' || EXPR_START_KEYWORDS.has(prev.value);
    if (prev.type === 'punct') {
      if (prev.value === ')') return Boolean(prev.parenWasControl);
      if (prev.value === '}') return Boolean(prev.parenWasControl);
      return EXPR_START_PUNCTS.has(prev.value);
    }
    return false;
  };

  const scanTemplateText = () => {
    while (p < len) {
      const tc = source.charCodeAt(p);
      if (tc === 92) { p += 2; continue; }
      if (tc === 96) { p++; prev = { type: 'template', value: '' }; return; }
      if (tc === 36 && p + 1 < len && source.charCodeAt(p + 1) === 123) {
        p += 2;
        tplBraceStack.push(braceDepth);
        braceDepth++;
        prev = { type: 'punct', value: '{', isTemplateExprStart: true };
        return;
      }
      p++;
    }
  };

  while (p < len) {
    const ch = source.charCodeAt(p);
    if (isWhitespace(ch)) {
      if (isLineTerminatorCode(ch)) sawLineBreak = true;
      p++;
      continue;
    }
    if (p === 0 && ch === 35 && source.charCodeAt(1) === 33) { // shebang `#!`
      while (p < len && !isLineTerminatorCode(source.charCodeAt(p))) p++;
      continue;
    }
    if (ch === 47 && p + 1 < len) {
      const next = source.charCodeAt(p + 1);
      if (next === 47) {
        p += 2;
        while (p < len && !isLineTerminatorCode(source.charCodeAt(p))) p++;
        continue;
      }
      if (next === 42) {
        p += 2;
        while (p + 1 < len && !(source.charCodeAt(p) === 42 && source.charCodeAt(p + 1) === 47)) {
          if (isLineTerminatorCode(source.charCodeAt(p))) sawLineBreak = true;
          p++;
        }
        p = Math.min(p + 2, len);
        continue;
      }
      if (canStartRegex()) {
        p++;
        let inClass = false;
        while (p < len) {
          const rc = source.charCodeAt(p);
          if (rc === 92) {
            if (p + 1 < len && isLineTerminatorCode(source.charCodeAt(p + 1))) break;
            p += 2;
            continue;
          }
          if (isLineTerminatorCode(rc)) break;
          if (rc === 91) inClass = true;
          else if (rc === 93) inClass = false;
          else if (rc === 47 && !inClass) {
            p++;
            while (p < len && isIdentPart(source.charCodeAt(p))) p++;
            break;
          }
          p++;
        }
        sawLineBreak = false;
        prevAsyncExprStart = false;
        prev = { type: 'regex', value: '' };
        continue;
      }
    }
    if (ch === 64) { // `@`
      return true;
    }
    const hadLineBreak = sawLineBreak;
    sawLineBreak = false;

    if (ch === 34 || ch === 39) {
      p = skipString(source, p);
      prevAsyncExprStart = false;
      prev = { type: 'string', value: '' };
      continue;
    }
    if (ch === 96) {
      p++;
      prevAsyncExprStart = false;
      scanTemplateText();
      continue;
    }
    if (ch === 123) {
      let isExprBody = false;
      const ph = getMatchingPendingHeader();
      if (ph) {
        const prevIsNonBodyPunct = prev.type === 'punct' && NON_BODY_PREV_PUNCT.has(prev.value);
        if (ph.kind === 'function' && ph.sawParen && !prevIsNonBodyPunct) {
          isExprBody = true;
          pendingHeaderStack.pop();
        } else if (ph.kind === 'class' && !prevIsNonBodyPunct) {
          isExprBody = true;
          pendingHeaderStack.pop();
        }
      }
      const isBlock =
        prev.type === 'start' ||
        (prev.type === 'punct' && (
          prev.value === ')' ||
          prev.value === '=>' ||
          prev.value === ';' ||
          prev.value === '}' ||
          (prev.value === ':' && Boolean(prev.colonIsLabel))
        )) ||
        (prev.type === 'keyword' && (prev.value === 'else' || prev.value === 'do')) ||
        (prev.type === 'ident' && !EXPR_START_KEYWORDS.has(prev.value));
      braceFrames.push({
        isBlock: isExprBody ? true : isBlock,
        closeIsBlock: isExprBody ? false : isBlock,
        parenDepth: parenStack.length,
        bracketDepth,
        inCase: false,
        ternaryDepth: 0,
      });
      braceDepth++;
      p++;
      prevAsyncExprStart = false;
      prev = { type: 'punct', value: '{' };
      continue;
    }
    if (ch === 125) {
      p++;
      prevAsyncExprStart = false;
      if (tplBraceStack.length > 0 && braceDepth === tplBraceStack[tplBraceStack.length - 1] + 1) {
        tplBraceStack.pop();
        braceDepth--;
        scanTemplateText();
      } else {
        if (braceDepth > 0) braceDepth--;
        prunePendingHeaders();
        const closedFrame = braceFrames.length > 0 ? braceFrames.pop() : null;
        const wasBlock = closedFrame ? closedFrame.closeIsBlock : true;
        prev = { type: 'punct', value: '}', parenWasControl: wasBlock };
      }
      continue;
    }
    if (isIdentStart(ch)) {
      const start = p;
      p++;
      while (p < len && isIdentPart(source.charCodeAt(p))) p++;
      const word = source.slice(start, p);
      const isPropAccess = prev.type === 'punct' && (prev.value === '.' || prev.value === '?.');
      const topParen = parenStack.length > 0 ? parenStack[parenStack.length - 1] : null;
      const frame = currentFrame();
      const atFrameTop = parenStack.length === frame.parenDepth && bracketDepth === frame.bracketDepth;
      const isContextualOf =
        !isPropAccess &&
        word === 'of' &&
        Boolean(topParen && topParen.isForHeader && !topParen.sawSemi && isForOfLhsPrev(prev));
      if (!isPropAccess && word === 'for') prevWasFor = true;
      else if (!isPropAccess && word === 'await' && prevWasFor) prevWasFor = true;
      else prevWasFor = false;

      const inObjectLiteral = frame !== rootFrame && !frame.isBlock && atFrameTop;
      if (!isPropAccess && word === 'async') {
        prevAsyncExprStart = isExprBeforeFnOrClass(prev, false, inObjectLiteral);
      } else if (!isPropAccess && word === 'function') {
        const isFnExpr =
          prev.type === 'ident' && prev.value === 'async' && !hadLineBreak
            ? prevAsyncExprStart
            : isExprBeforeFnOrClass(prev, false, inObjectLiteral);
        if (isFnExpr) {
          pendingHeaderStack.push({
            kind: 'function',
            sawParen: false,
            braceDepth,
            parenDepth: parenStack.length,
            bracketDepth,
          });
        }
        prevAsyncExprStart = false;
      } else if (!isPropAccess && word === 'class') {
        if (isExprBeforeFnOrClass(prev, false, inObjectLiteral)) {
          pendingHeaderStack.push({
            kind: 'class',
            sawParen: false,
            braceDepth,
            parenDepth: parenStack.length,
            bracketDepth,
          });
        }
        prevAsyncExprStart = false;
      } else {
        prevAsyncExprStart = false;
      }

      const isAtStatementStart =
        !isPropAccess &&
        frame.isBlock &&
        atFrameTop &&
        frame.ternaryDepth === 0 &&
        (
          prev.type === 'start' ||
          (prev.type === 'punct' && (
            prev.value === ';' ||
            prev.value === '{' ||
            (prev.value === '}' && Boolean(prev.parenWasControl)) ||
            (prev.value === ')' && Boolean(prev.parenWasControl)) ||
            (prev.value === ':' && Boolean(prev.colonIsLabel))
          )) ||
          (prev.type === 'keyword' && (prev.value === 'else' || prev.value === 'do')) ||
          (hadLineBreak && (
            (prev.type === 'ident' && !DECL_KEYWORDS.has(prev.value)) ||
            prev.type === 'number' ||
            prev.type === 'string' ||
            prev.type === 'template' ||
            prev.type === 'regex' ||
            prev.type === 'postfix-bang' ||
            (prev.type === 'punct' && (prev.value === ')' || prev.value === ']' || prev.value === '++' || prev.value === '--'))
          ))
        );
      if (!isPropAccess && word === 'case' && frame.isBlock && atFrameTop) {
        frame.inCase = true;
      }
      if (isContextualOf || (!isPropAccess && (EXPR_START_KEYWORDS.has(word) || CONTROL_PAREN_KEYWORDS.has(word)))) {
        prev = { type: 'keyword', value: word };
      } else {
        prev = { type: 'ident', value: word, isLabelCandidate: isAtStatementStart && !DECL_KEYWORDS.has(word) };
      }
      continue;
    }
    if (ch >= 48 && ch <= 57) {
      p++;
      while (p < len && (isIdentPart(source.charCodeAt(p)) || source.charCodeAt(p) === 46)) p++;
      prevWasFor = false;
      prevAsyncExprStart = false;
      prev = { type: 'number', value: '' };
      continue;
    }
    let matchedPunct = '';
    for (let i = 0; i < MULTI_PUNCTS.length; i++) {
      const mp = MULTI_PUNCTS[i];
      if (source.startsWith(mp, p)) {
        matchedPunct = mp;
        break;
      }
    }
    if (matchedPunct) {
      p += matchedPunct.length;
      prevWasFor = false;
      prevAsyncExprStart = false;
      prev = { type: 'punct', value: matchedPunct };
      continue;
    }
    const sym = source[p++];
    prevAsyncExprStart = false;
    const frame = currentFrame();
    const atFrameTop = parenStack.length === frame.parenDepth && bracketDepth === frame.bracketDepth;
    if (sym === '(') {
      const isControl = prevWasFor || (prev.type === 'keyword' && CONTROL_PAREN_KEYWORDS.has(prev.value));
      parenStack.push({ isControl, isForHeader: prevWasFor, sawSemi: false });
      prevWasFor = false;
      prev = { type: 'punct', value: '(' };
    } else if (sym === ')') {
      const parenFrame = parenStack.length > 0 ? parenStack.pop() : null;
      prunePendingHeaders();
      const ph = getMatchingPendingHeader();
      if (ph && ph.kind === 'function' && !ph.sawParen) {
        ph.sawParen = true;
      }
      prevWasFor = false;
      prev = { type: 'punct', value: ')', parenWasControl: Boolean(parenFrame?.isControl) };
    } else if (sym === '[') {
      bracketDepth++;
      prevWasFor = false;
      prev = { type: 'punct', value: '[' };
    } else if (sym === ']') {
      if (bracketDepth > 0) bracketDepth--;
      prunePendingHeaders();
      prevWasFor = false;
      prev = { type: 'punct', value: ']' };
    } else if (sym === '?') {
      if (atFrameTop && p < len && source.charCodeAt(p) !== 58) {
        frame.ternaryDepth++;
      }
      prevWasFor = false;
      prev = { type: 'punct', value: '?' };
    } else if (sym === ':') {
      const ph = getMatchingPendingHeader();
      if (
        ph &&
        prev.type === 'ident' &&
        ((ph.kind === 'class' && prev.value === 'class') ||
          (ph.kind === 'function' && !ph.sawParen && prev.value === 'function'))
      ) {
        pendingHeaderStack.pop();
      }
      let colonIsLabel = false;
      if (atFrameTop) {
        if (frame.ternaryDepth > 0) {
          frame.ternaryDepth--;
        } else if (frame.isBlock) {
          if (frame.inCase) {
            frame.inCase = false;
            colonIsLabel = true;
          } else if ((prev.type === 'keyword' && prev.value === 'default') || Boolean(prev.isLabelCandidate)) {
            colonIsLabel = true;
          }
        }
      }
      prevWasFor = false;
      prev = { type: 'punct', value: ':', colonIsLabel };
    } else if (sym === '!' && !hadLineBreak && !canStartRegex()) {
      prevWasFor = false;
      prev = { type: 'postfix-bang', value: '!' };
    } else {
      if (sym === ';') {
        if (parenStack.length > 0 && parenStack[parenStack.length - 1].isForHeader) {
          parenStack[parenStack.length - 1].sawSemi = true;
        }
        if (atFrameTop) {
          frame.ternaryDepth = 0;
          frame.inCase = false;
        }
        if (getMatchingPendingHeader()) {
          pendingHeaderStack.pop();
        }
      } else if (sym === ',') {
        const ph = getMatchingPendingHeader();
        if (
          ph &&
          prev.type === 'ident' &&
          ((ph.kind === 'class' && prev.value === 'class') ||
            (ph.kind === 'function' && !ph.sawParen && prev.value === 'function'))
        ) {
          pendingHeaderStack.pop();
        }
      }
      prevWasFor = false;
      prev = { type: 'punct', value: sym };
    }
  }
  return false;
}

const BINDING_EXPR_PREV_PUNCTS = new Set([
  '=', '(', '[', ',', ':', '?', '=>', '&&', '||', '??', '!', '~',
  '+', '-', '*', '/', '%', '**', '|', '&', '^', '==', '!=', '===', '!==',
  '<', '>', '<=', '>=', '<<', '>>', '>>>',
  '+=', '-=', '*=', '/=', '%=', '**=', '&&=', '||=', '??=', '&=', '|=', '^=', '<<=', '>>=', '>>>=',
  '...', '.', '?.',
]);

const BINDING_EXPR_PREV_KEYWORDS = new Set([
  'return', 'yield', 'await', 'throw', 'new', 'extends', 'in', 'of',
  'instanceof', 'typeof', 'void', 'delete', 'case',
]);

const CONTINUATION_AFTER_NEWLINE_PUNCTS = new Set([
  '.', '?.', '+', '-', '*', '/', '%', '**', '&&', '||', '??', '?', ':',
  '=', '==', '===', '!=', '!==', '<', '>', '<=', '>=', '&', '|', '^',
  '(', '[', ',', '=>', '+=', '-=', '*=', '/=', '%=', '&&=', '||=', '??=',
]);

const CONTINUATION_AFTER_NEWLINE_WORDS = new Set(['in', 'instanceof']);

/**
 * Parse a JS binding pattern (`id`, `{ a, b: c = def, [k]: v, ...rest }`, `[a = def, ...rest]`)
 * starting at `idx`, adding ONLY declared binding identifiers (never default expressions or property keys).
 * @param {Array<{ type: string, value: string, line: number }>} tokens
 * @param {number} idx
 * @param {Set<string>} bindings
 * @returns {number}
 */
function parseBindingPattern(tokens, idx, bindings) {
  if (idx >= tokens.length) return idx;
  const tok = tokens[idx];
  if (tok.type === 'ident') {
    bindings.add(tok.value);
    return idx + 1;
  }
  if (tok.type === 'punct' && tok.value === '{') {
    idx++; // consume `{`
    while (idx < tokens.length && !(tokens[idx].type === 'punct' && tokens[idx].value === '}')) {
      if (tokens[idx].type === 'punct' && tokens[idx].value === ',') {
        idx++;
        continue;
      }
      if (tokens[idx].type === 'punct' && tokens[idx].value === '...') {
        idx++;
        idx = parseBindingPattern(tokens, idx, bindings);
        continue;
      }
      let shorthandIdent = null;
      if (tokens[idx].type === 'punct' && tokens[idx].value === '[') {
        // Computed property key `[expr]: pattern`
        idx = skipBalancedTokens(tokens, idx, '[', ']');
      } else if (tokens[idx].type === 'ident' || tokens[idx].type === 'string' || tokens[idx].type === 'number') {
        if (tokens[idx].type === 'ident') shorthandIdent = tokens[idx].value;
        idx++;
      } else {
        idx++;
        continue;
      }

      if (idx < tokens.length && tokens[idx].type === 'punct' && tokens[idx].value === ':') {
        idx++; // consume `:`
        idx = parseBindingPattern(tokens, idx, bindings);
      } else if (shorthandIdent !== null) {
        bindings.add(shorthandIdent);
      }

      // Skip default value expression `= expr` until top-level `,` or `}`
      if (idx < tokens.length && tokens[idx].type === 'punct' && tokens[idx].value === '=') {
        idx = skipExprTokensUntil(tokens, idx + 1, new Set([',', '}']), false);
      }
      if (idx < tokens.length && tokens[idx].type === 'punct' && tokens[idx].value === ',') {
        idx++;
      }
    }
    if (idx < tokens.length && tokens[idx].value === '}') idx++;
    return idx;
  }
  if (tok.type === 'punct' && tok.value === '[') {
    idx++; // consume `[`
    while (idx < tokens.length && !(tokens[idx].type === 'punct' && tokens[idx].value === ']')) {
      if (tokens[idx].type === 'punct' && tokens[idx].value === ',') {
        idx++;
        continue;
      }
      if (tokens[idx].type === 'punct' && tokens[idx].value === '...') {
        idx++;
      }
      idx = parseBindingPattern(tokens, idx, bindings);
      if (idx < tokens.length && tokens[idx].type === 'punct' && tokens[idx].value === '=') {
        idx = skipExprTokensUntil(tokens, idx + 1, new Set([',', ']']), false);
      }
      if (idx < tokens.length && tokens[idx].type === 'punct' && tokens[idx].value === ',') {
        idx++;
      }
    }
    if (idx < tokens.length && tokens[idx].value === ']') idx++;
    return idx;
  }
  return idx;
}

/**
 * Skip balanced token pair (`(`..`)`, `[`..`]`, `{`..`}`) starting at `idx`.
 * @param {Array<{ type: string, value: string, line: number }>} tokens
 * @param {number} idx
 * @param {string} open
 * @param {string} close
 * @returns {number}
 */
function skipBalancedTokens(tokens, idx, open, close) {
  if (idx >= tokens.length || tokens[idx].value !== open) return idx;
  let depth = 0;
  while (idx < tokens.length) {
    const v = tokens[idx].value;
    if (tokens[idx].type === 'punct') {
      if (v === open) depth++;
      else if (v === close) {
        depth--;
        idx++;
        if (depth === 0) return idx;
        continue;
      }
    }
    idx++;
  }
  return idx;
}

/**
 * Skip expression tokens until one of `stopPuncts` at nesting depth 0 (and optionally ASI newline).
 * @param {Array<{ type: string, value: string, line: number }>} tokens
 * @param {number} idx
 * @param {Set<string>} stopPuncts
 * @param {boolean} stopOnAsi
 * @returns {number}
 */
function skipExprTokensUntil(tokens, idx, stopPuncts, stopOnAsi) {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  /** @type {{ type: string, value: string, line: number } | null} */
  let prevTok = null;

  while (idx < tokens.length) {
    const t = tokens[idx];
    if (paren === 0 && bracket === 0 && brace === 0) {
      if (t.type === 'punct' && stopPuncts.has(t.value)) {
        return idx;
      }
      if (stopOnAsi && prevTok && t.line > prevTok.line) {
        const prevCanEndExpr =
          prevTok.type === 'ident' ||
          prevTok.type === 'number' ||
          prevTok.type === 'string' ||
          prevTok.type === 'template' ||
          prevTok.type === 'regex' ||
          (prevTok.type === 'punct' &&
            (prevTok.value === ')' || prevTok.value === ']' || prevTok.value === '}' || prevTok.value === '++' || prevTok.value === '--'));
        const nextContinues =
          (t.type === 'punct' && CONTINUATION_AFTER_NEWLINE_PUNCTS.has(t.value)) ||
          (t.type === 'ident' && CONTINUATION_AFTER_NEWLINE_WORDS.has(t.value));
        if (prevCanEndExpr && !nextContinues) {
          return idx;
        }
      }
    }
    if (t.type === 'punct') {
      if (t.value === '(') paren++;
      else if (t.value === ')') { if (paren > 0) paren--; else return idx; }
      else if (t.value === '[') bracket++;
      else if (t.value === ']') { if (bracket > 0) bracket--; else return idx; }
      else if (t.value === '{') brace++;
      else if (t.value === '}') { if (brace > 0) brace--; else return idx; }
    }
    prevTok = t;
    idx++;
  }
  return idx;
}

/**
 * Tokenize stripped JS to collect identifiers already imported or declared in top-level
 * module scope (handling comma declarators, nested destructuring with defaults, and
 * ignoring named function/class expressions) so auto-import never duplicates or misses bindings.
 * @param {string} jsCode
 * @returns {Set<string>}
 */
export function collectTopLevelBindings(jsCode) {
  /** @type {Set<string>} */
  const bindings = new Set();
  /** @type {Array<{ type: string, value: string, braceDepth: number, parenDepth: number, bracketDepth: number, line: number }>} */
  const tokens = [];

  const len = jsCode.length;
  let pos = 0;
  let line = 1;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  /** @type {number[]} */
  const tplStack = [];
  /** @type {Array<{ isControl: boolean, isForHeader: boolean, sawSemi: boolean }>} */
  const parenStack = [];
  /** @type {Array<{ isBlock: boolean, parenDepth: number, bracketDepth: number, inCase: boolean, ternaryDepth: number }>} */
  const braceFrames = [];
  const rootFrame = { isBlock: true, parenDepth: 0, bracketDepth: 0, inCase: false, ternaryDepth: 0 };
  /** @type {{ type: string, value: string, parenWasControl?: boolean, colonIsLabel?: boolean, isLabelCandidate?: boolean }} */
  let prev = { type: 'start', value: '' };
  let sawLineBreak = false;
  let prevWasFor = false;

  const currentFrame = () => (braceFrames.length > 0 ? braceFrames[braceFrames.length - 1] : rootFrame);

  const canStartRegex = () => {
    if (prev.type === 'start') return true;
    if (prev.type === 'keyword') return prev.value === 'of' || EXPR_START_KEYWORDS.has(prev.value);
    if (prev.type === 'punct') {
      if (prev.value === ')') return Boolean(prev.parenWasControl);
      if (prev.value === '}') return Boolean(prev.parenWasControl);
      return EXPR_START_PUNCTS.has(prev.value);
    }
    return false;
  };

  const scanTemplateChunk = () => {
    while (pos < len) {
      const tc = jsCode.charCodeAt(pos);
      if (tc === 92) {
        const nextTc = jsCode.charCodeAt(pos + 1);
        if (nextTc === 13) {
          line++;
          pos += jsCode.charCodeAt(pos + 2) === 10 ? 3 : 2;
          continue;
        }
        if (nextTc === 10 || nextTc === 0x2028 || nextTc === 0x2029) line++;
        pos += 2;
        continue;
      }
      if (tc === 13) {
        line++;
        pos += jsCode.charCodeAt(pos + 1) === 10 ? 2 : 1;
        continue;
      }
      if (tc === 10 || tc === 0x2028 || tc === 0x2029) {
        line++;
        pos++;
        continue;
      }
      if (tc === 96) {
        pos++;
        prev = { type: 'template', value: '' };
        tokens.push({ type: 'template', value: '', braceDepth, parenDepth, bracketDepth, line });
        return;
      }
      if (tc === 36 && pos + 1 < len && jsCode.charCodeAt(pos + 1) === 123) {
        pos += 2;
        tplStack.push(braceDepth);
        braceDepth++;
        prev = { type: 'punct', value: '{' };
        return;
      }
      pos++;
    }
  };

  while (pos < len) {
    const ch = jsCode.charCodeAt(pos);
    if (isWhitespace(ch)) {
      if (ch === 10 || ch === 0x2028 || ch === 0x2029) { line++; sawLineBreak = true; }
      else if (ch === 13) {
        if (jsCode.charCodeAt(pos + 1) === 10) pos++;
        line++;
        sawLineBreak = true;
      }
      pos++;
      continue;
    }
    if (pos === 0 && ch === 35 && jsCode.charCodeAt(pos + 1) === 33) { // shebang `#!`
      while (pos < len && !isLineTerminatorCode(jsCode.charCodeAt(pos))) pos++;
      continue;
    }
    if (ch === 47 && pos + 1 < len) {
      const next = jsCode.charCodeAt(pos + 1);
      if (next === 47) {
        pos += 2;
        while (pos < len && !isLineTerminatorCode(jsCode.charCodeAt(pos))) pos++;
        continue;
      }
      if (next === 42) {
        pos += 2;
        while (pos + 1 < len && !(jsCode.charCodeAt(pos) === 42 && jsCode.charCodeAt(pos + 1) === 47)) {
          const bc = jsCode.charCodeAt(pos);
          if (bc === 10 || bc === 0x2028 || bc === 0x2029) { line++; sawLineBreak = true; }
          else if (bc === 13) {
            if (jsCode.charCodeAt(pos + 1) === 10) pos++;
            line++;
            sawLineBreak = true;
          }
          pos++;
        }
        pos = Math.min(pos + 2, len);
        continue;
      }
      if (canStartRegex()) {
        pos++;
        let inClass = false;
        while (pos < len) {
          const rc = jsCode.charCodeAt(pos);
          if (rc === 92) {
            if (pos + 1 < len && isLineTerminatorCode(jsCode.charCodeAt(pos + 1))) break;
            pos += 2;
            continue;
          }
          if (isLineTerminatorCode(rc)) break;
          if (rc === 91) inClass = true;
          else if (rc === 93) inClass = false;
          else if (rc === 47 && !inClass) {
            pos++;
            while (pos < len && isIdentPart(jsCode.charCodeAt(pos))) pos++;
            break;
          }
          pos++;
        }
        sawLineBreak = false;
        prev = { type: 'regex', value: '' };
        tokens.push({ type: 'regex', value: '', braceDepth, parenDepth, bracketDepth, line });
        continue;
      }
    }

    const hadLineBreak = sawLineBreak;
    sawLineBreak = false;

    if (ch === 34 || ch === 39) {
      const startLine = line;
      const endPos = skipString(jsCode, pos);
      for (let k = pos; k < endPos; k++) {
        const sc = jsCode.charCodeAt(k);
        if (sc === 10 || sc === 0x2028 || sc === 0x2029) line++;
        else if (sc === 13) {
          if (k + 1 < endPos && jsCode.charCodeAt(k + 1) === 10) k++;
          line++;
        }
      }
      pos = endPos;
      prev = { type: 'string', value: '' };
      tokens.push({ type: 'string', value: '', braceDepth, parenDepth, bracketDepth, line: startLine });
      continue;
    }
    if (ch === 96) {
      pos++;
      scanTemplateChunk();
      continue;
    }
    if (ch === 123) {
      const isBlock =
        prev.type === 'start' ||
        (prev.type === 'punct' && (
          prev.value === ')' ||
          prev.value === '=>' ||
          prev.value === ';' ||
          prev.value === '}' ||
          (prev.value === ':' && Boolean(prev.colonIsLabel))
        )) ||
        (prev.type === 'keyword' && (prev.value === 'else' || prev.value === 'do')) ||
        (prev.type === 'ident' && !EXPR_START_KEYWORDS.has(prev.value));
      tokens.push({ type: 'punct', value: '{', braceDepth, parenDepth, bracketDepth, line });
      braceFrames.push({
        isBlock,
        parenDepth: parenStack.length,
        bracketDepth,
        inCase: false,
        ternaryDepth: 0,
      });
      braceDepth++;
      pos++;
      prev = { type: 'punct', value: '{' };
      continue;
    }
    if (ch === 125) {
      pos++;
      if (tplStack.length > 0 && braceDepth === tplStack[tplStack.length - 1] + 1) {
        tplStack.pop();
        braceDepth--;
        scanTemplateChunk();
      } else {
        if (braceDepth > 0) braceDepth--;
        const closedFrame = braceFrames.length > 0 ? braceFrames.pop() : null;
        const wasBlock = closedFrame ? closedFrame.isBlock : true;
        tokens.push({ type: 'punct', value: '}', braceDepth, parenDepth, bracketDepth, line });
        prev = { type: 'punct', value: '}', parenWasControl: wasBlock };
      }
      continue;
    }
    if (isIdentStart(ch)) {
      const start = pos;
      pos++;
      while (pos < len && isIdentPart(jsCode.charCodeAt(pos))) pos++;
      const word = jsCode.slice(start, pos);
      tokens.push({ type: 'ident', value: word, braceDepth, parenDepth, bracketDepth, line });
      const isPropAccess = prev.type === 'punct' && (prev.value === '.' || prev.value === '?.');
      const topParen = parenStack.length > 0 ? parenStack[parenStack.length - 1] : null;
      const frame = currentFrame();
      const atFrameTop = parenStack.length === frame.parenDepth && bracketDepth === frame.bracketDepth;
      const isContextualOf =
        !isPropAccess &&
        word === 'of' &&
        Boolean(topParen && topParen.isForHeader && !topParen.sawSemi && isForOfLhsPrev(prev));
      if (!isPropAccess && word === 'for') prevWasFor = true;
      else if (!isPropAccess && word === 'await' && prevWasFor) prevWasFor = true;
      else prevWasFor = false;
      const isAtStatementStart =
        !isPropAccess &&
        frame.isBlock &&
        atFrameTop &&
        frame.ternaryDepth === 0 &&
        (
          prev.type === 'start' ||
          (prev.type === 'punct' && (
            prev.value === ';' ||
            prev.value === '{' ||
            (prev.value === '}' && Boolean(prev.parenWasControl)) ||
            (prev.value === ')' && Boolean(prev.parenWasControl)) ||
            (prev.value === ':' && Boolean(prev.colonIsLabel))
          )) ||
          (prev.type === 'keyword' && (prev.value === 'else' || prev.value === 'do')) ||
          (hadLineBreak && (
            (prev.type === 'ident' && !DECL_KEYWORDS.has(prev.value)) ||
            prev.type === 'number' ||
            prev.type === 'string' ||
            prev.type === 'template' ||
            prev.type === 'regex' ||
            prev.type === 'postfix-bang' ||
            (prev.type === 'punct' && (prev.value === ')' || prev.value === ']' || prev.value === '++' || prev.value === '--'))
          ))
        );
      if (!isPropAccess && word === 'case' && frame.isBlock && atFrameTop) {
        frame.inCase = true;
      }
      if (isContextualOf || (!isPropAccess && (EXPR_START_KEYWORDS.has(word) || CONTROL_PAREN_KEYWORDS.has(word)))) {
        prev = { type: 'keyword', value: word };
      } else {
        prev = { type: 'ident', value: word, isLabelCandidate: isAtStatementStart && !DECL_KEYWORDS.has(word) };
      }
      continue;
    }
    if (ch >= 48 && ch <= 57) {
      const start = pos;
      pos++;
      while (pos < len && (isIdentPart(jsCode.charCodeAt(pos)) || jsCode.charCodeAt(pos) === 46)) pos++;
      tokens.push({ type: 'number', value: jsCode.slice(start, pos), braceDepth, parenDepth, bracketDepth, line });
      prevWasFor = false;
      prev = { type: 'number', value: '' };
      continue;
    }
    let matchedPunct = '';
    for (let i = 0; i < MULTI_PUNCTS.length; i++) {
      const mp = MULTI_PUNCTS[i];
      if (jsCode.startsWith(mp, pos)) {
        matchedPunct = mp;
        break;
      }
    }
    if (matchedPunct) {
      pos += matchedPunct.length;
      tokens.push({ type: 'punct', value: matchedPunct, braceDepth, parenDepth, bracketDepth, line });
      prevWasFor = false;
      prev = { type: 'punct', value: matchedPunct };
      continue;
    }
    const sym = jsCode[pos++];
    const frame = currentFrame();
    const atFrameTop = parenStack.length === frame.parenDepth && bracketDepth === frame.bracketDepth;
    if (sym === '(') {
      tokens.push({ type: 'punct', value: '(', braceDepth, parenDepth, bracketDepth, line });
      const isControl = prevWasFor || (prev.type === 'keyword' && CONTROL_PAREN_KEYWORDS.has(prev.value));
      parenStack.push({ isControl, isForHeader: prevWasFor, sawSemi: false });
      parenDepth++;
      prevWasFor = false;
      prev = { type: 'punct', value: '(' };
    } else if (sym === ')') {
      if (parenDepth > 0) parenDepth--;
      tokens.push({ type: 'punct', value: ')', braceDepth, parenDepth, bracketDepth, line });
      const parenFrame = parenStack.length > 0 ? parenStack.pop() : null;
      prevWasFor = false;
      prev = { type: 'punct', value: ')', parenWasControl: Boolean(parenFrame?.isControl) };
    } else if (sym === '[') {
      tokens.push({ type: 'punct', value: '[', braceDepth, parenDepth, bracketDepth, line });
      bracketDepth++;
      prevWasFor = false;
      prev = { type: 'punct', value: '[' };
    } else if (sym === ']') {
      if (bracketDepth > 0) bracketDepth--;
      tokens.push({ type: 'punct', value: ']', braceDepth, parenDepth, bracketDepth, line });
      prevWasFor = false;
      prev = { type: 'punct', value: ']' };
    } else if (sym === '?') {
      tokens.push({ type: 'punct', value: '?', braceDepth, parenDepth, bracketDepth, line });
      if (atFrameTop && pos < len && jsCode.charCodeAt(pos) !== 58) {
        frame.ternaryDepth++;
      }
      prevWasFor = false;
      prev = { type: 'punct', value: '?' };
    } else if (sym === ':') {
      tokens.push({ type: 'punct', value: ':', braceDepth, parenDepth, bracketDepth, line });
      let colonIsLabel = false;
      if (atFrameTop) {
        if (frame.ternaryDepth > 0) {
          frame.ternaryDepth--;
        } else if (frame.isBlock) {
          if (frame.inCase) {
            frame.inCase = false;
            colonIsLabel = true;
          } else if ((prev.type === 'keyword' && prev.value === 'default') || Boolean(prev.isLabelCandidate)) {
            colonIsLabel = true;
          }
        }
      }
      prevWasFor = false;
      prev = { type: 'punct', value: ':', colonIsLabel };
    } else if (sym === '!' && !hadLineBreak && !canStartRegex()) {
      tokens.push({ type: 'punct', value: '!', braceDepth, parenDepth, bracketDepth, line });
      prevWasFor = false;
      prev = { type: 'postfix-bang', value: '!' };
    } else {
      if (sym === ';') {
        if (parenStack.length > 0 && parenStack[parenStack.length - 1].isForHeader) {
          parenStack[parenStack.length - 1].sawSemi = true;
        }
        if (atFrameTop) {
          frame.ternaryDepth = 0;
          frame.inCase = false;
        }
      }
      tokens.push({ type: 'punct', value: sym, braceDepth, parenDepth, bracketDepth, line });
      prevWasFor = false;
      prev = { type: 'punct', value: sym };
    }
  }

  // Parse top-level import / function / class / const / let / var bindings from tokens
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.braceDepth !== 0 || tok.parenDepth !== 0 || tok.bracketDepth !== 0 || tok.type !== 'ident') {
      continue;
    }
    const prevTok = i > 0 ? tokens[i - 1] : null;
    if (prevTok && prevTok.type === 'punct' && (prevTok.value === '.' || prevTok.value === '?.')) {
      continue;
    }

    // `import ... from '...'`
    if (tok.value === 'import') {
      let j = i + 1;
      // Ignore `import('...')` dynamic calls, `import.meta`, or side-effect `import '...'`
      if (j < tokens.length && (tokens[j].value === '(' || tokens[j].value === '.' || tokens[j].type === 'string')) {
        continue;
      }
      while (j < tokens.length) {
        const t = tokens[j];
        if (t.braceDepth === 0 && t.type === 'ident' && t.value === 'from') break;
        if (t.braceDepth === 0 && t.value === ';') break;
        if (t.value === '*') {
          if (tokens[j + 1]?.value === 'as' && tokens[j + 2]?.type === 'ident') {
            bindings.add(tokens[j + 2].value);
            j += 3;
            continue;
          }
        } else if (t.value === '{') {
          j++;
          while (j < tokens.length && tokens[j].value !== '}') {
            if (tokens[j].type === 'ident' || tokens[j].type === 'string') {
              const tokType = tokens[j].type;
              const name = tokens[j].value;
              if (tokens[j + 1]?.value === 'as' && tokens[j + 2]?.type === 'ident') {
                bindings.add(tokens[j + 2].value);
                j += 3;
                continue;
              }
              if (tokType === 'ident') {
                bindings.add(name);
              }
            }
            j++;
          }
        } else if (t.braceDepth === 0 && t.type === 'ident') {
          bindings.add(t.value);
        }
        j++;
      }
      i = j;
      continue;
    }

    // Top-level `function name` / `class name` declarations (NOT named function/class expressions!)
    if (tok.value === 'function' || tok.value === 'class') {
      // Check preceding token (skipping `async` before `function` when on the same line)
      let checkPrevIdx = i - 1;
      if (
        tok.value === 'function' &&
        checkPrevIdx >= 0 &&
        tokens[checkPrevIdx].type === 'ident' &&
        tokens[checkPrevIdx].value === 'async' &&
        tokens[checkPrevIdx].line === tok.line
      ) {
        checkPrevIdx--;
      }
      const beforeDecl = checkPrevIdx >= 0 ? tokens[checkPrevIdx] : null;
      const isExprContext =
        beforeDecl !== null &&
        ((beforeDecl.type === 'punct' && BINDING_EXPR_PREV_PUNCTS.has(beforeDecl.value)) ||
          (beforeDecl.type === 'ident' && BINDING_EXPR_PREV_KEYWORDS.has(beforeDecl.value)));
      if (isExprContext) {
        continue;
      }
      let j = i + 1;
      if (tok.value === 'function' && tokens[j]?.value === '*') j++;
      if (tokens[j]?.braceDepth === 0 && tokens[j]?.type === 'ident') {
        bindings.add(tokens[j].value);
      }
      continue;
    }

    // Top-level `const` / `let` / `var` declarations (including comma-separated declarators & nested destructuring)
    if (tok.value === 'const' || tok.value === 'let' || tok.value === 'var') {
      let j = i + 1;
      while (j < tokens.length) {
        const nextJ = parseBindingPattern(tokens, j, bindings);
        if (nextJ === j) break;
        j = nextJ;
        if (j < tokens.length && tokens[j].type === 'punct' && tokens[j].value === '=') {
          j = skipExprTokensUntil(tokens, j + 1, new Set([',', ';']), true);
        }
        if (j < tokens.length && tokens[j].type === 'punct' && tokens[j].value === ',') {
          j++;
          continue;
        }
        break;
      }
      i = Math.max(i, j - 1);
    }
  }

  return bindings;
}

/**
 * Append hoisted ESM import statement for missing JSX factory / decorator runtime helpers
 * at EOF (right before `//# sourceURL=`, matching `decorator-compiler.mjs`) so line numbers
 * of original user source remain 1:1 aligned from line 1.
 * @param {string} code
 * @param {string[]} names
 * @param {string} importSource
 * @returns {string}
 */
function injectFactoryImports(code, names, importSource) {
  if (names.length === 0) return code;
  const importLine = `import { ${names.join(', ')} } from ${JSON.stringify(importSource)};\n`;
  const sourceUrlIdx = code.lastIndexOf('\n//# sourceURL=');
  if (sourceUrlIdx !== -1) {
    const before = code.slice(0, sourceUrlIdx);
    const after = code.slice(sourceUrlIdx);
    const sep = before.endsWith('\n') ? '' : '\n';
    return `${before}${sep}${importLine}${after}`;
  }
  if (code.startsWith('//# sourceURL=')) {
    return `${importLine}${code}`;
  }
  const sep = code.length === 0 || code.endsWith('\n') ? '' : '\n';
  return `${code}${sep}${importLine}`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Transform JSX syntax into `h()` and `Fragment` calls without stripping TypeScript types,
 * returning `{ code, usesH, usesFragment, factory, fragmentFactory }` so callers can safely
 * reuse the transformed output in `compileTsx`.
 * @param {string} source
 * @param {{ filename?: string, factory?: string, fragmentFactory?: string }} [options]
 * @returns {{ code: string, usesH: boolean, usesFragment: boolean, factory: string, fragmentFactory: string }}
 */
export function transformJsxDetailed(source, options = {}) {
  if (typeof source !== 'string') {
    throw new TypeError('transformJsxDetailed(source) expects a string');
  }
  const transformer = new TsxTransformer(source, options);
  return transformer.transformAll();
}

/**
 * Transform JSX syntax into `h()` and `Fragment` calls without stripping TypeScript types.
 * @param {string} source
 * @param {{ filename?: string, factory?: string, fragmentFactory?: string }} [options]
 * @returns {string}
 */
export function transformJsx(source, options = {}) {
  if (typeof source !== 'string') {
    throw new TypeError('transformJsx(source) expects a string');
  }
  return transformJsxDetailed(source, options).code;
}

/**
 * Strip TypeScript types using Node's built-in `stripTypeScriptTypes` (`mode: 'strip'`),
 * automatically falling back to `mode: 'transform'` for syntax requiring emit
 * (such as `enum`, `namespace`, or non-decorated constructor parameter properties).
 * @param {string} code
 * @param {string} filename
 * @returns {string}
 */
function stripTypesSafe(code, filename) {
  try {
    return stripTypeScriptTypes(code, {
      mode: 'strip',
      sourceUrl: filename,
    });
  } catch (err) {
    if (err && /** @type {any} */ (err).code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') {
      return stripTypeScriptTypes(code, {
        mode: 'transform',
        sourceUrl: filename,
      });
    }
    throw err;
  }
}

/**
 * Collect missing decorator runtime helpers required by `decResult` and not already bound.
 * @param {{ usesClassHelper: boolean, usesMemberHelper: boolean, usesParamHelper: boolean }} decResult
 * @param {Set<string>} bindings
 * @returns {string[]}
 */
function collectMissingDecoratorHelpers(decResult, bindings) {
  /** @type {string[]} */
  const needed = [];
  if (decResult.usesClassHelper && !bindings.has('__applyClassDecorators')) {
    needed.push('__applyClassDecorators');
  }
  if (decResult.usesMemberHelper && !bindings.has('__applyMemberDecorators')) {
    needed.push('__applyMemberDecorators');
  }
  if (decResult.usesParamHelper && !bindings.has('__applyParamDecorators')) {
    needed.push('__applyParamDecorators');
  }
  return needed;
}

/**
 * Compile a browser `.ts` / `.mts` module (without JSX) to runnable ES Module JavaScript:
 * 1. Lower TypeScript decorators & constructor parameter properties via `decorator-compiler.mjs`
 *    when `@` decorators are present (fast-path O(n) bailout otherwise).
 * 2. Strip/transform TypeScript types via Node built-in `stripTypeScriptTypes`.
 * 3. Auto-import lightweight `__apply*Decorators` helpers from `runtimeImport` (`'@nulweld/web'`),
 *    never pulling `@nulweld/server` into browser bundles.
 *
 * @param {string} source
 * @param {string} [filename='input.ts']
 * @param {{
 *   runtimeImport?: string,
 *   importSource?: string,
 *   autoImport?: boolean,
 *   onWarning?: (msg: string) => void,
 * }} [options]
 * @returns {string}
 */
export function compileTs(source, filename = 'input.ts', options = {}) {
  if (typeof source !== 'string') {
    throw new TypeError('compileTs(source) expects a string');
  }
  const runtimeImport = options.runtimeImport ?? options.importSource ?? '@nulweld/web';
  const autoImport = options.autoImport !== false;

  const decResult = hasCodeDecorator(source)
    ? loadDecoratorCompiler().transformDecoratorsDetailed(source, { filename, onWarning: options.onWarning })
    : {
        code: source,
        transformed: false,
        usesClassHelper: false,
        usesMemberHelper: false,
        usesParamHelper: false,
        warnings: [],
      };

  let js = stripTypesSafe(decResult.code, filename);

  if (autoImport && (decResult.usesClassHelper || decResult.usesMemberHelper || decResult.usesParamHelper)) {
    const bindings = collectTopLevelBindings(js);
    const decNeeded = collectMissingDecoratorHelpers(decResult, bindings);
    js = injectFactoryImports(js, decNeeded, runtimeImport);
  }

  return js;
}

/**
 * Compile a `.tsx` (or `.ts` / `.jsx`) module to runnable browser/Node ES Module JavaScript:
 * 1. Recursive-descent JSX -> `h()` / `Fragment` transformation.
 * 2. Lower TypeScript decorators & constructor parameter properties when present.
 * 3. TypeScript type stripping via Node built-in `stripTypeScriptTypes`.
 * 4. Automatic injection of missing `h`/`Fragment` and browser `__apply*Decorators` helpers
 *    from `@nulweld/web` (never `@nulweld/server`).
 *
 * @param {string} source
 * @param {string} [filename='input.tsx']
 * @param {{
 *   factory?: string,
 *   fragmentFactory?: string,
 *   importSource?: string,
 *   runtimeImport?: string,
 *   autoImport?: boolean,
 *   onWarning?: (msg: string) => void,
 *   pretransformedJsx?: { code: string, usesH: boolean, usesFragment: boolean, factory?: string, fragmentFactory?: string } | null,
 * }} [options]
 * @returns {string}
 */
export function compileTsx(source, filename = 'input.tsx', options = {}) {
  if (typeof source !== 'string') {
    throw new TypeError('compileTsx(source) expects a string');
  }
  const factory = options.factory ?? 'h';
  const fragmentFactory = options.fragmentFactory ?? 'Fragment';
  const importSource = options.importSource ?? '@nulweld/web';
  const runtimeImport = options.runtimeImport ?? importSource;
  const autoImport = options.autoImport !== false;

  const pre = options.pretransformedJsx;
  const { code: jsxTransformed, usesH, usesFragment } =
    pre &&
    typeof pre.code === 'string' &&
    typeof pre.usesH === 'boolean' &&
    typeof pre.usesFragment === 'boolean' &&
    pre.factory === factory &&
    pre.fragmentFactory === fragmentFactory
      ? pre
      : new TsxTransformer(source, { filename, factory, fragmentFactory }).transformAll();

  const decResult = hasCodeDecorator(jsxTransformed)
    ? loadDecoratorCompiler().transformDecoratorsDetailed(jsxTransformed, { filename, onWarning: options.onWarning })
    : {
        code: jsxTransformed,
        transformed: false,
        usesClassHelper: false,
        usesMemberHelper: false,
        usesParamHelper: false,
        warnings: [],
      };

  let js = stripTypesSafe(decResult.code, filename);

  const needsDecorators =
    decResult.usesClassHelper || decResult.usesMemberHelper || decResult.usesParamHelper;

  if (autoImport && (usesH || usesFragment || needsDecorators)) {
    const bindings = collectTopLevelBindings(js);
    /** @type {string[]} */
    const jsxNeeded = [];
    if (usesH && !bindings.has(factory)) {
      jsxNeeded.push(factory);
    }
    if (usesFragment && !bindings.has(fragmentFactory)) {
      jsxNeeded.push(fragmentFactory);
    }
    const decNeeded = needsDecorators
      ? collectMissingDecoratorHelpers(decResult, bindings)
      : [];

    if (runtimeImport === importSource) {
      const combined = [...jsxNeeded];
      for (const name of decNeeded) {
        if (!combined.includes(name)) combined.push(name);
      }
      js = injectFactoryImports(js, combined, importSource);
    } else {
      if (decNeeded.length > 0) {
        js = injectFactoryImports(js, decNeeded, runtimeImport);
      }
      if (jsxNeeded.length > 0) {
        js = injectFactoryImports(js, jsxNeeded, importSource);
      }
    }
  }

  return js;
}
