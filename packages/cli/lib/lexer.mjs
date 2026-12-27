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
  'return', 'throw', 'case', 'in', 'typeof', 'void', 'delete', 'new', 'await', 'yield', 'else', 'do', 'instanceof',
]);

const CONTROL_PAREN_WORDS = new Set(['if', 'while', 'for', 'with']);

const TOKENIZE_MULTI_PUNCTS = [
  '>>>=', '===', '!==', '>>>', '<<=', '>>=', '**=', '&&=', '||=', '??=', '...',
  '=>', '<=', '>=', '==', '!=', '&&', '||', '??', '?.', '++', '--',
  '<<', '>>', '**', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
];

function isForOfLhsPrev(prevToken) {
  if (!prevToken) return false;
  if (prevToken.type === 'ident') {
    return prevToken.value !== 'const' && prevToken.value !== 'let' && prevToken.value !== 'var';
  }
  return prevToken.type === 'punct' && (prevToken.value === ']' || prevToken.value === '}');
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
  const parenStack = [];
  const braceIsBlockStack = [];
  let prevWasFor = false;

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
      if (ch === '\n') line++;
      if (!hasExpressions) {
        staticValue += ch;
        firstQuasi += ch;
      }
      i++;
    }
    return { staticValue, hasExpressions, firstQuasi };
  }

  function scanCode(stopAtCloseBrace) {
    let braceDepth = 0;
    let sawLineBreak = false;
    while (i < len) {
      const ch = source[i];

      if (ch === ' ' || ch === '\t' || ch === '\r') {
        if (ch === '\r') sawLineBreak = true;
        i++;
        continue;
      }
      if (ch === '\n') {
        line++;
        sawLineBreak = true;
        i++;
        continue;
      }

      if (ch === '/' && source[i + 1] === '/') {
        i += 2;
        while (i < len && source[i] !== '\n') i++;
        continue;
      }

      if (i === 0 && ch === '#' && source[i + 1] === '!') {
        while (i < len && source[i] !== '\n') i++;
        continue;
      }

      if (ch === '/' && source[i + 1] === '*') {
        i += 2;
        while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
          if (source[i] === '\n') { line++; sawLineBreak = true; }
          i++;
        }
        i += 2;
        continue;
      }

      const hadLineBreak = sawLineBreak;
      sawLineBreak = false;

      if (ch === '\'' || ch === '"') {
        const quote = ch;
        const start = i;
        const startLine = line;
        i++;
        let value = '';
        while (i < len && source[i] !== quote) {
          if (source[i] === '\\') {
            const esc = decodeJsEscapeAt(source, i);
            line += esc.lineDelta;
            value += esc.decoded;
            i = esc.nextIndex;
            continue;
          }
          if (source[i] === '\n') {
            line++;
            break;
          }
          value += source[i];
          i++;
        }
        if (source[i] === quote) i++;
        tokens.push({ type: 'string', value, quote, start, end: i, line: startLine });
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
        tokens.push(tplTok);
        const tplInfo = scanTemplate();
        tplTok.value = tplInfo.hasExpressions ? '' : tplInfo.staticValue;
        tplTok.hasExpressions = tplInfo.hasExpressions;
        tplTok.firstQuasi = tplInfo.firstQuasi;
        tplTok.end = i;
        tplTok.endTokenIndex = tokens.length;
        continue;
      }

      if (ch === '/' && canPrecedeRegex(tokens[tokens.length - 1])) {
        const start = i;
        const startLine = line;
        i++;
        let inClass = false;
        while (i < len) {
          const c = source[i];
          if (c === '\\') {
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
            line++;
            break;
          }
          i++;
        }
        tokens.push({ type: 'regex', value: '', start, end: i, line: startLine });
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

      if (/[A-Za-z_$]/.test(ch)) {
        const start = i;
        i++;
        while (i < len && /[A-Za-z0-9_$]/.test(source[i])) i++;
        const word = source.slice(start, i);
        const prevTok = tokens[tokens.length - 1];
        const isPropAccess = prevTok?.type === 'punct' && (prevTok.value === '.' || prevTok.value === '?.');
        const topParen = parenStack.length > 0 ? parenStack[parenStack.length - 1] : null;
        const isForOfKeyword =
          !isPropAccess &&
          word === 'of' &&
          Boolean(topParen && topParen.isForHeader && !topParen.sawSemi && isForOfLhsPrev(prevTok));
        if (!isPropAccess && word === 'for') {
          prevWasFor = true;
        } else if (!isPropAccess && word === 'await' && prevWasFor) {
          prevWasFor = true;
        } else {
          prevWasFor = false;
        }
        tokens.push({ type: 'ident', value: word, isPropAccess, isForOfKeyword, start, end: i, line });
        continue;
      }

      if (/[0-9]/.test(ch)) {
        const start = i;
        i++;
        while (i < len && /[0-9a-zA-Z_.]/.test(source[i])) i++;
        prevWasFor = false;
        tokens.push({ type: 'number', value: source.slice(start, i), start, end: i, line });
        continue;
      }

      // Multi-character punctuators (`++`, `--`, `=>`, `?.`, etc.)
      let matchedMulti = '';
      for (let m = 0; m < TOKENIZE_MULTI_PUNCTS.length; m++) {
        if (source.startsWith(TOKENIZE_MULTI_PUNCTS[m], i)) {
          matchedMulti = TOKENIZE_MULTI_PUNCTS[m];
          break;
        }
      }
      if (matchedMulti) {
        prevWasFor = false;
        tokens.push({ type: 'punct', value: matchedMulti, start: i, end: i + matchedMulti.length, line });
        i += matchedMulti.length;
        continue;
      }

      const prevTok = tokens[tokens.length - 1];
      if (ch === '(') {
        const isControl =
          prevWasFor ||
          (prevTok?.type === 'ident' && !prevTok.isPropAccess && CONTROL_PAREN_WORDS.has(prevTok.value));
        parenStack.push({ isControl, isForHeader: prevWasFor, sawSemi: false });
        prevWasFor = false;
        tokens.push({ type: 'punct', value: '(', start: i, end: i + 1, line });
      } else if (ch === ')') {
        const frame = parenStack.length > 0 ? parenStack.pop() : null;
        prevWasFor = false;
        tokens.push({ type: 'punct', value: ')', parenWasControl: Boolean(frame?.isControl), start: i, end: i + 1, line });
      } else if (ch === '{') {
        const isBlock =
          !prevTok ||
          (prevTok.type === 'punct' && (prevTok.value === ')' || prevTok.value === '=>' || prevTok.value === ';' || prevTok.value === '}')) ||
          (prevTok.type === 'ident' && !prevTok.isPropAccess && (prevTok.value === 'else' || prevTok.value === 'do' || (!prevTok.isForOfKeyword && !REGEX_BEFORE_IDENT.has(prevTok.value))));
        braceIsBlockStack.push(isBlock);
        prevWasFor = false;
        tokens.push({ type: 'punct', value: '{', start: i, end: i + 1, line });
      } else if (ch === '}') {
        const braceWasBlock = braceIsBlockStack.length > 0 ? braceIsBlockStack.pop() : true;
        prevWasFor = false;
        tokens.push({ type: 'punct', value: '}', braceWasBlock, start: i, end: i + 1, line });
      } else if (ch === '!') {
        const isPostfixBang = !hadLineBreak && !canPrecedeRegex(prevTok);
        prevWasFor = false;
        tokens.push({ type: 'punct', value: '!', isPostfixBang, start: i, end: i + 1, line });
      } else {
        if (ch === ';' && parenStack.length > 0 && parenStack[parenStack.length - 1].isForHeader) {
          parenStack[parenStack.length - 1].sawSemi = true;
        }
        prevWasFor = false;
        tokens.push({ type: 'punct', value: ch, start: i, end: i + 1, line });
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
 * Extracts all static, side-effect, re-export, and dynamic import specifiers
 * from JS/TS source without false positives in comments or string literals.
 */
export function extractImportSpecifiers(source) {
  const tokens = tokenizeJS(source);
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
      while (scan < tokens.length) {
        const t = tokens[scan];
        if (t.type === 'punct' && (t.value === '{' || t.value === '(')) depth++;
        else if (t.type === 'punct' && (t.value === '}' || t.value === ')')) depth = Math.max(0, depth - 1);
        else if (depth === 0 && t.type === 'punct' && t.value === ';') break;
        else if (depth === 0 && t.type === 'ident' && t.value === 'from') {
          const specTok = tokens[scan + 1];
          if (specTok && specTok.type === 'string') {
            results.push({
              specifier: specTok.value,
              start: specTok.start,
              end: specTok.end,
              quote: specTok.quote,
              line: specTok.line,
              kind: 'static',
              typeOnly: isTypeOnly,
            });
          }
          break;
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

export function extractRequireSpecifiers(source) {
  const tokens = tokenizeJS(source);
  const results = [];
  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    const prev = idx > 0 ? tokens[idx - 1] : null;
    if (tok.type !== 'ident' || tok.value !== 'require') continue;
    if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) continue;
    const next = tokens[idx + 1];
    if (next && next.type === 'punct' && next.value === '(') {
      const argSpec = extractCallArgSpecifier(tokens, idx + 1);
      if (argSpec) {
        results.push({ ...argSpec, kind: 'require' });
      }
    }
  }
  return results;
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
