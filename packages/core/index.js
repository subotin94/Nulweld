// @ts-check
/**
 * @nulweld/web — Zero-dependency core runtime.
 * Signals + Virtual DOM + Class Components & Decorators + Angular-style `inject()` + SSR/Hydration + `html` compiler + Microkernel App/Plugins.
 */

export {
  signal,
  computed,
  effect,
  batch,
  untrack,
} from './signals.js';

export {
  h,
  Fragment,
  SSR_STATE_KEY,
  isServer,
  isBrowser,
  getSsrState,
  ssrSignal,
  createContext,
  getContext,
  createId,
  inject,
  runInInjectionContext,
  onInit,
  onChanges,
  afterViewInit,
  afterViewChecked,
  onDestroy,
  onMount,
  onCleanup,
  Show,
  For,
  Portal,
  ErrorBoundary,
  render,
  renderToString,
  hydrate,
  HydrationMismatchError,
} from './vdom.js';

export { html } from './html.js';

export {
  createToken,
  createApp,
} from './app.js';

export {
  HEAD_TOKEN,
  createHead,
  setHead,
  serializeJsonLd,
} from './head.js';

export {
  Component,
  ComponentDecorator,
  Signal,
  Computed,
  Effect,
  Injectable,
  Inject,
  isClassComponent,
  isInjectable,
  COMPONENT_META,
  SIGNALS_META,
  COMPUTEDS_META,
  EFFECTS_META,
  INJECTABLE_META,
  INJECT_META,
  PARAM_TYPES_META,
  __applyClassDecorators,
  __applyMemberDecorators,
  __applyParamDecorators,
} from './component.js';

export { VERSION } from './version.js';
