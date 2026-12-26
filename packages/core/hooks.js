// @ts-check
/**
 * Shared render/commit/SSR state, Class Component DI construction, and Component Hooks
 * (`useState`, `useEffect`, `useMemo`, `useCallback`, `useRef`, `useContext`,
 * `useSignal`, `useComputed`, `useId`, `onMount`, `onCleanup`) for `@nulweld/web`.
 * Zero external dependencies. Zero `node:*` imports.
 */

import { signal, computed, untrack, flushPending } from './signals.js';
import {
  initInstanceSignals,
  initInstanceProps,
  getInjectMetadata,
  getParamTypesMetadata,
  hasCustomLifecycle,
} from './component.js';
import { AppContext } from './vnode.js';

/**
 * Shared mutable render/commit/SSR/hydration state accessed by `reconciler.js`,
 * `hydrate.js`, and `ssr.js`.
 */
export const renderState = {
  /** @type {any} Currently rendering component instance (null when outside render or during SSR). */
  currentComponent: null,
  /** @type {Record<string, any> | null} Current props during SSR functional component render. */
  currentProps: null,
  /** @type {any} Optional SSR state payload active during `renderToString(vnode, { ssrState })`. */
  ssrState: undefined,
  /** @type {boolean} Whether we are currently inside `renderToString`. */
  isSSR: false,
  /** @type {Map<symbol, any>} Active context map during render/SSR. */
  currentContext: new Map(),
  /** @type {Array<() => void>} Post-commit effects queued during the current mount/patch pass. */
  commitEffects: /** @type {Array<() => void>} */ ([]),
  /** @type {number} Nesting depth of active DOM commit passes. */
  commitDepth: 0,
  /** @type {boolean} True during SSR or hydration deterministic `useId()` passes. */
  inDeterministicIdPass: false,
  /** @type {number} Deterministic ID sequence reset per SSR/hydration root pass. */
  hydrationIdCounter: 0,
  /** @type {number} Monotonic client ID counter for dynamic post-mount components. */
  clientIdCounter: 0,
};

/**
 * Internal helper used by `app.js` to skip client-only `@Injectable()` `@Effect()` execution during SSR.
 * @returns {boolean}
 */
export function isRenderingSSR() {
  return renderState.isSSR;
}

/**
 * Resolve a DI token/class from the active AppContext (if present).
 * @param {Map<symbol, any>} context
 * @param {any} token
 * @param {boolean} optional
 * @returns {any}
 */
export function resolveDiFromContext(context, token, optional) {
  const actualToken =
    token && typeof token === 'object' && typeof token.resolve === 'function'
      ? token.resolve()
      : token;
  const app = context.get(AppContext._id);
  if (!app) {
    if (optional) return undefined;
    throw new Error(`@Inject(${String(actualToken?.name ?? actualToken)}) requires mounting inside createApp().`);
  }
  if (optional) {
    return app.inject(actualToken, undefined);
  }
  return app.inject(actualToken);
}

/**
 * Construct a Resolve Class Component instance, resolving constructor DI,
 * upgrading `@Signal()` fields, and injecting `@Inject()` properties.
 * @param {any} CompClass
 * @param {Record<string, any>} props
 * @param {Map<symbol, any>} context
 * @returns {any}
 */
export function createClassComponentInstance(CompClass, props, context) {
  const injectMeta = getInjectMetadata(CompClass);
  const paramTypes = getParamTypesMetadata(CompClass);
  const paramKeys = Object.keys(injectMeta.params);
  const hasCtorDi = paramKeys.length > 0 || paramTypes.some(Boolean);

  let instance;
  if (hasCtorDi) {
    const maxParamIdx = Math.max(
      paramTypes.length - 1,
      ...paramKeys.map((k) => Number(k)),
    );
    const ctorArgs = new Array(maxParamIdx + 1);
    for (let i = 0; i <= maxParamIdx; i++) {
      const explicit = injectMeta.params[i];
      const token = explicit ? explicit.token : paramTypes[i];
      if (token !== undefined) {
        ctorArgs[i] = resolveDiFromContext(context, token, Boolean(explicit?.optional));
      } else if (i === 0) {
        ctorArgs[i] = props;
      } else {
        ctorArgs[i] = undefined;
      }
    }
    instance = new CompClass(...ctorArgs);
  } else {
    instance = new CompClass(props);
  }

  initInstanceSignals(instance);

  for (const key of Reflect.ownKeys(injectMeta.properties)) {
    const spec = injectMeta.properties[key];
    if (!spec) continue;
    instance[key] = resolveDiFromContext(context, spec.token, Boolean(spec.optional));
  }

  initInstanceProps(instance, props);
  return instance;
}

const FORBIDDEN_PROP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Compute Angular-style `SimpleChanges` map between `prevProps` and `nextProps`.
 * Returns `null` when no prop keys changed (or on initial render when `nextProps` has no own keys).
 * @param {Record<string, any> | undefined | null} prevProps
 * @param {Record<string, any> | undefined | null} nextProps
 * @param {boolean} isFirstChange
 * @returns {Record<string, { previousValue: any, currentValue: any, firstChange: boolean }> | null}
 */
export function computePropChanges(prevProps, nextProps, isFirstChange) {
  const prev = prevProps && typeof prevProps === 'object' ? prevProps : {};
  const next = nextProps && typeof nextProps === 'object' ? nextProps : {};
  /** @type {Record<string, { previousValue: any, currentValue: any, firstChange: boolean }>} */
  const changes = {};
  let hasChange = false;

  if (isFirstChange) {
    const keys = Object.keys(next);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (FORBIDDEN_PROP_KEYS.has(k)) continue;
      changes[k] = {
        previousValue: undefined,
        currentValue: next[k],
        firstChange: true,
      };
      hasChange = true;
    }
    return hasChange ? changes : null;
  }

  const prevKeys = Object.keys(prev);
  const nextKeys = Object.keys(next);
  const seen = new Set();
  for (let i = 0; i < nextKeys.length; i++) {
    const k = nextKeys[i];
    if (FORBIDDEN_PROP_KEYS.has(k)) continue;
    seen.add(k);
    if (!Object.is(prev[k], next[k])) {
      changes[k] = {
        previousValue: prev[k],
        currentValue: next[k],
        firstChange: false,
      };
      hasChange = true;
    }
  }
  for (let i = 0; i < prevKeys.length; i++) {
    const k = prevKeys[i];
    if (FORBIDDEN_PROP_KEYS.has(k) || seen.has(k)) continue;
    if (!Object.is(prev[k], undefined)) {
      changes[k] = {
        previousValue: prev[k],
        currentValue: undefined,
        firstChange: false,
      };
      hasChange = true;
    }
  }

  return hasChange ? changes : null;
}

/**
 * Execute initial Class Component lifecycle hooks (`onChanges` with `firstChange: true`,
 * followed by `onInit`) synchronously before first `render()` across client mount,
 * hydration, and SSR.
 * @param {any} classInstance
 * @param {Record<string, any>} props
 * @returns {(() => void) | null}
 */
export function runClassInitLifecycle(classInstance, props) {
  if (!classInstance || typeof classInstance !== 'object') return null;
  if (hasCustomLifecycle(classInstance, 'onChanges')) {
    const initialChanges = computePropChanges(undefined, props, true);
    if (initialChanges) {
      untrack(() => classInstance.onChanges(initialChanges, undefined));
    }
  }
  if (hasCustomLifecycle(classInstance, 'onInit')) {
    const cleanup = untrack(() => classInstance.onInit());
    if (typeof cleanup === 'function' && !renderState.isSSR) {
      return cleanup;
    }
  }
  return null;
}

/**
 * Verify hooks are called inside a component render.
 * @param {string} name
 */
function assertInComponent(name) {
  if (!renderState.currentComponent && !renderState.isSSR) {
    throw new Error(`${name}() must be called inside a functional component during render.`);
  }
}

/**
 * Compare hook dependency arrays using `Object.is`.
 * @param {readonly unknown[] | undefined} prevDeps
 * @param {readonly unknown[] | undefined} nextDeps
 * @returns {boolean}
 */
export function depsChanged(prevDeps, nextDeps) {
  if (!prevDeps || !nextDeps) return true;
  if (prevDeps.length !== nextDeps.length) return true;
  for (let i = 0; i < nextDeps.length; i++) {
    if (!Object.is(prevDeps[i], nextDeps[i])) return true;
  }
  return false;
}

/**
 * Run pending post-commit `useEffect` hooks safely outside reactive tracking.
 */
export function flushCommitEffects() {
  if (renderState.commitDepth > 0) return;
  if (renderState.commitEffects.length > 0) {
    const queue = renderState.commitEffects;
    renderState.commitEffects = [];
    for (let i = 0; i < queue.length; i++) {
      untrack(queue[i]);
    }
  }
  flushPending();
}

/**
 * Queue a component's pending `useEffect` slots to run after DOM commit.
 * @param {any} inst
 */
export function queueComponentEffects(inst) {
  if (inst.pendingEffectSlots.length === 0) return;
  const slots = inst.pendingEffectSlots;
  inst.pendingEffectSlots = [];
  renderState.commitEffects.push(() => {
    if (inst.unmounted) return;
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      if (slot.cleanup) {
        const cleanup = slot.cleanup;
        slot.cleanup = null;
        cleanup();
        if (inst.unmounted) return;
      }
      slot.prevDeps = slot.deps;
      slot.mounted = true;
      const res = slot.fn();
      if (typeof res === 'function') {
        if (inst.unmounted) {
          res();
        } else {
          slot.cleanup = res;
        }
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Public Hooks
// ---------------------------------------------------------------------------

/**
 * State hook for functional components.
 * @template T
 * @param {T | (() => T)} initial
 * @returns {[T, (next: T | ((prev: T) => T)) => void]}
 */
export function useState(initial) {
  assertInComponent('useState');
  if (renderState.isSSR) {
    const val = typeof initial === 'function' ? /** @type {() => T} */ (initial)() : initial;
    return [val, () => {}];
  }
  const inst = renderState.currentComponent;
  const idx = inst.hookIndex++;
  if (idx >= inst.hooks.length) {
    const initialVal = typeof initial === 'function' ? /** @type {() => T} */ (initial)() : initial;
    const slot = {
      value: initialVal,
      /** @param {T | ((prev: T) => T)} action */
      setter: (action) => {
        if (inst.unmounted) return;
        const nextVal = typeof action === 'function' ? /** @type {(prev: T) => T} */ (action)(slot.value) : action;
        if (Object.is(slot.value, nextVal)) return;
        slot.value = nextVal;
        inst._scheduleUpdate();
      },
    };
    inst.hooks.push(slot);
  }
  const slot = inst.hooks[idx];
  return [slot.value, slot.setter];
}

/**
 * Side-effect hook executed after DOM commit with optional cleanup and dependency array.
 * @param {() => (void | (() => void))} fn
 * @param {readonly unknown[]} [deps]
 */
export function useEffect(fn, deps) {
  assertInComponent('useEffect');
  if (renderState.isSSR) return;
  const inst = renderState.currentComponent;
  const idx = inst.hookIndex++;
  if (idx >= inst.hooks.length) {
    const slot = {
      kind: 'effect',
      fn,
      deps,
      prevDeps: undefined,
      cleanup: /** @type {(() => void) | null} */ (null),
      mounted: false,
    };
    inst.hooks.push(slot);
    inst.effectSlots.push(slot);
    inst.pendingEffectSlots.push(slot);
  } else {
    const slot = inst.hooks[idx];
    const shouldRun = deps === undefined || depsChanged(slot.prevDeps, deps);
    slot.fn = fn;
    slot.deps = deps;
    if (shouldRun) {
      inst.pendingEffectSlots.push(slot);
    }
  }
}

/**
 * Memoization hook recomputing only when `deps` change.
 * @template T
 * @param {() => T} fn
 * @param {readonly unknown[]} [deps]
 * @returns {T}
 */
export function useMemo(fn, deps) {
  assertInComponent('useMemo');
  if (renderState.isSSR) {
    return fn();
  }
  const inst = renderState.currentComponent;
  const idx = inst.hookIndex++;
  if (idx >= inst.hooks.length) {
    const value = fn();
    inst.hooks.push({ value, deps });
    return value;
  }
  const slot = inst.hooks[idx];
  if (deps === undefined || depsChanged(slot.deps, deps)) {
    slot.value = fn();
    slot.deps = deps;
  }
  return slot.value;
}

/**
 * Memoize a callback function reference across renders until `deps` change.
 * @template {Function} T
 * @param {T} fn
 * @param {readonly unknown[]} [deps]
 * @returns {T}
 */
export function useCallback(fn, deps) {
  assertInComponent('useCallback');
  if (renderState.isSSR) {
    return fn;
  }
  return useMemo(() => fn, deps);
}

/**
 * Persistent mutable ref hook (`{ current }`).
 * @template T
 * @param {T} initial
 * @returns {{ current: T }}
 */
export function useRef(initial) {
  assertInComponent('useRef');
  if (renderState.isSSR) {
    return { current: initial };
  }
  const inst = renderState.currentComponent;
  const idx = inst.hookIndex++;
  if (idx >= inst.hooks.length) {
    inst.hooks.push({ current: initial });
  }
  return inst.hooks[idx];
}

/**
 * Read the nearest ancestor `<Ctx.Provider>` value, or `Ctx.defaultValue` if none exists.
 * @template T
 * @param {{ _id: symbol, defaultValue: T }} ctx
 * @returns {T}
 */
export function useContext(ctx) {
  assertInComponent('useContext');
  if (renderState.currentContext.has(ctx._id)) {
    return renderState.currentContext.get(ctx._id);
  }
  return ctx.defaultValue;
}

/**
 * Create a component-scoped reactive signal preserved across re-renders.
 * @template T
 * @param {T} initial
 * @returns {{ value: T, peek(): T, subscribe(fn: (value: T, prevValue: T) => void): () => void }}
 */
export function useSignal(initial) {
  assertInComponent('useSignal');
  if (renderState.isSSR) {
    return signal(initial);
  }
  return useMemo(() => signal(initial), []);
}

/**
 * Create a component-scoped lazy memoized computed signal preserved across re-renders.
 * Invalidates automatically on re-renders so closures capturing props/useState stay fresh.
 * @template T
 * @param {() => T} fn
 * @returns {{ readonly value: T, peek(): T, subscribe(fn: (value: T, prevValue: T) => void): () => void }}
 */
export function useComputed(fn) {
  assertInComponent('useComputed');
  if (renderState.isSSR) {
    return computed(fn);
  }
  const inst = renderState.currentComponent;
  const idx = inst.hookIndex++;
  if (idx >= inst.hooks.length) {
    let currentFn = fn;
    const comp = computed(() => currentFn());
    const slot = {
      kind: 'computed',
      comp,
      /** @param {() => T} nextFn */
      setFn(nextFn) {
        currentFn = nextFn;
      },
    };
    inst.hooks.push(slot);
    return comp;
  }
  const slot = inst.hooks[idx];
  slot.setFn(fn);
  if (typeof slot.comp._invalidate === 'function') {
    slot.comp._invalidate(inst.scope);
  }
  return slot.comp;
}

/**
 * Generate a stable, hydration-deterministic unique ID (`":r<n>:"`) safe for ARIA/label attributes.
 * Resets cleanly per `renderToString()` and `hydrate()` root pass, and uses a monotonic client
 * sequence for dynamically mounted post-hydration components so IDs never collide.
 * @returns {string}
 */
export function useId() {
  assertInComponent('useId');
  if (renderState.isSSR) {
    return `:r${renderState.hydrationIdCounter++}:`;
  }
  const inst = renderState.currentComponent;
  const idx = inst.hookIndex++;
  if (idx >= inst.hooks.length) {
    const id = renderState.inDeterministicIdPass
      ? `:r${renderState.hydrationIdCounter++}:`
      : `:r${renderState.clientIdCounter++}:`;
    inst.hooks.push({ kind: 'id', id });
  }
  return inst.hooks[idx].id;
}

/**
 * Global window key populated by `@nulweld/server`'s `SsrModule` / `WebAppModule`
 * for safe server-to-client hydration state transfer.
 */
export const SSR_STATE_KEY = '__NULWELD_SSR_STATE__';

/**
 * Returns `true` during `renderToString()` or in a non-browser/Node runtime without `window`/`document`.
 * @returns {boolean}
 */
export function isServer() {
  return renderState.isSSR || typeof window === 'undefined' || typeof document === 'undefined';
}

/**
 * Returns `true` when executing in a browser DOM environment outside SSR.
 * @returns {boolean}
 */
export function isBrowser() {
  return !isServer();
}

/**
 * Read initial SSR state serialized into `window.__NULWELD_SSR_STATE__` (on the client)
 * or passed via `renderToString(vnode, { ssrState })` (on the server).
 * Rejects prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
 * @template T
 * @param {T} [fallback]
 * @param {{ key?: string, consume?: boolean }} [options]
 * @returns {T}
 */
export function getSsrState(fallback, options) {
  const key = options && typeof options.key === 'string' ? options.key : null;
  if (key !== null && FORBIDDEN_PROP_KEYS.has(key)) {
    return /** @type {T} */ (fallback);
  }

  let rootState = undefined;
  let fromWindow = false;
  if (renderState.isSSR) {
    rootState = renderState.ssrState;
  } else if (typeof globalThis !== 'undefined') {
    const win = /** @type {any} */ (globalThis).window;
    if (win && Object.prototype.hasOwnProperty.call(win, SSR_STATE_KEY)) {
      rootState = win[SSR_STATE_KEY];
      fromWindow = true;
    }
  }

  if (rootState === undefined) {
    return /** @type {T} */ (fallback);
  }

  if (key !== null) {
    if (
      rootState &&
      typeof rootState === 'object' &&
      Object.prototype.hasOwnProperty.call(rootState, key) &&
      rootState[key] !== undefined
    ) {
      const value = rootState[key];
      if (fromWindow && options?.consume) {
        try {
          delete rootState[key];
        } catch {}
      }
      return value;
    }
    return /** @type {T} */ (fallback);
  }

  if (fromWindow && options?.consume) {
    try {
      delete (/** @type {any} */ (globalThis).window)[SSR_STATE_KEY];
    } catch {}
  }
  return rootState;
}

/**
 * Clone plain SSR state values so client mutations do not corrupt `window.__NULWELD_SSR_STATE__`
 * across remounts or sibling consumers.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function cloneSsrStateValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {}
  }
  if (Array.isArray(value)) {
    return /** @type {any} */ (value.map((item) => cloneSsrStateValue(item)));
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    /** @type {Record<string, any>} */
    const out = proto === null ? Object.create(null) : {};
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      out[keys[i]] = cloneSsrStateValue(/** @type {any} */ (value)[keys[i]]);
    }
    return /** @type {T} */ (out);
  }
  return value;
}

/**
 * Component hook creating a reactive signal automatically hydrated from
 * `window.__NULWELD_SSR_STATE__[key]` on the client or `renderToString(..., { ssrState })` on the server.
 * Falls back to `initial` when the SSR state key is absent.
 * @template T
 * @param {string} key
 * @param {T | (() => T)} initial
 * @returns {{ value: T, peek(): T, subscribe(fn: (value: T, prevValue: T) => void): () => void }}
 */
export function useSsrState(key, initial) {
  assertInComponent('useSsrState');
  const resolveInitial = () => {
    const hydrated = getSsrState(undefined, { key });
    if (hydrated !== undefined) return cloneSsrStateValue(hydrated);
    return typeof initial === 'function' ? /** @type {() => T} */ (initial)() : initial;
  };
  if (renderState.isSSR) {
    return signal(resolveInitial());
  }
  return useMemo(() => signal(resolveInitial()), []);
}

/**
 * Initialization lifecycle hook executed synchronously once on initial render
 * (including during SSR, outside reactive tracking).
 * If `fn()` returns a cleanup function, it is invoked automatically on unmount (client only).
 * @param {() => (void | (() => void))} fn
 */
export function onInit(fn) {
  assertInComponent('onInit');
  if (typeof fn !== 'function') {
    throw new TypeError('onInit() expects a function.');
  }
  if (renderState.isSSR) {
    untrack(fn);
    return;
  }
  const inst = renderState.currentComponent;
  const idx = inst.hookIndex++;
  if (idx >= inst.hooks.length) {
    const slot = {
      kind: 'init',
      cleanup: /** @type {(() => void) | null} */ (null),
    };
    inst.hooks.push(slot);
    const cleanup = untrack(fn);
    if (typeof cleanup === 'function') {
      if (inst.unmounted) {
        untrack(cleanup);
      } else {
        slot.cleanup = cleanup;
        inst.effectSlots.push(slot);
      }
    }
  }
}

/**
 * Input/prop change detection lifecycle hook (Angular-inspired `onChanges`).
 * Accepts either:
 * - `onChanges(fn)` — automatically tracks the current component's props
 * - `onChanges(inputsObj, fn)` — tracks an explicit inputs object
 * Fires synchronously (outside reactive tracking) on initial render with `firstChange: true`
 * and whenever any own property changes via `!Object.is`.
 * @param {((changes: Record<string, { previousValue: any, currentValue: any, firstChange: boolean }>, prevProps?: Record<string, any>) => void) | Record<string, any>} propsOrFn
 * @param {(changes: Record<string, { previousValue: any, currentValue: any, firstChange: boolean }>, prevProps?: Record<string, any>) => void} [maybeFn]
 */
export function onChanges(propsOrFn, maybeFn) {
  assertInComponent('onChanges');
  const hasExplicitProps = typeof propsOrFn !== 'function';
  const fn = hasExplicitProps ? maybeFn : propsOrFn;
  if (typeof fn !== 'function') {
    throw new TypeError('onChanges() expects a callback function.');
  }

  if (renderState.isSSR) {
    const currentProps = hasExplicitProps ? propsOrFn : (renderState.currentProps || {});
    const changes = computePropChanges(undefined, currentProps, true);
    if (changes) {
      untrack(() => fn(changes, undefined));
    }
    return;
  }

  const inst = renderState.currentComponent;
  const currentProps = hasExplicitProps ? propsOrFn : (inst.props || {});
  const idx = inst.hookIndex++;
  if (idx >= inst.hooks.length) {
    const snapshot = currentProps && typeof currentProps === 'object' ? { ...currentProps } : {};
    const slot = {
      kind: 'changes',
      prevProps: snapshot,
    };
    inst.hooks.push(slot);
    const changes = computePropChanges(undefined, snapshot, true);
    if (changes) {
      untrack(() => fn(changes, undefined));
    }
  } else {
    const slot = inst.hooks[idx];
    const nextSnapshot = currentProps && typeof currentProps === 'object' ? { ...currentProps } : {};
    const changes = computePropChanges(slot.prevProps, nextSnapshot, false);
    if (changes) {
      const prev = slot.prevProps;
      slot.prevProps = nextSnapshot;
      untrack(() => fn(changes, prev));
    }
  }
}

/**
 * Post-commit view-initialization lifecycle hook (Angular-inspired `afterViewInit`).
 * Executes once after the component's DOM tree has mounted or hydrated (refs are live).
 * Optionally returns a cleanup function invoked automatically on unmount. No-op during SSR.
 * @param {() => (void | (() => void))} fn
 */
export function afterViewInit(fn) {
  assertInComponent('afterViewInit');
  if (typeof fn !== 'function') {
    throw new TypeError('afterViewInit() expects a function.');
  }
  if (renderState.isSSR) return;
  useEffect(fn, []);
}

/**
 * Post-commit view-checked lifecycle hook executed after initial mount/hydration
 * and after every subsequent DOM update/re-render (outside reactive tracking).
 * No-op during SSR.
 * @param {() => void} fn
 */
export function afterViewChecked(fn) {
  assertInComponent('afterViewChecked');
  if (typeof fn !== 'function') {
    throw new TypeError('afterViewChecked() expects a function.');
  }
  if (renderState.isSSR) return;
  useEffect(() => {
    fn();
  });
}

/**
 * Post-commit mount lifecycle hook (equivalent to `afterViewInit(fn)` / `useEffect(fn, [])`).
 * Optionally returns a cleanup function invoked automatically on unmount. No-op during SSR.
 * @param {() => (void | (() => void))} fn
 */
export function onMount(fn) {
  assertInComponent('onMount');
  if (typeof fn !== 'function') {
    throw new TypeError('onMount() expects a function.');
  }
  if (renderState.isSSR) return;
  useEffect(fn, []);
}

/**
 * Register a destruction/unmount lifecycle callback inside a functional component
 * (equivalent to `onCleanup(fn)`). Always invokes the latest closure registered on
 * the most recent render; runs once on unmount. No-op during SSR.
 * @param {() => void} fn
 */
export function onDestroy(fn) {
  assertInComponent('onDestroy');
  if (typeof fn !== 'function') {
    throw new TypeError('onDestroy() expects a function.');
  }
  if (renderState.isSSR) return;
  onCleanup(fn);
}

/**
 * Register an unmount cleanup callback inside a functional component.
 * Always invokes the latest closure registered on the most recent render; runs once on unmount.
 * No-op during SSR.
 * @param {() => void} fn
 */
export function onCleanup(fn) {
  assertInComponent('onCleanup');
  if (typeof fn !== 'function') {
    throw new TypeError('onCleanup() expects a function.');
  }
  if (renderState.isSSR) return;
  const inst = renderState.currentComponent;
  const idx = inst.hookIndex++;
  if (idx >= inst.hooks.length) {
    const slot = {
      kind: 'cleanup',
      fn,
      cleanup: () => {
        slot.fn();
      },
    };
    inst.hooks.push(slot);
    inst.effectSlots.push(slot);
  } else {
    const slot = inst.hooks[idx];
    slot.fn = fn;
  }
}
