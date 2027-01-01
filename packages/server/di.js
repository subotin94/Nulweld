// @ts-check
/**
 * Dependency Injection primitives, `inject()` context stack, `forwardRef`,
 * `Scope`, and `AsyncLocalStorage`-backed `RequestContext` singleton.
 * Zero external dependencies.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import diagnostics_channel from 'node:diagnostics_channel';
import {
  INJECTABLE_META,
  INJECT_META,
  PARAM_TYPES_META,
  getInjectMetadata,
  getMeta,
  getOwnMeta,
  mergeClassMeta,
} from './metadata.js';
import { setLoggerContextProvider } from './logger.js';

export const diResolveChannel = diagnostics_channel.channel('nulweld:di:resolve');

export const Scope = Object.freeze({
  SINGLETON: 'SINGLETON',
  TRANSIENT: 'TRANSIENT',
  REQUEST: 'REQUEST',
});

const FORWARD_REF_BRAND = Symbol.for('nulweld.forwardRef');
const SERVICE_DESCRIPTOR_BRAND = Symbol.for('nulweld.serviceDescriptor');

/**
 * Create a unique typed DI injection token.
 * @template T
 * @param {string} [description]
 * @returns {symbol}
 */
export function createToken(description) {
  return Symbol(description);
}

/**
 * Defer resolution of a circular module or provider reference.
 * @template T
 * @param {() => T} fn
 * @returns {{ [FORWARD_REF_BRAND]: true, resolve: () => T }}
 */
export function forwardRef(fn) {
  if (typeof fn !== 'function') {
    throw new TypeError('forwardRef(fn) expects a factory function returning the target token or module.');
  }
  return {
    [FORWARD_REF_BRAND]: true,
    resolve: fn,
  };
}

/**
 * Check whether a value is a `forwardRef(...)` wrapper.
 * @param {any} value
 * @returns {boolean}
 */
export function isForwardRef(value) {
  return Boolean(value && typeof value === 'object' && value[FORWARD_REF_BRAND] === true && typeof value.resolve === 'function');
}

/**
 * Unwrap a `forwardRef(...)` wrapper if present.
 * @param {any} value
 * @returns {any}
 */
export function resolveForwardRef(value) {
  let cur = value;
  let guard = 0;
  while (isForwardRef(cur)) {
    cur = cur.resolve();
    if (++guard > 20) {
      throw new Error('Excessively nested forwardRef() chain detected.');
    }
  }
  return cur;
}

/**
 * Human-readable token name for diagnostics & DevTools.
 * @param {any} token
 * @returns {string}
 */
export function tokenToString(token) {
  if (isForwardRef(token)) {
    try {
      return `forwardRef(${tokenToString(token.resolve())})`;
    } catch {
      return 'forwardRef(<unresolved>)';
    }
  }
  if (typeof token === 'symbol') return token.description || token.toString();
  if (typeof token === 'function') return token.name || 'AnonymousClass';
  if (typeof token === 'string') return token;
  if (token && typeof token === 'object' && typeof token.name === 'string') return token.name;
  return String(token);
}

/**
 * Define a zero-compile service factory with `inject()` support.
 * Accepts either:
 * - `defineService({ token?, scope?, setup() { ... } })`
 * - `defineService(ServiceClass, { scope? })`
 * @param {any} configOrClass
 * @param {{ scope?: 'SINGLETON' | 'TRANSIENT' | 'REQUEST' }} [options]
 */
export function defineService(configOrClass, options = {}) {
  if (typeof configOrClass === 'function') {
    mergeClassMeta(configOrClass, INJECTABLE_META, {
      scope: options.scope || Scope.SINGLETON,
    });
    return configOrClass;
  }
  if (!configOrClass || typeof configOrClass !== 'object' || typeof configOrClass.setup !== 'function') {
    throw new TypeError('defineService() requires a class or an object with a setup() factory function.');
  }
  const token = configOrClass.token || createToken(configOrClass.name || 'Service');
  return {
    [SERVICE_DESCRIPTOR_BRAND]: true,
    provide: token,
    name: configOrClass.name || tokenToString(token),
    scope: configOrClass.scope || Scope.SINGLETON,
    useFactory: configOrClass.setup,
    onModuleInit: configOrClass.onModuleInit,
    onInit: configOrClass.onInit,
    onApplicationBootstrap: configOrClass.onApplicationBootstrap,
    beforeApplicationShutdown: configOrClass.beforeApplicationShutdown,
    onModuleDestroy: configOrClass.onModuleDestroy,
    onDestroy: configOrClass.onDestroy,
    onApplicationShutdown: configOrClass.onApplicationShutdown,
  };
}

/**
 * Check if a provider is a `defineService()` descriptor.
 * @param {any} value
 * @returns {boolean}
 */
export function isServiceDescriptor(value) {
  return Boolean(value && typeof value === 'object' && value[SERVICE_DESCRIPTOR_BRAND] === true);
}

/**
 * Marks a class as injectable with an optional scope (`SINGLETON` | `TRANSIENT` | `REQUEST`).
 * Works both as a decorator (`@Injectable()` / `@Injectable({ scope: Scope.REQUEST })`)
 * and as a direct function call (`Injectable(MyService, { scope: Scope.TRANSIENT })`).
 * @param {any} [targetOrOptions]
 * @param {{ scope?: 'SINGLETON' | 'TRANSIENT' | 'REQUEST' }} [maybeOptions]
 */
export function Injectable(targetOrOptions, maybeOptions) {
  if (typeof targetOrOptions === 'function') {
    mergeClassMeta(targetOrOptions, INJECTABLE_META, {
      scope: maybeOptions?.scope || Scope.SINGLETON,
    });
    return targetOrOptions;
  }
  const opts = targetOrOptions && typeof targetOrOptions === 'object' ? targetOrOptions : {};
  return function injectableDecorator(target) {
    if (typeof target === 'function') {
      mergeClassMeta(target, INJECTABLE_META, {
        scope: opts.scope || Scope.SINGLETON,
      });
    }
    return target;
  };
}

const INJECTOR_STACK_KEY = Symbol.for('nulweld.di.injectorStack');

/**
 * Shared synchronous injection context stack powering `inject(Token, opts?)`
 * seamlessly across both `@nulweld/server` and `@nulweld/web`.
 * @returns {Array<{ resolve: (token: any, opts?: { optional?: boolean, defaultValue?: any }) => any }>}
 */
function getActiveInjectorStack() {
  const g = /** @type {any} */ (globalThis);
  if (!Array.isArray(g[INJECTOR_STACK_KEY])) {
    g[INJECTOR_STACK_KEY] = [];
  }
  return g[INJECTOR_STACK_KEY];
}

/**
 * Execute `fn` synchronously with an active DI resolution frame for `inject()`.
 * @template T
 * @param {(token: any, opts?: { optional?: boolean, defaultValue?: any }) => any} resolver
 * @param {() => T} fn
 * @returns {T}
 */
export function runInInjectionContext(resolver, fn) {
  if (typeof resolver !== 'function') {
    throw new TypeError('runInInjectionContext(resolver, fn) expects a resolver function.');
  }
  if (typeof fn !== 'function') {
    throw new TypeError('runInInjectionContext(resolver, fn) expects a callback function.');
  }
  const stack = getActiveInjectorStack();
  stack.push({ resolve: resolver });
  try {
    return fn();
  } finally {
    stack.pop();
  }
}

/**
 * Inject a dependency synchronously during class construction (field initializers / constructor),
 * `defineController().setup()`, `defineService().setup()`, `useFactory()`, or `runInInjectionContext()`.
 * Works identically across backend (`@nulweld/server`) and frontend (`@nulweld/web`).
 * @template T
 * @param {any} token
 * @param {{ optional?: boolean, defaultValue?: T }} [options]
 * @returns {T}
 */
export function inject(token, options = {}) {
  const stack = getActiveInjectorStack();
  const frame = stack[stack.length - 1];
  const hasDefault = Boolean(
    options && typeof options === 'object' && Object.prototype.hasOwnProperty.call(options, 'defaultValue'),
  );
  const isOptional = Boolean(options?.optional || hasDefault);
  if (!frame) {
    if (isOptional) {
      return /** @type {T} */ (hasDefault ? options.defaultValue : undefined);
    }
    throw new Error(
      `inject(${tokenToString(token)}) can only be called synchronously during provider/controller construction, inside setup()/factory execution, or inside runInInjectionContext().`
    );
  }
  const resolved = frame.resolve(token, isOptional ? { ...options, optional: true } : options);
  if (resolved === undefined && hasDefault) {
    return /** @type {T} */ (options.defaultValue);
  }
  return resolved;
}

/**
 * Shared AsyncLocalStorage store powering `RequestContext`, `Logger`, `EventBus`, and REQUEST-scoped providers.
 * @type {AsyncLocalStorage<{
 *   requestId: string,
 *   traceId?: string,
 *   user?: any,
 *   tenantId?: string,
 *   signal?: AbortSignal,
 *   startTime: number,
 *   method?: string,
 *   pathname?: string,
 *   store: Map<any, any>,
 *   requestScopedInstances: Map<any, any>,
 * }>}
 */
export const requestContextStorage = new AsyncLocalStorage();

// Connect ambient RequestContext to Logger automatically
setLoggerContextProvider(() => requestContextStorage.getStore());

/**
 * Anti-contagion `AsyncLocalStorage`-backed `RequestContext` singleton.
 * Injecting `RequestContext` into any `SINGLETON` service grants O(1) per-request
 * access to `requestId`, `user`, `tenantId`, `signal`, `startTime`, and `store`.
 */
export class RequestContext {
  /**
   * Run a callback inside an isolated async request context.
   * @template T
   * @param {{
   *   requestId: string,
   *   traceId?: string,
   *   user?: any,
   *   tenantId?: string,
   *   signal?: AbortSignal,
   *   startTime?: number,
   *   method?: string,
   *   pathname?: string,
   * }} initial
   * @param {() => T} fn
   * @returns {T}
   */
  run(initial, fn) {
    const contextState = {
      requestId: initial.requestId,
      traceId: initial.traceId,
      user: initial.user,
      tenantId: initial.tenantId,
      signal: initial.signal,
      startTime: initial.startTime ?? performance.now(),
      method: initial.method,
      pathname: initial.pathname,
      store: new Map(),
      requestScopedInstances: new Map(),
      requestScopedPending: new Map(),
    };
    return requestContextStorage.run(contextState, fn);
  }

  /** @returns {any} */
  get current() {
    return requestContextStorage.getStore();
  }

  /** @returns {string | undefined} */
  get requestId() {
    return requestContextStorage.getStore()?.requestId;
  }

  /** @returns {string | undefined} */
  get traceId() {
    return requestContextStorage.getStore()?.traceId;
  }

  /** @returns {any} */
  get user() {
    return requestContextStorage.getStore()?.user;
  }

  /** @param {any} value */
  set user(value) {
    const cur = requestContextStorage.getStore();
    if (cur) cur.user = value;
  }

  /** @returns {string | undefined} */
  get tenantId() {
    return requestContextStorage.getStore()?.tenantId;
  }

  /** @param {string | undefined} value */
  set tenantId(value) {
    const cur = requestContextStorage.getStore();
    if (cur) cur.tenantId = value;
  }

  /** @returns {AbortSignal | undefined} */
  get signal() {
    return requestContextStorage.getStore()?.signal;
  }

  /** @returns {number | undefined} */
  get startTime() {
    return requestContextStorage.getStore()?.startTime;
  }

  /** @returns {Map<any, any> | undefined} */
  get store() {
    return requestContextStorage.getStore()?.store;
  }

  /**
   * Read a custom key from the current request store.
   * @template T
   * @param {any} key
   * @returns {T | undefined}
   */
  get(key) {
    return requestContextStorage.getStore()?.store.get(key);
  }

  /**
   * Write a custom key to the current request store.
   * @param {any} key
   * @param {any} value
   */
  set(key, value) {
    const cur = requestContextStorage.getStore();
    if (cur) cur.store.set(key, value);
  }
}

/**
 * Check whether a class directly declares its own constructor `@Inject` / `@Optional`
 * parameter metadata (ignoring property-only `@Inject` fields).
 * @param {any} cls
 * @returns {boolean}
 */
function hasOwnInjectParamMeta(cls) {
  const raw =
    getOwnMeta(cls, INJECT_META) ??
    (cls?.prototype ? getOwnMeta(cls.prototype, INJECT_META) : undefined);
  if (!raw || typeof raw !== 'object') return false;
  if (Array.isArray(raw)) {
    return raw.some((item) => item !== undefined);
  }
  return Boolean(raw.params && typeof raw.params === 'object' && Object.keys(raw.params).length > 0);
}

/**
 * Read constructor parameter dependency specifications from a class, combining:
 * 1. `@Inject(token)` / `@Optional()` (`Symbol.for('nulweld.inject')`)
 * 2. `static inject = [...]`
 * 3. `Symbol.for('nulweld.paramTypes')`
 * 4. `static __nulweldParamTypes = [...]` (emitted by `decorator-compiler.mjs`)
 * @param {Function} TargetClass
 * @returns {{
 *   ctorParams: Array<{ index: number, token: any, optional: boolean }>,
 *   properties: Array<{ key: string | symbol, token: any, optional: boolean }>,
 * }}
 */
export function readClassInjectionSpec(TargetClass) {
  const injectMeta = getInjectMetadata(TargetClass);

  /** @type {any[]} */
  let staticInject = [];
  /** @type {any[]} */
  let paramTypes = [];

  let cur = /** @type {any} */ (TargetClass);
  while (cur && cur !== Function.prototype && cur !== Object.prototype) {
    const ownStaticInject =
      Object.hasOwn(cur, 'inject') && Array.isArray(cur.inject) ? cur.inject : null;
    const ownMetaParamTypes =
      getOwnMeta(cur, PARAM_TYPES_META) ??
      (cur.prototype ? getOwnMeta(cur.prototype, PARAM_TYPES_META) : undefined);
    const ownCompilerParamTypes =
      Object.hasOwn(cur, '__nulweldParamTypes') && Array.isArray(cur.__nulweldParamTypes)
        ? cur.__nulweldParamTypes
        : null;
    const ownHasInjectParams = hasOwnInjectParamMeta(cur);

    if (
      ownStaticInject !== null ||
      Array.isArray(ownMetaParamTypes) ||
      ownCompilerParamTypes !== null ||
      ownHasInjectParams
    ) {
      staticInject = ownStaticInject || [];
      paramTypes = Array.isArray(ownMetaParamTypes)
        ? ownMetaParamTypes
        : ownCompilerParamTypes !== null
          ? ownCompilerParamTypes
          : [];
      break;
    }
    cur = Object.getPrototypeOf(cur);
  }

  const explicitParamIndices = Object.keys(injectMeta.params).map((k) => Number(k));
  const maxLen = Math.max(
    staticInject.length,
    paramTypes.length,
    explicitParamIndices.length > 0 ? Math.max(...explicitParamIndices) + 1 : 0
  );

  /** @type {Array<{ index: number, token: any, optional: boolean }>} */
  const ctorParams = [];
  for (let i = 0; i < maxLen; i++) {
    const metaEntry = injectMeta.params[i];
    const token =
      metaEntry && metaEntry.token !== undefined
        ? metaEntry.token
        : staticInject[i] !== undefined
          ? staticInject[i]
          : paramTypes[i];
    const optional = Boolean(metaEntry?.optional);
    ctorParams.push({ index: i, token, optional });
  }

  /** @type {Array<{ key: string | symbol, token: any, optional: boolean }>} */
  const properties = [];
  const propKeys = [
    ...Object.keys(injectMeta.properties),
    ...Object.getOwnPropertySymbols(injectMeta.properties),
  ];
  for (const key of propKeys) {
    const entry = injectMeta.properties[key];
    if (entry && entry.token !== undefined) {
      properties.push({
        key,
        token: entry.token,
        optional: Boolean(entry.optional),
      });
    }
  }

  return { ctorParams, properties };
}

/**
 * Create a lazy transparent proxy used exclusively when breaking circular
 * `forwardRef(() => Service)` references during singleton construction.
 * @param {{ target: any }} box
 * @returns {any}
 */
export function createForwardRefProxy(box) {
  return new Proxy(Object.create(null), {
    get(_t, prop, receiver) {
      if (!box.target) {
        if (prop === 'then' || prop === Symbol.toStringTag) {
          return undefined;
        }
        throw new Error(`Circular forwardRef dependency accessed property "${String(prop)}" before initialization completed.`);
      }
      const val = Reflect.get(box.target, prop, box.target);
      return typeof val === 'function' ? val.bind(box.target) : val;
    },
    set(_t, prop, value) {
      if (!box.target) return false;
      return Reflect.set(box.target, prop, value, box.target);
    },
    has(_t, prop) {
      return box.target ? Reflect.has(box.target, prop) : false;
    },
    ownKeys() {
      return box.target ? Reflect.ownKeys(box.target) : [];
    },
    getOwnPropertyDescriptor(_t, prop) {
      return box.target ? Reflect.getOwnPropertyDescriptor(box.target, prop) : undefined;
    },
    getPrototypeOf() {
      return box.target ? Reflect.getPrototypeOf(box.target) : null;
    },
  });
}

/**
 * Determine the DI scope of a class provider from its `INJECTABLE_META` or default `SINGLETON`.
 * @param {any} target
 * @returns {'SINGLETON' | 'TRANSIENT' | 'REQUEST'}
 */
export function getClassScope(target) {
  const meta = getMeta(target, INJECTABLE_META);
  if (meta && (meta.scope === Scope.SINGLETON || meta.scope === Scope.TRANSIENT || meta.scope === Scope.REQUEST)) {
    return meta.scope;
  }
  return Scope.SINGLETON;
}
