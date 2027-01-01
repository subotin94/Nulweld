// @ts-check
/**
 * `@nulweld/devtools` — Opt-in Nulweld UI Fluent Light/Dark Developer Portal for `@nulweld/server`.
 *
 * Mounts:
 * - `GET <path>`                     Nulweld UI Fluent Interactive Developer Portal HTML shell
 * - `GET <path>/api/manifest.json`   Live introspection JSON (Routes + Schemas + ORM + DI Graph)
 * - `GET <path>/assets/*`            Hardened static asset server (`devtools/client`, `core`, `components`, `styles`)
 *
 * Disabled by default in production (`NODE_ENV === 'production'`) unless `enabled: true` is passed.
 * Pure ES Modules. Zero external dependencies.
 */

import {
  ModuleRef,
  RouteRegistry,
  assertNoPrototypePollution,
  createToken,
  defineController,
  defineModule,
  inject,
  joinPaths,
  normalizePath,
  route,
} from '../server/index.js';
import {
  DEVTOOLS_INTERNAL_CONTROLLER,
  buildDevToolsManifest,
  collectDiGraph,
  collectOrmMetadata,
  collectRouteManifest,
  formatRelationCardinality,
  groupRoutesByModuleAndController,
  isProductionEnv,
  resolveDataSource,
  sanitizeForJson,
} from './introspect.js';
import {
  createDevToolsAssetMiddleware,
  escapeHtml,
  isUnsafeAssetPath,
  isUnsafeTraversalPath,
  renderDevToolsHtml,
  resolveDevToolsAsset,
  safeSerializeJson,
  serveDevToolsAssetResponse,
} from './assets.js';

export const DEVTOOLS_OPTIONS = createToken('DEVTOOLS_OPTIONS');

const HTML_SECURITY_HEADERS = Object.freeze({
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'SAMEORIGIN',
  'x-robots-tag': 'noindex, nofollow',
  'referrer-policy': 'same-origin',
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; form-action 'self'; object-src 'none'; base-uri 'self'",
});

const PREFIX_SEGMENT_RE_SRC = '[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*';
const ROOT_PREFIXED_CANDIDATE_RE = new RegExp(`^\\/${PREFIX_SEGMENT_RE_SRC}(?:\\/${PREFIX_SEGMENT_RE_SRC}){0,3}$`);
const ROOT_PREFIXED_SUBPATH_RE = new RegExp(
  `^\\/(?:${PREFIX_SEGMENT_RE_SRC}\\/){1,4}(?:api\\/manifest\\.json|assets(?:\\/.*)?|client(?:\\/.*)?)$`
);

/**
 * Create a clean `404 Not Found` plain-text response used for runtime-disabled DevTools routes.
 * @returns {Response}
 */
function createNotFoundResponse() {
  return new Response('Not Found', {
    status: 404,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'x-content-type-options': 'nosniff',
    },
  });
}

/**
 * Create a clean `403 Forbidden` plain-text response used for path-traversal rejection.
 * @returns {Response}
 */
function createForbiddenResponse() {
  return new Response('Forbidden', {
    status: 403,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'x-content-type-options': 'nosniff',
    },
  });
}

/**
 * Check whether a normalized suffix matches one of DevTools' own sub-endpoints.
 * @param {string} rest
 * @returns {boolean}
 */
function isDevToolsSubpath(rest) {
  return (
    rest === '' ||
    rest === '/' ||
    rest === '/api/manifest.json' ||
    rest === '/assets' ||
    rest.startsWith('/assets/') ||
    rest === '/client' ||
    rest.startsWith('/client/')
  );
}

/**
 * Check whether a normalized pathname looks like a 1..4 segment static server `globalPrefix`
 * (including dotted version segments like `/api/v1.0`).
 * @param {string} rawPath
 * @returns {boolean}
 */
function isRootPrefixedCandidatePath(rawPath) {
  let pathOnly = String(rawPath || '/').split(/[?#]/, 1)[0].replace(/^https?:\/\/[^/?#]+/i, '') || '/';
  try {
    pathOnly = decodeURIComponent(pathOnly);
  } catch {
    // keep raw
  }
  const normPath = normalizePath(pathOnly);
  return ROOT_PREFIXED_CANDIDATE_RE.test(normPath);
}

/**
 * Compute the maximum number of leading path segments that can belong to a server `globalPrefix`
 * before a DevTools mount or subpath begins, so `hasMatchingNonDevToolsRoute()` never strips
 * past `basePath` (or a DevTools subpath) down to `'/'` and falsely matches a root controller.
 * @param {string} norm
 * @param {string} basePath
 * @returns {number}
 */
function computeDevToolsPrefixLimit(norm, basePath) {
  const segs = norm === '/' ? [] : norm.slice(1).split('/');
  if (segs.length === 0) return 0;

  if (basePath !== '/') {
    const baseSegs = basePath.slice(1).split('/');
    const maxP = Math.min(4, segs.length - baseSegs.length);
    for (let p = 0; p <= maxP; p++) {
      let matchesBase = true;
      for (let i = 0; i < baseSegs.length; i++) {
        if (segs[p + i] !== baseSegs[i]) {
          matchesBase = false;
          break;
        }
      }
      if (!matchesBase) continue;
      const tailSegs = segs.slice(p + baseSegs.length);
      const rest = tailSegs.length === 0 ? '' : `/${tailSegs.join('/')}`;
      if (isDevToolsSubpath(rest)) {
        return p;
      }
    }
    return Math.min(4, Math.max(0, segs.length - 1));
  }

  // Root mount (`basePath === '/'`):
  // If `norm` contains a DevTools subpath (`/api/manifest.json`, `/assets...`, `/client...`),
  // only strip up to the start of that subpath (never down to `'/'`).
  const maxSubP = Math.min(4, segs.length - 1);
  for (let p = 0; p <= maxSubP; p++) {
    const tail = `/${segs.slice(p).join('/')}`;
    if (tail !== '/' && isDevToolsSubpath(tail)) {
      return p;
    }
  }
  return Math.min(4, segs.length);
}

/**
 * Check whether `pathname` matches any non-DevTools controller route (unprefixed or under a
 * 1..4 segment server `globalPrefix` strictly preceding the DevTools mount/subpath) so
 * runtime-disabled DevTools never hijacks unrelated routes ending in `/${basePath}` or user
 * routes under `globalPrefix`, while also never falsely matching a root `GET /` controller.
 * @param {any} runtimeState
 * @param {string} rawPathname
 * @param {string} [basePath='/__devtools']
 * @returns {boolean}
 */
function hasMatchingNonDevToolsRoute(runtimeState, rawPathname, basePath = '/__devtools') {
  const container = runtimeState?.container;
  if (!container || !Array.isArray(container.controllerEntries)) return false;
  const ctrlCount = container.controllerEntries.length;
  if (!runtimeState.nonDevToolsRegistry || runtimeState.nonDevToolsCtrlCount !== ctrlCount) {
    const reg = new RouteRegistry({
      globalPrefix: '',
      versionPrefix: runtimeState.versionPrefix || 'v',
    });
    for (const entry of container.controllerEntries) {
      if (entry?.controllerDef?.[DEVTOOLS_INTERNAL_CONTROLLER]) continue;
      try {
        reg.registerController(
          entry.controllerDef,
          entry.instance,
          entry.moduleNode,
          container,
          entry.setupResult
        );
      } catch {
        // ignore individual controller errors
      }
    }
    runtimeState.nonDevToolsRegistry = reg;
    runtimeState.nonDevToolsCtrlCount = ctrlCount;
  }
  const router = runtimeState.nonDevToolsRegistry.router;
  let pathOnly = String(rawPathname || '/').split(/[?#]/, 1)[0].replace(/^https?:\/\/[^/?#]+/i, '') || '/';
  try {
    pathOnly = decodeURIComponent(pathOnly);
  } catch {
    // keep raw
  }
  const norm = normalizePath(pathOnly);
  const segs = norm === '/' ? [] : norm.slice(1).split('/');
  const maxStrip = computeDevToolsPrefixLimit(norm, basePath);
  for (let strip = 0; strip <= maxStrip; strip++) {
    const candidate = strip === segs.length ? '/' : `/${segs.slice(strip).join('/')}`;
    const m = router.match('GET', candidate);
    if (m.matched || m.status === 405) {
      return true;
    }
  }
  return false;
}

/**
 * Check whether an incoming request pathname targets any route owned by `DevToolsModule`
 * (used to short-circuit all HTTP methods cleanly to `404 Not Found` before guards/405 dispatch
 * if `NODE_ENV` transitions to production after `forRoot()`).
 * @param {string} rawPath
 * @param {string} basePath
 * @param {string} [explicitGlobalPrefix='']
 * @param {{ exactGlobalOnly?: boolean }} [opts]
 * @returns {boolean}
 */
function matchesDevToolsMountPath(rawPath, basePath, explicitGlobalPrefix = '', opts = {}) {
  let pathOnly = String(rawPath || '/').split(/[?#]/, 1)[0].replace(/^https?:\/\/[^/?#]+/i, '') || '/';
  try {
    pathOnly = decodeURIComponent(pathOnly);
  } catch {
    // keep raw pathOnly
  }
  const normPath = normalizePath(pathOnly);
  const normGlobal =
    explicitGlobalPrefix && explicitGlobalPrefix !== '/'
      ? normalizePath(explicitGlobalPrefix)
      : '';
  const exactGlobalOnly = Boolean(opts?.exactGlobalOnly);

  if (basePath === '/') {
    if (!normGlobal) {
      if (isDevToolsSubpath(normPath)) {
        return true;
      }
      if (!exactGlobalOnly && ROOT_PREFIXED_SUBPATH_RE.test(normPath)) {
        return true;
      }
      return false;
    }
    if (normPath === normGlobal) return true;
    if (!normPath.startsWith(`${normGlobal}/`)) return false;
    return isDevToolsSubpath(normPath.slice(normGlobal.length));
  }

  const effectiveBase = normGlobal ? `${normGlobal}${basePath}` : basePath;
  if (normPath === effectiveBase) {
    return true;
  }
  if (normPath.startsWith(`${effectiveBase}/`)) {
    return isDevToolsSubpath(normPath.slice(effectiveBase.length));
  }
  if (!normGlobal && !exactGlobalOnly) {
    const escaped = basePath.slice(1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prefixedRe = new RegExp(
      `^\\/(?:${PREFIX_SEGMENT_RE_SRC}\\/){1,4}${escaped}(?:\\/(?:api\\/manifest\\.json|assets(?:\\/.*)?|client(?:\\/.*)?))?$`
    );
    if (prefixedRe.test(normPath)) {
      return true;
    }
  }
  return false;
}

/**
 * Infer any `globalPrefix` configured on `ResolveServerApp` from the live matched route path.
 * Handles both named mount paths (e.g. `'/__devtools'`) and root mount path (`'/'`).
 * @param {any} ctx
 * @param {string} basePath
 * @param {string} routeSubPath
 * @returns {string}
 */
function inferGlobalPrefix(ctx, basePath, routeSubPath) {
  const rawFullPath = ctx?.route?.fullPath;
  if (typeof rawFullPath !== 'string' || !rawFullPath) return '';
  const fullPath = normalizePath(rawFullPath);
  const expectedSuffix = joinPaths(basePath, routeSubPath);
  if (fullPath === expectedSuffix) return '';
  if (expectedSuffix === '/') {
    return fullPath === '/' ? '' : fullPath;
  }
  if (fullPath.endsWith(expectedSuffix)) {
    const prefix = fullPath.slice(0, fullPath.length - expectedSuffix.length);
    if (prefix === '' || prefix === '/') return '';
    if (!prefix.startsWith('/')) return '';
    return normalizePath(prefix);
  }
  return '';
}

/**
 * Injectable runtime service powering `DevToolsModule`.
 */
export class DevToolsService {
  /**
   * @param {{
   *   path: string,
   *   enabled: boolean,
   *   explicitEnabled?: boolean,
   *   title: string,
   *   dataSource?: any,
   *   routeRegistry?: any,
   *   globalPrefix?: string,
   *   versionPrefix?: string,
   *   includeInternalRoutes?: boolean,
   *   personas?: Array<{ label: string, token?: string, headers?: Record<string, string>, description?: string }>,
   *   defaultTheme?: 'default' | 'dark',
   * }} options
   * @param {any} [moduleRef]
   * @param {{ disabled: boolean }} [runtimeState]
   */
  constructor(options, moduleRef = null, runtimeState = { disabled: !options?.enabled }) {
    this.options = options;
    this._moduleRef = moduleRef || inject(ModuleRef, { optional: true }) || null;
    this._runtimeState = /** @type {any} */ (runtimeState);
    if (this._runtimeState && this._moduleRef?._container) {
      this._runtimeState.container = this._moduleRef._container;
    }
    /** @type {{ cacheKey: string, value: { routes: any[], routeGroups: any[] } } | null} */
    this._cachedRoutes = null;
  }

  /**
   * Lifecycle hook: re-check production environment (`NODE_ENV` `'production'` / `'prod'`) at module init time
   * (catches late `.env` loads or `NODE_ENV` changes after `forRoot()` was called).
   */
  onModuleInit() {
    if (this._runtimeState && this._moduleRef?._container) {
      this._runtimeState.container = this._moduleRef._container;
    }
    if (!this.options.explicitEnabled && isProductionEnv()) {
      this._runtimeState.disabled = true;
      this.options.enabled = false;
      if (this._runtimeState.routeMap && typeof this._runtimeState.routeMap === 'object') {
        for (const key of Object.keys(this._runtimeState.routeMap)) {
          delete this._runtimeState.routeMap[key];
        }
        this._runtimeState.routesMounted = false;
      }
    }
  }

  /**
   * Whether DevTools is currently disabled at runtime (e.g. `NODE_ENV` became `'production'` / `'prod'`
   * after `forRoot()` without explicit `enabled: true`).
   * @returns {boolean}
   */
  isRuntimeDisabled() {
    if (this._runtimeState.disabled) return true;
    if (!this.options.explicitEnabled && isProductionEnv()) {
      this._runtimeState.disabled = true;
      return true;
    }
    return false;
  }

  /**
   * Return the underlying `ModuleContainer` if attached to a `@nulweld/server` app.
   */
  get container() {
    return this._moduleRef?._container || null;
  }

  /**
   * Resolve routes from explicit `routeRegistry` live, or cache the compiled fallback
   * `RouteRegistry` snapshot so repeated manifest polls never re-invoke `controller.setup()`.
   * @param {string} inferredPrefix
   */
  _getRouteSnapshot(inferredPrefix) {
    if (this.options.routeRegistry && typeof this.options.routeRegistry.getRouteManifest === 'function') {
      return collectRouteManifest(this.container, {
        routeRegistry: this.options.routeRegistry,
        globalPrefix: inferredPrefix,
        versionPrefix: this.options.versionPrefix || 'v',
        includeInternalRoutes: Boolean(this.options.includeInternalRoutes),
      });
    }

    const ctrlCount = Array.isArray(this.container?.controllerEntries)
      ? this.container.controllerEntries.length
      : 0;
    const cacheKey = `${inferredPrefix}|${this.options.versionPrefix || 'v'}|${Boolean(this.options.includeInternalRoutes)}|${ctrlCount}`;

    if (this._cachedRoutes && this._cachedRoutes.cacheKey === cacheKey) {
      return this._cachedRoutes.value;
    }

    const compiled = collectRouteManifest(this.container, {
      globalPrefix: inferredPrefix,
      versionPrefix: this.options.versionPrefix || 'v',
      includeInternalRoutes: Boolean(this.options.includeInternalRoutes),
    });
    this._cachedRoutes = { cacheKey, value: compiled };
    return compiled;
  }

  /**
   * Build the live introspection manifest JSON object for `GET <path>/api/manifest.json`.
   * Route metadata is cached on container fallback (avoiding repeated `setup()` calls),
   * while ORM entities/migrations and DI graph remain live on every call.
   * @param {any} [ctx]
   */
  async getManifest(ctx = null) {
    const inferredPrefix =
      this.options.globalPrefix !== undefined
        ? this.options.globalPrefix
        : inferGlobalPrefix(ctx, this.options.path, '/api/manifest.json');

    const effectiveBasePath = inferredPrefix
      ? joinPaths(inferredPrefix, this.options.path)
      : this.options.path;

    const precomputedRoutes = this._getRouteSnapshot(inferredPrefix);

    return buildDevToolsManifest({
      container: this.container,
      routeRegistry: this.options.routeRegistry,
      precomputedRoutes,
      dataSource: this.options.dataSource,
      title: this.options.title,
      basePath: effectiveBasePath,
      globalPrefix: inferredPrefix,
      versionPrefix: this.options.versionPrefix || 'v',
      includeInternalRoutes: Boolean(this.options.includeInternalRoutes),
      personas: this.options.personas,
    });
  }

  /**
   * Render the Developer Portal HTML shell for `GET <path>`.
   * @param {any} [ctx]
   * @returns {string}
   */
  renderHtml(ctx = null) {
    const inferredPrefix =
      this.options.globalPrefix !== undefined
        ? this.options.globalPrefix
        : inferGlobalPrefix(ctx, this.options.path, '/');

    const effectiveBasePath = inferredPrefix
      ? joinPaths(inferredPrefix, this.options.path)
      : this.options.path;

    return renderDevToolsHtml({
      title: this.options.title,
      basePath: effectiveBasePath,
      defaultTheme: this.options.defaultTheme,
    });
  }
}

/**
 * Dynamic NestJS-style `DevToolsModule` (`DevToolsModule.forRoot(options?)`).
 *
 * Disabled automatically when `process.env.NODE_ENV === 'production'` unless `enabled: true`
 * is explicitly configured — mounting zero controllers, zero routes, and zero middleware.
 */
export const DevToolsModule = {
  /**
   * @param {{
   *   path?: string,
   *   enabled?: boolean,
   *   title?: string,
   *   dataSource?: any,
   *   routeRegistry?: any,
   *   globalPrefix?: string,
   *   versionPrefix?: string,
   *   includeInternalRoutes?: boolean,
   *   personas?: Array<{ label: string, token?: string, headers?: Record<string, string>, description?: string }>,
   *   defaultTheme?: 'default' | 'dark',
   *   guards?: any[],
   *   public?: boolean,
   *   protectUi?: boolean,
   *   global?: boolean,
   * }} [options]
   */
  forRoot(options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('[@nulweld/devtools] DevToolsModule.forRoot(options) requires an options object.');
    }
    assertNoPrototypePollution(options, 'DevToolsModule.forRoot options');

    let rawMountPath = '';
    if (options.path !== undefined) {
      if (typeof options.path !== 'string') {
        throw new TypeError('[@nulweld/devtools] DevToolsModule.forRoot(): `path` must be a string.');
      }
      if (/[\x00-\x1f\x7f]/.test(options.path) || /[?#]/.test(options.path)) {
        throw new Error(
          `[@nulweld/devtools] DevToolsModule.forRoot(): unsafe mount path ${JSON.stringify(options.path)} rejected.`
        );
      }
      rawMountPath = options.path.trim();
      if (options.path.length > 0 && !rawMountPath) {
        throw new Error(
          `[@nulweld/devtools] DevToolsModule.forRoot(): unsafe mount path ${JSON.stringify(options.path)} rejected.`
        );
      }
      if (
        rawMountPath &&
        (/^[a-z][a-z0-9+.-]*:/i.test(rawMountPath) ||
          rawMountPath.startsWith('//') ||
          isUnsafeAssetPath(rawMountPath))
      ) {
        throw new Error(
          `[@nulweld/devtools] DevToolsModule.forRoot(): unsafe mount path "${rawMountPath}" rejected.`
        );
      }
    }

    const basePath = normalizePath(rawMountPath || '/__devtools');
    const explicitEnabled = options.enabled !== undefined;
    const enabled = explicitEnabled
      ? Boolean(options.enabled)
      : !isProductionEnv();
    const title = String(options.title || 'Nulweld API Explorer');
    const isGlobal = options.global ?? false;
    const customGuards = Array.isArray(options.guards) ? options.guards.filter(Boolean) : [];
    // Never implicitly bypass global AuthGuard; only mark routes public when explicitly opted in via `public: true`.
    const isPublicRoute = options.public === true;
    // Default `true` protects UI shell/assets with guards too; set `false` for Bearer-only apps so the built-in auth screen can load while `/api/manifest.json` remains guarded.
    const protectUi = options.protectUi !== false;
    if (isPublicRoute && customGuards.length > 0) {
      // `public: true` marks the routes @Public(), and the built-in AuthGuard / RequireRoles /
      // RequirePermissions all pass on public routes: the guards would silently do nothing.
      throw new Error(
        '[@nulweld/devtools] DevToolsModule.forRoot(): `public: true` cannot be combined with `guards`. ' +
          'Public routes bypass AuthGuard and RBAC guards, so the supplied guards would not protect DevTools. ' +
          'Remove `public: true` to enforce the guards, or remove `guards` to leave DevTools open.'
      );
    }

    const normalizedOptions = {
      path: basePath,
      enabled,
      explicitEnabled,
      title,
      dataSource: options.dataSource ?? null,
      routeRegistry: options.routeRegistry ?? null,
      globalPrefix: options.globalPrefix,
      versionPrefix: options.versionPrefix || 'v',
      includeInternalRoutes: Boolean(options.includeInternalRoutes),
      personas: Array.isArray(options.personas) ? options.personas : [],
      defaultTheme: /** @type {'default' | 'dark'} */ (options.defaultTheme === 'dark' ? 'dark' : 'default'),
      public: isPublicRoute,
      protectUi,
    };

    // Production safety guard: mount ZERO routes, controllers, or middleware when disabled.
    if (!enabled) {
      return {
        module: defineModule({ name: 'DevToolsModule', global: isGlobal }),
        global: isGlobal,
        controllers: [],
        middleware: [],
        providers: [
          { provide: DEVTOOLS_OPTIONS, useValue: normalizedOptions },
        ],
        exports: [DEVTOOLS_OPTIONS],
      };
    }

    if (isProductionEnv() && customGuards.length === 0) {
      const guardContext = isPublicRoute
        ? 'with `public: true` and no `guards`'
        : 'without explicit `guards`';
      console.warn(
        `[@nulweld/devtools] Security warning: DevToolsModule is explicitly enabled in production ${guardContext} at "${basePath}". Configure authentication/RBAC \`guards\` or disable DevTools in production.`
      );
    }

    const runtimeState = {
      disabled: false,
      routesMounted: false,
      /** @type {Record<string, any> | null} */
      routeMap: null,
      /** @type {string | null} */
      inferredGlobalPrefix: null,
      /** @type {any} */
      container: null,
      versionPrefix: normalizedOptions.versionPrefix,
      /** @type {any} */
      nonDevToolsRegistry: null,
      nonDevToolsCtrlCount: -1,
    };
    const uiGuards = protectUi ? customGuards : [];
    const uiPublic = protectUi ? isPublicRoute : true;

    const DevToolsController = defineController(basePath, {
      name: 'DevToolsController',
      tags: ['DevTools'],
      setup() {
        const service = inject(DevToolsService);
        if (service.isRuntimeDisabled()) {
          runtimeState.routesMounted = false;
          runtimeState.routeMap = null;
          return {};
        }

        const routeMap = {
          portal: route.get('/', {
            summary: 'Nulweld Developer Portal UI',
            guards: uiGuards,
            public: uiPublic,
            handler: (ctx) => {
              if (service.isRuntimeDisabled()) {
                return createNotFoundResponse();
              }
              const rawUrl = String(ctx?.rawUrl || ctx?.request?.url || ctx?.url?.pathname || '');
              if (rawUrl && isUnsafeTraversalPath(rawUrl)) {
                return createForbiddenResponse();
              }
              if (options.globalPrefix === undefined && runtimeState.inferredGlobalPrefix === null) {
                runtimeState.inferredGlobalPrefix = inferGlobalPrefix(ctx, basePath, '/');
              }
              const html = service.renderHtml(ctx);
              return new Response(html, {
                status: 200,
                headers: HTML_SECURITY_HEADERS,
              });
            },
          }),

          manifest: route.get('/api/manifest.json', {
            summary: 'Live Nulweld Server, Schema, ORM, and DI Introspection Manifest',
            guards: customGuards,
            public: isPublicRoute,
            handler: async (ctx) => {
              if (service.isRuntimeDisabled()) {
                return createNotFoundResponse();
              }
              const rawUrl = String(ctx?.rawUrl || ctx?.request?.url || ctx?.url?.pathname || '');
              if (rawUrl && isUnsafeTraversalPath(rawUrl)) {
                return createForbiddenResponse();
              }
              if (options.globalPrefix === undefined && runtimeState.inferredGlobalPrefix === null) {
                runtimeState.inferredGlobalPrefix = inferGlobalPrefix(ctx, basePath, '/api/manifest.json');
              }
              const manifest = await service.getManifest(ctx);
              return new Response(JSON.stringify(manifest), {
                status: 200,
                headers: {
                  'content-type': 'application/json; charset=utf-8',
                  'cache-control': 'no-store',
                  'x-content-type-options': 'nosniff',
                },
              });
            },
          }),

          assets: route.get('/assets/*filepath', {
            summary: 'DevTools static portal assets',
            guards: uiGuards,
            public: uiPublic,
            handler: (ctx) => {
              if (service.isRuntimeDisabled()) {
                return createNotFoundResponse();
              }
              if (options.globalPrefix === undefined && runtimeState.inferredGlobalPrefix === null) {
                runtimeState.inferredGlobalPrefix = inferGlobalPrefix(ctx, basePath, '/assets/*filepath');
              }
              return serveDevToolsAssetResponse(ctx, String(ctx.params?.filepath || ''));
            },
          }),

          clientAssets: route.get('/client/*filepath', {
            summary: 'DevTools client portal assets',
            guards: uiGuards,
            public: uiPublic,
            handler: (ctx) => {
              if (service.isRuntimeDisabled()) {
                return createNotFoundResponse();
              }
              if (options.globalPrefix === undefined && runtimeState.inferredGlobalPrefix === null) {
                runtimeState.inferredGlobalPrefix = inferGlobalPrefix(ctx, basePath, '/client/*filepath');
              }
              return serveDevToolsAssetResponse(ctx, `client/${String(ctx.params?.filepath || '')}`);
            },
          }),
        };

        runtimeState.routesMounted = true;
        runtimeState.routeMap = routeMap;
        return routeMap;
      },
    });

    // Tag internal controller so API Explorer excludes DevTools' own internal routes by default
    /** @type {any} */ (DevToolsController)[DEVTOOLS_INTERNAL_CONTROLLER] = true;

    // Middleware strictly blocks raw traversal/unsafe paths BEFORE URL normalization collapses `..`,
    // while clean asset requests always flow through DevToolsController so global & module guards apply.
    // When runtime-disabled (e.g. late `NODE_ENV=production`), short-circuit ALL HTTP methods targeting
    // DevTools routes directly to `404 Not Found` before guards/router 405 dispatch so no 405/401 oracle exists,
    // without hijacking unrelated routes ending in `/${basePath}`.
    const innerAssetMiddleware = createDevToolsAssetMiddleware({
      basePath,
      globalPrefix: options.globalPrefix,
      rejectTraversalOnly: true,
    });
    const assetMiddleware = async (ctx, next) => {
      if (runtimeState.disabled || (!explicitEnabled && isProductionEnv())) {
        runtimeState.disabled = true;
        if (!runtimeState.routesMounted) {
          return next();
        }

        const pathname = String(ctx?.url?.pathname || '');
        const rawUrl = String(ctx?.rawUrl || ctx?.request?.url || '');
        const knownGlobalPrefix =
          options.globalPrefix !== undefined
            ? (options.globalPrefix && options.globalPrefix !== '/' ? normalizePath(options.globalPrefix) : '')
            : typeof options.routeRegistry?.globalPrefix === 'string'
              ? (options.routeRegistry.globalPrefix && options.routeRegistry.globalPrefix !== '/'
                  ? normalizePath(options.routeRegistry.globalPrefix)
                  : '')
              : runtimeState.inferredGlobalPrefix;

        const targetsDevTools =
          knownGlobalPrefix !== null
            ? (
                matchesDevToolsMountPath(pathname, basePath, knownGlobalPrefix, { exactGlobalOnly: true }) ||
                (rawUrl && matchesDevToolsMountPath(rawUrl, basePath, knownGlobalPrefix, { exactGlobalOnly: true }))
              )
            : basePath === '/'
              ? false
              : (
                  matchesDevToolsMountPath(pathname, basePath, '', { exactGlobalOnly: true }) ||
                  (rawUrl && matchesDevToolsMountPath(rawUrl, basePath, '', { exactGlobalOnly: true })) ||
                  (!hasMatchingNonDevToolsRoute(runtimeState, pathname, basePath) &&
                    (matchesDevToolsMountPath(pathname, basePath, '') ||
                      (rawUrl && matchesDevToolsMountPath(rawUrl, basePath, ''))))
                );

        if (targetsDevTools) {
          return createNotFoundResponse();
        }

        const res = await next();
        if (ctx?.route?.moduleName === 'DevToolsModule' && ctx?.route?.controllerName === 'DevToolsController') {
          runtimeState.inferredGlobalPrefix = inferGlobalPrefix(ctx, basePath, ctx.route.path || '/');
          if (res?.body && typeof res.body.cancel === 'function') {
            res.body.cancel().catch(() => {});
          }
          return createNotFoundResponse();
        }
        if (
          res &&
          res.status === 405 &&
          basePath === '/' &&
          knownGlobalPrefix === null &&
          !hasMatchingNonDevToolsRoute(runtimeState, pathname, basePath) &&
          (matchesDevToolsMountPath(pathname, '/', '') ||
            (rawUrl && matchesDevToolsMountPath(rawUrl, '/', '')) ||
            isRootPrefixedCandidatePath(pathname))
        ) {
          if (res.body && typeof res.body.cancel === 'function') {
            res.body.cancel().catch(() => {});
          }
          return createNotFoundResponse();
        }
        return res;
      }
      return innerAssetMiddleware(ctx, next);
    };

    return {
      module: defineModule({ name: 'DevToolsModule', global: isGlobal }),
      global: isGlobal,
      controllers: [DevToolsController],
      middleware: [assetMiddleware],
      providers: [
        { provide: DEVTOOLS_OPTIONS, useValue: normalizedOptions },
        {
          provide: DevToolsService,
          inject: [ModuleRef],
          useFactory: (moduleRef) => new DevToolsService(normalizedOptions, moduleRef, runtimeState),
        },
      ],
      exports: [DEVTOOLS_OPTIONS, DevToolsService],
    };
  },
};

export {
  DEVTOOLS_INTERNAL_CONTROLLER,
  buildDevToolsManifest,
  collectDiGraph,
  collectOrmMetadata,
  collectRouteManifest,
  formatRelationCardinality,
  groupRoutesByModuleAndController,
  resolveDataSource,
  sanitizeForJson,
  createDevToolsAssetMiddleware,
  escapeHtml,
  isUnsafeAssetPath,
  renderDevToolsHtml,
  resolveDevToolsAsset,
  safeSerializeJson,
  serveDevToolsAssetResponse,
};
