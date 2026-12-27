# `@nulweld/server` Developer Guide

`@nulweld/server` is a **zero-dependency, NestJS-inspired backend framework** built on **Node.js 24 LTS** (compatible with Node v22.21.1+ via built-in feature detection). It provides strict modular Dependency Injection, high-speed Radix + `URLPattern` routing, a Web Standard `Request`/`Response` pipeline, built-in security & auth primitives, SSE and RFC 6455 WebSockets, structured logging, socketless testing, and an optional zero-dep decorator compiler.

---

## 1. Bootstrapping & Application Lifecycle

Create and start a server with `createServer(AppModule, options?)`:

```ts
import { createServer, securityHeaders, cors } from '@nulweld/server';
import { AppModule } from './app.module.ts';

const app = await createServer(AppModule, {
  adapter: 'http',                // 'http' | 'http2' | custom NodeHttpAdapter / NodeHttp2Adapter
  globalPrefix: '',               // optional prefix (e.g. '/api') applied to all controller routes
  versionPrefix: 'v',             // URI versioning prefix (e.g. '/v1/...')
  logger: { context: 'Api', level: 'info', format: 'auto' },
  accessLog: true,                // emit formatted HTTP access logs per request
  exposeInternalErrors: false,    // keep false in production so 500s hide stack/internal details
  bodyOptions: { maxBytes: 1024 * 1024 },
  shutdownHooks: true,            // trap SIGINT/SIGTERM for graceful shutdown
  drainTimeoutMs: 10_000,         // max wait for in-flight HTTP requests during close()
  autoInit: false,                // set false if registering middleware/global hooks before init()
});

app.use(securityHeaders());
app.use(cors({ origin: ['https://app.example.com'], credentials: true }));

await app.init();
const info = await app.listen({ port: 3000, host: '127.0.0.1' });
app.logger.info(`Listening on ${info.url}`);
```

> **Gotcha — `autoInit: false`:** By default (`autoInit: true`), `createServer()` compiles the module graph and calls `onModuleInit()` / `onApplicationBootstrap()` immediately. If you call `app.use(...)`, `app.useGlobalGuards(...)`, `app.useGlobalInterceptors(...)`, `app.useGlobalPipes(...)`, or `app.useGlobalFilters(...)`, pass `autoInit: false`, register your middleware/hooks, and then call `await app.init()`.

### Deterministic 5-Phase Lifecycle Order

Implement any of the optional lifecycle interfaces (`OnModuleInit` / `OnInit`, `OnApplicationBootstrap`, `BeforeApplicationShutdown`, `OnModuleDestroy` / `OnDestroy`, `OnApplicationShutdown`) or attach lifecycle method decorators (`@OnModuleInit()`, `@OnInit()`, `@OnApplicationBootstrap()`, `@BeforeApplicationShutdown()`, `@OnModuleDestroy()`, `@OnDestroy()`, `@OnApplicationShutdown()`) on providers, controllers, gateways, or modules — OR register hooks directly on `defineModule` / `defineController` / `defineService` descriptors or fluently on `app` (`app.onInit()`, `app.onBootstrap()`, `app.beforeApplicationShutdown()`, `app.onDestroy()`, `app.onShutdown()`):

1. **Boot:** `onModuleInit()` / `onInit()` (topological dependency order) → `onApplicationBootstrap()`
2. **Traffic:** HTTP/1.1, HTTP/2, SSE, and WebSocket traffic served
3. **Shutdown (`app.close(signal)` or `await using app = ...`):** Stop accepting new connections → drain in-flight requests → `beforeApplicationShutdown(signal)` → `onModuleDestroy()` / `onDestroy()` → `onApplicationShutdown(signal)` (**reverse** topological order, so services stop before `OrmModule` destroys the database pool).

`ResolveServerApp` implements `[Symbol.asyncDispose]()`, so `await using app = await createServer(AppModule)` automatically closes the server and cleans up pools on scope exit.

---

## 2. Dependency Injection & Strict Module Encapsulation

`@nulweld/server` enforces **strict NestJS-style module encapsulation**: a module can only inject providers declared in its own `providers`, exported by a directly imported module, or exported by a `global: true` module. Accessing a non-exported provider fails fast at boot with `DiEncapsulationError`.

### Defining Tokens, Services & Modules

```ts
import {
  createToken,
  defineModule,
  defineService,
  forwardRef,
  inject,
  ModuleRef,
  RequestContext,
  Scope,
} from '@nulweld/server';

// 1. Typed Symbol injection token
export interface MailerConfig { from: string; }
export const MAILER_CONFIG = createToken<MailerConfig>('MAILER_CONFIG');

// 2. Class service using Angular-style synchronous inject() — 100% erasable TS
export class MailerService {
  private readonly cfg = inject(MAILER_CONFIG);
  private readonly reqCtx = inject(RequestContext);

  send(to: string, subject: string) {
    return {
      from: this.cfg.from,
      to,
      subject,
      requestId: this.reqCtx.requestId,
    };
  }
}

// 3. Function-style service via defineService()
export const ClockService = defineService({
  name: 'ClockService',
  scope: Scope.SINGLETON,
  setup() {
    return { now: () => new Date() };
  },
});

// 4. Module with strict exports + dynamic forRoot / forRootAsync pattern
export const MailerModule = {
  forRoot(config: MailerConfig) {
    return {
      module: defineModule({ name: 'MailerModule' }),
      providers: [
        { provide: MAILER_CONFIG, useValue: config },
        MailerService,
        ClockService,
      ],
      exports: [MailerService, ClockService], // MAILER_CONFIG stays encapsulated!
    };
  },

  forRootAsync(opts: {
    imports?: any[];
    inject?: any[];
    useFactory: (...args: any[]) => MailerConfig | Promise<MailerConfig>;
    global?: boolean;
  }) {
    return {
      module: defineModule({ name: 'MailerModule', global: opts.global }),
      global: opts.global,
      imports: opts.imports ?? [],
      providers: [
        { provide: MAILER_CONFIG, inject: opts.inject ?? [], useFactory: opts.useFactory },
        MailerService,
      ],
      exports: [MailerService],
    };
  },
};
```

### Supported Provider Forms

| Form | Example | Notes |
| --- | --- | --- |
| Class shorthand | `OrdersService` | Registered under its own constructor token (`SINGLETON` by default). |
| `defineService` | `ClockService` | Registers `descriptor.provide` token with `useFactory`. |
| `ClassProvider` | `{ provide: RepoToken, useClass: SqlRepo, scope?: Scope.SINGLETON }` | Swap implementations cleanly behind a token. |
| `ValueProvider` | `{ provide: API_KEY, useValue: 'secret' }` | Static value / constant. |
| `FactoryProvider` | `{ provide: DB, inject: [ConfigService], useFactory: async (cfg) => ... }` | Supports `async` factories and `{ token, optional: true }` entries; `inject()` also works inside `useFactory`. |
| `ExistingProvider` | `{ provide: AliasToken, useExisting: RealToken }` | Zero-overhead alias to an existing provider. |

### `inject()`, `forwardRef()`, `Scope`, `RequestContext` & `ModuleRef`

- **`inject(Token, { optional?: true, defaultValue? })`:** Valid inside class field initializers, class constructors, `defineService.setup()`, `defineController.setup()`, `defineGateway.setup()`, and `useFactory()`. Throws if called outside an active injection context.
- **Decorator & Zero-Compile Injection Parity:** Combine `@Injectable({ scope })`, constructor parameter types, `@Inject(TOKEN)`, `@Optional()`, `static inject = [...]`, or `inject(TOKEN)` seamlessly across the same module graph.
- **`forwardRef(() => Target)`:** Breaks intentional circular references between modules or providers. Non-deferred cycles fail fast with `CircularDependencyError` (`.cycle: string[]`).
- **Scopes (`Scope.SINGLETON`, `Scope.TRANSIENT`, `Scope.REQUEST`):**
  - `SINGLETON` (default): one instance per container; participates in all 5 lifecycle hooks.
  - `TRANSIENT`: fresh instance on every injection or `await moduleRef.resolve(Token)`.
  - `REQUEST`: fresh instance per HTTP request stored inside `RequestContext` (`AsyncLocalStorage`), deduplicated across concurrent async resolves within the same request and automatically GC'd when the request ends.
  - **Strict Scope-Contagion Protection:** Injecting a `Scope.REQUEST` provider directly into a `Scope.SINGLETON` service or controller fails fast with `DI Scope Error: Cannot inject REQUEST-scoped provider "<Token>" into SINGLETON "<Consumer>"`. From a `SINGLETON`, resolve `REQUEST`-scoped services per request via `await this.moduleRef.resolve(MyRequestService)` (or inject `RequestContext` directly). A `Scope.REQUEST` provider (or `@Injectable({ scope: Scope.REQUEST })` guard/interceptor/pipe) may directly inject other `Scope.REQUEST` providers.
  - **Best practice:** Prefer `Scope.SINGLETON` + `inject(RequestContext)` to keep per-request allocations near zero.
- **`RequestContext`:** Automatically populated via `AsyncLocalStorage` (`requestContextStorage`) on every request:
  - `requestId` (from incoming `X-Request-Id` or generated UUID)
  - `traceId`, `user`, `tenantId`, `signal` (`AbortSignal`), `startTime`, `store` (`Map`), plus `.get(key)` / `.set(key, val)`.
- **`ModuleRef`:** Inject `ModuleRef` for dynamic runtime lookups via `moduleRef.get(Token, { strict?, optional? })` (sync singletons, strict encapsulation by default) or `await moduleRef.resolve(Token, { optional? })` (`REQUEST`, `TRANSIENT`, and async `useFactory` providers).

```ts
import { Injectable, Controller, Get, Scope, ModuleRef, RequestContext, inject } from '@nulweld/server';

@Injectable({ scope: Scope.REQUEST })
export class RequestAuditBuffer {
  private readonly reqCtx = inject(RequestContext);
  private readonly entries: string[] = [];

  record(event: string) {
    this.entries.push(`${this.reqCtx.requestId}:${event}`);
  }

  snapshot() {
    return { requestId: this.reqCtx.requestId, entries: [...this.entries] };
  }
}

@Controller('/api/audit-demo')
export class AuditDemoController {
  constructor(private readonly moduleRef: ModuleRef) {}

  @Get('/')
  async run() {
    // Both resolves within the same HTTP request return the exact same RequestAuditBuffer instance
    const a = await this.moduleRef.resolve(RequestAuditBuffer);
    const b = await this.moduleRef.resolve(RequestAuditBuffer);
    a.record('step-1');
    b.record('step-2');
    return a.snapshot();
  }
}
```

---

## 3. Controllers & Radix / `URLPattern` Routing

Define controllers with `defineController(prefix, options)` and `route.{get,post,put,patch,delete,head,options}(path, configOrHandler)`:

```ts
import { defineController, route, inject, AuthGuard, RequirePermissions } from '@nulweld/server';
import { s } from '@nulweld/schema';
import { OrdersService } from './orders.service.ts';

export const OrdersController = defineController('/api/orders', {
  name: 'OrdersController',
  tags: ['Orders'],
  version: '1',                  // optional -> mounted at /v1/api/orders (or omit for unversioned)
  guards: [AuthGuard],           // controller-level guards
  setup() {
    const orders = inject(OrdersService);

    return {
      list: route.get('/', {
        summary: 'List paginated orders',
        query: s.object({
          page: s.coerce.number().int().min(1).default(1),
          pageSize: s.coerce.number().int().min(1).max(100).default(20),
        }),
        guards: [RequirePermissions('orders.read')],
        handler: ({ query }) => orders.list(query.page, query.pageSize),
      }),

      getOne: route.get('/:id', {
        summary: 'Fetch order by UUID',
        params: s.object({ id: s.string().uuid() }),
        guards: [RequirePermissions('orders.read')],
        handler: ({ params }) => orders.findById(params.id),
      }),

      create: route.post('/', {
        summary: 'Create draft order',
        status: 201,
        headers: { 'X-Order-Version': '1' },
        body: s.object({
          orderNumber: s.string().trim().min(2).max(64),
          customerId: s.string().uuid(),
        }),
        guards: [RequirePermissions('orders.write')],
        handler: ({ body, user }) => orders.create(body, user?.email),
      }),
    };
  },
});
```

### Routing Behavior

- **Fast Radix Tree:** Static segments match before `:param` segments, which match before `*wildcard` catch-alls.
- **Regex / Constrained Routes via `URLPattern`:** Paths containing regex constraints (e.g. `/:id(\\d+)`) automatically compile via global `URLPattern` (with `URLPatternCompat` fallback on Node 22).
- **Automatic HTTP Semantics:**
  - Unknown path → RFC 9457 `404 Not Found`.
  - Known path, wrong HTTP method → RFC 9457 `405 Method Not Allowed` with an accurate `Allow` header.
  - `HEAD` requests automatically fall back to matching `GET` routes and strip the response body while preserving headers.
- **Return Value Normalization:** Return a plain object/array (serialized as `application/json`), a string (`text/plain`), `Uint8Array`/`Buffer` (`application/octet-stream`), `null`/`undefined` (or `204 No Content`), or a native Web `Response` (including streaming `Response` / `sse()`).

---

## 4. Request Execution Pipeline

Every request flows through a deterministic 7-stage pipeline:

```text
Incoming Request
  1. RequestContext (AsyncLocalStorage: requestId, traceId, signal, startTime)
  2. Middleware (global app.use() + module middleware, path/exclude filtered)
  3. Route Match (Router: 404 / 405 + HEAD -> GET fallback)
  4. Guards (global -> controller -> route: canActivate(ctx))
  5. Interceptors — before (global -> controller -> route: async onion intercept(ctx, next))
  6. Schema Validation & Pipes (params, query, body, headersSchema + global/controller/route pipes)
  7. Route Handler -> Interceptors (after) -> Response normalization
     (Any thrown error in stages 2-7 -> Exception Filters -> RFC 9457 application/problem+json)
```

### Middleware

Middleware uses `(ctx: ExecutionContext, next: () => Promise<any>)` and can be scoped with `path` / `exclude` patterns (strings, RegExp, or arrays):

```ts
app.use(
  async (ctx, next) => {
    const start = performance.now();
    const res = await next();
    ctx.setHeader('X-Response-Time', `${(performance.now() - start).toFixed(1)}ms`);
    return res;
  },
  { path: '/api/*', exclude: ['/api/health'] },
);
```

### Guards (`CanActivate`)

Guards return `true` (allow), `false` (auto-throws `403 ForbiddenException`), or throw a custom `HttpException` (e.g. `401 UnauthorizedException`):

```ts
import { ForbiddenException, type CanActivate, type ExecutionContext } from '@nulweld/server';

export class TenantHeaderGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const tenantId = ctx.getHeader('x-tenant-id');
    if (!tenantId) throw new ForbiddenException('Missing X-Tenant-Id header');
    ctx.tenantId = tenantId;
    return true;
  }
}
```

### Async Onion Interceptors (`ResolveInterceptor`)

Interceptors wrap handler execution with pure async/await (zero RxJS required):

```ts
import type { ResolveInterceptor, ExecutionContext } from '@nulweld/server';

export class EnvelopeInterceptor implements ResolveInterceptor {
  async intercept(ctx: ExecutionContext, next: () => Promise<any>) {
    const data = await next();
    if (data instanceof Response) return data;
    return { data, requestId: ctx.requestId };
  }
}
```

### Pipes & Validation (`ValidationPipe` + Built-in Pipes)

Route `params`, `query`, `body`, and `headersSchema` are automatically validated via `validateWithSchema()` supporting both `@nulweld/schema` and **Standard Schema v1** (`~standard`: Zod, Valibot, ArkType). Additional pipes can be attached globally, per-controller, per-route, or per-parameter in decorator mode:

| Built-in Pipe | Behavior |
| --- | --- |
| `ValidationPipe` | Validates against `@nulweld/schema` (`safeParse`) or any Standard Schema v1 (`~standard`) schema; throws `400 BadRequestException` with structured `issues`. |
| `UuidPipe` | Validates RFC UUID format; throws `400 BadRequestException` otherwise. |
| `ParseIntPipe` | Parses strict base-10 integers; rejects floats/garbage with `400`. |
| `ParseFloatPipe` | Parses finite floating-point numbers; rejects `NaN`/`Infinity` with `400`. |
| `ParseBoolPipe` | Coerces `boolean` (`true`/`false`) or strings `'true'`/`'1'`/`'false'`/`'0'`; rejects arbitrary strings with `400`. |
| `DefaultValuePipe(val)` | Substitutes `val` when input is `undefined` or `null`. |

### Exception Filters & RFC 9457 `HttpException` Hierarchy

All unhandled exceptions pass through registered filters (route → controller → global → `DefaultExceptionFilter`) and serialize as **RFC 9457 `application/problem+json`**:

```json
{
  "type": "https://nulweld.dev/errors/bad-request",
  "title": "Bad Request",
  "status": 400,
  "detail": "Validation failed for body",
  "instance": "/api/orders",
  "requestId": "9a1c3f1a-...",
  "issues": [
    { "path": ["orderNumber"], "code": "too_small", "message": "String must contain at least 2 character(s)" }
  ]
}
```

| Exception Class | Status | Extra Constructor Argument / Behavior |
| --- | --- | --- |
| `HttpException(status, detail?, opts?)` | custom | Base class (`.toProblemDetails()`, `.headers`, `.issues`, `.type`). |
| `BadRequestException` | `400` | Also auto-mapped from `SchemaValidationError`. |
| `UnauthorizedException` | `401` | Missing/invalid JWT or credentials. |
| `ForbiddenException` | `403` | Guard denial, missing role/permission, or `ScopeError`. |
| `NotFoundException` | `404` | Also auto-mapped from `@nulweld/orm`'s `EntityNotFoundError`. |
| `MethodNotAllowedException` | `405` | Accepts `allowMethods: string[]` to populate `Allow` header. |
| `ConflictException` | `409` | Also auto-mapped from `@nulweld/orm`'s `OptimisticLockError`. |
| `PayloadTooLargeException` | `413` | Thrown by `bodyParser()` when `maxBytes` is exceeded. |
| `UnsupportedMediaTypeException` | `415` | Thrown when `allowedContentTypes` rejects a `Content-Type`. |
| `UnprocessableEntityException` | `422` | Semantic domain validation failures. |
| `TooManyRequestsException` | `429` | Accepts `retryAfterSec: number` to set `Retry-After` header. |
| `InternalServerErrorException` | `500` | Default fallback for unknown errors (hides detail when `exposeInternalErrors: false`). |
| `ServiceUnavailableException` | `503` | Returned by `/health/ready` when any readiness indicator fails. |

---

## 5. `ConfigModule` & `ConfigService`

`ConfigModule.forRoot()` loads `.env` files via Node's native `process.loadEnvFile()` (via `loadEnvFileSafe()`) and validates/coerces variables at boot before opening sockets or DB pools:

```ts
import { ConfigModule, ConfigService, defineModule, inject } from '@nulweld/server';
import { s } from '@nulweld/schema';

const EnvSchema = s.object({
  NODE_ENV: s.enum(['development', 'test', 'production'] as const).default('development'),
  PORT: s.coerce.number().int().min(0).max(65535).default(3000),
  DATABASE_URL: s.string().min(1),
  JWT_SECRET: s.string().min(32),
});

export const AppModule = defineModule({
  name: 'AppModule',
  imports: [
    ConfigModule.forRoot({
      envFilePath: '.env',     // string | string[] | false (defaults to cwd .env if present)
      schema: EnvSchema,       // @nulweld/schema or any Standard Schema v1 validator
      defaults: { PORT: '3000' },
      global: true,            // default: true
    }),
  ],
});

class SomeService {
  private readonly config = inject(ConfigService);
  port() {
    return this.config.getOrThrow('PORT'); // typed & coerced number
  }
}
```

If validation fails, boot aborts immediately with `ConfigValidationError` listing every invalid or missing key.

---

## 6. Security Middleware

All five built-in security middlewares are pure Web-Standard functions exported directly from `@nulweld/server`:

```ts
import { securityHeaders, cors, csrf, bodyParser, rateLimit, MemoryRateLimitStore } from '@nulweld/server';

app.use(securityHeaders({
  contentTypeOptions: 'nosniff',
  frameOptions: 'DENY',                   // 'DENY' | 'SAMEORIGIN' | false
  referrerPolicy: 'no-referrer',
  crossOriginOpenerPolicy: 'same-origin',
  crossOriginResourcePolicy: 'same-origin',
  hsts: { maxAge: 31_536_000, includeSubDomains: true },
  contentSecurityPolicy: {
    'default-src': ["'self'"],
    'script-src': ["'self'"],
  },
}));

app.use(cors({
  origin: ['https://app.example.com'],    // string | string[] | RegExp | boolean | (origin, ctx) => boolean | string
  methods: ['GET', 'POST', 'PATCH', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id', 'X-CSRF-Token'],
  credentials: true,
  maxAge: 600,
}));

app.use(csrf({
  // Combines Fetch Metadata (`Sec-Fetch-Site`) + `Origin` / `Referer` validation on unsafe HTTP methods,
  // plus optional HMAC-SHA256 signed double-submit cookie/header verification when `secret` is supplied.
  secret: process.env.CSRF_SECRET,        // optional: enables signed cookie (`csrf-token`) + `x-csrf-token` / `_csrf` validation
  cookieName: 'csrf-token',               // default: 'csrf-token'
  headerName: 'x-csrf-token',             // default: 'x-csrf-token'
  bodyField: '_csrf',                     // default: '_csrf'
  allowedOrigins: ['https://app.example.com'],
  allowSameSite: false,                   // default: false (blocks cross-subdomain same-site unless explicitly allowed)
  requireOrigin: false,                   // set true to require Origin or Sec-Fetch-Site on unsafe methods
  trustProxy: false,                      // set true behind reverse proxies using X-Forwarded-Proto / X-Forwarded-Host
  skip: (ctx) => ctx.pathname.startsWith('/health'),
}));

app.use(bodyParser({
  maxBytes: 1024 * 1024,                  // 1 MiB default (also maxJsonBytes, maxTextBytes, maxUrlencodedBytes)
  maxMultipartBytes: 5 * 1024 * 1024,     // 5 MiB default
  allowedContentTypes: ['application/json', 'multipart/form-data'],
}));

app.use(rateLimit({
  windowMs: 60_000,
  limit: 120,                             // emits RateLimit-Limit / RateLimit-Remaining / RateLimit-Reset & Retry-After
  store: new MemoryRateLimitStore(),      // plug in Redis/SQLite via custom RateLimitStore interface
  keyGenerator: (ctx) => ctx.user?.id || ctx.ip,
  skip: (ctx) => ctx.pathname.startsWith('/health'),
}));
```

> **Security Invariant:** `bodyParser()` and `safeJsonParse()` / `safeParseSearchParams()` recursively reject `__proto__`, `constructor`, and `prototype` keys in JSON bodies, URL-encoded forms, multipart uploads, and query strings with `400 Bad Request`. Streaming bodies that exceed `maxBytes` immediately cancel the stream and return `413 Payload Too Large`.

---

## 7. `AuthModule` & Declarative RBAC

`AuthModule` provides zero-dependency JWT signing/verification, scrypt password hashing, HMAC-signed cookies, and RBAC guards built exclusively on `node:crypto`:

```ts
import {
  AuthModule,
  AuthGuard,
  ConfigService,
  JwtService,
  PasswordService,
  Public,
  RequireRoles,
  RequirePermissions,
  RequireAnyPermission,
  setSignedCookie,
  getSignedCookie,
} from '@nulweld/server';

// Configure synchronously or asynchronously (e.g. reading secrets from ConfigService)
AuthModule.forRootAsync({
  global: true,
  inject: [ConfigService],
  useFactory: (config: ConfigService) => ({
    jwt: {
      algorithm: 'HS256',         // 'HS256' | 'RS256' | 'EdDSA'
      algorithms: ['HS256'],      // strict verification allowlist (immune to alg:none & key confusion)
      secret: config.getOrThrow('JWT_SECRET'),
      expiresIn: '8h',
      issuer: 'my-api',
      audience: 'my-clients',
      clockToleranceSec: 5,
    },
    password: { N: 16384, r: 8, p: 1, keyLength: 64, saltBytes: 16 },
    cookieName: 'session_jwt',    // optional cookie fallback alongside Authorization: Bearer
    cookieSecret: config.get('COOKIE_SECRET'),
    validateUser: (payload, ctx) => ({
      ...payload,
      id: payload.sub,
      hasRole: (role: string) => payload.role === role,
      hasPermission: (perm: string) => payload.permissions?.includes(perm),
    }),
  }),
});
```

### Asymmetric JWTs (`RS256` & `EdDSA`)

Pass PEM strings, `Buffer`s, or `crypto.KeyObject`s via `privateKey` and `publicKey`:

```ts
const jwt = new JwtService({
  algorithm: 'EdDSA',
  privateKey: ed25519PrivateKeyPem,
  publicKey: ed25519PublicKeyPem,
  expiresIn: '15m',
});
```

### Password Hashing (`PasswordService`) & Signed Cookies

```ts
const passwords = inject(PasswordService);
const hash = await passwords.hash('S3cretP@ss!');            // scrypt + 16-byte random salt
const ok = await passwords.verify('S3cretP@ss!', hash);      // crypto.timingSafeEqual

// Signed HttpOnly cookies
setSignedCookie(ctx, 'sid', token, cookieSecret, {
  httpOnly: true,
  secure: true,
  sameSite: 'Lax',
  path: '/',
  maxAge: 3600,
});
const verified = getSignedCookie(ctx, 'sid', cookieSecret);  // string | null
```

### Declarative RBAC Guards

| Helper | Behavior |
| --- | --- |
| `AuthGuard` | Reads `Authorization: Bearer <jwt>` (or configured signed/unsigned `cookieName`), verifies JWT against strict `algorithms` allowlist, populates `ctx.user` and `RequestContext.user`, and skips when route/controller is marked `public: true` or `Public()`. Throws `401 UnauthorizedException` on missing/invalid tokens. |
| `Public()` | Marks a route/controller public so global or controller-level `AuthGuard` bypasses authentication. |
| `RequireRoles('ADMIN', 'MANAGER')` | Allows if `ctx.user` matches required role(s); otherwise throws `403 ForbiddenException`. |
| `RequirePermissions('orders.write', 'orders.confirm')` | Requires **ALL** listed permissions; otherwise throws `403 ForbiddenException`. |
| `RequireAnyPermission('orders.read', 'orders.admin')` | Requires **AT LEAST ONE** listed permission; otherwise throws `403 ForbiddenException`. |

---

## 8. Realtime: SSE & Native RFC 6455 WebSockets

### Server-Sent Events (`sse()`)

`sse(source, options?)` wraps any `AsyncIterable` or `(signal: AbortSignal) => AsyncIterable` into a streaming `text/event-stream` Web `Response` with automatic heartbeats, `retry:` directives, and cleanup when `ctx.signal` aborts:

```ts
import { defineController, route, sse } from '@nulweld/server';

export const TickerController = defineController('/api/events', {
  setup() {
    return {
      stream: route.get('/stream', {
        handler: (ctx) =>
          sse(
            async function* (signal) {
              let seq = 0;
              while (!signal.aborted) {
                yield { id: ++seq, event: 'tick', data: { time: new Date().toISOString() } };
                await new Promise((r) => setTimeout(r, 2000));
              }
            },
            { signal: ctx.signal, heartbeatMs: 15_000, retry: 3000 },
          ),
      }),
    };
  },
});
```

### RFC 6455 WebSockets (`defineGateway`)

`@nulweld/server` ships a native RFC 6455 WebSocket server with zero external packages (`ws` not needed). Register gateways in a module's `gateways: [OrdersGateway]` array (or via `app.registerGateway(OrdersGateway)`):

```ts
import { defineGateway, inject, Logger } from '@nulweld/server';
import { RealtimeAuthGuard } from './realtime-auth.guard.ts';

export const OrdersGateway = defineGateway('/ws/orders', {
  name: 'OrdersGateway',
  guards: [RealtimeAuthGuard],     // runs BEFORE 101 Switching Protocols; rejects with 401/403
  maxPayloadBytes: 64 * 1024,      // DoS protection per frame/message
  heartbeatIntervalMs: 30_000,     // automatic Ping/Pong dead-socket eviction
  setup() {
    const logger = inject(Logger).child('OrdersGateway');

    return {
      onConnect(client, gw) {
        client.join('orders');
        client.sendJson({ type: 'connected', clientId: client.id, user: client.user?.email });
        logger.info('WS connected', { clientId: client.id, total: gw.clients.size });
      },
      onMessage(client, data, gw) {
        if (typeof data === 'string' && data === 'ping') {
          client.sendJson({ type: 'pong' });
          return;
        }
        gw.to('orders').emit({ from: client.id, payload: data }, { exclude: client });
      },
      onDisconnect(client, { code, reason }) {
        logger.info('WS closed', { clientId: client.id, code, reason });
      },
      onError(client, err) {
        logger.error('WS error', err);
      },
    };
  },
});
```

---

## 9. `EventBus`, `SchedulerModule`, `Logger`, `HealthModule`, `OrmModule`, Static & SSR

### `EventBus`

Always available via `inject(EventBus)` (or `app.eventBus`). Preserves the active `AsyncLocalStorage` `RequestContext`:

```ts
const bus = inject(EventBus);
const unsubscribe = bus.on<{ orderId: string }>('orders.confirmed', (evt) => { ... });
bus.emit('orders.confirmed', { orderId: '123' });       // synchronous fan-out
await bus.emitAsync('orders.confirmed', { orderId: '123' }); // awaits all async listeners
```

### `SchedulerModule` & `SchedulerService`

Runs interval and 5-field cron (`minute hour dom month dow`) background jobs with **non-overlap protection by default** and graceful `AbortSignal` cancellation during `beforeApplicationShutdown`:

```ts
import { SchedulerModule, SchedulerService, inject } from '@nulweld/server';

SchedulerModule.forRoot({
  jobs: [
    {
      name: 'cleanup-sessions',
      cron: '*/15 * * * *',        // every 15 minutes
      allowOverlap: false,         // default: skips if previous run is still active
      handler: async (signal) => {
        if (signal.aborted) return;
        // perform cleanup
      },
    },
    {
      name: 'metrics-flush',
      intervalMs: 30_000,
      runImmediately: false,
      handler: async (signal) => { /* ... */ },
    },
  ],
});

// Runtime inspection & manual trigger via SchedulerService
const scheduler = inject(SchedulerService);
scheduler.listJobs();
await scheduler.trigger('cleanup-sessions');
```

### Styled ANSI / JSON `Logger`

Automatically formats aligned, colorized ANSI logs in development (`pretty`) and newline-delimited JSON in production (`json`, or `format: 'auto'`):

- Levels: `'debug' | 'sql' | 'info' | 'warn' | 'error' | 'silent'`.
- Methods: `.child(context)`, `.debug()`, `.info()`, `.log()`, `.warn()`, `.error()`, `.http({ method, path, status, durationMs, requestId?, bytes? })`, `.sql(query, { params?, durationMs?, slowThresholdMs? })`.
- **Automatic ALS enrichment:** Attaches `requestId`, `traceId`, and `tenantId` from `RequestContext`.
- **Recursive redaction:** Automatically redacts sensitive keys (`password`, `passwordHash`, `token`, `authorization`, `secret`, `cookie`, etc., customizable via `redactKeys`).

### `HealthModule` & `HealthService`

Mounts Kubernetes-ready probes (`GET /health/live` and `GET /health/ready`, customizable via `path`, `livePath`, `readyPath`):

```ts
import { HealthModule, HealthService, inject, type OnModuleInit } from '@nulweld/server';
import { DataSource } from '@nulweld/orm';

HealthModule.forRoot({
  path: '/health',
  timeoutMs: 3000,
  indicators: [
    { name: 'memory', check: () => ({ status: 'up', rssMb: Math.round(process.memoryUsage().rss / 1e6) }) },
  ],
});

// Or register indicators dynamically from a provider with DI access:
class DbHealthRegistrar implements OnModuleInit {
  private readonly health = inject(HealthService);
  private readonly ds = inject(DataSource);

  onModuleInit() {
    this.health.registerIndicator('database', async () =>
      (await this.ds.ping())
        ? { status: 'up', details: { dialect: this.ds.dialect.name } }
        : { status: 'down', error: 'Database unreachable' },
    );
  }
}
```

`/health/ready` returns `200 OK` when all indicators report healthy, or `503 Service Unavailable` when any indicator fails or times out.

### `OrmModule`

Integrates `@nulweld/orm` with DI and graceful shutdown (`onModuleDestroy` closes the DB pool):

- `OrmModule.forRoot(options)` — initializes `DataSource` and registers `DataSource`, `EntityManager`, `DATA_SOURCE_TOKEN`, `ENTITY_MANAGER_TOKEN`, `ORM_OPTIONS`, and repositories for `options.entities`.
- `OrmModule.forRootAsync({ imports?, inject?, useFactory, global? })` — initializes `DataSource` from async factories (e.g. `ConfigService`).
- `OrmModule.forFeature([OrderEntity, CustomerEntity])` — registers entity repositories injectable via `inject(getRepositoryToken(OrderEntity))` (or `getOrmRepositoryToken(OrderEntity)`).

### `WebAppModule`, `StaticAssetsModule` & `SsrModule`

Host your compiled Nulweld SPA or server-rendered `.tsx` `@nulweld/web` app on the **exact same Node port** as your API with zero `index.html` or API route shadowing using `WebAppModule` (or the standalone `StaticAssetsModule` and `SsrModule`):

```ts
import path from 'node:path';
import { createApp } from '@nulweld/web';
import { WebAppModule, StaticAssetsModule, SsrModule } from '@nulweld/server';
import { App } from '../web/app.tsx'; // compiled natively in Node via @nulweld/server/register & AOT-compiled in `nulweld build --api`

// 1. Recommended: Unified single-port SPA hosting (serves isolated dist/client/)
WebAppModule.forRoot({
  mode: 'spa',
  root: path.resolve('dist/client'),
  prefix: '/',
  index: 'index.html',
  maxAge: 3600,
});

// 2. Recommended: Unified single-port SSR + hashed static assets with DI (`forRootAsync`)
WebAppModule.forRootAsync({
  inject: [OrdersService],
  useFactory: (ordersService: OrdersService) => ({
    mode: 'ssr',
    root: path.resolve('dist/client'),
    templatePath: path.resolve('dist/client/index.html'),
    render: async (ctx) => {
      const orders = await ordersService.list();
      const state = { orders, initialPath: ctx.pathname };
      const html = createApp(App).renderToString({ ssrState: state });
      return { html, head: '<title>Nulweld SSR</title>', state };
    },
  }),
});

// 3. Standalone lower-level modules (also supports `SsrModule.forRootAsync({ inject, useFactory })`)
StaticAssetsModule.forRoot({
  root: path.resolve('dist/client'),
  prefix: '/assets',
  immutablePattern: /\.[a-f0-9]{8,}\./i,
  dotfiles: 'deny',
});
SsrModule.forRoot({
  templatePath: path.resolve('dist/client/index.html'),
  afterRoutes: true, // let controller routes handle matches before SSR renders 404 HTML routes
  render: async (ctx) => ({ html: createApp(App).renderToString(), state: { initialPath: ctx.pathname } }),
});
```

### `node:diagnostics_channel` Telemetry

Subscribe with zero coupling for APM / OpenTelemetry exporters:

| Channel Name | Exported Symbol | Published Payload |
| --- | --- | --- |
| `'nulweld:http:request'` | `httpRequestChannel` | `{ method, pathname, status, durationMs, requestId, traceId }` |
| `'nulweld:di:resolve'` | `diResolveChannel` | `{ token, module, scope, cached, durationMs }` |
| `'nulweld:ws:message'` | `wsMessageChannel` | `{ gateway, path, clientId, isBinary, bytes }` |
| `'nulweld:orm:query'` | `ORM_QUERY_CHANNEL` (in `@nulweld/orm`) | `{ sql, params, durationMs, dialect, rowCount, entity, operation, inTransaction, error? }` |

---

## 10. Socketless Testing (`@nulweld/server/testing`)

`@nulweld/server/testing` lets you boot modules, swap providers/guards with mocks, and execute requests through the full HTTP pipeline **in memory with zero open TCP sockets**:

```ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createTestingModule } from '@nulweld/server/testing';
import { AuthGuard } from '@nulweld/server';
import { OrdersModule, OrdersService } from './orders.module.ts';

describe('OrdersController', () => {
  it('lists orders with mocked service and bypassed AuthGuard', async () => {
    await using mod = await createTestingModule({
      imports: [OrdersModule],
    })
      .overrideProvider(OrdersService)
      .useValue({
        list: async () => ({ items: [{ id: '1', orderNumber: 'ORD-1' }], total: 1, page: 1, pageSize: 20 }),
      })
      .overrideGuard(AuthGuard)
      .useValue({
        canActivate(ctx: any) {
          ctx.user = { id: 'u1', permissions: ['orders.read'] };
          return true;
        },
      })
      .compile();

    // High-level helper (.request) or standard Web fetch (.fetch)
    const res = await mod.request<{ items: any[]; total: number }>('/api/orders?page=1');
    assert.equal(res.status, 200);
    assert.equal(res.json?.total, 1);

    // Or test directly with Request/Response via app.fetch()
    const rawRes = await mod.fetch('/api/orders', { method: 'GET' });
    assert.equal(rawRes.status, 200);
  });
});
```

`TestingModuleBuilder` also supports `.overrideProvider(Token).useClass(...)` / `.useFactory(...)`, `.setLogger(logger)`, `.withOptions(opts)`, `.use(middleware)`, and `.useGlobalGuards/Interceptors/Pipes/Filters(...)`.

---

## 11. Optional Zero-Dependency Decorator Mode

Prefer classic NestJS/TypeORM class decorators and constructor parameter-type DI? `@nulweld/server` includes a **zero-dependency lexer & recursive-descent decorator compiler** loaded via Node's native `module.registerHooks` (`@nulweld/server/register`) — and lowered ahead-of-time by `nulweld build <webDir> --api <entry>` for zero production overhead!

### How to Enable Decorator Mode

```bash
# Development (standalone backend)
node packages/cli/nulweld.mjs server server/main.ts --watch --decorators

# Development (full-stack dev + proxy)
node packages/cli/nulweld.mjs dev web --api server/main.ts --decorators

# Direct Node execution
node --import @nulweld/server/register server/main.ts

# Production build (AOT lowers decorators & strips TS -> plain dist/server/*.js)
node packages/cli/nulweld.mjs build web --api server/main.ts --out dist
node dist/server/main.js
```

### Complete Decorated Example

```ts
import {
  Module,
  Injectable,
  Inject,
  Optional,
  Controller,
  Get,
  Post,
  HttpCode,
  Header,
  Param,
  Query,
  Body,
  UseGuards,
  RequirePermissions,
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  DeleteDateColumn,
  VersionColumn,
} from '@nulweld/server/decorators';
import { AuthGuard, OrmModule, ValidationPipe, UuidPipe } from '@nulweld/server';
import { getRepositoryToken, type Repository } from '@nulweld/orm';
import { s } from '@nulweld/schema';

@Entity('tasks')
export class Task {
  @PrimaryGeneratedColumn('uuidv7')
  id!: string;

  @Column({ type: 'varchar', length: 160 })
  title!: string;

  @VersionColumn()
  version!: number;

  @CreateDateColumn()
  createdAt!: Date;

  @DeleteDateColumn()
  deletedAt!: Date | null;
}

const CreateTaskSchema = s.object({ title: s.string().min(2).max(160) });

@Injectable()
export class TasksService {
  // Constructor parameter properties (`private readonly`) AND parameter-type DI are compiled automatically!
  constructor(
    @Inject(getRepositoryToken(Task)) private readonly repo: Repository<Task>,
    @Optional() @Inject('AUDIT_HOOK') private readonly audit?: (msg: string) => void,
  ) {}

  findAll(limit = 20) {
    return this.repo.find({ take: limit });
  }

  findOne(id: string) {
    return this.repo.findOneBy({ id });
  }

  async create(title: string) {
    const task = await this.repo.insert({ title });
    this.audit?.(`Created ${task.id}`);
    return task;
  }
}

@Controller('/api/tasks')
@UseGuards(AuthGuard)
export class TasksController {
  // Emits static __nulweldParamTypes = [TasksService] automatically (zero reflect-metadata!)
  constructor(private readonly tasksService: TasksService) {}

  @Get('/')
  @RequirePermissions('tasks.read')
  list(@Query('limit') limit?: string) {
    return this.tasksService.findAll(limit ? Number(limit) : 20);
  }

  @Get('/:id')
  @RequirePermissions('tasks.read')
  getOne(@Param('id', UuidPipe) id: string) {
    return this.tasksService.findOne(id);
  }

  @Post('/')
  @HttpCode(201)
  @Header('X-Created-By', 'nulweld-decorators')
  @RequirePermissions('tasks.write')
  create(@Body(new ValidationPipe(CreateTaskSchema)) body: { title: string }) {
    return this.tasksService.create(body.title);
  }
}

@Module({
  imports: [OrmModule.forFeature([Task])],
  controllers: [TasksController],
  providers: [TasksService],
  exports: [TasksService],
})
export class TasksModule {}
```

### Important Decorator Mode Rules & Gotchas

1. **Use value imports (not `import type`) for constructor-injected classes:** Because `import type { TasksService }` is erased from runtime JS, constructor param-type DI needs a real runtime class reference (`import { TasksService } from './tasks.service.ts'`). The compiler emits a clear warning if it detects an `import type` used in a constructor parameter type.
2. **Interoperable with zero-compile code:** Both `defineModule`/`defineController`/`defineEntity` and `@Module`/`@Controller`/`@Entity` write to the exact same `Symbol.for('nulweld.*')` metadata keys (`MODULE_META`, `CONTROLLER_META`, `ROUTES_META`, `ENTITY_META`, etc.), so you can freely mix both styles in one application.
3. **Full list of exported decorators in `@nulweld/server/decorators`:**
   - **DI & Modules:** `@Module`, `@Global`, `@Injectable`, `@Inject`, `@Optional`
   - **Lifecycle:** `@OnModuleInit`, `@OnInit`, `@OnApplicationBootstrap`, `@BeforeApplicationShutdown`, `@OnModuleDestroy`, `@OnDestroy`, `@OnApplicationShutdown`
   - **Controllers & Routes:** `@Controller`, `@Get`, `@Post`, `@Put`, `@Patch`, `@Delete`, `@Head`, `@Options`, `@HttpCode`, `@Header`, `@Version`
   - **Route Params:** `@Param`, `@Query`, `@Body`, `@Headers`, `@Req`, `@Ctx`
   - **Pipeline & Auth:** `@UseGuards`, `@UseInterceptors`, `@UsePipes`, `@UseFilters`, `@SetMetadata`, `@Public`, `@RequireRoles`, `@RequirePermissions`, `@RequireAnyPermission`
   - **ORM:** `@Entity`, `@Column`, `@PrimaryColumn`, `@PrimaryGeneratedColumn`, `@CreateDateColumn`, `@UpdateDateColumn`, `@DeleteDateColumn`, `@VersionColumn`, `@Version`, `@ManyToOne`, `@OneToMany`, `@OneToOne`, `@ManyToMany`, `@Index`
