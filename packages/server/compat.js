// @ts-check
/**
 * Node.js 24 LTS native feature detection with clean fallbacks for Node 22.21+.
 * Zero external dependencies, zero `eval` / `new Function`.
 */

import fs from 'node:fs';

export const ASYNC_DISPOSE =
  typeof Symbol.asyncDispose === 'symbol'
    ? Symbol.asyncDispose
    : Symbol.for('Symbol.asyncDispose');

export const DISPOSE =
  typeof Symbol.dispose === 'symbol'
    ? Symbol.dispose
    : Symbol.for('Symbol.dispose');

/**
 * Safe regex escaping using Node 24's native `RegExp.escape` when available.
 * @param {string} value
 * @returns {string}
 */
export function escapeRegExp(value) {
  const str = String(value);
  // @ts-ignore - RegExp.escape is native in Node 24+
  if (typeof RegExp.escape === 'function') {
    // @ts-ignore
    return RegExp.escape(str);
  }
  return str.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/**
 * Cross-realm error detection using Node 24's native `Error.isError` when available.
 * @param {unknown} value
 * @returns {value is Error}
 */
export function isError(value) {
  // @ts-ignore - Error.isError is native in Node 24+
  if (typeof Error.isError === 'function') {
    // @ts-ignore
    return Error.isError(value);
  }
  return value instanceof Error || Object.prototype.toString.call(value) === '[object Error]';
}

/** `NODE_ENV` values (trimmed, lowercased) that explicitly opt out of the production posture. */
export const NON_PRODUCTION_NODE_ENVS = Object.freeze(new Set(['development', 'dev', 'test', 'testing', 'local']));

let warnedUnsetNodeEnv = false;

/**
 * Detect whether the current process must use its production posture. Fails closed: anything
 * other than an explicit non-production `NODE_ENV` (`development`, `dev`, `test`, `testing`,
 * `local`; trimmed, case-insensitive) is production. That includes `staging`, `live`, typos and
 * an unset `NODE_ENV`, so a deployment that forgets the variable never ships DevTools, the
 * unauthenticated dev admin option or internal error details.
 *
 * An unset `NODE_ENV` under the Node test runner (`NODE_TEST_CONTEXT`) counts as `test`. The
 * `nulweld dev`, `nulweld server --watch` and `nulweld test` commands set `NODE_ENV` for you.
 * @returns {boolean}
 */
export function isProductionEnv() {
  const env = String(process.env.NODE_ENV || '').trim().toLowerCase();
  if (NON_PRODUCTION_NODE_ENVS.has(env)) return false;
  if (env === '') {
    if (process.env.NODE_TEST_CONTEXT) return false;
    if (!warnedUnsetNodeEnv) {
      warnedUnsetNodeEnv = true;
      console.warn(
        '[nulweld] NODE_ENV is not set: using production defaults (DevTools off, error details hidden, ' +
          'secure cookies). Set NODE_ENV=development for local development.'
      );
    }
  }
  return true;
}

const MAX_COMPAT_WILDCARDS = 4;

/**
 * Convert inner capturing groups `(...)` inside a custom regex constraint to
 * non-capturing `(?:...)` so positional capture group indices never drift.
 * @param {string} raw
 * @returns {string}
 */
function toNonCapturingGroups(raw) {
  let out = '';
  let inCharClass = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      out += ch + raw[i + 1];
      i++;
      continue;
    }
    if (ch === '[' && !inCharClass) {
      inCharClass = true;
      out += ch;
      continue;
    }
    if (ch === ']' && inCharClass) {
      inCharClass = false;
      out += ch;
      continue;
    }
    if (!inCharClass && ch === '(' && raw[i + 1] !== '?') {
      out += '(?:';
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Detect whether a regex fragment contains an unescaped unbounded quantifier (`*`, `+`, `{n,}`)
 * outside character classes that could cause catastrophic backtracking if nested.
 * @param {string} raw
 * @returns {boolean}
 */
function hasUnboundedQuantifier(raw) {
  let inCharClass = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      i++;
      continue;
    }
    if (ch === '[' && !inCharClass) {
      inCharClass = true;
      continue;
    }
    if (ch === ']' && inCharClass) {
      inCharClass = false;
      continue;
    }
    if (!inCharClass && (ch === '*' || ch === '+' || ch === '{')) {
      return true;
    }
  }
  return false;
}

/**
 * Detect Annex B legacy octal escapes or numeric backreferences (`\0`..`\7`, `\057`, `\57`, etc.)
 * inside a custom regex constraint (both inside and outside character classes), while ignoring
 * escaped literal backslashes (`\\`).
 * @param {string} raw
 * @returns {boolean}
 */
function hasOctalEscape(raw) {
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next >= '0' && next <= '7') {
        return true;
      }
      i++;
    }
  }
  return false;
}

/**
 * Parse a regex quantifier starting at `raw[idx]` (`*`, `+`, `?`, `{m}`, `{m,}`, `{m,n}`).
 * Returns the index immediately after the quantifier (including optional lazy `?`)
 * and whether it can repeat more than once, or `null` if not a quantifier.
 * @param {string} raw
 * @param {number} idx
 * @returns {{ nextIdx: number, repeating: boolean } | null}
 */
function parseRegexQuantifier(raw, idx) {
  if (idx >= raw.length) return null;
  const ch = raw[idx];
  if (ch === '*' || ch === '+') {
    const nextIdx = raw[idx + 1] === '?' ? idx + 2 : idx + 1;
    return { nextIdx, repeating: true };
  }
  if (ch === '?') {
    const nextIdx = raw[idx + 1] === '?' ? idx + 2 : idx + 1;
    return { nextIdx, repeating: false };
  }
  if (ch === '{') {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(raw.slice(idx));
    if (m) {
      let nextIdx = idx + m[0].length;
      if (raw[nextIdx] === '?') nextIdx++;
      const min = Number(m[1]);
      const hasComma = m[0].includes(',');
      const maxStr = m[2];
      const repeating = hasComma
        ? (maxStr === '' || Number(maxStr) > 1)
        : min > 1;
      return { nextIdx, repeating };
    }
  }
  return null;
}

/**
 * Detect whether a custom regex fragment contains any quantified sub-expression inside
 * an enclosing repeating quantified group (e.g. `(a+)+`, `((a+)+)+`, `([a-z]+)*`, `(?:a{1,5}){2,}`),
 * regardless of slash matching.
 * @param {string} raw
 * @returns {boolean}
 */
function hasNestedQuantifier(raw) {
  /** @type {Array<{ hasQuantifier: boolean }>} */
  const stack = [{ hasQuantifier: false }];
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '\\') {
      if (i + 1 >= raw.length) break;
      i += 2;
      const q = parseRegexQuantifier(raw, i);
      if (q) {
        stack[stack.length - 1].hasQuantifier = true;
        i = q.nextIdx;
      }
      continue;
    }
    if (ch === '[') {
      i++;
      while (i < raw.length) {
        if (raw[i] === '\\' && i + 1 < raw.length) {
          i += 2;
          continue;
        }
        if (raw[i] === ']') {
          i++;
          break;
        }
        i++;
      }
      const q = parseRegexQuantifier(raw, i);
      if (q) {
        stack[stack.length - 1].hasQuantifier = true;
        i = q.nextIdx;
      }
      continue;
    }
    if (ch === '(') {
      let nextI = i + 1;
      if (raw[nextI] === '?') {
        if (raw[nextI + 1] === ':' || raw[nextI + 1] === '=' || raw[nextI + 1] === '!') {
          nextI += 2;
        } else if (raw[nextI + 1] === '<') {
          if (raw[nextI + 2] === '=' || raw[nextI + 2] === '!') {
            nextI += 3;
          } else {
            const closeAngle = raw.indexOf('>', nextI + 2);
            if (closeAngle !== -1) nextI = closeAngle + 1;
          }
        }
      }
      stack.push({ hasQuantifier: false });
      i = nextI;
      continue;
    }
    if (ch === ')') {
      i++;
      const finished = stack.length > 1 ? /** @type {{ hasQuantifier: boolean }} */ (stack.pop()) : { hasQuantifier: false };
      const q = parseRegexQuantifier(raw, i);
      if (q) {
        if (q.repeating && finished.hasQuantifier) {
          return true;
        }
        stack[stack.length - 1].hasQuantifier = true;
        i = q.nextIdx;
      } else if (finished.hasQuantifier) {
        stack[stack.length - 1].hasQuantifier = true;
      }
      continue;
    }
    if (ch === '*' || ch === '+' || ch === '?' || ch === '{') {
      const q = parseRegexQuantifier(raw, i);
      if (q) {
        stack[stack.length - 1].hasQuantifier = true;
        i = q.nextIdx;
        continue;
      }
    }
    i++;
    if (ch !== '|' && ch !== '^' && ch !== '$') {
      const q = parseRegexQuantifier(raw, i);
      if (q) {
        stack[stack.length - 1].hasQuantifier = true;
        i = q.nextIdx;
      }
    }
  }
  return false;
}

/**
 * Parse a single regex atom (literal char or escape) for slash-match analysis.
 * @param {string} raw
 * @param {number} idx
 * @returns {{ code: number, nextIdx: number, isSlashClass: boolean }}
 */
function parseRegexAtom(raw, idx) {
  if (raw[idx] === '\\' && idx + 1 < raw.length) {
    const esc = raw[idx + 1];
    if (esc === 'x' && idx + 3 < raw.length && /^[0-9a-fA-F]{2}$/.test(raw.slice(idx + 2, idx + 4))) {
      return { code: parseInt(raw.slice(idx + 2, idx + 4), 16), nextIdx: idx + 4, isSlashClass: false };
    }
    if (esc === 'u' && idx + 5 < raw.length && /^[0-9a-fA-F]{4}$/.test(raw.slice(idx + 2, idx + 6))) {
      return { code: parseInt(raw.slice(idx + 2, idx + 6), 16), nextIdx: idx + 6, isSlashClass: false };
    }
    if (esc === 'S' || esc === 'D' || esc === 'W') {
      return { code: -1, nextIdx: idx + 2, isSlashClass: true };
    }
    if (esc === 's' || esc === 'd' || esc === 'w') {
      return { code: -1, nextIdx: idx + 2, isSlashClass: false };
    }
    return { code: esc.charCodeAt(0), nextIdx: idx + 2, isSlashClass: false };
  }
  return { code: raw.charCodeAt(idx), nextIdx: idx + 1, isSlashClass: false };
}

/**
 * Detect whether a custom regex fragment could match `/` (making slash-delimited repetition unsafe).
 * Inspects character classes (`[a/]`, `[.-0]`, `[^a]`), shorthand classes (`\S`, `\D`, `\W`),
 * hex/unicode escapes (`\x2f`, `\u002f`), `.`, and literal `/`.
 * @param {string} raw
 * @returns {boolean}
 */
function canPatternMatchSlash(raw) {
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const atom = parseRegexAtom(raw, i);
      if (atom.code === 47 || atom.isSlashClass) return true;
      i = atom.nextIdx - 1;
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      let negated = false;
      if (j < raw.length && raw[j] === '^') {
        negated = true;
        j++;
      }
      let mentionsSlash = false;
      let closed = false;
      while (j < raw.length) {
        if (raw[j] === ']') {
          closed = true;
          break;
        }
        const atom = parseRegexAtom(raw, j);
        if (atom.code === 47 || atom.isSlashClass) {
          mentionsSlash = true;
        }
        if (
          atom.code !== -1 &&
          raw[atom.nextIdx] === '-' &&
          atom.nextIdx + 1 < raw.length &&
          raw[atom.nextIdx + 1] !== ']'
        ) {
          const endAtom = parseRegexAtom(raw, atom.nextIdx + 1);
          if (endAtom.code !== -1 && atom.code <= 47 && endAtom.code >= 47) {
            mentionsSlash = true;
          }
          if (endAtom.isSlashClass) {
            mentionsSlash = true;
          }
          j = endAtom.nextIdx;
        } else {
          j = atom.nextIdx;
        }
      }
      if (!closed) return true;
      if (negated ? !mentionsSlash : mentionsSlash) {
        return true;
      }
      i = j;
      continue;
    }
    if (ch === '.' || ch === '/') {
      return true;
    }
  }
  return false;
}

/**
 * Compile a URLPattern pathname syntax string (supporting `:param`, `:param(regex)`,
 * `:param?`, `:param*`, `:param+`, `*`, and literal segments) into a RegExp + group names.
 * @param {string} pathnamePattern
 * @returns {{ regex: RegExp, groups: string[] }}
 */
function compilePathnamePattern(pathnamePattern) {
  /** @type {string[]} */
  const groups = [];
  let regexStr = '^';
  let i = 0;
  const src = pathnamePattern.startsWith('/') ? pathnamePattern : `/${pathnamePattern}`;
  const slashEsc = escapeRegExp('/');
  let wildcardCount = 0;
  let unboundedCount = 0;

  while (i < src.length) {
    const ch = src[i];

    if (ch === ':') {
      // Named parameter `:name`, `:name(regex)`, `:name?`, `:name*`, `:name+`
      const paramStart = i;
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j++;
      const name = src.slice(i + 1, j);
      if (!name) {
        regexStr += escapeRegExp(':');
        i++;
        continue;
      }
      let pattern = '[^/]+';
      let isCustom = false;
      i = j;
      if (src[i] === '(') {
        // Balanced parentheses for custom regex constraint (ignoring `[...]`)
        let depth = 1;
        let inCharClass = false;
        const start = i + 1;
        i++;
        while (i < src.length && depth > 0) {
          if (src[i] === '\\') {
            if (i + 1 >= src.length) {
              throw new TypeError(`Unterminated escape in URLPattern: "${pathnamePattern}"`);
            }
            i += 2;
            continue;
          }
          if (src[i] === '[' && !inCharClass) inCharClass = true;
          else if (src[i] === ']' && inCharClass) inCharClass = false;
          else if (!inCharClass && src[i] === '(') depth++;
          else if (!inCharClass && src[i] === ')') depth--;
          i++;
        }
        if (depth !== 0) {
          throw new TypeError(`Unclosed "(" in URLPattern: "${pathnamePattern}"`);
        }
        const rawConstraint = src.slice(start, i - 1);
        if (hasOctalEscape(rawConstraint)) {
          throw new TypeError(`Octal escape in URLPattern constraint is not allowed: "${pathnamePattern}"`);
        }
        pattern = toNonCapturingGroups(rawConstraint);
        if (hasNestedQuantifier(pattern)) {
          throw new TypeError(`Nested quantifier in URLPattern constraint is not allowed: "${pathnamePattern}"`);
        }
        isCustom = true;
      }
      let modifier = '';
      if (src[i] === '?' || src[i] === '*' || src[i] === '+') {
        modifier = src[i];
        i++;
      }

      const hasNonRootPrecedingSlash =
        paramStart > 1 && src[paramStart - 1] === '/' && regexStr.endsWith(slashEsc);

      if (modifier === '*' || modifier === '+') {
        unboundedCount++;
        if (unboundedCount > MAX_COMPAT_WILDCARDS) {
          throw new TypeError(`URLPattern contains too many unbounded wildcards: "${pathnamePattern}"`);
        }
        if (isCustom && hasUnboundedQuantifier(pattern)) {
          if (!hasNonRootPrecedingSlash || canPatternMatchSlash(pattern)) {
            throw new TypeError(`Nested wildcard quantifier in URLPattern constraint is not allowed: "${pathnamePattern}"`);
          }
        }
      }

      groups.push(name);
      if (modifier === '*') {
        const inner = isCustom
          ? (hasNonRootPrecedingSlash
              ? `(?:${pattern})(?:${slashEsc}(?:${pattern}))*`
              : `(?:${pattern})*`)
          : '.*';
        if (hasNonRootPrecedingSlash) {
          regexStr = regexStr.slice(0, -slashEsc.length) + `(?:${slashEsc}(${inner}))?`;
        } else {
          regexStr += `(${inner})`;
        }
      } else if (modifier === '?') {
        if (hasNonRootPrecedingSlash) {
          regexStr = regexStr.slice(0, -slashEsc.length) + `(?:${slashEsc}(${pattern}))?`;
        } else {
          regexStr += `(${pattern})?`;
        }
      } else if (modifier === '+') {
        const inner = isCustom
          ? (hasNonRootPrecedingSlash
              ? `(?:${pattern})(?:${slashEsc}(?:${pattern}))*`
              : `(?:${pattern})+`)
          : '.+';
        regexStr += `(${inner})`;
      } else {
        regexStr += `(${pattern})`;
      }
      continue;
    }

    if (ch === '*') {
      // Collapse consecutive `*` (`**` -> single wildcard) to avoid quadratic/exponential backtracking
      while (i + 1 < src.length && src[i + 1] === '*') i++;
      unboundedCount++;
      if (unboundedCount > MAX_COMPAT_WILDCARDS) {
        throw new TypeError(`URLPattern contains too many unbounded wildcards: "${pathnamePattern}"`);
      }
      groups.push(String(wildcardCount++));
      regexStr += '(.*)';
      i++;
      continue;
    }

    if (ch === '(') {
      let depth = 1;
      let inCharClass = false;
      const start = i + 1;
      i++;
      while (i < src.length && depth > 0) {
        if (src[i] === '\\') {
          if (i + 1 >= src.length) {
            throw new TypeError(`Unterminated escape in URLPattern: "${pathnamePattern}"`);
          }
          i += 2;
          continue;
        }
        if (src[i] === '[' && !inCharClass) inCharClass = true;
        else if (src[i] === ']' && inCharClass) inCharClass = false;
        else if (!inCharClass && src[i] === '(') depth++;
        else if (!inCharClass && src[i] === ')') depth--;
        i++;
      }
      if (depth !== 0) {
        throw new TypeError(`Unclosed "(" in URLPattern: "${pathnamePattern}"`);
      }
      const rawInner = src.slice(start, i - 1);
      if (hasOctalEscape(rawInner)) {
        throw new TypeError(`Octal escape in URLPattern constraint is not allowed: "${pathnamePattern}"`);
      }
      const inner = toNonCapturingGroups(rawInner);
      if (hasNestedQuantifier(inner)) {
        throw new TypeError(`Nested quantifier in URLPattern constraint is not allowed: "${pathnamePattern}"`);
      }
      groups.push(String(wildcardCount++));
      regexStr += `(${inner})`;
      continue;
    }

    if (ch === '\\' && i + 1 < src.length) {
      regexStr += escapeRegExp(src[i + 1]);
      i += 2;
      continue;
    }

    regexStr += escapeRegExp(ch);
    i++;
  }

  regexStr += '$';
  return { regex: new RegExp(regexStr), groups };
}

/**
 * Standards-compatible URLPattern fallback used when running on Node < 24.
 */
export class URLPatternCompat {
  /**
   * @param {string | { pathname?: string, protocol?: string, hostname?: string }} init
   * @param {string} [baseURL]
   */
  constructor(init, baseURL) {
    let pathname = '*';
    if (typeof init === 'string') {
      if (init.startsWith('/') || !init.includes('://')) {
        // Preserve `?` in pathname-only patterns (e.g. `'/users/:id?'`); only strip `#` fragment
        pathname = init.split('#', 1)[0];
      } else {
        try {
          const parsed = new URL(init, baseURL);
          pathname = parsed.pathname;
        } catch {
          pathname = init;
        }
      }
    } else if (init && typeof init === 'object') {
      pathname = init.pathname || '*';
    }
    this.pathname = pathname;
    const compiled = compilePathnamePattern(pathname);
    this._regex = compiled.regex;
    this._groups = compiled.groups;
  }

  /**
   * @param {string | { pathname?: string }} input
   * @param {string} [baseURL]
   * @returns {string}
   */
  _extractPathname(input, baseURL) {
    if (typeof input === 'string') {
      if (input.startsWith('/')) {
        return input.split(/[?#]/, 1)[0];
      }
      try {
        return new URL(input, baseURL || 'http://nulweld.local').pathname;
      } catch {
        return input.split(/[?#]/, 1)[0];
      }
    }
    if (input && typeof input === 'object' && typeof input.pathname === 'string') {
      return input.pathname;
    }
    return '';
  }

  /**
   * @param {string | { pathname?: string }} input
   * @param {string} [baseURL]
   * @returns {{ pathname: { input: string, groups: Record<string, string | undefined> } } | null}
   */
  exec(input, baseURL) {
    const pathname = this._extractPathname(input, baseURL);
    const match = this._regex.exec(pathname);
    if (!match) return null;
    /** @type {Record<string, string | undefined>} */
    const groups = Object.create(null);
    for (let i = 0; i < this._groups.length; i++) {
      groups[this._groups[i]] = match[i + 1];
    }
    return {
      pathname: {
        input: pathname,
        groups,
      },
    };
  }

  /**
   * @param {string | { pathname?: string }} input
   * @param {string} [baseURL]
   * @returns {boolean}
   */
  test(input, baseURL) {
    return this.exec(input, baseURL) !== null;
  }
}

/**
 * Create a URLPattern using Node 24's native `globalThis.URLPattern` when available,
 * falling back cleanly to `URLPatternCompat` on Node 22.
 * @param {string | { pathname?: string }} init
 * @param {string} [baseURL]
 * @returns {{ exec: (input: any, base?: string) => any, test: (input: any, base?: string) => boolean, pathname: string }}
 */
export function createURLPattern(init, baseURL) {
  // @ts-ignore - globalThis.URLPattern is native in Node 24+
  if (typeof globalThis.URLPattern === 'function') {
    // @ts-ignore
    return new globalThis.URLPattern(init, baseURL);
  }
  return new URLPatternCompat(init, baseURL);
}

/**
 * Load a `.env` file into `process.env` (without overriding existing keys) using
 * native `process.loadEnvFile` when available, or a zero-dep parser fallback.
 * @param {string} filePath
 * @returns {boolean} true if loaded
 */
export function loadEnvFileSafe(filePath) {
  if (!filePath) return false;
  try {
    if (!fs.statSync(filePath).isFile()) return false;
  } catch {
    return false;
  }
  if (typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(filePath);
    return true;
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    let key = trimmed.slice(0, eqIdx).trim();
    if (key.startsWith('export ')) key = key.slice(7).trim();
    if (!key || Object.prototype.hasOwnProperty.call(process.env, key)) continue;
    let val = trimmed.slice(eqIdx + 1).trim();
    if (val.startsWith('"') || val.startsWith("'")) {
      const quote = val[0];
      let endIdx = -1;
      for (let k = 1; k < val.length; k++) {
        if (quote === '"' && val[k] === '\\' && k + 1 < val.length) {
          k++;
          continue;
        }
        if (val[k] === quote) {
          endIdx = k;
          break;
        }
      }
      if (endIdx !== -1) {
        val = val.slice(1, endIdx);
      }
    } else {
      const hashIdx = val.search(/(?:^|\s)#/);
      if (hashIdx !== -1) {
        val = val.slice(0, hashIdx).trim();
      }
    }
    process.env[key] = val;
  }
  return true;
}
