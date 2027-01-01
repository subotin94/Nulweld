// @ts-check
/**
 * Request Execution Pipeline:
 * AsyncLocalStorage RequestContext -> Middleware -> Route Match (404/405) ->
 * Guards -> Async Onion Interceptors -> Pipes & Schema Validation ->
 * Controller Handler -> Exception Filters (RFC 9457) -> diagnostics_channel & Logger.
 * Zero external dependencies.
 */

import crypto from 'node:crypto';
import diagnostics_channel from 'node:diagnostics_channel';
import {
  BadRequestException,
  DefaultExceptionFilter,
  ForbiddenException,
  MethodNotAllowedException,
  NotFoundException,
  PayloadTooLargeException,
  UnauthorizedException,
  UnsupportedMediaTypeException,
  exceptionToResponse,
  normalizeErrorFormat,
  normalizeToHttpException,
} from './exceptions.js';
import { ROUTE_META_KEYS } from './metadata.js';
import { matchPathPattern } from './router.js';
import {
  isDangerousKeyPath,
  parseRequestBody,
  parseStrictContentLength,
  readBoundedBody,
  resolveClientIp,
  safeJsonParse,
  safeParseSearchParams,
} from './security.js';
import { RequestContext, requestContextStorage } from './di.js';
import {
  FAST_RESPONSE_BODY,
  NODE_PIPELINE_HANDSHAKE,
  buildNodeRawHeaders,
  createSafeNodeRequestBodyStream,
  hasDuplicateNodeRawHeaders,
  parseNodeHttpRequestMeta,
  scheduleSocketCloseAfterFlush,
  writeNodeProtocolError,
  writeWebResponseToNode,
} from './http-adapter.js';

const EMPTY_BUFFER = Buffer.alloc(0);

/**
 * Decode UTF-8 bytes to string, stripping a leading UTF-8 BOM identically to WHATWG `TextDecoder`.
 * @param {Buffer} buf
 * @returns {string}
 */
function decodeUtf8Buffer(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.toString('utf8', 3);
  }
  return buf.toString('utf8');
}

/**
 * Fast-path query string parser with identical prototype-pollution rejection and multi-key
 * array aggregation to `safeParseSearchParams(url.searchParams, 'query string')`.
 * Falls back to `URLSearchParams` whenever `%` or `+` decoding is needed.
 * @param {string} rawSearch
 * @returns {Record<string, string | string[]>}
 */
function parseRawQueryFast(rawSearch) {
  /** @type {Record<string, any>} */
  const out = {};
  if (!rawSearch) return out;
  if (rawSearch.indexOf('%') !== -1 || rawSearch.indexOf('+') !== -1) {
    const input = rawSearch.charCodeAt(0) === 63 /* '?' */ ? `?${rawSearch}` : rawSearch;
    return safeParseSearchParams(new URLSearchParams(input), 'query string');
  }
  let pos = 0;
  const len = rawSearch.length;
  while (pos < len) {
    let amp = rawSearch.indexOf('&', pos);
    if (amp === -1) amp = len;
    if (amp > pos) {
      const eq = rawSearch.indexOf('=', pos);
      let key;
      let value;
      if (eq === -1 || eq >= amp) {
        key = rawSearch.slice(pos, amp);
        value = '';
      } else {
        key = rawSearch.slice(pos, eq);
        value = rawSearch.slice(eq + 1, amp);
      }
      if (isDangerousKeyPath(key)) {
        throw new BadRequestException(`Forbidden key "${key}" rejected in query string`, {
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
    pos = amp + 1;
  }
  return out;
}

/**
 * Read a Node `IncomingMessage` body directly into a `Buffer` with strict byte-limit enforcement
 * and zero `ReadableStream` / `ReadableStreamDefaultReader` allocations.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} maxBytes
 * @param {string | string[] | null | undefined} [contentLengthHeader]
 * @returns {Promise<Buffer>}
 */
function readNodeBoundedBody(req, maxBytes, contentLengthHeader = undefined) {
  const clHeader = contentLengthHeader !== undefined ? contentLengthHeader : req.headers['content-length'];
  if (clHeader !== undefined && clHeader !== null) {
    let declared;
    try {
      declared = parseStrictContentLength(clHeader);
    } catch (err) {
      try {
        if (!req.destroyed && !req.readableEnded) req.pause();
      } catch {
        // ignore
      }
      return Promise.reject(err);
    }
    if (declared !== null && declared > maxBytes) {
      try {
        if (!req.destroyed && !req.readableEnded) req.pause();
      } catch {
        // ignore
      }
      return Promise.reject(
        new PayloadTooLargeException(
          `Request payload size ${declared} bytes exceeds maximum allowed ${maxBytes} bytes.`
        )
      );
    }
  }

  if (req.readableEnded) {
    return Promise.resolve(EMPTY_BUFFER);
  }
  if (req.destroyed || req.aborted) {
    if (req.errored) return Promise.reject(req.errored);
    if (req.complete) return Promise.resolve(EMPTY_BUFFER);
    return Promise.reject(new Error('Request stream closed before completion'));
  }

  return new Promise((resolve, reject) => {
    /** @type {Buffer | null} */
    let firstChunk = null;
    /** @type {Buffer[] | null} */
    let chunks = null;
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
    };

    /** @param {Buffer | Uint8Array | string} chunk */
    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(/** @type {any} */ (chunk));
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        cleanup();
        try {
          if (!req.destroyed && !req.readableEnded) req.pause();
        } catch {
          // ignore
        }
        reject(
          new PayloadTooLargeException(
            `Request payload exceeded maximum allowed ${maxBytes} bytes.`
          )
        );
        return;
      }
      if (firstChunk === null) {
        firstChunk = buf;
      } else {
        if (chunks === null) chunks = [firstChunk];
        chunks.push(buf);
      }
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (chunks !== null) resolve(Buffer.concat(chunks, total));
      else resolve(firstChunk || EMPTY_BUFFER);
    };

    /** @param {unknown} err */
    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Request stream aborted'));
    };

    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (req.complete || req.readableEnded) {
        if (chunks !== null) resolve(Buffer.concat(chunks, total));
        else resolve(firstChunk || EMPTY_BUFFER);
      } else {
        reject(new Error('Request stream closed before completion'));
      }
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

/**
 * Parse a Node `IncomingMessage` body directly on the HTTP/1.1 fast path with 100% parity
 * to `parseRequestBody(request, options)` in `security.js` (byte limits, allowlist, strict
 * content-type, and recursive prototype-pollution rejection).
 * @param {ExecutionContext} ctx
 * @param {Record<string, any>} [options]
 * @returns {Promise<any>}
 */
async function parseNodeRequestBody(ctx, options = {}) {
  const method = ctx.method;
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return undefined;
  }

  const req = /** @type {import('node:http').IncomingMessage} */ (ctx._nodeReq);
  const rawContentType = ctx.getHeader('content-type') || '';
  let mediaType;
  if (rawContentType === 'application/json') {
    mediaType = 'application/json';
  } else if (rawContentType === '') {
    mediaType = '';
  } else {
    const semi = rawContentType.indexOf(';');
    mediaType = (semi === -1 ? rawContentType : rawContentType.slice(0, semi)).trim().toLowerCase();
  }

  const hasAllowedList = Array.isArray(options.allowedContentTypes) && options.allowedContentTypes.length > 0;
  if (hasAllowedList && mediaType) {
    const allowed = options.allowedContentTypes.some(
      (ct) => ct.toLowerCase() === mediaType || (ct.endsWith('/*') && mediaType.startsWith(ct.slice(0, -1).toLowerCase()))
    );
    if (!allowed) {
      throw new UnsupportedMediaTypeException(`Unsupported Content-Type "${mediaType}".`);
    }
  }

  const defaultMax = options.maxBytes ?? 1024 * 1024;

  /** @param {number} maxBytes */
  const readBytes = (maxBytes) => {
    if (ctx._capturedBodyBytes !== null) {
      if (ctx._capturedBodyBytes.byteLength > maxBytes) {
        throw new PayloadTooLargeException(
          `Request payload size ${ctx._capturedBodyBytes.byteLength} bytes exceeds maximum allowed ${maxBytes} bytes.`
        );
      }
      return ctx._capturedBodyBytes;
    }
    ctx._bodyConsumedFromNode = true;
    return readNodeBoundedBody(req, maxBytes, ctx.getHeader('content-length') ?? undefined);
  };

  // JSON (`application/json`, `application/problem+json`, `application/vnd.api+json`)
  if (mediaType === 'application/json' || mediaType.endsWith('+json')) {
    const buf = await readBytes(options.maxJsonBytes ?? defaultMax);
    if (buf.byteLength === 0) return undefined;
    return safeJsonParse(decodeUtf8Buffer(buf), 'JSON request body');
  }

  // Form URL-encoded
  if (mediaType === 'application/x-www-form-urlencoded') {
    const buf = await readBytes(options.maxUrlencodedBytes ?? defaultMax);
    return safeParseSearchParams(new URLSearchParams(decodeUtf8Buffer(buf)), 'form body');
  }

  // Multipart form-data — reuse full Web FormData parser in security.js
  if (mediaType === 'multipart/form-data') {
    return parseRequestBody(ctx.request, options);
  }

  // Plain text
  if (mediaType.startsWith('text/')) {
    const buf = await readBytes(options.maxTextBytes ?? defaultMax);
    return decodeUtf8Buffer(buf);
  }

  // Binary / raw
  if (mediaType === 'application/octet-stream') {
    return readBytes(options.maxBytes ?? 5 * 1024 * 1024);
  }

  // No Content-Type header
  if (!mediaType) {
    const buf = await readBytes(defaultMax);
    if (buf.byteLength === 0) return undefined;
    if (options.strictContentType || hasAllowedList) {
      throw new UnsupportedMediaTypeException('Content-Type header is required.');
    }
    return decodeUtf8Buffer(buf);
  }

  if (options.strictContentType) {
    throw new UnsupportedMediaTypeException(`Unsupported Content-Type "${mediaType}".`);
  }
  const buf = await readBytes(defaultMax);
  if (buf.byteLength === 0) return undefined;
  return buf;
}

/**
 * Lightweight ALS context store allocating `store`, `requestScopedInstances`,
 * `requestScopedPending`, and `signal` lazily on first access so high-throughput
 * requests incur zero Map/AbortController allocations when unused.
 */
class LazyAlsContext {
  /**
   * @param {string} requestId
   * @param {string | undefined} traceId
   * @param {number} startTime
   * @param {string} method
   * @param {string} pathname
   * @param {ExecutionContext | null} ctx
   * @param {AbortSignal | undefined} [signal]
   */
  constructor(requestId, traceId, startTime, method, pathname, ctx, signal = undefined) {
    this.requestId = requestId;
    this.traceId = traceId;
    this.user = undefined;
    this.tenantId = undefined;
    this.startTime = startTime;
    this.method = method;
    this.pathname = pathname;
    this._ctx = ctx;
    this._signal = signal;
    /** @type {Map<any, any> | null} */
    this._store = null;
    /** @type {Map<any, any> | null} */
    this._requestScopedInstances = null;
    /** @type {Map<any, any> | null} */
    this._requestScopedPending = null;
  }

  get signal() {
    if (this._signal !== undefined) return this._signal;
    return this._ctx !== null ? this._ctx.signal : undefined;
  }

  set signal(val) {
    this._signal = val;
  }

  get store() {
    if (this._store === null) this._store = new Map();
    return this._store;
  }

  set store(val) {
    this._store = val;
  }

  get requestScopedInstances() {
    if (this._requestScopedInstances === null) this._requestScopedInstances = new Map();
    return this._requestScopedInstances;
  }

  set requestScopedInstances(val) {
    this._requestScopedInstances = val;
  }

  get requestScopedPending() {
    if (this._requestScopedPending === null) this._requestScopedPending = new Map();
    return this._requestScopedPending;
  }

  set requestScopedPending(val) {
    this._requestScopedPending = val;
  }
}

export const httpRequestChannel = diagnostics_channel.channel('nulweld:http:request');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CLASS_SCHEMA_SYMBOL = Symbol.for('nulweld.schema.class');
const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const COOKIE_ATTR_UNSAFE_RE = /[\r\n;\x00-\x1f\x7f]/;
const COOKIE_DOMAIN_UNSAFE_RE = /[\r\n;\s\x00-\x1f\x7f]/;
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;
const SAFE_TRACE_ID_RE = /^[A-Za-z0-9._:@/-]{1,256}$/;
const MIDDLEWARE_CLOSE = Symbol.for('nulweld.middleware.close');

/**
 * Resolve `.` and `..` path segments in a POSIX pathname without filesystem access.
 * @param {string} p
 * @returns {string}
 */
function normalizePosixPathname(p) {
  const parts = String(p || '/').split('/');
  /** @type {string[]} */
  const stack = [];
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return '/' + stack.join('/');
}

/**
 * Safely inspect raw and percent-decoded pathname variants for middleware `path` / `exclude` matching.
 * - Malformed `%` encodings fail CLOSED (`decodeOk: false`, `safeForExclude: false`).
 * - Encoded slashes (`%2f`/`%5c`) or `..` traversal never satisfy `exclude`.
 * @param {string} rawPathname
 */
function analyzeMiddlewarePathname(rawPathname) {
  const raw = String(rawPathname || '/');
  const hasEncodedSlash = /%(?:2f|5c)/i.test(raw);
  const hasRawDotDot = raw.split('/').some((seg) => {
    const lower = seg.toLowerCase();
    return lower === '..' || lower === '%2e%2e' || lower === '.%2e' || lower === '%2e.';
  });
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return {
      raw,
      decoded: /** @type {string | null} */ (null),
      normalizedDecoded: /** @type {string | null} */ (null),
      decodeOk: false,
      safeForExclude: false,
    };
  }
  const normalizedDecoded = normalizePosixPathname(decoded);
  const hasDecodedDotDot = decoded.split('/').some((seg) => seg === '..');
  const safeForExclude =
    !hasEncodedSlash &&
    !hasRawDotDot &&
    !hasDecodedDotDot &&
    !decoded.includes('\\') &&
    !decoded.includes('\0');
  return {
    raw,
    decoded,
    normalizedDecoded,
    decodeOk: true,
    safeForExclude,
  };
}

/**
 * Merge effective `ValidationPipe` options across an ordered list of resolved pipes
 * (`global -> controller -> route -> parameter-binding`) for a given target schema.
 * @param {any[]} resolvedPipes
 * @param {any} targetSchema
 * @returns {{ whitelist?: boolean, forbidNonWhitelisted?: boolean, groups?: readonly string[] } | undefined}
 */
function mergeValidationPipeOptionsForTarget(resolvedPipes, targetSchema) {
  /** @type {Record<string, any> | undefined} */
  let merged;
  for (let i = 0; i < resolvedPipes.length; i++) {
    const rp = resolvedPipes[i];
    if (!(rp instanceof ValidationPipe)) continue;
    if (rp.schema && targetSchema && rp.schema !== targetSchema) continue;
    if (rp.options && typeof rp.options === 'object') {
      merged = { ...(merged || {}), ...rp.options };
    }
  }
  return merged;
}

/**
 * Check whether a pipe entry is a direct DTO class or schema (`@nulweld/schema` / Standard Schema v1).
 * @param {any} candidate
 * @returns {boolean}
 */
function isDirectValidationTarget(candidate) {
  return Boolean(
    candidate &&
    (isDtoClass(candidate) || typeof candidate.safeParse === 'function' || candidate['~standard']?.version === 1)
  );
}

/**
 * Check whether a custom `ValidationPipe` subclass (overriding `transform`) appears later in
 * `resolvedPipes` targeting `targetSchema`.
 * @param {any[]} resolvedPipes
 * @param {number} afterIndex
 * @param {any} targetSchema
 * @param {any} defaultTarget
 * @returns {boolean}
 */
function hasLaterCustomValidationPipeForTarget(resolvedPipes, afterIndex, targetSchema, defaultTarget) {
  for (let j = afterIndex + 1; j < resolvedPipes.length; j++) {
    const rp = resolvedPipes[j];
    if (
      rp instanceof ValidationPipe &&
      rp.transform !== ValidationPipe.prototype.transform &&
      (rp.schema || defaultTarget) === targetSchema
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Validate/sanitize an incoming `x-request-id` header value against CRLF/ANSI injection.
 * @param {string | null | undefined} raw
 * @returns {string}
 */
export function sanitizeRequestId(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (SAFE_REQUEST_ID_RE.test(trimmed)) return trimmed;
  }
  return crypto.randomUUID();
}

/**
 * Validate/sanitize an incoming `x-trace-id` / `traceparent` header value.
 * @param {string | null | undefined} raw
 * @returns {string | undefined}
 */
function sanitizeTraceId(raw) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return SAFE_TRACE_ID_RE.test(trimmed) ? trimmed : undefined;
}

const SCHEMA_BARE_SPECIFIER = '@nulweld/schema';

/**
 * Optional peer reference to `@nulweld/schema` for decorated DTO class validation
 * (`classToSchema`, `isDtoClass`). Falls back gracefully if `@nulweld/schema` is absent.
 * @type {any}
 */
let cachedSchemaPeer = null;
try {
  cachedSchemaPeer = await import('../schema/index.js');
} catch {
  try {
    cachedSchemaPeer = await import(SCHEMA_BARE_SPECIFIER);
  } catch {
    cachedSchemaPeer = null;
  }
}

/** @type {WeakMap<Function, any>} */
const dtoSchemaCache = new WeakMap();

/**
 * Detect whether `candidate` is a decorated `@nulweld/schema` DTO class constructor.
 * @param {any} candidate
 * @returns {boolean}
 */
export function isDtoClass(candidate) {
  if (typeof candidate !== 'function') return false;
  if (cachedSchemaPeer && typeof cachedSchemaPeer.isDtoClass === 'function') {
    return cachedSchemaPeer.isDtoClass(candidate);
  }
  let cur = candidate;
  while (cur && cur !== Function.prototype && cur !== Object.prototype) {
    if (Object.prototype.hasOwnProperty.call(cur, CLASS_SCHEMA_SYMBOL)) {
      return true;
    }
    cur = Object.getPrototypeOf(cur);
  }
  return false;
}

/**
 * Compile (and cache) a decorated DTO class into a `@nulweld/schema` `ClassObjectSchema`
 * that transforms plain input via `plainToInstance` (whitelist-safe by default),
 * validates all class-validator rules, and returns a genuine `instanceof DtoClass`.
 * @param {any} DtoClass
 * @param {{ whitelist?: boolean, forbidNonWhitelisted?: boolean, groups?: readonly string[] }} [options]
 * @returns {any | null}
 */
export function resolveDtoSchema(DtoClass, options) {
  if (!isDtoClass(DtoClass)) return null;
  if (!cachedSchemaPeer || typeof cachedSchemaPeer.classToSchema !== 'function') {
    throw new Error(
      `DTO class "${DtoClass.name || 'AnonymousDto'}" validation requires @nulweld/schema to be available.`
    );
  }
  const hasCustomOpts = Boolean(
    options &&
    (options.whitelist !== undefined ||
      options.forbidNonWhitelisted !== undefined ||
      (Array.isArray(options.groups) && options.groups.length > 0))
  );
  if (!hasCustomOpts) {
    let cached = dtoSchemaCache.get(DtoClass);
    if (!cached) {
      cached = cachedSchemaPeer.classToSchema(DtoClass, { unknownKeys: 'strip' });
      dtoSchemaCache.set(DtoClass, cached);
    }
    return cached;
  }
  const unknownKeys = options?.forbidNonWhitelisted
    ? 'strict'
    : options?.whitelist === false
      ? 'passthrough'
      : 'strip';
  return cachedSchemaPeer.classToSchema(DtoClass, {
    unknownKeys,
    groups: options?.groups,
  });
}

/**
 * Parse a `Cookie` header into a plain key-value object safely (ignoring dangerous keys).
 * @param {string | null} cookieHeader
 * @returns {Record<string, string>}
 */
export function parseCookies(cookieHeader) {
  /** @type {Record<string, string>} */
  const out = Object.create(null);
  if (!cookieHeader) return out;
  const pairs = cookieHeader.split(';');
  for (let i = 0; i < pairs.length; i++) {
    const part = pairs[i].trim();
    if (!part) continue;
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = part.slice(0, eqIdx).trim();
    if (!name || name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
    // RFC 6265: first occurrence wins (more-specific cookie paths come first)
    if (name in out) continue;
    let val = part.slice(eqIdx + 1).trim();
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      val = val.slice(1, -1);
    }
    try {
      out[name] = decodeURIComponent(val);
    } catch {
      out[name] = val;
    }
  }
  return out;
}

/**
 * Serialize a `Set-Cookie` header value with secure defaults.
 * @param {string} name
 * @param {string} value
 * @param {{
 *   httpOnly?: boolean,
 *   secure?: boolean,
 *   sameSite?: 'Strict' | 'Lax' | 'None',
 *   path?: string,
 *   domain?: string,
 *   maxAge?: number,
 *   expires?: Date,
 * }} [options]
 * @returns {string}
 */
export function serializeCookie(name, value, options = {}) {
  if (typeof name !== 'string' || !COOKIE_NAME_RE.test(name)) {
    throw new TypeError(`Invalid cookie name: "${String(name)}"`);
  }
  const parts = [`${name}=${encodeURIComponent(String(value))}`];
  if (options.maxAge !== undefined) {
    if (typeof options.maxAge !== 'number' || !Number.isFinite(options.maxAge)) {
      throw new TypeError(`Invalid cookie maxAge: "${String(options.maxAge)}"`);
    }
    parts.push(`Max-Age=${Math.floor(options.maxAge)}`);
  }
  if (options.expires !== undefined) {
    if (!(options.expires instanceof Date) || Number.isNaN(options.expires.getTime())) {
      throw new TypeError('Invalid cookie expires Date.');
    }
    parts.push(`Expires=${options.expires.toUTCString()}`);
  }
  const cookiePath = options.path === undefined ? '/' : String(options.path);
  if (COOKIE_ATTR_UNSAFE_RE.test(cookiePath)) {
    throw new TypeError(`Invalid cookie path: "${cookiePath}"`);
  }
  parts.push(`Path=${cookiePath || '/'}`);
  if (options.domain !== undefined && options.domain !== '') {
    const domainStr = String(options.domain);
    if (COOKIE_DOMAIN_UNSAFE_RE.test(domainStr)) {
      throw new TypeError(`Invalid cookie domain: "${domainStr}"`);
    }
    parts.push(`Domain=${domainStr}`);
  }
  if (options.httpOnly !== false) parts.push('HttpOnly');

  const rawSameSite = options.sameSite === undefined ? 'Lax' : String(options.sameSite);
  const lowerSameSite = rawSameSite.toLowerCase();
  let sameSite;
  if (lowerSameSite === 'strict') sameSite = 'Strict';
  else if (lowerSameSite === 'lax') sameSite = 'Lax';
  else if (lowerSameSite === 'none') sameSite = 'None';
  else throw new TypeError(`Invalid cookie sameSite value: "${rawSameSite}". Expected 'Strict', 'Lax', or 'None'.`);

  if (sameSite === 'None' && options.secure === false) {
    throw new TypeError('Cookie security violation: SameSite=None requires `secure: true`.');
  }
  if (options.secure || sameSite === 'None') parts.push('Secure');
  parts.push(`SameSite=${sameSite}`);
  return parts.join('; ');
}

/**
 * Validate/transform a value using `@nulweld/schema`, a decorated `class-validator` DTO class,
 * OR Standard Schema v1 (`~standard`).
 * Throws `BadRequestException` with structured RFC 9457 `issues` on failure.
 * For DTO classes, returns a genuine `instanceof DtoClass`.
 * @param {any} schema
 * @param {any} value
 * @param {string} [targetLabel]
 * @param {{ whitelist?: boolean, forbidNonWhitelisted?: boolean, groups?: readonly string[] }} [options]
 * @returns {Promise<any>}
 */
export async function validateWithSchema(schema, value, targetLabel = 'input', options = undefined) {
  if (!schema) return value;

  // 0. Decorated DTO class (`@IsString()`, `@Min()`, etc. from `@nulweld/schema`)
  if (isDtoClass(schema)) {
    const compiled = resolveDtoSchema(schema, options);
    if (compiled) {
      schema = compiled;
    }
  }

  // 1. `@nulweld/schema` native `safeParse` (includes `ClassObjectSchema` returning `instanceof DtoClass`)
  if (typeof schema.safeParse === 'function') {
    const res = await schema.safeParse(value);
    if (res && res.ok) return res.data;
    if (res && res.success) return res.data;
    const rawIssues = res?.issues || res?.error?.issues || [];
    throw new BadRequestException(`Request ${targetLabel} validation failed`, {
      title: 'Validation Failed',
      type: 'https://nulweld.dev/errors/validation',
      issues: rawIssues.map((iss) => ({
        path: Array.isArray(iss.path) ? iss.path : [],
        code: iss.code || 'invalid',
        message: iss.message || 'Invalid value',
      })),
    });
  }

  // 2. Standard Schema v1 (`~standard`) — works with @nulweld/schema, Zod, Valibot, ArkType
  const std = schema['~standard'];
  if (std && std.version === 1 && typeof std.validate === 'function') {
    const result = await std.validate(value);
    if (result && Array.isArray(result.issues) && result.issues.length > 0) {
      throw new BadRequestException(`Request ${targetLabel} validation failed`, {
        title: 'Validation Failed',
        type: 'https://nulweld.dev/errors/validation',
        issues: result.issues.map((iss) => ({
          path: Array.isArray(iss.path)
            ? iss.path.map((seg) => (seg && typeof seg === 'object' && 'key' in seg ? seg.key : seg))
            : [],
          code: iss.code || 'invalid',
          message: iss.message || 'Invalid value',
        })),
      });
    }
    return result?.value;
  }

  // 3. Fallback `.parse()`
  if (typeof schema.parse === 'function') {
    return schema.parse(value);
  }

  return value;
}

/**
 * Reusable ValidationPipe supporting `@nulweld/schema`, decorated DTO classes
 * (`new ValidationPipe(CreateOrderDto)`), and Standard Schema v1 (`~standard`).
 */
export class ValidationPipe {
  /**
   * @param {any} [schemaOrOptions]
   * @param {{ whitelist?: boolean, forbidNonWhitelisted?: boolean, groups?: readonly string[] }} [options]
   */
  constructor(schemaOrOptions = null, options = undefined) {
    const isSchemaLike = Boolean(
      schemaOrOptions &&
      (typeof schemaOrOptions.safeParse === 'function' ||
        schemaOrOptions['~standard']?.version === 1 ||
        typeof schemaOrOptions.parse === 'function' ||
        isDtoClass(schemaOrOptions))
    );
    if (isSchemaLike) {
      this.schema = schemaOrOptions;
      this.options = options;
    } else if (schemaOrOptions && typeof schemaOrOptions === 'object') {
      this.schema = null;
      this.options = schemaOrOptions;
    } else {
      this.schema = null;
      this.options = options;
    }
  }

  /**
   * @param {any} value
   * @param {{ type?: string, data?: string, schema?: any, metatype?: any }} [meta]
   */
  async transform(value, meta = {}) {
    const targetSchema = this.schema || meta?.schema || (isDtoClass(meta?.metatype) ? meta.metatype : null);
    if (!targetSchema) return value;
    return validateWithSchema(targetSchema, value, meta?.type || 'input', this.options);
  }
}

/** Built-in pipe validating UUID strings (e.g. `@Param('id', UuidPipe)`). */
export class UuidPipe {
  /** @param {any} value @param {any} [meta] */
  transform(value, meta) {
    if (typeof value !== 'string' || !UUID_RE.test(value)) {
      throw new BadRequestException(`Validation failed: "${meta?.data || 'value'}" must be a valid UUID`, {
        title: 'Validation Failed',
        type: 'https://nulweld.dev/errors/validation',
        issues: [{ path: meta?.data ? [meta.data] : [], code: 'invalid_uuid', message: 'Expected valid UUID' }],
      });
    }
    return value;
  }
}

/** Built-in pipe parsing integer strings (`@Param('id', ParseIntPipe)`). */
export class ParseIntPipe {
  /** @param {any} value @param {any} [meta] */
  transform(value, meta) {
    if (typeof value === 'number' && Number.isInteger(value)) return value;
    if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
      const n = Number.parseInt(value.trim(), 10);
      if (Number.isSafeInteger(n)) return n;
    }
    throw new BadRequestException(`Validation failed: "${meta?.data || 'value'}" must be an integer`, {
      title: 'Validation Failed',
      type: 'https://nulweld.dev/errors/validation',
      issues: [{ path: meta?.data ? [meta.data] : [], code: 'invalid_int', message: 'Expected integer' }],
    });
  }
}

const STRICT_FLOAT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

/** Built-in pipe parsing float numbers (rejects whitespace-only strings, booleans, arrays, hex/octal/binary literals). */
export class ParseFloatPipe {
  /** @param {any} value @param {any} [meta] */
  transform(value, meta) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (STRICT_FLOAT_RE.test(trimmed)) {
        const n = Number(trimmed);
        if (Number.isFinite(n)) return n;
      }
    }
    throw new BadRequestException(`Validation failed: "${meta?.data || 'value'}" must be a number`, {
      title: 'Validation Failed',
      type: 'https://nulweld.dev/errors/validation',
      issues: [{ path: meta?.data ? [meta.data] : [], code: 'invalid_number', message: 'Expected number' }],
    });
  }
}

/** Built-in pipe parsing booleans (`'true'`, `'1'`, `'false'`, `'0'`). */
export class ParseBoolPipe {
  /** @param {any} value @param {any} [meta] */
  transform(value, meta) {
    if (typeof value === 'boolean') return value;
    if (value === 'true' || value === '1') return true;
    if (value === 'false' || value === '0') return false;
    throw new BadRequestException(`Validation failed: "${meta?.data || 'value'}" must be a boolean`, {
      title: 'Validation Failed',
      type: 'https://nulweld.dev/errors/validation',
      issues: [{ path: meta?.data ? [meta.data] : [], code: 'invalid_boolean', message: 'Expected boolean' }],
    });
  }
}

/** Built-in pipe providing a default value when input is `undefined`, `null`, `''`, or `NaN`. */
export class DefaultValuePipe {
  /** @param {any} defaultValue */
  constructor(defaultValue) {
    this.defaultValue = defaultValue;
  }
  /** @param {any} value */
  transform(value) {
    return value === undefined || value === null || value === '' || (typeof value === 'number' && Number.isNaN(value))
      ? this.defaultValue
      : value;
  }
}

/**
 * Rich per-request `ExecutionContext` passed to Middleware, Guards, Interceptors,
 * Controller handlers, and Exception Filters.
 */
export class ExecutionContext {
  /**
   * @param {{
   *   request: Request,
   *   url: URL,
   *   rawUrl?: string,
   *   requestId: string,
   *   traceId?: string,
   *   signal: AbortSignal,
   *   ip?: string,
   *   query: Record<string, any>,
   *   cookies: Record<string, string>,
   *   bodyOptions?: Record<string, any>,
   * }} init
   */
  constructor(init) {
    if (init === null) {
      // Internal fast-path marker used by `ExecutionContext._fromNode`
      /** @type {import('node:http').IncomingMessage | null} */
      this._nodeReq = null;
      /** @type {import('node:http').ServerResponse | null} */
      this._nodeRes = null;
      this._protocol = 'http';
      this._validatedHost = '127.0.0.1';
      this._rawTargetUrl = '/';
      /** @type {string | null} */
      this._fullUrl = null;
      /** @type {AbortController | null} */
      this._abortController = null;
      /** @type {(() => void) | null} */
      this._abortCleanup = null;
      this._bodyConsumedFromNode = false;
      /** @type {Buffer | null} */
      this._capturedBodyBytes = null;
      /** @type {Request | null} */
      this._webRequest = null;
      this.method = 'GET';
      /** @type {URL | null} */
      this._url = null;
      this.pathname = '/';
      this.rawUrl = '/';
      this.requestId = '';
      /** @type {string | undefined} */
      this.traceId = undefined;
      /** @type {AbortSignal | null} */
      this._signal = null;
      this.ip = '127.0.0.1';
      /** @type {Record<string, any> | null} */
      this._params = null;
      /** @type {Record<string, any>} */
      this.query = {};
      /** @type {any} */
      this.body = undefined;
      /** @type {Buffer | undefined} */
      this.rawBody = undefined;
      /** @type {any} */
      this.routeRegistry = undefined;
      this._bodyParsed = false;
      /** @type {Record<string, any> | undefined} */
      this._bodyOptions = undefined;
      this._headersFinalized = false;
      /** @type {Map<string, string> | null} */
      this._defaultSecurityHeaders = null;
      /** @type {Headers | null} */
      this._rawHeaders = null;
      this._nodeHasDupHeaders = -1;
      /** @type {Record<string, string> | null} */
      this._headers = null;
      /** @type {Record<string, string> | null} */
      this._cookies = null;
      /** @type {Headers | null} */
      this._responseHeaders = null;
      /** @type {number | null} */
      this.status = null;
      /** @type {any} */
      this.route = null;
      /** @type {Record<string, any> | null} */
      this._meta = null;
      /** @type {Map<any, any> | null} */
      this._state = null;
      this._user = undefined;
      this._tenantId = undefined;
      return;
    }

    /** @type {import('node:http').IncomingMessage | null} */
    this._nodeReq = null;
    /** @type {import('node:http').ServerResponse | null} */
    this._nodeRes = null;
    this._protocol = 'http';
    this._validatedHost = '127.0.0.1';
    this._rawTargetUrl = '/';
    /** @type {string | null} */
    this._fullUrl = null;
    /** @type {AbortController | null} */
    this._abortController = null;
    /** @type {(() => void) | null} */
    this._abortCleanup = null;
    this._bodyConsumedFromNode = false;
    /** @type {Buffer | null} */
    this._capturedBodyBytes = null;
    /** @type {Request | null} */
    this._webRequest = init.request;
    this.method = (init.request.method || 'GET').toUpperCase();
    /** @type {URL | null} */
    this._url = init.url;
    this.pathname = init.url.pathname;
    this.rawUrl = init.rawUrl || init.url.pathname;
    this.requestId = init.requestId;
    this.traceId = init.traceId;
    /** @type {AbortSignal | null} */
    this._signal = init.signal || null;
    this.ip = init.ip || '127.0.0.1';
    /** @type {Record<string, any> | null} */
    this._params = null;
    this.query = init.query;
    /** @type {any} */
    this.body = undefined;
    /** @type {Buffer | undefined} Raw request bytes; only set on routes that opt in via `rawBody`. */
    this.rawBody = undefined;
    /** @type {any} */
    this.routeRegistry = undefined;
    this._bodyParsed = false;
    this._bodyOptions = init.bodyOptions && typeof init.bodyOptions === 'object' ? init.bodyOptions : undefined;
    this._headersFinalized = false;
    /** @type {Map<string, string> | null} */
    this._defaultSecurityHeaders = null;
    /** @type {Headers | null} */
    this._rawHeaders = init.request.headers;
    this._nodeHasDupHeaders = 0;
    /** @type {Record<string, string> | null} */
    this._headers = null;
    /** @type {Record<string, string> | null} */
    this._cookies = init.cookies !== undefined ? init.cookies : null;
    /** @type {Headers | null} */
    this._responseHeaders = null;
    /** @type {number | null} */
    this.status = null;
    /** @type {any} */
    this.route = null;
    /** @type {Record<string, any> | null} */
    this._meta = null;
    /** @type {Map<any, any> | null} */
    this._state = null;
    this._user = undefined;
    this._tenantId = undefined;
  }

  /**
   * Internal zero-overhead factory for live HTTP/1.1 requests coming from `NodeHttpAdapter`.
   * Defers `Request`, `URL`, `Headers`, `AbortController`, `cookies`, `headers`, `responseHeaders`,
   * and `state` Map allocations until actually accessed.
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {ReturnType<typeof parseNodeHttpRequestMeta>} meta
   * @param {string} requestId
   * @param {string | undefined} traceId
   * @param {string} ip
   * @param {Record<string, any>} query
   * @param {Record<string, any> | undefined} bodyOptions
   * @returns {ExecutionContext}
   */
  static _fromNode(req, res, meta, requestId, traceId, ip, query, bodyOptions) {
    const ctx = new ExecutionContext(/** @type {any} */ (null));
    ctx._nodeReq = req;
    ctx._nodeRes = res;
    ctx._protocol = meta.protocol;
    ctx._validatedHost = meta.validatedHost;
    ctx._rawTargetUrl = meta.rawUrl;
    ctx._fullUrl = meta.fullUrl;
    ctx._url = meta.parsedUrl;
    ctx.method = meta.method;
    ctx.pathname = meta.pathname;
    ctx.rawUrl = meta.safeRawUrl;
    ctx.requestId = requestId;
    ctx.traceId = traceId;
    ctx.ip = ip;
    ctx.query = query;
    ctx._bodyOptions = bodyOptions;
    return ctx;
  }

  /** @returns {string} */
  _getFullUrl() {
    if (this._fullUrl !== null) return this._fullUrl;
    const target = this._rawTargetUrl.startsWith('/') ? this._rawTargetUrl : `/${this._rawTargetUrl}`;
    this._fullUrl = `${this._protocol}://${this._validatedHost}${target}`;
    return this._fullUrl;
  }

  /** Detach any lazily attached disconnect abort listeners once the response completes. */
  _cleanupNodeListeners() {
    if (this._abortCleanup !== null) {
      const fn = this._abortCleanup;
      this._abortCleanup = null;
      fn();
    }
  }

  /**
   * Lazily detect duplicate (or omitted) wire headers on a Node `IncomingMessage` so
   * single-value headers (`Authorization`, `Content-Type`, `Referer`, `Proxy-Authorization`, etc.)
   * match WHATWG `Headers` joining identically on Request #1 and Request #2+, while incurring
   * zero extra allocations on normal requests without duplicate headers.
   */
  _ensureNodeDuplicateHeaders() {
    if (this._nodeHasDupHeaders === -1 && this._nodeReq !== null) {
      if (hasDuplicateNodeRawHeaders(this._nodeReq)) {
        this._nodeHasDupHeaders = 1;
        if (this._rawHeaders === null) {
          this._rawHeaders = buildNodeRawHeaders(this._nodeReq);
        }
      } else {
        this._nodeHasDupHeaders = 0;
      }
    }
  }

  get request() {
    if (this._webRequest !== null) return this._webRequest;
    const req = this._nodeReq;
    if (!req) return /** @type {any} */ (undefined);
    const fullUrl = this._getFullUrl();
    const headers = this._rawHeaders !== null ? this._rawHeaders : buildNodeRawHeaders(req);
    const method = this.method;
    const hasBody = method !== 'GET' && method !== 'HEAD';
    /** @type {RequestInit & { duplex?: string }} */
    const init = {
      method,
      headers,
      signal: this.signal,
    };
    if (hasBody) {
      if (this._capturedBodyBytes !== null) {
        if (this._capturedBodyBytes.byteLength > 0) {
          init.body = /** @type {any} */ (this._capturedBodyBytes);
        }
      } else if (!this._bodyConsumedFromNode) {
        init.body = /** @type {any} */ (createSafeNodeRequestBodyStream(req));
        init.duplex = 'half';
      }
    }
    this._webRequest = new Request(fullUrl, init);
    this._rawHeaders = this._webRequest.headers;
    return this._webRequest;
  }

  set request(val) {
    this._webRequest = val;
    if (val && val.headers) {
      this._rawHeaders = val.headers;
    }
  }

  get url() {
    if (this._url === null) {
      this._url = new URL(this._getFullUrl());
    }
    return this._url;
  }

  set url(val) {
    this._url = val;
  }

  get signal() {
    if (this._signal !== null) return this._signal;
    const ac = new AbortController();
    this._abortController = ac;
    this._signal = ac.signal;
    const req = this._nodeReq;
    const res = this._nodeRes;
    if (req) {
      const abortOnce = (reason) => {
        if (!ac.signal.aborted) {
          ac.abort(reason);
        }
      };
      if (req.aborted) {
        abortOnce(new Error('Client aborted request'));
      } else if (req.destroyed && !req.complete) {
        abortOnce(new Error('Connection closed before request completed'));
      } else if (res && (res.destroyed || res.closed) && !res.writableEnded) {
        abortOnce(new Error('Client disconnected before response finished'));
      } else {
        const onAborted = () => abortOnce(new Error('Client aborted request'));
        const onReqClose = () => {
          if (!req.complete) {
            abortOnce(new Error('Connection closed before request completed'));
          }
        };
        const onResClose = () => {
          if (res && !res.writableEnded) {
            abortOnce(new Error('Client disconnected before response finished'));
          }
        };
        req.once('aborted', onAborted);
        req.once('close', onReqClose);
        if (res) res.once('close', onResClose);
        this._abortCleanup = () => {
          req.off('aborted', onAborted);
          req.off('close', onReqClose);
          if (res) res.off('close', onResClose);
        };
      }
    }
    return this._signal;
  }

  set signal(val) {
    this._signal = val;
  }

  get rawHeaders() {
    if (this._rawHeaders !== null) return this._rawHeaders;
    this._rawHeaders = this.request.headers;
    return this._rawHeaders;
  }

  set rawHeaders(val) {
    this._rawHeaders = val;
  }

  get headers() {
    if (this._headers !== null) return this._headers;
    /** @type {Record<string, string>} */
    const map = Object.create(null);
    if (this._webRequest === null && this._rawHeaders === null && this._nodeReq !== null) {
      this._ensureNodeDuplicateHeaders();
    }
    const webHeaders = this._webRequest !== null ? this._webRequest.headers : this._rawHeaders;
    if (webHeaders !== null) {
      webHeaders.forEach((v, k) => {
        const lower = k.toLowerCase();
        if (lower !== '__proto__' && lower !== 'constructor' && lower !== 'prototype') {
          map[lower] = v;
        }
      });
    } else if (this._nodeReq !== null) {
      const nodeHeaders = this._nodeReq.headers;
      for (const k in nodeHeaders) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        const v = nodeHeaders[k];
        if (v !== undefined) {
          map[k] = Array.isArray(v) ? v.join(', ') : v;
        }
      }
    }
    this._headers = map;
    return map;
  }

  set headers(val) {
    this._headers = val;
  }

  get cookies() {
    if (this._cookies !== null) return this._cookies;
    this._cookies = parseCookies(this.getHeader('cookie'));
    return this._cookies;
  }

  set cookies(val) {
    this._cookies = val;
  }

  get responseHeaders() {
    if (this._responseHeaders === null) {
      this._responseHeaders = new Headers();
    }
    return this._responseHeaders;
  }

  set responseHeaders(val) {
    this._responseHeaders = val;
  }

  get params() {
    if (this._params === null) {
      this._params = Object.create(null);
    }
    return this._params;
  }

  set params(val) {
    this._params = val;
  }

  get meta() {
    if (this._meta === null) {
      this._meta = {};
    }
    return this._meta;
  }

  set meta(val) {
    this._meta = val;
  }

  get state() {
    if (this._state === null) {
      this._state = new Map();
    }
    return this._state;
  }

  set state(val) {
    this._state = val;
  }

  get user() {
    return this._user ?? requestContextStorage.getStore()?.user;
  }

  set user(val) {
    this._user = val;
    const store = requestContextStorage.getStore();
    if (store) store.user = val;
  }

  get tenantId() {
    return this._tenantId ?? requestContextStorage.getStore()?.tenantId;
  }

  set tenantId(val) {
    this._tenantId = val;
    const store = requestContextStorage.getStore();
    if (store) store.tenantId = val;
  }

  /** @param {string} name */
  getHeader(name) {
    if (this._webRequest !== null) {
      return this._webRequest.headers.get(name);
    }
    if (this._rawHeaders !== null) {
      return this._rawHeaders.get(name);
    }
    if (this._nodeReq !== null) {
      if (this._nodeHasDupHeaders === -1) {
        this._ensureNodeDuplicateHeaders();
        if (this._rawHeaders !== null) {
          return this._rawHeaders.get(name);
        }
      }
      const lower = String(name).toLowerCase();
      if (
        lower === '__proto__' ||
        lower === 'constructor' ||
        lower === 'prototype' ||
        !Object.prototype.hasOwnProperty.call(this._nodeReq.headers, lower)
      ) {
        return null;
      }
      const val = this._nodeReq.headers[lower];
      if (val === undefined) return null;
      return Array.isArray(val) ? val.join(', ') : val;
    }
    return null;
  }

  /** @param {string} name @param {string} value */
  setHeader(name, value) {
    this.responseHeaders.set(name, value);
    return this;
  }

  /** @param {string} name @param {string} value */
  appendHeader(name, value) {
    this.responseHeaders.append(name, value);
    return this;
  }

  /** @param {number} code */
  setStatus(code) {
    this.status = code;
    return this;
  }

  /**
   * Parse the request body now (once) and return it. Lets a guard or middleware read `ctx.body`
   * before the handler stage; the same size and content-type limits apply and later stages reuse
   * the parsed value.
   * @returns {Promise<any>}
   */
  async readBody() {
    if (!this._bodyParsed) {
      if (this._nodeReq !== null && this._webRequest === null) {
        this.body = await parseNodeRequestBody(this, this._bodyOptions);
      } else {
        this.body = await parseRequestBody(this.request, this._bodyOptions);
      }
      this._bodyParsed = true;
    }
    return this.body;
  }

  /**
   * Append a `Set-Cookie` header to the outgoing response.
   * @param {string} name
   * @param {string} value
   * @param {Parameters<typeof serializeCookie>[2]} [options]
   */
  setCookie(name, value, options) {
    this.responseHeaders.append('Set-Cookie', serializeCookie(name, value, options));
    return this;
  }

  /**
   * Read route custom metadata (`@SetMetadata`, `@Public`, `@RequireRoles`, `@RequirePermissions`).
   * @param {string} key
   */
  getMetadata(key) {
    return this._meta !== null ? this._meta[key] : undefined;
  }

  getHandler() {
    return this.route?.handler;
  }

  getRoute() {
    return this.route;
  }
}

/**
 * Check whether an authenticated principal carries a given role.
 * @param {any} user
 * @param {string} role
 * @returns {boolean}
 */
export function userHasRole(user, role) {
  if (!user) return false;
  if (typeof user.hasRole === 'function') return Boolean(user.hasRole(role));
  if (Array.isArray(user.roles) && user.roles.includes(role)) return true;
  if (user.roles instanceof Set && user.roles.has(role)) return true;
  if (typeof user.role === 'string' && user.role === role) return true;
  return false;
}

/**
 * Check whether an authenticated principal carries a given permission.
 * @param {any} user
 * @param {string} permission
 * @returns {boolean}
 */
export function userHasPermission(user, permission) {
  if (!user) return false;
  if (typeof user.hasPermission === 'function') return Boolean(user.hasPermission(permission));
  if (Array.isArray(user.permissions) && user.permissions.includes(permission)) return true;
  if (user.permissions instanceof Set && user.permissions.has(permission)) return true;
  if (Array.isArray(user.scopes) && user.scopes.includes(permission)) return true;
  if (typeof user.scope === 'string' && user.scope.split(/\s+/).includes(permission)) return true;
  return false;
}

/**
 * Enforce declarative route RBAC metadata (`@RequireRoles`, `@RequirePermissions`,
 * `@RequireAnyPermission`, or route `roles`/`permissions`/`anyPermissions`) regardless
 * of whether built-in `AuthGuard` or a custom authentication guard populated `ctx.user`.
 * @param {ExecutionContext} ctx
 */
export function enforceRouteRbac(ctx) {
  const meta = ctx.meta;
  if (!meta || meta[ROUTE_META_KEYS.PUBLIC]) {
    return;
  }

  const roleGroupsRaw = meta[ROUTE_META_KEYS.ROLE_GROUPS];
  const rolesRaw = meta[ROUTE_META_KEYS.ROLES];
  const permsRaw = meta[ROUTE_META_KEYS.PERMISSIONS];
  const anyPermGroupsRaw = meta[ROUTE_META_KEYS.ANY_PERMISSION_GROUPS];
  const anyPermsRaw = meta[ROUTE_META_KEYS.ANY_PERMISSIONS];

  if (!roleGroupsRaw && !rolesRaw && !permsRaw && !anyPermGroupsRaw && !anyPermsRaw) {
    return;
  }

  const normList = (v) => {
    const arr = Array.isArray(v) ? v.flat() : (typeof v === 'string' ? [v] : []);
    return [...new Set(arr.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean))];
  };

  const roleGroups = Array.isArray(roleGroupsRaw)
    ? roleGroupsRaw.map(normList).filter((g) => g.length > 0)
    : [];
  const requiredRoles = normList(rolesRaw);
  const requiredPerms = normList(permsRaw);
  const anyPermGroups = Array.isArray(anyPermGroupsRaw)
    ? anyPermGroupsRaw.map(normList).filter((g) => g.length > 0)
    : [];
  const anyPerms = normList(anyPermsRaw);

  const hasRoleGroups = roleGroups.length > 0;
  const hasRoles = !hasRoleGroups && requiredRoles.length > 0;
  const hasPerms = requiredPerms.length > 0;
  const hasAnyPermGroups = anyPermGroups.length > 0;
  const hasAnyPerms = !hasAnyPermGroups && anyPerms.length > 0;
  if (!hasRoleGroups && !hasRoles && !hasPerms && !hasAnyPermGroups && !hasAnyPerms) {
    return;
  }

  const user = ctx.user;
  if (!user) {
    throw new UnauthorizedException('Authentication required');
  }

  if (hasRoleGroups) {
    for (const group of roleGroups) {
      if (!group.some((r) => userHasRole(user, r))) {
        throw new ForbiddenException(`Missing required role (one of: ${group.join(', ')})`);
      }
    }
  } else if (hasRoles && !requiredRoles.some((r) => userHasRole(user, r))) {
    throw new ForbiddenException(`Missing required role (one of: ${requiredRoles.join(', ')})`);
  }

  if (hasPerms) {
    const missing = requiredPerms.filter((p) => !userHasPermission(user, p));
    if (missing.length > 0) {
      throw new ForbiddenException(`Missing required permission(s): ${missing.join(', ')}`);
    }
  }

  if (hasAnyPermGroups) {
    for (const group of anyPermGroups) {
      if (!group.some((p) => userHasPermission(user, p))) {
        throw new ForbiddenException(`Missing required permission (any of: ${group.join(', ')})`);
      }
    }
  } else if (hasAnyPerms && !anyPerms.some((p) => userHasPermission(user, p))) {
    throw new ForbiddenException(`Missing required permission (any of: ${anyPerms.join(', ')})`);
  }
}

/**
 * Run a single pipe or schema against a value.
 * @param {any} pipeOrSchema
 * @param {any} value
 * @param {any} meta
 * @param {import('./module.js').ModuleContainer} container
 * @param {any} moduleNode
 * @param {boolean} [isGlobal]
 */
async function applyPipe(pipeOrSchema, value, meta, container, moduleNode, isGlobal = false) {
  if (!pipeOrSchema) return value;
  // Direct schema (`@nulweld/schema`, Standard Schema v1, or decorated DTO class)
  if (
    typeof pipeOrSchema.safeParse === 'function' ||
    pipeOrSchema['~standard']?.version === 1 ||
    isDtoClass(pipeOrSchema)
  ) {
    return validateWithSchema(pipeOrSchema, value, meta?.data || meta?.type || 'input');
  }
  const resolved = await container.resolvePipelineComponentAsync(pipeOrSchema, moduleNode, { isGlobal });
  if (resolved && typeof resolved.transform === 'function') {
    return resolved.transform(value, meta);
  }
  if (typeof resolved === 'function') {
    return resolved(value, meta);
  }
  return value;
}

/**
 * Merge a `Vary` header value into a target `Headers` instance without dropping or duplicating tokens
 * (and respecting `*`).
 * @param {Headers} headers
 * @param {string} incomingVary
 */
function mergeVaryHeader(headers, incomingVary) {
  const existing = headers.get('vary');
  if (!existing) {
    headers.set('vary', incomingVary);
    return;
  }
  const existingParts = existing.split(',').map((t) => t.trim()).filter(Boolean);
  const existingLower = new Set(existingParts.map((t) => t.toLowerCase()));
  if (existingLower.has('*')) return;
  const incomingParts = String(incomingVary).split(',').map((t) => t.trim()).filter(Boolean);
  if (incomingParts.includes('*')) {
    headers.set('vary', '*');
    return;
  }
  for (const tok of incomingParts) {
    const low = tok.toLowerCase();
    if (!existingLower.has(low)) {
      existingLower.add(low);
      existingParts.push(tok);
    }
  }
  headers.set('vary', existingParts.join(', '));
}

/**
 * Merge a `Vary` token string into a plain lowercase-keyed header object without duplicates.
 * @param {Record<string, any>} outHeaders
 * @param {string} incomingVary
 */
function mergeVaryIntoObject(outHeaders, incomingVary) {
  const existing = outHeaders.vary;
  if (!existing) {
    outHeaders.vary = incomingVary;
    return;
  }
  const existingParts = String(existing).split(',').map((t) => t.trim()).filter(Boolean);
  const existingLower = new Set(existingParts.map((t) => t.toLowerCase()));
  if (existingLower.has('*')) return;
  const incomingParts = String(incomingVary).split(',').map((t) => t.trim()).filter(Boolean);
  if (incomingParts.includes('*')) {
    outHeaders.vary = '*';
    return;
  }
  for (const tok of incomingParts) {
    const low = tok.toLowerCase();
    if (!existingLower.has(low)) {
      existingLower.add(low);
      existingParts.push(tok);
    }
  }
  outHeaders.vary = existingParts.join(', ');
}

/**
 * Convert a handler/interceptor return value into a Web `Response`,
 * merging route default status/headers, `ctx.responseHeaders`, and `x-request-id`.
 * Builds only a single `Response` and tags in-memory payloads with `FAST_RESPONSE_BODY`
 * so `writeWebResponseToNode` can bypass `ReadableStream` pumping.
 * @param {any} result
 * @param {ExecutionContext} ctx
 * @param {any} route
 * @param {boolean} isHeadFallback
 * @param {{ drainCtxHeaders?: boolean }} [options]
 * @returns {Response}
 */
export function normalizeToResponse(result, ctx, route, isHeadFallback, options = undefined) {
  const drainCtxHeaders = options?.drainCtxHeaders !== false;
  const defaultStatus = ctx.status ?? route?.status ?? 200;
  const isExplicitResponse = result instanceof Response;
  const effectiveStatus = isExplicitResponse
    ? result.status
    : (result === undefined || result === null)
      ? (ctx.status ?? route?.status ?? 204)
      : defaultStatus;
  const isNullBodyStatus = effectiveStatus === 204 || effectiveStatus === 205 || effectiveStatus === 304;
  const dropBody = Boolean(isHeadFallback || ctx.method === 'HEAD' || isNullBodyStatus);

  /** @type {BodyInit | null} */
  let bodyPayload = null;
  /** @type {string | Buffer | Uint8Array | null | undefined} */
  let fastBody = undefined;
  /** @type {string | null} */
  let defaultContentType = null;
  /** @type {number | null} */
  let knownByteLength = null;

  if (isExplicitResponse) {
    if (dropBody) {
      if (result.body) result.body.cancel().catch(() => {});
      bodyPayload = null;
      fastBody = null;
    } else {
      bodyPayload = result.body;
      if (!result.bodyUsed && Object.prototype.hasOwnProperty.call(result, FAST_RESPONSE_BODY)) {
        fastBody = /** @type {any} */ (result)[FAST_RESPONSE_BODY];
      }
    }
  } else if (result === undefined || result === null) {
    bodyPayload = null;
    fastBody = null;
  } else if (typeof result === 'string') {
    if (!isNullBodyStatus) {
      defaultContentType = 'text/plain; charset=utf-8';
      knownByteLength = Buffer.byteLength(result, 'utf8');
      if (dropBody) {
        fastBody = null;
      } else {
        bodyPayload = result;
        fastBody = result;
      }
    } else {
      fastBody = null;
    }
  } else if (result instanceof Uint8Array) {
    if (!isNullBodyStatus) {
      defaultContentType = 'application/octet-stream';
      knownByteLength = result.byteLength;
      if (!dropBody) {
        bodyPayload = /** @type {any} */ (result);
        fastBody = result;
      } else {
        fastBody = null;
      }
    } else {
      fastBody = null;
    }
  } else if (result instanceof ArrayBuffer) {
    if (!isNullBodyStatus) {
      defaultContentType = 'application/octet-stream';
      knownByteLength = result.byteLength;
      if (!dropBody) {
        const u8 = new Uint8Array(result);
        bodyPayload = u8;
        fastBody = u8;
      } else {
        fastBody = null;
      }
    } else {
      fastBody = null;
    }
  } else if (result instanceof ReadableStream) {
    if (dropBody) {
      result.cancel().catch(() => {});
      bodyPayload = null;
      fastBody = null;
    } else {
      bodyPayload = result;
    }
  } else {
    if (!isNullBodyStatus) {
      defaultContentType = 'application/json; charset=utf-8';
      const json = JSON.stringify(result);
      if (json !== undefined) {
        knownByteLength = Buffer.byteLength(json, 'utf8');
        if (dropBody) {
          fastBody = null;
        } else {
          bodyPayload = json;
          fastBody = json;
        }
      } else {
        fastBody = null;
      }
    } else {
      fastBody = null;
    }
  }

  // Merge headers:
  // - For explicit `Response`: response headers win over route/ctx defaults.
  // - For raw return values: `ctx.setHeader(...)` overrides route defaults, and both override default Content-Type.
  const merged = isExplicitResponse ? new Headers(result.headers) : new Headers();

  const routeHeaders = route?.headers;
  if (routeHeaders) {
    for (const k in routeHeaders) {
      if (!Object.prototype.hasOwnProperty.call(routeHeaders, k) || merged.has(k)) continue;
      const val = routeHeaders[k];
      if (k.toLowerCase() === 'set-cookie' && Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
          merged.append('Set-Cookie', val[i]);
        }
      } else {
        merged.set(k, val);
      }
    }
  }

  if (drainCtxHeaders) {
    const stagedHeaders = ctx._responseHeaders;
    if (stagedHeaders !== null) {
      // Drain ctx.responseHeaders (preserving multi-value Set-Cookie) and reset so post-next() middleware
      // headers/cookies can be applied cleanly in _finalizeResponseHeaders without duplicating earlier ones.
      const ctxCookies = typeof stagedHeaders.getSetCookie === 'function'
        ? stagedHeaders.getSetCookie()
        : [];
      stagedHeaders.forEach((v, k) => {
        const lower = k.toLowerCase();
        if (lower === 'set-cookie') return;
        if (lower === 'vary') {
          mergeVaryHeader(merged, v);
          return;
        }
        if (isExplicitResponse) {
          if (!merged.has(k)) merged.set(k, v);
        } else {
          merged.set(k, v);
        }
      });
      for (let i = 0; i < ctxCookies.length; i++) {
        merged.append('Set-Cookie', ctxCookies[i]);
      }
      ctx._responseHeaders = null;
    }
    ctx._defaultSecurityHeaders = null;
    ctx._headersFinalized = true;
  }

  if (defaultContentType && !merged.has('content-type')) {
    merged.set('content-type', defaultContentType);
  }
  if (
    knownByteLength !== null &&
    !isNullBodyStatus &&
    !merged.has('content-length') &&
    !merged.has('content-encoding')
  ) {
    merged.set('content-length', String(knownByteLength));
  }
  if (ctx.requestId && !merged.has('x-request-id')) {
    merged.set('x-request-id', ctx.requestId);
  }

  const outResponse = new Response(bodyPayload, {
    status: effectiveStatus,
    statusText: isExplicitResponse ? result.statusText : '',
    headers: merged,
  });
  if (fastBody !== undefined) {
    /** @type {any} */ (outResponse)[FAST_RESPONSE_BODY] = fastBody;
  }
  return outResponse;
}

/**
 * Check & cache whether a compiled route descriptor has zero route-level guards, RBAC,
 * interceptors, pipes, schemas, param bindings, rawBody capture, redirect, or static headers.
 * @param {any} route
 * @returns {{ isFastPipeline: boolean, hasRouteHeaders: boolean }}
 */
function getRouteFastFlags(route) {
  let flags = route._fastFlags;
  if (flags !== undefined) return flags;
  const meta = route.meta;
  const hasRbac = Boolean(
    meta &&
    !meta[ROUTE_META_KEYS.PUBLIC] &&
    (meta[ROUTE_META_KEYS.ROLE_GROUPS] ||
      meta[ROUTE_META_KEYS.ROLES] ||
      meta[ROUTE_META_KEYS.PERMISSIONS] ||
      meta[ROUTE_META_KEYS.ANY_PERMISSION_GROUPS] ||
      meta[ROUTE_META_KEYS.ANY_PERMISSIONS])
  );
  const schemas = route.schemas;
  const hasSchemas = Boolean(schemas && (schemas.params || schemas.query || schemas.headers || schemas.body));
  let hasRouteHeaders = false;
  if (route.headers) {
    for (const _ in route.headers) {
      hasRouteHeaders = true;
      break;
    }
  }
  const isFastPipeline =
    !hasRbac &&
    !hasSchemas &&
    (!route.guards || route.guards.length === 0) &&
    (!route.interceptors || route.interceptors.length === 0) &&
    (!route.pipes || route.pipes.length === 0) &&
    (!route.paramBindings || route.paramBindings.length === 0) &&
    !meta?.[ROUTE_META_KEYS.RAW_BODY] &&
    !meta?.[ROUTE_META_KEYS.REDIRECT];
  flags = { isFastPipeline, hasRouteHeaders };
  route._fastFlags = flags;
  return flags;
}

/**
 * Synchronous direct Node HTTP/1.1 serializer for raw handler return values (plain JSON objects,
 * strings, Buffers, null/undefined). Writes directly via `res.setHeader` / `res.writeHead` +
 * `res.end(payload)` with zero Web `Response` / `Headers` / `ReadableStream` / `Buffer` copy
 * allocations and zero async microtask hops.
 * Returns the HTTP status code written, or `-1` if the result requires Web `Response` streaming.
 * @param {any} result
 * @param {ExecutionContext} ctx
 * @param {any} route
 * @param {boolean} isHeadFallback
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {any} adapter
 * @param {boolean} [knownHasRouteHeaders]
 * @returns {number}
 */
function writeDirectNodeResult(result, ctx, route, isHeadFallback, req, res, adapter, knownHasRouteHeaders = undefined) {
  if (result instanceof Response || result instanceof ReadableStream) {
    return -1;
  }

  const isNullish = result === undefined || result === null;
  const effectiveStatus = isNullish
    ? (ctx.status ?? route?.status ?? 204)
    : (ctx.status ?? route?.status ?? 200);
  if (!Number.isInteger(effectiveStatus) || effectiveStatus < 200 || effectiveStatus > 599) {
    ctx._responseHeaders = null;
    ctx._defaultSecurityHeaders = null;
    ctx._headersFinalized = true;
    throw new RangeError(
      `Invalid HTTP status code: ${String(effectiveStatus)}. Status must be an integer between 200 and 599.`
    );
  }
  const isNullBodyStatus = effectiveStatus === 204 || effectiveStatus === 205 || effectiveStatus === 304;
  const dropBody = Boolean(isHeadFallback || ctx.method === 'HEAD' || isNullBodyStatus);

  /** @type {string | Uint8Array | null} */
  let bodyPayload = null;
  /** @type {string | null} */
  let defaultContentType = null;
  /** @type {number | null} */
  let knownByteLength = null;

  if (isNullish) {
    // No body
  } else if (typeof result === 'string') {
    if (!isNullBodyStatus) {
      defaultContentType = 'text/plain; charset=utf-8';
      knownByteLength = Buffer.byteLength(result, 'utf8');
      if (!dropBody) bodyPayload = result;
    }
  } else if (result instanceof Uint8Array) {
    if (!isNullBodyStatus) {
      defaultContentType = 'application/octet-stream';
      knownByteLength = result.byteLength;
      if (!dropBody) bodyPayload = result;
    }
  } else if (result instanceof ArrayBuffer) {
    if (!isNullBodyStatus) {
      defaultContentType = 'application/octet-stream';
      knownByteLength = result.byteLength;
      if (!dropBody) bodyPayload = new Uint8Array(result);
    }
  } else if (!isNullBodyStatus) {
    defaultContentType = 'application/json; charset=utf-8';
    const json = JSON.stringify(result);
    if (json !== undefined) {
      knownByteLength = Buffer.byteLength(json, 'utf8');
      if (!dropBody) bodyPayload = json;
    }
  }

  const reqHeaders = req.headers;
  const hasPotentialBody =
    reqHeaders['transfer-encoding'] !== undefined ||
    (reqHeaders['content-length'] !== undefined &&
      reqHeaders['content-length'] !== '0' &&
      Number(reqHeaders['content-length']) !== 0);
  const closeConnection = effectiveStatus === 413 || (!req.complete && hasPotentialBody);
  if (closeConnection) {
    if (ctx._webRequest?.body && !ctx._webRequest.body.locked) {
      ctx._webRequest.body.cancel().catch(() => {});
    }
    try {
      if (!req.destroyed && !req.readableEnded) req.pause();
    } catch {
      // ignore
    }
  }

  let hasRouteHeaders = knownHasRouteHeaders;
  const routeHeaders = route?.headers;
  if (hasRouteHeaders === undefined) {
    hasRouteHeaders = false;
    if (routeHeaders) {
      for (const _ in routeHeaders) {
        hasRouteHeaders = true;
        break;
      }
    }
  }
  const stagedHeaders = ctx._responseHeaders;

  if (!hasRouteHeaders && stagedHeaders === null) {
    ctx._defaultSecurityHeaders = null;
    ctx._headersFinalized = true;
    if (res.writableEnded || res.destroyed) return effectiveStatus;

    try {
      if (effectiveStatus !== 200) res.statusCode = effectiveStatus;
      if (defaultContentType !== null) res.setHeader('content-type', defaultContentType);
      if (knownByteLength !== null && !isNullBodyStatus) res.setHeader('content-length', knownByteLength);
      if (ctx.requestId) res.setHeader('x-request-id', ctx.requestId);
      if (closeConnection) {
        res.setHeader('connection', 'close');
        scheduleSocketCloseAfterFlush(res);
      }
      if (
        dropBody ||
        bodyPayload === null ||
        (typeof bodyPayload === 'string' ? bodyPayload.length === 0 : bodyPayload.byteLength === 0)
      ) {
        res.end();
      } else {
        res.end(bodyPayload);
      }
    } catch (err) {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        try {
          res.statusCode = 200;
          if (typeof res.getHeaderNames === 'function') {
            const names = res.getHeaderNames();
            for (let i = 0; i < names.length; i++) {
              res.removeHeader(names[i]);
            }
          }
        } catch {
          // ignore header rollback errors
        }
      }
      if (!res.writableEnded && !res.destroyed) throw err;
    }
    return effectiveStatus;
  }

  /** @type {Record<string, any>} */
  const outHeaders = Object.create(null);
  if (hasRouteHeaders && routeHeaders) {
    for (const k in routeHeaders) {
      if (!Object.prototype.hasOwnProperty.call(routeHeaders, k)) continue;
      const lower = k.toLowerCase();
      if (lower === 'set-cookie') {
        const existing = outHeaders['set-cookie'];
        const incoming = routeHeaders[k];
        if (existing === undefined) {
          outHeaders['set-cookie'] = Array.isArray(incoming) ? [...incoming] : incoming;
        } else {
          const list = Array.isArray(existing) ? existing : [existing];
          if (Array.isArray(incoming)) list.push(...incoming);
          else list.push(incoming);
          outHeaders['set-cookie'] = list;
        }
        continue;
      }
      if (!(lower in outHeaders)) outHeaders[lower] = routeHeaders[k];
    }
  }
  if (stagedHeaders !== null) {
    const ctxCookies = typeof stagedHeaders.getSetCookie === 'function'
      ? stagedHeaders.getSetCookie()
      : [];
    stagedHeaders.forEach((v, k) => {
      const lower = k.toLowerCase();
      if (lower === 'set-cookie') return;
      if (lower === 'vary') {
        mergeVaryIntoObject(outHeaders, v);
        return;
      }
      outHeaders[lower] = v;
    });
    if (ctxCookies.length > 0) {
      const existingCookies = outHeaders['set-cookie'];
      if (existingCookies === undefined) {
        outHeaders['set-cookie'] = ctxCookies;
      } else if (Array.isArray(existingCookies)) {
        outHeaders['set-cookie'] = [...existingCookies, ...ctxCookies];
      } else {
        outHeaders['set-cookie'] = [String(existingCookies), ...ctxCookies];
      }
    }
    ctx._responseHeaders = null;
  }
  ctx._defaultSecurityHeaders = null;
  ctx._headersFinalized = true;

  if (defaultContentType !== null && !('content-type' in outHeaders)) {
    outHeaders['content-type'] = defaultContentType;
  }
  if (
    knownByteLength !== null &&
    !isNullBodyStatus &&
    !('content-length' in outHeaders) &&
    !('content-encoding' in outHeaders)
  ) {
    outHeaders['content-length'] = knownByteLength;
  }
  if (ctx.requestId && !('x-request-id' in outHeaders)) {
    outHeaders['x-request-id'] = ctx.requestId;
  }
  if (closeConnection) {
    outHeaders['connection'] = 'close';
  }

  if (
    typeof outHeaders['content-type'] === 'string' &&
    /^text\/event-stream\b/i.test(outHeaders['content-type']) &&
    adapter &&
    typeof adapter._trackEventStream === 'function'
  ) {
    if (!adapter._trackEventStream(res)) {
      return effectiveStatus;
    }
  }

  if (res.writableEnded || res.destroyed) return effectiveStatus;

  try {
    res.writeHead(effectiveStatus, outHeaders);
    if (closeConnection) scheduleSocketCloseAfterFlush(res);
    if (
      dropBody ||
      bodyPayload === null ||
      (typeof bodyPayload === 'string' ? bodyPayload.length === 0 : bodyPayload.byteLength === 0)
    ) {
      res.end();
    } else {
      res.end(bodyPayload);
    }
  } catch (err) {
    if (!res.headersSent && !res.writableEnded && !res.destroyed) {
      try {
        res.statusCode = 200;
        if (typeof res.getHeaderNames === 'function') {
          const names = res.getHeaderNames();
          for (let i = 0; i < names.length; i++) {
            res.removeHeader(names[i]);
          }
        }
      } catch {
        // ignore header rollback errors
      }
    }
    if (!res.writableEnded && !res.destroyed) throw err;
  }
  return effectiveStatus;
}

/**
 * Validate a `@Redirect()` target: a same-site path or an absolute http(s) URL, with no control
 * characters (header injection) and no scheme-relative or script URL.
 * @param {unknown} target
 * @returns {string}
 */
function assertSafeRedirectTarget(target) {
  if (typeof target !== 'string' || target === '' || /[\x00-\x1f\x7f]/.test(target)) {
    throw new TypeError('@Redirect() needs a URL: pass one to the decorator or return { url } from the handler.');
  }
  const isPath = target.startsWith('/') && !target.startsWith('//') && !target.startsWith('/\\');
  if (!isPath && !/^https?:\/\/[^\s/]/i.test(target)) {
    throw new TypeError(`@Redirect() target must be a site-relative path or an absolute http(s) URL, got "${target.slice(0, 80)}".`);
  }
  return target;
}

/** @param {unknown} status @returns {number} */
function assertRedirectStatus(status) {
  const code = status === undefined || status === null ? 302 : status;
  if (!Number.isInteger(code) || /** @type {number} */ (code) < 300 || /** @type {number} */ (code) > 399) {
    throw new RangeError(`@Redirect() status must be a 3xx code, got ${String(status)}.`);
  }
  return /** @type {number} */ (code);
}

/**
 * Full Request Execution Pipeline engine powering both live adapters and socketless `app.fetch()`.
 */
export class RequestPipeline {
  /**
   * @param {{
   *   container: import('./module.js').ModuleContainer,
   *   routeRegistry: import('./controller.js').RouteRegistry,
   *   logger: import('./logger.js').Logger,
   *   exposeInternalErrors?: boolean,
   *   accessLog?: boolean,
   *   bodyOptions?: Parameters<typeof parseRequestBody>[1],
   *   errorFormat?: 'problem' | 'nest',
   *   postStatus?: number,
   *   trustProxy?: boolean | number | ((ip: string, hopIndex: number) => boolean),
   *   parseBodyBeforeGuards?: boolean,
   * }} options
   */
  constructor(options) {
    this.errorFormat = normalizeErrorFormat(options.errorFormat);
    if (options.postStatus !== undefined && !(Number.isInteger(options.postStatus) && options.postStatus >= 200 && options.postStatus <= 299)) {
      throw new RangeError(`Invalid postStatus ${String(options.postStatus)}: expected a 2xx status code such as 201.`);
    }
    /** Default status of a successful POST that sets none itself (opt-in; unset keeps 200). */
    this.postStatus = options.postStatus ?? null;
    /** Proxy trust used to derive `ctx.ip` from `X-Forwarded-For` (off by default). */
    this.trustProxy = options.trustProxy || false;
    this.parseBodyBeforeGuards = Boolean(options.parseBodyBeforeGuards);
    this.container = options.container;
    this.routeRegistry = options.routeRegistry;
    this.logger = options.logger;
    this.exposeInternalErrors = Boolean(options.exposeInternalErrors);
    this.accessLog = options.accessLog !== false;
    this.bodyOptions = options.bodyOptions || {};

    /** @type {Array<{ fn: Function, path?: any, exclude?: any, close?: (() => any) | null }>} */
    this.middlewares = [];
    this._hasScopedMiddlewares = false;
    /** @type {any[]} */
    this.globalGuards = [];
    /** @type {any[]} */
    this.globalInterceptors = [];
    /** @type {any[]} */
    this.globalPipes = [];
    /** @type {any[]} */
    this.globalFilters = [];
    this.defaultFilter = new DefaultExceptionFilter({
      exposeInternalErrors: this.exposeInternalErrors,
      errorFormat: this.errorFormat,
    });
  }

  /**
   * Register middleware globally or scoped to path/exclude patterns (`URLPattern` / string / RegExp).
   * @param {Function | { use: Function, path?: any, exclude?: any }} middleware
   * @param {{ path?: any, exclude?: any }} [opts]
   */
  useMiddleware(middleware, opts = {}) {
    const closeHook =
      typeof (/** @type {any} */ (middleware))?.[MIDDLEWARE_CLOSE] === 'function'
        ? /** @type {any} */ (middleware)[MIDDLEWARE_CLOSE]
        : null;
    if (typeof middleware === 'function') {
      if (opts.path || opts.exclude) this._hasScopedMiddlewares = true;
      this.middlewares.push({ fn: middleware, path: opts.path, exclude: opts.exclude, close: closeHook });
      return;
    }
    if (middleware && typeof middleware === 'object' && typeof middleware.use === 'function') {
      const path = opts.path ?? middleware.path;
      const exclude = opts.exclude ?? middleware.exclude;
      if (path || exclude) this._hasScopedMiddlewares = true;
      this.middlewares.push({
        fn: (ctx, next) => middleware.use(ctx, next),
        path,
        exclude,
        close: closeHook,
      });
      return;
    }
    throw new TypeError('use() expects a middleware function `(ctx, next) => ...` or `{ use(ctx, next) }`.');
  }

  /**
   * Resolve the ordered list of middlewares active for `pathname`, skipping path analysis
   * and array filtering when no middleware declares `path` or `exclude`.
   * @param {string} pathname
   */
  _resolveActiveMiddlewares(pathname) {
    if (!this._hasScopedMiddlewares) {
      return this.middlewares;
    }
    const pathInfo = analyzeMiddlewarePathname(pathname);
    return this.middlewares.filter((mw) => {
      if (mw.path) {
        const matchesPath =
          !pathInfo.decodeOk ||
          matchPathPattern(mw.path, pathInfo.raw) ||
          matchPathPattern(mw.path, /** @type {string} */ (pathInfo.decoded)) ||
          matchPathPattern(mw.path, /** @type {string} */ (pathInfo.normalizedDecoded));
        if (!matchesPath) return false;
      }
      if (mw.exclude) {
        const matchesExclude =
          pathInfo.safeForExclude &&
          matchPathPattern(mw.exclude, pathInfo.raw, { exactRoot: true }) &&
          matchPathPattern(mw.exclude, /** @type {string} */ (pathInfo.decoded), { exactRoot: true }) &&
          matchPathPattern(mw.exclude, /** @type {string} */ (pathInfo.normalizedDecoded), { exactRoot: true });
        if (matchesExclude) return false;
      }
      return true;
    });
  }

  /**
   * Invoke cleanup hooks registered by internally-owned middleware resources (e.g. `rateLimit()` stores).
   */
  async close() {
    /** @type {Set<Function>} */
    const closed = new Set();
    for (let i = this.middlewares.length - 1; i >= 0; i--) {
      const hook = this.middlewares[i].close;
      if (typeof hook === 'function' && !closed.has(hook)) {
        closed.add(hook);
        try {
          await hook();
        } catch (err) {
          this.logger.error('Error closing middleware resource during shutdown', { err });
        }
      }
    }
  }

  /**
   * Execute a live Node HTTP/1.1 request directly through the pipeline without eagerly
   * constructing Web `Request`, `URL`, `Headers`, `AbortController`, or `Response`/`ReadableStream`
   * objects on the fast path, while lazily materializing any Web primitive if accessed.
   * Always decrements `adapter._finishInFlight()` on completion.
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {string} protocol
   * @param {any} adapter
   */
  _handleNodeHttp(req, res, protocol, adapter) {
    let dispatched = false;
    /** @type {ExecutionContext | null} */
    let ctx = null;
    try {
      const reqMeta = parseNodeHttpRequestMeta(req, protocol);

      const startTime = performance.now();
      const rawReqId = req.headers['x-request-id'];
      const requestId = rawReqId === undefined
        ? crypto.randomUUID()
        : sanitizeRequestId(Array.isArray(rawReqId) ? rawReqId[0] : rawReqId);
      const rawTraceId = req.headers['x-trace-id'] || req.headers['traceparent'];
      const traceId = rawTraceId === undefined
        ? undefined
        : sanitizeTraceId(Array.isArray(rawTraceId) ? rawTraceId[0] : rawTraceId);

      const socketIp = req.socket?.remoteAddress || '127.0.0.1';

      /** @type {Record<string, any>} */
      let query;
      /** @type {any} */
      let queryError = null;
      if (reqMeta.rawSearch === '') {
        query = {};
      } else {
        try {
          query = parseRawQueryFast(reqMeta.rawSearch);
        } catch (err) {
          query = {};
          queryError = err;
        }
      }

      ctx = ExecutionContext._fromNode(req, res, reqMeta, requestId, traceId, socketIp, query, this.bodyOptions);
      ctx.routeRegistry = this.routeRegistry;
      const activeCtx = ctx;

      const useLazyAls = this.container.requestContext.run === RequestContext.prototype.run;
      if (useLazyAls) {
        const alsState = new LazyAlsContext(requestId, traceId, startTime, reqMeta.method, reqMeta.pathname, activeCtx);
        requestContextStorage.run(alsState, () => {
          dispatched = true;
          return this._runNodePipeline(activeCtx, req, res, adapter, queryError, startTime, alsState);
        });
        return;
      }

      this.container.requestContext.run(
        {
          requestId,
          traceId,
          signal: activeCtx.signal,
          startTime,
          method: reqMeta.method,
          pathname: reqMeta.pathname,
        },
        () => {
          dispatched = true;
          return this._runNodePipeline(activeCtx, req, res, adapter, queryError, startTime, null);
        }
      );
    } catch (err) {
      if (!dispatched) {
        if (ctx !== null) {
          try {
            ctx._cleanupNodeListeners();
          } catch {
            // ignore cleanup failure
          }
        }
        writeNodeProtocolError(err, req, res);
        adapter._finishInFlight();
      } else {
        try {
          this.logger?.error('Error in requestContext.run after pipeline dispatch', { err });
        } catch {
          // ignore logger failure
        }
      }
    }
  }

  /**
   * Write a Web `Response` out onto a Node `ServerResponse` with C-1 unread-body closing and SSE tracking.
   * @param {Response} webResponse
   * @param {ExecutionContext} ctx
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {any} adapter
   */
  async _sendNodeWebResponse(webResponse, ctx, req, res, adapter) {
    const hasPotentialBody =
      req.headers['transfer-encoding'] !== undefined ||
      (req.headers['content-length'] !== undefined &&
        req.headers['content-length'] !== '0' &&
        Number(req.headers['content-length']) !== 0);
    const closeConnection = webResponse.status === 413 || (!req.complete && hasPotentialBody);
    if (closeConnection) {
      if (ctx._webRequest?.body && !ctx._webRequest.body.locked) {
        await ctx._webRequest.body.cancel().catch(() => {});
      }
      try {
        if (!req.destroyed && !req.readableEnded) req.pause();
      } catch {
        // ignore
      }
    }
    const ct = webResponse.headers.get('content-type');
    if (ct && /^text\/event-stream\b/i.test(ct) && adapter && typeof adapter._trackEventStream === 'function') {
      if (!adapter._trackEventStream(res)) {
        if (webResponse.body) webResponse.body.cancel().catch(() => {});
        return;
      }
    }
    await writeWebResponseToNode(webResponse, res, { closeConnection });
  }

  /**
   * Internal async execution body for `_handleNodeHttp` running inside RequestContext ALS.
   * @param {ExecutionContext} ctx
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {any} adapter
   * @param {any} queryError
   * @param {number} startTime
   * @param {LazyAlsContext | null} alsState
   */
  async _runNodePipeline(ctx, req, res, adapter, queryError, startTime, alsState) {
    let status = 500;
    try {
      /** @type {any} */
      let ipError = null;
      if (this.trustProxy) {
        try {
          const rawXff = req.headers['x-forwarded-for'];
          ctx.ip = resolveClientIp(ctx.ip, Array.isArray(rawXff) ? rawXff.join(', ') : rawXff, this.trustProxy);
        } catch (err) {
          ipError = err;
        }
      }

      if (ipError !== null) {
        const errResult = await this._runExceptionFilters(ipError, ctx, ctx.pathname, ctx.requestId);
        const response = errResult instanceof Response
          ? this._finalizeResponseHeaders(errResult, ctx)
          : normalizeToResponse(errResult, ctx, ctx.route, ctx.method === 'HEAD');
        status = response.status;
        await this._sendNodeWebResponse(response, ctx, req, res, adapter);
      } else if (this.middlewares.length === 0) {
        try {
          if (queryError !== null) {
            throw queryError;
          }
          // Single-async flat fast path when no global guards/interceptors/pipes/parseBodyBeforeGuards
          if (
            this.globalGuards.length === 0 &&
            this.globalInterceptors.length === 0 &&
            this.globalPipes.length === 0 &&
            !this.parseBodyBeforeGuards
          ) {
            const match = this.routeRegistry.router.match(ctx.method, ctx.pathname);
            if (!match.matched) {
              if (match.status === 400) {
                throw new BadRequestException(match.message || 'Malformed percent-encoding in URL path');
              }
              if (match.status === 405) {
                throw new MethodNotAllowedException(
                  `Method ${ctx.method} not allowed for ${ctx.pathname}`,
                  match.allowedMethods
                );
              }
              throw new NotFoundException(`Cannot ${ctx.method} ${ctx.pathname}`);
            }
            const route = match.route;
            const flags = getRouteFastFlags(route);
            if (flags.isFastPipeline) {
              ctx.route = route;
              ctx._params = match.params;
              ctx._meta = route.meta || null;
              const m = ctx.method;
              if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') {
                ctx._bodyParsed = true;
              } else {
                ctx.body = await parseNodeRequestBody(ctx, this.bodyOptions);
                ctx._bodyParsed = true;
              }
              const raw = route.handler(ctx);
              const handlerResult =
                raw !== null && raw !== undefined && typeof raw.then === 'function' ? await raw : raw;
              if (
                !(handlerResult instanceof Response) &&
                this.postStatus !== null &&
                m === 'POST' &&
                ctx.status === null &&
                !route.hasExplicitStatus
              ) {
                ctx.status = this.postStatus;
              }
              const directStatus = writeDirectNodeResult(
                handlerResult,
                ctx,
                route,
                match.isHeadFallback,
                req,
                res,
                adapter,
                flags.hasRouteHeaders
              );
              if (directStatus !== -1) {
                status = directStatus;
              } else {
                const response = normalizeToResponse(handlerResult, ctx, route, match.isHeadFallback);
                status = response.status;
                await this._sendNodeWebResponse(response, ctx, req, res, adapter);
              }
            } else {
              const { handlerResult, route: matchedRoute, isHeadFallback } = await this._executeRouteCore(ctx, match);
              const directStatus = writeDirectNodeResult(
                handlerResult,
                ctx,
                matchedRoute,
                isHeadFallback,
                req,
                res,
                adapter,
                flags.hasRouteHeaders
              );
              if (directStatus !== -1) {
                status = directStatus;
              } else {
                const response = normalizeToResponse(handlerResult, ctx, matchedRoute, isHeadFallback);
                status = response.status;
                await this._sendNodeWebResponse(response, ctx, req, res, adapter);
              }
            }
          } else {
            const { handlerResult, route, isHeadFallback } = await this._executeRouteCore(ctx);
            const directStatus = writeDirectNodeResult(handlerResult, ctx, route, isHeadFallback, req, res, adapter);
            if (directStatus !== -1) {
              status = directStatus;
            } else {
              const response = normalizeToResponse(handlerResult, ctx, route, isHeadFallback);
              status = response.status;
              await this._sendNodeWebResponse(response, ctx, req, res, adapter);
            }
          }
        } catch (err) {
          const errResult = await this._runExceptionFilters(err, ctx, ctx.pathname, ctx.requestId);
          const response = errResult instanceof Response
            ? this._finalizeResponseHeaders(errResult, ctx)
            : normalizeToResponse(errResult, ctx, ctx.route, ctx.method === 'HEAD');
          status = response.status;
          await this._sendNodeWebResponse(response, ctx, req, res, adapter);
        }
      } else {
        /** @type {Response} */
        let response;
        try {
          const activeMiddlewares = this._resolveActiveMiddlewares(ctx.pathname);
          let mwIndex = -1;
          const dispatchMiddleware = async (i) => {
            if (i <= mwIndex) {
              throw new Error('Middleware called next() multiple times.');
            }
            mwIndex = i;
            try {
              if (i < activeMiddlewares.length) {
                return await activeMiddlewares[i].fn(ctx, () => dispatchMiddleware(i + 1));
              }
              if (queryError !== null) {
                throw queryError;
              }
              return await this._executeRoutePipeline(ctx);
            } catch (err) {
              return this._runExceptionFilters(err, ctx, ctx.pathname, ctx.requestId);
            }
          };

          const rawResult = await dispatchMiddleware(0);
          response = rawResult instanceof Response
            ? this._finalizeResponseHeaders(rawResult, ctx)
            : normalizeToResponse(rawResult, ctx, ctx.route, ctx.method === 'HEAD');
        } catch (err) {
          const errResult = await this._runExceptionFilters(err, ctx, ctx.pathname, ctx.requestId);
          response = errResult instanceof Response
            ? this._finalizeResponseHeaders(errResult, ctx)
            : normalizeToResponse(errResult, ctx, ctx.route, ctx.method === 'HEAD');
        }
        status = response.status;
        await this._sendNodeWebResponse(response, ctx, req, res, adapter);
      }

      const publishMetrics = httpRequestChannel.hasSubscribers;
      if (publishMetrics || this.accessLog) {
        const durationMs = performance.now() - startTime;
        if (publishMetrics) {
          httpRequestChannel.publish({
            method: ctx.method,
            pathname: ctx.pathname,
            route: ctx.route?.fullPath || null,
            status,
            durationMs,
            requestId: ctx.requestId,
            traceId: ctx.traceId,
          });
        }
        if (this.accessLog) {
          this.logger.http({
            method: ctx.method,
            path: ctx.pathname,
            status,
            durationMs,
            requestId: ctx.requestId,
          });
        }
      }
    } catch (fatalErr) {
      if (ctx._webRequest?.body && !ctx._webRequest.body.locked) {
        await ctx._webRequest.body.cancel().catch(() => {});
      }
      writeNodeProtocolError(fatalErr, req, res);
    } finally {
      ctx._cleanupNodeListeners();
      if (alsState !== null) {
        if (ctx._signal !== null) alsState._signal = ctx._signal;
        alsState._ctx = null;
      }
      adapter._finishInFlight();
    }
  }

  /**
   * Execute a Web `Request` through the complete pipeline and return a Web `Response`.
   * @param {Request} request
   * @param {{ ip?: string, rawUrl?: string }} [transportMeta]
   * @returns {Promise<Response>}
   */
  async handle(request, transportMeta = {}) {
    if (
      transportMeta &&
      typeof (/** @type {any} */ (transportMeta))[NODE_PIPELINE_HANDSHAKE] === 'function' &&
      this.handle === RequestPipeline.prototype.handle
    ) {
      (/** @type {any} */ (transportMeta))[NODE_PIPELINE_HANDSHAKE](this);
    }

    const startTime = performance.now();
    const requestId = sanitizeRequestId(request.headers.get('x-request-id'));
    const traceId = sanitizeTraceId(request.headers.get('x-trace-id') || request.headers.get('traceparent'));

    let url;
    try {
      url = new URL(request.url, 'http://nulweld.local');
    } catch {
      return exceptionToResponse(new BadRequestException('Invalid request URL'), {
        requestId,
        exposeInternalErrors: this.exposeInternalErrors,
        errorFormat: this.errorFormat,
      });
    }

    const signal = request.signal || new AbortController().signal;

    const executeInContext = async () => {
      const cookieHeader = request.headers.get('cookie');
      const cookies = cookieHeader ? parseCookies(cookieHeader) : Object.create(null);
      const ctx = new ExecutionContext({
        request,
        url,
        rawUrl: transportMeta.rawUrl,
        requestId,
        traceId,
        signal,
        ip: transportMeta.ip,
        query: {},
        cookies,
        bodyOptions: this.bodyOptions,
      });
      ctx.routeRegistry = this.routeRegistry;
      /** @type {Response} */
      let response;

      try {
        if (this.trustProxy) {
          ctx.ip = resolveClientIp(transportMeta.ip, request.headers.get('x-forwarded-for'), this.trustProxy);
        }
        // Parse query string safely; defer throwing query-validation errors (e.g. prototype-pollution keys)
        // until inside the middleware onion so outer `securityHeaders()` / `cors()` still apply to 400 responses.
        /** @type {any} */
        let queryError = null;
        if (url.search && url.search.length > 1) {
          try {
            ctx.query = parseRawQueryFast(url.search.slice(1));
          } catch (err) {
            queryError = err;
          }
        }

        if (this.middlewares.length === 0) {
          if (queryError) {
            throw queryError;
          }
          const rawResult = await this._executeRoutePipeline(ctx);
          response = rawResult instanceof Response
            ? this._finalizeResponseHeaders(rawResult, ctx)
            : normalizeToResponse(rawResult, ctx, ctx.route, ctx.method === 'HEAD');
        } else {
          const activeMiddlewares = this._resolveActiveMiddlewares(url.pathname);
          let mwIndex = -1;
          const dispatchMiddleware = async (i) => {
            if (i <= mwIndex) {
              throw new Error('Middleware called next() multiple times.');
            }
            mwIndex = i;
            try {
              if (i < activeMiddlewares.length) {
                return await activeMiddlewares[i].fn(ctx, () => dispatchMiddleware(i + 1));
              }
              if (queryError) {
                throw queryError;
              }
              return await this._executeRoutePipeline(ctx);
            } catch (err) {
              return this._runExceptionFilters(err, ctx, url.pathname, requestId);
            }
          };

          const rawResult = await dispatchMiddleware(0);
          response = rawResult instanceof Response
            ? this._finalizeResponseHeaders(rawResult, ctx)
            : normalizeToResponse(rawResult, ctx, ctx.route, ctx.method === 'HEAD');
        }
      } catch (err) {
        const errResult = await this._runExceptionFilters(err, ctx, url.pathname, requestId);
        response = errResult instanceof Response
          ? this._finalizeResponseHeaders(errResult, ctx)
          : normalizeToResponse(errResult, ctx, ctx.route, ctx.method === 'HEAD');
      }

      const publishMetrics = httpRequestChannel.hasSubscribers;
      if (publishMetrics || this.accessLog) {
        const durationMs = performance.now() - startTime;
        if (publishMetrics) {
          httpRequestChannel.publish({
            method: request.method,
            pathname: url.pathname,
            route: ctx.route?.fullPath || null,
            status: response.status,
            durationMs,
            requestId,
            traceId,
          });
        }
        if (this.accessLog) {
          this.logger.http({
            method: request.method,
            path: url.pathname,
            status: response.status,
            durationMs,
            requestId,
          });
        }
      }
      return response;
    };

    if (this.container.requestContext.run === RequestContext.prototype.run) {
      const alsState = new LazyAlsContext(requestId, traceId, startTime, request.method, url.pathname, null, signal);
      return await requestContextStorage.run(alsState, executeInContext);
    }

    return await this.container.requestContext.run(
      {
        requestId,
        traceId,
        signal,
        startTime,
        method: request.method,
        pathname: url.pathname,
      },
      executeInContext
    );
  }

  /**
   * Run ordered global + route guards (failing CLOSED on invalid/falsy guard results).
   * @param {ExecutionContext} ctx
   * @param {any} route
   */
  async _runGuards(ctx, route) {
    const gGuards = this.globalGuards;
    for (let i = 0; i < gGuards.length; i++) {
      await this._runSingleGuard(gGuards[i], ctx, route.moduleNode, true);
    }
    const rGuards = route.guards;
    if (rGuards && rGuards.length > 0) {
      for (let i = 0; i < rGuards.length; i++) {
        await this._runSingleGuard(rGuards[i], ctx, route.moduleNode, false);
      }
    }
  }

  /**
   * @param {any} rawGuard
   * @param {ExecutionContext} ctx
   * @param {any} moduleNode
   * @param {boolean} [isGlobal]
   */
  async _runSingleGuard(rawGuard, ctx, moduleNode, isGlobal = false) {
    const guard = await this.container.resolvePipelineComponentAsync(rawGuard, moduleNode, { isGlobal });
    if (!guard) {
      throw new ForbiddenException('Invalid guard configuration');
    }
    let allowed;
    if (typeof guard.canActivate === 'function') {
      allowed = await guard.canActivate(ctx);
    } else if (typeof guard === 'function') {
      allowed = await guard(ctx);
    } else {
      throw new ForbiddenException('Invalid guard: must implement canActivate(ctx) or be a function');
    }
    if (!allowed) {
      throw new ForbiddenException('Forbidden resource');
    }
  }

  /**
   * Parse request body lazily (using direct Node fast path when possible), run pipes/schemas/param bindings,
   * and invoke the route handler.
   * @param {ExecutionContext} ctx
   * @param {any} route
   */
  async _invokeRouteHandler(ctx, route) {
    if (!ctx._bodyParsed) {
      const m = ctx.method;
      if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') {
        ctx._bodyParsed = true;
      } else if (ctx._nodeReq !== null && ctx._webRequest === null) {
        ctx.body = await parseNodeRequestBody(ctx, this.bodyOptions);
        ctx._bodyParsed = true;
      } else {
        ctx.body = await parseRequestBody(ctx.request, this.bodyOptions);
        ctx._bodyParsed = true;
      }
    }

    const gPipes = this.globalPipes;
    const rPipes = route.pipes;
    const hasPipes = gPipes.length > 0 || (rPipes && rPipes.length > 0);
    const schemas = route.schemas;
    const hasRouteSchemas = Boolean(schemas && (schemas.params || schemas.query || schemas.headers || schemas.body));
    const hasParamBindings = Array.isArray(route.paramBindings) && route.paramBindings.length > 0;

    // Fast path: plain functional route with no pipes, schemas, or decorated param bindings
    if (!hasPipes && !hasRouteSchemas && !hasParamBindings) {
      return route.handler(ctx);
    }

    const globalPipeCount = gPipes.length;
    const routePipes = hasPipes
      ? (globalPipeCount === 0 ? rPipes : (!rPipes || rPipes.length === 0 ? gPipes : [...gPipes, ...rPipes]))
      : [];
    const resolvePipeEntry = async (pipe, isGlobal) => (
      pipe &&
      typeof pipe.safeParse !== 'function' &&
      pipe['~standard']?.version !== 1 &&
      !isDtoClass(pipe)
    )
      ? this.container.resolvePipelineComponentAsync(pipe, route.moduleNode, { isGlobal })
      : null;
    const resolvedRoutePipes = [];
    for (let i = 0; i < routePipes.length; i++) {
      resolvedRoutePipes.push(await resolvePipeEntry(routePipes[i], i < globalPipeCount));
    }

    // Compute effective ValidationPipe options (global -> controller -> route -> whole-target param binding)
    // before running route-level schema validation so stricter binding-level `forbidNonWhitelisted: true`
    // runs on the original unstripped input rather than after a looser global strip pass.
    const getRouteSchemaValidationOptions = async (bindingType, targetSchema) => {
      const combinedResolved = [...resolvedRoutePipes];
      if (hasParamBindings) {
        for (const b of route.paramBindings) {
          if (b && b.type === bindingType && !b.data && Array.isArray(b.pipes)) {
            for (const p of b.pipes) {
              combinedResolved.push(await resolvePipeEntry(p, false));
            }
          }
        }
      }
      return mergeValidationPipeOptionsForTarget(combinedResolved, targetSchema);
    };

    // Validate route-level schemas (`defineController` style)
    /** @type {Set<any> | null} */
    let alreadyValidatedSchemas = null;
    if (hasRouteSchemas) {
      alreadyValidatedSchemas = new Set();
      if (schemas.params) {
        const opts = await getRouteSchemaValidationOptions('param', schemas.params);
        ctx.params = await validateWithSchema(schemas.params, ctx.params, 'params', opts);
        alreadyValidatedSchemas.add(schemas.params);
      }
      if (schemas.query) {
        const opts = await getRouteSchemaValidationOptions('query', schemas.query);
        ctx.query = await validateWithSchema(schemas.query, ctx.query, 'query', opts);
        alreadyValidatedSchemas.add(schemas.query);
      }
      if (schemas.headers) {
        const opts = await getRouteSchemaValidationOptions('headers', schemas.headers);
        ctx.headers = await validateWithSchema(schemas.headers, ctx.headers, 'headers', opts);
        alreadyValidatedSchemas.add(schemas.headers);
      }
      if (schemas.body) {
        const opts = await getRouteSchemaValidationOptions('body', schemas.body);
        ctx.body = await validateWithSchema(schemas.body, ctx.body, 'body', opts);
        alreadyValidatedSchemas.add(schemas.body);
      }
    }

    // Resolve decorated parameter bindings (`@Param`, `@Query`, `@Body`, `@Headers`, `@Req`, `@Ctx`)
    if (hasParamBindings) {
      const bindings = route.paramBindings;
      let maxIndex = 0;
      for (let i = 0; i < bindings.length; i++) {
        if (bindings[i].index > maxIndex) maxIndex = bindings[i].index;
      }
      const args = new Array(maxIndex + 1).fill(undefined);

      for (let bi = 0; bi < bindings.length; bi++) {
        const binding = bindings[bi];
        let val;
        switch (binding.type) {
          case 'param':
            val = binding.data
              ? (ctx.params && Object.prototype.hasOwnProperty.call(ctx.params, binding.data) ? ctx.params[binding.data] : undefined)
              : ctx.params;
            break;
          case 'query':
            val = binding.data
              ? (ctx.query && Object.prototype.hasOwnProperty.call(ctx.query, binding.data) ? ctx.query[binding.data] : undefined)
              : ctx.query;
            break;
          case 'body':
            val = binding.data
              ? (ctx.body && typeof ctx.body === 'object' && Object.prototype.hasOwnProperty.call(ctx.body, binding.data) ? ctx.body[binding.data] : undefined)
              : ctx.body;
            break;
          case 'headers': {
            const headerKey = binding.data ? String(binding.data).toLowerCase() : '';
            val = binding.data
              ? (ctx.headers && Object.prototype.hasOwnProperty.call(ctx.headers, headerKey) ? ctx.headers[headerKey] : undefined)
              : ctx.headers;
            break;
          }
          case 'req':
            val = ctx.request;
            break;
          case 'ctx':
            val = ctx;
            break;
          case 'custom':
            val = typeof binding.factory === 'function' ? await binding.factory(binding.data, ctx) : undefined;
            break;
          default:
            val = undefined;
        }

        const bindingPipes = binding.pipes;
        const hasAnyBindingPipes = routePipes.length > 0 || (bindingPipes && bindingPipes.length > 0);
        if (binding.type !== 'req' && binding.type !== 'ctx' && hasAnyBindingPipes) {
          const pipeDtoOrSchema = (bindingPipes || []).find(isDirectValidationTarget);
          const routeSchemaKey = binding.type === 'param' ? 'params' : binding.type;
          const routeTypeSchema = !binding.data ? schemas?.[routeSchemaKey] : null;
          const resolvedSchema = binding.schema || pipeDtoOrSchema || routeTypeSchema || undefined;
          const resolvedMetatype = binding.metatype || (isDtoClass(resolvedSchema) ? resolvedSchema : undefined);
          const pipeMeta = {
            type: binding.type,
            data: binding.data,
            schema: resolvedSchema,
            metatype: resolvedMetatype,
          };
          const defaultValidationTarget =
            pipeMeta.schema || (isDtoClass(pipeMeta.metatype) ? pipeMeta.metatype : null);
          const pipesToRun = bindingPipes && bindingPipes.length > 0
            ? (routePipes.length > 0 ? [...routePipes, ...bindingPipes] : bindingPipes)
            : routePipes;
          const resolvedBindingPipes = [...resolvedRoutePipes];
          if (bindingPipes && bindingPipes.length > 0) {
            for (let k = 0; k < bindingPipes.length; k++) {
              resolvedBindingPipes.push(await resolvePipeEntry(bindingPipes[k], false));
            }
          }
          /** @type {Set<any>} */
          const validatedTargets = alreadyValidatedSchemas ? new Set(alreadyValidatedSchemas) : new Set();
          for (let i = 0; i < pipesToRun.length; i++) {
            const pipe = pipesToRun[i];
            if (validatedTargets.has(pipe)) continue;
            const resolvedPipe = resolvedBindingPipes[i];
            if (resolvedPipe instanceof ValidationPipe) {
              const usedTarget = resolvedPipe.schema || defaultValidationTarget;
              if (!usedTarget) continue;
              if (validatedTargets.has(usedTarget)) continue;
              if (
                resolvedPipe.transform === ValidationPipe.prototype.transform &&
                hasLaterCustomValidationPipeForTarget(resolvedBindingPipes, i, usedTarget, defaultValidationTarget)
              ) {
                continue;
              }
              const mergedOpts = mergeValidationPipeOptionsForTarget(resolvedBindingPipes, usedTarget);
              if (resolvedPipe.transform === ValidationPipe.prototype.transform) {
                val = await validateWithSchema(usedTarget, val, pipeMeta.data || pipeMeta.type || 'input', mergedOpts);
              } else {
                val = await resolvedPipe.transform(val, pipeMeta);
              }
              validatedTargets.add(usedTarget);
              continue;
            }
            if (isDirectValidationTarget(pipe)) {
              if (hasLaterCustomValidationPipeForTarget(resolvedBindingPipes, i, pipe, defaultValidationTarget)) {
                continue;
              }
              const mergedOpts = mergeValidationPipeOptionsForTarget(resolvedBindingPipes, pipe);
              val = await validateWithSchema(pipe, val, pipeMeta.data || pipeMeta.type || 'input', mergedOpts);
              validatedTargets.add(pipe);
              continue;
            }
            if (resolvedPipe && typeof resolvedPipe.transform === 'function') {
              val = await resolvedPipe.transform(val, pipeMeta);
            } else if (typeof resolvedPipe === 'function') {
              val = await resolvedPipe(val, pipeMeta);
            } else {
              val = await applyPipe(pipe, val, pipeMeta, this.container, route.moduleNode, i < globalPipeCount);
            }
          }
        }
        args[binding.index] = val;
      }

      return route.handler(ctx, args);
    }

    // For `defineController` handlers, apply any explicit route/global pipes to body when present
    // without double-validating `route.schemas.body` (which already validated & transformed `ctx.body`).
    if (routePipes.length > 0 && ctx.body !== undefined) {
      const pipeBodyTarget = routePipes.find(isDirectValidationTarget);
      const bodySchema = schemas?.body || pipeBodyTarget || undefined;
      const bodyMeta = {
        type: 'body',
        schema: bodySchema,
        metatype: isDtoClass(bodySchema) ? bodySchema : undefined,
      };
      const defaultBodyTarget =
        bodyMeta.schema || (isDtoClass(bodyMeta.metatype) ? bodyMeta.metatype : null);
      /** @type {Set<any>} */
      const validatedBodyTargets = alreadyValidatedSchemas ? new Set(alreadyValidatedSchemas) : new Set();
      for (let i = 0; i < routePipes.length; i++) {
        const pipe = routePipes[i];
        if (validatedBodyTargets.has(pipe)) continue;
        const resolvedPipe = resolvedRoutePipes[i];
        if (resolvedPipe instanceof ValidationPipe) {
          const usedTarget = resolvedPipe.schema || defaultBodyTarget;
          if (!usedTarget) continue;
          if (validatedBodyTargets.has(usedTarget)) continue;
          if (
            resolvedPipe.transform === ValidationPipe.prototype.transform &&
            hasLaterCustomValidationPipeForTarget(resolvedRoutePipes, i, usedTarget, defaultBodyTarget)
          ) {
            continue;
          }
          const mergedOpts = mergeValidationPipeOptionsForTarget(resolvedRoutePipes, usedTarget);
          if (resolvedPipe.transform === ValidationPipe.prototype.transform) {
            ctx.body = await validateWithSchema(usedTarget, ctx.body, 'body', mergedOpts);
          } else {
            ctx.body = await resolvedPipe.transform(ctx.body, bodyMeta);
          }
          validatedBodyTargets.add(usedTarget);
          continue;
        }
        if (isDirectValidationTarget(pipe)) {
          if (hasLaterCustomValidationPipeForTarget(resolvedRoutePipes, i, pipe, defaultBodyTarget)) {
            continue;
          }
          const mergedOpts = mergeValidationPipeOptionsForTarget(resolvedRoutePipes, pipe);
          ctx.body = await validateWithSchema(pipe, ctx.body, 'body', mergedOpts);
          validatedBodyTargets.add(pipe);
          continue;
        }
        if (resolvedPipe && typeof resolvedPipe.transform === 'function') {
          ctx.body = await resolvedPipe.transform(ctx.body, bodyMeta);
        } else if (typeof resolvedPipe === 'function') {
          ctx.body = await resolvedPipe(ctx.body, bodyMeta);
        } else {
          ctx.body = await applyPipe(pipe, ctx.body, bodyMeta, this.container, route.moduleNode, i < globalPipeCount);
        }
      }
    }

    return route.handler(ctx);
  }

  /**
   * Core route execution shared by `_handleNodeHttp` and `_executeRoutePipeline`:
   * Route Match -> rawBody -> Guards -> RBAC -> Interceptors -> Pipes -> Handler -> Redirect/postStatus.
   * Throws on 404/405/guard/pipe/handler errors (caller runs exception filters).
   * @param {ExecutionContext} ctx
   * @param {any} [preMatched]
   * @returns {Promise<{ handlerResult: any, route: any, isHeadFallback: boolean }>}
   */
  async _executeRouteCore(ctx, preMatched = undefined) {
    const match = preMatched || this.routeRegistry.router.match(ctx.method, ctx.pathname);
    if (!match.matched) {
      if (match.status === 400) {
        throw new BadRequestException(match.message || 'Malformed percent-encoding in URL path');
      }
      if (match.status === 405) {
        throw new MethodNotAllowedException(
          `Method ${ctx.method} not allowed for ${ctx.pathname}`,
          match.allowedMethods
        );
      }
      throw new NotFoundException(`Cannot ${ctx.method} ${ctx.pathname}`);
    }

    const { route, params, isHeadFallback } = match;
    ctx.route = route;
    ctx.params = params;
    ctx.meta = route.meta || {};

    // 0. Opt-in raw body capture (HMAC / webhook signatures): bytes are read once, bounded, BEFORE guards,
    // exposed as `ctx.rawBody` (Buffer), and preserved so normal body parsing still works.
    const rawBodyOpt = ctx.meta[ROUTE_META_KEYS.RAW_BODY];
    if (rawBodyOpt && !ctx._bodyParsed && ctx.method !== 'GET' && ctx.method !== 'HEAD') {
      const maxBytes =
        (typeof rawBodyOpt === 'object' ? rawBodyOpt.maxBytes : undefined) ?? this.bodyOptions.maxBytes ?? 1024 * 1024;
      if (ctx._nodeReq !== null && ctx._webRequest === null) {
        ctx._bodyConsumedFromNode = true;
        const buf = await readNodeBoundedBody(ctx._nodeReq, maxBytes, ctx.getHeader('content-length') ?? undefined);
        ctx.rawBody = buf;
        ctx._capturedBodyBytes = buf;
      } else {
        const bytes = await readBoundedBody(ctx.request, maxBytes);
        ctx.rawBody = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        ctx.request = new Request(ctx.request.url, {
          method: ctx.request.method,
          headers: ctx.request.headers,
          body: bytes.byteLength > 0 ? bytes : undefined,
        });
      }
    }

    // 0b. Opt-in (`parseBodyBeforeGuards`): parse the body before guards for routes that declare
    // one, so guards can read `ctx.body`. Off by default: authentication runs before any parsing,
    // and a guard that needs the body calls `await ctx.readBody()` itself.
    if (
      this.parseBodyBeforeGuards &&
      !ctx._bodyParsed &&
      (route.schemas?.body ||
        (Array.isArray(route.paramBindings) && route.paramBindings.some((b) => b && b.type === 'body')))
    ) {
      await ctx.readBody();
    }

    // 1. Guards (global -> controller -> route) — fail CLOSED on invalid/falsy guard results
    if (this.globalGuards.length > 0 || (route.guards && route.guards.length > 0)) {
      await this._runGuards(ctx, route);
    }

    // 1b. Enforce declarative RBAC metadata (@RequireRoles / @RequirePermissions / @RequireAnyPermission)
    // even when using custom auth guards instead of built-in AuthGuard.
    enforceRouteRbac(ctx);

    // 2. Async Onion Interceptors wrapping Pipes + Handler
    const gInterceptors = this.globalInterceptors;
    const rInterceptors = route.interceptors;
    let handlerResult;
    if (gInterceptors.length === 0 && (!rInterceptors || rInterceptors.length === 0)) {
      handlerResult = await this._invokeRouteHandler(ctx, route);
    } else {
      const globalCount = gInterceptors.length;
      const allInterceptors = globalCount === 0
        ? rInterceptors
        : (!rInterceptors || rInterceptors.length === 0 ? gInterceptors : [...gInterceptors, ...rInterceptors]);
      const dispatchInterceptor = async (idx) => {
        if (idx >= allInterceptors.length) {
          return this._invokeRouteHandler(ctx, route);
        }
        const interceptor = await this.container.resolvePipelineComponentAsync(
          allInterceptors[idx],
          route.moduleNode,
          { isGlobal: idx < globalCount },
        );
        if (!interceptor) {
          return dispatchInterceptor(idx + 1);
        }
        const nextFn = () => dispatchInterceptor(idx + 1);
        if (typeof interceptor.intercept === 'function') {
          return interceptor.intercept(ctx, nextFn);
        }
        if (typeof interceptor === 'function') {
          return interceptor(ctx, nextFn);
        }
        return nextFn();
      };
      handlerResult = await dispatchInterceptor(0);
    }

    if (!(handlerResult instanceof Response)) {
      // `@Redirect(url?, status?)`: the handler may override either by returning `{ url, statusCode }`.
      // Validate BOTH target and status BEFORE mutating ctx.responseHeaders (`expressjs/express#7660`).
      const redirect = ctx.meta[ROUTE_META_KEYS.REDIRECT];
      if (redirect && typeof redirect === 'object') {
        const override = handlerResult && typeof handlerResult === 'object' ? /** @type {any} */ (handlerResult) : null;
        const target = typeof override?.url === 'string' ? override.url : redirect.url;
        const status = Number.isInteger(override?.statusCode) ? override.statusCode : redirect.status;
        const safeTarget = assertSafeRedirectTarget(target);
        const safeStatus = assertRedirectStatus(status);
        ctx.setHeader('Location', safeTarget);
        ctx.setStatus(safeStatus);
        handlerResult = null;
      } else if (
        this.postStatus !== null &&
        ctx.method === 'POST' &&
        ctx.status === null &&
        !route.hasExplicitStatus
      ) {
        ctx.setStatus(this.postStatus);
      }
    }

    return { handlerResult, route, isHeadFallback };
  }

  /**
   * Execute Route Match -> Guards -> Interceptors -> Pipes -> Handler and normalize to Web `Response`.
   * @param {ExecutionContext} ctx
   * @returns {Promise<Response>}
   */
  async _executeRoutePipeline(ctx) {
    try {
      const { handlerResult, route, isHeadFallback } = await this._executeRouteCore(ctx);
      return normalizeToResponse(handlerResult, ctx, route, isHeadFallback);
    } catch (err) {
      return this._runExceptionFilters(err, ctx, ctx.pathname, ctx.requestId);
    }
  }

  /**
   * Ensure `ctx.responseHeaders` (including headers/cookies set after `await next()`)
   * and `x-request-id` are applied to outgoing `Response` instances.
   * Zero-copy fast path when no staged headers exist and `x-request-id` is already present.
   * @param {Response} response
   * @param {ExecutionContext} ctx
   * @returns {Response}
   */
  _finalizeResponseHeaders(response, ctx) {
    const stagedHeaders = ctx._responseHeaders;
    const isNullBodyStatus = response.status === 204 || response.status === 205 || response.status === 304;
    const dropBody = ctx.method === 'HEAD' || isNullBodyStatus;

    if (
      stagedHeaders === null &&
      (!ctx.requestId || response.headers.has('x-request-id')) &&
      (!dropBody || response.body === null)
    ) {
      ctx._defaultSecurityHeaders = null;
      ctx._headersFinalized = true;
      return response;
    }

    const headers = new Headers(response.headers);
    const postNext = Boolean(ctx._headersFinalized);
    const defaultSecurityHeaders =
      ctx._defaultSecurityHeaders instanceof Map ? ctx._defaultSecurityHeaders : null;
    if (stagedHeaders !== null) {
      const ctxCookies = typeof stagedHeaders.getSetCookie === 'function'
        ? stagedHeaders.getSetCookie()
        : [];
      stagedHeaders.forEach((v, k) => {
        const lower = k.toLowerCase();
        if (lower === 'set-cookie') return;
        if (lower === 'vary') {
          mergeVaryHeader(headers, v);
          return;
        }
        const isDefaultSecurityHeader =
          defaultSecurityHeaders !== null &&
          defaultSecurityHeaders.has(lower) &&
          headers.get(k) === defaultSecurityHeaders.get(lower);
        if (postNext || !headers.has(k) || isDefaultSecurityHeader) {
          headers.set(k, v);
        }
      });
      for (let i = 0; i < ctxCookies.length; i++) {
        headers.append('Set-Cookie', ctxCookies[i]);
      }
      ctx._responseHeaders = null;
    }
    ctx._defaultSecurityHeaders = null;
    ctx._headersFinalized = true;
    if (ctx.requestId && !headers.has('x-request-id')) {
      headers.set('x-request-id', ctx.requestId);
    }

    const hasFastBody =
      !dropBody &&
      !response.bodyUsed &&
      Object.prototype.hasOwnProperty.call(response, FAST_RESPONSE_BODY);
    const fastBody = hasFastBody ? /** @type {any} */ (response)[FAST_RESPONSE_BODY] : undefined;

    if (dropBody && response.body) {
      response.body.cancel().catch(() => {});
    }
    const finalized = new Response(dropBody ? null : (hasFastBody ? fastBody : response.body), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
    if (dropBody) {
      /** @type {any} */ (finalized)[FAST_RESPONSE_BODY] = null;
    } else if (hasFastBody) {
      /** @type {any} */ (finalized)[FAST_RESPONSE_BODY] = fastBody;
    }
    return finalized;
  }

  /**
   * Execute Exception Filters in order: route -> controller -> global -> DefaultExceptionFilter.
   * Custom filter errors are caught and logged so the pipeline always returns a valid RFC 9457 Response.
   * @param {unknown} err
   * @param {ExecutionContext | null} ctx
   * @param {string} pathname
   * @param {string} requestId
   * @returns {Promise<Response>}
   */
  async _runExceptionFilters(err, ctx, pathname, requestId) {
    const route = ctx?.route;
    const routeFilters = route?.filters || [];
    const routeFilterCount = routeFilters.length;
    const filters = [
      ...routeFilters,
      ...this.globalFilters,
    ];

    let activeErr = err;
    for (let i = 0; i < filters.length; i++) {
      const rawFilter = filters[i];
      const isGlobal = i >= routeFilterCount;
      try {
        const filter = await this.container.resolvePipelineComponentAsync(rawFilter, route?.moduleNode, { isGlobal });
        if (!filter) continue;
        // Optional `catchTypes` check on custom filters
        if (Array.isArray(filter.catchTypes) && filter.catchTypes.length > 0) {
          const matches = filter.catchTypes.some((Type) => activeErr instanceof Type);
          if (!matches) continue;
        }
        const res = typeof filter.catch === 'function'
          ? await filter.catch(activeErr, ctx || { pathname, requestId })
          : typeof filter === 'function'
            ? await filter(activeErr, ctx || { pathname, requestId })
            : undefined;
        if (res instanceof Response) {
          return res;
        }
        if (res !== undefined) {
          const targetCtx = ctx || new ExecutionContext({
            request: new Request(`http://nulweld.local${pathname}`),
            url: new URL(pathname, 'http://nulweld.local'),
            requestId,
            signal: new AbortController().signal,
            query: Object.create(null),
            cookies: Object.create(null),
          });
          return normalizeToResponse(res, targetCtx, null, targetCtx.method === 'HEAD', {
            drainCtxHeaders: false,
          });
        }
      } catch (filterErr) {
        this.logger.error('Exception filter threw an error', { err: filterErr });
        const activeHttp = normalizeToHttpException(activeErr, {
          exposeInternalErrors: this.exposeInternalErrors,
        });
        if (activeHttp.status < 400 || activeHttp.status >= 500) {
          activeErr = filterErr;
        }
      }
    }

    return this.defaultFilter.catch(activeErr, { pathname, requestId });
  }
}
