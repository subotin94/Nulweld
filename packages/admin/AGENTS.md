# `@nulweld/admin` (`packages/admin/`) — Agent API Reference

Opt-in, security-hardened, extendable Nulweld UI Fluent Admin Database Panel for `@nulweld/server`, `@nulweld/orm`, and `@nulweld/schema`. Pure ES Modules, zero external dependencies.

Import via `@nulweld/admin` (or relative path `../admin/index.js`).

## 1. Module Registration & Security Invariants (`module.js`, `security.js`)

```js
import { AdminModule, defineAdminResource } from '../admin/index.js';
import { AuthGuard } from '../server/index.js';

AdminModule.forRoot({
  path: '/admin',                    // default '/admin'
  title: 'Nulweld Admin',            // default 'Nulweld Admin'
  authGuard: AuthGuard,              // MANDATORY (class, instance, function, or guard array)
  allowUnauthenticatedDevOnly: false,// ONLY honored when NODE_ENV is development/dev/test/testing/local
  protectUi: false,                  // optional: also apply authGuard to GET <path> HTML & assets
  onAudit: async (entry) => {},      // structured audit callback
  resources: [OrderEntity, defineAdminResource(UserEntity, { ... })],
  pages: [{ id: 'overview', label: 'Dashboard', component: '/admin-custom/dashboard.js' }],
});
```

### Non-Negotiable Security Guarantees

1. **Mandatory `authGuard`:** `AdminModule.forRoot()` (and `AdminService.onModuleInit()`) throws `AdminSecurityError` if `authGuard` is missing, unless `allowUnauthenticatedDevOnly: true` AND `NODE_ENV` is explicitly `development`, `dev`, `test`, `testing` or `local` (fail-closed: an unset or unrecognised `NODE_ENV` counts as production).
2. **Explicit Opt-In Registry:** Only entities explicitly passed in `resources` are exposed. Requests for unregistered slugs return `404 Not Found`. Relation label resolution NEVER queries unregistered or unauthorized tables.
3. **Server-Side Field Enforcement:**
   - `hiddenFields` (automatically merged with ORM `col.*.select(false)` columns) are excluded from SQL `SELECT` projections (`repo.find({ select: visibleColumnNames })`), stripped from all JSON responses & audit snapshots, omitted from `/api/meta`, and rejected in `sortBy`/filters.
   - `readOnlyFields` (and ORM timestamps / primary keys on `PATCH`) are stripped server-side BEFORE schema validation and BEFORE insert/update.
4. **Per-Resource & Action RBAC:** `permissions: { canView?, canCreate?, canEdit?, canDelete?, canRestore? }` and `action.permission` are evaluated server-side on every endpoint (returning `403 Forbidden` on denial) and reflected in `GET <path>/api/meta` so the SPA hides unauthorized controls.
5. **Prototype Pollution & Path Traversal Safety:** Rejects `__proto__`, `constructor`, `prototype` in payloads, query params, slugs, and filters; rejects `..`, `%2e%2e`, `\`, `%5c`, `\0`, dotfiles on all API and static asset routes; validates `cellComponent` / `inputComponent` / `page.component` URLs to same-origin relative paths only.

## 2. Resource Configuration (`defineAdminResource`)

| Option | Behavior |
|---|---|
| `slug`, `label`, `singularLabel`, `icon`, `description` | Display and URL slug (defaults to entity `table`). |
| `displayField` | Column shown in relation labels/pickers (never hidden). |
| `hiddenFields` | Excluded from SQL `SELECT`, responses, metadata, sorting, filtering, search, and audit logs. |
| `readOnlyFields` | Stripped server-side on `POST` and `PATCH`; rendered read-only in the UI drawer. |
| `searchableFields` | Visible columns searched via case-insensitive `ilike` on `?search=`. |
| `listColumns` | Ordered visible columns shown in the table. |
| `defaultSort` | `{ field, dir?: 'ASC' \| 'DESC' }` (allowlisted to visible columns). |
| `permissions` | `{ canView?, canCreate?, canEdit?, canDelete?, canRestore? }` -> `(ctx) => boolean \| Promise<boolean>`. |
| `hooks` | `{ beforeCreate?, afterCreate?, beforeUpdate?, afterUpdate?, beforeDelete?, afterDelete?, beforeRestore?, afterRestore? }`. |
| `actions` | Custom `scope: 'row' \| 'bulk'` actions with `{ id, label, confirm?, variant?, permission?, handler }`. |
| `fields` | Per-field UI widgets (`widget`, `options`, `placeholder`, `helpText`, `cellComponent`, `inputComponent`, `sortable`, `filterable`, `readOnly`). |

## 3. Auto-Generated REST API (`<path>/api/`)

| Method & Path | Response / Behavior |
|---|---|
| `GET <path>/api/meta` | `{ title, basePath, user, resources, pages }` with evaluated `permissions`, visible columns/relations/schemas, permitted actions (zero `hiddenFields`). |
| `GET <path>/api/resources/:slug` | `{ items, total, page, pageSize, totalPages, sortBy, sortDir, withDeleted, relationLabels }`. Supports `page`, `pageSize`, `search`, allowlisted `sortBy`/`sortDir`, `filter[col]` / `filter.col` / `filters=<json>`, `withDeleted=true`, `onlyDeleted=true`. |
| `GET <path>/api/resources/:slug/:id` | `{ data, relationLabels }` with safe SQL projection. |
| `POST <path>/api/resources/:slug` | `201 { data, relationLabels }`. Strips `hiddenFields`/`readOnlyFields`, validates via `entity.toSchema()`, runs `beforeCreate`/`afterCreate`, emits `onAudit`. |
| `PATCH <path>/api/resources/:slug/:id` | `200 { data, relationLabels }`. Strips `hiddenFields`/`readOnlyFields`/PK, validates partial schema without clobbering defaults, runs `beforeUpdate`/`afterUpdate`, emits `onAudit` with `before` & `after`. |
| `DELETE <path>/api/resources/:slug/:id` | `200 { deleted: true, soft, id, data }`. Soft-deletes if entity has `col.deletedAt()`, hard-deletes otherwise; runs `beforeDelete`/`afterDelete`, emits `onAudit`. |
| `POST <path>/api/resources/:slug/:id/restore` | `200 { restored: true, id, data }`. Restores soft-deleted row if `canRestore` passes; runs `beforeRestore`/`afterRestore`, emits `onAudit`. |
| `POST <path>/api/resources/:slug/actions/:actionId` | `200 { ok: true, actionId, scope, id \| ids, result }`. Enforces `action.permission` (fallback `canEdit`), runs handler, emits `onAudit`. |

## 4. Fluent Admin SPA (`GET <path>`, `client/`)

- Served at `GET <path>` with strict CSP (`script-src 'self'`), zero external CDNs, Light/Dark `@nulweld/styles` tokens (`<path>/assets/tokens.css`), `admin.css`, and pure browser ESM `admin-app.js` (zero `node:*` imports, zero `eval`, XSS-safe DOM builders).
- Dynamically loads custom same-origin `fields[col].cellComponent`, `fields[col].inputComponent`, and `pages[i].component` modules via ES `import()`.
