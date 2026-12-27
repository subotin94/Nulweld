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
  'referrer-policy': 'same-origin',
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; object-src 'none'; base-uri 'self'",
});

/**
 * Check whether an incoming request pathname targets any route owned by `DevToolsModule`
 * (used to short-circuit all HTTP methods cleanly to `404 Not Found` before guards/405 dispatch
 * if `NODE_ENV` transitions to production after `forRoot()`).
 * @param {string} rawPath
 * @param {string} basePath
 * @param {string} [explicitGlobalPrefix='']
 * @returns {boolean}
 */
function matchesDevToolsMountPath(rawPath, basePath, explicitGlobalPrefix = '') {
  const pathOnly = String(rawPath || '/').split(/[?#]/, 1)[0].replace(/^https?:\/\/[^/?#]+/i, '') || '/';
  const normPath = normalizePath(pathOnly);
  const normGlobal =
    explicitGlobalPrefix && explicitGlobalPrefix !== '/'
      ? normalizePath(explicitGlobalPrefix)
      : '';

  if (basePath === '/') {
    if (!normGlobal) {
      return (
        normPath === '/' ||
        normPath === '/api/manifest.json' ||
        normPath === '/assets' ||
        normPath.startsWith('/assets/') ||
        normPath === '/client' ||
        normPath.startsWith('/client/')
      );
    }
    if (normPath === normGlobal) return true;
    if (!normPath.startsWith(`${normGlobal}/`)) return false;
    const rest = normPath.slice(normGlobal.length);
    return (
      rest === '/api/manifest.json' ||
      rest === '/assets' ||
      rest.startsWith('/assets/') ||
      rest === '/client' ||
      rest.startsWith('/client/')
    );
  }

  const effectiveBase = normGlobal ? `${normGlobal}${basePath}` : basePath;
  if (normPath === effectiveBase || normPath.startsWith(`${effectiveBase}/`)) {
    return true;
  }
  if (!normGlobal) {
    const escaped = basePath.slice(1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prefixedRe = new RegExp(`^\\/(?:[A-Za-z0-9_-]+\\/){1,4}${escaped}(?:\\/.*|$)`);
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
    this._runtimeState = runtimeState;
    /** @type {{ cacheKey: string, value: { routes: any[], routeGroups: any[] } } | null} */
    this._cachedRoutes = null;
  }

  /**
   * Lifecycle hook: re-check production environment (`NODE_ENV` `'production'` / `'prod'`) at module init time
   * (catches late `.env` loads or `NODE_ENV` changes after `forRoot()` was called).
   */
  onModuleInit() {
    if (!this.options.explicitEnabled && isProductionEnv()) {
      this._runtimeState.disabled = true;
      this.options.enabled = false;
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
    const basePath = normalizePath(options.path || '/__devtools');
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

    const runtimeState = { disabled: false };
    const uiGuards = protectUi ? customGuards : [];
    const uiPublic = protectUi ? isPublicRoute : true;

    const DevToolsController = defineController(basePath, {
      name: 'DevToolsController',
      tags: ['DevTools'],
      setup() {
        const service = inject(DevToolsService);

        return {
          portal: route.get('/', {
            summary: 'Nulweld Developer Portal UI',
            guards: uiGuards,
            public: uiPublic,
            handler: (ctx) => {
              if (service.isRuntimeDisabled()) {
                return new Response('Not Found', { status: 404 });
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
                return new Response('Not Found', { status: 404 });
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
                return new Response('Not Found', { status: 404 });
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
                return new Response('Not Found', { status: 404 });
              }
              return serveDevToolsAssetResponse(ctx, `client/${String(ctx.params?.filepath || '')}`);
            },
          }),
        };
      },
    });

    // Tag internal controller so API Explorer excludes DevTools' own internal routes by default
    /** @type {any} */ (DevToolsController)[DEVTOOLS_INTERNAL_CONTROLLER] = true;

    // Middleware strictly blocks raw traversal/unsafe paths BEFORE URL normalization collapses `..`,
    // while clean asset requests always flow through DevToolsController so global & module guards apply.
    // When runtime-disabled (e.g. late `NODE_ENV=production`), short-circuit ALL HTTP methods targeting
    // DevTools routes directly to `404 Not Found` before guards/router 405 dispatch so no 405/401 oracle exists.
    const innerAssetMiddleware = createDevToolsAssetMiddleware({
      basePath,
      globalPrefix: options.globalPrefix,
      rejectTraversalOnly: true,
    });
    const assetMiddleware = (ctx, next) => {
      if (runtimeState.disabled || (!explicitEnabled && isProductionEnv())) {
        runtimeState.disabled = true;
        const pathname = String(ctx?.url?.pathname || '');
        const rawUrl = String(ctx?.rawUrl || ctx?.request?.url || '');
        if (
          matchesDevToolsMountPath(pathname, basePath, options.globalPrefix || '') ||
          (rawUrl && matchesDevToolsMountPath(rawUrl, basePath, options.globalPrefix || ''))
        ) {
          return new Response('Not Found', {
            status: 404,
            headers: {
              'content-type': 'text/plain; charset=utf-8',
              'x-content-type-options': 'nosniff',
            },
          });
        }
        return next();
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
