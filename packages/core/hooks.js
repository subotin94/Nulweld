// @ts-check
/**
 * Shared render/commit/SSR state, Angular-style `inject()` / `runInInjectionContext()`,
 * Class Component DI construction, `getContext`, `createId`, `getSsrState`, `ssrSignal`,
 * and lifecycle primitives (`onInit`, `onChanges`, `afterViewInit`, `afterViewChecked`,
 * `onDestroy`, `onMount`, `onCleanup`) for `@nulweld/web`.
 * Zero external dependencies. Zero `node:*` imports.
 */

import { signal, untrack, flushPending, beginCommitBatch, endCommitBatch } from './signals.js';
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
  /** @type {Array<(() => void) | { fn: () => void, ownerInst?: any, phase?: 'mount' | 'update' }>} Post-commit effects queued during the current mount/patch pass. */
  commitEffects: /** @type {Array<(() => void) | { fn: () => void, ownerInst?: any, phase?: 'mount' | 'update' }>} */ ([]),
  /** @type {((ownerInst: any, err: unknown, phase: 'mount' | 'update') => boolean) | null} Optional ErrorBoundary escalation handler registered by `reconciler.js`. */
  onCommitEffectError: null,
  /** @type {number} Nesting depth of active DOM commit passes. */
  commitDepth: 0,
  /** @type {boolean} True during SSR or hydration deterministic `createId()` passes. */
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

const INJECTOR_STACK_KEY = Symbol.for('nulweld.di.injectorStack');

/**
 * Shared synchronous injection context stack powering `inject(Token, opts?)`
 * seamlessly across both `@nulweld/web` and `@nulweld/server`.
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
 * Format a DI token or class constructor for diagnostic error messages.
 * @param {any} token
 * @returns {string}
 */
function formatToken(token) {
  if (typeof token === 'function') return token.name || '[AnonymousClass]';
  if (typeof token === 'symbol') return token.description || token.toString();
  return String(token);
}

/**
 * Check whether a value is a `createContext(...)` object.
 * @param {any} value
 * @returns {boolean}
 */
function isContextObject(value) {
  return Boolean(value && typeof value === 'object' && typeof value._id === 'symbol');
}

/**
 * Push a synchronous VDOM context injection frame onto the shared injector stack.
 * Must always be paired with `popInjectionFrame()` inside a `try / finally`.
 * @param {Map<symbol, any>} context
 */
export function pushContextInjectionFrame(context) {
  const stack = getActiveInjectorStack();
  stack.push({ resolve: createContextResolver(context) });
}

/**
 * Pop the most recently pushed injection frame from the shared injector stack.
 */
export function popInjectionFrame() {
  const stack = getActiveInjectorStack();
  stack.pop();
}

/**
 * Execute `fn` synchronously with an active DI resolution frame for `inject()`.
 * Works identically across frontend (`@nulweld/web`) and backend (`@nulweld/server`).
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
 * Create a synchronous DI/Context resolver bound to a VDOM `context` map.
 * @param {Map<symbol, any>} context
 * @returns {(token: any, opts?: { optional?: boolean, defaultValue?: any }) => any}
 */
export function createContextResolver(context) {
  return (token, opts) => {
    if (isContextObject(token)) {
      if (context.has(token._id)) {
        return context.get(token._id);
      }
      return token.defaultValue;
    }
    const hasDefault = Boolean(
      opts && typeof opts === 'object' && Object.prototype.hasOwnProperty.call(opts, 'defaultValue'),
    );
    const isOptional = Boolean(opts?.optional || hasDefault);
    const fallback = hasDefault ? opts.defaultValue : undefined;
    const actualToken =
      token && typeof token === 'object' && typeof token.resolve === 'function'
        ? token.resolve()
        : token;
    const app = context.get(AppContext._id);
    if (!app) {
      if (isOptional) return fallback;
      throw new Error(`inject(${formatToken(actualToken)}) requires mounting inside createApp().`);
    }
    if (isOptional) {
      return app.inject(actualToken, fallback);
    }
    return app.inject(actualToken);
  };
}

/**
 * Angular-style `inject()` function working identically in frontend (`@nulweld/web`)
 * and backend (`@nulweld/server`).
 *
 * Resolves a DI token, `@Injectable()` service class, or `createContext()` object synchronously
 * inside:
 * - Class Component field initializers & constructors
 * - `@Injectable()` service field initializers & constructors
 * - Component `render()` / `onInit()` / pure functional components
 * - `runInInjectionContext(resolver, fn)`
 *
 * @template T
 * @param {any} token
 * @param {{ optional?: boolean, defaultValue?: T }} [options]
 * @returns {T}
 */
export function inject(token, options) {
  const hasDefault = Boolean(
    options && typeof options === 'object' && Object.prototype.hasOwnProperty.call(options, 'defaultValue'),
  );
  const isOptional = Boolean(options?.optional || hasDefault);
  const fallback = hasDefault ? options.defaultValue : undefined;

  const stack = getActiveInjectorStack();
  const frame = stack[stack.length - 1];
  if (frame) {
    const resolved = frame.resolve(token, isOptional ? { ...options, optional: true } : options);
    if (resolved === undefined && hasDefault) {
      return /** @type {T} */ (fallback);
    }
    return resolved;
  }

  if (renderState.currentComponent || renderState.isSSR) {
    const resolved = createContextResolver(renderState.currentContext)(
      token,
      isOptional ? { ...options, optional: true } : options,
    );
    if (resolved === undefined && hasDefault) {
      return /** @type {T} */ (fallback);
    }
    return resolved;
  }

  if (isOptional) {
    return /** @type {T} */ (fallback);
  }
  throw new Error(
    `inject(${formatToken(token)}) can only be called inside an injection context (Class Component/service construction, component render, or runInInjectionContext).`,
  );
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
 * enabling `inject()` inside field initializers & constructor,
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
  const resolver = createContextResolver(context);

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
    instance = runInInjectionContext(resolver, () => new CompClass(...ctorArgs));
  } else {
    instance = runInInjectionContext(resolver, () => new CompClass(props));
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
 * Queue a post-commit lifecycle effect, optionally associating it with its owning
 * component instance so throws can be caught by an enclosing `<ErrorBoundary>`.
 * @param {() => void} fn
 * @param {any} [ownerInst=null]
 * @param {'mount' | 'update'} [phase='mount']
 */
export function pushCommitEffect(fn, ownerInst = null, phase = 'mount') {
  if (ownerInst) {
    renderState.commitEffects.push({ fn, ownerInst, phase });
  } else {
    renderState.commitEffects.push(fn);
  }
}

/**
 * Execute a single queued commit effect entry outside reactive tracking, routing errors
 * to an enclosing `<ErrorBoundary>` when an owner instance is attached.
 * @param {(() => void) | { fn: () => void, ownerInst?: any, phase?: 'mount' | 'update' }} entry
 */
export function runCommitEffectEntry(entry) {
  if (typeof entry === 'function') {
    untrack(entry);
    return;
  }
  try {
    untrack(entry.fn);
  } catch (err) {
    if (
      entry.ownerInst &&
      typeof renderState.onCommitEffectError === 'function' &&
      renderState.onCommitEffectError(entry.ownerInst, err, entry.phase || 'mount')
    ) {
      return;
    }
    throw err;
  }
}

/**
 * Run pending post-commit lifecycle hooks safely outside reactive tracking.
 */
export function flushCommitEffects() {
  if (renderState.commitDepth > 0) return;
  /** @type {unknown} */
  let firstError = undefined;
  let hasError = false;
  beginCommitBatch();
  try {
    while (renderState.commitEffects.length > 0) {
      const queue = renderState.commitEffects;
      renderState.commitEffects = [];
      for (let i = 0; i < queue.length; i++) {
        try {
          runCommitEffectEntry(queue[i]);
        } catch (err) {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
        }
      }
    }
  } finally {
    endCommitBatch();
    try {
      flushPending();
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

/**
 * Queue a component's pending post-commit effect slots to run after DOM commit.
 * @param {any} inst
 * @param {'mount' | 'update'} [phase='mount']
 */
export function queueComponentEffects(inst, phase = 'mount') {
  if (inst.pendingEffectSlots.length === 0) return;
  const slots = inst.pendingEffectSlots;
  inst.pendingEffectSlots = [];
  pushCommitEffect(() => {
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
  }, inst, phase);
}

// ---------------------------------------------------------------------------
// Internal Post-Commit Effect Helper (powers afterViewInit / afterViewChecked / onMount)
// ---------------------------------------------------------------------------

/**
 * Internal helper scheduling a post-commit effect slot with optional dependency array.
 * @param {() => (void | (() => void))} fn
 * @param {readonly unknown[]} [deps]
 */
function registerPostCommitEffect(fn, deps) {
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

// ---------------------------------------------------------------------------
// Context, Deterministic IDs, SSR State & Lifecycle Primitives
// ---------------------------------------------------------------------------

/**
 * Read the nearest ancestor `<Ctx.Provider>` value, or `Ctx.defaultValue` if none exists.
 * Works inside Class Component field initializers/constructors/render and pure functional components.
 * @template T
 * @param {{ _id: symbol, defaultValue: T }} ctx
 * @returns {T}
 */
export function getContext(ctx) {
  if (!renderState.currentComponent && !renderState.isSSR) {
    throw new Error('getContext() must be called inside a component during construction or render.');
  }
  if (renderState.currentContext.has(ctx._id)) {
    return renderState.currentContext.get(ctx._id);
  }
  return ctx.defaultValue;
}

/**
 * Generate a stable, hydration-deterministic unique ID (`":r<n>:"`) safe for ARIA/label attributes.
 * Resets cleanly per `renderToString()` and `hydrate()` root pass, and uses a monotonic client
 * sequence for dynamically mounted post-hydration components so IDs never collide.
 * Call once in a Class Component field initializer (`id = createId()`), constructor, or `onInit()`.
 * @returns {string}
 */
export function createId() {
  if (renderState.isSSR || renderState.inDeterministicIdPass) {
    return `:r${renderState.hydrationIdCounter++}:`;
  }
  return `:r${renderState.clientIdCounter++}:`;
}

/**
 * Global window key populated by `@nulweld/server`'s `SsrModule` / `WebAppModule`
 * for safe server-to-client hydration state transfer.
 */
export const SSR_STATE_KEY = '__NULWELD_SSR_STATE__';
const SSR_STATE_SCRIPT_FALLBACK_ID = '__nulweld_ssr_state';

/** @type {WeakMap<object, { state: any, consumed: boolean }>} */
const parsedSsrScriptState = new WeakMap();

/**
 * Check whether a DOM node is a CSP-safe `<script type="application/json">` element.
 * @param {any} el
 * @returns {boolean}
 */
function isJsonScriptElement(el) {
  if (!el || typeof el !== 'object') return false;
  const tag = String(el.tagName || el.localName || '').toLowerCase();
  if (tag !== 'script') return false;
  const typeAttr = typeof el.getAttribute === 'function' ? el.getAttribute('type') : el.type;
  return typeof typeAttr === 'string' && typeAttr.trim().toLowerCase() === 'application/json';
}

/**
 * Locate and parse/cache CSP-safe `<script id="__NULWELD_SSR_STATE__" type="application/json">`
 * (or fallback id `__nulweld_ssr_state`) on the client when `window.__NULWELD_SSR_STATE__` is absent.
 * @returns {{ state: any, consumed: boolean } | null}
 */
function readSsrStateFromScript() {
  const doc = /** @type {any} */ (globalThis).document;
  if (!doc || typeof doc.getElementById !== 'function') return null;
  let el = doc.getElementById(SSR_STATE_KEY);
  if (!isJsonScriptElement(el)) {
    el = doc.getElementById(SSR_STATE_SCRIPT_FALLBACK_ID);
    if (!isJsonScriptElement(el)) return null;
  }
  const cached = parsedSsrScriptState.get(el);
  if (cached) return cached;
  const raw = typeof el.textContent === 'string' ? el.textContent.trim() : '';
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const sanitized = cloneSsrStateValue(parsed);
    const entry = { state: sanitized, consumed: false };
    parsedSsrScriptState.set(el, entry);
    return entry;
  } catch {
    return null;
  }
}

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
 * Read initial SSR state serialized into `window.__NULWELD_SSR_STATE__` (or a CSP-safe
 * `<script id="__NULWELD_SSR_STATE__" type="application/json">` / `#__nulweld_ssr_state` element
 * on the client) or passed via `renderToString(vnode, { ssrState })` (on the server).
 * Rejects prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
 * @template T
 * @param {T} [fallback]
 * @param {{ key?: string, consume?: boolean, clone?: boolean }} [options]
 * @returns {T}
 */
export function getSsrState(fallback, options) {
  const key = options && typeof options.key === 'string' ? options.key : null;
  if (key !== null && FORBIDDEN_PROP_KEYS.has(key)) {
    return /** @type {T} */ (fallback);
  }

  let rootState = undefined;
  let fromWindow = false;
  /** @type {{ state: any, consumed: boolean } | null} */
  let scriptEntry = null;
  if (renderState.isSSR) {
    rootState = renderState.ssrState;
  } else if (typeof globalThis !== 'undefined') {
    const win = /** @type {any} */ (globalThis).window;
    if (win && Object.prototype.hasOwnProperty.call(win, SSR_STATE_KEY) && win[SSR_STATE_KEY] !== undefined) {
      rootState = win[SSR_STATE_KEY];
      fromWindow = true;
    } else {
      scriptEntry = readSsrStateFromScript();
      if (scriptEntry && !scriptEntry.consumed) {
        rootState = scriptEntry.state;
      }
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
      if ((fromWindow || scriptEntry) && options?.consume) {
        try {
          delete rootState[key];
        } catch {}
      }
      return options?.clone ? cloneSsrStateValue(value) : value;
    }
    return /** @type {T} */ (fallback);
  }

  if (options?.consume) {
    if (fromWindow) {
      try {
        delete (/** @type {any} */ (globalThis).window)[SSR_STATE_KEY];
      } catch {}
    } else if (scriptEntry) {
      scriptEntry.consumed = true;
      scriptEntry.state = undefined;
    }
  }
  return options?.clone ? cloneSsrStateValue(rootState) : rootState;
}

/**
 * Clone plain SSR state values safely (always stripping `__proto__`, `constructor`, and `prototype`
 * on plain objects, preserving cyclic graphs, and cloning non-plain built-ins via `structuredClone`).
 * @template T
 * @param {T} value
 * @param {WeakMap<object, any>} [seen]
 * @returns {T}
 */
function cloneSsrStateValue(value, seen) {
  if (value === null || typeof value !== 'object') return value;
  const visited = seen || new WeakMap();
  if (visited.has(value)) {
    return visited.get(value);
  }
  if (Array.isArray(value)) {
    /** @type {any[]} */
    const out = new Array(value.length);
    visited.set(value, out);
    for (let i = 0; i < value.length; i++) {
      out[i] = cloneSsrStateValue(value[i], visited);
    }
    return /** @type {any} */ (out);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    /** @type {Record<string, any>} */
    const out = proto === null ? Object.create(null) : {};
    visited.set(value, out);
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (FORBIDDEN_PROP_KEYS.has(k)) continue;
      out[k] = cloneSsrStateValue(/** @type {any} */ (value)[k], visited);
    }
    return /** @type {T} */ (out);
  }
  if (typeof structuredClone === 'function') {
    try {
      const cloned = structuredClone(value);
      visited.set(value, cloned);
      return cloned;
    } catch {}
  }
  return value;
}

/**
 * Create a reactive `signal()` automatically hydrated (with safe cloning) from
 * `window.__NULWELD_SSR_STATE__[key]` on the client or `renderToString(..., { ssrState })` on the server.
 * Falls back to `initial` when the SSR state key is absent.
 * Ideal for Class Component field initializers (`tasks = ssrSignal('tasks', [])`) or stores.
 * @template T
 * @param {string} key
 * @param {T | (() => T)} initial
 * @returns {{ value: T, peek(): T, subscribe(fn: (value: T, prevValue: T) => void): () => void }}
 */
export function ssrSignal(key, initial) {
  const hydrated = getSsrState(undefined, { key });
  const initialVal =
    hydrated !== undefined
      ? cloneSsrStateValue(hydrated)
      : typeof initial === 'function'
        ? /** @type {() => T} */ (initial)()
        : initial;
  return signal(initialVal);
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
  registerPostCommitEffect(fn, []);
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
  registerPostCommitEffect(() => {
    fn();
  });
}

/**
 * Post-commit mount lifecycle hook (equivalent to `afterViewInit(fn)`).
 * Optionally returns a cleanup function invoked automatically on unmount. No-op during SSR.
 * @param {() => (void | (() => void))} fn
 */
export function onMount(fn) {
  assertInComponent('onMount');
  if (typeof fn !== 'function') {
    throw new TypeError('onMount() expects a function.');
  }
  if (renderState.isSSR) return;
  registerPostCommitEffect(fn, []);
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
