# Nulweld Full-Stack Demo (`demo-fullstack/`)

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
node packages/cli/nulweld.mjs dev demo-fullstack/web --api demo-fullstack/server/main.ts --port 3000 --api-port 4000
```

- Compiles `demo-fullstack/web/app.tsx` and `styles.scss` on the fly in memory.
- Launches and watches `demo-fullstack/server/main.ts` on port `4000` (syncing SQLite schema and running the idempotent demo seeder automatically).
- Proxies `/api/*`, `/__devtools/*`, `/admin/*`, `/health/*`, and WebSocket upgrades (`/ws/*`) seamlessly from `http://127.0.0.1:3000` to the backend.

### Running the Backend Standalone

```bash
node packages/cli/nulweld.mjs server demo-fullstack/server/main.ts --watch --port 4000
```

Environment variables supported by `main.ts` / `app.module.ts`:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `4000` | Backend HTTP/WS listen port. |
| `HOST` | `127.0.0.1` | Backend bind address. |
| `DATABASE_PATH` | `demo-fullstack/data/nulweld-demo.sqlite` | SQLite file path (WAL mode) or `:memory:`. |
| `JWT_SECRET` | Dev fallback (min 16 chars) | HS256 JWT signing secret. |

---

## Live URLs

Accessible through the frontend proxy (`http://127.0.0.1:3000`) or directly on the backend (`http://127.0.0.1:4000`):

| Path | Description |
| --- | --- |
| `/` | Nulweld Fluent Light/Dark Orders SPA (`http://127.0.0.1:3000/`) with persona quick-login, KPI summary, live Orders CRUD, Customers directory, and Live Event Stream. |
| `/__devtools` | `@nulweld/devtools` Fluent API Explorer, ORM Entity & Relation Graph, and DI Module Inspector (manifest at `/__devtools/api/manifest.json`). |
| `/admin` | `@nulweld/admin` RBAC-protected Admin Panel (Orders, Customers, Users with `passwordHash` hidden + custom `confirm-order` row action + `onAudit` logging). |
| `/health/ready` | Readiness probe including live `@nulweld/orm` SQLite `database` ping (liveness at `/health/live`). |
| `/ws/orders` | RFC 6455 WebSocket gateway pushing live `order.created`, `order.confirmed`, `order.deleted`, and `order.restored` frames to the `orders` room (auth via `Authorization: Bearer` or `?token=<jwt>`). |
| `/api/orders/stream` | Server-Sent Events (SSE) stream delivering the same real-time order lifecycle events. |

### REST API Endpoints

- **Auth:** `POST /api/auth/login`, `GET /api/auth/me`, `GET /api/auth/personas`
- **Customers:** `GET /api/customers`, `GET /api/customers/:id`, `POST /api/customers`
- **Orders:** `GET /api/orders`, `GET /api/orders/:id`, `POST /api/orders`, `POST /api/orders/:id/confirm` (version-checked optimistic locking → `409 Conflict` on stale version), `DELETE /api/orders/:id` (soft-delete), `POST /api/orders/:id/restore`

---

## Seeded Demo Credentials & Data

`demo-fullstack/server/seed.ts` idempotently seeds 2 users (hashed with `PasswordService` `crypto.scrypt`), 3 B2B customers (`Nordic Precision GmbH`, `Helios Photonics AG`, `Adriatic Marine Systems`), and 3 orders with line items (`ORD-2026-1001`, `ORD-2026-1002`, `ORD-2026-1003`):

| Persona | Email | Password | Role | Access Level |
| --- | --- | --- | --- | --- |
| **Admin** (`Elena Lindqvist`) | `admin@nulweld.dev` | `Admin123!` | `ADMIN` | Full read/write/confirm/delete across Orders, Customers, and Admin Panel (`confirm-order` action, user management) |
| **Viewer** (`Marcus Weber`) | `viewer@nulweld.dev` | `Viewer123!` | `VIEWER` | Read-only API & Admin access (`orders.read`, `customers.read`, `admin.access`, `admin.*.read`); write/confirm/delete requests return `403 Forbidden` |

---

## Architecture Map

### Backend (`demo-fullstack/server/`)

Zero-compile erasable TypeScript running directly under Node 24:

| File | Responsibility |
| --- | --- |
| [`server/main.ts`](./server/main.ts) | Process entrypoint (`startFullstackServer()`), binds `HOST`/`PORT`, logs startup URLs and demo credentials. |
| [`server/app.module.ts`](./server/app.module.ts) | Root `AppModule` & `createFullstackApp(opts?)` factory wiring `ConfigModule`, `OrmModule`, `AuthModule`, `HealthModule` (`DatabaseHealthRegistrar`), `DemoAuthModule`, `CustomersModule`, `OrdersModule`, `DevToolsModule`, `AdminModule`, `securityHeaders()`, and `cors()`. Supports `{ database: ':memory:' }` for isolated tests. |
| [`server/db.config.ts`](./server/db.config.ts) | Pure SQLite path resolution (`DEFAULT_SQLITE_PATH`), `createDbOptions()`, and `createDemoDataSource()` for `db:*` CLI commands. |
| [`server/entities.ts`](./server/entities.ts) | `UserEntity` (`passwordHash` with `.select(false)`), `CustomerEntity`, `OrderEntity` (`col.version()` optimistic locking, `col.deletedAt()` soft-delete, `manyToOne` customer, `oneToMany` items), and `OrderItemEntity`. |
| [`server/seed.ts`](./server/seed.ts) | Idempotent `seedDemoDatabase()` and `demoSeeder` using `PasswordService` (`scrypt`) and transactional order/item seeding. |
| [`server/auth.module.ts`](./server/auth.module.ts) | `AuthService`, `AdminAuthGuard` (mandatory `AdminModule` guard checking JWT + `admin.access`), `DemoAuthController`, and `DemoAuthModule`. |
| [`server/customers.module.ts`](./server/customers.module.ts) | `CustomersService` (customer directory + order volume stats), `CustomersController`, and `CustomersModule`. |
| [`server/orders.module.ts`](./server/orders.module.ts) | `OrdersService` (transactional order + items creation, optimistic-lock `confirm`, soft-delete & restore, `EventBus` event emission), `OrdersController` (`RequirePermissions` RBAC), and `OrdersModule`. |
| [`server/orders.gateway.ts`](./server/orders.gateway.ts) | `RealtimeAuthGuard`, `OrdersRealtimeHub` (subscribes to `EventBus` `'orders.changed'`), `OrdersGateway` (`/ws/orders`), and `OrdersStreamController` (`GET /api/orders/stream`). |

### Frontend (`demo-fullstack/web/`)

Zero-bundler native `.tsx` + `.scss` SPA styled purely with `@nulweld/styles` Fluent Light/Dark tokens:

| File | Responsibility |
| --- | --- |
| [`web/index.html`](./web/index.html) | Browser import map (`@nulweld/web`, `@nulweld/router`, `@nulweld/i18n`, `@nulweld/http`, `@nulweld/schema`, `@nulweld/ui`, `@nulweld/styles/`), loads `styles.scss` and `app.tsx`. |
| [`web/api.ts`](./web/api.ts) | `@nulweld/http` `createTypedClient<FullstackApiContracts>()`, `@nulweld/schema` `CreateOrderFormSchema` client-side validation, RFC 9457 error extraction, and `connectOrdersRealtime()` managing both `WebSocket` (`/ws/orders`) and `EventSource` (`/api/orders/stream`). |
| [`web/app.tsx`](./web/app.tsx) | Fluent Light/Dark Nulweld SPA (`@Component` Class Component with `@Signal`, `@Computed`, `inject(THEME_TOKEN / DIALOG_TOKEN / TOAST_TOKEN)`, `RcLayout`, `RcCard`, `RcTable`, `RcBadge`, `RcButton`, `RcField`, `RcInput`, `RcSelect`, `RcToggle`) with Admin/Viewer persona switcher, KPI cards, Create Order dialog, soft-delete trash toggle, Customers card, live WS/SSE event log, and links to `/__devtools` & `/admin`. |
| [`web/styles.scss`](./web/styles.scss) | Modular SCSS using `$variables`, `@mixin`/`@include`, `&` nesting, and `@nulweld/styles` CSS custom properties (`var(--...)`). |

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
- `/health/ready` (`200 OK`) and clean `compileTsx` / `compileScss` compilation of `demo-fullstack/web/`

Run all workspace tests and the zero-dependency / runtime-boundary audit:

```bash
npm test
npm run audit
```

---

## Production Build

Build both the isolated content-hashed static frontend (`dist/client/`) and ahead-of-time compiled backend (`dist/server/`) in a single command:

```bash
# In-repo (zero install):
node packages/cli/nulweld.mjs build demo-fullstack/web --api demo-fullstack/server/main.ts --out dist

# Or with @nulweld/cli installed (`nulweld` binary):
npx nulweld build demo-fullstack/web --api demo-fullstack/server/main.ts --out dist
```

This compiles `.tsx`/`.ts`/`.scss` frontend assets into content-hashed `.js`/`.css` files under `dist/client/` with rewritten import maps and compiles `demo-fullstack/server/*.ts` into plain ESM under `dist/server/` so production starts cleanly on a single port with:

```bash
NODE_ENV=production PORT=4000 JWT_SECRET="<strong-secret>" node dist/server/main.js
```

---

## Further Reading

- [Getting Started](../docs/GETTING_STARTED.md)
- [Server Guide](../docs/SERVER_GUIDE.md)
- [ORM Guide](../docs/ORM_GUIDE.md)
- [DevTools & Admin Guide](../docs/DEVTOOLS_AND_ADMIN.md)
- [CLI & Deployment Guide](../docs/CLI_AND_DEPLOYMENT.md)
