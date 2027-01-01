// @ts-check
/**
 * Safe zero-dependency CSS and JavaScript minifiers for `@nulweld/cli` production builds.
 * Preserves strings, template literals, regex literals, ASI newline boundaries,
 * `calc()` / `color-mix()` spacing, and `/*!` license comments.
 */

import {
  decodeIdentUnicodeEscapeAt,
  isIdentPartCode,
  isIdentPartCodePoint,
  isIdentStartCode,
  isIdentStartCodePoint,
} from './lexer.mjs';

/**
 * Safely minify compiled CSS while preserving strings, `calc()`, `color-mix()`,
 * media query operators (`and (`, `or (`, `not (`), and `/*!` license comments.
 * @param {string} source
 * @returns {string}
 */
export function minifyCss(source) {
  if (typeof source !== 'string' || !source) return '';

  // Pass 1: strip /* ... */ comments (keeping /*! ... */), handle backslash escapes outside
  // strings, and preserve quoted strings & `url(...)` contents verbatim.
  const len = source.length;
  /** @type {Array<{ kind: 'code' | 'string' | 'url' | 'license' | 'escape', text: string }>} */
  const parts = [];
  let buf = '';
  let i = 0;

  const flushCode = () => {
    if (buf) {
      parts.push({ kind: 'code', text: buf });
      buf = '';
    }
  };

  while (i < len) {
    const ch = source[i];

    // Backslash escape outside strings (CSS Syntax §4.3.7: 1–6 hex digits + optional single
    // trailing CSS whitespace, or single escaped character) emitted as an opaque token so Pass 2
    // never strips descendant combinator spaces, deletes escaped semicolons, or collapses hex terminators.
    if (ch === '\\' && i + 1 < len) {
      flushCode();
      const start = i++;
      if (/[0-9a-fA-F]/.test(source[i])) {
        let hexCount = 0;
        while (i < len && hexCount < 6 && /[0-9a-fA-F]/.test(source[i])) {
          i++;
          hexCount++;
        }
        if (i < len) {
          if (source[i] === '\r' && source[i + 1] === '\n') {
            i += 2;
          } else if (
            source[i] === ' ' ||
            source[i] === '\t' ||
            source[i] === '\n' ||
            source[i] === '\r' ||
            source[i] === '\f'
          ) {
            i++;
          }
        }
      } else if (source[i] === '\r' && source[i + 1] === '\n') {
        i += 2;
      } else {
        i++;
      }
      parts.push({ kind: 'escape', text: source.slice(start, i) });
      continue;
    }

    if (ch === '"' || ch === "'") {
      flushCode();
      const q = ch;
      const start = i++;
      while (i < len) {
        if (source[i] === '\\' && i + 1 < len) {
          i += source[i + 1] === '\r' && source[i + 2] === '\n' ? 3 : 2;
          continue;
        }
        if (source[i] === q) {
          i++;
          break;
        }
        i++;
      }
      parts.push({ kind: 'string', text: source.slice(start, i) });
      continue;
    }

    // Preserve `url(...)` contents verbatim (data URIs, unquoted URLs containing `/*`, `:`, `;`, spaces)
    if (
      (ch === 'u' || ch === 'U') &&
      source.slice(i, i + 4).toLowerCase() === 'url(' &&
      (i === 0 || !/[a-zA-Z0-9_-]/.test(source[i - 1]))
    ) {
      flushCode();
      const start = i;
      i += 4;
      while (i < len && /\s/.test(source[i])) i++;
      if (i < len && (source[i] === '"' || source[i] === "'")) {
        const q = source[i++];
        while (i < len) {
          if (source[i] === '\\' && i + 1 < len) {
            i += source[i + 1] === '\r' && source[i + 2] === '\n' ? 3 : 2;
            continue;
          }
          if (source[i] === q) {
            i++;
            break;
          }
          i++;
        }
        while (i < len && source[i] !== ')') {
          if (source[i] === '\\' && i + 1 < len) {
            i += 2;
            continue;
          }
          i++;
        }
        if (i < len && source[i] === ')') i++;
      } else {
        // Track nested parentheses & XML attribute quotes inside `<...>` so unquoted SVG
        // data URIs containing `rgb(...)` / `rotate(...)` attributes never truncate `url(...)`,
        // while apostrophes in text nodes (`<text>don't</text>`) never run past `)` or `}`.
        let parenDepth = 1;
        let inXmlTag = false;
        while (i < len && parenDepth > 0) {
          const c = source[i];
          if (c === '\\' && i + 1 < len) {
            i += 2;
            continue;
          }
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
          if (inXmlTag && (c === '"' || c === "'")) {
            let k = i - 1;
            while (k >= 0 && (source[k] === ' ' || source[k] === '\t')) k--;
            if (k >= 0 && source[k] === '=') {
              let q = i + 1;
              let closed = false;
              while (q < len) {
                const qc = source[q];
                if (qc === '\\' && q + 1 < len) {
                  q += 2;
                  continue;
                }
                if (qc === '\n' || qc === '\r' || qc === '<' || qc === '>' || qc === '}') break;
                if (qc === c) {
                  q++;
                  closed = true;
                  break;
                }
                q++;
              }
              if (closed) {
                i = q;
                continue;
              }
            }
          }
          if (c === '(') parenDepth++;
          else if (c === ')') parenDepth--;
          i++;
        }
      }
      parts.push({ kind: 'url', text: source.slice(start, i) });
      continue;
    }

    if (ch === '/' && source[i + 1] === '*') {
      const start = i;
      const isLicense = source[i + 2] === '!';
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
      if (i < len) i += 2;
      if (isLicense) {
        flushCode();
        parts.push({ kind: 'license', text: source.slice(start, i) });
      } else {
        // Emit a single space so adjacent tokens never fuse (`1px/*c*/solid`, `screen/*c*/and`)
        buf += ' ';
      }
      continue;
    }

    buf += ch;
    i++;
  }
  flushCode();

  // Pass 2: compact code segments without disturbing function-math spaces (`+`, `-`, `*`, `/`),
  // opaque CSS backslash escapes, or CSS custom-property whitespace toggle values (`--toggle: ;` / `--toggle: ` before `}`).
  let out = '';
  let atCustomPropName = false;
  for (let p = 0; p < parts.length; p++) {
    const seg = parts[p];
    if (seg.kind !== 'code') {
      out += seg.text;
      if (seg.kind !== 'escape') {
        atCustomPropName = false;
      }
      continue;
    }
    let s = seg.text;
    // Collapse all whitespace runs into a single space
    s = s.replace(/\s+/g, ' ');
    // Protect whitespace-only custom-property values (e.g. `--toggle: ;`, `--foo\:bar: ;`) with a collision-free sentinel
    let wsSentinel = '\x00';
    while (s.includes(wsSentinel)) wsSentinel += '\x01';
    let hasWsCustomProp = false;
    if (atCustomPropName) {
      s = s.replace(/^([^\s:;{}()]*)\s*:\s+(?=[;}])/, (_m, tail) => {
        hasWsCustomProp = true;
        return `${tail}:${wsSentinel}`;
      });
    }
    s = s.replace(/((?:^|[{;])\s*--[^\s:;{}()]+)\s*:\s+(?=[;}])/g, (_m, prop) => {
      hasWsCustomProp = true;
      return `${prop}:${wsSentinel}`;
    });
    // Trim space around structural delimiters (keep space before `(` for `@media ... and (`)
    s = s.replace(/\s*([{};,])\s*/g, '$1');
    // Trim space after `:` in declarations when followed by value, NOT breaking pseudo-classes (`a :hover`)
    s = s.replace(/:\s+/g, ':');
    // Remove redundant trailing semicolon before `}`
    s = s.replace(/;}/g, '}');
    // Trim spaces immediately inside `(` and before `)`
    s = s.replace(/\(\s+/g, '(').replace(/\s+\)/g, ')');
    if (hasWsCustomProp) {
      s = s.split(wsSentinel).join(' ');
    }
    if (!/^[^\s:;{}()]*$/.test(s)) {
      atCustomPropName = /(?:^|[{;])\s*--[^\s:;{}()]*$/.test(s);
    }
    out += s;
  }

  return out.trim();
}

const REGEX_BEFORE_PUNCT = new Set([
  '(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>',
  '=>', '&&', '||', '??', '==', '!=', '===', '!==', '<=', '>=', '<<', '>>', '>>>', '**',
  '+=', '-=', '*=', '/=', '%=', '**=', '&&=', '||=', '??=', '&=', '|=', '^=', '<<=', '>>=', '>>>=',
  '...',
]);

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'throw', 'case', 'default', 'delete', 'void', 'typeof', 'yield', 'await', 'in', 'instanceof', 'new', 'else', 'do',
]);

const EXPR_BEFORE_FN_CLASS_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'typeof', 'void', 'delete', 'new', 'await', 'yield', 'instanceof',
]);

const NON_BODY_PREV_PUNCT = new Set([':', '|', '&', '<', ',', '=', '=>', '?']);

const CONTROL_PAREN_WORDS = new Set(['if', 'while', 'for', 'with']);

const MULTI_PUNCTS = [
  '>>>=', '===', '!==', '>>>', '<<=', '>>=', '**=', '&&=', '||=', '??=', '...',
  '=>', '<=', '>=', '==', '!=', '&&', '||', '??', '?.', '++', '--',
  '<<', '>>', '**', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
];

/**
 * Return UTF-16 code unit length if `str` at `idx` starts a JS identifier (including `\uXXXX` / `\u{X...}` escapes), else 0.
 * @param {string} str
 * @param {number} idx
 * @returns {number}
 */
function identStartLenAt(str, idx) {
  const code = str.charCodeAt(idx);
  if (isIdentStartCode(code)) {
    return 1;
  }
  if (code === 92 && str[idx + 1] === 'u') {
    const esc = decodeIdentUnicodeEscapeAt(str, idx);
    if (esc && isIdentStartCodePoint(esc.cp)) {
      return esc.nextIndex - idx;
    }
    return 0;
  }
  if (code < 128) return 0;
  const cp = str.codePointAt(idx);
  if (cp === undefined) return 0;
  return isIdentStartCodePoint(cp) ? (cp > 0xffff ? 2 : 1) : 0;
}

/**
 * Return UTF-16 code unit length if `str` at `idx` continues a JS identifier (including `\uXXXX` / `\u{X...}` escapes), else 0.
 * @param {string} str
 * @param {number} idx
 * @returns {number}
 */
function identContinueLenAt(str, idx) {
  const code = str.charCodeAt(idx);
  if (isIdentPartCode(code)) {
    return 1;
  }
  if (code === 92 && str[idx + 1] === 'u') {
    const esc = decodeIdentUnicodeEscapeAt(str, idx);
    if (esc && isIdentPartCodePoint(esc.cp)) {
      return esc.nextIndex - idx;
    }
    return 0;
  }
  if (code < 128) return 0;
  const cp = str.codePointAt(idx);
  if (cp === undefined) return 0;
  return isIdentPartCodePoint(cp) ? (cp > 0xffff ? 2 : 1) : 0;
}

/**
 * @typedef {{ type: string, value: string, parenWasControl?: boolean, braceWasBlock?: boolean, isPostfixBang?: boolean, isPropAccess?: boolean, isForOfKeyword?: boolean, isStatementColon?: boolean }} MinifyToken
 */

/**
 * @param {MinifyToken | null} prevToken
 * @returns {boolean}
 */
function isForOfLhsPrev(prevToken) {
  if (!prevToken) return false;
  if (prevToken.type === 'ident') {
    return prevToken.value !== 'const' && prevToken.value !== 'let' && prevToken.value !== 'var';
  }
  return prevToken.type === 'punct' && (prevToken.value === ']' || prevToken.value === '}');
}

/**
 * @typedef {{ kind: 'root' | '(' | '[' | '{', isBlock: boolean, closeIsBlock: boolean, isControl: boolean, isForHeader: boolean, sawSemi: boolean, ternaryDepth: number, pendingHeader: { kind: 'function' | 'class', sawParen: boolean } | null }} DelimFrame
 */

/**
 * @param {MinifyToken | null} prevTok
 * @param {boolean} stopAtTemplateBrace
 * @param {DelimFrame} topFrame
 * @returns {boolean}
 */
function isExprBeforeFnOrClass(prevTok, stopAtTemplateBrace, topFrame) {
  if (!prevTok) return Boolean(stopAtTemplateBrace);
  if (prevTok.type === 'punct') {
    if (prevTok.value === ';' || prevTok.value === '}' || prevTok.value === '{' || prevTok.value === ')') {
      return false;
    }
    if (prevTok.value === ',') {
      return !(topFrame.kind === '{' && !topFrame.isBlock);
    }
    if (prevTok.value === ':') {
      return !prevTok.isStatementColon;
    }
    if (prevTok.value === '!' && prevTok.isPostfixBang) {
      return false;
    }
    if (prevTok.value === '/') {
      return true;
    }
    return REGEX_BEFORE_PUNCT.has(prevTok.value);
  }
  if (prevTok.type === 'ident') {
    if (prevTok.isPropAccess) return false;
    return Boolean(prevTok.isForOfKeyword) || EXPR_BEFORE_FN_CLASS_KEYWORDS.has(prevTok.value);
  }
  return false;
}

/**
 * @param {DelimFrame[]} stack
 * @param {'(' | '[' | '{'} kind
 * @returns {DelimFrame | null}
 */
function popDelim(stack, kind) {
  if (stack.length <= 1) return null;
  if (stack[stack.length - 1].kind === kind) {
    return stack.pop() || null;
  }
  for (let idx = stack.length - 1; idx >= 1; idx--) {
    if (stack[idx].kind === kind) {
      const frame = stack[idx];
      stack.splice(idx, 1);
      return frame;
    }
  }
  return null;
}

/**
 * Context-aware regex-vs-division disambiguator ported from `lexer.mjs` (`canPrecedeRegex`).
 * @param {{ type: string, value: string, parenWasControl?: boolean, braceWasBlock?: boolean, isPostfixBang?: boolean, isPropAccess?: boolean, isForOfKeyword?: boolean, isStatementColon?: boolean } | null} prevToken
 * @returns {boolean}
 */
function canPrecedeRegex(prevToken) {
  if (!prevToken) return true;
  if (prevToken.type === 'punct') {
    if (prevToken.value === ')') return Boolean(prevToken.parenWasControl);
    if (prevToken.value === '}') return Boolean(prevToken.braceWasBlock);
    if (prevToken.value === '!' && prevToken.isPostfixBang) return false;
    return REGEX_BEFORE_PUNCT.has(prevToken.value);
  }
  if (prevToken.type === 'ident') {
    if (prevToken.isPropAccess) return false;
    return Boolean(prevToken.isForOfKeyword) || REGEX_PREV_KEYWORDS.has(prevToken.value);
  }
  return false;
}

/**
 * ECMAScript LineTerminator predicate (`\n`, `\r`, `\u2028`, `\u2029`).
 * @param {string} ch
 * @returns {boolean}
 */
function isJsLineTerminator(ch) {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
}

/**
 * Lexer-aware safe JS comment & whitespace compactor.
 * Preserves all strings (including CRLF continuations), template literals (with nested `${...}`),
 * regex literals (with full control-paren / block-brace / property-access context tracking),
 * Unicode identifiers, `/*!` license comments, and ASI newline boundaries.
 * @param {string} source
 * @returns {string}
 */
export function minifyJs(source) {
  if (typeof source !== 'string' || !source) return '';

  const len = source.length;
  let out = '';
  let i = 0;
  /** @type {{ type: string, value: string, parenWasControl?: boolean, braceWasBlock?: boolean, isPostfixBang?: boolean, isPropAccess?: boolean, isForOfKeyword?: boolean, isStatementColon?: boolean } | null} */
  let lastTok = null;
  let atLineStart = true;

  function scanTemplateLiteral() {
    out += '`';
    i++;
    while (i < len) {
      const ch = source[i];
      if (ch === '\\' && i + 1 < len) {
        if (source[i + 1] === '\r' && source[i + 2] === '\n') {
          out += '\\\r\n';
          i += 3;
        } else {
          out += ch + source[i + 1];
          i += 2;
        }
        continue;
      }
      if (ch === '`') {
        out += '`';
        i++;
        lastTok = { type: 'template', value: '`' };
        atLineStart = false;
        return;
      }
      if (ch === '$' && source[i + 1] === '{') {
        out += '${';
        i += 2;
        lastTok = { type: 'punct', value: '{' };
        scanBlock(true);
        continue;
      }
      out += ch;
      i++;
    }
  }

  /** @param {boolean} stopAtTemplateBrace */
  function scanBlock(stopAtTemplateBrace) {
    let braceDepth = 0;
    /** @type {DelimFrame[]} */
    const delimStack = [
      {
        kind: 'root',
        isBlock: !stopAtTemplateBrace,
        closeIsBlock: !stopAtTemplateBrace,
        isControl: false,
        isForHeader: false,
        sawSemi: false,
        ternaryDepth: 0,
        pendingHeader: null,
      },
    ];
    let prevWasFor = false;
    let prevAsyncExprStart = false;
    let sawLineBreak = false;

    while (i < len) {
      const ch = source[i];
      const next = i + 1 < len ? source[i + 1] : '';

      // Horizontal whitespace (` ` and `\t` only; `\r`, `\u2028`, `\u2029` are ECMAScript LineTerminators)
      if (ch === ' ' || ch === '\t') {
        if (atLineStart) {
          i++;
          continue;
        }
        // Collapse consecutive spaces/tabs into one space
        while (i < len && (source[i] === ' ' || source[i] === '\t')) {
          i++;
        }
        // Omit trailing spaces before line terminator or line comment
        if (i < len && !isJsLineTerminator(source[i]) && !(source[i] === '/' && source[i + 1] === '/')) {
          out += ' ';
        }
        continue;
      }

      // Line terminators (`\n`, `\r`, `\r\n`, `\u2028`, `\u2029`) preserved as `\n` for ASI safety
      if (isJsLineTerminator(ch)) {
        sawLineBreak = true;
        i += ch === '\r' && next === '\n' ? 2 : 1;
        while (i < len && (isJsLineTerminator(source[i]) || source[i] === ' ' || source[i] === '\t')) {
          i++;
        }
        if (out.length > 0 && !out.endsWith('\n')) {
          out += '\n';
        }
        atLineStart = true;
        continue;
      }

      // Line comments `// ...` (preserve `//# sourceURL=...` and `//# sourceMappingURL=...`)
      if (ch === '/' && next === '/') {
        const start = i;
        while (i < len && !isJsLineTerminator(source[i])) i++;
        const comment = source.slice(start, i);
        if (/^\/\/[#@]\s*source(?:Mapping)?URL=/.test(comment)) {
          if (out.length > 0 && !out.endsWith('\n')) out += '\n';
          out += comment;
          atLineStart = false;
        } else {
          // Strip trailing space before removed comment
          if (out.endsWith(' ')) out = out.slice(0, -1);
        }
        continue;
      }

      // Block comments `/* ... */` (preserve `/*! ... */` license headers)
      if (ch === '/' && next === '*') {
        const start = i;
        const isLicense = source[i + 2] === '!';
        let hadNewline = false;
        i += 2;
        while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
          if (isJsLineTerminator(source[i])) hadNewline = true;
          i++;
        }
        if (i < len) i += 2;
        if (hadNewline) sawLineBreak = true;
        if (isLicense) {
          out += source.slice(start, i);
          atLineStart = false;
        } else if (hadNewline) {
          if (out.length > 0 && !out.endsWith('\n')) out += '\n';
          atLineStart = true;
        } else if (out.length > 0 && !out.endsWith(' ') && !out.endsWith('\n')) {
          // Preserve token separator when a comment separated two identifiers (e.g. `return/*c*/foo`)
          out += ' ';
        }
        continue;
      }

      const hadLineBreak = sawLineBreak;
      sawLineBreak = false;

      // Strings (handling Windows CRLF line continuations `\\\r\n`)
      if (ch === "'" || ch === '"') {
        const q = ch;
        const start = i++;
        while (i < len) {
          if (source[i] === '\\' && i + 1 < len) {
            if (source[i + 1] === '\r' && source[i + 2] === '\n') {
              i += 3;
            } else {
              i += 2;
            }
            continue;
          }
          if (source[i] === q || source[i] === '\n' || source[i] === '\r') {
            if (source[i] === q) i++;
            break;
          }
          i++;
        }
        out += source.slice(start, i);
        lastTok = { type: 'string', value: q };
        prevWasFor = false;
        prevAsyncExprStart = false;
        atLineStart = false;
        continue;
      }

      // Template literals
      if (ch === '`') {
        prevWasFor = false;
        prevAsyncExprStart = false;
        scanTemplateLiteral();
        continue;
      }

      // Regex literals
      if (ch === '/' && canPrecedeRegex(lastTok)) {
        const start = i++;
        let inClass = false;
        while (i < len) {
          const c = source[i];
          if (c === '\\' && i + 1 < len) {
            i += 2;
            continue;
          }
          if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) {
            i++;
            while (i < len && /[a-z]/i.test(source[i])) i++;
            break;
          } else if (isJsLineTerminator(c)) {
            break;
          }
          i++;
        }
        out += source.slice(start, i);
        lastTok = { type: 'regex', value: '/' };
        prevWasFor = false;
        prevAsyncExprStart = false;
        atLineStart = false;
        continue;
      }

      // Template interpolation closing brace
      if (stopAtTemplateBrace) {
        if (ch === '{') {
          braceDepth++;
        } else if (ch === '}') {
          if (braceDepth === 0) {
            out += '}';
            i++;
            return;
          }
          braceDepth--;
        }
      }

      // Identifiers (ASCII + full Unicode ID_Start / ID_Continue + `\uXXXX` / `\u{X...}` escapes)
      const idStartLen = identStartLenAt(source, i);
      if (idStartLen > 0) {
        const start = i;
        i += idStartLen;
        while (i < len) {
          const step = identContinueLenAt(source, i);
          if (step === 0) break;
          i += step;
        }
        const word = source.slice(start, i);
        out += word;
        const isPropAccess =
          lastTok?.type === 'punct' &&
          (lastTok.value === '.' || lastTok.value === '?.' || lastTok.value === '#');
        const topFrame = delimStack[delimStack.length - 1];
        const isForOfKeyword =
          !isPropAccess &&
          word === 'of' &&
          Boolean(topFrame.kind === '(' && topFrame.isForHeader && !topFrame.sawSemi && isForOfLhsPrev(lastTok));
        if (!isPropAccess && word === 'for') {
          prevWasFor = true;
        } else if (!isPropAccess && word === 'await' && prevWasFor) {
          prevWasFor = true;
        } else {
          prevWasFor = false;
        }
        if (!isPropAccess && word === 'async') {
          prevAsyncExprStart = isExprBeforeFnOrClass(lastTok, stopAtTemplateBrace, topFrame);
        } else if (!isPropAccess && word === 'function') {
          const isFnExpr =
            lastTok?.type === 'ident' && !lastTok.isPropAccess && lastTok.value === 'async' && !hadLineBreak
              ? prevAsyncExprStart
              : isExprBeforeFnOrClass(lastTok, stopAtTemplateBrace, topFrame);
          if (isFnExpr) {
            topFrame.pendingHeader = { kind: 'function', sawParen: false };
          }
          prevAsyncExprStart = false;
        } else if (!isPropAccess && word === 'class') {
          if (isExprBeforeFnOrClass(lastTok, stopAtTemplateBrace, topFrame)) {
            topFrame.pendingHeader = { kind: 'class', sawParen: false };
          }
          prevAsyncExprStart = false;
        } else {
          prevAsyncExprStart = false;
        }
        lastTok = { type: 'ident', value: word, isPropAccess, isForOfKeyword };
        atLineStart = false;
        continue;
      }

      // Numbers
      if (ch >= '0' && ch <= '9') {
        const start = i++;
        while (i < len && /[0-9a-zA-Z_.]/.test(source[i])) i++;
        const num = source.slice(start, i);
        out += num;
        lastTok = { type: 'num', value: num };
        prevWasFor = false;
        prevAsyncExprStart = false;
        atLineStart = false;
        continue;
      }

      // Multi-character punctuators (`?.`, `=>`, `++`, `--`, `...`, etc.)
      let matchedMulti = '';
      for (let m = 0; m < MULTI_PUNCTS.length; m++) {
        const cand = MULTI_PUNCTS[m];
        if (source.startsWith(cand, i)) {
          // ECMAScript §12.7: `?.` followed by a DecimalDigit is ternary `?` + numeric `.5`, not optional chaining
          if (cand === '?.' && i + 2 < len && source[i + 2] >= '0' && source[i + 2] <= '9') {
            continue;
          }
          matchedMulti = cand;
          break;
        }
      }
      if (matchedMulti) {
        out += matchedMulti;
        lastTok = { type: 'punct', value: matchedMulti };
        prevWasFor = false;
        prevAsyncExprStart = false;
        atLineStart = false;
        i += matchedMulti.length;
        continue;
      }

      out += ch;
      prevAsyncExprStart = false;
      if (ch === '(') {
        const isControl =
          prevWasFor ||
          (lastTok?.type === 'ident' && !lastTok.isPropAccess && CONTROL_PAREN_WORDS.has(lastTok.value));
        delimStack.push({
          kind: '(',
          isBlock: false,
          closeIsBlock: false,
          isControl,
          isForHeader: prevWasFor,
          sawSemi: false,
          ternaryDepth: 0,
          pendingHeader: null,
        });
        prevWasFor = false;
        lastTok = { type: 'punct', value: '(' };
      } else if (ch === ')') {
        const frame = popDelim(delimStack, '(');
        const parentFrame = delimStack[delimStack.length - 1];
        if (parentFrame?.pendingHeader?.kind === 'function' && !parentFrame.pendingHeader.sawParen) {
          parentFrame.pendingHeader.sawParen = true;
        }
        prevWasFor = false;
        lastTok = { type: 'punct', value: ')', parenWasControl: Boolean(frame?.isControl) };
      } else if (ch === '[') {
        delimStack.push({
          kind: '[',
          isBlock: false,
          closeIsBlock: false,
          isControl: false,
          isForHeader: false,
          sawSemi: false,
          ternaryDepth: 0,
          pendingHeader: null,
        });
        prevWasFor = false;
        lastTok = { type: 'punct', value: '[' };
      } else if (ch === ']') {
        popDelim(delimStack, '[');
        prevWasFor = false;
        lastTok = { type: 'punct', value: ']' };
      } else if (ch === '{') {
        const topFrame = delimStack[delimStack.length - 1];
        let isExprBody = false;
        const ph = topFrame.pendingHeader;
        if (ph) {
          const prevIsNonBodyPunct = lastTok?.type === 'punct' && NON_BODY_PREV_PUNCT.has(lastTok.value);
          if (ph.kind === 'function' && ph.sawParen && !prevIsNonBodyPunct) {
            isExprBody = true;
            topFrame.pendingHeader = null;
          } else if (ph.kind === 'class' && !prevIsNonBodyPunct) {
            isExprBody = true;
            topFrame.pendingHeader = null;
          }
        }
        const isBlock =
          (!lastTok && !stopAtTemplateBrace) ||
          (lastTok &&
            lastTok.type === 'punct' &&
            (lastTok.value === ')' ||
              lastTok.value === '=>' ||
              lastTok.value === ';' ||
              lastTok.value === '}' ||
              (lastTok.value === ':' && Boolean(lastTok.isStatementColon)) ||
              (lastTok.value === '{' && topFrame.isBlock))) ||
          (lastTok &&
            lastTok.type === 'ident' &&
            !lastTok.isPropAccess &&
            (lastTok.value === 'else' ||
              lastTok.value === 'do' ||
              (!lastTok.isForOfKeyword && !REGEX_PREV_KEYWORDS.has(lastTok.value))));
        delimStack.push({
          kind: '{',
          isBlock: isExprBody ? true : Boolean(isBlock),
          closeIsBlock: isExprBody ? false : Boolean(isBlock),
          isControl: false,
          isForHeader: false,
          sawSemi: false,
          ternaryDepth: 0,
          pendingHeader: null,
        });
        prevWasFor = false;
        lastTok = { type: 'punct', value: '{' };
      } else if (ch === '}') {
        const frame = popDelim(delimStack, '{');
        const braceWasBlock = frame ? frame.closeIsBlock : true;
        prevWasFor = false;
        lastTok = { type: 'punct', value: '}', braceWasBlock };
      } else if (ch === '?') {
        delimStack[delimStack.length - 1].ternaryDepth++;
        prevWasFor = false;
        lastTok = { type: 'punct', value: '?' };
      } else if (ch === ':') {
        const topFrame = delimStack[delimStack.length - 1];
        if (
          topFrame.pendingHeader &&
          lastTok?.type === 'ident' &&
          !lastTok.isPropAccess &&
          ((topFrame.pendingHeader.kind === 'class' && lastTok.value === 'class') ||
            (topFrame.pendingHeader.kind === 'function' && !topFrame.pendingHeader.sawParen && lastTok.value === 'function'))
        ) {
          topFrame.pendingHeader = null;
        }
        let isStatementColon = false;
        if (topFrame.ternaryDepth > 0) {
          topFrame.ternaryDepth--;
        } else if (topFrame.isBlock) {
          isStatementColon = true;
        }
        prevWasFor = false;
        lastTok = { type: 'punct', value: ':', isStatementColon };
      } else if (ch === '!') {
        const isPostfixBang = !hadLineBreak && !canPrecedeRegex(lastTok);
        prevWasFor = false;
        lastTok = { type: 'punct', value: '!', isPostfixBang };
      } else {
        const topFrame = delimStack[delimStack.length - 1];
        if (ch === ';') {
          topFrame.ternaryDepth = 0;
          topFrame.pendingHeader = null;
          if (topFrame.kind === '(' && topFrame.isForHeader) {
            topFrame.sawSemi = true;
          }
        } else if (
          ch === ',' &&
          topFrame.pendingHeader &&
          lastTok?.type === 'ident' &&
          !lastTok.isPropAccess &&
          ((topFrame.pendingHeader.kind === 'class' && lastTok.value === 'class') ||
            (topFrame.pendingHeader.kind === 'function' && !topFrame.pendingHeader.sawParen && lastTok.value === 'function'))
        ) {
          topFrame.pendingHeader = null;
        }
        prevWasFor = false;
        lastTok = { type: 'punct', value: ch };
      }
      atLineStart = false;
      i++;
    }
  }

  scanBlock(false);
  return out.trim() + '\n';
}
