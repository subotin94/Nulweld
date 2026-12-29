# `@nulweld/devtools` (`packages/devtools/`) — Agent API Reference

Opt-in, zero-dependency Nulweld UI Fluent Light/Dark Developer Portal for `@nulweld/server`. Replaces generic Swagger UI with live introspection across `@nulweld/server` routes, `@nulweld/schema` descriptors, `@nulweld/orm` entities & migrations, and the DI `ModuleContainer` graph.

Import via `@nulweld/devtools` (or relative path `../devtools/index.js`).

## 1. Quick Start

```ts
import { defineModule, OrmModule } from '@nulweld/server';
import { DevToolsModule } from '@nulweld/devtools';

export const AppModule = defineModule({
  name: 'AppModule',
  imports: [
    OrmModule.forRoot({ type: 'sqlite', database: ':memory:', entities: [OrderEntity], synchronize: true }),
    DevToolsModule.forRoot({
      path: '/__devtools',
      // `enabled` omitted on purpose: on only when NODE_ENV is development/dev/test/testing/local
      title: 'Nulweld Orders API',
    }),
  ],
});
```

## 2. Mounted Endpoints (when enabled)

| Method & Path | Purpose |
|---|---|
| `GET <path>` | Serves the XSS-safe HTML5 shell loading the Nulweld UI Fluent Light (`.nc-theme-default`) / Dark (`.nc-theme-dark`) Developer Portal (`client/app.js` + `client/devtools.css` + `@nulweld/styles`). |
| `GET <path>/api/manifest.json` | Live introspection JSON containing `{ meta, personas, routes, routeGroups, orm, di }`. |
| `GET <path>/assets/*` | Hardened static asset server exposing strictly allowlisted web files from `devtools/client`, `core`, `components`, and `styles`. |

## 3. Exports (`index.js`)

| Export | Behavior |
|---|---|
| `DevToolsModule.forRoot(options?)` | Dynamic module. Mounts **zero** routes/middleware when `enabled` is `false` (default unless `NODE_ENV` is explicitly `development`, `dev`, `test`, `testing` or `local`; unset or unrecognised values count as production). Options: `path`, `enabled`, `title`, `dataSource`, `routeRegistry`, `globalPrefix`, `versionPrefix`, `includeInternalRoutes`, `personas`, `defaultTheme`, `guards`, `public` (`default: false` — never implicitly bypasses global `AuthGuard`), `protectUi` (`default: true` — set `false` so Bearer-only apps can load the built-in auth screen while keeping `/api/manifest.json` guarded), `global`. |
| `DevToolsService` | Injectable service (`getManifest(ctx?)`, `renderHtml(ctx?)`). |
| `DEVTOOLS_OPTIONS` | Injection token holding normalized options. |
| `buildDevToolsManifest(opts?)` | Pure introspection builder assembling `routes`, `routeGroups`, `orm` (entities, PK/FK/unique/nullable/indexed/softDelete/version column flags, `1:1`/`N:1`/`1:N`/`N:M` relation edges, migration status), and `di` (`getModuleGraph()` + edges + scope summary). |
| `collectRouteManifest`, `collectOrmMetadata`, `collectDiGraph` | Focused introspection helpers. |
| `renderDevToolsHtml`, `escapeHtml`, `safeSerializeJson` | XSS-safe HTML shell renderer and escaping primitives. |
| `createDevToolsAssetMiddleware`, `resolveDevToolsAsset`, `isUnsafeAssetPath` | Hardened static asset serving and path-traversal guards. |

## 4. Client Views (`packages/devtools/client/`)

Pure browser-safe ESM (`app.js`, `schema-form.js`, `snippets.js`, `graph-layout.js`, `devtools.css`) with zero `node:*` imports and zero external URLs:

1. **API Explorer:** Module -> Controller -> Route sidebar with HTTP method badges, auth/RBAC pills, Global Bearer Token & Persona bar (`sessionStorage`), schema-driven Try-It-Out form with live client-side validation, formatted response/latency/header inspector, and copyable `@nulweld/http`, `fetch`, and `curl` snippets.
2. **ORM Entity & Relation Graph:** Interactive SVG ER diagram (`1:1`, `N:1`, `1:N`, `N:M`), entity/column tables with `PK`/`FK`/`UNIQUE`/`NULL`/`IDX`/`SOFT DEL`/`VER`/`HIDDEN` badges, and migration status panel.
3. **DI Module Inspector:** Interactive SVG module dependency graph, `ROOT`/`GLOBAL` markers, `imports`/`exports`, controllers, and provider scope badges (`SINGLETON`/`REQUEST`/`TRANSIENT`).

## 5. Security Invariants

- **Production Guard:** Unless `NODE_ENV` is explicitly `development`, `dev`, `test`, `testing` or `local` (fail-closed: unset, `staging`, typos are production), `DevToolsModule.forRoot()` mounts zero controllers, zero routes, and zero middleware unless `enabled: true` is explicitly passed.
- **XSS Safety:** Zero `innerHTML`/`outerHTML`/`dangerouslySetInnerHTML`/`eval`/`new Function`. HTML shell escapes `<title>` and `<meta>` config with zero inline `<script>` tags and strict CSP; client renders all untrusted strings through `@nulweld/web` VDOM text nodes.
- **Path Traversal Defense:** Rejects raw `..`, `%2e%2e`, double-encoded `%252e`, backslashes, null bytes, dotfiles, symlink escapes, disallowed scopes, and non-web extensions (`package.json`, `.d.ts`, `.md`, server `.js`) with `403 Forbidden`.
