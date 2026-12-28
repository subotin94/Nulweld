// @ts-check
/**
 * Zero-dependency SCSS compiler for Nulweld (Node 22 built-ins only).
 *
 * Supports:
 * - Single-line `//` comments (preserving `http://`, `https://`, `data:`, `url(...)`, strings)
 * - `@use 'path' [as alias | *]` and `@import 'path'` partial resolution with `rootDir`
 *   path-traversal protection, symlink escape protection, circular import detection, and `maxDepth`
 * - `$variables` (`!default`, `!global`, block scoping, `alias.$var`, `#{$var}` interpolation)
 * - `@mixin` / `@include` (default params, keyword args, namespaced mixins, `@content` blocks)
 * - `@if` / `@else if` / `@else`
 * - Deep rule nesting, `&` parent selector expansion, comma-separated selector lists
 * - Bubbling `@media`, `@supports`, `@container`, `@layer` + preserving `@keyframes`, `@font-face`,
 *   native CSS `var(--*)`, `calc()`, `color-mix()`, `:has()`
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
 * Parse a mixin parameter list: `($a, $b: 12px, $rest...)`.
 * @param {string} raw
 */
function parseMixinParams(raw) {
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
      throw new SyntaxError(`Invalid mixin parameter "${s}" (expected $name)`);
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

  /** @type {Array<{ name: string | null, expr: string }>} */
  const args = [];
  if (argsRaw.trim()) {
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
  }

  return { namespace, name: canonName(name), args };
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
    // Default Sass namespace: stem without leading '_' and '.scss'
    const base = path.basename(specifier).replace(/\.scss$/i, '').replace(/^_/, '');
    alias = base;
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
                `Unclosed '(' in @mixin "${name || atParams}" parameter list in ${filename}:${line}:${col}`,
              );
            }
            const trailingAfterParams = atParams.slice(closeParenIdx + 1).trim();
            if (trailingAfterParams) {
              const { line, col } = getLineCol(src, stmtStart);
              throw new SyntaxError(
                `Unexpected trailing syntax "${trailingAfterParams}" after @mixin "${name}" parameter list in ${filename}:${line}:${col}`,
              );
            }
            paramsRaw = atParams.slice(parenIdx + 1, closeParenIdx);
          }
          if (!name) {
            const { line, col } = getLineCol(src, stmtStart);
            throw new SyntaxError(`Missing @mixin name in ${filename}:${line}:${col}`);
          }
          nodes.push({
            type: 'mixin',
            name: canonName(name),
            params: parseMixinParams(paramsRaw),
            body: parseBlock(src, innerStart, innerEnd, filename),
            pos: stmtStart,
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

        if (atName === 'function') {
          const { line, col } = getLineCol(src, stmtStart);
          throw new Error(
            `Unsupported SCSS directive "@function" in ${filename}:${line}:${col} (use "@mixin" / "$variables" or native CSS "calc()" / "var()" instead)`,
          );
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

      if (atName === 'mixin') {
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
              `Unclosed '(' in @mixin "${name || atParams}" parameter list in ${filename}:${line}:${col}`,
            );
          }
        }
        throw new SyntaxError(`Missing '{' block for @mixin "${atParams}" in ${filename}:${line}:${col}`);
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
 */
function createScope(parent = null, root = null, isControlFlow = false) {
  const scope = {
    vars: new Map(),
    mixins: new Map(),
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
 * @returns {string}
 */
function evalInterpolations(str, scope, filename) {
  if (!str.includes('#{')) return str;
  let out = '';
  let i = 0;

  while (i < str.length) {
    if (str[i] === '#' && str[i + 1] === '{') {
      const openIdx = i + 1;
      const closeIdx = findMatchingBrace(str, openIdx, str.length, filename);
      const inner = str.slice(openIdx + 1, closeIdx).trim();
      const evaluated = evalValue(inner, scope, filename);
      out += unquote(evaluated);
      i = closeIdx + 1;
      continue;
    }
    out += str[i++];
  }

  return out;
}

/**
 * Evaluate SCSS `$var`, `alias.$var`, and `#{...}` inside a value expression,
 * leaving strings (except `#{...}`), CSS custom properties (`--foo`), `var(--foo)`,
 * `calc(...)`, `color-mix(...)`, and `url(...)` completely intact.
 * @param {string} raw
 * @param {any} scope
 * @param {string} filename
 * @returns {string}
 */
function evalValue(raw, scope, filename) {
  let out = '';
  const len = raw.length;
  let i = 0;

  while (i < len) {
    const ch = raw[i];

    // Interpolation `#{...}`
    if (ch === '#' && raw[i + 1] === '{') {
      const closeIdx = findMatchingBrace(raw, i + 1, len, filename);
      const inner = raw.slice(i + 2, closeIdx).trim();
      out += unquote(evalValue(inner, scope, filename));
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
      out += evalInterpolations(s, scope, filename);
      continue;
    }

    // url(...): expand Sass `$var` / `ns.$var` expressions while preserving raw http(s):/data: URLs
    if (isUrlStart(raw, i)) {
      let s = raw.slice(i, i + 4);
      i += 4;
      let depth = 1;
      while (i < len && depth > 0) {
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
        if (c === '(') depth++;
        else if (c === ')') depth--;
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
          out += `url(${evalValue(innerTrim, scope, filename)})`;
          continue;
        }
      }
      out += evalInterpolations(s, scope, filename);
      continue;
    }

    // Namespaced variable: `alias.$var` (allowing unary minus like `-tokens.$gap`)
    if (/[a-zA-Z_]/.test(ch)) {
      const prev = i > 0 ? raw[i - 1] : '';
      const prevPrev = i > 1 ? raw[i - 2] : '';
      const isUnaryMinus = prev === '-' && !/[a-zA-Z0-9_-]/.test(prevPrev);
      if (!/[a-zA-Z0-9_-]/.test(prev) || isUnaryMinus) {
        const nsMatch = raw.slice(i).match(/^([a-zA-Z_][a-zA-Z0-9_-]*)\.\$([a-zA-Z_-][a-zA-Z0-9_-]*)/);
        if (nsMatch) {
          const val = lookupNamespacedVar(scope, nsMatch[1], nsMatch[2]);
          out += val;
          i += nsMatch[0].length;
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
 * Evaluate a Sass boolean condition for `@if` / `@else if`.
 * Parses boolean (`or`, `and`, `not`) and comparison (`==`, `!=`, `<`, `<=`, `>`, `>=`) AST
 * BEFORE substituting `$var` operands via `evalValue` so variable values can never inject operators.
 * @param {string} rawCond
 * @param {any} scope
 * @param {string} filename
 * @returns {boolean}
 */
function evalCondition(rawCond, scope, filename) {
  return evalBoolExpr(rawCond.trim(), scope, filename);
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
 */
function evalComparisonOperand(rawPart, scope, filename) {
  const inner = stripOuterParens(rawPart.trim());
  if (hasBooleanOp(inner)) {
    return { kind: 'bool', value: evalBoolExpr(inner, scope, filename) };
  }
  const evaluated = evalValue(inner, scope, filename).trim();
  return classifySassScalar(evaluated);
}

/**
 * @param {string} expr
 * @param {any} scope
 * @param {string} filename
 */
function evalBoolExpr(expr, scope, filename) {
  const s = stripOuterParens(expr);

  // Lowest precedence: ` or ` (lazy short-circuit before evaluating RHS `$var`s)
  const orParts = splitKeywordOp(s, 'or');
  if (orParts.length > 1) return orParts.some((p) => evalBoolExpr(p, scope, filename));

  // Next: ` and ` (lazy short-circuit before evaluating RHS `$var`s)
  const andParts = splitKeywordOp(s, 'and');
  if (andParts.length > 1) return andParts.every((p) => evalBoolExpr(p, scope, filename));

  // Unary `not ` or `not(...)`
  if (/^not(?:\s+|\()/i.test(s)) {
    return !evalBoolExpr(s.slice(3).trim(), scope, filename);
  }

  // Binary comparisons (evaluate each side independently AFTER operator split)
  for (const op of ['==', '!=', '<=', '>=', '<', '>']) {
    const idx = findTopLevelOp(s, op);
    if (idx !== -1) {
      const lhs = evalComparisonOperand(s.slice(0, idx), scope, filename);
      const rhs = evalComparisonOperand(s.slice(idx + op.length), scope, filename);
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

  // Leaf expression: evaluate `$var` / interpolations and apply Sass truthiness
  // (only unquoted `false`, `null`, or empty value are falsy; quoted `"false"` is truthy)
  const evaluated = evalValue(s, scope, filename).trim();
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
 * Verify that `targetPath` and its nearest existing ancestor stay inside `realRoot`.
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
    if (fs.existsSync(probe)) {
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

/**
 * Resolve an SCSS `@use` / `@import` partial specifier with strict `rootDir` traversal,
 * symlink escape protection, and `.scss`/`.css` extension enforcement.
 * @param {string} specifier
 * @param {string} fromFile
 * @param {string} rootDir
 * @returns {string}
 */
function resolvePartialPath(specifier, fromFile, rootDir) {
  if (!specifier || specifier.includes('\0')) {
    throw new Error(`Invalid SCSS import path "${specifier}"`);
  }

  const baseDir = path.dirname(path.resolve(fromFile));
  const realRoot = safeRealpath(rootDir);

  if (path.isAbsolute(specifier)) {
    if (!isSafePartialBoundary(specifier, rootDir, realRoot)) {
      throw new Error(
        `SCSS path traversal blocked: "${specifier}" escapes rootDir "${rootDir}"`,
      );
    }
  }

  const normalizedSpec = specifier.replace(/\\/g, '/');
  const targetBase = path.resolve(baseDir, normalizedSpec);

  // Enforce traversal + ancestor symlink boundary BEFORE probing candidate files
  if (!isSafePartialBoundary(targetBase, rootDir, realRoot)) {
    throw new Error(
      `SCSS path traversal blocked: "${specifier}" escapes rootDir "${rootDir}"`,
    );
  }

  const dir = path.dirname(targetBase);
  const base = path.basename(targetBase);
  const isExplicitDirSpec =
    normalizedSpec === '.' ||
    normalizedSpec === '..' ||
    normalizedSpec.endsWith('/') ||
    normalizedSpec.endsWith('/.') ||
    normalizedSpec.endsWith('/..');
  const isTargetRoot =
    normalizePathKey(targetBase) === normalizePathKey(rootDir) ||
    normalizePathKey(safeRealpath(targetBase)) === normalizePathKey(realRoot);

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

  for (const candidate of candidates) {
    if (!isWithinDir(candidate, rootDir) && !isWithinDir(candidate, realRoot)) {
      throw new Error(
        `SCSS path traversal blocked: "${specifier}" escapes rootDir "${rootDir}"`,
      );
    }
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const realCandidate = fs.realpathSync(candidate);
      if (!isWithinDir(realCandidate, realRoot)) {
        throw new Error(
          `SCSS path traversal blocked (symlink escape): "${specifier}" resolves outside rootDir "${rootDir}"`,
        );
      }
      if (!/\.(scss|css)$/i.test(realCandidate)) {
        throw new Error(
          `SCSS import blocked: "${specifier}" resolves to non-stylesheet file "${path.basename(realCandidate)}"`,
        );
      }
      return realCandidate;
    }
  }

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
 * @param {{ rootDir?: string, maxDepth?: number }} [options]
 * @returns {{ css: string, dependencies: string[] }}
 */
export function compileScss(source, filePath = 'input.scss', options = {}) {
  const resolvedEntry = path.resolve(filePath || 'input.scss');
  const rootDir = options.rootDir
    ? path.resolve(options.rootDir)
    : path.dirname(resolvedEntry);
  const maxDepth =
    typeof options.maxDepth === 'number' && options.maxDepth > 0 ? options.maxDepth : 20;

  /** @type {Map<string, string>} */
  const dependencies = new Map();
  /** @type {Map<string, { vars: Map<string, string>, mixins: Map<string, any> }>} */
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

  /**
   * Assign a `$var` node respecting `!default`, `!global`, and control-flow reassignment.
   * @param {any} node
   * @param {any} scope
   * @param {string} curFile
   */
  function assignVar(node, scope, curFile) {
    const val = evalValue(node.value, scope, curFile).trim();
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
   * Bind mixin arguments into a fresh child scope of `mixin.defScope`.
   * @param {any} mixin
   * @param {any} node
   * @param {any} callerScope
   * @param {string} curFile
   */
  function bindMixinScope(mixin, node, callerScope, curFile) {
    const mixinScope = createScope(mixin.defScope, mixin.defScope.root);
    /** @type {string[]} */
    const positional = [];
    /** @type {Map<string, string>} */
    const named = new Map();
    for (const arg of node.args) {
      const evaluated = evalValue(arg.expr, callerScope, curFile).trim();
      if (arg.name) {
        named.set(arg.name, evaluated);
      } else {
        positional.push(evaluated);
      }
    }

    let posIdx = 0;
    for (const param of mixin.params) {
      if (param.isRest) {
        const restVals = positional.slice(posIdx);
        mixinScope.vars.set(param.name, restVals.join(', '));
        posIdx = positional.length;
        continue;
      }
      if (named.has(param.name)) {
        mixinScope.vars.set(param.name, named.get(param.name));
      } else if (posIdx < positional.length) {
        mixinScope.vars.set(param.name, positional[posIdx++]);
      } else if (param.defaultExpr !== null) {
        const defVal = evalValue(param.defaultExpr, mixinScope, mixin.defFile).trim();
        mixinScope.vars.set(param.name, defVal);
      } else {
        throw new Error(
          `Missing required argument "$${param.name}" for @mixin ${mixin.name} in ${curFile}`,
        );
      }
    }
    return mixinScope;
  }

  /**
   * Iterate an `@each` node with quote-aware splitting, single-entry map handling, and 3+ variables.
   * @param {any} node
   * @param {any} scope
   * @param {string} curFile
   * @param {(iterScope: any) => void} callback
   */
  function iterateEachNode(node, scope, curFile, callback) {
    const evaluatedList = evalValue(node.listExpr, scope, curFile).trim();
    const unwrapped = stripOuterParens(evaluatedList);
    if (!unwrapped) return;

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
      callback(iterScope);
    }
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
          const targetFile = resolvePartialPath(node.specifier, curFile, rootDir);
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
            modExports = { vars: modScope.vars, mixins: modScope.mixins };
            moduleCache.set(targetKey, modExports);
          }

          if (node.alias === '*') {
            for (const [k, v] of modExports.vars) {
              scope.vars.set(k, v);
            }
            for (const [k, m] of modExports.mixins) {
              scope.mixins.set(k, m);
            }
          } else {
            scope.namespaces.set(node.alias, modExports);
          }
          break;
        }

        case 'import': {
          for (const spec of node.specifiers) {
            const targetFile = resolvePartialPath(spec, curFile, rootDir);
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
          assignVar(node, scope, curFile);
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

        case 'include': {
          const mixin = lookupMixin(scope, node.namespace, node.name);
          const mixinScope = bindMixinScope(mixin, node, scope, curFile);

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
            if (evalCondition(branch.cond, scope, curFile)) {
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
          iterateEachNode(node, scope, curFile, (iterScope) => {
            evalNodes(node.body, iterScope, selectors, atStack, curFile, depth + 1, ownRule);
          });
          break;
        }

        case 'for': {
          const startNum = parseInt(evalValue(node.fromExpr, scope, curFile).trim(), 10);
          const endNum = parseInt(evalValue(node.toExpr, scope, curFile).trim(), 10);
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
          const prop = evalInterpolations(node.prop, scope, curFile).trim();
          // Per Sass spec, CSS custom properties (`--*`) only evaluate `#{$var}` interpolations,
          // preserving bare `$tokens` like `--currency: $USD` verbatim.
          const evaluatedVal = prop.startsWith('--')
            ? evalInterpolations(node.value, scope, curFile)
            : evalValue(node.value, scope, curFile);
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
          const interpSel = evalInterpolations(node.selector, scope, curFile);
          const nextSelectors = expandSelectors(selectors, interpSel);
          const childScope = createScope(scope);
          evalNodes(node.body, childScope, nextSelectors, atStack, curFile, depth + 1, null);
          break;
        }

        case 'at-block': {
          const params = evalValue(node.params, scope, curFile).trim();
          const nextAtStack = pushAtRule(atStack, node.name, params);
          const childScope = createScope(scope);
          evalNodes(node.body, childScope, selectors, nextAtStack, curFile, depth + 1, null);
          break;
        }

        case 'preserved-at-block': {
          const params = evalValue(node.params, scope, curFile).trim();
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
          const params = evalValue(node.params, scope, curFile).trim();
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
   * `@include`, `@content`) inside preserved at-rule blocks (`@keyframes`, `@font-face`, etc.)
   * without expanding selectors against outer rules.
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
            const p = evalInterpolations(n.prop, curScope, file).trim();
            const evaluatedVal = p.startsWith('--')
              ? evalInterpolations(n.value, curScope, file)
              : evalValue(n.value, curScope, file);
            const v = evaluatedVal.replace(/\s*\r?\n\s*/g, ' ').trim();
            lines.push(`${indent}${p}: ${v};`);
            break;
          }
          case 'var': {
            assignVar(n, curScope, file);
            break;
          }
          case 'if': {
            let matchedBody = null;
            for (const branch of n.branches) {
              if (evalCondition(branch.cond, curScope, file)) {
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
            iterateEachNode(n, curScope, file, (iterScope) => {
              evalPreservedNodes(n.body, iterScope, file, indent, curDepth + 1);
            });
            break;
          }
          case 'for': {
            const startNum = parseInt(evalValue(n.fromExpr, curScope, file).trim(), 10);
            const endNum = parseInt(evalValue(n.toExpr, curScope, file).trim(), 10);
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
            const mixinScope = bindMixinScope(mixin, n, curScope, file);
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
            const sel = evalInterpolations(n.selector, curScope, file).trim();
            const ruleScope = createScope(curScope);
            lines.push(`${indent}${sel} {`);
            evalPreservedNodes(n.body, ruleScope, file, `${indent}  `, curDepth + 1);
            lines.push(`${indent}}`);
            break;
          }
          case 'at-stmt': {
            const p = evalValue(n.params, curScope, file).trim();
            lines.push(p ? `${indent}@${n.name} ${p};` : `${indent}@${n.name};`);
            break;
          }
          case 'at-block': {
            const p = evalValue(n.params, curScope, file).trim();
            const hdr = p ? `@${n.name} ${p}` : `@${n.name}`;
            lines.push(`${indent}${hdr} {`);
            evalPreservedNodes(n.body, createScope(curScope), file, `${indent}  `, curDepth + 1);
            lines.push(`${indent}}`);
            break;
          }
          case 'preserved-at-block': {
            const p = evalValue(n.params, curScope, file).trim();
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
