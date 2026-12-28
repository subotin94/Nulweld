// @ts-check
/**
 * Zero-dependency SCSS compiler for Nulweld (Node 22 built-ins only).
 *
 * Supports:
 * - Single-line `//` comments (preserving `http://`, `https://`, `data:`, `url(...)`, strings)
 * - `@use 'path' [as alias | *]` and `@import 'path'` partial resolution with `rootDir`
 *   path-traversal protection, symlink escape protection, workspace alias support,
 *   circular import detection, and `maxDepth`
 * - Built-in `sass:map` module (`map.has-key`, `map.get`, `map.merge`, `map.deep-merge`,
 *   `map.set`, `map.keys`, `map.values`, `map.remove`)
 * - `$variables` (`!default`, `!global`, block scoping, `alias.$var`, `#{$var}` interpolation)
 * - `@function` / `@return` (positional, default, keyword & rest params, lexical closures,
 *   namespaced calls, direct value calls & `#{...}` interpolation) and `@error`
 * - `@mixin` / `@include` (default params, keyword args, namespaced mixins, `@content` blocks)
 * - `@if` / `@else if` / `@else`, `@each`, `@for`
 * - Deep rule nesting, `&` parent selector expansion, comma-separated selector lists
 * - Bubbling `@media`, `@supports`, `@container`, `@layer`, `@starting-style`, `@scope` +
 *   preserving `@keyframes`, `@font-face`, native CSS `var(--*)`, `calc()`, `color-mix()`, `:has()`
 */

import fs from 'node:fs';
import path from 'node:path';

const BUBBLING_AT_RULES = new Set([
  'media',
  'supports',
  'container',
  'layer',
  'starting-style',
  'scope',
]);
const PRESERVED_BLOCK_AT_RULES = new Set([
  'keyframes',
  '-webkit-keyframes',
  '-moz-keyframes',
  'font-face',
  'property',
  'page',
  'counter-style',
  'font-palette-values',
]);

/**
 * Canonicalize Sass variable / mixin identifier (`_` and `-` are equivalent in Sass).
 * @param {string} name
 */
function canonName(name) {
  return name.replace(/_/g, '-');
}

/**
 * Compute 1-based `{ line, col }` at character offset `idx`.
 * @param {string} src
 * @param {number} idx
 */
function getLineCol(src, idx) {
  let line = 1;
  let col = 1;
  const limit = Math.min(idx, src.length);
  for (let i = 0; i < limit; i++) {
    if (src.charCodeAt(i) === 10) {
      line++;
      col = 1;
    } else {
      col++;
    }
  }
  return { line, col };
}

/**
 * Safely resolve realpath if target exists, otherwise return `path.resolve(p)`.
 * @param {string} p
 */
function safeRealpath(p) {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Normalize a filesystem path for Map/Set deduplication (case-insensitive on Windows).
 * @param {string} p
 */
function normalizePathKey(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Check whether `targetPath` lies strictly inside (or equals) `rootDir`.
 * Handles Windows case-insensitive drive letters cleanly.
 * @param {string} targetPath
 * @param {string} rootDir
 */
function isWithinDir(targetPath, rootDir) {
  const normTarget =
    process.platform === 'win32'
      ? path.resolve(targetPath).toLowerCase()
      : path.resolve(targetPath);
  const normRoot =
    process.platform === 'win32'
      ? path.resolve(rootDir).toLowerCase()
      : path.resolve(rootDir);
  const rel = path.relative(normRoot, normTarget);
  if (rel === '') return true;
  if (
    rel === '..' ||
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith('../') ||
    path.isAbsolute(rel)
  ) {
    return false;
  }
  return true;
}

/**
 * Check if `src` at index `i` starts an unescaped `url(` function token.
 * @param {string} src
 * @param {number} i
 */
function isUrlStart(src, i) {
  if (i + 4 > src.length) return false;
  const slice = src.slice(i, i + 4).toLowerCase();
  if (slice !== 'url(') return false;
  if (i > 0) {
    const prev = src[i - 1];
    if (/[a-zA-Z0-9_-]/.test(prev)) return false;
  }
  return true;
}

/**
 * Strip `// ...` single-line comments and `/* ... *\/` block comments while preserving
 * line numbers, quoted strings, and unquoted `url(...)` values (`http://`, `https://`, `data:...`).
 * @param {string} source
 * @param {string} filename
 * @returns {string}
 */
function stripComments(source, filename) {
  let out = '';
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i];

    // Quoted strings: preserve verbatim
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i++;
      while (i < len) {
        const c = source[i];
        out += c;
        i++;
        if (c === '\\' && i < len) {
          out += source[i];
          i++;
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }

    // url(...) — preserve unquoted URLs containing `//` or `/*` (e.g. https://, data:image/svg+xml)
    if (isUrlStart(source, i)) {
      out += source.slice(i, i + 4);
      i += 4;
      while (i < len && /\s/.test(source[i])) {
        out += source[i++];
      }
      if (i < len && (source[i] === '"' || source[i] === "'")) {
        const quote = source[i];
        out += quote;
        i++;
        while (i < len) {
          const c = source[i];
          out += c;
          i++;
          if (c === '\\' && i < len) {
            out += source[i];
            i++;
            continue;
          }
          if (c === quote) break;
        }
        // Copy until closing ')'
        while (i < len) {
          const c = source[i];
          out += c;
          i++;
          if (c === ')') break;
        }
      } else {
        // Unquoted url(...)
        let parenDepth = 1;
        while (i < len && parenDepth > 0) {
          const c = source[i];
          out += c;
          i++;
          if (c === '\\' && i < len) {
            out += source[i];
            i++;
            continue;
          }
          if (c === '(') parenDepth++;
          else if (c === ')') parenDepth--;
        }
      }
      continue;
    }

    // Single-line comment `// ...`
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') {
        i++;
      }
      continue;
    }

    // Block comment `/* ... */` — strip while preserving newlines for line accuracy
    if (ch === '/' && source[i + 1] === '*') {
      const startPos = i;
      i += 2;
      let closed = false;
      while (i < len) {
        if (source[i] === '*' && source[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        if (source[i] === '\n') out += '\n';
        i++;
      }
      if (!closed) {
        const { line, col } = getLineCol(source, startPos);
        throw new SyntaxError(`Unclosed block comment in ${filename}:${line}:${col}`);
      }
      out += ' ';
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

/**
 * Split a string by a single-character separator at top-level (ignoring strings, parens, brackets, braces).
 * @param {string} str
 * @param {string} sep
 * @returns {string[]}
 */
function splitTopLevel(str, sep) {
  /** @type {string[]} */
  const parts = [];
  let start = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let i = 0;

  while (i < str.length) {
    const ch = str[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < str.length) {
        if (str[i] === '\\') {
          i += 2;
          continue;
        }
        if (str[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (ch === '[') bracket++;
    else if (ch === ']' && bracket > 0) bracket--;
    else if (ch === '{') brace++;
    else if (ch === '}' && brace > 0) brace--;
    else if (ch === sep && paren === 0 && bracket === 0 && brace === 0) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
    i++;
  }
  parts.push(str.slice(start));
  return parts;
}

/**
 * Strip balanced outer parentheses from `expr`, ignoring parentheses inside quoted strings.
 * @param {string} expr
 * @returns {string}
 */
function stripOuterParens(expr) {
  let s = expr.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < s.length - 1; i++) {
      const ch = s[i];
      if (ch === '"' || ch === "'") {
        const q = ch;
        i++;
        while (i < s.length - 1) {
          if (s[i] === '\\') {
            i += 2;
            continue;
          }
          if (s[i] === q) break;
          i++;
        }
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

/**
 * Split a string by top-level whitespace (ignoring whitespace inside quoted strings,
 * parentheses, brackets, and braces).
 * @param {string} str
 * @returns {string[]}
 */
function splitTopLevelWhitespace(str) {
  /** @type {string[]} */
  const parts = [];
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let i = 0;
  const len = str.length;

  while (i < len) {
    while (i < len && /\s/.test(str[i])) i++;
    if (i >= len) break;
    const start = i;
    while (i < len) {
      const ch = str[i];
      if (ch === '"' || ch === "'") {
        const q = ch;
        i++;
        while (i < len) {
          if (str[i] === '\\') {
            i += 2;
            continue;
          }
          if (str[i] === q) {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      if (ch === '(') paren++;
      else if (ch === ')' && paren > 0) paren--;
      else if (ch === '[') bracket++;
      else if (ch === ']' && bracket > 0) bracket--;
      else if (ch === '{') brace++;
      else if (ch === '}' && brace > 0) brace--;
      else if (/\s/.test(ch) && paren === 0 && bracket === 0 && brace === 0) {
        break;
      }
      i++;
    }
    parts.push(str.slice(start, i));
  }
  return parts;
}

/**
 * Find first index of `targetChar` at top-level (outside strings, parens, brackets, braces).
 * @param {string} str
 * @param {string} targetChar
 * @returns {number}
 */
function indexOfTopLevel(str, targetChar) {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let i = 0;

  while (i < str.length) {
    const ch = str[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < str.length) {
        if (str[i] === '\\') {
          i += 2;
          continue;
        }
        if (str[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (ch === '[') bracket++;
    else if (ch === ']' && bracket > 0) bracket--;
    else if (ch === '{') brace++;
    else if (ch === '}' && brace > 0) brace--;
    else if (ch === targetChar && paren === 0 && bracket === 0 && brace === 0) {
      return i;
    }
    i++;
  }
  return -1;
}

/**
 * Given `src[openIdx] === '{'`, find the matching closing `}` index.
 * @param {string} src
 * @param {number} openIdx
 * @param {number} end
 * @param {string} filename
 * @returns {number}
 */
function findMatchingBrace(src, openIdx, end, filename) {
  let depth = 0;
  let i = openIdx;

  while (i < end) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < end) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }

  const { line, col } = getLineCol(src, openIdx);
  throw new SyntaxError(`Unclosed '{' in ${filename}:${line}:${col}`);
}

/**
 * Scan from `pos` to the first top-level `;`, `{`, or `}` (respecting strings, parens,
 * brackets, and `#{...}` interpolation).
 * @param {string} src
 * @param {number} pos
 * @param {number} end
 */
function scanStatementHeader(src, pos, end) {
  let i = pos;
  let paren = 0;
  let bracket = 0;
  let interp = 0;

  while (i < end) {
    const ch = src[i];

    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < end) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    if (ch === '#' && src[i + 1] === '{') {
      interp++;
      i += 2;
      continue;
    }

    if (ch === '{') {
      if (interp > 0) {
        interp++;
        i++;
        continue;
      }
      if (paren === 0 && bracket === 0) {
        return { text: src.slice(pos, i), delim: '{', next: i };
      }
      i++;
      continue;
    }

    if (ch === '}') {
      if (interp > 0) {
        interp--;
        i++;
        continue;
      }
      if (paren === 0 && bracket === 0) {
        return { text: src.slice(pos, i), delim: '}', next: i };
      }
      i++;
      continue;
    }

    if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (ch === '[') bracket++;
    else if (ch === ']' && bracket > 0) bracket--;
    else if (ch === ';' && paren === 0 && bracket === 0 && interp === 0) {
      return { text: src.slice(pos, i), delim: ';', next: i };
    }

    i++;
  }

  return { text: src.slice(pos, end), delim: '', next: end };
}

/**
 * Given `src[openIdx] === '('`, find the matching closing `)` index (respecting quotes & escapes).
 * @param {string} src
 * @param {number} openIdx
 * @param {number} end
 * @param {string} filename
 * @returns {number}
 */
function findMatchingParen(src, openIdx, end, filename) {
  let depth = 0;
  let i = openIdx;

  while (i < end) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < end) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }

  const { line, col } = getLineCol(src, openIdx);
  throw new SyntaxError(`Unclosed '(' in ${filename}:${line}:${col}`);
}

/**
 * Parse a `@mixin` or `@function` parameter list: `($a, $b: 12px, $rest...)`.
 * @param {string} raw
 * @param {'mixin' | 'function'} [kind='mixin']
 */
function parseParamList(raw, kind = 'mixin') {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const items = splitTopLevel(trimmed, ',');
  /** @type {Array<{ name: string, defaultExpr: string | null, isRest: boolean }>} */
  const params = [];

  for (const item of items) {
    const s = item.trim();
    if (!s) continue;
    const colonIdx = indexOfTopLevel(s, ':');
    let namePart = s;
    let defaultExpr = null;
    if (colonIdx !== -1) {
      namePart = s.slice(0, colonIdx).trim();
      defaultExpr = s.slice(colonIdx + 1).trim();
    }
    let isRest = false;
    if (namePart.endsWith('...')) {
      isRest = true;
      namePart = namePart.slice(0, -3).trim();
    }
    if (!namePart.startsWith('$')) {
      throw new SyntaxError(`Invalid ${kind} parameter "${s}" (expected $name)`);
    }
    params.push({
      name: canonName(namePart.slice(1)),
      defaultExpr,
      isRest,
    });
  }
  return params;
}

/**
 * Parse a `@mixin` or `@function` declaration signature `name[(params)]`.
 * @param {'mixin' | 'function'} kind
 * @param {string} atParams
 * @param {string} filename
 * @param {number} stmtStart
 * @param {string} src
 * @param {boolean} requireParens
 */
function parseCallableSignature(kind, atParams, filename, stmtStart, src, requireParens) {
  const parenIdx = atParams.indexOf('(');
  const name = (parenIdx === -1 ? atParams : atParams.slice(0, parenIdx)).trim();
  let paramsRaw = '';

  if (parenIdx !== -1) {
    let pDepth = 0;
    let closeParenIdx = -1;
    let q = null;
    for (let k = parenIdx; k < atParams.length; k++) {
      const ch = atParams[k];
      if (q) {
        if (ch === '\\') {
          k++;
          continue;
        }
        if (ch === q) q = null;
      } else if (ch === '"' || ch === "'") {
        q = ch;
      } else if (ch === '(') {
        pDepth++;
      } else if (ch === ')') {
        pDepth--;
        if (pDepth === 0) {
          closeParenIdx = k;
          break;
        }
      }
    }
    if (closeParenIdx === -1) {
      const { line, col } = getLineCol(src, stmtStart);
      throw new SyntaxError(
        `Unclosed '(' in @${kind} "${name || atParams}" parameter list in ${filename}:${line}:${col}`,
      );
    }
    const trailingAfterParams = atParams.slice(closeParenIdx + 1).trim();
    if (trailingAfterParams) {
      const { line, col } = getLineCol(src, stmtStart);
      throw new SyntaxError(
        `Unexpected trailing syntax "${trailingAfterParams}" after @${kind} "${name}" parameter list in ${filename}:${line}:${col}`,
      );
    }
    paramsRaw = atParams.slice(parenIdx + 1, closeParenIdx);
  } else if (requireParens) {
    const { line, col } = getLineCol(src, stmtStart);
    throw new SyntaxError(
      `Missing '(' in @${kind} "${name || atParams}" parameter list in ${filename}:${line}:${col}`,
    );
  }

  if (!name) {
    const { line, col } = getLineCol(src, stmtStart);
    throw new SyntaxError(`Missing @${kind} name in ${filename}:${line}:${col}`);
  }

  return {
    name: canonName(name),
    params: parseParamList(paramsRaw, kind),
  };
}

/**
 * Parse positional & keyword arguments inside `(...)` for `@include` or Sass function calls.
 * @param {string} argsRaw
 * @returns {Array<{ name: string | null, expr: string }>}
 */
function parseCallArgs(argsRaw) {
  /** @type {Array<{ name: string | null, expr: string }>} */
  const args = [];
  if (!argsRaw.trim()) return args;
  for (const part of splitTopLevel(argsRaw, ',')) {
    const s = part.trim();
    if (!s) continue;
    // Check for keyword argument `$param: value`
    const colonIdx = indexOfTopLevel(s, ':');
    if (colonIdx !== -1) {
      const lhs = s.slice(0, colonIdx).trim();
      if (/^\$[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(lhs)) {
        args.push({
          name: canonName(lhs.slice(1)),
          expr: s.slice(colonIdx + 1).trim(),
        });
        continue;
      }
    }
    args.push({ name: null, expr: s });
  }
  return args;
}

/**
 * Parse `@include [ns.]name[(args)]` header text.
 * @param {string} raw
 * @param {string} filename
 * @param {number} pos
 * @param {string} src
 */
function parseIncludeHeader(raw, filename, pos, src) {
  const trimmed = raw.trim();
  const parenIdx = trimmed.indexOf('(');
  let targetPart = trimmed;
  let argsRaw = '';

  if (parenIdx !== -1) {
    targetPart = trimmed.slice(0, parenIdx).trim();
    let pDepth = 0;
    let closeParenIdx = -1;
    let q = null;
    for (let k = parenIdx; k < trimmed.length; k++) {
      const ch = trimmed[k];
      if (q) {
        if (ch === '\\') {
          k++;
          continue;
        }
        if (ch === q) q = null;
      } else if (ch === '"' || ch === "'") {
        q = ch;
      } else if (ch === '(') {
        pDepth++;
      } else if (ch === ')') {
        pDepth--;
        if (pDepth === 0) {
          closeParenIdx = k;
          break;
        }
      }
    }
    if (closeParenIdx === -1) {
      const { line, col } = getLineCol(src, pos);
      throw new SyntaxError(
        `Unclosed '(' in @include "${targetPart || trimmed}" arguments in ${filename}:${line}:${col}`,
      );
    }
    const trailingAfterArgs = trimmed.slice(closeParenIdx + 1).trim();
    if (trailingAfterArgs) {
      const { line, col } = getLineCol(src, pos);
      throw new SyntaxError(
        `Unexpected trailing syntax "${trailingAfterArgs}" after @include "${targetPart}" arguments in ${filename}:${line}:${col}`,
      );
    }
    argsRaw = trimmed.slice(parenIdx + 1, closeParenIdx);
  }

  let namespace = null;
  let name = targetPart;
  const dotIdx = targetPart.indexOf('.');
  if (dotIdx !== -1) {
    namespace = targetPart.slice(0, dotIdx).trim();
    name = targetPart.slice(dotIdx + 1).trim();
  }
  if (!name) {
    const { line, col } = getLineCol(src, pos);
    throw new SyntaxError(`Missing mixin name in @include at ${filename}:${line}:${col}`);
  }

  return { namespace, name: canonName(name), args: parseCallArgs(argsRaw) };
}

/**
 * Parse `@use 'path' [as alias | *]`.
 * @param {string} params
 * @param {string} filename
 * @param {number} pos
 * @param {string} src
 */
function parseUseParams(params, filename, pos, src) {
  const trimmed = params.trim();
  const m = trimmed.match(/^(['"])([^'"]+)\1(?:\s+as\s+(\*|[a-zA-Z_][a-zA-Z0-9_-]*))?([\s\S]*)$/);
  if (!m) {
    const { line, col } = getLineCol(src, pos);
    throw new SyntaxError(`Invalid @use syntax "${params}" in ${filename}:${line}:${col}`);
  }
  const trailing = (m[4] || '').trim();
  if (trailing) {
    const { line, col } = getLineCol(src, pos);
    if (/^with\b/i.test(trailing)) {
      throw new Error(
        `Unsupported SCSS feature "@use ... with (...)" configuration in ${filename}:${line}:${col}`,
      );
    }
    throw new SyntaxError(
      `Unexpected trailing syntax "${trailing}" in @use at ${filename}:${line}:${col}`,
    );
  }
  const specifier = m[2];
  let alias = m[3] || null;
  if (!alias) {
    if (specifier.startsWith('sass:')) {
      alias = specifier.slice('sass:'.length);
    } else {
      // Default Sass namespace: stem without leading '_' and '.scss'
      const base = path.basename(specifier).replace(/\.scss$/i, '').replace(/^_/, '');
      alias = base;
    }
  }
  return { specifier, alias };
}

/**
 * Detect whether an `@import` statement should be preserved as native CSS `@import`.
 * @param {string} params
 */
function isNativeCssImport(params) {
  const trimmed = params.trim();
  if (/^url\s*\(/i.test(trimmed)) return true;
  const parts = splitTopLevel(trimmed, ',');
  for (const part of parts) {
    const p = part.trim();
    const m = p.match(/^(['"])([^'"]+)\1(.*)$/);
    if (!m) return true;
    const spec = m[2];
    const trailing = m[3].trim();
    if (
      trailing.length > 0 ||
      /^(https?:|\/\/)/i.test(spec) ||
      /\.css(\?|#|$)/i.test(spec)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Recursive-descent parser converting comment-stripped SCSS into AST nodes.
 * @param {string} src
 * @param {number} start
 * @param {number} end
 * @param {string} filename
 * @returns {any[]}
 */
function parseBlock(src, start, end, filename) {
  /** @type {any[]} */
  const nodes = [];
  let i = start;

  while (i < end) {
    // Skip whitespace & empty semicolons
    while (i < end && (/\s/.test(src[i]) || src[i] === ';')) i++;
    if (i >= end) break;

    if (src[i] === '}') {
      const { line, col } = getLineCol(src, i);
      throw new SyntaxError(`Unexpected '}' in ${filename}:${line}:${col}`);
    }

    const stmtStart = i;
    const { text, delim, next } = scanStatementHeader(src, i, end);
    const header = text.trim();

    if (!header) {
      i = delim ? next + 1 : end;
      continue;
    }

    // ── At-rules ───────────────────────────────────────────────────────────
    if (header.startsWith('@')) {
      const atMatch = header.match(/^@([a-zA-Z_-][a-zA-Z0-9_-]*)\b([\s\S]*)$/);
      if (!atMatch) {
        const { line, col } = getLineCol(src, stmtStart);
        throw new SyntaxError(`Invalid at-rule "${header}" in ${filename}:${line}:${col}`);
      }
      const atName = atMatch[1].toLowerCase();
      const atParams = atMatch[2].trim();

      if (delim === '{') {
        const closeBrace = findMatchingBrace(src, next, end, filename);
        const innerStart = next + 1;
        const innerEnd = closeBrace;
        i = closeBrace + 1;

        if (atName === 'mixin') {
          const sig = parseCallableSignature('mixin', atParams, filename, stmtStart, src, false);
          nodes.push({
            type: 'mixin',
            name: sig.name,
            params: sig.params,
            body: parseBlock(src, innerStart, innerEnd, filename),
            pos: stmtStart,
          });
          continue;
        }

        if (atName === 'function') {
          const sig = parseCallableSignature('function', atParams, filename, stmtStart, src, true);
          const { line, col } = getLineCol(src, stmtStart);
          nodes.push({
            type: 'function',
            name: sig.name,
            params: sig.params,
            body: parseBlock(src, innerStart, innerEnd, filename),
            pos: stmtStart,
            line,
            col,
          });
          continue;
        }

        if (atName === 'include') {
          const inc = parseIncludeHeader(atParams, filename, stmtStart, src);
          nodes.push({
            type: 'include',
            ...inc,
            contentBody: parseBlock(src, innerStart, innerEnd, filename),
            pos: stmtStart,
          });
          continue;
        }

        if (atName === 'if') {
          nodes.push({
            type: 'if',
            branches: [
              {
                cond: atParams,
                body: parseBlock(src, innerStart, innerEnd, filename),
              },
            ],
            elseBody: null,
            pos: stmtStart,
          });
          continue;
        }

        if (atName === 'each') {
          const eachMatch = atParams.match(/^(\$[a-zA-Z_-][a-zA-Z0-9_-]*(?:\s*,\s*\$[a-zA-Z_-][a-zA-Z0-9_-]*)*)\s+in\s+([\s\S]+)$/);
          if (!eachMatch) {
            const { line, col } = getLineCol(src, stmtStart);
            throw new SyntaxError(`Invalid @each syntax "${atParams}" in ${filename}:${line}:${col}`);
          }
          const vars = eachMatch[1]
            .split(',')
            .map((v) => canonName(v.trim().slice(1)));
          nodes.push({
            type: 'each',
            vars,
            listExpr: eachMatch[2].trim(),
            body: parseBlock(src, innerStart, innerEnd, filename),
            pos: stmtStart,
          });
          continue;
        }

        if (atName === 'for') {
          const forMatch = atParams.match(/^\$([a-zA-Z_-][a-zA-Z0-9_-]*)\s+from\s+(.+?)\s+(through|to)\s+(.+)$/);
          if (!forMatch) {
            const { line, col } = getLineCol(src, stmtStart);
            throw new SyntaxError(`Invalid @for syntax "${atParams}" in ${filename}:${line}:${col}`);
          }
          nodes.push({
            type: 'for',
            varName: canonName(forMatch[1]),
            fromExpr: forMatch[2].trim(),
            inclusive: forMatch[3] === 'through',
            toExpr: forMatch[4].trim(),
            body: parseBlock(src, innerStart, innerEnd, filename),
            pos: stmtStart,
          });
          continue;
        }

        if (atName === 'else') {
          const prev = nodes[nodes.length - 1];
          if (!prev || prev.type !== 'if') {
            const { line, col } = getLineCol(src, stmtStart);
            throw new SyntaxError(`@else without matching @if in ${filename}:${line}:${col}`);
          }
          const body = parseBlock(src, innerStart, innerEnd, filename);
          if (/^if\b/i.test(atParams)) {
            prev.branches.push({
              cond: atParams.replace(/^if\b/i, '').trim(),
              body,
            });
          } else {
            prev.elseBody = body;
          }
          continue;
        }

        if (PRESERVED_BLOCK_AT_RULES.has(atName)) {
          nodes.push({
            type: 'preserved-at-block',
            name: atName,
            params: atParams,
            rawBody: src.slice(innerStart, innerEnd),
            pos: stmtStart,
          });
          continue;
        }

        if (BUBBLING_AT_RULES.has(atName)) {
          nodes.push({
            type: 'at-block',
            name: atName,
            params: atParams,
            body: parseBlock(src, innerStart, innerEnd, filename),
            pos: stmtStart,
          });
          continue;
        }

        if (atName === 'at-root') {
          const { line, col } = getLineCol(src, stmtStart);
          throw new Error(
            `Unsupported SCSS directive "@at-root" in ${filename}:${line}:${col} (write top-level rules directly instead)`,
          );
        }

        // Unknown at-rule with block: preserve cleanly
        nodes.push({
          type: 'preserved-at-block',
          name: atName,
          params: atParams,
          rawBody: src.slice(innerStart, innerEnd),
          pos: stmtStart,
        });
        continue;
      }

      // Statement at-rule (terminated by `;` or end of block)
      i = delim === ';' ? next + 1 : next;

      if (atName === 'mixin' || atName === 'function') {
        const { line, col } = getLineCol(src, stmtStart);
        const parenIdx = atParams.indexOf('(');
        if (parenIdx !== -1) {
          let pDepth = 0;
          let q = null;
          for (let k = parenIdx; k < atParams.length; k++) {
            const ch = atParams[k];
            if (q) {
              if (ch === '\\') { k++; continue; }
              if (ch === q) q = null;
            } else if (ch === '"' || ch === "'") {
              q = ch;
            } else if (ch === '(') {
              pDepth++;
            } else if (ch === ')') {
              pDepth--;
              if (pDepth === 0) break;
            }
          }
          if (pDepth !== 0) {
            const name = atParams.slice(0, parenIdx).trim();
            throw new SyntaxError(
              `Unclosed '(' in @${atName} "${name || atParams}" parameter list in ${filename}:${line}:${col}`,
            );
          }
        }
        throw new SyntaxError(`Missing '{' block for @${atName} "${atParams}" in ${filename}:${line}:${col}`);
      }

      if (atName === 'return') {
        const { line, col } = getLineCol(src, stmtStart);
        if (!atParams) {
          throw new SyntaxError(`Missing return expression in @return at ${filename}:${line}:${col}`);
        }
        nodes.push({
          type: 'return',
          expr: atParams,
          pos: stmtStart,
          line,
          col,
        });
        continue;
      }

      if (atName === 'error') {
        const { line, col } = getLineCol(src, stmtStart);
        nodes.push({
          type: 'error',
          expr: atParams,
          pos: stmtStart,
          line,
          col,
        });
        continue;
      }

      if (atName === 'forward') {
        const { line, col } = getLineCol(src, stmtStart);
        throw new Error(
          `Unsupported SCSS directive "@forward" in ${filename}:${line}:${col} (use "@use" or "@import" instead)`,
        );
      }

      if (atName === 'extend') {
        const { line, col } = getLineCol(src, stmtStart);
        throw new Error(
          `Unsupported SCSS directive "@extend" in ${filename}:${line}:${col} (use "@mixin" / "@include" instead)`,
        );
      }

      if (atName === 'use') {
        nodes.push({
          type: 'use',
          ...parseUseParams(atParams, filename, stmtStart, src),
          pos: stmtStart,
        });
        continue;
      }

      if (atName === 'import') {
        if (isNativeCssImport(atParams)) {
          nodes.push({
            type: 'at-stmt',
            name: 'import',
            params: atParams,
            pos: stmtStart,
          });
        } else {
          const specifiers = splitTopLevel(atParams, ',')
            .map((p) => {
              const m = p.trim().match(/^(['"])([^'"]+)\1$/);
              return m ? m[2] : '';
            })
            .filter(Boolean);
          nodes.push({
            type: 'import',
            specifiers,
            pos: stmtStart,
          });
        }
        continue;
      }

      if (atName === 'include') {
        const inc = parseIncludeHeader(atParams, filename, stmtStart, src);
        nodes.push({
          type: 'include',
          ...inc,
          contentBody: null,
          pos: stmtStart,
        });
        continue;
      }

      if (atName === 'content') {
        nodes.push({ type: 'content', pos: stmtStart });
        continue;
      }

      nodes.push({
        type: 'at-stmt',
        name: atName,
        params: atParams,
        pos: stmtStart,
      });
      continue;
    }

    // ── Rule block (`selector { ... }`) ────────────────────────────────────
    if (delim === '{') {
      const closeBrace = findMatchingBrace(src, next, end, filename);
      const body = parseBlock(src, next + 1, closeBrace, filename);
      nodes.push({
        type: 'rule',
        selector: header,
        body,
        pos: stmtStart,
      });
      i = closeBrace + 1;
      continue;
    }

    // Advance past `;` (or leave `}` for parent block)
    i = delim === ';' ? next + 1 : next;

    // ── Variable declaration (`$var: value [!default] [!global]`) ──────────
    if (header.startsWith('$')) {
      const colonIdx = indexOfTopLevel(header, ':');
      if (colonIdx === -1) {
        const { line, col } = getLineCol(src, stmtStart);
        throw new SyntaxError(`Invalid variable declaration "${header}" in ${filename}:${line}:${col}`);
      }
      const rawName = header.slice(1, colonIdx).trim();
      let rawVal = header.slice(colonIdx + 1).trim();
      let isDefault = false;
      let isGlobal = false;

      // Strip trailing Sass flags (!default / !global) in any order (including spaceless `10px!default`, outside quotes/parens)
      const isUnquotedTailIndex = (str, targetIdx) => {
        let q = null;
        let paren = 0;
        for (let k = 0; k < targetIdx; k++) {
          const ch = str[k];
          if (q) {
            if (ch === '\\') {
              k++;
              continue;
            }
            if (ch === q) q = null;
          } else if (ch === '"' || ch === "'") {
            q = ch;
          } else if (ch === '(') {
            paren++;
          } else if (ch === ')' && paren > 0) {
            paren--;
          }
        }
        return q === null && paren === 0;
      };
      while (true) {
        const defaultMatch = /!default$/i.exec(rawVal);
        if (defaultMatch && isUnquotedTailIndex(rawVal, defaultMatch.index)) {
          isDefault = true;
          rawVal = rawVal.slice(0, defaultMatch.index).trim();
          continue;
        }
        const globalMatch = /!global$/i.exec(rawVal);
        if (globalMatch && isUnquotedTailIndex(rawVal, globalMatch.index)) {
          isGlobal = true;
          rawVal = rawVal.slice(0, globalMatch.index).trim();
          continue;
        }
        break;
      }

      nodes.push({
        type: 'var',
        name: canonName(rawName),
        value: rawVal,
        isDefault,
        isGlobal,
        pos: stmtStart,
      });
      continue;
    }

    // ── Standard CSS declaration (`prop: value`) ───────────────────────────
    const colonIdx = indexOfTopLevel(header, ':');
    if (colonIdx === -1) {
      const { line, col } = getLineCol(src, stmtStart);
      throw new SyntaxError(`Expected ':' in declaration "${header}" at ${filename}:${line}:${col}`);
    }
    const prop = header.slice(0, colonIdx).trim();
    const value = header.slice(colonIdx + 1).trim();
    nodes.push({
      type: 'decl',
      prop,
      value,
      pos: stmtStart,
    });
  }

  return nodes;
}

/**
 * Create a lexical evaluation scope.
 * @param {any} parent
 * @param {any} [root]
 * @param {boolean} [isControlFlow]
 */
function createScope(parent = null, root = null, isControlFlow = false) {
  const scope = {
    vars: new Map(),
    mixins: new Map(),
    functions: new Map(),
    namespaces: parent ? parent.namespaces : new Map(),
    parent,
    root: null,
    isControlFlow: Boolean(isControlFlow),
  };
  scope.root = root || (parent ? parent.root : scope);
  return scope;
}

/**
 * Look up a variable by canonical name in lexical scope chain.
 * @param {any} scope
 * @param {string} name
 * @returns {{ found: boolean, value: string, owner: any }}
 */
function lookupVar(scope, name) {
  const key = canonName(name);
  let cur = scope;
  while (cur) {
    if (cur.vars.has(key)) {
      return { found: true, value: cur.vars.get(key), owner: cur };
    }
    cur = cur.parent;
  }
  return { found: false, value: '', owner: null };
}

/**
 * Look up a namespaced variable (`alias.$var`).
 * @param {any} scope
 * @param {string} ns
 * @param {string} name
 */
function lookupNamespacedVar(scope, ns, name) {
  const mod = scope.namespaces.get(ns);
  if (!mod) {
    throw new ReferenceError(`Unknown SCSS namespace "${ns}" when accessing ${ns}.$${name}`);
  }
  const key = canonName(name);
  if (!mod.vars.has(key)) {
    throw new ReferenceError(`Undefined SCSS variable "${ns}.$${name}"`);
  }
  return mod.vars.get(key);
}

/**
 * Look up a mixin (local or namespaced).
 * @param {any} scope
 * @param {string | null} ns
 * @param {string} name
 */
function lookupMixin(scope, ns, name) {
  const key = canonName(name);
  if (ns) {
    const mod = scope.namespaces.get(ns);
    if (!mod) {
      throw new ReferenceError(`Unknown SCSS namespace "${ns}" when including ${ns}.${name}`);
    }
    const def = mod.mixins.get(key);
    if (!def) {
      throw new ReferenceError(`Undefined SCSS mixin "${ns}.${name}"`);
    }
    return def;
  }
  let cur = scope;
  while (cur) {
    if (cur.mixins.has(key)) return cur.mixins.get(key);
    cur = cur.parent;
  }
  throw new ReferenceError(`Undefined SCSS mixin "${name}"`);
}

/**
 * Look up a local/unqualified Sass `@function` (or `*`-imported function) in lexical scope chain.
 * Returns `null` when not found so native CSS functions (`var()`, `calc()`, `color-mix()`, etc.)
 * pass through untouched.
 * @param {any} scope
 * @param {string} name
 */
function lookupLocalFunction(scope, name) {
  const key = canonName(name);
  let cur = scope;
  while (cur) {
    if (cur.functions && cur.functions.has(key)) {
      return cur.functions.get(key);
    }
    cur = cur.parent;
  }
  return null;
}

/**
 * Look up a namespaced Sass function (`alias.fn(...)`).
 * @param {any} scope
 * @param {string} ns
 * @param {string} name
 * @param {string} filename
 */
function lookupNamespacedFunction(scope, ns, name, filename) {
  const mod = scope.namespaces.get(ns);
  if (!mod) {
    throw new ReferenceError(
      `Unknown SCSS namespace "${ns}" when calling ${ns}.${name}() in ${filename}`,
    );
  }
  const key = canonName(name);
  const fn = mod.functions ? mod.functions.get(key) : null;
  if (!fn) {
    throw new ReferenceError(`Undefined SCSS function "${ns}.${name}" in ${filename}`);
  }
  return fn;
}

/**
 * Unquote a single quoted string literal (used by Sass `#{...}` interpolation).
 * Leaves multi-string lists like `"Segoe UI", "Arial"` intact.
 * @param {string} val
 */
function unquote(val) {
  const t = val.trim();
  if (t.length < 2) return t;
  const q = t[0];
  if ((q !== '"' && q !== "'") || t[t.length - 1] !== q) return t;
  for (let i = 1; i < t.length - 1; i++) {
    if (t[i] === '\\') {
      i++;
      if (i === t.length - 1) return t; // final quote is escaped
      continue;
    }
    if (t[i] === q) {
      return t; // multi-string value (e.g. `"Segoe UI", "Arial"`)
    }
  }
  return t.slice(1, -1);
}

/**
 * Replace `#{...}` interpolations anywhere in a string (selectors, property names,
 * string literals, at-rule params, or CSS values).
 * @param {string} str
 * @param {any} scope
 * @param {string} filename
 * @param {any} [ctx]
 * @param {number} [depth]
 * @returns {string}
 */
function evalInterpolations(str, scope, filename, ctx = null, depth = 0) {
  if (!str.includes('#{')) return str;
  let out = '';
  let i = 0;

  while (i < str.length) {
    if (str[i] === '#' && str[i + 1] === '{') {
      const openIdx = i + 1;
      const closeIdx = findMatchingBrace(str, openIdx, str.length, filename);
      const inner = str.slice(openIdx + 1, closeIdx).trim();
      const evaluated = evalValue(inner, scope, filename, ctx, depth);
      out += unquote(evaluated);
      i = closeIdx + 1;
      continue;
    }
    out += str[i++];
  }

  return out;
}

/**
 * Evaluate SCSS `$var`, `alias.$var`, `alias.fn(...)`, user-defined `fn(...)`, and `#{...}`
 * inside a value expression, leaving strings (except `#{...}`), CSS custom properties (`--foo`),
 * `var(--foo)`, `calc(...)`, `color-mix(...)`, and `url(...)` completely intact.
 * @param {string} raw
 * @param {any} scope
 * @param {string} filename
 * @param {any} [ctx]
 * @param {number} [depth]
 * @returns {string}
 */
function evalValue(raw, scope, filename, ctx = null, depth = 0) {
  if (ctx && depth > ctx.maxDepth) {
    throw new Error(`SCSS maximum recursion depth (${ctx.maxDepth}) exceeded in "${filename}"`);
  }

  let out = '';
  const len = raw.length;
  let i = 0;

  while (i < len) {
    const ch = raw[i];

    // Interpolation `#{...}`
    if (ch === '#' && raw[i + 1] === '{') {
      const closeIdx = findMatchingBrace(raw, i + 1, len, filename);
      const inner = raw.slice(i + 2, closeIdx).trim();
      out += unquote(evalValue(inner, scope, filename, ctx, depth));
      i = closeIdx + 1;
      continue;
    }

    // Quoted strings: preserve quotes, only expand `#{...}` inside
    if (ch === '"' || ch === "'") {
      const q = ch;
      let s = ch;
      i++;
      while (i < len) {
        const c = raw[i];
        s += c;
        i++;
        if (c === '\\' && i < len) {
          s += raw[i];
          i++;
          continue;
        }
        if (c === q) break;
      }
      out += evalInterpolations(s, scope, filename, ctx, depth);
      continue;
    }

    // url(...): expand Sass `$var` / `ns.$var` expressions while preserving raw http(s):/data: URLs
    if (isUrlStart(raw, i)) {
      let s = raw.slice(i, i + 4);
      i += 4;
      let pDepth = 1;
      while (i < len && pDepth > 0) {
        const c = raw[i];
        s += c;
        i++;
        if (c === '"' || c === "'") {
          const q = c;
          while (i < len) {
            const sc = raw[i];
            s += sc;
            i++;
            if (sc === '\\' && i < len) {
              s += raw[i];
              i++;
              continue;
            }
            if (sc === q) break;
          }
          continue;
        }
        if (c === '(') pDepth++;
        else if (c === ')') pDepth--;
      }
      if (s.endsWith(')')) {
        const inner = s.slice(4, -1);
        const innerTrim = inner.trim();
        if (
          innerTrim.length > 0 &&
          innerTrim[0] !== '"' &&
          innerTrim[0] !== "'" &&
          !/^(?:https?:|data:|\/\/)/i.test(innerTrim) &&
          innerTrim.includes('$')
        ) {
          out += `url(${evalValue(innerTrim, scope, filename, ctx, depth)})`;
          continue;
        }
      }
      out += evalInterpolations(s, scope, filename, ctx, depth);
      continue;
    }

    // Namespaced variable (`alias.$var`), namespaced function call (`alias.fn(...)`),
    // or unqualified function call (`fn(...)`, allowing unary minus like `-tokens.$gap` / `-my-fn(...)`)
    if (/[a-zA-Z_-]/.test(ch)) {
      // Preserve CSS custom property prefixes `--*` untouched
      if (ch === '-' && raw[i + 1] === '-') {
        out += '--';
        i += 2;
        continue;
      }

      const prev = i > 0 ? raw[i - 1] : '';
      const prevPrev = i > 1 ? raw[i - 2] : '';
      const isUnaryMinus = prev === '-' && !/[a-zA-Z0-9_-]/.test(prevPrev);
      const isBoundary = !/[a-zA-Z0-9_-]/.test(prev) || isUnaryMinus;

      if (isBoundary && prev !== '.') {
        if (ch !== '-') {
          // 1. Namespaced variable: `alias.$var`
          const nsVarMatch = raw.slice(i).match(/^([a-zA-Z_][a-zA-Z0-9_-]*)\.\$([a-zA-Z_-][a-zA-Z0-9_-]*)/);
          if (nsVarMatch) {
            const val = lookupNamespacedVar(scope, nsVarMatch[1], nsVarMatch[2]);
            out += val;
            i += nsVarMatch[0].length;
            continue;
          }

          // 2. Namespaced function call: `alias.fn(...)`
          const nsFnMatch = raw.slice(i).match(/^([a-zA-Z_][a-zA-Z0-9_-]*)\.([a-zA-Z_-][a-zA-Z0-9_-]*)\(/);
          if (nsFnMatch) {
            const ns = nsFnMatch[1];
            const fnName = nsFnMatch[2];
            const openParenIdx = i + nsFnMatch[0].length - 1;
            const closeParenIdx = findMatchingParen(raw, openParenIdx, len, filename);
            const argsRaw = raw.slice(openParenIdx + 1, closeParenIdx);
            const fnDef = lookupNamespacedFunction(scope, ns, fnName, filename);
            const parsedArgs = parseCallArgs(argsRaw);
            out += ctx.invokeFunction(fnDef, parsedArgs, scope, filename, depth + 1);
            i = closeParenIdx + 1;
            continue;
          }
        }

        // 3. Unqualified function call: `fn(...)` (invoke if registered in Sass scope;
        //    otherwise keep native CSS function name + `(` and continue scanning inside arguments)
        const fnMatch =
          ch === '-'
            ? raw.slice(i).match(/^(-[a-zA-Z_][a-zA-Z0-9_-]*)\(/)
            : raw.slice(i).match(/^([a-zA-Z_][a-zA-Z0-9_-]*)\(/);
        if (fnMatch) {
          const fnName = fnMatch[1];
          const fnDef = lookupLocalFunction(scope, fnName);
          if (fnDef) {
            const openParenIdx = i + fnMatch[0].length - 1;
            const closeParenIdx = findMatchingParen(raw, openParenIdx, len, filename);
            const argsRaw = raw.slice(openParenIdx + 1, closeParenIdx);
            const parsedArgs = parseCallArgs(argsRaw);
            out += ctx.invokeFunction(fnDef, parsedArgs, scope, filename, depth + 1);
            i = closeParenIdx + 1;
            continue;
          }
          if (ch === '-') {
            // Emit `-` alone so unary minus before a Sass function (`-my-fn(...)`) matches at i + 1
            out += '-';
            i++;
            continue;
          }
          // Native CSS function (`var(`, `calc(`, `color-mix(`, `linear-gradient(`, etc.)
          out += fnMatch[0];
          i += fnMatch[0].length;
          continue;
        }
      }
    }

    // Local / scoped variable: `$var` (including leading-hyphen private vars like `$-secret`)
    if (ch === '$' && i + 1 < len && /[a-zA-Z_-]/.test(raw[i + 1])) {
      const varMatch = raw.slice(i + 1).match(/^([a-zA-Z_-][a-zA-Z0-9_-]*)/);
      if (varMatch) {
        const res = lookupVar(scope, varMatch[1]);
        if (!res.found) {
          throw new ReferenceError(`Undefined SCSS variable "$${varMatch[1]}" in ${filename}`);
        }
        out += res.value;
        i += 1 + varMatch[1].length;
        continue;
      }
    }

    out += ch;
    i++;
  }

  return out;
}

const SASS_UNIT_CONVERSIONS = Object.freeze({
  // Absolute lengths -> px
  px: { group: 'length', factor: 1 },
  pt: { group: 'length', factor: 96 / 72 },
  pc: { group: 'length', factor: 16 },
  in: { group: 'length', factor: 96 },
  cm: { group: 'length', factor: 96 / 2.54 },
  mm: { group: 'length', factor: 96 / 25.4 },
  q: { group: 'length', factor: 96 / 101.6 },
  // Angles -> deg
  deg: { group: 'angle', factor: 1 },
  rad: { group: 'angle', factor: 180 / Math.PI },
  grad: { group: 'angle', factor: 0.9 },
  turn: { group: 'angle', factor: 360 },
  // Time -> s
  s: { group: 'time', factor: 1 },
  ms: { group: 'time', factor: 0.001 },
  // Frequency -> hz
  hz: { group: 'freq', factor: 1 },
  khz: { group: 'freq', factor: 1000 },
});

const SASS_NUMBER_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)([a-z%][a-z0-9_-]*)?$/i;

/**
 * Determine whether `str` is a single complete quoted string literal (`"..."` or `'...'`).
 * @param {string} str
 */
function isSingleQuotedString(str) {
  if (str.length < 2) return false;
  const q = str[0];
  if ((q !== '"' && q !== "'") || str[str.length - 1] !== q) return false;
  for (let i = 1; i < str.length - 1; i++) {
    if (str[i] === '\\') {
      i++;
      continue;
    }
    if (str[i] === q) return false;
  }
  return true;
}

/**
 * Classify an evaluated Sass value preserving quote, boolean, null, and numeric unit types.
 * @param {string} rawEvaluated
 */
function classifySassScalar(rawEvaluated) {
  const trimmed = rawEvaluated.trim();
  if (isSingleQuotedString(trimmed)) {
    return { kind: 'string', quoted: true, value: unquote(trimmed) };
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'true') return { kind: 'bool', value: true };
  if (lower === 'false') return { kind: 'bool', value: false };
  if (lower === 'null') return { kind: 'null', value: null };
  const numMatch = SASS_NUMBER_RE.exec(trimmed);
  if (numMatch) {
    return { kind: 'number', value: Number(numMatch[1]), unit: (numMatch[2] || '').toLowerCase() };
  }
  return { kind: 'unquoted', quoted: false, value: trimmed };
}

/**
 * Normalize two numeric Sass values into a common unit when compatible.
 * Returns `{ ok: true, a, b }` or `{ ok: false }` when units are incompatible (e.g. `px` vs `rem`).
 * @param {{ value: number, unit: string }} lhs
 * @param {{ value: number, unit: string }} rhs
 */
function normalizeComparableNumbers(lhs, rhs) {
  if (lhs.unit === rhs.unit || lhs.unit === '' || rhs.unit === '') {
    return { ok: true, a: lhs.value, b: rhs.value };
  }
  const lu = SASS_UNIT_CONVERSIONS[lhs.unit];
  const ru = SASS_UNIT_CONVERSIONS[rhs.unit];
  if (lu && ru && lu.group === ru.group) {
    return { ok: true, a: lhs.value * lu.factor, b: rhs.value * ru.factor };
  }
  return { ok: false, a: lhs.value, b: rhs.value };
}

/**
 * Evaluate Sass `==` equality preserving quote/type distinctions (`"false" == false` is `false`,
 * `"10px" == 10px` is `false`, `10px == 2rem` is `false`, `"foo" == 'foo'` is `true`).
 * @param {ReturnType<typeof classifySassScalar>} lhs
 * @param {ReturnType<typeof classifySassScalar>} rhs
 */
function sassValuesEqual(lhs, rhs) {
  if (lhs.kind === 'bool' || rhs.kind === 'bool') {
    return lhs.kind === 'bool' && rhs.kind === 'bool' && lhs.value === rhs.value;
  }
  if (lhs.kind === 'null' || rhs.kind === 'null') {
    return lhs.kind === 'null' && rhs.kind === 'null';
  }
  if (lhs.kind === 'number' || rhs.kind === 'number') {
    if (lhs.kind !== 'number' || rhs.kind !== 'number') return false;
    const norm = normalizeComparableNumbers(lhs, rhs);
    if (!norm.ok) return false;
    return Math.abs(norm.a - norm.b) <= 1e-9;
  }
  return lhs.value === rhs.value;
}

/**
 * Check whether `str` is wrapped by a single matching pair of outer parentheses `(...)`.
 * @param {string} str
 */
function hasWrappingParens(str) {
  if (str.length < 2 || str[0] !== '(' || str[str.length - 1] !== ')') return false;
  let depth = 0;
  for (let i = 0; i < str.length - 1; i++) {
    const ch = str[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < str.length - 1) {
        if (str[i] === '\\') {
          i += 2;
          continue;
        }
        if (str[i] === q) break;
        i++;
      }
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return false;
    }
  }
  return depth === 1;
}

/**
 * Find index of an entry matching `keyScalar` in a parsed Sass map entry array.
 * @param {Array<{ rawKey: string, keyScalar: ReturnType<typeof classifySassScalar>, value: string }>} entries
 * @param {ReturnType<typeof classifySassScalar>} keyScalar
 */
function findMapEntryIndex(entries, keyScalar) {
  for (let i = 0; i < entries.length; i++) {
    if (sassValuesEqual(entries[i].keyScalar, keyScalar)) return i;
  }
  return -1;
}

/**
 * Try to parse a Sass map string (`()`, `(k: v, ...)`) into an ordered entry list.
 * @param {string} raw
 * @returns {{ ok: true, entries: Array<{ rawKey: string, keyScalar: ReturnType<typeof classifySassScalar>, value: string }> } | { ok: false, error: string }}
 */
function tryParseSassMap(raw) {
  const trimmed = String(raw ?? '').trim();
  if (trimmed === '()') {
    return { ok: true, entries: [] };
  }
  if (!hasWrappingParens(trimmed)) {
    return { ok: false, error: `expected a Sass map, got "${trimmed}"` };
  }
  let inner = trimmed.slice(1, -1).trim();
  while (inner && inner !== '()' && hasWrappingParens(inner) && indexOfTopLevel(inner, ':') === -1) {
    inner = inner.slice(1, -1).trim();
  }
  if (!inner || inner === '()') {
    return { ok: true, entries: [] };
  }
  const parts = splitTopLevel(inner, ',');
  /** @type {Array<{ rawKey: string, keyScalar: ReturnType<typeof classifySassScalar>, value: string }>} */
  const entries = [];
  for (const part of parts) {
    const item = part.trim();
    if (!item) continue;
    const colonIdx = indexOfTopLevel(item, ':');
    if (colonIdx === -1) {
      return { ok: false, error: `invalid Sass map entry "${item}"` };
    }
    const rawKey = item.slice(0, colonIdx).trim();
    const value = item.slice(colonIdx + 1).trim();
    const keyScalar = classifySassScalar(rawKey);
    const existingIdx = findMapEntryIndex(entries, keyScalar);
    if (existingIdx !== -1) {
      entries[existingIdx] = { rawKey, keyScalar, value };
    } else {
      entries.push({ rawKey, keyScalar, value });
    }
  }
  return { ok: true, entries };
}

/**
 * Parse a Sass map string or throw a clear compile error naming `fnName`.
 * @param {string} raw
 * @param {string} fnName
 * @param {string} filename
 */
function parseSassMap(raw, fnName, filename) {
  const parsed = tryParseSassMap(raw);
  if (!parsed.ok) {
    throw new Error(`${fnName}(): ${parsed.error} in ${filename}`);
  }
  return parsed.entries;
}

/**
 * Serialize a parsed Sass map entry list back into canonical Sass map syntax.
 * @param {Array<{ rawKey: string, value: string }>} entries
 */
function serializeSassMap(entries) {
  if (entries.length === 0) return '()';
  return `(${entries.map((e) => `${e.rawKey}: ${e.value}`).join(', ')})`;
}

/**
 * Merge two parsed Sass map entry lists (updating matching keys in place, appending new ones).
 * @param {Array<{ rawKey: string, keyScalar: any, value: string }>} baseEntries
 * @param {Array<{ rawKey: string, keyScalar: any, value: string }>} patchEntries
 * @param {boolean} [deep]
 */
function mergeSassMapEntries(baseEntries, patchEntries, deep = false) {
  const out = baseEntries.map((e) => ({ ...e }));
  for (const patch of patchEntries) {
    const idx = findMapEntryIndex(out, patch.keyScalar);
    if (idx !== -1) {
      if (deep) {
        const a = tryParseSassMap(out[idx].value);
        const b = tryParseSassMap(patch.value);
        if (a.ok && b.ok) {
          out[idx] = {
            ...out[idx],
            value: serializeSassMap(mergeSassMapEntries(a.entries, b.entries, true)),
          };
          continue;
        }
      }
      out[idx] = { ...out[idx], value: patch.value };
    } else {
      out.push({ ...patch });
    }
  }
  return out;
}

/**
 * Recursively set or merge a nested path inside a Sass map.
 * @param {Array<{ rawKey: string, keyScalar: any, value: string }>} entries
 * @param {string[]} rawKeys
 * @param {string} leafValue
 * @param {boolean} mergeLeaf
 * @param {string} fnName
 * @param {string} filename
 */
function setNestedSassMapEntries(entries, rawKeys, leafValue, mergeLeaf, fnName, filename) {
  const out = entries.map((e) => ({ ...e }));
  const rawKey = rawKeys[0];
  const keyScalar = classifySassScalar(rawKey);
  const idx = findMapEntryIndex(out, keyScalar);

  if (rawKeys.length === 1) {
    if (mergeLeaf) {
      const patchEntries = parseSassMap(leafValue, fnName, filename);
      const existing = idx !== -1 ? tryParseSassMap(out[idx].value) : null;
      const merged =
        existing && existing.ok
          ? serializeSassMap(mergeSassMapEntries(existing.entries, patchEntries, false))
          : serializeSassMap(patchEntries);
      if (idx !== -1) {
        out[idx] = { ...out[idx], value: merged };
      } else {
        out.push({ rawKey, keyScalar, value: merged });
      }
    } else if (idx !== -1) {
      out[idx] = { ...out[idx], value: leafValue };
    } else {
      out.push({ rawKey, keyScalar, value: leafValue });
    }
    return out;
  }

  const existing = idx !== -1 ? tryParseSassMap(out[idx].value) : null;
  const childEntries = existing && existing.ok ? existing.entries : [];
  const nextChild = setNestedSassMapEntries(
    childEntries,
    rawKeys.slice(1),
    leafValue,
    mergeLeaf,
    fnName,
    filename,
  );
  const serialized = serializeSassMap(nextChild);
  if (idx !== -1) {
    out[idx] = { ...out[idx], value: serialized };
  } else {
    out.push({ rawKey, keyScalar, value: serialized });
  }
  return out;
}

/**
 * Create the zero-dependency built-in `sass:map` module.
 */
function createBuiltinSassMapModule() {
  /** @type {Map<string, any>} */
  const functions = new Map();

  /**
   * Resolve positional + optional keyword arguments for `sass:map` helpers.
   * @param {string[]} positional
   * @param {Map<string, string>} named
   * @param {string} fnName
   * @param {string} filename
   */
  const extractMapAndKeys = (positional, named, fnName, filename) => {
    let mapVal = named.has('map') ? named.get('map') : undefined;
    let posIdx = 0;
    if (mapVal === undefined && posIdx < positional.length) {
      mapVal = positional[posIdx++];
    }
    if (mapVal === undefined) {
      throw new Error(`${fnName}(): missing required argument "$map" in ${filename}`);
    }
    /** @type {string[]} */
    const keys = [];
    if (named.has('key')) {
      keys.push(named.get('key'));
    }
    while (posIdx < positional.length) {
      keys.push(positional[posIdx++]);
    }
    return { mapVal, keys };
  };

  functions.set('has-key', {
    builtin: true,
    name: 'map.has-key',
    /** @param {{ positional: string[], named: Map<string, string>, filename: string }} call */
    invoke({ positional, named, filename }) {
      const { mapVal, keys } = extractMapAndKeys(positional, named, 'map.has-key', filename);
      if (keys.length === 0) {
        throw new Error(`map.has-key(): missing required argument "$key" in ${filename}`);
      }
      let curEntries = parseSassMap(mapVal, 'map.has-key', filename);
      for (let i = 0; i < keys.length; i++) {
        const idx = findMapEntryIndex(curEntries, classifySassScalar(keys[i]));
        if (idx === -1) return 'false';
        if (i === keys.length - 1) return 'true';
        const nested = tryParseSassMap(curEntries[idx].value);
        if (!nested.ok) return 'false';
        curEntries = nested.entries;
      }
      return 'false';
    },
  });

  functions.set('get', {
    builtin: true,
    name: 'map.get',
    /** @param {{ positional: string[], named: Map<string, string>, filename: string }} call */
    invoke({ positional, named, filename }) {
      const { mapVal, keys } = extractMapAndKeys(positional, named, 'map.get', filename);
      if (keys.length === 0) {
        throw new Error(`map.get(): missing required argument "$key" in ${filename}`);
      }
      let curEntries = parseSassMap(mapVal, 'map.get', filename);
      for (let i = 0; i < keys.length; i++) {
        const idx = findMapEntryIndex(curEntries, classifySassScalar(keys[i]));
        if (idx === -1) return 'null';
        if (i === keys.length - 1) return curEntries[idx].value;
        const nested = tryParseSassMap(curEntries[idx].value);
        if (!nested.ok) return 'null';
        curEntries = nested.entries;
      }
      return 'null';
    },
  });

  functions.set('merge', {
    builtin: true,
    name: 'map.merge',
    /** @param {{ positional: string[], named: Map<string, string>, filename: string }} call */
    invoke({ positional, named, filename }) {
      let map1Val = named.has('map1') ? named.get('map1') : undefined;
      let map2Val = named.has('map2') ? named.get('map2') : undefined;
      let posIdx = 0;
      if (map1Val === undefined && posIdx < positional.length) {
        map1Val = positional[posIdx++];
      }
      const remaining = positional.slice(posIdx);
      let nestedKeys = [];
      if (map2Val === undefined) {
        if (remaining.length === 0) {
          throw new Error(`map.merge(): missing required argument "$map2" in ${filename}`);
        }
        map2Val = remaining[remaining.length - 1];
        nestedKeys = remaining.slice(0, -1);
      } else {
        nestedKeys = remaining;
      }
      if (map1Val === undefined) {
        throw new Error(`map.merge(): missing required argument "$map1" in ${filename}`);
      }
      const entries1 = parseSassMap(map1Val, 'map.merge', filename);
      if (nestedKeys.length > 0) {
        const updated = setNestedSassMapEntries(
          entries1,
          nestedKeys,
          map2Val,
          true,
          'map.merge',
          filename,
        );
        return serializeSassMap(updated);
      }
      const entries2 = parseSassMap(map2Val, 'map.merge', filename);
      return serializeSassMap(mergeSassMapEntries(entries1, entries2, false));
    },
  });

  functions.set('deep-merge', {
    builtin: true,
    name: 'map.deep-merge',
    /** @param {{ positional: string[], named: Map<string, string>, filename: string }} call */
    invoke({ positional, named, filename }) {
      const map1Val = named.has('map1') ? named.get('map1') : positional[0];
      const map2Val = named.has('map2') ? named.get('map2') : positional[named.has('map1') ? 0 : 1];
      if (map1Val === undefined || map2Val === undefined) {
        throw new Error(`map.deep-merge(): expected "$map1" and "$map2" in ${filename}`);
      }
      const entries1 = parseSassMap(map1Val, 'map.deep-merge', filename);
      const entries2 = parseSassMap(map2Val, 'map.deep-merge', filename);
      return serializeSassMap(mergeSassMapEntries(entries1, entries2, true));
    },
  });

  functions.set('set', {
    builtin: true,
    name: 'map.set',
    /** @param {{ positional: string[], named: Map<string, string>, filename: string }} call */
    invoke({ positional, named, filename }) {
      const mapVal = named.has('map') ? named.get('map') : positional[0];
      const rest = named.has('map') ? [...positional] : positional.slice(1);
      const valueVal = named.has('value') ? named.get('value') : rest.pop();
      const keys = named.has('key') ? [named.get('key'), ...rest] : rest;
      if (mapVal === undefined || keys.length === 0 || valueVal === undefined) {
        throw new Error(`map.set(): expected "$map", "$key", and "$value" in ${filename}`);
      }
      const entries = parseSassMap(mapVal, 'map.set', filename);
      const updated = setNestedSassMapEntries(entries, keys, valueVal, false, 'map.set', filename);
      return serializeSassMap(updated);
    },
  });

  functions.set('keys', {
    builtin: true,
    name: 'map.keys',
    /** @param {{ positional: string[], named: Map<string, string>, filename: string }} call */
    invoke({ positional, named, filename }) {
      const mapVal = named.has('map') ? named.get('map') : positional[0];
      if (mapVal === undefined) {
        throw new Error(`map.keys(): missing required argument "$map" in ${filename}`);
      }
      const entries = parseSassMap(mapVal, 'map.keys', filename);
      return entries.length === 0 ? '()' : entries.map((e) => e.rawKey).join(', ');
    },
  });

  functions.set('values', {
    builtin: true,
    name: 'map.values',
    /** @param {{ positional: string[], named: Map<string, string>, filename: string }} call */
    invoke({ positional, named, filename }) {
      const mapVal = named.has('map') ? named.get('map') : positional[0];
      if (mapVal === undefined) {
        throw new Error(`map.values(): missing required argument "$map" in ${filename}`);
      }
      const entries = parseSassMap(mapVal, 'map.values', filename);
      return entries.length === 0 ? '()' : entries.map((e) => e.value).join(', ');
    },
  });

  functions.set('remove', {
    builtin: true,
    name: 'map.remove',
    /** @param {{ positional: string[], named: Map<string, string>, filename: string }} call */
    invoke({ positional, named, filename }) {
      const { mapVal, keys } = extractMapAndKeys(positional, named, 'map.remove', filename);
      const entries = parseSassMap(mapVal, 'map.remove', filename);
      if (keys.length === 0) return serializeSassMap(entries);
      const removeScalars = keys.map((k) => classifySassScalar(k));
      const filtered = entries.filter(
        (entry) => !removeScalars.some((rs) => sassValuesEqual(entry.keyScalar, rs)),
      );
      return serializeSassMap(filtered);
    },
  });

  return Object.freeze({
    vars: new Map(),
    mixins: new Map(),
    functions,
  });
}

const BUILTIN_SASS_MODULES = new Map([
  ['sass:map', createBuiltinSassMapModule()],
]);

/**
 * Evaluate a Sass boolean condition for `@if` / `@else if`.
 * Parses boolean (`or`, `and`, `not`) and comparison (`==`, `!=`, `<`, `<=`, `>`, `>=`) AST
 * BEFORE substituting `$var` operands via `evalValue` so variable values can never inject operators.
 * @param {string} rawCond
 * @param {any} scope
 * @param {string} filename
 * @param {any} [ctx]
 * @param {number} [depth]
 * @returns {boolean}
 */
function evalCondition(rawCond, scope, filename, ctx = null, depth = 0) {
  return evalBoolExpr(rawCond.trim(), scope, filename, ctx, depth);
}

/** @param {string} expr */
function hasBooleanOp(expr) {
  const inner = stripOuterParens(expr);
  if (splitKeywordOp(inner, 'or').length > 1) return true;
  if (splitKeywordOp(inner, 'and').length > 1) return true;
  if (/^not(?:\s+|\()/i.test(inner)) return true;
  for (const op of ['==', '!=', '<=', '>=', '<', '>']) {
    if (findTopLevelOp(inner, op) !== -1) return true;
  }
  return false;
}

/**
 * Evaluate a single comparison operand (recursively evaluating nested boolean expressions,
 * otherwise substituting `$var` via `evalValue` and classifying the resulting Sass value).
 * @param {string} rawPart
 * @param {any} scope
 * @param {string} filename
 * @param {any} [ctx]
 * @param {number} [depth]
 */
function evalComparisonOperand(rawPart, scope, filename, ctx = null, depth = 0) {
  const inner = stripOuterParens(rawPart.trim());
  if (hasBooleanOp(inner)) {
    return { kind: 'bool', value: evalBoolExpr(inner, scope, filename, ctx, depth) };
  }
  const evaluated = evalValue(inner, scope, filename, ctx, depth).trim();
  return classifySassScalar(evaluated);
}

/**
 * @param {string} expr
 * @param {any} scope
 * @param {string} filename
 * @param {any} [ctx]
 * @param {number} [depth]
 */
function evalBoolExpr(expr, scope, filename, ctx = null, depth = 0) {
  const s = stripOuterParens(expr);

  // Lowest precedence: ` or ` (lazy short-circuit before evaluating RHS `$var`s)
  const orParts = splitKeywordOp(s, 'or');
  if (orParts.length > 1) return orParts.some((p) => evalBoolExpr(p, scope, filename, ctx, depth));

  // Next: ` and ` (lazy short-circuit before evaluating RHS `$var`s)
  const andParts = splitKeywordOp(s, 'and');
  if (andParts.length > 1) return andParts.every((p) => evalBoolExpr(p, scope, filename, ctx, depth));

  // Unary `not ` or `not(...)`
  if (/^not(?:\s+|\()/i.test(s)) {
    return !evalBoolExpr(s.slice(3).trim(), scope, filename, ctx, depth);
  }

  // Binary comparisons (evaluate each side independently AFTER operator split)
  for (const op of ['==', '!=', '<=', '>=', '<', '>']) {
    const idx = findTopLevelOp(s, op);
    if (idx !== -1) {
      const lhs = evalComparisonOperand(s.slice(0, idx), scope, filename, ctx, depth);
      const rhs = evalComparisonOperand(s.slice(idx + op.length), scope, filename, ctx, depth);
      if (op === '==') return sassValuesEqual(lhs, rhs);
      if (op === '!=') return !sassValuesEqual(lhs, rhs);
      if (lhs.kind !== 'number' || rhs.kind !== 'number') {
        throw new Error(
          `Cannot apply numeric comparison "${op}" to non-numeric operands in "${filename}"`,
        );
      }
      const norm = normalizeComparableNumbers(lhs, rhs);
      if (!norm.ok) {
        throw new Error(
          `Incompatible units "${lhs.unit}" and "${rhs.unit}" in SCSS comparison "${op}" in "${filename}"`,
        );
      }
      if (op === '<=') return norm.a <= norm.b;
      if (op === '>=') return norm.a >= norm.b;
      if (op === '<') return norm.a < norm.b;
      if (op === '>') return norm.a > norm.b;
    }
  }

  // Leaf expression: evaluate `$var` / function calls / interpolations and apply Sass truthiness
  // (only unquoted `false`, `null`, or empty value are falsy; quoted `"false"` is truthy)
  const evaluated = evalValue(s, scope, filename, ctx, depth).trim();
  const scalar = classifySassScalar(evaluated);
  if (scalar.kind === 'bool') return scalar.value;
  if (scalar.kind === 'null') return false;
  if (scalar.kind === 'unquoted' && scalar.value === '') return false;
  return true;
}

/**
 * Split boolean expression by keyword operator (`and` / `or`) at paren depth 0.
 * @param {string} s
 * @param {string} kw
 */
function splitKeywordOp(s, kw) {
  /** @type {string[]} */
  const parts = [];
  let start = 0;
  let paren = 0;
  let interp = 0;
  let i = 0;
  const kwLen = kw.length;

  while (i < s.length) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < s.length) {
        if (s[i] === '\\') {
          i += 2;
          continue;
        }
        if (s[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '#' && s[i + 1] === '{') {
      interp++;
      i += 2;
      continue;
    }
    if (interp > 0) {
      if (ch === '{') {
        interp++;
      } else if (ch === '}') {
        interp--;
      }
      i++;
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (
      paren === 0 &&
      interp === 0 &&
      i > 0 &&
      /[\s)]/.test(s[i - 1]) &&
      s.slice(i, i + kwLen).toLowerCase() === kw &&
      i + kwLen < s.length &&
      /[\s(]/.test(s[i + kwLen])
    ) {
      parts.push(s.slice(start, i).trim());
      start = i + kwLen;
      i += kwLen;
      continue;
    }
    i++;
  }
  parts.push(s.slice(start).trim());
  return parts;
}

/**
 * Find binary operator outside quotes, parens, and `#{...}` interpolations.
 * @param {string} s
 * @param {string} op
 */
function findTopLevelOp(s, op) {
  let paren = 0;
  let interp = 0;
  let i = 0;
  while (i <= s.length - op.length) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < s.length) {
        if (s[i] === '\\') {
          i += 2;
          continue;
        }
        if (s[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '#' && s[i + 1] === '{') {
      interp++;
      i += 2;
      continue;
    }
    if (interp > 0) {
      if (ch === '{') {
        interp++;
      } else if (ch === '}') {
        interp--;
      }
      i++;
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (paren === 0 && interp === 0 && s.startsWith(op, i)) {
      // Avoid matching `<` inside `<=` or `>` inside `>=`
      if ((op === '<' || op === '>') && s[i + 1] === '=') {
        i += 2;
        continue;
      }
      return i;
    }
    i++;
  }
  return -1;
}

/**
 * Replace unquoted `&` tokens inside a selector with `parent`.
 * @param {string} child
 * @param {string} parent
 */
function replaceAmpersand(child, parent) {
  let out = '';
  let replaced = false;
  let i = 0;
  while (i < child.length) {
    const ch = child[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      out += ch;
      i++;
      while (i < child.length) {
        const c = child[i];
        out += c;
        i++;
        if (c === '\\' && i < child.length) {
          out += child[i];
          i++;
          continue;
        }
        if (c === q) break;
      }
      continue;
    }
    if (ch === '&') {
      out += parent;
      replaced = true;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return { text: out, replaced };
}

/**
 * Expand nested SCSS selector list against enclosing parent selector list.
 * Supports `&` (`&:hover`, `&::after`, `&--active`, `.dark &`, `& + &`), comma lists,
 * combinators (`>`, `+`, `~`), and preserves commas inside `:is()`, `:where()`, `:has()`, `[...]`.
 * @param {string[]} parentSelectors
 * @param {string} childRaw
 * @returns {string[]}
 */
function expandSelectors(parentSelectors, childRaw) {
  const childList = splitTopLevel(childRaw, ',')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  if (parentSelectors.length === 0) {
    return childList;
  }

  /** @type {string[]} */
  const result = [];
  for (const parent of parentSelectors) {
    for (const child of childList) {
      const { text, replaced } = replaceAmpersand(child, parent);
      if (replaced) {
        result.push(text.replace(/\s+/g, ' ').trim());
      } else {
        result.push(`${parent} ${child}`.replace(/\s+/g, ' ').trim());
      }
    }
  }
  return result;
}

/**
 * Verify that `targetPath` and its nearest existing ancestor (including dangling symlinks)
 * stay inside `realRoot`.
 * @param {string} targetPath
 * @param {string} rootDir
 * @param {string} realRoot
 * @returns {boolean}
 */
function isSafePartialBoundary(targetPath, rootDir, realRoot) {
  const resolvedTarget = path.resolve(targetPath);
  if (!isWithinDir(resolvedTarget, rootDir) && !isWithinDir(resolvedTarget, realRoot)) {
    return false;
  }
  let probe = resolvedTarget;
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
        return isWithinDir(realProbe, realRoot);
      } catch {
        return false;
      }
    }
    const parent = path.dirname(probe);
    if (parent === probe) return false;
    probe = parent;
  }
}

const FORBIDDEN_ALIAS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Normalize an alias map (`{ '@scope/lib/': '/abs/libs/lib', ... }`) into a sorted lookup list
 * ordered longest-key-first so specific subpath aliases win over broader prefixes.
 * @param {Record<string, string> | Map<string, string> | null | undefined} rawAliases
 */
function normalizeScssAliases(rawAliases) {
  if (!rawAliases) return [];
  const rawEntries =
    rawAliases instanceof Map
      ? Array.from(rawAliases.entries())
      : typeof rawAliases === 'object'
        ? Object.entries(rawAliases)
        : [];

  /** @type {Array<{ key: string, target: string, isPrefix: boolean, isExplicitFile: boolean }>} */
  const list = [];
  for (const [k, v] of rawEntries) {
    if (typeof k !== 'string' || !k || FORBIDDEN_ALIAS_KEYS.has(k)) continue;
    if (typeof v !== 'string' || !v || v.includes('\0')) continue;
    if (/^(?:https?:|data:|\/\/)/i.test(v)) continue;
    const key = k.replace(/\\/g, '/');
    const target = path.resolve(v);
    const isPrefix = key.endsWith('/');
    const isExplicitFile = !isPrefix && /\.(scss|css)$/i.test(target);
    list.push({ key, target, isPrefix, isExplicitFile });
  }
  list.sort((a, b) => b.key.length - a.key.length);
  return list;
}

/**
 * Build candidate stylesheet paths for a resolved base target path.
 * @param {string} targetBase
 * @param {string} normalizedSpec
 * @param {string} containmentRoot
 * @param {string} realContainmentRoot
 */
function buildPartialCandidates(targetBase, normalizedSpec, containmentRoot, realContainmentRoot) {
  const dir = path.dirname(targetBase);
  const base = path.basename(targetBase);
  const isExplicitDirSpec =
    normalizedSpec === '' ||
    normalizedSpec === '.' ||
    normalizedSpec === '..' ||
    normalizedSpec.endsWith('/') ||
    normalizedSpec.endsWith('/.') ||
    normalizedSpec.endsWith('/..');
  const isTargetRoot =
    normalizePathKey(targetBase) === normalizePathKey(containmentRoot) ||
    normalizePathKey(safeRealpath(targetBase)) === normalizePathKey(realContainmentRoot);

  /** @type {string[]} */
  const candidates = [];
  if (isExplicitDirSpec || isTargetRoot) {
    // Directory reference (e.g. `@use "."` / `@use "./"` at rootDir): skip sibling stem candidates outside rootDir
    candidates.push(path.join(targetBase, '_index.scss'));
    candidates.push(path.join(targetBase, 'index.scss'));
  } else if (/\.scss$/i.test(base)) {
    candidates.push(path.join(dir, base));
    if (!base.startsWith('_')) {
      candidates.push(path.join(dir, `_${base}`));
    }
  } else if (/\.css$/i.test(base)) {
    candidates.push(path.join(dir, base));
  } else {
    candidates.push(path.join(dir, `${base}.scss`));
    if (!base.startsWith('_')) {
      candidates.push(path.join(dir, `_${base}.scss`));
    }
    candidates.push(path.join(dir, `${base}.css`));
    candidates.push(path.join(targetBase, '_index.scss'));
    candidates.push(path.join(targetBase, 'index.scss'));
  }
  return candidates;
}

/**
 * Resolve an SCSS `@use` / `@import` partial specifier with strict `rootDir` traversal,
 * symlink escape protection, optional workspace alias resolution, and `.scss`/`.css` enforcement.
 * @param {string} specifier
 * @param {string} fromFile
 * @param {string} rootDir
 * @param {{ aliases?: Array<{ key: string, target: string, isPrefix: boolean, isExplicitFile: boolean }>, allowedAliasRoots?: string[], validateTarget?: ((realCandidate: string, specifier: string) => void) | null }} [resolveOpts]
 * @returns {string}
 */
function resolvePartialPath(specifier, fromFile, rootDir, resolveOpts = {}) {
  if (!specifier || specifier.includes('\0')) {
    throw new Error(`Invalid SCSS import path "${specifier}"`);
  }

  const normalizedSpec = specifier.replace(/\\/g, '/');
  const realRoot = safeRealpath(rootDir);
  const aliases = Array.isArray(resolveOpts.aliases) ? resolveOpts.aliases : [];
  const allowedAliasRoots = Array.isArray(resolveOpts.allowedAliasRoots)
    ? resolveOpts.allowedAliasRoots.map((r) => ({ root: path.resolve(r), real: safeRealpath(r) }))
    : [];
  const validateTarget =
    typeof resolveOpts.validateTarget === 'function' ? resolveOpts.validateTarget : null;

  /**
   * Find an authorizing containment root (`rootDir` or one of `allowedAliasRoots`) for `target`.
   * @param {string} target
   */
  const findAuthorizingOuterRoot = (target) => {
    if (isSafePartialBoundary(target, rootDir, realRoot)) {
      return { root: rootDir, real: realRoot };
    }
    for (const ar of allowedAliasRoots) {
      if (isSafePartialBoundary(target, ar.root, ar.real)) {
        return ar;
      }
    }
    return null;
  };

  /**
   * Probe candidate files under strict logical + realpath containment inside every required root.
   * @param {string[]} candidates
   * @param {Array<{ root: string, real: string, label: string }>} requiredRoots
   */
  const probeCandidates = (candidates, requiredRoots) => {
    for (const candidate of candidates) {
      for (const req of requiredRoots) {
        if (!isWithinDir(candidate, req.root) && !isWithinDir(candidate, req.real)) {
          throw new Error(
            `SCSS path traversal blocked: "${specifier}" escapes ${req.label} "${req.root}"`,
          );
        }
      }
      let stat = null;
      try {
        stat = fs.existsSync(candidate) ? fs.statSync(candidate) : null;
      } catch {
        stat = null;
      }
      if (stat && stat.isFile()) {
        const realCandidate = fs.realpathSync(candidate);
        for (const req of requiredRoots) {
          if (!isWithinDir(realCandidate, req.real)) {
            throw new Error(
              `SCSS path traversal blocked (symlink escape): "${specifier}" resolves outside ${req.label} "${req.root}"`,
            );
          }
        }
        if (!/\.(scss|css)$/i.test(realCandidate)) {
          throw new Error(
            `SCSS import blocked: "${specifier}" resolves to non-stylesheet file "${path.basename(realCandidate)}"`,
          );
        }
        if (validateTarget) {
          validateTarget(realCandidate, specifier);
        }
        return realCandidate;
      }
    }
    return null;
  };

  // 1. Workspace / import-map alias resolution (bare specifiers like `@projectl/fantasy-ui/styles/theme`)
  if (
    aliases.length > 0 &&
    !normalizedSpec.startsWith('./') &&
    !normalizedSpec.startsWith('../') &&
    normalizedSpec !== '.' &&
    normalizedSpec !== '..' &&
    !path.isAbsolute(specifier)
  ) {
    let matchedAlias = null;
    let sub = '';
    for (const entry of aliases) {
      if (entry.isPrefix) {
        if (normalizedSpec.startsWith(entry.key)) {
          matchedAlias = entry;
          sub = normalizedSpec.slice(entry.key.length);
          break;
        }
      } else if (normalizedSpec === entry.key) {
        matchedAlias = entry;
        sub = '';
        break;
      } else if (!entry.isExplicitFile && normalizedSpec.startsWith(`${entry.key}/`)) {
        matchedAlias = entry;
        sub = normalizedSpec.slice(entry.key.length + 1);
        break;
      }
    }

    if (matchedAlias) {
      const aliasContainmentRoot = matchedAlias.isExplicitFile
        ? path.dirname(matchedAlias.target)
        : matchedAlias.target;
      const outerAuth = findAuthorizingOuterRoot(aliasContainmentRoot);
      if (!outerAuth) {
        throw new Error(
          `SCSS path traversal blocked: alias "${matchedAlias.key}" escapes rootDir "${rootDir}"`,
        );
      }

      const realAliasRoot = safeRealpath(aliasContainmentRoot);
      const targetBase = sub ? path.resolve(matchedAlias.target, sub) : matchedAlias.target;

      if (!isSafePartialBoundary(targetBase, aliasContainmentRoot, realAliasRoot)) {
        throw new Error(
          `SCSS path traversal blocked: "${specifier}" escapes alias "${matchedAlias.key}"`,
        );
      }
      if (!isSafePartialBoundary(targetBase, outerAuth.root, outerAuth.real)) {
        throw new Error(
          `SCSS path traversal blocked: "${specifier}" escapes rootDir "${outerAuth.root}"`,
        );
      }

      const candidates = matchedAlias.isExplicitFile
        ? [matchedAlias.target]
        : buildPartialCandidates(targetBase, sub, aliasContainmentRoot, realAliasRoot);
      const requiredRoots = [
        { root: aliasContainmentRoot, real: realAliasRoot, label: `alias "${matchedAlias.key}"` },
        { root: outerAuth.root, real: outerAuth.real, label: 'rootDir' },
      ];
      const hit = probeCandidates(candidates, requiredRoots);
      if (hit) return hit;

      throw new Error(`Cannot resolve SCSS partial "${specifier}" from "${fromFile}"`);
    }
  }

  // 2. Standard relative / root-contained path resolution
  const baseDir = path.dirname(path.resolve(fromFile));
  // If `fromFile` lives inside an explicitly authorized external alias root (e.g. `@nulweld/styles`),
  // confine sibling relative imports inside that root rather than failing against `rootDir`.
  let effectiveRoot = rootDir;
  let realEffectiveRoot = realRoot;
  if (!isWithinDir(baseDir, rootDir) && !isWithinDir(safeRealpath(baseDir), realRoot)) {
    const fromAuth = findAuthorizingOuterRoot(baseDir);
    if (fromAuth) {
      effectiveRoot = fromAuth.root;
      realEffectiveRoot = fromAuth.real;
    }
  }

  if (path.isAbsolute(specifier)) {
    if (!isSafePartialBoundary(specifier, effectiveRoot, realEffectiveRoot)) {
      throw new Error(
        `SCSS path traversal blocked: "${specifier}" escapes rootDir "${effectiveRoot}"`,
      );
    }
  }

  const targetBase = path.resolve(baseDir, normalizedSpec);

  // Enforce traversal + ancestor symlink boundary BEFORE probing candidate files
  if (!isSafePartialBoundary(targetBase, effectiveRoot, realEffectiveRoot)) {
    throw new Error(
      `SCSS path traversal blocked: "${specifier}" escapes rootDir "${effectiveRoot}"`,
    );
  }

  const candidates = buildPartialCandidates(
    targetBase,
    normalizedSpec,
    effectiveRoot,
    realEffectiveRoot,
  );
  const hit = probeCandidates(candidates, [
    { root: effectiveRoot, real: realEffectiveRoot, label: 'rootDir' },
  ]);
  if (hit) return hit;

  throw new Error(`Cannot resolve SCSS partial "${specifier}" from "${fromFile}"`);
}

/**
 * Combine an enclosing `atStack` with a new bubbling at-rule (`@media`, `@supports`,
 * `@container`, `@layer`, `@starting-style`, `@scope`). Merges nested `@media`
 * comma-separated query lists via Cartesian product with `and`.
 * @param {Array<{ name: string, params: string }>} atStack
 * @param {string} name
 * @param {string} params
 */
function pushAtRule(atStack, name, params) {
  if (name === 'media' && atStack.length > 0) {
    const last = atStack[atStack.length - 1];
    if (last.name === 'media') {
      const outerParts = splitTopLevel(last.params, ',').map((p) => p.trim()).filter(Boolean);
      const innerParts = splitTopLevel(params, ',').map((p) => p.trim()).filter(Boolean);
      /** @type {string[]} */
      const combined = [];
      for (const o of outerParts) {
        for (const inn of innerParts) {
          combined.push(`${o} and ${inn}`);
        }
      }
      return [
        ...atStack.slice(0, -1),
        { name: 'media', params: combined.join(', ') },
      ];
    }
  }
  return [...atStack, { name, params }];
}

/**
 * Format emitted output items into clean, readable flat CSS, coalescing adjacent
 * rules that share identical outer `@layer` / `@media` / `@supports` / `@container` stacks.
 * @param {Array<{ atStack: Array<{ name: string, params: string }>, kind: 'rule' | 'raw', selectors?: string[], decls?: Array<{ prop: string, value: string }>, text?: string }>} items
 * @returns {string}
 */
function formatOutput(items) {
  if (items.length === 0) return '';

  /**
   * Build nested tree of at-rule groups by coalescing adjacent matching prefixes.
   * @param {any[]} list
   * @param {number} depth
   * @returns {string[]}
   */
  function emitGroup(list, depth) {
    /** @type {string[]} */
    const lines = [];
    const indent = '  '.repeat(depth);
    let idx = 0;

    while (idx < list.length) {
      const item = list[idx];
      if (item.atStack.length > depth) {
        const curAt = item.atStack[depth];
        const group = [item];
        idx++;
        while (
          idx < list.length &&
          list[idx].atStack.length > depth &&
          list[idx].atStack[depth].name === curAt.name &&
          list[idx].atStack[depth].params === curAt.params
        ) {
          group.push(list[idx]);
          idx++;
        }
        const header = curAt.params ? `@${curAt.name} ${curAt.params}` : `@${curAt.name}`;
        lines.push(`${indent}${header} {`);
        lines.push(...emitGroup(group, depth + 1));
        lines.push(`${indent}}`);
        continue;
      }

      if (item.kind === 'raw') {
        const rawLines = String(item.text || '').split('\n');
        for (const rl of rawLines) {
          lines.push(rl.trim().length > 0 ? `${indent}${rl}` : '');
        }
      } else if (item.kind === 'rule' && item.decls && item.decls.length > 0) {
        lines.push(`${indent}${(item.selectors || []).join(', ')} {`);
        for (const d of item.decls) {
          lines.push(`${indent}  ${d.prop}: ${d.value};`);
        }
        lines.push(`${indent}}`);
      }
      idx++;
    }

    return lines;
  }

  return emitGroup(items, 0).join('\n') + '\n';
}

/**
 * Compile SCSS source code to standard flat CSS with zero external dependencies.
 *
 * @param {string} source
 * @param {string} [filePath='input.scss']
 * @param {{
 *   rootDir?: string,
 *   maxDepth?: number,
 *   aliases?: Record<string, string> | Map<string, string> | null,
 *   allowedAliasRoots?: string[] | null,
 *   validateTarget?: ((realCandidate: string, specifier: string) => void) | null,
 * }} [options]
 * @returns {{ css: string, dependencies: string[] }}
 */
export function compileScss(source, filePath = 'input.scss', options = {}) {
  const resolvedEntry = path.resolve(filePath || 'input.scss');
  const rootDir = options.rootDir
    ? path.resolve(options.rootDir)
    : path.dirname(resolvedEntry);
  const maxDepth =
    typeof options.maxDepth === 'number' && options.maxDepth > 0 ? options.maxDepth : 20;
  const resolveOpts = {
    aliases: normalizeScssAliases(options.aliases),
    allowedAliasRoots: Array.isArray(options.allowedAliasRoots) ? options.allowedAliasRoots : [],
    validateTarget: typeof options.validateTarget === 'function' ? options.validateTarget : null,
  };

  /** @type {Map<string, string>} */
  const dependencies = new Map();
  /** @type {Map<string, { vars: Map<string, string>, mixins: Map<string, any>, functions: Map<string, any> }>} */
  const moduleCache = new Map();
  /** @type {any[]} */
  const output = [];
  const realEntry = safeRealpath(resolvedEntry);
  /** @type {string[]} */
  const activeFiles = [realEntry];
  /** @type {string[]} */
  const activeFileKeys = [normalizePathKey(realEntry)];
  /** @type {Array<{ nodes: any[], scope: any, filename: string } | null>} */
  const contentStack = [];

  /** @type {{ maxDepth: number, invokeFunction: (fnDef: any, parsedArgs: Array<{ name: string | null, expr: string }>, callerScope: any, curFile: string, depth: number) => string }} */
  const evalCtx = {
    maxDepth,
    invokeFunction(fnDef, parsedArgs, callerScope, curFile, depth) {
      if (depth > maxDepth) {
        throw new Error(`SCSS maximum recursion depth (${maxDepth}) exceeded in "${curFile}"`);
      }
      if (fnDef.builtin) {
        /** @type {string[]} */
        const positional = [];
        /** @type {Map<string, string>} */
        const named = new Map();
        for (const arg of parsedArgs) {
          const evaluated = evalValue(arg.expr, callerScope, curFile, evalCtx, depth).trim();
          if (arg.name) {
            named.set(arg.name, evaluated);
          } else {
            positional.push(evaluated);
          }
        }
        return String(fnDef.invoke({ positional, named, filename: curFile }));
      }

      const fnScope = bindCallableScope(
        fnDef,
        parsedArgs,
        callerScope,
        curFile,
        depth,
        '@function',
      );
      const res = evalFunctionBody(fnDef.body, fnScope, fnDef.defFile, depth);
      if (!res.returned) {
        throw new Error(`SCSS @function "${fnDef.name}" finished without @return in ${fnDef.defFile}`);
      }
      return res.value;
    },
  };

  /**
   * Throw a formatted compile error for an `@error` directive.
   * @param {any} node
   * @param {any} scope
   * @param {string} curFile
   * @param {number} depth
   */
  function throwScssError(node, scope, curFile, depth) {
    const rawMsg = node.expr ? evalValue(node.expr, scope, curFile, evalCtx, depth).trim() : '';
    const msg = unquote(rawMsg);
    const loc =
      typeof node.line === 'number' && typeof node.col === 'number'
        ? `${curFile}:${node.line}:${node.col}`
        : curFile;
    throw new Error(msg ? `SCSS @error: ${msg} in ${loc}` : `SCSS @error in ${loc}`);
  }

  /**
   * Assign a `$var` node respecting `!default`, `!global`, and control-flow reassignment.
   * @param {any} node
   * @param {any} scope
   * @param {string} curFile
   * @param {number} [depth]
   */
  function assignVar(node, scope, curFile, depth = 0) {
    const val = evalValue(node.value, scope, curFile, evalCtx, depth).trim();
    const existing = node.isGlobal
      ? scope.root.vars.has(node.name)
        ? { found: true, value: scope.root.vars.get(node.name), owner: scope.root }
        : { found: false, value: undefined, owner: null }
      : lookupVar(scope, node.name);
    if (node.isDefault && existing.found && existing.value.toLowerCase() !== 'null') {
      return;
    }
    if (node.isGlobal) {
      scope.root.vars.set(node.name, val);
    } else if (scope.isControlFlow && existing.found) {
      existing.owner.vars.set(node.name, val);
    } else {
      // Block-scoped declaration (shadows outer variable without mutating it)
      scope.vars.set(node.name, val);
    }
  }

  /**
   * Bind `@mixin` or `@function` arguments into a fresh child scope of `callable.defScope`.
   * @param {any} callable
   * @param {Array<{ name: string | null, expr: string }>} args
   * @param {any} callerScope
   * @param {string} curFile
   * @param {number} depth
   * @param {'@mixin' | '@function'} kind
   */
  function bindCallableScope(callable, args, callerScope, curFile, depth, kind) {
    const callScope = createScope(callable.defScope, callable.defScope.root);
    /** @type {string[]} */
    const positional = [];
    /** @type {Map<string, string>} */
    const named = new Map();
    for (const arg of args) {
      const evaluated = evalValue(arg.expr, callerScope, curFile, evalCtx, depth).trim();
      if (arg.name) {
        named.set(arg.name, evaluated);
      } else {
        positional.push(evaluated);
      }
    }

    let posIdx = 0;
    for (const param of callable.params) {
      if (param.isRest) {
        const restVals = positional.slice(posIdx);
        callScope.vars.set(param.name, restVals.join(', '));
        posIdx = positional.length;
        continue;
      }
      if (named.has(param.name)) {
        callScope.vars.set(param.name, named.get(param.name));
      } else if (posIdx < positional.length) {
        callScope.vars.set(param.name, positional[posIdx++]);
      } else if (param.defaultExpr !== null) {
        const defVal = evalValue(param.defaultExpr, callScope, callable.defFile, evalCtx, depth).trim();
        callScope.vars.set(param.name, defVal);
      } else {
        throw new Error(
          `Missing required argument "$${param.name}" for ${kind} ${callable.name} in ${curFile}`,
        );
      }
    }
    return callScope;
  }

  /**
   * Iterate an `@each` node with quote-aware splitting, single-entry map handling, and 3+ variables.
   * Stops early if `callback(iterScope)` returns a truthy result (used by `@return` inside `@function`).
   * @param {any} node
   * @param {any} scope
   * @param {string} curFile
   * @param {number} depth
   * @param {(iterScope: any) => any} callback
   */
  function iterateEachNode(node, scope, curFile, depth, callback) {
    const evaluatedList = evalValue(node.listExpr, scope, curFile, evalCtx, depth).trim();
    const unwrapped = stripOuterParens(evaluatedList);
    if (!unwrapped) return undefined;

    const commaParts = splitTopLevel(unwrapped, ',');
    const hasTopLevelComma = commaParts.length > 1;
    let listItems;
    if (hasTopLevelComma) {
      listItems = commaParts.map((s) => s.trim()).filter(Boolean);
    } else if (indexOfTopLevel(unwrapped, ':') !== -1) {
      // Single-entry Sass map: `(primary: #0078d4)`
      listItems = [unwrapped];
    } else {
      listItems = splitTopLevelWhitespace(unwrapped);
    }

    for (const item of listItems) {
      const iterScope = createScope(scope, null, true);
      if (node.vars.length === 1) {
        iterScope.vars.set(node.vars[0], item);
      } else if (node.vars.length === 2 && indexOfTopLevel(item, ':') !== -1) {
        const colonIdx = indexOfTopLevel(item, ':');
        iterScope.vars.set(node.vars[0], item.slice(0, colonIdx).trim());
        iterScope.vars.set(node.vars[1], item.slice(colonIdx + 1).trim());
      } else {
        const inner = stripOuterParens(item);
        const tupleComma = splitTopLevel(inner, ',');
        const parts =
          tupleComma.length > 1
            ? tupleComma.map((s) => s.trim())
            : splitTopLevelWhitespace(inner);
        for (let vi = 0; vi < node.vars.length; vi++) {
          iterScope.vars.set(node.vars[vi], parts[vi] !== undefined ? parts[vi] : 'null');
        }
      }
      const early = callback(iterScope);
      if (early !== undefined) return early;
    }
    return undefined;
  }

  /**
   * Evaluate AST statements inside a `@function` body until `@return` or completion.
   * @param {any[]} nodes
   * @param {any} scope
   * @param {string} curFile
   * @param {number} depth
   * @returns {{ returned: boolean, value: string }}
   */
  function evalFunctionBody(nodes, scope, curFile, depth) {
    if (depth > maxDepth) {
      throw new Error(`SCSS maximum recursion depth (${maxDepth}) exceeded in "${curFile}"`);
    }

    for (const node of nodes) {
      switch (node.type) {
        case 'var': {
          assignVar(node, scope, curFile, depth);
          break;
        }

        case 'function': {
          scope.functions.set(node.name, {
            builtin: false,
            name: node.name,
            params: node.params,
            body: node.body,
            defScope: scope,
            defFile: curFile,
          });
          break;
        }

        case 'return': {
          const val = evalValue(node.expr, scope, curFile, evalCtx, depth).trim();
          return { returned: true, value: val };
        }

        case 'error': {
          throwScssError(node, scope, curFile, depth);
          break;
        }

        case 'if': {
          let matchedBody = null;
          for (const branch of node.branches) {
            if (evalCondition(branch.cond, scope, curFile, evalCtx, depth)) {
              matchedBody = branch.body;
              break;
            }
          }
          if (!matchedBody && node.elseBody) {
            matchedBody = node.elseBody;
          }
          if (matchedBody) {
            const branchScope = createScope(scope, null, true);
            const res = evalFunctionBody(matchedBody, branchScope, curFile, depth + 1);
            if (res.returned) return res;
          }
          break;
        }

        case 'each': {
          const res = iterateEachNode(node, scope, curFile, depth, (iterScope) => {
            const iterRes = evalFunctionBody(node.body, iterScope, curFile, depth + 1);
            return iterRes.returned ? iterRes : undefined;
          });
          if (res && res.returned) return res;
          break;
        }

        case 'for': {
          const startNum = parseInt(evalValue(node.fromExpr, scope, curFile, evalCtx, depth).trim(), 10);
          const endNum = parseInt(evalValue(node.toExpr, scope, curFile, evalCtx, depth).trim(), 10);
          if (Number.isNaN(startNum) || Number.isNaN(endNum)) {
            throw new Error(`Invalid @for bounds in "${curFile}"`);
          }
          const step = startNum <= endNum ? 1 : -1;
          const limit = node.inclusive ? endNum : endNum - step;
          let count = 0;
          for (let n = startNum; step > 0 ? n <= limit : n >= limit; n += step) {
            if (++count > 1000) {
              throw new Error(`SCSS @for loop exceeded 1000 iterations in "${curFile}"`);
            }
            const iterScope = createScope(scope, null, true);
            iterScope.vars.set(node.varName, String(n));
            const iterRes = evalFunctionBody(node.body, iterScope, curFile, depth + 1);
            if (iterRes.returned) return iterRes;
          }
          break;
        }

        default: {
          throw new Error(
            `SCSS statement "${node.type}" is not allowed inside @function in "${curFile}"`,
          );
        }
      }
    }

    return { returned: false, value: '' };
  }

  /**
   * Evaluate a list of AST statements in the given selector, at-rule, and lexical scope context.
   * Passing `inheritedRule` keeps direct declarations emitted by `@include`, `@content`, `@if`,
   * and `@import` inside the enclosing rule block in exact Dart Sass cascade order (own decls
   * precede nested child rules and bubbled `@media` blocks).
   * @param {any[]} nodes
   * @param {any} scope
   * @param {string[]} selectors
   * @param {Array<{ name: string, params: string }>} atStack
   * @param {string} curFile
   * @param {number} depth
   * @param {any} [inheritedRule]
   */
  function evalNodes(nodes, scope, selectors, atStack, curFile, depth, inheritedRule = null) {
    if (depth > maxDepth) {
      throw new Error(`SCSS maximum recursion depth (${maxDepth}) exceeded in "${curFile}"`);
    }

    let ownRule = inheritedRule;
    if (!ownRule && selectors.length > 0) {
      ownRule = {
        atStack: [...atStack],
        kind: 'rule',
        selectors: [...selectors],
        decls: [],
      };
      output.push(ownRule);
    }

    for (const node of nodes) {
      switch (node.type) {
        case 'use': {
          // Built-in Sass modules (e.g. `@use 'sass:map';`)
          if (node.specifier.startsWith('sass:')) {
            const builtinMod = BUILTIN_SASS_MODULES.get(node.specifier);
            if (!builtinMod) {
              throw new Error(
                `Unsupported built-in Sass module "${node.specifier}" in "${curFile}"`,
              );
            }
            if (node.alias === '*') {
              for (const [k, v] of builtinMod.vars) scope.vars.set(k, v);
              for (const [k, m] of builtinMod.mixins) scope.mixins.set(k, m);
              for (const [k, f] of builtinMod.functions) scope.functions.set(k, f);
            } else {
              scope.namespaces.set(node.alias, builtinMod);
            }
            break;
          }

          const targetFile = resolvePartialPath(node.specifier, curFile, rootDir, resolveOpts);
          const targetKey = normalizePathKey(targetFile);
          if (activeFileKeys.includes(targetKey)) {
            throw new Error(
              `Circular SCSS import detected: ${[...activeFiles, targetFile].join(' -> ')}`,
            );
          }
          if (!dependencies.has(targetKey)) {
            dependencies.set(targetKey, targetFile);
          }

          let modExports = moduleCache.get(targetKey);
          if (!modExports) {
            const partialSource = fs.readFileSync(targetFile, 'utf8');
            const cleaned = stripComments(partialSource, targetFile);
            const ast = parseBlock(cleaned, 0, cleaned.length, targetFile);
            const modScope = createScope(null);
            activeFiles.push(targetFile);
            activeFileKeys.push(targetKey);
            try {
              evalNodes(ast, modScope, [], [], targetFile, depth + 1, null);
            } finally {
              activeFiles.pop();
              activeFileKeys.pop();
            }
            modExports = {
              vars: modScope.vars,
              mixins: modScope.mixins,
              functions: modScope.functions,
            };
            moduleCache.set(targetKey, modExports);
          }

          if (node.alias === '*') {
            for (const [k, v] of modExports.vars) {
              scope.vars.set(k, v);
            }
            for (const [k, m] of modExports.mixins) {
              scope.mixins.set(k, m);
            }
            for (const [k, f] of modExports.functions) {
              scope.functions.set(k, f);
            }
          } else {
            scope.namespaces.set(node.alias, modExports);
          }
          break;
        }

        case 'import': {
          for (const spec of node.specifiers) {
            const targetFile = resolvePartialPath(spec, curFile, rootDir, resolveOpts);
            const targetKey = normalizePathKey(targetFile);
            if (activeFileKeys.includes(targetKey)) {
              throw new Error(
                `Circular SCSS import detected: ${[...activeFiles, targetFile].join(' -> ')}`,
              );
            }
            if (!dependencies.has(targetKey)) {
              dependencies.set(targetKey, targetFile);
            }
            const partialSource = fs.readFileSync(targetFile, 'utf8');
            const cleaned = stripComments(partialSource, targetFile);
            const ast = parseBlock(cleaned, 0, cleaned.length, targetFile);
            activeFiles.push(targetFile);
            activeFileKeys.push(targetKey);
            try {
              evalNodes(ast, scope, selectors, atStack, targetFile, depth + 1, ownRule);
            } finally {
              activeFiles.pop();
              activeFileKeys.pop();
            }
          }
          break;
        }

        case 'var': {
          assignVar(node, scope, curFile, depth);
          break;
        }

        case 'mixin': {
          scope.mixins.set(node.name, {
            name: node.name,
            params: node.params,
            body: node.body,
            defScope: scope,
            defFile: curFile,
          });
          break;
        }

        case 'function': {
          scope.functions.set(node.name, {
            builtin: false,
            name: node.name,
            params: node.params,
            body: node.body,
            defScope: scope,
            defFile: curFile,
          });
          break;
        }

        case 'error': {
          throwScssError(node, scope, curFile, depth);
          break;
        }

        case 'return': {
          const loc =
            typeof node.line === 'number' && typeof node.col === 'number'
              ? `${curFile}:${node.line}:${node.col}`
              : curFile;
          throw new Error(`SCSS @return is only allowed inside @function in ${loc}`);
        }

        case 'include': {
          const mixin = lookupMixin(scope, node.namespace, node.name);
          const mixinScope = bindCallableScope(
            mixin,
            node.args,
            scope,
            curFile,
            depth,
            '@mixin',
          );

          // Always push (null when contentless) so nested contentless @include never leaks outer @content
          contentStack.push(
            node.contentBody ? { nodes: node.contentBody, scope, filename: curFile } : null,
          );

          try {
            evalNodes(mixin.body, mixinScope, selectors, atStack, mixin.defFile, depth + 1, ownRule);
          } finally {
            contentStack.pop();
          }
          break;
        }

        case 'content': {
          if (contentStack.length === 0) break;
          // Pop while evaluating so forwarding @content through wrapper mixins reaches outer frames
          const top = contentStack.pop();
          try {
            if (top) {
              evalNodes(top.nodes, top.scope, selectors, atStack, top.filename, depth + 1, ownRule);
            }
          } finally {
            contentStack.push(top);
          }
          break;
        }

        case 'if': {
          let matchedBody = null;
          for (const branch of node.branches) {
            if (evalCondition(branch.cond, scope, curFile, evalCtx, depth)) {
              matchedBody = branch.body;
              break;
            }
          }
          if (!matchedBody && node.elseBody) {
            matchedBody = node.elseBody;
          }
          if (matchedBody) {
            const branchScope = createScope(scope, null, true);
            evalNodes(matchedBody, branchScope, selectors, atStack, curFile, depth + 1, ownRule);
          }
          break;
        }

        case 'each': {
          iterateEachNode(node, scope, curFile, depth, (iterScope) => {
            evalNodes(node.body, iterScope, selectors, atStack, curFile, depth + 1, ownRule);
          });
          break;
        }

        case 'for': {
          const startNum = parseInt(evalValue(node.fromExpr, scope, curFile, evalCtx, depth).trim(), 10);
          const endNum = parseInt(evalValue(node.toExpr, scope, curFile, evalCtx, depth).trim(), 10);
          if (Number.isNaN(startNum) || Number.isNaN(endNum)) {
            throw new Error(`Invalid @for bounds in "${curFile}"`);
          }
          const step = startNum <= endNum ? 1 : -1;
          const limit = node.inclusive ? endNum : endNum - step;
          let count = 0;
          for (let n = startNum; step > 0 ? n <= limit : n >= limit; n += step) {
            if (++count > 1000) {
              throw new Error(`SCSS @for loop exceeded 1000 iterations in "${curFile}"`);
            }
            const iterScope = createScope(scope, null, true);
            iterScope.vars.set(node.varName, String(n));
            evalNodes(node.body, iterScope, selectors, atStack, curFile, depth + 1, ownRule);
          }
          break;
        }

        case 'decl': {
          const prop = evalInterpolations(node.prop, scope, curFile, evalCtx, depth).trim();
          // Per Sass spec, CSS custom properties (`--*`) only evaluate `#{$var}` / `#{fn()}`
          // interpolations, preserving bare `$tokens` like `--currency: $USD` verbatim.
          const evaluatedVal = prop.startsWith('--')
            ? evalInterpolations(node.value, scope, curFile, evalCtx, depth)
            : evalValue(node.value, scope, curFile, evalCtx, depth);
          const val = evaluatedVal.replace(/\s*\r?\n\s*/g, ' ').trim();
          if (ownRule) {
            ownRule.decls.push({ prop, value: val });
          } else {
            output.push({
              atStack: [...atStack],
              kind: 'raw',
              text: `${prop}: ${val};`,
            });
          }
          break;
        }

        case 'rule': {
          const interpSel = evalInterpolations(node.selector, scope, curFile, evalCtx, depth);
          const nextSelectors = expandSelectors(selectors, interpSel);
          const childScope = createScope(scope);
          evalNodes(node.body, childScope, nextSelectors, atStack, curFile, depth + 1, null);
          break;
        }

        case 'at-block': {
          const params = evalValue(node.params, scope, curFile, evalCtx, depth).trim();
          const nextAtStack = pushAtRule(atStack, node.name, params);
          const childScope = createScope(scope);
          evalNodes(node.body, childScope, selectors, nextAtStack, curFile, depth + 1, null);
          break;
        }

        case 'preserved-at-block': {
          const params = evalValue(node.params, scope, curFile, evalCtx, depth).trim();
          const bodyEvaluated = evalPreservedAtBody(node.rawBody, scope, curFile, depth + 1);
          const header = params ? `@${node.name} ${params}` : `@${node.name}`;
          output.push({
            atStack: [...atStack],
            kind: 'raw',
            text: `${header} {\n${bodyEvaluated}\n}`,
          });
          break;
        }

        case 'at-stmt': {
          const params = evalValue(node.params, scope, curFile, evalCtx, depth).trim();
          output.push({
            atStack: [...atStack],
            kind: 'raw',
            text: params ? `@${node.name} ${params};` : `@${node.name};`,
          });
          break;
        }

        default:
          break;
      }
    }
  }

  /**
   * Format & evaluate variables, interpolations, and control flow (`@if`, `@each`, `@for`,
   * `@include`, `@content`, `@function`, `@error`) inside preserved at-rule blocks (`@keyframes`,
   * `@font-face`, etc.) without expanding selectors against outer rules.
   * @param {string} rawBody
   * @param {any} scope
   * @param {string} curFile
   * @param {number} [depth]
   */
  function evalPreservedAtBody(rawBody, scope, curFile, depth = 0) {
    const innerNodes = parseBlock(rawBody, 0, rawBody.length, curFile);
    /** @type {string[]} */
    const lines = [];

    /**
     * @param {any[]} nodes
     * @param {any} curScope
     * @param {string} file
     * @param {string} indent
     * @param {number} curDepth
     */
    function evalPreservedNodes(nodes, curScope, file, indent, curDepth) {
      if (curDepth > maxDepth) {
        throw new Error(`SCSS maximum recursion depth (${maxDepth}) exceeded in "${file}"`);
      }
      for (const n of nodes) {
        switch (n.type) {
          case 'decl': {
            const p = evalInterpolations(n.prop, curScope, file, evalCtx, curDepth).trim();
            const evaluatedVal = p.startsWith('--')
              ? evalInterpolations(n.value, curScope, file, evalCtx, curDepth)
              : evalValue(n.value, curScope, file, evalCtx, curDepth);
            const v = evaluatedVal.replace(/\s*\r?\n\s*/g, ' ').trim();
            lines.push(`${indent}${p}: ${v};`);
            break;
          }
          case 'var': {
            assignVar(n, curScope, file, curDepth);
            break;
          }
          case 'function': {
            curScope.functions.set(n.name, {
              builtin: false,
              name: n.name,
              params: n.params,
              body: n.body,
              defScope: curScope,
              defFile: file,
            });
            break;
          }
          case 'error': {
            throwScssError(n, curScope, file, curDepth);
            break;
          }
          case 'return': {
            const loc =
              typeof n.line === 'number' && typeof n.col === 'number'
                ? `${file}:${n.line}:${n.col}`
                : file;
            throw new Error(`SCSS @return is only allowed inside @function in ${loc}`);
          }
          case 'if': {
            let matchedBody = null;
            for (const branch of n.branches) {
              if (evalCondition(branch.cond, curScope, file, evalCtx, curDepth)) {
                matchedBody = branch.body;
                break;
              }
            }
            if (!matchedBody && n.elseBody) matchedBody = n.elseBody;
            if (matchedBody) {
              const branchScope = createScope(curScope, null, true);
              evalPreservedNodes(matchedBody, branchScope, file, indent, curDepth + 1);
            }
            break;
          }
          case 'each': {
            iterateEachNode(n, curScope, file, curDepth, (iterScope) => {
              evalPreservedNodes(n.body, iterScope, file, indent, curDepth + 1);
            });
            break;
          }
          case 'for': {
            const startNum = parseInt(evalValue(n.fromExpr, curScope, file, evalCtx, curDepth).trim(), 10);
            const endNum = parseInt(evalValue(n.toExpr, curScope, file, evalCtx, curDepth).trim(), 10);
            if (Number.isNaN(startNum) || Number.isNaN(endNum)) {
              throw new Error(`Invalid @for bounds in "${file}"`);
            }
            const step = startNum <= endNum ? 1 : -1;
            const limit = n.inclusive ? endNum : endNum - step;
            let count = 0;
            for (let num = startNum; step > 0 ? num <= limit : num >= limit; num += step) {
              if (++count > 1000) {
                throw new Error(`SCSS @for loop exceeded 1000 iterations in "${file}"`);
              }
              const iterScope = createScope(curScope, null, true);
              iterScope.vars.set(n.varName, String(num));
              evalPreservedNodes(n.body, iterScope, file, indent, curDepth + 1);
            }
            break;
          }
          case 'include': {
            const mixin = lookupMixin(curScope, n.namespace, n.name);
            const mixinScope = bindCallableScope(
              mixin,
              n.args,
              curScope,
              file,
              curDepth,
              '@mixin',
            );
            contentStack.push(
              n.contentBody ? { nodes: n.contentBody, scope: curScope, filename: file } : null,
            );
            try {
              evalPreservedNodes(mixin.body, mixinScope, mixin.defFile, indent, curDepth + 1);
            } finally {
              contentStack.pop();
            }
            break;
          }
          case 'content': {
            if (contentStack.length === 0) break;
            const top = contentStack.pop();
            try {
              if (top) {
                evalPreservedNodes(top.nodes, top.scope, top.filename, indent, curDepth + 1);
              }
            } finally {
              contentStack.push(top);
            }
            break;
          }
          case 'rule': {
            const sel = evalInterpolations(n.selector, curScope, file, evalCtx, curDepth).trim();
            const ruleScope = createScope(curScope);
            lines.push(`${indent}${sel} {`);
            evalPreservedNodes(n.body, ruleScope, file, `${indent}  `, curDepth + 1);
            lines.push(`${indent}}`);
            break;
          }
          case 'at-stmt': {
            const p = evalValue(n.params, curScope, file, evalCtx, curDepth).trim();
            lines.push(p ? `${indent}@${n.name} ${p};` : `${indent}@${n.name};`);
            break;
          }
          case 'at-block': {
            const p = evalValue(n.params, curScope, file, evalCtx, curDepth).trim();
            const hdr = p ? `@${n.name} ${p}` : `@${n.name}`;
            lines.push(`${indent}${hdr} {`);
            evalPreservedNodes(n.body, createScope(curScope), file, `${indent}  `, curDepth + 1);
            lines.push(`${indent}}`);
            break;
          }
          case 'preserved-at-block': {
            const p = evalValue(n.params, curScope, file, evalCtx, curDepth).trim();
            const hdr = p ? `@${n.name} ${p}` : `@${n.name}`;
            lines.push(`${indent}${hdr} {`);
            const nested = parseBlock(n.rawBody, 0, n.rawBody.length, file);
            evalPreservedNodes(nested, createScope(curScope), file, `${indent}  `, curDepth + 1);
            lines.push(`${indent}}`);
            break;
          }
          default:
            break;
        }
      }
    }

    evalPreservedNodes(innerNodes, scope, curFile, '  ', depth);
    return lines.join('\n');
  }

  const cleaned = stripComments(source, resolvedEntry);
  const ast = parseBlock(cleaned, 0, cleaned.length, resolvedEntry);
  const rootScope = createScope(null);

  evalNodes(ast, rootScope, [], [], resolvedEntry, 0);

  const nonEmptyOutput = output.filter(
    (item) => item.kind !== 'rule' || (item.decls && item.decls.length > 0),
  );

  return {
    css: formatOutput(nonEmptyOutput),
    dependencies: Array.from(dependencies.values()),
  };
}
