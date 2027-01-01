// @ts-check
/**
 * Defensive SSR Hydration for `@nulweld/web` (with Portal, ErrorBoundary, and deterministic `createId()` support).
 * Zero external dependencies. Zero `node:*` imports.
 */

import {
  effect,
  untrack,
  createReactiveScope,
  cancelTask,
  flushPending,
  beginCommitBatch,
  endCommitBatch,
} from './signals.js';
import {
  VDOM_INSTANCE_LINK,
  isClassComponent,
  getComponentMeta,
  getEffectsMeta,
  hasCustomLifecycle,
} from './component.js';
import {
  Fragment,
  PORTAL_TYPE,
  ERROR_BOUNDARY_TYPE,
  isForbiddenProp,
  coerceAttrString,
  normalizeAttrName,
  isEventProp,
  isUrlAttr,
  isUnsafeUrlAttrValue,
  removeDomAttr,
  applyRef,
  detachRef,
  setEventProp,
  setSingleProp,
  prepareHydratedStyle,
  syncHydratedStyle,
  syncSelectValue,
  isSvgContainer,
  resolvePortalTarget,
  adoptStylesheet,
} from './dom-utils.js';
import { h, isVNode, normalizeRenderResult } from './vnode.js';
import { probeRenderError } from './ssr.js';
import {
  renderState,
  pushCommitEffect,
  runCommitEffectEntry,
  flushCommitEffects,
  queueComponentEffects,
  createClassComponentInstance,
  runClassInitLifecycle,
  pushContextInjectionFrame,
  popInjectionFrame,
} from './hooks.js';
import {
  ROOTS,
  getFirstDom,
  mountPortalChildrenSafe,
  unmountInstance,
  scheduleComponentUpdate,
  rerenderComponent,
  rerenderBoundaryChildren,
  render,
  resolveBoundaryChildVNode,
  resolveBoundaryFallback,
  createErrorBoundaryReset,
} from './reconciler.js';

export class HydrationMismatchError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'HydrationMismatchError';
  }
}

/**
 * Advance hydration cursor past comment nodes (nodeType === 8).
 * @param {{ node: any }} cursor
 */
function skipComments(cursor) {
  while (cursor.node && cursor.node.nodeType === 8) {
    cursor.node = cursor.node.nextSibling;
  }
}

/**
 * Dispose a list of partially created component instances (used on mismatch or boundary catch).
 * @param {any[]} components
 */
function disposeHydratedComponents(components) {
  for (let i = 0; i < components.length; i++) {
    const comp = components[i];
    comp.unmounted = true;
    cancelTask(comp.pendingTask);
    comp.pendingTask = null;
    if (comp.scope) comp.scope.dispose();
    if (comp.kind === 'error-boundary' && comp.hasError && comp.child && !comp._hydratedFallback) {
      const fallbackChild = comp.child;
      comp.child = null;
      try {
        unmountInstance(fallbackChild, true);
      } catch {}
    }
    if (comp.initCleanup) {
      const fn = comp.initCleanup;
      comp.initCleanup = null;
      try {
        untrack(fn);
      } catch {}
    }
    if (Array.isArray(comp.effectSlots)) {
      for (let j = comp.effectSlots.length - 1; j >= 0; j--) {
        const slot = comp.effectSlots[j];
        if (slot && slot.kind === 'init' && slot.cleanup) {
          const fn = slot.cleanup;
          slot.cleanup = null;
          try {
            untrack(fn);
          } catch {}
        }
      }
    }
    if (comp.isClass && comp.classInstance) {
      comp.classInstance[VDOM_INSTANCE_LINK] = null;
    }
  }
}

/**
 * Recursively hydrate a VNode against existing SSR DOM nodes.
 * Throws `HydrationMismatchError` on any structural mismatch so `hydrate()` falls back cleanly.
 * @param {any} item
 * @param {any} parentDom
 * @param {{ node: any }} cursor
 * @param {Map<symbol, any>} context
 * @param {boolean} isSvg
 * @param {number} depth
 * @param {any} parentInst
 * @param {any[]} createdComponents
 * @param {Array<{ ref: any, dom: any, inst?: any }>} hydratedRefs
 * @param {Array<{ inst: any, mount: () => void }>} hydratedPortals
 * @param {Array<{ dom: any, key: string, val: unknown, inst: any }>} [hydratedEvents]
 * @param {Array<{ dom: any, plan: any, inst: any }>} [hydratedStyles]
 * @returns {any}
 */
export function hydrateNode(
  item,
  parentDom,
  cursor,
  context,
  isSvg,
  depth,
  parentInst,
  createdComponents,
  hydratedRefs,
  hydratedPortals,
  hydratedEvents = [],
  hydratedStyles = [],
) {
  if (item === null || item === undefined || typeof item === 'boolean') {
    return { kind: 'empty', key: null, parent: parentInst };
  }

  if (typeof item === 'string' || typeof item === 'number') {
    const expected = String(item);
    skipComments(cursor);
    const node = cursor.node;
    if (!node || node.nodeType !== 3) {
      throw new HydrationMismatchError(`Expected text node "${expected}"`);
    }
    const actual = String(node.nodeValue ?? '');
    if (actual === expected) {
      cursor.node = node.nextSibling;
      return { kind: 'text', key: null, text: expected, dom: node, parent: parentInst, unmounted: false };
    }
    if (actual.startsWith(expected)) {
      if (typeof node.splitText === 'function') {
        cursor.node = node.splitText(expected.length);
      } else {
        const doc = parentDom.ownerDocument || (typeof document !== 'undefined' ? document : null);
        const remainder = doc.createTextNode(actual.slice(expected.length));
        node.nodeValue = expected;
        parentDom.insertBefore(remainder, node.nextSibling);
        cursor.node = remainder;
      }
      return { kind: 'text', key: null, text: expected, dom: node, parent: parentInst, unmounted: false };
    }
    throw new HydrationMismatchError(`Text mismatch: expected "${expected}", got "${actual}"`);
  }

  if (!isVNode(item)) {
    return hydrateNode(
      String(item),
      parentDom,
      cursor,
      context,
      isSvg,
      depth,
      parentInst,
      createdComponents,
      hydratedRefs,
      hydratedPortals,
      hydratedEvents,
      hydratedStyles,
    );
  }

  // Fragment
  if (item.type === Fragment) {
    /** @type {any} */
    const inst = { kind: 'fragment', key: item.key, children: [], parent: parentInst, unmounted: false };
    for (let i = 0; i < item.children.length; i++) {
      inst.children.push(
        hydrateNode(
          item.children[i],
          parentDom,
          cursor,
          context,
          isSvg,
          depth,
          inst,
          createdComponents,
          hydratedRefs,
          hydratedPortals,
          hydratedEvents,
          hydratedStyles,
        ),
      );
    }
    return inst;
  }

  // Portal: SSR emitted '' (0 nodes in parent cursor); defer mounting into `targetDom` until hydration succeeds
  if (item.type === PORTAL_TYPE) {
    const doc = parentDom.ownerDocument || (typeof document !== 'undefined' ? document : null);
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
    const portalChildren = item.children;
    hydratedPortals.push({
      inst,
      mount: () => {
        mountPortalChildrenSafe(inst, portalChildren, context, depth);
      },
    });
    return inst;
  }

  // ErrorBoundary: catches application throws (rethrows HydrationMismatchError) and hydrates fallback in place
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
      _hydratedFallback: false,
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
    createdComponents.push(inst);

    const savedCreatedLen = createdComponents.length;
    const savedRefsLen = hydratedRefs.length;
    const savedEffectsLen = renderState.commitEffects.length;
    const savedPortalsLen = hydratedPortals.length;
    const savedEventsLen = hydratedEvents.length;
    const savedStylesLen = hydratedStyles.length;
    const savedCursorNode = cursor.node;

    try {
      const childVNode = inst.scope.run(() => resolveBoundaryChildVNode(item));
      inst.child = hydrateNode(
        childVNode,
        parentDom,
        cursor,
        context,
        isSvg,
        depth,
        inst,
        createdComponents,
        hydratedRefs,
        hydratedPortals,
        hydratedEvents,
        hydratedStyles,
      );
      return inst;
    } catch (caught) {
      let err = caught;
      if (err instanceof HydrationMismatchError) {
        // The server rendered this boundary's fallback when a child threw. If an earlier sibling
        // of the throwing child is walked first, it mismatches against the fallback markup before
        // the throw is ever reached. Probe the children: when they do throw, hydrate the fallback
        // in place instead of discarding the server DOM.
        let probe = { threw: false, error: /** @type {unknown} */ (undefined) };
        try {
          probe = probeRenderError(resolveBoundaryChildVNode(item), context);
        } catch {
          // fall through to the original mismatch
        }
        if (!probe.threw || probe.error instanceof HydrationMismatchError) {
          throw err;
        }
        err = probe.error;
      }
      if (inst.scope) {
        inst.scope.run(() => {});
      }
      const leaked = createdComponents.splice(savedCreatedLen);
      disposeHydratedComponents(leaked);
      hydratedRefs.length = savedRefsLen;
      renderState.commitEffects.length = savedEffectsLen;
      hydratedPortals.length = savedPortalsLen;
      hydratedEvents.length = savedEventsLen;
      hydratedStyles.length = savedStylesLen;
      cursor.node = savedCursorNode;

      inst.hasError = true;
      inst.error = err;
      inst._hydratedFallback = true;
      if (typeof inst.onError === 'function') {
        pushCommitEffect(() => {
          if (!inst.unmounted) {
            inst.onError(err, { phase: 'mount' });
          }
        }, inst, 'mount');
      }
      const fbVNode = resolveBoundaryFallback(inst.fallback, err, inst.reset);
      inst.child = hydrateNode(
        fbVNode,
        parentDom,
        cursor,
        context,
        isSvg,
        depth,
        inst,
        createdComponents,
        hydratedRefs,
        hydratedPortals,
        hydratedEvents,
        hydratedStyles,
      );
      return inst;
    }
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
    inst.child = hydrateNode(
      childVNode,
      parentDom,
      cursor,
      childContext,
      isSvg,
      depth,
      inst,
      createdComponents,
      hydratedRefs,
      hydratedPortals,
      hydratedEvents,
      hydratedStyles,
    );
    return inst;
  }

  // Functional or Class Component
  if (typeof item.type === 'function') {
    const isClass = isClassComponent(item.type);
    const doc = parentDom.ownerDocument || (typeof document !== 'undefined' ? document : null);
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
    createdComponents.push(inst);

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
    } finally {
      popInjectionFrame();
      renderState.currentComponent = prevComp;
      renderState.currentContext = prevCtx;
    }

    inst.child = hydrateNode(
      rendered,
      parentDom,
      cursor,
      context,
      isSvg,
      depth + 1,
      inst,
      createdComponents,
      hydratedRefs,
      hydratedPortals,
      hydratedEvents,
      hydratedStyles,
    );
    if (isClass) {
      const classInstance = inst.classInstance;
      classInstance.el = getFirstDom(inst.child);
      if (item.ref) {
        hydratedRefs.push({ ref: item.ref, dom: classInstance, inst });
      }
      const compMeta = getComponentMeta(item.type);
      const effectKeys = getEffectsMeta(item.type);
      const hasStyles = Boolean(compMeta && compMeta.styles.length > 0 && doc);
      const hasOnMount = hasCustomLifecycle(classInstance, 'onMount');
      const hasAfterViewInit = hasCustomLifecycle(classInstance, 'afterViewInit');
      const hasAfterViewChecked = hasCustomLifecycle(classInstance, 'afterViewChecked');
      if (hasStyles || hasOnMount || hasAfterViewInit || hasAfterViewChecked || effectKeys.length > 0) {
        pushCommitEffect(() => {
          if (inst.unmounted) return;
          if (hasStyles) {
            for (let i = 0; i < compMeta.styles.length; i++) {
              adoptStylesheet(doc, compMeta.styles[i], item.type.name || 'Component', inst.adoptedStyles);
            }
          }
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
  skipComments(cursor);
  const dom = cursor.node;
  const tag = String(item.type);
  const tagLower = tag.toLowerCase();
  if (!dom || dom.nodeType !== 1 || String(dom.tagName).toLowerCase() !== tagLower) {
    throw new HydrationMismatchError(
      `Element mismatch: expected <${tagLower}>, got ${dom ? dom.tagName || `#node(${dom.nodeType})` : 'null'}`,
    );
  }
  cursor.node = dom.nextSibling;

  const elemIsSvg = tagLower === 'svg' ? true : isSvg;
  const childIsSvg = tagLower === 'foreignobject' ? false : elemIsSvg;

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

  let hasStyle = false;
  /** @type {unknown} */
  let styleVal = undefined;

  for (const key in item.props) {
    if (!Object.prototype.hasOwnProperty.call(item.props, key)) continue;
    if (isForbiddenProp(key)) {
      if (key.toLowerCase() === 'srcdoc') {
        dom.removeAttribute('srcdoc');
      }
      continue;
    }
    const val = item.props[key];
    if (isEventProp(key)) {
      hydratedEvents.push({ dom, key, val, inst });
    } else {
      const attrName = normalizeAttrName(key);
      const attrLower = attrName.toLowerCase();
      if (isUrlAttr(tagLower, attrLower)) {
        const strVal = val == null || val === false ? null : coerceAttrString(val);
        if (strVal === null || isUnsafeUrlAttrValue(tagLower, attrLower, strVal)) {
          removeDomAttr(dom, attrName);
        }
      } else if (attrLower === 'style') {
        hasStyle = true;
        styleVal = val;
      } else if (attrLower === 'value' || attrLower === 'checked' || attrLower === 'selected') {
        setSingleProp(dom, tagLower, key, val, undefined);
      }
    }
  }

  if (hasStyle) {
    const plan = prepareHydratedStyle(styleVal);
    hydratedStyles.push({ dom, plan, inst });
  }

  const isControlledTextarea =
    tagLower === 'textarea' &&
    'value' in item.props &&
    item.props.value !== undefined &&
    item.children.length === 0;

  if (isControlledTextarea) {
    const expectedText = item.props.value == null ? '' : String(item.props.value);
    const childCursor = { node: dom.firstChild };
    let actualText = '';
    while (childCursor.node) {
      if (childCursor.node.nodeType === 3) {
        actualText += String(childCursor.node.nodeValue ?? '');
        childCursor.node = childCursor.node.nextSibling;
      } else if (childCursor.node.nodeType === 8) {
        childCursor.node = childCursor.node.nextSibling;
      } else {
        throw new HydrationMismatchError('Unexpected child node inside <textarea>');
      }
    }
    if (actualText !== expectedText) {
      throw new HydrationMismatchError(`Textarea value mismatch: expected "${expectedText}", got "${actualText}"`);
    }
  } else {
    const childCursor = { node: dom.firstChild };
    for (let i = 0; i < item.children.length; i++) {
      inst.children.push(
        hydrateNode(
          item.children[i],
          dom,
          childCursor,
          context,
          childIsSvg,
          depth,
          inst,
          createdComponents,
          hydratedRefs,
          hydratedPortals,
          hydratedEvents,
          hydratedStyles,
        ),
      );
    }
    skipComments(childCursor);
    if (childCursor.node) {
      throw new HydrationMismatchError(`Unexpected trailing DOM node inside <${tagLower}>`);
    }
  }

  if (tagLower === 'select') {
    syncSelectValue(dom, item.props);
  }

  if (item.ref) {
    hydratedRefs.push({ ref: item.ref, dom, inst });
  }

  return inst;
}

/**
 * Hydrate server-rendered DOM inside `container`, attaching event listeners, refs,
 * hooks, and signal reactivity in place. Falls back cleanly to client `render()`
 * if the existing DOM does not match the VNode tree (unless `{ strict: true }`).
 * @param {any} vnode
 * @param {any} container
 * @param {{ strict?: boolean, onMismatch?: (err: HydrationMismatchError) => void }} [options]
 */
export function hydrate(vnode, container, options) {
  if (!container) {
    throw new TypeError('hydrate() requires a valid DOM container element.');
  }

  const normalized = normalizeRenderResult(vnode);
  if (normalized === null) {
    render(null, container);
    return;
  }

  const existing = ROOTS.get(container);
  if (existing) {
    render(vnode, container);
    return;
  }

  /** @type {any[]} */
  const createdComponents = [];
  /** @type {Array<{ ref: any, dom: any, inst?: any }>} */
  const hydratedRefs = [];
  /** @type {Array<{ inst: any, mount: () => void }>} */
  const hydratedPortals = [];
  /** @type {Array<{ dom: any, key: string, val: unknown, inst: any }>} */
  const hydratedEvents = [];
  /** @type {Array<{ dom: any, plan: any, inst: any }>} */
  const hydratedStyles = [];
  const savedCommitEffects = renderState.commitEffects;
  const prevDeterministic = renderState.inDeterministicIdPass;
  const prevHydrationIdCounter = renderState.hydrationIdCounter;

  renderState.commitEffects = [];
  renderState.inDeterministicIdPass = true;
  renderState.hydrationIdCounter = 0;
  renderState.commitDepth++;
  beginCommitBatch();

  let hydratedInstance = null;
  /** @type {HydrationMismatchError | null} */
  let mismatchErr = null;
  let failed = false;

  try {
    const cursor = { node: container.firstChild };
    const containerIsSvg = isSvgContainer(container);
    hydratedInstance = hydrateNode(
      normalized,
      container,
      cursor,
      new Map(),
      containerIsSvg,
      0,
      null,
      createdComponents,
      hydratedRefs,
      hydratedPortals,
      hydratedEvents,
      hydratedStyles,
    );
    skipComments(cursor);
    if (cursor.node) {
      throw new HydrationMismatchError('Unexpected trailing DOM nodes at root');
    }
  } catch (err) {
    failed = true;
    renderState.commitEffects = [];
    disposeHydratedComponents(createdComponents);
    if (err instanceof HydrationMismatchError) {
      if (options && options.strict) {
        throw err;
      }
      mismatchErr = err;
    } else {
      throw err;
    }
  } finally {
    if (!failed) {
      renderState.clientIdCounter = Math.max(renderState.clientIdCounter, renderState.hydrationIdCounter);
    }
    renderState.inDeterministicIdPass = prevDeterministic;
    renderState.hydrationIdCounter = prevHydrationIdCounter;
    renderState.commitDepth--;
    endCommitBatch();
    if (failed) {
      renderState.commitEffects = savedCommitEffects;
      try {
        flushPending();
      } catch {}
    }
  }

  if (mismatchErr) {
    if (options && typeof options.onMismatch === 'function') {
      options.onMismatch(mismatchErr);
    }
    while (container.firstChild) {
      container.removeChild(container.firstChild);
    }
    render(vnode, container);
    return;
  }

  /** @type {Array<() => void>} */
  let pending = [];
  let committedRoot = false;
  /** @type {any[]} */
  const mountedPortals = [];
  /** @type {unknown} */
  let firstError = undefined;
  let hasError = false;
  try {
    // Mount deferred portals BEFORE committing ROOTS so uncaught portal errors roll back cleanly
    if (hydratedPortals.length > 0) {
      renderState.commitDepth++;
      beginCommitBatch();
      try {
        for (let i = 0; i < hydratedPortals.length; i++) {
          const entry = hydratedPortals[i];
          mountedPortals.push(entry.inst);
          entry.mount();
        }
      } finally {
        renderState.commitDepth--;
        endCommitBatch();
      }
    }

    ROOTS.set(container, { instance: hydratedInstance });
    committedRoot = true;

    renderState.commitDepth++;
    beginCommitBatch();
    try {
      for (let i = 0; i < hydratedStyles.length; i++) {
        const entry = hydratedStyles[i];
        if (entry.inst && entry.inst.unmounted) continue;
        try {
          syncHydratedStyle(entry.dom, entry.plan);
        } catch (err) {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
        }
      }

      for (let i = 0; i < hydratedEvents.length; i++) {
        const entry = hydratedEvents[i];
        if (entry.inst && entry.inst.unmounted) continue;
        try {
          setEventProp(entry.dom, entry.key, entry.val);
        } catch (err) {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
        }
      }

      for (let i = 0; i < hydratedRefs.length; i++) {
        const entry = hydratedRefs[i];
        if (entry.inst && (entry.inst.unmounted || entry.inst.ref !== entry.ref)) continue;
        try {
          const cleanup = applyRef(entry.ref, entry.dom);
          if (entry.inst) {
            if (entry.inst.unmounted || entry.inst.ref !== entry.ref) {
              detachRef(entry.ref, cleanup);
            } else {
              entry.inst.refApplied = true;
              entry.inst.refCleanup = typeof cleanup === 'function' ? cleanup : null;
            }
          }
        } catch (err) {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
        }
      }
    } finally {
      renderState.commitDepth--;
      endCommitBatch();
    }
    pending = renderState.commitEffects;
  } catch (err) {
    if (!committedRoot) {
      for (let i = mountedPortals.length - 1; i >= 0; i--) {
        try {
          unmountInstance(mountedPortals[i], true);
        } catch {}
      }
      disposeHydratedComponents(createdComponents);
    }
    renderState.commitEffects = savedCommitEffects;
    try {
      flushPending();
    } catch {}
    throw err;
  } finally {
    renderState.commitEffects = savedCommitEffects;
  }

  beginCommitBatch();
  const savedLen = renderState.commitEffects.length;
  try {
    for (let i = 0; i < pending.length; i++) {
      try {
        runCommitEffectEntry(pending[i]);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
      }
    }
    while (renderState.commitEffects.length > savedLen) {
      const extra = renderState.commitEffects.splice(savedLen);
      for (let i = 0; i < extra.length; i++) {
        try {
          runCommitEffectEntry(extra[i]);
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
