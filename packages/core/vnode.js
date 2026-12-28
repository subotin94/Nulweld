// @ts-check
/**
 * Virtual DOM Node (`VNode`) factory, children normalization, and Context creation for `@nulweld/web`.
 * Zero external dependencies. Zero `node:*` imports.
 */

import { isSignal } from './signals.js';
import { Fragment, VNODE_BRAND, ERROR_BOUNDARY_TYPE } from './dom-utils.js';

/**
 * @typedef {{
 *   [VNODE_BRAND]: true,
 *   type: string | symbol | Function,
 *   props: Record<string, any>,
 *   key: string | number | null,
 *   ref: any,
 *   children: any[],
 * }} VNode
 */

/**
 * Check if a value is a Resolve VNode.
 * @param {unknown} value
 * @returns {value is VNode}
 */
export function isVNode(value) {
  return Boolean(value && typeof value === 'object' && /** @type {any} */ (value)[VNODE_BRAND] === true);
}

/**
 * Flatten and normalize children arrays; reads signal values synchronously for host/fragment/context
 * nodes while deferring signal reads on custom components and `ErrorBoundary` so parents do not
 * subscribe eagerly and throwing signals stay caught inside boundaries.
 * @param {any[]} input
 * @param {any[]} out
 * @param {boolean} [derefSignals=true]
 */
export function flattenChildren(input, out, derefSignals = true) {
  for (let i = 0; i < input.length; i++) {
    let item = input[i];
    if (isSignal(item)) {
      if (!derefSignals) {
        out.push(item);
        continue;
      }
      item = item.value;
    }
    if (item === null || item === undefined || typeof item === 'boolean') {
      continue;
    }
    if (Array.isArray(item)) {
      flattenChildren(item, out, derefSignals);
    } else if (isVNode(item)) {
      out.push(item);
    } else {
      const text = String(item);
      if (text.length > 0) {
        out.push(text);
      }
    }
  }
}

/**
 * Create a Virtual DOM node.
 * @param {string | symbol | Function} type
 * @param {Record<string, any> | null} [props]
 * @param {...any} rawChildren
 * @returns {VNode}
 */
export function h(type, props, ...rawChildren) {
  /** @type {Record<string, any>} */
  const normalizedProps = props ? { ...props } : {};
  const key = normalizedProps.key !== undefined && normalizedProps.key !== null ? normalizedProps.key : null;
  const ref = normalizedProps.ref !== undefined ? normalizedProps.ref : null;
  const isCustomComponent = typeof type === 'function' && !/** @type {any} */ (type)._contextId;
  const derefSignals = !isCustomComponent && type !== ERROR_BOUNDARY_TYPE;

  /** @type {any[]} */
  const flatChildren = [];
  if (rawChildren.length > 0) {
    normalizedProps.children = rawChildren.length === 1 ? rawChildren[0] : rawChildren;
    if (!isCustomComponent) {
      flattenChildren(rawChildren, flatChildren, derefSignals);
    }
  } else if (!isCustomComponent && normalizedProps.children !== undefined) {
    const existing = Array.isArray(normalizedProps.children)
      ? normalizedProps.children
      : [normalizedProps.children];
    flattenChildren(existing, flatChildren, derefSignals);
  }

  return {
    [VNODE_BRAND]: true,
    type,
    props: normalizedProps,
    key,
    ref,
    children: flatChildren,
  };
}

/**
 * Normalize an arbitrary render return value into a VNode, string, or null.
 * @param {any} value
 * @returns {VNode | string | null}
 */
export function normalizeRenderResult(value) {
  if (isSignal(value)) {
    value = value.value;
  }
  if (value === null || value === undefined || typeof value === 'boolean') {
    return null;
  }
  if (isVNode(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    return h(Fragment, null, ...value);
  }
  const text = String(value);
  return text.length > 0 ? text : null;
}

/**
 * @template T
 * @typedef {{ Provider: Function & { _contextId: symbol }, defaultValue: T, _id: symbol }} Context
 */

/**
 * Create a Context pair (`{ Provider, defaultValue }`) for passing values down the tree.
 * @template T
 * @param {T} defaultValue
 * @returns {Context<T>}
 */
export function createContext(defaultValue) {
  const id = Symbol('ResolveContext');
  /** @param {{ value: T, children?: any }} props */
  function Provider(props) {
    return props.children ?? null;
  }
  Provider._contextId = id;
  return { Provider, defaultValue, _id: id };
}

/**
 * Internal Context carrying the mounted Nulweld App instance down the component tree.
 */
export const AppContext = createContext(/** @type {any} */ (null));
