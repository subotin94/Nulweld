// @ts-check
/**
 * Virtual DOM Reconciler: mount, patch, unmount, keyed LIS child diffing,
 * reactive component re-rendering, Portal, and ErrorBoundary for `@nulweld/web`.
 * Zero external dependencies. Zero `node:*` imports.
 */

import {
  effect,
  untrack,
  createReactiveScope,
  scheduleTask,
  cancelTask,
  flushPending,
  beginCommitBatch,
  endCommitBatch,
} from './signals.js';
import {
  VDOM_INSTANCE_LINK,
  isClassComponent,
  updateInstanceProps,
  getComponentMeta,
  getEffectsMeta,
  hasCustomLifecycle,
} from './component.js';
import {
  Fragment,
  PORTAL_TYPE,
  ERROR_BOUNDARY_TYPE,
  applyRef,
  detachRef,
  removeAllEventListeners,
  patchProps,
  syncSelectValue,
  createDomElement,
  isSvgContainer,
  resolvePortalTarget,
  adoptStylesheet,
  releaseStylesheets,
} from './dom-utils.js';
import { h, isVNode, normalizeRenderResult } from './vnode.js';
import {
  renderState,
  depsChanged,
  pushCommitEffect,
  flushCommitEffects,
  queueComponentEffects,
  createClassComponentInstance,
  computePropChanges,
  runClassInitLifecycle,
  pushContextInjectionFrame,
  popInjectionFrame,
} from './hooks.js';

/** @type {WeakMap<any, { instance: any }>} Root container instance registry shared with `hydrate.js`. */
export const ROOTS = new WeakMap();

/** @type {Array<any[]>} Active creation-tracking stacks for ErrorBoundary partial rollback. */
const boundaryTrackStack = [];

/**
 * Record a newly created instance in the active ErrorBoundary tracker (if any).
 * @param {any} inst
 */
function trackCreated(inst) {
  if (boundaryTrackStack.length > 0) {
    boundaryTrackStack[boundaryTrackStack.length - 1].push(inst);
  }
}

/**
 * Unmount tracked instances in reverse order without letting a cleanup error
 * abort remaining rollback steps.
 * @param {any[]} created
 */
function rollbackCreated(created) {
  for (let i = created.length - 1; i >= 0; i--) {
    try {
      unmountInstance(created[i], true);
    } catch {}
  }
}

/**
 * Resolve the normalized child VNode for an `ERROR_BOUNDARY_TYPE` VNode inside a boundary's `try`.
 * @param {any} item
 * @returns {any}
 */
export function resolveBoundaryChildVNode(item) {
  const raw = item.children;
  if (!raw || raw.length === 0) return null;
  if (raw.length === 1) return normalizeRenderResult(raw[0]);
  return h(Fragment, null, ...raw);
}

/**
 * Resolve an `ErrorBoundary`'s `fallback` prop into a normalized VNode/text/null.
 * @param {any} fallback
 * @param {unknown} error
 * @param {() => void} reset
 * @returns {any}
 */
export function resolveBoundaryFallback(fallback, error, reset) {
  if (typeof fallback === 'function') {
    return normalizeRenderResult(fallback(error, reset));
  }
  return normalizeRenderResult(fallback);
}

// ---------------------------------------------------------------------------
// Instance Tree Navigation & LIS Helpers
// ---------------------------------------------------------------------------

/**
 * Get the first real DOM node rendered by an instance inside its lexical parent (or null if empty/portal).
 * @param {any} inst
 * @returns {any}
 */
export function getFirstDom(inst) {
  if (!inst || inst.kind === 'empty' || inst.kind === 'portal' || inst.unmounted) return null;
  if (inst.kind === 'text' || inst.kind === 'element') return inst.dom;
  if (inst.kind === 'component' || inst.kind === 'context' || inst.kind === 'error-boundary') {
    return getFirstDom(inst.child);
  }
  if (inst.kind === 'fragment') {
    for (let i = 0; i < inst.children.length; i++) {
      const dom = getFirstDom(inst.children[i]);
      if (dom) return dom;
    }
  }
  return null;
}

/**
 * Insert all top-level DOM nodes of `inst` into `parentDom` right before `anchor`,
 * skipping `insertBefore` when a node is already in the exact target position
 * (preserving browser focus on `<input>`/`<textarea>`/`<select>`!).
 * @param {any} inst
 * @param {any} parentDom
 * @param {any} anchor
 */
function insertInstanceBefore(inst, parentDom, anchor) {
  if (!inst || inst.kind === 'empty' || inst.kind === 'portal') return;
  if (inst.kind === 'text' || inst.kind === 'element') {
    const dom = inst.dom;
    if (dom.parentNode === parentDom && dom.nextSibling === anchor) {
      return;
    }
    parentDom.insertBefore(dom, anchor);
    return;
  }
  if (inst.kind === 'component' || inst.kind === 'context' || inst.kind === 'error-boundary') {
    insertInstanceBefore(inst.child, parentDom, anchor);
    return;
  }
  if (inst.kind === 'fragment') {
    for (let i = 0; i < inst.children.length; i++) {
      insertInstanceBefore(inst.children[i], parentDom, anchor);
    }
  }
}

/**
 * Find the next DOM sibling after `inst` inside its parent DOM element,
 * even when `inst` currently renders 0 DOM nodes (e.g. `null` or empty Fragment).
 * Stops at `element` and `portal` boundaries so nodes inside portals never cross DOM containers.
 * @param {any} inst
 * @returns {any}
 */
function findNextDomSibling(inst) {
  let curr = inst;
  while (curr && curr.parent) {
    const parent = curr.parent;
    if (parent.kind === 'component' || parent.kind === 'context' || parent.kind === 'error-boundary') {
      curr = parent;
      continue;
    }
    if (parent.kind === 'element' || parent.kind === 'fragment' || parent.kind === 'portal') {
      const siblings = parent.children;
      const idx = siblings.indexOf(curr);
      if (idx !== -1) {
        for (let i = idx + 1; i < siblings.length; i++) {
          const dom = getFirstDom(siblings[i]);
          if (dom) return dom;
        }
      }
      if (parent.kind === 'element' || parent.kind === 'portal') {
        return null;
      }
      curr = parent;
      continue;
    }
    break;
  }
  return null;
}

/**
 * Walk up `inst.parent` to find the nearest active, non-errored `ErrorBoundary` ancestor.
 * @param {any} inst
 * @returns {any | null}
 */
export function findNearestErrorBoundary(inst) {
  let curr = inst ? inst.parent : null;
  while (curr) {
    if (curr.kind === 'error-boundary' && !curr.unmounted && !curr.hasError) {
      return curr;
    }
    curr = curr.parent;
  }
  return null;
}

/**
 * Check whether an existing mounted instance can be reused for `nextItem`.
 * @param {any} inst
 * @param {any} nextItem
 * @returns {boolean}
 */
function canReuse(inst, nextItem) {
  if (!inst || inst.unmounted) return false;
  if (nextItem === null || nextItem === undefined || typeof nextItem === 'boolean') {
    return inst.kind === 'empty';
  }
  if (typeof nextItem === 'string' || typeof nextItem === 'number') {
    return inst.kind === 'text';
  }
  if (isVNode(nextItem)) {
    if ((inst.key ?? null) !== (nextItem.key ?? null)) {
      return false;
    }
    if (nextItem.type === Fragment) {
      return inst.kind === 'fragment';
    }
    if (nextItem.type === PORTAL_TYPE) {
      return inst.kind === 'portal';
    }
    if (nextItem.type === ERROR_BOUNDARY_TYPE) {
      return inst.kind === 'error-boundary';
    }
    if (typeof nextItem.type === 'function') {
      if (/** @type {any} */ (nextItem.type)._contextId) {
        return inst.kind === 'context' && inst.type === nextItem.type;
      }
      return inst.kind === 'component' && inst.type === nextItem.type;
    }
    if (typeof nextItem.type === 'string') {
      return inst.kind === 'element' && inst.type === nextItem.type;
    }
  }
  return false;
}

/**
 * Compute Longest Increasing Subsequence indices over non-negative entries of `seq`.
 * @param {number[]} seq
 * @returns {Set<number>}
 */
function computeLisPositions(seq) {
  const n = seq.length;
  /** @type {number[]} */
  const tails = [];
  /** @type {number[]} */
  const tailPos = [];
  /** @type {number[]} */
  const prev = new Array(n).fill(-1);

  for (let i = 0; i < n; i++) {
    const val = seq[i];
    if (val < 0) continue;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < val) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = val;
    tailPos[lo] = i;
    if (lo > 0) {
      prev[i] = tailPos[lo - 1];
    }
  }

  /** @type {Set<number>} */
  const result = new Set();
  if (tailPos.length === 0) return result;
  let k = tailPos[tailPos.length - 1];
  while (k !== -1) {
    result.add(k);
    k = prev[k];
  }
  return result;
}

// ---------------------------------------------------------------------------
// ErrorBoundary Lifecycle Helpers
// ---------------------------------------------------------------------------

/**
 * Mount a boundary's normal children with automatic rollback and fallback rendering on throw.
 * Tracks any direct signal/computed children on `inst.scope`.
 * @param {any} inst
 * @param {any} item
 * @param {any} parentDom
 * @param {any} anchor
 * @param {Map<symbol, any>} context
 * @param {boolean} isSvg
 * @param {number} depth
 * @param {boolean} insertDom
 * @param {Array<{ ref: any, value: any }> | null} deferredRefs
 * @param {'mount' | 'update'} phase
 */
function mountBoundaryChildren(inst, item, parentDom, anchor, context, isSvg, depth, insertDom, deferredRefs, phase) {
  const savedEffectsLen = renderState.commitEffects.length;
  const savedDeferredLen = deferredRefs ? deferredRefs.length : 0;
  /** @type {any[]} */
  const created = [];
  boundaryTrackStack.push(created);

  let caught = false;
  /** @type {unknown} */
  let caughtErr;
  try {
    const childVNode = inst.scope
      ? inst.scope.run(() => resolveBoundaryChildVNode(item))
      : resolveBoundaryChildVNode(item);
    inst.child = mountInstance(childVNode, parentDom, anchor, context, isSvg, depth, inst, insertDom, deferredRefs);
  } catch (err) {
    caught = true;
    caughtErr = err;
  } finally {
    boundaryTrackStack.pop();
  }

  if (caught) {
    if (inst.scope) {
      inst.scope.run(() => {});
    }
    renderState.commitEffects.length = savedEffectsLen;
    if (deferredRefs) {
      deferredRefs.length = savedDeferredLen;
    }
    rollbackCreated(created);
    inst.hasError = true;
    inst.error = caughtErr;
    if (typeof inst.onError === 'function') {
      untrack(() => inst.onError(caughtErr, { phase }));
    }
    const fbVNode = resolveBoundaryFallback(inst.fallback, caughtErr, inst.reset);
    inst.child = mountInstance(fbVNode, parentDom, anchor, context, isSvg, depth, inst, insertDom, deferredRefs);
  }
}

/**
 * Transition `startBoundary` into its error fallback state. If `onError` or rendering/mounting
 * the fallback itself throws, roll back partial fallback creations and escalate upward through
 * enclosing active `ErrorBoundary` ancestors until handled (or rethrow if none).
 * @param {any} startBoundary
 * @param {unknown} initialErr
 * @param {'mount' | 'update'} phase
 * @param {number} savedEffectsLen
 */
export function escalateBoundaryError(startBoundary, initialErr, phase, savedEffectsLen) {
  let currBoundary = startBoundary;
  let currErr = initialErr;

  while (currBoundary) {
    if (currBoundary.scope) {
      currBoundary.scope.run(() => {});
    }
    const anchor = findNextDomSibling(currBoundary);
    const oldChild = currBoundary.child;
    currBoundary.child = null;
    try {
      unmountInstance(oldChild, true);
    } catch {}

    currBoundary.hasError = true;
    currBoundary.error = currErr;

    const fallbackSavedEffectsLen = renderState.commitEffects.length;
    /** @type {any[]} */
    const fallbackCreated = [];
    boundaryTrackStack.push(fallbackCreated);

    let fallbackThrew = false;
    /** @type {unknown} */
    let fallbackErr = null;
    try {
      if (typeof currBoundary.onError === 'function') {
        untrack(() => currBoundary.onError(currErr, { phase }));
      }
      const fbVNode = resolveBoundaryFallback(currBoundary.fallback, currErr, currBoundary.reset);
      currBoundary.child = mountInstance(
        fbVNode,
        currBoundary.parentDom,
        anchor,
        currBoundary.context,
        currBoundary.isSvg,
        currBoundary.depth,
        currBoundary,
        true,
        null,
      );
    } catch (err) {
      fallbackThrew = true;
      fallbackErr = err;
    } finally {
      boundaryTrackStack.pop();
    }

    if (!fallbackThrew) {
      return;
    }

    renderState.commitEffects.length = fallbackSavedEffectsLen;
    rollbackCreated(fallbackCreated);

    const outerBoundary = findNearestErrorBoundary(currBoundary);
    if (!outerBoundary) {
      renderState.commitEffects.length = savedEffectsLen;
      throw fallbackErr;
    }
    currBoundary = outerBoundary;
    currErr = fallbackErr;
  }
}

/**
 * Re-sync an owning `<select>` element's `.value` / multi-select `.selected` state when a
 * nested component or boundary independently updates `<option>` children inside it.
 * @param {any} inst
 */
function syncEnclosingSelect(inst) {
  let curr = inst ? inst.parent : null;
  while (curr) {
    if (curr.unmounted || curr.kind === 'portal') return;
    if (curr.kind === 'element') {
      const tagLower = String(curr.type || '').toLowerCase();
      if (tagLower === 'select') {
        syncSelectValue(curr.dom, curr.props);
        return;
      }
      if (tagLower !== 'optgroup') {
        return;
      }
    }
    curr = curr.parent;
  }
}

// Register ErrorBoundary escalation for post-commit lifecycle hooks (`onMount`, `afterViewInit`, `onUpdate`, `@Effect`).
renderState.onCommitEffectError = (ownerInst, err, phase) => {
  const boundary = findNearestErrorBoundary(ownerInst);
  if (!boundary || boundary.unmounted) return false;
  const savedEffectsLen = renderState.commitEffects.length;
  renderState.commitDepth++;
  try {
    untrack(() => escalateBoundaryError(boundary, err, phase, savedEffectsLen));
  } finally {
    renderState.commitDepth--;
  }
  return true;
};

/**
 * Re-render an `ErrorBoundary`'s direct signal/computed children when its own reactive scope invalidates.
 * @param {any} inst
 */
export function rerenderBoundaryChildren(inst) {
  if (inst.unmounted || inst.hasError) return;
  const savedEffectsLen = renderState.commitEffects.length;
  let committed = false;
  renderState.commitDepth++;
  beginCommitBatch();
  try {
    const anchor = findNextDomSibling(inst);
    /** @type {any[]} */
    const created = [];
    boundaryTrackStack.push(created);

    let caught = false;
    /** @type {unknown} */
    let caughtErr;
    try {
      const childVNode = inst.scope.run(() => resolveBoundaryChildVNode(inst.lastItem));
      inst.child = patchInstance(
        inst.child,
        childVNode,
        inst.parentDom,
        anchor,
        inst.context,
        inst.isSvg,
        inst.depth,
        inst,
      );
      syncEnclosingSelect(inst);
    } catch (err) {
      caught = true;
      caughtErr = err;
    } finally {
      boundaryTrackStack.pop();
    }

    if (caught) {
      renderState.commitEffects.length = savedEffectsLen;
      rollbackCreated(created);
      escalateBoundaryError(inst, caughtErr, 'update', savedEffectsLen);
    }
    committed = true;
  } finally {
    renderState.commitDepth--;
    endCommitBatch();
    if (committed) {
      flushCommitEffects();
    } else {
      renderState.commitEffects.length = savedEffectsLen;
      try {
        flushPending();
      } catch {}
    }
  }
}

/**
 * Mount deferred portal children (used by `hydrate.js`) with enclosing `ErrorBoundary` protection.
 * @param {any} inst
 * @param {any[]} portalChildren
 * @param {Map<symbol, any>} context
 * @param {number} depth
 */
export function mountPortalChildrenSafe(inst, portalChildren, context, depth) {
  if (inst.unmounted || !inst.targetDom) return;
  const targetIsSvg = isSvgContainer(inst.targetDom);
  const boundary = findNearestErrorBoundary(inst);
  if (!boundary) {
    /** @type {any[]} */
    const created = [];
    boundaryTrackStack.push(created);
    let failed = false;
    try {
      for (let i = 0; i < portalChildren.length; i++) {
        inst.children.push(
          mountInstance(portalChildren[i], inst.targetDom, null, context, targetIsSvg, depth, inst, true),
        );
      }
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      boundaryTrackStack.pop();
      if (failed) {
        rollbackCreated(created);
        inst.children.length = 0;
      }
    }
    return;
  }

  const savedEffectsLen = renderState.commitEffects.length;
  /** @type {any[]} */
  const created = [];
  boundaryTrackStack.push(created);

  let caught = false;
  /** @type {unknown} */
  let caughtErr;
  try {
    for (let i = 0; i < portalChildren.length; i++) {
      inst.children.push(
        mountInstance(portalChildren[i], inst.targetDom, null, context, targetIsSvg, depth, inst, true),
      );
    }
  } catch (err) {
    caught = true;
    caughtErr = err;
  } finally {
    boundaryTrackStack.pop();
  }

  if (caught) {
    renderState.commitEffects.length = savedEffectsLen;
    rollbackCreated(created);
    inst.children.length = 0;
    escalateBoundaryError(boundary, caughtErr, 'mount', savedEffectsLen);
  }
}

/**
 * Create the `reset()` callback bound to an `error-boundary` instance.
 * Exported so `hydrate.js` can wire hydrated boundaries identically.
 * @param {any} inst
 * @returns {() => void}
 */
export function createErrorBoundaryReset(inst) {
  return function resetBoundary() {
    if (inst.unmounted || !inst.hasError) return;
    const savedEffectsLen = renderState.commitEffects.length;
    let committed = false;
    renderState.commitDepth++;
    beginCommitBatch();
    try {
      const anchor = findNextDomSibling(inst);
      const oldFallback = inst.child;
      inst.child = null;
      inst.hasError = false;
      inst.error = null;
      try {
        unmountInstance(oldFallback, true);
      } catch {}

      /** @type {any[]} */
      const created = [];
      boundaryTrackStack.push(created);
      let caught = false;
      /** @type {unknown} */
      let caughtErr;
      try {
        const childVNode = inst.scope
          ? inst.scope.run(() => resolveBoundaryChildVNode(inst.lastItem))
          : resolveBoundaryChildVNode(inst.lastItem);
        inst.child = mountInstance(childVNode, inst.parentDom, anchor, inst.context, inst.isSvg, inst.depth, inst, true, null);
      } catch (err) {
        caught = true;
        caughtErr = err;
      } finally {
        boundaryTrackStack.pop();
      }

      if (caught) {
        renderState.commitEffects.length = savedEffectsLen;
        rollbackCreated(created);
        escalateBoundaryError(inst, caughtErr, 'update', savedEffectsLen);
      }
      committed = true;
    } finally {
      renderState.commitDepth--;
      endCommitBatch();
      if (committed) {
        flushCommitEffects();
      } else {
        renderState.commitEffects.length = savedEffectsLen;
        try {
          flushPending();
        } catch {}
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Component Scheduling & Re-rendering
// ---------------------------------------------------------------------------

/**
 * Schedule an isolated re-render of a component instance (via `forceUpdate`).
 * Participates in `signals.js` batch/flush queue sorted by tree depth.
 * @param {any} inst
 */
export function scheduleComponentUpdate(inst) {
  if (inst.unmounted || (inst.pendingTask && !inst.pendingTask.done && !inst.pendingTask.cancelled)) return;
  /** @type {any} */
  let task = null;
  task = scheduleTask(() => {
    if (inst.pendingTask === task) {
      inst.pendingTask = null;
    }
    rerenderComponent(inst);
  }, 1 + inst.depth);
  if (!task.done && !task.cancelled && !inst.unmounted) {
    inst.pendingTask = task;
  }
}

/**
 * Re-render a single mounted component instance in place.
 * Catches throws and delegates to the nearest active `ErrorBoundary` ancestor when present.
 * @param {any} inst
 */
export function rerenderComponent(inst) {
  if (inst.unmounted) return;
  const savedEffectsLen = renderState.commitEffects.length;
  const boundary = findNearestErrorBoundary(inst);
  /** @type {any[]} */
  const created = [];
  boundaryTrackStack.push(created);

  let committed = false;
  renderState.commitDepth++;
  beginCommitBatch();
  try {
    const prevProps = inst.props;
    const prevComp = renderState.currentComponent;
    const prevCtx = renderState.currentContext;
    renderState.currentComponent = inst;
    renderState.currentContext = inst.context;
    pushContextInjectionFrame(inst.context);
    inst.hookIndex = 0;
    inst.pendingEffectSlots = [];

    let nextRendered;
    try {
      nextRendered = inst.isClass
        ? inst.scope.run(() => normalizeRenderResult(inst.classInstance.render()))
        : inst.scope.run(() => normalizeRenderResult(inst.type(inst.props)));
    } finally {
      popInjectionFrame();
      renderState.currentComponent = prevComp;
      renderState.currentContext = prevCtx;
    }

    const anchor = findNextDomSibling(inst);
    const nextChild = patchInstance(
      inst.child,
      nextRendered,
      inst.parentDom,
      anchor,
      inst.context,
      inst.isSvg,
      inst.depth + 1,
      inst,
    );
    inst.child = nextChild;
    syncEnclosingSelect(inst);
    if (inst.isClass) {
      inst.classInstance.el = getFirstDom(nextChild);
      const hasOnUpdate = hasCustomLifecycle(inst.classInstance, 'onUpdate');
      const hasAfterViewChecked = hasCustomLifecycle(inst.classInstance, 'afterViewChecked');
      if (hasOnUpdate || hasAfterViewChecked) {
        pushCommitEffect(() => {
          if (inst.unmounted) return;
          if (hasOnUpdate) {
            inst.classInstance.onUpdate(prevProps);
          }
          if (inst.unmounted) return;
          if (hasAfterViewChecked) {
            inst.classInstance.afterViewChecked();
          }
        }, inst, 'update');
      }
    }
    queueComponentEffects(inst, 'update');
    committed = true;
  } catch (err) {
    if (boundaryTrackStack[boundaryTrackStack.length - 1] === created) {
      boundaryTrackStack.pop();
    }
    rollbackCreated(created);
    if (boundary && !boundary.unmounted) {
      renderState.commitEffects.length = savedEffectsLen;
      escalateBoundaryError(boundary, err, 'update', savedEffectsLen);
      committed = true;
      return;
    }
    throw err;
  } finally {
    if (boundaryTrackStack[boundaryTrackStack.length - 1] === created) {
      boundaryTrackStack.pop();
    }
    renderState.commitDepth--;
    endCommitBatch();
    if (committed) {
      flushCommitEffects();
    } else {
      renderState.commitEffects.length = savedEffectsLen;
      try {
        flushPending();
      } catch {}
    }
  }
}

// ---------------------------------------------------------------------------
// Mount, Unmount & Keyed Reconciliation
// ---------------------------------------------------------------------------

/**
 * Apply a ref entry to `inst`, setting `inst.refApplied` cleanly while guarding against
 * already-unmounted instances, replaced refs, and throwing ref callbacks.
 * @param {{ ref: any, value: any, inst?: any }} entry
 */
function applyInstanceRef(entry) {
  const { inst, ref, value } = entry;
  if (inst && (inst.unmounted || inst.ref !== ref)) {
    return;
  }
  const cleanup = applyRef(ref, value);
  if (!inst) {
    return;
  }
  if (inst.unmounted || inst.ref !== ref) {
    detachRef(ref, cleanup);
    return;
  }
  inst.refApplied = true;
  inst.refCleanup = typeof cleanup === 'function' ? cleanup : null;
}

/**
 * Detach a previously applied ref on `inst` (running its per-instance cleanup function
 * when one was returned, otherwise passing `null`).
 * @param {any} inst
 */
function detachInstanceRef(inst) {
  if (!inst || !inst.refApplied) return;
  const ref = inst.ref;
  const cleanup = inst.refCleanup;
  inst.refApplied = false;
  inst.refCleanup = null;
  detachRef(ref, cleanup);
}

/**
 * Flush a list of deferred ref entries with per-ref error isolation, rethrowing the first error.
 * @param {Array<{ ref: any, value: any, inst?: any }>} list
 */
function flushDeferredRefs(list) {
  /** @type {unknown} */
  let firstError = undefined;
  let hasError = false;
  for (let i = 0; i < list.length; i++) {
    try {
      applyInstanceRef(list[i]);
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
 * Mount a normalized VNode/text/null into an Instance (optionally inserting into DOM).
 * @param {any} item
 * @param {any} parentDom
 * @param {any} anchor
 * @param {Map<symbol, any>} context
 * @param {boolean} isSvg
 * @param {number} depth
 * @param {any} parentInst
 * @param {boolean} [insertDom=true]
 * @param {Array<{ ref: any, value: any, inst?: any }> | null} [deferredRefs=null]
 * @returns {any}
 */
export function mountInstance(item, parentDom, anchor, context, isSvg, depth, parentInst, insertDom = true, deferredRefs = null) {
  const doc = parentDom.ownerDocument || (typeof document !== 'undefined' ? document : null);

  if (item === null || item === undefined || typeof item === 'boolean') {
    return { kind: 'empty', key: null, parent: parentInst };
  }

  if (typeof item === 'string' || typeof item === 'number') {
    const text = String(item);
    const dom = doc.createTextNode(text);
    const inst = { kind: 'text', key: null, text, dom, parent: parentInst, unmounted: false };
    if (insertDom) {
      parentDom.insertBefore(dom, anchor);
    }
    trackCreated(inst);
    return inst;
  }

  if (!isVNode(item)) {
    const text = String(item);
    const dom = doc.createTextNode(text);
    const inst = { kind: 'text', key: null, text, dom, parent: parentInst, unmounted: false };
    if (insertDom) {
      parentDom.insertBefore(dom, anchor);
    }
    trackCreated(inst);
    return inst;
  }

  // Fragment
  if (item.type === Fragment) {
    /** @type {any} */
    const inst = { kind: 'fragment', key: item.key, children: [], parent: parentInst, unmounted: false };
    for (let i = 0; i < item.children.length; i++) {
      const childInst = mountInstance(
        item.children[i],
        parentDom,
        anchor,
        context,
        isSvg,
        depth,
        inst,
        insertDom,
        deferredRefs,
      );
      inst.children.push(childInst);
    }
    return inst;
  }

  // Portal
  if (item.type === PORTAL_TYPE) {
    const targetDom = resolvePortalTarget(item.props.target, doc);
    /** @type {any} */
    const inst = {
      kind: 'portal',
      key: item.key,
      target: item.props.target,
      targetDom,
      children: [],
      parent: parentInst,
      unmounted: false,
    };
    trackCreated(inst);
    if (targetDom) {
      const targetIsSvg = isSvgContainer(targetDom);
      for (let i = 0; i < item.children.length; i++) {
        const childInst = mountInstance(
          item.children[i],
          targetDom,
          null,
          context,
          targetIsSvg,
          depth,
          inst,
          true,
          deferredRefs,
        );
        inst.children.push(childInst);
      }
    }
    return inst;
  }

  // ErrorBoundary
  if (item.type === ERROR_BOUNDARY_TYPE) {
    /** @type {any} */
    const inst = {
      kind: 'error-boundary',
      key: item.key,
      props: item.props,
      lastItem: item,
      fallback: item.props.fallback,
      onError: item.props.onError,
      resetKeys: item.props.resetKeys,
      hasError: false,
      error: null,
      parentDom,
      context,
      isSvg,
      depth,
      parent: parentInst,
      child: null,
      scope: null,
      unmounted: false,
      reset: null,
    };
    inst.scope = createReactiveScope(() => rerenderBoundaryChildren(inst), 1 + depth);
    inst.reset = createErrorBoundaryReset(inst);
    trackCreated(inst);
    mountBoundaryChildren(inst, item, parentDom, anchor, context, isSvg, depth, insertDom, deferredRefs, 'mount');
    return inst;
  }

  // Context Provider
  if (typeof item.type === 'function' && /** @type {any} */ (item.type)._contextId) {
    const ctxId = /** @type {any} */ (item.type)._contextId;
    const childContext = new Map(context);
    childContext.set(ctxId, item.props.value);
    const childVNode = item.children.length === 1
      ? item.children[0]
      : item.children.length > 1
        ? h(Fragment, null, ...item.children)
        : null;
    /** @type {any} */
    const inst = {
      kind: 'context',
      type: item.type,
      key: item.key,
      value: item.props.value,
      context: childContext,
      child: null,
      parent: parentInst,
      unmounted: false,
    };
    inst.child = mountInstance(childVNode, parentDom, anchor, childContext, isSvg, depth, inst, insertDom, deferredRefs);
    return inst;
  }

  // Functional or Class Component
  if (typeof item.type === 'function') {
    const isClass = isClassComponent(item.type);
    /** @type {any} */
    const inst = {
      kind: 'component',
      isClass,
      type: item.type,
      props: item.props,
      key: item.key,
      ref: item.ref,
      refApplied: false,
      refCleanup: null,
      classInstance: null,
      classEffectDisposers: [],
      initCleanup: null,
      mountCleanup: null,
      afterViewInitCleanup: null,
      adoptedStyles: new Set(),
      styleDoc: doc,
      hooks: [],
      hookIndex: 0,
      effectSlots: [],
      pendingEffectSlots: [],
      context,
      parentDom,
      isSvg,
      depth,
      parent: parentInst,
      child: null,
      scope: null,
      pendingTask: null,
      unmounted: false,
      _scheduleUpdate() {
        scheduleComponentUpdate(inst);
      },
    };
    inst.scope = createReactiveScope(() => rerenderComponent(inst), 1 + depth);
    trackCreated(inst);

    const prevComp = renderState.currentComponent;
    const prevCtx = renderState.currentContext;
    renderState.currentComponent = inst;
    renderState.currentContext = context;
    pushContextInjectionFrame(context);
    let rendered;
    try {
      if (isClass) {
        const classInstance = createClassComponentInstance(item.type, item.props, context);
        classInstance[VDOM_INSTANCE_LINK] = inst;
        inst.classInstance = classInstance;
        inst.initCleanup = runClassInitLifecycle(classInstance, item.props);
        if (inst.pendingTask) {
          cancelTask(inst.pendingTask);
          inst.pendingTask = null;
        }
        rendered = inst.scope.run(() => normalizeRenderResult(classInstance.render()));
      } else {
        rendered = inst.scope.run(() => normalizeRenderResult(item.type(item.props)));
      }
    } catch (err) {
      inst.unmounted = true;
      cancelTask(inst.pendingTask);
      inst.pendingTask = null;
      inst.scope.dispose();
      if (inst.initCleanup) {
        const fn = inst.initCleanup;
        inst.initCleanup = null;
        try {
          untrack(fn);
        } catch {}
      }
      for (let i = inst.effectSlots.length - 1; i >= 0; i--) {
        const slot = inst.effectSlots[i];
        if (slot.kind === 'init' && slot.cleanup) {
          const fn = slot.cleanup;
          slot.cleanup = null;
          try {
            untrack(fn);
          } catch {}
        }
      }
      if (inst.classInstance) {
        inst.classInstance[VDOM_INSTANCE_LINK] = null;
      }
      throw err;
    } finally {
      popInjectionFrame();
      renderState.currentComponent = prevComp;
      renderState.currentContext = prevCtx;
    }

    inst.child = mountInstance(rendered, parentDom, anchor, context, isSvg, depth + 1, inst, insertDom, deferredRefs);

    if (isClass) {
      const classInstance = inst.classInstance;
      classInstance.el = getFirstDom(inst.child);
      const compMeta = getComponentMeta(item.type);
      if (compMeta && compMeta.styles.length > 0 && doc) {
        for (let i = 0; i < compMeta.styles.length; i++) {
          adoptStylesheet(doc, compMeta.styles[i], item.type.name || 'Component', inst.adoptedStyles);
        }
      }
      if (item.ref) {
        if (deferredRefs) {
          deferredRefs.push({ ref: item.ref, value: classInstance, inst });
        } else {
          applyInstanceRef({ ref: item.ref, value: classInstance, inst });
        }
      }
      const effectKeys = getEffectsMeta(item.type);
      const hasOnMount = hasCustomLifecycle(classInstance, 'onMount');
      const hasAfterViewInit = hasCustomLifecycle(classInstance, 'afterViewInit');
      const hasAfterViewChecked = hasCustomLifecycle(classInstance, 'afterViewChecked');
      if (hasOnMount || hasAfterViewInit || hasAfterViewChecked || effectKeys.length > 0) {
        pushCommitEffect(() => {
          if (inst.unmounted) return;
          if (hasOnMount) {
            const cleanup = classInstance.onMount();
            if (typeof cleanup === 'function') {
              if (inst.unmounted) {
                cleanup();
                return;
              }
              inst.mountCleanup = cleanup;
            }
          }
          if (inst.unmounted) return;
          if (hasAfterViewInit) {
            const cleanup = classInstance.afterViewInit();
            if (typeof cleanup === 'function') {
              if (inst.unmounted) {
                cleanup();
                return;
              }
              inst.afterViewInitCleanup = cleanup;
            }
          }
          if (inst.unmounted) return;
          if (hasAfterViewChecked) {
            classInstance.afterViewChecked();
          }
          if (inst.unmounted) return;
          for (let i = 0; i < effectKeys.length; i++) {
            const methodKey = effectKeys[i];
            if (typeof classInstance[methodKey] === 'function') {
              let effectInitialized = false;
              const dispose = effect(() => {
                const phase = effectInitialized ? 'update' : 'mount';
                effectInitialized = true;
                try {
                  const cleanup = classInstance[methodKey]();
                  if (typeof cleanup === 'function') {
                    return () => {
                      try {
                        cleanup();
                      } catch (cleanupErr) {
                        if (
                          !inst.unmounted &&
                          typeof renderState.onCommitEffectError === 'function' &&
                          renderState.onCommitEffectError(inst, cleanupErr, 'update')
                        ) {
                          if (renderState.commitDepth === 0) {
                            flushCommitEffects();
                          }
                          return;
                        }
                        throw cleanupErr;
                      }
                    };
                  }
                  return cleanup;
                } catch (err) {
                  if (
                    typeof renderState.onCommitEffectError === 'function' &&
                    renderState.onCommitEffectError(inst, err, phase)
                  ) {
                    if (phase === 'update' && renderState.commitDepth === 0) {
                      flushCommitEffects();
                    }
                    return;
                  }
                  throw err;
                }
              });
              if (inst.unmounted) {
                dispose();
                return;
              }
              inst.classEffectDisposers.push(dispose);
            }
          }
        }, inst, 'mount');
      }
    }

    queueComponentEffects(inst, 'mount');
    return inst;
  }

  // Host DOM Element
  const tag = String(item.type);
  const tagLower = tag.toLowerCase();
  const elemIsSvg = tagLower === 'svg' ? true : isSvg;
  const childIsSvg = tagLower === 'foreignobject' ? false : elemIsSvg;
  const dom = createDomElement(doc, tag, elemIsSvg);

  patchProps(dom, tagLower, {}, item.props);

  /** @type {any} */
  const inst = {
    kind: 'element',
    type: tag,
    props: item.props,
    key: item.key,
    ref: item.ref,
    refApplied: false,
    refCleanup: null,
    dom,
    children: [],
    isSvg: elemIsSvg,
    parent: parentInst,
    unmounted: false,
  };
  trackCreated(inst);

  const ownDeferredRefs = deferredRefs || [];
  for (let i = 0; i < item.children.length; i++) {
    const childInst = mountInstance(
      item.children[i],
      dom,
      null,
      context,
      childIsSvg,
      depth,
      inst,
      true,
      ownDeferredRefs,
    );
    inst.children.push(childInst);
  }

  if (tagLower === 'select') {
    syncSelectValue(dom, item.props);
  }

  if (insertDom) {
    parentDom.insertBefore(dom, anchor);
  }

  if (item.ref) {
    ownDeferredRefs.push({ ref: item.ref, value: dom, inst });
  }

  if (!deferredRefs && insertDom) {
    for (let i = 0; i < ownDeferredRefs.length; i++) {
      applyInstanceRef(ownDeferredRefs[i]);
    }
  }

  return inst;
}

/**
 * Unmount an instance recursively (idempotent): dispose signal scopes, run effect cleanups,
 * clear refs, remove event listeners, and optionally detach DOM nodes.
 * @param {any} inst
 * @param {boolean} [removeDom=true]
 */
export function unmountInstance(inst, removeDom = true) {
  if (!inst || inst.kind === 'empty' || inst.unmounted) return;

  if (inst.kind === 'text') {
    inst.unmounted = true;
    if (removeDom && inst.dom && inst.dom.parentNode) {
      inst.dom.parentNode.removeChild(inst.dom);
    }
    return;
  }

  if (inst.kind === 'element') {
    inst.unmounted = true;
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
    if (inst.ref && inst.refApplied) {
      safeRun(() => detachInstanceRef(inst));
    }
    safeRun(() => removeAllEventListeners(inst.dom));
    for (let i = 0; i < inst.children.length; i++) {
      safeRun(() => unmountInstance(inst.children[i], false));
    }
    if (removeDom && inst.dom && inst.dom.parentNode) {
      safeRun(() => inst.dom.parentNode.removeChild(inst.dom));
    }
    if (hasError) {
      throw firstError;
    }
    return;
  }

  if (inst.kind === 'fragment') {
    inst.unmounted = true;
    /** @type {unknown} */
    let firstError = undefined;
    let hasError = false;
    for (let i = 0; i < inst.children.length; i++) {
      try {
        unmountInstance(inst.children[i], removeDom);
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
    return;
  }

  if (inst.kind === 'portal') {
    inst.unmounted = true;
    /** @type {unknown} */
    let firstError = undefined;
    let hasError = false;
    for (let i = 0; i < inst.children.length; i++) {
      try {
        unmountInstance(inst.children[i], true);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
      }
    }
    inst.children.length = 0;
    if (hasError) {
      throw firstError;
    }
    return;
  }

  if (inst.kind === 'error-boundary') {
    inst.unmounted = true;
    if (inst.scope) {
      inst.scope.dispose();
    }
    const child = inst.child;
    inst.child = null;
    unmountInstance(child, removeDom);
    return;
  }

  if (inst.kind === 'context') {
    inst.unmounted = true;
    unmountInstance(inst.child, removeDom);
    return;
  }

  if (inst.kind === 'component') {
    inst.unmounted = true;
    cancelTask(inst.pendingTask);
    inst.pendingTask = null;
    if (inst.scope) {
      inst.scope.dispose();
    }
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
    if (inst.isClass && inst.classInstance) {
      if (inst.ref && inst.refApplied) {
        safeRun(() => detachInstanceRef(inst));
      }
      for (let i = 0; i < inst.classEffectDisposers.length; i++) {
        safeRun(() => inst.classEffectDisposers[i]());
      }
      inst.classEffectDisposers.length = 0;
      if (inst.afterViewInitCleanup) {
        const cleanup = inst.afterViewInitCleanup;
        inst.afterViewInitCleanup = null;
        safeRun(() => untrack(cleanup));
      }
      if (inst.mountCleanup) {
        const cleanup = inst.mountCleanup;
        inst.mountCleanup = null;
        safeRun(() => untrack(cleanup));
      }
      if (inst.initCleanup) {
        const cleanup = inst.initCleanup;
        inst.initCleanup = null;
        safeRun(() => untrack(cleanup));
      }
      if (hasCustomLifecycle(inst.classInstance, 'onDestroy')) {
        safeRun(() => untrack(() => inst.classInstance.onDestroy()));
      }
      if (hasCustomLifecycle(inst.classInstance, 'onUnmount')) {
        safeRun(() => untrack(() => inst.classInstance.onUnmount()));
      }
      inst.classInstance[VDOM_INSTANCE_LINK] = null;
      inst.classInstance.el = null;
      if (inst.adoptedStyles && inst.adoptedStyles.size > 0 && inst.styleDoc) {
        safeRun(() => releaseStylesheets(inst.styleDoc, inst.adoptedStyles));
      }
    }
    for (let i = 0; i < inst.effectSlots.length; i++) {
      const slot = inst.effectSlots[i];
      if (slot.cleanup) {
        const cleanup = slot.cleanup;
        slot.cleanup = null;
        safeRun(() => untrack(cleanup));
      }
    }
    safeRun(() => unmountInstance(inst.child, removeDom));
    if (hasError) {
      throw firstError;
    }
  }
}

/**
 * Patch a list of child instances with keyed + LIS reconciliation.
 * Preserves DOM element identity and browser input focus across reorders/filters.
 * @param {any[]} oldChildren
 * @param {any[]} newVNodes
 * @param {any} parentDom
 * @param {any} afterAnchor
 * @param {Map<symbol, any>} context
 * @param {boolean} isSvg
 * @param {number} depth
 * @param {any} parentInst
 * @param {Array<{ ref: any, value: any, inst?: any }> | null} [deferredRefs=null]
 * @returns {any[]}
 */
function patchChildren(oldChildren, newVNodes, parentDom, afterAnchor, context, isSvg, depth, parentInst, deferredRefs = null) {
  const oldLen = oldChildren.length;
  const newLen = newVNodes.length;

  if (newLen === 0) {
    /** @type {unknown} */
    let firstError = undefined;
    let hasError = false;
    for (let i = 0; i < oldLen; i++) {
      try {
        unmountInstance(oldChildren[i], true);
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
    return [];
  }

  if (oldLen === 0) {
    const next = new Array(newLen);
    for (let i = 0; i < newLen; i++) {
      next[i] = mountInstance(newVNodes[i], parentDom, afterAnchor, context, isSvg, depth, parentInst, true, deferredRefs);
    }
    return next;
  }

  /** @type {Map<string | number, Array<{ inst: any, index: number }>>} */
  const keyedOld = new Map();
  /** @type {Array<{ inst: any, index: number, used: boolean }>} */
  const unkeyedOld = [];

  for (let i = 0; i < oldLen; i++) {
    const child = oldChildren[i];
    if (child.key !== null && child.key !== undefined) {
      let bucket = keyedOld.get(child.key);
      if (!bucket) {
        bucket = [];
        keyedOld.set(child.key, bucket);
      }
      bucket.push({ inst: child, index: i });
    } else {
      unkeyedOld.push({ inst: child, index: i, used: false });
    }
  }

  /** @type {any[]} */
  const nextInstances = new Array(newLen);
  /** @type {number[]} */
  const sourceIndices = new Array(newLen).fill(-1);
  /** @type {any[]} */
  const toUnmount = [];
  /** @type {Array<{ ref: any, value: any, inst?: any }>} */
  const ownDeferredRefs = deferredRefs || [];

  let unkeyedCursor = 0;

  for (let i = 0; i < newLen; i++) {
    const nextItem = newVNodes[i];
    const nextKey = isVNode(nextItem) ? nextItem.key : null;

    /** @type {any} */
    let matchedInst = null;
    let matchedIndex = -1;

    if (nextKey !== null && nextKey !== undefined) {
      const bucket = keyedOld.get(nextKey);
      if (bucket && bucket.length > 0) {
        const entry = bucket.shift();
        if (bucket.length === 0) {
          keyedOld.delete(nextKey);
        }
        if (entry && canReuse(entry.inst, nextItem)) {
          matchedInst = entry.inst;
          matchedIndex = entry.index;
        } else if (entry) {
          toUnmount.push(entry.inst);
        }
      }
    } else {
      while (unkeyedCursor < unkeyedOld.length && unkeyedOld[unkeyedCursor].used) {
        unkeyedCursor++;
      }
      if (unkeyedCursor < unkeyedOld.length) {
        const candidate = unkeyedOld[unkeyedCursor];
        if (canReuse(candidate.inst, nextItem)) {
          candidate.used = true;
          matchedInst = candidate.inst;
          matchedIndex = candidate.index;
          unkeyedCursor++;
        } else {
          candidate.used = true;
          toUnmount.push(candidate.inst);
          unkeyedCursor++;
        }
      }
    }

    if (matchedInst) {
      nextInstances[i] = patchMatchedInstance(
        matchedInst,
        nextItem,
        parentDom,
        context,
        isSvg,
        depth,
        parentInst,
        ownDeferredRefs,
      );
      sourceIndices[i] = matchedIndex;
    } else {
      nextInstances[i] = mountInstance(
        nextItem,
        parentDom,
        null,
        context,
        isSvg,
        depth,
        parentInst,
        false,
        ownDeferredRefs,
      );
      sourceIndices[i] = -1;
    }
  }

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

  for (const bucket of keyedOld.values()) {
    for (let i = 0; i < bucket.length; i++) {
      safeRun(() => unmountInstance(bucket[i].inst, true));
    }
  }
  for (let i = 0; i < unkeyedOld.length; i++) {
    if (!unkeyedOld[i].used) {
      safeRun(() => unmountInstance(unkeyedOld[i].inst, true));
    }
  }
  for (let i = 0; i < toUnmount.length; i++) {
    safeRun(() => unmountInstance(toUnmount[i], true));
  }

  const lisPositions = computeLisPositions(sourceIndices);
  let anchor = afterAnchor;
  for (let i = newLen - 1; i >= 0; i--) {
    const inst = nextInstances[i];
    if (sourceIndices[i] === -1 || !lisPositions.has(i)) {
      insertInstanceBefore(inst, parentDom, anchor);
    }
    const firstDom = getFirstDom(inst);
    if (firstDom) {
      anchor = firstDom;
    }
  }

  if (!deferredRefs) {
    for (let i = 0; i < ownDeferredRefs.length; i++) {
      safeRun(() => applyInstanceRef(ownDeferredRefs[i]));
    }
  }

  if (hasError) {
    throw firstError;
  }

  return nextInstances;
}

/**
 * Patch an instance that is guaranteed reusable (`canReuse(inst, nextItem) === true`).
 * @param {any} inst
 * @param {any} nextItem
 * @param {any} parentDom
 * @param {Map<symbol, any>} context
 * @param {boolean} isSvg
 * @param {number} depth
 * @param {any} parentInst
 * @param {Array<{ ref: any, value: any, inst?: any }> | null} [deferredRefs=null]
 * @returns {any}
 */
function patchMatchedInstance(inst, nextItem, parentDom, context, isSvg, depth, parentInst, deferredRefs = null) {
  inst.parent = parentInst;

  if (inst.kind === 'empty') {
    return inst;
  }

  if (inst.kind === 'text') {
    const nextText = String(nextItem);
    if (inst.text !== nextText) {
      inst.text = nextText;
      inst.dom.nodeValue = nextText;
    }
    return inst;
  }

  if (inst.kind === 'fragment') {
    inst.key = nextItem.key;
    const afterAnchor = findNextDomSibling(inst);
    inst.children = patchChildren(
      inst.children,
      nextItem.children,
      parentDom,
      afterAnchor,
      context,
      isSvg,
      depth,
      inst,
      deferredRefs,
    );
    return inst;
  }

  if (inst.kind === 'portal') {
    const doc = parentDom.ownerDocument || (typeof document !== 'undefined' ? document : null);
    inst.key = nextItem.key;
    inst.target = nextItem.props.target;
    const nextTargetDom = resolvePortalTarget(nextItem.props.target, doc);
    if (nextTargetDom !== inst.targetDom) {
      /** @type {unknown} */
      let firstError = undefined;
      let hasError = false;
      for (let i = 0; i < inst.children.length; i++) {
        try {
          unmountInstance(inst.children[i], true);
        } catch (err) {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
        }
      }
      inst.children = [];
      inst.targetDom = nextTargetDom;
      if (hasError) {
        throw firstError;
      }
      if (nextTargetDom) {
        const targetIsSvg = isSvgContainer(nextTargetDom);
        for (let i = 0; i < nextItem.children.length; i++) {
          inst.children.push(
            mountInstance(nextItem.children[i], nextTargetDom, null, context, targetIsSvg, depth, inst, true, deferredRefs),
          );
        }
      }
    } else if (inst.targetDom) {
      const targetIsSvg = isSvgContainer(inst.targetDom);
      inst.children = patchChildren(
        inst.children,
        nextItem.children,
        inst.targetDom,
        null,
        context,
        targetIsSvg,
        depth,
        inst,
        deferredRefs,
      );
    }
    return inst;
  }

  if (inst.kind === 'error-boundary') {
    const prevResetKeys = inst.resetKeys;
    const nextResetKeys = nextItem.props.resetKeys;
    inst.key = nextItem.key;
    inst.props = nextItem.props;
    inst.lastItem = nextItem;
    inst.fallback = nextItem.props.fallback;
    inst.onError = nextItem.props.onError;
    inst.resetKeys = nextResetKeys;
    inst.parentDom = parentDom;
    inst.context = context;
    inst.isSvg = isSvg;
    inst.depth = depth;
    if (inst.scope) {
      inst.scope.priority = 1 + depth;
    }

    const anchor = findNextDomSibling(inst);

    if (inst.hasError && nextResetKeys !== undefined && depsChanged(prevResetKeys, nextResetKeys)) {
      inst.hasError = false;
      inst.error = null;
      const oldFallback = inst.child;
      inst.child = null;
      try {
        unmountInstance(oldFallback, true);
      } catch {}
      mountBoundaryChildren(inst, nextItem, parentDom, anchor, context, isSvg, depth, true, deferredRefs, 'update');
      return inst;
    }

    if (inst.hasError) {
      const fbVNode = resolveBoundaryFallback(inst.fallback, inst.error, inst.reset);
      inst.child = patchInstance(inst.child, fbVNode, parentDom, anchor, context, isSvg, depth, inst, deferredRefs);
      return inst;
    }

    const savedEffectsLen = renderState.commitEffects.length;
    const savedDeferredLen = deferredRefs ? deferredRefs.length : 0;
    /** @type {any[]} */
    const created = [];
    boundaryTrackStack.push(created);

    let caught = false;
    /** @type {unknown} */
    let caughtErr;
    try {
      const childVNode = inst.scope
        ? inst.scope.run(() => resolveBoundaryChildVNode(nextItem))
        : resolveBoundaryChildVNode(nextItem);
      inst.child = patchInstance(inst.child, childVNode, parentDom, anchor, context, isSvg, depth, inst, deferredRefs);
    } catch (err) {
      caught = true;
      caughtErr = err;
    } finally {
      boundaryTrackStack.pop();
    }

    if (caught) {
      if (inst.scope) {
        inst.scope.run(() => {});
      }
      renderState.commitEffects.length = savedEffectsLen;
      if (deferredRefs) {
        deferredRefs.length = savedDeferredLen;
      }
      rollbackCreated(created);
      const oldChild = inst.child;
      inst.child = null;
      try {
        unmountInstance(oldChild, true);
      } catch {}

      inst.hasError = true;
      inst.error = caughtErr;
      if (typeof inst.onError === 'function') {
        untrack(() => inst.onError(caughtErr, { phase: 'update' }));
      }
      const fbVNode = resolveBoundaryFallback(inst.fallback, caughtErr, inst.reset);
      inst.child = mountInstance(fbVNode, parentDom, anchor, context, isSvg, depth, inst, true, deferredRefs);
    }

    return inst;
  }

  if (inst.kind === 'context') {
    inst.key = nextItem.key;
    inst.value = nextItem.props.value;
    const ctxId = /** @type {any} */ (nextItem.type)._contextId;
    const childContext = new Map(context);
    childContext.set(ctxId, nextItem.props.value);
    inst.context = childContext;
    const childVNode = nextItem.children.length === 1
      ? nextItem.children[0]
      : nextItem.children.length > 1
        ? h(Fragment, null, ...nextItem.children)
        : null;
    const anchor = findNextDomSibling(inst);
    inst.child = patchInstance(inst.child, childVNode, parentDom, anchor, childContext, isSvg, depth, inst, deferredRefs);
    return inst;
  }

  if (inst.kind === 'component') {
    const prevProps = inst.props;
    inst.props = nextItem.props;
    inst.key = nextItem.key;
    inst.context = context;
    inst.parentDom = parentDom;
    inst.isSvg = isSvg;
    inst.depth = depth;
    if (inst.scope) {
      inst.scope.priority = 1 + depth;
    }
    cancelTask(inst.pendingTask);
    inst.pendingTask = null;

    /** @type {Array<{ ref: any, value: any, inst?: any }>} */
    const ownDeferredRefs = deferredRefs || [];

    if (inst.isClass && inst.classInstance) {
      if (inst.ref !== nextItem.ref) {
        if (inst.ref && inst.refApplied) {
          detachInstanceRef(inst);
        }
        inst.ref = nextItem.ref;
        inst.refApplied = false;
        inst.refCleanup = null;
        if (inst.ref) {
          ownDeferredRefs.push({ ref: inst.ref, value: inst.classInstance, inst });
        }
      }
      updateInstanceProps(inst.classInstance, nextItem.props, inst.scope);
    }

    const prevComp = renderState.currentComponent;
    const prevCtx = renderState.currentContext;
    renderState.currentComponent = inst;
    renderState.currentContext = context;
    pushContextInjectionFrame(context);
    inst.hookIndex = 0;
    inst.pendingEffectSlots = [];

    let nextRendered;
    try {
      if (inst.isClass && inst.classInstance) {
        if (hasCustomLifecycle(inst.classInstance, 'onChanges')) {
          const changes = computePropChanges(prevProps, nextItem.props, false);
          if (changes) {
            untrack(() => inst.classInstance.onChanges(changes, prevProps));
          }
        }
        if (inst.pendingTask) {
          cancelTask(inst.pendingTask);
          inst.pendingTask = null;
        }
      }
      nextRendered = inst.isClass
        ? inst.scope.run(() => normalizeRenderResult(inst.classInstance.render()))
        : inst.scope.run(() => normalizeRenderResult(inst.type(inst.props)));
    } finally {
      popInjectionFrame();
      renderState.currentComponent = prevComp;
      renderState.currentContext = prevCtx;
    }

    const anchor = findNextDomSibling(inst);
    inst.child = patchInstance(inst.child, nextRendered, parentDom, anchor, context, isSvg, depth + 1, inst, ownDeferredRefs);
    if (inst.isClass && inst.classInstance) {
      inst.classInstance.el = getFirstDom(inst.child);
      const hasOnUpdate = hasCustomLifecycle(inst.classInstance, 'onUpdate');
      const hasAfterViewChecked = hasCustomLifecycle(inst.classInstance, 'afterViewChecked');
      if (hasOnUpdate || hasAfterViewChecked) {
        pushCommitEffect(() => {
          if (inst.unmounted) return;
          if (hasOnUpdate) {
            inst.classInstance.onUpdate(prevProps);
          }
          if (inst.unmounted) return;
          if (hasAfterViewChecked) {
            inst.classInstance.afterViewChecked();
          }
        }, inst, 'update');
      }
    }
    queueComponentEffects(inst, 'update');
    if (!deferredRefs && ownDeferredRefs.length > 0) {
      flushDeferredRefs(ownDeferredRefs);
    }
    return inst;
  }

  // Host DOM Element
  const tagLower = inst.type.toLowerCase();
  const elemIsSvg = tagLower === 'svg' ? true : isSvg;
  const childIsSvg = tagLower === 'foreignobject' ? false : elemIsSvg;
  inst.isSvg = elemIsSvg;
  inst.key = nextItem.key;

  /** @type {Array<{ ref: any, value: any, inst?: any }>} */
  const ownDeferredRefs = deferredRefs || [];

  if (inst.ref !== nextItem.ref) {
    if (inst.ref && inst.refApplied) {
      detachInstanceRef(inst);
    }
    inst.ref = nextItem.ref;
    inst.refApplied = false;
    inst.refCleanup = null;
    if (inst.ref) {
      ownDeferredRefs.push({ ref: inst.ref, value: inst.dom, inst });
    }
  }

  patchProps(inst.dom, tagLower, inst.props, nextItem.props);
  inst.props = nextItem.props;

  inst.children = patchChildren(
    inst.children,
    nextItem.children,
    inst.dom,
    null,
    context,
    childIsSvg,
    depth,
    inst,
    ownDeferredRefs,
  );

  if (tagLower === 'select') {
    syncSelectValue(inst.dom, nextItem.props);
  }

  if (!deferredRefs && ownDeferredRefs.length > 0) {
    flushDeferredRefs(ownDeferredRefs);
  }

  return inst;
}

/**
 * Patch an existing instance against `nextItem`, replacing it if incompatible.
 * @param {any} prevInst
 * @param {any} nextItem
 * @param {any} parentDom
 * @param {any} anchor
 * @param {Map<symbol, any>} context
 * @param {boolean} isSvg
 * @param {number} depth
 * @param {any} parentInst
 * @param {Array<{ ref: any, value: any, inst?: any }> | null} [deferredRefs=null]
 * @returns {any}
 */
function patchInstance(prevInst, nextItem, parentDom, anchor, context, isSvg, depth, parentInst, deferredRefs = null) {
  if (!prevInst) {
    return mountInstance(nextItem, parentDom, anchor, context, isSvg, depth, parentInst, true, deferredRefs);
  }
  if (canReuse(prevInst, nextItem)) {
    return patchMatchedInstance(prevInst, nextItem, parentDom, context, isSvg, depth, parentInst, deferredRefs);
  }
  const prevDom = getFirstDom(prevInst);
  const replaceAnchor =
    prevDom && prevDom.parentNode === parentDom
      ? prevDom
      : anchor && anchor.parentNode === parentDom
        ? anchor
        : null;
  /** @type {Array<{ ref: any, value: any, inst?: any }>} */
  const ownDeferredRefs = deferredRefs || [];
  const nextInst = mountInstance(nextItem, parentDom, replaceAnchor, context, isSvg, depth, parentInst, true, ownDeferredRefs);
  /** @type {unknown} */
  let firstError = undefined;
  let hasError = false;
  try {
    unmountInstance(prevInst, true);
  } catch (err) {
    hasError = true;
    firstError = err;
  }
  if (!deferredRefs) {
    for (let i = 0; i < ownDeferredRefs.length; i++) {
      try {
        applyInstanceRef(ownDeferredRefs[i]);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
      }
    }
  }
  if (hasError) {
    throw firstError;
  }
  return nextInst;
}

// ---------------------------------------------------------------------------
// Root Render & Unmount
// ---------------------------------------------------------------------------

/**
 * Mount, update, or unmount (`vnode === null`) a VNode tree inside a DOM container.
 * @param {any} vnode
 * @param {any} container
 */
export function render(vnode, container) {
  if (!container) {
    throw new TypeError('render() requires a valid DOM container element.');
  }

  const normalized = normalizeRenderResult(vnode);
  const existing = ROOTS.get(container);

  if (normalized === null) {
    /** @type {unknown} */
    let unmountError = undefined;
    let hasUnmountError = false;
    if (existing) {
      ROOTS.delete(container);
      try {
        unmountInstance(existing.instance, true);
      } catch (err) {
        hasUnmountError = true;
        unmountError = err;
      }
    }
    while (container.firstChild) {
      container.removeChild(container.firstChild);
    }
    if (hasUnmountError) {
      throw unmountError;
    }
    return;
  }

  const savedEffectsLen = renderState.commitEffects.length;
  let committed = false;
  renderState.commitDepth++;
  beginCommitBatch();
  try {
    const emptyCtx = new Map();
    const containerIsSvg = isSvgContainer(container);
    if (existing) {
      /** @type {any[]} */
      const created = [];
      boundaryTrackStack.push(created);
      let patchFailed = false;
      try {
        existing.instance = patchInstance(existing.instance, normalized, container, null, emptyCtx, containerIsSvg, 0, null);
      } catch (err) {
        patchFailed = true;
        throw err;
      } finally {
        boundaryTrackStack.pop();
        if (patchFailed) {
          rollbackCreated(created);
        }
      }
    } else {
      while (container.firstChild) {
        container.removeChild(container.firstChild);
      }
      /** @type {any[]} */
      const created = [];
      boundaryTrackStack.push(created);
      let mountFailed = false;
      try {
        const instance = mountInstance(normalized, container, null, emptyCtx, containerIsSvg, 0, null, true);
        ROOTS.set(container, { instance });
      } catch (err) {
        mountFailed = true;
        throw err;
      } finally {
        boundaryTrackStack.pop();
        if (mountFailed) {
          rollbackCreated(created);
          while (container.firstChild) {
            container.removeChild(container.firstChild);
          }
        }
      }
    }
    committed = true;
  } finally {
    renderState.commitDepth--;
    endCommitBatch();
    if (committed) {
      flushCommitEffects();
    } else {
      renderState.commitEffects.length = savedEffectsLen;
      try {
        flushPending();
      } catch {}
    }
  }
}
