# @nulweld/http — Agent Reference

Zero-dependency, native-`fetch` HTTP & typed full-stack RPC client plugin for Nulweld with `AbortController` timeouts, automatic JSON serialization/parsing, typed `HttpError`, path `:param` interpolation, and request/error interceptors.

## Imports

```js
import {
  createHttpClient,
  createTypedClient,
  interpolatePath,
  HttpError,
  HTTP_TOKEN,
  TYPED_HTTP_TOKEN,
} from '@nulweld/http'; // or '../http/index.js'
```

## Setup (`createHttpClient`)

```js
import { createApp } from '@nulweld/web';
import { createHttpClient } from '@nulweld/http';

const http = createHttpClient({
  baseUrl: '/api',
  headers: { 'X-Client': 'nulweld' },
  timeoutMs: 15000,
  onRequest(config) {
    const token = getAuthToken();
    if (token) config.headers['Authorization'] = `Bearer ${token}`;
  },
  onError(err, config) {
    console.error(`[HTTP ${err.status}] ${config.method} ${err.url}`, err.body);
  },
});

const app = createApp(App).use(http);
app.mount('#app');
```

## Typed Full-Stack RPC Client (`createTypedClient`)

Supports explicit endpoint maps, live `@nulweld/server` route manifests (`app.getRouteManifest()` / `/__devtools/api/manifest.json`), and zero-config convention proxies with `import type { AppRoutes }`:

```ts
import { createTypedClient } from '@nulweld/http';
import type { AppRoutes } from '../server/app.module.ts';

// 1. Explicit typed route map (supports nested namespaces, shorthand 'GET /orders/:id', or { prefix, routes })
const api = createTypedClient({
  baseUrl: '/api',
  routes: {
    orders: {
      list: { method: 'GET', path: '/orders' },
      getOne: { method: 'GET', path: '/orders/:id' },
      create: { method: 'POST', path: '/orders' },
      update: { method: 'PATCH', path: '/orders/:id' },
      remove: { method: 'DELETE', path: '/orders/:id' },
    },
  },
});

const order = await api.orders.getOne({
  params: { id: 'ord-42' },
  query: { expand: 'items' },
  headers: { Authorization: 'Bearer ...' },
});

// 2. From a @nulweld/server RouteManifest
const fromManifest = createTypedClient({
  baseUrl: 'http://127.0.0.1:4000',
  manifest: app.getRouteManifest(),
});

// 3. Zero-config Proxy with pure TypeScript type import (zero backend runtime code in browser)
const typed = createTypedClient<AppRoutes>({ baseUrl: '/api' });
```

## Usage Inside Components

```js
import { inject } from '@nulweld/web';
import { HTTP_TOKEN, TYPED_HTTP_TOKEN } from '@nulweld/http';

function OrdersService() {
  const http = inject(HTTP_TOKEN);
  const api = inject(TYPED_HTTP_TOKEN);
  const load = () => http.get('/orders', { params: { status: 'open', page: 1 } });
  const create = (order) => api.orders.create({ body: order });
}
```

## API Surface

- `createHttpClient({ baseUrl = '', headers = {}, timeoutMs = 15000, onRequest?, onError?, fetch? })` -> Returns plugin (`name: '@nulweld/http'`, `version: '0.1.0'`).
- `http.request(path, opts?)`, `http.get`, `http.post`, `http.put`, `http.patch`, `http.delete`.
- `createTypedClient({ baseUrl?, headers?, timeoutMs?, onRequest?, onError?, fetch?, client?, routes?, manifest?, token? })` -> Returns Proxy-based `TypedHttpClient<Routes>` with `.$http`, `.$routes`, and `.install(app)`.
- `interpolatePath(pathTemplate, params?, method?)` -> Encodes `:param`, optional `:param?`, and `*wildcard` path segments safely via `encodeURIComponent`; throws if a required `:param` is missing.
- `HttpError` — Error subclass with `.status` (`408` on timeout, `0` on network/abort error, or HTTP status code), `.statusText`, `.body`, `.url`, `.cause` (automatically extracts RFC 9457 `detail`/`title` or `message`).
- `HTTP_TOKEN` / `TYPED_HTTP_TOKEN` — DI tokens installed by `app.use(http)` / `app.use(api)`; resolve via `inject(HTTP_TOKEN)` or `inject(TYPED_HTTP_TOKEN)` from `@nulweld/web`.
- TypeScript exports in `index.d.ts`: `InferRoutes<T>`, `TypedHttpClient<Routes>`, `TypedEndpointFn<C>`, `TypedCallInput<C>`, `ExtractPathParams<Path>`, `RouteContract`, `RouteMap`, `RouteManifestItem`.

## Notes

- Plain object/array bodies are automatically `JSON.stringify`-ed with `Content-Type: application/json` (unless overridden). `FormData`, `Blob`, `URLSearchParams`, `ArrayBuffer`, typed arrays, streams, and strings are passed through untouched.
- `204 No Content` and empty responses return `null`.
- Passing `{ HeaderName: undefined }` in per-request `headers` strips a default header for that request.
- Proxy safely returns `undefined` for `then`/`catch`/`finally`/`toJSON`/`__proto__` so `await` and Promise resolution never misclassify the client as a thenable.
