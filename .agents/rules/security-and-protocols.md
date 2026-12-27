---
trigger: glob
globs: "**/packages/server/**, **/packages/orm/**, **/packages/http/**, **/packages/router/**, **/packages/admin/**, **/packages/devtools/**, **/packages/cli/**"
description: "Security, wire-protocol, path-traversal, multi-tenant ORM, and socket stability invariants learned from Nulweld code reviews."
---

# Nulweld Security, Protocol & Stability Rules

## 1. Socket, Stream & Process Stability (Zero Remote Crashes)
- Attach a defensive `socket.on('error', ...)` **immediately** upon receiving any Node HTTP/1.1 `'upgrade'`, HTTP/2 `'session'`/`'stream'`, or TCP/TLS database socket—**before** any `socket.write()` or `await` (including async auth guards and TLS handoffs).
- Guard every `socket.write()` / fallback `res.writeHead()` / `res.end()` with writability checks and `try/catch`; never call `.destroy(err)` on a socket whose `'error'` listener has been detached.
- Wrap synchronous user callbacks (`onMessage`, `onDisconnect`, scheduled jobs, middleware) inside `try/catch` (never `Promise.resolve(fn())` before `.catch()` attaches) so a sync throw never crashes Node or wedges job state.
- On `app.close()` and failed `createServer()` boot, drain/destroy middleware timers, rate-limit stores, and WebSocket servers cleanly; reject new upgrades with `503` + `Connection: close` once shutting down.

## 2. Path Matching, Encoding Symmetry & Filesystem Containment
- Match middleware `path`/`exclude` and `WebAppModule`/`StaticAssetsModule` prefixes fail-closed against **both** raw and safely URI-decoded normalized pathnames (`/%61dmin` must never bypass `/admin/*` or `/api/*`).
- Exact `'/'` must match only `'/'` (never act as `'/*'`).
- Reject ASCII control characters (`[\x00-\x1f\x7f]`), NUL bytes, backslashes, and `:` (Windows NTFS Alternate Data Streams `::$DATA` and drive letters) in static/disk path resolution, while preserving valid REST colons on reverse-proxied API paths.
- Always validate containment with `fs.lstatSync` / `fs.realpathSync` **after** resolving symlinks (including ancestor walks for broken symlinks), and check extension/filename allowlists against the resolved real path.
- Never copy dotfiles (`.env*` except `/.well-known/`), `.pem`/`.key`/`.sqlite`/`.db`, or test files into public `dist/`, and always isolate `dist/client/` from `dist/server/`.

## 3. Auth, RBAC, CSRF, CSP & Production Lockouts
- Production checks must be **case-insensitive** and fail-closed (`String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production'`), never `=== 'production'` only.
- Misconfigured RBAC (`permission` that is neither `boolean` nor `function`, or explicit `public: false` overriding a public controller) must **throw or fail closed**—never fall back to `allow` / `canEdit`.
- Inherited controller decorators (`@UseGuards`, `@RequireRoles`) must merge across subclass overrides and preserve decorators on TypeScript method overload signatures.
- Never emit cleartext secrets/defaults/examples in DevTools manifests or logs (redact nested schema defaults, `toJSON()` outputs, and snake_case/hyphenated secret keys; bound JSON sanitization depth and node count).
- Single-port SPA/SSR CSP must stay compatible with `<script type="importmap">` (nonce/hash) and `<script type="application/json">` SSR state hydration.

## 4. Prototype Pollution, SSRF, ReDoS & Wire Protocols
- Reject or strip own `__proto__`, `constructor`, and `prototype` keys recursively across DTOs (`@IsObject()`, nested plain objects/arrays), query parsers, and SSR state keys; inspect `Object.getPrototypeOf(obj)?.constructor`, not `obj.constructor`.
- Trim leading whitespace and reject C0 controls before checking protocol-relative `//` or `\` in `@nulweld/http` and `@nulweld/router`; always strip sensitive headers (`Authorization`, `Cookie`, `X-API-Key`) on cross-origin URLs (including `Headers` instances and `onRequest` mutations).
- Pin resolved public IPs on every hop of HTTPS vendoring (`packages/cli/lib/vendor.mjs`) to prevent SSRF and DNS rebinding.
- Avoid backtracking regexes on untrusted input (`URLPatternCompat`, `assertSafeNativeType`, `i18n` interpolation).
- **ORM & DB Drivers:**
  - Parenthesize every predicate pushed into `JOIN ON` / `WHERE` clauses so `OR` cannot escape tenant or soft-delete scopes.
  - Enforce fail-closed scopes recursively across arrays, `and()`/`or()`, `FilterOperator`, `upsert()`, and all `withoutScopes`/`unscoped` internal paths.
  - Reject embedded `\0` bytes in PostgreSQL `cstring()` and MySQL handshake fields.
  - Assert zero unsolicited pre-TLS buffered bytes before STARTTLS (`SSLRequest`), honor TLS on cancel requests, validate MySQL `seqId` & drain `SERVER_MORE_RESULTS_EXISTS`, and never return dirty/in-flight connections to a pool.
