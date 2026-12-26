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

/**
 * Compile a URLPattern pathname syntax string (supporting `:param`, `:param(regex)`,
 * `:param?`, `*`, and literal segments) into a RegExp + group names.
 * @param {string} pathnamePattern
 * @returns {{ regex: RegExp, groups: string[] }}
 */
function compilePathnamePattern(pathnamePattern) {
  /** @type {string[]} */
  const groups = [];
  let regexStr = '^';
  let i = 0;
  const src = pathnamePattern.startsWith('/') ? pathnamePattern : `/${pathnamePattern}`;
  let wildcardCount = 0;

  while (i < src.length) {
    const ch = src[i];

    if (ch === ':') {
      // Named parameter `:name`, `:name(regex)`, `:name?`, `:name*`, `:name+`
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j++;
      const name = src.slice(i + 1, j);
      if (!name) {
        regexStr += escapeRegExp(':');
        i++;
        continue;
      }
      let pattern = '[^/]+';
      i = j;
      if (src[i] === '(') {
        // Balanced parentheses for custom regex constraint
        let depth = 1;
        const start = i + 1;
        i++;
        while (i < src.length && depth > 0) {
          if (src[i] === '\\') {
            i += 2;
            continue;
          }
          if (src[i] === '(') depth++;
          else if (src[i] === ')') depth--;
          i++;
        }
        pattern = src.slice(start, i - 1);
      }
      let modifier = '';
      if (src[i] === '?' || src[i] === '*' || src[i] === '+') {
        modifier = src[i];
        i++;
      }
      groups.push(name);
      if (modifier === '*') {
        regexStr += `(${pattern === '[^/]+' ? '.*' : `(?:${pattern})*`})`;
      } else if (modifier === '?') {
        regexStr += `(${pattern})?`;
      } else if (modifier === '+') {
        regexStr += `(${pattern === '[^/]+' ? '.+' : `(?:${pattern})+`})`;
      } else {
        regexStr += `(${pattern})`;
      }
      continue;
    }

    if (ch === '*') {
      groups.push(String(wildcardCount++));
      regexStr += '(.*)';
      i++;
      continue;
    }

    if (ch === '(') {
      let depth = 1;
      const start = i + 1;
      i++;
      while (i < src.length && depth > 0) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === '(') depth++;
        else if (src[i] === ')') depth--;
        i++;
      }
      const inner = src.slice(start, i - 1);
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
        pathname = init.split(/[?#]/, 1)[0];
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
  if (!filePath || !fs.existsSync(filePath)) return false;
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
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
  return true;
}
