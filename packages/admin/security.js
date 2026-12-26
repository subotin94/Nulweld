// @ts-check
/**
 * Security primitives for `@nulweld/admin`:
 * - Mandatory `authGuard` bootstrap validation (dev-only override strictly refused in production)
 * - Prototype-pollution key rejection
 * - Path traversal & component URL sanitization
 * - DI-aware guard normalization (supports Guard classes, instances, functions, and arrays)
 * Zero external dependencies.
 */

import {
  BadRequestException,
  DANGEROUS_KEYS,
  ForbiddenException,
  ModuleRef,
  UnsupportedMediaTypeException,
  assertNoPrototypePollution,
  hasUnsafePath,
  inject,
  normalizePath,
  runInInjectionContext,
} from '../server/index.js';

const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const SENSITIVE_KEY_RE = /(?:pass(?:word|wd)?|secret|token|hash|salt|private[_-]?key|api[_-]?key|credential|cookie|session)/i;
const PROTO_KEY_PATH_RE = /(?:^|[.\[\]])(?:__proto__|constructor|prototype)(?:$|[.\[\]])/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ENCODED_UNSAFE_RE = /%(?:2e|2f|5c|00|25)/i;

/**
 * Thrown at bootstrap when `@nulweld/admin` security invariants are violated
 * (e.g., missing `authGuard`, `allowUnauthenticatedDevOnly` in production, unsafe slugs/URLs).
 */
export class AdminSecurityError extends Error {
  /**
   * @param {string} message
   * @param {string} [code='ADMIN_SECURITY_VIOLATION']
   */
  constructor(message, code = 'ADMIN_SECURITY_VIOLATION') {
    super(message);
    this.name = 'AdminSecurityError';
    this.code = code;
  }
}

/**
 * Validate that a key is not a prototype-pollution vector.
 * @param {string} key
 * @param {string} [source='admin config']
 * @returns {string}
 */
export function assertSafeAdminKey(key, source = 'admin config') {
  if (typeof key !== 'string' || key.length === 0) {
    throw new BadRequestException(`Invalid empty key in ${source}`);
  }
  if (DANGEROUS_KEYS.has(key)) {
    throw new BadRequestException(`Forbidden key "${key}" rejected in ${source}`, {
      type: 'https://nulweld.dev/errors/prototype-pollution',
      title: 'Invalid Payload Key',
    });
  }
  return key;
}

/**
 * Validate a resource slug, action ID, or page ID (blocks traversal, slashes, and dangerous keys).
 * @param {string} value
 * @param {string} [label='slug']
 * @returns {string}
 */
export function assertSafeSlug(value, label = 'slug') {
  if (typeof value !== 'string' || !SAFE_SLUG_RE.test(value) || DANGEROUS_KEYS.has(value)) {
    throw new AdminSecurityError(
      `Invalid admin ${label} "${String(value)}". Must match /^[a-z0-9][a-z0-9_-]{0,127}$/i and must not be a reserved key.`,
      'ADMIN_INVALID_SLUG'
    );
  }
  return value;
}

/**
 * Validate a runtime URL segment (`:slug`, `:actionId`, etc.) against traversal & prototype pollution.
 * @param {string} segment
 * @param {string} [label='parameter']
 * @returns {string}
 */
export function assertSafeRouteSegment(segment, label = 'parameter') {
  if (typeof segment !== 'string' || segment.length === 0) {
    throw new BadRequestException(`Missing ${label}`);
  }
  if (DANGEROUS_KEYS.has(segment)) {
    throw new BadRequestException(`Forbidden ${label} "${segment}"`, {
      type: 'https://nulweld.dev/errors/prototype-pollution',
      title: 'Invalid Route Parameter',
    });
  }
  if (
    segment === '.' ||
    segment === '..' ||
    segment.includes('/') ||
    segment.includes('\\') ||
    segment.includes('\0') ||
    hasUnsafePath(segment)
  ) {
    throw new BadRequestException(`Unsafe ${label} rejected`);
  }
  return segment;
}

/**
 * Guard an incoming `ExecutionContext` against raw URL path traversal (`..`, `%2e%2e`, `\`, `\0`).
 * @param {any} ctx
 * @param {{ status?: 'badRequest' | 'forbidden' }} [opts]
 */
export function assertRequestPathSafe(ctx, opts = {}) {
  const raw = String(ctx?.rawUrl || ctx?.url?.pathname || '');
  const pathname = String(ctx?.pathname || ctx?.url?.pathname || '');
  if (hasUnsafePath(raw) || hasUnsafePath(pathname)) {
    if (opts.status === 'forbidden') {
      throw new ForbiddenException('Path traversal rejected');
    }
    throw new BadRequestException('Path traversal rejected');
  }
}

/**
 * Inspect all query parameter keys (including bracket/dot nested keys like `__proto__[x]`)
 * and reject any prototype-pollution attempt with `400 BadRequestException`.
 * @param {any} ctx
 */
export function assertQuerySafe(ctx) {
  const query = ctx?.query;
  if (query && typeof query === 'object') {
    for (const key of Object.getOwnPropertyNames(query)) {
      if (DANGEROUS_KEYS.has(key) || PROTO_KEY_PATH_RE.test(key)) {
        throw new BadRequestException(`Forbidden query key "${key}" rejected`, {
          type: 'https://nulweld.dev/errors/prototype-pollution',
          title: 'Invalid Query Key',
        });
      }
    }
    assertNoPrototypePollution(query, 'admin query string');
  }
  const searchParams = ctx?.url?.searchParams;
  if (searchParams && typeof searchParams.keys === 'function') {
    for (const key of searchParams.keys()) {
      if (DANGEROUS_KEYS.has(key) || PROTO_KEY_PATH_RE.test(key)) {
        throw new BadRequestException(`Forbidden query key "${key}" rejected`, {
          type: 'https://nulweld.dev/errors/prototype-pollution',
          title: 'Invalid Query Key',
        });
      }
    }
  }
}

/**
 * Strip origin (`http://host:port`) and query/hash from a raw request URL to inspect its raw pathname.
 * @param {string} rawUrl
 * @returns {string}
 */
export function extractRawPathname(rawUrl) {
  const str = String(rawUrl || '');
  const noOrigin = /^https?:\/\/[^/?#]*/i.test(str)
    ? str.replace(/^https?:\/\/[^/?#]*/i, '') || '/'
    : str;
  return noOrigin.split(/[?#]/, 1)[0] || '/';
}

/**
 * Resolve the effective mount `basePath` accounting for `@nulweld/server` `globalPrefix`
 * (e.g. `globalPrefix: '/v1'` + `path: '/admin'` -> `'/v1/admin'`, `globalPrefix: '/v1'` + `path: '/'` -> `'/v1'`).
 *
 * @param {any} ctx
 * @param {string} fallbackBasePath
 * @param {string} [routeSuffix='']
 * @returns {string}
 */
export function resolveEffectiveBasePath(ctx, fallbackBasePath, routeSuffix = '') {
  const fullPath = ctx?.route?.fullPath;
  if (typeof fullPath === 'string' && fullPath.length > 0) {
    const normFull = normalizePath(fullPath);
    if (!routeSuffix || routeSuffix === '/') {
      return normFull;
    }
    const normSuffix = normalizePath(routeSuffix);
    if (normFull === normSuffix) {
      return '/';
    }
    if (normFull.endsWith(normSuffix)) {
      const stripped = normFull.slice(0, normFull.length - normSuffix.length);
      if (stripped === '' || stripped.startsWith('/')) {
        return normalizePath(stripped || '/');
      }
    }
  }
  return normalizePath(fallbackBasePath || '/admin');
}

/**
 * Middleware mounted by `AdminModule` that inspects raw request URLs targeting `basePath`
 * (including full `Request` URLs with scheme/origin AND apps mounted under a `globalPrefix`)
 * BEFORE WHATWG URL dot-segment normalization can rewrite traversal sequences like
 * `/admin/assets/%2e%2e/package.json` or `/v1/admin/assets/../../../package.json`.
 *
 * @param {string} basePath
 */
export function createAdminPathSafetyMiddleware(basePath) {
  const prefix = basePath === '/' ? '' : normalizePath(basePath);

  return async function adminPathSafetyMiddleware(ctx, next) {
    const rawPathOnly = extractRawPathname(ctx.rawUrl || ctx.request?.url || ctx.url?.pathname || '');
    if (!hasUnsafePath(rawPathOnly)) {
      return next();
    }

    let afterPrefix = null;
    if (prefix === '') {
      if (rawPathOnly.startsWith('/')) {
        afterPrefix = rawPathOnly;
      }
    } else if (rawPathOnly === prefix) {
      afterPrefix = '/';
    } else if (rawPathOnly.startsWith(`${prefix}/`)) {
      afterPrefix = rawPathOnly.slice(prefix.length);
    } else {
      // Support apps mounted with a `globalPrefix` (e.g. `/v1/admin/...`) at a clean segment boundary
      const idx = rawPathOnly.indexOf(`${prefix}/`);
      if (idx > 0) {
        afterPrefix = rawPathOnly.slice(idx + prefix.length);
      } else if (rawPathOnly.endsWith(prefix) && rawPathOnly.length > prefix.length) {
        afterPrefix = '/';
      }
    }

    if (afterPrefix !== null) {
      if (afterPrefix === '/api' || afterPrefix.startsWith('/api/') || afterPrefix.includes('/api/')) {
        throw new BadRequestException('Path traversal rejected');
      }
      throw new ForbiddenException('Path traversal rejected');
    }
    return next();
  };
}

/**
 * Validate a custom client component module path (`cellComponent`, `inputComponent`, `page.component`).
 * Only permits same-origin relative paths (`/…` or `./…`), rejecting schemes, `//`,
 * control characters, raw/encoded/double-encoded traversal (`..`, `%2e`, `%252e`, `%2f`, `%5c`, `%00`).
 * @param {string} rawUrl
 * @param {string} [label='component']
 * @returns {string}
 */
export function assertSafeComponentUrl(rawUrl, label = 'component') {
  if (typeof rawUrl !== 'string') {
    throw new AdminSecurityError(`Invalid ${label} URL: expected string`, 'ADMIN_UNSAFE_COMPONENT_URL');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new AdminSecurityError(`Invalid ${label} URL: cannot be empty`, 'ADMIN_UNSAFE_COMPONENT_URL');
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new AdminSecurityError(
      `Unsafe ${label} URL "${trimmed}": control characters are forbidden.`,
      'ADMIN_UNSAFE_COMPONENT_URL'
    );
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith('//')) {
    throw new AdminSecurityError(
      `Unsafe ${label} URL "${trimmed}": only same-origin relative paths starting with "/" or "./" are allowed.`,
      'ADMIN_UNSAFE_COMPONENT_URL'
    );
  }
  if (!trimmed.startsWith('/') && !trimmed.startsWith('./')) {
    throw new AdminSecurityError(
      `Unsafe ${label} URL "${trimmed}": path must start with "/" or "./".`,
      'ADMIN_UNSAFE_COMPONENT_URL'
    );
  }
  if (hasUnsafePath(trimmed) || ENCODED_UNSAFE_RE.test(trimmed)) {
    throw new AdminSecurityError(
      `Unsafe ${label} URL "${trimmed}": path traversal or encoded path metacharacters are forbidden.`,
      'ADMIN_UNSAFE_COMPONENT_URL'
    );
  }

  // Iteratively decode to block double/multi-encoded traversal (`%252e`, `%252f`, `%255c`, etc.)
  let cur = trimmed;
  for (let pass = 0; pass < 4; pass++) {
    let next;
    try {
      next = decodeURIComponent(cur);
    } catch {
      throw new AdminSecurityError(
        `Unsafe ${label} URL "${trimmed}": malformed percent-encoding.`,
        'ADMIN_UNSAFE_COMPONENT_URL'
      );
    }
    if (
      CONTROL_CHAR_RE.test(next) ||
      next.includes('\\') ||
      next.startsWith('//') ||
      /^[a-z][a-z0-9+.-]*:/i.test(next) ||
      hasUnsafePath(next) ||
      next.split(/[?#]/, 1)[0].split('/').some((seg) => seg === '..')
    ) {
      throw new AdminSecurityError(
        `Unsafe ${label} URL "${trimmed}": path traversal characters are forbidden.`,
        'ADMIN_UNSAFE_COMPONENT_URL'
      );
    }
    if (next === cur) break;
    cur = next;
  }

  return trimmed;
}

/**
 * Verify a single guard candidate is a valid `@nulweld/server` guard
 * (class constructor, function, or object with `canActivate`).
 * @param {any} guard
 * @returns {boolean}
 */
function isValidGuardLike(guard) {
  if (!guard) return false;
  if (typeof guard === 'function') return true;
  if (typeof guard === 'object' && typeof guard.canActivate === 'function') return true;
  return false;
}

/**
 * Enforce `@nulweld/admin` mandatory `authGuard` security invariant.
 * Throws `AdminSecurityError` if `authGuard` is missing unless:
 *   `allowUnauthenticatedDevOnly === true` AND `process.env.NODE_ENV !== 'production'`.
 *
 * @param {{
 *   authGuard?: any,
 *   allowUnauthenticatedDevOnly?: boolean,
 * }} options
 */
export function assertAdminAuthConfig(options) {
  const authGuard = options?.authGuard;
  const allowDev = options?.allowUnauthenticatedDevOnly === true;
  const isProd = process.env.NODE_ENV === 'production';

  if (authGuard === undefined || authGuard === null) {
    if (allowDev) {
      if (isProd) {
        throw new AdminSecurityError(
          '@nulweld/admin security violation: `allowUnauthenticatedDevOnly: true` is strictly forbidden when NODE_ENV === "production". Provide an explicit `authGuard`.',
          'ADMIN_PROD_UNAUTHENTICATED_FORBIDDEN'
        );
      }
      return;
    }
    throw new AdminSecurityError(
      '@nulweld/admin security violation: `AdminModule.forRoot()` requires an explicit `authGuard` (e.g. `AuthGuard`). For local development only, pass `allowUnauthenticatedDevOnly: true` (blocked in production).',
      'ADMIN_MISSING_AUTH_GUARD'
    );
  }

  if (Array.isArray(authGuard)) {
    if (authGuard.length === 0 || !authGuard.every(isValidGuardLike)) {
      throw new AdminSecurityError(
        '@nulweld/admin security violation: `authGuard` array must contain at least one valid guard (class, function, or `{ canActivate }`).',
        'ADMIN_INVALID_AUTH_GUARD'
      );
    }
    return;
  }

  if (!isValidGuardLike(authGuard)) {
    throw new AdminSecurityError(
      '@nulweld/admin security violation: `authGuard` must be a guard class, guard function, object with `canActivate(ctx)`, or non-empty array of guards.',
      'ADMIN_INVALID_AUTH_GUARD'
    );
  }
}

/**
 * Wrap one or more user-supplied guards into a DI-aware `@nulweld/server` guard class
 * that seamlessly supports:
 * - DI-registered guard classes (e.g. `AuthGuard`, custom `AdminAuthGuard` in any module, `overrideGuard` in tests)
 * - Standalone guard classes (instantiated with container injection context)
 * - Callable guard decorators (`RequireRoles('ADMIN')`, `RequirePermissions(...)`)
 * - Plain functions / arrow functions `(ctx) => boolean | Promise<boolean>`
 * - Guard object instances `{ canActivate(ctx) }`
 * - Arrays of guards `[AuthGuard, RequireRoles('ADMIN')]`
 *
 * @param {any} rawAuthGuard
 * @returns {any[]}
 */
export function buildAdminRouteGuards(rawAuthGuard) {
  if (!rawAuthGuard) return [];
  const rawList = Array.isArray(rawAuthGuard) ? rawAuthGuard : [rawAuthGuard];

  /** @type {WeakMap<Function, any>} */
  const adHocInstances = new WeakMap();

  class AdminCompositeAuthGuard {
    constructor() {
      this.moduleRef = inject(ModuleRef);
    }

    /**
     * @param {any} ctx
     * @returns {Promise<boolean>}
     */
    async canActivate(ctx) {
      for (const candidate of rawList) {
        let result;
        if (typeof candidate === 'object' && typeof candidate.canActivate === 'function') {
          result = await candidate.canActivate(ctx);
        } else if (typeof candidate === 'function' && typeof candidate.canActivate === 'function') {
          // Callable guard helper (e.g. RequireRoles / RequirePermissions)
          result = await candidate.canActivate(ctx);
        } else if (
          typeof candidate === 'function' &&
          candidate.prototype &&
          typeof candidate.prototype.canActivate === 'function'
        ) {
          // Class constructor: look up in DI container first (supports AuthGuard, AppModule guards, and test overrides)
          let instance = this.moduleRef.get(candidate, { strict: false, optional: true });
          if (!instance) {
            instance = adHocInstances.get(candidate);
            if (!instance) {
              const container = /** @type {any} */ (this.moduleRef)._container;
              const defaultMod = /** @type {any} */ (this.moduleRef)._defaultModule || null;
              if (container && typeof container.instantiateClassSync === 'function') {
                const primaryMod = container.rootModule || defaultMod;
                try {
                  instance = container.instantiateClassSync(candidate, primaryMod);
                } catch (err) {
                  if (defaultMod && defaultMod !== primaryMod) {
                    instance = container.instantiateClassSync(candidate, defaultMod);
                  } else {
                    throw err;
                  }
                }
              } else if (container) {
                instance = runInInjectionContext(
                  (tok, opts) => container.get(tok, { optional: opts?.optional }),
                  () => new candidate()
                );
              } else {
                instance = new candidate();
              }
              adHocInstances.set(candidate, instance);
            }
          }
          result = await instance.canActivate(ctx);
        } else if (typeof candidate === 'function') {
          // Plain function / arrow function guard `(ctx) => boolean`
          result = await candidate(ctx);
        } else {
          throw new ForbiddenException('Invalid admin auth guard');
        }

        // Fail closed on ANY falsy result (`false`, `undefined`, `null`, `0`, `''`)
        if (!result) {
          throw new ForbiddenException('Admin access denied');
        }
      }
      return true;
    }
  }

  return [AdminCompositeAuthGuard];
}

/**
 * Recursively verify no prototype-pollution keys exist on an input payload
 * and return a null-safe shallow copy excluding any `excludedKeys`.
 *
 * @param {any} rawPayload
 * @param {Set<string>} excludedKeys
 * @param {string} [source='request body']
 * @returns {Record<string, any>}
 */
export function sanitizeAndStripInput(rawPayload, excludedKeys, source = 'request body') {
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    throw new BadRequestException(`Expected a JSON object for ${source}`);
  }
  assertNoPrototypePollution(rawPayload, source);

  /** @type {Record<string, any>} */
  const out = {};
  for (const key of Object.getOwnPropertyNames(rawPayload)) {
    if (DANGEROUS_KEYS.has(key)) {
      throw new BadRequestException(`Forbidden key "${key}" rejected in ${source}`, {
        type: 'https://nulweld.dev/errors/prototype-pollution',
        title: 'Invalid Payload Key',
      });
    }
    if (excludedKeys.has(key)) {
      continue;
    }
    out[key] = rawPayload[key];
  }
  return out;
}

/**
 * Extract a safe, non-sensitive summary of `ctx.user` for `/api/meta` and `onAudit`.
 * Never echoes passwords, secrets, tokens, or hashes.
 * @param {any} user
 * @returns {Record<string, any> | null}
 */
export function sanitizeUserSummary(user) {
  if (!user || typeof user !== 'object') return null;
  /** @type {Record<string, any>} */
  const summary = {};
  const preferredKeys = ['id', 'sub', 'email', 'username', 'name', 'fullName', 'role', 'roles', 'tenantId'];
  for (const key of preferredKeys) {
    if (!Object.prototype.hasOwnProperty.call(user, key)) continue;
    const val = user[key];
    if (val === undefined) continue;
    if (typeof val === 'function') continue;
    if (Array.isArray(val)) {
      summary[key] = val.filter((v) => typeof v === 'string' || typeof v === 'number');
    } else if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean' || val === null) {
      summary[key] = val;
    }
  }
  // If none of the preferred keys were present, fall back to safe primitive fields
  if (Object.keys(summary).length === 0) {
    for (const key of Object.keys(user)) {
      if (DANGEROUS_KEYS.has(key) || SENSITIVE_KEY_RE.test(key)) continue;
      const val = user[key];
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        summary[key] = val;
      }
    }
  }
  return Object.keys(summary).length > 0 ? summary : null;
}

/**
 * Resolve the expected same-origin (`scheme://host[:port]`) for an incoming Admin request.
 * @param {any} ctx
 * @returns {string}
 */
function resolveExpectedOrigin(ctx) {
  const urlOrigin = ctx?.url?.origin;
  if (typeof urlOrigin === 'string' && urlOrigin && urlOrigin !== 'null') {
    return urlOrigin.toLowerCase();
  }
  const host = String(ctx?.getHeader?.('host') || '').trim();
  if (!host) return '';
  const proto = String(ctx?.url?.protocol || 'http:');
  return `${proto}//${host}`.toLowerCase();
}

/**
 * Verify whether an `Origin` header strictly matches `expectedOrigin` (rejecting `'null'`).
 * @param {string} originHeader
 * @param {string} expectedOrigin
 * @returns {boolean}
 */
function isSameOriginHeader(originHeader, expectedOrigin) {
  if (!originHeader || !expectedOrigin) return false;
  const trimmed = originHeader.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return false;
  try {
    return new URL(trimmed).origin.toLowerCase() === expectedOrigin;
  } catch {
    return false;
  }
}

/**
 * Enforce CSRF and media-type protection on all mutating `@nulweld/admin` endpoints
 * (`POST`, `PATCH`, `DELETE`, `PUT`):
 * 1. Rejects non-`application/json` request bodies (including `application/x-www-form-urlencoded`,
 *    `multipart/form-data`, `text/plain`, and headerless non-empty bodies) with `415 Unsupported Media Type`.
 * 2. Blocks explicit cross-site / cross-origin browser requests (`Sec-Fetch-Site`, mismatched `Origin`)
 *    when authenticated via cookies or without a Bearer token.
 * 3. For cookie-authenticated requests (without Bearer auth), requires either the custom
 *    `X-Nulweld-Admin: 1` header or verified same-origin `Origin` / `Sec-Fetch-Site: same-origin`.
 *
 * Programmatic API callers using `Authorization: Bearer <token>` and `Content-Type: application/json`
 * continue to work seamlessly.
 *
 * @param {any} ctx
 */
export function assertAdminMutationCsrf(ctx) {
  const method = String(ctx?.method || ctx?.request?.method || 'POST').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return;
  }

  // 1. Strict JSON Content-Type check on mutating requests (415 Unsupported Media Type)
  const rawContentType = String(ctx?.getHeader?.('content-type') || '');
  const mediaType = rawContentType.split(';', 1)[0].trim().toLowerCase();
  const contentLengthRaw = ctx?.getHeader?.('content-length');
  const contentLength = contentLengthRaw !== null && contentLengthRaw !== undefined && contentLengthRaw !== ''
    ? Number(contentLengthRaw)
    : 0;
  const hasBody = ctx?.body !== undefined || (Number.isFinite(contentLength) && contentLength > 0);

  if (mediaType) {
    if (mediaType !== 'application/json') {
      throw new UnsupportedMediaTypeException(
        `Unsupported Content-Type "${mediaType}". Admin mutating endpoints require "application/json".`
      );
    }
  } else if (hasBody) {
    throw new UnsupportedMediaTypeException(
      'Missing Content-Type header. Admin mutating endpoints with a request body require "application/json".'
    );
  }

  // 2. Cross-site / cookie CSRF protection (403 Forbidden)
  const authHeader = String(ctx?.getHeader?.('authorization') || '').trim();
  const hasBearerAuth = /^Bearer\s+\S+/i.test(authHeader);
  const rawCookie = String(ctx?.getHeader?.('cookie') || '').trim();
  const hasCookieHeader =
    rawCookie.length > 0 || Boolean(ctx?.cookies && typeof ctx.cookies === 'object' && Object.keys(ctx.cookies).length > 0);
  const hasAdminHeader = String(ctx?.getHeader?.('x-nulweld-admin') || '').trim() === '1';
  const originHeader = String(ctx?.getHeader?.('origin') || '').trim();
  const secFetchSite = String(ctx?.getHeader?.('sec-fetch-site') || '').trim().toLowerCase();
  const expectedOrigin = resolveExpectedOrigin(ctx);

  // If cookies are present OR caller is not using Bearer token auth, block cross-site / cross-origin requests
  if (hasCookieHeader || !hasBearerAuth) {
    if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      throw new ForbiddenException('Cross-site admin mutation rejected by CSRF protection.');
    }
    if (originHeader && !isSameOriginHeader(originHeader, expectedOrigin)) {
      throw new ForbiddenException('Cross-origin admin mutation rejected by CSRF protection.');
    }
  }

  // Cookie-authenticated requests (without Bearer auth) must prove same-origin or send X-Nulweld-Admin: 1
  if (hasCookieHeader && !hasBearerAuth) {
    const originVerified = Boolean(originHeader) && isSameOriginHeader(originHeader, expectedOrigin);
    const fetchSiteVerified = secFetchSite === 'same-origin';
    if (!hasAdminHeader && !originVerified && !fetchSiteVerified) {
      throw new ForbiddenException(
        'Cookie-authenticated admin mutations require the "X-Nulweld-Admin: 1" header or same-origin Origin/Sec-Fetch-Site.'
      );
    }
  }
}
