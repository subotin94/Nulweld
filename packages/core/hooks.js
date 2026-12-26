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
} from './component.js';
import { AppContext } from './vnode.js';

/**
 * Shared mutable render/commit/SSR/hydration state accessed by `reconciler.js`,
 * `hydrate.js`, and `ssr.js`.
 */
export const renderState = {
  /** @type {any} Currently rendering component instance (null when outside render or during SSR). */
  currentComponent: null,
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
 * Post-commit mount lifecycle hook (equivalent to `useEffect(fn, [])`).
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
