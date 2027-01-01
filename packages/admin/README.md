# `@nulweld/admin`

[Website & Docs](https://nulweld.dev/docs/devtools-admin) · [npm (`@nulweld/admin`)](https://www.npmjs.com/package/@nulweld/admin) · [GitHub Repository](https://github.com/subotin94/Nulweld) · [Issues](https://github.com/subotin94/Nulweld/issues)

**Opt-in, security-hardened, extendable Nulweld UI Fluent Light/Dark Admin Database Panel for `@nulweld/server`, `@nulweld/orm`, and `@nulweld/schema`.**

- **0 External Dependencies** (`dependencies: {}`, `devDependencies: {}`, `engines.node >= 24.0.0`)
- **Security-First by Construction** — mandatory `authGuard`, explicit opt-in resource registry, server-enforced `hiddenFields` / `readOnlyFields`, and per-resource & per-action RBAC
- **Instant CRUD + Soft-Delete Trash** — paginated, searchable, sortable, filterable Fluent tables with relation label pickers, `@nulweld/schema` validation, optimistic locking, and soft-delete restore
- **Extendable** — custom row/bulk actions, lifecycle hooks, structured `onAudit` logging, custom cell/input components, and custom sidebar pages

---

## Installation

```bash
npm install @nulweld/admin @nulweld/server @nulweld/orm @nulweld/schema @nulweld/styles
```

---

## Quick Start

```ts
import { defineModule, AuthGuard } from '@nulweld/server';
import { AdminModule, defineAdminResource } from '@nulweld/admin';
import { OrderEntity, UserEntity } from './entities.ts';

export const AppModule = defineModule({
  name: 'AppModule',
  imports: [
    AdminModule.forRoot({
      path: '/admin',
      title: 'Nulweld Admin',
      authGuard: AuthGuard, // MANDATORY (class, instance, function, or guard array)
      onAudit: async (entry) => {
        console.log('[ADMIN AUDIT]', entry.action, entry.resource, entry.recordId);
      },
      resources: [
        defineAdminResource(OrderEntity, {
          label: 'Orders',
          singularLabel: 'Order',
          displayField: 'orderNumber',
          readOnlyFields: ['id', 'version', 'createdAt', 'updatedAt', 'deletedAt'],
          searchableFields: ['orderNumber', 'status', 'notes'],
          listColumns: ['orderNumber', 'status', 'totalAmount', 'version', 'createdAt'],
          defaultSort: { field: 'createdAt', dir: 'DESC' },
          permissions: {
            canView: (ctx) => ctx.user?.hasPermission('admin.orders.read'),
            canCreate: (ctx) => ctx.user?.hasPermission('admin.orders.write'),
            canEdit: (ctx) => ctx.user?.hasPermission('admin.orders.write'),
            canDelete: (ctx) => ctx.user?.hasPermission('admin.orders.delete'),
            canRestore: (ctx) => ctx.user?.hasPermission('admin.orders.write'),
          },
        }),
        defineAdminResource(UserEntity, {
          label: 'Users',
          displayField: 'email',
          hiddenFields: ['passwordHash'],
          readOnlyFields: ['id', 'createdAt', 'updatedAt'],
          fields: {
            role: { widget: 'select', options: ['ADMIN', 'VIEWER'] },
          },
        }),
      ],
    }),
  ],
});
```

---

## Non-Negotiable Security Invariants

1. **Mandatory `authGuard`:** `AdminModule.forRoot()` and `AdminService.onModuleInit()` immediately throw `AdminSecurityError` if `authGuard` is omitted — unless `allowUnauthenticatedDevOnly: true` is explicitly passed **and** `NODE_ENV` is explicitly `development`, `dev`, `test`, `testing` or `local` (fail-closed: an unset or unrecognised `NODE_ENV` counts as production). Set `protectUi: true` to also enforce `authGuard` on the SPA shell (`GET <path>`) and static assets.
2. **Explicit Opt-In Registry:** Only entities explicitly registered in `resources` are exposed. Requests for unregistered slugs return `404 Not Found`, and relation label resolution never queries unregistered or unauthorized tables.
3. **Server-Side `hiddenFields` & `readOnlyFields`:**
   - `hiddenFields` (automatically merged with ORM `col.*.select(false)` columns) are excluded from SQL `SELECT` projections, stripped from all JSON responses and `onAudit` snapshots, omitted from `/api/meta`, and rejected in `sortBy`, search, and filters.
   - `readOnlyFields` (plus ORM timestamps and primary keys on `PATCH`) are stripped server-side **before** schema validation and database writes.
4. **Per-Resource & Per-Action RBAC:** `permissions: { canView?, canCreate?, canEdit?, canDelete?, canRestore? }` and `action.permission` are evaluated server-side on every request (`403 Forbidden` on denial) and exposed in `GET <path>/api/meta` so the SPA hides unauthorized buttons and drawers.
5. **Prototype Pollution, Traversal & Extension URL Safety:** Rejects `__proto__`, `constructor`, and `prototype` keys everywhere; blocks `..`, `%2e%2e`, backslashes, null bytes, and dotfiles on all API and asset routes; serves the SPA with strict CSP (`script-src 'self'`, zero `innerHTML`/CDNs); and restricts `cellComponent`, `inputComponent`, and `page.component` URLs to same-origin relative paths (`/` or `./`).

---

## Auto-Generated REST API

All `<path>/api/**` endpoints are protected by `authGuard` (default `<path>` is `/admin`):

| Method & Path | Status & Behavior |
| --- | --- |
| `GET <path>` | Serves the Nulweld UI Fluent Light/Dark Admin SPA HTML shell (`<path>/assets/*` serves allowlisted CSS/JS assets). |
| `GET <path>/api/meta` | Returns `{ title, basePath, defaultPageSize, maxPageSize, user, resources, pages }` with evaluated `permissions`, visible columns/relations/schemas, and permitted actions (zero `hiddenFields`). |
| `GET <path>/api/resources/:slug` | `200` `{ items, total, page, pageSize, totalPages, sortBy, sortDir, withDeleted, relationLabels }`. Supports `page`, `pageSize`, `search`, allowlisted `sortBy`/`sortDir`, `filter[col]` / `filter.col` / `filters=<json>`, `withDeleted=true`, and `onlyDeleted=true`. |
| `GET <path>/api/resources/:slug/:id` | `200` `{ data, relationLabels }` using safe visible-column SQL projection. |
| `POST <path>/api/resources/:slug` | `201` `{ data, relationLabels }`. Strips `hiddenFields`/`readOnlyFields`, validates via `entity.toSchema()`, runs `beforeCreate`/`afterCreate`, and emits `onAudit`. |
| `PATCH <path>/api/resources/:slug/:id` | `200` `{ data, relationLabels }`. Strips `hiddenFields`/`readOnlyFields`/PK, validates partial schema without clobbering defaults, runs `beforeUpdate`/`afterUpdate`, and emits `onAudit` with `before` & `after`. |
| `DELETE <path>/api/resources/:slug/:id` | `200` `{ deleted: true, soft, id, data }`. Soft-deletes when the entity declares `col.deletedAt()` (hard-deletes otherwise), runs `beforeDelete`/`afterDelete`, and emits `onAudit`. |
| `POST <path>/api/resources/:slug/:id/restore` | `200` `{ restored: true, id, data }`. Restores a soft-deleted row when `canRestore` passes, runs `beforeRestore`/`afterRestore`, and emits `onAudit`. |
| `POST <path>/api/resources/:slug/actions/:actionId` | `200` `{ ok: true, actionId, scope, id \| ids, count?, result }`. Enforces `action.permission` (falling back to `canEdit`), invokes `action.handler`, and emits `onAudit`. |

---

## Custom Actions, Hooks, `onAudit` & UI Extensions

### Row & Bulk Actions

```ts
defineAdminResource(OrderEntity, {
  actions: [
    {
      id: 'confirm-order',
      label: 'Confirm Order',
      scope: 'row', // 'row' | 'bulk'
      icon: 'check',
      variant: 'success', // 'default' | 'primary' | 'danger' | 'warning' | 'success'
      confirm: 'Confirm this order and increment its version?',
      permission: (ctx) => ctx.user?.hasPermission('orders.confirm'),
      handler: async ({ id, record, repository }) => {
        return repository.save({ id, status: 'confirmed', version: record.version });
      },
    },
  ],
});
```

### Lifecycle Hooks

`defineAdminResource` supports `hooks: { beforeCreate, afterCreate, beforeUpdate, afterUpdate, beforeDelete, afterDelete, beforeRestore, afterRestore }` — ideal for hashing generated passwords, enriching tenant fields, or emitting `EventBus` notifications.

### Structured Audit Logging (`onAudit`)

Every `create`, `update`, `delete`, `restore`, and `action:<id>` mutation invokes `onAudit(entry: AdminAuditEntry)` with `{ actor, resource, entity, action, recordId, before, after, soft, timestamp, requestId }` — automatically scrubbed of `hiddenFields`.

### Custom Widgets, TSX Extensions & Custom Pages

Customize field editors via `fields[col]` (`label`, `widget` — `'text' | 'textarea' | 'number' | 'select' | 'checkbox' | 'date' | 'datetime' | 'json' | 'email' | 'url' | 'relation' | 'readonly'`, `options`, `placeholder`, `helpText`, `sortable`, `filterable`, `readOnly`) or mount same-origin ESM/TSX modules:

```ts
AdminModule.forRoot({
  authGuard: AuthGuard,
  pages: [
    {
      id: 'revenue-overview',
      label: 'Revenue Overview',
      icon: 'chart',
      component: '/admin-extensions/revenue-page.tsx', // compiled by @nulweld/cli or plain .js
      permission: (ctx) => ctx.user?.role === 'ADMIN',
    },
  ],
  resources: [
    defineAdminResource(OrderEntity, {
      fields: {
        status: { cellComponent: '/admin-extensions/status-badge.js' },
        notes: { inputComponent: '/admin-extensions/notes-editor.js' },
      },
    }),
  ],
});
```

Extension modules are loaded via native dynamic `import()` (same-origin relative URLs only) and must export a default function `(props, container) => Node | string | void` or a named `render(props, container)` function.

---

## Documentation & Links

- Full DevTools & Admin guide: [DevTools & Admin Guide](../../docs/DEVTOOLS_AND_ADMIN.md)
- Concise AI / API quick reference: [`AGENTS.md`](./AGENTS.md)
