# Nulweld Production Readiness Guide

A concise checklist and architecture reference for taking a Nulweld full-stack or API application into production on **Node.js 24 LTS**.

> **Zero-Dependency Core != No Ecosystem**
> Every `@nulweld/*` framework package ships with **0 external dependencies** and **0 install scripts**, keeping your framework supply chain tiny and auditable. **Your application** is standard Node.js 24 ESM — install any npm SDK your business needs (`stripe`, `@aws-sdk/client-s3`, `ioredis`, `pg`, `mysql2`, `@opentelemetry/api`, etc.) via `npm install` without friction.

---

## 1. Runtime & Security Hardening

### Fail-Closed `NODE_ENV` Posture
Set `NODE_ENV=production` explicitly in every container and process manager. `@nulweld/server`'s `isProductionEnv()` fails closed (any value other than `development`, `dev`, `test`, `testing`, or `local` activates production defaults):

- `exposeInternalErrors: false` — unhandled `500` responses hide stack traces and database errors.
- `DevToolsModule.forRoot()` — auto-disabled unless `enabled: true` is explicitly passed.
- `AdminModule.forRoot()` — requires a real `authGuard` (forbids `allowUnauthenticatedDevOnly: true`), enforces server-side `hiddenFields`/`readOnlyFields`, and validates mutation CSRF.
- `@nulweld/orm` `synchronize` — throws `ProductionSyncError` unless `allowUnsafeProductionSync: true` is explicitly set.
- `HealthService` — redacts internal probe errors on `/health/ready` (`exposeDetails: false`).
- `Logger` — emits structured JSON with recursive sensitive-key redaction.
- Signed and CSRF cookies — default to `Secure: true`.

### Baseline Hardened Bootstrap (`main.ts`)

```ts
import {
  AuthGuard,
  ConfigModule,
  HealthModule,
  MetricsModule,
  OrmModule,
  ThrottleGuard,
  cors,
  createServer,
  securityHeaders,
} from '@nulweld/server';
import { AppModule } from './app.module.ts';

const app = await createServer(AppModule, {
  autoInit: false,
  trustProxy: 1, // exact reverse-proxy hop count (false if exposed directly)
  exposeInternalErrors: false,
  accessLog: true,
  logger: { context: 'Api', level: process.env.LOG_LEVEL || 'info', format: 'auto' },
  bodyOptions: {
    maxBytes: 1024 * 1024,          // 1 MiB default cap
    maxJsonBytes: 512 * 1024,       // 512 KiB JSON cap
    maxMultipartBytes: 5 * 1024 * 1024,
    maxMultipartParts: 100,
    strictContentType: true,
  },
  shutdownHooks: true,
  drainTimeoutMs: 10_000,
  shutdownTimeoutMs: 10_000,
});

app.use(
  securityHeaders({
    frameOptions: 'DENY',
    hsts: { maxAge: 31_536_000, includeSubDomains: true },
    contentSecurityPolicy: {
      'default-src': ["'self'"],
      'frame-ancestors': ["'none'"],
      'base-uri': ["'self'"],
    },
  })
);

app.use(
  cors({
    origin: (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
    credentials: true,
    maxAge: 600,
  })
);

// Register ThrottleGuard BEFORE AuthGuard so floods are rejected before JWT/scrypt CPU work.
// Pass a shared RedisRateLimitStore when running >1 replica (see docs/recipes/horizontal-scaling-redis.md).
app.useGlobalGuards(
  new ThrottleGuard({ limit: 120, ttlMs: 60_000, trustProxy: 1 }),
  AuthGuard
);

await app.init();
await app.listen({ port: Number(process.env.PORT || 8080), host: process.env.HOST || '0.0.0.0' });
```

### Hardening Checklist
- **Boot-time env validation:** Use `ConfigModule.forRoot({ schema })` so missing `DATABASE_URL`, `JWT_SECRET` (or asymmetric `RS256`/`EdDSA` key pair), or `ALLOWED_ORIGINS` fail fast before opening a port.
- **Explicit JWT allowlist:** Configure `AuthModule.forRoot({ jwt: { algorithm: 'EdDSA' /* or 'RS256' | 'HS256' */, algorithms: ['EdDSA'], issuer: 'https://api.example.com', audience: 'my-app', expiresIn: '15m', ... } })`. Never accept unsigned or unexpected algorithms.
- **Tight route throttling:** Apply `@Throttle({ limit: 5, ttlMs: 60_000 })` to `/auth/login`, password reset, and OTP routes; use `@SkipThrottle()` only for internal health/metrics routes when appropriate.
- **Cookie-based mutations:** Add `csrf({ secret: process.env.CSRF_SECRET, trustProxy: true })` when browsers authenticate via cookies.
- **WebSocket origin & auth:** Configure explicit `allowedOrigins` (or rely on default same-origin CSWSH protection + `trustProxy: 1` behind TLS proxies), `maxPayloadBytes`, and `authenticate` / `guards` on every `defineGateway(...)`.
- **Database TLS:** Enable verified TLS (`ssl: { rejectUnauthorized: true }` or `sslmode=verify-full`) for PostgreSQL and MySQL connections.
- **Automated security & fault verification in CI:** Run the built-in 38-probe security suite (`tests/server/pentest.test.mjs`) and chaos fault-injection suite (`tests/fullstack/chaos-fault-injection.test.mjs`) on every PR (see [`.github/workflows/ci.yml`](../.github/workflows/ci.yml)).

---

## 2. Horizontal Scaling (Multi-Replica Deployments)

| Concern | Single-Instance Default | Multi-Replica Production Setup |
| --- | --- | --- |
| **Authentication** | Stateless `JwtService` (`HS256`/`RS256`/`EdDSA`) | Already stateless — share public verification key / JWKS or secret across replicas. |
| **Rate Limiting** | `MemoryRateLimitStore` (in-process LRU) | Inject a Redis-backed `RateLimitStore` (`increment(key, windowMs, limit)`) into `ThrottleGuard` and `rateLimit()`. See [Horizontal Scaling with Redis](recipes/horizontal-scaling-redis.md). |
| **WebSockets** | In-process `WebSocketGatewayRuntime` rooms | Fan out `broadcastToRoom()` across replicas via Redis Pub/Sub. See [Horizontal Scaling with Redis](recipes/horizontal-scaling-redis.md). |
| **Migrations** | `MigrationRunner.up()` | Automatically acquires a database-scoped advisory lock (`pg_advisory_lock` on Postgres, `GET_LOCK` on MySQL) and verifies SHA-256 checksums in `_nulweld_migrations`. Run as a dedicated pre-deploy step (`nulweld db:migrate` / K8s Job) rather than inside app startup. |
| **Proxy IP / Scheme** | `trustProxy: false` | Set `trustProxy: <hopCount>` (numeric hop count, boolean, or predicate) consistently on `createServer()`, `ThrottleGuard`, and `rateLimit()`, and `trustProxy: true` on `csrf()` and `defineGateway()`. |

---

## 3. Observability (Health, Metrics, Tracing & Logging)

### Health Probes (`HealthModule`)
Mount `HealthModule.forRoot(...)` to expose fast zero-I/O liveness (`/health/live`) and timeout-bounded readiness (`/health/ready`, returning `200` or `503`):

```ts
HealthModule.forRoot({
  path: '/health',
  livePath: '/live',
  readyPath: '/ready',
  timeoutMs: 3000,
  indicators: [
    { name: 'database', check: () => dataSource.ping() },
  ],
})
```

`HealthModule` marks its routes public by default when no `guards` are supplied and sets `Cache-Control: no-store`. In production, error strings and internal details are redacted automatically.

### Prometheus Metrics (`MetricsModule`)
Mount `MetricsModule.forRoot(...)` for zero-dependency Prometheus exposition (`text/plain; version=0.0.4; charset=utf-8`) with bounded label-series cardinality protection (`maxSeriesPerMetric`, mapping overflow labels to `__overflow__` so attacker-controlled paths cannot exhaust heap):

```ts
MetricsModule.forRoot({
  path: '/metrics',
  prefix: 'nulweld_',
  collectDefaultMetrics: true,   // RSS, heap used, event-loop lag p50/p99
  collectDiagnostics: true,      // nulweld:http:request, nulweld:orm:query, nulweld:ws:message
  maxSeriesPerMetric: 500,
  guards: [InternalMetricsGuard], // protect /metrics unless bound to a private scrape interface
})
```

Captured metrics include `http_requests_total`, `http_request_duration_seconds`, `orm_queries_total`, `orm_query_duration_seconds`, `ws_messages_total`, `process_resident_memory_bytes`, `nodejs_heap_size_used_bytes`, `nodejs_eventloop_lag_p50_seconds`, and `nodejs_eventloop_lag_p99_seconds`. `MetricsModule` unsubscribes all `diagnostics_channel` hooks and disables `monitorEventLoopDelay()` cleanly on `onModuleDestroy()`.

### OpenTelemetry & `node:diagnostics_channel`
`@nulweld/server` and `@nulweld/orm` publish zero-allocation telemetry events (skipped completely when no subscriber is attached) on four channels:

- `nulweld:http:request` — `{ method, pathname, route, status, durationMs, requestId, traceId }`
- `nulweld:orm:query` — `{ sql, params, durationMs, dialect, rowCount, entity, operation, inTransaction, error }`
- `nulweld:ws:message` — `{ gateway, path, clientId, isBinary, bytes }`
- `nulweld:di:resolve` — DI provider resolution telemetry

Use `createOpenTelemetryBridge({ tracer, meter })` from `@nulweld/server` to connect any `@opentelemetry/api` `Tracer` and `Meter` in 5 lines. See [Production Integrations](recipes/production-integrations.md#4-opentelemetry-tracing--metrics-via-diagnostics_channel).

### Structured JSON Production Logging & Redaction
`Logger` (`format: 'auto'`) switches to single-line JSON in production, automatically injects `requestId` and `traceId` from `AsyncLocalStorage` (`RequestContext`), strips ANSI/control characters to prevent log forging, and recursively redacts sensitive keys (`password`, `passwordHash`, `passphrase`, `authorization`, `token`, `accessToken`, `refreshToken`, `idToken`, `secret`, `apiKey`, `cookie`, `setCookie`, `creditCard`, `cvv`, `ssn`, `privateKey`, `databaseUrl`, plus custom `redactKeys`).

---

## 4. Graceful Shutdown & Zero-Downtime Rollouts

When `shutdownHooks: true` is passed to `createServer(...)` (or `app.enableShutdownHooks()` is called), `SIGTERM` and `SIGINT` execute `ResolveServerApp.close(signal)` in deterministic order:

1. **WebSocket teardown:** `wsServer.close()` sends RFC 6455 `1001 Going Away` close frames and stops gateway heartbeat timers.
2. **HTTP drain:** `adapter.close({ drainTimeoutMs })` stops accepting new connections and waits up to `drainTimeoutMs` (default `5000ms`) for in-flight HTTP responses to finish.
3. **Middleware cleanup:** Stops owned middleware timers (such as `MemoryRateLimitStore` pruning intervals).
4. **Reverse-order lifecycle hooks:** Runs `beforeApplicationShutdown(signal)` -> `onModuleDestroy()` -> `onApplicationShutdown(signal)` in reverse topological dependency order so feature services flush before `OrmModule` closes database pools.
5. **Hard deadline failsafe:** An unref'd guard timer forces process exit after `drainTimeoutMs + shutdownTimeoutMs` if a user hook hangs indefinitely.

In Kubernetes, pair a `5s` `preStop` sleep with `terminationGracePeriodSeconds: 30` (greater than `preStop + drainTimeoutMs + shutdownTimeoutMs`) so load balancers stop routing traffic before the pod drains. See [Kubernetes Deployment](recipes/k8s-deployment.yaml).

---

## 5. Database Driver Escape Hatches & Resilience

- **Native zero-dep drivers:** `@nulweld/orm` ships built-in `SqliteDriver` (`node:sqlite`), `PostgresDriver`, and `MysqlDriver` (with per-connection LRU prepared-statement caching via `maxCachedStatements`, default `128`, bounded packet caps, and automatic reconnect on dead sockets).
- **Battle-tested pool escape hatches:** Teams standardized on `pg` or `mysql2` can start on Day 1 with `adaptPgPool(pgPool)` or `adaptMysql2Pool(mysql2Pool)` from `@nulweld/orm` and switch to native zero-dep drivers anytime with zero repository or entity changes. See [Driver Escape Hatch (`pg` & `mysql2`)](recipes/driver-escape-hatch-pg-mysql2.md).
- **Transient deadlock/serialization retries:** Pass `{ retry: true }` (or `{ retry: { maxAttempts: 3, baseDelayMs: 25 } }`) to `dataSource.transaction(fn, { retry: true })` to automatically retry MySQL deadlocks/lock-wait timeouts (`1213`/`1205`), PostgreSQL serialization/deadlock errors (`40001`/`40P01`), and SQLite `SQLITE_BUSY` with jittered backoff.

---

## 6. Pre-Launch Sign-Off Checklist

- [ ] `NODE_ENV=production` set in container/orchestrator; `ConfigModule` validates all secrets at startup.
- [ ] `npm run audit`, `npm run lint`, `npm test` (including 38-probe `pentest.test.mjs`), and `npm run build:all` pass in CI.
- [ ] `synchronize` is disabled; migrations run via `nulweld db:migrate` in a pre-deploy step.
- [ ] `DevToolsModule` is disabled in production; `AdminModule` enforces an authenticated admin `authGuard`, `hiddenFields`, and audit logging.
- [ ] `securityHeaders()`, explicit-allowlist `cors()`, `bodyOptions`, and `ThrottleGuard` (backed by Redis for >1 replica) are active.
- [ ] Database connections enforce verified TLS (`rejectUnauthorized: true`).
- [ ] `/health/live`, `/health/ready`, `/metrics` (guarded/internal), OpenTelemetry export, and JSON log aggregation are wired.
- [ ] `shutdownHooks: true` is enabled and container `USER` is non-root (`node`) with `readOnlyRootFilesystem: true`.

---

## Production Recipes

| Recipe | Purpose |
| --- | --- |
| [Driver Escape Hatch (`pg` & `mysql2`)](recipes/driver-escape-hatch-pg-mysql2.md) | 10-line drop-in integration for `adaptPgPool` and `adaptMysql2Pool` with `@nulweld/orm` |
| [Horizontal Scaling with Redis](recipes/horizontal-scaling-redis.md) | Atomic `ioredis` `RateLimitStore` for `ThrottleGuard` / `rateLimit()` + multi-replica WebSocket Pub/Sub fanout |
| [Production Integrations](recipes/production-integrations.md) | Stripe webhook HMAC (`@RawBodyCapture()`), S3/R2 streaming uploads, OIDC / Microsoft Entra ID `RS256` JWKS auth, and OpenTelemetry tracing |
| [Dockerfile](recipes/Dockerfile) | Minimal non-root Node 24 Alpine production image with `/health/ready` healthcheck |
| [docker-compose.prod.yml](recipes/docker-compose.prod.yml) | Production MySQL 8.0 + pre-deploy migration runner + hardened Nulweld app stack |
| [k8s-deployment.yaml](recipes/k8s-deployment.yaml) | Kubernetes pre-deploy migration `Job`, rolling `Deployment` (`/health/live`, `/health/ready`, `terminationGracePeriodSeconds`), `Service`, and `PodDisruptionBudget` |
