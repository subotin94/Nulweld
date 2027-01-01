// @ts-check
/**
 * `ResolveServerApp` & `createServer(AppModule, options?)` — Top-level server kernel
 * orchestrating DI compilation, routing, request pipeline, HTTP/1.1 & HTTP/2 adapters,
 * RFC 6455 WebSocket gateways, graceful SIGTERM/SIGINT shutdown, and `[Symbol.asyncDispose]`.
 * Zero external dependencies.
 */

import { ASYNC_DISPOSE, isProductionEnv } from './compat.js';
import { ModuleContainer } from './module.js';
import { RouteRegistry } from './controller.js';
import { RequestPipeline } from './pipeline.js';
import { NodeHttpAdapter } from './http-adapter.js';
import { NodeHttp2Adapter } from './http2-adapter.js';
import { WebSocketGatewayRuntime, WebSocketServer } from './realtime.js';
import { EventBus } from './events.js';
import { Logger } from './logger.js';

const MIDDLEWARE_CLOSE = Symbol.for('nulweld.middleware.close');

/**
 * Full Nulweld Server application instance.
 * Supports socketless `app.fetch(request)`, live `app.listen(port)`, graceful shutdown,
 * `@nulweld/devtools` introspection (`getModuleGraph`, `getRouteManifest`), and Node 24
 * `await using app = await createServer(AppModule)` via `[Symbol.asyncDispose]()`.
 */
export class ResolveServerApp {
  /**
   * @param {any} rootModule
   * @param {{
   *   adapter?: 'http' | 'http2' | NodeHttpAdapter | NodeHttp2Adapter,
   *   tls?: { key: string | Buffer, cert: string | Buffer, ca?: string | Buffer },
   *   globalPrefix?: string,
   *   versionPrefix?: string,
   *   logger?: Logger | ConstructorParameters<typeof Logger>[0],
   *   accessLog?: boolean,
   *   exposeInternalErrors?: boolean,
   *   bodyOptions?: Record<string, any>,
   *   shutdownHooks?: boolean,
   *   drainTimeoutMs?: number,
   *   shutdownTimeoutMs?: number,
   *   errorFormat?: 'problem' | 'nest',
   *   postStatus?: number,
   *   trustProxy?: boolean | number | ((ip: string, hopIndex: number) => boolean),
   *   parseBodyBeforeGuards?: boolean,
   *   overrides?: Map<any, any>,
   * }} [options]
   */
  constructor(rootModule, options = {}) {
    this._rootModule = rootModule;
    this._options = options;

    this.logger = options.logger instanceof Logger
      ? options.logger
      : new Logger({ context: 'ResolveServer', ...(options.logger || {}) });

    this.eventBus = new EventBus();
    this.container = new ModuleContainer({
      logger: this.logger,
      overrides: options.overrides,
      coreProviders: [{ provide: EventBus, useValue: this.eventBus }],
    });

    this.routeRegistry = new RouteRegistry({
      globalPrefix: options.globalPrefix || '',
      versionPrefix: options.versionPrefix || 'v',
      onDuplicateRoute: options.onDuplicateRoute,
      logger: this.logger,
    });

    this.pipeline = new RequestPipeline({
      container: this.container,
      routeRegistry: this.routeRegistry,
      logger: this.logger,
      exposeInternalErrors: options.exposeInternalErrors ?? !isProductionEnv(),
      accessLog: options.accessLog ?? false,
      bodyOptions: options.bodyOptions,
      errorFormat: options.errorFormat,
      postStatus: options.postStatus,
      trustProxy: options.trustProxy,
      parseBodyBeforeGuards: options.parseBodyBeforeGuards,
    });
    this.routeRegistry.getGlobalGuards = () => this.pipeline.globalGuards;
    this.routeRegistry.defaultPostStatus = this.pipeline.postStatus;

    if (options.adapter && typeof options.adapter === 'object') {
      this.adapter = options.adapter;
    } else if (options.adapter === 'http2') {
      this.adapter = new NodeHttp2Adapter({ tls: options.tls });
    } else {
      this.adapter = new NodeHttpAdapter({ tls: options.tls });
    }

    this.wsServer = new WebSocketServer();
    if (typeof (/** @type {any} */ (this.adapter)).onUpgrade === 'function') {
      (/** @type {any} */ (this.adapter)).onUpgrade((req, socket, head) =>
        this.wsServer.handleUpgrade(req, socket, head)
      );
    }

    this._initialized = false;
    /** @type {Promise<ResolveServerApp> | null} */
    this._initPromise = null;
    this._closed = false;
    /** @type {Promise<void> | null} */
    this._closePromise = null;
    /** @type {string | null} */
    this.url = null;
    /** @type {number | null} */
    this.port = null;
    /** @type {Array<{ signal: string, listener: () => void }>} */
    this._signalHandlers = [];
    this._compiled = false;
    /** @type {any} */
    this._compileError = null;
    this._wired = false;
  }

  /**
   * Compile the module graph, register all routes/middleware/gateways, and run lifecycle hooks.
   * Deduplicates concurrent calls via `_initPromise` and stays idempotent if a previous `bootstrap()` failed.
   */
  async init() {
    if (this._initialized) return this;
    if (this._compileError) {
      throw new Error(
        `ResolveServerApp cannot retry init() after partial module compilation failure: ${/** @type {Error} */ (this._compileError)?.message || this._compileError}`,
        { cause: this._compileError }
      );
    }
    if (this._initPromise) return this._initPromise;

    this._initPromise = (async () => {
      try {
        if (!this._compiled) {
          try {
            await this.container.compile(this._rootModule);
          } catch (compileErr) {
            this._compileError = compileErr;
            throw compileErr;
          }
          this._compiled = true;
        }

        if (!this._wired) {
          // Register module-declared middlewares (e.g. StaticAssetsModule, SsrModule)
          for (const entry of this.container.moduleMiddlewares) {
            this.pipeline.useMiddleware(entry.middleware);
          }

          // Register all controller routes
          this.routeRegistry.registerFromContainer(this.container);

          // Register all module-declared WebSocket gateways (reusing precomputed setup handlers)
          for (const gwEntry of this.container.gatewayEntries) {
            const runtime = new WebSocketGatewayRuntime(
              gwEntry.instance,
              gwEntry.moduleNode,
              this.container,
              gwEntry.setupResult
            );
            // Upgrades run the app's global guards too (they never reach the HTTP pipeline).
            runtime.getGlobalGuards = () => this.pipeline.globalGuards;
            this.wsServer.addGateway(runtime);
          }
          this._wired = true;
        }

        await this.container.bootstrap();
        this._initialized = true;
        if (this._options.shutdownHooks) {
          this.enableShutdownHooks();
        }
        return this;
      } catch (err) {
        this._initPromise = null;
        throw err;
      }
    })();

    return this._initPromise;
  }

  /**
   * Register middleware globally or scoped to `path` / `exclude` patterns.
   * @param {Function | { use: Function, path?: any, exclude?: any }} middleware
   * @param {{ path?: any, exclude?: any }} [opts]
   */
  use(middleware, opts) {
    this.pipeline.useMiddleware(middleware, opts);
    return this;
  }

  /** @param {...any} guards */
  useGlobalGuards(...guards) {
    this.pipeline.globalGuards.push(...guards.flat().filter(Boolean));
    return this;
  }

  /** @param {...any} interceptors */
  useGlobalInterceptors(...interceptors) {
    this.pipeline.globalInterceptors.push(...interceptors.flat().filter(Boolean));
    return this;
  }

  /** @param {...any} pipes */
  useGlobalPipes(...pipes) {
    this.pipeline.globalPipes.push(...pipes.flat().filter(Boolean));
    return this;
  }

  /** @param {...any} filters */
  useGlobalFilters(...filters) {
    this.pipeline.globalFilters.push(...filters.flat().filter(Boolean));
    return this;
  }

  /**
   * Register an app-level `onModuleInit` callback (also accessible via `onInit`).
   * @param {() => any} fn
   */
  onModuleInit(fn) {
    this.container.registerAppLifecycleHook('onModuleInit', fn);
    return this;
  }

  /**
   * Alias for `app.onModuleInit(fn)`.
   * @param {() => any} fn
   */
  onInit(fn) {
    return this.onModuleInit(fn);
  }

  /**
   * Register an app-level `onApplicationBootstrap` callback (also accessible via `onBootstrap`).
   * @param {() => any} fn
   */
  onApplicationBootstrap(fn) {
    this.container.registerAppLifecycleHook('onApplicationBootstrap', fn);
    return this;
  }

  /**
   * Alias for `app.onApplicationBootstrap(fn)`.
   * @param {() => any} fn
   */
  onBootstrap(fn) {
    return this.onApplicationBootstrap(fn);
  }

  /**
   * Register an app-level `beforeApplicationShutdown(signal?)` callback.
   * @param {(signal?: string) => any} fn
   */
  beforeApplicationShutdown(fn) {
    this.container.registerAppLifecycleHook('beforeApplicationShutdown', fn);
    return this;
  }

  /**
   * Register an app-level `onModuleDestroy` callback (also accessible via `onDestroy`).
   * @param {() => any} fn
   */
  onModuleDestroy(fn) {
    this.container.registerAppLifecycleHook('onModuleDestroy', fn);
    return this;
  }

  /**
   * Alias for `app.onModuleDestroy(fn)`.
   * @param {() => any} fn
   */
  onDestroy(fn) {
    return this.onModuleDestroy(fn);
  }

  /**
   * Register an app-level `onApplicationShutdown(signal?)` callback (also accessible via `onShutdown`).
   * @param {(signal?: string) => any} fn
   */
  onApplicationShutdown(fn) {
    this.container.registerAppLifecycleHook('onApplicationShutdown', fn);
    return this;
  }

  /**
   * Alias for `app.onApplicationShutdown(fn)`.
   * @param {(signal?: string) => any} fn
   */
  onShutdown(fn) {
    return this.onApplicationShutdown(fn);
  }

  /**
   * Dynamically register a WebSocket gateway (`defineGateway(...)`).
   * @param {any} gatewayDef
   */
  registerGateway(gatewayDef) {
    const runtime = new WebSocketGatewayRuntime(gatewayDef, this.container.rootModule, this.container);
    // Same wiring as module-declared gateways: upgrades run the app's global guards.
    runtime.getGlobalGuards = () => this.pipeline.globalGuards;
    this.wsServer.addGateway(runtime);
    return runtime;
  }

  /**
   * Register graceful `SIGTERM` / `SIGINT` shutdown hooks.
   * @param {string[]} [signals]
   */
  enableShutdownHooks(signals = ['SIGTERM', 'SIGINT']) {
    for (const sig of signals) {
      if (this._signalHandlers.some((h) => h.signal === sig)) continue;
      const listener = () => {
        // A hung shutdown hook must not leave a process that ignores SIGTERM forever: force the
        // exit once the drain window plus a grace period has passed. Unref'd, so it never keeps
        // an otherwise finished process alive.
        const graceMs = (this._options.drainTimeoutMs ?? 5000) + (this._options.shutdownTimeoutMs ?? 10000);
        const forceExit = setTimeout(() => {
          this.logger.error(`Shutdown after ${sig} did not finish within ${graceMs} ms; forcing exit`);
          process.exit(1);
        }, graceMs);
        forceExit.unref();
        this.close(sig).then(
          () => clearTimeout(forceExit),
          (err) => {
            clearTimeout(forceExit);
            this.logger.error(`Error during shutdown after ${sig}`, { err });
            process.exitCode = 1;
          },
        );
      };
      process.once(/** @type {any} */ (sig), listener);
      this._signalHandlers.push({ signal: sig, listener });
    }
    return this;
  }

  /**
   * Socketless entrypoint executing a Web `Request` (or path string + RequestInit)
   * through the entire server pipeline in memory without opening a TCP socket.
   * @param {Request | string} requestOrPath
   * @param {RequestInit & { json?: any }} [init]
   * @param {{ ip?: string, rawUrl?: string }} [transportMeta]
   * @returns {Promise<Response>}
   */
  async fetch(requestOrPath, init, transportMeta) {
    if (!this._initialized) {
      await this.init();
    }
    let req;
    let rawUrl;
    if (requestOrPath instanceof Request) {
      req = requestOrPath;
      rawUrl = /^https?:\/\//i.test(requestOrPath.url)
        ? requestOrPath.url.replace(/^https?:\/\/[^/?#\\]+/i, '') || '/'
        : requestOrPath.url;
    } else {
      const inputStr = String(requestOrPath);
      const isAbsHttp = /^https?:\/\//i.test(inputStr);
      rawUrl = isAbsHttp
        ? inputStr.replace(/^https?:\/\/[^/?#\\]+/i, '') || '/'
        : inputStr;
      const urlStr = isAbsHttp
        ? inputStr
        : `http://nulweld.local${inputStr.startsWith('/') ? '' : '/'}${inputStr}`;
      /** @type {RequestInit} */
      const reqInit = { ...(init || {}) };
      if (init && 'json' in init && init.json !== undefined) {
        const headers = new Headers(reqInit.headers || {});
        if (!headers.has('content-type')) headers.set('content-type', 'application/json');
        reqInit.headers = headers;
        reqInit.body = JSON.stringify(init.json);
        delete (/** @type {any} */ (reqInit)).json;
      }
      req = new Request(urlStr, reqInit);
    }
    return this.pipeline.handle(req, { rawUrl, ...(transportMeta || {}) });
  }

  /**
   * Bind the configured HTTP/1.1 or HTTP/2 adapter and start serving network traffic.
   * @param {number | { port?: number, host?: string }} [portOrOptions]
   * @param {string} [host]
   */
  async listen(portOrOptions = 0, host) {
    if (!this._initialized) {
      await this.init();
    }
    const listenOpts = typeof portOrOptions === 'object' && portOrOptions !== null
      ? portOrOptions
      : { port: typeof portOrOptions === 'number' ? portOrOptions : 0, host };

    const info = await this.adapter.listen(
      (request, meta) => this.pipeline.handle(request, meta),
      listenOpts
    );
    this.url = info.url;
    this.port = info.port;

    if (this._options.shutdownHooks) {
      this.enableShutdownHooks();
    }

    return info;
  }

  /**
   * Retrieve a provider or controller instance from the DI container.
   * @template T
   * @param {any} token
   * @param {{ strict?: boolean, optional?: boolean }} [opts]
   * @returns {T}
   */
  get(token, opts) {
    return this.container.get(token, opts);
  }

  /**
   * Asynchronously resolve a provider from the DI container.
   * @template T
   * @param {any} token
   * @param {{ optional?: boolean }} [opts]
   * @returns {Promise<T>}
   */
  resolve(token, opts) {
    return this.container.resolveAsync(token, this.container.rootModule, opts);
  }

  /**
   * Return the introspectable DI Module Graph for `@nulweld/devtools`.
   */
  getModuleGraph() {
    return this.container.getModuleGraph();
  }

  /**
   * Return the introspectable Route & Schema Manifest for `@nulweld/devtools`.
   */
  /**
   * OpenAPI 3.1 document generated from route metadata and `@nulweld/schema` schemas.
   * @param {any} [options]
   */
  getOpenApiDocument(options) {
    return this.routeRegistry.getOpenApiDocument(options);
  }

  getRouteManifest() {
    return this.routeRegistry.getRouteManifest();
  }

  /**
   * Gracefully shut down WebSocket gateways, drain in-flight HTTP traffic,
   * close the transport adapter, and execute shutdown lifecycle hooks in reverse order.
   * @param {string} [signal]
   */
  close(signal) {
    if (this._closePromise) return this._closePromise;
    if (this._closed) return Promise.resolve();
    this._closed = true;

    this._closePromise = (async () => {
      for (const h of this._signalHandlers) {
        process.off(/** @type {any} */ (h.signal), h.listener);
      }
      this._signalHandlers = [];

      try {
        try {
          this.wsServer.close();
        } catch (err) {
          this.logger.error('Error closing WebSocket server during shutdown', { err });
        }
        try {
          await this.adapter.close({ drainTimeoutMs: this._options.drainTimeoutMs ?? 5000 });
        } catch (err) {
          this.logger.error('Error closing transport adapter during shutdown', { err });
        }
        try {
          await this.pipeline.close();
          if (!this._wired && Array.isArray(this.container.moduleMiddlewares)) {
            for (const entry of this.container.moduleMiddlewares) {
              const hook = entry?.middleware?.[MIDDLEWARE_CLOSE];
              if (typeof hook === 'function') {
                try {
                  await hook();
                } catch (err) {
                  this.logger.error('Error closing module middleware resource during shutdown', { err });
                }
              }
            }
          }
        } catch (err) {
          this.logger.error('Error closing pipeline middlewares during shutdown', { err });
        }
        await this.container.shutdown(signal);
      } finally {
        this.url = null;
        this.port = null;
      }
    })();

    return this._closePromise;
  }

  /**
   * Node 24 Explicit Resource Management (`await using app = await createServer(AppModule)`).
   */
  async [ASYNC_DISPOSE]() {
    await this.close('asyncDispose');
  }
}

/**
 * Bootstrap a Nulweld Server application from a root module (`defineModule` or `@Module` class).
 * @param {any} AppModule
 * @param {ConstructorParameters<typeof ResolveServerApp>[1] & { autoInit?: boolean }} [options]
 * @returns {Promise<ResolveServerApp>}
 */
export async function createServer(AppModule, options = {}) {
  const app = new ResolveServerApp(AppModule, options);
  if (options.autoInit !== false) {
    try {
      await app.init();
    } catch (err) {
      await app.close('init-failed').catch(() => {});
      throw err;
    }
  }
  return app;
}
