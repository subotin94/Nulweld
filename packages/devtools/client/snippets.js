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
 * Strip CR, LF, and NUL characters from header values and URLs.
 * @param {string} val
 * @returns {string}
 */
function stripHeaderControlChars(val) {
  return String(val ?? '').replace(/[\r\n\0]+/g, '').trim();
}

/**
 * Interpolate `:param` / `*wildcard` placeholders in `fullPath` and serialize non-empty query params.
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
  const rawResolved = String(fullPath || '/').replace(/([:*])([A-Za-z0-9_$]*)/g, (_m, prefix, rawName) => {
    const name = rawName || (prefix === '*' ? 'wildcard' : '');
    const rawVal = name ? params[name] : undefined;
    if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') {
      if (name) missingParams.push(name);
      return `${prefix}${rawName}`;
    }
    if (prefix === '*') {
      const stripped = String(rawVal).replace(/^\/+/, '');
      if (!stripped) {
        if (name) missingParams.push(name);
        return `${prefix}${rawName}`;
      }
      return stripped
        .split('/')
        .filter((seg) => seg.length > 0)
        .map((seg) => encodeURIComponent(seg))
        .join('/');
    }
    return encodeURIComponent(String(rawVal));
  });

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

  const supportsShorthand = ['get', 'post', 'put', 'patch', 'delete'].includes(lower);
  if (supportsShorthand) {
    if (hasBody) {
      lines.push(
        `const data = await http.${lower}(${JSON.stringify(pathWithQuery)}, ${JSON.stringify(parsedBody, null, 2)});`
      );
    } else {
      lines.push(`const data = await http.${lower}(${JSON.stringify(pathWithQuery)});`);
    }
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
      compactBody = JSON.stringify(JSON.parse(compactBody));
    } catch {
      // keep raw text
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
