# `@nulweld/cli` — Agent API Reference

Entry point: `packages/cli/nulweld.mjs` (100% zero-dependency, Node built-ins only; `engines.node >= 24.0.0`, tested on Node v22.21.1 & Node 24+; published as `@nulweld/cli` with `bin: { "nulweld": "./nulweld.mjs" }`).

## Modular Architecture (`packages/cli/`)

- `packages/cli/nulweld.mjs` — Thin CLI argument parser, `runTests`, `main()` entrypoint, and complete backwards-compatible re-export facade over `lib/*.mjs`.
- `packages/cli/lib/constants.mjs` — MIME types, security headers, forbidden lockfiles/install scripts, browser-vs-Node audit boundaries, proxy prefixes, CLI boolean flags, and path anchors (`CLI_PACKAGE_DIR`, `CLI_PACKAGES_DIR`, `CLI_REPO_ROOT`).
- `packages/cli/lib/utils.mjs` — Path-safety guards (`hasUnsafeRawPath`, `isPathInside`, `validateSafeDiskPath`, `resolveSafePath`, `assertSafeOutDir`), port validation (`parsePortOption`), IPv6 URL host formatting, watch filters, SHA-256 hashing, workspace/config/npm discovery, and `walkFiles`.
- `packages/cli/lib/lexer.mjs` — Zero-dep JS/TS tokenizer (`tokenizeJS`), import/require specifier parsers (`extractImportSpecifiers`, `extractRequireSpecifiers`), asset string extractor, and span-safe text rewriter (`rewriteImportSpecifiers`).
- `packages/cli/lib/html.mjs` — Import-map injection, XSS-safe script JSON (`serializeJsonForScript`) & attribute escaping (`escapeHtmlAttr`), HTML tag attribute parsing, and SSE HMR injection (`transformDevHtml`).
- `packages/cli/lib/dev-server.mjs` — Backend server runner (`startBackendServer`), origin-pinned HTTP & WebSocket TCP/TLS reverse proxy, and full-stack dev server (`startDevServer`).
- `packages/cli/lib/builder.mjs` — Ahead-of-time server decorator/TS compiler (`compileServerProject`) with external local `.ts`/`.mts` bundling and static Merkle-hashed frontend builder (`buildProject`).
- `packages/cli/lib/vendor.mjs` — Vendored package manager (`addPackage`) with manual HTTPS redirect validation, bounded streaming downloads, filename allowlist, atomic directory staging, and SHA-256 `nulweld.lock.json`.
- `packages/cli/lib/db.mjs` — ORM database CLI (`dbGenerate`, `dbMigrate`, `dbRevert`, `dbStatus`, `dbSeed`) with automatic `@nulweld/server/register` decorator loading.
- `packages/cli/lib/audit.mjs` — Zero-dependency auditor (`isNodeAllowedFile`, `auditProject`) enforcing 0 external deps, 0 `node_modules`, 0 lockfiles, 0 CDN links, and strict browser-vs-Node boundaries (with active-ancestor symlink cycle guard).
- `packages/cli/lib/init.mjs` — Project scaffolder (`initProject`, `promptInitOptions`, `sanitizePackageName`, `VALID_INIT_TEMPLATES`, `VALID_RENDER_MODES`) for zero-dependency `frontend` and `fullstack` (`ssr`/`spa`/`api-only`) templates.
- `packages/cli/tsx-compiler.mjs` — `compileTsx`, `compileTs`, `transformJsx`, `hasCodeDecorator`, `collectTopLevelBindings` — recursive-descent JSX -> `h()`/`Fragment` transformer + browser decorator lowering against `@nulweld/web` (lazy-loading `../server/decorator-compiler.mjs`) + Node `stripTypeScriptTypes` (with `mode: 'transform'` fallback).
- `packages/cli/scss-compiler.mjs` — `compileScss(source, filePath, options?) => { css, dependencies }` — `@use`/`@import` partials with `rootDir` traversal guards, `$variables` (`!default`, `#{$var}`), `@mixin`/`@include`/`@content`, nested rules + `&` parent expansion, control flow (`@if`/`@each`/`@for`), and `@media`/`@supports`/`@container`/`@layer`/`@starting-style`/`@scope` bubbling.
- `packages/cli/npm-resolver.mjs` — `discoverNpmImports`, `resolveNpmRequest` — optional consumer `node_modules` ESM auto-resolution (`/__npm/*`) with `exports` (`browser` > `import` > `default`) priority, prototype-key rejection, safe frontend asset allowlist, and strict `realpathSync` containment.

## CLI Commands

- `nulweld init [dir] [--template frontend|fullstack] [--render ssr|spa|api-only] [--name <pkg>] [--yes] [--force]`
  - Interactive TTY wizard or non-interactive scaffolder for zero-dependency `frontend` or `fullstack` (`ssr`/`spa`/`api-only`) projects with tokens-only SCSS, `package.json`, `nulweld.json`, `tsconfig.json`, and working TSX/API starter code that passes `auditProject` with 0 violations.
- `npm start` / `nulweld dev [dir=demo] [--port 3000] [--host 127.0.0.1] [--proxy http://...] [--api <serverEntry>] [--api-port 4000] [--ssr] [--decorators|--no-decorators]`
  - Serves `dir`, maps `/packages/*`, `/vendor/*`, and optional consumer `/__npm/*` ESM modules; compiles `.tsx`/`.ts`/`.scss` on the fly; blocks traversal & symlink escapes (`403`) and private `_*.scss` partials (`404`); in `--api` mode launches & watches `@nulweld/server` and proxies `/api/*`, `/__devtools/*`, `/admin/*`, `/health/*`, `/ws/*` (WS), and with `--ssr` proxies SSR HTML documents + restarts backend on SSR source edits.
- `nulweld server <entry> [--watch] [--port 4000] [--host 127.0.0.1] [--decorators|--no-decorators]`
  - Runs a `@nulweld/server` entry directly with Node (`PORT`/`HOST` env vars set); `--watch` restarts on edits; auto-preloads `@nulweld/server/register` unless `--no-decorators`.
- `npm run build` / `nulweld build [dir=demo] [--out dist] [--api <serverEntry>]`
  - Emits content-hashed `.js`/`.css` into `<out>/` (or `<out>/client/` when `--api` is passed), rewrites imports & `<script type="importmap">` (including exact hashed prefix entries), injects `<link rel="modulepreload">`, and with `--api` compiles server `.ts`/`.mts`/`.tsx`/`.js` + external local imports into `<out>/server/` plus `<out>/server/ssr-manifest.json`.
- `nulweld db:generate <name> [--config <file>] [--from-db] [--out <dir>] [--format ts|js|mjs]`
- `nulweld db:migrate [--config <file>] [--to <name>]`
- `nulweld db:revert [--config <file>] [--steps 1]`
- `nulweld db:status [--config <file>]`
- `nulweld db:seed [name] [--config <file>]`
- `nulweld add <localPathOrHttpsUrl> --as <specifier> [--dir .]`
- `npm test` / `nulweld test [filter]`
- `npm run audit` / `nulweld audit [dir=.]`

## Programmatic Exports (`packages/cli/nulweld.mjs`)

- `initProject({ dir, template, render, name, force, silent })` / `promptInitOptions(...)`
- `startBackendServer({ entry, watch, port, host, decorators, cwd, workspaceRoot, env, stdio, silent, waitForReady })`
- `startDevServer({ dir, port, host, proxy, api, apiPort, ssr, decorators, apiStdio, workspaceRoot, silent })`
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
