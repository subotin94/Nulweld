// @ts-check
/**
 * Built-in Security Middleware & Safe Request Parsers:
 * - Recursive prototype-pollution rejection (`__proto__`, `constructor`, `prototype`)
 * - Strict bounded body parser (`json`, `urlencoded`, `text`, `multipart`, `raw`)
 * - `securityHeaders()` (Helmet-equivalent)
 * - `cors()` (strict origin allowlist + preflight)
 * - `rateLimit()` (sliding/fixed window + pluggable store + `RateLimit-*` headers)
 * Zero external dependencies.
 */

import {
  BadRequestException,
  PayloadTooLargeException,
  TooManyRequestsException,
  UnsupportedMediaTypeException,
} from './exceptions.js';

export const DANGEROUS_KEYS = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']));

const DANGEROUS_KEY_PATH_RE = /(?:^|[.\[])(?:__proto__|constructor|prototype)(?:$|[.\]])/;

/**
 * Check whether a key or nested dot/bracket key path targets a prototype-pollution property.
 * @param {string} key
 * @returns {boolean}
 */
export function isDangerousKeyPath(key) {
  return DANGEROUS_KEYS.has(key) || DANGEROUS_KEY_PATH_RE.test(key);
}

/**
 * Recursively inspect a value and throw `BadRequestException` if any object contains
 * prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
 * @param {any} value
 * @param {string} [source]
 * @param {WeakSet<object>} [seen]
 */
export function assertNoPrototypePollution(value, source = 'payload', seen = new WeakSet()) {
  if (value === null || value === undefined || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoPrototypePollution(value[i], source, seen);
    }
    return;
  }

  for (const key of Object.getOwnPropertyNames(value)) {
    if (DANGEROUS_KEYS.has(key)) {
      throw new BadRequestException(`Forbidden key "${key}" rejected in ${source}`, {
        type: 'https://nulweld.dev/errors/prototype-pollution',
        title: 'Invalid Payload Key',
      });
    }
    assertNoPrototypePollution(value[key], source, seen);
  }
}

/**
 * Parse a JSON string while strictly rejecting `__proto__`, `constructor`, and `prototype`
 * keys at any nesting depth during parsing.
 * @param {string} rawText
 * @param {string} [source]
 * @returns {any}
 */
export function safeJsonParse(rawText, source = 'JSON body') {
  let parsed;
  try {
    parsed = JSON.parse(rawText, (key, value) => {
      if (key && DANGEROUS_KEYS.has(key)) {
        throw new BadRequestException(`Forbidden key "${key}" rejected in ${source}`, {
          type: 'https://nulweld.dev/errors/prototype-pollution',
          title: 'Invalid Payload Key',
        });
      }
      return value;
    });
  } catch (err) {
    if (err instanceof BadRequestException) throw err;
    throw new BadRequestException(`Malformed JSON in ${source}: ${/** @type {Error} */ (err)?.message || 'parse error'}`, {
      type: 'https://nulweld.dev/errors/invalid-json',
      title: 'Malformed JSON',
    });
  }
  assertNoPrototypePollution(parsed, source);
  return parsed;
}

/**
 * Safely parse a `URLSearchParams` into a plain object while rejecting dangerous keys.
 * Supports dot/bracket-free flat keys and aggregates repeated keys into arrays.
 * @param {URLSearchParams} searchParams
 * @param {string} [source]
 * @returns {Record<string, string | string[]>}
 */
export function safeParseSearchParams(searchParams, source = 'query string') {
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, value] of searchParams.entries()) {
    if (isDangerousKeyPath(key)) {
      throw new BadRequestException(`Forbidden key "${key}" rejected in ${source}`, {
        type: 'https://nulweld.dev/errors/prototype-pollution',
        title: 'Invalid Query Key',
      });
    }
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      if (Array.isArray(out[key])) {
        out[key].push(value);
      } else {
        out[key] = [out[key], value];
      }
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Read a Web `Request` body stream into a `Uint8Array` while enforcing `maxBytes`.
 * Immediately cancels the stream and throws `413 PayloadTooLargeException` if exceeded.
 * @param {Request} request
 * @param {number} maxBytes
 * @returns {Promise<Uint8Array>}
 */
export async function readBoundedBody(request, maxBytes) {
  const clHeader = request.headers.get('content-length');
  if (clHeader !== null) {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new PayloadTooLargeException(
        `Request payload size ${declared} bytes exceeds maximum allowed ${maxBytes} bytes.`
      );
    }
  }

  if (!request.body) {
    return new Uint8Array(0);
  }

  const reader = request.body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel('PayloadTooLarge').catch(() => {});
        throw new PayloadTooLargeException(
          `Request payload exceeded maximum allowed ${maxBytes} bytes.`
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

/**
 * Parse an incoming Web `Request` body according to Content-Type, byte limits,
 * and prototype-pollution guards.
 * @param {Request} request
 * @param {{
 *   maxBytes?: number,
 *   maxJsonBytes?: number,
 *   maxTextBytes?: number,
 *   maxUrlencodedBytes?: number,
 *   maxMultipartBytes?: number,
 *   maxMultipartParts?: number,
 *   allowedContentTypes?: string[],
 *   strictContentType?: boolean,
 * }} [options]
 * @returns {Promise<any>}
 */
export async function parseRequestBody(request, options = {}) {
  const method = (request.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return undefined;
  }

  const rawContentType = request.headers.get('content-type') || '';
  const mediaType = rawContentType.split(';', 1)[0].trim().toLowerCase();
  const hasAllowedList = Array.isArray(options.allowedContentTypes) && options.allowedContentTypes.length > 0;

  if (hasAllowedList && mediaType) {
    const allowed = options.allowedContentTypes.some(
      (ct) => ct.toLowerCase() === mediaType || (ct.endsWith('/*') && mediaType.startsWith(ct.slice(0, -1).toLowerCase()))
    );
    if (!allowed) {
      throw new UnsupportedMediaTypeException(`Unsupported Content-Type "${mediaType}".`);
    }
  }

  const defaultMax = options.maxBytes ?? 1024 * 1024; // 1 MB default

  // JSON (`application/json`, `application/problem+json`, `application/vnd.api+json`)
  if (mediaType === 'application/json' || mediaType.endsWith('+json')) {
    const bytes = await readBoundedBody(request, options.maxJsonBytes ?? defaultMax);
    if (bytes.byteLength === 0) return undefined;
    const text = new TextDecoder().decode(bytes);
    return safeJsonParse(text, 'JSON request body');
  }

  // Form URL-encoded
  if (mediaType === 'application/x-www-form-urlencoded') {
    const bytes = await readBoundedBody(request, options.maxUrlencodedBytes ?? defaultMax);
    const text = new TextDecoder().decode(bytes);
    return safeParseSearchParams(new URLSearchParams(text), 'form body');
  }

  // Multipart form-data (bounded bytes + bounded parts count)
  if (mediaType === 'multipart/form-data') {
    const multipartMax = options.maxMultipartBytes ?? (options.maxBytes !== undefined ? options.maxBytes : 5 * 1024 * 1024);
    const maxParts = options.maxMultipartParts ?? 1000;
    const bytes = await readBoundedBody(request, multipartMax);
    let formData;
    try {
      const synthetic = new Response(/** @type {any} */ (bytes), { headers: { 'content-type': rawContentType } });
      formData = await synthetic.formData();
    } catch (err) {
      throw new BadRequestException(
        `Malformed multipart/form-data body: ${/** @type {Error} */ (err)?.message || 'parse error'}`,
        {
          type: 'https://nulweld.dev/errors/invalid-multipart',
          title: 'Malformed Multipart Body',
        }
      );
    }
    /** @type {Record<string, any>} */
    const out = {};
    let partCount = 0;
    for (const [key, val] of formData.entries()) {
      partCount += 1;
      if (partCount > maxParts) {
        throw new PayloadTooLargeException(
          `Multipart body exceeded maximum allowed ${maxParts} parts.`
        );
      }
      if (isDangerousKeyPath(key)) {
        throw new BadRequestException(`Forbidden key "${key}" rejected in multipart body`, {
          type: 'https://nulweld.dev/errors/prototype-pollution',
          title: 'Invalid Payload Key',
        });
      }
      if (Object.prototype.hasOwnProperty.call(out, key)) {
        if (Array.isArray(out[key])) {
          out[key].push(val);
        } else {
          out[key] = [out[key], val];
        }
      } else {
        out[key] = val;
      }
    }
    return out;
  }

  // Plain text
  if (mediaType.startsWith('text/')) {
    const bytes = await readBoundedBody(request, options.maxTextBytes ?? defaultMax);
    return new TextDecoder().decode(bytes);
  }

  // Binary / raw
  if (mediaType === 'application/octet-stream') {
    return readBoundedBody(request, options.maxBytes ?? 5 * 1024 * 1024);
  }

  // No Content-Type header: read bounded bytes; if empty return undefined; enforce strict/allowlist when non-empty
  if (!mediaType) {
    const bytes = await readBoundedBody(request, defaultMax);
    if (bytes.byteLength === 0) return undefined;
    if (options.strictContentType || hasAllowedList) {
      throw new UnsupportedMediaTypeException('Content-Type header is required.');
    }
    return new TextDecoder().decode(bytes);
  }

  if (options.strictContentType) {
    throw new UnsupportedMediaTypeException(`Unsupported Content-Type "${mediaType}".`);
  }
  const bytes = await readBoundedBody(request, defaultMax);
  if (bytes.byteLength === 0) return undefined;
  return bytes;
}

/**
 * Body parser middleware allowing custom per-app or per-path body limits & strict content types.
 * @param {Parameters<typeof parseRequestBody>[1]} [options]
 */
export function bodyParser(options = {}) {
  return async function bodyParserMiddleware(ctx, next) {
    if (!ctx._bodyParsed) {
      ctx.body = await parseRequestBody(ctx.request, options);
      ctx._bodyParsed = true;
    }
    return next();
  };
}

/**
 * Helmet-equivalent security headers middleware.
 * @param {{
 *   contentTypeOptions?: string | false,
 *   frameOptions?: 'DENY' | 'SAMEORIGIN' | false,
 *   referrerPolicy?: string | false,
 *   crossOriginOpenerPolicy?: string | false,
 *   crossOriginResourcePolicy?: string | false,
 *   dnsPrefetchControl?: 'off' | 'on' | false,
 *   contentSecurityPolicy?: string | Record<string, string | string[]> | false,
 *   hsts?: boolean | { maxAge?: number, includeSubDomains?: boolean, preload?: boolean },
 *   permissionsPolicy?: string | false,
 * }} [options]
 */
export function securityHeaders(options = {}) {
  /** @type {Array<[string, string]>} */
  const headersToSet = [];

  if (options.contentTypeOptions !== false) {
    headersToSet.push(['X-Content-Type-Options', options.contentTypeOptions || 'nosniff']);
  }
  if (options.frameOptions !== false) {
    headersToSet.push(['X-Frame-Options', options.frameOptions || 'DENY']);
  }
  if (options.referrerPolicy !== false) {
    headersToSet.push(['Referrer-Policy', options.referrerPolicy || 'strict-origin-when-cross-origin']);
  }
  if (options.crossOriginOpenerPolicy !== false) {
    headersToSet.push(['Cross-Origin-Opener-Policy', options.crossOriginOpenerPolicy || 'same-origin']);
  }
  if (options.crossOriginResourcePolicy !== false) {
    headersToSet.push(['Cross-Origin-Resource-Policy', options.crossOriginResourcePolicy || 'same-origin']);
  }
  if (options.dnsPrefetchControl !== false) {
    headersToSet.push(['X-DNS-Prefetch-Control', options.dnsPrefetchControl || 'off']);
  }

  if (options.contentSecurityPolicy) {
    const csp = typeof options.contentSecurityPolicy === 'string'
      ? options.contentSecurityPolicy
      : Object.entries(options.contentSecurityPolicy)
          .map(([k, v]) => `${k} ${Array.isArray(v) ? v.join(' ') : v}`)
          .join('; ');
    headersToSet.push(['Content-Security-Policy', csp]);
  }

  if (options.hsts) {
    const hstsCfg = options.hsts === true ? {} : options.hsts;
    const maxAge = hstsCfg.maxAge ?? 15552000; // 180 days
    let val = `max-age=${maxAge}`;
    if (hstsCfg.includeSubDomains !== false) val += '; includeSubDomains';
    if (hstsCfg.preload) val += '; preload';
    headersToSet.push(['Strict-Transport-Security', val]);
  }

  if (options.permissionsPolicy) {
    headersToSet.push(['Permissions-Policy', options.permissionsPolicy]);
  }

  return async function securityHeadersMiddleware(ctx, next) {
    const res = await next();
    if (res instanceof Response) {
      const headers = new Headers(res.headers);
      for (const [k, v] of headersToSet) {
        if (!headers.has(k)) headers.set(k, v);
      }
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }
    for (const [k, v] of headersToSet) {
      if (!ctx.responseHeaders.has(k)) ctx.responseHeaders.set(k, v);
    }
    return res;
  };
}

/**
 * Append a token to a `Vary` header without creating duplicates.
 * @param {Headers} headers
 * @param {string} token
 */
function appendVaryHeader(headers, token) {
  const existing = headers.get('vary');
  if (!existing) {
    headers.set('Vary', token);
    return;
  }
  const parts = existing.split(',').map((s) => s.trim().toLowerCase());
  if (!parts.includes(token.toLowerCase())) {
    headers.set('Vary', `${existing}, ${token}`);
  }
}

/**
 * Strict CORS middleware with origin allowlist, credentials guard, and OPTIONS preflight handling.
 * @param {{
 *   origin?: string | string[] | RegExp | boolean | ((origin: string, ctx: any) => boolean | string | Promise<boolean | string>),
 *   methods?: string[],
 *   allowedHeaders?: string[],
 *   exposedHeaders?: string[],
 *   credentials?: boolean,
 *   allowNullOrigin?: boolean,
 *   maxAge?: number,
 * }} [options]
 */
export function cors(options = {}) {
  const credentials = Boolean(options.credentials);
  if (credentials && (options.origin === '*' || options.origin === true)) {
    throw new Error(
      'CORS security violation: cannot combine `origin: "*"` or `origin: true` with `credentials: true`. Provide an explicit origin allowlist.'
    );
  }

  const isDynamicOrigin = options.origin !== false && options.origin !== undefined && options.origin !== '*';
  const methods = (options.methods || ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE']).join(', ');
  const allowedHeaders = Array.isArray(options.allowedHeaders) ? options.allowedHeaders.join(', ') : null;
  const exposedHeaders = Array.isArray(options.exposedHeaders) && options.exposedHeaders.length > 0
    ? options.exposedHeaders.join(', ')
    : null;
  const maxAge = typeof options.maxAge === 'number' ? String(options.maxAge) : null;

  /**
   * @param {string} reqOrigin
   * @param {any} ctx
   * @returns {Promise<string | null>}
   */
  async function resolveAllowedOrigin(reqOrigin, ctx) {
    const cfg = options.origin;
    if (cfg === false) return null;
    if (cfg === undefined || cfg === '*') {
      return credentials ? null : '*';
    }
    if (!reqOrigin) return null;

    // Reject `Origin: null` (sandboxed iframes / file:// / data:) unless explicitly opted in
    if (reqOrigin.toLowerCase() === 'null') {
      const explicitlyAllowsNull =
        Boolean(options.allowNullOrigin) ||
        cfg === 'null' ||
        (Array.isArray(cfg) && cfg.includes('null'));
      if (!explicitlyAllowsNull) return null;
    }

    if (cfg === true) return reqOrigin;
    if (typeof cfg === 'string') return cfg === reqOrigin ? reqOrigin : null;
    if (cfg instanceof RegExp) {
      if (cfg.global || cfg.sticky) cfg.lastIndex = 0;
      return cfg.test(reqOrigin) ? reqOrigin : null;
    }
    if (Array.isArray(cfg)) {
      for (const item of cfg) {
        if (typeof item === 'string' && item === reqOrigin) return reqOrigin;
        if (/** @type {any} */ (item) instanceof RegExp) {
          const re = /** @type {RegExp} */ (/** @type {any} */ (item));
          if (re.global || re.sticky) re.lastIndex = 0;
          if (re.test(reqOrigin)) return reqOrigin;
        }
      }
      return null;
    }
    if (typeof cfg === 'function') {
      const verdict = await cfg(reqOrigin, ctx);
      if (verdict === true) return reqOrigin;
      if (typeof verdict === 'string') {
        if (credentials && verdict === '*') return null;
        return verdict;
      }
      return null;
    }
    return null;
  }

  return async function corsMiddleware(ctx, next) {
    const reqOrigin = ctx.request.headers.get('origin') || '';
    const allowOrigin = await resolveAllowedOrigin(reqOrigin, ctx);

    // Handle CORS preflight
    if (ctx.method === 'OPTIONS' && ctx.request.headers.has('access-control-request-method')) {
      const headers = new Headers();
      if (isDynamicOrigin) appendVaryHeader(headers, 'Origin');
      if (allowOrigin) {
        headers.set('Access-Control-Allow-Origin', allowOrigin);
        if (allowOrigin !== '*') appendVaryHeader(headers, 'Origin');
        headers.set('Access-Control-Allow-Methods', methods);
        const reqHeaders = ctx.request.headers.get('access-control-request-headers');
        if (allowedHeaders) {
          headers.set('Access-Control-Allow-Headers', allowedHeaders);
        } else if (reqHeaders) {
          headers.set('Access-Control-Allow-Headers', reqHeaders);
          appendVaryHeader(headers, 'Access-Control-Request-Headers');
        }
        if (credentials) headers.set('Access-Control-Allow-Credentials', 'true');
        if (maxAge) headers.set('Access-Control-Max-Age', maxAge);
      }
      return new Response(null, { status: 204, headers });
    }

    const res = await next();
    if (!allowOrigin) {
      if (!isDynamicOrigin) return res;
      if (res instanceof Response) {
        const headers = new Headers(res.headers);
        appendVaryHeader(headers, 'Origin');
        return new Response(res.body, {
          status: res.status,
          statusText: res.statusText,
          headers,
        });
      }
      appendVaryHeader(ctx.responseHeaders, 'Origin');
      return res;
    }

    if (res instanceof Response) {
      const headers = new Headers(res.headers);
      headers.set('Access-Control-Allow-Origin', allowOrigin);
      if (allowOrigin !== '*' || isDynamicOrigin) appendVaryHeader(headers, 'Origin');
      if (credentials) headers.set('Access-Control-Allow-Credentials', 'true');
      if (exposedHeaders) headers.set('Access-Control-Expose-Headers', exposedHeaders);
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }

    ctx.responseHeaders.set('Access-Control-Allow-Origin', allowOrigin);
    if (allowOrigin !== '*' || isDynamicOrigin) appendVaryHeader(ctx.responseHeaders, 'Origin');
    if (credentials) ctx.responseHeaders.set('Access-Control-Allow-Credentials', 'true');
    if (exposedHeaders) ctx.responseHeaders.set('Access-Control-Expose-Headers', exposedHeaders);
    return res;
  };
}

/**
 * Built-in in-memory sliding/fixed-window rate limit store with bounded key count & key length.
 * Implements `RateLimitStore` (`increment(key, windowMs) => { count, resetTime }`).
 */
export class MemoryRateLimitStore {
  /**
   * @param {{ cleanupIntervalMs?: number, maxKeys?: number, maxEntries?: number, maxKeyLength?: number }} [options]
   */
  constructor(options = {}) {
    /** @type {Map<string, { count: number, resetTime: number }>} */
    this._hits = new Map();
    const rawMaxKeys = options.maxKeys ?? options.maxEntries ?? 10_000;
    this.maxKeys = Math.max(1, Number.isFinite(rawMaxKeys) ? Math.floor(rawMaxKeys) : 10_000);
    const rawMaxKeyLen = options.maxKeyLength ?? 256;
    this.maxKeyLength = Math.max(1, Number.isFinite(rawMaxKeyLen) ? Math.floor(rawMaxKeyLen) : 256);
    const intervalMs = options.cleanupIntervalMs ?? 60_000;
    this._timer = setInterval(() => this.prune(), intervalMs);
    this._timer.unref();
  }

  /**
   * @param {string} key
   * @returns {string}
   */
  _normalizeKey(key) {
    const str = String(key ?? '');
    return str.length > this.maxKeyLength ? str.slice(0, this.maxKeyLength) : str;
  }

  /**
   * @param {string} key
   * @param {number} windowMs
   * @returns {{ count: number, resetTime: number }}
   */
  increment(key, windowMs) {
    const now = Date.now();
    const normKey = this._normalizeKey(key);
    const existing = this._hits.get(normKey);
    if (!existing || existing.resetTime <= now) {
      if (existing) {
        this._hits.delete(normKey);
      } else if (this._hits.size >= this.maxKeys) {
        this.prune();
        while (this._hits.size >= this.maxKeys) {
          const oldest = this._hits.keys().next().value;
          if (oldest === undefined) break;
          this._hits.delete(oldest);
        }
      }
      const entry = { count: 1, resetTime: now + windowMs };
      this._hits.set(normKey, entry);
      return entry;
    }
    existing.count += 1;
    return existing;
  }

  /** @param {string} key */
  resetKey(key) {
    this._hits.delete(this._normalizeKey(key));
  }

  prune() {
    const now = Date.now();
    for (const [k, v] of this._hits.entries()) {
      if (v.resetTime <= now) this._hits.delete(k);
    }
  }

  close() {
    clearInterval(this._timer);
    this._hits.clear();
  }
}

/**
 * Resolve the client IP for rate limiting. Only inspects `X-Forwarded-For` from the right
 * when `trustProxy` is explicitly enabled (`true` = 1 hop, `number` = N hops, or predicate).
 * @param {any} ctx
 * @param {boolean | number | ((ip: string, hopIndex: number) => boolean) | undefined} trustProxy
 * @returns {string}
 */
function resolveRateLimitIp(ctx, trustProxy) {
  const peerIp = ctx.ip || '127.0.0.1';
  if (!trustProxy) return peerIp;

  const fwd = ctx.request?.headers?.get('x-forwarded-for');
  if (!fwd) return peerIp;

  const chain = fwd
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (chain.length === 0) return peerIp;

  if (typeof trustProxy === 'function') {
    const fullChain = [...chain, peerIp];
    let hop = 0;
    for (let i = fullChain.length - 1; i > 0; i--) {
      if (!trustProxy(fullChain[i], hop)) {
        return fullChain[i];
      }
      hop += 1;
    }
    return fullChain[0];
  }

  const hops = trustProxy === true ? 1 : Math.floor(Number(trustProxy));
  if (!Number.isFinite(hops) || hops <= 0) return peerIp;
  const idx = Math.max(0, chain.length - hops);
  return chain[idx] || peerIp;
}

/**
 * Rate limiter middleware with pluggable `RateLimitStore` and standard `RateLimit-*` / `Retry-After` headers.
 * @param {{
 *   windowMs?: number,
 *   limit?: number,
 *   max?: number,
 *   trustProxy?: boolean | number | ((ip: string, hopIndex: number) => boolean),
 *   maxKeys?: number,
 *   maxKeyLength?: number,
 *   store?: { increment: (key: string, windowMs: number) => ({ count: number, resetTime: number } | Promise<{ count: number, resetTime: number }>) },
 *   keyGenerator?: (ctx: any) => string,
 *   skip?: (ctx: any) => boolean | Promise<boolean>,
 *   message?: string,
 * }} [options]
 */
export function rateLimit(options = {}) {
  const windowMs = options.windowMs ?? 60_000;
  const max = options.limit ?? options.max ?? 100;
  const store = options.store || new MemoryRateLimitStore({
    maxKeys: options.maxKeys,
    maxKeyLength: options.maxKeyLength,
  });
  const keyGenerator = options.keyGenerator || ((ctx) => resolveRateLimitIp(ctx, options.trustProxy));
  const message = options.message || 'Too many requests, please try again later.';

  return async function rateLimitMiddleware(ctx, next) {
    if (typeof options.skip === 'function' && (await options.skip(ctx))) {
      return next();
    }

    const key = keyGenerator(ctx);
    const { count, resetTime } = await store.increment(key, windowMs);
    const remaining = Math.max(0, max - count);
    const resetSeconds = Math.max(1, Math.ceil((resetTime - Date.now()) / 1000));

    const rlHeaders = {
      'RateLimit-Limit': String(max),
      'RateLimit-Remaining': String(remaining),
      'RateLimit-Reset': String(resetSeconds),
    };

    if (count > max) {
      throw new TooManyRequestsException(message, {
        headers: {
          ...rlHeaders,
          'Retry-After': String(resetSeconds),
        },
      });
    }

    const res = await next();
    if (res instanceof Response) {
      const headers = new Headers(res.headers);
      for (const [k, v] of Object.entries(rlHeaders)) {
        headers.set(k, v);
      }
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }
    for (const [k, v] of Object.entries(rlHeaders)) {
      ctx.responseHeaders.set(k, v);
    }
    return res;
  };
}
