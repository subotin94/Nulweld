// @ts-check
/**
 * Automatic JSX runtime for `@nulweld/web` (`"jsx": "react-jsx", "jsxImportSource": "@nulweld/web"`).
 * Zero external dependencies.
 */

import { h, Fragment } from './vdom.js';

export { Fragment };

/**
 * Create a VNode using the React 17+ automatic JSX runtime contract.
 * @param {string | symbol | Function} type
 * @param {Record<string, any> | null} [props]
 * @param {string | number} [key]
 */
export function jsx(type, props, key) {
  if (key !== undefined) {
    return h(type, props ? { ...props, key } : { key });
  }
  return h(type, props ?? null);
}

/**
 * Static-children automatic JSX factory (identical semantics to `jsx`).
 */
export const jsxs = jsx;

/**
 * Development automatic JSX factory (`react-jsxdev`).
 * @param {string | symbol | Function} type
 * @param {Record<string, any> | null} [props]
 * @param {string | number} [key]
 */
export function jsxDEV(type, props, key) {
  return jsx(type, props, key);
}
