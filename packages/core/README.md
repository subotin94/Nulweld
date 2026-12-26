# `@nulweld/web`

**Zero-dependency reactive UI runtime — fine-grained Signals, keyed LIS Virtual DOM, Hooks, declarative primitives (`Show`, `For`, `Portal`, `ErrorBoundary`), Class Components & Decorators, SSR/Hydration, `html` tagged templates, automatic JSX runtime, and microkernel DI.**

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

### Functional Component + Signals (`.tsx`)

```tsx
import {
  createApp,
  useSignal,
  useComputed,
  useId,
  Show,
  For,
  ErrorBoundary,
} from '@nulweld/web';

function TodoApp() {
  const inputId = useId();
  const draft = useSignal('');
  const items = useSignal<{ id: number; text: string }[]>([]);
  const countLabel = useComputed(() => `${items.value.length} tasks`);

  const add = () => {
    const text = draft.value.trim();
    if (!text) return;
    items.value = [...items.value, { id: Date.now(), text }];
    draft.value = '';
  };

  return (
    <ErrorBoundary fallback={(err, reset) => <button onClick={reset}>Retry ({String(err)})</button>}>
      <main>
        <label htmlFor={inputId}>New task ({countLabel.value})</label>
        <input id={inputId} value={draft.value} onInput={(e) => { draft.value = (e.target as HTMLInputElement).value; }} />
        <button onClick={add}>Add</button>
        <Show when={items.value.length > 0} fallback={<p>Nothing queued yet.</p>}>
          <ul>
            <For each={items} keyFn={(item) => item.id}>
              {(item) => <li>{item.text}</li>}
            </For>
          </ul>
        </Show>
      </main>
    </ErrorBoundary>
  );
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

### Hooks (`hooks.js`)

| Export | Signature | Description |
| --- | --- | --- |
| `useState` | `useState<T>(initial \| (() => T))` | Component state with lazy init, updater callbacks, and `Object.is` bailout. |
| `useEffect` | `useEffect(fn, deps?)` | Post-commit effect with optional cleanup and dependency array (SSR no-op). |
| `useMemo` | `useMemo<T>(fn, deps?)` | Memoizes computed value until `deps` change. |
| `useCallback` | `useCallback<T>(fn, deps?)` | Memoizes callback function identity until `deps` change. |
| `useRef` | `useRef<T>(initial)` | Persistent mutable `{ current }` ref across renders. |
| `useContext` | `useContext<T>(ctx)` | Reads nearest ancestor `<Ctx.Provider value={...}>` or `ctx.defaultValue`. |
| `useSignal` | `useSignal<T>(initial)` | Component-scoped `signal` preserved across re-renders. |
| `useComputed` | `useComputed<T>(fn)` | Component-scoped `computed` staying fresh across prop/state re-renders. |
| `useId` | `useId(): string` | Hydration-deterministic `":r<n>:"` IDs safe for ARIA/label wiring. |
| `onMount` | `onMount(fn)` | Runs once after DOM commit with optional unmount cleanup (SSR no-op). |
| `onCleanup` | `onCleanup(fn)` | Registers unmount cleanup always invoking the latest closure (SSR no-op). |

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
| `renderToString(vnode \| app)` | Pure string SSR in Node with full HTML/CSS/URL sanitization and deterministic `useId()`. |
| `hydrate(vnode, container)` | Attaches listeners, refs, hooks, portals, and signals in place; falls back cleanly to `render()` on mismatch. |
| `createApp`, `createToken`, `useInject` | Microkernel DI container (`provide`, `inject`), idempotent plugin lifecycle (`use`), and reference-counted stylesheet adoption. |
| `@nulweld/web/jsx-runtime` | Automatic JSX runtime (`jsx`, `jsxs`, `jsxDEV`, `Fragment`) for `"jsx": "react-jsx", "jsxImportSource": "@nulweld/web"`. |

---

## Security & SSR Notes

- **Zero `innerHTML`:** All text uses `createTextNode` / `nodeValue`; `innerHTML`, `outerHTML`, `dangerouslySetInnerHTML`, and `srcdoc` are blocked case-insensitively.
- **URL Sanitization:** `href`, `src`, `action`, `formaction`, `xlink:href`, `poster`, `codebase`, `ping`, `srcset`, and `<object data>` coerce values once (preventing TOCTOU) and block `javascript:`, `vbscript:`, and all non-raster `data:` URLs (allowing only `data:image/(png|jpeg|jpg|gif|webp|avif);base64,`).
- **SSR Hardening:** `serializeStyle` validates CSS property names and strips `;`, `{`, `}`, newlines, `\`, `url(`, `expression(`, and `@import` case-insensitively; raw `<style>` and `<script>` text neutralizes `</style`, `</script`, and `<!--` without HTML-entity corruption.
- **Client-Only Hooks:** `useEffect`, `onMount`, `onCleanup`, `<Portal>`, and `@Injectable()` `@Effect()` are safely skipped during `renderToString()`.

---

## License

MIT
