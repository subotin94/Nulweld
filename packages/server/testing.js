// @ts-check
/**
 * `@nulweld/server/testing` — Zero-dependency testing utilities (`createTestingModule`)
 * with fluent provider/guard overrides, socketless `fetch()`, and `[Symbol.asyncDispose]`.
 */

import { ASYNC_DISPOSE } from './compat.js';
import { isForwardRef } from './di.js';
import { defineModule } from './module.js';
import { ResolveServerApp } from './app.js';
import { Logger } from './logger.js';

/**
 * Compiled testing module offering direct DI lookups (`get`/`resolve`) and
 * socketless HTTP pipeline testing (`fetch`/`request`).
 */
export class TestingModule {
  /**
   * @param {ResolveServerApp} app
   */
  constructor(app) {
    this.app = app;
    this.container = app.container;
  }

  /**
   * Retrieve an instantiated provider or controller by token.
   * @template T
   * @param {any} token
   * @param {{ strict?: boolean, optional?: boolean }} [opts]
   * @returns {T}
   */
  get(token, opts) {
    return this.app.get(token, opts);
  }

  /**
   * Asynchronously resolve a provider (supports TRANSIENT/REQUEST/async factory).
   * @template T
   * @param {any} token
   * @param {{ optional?: boolean }} [opts]
   * @returns {Promise<T>}
   */
  resolve(token, opts) {
    return this.app.resolve(token, opts);
  }

  /**
   * Return the underlying `ResolveServerApp` instance (ready for `use()`, `listen()`, etc.).
   * @returns {ResolveServerApp}
   */
  createApp() {
    return this.app;
  }

  /**
   * Execute an in-memory HTTP request through the entire server pipeline with zero TCP sockets.
   * @param {Request | string} requestOrPath
   * @param {RequestInit & { json?: any }} [init]
   * @returns {Promise<Response>}
   */
  fetch(requestOrPath, init) {
    return this.app.fetch(requestOrPath, init);
  }

  /**
   * Convenience request helper returning parsed body alongside status & headers.
   * @param {string} path
   * @param {RequestInit & { json?: any }} [init]
   */
  async request(path, init) {
    const response = await this.app.fetch(path, init);
    const contentType = response.headers.get('content-type') || '';
    const text = await response.text();
    let json = null;
    if (contentType.includes('json') && text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return {
      status: response.status,
      ok: response.ok,
      headers: response.headers,
      text,
      json,
      body: json ?? text,
      response,
    };
  }

  getModuleGraph() {
    return this.app.getModuleGraph();
  }

  getRouteManifest() {
    return this.app.getRouteManifest();
  }

  async close() {
    await this.app.close('testing');
  }

  async [ASYNC_DISPOSE]() {
    await this.close();
  }
}

/**
 * Fluent builder for compiling isolated test modules with mock provider/guard overrides.
 */
export class TestingModuleBuilder {
  /**
   * @param {any} moduleOrMetadata
   */
  constructor(moduleOrMetadata) {
    const isExistingModule =
      typeof moduleOrMetadata === 'function' ||
      isForwardRef(moduleOrMetadata) ||
      (moduleOrMetadata &&
        typeof moduleOrMetadata === 'object' &&
        (typeof moduleOrMetadata.then === 'function' ||
          'module' in moduleOrMetadata ||
          Symbol.for('nulweld.moduleDescriptor') in moduleOrMetadata));
    this._rootModule = isExistingModule
      ? moduleOrMetadata
      : defineModule({
          name: moduleOrMetadata?.name || 'TestingRootModule',
          ...moduleOrMetadata,
        });
    /** @type {Map<any, any>} */
    this._overrides = new Map();
    /** @type {Record<string, any>} */
    this._serverOptions = {
      accessLog: false,
      logger: new Logger({ context: 'Test', level: 'error' }),
    };
    /** @type {Array<{ mw: any, opts?: any }>} */
    this._middlewares = [];
    /** @type {any[]} */
    this._globalGuards = [];
    /** @type {any[]} */
    this._globalInterceptors = [];
    /** @type {any[]} */
    this._globalPipes = [];
    /** @type {any[]} */
    this._globalFilters = [];
  }

  /**
   * Override any provider token with a mock value, class, or factory.
   * @param {any} token
   */
  overrideProvider(token) {
    return {
      useValue: (value) => {
        this._overrides.set(token, { useValue: value });
        return this;
      },
      useClass: (ImplClass) => {
        this._overrides.set(token, { useClass: ImplClass });
        return this;
      },
      useFactory: (factory, injectTokens = []) => {
        this._overrides.set(token, { useFactory: factory, inject: injectTokens });
        return this;
      },
    };
  }

  /**
   * Override a Guard class/token with a mock guard.
   * @param {any} guardToken
   */
  overrideGuard(guardToken) {
    return this.overrideProvider(guardToken);
  }

  /**
   * Provide a custom Logger instance for tests.
   * @param {Logger} logger
   */
  setLogger(logger) {
    this._serverOptions.logger = logger;
    return this;
  }

  /**
   * Configure extra `ResolveServerApp` options (`globalPrefix`, `bodyOptions`, `exposeInternalErrors`, etc.).
   * @param {Record<string, any>} opts
   */
  withOptions(opts) {
    this._serverOptions = { ...this._serverOptions, ...opts };
    return this;
  }

  /** @param {any} mw @param {any} [opts] */
  use(mw, opts) {
    this._middlewares.push({ mw, opts });
    return this;
  }

  /** @param {...any} guards */
  useGlobalGuards(...guards) {
    this._globalGuards.push(...guards);
    return this;
  }

  /** @param {...any} interceptors */
  useGlobalInterceptors(...interceptors) {
    this._globalInterceptors.push(...interceptors);
    return this;
  }

  /** @param {...any} pipes */
  useGlobalPipes(...pipes) {
    this._globalPipes.push(...pipes);
    return this;
  }

  /** @param {...any} filters */
  useGlobalFilters(...filters) {
    this._globalFilters.push(...filters);
    return this;
  }

  /**
   * Compile the testing module and initialize all lifecycle hooks.
   * @returns {Promise<TestingModule>}
   */
  async compile() {
    const app = new ResolveServerApp(this._rootModule, {
      ...this._serverOptions,
      overrides: this._overrides,
    });
    for (const item of this._middlewares) app.use(item.mw, item.opts);
    if (this._globalGuards.length) app.useGlobalGuards(...this._globalGuards);
    if (this._globalInterceptors.length) app.useGlobalInterceptors(...this._globalInterceptors);
    if (this._globalPipes.length) app.useGlobalPipes(...this._globalPipes);
    if (this._globalFilters.length) app.useGlobalFilters(...this._globalFilters);

    try {
      await app.init();
    } catch (err) {
      await app.close('init-failed').catch(() => {});
      throw err;
    }
    return new TestingModule(app);
  }
}

/**
 * Create a `TestingModuleBuilder` from module metadata (`{ imports, controllers, providers, exports }`)
 * or an existing module (`defineModule(...)` or `@Module` class).
 * @param {any} moduleOrMetadata
 * @returns {TestingModuleBuilder}
 */
export function createTestingModule(moduleOrMetadata) {
  return new TestingModuleBuilder(moduleOrMetadata);
}
