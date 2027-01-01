# `@nulweld/cli` — Agent API Reference

Entry point: `packages/cli/nulweld.mjs` (100% zero-dependency, Node built-ins only; `engines.node >= 24.0.0`, tested on Node v22.21.1 & Node 24+; published as `@nulweld/cli` with `bin: { "nulweld": "./nulweld.mjs" }`).

## Modular Architecture (`packages/cli/`)

- `packages/cli/nulweld.mjs` — Thin CLI argument parser, `runTests`, `main()` entrypoint, and complete backwards-compatible re-export facade over `lib/*.mjs`.
- `packages/cli/lib/constants.mjs` — MIME types, security headers, forbidden lockfiles/install scripts, browser-vs-Node audit boundaries, proxy prefixes, CLI boolean flags, and path anchors (`CLI_PACKAGE_DIR`, `CLI_PACKAGES_DIR`, `CLI_REPO_ROOT`).
- `packages/cli/lib/utils.mjs` — Path-safety guards (`hasUnsafeRawPath`, `isPathInside`, `validateSafeDiskPath`, `resolveSafePath`, `assertSafeOutDir`), port validation (`parsePortOption`), IPv6 URL host formatting, watch filters, SHA-256 hashing, workspace/config/npm discovery, and `walkFiles`.
- `packages/cli/lib/lexer.mjs` — Zero-dep JS/TS tokenizer (`tokenizeJS`), import/require specifier parsers (`extractImportSpecifiers`, `extractRequireSpecifiers`), asset string extractor, and span-safe text rewriter (`rewriteImportSpecifiers`).
- `packages/cli/lib/html.mjs` — Import-map injection, XSS-safe script JSON (`serializeJsonForScript`) & attribute escaping (`escapeHtmlAttr`), HTML tag attribute parsing, and SSE HMR + Shadow DOM error-overlay injection (`transformDevHtml`).
- `packages/cli/lib/terminal.mjs` — Zero-dep Vite/Clack terminal UI toolkit (`formatCard`, `formatTable`, `formatRail*`, `createSpinner`, `formatCodeFrame`, `createProjectPrefixer`, `createCliLogger`, `supportsColor`, `stripAnsi`).
- `packages/cli/lib/workspace.mjs` — Native workspace & `project.json` discovery (`loadWorkspace`, `resolveWorkspaceLibSpecifier`, `resolveProjectOrDir`, `findOwningProject`, `resolveProjectTarget`, `buildWorkspaceLibImports`).
- `packages/cli/lib/graph.mjs` — Static + implicit project dependency graph (`buildProjectGraph`, `topoSortProjects`, `buildTaskGraph`, `formatProjectGraph` for `text`/`json`/`mermaid`/`html`).
- `packages/cli/lib/boundaries.mjs` — Shared module boundary engine (`checkWorkspaceBoundaries`, `isNodeAllowedByWorkspace`, `isTokenEnforcedByWorkspace`) enforcing app/lib isolation, declared SSR links, public `importPath`, runtime containment, and tag rules.
- `packages/cli/lib/cache.mjs` — Local content-addressed task computation cache (`.nulweld/cache`: `computeTaskHash`, `readCacheEntry`, `writeCacheEntry`, `restoreCacheOutputs`, `resetCache`).
- `packages/cli/lib/affected.mjs` — Git change detection & reverse-graph affected project computation (`getChangedFiles`, `computeAffectedProjects`).
- `packages/cli/lib/runner.mjs` — Workspace DAG task runner (`runTarget`, `runMany`, `runAffected`, `discoverProjectTestFiles`) with bounded parallelism and `.nulweld/cache` integration.
- `packages/cli/lib/generate.mjs` — Workspace project & CRUD vertical-slice generators (`generateProject`, `buildResourceFiles` for `app` [`frontend`/`backend`/`fullstack`], `lib` [`isomorphic`/`browser`/`node`], and `resource`, updating `tsconfig.json` `paths` automatically and supporting `--dry-run`).
- `packages/cli/lib/ai.mjs` — Multi-agent consumer AI kit generator (`buildConsumerAiFiles`, `initConsumerAi`, `normalizeAiTargets`, `VALID_AI_TARGETS`) scaffolding `AGENTS.md` + `.agents/{rules,agents,skills}` + `.mcp.json` (Antigravity/Codex), `CLAUDE.md` (Claude Code), `.cursor/rules/nulweld.mdc` + `.cursor/mcp.json` (Cursor), `.github/copilot-instructions.md` + `.vscode/mcp.json` (VS Code / GitHub Copilot), non-destructive JSON config merging, and optional strict zero-dep hooks (`.agents/hooks.json` + `.claude/settings.json`).
- `packages/cli/lib/mcp.mjs` — Built-in zero-dependency stdio JSON-RPC 2.0 MCP server (`createNulweldMcpHandler`, `startMcpServer`) exposing `nulweld_workspace_graph`, `nulweld_docs`, `nulweld_ui_tokens`, `nulweld_audit`, `nulweld_db_status`, `nulweld_live_introspect`, and `nulweld_generate`.
- `packages/cli/lib/dev-server.mjs` — Backend server runner (`startBackendServer`), port probe (`checkPortAvailable`), graph-aware file watcher (`createWorkspaceWatcher`), origin-pinned HTTP & WebSocket TCP/TLS reverse proxy, and full-stack dev server (`startDevServer`) mounting `/packages/*`, `/libs/*`, `/vendor/*`, and `/__npm/*`.
- `packages/cli/lib/watcher.mjs` — Multi-app workspace dev orchestrator (`startWorkspaceDev`, `parseDevTargetSpec`, `attachInteractiveShortcuts`) with `--all`, `project:port`, backend deduplication, port-collision warning+skip (no auto-port), unified startup card, multiplexed log prefixing, and Vite TTY keyboard shortcuts.
- `packages/cli/lib/builder.mjs` — Ahead-of-time server decorator/TS compiler (`compileServerProject`) with external local & workspace `libs/*` bundling and static Merkle-hashed frontend builder (`buildProject`).
- `packages/cli/lib/vendor.mjs` — Vendored package manager (`addPackage`) with manual HTTPS redirect validation, bounded streaming downloads, filename allowlist, atomic directory staging, and SHA-256 `nulweld.lock.json`.
- `packages/cli/lib/db.mjs` — ORM database CLI (`dbGenerate`, `dbMigrate`, `dbRevert`, `dbStatus`, `dbSeed`) with automatic `@nulweld/server/register` decorator loading.
- `packages/cli/lib/audit.mjs` — Zero-dependency auditor (`isNodeAllowedFile`, `auditProject`) enforcing 0 external deps, 0 `node_modules`, 0 lockfiles, 0 CDN links, strict browser-vs-Node boundaries, and workspace module boundaries.
- `packages/cli/lib/init.mjs` — Workspace-first scaffolder (`initProject`, `promptInitOptions`, `sanitizePackageName`, `VALID_INIT_TEMPLATES`/`VALID_INIT_PRESETS`, `VALID_RENDER_MODES`) always creating an `apps/` + `libs/` workspace with chosen preset (`fullstack`, `frontend`, `backend`, or `empty`).
- `packages/cli/tsx-compiler.mjs` — `compileTsx`, `compileTs`, `transformJsx`, `hasCodeDecorator`, `collectTopLevelBindings` — recursive-descent JSX -> `h()`/`Fragment` transformer + browser decorator lowering against `@nulweld/web` (lazy-loading `../server/decorator-compiler.mjs`) + Node `stripTypeScriptTypes` (with `mode: 'transform'` fallback).
- `packages/cli/scss-compiler.mjs` — `compileScss(source, filePath, options?) => { css, dependencies }` — `@use`/`@import` partials with `rootDir` traversal guards & workspace `aliases`, built-in `sass:map` (`has-key`, `get`, `merge`, `deep-merge`, `set`, `keys`, `values`, `remove`), `$variables` (`!default`, `!global`, `#{$var}`), unit-aware arithmetic (`+ - * / %`, parentheses; `/` divides only with a variable/function operand or inside `()`, `#{}`, `@return`, `@for`, `@if`), `@function`/`@return` & `@error`, `@while`, `@debug`/`@warn` (stderr only), built-ins (`if`, `nth`, `length`, `percentage`, `round`, `ceil`, `floor`, `abs`, `unit`, `unitless`, `quote`, `unquote`, `str-length`, `to-upper-case`, `to-lower-case`), clear build errors for unsupported constructs (nested property blocks, Sass colour functions, extra call arguments), `@mixin`/`@include`/`@content`, nested rules + `&` parent expansion, control flow (`@if`/`@each`/`@for`), and `@media`/`@supports`/`@container`/`@layer`/`@starting-style`/`@scope` bubbling.
- `packages/cli/npm-resolver.mjs` — `discoverNpmImports`, `resolveNpmRequest` — optional consumer `node_modules` ESM auto-resolution (`/__npm/*`) with `exports` (`browser` > `import` > `default`) priority, prototype-key rejection, safe frontend asset allowlist, and strict `realpathSync` containment.

## CLI Commands

- `nulweld init [dir] [--preset fullstack|frontend|backend|empty] [--render ssr|spa|api-only] [--name <pkg>] [--scope <scope>] [--agents all|universal,claude,cursor,copilot] [--no-ai] [--no-mcp] [--strict-zero-dep] [--yes] [--force]`
  - Always scaffolds a structured zero-dependency `apps/` + `libs/` Nulweld workspace with `nulweld.json`, `project.json`, `tsconfig.json`, multi-agent consumer AI kit (`AGENTS.md`, `.agents/`, `CLAUDE.md`, `.cursor/`, `.github/copilot-instructions.md`, `.vscode/mcp.json`, `.mcp.json`), tokens-only SCSS, and collocated tests passing `auditProject` with 0 violations.
- `nulweld generate|g app <name> [--type frontend|backend|fullstack] [--render spa|ssr|api-only] [--scope <tag>] [--port 4200] [--api-port 3000] [--dry-run] [--json]`
- `nulweld generate|g lib <name> [--runtime isomorphic|browser|node] [--scope <tag>] [--import-path <alias>] [--dry-run] [--json]`
- `nulweld generate|g resource <name> [--project <api-app>] [--shared <isomorphic-lib>] [--dry-run] [--force] [--json]`
- `nulweld ai [init|sync] [--dir .] [--agents all|universal,claude,cursor,copilot] [--force] [--no-mcp] [--strict-zero-dep] [--json]`
- `nulweld mcp [--dir .] [--allow-write]`
- `nulweld run <project>:<target> [--skip-cache] [--parallel N]`
- `nulweld run-many -t <target> [--projects a,b] [--exclude c] [--parallel N] [--skip-cache]`
- `nulweld affected -t <target> [--base main] [--head HEAD] [--parallel N] [--skip-cache]`
- `nulweld graph [--format text|json|mermaid|html] [--out <file>]`
- `nulweld show projects [--affected] [--type app|lib] [--json]` / `nulweld show project <name>`
- `nulweld reset` (clears `.nulweld/cache`)
- `npm start` / `npm run dev:all` / `nulweld dev [project[:port]...] [--all] [--port 4200] [--host 127.0.0.1] [--proxy http://...] [--api <serverEntry>] [--api-port 3000] [--ssr] [--decorators|--no-decorators] [--verbose]`
  - Orchestrates one or many workspace projects (`--all`, `demo erp-web`, `demo:4200`) under a shared graph-aware watcher; warns & skips conflicting ports (never auto-ports); compiles `.tsx`/`.ts`/`.scss` on save with terminal code-frame errors + browser Shadow DOM error overlay + CSS hot-swap; restarts affected backends and waits for readiness before reloading affected browsers; supports Vite TTY shortcuts (`r`, `s`, `o`, `c`, `g`, `v`, `h`, `q`).
- `nulweld server <project|entry> [--watch] [--port 3000] [--host 127.0.0.1] [--decorators|--no-decorators] [--verbose]`
- `npm run build` / `nulweld build [project|dir=demo] [--out dist] [--api <serverEntry>] [--external <spec,...>] [--skip-cache]`
- `nulweld lint [project] [--skip-cache] [--json]`
- `nulweld db:generate <name> [--config <file>] [--from-db] [--out <dir>] [--format ts|js|mjs]`
- `nulweld db:migrate [--config <file>] [--to <name>]`
- `nulweld db:revert [--config <file>] [--steps 1]`
- `nulweld db:status [--config <file>] [--json]`
- `nulweld db:seed [name] [--config <file>]`
- `nulweld add <localPathOrHttpsUrl> --as <specifier> [--dir .]`
- `npm test` / `nulweld test [filter]`
- `npm run audit` / `nulweld audit [dir=.] [--json]`

## Programmatic Exports (`packages/cli/nulweld.mjs`)

- `initProject({ dir, preset, template, render, name, scope, ai, agents, mcp, strictZeroDep, force, silent })` / `promptInitOptions(...)`
- `generateProject({ generator, name, appType, render, runtime, scope, importPath, project, shared, port, apiPort, dir, dryRun, force, silent })` / `buildResourceFiles({ resourceName, targetProject, sharedLib })`
- `buildConsumerAiFiles({ pkgName, scope, preset, renderMode, projects, agents, targets, includeMcp, strictZeroDep })` / `initConsumerAi({ dir, agents, targets, force, includeMcp, strictZeroDep, silent })` / `normalizeAiTargets(raw)` / `VALID_AI_TARGETS`
- `createNulweldMcpHandler({ cwd, allowWrite })` / `startMcpServer({ cwd, allowWrite, input, output })`
- `startWorkspaceDev({ targets, all, host, port, apiPort, proxy, api, ssr, decorators, verbose, silent, interactive, workspaceRoot, cwd })`
- `createWorkspaceWatcher({ workspaceRoot, frontends, backends, debounceMs, logger, prefixer, silent, verbose, onEvent })`
- `checkPortAvailable(host, port)` / `parseDevTargetSpec(raw)`
- `startBackendServer({ entry, projectName, watch, managedWatch, managedByDev, port, host, decorators, cwd, workspaceRoot, env, stdio, prefixer, verbose, silent, waitForReady })`
- `startDevServer({ dir, projectName, port, host, proxy, api, apiPort, apiProjectName, ssr, decorators, apiStdio, workspaceRoot, managedWatch, prefixer, verbose, silent })`
- `compileServerProject({ entry, outDir, packagesDir, workspaceRoot, silent })`
- `buildProject({ dir, out, api, workspaceRoot, silent })`
- `dbGenerate({ name, config, fromDb, out, snapshot, format, cwd, workspaceRoot, silent })`
- `dbMigrate({ config, to, cwd, workspaceRoot, silent })`
- `dbRevert({ config, steps, cwd, workspaceRoot, silent })`
- `dbStatus({ config, cwd, workspaceRoot, silent })`
- `dbSeed({ name, config, cwd, workspaceRoot, silent })`
- `addPackage({ source, as, dir, silent })`
- `runTests({ root, filter })`
- `auditProject({ dir, silent })`
- `isNodeAllowedFile(relPath, ext)`
- `resolveSafePath(rootDir, rawPathname)` / `hasUnsafeRawPath(rawUrl)`
- `extractImportSpecifiers(source)`
