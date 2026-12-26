# `@nulweld/schema` & `@nulweld/http` Developer Guide

Nulweld achieves **end-to-end full-stack type safety** with zero code generation and zero external dependencies by pairing two isomorphic packages (Browser + Node 24):

- **`@nulweld/schema`**: Fluent runtime validation, coercion, `Infer<T>` / `InferInput<T>`, Standard Schema v1 (`~standard`) interoperability, metadata introspection (`describeSchema()`), and JSON Schema 2020-12 / OpenAPI 3.1 export (`toJsonSchema()`).
- **`@nulweld/http`**: Native-`fetch` HTTP client and Proxy-based typed RPC client (`createTypedClient<AppRoutes>`) with safe `:param` interpolation, query serialization, request/error interceptors, and RFC 9457 `HttpError`.

---

## Part 1 — `@nulweld/schema`

### 1. Primitive & Coercion Builders

Every schema builder is **immutable** — chaining refinements returns a new schema instance and runs checks in exact insertion order (for example, `s.string().trim().min(3)` trims whitespace before checking minimum length).

| Builder | Refinements / Transforms | Notes |
| --- | --- | --- |
| `s.string()` | `.min(n)`, `.max(n)`, `.length(n)`, `.nonempty()`, `.email()`, `.uuid()`, `.url()`, `.regex(re)`, `.trim()`, `.toLowerCase()`, `.toUpperCase()`, `.startsWith(p)`, `.endsWith(s)`, `.isoDateTime()` | All check methods accept an optional custom error `message?: string`. |
| `s.number()` | `.int()`, `.min(n)`, `.max(n)`, `.positive()`, `.nonnegative()`, `.negative()`, `.nonpositive()`, `.finite()`, `.multipleOf(step)` | Rejects `NaN`; `.multipleOf()` uses decimal-safe arithmetic. |
| `s.bigint()` | `.min(n)`, `.max(n)`, `.positive()`, `.nonnegative()`, `.negative()`, `.nonpositive()`, `.multipleOf(step)` | Native `bigint` validation. |
| `s.boolean()` | — | Strict `boolean` validation. |
| `s.date()` | `.min(date)`, `.max(date)` | Validates `Date` instance and rejects `Invalid Date`. |
| `s.literal(v)` | — | Exact literal match (`string \| number \| boolean \| bigint \| null \| undefined`). |
| `s.enum(values)` | `.values` / `.options` | Non-empty readonly array of `string \| number` literals (use `as const` for literal union inference). |
| `s.unknown()`, `s.any()`, `s.void()` | — | `s.void()` accepts `undefined` only. |

#### Coercion Builders (`s.coerce.*`)

Designed specifically for HTTP query strings, URL params, HTML form inputs, and `.env` variables:

| Builder | Accepted Inputs | Rejects |
| --- | --- | --- |
| `s.coerce.string()` | Any value converted safely via `String(x)` | — |
| `s.coerce.number()` | Numeric strings (`"42"`, `" 3.14 "`), booleans, bigints, numbers | `""`, whitespace-only strings, `null`, `undefined`, arrays, objects, `NaN` |
| `s.coerce.bigint()` | Integer numbers, numeric strings, booleans, bigints | Non-integer floats, invalid strings |
| `s.coerce.boolean()` | `'true'`, `'1'`, `'yes'`, `'on'`, `1`, `true` → `true`; `'false'`, `'0'`, `'no'`, `'off'`, `''`, `0`, `false` → `false` | Arbitrary strings like `"maybe"`, `null`, `undefined` |
| `s.coerce.date()` | ISO date/time strings, finite epoch timestamps, `Date` instances | Blank strings, `Invalid Date` |

---

### 2. Composites, Object Modes & Prototype-Pollution Defense

```ts
import { s, type Infer, type InferInput } from '@nulweld/schema';

export const LineItemSchema = s.object({
  sku: s.string().trim().min(2).max(64),
  quantity: s.coerce.number().int().min(1),
  unitPrice: s.coerce.number().nonnegative(),
});

export const CreateOrderSchema = s.object({
  orderNumber: s.string().trim().min(3).max(64),
  currency: s.enum(['EUR', 'USD'] as const).default('EUR'),
  notes: s.string().max(1000).nullish(),
  tags: s.array(s.string().min(1)).max(10).default([]),
  metadata: s.record(s.string(), s.union([s.string(), s.number(), s.boolean()])).optional(),
  items: s.array(LineItemSchema).nonempty('At least one line item is required'),
});

// Output type (defaults applied, numbers coerced) vs Input type (optional fields/raw inputs)
export type CreateOrderOutput = Infer<typeof CreateOrderSchema>;
export type CreateOrderInput = InferInput<typeof CreateOrderSchema>;
```

#### Composite Builders Reference

| Builder | Methods | Behavior |
| --- | --- | --- |
| `s.object(shape)` | `.strip()` (default), `.strict()`, `.passthrough()`, `.partial(keys?)`, `.required(keys?)`, `.pick(keys)`, `.omit(keys)`, `.extend(extra)`, `.merge(other)`, `.keyof()` | `pick`/`omit`/`partial`/`required` accept both key arrays (`['a', 'b']`) and masks (`{ a: true }`). |
| `s.array(item)` | `.min(n)`, `.max(n)`, `.length(n)`, `.nonempty()` | Collects all element errors with numeric index paths (e.g. `['items', 2, 'quantity']`). |
| `s.tuple([...])` | `.rest(schema)` | Positional validation; fixed length unless `.rest()` is attached. |
| `s.record(val)` / `s.record(key, val)` | — | Validates dynamic object keys and values. |
| `s.union([...])` | — | Returns first matching variant or `invalid_union`. |
| `s.discriminatedUnion(key, [...])` | — | O(1) discriminator lookup (`s.literal` / `s.enum`) with crisp field-level errors for the matched variant. |
| `s.intersection(left, right)` | — | Validates both branches and recursively merges object/array outputs. |

#### Object Modes & Security Invariant

- **`.strip()` (default):** Drops unknown properties cleanly from the returned object.
- **`.strict()`:** Rejects any unknown property with a validation issue.
- **`.passthrough()`:** Preserves unknown properties on the output object.
- **Prototype-Pollution Defense (ALL modes):** `s.object()` and `s.record()` unconditionally reject own `__proto__`, `constructor`, and `prototype` keys with `code: 'forbidden_key'` across **every** mode (`strip`, `strict`, and `passthrough`).

---

### 3. Modifiers, Parsing & Error Flattening

All modifiers are immutable and composable:

- **Presence & Defaults:** `.optional()`, `.nullable()`, `.nullish()` (`T | null | undefined`), `.default(valueOrFactory)`.
- **Transforms & Refinements:** `.transform((val, ctx) => nextVal)`, `.refine(pred, messageOrOpts)`, `.superRefine((val, ctx) => { ctx.addIssue(...); })`, `.pipe(nextSchema)`.
- **Metadata:** `.describe('Human description')`, `.example(sampleValue)`, `.meta({ widget: 'textarea' })`.

#### `parse()`, `safeParse()` & `SchemaValidationError.flatten()`

```ts
import { s, SchemaValidationError } from '@nulweld/schema';

const SignupSchema = s
  .object({
    email: s.string().trim().toLowerCase().email('Invalid email'),
    password: s.string().min(8, 'Must be at least 8 characters'),
    confirmPassword: s.string(),
  })
  .refine((val) => val.password === val.confirmPassword, {
    path: ['confirmPassword'],
    message: 'Passwords do not match',
  });

// Non-throwing safeParse
const result = SignupSchema.safeParse(rawInput);
if (!result.ok) {
  // result.issues: readonly { path: (string | number)[], code: string, message: string }[]
  console.log(result.issues);
} else {
  console.log(result.data.email);
}

// Throwing parse + form-friendly flatten()
try {
  const data = SignupSchema.parse(rawInput);
} catch (err) {
  if (err instanceof SchemaValidationError) {
    const { formErrors, fieldErrors } = err.flatten();
    // fieldErrors: { email?: string[], password?: string[], confirmPassword?: string[] }
    // err.toJSON(): { name, code: 'SCHEMA_VALIDATION_ERROR', message, issues }
  }
}
```

---

### 4. Standard Schema v1 (`~standard`) Interop

Every `@nulweld/schema` instance implements the [Standard Schema v1](https://standardschema.dev/) protocol (`'~standard': { version: 1, vendor: '@nulweld/schema', validate(value) }`).

`@nulweld/server` (`route.*`, `ValidationPipe`, `ConfigModule`) and `validateStandardSchema()` accept **any** Standard Schema v1 library — including **Zod**, **Valibot**, and **ArkType** — without adapters or lock-in:

```ts
import { isStandardSchema, validateStandardSchema } from '@nulweld/schema';

// Works identically for @nulweld/schema, Zod v3.24+/v4, Valibot v1+, ArkType v2+
if (isStandardSchema(externalSchema)) {
  const res = await validateStandardSchema(externalSchema, payload);
  if (res.ok) {
    console.log(res.data);
  } else {
    console.log(res.issues); // normalized { path, code, message }[]
  }
}
```

---

### 5. Introspection (`describeSchema()`), JSON Schema & ORM `entity.toSchema()`

#### Introspection & JSON Schema 2020-12 / OpenAPI 3.1

```ts
const UserDto = s.object({
  email: s.string().email().describe('Primary contact email').example('ada@nulweld.dev'),
  age: s.number().int().min(18).optional(),
  role: s.enum(['ADMIN', 'VIEWER'] as const).default('VIEWER'),
});

// Structured tree consumed by @nulweld/devtools and @nulweld/admin
const descriptor = UserDto.describeSchema();

// Standard JSON Schema 2020-12 / OpenAPI 3.1 document
const jsonSchema = UserDto.toJsonSchema({ includeSchema: true });
```

#### Deriving DTOs Directly from `@nulweld/orm` Entities (`entity.toSchema()`)

Avoid duplicating field definitions between your database schema and API validators:

```ts
import { UserEntity } from './entities.ts';
import { s } from '@nulweld/schema';

// Hidden columns (`select(false)` such as `passwordHash`) are excluded by default!
const CreateUserDto = UserEntity.toSchema()
  .omit(['id', 'createdAt', 'updatedAt'])
  .extend({
    email: s.string().trim().toLowerCase().email(),
    password: s.string().min(10),
  });

const UpdateUserDto = CreateUserDto.omit(['password']).partial();

// Opt-in to hidden columns only when explicitly desired:
const FullUserSchema = UserEntity.toSchema({ includeHidden: true });
```

---

## Part 2 — `@nulweld/http`

`@nulweld/http` provides both a lightweight `fetch` client (`createHttpClient`) and a **Proxy-based end-to-end typed RPC client** (`createTypedClient<AppRoutes>`).

### 1. Standard Client (`createHttpClient` & `HTTP_TOKEN`)

```ts
import { createApp, inject } from '@nulweld/web';
import { createHttpClient, HTTP_TOKEN } from '@nulweld/http';

const http = createHttpClient({
  baseUrl: '/api',
  headers: { 'X-Client': 'nulweld' },
  timeoutMs: 15_000, // enforced via AbortController
  onRequest(config) {
    const token = sessionStorage.getItem('access_token');
    if (token) config.headers.Authorization = `Bearer ${token}`;
  },
  onError(err, config) {
    console.error(`[HTTP ${err.status}] ${config.method} ${err.url}`, err.body);
  },
});

createApp(App).use(http).mount('#app');

// Inside any @nulweld/web component:
function OrdersList() {
  const client = inject(HTTP_TOKEN);
  const load = () => client.get('/orders', { query: { page: 1, status: 'draft' } });
}
```

- Plain object/array bodies are automatically `JSON.stringify`-ed with `Content-Type: application/json`.
- `FormData`, `Blob`, `URLSearchParams`, `ArrayBuffer`, typed arrays, streams, and strings pass through untouched.
- `204 No Content` and empty responses return `null`.
- Passing `{ 'X-Client': undefined }` in per-request `headers` removes a default header for that single request.

---

### 2. Typed Full-Stack RPC Client (`createTypedClient<Routes>` & `InferRoutes`)

`createTypedClient` supports **three** ergonomic patterns, all with zero backend runtime code shipped to the browser:

#### Pattern A — Explicit Typed Route Map (Recommended for SPAs)

```ts
import { createTypedClient, TYPED_HTTP_TOKEN, HttpError } from '@nulweld/http';
import type { InferRoutes } from '@nulweld/http'; // or from '@nulweld/server'

// Define (or import via `import type`) your route contracts
export interface AppRoutes {
  orders: {
    list: {
      method: 'GET';
      path: '/api/orders';
      query?: { page?: number; pageSize?: number; status?: string };
      response: { items: OrderDto[]; total: number; page: number; pageSize: number };
    };
    getOne: {
      method: 'GET';
      path: '/api/orders/:id';
      params: { id: string };
      response: OrderDto;
    };
    create: {
      method: 'POST';
      path: '/api/orders';
      body: { orderNumber: string; customerId: string; currency: 'EUR' | 'USD' };
      response: OrderDto;
    };
    remove: {
      method: 'DELETE';
      path: '/api/orders/:id';
      params: { id: string };
      response: { deleted: true; id: string };
    };
  };
}

let activeToken: string | null = null;

export const api = createTypedClient<AppRoutes>({
  baseUrl: '',
  // Supports shorthand `'METHOD /path'`, `{ method, path }`, or nested `{ prefix, routes }`
  routes: {
    orders: {
      list: 'GET /api/orders',
      getOne: 'GET /api/orders/:id',
      create: 'POST /api/orders',
      remove: 'DELETE /api/orders/:id',
    },
  },
  timeoutMs: 15_000,
  onRequest(config) {
    if (activeToken && !config.headers.Authorization) {
      config.headers.Authorization = `Bearer ${activeToken}`;
    }
    return config;
  },
});

// Full compile-time checking of params, query, body, and return type!
const { items, total } = await api.orders.list({ query: { page: 1, pageSize: 20 } });
const order = await api.orders.getOne({ params: { id: items[0].id } });
```

#### Pattern B — Directly from a Live `@nulweld/server` Route Manifest

```ts
// Works with app.getRouteManifest() or fetched /__devtools/api/manifest.json
const client = createTypedClient({
  baseUrl: 'http://127.0.0.1:4000',
  manifest: app.getRouteManifest(),
});
```

#### Pattern C — `InferRoutes<typeof OrdersController>` / `InferRoutes<typeof AppModule>`

Use `import type` to derive client contracts straight from `@nulweld/server` controllers or modules without bundling any server code into the browser:

```ts
import { createTypedClient, type InferRoutes } from '@nulweld/http';
import type { OrdersController } from '../server/orders.module.ts';

type OrdersApi = { orders: InferRoutes<typeof OrdersController> };

const api = createTypedClient<OrdersApi>({
  baseUrl: '/api/orders',
  routes: {
    orders: {
      list: 'GET /',
      getOne: 'GET /:id',
      create: 'POST /',
    },
  },
});
```

Install the typed client as a `@nulweld/web` plugin with `app.use(api)` and consume it anywhere via `inject<TypedHttpClient<AppRoutes>>(TYPED_HTTP_TOKEN)`.

---

### 3. Safe `:param` Path Interpolation & RFC 9457 `HttpError`

- **`interpolatePath(template, params?, method?)`:** Safely URL-encodes required `:param`, optional `:param?`, and `*wildcard` segments via `encodeURIComponent`, throwing immediately if a required path parameter is missing (prevents accidental `/orders/undefined` calls).
- **`HttpError`:** Every non-2xx response, network failure (`status: 0`), or timeout (`status: 408`) rejects with an `HttpError` instance carrying `.status`, `.statusText`, `.body`, `.url`, and `.cause`. When `@nulweld/server` returns RFC 9457 `application/problem+json`, `HttpError` automatically extracts `body.detail` / `body.title` into `err.message`:

```ts
try {
  await api.orders.create({ body: payload });
} catch (err) {
  if (err instanceof HttpError) {
    console.error(`HTTP ${err.status}:`, err.body?.detail ?? err.message);
    if (err.status === 400 && Array.isArray(err.body?.issues)) {
      // Field-level RFC 9457 validation issues from @nulweld/server
      for (const issue of err.body.issues) {
        console.error(issue.path.join('.'), issue.message);
      }
    }
  }
}
```

> **Promise Safety Gotcha:** `createTypedClient()` returns a `Proxy` that explicitly returns `undefined` for `then`, `catch`, `finally`, `toJSON`, and `__proto__`, so returning a typed client from an `async` function never accidentally triggers thenable unwrapping.
