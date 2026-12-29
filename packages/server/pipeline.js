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
  UnauthorizedException,
  exceptionToResponse,
  normalizeErrorFormat,
  normalizeToHttpException,
} from './exceptions.js';
import { ROUTE_META_KEYS } from './metadata.js';
import { matchPathPattern } from './router.js';
import { parseRequestBody, readBoundedBody, resolveClientIp, safeParseSearchParams } from './security.js';
import { requestContextStorage } from './di.js';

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

/** Built-in pipe parsing float numbers. */
export class ParseFloatPipe {
  /** @param {any} value @param {any} [meta] */
  transform(value, meta) {
    const n = typeof value === 'number' ? value : Number(value);
    if (value === '' || value === null || value === undefined || !Number.isFinite(n)) {
      throw new BadRequestException(`Validation failed: "${meta?.data || 'value'}" must be a number`, {
        title: 'Validation Failed',
        type: 'https://nulweld.dev/errors/validation',
        issues: [{ path: meta?.data ? [meta.data] : [], code: 'invalid_number', message: 'Expected number' }],
      });
    }
    return n;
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

/** Built-in pipe providing a default value when input is `undefined` or `null`. */
export class DefaultValuePipe {
  /** @param {any} defaultValue */
  constructor(defaultValue) {
    this.defaultValue = defaultValue;
  }
  /** @param {any} value */
  transform(value) {
    return value === undefined || value === null || value === '' ? this.defaultValue : value;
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
    this.request = init.request;
    this.method = (init.request.method || 'GET').toUpperCase();
    this.url = init.url;
    this.pathname = init.url.pathname;
    this.rawUrl = init.rawUrl || init.url.pathname;
    this.requestId = init.requestId;
    this.traceId = init.traceId;
    this.signal = init.signal;
    this.ip = init.ip || '127.0.0.1';
    /** @type {Record<string, any>} */
    this.params = Object.create(null);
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
    this.rawHeaders = init.request.headers;
    /** @type {Record<string, string>} */
    this.headers = Object.create(null);
    init.request.headers.forEach((v, k) => {
      const lower = k.toLowerCase();
      if (lower !== '__proto__' && lower !== 'constructor' && lower !== 'prototype') {
        this.headers[lower] = v;
      }
    });
    this.cookies = init.cookies;
    this.responseHeaders = new Headers();
    /** @type {number | null} */
    this.status = null;
    /** @type {any} */
    this.route = null;
    /** @type {Record<string, any>} */
    this.meta = {};
    this.state = new Map();
    this._user = undefined;
    this._tenantId = undefined;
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
    return this.request.headers.get(name);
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
      this.body = await parseRequestBody(this.request, this._bodyOptions);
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
    return this.meta?.[key];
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
  if (ctx.getMetadata(ROUTE_META_KEYS.PUBLIC)) {
    return;
  }

  const normList = (v) => {
    const arr = Array.isArray(v) ? v.flat() : (typeof v === 'string' ? [v] : []);
    return [...new Set(arr.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean))];
  };

  const roleGroupsRaw = ctx.getMetadata(ROUTE_META_KEYS.ROLE_GROUPS);
  const roleGroups = Array.isArray(roleGroupsRaw)
    ? roleGroupsRaw.map(normList).filter((g) => g.length > 0)
    : [];
  const requiredRoles = normList(ctx.getMetadata(ROUTE_META_KEYS.ROLES));
  const requiredPerms = normList(ctx.getMetadata(ROUTE_META_KEYS.PERMISSIONS));
  const anyPermGroupsRaw = ctx.getMetadata(ROUTE_META_KEYS.ANY_PERMISSION_GROUPS);
  const anyPermGroups = Array.isArray(anyPermGroupsRaw)
    ? anyPermGroupsRaw.map(normList).filter((g) => g.length > 0)
    : [];
  const anyPerms = normList(ctx.getMetadata(ROUTE_META_KEYS.ANY_PERMISSIONS));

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
 */
async function applyPipe(pipeOrSchema, value, meta, container, moduleNode) {
  if (!pipeOrSchema) return value;
  // Direct schema (`@nulweld/schema`, Standard Schema v1, or decorated DTO class)
  if (
    typeof pipeOrSchema.safeParse === 'function' ||
    pipeOrSchema['~standard']?.version === 1 ||
    isDtoClass(pipeOrSchema)
  ) {
    return validateWithSchema(pipeOrSchema, value, meta?.data || meta?.type || 'input');
  }
  const resolved = container.resolvePipelineComponent(pipeOrSchema, moduleNode);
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
 * Convert a handler/interceptor return value into a Web `Response`,
 * merging route default status/headers, `ctx.responseHeaders`, and `x-request-id`.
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

  /** @type {Response} */
  let response;
  /** @type {string | null} */
  let defaultContentType = null;
  /** @type {number | null} */
  let knownByteLength = null;

  if (isExplicitResponse) {
    response = result;
  } else if (result === undefined || result === null) {
    response = new Response(null, { status: effectiveStatus });
  } else if (typeof result === 'string') {
    if (!isNullBodyStatus) {
      defaultContentType = 'text/plain; charset=utf-8';
      knownByteLength = Buffer.byteLength(result, 'utf8');
    }
    response = new Response(dropBody ? null : result, { status: effectiveStatus });
  } else if (result instanceof Uint8Array || result instanceof ArrayBuffer) {
    if (!isNullBodyStatus) {
      defaultContentType = 'application/octet-stream';
      knownByteLength = result.byteLength;
    }
    response = new Response(dropBody ? null : /** @type {any} */ (result), { status: effectiveStatus });
  } else if (result instanceof ReadableStream) {
    if (dropBody) {
      result.cancel().catch(() => {});
    }
    response = new Response(dropBody ? null : result, { status: effectiveStatus });
  } else {
    let serialized = null;
    if (!isNullBodyStatus) {
      defaultContentType = 'application/json; charset=utf-8';
      const json = JSON.stringify(result);
      serialized = json === undefined ? null : json;
      if (serialized !== null) {
        knownByteLength = Buffer.byteLength(serialized, 'utf8');
      }
    }
    response = new Response(dropBody ? null : serialized, { status: effectiveStatus });
  }

  // Merge headers:
  // - For explicit `Response`: response headers win over route/ctx defaults.
  // - For raw return values: `ctx.setHeader(...)` overrides route defaults, and both override default Content-Type.
  const merged = isExplicitResponse ? new Headers(response.headers) : new Headers();

  if (route?.headers) {
    for (const [k, v] of Object.entries(route.headers)) {
      if (!merged.has(k)) merged.set(k, v);
    }
  }

  if (drainCtxHeaders) {
    // Drain ctx.responseHeaders (preserving multi-value Set-Cookie) and reset so post-next() middleware
    // headers/cookies can be applied cleanly in _finalizeResponseHeaders without duplicating earlier ones.
    const ctxCookies = typeof ctx.responseHeaders.getSetCookie === 'function'
      ? ctx.responseHeaders.getSetCookie()
      : [];
    ctx.responseHeaders.forEach((v, k) => {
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
    for (const c of ctxCookies) {
      merged.append('Set-Cookie', c);
    }
    ctx.responseHeaders = new Headers();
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

  if (dropBody && response.body) {
    response.body.cancel().catch(() => {});
  }
  const finalBody = dropBody ? null : response.body;

  return new Response(finalBody, {
    status: response.status,
    statusText: response.statusText,
    headers: merged,
  });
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
      this.middlewares.push({ fn: middleware, path: opts.path, exclude: opts.exclude, close: closeHook });
      return;
    }
    if (middleware && typeof middleware === 'object' && typeof middleware.use === 'function') {
      this.middlewares.push({
        fn: (ctx, next) => middleware.use(ctx, next),
        path: opts.path ?? middleware.path,
        exclude: opts.exclude ?? middleware.exclude,
        close: closeHook,
      });
      return;
    }
    throw new TypeError('use() expects a middleware function `(ctx, next) => ...` or `{ use(ctx, next) }`.');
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
   * Execute a Web `Request` through the complete pipeline and return a Web `Response`.
   * @param {Request} request
   * @param {{ ip?: string, rawUrl?: string }} [transportMeta]
   * @returns {Promise<Response>}
   */
  async handle(request, transportMeta = {}) {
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

    const abortController = new AbortController();
    /** @type {(() => void) | null} */
    let onRequestAbort = null;
    if (request.signal) {
      if (request.signal.aborted) {
        abortController.abort(request.signal.reason);
      } else {
        onRequestAbort = () => abortController.abort(request.signal.reason);
        request.signal.addEventListener('abort', onRequestAbort, { once: true });
      }
    }

    try {
      return await this.container.requestContext.run(
        {
          requestId,
          traceId,
          signal: abortController.signal,
          startTime,
          method: request.method,
          pathname: url.pathname,
        },
        async () => {
          const cookies = parseCookies(request.headers.get('cookie'));
          const ctx = new ExecutionContext({
            request,
            url,
            rawUrl: transportMeta.rawUrl,
            requestId,
            traceId,
            signal: abortController.signal,
            ip: this.trustProxy
              ? resolveClientIp(transportMeta.ip, request.headers.get('x-forwarded-for'), this.trustProxy)
              : transportMeta.ip,
            query: Object.create(null),
            cookies,
            bodyOptions: this.bodyOptions,
          });
          ctx.routeRegistry = this.routeRegistry;
          /** @type {Response} */
          let response;

          try {
            // Parse query string safely; defer throwing query-validation errors (e.g. prototype-pollution keys)
            // until inside the middleware onion so outer `securityHeaders()` / `cors()` still apply to 400 responses.
            /** @type {any} */
            let queryError = null;
            try {
              ctx.query = safeParseSearchParams(url.searchParams, 'query string');
            } catch (err) {
              queryError = err;
            }

            // Build middleware onion matching this pathname (safe against percent-encoding & traversal bypasses)
            const pathInfo = analyzeMiddlewarePathname(url.pathname);
            const activeMiddlewares = this.middlewares.filter((mw) => {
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
          } catch (err) {
            const errResult = await this._runExceptionFilters(err, ctx, url.pathname, requestId);
            response = errResult instanceof Response
              ? this._finalizeResponseHeaders(errResult, ctx)
              : normalizeToResponse(errResult, ctx, ctx.route, ctx.method === 'HEAD');
          }

          const durationMs = performance.now() - startTime;
          if (httpRequestChannel.hasSubscribers) {
            httpRequestChannel.publish({
              method: request.method,
              pathname: url.pathname,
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
          return response;
        }
      );
    } finally {
      if (onRequestAbort && request.signal) {
        request.signal.removeEventListener('abort', onRequestAbort);
      }
    }
  }

  /**
   * Execute Route Match -> Guards -> Interceptors -> Pipes -> Handler.
   * @param {ExecutionContext} ctx
   * @returns {Promise<Response>}
   */
  async _executeRoutePipeline(ctx) {
    try {
      const match = this.routeRegistry.router.match(ctx.method, ctx.pathname);
      if (!match.matched) {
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
      // exposed as `ctx.rawBody` (Buffer), and the request is rebuilt so normal body parsing still works.
      const rawBodyOpt = ctx.meta[ROUTE_META_KEYS.RAW_BODY];
      if (rawBodyOpt && !ctx._bodyParsed && ctx.method !== 'GET' && ctx.method !== 'HEAD') {
        const maxBytes =
          (typeof rawBodyOpt === 'object' ? rawBodyOpt.maxBytes : undefined) ?? this.bodyOptions.maxBytes ?? 1024 * 1024;
        const bytes = await readBoundedBody(ctx.request, maxBytes);
        ctx.rawBody = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        ctx.request = new Request(ctx.request.url, {
          method: ctx.request.method,
          headers: ctx.request.headers,
          body: bytes.byteLength > 0 ? bytes : undefined,
        });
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
      const allGuards = [...this.globalGuards, ...(route.guards || [])];
      for (const rawGuard of allGuards) {
        const guard = this.container.resolvePipelineComponent(rawGuard, route.moduleNode);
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

      // 1b. Enforce declarative RBAC metadata (@RequireRoles / @RequirePermissions / @RequireAnyPermission)
      // even when using custom auth guards instead of built-in AuthGuard.
      enforceRouteRbac(ctx);

      // 2. Async Onion Interceptors wrapping Pipes + Handler
      const allInterceptors = [...this.globalInterceptors, ...(route.interceptors || [])];

      const executeHandler = async () => {
        // Parse body lazily if not already parsed by middleware
        if (!ctx._bodyParsed) {
          ctx.body = await parseRequestBody(ctx.request, this.bodyOptions);
          ctx._bodyParsed = true;
        }

        const routePipes = [...this.globalPipes, ...(route.pipes || [])];
        const resolvePipeEntry = (pipe) => (
          pipe &&
          typeof pipe.safeParse !== 'function' &&
          pipe['~standard']?.version !== 1 &&
          !isDtoClass(pipe)
        )
          ? this.container.resolvePipelineComponent(pipe, route.moduleNode)
          : null;
        const resolvedRoutePipes = routePipes.map(resolvePipeEntry);

        // Compute effective ValidationPipe options (global -> controller -> route -> whole-target param binding)
        // before running route-level schema validation so stricter binding-level `forbidNonWhitelisted: true`
        // runs on the original unstripped input rather than after a looser global strip pass.
        const getRouteSchemaValidationOptions = (bindingType, targetSchema) => {
          const combinedResolved = [...resolvedRoutePipes];
          if (Array.isArray(route.paramBindings)) {
            for (const b of route.paramBindings) {
              if (b && b.type === bindingType && !b.data && Array.isArray(b.pipes)) {
                for (const p of b.pipes) {
                  combinedResolved.push(resolvePipeEntry(p));
                }
              }
            }
          }
          return mergeValidationPipeOptionsForTarget(combinedResolved, targetSchema);
        };

        // Validate route-level schemas (`defineController` style)
        /** @type {Set<any>} */
        const alreadyValidatedSchemas = new Set();
        if (route.schemas?.params) {
          const opts = getRouteSchemaValidationOptions('param', route.schemas.params);
          ctx.params = await validateWithSchema(route.schemas.params, ctx.params, 'params', opts);
          alreadyValidatedSchemas.add(route.schemas.params);
        }
        if (route.schemas?.query) {
          const opts = getRouteSchemaValidationOptions('query', route.schemas.query);
          ctx.query = await validateWithSchema(route.schemas.query, ctx.query, 'query', opts);
          alreadyValidatedSchemas.add(route.schemas.query);
        }
        if (route.schemas?.headers) {
          const opts = getRouteSchemaValidationOptions('headers', route.schemas.headers);
          ctx.headers = await validateWithSchema(route.schemas.headers, ctx.headers, 'headers', opts);
          alreadyValidatedSchemas.add(route.schemas.headers);
        }
        if (route.schemas?.body) {
          const opts = getRouteSchemaValidationOptions('body', route.schemas.body);
          ctx.body = await validateWithSchema(route.schemas.body, ctx.body, 'body', opts);
          alreadyValidatedSchemas.add(route.schemas.body);
        }

        // Resolve decorated parameter bindings (`@Param`, `@Query`, `@Body`, `@Headers`, `@Req`, `@Ctx`)
        if (Array.isArray(route.paramBindings) && route.paramBindings.length > 0) {
          const maxIndex = Math.max(...route.paramBindings.map((b) => b.index));
          const args = new Array(maxIndex + 1).fill(undefined);

          for (const binding of route.paramBindings) {
            let val;
            switch (binding.type) {
              case 'param':
                val = binding.data ? ctx.params?.[binding.data] : ctx.params;
                break;
              case 'query':
                val = binding.data ? ctx.query?.[binding.data] : ctx.query;
                break;
              case 'body':
                val = binding.data
                  ? (ctx.body && typeof ctx.body === 'object' ? ctx.body[binding.data] : undefined)
                  : ctx.body;
                break;
              case 'headers':
                val = binding.data ? ctx.headers?.[String(binding.data).toLowerCase()] : ctx.headers;
                break;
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

            if (binding.type !== 'req' && binding.type !== 'ctx') {
              const pipeDtoOrSchema = (binding.pipes || []).find(isDirectValidationTarget);
              const routeSchemaKey = binding.type === 'param' ? 'params' : binding.type;
              const routeTypeSchema = !binding.data ? route.schemas?.[routeSchemaKey] : null;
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
              const pipesToRun = [...routePipes, ...(binding.pipes || [])];
              const resolvedBindingPipes = [
                ...resolvedRoutePipes,
                ...(binding.pipes || []).map(resolvePipeEntry),
              ];
              /** @type {Set<any>} */
              const validatedTargets = new Set(alreadyValidatedSchemas);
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
                val = await applyPipe(pipe, val, pipeMeta, this.container, route.moduleNode);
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
          const bodySchema = route.schemas?.body || pipeBodyTarget || undefined;
          const bodyMeta = {
            type: 'body',
            schema: bodySchema,
            metatype: isDtoClass(bodySchema) ? bodySchema : undefined,
          };
          const defaultBodyTarget =
            bodyMeta.schema || (isDtoClass(bodyMeta.metatype) ? bodyMeta.metatype : null);
          /** @type {Set<any>} */
          const validatedBodyTargets = new Set(alreadyValidatedSchemas);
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
            ctx.body = await applyPipe(pipe, ctx.body, bodyMeta, this.container, route.moduleNode);
          }
        }

        return route.handler(ctx);
      };

      const dispatchInterceptor = async (idx) => {
        if (idx >= allInterceptors.length) {
          return executeHandler();
        }
        const interceptor = this.container.resolvePipelineComponent(allInterceptors[idx], route.moduleNode);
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

      let handlerResult = await dispatchInterceptor(0);

      if (!(handlerResult instanceof Response)) {
        // `@Redirect(url?, status?)`: the handler may override either by returning `{ url, statusCode }`.
        const redirect = ctx.meta[ROUTE_META_KEYS.REDIRECT];
        if (redirect && typeof redirect === 'object') {
          const override = handlerResult && typeof handlerResult === 'object' ? /** @type {any} */ (handlerResult) : null;
          const target = typeof override?.url === 'string' ? override.url : redirect.url;
          const status = Number.isInteger(override?.statusCode) ? override.statusCode : redirect.status;
          ctx.setHeader('Location', assertSafeRedirectTarget(target));
          ctx.setStatus(assertRedirectStatus(status));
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

      return normalizeToResponse(handlerResult, ctx, route, isHeadFallback);
    } catch (err) {
      return this._runExceptionFilters(err, ctx, ctx.pathname, ctx.requestId);
    }
  }

  /**
   * Ensure `ctx.responseHeaders` (including headers/cookies set after `await next()`)
   * and `x-request-id` are applied to outgoing `Response` instances.
   * @param {Response} response
   * @param {ExecutionContext} ctx
   * @returns {Response}
   */
  _finalizeResponseHeaders(response, ctx) {
    const headers = new Headers(response.headers);
    const postNext = Boolean(ctx._headersFinalized);
    const defaultSecurityHeaders =
      ctx._defaultSecurityHeaders instanceof Map ? ctx._defaultSecurityHeaders : null;
    const ctxCookies = typeof ctx.responseHeaders.getSetCookie === 'function'
      ? ctx.responseHeaders.getSetCookie()
      : [];
    ctx.responseHeaders.forEach((v, k) => {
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
    for (const c of ctxCookies) {
      headers.append('Set-Cookie', c);
    }
    ctx.responseHeaders = new Headers();
    ctx._defaultSecurityHeaders = null;
    ctx._headersFinalized = true;
    if (ctx.requestId && !headers.has('x-request-id')) {
      headers.set('x-request-id', ctx.requestId);
    }
    const isNullBodyStatus = response.status === 204 || response.status === 205 || response.status === 304;
    const dropBody = ctx.method === 'HEAD' || isNullBodyStatus;
    if (dropBody && response.body) {
      response.body.cancel().catch(() => {});
    }
    return new Response(dropBody ? null : response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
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
    const filters = [
      ...(route?.filters || []),
      ...this.globalFilters,
    ];

    let activeErr = err;
    for (const rawFilter of filters) {
      try {
        const filter = this.container.resolvePipelineComponent(rawFilter, route?.moduleNode);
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
