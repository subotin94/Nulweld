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
const SENSITIVE_HEADER_NAME_RE =
  /^(?:(?:proxy-)?authorization|cookie|set-cookie|x-api-key|api-key|apikey|x-auth-token|x-access-token|x-refresh-token|x-csrf-token|x-xsrf-token|x-secret(?:-key)?)$/i;
const SENSITIVE_SECRET_KEY_RE =
  /(?:pass(?:word|wd)?|secret|token|(?:api|private|access|signing|encryption|master)[_-]?key|credential|auth(?:$|[_-]|orization|enticat|header|key|token)|bearer|cookie|session|jwt|salt|hash|csrf|xsrf|connection[_-]?string|database[_-]?url)/i;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Check whether a parameter, header, or field name represents a sensitive secret.
 * @param {string} key
 * @returns {boolean}
 */
function isSensitiveKeyName(key) {
  const trimmed = String(key || '').trim();
  if (!trimmed) return false;
  return SENSITIVE_HEADER_NAME_RE.test(trimmed) || SENSITIVE_SECRET_KEY_RE.test(trimmed);
}
const ANSI_CSI_RE = /(?:\x1b\[|\u009b)[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /(?:\x1b\]|\u009d)[^\x07\x1b\u009c]*(?:\x07|\x1b\\|\u009c)/g;
const C1_AND_BIDI_RE = /[\u0080-\u009f\u200e-\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Mask sensitive request header values (`Authorization`, `Proxy-Authorization`, `Cookie`,
 * `X-Api-Key`, tokens, secrets) for safe screen-sharing and snippet copying.
 * Preserves HTTP authentication scheme prefixes (`Bearer <REDACTED>`, `Basic <REDACTED>`).
 * @param {Record<string, string>} headers
 * @returns {Record<string, string>}
 */
export function redactSensitiveHeaders(headers = {}) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [rawKey, rawVal] of Object.entries(headers || {})) {
    const k = String(rawKey || '').trim();
    if (!k || FORBIDDEN_KEYS.has(k) || !SAFE_HEADER_NAME_RE.test(k)) continue;
    const v = stripHeaderControlChars(rawVal);
    if (!v) continue;
    const lower = k.toLowerCase();
    if (lower === 'authorization' || lower === 'proxy-authorization') {
      const schemeMatch = /^([A-Za-z0-9!#$%&'*+\-.^_`|~]+)\s+\S/.exec(v);
      out[k] = schemeMatch ? `${schemeMatch[1]} <REDACTED>` : '<REDACTED>';
    } else if (isSensitiveKeyName(k)) {
      out[k] = '<REDACTED>';
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Safely decode a URL query or `application/x-www-form-urlencoded` key component.
 * @param {string} part
 * @returns {string}
 */
function decodeFormComponent(part) {
  const plusAsSpace = String(part).replace(/\+/g, ' ');
  try {
    return decodeURIComponent(plusAsSpace);
  } catch {
    return plusAsSpace;
  }
}

/**
 * Redact values of `&`-delimited `key=value` pairs whose decoded key matches `SENSITIVE_SECRET_KEY_RE`.
 * For non-sensitive keys whose raw or percent-decoded value looks like a JSON object/array (or contains
 * inline JSON-style key/value pairs), recursively redacts nested sensitive fields as well.
 * Preserves parameter order, benign values, and original key encoding.
 * @param {string} rawQuery
 * @returns {string}
 */
function redactKeyValueQueryString(rawQuery) {
  if (!rawQuery) return rawQuery;
  return rawQuery
    .split('&')
    .map((pair) => {
      if (!pair) return pair;
      const eqIdx = pair.indexOf('=');
      if (eqIdx === -1) return pair;
      const rawKey = pair.slice(0, eqIdx);
      const decodedKey = decodeFormComponent(rawKey);
      if (isSensitiveKeyName(decodedKey)) {
        return `${rawKey}=<REDACTED>`;
      }
      const rawVal = pair.slice(eqIdx + 1);
      if (!rawVal) return pair;
      const trimmedRawVal = rawVal.trim();
      if (trimmedRawVal.startsWith('{') || trimmedRawVal.startsWith('[')) {
        const redactedVal = redactSensitiveBodyInternal(rawVal, { compact: true });
        return `${rawKey}=${redactedVal}`;
      }
      if (rawVal.includes('"') && rawVal.includes(':')) {
        const redactedInline = redactMalformedJsonText(rawVal);
        if (redactedInline !== rawVal) {
          return `${rawKey}=${redactedInline}`;
        }
      }
      if (rawVal.includes('%')) {
        const decodedVal = decodeFormComponent(rawVal);
        const trimmedDecoded = decodedVal.trim();
        if (trimmedDecoded.startsWith('{') || trimmedDecoded.startsWith('[')) {
          const redactedDecoded = redactSensitiveBodyInternal(decodedVal, { compact: true });
          if (redactedDecoded !== decodedVal) {
            return `${rawKey}=${encodeURIComponent(redactedDecoded)}`;
          }
        } else if (decodedVal.includes('"') && decodedVal.includes(':')) {
          const redactedInline = redactMalformedJsonText(decodedVal);
          if (redactedInline !== decodedVal) {
            return `${rawKey}=${encodeURIComponent(redactedInline)}`;
          }
        }
      }
      return pair;
    })
    .join('&');
}

/**
 * Redact sensitive `key=value` parameters inside a URL `#hash` fragment:
 * - Hash-router query strings (`#/cb?api_key=sk_123&page=1`) redact the portion after `?`
 * - Fragment parameter lists (`#access_token=eyJ_SECRET&state=ok`) redact `hashPart.slice(1)`
 * - Plain anchors (`#section-1`) remain untouched
 * @param {string} hashPart
 * @returns {string}
 */
function redactHashFragment(hashPart) {
  if (!hashPart || hashPart.length <= 1) return hashPart;
  const body = hashPart.slice(1);
  const qIdx = body.indexOf('?');
  if (qIdx !== -1 && !body.slice(0, qIdx).includes('=')) {
    return `#${body.slice(0, qIdx)}?${redactKeyValueQueryString(body.slice(qIdx + 1))}`;
  }
  if (body.includes('=')) {
    return `#${redactKeyValueQueryString(body)}`;
  }
  return hashPart;
}

/**
 * Mask embedded URL credentials (`username`/`password`) on absolute/authority URLs
 * and any query parameter whose decoded name matches `SENSITIVE_SECRET_KEY_RE` to `<REDACTED>`.
 * Preserves non-sensitive query parameters, path structure, and trailing-slash semantics.
 * @param {string} rawUrl
 * @returns {string}
 */
export function redactSensitiveUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return rawUrl || '';
  const hashIdx = rawUrl.indexOf('#');
  const beforeHash = hashIdx === -1 ? rawUrl : rawUrl.slice(0, hashIdx);
  const hashPart = hashIdx === -1 ? '' : rawUrl.slice(hashIdx);

  const qIdx = beforeHash.indexOf('?');
  let basePart = qIdx === -1 ? beforeHash : beforeHash.slice(0, qIdx);
  const rawQuery = qIdx === -1 ? null : beforeHash.slice(qIdx + 1);

  const authPrefixMatch = /^(\s*(?:[a-zA-Z][a-zA-Z0-9+.-]*:)?\/\/)/.exec(basePart);
  if (authPrefixMatch) {
    const prefix = authPrefixMatch[1];
    const rest = basePart.slice(prefix.length);
    const pathStart = rest.search(/[/\\]/);
    const authority = pathStart === -1 ? rest : rest.slice(0, pathStart);
    const pathTail = pathStart === -1 ? '' : rest.slice(pathStart);
    const atIdx = authority.lastIndexOf('@');
    if (atIdx !== -1) {
      const userinfo = authority.slice(0, atIdx);
      const hostPort = authority.slice(atIdx + 1);
      if (userinfo.length > 0) {
        const colonIdx = userinfo.indexOf(':');
        let maskedUserinfo;
        if (colonIdx === -1) {
          maskedUserinfo = '<REDACTED>';
        } else {
          const rawUser = userinfo.slice(0, colonIdx);
          const rawPass = userinfo.slice(colonIdx + 1);
          maskedUserinfo = `${rawUser ? '<REDACTED>' : ''}:${rawPass ? '<REDACTED>' : ''}`;
        }
        basePart = `${prefix}${maskedUserinfo}@${hostPort}${pathTail}`;
      }
    }
  } else {
    try {
      const parsed = new URL(basePart);
      if (parsed.username || parsed.password) {
        const maskedUser = parsed.username ? '<REDACTED>' : '';
        const maskedPass = parsed.password ? '<REDACTED>' : '';
        const creds = parsed.password ? `${maskedUser}:${maskedPass}` : maskedUser;
        const pathname = parsed.pathname === '/' && !basePart.endsWith('/') ? '' : parsed.pathname;
        basePart = `${parsed.protocol}//${creds}@${parsed.host}${pathname}`;
      }
    } catch {
      // Relative URL — no authority credentials
    }
  }

  const redactedQuery = rawQuery !== null ? redactKeyValueQueryString(rawQuery) : null;
  const querySuffix = redactedQuery !== null ? `?${redactedQuery}` : '';
  const redactedHash = hashPart ? redactHashFragment(hashPart) : '';
  return `${basePart}${querySuffix}${redactedHash}`;
}

/**
 * Detect `application/x-www-form-urlencoded` key=value payloads (excluding JSON/multiline drafts).
 * Validates `&`-delimited segments' keys (non-empty keys without whitespace/`{`/`}`/`"`,
 * at least one `=`, no raw `\r`/`\n`), allowing parameter values that embed JSON payloads.
 * @param {string} trimmed
 * @returns {boolean}
 */
function looksLikeFormUrlEncoded(trimmed) {
  if (!trimmed.includes('=') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return false;
  }
  if (/[\r\n]/.test(trimmed)) {
    return false;
  }
  let hasPair = false;
  for (const seg of trimmed.split('&')) {
    if (!seg) continue;
    const eq = seg.indexOf('=');
    const k = eq === -1 ? seg : seg.slice(0, eq);
    if (k.length === 0 || /[\s{}"]/.test(k)) {
      return false;
    }
    if (eq !== -1) {
      hasPair = true;
    }
  }
  return hasPair;
}

const SENSITIVE_STRING_LINE_STOP_RE = /[ \t]*(?:"(?:\\.|[^"\\\r\n])+"[ \t]*:|[}\]])/y;

/**
 * Scan a JSON-quoted string starting at `str[start] === '"'`.
 * Stops at closing unescaped `"`, a raw line break (`\r`/`\n`), or end-of-string.
 * @param {string} str
 * @param {number} start
 * @returns {{ end: number, closed: boolean }}
 */
function scanJsonStringEnd(str, start) {
  let i = start + 1;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '\\') {
      i = Math.min(i + 2, str.length);
      continue;
    }
    if (ch === '"') {
      return { end: i + 1, closed: true };
    }
    if (ch === '\r' || ch === '\n') {
      return { end: i, closed: false };
    }
    i += 1;
  }
  return { end: str.length, closed: false };
}

/**
 * Scan a quoted string value for a sensitive key starting at `str[start] === quote`.
 * Unlike `scanJsonStringEnd()`, scans across raw `\r`/`\n` (e.g. multiline PEM private keys)
 * until the closing unescaped `quote`, stopping early only when a newline is immediately
 * followed by a new JSON property line or a closing container delimiter (`}`/`]`).
 * @param {string} str
 * @param {number} start
 * @param {'"' | "'"} [quote='"']
 * @returns {{ end: number, closed: boolean }}
 */
function scanSensitiveJsonStringEnd(str, start, quote = '"') {
  let i = start + 1;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '\\') {
      i = Math.min(i + 2, str.length);
      continue;
    }
    if (ch === quote) {
      return { end: i + 1, closed: true };
    }
    if (ch === '\r' || ch === '\n') {
      const nextLineStart = ch === '\r' && str[i + 1] === '\n' ? i + 2 : i + 1;
      SENSITIVE_STRING_LINE_STOP_RE.lastIndex = nextLineStart;
      if (SENSITIVE_STRING_LINE_STOP_RE.test(str)) {
        return { end: i, closed: false };
      }
      i = nextLineStart;
      continue;
    }
    i += 1;
  }
  return { end: str.length, closed: false };
}

/**
 * Scan a JSON composite value (`{...}` or `[...]`) starting at `str[start]`.
 * Respects quoted strings (including multiline strings) and escapes; if unterminated, consumes to end-of-string.
 * @param {string} str
 * @param {number} start
 * @returns {number}
 */
function scanJsonCompositeEnd(str, start) {
  /** @type {string[]} */
  const stack = [];
  let i = start;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '"') {
      i = scanSensitiveJsonStringEnd(str, i, '"').end;
      continue;
    }
    if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') {
      if (stack.length > 0 && stack[stack.length - 1] === ch) {
        stack.pop();
        if (stack.length === 0) return i + 1;
      } else {
        return i;
      }
    }
    i += 1;
  }
  return str.length;
}

/**
 * Redact sensitive JSON-style `"key": value` pairs in malformed JSON or text drafts
 * so temporarily invalid JSON bodies never expose plaintext secrets while masked.
 * @param {string} text
 * @returns {string}
 */
function redactMalformedJsonText(text) {
  let out = '';
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i];
    if (ch !== '"') {
      out += ch;
      i += 1;
      continue;
    }

    const keyScan = scanJsonStringEnd(text, i);
    const rawKeyToken = text.slice(i, keyScan.end);
    if (!keyScan.closed) {
      out += rawKeyToken;
      i = keyScan.end;
      continue;
    }

    let j = keyScan.end;
    while (j < len && (text[j] === ' ' || text[j] === '\t' || text[j] === '\r' || text[j] === '\n')) {
      j += 1;
    }
    if (j >= len || text[j] !== ':') {
      out += rawKeyToken;
      i = keyScan.end;
      continue;
    }
    j += 1;
    while (j < len && (text[j] === ' ' || text[j] === '\t' || text[j] === '\r' || text[j] === '\n')) {
      j += 1;
    }

    let decodedKey;
    try {
      decodedKey = JSON.parse(rawKeyToken);
    } catch {
      decodedKey = rawKeyToken.slice(1, -1);
    }

    if (!isSensitiveKeyName(decodedKey)) {
      out += text.slice(i, j);
      i = j;
      if (i < len && text[i] === '"') {
        const valScan = scanJsonStringEnd(text, i);
        out += text.slice(i, valScan.end);
        i = valScan.end;
      }
      continue;
    }

    out += text.slice(i, j);
    i = j;
    if (i >= len) break;

    const valCh = text[i];
    if (valCh === ',' || valCh === '}' || valCh === ']') {
      continue;
    }
    if (valCh === '"' || valCh === "'") {
      const valScan = scanSensitiveJsonStringEnd(text, i, valCh);
      out += '"<REDACTED>"';
      i = valScan.end;
    } else if (valCh === '{' || valCh === '[') {
      const compEnd = scanJsonCompositeEnd(text, i);
      out += '"<REDACTED>"';
      i = compEnd;
    } else {
      let k = i;
      while (k < len && !/[,\r\n}\]]/.test(text[k])) {
        k += 1;
      }
      out += '"<REDACTED>"';
      i = k;
    }
  }

  return out;
}

/**
 * Internal implementation of `redactSensitiveBody()` with optional compact JSON serialization
 * for nested JSON payloads inside `application/x-www-form-urlencoded` or URL parameters.
 * @param {string} bodyText
 * @param {{ compact?: boolean }} [opts]
 * @returns {string}
 */
function redactSensitiveBodyInternal(bodyText, opts = {}) {
  if (typeof bodyText !== 'string' || !bodyText.trim()) return bodyText || '';
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    const trimmed = bodyText.trim();
    if (looksLikeFormUrlEncoded(trimmed)) {
      return redactKeyValueQueryString(trimmed);
    }
    return redactMalformedJsonText(bodyText);
  }
  /** @param {any} node @param {number} depth @returns {any} */
  function walk(node, depth) {
    if (node === null || node === undefined || typeof node !== 'object') return node;
    if (depth > 24) return '<TRUNCATED>';
    if (Array.isArray(node)) return node.map((item) => walk(item, depth + 1));
    /** @type {Record<string, any>} */
    const copy = {};
    for (const [k, v] of Object.entries(node)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      copy[k] = isSensitiveKeyName(k) ? '<REDACTED>' : walk(v, depth + 1);
    }
    return copy;
  }
  return opts.compact ? JSON.stringify(walk(parsed, 0)) : JSON.stringify(walk(parsed, 0), null, 2);
}

/**
 * Recursively mask sensitive fields (`password`, `secret`, `token`, `apiKey`, `connection_string`,
 * `database_url`, etc.) inside serialized JSON, `application/x-www-form-urlencoded`, or
 * temporarily malformed JSON draft request bodies.
 * @param {string} bodyText
 * @returns {string}
 */
export function redactSensitiveBody(bodyText) {
  return redactSensitiveBodyInternal(bodyText);
}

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
      resolvedSegments.push(seg.replace(/\\:/g, ':').replace(/\\/g, '%5C'));
    }
  }

  const rawResolved = resolvedSegments.join('/');

  // Ensure path ALWAYS starts with a single `/` and can never start with `//` or `/\` (protocol-relative redirect/SSRF)
  const resolvedPath = '/' + rawResolved.replace(/^[/\\]+/, '');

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
 *   redactSecrets?: boolean,
 * }} req
 * @returns {string}
 */
export function generateNulweldHttpSnippet({
  method,
  pathWithQuery,
  origin = 'http://localhost:4000',
  headers = {},
  bodyText = '',
  redactSecrets = false,
}) {
  const upper = sanitizeHttpMethod(method);
  const lower = upper.toLowerCase();
  const effectiveOrigin = redactSecrets
    ? redactSensitiveUrl(origin || 'http://localhost:4000')
    : (origin || 'http://localhost:4000');
  const effectivePathWithQuery = redactSecrets ? redactSensitiveUrl(pathWithQuery) : pathWithQuery;
  const effectiveHeaders = redactSecrets ? redactSensitiveHeaders(headers) : headers;
  const effectiveBodyText = redactSecrets ? redactSensitiveBody(bodyText) : bodyText;
  const cleanHeaders = Object.entries(effectiveHeaders || {})
    .map(([k, v]) => [String(k || '').trim(), stripHeaderControlChars(v)])
    .filter(([k, v]) => !FORBIDDEN_KEYS.has(k) && SAFE_HEADER_NAME_RE.test(k) && v !== '');
  const hasBody = !['GET', 'HEAD'].includes(upper) && Boolean(effectiveBodyText && effectiveBodyText.trim());

  let parsedBody = null;
  if (hasBody) {
    try {
      parsedBody = JSON.parse(effectiveBodyText);
    } catch {
      parsedBody = effectiveBodyText;
    }
  }

  const clientOpts = [`  baseUrl: ${JSON.stringify(effectiveOrigin)},`];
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
          `const data = await http.delete(${JSON.stringify(effectivePathWithQuery)}, {\n  body: ${bodyPropStr},\n});`
        );
      } else {
        lines.push(
          `const data = await http.${lower}(${JSON.stringify(effectivePathWithQuery)}, ${bodyArgStr});`
        );
      }
    } else {
      lines.push(`const data = await http.${lower}(${JSON.stringify(effectivePathWithQuery)});`);
    }
  } else if (hasBody) {
    lines.push(
      `const data = await http.request(${JSON.stringify(effectivePathWithQuery)}, {\n  method: ${JSON.stringify(upper)},\n  body: ${bodyPropStr},\n});`
    );
  } else {
    lines.push(
      `const data = await http.request(${JSON.stringify(effectivePathWithQuery)}, { method: ${JSON.stringify(upper)} });`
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
 *   redactSecrets?: boolean,
 * }} req
 * @returns {string}
 */
export function generateFetchSnippet({ method, fullUrl, headers = {}, bodyText = '', redactSecrets = false }) {
  const upper = sanitizeHttpMethod(method);
  const effectiveUrl = redactSecrets ? redactSensitiveUrl(fullUrl) : fullUrl;
  const effectiveHeaders = redactSecrets ? redactSensitiveHeaders(headers) : headers;
  const effectiveBodyText = redactSecrets ? redactSensitiveBody(bodyText) : bodyText;
  const hdrs = /** @type {Record<string, string>} */ ({});
  for (const [rawKey, rawVal] of Object.entries(effectiveHeaders || {})) {
    const k = String(rawKey || '').trim();
    const v = stripHeaderControlChars(rawVal);
    if (!FORBIDDEN_KEYS.has(k) && SAFE_HEADER_NAME_RE.test(k) && v !== '') hdrs[k] = v;
  }
  const hasBody = !['GET', 'HEAD'].includes(upper) && Boolean(effectiveBodyText && effectiveBodyText.trim());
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
      const parsed = JSON.parse(effectiveBodyText);
      bodyExpr = `JSON.stringify(${JSON.stringify(parsed, null, 2).replace(/\n/g, '\n  ')})`;
    } catch {
      bodyExpr = JSON.stringify(effectiveBodyText);
    }
    initLines.push(`  body: ${bodyExpr},`);
  }

  return [
    `const response = await fetch(${JSON.stringify(effectiveUrl)}, {`,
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
 *   redactSecrets?: boolean,
 * }} req
 * @returns {string}
 */
export function generateCurlSnippet({ method, fullUrl, headers = {}, bodyText = '', redactSecrets = false }) {
  const upper = sanitizeHttpMethod(method);
  const cleanedUrl = stripHeaderControlChars(fullUrl);
  const safeUrl = redactSecrets ? redactSensitiveUrl(cleanedUrl) : cleanedUrl;
  const effectiveHeaders = redactSecrets ? redactSensitiveHeaders(headers) : headers;
  const effectiveBodyText = redactSecrets ? redactSensitiveBody(bodyText) : bodyText;
  /** @type {string[]} */
  const flagParts = [];
  let hasContentType = false;

  for (const [rawKey, rawVal] of Object.entries(effectiveHeaders || {})) {
    const k = String(rawKey || '').trim();
    const v = stripHeaderControlChars(rawVal);
    if (FORBIDDEN_KEYS.has(k) || !SAFE_HEADER_NAME_RE.test(k) || !v) continue;
    if (k.toLowerCase() === 'content-type') hasContentType = true;
    flagParts.push(`  -H ${shellQuote(`${k}: ${v}`)}`);
  }

  const hasBody = !['GET', 'HEAD'].includes(upper) && Boolean(effectiveBodyText && effectiveBodyText.trim());
  if (hasBody) {
    if (!hasContentType) {
      flagParts.push(`  -H ${shellQuote('Content-Type: application/json')}`);
    }
    let compactBody = effectiveBodyText.trim().replace(/\0/g, '');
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
