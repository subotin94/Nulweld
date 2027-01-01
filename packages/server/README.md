# `@nulweld/server`

[Website & Docs](https://nulweld.dev/docs/server-kernel) · [npm (`@nulweld/server`)](https://www.npmjs.com/package/@nulweld/server) · [GitHub Repository](https://github.com/subotin94/Nulweld) · [Issues](https://github.com/subotin94/Nulweld/issues)

**Zero-dependency, NestJS-inspired backend framework for Node.js 24 LTS — strict DI modules, `inject()`, Radix + `URLPattern` router, HTTP/1.1 & HTTP/2 adapters, Guards/Interceptors/Pipes/Filters, `ConfigModule`, Security middleware, `AuthModule` + RBAC, SSE & RFC 6455 WebSockets, `EventBus`, `SchedulerModule`, styled `Logger`, `OrmModule`, `HealthModule`, Static/SSR, optional decorator compiler, and socketless testing.**

- **0 External Dependencies** (`dependencies: {}`, `devDependencies: {}`, `engines.node >= 24.0.0`)
- **Zero-Compile Native TypeScript** — runs directly under Node type stripping (`defineModule`, `defineController`, `defineService`, `inject()`), plus opt-in zero-dep decorators (`@nulweld/server/decorators` + `@nulweld/server/register`)
- **Web Platform First** — native Web `Request` / `Response`, `URLPattern`, `AbortSignal`, `AsyncLocalStorage`, `node:crypto`, and `node:diagnostics_channel`

---

## Installation & Entrypoints

```bash
npm install @nulweld/server @nulweld/schema
# Optional peer packages:
npm install @nulweld/orm @nulweld/web
```

| Subpath | Purpose |
| --- | --- |
| `@nulweld/server` | Core runtime (`createServer`, DI, routing, pipeline, Config, Security, Auth, Realtime, Events, Scheduler, Health, Logger, ORM, Static/SSR) |
| `@nulweld/server/testing` | `createTestingModule`, provider/guard overrides, socketless `fetch()` & `request()` |
| `@nulweld/server/decorators` | Runtime decorators (`@Module`, `@Controller`, `@Injectable`, `@Get`, `@Post`, `@Param`, `@Body`, `@UseGuards`, ORM decorators, etc.) |
| `@nulweld/server/register` | Zero-dep `module.registerHooks` loader for running decorated `.ts`/`.mts` directly (`node --import @nulweld/server/register server.ts`) |
| `@nulweld/server/metadata` | Shared `Symbol.for('nulweld.*')` metadata keys |

---

## Quick Start

### Zero-Compile Native TypeScript (Default)

Runs directly on Node 24+ with zero build step (`node server.ts` or `npx nulweld server server.ts --watch`):

```ts
import { s } from '@nulweld/schema';
import {
  createServer,
  defineModule,
  defineController,
  route,
  inject,
  Logger,
} from '@nulweld/server';

const CreateTaskSchema = s.object({
  title: s.string().trim().min(2).max(120),
});

class TasksService {
  private readonly logger = inject(Logger).child('TasksService');
  private readonly tasks: Array<{ id: number; title: string }> = [];

  list() {
    return this.tasks;
  }

  create(title: string) {
    const task = { id: this.tasks.length + 1, title };
    this.tasks.push(task);
    this.logger.info('Task created', { id: task.id });
    return task;
  }
}

const TasksController = defineController('/api/tasks', {
  tags: ['Tasks'],
  setup() {
    const tasks = inject(TasksService);
    return {
      list: route.get('/', () => tasks.list()),
      create: route.post('/', {
        status: 201,
        body: CreateTaskSchema,
        handler: ({ body }) => tasks.create(body.title),
      }),
    };
  },
});

export const AppModule = defineModule({
  name: 'AppModule',
  controllers: [TasksController],
  providers: [TasksService],
});

const app = await createServer(AppModule, { accessLog: true, shutdownHooks: true });
await app.listen({ port: 4000, host: '127.0.0.1' });
```

### Optional Decorator Syntax (`--decorators` / `@nulweld/server/register`)

Prefer classic NestJS decorators with constructor parameter injection? Import from `@nulweld/server/decorators` and preload `@nulweld/server/register`:

```ts
import { createServer } from '@nulweld/server';
import { Module, Controller, Injectable, Get, Post, Body } from '@nulweld/server/decorators';

@Injectable()
class GreetingService {
  hello(name: string) {
    return { message: `Hello, ${name}!` };
  }
}

@Controller('/api/greet')
class GreetingController {
  constructor(private readonly greetings: GreetingService) {}

  @Get('/')
  index() {
    return this.greetings.hello('Nulweld');
  }

  @Post('/')
  custom(@Body() body: { name: string }) {
    return this.greetings.hello(body.name);
  }
}

@Module({ controllers: [GreetingController], providers: [GreetingService] })
class AppModule {}

const app = await createServer(AppModule);
await app.listen(4000);
```

Run directly with zero `tsc` or Babel:

```bash
node --import @nulweld/server/register server.ts
# or via @nulweld/cli:
npx nulweld server server.ts --watch --decorators
```

For production, `npx nulweld build web --api server.ts --out dist` (passing your frontend `<webDir>`) lowers decorators ahead of time into plain ESM `.js`.

---

## DI Container & Strict Module Encapsulation

- **Tokens & Services:** `createToken<T>('MY_TOKEN')`, `defineService({ name, token, scope, setup })`, class / value / factory / existing providers, `forwardRef(() => Target)` for circular dependencies (non-deferred cycles throw `CircularDependencyError`).
- **Synchronous `inject()`:** Call `inject(Token)` (or `inject(Token, { optional: true })`) inside class fields, constructors, `controller.setup()`, `service.setup()`, or `useFactory()`.
- **Strict Encapsulation:** A module can only inject providers declared in its own `providers`, exported by directly imported modules, or exported by `global: true` modules. Violations fail fast at boot with `DiEncapsulationError`.
- **Scopes & `RequestContext`:** `Scope.SINGLETON` (default), `Scope.TRANSIENT`, `Scope.REQUEST`. Prefer `SINGLETON` services paired with `inject(RequestContext)` (`AsyncLocalStorage`-backed `{ requestId, traceId, user, tenantId, signal, startTime, store }`) to avoid request-scope contagion.
- **Lifecycle Order:** `onModuleInit()` → `onApplicationBootstrap()` → traffic → `beforeApplicationShutdown(signal)` → `onModuleDestroy()` (reverse topological order).
- **Introspection:** `ModuleRef` (`get()`, `resolve()`), `app.getModuleGraph()`, and `app.getRouteManifest()`.

---

## Controllers, Routing & Request Pipeline

- **Routing:** Per-method Radix Tree (`:param`, `*wildcard`) + `URLPattern` (with Node 22 fallback) for regex-constrained paths; automatic `404`, `405` + `Allow` header, `HEAD → GET` fallback, URI versioning (`version` + `versionPrefix`), and `InferRoutes<typeof AppModule>`.
- **Pipeline Order:** `RequestContext (ALS)` → `Middleware` → `Route Match` → `Guards (CanActivate)` → `Async Onion Interceptors (ResolveInterceptor)` → `Pipes & Schema Validation` → `Handler` → `Exception Filters`.
- **Built-In Pipes:** `ValidationPipe` (`@nulweld/schema` & Standard Schema v1 `~standard`), `UuidPipe`, `ParseIntPipe`, `ParseFloatPipe`, `ParseBoolPipe`, `DefaultValuePipe`.
- **RFC 9457 Exceptions (`application/problem+json`):** `HttpException` plus `BadRequestException` (400), `UnauthorizedException` (401), `ForbiddenException` (403), `NotFoundException` (404), `MethodNotAllowedException` (405), `ConflictException` (409), `PayloadTooLargeException` (413), `UnsupportedMediaTypeException` (415), `UnprocessableEntityException` (422), `TooManyRequestsException` (429), `InternalServerErrorException` (500), and `ServiceUnavailableException` (503). Automatically maps `SchemaValidationError` → 400 (`issues`), `OptimisticLockError` → 409, and `EntityNotFoundError` → 404 with `requestId` and `instance`.
- **Transports:** `NodeHttpAdapter` (HTTP/1.1 & HTTPS) and `NodeHttp2Adapter` (`adapter: 'http2'`, optional `tls` and `allowHTTP1`) with graceful in-flight draining (`drainTimeoutMs`).

---

## Batteries-Included Modules & Middleware

### `ConfigModule` & `ConfigService`

Loads `.env` files via Node's `process.loadEnvFile()` (`loadEnvFileSafe`) and validates/coerces at boot before ports or DB pools open:

```ts
ConfigModule.forRoot({
  envFilePath: '.env', // string | string[] | false
  schema: s.object({
    PORT: s.coerce.number().int().default(4000),
    JWT_SECRET: s.string().min(32),
  }),
  global: true,
});
// Inject anywhere: const config = inject(ConfigService); config.getOrThrow('JWT_SECRET');
```

### Security Middleware

```ts
import { securityHeaders, cors, bodyParser, rateLimit, MemoryRateLimitStore } from '@nulweld/server';

app.use(securityHeaders({ frameOptions: 'SAMEORIGIN' }));
app.use(cors({ origin: ['https://app.example.com'], credentials: true }));
app.use(bodyParser({ maxJsonBytes: 1_048_576 })); // Recursive __proto__/constructor/prototype rejection
app.use(rateLimit({ windowMs: 60_000, limit: 120, store: new MemoryRateLimitStore() }));
```

### Per-Route Throttling (`@Throttle`, `@SkipThrottle`, `ThrottleGuard`)

`rateLimit()` is one budget per client for the whole app. `ThrottleGuard` counts per client **and per handler**, with limits declared next to the route:

```ts
import { Controller, Post, Get, Throttle, SkipThrottle, ThrottleGuard } from '@nulweld/server';

app.useGlobalGuards(new ThrottleGuard({ limit: 120, ttlMs: 60_000 })); // default for every route

@Controller('/auth')
class AuthController {
  @Post('/login')
  @Throttle({ limit: 5, ttlMs: 60_000 }) // `{ default: { limit, ttl } }` is accepted too
  login() {}

  @Get('/status')
  @SkipThrottle()
  status() {}
}
```

Refused requests get `429` (`ThrottlerException`) with `Retry-After`; every counted response carries `X-RateLimit-Limit` / `-Remaining` / `-Reset`. Options: `store` (any `RateLimitStore`), `keyGenerator(ctx)`, `skipIf(ctx)`, `trustProxy`, `maxKeys`. The default store is in-memory and per process: pass a shared store when you run more than one instance.

### NestJS Migration Helpers

| Need | API |
| --- | --- |
| Custom parameter decorators | `createParamDecorator((data, ctx) => value)` → `@CurrentUser()`, `@CurrentUser('id', ParseIntPipe)` (factory may be async; pipes run on its result) |
| Redirects | `@Redirect('/login', 301)` (default 302); the handler may return `{ url, statusCode }`. Targets must be a site path or an absolute `http(s)` URL |
| Composed decorators | `applyDecorators(SetMetadata('audit', 'create'), HttpCode(202))` |
| `201` for POST | `createServer(AppModule, { postStatus: 201 })`. Default stays `200`; `@HttpCode()`, a route `status`, `ctx.setStatus()` and returned `Response`s always win |
| Nest error bodies | `createServer(AppModule, { errorFormat: 'nest' })` → `{ message, error, statusCode }` (`message` is an array for validation failures) instead of RFC 9457 problem details |
| Exact error body | `new HttpException(409, 'Conflict', { body: { code: 'DUPLICATE' } })` sends that body verbatim in either format |
| Client IP behind a proxy | `createServer(AppModule, { trustProxy: 1 })` sets `ctx.ip` from `X-Forwarded-For` (`true`/number of hops/function); off by default. `resolveClientIp()` is exported for custom code |
| Body in a guard | `await ctx.readBody()` inside the guard, or `createServer(AppModule, { parseBodyBeforeGuards: true })` to parse before guards on routes that declare a body. The default keeps authentication ahead of body parsing |
| Logger levels | `verbose` < `debug` < `sql` < `info` (`log`) < `warn` < `error` < `fatal`; `logger.verbose()`, `logger.fatal()` |
| `ValidationPipe({ transform: true })` | Accepted; validated values are always returned transformed |

### `AuthModule` & Declarative RBAC

- `JwtService`: `HS256`, `RS256`, `EdDSA` (Ed25519) via `node:crypto` with strict `algorithms` allowlist and `timingSafeEqual`.
- `PasswordService`: `crypto.scrypt` with random salt and constant-time verification.
- Signed HttpOnly cookie helpers: `signCookieValue`, `verifySignedCookie`, `setSignedCookie`, `getSignedCookie`.
- Declarative guards/decorators: `AuthGuard`, `Public()`, `RequireRoles(...)`, `RequirePermissions(...)`, `RequireAnyPermission(...)`.

```ts
AuthModule.forRoot({
  global: true,
  jwt: { algorithm: 'HS256', secret: process.env.JWT_SECRET!, expiresIn: '12h' },
  validateUser: (payload) => ({ ...payload, id: payload.sub }),
});
```

### Production posture (`isProductionEnv()`)

`isProductionEnv()` fails closed: the process is in production unless `NODE_ENV` is explicitly `development`, `dev`, `test`, `testing` or `local` (trimmed, case-insensitive). `staging`, `live`, typos and an **unset** `NODE_ENV` are all production, so a deployment that forgets the variable still hides internal error details (`exposeInternalErrors`), health-probe errors and SSE errors, uses `Secure` cookies and JSON logs, and keeps `@nulweld/devtools` and the `@nulweld/admin` unauthenticated dev option off. An unset `NODE_ENV` prints a one-time notice. `nulweld dev`, `nulweld server --watch` and `nulweld test` set `NODE_ENV` for the processes they start; an unset `NODE_ENV` under the Node test runner counts as `test`.

**Error passthrough:** a thrown error with a numeric `status` of 400-499 is sent with its message (the `http-errors` convention) unless it sets `expose: false`. A failed outbound `@nulweld/http` call (`HttpError`) is never mirrored: it becomes `502 Bad Gateway` with no upstream message, headers or body.

### Realtime: SSE & RFC 6455 WebSocket Gateways

- **Server-Sent Events:** Return `sse((signal) => asyncGenerator(signal), { signal: ctx.signal, heartbeatMs: 15_000, retry: 3000 })` from any route handler.
- **WebSocket Gateways:** Native RFC 6455 implementation (`WebSocketServer`, `WebSocketConnection`, `WebSocketGatewayRuntime`) with rooms (`client.join('orders')`, `gw.to('orders').emit(data)`), upgrade guards, heartbeats, and `maxPayloadBytes`:

```ts
export const OrdersGateway = defineGateway('/ws/orders', {
  guards: [AuthGuard],
  heartbeatIntervalMs: 30_000,
  setup() {
    return {
      onConnect(client) {
        client.join('orders');
        client.sendJson({ type: 'connected', clientId: client.id });
      },
      onMessage(client, data, gw) {
        gw.to('orders').broadcast(data, { exclude: client });
      },
    };
  },
});
```

**Global guards apply to upgrades:** guards registered with `app.useGlobalGuards(...)` run on every WebSocket upgrade before the gateway's own `guards`, exactly as they do for HTTP routes (a rejected upgrade gets `401`/`403`). Pass `public: true` to mark a gateway like a `@Public()` route so public-aware guards such as `AuthGuard` let it through; a gateway with `authenticate` is treated the same way, because it performs its own fail-closed handshake auth and browsers cannot send an `Authorization` header on an upgrade. HTTP middleware (`rateLimit()`, `cors()`, ...) does not run on upgrades.

**Handshake auth & `{event, data}` routing:** `authenticate(token, ctx)` receives the token from `Authorization: Bearer <token>` or `?token=` (`tokenQueryParam`) and returns the user or a falsy value. A rejected client completes the handshake and is closed with code `4001` / `'Unauthorized'` (`authCloseCode`, `authCloseReason`), since browsers cannot read an HTTP 401 on a failed upgrade. `events: { name: (client, data, gw) => result }` routes JSON `{"event","data"}` messages (a defined return value is sent back as `{event, data}`; unknown/invalid messages get an `error` event unless `onMessage` is set).

### Raw Request Body (HMAC / Webhooks, Opt-In)

`route.post('/hooks', { rawBody: true, guards: [HmacGuard], handler })` (or `@RawBodyCapture({ maxBytes })`) exposes the exact bytes as `ctx.rawBody` (`Buffer`) to guards, pipes and the handler; normal JSON/form parsing still works. Bounded by `maxBytes` (default: `bodyOptions.maxBytes`, 1 MiB). Off by default.

### OpenAPI 3.1 Export (Opt-In)

`imports: [OpenApiModule.forRoot({ path: '/openapi.json', info: { title, version }, guards? })]` serves a document generated from route metadata (summary, tags, status, RBAC => `bearerAuth`) and `@nulweld/schema` `toJsonSchema()` for params/query/headers/body/response. Programmatic: `app.getOpenApiDocument(options)` / `generateOpenApiDocument(routes, options)`. Hide a route with `meta: { openapi: false }`.

### `EventBus` & `SchedulerModule`

- **`EventBus`:** Injectable singleton (`on`, `once`, `off`, `emit`, `emitAsync`) preserving `AsyncLocalStorage` request context.
- **`SchedulerModule`:** `SchedulerModule.forRoot({ jobs })` and injectable `SchedulerService` (`addInterval`, `addCron`, `trigger`, `remove`, `listJobs`) supporting 5-field cron expressions (`parseCronExpression`, `matchesCron`, `getNextCronDate`), `AbortSignal` cancellation on shutdown, and non-overlap protection.

### Styled `Logger`

ANSI-formatted dev output (aligned timestamps, level pills `VRB`/`DBG`/`SQL`/`INF`/`WRN`/`ERR`/`FTL`, cyan `[Context]`, `#requestId`, HTTP latency bars, slow-SQL highlighting) and structured JSON production output with automatic ALS correlation and recursive `redactKeys` masking (`logger.child('OrdersService')`, `logger.http(...)`, `logger.sql(...)`).

### `OrmModule`

Integrates `@nulweld/orm` (`DataSource`, `EntityManager`, `getOrmRepositoryToken`) with DI and reverse-topological graceful pool shutdown:

```ts
OrmModule.forRoot({ type: 'sqlite', database: ':memory:', entities: [OrderEntity], synchronize: true });
// Async via ConfigService:
OrmModule.forRootAsync({
  inject: [ConfigService],
  useFactory: (cfg) => ({ type: 'postgres', url: cfg.getOrThrow('DATABASE_URL'), entities: [OrderEntity] }),
});
// In feature modules:
OrmModule.forFeature([OrderEntity]);
```

### `HealthModule`

Mounts `/health/live` (liveness) and `/health/ready` (readiness with timeout-bounded indicators). Register custom probes via `HealthModule.forRoot({ path: '/health', indicators })` or `healthService.registerIndicator('database', checkFn)`.

### `StaticAssetsModule` & `SsrModule`

- `StaticAssetsModule.forRoot({ root, prefix?, spaFallback?, immutablePattern?, maxAge?, dotfiles: 'deny' })` — hardened against path traversal, dotfiles, and symlink escapes.
- `SsrModule.forRoot({ render, template?, templatePath?, path?, exclude? })` — streams or injects `@nulweld/web` SSR HTML into a template.

### Diagnostics Channels

Publishes structured telemetry on `node:diagnostics_channel`: `nulweld:http:request` (`httpRequestChannel`), `nulweld:di:resolve` (`diResolveChannel`), and `nulweld:ws:message` (`wsMessageChannel`).

---

## Testing (`@nulweld/server/testing`)

Execute the entire middleware/guard/interceptor/pipe/handler/filter pipeline **in memory with zero TCP sockets** via `app.fetch()` or `moduleRef.request()`:

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestingModule } from '@nulweld/server/testing';
import { AppModule, TasksService } from './app.module.ts';

test('POST /api/tasks creates a task without opening a socket', async () => {
  await using mod = await createTestingModule(AppModule)
    .overrideProvider(TasksService)
    .useValue({ list: () => [], create: (title: string) => ({ id: 1, title }) })
    .compile();

  const res = await mod.request('/api/tasks', {
    method: 'POST',
    json: { title: 'Ship v1' },
  });

  assert.equal(res.status, 201);
  assert.deepEqual(res.json, { id: 1, title: 'Ship v1' });
});
```

---

## Documentation & Links

- Full server guide (DI, pipeline, auth, realtime, decorators, testing): [Server Guide](../../docs/SERVER_GUIDE.md)
- Concise AI / API quick reference: [`AGENTS.md`](./AGENTS.md)
