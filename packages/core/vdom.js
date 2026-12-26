// @ts-check
/**
 * Backwards-compatible Virtual DOM, Hooks, Primitives, SSR & Hydration re-export facade
 * for `@nulweld/web`. Implementation is modularized across `dom-utils.js`, `vnode.js`,
 * `hooks.js`, `primitives.js`, `reconciler.js`, `hydrate.js`, and `ssr.js`.
 * Zero external dependencies. Zero `node:*` imports.
 */

export {
  Fragment,
  VNODE_BRAND,
  APP_BRAND,
  PORTAL_TYPE,
  ERROR_BOUNDARY_TYPE,
  isUnsafeUrl,
  escapeHtml,
  escapeAttr,
  adoptStylesheet,
  releaseStylesheets,
} from './dom-utils.js';

export {
  h,
  isVNode,
  createContext,
  AppContext,
} from './vnode.js';

export {
  isRenderingSSR,
  SSR_STATE_KEY,
  isServer,
  isBrowser,
  getSsrState,
  useSsrState,
  useState,
  useEffect,
  useMemo,
  useCallback,
  useRef,
  useContext,
  useSignal,
  useComputed,
  useId,
  onInit,
  onChanges,
  afterViewInit,
  afterViewChecked,
  onDestroy,
  onMount,
  onCleanup,
} from './hooks.js';

export {
  Show,
  For,
  Portal,
  ErrorBoundary,
} from './primitives.js';

export { render } from './reconciler.js';
export { hydrate } from './hydrate.js';
export { renderToString, serializeStyle, neutralizeRawText } from './ssr.js';
