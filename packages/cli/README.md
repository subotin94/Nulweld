# `@nulweld/cli`

[Website & Docs](https://nulweld.dev/docs/cli-deployment) · [npm (`@nulweld/cli`)](https://www.npmjs.com/package/@nulweld/cli) · [GitHub Repository](https://github.com/subotin94/Nulweld) · [Issues](https://github.com/subotin94/Nulweld/issues)

**Zero-dependency full-stack CLI for Nulweld — project scaffolding (`init`), native `.tsx`/`.scss` dev server with live reload & HTTP/WS reverse proxy (`dev`), backend server runner (`server`), Merkle-hashed production & ahead-of-time server builder (`build`), ORM migration/seeder CLI (`db:*`), vendored package manager (`add`), test runner (`test`), and zero-dependency auditor (`audit`).**

- **0 External Dependencies** (`dependencies: {}`, `devDependencies: {}`, `engines.node >= 24.0.0`, 0 install scripts)
- **Built-In Compilers** — recursive-descent TSX/JSX + browser decorator compiler (`tsx-compiler.mjs`), SCSS compiler (`scss-compiler.mjs`), and optional consumer `node_modules` ESM resolver (`npm-resolver.mjs`)
- **Hardened by Default** — symlink-escape & path-traversal containment, origin-pinned HTTP/WebSocket proxy, XSS-safe `<script type="importmap">` serialization, HTTPS-only bounded vendoring, and strict browser-vs-Node `audit` boundaries

---

## Installation & Binary

```bash
npm install @nulweld/cli
npx nulweld --help
```

Or directly inside this zero-install workspace (no `npm install` required):

```bash
node packages/cli/nulweld.mjs --help
```

| Export Subpath | Purpose |
| --- | --- |
| `@nulweld/cli` / `@nulweld/cli/nulweld.mjs` | CLI binary (`nulweld`) and full programmatic API facade |
| `@nulweld/cli/tsx-compiler.mjs` | `compileTsx`, `compileTs`, `transformJsx`, `hasCodeDecorator`, `collectTopLevelBindings` |
| `@nulweld/cli/scss-compiler.mjs` | `compileScss` (`@use`/`@import` with workspace lib aliases, built-in `sass:map`, `$vars`, `@function`/`@return`, `@error`, `@mixin`/`@include`/`@content`, `@if`/`@each`/`@for`, nesting, `@media`/`@supports`/`@container`/`@layer`/`@starting-style`/`@scope` bubbling) |
| `@nulweld/cli/npm-resolver.mjs` | `discoverNpmImports`, `resolveNpmRequest` (optional consumer `node_modules` ESM auto-resolution) |
| `@nulweld/cli/lib/*` | Modular internal command modules (`constants`, `utils`, `lexer`, `html`, `dev-server`, `builder`, `vendor`, `db`, `audit`, `init`) |

---

## Quick Start

### 1. Scaffold a New Project (`init`)

```bash
# Interactive wizard (TTY)
npx nulweld init

# Frontend app (TSX + Signals + Fluent @nulweld/components + tokens-only SCSS)
npx nulweld init my-app --template frontend --yes

# Full-stack app with single-port SSR (`--render ssr|spa|api-only`)
npx nulweld init my-fullstack-app --template fullstack --render ssr --name @acme/tasks --yes
```

Every scaffolded project has `dependencies: {}`, `devDependencies: {}`, `engines.node: ">=24.0.0"`, zero lockfiles, tokens-only SCSS, and passes `nulweld audit` with 0 violations out of the box.

### 2. Develop Locally (`dev` & `server`)

```bash
# Static / SPA frontend dev server with on-the-fly .tsx/.ts/.scss compilation & SSE live reload
npx nulweld dev . --port 4200

# Full-stack dev mode: frontend + watched @nulweld/server backend + HTTP/WS proxy (add --ssr for live SSR)
npx nulweld dev web --api server/main.ts --ssr --port 4200 --api-port 3000

# Standalone backend server runner with auto-restart and decorator/TSX hook
npx nulweld server server/main.ts --watch --port 3000
```

### 3. Build for Production (`build`)

```bash
# Static content-hashed frontend build (dist/)
npx nulweld build . --out dist

# Full-stack build: isolated hashed frontend (dist/client/) + AOT-compiled Node server (dist/server/)
npx nulweld build web --out dist --api server/main.ts
```

---

## CLI Command Reference

| Command | Description |
| --- | --- |
| `nulweld init [dir] [--template frontend\|fullstack] [--render ssr\|spa\|api-only] [--name <pkg>] [--yes] [--force]` | Interactive wizard or non-interactive scaffolder creating a zero-dependency frontend or full-stack (`ssr`/`spa`/`api-only`) project. Refuses to overwrite non-empty directories unless `--force` is passed. |
| `nulweld dev [project[:port]...] [--all] [--port 4200] [--host 127.0.0.1] [--proxy http://...] [--api <entry>] [--api-port 3000] [--ssr] [--decorators\|--no-decorators] [--verbose]` | Serves static files, `/packages/*`, `/libs/*`, `/vendor/*`, and optional consumer `/__npm/*` ESM packages; compiles `.tsx`/`.ts`/`.scss` on the fly with compile-on-save code frames, CSS hot-swap, and Shadow DOM error overlay; injects import maps + SSE HMR (`/__nulweld_hmr`); orchestrates multi-app workspaces with graph-aware reloads and interactive TTY shortcuts; with `--api` runs & watches backend and proxies `/api/*`, `/__devtools/*`, `/admin/*`, `/health/*`, `/ws/*` (WebSocket TCP/TLS upgrade), and with `--ssr` proxies SSR HTML documents with live reload. |
| `nulweld server <project\|entry> [--watch] [--port 3000] [--host 127.0.0.1] [--decorators\|--no-decorators] [--verbose]` | Runs a `@nulweld/server` entry directly with Node (`PORT`/`HOST` env vars set), auto-preloading `@nulweld/server/register` unless `--no-decorators` is passed. |
| `nulweld build [dir=demo] [--out dist] [--api <entry>]` | Compiles `.tsx`/`.ts`/`.scss`, computes Merkle SHA-256 hashes, emits exact hashed importmap entries, injects `<link rel="modulepreload">`, and with `--api` isolates web assets into `<out>/client/` while AOT-compiling server `.ts`/`.mts`/`.tsx` + external local imports into `<out>/server/` (plus `<out>/server/ssr-manifest.json`). |
| `nulweld db:generate <name> [--config <file>] [--from-db] [--out <dir>] [--format ts\|js\|mjs]` | Diffs `@nulweld/orm` entities against `.nulweld-orm-snapshot.json` (or live DB with `--from-db`) and writes a timestamped migration. |
| `nulweld db:migrate [--config <file>] [--to <name>]` | Applies pending `@nulweld/orm` migrations. |
| `nulweld db:revert [--config <file>] [--steps 1]` | Reverts the last applied migration(s). |
| `nulweld db:status [--config <file>]` | Lists applied and pending migrations. |
| `nulweld db:seed [name] [--config <file>]` | Executes idempotent database seeders. |
| `nulweld add <localPathOrHttpsUrl> --as <specifier> [--dir .]` | Vendors a local folder/file or HTTPS URL into `<dir>/vendor/<safeName>/` using atomic temp staging, manual HTTPS-only redirects, size caps, filename allowlists, and SHA-256 `nulweld.lock.json` integrity hashes (0 install scripts executed). |
| `nulweld test [filter]` | Discovers `tests/**/*.test.mjs` cross-platform and runs `node --test` (auto-preloading `@nulweld/server/register` when present). |
| `nulweld audit [dir=.]` | Enforces 0 external deps, 0 install lifecycle scripts, 0 `node_modules/`, 0 lockfiles, 0 external CDN URLs, and strict browser-vs-Node `node:*` import boundaries. |

---

## Programmatic API

All CLI commands and utilities are exported from `@nulweld/cli` (`packages/cli/nulweld.mjs`):

```js
import {
  initProject,
  startDevServer,
  startBackendServer,
  buildProject,
  compileServerProject,
  addPackage,
  dbGenerate,
  dbMigrate,
  dbRevert,
  dbStatus,
  dbSeed,
  runTests,
  auditProject,
  isNodeAllowedFile,
  resolveSafePath,
  hasUnsafeRawPath,
  extractImportSpecifiers,
} from '@nulweld/cli';
```

### Example: Programmatic Scaffold + Audit + Build

```js
const created = await initProject({
  dir: './my-app',
  template: 'frontend',
  name: 'my-app',
});

const report = auditProject({ dir: created.dir });
if (!report.ok) throw new Error('Audit failed');

const build = await buildProject({ dir: created.dir, out: './my-app/dist' });
console.log(`Built ${build.files.length} files (${build.gzipBytes} B gzip)`);
```

---

## Security Invariants

- **Symlink & Path-Traversal Containment:** Every request path, ancestor directory, fallback candidate (`index.html`, `.tsx`, `.ts`, `.scss`), and `sendFile()` target is validated via `fs.realpathSync()` containment inside its mount root; private `_*.scss` partials return `404`.
- **XSS-Safe HTML Injection:** `<script type="importmap">` JSON escapes `<`, `>`, `&`, `\u2028`, `\u2029`; `<link rel="modulepreload" href>` attributes are HTML-escaped; `buildProject` uses function replacers to prevent `$&` corruption.
- **Origin-Pinned HTTP & WebSocket Proxy:** Rejects protocol-relative URLs, path traversal, CRLF header injection, and spoofed `X-Forwarded-*` headers; sets TLS SNI `servername` for HTTPS upstreams.
- **Hardened Vendoring (`add`):** Uses `redirect: 'manual'` enforcing `https:` on every hop (capped at 5 redirects), enforces a 10 MB stream cap and filename allowlist, strips forbidden manifests/lockfiles, and stages into a temp directory before atomic swap.
- **Zero `eval` / `new Function`:** All compilers (`tsx-compiler.mjs`, `scss-compiler.mjs`) and lexers (`lib/lexer.mjs`) are pure hand-written parsers.

---

## License

MIT
