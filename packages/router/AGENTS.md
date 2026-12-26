# @nulweld/router — Agent Reference

Zero-dependency, reactive, SSR-safe SPA router plugin for Nulweld.

## Imports

```js
import {
  createRouter,
  RouterView,
  Link,
  ROUTER_TOKEN,
} from '@nulweld/router'; // or '../router/index.js'
```

## Setup

```js
import { createApp, html } from '@nulweld/web';
import { createRouter, RouterView, Link } from '@nulweld/router';

const router = createRouter({
  routes: [
    { path: '/', component: HomePage },
    {
      path: '/orders',
      layout: OrdersLayout,
      children: [
        { path: '', load: () => import('./pages/orders-list.js') },
        {
          path: ':id',
          component: OrderDetail,
          loader: async ({ params, signal }) => fetchOrder(params.id, { signal }),
          beforeEnter: (to, from) => (isAllowed() ? true : '/login'),
        },
      ],
    },
    { path: '*', component: NotFoundPage },
  ],
  base: '',        // Optional base prefix (e.g. '/app')
  mode: 'history', // 'history' | 'hash' | 'memory' (SSR auto-safe when window is absent)
  fallback: NotFoundPage,
});

const app = createApp(App).use(router);
app.mount('#app');
```

## Route Config Shape

| Field | Type | Behavior |
|---|---|---|
| `path` | `string` | Supports static segments (`/orders`), params (`:id`), and catch-all wildcards (`*`, `/*`). Specificity ranks static > `:param` > `*`. |
| `component` | `Function` | Synchronous route component. Receives `{ route, params, query, data, loading, error }`. |
| `layout` | `Function` | Wrapping component for this route and its `children`. Receives `{ route, params, query, data, children }`. |
| `load` | `() => Promise<{ default } \| Function>` | Lazy route module loader (result is cached automatically). |
| `loader` | `(ctx) => any \| Promise<any>` | Data loader receiving `{ path, fullPath, params, query, hash, meta, signal, router }`. Updates `current.value.loading`, `.data`, `.error`. |
| `beforeEnter` | `(to, from) => boolean \| string \| void \| Promise<...>` | Return `false` to cancel navigation; return a path `string` to redirect. Runs parent-to-child. |
| `children` | `RouteConfig[]` | Nested child routes (join paths with parent; `path: ''` is index route). |
| `meta` | `Record<string, any>` | Arbitrary metadata merged from outermost to innermost matched route. |

## Runtime API

- `router.current` — Reactive `Signal<RouteState>` containing `{ path, fullPath, href, params, query, hash, meta, matched, route, status, component, layouts, data, loading, error }`.
- `router.push(path)` / `router.replace(path)` — Returns `Promise<RouteState>`. Automatically cancels superseded in-flight navigations.
- `router.back()` — Navigates one step back (works in both browser history and memory/SSR stack).
- `router.resolve(path)` — Pure synchronous route match (returns `RouteMatch` with `params`, `query`, `href`, `matched`, `status`).
- `router.isReady()` — Returns `Promise<RouteState>` for the active/initial navigation (useful for SSR).
- `inject(ROUTER_TOKEN)` — Resolves the installed `RouterPlugin` from app DI context (inside Class Component fields/constructors or functional components); read `router.current.value` reactively to auto-track route changes.

## Components

- `<${RouterView} fallback=${NotFound} loading=${Spinner} error=${ErrorBanner} />` — Renders the active route component inside matched `layout` components.
- `<${Link} to="/orders" class="nav-link" activeClass="active" exact=${false}>Orders<//>` — Renders an `<a>` tag with `aria-current="page"` when active, prevents default on normal left-click (preserves Ctrl/Cmd/Shift/Alt/middle-click), and calls `router.push(to)`.
