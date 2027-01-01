# Security Policy

Nulweld is engineered with a **zero-dependency core** and **fail-closed security defaults** across HTTP, WebSockets, static asset serving, authentication, ORM queries, and production configuration.

> **Core vs. Application Dependencies:** All 14 published packages (`12 @nulweld/*` packages plus `nulweld` and `create-nulweld`) contain **0 external dependencies**, **0 `devDependencies`**, and **0 lifecycle install scripts** — eliminating transitive supply-chain attack surface in the framework layer. Consumer applications built on Nulweld are standard Node.js 24 ESM and may freely install external npm SDKs (`stripe`, `@aws-sdk/*`, `ioredis`, `pg`, `mysql2`, `@opentelemetry/*`, etc.).

---

## Supported Versions

Security patches are issued for the current minor release line:

| Version | Supported | Notes |
| --- | --- | --- |
| `0.2.x` | Yes | Active development & security fixes (Node.js `>=24.0.0` LTS) |
| `< 0.2.0` | No | Upgrade to the latest `0.2.x` release |

---

## Reporting a Vulnerability

**Please do not report suspected security vulnerabilities in public GitHub issues, pull requests, or discussions.**

Report vulnerabilities privately through **GitHub Security Advisories**:

- **Private Advisory Portal:** <https://github.com/subotin94/Nulweld/security/advisories/new>

To help us triage and remediate quickly, include:

1. Affected package(s) (e.g., `@nulweld/server`, `@nulweld/orm`, `@nulweld/admin`, `@nulweld/cli`) and exact version.
2. Node.js version (`node -v`) and operating system.
3. Minimal proof-of-concept reproduction (request payload, script, or failing test case).
4. Impact assessment and any suggested remediation if known.

### Response & Remediation SLAs

| Milestone | Target SLA |
| --- | --- |
| Initial acknowledgment | Within **48 hours** |
| Triage, reproduction & severity rating (CVSS v3.1) | Within **5 business days** |
| Patch & coordinated disclosure — **Critical / High** | Within **14 days** |
| Patch & coordinated disclosure — **Medium** | Within **30 days** |
| Patch — **Low** | Next scheduled release |

We follow coordinated vulnerability disclosure. Once a fix is released on npm (published with GitHub Actions OIDC Trusted Publishing and Sigstore provenance), we publish the advisory and credit reporters who wish to be acknowledged.

---

## Security Architecture & Built-In Defenses

Nulweld enforces security invariants across both runtime code and CI checks:

### 1. Zero-Dependency Supply-Chain & Boundary Integrity
- Every framework manifest (`package.json` and `packages/*/package.json`) declares `dependencies: {}`, `devDependencies: {}`, and zero install scripts (`preinstall`, `install`, `postinstall`, `prepare`, `prepublish`, etc.).
- `npm run audit` verifies 0 external dependencies, 0 `node_modules/`, 0 lockfiles, 0 external CDN URLs, and strict runtime boundaries (browser packages can never import `node:*` built-ins).
- Zero `eval()` or `new Function()` usage anywhere in the framework; `@nulweld/web` VDOM never uses `innerHTML` for user text and blocks `javascript:`, `vbscript:`, and `data:text/html` URLs.

### 2. Prototype-Pollution Rejection (JSON, Query, Form, Multipart & JWT)
- `safeJsonParse()`, `safeParseSearchParams()`, `assertNoPrototypePollution()`, `isDangerousKeyPath()`, and `parseRequestBody()` (`packages/server/security.js`), along with fast-path query parsing (`parseRawQueryFast` in `packages/server/pipeline.js`), reject `__proto__`, `constructor`, and `prototype` keys at any nesting depth with `400 Bad Request`.
- Dot and bracket notation paths in query strings and multipart form keys (e.g., `?__proto__[admin]=true`, `?a[constructor][prototype][x]=1`, `?constructor.prototype.x=1`) are rejected via `isDangerousKeyPath()`.
- `JwtService` applies the same key filter when decoding JWT header and payload segments.

### 3. Strict JWT Cryptography, Password Hashing & RBAC
- `JwtService` (`packages/server/auth.js`) is built directly on `node:crypto` supporting `HS256`, `RS256`, and `EdDSA` (`Ed25519` / `Ed448`).
- Every `verify()` call enforces an explicit `algorithms` allowlist, unconditionally rejects `alg: "none"` and critical `crit` headers, validates canonical base64url encoding, verifies asymmetric key types against the algorithm (preventing `RS256` -> `HS256` key-confusion attacks), checks `exp`/`nbf`/`iss`/`aud`, and uses `crypto.timingSafeEqual`.
- `PasswordService` uses `crypto.scrypt` with a 16-byte random salt, bounded `N`/`r`/`p`/`maxmem` cost limits, and constant-time comparison.
- Signed cookies (`signCookieValue` / `verifySignedCookie`) bind the cookie name into the HMAC-SHA256 input to prevent cross-cookie replay.
- `AuthGuard`, `@RequireRoles`, `@RequirePermissions`, and `@RequireAnyPermission` enforce AND-across-scopes RBAC (subclass or method decorators never widen class-level requirements) and resist route-guard bypasses via trailing slashes, `HEAD` fallbacks, or percent-encoded path segments.

### 4. Static Asset Path-Traversal, Symlink & Dotfile Containment
- `StaticAssetsModule` (`packages/server/static-ssr.js`) validates every request path through `hasUnsafePath()` and `resolveStaticSafePath()` before touching the filesystem.
- Blocks raw `..`, percent-encoded `%2e%2e`, double-encoded `%252e%252e`, Windows backslashes (`\` / `%5c`), encoded slashes (`%2f`), colons (`:` / `%3a`), and null bytes (`\0` / `%00`).
- Resolves real filesystem paths (`fs.realpathSync`) and verifies strict root containment (`isPathInside`) to prevent symlink escapes.
- Denies access to dotfiles and dot-directories (`.env`, `.git`, and symlinks targeting dotfiles) by default (`allowDotfiles: false`).

### 5. Safe `@Redirect()` Validation
- `assertSafeRedirectTarget()` (`packages/server/pipeline.js`) only allows site-relative paths beginning with a single `/` (explicitly rejecting protocol-relative `//evil.example` and `/\evil.example`) or absolute `http(s)://` URLs.
- Rejects all ASCII control characters (`\x00-\x1f`, `\x7f`), preventing CRLF header injection in `Location` headers, blocks `javascript:` / `vbscript:` / `data:` schemes, and requires a 3xx integer status code.

### 6. Default WebSocket CSWSH Protection & RFC 6455 Validation
- `WebSocketGatewayRuntime` (`packages/server/realtime.js`) defends against Cross-Site WebSocket Hijacking (CSWSH) by default when `allowedOrigins` is omitted: browser upgrades carrying an `Origin` header must match both the target scheme (`http:` / `https:` with optional `trustProxy`) and `Host` (`hostname` + `port`), and `Origin: null` is rejected with `403 Forbidden`.
- Upgrade handshakes run both global guards (`app.useGlobalGuards(...)`) and gateway-level guards (failing closed), plus optional `authenticate(token, ctx)` handshake auth.
- Frame decoding strictly enforces RFC 6455: HTTP/1.1 `GET` + canonical 16-byte `Sec-WebSocket-Key` + `Sec-WebSocket-Version: 13`, mandatory client-frame masking (§5.1 -> close `1002`), non-zero RSV rejection (`1002`), strict UTF-8 validation on text frames (§8.1 -> close `1007`), `maxPayloadBytes` (`1009`), `maxFragments` (`1009`), `maxBufferedBytes` write backpressure (`1008`), and valid close codes.

### 7. HTTP Protocol, Body Limits, CORS, CSRF & Rate-Limit Defenses
- Bounded request body parsing (`readBoundedBody` / `readNodeBoundedBody`) enforces strict byte limits (`413 PayloadTooLargeException`) and cancels streams immediately on overflow.
- `cors()` rejects combining `credentials: true` with wildcard (`origin: '*'` or `origin: true`) at startup and rejects `Origin: null` unless explicitly opted in.
- `csrf()` combines Fetch Metadata (`Sec-Fetch-Site`), `Origin`/`Referer` validation, and optional HMAC-SHA256 double-submit cookie/header verification (`crypto.timingSafeEqual`).
- `rateLimit()` and `ThrottleGuard` ignore `X-Forwarded-For` unless `trustProxy` is explicitly configured; `MemoryRateLimitStore` bounds memory (`maxKeys`, `maxKeyLength`) and fails closed when saturated so attackers cannot evict actively rate-limited keys.

### 8. Parameterized SQL & Fail-Closed ORM Scopes
- `@nulweld/orm` parameterizes all values across `Repository`, `QueryBuilder`, and the `sql\`...\`` tagged template (`compileSql`), and validates table/column/savepoint identifiers (`assertSafeIdentifier`).
- Custom scopes (such as multi-tenant `tenantId` filters in `packages/orm/scopes.js`) **fail closed** by default: if scope context is missing, throws, or yields an empty/null predicate, `@nulweld/orm` throws `ScopeError` instead of executing an unscoped query.

### 9. Fail-Closed `NODE_ENV` Production Defaults
`isProductionEnv()` (`packages/server/compat.js`) fails closed: **any value other than `development`, `dev`, `test`, `testing`, or `local`** — including an unset `NODE_ENV` or `staging` — activates production defaults automatically:

| Subsystem | Production Default (`isProductionEnv() === true`) |
| --- | --- |
| Error responses (`createServer`) | `exposeInternalErrors: false` — 500s return sanitized RFC 9457 responses without stack traces or internal messages |
| `@nulweld/devtools` | Auto-disabled (`enabled: false`) unless `enabled: true` is explicitly configured |
| `@nulweld/admin` | Mandatory `authGuard` (throws `AdminSecurityError` if missing or if `allowUnauthenticatedDevOnly: true` is set); server-enforced `hiddenFields`, `readOnlyFields` & mutation CSRF checks |
| `@nulweld/orm` `synchronize` | Throws `ProductionSyncError` unless `allowUnsafeProductionSync: true` is explicitly configured |
| `HealthService` (`/health/ready`) | `exposeDetails: false` — probe failures redact internal error strings and details |
| `Logger` | Structured newline-delimited JSON with recursive sensitive-key redaction (`password`, `token`, `authorization`, `cookie`, `secret`, `apiKey`, `privateKey`, `databaseUrl`, etc.) |
| Signed & CSRF cookies | `Secure: true` enabled automatically |

---

## Running the Built-In 38-Probe Security Test Suite

Nulweld ships a zero-dependency adversarial penetration-test regression suite (`tests/server/pentest.test.mjs`) that launches a live hardened `@nulweld/server` instance and executes **38 exploit probes** across 9 attack categories:

```bash
# Run the 38-probe adversarial pentest regression suite directly
node --import ./packages/server/register.mjs --test tests/server/pentest.test.mjs

# Run the full test suite (includes pentest.test.mjs + chaos-fault-injection.test.mjs)
npm test

# Verify zero-dependency supply-chain & runtime boundary invariants
npm run audit
```

| Category | Probes | Coverage |
| --- | ---: | --- |
| HTTP Protocol | 5 | `CL.TE` smuggling, duplicate conflicting `Content-Length`, malformed chunked framing, oversized body (`413`), CRLF header injection |
| Path Traversal | 6 | Raw `../`, `%2e%2e`, double-encoded `%252e%252e`, backslash `..%5c`, null byte `%00`, dotfile denial (`/static/.env`) |
| Auth & RBAC | 7 | Missing token (`401`), `alg: "none"`, tampered payload, expired JWT, `RS256`/`HS256` key confusion, privilege escalation (`403`), route-guard bypass (trailing slash, `HEAD`, `%61`) |
| Payload & Injection | 5 | JSON `__proto__`, nested `constructor.prototype`, query-string prototype pollution, DTO mass assignment, 400-level deep JSON nesting DoS |
| Redirect & XSS | 3 | Protocol-relative (`//evil.example`), `javascript:` scheme, unvalidated external-origin open redirect |
| Rate Limiting | 2 | Burst enforcement (`429`), `X-Forwarded-For` spoofing blocked when `trustProxy` is disabled |
| CORS & Headers | 4 | Untrusted `Origin` with credentials, `Origin: null`, baseline security headers (`X-Content-Type-Options`, frame protection, no `X-Powered-By`), production `500` stack/secret redaction |
| WebSocket | 5 | Unauthenticated upgrade rejection, CSWSH untrusted `Origin` rejection, unmasked client frame (`1002`), oversized frame (`1009`), invalid UTF-8 (`1007`) |
| Availability | 1 | Post-attack server liveness & responsiveness check |

For hardening guidance, scaling patterns, and deployment templates, see [Production Readiness Guide](docs/production-readiness.md).
