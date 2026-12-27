// @ts-check
/**
 * Declarative Control-Flow, Portal, and ErrorBoundary primitives for `@nulweld/web`.
 * Zero external dependencies. Zero `node:*` imports.
 */

import { isSignal } from './signals.js';
import { Fragment, VNODE_BRAND, PORTAL_TYPE, ERROR_BOUNDARY_TYPE } from './dom-utils.js';
import { h, isVNode } from './vnode.js';

/**
 * Declarative conditional rendering component.
 * Supports Signal `when` conditions, optional `fallback`, and render-function children `(val) => VNodeChild`.
 * @template T
 * @param {{ when: T | { readonly value: T }, fallback?: any, children?: any }} props
 * @returns {any}
 */
export function Show(props) {
  if (!props) return null;
  const condition = isSignal(props.when) ? /** @type {any} */ (props.when).value : props.when;
  if (condition) {
    const children = props.children;
    if (typeof children === 'function') {
      return children(condition);
    }
    return children ?? null;
  }
  return props.fallback ?? null;
}

/**
 * Declarative keyed list rendering component.
 * Supports Signal `each` arrays, optional `keyFn` auto-keying, and `fallback` when empty.
 * @template T
 * @param {{ each: readonly T[] | Iterable<T> | null | undefined | { readonly value: readonly T[] | Iterable<T> | null | undefined }, keyFn?: (item: T, index: number) => string | number, fallback?: any, children: (item: T, index: number) => any }} props
 * @returns {any}
 */
export function For(props) {
  if (!props) return null;
  const rawList = isSignal(props.each) ? /** @type {any} */ (props.each).value : props.each;
  const list = Array.isArray(rawList)
    ? rawList
    : rawList && typeof rawList[Symbol.iterator] === 'function'
      ? Array.from(rawList)
      : null;

  if (!list || list.length === 0) {
    return props.fallback ?? null;
  }
  const renderItem = typeof props.children === 'function' ? props.children : null;
  if (!renderItem) {
    return null;
  }
  const keyFn = typeof props.keyFn === 'function' ? props.keyFn : null;
  const out = new Array(list.length);
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    let rendered = renderItem(item, i);
    if (keyFn) {
      const k = keyFn(item, i);
      if (k !== null && k !== undefined) {
        if (isVNode(rendered)) {
          if (rendered.key === null || rendered.key === undefined) {
            rendered = {
              [VNODE_BRAND]: true,
              type: rendered.type,
              props: { ...rendered.props, key: k },
              key: k,
              ref: rendered.ref,
              children: rendered.children,
            };
          }
        } else if (Array.isArray(rendered)) {
          rendered = h(Fragment, { key: k }, ...rendered);
        }
      }
    }
    out[i] = rendered;
  }
  return h(Fragment, null, ...out);
}

/**
 * Render children directly into a different DOM container (`target` element or CSS selector,
 * defaulting to `document.body`) while preserving reactive Context and Signal ownership.
 * Emits `''` during SSR and mounts into `target` cleanly after hydration.
 * @param {{ target?: any, children?: any }} [props]
 * @returns {any}
 */
export function Portal(props) {
  const target = props ? props.target : undefined;
  const children = props ? props.children : undefined;
  if (Array.isArray(children)) {
    return h(PORTAL_TYPE, { target }, ...children);
  }
  if (children !== undefined && children !== null) {
    return h(PORTAL_TYPE, { target }, children);
  }
  return h(PORTAL_TYPE, { target });
}

/**
 * Reconciler-integrated error boundary catching synchronous errors during child mount,
 * update, signal-triggered re-render, and SSR `renderToString`.
 * Cleans up partially mounted child DOM/scopes before rendering `fallback`, and
 * automatically resets when `resetKeys` change (`Object.is`).
 * @param {{ fallback: any, onError?: (error: unknown, info: { phase: 'mount' | 'update' | 'ssr' }) => void, resetKeys?: readonly unknown[], children?: any }} [props]
 * @returns {any}
 */
export function ErrorBoundary(props) {
  const safeProps = props || {};
  const boundaryProps = {
    fallback: safeProps.fallback,
    onError: safeProps.onError,
    resetKeys: safeProps.resetKeys,
  };
  const children = safeProps.children;
  if (Array.isArray(children)) {
    return h(ERROR_BOUNDARY_TYPE, boundaryProps, ...children);
  }
  if (children !== undefined && children !== null) {
    return h(ERROR_BOUNDARY_TYPE, boundaryProps, children);
  }
  return h(ERROR_BOUNDARY_TYPE, boundaryProps);
}
