// @ts-check
import { createToken, VERSION } from '../core/index.js';

export const HTTP_TOKEN = createToken('@nulweld/http');
export const TYPED_HTTP_TOKEN = createToken('@nulweld/http:typed');

/**
 * Brand carried by every `HttpError` (registry symbol, so it survives duplicate module copies).
 * `@nulweld/server` uses it to recognise a failed outbound call without depending on this package
 * or guessing from the error's name.
 */
export const HTTP_ERROR_BRAND = Symbol.for('nulweld.http.HttpError');

/**
 * Typed HTTP error carrying response metadata and parsed error body.
 */
export class HttpError extends Error {
  /**
   * @param {{ message?: string, status?: number, statusText?: string, body?: any, url?: string, cause?: any }} [info]
   */
  constructor({ message, status = 0, statusText = '', body = null, url = '', cause } = {}) {
    super(message || (status ? `HTTP ${status}${statusText ? ' ' + statusText : ''}` : statusText || 'HTTP Error'));
    this.name = 'HttpError';
    this.status = status;
    this.statusText = statusText;
    this.body = body;
    this.url = url;
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

Object.defineProperty(HttpError.prototype, HTTP_ERROR_BRAND, { value: true });

/**
 * Normalize `Headers`, `[name, value][]` tuple arrays (`HeadersInit`), or plain header objects
 * into `[key, value]` entries.
 * @param {any} src
 * @returns {Array<[string, any]>}
 */
function toHeaderEntries(src) {
  if (!src) return [];
  if (typeof Headers !== 'undefined' && src instanceof Headers) {
    return Array.from(src.entries());
  }
  if (Array.isArray(src)) {
    /** @type {Array<[string, any]>} */
    const out = [];
    for (let i = 0; i < src.length; i++) {
      const entry = src[i];
      if (Array.isArray(entry) && entry.length >= 2) {
        out.push([String(entry[0]), entry[1]]);
      }
    }
    return out;
  }
  if (typeof src === 'object') {
    return Object.entries(src);
  }
  return [];
}

/**
 * Merge header objects case-insensitively while preserving caller casing.
 * Passing `undefined` or `null` for a header value removes any inherited value.
 * @param {Record<string, string | undefined | null> | Headers | ReadonlyArray<[string, string | undefined | null]>} [baseHeaders]
 * @param {Record<string, string | undefined | null> | Headers | ReadonlyArray<[string, string | undefined | null]>} [overrideHeaders]
 * @returns {Record<string, string>}
 */
function mergeHeaders(baseHeaders, overrideHeaders) {
  /** @type {Map<string, [string, string]>} */
  const map = new Map();

  const apply = (src) => {
    const entries = toHeaderEntries(src);
    for (const [k, v] of entries) {
      const lower = k.toLowerCase();
      if (v === undefined || v === null) {
        map.delete(lower);
      } else {
        map.set(lower, [k, String(v)]);
      }
    }
  };

  apply(baseHeaders);
  apply(overrideHeaders);

  /** @type {Record<string, string>} */
  const out = {};
  for (const [, [origKey, val]] of map) {
    out[origKey] = val;
  }
  return out;
}

/**
 * @param {Record<string, string> | Headers | ReadonlyArray<[string, string]> | null | undefined} headers
 * @param {string} lowerName
 * @returns {boolean}
 */
function hasHeader(headers, lowerName) {
  if (!headers) return false;
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return headers.has(lowerName);
  }
  if (Array.isArray(headers)) {
    return toHeaderEntries(headers).some(([k]) => k.toLowerCase() === lowerName);
  }
  return Object.keys(headers).some((k) => k.toLowerCase() === lowerName);
}

const SYNTHETIC_ORIGIN = 'http://__nulweld_local_origin__.invalid';
const SENSITIVE_HEADER_RE =
  /^(?:authorization|proxy-authorization|cookie|proxy-cookie|set-cookie)$|api-?key|access-?key|client-?key|master-?key|auth|token|secret|session|credential|signature/i;
const ASCII_CONTROL_RE = /[\x00-\x1f\x7f]/;
const PROTOCOL_RELATIVE_RE = /^(?:\/\/|\/\\|\\)/;
const SCHEME_PREFIX_RE = /^[a-z][a-z0-9+.-]*:/i;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,/i;
const UNSAFE_URL_SCHEME_RE = /^(?:javascript|vbscript|file):/i;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_RETRY_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']);
const DEFAULT_RETRY_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504]);

/**
 * Reject dangerous executable/local URL schemes (`javascript:`, `vbscript:`, `file:`, and all
 * `data:` URLs except an explicit safe raster base64 image allowlist, matching `@nulweld/web` `isUnsafeUrl`).
 * @param {unknown} rawUrl
 * @returns {boolean}
 */
function isUnsafeRequestUrl(rawUrl) {
  const compact = String(rawUrl ?? '').replace(/[\x00-\x20\x7f]+/g, '');
  if (UNSAFE_URL_SCHEME_RE.test(compact)) return true;
  if (/^data:/i.test(compact)) {
    return !SAFE_DATA_IMAGE_RE.test(compact);
  }
  return false;
}

/**
 * Parse an HTTP `Retry-After` header value (delta-seconds or HTTP-date) into milliseconds.
 * @param {string | null | undefined} value
 * @returns {number | null}
 */
function parseRetryAfterMs(value) {
  if (!value) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.ceil(secs * 1000) : null;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return null;
}

/**
 * Normalize `retry` option (`number | HttpRetryOptions`) into a resolved config.
 * Defaults to `limit: 0` (no retries) and idempotent methods only.
 * @param {any} retryOpt
 */
function normalizeRetryConfig(retryOpt) {
  if (!retryOpt) {
    return {
      limit: 0,
      methods: DEFAULT_RETRY_METHODS,
      statusCodes: DEFAULT_RETRY_STATUS_CODES,
      delayMs: 200,
      maxDelayMs: 10000,
      respectRetryAfter: true,
    };
  }
  if (typeof retryOpt === 'number') {
    return {
      limit: Number.isFinite(retryOpt) && retryOpt > 0 ? Math.floor(retryOpt) : 0,
      methods: DEFAULT_RETRY_METHODS,
      statusCodes: DEFAULT_RETRY_STATUS_CODES,
      delayMs: 200,
      maxDelayMs: 10000,
      respectRetryAfter: true,
    };
  }
  const limit =
    typeof retryOpt.limit === 'number' && Number.isFinite(retryOpt.limit) && retryOpt.limit > 0
      ? Math.floor(retryOpt.limit)
      : 0;
  const methods = Array.isArray(retryOpt.methods)
    ? new Set(retryOpt.methods.map((m) => String(m).toUpperCase()))
    : DEFAULT_RETRY_METHODS;
  const statusCodes = Array.isArray(retryOpt.statusCodes)
    ? new Set(retryOpt.statusCodes.map(Number))
    : DEFAULT_RETRY_STATUS_CODES;
  const delayMs =
    typeof retryOpt.delayMs === 'number' && Number.isFinite(retryOpt.delayMs) && retryOpt.delayMs >= 0
      ? retryOpt.delayMs
      : 200;
  const maxDelayMs =
    typeof retryOpt.maxDelayMs === 'number' && Number.isFinite(retryOpt.maxDelayMs) && retryOpt.maxDelayMs >= 0
      ? retryOpt.maxDelayMs
      : 10000;
  return {
    limit,
    methods,
    statusCodes,
    delayMs,
    maxDelayMs,
    respectRetryAfter: retryOpt.respectRetryAfter !== false,
  };
}

/**
 * Sleep for `ms` milliseconds while respecting an optional `AbortSignal` with zero listener leaks.
 * @param {number} ms
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<void>}
 */
function sleepWithAbort(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Resolve a redirect `Location` header relative to `currentUrl`, enforce an `http:`/`https:`
 * protocol allowlist, and determine whether the hop crosses origins.
 * @param {string} currentUrl
 * @param {string} locationHeader
 * @returns {{ nextUrl: string, crossOrigin: boolean, protocol: string }}
 */
function resolveRedirectTarget(currentUrl, locationHeader) {
  const loc =
    typeof globalThis !== 'undefined'
      ? (/** @type {any} */ (globalThis).location ?? /** @type {any} */ (globalThis).window?.location)
      : undefined;
  const hasPageOrigin = Boolean(loc && loc.origin && loc.origin !== 'null');
  const pageOrigin = hasPageOrigin ? loc.origin : SYNTHETIC_ORIGIN;
  let currentParsed;
  if (hasPageOrigin && loc.href) {
    try {
      currentParsed = new URL(currentUrl, loc.href);
    } catch {
      currentParsed = new URL(currentUrl, pageOrigin);
    }
  } else {
    currentParsed = new URL(currentUrl, pageOrigin);
  }
  const nextParsed = new URL(locationHeader, currentParsed);
  const cleanedCurrent = String(currentUrl ?? '').replace(/[\x00-\x1f\x7f]+/g, '').trim();
  const cleanedLocation = String(locationHeader ?? '').replace(/[\x00-\x1f\x7f]+/g, '').trim();
  const isRelativeToSyntheticOrigin =
    pageOrigin === SYNTHETIC_ORIGIN &&
    currentParsed.origin === SYNTHETIC_ORIGIN &&
    !SCHEME_PREFIX_RE.test(cleanedCurrent) &&
    !PROTOCOL_RELATIVE_RE.test(cleanedCurrent);
  const locationHasAuthority =
    SCHEME_PREFIX_RE.test(cleanedLocation) || PROTOCOL_RELATIVE_RE.test(cleanedLocation);
  const crossOrigin =
    (isRelativeToSyntheticOrigin && locationHasAuthority) ||
    !currentParsed.origin ||
    currentParsed.origin === 'null' ||
    !nextParsed.origin ||
    nextParsed.origin === 'null' ||
    currentParsed.origin !== nextParsed.origin;
  const nextUrl =
    isRelativeToSyntheticOrigin && !locationHasAuthority && nextParsed.origin === SYNTHETIC_ORIGIN
      ? nextParsed.pathname + nextParsed.search + nextParsed.hash
      : nextParsed.href;
  return { nextUrl, crossOrigin, protocol: nextParsed.protocol.toLowerCase() };
}

/**
 * Detect protocol-relative URLs (`//`, `/\`, `\`), scheme-prefixed relative URLs (`http:evil.com`),
 * or ASCII control characters (`\x00-\x1f`, `\x7f`), even when obfuscated with leading/trailing
 * ASCII whitespace or embedded control chars.
 * @param {string} path
 * @returns {boolean}
 */
function isProtocolRelativeOrControlPath(path) {
  const str = String(path ?? '');
  if (ASCII_CONTROL_RE.test(str)) return true;
  const trimmed = str.trim();
  return PROTOCOL_RELATIVE_RE.test(trimmed) || SCHEME_PREFIX_RE.test(trimmed);
}

/**
 * Reject protocol-relative paths, scheme-prefixed relative paths, or paths containing ASCII control characters.
 * @param {string} path
 * @param {string} [contextLabel]
 */
function assertSafeRelativePath(path, contextLabel) {
  if (isProtocolRelativeOrControlPath(path)) {
    const suffix = contextLabel ? ` for ${contextLabel}` : '';
    throw new Error(`Protocol-relative route path "${path}" is not allowed${suffix}`);
  }
}

/**
 * Resolve a URL string's origin (optionally relative to `fallbackOrigin`), returning `null` if opaque or unparseable.
 * @param {string} urlStr
 * @param {string | undefined} fallbackOrigin
 * @returns {string | null}
 */
function resolveOrigin(urlStr, fallbackOrigin) {
  try {
    const parsed = fallbackOrigin !== undefined ? new URL(urlStr, fallbackOrigin) : new URL(urlStr);
    if (!parsed.origin || parsed.origin === 'null') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Determine whether `resolvedUrl` targets a different origin than `baseUrl`
 * (or than the current page origin when `baseUrl` is empty).
 * @param {string} baseUrl
 * @param {string} resolvedUrl
 * @returns {boolean}
 */
function isCrossOriginUrl(baseUrl, resolvedUrl) {
  const loc =
    typeof globalThis !== 'undefined'
      ? (/** @type {any} */ (globalThis).location ?? /** @type {any} */ (globalThis).window?.location)
      : undefined;
  const hasPageOrigin = Boolean(loc && loc.origin && loc.origin !== 'null');
  const pageOrigin = hasPageOrigin ? loc.origin : SYNTHETIC_ORIGIN;
  const normalizedBase = baseUrl ? String(baseUrl).replace(/[\x00-\x1f\x7f]+/g, '').trim() : '';
  const normalizedTarget = String(resolvedUrl ?? '')
    .replace(/[\x00-\x1f\x7f]+/g, '')
    .trim()
    .replace(/^\/\\+/, '//')
    .replace(/^\\+/, '//');
  if (!hasPageOrigin) {
    const baseHasAuthority =
      Boolean(normalizedBase) &&
      (SCHEME_PREFIX_RE.test(normalizedBase) || PROTOCOL_RELATIVE_RE.test(normalizedBase));
    const targetHasAuthority =
      SCHEME_PREFIX_RE.test(normalizedTarget) || PROTOCOL_RELATIVE_RE.test(normalizedTarget);
    if (baseHasAuthority !== targetHasAuthority) {
      return true;
    }
  }
  const baseOrigin = normalizedBase
    ? resolveOrigin(
        normalizedBase,
        !hasPageOrigin && SCHEME_PREFIX_RE.test(normalizedBase) ? undefined : pageOrigin,
      )
    : pageOrigin;
  const targetOrigin = resolveOrigin(
    normalizedTarget,
    !hasPageOrigin && SCHEME_PREFIX_RE.test(normalizedTarget) ? undefined : pageOrigin,
  );
  if (!baseOrigin || !targetOrigin) return true;
  return baseOrigin !== targetOrigin;
}

/**
 * Filter sensitive authentication/credential headers from client-level default headers
 * before sending a cross-origin request.
 * @param {Record<string, string | undefined | null> | Headers | ReadonlyArray<[string, string | undefined | null]>} defaultHeaders
 * @returns {Record<string, string>}
 */
function stripSensitiveHeaders(defaultHeaders) {
  /** @type {Record<string, string>} */
  const safe = {};
  const entries = toHeaderEntries(defaultHeaders);
  for (const [k, v] of entries) {
    if (v === undefined || v === null) continue;
    if (SENSITIVE_HEADER_RE.test(k)) continue;
    safe[k] = String(v);
  }
  return safe;
}

/**
 * Build final request URL from baseUrl, path, and optional query params (preserving `#hash` order).
 * @param {string} baseUrl
 * @param {string} path
 * @param {Record<string, any>} [params]
 * @param {boolean} [allowProtocolRelative=true]
 * @returns {string}
 */
function buildUrl(baseUrl, path, params, allowProtocolRelative = true) {
  const rawPath = String(path ?? '');
  if (!allowProtocolRelative) {
    assertSafeRelativePath(rawPath);
  }
  const trimmedPath = rawPath.trim();
  let url;
  if (/^https?:\/\//i.test(trimmedPath) || trimmedPath.startsWith('//') || /^data:/i.test(trimmedPath)) {
    url = rawPath;
  } else if (!baseUrl) {
    url = rawPath;
  } else {
    const cleanBase = String(baseUrl).replace(/\/+$/, '');
    if (!rawPath) {
      url = cleanBase;
    } else if (rawPath.startsWith('/') || rawPath.startsWith('?') || rawPath.startsWith('#')) {
      url = cleanBase + rawPath;
    } else {
      url = cleanBase + '/' + rawPath;
    }
  }

  if (params && typeof params === 'object') {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) {
        for (const item of v) {
          if (item !== undefined && item !== null) sp.append(k, String(item));
        }
      } else {
        sp.append(k, String(v));
      }
    }
    const qs = sp.toString();
    if (qs) {
      const hashIdx = url.indexOf('#');
      const basePart = hashIdx !== -1 ? url.slice(0, hashIdx) : url;
      const hashPart = hashIdx !== -1 ? url.slice(hashIdx) : '';
      url = basePart + (basePart.includes('?') ? '&' : '?') + qs + hashPart;
    }
  }

  return url;
}

/**
 * Race a response body parsing promise against an AbortSignal so timeouts and
 * external cancellations remain enforced across the entire body read.
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal} signal
 * @param {Response} response
 * @returns {Promise<T>}
 */
function raceBodyWithAbort(promise, signal, response) {
  if (!signal) return promise;
  if (signal.aborted) {
    if (promise && typeof promise.catch === 'function') {
      promise.catch(() => {});
    }
    try {
      response?.body?.cancel?.().catch?.(() => {});
    } catch {
      // ignore
    }
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      try {
        response?.body?.cancel?.().catch?.(() => {});
      } catch {
        // ignore
      }
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * Check if a request body should be passed straight to `fetch` without JSON.stringify.
 * @param {any} body
 * @returns {boolean}
 */
function isRawBody(body) {
  if (typeof body === 'string') return true;
  if (typeof FormData !== 'undefined' && body instanceof FormData) return true;
  if (typeof Blob !== 'undefined' && body instanceof Blob) return true;
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return true;
  if (typeof ArrayBuffer !== 'undefined' && body instanceof ArrayBuffer) return true;
  if (ArrayBuffer.isView(body)) return true;
  if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) return true;
  return false;
}

/**
 * Parse a Fetch Response body cleanly according to content-type / responseType.
 * On non-OK binary (`blob`/`arrayBuffer`) responses with JSON or text error payloads,
 * parses the structured error body instead of returning an opaque binary buffer.
 * @param {Response} response
 * @param {string} responseType
 * @param {string} [fallbackUrl='']
 */
async function parseResponseBody(response, responseType, fallbackUrl = '') {
  if (responseType === 'raw') return response;
  if (response.status === 204 || response.status === 205) return null;

  const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
  const isJsonContentType =
    contentType.includes('application/json') || contentType.includes('+json');
  const isTextContentType =
    contentType.startsWith('text/') ||
    contentType.includes('application/xml') ||
    contentType.includes('+xml');

  if (responseType === 'blob' || responseType === 'arrayBuffer') {
    if (!response.ok && (isJsonContentType || isTextContentType)) {
      const text = await response.text();
      if (!text) return null;
      if (isJsonContentType) {
        try {
          return JSON.parse(text);
        } catch {
          return text;
        }
      }
      return text;
    }
    return responseType === 'blob' ? response.blob() : response.arrayBuffer();
  }
  if (responseType === 'text') return response.text();

  const expectsJson = responseType === 'json' || isJsonContentType;

  const text = await response.text();
  if (!text) return null;

  if (expectsJson) {
    try {
      return JSON.parse(text);
    } catch (err) {
      if (!response.ok) {
        return text;
      }
      const errUrl = response.url || fallbackUrl || '';
      throw new HttpError({
        message: `Failed to parse JSON response from ${errUrl}: ${err.message}`,
        status: response.status,
        statusText: response.statusText,
        body: text,
        url: errUrl,
        cause: err,
      });
    }
  }

  return text;
}

/**
 * Create a zero-dependency Fetch HTTP client & Nulweld plugin.
 * @param {{
 *   baseUrl?: string,
 *   headers?: Record<string, string | undefined | null> | Headers | ReadonlyArray<[string, string | undefined | null]>,
 *   timeoutMs?: number,
 *   credentials?: RequestCredentials,
 *   retry?: number | { limit?: number, methods?: string[], statusCodes?: number[], delayMs?: number, maxDelayMs?: number, respectRetryAfter?: boolean },
 *   safeRedirects?: boolean | { maxRedirects?: number },
 *   onRequest?: (config: any) => any | Promise<any>,
 *   onError?: (error: HttpError, config: any) => any | Promise<any>,
 *   fetch?: typeof globalThis.fetch
 * }} [options]
 */
export function createHttpClient({
  baseUrl = '',
  headers: defaultHeaders = {},
  timeoutMs = 15000,
  credentials: defaultCredentials,
  retry: defaultRetry = 0,
  safeRedirects: defaultSafeRedirects = false,
  onRequest,
  onError,
  fetch: customFetch,
} = {}) {
  /**
   * Perform an HTTP request with interceptors, timeout abort, optional retries & safe redirects, and automatic JSON handling.
   * @param {string} path
   * @param {any} [opts]
   */
  async function request(path, opts = {}) {
    if (isUnsafeRequestUrl(path)) {
      throw new HttpError({
        message: `Unsafe URL scheme is not allowed: "${String(path)}"`,
        status: 0,
        statusText: 'Unsafe URL',
        url: String(path),
      });
    }
    const resolvedUrl = buildUrl(baseUrl, path, opts.params ?? opts.query, !opts._fromRouteTemplate);
    if (isUnsafeRequestUrl(resolvedUrl)) {
      throw new HttpError({
        message: `Unsafe URL scheme is not allowed: "${resolvedUrl}"`,
        status: 0,
        statusText: 'Unsafe URL',
        url: resolvedUrl,
      });
    }
    const fetchFn = customFetch || globalThis.fetch;
    if (typeof fetchFn !== 'function') {
      throw new HttpError({
        message: 'Native fetch API is not available in this environment.',
        status: 0,
        statusText: 'Environment Error',
        url: resolvedUrl,
      });
    }

    const crossOrigin = isCrossOriginUrl(baseUrl, resolvedUrl);
    const effectiveDefaults = crossOrigin ? stripSensitiveHeaders(defaultHeaders) : defaultHeaders;
    const effectiveCredentials =
      opts.credentials !== undefined ? opts.credentials : (crossOrigin ? undefined : defaultCredentials);

    /** @type {Set<string>} */
    const explicitOptHeaderKeys = new Set();
    if (opts.headers) {
      const optEntries = toHeaderEntries(opts.headers);
      for (const [k, v] of optEntries) {
        const lower = k.toLowerCase();
        if (v === undefined || v === null) {
          explicitOptHeaderKeys.delete(lower);
        } else {
          explicitOptHeaderKeys.add(lower);
        }
      }
    }

    let config = {
      url: resolvedUrl,
      method: String(opts.method || 'GET').toUpperCase(),
      headers: mergeHeaders(effectiveDefaults, opts.headers),
      body: opts.body,
      timeoutMs: opts.timeoutMs ?? timeoutMs,
      responseType: opts.responseType || 'auto',
      signal: opts.signal,
      credentials: effectiveCredentials,
      retry: opts.retry !== undefined ? opts.retry : defaultRetry,
      safeRedirects: opts.safeRedirects !== undefined ? opts.safeRedirects : defaultSafeRedirects,
    };

    if (typeof onRequest === 'function') {
      const updated = await onRequest(config);
      if (updated && typeof updated === 'object') {
        config = updated;
      }
      config.url = String(config.url ?? '');
      if (isUnsafeRequestUrl(config.url)) {
        throw new HttpError({
          message: `Unsafe URL scheme is not allowed: "${config.url}"`,
          status: 0,
          statusText: 'Unsafe URL',
          url: config.url,
        });
      }
      config.headers = mergeHeaders(config.headers);
      const originChanged = isCrossOriginUrl(resolvedUrl, config.url);
      if (originChanged || isCrossOriginUrl(baseUrl, config.url)) {
        for (const k of Object.keys(config.headers)) {
          if (
            SENSITIVE_HEADER_RE.test(k) &&
            (originChanged || !explicitOptHeaderKeys.has(k.toLowerCase()))
          ) {
            delete config.headers[k];
          }
        }
        if (originChanged || opts.credentials === undefined) {
          config.credentials = undefined;
        }
      }
    }

    const method = String(config.method || 'GET').toUpperCase();
    config.method = method;
    const allowsBody = method !== 'GET' && method !== 'HEAD';

    let serializedBody = allowsBody ? config.body : undefined;
    if (
      allowsBody &&
      typeof FormData !== 'undefined' &&
      serializedBody instanceof FormData &&
      !explicitOptHeaderKeys.has('content-type')
    ) {
      for (const k of Object.keys(config.headers)) {
        if (k.toLowerCase() === 'content-type') {
          delete config.headers[k];
        }
      }
    } else if (allowsBody && serializedBody !== undefined && serializedBody !== null && !isRawBody(serializedBody)) {
      serializedBody = JSON.stringify(serializedBody);
      if (!hasHeader(config.headers, 'content-type')) {
        config.headers['Content-Type'] = 'application/json';
      }
    }

    const isRawResponse = config.responseType === 'raw';
    const retryCfg = normalizeRetryConfig(config.retry);
    const isStreamBody = typeof ReadableStream !== 'undefined' && serializedBody instanceof ReadableStream;
    const canRetryRequest = retryCfg.limit > 0 && retryCfg.methods.has(method) && !isStreamBody;
    const safeRedirectsCfg = config.safeRedirects;
    const useSafeRedirects = Boolean(safeRedirectsCfg);
    const maxRedirects =
      typeof safeRedirectsCfg === 'object' &&
      safeRedirectsCfg !== null &&
      typeof safeRedirectsCfg.maxRedirects === 'number' &&
      Number.isFinite(safeRedirectsCfg.maxRedirects)
        ? Math.max(0, Math.floor(safeRedirectsCfg.maxRedirects))
        : 5;

    const hasTimeout = config.timeoutMs > 0 && Number.isFinite(config.timeoutMs);
    const deadline = hasTimeout ? Date.now() + config.timeoutMs : Infinity;

    for (let attempt = 0; ; attempt++) {
      const remainingMs = hasTimeout ? deadline - Date.now() : config.timeoutMs;
      if (hasTimeout && remainingMs <= 0) {
        const timeoutErr = new HttpError({
          message: `Request timed out after ${config.timeoutMs}ms`,
          status: 408,
          statusText: 'Request Timeout',
          body: null,
          url: config.url,
        });
        if (typeof onError === 'function') {
          await onError(timeoutErr, config);
        }
        throw timeoutErr;
      }

      const controller = new AbortController();
      let timedOut = false;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let timer = null;

      const externalSignal = config.signal;
      const useSignalAny =
        isRawResponse &&
        Boolean(externalSignal) &&
        typeof AbortSignal !== 'undefined' &&
        typeof AbortSignal.any === 'function' &&
        externalSignal instanceof AbortSignal;

      const onExternalAbort = () => {
        controller.abort(externalSignal?.reason);
      };

      if (externalSignal && !useSignalAny) {
        if (externalSignal.aborted) {
          controller.abort(externalSignal.reason);
        } else {
          externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }

      const requestSignal = useSignalAny
        ? AbortSignal.any([controller.signal, externalSignal])
        : controller.signal;

      if (hasTimeout) {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, remainingMs);
      }

      const cleanupAbort = (detachExternal = true) => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (detachExternal && externalSignal && !useSignalAny) {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
      };

      /** @type {Response | undefined} */
      let response;
      let parsedBody;
      let currentUrl = config.url;
      let attemptError = null;
      let shouldRetryStatus = false;

      try {
        let hopMethod = method;
        let hopHeaders = { ...config.headers };
        let hopBody = allowsBody && serializedBody !== undefined && serializedBody !== null ? serializedBody : undefined;
        let hopCredentials = config.credentials;

        for (let redirectCount = 0; ; redirectCount++) {
          response = undefined;
          /** @type {RequestInit} */
          const init = {
            method: hopMethod,
            headers: hopHeaders,
            signal: requestSignal,
          };
          if (hopBody !== undefined && hopMethod !== 'GET' && hopMethod !== 'HEAD') {
            init.body = hopBody;
          }
          if (hopCredentials !== undefined) {
            init.credentials = hopCredentials;
          }
          if (useSafeRedirects) {
            init.redirect = 'manual';
          }

          response = await fetchFn(currentUrl, init);

          if (useSafeRedirects && response.type === 'opaqueredirect') {
            try {
              response.body?.cancel?.().catch?.(() => {});
            } catch {}
            throw new HttpError({
              message:
                'Cannot follow opaque redirect because the Location header is not accessible in browser manual redirect mode',
              status: 0,
              statusText: 'Opaque Redirect',
              body: null,
              url: currentUrl,
            });
          }

          if (useSafeRedirects && REDIRECT_STATUS_CODES.has(response.status)) {
            const locationHeader = response.headers?.get?.('location')?.trim();
            if (locationHeader) {
              try {
                response.body?.cancel?.().catch?.(() => {});
              } catch {}
              if (redirectCount >= maxRedirects) {
                throw new HttpError({
                  message: `Maximum redirects (${maxRedirects}) exceeded`,
                  status: response.status,
                  statusText: 'Too Many Redirects',
                  body: null,
                  url: currentUrl,
                });
              }
              if (isUnsafeRequestUrl(locationHeader)) {
                throw new HttpError({
                  message: `Unsafe redirect target "${locationHeader}" is not allowed`,
                  status: 0,
                  statusText: 'Unsafe Redirect',
                  body: null,
                  url: currentUrl,
                });
              }
              let resolvedRedirect;
              try {
                resolvedRedirect = resolveRedirectTarget(currentUrl, locationHeader);
              } catch (urlErr) {
                throw new HttpError({
                  message: `Invalid redirect target "${locationHeader}"`,
                  status: 0,
                  statusText: 'Invalid Redirect',
                  body: null,
                  url: currentUrl,
                  cause: urlErr,
                });
              }
              const { nextUrl, crossOrigin: hopCrossOrigin, protocol: nextProtocol } = resolvedRedirect;
              if (nextProtocol !== 'http:' && nextProtocol !== 'https:') {
                throw new HttpError({
                  message: `Unsafe redirect protocol "${nextProtocol}" in "${locationHeader}" is not allowed`,
                  status: 0,
                  statusText: 'Unsafe Redirect',
                  body: null,
                  url: currentUrl,
                });
              }
              if (hopCrossOrigin) {
                for (const k of Object.keys(hopHeaders)) {
                  if (SENSITIVE_HEADER_RE.test(k)) {
                    delete hopHeaders[k];
                  }
                }
                hopCredentials = undefined;
              }
              if (
                (response.status === 303 && hopMethod !== 'GET' && hopMethod !== 'HEAD') ||
                ((response.status === 301 || response.status === 302) && hopMethod === 'POST')
              ) {
                hopMethod = 'GET';
                hopBody = undefined;
                for (const k of Object.keys(hopHeaders)) {
                  const kl = k.toLowerCase();
                  if (kl === 'content-type' || kl === 'content-length') {
                    delete hopHeaders[k];
                  }
                }
              }
              currentUrl = nextUrl;
              continue;
            }
          }

          break;
        }

        shouldRetryStatus =
          !isRawResponse &&
          Boolean(response) &&
          !response.ok &&
          canRetryRequest &&
          attempt < retryCfg.limit &&
          retryCfg.statusCodes.has(response.status) &&
          !externalSignal?.aborted;

        if (shouldRetryStatus) {
          try {
            response.body?.cancel?.().catch?.(() => {});
          } catch {}
        } else if (isRawResponse) {
          parsedBody = response;
        } else {
          parsedBody = await raceBodyWithAbort(
            parseResponseBody(response, config.responseType, currentUrl),
            requestSignal,
            response
          );
        }
      } catch (err) {
        const wasTimedOut = timedOut;
        const wasAborted = requestSignal.aborted;
        const externallyAborted = Boolean(externalSignal?.aborted);
        cleanupAbort(true);

        const shouldRetryNetwork =
          canRetryRequest &&
          attempt < retryCfg.limit &&
          !wasTimedOut &&
          !externallyAborted &&
          !response &&
          !(err instanceof HttpError);

        if (shouldRetryNetwork) {
          const delay = Math.min(retryCfg.maxDelayMs, retryCfg.delayMs * Math.pow(2, attempt));
          if (hasTimeout && Date.now() + delay >= deadline) {
            attemptError = new HttpError({
              message: `Request timed out after ${config.timeoutMs}ms`,
              status: 408,
              statusText: 'Request Timeout',
              body: null,
              url: currentUrl,
              cause: err,
            });
          } else {
            try {
              await sleepWithAbort(delay, externalSignal);
              continue;
            } catch (abortErr) {
              attemptError = new HttpError({
                message: abortErr?.message || 'The operation was aborted.',
                status: 0,
                statusText: abortErr?.name || 'AbortError',
                body: null,
                url: currentUrl,
                cause: abortErr,
              });
            }
          }
        } else {
          attemptError = wasTimedOut
            ? new HttpError({
                message: `Request timed out after ${config.timeoutMs}ms`,
                status: 408,
                statusText: 'Request Timeout',
                body: null,
                url: currentUrl,
                cause: err,
              })
            : err instanceof HttpError
              ? err
              : !response || wasAborted
                ? new HttpError({
                    message: err?.message || 'Network Error',
                    status: 0,
                    statusText: err?.name || 'Network Error',
                    body: null,
                    url: currentUrl,
                    cause: err,
                  })
                : new HttpError({
                    message: err?.message || 'Response Parse Error',
                    status: response.status,
                    statusText: response.statusText,
                    body: null,
                    url: currentUrl,
                    cause: err,
                  });
        }
      } finally {
        const keepRawAbort = isRawResponse && !attemptError && Boolean(response) && Boolean(response.body);
        cleanupAbort(!keepRawAbort);
      }

      if (attemptError) {
        if (typeof onError === 'function') {
          await onError(attemptError, config);
        }
        throw attemptError;
      }

      if (shouldRetryStatus && response) {
        const retryAfterMs = retryCfg.respectRetryAfter
          ? parseRetryAfterMs(response.headers?.get?.('retry-after'))
          : null;
        const rawDelay = retryAfterMs !== null ? retryAfterMs : retryCfg.delayMs * Math.pow(2, attempt);
        const delay = Math.min(retryCfg.maxDelayMs, rawDelay);
        if (timedOut || (hasTimeout && Date.now() + delay >= deadline)) {
          const timeoutErr = new HttpError({
            message: `Request timed out after ${config.timeoutMs}ms`,
            status: 408,
            statusText: 'Request Timeout',
            body: null,
            url: currentUrl,
          });
          if (typeof onError === 'function') {
            await onError(timeoutErr, config);
          }
          throw timeoutErr;
        }
        try {
          await sleepWithAbort(delay, externalSignal);
          continue;
        } catch (abortErr) {
          const abortHttpErr = new HttpError({
            message: abortErr?.message || 'The operation was aborted.',
            status: 0,
            statusText: abortErr?.name || 'AbortError',
            body: null,
            url: currentUrl,
            cause: abortErr,
          });
          if (typeof onError === 'function') {
            await onError(abortHttpErr, config);
          }
          throw abortHttpErr;
        }
      }

      if (config.responseType !== 'raw' && response && !response.ok) {
        const bodyMsg =
          parsedBody && typeof parsedBody === 'object'
            ? typeof parsedBody.message === 'string'
              ? parsedBody.message
              : typeof parsedBody.detail === 'string'
                ? parsedBody.detail
                : typeof parsedBody.title === 'string'
                  ? parsedBody.title
                  : undefined
            : undefined;
        const httpErr = new HttpError({
          message: bodyMsg || `HTTP ${response.status} ${response.statusText || ''}`.trim(),
          status: response.status,
          statusText: response.statusText,
          body: parsedBody,
          url: currentUrl,
        });
        if (typeof onError === 'function') {
          await onError(httpErr, config);
        }
        throw httpErr;
      }

      return parsedBody;
    }
  }

  const client = {
    name: '@nulweld/http',
    version: VERSION,
    baseUrl: String(baseUrl || ''),
    request,
    /**
     * @param {string} path
     * @param {any} [opts]
     */
    get(path, opts) {
      return request(path, { ...opts, method: 'GET' });
    },
    /**
     * @param {string} path
     * @param {any} [body]
     * @param {any} [opts]
     */
    post(path, body, opts) {
      return request(path, { ...opts, method: 'POST', body });
    },
    /**
     * @param {string} path
     * @param {any} [body]
     * @param {any} [opts]
     */
    put(path, body, opts) {
      return request(path, { ...opts, method: 'PUT', body });
    },
    /**
     * @param {string} path
     * @param {any} [body]
     * @param {any} [opts]
     */
    patch(path, body, opts) {
      return request(path, { ...opts, method: 'PATCH', body });
    },
    /**
     * @param {string} path
     * @param {any} [opts]
     */
    delete(path, opts) {
      return request(path, { ...opts, method: 'DELETE' });
    },
    /**
     * Install the HTTP client plugin into a Nulweld app instance.
     * @param {any} app
     */
    install(app) {
      app.provide(HTTP_TOKEN, client);
    },
  };

  return client;
}

// ============================================================================
// Typed Full-Stack RPC Client (`createTypedClient`)
// ============================================================================

const ROUTE_SHORTHAND_RE = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)$/i;
const ROUTE_LEAF_MARKER = Symbol.for('nulweld.http.routeLeaf');
const BLOCKED_PROXY_KEYS = new Set([
  'then',
  'catch',
  'finally',
  'toJSON',
  'valueOf',
  'toString',
  'constructor',
  'prototype',
  '__proto__',
]);

/**
 * Join route prefix and path cleanly without duplicate slashes.
 * @param {string} prefix
 * @param {string} routePath
 * @returns {string}
 */
function joinRoutePaths(prefix, routePath) {
  const a = String(prefix || '').replace(/\/+$/, '');
  const b = String(routePath || '').replace(/^\/+/, '');
  if (!a && !b) return '/';
  if (!a) return '/' + b;
  if (!b) return a.startsWith('/') ? a : '/' + a;
  const combined = `${a}/${b}`;
  return combined.startsWith('/') ? combined : '/' + combined;
}

/**
 * Avoid duplicating a baseUrl path suffix when manifest `fullPath` already starts with it.
 * Example: baseUrl="/api" + fullPath="/api/orders" -> "/orders" so buildUrl("/api", "/orders") => "/api/orders".
 * @param {string} baseUrl
 * @param {string} fullPath
 * @returns {string}
 */
function stripOverlappingBasePrefix(baseUrl, fullPath) {
  if (!baseUrl || !fullPath || !fullPath.startsWith('/')) return fullPath;
  let basePath = '';
  if (/^https?:\/\//i.test(baseUrl)) {
    try {
      basePath = new URL(baseUrl).pathname;
    } catch {
      return fullPath;
    }
  } else {
    basePath = baseUrl.split(/[?#]/, 1)[0];
  }
  const cleanBasePath = basePath.replace(/\/+$/, '');
  if (!cleanBasePath || cleanBasePath === '/') return fullPath;
  if (fullPath === cleanBasePath) return '/';
  if (fullPath.startsWith(cleanBasePath + '/')) {
    return fullPath.slice(cleanBasePath.length);
  }
  return fullPath;
}

/**
 * Interpolate `:param`, optional `:param?`, and `*wildcard` segments in a route path.
 * All parameter values are URI-encoded to prevent path injection.
 * @param {string} pathTemplate
 * @param {Record<string, any>} [params]
 * @param {string} [method]
 * @returns {string}
 */
export function interpolatePath(pathTemplate, params, method = '') {
  const template = String(pathTemplate ?? '');
  const label = method ? `${method.toUpperCase()} ${template}` : template;
  const isAbsoluteTemplate = /^https?:\/\//i.test(template.trim());

  if (ASCII_CONTROL_RE.test(template)) {
    assertSafeRelativePath(template, label);
  }

  if (!template.includes(':') && !template.includes('*')) {
    if (!isAbsoluteTemplate) {
      assertSafeRelativePath(template, label);
    }
    return template;
  }

  const paramBag = params && typeof params === 'object' ? params : null;
  const hasOwn = (key) => Boolean(paramBag && Object.prototype.hasOwnProperty.call(paramBag, key));

  const segments = template.split('/');
  /** @type {string[]} */
  const out = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.startsWith(':')) {
      const optional = seg.endsWith('?');
      const rawName = optional ? seg.slice(1, -1) : seg.slice(1);
      // Strip optional regex constraint like :id(\\d+)
      const parenIdx = rawName.indexOf('(');
      const name = parenIdx !== -1 ? rawName.slice(0, parenIdx) : rawName;
      const present = hasOwn(name) && paramBag[name] !== undefined && paramBag[name] !== null;

      if (!present) {
        if (optional) continue;
        throw new Error(`Missing required route parameter ":${name}" for ${label}`);
      }
      const strVal = String(paramBag[name]);
      if (strVal.length === 0) {
        if (optional) continue;
        throw new Error(`Empty required route parameter ":${name}" for ${label}`);
      }
      if (strVal === '.' || strVal === '..') {
        throw new Error(`Invalid path traversal parameter ":${name}" ("${strVal}") for ${label}`);
      }
      out.push(encodeURIComponent(strVal));
      continue;
    }

    if (seg.startsWith('*')) {
      const name = seg.slice(1) || '*';
      const val = hasOwn(name)
        ? paramBag[name]
        : hasOwn('*')
          ? paramBag['*']
          : undefined;
      if (val === undefined || val === null) {
        continue;
      }
      const stripped = String(val).replace(/^\/+/, '');
      if (stripped.length === 0) {
        continue;
      }
      const rawParts = stripped.split('/');
      const encodedParts = [];
      for (let j = 0; j < rawParts.length; j++) {
        const part = rawParts[j];
        if (part === '.' || part === '..') {
          throw new Error(`Invalid path traversal segment "${part}" for wildcard parameter "*${name}" in ${label}`);
        }
        encodedParts.push(encodeURIComponent(part));
      }
      out.push(encodedParts.join('/'));
      continue;
    }

    out.push(seg);
  }

  const joined = out.join('/');
  const result = joined || (template.startsWith('/') ? '/' : '');
  if (!isAbsoluteTemplate) {
    assertSafeRelativePath(result, label);
  }
  return result;
}

/**
 * Derive a clean camelCase namespace key from a controller name in a RouteManifest.
 * @param {string} controllerName
 * @param {string} fullPath
 * @returns {string}
 */
function controllerNameToNamespace(controllerName, fullPath) {
  const raw = String(controllerName || '').trim();
  const parenMatch = raw.match(/^Controller\(([^)]+)\)$/);
  if (parenMatch) {
    const segs = parenMatch[1]
      .split('/')
      .filter((s) => s && s !== 'api' && !s.startsWith(':') && !/^v\d+$/i.test(s));
    const chosen = segs[segs.length - 1] || 'root';
    return chosen.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
  }
  if (raw) {
    const stripped = raw.replace(/Controller$/i, '') || raw;
    return stripped.charAt(0).toLowerCase() + stripped.slice(1);
  }
  const segs = String(fullPath || '')
    .split('/')
    .filter((s) => s && s !== 'api' && !s.startsWith(':') && !/^v\d+$/i.test(s));
  return segs[0] || 'root';
}

/**
 * Normalize a single endpoint leaf descriptor.
 * @param {any} value
 * @param {string} [prefix]
 * @returns {any | null}
 */
function normalizeRouteLeaf(value, prefix = '') {
  if (typeof value === 'string') {
    const m = value.trim().match(ROUTE_SHORTHAND_RE);
    if (!m) return null;
    return {
      [ROUTE_LEAF_MARKER]: true,
      method: m[1].toUpperCase(),
      path: prefix ? joinRoutePaths(prefix, m[2]) : m[2],
      fromManifest: false,
    };
  }

  if (value && typeof value === 'object' && typeof value.method === 'string' && typeof value.path === 'string') {
    const rawPath = typeof value.fullPath === 'string' && value.fullPath ? value.fullPath : value.path;
    return {
      [ROUTE_LEAF_MARKER]: true,
      method: value.method.toUpperCase(),
      path: prefix ? joinRoutePaths(prefix, rawPath) : rawPath,
      headers: value.headers,
      timeoutMs: value.timeoutMs,
      responseType: value.responseType,
      fromManifest: Boolean(value.fromManifest),
    };
  }

  return null;
}

/**
 * Recursively normalize a `routes` definition map (nested namespaces, controller descriptors, or leaf descriptors).
 * @param {Record<string, any>} routes
 * @param {string} [prefix]
 * @returns {Record<string, any>}
 */
function normalizeRoutesTree(routes, prefix = '') {
  /** @type {Record<string, any>} */
  const out = Object.create(null);
  if (!routes || typeof routes !== 'object') return out;

  for (const [key, val] of Object.entries(routes)) {
    if (BLOCKED_PROXY_KEYS.has(key) || !val) continue;

    const leaf = normalizeRouteLeaf(val, prefix);
    if (leaf) {
      out[key] = leaf;
      continue;
    }

    // Controller-like descriptor: { prefix: '/orders', routes: { list: ... } }
    if (typeof val === 'object' && typeof val.prefix === 'string' && val.routes && typeof val.routes === 'object') {
      const nestedPrefix = prefix ? joinRoutePaths(prefix, val.prefix) : val.prefix;
      out[key] = normalizeRoutesTree(val.routes, nestedPrefix);
      continue;
    }

    if (typeof val === 'object' && !Array.isArray(val)) {
      out[key] = normalizeRoutesTree(val, prefix);
    }
  }
  return out;
}

/**
 * Convert a `@nulweld/server` `RouteManifestEntry[]` (or `{ routes: [...] }`) into a nested route tree.
 * @param {any} manifest
 * @returns {Record<string, any>}
 */
function buildTreeFromManifest(manifest) {
  /** @type {Record<string, any>} */
  const out = Object.create(null);
  const list = Array.isArray(manifest)
    ? manifest
    : manifest && Array.isArray(manifest.routes)
      ? manifest.routes
      : [];

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.method !== 'string') continue;
    const rawPath = entry.fullPath || entry.path;
    if (typeof rawPath !== 'string') continue;

    const ns = controllerNameToNamespace(entry.controller, rawPath);
    const handler = String(entry.handler || 'call');
    if (BLOCKED_PROXY_KEYS.has(ns) || BLOCKED_PROXY_KEYS.has(handler)) {
      continue;
    }
    const leaf = {
      [ROUTE_LEAF_MARKER]: true,
      method: entry.method.toUpperCase(),
      path: rawPath,
      fromManifest: true,
    };

    if (!out[ns]) out[ns] = Object.create(null);
    out[ns][handler] = leaf;

    if (entry.controller && entry.controller !== ns && !BLOCKED_PROXY_KEYS.has(entry.controller)) {
      if (!out[entry.controller]) out[entry.controller] = out[ns];
    }
  }

  return out;
}

const UNSAFE_CONVENTION_SEGMENT_RE = /[/\\?*#\x00-\x1f\x7f]/;
const UNSAFE_CONVENTION_PARAM_KEY_RE = /[/\\:?*()#\x00-\x1f\x7f]/;

/**
 * Validate a convention-mode route resource or action segment against dot-segment traversal,
 * path separators, wildcards, query/hash delimiters, and ASCII control characters.
 * @param {string} seg
 * @param {string} label
 */
function assertSafeConventionSegment(seg, label) {
  if (
    typeof seg !== 'string' ||
    seg.length === 0 ||
    seg === '.' ||
    seg === '..' ||
    UNSAFE_CONVENTION_SEGMENT_RE.test(seg)
  ) {
    throw new Error(`Invalid convention route ${label} "${String(seg)}"`);
  }
}

/**
 * Validate a convention-mode `params` key before splicing it into a `:param` template.
 * @param {string} key
 */
function assertSafeConventionParamKey(key) {
  if (
    typeof key !== 'string' ||
    key.length === 0 ||
    key === '.' ||
    key === '..' ||
    UNSAFE_CONVENTION_PARAM_KEY_RE.test(key)
  ) {
    throw new Error(`Invalid convention route parameter key "${String(key)}"`);
  }
}

/**
 * Resolve a convention-based HTTP method and path when `createTypedClient<AppRoutes>({ baseUrl })`
 * is used without a runtime route map or manifest.
 * @param {string[]} pathSegments
 * @param {any} input
 * @returns {{ method: string, path: string }}
 */
function resolveConventionRoute(pathSegments, input) {
  const action = pathSegments[pathSegments.length - 1] || '';
  const resourceSegs = pathSegments.slice(0, -1);
  for (let i = 0; i < resourceSegs.length; i++) {
    assertSafeConventionSegment(resourceSegs[i], 'segment');
  }
  assertSafeConventionSegment(action, 'action');
  const resourcePath = resourceSegs.length > 0 ? '/' + resourceSegs.map(encodeURIComponent).join('/') : '';
  const params = input?.params && typeof input.params === 'object' ? input.params : null;
  const paramKeys = params ? Object.keys(params).filter((k) => params[k] !== undefined && params[k] !== null) : [];
  for (let i = 0; i < paramKeys.length; i++) {
    assertSafeConventionParamKey(paramKeys[i]);
  }
  const paramSuffix = paramKeys.length > 0 ? '/' + paramKeys.map((k) => `:${k}`).join('/') : '';

  if (input?.method) {
    return { method: String(input.method).toUpperCase(), path: resourcePath + paramSuffix || '/' };
  }

  switch (action) {
    case 'list':
    case 'findAll':
    case 'index':
      return { method: 'GET', path: resourcePath + paramSuffix || '/' };
    case 'get':
    case 'getOne':
    case 'findOne':
    case 'findById':
    case 'byId':
    case 'show':
      return { method: 'GET', path: resourcePath + (paramSuffix || '/:id') };
    case 'create':
    case 'add':
      return { method: 'POST', path: resourcePath + paramSuffix || '/' };
    case 'update':
    case 'replace':
      return { method: 'PUT', path: resourcePath + (paramSuffix || (params ? '' : '/:id')) || '/' };
    case 'patch':
      return { method: 'PATCH', path: resourcePath + (paramSuffix || (params ? '' : '/:id')) || '/' };
    case 'delete':
    case 'remove':
    case 'destroy':
      return { method: 'DELETE', path: resourcePath + (paramSuffix || '/:id') };
    default: {
      const method = input && input.body !== undefined ? 'POST' : 'GET';
      const base = resourceSegs.length > 0
        ? `${resourcePath}/${encodeURIComponent(action)}`
        : `/${encodeURIComponent(action)}`;
      return { method, path: base + paramSuffix };
    }
  }
}

let customTypedClientSeq = 0;
/** @type {WeakMap<symbol | object, string>} */
const CUSTOM_TOKEN_PLUGIN_NAMES = new WeakMap();

/**
 * Derive a unique, stable plugin name for a typed client so multiple clients with distinct
 * custom DI tokens do not collide in `app.use()` deduplication without strongly retaining dynamic tokens.
 * @param {string | undefined} explicitName
 * @param {any} token
 * @returns {string}
 */
function resolveTypedPluginName(explicitName, token) {
  if (typeof explicitName === 'string' && explicitName.trim().length > 0) {
    return explicitName.trim();
  }
  if (token === TYPED_HTTP_TOKEN) {
    return '@nulweld/http:typed';
  }
  if (typeof token === 'symbol') {
    const regKey = Symbol.keyFor(token);
    if (regKey !== undefined) {
      return `@nulweld/http:typed:for:${regKey}`;
    }
    let derived = CUSTOM_TOKEN_PLUGIN_NAMES.get(token);
    if (!derived) {
      const desc = token.description || 'custom';
      derived = `@nulweld/http:typed:${desc}#${++customTypedClientSeq}`;
      CUSTOM_TOKEN_PLUGIN_NAMES.set(token, derived);
    }
    return derived;
  }
  if (token && (typeof token === 'object' || typeof token === 'function')) {
    let derived = CUSTOM_TOKEN_PLUGIN_NAMES.get(token);
    if (!derived) {
      const desc = typeof token === 'function' && token.name ? token.name : 'custom';
      derived = `@nulweld/http:typed:${desc}#${++customTypedClientSeq}`;
      CUSTOM_TOKEN_PLUGIN_NAMES.set(token, derived);
    }
    return derived;
  }
  return `@nulweld/http:typed:${typeof token}:${String(token)}`;
}

/**
 * Create a Proxy-based, end-to-end typed full-stack RPC HTTP client built on top of `createHttpClient`.
 *
 * Supports:
 * - Explicit nested or flat `routes` maps (`{ orders: { getOne: { method: 'GET', path: '/orders/:id' } } }`)
 * - Live `@nulweld/server` route manifests (`manifest: app.getRouteManifest()`)
 * - Zero-config REST convention Proxy fallback when used with `createTypedClient<AppRoutes>({ baseUrl })`
 *
 * @param {{
 *   name?: string,
 *   baseUrl?: string,
 *   headers?: Record<string, string | undefined | null> | Headers | ReadonlyArray<[string, string | undefined | null]>,
 *   timeoutMs?: number,
 *   credentials?: RequestCredentials,
 *   retry?: number | { limit?: number, methods?: string[], statusCodes?: number[], delayMs?: number, maxDelayMs?: number, respectRetryAfter?: boolean },
 *   safeRedirects?: boolean | { maxRedirects?: number },
 *   onRequest?: (config: any) => any | Promise<any>,
 *   onError?: (error: HttpError, config: any) => any | Promise<any>,
 *   fetch?: typeof globalThis.fetch,
 *   client?: ReturnType<typeof createHttpClient>,
 *   routes?: Record<string, any>,
 *   manifest?: any,
 *   token?: symbol,
 * }} [options]
 */
export function createTypedClient(options = {}) {
  const {
    name: explicitName,
    client: existingClient,
    routes,
    manifest,
    token = TYPED_HTTP_TOKEN,
    baseUrl = '',
    headers,
    timeoutMs,
    credentials,
    retry,
    safeRedirects,
    onRequest,
    onError,
    fetch: customFetch,
  } = options;

  const pluginName = resolveTypedPluginName(explicitName, token);

  const httpClient =
    existingClient ||
    createHttpClient({
      baseUrl,
      headers,
      timeoutMs,
      credentials,
      retry,
      safeRedirects,
      onRequest,
      onError,
      fetch: customFetch,
    });
  const effectiveBaseUrl = baseUrl || existingClient?.baseUrl || '';

  const hasExplicitTree = Boolean(routes || manifest);
  /** @type {Record<string, any>} */
  const routeTree = Object.create(null);

  if (manifest) {
    Object.assign(routeTree, buildTreeFromManifest(manifest));
  }
  if (routes) {
    const normalized = normalizeRoutesTree(routes);
    for (const [k, v] of Object.entries(normalized)) {
      routeTree[k] = v;
    }
  }

  /**
   * Execute a single normalized route leaf descriptor.
   * @param {any} leaf
   * @param {any} [input]
   */
  function invokeLeaf(leaf, input = {}) {
    const callInput = input && typeof input === 'object' ? input : {};
    const templatePath = leaf.fromManifest
      ? stripOverlappingBasePrefix(effectiveBaseUrl, leaf.path)
      : leaf.path;
    const isAbsoluteTemplate = /^https?:\/\//i.test(templatePath.trim());
    if (ASCII_CONTROL_RE.test(templatePath)) {
      assertSafeRelativePath(templatePath, `${leaf.method} ${templatePath}`);
    }
    const interpolated = interpolatePath(templatePath, callInput.params, leaf.method);
    if (!isAbsoluteTemplate) {
      assertSafeRelativePath(interpolated, `${leaf.method} ${templatePath}`);
    }
    const mergedHeaders = leaf.headers
      ? (() => {
          /** @type {Map<string, [string, string | undefined | null]>} */
          const map = new Map();
          const push = (src) => {
            const entries = toHeaderEntries(src);
            for (const [k, v] of entries) {
              map.set(k.toLowerCase(), [k, v === undefined || v === null ? undefined : String(v)]);
            }
          };
          push(leaf.headers);
          push(callInput.headers);
          /** @type {Record<string, string | undefined>} */
          const combined = {};
          for (const [, [origKey, val]] of map) {
            combined[origKey] = val;
          }
          return combined;
        })()
      : callInput.headers;

    return httpClient.request(interpolated, {
      method: leaf.method,
      query: callInput.query,
      body: callInput.body,
      headers: mergedHeaders,
      timeoutMs: callInput.timeoutMs ?? leaf.timeoutMs,
      responseType: callInput.responseType ?? leaf.responseType,
      signal: callInput.signal,
      credentials: callInput.credentials,
      retry: callInput.retry,
      safeRedirects: callInput.safeRedirects,
      _fromRouteTemplate: !isAbsoluteTemplate,
    });
  }

  /**
   * Build a callable endpoint function for a route leaf descriptor.
   * @param {any} leaf
   */
  function createEndpointCaller(leaf) {
    const fn = (input) => invokeLeaf(leaf, input);
    fn.method = leaf.method;
    fn.path = leaf.path;
    return fn;
  }

  /** @type {any} */
  let rootProxy;

  /**
   * Recursively wrap a route tree node (or convention path) in a Proxy.
   * @param {Record<string, any> | null} node
   * @param {string[]} pathSegments
   * @param {boolean} isRoot
   */
  function createNamespaceProxy(node, pathSegments, isRoot) {
    // Explicit non-root namespaces are plain non-callable objects; convention mode uses an
    // arrow function (callable, with no non-configurable `prototype` property).
    const target = isRoot
      ? {
          name: pluginName,
          version: VERSION,
          $http: httpClient,
          http: httpClient,
          $routes: routeTree,
          install(app) {
            app.provide(token, rootProxy);
          },
        }
      : hasExplicitTree
        ? {}
        : (input) => {
            const desc = resolveConventionRoute(pathSegments, input);
            return invokeLeaf(
              {
                [ROUTE_LEAF_MARKER]: true,
                method: desc.method,
                path: desc.path,
                fromManifest: false,
              },
              input
            );
          };

    /** @type {Map<string, any>} */
    const cache = new Map();

    /**
     * Resolve a string property on this namespace (cached).
     * @param {string} prop
     */
    function resolveProp(prop) {
      if (cache.has(prop)) {
        return cache.get(prop);
      }

      if (hasExplicitTree) {
        if (!node || !Object.prototype.hasOwnProperty.call(node, prop)) {
          return undefined;
        }
        const entry = node[prop];
        if (entry && entry[ROUTE_LEAF_MARKER]) {
          const caller = createEndpointCaller(entry);
          cache.set(prop, caller);
          return caller;
        }
        if (entry && typeof entry === 'object') {
          const child = createNamespaceProxy(entry, [...pathSegments, prop], false);
          cache.set(prop, child);
          return child;
        }
        return undefined;
      }

      // Zero-config convention mode (pure TS `createTypedClient<AppRoutes>({ baseUrl })`)
      const child = createNamespaceProxy(null, [...pathSegments, prop], false);
      cache.set(prop, child);
      return child;
    }

    return new Proxy(target, {
      get(obj, prop, receiver) {
        if (typeof prop === 'symbol') {
          if (prop === Symbol.toStringTag) return 'ResolveTypedHttpClient';
          return Reflect.get(obj, prop, receiver);
        }
        if (BLOCKED_PROXY_KEYS.has(prop)) {
          return undefined;
        }
        if (isRoot && Object.prototype.hasOwnProperty.call(obj, prop)) {
          return obj[prop];
        }
        return resolveProp(prop);
      },
      has(obj, prop) {
        if (typeof prop === 'symbol' || BLOCKED_PROXY_KEYS.has(String(prop))) return false;
        if (isRoot && Object.prototype.hasOwnProperty.call(obj, prop)) return true;
        if (hasExplicitTree) {
          return Boolean(node && Object.prototype.hasOwnProperty.call(node, prop));
        }
        return true;
      },
      ownKeys(obj) {
        // Always preserve target's own keys (satisfies JS Proxy non-configurable key invariants)
        const keys = new Set(Reflect.ownKeys(obj));
        if (node) {
          for (const k of Object.keys(node)) keys.add(k);
        }
        return [...keys];
      },
      getOwnPropertyDescriptor(obj, prop) {
        if (typeof prop === 'string' && BLOCKED_PROXY_KEYS.has(prop)) {
          return undefined;
        }
        const ownDesc = Reflect.getOwnPropertyDescriptor(obj, prop);
        if (ownDesc) {
          return ownDesc;
        }
        if (typeof prop === 'string' && hasExplicitTree && node && Object.prototype.hasOwnProperty.call(node, prop)) {
          return {
            configurable: true,
            enumerable: true,
            writable: false,
            value: resolveProp(prop),
          };
        }
        return undefined;
      },
    });
  }

  rootProxy = createNamespaceProxy(routeTree, [], true);
  return rootProxy;
}
