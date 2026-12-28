# `@nulweld/web`

[Website & Docs](https://nulweld.dev/docs/core-signals) · [npm (`@nulweld/web`)](https://www.npmjs.com/package/@nulweld/web) · [GitHub Repository](https://github.com/subotin94/Nulweld) · [Issues](https://github.com/subotin94/Nulweld/issues)

**Zero-dependency reactive UI runtime — fine-grained Signals, keyed LIS Virtual DOM, Class Components & Decorators, unified `inject()` DI, declarative primitives (`Show`, `For`, `Portal`, `ErrorBoundary`), SSR/Hydration, `html` tagged templates, automatic JSX runtime, and microkernel DI.**

- **0 External Dependencies** (`dependencies: {}`, `devDependencies: {}`, `sideEffects: false`)
- **Pure ES Modules** — runs directly in browsers and Node.js `>=24.0.0` with zero `node:*` imports and zero build step
- **Glitch-Free Reactivity** — 3-state push-pull Signals with automatic inactive computed cleanup and depth-ordered component flushing
- **XSS-Hardened by Construction** — zero `innerHTML`, strict URL scheme allowlisting, CSS injection filtering, and defensive SSR hydration

---

## Installation & Import Map Setup

```bash
npm install @nulweld/web
```

Inside a Nulweld workspace (`nulweld.json` browser import map, zero `node_modules`):

```json
{
  "imports": {
    "@nulweld/web": "/packages/core/index.js",
    "@nulweld/web/jsx-runtime": "/packages/core/jsx-runtime.js"
  }
}
```

---

## Quick Start

### Class Component + Signals (`.tsx`)

```tsx
import {
  Component,
  Signal,
  Computed,
  createApp,
  createId,
  Show,
  For,
  ErrorBoundary,
} from '@nulweld/web';

@Component()
class TodoApp extends Component {
  private readonly inputId = createId();
  @Signal() draft: string = '';
  @Signal() items: { id: number; text: string }[] = [];

  @Computed()
  get countLabel(): string {
    return `${this.items.length} tasks`;
  }

  private add = () => {
    const text = this.draft.trim();
    if (!text) return;
    this.items = [...this.items, { id: Date.now(), text }];
    this.draft = '';
  };

  render() {
    return (
      <ErrorBoundary fallback={(err, reset) => <button onClick={reset}>Retry ({String(err)})</button>}>
        <main>
          <label htmlFor={this.inputId}>New task ({this.countLabel})</label>
          <input
            id={this.inputId}
            value={this.draft}
            onInput={(e) => { this.draft = (e.target as HTMLInputElement).value; }}
          />
          <button onClick={this.add}>Add</button>
          <Show when={this.items.length > 0} fallback={<p>Nothing queued yet.</p>}>
            <ul>
              <For each={this.items} keyFn={(item) => item.id}>
                {(item) => <li>{item.text}</li>}
              </For>
            </ul>
          </Show>
        </main>
      </ErrorBoundary>
    );
  }
}

createApp(TodoApp).mount('#app');
```

### Class Component + Reactive Decorators

```tsx
import { Component, Signal, Computed, Effect, Injectable, Inject } from '@nulweld/web';

@Injectable()
export class CounterStore {
  @Signal() total = 0;
  @Computed() get label() { return `Total: ${this.total}`; }
}

@Component({ styles: ['/styles/counter.css'] })
export class Counter extends Component<{ step?: number }> {
  @Inject(CounterStore) store!: CounterStore;
  @Signal() local = 0;

  @Computed() get sum() { return this.store.total + this.local; }

  @Effect()
  logSum() {
    const val = this.sum;
    return () => { void val; };
  }

  render() {
    return (
      <button onClick={() => { this.local += this.props.step ?? 1; }}>
        {this.store.label} · Sum {this.sum}
      </button>
    );
  }
}
```

---

## API Reference

### Signals (`signals.js`)

| Export | Signature | Description |
| --- | --- | --- |
| `signal` | `signal<T>(initial: T): Signal<T>` | Writable reactive cell (`.value`, `.peek()`, `.subscribe(fn)`). Uses `Object.is` equality. |
| `computed` | `computed<T>(fn: () => T): ReadonlySignal<T>` | Lazy memoized derived signal with diamond-dependency glitch protection. |
| `effect` | `effect(fn: () => void \| (() => void)): () => void` | Runs immediately and re-runs on tracked reads; supports cleanup functions. |
| `batch` | `batch<T>(fn: () => T): T` | Coalesces multiple signal writes into a single synchronous flush. |
| `untrack` | `untrack<T>(fn: () => T): T` | Reads signals without subscribing the active computed, effect, or component. |

### DI, Context, IDs, SSR & Lifecycle (`hooks.js`)

| Export | Signature | Description |
| --- | --- | --- |
| `inject` | `inject<T>(tokenOrClassOrCtx, { optional?, defaultValue? }?)` | Unified Angular-style DI resolver shared with `@nulweld/server`. Usable in Class Component fields/constructors, `@Injectable()` services, functional components, and `runInInjectionContext()`. |
| `runInInjectionContext` | `runInInjectionContext<T>(resolver, fn)` | Runs `fn` synchronously with an active DI resolver on the shared injector stack. |
| `getContext` | `getContext<T>(ctx)` | Reads nearest ancestor `<Ctx.Provider value={...}>` or `ctx.defaultValue`. |
| `createId` | `createId(): string` | Hydration-deterministic `":r<n>:"` IDs safe for ARIA/label wiring. |
| `getSsrState` / `ssrSignal` | `getSsrState<T>(fallback?, opts?)`, `ssrSignal<T>(key, initial)` | Reads or creates a Signal hydrated from `window.__NULWELD_SSR_STATE__` / `renderToString(..., { ssrState })`. |
| `onInit` / `onChanges` | `onInit(fn)`, `onChanges(fn)` | Angular-inspired initialization and prop-change lifecycle hooks (client & SSR). |
| `afterViewInit` / `afterViewChecked` | `afterViewInit(fn)`, `afterViewChecked(fn)` | Post-commit DOM lifecycle hooks (client only; SSR no-op). |
| `onDestroy` | `onDestroy(fn)` | Registers unmount cleanup always invoking the latest closure (SSR no-op). |
| `onMount` / `onCleanup` | `onMount(fn)`, `onCleanup(fn)` | Aliases for `afterViewInit` and `onDestroy` (SSR no-op). |

### Declarative Primitives (`primitives.js`)

| Export | Props | Description |
| --- | --- | --- |
| `Show` | `{ when, fallback?, children }` | Fine-grained conditional rendering supporting Signals and `(val) => VNode` render functions. |
| `For` | `{ each, keyFn?, fallback?, children }` | Keyed list rendering with automatic `keyFn` stamping and empty-state `fallback`. |
| `Portal` | `{ target?, children }` | Mounts children into a DOM element or selector (default `document.body`) preserving Context & Signals. |
| `ErrorBoundary` | `{ fallback, onError?, resetKeys?, children }` | Catches sync errors in mount, update, signal re-render, and SSR with rollback, `reset()`, and `resetKeys`. |

### Rendering, SSR, Templates & App Microkernel

| Export | Description |
| --- | --- |
| `h`, `Fragment`, `html`, `createContext` | VNode factory, Fragment symbol, cached `htm`-style tagged template compiler, and Context factory. |
| `render(vnode, container)` | Mounts, updates, or unmounts (`null`) with keyed LIS reconciliation preserving input focus. |
| `renderToString(vnode \| app)` | Pure string SSR in Node with full HTML/CSS/URL sanitization and deterministic `createId()`. |
| `hydrate(vnode, container)` | Attaches listeners, refs, lifecycle hooks, portals, and signals in place; falls back cleanly to `render()` on mismatch. |
| `createApp`, `createToken`, `inject` | Microkernel DI container (`provide`, `inject`), idempotent plugin lifecycle (`use`), and reference-counted stylesheet adoption. |
| `@nulweld/web/jsx-runtime` | Automatic JSX runtime (`jsx`, `jsxs`, `jsxDEV`, `Fragment`) for `"jsx": "react-jsx", "jsxImportSource": "@nulweld/web"`. |

---

## Security & SSR Notes

- **Zero `innerHTML`:** All text uses `createTextNode` / `nodeValue`; `innerHTML`, `outerHTML`, `dangerouslySetInnerHTML`, and `srcdoc` are blocked case-insensitively.
- **URL Sanitization:** `href`, `src`, `action`, `formaction`, `xlink:href`, `poster`, `codebase`, `ping`, `srcset`, and `<object data>` coerce values once (preventing TOCTOU) and block `javascript:`, `vbscript:`, and all non-raster `data:` URLs (allowing only `data:image/(png|jpeg|jpg|gif|webp|avif);base64,`).
- **SSR Hardening:** `serializeStyle` validates CSS property names and strips `;`, `{`, `}`, newlines, `\`, `url(`, `expression(`, and `@import` case-insensitively; raw `<style>` and `<script>` text neutralizes `</style`, `</script`, and `<!--` without HTML-entity corruption.
- **Client-Only Hooks:** `afterViewInit`, `afterViewChecked`, `onDestroy`, `onMount`, `onCleanup`, `<Portal>`, and `@Effect()` are safely skipped during `renderToString()`.

---

## License

MIT
