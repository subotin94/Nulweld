# `@nulweld/server` (`packages/server/`) — Agent API Reference

Zero-dependency, NestJS-inspired backend framework for Node.js 24 LTS (compatible with Node 22.21+ via feature detection). Pure ES Modules, zero external dependencies.

Import via `@nulweld/server` (or relative path `../server/index.js`). Testing utilities live at `@nulweld/server/testing` (`../server/testing.js`); optional decorator compiler lives at `@nulweld/server/register` (`../server/register.mjs`).

## 1. DI Container & Strict Module Encapsulation (`di.js`, `module.js`, `metadata.js`)

| Export | Signature | Behavior |
|---|---|---|
| `createToken` | `createToken<T>(description?) => InjectionToken<T>` | Creates a unique Symbol DI token. |
| `defineModule` | `defineModule({ name, imports?, controllers?, providers?, exports?, global?, middleware?, gateways? })` | Declares a module with strict provider encapsulation. |
| `defineService` | `defineService({ name?, token?, scope?, setup() })` or `defineService(Class, { scope? })` | Defines a zero-compile injectable service. |
| `inject` | `inject<T>(Token, { optional? }?) => T` | Synchronous DI resolution active inside class fields/constructors, `setup()`, and `useFactory()`. |
| `forwardRef` | `forwardRef(() => Target)` | Defers circular module or provider references; non-deferred cycles throw `CircularDependencyError`. |
| `Scope` | `SINGLETON \| TRANSIENT \| REQUEST` | Provider lifecycle scope. Prefer `SINGLETON` + `RequestContext` to avoid scope contagion. |
| `RequestContext` | `inject(RequestContext)` | `AsyncLocalStorage`-backed singleton exposing `{ requestId, traceId, user, tenantId, signal, startTime, store }`. |
| `ModuleRef` | `inject(ModuleRef)` | Runtime container lookup (`get(Token)`, `resolve(Token)`). |

- **Strict Encapsulation:** A module can only inject providers declared in its own `providers`, exported by directly imported modules, or exported by `global: true` modules. Violations fail fast at boot with `DiEncapsulationError`.
- **Lifecycle order (5 phases):** `onModuleInit()` (`onInit()`) -> `onApplicationBootstrap()` -> traffic -> `beforeApplicationShutdown(signal)` -> `onModuleDestroy()` (`onDestroy()`) -> `onApplicationShutdown(signal)` (reverse topological order). Supported on classes (interfaces + `@OnModuleInit`/`@OnInit`/`@OnApplicationBootstrap`/`@BeforeApplicationShutdown`/`@OnModuleDestroy`/`@OnDestroy`/`@OnApplicationShutdown` method decorators), `defineModule`/`defineController`/`defineService` descriptors & `setup()` results, and fluent `app.onModuleInit`/`app.onInit`/`app.onApplicationBootstrap`/`app.onBootstrap`/`app.beforeApplicationShutdown`/`app.onModuleDestroy`/`app.onDestroy`/`app.onApplicationShutdown`/`app.onShutdown`.
- **Introspection:** `app.getModuleGraph()` returns JSON-serializable module/provider/controller metadata for `@nulweld/devtools`.
- **Shared Decorator Metadata (`metadata.js`):** All `Symbol.for('nulweld.*')` keys are read seamlessly alongside `defineModule`/`defineController`/`static inject`/`static __nulweldParamTypes`.

## 2. Controllers, Routing & Adapters (`controller.js`, `router.js`, `http-adapter.js`, `http2-adapter.js`)

| Export | Behavior |
|---|---|
| `defineController(prefix, { tags?, version?, guards?, interceptors?, pipes?, filters?, setup() })` | Zero-compile controller with `inject()` inside `setup()`. |
| `route.{get,post,put,patch,delete,head,options}(path, configOrHandler)` | Typed route builder accepting `{ summary, status, headers, params, query, body, response, guards, interceptors, pipes, filters, public, roles, permissions, handler }`. |
| `Router` | Per-method Radix Tree (`:param`, `*wildcard`) + `URLPattern` (with Node 22 fallback) for regex-constrained paths; automatic `404` / `405` + `Allow` header & `HEAD -> GET` fallback. |
| `NodeHttpAdapter` / `NodeHttp2Adapter` | Bridges `node:http`/`https` & `node:http2` <-> Web `Request`/`Response` with streaming & graceful in-flight draining. |
| `app.fetch(requestOrPath, init?)` | Socketless in-memory execution through the entire request pipeline (zero TCP ports). |
| `app.getRouteManifest()` | Serializes routes, guards, RBAC metadata, and `@nulweld/schema` descriptors for `@nulweld/devtools`. |

## 3. Pipeline, Validation & RFC 9457 Exceptions (`pipeline.js`, `exceptions.js`)

Execution order: `RequestContext (ALS)` -> `Middleware` -> `Route Match` -> `Guards (canActivate)` -> `Async Onion Interceptors (intercept(ctx, next))` -> `Pipes / Schema Validation` -> `Handler` -> `Exception Filters`.

- `ValidationPipe`: validates via `@nulweld/schema` (`safeParse`) OR Standard Schema v1 (`~standard`).
- Built-in pipes: `UuidPipe`, `ParseIntPipe`, `ParseFloatPipe`, `ParseBoolPipe`, `DefaultValuePipe`.
- `HttpException` hierarchy: `BadRequestException` (400), `UnauthorizedException` (401), `ForbiddenException` (403), `NotFoundException` (404), `MethodNotAllowedException` (405), `ConflictException` (409), `PayloadTooLargeException` (413), `UnsupportedMediaTypeException` (415), `UnprocessableEntityException` (422), `TooManyRequestsException` (429), `InternalServerErrorException` (500), `ServiceUnavailableException` (503).
- Auto-maps `SchemaValidationError` -> 400 (`issues`), `OptimisticLockError` -> 409, `EntityNotFoundError` -> 404 into RFC 9457 `application/problem+json` with `requestId` and `instance`.

## 4. Batteries-Included Modules & Observability

- **Logger (`logger.js`):** Vite-inspired minimal-luxe ANSI dev formatter (dimmed timestamps, foreground glyph+tag badges `● INF`/`▲ WRN`/`✖ ERR`/`◆ DBG`/`◈ SQL`, cyan `[Context]`, `#requestId`, colorized `key=value` metadata, rail-framed error stacks, rounded `logger.banner(...)` startup cards, HTTP latency bars, slow-SQL highlight) + JSON prod formatter with ALS enrichment and recursive sensitive-key redaction.
- **`ConfigModule` (`config.js`):** Loads `.env` via `process.loadEnvFile()` + validates at boot against `@nulweld/schema` / Standard Schema v1; provides `ConfigService`.
- **Security (`security.js`):** `securityHeaders()`, `cors()`, `bodyParser()` (strict byte limits + recursive `__proto__`/`constructor`/`prototype` rejection), `rateLimit()` (`MemoryRateLimitStore` + pluggable `RateLimitStore` + `RateLimit-*`/`Retry-After`), `resolveClientIp()` (shared `trustProxy` resolution; `createServer({ trustProxy })` sets `ctx.ip`).
- **Per-route throttling (`throttle.js`):** `@Throttle({ limit, ttlMs })`, `@SkipThrottle()`, `ThrottleGuard` (keyed by client IP + handler, `X-RateLimit-*` + `Retry-After`, `ThrottlerException` 429). Never key on unvalidated forwarded headers: IP resolution goes through `resolveClientIp()`.
- **NestJS parity (0.2.0):** `createParamDecorator`, `@Redirect` (targets restricted to site paths / absolute `http(s)`), `applyDecorators`, `createServer({ postStatus, errorFormat: 'problem' | 'nest', parseBodyBeforeGuards })`, `ctx.readBody()`, `HttpException` `body` option + `toNestBody()`, logger `verbose`/`fatal`. Defaults are unchanged (POST 200, problem details, guards before body parsing).
- **`AuthModule` (`auth.js`):** `JwtService` (`HS256`/`RS256`/`EdDSA`, strict `algorithms` allowlist, `timingSafeEqual`), `PasswordService` (`crypto.scrypt`), HMAC-signed HttpOnly cookies, `AuthGuard`, `Public`, `RequireRoles`, `RequirePermissions`, `RequireAnyPermission`.
- **Realtime (`realtime.js`):** `sse(asyncGenOrFn, opts?)` + zero-dep RFC 6455 `WebSocketServer` & `defineGateway(path, opts)` (rooms, broadcast, guards, heartbeats, `maxPayloadBytes`, handshake `authenticate(token, ctx)` via `Authorization: Bearer` or `?token=` with failure close `4001`, `{event,data}` routing via `events`).
- **Raw body (`pipeline.js`):** per-route opt-in `rawBody: true | { maxBytes }` / `@RawBodyCapture()` => `ctx.rawBody` Buffer before guards (HMAC).
- **OpenAPI (`openapi.js`):** opt-in `OpenApiModule.forRoot({ path?, info?, servers?, guards? })`, `app.getOpenApiDocument()`, `generateOpenApiDocument(routes, opts)` => OpenAPI 3.1 from route metadata + `@nulweld/schema`.
- **Events & Scheduler (`events.js`, `scheduler.js`):** `EventBus` (ALS-preserving `emit`/`emitAsync`) + `SchedulerModule` (intervals & 5-field cron with `AbortSignal` & non-overlap).
- **Health, Metrics, ORM & Static/SSR (`health.js`, `metrics.js`, `orm.js`, `static-ssr.js`):** `HealthModule` (`/health/live`, `/health/ready`), `MetricsModule` (`GET /metrics` zero-dep Prometheus v0.0.4 exposition via `MetricsRegistry`/`MetricsService` with bounded `maxSeriesPerMetric` `__overflow__` cardinality protection, security-by-default guards/public posture, auto `diagnostics_channel` HTTP/ORM/WS telemetry, `perf_hooks.monitorEventLoopDelay` & memory gauges, optional `registerDataSource(ds)` pool gauges, clean `onModuleDestroy()` teardown, plus duck-typed `createOpenTelemetryBridge({ tracer?, meter?, channels? })`), `OrmModule` (`forRoot`/`forRootAsync`/`forFeature`), `StaticAssetsModule` (path-traversal safe + immutable hashed cache), `SsrModule` (`forRoot` & DI-enabled `forRootAsync`), and unified `WebAppModule` (`forRoot` / `forRootAsync` with `mode: 'spa' | 'ssr' | 'auto'` coordinating hashed static assets + SPA fallback or SSR with zero `index.html`/API shadowing). `@nulweld/server/register` also compiles `.tsx`/`.jsx`, stubs `.scss`/`.css`, and resolves workspace `@nulweld/*` packages for Node SSR.
- **Diagnostics Channels:** `nulweld:http:request`, `nulweld:di:resolve`, `nulweld:ws:message`.
- **Testing (`testing.js`):** `createTestingModule(meta).overrideProvider(Token).useValue(mock).compile()` + socketless `.fetch()` / `.request()` + `[Symbol.asyncDispose]()`.
