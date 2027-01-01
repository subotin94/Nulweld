/**
 * Lightweight zero-dependency JS/TS tokenizer, import/require specifier parser,
 * asset string extractor, and span-safe text rewriter for `@nulweld/cli`.
 */

const REGEX_BEFORE_PUNCT = new Set([
  '(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>',
  '=>', '&&', '||', '??', '==', '!=', '===', '!==', '<=', '>=', '<<', '>>', '>>>', '**',
  '+=', '-=', '*=', '/=', '%=', '**=', '&&=', '||=', '??=', '&=', '|=', '^=', '<<=', '>>=', '>>>=',
  '...',
]);

const REGEX_BEFORE_IDENT = new Set([
  'return', 'throw', 'case', 'default', 'in', 'typeof', 'void', 'delete', 'new', 'await', 'yield', 'else', 'do', 'instanceof',
]);

const EXPR_BEFORE_FN_CLASS_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'typeof', 'void', 'delete', 'new', 'await', 'yield', 'instanceof',
]);

const NON_BODY_PREV_PUNCT = new Set([':', '|', '&', '<', ',', '=', '=>', '?']);

const CONTROL_PAREN_WORDS = new Set(['if', 'while', 'for', 'with']);

const MULTI_PUNCT_BY_FIRST_CHAR = Object.assign(Object.create(null), {
  '>': ['>>>=', '>>>', '>>=', '>=', '>>'],
  '<': ['<<=', '<=', '<<'],
  '=': ['===', '=>', '=='],
  '!': ['!==', '!='],
  '&': ['&&=', '&&', '&='],
  '|': ['||=', '||', '|='],
  '?': ['??=', '??', '?.'],
  '*': ['**=', '**', '*='],
  '+': ['++', '+='],
  '-': ['--', '-='],
  '.': ['...'],
  '/': ['/='],
  '%': ['%='],
  '^': ['^='],
});

const ID_START_RE = /^[\p{ID_Start}$_]/u;
const ID_CONTINUE_RE = /^[\p{ID_Continue}$\u200C\u200D]/u;
const JS_WHITESPACE_RE = /[\s\ufeff]/;

/** @param {string} ch */
function isJsLineTerminator(ch) {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
}

/** @param {string} ch */
function isJsWhitespace(ch) {
  if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
    return true;
  }
  const code = ch.charCodeAt(0);
  if (code < 128) return false;
  return JS_WHITESPACE_RE.test(ch);
}

function isHexCode(c) {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

/** @param {number} c */
export function isIdentStartCode(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

/** @param {number} c */
export function isIdentPartCode(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36;
}

/** @param {number} cp */
export function isIdentStartCodePoint(cp) {
  if (cp < 128) return isIdentStartCode(cp);
  return ID_START_RE.test(String.fromCodePoint(cp));
}

/** @param {number} cp */
export function isIdentPartCodePoint(cp) {
  if (cp < 128) return isIdentPartCode(cp);
  return ID_CONTINUE_RE.test(String.fromCodePoint(cp));
}

/**
 * @param {string} source
 * @param {number} pos
 * @returns {{ cp: number, char: string, nextIndex: number } | null}
 */
export function decodeIdentUnicodeEscapeAt(source, pos) {
  const len = source.length;
  if (source[pos] !== '\\' || source[pos + 1] !== 'u') return null;
  if (source[pos + 2] === '{') {
    let p = pos + 3;
    const hexStart = p;
    while (p < len && isHexCode(source.charCodeAt(p))) p++;
    if (p === hexStart || p >= len || source[p] !== '}') return null;
    let sigStart = hexStart;
    while (sigStart < p && source[sigStart] === '0') sigStart++;
    if (p - sigStart > 6) return null;
    const cp = sigStart === p ? 0 : parseInt(source.slice(sigStart, p), 16);
    if (cp > 0x10ffff) return null;
    return { cp, char: String.fromCodePoint(cp), nextIndex: p + 1 };
  }
  if (pos + 6 > len) return null;
  if (
    !isHexCode(source.charCodeAt(pos + 2)) ||
    !isHexCode(source.charCodeAt(pos + 3)) ||
    !isHexCode(source.charCodeAt(pos + 4)) ||
    !isHexCode(source.charCodeAt(pos + 5))
  ) {
    return null;
  }
  const cp = parseInt(source.slice(pos + 2, pos + 6), 16);
  return { cp, char: String.fromCharCode(cp), nextIndex: pos + 6 };
}

function popDelim(stack, kind) {
  if (stack.length <= 1) return null;
  if (stack[stack.length - 1].kind === kind) {
    return stack.pop();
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

function isDigitCode(c) {
  return c >= 48 && c <= 57;
}

function isNumberPartCode(c) {
  return (
    (c >= 48 && c <= 57) ||
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 ||
    c === 46
  );
}

function isAsciiLetterCode(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isForOfLhsPrev(prevToken) {
  if (!prevToken) return false;
  if (prevToken.type === 'ident') {
    return prevToken.value !== 'const' && prevToken.value !== 'let' && prevToken.value !== 'var';
  }
  return prevToken.type === 'punct' && (prevToken.value === ']' || prevToken.value === '}');
}

function isExprBeforeFnOrClass(prevTok, stopAtCloseBrace, topFrame) {
  if (!prevTok) return Boolean(stopAtCloseBrace);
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
    return Boolean(prevToken.isForOfKeyword) || REGEX_BEFORE_IDENT.has(prevToken.value);
  }
  return false;
}

function decodeJsEscapeAt(source, backslashPos) {
  const len = source.length;
  const next = source[backslashPos + 1];
  if (next === undefined) {
    return { decoded: '', nextIndex: backslashPos + 1, lineDelta: 0 };
  }
  // Line continuations: \\\r\n, \\\n, \\\r, \\\u2028, \\\u2029
  if (next === '\r') {
    const consume = source[backslashPos + 2] === '\n' ? 3 : 2;
    return { decoded: '', nextIndex: backslashPos + consume, lineDelta: 1 };
  }
  if (next === '\n' || next === '\u2028' || next === '\u2029') {
    return { decoded: '', nextIndex: backslashPos + 2, lineDelta: 1 };
  }
  switch (next) {
    case 'n': return { decoded: '\n', nextIndex: backslashPos + 2, lineDelta: 0 };
    case 'r': return { decoded: '\r', nextIndex: backslashPos + 2, lineDelta: 0 };
    case 't': return { decoded: '\t', nextIndex: backslashPos + 2, lineDelta: 0 };
    case 'b': return { decoded: '\b', nextIndex: backslashPos + 2, lineDelta: 0 };
    case 'f': return { decoded: '\f', nextIndex: backslashPos + 2, lineDelta: 0 };
    case 'v': return { decoded: '\v', nextIndex: backslashPos + 2, lineDelta: 0 };
    case '0': {
      const after = source[backslashPos + 2];
      if (!after || after < '0' || after > '7') {
        return { decoded: '\0', nextIndex: backslashPos + 2, lineDelta: 0 };
      }
      break;
    }
    case '\\': return { decoded: '\\', nextIndex: backslashPos + 2, lineDelta: 0 };
    case "'": return { decoded: "'", nextIndex: backslashPos + 2, lineDelta: 0 };
    case '"': return { decoded: '"', nextIndex: backslashPos + 2, lineDelta: 0 };
    case '`': return { decoded: '`', nextIndex: backslashPos + 2, lineDelta: 0 };
    case 'x': {
      const hex = source.slice(backslashPos + 2, backslashPos + 4);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        return { decoded: String.fromCharCode(parseInt(hex, 16)), nextIndex: backslashPos + 4, lineDelta: 0 };
      }
      return { decoded: 'x', nextIndex: backslashPos + 2, lineDelta: 0 };
    }
    case 'u': {
      if (source[backslashPos + 2] === '{') {
        const closeBrace = source.indexOf('}', backslashPos + 3);
        if (closeBrace !== -1) {
          const hex = source.slice(backslashPos + 3, closeBrace);
          if (/^[0-9a-fA-F]+$/.test(hex)) {
            const cp = parseInt(hex, 16);
            if (cp >= 0 && cp <= 0x10ffff) {
              return { decoded: String.fromCodePoint(cp), nextIndex: closeBrace + 1, lineDelta: 0 };
            }
          }
        }
      } else {
        const hex = source.slice(backslashPos + 2, backslashPos + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          return { decoded: String.fromCharCode(parseInt(hex, 16)), nextIndex: backslashPos + 6, lineDelta: 0 };
        }
      }
      return { decoded: 'u', nextIndex: backslashPos + 2, lineDelta: 0 };
    }
    default:
      break;
  }
  // Legacy octal escape (e.g. \156 -> 'n')
  if (next >= '0' && next <= '7') {
    let end = backslashPos + 2;
    const maxEnd = Math.min(len, backslashPos + (next <= '3' ? 4 : 3));
    while (end < maxEnd && source[end] >= '0' && source[end] <= '7') end++;
    const oct = source.slice(backslashPos + 1, end);
    return { decoded: String.fromCharCode(parseInt(oct, 8)), nextIndex: end, lineDelta: 0 };
  }
  return { decoded: next, nextIndex: backslashPos + 2, lineDelta: 0 };
}

export function tokenizeJS(source) {
  const tokens = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let prevWasFor = false;
  let lastToken = null;

  function pushToken(tok) {
    tokens.push(tok);
    lastToken = tok;
    return tok;
  }

  function scanTemplate() {
    i++; // skip opening backtick
    let staticValue = '';
    let firstQuasi = '';
    let hasExpressions = false;
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        const esc = decodeJsEscapeAt(source, i);
        line += esc.lineDelta;
        if (!hasExpressions) {
          staticValue += esc.decoded;
          firstQuasi += esc.decoded;
        }
        i = esc.nextIndex;
        continue;
      }
      if (ch === '`') {
        i++;
        return { staticValue, hasExpressions, firstQuasi };
      }
      if (ch === '$' && source[i + 1] === '{') {
        hasExpressions = true;
        i += 2;
        scanCode(true);
        continue;
      }
      if (ch === '\r') {
        line++;
        if (!hasExpressions) {
          staticValue += '\n';
          firstQuasi += '\n';
        }
        i += source[i + 1] === '\n' ? 2 : 1;
        continue;
      }
      if (ch === '\n' || ch === '\u2028' || ch === '\u2029') {
        line++;
      }
      if (!hasExpressions) {
        staticValue += ch;
        firstQuasi += ch;
      }
      i++;
    }
    return { staticValue, hasExpressions, firstQuasi };
  }

  function scanCode(stopAtCloseBrace) {
    if (stopAtCloseBrace) {
      lastToken = null;
      prevWasFor = false;
    }
    let braceDepth = 0;
    let sawLineBreak = false;
    let prevAsyncExprStart = false;
    const delimStack = [
      {
        kind: 'root',
        isBlock: !stopAtCloseBrace,
        closeIsBlock: !stopAtCloseBrace,
        isControl: false,
        isForHeader: false,
        sawSemi: false,
        ternaryDepth: 0,
        pendingHeader: null,
      },
    ];
    while (i < len) {
      const ch = source[i];

      if (isJsWhitespace(ch)) {
        if (ch === '\r') {
          line++;
          sawLineBreak = true;
          i += source[i + 1] === '\n' ? 2 : 1;
        } else if (ch === '\n' || ch === '\u2028' || ch === '\u2029') {
          line++;
          sawLineBreak = true;
          i++;
        } else {
          i++;
        }
        continue;
      }

      if (ch === '/' && source[i + 1] === '/') {
        i += 2;
        while (i < len && !isJsLineTerminator(source[i])) i++;
        continue;
      }

      if (i === 0 && ch === '#' && source[i + 1] === '!') {
        while (i < len && !isJsLineTerminator(source[i])) i++;
        continue;
      }

      if (ch === '/' && source[i + 1] === '*') {
        i += 2;
        while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
          const c = source[i];
          if (c === '\r') {
            line++;
            sawLineBreak = true;
            i += source[i + 1] === '\n' ? 2 : 1;
            continue;
          }
          if (c === '\n' || c === '\u2028' || c === '\u2029') {
            line++;
            sawLineBreak = true;
          }
          i++;
        }
        if (i < len) i += 2;
        continue;
      }

      const hadLineBreak = sawLineBreak;
      sawLineBreak = false;

      if (ch === '\'' || ch === '"') {
        const quote = ch;
        const start = i;
        const startLine = line;
        i++;
        const contentStart = i;
        let value = '';
        let hasEscape = false;
        while (i < len) {
          const sc = source[i];
          if (sc === quote) break;
          if (sc === '\\') {
            if (!hasEscape) {
              value = source.slice(contentStart, i);
              hasEscape = true;
            }
            const esc = decodeJsEscapeAt(source, i);
            line += esc.lineDelta;
            value += esc.decoded;
            i = esc.nextIndex;
            continue;
          }
          if (sc === '\n' || sc === '\r') {
            break;
          }
          if (sc === '\u2028' || sc === '\u2029') {
            line++;
          }
          if (hasEscape) value += sc;
          i++;
        }
        if (!hasEscape) {
          value = source.slice(contentStart, i);
        }
        if (source[i] === quote) i++;
        prevWasFor = false;
        prevAsyncExprStart = false;
        pushToken({ type: 'string', value, quote, start, end: i, line: startLine });
        continue;
      }

      if (ch === '`') {
        const start = i;
        const startLine = line;
        const tplTok = {
          type: 'template',
          value: '',
          hasExpressions: false,
          firstQuasi: '',
          quote: '`',
          start,
          end: i,
          line: startLine,
          endTokenIndex: tokens.length + 1,
        };
        pushToken(tplTok);
        prevWasFor = false;
        prevAsyncExprStart = false;
        const tplInfo = scanTemplate();
        tplTok.value = tplInfo.hasExpressions ? '' : tplInfo.staticValue;
        tplTok.hasExpressions = tplInfo.hasExpressions;
        tplTok.firstQuasi = tplInfo.firstQuasi;
        tplTok.end = i;
        tplTok.endTokenIndex = tokens.length;
        lastToken = tplTok;
        prevWasFor = false;
        prevAsyncExprStart = false;
        continue;
      }

      if (ch === '/' && canPrecedeRegex(lastToken)) {
        const start = i;
        const startLine = line;
        i++;
        let inClass = false;
        while (i < len) {
          const c = source[i];
          if (c === '\\') {
            if (i + 1 < len && isJsLineTerminator(source[i + 1])) {
              i++;
              break;
            }
            i += 2;
            continue;
          }
          if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) {
            i++;
            while (i < len && isAsciiLetterCode(source.charCodeAt(i))) i++;
            break;
          } else if (isJsLineTerminator(c)) {
            break;
          }
          i++;
        }
        prevWasFor = false;
        prevAsyncExprStart = false;
        pushToken({ type: 'regex', value: '', start, end: i, line: startLine });
        continue;
      }

      if (stopAtCloseBrace) {
        if (ch === '{') {
          braceDepth++;
        } else if (ch === '}') {
          if (braceDepth === 0) {
            i++;
            return;
          }
          braceDepth--;
        }
      }

      const code = ch.charCodeAt(0);
      let identStartMatch = null;
      if (isIdentStartCode(code)) {
        identStartMatch = { nextIndex: i + 1, decoded: null };
      } else if (ch === '\\' && source[i + 1] === 'u') {
        const esc = decodeIdentUnicodeEscapeAt(source, i);
        if (esc && isIdentStartCodePoint(esc.cp)) {
          identStartMatch = { nextIndex: esc.nextIndex, decoded: esc.char };
        }
      } else if (code >= 128) {
        const cp = source.codePointAt(i);
        if (cp !== undefined && isIdentStartCodePoint(cp)) {
          identStartMatch = { nextIndex: i + (cp > 0xffff ? 2 : 1), decoded: null };
        }
      }

      if (identStartMatch) {
        const start = i;
        let word = identStartMatch.decoded ?? '';
        let hasEscape = identStartMatch.decoded !== null;
        i = identStartMatch.nextIndex;
        while (i < len) {
          const c = source.charCodeAt(i);
          if (isIdentPartCode(c)) {
            if (hasEscape) word += source[i];
            i++;
            continue;
          }
          if (c === 92 && source[i + 1] === 'u') {
            const esc = decodeIdentUnicodeEscapeAt(source, i);
            if (esc && isIdentPartCodePoint(esc.cp)) {
              if (!hasEscape) {
                word = source.slice(start, i);
                hasEscape = true;
              }
              word += esc.char;
              i = esc.nextIndex;
              continue;
            }
            break;
          }
          if (c >= 128) {
            const cp = source.codePointAt(i);
            if (cp !== undefined && isIdentPartCodePoint(cp)) {
              const step = cp > 0xffff ? 2 : 1;
              if (hasEscape) word += source.slice(i, i + step);
              i += step;
              continue;
            }
          }
          break;
        }
        if (!hasEscape) {
          word = source.slice(start, i);
        }
        const prevTok = lastToken;
        const isPropAccess = prevTok?.type === 'punct' && (prevTok.value === '.' || prevTok.value === '?.');
        const topFrame = delimStack[delimStack.length - 1];
        const isForOfKeyword =
          !isPropAccess &&
          word === 'of' &&
          Boolean(topFrame.kind === '(' && topFrame.isForHeader && !topFrame.sawSemi && isForOfLhsPrev(prevTok));
        if (!isPropAccess && word === 'for') {
          prevWasFor = true;
        } else if (!isPropAccess && word === 'await' && prevWasFor) {
          prevWasFor = true;
        } else {
          prevWasFor = false;
        }
        if (!isPropAccess && word === 'async') {
          prevAsyncExprStart = isExprBeforeFnOrClass(prevTok, stopAtCloseBrace, topFrame);
        } else if (!isPropAccess && word === 'function') {
          const isFnExpr =
            prevTok?.type === 'ident' && !prevTok.isPropAccess && prevTok.value === 'async' && !hadLineBreak
              ? prevAsyncExprStart
              : isExprBeforeFnOrClass(prevTok, stopAtCloseBrace, topFrame);
          if (isFnExpr) {
            topFrame.pendingHeader = { kind: 'function', sawParen: false };
          }
          prevAsyncExprStart = false;
        } else if (!isPropAccess && word === 'class') {
          if (isExprBeforeFnOrClass(prevTok, stopAtCloseBrace, topFrame)) {
            topFrame.pendingHeader = { kind: 'class', sawParen: false };
          }
          prevAsyncExprStart = false;
        } else {
          prevAsyncExprStart = false;
        }
        pushToken({ type: 'ident', value: word, isPropAccess, isForOfKeyword, start, end: i, line });
        continue;
      }

      if (isDigitCode(code)) {
        const start = i;
        i++;
        while (i < len && isNumberPartCode(source.charCodeAt(i))) i++;
        prevWasFor = false;
        prevAsyncExprStart = false;
        pushToken({ type: 'number', value: source.slice(start, i), start, end: i, line });
        continue;
      }

      // Multi-character punctuators (`++`, `--`, `=>`, `?.`, etc.) via O(1) first-char dispatch
      const multiCandidates = MULTI_PUNCT_BY_FIRST_CHAR[ch];
      if (multiCandidates) {
        let matchedMulti = '';
        for (let m = 0; m < multiCandidates.length; m++) {
          const cand = multiCandidates[m];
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
          prevWasFor = false;
          prevAsyncExprStart = false;
          pushToken({ type: 'punct', value: matchedMulti, start: i, end: i + matchedMulti.length, line });
          i += matchedMulti.length;
          continue;
        }
      }

      const prevTok = lastToken;
      prevAsyncExprStart = false;
      if (ch === '(') {
        const isControl =
          prevWasFor ||
          (prevTok?.type === 'ident' && !prevTok.isPropAccess && CONTROL_PAREN_WORDS.has(prevTok.value));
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
        pushToken({ type: 'punct', value: '(', start: i, end: i + 1, line });
      } else if (ch === ')') {
        const frame = popDelim(delimStack, '(');
        const parentFrame = delimStack[delimStack.length - 1];
        if (parentFrame?.pendingHeader?.kind === 'function' && !parentFrame.pendingHeader.sawParen) {
          parentFrame.pendingHeader.sawParen = true;
        }
        prevWasFor = false;
        pushToken({ type: 'punct', value: ')', parenWasControl: Boolean(frame?.isControl), start: i, end: i + 1, line });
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
        pushToken({ type: 'punct', value: '[', start: i, end: i + 1, line });
      } else if (ch === ']') {
        popDelim(delimStack, '[');
        prevWasFor = false;
        pushToken({ type: 'punct', value: ']', start: i, end: i + 1, line });
      } else if (ch === '{') {
        const topFrame = delimStack[delimStack.length - 1];
        let isExprBody = false;
        const ph = topFrame.pendingHeader;
        if (ph) {
          const prevIsNonBodyPunct = prevTok?.type === 'punct' && NON_BODY_PREV_PUNCT.has(prevTok.value);
          if (ph.kind === 'function' && ph.sawParen && !prevIsNonBodyPunct) {
            isExprBody = true;
            topFrame.pendingHeader = null;
          } else if (ph.kind === 'class' && !prevIsNonBodyPunct) {
            isExprBody = true;
            topFrame.pendingHeader = null;
          }
        }
        const isBlock =
          (!prevTok && !stopAtCloseBrace) ||
          (prevTok &&
            prevTok.type === 'punct' &&
            (prevTok.value === ')' ||
              prevTok.value === '=>' ||
              prevTok.value === ';' ||
              prevTok.value === '}' ||
              (prevTok.value === ':' && Boolean(prevTok.isStatementColon)) ||
              (prevTok.value === '{' && topFrame.isBlock))) ||
          (prevTok &&
            prevTok.type === 'ident' &&
            !prevTok.isPropAccess &&
            (prevTok.value === 'else' ||
              prevTok.value === 'do' ||
              (!prevTok.isForOfKeyword && !REGEX_BEFORE_IDENT.has(prevTok.value))));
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
        pushToken({ type: 'punct', value: '{', start: i, end: i + 1, line });
      } else if (ch === '}') {
        const frame = popDelim(delimStack, '{');
        const braceWasBlock = frame ? frame.closeIsBlock : true;
        prevWasFor = false;
        pushToken({ type: 'punct', value: '}', braceWasBlock, start: i, end: i + 1, line });
      } else if (ch === '?') {
        delimStack[delimStack.length - 1].ternaryDepth++;
        prevWasFor = false;
        pushToken({ type: 'punct', value: '?', start: i, end: i + 1, line });
      } else if (ch === ':') {
        const topFrame = delimStack[delimStack.length - 1];
        if (
          topFrame.pendingHeader &&
          prevTok?.type === 'ident' &&
          !prevTok.isPropAccess &&
          ((topFrame.pendingHeader.kind === 'class' && prevTok.value === 'class') ||
            (topFrame.pendingHeader.kind === 'function' && !topFrame.pendingHeader.sawParen && prevTok.value === 'function'))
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
        pushToken({ type: 'punct', value: ':', isStatementColon, start: i, end: i + 1, line });
      } else if (ch === '!') {
        const isPostfixBang = !hadLineBreak && !canPrecedeRegex(prevTok);
        prevWasFor = false;
        pushToken({ type: 'punct', value: '!', isPostfixBang, start: i, end: i + 1, line });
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
          prevTok?.type === 'ident' &&
          !prevTok.isPropAccess &&
          ((topFrame.pendingHeader.kind === 'class' && prevTok.value === 'class') ||
            (topFrame.pendingHeader.kind === 'function' && !topFrame.pendingHeader.sawParen && prevTok.value === 'function'))
        ) {
          topFrame.pendingHeader = null;
        }
        prevWasFor = false;
        pushToken({ type: 'punct', value: ch, start: i, end: i + 1, line });
      }
      i++;
    }
  }

  scanCode(false);
  return tokens;
}

/**
 * Extracts a single string or static template argument inside `fn(...)`,
 * unwrapping any balanced wrapping parentheses (e.g. `import(('node:fs'))` or `` import(`node:fs`) ``).
 */
function extractCallArgSpecifier(tokens, openParenIdx) {
  let argIdx = openParenIdx + 1;
  let extraParens = 0;
  while (tokens[argIdx]?.type === 'punct' && tokens[argIdx].value === '(') {
    extraParens++;
    argIdx++;
  }
  const arg = tokens[argIdx];
  if (!arg) return null;

  let closeIdx = arg.type === 'template' && typeof arg.endTokenIndex === 'number'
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
    // Catch interpolated dynamic imports targeting node:, remote URLs, scoped packages, relative paths, or web mounts
    if (arg.firstQuasi && /^(?:node:|https?:|\/\/|@|\.\.?\/|\/(?:packages|libs)\/)/i.test(arg.firstQuasi)) {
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
 * Determines whether every specifier inside a `{ ... }` import/re-export clause
 * is an inline TypeScript `type` specifier (`type Foo`, `type Foo as Bar`, `type "x" as Y`, `type type`).
 * Returns `false` for empty `{}` (side-effect import), `{ type }`, `{ type as t }`, or any mixed clause.
 */
function isAllInlineTypeSpecifiers(tokens, openBraceIdx, closeBraceIdx) {
  if (openBraceIdx < 0 || closeBraceIdx <= openBraceIdx + 1) return false;
  let specifierCount = 0;
  let i = openBraceIdx + 1;

  while (i < closeBraceIdx) {
    if (tokens[i]?.type === 'punct' && tokens[i].value === ',') {
      i++;
      continue;
    }
    const start = i;
    while (i < closeBraceIdx && !(tokens[i]?.type === 'punct' && tokens[i].value === ',')) {
      i++;
    }
    const count = i - start;
    if (count === 0) continue;
    specifierCount++;

    const t0 = tokens[start];
    const t1 = count >= 2 ? tokens[start + 1] : null;
    // Inline `type` modifier requires at least `type <ident|string>`,
    // and must NOT be `{ type as alias }` (3 tokens where t1 is `as`, meaning value named `type`).
    const isInlineType =
      t0?.type === 'ident' &&
      t0.value === 'type' &&
      count >= 2 &&
      (t1?.type === 'ident' || t1?.type === 'string') &&
      !(count === 3 && t1?.type === 'ident' && t1.value === 'as');

    if (!isInlineType) return false;
  }

  return specifierCount > 0;
}

/**
 * Extracts all static, side-effect, re-export, and dynamic import specifiers
 * from JS/TS source without false positives in comments or string literals.
 *
 * Aligns `typeOnly` strictly with Node 24's `stripTypeScriptTypes` / `verbatimModuleSyntax`
 * semantics: only declaration-level `import type ...` and `export type ...` are erased
 * completely (`typeOnly: true`), whereas inline `import { type Foo } from '...'` and
 * `export { type Foo } from '...'` emit live runtime side-effect imports (`import {} from '...'`)
 * and therefore MUST remain `typeOnly: false` (flagged with `inlineTypeOnly: true` for diagnostics).
 */
function extractImportSpecifiersFromTokens(tokens) {
  const results = [];

  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    const prev = idx > 0 ? tokens[idx - 1] : null;
    if (tok.type !== 'ident') continue;
    if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) continue;

    if (tok.value === 'import') {
      const next = tokens[idx + 1];
      if (!next) continue;

      if (next.type === 'punct' && next.value === '.') continue;

      if (next.type === 'string') {
        results.push({
          specifier: next.value,
          start: next.start,
          end: next.end,
          quote: next.quote,
          line: next.line,
          kind: 'side-effect',
        });
        continue;
      }

      if (next.type === 'punct' && next.value === '(') {
        const argSpec = extractCallArgSpecifier(tokens, idx + 1);
        if (argSpec) {
          results.push({
            ...argSpec,
            kind: 'dynamic',
          });
        }
        continue;
      }

      // Static import declarations must begin with an identifier, `{`, or `*`
      // (bail early on `{ import: 1 }`, `class X { import = 1 }`, `export { x as import }`, etc.).
      if (
        !(
          next.type === 'ident' ||
          (next.type === 'punct' && (next.value === '{' || next.value === '*'))
        )
      ) {
        continue;
      }

      // Only treat `import type ...` as type-only when `type` is a TS modifier
      // (`import type { A }`, `import type * as A`, `import type Foo from '...'`),
      // NOT a default binding (`import type from '...'` or `import type, { A } from '...'`).
      const afterType = tokens[idx + 2];
      const isTypeOnly =
        next.type === 'ident' &&
        next.value === 'type' &&
        Boolean(
          afterType &&
            ((afterType.type === 'punct' && (afterType.value === '{' || afterType.value === '*')) ||
              (afterType.type === 'ident' &&
                (afterType.value !== 'from' ||
                  (tokens[idx + 3]?.type === 'ident' && tokens[idx + 3].value === 'from'))))
        );

      let scan = idx + 1;
      let depth = 0;
      let namedOpenIdx = -1;
      let namedCloseIdx = -1;
      while (scan < tokens.length) {
        const t = tokens[scan];
        if (t.type === 'punct' && (t.value === '{' || t.value === '(')) {
          if (depth === 0 && t.value === '{' && scan === idx + 1) {
            namedOpenIdx = scan;
          }
          depth++;
        } else if (t.type === 'punct' && (t.value === '}' || t.value === ')')) {
          if (depth === 0) break;
          depth--;
          if (depth === 0 && t.value === '}' && namedOpenIdx !== -1 && namedCloseIdx === -1) {
            namedCloseIdx = scan;
          }
        } else if (depth === 0 && t.type === 'punct' && (t.value === ';' || t.value === '=' || t.value === ':')) {
          break;
        } else if (depth === 0 && t.type === 'ident' && t.value === 'from') {
          const specTok = tokens[scan + 1];
          if (specTok && specTok.type === 'string') {
            const inlineTypeOnly =
              !isTypeOnly &&
              namedOpenIdx !== -1 &&
              namedCloseIdx !== -1 &&
              isAllInlineTypeSpecifiers(tokens, namedOpenIdx, namedCloseIdx);
            const entry = {
              specifier: specTok.value,
              start: specTok.start,
              end: specTok.end,
              quote: specTok.quote,
              line: specTok.line,
              kind: 'static',
              typeOnly: isTypeOnly,
            };
            if (inlineTypeOnly) entry.inlineTypeOnly = true;
            results.push(entry);
            break;
          }
        }
        scan++;
      }
      continue;
    }

    if (tok.value === 'export') {
      let nextIdx = idx + 1;
      let isTypeOnly = false;
      if (tokens[nextIdx]?.type === 'ident' && tokens[nextIdx].value === 'type') {
        isTypeOnly = true;
        nextIdx++;
      }
      const next = tokens[nextIdx];
      if (!next) continue;
      if (!(next.type === 'punct' && (next.value === '*' || next.value === '{'))) {
        continue;
      }

      if (next.value === '{') {
        // Scan balanced `{ ... }` export clause; ONLY check the immediate next token for `from`
        // so ASI `export { local }\nfrom(...)` never scans into subsequent statements.
        let scan = nextIdx;
        let depth = 0;
        while (scan < tokens.length) {
          const t = tokens[scan];
          if (t.type === 'punct' && t.value === '{') depth++;
          else if (t.type === 'punct' && t.value === '}') {
            depth--;
            if (depth === 0) break;
          }
          scan++;
        }
        if (depth === 0 && tokens[scan + 1]?.type === 'ident' && tokens[scan + 1].value === 'from') {
          const specTok = tokens[scan + 2];
          if (specTok && specTok.type === 'string') {
            const inlineTypeOnly = !isTypeOnly && isAllInlineTypeSpecifiers(tokens, nextIdx, scan);
            const entry = {
              specifier: specTok.value,
              start: specTok.start,
              end: specTok.end,
              quote: specTok.quote,
              line: specTok.line,
              kind: 're-export',
              typeOnly: isTypeOnly,
            };
            if (inlineTypeOnly) entry.inlineTypeOnly = true;
            results.push(entry);
          }
        }
        continue;
      }

      // `export * from '...'` or `export * as ns from '...'`
      let scan = nextIdx + 1;
      if (tokens[scan]?.type === 'ident' && tokens[scan].value === 'as') {
        scan += 2; // skip `as <ident|string>`
      }
      if (tokens[scan]?.type === 'ident' && tokens[scan].value === 'from') {
        const specTok = tokens[scan + 1];
        if (specTok && specTok.type === 'string') {
          results.push({
            specifier: specTok.value,
            start: specTok.start,
            end: specTok.end,
            quote: specTok.quote,
            line: specTok.line,
            kind: 're-export',
            typeOnly: isTypeOnly,
          });
        }
      }
    }
  }

  return results;
}

export function extractImportSpecifiers(source) {
  if (!source.includes('import') && !source.includes('export')) {
    return [];
  }
  return extractImportSpecifiersFromTokens(tokenizeJS(source));
}

function findMatchingParen(tokens, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'punct' && t.value === '(') depth++;
    else if (t.type === 'punct' && t.value === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const GLOBAL_OR_MODULE_REQUIRE_OWNERS = new Set(['globalThis', 'window', 'self', 'global', 'module']);
const TS_TYPE_LHS_PREFIX_WORDS = new Set(['const', 'let', 'var', 'readonly', 'public', 'private', 'protected']);
const MAX_REQUIRE_ALIAS_PASSES = 16;

function getStaticStringTokenValue(tok) {
  if (!tok) return null;
  if (tok.type === 'string') return tok.value;
  if (tok.type === 'template' && !tok.hasExpressions) return tok.value;
  return null;
}

function findMatchingOpenDelim(tokens, closeIdx, openVal, closeVal) {
  let depth = 0;
  for (let i = closeIdx; i >= 0; i--) {
    const t = tokens[i];
    if (t.type === 'punct' && t.value === closeVal) depth++;
    else if (t.type === 'punct' && t.value === openVal) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function matchBracketStaticString(tokens, openBracketIdx) {
  if (tokens[openBracketIdx]?.type !== 'punct' || tokens[openBracketIdx].value !== '[') {
    return null;
  }
  let p = openBracketIdx + 1;
  let extraParens = 0;
  while (tokens[p]?.type === 'punct' && tokens[p].value === '(') {
    extraParens++;
    p++;
  }
  const strTok = tokens[p];
  const value = getStaticStringTokenValue(strTok);
  if (value === null) return null;
  let closeIdx =
    strTok.type === 'template' && typeof strTok.endTokenIndex === 'number'
      ? strTok.endTokenIndex
      : p + 1;
  for (let k = 0; k < extraParens; k++) {
    if (tokens[closeIdx]?.type !== 'punct' || tokens[closeIdx].value !== ')') return null;
    closeIdx++;
  }
  if (tokens[closeIdx]?.type !== 'punct' || tokens[closeIdx].value !== ']') return null;
  return { value, start: openBracketIdx, end: closeIdx };
}

function canPrecedeBracketMemberAccess(tokens, openBracketIdx) {
  if (openBracketIdx <= 0) return false;
  const prev = tokens[openBracketIdx - 1];
  if (!prev) return false;
  if (prev.type === 'punct') {
    return prev.value === ')' || prev.value === ']' || prev.value === '?.';
  }
  if (prev.type === 'ident') {
    return prev.isPropAccess || !REGEX_BEFORE_IDENT.has(prev.value);
  }
  return false;
}

function isGroupingOpenParen(tokens, openIdx) {
  if (openIdx <= 0) return true;
  const prev = tokens[openIdx - 1];
  if (prev.type === 'punct') {
    return prev.value !== ')' && prev.value !== ']' && prev.value !== '?.';
  }
  if (prev.type === 'ident') {
    if (prev.isPropAccess) return false;
    return REGEX_BEFORE_IDENT.has(prev.value);
  }
  return false;
}

function walkBackMemberChain(tokens, startIdx, isBracketAccess) {
  let cur = startIdx;
  if (isBracketAccess) {
    let p = cur - 1;
    if (tokens[p]?.type === 'punct' && tokens[p].value === '?.') p--;
    if (p < 0) return cur;
    const base = tokens[p];
    if (base.type === 'ident') {
      cur = p;
    } else if (base.type === 'punct' && base.value === ')') {
      const openP = findMatchingOpenDelim(tokens, p, '(', ')');
      if (openP === -1) return cur;
      cur = openP;
    } else if (base.type === 'punct' && base.value === ']') {
      const openB = findMatchingOpenDelim(tokens, p, '[', ']');
      if (openB === -1) return cur;
      cur = openB;
    } else {
      return cur;
    }
  }
  while (cur > 0) {
    if (tokens[cur]?.type === 'punct' && tokens[cur].value === '(' && !isGroupingOpenParen(tokens, cur)) {
      let p = cur - 1;
      if (tokens[p]?.type === 'punct' && tokens[p].value === '?.') p--;
      if (p >= 0 && tokens[p].type === 'ident') {
        cur = p;
        continue;
      }
      if (p >= 0 && tokens[p].type === 'punct' && tokens[p].value === ')') {
        const openP = findMatchingOpenDelim(tokens, p, '(', ')');
        if (openP !== -1) {
          cur = openP;
          continue;
        }
      }
      if (p >= 0 && tokens[p].type === 'punct' && tokens[p].value === ']') {
        const openB = findMatchingOpenDelim(tokens, p, '[', ']');
        if (openB !== -1) {
          cur = openB;
          continue;
        }
      }
    }
    if (tokens[cur]?.type === 'punct' && tokens[cur].value === '[' && canPrecedeBracketMemberAccess(tokens, cur)) {
      let p = cur - 1;
      if (tokens[p]?.type === 'punct' && tokens[p].value === '?.') p--;
      if (p >= 0 && tokens[p].type === 'ident') {
        cur = p;
        continue;
      }
      if (p >= 0 && tokens[p].type === 'punct' && tokens[p].value === ')') {
        const openP = findMatchingOpenDelim(tokens, p, '(', ')');
        if (openP !== -1) {
          cur = openP;
          continue;
        }
      }
      if (p >= 0 && tokens[p].type === 'punct' && tokens[p].value === ']') {
        const openB = findMatchingOpenDelim(tokens, p, '[', ']');
        if (openB !== -1) {
          cur = openB;
          continue;
        }
      }
    }
    if (
      cur >= 2 &&
      tokens[cur - 1]?.type === 'punct' &&
      (tokens[cur - 1].value === '.' || tokens[cur - 1].value === '?.')
    ) {
      const prev = tokens[cur - 2];
      if (prev.type === 'ident') {
        cur -= 2;
        continue;
      }
      if (prev.type === 'punct' && prev.value === ')') {
        const openP = findMatchingOpenDelim(tokens, cur - 2, '(', ')');
        if (openP !== -1) {
          cur = openP;
          continue;
        }
      }
      if (prev.type === 'punct' && prev.value === ']') {
        const openB = findMatchingOpenDelim(tokens, cur - 2, '[', ']');
        if (openB !== -1) {
          cur = openB;
          continue;
        }
      }
    }
    break;
  }
  return cur;
}

function unwrapGroupingExpr(tokens, startIdx, endIdx) {
  let s = startIdx;
  let e = endIdx;
  while (tokens[e + 1]?.type === 'punct' && tokens[e + 1].value === ')') {
    const closeIdx = e + 1;
    const openIdx = findMatchingOpenDelim(tokens, closeIdx, '(', ')');
    if (openIdx === -1 || !isGroupingOpenParen(tokens, openIdx)) break;
    if (openIdx === s - 1) {
      s = openIdx;
      e = closeIdx;
      continue;
    }
    if (tokens[s - 1]?.type === 'punct' && tokens[s - 1].value === ',') {
      let d = 0;
      let valid = true;
      for (let k = openIdx + 1; k < s - 1; k++) {
        const tk = tokens[k];
        if (tk.type === 'punct' && (tk.value === '(' || tk.value === '[' || tk.value === '{')) d++;
        else if (tk.type === 'punct' && (tk.value === ')' || tk.value === ']' || tk.value === '}')) {
          d--;
          if (d < 0) {
            valid = false;
            break;
          }
        }
      }
      if (valid && d === 0) {
        s = openIdx;
        e = closeIdx;
        continue;
      }
    }
    break;
  }
  return { start: s, end: e };
}

function extractLhsIdentBeforeAssign(tokens, eqIdx) {
  if (eqIdx < 1 || tokens[eqIdx]?.type !== 'punct' || tokens[eqIdx].value !== '=') {
    return null;
  }
  let lhsIdx = eqIdx - 1;
  let typeDepth = 0;
  let colonIdx = -1;
  while (lhsIdx > 0) {
    const t = tokens[lhsIdx];
    if (t.type === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}' || t.value === '>')) {
      typeDepth++;
      lhsIdx--;
      continue;
    }
    if (t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{' || t.value === '<')) {
      if (typeDepth === 0) break;
      typeDepth--;
      lhsIdx--;
      continue;
    }
    if (typeDepth === 0 && t.type === 'punct' && t.value === ':') {
      colonIdx = lhsIdx;
      break;
    }
    if (
      typeDepth === 0 &&
      ((t.type === 'punct' && (t.value === ';' || t.value === ',' || t.value === '=')) ||
        (t.type === 'ident' && !t.isPropAccess && TS_TYPE_LHS_PREFIX_WORDS.has(t.value)))
    ) {
      break;
    }
    lhsIdx--;
  }
  if (
    colonIdx >= 1 &&
    tokens[colonIdx - 1]?.type === 'ident' &&
    !tokens[colonIdx - 1].isPropAccess &&
    tokens[colonIdx - 2]?.type === 'ident' &&
    !tokens[colonIdx - 2].isPropAccess &&
    TS_TYPE_LHS_PREFIX_WORDS.has(tokens[colonIdx - 2].value)
  ) {
    return tokens[colonIdx - 1].value;
  }
  const direct = tokens[eqIdx - 1];
  if (direct?.type === 'ident' && !direct.isPropAccess) {
    return direct.value;
  }
  return null;
}

function findCallOpenAfter(tokens, endIdx) {
  let callOpen = endIdx + 1;
  if (tokens[callOpen]?.type === 'punct' && tokens[callOpen].value === '?.') {
    callOpen++;
  }
  if (tokens[callOpen]?.type === 'punct' && tokens[callOpen].value === '(') {
    return callOpen;
  }
  return -1;
}

function extractRequireSpecifiersFromTokens(tokens) {
  const createRequireNames = new Set(['createRequire']);

  // Pass 1 (bounded fixpoint): track aliases of `createRequire`
  // (ident/ES2022 string imports, ident/string/computed destructuring, dot/bracket member & paren/comma aliases)
  for (let pass = 0; pass < MAX_REQUIRE_ALIAS_PASSES; pass++) {
    const prevSize = createRequireNames.size;
    for (let idx = 0; idx < tokens.length; idx++) {
      const tok = tokens[idx];

      // ES2022 string or identifier named import & destructuring key
      if ((tok.type === 'ident' || tok.type === 'string') && createRequireNames.has(tok.value)) {
        // `import { createRequire as cr }` / `import { "createRequire" as cr }`
        if (
          tokens[idx + 1]?.type === 'ident' &&
          tokens[idx + 1].value === 'as' &&
          tokens[idx + 2]?.type === 'ident' &&
          (tok.type === 'string' ||
            (tokens[idx + 3]?.type === 'punct' && (tokens[idx + 3].value === ',' || tokens[idx + 3].value === '}')))
        ) {
          createRequireNames.add(tokens[idx + 2].value);
        }
        // `const { createRequire: cr } = ...` / `const { "createRequire": cr } = ...`
        if (
          tokens[idx + 1]?.type === 'punct' &&
          tokens[idx + 1].value === ':' &&
          tokens[idx + 2]?.type === 'ident'
        ) {
          createRequireNames.add(tokens[idx + 2].value);
        }
        // `const cr = createRequire`, `const cr = mod.createRequire`, `const cr = (0, mod.createRequire)`
        if (tok.type === 'ident') {
          const chainStart = walkBackMemberChain(tokens, idx, false);
          const expr = unwrapGroupingExpr(tokens, chainStart, idx);
          if (findCallOpenAfter(tokens, expr.end) === -1) {
            const lhs = extractLhsIdentBeforeAssign(tokens, expr.start - 1);
            if (lhs) createRequireNames.add(lhs);
          }
        }
        continue;
      }

      // Computed destructuring `{ ["createRequire"]: cr }` & bracket member alias `const cr = mod["\x63reateRequire"]`
      if (tok.type === 'punct' && tok.value === '[') {
        const bm = matchBracketStaticString(tokens, idx);
        if (!bm || !createRequireNames.has(bm.value)) continue;
        if (
          tokens[bm.end + 1]?.type === 'punct' &&
          tokens[bm.end + 1].value === ':' &&
          tokens[bm.end + 2]?.type === 'ident'
        ) {
          createRequireNames.add(tokens[bm.end + 2].value);
        }
        if (canPrecedeBracketMemberAccess(tokens, idx)) {
          const chainStart = walkBackMemberChain(tokens, idx, true);
          const expr = unwrapGroupingExpr(tokens, chainStart, bm.end);
          if (findCallOpenAfter(tokens, expr.end) === -1) {
            const lhs = extractLhsIdentBeforeAssign(tokens, expr.start - 1);
            if (lhs) createRequireNames.add(lhs);
          }
        }
      }
    }
    if (createRequireNames.size === prevSize) break;
  }

  // Pass 2: track local bindings initialized from `createRequire(...)` & direct chained calls
  // (including bracket member calls, optional chaining `?.(`, and parenthesized/comma callees)
  const requireCallees = new Set(['require']);
  const results = [];
  const seenSpans = new Set();
  const pushSpec = (argSpec) => {
    if (!argSpec) return;
    const key = `${argSpec.start}:${argSpec.end}`;
    if (seenSpans.has(key)) return;
    seenSpans.add(key);
    results.push({ ...argSpec, kind: 'require' });
  };

  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    let chainStart = -1;
    let refEnd = -1;

    if (tok.type === 'ident' && createRequireNames.has(tok.value)) {
      chainStart = walkBackMemberChain(tokens, idx, false);
      refEnd = idx;
    } else if (tok.type === 'punct' && tok.value === '[' && canPrecedeBracketMemberAccess(tokens, idx)) {
      const bm = matchBracketStaticString(tokens, idx);
      if (bm && createRequireNames.has(bm.value)) {
        chainStart = walkBackMemberChain(tokens, idx, true);
        refEnd = bm.end;
      }
    }
    if (chainStart === -1) continue;

    const calleeExpr = unwrapGroupingExpr(tokens, chainStart, refEnd);
    const callOpen = findCallOpenAfter(tokens, calleeExpr.end);
    if (callOpen === -1) continue;

    const closeParen = findMatchingParen(tokens, callOpen);
    const callExpr =
      closeParen !== -1
        ? unwrapGroupingExpr(tokens, calleeExpr.start, closeParen)
        : { start: calleeExpr.start, end: callOpen };

    const lhs = extractLhsIdentBeforeAssign(tokens, callExpr.start - 1);
    if (lhs) {
      requireCallees.add(lhs);
    }

    // Direct chained call: `createRequire(import.meta.url)('specifier')`, `(0, createRequire)(...)?.('spec')`,
    // `(0, (0, createRequire)(...))('spec')`
    if (closeParen !== -1) {
      const chainedCallOpen = findCallOpenAfter(tokens, callExpr.end);
      if (chainedCallOpen !== -1) {
        pushSpec(extractCallArgSpecifier(tokens, chainedCallOpen));
      }
    }
  }

  // Pass 2b (bounded fixpoint): track aliases of `require` / tracked `requireCallees`
  // (e.g. `const r = require`, `const r = globalThis["\x72equire"]`, `const { "require": r } = globalThis`, `(0, r)`)
  for (let pass = 0; pass < MAX_REQUIRE_ALIAS_PASSES; pass++) {
    const prevSize = requireCallees.size;
    for (let idx = 0; idx < tokens.length; idx++) {
      const tok = tokens[idx];
      if ((tok.type === 'ident' || tok.type === 'string') && requireCallees.has(tok.value)) {
        if (
          tokens[idx + 1]?.type === 'punct' &&
          tokens[idx + 1].value === ':' &&
          tokens[idx + 2]?.type === 'ident'
        ) {
          requireCallees.add(tokens[idx + 2].value);
        }
        if (tok.type === 'ident') {
          const chainStart = walkBackMemberChain(tokens, idx, false);
          const expr = unwrapGroupingExpr(tokens, chainStart, idx);
          if (findCallOpenAfter(tokens, expr.end) === -1) {
            const lhs = extractLhsIdentBeforeAssign(tokens, expr.start - 1);
            if (lhs) requireCallees.add(lhs);
          }
        }
        continue;
      }
      if (tok.type === 'punct' && tok.value === '[') {
        const bm = matchBracketStaticString(tokens, idx);
        if (!bm || !requireCallees.has(bm.value)) continue;
        if (
          tokens[bm.end + 1]?.type === 'punct' &&
          tokens[bm.end + 1].value === ':' &&
          tokens[bm.end + 2]?.type === 'ident'
        ) {
          requireCallees.add(tokens[bm.end + 2].value);
        }
        if (canPrecedeBracketMemberAccess(tokens, idx)) {
          const chainStart = walkBackMemberChain(tokens, idx, true);
          const expr = unwrapGroupingExpr(tokens, chainStart, bm.end);
          if (findCallOpenAfter(tokens, expr.end) === -1) {
            const lhs = extractLhsIdentBeforeAssign(tokens, expr.start - 1);
            if (lhs) requireCallees.add(lhs);
          }
        }
      }
    }
    if (requireCallees.size === prevSize) break;
  }

  // Pass 3: extract calls to `require(...)`, `globalThis['require'](...)`, and any tracked aliases
  // including parenthesized/comma/optional-chain callees `(0, req)('pkg')`, `(req)('pkg')`, `req?.('pkg')`
  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    let chainStart = -1;
    let refEnd = -1;

    if (tok.type === 'ident' && requireCallees.has(tok.value)) {
      if (!tok.isPropAccess) {
        chainStart = idx;
        refEnd = idx;
      } else if (tok.value === 'require') {
        chainStart = walkBackMemberChain(tokens, idx, false);
        refEnd = idx;
      }
    } else if (tok.type === 'punct' && tok.value === '[' && canPrecedeBracketMemberAccess(tokens, idx)) {
      const bm = matchBracketStaticString(tokens, idx);
      if (bm && requireCallees.has(bm.value)) {
        const start = walkBackMemberChain(tokens, idx, true);
        if (bm.value === 'require' || GLOBAL_OR_MODULE_REQUIRE_OWNERS.has(tokens[start]?.value)) {
          chainStart = start;
          refEnd = bm.end;
        }
      }
    }
    if (chainStart === -1) continue;

    const calleeExpr = unwrapGroupingExpr(tokens, chainStart, refEnd);
    const callOpen = findCallOpenAfter(tokens, calleeExpr.end);
    if (callOpen !== -1) {
      pushSpec(extractCallArgSpecifier(tokens, callOpen));
    }
  }

  return results;
}

export function extractRequireSpecifiers(source) {
  if (
    !source.includes('require') &&
    !source.includes('createRequire') &&
    !source.includes('\\') &&
    !source.includes('node:module')
  ) {
    return [];
  }
  return extractRequireSpecifiersFromTokens(tokenizeJS(source));
}

const BINDING_STOP_KEYWORDS = new Set([
  'const', 'let', 'var', 'function', 'class', 'import', 'export',
  'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'try', 'catch', 'finally', 'throw', 'break', 'continue',
]);

const CONCISE_ARROW_PREV_CONTINUES_PUNCT = new Set([
  '+', '-', '*', '/', '%', '**', '.', '?.', '?', ':', '=>',
  '&&', '||', '??', '==', '!=', '===', '!==', '<', '<=', '>', '>=',
  '&', '|', '^', '<<', '>>', '>>>', '=', '+=', '-=', '*=', '/=', '%=', '**=',
  '&&=', '||=', '??=', '&=', '|=', '^=', '<<=', '>>=', '>>>=', '(', '[', '{',
]);

const CONCISE_ARROW_PREV_CONTINUES_IDENT = new Set([
  'as', 'satisfies', 'in', 'instanceof', 'typeof', 'void', 'delete', 'new', 'await', 'yield',
]);

const CONCISE_ARROW_CUR_CONTINUES_PUNCT = new Set([
  '+', '.', '?.', '?', ':', '&&', '||', '??',
  '==', '!=', '===', '!==', '*', '/', '%', '**', '<', '<=', '>', '>=',
  '&', '|', '^', '<<', '>>', '>>>',
]);

const CONCISE_ARROW_CUR_CONTINUES_IDENT = new Set([
  'as', 'satisfies', 'in', 'instanceof',
]);

function findMatchingDelim(tokens, openIdx, openVal, closeVal) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'punct' && t.value === openVal) depth++;
    else if (t.type === 'punct' && t.value === closeVal) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelCommaSlices(tokens, startIdx, endIdx) {
  const slices = [];
  let cur = [];
  let depth = 0;
  for (let i = startIdx; i < endIdx; i++) {
    const t = tokens[i];
    if (t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{' || t.value === '<')) {
      depth++;
    } else if (t.type === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}' || t.value === '>')) {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && t.type === 'punct' && t.value === ',') {
      slices.push(cur);
      cur = [];
      continue;
    }
    cur.push(t);
  }
  if (cur.length > 0) slices.push(cur);
  return slices;
}

function collectPatternIdentNames(patternTokens, out = []) {
  for (let i = 0; i < patternTokens.length; i++) {
    const t = patternTokens[i];
    if (t.type === 'punct' && t.value === '=') {
      // Skip default value expression at this level
      let d = 0;
      i++;
      while (i < patternTokens.length) {
        const tt = patternTokens[i];
        if (tt.type === 'punct' && (tt.value === '(' || tt.value === '[' || tt.value === '{')) d++;
        else if (tt.type === 'punct' && (tt.value === ')' || tt.value === ']' || tt.value === '}')) {
          if (d === 0) {
            i--;
            break;
          }
          d--;
        } else if (d === 0 && tt.type === 'punct' && tt.value === ',') {
          break;
        }
        i++;
      }
      continue;
    }
    if (t.type === 'ident' && !t.isPropAccess) {
      const next = patternTokens[i + 1];
      // In `{ key: alias }`, `key` is property name, not the bound variable
      if (next?.type === 'punct' && next.value === ':') {
        continue;
      }
      out.push(t.value);
    }
  }
  return out;
}

function extractDestructuredStaticValues(patternTokens, rhsTokens, resolveIdent) {
  const result = new Map();
  const names = collectPatternIdentNames(patternTokens);
  for (const name of names) {
    result.set(name, null);
  }
  if (!patternTokens.length || !rhsTokens.length) return result;
  const cleanRhs = stripOuterParensAndTsCasts(rhsTokens);
  if (!cleanRhs.length) return result;

  // Array destructuring `[a, b] = ['x', 'y']`
  if (
    patternTokens[0].type === 'punct' &&
    patternTokens[0].value === '[' &&
    patternTokens[patternTokens.length - 1].type === 'punct' &&
    patternTokens[patternTokens.length - 1].value === ']' &&
    cleanRhs[0].type === 'punct' &&
    cleanRhs[0].value === '[' &&
    cleanRhs[cleanRhs.length - 1].type === 'punct' &&
    cleanRhs[cleanRhs.length - 1].value === ']'
  ) {
    const patItems = splitTopLevelCommaSlices(patternTokens, 1, patternTokens.length - 1);
    const rhsItems = splitTopLevelCommaSlices(cleanRhs, 1, cleanRhs.length - 1);
    for (let idx = 0; idx < patItems.length; idx++) {
      const pItem = patItems[idx];
      if (pItem.length === 0) continue;
      if (pItem[0].type === 'ident' && !pItem[0].isPropAccess) {
        const name = pItem[0].value;
        const rItem = rhsItems[idx];
        const vals = rItem ? evalStaticStringExprTokens(rItem, resolveIdent) : null;
        if (vals && vals.size > 0) result.set(name, vals);
      }
    }
    return result;
  }

  // Object destructuring `{ a, k: b } = { a: 'x', k: 'y' }`
  if (
    patternTokens[0].type === 'punct' &&
    patternTokens[0].value === '{' &&
    patternTokens[patternTokens.length - 1].type === 'punct' &&
    patternTokens[patternTokens.length - 1].value === '}' &&
    cleanRhs[0].type === 'punct' &&
    cleanRhs[0].value === '{' &&
    cleanRhs[cleanRhs.length - 1].type === 'punct' &&
    cleanRhs[cleanRhs.length - 1].value === '}'
  ) {
    const rhsProps = new Map();
    for (const propSlice of splitTopLevelCommaSlices(cleanRhs, 1, cleanRhs.length - 1)) {
      if (propSlice.length === 0) continue;
      const keyTok = propSlice[0];
      const keyName =
        keyTok.type === 'ident' || keyTok.type === 'string' ? keyTok.value : null;
      if (!keyName) continue;
      if (propSlice[1]?.type === 'punct' && propSlice[1].value === ':') {
        const valTokens = propSlice.slice(2);
        const vals = evalStaticStringExprTokens(valTokens, resolveIdent);
        if (vals && vals.size > 0) rhsProps.set(keyName, vals);
      } else if (propSlice.length === 1 && keyTok.type === 'ident') {
        const vals = resolveIdent(keyName);
        if (vals && vals.size > 0) rhsProps.set(keyName, new Set(vals));
      }
    }
    for (const patSlice of splitTopLevelCommaSlices(patternTokens, 1, patternTokens.length - 1)) {
      if (patSlice.length === 0) continue;
      const first = patSlice[0];
      if (first.type !== 'ident' && first.type !== 'string') continue;
      const propKey = first.value;
      let boundName = first.type === 'ident' ? first.value : null;
      if (patSlice[1]?.type === 'punct' && patSlice[1].value === ':' && patSlice[2]?.type === 'ident') {
        boundName = patSlice[2].value;
      }
      if (boundName && rhsProps.has(propKey)) {
        result.set(boundName, rhsProps.get(propKey));
      }
    }
  }
  return result;
}

const TS_PARAM_MODIFIERS = new Set(['public', 'private', 'protected', 'readonly']);

function collectParamDescriptorsFromParen(tokens, openIdx, closeIdx) {
  const params = [];
  const slices = splitTopLevelCommaSlices(tokens, openIdx + 1, closeIdx);
  for (const slice of slices) {
    if (slice.length === 0) continue;
    let p = 0;
    let isRest = false;
    while (p < slice.length && slice[p].type === 'ident' && TS_PARAM_MODIFIERS.has(slice[p].value)) {
      p++;
    }
    if (slice[p]?.type === 'punct' && slice[p].value === '...') {
      isRest = true;
      p++;
    }
    if (p >= slice.length) continue;

    // Locate top-level `=` default initializer (skipping any `: Type`)
    let eqIdx = -1;
    let d = 0;
    for (let k = p; k < slice.length; k++) {
      const tt = slice[k];
      if (tt.type === 'punct' && (tt.value === '(' || tt.value === '[' || tt.value === '{' || tt.value === '<')) d++;
      else if (tt.type === 'punct' && (tt.value === ')' || tt.value === ']' || tt.value === '}' || tt.value === '>')) d = Math.max(0, d - 1);
      else if (d === 0 && tt.type === 'punct' && tt.value === '=') {
        eqIdx = k;
        break;
      }
    }

    const head = slice[p];
    if (head.type === 'punct' && (head.value === '[' || head.value === '{')) {
      const closeChar = head.value === '[' ? ']' : '}';
      const patEnd = findMatchingDelim(slice, p, head.value, closeChar);
      const patternTokens = patEnd !== -1 ? slice.slice(p, patEnd + 1) : slice.slice(p);
      const defaultTokens = eqIdx !== -1 ? slice.slice(eqIdx + 1) : null;
      params.push({
        isDestructuring: true,
        patternTokens,
        defaultTokens,
        names: collectPatternIdentNames(patternTokens),
      });
    } else if (head.type === 'ident' && !head.isPropAccess) {
      const defaultTokens = eqIdx !== -1 ? slice.slice(eqIdx + 1) : null;
      params.push({
        isDestructuring: false,
        name: head.value,
        isRest,
        defaultTokens,
      });
    }
  }
  return params;
}

function stripOuterParensAndTsCasts(exprTokens) {
  let list = exprTokens;
  while (list.length >= 2) {
    // Strip trailing `as <Type>` / `satisfies <Type>` at depth 0
    let depth = 0;
    let castIdx = -1;
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) depth++;
      else if (t.type === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}')) depth = Math.max(0, depth - 1);
      else if (depth === 0 && t.type === 'ident' && !t.isPropAccess && (t.value === 'as' || t.value === 'satisfies')) {
        castIdx = i;
        break;
      }
    }
    if (castIdx > 0) {
      list = list.slice(0, castIdx);
      continue;
    }
    if (list[0].type === 'punct' && list[0].value === '(' && list[list.length - 1].type === 'punct' && list[list.length - 1].value === ')') {
      let d = 0;
      let wrapsAll = true;
      for (let i = 0; i < list.length; i++) {
        if (list[i].type === 'punct' && list[i].value === '(') d++;
        else if (list[i].type === 'punct' && list[i].value === ')') {
          d--;
          if (d === 0 && i < list.length - 1) {
            wrapsAll = false;
            break;
          }
        }
      }
      if (wrapsAll) {
        list = list.slice(1, -1);
        continue;
      }
    }
    break;
  }
  return list;
}

function evalStaticStringExprTokens(exprTokens, resolveIdent) {
  const list = stripOuterParensAndTsCasts(exprTokens);
  if (list.length === 0) return null;

  // Split by depth-0 `+`
  const parts = [];
  let cur = [];
  let depth = 0;
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    if (t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) depth++;
    else if (t.type === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}')) depth = Math.max(0, depth - 1);
    else if (depth === 0 && t.type === 'punct' && t.value === '+') {
      if (cur.length === 0) return null;
      parts.push(cur);
      cur = [];
      continue;
    }
    cur.push(t);
  }
  if (cur.length > 0) parts.push(cur);

  if (parts.length > 1) {
    let acc = [''];
    for (const part of parts) {
      const vals = evalStaticStringExprTokens(part, resolveIdent);
      if (!vals || vals.size === 0) return null;
      const nextAcc = [];
      for (const prefix of acc) {
        for (const suffix of vals) {
          nextAcc.push(prefix + suffix);
          if (nextAcc.length >= 16) break;
        }
        if (nextAcc.length >= 16) break;
      }
      acc = nextAcc;
    }
    return new Set(acc);
  }

  if (list.length === 1) {
    const tok = list[0];
    if (tok.type === 'string') return new Set([tok.value]);
    if (tok.type === 'template' && !tok.hasExpressions) return new Set([tok.value]);
    if (tok.type === 'ident' && !tok.isPropAccess) {
      const bound = resolveIdent(tok.value);
      return bound && bound.size > 0 ? new Set(bound) : null;
    }
  }
  return null;
}

function collectExprUntilBoundary(tokens, startIdx, { stopAtComma = true } = {}) {
  const expr = [];
  let depth = 0;
  let i = startIdx;
  while (i < tokens.length) {
    const t = tokens[i];
    if (depth === 0) {
      if (t.type === 'punct' && (t.value === ';' || t.value === '}' || (stopAtComma && t.value === ','))) {
        break;
      }
      if (expr.length > 0) {
        const prev = expr[expr.length - 1];
        if (t.line > prev.line) {
          const prevContinues =
            (prev.type === 'punct' && (prev.value === '+' || prev.value === '.' || prev.value === '?.' || prev.value === '(')) ||
            (prev.type === 'ident' && (prev.value === 'as' || prev.value === 'satisfies'));
          const curContinues =
            (t.type === 'punct' && (t.value === '+' || t.value === '.' || t.value === '?.')) ||
            (t.type === 'ident' && (t.value === 'as' || t.value === 'satisfies'));
          if (!prevContinues && !curContinues) {
            break;
          }
        }
      }
    }
    if (t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) depth++;
    else if (t.type === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}')) {
      if (depth === 0) break;
      depth--;
    }
    expr.push(t);
    i++;
  }
  return { expr, nextIndex: i };
}

function skipTypeAnnotationToInit(tokens, idx) {
  let i = idx;
  let depth = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{' || t.value === '<')) {
      depth++;
    } else if (t.type === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}' || t.value === '>')) {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0 && t.type === 'punct' && (t.value === '=' || t.value === ',' || t.value === ';')) {
      break;
    } else if (depth === 0 && t.type === 'ident' && BINDING_STOP_KEYWORDS.has(t.value)) {
      break;
    }
    i++;
  }
  return i;
}

/**
 * Resolves same-file `const`/`let`/`var` bindings (including destructuring, default params,
 * and string-concat / alias chains) passed into `import(ident)` AND records per-call-site
 * binding verification status (`verified` | `param` | `unverified`) for browser security auditing.
 */
export function analyzeDynamicImportsFromTokens(tokens) {
  // Fast bailout: skip 2-pass top-level & scoped binding analysis when no `import(` call exists
  let hasDynamicImportCall = false;
  for (let i = 0; i < tokens.length - 1; i++) {
    const t = tokens[i];
    if (
      t.type === 'ident' &&
      t.value === 'import' &&
      !t.isPropAccess &&
      tokens[i + 1].type === 'punct' &&
      tokens[i + 1].value === '('
    ) {
      hasDynamicImportCall = true;
      break;
    }
  }
  if (!hasDynamicImportCall) {
    return { specifiers: [], callSites: new Map() };
  }

  const mergeValues = (a, b) => {
    if (!a && !b) return null;
    const merged = new Set();
    if (a) for (const v of a) merged.add(v);
    if (b) for (const v of b) merged.add(v);
    return merged.size > 0 ? merged : null;
  };

  const evalDetailed = (exprTokens, lookupState) => {
    let allVerified = true;
    const vals = evalStaticStringExprTokens(exprTokens, (name) => {
      const st = lookupState(name);
      if (!st) {
        allVerified = false;
        return null;
      }
      if (st.kind !== 'verified') {
        allVerified = false;
      }
      return st.values && st.values.size > 0 ? st.values : null;
    });
    return { vals, allVerified: Boolean(vals && vals.size > 0 && allVerified) };
  };

  const applyDeclarationToFrame = (frame, startJ, lookupState) => {
    let j = startJ;
    while (j < tokens.length) {
      const head = tokens[j];
      if (!head) break;
      if (head.type === 'punct' && (head.value === '[' || head.value === '{')) {
        const closeChar = head.value === '[' ? ']' : '}';
        const patEnd = findMatchingDelim(tokens, j, head.value, closeChar);
        if (patEnd === -1) break;
        const patternTokens = tokens.slice(j, patEnd + 1);
        let k = patEnd + 1;
        if (tokens[k]?.type === 'punct' && tokens[k].value === '!') k++;
        if (tokens[k]?.type === 'punct' && tokens[k].value === ':') {
          k = skipTypeAnnotationToInit(tokens, k + 1);
        }
        if (tokens[k]?.type === 'punct' && tokens[k].value === '=') {
          const { expr, nextIndex } = collectExprUntilBoundary(tokens, k + 1, { stopAtComma: true });
          const extracted = extractDestructuredStaticValues(patternTokens, expr, (name) => {
            const st = lookupState(name);
            return st?.values && st.values.size > 0 ? st.values : null;
          });
          for (const [bName, bVals] of extracted.entries()) {
            const prevSt = frame.get(bName);
            frame.set(bName, {
              kind: 'unverified',
              values: mergeValues(prevSt?.values || null, bVals),
            });
          }
          j = nextIndex;
        } else {
          for (const bName of collectPatternIdentNames(patternTokens)) {
            frame.set(bName, { kind: 'unverified', values: null });
          }
          j = k;
        }
      } else if (head.type === 'ident' && !head.isPropAccess) {
        let k = j + 1;
        if (tokens[k]?.type === 'punct' && tokens[k].value === '!') k++;
        if (tokens[k]?.type === 'punct' && tokens[k].value === ':') {
          k = skipTypeAnnotationToInit(tokens, k + 1);
        }
        if (tokens[k]?.type === 'punct' && tokens[k].value === '=') {
          const { expr, nextIndex } = collectExprUntilBoundary(tokens, k + 1, { stopAtComma: true });
          const { vals, allVerified } = evalDetailed(expr, lookupState);
          const prevSt = frame.get(head.value);
          if (vals && vals.size > 0) {
            const nextKind =
              allVerified && (!prevSt || prevSt.kind === 'verified' || prevSt.kind === 'uninit')
                ? 'verified'
                : 'unverified';
            frame.set(head.value, {
              kind: nextKind,
              values: mergeValues(prevSt?.values || null, vals),
            });
          } else {
            frame.set(head.value, {
              kind: 'unverified',
              values: prevSt?.values || null,
            });
          }
          j = nextIndex;
        } else {
          if (!frame.has(head.value)) {
            frame.set(head.value, { kind: 'uninit', values: null });
          }
          j = k;
        }
      } else {
        break;
      }
      if (tokens[j]?.type === 'punct' && tokens[j].value === ',') {
        j++;
        continue;
      }
      break;
    }
    return j;
  };

  // Pass 1: collect top-level (brace depth 0) static string bindings for hoisted references
  const topBindings = new Map();
  const lookupTopState = (name) => topBindings.get(name) || null;
  for (let pass = 0; pass < 2; pass++) {
    let braceDepth = 0;
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.type === 'punct' && tok.value === '{') { braceDepth++; continue; }
      if (tok.type === 'punct' && tok.value === '}') { braceDepth = Math.max(0, braceDepth - 1); continue; }
      if (braceDepth !== 0) continue;
      if (tok.type === 'ident' && !tok.isPropAccess && (tok.value === 'const' || tok.value === 'let' || tok.value === 'var')) {
        const nextJ = applyDeclarationToFrame(topBindings, i + 1, lookupTopState);
        i = Math.max(i, nextJ - 1);
      }
    }
  }

  // Pass 2: scoped walk tracking function params, inner declarations, reassignments, and `import(ident)`
  const scopes = [new Map(topBindings)];
  const lookupScopeState = (name, extraShadowed = null) => {
    if (extraShadowed && extraShadowed.has(name)) {
      return extraShadowed.get(name);
    }
    for (let s = scopes.length - 1; s >= 0; s--) {
      if (scopes[s].has(name)) {
        return scopes[s].get(name);
      }
    }
    return null;
  };
  const lookupScopeValues = (name, extraShadowed = null) => {
    const st = lookupScopeState(name, extraShadowed);
    return st?.values && st.values.size > 0 ? st.values : null;
  };
  const buildParamStateMap = (paramDescriptors, extraShadowed = null) => {
    const map = new Map();
    const resolveForDefault = (n) => lookupScopeValues(n, extraShadowed);
    for (const pd of paramDescriptors) {
      if (pd.isDestructuring) {
        if (pd.defaultTokens) {
          const extracted = extractDestructuredStaticValues(pd.patternTokens, pd.defaultTokens, resolveForDefault);
          for (const [bName, bVals] of extracted.entries()) {
            map.set(bName, { kind: 'unverified', values: bVals });
          }
        } else {
          for (const bName of pd.names) {
            map.set(bName, { kind: 'unverified', values: null });
          }
        }
      } else if (pd.defaultTokens || pd.isRest) {
        const vals = pd.defaultTokens ? evalStaticStringExprTokens(pd.defaultTokens, resolveForDefault) : null;
        map.set(pd.name, { kind: 'unverified', values: vals && vals.size > 0 ? vals : null });
      } else {
        map.set(pd.name, { kind: 'param', values: null });
      }
    }
    return map;
  };
  const assignToScope = (name, vals, allVerified) => {
    for (let s = scopes.length - 1; s >= 0; s--) {
      if (scopes[s].has(name)) {
        const prevSt = scopes[s].get(name);
        if (vals && vals.size > 0) {
          const nextKind =
            allVerified && (prevSt.kind === 'verified' || prevSt.kind === 'uninit')
              ? 'verified'
              : 'unverified';
          scopes[s].set(name, {
            kind: nextKind,
            values: mergeValues(prevSt.values, vals),
          });
        } else {
          scopes[s].set(name, {
            kind: 'unverified',
            values: prevSt.values,
          });
        }
        return;
      }
    }
    scopes[scopes.length - 1].set(name, {
      kind: vals && vals.size > 0 && allVerified ? 'verified' : 'unverified',
      values: vals && vals.size > 0 ? new Set(vals) : null,
    });
  };

  let pendingBlockParams = null;
  let conciseArrowShadow = null;
  let conciseArrowDepth = 0;
  let conciseArrowBodyStartIdx = -1;
  let conciseArrowTemplateEndIdx = -1;
  const results = [];
  const callSites = new Map();

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    const next = tokens[i + 1];

    // Clear single-expression arrow parameter shadow when the arrow body expression finishes
    // (including ASI line breaks at depth 0, while staying active inside interpolated templates).
    if (conciseArrowShadow && i >= conciseArrowBodyStartIdx) {
      if (i >= conciseArrowTemplateEndIdx) {
        if (conciseArrowDepth === 0 && i > conciseArrowBodyStartIdx && prev && tok.line > prev.line) {
          const prevContinues =
            (prev.type === 'punct' && CONCISE_ARROW_PREV_CONTINUES_PUNCT.has(prev.value)) ||
            (prev.type === 'ident' && !prev.isPropAccess && CONCISE_ARROW_PREV_CONTINUES_IDENT.has(prev.value));
          const curContinues =
            (tok.type === 'punct' && CONCISE_ARROW_CUR_CONTINUES_PUNCT.has(tok.value)) ||
            (tok.type === 'ident' && !tok.isPropAccess && CONCISE_ARROW_CUR_CONTINUES_IDENT.has(tok.value));
          if (!prevContinues && !curContinues) {
            conciseArrowShadow = null;
            conciseArrowBodyStartIdx = -1;
            conciseArrowTemplateEndIdx = -1;
          }
        }
        if (conciseArrowShadow && tok.type === 'punct') {
          if (tok.value === '(' || tok.value === '[' || tok.value === '{') {
            conciseArrowDepth++;
          } else if (tok.value === ')' || tok.value === ']' || tok.value === '}') {
            if (conciseArrowDepth === 0) {
              conciseArrowShadow = null;
              conciseArrowBodyStartIdx = -1;
              conciseArrowTemplateEndIdx = -1;
            } else {
              conciseArrowDepth--;
            }
          } else if (conciseArrowDepth === 0 && (tok.value === ';' || tok.value === ',')) {
            conciseArrowShadow = null;
            conciseArrowBodyStartIdx = -1;
            conciseArrowTemplateEndIdx = -1;
          }
        }
      }
      if (
        conciseArrowShadow &&
        tok.type === 'template' &&
        tok.hasExpressions &&
        typeof tok.endTokenIndex === 'number'
      ) {
        conciseArrowTemplateEndIdx = Math.max(conciseArrowTemplateEndIdx, tok.endTokenIndex);
      }
    }

    // Track `function [name](params)` parameter list
    if (tok.type === 'ident' && !tok.isPropAccess && tok.value === 'function') {
      let p = i + 1;
      if (tokens[p]?.type === 'punct' && tokens[p].value === '*') p++;
      if (tokens[p]?.type === 'ident') p++;
      if (tokens[p]?.type === 'punct' && tokens[p].value === '<') {
        let d = 1;
        p++;
        while (p < tokens.length && d > 0) {
          if (tokens[p].type === 'punct' && tokens[p].value === '<') d++;
          else if (tokens[p].type === 'punct' && tokens[p].value === '>') d--;
          p++;
        }
      }
      if (tokens[p]?.type === 'punct' && tokens[p].value === '(') {
        const closeP = findMatchingParen(tokens, p);
        if (closeP !== -1) {
          pendingBlockParams = buildParamStateMap(collectParamDescriptorsFromParen(tokens, p, closeP), conciseArrowShadow);
        }
      }
      continue;
    }

    // Track arrow function `(params) => ...` or `param => ...`
    if (tok.type === 'punct' && tok.value === '(') {
      const closeP = findMatchingParen(tokens, i);
      if (closeP !== -1) {
        let afterP = closeP + 1;
        if (tokens[afterP]?.type === 'punct' && tokens[afterP].value === ':') {
          let td = 0;
          afterP++;
          while (afterP < tokens.length) {
            const tt = tokens[afterP];
            if (tt.type === 'punct' && (tt.value === '(' || tt.value === '[' || tt.value === '{' || tt.value === '<')) td++;
            else if (tt.type === 'punct' && (tt.value === ')' || tt.value === ']' || tt.value === '}' || tt.value === '>')) td = Math.max(0, td - 1);
            else if (td === 0 && tt.type === 'punct' && (tt.value === '=>' || tt.value === '{' || tt.value === ';')) break;
            afterP++;
          }
        }
        if (tokens[afterP]?.type === 'punct' && tokens[afterP].value === '=>') {
          const paramMap = buildParamStateMap(collectParamDescriptorsFromParen(tokens, i, closeP), conciseArrowShadow);
          if (tokens[afterP + 1]?.type === 'punct' && tokens[afterP + 1].value === '{') {
            pendingBlockParams = paramMap;
          } else {
            conciseArrowShadow = paramMap;
            conciseArrowDepth = 0;
            conciseArrowBodyStartIdx = afterP + 1;
            conciseArrowTemplateEndIdx = -1;
          }
        }
      }
    } else if (
      tok.type === 'ident' &&
      !tok.isPropAccess &&
      next?.type === 'punct' &&
      next.value === '=>'
    ) {
      const paramMap = new Map([[tok.value, { kind: 'param', values: null }]]);
      if (tokens[i + 2]?.type === 'punct' && tokens[i + 2].value === '{') {
        pendingBlockParams = paramMap;
      } else {
        conciseArrowShadow = paramMap;
        conciseArrowDepth = 0;
        conciseArrowBodyStartIdx = i + 2;
        conciseArrowTemplateEndIdx = -1;
      }
    }

    if (tok.type === 'punct' && tok.value === '{') {
      const frame = new Map();
      if (pendingBlockParams) {
        for (const [pName, pState] of pendingBlockParams.entries()) {
          frame.set(pName, pState);
        }
        pendingBlockParams = null;
      }
      scopes.push(frame);
      continue;
    }

    if (tok.type === 'punct' && tok.value === '}') {
      if (scopes.length > 1) scopes.pop();
      continue;
    }

    // Track `const`/`let`/`var` bindings in current scope (including destructuring)
    if (tok.type === 'ident' && !tok.isPropAccess && (tok.value === 'const' || tok.value === 'let' || tok.value === 'var')) {
      const curFrame = scopes[scopes.length - 1];
      applyDeclarationToFrame(curFrame, i + 1, (n) => lookupScopeState(n, conciseArrowShadow));
      continue;
    }

    // Track reassignments `ident = <expr>`
    if (
      tok.type === 'ident' &&
      !tok.isPropAccess &&
      next?.type === 'punct' &&
      next.value === '=' &&
      !(prev?.type === 'ident' && (prev.value === 'const' || prev.value === 'let' || prev.value === 'var'))
    ) {
      const { expr } = collectExprUntilBoundary(tokens, i + 2, { stopAtComma: true });
      const { vals, allVerified } = evalDetailed(expr, (n) => lookupScopeState(n, conciseArrowShadow));
      assignToScope(tok.value, vals, allVerified);
      continue;
    }

    // Resolve `import(ident)` when `ident` has static string binding(s) in scope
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
      if (argTokens.length > 0) {
        const core = stripOuterParensAndTsCasts(argTokens);
        const singleIdent =
          core.length === 1 && core[0].type === 'ident' && !core[0].isPropAccess ? core[0] : null;
        if (singleIdent) {
          const st = lookupScopeState(singleIdent.value, conciseArrowShadow);
          const status =
            st?.kind === 'verified' ? 'verified' : st?.kind === 'param' ? 'param' : 'unverified';
          callSites.set(i, { ident: singleIdent.value, status });
        }
        if (!extractCallArgSpecifier(tokens, i + 1)) {
          const resolved = evalStaticStringExprTokens(argTokens, (n) => lookupScopeValues(n, conciseArrowShadow));
          if (resolved && resolved.size > 0) {
            const start = singleIdent ? singleIdent.start : argTokens[0].start;
            const end = singleIdent ? singleIdent.end : argTokens[argTokens.length - 1].end;
            for (const specValue of resolved) {
              const entry = {
                specifier: specValue,
                start,
                end,
                quote: '',
                line: tok.line,
                kind: 'dynamic',
                rewritable: false,
              };
              if (singleIdent) entry.boundFrom = singleIdent.value;
              results.push(entry);
            }
          }
        }
      }
    }
  }

  return { specifiers: results, callSites };
}

function extractBoundDynamicImportSpecifiersFromTokens(tokens) {
  return analyzeDynamicImportsFromTokens(tokens).specifiers;
}

export function extractBoundDynamicImportSpecifiers(source) {
  if (!source.includes('import')) {
    return [];
  }
  return extractBoundDynamicImportSpecifiersFromTokens(tokenizeJS(source));
}

/**
 * Strip CSS block comments and SCSS `//` comments while preserving quoted strings
 * and `url(...)` values (including unquoted `url(//...)` and `url(https://...)`).
 */
export function stripStyleCommentsPreserveStringsAndUrls(source) {
  let out = '';
  const len = source.length;
  let i = 0;
  while (i < len) {
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      out += ch;
      i++;
      while (i < len) {
        const c = source[i++];
        out += c;
        if (c === '\\' && i < len) {
          out += source[i++];
          continue;
        }
        if (c === q) break;
      }
      continue;
    }
    if (
      (ch === 'u' || ch === 'U') &&
      source.slice(i, i + 4).toLowerCase() === 'url(' &&
      (i === 0 || !/[a-zA-Z0-9_-]/.test(source[i - 1]))
    ) {
      out += source.slice(i, i + 4);
      i += 4;
      let depth = 1;
      let q = null;
      while (i < len && depth > 0) {
        const c = source[i++];
        out += c;
        if (q) {
          if (c === '\\' && i < len) out += source[i++];
          else if (c === q) q = null;
        } else if (c === '"' || c === "'") {
          q = c;
        } else if (c === '(') {
          depth++;
        } else if (c === ')') {
          depth--;
        }
      }
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      out += '  ';
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        out += isJsLineTerminator(source[i]) ? source[i] : ' ';
        i++;
      }
      if (i < len) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && !isJsLineTerminator(source[i])) {
        out += ' ';
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Multiline-safe, quote- and paren-aware extractor for CSS/SCSS `@use`, `@forward`,
 * `@import` (including multi-item comma-separated `@import 'a',\n 'b';`), and standalone `url(...)`.
 * Preserves exact 1-based line numbers for each extracted specifier.
 */
export function extractStyleReferences(
  source,
  { includeUseForward = true, includeImport = true, includeUrls = true, alreadyCleaned = false } = {},
) {
  const cleaned = alreadyCleaned ? source : stripStyleCommentsPreserveStringsAndUrls(source);
  const refs = [];
  const len = cleaned.length;

  const isWs = (c) =>
    c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\u2028' || c === '\u2029';
  const isIdentChar = (c) => /[a-zA-Z0-9_-]/.test(c);

  const countNewlines = (from, to) => {
    let n = 0;
    for (let k = from; k < to; k++) {
      const c = cleaned[k];
      if (c === '\r') {
        n++;
        if (k + 1 < to && cleaned[k + 1] === '\n') k++;
      } else if (c === '\n' || c === '\u2028' || c === '\u2029') {
        n++;
      }
    }
    return n;
  };

  const scanQuotedAt = (pos, limit = len) => {
    const quote = cleaned[pos];
    let p = pos + 1;
    let out = '';
    while (p < limit) {
      const c = cleaned[p];
      if (c === '\\' && p + 1 < limit) {
        if (cleaned[p + 1] === '\r' && p + 2 < limit && cleaned[p + 2] === '\n') {
          p += 3;
          continue;
        }
        if (cleaned[p + 1] === '\n' || cleaned[p + 1] === '\r' || cleaned[p + 1] === '\f') {
          p += 2;
          continue;
        }
        out += cleaned[p + 1];
        p += 2;
        continue;
      }
      if (c === quote) {
        return { value: out, nextPos: p + 1 };
      }
      out += c;
      p++;
    }
    return { value: out, nextPos: p };
  };

  const scanUrlAt = (pos, limit = len) => {
    let p = pos + 4; // after `url(`
    while (p < limit && isWs(cleaned[p])) p++;
    if (p < limit && (cleaned[p] === '"' || cleaned[p] === "'")) {
      const q = scanQuotedAt(p, limit);
      let end = q.nextPos;
      while (end < limit && isWs(cleaned[end])) end++;
      if (end < limit && cleaned[end] === ')') {
        end++;
      } else {
        let depth = 1;
        while (end < limit && depth > 0) {
          const c = cleaned[end];
          if (c === '"' || c === "'") {
            end = scanQuotedAt(end, limit).nextPos;
            continue;
          }
          if (c === '(') depth++;
          else if (c === ')') depth--;
          end++;
        }
      }
      return { value: q.value.trim(), nextPos: end };
    }
    let raw = '';
    let depth = 1;
    while (p < limit && depth > 0) {
      const c = cleaned[p++];
      if (c === '\\' && p < limit) {
        raw += cleaned[p++];
        continue;
      }
      if (c === '(') {
        depth++;
        raw += c;
        continue;
      }
      if (c === ')') {
        depth--;
        if (depth === 0) break;
        raw += c;
        continue;
      }
      raw += c;
    }
    return { value: raw.trim(), nextPos: p };
  };

  const scanNestedUrls = (from, to, baseLine) => {
    let p = from;
    let curLine = baseLine;
    while (p < to) {
      const ch = cleaned[p];
      if (ch === '\r') {
        curLine++;
        p += p + 1 < to && cleaned[p + 1] === '\n' ? 2 : 1;
        continue;
      }
      if (ch === '\n' || ch === '\u2028' || ch === '\u2029') {
        curLine++;
        p++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const q = scanQuotedAt(p, to);
        curLine += countNewlines(p, q.nextPos);
        p = q.nextPos;
        continue;
      }
      if (
        (ch === 'u' || ch === 'U') &&
        p + 4 <= to &&
        cleaned.slice(p, p + 4).toLowerCase() === 'url(' &&
        (p === from || !isIdentChar(cleaned[p - 1]))
      ) {
        const u = scanUrlAt(p, to);
        if (u.value) refs.push({ kind: 'url', specifier: u.value, line: curLine });
        curLine += countNewlines(p, u.nextPos);
        p = u.nextPos;
        continue;
      }
      p++;
    }
  };

  let i = 0;
  let line = 1;
  while (i < len) {
    const ch = cleaned[i];
    if (ch === '\r') {
      line++;
      i += i + 1 < len && cleaned[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    if (ch === '\n' || ch === '\u2028' || ch === '\u2029') {
      line++;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = scanQuotedAt(i, len);
      line += countNewlines(i, q.nextPos);
      i = q.nextPos;
      continue;
    }
    if (ch === '@' && (i === 0 || !isIdentChar(cleaned[i - 1]))) {
      let kwEnd = i + 1;
      while (kwEnd < len && /[a-zA-Z-]/.test(cleaned[kwEnd])) kwEnd++;
      const kw = cleaned.slice(i + 1, kwEnd).toLowerCase();
      const wantsRule =
        (kw === 'import' && includeImport) ||
        ((kw === 'use' || kw === 'forward') && includeUseForward);
      if (wantsRule && kwEnd < len && isWs(cleaned[kwEnd])) {
        const stmtStart = kwEnd;
        const stmtLine = line;
        let p = stmtStart;
        let parenDepth = 0;
        while (p < len) {
          const sc = cleaned[p];
          if (sc === '"' || sc === "'") {
            p = scanQuotedAt(p, len).nextPos;
            continue;
          }
          if (sc === '(') {
            parenDepth++;
            p++;
            continue;
          }
          if (sc === ')') {
            if (parenDepth > 0) parenDepth--;
            p++;
            continue;
          }
          if (parenDepth === 0 && (sc === ';' || sc === '{' || sc === '}' || sc === '@')) {
            break;
          }
          p++;
        }
        const stmtEnd = p;

        if (kw === 'import') {
          const segments = [];
          let segStart = stmtStart;
          let sp = stmtStart;
          let depth = 0;
          while (sp < stmtEnd) {
            const sc = cleaned[sp];
            if (sc === '"' || sc === "'") {
              sp = scanQuotedAt(sp, stmtEnd).nextPos;
              continue;
            }
            if (sc === '(') {
              depth++;
              sp++;
              continue;
            }
            if (sc === ')') {
              if (depth > 0) depth--;
              sp++;
              continue;
            }
            if (depth === 0 && sc === ',') {
              segments.push({ start: segStart, end: sp });
              segStart = sp + 1;
              sp++;
              continue;
            }
            sp++;
          }
          segments.push({ start: segStart, end: stmtEnd });

          for (const seg of segments) {
            let pos = seg.start;
            while (pos < seg.end && isWs(cleaned[pos])) pos++;
            if (pos >= seg.end) continue;
            const specLine = stmtLine + countNewlines(stmtStart, pos);
            let afterPrimary = pos;
            if (cleaned[pos] === '"' || cleaned[pos] === "'") {
              const q = scanQuotedAt(pos, seg.end);
              const ref = q.value.trim();
              if (ref) refs.push({ kind: 'import', specifier: ref, line: specLine });
              afterPrimary = q.nextPos;
            } else if (
              pos + 4 <= seg.end &&
              cleaned.slice(pos, pos + 4).toLowerCase() === 'url('
            ) {
              const u = scanUrlAt(pos, seg.end);
              if (u.value) refs.push({ kind: 'import', specifier: u.value, line: specLine });
              afterPrimary = u.nextPos;
            }
            if (includeUrls && afterPrimary < seg.end) {
              scanNestedUrls(afterPrimary, seg.end, stmtLine + countNewlines(stmtStart, afterPrimary));
            }
          }
        } else {
          let pos = stmtStart;
          while (pos < stmtEnd && isWs(cleaned[pos])) pos++;
          if (pos < stmtEnd && (cleaned[pos] === '"' || cleaned[pos] === "'")) {
            const specLine = stmtLine + countNewlines(stmtStart, pos);
            const q = scanQuotedAt(pos, stmtEnd);
            const ref = q.value.trim();
            if (ref) refs.push({ kind: kw, specifier: ref, line: specLine });
          }
        }

        const advanceEnd = stmtEnd < len && cleaned[stmtEnd] === ';' ? stmtEnd + 1 : stmtEnd;
        line += countNewlines(i, advanceEnd);
        i = advanceEnd;
        continue;
      }
    }
    if (
      includeUrls &&
      (ch === 'u' || ch === 'U') &&
      i + 4 <= len &&
      cleaned.slice(i, i + 4).toLowerCase() === 'url(' &&
      (i === 0 || !isIdentChar(cleaned[i - 1]))
    ) {
      const u = scanUrlAt(i, len);
      if (u.value) refs.push({ kind: 'url', specifier: u.value, line });
      line += countNewlines(i, u.nextPos);
      i = u.nextPos;
      continue;
    }
    i++;
  }

  return refs;
}

export function extractAssetStringTokens(source) {
  const tokens = tokenizeJS(source);
  const matches = [];
  for (const tok of tokens) {
    if (
      tok.type === 'string' &&
      (tok.value.startsWith('/packages/') ||
        tok.value.startsWith('/libs/') ||
        tok.value.startsWith('/vendor/') ||
        tok.value.startsWith('/__npm/')) &&
      /\.(css|scss|js|mjs|ts|tsx|svg|png|jpg|jpeg|webp|woff2|woff|json)$/i.test(tok.value)
    ) {
      matches.push(tok);
    }
  }
  return matches;
}

export function applyTextReplacements(source, replacements) {
  if (replacements.length === 0) return source;
  const sorted = [...replacements].sort((a, b) => b.start - a.start);
  let out = source;
  let lastStart = Infinity;
  for (const rep of sorted) {
    if (rep.end > lastStart) continue;
    out = out.slice(0, rep.start) + rep.replacement + out.slice(rep.end);
    lastStart = rep.start;
  }
  return out;
}

export function extractAllModuleSpecifiers(source) {
  const hasImpExp = source.includes('import') || source.includes('export');
  const hasReq =
    source.includes('require') ||
    source.includes('createRequire') ||
    source.includes('\\') ||
    source.includes('node:module');
  if (!hasImpExp && !hasReq) {
    return [];
  }
  const tokens = tokenizeJS(source);
  const imports = hasImpExp ? extractImportSpecifiersFromTokens(tokens) : [];
  const requires = hasReq ? extractRequireSpecifiersFromTokens(tokens) : [];
  const boundDyn = source.includes('import') ? extractBoundDynamicImportSpecifiersFromTokens(tokens) : [];
  if (requires.length === 0 && boundDyn.length === 0) return imports;
  return [...imports, ...requires, ...boundDyn];
}

export function rewriteImportSpecifiers(source, mapper) {
  const specs = extractImportSpecifiers(source);
  const replacements = [];
  for (const entry of specs) {
    if (entry.rewritable === false) continue;
    const next = mapper(entry.specifier, entry);
    if (next && next !== entry.specifier) {
      replacements.push({
        start: entry.start,
        end: entry.end,
        replacement: `${entry.quote}${next}${entry.quote}`,
      });
    }
  }
  return applyTextReplacements(source, replacements);
}
