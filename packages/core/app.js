// @ts-check
/**
 * Microkernel Application & Plugin Lifecycle for Nulweld.
 * Zero external dependencies.
 */

import {
  h,
  AppContext,
  useContext,
  render,
  hydrate,
  renderToString,
  adoptStylesheet,
  releaseStylesheets,
  isRenderingSSR,
  APP_BRAND,
} from './vdom.js';
import { effect, untrack } from './signals.js';
import {
  isInjectable,
  initInstanceSignals,
  getInjectMetadata,
  getParamTypesMetadata,
  getEffectsMeta,
} from './component.js';

/**
 * Format a DI token or class constructor for diagnostic error messages.
 * @param {any} token
 * @returns {string}
 */
function formatToken(token) {
  if (typeof token === 'function') return token.name || '[AnonymousClass]';
  return String(token);
}

/**
 * Create a unique dependency injection token.
 * @template T
 * @param {string} [description]
 * @returns {symbol}
 */
export function createToken(description) {
  return Symbol(description);
}

/**
 * Read a service previously registered via `app.provide(token, value)` (or an `@Injectable()`
 * service class) inside any component.
 * @template T
 * @param {symbol | (new (...args: any[]) => T)} token
 * @param {T} [defaultValue]
 * @returns {T}
 */
export function useInject(token, defaultValue) {
  const app = useContext(AppContext);
  if (app) {
    if (arguments.length >= 2) {
      return app.inject(token, defaultValue);
    }
    return app.inject(token);
  }
  if (arguments.length >= 2) {
    return /** @type {T} */ (defaultValue);
  }
  throw new Error(`useInject(${formatToken(token)}) called outside of a Nulweld app.`);
}

/**
 * Create a Nulweld microkernel application with DI context and plugin lifecycle.
 * @param {Function} RootComponent
 */
export function createApp(RootComponent) {
  if (typeof RootComponent !== 'function') {
    throw new TypeError('createApp(RootComponent) requires a component function.');
  }

  /** @type {Map<any, any>} */
  const context = new Map();

  /** @type {Map<any, Function>} Lazy singleton class providers registered via `app.provide(ServiceClass)` */
  const classProviders = new Map();

  /** @type {any[]} Active DI resolution chain for circular dependency detection */
  const resolvingStack = [];

  /** @type {Array<() => void>} */
  const serviceCleanups = [];

  /** @type {Array<{ instance: any, effectKeys: Array<string | symbol> }>} */
  const deferredServiceEffects = [];

  /** @type {Array<{ name: string, version: string, styles: string[] }>} */
  const plugins = [];

  /** @type {Set<string>} */
  const installedPluginNames = new Set();

  /** @type {WeakSet<object>} */
  const installedAnonymousPlugins = new WeakSet();

  /** @type {Array<() => void>} */
  const cleanups = [];

  /** @type {Array<() => (void | (() => void))>} */
  const initHooks = [];

  /** @type {Array<() => (void | (() => void))>} */
  const afterViewInitHooks = [];

  /** @type {Array<() => void>} */
  const destroyHooks = [];

  let initHooksRan = false;

  /**
   * Run registered `app.onInit(...)` callbacks once (idempotent across SSR & mount).
   */
  function runInitHooks() {
    if (initHooksRan) return;
    initHooksRan = true;
    for (let i = 0; i < initHooks.length; i++) {
      const cleanup = untrack(initHooks[i]);
      if (typeof cleanup === 'function' && !isRenderingSSR()) {
        cleanups.push(cleanup);
      }
    }
  }

  /** @type {Array<{ pluginName: string, href: string }>} */
  const pendingStyles = [];

  /** @type {Set<string>} */
  const adoptedHrefs = new Set();

  /** @type {any} */
  let mountedContainer = null;

  /** @type {any} */
  let mountedDocument = null;

  /** @type {boolean} */
  let viewMounted = false;

  /**
   * Build the root VNode wrapped in `AppContext.Provider`.
   */
  function createRootVNode() {
    return h(AppContext.Provider, { value: app }, h(RootComponent, null));
  }

  /**
   * Adopt all registered plugin stylesheets into `doc.head`.
   * @param {any} doc
   */
  function adoptPendingStyles(doc) {
    if (!doc || !doc.head) return;
    for (let i = 0; i < pendingStyles.length; i++) {
      const entry = pendingStyles[i];
      adoptStylesheet(doc, entry.href, entry.pluginName, adoptedHrefs);
    }
  }

  const app = {
    [APP_BRAND]: true,
    plugins,
    context,

    /**
     * Install a plugin (`{ name, version, styles?, install(app, options?) => void | (() => void) }`).
     * @param {{ name: string, version: string, styles?: string[], install: (app: any, options?: any) => (void | (() => void)) }} plugin
     * @param {any} [options]
     */
    use(plugin, options) {
      if (!plugin || typeof plugin !== 'object' || typeof plugin.install !== 'function') {
        throw new TypeError('app.use(plugin) expects a plugin object with an install(app, options?) method.');
      }
      const hasExplicitName = typeof plugin.name === 'string' && plugin.name.trim().length > 0;
      const name = hasExplicitName ? plugin.name : 'anonymous-plugin';
      const version = typeof plugin.version === 'string' ? plugin.version : '0.0.0';

      // Idempotent deduplication: by plugin name for named plugins, by identity for anonymous plugins
      if (hasExplicitName) {
        if (installedPluginNames.has(name)) {
          return app;
        }
        installedPluginNames.add(name);
      } else {
        if (installedAnonymousPlugins.has(plugin)) {
          return app;
        }
        installedAnonymousPlugins.add(plugin);
      }

      const styles = Array.isArray(plugin.styles) ? plugin.styles.filter((s) => typeof s === 'string' && s.length > 0) : [];
      const descriptor = { name, version, styles };
      plugins.push(descriptor);

      let cleanup;
      try {
        cleanup = plugin.install(app, options);
      } catch (err) {
        if (hasExplicitName) {
          installedPluginNames.delete(name);
        } else {
          installedAnonymousPlugins.delete(plugin);
        }
        const idx = plugins.indexOf(descriptor);
        if (idx !== -1) plugins.splice(idx, 1);
        throw err;
      }

      for (let i = 0; i < styles.length; i++) {
        pendingStyles.push({ pluginName: name, href: styles[i] });
      }
      if (mountedDocument) {
        adoptPendingStyles(mountedDocument);
      }

      if (typeof cleanup === 'function') {
        cleanups.push(cleanup);
      }
      return app;
    },

    /**
     * Provide a value/service under a DI token, or register an `@Injectable()` service class
     * for lazy singleton instantiation (`app.provide(OrdersStore)`).
     * @template T
     * @param {any} token
     * @param {T} [value]
     */
    provide(token, value) {
      if (arguments.length === 1 && typeof token === 'function') {
        classProviders.set(token, token);
        context.delete(token);
        return app;
      }
      classProviders.delete(token);
      context.set(token, value);
      return app;
    },

    /**
     * Retrieve a provided value/service by DI token or lazily instantiate a registered
     * or `@Injectable()` singleton class (resolving `@Inject()` deps with cycle detection).
     * @template T
     * @param {any} token
     * @param {T} [defaultValue]
     * @returns {T}
     */
    inject(token, defaultValue) {
      const actualToken =
        token && typeof token === 'object' && typeof token.resolve === 'function'
          ? token.resolve()
          : token;

      if (context.has(actualToken)) {
        return context.get(actualToken);
      }

      const ServiceClass =
        classProviders.get(actualToken) ||
        (typeof actualToken === 'function' && isInjectable(actualToken) ? actualToken : null);

      if (ServiceClass) {
        if (resolvingStack.includes(actualToken)) {
          const cycle = [...resolvingStack, actualToken].map(formatToken).join(' -> ');
          throw new Error(`Circular dependency detected: ${cycle}`);
        }
        resolvingStack.push(actualToken);
        try {
          const injectMeta = getInjectMetadata(ServiceClass);
          const paramTypes = getParamTypesMetadata(ServiceClass);
          const paramKeys = Object.keys(injectMeta.params);
          let instance;
          if (paramKeys.length > 0 || paramTypes.some(Boolean)) {
            const maxIdx = Math.max(paramTypes.length - 1, ...paramKeys.map((k) => Number(k)));
            const args = new Array(maxIdx + 1);
            for (let i = 0; i <= maxIdx; i++) {
              const explicit = injectMeta.params[i];
              const depTok = explicit ? explicit.token : paramTypes[i];
              if (depTok !== undefined) {
                args[i] = explicit?.optional ? app.inject(depTok, undefined) : app.inject(depTok);
              }
            }
            instance = new ServiceClass(...args);
          } else {
            instance = new ServiceClass();
          }

          initInstanceSignals(instance);

          for (const key of Reflect.ownKeys(injectMeta.properties)) {
            const spec = injectMeta.properties[key];
            if (!spec) continue;
            instance[key] = spec.optional
              ? app.inject(spec.token, undefined)
              : app.inject(spec.token);
          }

          const effectKeys = getEffectsMeta(ServiceClass);
          if (effectKeys.length > 0) {
            if (isRenderingSSR()) {
              deferredServiceEffects.push({ instance, effectKeys });
            } else {
              for (let i = 0; i < effectKeys.length; i++) {
                const methodKey = effectKeys[i];
                if (typeof instance[methodKey] === 'function') {
                  serviceCleanups.push(effect(() => instance[methodKey]()));
                }
              }
            }
          }

          context.set(actualToken, instance);
          return instance;
        } finally {
          resolvingStack.pop();
        }
      }

      if (arguments.length >= 2) {
        return /** @type {T} */ (defaultValue);
      }
      throw new Error(`No provider found for token: ${formatToken(actualToken)}`);
    },

    /**
     * Register an application initialization hook invoked once before mount or SSR render.
     * May optionally return a cleanup function invoked on `app.unmount()`.
     * @param {() => (void | (() => void))} fn
     */
    onInit(fn) {
      if (typeof fn !== 'function') {
        throw new TypeError('app.onInit(fn) expects a function.');
      }
      if (initHooksRan) {
        const cleanup = untrack(fn);
        if (typeof cleanup === 'function' && !isRenderingSSR()) {
          cleanups.push(cleanup);
        }
      } else {
        initHooks.push(fn);
      }
      return app;
    },

    /**
     * Register an application hook invoked right after `app.mount(...)` / hydration completes.
     * May optionally return a cleanup function invoked on `app.unmount()`.
     * @param {() => (void | (() => void))} fn
     */
    afterViewInit(fn) {
      if (typeof fn !== 'function') {
        throw new TypeError('app.afterViewInit(fn) expects a function.');
      }
      if (viewMounted) {
        const cleanup = untrack(fn);
        if (typeof cleanup === 'function') {
          cleanups.push(cleanup);
        }
      } else {
        afterViewInitHooks.push(fn);
      }
      return app;
    },

    /**
     * Alias for `app.afterViewInit(fn)`.
     * @param {() => (void | (() => void))} fn
     */
    onMount(fn) {
      return app.afterViewInit(fn);
    },

    /**
     * Register an application destruction hook invoked during `app.unmount()`.
     * @param {() => void} fn
     */
    onDestroy(fn) {
      if (typeof fn !== 'function') {
        throw new TypeError('app.onDestroy(fn) expects a function.');
      }
      destroyHooks.push(fn);
      return app;
    },

    /**
     * Alias for `app.onDestroy(fn)`.
     * @param {() => void} fn
     */
    onUnmount(fn) {
      return app.onDestroy(fn);
    },

    /**
     * Mount the application into a DOM element or CSS selector.
     * @param {string | any} target
     * @param {{ hydrate?: boolean }} [options]
     */
    mount(target, options) {
      let container = target;
      if (typeof target === 'string') {
        if (typeof document === 'undefined') {
          throw new Error('Cannot resolve CSS selector mount target outside a browser/DOM environment.');
        }
        container = document.querySelector(target);
      }
      if (!container) {
        throw new Error(`Mount target not found: ${String(target)}`);
      }

      runInitHooks();

      const doc = container.ownerDocument || (typeof document !== 'undefined' ? document : null);
      const prevServiceCleanupsLen = serviceCleanups.length;
      const pendingDeferred = deferredServiceEffects.splice(0);
      mountedContainer = container;
      mountedDocument = doc;
      viewMounted = false;

      try {
        adoptPendingStyles(doc);

        if (pendingDeferred.length > 0) {
          for (let i = 0; i < pendingDeferred.length; i++) {
            const { instance, effectKeys } = pendingDeferred[i];
            for (let j = 0; j < effectKeys.length; j++) {
              const methodKey = effectKeys[j];
              if (typeof instance[methodKey] === 'function') {
                serviceCleanups.push(effect(() => instance[methodKey]()));
              }
            }
          }
        }

        const rootVNode = createRootVNode();
        if (options && options.hydrate) {
          hydrate(rootVNode, container);
        } else {
          render(rootVNode, container);
        }
      } catch (err) {
        while (serviceCleanups.length > prevServiceCleanupsLen) {
          const fn = serviceCleanups.pop();
          if (fn) {
            try {
              fn();
            } catch {}
          }
        }
        if (pendingDeferred.length > 0) {
          deferredServiceEffects.unshift(...pendingDeferred);
        }
        if (doc && adoptedHrefs.size > 0) {
          releaseStylesheets(doc, adoptedHrefs);
        }
        mountedContainer = null;
        mountedDocument = null;
        viewMounted = false;
        throw err;
      }

      viewMounted = true;
      const pendingAfterView = afterViewInitHooks.splice(0);
      for (let i = 0; i < pendingAfterView.length; i++) {
        const cleanup = untrack(pendingAfterView[i]);
        if (typeof cleanup === 'function') {
          cleanups.push(cleanup);
        }
      }

      return app;
    },

    /**
     * Unmount the rendered VDOM tree, release adopted stylesheets, and run destroy/plugin cleanups in reverse order.
     */
    unmount() {
      viewMounted = false;
      if (mountedContainer) {
        render(null, mountedContainer);
        mountedContainer = null;
      }
      if (mountedDocument) {
        releaseStylesheets(mountedDocument, adoptedHrefs);
        mountedDocument = null;
      }
      while (destroyHooks.length > 0) {
        const fn = destroyHooks.pop();
        if (fn) untrack(fn);
      }
      while (serviceCleanups.length > 0) {
        const fn = serviceCleanups.pop();
        if (fn) untrack(fn);
      }
      while (cleanups.length > 0) {
        const fn = cleanups.pop();
        if (fn) untrack(fn);
      }
      initHooksRan = false;
    },

    /**
     * Server-side render this app (with all registered plugins and providers active) to an HTML string.
     * @param {{ ssrState?: any }} [options]
     * @returns {string}
     */
    renderToString(options) {
      return renderToString(app, options);
    },

    /** @internal */
    _createRootVNode: createRootVNode,
    /** @internal */
    _runInitHooks: runInitHooks,
  };

  return app;
}
