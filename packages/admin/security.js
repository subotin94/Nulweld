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
  isProductionEnv as serverIsProductionEnv,
  ForbiddenException,
  INJECTABLE_META,
  ModuleRef,
  Scope,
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
 * Determine whether the current process must use its production posture. Delegates to
 * `@nulweld/server`'s fail-closed check: anything other than an explicit non-production
 * `NODE_ENV` (`development`, `dev`, `test`, `testing`, `local`) is production.
 * @returns {boolean}
 */
export function isProductionEnv() {
  return serverIsProductionEnv();
}

/**
 * Check whether an API URL path or route segment contains dot-segment traversal (`..`, `%2e`),
 * encoded/raw path separators (`%2f`, `%5c`, `\`), null bytes (`\0`, `%00`), or control chars.
 * Unlike filesystem `hasUnsafePath()`, permits colons (`:`) so URN IDs (`urn:order:123`)
 * and custom-verb API routes (`/api/orders/42:cancel`) work cleanly.
 * @param {string} rawUrlPath
 * @returns {boolean}
 */
export function hasUnsafeApiPath(rawUrlPath) {
  if (typeof rawUrlPath !== 'string') return true;
  const raw = rawUrlPath.split(/[?#]/, 1)[0];

  let cur = raw;
  for (let pass = 0; pass < 5; pass++) {
    if (CONTROL_CHAR_RE.test(cur) || /%00/i.test(cur)) return true;
    if (cur.includes('\\') || /%5c/i.test(cur) || /%2f/i.test(cur)) return true;

    for (const seg of cur.split('/')) {
      if (seg === '..') return true;
      const lower = seg.toLowerCase();
      if (lower === '%2e%2e' || lower === '.%2e' || lower === '%2e.') return true;
    }

    let next;
    try {
      next = decodeURIComponent(cur);
    } catch {
      return true;
    }
    if (next === cur) {
      return false;
    }
    cur = next;
  }

  // Reject residual multi-encoded payloads (e.g. 5x+ encoded traversal/separators)
  if (
    CONTROL_CHAR_RE.test(cur) ||
    /%00/i.test(cur) ||
    cur.includes('\\') ||
    /%5c/i.test(cur) ||
    /%2f/i.test(cur) ||
    cur.split('/').some((seg) => seg === '..')
  ) {
    return true;
  }
  try {
    if (decodeURIComponent(cur) !== cur) return true;
  } catch {
    return true;
  }
  return false;
}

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
 * Validate and normalize an `@nulweld/admin` mount path (defaulting to `'/admin'`).
 * Throws `TypeError` for non-string values and `AdminSecurityError` for unsafe mount paths
 * (C0/DEL control characters, `?`/`#`, whitespace-only strings, URI schemes / `:`, `//`,
 * backslashes, or raw/encoded path traversal).
 *
 * @param {unknown} rawPath
 * @returns {string}
 */
export function normalizeAdminMountPath(rawPath) {
  if (rawPath === undefined || rawPath === null) {
    return '/admin';
  }
  if (typeof rawPath !== 'string') {
    throw new TypeError('@nulweld/admin: mount `path` must be a string.');
  }
  if (CONTROL_CHAR_RE.test(rawPath) || /[?#]/.test(rawPath)) {
    throw new AdminSecurityError(
      `@nulweld/admin: unsafe mount path ${JSON.stringify(rawPath)} rejected.`,
      'ADMIN_UNSAFE_MOUNT_PATH'
    );
  }
  const trimmed = rawPath.trim();
  if (rawPath.length > 0 && !trimmed) {
    throw new AdminSecurityError(
      `@nulweld/admin: unsafe mount path ${JSON.stringify(rawPath)} rejected.`,
      'ADMIN_UNSAFE_MOUNT_PATH'
    );
  }
  if (!trimmed) {
    return '/admin';
  }
  if (
    /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ||
    trimmed.includes(':') ||
    trimmed.includes('//') ||
    trimmed.includes('\\') ||
    hasUnsafePath(trimmed) ||
    hasUnsafeApiPath(trimmed)
  ) {
    throw new AdminSecurityError(
      `@nulweld/admin: unsafe mount path "${trimmed}" rejected.`,
      'ADMIN_UNSAFE_MOUNT_PATH'
    );
  }
  return normalizePath(trimmed);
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
    hasUnsafeApiPath(segment)
  ) {
    throw new BadRequestException(`Unsafe ${label} rejected`);
  }
  return segment;
}

/**
 * Guard an incoming `ExecutionContext` against raw URL path traversal (`..`, `%2e%2e`, `\`, `\0`).
 * Reserves strict colon (`:`) blocking for filesystem/HTML asset routes (`status === 'forbidden'`),
 * permitting colon-containing IDs (`urn:order:123`) on Admin API routes.
 * @param {any} ctx
 * @param {{ status?: 'badRequest' | 'forbidden' }} [opts]
 */
export function assertRequestPathSafe(ctx, opts = {}) {
  const raw = String(ctx?.rawUrl || ctx?.url?.pathname || '');
  const pathname = String(ctx?.pathname || ctx?.url?.pathname || '');
  const isUnsafe = opts.status === 'forbidden'
    ? (hasUnsafePath(extractRawPathname(raw)) || hasUnsafePath(pathname))
    : (hasUnsafeApiPath(extractRawPathname(raw)) || hasUnsafeApiPath(pathname));
  if (isUnsafe) {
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
 * Build raw, slash-collapsed, and non-separator segment-decoded views of a raw request pathname
 * for prefix matching BEFORE WHATWG URL dot-segment normalization.
 * Safely decodes percent-encoded non-separator bytes (`%61` -> `a`) while leaving `%2f`, `%5c`,
 * `%00`, and `..` intact (never collapsing `..` or introducing `/` or `\`).
 * @param {string} rawPathOnly
 * @returns {string[]}
 */
function buildPathMatchViews(rawPathOnly) {
  const views = [rawPathOnly];
  const collapsed = rawPathOnly.replace(/\/{2,}/g, '/');
  if (collapsed !== rawPathOnly) {
    views.push(collapsed);
  }
  if (collapsed.includes('%')) {
    const decoded = collapsed
      .split('/')
      .map((seg) => {
        if (!seg.includes('%')) return seg;
        return seg.replace(/(?:%(?!(?:2f|5c|00))[0-9a-f]{2})+/gi, (run) => {
          try {
            const dec = decodeURIComponent(run);
            if (dec.includes('/') || dec.includes('\\') || dec.includes('\0')) return run;
            return dec;
          } catch {
            return run;
          }
        });
      })
      .join('/');
    if (decoded !== collapsed && decoded !== rawPathOnly) {
      views.push(decoded);
    }
  }
  return views;
}

/**
 * Match a raw request pathname cleanly against an Admin mount `basePath` (either directly at
 * the start of the path or immediately after a clean static `globalPrefix` like `/v1` or `/api/v1.0`),
 * never matching arbitrary substrings in unrelated app routes.
 * When `prefix === ''` (root mount), only enforces root-relative `/assets` or `/api` unless an
 * explicit `globalPrefix` is configured so unrelated `/v1/assets/item:123` routes are untouched.
 *
 * @param {string} rawPathOnly
 * @param {string} prefix Normalized basePath (`''` for `'/'`, otherwise `'/admin'`)
 * @param {string} [explicitGlobalPrefix='']
 * @returns {{ afterPrefix: string, isAsset: boolean, isApi: boolean } | null}
 */
function matchAdminMountPath(rawPathOnly, prefix, explicitGlobalPrefix = '') {
  const normGlobal =
    explicitGlobalPrefix && explicitGlobalPrefix !== '/'
      ? normalizePath(explicitGlobalPrefix)
      : '';

  if (prefix === '') {
    if (normGlobal === '') {
      if (rawPathOnly === '/assets' || rawPathOnly.startsWith('/assets/')) {
        return { afterPrefix: rawPathOnly, isAsset: true, isApi: false };
      }
      if (rawPathOnly === '/api' || rawPathOnly.startsWith('/api/')) {
        return { afterPrefix: rawPathOnly, isAsset: false, isApi: true };
      }
      return null;
    }
    if (rawPathOnly === normGlobal) {
      return { afterPrefix: '/', isAsset: false, isApi: false };
    }
    if (rawPathOnly.startsWith(`${normGlobal}/`)) {
      const afterPrefix = rawPathOnly.slice(normGlobal.length);
      return {
        afterPrefix,
        isAsset: afterPrefix === '/assets' || afterPrefix.startsWith('/assets/'),
        isApi: afterPrefix === '/api' || afterPrefix.startsWith('/api/'),
      };
    }
    return null;
  }

  const effectivePrefix = normGlobal ? `${normGlobal}${prefix}` : prefix;
  if (rawPathOnly === effectivePrefix) {
    return { afterPrefix: '/', isAsset: false, isApi: false };
  }
  if (rawPathOnly.startsWith(`${effectivePrefix}/`)) {
    const afterPrefix = rawPathOnly.slice(effectivePrefix.length);
    return {
      afterPrefix,
      isAsset: afterPrefix === '/assets' || afterPrefix.startsWith('/assets/'),
      isApi: afterPrefix === '/api' || afterPrefix.startsWith('/api/'),
    };
  }

  if (!normGlobal) {
    // Support apps mounted with a clean leading static `globalPrefix` (including dotted version segments like `/api/v1.0/admin/...`)
    const escaped = prefix.slice(1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prefixedRe = new RegExp(
      `^\\/(?:[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*\\/){1,4}${escaped}(\\/(?:assets|api)(?:\\/.*|$)|\\/(?:\\.{2}|%2e).*|$)`,
      'i'
    );
    const m = prefixedRe.exec(rawPathOnly);
    if (m) {
      const afterPrefix = m[1] || '/';
      return {
        afterPrefix,
        isAsset: afterPrefix === '/assets' || afterPrefix.startsWith('/assets/'),
        isApi: afterPrefix === '/api' || afterPrefix.startsWith('/api/'),
      };
    }
  }
  return null;
}

/**
 * Middleware mounted by `AdminModule` that inspects raw request URLs targeting `basePath`
 * (including full `Request` URLs with scheme/origin AND apps mounted under a `globalPrefix`)
 * BEFORE WHATWG URL dot-segment normalization can rewrite traversal sequences like
 * `/admin/assets/%2e%2e/package.json` or `/v1/admin/assets/../../../package.json`.
 *
 * Scopes strict colon (`:`) blocking strictly to filesystem asset paths (`/assets/*`)
 * so colon-containing record IDs (`urn:order:123`) and unrelated custom-verb routes
 * (`/api/orders/42:cancel`) work cleanly.
 *
 * @param {string} basePath
 * @param {{ globalPrefix?: string }} [options]
 */
export function createAdminPathSafetyMiddleware(basePath, options = {}) {
  const prefix = basePath === '/' ? '' : normalizePath(basePath);
  const explicitGlobalPrefix =
    typeof options?.globalPrefix === 'string' && options.globalPrefix.trim()
      ? normalizePath(options.globalPrefix)
      : '';

  return async function adminPathSafetyMiddleware(ctx, next) {
    const rawPathOnly = extractRawPathname(ctx.rawUrl || ctx.request?.url || ctx.url?.pathname || '');
    let matched = null;
    let isAsset = false;
    let isApi = false;
    /** @type {string[]} */
    const afterPrefixes = [];
    for (const candidatePath of buildPathMatchViews(rawPathOnly)) {
      const m = matchAdminMountPath(candidatePath, prefix, explicitGlobalPrefix);
      if (m) {
        if (!matched) matched = m;
        if (m.isAsset) isAsset = true;
        if (m.isApi) isApi = true;
        afterPrefixes.push(m.afterPrefix);
      }
    }
    if (!matched) {
      return next();
    }

    if (isAsset) {
      if (
        hasUnsafePath(rawPathOnly) ||
        hasUnsafeApiPath(rawPathOnly) ||
        afterPrefixes.some((p) => hasUnsafePath(p))
      ) {
        throw new ForbiddenException('Path traversal rejected');
      }
      return next();
    }

    if (isApi) {
      if (hasUnsafeApiPath(rawPathOnly) || afterPrefixes.some((p) => hasUnsafeApiPath(p))) {
        throw new BadRequestException('Path traversal rejected');
      }
      return next();
    }

    if (hasUnsafeApiPath(rawPathOnly) || afterPrefixes.some((p) => hasUnsafeApiPath(p))) {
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
  const isProd = isProductionEnv();

  if (authGuard === undefined || authGuard === null) {
    if (allowDev) {
      if (isProd) {
        throw new AdminSecurityError(
          '@nulweld/admin security violation: `allowUnauthenticatedDevOnly: true` is strictly forbidden in production (`NODE_ENV=production|prod`). Provide an explicit `authGuard`.',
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
 * Determine the DI scope of a guard class from its `INJECTABLE_META`, walking its prototype chain
 * so subclasses inheriting `Scope.REQUEST` or `Scope.TRANSIENT` are never cached as singletons.
 * @param {any} target
 * @returns {'SINGLETON' | 'TRANSIENT' | 'REQUEST'}
 */
function getGuardClassScope(target) {
  if (!target || typeof target !== 'function') return Scope.SINGLETON;
  for (let cur = target; cur && cur !== Function.prototype; cur = Object.getPrototypeOf(cur)) {
    if (Object.prototype.hasOwnProperty.call(cur, INJECTABLE_META)) {
      const meta = /** @type {any} */ (cur)[INJECTABLE_META];
      if (meta && (meta.scope === Scope.SINGLETON || meta.scope === Scope.TRANSIENT || meta.scope === Scope.REQUEST)) {
        return meta.scope;
      }
      return Scope.SINGLETON;
    }
  }
  return Scope.SINGLETON;
}

/**
 * Detect DI scope-mismatch / request-scope contagion errors that must fail fast
 * and never be masked by module fallback.
 * @param {unknown} err
 * @returns {boolean}
 */
function isScopeMismatchError(err) {
  if (!err || typeof err !== 'object') return false;
  const anyErr = /** @type {any} */ (err);
  return (
    anyErr.name === 'ScopeMismatchError' ||
    (typeof anyErr.message === 'string' && anyErr.message.startsWith('DI Scope Error:'))
  );
}

/**
 * Wrap one or more user-supplied guards into a DI-aware `@nulweld/server` guard class
 * that seamlessly supports:
 * - DI-registered guard classes (e.g. `AuthGuard`, custom `AdminAuthGuard` in any module, `overrideGuard` in tests)
 * - Standalone guard classes (instantiated with container injection context; only `SINGLETON` scope is cached)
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
  const rawList = Object.freeze(Array.isArray(rawAuthGuard) ? [...rawAuthGuard] : [rawAuthGuard]);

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
      if (rawList.length === 0) {
        throw new ForbiddenException('Admin access denied');
      }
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
            const scope = getGuardClassScope(candidate);
            const cacheable = scope === Scope.SINGLETON;
            instance = cacheable ? adHocInstances.get(candidate) : null;
            if (!instance) {
              const container = /** @type {any} */ (this.moduleRef)._container;
              const defaultMod = /** @type {any} */ (this.moduleRef)._defaultModule || null;
              if (container && typeof container.instantiateClassSync === 'function') {
                const primaryMod = container.rootModule || defaultMod;
                const adHocStack = [{ token: candidate, name: candidate.name || 'AdminAuthGuard', scope }];
                try {
                  instance = container.instantiateClassSync(candidate, primaryMod, adHocStack);
                } catch (err) {
                  if (isScopeMismatchError(err)) {
                    throw err;
                  }
                  if (defaultMod && defaultMod !== primaryMod) {
                    instance = container.instantiateClassSync(candidate, defaultMod, adHocStack);
                  } else {
                    throw err;
                  }
                }
              } else if (container) {
                instance = runInInjectionContext(
                  (tok, opts) => container.get(tok, { strict: false, optional: opts?.optional }),
                  () => new candidate()
                );
              } else {
                instance = new candidate();
              }
              if (cacheable) {
                adHocInstances.set(candidate, instance);
              }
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
 * Normalize an HTTP(S) origin string (`scheme://host[:port]`) in lowercase; rejects `'null'` and non-HTTP(S) schemes.
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeOriginString(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Extract the rightmost non-empty comma-delimited value from a reverse-proxy header (`X-Forwarded-*`).
 * Appending reverse proxies place the authoritative edge value rightmost (`<client>, <proxy>`).
 * @param {unknown} value
 * @returns {string}
 */
function lastForwardedValue(value) {
  const tokens = String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return tokens.length > 0 ? tokens[tokens.length - 1] : '';
}

/**
 * Resolve the expected same-origin (`scheme://host[:port]`) for an incoming Admin request.
 * Only consults `X-Forwarded-Proto` / `X-Forwarded-Host` when `options.trustProxy === true`.
 * @param {any} ctx
 * @param {{ trustProxy?: boolean }} [options]
 * @returns {string}
 */
function resolveExpectedOrigin(ctx, options = {}) {
  if (options?.trustProxy === true) {
    const rawProto = lastForwardedValue(ctx?.getHeader?.('x-forwarded-proto')).toLowerCase();
    const rawHost =
      lastForwardedValue(ctx?.getHeader?.('x-forwarded-host')) ||
      String(ctx?.getHeader?.('host') || '').trim();
    if (rawHost && !/[\x00-\x1f\x7f\s/?#\\@]/.test(rawHost)) {
      const proto =
        rawProto === 'http' || rawProto === 'https'
          ? rawProto
          : String(ctx?.url?.protocol || 'http:').replace(/:$/, '').toLowerCase();
      const candidate = normalizeOriginString(`${proto}://${rawHost}`);
      if (candidate) return candidate;
    }
  }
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
 * Verify whether an `Origin` header matches `expectedOrigin` or an explicitly configured `allowedOrigins` entry.
 * Rejects `'null'` and malformed origins.
 * @param {string} originHeader
 * @param {string} expectedOrigin
 * @param {string[]} [allowedOrigins]
 * @returns {boolean}
 */
function isAllowedOriginHeader(originHeader, expectedOrigin, allowedOrigins) {
  const normalized = normalizeOriginString(originHeader);
  if (!normalized) return false;
  if (expectedOrigin && normalized === expectedOrigin) return true;
  if (Array.isArray(allowedOrigins) && allowedOrigins.length > 0) {
    for (const allowed of allowedOrigins) {
      const normAllowed = normalizeOriginString(allowed);
      if (normAllowed && normalized === normAllowed) return true;
    }
  }
  return false;
}

/**
 * Enforce CSRF and media-type protection on all mutating `@nulweld/admin` endpoints
 * (`POST`, `PATCH`, `DELETE`, `PUT`):
 * 1. Rejects non-`application/json` request bodies (including `application/x-www-form-urlencoded`,
 *    `multipart/form-data`, `text/plain`, and headerless non-empty bodies) with `415 Unsupported Media Type`.
 * 2. Blocks explicit cross-site / cross-origin browser requests (`Sec-Fetch-Site`, mismatched `Origin`)
 *    when authenticated via cookies or without a Bearer token, honoring optional `allowedOrigins` and
 *    `trustProxy` (for TLS-terminating reverse proxies).
 * 3. For cookie-authenticated requests (without Bearer auth), requires either the custom
 *    `X-Nulweld-Admin: 1` header or verified same-origin / allowed `Origin` / `Sec-Fetch-Site: same-origin`.
 *
 * Programmatic API callers using `Authorization: Bearer <token>` and `Content-Type: application/json`
 * continue to work seamlessly.
 *
 * @param {any} ctx
 * @param {{ allowedOrigins?: string[], trustProxy?: boolean }} [options]
 */
export function assertAdminMutationCsrf(ctx, options = {}) {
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
  const refererHeader = String(ctx?.getHeader?.('referer') || '').trim();
  const secFetchSite = String(ctx?.getHeader?.('sec-fetch-site') || '').trim().toLowerCase();
  const allowedOrigins = Array.isArray(options?.allowedOrigins) ? options.allowedOrigins : [];
  const expectedOrigin = resolveExpectedOrigin(ctx, { trustProxy: Boolean(options?.trustProxy) });
  const originMatches = Boolean(originHeader) && isAllowedOriginHeader(originHeader, expectedOrigin, allowedOrigins);
  const explicitAllowedOriginMatch =
    Boolean(originHeader) && allowedOrigins.length > 0 && isAllowedOriginHeader(originHeader, '', allowedOrigins);
  const refererMatches = Boolean(refererHeader) && isAllowedOriginHeader(refererHeader, expectedOrigin, allowedOrigins);

  // If cookies are present OR caller is not using Bearer token auth, block cross-site / cross-origin requests
  if (hasCookieHeader || !hasBearerAuth) {
    if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      if (!explicitAllowedOriginMatch) {
        throw new ForbiddenException('Cross-site admin mutation rejected by CSRF protection.');
      }
    }
    if (originHeader && !originMatches) {
      throw new ForbiddenException('Cross-origin admin mutation rejected by CSRF protection.');
    }
    // Defense-in-depth (OWASP / Django CsrfViewMiddleware): when Origin is absent, reject explicit cross-origin or malformed Referer
    if (!originHeader && refererHeader && !refererMatches) {
      throw new ForbiddenException('Cross-origin admin mutation (Referer) rejected by CSRF protection.');
    }
  }

  // Cookie-authenticated requests (without Bearer auth) must prove same-origin (or allowedOrigin) or send X-Nulweld-Admin: 1
  if (hasCookieHeader && !hasBearerAuth) {
    const originVerified = originMatches;
    const fetchSiteVerified = secFetchSite === 'same-origin';
    if (!hasAdminHeader && !originVerified && !fetchSiteVerified) {
      throw new ForbiddenException(
        'Cookie-authenticated admin mutations require the "X-Nulweld-Admin: 1" header or same-origin Origin/Sec-Fetch-Site.'
      );
    }
  }
}
