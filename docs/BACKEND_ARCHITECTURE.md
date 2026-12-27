# Nulweld Backend & ORM — Architecture & Implementation Specification

> **Historical Note:** This document is the **original architecture specification** for the Nulweld backend and ORM ecosystem. The repository has since migrated to the Nx-class `apps/` + `libs/` workspace layout: `demo-fullstack/` moved to `apps/erp-web/`, `apps/erp-api/`, and `libs/erp-shared/` (`@workspace/erp-shared`), and the monolithic CLI auditor moved to `packages/cli/lib/audit.mjs`. For current day-to-day usage, see [Getting Started](./GETTING_STARTED.md), [Server Guide](./SERVER_GUIDE.md), [ORM Guide](./ORM_GUIDE.md), and [CLI & Deployment Guide](./CLI_AND_DEPLOYMENT.md).

> **Status:** Original Architecture Specification (Aligned via Design Interview)  
> **Repository:** `nulweld` (`packages/*`)  
> **Runtime Baseline:** Node.js `>=24.0.0` LTS (strict)  
> **Dependency Policy:** **0 external dependencies** across all `@nulweld/*` packages (must pass `npm run audit`), with pluggable consumer adapter interfaces for external database pools and Standard Schema validators.

---

## 1. Executive Summary & Core Principles

This specification defines a full-stack, zero-dependency, NestJS-inspired backend framework and TypeORM-inspired ORM ecosystem built inside `nulweld`, taking full advantage of Node.js 24 LTS native capabilities while preserving `nulweld`'s strict zero-`node_modules` purity.

### Core Architectural Invariants

1. **Zero-Dependency Purity (`npm run audit` enforced):** Every package under `packages/` ships a publishable npm manifest with `dependencies: {}`, `devDependencies: {}`, zero install scripts, and `peerDependencies` limited exclusively to `@nulweld/*`. Zero `node_modules/` and zero external lockfiles exist in the repository.
2. **Node.js 24 LTS First-Class Platform:** Bumps `engines.node` to `>=24.0.0` so internals and apps directly use native erasable TypeScript execution, `using` / `await using` (`Symbol.dispose` / `Symbol.asyncDispose`), global `URLPattern`, `RegExp.escape`, `Error.isError`, `node:sqlite`, `AsyncLocalStorage`, `module.registerHooks`, `node:diagnostics_channel`, `process.loadEnvFile`, `node:crypto`, `node:http` / `node:http2`, and `node:net` / `node:tls`.
   - *Environment prerequisite:* The current local machine has Node `v22.21.1`. Upgrade/switch to Node `>=24.0.0` LTS before executing Node 24 syntax (`using`, global `URLPattern`) and tests.
3. **Dual Authoring Model (Zero-Compile Primary + Optional Zero-Dep Decorators):**
   - **Primary API:** 100% erasable TypeScript (`defineModule`, `defineController`, `defineService`, `defineEntity`, Angular-style `inject(Token)` inside class fields/factories) that runs directly under bare `node server.ts` with zero build step and full TypeScript type inference.
   - **Optional Decorator Layer:** A zero-dep TypeScript decorator & constructor-param-type compiler loaded via `module.registerHooks` (or lowered during `nulweld build`) that compiles `@Module`, `@Controller`, `@Get/@Post/...`, `@Injectable`, `@Entity`, `@Column`, `@ManyToOne`, and `constructor(private readonly svc: OrdersService)` straight into the exact same internal metadata registry.
4. **Nulweld-Native Developer & Admin Experience (No Generic Swagger):**
   - `@nulweld/devtools` renders a Fluent Light/Dark **Nulweld UI API Explorer**, **ORM Entity/Relation Graph**, and **DI Module Inspector** directly from `@nulweld/schema`, `@nulweld/server`, and `@nulweld/orm` metadata.
   - `@nulweld/admin` provides an opt-in, RBAC-protected, extendable **Admin Database Panel** built with `@nulweld/components` and `@nulweld/styles`.
5. **Security by Default:** Parameterized SQL everywhere (including an auto-parameterized `sql` tagged template), prototype-pollution key rejection, strict body/header limits, mandatory `authGuard` + explicit entity opt-in on `@nulweld/admin`, production safety guards on `synchronize` and `@nulweld/devtools`, and zero `eval` / `new Function` in compilers.

---

## 2. Package Topology & Dependency Graph

```mermaid
flowchart TB
    subgraph Shared["Isomorphic (Browser + Node 24)"]
        SCHEMA["@nulweld/schema<br/>packages/schema/"]
        WEB["@nulweld/web<br/>packages/core/"]
        HTTP["@nulweld/http<br/>packages/http/"]
        UI["@nulweld/components + @nulweld/styles"]
    end

    subgraph Backend["Node 24 Server & Data"]
        ORM["@nulweld/orm<br/>packages/orm/"]
        SERVER["@nulweld/server<br/>packages/server/"]
    end

    subgraph Plugins["Opt-in Nulweld UI Backend Plugins"]
        DEVTOOLS["@nulweld/devtools<br/>packages/devtools/"]
        ADMIN["@nulweld/admin<br/>packages/admin/"]
    end

    CLI["@nulweld/cli<br/>packages/cli/"]

    ORM -. "optional entity.toSchema()" .-> SCHEMA
    SERVER --> SCHEMA
    SERVER -. "OrmModule peer" .-> ORM
    SERVER -. "SsrModule peer" .-> WEB
    HTTP -. "typed RPC client" .-> SCHEMA
    DEVTOOLS --> SERVER
    DEVTOOLS --> UI
    DEVTOOLS -. "Entity Graph" .-> ORM
    ADMIN --> SERVER
    ADMIN --> ORM
    ADMIN --> SCHEMA
    ADMIN --> UI
    CLI --> SERVER
    CLI --> ORM
```

### Package Directory Map

| Package | Path | Runtime | Purpose |
| --- | --- | --- | --- |
| `@nulweld/schema` | `packages/schema/` | Browser + Node 24 | Zero-dep fluent validation, coercion, `Infer<T>`, Standard Schema v1 (`~standard`), metadata introspection, JSON Schema export, typed `@nulweld/http` client contracts |
| `@nulweld/orm` | `packages/orm/` | Node 24 | Standalone TypeORM-like ORM: `DataSource`, `EntityManager`, `Repository<T>`, `QueryBuilder`, `sql` tag, `AsyncLocalStorage` transactions, relations, soft-deletes, `@Version`, subscribers, scopes, migrations, seeders, built-in zero-dep SQLite + PostgreSQL + MySQL drivers |
| `@nulweld/server` | `packages/server/` | Node 24 | NestJS-like DI & module kernel, `inject()`, `node:http`/`node:http2` + Web `Request`/`Response` + `app.fetch()`, Radix + `URLPattern` router, Guards/Interceptors/Pipes/Filters, `ConfigModule`, `AuthModule`, Security middleware, SSE, RFC 6455 WebSockets, `EventBus`, `SchedulerModule`, styled ANSI/JSON `Logger`, `OrmModule`, `StaticAssetsModule`/`SsrModule`, optional decorator compiler (`register.mjs`) |
| `@nulweld/devtools` | `packages/devtools/` | Node 24 + Browser UI | Opt-in `DevToolsModule` (`/__devtools`): Nulweld UI Fluent Light/Dark API Explorer (validated Try-It-Out, Auth, snippets), ORM Entity/Relation Graph, DI Module Inspector |
| `@nulweld/admin` | `packages/admin/` | Node 24 + Browser UI | Opt-in extendable `AdminModule` (`/admin`): explicit resource registration, mandatory `authGuard` + per-resource RBAC, CRUD UI, custom TSX field renderers, row/bulk actions, custom pages/widgets, hooks & audit callback |
| `@nulweld/cli` | `packages/cli/` | Node 24 | Extended with `server`, `db:generate`, `db:migrate`, `db:revert`, `db:status`, `db:seed`, full-stack `dev` watch + proxy, `build` decorator lowering |

### Packaging & Module Rules (Matching Existing `nulweld` Conventions)

- All library runtime source files inside `packages/*/` are pure ESM `.js` + JSDoc `@ts-check` + hand-crafted `.d.ts` declarations so they run directly in Node 24 and browsers with zero compilation.
- Intra-repo imports between official packages use relative paths (`../schema/index.js`, `../orm/index.js`, `../server/index.js`), rewritten to `@nulweld/*` automatically by `nulweld add` and configured via `package.json` `exports` + `tsconfig.json` `paths` + `nulweld.json` `imports` (for browser-consumed `@nulweld/schema`, `@nulweld/devtools` client, and `@nulweld/admin` client).
- Root `package.json` `engines.node` and all `packages/*/package.json` `engines.node` are bumped to `>=24.0.0`.
- `packages/cli/nulweld.mjs` (`auditProject`) recognizes Node-only backend `.js` files inside `packages/{orm,server,devtools,admin}/` (allowing `node:*` built-in imports there, while keeping browser-only packages strict against `node:*` imports).

---

## 3. Node.js 24 LTS Feature Map

| Node 24 Native Feature | Where Used | Benefit |
| --- | --- | --- |
| **Native TypeScript Type Stripping** (`node server.ts`) | All app code in `demo-fullstack/` and consumer apps | Run `.ts` servers directly with zero build step |
| **Explicit Resource Management (`using` / `await using`, `Symbol.asyncDispose`)** | `ResolveServerApp`, `DataSource`, `TransactionHandle`, `DbConnection`, `TestClient` | Deterministic cleanup & automatic transaction rollback on throw/early return |
| **Global `URLPattern`** | `@nulweld/server` regex/constrained routes & middleware path matching | Standards-based route pattern matching without external regex libraries |
| **`RegExp.escape`** | `@nulweld/server` router & `@nulweld/orm` identifier/pattern helpers | Safe dynamic regex construction |
| **`Error.isError`** | `@nulweld/server` Exception Filters & Logger | Cross-realm reliable error detection |
| **`node:sqlite` (`DatabaseSync`)** | `@nulweld/orm` `SqliteDriver` | Zero-setup persistent & `:memory:` SQLite out of the box |
| **`AsyncLocalStorage`** | `@nulweld/server` `RequestContext` + `Logger` + `EventBus`; `@nulweld/orm` ambient transactions & tenant scopes | Zero request-scope DI contagion, automatic transaction propagation, automatic `requestId`/`tenantId` context |
| **`module.registerHooks`** | `@nulweld/server/register` optional decorator compiler | Synchronous ESM transform hook for `@Module`/`@Controller`/`@Entity` without external bundlers |
| **`node:diagnostics_channel`** | `nulweld:http:request`, `nulweld:orm:query`, `nulweld:di:resolve`, `nulweld:ws:message` | Zero-overhead, zero-coupling APM/OpenTelemetry observability |
| **`process.loadEnvFile()`** | `@nulweld/server` `ConfigModule` | Native `.env` loading without `dotenv` |
| **`node:crypto`** | `AuthModule` (HS256/RS256/Ed25519 JWT, `scrypt`, `timingSafeEqual`, `randomUUID`), PG `SCRAM-SHA-256`, MySQL SHA-256/RSA auth, RFC 6455 WS accept hash | Full cryptographic security with zero deps |
| **`node:net` / `node:tls`** | `@nulweld/orm` `PostgresDriver` & `MysqlDriver` | Zero-dep native wire-protocol clients with TLS & connection pooling |
| **`node:http` / `node:http2`** | `@nulweld/server` `NodeHttpAdapter` & `NodeHttp2Adapter` | High-throughput HTTP/1.1, HTTP/2, SSE, and RFC 6455 `upgrade` WebSockets |
| **`node:test` + `node:assert`** | Entire test suite + `@nulweld/server/testing` `createTestingModule()` | Fast, parallel, zero-dep unit & socketless integration tests |

---

## 4. Authoring Model: Native Zero-Compile Core + Optional Decorator Compiler

### 4.1 Primary API (Zero-Compile Native Node 24 TypeScript)

Runs directly via `node server.ts` with zero custom loader and 100% inferred TypeScript types:

```ts
// orders/order.entity.ts
import { defineEntity, col, index, type InferEntity } from '@nulweld/orm';
import { CustomerEntity } from '../customers/customer.entity.ts';
import { OrderItemEntity } from './order-item.entity.ts';

export const OrderEntity = defineEntity({
  name: 'Order',
  table: 'orders',
  columns: {
    id: col.uuid().primaryKey().generated('uuidv7'),
    tenantId: col.uuid().notNull(),
    orderNumber: col.varchar(64).notNull(),
    status: col.enum(['draft', 'confirmed', 'shipped', 'cancelled'] as const).default('draft'),
    totalAmount: col.decimal(12, 2).default('0.00'),
    notes: col.text().nullable(),
    version: col.version(),
    createdAt: col.createdAt(),
    updatedAt: col.updatedAt(),
    deletedAt: col.deletedAt(),
  },
  relations: (r) => ({
    customer: r.manyToOne(() => CustomerEntity, { foreignKey: 'customerId', onDelete: 'RESTRICT' }),
    items: r.oneToMany(() => OrderItemEntity, { mappedBy: 'order', cascade: ['insert', 'update'] }),
  }),
  indexes: () => [
    index('idx_orders_tenant_status', ['tenantId', 'status']),
    index('uq_orders_tenant_number', ['tenantId', 'orderNumber'], { unique: true }),
  ],
});

export type Order = InferEntity<typeof OrderEntity>;
```

```ts
// orders/orders.service.ts
import { inject, Injectable, Logger, NotFoundException } from '@nulweld/server';
import { DataSource, getRepositoryToken, eq } from '@nulweld/orm';
import { OrderEntity } from './order.entity.ts';

export class OrdersService {
  private readonly ordersRepo = inject(getRepositoryToken(OrderEntity));
  private readonly dataSource = inject(DataSource);
  private readonly logger = inject(Logger).child('OrdersService');

  async list(page = 1, pageSize = 20) {
    const [items, total] = await this.ordersRepo.findAndCount({
      relations: { customer: true, items: true },
      order: { createdAt: 'DESC' },
      take: pageSize,
      skip: (page - 1) * pageSize,
    });
    return { items, total, page, pageSize };
  }

  async create(dto: { orderNumber: string; customerId: string; notes?: string }) {
    return this.dataSource.transaction(async () => {
      // Ambient AsyncLocalStorage transaction binds every nested repo call automatically
      const order = await this.ordersRepo.save({
        orderNumber: dto.orderNumber,
        customerId: dto.customerId,
        notes: dto.notes ?? null,
      });
      this.logger.info('Order created', { orderId: order.id });
      return order;
    });
  }

  async findById(id: string) {
    const order = await this.ordersRepo.findOne({ where: { id: eq(id) }, relations: { items: true } });
    if (!order) throw new NotFoundException(`Order ${id} not found`);
    return order;
  }
}
```

```ts
// orders/orders.controller.ts
import { defineController, route, inject, AuthGuard, RequirePermissions } from '@nulweld/server';
import { s } from '@nulweld/schema';
import { OrdersService } from './orders.service.ts';
import { OrderEntity } from './order.entity.ts';

const CreateOrderSchema = OrderEntity.toSchema()
  .pick(['orderNumber', 'notes'])
  .extend({ customerId: s.string().uuid() });

const ListOrdersQuery = s.object({
  page: s.coerce.number().int().min(1).default(1),
  pageSize: s.coerce.number().int().min(1).max(100).default(20),
});

export const OrdersController = defineController('/api/orders', {
  tags: ['Orders'],
  guards: [AuthGuard],
  setup() {
    const service = inject(OrdersService);

    return {
      list: route.get('/', {
        summary: 'List orders',
        query: ListOrdersQuery,
        guards: [RequirePermissions('orders.read')],
        handler: ({ query }) => service.list(query.page, query.pageSize),
      }),

      getOne: route.get('/:id', {
        summary: 'Get order by ID',
        params: s.object({ id: s.string().uuid() }),
        guards: [RequirePermissions('orders.read')],
        handler: ({ params }) => service.findById(params.id),
      }),

      create: route.post('/', {
        summary: 'Create order',
        status: 201,
        body: CreateOrderSchema,
        guards: [RequirePermissions('orders.write')],
        handler: ({ body }) => service.create(body),
      }),
    };
  },
});
```

```ts
// orders/orders.module.ts
import { defineModule, OrmModule } from '@nulweld/server';
import { OrderEntity } from './order.entity.ts';
import { OrderItemEntity } from './order-item.entity.ts';
import { OrdersService } from './orders.service.ts';
import { OrdersController } from './orders.controller.ts';

export const OrdersModule = defineModule({
  name: 'OrdersModule',
  imports: [OrmModule.forFeature([OrderEntity, OrderItemEntity])],
  controllers: [OrdersController],
  providers: [OrdersService],
  exports: [OrdersService],
});
```

### 4.2 Optional Zero-Dep Decorator Compiler (`@nulweld/server/register`)

Developers who prefer classic NestJS/TypeORM class decorators run with `node --import @nulweld/server/register server.ts` (or automatically via `nulweld server` / `nulweld build`):

```ts
@Controller('/api/orders')
@UseGuards(AuthGuard)
export class OrdersController {
  constructor(private readonly ordersService: OrdersService) {}

  @Get('/:id')
  @RequirePermissions('orders.read')
  findOne(@Param('id', UuidPipe) id: string) {
    return this.ordersService.findById(id);
  }
}
```

#### Compiler Design (`packages/server/decorator-compiler.mjs`)

Reuses the same zero-dependency, zero-`eval` recursive-descent lexer discipline as `packages/cli/tsx-compiler.mjs`:

1. **Fast-path bailout:** If source contains no `@` outside comments/strings, return unmodified (zero overhead on native files).
2. **AST-lite Class & Decorator Lowering:**
   - Parses `@Decorator(args)` attached to classes, class methods, class fields, and method/constructor parameters.
   - Extracts **constructor parameter types & parameter property modifiers** (`constructor(private readonly svc: OrdersService)`):
     - Emits `this.svc = svc;` at the top of the constructor body (after `super(...)` if extending).
     - Emits static `static __nulweldParamTypes = [OrdersService];` for class-typed constructor params (excluding TS primitives / `import type` bindings, preserving explicit `@Inject(TOKEN)` overrides).
     - Automatically rewrites `import type { OrdersService }`? No — warns clearly if a runtime constructor token was imported with `import type`, matching NestJS/esbuild ergonomics.
   - Lowers class/method/field/param decorators into deterministic runtime registration calls (`__applyClassDecorators`, `__applyMemberDecorators`, `__applyParamDecorators`) targeting the **exact same internal metadata symbols** (`MODULE_META`, `CONTROLLER_META`, `ROUTE_META`, `ENTITY_META`, `INJECT_META`) used by `defineModule`, `defineController`, and `defineEntity`.
3. **Node 24 Hook (`packages/server/register.mjs`):** Registers a synchronous `module.registerHooks({ load })` hook that runs `compileDecorators(source, filename)` followed by `stripTypeScriptTypes(code, { mode: 'strip', sourceUrl })` for `.ts`/`.mts` files.
4. **Production Build (`nulweld build`):** Lowers decorators ahead of time into plain `.js` so production containers start with zero runtime transform overhead.

---

## 5. `@nulweld/schema` Specification (`packages/schema/`)

Isomorphic (runs identically in browser and Node 24) zero-dependency runtime schema validation, type coercion, introspection, and full-stack contract layer.

### 5.1 Core Schema Primitives

- **Primitives:** `s.string()`, `s.number()`, `s.bigint()`, `s.boolean()`, `s.date()`, `s.literal(v)`, `s.enum(values)`, `s.unknown()`, `s.any()`, `s.void()`.
- **String refinements:** `.min(n)`, `.max(n)`, `.length(n)`, `.email()`, `.uuid()`, `.url()`, `.regex(re)`, `.trim()`, `.toLowerCase()`, `.toUpperCase()`, `.startsWith()`, `.endsWith()`, `.isoDateTime()`.
- **Number refinements:** `.int()`, `.min(n)`, `.max(n)`, `.positive()`, `.nonnegative()`, `.finite()`, `.multipleOf(n)`.
- **Coercion namespace (`s.coerce`):** `s.coerce.number()`, `s.coerce.boolean()`, `s.coerce.date()`, `s.coerce.string()` — essential for HTTP query strings & URL params.
- **Composites:**
  - `s.object(shape)` with `.strict()`, `.strip()` (default — drops unknown keys safely!), `.passthrough()`, `.partial()`, `.required()`, `.pick(keys)`, `.omit(keys)`, `.extend(shape)`, `.merge(other)`.
  - `s.array(item)` (`.min()`, `.max()`, `.nonempty()`), `s.tuple([...])`, `s.record(key, val)`, `s.union([...])`, `s.discriminatedUnion(key, [...])`, `s.intersection(a, b)`.
- **Modifiers & Pipes:** `.optional()`, `.nullable()`, `.nullish()`, `.default(valOrFn)`, `.transform(fn)`, `.refine(pred, msg)`, `.superRefine(fn)`, `.describe(text)`, `.meta(obj)`, `.example(val)`.
- **Parsing API:** `schema.parse(input)` (throws `SchemaValidationError` with structured `{ path, code, message }[]` issues) and `schema.safeParse(input)` (`{ ok: true, data } | { ok: false, issues }`).
- **TypeScript Inference:** `type T = Infer<typeof MySchema>` and `type TIn = InferInput<typeof MySchema>`.

### 5.2 Standard Schema v1 (`~standard`) Interoperability

Every `@nulweld/schema` instance exposes the tiny Standard Schema v1 property (`'~standard': { version: 1, vendor: '@nulweld/schema', validate(value) }`). Likewise, `@nulweld/server`'s `ValidationPipe` accepts ANY Standard Schema v1 object — so consumer apps can seamlessly pass `@nulweld/schema`, Zod, Valibot, or ArkType without adapter boilerplate.

### 5.3 Introspection Metadata & End-to-End Typed `@nulweld/http` Client

- **`schema.describeSchema()` / `schema.toJsonSchema()`:** Emits a rich, serializable descriptor tree (kind, constraints, defaults, description, examples, enum options, nested fields, nullable/optional flags) consumed directly by:
  - `@nulweld/devtools` (to render Fluent form inputs, validation hints, and request payloads).
  - `@nulweld/admin` (to render typed create/edit forms and filter widgets).
- **Typed Full-Stack RPC Client (`packages/http/` integration):**
  - Export `type AppRoutes = InferRoutes<typeof AppModule>` (a pure TypeScript type import — zero runtime backend code bundled into the browser!).
  - On the frontend:
    ```ts
    import { createTypedClient } from '@nulweld/http';
    import type { AppRoutes } from '../server/app.module.ts';

    const api = createTypedClient<AppRoutes>({ baseUrl: '/api' });
    // Fully typed params, query, body, and return type!
    const { items, total } = await api.orders.list({ query: { page: 1 } });
    const created = await api.orders.create({ body: { orderNumber: 'ORD-101', customerId: '...' } });
    ```

---

## 6. `@nulweld/orm` Specification (`packages/orm/`)

Standalone, zero-dependency, TypeORM-inspired Data Mapper ORM for Node 24.

### 6.1 Database Driver & SQL Dialect Architecture

```
DataSource
 ├── SqlDialect (identifier quoting, param placeholder style, DDL types, upsert/returning syntax, pagination)
 │    ├── SqliteDialect   ("ident", ?1/?,  RETURNING, AUTOINCREMENT/TEXT UUID)
 │    ├── PostgresDialect ("ident", $1..$n, RETURNING, SERIAL/UUID/JSONB/TIMESTAMPTZ)
 │    └── MysqlDialect    (`ident`, ?,     insertId/select-back, AUTO_INCREMENT/CHAR(36)/JSON/DATETIME(3))
 └── DatabaseDriver (connect, close, query, execute, acquireConnection, releaseConnection, begin/commit/rollback/savepoint)
      ├── SqliteDriver    (built-in node:sqlite DatabaseSync)
      ├── PostgresDriver  (built-in zero-dep PG v3 wire protocol over node:net/node:tls)
      ├── MysqlDriver     (built-in zero-dep MySQL wire protocol over node:net/node:tls)
      └── Pluggable Adapters (createPgPoolDriver(pgPool), createMysql2Driver(pool), custom DatabaseDriver)
```

#### Built-in Zero-Dep Driver Details

1. **`SqliteDriver` (`packages/orm/drivers/sqlite-driver.js`)**
   - Backed by Node 24 `node:sqlite` (`DatabaseSync`).
   - Supports `:memory:` (isolated fast tests) and file paths.
   - Automatically enables `PRAGMA foreign_keys = ON`, `PRAGMA busy_timeout = 5000`, and `PRAGMA journal_mode = WAL` (for file databases).
   - LRU prepared-statement cache for repeated SQL shapes.
   - Implements `[Symbol.asyncDispose]` + `[Symbol.dispose]`.

2. **`PostgresDriver` (`packages/orm/drivers/postgres-driver.js`)**
   - Pure Node `node:net` + `node:tls` implementing PostgreSQL Frontend/Backend Wire Protocol v3.0:
     - Optional TLS upgrade (`SSLRequest` -> `tls.connect` with `rejectUnauthorized` configurable).
     - Startup handshake (`StartupMessage`), authentication (`cleartext`, `MD5`, and modern **`SCRAM-SHA-256`** via `node:crypto` PBKDF2-HMAC-SHA-256 + HMAC-SHA-256).
     - Extended Query Protocol (`Parse`, `Bind`, `Describe`, `Execute`, `Sync`) with native `$1, $2, ...` parameter binding (never string-interpolating parameters into SQL!).
     - Built-in connection pool (`min`, `max`, `idleTimeoutMs`, `acquireTimeoutMs`, dead-socket eviction, `ReadyForQuery` state machine validation).
     - Built-in OID codec registry: `bool`, `int2/int4/int8`, `float4/float8`, `numeric`, `text/varchar`, `uuid`, `json/jsonb`, `bytea`, `date/timestamp/timestamptz`, and 1D arrays.
     - `CancelRequest` support when a request's `AbortSignal` fires!

3. **`MysqlDriver` (`packages/orm/drivers/mysql-driver.js`)**
   - Pure Node `node:net` + `node:tls` implementing the MySQL Client/Server Protocol (4.1+ / 8.x):
     - Initial Handshake Packet v10 parsing, capability negotiation (`CLIENT_PROTOCOL_41`, `CLIENT_SECURE_CONNECTION`, `CLIENT_PLUGIN_AUTH`, `CLIENT_DEPRECATE_EOF`, `CLIENT_SSL`).
     - Optional TLS upgrade via `SSLRequest` -> `tls.connect`.
     - Authentication plugins: **`caching_sha2_password`** (fast auth + full auth over TLS or RSA public-key encryption via `node:crypto.publicEncrypt`) and **`mysql_native_password`**.
     - Binary Prepared Statement Protocol (`COM_STMT_PREPARE`, `COM_STMT_EXECUTE`, `COM_STMT_CLOSE`) with `?` positional parameters, null bitmap handling, and binary result-set decoding (safe against SQL injection by protocol design!).
     - Built-in connection pool with ping health checks, `insertId` / `affectedRows` extraction, and `charset: utf8mb4` default.

4. **Pluggable External Driver Adapter (`DatabaseDriver` interface)**
   - Consumers who prefer battle-tested external pools (e.g. `pg`, `mysql2`, LibSQL) can pass any object implementing `DatabaseDriver` (plus lightweight built-in adapter helpers `adaptPgPool(pool)` / `adaptMysql2Pool(pool)` with zero static imports).

### 6.2 Entity Modeling, Columns, Relations & Schema Interop

- **Column Builders (`col.*`):** `uuid()`, `int()`, `bigint()`, `float()`, `decimal(p, s)`, `varchar(len)`, `text()`, `boolean()`, `json<T>()`, `blob()`, `date()`, `datetime()`, `timestamp()`, `enum(values)`, plus semantic shortcuts `createdAt()`, `updatedAt()`, `deletedAt()`, `version()`.
- **Modifiers:** `.primaryKey()`, `.autoIncrement()`, `.generated('uuidv4' | 'uuidv7')` (built-in zero-dep RFC 9562 UUIDv7 generator using `crypto.randomBytes` + monotonic ms timestamp!), `.nullable()`, `.notNull()`, `.unique()`, `.default(val)`, `.columnName('snake_case')`, `.select(false)` (e.g. `passwordHash` omitted from default `SELECT` unless explicitly requested via `addSelect`!).
- **Relations (Explicit Loading Only — Zero Implicit Lazy N+1 Promises):**
  - `oneToOne`, `manyToOne`, `oneToMany`, `manyToMany` (with configurable `joinTable`, `onDelete`, `onUpdate`, `cascade`).
  - Loading via `relations: { customer: true, items: { product: true } }` uses **batched `WHERE fk IN (...)` queries** by default (avoiding Cartesian row-explosion bugs on multiple `OneToMany` relations!), or explicit `JOIN` in `QueryBuilder`.
- **Optimistic Locking (`col.version()`):** Automatically increments `version` and appends `AND version = :expected` on `save()`/`update()`, throwing `OptimisticLockError` (mapped to HTTP `409 Conflict`) on concurrent write collision.
- **Soft Deletes (`col.deletedAt()`):** Automatically appends `deleted_at IS NULL` to `find*`, `count`, `exists`, and `QueryBuilder` unless `{ withDeleted: true }` is passed; supports `softDelete()`, `restore()`, and hard `delete()`.
- **Entity-to-Schema Interop:** `OrderEntity.toSchema()` converts entity column definitions into a `@nulweld/schema` `ObjectSchema` (respecting types, nullability, varchar max lengths, enums, defaults) with `.pick()`, `.omit()`, `.partial()` for zero-duplication DTOs.

### 6.3 Data Mapper API, QueryBuilder & Safe `sql` Template

- **`Repository<T>`:** `find`, `findOne`, `findOneBy`, `findOneOrFail`, `findAndCount`, `count`, `exists`, `create`, `save`, `insert`, `update`, `upsert`, `delete`, `softDelete`, `restore`, `createQueryBuilder`.
- **Typed Filter Operators:** `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `inList`, `notIn`, `like`, `ilike`, `between`, `isNull`, `isNotNull`, `not`, `or([...])`.
- **Fluent `QueryBuilder<T>`:**
  ```ts
  const [orders, count] = await ordersRepo
    .createQueryBuilder('o')
    .leftJoinAndSelect('o.customer', 'c')
    .where('o.status = :status', { status: 'confirmed' })
    .andWhere('o.totalAmount >= :min', { min: 100 })
    .orderBy('o.createdAt', 'DESC')
    .skip(0)
    .take(25)
    .getManyAndCount();
  ```
- **Auto-Parameterized `sql` Tagged Template:**
  ```ts
  const rows = await dataSource.query<SummaryRow>(
    sql`SELECT status, COUNT(*) AS cnt FROM orders WHERE tenant_id = ${tenantId} GROUP BY status`
  );
  ```
  Every interpolated `${value}` becomes a bound dialect parameter (`?` / `$1`). Raw SQL identifiers require explicit `sql.ident(name)` (quoted via dialect) or `sql.raw(trustedFragment)` (flagged in security reviews).

### 6.4 Transactions (`AsyncLocalStorage` + `await using`)

- **Ambient AsyncLocalStorage Propagation:**
  ```ts
  await dataSource.transaction(async () => {
    // Nested repository/service calls automatically enlist in this connection & transaction!
    await ordersService.createOrder(dto);
    await dataSource.transaction(async () => {
      // Nested call automatically uses SAVEPOINT sp_1 / ROLLBACK TO SAVEPOINT sp_1!
      await auditService.record(event);
    });
  });
  ```
- **Node 24 Explicit Resource Management (`await using`):**
  ```ts
  {
    await using tx = await dataSource.beginTransaction();
    await tx.getRepository(OrderEntity).save(order);
    await tx.commit(); // If an error throws before commit(), [Symbol.asyncDispose] auto-rolls back!
  }
  ```

### 6.5 Entity Subscribers & Automatic Query Scopes (Multi-Tenancy)

- **Entity Subscribers:** Register `EntitySubscriber<T>` classes/objects (`beforeInsert`, `afterInsert`, `beforeUpdate`, `afterUpdate`, `beforeRemove`, `afterRemove`, `beforeSoftRemove`, `afterLoad`) wired into DI via `OrmModule`.
- **Automatic Query Scopes:** Register named scopes on `DataSource` (built-in `softDelete` scope + user-defined `tenant` scope reading `tenantId` from `AsyncLocalStorage`):
  ```ts
  scopes: {
    tenant: {
      appliesTo: (entity) => entity.hasColumn('tenantId'),
      where: () => ({ tenantId: getCurrentTenantId() }), // fails closed if tenant context missing!
      beforeInsert: (row) => ({ ...row, tenantId: getCurrentTenantId() }),
    },
  }
  ```
  Bypassing a scope requires explicit `{ unscoped: ['tenant'] }` for system jobs/super-admin operations.

### 6.6 Schema Sync, Hybrid Diff Migrations & Seeders

- **`synchronize: true`:** Inspects live schema (`PRAGMA table_info`/`sqlite_master` in SQLite, `information_schema` in PG/MySQL) vs `EntityMetadata` and applies DDL. **Hard-blocked** when `NODE_ENV === 'production'` unless `allowUnsafeProductionSync: true` is explicitly set.
- **Versioned Migrations (`_nulweld_migrations`):**
  - Tracks `id`, `name`, `checksum` (SHA-256), `applied_at`, `execution_ms`.
  - Acquires dialect lock (`pg_advisory_lock` in PG, `GET_LOCK` in MySQL, `BEGIN IMMEDIATE` in SQLite) to prevent concurrent multi-instance migration races.
  - Executes each migration inside a transaction (where dialect supports transactional DDL).
- **Hybrid Diff Migration Generator (`nulweld db:generate <name>`):**
  - Diffs current registered `EntityMetadata` against `.nulweld-orm-snapshot.json` (offline-capable!) OR against a live database (`--from-db`).
  - Emits clean, reviewable TypeScript migration files using a portable **`SchemaBuilder`** (`schema.createTable(...)`, `schema.addColumn(...)`, `schema.addIndex(...)`) with `sql\`...\`` support for custom data migrations, plus automatic `down(schema)` generation!
- **Seeders (`nulweld db:seed`):** Idempotent seed modules with DI access to `DataSource` and repositories.

---

## 7. `@nulweld/server` Specification (`packages/server/`)

NestJS-inspired backend framework built purely on Node 24 standard library.

### 7.1 DI Container & Strict Module Encapsulation

- **Module Graph (`defineModule` / `@Module`):**
  - `imports`, `controllers`, `providers`, `exports`, `global?: boolean`.
  - **Strict Visibility:** A module can only inject providers declared in its own `providers`, exported by directly imported modules, or exported by `global: true` modules. Violations fail fast at bootstrap with actionable diagnostic errors naming the missing export and module path!
  - **Dynamic Modules:** `forRoot(options)`, `forRootAsync({ imports, inject, useFactory })`, `forFeature(...)`.
  - **Circular Dependencies:** Supported via `forwardRef(() => OtherModuleOrService)` with cycle detection on non-deferred cycles.
- **Injection Mechanics:**
  - **Primary:** `inject(Token)` / `inject(Token, { optional: true })` active synchronously during provider/controller/guard/pipe/interceptor construction (and inside `setup()` factories), backed by an internal active-injector frame stack.
  - **Also Supported:** `static inject = [TokenA, TokenB]`, `{ provide, useClass | useValue | useFactory | useExisting }`, and optional decorator compiler `@Inject(Token)` / constructor param-type emission.
- **Scopes & Anti-Contagion Request Context:**
  - `SINGLETON` (default), `TRANSIENT`, `REQUEST`.
  - Built-in `RequestContext` singleton backed by `AsyncLocalStorage` gives ANY singleton service O(1) access to `{ requestId, user, tenantId, signal, startTime, store }` without turning the entire service graph request-scoped!
- **Lifecycle Hooks & Graceful Shutdown:**
  - `onModuleInit()` -> `onApplicationBootstrap()` -> serving traffic -> `SIGTERM`/`SIGINT` (or `await using app = await createServer(AppModule)`) -> stop accepting connections -> drain in-flight HTTP/SSE/WS -> `beforeApplicationShutdown(signal)` -> `onModuleDestroy()` (reverse topological order) -> close DB pools.

### 7.2 HTTP Transport, Routing & Request Execution Pipeline

- **Transport Adapters:**
  - `NodeHttpAdapter` (default, `node:http`) & `NodeHttp2Adapter` (`node:http2` + TLS).
  - **Socketless Test Entrypoint:** `await app.fetch(new Request('http://nulweld.local/api/orders', { headers: ... }))` runs the **entire** pipeline (Middleware -> Guards -> Interceptors -> Pipes -> Handler -> Filters) in memory without binding any TCP port!
- **Routing Engine:**
  - Compiled **Radix Tree** per HTTP method (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`) supporting static segments, `:param` captures, and `*wildcard` segments in O(path segments).
  - Automatic fallback to Node 24's global **`URLPattern`** for regex-constrained route segments and middleware include/exclude path patterns.
- **Execution Pipeline:**
  ```
  Incoming Request
    -> AsyncLocalStorage RequestContext init (requestId, startTime, AbortController)
    -> Security / Custom Middleware (global & module-scoped)
    -> Route Match (Radix Tree + URLPattern; automatic 404 / 405 + Allow header)
    -> Guards (global -> controller -> route; canActivate(ctx) -> boolean | Promise<boolean>)
    -> Async Onion Interceptors (before)
    -> Pipes (params / query / body / headers parsing, coercion & @nulweld/schema / Standard Schema validation)
    -> Controller Handler (returns plain object/primitive, Web Response, AsyncGenerator SSE, or stream)
    -> Async Onion Interceptors (after)
    -> Exception Filters (catches HttpException / SchemaValidationError / OptimisticLockError / unknown errors -> RFC 9457 JSON)
    -> diagnostics_channel publish + Logger access line
  ```
- **Standardized Error Format (RFC 9457-compatible JSON):**
  ```json
  {
    "type": "https://nulweld.dev/errors/validation",
    "title": "Validation Failed",
    "status": 400,
    "detail": "Request body validation failed",
    "instance": "/api/orders",
    "requestId": "0194f2a8-...",
    "issues": [{ "path": ["orderNumber"], "code": "too_small", "message": "Required" }]
  }
  ```

### 7.3 Batteries-Included Server Modules

1. **`ConfigModule` (`packages/server/config/`):**
   - Loads `process.env` plus optional `.env` files via Node 24's `process.loadEnvFile()` (when file exists).
   - Validates & coerces against a `@nulweld/schema` schema at boot — fails fast with readable diagnostics before opening any port or DB connection.
   - Provides typed `ConfigService<T>`.
2. **Security Middleware (`packages/server/security/`):**
   - `securityHeaders()` (Helmet-equivalent: `X-Content-Type-Options: nosniff`, `X-Frame-Options`, `Referrer-Policy`, `Cross-Origin-Opener-Policy`, configurable CSP & HSTS).
   - `cors()` (strict allowlist origins, credentials, preflight caching).
   - Strict body parser with configurable byte limits (default 1 MB JSON, streaming multipart limits), content-type enforcement, and recursive **prototype-pollution sanitization** (rejecting `__proto__`, `constructor`, `prototype` keys).
   - `rateLimit()` (sliding-window / token-bucket limiter with built-in memory store + pluggable `RateLimitStore` interface and standard `RateLimit-*` / `Retry-After` headers).
3. **`AuthModule` (`packages/server/auth/`):**
   - Zero-dep `JwtService` using `node:crypto` supporting `HS256`, `RS256`, and `EdDSA` (`Ed25519`), strict `alg` allowlist enforcement (immune to `alg: none` and key-confusion attacks!), `exp`/`nbf`/`iss`/`aud` verification.
   - `PasswordService` using `crypto.scrypt` with 16-byte random salt, safe cost parameters (`N=16384, r=8, p=1`), and `crypto.timingSafeEqual`.
   - HMAC-signed `HttpOnly; SameSite=Lax; Secure` cookie helpers.
   - Declarative RBAC: `AuthGuard`, `Public()`, `RequireRoles(...)`, `RequirePermissions(...)`, `RequireAnyPermission(...)` wired through route metadata.
4. **Realtime (`packages/server/realtime/`):**
   - **SSE:** `sse(async function* (signal) { yield { event: 'order.created', data }; })` with automatic `text/event-stream` headers, heartbeats, and `AbortSignal` cleanup.
   - **WebSocket Gateways:** Zero-dep RFC 6455 server on `http.Server` `'upgrade'` (`node:crypto` `Sec-WebSocket-Accept`, frame masking/unmasking, fragmentation, text/binary/ping/pong/close frames, max payload guard), wrapped in NestJS-style `defineGateway('/ws/orders', { guards, onConnect, onMessage, onDisconnect })` with room join/leave/broadcast helpers and heartbeat timeouts!
5. **`EventBus` & `SchedulerModule` (`packages/server/events/`, `packages/server/scheduler/`):**
   - Typed in-process `EventBus` (`emit`, `emitAsync`, `on`) preserving `AsyncLocalStorage` context across listeners.
   - `SchedulerModule` supporting fixed intervals and standard 5-field cron expressions (`*/5 * * * *`) with `AbortSignal` cancellation on shutdown and overlapping-run protection (`allowOverlap: false` default).
6. **Styled `Logger` (`packages/server/logger/`):**
   - **Dev mode (TTY / `format: 'pretty'`):** Crisp Nulweld/NestJS-inspired ANSI output with aligned timestamps, color-coded level pills (`INF`, `WRN`, `ERR`, `DBG`, `SQL`), cyan `[Context]` badges, request ID short-hash, color-coded HTTP method + status + latency bars, and highlighted slow-SQL queries with bound parameters.
   - **Prod mode (`NODE_ENV=production` or `format: 'json'`):** Single-line structured JSON with `timestamp`, `level`, `context`, `msg`, `requestId`, `traceId`, `durationMs`, and serialized `err` stack (via `Error.isError`). Automatic redaction of configurable sensitive keys (`password`, `authorization`, `token`, `cookie`).
7. **Observability, Health & Static/SSR:**
   - `node:diagnostics_channel` channels: `nulweld:http:request`, `nulweld:orm:query`, `nulweld:di:resolve`, `nulweld:ws:message`.
   - `HealthModule`: `/health/live` and `/health/ready` (runs registered DB ping / custom indicator probes).
   - `StaticAssetsModule` & `SsrModule`: Serves hashed `@nulweld/web` `dist/` assets with `Cache-Control: immutable` + optional `@nulweld/web` `renderToString()` SSR on a single production port.

---

## 8. `@nulweld/devtools` Specification (`packages/devtools/`)

Opt-in developer portal replacing generic OpenAPI/Swagger UI with a **Nulweld UI Fluent Light/Dark Interactive Workspace**.

```ts
DevToolsModule.forRoot({
  path: '/__devtools',
  enabled: process.env.NODE_ENV !== 'production', // disabled in production by default!
  title: 'Nulweld Orders API',
})
```

### Architecture & Views

- **Backend Introspection Endpoint (`/__devtools/api/manifest.json`):** Serializes live metadata directly from `@nulweld/server`'s `RouteRegistry`, `@nulweld/schema`'s `describeSchema()`, `@nulweld/orm`'s `DataSource.entities`, and the DI container's `ModuleGraph`.
- **Frontend App (served at `/__devtools`):** Built directly with `@nulweld/web` + `@nulweld/components` + `@nulweld/styles` (shared Light/Dark theme toggle, zero external assets!).
- **Three Built-in Views:**
  1. **API Explorer:**
     - Left navigation grouped by Module -> Controller -> Route with color-coded HTTP method badges (`GET`, `POST`, `PATCH`, `DELETE`), auth lock indicators, and required permission pills.
     - Center panel showing route summary, Guards/Pipes/Interceptors pipeline badges, and **schema-driven Try-It-Out form** auto-generated from `@nulweld/schema` (live client-side validation for params, query, headers, and JSON body).
     - Global **Auth / Bearer Token & Preset Persona Bar** (persistable in `sessionStorage` for fast dev testing).
     - Right/bottom **Response Inspector** (status badge, latency in ms, payload size, formatted JSON + headers) and copyable **`@nulweld/http`**, **`fetch`**, and **`curl`** code snippets.
  2. **ORM Entity & Relation Graph:**
     - Visualizes all registered `@nulweld/orm` entities, columns (PK/FK/unique/nullable/index/soft-delete/version badges), and relation edges (`1:1`, `N:1`, `1:N`, `N:M`), plus migration status summary.
  3. **DI Module & Provider Inspector:**
     - Interactive tree/graph of modules, `imports`, `exports`, `providers` (with `SINGLETON`/`REQUEST`/`TRANSIENT` badges), `controllers`, and `global` status.

---

## 9. `@nulweld/admin` Specification (`packages/admin/`)

Opt-in, security-hardened, extendable **Admin Database Panel** built with `@nulweld/components`, `@nulweld/orm`, and `@nulweld/schema`.

```ts
AdminModule.forRoot({
  path: '/admin',
  title: 'Nulweld Admin',
  authGuard: AdminAuthGuard, // MANDATORY — bootstrap throws if omitted!
  onAudit: async (entry) => auditService.record(entry),
  resources: [
    OrderEntity,
    defineAdminResource(UserEntity, {
      label: 'Users',
      icon: 'users',
      hiddenFields: ['passwordHash', 'refreshTokenHash'], // stripped from API + UI!
      readOnlyFields: ['id', 'createdAt', 'updatedAt'],
      searchableFields: ['email', 'fullName'],
      listColumns: ['email', 'fullName', 'role', 'createdAt'],
      permissions: {
        canView: (ctx) => ctx.user.hasPermission('admin.users.read'),
        canCreate: (ctx) => ctx.user.hasPermission('admin.users.write'),
        canEdit: (ctx) => ctx.user.hasPermission('admin.users.write'),
        canDelete: (ctx) => ctx.user.hasPermission('admin.users.delete'),
        canRestore: (ctx) => ctx.user.hasPermission('admin.users.write'),
      },
      hooks: {
        beforeCreate: async (data, ctx) => ({ ...data, createdBy: ctx.user.id }),
      },
      actions: [
        {
          id: 'reset-mfa',
          label: 'Reset MFA',
          scope: 'row',
          confirm: 'Reset MFA for this user?',
          handler: async ({ record, ctx }) => { /* ... */ },
        },
      ],
      fields: {
        role: { widget: 'select', options: ['ADMIN', 'OPERATOR', 'VIEWER'] },
        avatarUrl: { cellComponent: '/admin-custom/avatar-cell.tsx' },
      },
    }),
  ],
  pages: [
    { id: 'overview', label: 'Dashboard', component: '/admin-custom/dashboard-page.tsx' },
  ],
})
```

### Key Security & Extensibility Guarantees

1. **Zero Accidental Exposure:** Only entities explicitly passed in `resources` are registered. Unlisted tables (`sessions`, `secrets`, etc.) are unreachable.
2. **Mandatory Guard Enforcement:** `AdminModule.forRoot()` refuses to boot if `authGuard` is missing (unless an explicit dev-only override `allowUnauthenticatedDevOnly: true` is passed when `NODE_ENV !== 'production'`).
3. **Server-Side Field & RBAC Enforcement:** `hiddenFields` are excluded from SQL `SELECT` projections and response payloads on the server (never just CSS-hidden in the UI!). `readOnlyFields` are stripped before validation/mutation. Every CRUD endpoint and custom action evaluates per-resource `permissions` server-side.
4. **Auto-Generated CRUD + Soft-Delete UI:** Paginated, searchable, sortable, filterable data grid, relation dropdown/autocomplete pickers, schema-validated create/edit drawers/forms, and a "Deleted / Trash" toggle with one-click `restore` for soft-deletable entities.
5. **Full Extensibility:** Custom TSX cell/field renderers, custom row & bulk actions with confirmation dialogs, custom dashboard widgets/pages, `before*`/`after*` mutation hooks, and a structured `onAudit` callback (`{ actor, resource, action, recordId, before, after, timestamp, requestId }`).

---

## 10. `@nulweld/cli` Extensions & `demo-fullstack/`

### New & Extended CLI Commands (`packages/cli/nulweld.mjs`)

| Command | Behavior |
| --- | --- |
| `nulweld server <project\|entry> [--watch] [--port 3000] [--decorators]` | Runs a `@nulweld/server` entry directly on Node 24 (`--watch` for instant restart; `--decorators` registers `@nulweld/server/register` hook) |
| `nulweld dev [project[:port]...] [--all] [--api <serverEntry>] [--port 4200] [--api-port 3000]` | Full-stack dev mode: starts frontend TSX/SCSS dev server(s) + watches/runs backend server + auto-proxies `/api/*`, `/__devtools/*`, `/admin/*`, `/health/*`, and WebSocket upgrades (`/ws/*`) |
| `nulweld build [dir] [--api <serverEntry>] [--out dist]` | Builds hashed frontend static assets AND optionally compiles server `.ts` (lowering decorators) into `dist/server/` for zero-overhead production startup |
| `nulweld db:generate <name> [--config ...]` | Diffs entities against `.nulweld-orm-snapshot.json` (or `--from-db`) and writes a timestamped TypeScript migration + updated snapshot |
| `nulweld db:migrate` / `nulweld db:revert` / `nulweld db:status` | Runs pending migrations, reverts last migration, or prints migration table status |
| `nulweld db:seed [name]` | Executes idempotent database seeders |
| `nulweld audit` | Enforces 0 external deps, 0 `node_modules`, 0 lockfiles, 0 install scripts, and validates browser vs Node `node:*` import boundaries |

### Flagship `demo-fullstack/` App (Existing Static `demo/` Kept Green)

- Leaves `demo/` and all existing frontend/CLI tests 100% untouched.
- Adds `demo-fullstack/` with:
  - `demo-fullstack/server/` — `AppModule`, `ConfigModule`, `AuthModule` (demo login + RBAC roles), `OrmModule` (`node:sqlite` file DB with WAL + migrations + seeders), `OrdersModule` + `CustomersModule`, `OrdersGateway` (live WebSocket + SSE updates), `DevToolsModule` at `/__devtools`, and `AdminModule` at `/admin`.
  - `demo-fullstack/web/` — Nulweld `.tsx` + `.scss` app talking to the live backend via typed `@nulweld/http` client, showing live-synced orders, login/RBAC controls, and quick links to `/__devtools` and `/admin`.
  - Root npm script: `npm run start:fullstack`.

---

## 11. Security Invariants & Threat Model Checklist

| Threat | Mitigation Built into Framework |
| --- | --- |
| **SQL Injection** | 100% parameterized queries across `Repository`, `QueryBuilder`, and `sql` tagged template; dialect-level identifier quoting; binary/extended protocol binding in PG & MySQL |
| **Prototype Pollution** | JSON & query body parser rejects `__proto__`, `constructor`, `prototype` keys recursively |
| **Broken Object / Function Level Auth** | Explicit `AuthGuard` + `RequirePermissions`/`RequireRoles`; mandatory `authGuard` + server-enforced `hiddenFields`/`readOnlyFields` in `@nulweld/admin`; fail-closed multi-tenant ORM scopes |
| **JWT Forgery (`alg: none`, confusion)** | Explicit `algorithms` allowlist in `JwtService`; constant-time HMAC comparison via `crypto.timingSafeEqual` |
| **Production Data Loss** | `synchronize: true` blocked when `NODE_ENV === 'production'`; migrations run with advisory/table locks and checksums |
| **Dev Surface Exposure in Prod** | `@nulweld/devtools` disabled by default when `NODE_ENV === 'production'` |
| **DoS / Memory Exhaustion** | Request body byte limits, WebSocket max frame/payload limits, connection pool bounds + acquire timeouts, built-in rate limiter, `AbortSignal` request/query cancellation |
| **Supply Chain Attacks** | Strict 0 external dependencies in all `@nulweld/*` packages verified by `npm run audit` |

---

## 12. Phased Implementation Roadmap

> **Prerequisite before Phase 1 execution:** Install/activate **Node.js `>=24.0.0` LTS** locally (current shell reports `v22.21.1`) and bump `engines.node` to `>=24.0.0`.

### Phase 1 — Foundations: `@nulweld/schema` + `@nulweld/server` Core DI/HTTP
- Build `packages/schema/` (fluent builders, coercion, `Infer<T>`, `~standard`, `describeSchema()`, `toJsonSchema()`, tests).
- Build `packages/server/` core: DI container (`defineModule`, strict encapsulation, `inject()`, scopes, `forwardRef`, `AsyncLocalStorage` `RequestContext`, lifecycle + `[Symbol.asyncDispose]`), Radix + `URLPattern` router, `NodeHttpAdapter`, `app.fetch()`, Guards/Interceptors/Pipes/Filters, RFC 9457 `HttpException`, gorgeous ANSI/JSON `Logger`, `ConfigModule`.
- Add `@nulweld/server/testing` (`createTestingModule`, socketless `app.fetch()`).
- Update `packages/cli/nulweld.mjs` (`audit` Node-package awareness) and verify `npm test` + `npm run audit`.

### Phase 2 — `@nulweld/orm` Core + `SqliteDriver` + Migrations
- Build `packages/orm/` core: `defineEntity`, `col.*` (including UUIDv7, soft-deletes, `@Version`, `entity.toSchema()`), `DataSource`, `EntityManager`, `Repository<T>`, explicit batched relation loading (`1:1`, `N:1`, `1:N`, `N:M`), `QueryBuilder<T>`, auto-parameterized `sql` tag, `AsyncLocalStorage` ambient transactions + nested `SAVEPOINT`s + `await using`, Entity Subscribers & automatic query scopes.
- Build `SqliteDriver` (`node:sqlite`), `SqliteDialect`, `synchronize` (prod-guarded), `_nulweld_migrations` runner, hybrid snapshot/live-DB diff generator (`SchemaBuilder`), and seeders.
- Build `OrmModule` integration in `@nulweld/server`.

### Phase 3 — Zero-Dep PostgreSQL & MySQL Wire-Protocol Drivers
- Build `PostgresDialect` + `PostgresDriver` (`node:net`/`node:tls`, PG v3 wire protocol, SCRAM-SHA-256, pooling, extended query protocol, OID codecs, `CancelRequest`).
- Build `MysqlDialect` + `MysqlDriver` (`node:net`/`node:tls`, Handshake v10, `caching_sha2_password` / `mysql_native_password`, binary prepared statements, pooling).
- Add pluggable external pool adapter helpers (`adaptPgPool`, `adaptMysql2Pool`) + protocol-level unit tests (mock TCP server wire tests) & optional live DB integration test harness.

### Phase 4 — Security, Auth, Realtime, Optional Decorator Compiler & Observability
- Build `AuthModule` (JWT HS256/RS256/EdDSA, `scrypt`, signed cookies, RBAC guards), security middleware (CORS, security headers, prototype-pollution guard, rate limiter).
- Build AsyncGenerator SSE, zero-dep RFC 6455 WebSocket Gateways, typed `EventBus`, `SchedulerModule`, `HealthModule`, `NodeHttp2Adapter`, `node:diagnostics_channel` hooks, `StaticAssetsModule` & `SsrModule`.
- Build optional zero-dep decorator compiler (`decorator-compiler.mjs` + `register.mjs` via `module.registerHooks`, including constructor param-type token emission & parameter properties).
- Add typed RPC client (`createTypedClient`) to `@nulweld/http`.

### Phase 5 — `@nulweld/devtools`, `@nulweld/admin`, CLI & `demo-fullstack/`
- Build `packages/devtools/` (`DevToolsModule` + Nulweld UI Fluent API Explorer, ORM Entity Graph, DI Inspector).
- Build `packages/admin/` (`AdminModule` + explicit resource opt-in, mandatory `authGuard`, RBAC, CRUD UI, custom TSX widgets/actions/pages, hooks & `onAudit`).
- Extend `packages/cli/nulweld.mjs` (`server`, `db:*`, full-stack `dev` watch/proxy, `build` decorator lowering).
- Build `demo-fullstack/` end-to-end showcase and verify full `npm test`, `npm run build`, and `npm run audit`.
