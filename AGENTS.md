# Nulweld — Agent Navigation Map

This repository (`nulweld`) is a **100% zero-dependency** open-source **full-stack** web application framework featuring native `.tsx` & `.scss` support, Signals, 38 **Nulweld Components** (`Nc*`), isomorphic schema validation, a standalone Data Mapper ORM, a NestJS-inspired Node 24 backend framework, Nulweld UI DevTools & Admin panels, and a modular zero-dep CLI (`npm start` & `npm run start:fullstack` ready out of the box with zero `node_modules`).

## Hard Rules (Non-Negotiable)

1. **ZERO external dependencies**, **ZERO `node_modules`**, **ZERO npm/yarn/pnpm lockfiles** anywhere in this repository.
   - Root `package.json` and `packages/*/package.json` manifests are strictly zero-dependency (`dependencies: {}`, `devDependencies: {}`, `engines.node >= 24.0.0`, 0 lifecycle install scripts `preinstall`/`install`/`postinstall`/`preprepare`/`prepare`/`postprepare`/`prepublish`, `peerDependencies` limited to `@nulweld/*`).
   - `tsconfig.json` is an editor-only TypeScript IntelliSense config (`noEmit: true`).
2. **Pure ES Modules + Native TSX/SCSS + First-Class Decorators**:
   - Runtime library packages under `packages/*/` are zero-compile `.js` + `.d.ts` so they run directly in browsers and Node with zero build step.
   - Browser apps (`apps/demo/`, `apps/erp-web/`) use **`.tsx`**, **`.ts`**, and **`.scss`** (including `@Component`, `@Signal`, `@Computed`, `@Effect`, `@Injectable`, `@Inject`, and `class-validator` DTO decorators), compiled natively on the fly by `packages/cli/tsx-compiler.mjs` (lowering browser decorators against `@nulweld/web` runtime helpers — never `@nulweld/server`) and `packages/cli/scss-compiler.mjs`.
   - Shared workspace libraries (`libs/erp-shared/`, `@workspace/erp-shared`) hold isomorphic DTOs, schemas, and contracts consumed seamlessly by browser apps (via `/libs/*` + auto-merged import map), Node servers (`register.mjs` & AOT `compileServerProject`), and TypeScript (`tsconfig.json` `paths`).
   - Backend apps (`apps/erp-api/`) support both NestJS/TypeORM/class-validator decorated TypeScript classes (auto-loaded via `packages/server/register.mjs` in `dev`, `server`, `test`, and `db:*`, and ahead-of-time lowered in `build`) AND zero-compile erasable TypeScript.
   - Node CLI & test files use `.mjs`.
3. **Relative intra-repo imports inside `packages/`**: Official packages import sibling packages via relative paths (`../core/index.js`, `../schema/index.js`, `../orm/index.js`, `../server/index.js`) so they run directly without `node_modules` or custom loaders.
4. **Browser vs Node Runtime & Module Boundaries (`npm run audit` enforced)**:
   - Browser-only packages & apps (`packages/core`, `router`, `i18n`, `http`, `components`, `styles` runtime, `apps/demo/`, `apps/erp-web/`, and `packages/*/client/`) MUST NEVER import `node:*` built-ins or `runtime:node` projects.
   - Isomorphic libraries (`packages/schema/`, `libs/erp-shared/`) may only depend on isomorphic libraries (never `node:*` or browser-only packages).
   - Node-side backend packages & apps (`packages/orm/`, `packages/server/`, `packages/cli/`, server files in `packages/devtools/` & `packages/admin/`, `apps/erp-api/`, `tests/`) may import `node:*` built-ins; arbitrary `app -> app` imports are blocked unless declared via `ssr: { project, entry }` in `project.json`.
5. **Browser apps use Import Maps** declared in `nulweld.json`:
   - `@nulweld/web` -> `/packages/core/index.js`
   - `@nulweld/router` -> `/packages/router/index.js`
   - `@nulweld/i18n` -> `/packages/i18n/index.js`
   - `@nulweld/http` -> `/packages/http/index.js`
   - `@nulweld/schema` -> `/packages/schema/index.js`
   - `@nulweld/components` -> `/packages/components/index.js`
   - `@nulweld/styles/` -> `/packages/styles/`
6. **Security invariants**: Never use `innerHTML` for user text; reject `javascript:`, `vbscript:`, and `data:text/html` URLs; maintain strict path-traversal, SSRF/origin-pinning & symlink-escape rejection in `packages/cli/lib/`, `packages/server/static-ssr.js`, `packages/devtools/`, and `packages/admin/`; reject `__proto__`/`constructor`/`prototype` keys; parameterize all SQL; enforce mandatory `authGuard` + server-side `hiddenFields`/`readOnlyFields` in `@nulweld/admin`; disable `@nulweld/devtools` and `orm.synchronize` in production by default; never use `eval`/`new Function`.
7. **Theme tokens only**: Demo/DevTools/Admin `.scss`/`.css` must reference CSS custom properties (`var(--...)`) defined in `packages/styles/tokens.css` so Light (`.nc-theme-default`) and Dark (`.nc-theme-dark`) themes stay consistent.

## Directory Map

| Path | Package / Purpose | Local Guide |
| --- | --- | --- |
| `package.json` | Script-only zero-dep workspace manifest (`start`, `start:fullstack`, `build`, `build:all`, `test`, `lint`, `audit`, `graph`, `affected:test`) | — |
| `nulweld.json` | Root workspace manifest (`workspace` layout, scope, cache, affected, targetDefaults, boundary rules) & browser import map | — |
| `tsconfig.json` | Editor-only TypeScript/TSX IntelliSense config (`jsx: "react-jsx"`, `jsxImportSource: "@nulweld/web"`, `experimentalDecorators: true`, `@nulweld/*` + `@workspace/*` path mappings) | — |
| `packages/core/` | `@nulweld/web` — Signals, modular VDOM (`dom-utils`, `vnode`, `hooks`, `primitives`, `reconciler`, `hydrate`, `ssr`, `vdom` barrel), Unified DI & Lifecycle (`inject`, `runInInjectionContext`, `getContext`, `createId`, `ssrSignal`, `getSsrState`, `onInit`, `onChanges`, `afterViewInit`, `afterViewChecked`, `onDestroy`, `onMount`, `onCleanup`), Primitives (`ErrorBoundary`, `Portal`, `Show`, `For`), Class Components & Decorators, `html\`...\``, SSR/Hydration, `createApp`, automatic `jsx-runtime` | `packages/core/AGENTS.md` |
| `packages/router/` | `@nulweld/router` — SPA Router (`createRouter`, `RouterView`, `Link`, `ROUTER_TOKEN`) | `packages/router/AGENTS.md` |
| `packages/i18n/` | `@nulweld/i18n` — Reactive i18n (`createI18n`, `I18N_TOKEN`, `Intl` formatters) | `packages/i18n/AGENTS.md` |
| `packages/http/` | `@nulweld/http` — Native fetch client & typed full-stack RPC client (`createHttpClient`, `createTypedClient`, `HTTP_TOKEN`, `TYPED_HTTP_TOKEN`, `HttpError`) | `packages/http/AGENTS.md` |
| `packages/schema/` | `@nulweld/schema` — Isomorphic fluent validation + `class-validator` / `class-transformer` DTO decorators (`@IsString`, `@MinLength`, `@Min`, `@IsEnum`, `@ValidateNested`, `plainToInstance`, `validate`, `classToSchema`), Standard Schema v1 (`~standard`), JSON Schema | `packages/schema/AGENTS.md` |
| `packages/orm/` | `@nulweld/orm` — Standalone TypeORM-like Data Mapper ORM with `@Entity`/`@Column`/`@ManyToOne`/`@OneToMany`/`@Index` decorators, `DataSource`, `Repository`, `QueryBuilder`, `sql` tag, ALS transactions, migrations, seeders, SQLite/PG/MySQL drivers | `packages/orm/AGENTS.md` |
| `packages/server/` | `@nulweld/server` — NestJS-inspired Node 24 DI/module kernel, 5-phase lifecycle hooks & decorators, Radix+`URLPattern` router, Guards/Interceptors/Pipes/Filters, Auth, Security, SSE, RFC 6455 WebSockets, Scheduler, Health, Logger, `WebAppModule`/`StaticAssetsModule`/`SsrModule` (with `forRootAsync`), `.ts`/`.tsx` SSR & decorator loader (`register.mjs`) | `packages/server/AGENTS.md` |
| `packages/devtools/` | `@nulweld/devtools` — Opt-in Nulweld UI Fluent Light/Dark API Explorer, ORM Entity Graph & DI Module Inspector (`/__devtools`) | `packages/devtools/AGENTS.md` |
| `packages/admin/` | `@nulweld/admin` — Opt-in RBAC-protected, extendable Nulweld UI Admin Database Panel (`/admin`) | `packages/admin/AGENTS.md` |
| `packages/styles/` | `@nulweld/styles` — Nulweld Components CSS design system (775 Fluent Light/Dark tokens, `@layer nc.*`, 30 component stylesheets + bridge, `nulweld-styles.css`) | `packages/styles/AGENTS.md` |
| `packages/components/` | `@nulweld/components` — **Nulweld Components**: 38 modular Fluent UI components (`Nc*`, including `NcButton`, `NcTable`, `NcAutocomplete`, `NcDatepicker`, `NcTree`, `NcDrawer`, `NcBreadcrumb`, `NcPopover`, `NcSkeleton`, `NcAvatar`/`NcAvatarGroup`, `NcStepper`, `NcDivider`, `NcEmptyState`) styled purely by `@nulweld/styles` | `packages/components/AGENTS.md` |
| `packages/cli/` | `@nulweld/cli` — Modular Nx-class workspace CLI (`nulweld.mjs` facade + `lib/{constants,utils,lexer,html,terminal,workspace,graph,boundaries,cache,affected,runner,generate,ai,mcp,dev-server,watcher,builder,vendor,db,audit,init}.mjs`) supporting `init`, `generate`/`g` (`app`, `lib`, `resource`), `ai` (`init`/`sync` multi-agent), `mcp` (zero-dep stdio MCP server), `run`, `run-many`, `affected`, `graph`, `show`, `reset`, `dev`, `server`, `build`, `db:*`, `add`, `test`, `lint`, `audit` (`--json` agent output) + TSX, SCSS & npm-ESM compilers | `packages/cli/AGENTS.md` |
| `plugins/nulweld/` | Official multi-agent consumer plugin (Antigravity `plugin.json` + `mcp_config.json`, Claude Code `.claude-plugin/plugin.json` + `.mcp.json`, flat `#5BA3E6` `assets/logo.svg`, `rules/AGENTS.md`, `agents/`, `skills/`) for developers building apps on Nulweld | `plugins/nulweld/README.md` |
| `apps/demo/` | Official Nulweld Framework Website, Interactive Documentation Portal (17 guides across Start, Workspace, Frontend, Backend, Full-Stack & Operations), 38-Component Gallery & 5 Playground Labs (`/` Home, `/docs`, `/components`, `/playground`, `Ctrl+K` Quick Search) | — |
| `apps/erp-web/` | Flagship full-stack ERP Orders frontend SPA (`apiProject: "erp-api"`, consumes `@workspace/erp-shared`) | — |
| `apps/erp-api/` | Flagship full-stack ERP Orders Node 24 backend (`ssr: erp-web`, ORM, Auth, WS, SSE, DevTools, Admin, consumes `@workspace/erp-shared`) | `apps/erp-api/README.md` |
| `libs/erp-shared/` | Shared isomorphic ERP domain constants, `class-validator` DTOs, `@nulweld/schema` schemas & TypeScript contracts (`@workspace/erp-shared`) | — |
| `tests/` | Zero-dep `node --test` suites (`core/`, `plugins/`, `ui/`, `cli/`, `schema/`, `orm/`, `server/`, `devtools/`, `admin/`, `fullstack/`) plus collocated `*.test.ts` inside `apps/*` & `libs/*` | — |

## Verification Commands

```bash
npm start                                                      # Zero-install official Nulweld website & docs portal (apps/demo on port 4200)
npm run start:fullstack                                        # Full-stack ERP Orders dev server (apps/erp-web :4200 + apps/erp-api :3000 + libs/erp-shared)
npm run dev:all                                                # Multi-app workspace dev watcher (demo :4200 + erp-web :4201 + erp-api :3000)
node packages/cli/nulweld.mjs init [dir] [--preset fullstack|frontend|backend|empty] [--render ssr|spa|api-only] [--name <pkg>] [--agents all|universal,claude,cursor,copilot] [--no-ai] [--yes] [--force]
node packages/cli/nulweld.mjs generate|g app|lib|resource <name> [--type frontend|backend|fullstack] [--runtime isomorphic|browser|node] [--project <api>] [--shared <lib>] [--dry-run]
node packages/cli/nulweld.mjs ai [init|sync] [--dir .] [--agents all|universal,claude,cursor,copilot] [--force] [--no-mcp] [--strict-zero-dep] [--json]
node packages/cli/nulweld.mjs mcp [--dir .] [--allow-write]    # Zero-dep stdio MCP server (docs, UI tokens, graph, audit, DevTools)
npm run sync:llms                                              # Regenerate apps/demo/llms.txt & llms-full.txt
node packages/cli/nulweld.mjs run <project>:<target> [--skip-cache]
node packages/cli/nulweld.mjs run-many -t <build|test|lint|audit> [--projects a,b] [--parallel N]
node packages/cli/nulweld.mjs affected -t <build|test|lint|audit> [--base main] [--head HEAD]
node packages/cli/nulweld.mjs graph [--format text|json|mermaid|html]
node packages/cli/nulweld.mjs show projects [--affected] [--type app|lib]
node packages/cli/nulweld.mjs reset                            # Clear .nulweld/cache
node packages/cli/nulweld.mjs dev [project[:port]...] [--all] [--api <entry>] [--ssr] [--port 4200] [--api-port 3000] [--verbose]
node packages/cli/nulweld.mjs server <project|entry> [--watch] [--port 3000] [--decorators]
node packages/cli/nulweld.mjs build <project|dir> [--out dist] [--api <entry>] [--external <spec,...>]
node packages/cli/nulweld.mjs db:generate <name> [--config <file>] [--from-db]
node packages/cli/nulweld.mjs db:migrate|db:revert|db:status|db:seed [--config <file>]
npm test                                                       # Run all root + collocated tests (node --test)
npm run audit                                                  # Verify 0 external deps, 0 node_modules, 0 lockfiles & workspace/runtime boundaries
npm run sync:styles                                            # Recompile Nulweld Components stylesheets & 775 tokens
```
