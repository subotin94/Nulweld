# Getting Started with Nulweld

Nulweld is a **zero-dependency, native-ESM, full-stack web application framework** for **Node.js 24 LTS** and modern browsers. Out of the box, it combines:

- **Frontend:** Fine-grained Signals, VDOM, Class Components (`@Component`, `@Signal`, `@Computed`, `@Effect`, `inject()`), SSR/Hydration (`@nulweld/web`), SPA routing (`@nulweld/router`), i18n (`@nulweld/i18n`), typed RPC HTTP client (`@nulweld/http`), 38 Nulweld Components (`Nc*`, `@nulweld/components` + `@nulweld/styles`), and native `.tsx` + `.scss` compilers (`@nulweld/cli`).
- **Validation:** Isomorphic fluent validation, coercion, `Infer<T>`, Standard Schema v1 (`~standard`), introspection, and JSON Schema export (`@nulweld/schema`).
- **Database:** Standalone TypeORM-inspired Data Mapper ORM (`@nulweld/orm`) with built-in zero-dependency SQLite (`node:sqlite`), PostgreSQL, and MySQL drivers.
- **Backend:** NestJS-inspired DI/module server (`@nulweld/server`) with Radix/`URLPattern` routing, Guards/Interceptors/Pipes/Filters, Auth & RBAC, SSE, RFC 6455 WebSockets, Scheduler, Health, and optional zero-dep decorators.
- **Developer & Admin Portals:** Fluent Light/Dark API Explorer, ORM Entity Graph, and DI Inspector (`@nulweld/devtools` at `/__devtools`) plus an RBAC-hardened CRUD Admin Panel (`@nulweld/admin` at `/admin`).

---

## Prerequisites & Zero-Install Philosophy

| Requirement | Supported Version | Notes |
| --- | --- | --- |
| **Node.js** | `>= 24.0.0` LTS (recommended) | Full native TypeScript type stripping, `using`/`await using`, global `URLPattern`, `RegExp.escape`, `Error.isError`, `node:sqlite`, `module.registerHooks`, `process.loadEnvFile`. Also tested on **Node v22.21.1+** via built-in feature detection in `@nulweld/server`. |
| **Package Manager / `npm install`** | **Not required in this repo** | All 12 `@nulweld/*` packages declare `"dependencies": {}` and `"devDependencies": {}`. Zero `node_modules/` and zero external lockfiles exist in the repository. |
| **Browser** | Modern Chromium / Firefox / Safari | Native ES Modules + Import Maps (`<script type="importmap">`). |

Verify your environment and repository purity immediately after cloning:

```bash
node -v          # v24.x.x LTS (or v22.21.1+)
npm run audit    # Verifies 0 external deps, 0 node_modules, 0 lockfiles, clean browser/Node boundaries
npm test         # Runs the entire zero-dep node --test suite
```

> **Note on consumer projects:** Outside this monorepo, you can install published `@nulweld/*` packages via npm (`npm install @nulweld/web @nulweld/server @nulweld/orm @nulweld/schema @nulweld/http @nulweld/cli`) — they still bring **zero** transitive dependencies. Or stay 100% `node_modules`-free by vendoring modules with `nulweld add`.

---

## Walking Through the Full-Stack ERP Workspace (`apps/erp-web`, `apps/erp-api`, `libs/erp-shared`)

The fastest way to see every piece working together is the flagship full-stack ERP workspace showcase (`apps/erp-web`, `apps/erp-api`, and `libs/erp-shared`). Start it with a single command (no install, no build step):

```bash
npm run start:fullstack
```

Under the hood, this runs:

```bash
node packages/cli/nulweld.mjs dev erp-web --port 4200 --api-port 3000
```

Because `apps/erp-web/project.json` links `"apiProject": "erp-api"`, `@nulweld/cli` starts **both** the frontend dev server (compiling `.tsx`/`.ts` and `.scss` in memory, mounting `/libs/*`, and injecting `@workspace/erp-shared` into the import map with SSE live reload at `/__nulweld_hmr`) and the watched `@nulweld/server` backend process, automatically proxying `/api/*`, `/__devtools/*`, `/admin/*`, `/health/*`, and WebSocket TCP upgrades (`/ws/*`) from port `4200` to port `3000`.

### Explore the Live Endpoints

Open these URLs in your browser (via port `4200` proxy or directly on `http://127.0.0.1:3000`):

| URL | What You'll See |
| --- | --- |
| `http://127.0.0.1:4200/` | Nulweld UI Fluent Light/Dark Orders SPA with one-click **Admin** / **Viewer** persona switching, transactional order creation, optimistic locking, soft-delete trash/restore, and live WS + SSE activity feed. |
| `http://127.0.0.1:4200/__devtools` | **`@nulweld/devtools` Portal** — Interactive API Explorer with schema-driven Try-It-Out forms, live ORM Entity & Relation Graph, and DI Module Inspector. |
| `http://127.0.0.1:4200/admin` | **`@nulweld/admin` Panel** — RBAC-protected CRUD UI for `Orders`, `Customers`, and `Users` (with `passwordHash` hidden server-side, custom `Confirm Order` row action, and soft-delete restore). |
| `http://127.0.0.1:4200/health/ready` | Readiness probe reporting live `database` (`dataSource.ping()`) status. |
| `http://127.0.0.1:4200/health/live` | Liveness probe (`{ status: "ok", uptimeSec, timestamp }`). |
| `POST http://127.0.0.1:4200/api/orders/realtime-ticket` | Issues a short-lived, single-use opaque realtime ticket (`{ ticket, expiresIn }`) for authenticated users (`Authorization: Bearer <jwt>`). |
| `ws://127.0.0.1:4200/ws/orders?ticket=<opaque>` | Native RFC 6455 WebSocket gateway broadcasting order lifecycle events to the `orders` room (authenticates via `?ticket=<opaque>` from `POST /api/orders/realtime-ticket` or `Authorization: Bearer <jwt>`; raw `?token=<jwt>` in query strings is intentionally rejected with `401`). |
| `http://127.0.0.1:4200/api/orders/stream?ticket=<opaque>` | Server-Sent Events (SSE) stream pushing the same live order events (authenticates via `?ticket=<opaque>` from `POST /api/orders/realtime-ticket` or `Authorization: Bearer <jwt>`; raw `?token=<jwt>` in query strings is intentionally rejected with `401`). |

### Seeded Demo Credentials

`apps/erp-api/seed.ts` idempotently seeds two personas on startup (passwords hashed with `PasswordService` / `crypto.scrypt`):

| Persona | Email | Password | Role | Access |
| --- | --- | --- | --- | --- |
| **Admin** | `admin@nulweld.dev` | `Admin123!` | `ADMIN` | Full CRUD on Orders & Customers, order confirmation, soft-delete/restore, and full Admin Panel write/action access. |
| **Viewer** | `viewer@nulweld.dev` | `Viewer123!` | `VIEWER` | Read-only access to API & Admin Panel; write/confirm/delete calls return RFC 9457 `403 Forbidden`. |

### Anatomy of the ERP Workspace Projects

```text
apps/erp-api/
├── project.json         # runtime: node, ssr: { project: "erp-web", entry: "apps/erp-web/app.tsx" }
├── main.ts              # Process entrypoint (reads PORT, HOST, DATABASE_PATH; calls app.listen)
├── app.module.ts        # Root AppModule: Config, Orm, Auth, Health, DevTools, Admin, feature modules
├── db.config.ts         # SQLite DataSource options (WAL, foreignKeys, synchronize in dev)
├── entities.ts          # UserEntity, CustomerEntity, OrderEntity, OrderItemEntity
├── seed.ts              # Idempotent scrypt user, customer, and order seeder
├── auth.module.ts       # AuthService, AdminAuthGuard, /api/auth/{login,me,personas}
├── customers.module.ts  # CustomersService & /api/customers controller
├── orders.module.ts     # OrdersService (transactions, optimistic lock, soft-delete) & /api/orders
└── orders.gateway.ts    # RealtimeAuthGuard, OrdersRealtimeHub, OrdersGateway (/ws/orders), SSE controller
apps/erp-web/
├── project.json         # runtime: browser, dev.options.apiProject: "erp-api"
├── index.html           # Import map + @nulweld/styles + /styles.scss + /app.tsx
├── api.ts               # createTypedClient<FullstackApiContracts>(), WS/SSE helper (imports @workspace/erp-shared)
├── app.tsx              # Fluent TSX application using @nulweld/web Signals & @nulweld/components components
└── styles.scss          # Theme-token SCSS using @nulweld/styles variables
libs/erp-shared/
├── project.json         # runtime: isomorphic, importPath: "@workspace/erp-shared"
├── index.ts             # Shared domain constants, class-validator DTOs, @nulweld/schema schemas & API types
└── index.test.ts        # Collocated unit tests
```

See [apps/erp-api/README.md](../apps/erp-api/README.md) for full demo walkthroughs and E2E test instructions.

---

## Building a Full-Stack Feature from Scratch

Let's build a complete **Tasks** feature end-to-end — zero compilation required:

1. **Entity (`@nulweld/orm`)** with UUIDv7 PK, soft-delete, timestamps, and optimistic locking
2. **Validation Schemas (`@nulweld/schema`)** derived from the entity + custom query coercion
3. **Service + Controller + Module (`@nulweld/server`)** using `inject()`, `OrmModule`, `AuthModule`, `DevToolsModule`, and `AdminModule`
4. **Typed Client (`@nulweld/http`)** in a browser `.tsx` component

### Step 1 — Define the Entity (`server/task.entity.ts`)

```ts
import { defineEntity, col, index, type InferEntity } from '@nulweld/orm';

export const TASK_STATUSES = ['todo', 'in_progress', 'done'] as const;

export const TaskEntity = defineEntity({
  name: 'Task',
  table: 'tasks',
  columns: {
    id: col.uuid().primaryKey().generated('uuidv7'),
    title: col.varchar(160).notNull(),
    status: col.enum(TASK_STATUSES).default('todo'),
    priority: col.int().default(2),
    internalNotes: col.text().nullable().select(false), // hidden from default SELECT
    version: col.version(),                             // optimistic locking
    createdAt: col.createdAt(),
    updatedAt: col.updatedAt(),
    deletedAt: col.deletedAt(),                         // automatic soft-delete scope
  },
  indexes: () => [
    index('idx_tasks_status', ['status']),
  ],
});

export type Task = InferEntity<typeof TaskEntity>;
```

### Step 2 — Derive Schemas & Build the Feature Module (`server/tasks.module.ts`)

Use `TaskEntity.toSchema()` for DTO derivation, or compose directly with `s.object(...)`. Inside `TasksService`, `inject()` resolves repositories and services synchronously without decorators or constructor boilerplate:

```ts
import { eq, getRepositoryToken, type Repository } from '@nulweld/orm';
import { s, type Infer } from '@nulweld/schema';
import {
  AuthGuard,
  NotFoundException,
  OrmModule,
  RequirePermissions,
  defineController,
  defineModule,
  inject,
  route,
} from '@nulweld/server';
import { TaskEntity, TASK_STATUSES, type Task } from './task.entity.ts';

// Derive create/update DTOs directly from the entity (internalNotes is omitted because select: false)
export const CreateTaskSchema = TaskEntity.toSchema()
  .pick(['title', 'status', 'priority'])
  .extend({
    title: s.string().trim().min(2).max(160),
    priority: s.coerce.number().int().min(1).max(5).default(2),
  });

export const UpdateTaskSchema = s.object({
  title: s.string().trim().min(2).max(160).optional(),
  status: s.enum(TASK_STATUSES).optional(),
  priority: s.coerce.number().int().min(1).max(5).optional(),
  version: s.coerce.number().int().min(1),
});

export const ListTasksQuerySchema = s.object({
  page: s.coerce.number().int().min(1).default(1),
  pageSize: s.coerce.number().int().min(1).max(100).default(20),
  status: s.enum(TASK_STATUSES).optional(),
  withDeleted: s.coerce.boolean().default(false),
});

export const TaskIdParamSchema = s.object({
  id: s.string().uuid(),
});

export class TasksService {
  private readonly repo = inject<Repository<Task>>(getRepositoryToken(TaskEntity));

  async list(query: Infer<typeof ListTasksQuerySchema>) {
    const where = query.status ? { status: eq(query.status) } : undefined;
    const [items, total] = await this.repo.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      take: query.pageSize,
      skip: (query.page - 1) * query.pageSize,
      withDeleted: query.withDeleted,
    });
    return { items, total, page: query.page, pageSize: query.pageSize };
  }

  async create(dto: Infer<typeof CreateTaskSchema>) {
    return this.repo.insert(dto);
  }

  async update(id: string, dto: Infer<typeof UpdateTaskSchema>) {
    const existing = await this.repo.findOneBy({ id: eq(id) });
    if (!existing) throw new NotFoundException(`Task ${id} not found`);

    // Optimistic locking: throws OptimisticLockError (auto-mapped to HTTP 409) on version mismatch
    return this.repo.save({
      id: existing.id,
      title: dto.title ?? existing.title,
      status: dto.status ?? existing.status,
      priority: dto.priority ?? existing.priority,
      version: dto.version,
    });
  }

  async remove(id: string) {
    const res = await this.repo.softDelete(id);
    if (res.affected === 0) throw new NotFoundException(`Task ${id} not found`);
    return { deleted: true as const, id };
  }
}

export const TasksController = defineController('/api/tasks', {
  name: 'TasksController',
  tags: ['Tasks'],
  guards: [AuthGuard],
  setup() {
    const tasks = inject(TasksService);

    return {
      list: route.get('/', {
        summary: 'List paginated tasks',
        query: ListTasksQuerySchema,
        handler: ({ query }) => tasks.list(query),
      }),
      create: route.post('/', {
        summary: 'Create a new task',
        status: 201,
        body: CreateTaskSchema,
        guards: [RequirePermissions('tasks.write')],
        handler: ({ body }) => tasks.create(body),
      }),
      update: route.patch('/:id', {
        summary: 'Update a task with optimistic version check',
        params: TaskIdParamSchema,
        body: UpdateTaskSchema,
        guards: [RequirePermissions('tasks.write')],
        handler: ({ params, body }) => tasks.update(params.id, body),
      }),
      remove: route.delete('/:id', {
        summary: 'Soft-delete a task',
        params: TaskIdParamSchema,
        guards: [RequirePermissions('tasks.delete')],
        handler: ({ params }) => tasks.remove(params.id),
      }),
    };
  },
});

export const TasksModule = defineModule({
  name: 'TasksModule',
  imports: [OrmModule.forFeature([TaskEntity])],
  controllers: [TasksController],
  providers: [TasksService],
  exports: [TasksService],
});
```

### Step 3 — Wire `AppModule` with DevTools & Admin (`server/main.ts`)

```ts
import {
  AuthGuard,
  AuthModule,
  ConfigModule,
  HealthModule,
  OrmModule,
  cors,
  createServer,
  defineModule,
  securityHeaders,
} from '@nulweld/server';
import { s } from '@nulweld/schema';
import { DevToolsModule } from '@nulweld/devtools';
import { AdminModule, defineAdminResource } from '@nulweld/admin';
import { TaskEntity } from './task.entity.ts';
import { TasksModule } from './tasks.module.ts';

const EnvSchema = s.object({
  NODE_ENV: s.string().default('development'),
  PORT: s.coerce.number().int().default(3000),
  JWT_SECRET: s.string().min(16).default('replace-me-in-production-32-bytes!'),
  DATABASE_PATH: s.string().default('./data/app.sqlite'),
});

export const AppModule = defineModule({
  name: 'AppModule',
  imports: [
    ConfigModule.forRoot({ schema: EnvSchema }),
    OrmModule.forRoot({
      type: 'sqlite',
      database: process.env.DATABASE_PATH || './data/app.sqlite',
      entities: [TaskEntity],
      synchronize: process.env.NODE_ENV !== 'production',
    }),
    AuthModule.forRoot({
      global: true,
      jwt: {
        algorithm: 'HS256',
        secret: process.env.JWT_SECRET || 'replace-me-in-production-32-bytes!',
        expiresIn: '8h',
      },
    }),
    HealthModule.forRoot({ path: '/health' }),
    TasksModule,
    // Disabled automatically when NODE_ENV === 'production'
    DevToolsModule.forRoot({
      path: '/__devtools',
      title: 'Tasks API Explorer',
    }),
    // Mandatory authGuard + explicit resource opt-in
    AdminModule.forRoot({
      path: '/admin',
      title: 'Tasks Admin',
      authGuard: AuthGuard,
      resources: [
        defineAdminResource(TaskEntity, {
          label: 'Tasks',
          displayField: 'title',
          hiddenFields: ['internalNotes'],
          readOnlyFields: ['id', 'version', 'createdAt', 'updatedAt', 'deletedAt'],
          searchableFields: ['title', 'status'],
          listColumns: ['title', 'status', 'priority', 'version', 'createdAt'],
        }),
      ],
    }),
  ],
});

const app = await createServer(AppModule, {
  accessLog: true,
  shutdownHooks: true,
  autoInit: false,
});

app.use(securityHeaders());
app.use(cors({ origin: /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/ }));

await app.init();
const info = await app.listen({ port: Number(process.env.PORT ?? 3000), host: '127.0.0.1' });
app.logger.info(`Server ready at ${info.url}`);
```

> **Note:** Backend `.ts` files import `@nulweld/server`, `@nulweld/orm`, `@nulweld/schema`, `@nulweld/devtools`, `@nulweld/admin`, and shared workspace libraries like `@workspace/erp-shared` (see `apps/erp-api/`). Inside this zero-`node_modules` monorepo, `@nulweld/server/register` resolves `@nulweld/*` and workspace `libs/*` aliases automatically in dev/test, and `nulweld build` lowers them ahead of time for production.

### Step 4 — Call the API with `@nulweld/http` (`web/app.tsx`)

```tsx
import { Component, Signal, createApp, inject } from '@nulweld/web';
import { createTypedClient, HttpError } from '@nulweld/http';
import { nulweldComponents, NcButton, NcCard, NcInput, NcLayout, TOAST_TOKEN } from '@nulweld/components';

interface TaskDto {
  id: string;
  title: string;
  status: 'todo' | 'in_progress' | 'done';
  priority: number;
  version: number;
}

interface TasksApi {
  tasks: {
    list: {
      method: 'GET';
      path: '/api/tasks';
      query?: { page?: number; pageSize?: number; status?: string };
      response: { items: TaskDto[]; total: number; page: number; pageSize: number };
    };
    create: {
      method: 'POST';
      path: '/api/tasks';
      body: { title: string; priority?: number };
      response: TaskDto;
    };
    remove: {
      method: 'DELETE';
      path: '/api/tasks/:id';
      params: { id: string };
      response: { deleted: true; id: string };
    };
  };
}

const api = createTypedClient<TasksApi>({
  baseUrl: '',
  routes: {
    tasks: {
      list: 'GET /api/tasks',
      create: 'POST /api/tasks',
      remove: 'DELETE /api/tasks/:id',
    },
  },
  onRequest(config) {
    const token = sessionStorage.getItem('access_token');
    if (token) config.headers.Authorization = `Bearer ${token}`;
  },
});

@Component()
class TasksPage extends Component {
  private readonly toast = inject(TOAST_TOKEN);

  @Signal() tasks: TaskDto[] = [];
  @Signal() title: string = '';

  afterViewInit() {
    void this.load();
  }

  private async load() {
    const res = await api.tasks.list({ query: { page: 1, pageSize: 20 } });
    this.tasks = res.items;
  }

  private addTask = async (ev: Event) => {
    ev.preventDefault();
    try {
      await api.tasks.create({ body: { title: this.title, priority: 2 } });
      this.title = '';
      await this.load();
    } catch (err) {
      const msg = err instanceof HttpError ? err.body?.detail || err.message : String(err);
      this.toast.show({ title: 'Error', message: msg, status: 'danger' });
    }
  };

  render() {
    return (
      <NcLayout>
        <NcCard title="Tasks">
          <form onSubmit={this.addTask}>
            <NcInput
              value={this.title}
              placeholder="New task title"
              onInput={(e: any) => { this.title = e.target.value; }}
            />
            <NcButton type="submit" status="primary">Add</NcButton>
          </form>
          <ul>
            {this.tasks.map((t) => (
              <li key={t.id}>
                {t.title} ({t.status})
                <NcButton
                  size="sm"
                  variant="ghost"
                  status="danger"
                  onClick={() => api.tasks.remove({ params: { id: t.id } }).then(() => this.load())}
                >
                  Delete
                </NcButton>
              </li>
            ))}
          </ul>
        </NcCard>
      </NcLayout>
    );
  }
}

createApp(TasksPage).use(nulweldComponents({ theme: 'default' })).mount('#app');
```

### Step 5 — Run & Test

```bash
# Run frontend + backend together with live reload and automatic API/WS proxying
node packages/cli/nulweld.mjs dev web --api server/main.ts --port 4200 --api-port 3000

# Or run the backend standalone with file watching
node packages/cli/nulweld.mjs server server/main.ts --watch --port 3000
```

---

## Where to Go Next

- **[Server Guide](./SERVER_GUIDE.md)** — DI & strict modules, routing, pipeline, Auth & RBAC, WebSockets/SSE, Scheduler, Logger, Testing, and optional Decorator mode.
- **[ORM Guide](./ORM_GUIDE.md)** — Entities, relations, QueryBuilder, `sql` template, ALS transactions, optimistic locking, scopes, drivers (SQLite/PostgreSQL/MySQL), migrations, and seeders.
- **[Schema & RPC Guide](./SCHEMA_AND_RPC.md)** — `@nulweld/schema` validation, Standard Schema v1 interop, JSON Schema export, and `@nulweld/http` typed RPC clients.
- **[DevTools & Admin Guide](./DEVTOOLS_AND_ADMIN.md)** — `@nulweld/devtools` portal and `@nulweld/admin` RBAC-hardened CRUD & TSX extensions.
- **[CLI & Deployment Guide](./CLI_AND_DEPLOYMENT.md)** — Full `@nulweld/cli` reference, single-port production deployments, Node 24 LTS checklist, and security hardening.
