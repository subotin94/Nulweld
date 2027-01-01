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

import crypto from 'node:crypto';
import { isProductionEnv } from './compat.js';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  PayloadTooLargeException,
  TooManyRequestsException,
  UnsupportedMediaTypeException,
} from './exceptions.js';

const MIDDLEWARE_CLOSE = Symbol.for('nulweld.middleware.close');

const COMMON_TWO_LABEL_PUBLIC_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'net.uk', 'me.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.nz', 'net.nz', 'org.nz', 'govt.nz',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
  'com.br', 'net.br', 'org.br', 'gov.br',
  'co.in', 'net.in', 'org.in', 'gov.in',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn',
  'co.kr', 'or.kr', 'go.kr', 'co.za', 'com.mx', 'com.sg', 'com.hk', 'com.tw',
]);

/**
 * Determine whether `candidateOrigin` and `expectedOrigin` are schemefully same-site
 * (matching `http:`/`https:` scheme and same registrable site / host).
 * Blocks scheme downgrades (`http:` <-> `https:`), `null` origins, distinct IPs, and cross-site domains.
 * @param {string} candidateOrigin
 * @param {string} expectedOrigin
 * @returns {boolean}
 */
function isSameSiteOrigin(candidateOrigin, expectedOrigin) {
  if (!candidateOrigin || !expectedOrigin) return false;
  if (candidateOrigin.toLowerCase() === 'null' || expectedOrigin.toLowerCase() === 'null') return false;
  let candUrl;
  let expUrl;
  try {
    candUrl = new URL(candidateOrigin);
    expUrl = new URL(expectedOrigin);
  } catch {
    return false;
  }
  const candProto = candUrl.protocol.toLowerCase();
  const expProto = expUrl.protocol.toLowerCase();
  if ((candProto !== 'http:' && candProto !== 'https:') || candProto !== expProto) {
    return false;
  }
  const candHost = candUrl.hostname.toLowerCase().replace(/\.$/, '');
  const expHost = expUrl.hostname.toLowerCase().replace(/\.$/, '');
  if (!candHost || !expHost) return false;
  if (candHost === expHost) return true;

  // Distinct IPv4/IPv6 literals or single-label hosts are never same-site
  const isIp = (h) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) || h.includes(':');
  if (isIp(candHost) || isIp(expHost)) return false;
  if (!candHost.includes('.') || !expHost.includes('.')) return false;

  const candLabels = candHost.split('.');
  const expLabels = expHost.split('.');
  const tld = candLabels[candLabels.length - 1];
  if (tld !== expLabels[expLabels.length - 1]) return false;

  const candSld = `${candLabels[candLabels.length - 2]}.${tld}`;
  const expSld = `${expLabels[expLabels.length - 2]}.${tld}`;
  if (candSld !== expSld) return false;

  if (COMMON_TWO_LABEL_PUBLIC_SUFFIXES.has(candSld)) {
    if (candLabels.length < 3 || expLabels.length < 3) return false;
    return candLabels[candLabels.length - 3] === expLabels[expLabels.length - 3];
  }

  return true;
}

export const DANGEROUS_KEYS = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']));

const DANGEROUS_KEY_PATH_RE = /(?:^|[.\[])(?:__proto__|constructor|prototype)(?:$|[.\[\]])/;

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

  if (
    ArrayBuffer.isView(value) ||
    value instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer)
  ) {
    for (const key of DANGEROUS_KEYS) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        throw new BadRequestException(`Forbidden key "${key}" rejected in ${source}`, {
          type: 'https://nulweld.dev/errors/prototype-pollution',
          title: 'Invalid Payload Key',
        });
      }
    }
    return;
  }

  if (Array.isArray(value)) {
    for (const key of DANGEROUS_KEYS) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        throw new BadRequestException(`Forbidden key "${key}" rejected in ${source}`, {
          type: 'https://nulweld.dev/errors/prototype-pollution',
          title: 'Invalid Payload Key',
        });
      }
    }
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

const STRICT_UINT_RE = /^\d+$/;

/**
 * Strictly validate an HTTP `Content-Length` header value per RFC 9110 §8.6 (`1*DIGIT`).
 * Allows identical repeated comma-separated values (e.g. `"12, 12"`), and throws `400 Bad Request`
 * on negative, decimal, hex, scientific notation, non-numeric, empty, or conflicting values
 * (`fastify/fastify#5715`, `fastify/fastify#5405`).
 * @param {string | string[] | null | undefined} rawHeader
 * @returns {number | null}
 */
export function parseStrictContentLength(rawHeader) {
  if (rawHeader === null || rawHeader === undefined) return null;
  const rawStr = Array.isArray(rawHeader) ? rawHeader.join(',') : String(rawHeader);
  const parts = rawStr.split(',');
  /** @type {number | null} */
  let parsed = null;
  for (let i = 0; i < parts.length; i++) {
    const token = parts[i].trim();
    if (!STRICT_UINT_RE.test(token)) {
      throw new BadRequestException('Invalid Content-Length header', {
        type: 'https://nulweld.dev/errors/invalid-content-length',
        title: 'Invalid Content-Length',
      });
    }
    const num = Number(token);
    if (!Number.isSafeInteger(num)) {
      throw new BadRequestException('Invalid Content-Length header', {
        type: 'https://nulweld.dev/errors/invalid-content-length',
        title: 'Invalid Content-Length',
      });
    }
    if (parsed !== null && parsed !== num) {
      throw new BadRequestException('Conflicting Content-Length header values', {
        type: 'https://nulweld.dev/errors/invalid-content-length',
        title: 'Invalid Content-Length',
      });
    }
    parsed = num;
  }
  return parsed;
}

/**
 * Read a Web `Request` body stream into a `Uint8Array` while enforcing `maxBytes`.
 * Validates `Content-Length` strictly (400 on malformed/negative/conflicting values) and
 * immediately cancels the stream and throws `413 PayloadTooLargeException` if exceeded.
 * @param {Request} request
 * @param {number} maxBytes
 * @returns {Promise<Uint8Array>}
 */
export async function readBoundedBody(request, maxBytes) {
  const clHeader = request.headers.get('content-length');
  if (clHeader !== null) {
    let declared;
    try {
      declared = parseStrictContentLength(clHeader);
    } catch (err) {
      if (request.body && !request.body.locked) {
        await request.body.cancel('InvalidContentLength').catch(() => {});
      }
      throw err;
    }
    if (declared !== null && declared > maxBytes) {
      if (request.body && !request.body.locked) {
        await request.body.cancel('PayloadTooLarge').catch(() => {});
      }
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
 *   contentSecurityPolicy?: string | Record<string, string | string[] | boolean> | false,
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
          .filter(([, v]) => v !== false && v !== null && v !== undefined)
          .map(([k, v]) => {
            if (v === true) return k;
            if (Array.isArray(v)) {
              const joined = v.filter(Boolean).join(' ').trim();
              return joined ? `${k} ${joined}` : k;
            }
            const str = String(v).trim();
            return str ? `${k} ${str}` : k;
          })
          .join('; ');
    if (csp) headersToSet.push(['Content-Security-Policy', csp]);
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
      const staged = ctx?.responseHeaders;
      const hasStaged = typeof staged?.has === 'function' ? (name) => staged.has(name) : () => false;
      /** @type {Map<string, string> | null} */
      let defaultHeaders = ctx?._defaultSecurityHeaders instanceof Map ? ctx._defaultSecurityHeaders : null;
      for (const [k, v] of headersToSet) {
        if (!headers.has(k) && !hasStaged(k)) {
          headers.set(k, v);
          if (ctx && typeof ctx === 'object') {
            if (!defaultHeaders) {
              defaultHeaders = new Map();
              ctx._defaultSecurityHeaders = defaultHeaders;
            }
            defaultHeaders.set(k.toLowerCase(), headers.get(k) ?? v);
          }
        }
      }
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }
    if (ctx?.responseHeaders) {
      for (const [k, v] of headersToSet) {
        if (!ctx.responseHeaders.has(k)) ctx.responseHeaders.set(k, v);
      }
    }
    return res;
  };
}

const SAFE_CORS_ORIGIN_VALUE_RE = /^[\x21-\x7e]+$/;
const SAFE_CORS_HEADER_LIST_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z, \t]+$/;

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
  const hasWildcardOrigin =
    options.origin === '*' ||
    options.origin === true ||
    (Array.isArray(options.origin) && options.origin.includes('*'));
  if (credentials && hasWildcardOrigin) {
    throw new Error(
      'CORS security violation: cannot combine `origin: "*"`, `origin: ["*"]`, or `origin: true` with `credentials: true`. Provide an explicit origin allowlist.'
    );
  }

  const isDynamicOrigin = options.origin !== false && options.origin !== undefined && options.origin !== '*';
  const methods = (options.methods || ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE']).join(', ');
  const hasExplicitAllowedHeaders = Array.isArray(options.allowedHeaders);
  const allowedHeaders = hasExplicitAllowedHeaders ? options.allowedHeaders.join(', ') : null;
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
        if (item === '*') return credentials ? null : '*';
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
      if (verdict === true) return SAFE_CORS_ORIGIN_VALUE_RE.test(reqOrigin) ? reqOrigin : null;
      if (typeof verdict === 'string') {
        const trimmed = verdict.trim();
        if (!trimmed || !SAFE_CORS_ORIGIN_VALUE_RE.test(trimmed)) return null;
        if (credentials && trimmed === '*') return null;
        return trimmed;
      }
      return null;
    }
    return null;
  }

  return async function corsMiddleware(ctx, next) {
    const reqOrigin = ctx.request.headers.get('origin') || '';
    const rawAllowOrigin = await resolveAllowedOrigin(reqOrigin, ctx);
    const allowOrigin =
      rawAllowOrigin && (rawAllowOrigin === '*' || SAFE_CORS_ORIGIN_VALUE_RE.test(rawAllowOrigin))
        ? rawAllowOrigin
        : null;

    // Handle CORS preflight
    if (ctx.method === 'OPTIONS' && ctx.request.headers.has('access-control-request-method')) {
      const headers = new Headers();
      if (isDynamicOrigin) appendVaryHeader(headers, 'Origin');
      if (!hasExplicitAllowedHeaders) {
        appendVaryHeader(headers, 'Access-Control-Request-Headers');
      }
      if (allowOrigin) {
        headers.set('Access-Control-Allow-Origin', allowOrigin);
        if (allowOrigin !== '*') appendVaryHeader(headers, 'Origin');
        headers.set('Access-Control-Allow-Methods', methods);
        const reqHeaders = ctx.request.headers.get('access-control-request-headers');
        if (hasExplicitAllowedHeaders) {
          if (allowedHeaders) {
            headers.set('Access-Control-Allow-Headers', allowedHeaders);
          }
        } else if (reqHeaders && SAFE_CORS_HEADER_LIST_RE.test(reqHeaders)) {
          headers.set('Access-Control-Allow-Headers', reqHeaders);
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
 * Built-in in-memory sliding/fixed-window rate limit store with bounded key count & key length,
 * throttled expiration pruning (prevents O(N) CPU DoS), and LRU/eviction protection so
 * actively rate-limited keys cannot be evicted by flooding spoofed keys.
 * Implements `RateLimitStore` (`increment(key, windowMs, limit?) => { count, resetTime }`).
 */
export class MemoryRateLimitStore {
  /**
   * @param {{ cleanupIntervalMs?: number, maxKeys?: number, maxEntries?: number, maxKeyLength?: number, limit?: number }} [options]
   */
  constructor(options = {}) {
    /** @type {Map<string, { count: number, resetTime: number }>} */
    this._hits = new Map();
    /** @type {Set<string>} */
    this._evictableKeys = new Set();
    const rawMaxKeys = options.maxKeys ?? options.maxEntries ?? 10_000;
    this.maxKeys = Math.max(1, Number.isFinite(rawMaxKeys) ? Math.floor(rawMaxKeys) : 10_000);
    const rawMaxKeyLen = options.maxKeyLength ?? 256;
    this.maxKeyLength = Math.max(1, Number.isFinite(rawMaxKeyLen) ? Math.floor(rawMaxKeyLen) : 256);
    this._defaultLimit = typeof options.limit === 'number' && Number.isFinite(options.limit) ? options.limit : undefined;
    this._lastPruneAt = 0;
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
   * @param {number} [limit]
   * @returns {{ count: number, resetTime: number, saturated?: boolean }}
   */
  increment(key, windowMs, limit = this._defaultLimit) {
    if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0) {
      throw new RangeError(`Invalid rateLimit windowMs: ${String(windowMs)}. Must be a positive finite number.`);
    }
    const now = Date.now();
    const normKey = this._normalizeKey(key);
    const existing = this._hits.get(normKey);
    if (!existing || existing.resetTime <= now) {
      if (existing) {
        this._hits.delete(normKey);
        this._evictableKeys.delete(normKey);
      } else if (this._hits.size >= this.maxKeys) {
        const pruneCooldown = Math.min(1000, Math.max(50, Math.floor(windowMs / 4)));
        if (now - this._lastPruneAt >= pruneCooldown) {
          this.prune();
        }
        if (this._hits.size >= this.maxKeys) {
          // Prefer evicting an active non-exceeded key (LRU) rather than an actively blocked key
          let victim = this._evictableKeys.values().next().value;
          while (victim !== undefined && !this._hits.has(victim)) {
            this._evictableKeys.delete(victim);
            victim = this._evictableKeys.values().next().value;
          }
          if (victim !== undefined) {
            this._evictableKeys.delete(victim);
            this._hits.delete(victim);
          } else {
            // All tracked slots are actively exceeded/blocked: fail closed with saturated 429
            // instead of evicting blocked attackers and allowing a rate-limit bypass.
            const saturatedCount = typeof limit === 'number' && Number.isFinite(limit) ? limit + 1 : Number.MAX_SAFE_INTEGER;
            return { count: saturatedCount, resetTime: now + windowMs, saturated: true };
          }
        }
      }
      const entry = { count: 1, resetTime: now + windowMs };
      this._hits.set(normKey, entry);
      if (limit === undefined || entry.count <= limit) {
        this._evictableKeys.add(normKey);
      }
      return entry;
    }

    existing.count += 1;
    // Refresh LRU position in O(1)
    this._hits.delete(normKey);
    this._hits.set(normKey, existing);
    if (limit !== undefined && existing.count > limit) {
      this._evictableKeys.delete(normKey);
    } else if (this._evictableKeys.has(normKey)) {
      this._evictableKeys.delete(normKey);
      this._evictableKeys.add(normKey);
    }
    return existing;
  }

  /** @param {string} key */
  resetKey(key) {
    const norm = this._normalizeKey(key);
    this._hits.delete(norm);
    this._evictableKeys.delete(norm);
  }

  prune() {
    const now = Date.now();
    this._lastPruneAt = now;
    for (const [k, v] of this._hits.entries()) {
      if (v.resetTime <= now) {
        this._hits.delete(k);
        this._evictableKeys.delete(k);
      }
    }
  }

  close() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this._hits.clear();
    this._evictableKeys.clear();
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
  return resolveClientIp(ctx.ip, ctx.request?.headers?.get('x-forwarded-for'), trustProxy);
}

/**
 * Normalize a `trustProxy` (`boolean | number`) option to a non-negative integer hop count
 * matching `resolveClientIp` semantics (`true` -> 1, numeric > 0 -> `Math.floor(n)`,
 * `false` / `<= 0` / non-finite -> 0).
 * @param {boolean | number | undefined} trustProxy
 * @returns {number}
 */
export function resolveTrustedProxyHops(trustProxy) {
  if (!trustProxy) return 0;
  if (trustProxy === true) return 1;
  const hops = Math.floor(Number(trustProxy));
  return Number.isFinite(hops) && hops > 0 ? hops : 0;
}

/**
 * Client address behind trusted reverse proxies, like Express `trust proxy`:
 * `true`/`1` trusts the nearest proxy (the address it appended to `X-Forwarded-For`), a number
 * trusts that many hops, a function decides per hop. Falsy ignores `X-Forwarded-For` entirely.
 * @param {string | null | undefined} socketIp
 * @param {string | null | undefined} forwardedFor
 * @param {boolean | number | ((ip: string, hopIndex: number) => boolean) | undefined} trustProxy
 * @returns {string}
 */
export function resolveClientIp(socketIp, forwardedFor, trustProxy) {
  const peerIp = socketIp || '127.0.0.1';
  if (!trustProxy) return peerIp;

  const fwd = forwardedFor;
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
  if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0) {
    throw new RangeError(`Invalid rateLimit windowMs: ${String(windowMs)}. Must be a positive finite number.`);
  }
  const max = options.limit ?? options.max ?? 100;
  if (typeof max !== 'number' || !Number.isFinite(max) || max < 0) {
    throw new RangeError(`Invalid rateLimit max/limit: ${String(max)}. Must be a non-negative finite number.`);
  }
  const ownsStore = !options.store;
  const store = options.store || new MemoryRateLimitStore({
    maxKeys: options.maxKeys,
    maxKeyLength: options.maxKeyLength,
    limit: max,
  });
  const keyGenerator = options.keyGenerator || ((ctx) => resolveRateLimitIp(ctx, options.trustProxy));
  const message = options.message || 'Too many requests, please try again later.';

  /** @type {any} */
  const rateLimitMiddleware = async function rateLimitMiddleware(ctx, next) {
    if (typeof options.skip === 'function' && (await options.skip(ctx))) {
      return next();
    }

    const key = keyGenerator(ctx);
    const { count, resetTime } = await /** @type {any} */ (store).increment(key, windowMs, max);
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

  rateLimitMiddleware.store = store;
  rateLimitMiddleware.close = () => {
    if (typeof /** @type {any} */ (store).close === 'function') {
      /** @type {any} */ (store).close();
    }
  };
  if (ownsStore) {
    rateLimitMiddleware[MIDDLEWARE_CLOSE] = () => {
      rateLimitMiddleware.close();
    };
  }
  return rateLimitMiddleware;
}

/**
 * Constant-time UTF-8 string comparison using `crypto.timingSafeEqual`.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function timingSafeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Zero-dependency CSRF protection middleware combining:
 * 1. Fetch Metadata (`Sec-Fetch-Site`) + `Origin` / `Referer` validation on unsafe HTTP methods.
 * 2. Optional HMAC-SHA256 signed double-submit cookie/header token verification (`crypto.timingSafeEqual`)
 *    when `secret` is supplied.
 *
 * @param {{
 *   secret?: string | Buffer,
 *   cookieName?: string,
 *   headerName?: string,
 *   bodyField?: string,
 *   safeMethods?: string[],
 *   allowedOrigins?: string | string[] | RegExp | ((origin: string, ctx: any) => boolean | Promise<boolean>),
 *   allowSameSite?: boolean,
 *   requireOrigin?: boolean,
 *   trustProxy?: boolean | number,
 *   cookieOptions?: Record<string, any>,
 *   bodyOptions?: Parameters<typeof parseRequestBody>[1],
 *   skip?: (ctx: any) => boolean | Promise<boolean>,
 * }} [options]
 */
export function csrf(options = {}) {
  const safeMethods = new Set(
    (options.safeMethods || ['GET', 'HEAD', 'OPTIONS']).map((m) => String(m).toUpperCase())
  );
  const cookieName = options.cookieName || 'csrf-token';
  const headerName = String(options.headerName || 'x-csrf-token').toLowerCase();
  const bodyField = options.bodyField || '_csrf';
  const allowSameSite = Boolean(options.allowSameSite);
  const secret = options.secret;
  const requireOrigin = options.requireOrigin ?? (secret === undefined);
  const trustProxyHops = resolveTrustedProxyHops(options.trustProxy);
  const csrfBodyOptions = options.bodyOptions && typeof options.bodyOptions === 'object'
    ? options.bodyOptions
    : null;

  if (secret !== undefined) {
    const isEmptySecret =
      secret === null ||
      secret === '' ||
      (ArrayBuffer.isView(secret) && secret.byteLength === 0);
    if (isEmptySecret) {
      throw new TypeError('csrf({ secret }) requires a non-empty string or Buffer secret.');
    }
  }

  /** @returns {string} */
  const generateToken = () => {
    const nonce = crypto.randomBytes(24).toString('hex');
    const mac = crypto
      .createHmac('sha256', /** @type {string | Buffer} */ (secret))
      .update(`csrf:${cookieName}\0${nonce}`)
      .digest('base64url');
    return `${nonce}.${mac}`;
  };

  /**
   * @param {string} token
   * @returns {boolean}
   */
  const verifyToken = (token) => {
    if (typeof token !== 'string') return false;
    const dot = token.lastIndexOf('.');
    if (dot <= 0) return false;
    const nonce = token.slice(0, dot);
    const providedMac = token.slice(dot + 1);
    if (!nonce || !providedMac) return false;
    const expectedMac = crypto
      .createHmac('sha256', /** @type {string | Buffer} */ (secret))
      .update(`csrf:${cookieName}\0${nonce}`)
      .digest('base64url');
    return timingSafeEqualStrings(providedMac, expectedMac);
  };

  /**
   * @param {string} origin
   * @param {any} ctx
   * @returns {Promise<boolean>}
   */
  const isOriginExplicitlyAllowed = async (origin, ctx) => {
    const cfg = options.allowedOrigins;
    if (!cfg || !origin || origin.toLowerCase() === 'null') return false;
    if (typeof cfg === 'string') return cfg === origin;
    if (cfg instanceof RegExp) {
      if (cfg.global || cfg.sticky) cfg.lastIndex = 0;
      return cfg.test(origin);
    }
    if (Array.isArray(cfg)) {
      for (const item of cfg) {
        if (typeof item === 'string' && item === origin) return true;
        if (item instanceof RegExp) {
          if (item.global || item.sticky) item.lastIndex = 0;
          if (item.test(origin)) return true;
        }
      }
      return false;
    }
    if (typeof cfg === 'function') {
      return Boolean(await cfg(origin, ctx));
    }
    return false;
  };

  /** @param {any} ctx @returns {string} */
  const resolveExpectedOrigin = (ctx) => {
    let proto = ctx.url?.protocol || 'http:';
    let host = ctx.request.headers.get('host') || ctx.url?.host || '';
    if (trustProxyHops > 0) {
      const fwdProtoRaw = ctx.request.headers.get('x-forwarded-proto');
      if (fwdProtoRaw) {
        const tokens = fwdProtoRaw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        if (tokens.length > 0) {
          const trusted = tokens[Math.max(0, tokens.length - trustProxyHops)];
          if (trusted === 'https' || trusted === 'http') proto = `${trusted}:`;
        }
      }
      const fwdHostRaw = ctx.request.headers.get('x-forwarded-host');
      if (fwdHostRaw) {
        const tokens = fwdHostRaw.split(',').map((s) => s.trim()).filter(Boolean);
        if (tokens.length > 0) host = tokens[Math.max(0, tokens.length - trustProxyHops)];
      }
    }
    try {
      return new URL(`${proto}//${host}`).origin;
    } catch {
      return ctx.url?.origin || '';
    }
  };

  /** @type {any} */
  const csrfMiddleware = async function csrfMiddleware(ctx, next) {
    if (typeof options.skip === 'function' && (await options.skip(ctx))) {
      return next();
    }

    const method = (ctx.method || 'GET').toUpperCase();
    if (safeMethods.has(method)) {
      if (secret !== undefined) {
        const existing = ctx.cookies?.[cookieName];
        if (existing && verifyToken(existing)) {
          ctx.state.set('csrfToken', existing);
        } else {
          const fresh = generateToken();
          ctx.state.set('csrfToken', fresh);
          ctx.setCookie(cookieName, fresh, {
            httpOnly: false,
            sameSite: 'Lax',
            secure: isProductionEnv(),
            path: '/',
            ...(options.cookieOptions || {}),
          });
        }
      }
      return next();
    }

    // 1. Validate Origin / Referer & Fetch Metadata (`Sec-Fetch-Site`)
    const secFetchSite = (ctx.request.headers.get('sec-fetch-site') || '').trim().toLowerCase();
    const rawOrigin = (ctx.request.headers.get('origin') || '').trim();
    const rawReferer = (ctx.request.headers.get('referer') || '').trim();
    const expectedOrigin = resolveExpectedOrigin(ctx);

    let candidateOrigin = '';
    if (rawOrigin) {
      if (rawOrigin.toLowerCase() === 'null') {
        throw new ForbiddenException('CSRF validation failed: null origin rejected');
      }
      candidateOrigin = rawOrigin;
    } else if (rawReferer) {
      try {
        const parsedRef = new URL(rawReferer);
        if (!parsedRef.origin || parsedRef.origin.toLowerCase() === 'null') {
          throw new ForbiddenException('CSRF validation failed: null Referer origin rejected');
        }
        candidateOrigin = parsedRef.origin;
      } catch (err) {
        if (err instanceof ForbiddenException) throw err;
        throw new ForbiddenException('CSRF validation failed: malformed Referer header');
      }
    }

    if (secFetchSite) {
      if (secFetchSite === 'cross-site') {
        if (!candidateOrigin || !(await isOriginExplicitlyAllowed(candidateOrigin, ctx))) {
          throw new ForbiddenException('CSRF validation failed: cross-site request blocked');
        }
      } else if (secFetchSite === 'same-site') {
        if (!allowSameSite && (!candidateOrigin || !(await isOriginExplicitlyAllowed(candidateOrigin, ctx)))) {
          throw new ForbiddenException('CSRF validation failed: same-site request blocked');
        }
      } else if (secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
        throw new ForbiddenException('CSRF validation failed: unsupported Sec-Fetch-Site header');
      }
    }

    if (candidateOrigin) {
      const sameOrigin = Boolean(expectedOrigin && candidateOrigin.toLowerCase() === expectedOrigin.toLowerCase());
      const sameSiteAllowed = Boolean(
        allowSameSite &&
        secFetchSite === 'same-site' &&
        expectedOrigin &&
        isSameSiteOrigin(candidateOrigin, expectedOrigin)
      );
      if (!sameOrigin && !sameSiteAllowed && !(await isOriginExplicitlyAllowed(candidateOrigin, ctx))) {
        throw new ForbiddenException('CSRF validation failed: origin mismatch');
      }
    } else if (requireOrigin && !secFetchSite) {
      throw new ForbiddenException('CSRF validation failed: missing Origin or Sec-Fetch-Site header');
    }

    // 2. HMAC double-submit token validation when `secret` is configured
    if (secret !== undefined) {
      const cookieToken = ctx.cookies?.[cookieName];
      if (!cookieToken || !verifyToken(cookieToken)) {
        throw new ForbiddenException('CSRF validation failed: invalid or missing CSRF token');
      }
      const headerToken = ctx.request.headers.get(headerName);
      if (!headerToken && !ctx._bodyParsed) {
        const contentType = (ctx.request.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
        if (
          contentType === 'application/x-www-form-urlencoded' ||
          contentType === 'application/json' ||
          contentType.endsWith('+json') ||
          contentType === 'multipart/form-data'
        ) {
          try {
            const effectiveBodyOptions =
              ctx._bodyOptions || csrfBodyOptions
                ? { ...(ctx._bodyOptions || {}), ...(csrfBodyOptions || {}) }
                : undefined;
            ctx.body = await parseRequestBody(ctx.request, effectiveBodyOptions);
            ctx._bodyParsed = true;
          } catch (err) {
            if (err instanceof HttpException) {
              throw err;
            }
            throw new ForbiddenException('CSRF validation failed: unable to parse request body for CSRF token');
          }
        }
      }
      const bodyToken =
        !headerToken &&
        ctx.body &&
        typeof ctx.body === 'object' &&
        Object.prototype.hasOwnProperty.call(ctx.body, bodyField) &&
        typeof ctx.body[bodyField] === 'string'
          ? ctx.body[bodyField]
          : null;
      const submittedToken = headerToken || bodyToken;

      if (
        !submittedToken ||
        !timingSafeEqualStrings(cookieToken, submittedToken)
      ) {
        throw new ForbiddenException('CSRF validation failed: invalid or missing CSRF token');
      }
    }

    return next();
  };

  if (secret !== undefined) {
    csrfMiddleware.generateToken = generateToken;
    csrfMiddleware.verifyToken = verifyToken;
  }
  return csrfMiddleware;
}
