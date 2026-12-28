# `@nulweld/cli` & Production Deployment Guide

`@nulweld/cli` (`packages/cli/nulweld.mjs`, published as bin `nulweld`) is a **100% zero-dependency full-stack toolchain** powered exclusively by Node.js built-in modules (`node:http`, `node:net`, `node:tls`, `node:module`, `node:crypto`, `node:fs`, `node:child_process`, `node:zlib`).

---

## 1. Complete `@nulweld/cli` Command Reference

Invoke via `node packages/cli/nulweld.mjs <command>` inside this repository, or `npx nulweld <command>` in a consumer project.

### `init` — Interactive & Non-Interactive Workspace Scaffolder

```bash
node packages/cli/nulweld.mjs init [dir] \
  [--preset fullstack|frontend|backend|empty] \
  [--render ssr|spa|api-only] \
  [--name <pkg>] \
  [--scope <scope>] \
  [--agents all|universal,claude,cursor,copilot] \
  [--no-ai] \
  [--no-mcp] \
  [--strict-zero-dep] \
  [--yes] \
  [--force]
```

- When invoked in an interactive TTY without `--yes` and missing `[dir]`, `--preset`, or fullstack `--render`, launches a zero-dependency readline wizard (`promptInitOptions`).
- `--render ssr|spa|api-only` selects the full-stack hosting & rendering mode (and infers `--preset fullstack` if `--preset` is omitted).
- By default, `init` scaffolds multi-agent AI rules and MCP configs (`--agents all|universal,claude,cursor,copilot`). Pass `--no-ai` to skip AI context files, `--no-mcp` to omit MCP config files, or `--strict-zero-dep` to enforce zero-dependency guidance.

---

### Workspace Commands (`generate|g`, `run`, `run-many`, `affected`, `graph`, `show`, `lint`, `reset`)

```bash
node packages/cli/nulweld.mjs generate|g app <name> [--type frontend|backend|fullstack] [--render spa|ssr|api-only] [--scope <tag>] [--port 4200] [--api-port 3000] [--dry-run]
node packages/cli/nulweld.mjs generate|g lib <name> [--runtime isomorphic|browser|node] [--scope <tag>] [--import-path <alias>] [--dry-run]
node packages/cli/nulweld.mjs generate|g resource <name> [--project <api-app>] [--shared <isomorphic-lib>] [--dry-run] [--force]
node packages/cli/nulweld.mjs run <project>:<target> [--skip-cache] [--parallel N]
node packages/cli/nulweld.mjs run-many -t <build|test|lint|audit> [--projects a,b] [--exclude c] [--parallel N] [--skip-cache]
node packages/cli/nulweld.mjs affected -t <build|test|lint|audit> [--base main] [--head HEAD] [--parallel N] [--skip-cache]
node packages/cli/nulweld.mjs graph [--format text|json|mermaid|html] [--out <file>]
node packages/cli/nulweld.mjs show projects [--affected] [--type app|lib] [--json]
node packages/cli/nulweld.mjs show project <name> [--json]
node packages/cli/nulweld.mjs lint [project] [--skip-cache] [--json]
node packages/cli/nulweld.mjs reset
```

| Command | Behavior |
| --- | --- |
| `generate\|g app\|lib\|resource <name>` | Scaffolds a new workspace app under `apps/<name>`, a shared library under `libs/<name>`, or a full-stack CRUD vertical slice (`resource`: DTO, `@Entity`, Service, Controller, test) with `--dry-run` preview support. |
| `run <project>:<target>` | Runs a single project target (`build`, `test`, `lint`, `audit`, `dev`, `server`) with topological dependency execution and `.nulweld/cache` caching. |
| `run-many -t <target>` | Executes a target across multiple (or all) workspace projects in parallel respecting project graph dependencies. |
| `affected -t <target>` | Computes git-changed projects (and transitive dependents) between `--base` and `--head` and runs `<target>` only on affected projects. |
| `graph` | Prints or exports (`text`, `json`, `mermaid`, `html`) the workspace project dependency graph. |
| `show projects` / `show project <name>` | Lists workspace projects (optionally filtered by `--affected` or `--type app\|lib`) or inspects one project's resolved configuration. |
| `lint [project]` | Enforces workspace module boundaries, runtime containment, and theme-token rules across all projects or a single project. |
| `reset` | Clears the local `.nulweld/cache` computation cache. |

---

### AI & Agent Tooling (`ai`, `mcp`)

```bash
node packages/cli/nulweld.mjs ai [init|sync] [--dir .] [--agents all|universal,claude,cursor,copilot] [--force] [--no-mcp] [--strict-zero-dep] [--json]
node packages/cli/nulweld.mjs mcp [--dir .] [--allow-write]
```

| Command | Behavior |
| --- | --- |
| `ai init` | Adds missing multi-agent consumer AI context files (`AGENTS.md` + `.agents/` + `.mcp.json`, `CLAUDE.md`, `.cursor/rules/nulweld.mdc` + `.cursor/mcp.json`, `.github/copilot-instructions.md` + `.vscode/mcp.json`) without overwriting existing files unless `--force` is passed. |
| `ai sync` | Refreshes existing Nulweld AI context files and merges the `nulweld` server entry into existing MCP configuration files. |
| `mcp [--dir .] [--allow-write]` | Starts the zero-dependency stdio JSON-RPC 2.0 MCP server (`nulweld_workspace_graph`, `nulweld_docs`, `nulweld_ui_tokens`, `nulweld_audit`, `nulweld_db_status`, `nulweld_live_introspect`, `nulweld_generate`). File-writing generation requires both `apply: true` and `--allow-write`. |

---

### `dev` — Frontend & Full-Stack Dev Server

```bash
node packages/cli/nulweld.mjs dev [project[:port]...] \
  [--all] \
  [--port 4200] \
  [--host 127.0.0.1] \
  [--proxy http://127.0.0.1:3000] \
  [--api <serverEntry>] \
  [--api-port 3000] \
  [--ssr] \
  [--decorators|--no-decorators] \
  [--verbose]
```

| Flag | Default | Behavior |
| --- | --- | --- |
| `[project[:port]...]` | `demo` | One or more workspace project names (with optional `:port` override) or frontend root directories containing `index.html` and `.tsx`/`.ts`/`.scss` sources. |
| `--all` | `false` | Start all workspace applications together under a single shared graph-aware watcher (deduplicating shared backends and skipping conflicting ports with a warning). |
| `--port` | `4200` | Frontend dev server port. |
| `--host` | `127.0.0.1` | Bind address. |
| `--proxy` | — | Optional origin-pinned reverse proxy target for API requests. |
| `--api <entry>` | — | Full-stack mode: launches and watches a `@nulweld/server` child process on `--api-port`, automatically proxying `/api/*`, `/__devtools/*`, `/admin/*`, `/health/*`, and WebSocket TCP upgrades (`/ws/*`). |
| `--api-port` | `3000` | Backend port passed as `PORT` to the watched server process. |
| `--ssr` | `false` | Enables live SSR dev mode with `--api`: proxies extensionless HTML document requests to the backend SSR handler, injects live import maps & HMR, and restarts the backend before browser reload when SSR `.tsx`/`.ts`/`.html` sources change. |
| `--decorators` / `--no-decorators` | `'auto'` | Auto-preloads `@nulweld/server/register` (`--import`) on the backend child process whenever available (`--decorators` requires it; `--no-decorators` disables it). |
| `--verbose` | `false` | Enables verbose watch dependency chains and full backend `DBG`/`SQL` logs. |

**Dev Server Features:**
- Compiles `.tsx`/`.jsx` → ESM (`tsx-compiler.mjs`), strips `.ts`/`.mts` via `stripTypeScriptTypes`, and compiles `.scss` → CSS (`scss-compiler.mjs`) in memory.
- Injects SSE live reload (`/__nulweld_hmr`), maps `/packages/*`, `/vendor/*`, and optional consumer `node_modules` ESM packages (`/__npm/*` via `npm-resolver.mjs`).
- Blocks path traversal (`..`, `%2e%2e`, `%252e`, `\`, `\0`, symlink escapes) with `403`, and blocks direct HTTP access to `_*.scss` partials (`404`).

---

### `server` — Run `@nulweld/server` Standalone

```bash
node packages/cli/nulweld.mjs server <project|entry> [--watch] [--port 3000] [--host 127.0.0.1] [--decorators|--no-decorators] [--verbose]
```

- Sets `PORT` and `HOST` env vars and launches `<entry>` directly under Node native TypeScript execution.
- `--watch` monitors `.ts`/`.mts`/`.tsx`/`.jsx`/`.js`/`.mjs`/`.json`/`.env` files and cleanly restarts the server on edits.
- Auto-preloads `@nulweld/server/register` by default (`--decorators` requires it; `--no-decorators` disables it).

---

### `build` — Production Static & Full-Stack AOT Build

```bash
node packages/cli/nulweld.mjs build [dir=demo] [--out dist] [--api <serverEntry>]
```

- **Frontend (`<out>/` for static builds, or `<out>/client/` when `--api` is passed):** Compiles `.tsx`/`.ts` → content-hashed `.js`, compiles entry `.scss` → content-hashed `.css` (skipping `_*.scss` partials), bundles/hashes referenced `/__npm/*` ESM modules into `__npm/`, rewrites imports & `<script type="importmap">`, and injects `<link rel="modulepreload">`.
- **Backend AOT Compilation (`--api <serverEntry>` → `<out>/server/`):**
  - Isolates public web assets in `<out>/client/` and compiled backend artifacts + `<out>/server/ssr-manifest.json` in `<out>/server/` so `WebAppModule` never serves compiled server code.
  - Walks the server source tree, lowers any `@Module`/`@Controller`/`@Injectable`/`@Entity` decorators & constructor parameter types via `packages/server/decorator-compiler.mjs`, compiles imported `.tsx`/`.jsx` SSR views, strips TypeScript types via `node:module`'s `stripTypeScriptTypes`, and rewrites relative `.ts`/`.mts`/`.tsx` specifiers to `.js`.
  - Production containers run plain `node dist/server/main.js` with **zero runtime loader hooks** and **zero startup compilation overhead**.

---

### `db:*` — ORM Migrations & Seeders

```bash
node packages/cli/nulweld.mjs db:generate <name> [--config <file>] [--from-db] [--out <dir>] [--snapshot <file>] [--format ts|js|mjs]
node packages/cli/nulweld.mjs db:migrate [--config <file>] [--to <name>]
node packages/cli/nulweld.mjs db:revert [--config <file>] [--steps 1]
node packages/cli/nulweld.mjs db:status [--config <file>]
node packages/cli/nulweld.mjs db:seed [name] [--config <file>]
```

#### ORM Config Discovery

When `--config <file>` is omitted, the CLI searches the current directory for:
`nulweld.orm.config.{ts,mjs,js}`, `orm.config.{ts,mjs,js}`, or `data-source.{ts,mjs,js}`.

Your config file can export a `DataSource` instance, a factory function returning a `DataSource`, a `DataSourceOptions` object, or `{ dataSource, migrationsDir?, snapshotPath?, seedersDir?, migrations?, seeders? }`:

```ts
// nulweld.orm.config.ts
import { DataSource } from '@nulweld/orm';
import { OrderEntity, CustomerEntity, UserEntity } from './server/entities.ts';

export const migrationsDir = './server/migrations';
export const seedersDir = './server/seeders';
export const snapshotPath = './server/.nulweld-orm-snapshot.json';

export default new DataSource({
  type: 'postgres',
  url: process.env.DATABASE_URL,
  entities: [UserEntity, CustomerEntity, OrderEntity],
});
```

| Command | Behavior |
| --- | --- |
| `db:generate <name>` | Diffs entities against `.nulweld-orm-snapshot.json` (offline, fast) or against the live database (`--from-db`), writes a timestamped migration (`up` & `down`), and updates the snapshot. |
| `db:migrate` | Runs pending migrations via `MigrationRunner.up()` (`--to <name>` stops at a target migration) with `_nulweld_migrations` tracking, SHA-256 checksum verification, and advisory locking. |
| `db:revert` | Reverts the last `--steps` (default `1`) applied migration(s) via `MigrationRunner.down()`. |
| `db:status` | Lists all applied and pending migrations. |
| `db:seed [name]` | Discovers seeders from `seedersDir` (and inline `seeders`) and executes them via `runSeeders()` (tracking `once: true` seeders in `_nulweld_seeds`). Pass `[name]` to run a single seeder. |

---

### `add`, `test`, `audit` & `pack:packages`

| Command | Behavior |
| --- | --- |
| `node packages/cli/nulweld.mjs add <pathOrHttpsUrl> --as <specifier> [--dir .]` | Vendors a local folder/file or HTTPS ESM module into `<dir>/vendor/<safeName>/`, strips any source `package.json`/lockfiles, writes SHA-256 integrity hashes to `nulweld.lock.json`, and updates `nulweld.json` import map. Executes **zero** install scripts. |
| `node packages/cli/nulweld.mjs test [project\|filter]` | Discovers root `tests/**/*.test.mjs` and collocated `apps/*` / `libs/*` `*.test.ts` (and `*.spec.*`) test files cross-platform, preloads `@nulweld/server/register` automatically for TypeScript decorator/SSR/workspace-alias support, and runs them with `node --test`. Pass a project name (e.g. `erp-shared`) or case-insensitive path substring `filter` (e.g. `orm`). |
| `node packages/cli/nulweld.mjs audit [project\|dir=.]` | Fails non-zero if any `package.json` declares external `dependencies`/`devDependencies`/`optionalDependencies`/`bundledDependencies` or lifecycle install scripts (`preinstall`/`install`/`postinstall`/`prepare`), if any `node_modules/` or npm/yarn/pnpm/bun lockfile exists, if any browser-only file imports `node:*`, if workspace boundary rules are violated, or if any unmapped bare specifier or remote URL is imported. |
| `npm run pack:packages` (`node scripts/pack-packages.mjs [--out .nulweld/pack]`) | Stages all 12 publishable `@nulweld/*` packages from `packages/*/` using their `package.json` `"files"` allowlists, rewrites all cross-package relative specifiers into canonical bare `@nulweld/*` specifiers, and validates zero escaping relative imports and complete manifest target coverage. |

---

## 2. Single-Port Production Deployment (SPA & SSR)

In development, `nulweld dev web --api server/main.ts` (add `--ssr` for live SSR + HMR) runs frontend and backend with live reload and automatic proxying. In **production**, compile both targets into `dist/client/` (public hashed web assets) and `dist/server/` (AOT-compiled backend + `.tsx` SSR views + `dist/server/ssr-manifest.json`), and serve either a hashed **SPA** or **Server-Side Rendered HTML** directly from `@nulweld/server` using `WebAppModule` on a **single port**:

### Step 1 — Register `WebAppModule` (SPA or SSR)

```ts
// server/app.module.ts
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '@nulweld/web';
import { defineModule, WebAppModule } from '@nulweld/server';
import { FullstackApp } from '../web/app.tsx';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distWebDir = path.resolve(__dirname, '../client'); // dist/server/ -> dist/client/

export const AppModule = defineModule({
  name: 'AppModule',
  imports: [
    // ... ConfigModule, OrmModule, AuthModule, HealthModule, feature modules, AdminModule

    // Option A — Single-port SPA hosting:
    WebAppModule.forRoot({
      mode: 'spa',
      root: distWebDir,
      prefix: '/',
      index: 'index.html',
      maxAge: 3600,
    }),

    // Option B — Single-port SSR + hashed static assets with DI:
    // WebAppModule.forRootAsync({
    //   inject: [TasksService],
    //   useFactory: (tasks) => ({
    //     mode: 'ssr',
    //     root: distWebDir,
    //     templatePath: path.join(distWebDir, 'index.html'),
    //     render: async (ctx) => {
    //       const state = { tasks: await tasks.list(), initialPath: ctx.pathname };
    //       return { html: createApp(FullstackApp).renderToString({ ssrState: state }), state };
    //     },
    //   }),
    // }),
  ],
});
```

> Tip: Run `npx nulweld init` interactively (or pass `--preset fullstack --render ssr|spa|api-only`) to scaffold a complete workspace in any hosting mode automatically.

### Step 2 — Build & Run

```bash
# 1. Compile hashed frontend assets into dist/apps/erp-api/client/ and AOT-compiled server JS (including .tsx SSR views & workspace libs) into dist/apps/erp-api/server/
node packages/cli/nulweld.mjs build erp-api

# 2. Run pending database migrations before starting app containers
NODE_ENV=production node packages/cli/nulweld.mjs db:migrate --config nulweld.orm.config.ts

# 3. Start the production single-port server (plain Node 24 — zero transpilers, zero node_modules!)
NODE_ENV=production PORT=8080 HOST=0.0.0.0 node dist/apps/erp-api/server/main.js
```

### Minimal Production `Dockerfile`

```dockerfile
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=8080 HOST=0.0.0.0

COPY dist ./dist
COPY packages ./packages

USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/health/ready || exit 1
CMD ["node", "dist/apps/erp-api/server/main.js"]
```

---

## 3. Self-Hosted Website Deployment (PM2) & Azure DevOps CI/CD

### Hosting the Nulweld Website (`apps/demo`) Locally or on a Server

`npm run build` (`node packages/cli/nulweld.mjs build demo`) produces a content-hashed production SPA in `dist/apps/demo/`. Serve it with zero external dependencies via `@nulweld/server`:

```bash
# 1. Production build (Merkle-hashed JS/CSS + rewritten importmap + modulepreload)
npm run build

# 2. Serve with `@nulweld/server` (WebAppModule SPA fallback, CSP importmap hashes, /health/live & /health/ready)
NODE_ENV=production PORT=4500 npm run start:prod
```

For production hosting on a Linux machine with PM2 (runtime defaults are configured directly in `ecosystem.config.cjs` and can be overridden via `PORT`, `HOST`, `PM2_APP_NAME`, or `NODE_BIN` environment variables):

```bash
# Stage minimal zero-dep runtime + dist/apps/demo into ~/apps/nulweld-demo, check PM2 port/name collisions,
# reload PM2 under Node 24+, poll /health/ready, and automatically roll back on failure:
bash scripts/deploy-demo.sh --deploy-dir "$HOME/apps/nulweld-demo" --skip-pull

# Or deploy directly inside an on-server git checkout (pulls fast-forward, builds, reloads, health-checks):
npm run deploy:demo
```

### GitHub Actions npm Trusted Publishing (`.github/workflows/publish-npm.yml`)

Public npm releases for all 12 `@nulweld/*` packages plus `nulweld` and `create-nulweld` run on GitHub-hosted `ubuntu-latest` runners via **npm Trusted Publishing (OIDC + Sigstore provenance)** with **zero stored `NPM_TOKEN` secrets**:

1. **One-time bootstrap (`v0.1.0`)**: Publish once locally (`npm login && node scripts/publish-packages.mjs --publish --skip-existing`) so all 14 package names exist on `npmjs.com`, then attach `.github/workflows/publish-npm.yml` (`subotin94/Nulweld`, environment `npm`) as a Trusted Publisher on each package (`npm trust github <pkg> --file publish-npm.yml --repo subotin94/Nulweld --env npm --allow-publish -y`).
2. **Ongoing tokenless releases**: Bump versions in lockstep (`node scripts/publish-packages.mjs --bump <x.y.z>`), commit, tag `v<x.y.z>`, and push tags to `github`.
3. **Workflow stages**:
   - **`verify`**: Checks Node 24+ and verifies the pushed `v<x.y.z>` tag matches `package.json`, then runs `npm run audit`, `npm run lint`, `.d.ts` checks, `npm test`, `nulweld run-many -t build --skip-cache`, and `npm run smoke:pack`.
   - **`publish`** (`environment: npm`, `permissions.id-token: write`): Upgrades `npm` to `npm@latest` (`>= 11.5.1`) and runs `node scripts/publish-packages.mjs --publish --provenance --skip-existing --skip-smoke` in strict topological order.

### Azure DevOps Pipeline (`.azure-pipelines/nulweld-deploy.yml`)

Runs on self-hosted pool `'Default'` with Node 24 (`UseNode@1`, zero `npm install`):

1. **Stage `Verify` (PRs & `main`)**: Runs `npm run audit`, `npm run lint`, `.d.ts` check, `npm test`, `nulweld run-many -t build --skip-cache`, and `npm run smoke:pack` (real offline `.tgz` consumer E2E test), and publishes `dist/apps/demo` as a pipeline artifact.
2. **Stage `Release` (`main` only)**:
   - **`DeployDemo`**: Runs `scripts/deploy-demo.sh --deploy-dir "$HOME/apps/nulweld-demo" --skip-pull` with PM2 collision checking (`scripts/check-pm2-target.mjs`) and automatic `/health/ready` rollback.
   - **`PublishNpm` (opt-in fallback, `publishPackages: false` by default)**: Public npm publishing is handled by `.github/workflows/publish-npm.yml` via Trusted Publishing; this job remains available when manually enabled with `NPM_TOKEN` in variable group `npm-secrets`.

---

## 4. Node.js 24 LTS Native Features Checklist

Nulweld is designed from the ground up around Node 24 LTS standard-library APIs:

| Node.js 24 Feature | Used In | Benefit |
| --- | --- | --- |
| **Native TypeScript Type Stripping** (`node main.ts`) | All app code + `nulweld server` + `stripTypeScriptTypes` | Zero build step in development; fast AOT stripping in `build`. |
| **Explicit Resource Management (`await using` / `Symbol.asyncDispose`)** | `ResolveServerApp`, `DataSource`, `TransactionHandle`, `TestingModule`, all ORM drivers | Guaranteed socket/pool teardown and automatic transaction rollback on throw/early return. |
| **Global `URLPattern`** | `@nulweld/server` `Router` & middleware path matching (`URLPatternCompat` fallback on Node 22) | Standards-based regex route matching with zero external regex packages. |
| **`RegExp.escape`** | `@nulweld/server` & `@nulweld/orm` (`escapeRegExp` compat helper) | Safe dynamic regex construction without ReDoS/escape bugs. |
| **`Error.isError`** | `@nulweld/server` Exception Filters & `Logger`, `@nulweld/schema`, `@nulweld/orm` | Reliable cross-realm `Error` detection. |
| **`node:sqlite` (`DatabaseSync`)** | `@nulweld/orm` `SqliteDriver` | Zero-dependency embedded `:memory:` & WAL file databases with prepared statement caching. |
| **`AsyncLocalStorage`** | `@nulweld/server` `RequestContext`, `Logger`, `EventBus`; `@nulweld/orm` ambient transactions & scopes | Zero request-scope DI contagion, transparent transaction propagation, automatic log correlation. |
| **`module.registerHooks`** | `@nulweld/server/register` | Synchronous zero-dep decorator & constructor param-type transform hook. |
| **`node:diagnostics_channel`** | `nulweld:http:request`, `nulweld:di:resolve`, `nulweld:ws:message`, `nulweld:orm:query` | Zero-overhead APM / OpenTelemetry instrumentation hooks. |
| **`process.loadEnvFile()`** | `@nulweld/server` `ConfigModule` (`loadEnvFileSafe`) | Native `.env` loading without `dotenv`. |
| **`node:crypto`** | `JwtService` (HS256/RS256/EdDSA), `PasswordService` (`scrypt`), signed cookies, `generateUuidV7`, SCRAM-SHA-256 / `caching_sha2_password` | Audited OpenSSL-backed cryptography with `timingSafeEqual`. |

---

## 5. Production Security Hardening Checklist

Before deploying to production, verify every item below:

- [ ] **Environment & Boot Validation:** Set `NODE_ENV=production` and validate all secrets/URLs at boot with `ConfigModule.forRoot({ schema })` (strong `>=32`-char `JWT_SECRET` or asymmetric `EdDSA`/`RS256` keys; never ship default dev secrets).
- [ ] **Disable Schema Sync:** Never set `allowUnsafeProductionSync: true`; use `db:generate` + `db:migrate` exclusively.
- [ ] **DevTools Disabled:** Confirm `DevToolsModule.forRoot()` does **not** pass `enabled: true` in production (it auto-disables when `NODE_ENV === 'production'`).
- [ ] **Admin Guard & RBAC:** Ensure `AdminModule.forRoot()` uses a real `authGuard` enforcing both authentication and an explicit admin permission (never `allowUnauthenticatedDevOnly: true`), sets `hiddenFields` for sensitive columns, and wires `onAudit` to persistent tamper-evident logs.
- [ ] **Error Sanitization:** Keep `exposeInternalErrors: false` (default) in `createServer()` so unexpected `500` errors never leak stack traces or SQL messages.
- [ ] **HTTP Security Headers & CORS:** Mount `securityHeaders({ hsts: true, frameOptions: 'DENY', contentSecurityPolicy: ... })` and configure `cors({ origin: ['https://your-exact-origin.com'] })` with an explicit origin allowlist (avoid `origin: true` with `credentials: true`).
- [ ] **Body Limits & Rate Limiting:** Configure `bodyParser({ maxBytes, allowedContentTypes })` and `rateLimit({ windowMs, limit, store })` (using a shared distributed `RateLimitStore` across multi-replica deployments), especially on `/api/auth/login` and password reset routes.
- [ ] **Database TLS:** Enable TLS verification (`ssl: { rejectUnauthorized: true }` or `sslmode=verify-full` / `mysqls://`) for PostgreSQL and MySQL connections.
- [ ] **Graceful Shutdown & Probes:** Enable `shutdownHooks: true` in `createServer()`, configure `/health/live` and `/health/ready` in your orchestrator, and run as a non-root OS user.
- [ ] **Purity Audit in CI:** Add `npm run audit` and `npm test` to your CI pipeline to guarantee zero accidental external dependencies or browser/Node boundary leaks.
