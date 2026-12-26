# `@nulweld/web` (`packages/core/`) — Agent API Reference

Zero-dependency reactive UI runtime (pure ES Modules, browser + Node 24+).

Import via `@nulweld/web` (import map) or relative path `../core/index.js`.

### Internal Module Layout
- `signals.js` — glitch-free 3-state push-pull reactive signals (`signal`, `computed`, `effect`, `batch`, `untrack`)
- `dom-utils.js` — symbols (`Fragment`, `VNODE_BRAND`, `APP_BRAND`, `PORTAL_TYPE`, `ERROR_BOUNDARY_TYPE`), XSS/URL/CSS sanitization, DOM attribute/style/event patching, stylesheet ref-counting
- `vnode.js` — `h`, `isVNode`, `flattenChildren`, `normalizeRenderResult`, `createContext`, `AppContext`
- `hooks.js` — render state holder, SSR state helpers (`getSsrState`, `useSsrState`, `isServer`, `isBrowser`), & component hooks (`useState`, `useEffect`, `useMemo`, `useCallback`, `useRef`, `useContext`, `useSignal`, `useComputed`, `useId`, `onInit`, `onChanges`, `afterViewInit`, `afterViewChecked`, `onDestroy`, `onMount`, `onCleanup`)
- `primitives.js` — declarative primitives (`Show`, `For`, `Portal`, `ErrorBoundary`)
- `reconciler.js` — DOM mount/unmount, keyed LIS `patchChildren`, reactive `rerenderComponent`, `render`
- `hydrate.js` — defensive SSR hydration (`hydrate`, `hydrateNode`)
- `ssr.js` — pure string SSR (`renderToString`, `serializeStyle`, `neutralizeRawText`)
- `vdom.js` — 100% backwards-compatible re-export barrel over the 7 VDOM modules
- `component.js` — dual-mode `Component`, `@Signal`, `@Computed`, `@Effect`, `@Injectable`, `@Inject`, browser decorator helpers
- `html.js` — cached htm-style tagged template compiler
- `app.js` — microkernel DI container & plugin lifecycle (`createApp`, `createToken`, `useInject`)

## 1. Signals (`signals.js`)

| Export | Signature | Behavior |
|---|---|---|
| `signal` | `signal<T>(initial: T) => { value: T, peek(): T, subscribe(fn): () => void }` | Glitch-free reactive cell. Reading `.value` tracks dependency; `.peek()` reads without tracking; `.subscribe((next, prev) => ...)` runs on value change (`!Object.is`) and returns unsubscribe. |
| `computed` | `computed<T>(fn: () => T) => ReadonlySignal<T>` | Lazy memoized derived signal. Recomputes only when tracked deps change. Diamond-dependency safe. Assigning `.value` throws `TypeError`. |
| `effect` | `effect(fn: () => void \| (() => void)) => () => void` | Runs immediately, re-runs on tracked signal changes. Returned function runs as cleanup before next re-run and on `dispose()`. |
| `batch` | `batch<T>(fn: () => T) => T` | Coalesces updates until outermost `batch` exits; supports nesting and returns `fn()` result. |
| `untrack` | `untrack<T>(fn: () => T) => T` | Runs `fn` without registering signal reads on the active computed/effect/component. |

## 2. Virtual DOM, Hooks, SSR & Hydration (`vdom.js`)

| Export | Signature | Behavior |
|---|---|---|
| `h` | `h(type, props?, ...children)` | Creates a VNode. `type` may be an HTML/SVG tag string, `Fragment`, or functional component. |
| `Fragment` | `Symbol` | Groups multiple children without adding a wrapper DOM node. |
| `useState` | `useState<T>(initial \| (() => T)) => [T, setState]` | Component state hook. Supports lazy init, functional updater `prev => next`, `Object.is` bailout. |
| `useEffect` | `useEffect(fn, deps?)` | Runs post-commit outside reactive tracking. Cleanup runs before next execution and on unmount. No-op during SSR. |
| `useMemo` | `useMemo<T>(fn, deps?) => T` | Memoizes value while `deps` match via `Object.is`. |
| `useCallback` | `useCallback<T extends Function>(fn, deps?) => T` | Memoizes callback reference across renders while `deps` match via `Object.is`. |
| `useRef` | `useRef<T>(initial) => { current: T }` | Mutable ref preserved across renders. Pass to `ref=${r}` on host elements. |
| `createContext` | `createContext<T>(defaultValue) => { Provider, defaultValue }` | Creates a context pair (`<Ctx.Provider value=${val}>...</>`). |
| `useContext` | `useContext<T>(Ctx) => T` | Reads nearest ancestor `<Ctx.Provider>` value, or `Ctx.defaultValue`. |
| `useSignal` | `useSignal<T>(initial) => Signal<T>` | Component-scoped `signal` preserved across re-renders. |
| `useComputed` | `useComputed<T>(fn) => ReadonlySignal<T>` | Component-scoped `computed` preserved across re-renders (invalidates automatically on prop/state updates). |
| `useId` | `useId() => string` | Generates hydration-deterministic `":r<n>:"` IDs (reset per `renderToString()` / `hydrate()` root pass; monotonic post-mount client IDs). |
| `onInit` | `onInit(fn: () => void \| (() => void))` | Runs synchronously once on initial render (both client & SSR, outside reactive tracking); optional cleanup runs on unmount (client only). |
| `onChanges` | `onChanges(fn)` or `onChanges(inputs, fn)` | Angular-inspired input/prop change hook firing synchronously with `SimpleChanges` (`{ previousValue, currentValue, firstChange }`) on first render and whenever own keys change (`!Object.is`). |
| `afterViewInit` | `afterViewInit(fn: () => void \| (() => void))` | Post-commit mount/hydration hook (refs & DOM live) with optional unmount cleanup; no-op during SSR. |
| `afterViewChecked` | `afterViewChecked(fn: () => void)` | Post-commit hook running after initial mount/hydration and every subsequent DOM update; no-op during SSR. |
| `onDestroy` | `onDestroy(fn: () => void)` | Registers unmount cleanup using live latest closure; runs once on unmount; no-op during SSR. |
| `onMount` | `onMount(fn: () => void \| (() => void))` | Alias for `afterViewInit(fn)` (`useEffect(fn, [])`); no-op during SSR. |
| `onCleanup` | `onCleanup(fn: () => void)` | Alias for `onDestroy(fn)`; no-op during SSR. |
| `getSsrState` / `useSsrState` | `getSsrState<T>(fallback?, { key?, consume? }?)`, `useSsrState<T>(key, initial)` | Reads/hydrates `window.__NULWELD_SSR_STATE__` on client or `renderToString(..., { ssrState })` on server safely (prototype-pollution safe). |
| `isServer` / `isBrowser` | `() => boolean` | Runtime environment helpers (`isServer()` is `true` in Node/SSR). |
| `Show` | `<Show when={condOrSig} fallback={...}>{children \| (val => ...)}</Show>` | Declarative conditional rendering with reactive signal unwrapping and render-prop narrowing. |
| `For` | `<For each={arrOrSig} keyFn={...} fallback={...}>{(item, idx) => ...}</For>` | Declarative keyed list rendering with auto-keying via `keyFn` and empty-state `fallback`. |
| `Portal` | `<Portal target={el \| selector \| null}>{children}</Portal>` | Renders children directly into `target` (default `document.body`) preserving Context & Signals; emits `''` during SSR and mounts post-hydration. |
| `ErrorBoundary` | `<ErrorBoundary fallback={...} onError={...} resetKeys={...}>{children}</ErrorBoundary>` | Reconciler-integrated error boundary catching child mount, update, signal re-render, and SSR throws with automatic rollback, `reset()`, and `resetKeys` auto-reset. |
| `render` | `render(vnode, container)` | Mounts, patches, or unmounts (`vnode = null`) into a DOM container with full cleanup. |
| `renderToString` | `renderToString(vnode \| app, { ssrState? }?) => string` | Pure string SSR working in Node without a DOM. Escapes all text/attributes, blocks unsafe URLs, and exposes optional `ssrState` to `getSsrState()`/`useSsrState()`. |
| `hydrate` | `hydrate(vnode, container)` | Attaches listeners, refs, hooks, and signal tracking to SSR DOM in place; falls back cleanly to `render()` on mismatch. |

### Auto-Tracking Signals in Components
Reading ANY `sig.value` (or passing `sig` directly as a child) inside a functional component subscribes ONLY that component instance to `sig`. Parent components always flush before child components (no zombie-child renders), and subscriptions dispose automatically on unmount.

### Supported Host Element Props
- `class` and `className` (HTML & SVG safe)
- `style`: CSS string OR object (camelCase, kebab-case, `--custom-props`, auto-`px` for dimensional numbers)
- Boolean attributes: `disabled`, `checked`, `open`, `selected`, `readonly`/`readOnly`, `required`, `multiple`, `hidden`, etc.
- Form `value` synced on `<input>`, `<textarea>`, `<select>` (after `<option>` children mount), and `<option>`
- Events: `onClick`, `onInput`, `onChange`, `onSubmit`, `onKeyDown`, `onDoubleClick`, `*Capture` (handlers auto-batched via `batch()`; listeners cleaned up on unmount)
- `key`: keyed LIS reconciliation preserving DOM identity and `<input>` focus across reorder/filter
- `ref`: `{ current }` object or `(el | null) => void` callback

### Security Invariants (Non-Negotiable)
- Text children ALWAYS use DOM text nodes (`createTextNode` / `nodeValue`), never `innerHTML`.
- `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, and `srcdoc` props are ignored/rejected case-insensitively.
- `renderToString` HTML-escapes all text and attribute values, sanitizes inline `style` CSS (case-insensitively), neutralizes raw-text `<style>`/`<script>` breakouts, and never emits `on*` inline handlers.
- URL attributes (`href`, `src`, `action`, `formaction`, `xlink:href`, `poster`, `codebase`, `ping`, `srcset`, `<object data>`) coerce once (preventing TOCTOU) and reject `javascript:`, `vbscript:`, and all `data:` URLs except safe raster base64 images (`png`, `jpeg`, `jpg`, `gif`, `webp`, `avif`).

## 3. Authoring Views: Native `.tsx` (Default) & `html` Tagged Templates

### Native `.tsx` (Zero-Dep Built-in Compiler)
Nulweld compiles `.tsx` natively via `packages/cli/tsx-compiler.mjs` (JSX -> `h()`/`Fragment` + Node 22 `stripTypeScriptTypes` + automatic `import { h, Fragment } from '@nulweld/web'` injection):
```tsx
import { useSignal } from '@nulweld/web';

interface CounterProps {
  initial?: number;
}

export function Counter({ initial = 0 }: CounterProps) {
  const count = useSignal(initial);
  return (
    <>
      <button onClick={() => { count.value += 1; }}>
        Count: {count.value}
      </button>
    </>
  );
}
```
- `packages/core/index.d.ts` exports the full `JSX` namespace (`JSX.Element`, `JSX.IntrinsicElements`, `JSX.ElementChildrenAttribute`, HTML/SVG attributes, and typed `on*` event handlers) for VS Code IntelliSense with `"jsx": "react", "jsxFactory": "h", "jsxFragmentFactory": "Fragment"`.

### Tagged Template Compiler (`html.js` — Zero-Build Alternative)

```js
import { html } from '@nulweld/web';

html`
  <!-- Comments are stripped -->
  <${Card} title=${title} ...${extraProps} disabled>
    <p class="text ${active && 'is-active'}">Hello ${name}!</p>
    <input type="text" value=${val} onInput=${onInput} />
  <//>
`;
```
- Compiled template AST is cached per call site (`WeakMap<TemplateStringsArray, AST>`).
- Supports dynamic tags `<${Comp}>...<//>` / `</${Comp}>` / `<${Comp} />`, spreads `...${obj}`, quoted & unquoted dynamic attrs, interpolated attrs, boolean attrs, void HTML elements (`<br>`, `<input>`), shorthand fragments `<>...</>`, multi-root fragments, and `<!-- ... -->` comments.

## 4. Class Components, Reactive Decorators & Frontend DI (`component.js`)

Nulweld supports first-class TypeScript Class Components and `@Injectable()` stores alongside functional components — zero external dependencies, zero `reflect-metadata`.

| Export | Signature | Behavior |
|---|---|---|
| `Component` | `class X extends Component<Props>` AND `@Component(options?)` | Dual-mode base class (`this.props`, `this.children`, `this.el`, `render()`, `onChanges(changes, prevProps?)`, `onInit()`, `afterViewInit()`, `afterViewChecked()`, `onMount()`, `onUpdate(prevProps)`, `onDestroy()`, `onUnmount()`, `forceUpdate()`) and class decorator (`@Component({ styles?: string[] })`). Interfaces: `OnInit`, `OnChanges`, `AfterViewInit`, `AfterViewChecked`, `OnDestroy`, `SimpleChange`, `SimpleChanges`. |
| `Signal` | `@Signal() count = 0;` | Field decorator upgrading each instance property into an isolated fine-grained Resolve signal accessed directly without `.value`. |
| `Computed` | `@Computed() get doubled() { ... }` | Getter decorator turning a getter into a per-instance lazy memoized `computed()`. |
| `Effect` | `@Effect() sync() { ... }` | Method decorator auto-running as a reactive `effect()` on mount and auto-disposing (running returned cleanup) on unmount. |
| `Injectable` | `@Injectable()` | Marks a frontend service/store class for lazy singleton DI (`app.provide(Store)` or auto-instantiated on `app.inject(Store)`). |
| `Inject` | `@Inject(TokenOrClass, { optional? }?)` | Field or constructor-param decorator resolving DI services from `app` context (with circular-dependency detection). |
| `__applyClassDecorators`, `__applyMemberDecorators`, `__applyParamDecorators` | Browser decorator appliers | Lightweight zero-dep runtime helpers auto-imported from `@nulweld/web` for browser-compiled decorated `.ts`/`.tsx` files. |

```tsx
import { Component, Signal, Computed, Effect, Injectable, Inject } from '@nulweld/web';

@Injectable()
export class CounterStore {
  @Signal() total = 0;
  @Computed() get label() { return `Total: ${this.total}`; }
}

@Component({ styles: ['/app.css'] })
export class Counter extends Component<{ step?: number }> {
  @Inject(CounterStore) store!: CounterStore;
  @Signal() count = 0;

  @Computed()
  get doubled() {
    return this.count * 2;
  }

  @Effect()
  trackCount() {
    const current = this.count;
    return () => { /* cleanup on re-run / unmount */ void current; };
  }

  render() {
    return <button onClick={() => { this.count += this.props.step ?? 1; }}>{this.doubled}</button>;
  }
}
```

## 5. Automatic JSX Runtime (`@nulweld/web/jsx-runtime`)

Exported at `@nulweld/web/jsx-runtime` (`jsx`, `jsxs`, `jsxDEV`, `Fragment`, plus `JSX` namespace in `jsx-runtime.d.ts`) so `"jsx": "react-jsx", "jsxImportSource": "@nulweld/web"` works with zero `h`-in-scope errors for both functional and `extends Component<Props>` class components.

## 6. Microkernel App & Plugins (`app.js`)

| Export | Signature | Behavior |
|---|---|---|
| `createToken` | `createToken<T>(description?) => InjectionToken<T>` | Creates a unique Symbol token for DI. |
| `createApp` | `createApp(RootComponent) => app` | Accepts functional OR Class RootComponent. Returns `{ use(plugin, options?), provide(tokenOrClass, value?), inject(tokenOrClass, defaultValue?), onInit(fn), afterViewInit(fn), onMount(fn), onDestroy(fn), onUnmount(fn), mount(target, { hydrate? }?), unmount(), renderToString({ ssrState? }?), plugins, context }`. |
| `useInject` | `useInject<T>(tokenOrClass, defaultValue?) => T` | Reads a provided service or lazily instantiates an `@Injectable()` singleton inside any component (client & SSR). |

### Plugin Contract
```js
const myPlugin = {
  name: '@nulweld/my-plugin',
  version: '0.1.0',
  styles: ['/packages/styles/nulweld-styles.css'], // adopted idempotently via <link rel="stylesheet">
  install(app, options) {
    app.provide(MY_TOKEN, createService(options));
    return () => { /* optional teardown on app.unmount() */ };
  },
};
```
