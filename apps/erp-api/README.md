# Nulweld Full-Stack ERP Showcase (`apps/erp-web` + `apps/erp-api` + `libs/erp-shared`)

**Flagship zero-dependency full-stack ERP Orders Showcase built on Node.js 24 LTS + Nulweld — combining a native `.tsx`/`.scss` Fluent Light/Dark SPA, zero-compile TypeScript `@nulweld/server` backend, `@nulweld/orm` (`node:sqlite`), `@nulweld/schema`, `@nulweld/http` typed RPC, RFC 6455 WebSockets, SSE, `@nulweld/devtools`, and `@nulweld/admin`.**

**Zero `npm install` required** — clone and run immediately.

---

## Running Locally

From the repository root (`nulweld/`):

```bash
npm run start:fullstack
```

This runs:

```bash
node packages/cli/nulweld.mjs dev erp-web --port 4200 --api-port 3000
```

- Compiles `apps/erp-web/app.tsx`, `styles.scss`, and shared `libs/erp-shared/index.ts` (`@workspace/erp-shared`) on the fly in memory.
- Launches and watches `apps/erp-api/main.ts` (and `libs/erp-shared/`) on port `3000` (syncing SQLite schema and running the idempotent demo seeder automatically).
- Proxies `/api/*`, `/__devtools/*`, `/admin/*`, `/health/*`, and WebSocket upgrades (`/ws/*`) seamlessly from `http://127.0.0.1:4200` to the backend.

### Running the Backend Standalone

```bash
node packages/cli/nulweld.mjs server erp-api --watch --port 3000
```

Environment variables supported by `main.ts` / `app.module.ts`:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | Backend HTTP/WS listen port. |
| `HOST` | `127.0.0.1` | Backend bind address. |
| `DATABASE_PATH` | `apps/erp-api/data/nulweld-demo.sqlite` | SQLite file path (WAL mode) or `:memory:`. |
| `JWT_SECRET` | Dev fallback (min 16 chars) | HS256 JWT signing secret (strictly required, >= 32 chars in production posture). |
| `CORS_ORIGINS` | `""` (disabled in prod) | Comma-separated production CORS origin allowlist (`https://...`). |
| `PUBLIC_ORIGIN` | `""` | Public external origin behind a TLS-terminating reverse proxy for WS/SSE origin checks. |
| `ALLOWED_REALTIME_ORIGINS` | `""` | Additional comma-separated HTTP(S) origins allowed for `/ws/orders` and `/api/orders/stream`. |

---

## Live URLs

Accessible through the frontend proxy (`http://127.0.0.1:4200`) or directly on the backend (`http://127.0.0.1:3000`):

| Path | Description |
| --- | --- |
| `/` | Nulweld Fluent Light/Dark Orders SPA (`http://127.0.0.1:4200/`) with persona quick-login, KPI summary, live Orders CRUD, Customers directory, and Live Event Stream. |
| `/__devtools` | `@nulweld/devtools` Fluent API Explorer, ORM Entity & Relation Graph, and DI Module Inspector (manifest at `/__devtools/api/manifest.json`). |
| `/admin` | `@nulweld/admin` RBAC-protected Admin Panel (Orders, Customers, Users with `passwordHash` hidden + custom `confirm-order` row action + `onAudit` logging). |
| `/health/ready` | Readiness probe including live `@nulweld/orm` SQLite `database` ping (liveness at `/health/live`). |
| `/ws/orders` | RFC 6455 WebSocket gateway pushing live `order.created`, `order.updated`, `order.confirmed`, `order.deleted`, and `order.restored` frames to the `orders` room (auth via `Authorization: Bearer <jwt>` or a single-use `?ticket=<opaque>` issued by `POST /api/orders/realtime-ticket`; raw `?token=<jwt>` query strings are rejected). |
| `/api/orders/stream` | Server-Sent Events (SSE) stream delivering the same real-time order lifecycle events (auth via `Authorization: Bearer <jwt>` or a single-use `?ticket=<opaque>` issued by `POST /api/orders/realtime-ticket`). |

### REST API Endpoints

- **Auth:** `POST /api/auth/login`, `POST /api/auth/demo-login` (non-production only), `GET /api/auth/me`, `GET /api/auth/personas`
- **Customers:** `GET /api/customers`, `GET /api/customers/:id`, `POST /api/customers`
- **Orders:** `GET /api/orders`, `GET /api/orders/:id`, `POST /api/orders`, `PATCH /api/orders/:id` (optional `version` optimistic concurrency), `POST /api/orders/:id/confirm` (version-checked optimistic locking → `409 Conflict` on stale version), `DELETE /api/orders/:id` (soft-delete), `POST /api/orders/:id/restore`, `POST /api/orders/realtime-ticket`

---

## Seeded Demo Credentials & Data

`apps/erp-api/seed.ts` idempotently seeds 2 users (hashed with `PasswordService` `crypto.scrypt`), 3 B2B customers (`Nordic Precision GmbH`, `Helios Photonics AG`, `Adriatic Marine Systems`), and 3 orders with line items (`ORD-2026-1001`, `ORD-2026-1002`, `ORD-2026-1003`):

| Persona | Email | Password | Role | Access Level |
| --- | --- | --- | --- | --- |
| **Admin** (`Elena Lindqvist`) | `admin@nulweld.dev` | `Admin123!` | `ADMIN` | Full read/write/confirm/delete across Orders, Customers, and Admin Panel (`confirm-order` action, user management) |
| **Viewer** (`Marcus Weber`) | `viewer@nulweld.dev` | `Viewer123!` | `VIEWER` | Read-only API & Admin access (`orders.read`, `customers.read`, `admin.access`, `admin.*.read`); write/confirm/delete requests return `403 Forbidden` |

---

## Architecture Map

### Backend (`apps/erp-api/`)

Zero-compile / decorator-enabled TypeScript running directly under Node 24:

| File | Responsibility |
| --- | --- |
| [`main.ts`](./main.ts) | Process entrypoint (`startFullstackServer()`), binds `HOST`/`PORT`, logs startup URLs and demo credentials. |
| [`app.module.ts`](./app.module.ts) | Root `AppModule` & `createFullstackApp(opts?)` factory wiring `ConfigModule`, `OrmModule`, `AuthModule`, `HealthModule` (`DatabaseHealthRegistrar`), `DemoAuthModule`, `CustomersModule`, `OrdersModule`, `DevToolsModule`, `AdminModule`, `securityHeaders()`, and `cors()`. Supports `{ database: ':memory:' }` for isolated tests. |
| [`db.config.ts`](./db.config.ts) | Pure SQLite path resolution (`DEFAULT_SQLITE_PATH`), `createDbOptions()`, and `createDemoDataSource()` for `db:*` CLI commands. |
| [`entities.ts`](./entities.ts) | `UserEntity` (`passwordHash` with `.select(false)`), `CustomerEntity`, `OrderEntity` (`col.version()` optimistic locking, `col.deletedAt()` soft-delete, `manyToOne` customer, `oneToMany` items), and `OrderItemEntity`. |
| [`seed.ts`](./seed.ts) | Idempotent `seedDemoDatabase()` and `demoSeeder` using `PasswordService` (`scrypt`) and transactional order/item seeding. |
| [`auth.module.ts`](./auth.module.ts) | `AuthService`, `AdminAuthGuard` (mandatory `AdminModule` guard checking JWT + `admin.access`), `DemoAuthController`, and `DemoAuthModule`. |
| [`customers.module.ts`](./customers.module.ts) | `CustomersService` (customer directory + order volume stats), `CustomersController`, and `CustomersModule`. |
| [`orders.module.ts`](./orders.module.ts) | `OrdersService` (transactional order + items creation, optimistic-lock `confirm`, soft-delete & restore, `EventBus` event emission), `OrdersController` (`RequirePermissions` RBAC), and `OrdersModule`. |
| [`orders.gateway.ts`](./orders.gateway.ts) | `RealtimeAuthGuard`, `OrdersRealtimeHub` (subscribes to `EventBus` `'orders.changed'`), `OrdersGateway` (`/ws/orders`), and `OrdersStreamController` (`GET /api/orders/stream`). |

### Frontend (`apps/erp-web/`) & Shared Library (`libs/erp-shared/`)

Zero-bundler native `.tsx` + `.scss` SPA styled purely with `@nulweld/styles` Fluent Light/Dark tokens, sharing DTOs, schemas, and domain contracts via `@workspace/erp-shared`:

| File | Responsibility |
| --- | --- |
| [`../../libs/erp-shared/index.ts`](../../libs/erp-shared/index.ts) | Shared isomorphic domain constants, `class-validator` DTOs, `@nulweld/schema` form/API schemas, and TypeScript contracts (`@workspace/erp-shared`). |
| [`../erp-web/index.html`](../erp-web/index.html) | Browser import map (`@nulweld/*` + auto-merged `@workspace/erp-shared`), loads `styles.scss` and `app.tsx`. |
| [`../erp-web/api.ts`](../erp-web/api.ts) | `@nulweld/http` `createTypedClient<FullstackApiContracts>()`, re-exports `@workspace/erp-shared`, RFC 9457 error extraction, and `connectOrdersRealtime()` managing both `WebSocket` (`/ws/orders`) and `EventSource` (`/api/orders/stream`). |
| [`../erp-web/app.tsx`](../erp-web/app.tsx) | Fluent Light/Dark Nulweld SPA (`@Component` Class Component with `@Signal`, `@Computed`, `inject(THEME_TOKEN / DIALOG_TOKEN / TOAST_TOKEN)`). |
| [`../erp-web/styles.scss`](../erp-web/styles.scss) | Modular SCSS using `$variables`, `@mixin`/`@include`, `&` nesting, and `@nulweld/styles` CSS custom properties (`var(--...)`). |

---

## E2E Tests & Purity Audit

Run the full-stack E2E integration test suite (boots `createFullstackApp({ database: ':memory:' })` with zero disk side effects):

```bash
node --test tests/fullstack/fullstack-demo.test.mjs
```

It verifies:
- Idempotent database seeding and `PasswordService` scrypt verification
- Auth & RBAC (`401` unauthenticated, `403` Viewer mutations)
- Full Order lifecycle (`201` create with relations, `confirm`, `409` optimistic lock conflict on stale version, soft-delete, restore)
- Live WebSocket broadcasts on `/ws/orders` and SSE delivery on `/api/orders/stream`
- `/__devtools` HTML & `/__devtools/api/manifest.json` (routes, ORM graph, DI graph)
- `/admin/api/meta`, `/admin/api/resources/users` (zero `passwordHash` leakage), custom `confirm-order` row action, and `onAudit` emission
- `/health/ready` (`200 OK`) and clean `compileTsx` / `compileScss` compilation of `apps/erp-web/`

Run all workspace tests and the zero-dependency / runtime-boundary audit:

```bash
npm test
npm run audit
```

---

## Production Build

Build both the isolated content-hashed static frontend (`dist/client/`) and ahead-of-time compiled backend (`dist/server/`) in a single command:

```bash
# Build full-stack production output into dist/apps/erp-api/{client,server}:
node packages/cli/nulweld.mjs build erp-api
```

This compiles `.tsx`/`.ts`/`.scss` frontend assets (and `@workspace/erp-shared`) into content-hashed `.js`/`.css` files under `dist/apps/erp-api/client/` with rewritten import maps and compiles `apps/erp-api/*.ts` into plain ESM under `dist/apps/erp-api/server/` so production starts cleanly on a single port with:

```bash
NODE_ENV=production PORT=3000 JWT_SECRET="<strong-secret>" node dist/apps/erp-api/server/main.js
```

---

## Further Reading

- [Getting Started](../../docs/GETTING_STARTED.md)
- [Server Guide](../../docs/SERVER_GUIDE.md)
- [ORM Guide](../../docs/ORM_GUIDE.md)
- [DevTools & Admin Guide](../../docs/DEVTOOLS_AND_ADMIN.md)
- [CLI & Deployment Guide](../../docs/CLI_AND_DEPLOYMENT.md)
