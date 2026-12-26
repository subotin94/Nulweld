# `@nulweld/http`

**Zero-dependency native-`fetch` HTTP client and end-to-end typed full-stack RPC client (`createTypedClient`) for Nulweld.**

- **0 External Dependencies** (`dependencies: {}`, `devDependencies: {}`, `sideEffects: false`)
- **Isomorphic Native `fetch`** — works identically in modern browsers and Node.js `>=24.0.0`
- **Full-Lifecycle Timeout & Abort** — `AbortController` timeouts and external `AbortSignal` stay active across both headers and response body reads
- **Typed Full-Stack RPC** — Proxy-based client supporting explicit route maps, live `@nulweld/server` `getRouteManifest()`, and zero-config REST conventions with `ExtractPathParams` and `InferRoutes`

---

## Installation & Import Map Setup

```bash
npm install @nulweld/http @nulweld/web
```

Inside a Nulweld workspace (`nulweld.json` import map):

```json
{
  "imports": {
    "@nulweld/web": "/packages/core/index.js",
    "@nulweld/http": "/packages/http/index.js"
  }
}
```

---

## Quick Start

### Standard HTTP Client

```ts
import { createApp } from '@nulweld/web';
import { createHttpClient, useHttp, HttpError } from '@nulweld/http';

const http = createHttpClient({
  baseUrl: 'https://api.example.com/v1',
  timeoutMs: 10000,
  headers: { Authorization: 'Bearer <token>' },
  onRequest: (config) => {
    config.headers['X-Trace-Id'] = crypto.randomUUID();
  },
  onError: (err) => {
    if (err.status === 401) console.warn('Session expired');
  },
});

const orders = await http.get('/orders', { params: { status: 'open', page: 1 } });
const created = await http.post('/orders', { orderNumber: 'ORD-100', total: 250 });

// Plugin DI integration:
createApp(Root).use(http).mount('#app');
// Inside components: const client = useHttp();
```

### Typed Full-Stack RPC Client

```ts
import { createTypedClient, useTypedHttp } from '@nulweld/http';

const api = createTypedClient({
  baseUrl: '/api',
  routes: {
    orders: {
      list: 'GET /orders',
      getOne: 'GET /orders/:id',
      create: 'POST /orders',
      remove: 'DELETE /orders/:id',
    },
  },
});

const order = await api.orders.getOne({ params: { id: 'ord-42' }, query: { include: 'items' } });
```

Multiple typed clients can be installed into the same `createApp()` by supplying distinct DI `token` symbols (`createTypedClient({ token: BILLING_TOKEN, ... })`).

---

## API Reference

| Export | Signature | Description |
| --- | --- | --- |
| `createHttpClient` | `createHttpClient(options?: HttpClientOptions): HttpClientPlugin` | Creates an HTTP client plugin with `request`, `get`, `post`, `put`, `patch`, and `delete`. |
| `useHttp` | `useHttp(): HttpClientPlugin` | Retrieves the installed HTTP client from DI context. |
| `createTypedClient` | `createTypedClient<Routes>(options?: TypedClientOptions)` | Creates a Proxy-based typed RPC client supporting explicit `routes`, `@nulweld/server` `manifest`, or convention mode. |
| `useTypedHttp` | `useTypedHttp<Routes>(token?)` | Retrieves an installed typed RPC client from DI context. |
| `interpolatePath` | `interpolatePath(template, params?, method?): string` | Safely URI-encodes `:param`, optional `:param?`, regex `:id(\d+)`, and `*wildcard` segments. |
| `HttpError` | `class HttpError extends Error` | Typed error exposing `status`, `statusText`, `body`, `url`, and `cause` (extracts RFC 9457 `detail`/`title`/`message`). |
| `HTTP_TOKEN`, `TYPED_HTTP_TOKEN` | `InjectionToken<...>` | Default DI tokens for `useHttp()` and `useTypedHttp()`. |

---

## Security & SSR Notes

- **Cross-Origin Credential Guard:** When `baseUrl` is configured and a request resolves to a different origin (including scheme downgrades and protocol-relative `//host` URLs), sensitive client-level default headers (`Authorization`, `Cookie`, `X-API-Key`, token/auth/secret headers) and `credentials` are automatically stripped.
- **Path-Traversal Protection:** `interpolatePath()` rejects `.` and `..` segments in both `:param` and `*wildcard` parameters and ignores inherited prototype properties.
- **Response Body Timeout Enforcement:** Timeouts (`HttpError(408)`) and external `AbortSignal` cancellations remain active across `parseResponseBody` (except `responseType: 'raw'`), preventing hung body streams.
- **SSR & Testing:** Pass a custom `fetch` option (e.g. `(url, init) => serverApp.fetch(new Request(url, init))`) for zero-socket SSR and unit testing.

---

## License

MIT
