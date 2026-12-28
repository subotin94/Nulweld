# `@nulweld/router`

[Website & Docs](https://nulweld.dev/docs/router-i18n-http) · [npm (`@nulweld/router`)](https://www.npmjs.com/package/@nulweld/router) · [GitHub Repository](https://github.com/subotin94/Nulweld) · [Issues](https://github.com/subotin94/Nulweld/issues)

**Zero-dependency, signal-reactive, SSR-safe SPA router plugin for Nulweld.**

- **0 External Dependencies** (`dependencies: {}`, `devDependencies: {}`, `sideEffects: false`)
- **Browser + SSR Isomorphic** — supports `history`, `hash`, and `memory` modes with zero `node:*` imports
- **Specificity-Ranked Matching** — static > `:param` > `*wildcard` regardless of route declaration order
- **Full Navigation Pipeline** — sync/async `beforeEnter` guards, lazy code-split `load()`, abortable async `loader(ctx)`, and nested `layout` wrappers

---

## Installation & Import Map Setup

```bash
npm install @nulweld/router @nulweld/web
```

Inside a Nulweld workspace (`nulweld.json` import map):

```json
{
  "imports": {
    "@nulweld/web": "/packages/core/index.js",
    "@nulweld/router": "/packages/router/index.js"
  }
}
```

---

## Quick Start

```tsx
import { createApp, inject } from '@nulweld/web';
import { createRouter, RouterView, Link, ROUTER_TOKEN } from '@nulweld/router';

const DashboardLayout = ({ children }: { children?: any }) => (
  <div class="shell">
    <nav>
      <Link to="/" exact activeClass="active">Home</Link>
      <Link to="/orders" activeClass="active">Orders</Link>
    </nav>
    <main>{children}</main>
  </div>
);

function OrderDetail({ params, data }: { params: { id: string }; data?: { total: number } }) {
  const router = inject(ROUTER_TOKEN);
  const route = router.current.value;
  return (
    <section>
      <h1>Order {params.id} ({route.fullPath})</h1>
      <p>Total: {data?.total ?? 0}</p>
      <button onClick={() => router.back()}>Back</button>
    </section>
  );
}

const router = createRouter({
  mode: 'history',
  fallback: () => <h1>404 Not Found</h1>,
  routes: [
    {
      path: '/',
      layout: DashboardLayout,
      children: [
        { path: '', component: () => <h1>Home</h1> },
        {
          path: 'orders/:id',
          component: OrderDetail,
          beforeEnter: (_to, _from) => (isSignedIn() ? true : '/login'),
          loader: async ({ params, signal }) => {
            const res = await fetch(`/api/orders/${params.id}`, { signal });
            return res.json();
          },
        },
      ],
    },
  ],
});

createApp(() => (
  <RouterView
    loading={() => <p>Loading route…</p>}
    error={({ error }) => <p>Error: {String(error)}</p>}
  />
))
  .use(router)
  .mount('#app');
```

---

## API Reference

| Export | Signature | Description |
| --- | --- | --- |
| `createRouter` | `createRouter(options: RouterOptions): RouterPlugin` | Creates a reactive router plugin with `current` Signal, `push`, `replace`, `back`, `resolve`, and `isReady`. |
| `RouterView` | `<RouterView fallback? loading? error? />` | Renders the matched route component wrapped in all matched nested `layout` components. |
| `Link` | `<Link to activeClass? exact? replace? ... />` | Declarative SPA link with active class, `aria-current="page"`, and modifier-key / middle-click safety. |
| `ROUTER_TOKEN` | `InjectionToken<RouterPlugin>` | DI token registered by `app.use(router)` — resolve anywhere via `inject(ROUTER_TOKEN)` and read `router.current.value`. |

### `RouterOptions` & `RouteConfig`

- `routes`: Array of `{ path, name?, component?, layout?, load?, loader?, beforeEnter?, children?, meta? }`.
- `mode`: `'history'` (default), `'hash'`, or `'memory'` (ideal for Node SSR and tests).
- `base`: Optional base path prefix (e.g. `'/app'`).
- `initialPath`: Explicit starting path for SSR / memory mode.
- `fallback`: Default 404 component rendered when `status === 404`.

### `RouterPlugin` Methods

- `router.push(path)` / `router.replace(path)` / `router.back()` — run guards, update history, execute lazy loads & loaders, and update `router.current`.
- `router.resolve(path)` — synchronously resolves a path into a `RouteMatch` (`path`, `fullPath`, `href`, `params`, `query`, `hash`, `meta`, `matched`, `route`, `status`).
- `router.isReady()` — returns `Promise<RouteState>` resolving once initial guards/loaders settle (or immediately with the initial `RouteState` on sync routes).

---

## Security & SSR Notes

- **Initial Guard Enforcement:** When an initial route defines `beforeEnter`, `load`, or `loader`, `router.current` initializes with `component: null, layouts: [], loading: true` and passes `from: null` to `beforeEnter` so protected components never mount prior to authorization.
- **Open-Redirect Hardening:** `parseLocation` normalizes backslashes (`\`) to `/` and collapses leading slashes (`//evil.com` → `/evil.com`, `///` → `/`), preventing protocol-relative redirects and cross-origin `history.pushState` errors.
- **Prototype-Pollution Safety:** `parseQuery` and route param extraction filter `__proto__`, `constructor`, and `prototype` keys using null-prototype accumulators.
- **SSR Usage:** Use `mode: 'memory'` with `initialPath: req.url`, await `router.isReady()`, and render with `app.renderToString()`.

---

## License

MIT
