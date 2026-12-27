# `@nulweld/devtools` & `@nulweld/admin` Developer Guide

Nulweld ships two opt-in, zero-dependency **Nulweld UI Fluent Light/Dark** backend plugins built directly on your live `@nulweld/server`, `@nulweld/schema`, and `@nulweld/orm` metadata:

- **`@nulweld/devtools` (`/__devtools`):** Interactive API Explorer, ORM Entity & Relation Graph, and DI Module Inspector — replacing generic Swagger UI with native schema/DI/ORM introspection.
- **`@nulweld/admin` (`/admin`):** Security-hardened, RBAC-protected, extendable Admin Database Panel with full CRUD, search/sort/filter, soft-delete trash & restore, custom row/bulk actions, audit callbacks, and custom same-origin TSX widgets & pages.

---

## Part 1 — `@nulweld/devtools`

### 1. Setup & Options (`DevToolsModule.forRoot`)

Register `DevToolsModule.forRoot(...)` in your root `AppModule`:

```ts
import { defineModule, OrmModule, AuthGuard } from '@nulweld/server';
import { DevToolsModule } from '@nulweld/devtools';
import { OrderEntity, CustomerEntity } from './entities.ts';

export const AppModule = defineModule({
  name: 'AppModule',
  imports: [
    OrmModule.forRoot({ type: 'sqlite', database: ':memory:', entities: [OrderEntity, CustomerEntity], synchronize: true }),
    DevToolsModule.forRoot({
      path: '/__devtools',                                  // default: '/__devtools'
      enabled: process.env.NODE_ENV !== 'production',       // default: disabled in production!
      title: 'Nulweld Orders API Explorer',                 // navbar & <title>
      defaultTheme: 'default',                              // 'default' (Light) | 'dark' (Dark)
      includeInternalRoutes: false,                         // hide DevTools' own routes by default
      // Optional preset auth personas for one-click switching in the Global Auth bar (dev only!)
      personas: [
        { label: 'Dev Admin', token: '<dev-jwt>', description: 'Full permissions' },
        { label: 'Custom Header', headers: { 'X-Api-Key': 'dev-key' } },
      ],
      // Optional custom guards if you ever expose DevTools in staging
      // guards: [AuthGuard],
    }),
  ],
});
```

#### All `DevToolsModuleOptions` Keys

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `path` | `string` | `'/__devtools'` | Base URL path where the portal, manifest API, and static assets are mounted. |
| `enabled` | `boolean` | `process.env.NODE_ENV !== 'production'` | When `false`, mounts **zero** controllers, **zero** routes, and **zero** middleware. |
| `title` | `string` | `'Nulweld API Explorer'` | Displayed in the top bar and HTML `<title>`. |
| `dataSource` | `DataSource` | auto-discovered from DI | Explicit `@nulweld/orm` `DataSource` for the Entity Graph and migration status. |
| `routeRegistry` | `RouteRegistry` | auto-discovered | Explicit route registry override. |
| `globalPrefix` | `string` | auto-inferred | Optional global prefix hint. |
| `versionPrefix` | `string` | `'v'` | Optional API version prefix. |
| `includeInternalRoutes` | `boolean` | `false` | Include `/__devtools/**` routes in the manifest. |
| `personas` | `DevToolsPersona[]` | `[]` | Preset auth personas (`{ label, token?, headers?, description? }`) selectable in the Global Auth bar. |
| `defaultTheme` | `'default' \| 'dark'` | `'default'` | Initial Fluent Light/Dark theme. |
| `guards` | `GuardInput[]` | `[]` | Optional custom guards protecting DevTools routes (global guards still apply unless `public: true`). |
| `public` | `boolean` | `false` | Explicitly marks DevTools routes public (`isPublic: true`) to bypass global `AuthGuard`. |
| `protectUi` | `boolean` | `true` | Applies guards and global auth to the portal HTML shell and static assets. Set to `false` for Bearer-only apps so the built-in auth screen can load while `/api/manifest.json` stays guarded. |
| `global` | `boolean` | `false` | Register `DevToolsService` globally. |

---

### 2. Mounted Endpoints & Manifest JSON

When enabled, `DevToolsModule` mounts four endpoints:

| Endpoint | Purpose |
| --- | --- |
| `GET <path>` | Serves the XSS-safe HTML5 shell loading the Fluent Light/Dark SPA (`client/app.js`, `client/devtools.css`, `@nulweld/styles`). |
| `GET <path>/api/manifest.json` | Live introspection JSON: `{ meta, personas, routes, routeGroups, orm, di }`. |
| `GET <path>/assets/*` | Allowlisted static asset endpoint serving only web assets from `devtools/client`, `core`, `components`, and `styles`. |
| `GET <path>/client/*` | Direct allowlisted mount for DevTools browser client modules (`app.js`, `schema-form.js`, `snippets.js`, `graph-layout.js`, `devtools.css`). |

The manifest JSON powers all three portal views (and can also be fed into `createTypedClient({ manifest })` from `@nulweld/http` or generated programmatically via `buildDevToolsManifest()`):

1. **API Explorer:** Module → Controller → Route sidebar with HTTP method badges, auth/RBAC pills (`PUBLIC`, `ROLES`, `PERMS`), Global Bearer Token & Persona bar (stored in `sessionStorage`), schema-driven Try-It-Out forms (generated from `@nulweld/schema` `describeSchema()`) with live validation, formatted response/latency/header inspector, and copyable `@nulweld/http`, `fetch`, and `curl` snippets.
2. **ORM Entity & Relation Graph:** Interactive SVG ER diagram (`1:1`, `N:1`, `1:N`, `N:M`), entity/column inspection tables showing `PK`, `FK`, `UNIQUE`, `NULL`, `IDX`, `SOFT DEL`, `VER`, and `HIDDEN` (`select: false`) flags, plus live `_nulweld_migrations` applied/pending status.
3. **DI Module Inspector:** Interactive SVG module dependency graph highlighting `ROOT` and `GLOBAL` modules, `imports`/`exports`, registered controllers, and provider scope badges (`SINGLETON` / `REQUEST` / `TRANSIENT`).

### 3. DevTools Security Guarantees

- **Production Guard:** Disabled by default when `NODE_ENV === 'production'` (zero routes or middleware mounted unless `enabled: true` is explicitly set — never enable unguarded in public production!).
- **XSS Safety:** Zero `innerHTML`, `outerHTML`, `eval`, or `new Function`. Server-rendered HTML escapes `<title>` and `<meta>` config via `escapeHtml()` / `safeSerializeJson()` with strict CSP and zero inline `<script>` tags; the client renders all manifest text via `@nulweld/web` VDOM text nodes.
- **Asset Traversal Defense:** `resolveDevToolsAsset()` and `isUnsafeAssetPath()` reject raw `..`, `%2e%2e`, double-encoded `%252e`, backslashes, null bytes, dotfiles, symlink escapes, disallowed directories, and non-web files (`package.json`, `.d.ts`, `.md`, server `.js`) with `403 Forbidden`.

---

## Part 2 — `@nulweld/admin`

`@nulweld/admin` provides a production-ready, RBAC-protected CRUD Admin Panel over your `@nulweld/orm` entities — designed around **defense in depth** so server-side invariants can never be bypassed by crafting raw API requests.

### 1. Security Invariants (Non-Negotiable)

| Guarantee | Enforcement Mechanism |
| --- | --- |
| **Mandatory `authGuard`** | `AdminModule.forRoot()` and `AdminService.onModuleInit()` throw `AdminSecurityError` if `authGuard` is omitted — unless `allowUnauthenticatedDevOnly: true` **AND** `NODE_ENV !== 'production'`. |
| **Explicit Entity Opt-In** | Only entities listed in `resources: [...]` are accessible. Any request for an unregistered slug returns `404 Not Found`. Relation label resolution **never** queries unregistered or unauthorized tables. |
| **Server-Side `hiddenFields`** | Automatically merged with ORM `col.*.select(false)` columns (e.g. `passwordHash`). Excluded from SQL `SELECT` projections (`repo.find({ select: visibleColumnNames })`), stripped from all JSON responses and audit snapshots, omitted from `/api/meta`, and rejected in `sortBy`, `search`, and filters. |
| **Server-Side `readOnlyFields`** | Stripped server-side **before** schema validation and **before** `insert` / `update` (along with ORM primary keys on `PATCH` and timestamp columns). |
| **Per-Resource & Action RBAC** | `permissions: { canView, canCreate, canEdit, canDelete, canRestore }` and `action.permission` are evaluated server-side on every request (`403 Forbidden` on denial) and reflected in `GET /admin/api/meta` so the UI hides unauthorized controls. Actions reject `withDeleted: true` with `403 Forbidden` unless `action.allowDeleted: true` is explicitly configured. |
| **Mutation CSRF & Content-Type Enforcement** | Every mutating Admin API request (`POST`, `PATCH`, `DELETE`, `PUT`) enforces strict `Content-Type: application/json` (rejecting non-JSON media types and headerless non-empty bodies with `415 Unsupported Media Type`). Cross-site / cross-origin browser mutations are blocked with `403 Forbidden`, and cookie-authenticated mutations (without `Authorization: Bearer <token>`) must supply either `X-Nulweld-Admin: 1` or verified same-origin `Origin` / `Sec-Fetch-Site: same-origin` (configurable via `allowedOrigins` and `trustProxy`). |
| **Bounded Pagination & Bulk Action Caps** | List pagination rejects out-of-range `page` values above `maxPage` (default `100_000`, capped at `1_000_000`) to prevent SQL `OFFSET` overflow, and bulk actions reject `ids` arrays exceeding `maxBulkIds` (default `100`, capped at `10_000`, overridable per action). |
| **Injection & Extension Safety** | Rejects `__proto__`/`constructor`/`prototype` in bodies, queries, slugs, and filters; blocks path traversal on assets; validates `cellComponent` / `inputComponent` / `pages[].component` URLs via `assertSafeComponentUrl()` to allow **same-origin relative paths (`/` or `./`) only** (blocks `https://`, `//`, `javascript:`, `data:`, and traversal). |

---

### 2. Full Configuration Example (`AdminModule.forRoot` & `defineAdminResource`)

```ts
import { AdminModule, defineAdminResource, type AdminAuditEntry } from '@nulweld/admin';
import { BadRequestException } from '@nulweld/server';
import { AdminAuthGuard, userHasPermission } from './auth.module.ts';
import { OrderEntity, UserEntity } from './entities.ts';

AdminModule.forRoot({
  path: '/admin',                        // default: '/admin'
  title: 'Nulweld ERP Admin',            // default: 'Nulweld Admin'
  authGuard: AdminAuthGuard,             // MANDATORY (class, instance, fn, or guard array)
  protectUi: false,                      // set true to also guard GET /admin HTML & assets (cookie auth)
  defaultPageSize: 25,
  maxPageSize: 100,
  maxPage: 100_000,                      // cap pagination page number (1..1_000_000) to prevent OFFSET overflow
  maxBulkIds: 100,                       // max IDs per bulk action (1..10_000; overridable per action)
  allowedOrigins: ['https://admin.example.com'], // optional explicit cross-origin allowlist for CSRF checks
  trustProxy: false,                     // set true behind TLS-terminating reverse proxies (X-Forwarded-Proto/Host)
  onAudit: async (entry: AdminAuditEntry) => {
    // entry: { actor, resource, entity, action, recordId, before, after, soft?, timestamp, requestId }
    await auditLogger.write(entry);
  },
  resources: [
    // Plain entity shorthand (uses entity defaults) OR full defineAdminResource(...)
    defineAdminResource(OrderEntity, {
      slug: 'orders',                    // defaults to entity table name
      label: 'Orders',
      singularLabel: 'Order',
      icon: 'file-text',
      description: 'Customer orders with optimistic locking and soft-delete restore',
      displayField: 'orderNumber',       // shown in relation chips & pickers (never hidden)
      readOnlyFields: ['id', 'version', 'createdAt', 'updatedAt', 'deletedAt'],
      searchableFields: ['orderNumber', 'status', 'notes'],
      listColumns: ['orderNumber', 'status', 'totalAmount', 'currency', 'version', 'createdAt'],
      defaultSort: { field: 'createdAt', dir: 'DESC' },
      permissions: {
        canView: (ctx) => userHasPermission(ctx.user, 'admin.orders.read'),
        canCreate: (ctx) => userHasPermission(ctx.user, 'admin.orders.write'),
        canEdit: (ctx) => userHasPermission(ctx.user, 'admin.orders.write'),
        canDelete: (ctx) => userHasPermission(ctx.user, 'admin.orders.delete'),
        canRestore: (ctx) => userHasPermission(ctx.user, 'admin.orders.write'),
      },
      hooks: {
        beforeCreate: async (data, ctx) => ({ ...data, status: data.status ?? 'draft' }),
        afterCreate: async (record, ctx) => { /* emit domain event */ },
        beforeUpdate: async (data, ctx, existing) => data,
        afterUpdate: async (record, ctx, before) => { /* ... */ },
        beforeDelete: async (record, ctx) => { /* block invalid deletions */ },
        afterDelete: async (record, ctx) => { /* ... */ },
        beforeRestore: async (record, ctx) => { /* ... */ },
        afterRestore: async (record, ctx) => { /* ... */ },
      },
      actions: [
        {
          id: 'confirm-order',
          label: 'Confirm Order',
          scope: 'row',                  // 'row' | 'bulk'
          variant: 'success',            // 'default' | 'primary' | 'danger' | 'warning' | 'success'
          confirm: 'Confirm this order and increment its version?',
          permission: (ctx) => userHasPermission(ctx.user, 'orders.confirm'),
          handler: async ({ id, record, repository }) => {
            if (!record || record.deletedAt) throw new BadRequestException('Cannot confirm deleted order');
            return repository.save({ id, status: 'confirmed', version: record.version });
          },
        },
        {
          id: 'bulk-cancel',
          label: 'Cancel Selected',
          scope: 'bulk',
          variant: 'danger',
          confirm: 'Cancel all selected orders?',
          allowDeleted: false,           // default: false; set true to permit `withDeleted: true` action payloads
          maxBulkIds: 50,                // optional per-action override of AdminModuleOptions.maxBulkIds
          permission: (ctx) => userHasPermission(ctx.user, 'orders.delete'),
          handler: async ({ ids, repository }) => {
            for (const id of ids ?? []) {
              await repository.update(id, { status: 'cancelled' });
            }
            return { cancelled: ids?.length ?? 0 };
          },
        },
      ],
      fields: {
        status: {
          label: 'Order Status',
          widget: 'select',
          options: ['draft', 'confirmed', 'shipped', 'cancelled'],
          cellComponent: '/admin-custom/status-badge-cell.js',
        },
        notes: {
          widget: 'textarea',
          placeholder: 'Dispatch instructions',
          helpText: 'Visible to warehouse staff',
        },
      },
    }),
    defineAdminResource(UserEntity, {
      label: 'Users',
      displayField: 'email',
      hiddenFields: ['passwordHash'],    // also auto-hidden from col.*.select(false)
      readOnlyFields: ['id', 'createdAt', 'updatedAt'],
      permissions: {
        canView: (ctx) => userHasPermission(ctx.user, 'admin.users.read'),
        canCreate: (ctx) => userHasPermission(ctx.user, 'admin.users.write'),
        canEdit: (ctx) => userHasPermission(ctx.user, 'admin.users.write'),
        canDelete: (ctx) => userHasPermission(ctx.user, 'admin.users.delete'),
      },
    }),
  ],
  pages: [
    {
      id: 'analytics',
      label: 'Operations Overview',
      icon: 'chart',
      description: 'Live fulfillment KPIs',
      component: '/admin-custom/operations-page.js',
      permission: (ctx) => userHasPermission(ctx.user, 'admin.orders.read'),
    },
  ],
});
```

---

### 3. Auto-Generated Admin REST API (`<path>/api/`)

Every endpoint under `<path>/api/**` is protected by `authGuard` plus per-resource RBAC checks. All mutating endpoints (`POST`, `PATCH`, `DELETE`) additionally enforce `Content-Type: application/json` (`415 Unsupported Media Type` otherwise) and CSRF verification (`X-Nulweld-Admin: 1` or same-origin / `allowedOrigins` `Origin` & `Sec-Fetch-Site: same-origin` for cookie-authenticated requests without Bearer auth; `403 Forbidden` on cross-site/cross-origin violations):

| Method & Path | Query / Body | Response |
| --- | --- | --- |
| `GET <path>/api/meta` | — | `{ title, basePath, defaultPageSize, maxPageSize, user, resources, pages }` with evaluated `permissions`, visible schemas, and permitted actions (zero `hiddenFields`). |
| `GET <path>/api/resources/:slug` | `page` (`1..maxPage`), `pageSize`, `search`, `sortBy`, `sortDir` (`ASC\|DESC`), `filter[col]` / `filter.col` / `filters=<json>`, `withDeleted=true`, `onlyDeleted=true` | `{ items, total, page, pageSize, totalPages, sortBy, sortDir, withDeleted, relationLabels }` |
| `GET <path>/api/resources/:slug/:id` | `withDeleted=true` (optional) | `{ data, relationLabels }` |
| `POST <path>/api/resources/:slug` | JSON record body (`application/json`) | `201 { data, relationLabels }` (strips `hiddenFields`/`readOnlyFields`, validates, runs `beforeCreate`/`afterCreate`, emits `onAudit`) |
| `PATCH <path>/api/resources/:slug/:id` | Partial JSON body (`application/json`) | `200 { data, relationLabels }` (strips `hiddenFields`/`readOnlyFields`/PK, validates partial schema, runs `beforeUpdate`/`afterUpdate`, emits `onAudit` with `before` & `after`) |
| `DELETE <path>/api/resources/:slug/:id` | — | `200 { deleted: true, soft, id, data }` (soft-deletes if entity has `col.deletedAt()`, otherwise hard-deletes) |
| `POST <path>/api/resources/:slug/:id/restore` | — | `200 { restored: true, id, data }` (requires `canRestore`, runs `beforeRestore`/`afterRestore`) |
| `POST <path>/api/resources/:slug/actions/:actionId` | `{ id, payload?, withDeleted? }` (row) or `{ ids: [...], payload?, withDeleted? }` (bulk, capped at `maxBulkIds`) | `200 { ok: true, actionId, scope, id?, ids?, count?, result }` (enforces `action.permission` / fallback `canEdit`, rejects `withDeleted: true` unless `action.allowDeleted: true`) |

---

### 4. Writing Custom Same-Origin Extensions (`cellComponent`, `inputComponent`, `pages`)

The Admin SPA dynamically loads same-origin extension modules (`.js` or compiled `.tsx` served by your dev server or `StaticAssetsModule`) via native ES `import()`. Each extension exports a default function `(props, container) => Node | string | void` (or named `render(props, container)`):

```ts
// public/admin-custom/status-badge-cell.js  (referenced via fields.status.cellComponent)
export default function StatusBadgeCell({ value, record, column, resource, api }) {
  const badge = document.createElement('span');
  badge.className = `ra-badge ${value === 'confirmed' ? 'ra-badge-success' : 'ra-badge-primary'}`;
  badge.textContent = String(value ?? '—').toUpperCase();
  return badge;
}
```

```ts
// public/admin-custom/currency-input.js  (referenced via fields.currency.inputComponent)
export default function CurrencyInput({ name, value, column, record, resource, mode, disabled, onChange }) {
  const select = document.createElement('select');
  select.className = 'ra-select';
  select.disabled = Boolean(disabled);
  for (const code of ['EUR', 'USD']) {
    const opt = document.createElement('option');
    opt.value = code;
    opt.textContent = code;
    opt.selected = value === code;
    select.appendChild(opt);
  }
  select.addEventListener('change', (e) => onChange(e.target.value));
  return select;
}
```

```ts
// public/admin-custom/operations-page.js  (referenced via pages[].component)
export default async function OperationsPage({ page, meta, api, basePath, navigateToResource, notify }, container) {
  const orders = await api.list('orders', { pageSize: 5 });
  const wrap = document.createElement('div');
  const heading = document.createElement('p');
  heading.textContent = `Total Orders: ${orders.total}`;
  const btn = document.createElement('button');
  btn.className = 'ra-btn ra-btn-primary';
  btn.textContent = 'Open Orders Table';
  btn.addEventListener('click', () => navigateToResource('orders'));
  wrap.append(heading, btn);
  container.replaceChildren(wrap);
}
```

> **Security Tip:** Never assign untrusted field values to `innerHTML` inside custom admin extensions — always use `textContent` or `@nulweld/web` VDOM nodes so the Admin Panel preserves its 100% XSS-free guarantee.
