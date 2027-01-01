<p align="left">
  <img src="assets/logo-icon.svg" width="56" height="56" alt="Nulweld logo" />
</p>

# Nulweld

[Website & Docs](https://nulweld.dev) · [npm (`nulweld`)](https://www.npmjs.com/package/nulweld) · [npm (`create-nulweld`)](https://www.npmjs.com/package/create-nulweld) · [GitHub Repository](https://github.com/subotin94/Nulweld) · [Issues](https://github.com/subotin94/Nulweld/issues)

**A zero-dependency, native-ESM, full-stack web application framework for Node.js 24 LTS & modern browsers — combining built-in `.tsx` & `.scss` compilers, fine-grained Signals, the 38-component Nulweld Components Fluent design system, isomorphic schema validation, a TypeORM-inspired Data Mapper ORM (SQLite/PostgreSQL/MySQL), a NestJS-inspired backend server, Nulweld UI DevTools & Admin panels, and end-to-end typed RPC.**

- **0 External Dependencies** (0 `dependencies`, 0 `devDependencies`, 0 `node_modules`, 0 lockfiles, 0 `reflect-metadata` across all 12 `@nulweld/*` packages!)
- **First-Class Classes & Decorators end-to-end** — `@Component`, `@Signal`, `@Computed`, `@Effect`, `@Injectable`, `@Inject` on the frontend; `class-validator` / `class-transformer` DTOs (`@IsString`, `@MinLength`, `@Min`, `@IsEnum`, `@ValidateNested`, `plainToInstance`, `validate`, `classToSchema`); TypeORM-style `@Entity` / `@Column` / `@ManyToOne`; and NestJS-style `@Module` / `@Controller` / `@Get` / `@Post` / `@Body(CreateOrderDto)` / `@RequirePermissions` on the backend!
- **Complete Reactive Core & 38 Nulweld Components (`Nc*`)** — `@nulweld/web` includes Class Components (`@Component`, `@Signal`, `@Computed`, `@Effect`, `@Inject`), unified frontend/backend `inject()`, `ErrorBoundary`, `Portal`, `Show`, `For`, `createId`, `ssrSignal`, `onInit`/`afterViewInit`/`onDestroy`, `onMount`, and `onCleanup`; `@nulweld/components` ships all 38 **Nulweld Components** (`NcButton`, `NcAutocomplete`, `NcDatepicker`, `NcFileUpload`, `NcInfiniteScroll`, `NcTree`, `NcVirtualScroll`, `NcDrawer`, `NcBreadcrumb`, `NcPopover`, `NcSkeleton`, `NcAvatar`, `NcStepper`, `NcDivider`, `NcEmptyState`, and 23 more) in modular `components/*.js` files!
- **`npm start` & `npm run start:fullstack` work out of the box** — zero `npm install` step required! `npm start` launches the official Nulweld framework website & interactive docs portal (`apps/demo/`); `npm run start:fullstack` launches the full-stack ERP Orders workspace apps (`apps/erp-web/` + `apps/erp-api/` + `libs/erp-shared/`).
- **Native Nx-Class Zero-Dep Workspace & Scaffolding** — `nulweld init [dir] [--preset fullstack|frontend|backend|empty] [--render ssr|spa|api-only] [--yes]` always scaffolds a structured `apps/` + `libs/` workspace with `nulweld generate|g app|lib`, project dependency graph (`nulweld graph`), task runner (`nulweld run` / `run-many`), local computation cache (`.nulweld/cache`), git `affected`, and enforced tag-based module boundaries!
- **Publishable `@nulweld/*` npm packages** with 0 transitive dependencies and optional consumer `node_modules` ESM auto-resolution.

---

## Philosophy

Modern full-stack apps should not require 1,400 transitive npm packages just to render typed TSX components, compile modular SCSS, validate payloads, query SQL databases, expose authenticated HTTP/WebSocket APIs, and ship production builds. Nulweld builds directly on the Web Platform and Node.js 24 LTS standard library while staying 100% compatible with the npm ecosystem:

1. **Zero-Install Startup + Zero-Dep `@nulweld/*` Manifests**: Root `package.json` and every `packages/*/package.json` declare `dependencies: {}`, `devDependencies: {}`, and zero install scripts (verified by `npm run audit`).
2. **Native `.tsx`, `.scss` & Class Component Frontend**: Author first-class decorated Class Components (`@Component`, `extends Component`, `@Signal`, `@Computed`, `@Effect`, `@Injectable`, `@Inject`, `inject()`, `createId()`, `ssrSignal()`, `onInit`/`afterViewInit`/`onDestroy`) or pure stateless functional TSX components with standalone `signal()`/`computed()` and declarative primitives (`Show`, `For`, `Portal`, `ErrorBoundary`) — zero React-style `use*` hooks — with automatic JSX runtime (`"jsx": "react-jsx"`, `"jsxImportSource": "@nulweld/web"`) and modular SCSS compiled on the fly in `dev` and emitted as content-hashed `.js`/`.css` in `build`.
3. **NestJS + TypeORM + class-validator Style Decorated Backend (`@nulweld/server` + `@nulweld/orm` + `@nulweld/schema`)**: Write `@Module`, `@Controller`, `@Get`/`@Post`, `@Body(CreateOrderDto)`, `@RequirePermissions`, `@Entity`, `@Column`, `@ManyToOne`, and DTO classes (`@IsString`, `@MinLength`, `@Min`, `@IsEnum`, `@IsOptional`) — OR use zero-compile functional `defineModule`/`defineController`/`defineEntity`/`s.object`. `@nulweld/cli` auto-loads `@nulweld/server/register` in `dev --api`, `server`, `test`, and `db:*`, and lowers decorators ahead of time in `build --api`.
4. **End-to-End Type Safety (`@nulweld/schema` + `@nulweld/http`)**: Define schemas once (or derive them from ORM entities via `entity.toSchema()`), validate server requests via Standard Schema v1 (`~standard`), and call endpoints from the browser via `createTypedClient<AppRoutes>()` with typed `:param` interpolation, query serialization, and bodies.
5. **Nulweld-Native Developer & Admin Experience (`@nulweld/devtools` + `@nulweld/admin`)**: Opt-in Fluent Light/Dark API Explorer, ORM Entity/Relation Graph, DI Module Inspector (`/__devtools`), and RBAC-protected CRUD Admin Panel (`/admin`).
6. **Secure by Default**: Parameterized SQL everywhere, prototype-pollution key rejection, strict body/header limits, mandatory `authGuard` + server-enforced `hiddenFields`/`readOnlyFields` in `@nulweld/admin`, production guards on `synchronize` and `@nulweld/devtools`, symlink-escape/path-traversal & origin-pinned proxy protection, and zero `eval`/`new Function`.

---

## Quick Start

Baseline: **Node.js `>=24.0.0` LTS** (also tested on Node v22.21.1+). **No `npm install` step exists.**

```bash
# 1. Start the Nulweld official framework website, docs portal & 38-component Nulweld Components gallery (port 4200)
npm start

# 2. Start the full-stack ERP Orders demo (frontend dev server + backend watcher + HTTP/WS proxy)
npm run start:fullstack

# 3. Scaffold a new zero-dependency workspace (interactive wizard, or pass --preset/--render/--yes)
node packages/cli/nulweld.mjs init my-workspace --preset fullstack --render ssr --yes

# 4. Inspect workspace projects & dependency graph, or run affected tasks
npm run graph
npm run affected:test

# 5. Run the full test suite (Node built-in test runner)
npm test

# 6. Verify 0-dependency purity & strict workspace/runtime import boundaries
npm run audit

# 7. Create a content-hashed production build (or build all workspace apps via npm run build:all)
npm run build

# 8. Re-sync & recompile Nulweld Components stylesheets & 775 Fluent design tokens
npm run sync:styles

# 9. Stage all 12 publishable @nulweld/* npm packages into .nulweld/pack/ with bare specifier rewrites
npm run pack:packages
```

---

## Live Showcases Included

- **`apps/demo/` — Official Nulweld Framework Website & Interactive Documentation Portal (`npm start`):**
  - `/` **Home** — Framework hero, zero-dependency metrics, interactive Signals & Fluent UI showcase, architecture overview, and package matrix.
  - `/docs` & `/docs/:slug` **Interactive Documentation** — Full guides covering Getting Started, Signals & Class Components, Primitives (`ErrorBoundary`, `Portal`, `Show`, `For`), Router/i18n/HTTP, Schema, ORM, Server, DevTools/Admin, and CLI.
  - `/components` **38-Component Nulweld Components Gallery** — Live interactive demos for all 38 `@nulweld/components` **Nulweld Components** (`NcButton`, `NcAutocomplete`, `NcDatepicker`, `NcFileUpload`, `NcInfiniteScroll`, `NcTree`, `NcVirtualScroll`, `NcDrawer`, `NcBreadcrumb`, `NcPopover`, `NcSkeleton`, `NcAvatar`, `NcStepper`, `NcDivider`, `NcEmptyState`, and more) with Light/Dark theme switching.
  - `/playground` **Interactive Labs** — Live reactive Signals, Schema validation, and UI state experiments, plus global `Ctrl+K` Quick Search across docs and components.
- **`apps/erp-web/` + `apps/erp-api/` + `libs/erp-shared/` — Flagship Full-Stack ERP Orders Workspace Showcase (`npm run start:fullstack`):**
  - Shared isomorphic DTOs, schemas & types in `libs/erp-shared` (`@workspace/erp-shared`), Fluent Light/Dark SPA in `apps/erp-web`, and NestJS-style SQLite ORM, JWT Auth + RBAC, RFC 6455 WebSockets & SSE, `@nulweld/devtools` (`/__devtools`), and `@nulweld/admin` (`/admin`) in `apps/erp-api`.

---

## Documentation

| Guide / Reference | Focus |
| --- | --- |
| [Getting Started](docs/GETTING_STARTED.md) | Prerequisites (Node 24 LTS), zero-install philosophy, ERP full-stack workspace walkthrough (`apps/erp-web`, `apps/erp-api`, `libs/erp-shared`), and building a feature end-to-end |
| [Server Guide](docs/SERVER_GUIDE.md) | `@nulweld/server`: DI & strict modules, Radix/`URLPattern` routing, pipeline, Auth & RBAC, SSE & RFC 6455 WebSockets, Scheduler, Logger, Testing, and optional Decorator mode |
| [ORM Guide](docs/ORM_GUIDE.md) | `@nulweld/orm`: Entities, relations, QueryBuilder, `sql` tag, `AsyncLocalStorage` transactions, optimistic locking, scopes, SQLite/PostgreSQL/MySQL drivers, migrations, and seeders |
| [Schema & RPC Guide](docs/SCHEMA_AND_RPC.md) | `@nulweld/schema` validation, coercion, Standard Schema v1 (`~standard`), JSON Schema, `entity.toSchema()`, and `@nulweld/http` typed RPC clients |
| [DevTools & Admin Guide](docs/DEVTOOLS_AND_ADMIN.md) | `@nulweld/devtools` Fluent API Explorer / Entity Graph / DI Inspector and `@nulweld/admin` RBAC-hardened CRUD & TSX extensions |
| [CLI & Deployment Guide](docs/CLI_AND_DEPLOYMENT.md) | Complete `@nulweld/cli` reference (`init`, `generate`, `run`, `run-many`, `affected`, `graph`, `dev`, `server`, `build`, `db:*`, `add`, `test`, `audit`), single-port deployment, Node 24 LTS & security checklists |
| [Backend Architecture Specification](docs/BACKEND_ARCHITECTURE.md) | High-level architectural design and invariants for the backend, ORM, and plugins |
| [Full-Stack ERP Demo Guide](apps/erp-api/README.md) | Running `erp-web` + `erp-api` + `erp-shared`, demo credentials, endpoints, architecture map, and E2E tests |

### Package READMEs (All 12 `@nulweld/*` Packages)

- [`@nulweld/web`](packages/core/README.md) — Signals, modular VDOM, Class Components & decorators, unified `inject()`, lifecycle hooks (`onInit`, `onChanges`, `afterViewInit`, `onDestroy`, `onMount`, `onCleanup`), `createId`, `ssrSignal`, declarative primitives (`ErrorBoundary`, `Portal`, `Show`, `For`), SSR/Hydration
- [`@nulweld/router`](packages/router/README.md) — History/hash SPA router with `:param`/`*` matching, lazy routes, loaders, and navigation guards
- [`@nulweld/i18n`](packages/i18n/README.md) — Reactive locale signal, dot-notation translation keys, interpolation, and `Intl` formatters
- [`@nulweld/http`](packages/http/README.md) — Native `fetch` client, `createTypedClient<AppRoutes>()` full-stack RPC, timeouts, `HttpError`, and interceptors
- [`@nulweld/schema`](packages/schema/README.md) — Isomorphic fluent validation, DTO decorators, coercion, Standard Schema v1, and JSON Schema export
- [`@nulweld/orm`](packages/orm/README.md) — Standalone Data Mapper ORM with built-in SQLite, PostgreSQL, and MySQL drivers
- [`@nulweld/server`](packages/server/README.md) — NestJS-inspired Node 24 backend framework with optional zero-dep decorators
- [`@nulweld/devtools`](packages/devtools/README.md) — Opt-in Fluent Light/Dark Developer Portal (`/__devtools`)
- [`@nulweld/admin`](packages/admin/README.md) — Opt-in RBAC-protected, extendable Admin Database Panel (`/admin`)
- [`@nulweld/components`](packages/components/README.md) — **Nulweld Components**: 38 modular Fluent UI components (`Nc*`, `components/*.js`) + Theme, Dialog & Toast services
- [`@nulweld/styles`](packages/styles/README.md) — 775 Fluent Light/Dark CSS tokens and cascade-layered `@layer nc.*` stylesheets for Nulweld Components
- [`@nulweld/cli`](packages/cli/README.md) — Modular zero-dep `nulweld` CLI (`init`, `dev`, `server`, `build`, `db:*`, `add`, `test`, `audit`) + TSX, SCSS & npm-ESM compilers

---

## Packages (Zero-Dependency npm Manifests)

Every package under `packages/` is ready to publish to npm with `dependencies: {}`, `devDependencies: {}`, and zero transitive bloat:

| Package | npm | Source | Runtime | Description |
| --- | --- | --- | --- | --- |
| [`@nulweld/web`](packages/core/README.md) | [npm](https://www.npmjs.com/package/@nulweld/web) | `packages/core/` | Browser + Node | Signals, modular VDOM (`dom-utils`, `vnode`, `hooks`, `primitives`, `reconciler`, `hydrate`, `ssr`), Class Components & Decorators (`@Component`, `@Signal`, `@Computed`, `@Effect`, `@Injectable`, `@Inject`), Unified `inject()`, `createId`, `ssrSignal`, Lifecycle (`onInit`, `onChanges`, `afterViewInit`, `onDestroy`, `onMount`, `onCleanup`), Primitives (`ErrorBoundary`, `Portal`, `Show`, `For`), `html\`...\``, SSR/Hydration, `createApp`, automatic `jsx-runtime` |
| [`@nulweld/router`](packages/router/README.md) | [npm](https://www.npmjs.com/package/@nulweld/router) | `packages/router/` | Browser + Node | History/hash SPA router, `:param` & `*` matching, lazy routes, loaders, guards |
| [`@nulweld/i18n`](packages/i18n/README.md) | [npm](https://www.npmjs.com/package/@nulweld/i18n) | `packages/i18n/` | Browser + Node | Reactive locale signal, dot-notation keys, interpolation, `Intl` formatting |
| [`@nulweld/http`](packages/http/README.md) | [npm](https://www.npmjs.com/package/@nulweld/http) | `packages/http/` | Browser + Node | Native `fetch` client plugin + `createTypedClient` full-stack RPC client with `:param` interpolation, timeouts, `HttpError`, and interceptors |
| [`@nulweld/schema`](packages/schema/README.md) | [npm](https://www.npmjs.com/package/@nulweld/schema) | `packages/schema/` | Browser + Node | Isomorphic fluent validation + `class-validator` / `class-transformer` DTO decorators (`@IsString`, `@MinLength`, `@Min`, `@IsEnum`, `@ValidateNested`, `plainToInstance`, `validate`, `classToSchema`), Standard Schema v1 (`~standard`), JSON Schema |
| [`@nulweld/orm`](packages/orm/README.md) | [npm](https://www.npmjs.com/package/@nulweld/orm) | `packages/orm/` | Node 22/24 | Standalone Data Mapper ORM with TypeORM-style decorators (`@Entity`, `@PrimaryGeneratedColumn`, `@Column`, `@ManyToOne`, `@OneToMany`, `@Index`), `DataSource`, `Repository<T>`, `QueryBuilder`, `sql` tag, ALS transactions, migrations, seeders, built-in SQLite/PostgreSQL/MySQL drivers |
| [`@nulweld/server`](packages/server/README.md) | [npm](https://www.npmjs.com/package/@nulweld/server) | `packages/server/` | Node 22/24 | NestJS-inspired DI/module kernel (`@Module`, `@Controller`, `@Injectable`, `@Get`/`@Post`, `@Body(DtoClass)`, `@RequirePermissions`), Radix + `URLPattern` router, HTTP/1.1 & HTTP/2, Guards/Interceptors/Pipes/Filters, Auth, Security, SSE, RFC 6455 WebSockets, Scheduler, Health, Logger, `OrmModule`, zero-dep decorator compiler (`@nulweld/server/register`), testing utilities |
| [`@nulweld/devtools`](packages/devtools/README.md) | [npm](https://www.npmjs.com/package/@nulweld/devtools) | `packages/devtools/` | Node 24 + Browser UI | Opt-in Fluent Light/Dark API Explorer, ORM Entity/Relation Graph & DI Module Inspector (`/__devtools`) |
| [`@nulweld/admin`](packages/admin/README.md) | [npm](https://www.npmjs.com/package/@nulweld/admin) | `packages/admin/` | Node 24 + Browser UI | Opt-in RBAC-protected, extendable Admin Database Panel (`/admin`) with mandatory `authGuard`, `hiddenFields`/`readOnlyFields` enforcement, soft-delete trash, and custom TSX widgets/actions |
| [`@nulweld/components`](packages/components/README.md) | [npm](https://www.npmjs.com/package/@nulweld/components) | `packages/components/` | Browser + Node SSR | **Nulweld Components**: 38 modular Fluent UI components (`packages/components/components/*.js` — `NcButton`, `NcCard`, `NcTable`, `NcPaginator`, `NcSelect`, `NcAutocomplete`, `NcDatepicker`, `NcFileUpload`, `NcInfiniteScroll`, `NcTree`, `NcVirtualScroll`, `NcDrawer`, `NcBreadcrumb`, `NcPopover`, `NcSkeleton`, `NcAvatar`, `NcStepper`, `NcDivider`, `NcEmptyState`, `NcDialogHost`, `NcToastHost`, `NcLayout`, etc.) styled purely by `@nulweld/styles` |
| [`@nulweld/styles`](packages/styles/README.md) | [npm](https://www.npmjs.com/package/@nulweld/styles) | `packages/styles/` | Browser | Pure native CSS design system for Nulweld Components (775 Fluent Light/Dark CSS tokens, `@layer nc.*`, 30 component stylesheets + bridge, `nulweld-styles.css`) |
| [`@nulweld/cli`](packages/cli/README.md) | [npm](https://www.npmjs.com/package/@nulweld/cli) | `packages/cli/` | Node 24 | Modular zero-dep `nulweld` CLI (`packages/cli/lib/*.mjs`: `init`, `dev`, `server`, `build`, `db:*`, `add`, `test`, `audit`) + TSX, SCSS & npm-ESM compilers |
| [`nulweld`](npm/nulweld/README.md) | [npm](https://www.npmjs.com/package/nulweld) | `npm/nulweld/` | Node 24 | Unscoped CLI launcher wrapper (`npx nulweld ...`) delegating to `@nulweld/cli` |
| [`create-nulweld`](npm/create-nulweld/README.md) | [npm](https://www.npmjs.com/package/create-nulweld) | `npm/create-nulweld/` | Node 24 | Unscoped workspace initializer (`npm create nulweld@latest`) delegating to `@nulweld/cli init` |

---

## Using Nulweld with npm (or Vite)

### Option A: Zero-Build / Zero-Bundler Consumer App (Recommended)

In your own app directory, scaffold with `nulweld init` and run 100% zero-dependency via `nulweld.json` / `nulweld add`, OR install ESM packages via npm and let `@nulweld/cli` serve & build them automatically:

```bash
npm install @nulweld/web @nulweld/router @nulweld/i18n @nulweld/http @nulweld/schema @nulweld/components @nulweld/styles @nulweld/cli
npx nulweld init my-app --preset frontend
npx nulweld dev my-app --port 4200
npx nulweld build my-app --out dist
```

### Option B: Using `@nulweld/web` Inside Vite

Because every `@nulweld/*` package is standard ESM with TypeScript `.d.ts` declarations and clean `exports` maps, Vite projects can consume them directly:

```ts
// vite.config.ts
export default {
  esbuild: {
    jsxFactory: 'h',
    jsxFragment: 'Fragment',
    jsxInject: `import { h, Fragment } from '@nulweld/web'`,
  },
};
```

---

## End-to-End Typed RPC Example (`@nulweld/http` + `@nulweld/server`)

```ts
import { createTypedClient } from '@nulweld/http';
import type { AppRoutes } from '../server/app.module.ts';

const api = createTypedClient<AppRoutes>({
  baseUrl: '/api',
  routes: {
    orders: {
      list: { method: 'GET', path: '/orders' },
      getOne: { method: 'GET', path: '/orders/:id' },
      create: { method: 'POST', path: '/orders' },
      update: { method: 'PATCH', path: '/orders/:id' },
      remove: { method: 'DELETE', path: '/orders/:id' },
    },
  },
});

const { items, total } = await api.orders.list({ query: { page: 1, pageSize: 20 } });
const order = await api.orders.getOne({ params: { id: items[0].id } });
```

---

## Authoring Apps with Classes, Decorators, `.tsx` & `.scss`

```tsx
// app.tsx — Class Component + @Signal + @Computed + @Injectable DI + ErrorBoundary + Show + For
import {
  createApp,
  Component,
  Signal,
  Computed,
  Injectable,
  Inject,
  inject,
  ErrorBoundary,
  Show,
} from '@nulweld/web';
import { IsString, MinLength, IsNumber, Min, plainToInstance, validate } from '@nulweld/schema';
import { createRouter, RouterView } from '@nulweld/router';
import { createI18n, I18N_TOKEN } from '@nulweld/i18n';
import { nulweldComponents, NcLayout, NcButton, TOAST_TOKEN } from '@nulweld/components';

class CreateOrderDto {
  @IsString() @MinLength(2) customer!: string;
  @IsNumber() @Min(1) amount!: number;
}

@Injectable()
class CounterStore {
  @Signal() count: number = 1;
  @Computed() get doubled(): number { return this.count * 2; }
  increment() { this.count++; }
}

@Component()
class CounterPage extends Component {
  @Inject(CounterStore) store!: CounterStore;
  private readonly i18n = inject(I18N_TOKEN);
  private readonly toast = inject(TOAST_TOKEN);

  render() {
    const { t } = this.i18n;
    return (
      <section class="counter-card">
        <h2>{t('APP.TITLE')}</h2>
        <p>Count: {this.store.count} (x2 = {this.store.doubled})</p>
        <Show when={this.store.count > 0}>
          <NcButton
            status="primary"
            onClick={async () => {
              this.store.increment();
              const dto = plainToInstance(CreateOrderDto, { customer: 'Acme', amount: this.store.count });
              const errs = await validate(dto);
              this.toast.show({ message: `Count is ${this.store.count} (errors: ${errs.length})`, status: 'success' });
            }}
          >
            Increment
          </NcButton>
        </Show>
      </section>
    );
  }
}

createApp(() => (
  <NcLayout>
    <ErrorBoundary fallback={(err, reset) => <NcButton onClick={reset}>Retry: {err.message}</NcButton>}>
      <RouterView />
    </ErrorBoundary>
  </NcLayout>
))
  .provide(CounterStore)
  .use(createI18n({ locale: 'en', messages: { en: { APP: { TITLE: 'Hello Nulweld' } } } }))
  .use(createRouter({ routes: [{ path: '/', component: CounterPage }] }))
  .use(nulweldComponents({ theme: 'default' }))
  .mount('#app');
```

---

## CLI Commands

| Command | Description |
| --- | --- |
| `node packages/cli/nulweld.mjs init [dir] [--preset fullstack\|frontend\|backend\|empty] [--render ssr\|spa\|api-only] [--name <pkg>] [--scope <scope>] [--yes] [--force]` | Interactive wizard or non-interactive scaffolder creating a zero-dependency `apps/` + `libs/` workspace (`fullstack`, `frontend`, `backend`, or `empty` preset; `ssr`/`spa`/`api-only` render mode) with tokens-only SCSS, `nulweld.json`, `tsconfig.json`, and audit-clean starter code. |
| `node packages/cli/nulweld.mjs generate\|g app\|lib <name> [--type frontend\|backend\|fullstack] [--runtime isomorphic\|browser\|node] [--scope <tag>]` | Generates a new workspace application (`apps/<name>`) or library (`libs/<name>`) wired into `nulweld.json`, `tsconfig.json`, and boundary tags. |
| `npm start` / `node packages/cli/nulweld.mjs dev [project[:port]...] [--all] [--port 4200] [--proxy http://...]` | Graph-aware workspace dev server compiling `.tsx`/`.ts` -> ESM and `.scss` -> CSS in memory, injecting import maps + SSE live reload (`/__nulweld_hmr`), CSS hot-swap, SPA fallback, and strict symlink/traversal blocking. |
| `npm run start:fullstack` / `node packages/cli/nulweld.mjs dev <project\|dir> [--api <serverEntry>] [--ssr] [--port 4200] [--api-port 3000] [--decorators\|--no-decorators]` | Full-stack dev mode: launches frontend dev server + watched backend server child process (with optional `--ssr` live SSR + HMR proxy) and auto-proxies `/api/*`, `/__devtools/*`, `/admin/*`, `/health/*`, and WebSocket TCP upgrades (`/ws/*`). |
| `node packages/cli/nulweld.mjs server <project\|entry> [--watch] [--port 3000] [--host 127.0.0.1] [--decorators\|--no-decorators]` | Runs a `@nulweld/server` project or entry directly with Node (`--watch` auto-restarts on edits; auto-preloads `@nulweld/server/register` by default unless `--no-decorators` is passed). |
| `node packages/cli/nulweld.mjs run <project>:<target> [--skip-cache] [--parallel N]` | Executes a workspace project target (`build`, `test`, `lint`, `audit`, `dev`, `server`) with topological dependency ordering and local `.nulweld/cache` caching. |
| `node packages/cli/nulweld.mjs run-many -t <build\|test\|lint\|audit> [--projects a,b] [--exclude c] [--parallel N] [--skip-cache]` | Runs a target across multiple (or all) workspace projects in dependency order with parallel execution and caching. |
| `node packages/cli/nulweld.mjs affected -t <build\|test\|lint\|audit> [--base main] [--head HEAD] [--parallel N] [--skip-cache]` | Runs a target only for projects affected by git changes between `--base` and `--head` (plus dependents). |
| `node packages/cli/nulweld.mjs graph [--format text\|json\|mermaid\|html] [--out <file>]` | Visualizes or exports the workspace project dependency graph. |
| `node packages/cli/nulweld.mjs show projects [--affected] [--type app\|lib] [--json]` / `show project <name>` | Inspects registered workspace projects, tags, targets, and affected status. |
| `node packages/cli/nulweld.mjs lint [project] [--skip-cache]` | Runs workspace module-boundary, runtime-containment, and token linting across all projects or a single project. |
| `node packages/cli/nulweld.mjs reset` | Clears the local task computation cache (`.nulweld/cache`). |
| `npm run build` / `node packages/cli/nulweld.mjs build [project\|dir=demo] [--out dist] [--api <serverEntry>]` | Static hashed frontend build (`<out>/`, or `<out>/client/` in `--api` mode) AND (with `--api` or backend project) ahead-of-time server compilation into `<out>/server/` (plus `<out>/server/ssr-manifest.json`) for isolated single-port production startup. |
| `node packages/cli/nulweld.mjs db:generate <name> [--config <file>] [--from-db]` | Diffs `@nulweld/orm` entities against `.nulweld-orm-snapshot.json` (or live DB with `--from-db`) and writes a timestamped TypeScript migration. |
| `node packages/cli/nulweld.mjs db:migrate [--config <file>] [--to <name>]` | Applies pending migrations via `_nulweld_migrations` with checksum verification and locking. |
| `node packages/cli/nulweld.mjs db:revert [--config <file>] [--steps 1]` | Reverts the last applied migration(s). |
| `node packages/cli/nulweld.mjs db:status [--config <file>]` | Prints applied and pending migration status. |
| `node packages/cli/nulweld.mjs db:seed [name] [--config <file>]` | Runs idempotent database seeders with `DataSource` and repository access. |
| `node packages/cli/nulweld.mjs add <pathOrHttpsUrl> --as <specifier> [--dir .]` | Vendors a local folder/file or HTTPS module into `<dir>/vendor/<safeName>/` with atomic temp staging, manual HTTPS redirect checks, size caps, and SHA-256 `nulweld.lock.json` integrity hashes. Zero scripts executed. |
| `npm test` / `node packages/cli/nulweld.mjs test [project\|filter]` | Discovers root `tests/**/*.test.mjs` and collocated `apps/*` / `libs/*` `*.test.ts` (and `*.spec.*`) test files cross-platform, preloading `@nulweld/server/register` automatically for TypeScript decorator/SSR/alias resolution and executing with `node --test`. |
| `npm run sync:styles` / `node packages/styles/sync-styles.mjs [--from <path>]` | Compiles Nulweld Components stylesheets & 775 Fluent design tokens (`@layer nc.*`, `.nc-theme-*`). |
| `npm run pack:packages` / `node scripts/pack-packages.mjs [--out .nulweld/pack]` | Stages all 12 `@nulweld/*` packages for npm publication, rewriting intra-repo relative imports into canonical bare `@nulweld/*` specifiers and validating every manifest export target. |
| `npm run audit` / `node packages/cli/nulweld.mjs audit [project\|dir=.]` | Verifies zero external deps & zero install scripts in every `package.json`, zero `node_modules/`, zero lockfiles, zero external CDN URLs, and strict workspace/runtime `node:*` import boundaries. |

---

## Zero-Dependency Proof

Run the built-in auditor at any time:

```bash
npm run audit
```

It fails with a non-zero exit code if any `package.json` declares external `dependencies`/`devDependencies`/`optionalDependencies`/`bundledDependencies` or install scripts, if any `node_modules/` directory or lockfile exists, if any browser-only package/client imports a `node:*` built-in, or if any external CDN URL or unmapped bare module specifier is imported anywhere in the repository.

---

## Production Readiness & Security

While all 12 `@nulweld/*` framework packages ship with **0 external dependencies**, applications built on Nulweld are standard Node.js 24 ESM and can freely install any npm SDK (`stripe`, `@aws-sdk/client-s3`, `ioredis`, `pg`, `mysql2`, `@opentelemetry/api`, etc.).

- [**Security Policy (`SECURITY.md`)**](SECURITY.md) — Supported versions (`0.2.x`), private vulnerability reporting & SLAs, built-in security defenses, and how to run the 38-probe adversarial pentest regression suite (`tests/server/pentest.test.mjs`).
- [**Production Readiness Guide**](docs/production-readiness.md) — Hardening checklist (`securityHeaders`, `cors`, `ThrottleGuard`, `bodyOptions`, `AuthModule`, fail-closed `NODE_ENV=production`), horizontal scaling, `HealthModule` & `MetricsModule` (`/metrics`), OpenTelemetry tracing, graceful shutdown, and database resilience.
- [**Production Recipes (`docs/recipes/`)**](docs/recipes/production-integrations.md):
  - [Driver Escape Hatch (`pg` & `mysql2`)](docs/recipes/driver-escape-hatch-pg-mysql2.md) — 10-line drop-in guides for `adaptPgPool` and `adaptMysql2Pool`.
  - [Horizontal Scaling with Redis](docs/recipes/horizontal-scaling-redis.md) — Atomic `ioredis` `RateLimitStore` + multi-replica WebSocket Pub/Sub fanout.
  - [Production Integrations](docs/recipes/production-integrations.md) — Stripe webhook HMAC (`@RawBodyCapture()`), S3/R2 streaming uploads, OIDC / Entra ID `RS256` JWKS auth, and OpenTelemetry tracing.
  - [Dockerfile](docs/recipes/Dockerfile), [docker-compose.prod.yml](docs/recipes/docker-compose.prod.yml), and [k8s-deployment.yaml](docs/recipes/k8s-deployment.yaml) — Minimal non-root Node 24 container, MySQL 8 production Compose stack, and Kubernetes rolling deployment + pre-deploy migration Job.
