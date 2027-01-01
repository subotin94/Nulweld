// @ts-check
/**
 * Fine-grained, glitch-free push-pull reactivity for Nulweld.
 * Zero external dependencies.
 */

export const SIGNAL_BRAND = Symbol.for('@nulweld/web.signal');
const CYCLE_ERROR = Symbol('nulweld.web.computedCycle');

const CLEAN = 0;
const CHECK = 1;
const DIRTY = 2;
const MAX_FLUSH_ITERATIONS = 1000;

/** @type {ComputedNode<any> | EffectNode | ReactiveScopeNode | null} */
let activeConsumer = null;

/** @type {number} */
let batchDepth = 0;

/** @type {boolean} */
let isFlushing = false;

/** @type {number} Monotonically increasing flush epoch so aborted flushes never strand DIRTY computed nodes */
let flushEpoch = 1;

/** @type {Set<EffectNode | ReactiveScopeNode | ScheduledTask>} */
const pendingQueue = new Set();

/**
 * @typedef {{ _isTask: true, priority: number, run: () => void, cancelled: boolean, done: boolean }} ScheduledTask
 */

/**
 * Check whether an arbitrary value is a Resolve signal or computed signal.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSignal(value) {
  return Boolean(value && typeof value === 'object' && /** @type {any} */ (value)[SIGNAL_BRAND] === true);
}

/**
 * Schedule an arbitrary prioritized task into the reactive batch/flush queue.
 * Used internally by component updates (`forceUpdate`) so updates coalesce with signal updates.
 * @param {() => void} fn
 * @param {number} [priority=1]
 * @returns {ScheduledTask}
 */
export function scheduleTask(fn, priority = 1) {
  /** @type {ScheduledTask} */
  const task = { _isTask: true, priority, run: fn, cancelled: false, done: false };
  pendingQueue.add(task);
  if (batchDepth === 0 && !isFlushing) {
    flush();
  }
  return task;
}

/**
 * Internal: defer reactive flushes during a VDOM commit pass without auto-flushing on exit
 * (the reconciler runs post-commit effects first and then calls `flushPending()`).
 */
export function beginCommitBatch() {
  batchDepth++;
}

/**
 * Internal: exit a VDOM commit batch without triggering an immediate flush.
 */
export function endCommitBatch() {
  if (batchDepth > 0) {
    batchDepth--;
  }
}

/**
 * Flush any pending effects/scopes/tasks that were queued silently (e.g. during VDOM commit).
 */
export function flushPending() {
  if (pendingQueue.size > 0 && batchDepth === 0 && !isFlushing) {
    flush();
  }
}

/**
 * Cancel a previously scheduled task.
 * @param {ScheduledTask | null | undefined} task
 */
export function cancelTask(task) {
  if (task) {
    task.cancelled = true;
    pendingQueue.delete(task);
  }
}

/**
 * Clear all queued items after an abnormal flush exit, marking tasks cancelled
 * so callers (such as `scheduleComponentUpdate`) never stay pinned to dead tasks.
 */
function clearPendingQueue() {
  for (const item of pendingQueue) {
    if ('_isTask' in item) {
      item.cancelled = true;
    }
  }
  pendingQueue.clear();
}

/**
 * Flush all queued effects, reactive scopes, and scheduled tasks in priority order.
 */
function flush() {
  if (isFlushing || batchDepth > 0) return;
  isFlushing = true;
  let iterations = 0;
  let hasError = false;
  /** @type {unknown} */
  let firstError;
  try {
    while (pendingQueue.size > 0) {
      if (++iterations > MAX_FLUSH_ITERATIONS) {
        clearPendingQueue();
        throw new Error('Maximum reactive update depth exceeded (possible infinite reactive loop)');
      }

      // Pick the highest-priority (lowest numeric priority) item in the queue.
      // Regular effects have priority 0; component scopes/updates have priority 1 + treeDepth,
      // ensuring parents always update before children (preventing zombie-child renders).
      /** @type {EffectNode | ReactiveScopeNode | ScheduledTask | null} */
      let next = null;
      for (const item of pendingQueue) {
        if (next === null || item.priority < next.priority) {
          next = item;
        }
      }
      if (!next) break;
      pendingQueue.delete(next);

      // One failing effect must not discard everyone else's pending updates: an unrelated
      // component queued in the same flush would otherwise keep showing stale state until its
      // own signals happen to change again. Keep draining, then rethrow the first error.
      try {
        if ('_isTask' in next) {
          if (!next.cancelled) {
            next.done = true;
            next.run();
          }
        } else {
          next._notify();
        }
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
      }
    }
  } catch (err) {
    clearPendingQueue();
    throw err;
  } finally {
    flushEpoch++;
    isFlushing = false;
  }  if (hasError) throw firstError;
}

/**
 * Propagate invalidation from a source to all active subscribers.
 * Direct subscribers are marked DIRTY (or CHECK for indirect downstream nodes).
 * @param {Set<ComputedNode<any> | EffectNode | ReactiveScopeNode>} subs
 * @param {number} state
 * @param {ComputedNode<any> | EffectNode | ReactiveScopeNode | null} [skipConsumer=null]
 */
function markSubscribers(subs, state, skipConsumer = null) {
  for (const sub of subs) {
    if (sub._disposed || sub === skipConsumer) continue;
    const prevState = sub._state;
    if (state > prevState) {
      sub._state = state;
    }
    if (sub._isComputed) {
      const comp = /** @type {ComputedNode<any>} */ (sub);
      if (prevState === CLEAN || comp._propagatedEpoch !== flushEpoch) {
        if (skipConsumer === null) {
          comp._propagatedEpoch = flushEpoch;
        }
        markSubscribers(comp._subs, CHECK, skipConsumer);
      }
    } else {
      pendingQueue.add(/** @type {EffectNode | ReactiveScopeNode} */ (sub));
    }
  }
}

/**
 * Record that `activeConsumer` read `source` at its current `_version`.
 * @param {SignalNode<any> | ComputedNode<any>} source
 */
function trackRead(source) {
  if (activeConsumer === null || activeConsumer === source) return;
  if (!activeConsumer._nextDeps.has(source)) {
    activeConsumer._nextDeps.set(source, source._version);
  }
}

/**
 * Reconcile a consumer's old and new dependency maps, keeping `_subs` subscriptions exact.
 * @param {ComputedNode<any> | EffectNode | ReactiveScopeNode} consumer
 * @param {Map<SignalNode<any> | ComputedNode<any>, number>} nextDeps
 */
function reconcileDeps(consumer, nextDeps) {
  const prevDeps = consumer._deps;
  if (consumer._active) {
    /** @type {Array<SignalNode<any> | ComputedNode<any>>} */
    const addedSources = [];
    try {
      for (const source of nextDeps.keys()) {
        if (!prevDeps.has(source)) {
          source._addSub(consumer);
          addedSources.push(source);
        }
      }
    } catch (err) {
      for (let i = addedSources.length - 1; i >= 0; i--) {
        addedSources[i]._removeSub(consumer);
      }
      throw err;
    }
    for (const source of prevDeps.keys()) {
      if (!nextDeps.has(source)) {
        source._removeSub(consumer);
      }
    }
  }
  consumer._deps = nextDeps;
}

/**
 * Verify whether any recorded dependency has changed version since the last computation.
 * Evaluates deps in recorded insertion order so short-circuit branches remain sound.
 * @param {Map<SignalNode<any> | ComputedNode<any>, number>} deps
 * @returns {boolean}
 */
function hasDepsChanged(deps) {
  for (const [source, recordedVersion] of deps) {
    if (source._isComputed) {
      /** @type {ComputedNode<any>} */ (source)._refresh();
    }
    if (source._version !== recordedVersion) {
      return true;
    }
  }
  return false;
}

/**
 * Writable reactive signal.
 * @template T
 */
class SignalNode {
  /**
   * @param {T} initialValue
   */
  constructor(initialValue) {
    /** @type {true} */
    this[SIGNAL_BRAND] = true;
    /** @type {false} */
    this._isComputed = false;
    /** @type {T} */
    this._value = initialValue;
    /** @type {number} */
    this._version = 0;
    /** @type {Set<ComputedNode<any> | EffectNode | ReactiveScopeNode>} */
    this._subs = new Set();
  }

  /** @returns {T} */
  get value() {
    trackRead(this);
    return this._value;
  }

  /** @param {T} next */
  set value(next) {
    if (Object.is(this._value, next)) return;
    this._value = next;
    this._version++;
    if (this._subs.size > 0) {
      markSubscribers(this._subs, DIRTY);
      if (batchDepth === 0 && !isFlushing) {
        flush();
      }
    }
  }

  /** @returns {T} */
  peek() {
    return this._value;
  }

  /**
   * Subscribe to value changes on this signal.
   * Callback receives `(nextValue, prevValue)` whenever the value changes.
   * @param {(value: T, prevValue: T) => void} fn
   * @returns {() => void} Unsubscribe function
   */
  subscribe(fn) {
    if (typeof fn !== 'function') {
      throw new TypeError('signal.subscribe expects a function');
    }
    return subscribeToReadable(this, fn);
  }

  /**
   * Internal: update value and mark downstream subscribers without immediately flushing
   * (optionally skipping a consumer that is already mid-render).
   * @param {T} next
   * @param {ComputedNode<any> | EffectNode | ReactiveScopeNode | null} [skipConsumer=null]
   */
  _setSilent(next, skipConsumer = null) {
    if (Object.is(this._value, next)) return;
    this._value = next;
    this._version++;
    if (this._subs.size > 0) {
      markSubscribers(this._subs, DIRTY, skipConsumer);
    }
  }

  /**
   * @param {ComputedNode<any> | EffectNode | ReactiveScopeNode} sub
   */
  _addSub(sub) {
    this._subs.add(sub);
  }

  /**
   * @param {ComputedNode<any> | EffectNode | ReactiveScopeNode} sub
   */
  _removeSub(sub) {
    this._subs.delete(sub);
  }
}

/**
 * Read-only lazy memoized computed signal.
 * @template T
 */
class ComputedNode {
  /**
   * @param {() => T} computeFn
   */
  constructor(computeFn) {
    if (typeof computeFn !== 'function') {
      throw new TypeError('computed() expects a function');
    }
    /** @type {true} */
    this[SIGNAL_BRAND] = true;
    /** @type {true} */
    this._isComputed = true;
    /** @type {() => T} */
    this._fn = computeFn;
    /** @type {T} */
    this._value = /** @type {any} */ (undefined);
    /** @type {boolean} */
    this._hasValue = false;
    /** @type {boolean} */
    this._hasError = false;
    /** @type {boolean} */
    this._hadCycleError = false;
    /** @type {unknown} */
    this._error = undefined;
    /** @type {number} */
    this._version = 0;
    /** @type {number} */
    this._state = DIRTY;
    /** @type {number} */
    this._propagatedEpoch = 0;
    /** @type {boolean} */
    this._active = false;
    /** @type {boolean} */
    this._computing = false;
    /** @type {boolean} */
    this._disposed = false;
    /** @type {Map<SignalNode<any> | ComputedNode<any>, number>} */
    this._deps = new Map();
    /** @type {Map<SignalNode<any> | ComputedNode<any>, number>} */
    this._nextDeps = new Map();
    /** @type {Set<ComputedNode<any> | EffectNode | ReactiveScopeNode>} */
    this._subs = new Set();
  }

  /** @returns {T} */
  get value() {
    try {
      this._refresh();
    } catch (err) {
      if (
        err &&
        typeof err === 'object' &&
        /** @type {any} */ (err)[CYCLE_ERROR] &&
        !this._computing &&
        activeConsumer &&
        (activeConsumer._deps.has(this) || (!activeConsumer._isComputed && this._deps.size > 0))
      ) {
        trackRead(this);
      }
      throw err;
    }
    trackRead(this);
    if (this._hasError) {
      throw this._error;
    }
    return this._value;
  }

  set value(_next) {
    throw new TypeError('Cannot assign to read-only computed signal');
  }

  /** @returns {T} */
  peek() {
    return untrack(() => {
      this._refresh();
      if (this._hasError) {
        throw this._error;
      }
      return this._value;
    });
  }

  /**
   * Subscribe to changes on this computed signal.
   * @param {(value: T, prevValue: T) => void} fn
   * @returns {() => void}
   */
  subscribe(fn) {
    if (typeof fn !== 'function') {
      throw new TypeError('computed.subscribe expects a function');
    }
    return subscribeToReadable(this, fn);
  }

  /**
   * Ensure this computed's cached value is up to date.
   */
  _refresh() {
    if (this._computing) {
      const err = new Error('Cycle detected in computed signal');
      /** @type {any} */ (err)[CYCLE_ERROR] = true;
      throw err;
    }
    if (this._active && this._state === CLEAN) {
      return;
    }

    // If inactive (unobserved) and previously computed, verify recorded dep versions
    // without keeping strong references in upstream _subs (prevents memory leaks).
    if (!this._active && (this._hasValue || this._hasError) && this._state !== DIRTY) {
      let changed = true;
      this._computing = true;
      try {
        changed = hasDepsChanged(this._deps);
      } catch {
        changed = true;
      } finally {
        this._computing = false;
      }
      if (!changed) {
        this._state = CLEAN;
        return;
      }
      this._state = DIRTY;
    } else if (this._state === CHECK) {
      let changed = true;
      this._computing = true;
      try {
        changed = hasDepsChanged(this._deps);
      } catch {
        changed = true;
      } finally {
        this._computing = false;
      }
      if (!changed) {
        this._state = CLEAN;
        return;
      }
      this._state = DIRTY;
    }

    // Recompute value
    const prevConsumer = activeConsumer;
    const nextDeps = new Map();
    this._nextDeps = nextDeps;
    this._computing = true;
    activeConsumer = this;

    let nextValue;
    let threw = false;
    let threwCycle = false;
    /** @type {unknown} */
    let thrownError = undefined;
    try {
      nextValue = this._fn();
    } catch (err) {
      if (err && typeof err === 'object' && /** @type {any} */ (err)[CYCLE_ERROR]) {
        threwCycle = true;
        this._hadCycleError = true;
        this._propagatedEpoch = 0;
        throw err;
      }
      threw = true;
      thrownError = err;
    } finally {
      this._computing = false;
      activeConsumer = prevConsumer;
      if (!threwCycle) {
        reconcileDeps(this, nextDeps);
      }
    }

    if (threw) {
      if (this._hadCycleError || !this._hasError || !Object.is(this._error, thrownError)) {
        this._version++;
      }
      this._hadCycleError = false;
      this._hasError = true;
      this._error = thrownError;
      this._state = CLEAN;
      return;
    }

    if (this._hadCycleError || this._hasError || !this._hasValue || !Object.is(this._value, nextValue)) {
      this._hadCycleError = false;
      this._hasError = false;
      this._error = undefined;
      this._value = nextValue;
      this._hasValue = true;
      this._version++;
    }
    this._state = CLEAN;
  }

  /**
   * Internal: mark this computed dirty (e.g. when a closure capturing non-signal props/state updates)
   * and notify downstream subscribers without immediately flushing.
   * @param {ComputedNode<any> | EffectNode | ReactiveScopeNode | null} [skipConsumer=null]
   */
  _invalidate(skipConsumer = null) {
    const prevState = this._state;
    this._state = DIRTY;
    if (this._active && this._subs.size > 0 && (prevState === CLEAN || this._propagatedEpoch !== flushEpoch)) {
      if (skipConsumer === null) {
        this._propagatedEpoch = flushEpoch;
      }
      markSubscribers(this._subs, CHECK, skipConsumer);
    }
  }

  /**
   * @param {ComputedNode<any> | EffectNode | ReactiveScopeNode} sub
   */
  _addSub(sub) {
    if (this._active) {
      this._subs.add(sub);
      return;
    }
    if ((this._hasValue || this._hasError) && this._state === CLEAN) {
      this._state = CHECK;
    }
    try {
      this._refresh();
    } catch (err) {
      if (!(err && typeof err === 'object' && /** @type {any} */ (err)[CYCLE_ERROR] && this._deps.size > 0)) {
        throw err;
      }
    }
    /** @type {Array<SignalNode<any> | ComputedNode<any>>} */
    const addedSources = [];
    try {
      for (const source of this._deps.keys()) {
        source._addSub(this);
        addedSources.push(source);
      }
    } catch (err) {
      for (let i = 0; i < addedSources.length; i++) {
        addedSources[i]._removeSub(this);
      }
      throw err;
    }
    this._active = true;
    this._subs.add(sub);
  }

  /**
   * @param {ComputedNode<any> | EffectNode | ReactiveScopeNode} sub
   */
  _removeSub(sub) {
    this._subs.delete(sub);
    if (this._subs.size === 0 && this._active) {
      this._active = false;
      for (const source of this._deps.keys()) {
        source._removeSub(this);
      }
      if (this._state === CLEAN) {
        this._state = CHECK;
      }
    }
  }
}

/**
 * Reactive effect node.
 */
class EffectNode {
  /**
   * @param {() => (void | (() => void))} fn
   * @param {number} [priority=0]
   */
  constructor(fn, priority = 0) {
    /** @type {false} */
    this._isComputed = false;
    /** @type {() => (void | (() => void))} */
    this._fn = fn;
    /** @type {number} */
    this.priority = priority;
    /** @type {number} */
    this._state = DIRTY;
    /** @type {boolean} */
    this._active = true;
    /** @type {boolean} */
    this._disposed = false;
    /** @type {(() => void) | null} */
    this._cleanup = null;
    /** @type {Map<SignalNode<any> | ComputedNode<any>, number>} */
    this._deps = new Map();
    /** @type {Map<SignalNode<any> | ComputedNode<any>, number>} */
    this._nextDeps = new Map();
  }

  _runCleanup() {
    const cleanup = this._cleanup;
    if (cleanup) {
      this._cleanup = null;
      untrack(cleanup);
    }
  }

  _execute() {
    if (this._disposed) return;
    this._runCleanup();
    if (this._disposed) return;

    pendingQueue.delete(this);
    const prevConsumer = activeConsumer;
    const nextDeps = new Map();
    this._nextDeps = nextDeps;
    activeConsumer = this;
    this._state = CLEAN;

    let result;
    let threw = false;
    let threwCycle = false;
    try {
      result = this._fn();
    } catch (err) {
      threw = true;
      if (err && typeof err === 'object' && /** @type {any} */ (err)[CYCLE_ERROR]) {
        threwCycle = true;
      }
      throw err;
    } finally {
      activeConsumer = prevConsumer;
      if (!this._disposed) {
        if (!threwCycle || this._deps.size === 0) {
          reconcileDeps(this, nextDeps);
        } else {
          this._state = DIRTY;
        }
        if (!threw) {
          let changed = false;
          try {
            changed = hasDepsChanged(this._deps);
          } catch {
            changed = this._state !== CLEAN;
          }
          if (changed) {
            this._state = DIRTY;
            pendingQueue.add(this);
          } else {
            this._state = CLEAN;
            pendingQueue.delete(this);
          }
        }
      }
    }

    if (typeof result === 'function') {
      if (this._disposed) {
        untrack(result);
      } else {
        this._cleanup = result;
      }
    }
  }

  _notify() {
    if (this._disposed || this._state === CLEAN) return;
    if (this._state === CHECK) {
      let changed = true;
      try {
        changed = hasDepsChanged(this._deps);
      } catch {
        // A computed dependency threw during refresh; let `_execute` re-run so
        // the effect's own error handling or branch guards can process it cleanly.
        changed = true;
      }
      if (!changed) {
        this._state = CLEAN;
        return;
      }
    }
    this._execute();
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._active = false;
    pendingQueue.delete(this);
    for (const source of this._deps.keys()) {
      source._removeSub(this);
    }
    this._deps.clear();
    this._runCleanup();
  }
}

/**
 * Reactive scope used by VDOM component instances to auto-track signals read during render.
 */
class ReactiveScopeNode {
  /**
   * @param {() => void} onInvalidate
   * @param {number} priority
   */
  constructor(onInvalidate, priority) {
    /** @type {false} */
    this._isComputed = false;
    /** @type {() => void} */
    this._onInvalidate = onInvalidate;
    /** @type {number} */
    this.priority = priority;
    /** @type {number} */
    this._state = CLEAN;
    /** @type {boolean} */
    this._active = true;
    /** @type {boolean} */
    this._disposed = false;
    /** @type {Map<SignalNode<any> | ComputedNode<any>, number>} */
    this._deps = new Map();
    /** @type {Map<SignalNode<any> | ComputedNode<any>, number>} */
    this._nextDeps = new Map();
  }

  /**
   * Execute `fn` while capturing all signal/computed reads as dependencies of this scope.
   * @template T
   * @param {() => T} fn
   * @returns {T}
   */
  run(fn) {
    if (this._disposed) {
      return untrack(fn);
    }
    pendingQueue.delete(this);
    const prevConsumer = activeConsumer;
    const nextDeps = new Map();
    this._nextDeps = nextDeps;
    activeConsumer = this;
    this._state = CLEAN;

    let threw = false;
    let threwCycle = false;
    try {
      return fn();
    } catch (err) {
      threw = true;
      if (err && typeof err === 'object' && /** @type {any} */ (err)[CYCLE_ERROR]) {
        threwCycle = true;
      }
      throw err;
    } finally {
      activeConsumer = prevConsumer;
      if (!this._disposed) {
        if (!threwCycle || this._deps.size === 0) {
          reconcileDeps(this, nextDeps);
        } else {
          this._state = DIRTY;
        }
        if (!threw) {
          let changed = false;
          try {
            changed = hasDepsChanged(this._deps);
          } catch {
            changed = this._state !== CLEAN;
          }
          if (changed) {
            this._state = DIRTY;
            pendingQueue.add(this);
          } else {
            this._state = CLEAN;
            pendingQueue.delete(this);
          }
        }
      }
    }
  }

  _notify() {
    if (this._disposed || this._state === CLEAN) return;
    if (this._state === CHECK) {
      let changed = true;
      try {
        changed = hasDepsChanged(this._deps);
      } catch {
        // A computed dependency threw during refresh; let `_onInvalidate` re-run
        // so any enclosing ErrorBoundary can catch and handle the error cleanly.
        changed = true;
      }
      if (!changed) {
        this._state = CLEAN;
        return;
      }
    }
    this._state = CLEAN;
    untrack(this._onInvalidate);
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._active = false;
    pendingQueue.delete(this);
    for (const source of this._deps.keys()) {
      source._removeSub(this);
    }
    this._deps.clear();
  }
}

/**
 * Internal helper powering `.subscribe(fn)` on both SignalNode and ComputedNode.
 * @template T
 * @param {SignalNode<T> | ComputedNode<T>} readable
 * @param {(value: T, prevValue: T) => void} fn
 * @returns {() => void}
 */
function subscribeToReadable(readable, fn) {
  let initialized = false;
  /** @type {T} */
  let prevValue = /** @type {any} */ (undefined);
  const node = new EffectNode(() => {
    const nextValue = readable.value;
    if (!initialized) {
      initialized = true;
      prevValue = nextValue;
      return;
    }
    if (!Object.is(prevValue, nextValue)) {
      const old = prevValue;
      prevValue = nextValue;
      untrack(() => fn(nextValue, old));
    }
  }, 0);
  try {
    node._execute();
  } catch (err) {
    node.dispose();
    throw err;
  }
  return () => node.dispose();
}

/**
 * Create a reactive signal holding an initial value.
 * @template T
 * @param {T} initialValue
 * @returns {{ value: T, peek(): T, subscribe(fn: (value: T, prevValue: T) => void): () => void }}
 */
export function signal(initialValue) {
  return new SignalNode(initialValue);
}

/**
 * Create a read-only lazily-memoized derived signal.
 * @template T
 * @param {() => T} fn
 * @returns {{ readonly value: T, peek(): T, subscribe(fn: (value: T, prevValue: T) => void): () => void }}
 */
export function computed(fn) {
  return new ComputedNode(fn);
}

/**
 * Run a reactive side effect immediately and re-run it whenever tracked signals change.
 * Returning a function from `fn` registers a cleanup called before the next run and on dispose.
 * @param {() => (void | (() => void))} fn
 * @returns {() => void} dispose function
 */
export function effect(fn) {
  if (typeof fn !== 'function') {
    throw new TypeError('effect() expects a function');
  }
  const node = new EffectNode(fn, 0);
  try {
    batch(() => {
      try {
        node._execute();
      } catch (err) {
        node.dispose();
        throw err;
      }
    });
  } catch (err) {
    node.dispose();
    throw err;
  }
  return () => node.dispose();
}

/**
 * Coalesce signal updates so subscribers and effects run once after the outermost batch completes.
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export function batch(fn) {
  if (typeof fn !== 'function') {
    throw new TypeError('batch() expects a function');
  }
  batchDepth++;
  try {
    return fn();
  } finally {
    batchDepth--;
    if (batchDepth === 0 && !isFlushing) {
      flush();
    }
  }
}

/**
 * Execute `fn` without subscribing the currently active computed/effect/component to signal reads.
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export function untrack(fn) {
  if (typeof fn !== 'function') {
    throw new TypeError('untrack() expects a function');
  }
  const prevConsumer = activeConsumer;
  activeConsumer = null;
  try {
    return fn();
  } finally {
    activeConsumer = prevConsumer;
  }
}

/**
 * Internal helper used by vdom.js to auto-track signals read during component render.
 * @param {() => void} onInvalidate
 * @param {number} priority
 * @returns {ReactiveScopeNode}
 */
export function createReactiveScope(onInvalidate, priority) {
  return new ReactiveScopeNode(onInvalidate, priority);
}
