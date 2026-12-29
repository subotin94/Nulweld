# `@nulweld/devtools`

[Website & Docs](https://nulweld.dev/docs/devtools-admin) · [npm (`@nulweld/devtools`)](https://www.npmjs.com/package/@nulweld/devtools) · [GitHub Repository](https://github.com/subotin94/Nulweld) · [Issues](https://github.com/subotin94/Nulweld/issues)

**Opt-in, zero-dependency Nulweld UI Fluent Light/Dark Developer Portal for `@nulweld/server` — interactive API Explorer with schema-driven Try-It-Out, ORM Entity & Relation Graph, and DI Module Inspector.**

- **0 External Dependencies** (`dependencies: {}`, `devDependencies: {}`, `engines.node >= 24.0.0`)
- **Live Full-Stack Introspection** — reads real `@nulweld/server` routes, `@nulweld/schema` descriptors, `@nulweld/orm` entities & migrations, and the `ModuleContainer` DI graph directly at runtime
- **Production-Safe by Default** — mounts zero controllers, zero routes, and zero middleware unless `NODE_ENV` is explicitly `development`, `dev`, `test`, `testing` or `local` (an unset or unrecognised `NODE_ENV` counts as production)
- **Fluent Light & Dark Themes** — styled purely with `@nulweld/styles` CSS tokens (`.nc-theme-default` / `.nc-theme-dark`) and zero external CDNs

---

## Installation

```bash
npm install @nulweld/devtools @nulweld/server @nulweld/web @nulweld/components @nulweld/styles
# Optional peers (auto-discovered when installed):
npm install @nulweld/orm @nulweld/schema
```

---

## Quick Start

```ts
import { defineModule, OrmModule } from '@nulweld/server';
import { DevToolsModule } from '@nulweld/devtools';
import { OrderEntity } from './entities.ts';

export const AppModule = defineModule({
  name: 'AppModule',
  imports: [
    OrmModule.forRoot({
      type: 'sqlite',
      database: ':memory:',
      entities: [OrderEntity],
      synchronize: true,
    }),
    DevToolsModule.forRoot({
      path: '/__devtools',
      // `enabled` omitted on purpose: on only when NODE_ENV is development/dev/test/testing/local
      title: 'Nulweld Orders API Explorer',
      defaultTheme: 'default', // 'default' (Light) | 'dark'
      personas: [
        { label: 'Admin', description: 'Full API access', token: devAdminJwt },
      ],
    }),
  ],
});
```

### `DevToolsModuleOptions`

| Option | Default | Description |
| --- | --- | --- |
| `path` | `'/__devtools'` | Base mount path for the portal and manifest API. |
| `enabled` | `true` only when `NODE_ENV` is `development`/`dev`/`test`/`testing`/`local` | Mounts zero routes/middleware when `false`. |
| `title` | `'Nulweld API Explorer'` | Navbar title and HTML `<title>`. |
| `dataSource` | Auto-discovered from DI | Explicit `@nulweld/orm` `DataSource` instance. |
| `routeRegistry` | Auto-discovered from DI | Explicit `@nulweld/server` `RouteRegistry` instance. |
| `globalPrefix` | Auto-inferred | Override global route prefix hint. |
| `versionPrefix` | `'v'` | API version prefix used in route paths. |
| `includeInternalRoutes` | `false` | Include DevTools' own routes in the manifest. |
| `personas` | `[]` | Preset `{ label, token?, headers?, description? }` auth personas for the Global Auth bar (tokens & sensitive headers are redacted in `production`, `prod`, `staging`, and `uat`). |
| `defaultTheme` | `'default'` | Initial Fluent theme (`'default'` for Light, `'dark'` for Dark). |
| `guards` | `[]` | Optional `@nulweld/server` guards to restrict portal access. Global guards (e.g. `AuthGuard`) still apply unless `public: true` is set. |
| `public` | `false` | Explicitly mark DevTools routes as public (`isPublic: true`) to bypass global `AuthGuard`. |
| `protectUi` | `true` | Protect the HTML shell and static assets with guards/global auth. Set `false` for Bearer-only apps so the built-in auth screen can load while `/api/manifest.json` stays guarded. |
| `global` | `false` | Register `DevToolsModule` as a global module. |

---

## Mounted Endpoints (When Enabled)

| Method & Path | Purpose |
| --- | --- |
| `GET <path>` | Serves the XSS-safe HTML5 shell loading the Nulweld UI Fluent Light/Dark Developer Portal (`client/app.js`, `client/devtools.css`, `@nulweld/styles`). |
| `GET <path>/api/manifest.json` | Live introspection JSON returning `{ meta, personas, routes, routeGroups, orm, di }`. |
| `GET <path>/assets/*` & `GET <path>/client/*` | Hardened static asset server exposing strictly allowlisted web files from `devtools/client`, `core`, `components`, and `styles`. |

---

## Three Fluent Light / Dark Views

1. **API Explorer**
   - Grouped `Module → Controller → Route` sidebar with HTTP method badges and auth/RBAC pills (`public`, `roles`, `permissions`, `anyPermissions`).
   - Global Bearer Token & Persona switcher stored in `sessionStorage`.
   - Schema-driven Try-It-Out form generated from `@nulweld/schema` `describeSchema()` descriptors with live client-side validation.
   - Formatted JSON/text response inspector with status, latency, and headers, plus copyable `@nulweld/http`, `fetch`, and `curl` snippets.
2. **ORM Entity & Relation Graph**
   - Interactive SVG ER diagram visualizing `1:1`, `N:1`, `1:N`, and `N:M` relations.
   - Entity & column tables displaying `PK`, `FK`, `UNIQUE`, `NULL`, `IDX`, `SOFT DEL`, `VER`, and `HIDDEN` (`select(false)`) badges.
   - Live migration status panel (`applied`, `pending`, `upToDate`).
3. **DI Module Inspector**
   - Interactive SVG module dependency graph with `ROOT` and `GLOBAL` indicators.
   - Per-module `imports`, `exports`, controllers, and provider scope breakdown (`SINGLETON`, `REQUEST`, `TRANSIENT`).

---

## Production & Security Invariants

- **Disabled in Production by Default:** Unless `process.env.NODE_ENV` is explicitly `development`, `dev`, `test`, `testing` or `local` (unset, `staging`, `live` and typos all count as production), `DevToolsModule.forRoot()` mounts **zero** controllers, **zero** routes, and **zero** middleware unless `enabled: true` is explicitly configured. If you opt in for staging/internal environments, attach `guards: [AuthGuard, RequireRoles('ADMIN')]`.
- **XSS-Safe Rendering & Strict CSP:** Zero `innerHTML`, `outerHTML`, `dangerouslySetInnerHTML`, `eval`, or `new Function`. The HTML shell escapes `<title>` and `<meta>` config via `escapeHtml()` / `safeSerializeJson()`, ships zero inline `<script>` tags with `Content-Security-Policy: default-src 'self'; script-src 'self'; ...`, and renders all untrusted strings through `@nulweld/web` VDOM text nodes.
- **Path-Traversal & Allowlist Defense:** `createDevToolsAssetMiddleware` and `resolveDevToolsAsset` / `isUnsafeAssetPath` reject raw `..`, `%2e%2e`, double-encoded `%252e`, backslashes, null bytes, dotfiles, symlink escapes, disallowed scopes, and non-web extensions (`package.json`, `.d.ts`, `.md`, server `.js`) with `403 Forbidden`.

---

## Programmatic Exports

In addition to `DevToolsModule`, `DevToolsService`, and `DEVTOOLS_OPTIONS`, `@nulweld/devtools` exports pure introspection and rendering helpers:

- `buildDevToolsManifest(options?)`, `collectRouteManifest`, `groupRoutesByModuleAndController`, `collectOrmMetadata`, `collectDiGraph`, `resolveDataSource`, `formatRelationCardinality`, `sanitizeForJson`
- `renderDevToolsHtml`, `escapeHtml`, `safeSerializeJson`, `isUnsafeAssetPath`, `resolveDevToolsAsset`, `serveDevToolsAssetResponse`, `createDevToolsAssetMiddleware`

---

## Documentation & Links

- Full DevTools & Admin guide: [DevTools & Admin Guide](../../docs/DEVTOOLS_AND_ADMIN.md)
- Concise AI / API quick reference: [`AGENTS.md`](./AGENTS.md)
