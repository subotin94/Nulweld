// @ts-check
/**
 * Safe zero-dependency CSS and JavaScript minifiers for `@nulweld/cli` production builds.
 * Preserves strings, template literals, regex literals, ASI newline boundaries,
 * `calc()` / `color-mix()` spacing, and `/*!` license comments.
 */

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
        while (i < len) {
          if (source[i] === '\\' && i + 1 < len) {
            i += 2;
            continue;
          }
          if (source[i] === ')') {
            i++;
            break;
          }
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

const CONTROL_PAREN_WORDS = new Set(['if', 'while', 'for', 'with']);

const MULTI_PUNCTS = [
  '>>>=', '===', '!==', '>>>', '<<=', '>>=', '**=', '&&=', '||=', '??=', '...',
  '=>', '<=', '>=', '==', '!=', '&&', '||', '??', '?.', '++', '--',
  '<<', '>>', '**', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
];

const ID_START_RE = /^[\p{ID_Start}$_]/u;
const ID_CONTINUE_RE = /^[\p{ID_Continue}$\u200C\u200D]/u;

/**
 * Return UTF-16 code unit length (1 or 2) if `str` at `idx` starts a JS identifier, else 0.
 * @param {string} str
 * @param {number} idx
 * @returns {number}
 */
function identStartLenAt(str, idx) {
  const code = str.charCodeAt(idx);
  if (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  ) {
    return 1;
  }
  if (code < 128) return 0;
  const cp = str.codePointAt(idx);
  if (cp === undefined) return 0;
  return ID_START_RE.test(String.fromCodePoint(cp)) ? (cp > 0xffff ? 2 : 1) : 0;
}

/**
 * Return UTF-16 code unit length (1 or 2) if `str` at `idx` continues a JS identifier, else 0.
 * @param {string} str
 * @param {number} idx
 * @returns {number}
 */
function identContinueLenAt(str, idx) {
  const code = str.charCodeAt(idx);
  if (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 36
  ) {
    return 1;
  }
  if (code < 128) return 0;
  const cp = str.codePointAt(idx);
  if (cp === undefined) return 0;
  return ID_CONTINUE_RE.test(String.fromCodePoint(cp)) ? (cp > 0xffff ? 2 : 1) : 0;
}

/**
 * @param {{ type: string, value: string, parenWasControl?: boolean, braceWasBlock?: boolean, isPostfixBang?: boolean, isPropAccess?: boolean, isForOfKeyword?: boolean } | null} prevToken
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
 * @typedef {{ kind: 'root' | '(' | '[' | '{', isBlock: boolean, isControl: boolean, isForHeader: boolean, sawSemi: boolean, ternaryDepth: number }} DelimFrame
 */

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
      { kind: 'root', isBlock: !stopAtTemplateBrace, isControl: false, isForHeader: false, sawSemi: false, ternaryDepth: 0 },
    ];
    let prevWasFor = false;
    let sawLineBreak = false;

    while (i < len) {
      const ch = source[i];
      const next = i + 1 < len ? source[i + 1] : '';

      // Horizontal whitespace
      if (ch === ' ' || ch === '\t' || ch === '\r') {
        if (ch === '\r') sawLineBreak = true;
        if (atLineStart) {
          i++;
          continue;
        }
        // Collapse consecutive spaces/tabs into one space
        while (i < len && (source[i] === ' ' || source[i] === '\t' || source[i] === '\r')) {
          if (source[i] === '\r') sawLineBreak = true;
          i++;
        }
        // Omit trailing spaces before newline or line comment
        if (i < len && source[i] !== '\n' && !(source[i] === '/' && source[i + 1] === '/')) {
          out += ' ';
        }
        continue;
      }

      // Newlines (preserved for ASI safety; blank lines collapsed)
      if (ch === '\n') {
        sawLineBreak = true;
        i++;
        while (i < len && (source[i] === '\n' || source[i] === '\r' || source[i] === ' ' || source[i] === '\t')) {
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
        while (i < len && source[i] !== '\n') i++;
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
          if (source[i] === '\n') hadNewline = true;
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
          if (source[i] === q || source[i] === '\n') {
            if (source[i] === q) i++;
            break;
          }
          i++;
        }
        out += source.slice(start, i);
        lastTok = { type: 'string', value: q };
        prevWasFor = false;
        atLineStart = false;
        continue;
      }

      // Template literals
      if (ch === '`') {
        prevWasFor = false;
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
          } else if (c === '\n') {
            break;
          }
          i++;
        }
        out += source.slice(start, i);
        lastTok = { type: 'regex', value: '/' };
        prevWasFor = false;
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

      // Identifiers (ASCII + full Unicode ID_Start / ID_Continue)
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
        atLineStart = false;
        continue;
      }

      // Multi-character punctuators (`?.`, `=>`, `++`, `--`, `...`, etc.)
      let matchedMulti = '';
      for (let m = 0; m < MULTI_PUNCTS.length; m++) {
        if (source.startsWith(MULTI_PUNCTS[m], i)) {
          matchedMulti = MULTI_PUNCTS[m];
          break;
        }
      }
      if (matchedMulti) {
        out += matchedMulti;
        lastTok = { type: 'punct', value: matchedMulti };
        prevWasFor = false;
        atLineStart = false;
        i += matchedMulti.length;
        continue;
      }

      out += ch;
      if (ch === '(') {
        const isControl =
          prevWasFor ||
          (lastTok?.type === 'ident' && !lastTok.isPropAccess && CONTROL_PAREN_WORDS.has(lastTok.value));
        delimStack.push({
          kind: '(',
          isBlock: false,
          isControl,
          isForHeader: prevWasFor,
          sawSemi: false,
          ternaryDepth: 0,
        });
        prevWasFor = false;
        lastTok = { type: 'punct', value: '(' };
      } else if (ch === ')') {
        const frame = popDelim(delimStack, '(');
        prevWasFor = false;
        lastTok = { type: 'punct', value: ')', parenWasControl: Boolean(frame?.isControl) };
      } else if (ch === '[') {
        delimStack.push({
          kind: '[',
          isBlock: false,
          isControl: false,
          isForHeader: false,
          sawSemi: false,
          ternaryDepth: 0,
        });
        prevWasFor = false;
        lastTok = { type: 'punct', value: '[' };
      } else if (ch === ']') {
        popDelim(delimStack, '[');
        prevWasFor = false;
        lastTok = { type: 'punct', value: ']' };
      } else if (ch === '{') {
        const topFrame = delimStack[delimStack.length - 1];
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
          isBlock: Boolean(isBlock),
          isControl: false,
          isForHeader: false,
          sawSemi: false,
          ternaryDepth: 0,
        });
        prevWasFor = false;
        lastTok = { type: 'punct', value: '{' };
      } else if (ch === '}') {
        const frame = popDelim(delimStack, '{');
        const braceWasBlock = frame ? frame.isBlock : true;
        prevWasFor = false;
        lastTok = { type: 'punct', value: '}', braceWasBlock };
      } else if (ch === '?') {
        delimStack[delimStack.length - 1].ternaryDepth++;
        prevWasFor = false;
        lastTok = { type: 'punct', value: '?' };
      } else if (ch === ':') {
        const topFrame = delimStack[delimStack.length - 1];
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
        if (ch === ';') {
          const topFrame = delimStack[delimStack.length - 1];
          topFrame.ternaryDepth = 0;
          if (topFrame.kind === '(' && topFrame.isForHeader) {
            topFrame.sawSemi = true;
          }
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
