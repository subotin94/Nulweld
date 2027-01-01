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
 * - `@if` / `@else if` (`@elseif`) / `@else`, `@each`, `@for`, `@while` (capped at 1000 iterations),
 *   `@debug` / `@warn` (printed to stderr, never emitted)
 * - SassScript arithmetic `+ - * / %` with parentheses, unary minus, unit-aware numbers and string
 *   concatenation in declaration values, `#{...}`, `@return`, variable assignments, `@for` bounds,
 *   `@if` / `@while` conditions and call arguments. `/` divides only in a clearly arithmetic context
 *   (a `$variable` / function-result operand, grouping parentheses, `#{...}`, `@return`, `@for`, `@if`,
 *   or as part of a larger expression); literal `12px/1.5` / `16 / 9`, slash-separated properties
 *   (`grid-area`, `font`, `border-radius`, `aspect-ratio`, ...), colour functions (`rgb(0 0 0 / $a)`),
 *   custom properties, and `calc()` / `min()` / `max()` / `clamp()` / `var()` / `url()` stay verbatim
 * - Global built-ins `if()`, `nth()`, `length()`, `percentage()`, `round()`, `ceil()`, `floor()`,
 *   `abs()`, `unit()`, `unitless()`, `quote()`, `unquote()`, `str-length()`, `to-upper-case()`,
 *   `to-lower-case()`, legacy `map-get()` / `map-merge()` / ... aliases, and `$list...` rest-spread
 *   into calls
 * - Clear "Unsupported" errors (never silent pass-through) for `@extend`, `@at-root`, `@forward`,
 *   nested property blocks, Sass-only built-ins that are not implemented (`lighten()`, `darken()`,
 *   `mix()`, `map`-less list / meta / selector functions, ...), and too many / unknown arguments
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
 * Check if `ch` is a line terminator (`\n`, `\r`, U+2028, U+2029).
 * @param {string} ch
 */
function isScssLineTerminator(ch) {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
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
    const code = src.charCodeAt(i);
    if (code === 10 || code === 0x2028 || code === 0x2029) {
      line++;
      col = 1;
    } else if (code === 13) {
      if (i + 1 < limit && src.charCodeAt(i + 1) === 10) i++;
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
 * Attach structured source location fields (`file`, numeric `line`, numeric `column`)
 * onto an Error/SyntaxError so downstream error formatters never need to regex-parse
 * user-controlled error messages (e.g. `@error "see .secret/creds.json:1:1"`).
 * @template {Error} T
 * @param {T} err
 * @param {string} file
 * @param {number | null | undefined} [line]
 * @param {number | null | undefined} [col]
 * @returns {T}
 */
function attachErrorLocation(err, file, line, col) {
  /** @type {any} */ (err).file = file;
  if (typeof line === 'number' && Number.isFinite(line)) {
    /** @type {any} */ (err).line = line;
  }
  if (typeof col === 'number' && Number.isFinite(col)) {
    /** @type {any} */ (err).column = col;
  }
  return err;
}

/**
 * Starting at an opening quote `str[startIdx]` (`"` or `'`), return the index immediately
 * AFTER its matching closing quote (or `endIdx` if unterminated), tracking backslash escapes
 * and arbitrarily nested Sass `#{...}` interpolations (including same-quote strings inside `#{...}`).
 * Uses an explicit stack so deeply nested inputs never overflow the JS call stack.
 * @param {string} str
 * @param {number} startIdx
 * @param {number} [endIdx]
 * @returns {number}
 */
function scanQuotedStringEnd(str, startIdx, endIdx = str.length) {
  /** @type {Array<{ kind: 'quote', quote: string } | { kind: 'interp', depth: number }>} */
  const stack = [{ kind: 'quote', quote: str[startIdx] }];
  let i = startIdx + 1;

  while (i < endIdx && stack.length > 0) {
    const top = stack[stack.length - 1];
    const ch = str[i];
    if (top.kind === 'quote') {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '#' && i + 1 < endIdx && str[i + 1] === '{') {
        stack.push({ kind: 'interp', depth: 1 });
        i += 2;
        continue;
      }
      if (ch === top.quote) {
        stack.pop();
        i++;
        continue;
      }
      i++;
    } else {
      if (ch === '"' || ch === "'") {
        stack.push({ kind: 'quote', quote: ch });
        i++;
        continue;
      }
      if (ch === '{') {
        top.depth++;
      } else if (ch === '}') {
        top.depth--;
        if (top.depth === 0) {
          stack.pop();
        }
      }
      i++;
    }
  }

  return i > endIdx ? endIdx : i;
}

/**
 * Scan an XML attribute value quote (`attr="..."` / `attr='...'`) inside an inline SVG `<...>` tag.
 * Returns the index immediately after the closing quote, or `-1` if not preceded by `=` or if the
 * scan would cross a newline, XML tag delimiter (`<`, `>`), or CSS block boundary (`}`).
 * @param {string} str
 * @param {number} startIdx
 * @param {number} [endIdx]
 * @returns {number}
 */
function findXmlAttrQuoteEnd(str, startIdx, endIdx = str.length) {
  let k = startIdx - 1;
  while (k >= 0 && (str[k] === ' ' || str[k] === '\t')) k--;
  if (k < 0 || str[k] !== '=') return -1;
  const q = str[startIdx];
  let i = startIdx + 1;
  while (i < endIdx) {
    const c = str[i];
    if (c === '\\' && i + 1 < endIdx) {
      i += 2;
      continue;
    }
    if (c === '\n' || c === '\r' || c === '<' || c === '>' || c === '}') return -1;
    if (c === q) return i + 1;
    i++;
  }
  return -1;
}

/**
 * Scan a Sass expression string literal inside unquoted `url(...)` (e.g. `url($dir + "/a)b.png")`,
 * `url($d + "//#{$h}/a.png")`, `url($p + ";base64,//AAAA")`).
 * Requires a Sass expression delimiter before the opening quote (never mid-word apostrophes like
 * `don't` / `bob's`), skips backslash escapes and balanced `#{...}` interpolation spans, allows
 * literal `;` inside quoted substrings, and aborts before crossing newlines, unescaped bare `{`/`}`
 * outside `#{...}`, or `);` declaration terminators.
 * @param {string} str
 * @param {number} startIdx
 * @param {number} [endIdx]
 * @returns {number}
 */
function findSassUrlQuoteEnd(str, startIdx, endIdx = str.length) {
  if (startIdx > 0 && !/[\s(+:,=]/.test(str[startIdx - 1])) return -1;
  const q = str[startIdx];
  const candidate = scanQuotedStringEnd(str, startIdx, endIdx);
  if (candidate <= startIdx + 1 || str[candidate - 1] !== q) return -1;
  const innerEnd = candidate - 1;
  let k = startIdx + 1;
  while (k < innerEnd) {
    const c = str[k];
    if (c === '\\') {
      if (k + 1 < innerEnd && isScssLineTerminator(str[k + 1])) return -1;
      k += 2;
      continue;
    }
    if (c === '#' && k + 1 < innerEnd && str[k + 1] === '{') {
      k += 2;
      let interpDepth = 1;
      while (k < innerEnd && interpDepth > 0) {
        const ic = str[k];
        if (ic === '\\') {
          if (k + 1 < innerEnd && isScssLineTerminator(str[k + 1])) return -1;
          k += 2;
          continue;
        }
        if (isScssLineTerminator(ic)) return -1;
        if (ic === '"' || ic === "'") {
          const nestedEnd = scanQuotedStringEnd(str, k, innerEnd);
          if (nestedEnd <= k + 1 || str[nestedEnd - 1] !== ic) return -1;
          for (let j = k + 1; j < nestedEnd - 1; j++) {
            if (isScssLineTerminator(str[j])) return -1;
          }
          k = nestedEnd;
          continue;
        }
        if (ic === '{') interpDepth++;
        else if (ic === '}') interpDepth--;
        k++;
      }
      if (interpDepth !== 0) return -1;
      continue;
    }
    if (isScssLineTerminator(c) || c === '{' || c === '}') return -1;
    if (c === ')') {
      let m = k + 1;
      while (m < innerEnd && (str[m] === ' ' || str[m] === '\t')) m++;
      if (m < innerEnd && str[m] === ';') return -1;
    }
    k++;
  }
  return candidate;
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
 * Scan a CSS/Sass `url(...)` token starting at `urlStartIdx` (where `isUrlStart(src, urlStartIdx)`
 * is true), returning the index immediately after its matching closing `)` (or `endIdx` if unclosed).
 * Respects backslash escapes, Sass `#{...}` interpolation, quoted URLs, XML attribute quotes inside
 * inline SVG tags (`<svg ...>`), and Sass expression strings (`findSassUrlQuoteEnd`), while ignoring
 * bare apostrophes in unquoted URLs and SVG text nodes (e.g. `don't`, `bob's`).
 * @param {string} src
 * @param {number} urlStartIdx
 * @param {number} [endIdx]
 * @returns {number}
 */
function scanUrlEnd(src, urlStartIdx, endIdx = src.length) {
  let i = urlStartIdx + 4;
  while (i < endIdx && /\s/.test(src[i])) i++;
  const startsQuoted = i < endIdx && (src[i] === '"' || src[i] === "'");
  const isRawUri = !startsQuoted && /^(?:https?:|data:|\/\/\S)/i.test(src.slice(i, Math.min(endIdx, i + 16)));
  let parenDepth = 1;
  let inXmlTag = false;
  let interpDepth = 0;

  while (i < endIdx && parenDepth > 0) {
    const c = src[i];
    if (c === '\\' && i + 1 < endIdx) {
      i += 2;
      continue;
    }
    if (interpDepth > 0) {
      if (c === '"' || c === "'") {
        i = scanQuotedStringEnd(src, i, endIdx);
        continue;
      }
      if (c === '{') interpDepth++;
      else if (c === '}') interpDepth--;
      i++;
      continue;
    }
    if (!startsQuoted && c === '#' && i + 1 < endIdx && src[i + 1] === '{') {
      interpDepth = 1;
      i += 2;
      continue;
    }
    if (!startsQuoted) {
      if (c === '<') {
        inXmlTag = true;
        i++;
        continue;
      }
      if (c === '>') {
        inXmlTag = false;
        i++;
        continue;
      }
    }
    if (c === '"' || c === "'") {
      if (startsQuoted) {
        i = scanQuotedStringEnd(src, i, endIdx);
        continue;
      }
      const qEnd = isRawUri
        ? inXmlTag
          ? findXmlAttrQuoteEnd(src, i, endIdx)
          : -1
        : inXmlTag
          ? findXmlAttrQuoteEnd(src, i, endIdx)
          : findSassUrlQuoteEnd(src, i, endIdx);
      if (qEnd !== -1) {
        i = qEnd;
        continue;
      }
    }
    if (c === '(') parenDepth++;
    else if (c === ')') parenDepth--;
    i++;
  }
  return i;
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

  const consumeBlockComment = () => {
    const startPos = i;
    i += 2;
    let closed = false;
    while (i < len) {
      if (source[i] === '*' && source[i + 1] === '/') {
        i += 2;
        closed = true;
        break;
      }
      if (source[i] === '\r') {
        out += '\n';
        i += source[i + 1] === '\n' ? 2 : 1;
        continue;
      }
      if (source[i] === '\n' || source[i] === '\u2028' || source[i] === '\u2029') out += '\n';
      i++;
    }
    if (!closed) {
      const { line, col } = getLineCol(source, startPos);
      throw attachErrorLocation(
        new SyntaxError(`Unclosed block comment in ${filename}:${line}:${col}`),
        filename,
        line,
        col,
      );
    }
    out += ' ';
  };

  while (i < len) {
    const ch = source[i];

    // Quoted strings: preserve verbatim (including nested `#{...}` with matching quotes)
    if (ch === '"' || ch === "'") {
      const endStr = scanQuotedStringEnd(source, i, len);
      out += source.slice(i, endStr);
      i = endStr;
      continue;
    }

    // url(...) — preserve unquoted URLs containing `//` or `/*` (e.g. https://, data:image/svg+xml, //cdn)
    // while stripping leading/inline Sass `//` and `/* ... */` comments in quoted or Sass-expression url(...)
    if (isUrlStart(source, i)) {
      out += source.slice(i, i + 4);
      i += 4;
      // Strip leading whitespace, `/* ... */`, and `// ...` comments (where `//` is followed by
      // whitespace or EOF, so protocol-relative `//host/...` stays intact) before quote detection.
      while (i < len) {
        if (/\s/.test(source[i])) {
          out += source[i++];
          continue;
        }
        if (source[i] === '/' && source[i + 1] === '*') {
          consumeBlockComment();
          continue;
        }
        if (
          source[i] === '/' &&
          source[i + 1] === '/' &&
          (i + 2 >= len || /\s/.test(source[i + 2]))
        ) {
          i += 2;
          while (i < len && !isScssLineTerminator(source[i])) i++;
          continue;
        }
        break;
      }
      if (i < len && (source[i] === '"' || source[i] === "'")) {
        const endStr = scanQuotedStringEnd(source, i, len);
        out += source.slice(i, endStr);
        i = endStr;
        // Strip Sass `//` and `/* ... */` comments between quoted URL string and closing `)`
        let parenDepth = 1;
        while (i < len && parenDepth > 0) {
          const c = source[i];
          if (c === '/' && source[i + 1] === '/') {
            i += 2;
            while (i < len && !isScssLineTerminator(source[i])) i++;
            continue;
          }
          if (c === '/' && source[i + 1] === '*') {
            consumeBlockComment();
            continue;
          }
          if (c === '"' || c === "'") {
            const qEnd = scanQuotedStringEnd(source, i, len);
            out += source.slice(i, qEnd);
            i = qEnd;
            continue;
          }
          out += c;
          i++;
          if (c === '(') parenDepth++;
          else if (c === ')') parenDepth--;
        }
      } else {
        // Unquoted url(...) — track balanced parentheses plus XML attribute quotes inside `<...>`
        // (or Sass expression strings when not a raw http(s)/data/protocol-relative URI), so mid-word
        // apostrophes (`<text>don't</text>`) never run past `)` or `}` on single-line stylesheets.
        const isRawUri = /^(?:https?:|data:|\/\/\S)/i.test(source.slice(i, i + 16));
        let parenDepth = 1;
        let inXmlTag = false;
        let interpDepth = 0;
        while (i < len && parenDepth > 0) {
          const c = source[i];
          if (c === '\\' && i + 1 < len) {
            out += c + source[i + 1];
            i += 2;
            continue;
          }
          if (interpDepth > 0) {
            if (c === '"' || c === "'") {
              const qEnd = scanQuotedStringEnd(source, i, len);
              out += source.slice(i, qEnd);
              i = qEnd;
              continue;
            }
            if (c === '/' && source[i + 1] === '/') {
              i += 2;
              while (i < len && !isScssLineTerminator(source[i])) i++;
              continue;
            }
            if (c === '/' && source[i + 1] === '*') {
              consumeBlockComment();
              continue;
            }
            if (c === '{') interpDepth++;
            else if (c === '}') interpDepth--;
            out += c;
            i++;
            continue;
          }
          if (c === '#' && i + 1 < len && source[i + 1] === '{') {
            interpDepth = 1;
            out += '#{';
            i += 2;
            continue;
          }
          if (!isRawUri) {
            if (c === '/' && source[i + 1] === '/') {
              i += 2;
              while (i < len && !isScssLineTerminator(source[i])) i++;
              continue;
            }
            if (c === '/' && source[i + 1] === '*') {
              consumeBlockComment();
              continue;
            }
          }
          if (c === '<') {
            inXmlTag = true;
            out += c;
            i++;
            continue;
          }
          if (c === '>') {
            inXmlTag = false;
            out += c;
            i++;
            continue;
          }
          if (c === '"' || c === "'") {
            const qEnd = isRawUri
              ? inXmlTag
                ? findXmlAttrQuoteEnd(source, i, len)
                : -1
              : inXmlTag
                ? findXmlAttrQuoteEnd(source, i, len)
                : findSassUrlQuoteEnd(source, i, len);
            if (qEnd !== -1) {
              out += source.slice(i, qEnd);
              i = qEnd;
              continue;
            }
          }
          out += c;
          i++;
          if (c === '(') parenDepth++;
          else if (c === ')') parenDepth--;
        }
      }
      continue;
    }

    // Single-line comment `// ...`
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && !isScssLineTerminator(source[i])) {
        i++;
      }
      continue;
    }

    // Block comment `/* ... */` — strip while preserving newlines for line accuracy
    if (ch === '/' && source[i + 1] === '*') {
      consumeBlockComment();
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
    if (isUrlStart(str, i)) {
      i = scanUrlEnd(str, i, str.length);
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = scanQuotedStringEnd(str, i, str.length);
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
    let i = 0;
    while (i < s.length - 1) {
      const ch = s[i];
      if (isUrlStart(s, i)) {
        const urlEnd = scanUrlEnd(s, i, s.length);
        if (urlEnd > s.length - 1) {
          wrapsAll = false;
          break;
        }
        i = urlEnd;
        continue;
      }
      if (ch === '"' || ch === "'") {
        i = scanQuotedStringEnd(s, i, s.length - 1);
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
      i++;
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
      if (isUrlStart(str, i)) {
        i = scanUrlEnd(str, i, len);
        continue;
      }
      if (ch === '"' || ch === "'") {
        i = scanQuotedStringEnd(str, i, len);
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
    if (isUrlStart(str, i)) {
      i = scanUrlEnd(str, i, str.length);
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = scanQuotedStringEnd(str, i, str.length);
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
    if (ch === '\\' && i + 1 < end) {
      i += 2;
      continue;
    }
    if (isUrlStart(src, i)) {
      i = scanUrlEnd(src, i, end);
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = scanQuotedStringEnd(src, i, end);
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
  throw attachErrorLocation(
    new SyntaxError(`Unclosed '{' in ${filename}:${line}:${col}`),
    filename,
    line,
    col,
  );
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

    if (ch === '\\' && i + 1 < end) {
      i += 2;
      continue;
    }

    if (isUrlStart(src, i)) {
      i = scanUrlEnd(src, i, end);
      continue;
    }

    if (ch === '"' || ch === "'") {
      i = scanQuotedStringEnd(src, i, end);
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
  if (openIdx >= 3 && isUrlStart(src, openIdx - 3)) {
    const urlEnd = scanUrlEnd(src, openIdx - 3, end);
    if (urlEnd > openIdx && src[urlEnd - 1] === ')') {
      return urlEnd - 1;
    }
    const { line, col } = getLineCol(src, openIdx);
    throw attachErrorLocation(
      new SyntaxError(`Unclosed '(' in ${filename}:${line}:${col}`),
      filename,
      line,
      col,
    );
  }
  let depth = 0;
  let i = openIdx;

  while (i < end) {
    const ch = src[i];
    if (ch === '\\' && i + 1 < end) {
      i += 2;
      continue;
    }
    if (isUrlStart(src, i)) {
      i = scanUrlEnd(src, i, end);
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = scanQuotedStringEnd(src, i, end);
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
  throw attachErrorLocation(
    new SyntaxError(`Unclosed '(' in ${filename}:${line}:${col}`),
    filename,
    line,
    col,
  );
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
    let k = parenIdx;
    while (k < atParams.length) {
      const ch = atParams[k];
      if (ch === '\\' && k + 1 < atParams.length) {
        k += 2;
        continue;
      }
      if (isUrlStart(atParams, k)) {
        k = scanUrlEnd(atParams, k, atParams.length);
        continue;
      }
      if (ch === '"' || ch === "'") {
        k = scanQuotedStringEnd(atParams, k, atParams.length);
        continue;
      }
      if (ch === '(') {
        pDepth++;
      } else if (ch === ')') {
        pDepth--;
        if (pDepth === 0) {
          closeParenIdx = k;
          break;
        }
      }
      k++;
    }
    if (closeParenIdx === -1) {
      const { line, col } = getLineCol(src, stmtStart);
      throw attachErrorLocation(
        new SyntaxError(
          `Unclosed '(' in @${kind} "${name || atParams}" parameter list in ${filename}:${line}:${col}`,
        ),
        filename,
        line,
        col,
      );
    }
    const trailingAfterParams = atParams.slice(closeParenIdx + 1).trim();
    if (trailingAfterParams) {
      const { line, col } = getLineCol(src, stmtStart);
      throw attachErrorLocation(
        new SyntaxError(
          `Unexpected trailing syntax "${trailingAfterParams}" after @${kind} "${name}" parameter list in ${filename}:${line}:${col}`,
        ),
        filename,
        line,
        col,
      );
    }
    paramsRaw = atParams.slice(parenIdx + 1, closeParenIdx);
  } else if (requireParens) {
    const { line, col } = getLineCol(src, stmtStart);
    throw attachErrorLocation(
      new SyntaxError(
        `Missing '(' in @${kind} "${name || atParams}" parameter list in ${filename}:${line}:${col}`,
      ),
      filename,
      line,
      col,
    );
  }

  if (!name) {
    const { line, col } = getLineCol(src, stmtStart);
    throw attachErrorLocation(
      new SyntaxError(`Missing @${kind} name in ${filename}:${line}:${col}`),
      filename,
      line,
      col,
    );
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
    let k = parenIdx;
    while (k < trimmed.length) {
      const ch = trimmed[k];
      if (ch === '\\' && k + 1 < trimmed.length) {
        k += 2;
        continue;
      }
      if (isUrlStart(trimmed, k)) {
        k = scanUrlEnd(trimmed, k, trimmed.length);
        continue;
      }
      if (ch === '"' || ch === "'") {
        k = scanQuotedStringEnd(trimmed, k, trimmed.length);
        continue;
      }
      if (ch === '(') {
        pDepth++;
      } else if (ch === ')') {
        pDepth--;
        if (pDepth === 0) {
          closeParenIdx = k;
          break;
        }
      }
      k++;
    }
    if (closeParenIdx === -1) {
      const { line, col } = getLineCol(src, pos);
      throw attachErrorLocation(
        new SyntaxError(
          `Unclosed '(' in @include "${targetPart || trimmed}" arguments in ${filename}:${line}:${col}`,
        ),
        filename,
        line,
        col,
      );
    }
    const trailingAfterArgs = trimmed.slice(closeParenIdx + 1).trim();
    if (trailingAfterArgs) {
      const { line, col } = getLineCol(src, pos);
      throw attachErrorLocation(
        new SyntaxError(
          `Unexpected trailing syntax "${trailingAfterArgs}" after @include "${targetPart}" arguments in ${filename}:${line}:${col}`,
        ),
        filename,
        line,
        col,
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
    throw attachErrorLocation(
      new SyntaxError(`Missing mixin name in @include at ${filename}:${line}:${col}`),
      filename,
      line,
      col,
    );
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
    throw attachErrorLocation(
      new SyntaxError(`Invalid @use syntax "${params}" in ${filename}:${line}:${col}`),
      filename,
      line,
      col,
    );
  }
  const trailing = (m[4] || '').trim();
  if (trailing) {
    const { line, col } = getLineCol(src, pos);
    if (/^with\b/i.test(trailing)) {
      throw attachErrorLocation(
        new Error(
          `Unsupported SCSS feature "@use ... with (...)" configuration in ${filename}:${line}:${col}`,
        ),
        filename,
        line,
        col,
      );
    }
    throw attachErrorLocation(
      new SyntaxError(`Unexpected trailing syntax "${trailing}" in @use at ${filename}:${line}:${col}`),
      filename,
      line,
      col,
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
      throw attachErrorLocation(
        new SyntaxError(`Unexpected '}' in ${filename}:${line}:${col}`),
        filename,
        line,
        col,
      );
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
        throw attachErrorLocation(
          new SyntaxError(`Invalid at-rule "${header}" in ${filename}:${line}:${col}`),
          filename,
          line,
          col,
        );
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
            throw attachErrorLocation(
              new SyntaxError(`Invalid @each syntax "${atParams}" in ${filename}:${line}:${col}`),
              filename,
              line,
              col,
            );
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
            throw attachErrorLocation(
              new SyntaxError(`Invalid @for syntax "${atParams}" in ${filename}:${line}:${col}`),
              filename,
              line,
              col,
            );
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

        if (atName === 'while') {
          const { line, col } = getLineCol(src, stmtStart);
          if (!atParams) {
            throw attachErrorLocation(
              new SyntaxError(`Missing condition in @while at ${filename}:${line}:${col}`),
              filename,
              line,
              col,
            );
          }
          nodes.push({
            type: 'while',
            cond: atParams,
            body: parseBlock(src, innerStart, innerEnd, filename),
            pos: stmtStart,
          });
          continue;
        }

        // `@elseif` is a deprecated (but accepted) Sass alias of `@else if`
        if (atName === 'else' || atName === 'elseif') {
          const prev = nodes[nodes.length - 1];
          if (!prev || prev.type !== 'if') {
            const { line, col } = getLineCol(src, stmtStart);
            throw attachErrorLocation(
              new SyntaxError(`@${atName} without matching @if in ${filename}:${line}:${col}`),
              filename,
              line,
              col,
            );
          }
          const body = parseBlock(src, innerStart, innerEnd, filename);
          if (atName === 'elseif') {
            prev.branches.push({ cond: atParams, body });
          } else if (/^if\b/i.test(atParams)) {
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
            src,
            innerStart,
            innerEnd,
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
          throw attachErrorLocation(
            new Error(
              `Unsupported SCSS directive "@at-root" in ${filename}:${line}:${col} (write top-level rules directly instead)`,
            ),
            filename,
            line,
            col,
          );
        }

        // Unknown at-rule with block: preserve cleanly
        nodes.push({
          type: 'preserved-at-block',
          name: atName,
          params: atParams,
          src,
          innerStart,
          innerEnd,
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
          let k = parenIdx;
          while (k < atParams.length) {
            const ch = atParams[k];
            if (ch === '\\' && k + 1 < atParams.length) {
              k += 2;
              continue;
            }
            if (isUrlStart(atParams, k)) {
              k = scanUrlEnd(atParams, k, atParams.length);
              continue;
            }
            if (ch === '"' || ch === "'") {
              k = scanQuotedStringEnd(atParams, k, atParams.length);
              continue;
            }
            if (ch === '(') {
              pDepth++;
            } else if (ch === ')') {
              pDepth--;
              if (pDepth === 0) break;
            }
            k++;
          }
          if (pDepth !== 0) {
            const name = atParams.slice(0, parenIdx).trim();
            throw attachErrorLocation(
              new SyntaxError(
                `Unclosed '(' in @${atName} "${name || atParams}" parameter list in ${filename}:${line}:${col}`,
              ),
              filename,
              line,
              col,
            );
          }
        }
        throw attachErrorLocation(
          new SyntaxError(`Missing '{' block for @${atName} "${atParams}" in ${filename}:${line}:${col}`),
          filename,
          line,
          col,
        );
      }

      if (atName === 'return') {
        const { line, col } = getLineCol(src, stmtStart);
        if (!atParams) {
          throw attachErrorLocation(
            new SyntaxError(`Missing return expression in @return at ${filename}:${line}:${col}`),
            filename,
            line,
            col,
          );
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

      if (atName === 'debug' || atName === 'warn') {
        const { line, col } = getLineCol(src, stmtStart);
        nodes.push({
          type: 'log',
          level: atName,
          expr: atParams,
          pos: stmtStart,
          line,
          col,
        });
        continue;
      }

      if (atName === 'forward') {
        const { line, col } = getLineCol(src, stmtStart);
        throw attachErrorLocation(
          new Error(
            `Unsupported SCSS directive "@forward" in ${filename}:${line}:${col} (use "@use" or "@import" instead)`,
          ),
          filename,
          line,
          col,
        );
      }

      if (atName === 'extend') {
        const { line, col } = getLineCol(src, stmtStart);
        throw attachErrorLocation(
          new Error(
            `Unsupported SCSS directive "@extend" in ${filename}:${line}:${col} (use "@mixin" / "@include" instead)`,
          ),
          filename,
          line,
          col,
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
      // Sass nested properties (`font: { family: x; size: 1px }`, `margin: 0 { top: 1px }`):
      // a declaration name followed by `:` + whitespace can never start a selector.
      if (/^[a-zA-Z][a-zA-Z0-9_-]*\s*:(?:\s|$)/.test(header)) {
        const { line, col } = getLineCol(src, stmtStart);
        throw attachErrorLocation(
          new Error(
            `Unsupported SCSS feature "nested properties" ("${header.replace(/\s+/g, ' ')} { ... }") in ${filename}:${line}:${col} (write each longhand declaration explicitly, e.g. "font-family: ..." instead)`,
          ),
          filename,
          line,
          col,
        );
      }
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
        throw attachErrorLocation(
          new SyntaxError(`Invalid variable declaration "${header}" in ${filename}:${line}:${col}`),
          filename,
          line,
          col,
        );
      }
      const rawName = header.slice(1, colonIdx).trim();
      let rawVal = header.slice(colonIdx + 1).trim();
      let isDefault = false;
      let isGlobal = false;

      // Strip trailing Sass flags (!default / !global) in any order (including spaceless `10px!default`, outside quotes/parens)
      const isUnquotedTailIndex = (str, targetIdx) => {
        let paren = 0;
        let k = 0;
        while (k < targetIdx) {
          const ch = str[k];
          if (isUrlStart(str, k)) {
            const nextK = scanUrlEnd(str, k, str.length);
            if (nextK > targetIdx) return false;
            k = nextK;
            continue;
          }
          if (ch === '"' || ch === "'") {
            const nextK = scanQuotedStringEnd(str, k, str.length);
            if (nextK > targetIdx) return false;
            k = nextK;
            continue;
          }
          if (ch === '(') {
            paren++;
          } else if (ch === ')' && paren > 0) {
            paren--;
          }
          k++;
        }
        return paren === 0;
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
      throw attachErrorLocation(
        new SyntaxError(`Expected ':' in declaration "${header}" at ${filename}:${line}:${col}`),
        filename,
        line,
        col,
      );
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
    starVars: new Map(),
    starMixins: new Map(),
    starFunctions: new Map(),
    namespaces: parent ? parent.namespaces : new Map(),
    parent,
    root: null,
    isControlFlow: Boolean(isControlFlow),
  };
  scope.root = root || (parent ? parent.root : scope);
  return scope;
}

/**
 * Filter out Sass module-private members (canonical names starting with `-`, covering both `-` and `_`).
 * @template V
 * @param {Map<string, V>} map
 * @returns {Map<string, V>}
 */
function filterPublicModuleMembers(map) {
  /** @type {Map<string, V>} */
  const pub = new Map();
  for (const [k, v] of map) {
    if (!k.startsWith('-')) {
      pub.set(k, v);
    }
  }
  return pub;
}

/**
 * Look up a variable by canonical name in lexical scope chain.
 * @param {any} scope
 * @param {string} name
 * @returns {{ found: boolean, value: string, owner: any, fromStar: boolean }}
 */
function lookupVar(scope, name) {
  const key = canonName(name);
  let cur = scope;
  while (cur) {
    if (cur.vars.has(key)) {
      return { found: true, value: cur.vars.get(key), owner: cur, fromStar: false };
    }
    if (cur.starVars && cur.starVars.has(key)) {
      return { found: true, value: cur.starVars.get(key), owner: cur, fromStar: true };
    }
    cur = cur.parent;
  }
  return { found: false, value: '', owner: null, fromStar: false };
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
  if (key.startsWith('-')) {
    throw new ReferenceError(`Cannot access private SCSS variable "${ns}.$${name}"`);
  }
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
    if (key.startsWith('-')) {
      throw new ReferenceError(`Cannot access private SCSS mixin "${ns}.${name}"`);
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
    if (cur.starMixins && cur.starMixins.has(key)) return cur.starMixins.get(key);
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
    if (cur.starFunctions && cur.starFunctions.has(key)) {
      return cur.starFunctions.get(key);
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
  if (key.startsWith('-')) {
    throw new ReferenceError(`Cannot access private SCSS function "${ns}.${name}" in ${filename}`);
  }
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

const SASS_URL_FN_CALL_RE =
  /(?:^|[\s,(])[a-zA-Z_-][a-zA-Z0-9_-]*(?:\.[a-zA-Z_-][a-zA-Z0-9_-]*)?\(/;
const NS_VAR_RE = /([a-zA-Z_][a-zA-Z0-9_-]*)\.\$([a-zA-Z_-][a-zA-Z0-9_-]*)/y;
const NS_FN_RE = /([a-zA-Z_][a-zA-Z0-9_-]*)\.([a-zA-Z_-][a-zA-Z0-9_-]*)\(/y;
const HYPHEN_FN_RE = /(-[a-zA-Z_][a-zA-Z0-9_-]*)\(/y;
const PLAIN_FN_RE = /([a-zA-Z_][a-zA-Z0-9_-]*)\(/y;
const LOCAL_VAR_RE = /([a-zA-Z_-][a-zA-Z0-9_-]*)/y;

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
  if (ctx && depth > ctx.maxDepth) {
    throw new Error(`SCSS maximum recursion depth (${ctx.maxDepth}) exceeded in "${filename}"`);
  }
  let out = '';
  let i = 0;

  while (i < str.length) {
    if (str[i] === '\\' && i + 1 < str.length) {
      out += str[i] + str[i + 1];
      i += 2;
      continue;
    }
    if (str[i] === '#' && str[i + 1] === '{') {
      const openIdx = i + 1;
      const closeIdx = findMatchingBrace(str, openIdx, str.length, filename);
      const inner = str.slice(openIdx + 1, closeIdx).trim();
      const evaluated = hasBooleanOp(inner)
        ? evalSassExpr(inner, scope, filename, ctx, depth + 1)
        : evalValue(inner, scope, filename, ctx, depth + 1, ARITH_EXPR);
      if (classifySassScalar(evaluated).kind !== 'null') {
        out += unquote(unwrapCssCommaList(evaluated));
      }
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
function evalValue(raw, scope, filename, ctx = null, depth = 0, arith = ARITH_DECL) {
  if (ctx && depth > ctx.maxDepth) {
    throw new Error(`SCSS maximum recursion depth (${ctx.maxDepth}) exceeded in "${filename}"`);
  }

  /** @type {Array<{ k: 'lit' | 'dyn' | 'str' | 'interp' | 'raw', t: string }>} */
  const parts = [];
  /** @param {string} t */
  const lit = (t) => {
    const last = parts[parts.length - 1];
    if (last && last.k === 'lit') last.t += t;
    else parts.push({ k: 'lit', t });
  };
  /** @param {'dyn' | 'str' | 'interp' | 'raw'} k @param {string} t */
  const atom = (k, t) => {
    parts.push({ k, t: String(t) });
  };
  const len = raw.length;
  let i = 0;

  while (i < len) {
    const ch = raw[i];

    // Interpolation `#{...}`
    if (ch === '#' && raw[i + 1] === '{') {
      const closeIdx = findMatchingBrace(raw, i + 1, len, filename);
      const inner = raw.slice(i + 2, closeIdx).trim();
      const evaluated = hasBooleanOp(inner)
        ? evalSassExpr(inner, scope, filename, ctx, depth + 1)
        : evalValue(inner, scope, filename, ctx, depth + 1, ARITH_EXPR);
      if (classifySassScalar(evaluated).kind !== 'null') {
        atom('interp', unquote(unwrapCssCommaList(evaluated)));
      }
      i = closeIdx + 1;
      continue;
    }

    // Quoted strings: preserve quotes (including nested same-quote strings in `#{...}`), expand `#{...}` inside
    if (ch === '"' || ch === "'") {
      const endStr = scanQuotedStringEnd(raw, i, len);
      const s = raw.slice(i, endStr);
      i = endStr;
      atom('str', evalInterpolations(s, scope, filename, ctx, depth));
      continue;
    }

    // url(...): expand Sass `$var` / `ns.$var` / function calls while preserving raw http(s):/data: URLs
    if (isUrlStart(raw, i)) {
      const urlStart = i;
      i = scanUrlEnd(raw, i, len);
      const s = raw.slice(urlStart, i);
      if (s.endsWith(')')) {
        const inner = s.slice(4, -1);
        const innerTrim = inner.trim();
        if (
          innerTrim.length > 0 &&
          !isSingleQuotedString(innerTrim) &&
          !/^(?:https?:|data:|\/\/\S)/i.test(innerTrim) &&
          (innerTrim.includes('$') || SASS_URL_FN_CALL_RE.test(innerTrim))
        ) {
          atom('raw', `url(${evalValue(innerTrim, scope, filename, ctx, depth + 1, ARITH_DECL_SLASH)})`);
          continue;
        }
      }
      atom('raw', evalInterpolations(s, scope, filename, ctx, depth + 1));
      continue;
    }

    // Namespaced variable (`alias.$var`), namespaced function call (`alias.fn(...)`),
    // or unqualified function call (`fn(...)`, allowing unary minus like `-tokens.$gap` / `-my-fn(...)`)
    if (/[a-zA-Z_-]/.test(ch)) {
      // Preserve CSS custom property prefixes `--*` untouched
      if (ch === '-' && raw[i + 1] === '-') {
        lit('--');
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
          NS_VAR_RE.lastIndex = i;
          const nsVarMatch = NS_VAR_RE.exec(raw);
          if (nsVarMatch) {
            const val = lookupNamespacedVar(scope, nsVarMatch[1], nsVarMatch[2]);
            atom('dyn', val);
            i += nsVarMatch[0].length;
            continue;
          }

          // 2. Namespaced function call: `alias.fn(...)`
          NS_FN_RE.lastIndex = i;
          const nsFnMatch = NS_FN_RE.exec(raw);
          if (nsFnMatch) {
            const ns = nsFnMatch[1];
            const fnName = nsFnMatch[2];
            const openParenIdx = i + nsFnMatch[0].length - 1;
            const closeParenIdx = findMatchingParen(raw, openParenIdx, len, filename);
            const argsRaw = raw.slice(openParenIdx + 1, closeParenIdx);
            const fnDef = lookupNamespacedFunction(scope, ns, fnName, filename);
            const parsedArgs = parseCallArgs(argsRaw);
            atom('dyn', ctx.invokeFunction(fnDef, parsedArgs, scope, filename, depth + 1));
            i = closeParenIdx + 1;
            continue;
          }
        }

        // 3. Unqualified function call: `fn(...)` (invoke if registered in Sass scope;
        //    otherwise keep native CSS function name + `(` and continue scanning inside arguments)
        const fnRe = ch === '-' ? HYPHEN_FN_RE : PLAIN_FN_RE;
        fnRe.lastIndex = i;
        const fnMatch = fnRe.exec(raw);
        if (fnMatch) {
          const fnName = fnMatch[1];
          const fnDef = lookupLocalFunction(scope, fnName);
          if (fnDef) {
            const openParenIdx = i + fnMatch[0].length - 1;
            const closeParenIdx = findMatchingParen(raw, openParenIdx, len, filename);
            const argsRaw = raw.slice(openParenIdx + 1, closeParenIdx);
            const parsedArgs = parseCallArgs(argsRaw);
            atom('dyn', ctx.invokeFunction(fnDef, parsedArgs, scope, filename, depth + 1));
            i = closeParenIdx + 1;
            continue;
          }
          if (ch !== '-') {
            const builtinRes = callGlobalSassBuiltin(fnName, raw, i + fnMatch[0].length - 1, len, scope, filename, ctx, depth);
            if (builtinRes !== null) {
              atom('dyn', builtinRes.value);
              i = builtinRes.next;
              continue;
            }
          }
          if (ch === '-') {
            // Emit `-` alone so unary minus before a Sass function (`-my-fn(...)`) matches at i + 1
            lit('-');
            i++;
            continue;
          }
          // Native CSS function (`var(`, `calc(`, `color-mix(`, `linear-gradient(`, etc.)
          lit(fnMatch[0]);
          i += fnMatch[0].length;
          continue;
        }
      }
    }

    // Local / scoped variable: `$var` (including leading-hyphen private vars like `$-secret`)
    if (ch === '$' && i + 1 < len && /[a-zA-Z_-]/.test(raw[i + 1])) {
      LOCAL_VAR_RE.lastIndex = i + 1;
      const varMatch = LOCAL_VAR_RE.exec(raw);
      if (varMatch) {
        const res = lookupVar(scope, varMatch[1]);
        if (!res.found) {
          throw new ReferenceError(`Undefined SCSS variable "$${varMatch[1]}" in ${filename}`);
        }
        atom('dyn', res.value);
        i += 1 + varMatch[1].length;
        continue;
      }
    }

    lit(ch);
    i++;
  }

  return applyArithmetic(parts, arith, filename);
}

const SASS_UNIT_CONVERSIONS = Object.freeze(
  Object.assign(Object.create(null), {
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
  }),
);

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
  const lu = Object.hasOwn(SASS_UNIT_CONVERSIONS, lhs.unit) ? SASS_UNIT_CONVERSIONS[lhs.unit] : null;
  const ru = Object.hasOwn(SASS_UNIT_CONVERSIONS, rhs.unit) ? SASS_UNIT_CONVERSIONS[rhs.unit] : null;
  if (lu && ru && lu.group === ru.group) {
    return { ok: true, a: lhs.value * lu.factor, b: rhs.value * ru.factor };
  }
  return { ok: false, a: lhs.value, b: rhs.value };
}

/**
 * Try to parse a Sass comma-separated list (`(1, 2)`, `1, 2`, `(1px solid red,)`) into its item strings.
 * Returns `null` for non-comma values, empty `()`, and Sass maps.
 * @param {string} raw
 * @returns {string[] | null}
 */
function tryParseSassCommaList(raw) {
  const trimmed = raw.trim();
  let inner = trimmed;
  while (hasWrappingParens(inner)) {
    const candidate = inner.slice(1, -1).trim();
    if (!candidate) return null;
    if (indexOfTopLevel(candidate, ':') !== -1) return null;
    inner = candidate;
  }
  const parts = splitTopLevel(inner, ',');
  if (parts.length <= 1) return null;
  const items = parts.map((p) => p.trim());
  if (items.length > 1 && items[items.length - 1] === '') {
    items.pop();
  }
  return items;
}

/**
 * Evaluate Sass `==` equality preserving quote/type/unit distinctions (`"false" == false` is `false`,
 * `"10px" == 10px` is `false`, `10 == 10px` is `false`, `10px == 2rem` is `false`, `"foo" == 'foo'`
 * is `true`), plus structural equality for Sass maps (including `()`) and comma-separated lists.
 * @param {ReturnType<typeof classifySassScalar>} lhs
 * @param {ReturnType<typeof classifySassScalar>} rhs
 * @param {number} [depth]
 * @param {number} [maxDepth]
 */
function sassValuesEqual(lhs, rhs, depth = 0, maxDepth = 64) {
  if (depth > maxDepth) {
    throw new Error(`SCSS maximum recursion depth (${maxDepth}) exceeded`);
  }
  if (lhs.kind === 'bool' || rhs.kind === 'bool') {
    return lhs.kind === 'bool' && rhs.kind === 'bool' && lhs.value === rhs.value;
  }
  if (lhs.kind === 'null' || rhs.kind === 'null') {
    return lhs.kind === 'null' && rhs.kind === 'null';
  }
  if (lhs.kind === 'number' || rhs.kind === 'number') {
    if (lhs.kind !== 'number' || rhs.kind !== 'number') return false;
    if ((lhs.unit === '') !== (rhs.unit === '')) return false;
    const norm = normalizeComparableNumbers(lhs, rhs);
    if (!norm.ok) return false;
    return Math.abs(norm.a - norm.b) <= 1e-9;
  }
  const lhsMap = lhs.kind === 'unquoted' ? tryParseSassMap(lhs.value) : null;
  const rhsMap = rhs.kind === 'unquoted' ? tryParseSassMap(rhs.value) : null;
  if (lhsMap?.ok || rhsMap?.ok) {
    if (!lhsMap?.ok || !rhsMap?.ok) return false;
    if (lhsMap.entries.length !== rhsMap.entries.length) return false;
    for (const aEntry of lhsMap.entries) {
      const bIdx = findMapEntryIndex(rhsMap.entries, aEntry.keyScalar, depth + 1, maxDepth);
      if (bIdx === -1) return false;
      const aVal = classifySassScalar(aEntry.value);
      const bVal = classifySassScalar(rhsMap.entries[bIdx].value);
      if (!sassValuesEqual(aVal, bVal, depth + 1, maxDepth)) return false;
    }
    return true;
  }
  const lhsList = lhs.kind === 'unquoted' ? tryParseSassCommaList(lhs.value) : null;
  const rhsList = rhs.kind === 'unquoted' ? tryParseSassCommaList(rhs.value) : null;
  if (lhsList || rhsList) {
    if (!lhsList || !rhsList || lhsList.length !== rhsList.length) return false;
    for (let i = 0; i < lhsList.length; i++) {
      if (
        !sassValuesEqual(
          classifySassScalar(lhsList[i]),
          classifySassScalar(rhsList[i]),
          depth + 1,
          maxDepth,
        )
      ) {
        return false;
      }
    }
    return true;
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
  let i = 0;
  while (i < str.length - 1) {
    const ch = str[i];
    if (isUrlStart(str, i)) {
      const urlEnd = scanUrlEnd(str, i, str.length);
      if (urlEnd > str.length - 1) return false;
      i = urlEnd;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = scanQuotedStringEnd(str, i, str.length - 1);
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return false;
    }
    i++;
  }
  return depth === 1;
}

/**
 * Check whether `str` is a parenthesized Sass literal (`()`, a map `(k: v)`, or a
 * comma-separated list `(a, b)` / `(a,)`) whose outer parens must NOT be stripped as grouping.
 * @param {string} str
 */
function isSassParenLiteral(str) {
  const s = str.trim();
  if (!hasWrappingParens(s)) return false;
  const inner = s.slice(1, -1).trim();
  if (inner === '') return true;
  if (indexOfTopLevel(inner, ':') !== -1) return true;
  if (splitTopLevel(inner, ',').length > 1) return true;
  return false;
}

/**
 * Strip outer grouping parentheses around expressions (e.g. `($a == 1)`, `(not $b)`, `("a)b")`)
 * while preserving Sass parenthesized literals (`()`, `('a': 1)`, `(1, 2)`).
 * @param {string} expr
 */
function stripGroupingParens(expr) {
  let s = expr.trim();
  while (hasWrappingParens(s) && !isSassParenLiteral(s)) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

/**
 * Strip redundant outer Sass comma-list wrapper parentheses (`(a, b)` -> `a, b`,
 * `(1px solid red,)` -> `1px solid red`) when emitting CSS declaration values or
 * `#{...}` interpolations, preserving CSS function calls, empty `()`, and Sass maps.
 * @param {string} val
 */
function unwrapCssCommaList(val) {
  let cur = val.trim();
  while (hasWrappingParens(cur)) {
    const inner = cur.slice(1, -1).trim();
    if (!inner) break;
    if (tryParseSassMap(cur).ok) break;
    const parts = splitTopLevel(inner, ',');
    if (parts.length > 1) {
      if (parts[parts.length - 1].trim() === '') {
        cur = parts
          .slice(0, -1)
          .map((p) => p.trim())
          .join(', ');
      } else {
        cur = inner;
      }
      continue;
    }
    break;
  }
  return cur;
}

/**
 * Find index of an entry matching `keyScalar` in a parsed Sass map entry array.
 * @param {Array<{ rawKey: string, keyScalar: ReturnType<typeof classifySassScalar>, value: string }>} entries
 * @param {ReturnType<typeof classifySassScalar>} keyScalar
 * @param {number} [depth]
 * @param {number} [maxDepth]
 */
function findMapEntryIndex(entries, keyScalar, depth = 0, maxDepth = 64) {
  for (let i = 0; i < entries.length; i++) {
    if (sassValuesEqual(entries[i].keyScalar, keyScalar, depth, maxDepth)) return i;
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
  if (entries.length === 0) {
    return { ok: false, error: `expected a Sass map, got "${trimmed}"` };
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
 * Serialize a parsed Sass map entry list back into canonical Sass map syntax,
 * wrapping comma-containing values (and comma/colon-containing keys) in `(...)`
 * so values like font stacks, shadows, or untrusted lists can never corrupt the map
 * or inject extra keys on subsequent parses.
 * @param {Array<{ rawKey: string, value: string }>} entries
 */
function serializeSassMap(entries) {
  if (entries.length === 0) return '()';
  return `(${entries
    .map((e) => {
      const k = e.rawKey.trim();
      const v = e.value.trim();
      const safeKey =
        !hasWrappingParens(k) &&
        (splitTopLevel(k, ',').length > 1 || indexOfTopLevel(k, ':') !== -1)
          ? `(${k})`
          : k;
      const safeVal =
        !hasWrappingParens(v) && splitTopLevel(v, ',').length > 1 ? `(${v})` : v;
      return `${safeKey}: ${safeVal}`;
    })
    .join(', ')})`;
}

/**
 * Merge two parsed Sass map entry lists (updating matching keys in place, appending new ones).
 * @param {Array<{ rawKey: string, keyScalar: any, value: string }>} baseEntries
 * @param {Array<{ rawKey: string, keyScalar: any, value: string }>} patchEntries
 * @param {boolean} [deep]
 * @param {string} [filename]
 * @param {number} [maxDepth]
 * @param {number} [depth]
 */
function mergeSassMapEntries(
  baseEntries,
  patchEntries,
  deep = false,
  filename = '',
  maxDepth = 64,
  depth = 0,
) {
  if (depth > maxDepth) {
    throw new Error(`SCSS maximum recursion depth (${maxDepth}) exceeded in "${filename}"`);
  }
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
            value: serializeSassMap(
              mergeSassMapEntries(a.entries, b.entries, true, filename, maxDepth, depth + 1),
            ),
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
 * @param {number} [maxDepth]
 * @param {number} [depth]
 */
function setNestedSassMapEntries(
  entries,
  rawKeys,
  leafValue,
  mergeLeaf,
  fnName,
  filename,
  maxDepth = 64,
  depth = 0,
) {
  if (depth > maxDepth) {
    throw new Error(`SCSS maximum recursion depth (${maxDepth}) exceeded in "${filename}"`);
  }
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
          ? serializeSassMap(
              mergeSassMapEntries(existing.entries, patchEntries, false, filename, maxDepth, depth + 1),
            )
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
    maxDepth,
    depth + 1,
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

  /**
   * Format a single element returned by `map.keys()` / `map.values()` so a single-entry map
   * with a space-separated value (e.g. `('border': 1px solid red)`) stays a 1-item comma list
   * `(1px solid red,)` instead of being split on whitespace by `@each`.
   * @param {string} val
   */
  const formatSingleMapListItem = (val) => {
    const t = val.trim();
    if (
      splitTopLevelWhitespace(t).length > 1 ||
      splitTopLevel(t, ',').length > 1 ||
      hasWrappingParens(t) ||
      indexOfTopLevel(t, ':') !== -1
    ) {
      return `(${t},)`;
    }
    return t;
  };

  /** @param {string} s */
  const wrapMapListElement = (s) => {
    const t = s.trim();
    return !hasWrappingParens(t) && splitTopLevel(t, ',').length > 1 ? `(${t})` : t;
  };

  functions.set('has-key', {
    builtin: true,
    name: 'map.has-key',
    /** @param {{ positional: string[], named: Map<string, string>, filename: string, maxDepth?: number, depth?: number }} call */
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
    /** @param {{ positional: string[], named: Map<string, string>, filename: string, maxDepth?: number, depth?: number }} call */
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
    /** @param {{ positional: string[], named: Map<string, string>, filename: string, maxDepth?: number, depth?: number }} call */
    invoke({ positional, named, filename, maxDepth = 64, depth = 0 }) {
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
          maxDepth,
          depth,
        );
        return serializeSassMap(updated);
      }
      const entries2 = parseSassMap(map2Val, 'map.merge', filename);
      return serializeSassMap(mergeSassMapEntries(entries1, entries2, false, filename, maxDepth, depth));
    },
  });

  functions.set('deep-merge', {
    builtin: true,
    name: 'map.deep-merge',
    /** @param {{ positional: string[], named: Map<string, string>, filename: string, maxDepth?: number, depth?: number }} call */
    invoke({ positional, named, filename, maxDepth = 64, depth = 0 }) {
      const map1Val = named.has('map1') ? named.get('map1') : positional[0];
      const map2Val = named.has('map2') ? named.get('map2') : positional[named.has('map1') ? 0 : 1];
      if (map1Val === undefined || map2Val === undefined) {
        throw new Error(`map.deep-merge(): expected "$map1" and "$map2" in ${filename}`);
      }
      const entries1 = parseSassMap(map1Val, 'map.deep-merge', filename);
      const entries2 = parseSassMap(map2Val, 'map.deep-merge', filename);
      return serializeSassMap(mergeSassMapEntries(entries1, entries2, true, filename, maxDepth, depth));
    },
  });

  functions.set('set', {
    builtin: true,
    name: 'map.set',
    /** @param {{ positional: string[], named: Map<string, string>, filename: string, maxDepth?: number, depth?: number }} call */
    invoke({ positional, named, filename, maxDepth = 64, depth = 0 }) {
      const mapVal = named.has('map') ? named.get('map') : positional[0];
      const rest = named.has('map') ? [...positional] : positional.slice(1);
      const valueVal = named.has('value') ? named.get('value') : rest.pop();
      const keys = named.has('key') ? [named.get('key'), ...rest] : rest;
      if (mapVal === undefined || keys.length === 0 || valueVal === undefined) {
        throw new Error(`map.set(): expected "$map", "$key", and "$value" in ${filename}`);
      }
      const entries = parseSassMap(mapVal, 'map.set', filename);
      const updated = setNestedSassMapEntries(
        entries,
        keys,
        valueVal,
        false,
        'map.set',
        filename,
        maxDepth,
        depth,
      );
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
      if (entries.length === 0) return '()';
      if (entries.length === 1) return formatSingleMapListItem(entries[0].rawKey);
      return entries.map((e) => wrapMapListElement(e.rawKey)).join(', ');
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
      if (entries.length === 0) return '()';
      if (entries.length === 1) return formatSingleMapListItem(entries[0].value);
      return entries.map((e) => wrapMapListElement(e.value)).join(', ');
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

// ─────────────────────────────────────────────────────────────────────────────
// SassScript arithmetic (`+ - * / %`), global built-in functions & eval-time errors
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Arithmetic evaluation modes for `evalValue`:
 * - `decl`   — declaration values, variable assignments, call arguments: `* + - %` are evaluated,
 *              `/` divides only when an operand is a `$variable` / function result, the expression
 *              sits inside grouping parentheses, or it is part of a larger arithmetic expression
 *              (a plain literal `12px/1.5` or `16 / 9` stays verbatim).
 * - `expr`   — `#{...}`, `@return`, `@for` bounds, `@if` / `@while` operands: `/` always divides.
 * - `params` — at-rule preludes (`@media`, `@supports`, `@scope`, ...): only expressions with a
 *              `$variable` / function-result operand are evaluated.
 * - `none`   — never evaluated (`url(...)` contents).
 * `slashSep` marks properties whose top-level `/` is a CSS separator (`grid-area`, `font`, ...).
 */
const ARITH_DECL = Object.freeze({ mode: 'decl', slashSep: false });
const ARITH_DECL_SLASH = Object.freeze({ mode: 'decl', slashSep: true });
const ARITH_EXPR = Object.freeze({ mode: 'expr', slashSep: false });
const ARITH_PARAMS = Object.freeze({ mode: 'params', slashSep: false });
const ARITH_NONE = Object.freeze({ mode: 'none', slashSep: false });

/** Cheap pre-check: does a literal chunk contain anything that could be an arithmetic operator? */
const ARITH_CANDIDATE_RE = /[*/]|(?:^|\s)[+%-](?:\s|$)|^[+-]|[+-]$/;
const ARITH_NUMBER_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(%|[a-zA-Z]+)?$/;
const ARITH_IDENT_RE = /^-?[a-zA-Z_][a-zA-Z0-9_-]*$/;

/**
 * CSS functions whose contents are never evaluated arithmetically (only `$var`, Sass function
 * calls, and `#{...}` are substituted): CSS math functions own their operators.
 */
const ARITH_VERBATIM_FUNCTIONS = new Set([
  'calc', '-webkit-calc', '-moz-calc', 'min', 'max', 'clamp', 'var', 'env', 'url', 'attr',
  'expression', 'element', 'round', 'mod', 'rem', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan',
  'atan2', 'pow', 'sqrt', 'hypot', 'log', 'exp', 'abs', 'sign', 'selector', 'anchor',
  'anchor-size', 'calc-size',
]);

/** CSS functions whose top-level `/` is a separator (alpha channel), never a division. */
const ARITH_SLASH_SEPARATOR_FUNCTIONS = new Set([
  'rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch', 'color', 'device-cmyk',
  'image-set',
]);

/** CSS properties whose top-level `/` is a separator, never a division (use `(a / b)` to divide). */
const ARITH_SLASH_SEPARATOR_PROPS = new Set([
  'aspect-ratio', 'background', 'border-image', 'border-radius', 'container', 'font', 'grid',
  'grid-area', 'grid-column', 'grid-row', 'grid-template', 'mask', 'mask-border', 'offset',
  '-webkit-border-radius', '-webkit-mask', '-webkit-mask-box-image',
]);

/**
 * Sass global built-in functions that this compiler does not implement and that are NOT valid
 * plain-CSS function names: calling one throws instead of leaking the call into the CSS.
 * (`invert()`, `grayscale()`, `opacity()`, `alpha()`, `rgba()`, `min()`, `max()`, `random()` ...
 * are also CSS functions and therefore always pass through; `saturate()` throws only in its
 * two-argument Sass form.)
 */
const UNSUPPORTED_SASS_FUNCTIONS = new Set([
  // sass:color
  'lighten', 'darken', 'desaturate', 'adjust-hue', 'mix', 'transparentize', 'opacify',
  'fade-in', 'fade-out', 'scale-color', 'adjust-color', 'change-color', 'complement',
  'ie-hex-str', 'red', 'green', 'blue', 'hue', 'saturation', 'lightness', 'blackness',
  'whiteness',
  // sass:list
  'append', 'join', 'index', 'zip', 'set-nth', 'list-separator', 'is-bracketed',
  // sass:string
  'str-index', 'str-insert', 'str-slice', 'unique-id',
  // sass:math
  'comparable', 'math-div',
  // sass:meta
  'type-of', 'inspect', 'call', 'get-function', 'variable-exists', 'global-variable-exists',
  'function-exists', 'mixin-exists', 'content-exists', 'feature-exists', 'keywords',
  // sass:selector
  'selector-nest', 'selector-append', 'selector-extend', 'selector-replace', 'selector-unify',
  'is-superselector', 'simple-selectors', 'selector-parse',
]);

/** Legacy global aliases of the built-in `sass:map` module functions. */
const LEGACY_MAP_FUNCTIONS = new Map([
  ['map-get', 'get'],
  ['map-has-key', 'has-key'],
  ['map-merge', 'merge'],
  ['map-keys', 'keys'],
  ['map-values', 'values'],
  ['map-remove', 'remove'],
]);

/**
 * Create a compile error raised while evaluating a statement. The statement evaluators attach the
 * statement's `file:line:col` (see `withNodeLocation`), giving these errors the same shape as the
 * parse-time `Unsupported SCSS ...` errors.
 * @param {string} msg
 * @param {string} filename
 * @param {string} [hint]
 */
function scssEvalError(msg, filename, hint = '') {
  const err = new Error(`${msg} in ${filename}${hint ? ` (${hint})` : ''}`);
  /** @type {any} */ (err).scssPending = { msg, hint };
  return err;
}

/**
 * Format a computed number the way Dart Sass prints it (max 10 decimals, no trailing zeros).
 * @param {number} n
 */
function formatSassNumber(n) {
  let r = Math.round(n * 1e10) / 1e10;
  if (!Number.isFinite(r)) r = n;
  if (Object.is(r, -0)) r = 0;
  let s = String(r);
  if (/e/i.test(s)) {
    s = r.toFixed(10);
    if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  }
  return s;
}

/**
 * Parse a plain Sass number (`12`, `-1.5px`, `50%`, `.5em`) preserving the unit's spelling.
 * @param {string} text
 * @returns {{ num: number, unit: string } | null}
 */
function parseArithNumber(text) {
  const m = ARITH_NUMBER_RE.exec(text.trim());
  if (!m) return null;
  return { num: Number(m[1]), unit: m[2] || '' };
}

/**
 * Parse a number, or a literal slash-separated number pair stored in a variable / passed as an
 * argument (`$ratio: 16/9`, `percentage(1/3)`). Like Dart Sass, such a value prints with its slash
 * but acts as the quotient as soon as it is used as a number.
 * @param {string} text
 * @returns {{ num: number, unit: string } | null}
 */
function parseArithNumberOrQuotient(text) {
  const direct = parseArithNumber(text);
  if (direct) return direct;
  const slash = text.indexOf('/');
  if (slash === -1) return null;
  const a = parseArithNumber(text.slice(0, slash));
  const b = parseArithNumber(text.slice(slash + 1));
  if (!a || !b || b.num === 0) return null;
  if (!b.unit) return { num: a.num / b.num, unit: a.unit };
  if (!a.unit) return null;
  const f = unitConversionFactor(b.unit, a.unit);
  if (f === null) return null;
  return { num: a.num / (b.num * f), unit: '' };
}

/**
 * Factor converting a value in `fromUnit` into `toUnit`, or `null` when incompatible.
 * @param {string} fromUnit
 * @param {string} toUnit
 */
function unitConversionFactor(fromUnit, toUnit) {
  const f = fromUnit.toLowerCase();
  const t = toUnit.toLowerCase();
  if (f === t) return 1;
  const fu = Object.hasOwn(SASS_UNIT_CONVERSIONS, f) ? SASS_UNIT_CONVERSIONS[f] : null;
  const tu = Object.hasOwn(SASS_UNIT_CONVERSIONS, t) ? SASS_UNIT_CONVERSIONS[t] : null;
  if (fu && tu && fu.group === tu.group) return fu.factor / tu.factor;
  return null;
}

/** Marker thrown when a candidate expression turns out not to be arithmetic (left verbatim). */
const ARITH_SOFT_FAIL = Symbol('scss-arith-soft-fail');

/**
 * @typedef {{ type: 'val', text: string, kind: 'number' | 'string' | 'other', num?: number,
 *   unit?: string, dyn: boolean, computed?: boolean, fromGroup?: boolean, forceApply?: boolean }} ArithVal
 */

/**
 * @param {number} num
 * @param {string} unit
 * @returns {ArithVal}
 */
function makeNumberVal(num, unit) {
  return {
    type: 'val',
    text: `${formatSassNumber(num)}${unit}`,
    kind: 'number',
    num,
    unit,
    dyn: true,
    computed: true,
  };
}

/**
 * Classify a token's text as an arithmetic operand.
 * @param {string} text
 * @param {boolean} dyn
 * @returns {ArithVal}
 */
function makeArithVal(text, dyn) {
  const trimmed = text.trim();
  const n = dyn ? parseArithNumberOrQuotient(trimmed) : parseArithNumber(trimmed);
  if (n) return { type: 'val', text, kind: 'number', num: n.num, unit: n.unit, dyn };
  if (isSingleQuotedString(trimmed)) return { type: 'val', text, kind: 'string', dyn };
  return { type: 'val', text, kind: 'other', dyn };
}

/**
 * Negate an operand for unary minus (`-$gap`, `-(1px + 2px)`).
 * @param {ArithVal} v
 * @param {string} sign
 * @returns {ArithVal}
 */
function applyUnarySign(v, sign) {
  if (v.kind === 'number') {
    const num = sign === '-' ? -(/** @type {number} */ (v.num)) : /** @type {number} */ (v.num);
    // `-$gap` keeps its textual form (`-8px`) unless the operand is itself signed / computed,
    // where plain concatenation would emit `--8px`
    const signed = /^[+-]/.test(v.text.trim());
    const collapse = Boolean(v.computed) || signed;
    return {
      ...v,
      num,
      text: collapse ? `${formatSassNumber(num)}${v.unit}` : `${sign}${v.text}`,
      dyn: true,
      computed: collapse,
      forceApply: collapse,
    };
  }
  return { type: 'val', text: `${sign}${v.text}`, kind: 'other', dyn: v.dyn };
}

/**
 * Tokenize evaluated value parts into a nested operand / operator / group structure.
 * Every token keeps its exact source text so non-arithmetic input is reproduced byte-for-byte.
 * Returns `null` when parentheses are unbalanced.
 * @param {Array<{ k: string, t: string }>} parts
 * @returns {any[] | null}
 */
function tokenizeArithParts(parts) {
  /** @type {any[]} */
  const prim = [];
  for (const p of parts) {
    if (p.k !== 'lit') {
      prim.push({ type: 'atom', k: p.k, text: p.t });
      continue;
    }
    const s = p.t;
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (/\s/.test(ch)) {
        let j = i + 1;
        while (j < s.length && /\s/.test(s[j])) j++;
        prim.push({ type: 'ws', text: s.slice(i, j) });
        i = j;
        continue;
      }
      if (ch === '(' || ch === ')' || ch === ',' || ch === '*' || ch === '/') {
        prim.push({ type: 'punct', text: ch });
        i++;
        continue;
      }
      let j = i + 1;
      while (j < s.length && !/[\s(),*/]/.test(s[j])) j++;
      prim.push({ type: 'word', text: s.slice(i, j) });
      i = j;
    }
  }

  /** @param {any} a */
  const atomVal = (a) => {
    if (a.k === 'dyn') return makeArithVal(a.text, true);
    if (a.k === 'str') {
      return isSingleQuotedString(a.text.trim())
        ? { type: 'val', text: a.text, kind: 'string', dyn: false }
        : { type: 'val', text: a.text, kind: 'other', dyn: false };
    }
    return { type: 'val', text: a.text, kind: 'other', dyn: false };
  };

  /**
   * Convert a run of directly adjacent words / atoms (no whitespace between them) into tokens.
   * Recognizes tight operators next to `$variables` / function results (`$a+$b`, `$a+1`, `1-$a`,
   * `-$a`); anything else is glued into one opaque value (`#{$a}px`, `foo-#{$b}`).
   * @param {any[]} run
   * @param {boolean} nextIsOpen
   * @param {any[]} flat
   */
  const pushRun = (run, nextIsOpen, flat) => {
    if (run.length === 1) {
      const it = run[0];
      if (it.type === 'atom') {
        flat.push(atomVal(it));
        return;
      }
      const w = it.text;
      if (nextIsOpen && ARITH_IDENT_RE.test(w)) {
        flat.push({ type: 'fn', text: w, name: w });
      } else if (w === '+' || w === '-' || w === '%') {
        flat.push({ type: 'opw', ch: w, text: w });
      } else {
        flat.push(makeArithVal(w, false));
      }
      return;
    }

    /** @type {any[]} */
    const out = [];
    let ok = true;
    let expectOperand = true;
    let k = 0;
    while (k < run.length && ok) {
      const it = run[k];
      const next = run[k + 1];
      if (expectOperand) {
        if (it.type === 'atom') {
          if (it.k !== 'dyn') {
            ok = false;
            break;
          }
          out.push(atomVal(it));
          expectOperand = false;
          k++;
          continue;
        }
        const w = it.text;
        if ((w === '-' || w === '+') && out.length === 0 && next && next.type === 'atom' && next.k === 'dyn') {
          out.push(applyUnarySign(atomVal(next), w));
          expectOperand = false;
          k += 2;
          continue;
        }
        const m = /^(.*[^+-])([+-])$/.exec(w);
        if (m && parseArithNumber(m[1]) && next && next.type === 'atom' && next.k === 'dyn') {
          out.push(makeArithVal(m[1], false));
          out.push({ type: 'opw', ch: m[2], text: m[2] });
          k++;
          continue;
        }
        ok = false;
        break;
      }
      // Expecting an operator directly after an operand
      if (it.type !== 'word' || !/^[+-]/.test(it.text)) {
        ok = false;
        break;
      }
      const sign = it.text[0];
      const rest = it.text.slice(1);
      if (rest === '') {
        out.push({ type: 'opw', ch: sign, text: sign });
        expectOperand = true;
        k++;
        continue;
      }
      if (parseArithNumber(rest) && !/^[+-]/.test(rest)) {
        out.push({ type: 'opw', ch: sign, text: sign });
        out.push(makeArithVal(rest, false));
        expectOperand = false;
        k++;
        continue;
      }
      const m2 = /^(.*[^+-])([+-])$/.exec(rest);
      if (m2 && parseArithNumber(m2[1]) && !/^[+-]/.test(m2[1]) && next && next.type === 'atom' && next.k === 'dyn') {
        out.push({ type: 'opw', ch: sign, text: sign });
        out.push(makeArithVal(m2[1], false));
        out.push({ type: 'opw', ch: m2[2], text: m2[2] });
        expectOperand = true;
        k++;
        continue;
      }
      ok = false;
    }
    if (!ok || expectOperand || nextIsOpen) {
      flat.push({ type: 'val', text: run.map((r) => r.text).join(''), kind: 'other', dyn: false });
      return;
    }
    flat.push(...out);
  };

  /** @type {any[]} */
  const flat = [];
  let i = 0;
  while (i < prim.length) {
    const t = prim[i];
    if (t.type === 'ws') {
      flat.push(t);
      i++;
      continue;
    }
    if (t.type === 'punct') {
      if (t.text === '*' || t.text === '/') flat.push({ type: 'op', ch: t.text, text: t.text });
      else if (t.text === ',') flat.push({ type: 'sep', text: ',' });
      else flat.push({ type: t.text === '(' ? 'open' : 'close', text: t.text });
      i++;
      continue;
    }
    let j = i;
    while (j < prim.length && (prim[j].type === 'word' || prim[j].type === 'atom')) j++;
    pushRun(prim.slice(i, j), j < prim.length && prim[j].text === '(' && prim[j].type === 'punct', flat);
    i = j;
  }

  /** @type {any} */
  const root = { type: 'group', fn: null, items: [] };
  const stack = [root];
  for (const t of flat) {
    const top = stack[stack.length - 1];
    if (t.type === 'open') {
      /** @type {any} */
      const g = { type: 'group', fn: null, attached: false, items: [] };
      const prev = top.items[top.items.length - 1];
      if (prev && prev.type === 'fn') {
        top.items.pop();
        g.fn = prev.name;
      } else if (prev && prev.type === 'val') {
        // `foo#{$x}(...)` / `)(`: glued to a preceding value, so never Sass grouping parens
        g.attached = true;
      }
      top.items.push(g);
      stack.push(g);
    } else if (t.type === 'close') {
      if (stack.length === 1) return null;
      stack.pop();
    } else {
      top.items.push(t);
    }
  }
  if (stack.length !== 1) return null;
  return root.items;
}

/**
 * Reconstruct the exact source text of a token list.
 * @param {any[]} items
 * @returns {string}
 */
function arithRawText(items) {
  let s = '';
  for (const it of items) {
    s += it.type === 'group' ? `${it.fn || ''}(${arithRawText(it.items)})` : it.text;
  }
  return s;
}

/**
 * Apply one binary operator to two operands.
 * @param {ArithVal} a
 * @param {string} op
 * @param {ArithVal} b
 * @param {{ anyDyn: boolean, exprText: string, filename: string, mode: string }} info
 * @returns {ArithVal}
 */
function applyArithOp(a, op, b, info) {
  const describe = `SCSS expression "${info.exprText}"`;
  if (a.kind === 'number' && b.kind === 'number') {
    const an = /** @type {number} */ (a.num);
    const bn = /** @type {number} */ (b.num);
    const au = a.unit || '';
    const bu = b.unit || '';
    if (op === '*') {
      if (au && bu) {
        throw scssEvalError(
          `Cannot multiply two values with units ("${au}" * "${bu}") in ${describe}`,
          info.filename,
        );
      }
      return makeNumberVal(an * bn, au || bu);
    }
    if (op === '/') {
      if (bn === 0) {
        throw scssEvalError(`Division by zero in ${describe}`, info.filename);
      }
      if (!bu) return makeNumberVal(an / bn, au);
      if (!au) {
        throw scssEvalError(
          `Cannot divide a unitless number by a value with unit "${bu}" in ${describe}`,
          info.filename,
        );
      }
      const f = unitConversionFactor(bu, au);
      if (f === null) {
        throw scssEvalError(`Incompatible units "${au}" and "${bu}" in ${describe}`, info.filename);
      }
      return makeNumberVal(an / (bn * f), '');
    }
    // `+`, `-`, `%`
    let unit = au;
    let rhs = bn;
    if (au.toLowerCase() !== bu.toLowerCase()) {
      if (!au) unit = bu;
      else if (bu) {
        const f = unitConversionFactor(bu, au);
        if (f === null) {
          throw scssEvalError(`Incompatible units "${au}" and "${bu}" in ${describe}`, info.filename);
        }
        rhs = bn * f;
      }
    }
    if (op === '+') return makeNumberVal(an + rhs, unit);
    if (op === '-') return makeNumberVal(an - rhs, unit);
    if (rhs === 0) {
      throw scssEvalError(`Modulo by zero in ${describe}`, info.filename);
    }
    return makeNumberVal(an - rhs * Math.floor(an / rhs), unit);
  }

  if (op === '/') throw ARITH_SOFT_FAIL;

  if (op === '+') {
    const aTrim = a.text.trim();
    const bTrim = b.text.trim();
    if (a.kind === 'string' || b.kind === 'string') {
      // `<string> + <value>`: quoted when either side is quoted
      const quote = a.kind === 'string' ? aTrim[0] : bTrim[0];
      const inner = (/** @type {ArithVal} */ v, /** @type {string} */ t) =>
        v.kind === 'string' ? t.slice(1, -1) : t;
      return {
        type: 'val',
        text: `${quote}${inner(a, aTrim)}${inner(b, bTrim)}${quote}`,
        kind: 'string',
        dyn: true,
        computed: true,
      };
    }
    if (!info.anyDyn && info.mode !== 'expr') throw ARITH_SOFT_FAIL;
    for (const t of [aTrim, bTrim]) {
      if (t === '' || t.toLowerCase() === 'null' || t.includes('(')) {
        throw scssEvalError(
          `Cannot apply "+" to non-numeric value "${t}" in ${describe}`,
          info.filename,
          'use "#{...}" interpolation to concatenate, or calc() for runtime math',
        );
      }
    }
    return { type: 'val', text: `${aTrim}${bTrim}`, kind: 'other', dyn: true, computed: true };
  }

  // `-`, `*`, `%` on a non-number
  if (!info.anyDyn) throw ARITH_SOFT_FAIL;
  const bad = a.kind === 'number' ? b : a;
  throw scssEvalError(
    `Cannot apply "${op}" to non-numeric value "${bad.text.trim()}" in ${describe}`,
    info.filename,
    'use calc() for runtime math',
  );
}

/**
 * Evaluate a chain `operand (op operand)*` with `* / %` binding tighter than `+ -`.
 * Returns `null` when the chain is not arithmetic and must stay verbatim.
 * @param {ArithVal[]} operands
 * @param {string[]} ops
 * @param {{ mode: string, divAllowed: boolean, filename: string }} ctx
 * @param {string} exprText
 * @returns {ArithVal | null}
 */
function evalArithChain(operands, ops, ctx, exprText) {
  const anyDyn = operands.some((v) => v.dyn);
  if (ctx.mode === 'params' && !anyDyn) return null;
  const hasSlash = ops.includes('/');
  const hasOther = ops.some((o) => o !== '/');
  if (hasSlash && !(ctx.divAllowed || anyDyn || hasOther)) return null;
  const info = { anyDyn, exprText, filename: ctx.filename, mode: ctx.mode };
  try {
    // Pass 1: `*`, `/`, `%`
    /** @type {ArithVal[]} */
    const terms = [operands[0]];
    /** @type {string[]} */
    const addOps = [];
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      const rhs = operands[i + 1];
      if (op === '*' || op === '/' || op === '%') {
        terms[terms.length - 1] = applyArithOp(terms[terms.length - 1], op, rhs, info);
      } else {
        addOps.push(op);
        terms.push(rhs);
      }
    }
    // Pass 2: `+`, `-`
    let acc = terms[0];
    for (let i = 0; i < addOps.length; i++) {
      acc = applyArithOp(acc, addOps[i], terms[i + 1], info);
    }
    return acc;
  } catch (err) {
    if (err === ARITH_SOFT_FAIL) return null;
    throw err;
  }
}

/**
 * Evaluate arithmetic inside one comma-free run of tokens (`ws` / `op` / `opw` / `val`).
 * @param {any[]} toks
 * @param {{ mode: string, divAllowed: boolean, slashSep: boolean, filename: string }} ctx
 * @returns {{ toks: any[], applied: boolean }}
 */
function reduceArithSegment(toks, ctx) {
  /** @type {number[]} */
  const idx = [];
  for (let i = 0; i < toks.length; i++) {
    if (toks[i].type !== 'ws') idx.push(i);
  }
  const wsBefore = (/** @type {number} */ n) => idx[n] > 0 && toks[idx[n] - 1].type === 'ws';
  const wsAfter = (/** @type {number} */ n) =>
    idx[n] < toks.length - 1 && toks[idx[n] + 1].type === 'ws';

  /** @param {number} n @returns {{ val: ArithVal, next: number } | null} */
  const readOperand = (n) => {
    if (n >= idx.length) return null;
    const t = toks[idx[n]];
    if (t.type === 'val') return { val: t, next: n + 1 };
    if (
      t.type === 'opw' &&
      (t.ch === '-' || t.ch === '+') &&
      !wsAfter(n) &&
      n + 1 < idx.length &&
      toks[idx[n + 1]].type === 'val' &&
      toks[idx[n + 1]].fromGroup
    ) {
      return { val: applyUnarySign(toks[idx[n + 1]], t.ch), next: n + 2 };
    }
    return null;
  };
  /** @param {number} n */
  const binaryOpAt = (n) => {
    if (n >= idx.length) return null;
    const t = toks[idx[n]];
    if (t.type === 'op') return t.ch;
    if (t.type !== 'opw') return null;
    if (t.ch === '%') return wsBefore(n) && wsAfter(n) ? '%' : null;
    return wsBefore(n) === wsAfter(n) ? t.ch : null;
  };

  /** @type {Array<{ from: number, to: number, tok: any }>} */
  const replacements = [];
  let n = 0;
  while (n < idx.length) {
    const first = readOperand(n);
    if (!first) {
      n++;
      continue;
    }
    /** @type {Array<{ val: ArithVal, startN: number, endN: number }>} */
    const operands = [{ val: first.val, startN: n, endN: first.next - 1 }];
    /** @type {string[]} */
    const ops = [];
    let cur = first.next;
    while (true) {
      const op = binaryOpAt(cur);
      if (!op) break;
      const rhs = readOperand(cur + 1);
      if (!rhs) break;
      ops.push(op);
      operands.push({ val: rhs.val, startN: cur + 1, endN: rhs.next - 1 });
      cur = rhs.next;
    }
    n = cur;
    if (ops.length === 0) {
      // Lone unary operand over a group (`-($a - 10px)`): fold the sign into the computed number
      if (first.next - 1 > operands[0].startN && /** @type {any} */ (first.val).forceApply) {
        replacements.push({ from: idx[operands[0].startN], to: idx[first.next - 1], tok: first.val });
      }
      continue;
    }

    // Split at `/` where the slash is a CSS separator (`grid-area: $a / $b`, `rgb(0 0 0 / $a)`)
    /** @type {Array<{ operands: typeof operands, ops: string[] }>} */
    const chains = [];
    if (ctx.slashSep && ops.includes('/')) {
      let curOperands = [operands[0]];
      /** @type {string[]} */
      let curOps = [];
      for (let i = 0; i < ops.length; i++) {
        if (ops[i] === '/') {
          chains.push({ operands: curOperands, ops: curOps });
          curOperands = [operands[i + 1]];
          curOps = [];
        } else {
          curOps.push(ops[i]);
          curOperands.push(operands[i + 1]);
        }
      }
      chains.push({ operands: curOperands, ops: curOps });
    } else {
      chains.push({ operands, ops });
    }

    for (const chain of chains) {
      if (chain.ops.length === 0) continue;
      const from = idx[chain.operands[0].startN];
      const to = idx[chain.operands[chain.operands.length - 1].endN];
      const exprText = arithRawText(toks.slice(from, to + 1)).trim();
      const res = evalArithChain(
        chain.operands.map((o) => o.val),
        chain.ops,
        ctx,
        exprText,
      );
      if (res) replacements.push({ from, to, tok: res });
    }
  }

  if (replacements.length === 0) {
    // `-$a` with a negative `$a` was folded while tokenizing
    return { toks, applied: toks.some((t) => t.type === 'val' && t.forceApply) };
  }
  /** @type {any[]} */
  const out = [];
  let pos = 0;
  for (const r of replacements) {
    for (let i = pos; i < r.from; i++) out.push(toks[i]);
    out.push(r.tok);
    pos = r.to + 1;
  }
  for (let i = pos; i < toks.length; i++) out.push(toks[i]);
  return { toks: out, applied: true };
}

/**
 * Evaluate arithmetic at one parenthesis nesting level.
 * @param {any[]} items
 * @param {{ mode: string, divAllowed: boolean, slashSep: boolean, filename: string }} ctx
 * @returns {{ text: string, applied: boolean, single: ArithVal | null }}
 */
function evalArithLevel(items, ctx) {
  let applied = false;
  /** @type {any[]} */
  const lvl = [];
  for (const it of items) {
    if (it.type !== 'group') {
      lvl.push(it);
      continue;
    }
    if (it.fn) {
      const lname = it.fn.toLowerCase();
      if (ARITH_VERBATIM_FUNCTIONS.has(lname)) {
        lvl.push({ type: 'val', text: `${it.fn}(${arithRawText(it.items)})`, kind: 'other', dyn: false });
        continue;
      }
      const inner = evalArithLevel(it.items, {
        ...ctx,
        divAllowed: false,
        slashSep: ARITH_SLASH_SEPARATOR_FUNCTIONS.has(lname),
      });
      if (inner.applied) applied = true;
      lvl.push({ type: 'val', text: `${it.fn}(${inner.text})`, kind: 'other', dyn: false });
      continue;
    }
    // Plain parentheses: grouping `(a + b)`, or a Sass list / map literal `(a, b)` / `(k: v)`
    const pure =
      !it.attached &&
      it.items.some((t) => t.type !== 'ws') &&
      !it.items.some(
        (t) =>
          t.type === 'sep' ||
          (t.type === 'val' && !t.dyn && t.kind === 'other' && t.text.includes(':')),
      );
    const inner = evalArithLevel(it.items, { ...ctx, divAllowed: pure, slashSep: false });
    if (inner.applied) applied = true;
    if (pure && inner.single) {
      lvl.push({
        ...inner.single,
        text: inner.applied ? inner.single.text : `(${inner.text})`,
        dyn: true,
        computed: inner.applied && Boolean(inner.single.computed),
        fromGroup: true,
      });
      continue;
    }
    lvl.push({ type: 'val', text: `(${inner.text})`, kind: 'other', dyn: false });
  }

  /** @type {any[]} */
  const result = [];
  let segStart = 0;
  for (let i = 0; i <= lvl.length; i++) {
    if (i === lvl.length || lvl[i].type === 'sep') {
      const seg = reduceArithSegment(lvl.slice(segStart, i), ctx);
      if (seg.applied) applied = true;
      for (const t of seg.toks) result.push(t);
      if (i < lvl.length) result.push(lvl[i]);
      segStart = i + 1;
    }
  }

  let text = '';
  /** @type {any[]} */
  const solid = [];
  for (const t of result) {
    text += t.text;
    if (t.type !== 'ws') solid.push(t);
  }
  const single = solid.length === 1 && solid[0].type === 'val' ? solid[0] : null;
  return { text, applied, single };
}

/**
 * Evaluate SassScript arithmetic over the substituted parts of a value. When nothing arithmetic
 * is found the original text is returned untouched (byte-identical to plain substitution).
 * @param {Array<{ k: string, t: string }>} parts
 * @param {{ mode: string, slashSep: boolean }} arith
 * @param {string} filename
 * @returns {string}
 */
function applyArithmetic(parts, arith, filename) {
  let text = '';
  let candidate = false;
  for (const p of parts) {
    text += p.t;
    if (!candidate && p.k === 'lit' && ARITH_CANDIDATE_RE.test(p.t)) candidate = true;
  }
  if (!candidate || arith.mode === 'none') return text;
  const items = tokenizeArithParts(parts);
  if (!items) return text;
  const res = evalArithLevel(items, {
    mode: arith.mode,
    divAllowed: arith.mode === 'expr',
    slashSep: Boolean(arith.slashSep),
    filename,
  });
  return res.applied ? res.text : text;
}

/**
 * Evaluate one call-argument / assignment expression (boolean expression or plain value).
 * @param {string} expr
 * @param {any} scope
 * @param {string} filename
 * @param {any} ctx
 * @param {number} depth
 */
function evalArgExpr(expr, scope, filename, ctx, depth) {
  return (
    hasBooleanOp(expr)
      ? evalSassExpr(expr, scope, filename, ctx, depth)
      : evalValue(expr, scope, filename, ctx, depth)
  ).trim();
}

/**
 * Split an evaluated Sass list (`a, b`, `(a, b)`, `a b c`) into its items.
 * @param {string} raw
 * @returns {string[]}
 */
function splitSassList(raw) {
  const unwrapped = stripOuterParens(String(raw).trim());
  if (!unwrapped) return [];
  const commaParts = splitTopLevel(unwrapped, ',');
  if (commaParts.length > 1) return commaParts.map((s) => s.trim()).filter(Boolean);
  if (indexOfTopLevel(unwrapped, ':') !== -1) return [unwrapped];
  return splitTopLevelWhitespace(unwrapped);
}

/**
 * Evaluate parsed call arguments into positional + keyword values, expanding a trailing
 * `$list...` rest-spread into individual positional arguments.
 * @param {Array<{ name: string | null, expr: string }>} args
 * @param {any} scope
 * @param {string} filename
 * @param {any} ctx
 * @param {number} depth
 * @returns {{ positional: string[], named: Map<string, string> }}
 */
function evalCallArgList(args, scope, filename, ctx, depth) {
  /** @type {string[]} */
  const positional = [];
  /** @type {Map<string, string>} */
  const named = new Map();
  for (const arg of args) {
    if (!arg.name && arg.expr.endsWith('...')) {
      const spread = evalArgExpr(arg.expr.slice(0, -3).trim(), scope, filename, ctx, depth);
      const asMap = tryParseSassMap(spread);
      if (asMap.ok && asMap.entries.length > 0) {
        throw scssEvalError(
          `Unsupported SCSS feature: spreading a map into keyword arguments ("${arg.expr}")`,
          filename,
          'pass the keyword arguments explicitly instead',
        );
      }
      for (const item of splitSassList(spread)) positional.push(item);
      continue;
    }
    const evaluated = evalArgExpr(arg.expr, scope, filename, ctx, depth);
    if (arg.name) named.set(arg.name, evaluated);
    else positional.push(evaluated);
  }
  return { positional, named };
}

/**
 * Evaluate and bind the arguments of a global built-in function by parameter name.
 * @param {string} fnName
 * @param {string[]} paramNames
 * @param {string} argsRaw
 * @param {any} scope
 * @param {string} filename
 * @param {any} ctx
 * @param {number} depth
 * @returns {string[]}
 */
function bindBuiltinArgs(fnName, paramNames, argsRaw, scope, filename, ctx, depth) {
  const { positional, named } = evalCallArgList(parseCallArgs(argsRaw), scope, filename, ctx, depth);
  if (positional.length > paramNames.length) {
    throw scssEvalError(
      `Too many arguments for ${fnName}(): expected at most ${paramNames.length}, got ${positional.length}`,
      filename,
    );
  }
  for (const key of named.keys()) {
    if (!paramNames.includes(key)) {
      throw scssEvalError(`No argument named "$${key}" for ${fnName}()`, filename);
    }
  }
  return paramNames.map((p, i) => {
    const v = i < positional.length ? positional[i] : named.get(p);
    if (v === undefined) {
      throw scssEvalError(`${fnName}(): missing required argument "$${p}"`, filename);
    }
    return v;
  });
}

/**
 * @param {string} fnName
 * @param {string} raw
 * @param {string} filename
 */
function requireBuiltinNumber(fnName, raw, filename) {
  const n = parseArithNumberOrQuotient(raw);
  if (!n) {
    throw scssEvalError(`${fnName}(): expected a number, got "${raw}"`, filename);
  }
  return n;
}

/**
 * Sass global built-in functions implemented by this compiler. Each returns the resulting value
 * text, or `null` to leave the call in the output as a plain CSS function (`round()`, `abs()`,
 * CSS `if()`).
 * @type {Map<string, (argsRaw: string, scope: any, filename: string, ctx: any, depth: number) => string | null>}
 */
const GLOBAL_SASS_BUILTINS = new Map();

GLOBAL_SASS_BUILTINS.set('if', (argsRaw, scope, filename, ctx, depth) => {
  const args = parseCallArgs(argsRaw);
  // CSS `if(style(--x: 1): a; else: b)` uses `;` / `:` clauses, never three comma arguments
  if (args.length !== 3 || indexOfTopLevel(argsRaw, ';') !== -1) return null;
  const names = ['condition', 'if-true', 'if-false'];
  /** @type {Array<string | undefined>} */
  const exprs = [undefined, undefined, undefined];
  let pos = 0;
  for (const arg of args) {
    if (arg.name) {
      const at = names.indexOf(arg.name);
      if (at === -1) return null;
      exprs[at] = arg.expr;
    } else {
      exprs[pos++] = arg.expr;
    }
  }
  if (exprs.some((e) => e === undefined)) return null;
  const cond = evalBoolExpr(/** @type {string} */ (exprs[0]), scope, filename, ctx, depth);
  return evalArgExpr(/** @type {string} */ (cond ? exprs[1] : exprs[2]), scope, filename, ctx, depth);
});

GLOBAL_SASS_BUILTINS.set('nth', (argsRaw, scope, filename, ctx, depth) => {
  const [list, nRaw] = bindBuiltinArgs('nth', ['list', 'n'], argsRaw, scope, filename, ctx, depth);
  const items = splitSassList(list);
  const n = requireBuiltinNumber('nth', nRaw, filename);
  if (!Number.isInteger(n.num) || n.num === 0 || Math.abs(n.num) > items.length) {
    throw scssEvalError(
      `nth(): invalid index ${nRaw} for a list with ${items.length} element(s)`,
      filename,
    );
  }
  return items[n.num > 0 ? n.num - 1 : items.length + n.num];
});

GLOBAL_SASS_BUILTINS.set('length', (argsRaw, scope, filename, ctx, depth) => {
  const [list] = bindBuiltinArgs('length', ['list'], argsRaw, scope, filename, ctx, depth);
  const asMap = tryParseSassMap(list);
  if (asMap.ok) return String(asMap.entries.length);
  return String(splitSassList(list).length);
});

GLOBAL_SASS_BUILTINS.set('percentage', (argsRaw, scope, filename, ctx, depth) => {
  const [raw] = bindBuiltinArgs('percentage', ['number'], argsRaw, scope, filename, ctx, depth);
  const n = requireBuiltinNumber('percentage', raw, filename);
  if (n.unit) {
    throw scssEvalError(`percentage(): expected a unitless number, got "${raw}"`, filename);
  }
  return `${formatSassNumber(n.num * 100)}%`;
});

for (const [name, fn, cssToo] of /** @type {Array<[string, (n: number) => number, boolean]>} */ ([
  ['round', (n) => Math.sign(n) * Math.round(Math.abs(n)), true],
  ['abs', (n) => Math.abs(n), true],
  ['ceil', (n) => Math.ceil(n), false],
  ['floor', (n) => Math.floor(n), false],
])) {
  GLOBAL_SASS_BUILTINS.set(name, (argsRaw, scope, filename, ctx, depth) => {
    // `round()` / `abs()` are also CSS math functions: only fold a single plain number
    if (cssToo && parseCallArgs(argsRaw).length !== 1) return null;
    const [raw] = bindBuiltinArgs(name, ['number'], argsRaw, scope, filename, ctx, depth);
    const n = parseArithNumberOrQuotient(raw);
    if (!n) {
      if (cssToo) return null;
      throw scssEvalError(`${name}(): expected a number, got "${raw}"`, filename);
    }
    return `${formatSassNumber(fn(n.num))}${n.unit}`;
  });
}

GLOBAL_SASS_BUILTINS.set('unit', (argsRaw, scope, filename, ctx, depth) => {
  const [raw] = bindBuiltinArgs('unit', ['number'], argsRaw, scope, filename, ctx, depth);
  return `"${requireBuiltinNumber('unit', raw, filename).unit}"`;
});

GLOBAL_SASS_BUILTINS.set('unitless', (argsRaw, scope, filename, ctx, depth) => {
  const [raw] = bindBuiltinArgs('unitless', ['number'], argsRaw, scope, filename, ctx, depth);
  return requireBuiltinNumber('unitless', raw, filename).unit ? 'false' : 'true';
});

GLOBAL_SASS_BUILTINS.set('quote', (argsRaw, scope, filename, ctx, depth) => {
  const [raw] = bindBuiltinArgs('quote', ['string'], argsRaw, scope, filename, ctx, depth);
  if (isSingleQuotedString(raw)) return raw;
  return `"${raw.replace(/["\\]/g, '\\$&')}"`;
});

GLOBAL_SASS_BUILTINS.set('unquote', (argsRaw, scope, filename, ctx, depth) => {
  const [raw] = bindBuiltinArgs('unquote', ['string'], argsRaw, scope, filename, ctx, depth);
  return unquote(raw);
});

GLOBAL_SASS_BUILTINS.set('str-length', (argsRaw, scope, filename, ctx, depth) => {
  const [raw] = bindBuiltinArgs('str-length', ['string'], argsRaw, scope, filename, ctx, depth);
  return String(Array.from(unquote(raw)).length);
});

for (const [name, fn] of /** @type {Array<[string, (s: string) => string]>} */ ([
  ['to-upper-case', (s) => s.toUpperCase()],
  ['to-lower-case', (s) => s.toLowerCase()],
])) {
  GLOBAL_SASS_BUILTINS.set(name, (argsRaw, scope, filename, ctx, depth) => {
    const [raw] = bindBuiltinArgs(name, ['string'], argsRaw, scope, filename, ctx, depth);
    if (isSingleQuotedString(raw)) return `${raw[0]}${fn(raw.slice(1, -1))}${raw[0]}`;
    return fn(raw);
  });
}

/**
 * Resolve an unqualified call `name(...)` that is not a user-defined `@function` against the
 * Sass global built-ins. Returns the evaluated value and the index after `)`, or `null` when the
 * call is a plain CSS function that must pass through. Throws for Sass-only built-ins that this
 * compiler does not implement.
 * @param {string} fnName
 * @param {string} raw
 * @param {number} openParenIdx
 * @param {number} len
 * @param {any} scope
 * @param {string} filename
 * @param {any} ctx
 * @param {number} depth
 * @returns {{ value: string, next: number } | null}
 */
function callGlobalSassBuiltin(fnName, raw, openParenIdx, len, scope, filename, ctx, depth) {
  const name = canonName(fnName);
  const impl = GLOBAL_SASS_BUILTINS.get(name);
  const legacyMapFn = LEGACY_MAP_FUNCTIONS.get(name);
  const unsupported = UNSUPPORTED_SASS_FUNCTIONS.has(name);
  if (!impl && !legacyMapFn && !unsupported && name !== 'saturate') return null;
  if (!ctx) return null;

  const closeParenIdx = findMatchingParen(raw, openParenIdx, len, filename);
  const argsRaw = raw.slice(openParenIdx + 1, closeParenIdx);

  if (unsupported || (name === 'saturate' && splitTopLevel(argsRaw, ',').length > 1)) {
    throw scssEvalError(
      `Unsupported Sass built-in function "${fnName}()"`,
      filename,
      'not implemented by the Nulweld SCSS compiler; use CSS color-mix() / calc() / custom properties or a precomputed value instead',
    );
  }
  if (name === 'saturate') return null;

  if (legacyMapFn) {
    const mapModule = BUILTIN_SASS_MODULES.get('sass:map');
    const fnDef = mapModule ? mapModule.functions.get(legacyMapFn) : null;
    if (!fnDef) return null;
    return {
      value: ctx.invokeFunction(fnDef, parseCallArgs(argsRaw), scope, filename, depth + 1),
      next: closeParenIdx + 1,
    };
  }

  const value = /** @type {NonNullable<typeof impl>} */ (impl)(argsRaw, scope, filename, ctx, depth + 1);
  if (value === null) return null;
  return { value, next: closeParenIdx + 1 };
}

/**
 * Determine Sass truthiness of an evaluated value string.
 * Only unquoted `false`, `null`, or empty evaluation are falsy; quoted `"false"`, `0`, `""`, and `()` are truthy.
 * @param {string} rawEvaluated
 */
function isSassTruthy(rawEvaluated) {
  const scalar = classifySassScalar(rawEvaluated);
  if (scalar.kind === 'bool') return scalar.value;
  if (scalar.kind === 'null') return false;
  if (scalar.kind === 'unquoted' && scalar.value === '') return false;
  return true;
}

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
  const inner = stripGroupingParens(expr);
  if (splitKeywordOp(inner, 'or').length > 1) return true;
  if (splitKeywordOp(inner, 'and').length > 1) return true;
  if (findLastTopLevelOp(inner, ['==', '!=']) !== null) return true;
  if (findLastTopLevelOp(inner, ['<=', '>=', '<', '>']) !== null) return true;
  if (/^not(?:\s+|\()/i.test(inner)) return true;
  return false;
}

/**
 * Returns true if `s` contains a top-level (unquoted, outside parens) `#{...}` interpolation.
 * Per Dart Sass spec, interpolation always produces an unquoted string, which is always truthy
 * and compares as a string (never as boolean `false` or `null`).
 * @param {string} s
 */
function hasTopLevelInterpolation(s) {
  let i = 0;
  let paren = 0;
  while (i < s.length) {
    const ch = s[i];
    if (isUrlStart(s, i)) {
      i = scanUrlEnd(s, i, s.length);
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = scanQuotedStringEnd(s, i, s.length);
      continue;
    }
    if (ch === '(') {
      paren++;
      i++;
      continue;
    }
    if (ch === ')') {
      if (paren > 0) paren--;
      i++;
      continue;
    }
    if (paren === 0 && ch === '#' && s[i + 1] === '{') return true;
    i++;
  }
  return false;
}

/**
 * Evaluate a Sass expression with Dart Sass precedence and short-circuit value-returning semantics:
 * `or` < `and` < (`==`, `!=`) < (`<=`, `>=`, `<`, `>`) < unary `not` < leaf value.
 * Preserves parenthesized Sass literals (`()`, maps, comma lists) while stripping grouping parens.
 * @param {string} expr
 * @param {any} scope
 * @param {string} filename
 * @param {any} [ctx]
 * @param {number} [depth]
 * @returns {{ value: string, fromInterp: boolean }}
 */
function evalSassExprDetailed(expr, scope, filename, ctx = null, depth = 0) {
  if (ctx && depth > ctx.maxDepth) {
    throw new Error(`SCSS maximum recursion depth (${ctx.maxDepth}) exceeded in "${filename}"`);
  }

  const s = stripGroupingParens(expr);

  // 1. Lowest precedence: `or` (lazy short-circuit, returning first truthy value or last value)
  const orParts = splitKeywordOp(s, 'or');
  if (orParts.length > 1) {
    let last = { value: 'false', fromInterp: false };
    for (const part of orParts) {
      last = evalSassExprDetailed(part, scope, filename, ctx, depth + 1);
      if (last.fromInterp || isSassTruthy(last.value)) return last;
    }
    return last;
  }

  // 2. Next: `and` (lazy short-circuit, returning first falsy value or last value)
  const andParts = splitKeywordOp(s, 'and');
  if (andParts.length > 1) {
    let last = { value: 'true', fromInterp: false };
    for (const part of andParts) {
      last = evalSassExprDetailed(part, scope, filename, ctx, depth + 1);
      if (!last.fromInterp && !isSassTruthy(last.value)) return last;
    }
    return last;
  }

  // 3. Equality comparisons (`==`, `!=`) — lower precedence than relational and unary `not`
  const eqOp = findLastTopLevelOp(s, ['==', '!=']);
  if (eqOp) {
    const lhsRes = evalSassExprDetailed(s.slice(0, eqOp.index), scope, filename, ctx, depth + 1);
    const rhsRes = evalSassExprDetailed(s.slice(eqOp.index + eqOp.op.length), scope, filename, ctx, depth + 1);
    const lhsScalar = lhsRes.fromInterp
      ? { kind: 'string', value: lhsRes.value }
      : classifySassScalar(lhsRes.value);
    const rhsScalar = rhsRes.fromInterp
      ? { kind: 'string', value: rhsRes.value }
      : classifySassScalar(rhsRes.value);
    const eq = sassValuesEqual(
      lhsScalar,
      rhsScalar,
      0,
      ctx ? ctx.maxDepth : 64,
    );
    return { value: (eqOp.op === '==' ? eq : !eq) ? 'true' : 'false', fromInterp: false };
  }

  // 4. Relational comparisons (`<=`, `>=`, `<`, `>`) — lower precedence than unary `not`
  const relOp = findLastTopLevelOp(s, ['<=', '>=', '<', '>']);
  if (relOp) {
    const lhsRes = evalSassExprDetailed(s.slice(0, relOp.index), scope, filename, ctx, depth + 1);
    const rhsRes = evalSassExprDetailed(s.slice(relOp.index + relOp.op.length), scope, filename, ctx, depth + 1);
    const lhs = lhsRes.fromInterp
      ? { kind: 'string', value: lhsRes.value }
      : classifySassScalar(lhsRes.value);
    const rhs = rhsRes.fromInterp
      ? { kind: 'string', value: rhsRes.value }
      : classifySassScalar(rhsRes.value);
    if (lhs.kind !== 'number' || rhs.kind !== 'number') {
      throw new Error(
        `Cannot apply numeric comparison "${relOp.op}" to non-numeric operands in "${filename}"`,
      );
    }
    const norm = normalizeComparableNumbers(lhs, rhs);
    if (!norm.ok) {
      throw new Error(
        `Incompatible units "${lhs.unit}" and "${rhs.unit}" in SCSS comparison "${relOp.op}" in "${filename}"`,
      );
    }
    let res = false;
    if (relOp.op === '<=') res = norm.a <= norm.b;
    else if (relOp.op === '>=') res = norm.a >= norm.b;
    else if (relOp.op === '<') res = norm.a < norm.b;
    else if (relOp.op === '>') res = norm.a > norm.b;
    return { value: res ? 'true' : 'false', fromInterp: false };
  }

  // 5. Unary `not ` or `not(...)` — binds tighter than comparisons per Dart Sass
  if (/^not(?:\s+|\()/i.test(s)) {
    const operand = evalSassExprDetailed(s.slice(3).trim(), scope, filename, ctx, depth + 1);
    const truthy = operand.fromInterp || isSassTruthy(operand.value);
    return { value: truthy ? 'false' : 'true', fromInterp: false };
  }

  // 6. Leaf expression
  return {
    value: evalValue(s, scope, filename, ctx, depth, ARITH_EXPR).trim(),
    fromInterp: hasTopLevelInterpolation(s),
  };
}

/**
 * @param {string} expr
 * @param {any} scope
 * @param {string} filename
 * @param {any} [ctx]
 * @param {number} [depth]
 * @returns {string}
 */
function evalSassExpr(expr, scope, filename, ctx = null, depth = 0) {
  return evalSassExprDetailed(expr, scope, filename, ctx, depth).value;
}

/**
 * @param {string} expr
 * @param {any} scope
 * @param {string} filename
 * @param {any} [ctx]
 * @param {number} [depth]
 */
function evalBoolExpr(expr, scope, filename, ctx = null, depth = 0) {
  const res = evalSassExprDetailed(expr, scope, filename, ctx, depth);
  return res.fromInterp || isSassTruthy(res.value);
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
    if (interp === 0 && isUrlStart(s, i)) {
      i = scanUrlEnd(s, i, s.length);
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = scanQuotedStringEnd(s, i, s.length);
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
 * Find the rightmost (left-associative) top-level operator from `ops` (ordered longest-first)
 * outside quotes, parens, and `#{...}` interpolations.
 * @param {string} s
 * @param {string[]} ops
 * @returns {{ op: string, index: number } | null}
 */
function findLastTopLevelOp(s, ops) {
  let paren = 0;
  let interp = 0;
  let i = 0;
  /** @type {{ op: string, index: number } | null} */
  let last = null;

  while (i < s.length) {
    const ch = s[i];
    if (interp === 0 && isUrlStart(s, i)) {
      i = scanUrlEnd(s, i, s.length);
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = scanQuotedStringEnd(s, i, s.length);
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
    if (ch === '(') {
      paren++;
      i++;
      continue;
    }
    if (ch === ')' && paren > 0) {
      paren--;
      i++;
      continue;
    }
    if (paren === 0 && interp === 0) {
      let matched = null;
      let skipTwo = false;
      for (const op of ops) {
        if (s.startsWith(op, i)) {
          // Avoid matching `<` inside `<=` or `>` inside `>=`
          if ((op === '<' || op === '>') && s[i + 1] === '=') {
            skipTwo = true;
            break;
          }
          matched = op;
          break;
        }
      }
      if (skipTwo) {
        i += 2;
        continue;
      }
      if (matched) {
        last = { op: matched, index: i };
        i += matched.length;
        continue;
      }
    }
    i++;
  }
  return last;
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
    if (ch === '\\' && i + 1 < child.length) {
      out += ch + child[i + 1];
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const endStr = scanQuotedStringEnd(child, i, child.length);
      out += child.slice(i, endStr);
      i = endStr;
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
 * Parse a single comma-free CSS `@media` query branch into `{ modifier, type, features, hasTopLevelOr }`.
 * Distinguishes Media Queries Level 3 `not <type>` / `only <type>` from Level 4 `not (<feature>)`.
 * @param {string} raw
 */
function parseMediaQueryBranch(raw) {
  const trimmed = raw.trim();
  const hasTopLevelOr = splitKeywordOp(trimmed, 'or').length > 1;
  if (hasTopLevelOr) {
    return { modifier: '', type: '', features: [trimmed], unmergeable: true };
  }
  const andParts = splitKeywordOp(trimmed, 'and').filter(Boolean);
  if (andParts.length === 0) {
    return { modifier: '', type: '', features: [], unmergeable: true };
  }
  const first = andParts[0];
  let modifier = '';
  let type = '';
  /** @type {string[]} */
  let features = [];

  // `not <media-type>` or `only <media-type>` (NOT `not (...)`, which is a Level 4 feature negation)
  const modTypeMatch = /^(not|only)\s+([a-zA-Z_-][a-zA-Z0-9_-]*)$/i.exec(first);
  if (modTypeMatch) {
    modifier = modTypeMatch[1].toLowerCase();
    type = modTypeMatch[2].toLowerCase();
    features = andParts.slice(1);
  } else if (/^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(first) && first.toLowerCase() !== 'not' && first.toLowerCase() !== 'only') {
    type = first.toLowerCase();
    features = andParts.slice(1);
  } else {
    features = andParts;
  }

  if (features.some((f) => /^not(?:\s|\()/i.test(f))) {
    return { modifier: '', type: '', features: [trimmed], unmergeable: true };
  }

  return { modifier, type, features, unmergeable: false };
}

/**
 * Intersect two single CSS `@media` query branches per CSS Media Queries & Dart Sass semantics:
 * - Preserves valid CSS ordering (media type always precedes `and (features)`).
 * - Simplifies `screen` ∩ `screen` -> `screen`, `screen` ∩ `all` -> `screen`, `screen` ∩ `only screen` -> `only screen`.
 * - Drops disjoint media types (`screen` ∩ `print` -> `empty`, `not screen` ∩ `screen` -> `empty`).
 * - Resolves `not print` ∩ `screen and (min-width: 600px)` -> `screen and (min-width: 600px)`.
 * - Marks semantically unmergeable negated queries (`not print` ∩ `(min-width: 600px)`) as `unmergeable`
 *   so they stay cleanly nested (`@media not print { @media (min-width: 600px) { ... } }`) instead of
 *   producing semantically inverted `@media not print and (min-width: 600px)`.
 * @param {string} outerRaw
 * @param {string} innerRaw
 * @returns {{ kind: 'merged', query: string } | { kind: 'empty' } | { kind: 'unmergeable' }}
 */
function intersectMediaQueryBranches(outerRaw, innerRaw) {
  const a = parseMediaQueryBranch(outerRaw);
  const b = parseMediaQueryBranch(innerRaw);
  if (a.unmergeable || b.unmergeable) return { kind: 'unmergeable' };

  const aNot = a.modifier === 'not';
  const bNot = b.modifier === 'not';

  if (aNot && bNot) {
    if (a.type === b.type && a.features.length === 0 && b.features.length === 0) {
      return { kind: 'merged', query: `not ${a.type}` };
    }
    return { kind: 'unmergeable' };
  }

  if (aNot || bNot) {
    const neg = aNot ? a : b;
    const pos = aNot ? b : a;
    if (neg.features.length > 0) return { kind: 'unmergeable' };
    if (neg.type === 'all') return { kind: 'empty' };
    if (pos.type && pos.type !== 'all') {
      if (neg.type === pos.type) return { kind: 'empty' };
      const head = [pos.modifier, pos.type].filter(Boolean).join(' ');
      const parts = [head, ...pos.features].filter(Boolean);
      return { kind: 'merged', query: parts.join(' and ') };
    }
    return { kind: 'unmergeable' };
  }

  const aConcrete = Boolean(a.type) && a.type !== 'all';
  const bConcrete = Boolean(b.type) && b.type !== 'all';
  let outType = '';
  let outMod = '';

  if (aConcrete && bConcrete) {
    if (a.type !== b.type) return { kind: 'empty' };
    outType = a.type;
    outMod = a.modifier === 'only' || b.modifier === 'only' ? 'only' : '';
  } else if (aConcrete) {
    outType = a.type;
    outMod = a.modifier === 'only' || b.modifier === 'only' ? 'only' : '';
  } else if (bConcrete) {
    outType = b.type;
    outMod = a.modifier === 'only' || b.modifier === 'only' ? 'only' : '';
  } else {
    outType = a.type === 'all' || b.type === 'all' ? 'all' : '';
    outMod = outType && (a.modifier === 'only' || b.modifier === 'only') ? 'only' : '';
  }

  const head = [outMod, outType].filter(Boolean).join(' ');
  const parts = [head, ...a.features, ...b.features].filter(Boolean);
  return { kind: 'merged', query: parts.join(' and ') };
}

/**
 * Combine an enclosing `atStack` with a new bubbling at-rule (`@media`, `@supports`,
 * `@container`, `@layer`, `@starting-style`, `@scope`). Merges nested `@media`
 * comma-separated query lists via proper CSS Media Query intersection.
 * @param {Array<{ name: string, params: string, unreachable?: boolean }>} atStack
 * @param {string} name
 * @param {string} params
 */
function pushAtRule(atStack, name, params) {
  if (name === 'media' && atStack.length > 0) {
    const last = atStack[atStack.length - 1];
    if (last.unreachable) {
      return [...atStack];
    }
    if (last.name === 'media') {
      const rawOuter = splitTopLevel(last.params, ',').map((p) => p.trim()).filter(Boolean);
      const rawInner = splitTopLevel(params, ',').map((p) => p.trim()).filter(Boolean);
      const outerParts = rawOuter.length > 0 ? rawOuter : ['all'];
      const innerParts = rawInner.length > 0 ? rawInner : ['all'];
      /** @type {string[]} */
      const combined = [];
      for (const o of outerParts) {
        for (const inn of innerParts) {
          const res = intersectMediaQueryBranches(o, inn);
          if (res.kind === 'unmergeable') {
            return [...atStack, { name, params }];
          }
          if (res.kind === 'merged' && res.query) {
            combined.push(res.query);
          }
        }
      }
      if (combined.length === 0) {
        return [...atStack.slice(0, -1), { name: 'media', params: '', unreachable: true }];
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
  /** Comment-stripped source per parsed file, used to locate eval-time errors (`file:line:col`). */
  /** @type {Map<string, string>} */
  const fileSources = new Map();
  const MAX_WHILE_ITERATIONS = 1000;

  /**
   * Attach the failing statement's `file:line:col` to an eval-time compile error raised via
   * `scssEvalError` (innermost statement wins).
   * @param {any} err
   * @param {any} node
   * @param {string} file
   */
  function locateEvalError(err, node, file) {
    if (err && err.scssPending && node && typeof node.pos === 'number') {
      const src = fileSources.get(file);
      if (src !== undefined) {
        const { line, col } = getLineCol(src, node.pos);
        const { msg, hint } = err.scssPending;
        err.message = `${msg} in ${file}:${line}:${col}${hint ? ` (${hint})` : ''}`;
        attachErrorLocation(err, file, line, col);
        delete err.scssPending;
      }
    }
    return err;
  }

  /**
   * Handle `@debug` / `@warn`: print to stderr, never emit CSS.
   * @param {any} node
   * @param {any} scope
   * @param {string} curFile
   * @param {number} depth
   */
  function emitScssLog(node, scope, curFile, depth) {
    const msg = node.expr ? unquote(evalArgExpr(node.expr, scope, curFile, evalCtx, depth)) : '';
    console.warn(`[scss] @${node.level}: ${msg} (${curFile}:${node.line}:${node.col})`);
  }

  /**
   * Run a `@while` loop, invoking `runBody(iterScope)` per iteration until the condition is falsy
   * or `runBody` returns a non-`undefined` value (early `@return`).
   * @param {any} node
   * @param {any} scope
   * @param {string} curFile
   * @param {number} depth
   * @param {(iterScope: any) => any} runBody
   */
  function iterateWhileNode(node, scope, curFile, depth, runBody) {
    let count = 0;
    while (evalCondition(node.cond, scope, curFile, evalCtx, depth)) {
      if (++count > MAX_WHILE_ITERATIONS) {
        throw scssEvalError(
          `SCSS @while loop exceeded ${MAX_WHILE_ITERATIONS} iterations (condition "${node.cond}" never became false)`,
          curFile,
        );
      }
      const early = runBody(createScope(scope, null, true));
      if (early !== undefined) return early;
    }
    return undefined;
  }

  /** @type {{ maxDepth: number, invokeFunction: (fnDef: any, parsedArgs: Array<{ name: string | null, expr: string }>, callerScope: any, curFile: string, depth: number) => string }} */
  const evalCtx = {
    maxDepth,
    invokeFunction(fnDef, parsedArgs, callerScope, curFile, depth) {
      if (depth > maxDepth) {
        throw new Error(`SCSS maximum recursion depth (${maxDepth}) exceeded in "${curFile}"`);
      }
      if (fnDef.builtin) {
        const { positional, named } = evalCallArgList(parsedArgs, callerScope, curFile, evalCtx, depth);
        return String(fnDef.invoke({ positional, named, filename: curFile, maxDepth, depth }));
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
   * Throw a formatted compile error for an `@error` directive with structured `file`/`line`/`column`.
   * @param {any} node
   * @param {any} scope
   * @param {string} curFile
   * @param {number} depth
   */
  function throwScssError(node, scope, curFile, depth) {
    const rawMsg = node.expr
      ? (hasBooleanOp(node.expr)
          ? evalSassExpr(node.expr, scope, curFile, evalCtx, depth)
          : evalValue(node.expr, scope, curFile, evalCtx, depth)
        ).trim()
      : '';
    const msg = unquote(rawMsg);
    const loc =
      typeof node.line === 'number' && typeof node.col === 'number'
        ? `${curFile}:${node.line}:${node.col}`
        : curFile;
    const err = new Error(msg ? `SCSS @error: ${msg} in ${loc}` : `SCSS @error in ${loc}`);
    throw attachErrorLocation(err, curFile, node?.line, node?.col);
  }

  /**
   * Check whether every scope strictly between `scope` and `targetOwner` is a control-flow
   * scope (`@if`/`@each`/`@for`), preventing control flow inside `@function`/`@mixin`/rules
   * from mutating outer/global variables without `!global`.
   * @param {any} scope
   * @param {any} targetOwner
   */
  function canControlFlowReassign(scope, targetOwner) {
    let cur = scope;
    while (cur && cur !== targetOwner) {
      if (!cur.isControlFlow) return false;
      cur = cur.parent;
    }
    return cur === targetOwner;
  }

  /**
   * Assign a `$var` node respecting `!default`, `!global`, and control-flow reassignment.
   * @param {any} node
   * @param {any} scope
   * @param {string} curFile
   * @param {number} [depth]
   */
  function assignVar(node, scope, curFile, depth = 0) {
    const val = (
      hasBooleanOp(node.value)
        ? evalSassExpr(node.value, scope, curFile, evalCtx, depth)
        : evalValue(node.value, scope, curFile, evalCtx, depth)
    ).trim();
    const existing = node.isGlobal
      ? scope.root.vars.has(node.name)
        ? { found: true, value: scope.root.vars.get(node.name), owner: scope.root, fromStar: false }
        : { found: false, value: undefined, owner: null, fromStar: false }
      : lookupVar(scope, node.name);
    if (node.isDefault && existing.found && existing.value.toLowerCase() !== 'null') {
      return;
    }
    if (node.isGlobal) {
      scope.root.vars.set(node.name, val);
    } else if (scope.isControlFlow && existing.found && canControlFlowReassign(scope, existing.owner)) {
      if (existing.fromStar) {
        existing.owner.starVars.set(node.name, val);
      } else {
        existing.owner.vars.set(node.name, val);
      }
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
    const { positional, named } = evalCallArgList(args, callerScope, curFile, evalCtx, depth);

    const hasRestParam = callable.params.some((/** @type {any} */ p) => p.isRest);
    if (!hasRestParam) {
      if (positional.length > callable.params.length) {
        throw scssEvalError(
          `Too many arguments for ${kind} "${callable.name}": expected at most ${callable.params.length}, got ${positional.length}`,
          curFile,
        );
      }
      for (const key of named.keys()) {
        if (!callable.params.some((/** @type {any} */ p) => p.name === key)) {
          throw scssEvalError(`No argument named "$${key}" for ${kind} "${callable.name}"`, curFile);
        }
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
        const defVal = (
          hasBooleanOp(param.defaultExpr)
            ? evalSassExpr(param.defaultExpr, callScope, callable.defFile, evalCtx, depth)
            : evalValue(param.defaultExpr, callScope, callable.defFile, evalCtx, depth)
        ).trim();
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
    const tracker = { node: null };
    try {
      return evalFunctionBodyStatements(nodes, scope, curFile, depth, tracker);
    } catch (err) {
      throw locateEvalError(err, tracker.node, curFile);
    }
  }

  /**
   * @param {any[]} nodes
   * @param {any} scope
   * @param {string} curFile
   * @param {number} depth
   * @param {{ node: any }} tracker
   * @returns {{ returned: boolean, value: string }}
   */
  function evalFunctionBodyStatements(nodes, scope, curFile, depth, tracker) {
    if (depth > maxDepth) {
      throw new Error(`SCSS maximum recursion depth (${maxDepth}) exceeded in "${curFile}"`);
    }

    for (const node of nodes) {
      tracker.node = node;
      switch (node.type) {
        case 'log': {
          emitScssLog(node, scope, curFile, depth);
          break;
        }

        case 'while': {
          const res = iterateWhileNode(node, scope, curFile, depth, (iterScope) => {
            const iterRes = evalFunctionBody(node.body, iterScope, curFile, depth + 1);
            return iterRes.returned ? iterRes : undefined;
          });
          if (res && res.returned) return res;
          break;
        }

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
          const val = (
            hasBooleanOp(node.expr)
              ? evalSassExpr(node.expr, scope, curFile, evalCtx, depth)
              : evalValue(node.expr, scope, curFile, evalCtx, depth, ARITH_EXPR)
          ).trim();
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
          const startNum = parseInt(evalValue(node.fromExpr, scope, curFile, evalCtx, depth, ARITH_EXPR).trim(), 10);
          const endNum = parseInt(evalValue(node.toExpr, scope, curFile, evalCtx, depth, ARITH_EXPR).trim(), 10);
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
    const tracker = { node: null };
    try {
      evalNodeStatements(nodes, scope, selectors, atStack, curFile, depth, inheritedRule, tracker);
    } catch (err) {
      throw locateEvalError(err, tracker.node, curFile);
    }
  }

  /**
   * @param {any[]} nodes
   * @param {any} scope
   * @param {string[]} selectors
   * @param {Array<{ name: string, params: string }>} atStack
   * @param {string} curFile
   * @param {number} depth
   * @param {any} inheritedRule
   * @param {{ node: any }} tracker
   */
  function evalNodeStatements(nodes, scope, selectors, atStack, curFile, depth, inheritedRule, tracker) {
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
      tracker.node = node;
      switch (node.type) {
        case 'log': {
          emitScssLog(node, scope, curFile, depth);
          break;
        }

        case 'while': {
          iterateWhileNode(node, scope, curFile, depth, (iterScope) => {
            evalNodes(node.body, iterScope, selectors, atStack, curFile, depth + 1, ownRule);
          });
          break;
        }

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
              for (const [k, v] of builtinMod.vars) scope.starVars.set(k, v);
              for (const [k, m] of builtinMod.mixins) scope.starMixins.set(k, m);
              for (const [k, f] of builtinMod.functions) scope.starFunctions.set(k, f);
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
            fileSources.set(targetFile, cleaned);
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
              vars: filterPublicModuleMembers(modScope.vars),
              mixins: filterPublicModuleMembers(modScope.mixins),
              functions: filterPublicModuleMembers(modScope.functions),
            };
            moduleCache.set(targetKey, modExports);
          }

          if (node.alias === '*') {
            for (const [k, v] of modExports.vars) {
              scope.starVars.set(k, v);
            }
            for (const [k, m] of modExports.mixins) {
              scope.starMixins.set(k, m);
            }
            for (const [k, f] of modExports.functions) {
              scope.starFunctions.set(k, f);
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
            fileSources.set(targetFile, cleaned);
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
          throw attachErrorLocation(
            new Error(`SCSS @return is only allowed inside @function in ${loc}`),
            curFile,
            node?.line,
            node?.col,
          );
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
          const startNum = parseInt(evalValue(node.fromExpr, scope, curFile, evalCtx, depth, ARITH_EXPR).trim(), 10);
          const endNum = parseInt(evalValue(node.toExpr, scope, curFile, evalCtx, depth, ARITH_EXPR).trim(), 10);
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
          const isCustomProp = prop.startsWith('--');
          // Per Sass spec, CSS custom properties (`--*`) only evaluate `#{$var}` / `#{fn()}`
          // interpolations, preserving bare `$tokens` like `--currency: $USD` verbatim.
          const evaluatedVal = isCustomProp
            ? evalInterpolations(node.value, scope, curFile, evalCtx, depth)
            : evalValue(
                node.value,
                scope,
                curFile,
                evalCtx,
                depth,
                ARITH_SLASH_SEPARATOR_PROPS.has(prop.toLowerCase()) ? ARITH_DECL_SLASH : ARITH_DECL,
              );
          const normalized = evaluatedVal.replace(/\s*\r?\n\s*/g, ' ').trim();
          if (!isCustomProp && (normalized === '' || classifySassScalar(normalized).kind === 'null')) {
            break;
          }
          const val = isCustomProp ? normalized : unwrapCssCommaList(normalized);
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
          const params = evalValue(node.params, scope, curFile, evalCtx, depth, ARITH_PARAMS).trim();
          const nextAtStack = pushAtRule(atStack, node.name, params);
          const childScope = createScope(scope);
          evalNodes(node.body, childScope, selectors, nextAtStack, curFile, depth + 1, null);
          break;
        }

        case 'preserved-at-block': {
          const params = evalValue(node.params, scope, curFile, evalCtx, depth, ARITH_PARAMS).trim();
          const bodyEvaluated = evalPreservedAtBody(node, scope, curFile, depth + 1);
          const header = params ? `@${node.name} ${params}` : `@${node.name}`;
          output.push({
            atStack: [...atStack],
            kind: 'raw',
            text: `${header} {\n${bodyEvaluated}\n}`,
          });
          break;
        }

        case 'at-stmt': {
          const params = evalValue(node.params, scope, curFile, evalCtx, depth, ARITH_PARAMS).trim();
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
   * Parses from `blockNode.src` with original `(innerStart, innerEnd)` offsets so error line/column
   * numbers match the true source file.
   * @param {{ src: string, innerStart: number, innerEnd: number }} blockNode
   * @param {any} scope
   * @param {string} curFile
   * @param {number} [depth]
   */
  function evalPreservedAtBody(blockNode, scope, curFile, depth = 0) {
    const innerNodes = parseBlock(blockNode.src, blockNode.innerStart, blockNode.innerEnd, curFile);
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
      const tracker = { node: null };
      try {
        evalPreservedStatements(nodes, curScope, file, indent, curDepth, tracker);
      } catch (err) {
        throw locateEvalError(err, tracker.node, file);
      }
    }

    /**
     * @param {any[]} nodes
     * @param {any} curScope
     * @param {string} file
     * @param {string} indent
     * @param {number} curDepth
     * @param {{ node: any }} tracker
     */
    function evalPreservedStatements(nodes, curScope, file, indent, curDepth, tracker) {
      if (curDepth > maxDepth) {
        throw new Error(`SCSS maximum recursion depth (${maxDepth}) exceeded in "${file}"`);
      }
      for (const n of nodes) {
        tracker.node = n;
        switch (n.type) {
          case 'log': {
            emitScssLog(n, curScope, file, curDepth);
            break;
          }
          case 'while': {
            iterateWhileNode(n, curScope, file, curDepth, (iterScope) => {
              evalPreservedNodes(n.body, iterScope, file, indent, curDepth + 1);
            });
            break;
          }
          case 'decl': {
            const p = evalInterpolations(n.prop, curScope, file, evalCtx, curDepth).trim();
            const isCustomProp = p.startsWith('--');
            const evaluatedVal = isCustomProp
              ? evalInterpolations(n.value, curScope, file, evalCtx, curDepth)
              : evalValue(
                  n.value,
                  curScope,
                  file,
                  evalCtx,
                  curDepth,
                  ARITH_SLASH_SEPARATOR_PROPS.has(p.toLowerCase()) ? ARITH_DECL_SLASH : ARITH_DECL,
                );
            const normalized = evaluatedVal.replace(/\s*\r?\n\s*/g, ' ').trim();
            if (!isCustomProp && (normalized === '' || classifySassScalar(normalized).kind === 'null')) {
              break;
            }
            const v = isCustomProp ? normalized : unwrapCssCommaList(normalized);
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
            throw attachErrorLocation(
              new Error(`SCSS @return is only allowed inside @function in ${loc}`),
              file,
              n?.line,
              n?.col,
            );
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
            const startNum = parseInt(evalValue(n.fromExpr, curScope, file, evalCtx, curDepth, ARITH_EXPR).trim(), 10);
            const endNum = parseInt(evalValue(n.toExpr, curScope, file, evalCtx, curDepth, ARITH_EXPR).trim(), 10);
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
            const p = evalValue(n.params, curScope, file, evalCtx, curDepth, ARITH_PARAMS).trim();
            lines.push(p ? `${indent}@${n.name} ${p};` : `${indent}@${n.name};`);
            break;
          }
          case 'at-block': {
            const p = evalValue(n.params, curScope, file, evalCtx, curDepth, ARITH_PARAMS).trim();
            const hdr = p ? `@${n.name} ${p}` : `@${n.name}`;
            lines.push(`${indent}${hdr} {`);
            evalPreservedNodes(n.body, createScope(curScope), file, `${indent}  `, curDepth + 1);
            lines.push(`${indent}}`);
            break;
          }
          case 'preserved-at-block': {
            const p = evalValue(n.params, curScope, file, evalCtx, curDepth, ARITH_PARAMS).trim();
            const hdr = p ? `@${n.name} ${p}` : `@${n.name}`;
            lines.push(`${indent}${hdr} {`);
            const nested = parseBlock(n.src, n.innerStart, n.innerEnd, file);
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
  fileSources.set(resolvedEntry, cleaned);
  const ast = parseBlock(cleaned, 0, cleaned.length, resolvedEntry);
  const rootScope = createScope(null);

  evalNodes(ast, rootScope, [], [], resolvedEntry, 0);

  const nonEmptyOutput = output.filter(
    (item) =>
      !(Array.isArray(item.atStack) && item.atStack.some((at) => at.unreachable)) &&
      (item.kind !== 'rule' || (item.decls && item.decls.length > 0)),
  );

  return {
    css: formatOutput(nonEmptyOutput),
    dependencies: Array.from(dependencies.values()),
  };
}
