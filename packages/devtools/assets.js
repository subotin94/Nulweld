// @ts-check
/**
 * Hardened static asset server and XSS-safe HTML shell renderer for `@nulweld/devtools`.
 *
 * Security invariants:
 * - Strict path-traversal, encoded-traversal (`%2e%2e`, `%252e`), backslash, null-byte,
 *   dotfile, and symlink-escape rejection (`403 Forbidden`).
 * - Explicit scope allowlist (`devtools/client`, `client`, `core`, `components`, `styles`)
 *   and explicit web-asset extension allowlist (blocks server code, `package.json`, `.d.ts`, `.md`).
 * - Zero external CDN URLs, zero inline `<script>` tags, strict HTML escaping on all
 *   dynamic configuration/title strings.
 * Zero external dependencies.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  hasUnsafePath,
  normalizePath,
  resolveStaticSafePath,
} from '../server/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PACKAGES_DIR = path.resolve(__dirname, '..');

/**
 * Resolve a sibling Nulweld package directory, preferring the monorepo sibling path
 * and falling back to `import.meta.resolve(pkgSpecifier)` when installed standalone.
 * @param {string} siblingName
 * @param {string} pkgSpecifier
 * @returns {string}
 */
function resolveSiblingPackageDir(siblingName, pkgSpecifier) {
  const monorepoDir = path.resolve(PACKAGES_DIR, siblingName);
  if (fs.existsSync(monorepoDir)) {
    return monorepoDir;
  }
  try {
    const resolvedUrl = import.meta.resolve(pkgSpecifier);
    if (resolvedUrl && resolvedUrl.startsWith('file:')) {
      return path.dirname(fileURLToPath(resolvedUrl));
    }
  } catch {
    // fallback to monorepo dir
  }
  return monorepoDir;
}

const ASSET_SCOPES = Object.freeze({
  'devtools/client': path.resolve(__dirname, 'client'),
  client: path.resolve(__dirname, 'client'),
  core: resolveSiblingPackageDir('core', '@nulweld/web'),
  components: resolveSiblingPackageDir('components', '@nulweld/components'),
  styles: resolveSiblingPackageDir('styles', '@nulweld/styles/tokens.css'),
});

const ALLOWED_EXTENSIONS = Object.freeze(
  new Set(['.js', '.mjs', '.css', '.svg', '.png', '.ico', '.woff2'])
);

const DENIED_FILENAMES = Object.freeze(
  new Set(['package.json', 'sync-styles.mjs', 'sync-manifest.json'])
);

/** @type {Record<string, string>} */
const MIME_TYPES = Object.freeze({
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
});

const JS_REGEX_BEFORE_PUNCT = new Set([
  '(', '[', '{', '${', ',', ';', ':', '=', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>',
  '=>', '&&', '||', '??', '==', '!=', '===', '!==', '<=', '>=', '<<', '>>', '>>>', '**',
  '+=', '-=', '*=', '/=', '%=', '**=', '&&=', '||=', '??=', '&=', '|=', '^=', '<<=', '>>=', '>>>=',
  '...',
]);

const JS_REGEX_BEFORE_IDENT = new Set([
  'return', 'throw', 'case', 'in', 'typeof', 'void', 'delete', 'new', 'await', 'yield', 'else', 'do', 'instanceof',
]);

const JS_CONTROL_PAREN_WORDS = new Set(['if', 'while', 'for', 'with']);

const JS_MULTI_PUNCTS = [
  '>>>=', '===', '!==', '>>>', '<<=', '>>=', '**=', '&&=', '||=', '??=', '...',
  '=>', '<=', '>=', '==', '!=', '&&', '||', '??', '?.', '++', '--',
  '<<', '>>', '**', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
];

/**
 * @param {any} prevToken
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
 * @param {any} prevToken
 * @returns {boolean}
 */
function canPrecedeJsRegex(prevToken) {
  if (!prevToken) return true;
  if (prevToken.type === 'punct') {
    if (prevToken.value === ')') return Boolean(prevToken.parenWasControl);
    if (prevToken.value === '}') return Boolean(prevToken.braceWasBlock);
    if (prevToken.value === '!' && prevToken.isPostfixBang) return false;
    return JS_REGEX_BEFORE_PUNCT.has(prevToken.value);
  }
  if (prevToken.type === 'ident') {
    if (prevToken.isPropAccess) return false;
    return Boolean(prevToken.isForOfKeyword) || JS_REGEX_BEFORE_IDENT.has(prevToken.value);
  }
  return false;
}

/**
 * Decode a single JS string/template escape sequence starting at `backslashPos`.
 * @param {string} source
 * @param {number} backslashPos
 */
function decodeJsEscapeAt(source, backslashPos) {
  const next = source[backslashPos + 1];
  if (next === undefined) {
    return { decoded: '', nextIndex: backslashPos + 1 };
  }
  if (next === '\r') {
    return { decoded: '', nextIndex: backslashPos + (source[backslashPos + 2] === '\n' ? 3 : 2) };
  }
  if (next === '\n' || next === '\u2028' || next === '\u2029') {
    return { decoded: '', nextIndex: backslashPos + 2 };
  }
  switch (next) {
    case 'n': return { decoded: '\n', nextIndex: backslashPos + 2 };
    case 'r': return { decoded: '\r', nextIndex: backslashPos + 2 };
    case 't': return { decoded: '\t', nextIndex: backslashPos + 2 };
    case 'b': return { decoded: '\b', nextIndex: backslashPos + 2 };
    case 'f': return { decoded: '\f', nextIndex: backslashPos + 2 };
    case 'v': return { decoded: '\v', nextIndex: backslashPos + 2 };
    case '0': {
      const after = source[backslashPos + 2];
      if (!after || after < '0' || after > '7') {
        return { decoded: '\0', nextIndex: backslashPos + 2 };
      }
      break;
    }
    case '\\': return { decoded: '\\', nextIndex: backslashPos + 2 };
    case "'": return { decoded: "'", nextIndex: backslashPos + 2 };
    case '"': return { decoded: '"', nextIndex: backslashPos + 2 };
    case '`': return { decoded: '`', nextIndex: backslashPos + 2 };
    case 'x': {
      const hex = source.slice(backslashPos + 2, backslashPos + 4);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        return { decoded: String.fromCharCode(parseInt(hex, 16)), nextIndex: backslashPos + 4 };
      }
      return { decoded: 'x', nextIndex: backslashPos + 2 };
    }
    case 'u': {
      if (source[backslashPos + 2] === '{') {
        const closeBrace = source.indexOf('}', backslashPos + 3);
        if (closeBrace !== -1) {
          const hex = source.slice(backslashPos + 3, closeBrace);
          if (/^[0-9a-fA-F]+$/.test(hex)) {
            const cp = parseInt(hex, 16);
            if (cp >= 0 && cp <= 0x10ffff) {
              return { decoded: String.fromCodePoint(cp), nextIndex: closeBrace + 1 };
            }
          }
        }
      } else {
        const hex = source.slice(backslashPos + 2, backslashPos + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          return { decoded: String.fromCharCode(parseInt(hex, 16)), nextIndex: backslashPos + 6 };
        }
      }
      return { decoded: 'u', nextIndex: backslashPos + 2 };
    }
    default:
      break;
  }
  return { decoded: next, nextIndex: backslashPos + 2 };
}

/**
 * Lightweight zero-dependency JS tokenizer skipping comments, string/template bodies,
 * and regex literals so ESM specifier rewriting never corrupts non-import code.
 * @param {string} source
 */
function tokenizeJsForImports(source) {
  /** @type {any[]} */
  const tokens = [];
  const len = source.length;
  let i = 0;
  /** @type {Array<{ isControl: boolean, isForHeader: boolean, sawSemi: boolean }>} */
  const parenStack = [];
  /** @type {boolean[]} */
  const braceIsBlockStack = [];
  let prevWasFor = false;

  function scanTemplate() {
    i++; // skip opening backtick
    let staticValue = '';
    let hasExpressions = false;
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        const esc = decodeJsEscapeAt(source, i);
        if (!hasExpressions) staticValue += esc.decoded;
        i = esc.nextIndex;
        continue;
      }
      if (ch === '`') {
        i++;
        return { staticValue, hasExpressions };
      }
      if (ch === '$' && source[i + 1] === '{') {
        hasExpressions = true;
        prevWasFor = false;
        tokens.push({ type: 'punct', value: '${', start: i, end: i + 2 });
        i += 2;
        scanCode(true);
        continue;
      }
      if (!hasExpressions) staticValue += ch;
      i++;
    }
    return { staticValue, hasExpressions };
  }

  /** @param {boolean} stopAtCloseBrace */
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
          if (source[i] === '\n') sawLineBreak = true;
          i++;
        }
        i += 2;
        continue;
      }

      const hadLineBreak = sawLineBreak;
      sawLineBreak = false;

      if (ch === "'" || ch === '"') {
        const quote = ch;
        const start = i;
        i++;
        let value = '';
        while (i < len && source[i] !== quote) {
          if (source[i] === '\\') {
            const esc = decodeJsEscapeAt(source, i);
            value += esc.decoded;
            i = esc.nextIndex;
            continue;
          }
          if (source[i] === '\n') break;
          value += source[i];
          i++;
        }
        if (source[i] === quote) i++;
        tokens.push({ type: 'string', value, quote, start, end: i });
        continue;
      }

      if (ch === '`') {
        const start = i;
        const tplTok = {
          type: 'template',
          value: '',
          hasExpressions: false,
          quote: '`',
          start,
          end: i,
          endTokenIndex: tokens.length + 1,
        };
        tokens.push(tplTok);
        prevWasFor = false;
        const tplInfo = scanTemplate();
        tplTok.value = tplInfo.hasExpressions ? '' : tplInfo.staticValue;
        tplTok.hasExpressions = tplInfo.hasExpressions;
        tplTok.end = i;
        tplTok.endTokenIndex = tokens.length;
        prevWasFor = false;
        continue;
      }

      if (ch === '/' && canPrecedeJsRegex(tokens[tokens.length - 1])) {
        const start = i;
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
            break;
          }
          i++;
        }
        tokens.push({ type: 'regex', value: '', start, end: i });
        continue;
      }

      if (stopAtCloseBrace) {
        if (ch === '{') {
          braceDepth++;
        } else if (ch === '}') {
          if (braceDepth === 0) {
            prevWasFor = false;
            tokens.push({ type: 'punct', value: '}', braceWasBlock: false, start: i, end: i + 1 });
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
        tokens.push({ type: 'ident', value: word, isPropAccess, isForOfKeyword, start, end: i });
        continue;
      }

      if (/[0-9]/.test(ch)) {
        const start = i;
        i++;
        while (i < len && /[0-9a-zA-Z_.]/.test(source[i])) i++;
        prevWasFor = false;
        tokens.push({ type: 'number', value: source.slice(start, i), start, end: i });
        continue;
      }

      let matchedMulti = '';
      for (let m = 0; m < JS_MULTI_PUNCTS.length; m++) {
        if (source.startsWith(JS_MULTI_PUNCTS[m], i)) {
          matchedMulti = JS_MULTI_PUNCTS[m];
          break;
        }
      }
      if (matchedMulti) {
        prevWasFor = false;
        tokens.push({ type: 'punct', value: matchedMulti, start: i, end: i + matchedMulti.length });
        i += matchedMulti.length;
        continue;
      }

      const prevTok = tokens[tokens.length - 1];
      if (ch === '(') {
        const isControl =
          prevWasFor ||
          (prevTok?.type === 'ident' && !prevTok.isPropAccess && JS_CONTROL_PAREN_WORDS.has(prevTok.value));
        parenStack.push({ isControl, isForHeader: prevWasFor, sawSemi: false });
        prevWasFor = false;
        tokens.push({ type: 'punct', value: '(', start: i, end: i + 1 });
      } else if (ch === ')') {
        const frame = parenStack.length > 0 ? parenStack.pop() : null;
        prevWasFor = false;
        tokens.push({ type: 'punct', value: ')', parenWasControl: Boolean(frame?.isControl), start: i, end: i + 1 });
      } else if (ch === '{') {
        const isBlock =
          !prevTok ||
          (prevTok.type === 'punct' && (prevTok.value === ')' || prevTok.value === '=>' || prevTok.value === ';' || prevTok.value === '}')) ||
          (prevTok.type === 'ident' && !prevTok.isPropAccess && (prevTok.value === 'else' || prevTok.value === 'do' || (!prevTok.isForOfKeyword && !JS_REGEX_BEFORE_IDENT.has(prevTok.value))));
        braceIsBlockStack.push(isBlock);
        prevWasFor = false;
        tokens.push({ type: 'punct', value: '{', start: i, end: i + 1 });
      } else if (ch === '}') {
        const braceWasBlock = braceIsBlockStack.length > 0 ? braceIsBlockStack.pop() : true;
        prevWasFor = false;
        tokens.push({ type: 'punct', value: '}', braceWasBlock, start: i, end: i + 1 });
      } else if (ch === '!') {
        const isPostfixBang = !hadLineBreak && !canPrecedeJsRegex(prevTok);
        prevWasFor = false;
        tokens.push({ type: 'punct', value: '!', isPostfixBang, start: i, end: i + 1 });
      } else {
        if (ch === ';' && parenStack.length > 0 && parenStack[parenStack.length - 1].isForHeader) {
          parenStack[parenStack.length - 1].sawSemi = true;
        }
        prevWasFor = false;
        tokens.push({ type: 'punct', value: ch, start: i, end: i + 1 });
      }
      i++;
    }
  }

  scanCode(false);
  return tokens;
}

/**
 * Extract static/re-export/side-effect/dynamic ES module specifier token spans from JS source.
 * @param {string} source
 * @returns {Array<{ specifier: string, start: number, end: number, quote: string }>}
 */
function extractEsmSpecifiers(source) {
  const tokens = tokenizeJsForImports(source);
  /** @type {Array<{ specifier: string, start: number, end: number, quote: string }>} */
  const results = [];

  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    if (tok.type !== 'ident' || tok.isPropAccess) continue;

    if (tok.value === 'import') {
      const next = tokens[idx + 1];
      if (!next) continue;
      if (next.type === 'punct' && next.value === '.') continue;

      if (next.type === 'string') {
        results.push({ specifier: next.value, start: next.start, end: next.end, quote: next.quote });
        continue;
      }

      if (next.type === 'punct' && next.value === '(') {
        let argIdx = idx + 2;
        let extraParens = 0;
        while (tokens[argIdx]?.type === 'punct' && tokens[argIdx].value === '(') {
          extraParens++;
          argIdx++;
        }
        const arg = tokens[argIdx];
        if (!arg) continue;
        let closeIdx = arg.type === 'template' && typeof arg.endTokenIndex === 'number'
          ? arg.endTokenIndex
          : argIdx + 1;
        let balanced = true;
        for (let p = 0; p < extraParens; p++) {
          if (!(tokens[closeIdx]?.type === 'punct' && tokens[closeIdx].value === ')')) {
            balanced = false;
            break;
          }
          closeIdx++;
        }
        const afterArg = balanced ? tokens[closeIdx] : null;
        if (afterArg && afterArg.type === 'punct' && (afterArg.value === ')' || afterArg.value === ',')) {
          if (arg.type === 'string') {
            results.push({ specifier: arg.value, start: arg.start, end: arg.end, quote: arg.quote });
          } else if (arg.type === 'template' && !arg.hasExpressions) {
            results.push({ specifier: arg.value, start: arg.start, end: arg.end, quote: '`' });
          }
        }
        continue;
      }

      const isStaticImportStart =
        next.type === 'ident' ||
        (next.type === 'punct' && (next.value === '{' || next.value === '*'));
      if (!isStaticImportStart) continue;

      let scan = idx + 1;
      let depth = 0;
      while (scan < tokens.length) {
        const t = tokens[scan];
        if (t.type === 'punct' && (t.value === '{' || t.value === '(')) {
          depth++;
        } else if (t.type === 'punct' && (t.value === '}' || t.value === ')')) {
          if (depth === 0) break;
          depth--;
        } else if (depth === 0 && t.type === 'punct' && t.value === ';') {
          break;
        } else if (depth === 0 && t.type === 'ident' && t.value === 'from') {
          const specTok = tokens[scan + 1];
          if (specTok && specTok.type === 'string') {
            results.push({ specifier: specTok.value, start: specTok.start, end: specTok.end, quote: specTok.quote });
            break;
          }
        }
        scan++;
      }
      continue;
    }

    if (tok.value === 'export') {
      let nextIdx = idx + 1;
      if (tokens[nextIdx]?.type === 'ident' && tokens[nextIdx].value === 'type') {
        nextIdx++;
      }
      const next = tokens[nextIdx];
      if (!next || next.type !== 'punct' || (next.value !== '*' && next.value !== '{')) continue;

      if (next.value === '{') {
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
            results.push({ specifier: specTok.value, start: specTok.start, end: specTok.end, quote: specTok.quote });
          }
        }
        continue;
      }

      let scan = nextIdx + 1;
      if (tokens[scan]?.type === 'ident' && tokens[scan].value === 'as') {
        scan += 2;
      }
      if (tokens[scan]?.type === 'ident' && tokens[scan].value === 'from') {
        const specTok = tokens[scan + 1];
        if (specTok && specTok.type === 'string') {
          results.push({ specifier: specTok.value, start: specTok.start, end: specTok.end, quote: specTok.quote });
        }
      }
    }
  }

  return results;
}

/**
 * Validate a subpath under `@nulweld/web/<subpath>` or `@nulweld/components/<subpath>` before rewriting.
 * @param {string} sub
 * @returns {boolean}
 */
function isSafeBareSubpath(sub) {
  if (!sub || sub.includes('\\') || sub.includes('\0')) return false;
  const lower = sub.toLowerCase();
  if (!lower.endsWith('.js') && !lower.endsWith('.mjs')) return false;
  const parts = sub.split('/');
  if (parts.length === 0) return false;
  for (const part of parts) {
    if (!part || part.startsWith('.') || part === '..') return false;
  }
  return true;
}

/**
 * Map a bare `@nulweld/web` or `@nulweld/components` specifier to its canonical virtual path under `<basePath>/assets/`.
 * @param {string} specifier
 * @returns {{ target: string, suffix: string } | null}
 */
function resolveBareAssetTarget(specifier) {
  if (typeof specifier !== 'string' || !specifier.startsWith('@nulweld/')) return null;
  const suffixIdx = specifier.search(/[?#]/);
  const clean = suffixIdx === -1 ? specifier : specifier.slice(0, suffixIdx);
  const suffix = suffixIdx === -1 ? '' : specifier.slice(suffixIdx);

  if (clean === '@nulweld/web') {
    return { target: 'assets/core/index.js', suffix };
  }
  if (clean === '@nulweld/web/jsx-runtime' || clean === '@nulweld/web/jsx-dev-runtime') {
    return { target: 'assets/core/jsx-runtime.js', suffix };
  }
  if (clean.startsWith('@nulweld/web/')) {
    const sub = clean.slice('@nulweld/web/'.length);
    return isSafeBareSubpath(sub) ? { target: `assets/core/${sub}`, suffix } : null;
  }

  if (clean === '@nulweld/components') {
    return { target: 'assets/components/index.js', suffix };
  }
  if (clean.startsWith('@nulweld/components/')) {
    const sub = clean.slice('@nulweld/components/'.length);
    return isSafeBareSubpath(sub) ? { target: `assets/components/${sub}`, suffix } : null;
  }

  return null;
}

/**
 * Compute a browser-valid relative ES module URL from one virtual mount path to another.
 * Always prefixes `./` when the target is in the same directory so browsers never treat it as bare.
 * @param {string} fromVirtualFile
 * @param {string} targetVirtualFile
 * @returns {string}
 */
function toRelativeModuleUrl(fromVirtualFile, targetVirtualFile) {
  const fromDir = path.posix.dirname(fromVirtualFile);
  const rel = path.posix.relative(fromDir, targetVirtualFile);
  if (rel.startsWith('./') || rel.startsWith('../')) return rel;
  return `./${rel}`;
}

/**
 * Determine the virtual path of a served asset relative to `<basePath>` (distinguishing
 * `<basePath>/assets/<scope>/...` from the legacy `<basePath>/client/...` alias).
 * @param {any} ctx
 * @param {string} scopeKey
 * @param {string[]} relSegments
 * @returns {string}
 */
function computeVirtualAssetPath(ctx, scopeKey, relSegments) {
  const cleanScope = String(scopeKey || '').replace(/^\/+|\/+$/g, '');
  const relPosix = relSegments.join('/');
  const canonicalSubPath = cleanScope ? `${cleanScope}/${relPosix}` : relPosix;

  if (cleanScope === 'client') {
    const routePath = typeof ctx?.route?.path === 'string' ? normalizePath(ctx.route.path) : '';
    if (routePath.endsWith('/client/*filepath')) {
      return canonicalSubPath;
    }
    if (routePath.endsWith('/assets/*filepath')) {
      return `assets/${canonicalSubPath}`;
    }
    const rawReqPath = extractRawPathOnly(ctx?.url?.pathname || ctx?.rawUrl || '');
    let decodedReqPath = rawReqPath;
    try {
      decodedReqPath = decodeURIComponent(rawReqPath);
    } catch {
      // keep raw path if undecodable
    }
    const normReqPath = decodedReqPath ? normalizePath(decodedReqPath) : '';
    const assetsSuffix = `/assets/${canonicalSubPath}`;
    if (normReqPath === assetsSuffix || normReqPath.endsWith(assetsSuffix)) {
      return `assets/${canonicalSubPath}`;
    }
    return canonicalSubPath;
  }

  return `assets/${canonicalSubPath}`;
}

/**
 * Rewrite bare `@nulweld/web` and `@nulweld/components` ES module specifiers inside served `.js`/`.mjs`
 * browser assets to canonical relative URLs so published npm installs boot under strict CSP
 * without an inline importmap. Returns `null` when no rewrites are needed.
 * @param {string} source
 * @param {string} virtualFilePath
 * @returns {string | null}
 */
function rewriteDevToolsJsSpecifiers(source, virtualFilePath) {
  if (!source.includes('@nulweld/') && !source.includes('\\x') && !source.includes('\\u')) {
    return null;
  }
  const specifiers = extractEsmSpecifiers(source);
  if (specifiers.length === 0) return null;

  /** @type {Array<{ start: number, end: number, replacement: string }>} */
  const replacements = [];
  for (const entry of specifiers) {
    const targetInfo = resolveBareAssetTarget(entry.specifier);
    if (!targetInfo) continue;
    const relUrl = toRelativeModuleUrl(virtualFilePath, targetInfo.target) + targetInfo.suffix;
    let escaped = relUrl
      .replace(/\\/g, '\\\\')
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
    if (entry.quote === "'") escaped = escaped.replace(/'/g, "\\'");
    else if (entry.quote === '"') escaped = escaped.replace(/"/g, '\\"');
    else if (entry.quote === '`') escaped = escaped.replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
    replacements.push({
      start: entry.start,
      end: entry.end,
      replacement: `${entry.quote}${escaped}${entry.quote}`,
    });
  }

  if (replacements.length === 0) return null;

  replacements.sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  for (const rep of replacements) {
    if (rep.start < cursor) continue;
    out += source.slice(cursor, rep.start) + rep.replacement;
    cursor = rep.end;
  }
  out += source.slice(cursor);
  return out;
}

/**
 * HTML-escape a string for safe inclusion in HTML text content or quoted attributes.
 * @param {unknown} input
 * @returns {string}
 */
export function escapeHtml(input) {
  const str = String(input ?? '');
  let out = '';
  let last = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    let rep = '';
    if (ch === 38) rep = '&amp;';       // &
    else if (ch === 60) rep = '&lt;';   // <
    else if (ch === 62) rep = '&gt;';   // >
    else if (ch === 34) rep = '&quot;'; // "
    else if (ch === 39) rep = '&#39;';  // '
    if (rep) {
      if (i > last) out += str.slice(last, i);
      out += rep;
      last = i + 1;
    }
  }
  return last === 0 ? str : out + str.slice(last);
}

/**
 * Safely serialize JSON for embedding in HTML / script contexts.
 * Escapes `<`, `>`, `&`, `\u2028`, `\u2029` to prevent `</script>` breakouts.
 * @param {unknown} value
 * @returns {string}
 */
export function safeSerializeJson(value) {
  return (JSON.stringify(value) ?? 'null')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Normalize a raw request URL or pathname into its path-only component (preserving raw `..` / `%2e`).
 * @param {string} rawUrl
 * @returns {string}
 */
function extractRawPathOnly(rawUrl) {
  const s = String(rawUrl || '').split(/[?#]/, 1)[0];
  if (/^https?:\/\//i.test(s)) {
    return s.replace(/^https?:\/\/[^/?#]+/i, '') || '/';
  }
  return s;
}

/**
 * Evaluate RFC 9110 §13.1.2 `If-None-Match` weak comparison against `currentEtag`
 * (supporting `*`, weak `W/"..."`, strong `"..."`, and comma-separated ETag lists).
 * @param {string | null | undefined} ifNoneMatchHeader
 * @param {string} currentEtag
 * @returns {boolean}
 */
function matchesIfNoneMatch(ifNoneMatchHeader, currentEtag) {
  if (!ifNoneMatchHeader || typeof ifNoneMatchHeader !== 'string') return false;
  const trimmed = ifNoneMatchHeader.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;
  const currentOpaque = currentEtag.replace(/^W\//, '');
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i <= trimmed.length; i++) {
    const ch = i < trimmed.length ? trimmed[i] : ',';
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      const token = trimmed.slice(start, i).trim();
      start = i + 1;
      if (/^(?:W\/)?"[^"]*"$/.test(token) && token.replace(/^W\//, '') === currentOpaque) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Traversal-only path detector (blocks raw/multi-encoded `..`, `%2f`, `%5c`, `\`, `\0`, and control chars)
 * without rejecting colons (`:`), so middleware pre-checks never interfere with unrelated custom-verb routes
 * (e.g. `/api/orders/42:cancel`) while still blocking all traversal before URL normalization.
 * @param {string} rawInput
 * @returns {boolean}
 */
export function isUnsafeTraversalPath(rawInput) {
  if (typeof rawInput !== 'string') return true;
  const raw = extractRawPathOnly(rawInput);

  let cur = raw;
  for (let pass = 0; pass < 5; pass++) {
    if (/[\u0000-\u001f\u007f]/.test(cur)) return true;
    if (cur.includes('\\')) return true;
    if (/%2f|%5c|%00/i.test(cur)) return true;
    for (const seg of cur.split('/')) {
      if (seg === '..') return true;
      const lower = seg.toLowerCase();
      if (lower === '%2e%2e' || lower === '.%2e' || lower === '%2e.') return true;
    }

    let next;
    try {
      next = decodeURIComponent(cur);
    } catch {
      return true;
    }
    if (next === cur) {
      return false;
    }
    cur = next;
  }

  if (/[\u0000-\u001f\u007f]/.test(cur) || cur.includes('\\') || cur.split('/').some((seg) => seg === '..')) {
    return true;
  }
  try {
    if (decodeURIComponent(cur) !== cur) return true;
  } catch {
    return true;
  }
  return false;
}

/**
 * Extended unsafe-path detector for filesystem assets covering raw and arbitrarily multi-encoded
 * traversal (`..`, `%2e%2e`, `%252e`, `%25252e`, etc.), encoded path separators (`%2f`, `%5c`),
 * colons (`:`, `%3a`), null bytes, control characters, and backslashes via iterative decoding.
 * @param {string} rawInput
 * @returns {boolean}
 */
export function isUnsafeAssetPath(rawInput) {
  if (typeof rawInput !== 'string') return true;
  if (isUnsafeTraversalPath(rawInput)) return true;
  const raw = extractRawPathOnly(rawInput);

  let cur = raw;
  for (let pass = 0; pass < 5; pass++) {
    if (hasUnsafePath(cur)) return true;
    let next;
    try {
      next = decodeURIComponent(cur);
    } catch {
      return true;
    }
    if (next === cur) {
      return false;
    }
    cur = next;
  }
  return hasUnsafePath(cur);
}

/**
 * Render the XSS-safe HTML5 shell for the Nulweld UI Fluent Developer Portal.
 * Passes configuration via an escaped `<meta>` tag so zero inline `<script>` tags are required.
 *
 * @param {{
 *   title?: string,
 *   basePath?: string,
 *   manifestPath?: string,
 *   defaultTheme?: 'default' | 'dark',
 * }} [options]
 * @returns {string}
 */
export function renderDevToolsHtml(options = {}) {
  const title = String(options.title || 'Nulweld API Explorer');
  const basePath = normalizePath(options.basePath || '/__devtools');
  const assetPrefix = basePath === '/' ? '/assets' : `${basePath}/assets`;
  const manifestPath = options.manifestPath || (basePath === '/' ? '/api/manifest.json' : `${basePath}/api/manifest.json`);
  const defaultTheme = options.defaultTheme === 'dark' ? 'dark' : 'default';
  const themeClass = defaultTheme === 'dark' ? 'nc-theme-dark' : 'nc-theme-default';

  const configPayload = JSON.stringify({
    title,
    basePath,
    assetPrefix,
    manifestPath,
    defaultTheme,
  });

  return `<!doctype html>
<html lang="en" class="${escapeHtml(themeClass)}" data-nc-theme="${escapeHtml(defaultTheme)}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <meta name="nulweld-devtools-config" content="${escapeHtml(configPayload)}">
  <title>${escapeHtml(title)}</title>
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 512 512'%3E%3Crect width='512' height='512' rx='96' fill='%235BA3E6'/%3E%3Cg transform='translate(96 96) scale(7.2727)'%3E%3Cpath d='M2 8.8L12.2 24V43H2V8.8Z' fill='%23ffffff'/%3E%3Cpath d='M2 1H13.8L42 43H30.2L2 1Z' fill='%23ffffff'/%3E%3Cpath d='M31.8 1H42V35.2L31.8 20V1Z' fill='%23ffffff'/%3E%3C/g%3E%3C/svg%3E">
  <link rel="stylesheet" href="${escapeHtml(assetPrefix)}/styles/nulweld-styles.css">
  <link rel="stylesheet" href="${escapeHtml(assetPrefix)}/devtools/client/devtools.css">
</head>
<body class="dt-body">
  <div id="devtools-root" class="dt-boot-shell" role="application" aria-label="${escapeHtml(title)}">
    <div class="dt-boot-loading">
      <div class="dt-boot-title">${escapeHtml(title)}</div>
      <div class="dt-boot-sub">Loading Nulweld Developer Portal&#8230;</div>
    </div>
  </div>
  <script type="module" src="${escapeHtml(assetPrefix)}/devtools/client/app.js"></script>
</body>
</html>
`;
}

/**
 * Internal asset resolution returning scope & normalized relative segments alongside the safe file path.
 * @param {string} rawAssetSubpath
 * @param {Record<string, string>} [scopeMap]
 */
function resolveDevToolsAssetInternal(rawAssetSubpath, scopeMap = ASSET_SCOPES) {
  if (typeof rawAssetSubpath !== 'string' || rawAssetSubpath.length === 0) {
    return { ok: false, status: /** @type {const} */ (404), reason: 'Empty asset path' };
  }
  if (isUnsafeAssetPath(rawAssetSubpath)) {
    return { ok: false, status: /** @type {const} */ (403), reason: 'Path traversal or unsafe path rejected' };
  }

  let decoded;
  try {
    decoded = decodeURIComponent(rawAssetSubpath.split(/[?#]/, 1)[0]);
  } catch {
    return { ok: false, status: /** @type {const} */ (403), reason: 'Malformed URI encoding' };
  }

  if (decoded.startsWith('//')) {
    return { ok: false, status: /** @type {const} */ (404), reason: 'Non-canonical asset path' };
  }

  const trimmed = decoded.startsWith('/') ? decoded.slice(1) : decoded;
  if (!trimmed) {
    return { ok: false, status: /** @type {const} */ (404), reason: 'Empty asset path' };
  }

  // Match longest scope prefix first (`devtools/client` before `client`)
  const scopeKeys = Object.keys(scopeMap).sort((a, b) => b.length - a.length);
  let matchedScope = null;
  let matchedRoot = null;
  let relWithinScope = null;

  for (const key of scopeKeys) {
    if (trimmed === key) {
      return { ok: false, status: /** @type {const} */ (403), reason: 'Directory access denied' };
    }
    if (trimmed.startsWith(`${key}/`)) {
      matchedScope = key;
      matchedRoot = scopeMap[key];
      relWithinScope = trimmed.slice(key.length + 1);
      break;
    }
  }

  if (!matchedScope || !matchedRoot || !relWithinScope) {
    return { ok: false, status: /** @type {const} */ (403), reason: 'Unknown or disallowed asset scope' };
  }

  // Reject trailing or repeated slashes so relative ESM import depths stay canonical
  if (relWithinScope.startsWith('/') || relWithinScope.endsWith('/') || relWithinScope.includes('//')) {
    return { ok: false, status: /** @type {const} */ (404), reason: 'Non-canonical asset path' };
  }

  // Reject dotfiles & denied filenames anywhere in the relative path
  const segments = relWithinScope.split('/');
  if (segments.length === 0 || segments.some((seg) => seg.length === 0)) {
    return { ok: false, status: /** @type {const} */ (404), reason: 'Missing file segment' };
  }
  for (const seg of segments) {
    if (seg.startsWith('.') || seg === '..') {
      return { ok: false, status: /** @type {const} */ (403), reason: 'Dotfile or traversal segment rejected' };
    }
  }

  const fileName = segments[segments.length - 1].toLowerCase();
  if (DENIED_FILENAMES.has(fileName) || fileName.endsWith('.d.ts')) {
    return { ok: false, status: /** @type {const} */ (403), reason: 'Disallowed file type' };
  }

  const ext = path.extname(fileName);
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return { ok: false, status: /** @type {const} */ (403), reason: `Disallowed asset extension "${ext || '(none)'}"` };
  }

  // Canonicalize matchedRoot so symlinked deploy/repo roots compute clean relative paths
  const resolvedRoot = path.resolve(matchedRoot);
  let realRoot = resolvedRoot;
  if (fs.existsSync(resolvedRoot)) {
    try {
      realRoot = fs.realpathSync.native(resolvedRoot);
    } catch {
      return { ok: false, status: /** @type {const} */ (403), reason: 'Unable to canonicalize allowed asset root' };
    }
  }

  const safePath = resolveStaticSafePath(realRoot, `/${relWithinScope}`);
  if (!safePath) {
    return { ok: false, status: /** @type {const} */ (403), reason: 'Resolved path escaped allowed root' };
  }

  // Re-verify resolved relative segments against canonical realRoot have no dotfile/traversal segments
  const resolvedRel = path.relative(realRoot, safePath);
  if (!resolvedRel || resolvedRel.startsWith('..') || path.isAbsolute(resolvedRel)) {
    return { ok: false, status: /** @type {const} */ (403), reason: 'Resolved path escaped allowed root' };
  }
  const resolvedParts = resolvedRel.split(/[\\/]+/).filter(Boolean);
  if (resolvedParts.some((seg) => seg.startsWith('.') || seg === '..')) {
    return { ok: false, status: /** @type {const} */ (403), reason: 'Resolved dotfile segment rejected' };
  }

  // Re-validate filename, denied filenames, `.d.ts`, and extension AFTER symlink resolution
  // so intra-scope symlinks (e.g. `alias.js -> package.json`) can never bypass allowlists
  const resolvedFileName = path.basename(safePath).toLowerCase();
  if (DENIED_FILENAMES.has(resolvedFileName) || resolvedFileName.endsWith('.d.ts')) {
    return { ok: false, status: /** @type {const} */ (403), reason: 'Disallowed resolved file type' };
  }
  const resolvedExt = path.extname(resolvedFileName);
  if (!ALLOWED_EXTENSIONS.has(resolvedExt)) {
    return { ok: false, status: /** @type {const} */ (403), reason: `Disallowed resolved asset extension "${resolvedExt || '(none)'}"` };
  }

  return { ok: true, filePath: safePath, ext: resolvedExt, scopeKey: matchedScope, relSegments: segments };
}

/**
 * Resolve an asset subpath (e.g. `devtools/client/app.js`, `core/index.js`, `styles/tokens.css`,
 * or `client/app.js`) to an absolute file path strictly inside the allowed package directory.
 *
 * Returns:
 * - `{ ok: true, filePath: string, ext: string }`
 * - `{ ok: false, status: 403 | 404, reason: string }`
 *
 * @param {string} rawAssetSubpath
 * @param {Record<string, string>} [scopeMap]
 */
export function resolveDevToolsAsset(rawAssetSubpath, scopeMap = ASSET_SCOPES) {
  const res = resolveDevToolsAssetInternal(rawAssetSubpath, scopeMap);
  if (!res.ok) {
    return { ok: false, status: res.status, reason: res.reason };
  }
  return { ok: true, filePath: res.filePath, ext: res.ext };
}

const JS_ASSET_CACHE_MAX_ENTRIES = 128;

/** @type {Map<string, { outBuf: Buffer, etag: string }>} */
const jsAssetRewriteCache = new Map();

/**
 * Check whether an fs error indicates a missing/non-file target (TOCTOU race after `stat`).
 * @param {unknown} err
 * @returns {boolean}
 */
function isMissingFileError(err) {
  const code = /** @type {any} */ (err)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR';
}

/**
 * Serve a validated asset path as a Web `Response` with ETag, `nosniff`, and `HEAD`/`304` support.
 * For `.js`/`.mjs` assets, rewrites bare `@nulweld/web` and `@nulweld/components` ES module specifiers to
 * canonical relative URLs before computing `ETag` and `Content-Length` (for both `GET` and `HEAD`).
 * @param {any} ctx
 * @param {string} rawSubPath
 * @param {Record<string, string>} [scopeMap]
 * @returns {Promise<Response>}
 */
export async function serveDevToolsAssetResponse(ctx, rawSubPath, scopeMap = ASSET_SCOPES) {
  const rawUrl = String(ctx?.rawUrl || ctx?.url?.pathname || '');
  if (rawUrl && isUnsafeAssetPath(rawUrl)) {
    return new Response('Forbidden', {
      status: 403,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  const resolved = resolveDevToolsAssetInternal(rawSubPath, scopeMap);
  if (!resolved.ok) {
    return new Response(resolved.status === 403 ? 'Forbidden' : 'Not Found', {
      status: resolved.status,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  const rawPathOnly = rawUrl ? extractRawPathOnly(rawUrl) : '';
  if (rawPathOnly && (rawPathOnly.endsWith('/') || rawPathOnly.includes('//'))) {
    return new Response('Not Found', {
      status: 404,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  let stat;
  try {
    stat = await fs.promises.stat(resolved.filePath);
  } catch {
    return new Response('Not Found', {
      status: 404,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  if (!stat.isFile()) {
    return new Response('Not Found', {
      status: 404,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  const contentType = MIME_TYPES[resolved.ext] || 'application/octet-stream';
  const headers = new Headers();
  headers.set('content-type', contentType);
  headers.set('cache-control', 'no-cache');
  headers.set('x-content-type-options', 'nosniff');

  const isJsAsset = resolved.ext === '.js' || resolved.ext === '.mjs';
  if (isJsAsset) {
    const virtualFilePath = computeVirtualAssetPath(ctx, resolved.scopeKey, resolved.relSegments);
    const mtimeFloor = Math.floor(stat.mtimeMs);
    const cacheKey = `${resolved.filePath}|${virtualFilePath}|${stat.size}|${mtimeFloor}`;
    let cached = jsAssetRewriteCache.get(cacheKey);
    if (cached) {
      jsAssetRewriteCache.delete(cacheKey);
      jsAssetRewriteCache.set(cacheKey, cached);
    } else {
      let rawBuf;
      try {
        rawBuf = await fs.promises.readFile(resolved.filePath);
      } catch (err) {
        if (isMissingFileError(err)) {
          return new Response('Not Found', {
            status: 404,
            headers: {
              'content-type': 'text/plain; charset=utf-8',
              'x-content-type-options': 'nosniff',
            },
          });
        }
        throw err;
      }
      const rewritten = rewriteDevToolsJsSpecifiers(rawBuf.toString('utf8'), virtualFilePath);
      const outBuf = rewritten !== null ? Buffer.from(rewritten, 'utf8') : rawBuf;
      const etag =
        rewritten !== null
          ? `W/"${outBuf.byteLength}-${mtimeFloor}-${crypto.createHash('sha256').update(outBuf).digest('hex').slice(0, 12)}"`
          : `W/"${outBuf.byteLength}-${mtimeFloor}"`;
      cached = { outBuf, etag };
      if (rawBuf.byteLength === stat.size) {
        while (jsAssetRewriteCache.size >= JS_ASSET_CACHE_MAX_ENTRIES) {
          const oldestKey = jsAssetRewriteCache.keys().next().value;
          if (oldestKey === undefined) break;
          jsAssetRewriteCache.delete(oldestKey);
        }
        jsAssetRewriteCache.set(cacheKey, cached);
      }
    }

    headers.set('etag', cached.etag);

    const ifNoneMatch = ctx?.request?.headers?.get?.('if-none-match');
    if (matchesIfNoneMatch(ifNoneMatch, cached.etag)) {
      return new Response(null, { status: 304, headers });
    }

    headers.set('content-length', String(cached.outBuf.byteLength));
    if (ctx?.method === 'HEAD') {
      return new Response(null, { status: 200, headers });
    }
    return new Response(/** @type {any} */ (cached.outBuf), { status: 200, headers });
  }

  const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
  headers.set('etag', etag);

  const ifNoneMatch = ctx?.request?.headers?.get?.('if-none-match');
  if (matchesIfNoneMatch(ifNoneMatch, etag)) {
    return new Response(null, { status: 304, headers });
  }

  if (ctx?.method === 'HEAD') {
    headers.set('content-length', String(stat.size));
    return new Response(null, { status: 200, headers });
  }

  let buf;
  try {
    buf = await fs.promises.readFile(resolved.filePath);
  } catch (err) {
    if (isMissingFileError(err)) {
      return new Response('Not Found', {
        status: 404,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'x-content-type-options': 'nosniff',
        },
      });
    }
    throw err;
  }
  headers.set('content-length', String(buf.byteLength));
  return new Response(/** @type {any} */ (buf), { status: 200, headers });
}

/**
 * Match a raw request path cleanly at a leading or `globalPrefix` boundary for `<basePath>/assets/`
 * or `<basePath>/client/` without arbitrary substring `.includes()` matching.
 *
 * @param {string} pathStr
 * @param {string} assetsPrefix
 * @param {string} clientPrefix
 * @param {RegExp} prefixedAssetsRe
 * @param {RegExp} prefixedClientRe
 * @returns {{ kind: 'assets' | 'client', direct: boolean, subPath: string } | null}
 */
function matchDevToolsAssetPrefix(pathStr, assetsPrefix, clientPrefix, prefixedAssetsRe, prefixedClientRe) {
  if (pathStr.startsWith(assetsPrefix)) {
    return { kind: 'assets', direct: true, subPath: pathStr.slice(assetsPrefix.length) };
  }
  if (pathStr.startsWith(clientPrefix)) {
    return { kind: 'client', direct: true, subPath: pathStr.slice(clientPrefix.length) };
  }
  const mAssets = prefixedAssetsRe.exec(pathStr);
  if (mAssets) {
    return { kind: 'assets', direct: false, subPath: mAssets[1] };
  }
  const mClient = prefixedClientRe.exec(pathStr);
  if (mClient) {
    return { kind: 'client', direct: false, subPath: mClient[1] };
  }
  return null;
}

/**
 * Build raw, slash-collapsed, and non-separator segment-decoded views of a raw request pathname
 * for prefix matching BEFORE WHATWG URL dot-segment normalization.
 * Safely decodes percent-encoded non-separator bytes (`%61` -> `a`) while leaving `%2f`, `%5c`,
 * `%00`, and `..` intact (never collapsing `..` or introducing `/` or `\`).
 * @param {string} rawPathOnly
 * @returns {string[]}
 */
function buildPathMatchViews(rawPathOnly) {
  const views = [rawPathOnly];
  const collapsed = rawPathOnly.replace(/\/{2,}/g, '/');
  if (collapsed !== rawPathOnly) {
    views.push(collapsed);
  }
  if (collapsed.includes('%')) {
    const decoded = collapsed
      .split('/')
      .map((seg) => {
        if (!seg.includes('%')) return seg;
        return seg.replace(/(?:%(?!(?:2f|5c|00))[0-9a-f]{2})+/gi, (run) => {
          try {
            const dec = decodeURIComponent(run);
            if (dec.includes('/') || dec.includes('\\') || dec.includes('\0')) return run;
            return dec;
          } catch {
            return run;
          }
        });
      })
      .join('/');
    if (decoded !== collapsed && decoded !== rawPathOnly) {
      views.push(decoded);
    }
  }
  return views;
}

/**
 * Create middleware inspecting raw unnormalized request URLs under `<basePath>/assets/*`
 * and `<basePath>/client/*` BEFORE URL normalization collapses `..` segments.
 *
 * @param {{
 *   basePath?: string,
 *   globalPrefix?: string,
 *   rejectTraversalOnly?: boolean,
 * }} [options]
 */
export function createDevToolsAssetMiddleware(options = {}) {
  const basePath = normalizePath(options.basePath || '/__devtools');
  const explicitGlobalPrefix = options.globalPrefix ? normalizePath(options.globalPrefix) : '';
  const effectiveBase = explicitGlobalPrefix && explicitGlobalPrefix !== '/'
    ? (basePath === '/' ? explicitGlobalPrefix : `${explicitGlobalPrefix}${basePath}`)
    : basePath;
  const assetsPrefix = effectiveBase === '/' ? '/assets/' : `${effectiveBase}/assets/`;
  const clientPrefix = effectiveBase === '/' ? '/client/' : `${effectiveBase}/client/`;
  const rejectTraversalOnly = Boolean(options.rejectTraversalOnly);

  const escAssets = assetsPrefix.slice(1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escClient = clientPrefix.slice(1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const prefixedAssetsRe = new RegExp(`^\\/(?:[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*\\/){1,4}${escAssets}(.*)$`);
  const prefixedClientRe = new RegExp(`^\\/(?:[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*\\/){1,4}${escClient}(.*)$`);

  return async function devToolsAssetMiddleware(ctx, next) {
    if (ctx.method !== 'GET' && ctx.method !== 'HEAD') {
      return next();
    }

    const rawPathOnly = extractRawPathOnly(ctx.rawUrl || ctx.url?.pathname || '');
    const pathnameOnly = String(ctx.url?.pathname || '');

    let rawMatch = null;
    for (const candidatePath of buildPathMatchViews(rawPathOnly)) {
      rawMatch = matchDevToolsAssetPrefix(candidatePath, assetsPrefix, clientPrefix, prefixedAssetsRe, prefixedClientRe);
      if (rawMatch) break;
    }
    const normMatch = !rawMatch
      ? matchDevToolsAssetPrefix(pathnameOnly, assetsPrefix, clientPrefix, prefixedAssetsRe, prefixedClientRe)
      : null;

    if (!rawMatch && !normMatch) {
      return next();
    }

    const isDirectMatch = Boolean(rawMatch ? rawMatch.direct : normMatch?.direct);

    // In traversal-only mode or for non-direct prefixed matches (which fall through to `next()`),
    // block dot-segment/separator/null-byte traversal before URL normalization while letting clean
    // paths (and unrelated prefixed colon-verb routes) proceed to routing where DevToolsController
    // enforces full `isUnsafeAssetPath` (including colon rejection) on matched asset routes.
    const unsafe = rejectTraversalOnly || !isDirectMatch
      ? isUnsafeTraversalPath(rawPathOnly)
      : isUnsafeAssetPath(rawPathOnly);
    if (unsafe) {
      return new Response('Forbidden', {
        status: 403,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'x-content-type-options': 'nosniff',
        },
      });
    }

    if (rejectTraversalOnly || !isDirectMatch) {
      return next();
    }

    const active = rawMatch || normMatch;
    const subPath = active.kind === 'assets' ? active.subPath : `client/${active.subPath}`;
    return serveDevToolsAssetResponse(ctx, subPath);
  };
}
