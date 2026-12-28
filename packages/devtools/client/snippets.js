// @ts-check
/**
 * Copyable code snippet generators (`@nulweld/http`, `fetch`, `curl`) for `@nulweld/devtools`.
 * Pure browser-safe ESM. Zero external dependencies. Zero `node:*` imports.
 */

/**
 * Safely shell-escape a single-quoted POSIX shell argument (`'` -> `'\''`).
 * @param {string} value
 * @returns {string}
 */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

const SAFE_HTTP_METHOD_RE = /^[A-Z][A-Z0-9-]{0,15}$/;
const SAFE_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const ANSI_CSI_RE = /(?:\x1b\[|\u009b)[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /(?:\x1b\]|\u009d)[^\x07\x1b\u009c]*(?:\x07|\x1b\\|\u009c)/g;
const C1_AND_BIDI_RE = /[\u0080-\u009f\u200e-\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Percent-encode a single URL path segment, explicitly encoding exact `.` (`%2e`)
 * and `..` (`%2e%2e`) so dot-segment normalization cannot cause path traversal.
 * @param {string} part
 * @returns {string}
 */
function encodePathSegment(part) {
  if (part === '.') return '%2e';
  if (part === '..') return '%2e%2e';
  return encodeURIComponent(part);
}

/**
 * Normalize an HTTP method string against RFC 9110 safe token characters.
 * @param {string} method
 * @returns {string}
 */
function sanitizeHttpMethod(method) {
  const upper = String(method || 'GET').replace(/[\r\n\0]+/g, '').trim().toUpperCase();
  return SAFE_HTTP_METHOD_RE.test(upper) ? upper : 'GET';
}

/**
 * Strip CR, LF, ANSI escape sequences (7-bit & 8-bit C1), ASCII/C1 control characters,
 * and Unicode BiDi control characters from header values and URLs.
 * @param {string} val
 * @returns {string}
 */
function stripHeaderControlChars(val) {
  return String(val ?? '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_OSC_RE, '')
    .replace(/[\r\n\x00-\x1f\x7f]+/g, '')
    .replace(C1_AND_BIDI_RE, '')
    .trim();
}

/**
 * Advance past a balanced `(...)` regex constraint starting at `str[startIdx] === '('`.
 * @param {string} str
 * @param {number} startIdx
 * @returns {number}
 */
function skipBalancedParens(str, startIdx) {
  if (str[startIdx] !== '(') return startIdx;
  let depth = 0;
  let escaped = false;
  for (let i = startIdx; i < str.length; i++) {
    const ch = str[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return startIdx;
}

/**
 * Interpolate segment-anchored `:param` (stripping optional `(...)` regex constraints) and `*wildcard`
 * placeholders in `fullPath` without corrupting literal colons like `/orders/:id:cancel` or `/orders/42:cancel`,
 * and serialize non-empty query params.
 * Strips leading slashes from wildcard params and collapses leading `//` so interpolated URLs
 * can never become protocol-relative cross-origin URLs (`//attacker.example`).
 * @param {{
 *   fullPath: string,
 *   params?: Record<string, any>,
 *   query?: Record<string, any>,
 *   origin?: string,
 * }} input
 * @returns {{ pathWithQuery: string, fullUrl: string, missingParams: string[] }}
 */
export function buildResolvedUrl({ fullPath, params = {}, query = {}, origin = '' }) {
  /** @type {string[]} */
  const missingParams = [];
  const rawPathStr = String(fullPath || '/');
  const rawSegments = rawPathStr.split('/');
  /** @type {string[]} */
  const resolvedSegments = [];

  for (const seg of rawSegments) {
    if (seg.startsWith(':')) {
      const m = /^:([A-Za-z0-9_$]+)/.exec(seg);
      if (!m) {
        resolvedSegments.push(seg);
        continue;
      }
      const name = m[1];
      let pos = m[0].length;
      if (seg[pos] === '(') {
        pos = skipBalancedParens(seg, pos);
      }
      let isOptional = false;
      if (seg[pos] === '?') {
        isOptional = true;
        pos += 1;
      }
      const suffix = seg.slice(pos).replace(/\\:/g, ':');
      const rawVal = params && Object.prototype.hasOwnProperty.call(params, name) ? params[name] : undefined;
      if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') {
        if (isOptional && !suffix) {
          continue;
        }
        missingParams.push(name);
        resolvedSegments.push(seg);
        continue;
      }
      resolvedSegments.push(`${encodePathSegment(String(rawVal))}${suffix}`);
    } else if (seg.startsWith('*')) {
      const m = /^\*([A-Za-z0-9_$]*)/.exec(seg);
      const rawName = m ? m[1] : '';
      const name = rawName || 'wildcard';
      let pos = m ? m[0].length : 1;
      if (seg[pos] === '(') {
        pos = skipBalancedParens(seg, pos);
      }
      let isOptional = false;
      if (seg[pos] === '?') {
        isOptional = true;
        pos += 1;
      }
      const suffix = seg.slice(pos).replace(/\\:/g, ':');
      const rawVal = params && Object.prototype.hasOwnProperty.call(params, name) ? params[name] : undefined;
      if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') {
        if (isOptional && !suffix) {
          continue;
        }
        missingParams.push(name);
        resolvedSegments.push(seg);
        continue;
      }
      const stripped = String(rawVal).replace(/^\/+/, '');
      if (!stripped) {
        if (isOptional && !suffix) {
          continue;
        }
        missingParams.push(name);
        resolvedSegments.push(seg);
        continue;
      }
      const encodedWild = stripped
        .split('/')
        .filter((part) => part.length > 0)
        .map((part) => encodePathSegment(part))
        .join('/');
      resolvedSegments.push(`${encodedWild}${suffix}`);
    } else {
      resolvedSegments.push(seg.replace(/\\:/g, ':'));
    }
  }

  const rawResolved = resolvedSegments.join('/');

  // Ensure path ALWAYS starts with a single `/` and can never start with `//` (protocol-relative redirect)
  const resolvedPath = '/' + rawResolved.replace(/^\/+/, '');

  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(query || {})) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item !== undefined && item !== null && item !== '') {
          sp.append(k, String(item));
        }
      }
    } else {
      sp.set(k, String(v));
    }
  }
  const qs = sp.toString();
  const pathWithQuery = qs ? `${resolvedPath}?${qs}` : resolvedPath;
  const cleanOrigin = origin ? String(origin).replace(/\/+$/, '') : '';
  const fullUrl = cleanOrigin ? `${cleanOrigin}${pathWithQuery}` : pathWithQuery;
  return { pathWithQuery, fullUrl, missingParams };
}

/**
 * Generate a copyable `@nulweld/http` (`createHttpClient`) ESM snippet.
 * @param {{
 *   method: string,
 *   pathWithQuery: string,
 *   origin?: string,
 *   headers?: Record<string, string>,
 *   bodyText?: string,
 * }} req
 * @returns {string}
 */
export function generateNulweldHttpSnippet({ method, pathWithQuery, origin = 'http://localhost:4000', headers = {}, bodyText = '' }) {
  const upper = sanitizeHttpMethod(method);
  const lower = upper.toLowerCase();
  const cleanHeaders = Object.entries(headers || {})
    .map(([k, v]) => [String(k || '').trim(), stripHeaderControlChars(v)])
    .filter(([k, v]) => SAFE_HEADER_NAME_RE.test(k) && v !== '');
  const hasBody = !['GET', 'HEAD'].includes(upper) && Boolean(bodyText && bodyText.trim());

  let parsedBody = null;
  if (hasBody) {
    try {
      parsedBody = JSON.parse(bodyText);
    } catch {
      parsedBody = bodyText;
    }
  }

  const clientOpts = [`  baseUrl: ${JSON.stringify(origin || 'http://localhost:4000')},`];
  if (cleanHeaders.length > 0) {
    const hdrObj = Object.fromEntries(cleanHeaders);
    clientOpts.push(`  headers: ${JSON.stringify(hdrObj, null, 2).replace(/\n/g, '\n  ')},`);
  }

  const lines = [
    `import { createHttpClient } from '@nulweld/http';`,
    ``,
    `const http = createHttpClient({`,
    ...clientOpts,
    `});`,
    ``,
  ];

  const bodyArgStr = hasBody ? JSON.stringify(parsedBody, null, 2) : '';
  const bodyPropStr = hasBody ? bodyArgStr.replace(/\n/g, '\n  ') : '';

  const supportsShorthand = ['get', 'post', 'put', 'patch', 'delete'].includes(lower);
  if (supportsShorthand) {
    if (hasBody) {
      if (lower === 'delete') {
        lines.push(
          `const data = await http.delete(${JSON.stringify(pathWithQuery)}, {\n  body: ${bodyPropStr},\n});`
        );
      } else {
        lines.push(
          `const data = await http.${lower}(${JSON.stringify(pathWithQuery)}, ${bodyArgStr});`
        );
      }
    } else {
      lines.push(`const data = await http.${lower}(${JSON.stringify(pathWithQuery)});`);
    }
  } else if (hasBody) {
    lines.push(
      `const data = await http.request(${JSON.stringify(pathWithQuery)}, {\n  method: ${JSON.stringify(upper)},\n  body: ${bodyPropStr},\n});`
    );
  } else {
    lines.push(
      `const data = await http.request(${JSON.stringify(pathWithQuery)}, { method: ${JSON.stringify(upper)} });`
    );
  }
  lines.push(`console.log(data);`);
  return lines.join('\n');
}

/**
 * Generate a copyable standard Web `fetch(...)` snippet.
 * @param {{
 *   method: string,
 *   fullUrl: string,
 *   headers?: Record<string, string>,
 *   bodyText?: string,
 * }} req
 * @returns {string}
 */
export function generateFetchSnippet({ method, fullUrl, headers = {}, bodyText = '' }) {
  const upper = sanitizeHttpMethod(method);
  const hdrs = /** @type {Record<string, string>} */ ({});
  for (const [rawKey, rawVal] of Object.entries(headers || {})) {
    const k = String(rawKey || '').trim();
    const v = stripHeaderControlChars(rawVal);
    if (SAFE_HEADER_NAME_RE.test(k) && v !== '') hdrs[k] = v;
  }
  const hasBody = !['GET', 'HEAD'].includes(upper) && Boolean(bodyText && bodyText.trim());
  if (hasBody && !Object.keys(hdrs).some((k) => k.toLowerCase() === 'content-type')) {
    hdrs['Content-Type'] = 'application/json';
  }

  /** @type {string[]} */
  const initLines = [`  method: ${JSON.stringify(upper)},`];
  if (Object.keys(hdrs).length > 0) {
    initLines.push(`  headers: ${JSON.stringify(hdrs, null, 2).replace(/\n/g, '\n  ')},`);
  }
  if (hasBody) {
    let bodyExpr;
    try {
      const parsed = JSON.parse(bodyText);
      bodyExpr = `JSON.stringify(${JSON.stringify(parsed, null, 2).replace(/\n/g, '\n  ')})`;
    } catch {
      bodyExpr = JSON.stringify(bodyText);
    }
    initLines.push(`  body: ${bodyExpr},`);
  }

  return [
    `const response = await fetch(${JSON.stringify(fullUrl)}, {`,
    ...initLines,
    `});`,
    `const data = await response.json();`,
    `console.log(response.status, data);`,
  ].join('\n');
}

/**
 * Generate a copyable, shell-escaped `curl` command snippet.
 * @param {{
 *   method: string,
 *   fullUrl: string,
 *   headers?: Record<string, string>,
 *   bodyText?: string,
 * }} req
 * @returns {string}
 */
export function generateCurlSnippet({ method, fullUrl, headers = {}, bodyText = '' }) {
  const upper = sanitizeHttpMethod(method);
  const safeUrl = stripHeaderControlChars(fullUrl);
  /** @type {string[]} */
  const flagParts = [];
  let hasContentType = false;

  for (const [rawKey, rawVal] of Object.entries(headers || {})) {
    const k = String(rawKey || '').trim();
    const v = stripHeaderControlChars(rawVal);
    if (!SAFE_HEADER_NAME_RE.test(k) || !v) continue;
    if (k.toLowerCase() === 'content-type') hasContentType = true;
    flagParts.push(`  -H ${shellQuote(`${k}: ${v}`)}`);
  }

  const hasBody = !['GET', 'HEAD'].includes(upper) && Boolean(bodyText && bodyText.trim());
  if (hasBody) {
    if (!hasContentType) {
      flagParts.push(`  -H ${shellQuote('Content-Type: application/json')}`);
    }
    let compactBody = bodyText.trim().replace(/\0/g, '');
    try {
      compactBody = JSON.stringify(JSON.parse(compactBody))
        .replace(/\x7f/g, '\\u007f')
        .replace(C1_AND_BIDI_RE, '');
    } catch {
      // Strip 7-bit/8-bit ANSI escape sequences, C1/BiDi controls, and escape/remove CR, LF, and ASCII controls
      compactBody = compactBody
        .replace(ANSI_CSI_RE, '')
        .replace(ANSI_OSC_RE, '')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')
        .replace(/[\x00-\x1f\x7f]/g, '')
        .replace(C1_AND_BIDI_RE, '');
    }
    flagParts.push(`  --data-raw ${shellQuote(compactBody)}`);
  }

  if (flagParts.length === 0) {
    return `curl -X ${upper} -- ${shellQuote(safeUrl)}`;
  }

  return [
    `curl -X ${upper}`,
    ...flagParts,
    `  -- ${shellQuote(safeUrl)}`,
  ].join(' \\\n');
}
