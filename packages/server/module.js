// @ts-check
/**
 * NestJS-inspired Module System, Strict Encapsulation DI Container,
 * Lifecycle Orchestration, and Introspectable Module Graph (`getModuleGraph`).
 * Zero external dependencies.
 */

import {
  CONTROLLER_META,
  INJECTABLE_META,
  MODULE_META,
  getLifecycleMetadata,
  getMeta,
  setOwnMeta,
} from './metadata.js';
import {
  Scope,
  RequestContext,
  createForwardRefProxy,
  diResolveChannel,
  getClassScope,
  isForwardRef,
  isServiceDescriptor,
  readClassInjectionSpec,
  requestContextStorage,
  resolveForwardRef,
  runInInjectionContext,
  tokenToString,
} from './di.js';
import { Logger } from './logger.js';

const MODULE_DESCRIPTOR_BRAND = Symbol.for('nulweld.moduleDescriptor');

/**
 * Error thrown when a module violates strict DI encapsulation or references an unknown token.
 */
export class DiEncapsulationError extends Error {
  /**
   * @param {string} message
   * @param {{ token?: string, requestingModule?: string, definingModule?: string }} [details]
   */
  constructor(message, details = {}) {
    super(message);
    this.name = 'DiEncapsulationError';
    this.token = details.token;
    this.requestingModule = details.requestingModule;
    this.definingModule = details.definingModule;
  }
}

/**
 * Error thrown when a non-deferred circular dependency is detected.
 */
export class CircularDependencyError extends Error {
  /**
   * @param {string[]} cycle
   */
  constructor(cycle) {
    super(
      `Circular dependency detected: ${cycle.join(' -> ')}. Break the cycle using forwardRef(() => Token) or restructure providers.`
    );
    this.name = 'CircularDependencyError';
    this.cycle = cycle;
  }
}

const LIFECYCLE_HOOK_NAMES = [
  'onModuleInit',
  'onInit',
  'onApplicationBootstrap',
  'beforeApplicationShutdown',
  'onModuleDestroy',
  'onDestroy',
  'onApplicationShutdown',
];

/**
 * Extract lifecycle hook methods attached directly to a `defineModule`/`defineService`/`defineController`
 * descriptor object, returning a lightweight hook-holder object or `null` if none are set.
 * @param {any} obj
 */
function extractDescriptorLifecycleHooks(obj) {
  if (!obj || typeof obj !== 'object') return null;
  /** @type {Record<string, Function>} */
  const hooks = {};
  let hasAny = false;
  for (let i = 0; i < LIFECYCLE_HOOK_NAMES.length; i++) {
    const name = LIFECYCLE_HOOK_NAMES[i];
    if (typeof obj[name] === 'function') {
      hooks[name] = obj[name].bind(obj);
      hasAny = true;
    }
  }
  return hasAny ? hooks : null;
}

/**
 * Define a zero-compile Nulweld Server module (`defineModule`).
 * @param {{
 *   name?: string,
 *   imports?: any[],
 *   controllers?: any[],
 *   providers?: any[],
 *   exports?: any[],
 *   global?: boolean,
 *   middleware?: any[],
 *   gateways?: any[],
 *   onModuleInit?: () => any,
 *   onInit?: () => any,
 *   onApplicationBootstrap?: () => any,
 *   beforeApplicationShutdown?: (signal?: string) => any,
 *   onModuleDestroy?: () => any,
 *   onDestroy?: () => any,
 *   onApplicationShutdown?: (signal?: string) => any,
 * }} definition
 */
export function defineModule(definition) {
  if (!definition || typeof definition !== 'object') {
    throw new TypeError('defineModule(definition) requires a module definition object.');
  }
  const mod = {
    [MODULE_DESCRIPTOR_BRAND]: true,
    name: definition.name || 'AnonymousModule',
    imports: Array.isArray(definition.imports) ? [...definition.imports] : [],
    controllers: Array.isArray(definition.controllers) ? [...definition.controllers] : [],
    providers: Array.isArray(definition.providers) ? [...definition.providers] : [],
    exports: Array.isArray(definition.exports) ? [...definition.exports] : [],
    global: Boolean(definition.global),
    middleware: Array.isArray(definition.middleware) ? [...definition.middleware] : [],
    gateways: Array.isArray(definition.gateways) ? [...definition.gateways] : [],
    onModuleInit: definition.onModuleInit,
    onInit: definition.onInit,
    onApplicationBootstrap: definition.onApplicationBootstrap,
    beforeApplicationShutdown: definition.beforeApplicationShutdown,
    onModuleDestroy: definition.onModuleDestroy,
    onDestroy: definition.onDestroy,
    onApplicationShutdown: definition.onApplicationShutdown,
  };
  setOwnMeta(mod, MODULE_META, mod);
  return mod;
}

/**
 * Extract normalized module definition metadata from either:
 * - a `defineModule(...)` descriptor
 * - a DynamicModule object `{ module, imports?, providers?, controllers?, exports?, global?, middleware?, gateways? }`
 * - a `@Module(...)` decorated class
 * @param {any} rawMod
 */
function extractModuleDefinition(rawMod) {
  const mod = resolveForwardRef(rawMod);
  if (!mod) {
    throw new TypeError('Module reference resolved to null/undefined.');
  }

  // DynamicModule: { module: ClassOrDescriptor, imports?, providers?, controllers?, exports?, global? }
  if (typeof mod === 'object' && !mod[MODULE_DESCRIPTOR_BRAND] && mod.module) {
    const base = extractModuleDefinition(mod.module);
    const modHooks = extractDescriptorLifecycleHooks(mod);
    const baseHooksList = Array.isArray(base.descriptorHooks)
      ? base.descriptorHooks
      : (base.descriptorHooks ? [base.descriptorHooks] : []);
    const mergedHooksList = modHooks ? [...baseHooksList, modHooks] : baseHooksList;
    return {
      key: mod, // distinct per dynamic module instance so multiple forFeature() calls coexist
      moduleClass: typeof mod.module === 'function' ? mod.module : base.moduleClass,
      moduleRef: mod.module,
      descriptorHooks: mergedHooksList.length > 0 ? mergedHooksList : null,
      name: mod.name || base.name,
      global: Boolean(mod.global ?? base.global),
      imports: [...base.imports, ...(Array.isArray(mod.imports) ? mod.imports : [])],
      controllers: [...base.controllers, ...(Array.isArray(mod.controllers) ? mod.controllers : [])],
      providers: [...base.providers, ...(Array.isArray(mod.providers) ? mod.providers : [])],
      exports: [...base.exports, ...(Array.isArray(mod.exports) ? mod.exports : [])],
      middleware: [...base.middleware, ...(Array.isArray(mod.middleware) ? mod.middleware : [])],
      gateways: [...base.gateways, ...(Array.isArray(mod.gateways) ? mod.gateways : [])],
    };
  }

  if (typeof mod === 'object' && mod[MODULE_DESCRIPTOR_BRAND]) {
    return {
      key: mod,
      moduleClass: null,
      descriptorHooks: extractDescriptorLifecycleHooks(mod),
      name: mod.name || 'AnonymousModule',
      global: Boolean(mod.global),
      imports: Array.isArray(mod.imports) ? mod.imports : [],
      controllers: Array.isArray(mod.controllers) ? mod.controllers : [],
      providers: Array.isArray(mod.providers) ? mod.providers : [],
      exports: Array.isArray(mod.exports) ? mod.exports : [],
      middleware: Array.isArray(mod.middleware) ? mod.middleware : [],
      gateways: Array.isArray(mod.gateways) ? mod.gateways : [],
    };
  }

  // Decorated @Module class
  if (typeof mod === 'function') {
    const meta = getMeta(mod, MODULE_META);
    if (!meta || typeof meta !== 'object') {
      // Allow plain class with empty metadata if passed as module
      return {
        key: mod,
        moduleClass: mod,
        name: mod.name || 'AnonymousModule',
        global: false,
        imports: [],
        controllers: [],
        providers: [],
        exports: [],
        middleware: [],
        gateways: [],
      };
    }
    return {
      key: mod,
      moduleClass: mod,
      name: meta.name || mod.name || 'AnonymousModule',
      global: Boolean(meta.global),
      imports: Array.isArray(meta.imports) ? meta.imports : [],
      controllers: Array.isArray(meta.controllers) ? meta.controllers : [],
      providers: Array.isArray(meta.providers) ? meta.providers : [],
      exports: Array.isArray(meta.exports) ? meta.exports : [],
      middleware: Array.isArray(meta.middleware) ? meta.middleware : [],
      gateways: Array.isArray(meta.gateways) ? meta.gateways : [],
    };
  }

  throw new TypeError(`Invalid module definition: ${String(mod)}`);
}

/**
 * Normalize a provider entry into an internal ProviderRecord.
 * @param {any} rawProvider
 * @param {any} moduleNode
 */
function normalizeProvider(rawProvider, moduleNode) {
  if (typeof rawProvider === 'function') {
    return {
      token: rawProvider,
      kind: 'class',
      useClass: rawProvider,
      scope: getClassScope(rawProvider),
      moduleNode,
      instance: undefined,
      initialized: false,
    };
  }
  if (isServiceDescriptor(rawProvider)) {
    return {
      token: rawProvider.provide,
      kind: 'factory',
      useFactory: rawProvider.useFactory,
      inject: [],
      scope: rawProvider.scope || Scope.SINGLETON,
      moduleNode,
      descriptorHooks: extractDescriptorLifecycleHooks(rawProvider),
      instance: undefined,
      initialized: false,
    };
  }
  if (rawProvider && typeof rawProvider === 'object' && 'provide' in rawProvider) {
    const token = resolveForwardRef(rawProvider.provide);
    if ('useValue' in rawProvider) {
      return {
        token,
        kind: 'value',
        useValue: rawProvider.useValue,
        scope: Scope.SINGLETON,
        moduleNode,
        instance: rawProvider.useValue,
        initialized: true,
      };
    }
    if (typeof rawProvider.useFactory === 'function') {
      return {
        token,
        kind: 'factory',
        useFactory: rawProvider.useFactory,
        inject: Array.isArray(rawProvider.inject) ? rawProvider.inject : [],
        scope: rawProvider.scope || Scope.SINGLETON,
        moduleNode,
        instance: undefined,
        initialized: false,
      };
    }
    if ('useClass' in rawProvider && typeof rawProvider.useClass === 'function') {
      return {
        token,
        kind: 'class',
        useClass: rawProvider.useClass,
        scope: rawProvider.scope || getClassScope(rawProvider.useClass),
        moduleNode,
        instance: undefined,
        initialized: false,
      };
    }
    if ('useExisting' in rawProvider) {
      return {
        token,
        kind: 'alias',
        useExisting: rawProvider.useExisting,
        scope: Scope.SINGLETON,
        moduleNode,
        instance: undefined,
        initialized: false,
      };
    }
  }
  throw new TypeError(`Invalid provider definition in module "${moduleNode.name}": ${String(rawProvider)}`);
}

/**
 * Reference to the active ModuleContainer injectable as `ModuleRef`.
 */
export class ModuleRef {
  /**
   * @param {ModuleContainer} container
   * @param {any} [defaultModuleNode]
   */
  constructor(container, defaultModuleNode = null) {
    this._container = container;
    this._defaultModule = defaultModuleNode;
  }

  /**
   * Synchronously retrieve an instantiated provider by token.
   * Strict encapsulation (`strict: true`) is enabled by default; pass `{ strict: false }` for global lookup.
   * @template T
   * @param {any} token
   * @param {{ strict?: boolean, optional?: boolean }} [opts]
   * @returns {T}
   */
  get(token, opts = {}) {
    const strict = opts.strict !== false;
    return this._container.get(token, {
      moduleNode: strict ? this._defaultModule : undefined,
      strict,
      optional: Boolean(opts.optional),
    });
  }

  /**
   * Asynchronously resolve a provider (including transient/request scoped or async factory).
   * @template T
   * @param {any} token
   * @param {{ optional?: boolean }} [opts]
   * @returns {Promise<T>}
   */
  resolve(token, opts = {}) {
    return this._container.resolveAsync(token, this._defaultModule || this._container.rootModule, opts);
  }
}

/**
 * Full NestJS-style DI Container & Module Graph Compiler.
 */
export class ModuleContainer {
  /**
   * @param {{
   *   logger?: Logger,
   *   overrides?: Map<any, any>,
   *   coreProviders?: any[],
   * }} [options]
   */
  constructor(options = {}) {
    this.logger = options.logger instanceof Logger ? options.logger : new Logger({ context: 'Nulweld' });
    this.requestContext = new RequestContext();
    /** @type {Map<any, any>} */
    this.overrides = options.overrides ? new Map(options.overrides) : new Map();
    /** @type {any[]} */
    this._extraCoreProviders = Array.isArray(options.coreProviders) ? options.coreProviders : [];

    /** @type {Map<any, any>} */
    this.modulesByKey = new Map();
    /** @type {any[]} */
    this.modules = [];
    /** @type {any[]} */
    this.topologicalModules = [];
    /** @type {any[]} */
    this.globalModules = [];
    /** @type {any} */
    this.rootModule = null;
    /** @type {any} */
    this.coreModule = null;

    /** @type {Array<{ moduleNode: any, controllerDef: any, instance: any, setupResult?: any }>} */
    this.controllerEntries = [];
    /** @type {Array<{ moduleNode: any, gatewayDef: any, instance: any, setupResult?: any }>} */
    this.gatewayEntries = [];
    /** @type {Array<{ moduleNode: any, middleware: any }>} */
    this.moduleMiddlewares = [];
    /** @type {Array<{ moduleNode: any, instance: any }>} */
    this._lifecycleInstances = [];
    /** @type {Record<string, Array<(arg?: any) => any>>} */
    this._appLifecycleHooks = {
      onModuleInit: [],
      onApplicationBootstrap: [],
      beforeApplicationShutdown: [],
      onModuleDestroy: [],
      onApplicationShutdown: [],
    };

    this._moduleInitRan = false;
    this._bootstrapped = false;
    this._shutDown = false;
    /** @type {Promise<void> | null} */
    this._shutdownPromise = null;
    /** @type {Map<any, Set<any>>} */
    this._singletonWaitGraph = new Map();
  }

  /**
   * Register an application-level lifecycle callback for a specific phase.
   * @param {'onModuleInit' | 'onApplicationBootstrap' | 'beforeApplicationShutdown' | 'onModuleDestroy' | 'onApplicationShutdown'} phase
   * @param {(arg?: any) => any} fn
   */
  registerAppLifecycleHook(phase, fn) {
    if (typeof fn !== 'function') {
      throw new TypeError(`Lifecycle hook for "${phase}" must be a function.`);
    }
    if (!this._appLifecycleHooks[phase]) {
      throw new TypeError(`Unknown lifecycle phase: "${phase}"`);
    }
    if (phase === 'onModuleInit' && this._moduleInitRan) {
      throw new Error(
        'Cannot register "onModuleInit" hook after module initialization has already executed. Pass { autoInit: false } to createServer() before registering init/bootstrap hooks.',
      );
    }
    if (phase === 'onApplicationBootstrap' && this._bootstrapped) {
      throw new Error(
        'Cannot register "onApplicationBootstrap" hook after application bootstrap has already executed. Pass { autoInit: false } to createServer() before registering init/bootstrap hooks.',
      );
    }
    this._appLifecycleHooks[phase].push(fn);
  }

  /**
   * Compile the module graph starting from `RootModule`, instantiate all singleton
   * providers and controllers in topological order, and run `onModuleInit()`.
   * @param {any} RootModule
   */
  async compile(RootModule) {
    // 1. Register implicit Global Core Module providing RequestContext, Logger, ModuleRef
    const coreModuleDef = defineModule({
      name: 'ResolveCoreModule',
      global: true,
      providers: [
        { provide: RequestContext, useValue: this.requestContext },
        { provide: Logger, useValue: this.logger },
        { provide: ModuleRef, useValue: new ModuleRef(this, null) },
        ...this._extraCoreProviders,
      ],
      exports: [
        RequestContext,
        Logger,
        ModuleRef,
        ...this._extraCoreProviders.map((p) => (typeof p === 'function' ? p : p.provide)),
      ],
    });
    this.coreModule = await this._registerModuleRecursive(coreModuleDef);

    // 2. Register user RootModule graph (handles async dynamic modules & forwardRef cycles)
    this.rootModule = await this._registerModuleRecursive(RootModule);

    // 3. Resolve second-pass imports & exports (handles forwardRef cycles between modules)
    this._linkModuleImportsAndExports();

    // 4. Compute topological order (dependencies first, root last)
    this.topologicalModules = this._computeTopologicalOrder();

    // 5. Apply testing/override providers if configured
    this._applyOverrides();

    // 6. Instantiate all SINGLETON providers in topological order:
    //    First values/factories (which may be async), then classes, then module instances & controllers.
    for (const modNode of this.topologicalModules) {
      // Pass A: useValue instances, factories & singleton aliases
      for (const rec of modNode.providers.values()) {
        if (rec.kind === 'value') {
          if (modNode !== this.coreModule && rec.instance && typeof rec.instance === 'object') {
            this._trackLifecycleInstance(modNode, rec.instance);
          }
          continue;
        }
        if (rec.kind === 'alias') {
          const targetRec = this._resolveAliasTarget(rec);
          if (targetRec && targetRec.scope === Scope.SINGLETON && !targetRec.initialized) {
            await this.resolveAsync(rec.token, modNode);
          }
          continue;
        }
        if (rec.scope === Scope.SINGLETON && !rec.initialized && rec.kind === 'factory') {
          await this.resolveAsync(rec.token, modNode);
        }
      }
      // Pass B: singleton classes
      for (const rec of modNode.providers.values()) {
        if (rec.scope === Scope.SINGLETON && !rec.initialized && rec.kind === 'class') {
          await this.resolveAsync(rec.token, modNode);
        }
      }
      // Pass C: module class instance itself (or defineModule / DynamicModule descriptor lifecycle hooks)
      if (modNode.moduleClass && !modNode.moduleInstance) {
        const modStack = [{ token: modNode.moduleClass, name: modNode.name, scope: Scope.SINGLETON }];
        modNode.moduleInstance = await this.instantiateClassAsync(modNode.moduleClass, modNode, modStack);
        this._trackLifecycleInstance(modNode, modNode.moduleInstance);
      }
      if (modNode.descriptorHooks) {
        const hooksList = Array.isArray(modNode.descriptorHooks)
          ? modNode.descriptorHooks
          : [modNode.descriptorHooks];
        for (const hooksObj of hooksList) {
          this._trackLifecycleInstance(modNode, hooksObj);
        }
      }
    }

    // 7. Instantiate controllers & gateways in topological order
    for (const modNode of this.topologicalModules) {
      for (const ctrlDef of modNode.controllers) {
        let instance = null;
        let setupResult = undefined;
        if (typeof ctrlDef === 'function') {
          const ctrlStack = [{ token: ctrlDef, name: ctrlDef.name || 'Controller', scope: Scope.SINGLETON }];
          instance = await this.instantiateClassAsync(ctrlDef, modNode, ctrlStack);
          this._trackLifecycleInstance(modNode, instance);
        } else if (ctrlDef && typeof ctrlDef === 'object') {
          instance = ctrlDef;
          const descHooks = extractDescriptorLifecycleHooks(ctrlDef);
          if (descHooks) {
            this._trackLifecycleInstance(modNode, descHooks);
          }
          if (typeof ctrlDef.setup === 'function') {
            const ctrlStack = [{ token: ctrlDef, name: ctrlDef.name || 'Controller', scope: Scope.SINGLETON }];
            setupResult = runInInjectionContext(
              (t, o) => this.resolveSync(t, modNode, o, ctrlStack),
              () => ctrlDef.setup()
            );
            if (setupResult && typeof setupResult === 'object') {
              this._trackLifecycleInstance(modNode, setupResult);
            }
          }
        }
        this.controllerEntries.push({ moduleNode: modNode, controllerDef: ctrlDef, instance, setupResult });
      }

      for (const gwDef of modNode.gateways) {
        let instance = gwDef;
        let setupResult = undefined;
        if (typeof gwDef === 'function') {
          const gwStack = [{ token: gwDef, name: gwDef.name || 'Gateway', scope: Scope.SINGLETON }];
          instance = await this.instantiateClassAsync(gwDef, modNode, gwStack);
          this._trackLifecycleInstance(modNode, instance);
        } else if (gwDef && typeof gwDef === 'object') {
          const descHooks = extractDescriptorLifecycleHooks(gwDef);
          if (descHooks) {
            this._trackLifecycleInstance(modNode, descHooks);
          }
          if (typeof gwDef.setup === 'function') {
            const gwStack = [{ token: gwDef, name: gwDef.name || 'Gateway', scope: Scope.SINGLETON }];
            setupResult = runInInjectionContext(
              (t, o) => this.resolveSync(t, modNode, o, gwStack),
              () => gwDef.setup()
            );
            if (setupResult && typeof setupResult === 'object') {
              this._trackLifecycleInstance(modNode, setupResult);
            }
          }
        }
        this.gatewayEntries.push({ moduleNode: modNode, gatewayDef: gwDef, instance, setupResult });
      }

      for (const mw of modNode.middleware) {
        this.moduleMiddlewares.push({ moduleNode: modNode, middleware: mw });
      }
    }

    // 8. Run onModuleInit() (and onInit() / @OnModuleInit() / app.onInit()) in topological order
    await this.callLifecycleHook('onModuleInit', false);
    this._moduleInitRan = true;
  }

  /**
   * Call `onApplicationBootstrap()` across all lifecycle-aware instances and app hooks.
   */
  async bootstrap() {
    if (this._bootstrapped) return;
    this._bootstrapped = true;
    try {
      await this.callLifecycleHook('onApplicationBootstrap', false);
    } catch (err) {
      this._bootstrapped = false;
      throw err;
    }
  }

  /**
   * Call `beforeApplicationShutdown(signal)`, `onModuleDestroy()` (`onDestroy()`),
   * and `onApplicationShutdown(signal)` in reverse topological order.
   * Individual hook failures are logged so every remaining module/provider still shuts down cleanly.
   * @param {string} [signal]
   */
  async shutdown(signal) {
    if (this._shutdownPromise) return this._shutdownPromise;
    if (this._shutDown) return;
    this._shutDown = true;
    this._shutdownPromise = (async () => {
      await this.callLifecycleHook('beforeApplicationShutdown', true, signal, { continueOnError: true });
      await this.callLifecycleHook('onModuleDestroy', true, undefined, { continueOnError: true });
      await this.callLifecycleHook('onApplicationShutdown', true, signal, { continueOnError: true });
    })();
    return this._shutdownPromise;
  }

  /**
   * @param {string} hookName
   * @param {boolean} reverseOrder
   * @param {any} [arg]
   * @param {{ continueOnError?: boolean }} [opts]
   */
  async callLifecycleHook(hookName, reverseOrder, arg, opts = {}) {
    const order = reverseOrder
      ? [...this.topologicalModules].reverse()
      : this.topologicalModules;
    const continueOnError = Boolean(opts.continueOnError);
    const aliasName =
      hookName === 'onModuleInit'
        ? 'onInit'
        : hookName === 'onModuleDestroy'
          ? 'onDestroy'
          : null;

    /** @param {() => any} invoke */
    const runOne = async (invoke) => {
      if (continueOnError) {
        try {
          await invoke();
        } catch (err) {
          this.logger.error(`Lifecycle hook "${hookName}" failed`, { err });
        }
      } else {
        await invoke();
      }
    };

    const appHooks = this._appLifecycleHooks[hookName] || [];
    if (reverseOrder && appHooks.length > 0) {
      for (let i = appHooks.length - 1; i >= 0; i--) {
        await runOne(() => appHooks[i](arg));
      }
    }

    /** @type {Set<any>} */
    const visited = new Set();
    for (const modNode of order) {
      const entries = this._lifecycleInstances.filter((e) => e.moduleNode === modNode);
      const list = reverseOrder ? [...entries].reverse() : entries;
      for (const entry of list) {
        const inst = entry.instance;
        if (!inst || visited.has(inst)) continue;
        visited.add(inst);

        /** @type {Set<string | symbol>} */
        const invokedKeys = new Set();
        /** @type {Set<Function>} */
        const invokedFns = new Set();

        const decoratedKeys = getLifecycleMetadata(inst, hookName);
        if (reverseOrder) {
          for (let i = decoratedKeys.length - 1; i >= 0; i--) {
            const key = decoratedKeys[i];
            if (typeof inst[key] === 'function' && !invokedKeys.has(key) && !invokedFns.has(inst[key])) {
              invokedKeys.add(key);
              invokedFns.add(inst[key]);
              await runOne(() => inst[key](arg));
            }
          }
        } else {
          for (let i = 0; i < decoratedKeys.length; i++) {
            const key = decoratedKeys[i];
            if (typeof inst[key] === 'function' && !invokedKeys.has(key) && !invokedFns.has(inst[key])) {
              invokedKeys.add(key);
              invokedFns.add(inst[key]);
              await runOne(() => inst[key](arg));
            }
          }
        }

        if (typeof inst[hookName] === 'function' && !invokedKeys.has(hookName) && !invokedFns.has(inst[hookName])) {
          invokedKeys.add(hookName);
          invokedFns.add(inst[hookName]);
          await runOne(() => inst[hookName](arg));
        }

        if (
          aliasName &&
          typeof inst[aliasName] === 'function' &&
          !invokedKeys.has(aliasName) &&
          !invokedFns.has(inst[aliasName])
        ) {
          invokedKeys.add(aliasName);
          invokedFns.add(inst[aliasName]);
          await runOne(() => inst[aliasName](arg));
        }
      }
    }

    if (!reverseOrder && appHooks.length > 0) {
      for (let i = 0; i < appHooks.length; i++) {
        await runOne(() => appHooks[i](arg));
      }
    }
  }

  /**
   * @param {any} moduleNode
   * @param {any} instance
   */
  _trackLifecycleInstance(moduleNode, instance) {
    if (!instance || typeof instance !== 'object') return;
    this._lifecycleInstances.push({ moduleNode, instance });
  }

  /**
   * Register a module and recursively register all its imports.
   * @param {any} rawInput
   */
  async _registerModuleRecursive(rawInput) {
    let resolvedInput = rawInput;
    if (resolvedInput && typeof resolvedInput.then === 'function') {
      resolvedInput = await resolvedInput;
    }
    const unwrapped = resolveForwardRef(resolvedInput);
    const def = extractModuleDefinition(unwrapped);

    if (this.modulesByKey.has(def.key)) {
      return this.modulesByKey.get(def.key);
    }

    const id = `${def.name}#${this.modules.length + 1}`;
    const node = {
      id,
      key: def.key,
      name: def.name,
      global: def.global,
      moduleClass: def.moduleClass,
      moduleRef: def.moduleRef || null,
      descriptorHooks: def.descriptorHooks || null,
      moduleInstance: null,
      rawImports: def.imports,
      rawExports: def.exports,
      imports: /** @type {any[]} */ ([]),
      controllers: def.controllers,
      gateways: def.gateways,
      middleware: def.middleware,
      /** @type {Map<any, any>} */
      providers: new Map(),
      /** @type {Set<any>} */
      exportedTokens: new Set(),
      /** @type {Set<any>} */
      exportedModules: new Set(),
      /** @type {Map<any, any>} */
      effectiveExports: new Map(),
    };

    for (const rawProv of def.providers) {
      const rec = normalizeProvider(rawProv, node);
      node.providers.set(rec.token, rec);
    }

    this.modulesByKey.set(def.key, node);
    this.modules.push(node);
    if (node.global) {
      this.globalModules.push(node);
    }

    for (const rawImp of def.imports) {
      if (isForwardRef(rawImp)) {
        // Defer linking until all modules are registered, or register eagerly if target exists
        const target = resolveForwardRef(rawImp);
        const childNode = await this._registerModuleRecursive(target);
        node.imports.push(childNode);
      } else {
        const childNode = await this._registerModuleRecursive(rawImp);
        node.imports.push(childNode);
      }
    }

    return node;
  }

  /**
   * Link module exports & re-exported modules into `effectiveExports` maps.
   */
  _linkModuleImportsAndExports() {
    // Pass 1: parse each module's rawExports into direct tokens & re-exported modules
    for (const modNode of this.modules) {
      for (const rawExp of modNode.rawExports) {
        const exp = resolveForwardRef(rawExp);
        if (!exp) continue;
        // Is it a re-exported module? Only modules present in `modNode.imports` may be re-exported.
        const maybeMod = this.modulesByKey.get(exp);
        if (maybeMod) {
          if (modNode.imports.includes(maybeMod)) {
            modNode.exportedModules.add(maybeMod);
          }
          continue;
        }
        // Also match imported DynamicModule nodes whose base module class or descriptor equals `exp`
        // (e.g. `imports: [FeatureModule.forRoot(...)]`, `exports: [FeatureModule]`).
        const matchingDynImports = modNode.imports.filter(
          (imp) => (imp.moduleClass && imp.moduleClass === exp) || (imp.moduleRef && imp.moduleRef === exp)
        );
        if (matchingDynImports.length > 0) {
          for (const imp of matchingDynImports) {
            modNode.exportedModules.add(imp);
          }
          continue;
        }
        // Is it a provider object `{ provide: Token, ... }`?
        if (typeof exp === 'object' && 'provide' in exp) {
          modNode.exportedTokens.add(resolveForwardRef(exp.provide));
          continue;
        }
        modNode.exportedTokens.add(exp);
      }
    }

    // Pass 2: compute transitive effectiveExports (token -> ProviderRecord)
    // Seed direct own exports first, then propagate re-exported modules/tokens to a fixed point
    // so mutual re-export cycles (ModuleA <-> ModuleB) never lose exports based on iteration order.
    for (const modNode of this.modules) {
      for (const tok of modNode.exportedTokens) {
        if (modNode.providers.has(tok)) {
          modNode.effectiveExports.set(tok, modNode.providers.get(tok));
        }
      }
    }

    const maxPasses = Math.max(1, this.modules.length + 1);
    for (let pass = 0; pass < maxPasses; pass++) {
      let changed = false;
      for (const modNode of this.modules) {
        for (const reMod of modNode.exportedModules) {
          for (const [tok, rec] of reMod.effectiveExports.entries()) {
            if (!modNode.effectiveExports.has(tok)) {
              modNode.effectiveExports.set(tok, rec);
              changed = true;
            }
          }
        }
        for (const tok of modNode.exportedTokens) {
          if (modNode.effectiveExports.has(tok)) continue;
          for (const imp of modNode.imports) {
            if (imp.effectiveExports.has(tok)) {
              modNode.effectiveExports.set(tok, imp.effectiveExports.get(tok));
              changed = true;
              break;
            }
          }
        }
      }
      if (!changed) break;
    }
  }

  /**
   * Topological sort of modules (imported leaves first, root module last; cycle-safe).
   */
  _computeTopologicalOrder() {
    /** @type {any[]} */
    const ordered = [];
    /** @type {Set<any>} */
    const visited = new Set();

    /** @param {any} node */
    const visit = (node) => {
      if (visited.has(node)) return;
      visited.add(node);
      for (const imp of node.imports) {
        visit(imp);
      }
      ordered.push(node);
    };

    if (this.coreModule) visit(this.coreModule);
    for (const gm of this.globalModules) visit(gm);
    if (this.rootModule) visit(this.rootModule);
    for (const m of this.modules) visit(m);
    return ordered;
  }

  /**
   * Apply testing/override providers across all modules that declare the overridden token.
   */
  _applyOverrides() {
    if (this.overrides.size === 0) return;
    for (const [token, overrideDef] of this.overrides.entries()) {
      let replaced = false;
      for (const modNode of this.modules) {
        if (modNode.providers.has(token)) {
          const rec = normalizeProvider({ provide: token, ...overrideDef }, modNode);
          modNode.providers.set(token, rec);
          if (modNode.effectiveExports.has(token)) {
            modNode.effectiveExports.set(token, rec);
          }
          replaced = true;
        }
      }
      // Also update re-export references
      if (replaced) {
        for (const modNode of this.modules) {
          modNode.effectiveExports.clear();
        }
        this._linkModuleImportsAndExports();
      } else if (this.coreModule) {
        const rec = normalizeProvider({ provide: token, ...overrideDef }, this.coreModule);
        this.coreModule.providers.set(token, rec);
        this.coreModule.exportedTokens.add(token);
        this.coreModule.effectiveExports.set(token, rec);
      }
    }
  }

  /**
   * Locate a ProviderRecord strictly obeying module encapsulation rules:
   * 1. Own module providers
   * 2. Directly imported modules' `effectiveExports`
   * 3. Global modules' `effectiveExports`
   * @param {any} token
   * @param {any} requestingModule
   * @returns {any | null}
   */
  _findVisibleProvider(token, requestingModule) {
    if (requestingModule) {
      if (requestingModule.providers.has(token)) {
        return requestingModule.providers.get(token);
      }
      for (const imp of requestingModule.imports) {
        if (imp.effectiveExports.has(token)) {
          return imp.effectiveExports.get(token);
        }
      }
    }
    for (const gm of this.globalModules) {
      if (gm.effectiveExports.has(token)) {
        return gm.effectiveExports.get(token);
      }
    }
    return null;
  }

  /**
   * Find where a hidden token is actually defined so error diagnostics are maximally actionable.
   * @param {any} token
   * @returns {any | null}
   */
  _findAnyDefiningModule(token) {
    for (const modNode of this.modules) {
      if (modNode.providers.has(token)) {
        return modNode;
      }
    }
    return null;
  }

  /**
   * Build a detailed strict encapsulation or missing provider error.
   * @param {any} token
   * @param {any} requestingModule
   */
  _createMissingProviderError(token, requestingModule) {
    const tokenName = tokenToString(token);
    const reqModName = requestingModule?.name || 'Root';
    const defMod = this._findAnyDefiningModule(token);
    if (defMod) {
      const isImported = requestingModule?.imports?.includes(defMod);
      if (isImported) {
        return new DiEncapsulationError(
          `DI Encapsulation Error: Module "${reqModName}" cannot inject "${tokenName}". ` +
            `Provider "${tokenName}" is declared in "${defMod.name}" but not listed in "${defMod.name}.exports".`,
          { token: tokenName, requestingModule: reqModName, definingModule: defMod.name }
        );
      }
      return new DiEncapsulationError(
        `DI Encapsulation Error: Module "${reqModName}" cannot inject "${tokenName}". ` +
          `Provider "${tokenName}" belongs to "${defMod.name}", which is not imported by "${reqModName}" (or does not export "${tokenName}").`,
        { token: tokenName, requestingModule: reqModName, definingModule: defMod.name }
      );
    }
    return new DiEncapsulationError(
      `DI Resolution Error: No provider found for "${tokenName}" in module "${reqModName}".`,
      { token: tokenName, requestingModule: reqModName }
    );
  }

  /**
   * Publish diagnostic event for `nulweld:di:resolve` if subscribed.
   * @param {any} token
   * @param {string} moduleName
   * @param {string} scope
   * @param {boolean} cached
   * @param {number} startMs
   */
  _publishResolveDiagnostic(token, moduleName, scope, cached, startMs) {
    if (!diResolveChannel.hasSubscribers) return;
    diResolveChannel.publish({
      token: tokenToString(token),
      module: moduleName,
      scope,
      cached,
      durationMs: performance.now() - startMs,
    });
  }

  /**
   * Follow a `useExisting` alias chain to its concrete ProviderRecord while detecting cycles.
   * @param {any} aliasRec
   * @returns {any | null}
   */
  _resolveAliasTarget(aliasRec) {
    /** @type {Array<{ token: any, name: string }>} */
    const visited = [{ token: aliasRec.token, name: tokenToString(aliasRec.token) }];
    let cur = aliasRec;
    while (cur && cur.kind === 'alias') {
      const nextToken = resolveForwardRef(cur.useExisting);
      const cycleIdx = visited.findIndex((e) => e.token === nextToken);
      if (cycleIdx !== -1) {
        const cycle = [...visited.slice(cycleIdx).map((e) => e.name), tokenToString(nextToken)];
        throw new CircularDependencyError(cycle);
      }
      const nextRec = this._findVisibleProvider(nextToken, cur.moduleNode);
      if (!nextRec) {
        throw this._createMissingProviderError(nextToken, cur.moduleNode);
      }
      visited.push({ token: nextRec.token, name: tokenToString(nextRec.token) });
      cur = nextRec;
    }
    return cur;
  }

  /**
   * Reject injecting a `Scope.REQUEST` provider into a `SINGLETON` provider or controller.
   * @param {any} rec
   * @param {Array<{ token: any, name: string, scope?: string | null }>} resolvingStack
   */
  _assertNoRequestScopeContagion(rec, resolvingStack) {
    if (rec.scope !== Scope.REQUEST) return;
    const singletonConsumer = resolvingStack.find((e) => e.scope === Scope.SINGLETON);
    if (singletonConsumer) {
      throw new Error(
        `DI Scope Error: Cannot inject REQUEST-scoped provider "${tokenToString(rec.token)}" into SINGLETON "${singletonConsumer.name}". ` +
          `Inject RequestContext or resolve per-request via ModuleRef.resolve(${tokenToString(rec.token)}).`
      );
    }
  }

  /**
   * Synchronously resolve a token within `requestingModule` (powers `inject()`).
   * Uses a per-call-chain `resolvingStack` & `forwardBoxes` so concurrent async resolutions never collide.
   * @param {any} rawToken
   * @param {any} requestingModule
   * @param {{ optional?: boolean }} [opts]
   * @param {Array<{ token: any, name: string, scope?: string | null }>} [resolvingStack]
   * @param {Map<any, { target: any, proxy: any }>} [forwardBoxes]
   * @returns {any}
   */
  resolveSync(rawToken, requestingModule, opts = {}, resolvingStack = [], forwardBoxes = new Map()) {
    const deferred = isForwardRef(rawToken);
    const token = resolveForwardRef(rawToken);
    const startMs = performance.now();

    if (token === ModuleRef) {
      return new ModuleRef(this, requestingModule);
    }

    const rec = this._findVisibleProvider(token, requestingModule);
    if (!rec) {
      if (opts.optional) return undefined;
      throw this._createMissingProviderError(token, requestingModule);
    }

    // Alias provider with cycle detection (keyed by provider record so distinct modules sharing a private token don't false-positive)
    if (rec.kind === 'alias') {
      const aliasIdx = resolvingStack.findIndex((e) => (/** @type {any} */ (e).rec ? /** @type {any} */ (e).rec === rec : e.token === rec.token));
      if (aliasIdx !== -1) {
        const cycle = [
          ...resolvingStack.slice(aliasIdx).map((e) => e.name),
          tokenToString(rec.token),
        ];
        throw new CircularDependencyError(cycle);
      }
      const aliasStack = [...resolvingStack, { token: rec.token, name: tokenToString(rec.token), scope: null, rec }];
      return this.resolveSync(rec.useExisting, rec.moduleNode, opts, aliasStack, forwardBoxes);
    }

    this._assertNoRequestScopeContagion(rec, resolvingStack);

    // Singleton cache hit
    if (rec.scope === Scope.SINGLETON && rec.initialized) {
      this._publishResolveDiagnostic(token, rec.moduleNode.name, rec.scope, true, startMs);
      return rec.instance;
    }

    // Request-scoped cache hit
    if (rec.scope === Scope.REQUEST) {
      const reqStore = requestContextStorage.getStore();
      if (reqStore && reqStore.requestScopedInstances.has(rec)) {
        this._publishResolveDiagnostic(token, rec.moduleNode.name, rec.scope, true, startMs);
        return reqStore.requestScopedInstances.get(rec);
      }
    }

    // Cycle check (per-call-chain, keyed by provider record)
    const inStackIdx = resolvingStack.findIndex((e) => (/** @type {any} */ (e).rec ? /** @type {any} */ (e).rec === rec : e.token === rec.token));
    if (inStackIdx !== -1) {
      if (deferred) {
        let box = forwardBoxes.get(rec);
        if (!box) {
          box = { target: undefined, proxy: null };
          box.proxy = createForwardRefProxy(box);
          forwardBoxes.set(rec, box);
        }
        return box.proxy;
      }
      const cycle = [
        ...resolvingStack.slice(inStackIdx).map((e) => e.name),
        tokenToString(rec.token),
      ];
      throw new CircularDependencyError(cycle);
    }

    const nextStack = [
      ...resolvingStack,
      { token: rec.token, name: tokenToString(rec.token), scope: rec.scope, rec },
    ];
    let instance;
    try {
      if (rec.kind === 'value') {
        instance = rec.useValue;
      } else if (rec.kind === 'factory') {
        const deps = (rec.inject || []).map((depTok) => {
          const isOpt = Boolean(depTok && typeof depTok === 'object' && depTok.optional);
          const actualTok = depTok && typeof depTok === 'object' && 'token' in depTok ? depTok.token : depTok;
          return this.resolveSync(actualTok, rec.moduleNode, { optional: isOpt }, nextStack, forwardBoxes);
        });
        instance = runInInjectionContext(
          (t, o) => this.resolveSync(t, rec.moduleNode, o, nextStack, forwardBoxes),
          () => rec.useFactory(...deps)
        );
        if (instance && typeof instance.then === 'function') {
          throw new Error(
            `Provider "${tokenToString(rec.token)}" returned a Promise from useFactory during synchronous inject(). Ensure async providers are SINGLETON or resolved via moduleRef.resolve().`
          );
        }
      } else if (rec.kind === 'class') {
        instance = this.instantiateClassSync(rec.useClass, rec.moduleNode, nextStack, forwardBoxes);
      }

      this._storeResolvedInstance(rec, instance, forwardBoxes);
    } finally {
      forwardBoxes.delete(rec);
    }

    this._publishResolveDiagnostic(token, rec.moduleNode.name, rec.scope, false, startMs);
    return instance;
  }

  /**
   * Asynchronously resolve a token (handles async `useFactory` and full dependency trees).
   * Uses a per-call-chain `resolvingStack` & `forwardBoxes` so concurrent async requests never collide.
   * @param {any} rawToken
   * @param {any} requestingModule
   * @param {{ optional?: boolean }} [opts]
   * @param {Array<{ token: any, name: string, scope?: string | null }>} [resolvingStack]
   * @param {Map<any, { target: any, proxy: any }>} [forwardBoxes]
   * @returns {Promise<any>}
   */
  async resolveAsync(rawToken, requestingModule, opts = {}, resolvingStack = [], forwardBoxes = new Map()) {
    const deferred = isForwardRef(rawToken);
    const token = resolveForwardRef(rawToken);
    const startMs = performance.now();

    if (token === ModuleRef) {
      return new ModuleRef(this, requestingModule);
    }

    const rec = this._findVisibleProvider(token, requestingModule);
    if (!rec) {
      if (opts.optional) return undefined;
      throw this._createMissingProviderError(token, requestingModule);
    }

    if (rec.kind === 'alias') {
      const aliasIdx = resolvingStack.findIndex((e) => (/** @type {any} */ (e).rec ? /** @type {any} */ (e).rec === rec : e.token === rec.token));
      if (aliasIdx !== -1) {
        const cycle = [
          ...resolvingStack.slice(aliasIdx).map((e) => e.name),
          tokenToString(rec.token),
        ];
        throw new CircularDependencyError(cycle);
      }
      const aliasStack = [...resolvingStack, { token: rec.token, name: tokenToString(rec.token), scope: null, rec }];
      return this.resolveAsync(rec.useExisting, rec.moduleNode, opts, aliasStack, forwardBoxes);
    }

    this._assertNoRequestScopeContagion(rec, resolvingStack);

    const reqStore = rec.scope === Scope.REQUEST ? requestContextStorage.getStore() : null;

    if (rec.scope === Scope.SINGLETON && rec.initialized) {
      this._publishResolveDiagnostic(token, rec.moduleNode.name, rec.scope, true, startMs);
      return rec.instance;
    }

    if (rec.scope === Scope.REQUEST && reqStore && reqStore.requestScopedInstances.has(rec)) {
      this._publishResolveDiagnostic(token, rec.moduleNode.name, rec.scope, true, startMs);
      return reqStore.requestScopedInstances.get(rec);
    }

    const inStackIdx = resolvingStack.findIndex((e) => (/** @type {any} */ (e).rec ? /** @type {any} */ (e).rec === rec : e.token === rec.token));
    if (inStackIdx !== -1) {
      if (deferred) {
        let box = forwardBoxes.get(rec);
        if (!box) {
          box = { target: undefined, proxy: null };
          box.proxy = createForwardRefProxy(box);
          forwardBoxes.set(rec, box);
        }
        return box.proxy;
      }
      const cycle = [
        ...resolvingStack.slice(inStackIdx).map((e) => e.name),
        tokenToString(rec.token),
      ];
      throw new CircularDependencyError(cycle);
    }

    // Deduplicate concurrent async SINGLETON / REQUEST instantiations (checked after cycle detection).
    // Guard against concurrent mutual `resolveAsync` deadlocks via a wait-for graph cycle check.
    const wouldDeadlockPending = (waitGraph, targetRec) => {
      if (!waitGraph || resolvingStack.length === 0) return false;
      const callerRecs = new Set();
      for (let i = 0; i < resolvingStack.length; i++) {
        if (/** @type {any} */ (resolvingStack[i]).rec) {
          callerRecs.add(/** @type {any} */ (resolvingStack[i]).rec);
        }
      }
      if (callerRecs.size === 0) return false;
      /** @type {Set<any>} */
      const visited = new Set([targetRec]);
      const queue = [targetRec];
      while (queue.length > 0) {
        const cur = queue.shift();
        const deps = waitGraph.get(cur);
        if (!deps) continue;
        for (const next of deps) {
          if (callerRecs.has(next)) return true;
          if (!visited.has(next)) {
            visited.add(next);
            queue.push(next);
          }
        }
      }
      return false;
    };

    const awaitWithWaitEdge = async (waitGraph, promise) => {
      const waiterRec = resolvingStack.length > 0
        ? /** @type {any} */ (resolvingStack[resolvingStack.length - 1]).rec
        : null;
      if (!waiterRec || !waitGraph) {
        return promise;
      }
      let set = waitGraph.get(waiterRec);
      if (!set) {
        set = new Set();
        waitGraph.set(waiterRec, set);
      }
      set.add(rec);
      try {
        return await promise;
      } finally {
        set.delete(rec);
        if (set.size === 0) {
          waitGraph.delete(waiterRec);
        }
      }
    };

    if (rec.scope === Scope.SINGLETON && rec.initPromise) {
      if (wouldDeadlockPending(this._singletonWaitGraph, rec)) {
        if (deferred) {
          if (!rec._pendingForwardBox) {
            const box = { target: undefined, proxy: null };
            box.proxy = createForwardRefProxy(box);
            rec._pendingForwardBox = box;
          }
          return rec._pendingForwardBox.proxy;
        }
        throw new CircularDependencyError([
          ...resolvingStack.map((e) => e.name),
          tokenToString(rec.token),
        ]);
      }
      return awaitWithWaitEdge(this._singletonWaitGraph, rec.initPromise);
    }
    if (rec.scope === Scope.REQUEST && reqStore) {
      if (!reqStore.requestScopedPending) {
        reqStore.requestScopedPending = new Map();
      }
      if (!reqStore.requestWaitGraph) {
        reqStore.requestWaitGraph = new Map();
      }
      const pending = reqStore.requestScopedPending.get(rec);
      if (pending) {
        if (wouldDeadlockPending(reqStore.requestWaitGraph, rec)) {
          if (deferred) {
            if (!reqStore.requestForwardBoxes) {
              reqStore.requestForwardBoxes = new Map();
            }
            let box = reqStore.requestForwardBoxes.get(rec);
            if (!box) {
              box = { target: undefined, proxy: null };
              box.proxy = createForwardRefProxy(box);
              reqStore.requestForwardBoxes.set(rec, box);
            }
            return box.proxy;
          }
          throw new CircularDependencyError([
            ...resolvingStack.map((e) => e.name),
            tokenToString(rec.token),
          ]);
        }
        return awaitWithWaitEdge(reqStore.requestWaitGraph, pending);
      }
    }

    const nextStack = [
      ...resolvingStack,
      { token: rec.token, name: tokenToString(rec.token), scope: rec.scope, rec },
    ];
    let settled = false;
    /** @type {Promise<any>} */
    let createPromise;
    createPromise = (async () => {
      let instance;
      try {
        if (rec.kind === 'value') {
          instance = rec.useValue;
        } else if (rec.kind === 'factory') {
          const deps = [];
          for (const depTok of rec.inject || []) {
            const isOpt = Boolean(depTok && typeof depTok === 'object' && depTok.optional);
            const actualTok = depTok && typeof depTok === 'object' && 'token' in depTok ? depTok.token : depTok;
            deps.push(await this.resolveAsync(actualTok, rec.moduleNode, { optional: isOpt }, nextStack, forwardBoxes));
          }
          const maybePromise = runInInjectionContext(
            (t, o) => this.resolveSync(t, rec.moduleNode, o, nextStack, forwardBoxes),
            () => rec.useFactory(...deps)
          );
          instance = maybePromise && typeof maybePromise.then === 'function'
            ? await maybePromise
            : maybePromise;
        } else if (rec.kind === 'class') {
          instance = await this.instantiateClassAsync(rec.useClass, rec.moduleNode, nextStack, forwardBoxes);
        }

        this._storeResolvedInstance(rec, instance, forwardBoxes);
      } finally {
        settled = true;
        forwardBoxes.delete(rec);
        if (rec.scope === Scope.SINGLETON && rec.initPromise === createPromise) {
          rec.initPromise = null;
          if (!rec.initialized) {
            rec._pendingForwardBox = null;
          }
        }
        if (rec.scope === Scope.REQUEST && reqStore?.requestScopedPending?.get(rec) === createPromise) {
          reqStore.requestScopedPending.delete(rec);
          if (!reqStore.requestScopedInstances.has(rec)) {
            reqStore.requestForwardBoxes?.delete(rec);
          }
        }
      }

      this._publishResolveDiagnostic(token, rec.moduleNode.name, rec.scope, false, startMs);
      return instance;
    })();

    if (!settled) {
      if (rec.scope === Scope.SINGLETON) {
        rec.initPromise = createPromise;
      } else if (rec.scope === Scope.REQUEST && reqStore) {
        reqStore.requestScopedPending.set(rec, createPromise);
      }
    }

    return createPromise;
  }

  /**
   * Store a resolved instance in its scope bucket and hydrate any pending `forwardRef` proxies.
   * @param {any} rec
   * @param {any} instance
   * @param {Map<any, { target: any, proxy: any }>} [forwardBoxes]
   */
  _storeResolvedInstance(rec, instance, forwardBoxes) {
    const box = forwardBoxes?.get(rec);
    if (box) {
      box.target = instance;
      forwardBoxes.delete(rec);
    }

    if (rec.scope === Scope.SINGLETON) {
      if (rec._pendingForwardBox) {
        rec._pendingForwardBox.target = instance;
        rec._pendingForwardBox = null;
      }
      rec.instance = instance;
      rec.initialized = true;
      this._trackLifecycleInstance(rec.moduleNode, instance);
      if (rec.descriptorHooks) {
        this._trackLifecycleInstance(rec.moduleNode, rec.descriptorHooks);
      }
    } else if (rec.scope === Scope.REQUEST) {
      const reqStore = requestContextStorage.getStore();
      if (reqStore) {
        const reqBox = reqStore.requestForwardBoxes?.get(rec);
        if (reqBox) {
          reqBox.target = instance;
          reqStore.requestForwardBoxes.delete(rec);
        }
        reqStore.requestScopedInstances.set(rec, instance);
      }
    }
  }

  /**
   * Synchronously instantiate a class with constructor params, `inject()` field initializers,
   * and `@Inject` property injections.
   * @param {Function} TargetClass
   * @param {any} moduleNode
   * @param {Array<{ token: any, name: string, scope?: string | null }>} [resolvingStack]
   * @param {Map<any, { target: any, proxy: any }>} [forwardBoxes]
   */
  instantiateClassSync(TargetClass, moduleNode, resolvingStack = [], forwardBoxes = new Map()) {
    const { ctorParams, properties } = readClassInjectionSpec(TargetClass);
    const args = ctorParams.map((p) => {
      if (p.token === undefined || p.token === null) return undefined;
      return this.resolveSync(p.token, moduleNode, { optional: p.optional }, resolvingStack, forwardBoxes);
    });

    const instance = runInInjectionContext(
      (t, o) => this.resolveSync(t, moduleNode, o, resolvingStack, forwardBoxes),
      () => new (/** @type {any} */ (TargetClass))(...args)
    );

    for (const prop of properties) {
      instance[prop.key] = this.resolveSync(prop.token, moduleNode, { optional: prop.optional }, resolvingStack, forwardBoxes);
    }
    return instance;
  }

  /**
   * Asynchronously instantiate a class (pre-resolving async constructor deps before `new`).
   * @param {Function} TargetClass
   * @param {any} moduleNode
   * @param {Array<{ token: any, name: string, scope?: string | null }>} [resolvingStack]
   * @param {Map<any, { target: any, proxy: any }>} [forwardBoxes]
   */
  async instantiateClassAsync(TargetClass, moduleNode, resolvingStack = [], forwardBoxes = new Map()) {
    const { ctorParams, properties } = readClassInjectionSpec(TargetClass);
    const args = [];
    for (const p of ctorParams) {
      if (p.token === undefined || p.token === null) {
        args.push(undefined);
      } else {
        args.push(await this.resolveAsync(p.token, moduleNode, { optional: p.optional }, resolvingStack, forwardBoxes));
      }
    }

    const instance = runInInjectionContext(
      (t, o) => this.resolveSync(t, moduleNode, o, resolvingStack, forwardBoxes),
      () => new (/** @type {any} */ (TargetClass))(...args)
    );

    for (const prop of properties) {
      instance[prop.key] = await this.resolveAsync(prop.token, moduleNode, { optional: prop.optional }, resolvingStack, forwardBoxes);
    }
    return instance;
  }

  /**
   * Resolve a provider from the application container (used by `app.get(Token)` & `ModuleRef.get()`).
   * When `strict: true`, enforces visibility from `moduleNode` (or rootModule).
   * When `strict: false` (default for external `app.get()`), searches rootModule first then all modules.
   * @template T
   * @param {any} token
   * @param {{ moduleNode?: any, strict?: boolean, optional?: boolean }} [opts]
   * @returns {T}
   */
  get(token, opts = {}) {
    const targetMod = opts.moduleNode || this.rootModule;
    if (opts.strict) {
      return this.resolveSync(token, targetMod, { optional: opts.optional });
    }
    const visible = this._findVisibleProvider(resolveForwardRef(token), targetMod);
    if (visible) {
      return this.resolveSync(token, targetMod, { optional: opts.optional });
    }
    // Non-strict external lookup (e.g. `app.get(OrdersService)` in tests/scripts)
    const defMod = this._findAnyDefiningModule(resolveForwardRef(token));
    if (defMod) {
      return this.resolveSync(token, defMod, { optional: opts.optional });
    }
    // Also allow resolving controller instances by controller class
    const ctrlEntry = this.controllerEntries.find((e) => e.controllerDef === token);
    if (ctrlEntry) return ctrlEntry.instance;

    if (opts.optional) return /** @type {any} */ (undefined);
    throw this._createMissingProviderError(token, targetMod);
  }

  /**
   * Locate the owning visibility module for a pipeline component (Guard, Interceptor, Pipe, Filter).
   * Global enhancers (`opts.isGlobal === true`) prefer `rootModule` (so providers registered in
   * `AppModule` or overridden via `overrideProvider()` resolve consistently even on child routes
   * and 404 errors), falling back to `moduleNode`. Route/controller enhancers strictly check `moduleNode`
   * (falling back to `rootModule` only when `moduleNode` is absent, e.g. 404 errors).
   * @param {Function} item
   * @param {any} moduleNode
   * @param {{ isGlobal?: boolean }} [opts]
   * @returns {{ visible: any, resolveModule: any, adHocModule: any }}
   */
  _locatePipelineComponentModule(item, moduleNode, opts = undefined) {
    const isGlobal = Boolean(opts?.isGlobal);
    if (isGlobal) {
      if (this.rootModule) {
        const rootVis = this._findVisibleProvider(item, this.rootModule);
        if (rootVis) return { visible: rootVis, resolveModule: this.rootModule, adHocModule: this.rootModule };
      }
      if (moduleNode && moduleNode !== this.rootModule) {
        const modVis = this._findVisibleProvider(item, moduleNode);
        if (modVis) return { visible: modVis, resolveModule: moduleNode, adHocModule: moduleNode };
      }
      return { visible: null, resolveModule: this.rootModule || moduleNode, adHocModule: this.rootModule || moduleNode };
    }
    const targetMod = moduleNode || this.rootModule;
    const vis = this._findVisibleProvider(item, targetMod);
    return { visible: vis, resolveModule: targetMod, adHocModule: targetMod };
  }

  /**
   * Instantiate or resolve a pipeline component (Guard, Interceptor, Pipe, ExceptionFilter).
   * Accepts an already-created object instance, a class constructor (resolved via DI if registered,
   * or instantiated with `moduleNode` injection context!), or a plain function.
   * @param {any} item
   * @param {any} moduleNode
   * @param {{ isGlobal?: boolean }} [opts]
   * @returns {any}
   */
  resolvePipelineComponent(item, moduleNode, opts = undefined) {
    if (!item) return null;
    if (typeof item === 'function') {
      // Distinguish callable guard/pipe helper functions (having `.canActivate`/`.transform`/`.intercept`/`.catch`)
      // from constructible classes!
      if (
        typeof item.canActivate === 'function' ||
        typeof item.intercept === 'function' ||
        typeof item.transform === 'function' ||
        typeof item.catch === 'function'
      ) {
        return item;
      }
      const { visible, resolveModule, adHocModule } = this._locatePipelineComponentModule(item, moduleNode, opts);
      if (visible) {
        return this.resolveSync(item, resolveModule);
      }
      // Only instantiate as a DI class if decorated with INJECTABLE_META or its prototype defines a pipeline method.
      // Otherwise return the plain/arrow function directly!
      const proto = item.prototype;
      const isPipelineClass = Boolean(
        getMeta(item, INJECTABLE_META) ||
        (proto && (
          typeof proto.canActivate === 'function' ||
          typeof proto.intercept === 'function' ||
          typeof proto.transform === 'function' ||
          typeof proto.catch === 'function'
        ))
      );
      if (!isPipelineClass) {
        return item;
      }
      // Otherwise instantiate on-the-fly with active DI context (caches singleton if no REQUEST scope)
      if (!this._adHocComponentCache) {
        /** @type {WeakMap<Function, Map<any, any>>} */
        this._adHocComponentCache = new WeakMap();
      }
      const scope = getClassScope(item);
      if (scope === Scope.SINGLETON) {
        let modMap = this._adHocComponentCache.get(item);
        if (!modMap) {
          modMap = new Map();
          this._adHocComponentCache.set(item, modMap);
        }
        if (modMap.has(adHocModule)) return modMap.get(adHocModule);
        const adHocStack = [{ token: item, name: item.name || 'PipelineComponent', scope: Scope.SINGLETON }];
        const inst = this.instantiateClassSync(item, adHocModule, adHocStack);
        modMap.set(adHocModule, inst);
        return inst;
      }
      if (scope === Scope.REQUEST) {
        const reqStore = requestContextStorage.getStore();
        if (reqStore) {
          let modMap = reqStore.requestScopedInstances.get(item);
          if (!(modMap instanceof Map)) {
            modMap = new Map();
            reqStore.requestScopedInstances.set(item, modMap);
          }
          if (modMap.has(adHocModule)) return modMap.get(adHocModule);
          const adHocStack = [{ token: item, name: item.name || 'PipelineComponent', scope: Scope.REQUEST }];
          const inst = this.instantiateClassSync(item, adHocModule, adHocStack);
          modMap.set(adHocModule, inst);
          return inst;
        }
      }
      return this.instantiateClassSync(item, adHocModule);
    }
    return item;
  }

  /**
   * Asynchronously instantiate or resolve a pipeline component (Guard, Interceptor, Pipe, ExceptionFilter),
   * supporting async `useFactory` and async `Scope.REQUEST` providers as well as global root-module DI.
   * @param {any} item
   * @param {any} moduleNode
   * @param {{ isGlobal?: boolean }} [opts]
   * @returns {Promise<any>}
   */
  async resolvePipelineComponentAsync(item, moduleNode, opts = undefined) {
    if (!item) return null;
    if (typeof item === 'function') {
      if (
        typeof item.canActivate === 'function' ||
        typeof item.intercept === 'function' ||
        typeof item.transform === 'function' ||
        typeof item.catch === 'function'
      ) {
        return item;
      }
      const { visible, resolveModule, adHocModule } = this._locatePipelineComponentModule(item, moduleNode, opts);
      if (visible) {
        return this.resolveAsync(item, resolveModule);
      }
      const proto = item.prototype;
      const isPipelineClass = Boolean(
        getMeta(item, INJECTABLE_META) ||
        (proto && (
          typeof proto.canActivate === 'function' ||
          typeof proto.intercept === 'function' ||
          typeof proto.transform === 'function' ||
          typeof proto.catch === 'function'
        ))
      );
      if (!isPipelineClass) {
        return item;
      }
      if (!this._adHocComponentCache) {
        /** @type {WeakMap<Function, Map<any, any>>} */
        this._adHocComponentCache = new WeakMap();
      }
      if (!this._adHocComponentPending) {
        /** @type {WeakMap<Function, Map<any, Promise<any>>>} */
        this._adHocComponentPending = new WeakMap();
      }
      const scope = getClassScope(item);
      if (scope === Scope.SINGLETON) {
        let modMap = this._adHocComponentCache.get(item);
        if (!modMap) {
          modMap = new Map();
          this._adHocComponentCache.set(item, modMap);
        }
        if (modMap.has(adHocModule)) return modMap.get(adHocModule);
        let pendingMap = this._adHocComponentPending.get(item);
        if (!pendingMap) {
          pendingMap = new Map();
          this._adHocComponentPending.set(item, pendingMap);
        }
        const existing = pendingMap.get(adHocModule);
        if (existing) return existing;
        const adHocStack = [{ token: item, name: item.name || 'PipelineComponent', scope: Scope.SINGLETON }];
        let settled = false;
        /** @type {Promise<any>} */
        let createPromise;
        createPromise = (async () => {
          try {
            const inst = await this.instantiateClassAsync(item, adHocModule, adHocStack);
            modMap.set(adHocModule, inst);
            return inst;
          } finally {
            settled = true;
            if (pendingMap.get(adHocModule) === createPromise) {
              pendingMap.delete(adHocModule);
            }
          }
        })();
        if (!settled) {
          pendingMap.set(adHocModule, createPromise);
        }
        return createPromise;
      }
      if (scope === Scope.REQUEST) {
        const reqStore = requestContextStorage.getStore();
        if (reqStore) {
          let modMap = reqStore.requestScopedInstances.get(item);
          if (!(modMap instanceof Map)) {
            modMap = new Map();
            reqStore.requestScopedInstances.set(item, modMap);
          }
          if (modMap.has(adHocModule)) return modMap.get(adHocModule);
          if (!reqStore.requestScopedPending) {
            reqStore.requestScopedPending = new Map();
          }
          let pendingMap = reqStore.requestScopedPending.get(item);
          if (!(pendingMap instanceof Map)) {
            pendingMap = new Map();
            reqStore.requestScopedPending.set(item, pendingMap);
          }
          const existing = pendingMap.get(adHocModule);
          if (existing) return existing;
          const adHocStack = [{ token: item, name: item.name || 'PipelineComponent', scope: Scope.REQUEST }];
          let settled = false;
          /** @type {Promise<any>} */
          let createPromise;
          createPromise = (async () => {
            try {
              const inst = await this.instantiateClassAsync(item, adHocModule, adHocStack);
              modMap.set(adHocModule, inst);
              return inst;
            } finally {
              settled = true;
              if (pendingMap.get(adHocModule) === createPromise) {
                pendingMap.delete(adHocModule);
              }
            }
          })();
          if (!settled) {
            pendingMap.set(adHocModule, createPromise);
          }
          return createPromise;
        }
      }
      return this.instantiateClassAsync(item, adHocModule);
    }
    return item;
  }

  /**
   * Return a JSON-serializable snapshot of the compiled Module & DI graph for `@nulweld/devtools`.
   */
  getModuleGraph() {
    return {
      rootModule: this.rootModule?.name || null,
      modules: this.topologicalModules.map((mod) => ({
        id: mod.id,
        name: mod.name,
        global: mod.global,
        imports: mod.imports.map((imp) => imp.name),
        exports: [...mod.effectiveExports.keys()].map((tok) => tokenToString(tok)),
        providers: [...mod.providers.values()].map((rec) => ({
          token: tokenToString(rec.token),
          kind: rec.kind,
          scope: rec.scope,
          exported: mod.effectiveExports.has(rec.token),
        })),
        controllers: mod.controllers.map((ctrl) => {
          const meta = getMeta(ctrl, CONTROLLER_META);
          return {
            name: meta?.name || ctrl?.name || 'AnonymousController',
            prefix: meta?.prefix || '/',
          };
        }),
      })),
    };
  }
}
