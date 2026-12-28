// @ts-check
/**
 * Microkernel Application & Plugin Lifecycle for Nulweld.
 * Zero external dependencies.
 */

import {
  h,
  AppContext,
  render,
  hydrate,
  renderToString,
  adoptStylesheet,
  releaseStylesheets,
  isRenderingSSR,
  APP_BRAND,
} from './vdom.js';
import { runInInjectionContext } from './hooks.js';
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

  /** @type {Array<{ instance: any, effectKeys: Array<string | symbol>, disposers: Array<() => void> }>} */
  const deferredServiceEffects = [];

  /** @type {Map<any, { instance: any, effectKeys: Array<string | symbol>, disposers: Array<() => void> }>} */
  const singletonServiceEffects = new Map();

  /**
   * Dispose active `@Effect()` disposers belonging to a singleton service entry
   * and detach them from `serviceCleanups`.
   * @param {{ instance: any, effectKeys: Array<string | symbol>, disposers: Array<() => void> }} entry
   */
  function disposeServiceEffectEntry(entry) {
    const disposers = entry.disposers.splice(0);
    for (let i = 0; i < disposers.length; i++) {
      const idx = serviceCleanups.indexOf(disposers[i]);
      if (idx !== -1) {
        serviceCleanups.splice(idx, 1);
      }
    }
    /** @type {unknown} */
    let firstError = undefined;
    let hasError = false;
    for (let i = disposers.length - 1; i >= 0; i--) {
      try {
        untrack(disposers[i]);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
      }
    }
    if (hasError) {
      throw firstError;
    }
  }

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

  /** @type {Array<() => (void | (() => void))>} */
  const pendingMountViewHooks = [];

  /** @type {Array<() => void>} */
  const afterViewCleanups = [];

  /** @type {Array<() => void>} */
  const destroyHooks = [];

  let initHooksRan = false;
  let completedInitCount = 0;
  let afterViewActive = false;
  let inMountRender = false;
  let mountSeq = 0;

  /**
   * Run registered `app.onInit(...)` callbacks once (idempotent across SSR & mount;
   * tracks per-hook completion so a throwing hook can be retried without re-running prior hooks).
   */
  function runInitHooks() {
    if (initHooksRan) return;
    while (completedInitCount < initHooks.length) {
      const hook = initHooks[completedInitCount];
      const cleanup = untrack(hook);
      completedInitCount++;
      if (typeof cleanup === 'function' && !isRenderingSSR()) {
        cleanups.push(cleanup);
      }
    }
    initHooksRan = true;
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
      const prevEffectEntry = singletonServiceEffects.get(token);
      if (prevEffectEntry) {
        singletonServiceEffects.delete(token);
        const idx = deferredServiceEffects.indexOf(prevEffectEntry);
        if (idx !== -1) deferredServiceEffects.splice(idx, 1);
      }
      if (arguments.length === 1 && typeof token === 'function') {
        classProviders.set(token, token);
        context.delete(token);
      } else {
        classProviders.delete(token);
        context.set(token, value);
      }
      if (prevEffectEntry) {
        disposeServiceEffectEntry(prevEffectEntry);
      }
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
          return untrack(() => {
            const injectMeta = getInjectMetadata(ServiceClass);
            const paramTypes = getParamTypesMetadata(ServiceClass);
            const paramKeys = Object.keys(injectMeta.params);
            const serviceResolver = (depToken, opts) => {
              const hasDef = Boolean(
                opts && typeof opts === 'object' && Object.prototype.hasOwnProperty.call(opts, 'defaultValue'),
              );
              const isOpt = Boolean(opts?.optional || hasDef);
              return isOpt
                ? app.inject(depToken, hasDef ? opts.defaultValue : undefined)
                : app.inject(depToken);
            };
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
              instance = runInInjectionContext(serviceResolver, () => new ServiceClass(...args));
            } else {
              instance = runInInjectionContext(serviceResolver, () => new ServiceClass());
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
              /** @type {{ instance: any, effectKeys: Array<string | symbol>, disposers: Array<() => void> }} */
              const entry = { instance, effectKeys, disposers: [] };
              if (isRenderingSSR()) {
                deferredServiceEffects.push(entry);
                singletonServiceEffects.set(actualToken, entry);
              } else {
                /** @type {Array<() => void>} */
                const ownDisposers = [];
                try {
                  for (let i = 0; i < effectKeys.length; i++) {
                    const methodKey = effectKeys[i];
                    if (typeof instance[methodKey] === 'function') {
                      ownDisposers.push(effect(() => instance[methodKey]()));
                    }
                  }
                } catch (err) {
                  while (ownDisposers.length > 0) {
                    const dispose = ownDisposers.pop();
                    if (dispose) {
                      try {
                        untrack(dispose);
                      } catch {}
                    }
                  }
                  throw err;
                }
                for (let i = 0; i < ownDisposers.length; i++) {
                  entry.disposers.push(ownDisposers[i]);
                  serviceCleanups.push(ownDisposers[i]);
                }
                singletonServiceEffects.set(actualToken, entry);
              }
            }

            context.set(actualToken, instance);
            return instance;
          });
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
      if (inMountRender) {
        pendingMountViewHooks.push(fn);
      } else if (viewMounted) {
        const cleanup = untrack(fn);
        if (typeof cleanup === 'function') {
          if (!viewMounted) {
            untrack(cleanup);
          } else {
            afterViewCleanups.push(cleanup);
          }
        }
        afterViewInitHooks.push(fn);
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
     * - `hydrate: true` strictly hydrates server-rendered DOM (throws on mismatch).
     * - `hydrate: 'auto'` hydrates when server-rendered children exist, falling back cleanly to `render()` on mismatch.
     * @param {string | any} target
     * @param {{ hydrate?: boolean | 'auto' }} [options]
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

      const doc = container.ownerDocument || (typeof document !== 'undefined' ? document : null);

      const wasSameContainer = mountedContainer === container;
      if (mountedContainer && !wasSameContainer) {
        const prevContainer = mountedContainer;
        const prevDoc = mountedDocument;
        mountedContainer = null;
        viewMounted = false;
        afterViewActive = false;
        try {
          render(null, prevContainer);
        } finally {
          while (afterViewCleanups.length > 0) {
            const fn = afterViewCleanups.pop();
            if (fn) {
              try {
                untrack(fn);
              } catch {}
            }
          }
          if (prevDoc && prevDoc !== doc) {
            mountedDocument = null;
            app._document = null;
            releaseStylesheets(prevDoc, adoptedHrefs);
          }
        }
      }

      runInitHooks();

      const prevCleanups = new Set(serviceCleanups);
      const prevSingletonEntries = new Set(singletonServiceEffects.values());
      const pendingDeferred = deferredServiceEffects.splice(0);
      mountedContainer = container;
      mountedDocument = doc;
      app._document = doc;
      viewMounted = false;

      try {
        adoptPendingStyles(doc);

        if (pendingDeferred.length > 0) {
          for (let i = 0; i < pendingDeferred.length; i++) {
            const entry = pendingDeferred[i];
            const { instance, effectKeys } = entry;
            for (let j = 0; j < effectKeys.length; j++) {
              const methodKey = effectKeys[j];
              if (typeof instance[methodKey] === 'function') {
                const dispose = effect(() => instance[methodKey]());
                entry.disposers.push(dispose);
                serviceCleanups.push(dispose);
              }
            }
          }
        }

        const rootVNode = createRootVNode();
        const hydrateOpt = options && options.hydrate;
        inMountRender = true;
        try {
          if (hydrateOpt === true) {
            hydrate(rootVNode, container, { strict: true });
          } else if (hydrateOpt === 'auto') {
            let hasSsrContent = false;
            const nodes = container.childNodes;
            if (nodes && nodes.length > 0) {
              for (let i = 0; i < nodes.length; i++) {
                const n = nodes[i];
                if (n.nodeType === 1 || (n.nodeType === 3 && String(n.nodeValue || '').trim() !== '')) {
                  hasSsrContent = true;
                  break;
                }
              }
            }
            if (hasSsrContent) {
              hydrate(rootVNode, container, {
                strict: false,
                onMismatch(hydrateErr) {
                  if (typeof console !== 'undefined' && typeof console.warn === 'function') {
                    console.warn(
                      '[nulweld] Hydration mismatch detected; falling back to clean client render:',
                      hydrateErr instanceof Error ? hydrateErr.message : hydrateErr,
                    );
                  }
                },
              });
            } else {
              render(rootVNode, container);
            }
          } else {
            render(rootVNode, container);
          }
        } finally {
          inMountRender = false;
        }
      } catch (err) {
        pendingMountViewHooks.length = 0;
        for (let i = serviceCleanups.length - 1; i >= 0; i--) {
          const fn = serviceCleanups[i];
          if (!prevCleanups.has(fn)) {
            serviceCleanups.splice(i, 1);
            try {
              untrack(fn);
            } catch {}
          }
        }
        const activeSingletonEntries = new Set(singletonServiceEffects.values());
        if (pendingDeferred.length > 0) {
          /** @type {typeof pendingDeferred} */
          const requeue = [];
          for (let i = 0; i < pendingDeferred.length; i++) {
            const entry = pendingDeferred[i];
            entry.disposers.length = 0;
            if (activeSingletonEntries.has(entry) && !deferredServiceEffects.includes(entry)) {
              requeue.push(entry);
            }
          }
          if (requeue.length > 0) {
            deferredServiceEffects.unshift(...requeue);
          }
        }
        for (const entry of activeSingletonEntries) {
          if (!prevSingletonEntries.has(entry)) {
            entry.disposers.length = 0;
            if (!deferredServiceEffects.includes(entry)) {
              deferredServiceEffects.push(entry);
            }
          }
        }
        if (wasSameContainer) {
          try {
            render(null, container);
          } catch {}
          while (afterViewCleanups.length > 0) {
            const fn = afterViewCleanups.pop();
            if (fn) {
              try {
                untrack(fn);
              } catch {}
            }
          }
          afterViewActive = false;
        }
        if (doc && adoptedHrefs.size > 0) {
          releaseStylesheets(doc, adoptedHrefs);
        }
        mountedContainer = null;
        mountedDocument = null;
        app._document = null;
        viewMounted = false;
        throw err;
      }

      const currentMountSeq = ++mountSeq;
      viewMounted = true;
      const hooksToRun = afterViewActive
        ? pendingMountViewHooks.splice(0)
        : [...afterViewInitHooks, ...pendingMountViewHooks.splice(0)];
      afterViewActive = true;
      /** @type {unknown} */
      let firstHookError = undefined;
      let hasHookError = false;
      for (let i = 0; i < hooksToRun.length; i++) {
        if (!viewMounted || mountSeq !== currentMountSeq) break;
        try {
          const cleanup = untrack(hooksToRun[i]);
          if (typeof cleanup === 'function') {
            if (!viewMounted || mountSeq !== currentMountSeq) {
              untrack(cleanup);
            } else {
              afterViewCleanups.push(cleanup);
            }
          }
        } catch (err) {
          if (!hasHookError) {
            hasHookError = true;
            firstHookError = err;
          }
        }
      }
      if (hasHookError) {
        throw firstHookError;
      }

      return app;
    },

    /**
     * Unmount the rendered VDOM tree, release adopted stylesheets, and run destroy/plugin cleanups in reverse order.
     */
    unmount() {
      ++mountSeq;
      viewMounted = false;
      afterViewActive = false;
      pendingMountViewHooks.length = 0;
      /** @type {unknown} */
      let firstError = undefined;
      let hasError = false;
      /** @param {() => void} fn */
      const safeRun = (fn) => {
        try {
          fn();
        } catch (err) {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
        }
      };

      if (mountedContainer) {
        const prevContainer = mountedContainer;
        mountedContainer = null;
        safeRun(() => render(null, prevContainer));
      }
      if (mountedDocument) {
        const prevDoc = mountedDocument;
        mountedDocument = null;
        app._document = null;
        safeRun(() => releaseStylesheets(prevDoc, adoptedHrefs));
      }
      while (destroyHooks.length > 0) {
        const fn = destroyHooks.pop();
        if (fn) safeRun(() => untrack(fn));
      }
      while (serviceCleanups.length > 0) {
        const fn = serviceCleanups.pop();
        if (fn) safeRun(() => untrack(fn));
      }
      for (const entry of singletonServiceEffects.values()) {
        entry.disposers.length = 0;
        if (!deferredServiceEffects.includes(entry)) {
          deferredServiceEffects.push(entry);
        }
      }
      while (afterViewCleanups.length > 0) {
        const fn = afterViewCleanups.pop();
        if (fn) safeRun(() => untrack(fn));
      }
      while (cleanups.length > 0) {
        const fn = cleanups.pop();
        if (fn) safeRun(() => untrack(fn));
      }
      initHooksRan = false;
      completedInitCount = 0;

      if (hasError) {
        throw firstError;
      }
    },

    /**
     * Server-side render this app (with all registered plugins and providers active) to an HTML string.
     * @param {{ ssrState?: any }} [options]
     * @returns {string}
     */
    renderToString(options) {
      return renderToString(app, options);
    },

    /**
     * Full SSR document render helper: awaits installed router readiness (`isReady()`),
     * renders HTML via `renderToString()`, and collects `<head>` tags, `<html>` attributes,
     * hydration state, and HTTP status (`200` / `404`) for `@nulweld/server` `WebAppModule`.
     * @param {{ ssrState?: any }} [options]
     * @returns {Promise<{ html: string, head: string, htmlAttrs: Record<string, string>, state: any, status: number }>}
     */
    async renderDocument(options) {
      if (app._router && typeof app._router.isReady === 'function') {
        await app._router.isReady();
      }
      const html = renderToString(app, options);
      const head = app._head && typeof app._head.renderToString === 'function'
        ? app._head.renderToString()
        : '';
      const htmlAttrs = app._head && typeof app._head.getHtmlAttrs === 'function'
        ? app._head.getHtmlAttrs()
        : {};
      const status =
        app._router && app._router.current && typeof app._router.current.value?.status === 'number'
          ? app._router.current.value.status
          : 200;
      return {
        html,
        head,
        htmlAttrs,
        state: options?.ssrState,
        status,
      };
    },

    /** @internal */
    _router: /** @type {any} */ (null),
    /** @internal */
    _head: /** @type {any} */ (null),
    /** @internal */
    _document: /** @type {any} */ (null),
    /** @internal */
    _createRootVNode: createRootVNode,
    /** @internal */
    _runInitHooks: runInitHooks,
  };

  return app;
}
