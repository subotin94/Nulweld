// @ts-check
/**
 * Standardized RFC 9457 Problem Details HTTP Exception hierarchy & Default Exception Filter.
 * Zero external dependencies.
 */

import { isError } from './compat.js';

const ERROR_TYPE_BASE = 'https://nulweld.dev/errors/';

const DEFAULT_TITLES = Object.freeze({
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
});

/** NestJS spells its default 500 message in sentence case. */
const NEST_STATUS_MESSAGES = Object.freeze({
  500: 'Internal server error',
});

/** Brand of `@nulweld/http` `HttpError` instances (`HTTP_ERROR_BRAND` there; a registry symbol). */
const HTTP_CLIENT_ERROR_BRAND = Symbol.for('nulweld.http.HttpError');

/** Supported error body formats. */
export const ERROR_FORMATS = Object.freeze(['problem', 'nest']);

/**
 * @param {unknown} value
 * @returns {'problem' | 'nest'}
 */
export function normalizeErrorFormat(value) {
  if (value === undefined || value === null || value === 'problem') return 'problem';
  if (value === 'nest') return 'nest';
  throw new TypeError(`Unsupported errorFormat "${String(value)}": expected "problem" or "nest".`);
}

const DEFAULT_SLUGS = Object.freeze({
  400: 'bad-request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not-found',
  405: 'method-not-allowed',
  409: 'conflict',
  413: 'payload-too-large',
  415: 'unsupported-media-type',
  422: 'unprocessable-entity',
  429: 'too-many-requests',
  500: 'internal-server-error',
  503: 'service-unavailable',
});

/**
 * Base HTTP exception producing RFC 9457-compliant JSON problem details.
 */
export class HttpException extends Error {
  /**
   * @param {number} status
   * @param {string} [detail]
   * @param {{
   *   title?: string,
   *   type?: string,
   *   issues?: Array<{ path?: any[], code?: string, message: string }>,
   *   headers?: Record<string, string>,
   *   extensions?: Record<string, any>,
   *   body?: unknown,
   *   cause?: unknown,
   * }} [options] `body` replaces the generated response body verbatim (JSON-serialised unless a string).
   */
  constructor(status, detail, options = {}) {
    const statusCode = Number.isInteger(status) && status >= 200 && status <= 599 ? status : 500;
    const title = options.title || DEFAULT_TITLES[statusCode] || 'HTTP Error';
    const message = detail !== undefined && detail !== null ? safeToString(detail, title) : title;
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name || 'HttpException';
    this.status = statusCode;
    this.statusCode = statusCode;
    this.title = title;
    this.detail = message;
    this.type = options.type || `${ERROR_TYPE_BASE}${DEFAULT_SLUGS[statusCode] || `http-${statusCode}`}`;
    this.issues = options.issues;
    this.headers = safeCopyHeaders(options.headers);
    this.extensions = options.extensions;
    /** Exact response body to send instead of the generated one (any `errorFormat`). */
    this.body = options.body;
  }

  /**
   * Format this exception as the NestJS default error body: `{ message, error, statusCode }`,
   * where `message` is the detail or, for validation failures, the array of issue messages.
   * @returns {Record<string, any>}
   */
  toNestBody() {
    const hasIssues = Array.isArray(this.issues) && this.issues.length > 0;
    if (this.status >= 500 && !hasIssues && this.detail === (DEFAULT_TITLES[this.status] || '')) {
      return { statusCode: this.status, message: NEST_STATUS_MESSAGES[this.status] || this.detail };
    }
    return {
      message: hasIssues ? /** @type {any[]} */ (this.issues).map((i) => i.message) : this.detail,
      error: DEFAULT_TITLES[this.status] || this.title || 'Error',
      statusCode: this.status,
    };
  }

  /**
   * Format this exception as an RFC 9457 Problem Details object.
   * @param {{ instance?: string, requestId?: string }} [meta]
   * @returns {Record<string, any>}
   */
  toProblemDetails(meta = {}) {
    /** @type {Record<string, any>} */
    const body = {
      type: this.type,
      title: this.title,
      status: this.status,
      detail: this.detail,
    };
    if (meta.instance) body.instance = meta.instance;
    if (meta.requestId) body.requestId = meta.requestId;
    if (Array.isArray(this.issues) && this.issues.length > 0) {
      body.issues = this.issues;
    }
    if (this.extensions && typeof this.extensions === 'object') {
      for (const [k, v] of Object.entries(this.extensions)) {
        if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype' && !(k in body)) {
          body[k] = v;
        }
      }
    }
    return body;
  }
}

export class BadRequestException extends HttpException {
  /** @param {string} [detail] @param {any} [options] */
  constructor(detail = 'Bad Request', options = {}) {
    super(400, detail, options);
  }
}

export class UnauthorizedException extends HttpException {
  /** @param {string} [detail] @param {any} [options] */
  constructor(detail = 'Unauthorized', options = {}) {
    super(401, detail, options);
  }
}

export class ForbiddenException extends HttpException {
  /** @param {string} [detail] @param {any} [options] */
  constructor(detail = 'Forbidden', options = {}) {
    super(403, detail, options);
  }
}

export class NotFoundException extends HttpException {
  /** @param {string} [detail] @param {any} [options] */
  constructor(detail = 'Not Found', options = {}) {
    super(404, detail, options);
  }
}

export class MethodNotAllowedException extends HttpException {
  /**
   * @param {string} [detail]
   * @param {string[] | Record<string, any>} [allowOrOptions]
   */
  constructor(detail = 'Method Not Allowed', allowOrOptions = {}) {
    const opts = Array.isArray(allowOrOptions)
      ? { headers: { Allow: allowOrOptions.join(', ') } }
      : allowOrOptions || {};
    super(405, detail, opts);
  }
}

export class ConflictException extends HttpException {
  /** @param {string} [detail] @param {any} [options] */
  constructor(detail = 'Conflict', options = {}) {
    super(409, detail, options);
  }
}

export class PayloadTooLargeException extends HttpException {
  /** @param {string} [detail] @param {any} [options] */
  constructor(detail = 'Payload Too Large', options = {}) {
    super(413, detail, options);
  }
}

export class UnsupportedMediaTypeException extends HttpException {
  /** @param {string} [detail] @param {any} [options] */
  constructor(detail = 'Unsupported Media Type', options = {}) {
    super(415, detail, options);
  }
}

export class UnprocessableEntityException extends HttpException {
  /** @param {string} [detail] @param {any} [options] */
  constructor(detail = 'Unprocessable Entity', options = {}) {
    super(422, detail, options);
  }
}

export class TooManyRequestsException extends HttpException {
  /**
   * @param {string} [detail]
   * @param {number | Record<string, any>} [retryAfterOrOptions]
   */
  constructor(detail = 'Too Many Requests', retryAfterOrOptions = {}) {
    const opts = typeof retryAfterOrOptions === 'number'
      ? { headers: { 'Retry-After': String(Math.max(1, Math.ceil(retryAfterOrOptions))) } }
      : retryAfterOrOptions || {};
    super(429, detail, opts);
  }
}

export class InternalServerErrorException extends HttpException {
  /** @param {string} [detail] @param {any} [options] */
  constructor(detail = 'Internal Server Error', options = {}) {
    super(500, detail, options);
  }
}

export class ServiceUnavailableException extends HttpException {
  /** @param {string} [detail] @param {any} [options] */
  constructor(detail = 'Service Unavailable', options = {}) {
    super(503, detail, options);
  }
}

/**
 * Safely read a property from an unknown thrown object so hostile or throwing getters
 * (e.g. a broken `.status`, `.message`, `.name`, or `.headers` getter) never crash
 * exception normalization (`fastify/fastify#7410`).
 * @param {any} obj
 * @param {string | symbol} prop
 * @returns {any}
 */
function safeReadProp(obj, prop) {
  try {
    return obj[prop];
  } catch {
    return undefined;
  }
}

/**
 * Safely coerce an unknown value to a string so hostile objects (e.g. `Object.create(null)`,
 * throwing `toString`/`Symbol.toPrimitive` traps, or throwing Proxies) never crash exception handling.
 * @param {unknown} val
 * @param {string} [fallback='']
 * @returns {string}
 */
function safeToString(val, fallback = '') {
  if (val === undefined || val === null) return fallback;
  if (typeof val === 'string') return val;
  try {
    return String(val);
  } catch {
    return fallback;
  }
}

/**
 * Safely check `Array.isArray(val)` without throwing on revoked Proxies.
 * @param {unknown} val
 * @returns {boolean}
 */
function safeIsArray(val) {
  try {
    return Array.isArray(val);
  } catch {
    return false;
  }
}

/**
 * Safely copy own enumerable header entries without throwing on Proxy traps or throwing getters.
 * @param {unknown} rawHeaders
 * @returns {Record<string, any>}
 */
function safeCopyHeaders(rawHeaders) {
  /** @type {Record<string, any>} */
  const out = {};
  if (!rawHeaders || typeof rawHeaders !== 'object') return out;
  let keys;
  try {
    keys = Object.keys(rawHeaders);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const v = safeReadProp(rawHeaders, k);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/**
 * Normalize any thrown value into an `HttpException` instance.
 * Recognizes `@nulweld/schema` `SchemaValidationError` and `@nulweld/orm`
 * `OptimisticLockError` / `EntityNotFoundError` without hard coupling.
 * @param {unknown} err
 * @param {{ exposeInternalErrors?: boolean }} [options]
 * @returns {HttpException}
 */
export function normalizeToHttpException(err, options = {}) {
  let isHttpErr = false;
  try {
    isHttpErr = err instanceof HttpException;
  } catch {
    isHttpErr = false;
  }
  if (isHttpErr) {
    return /** @type {HttpException} */ (err);
  }

  const expose = Boolean(options.exposeInternalErrors);
  let errIsError = false;
  try {
    errIsError = isError(err);
  } catch {
    errIsError = false;
  }

  if (errIsError) {
    const anyErr = /** @type {any} */ (err);
    const errName = safeReadProp(anyErr, 'name');
    const errMessageRaw = safeReadProp(anyErr, 'message');
    const errMessage = safeToString(errMessageRaw);
    const errIssues = safeReadProp(anyErr, 'issues');

    if (errName === 'SchemaValidationError' && safeIsArray(errIssues)) {
      return new BadRequestException(errMessage || 'Validation failed', {
        title: 'Validation Failed',
        type: `${ERROR_TYPE_BASE}validation`,
        issues: errIssues,
        cause: err,
      });
    }
    if (errName === 'OptimisticLockError') {
      return new ConflictException(errMessage || 'Resource version conflict', {
        title: 'Optimistic Lock Conflict',
        type: `${ERROR_TYPE_BASE}optimistic-lock`,
        cause: err,
      });
    }
    if (errName === 'EntityNotFoundError') {
      return new NotFoundException(errMessage || 'Entity not found', {
        cause: err,
      });
    }
    // A failed outbound call (`@nulweld/http` `HttpError`: upstream status, URL and body) is this
    // server's upstream problem, never the caller's: an upstream 401/403/404 must not be mirrored as
    // our own status, and its message, headers and body must not reach the client.
    // Recognised by the brand `@nulweld/http` puts on its errors, never by name: an application's
    // own `HttpError` class keeps its status and message.
    if (safeReadProp(anyErr, HTTP_CLIENT_ERROR_BRAND) === true) {
      return new HttpException(502, expose ? (errMessage || 'Bad Gateway') : 'Bad Gateway', { title: 'Bad Gateway', cause: err });
    }
    const errStatus = safeReadProp(anyErr, 'status');
    if (Number.isInteger(errStatus) && errStatus >= 400 && errStatus <= 599) {
      // 5xx details are internal. A 4xx error follows the `http-errors` convention: its message is
      // meant for the client unless the error opts out with `expose: false`.
      const errExpose = safeReadProp(anyErr, 'expose');
      const redact = !expose && (errStatus >= 500 || errExpose === false);
      const detail = redact
        ? (DEFAULT_TITLES[errStatus] || (errStatus >= 500 ? 'Internal Server Error' : 'Request Error'))
        : (errMessage || DEFAULT_TITLES[errStatus] || 'Request Error');
      const errHeaders = redact ? undefined : safeReadProp(anyErr, 'headers');
      return new HttpException(errStatus, detail, {
        issues: redact ? undefined : (safeIsArray(errIssues) ? errIssues : undefined),
        headers: errHeaders && typeof errHeaders === 'object' ? errHeaders : undefined,
        cause: err,
      });
    }
    return new InternalServerErrorException(expose && errMessage ? errMessage : 'Internal Server Error', { cause: err });
  }

  return new InternalServerErrorException('Internal Server Error', { cause: err });
}

/**
 * Convert an exception into a Web `Response` carrying `application/problem+json`.
 * @param {unknown} err
 * @param {{ instance?: string, requestId?: string, exposeInternalErrors?: boolean, errorFormat?: 'problem' | 'nest' }} [meta]
 * @returns {Response}
 */
export function exceptionToResponse(err, meta = {}) {
  const nestFormat = meta.errorFormat === 'nest';
  const httpErr = normalizeToHttpException(err, {
    exposeInternalErrors: meta.exposeInternalErrors,
  });
  const rawStatus = safeReadProp(httpErr, 'status');
  const status = Number.isInteger(rawStatus) && rawStatus >= 200 && rawStatus <= 599
    ? rawStatus
    : 500;
  const customBody = safeReadProp(httpErr, 'body');
  const hasCustomBody = customBody !== undefined;
  let payload;
  try {
    payload = hasCustomBody
      ? customBody
      : nestFormat
        ? httpErr.toNestBody()
        : httpErr.toProblemDetails({
            instance: meta.instance,
            requestId: meta.requestId,
          });
  } catch {
    payload = nestFormat
      ? { statusCode: status, message: DEFAULT_TITLES[status] || 'Internal Server Error' }
      : {
          type: `${ERROR_TYPE_BASE}${DEFAULT_SLUGS[status] || 'internal-server-error'}`,
          title: DEFAULT_TITLES[status] || 'Internal Server Error',
          status,
          detail: DEFAULT_TITLES[status] || 'Internal Server Error',
          ...(meta.instance ? { instance: safeToString(meta.instance) } : {}),
          ...(meta.requestId ? { requestId: safeToString(meta.requestId) } : {}),
        };
  }
  const headers = new Headers();
  const rawHeaders = safeReadProp(httpErr, 'headers');
  if (rawHeaders && typeof rawHeaders === 'object') {
    let headerKeys;
    try {
      headerKeys = Object.keys(rawHeaders);
    } catch {
      headerKeys = [];
    }
    for (let i = 0; i < headerKeys.length; i++) {
      const k = headerKeys[i];
      const v = safeReadProp(rawHeaders, k);
      if (v === undefined || v === null) continue;
      try {
        if (safeIsArray(v)) {
          for (let j = 0; j < v.length; j++) {
            const item = safeReadProp(v, String(j));
            if (item !== undefined && item !== null) {
              try {
                headers.append(k, String(item));
              } catch {
                // Ignore invalid header item
              }
            }
          }
        } else {
          headers.set(k, String(v));
        }
      } catch {
        // Ignore invalid header entries so exception serialization never crashes
      }
    }
  }
  if (!headers.has('content-type')) {
    headers.set(
      'content-type',
      hasCustomBody && typeof payload === 'string'
        ? 'text/plain; charset=utf-8'
        : nestFormat || hasCustomBody
          ? 'application/json; charset=utf-8'
          : 'application/problem+json; charset=utf-8',
    );
  }
  if (meta.requestId && !headers.has('x-request-id')) {
    try {
      headers.set('x-request-id', String(meta.requestId));
    } catch {
      // Ignore invalid requestId header value
    }
  }
  const isNullBodyStatus = status === 204 || status === 205 || status === 304;
  let body = null;
  if (!isNullBodyStatus) {
    try {
      body = typeof payload === 'string' ? payload : JSON.stringify(payload);
      if (body === undefined) throw new TypeError('unserialisable error body');
    } catch {
      if (nestFormat) {
        body = JSON.stringify({
          statusCode: status,
          message: DEFAULT_TITLES[status] || 'Error',
        });
      } else {
        const fallbackType =
          safeToString(safeReadProp(httpErr, 'type')) ||
          `${ERROR_TYPE_BASE}${DEFAULT_SLUGS[status] || 'internal-server-error'}`;
        const fallbackTitle =
          safeToString(safeReadProp(httpErr, 'title')) ||
          DEFAULT_TITLES[status] ||
          'HTTP Error';
        const fallbackDetail =
          safeToString(safeReadProp(httpErr, 'detail')) ||
          DEFAULT_TITLES[status] ||
          'Internal Server Error';
        body = JSON.stringify({
          type: fallbackType,
          title: fallbackTitle,
          status,
          detail: fallbackDetail,
          ...(meta.instance ? { instance: safeToString(meta.instance) } : {}),
          ...(meta.requestId ? { requestId: safeToString(meta.requestId) } : {}),
        });
      }
    }
    if (body !== null && !headers.has('content-length') && !headers.has('content-encoding')) {
      headers.set('content-length', String(Buffer.byteLength(body, 'utf8')));
    }
  }
  return new Response(body, {
    status,
    headers,
  });
}

/**
 * Default global exception filter formatting errors into RFC 9457 JSON responses.
 */
export class DefaultExceptionFilter {
  /**
   * @param {{ exposeInternalErrors?: boolean, errorFormat?: 'problem' | 'nest' }} [options]
   */
  constructor(options = {}) {
    this.exposeInternalErrors = Boolean(options.exposeInternalErrors);
    this.errorFormat = normalizeErrorFormat(options.errorFormat);
  }

  /**
   * @param {unknown} exception
   * @param {{ pathname?: string, requestId?: string }} ctx
   * @returns {Response}
   */
  catch(exception, ctx) {
    return exceptionToResponse(exception, {
      instance: ctx?.pathname,
      requestId: ctx?.requestId,
      exposeInternalErrors: this.exposeInternalErrors,
      errorFormat: this.errorFormat,
    });
  }
}
