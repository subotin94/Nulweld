// @ts-check
/**
 * Resource registration (`defineAdminResource`), entity introspection,
 * schema derivation from `entity.toSchema()`, and server-side hidden/read-only field enforcement.
 * Zero external dependencies.
 */

import { resolveEntityMetadata } from '../orm/index.js';
import { DefaultSchema, OptionalSchema, s } from '../schema/index.js';
import { BadRequestException, assertNoPrototypePollution } from '../server/index.js';
import {
  AdminSecurityError,
  assertSafeAdminKey,
  assertSafeComponentUrl,
  assertSafeSlug,
} from './security.js';

export const ADMIN_RESOURCE_BRAND = Symbol.for('nulweld.admin.resource');

const VALID_PERMISSION_KEYS = Object.freeze(
  new Set(['canView', 'canCreate', 'canEdit', 'canDelete', 'canRestore'])
);
const DEFAULT_MAX_SERIALIZE_DEPTH = 32;
const DEFAULT_MAX_SERIALIZE_NODES = 10_000;

const DISPLAY_FIELD_CANDIDATES = [
  'name',
  'fullName',
  'title',
  'label',
  'displayName',
  'email',
  'username',
  'orderNumber',
  'code',
  'slug',
];

/**
 * Convert an entity or column identifier into a clean human-readable label.
 * @param {string} raw
 * @returns {string}
 */
export function humanizeLabel(raw) {
  return String(raw || '')
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\w/, (ch) => ch.toUpperCase());
}

/**
 * Normalize a raw table/entity name into a safe URL slug.
 * @param {string} raw
 * @returns {string}
 */
function toDefaultSlug(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return assertSafeSlug(cleaned, 'resource slug');
}

/**
 * Infer a human-friendly display column for relation labels and pickers,
 * strictly excluding `hiddenFields`.
 * @param {any} entityMeta
 * @param {Set<string>} hiddenFields
 * @param {string | undefined} configured
 * @returns {string}
 */
export function inferDisplayField(entityMeta, hiddenFields, configured) {
  if (configured) {
    const col = entityMeta.getColumn(configured);
    if (col && !hiddenFields.has(col.propertyName)) {
      return col.propertyName;
    }
  }
  const visible = entityMeta.getColumns().filter((c) => !hiddenFields.has(c.propertyName));
  for (const candidate of DISPLAY_FIELD_CANDIDATES) {
    const match = visible.find((c) => c.propertyName === candidate);
    if (match) return match.propertyName;
  }
  const firstText = visible.find((c) => !c.primary && (c.kind === 'varchar' || c.kind === 'text'));
  if (firstText) return firstText.propertyName;
  const pk = entityMeta.getPrimaryColumns()[0];
  return pk ? pk.propertyName : (visible[0]?.propertyName || 'id');
}

/**
 * Infer default UI widget type for a column.
 * @param {any} colDef
 * @param {boolean} isReadOnly
 * @param {boolean} hasRelationPicker
 * @param {Record<string, any> | undefined} fieldCfg
 * @returns {string}
 */
export function inferFieldWidget(colDef, isReadOnly, hasRelationPicker, fieldCfg) {
  if (fieldCfg?.widget) return String(fieldCfg.widget);
  if (isReadOnly) return 'readonly';
  if (hasRelationPicker) return 'relation';
  if (Array.isArray(fieldCfg?.options) && fieldCfg.options.length > 0) return 'select';
  switch (colDef.kind) {
    case 'enum':
      return 'select';
    case 'boolean':
      return 'checkbox';
    case 'int':
    case 'bigint':
    case 'float':
    case 'decimal':
      return 'number';
    case 'text':
      return 'textarea';
    case 'json':
      return 'json';
    case 'date':
      return 'date';
    case 'datetime':
    case 'timestamp':
      return 'datetime';
    default: {
      const lower = colDef.propertyName.toLowerCase();
      if (lower.includes('email')) return 'email';
      if (lower.includes('url') || lower.includes('link')) return 'url';
      return 'text';
    }
  }
}

/**
 * Unwrap `DefaultSchema` layers so PATCH partial schemas never overwrite untouched columns with defaults.
 * @param {any} schema
 * @returns {any}
 */
function unwrapDefaults(schema) {
  let cur = schema;
  while (cur instanceof DefaultSchema) {
    cur = cur.unwrap();
  }
  return cur;
}

/**
 * Derive server-side `createSchema` and `updateSchema` directly from `entityMeta.toSchema()`,
 * omitting all `hiddenFields` and `readOnlyFields`, making ORM-generated/nullable/default columns
 * optional on create, and unwrapping defaults on partial update so PATCH never clobbers untouched fields.
 *
 * @param {any} entityMeta
 * @param {Set<string>} hiddenFields
 * @param {Set<string>} readOnlyFields
 * @returns {{ createSchema: any, updateSchema: any }}
 */
export function buildAdminSchemas(entityMeta, hiddenFields, readOnlyFields) {
  const baseSchema = entityMeta.toSchema();
  const baseShape = baseSchema.shape || {};
  const pkSet = new Set(entityMeta.getPrimaryColumns().map((c) => c.propertyName));

  /** @type {Record<string, any>} */
  const createShape = {};
  /** @type {Record<string, any>} */
  const updateShape = {};

  for (const colDef of entityMeta.getColumns()) {
    const prop = colDef.propertyName;
    if (hiddenFields.has(prop) || readOnlyFields.has(prop)) {
      continue;
    }
    // ORM-managed timestamps / soft-delete / version / auto-generated PKs are never directly client-editable
    if (
      colDef.isCreatedAt ||
      colDef.isUpdatedAt ||
      colDef.isDeletedAt ||
      colDef.isVersion ||
      (colDef.primary && (colDef.autoIncrement || Boolean(colDef.generated)))
    ) {
      continue;
    }

    let fieldSchema = baseShape[prop];
    if (!fieldSchema) continue;

    // Allow JSON numeric/string representation for bigint columns over HTTP
    if (colDef.kind === 'bigint') {
      /** @type {any} */
      let coercedBigInt = s.coerce.bigint();
      if (colDef.nullable) coercedBigInt = coercedBigInt.nullable();
      if (colDef.hasDefault && colDef.defaultValue !== undefined && typeof colDef.defaultValue !== 'function') {
        coercedBigInt = coercedBigInt.default(colDef.defaultValue);
      }
      fieldSchema = coercedBigInt;
    }

    // Create schema: auto-generated PKs, nullable columns, and columns with defaults are optional on POST
    let createField = fieldSchema;
    const optionalOnCreate =
      (colDef.primary && (colDef.autoIncrement || Boolean(colDef.generated))) ||
      colDef.nullable ||
      colDef.hasDefault;
    if (optionalOnCreate && !createField.isOptional()) {
      createField = createField.optional();
    }
    createShape[prop] = createField;

    // Update schema: PK is never mutable on PATCH; all other editable fields are optional WITHOUT defaults
    if (!pkSet.has(prop)) {
      let updateField = unwrapDefaults(fieldSchema);
      if (!(updateField instanceof OptionalSchema) && !updateField.isOptional()) {
        updateField = updateField.optional();
      }
      updateShape[prop] = updateField;
    }
  }

  return {
    createSchema: s.object(createShape).strip(),
    updateSchema: s.object(updateShape).strip(),
  };
}

/**
 * Define an explicitly configured Admin resource for `@nulweld/admin`.
 *
 * @param {any} entity
 * @param {{
 *   slug?: string,
 *   label?: string,
 *   singularLabel?: string,
 *   icon?: string,
 *   description?: string,
 *   displayField?: string,
 *   hiddenFields?: string[],
 *   readOnlyFields?: string[],
 *   searchableFields?: string[],
 *   listColumns?: string[],
 *   defaultSort?: { field: string, dir?: 'ASC' | 'DESC' },
 *   permissions?: {
 *     canView?: (ctx: any) => boolean | Promise<boolean>,
 *     canCreate?: (ctx: any) => boolean | Promise<boolean>,
 *     canEdit?: (ctx: any) => boolean | Promise<boolean>,
 *     canDelete?: (ctx: any) => boolean | Promise<boolean>,
 *     canRestore?: (ctx: any) => boolean | Promise<boolean>,
 *   },
 *   hooks?: {
 *     beforeCreate?: (data: Record<string, any>, ctx: any) => any,
 *     afterCreate?: (record: Record<string, any>, ctx: any) => any,
 *     beforeUpdate?: (data: Record<string, any>, ctx: any, existing: Record<string, any>) => any,
 *     afterUpdate?: (record: Record<string, any>, ctx: any, before: Record<string, any>) => any,
 *     beforeDelete?: (record: Record<string, any>, ctx: any) => any,
 *     afterDelete?: (record: Record<string, any>, ctx: any) => any,
 *     beforeRestore?: (record: Record<string, any>, ctx: any) => any,
 *     afterRestore?: (record: Record<string, any>, ctx: any) => any,
 *   },
 *   actions?: Array<{
 *     id: string,
 *     label: string,
 *     scope?: 'row' | 'bulk',
 *     icon?: string,
 *     variant?: 'default' | 'primary' | 'danger' | 'warning' | 'success',
 *     confirm?: string | boolean,
 *     permission?: (ctx: any) => boolean | Promise<boolean>,
 *     handler: (params: any) => any,
 *   }>,
 *   fields?: Record<string, {
 *     label?: string,
 *     widget?: string,
 *     options?: Array<string | { label: string, value: any }>,
 *     placeholder?: string,
 *     helpText?: string,
 *     cellComponent?: string,
 *     inputComponent?: string,
 *     sortable?: boolean,
 *     filterable?: boolean,
 *     readOnly?: boolean,
 *   }>,
 * }} [config]
 */
export function defineAdminResource(entity, config = {}) {
  if (!entity) {
    throw new TypeError('defineAdminResource(entity, config) requires an ORM entity.');
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('defineAdminResource(entity, config) requires a plain config object.');
  }
  assertNoPrototypePollution(config, 'defineAdminResource config');

  // Eagerly verify entity metadata is valid
  resolveEntityMetadata(entity);

  return Object.freeze({
    [ADMIN_RESOURCE_BRAND]: true,
    entity,
    config: { ...config },
  });
}

/**
 * Normalize either a raw ORM entity OR a `defineAdminResource(...)` descriptor into a
 * fully resolved, security-hardened internal resource definition.
 * @param {any} rawResource
 */
export function normalizeAdminResource(rawResource) {
  const isWrapped = Boolean(rawResource && typeof rawResource === 'object' && rawResource[ADMIN_RESOURCE_BRAND]);
  const entity = isWrapped ? rawResource.entity : rawResource;
  const cfg = isWrapped ? (rawResource.config || {}) : {};

  const entityMeta = resolveEntityMetadata(entity);
  entityMeta.ensureRelationsFinalized();

  const slug = cfg.slug ? assertSafeSlug(String(cfg.slug), 'resource slug') : toDefaultSlug(entityMeta.table || entityMeta.name);
  const singularLabel = cfg.singularLabel ? String(cfg.singularLabel) : humanizeLabel(entityMeta.name);
  const label = cfg.label ? String(cfg.label) : humanizeLabel(entityMeta.table || `${entityMeta.name}s`);
  const icon = cfg.icon ? String(cfg.icon) : 'database';
  const description = cfg.description ? String(cfg.description) : '';

  const allColumns = entityMeta.getColumns();
  const primaryCols = entityMeta.getPrimaryColumns();
  if (!Array.isArray(primaryCols) || primaryCols.length !== 1) {
    throw new AdminSecurityError(
      `Admin resource "${slug}" requires an entity with exactly one primary key column (found ${Array.isArray(primaryCols) ? primaryCols.length : 0}). Composite primary keys are not supported.`,
      'ADMIN_UNSUPPORTED_PRIMARY_KEY'
    );
  }
  const pkCol = primaryCols[0];
  const deletedAtCol = entityMeta.getDeletedAtColumn();
  const versionCol = entityMeta.getVersionColumn();

  // 1. Resolve hiddenFields (merges entity `select: false` columns + explicit `config.hiddenFields`)
  /** @type {Set<string>} */
  const hiddenFields = new Set();
  /** @type {Set<string>} */
  const hiddenColumnNames = new Set();

  for (const colDef of allColumns) {
    if (colDef.select === false) {
      hiddenFields.add(colDef.propertyName);
      hiddenColumnNames.add(colDef.columnName);
    }
  }
  if (Array.isArray(cfg.hiddenFields)) {
    for (const rawName of cfg.hiddenFields) {
      const safeName = assertSafeAdminKey(String(rawName), `hiddenFields on "${slug}"`);
      const colDef = entityMeta.getColumn(safeName);
      if (colDef) {
        hiddenFields.add(colDef.propertyName);
        hiddenColumnNames.add(colDef.columnName);
      } else {
        hiddenFields.add(safeName);
      }
    }
  }

  // Primary key must remain selectable internally for CRUD identity; warn/forbid hiding PK
  if (hiddenFields.has(pkCol.propertyName)) {
    throw new AdminSecurityError(
      `Admin resource "${slug}" cannot hide its primary key column "${pkCol.propertyName}".`,
      'ADMIN_HIDDEN_PK'
    );
  }

  // 2. Resolve visibleColumns (the exact allowlist for SQL SELECT, sorting, filtering, and metadata)
  const visibleColumns = allColumns.filter((c) => !hiddenFields.has(c.propertyName));
  const visibleColumnNames = visibleColumns.map((c) => c.propertyName);
  /** @type {Set<string>} */
  const visibleColumnSet = new Set(visibleColumnNames);

  // 3. Resolve readOnlyFields (explicit config + field-level `readOnly: true` + ORM-managed timestamps + auto-generated PKs)
  /** @type {Set<string>} */
  const readOnlyFields = new Set();
  /** @type {Set<string>} */
  const readOnlyColumnNames = new Set();
  if (Array.isArray(cfg.readOnlyFields)) {
    for (const rawName of cfg.readOnlyFields) {
      const safeName = assertSafeAdminKey(String(rawName), `readOnlyFields on "${slug}"`);
      const colDef = entityMeta.getColumn(safeName);
      if (colDef) {
        readOnlyFields.add(colDef.propertyName);
        readOnlyColumnNames.add(colDef.columnName);
      } else {
        readOnlyFields.add(safeName);
      }
    }
  }
  for (const colDef of allColumns) {
    if (
      colDef.isCreatedAt ||
      colDef.isUpdatedAt ||
      colDef.isDeletedAt ||
      colDef.isVersion ||
      (colDef.primary && (colDef.autoIncrement || Boolean(colDef.generated)))
    ) {
      readOnlyFields.add(colDef.propertyName);
      readOnlyColumnNames.add(colDef.columnName);
    }
  }

  // 4. Normalize field configs (stripping any hiddenFields and validating component URLs!)
  /** @type {Record<string, any>} */
  const fields = {};
  if (cfg.fields && typeof cfg.fields === 'object') {
    for (const [rawKey, rawFieldCfg] of Object.entries(cfg.fields)) {
      const safeKey = assertSafeAdminKey(rawKey, `fields on "${slug}"`);
      const colDef = entityMeta.getColumn(safeKey);
      const propName = colDef ? colDef.propertyName : safeKey;
      if (hiddenFields.has(propName)) {
        // Never leak hidden field configs into admin metadata!
        continue;
      }
      if (!rawFieldCfg || typeof rawFieldCfg !== 'object') continue;
      assertNoPrototypePollution(rawFieldCfg, `fields.${propName} on "${slug}"`);

      /** @type {Record<string, any>} */
      const normalizedField = {};
      if (rawFieldCfg.label !== undefined) normalizedField.label = String(rawFieldCfg.label);
      if (rawFieldCfg.widget !== undefined) normalizedField.widget = String(rawFieldCfg.widget);
      if (rawFieldCfg.placeholder !== undefined) normalizedField.placeholder = String(rawFieldCfg.placeholder);
      if (rawFieldCfg.helpText !== undefined) normalizedField.helpText = String(rawFieldCfg.helpText);
      if (rawFieldCfg.sortable !== undefined) normalizedField.sortable = Boolean(rawFieldCfg.sortable);
      if (rawFieldCfg.filterable !== undefined) normalizedField.filterable = Boolean(rawFieldCfg.filterable);
      if (rawFieldCfg.readOnly === true) {
        normalizedField.readOnly = true;
        readOnlyFields.add(propName);
        if (colDef) readOnlyColumnNames.add(colDef.columnName);
      }
      if (Array.isArray(rawFieldCfg.options)) {
        normalizedField.options = rawFieldCfg.options.map((opt) =>
          opt && typeof opt === 'object'
            ? { label: String(opt.label ?? opt.value), value: opt.value }
            : { label: String(opt), value: opt }
        );
      }
      if (rawFieldCfg.cellComponent) {
        normalizedField.cellComponent = assertSafeComponentUrl(rawFieldCfg.cellComponent, `fields.${propName}.cellComponent`);
      }
      if (rawFieldCfg.inputComponent) {
        normalizedField.inputComponent = assertSafeComponentUrl(rawFieldCfg.inputComponent, `fields.${propName}.inputComponent`);
      }
      fields[propName] = normalizedField;
    }
  }

  // 5. Resolve searchableFields (strictly filtered to visible columns)
  /** @type {string[]} */
  let searchableFields;
  if (Array.isArray(cfg.searchableFields)) {
    searchableFields = cfg.searchableFields
      .map((name) => {
        const colDef = entityMeta.getColumn(String(name));
        return colDef ? colDef.propertyName : null;
      })
      .filter((prop) => Boolean(prop && visibleColumnSet.has(prop)));
  } else {
    searchableFields = visibleColumns
      .filter((c) => c.kind === 'varchar' || c.kind === 'text')
      .map((c) => c.propertyName);
  }
  searchableFields = [...new Set(searchableFields)];

  // 6. Resolve listColumns (strictly filtered to visible columns)
  /** @type {string[]} */
  let listColumns;
  if (Array.isArray(cfg.listColumns) && cfg.listColumns.length > 0) {
    listColumns = cfg.listColumns
      .map((name) => {
        const colDef = entityMeta.getColumn(String(name));
        return colDef ? colDef.propertyName : null;
      })
      .filter((prop) => Boolean(prop && visibleColumnSet.has(prop)));
  } else {
    listColumns = visibleColumns
      .filter((c) => !c.isDeletedAt && c.kind !== 'blob')
      .slice(0, 8)
      .map((c) => c.propertyName);
  }
  if (listColumns.length === 0) {
    listColumns = [pkCol.propertyName];
  }
  listColumns = [...new Set(listColumns)];

  // 6b. Precompute server-side allowlists for sortable & filterable columns
  /** @type {Set<string>} */
  const sortableColumnSet = new Set();
  /** @type {Set<string>} */
  const filterableColumnSet = new Set();
  for (const colDef of visibleColumns) {
    const prop = colDef.propertyName;
    const fieldCfg = fields[prop];
    const isSortable =
      fieldCfg?.sortable !== undefined ? Boolean(fieldCfg.sortable) : colDef.kind !== 'blob' && colDef.kind !== 'json';
    const isFilterable =
      fieldCfg?.filterable !== undefined
        ? Boolean(fieldCfg.filterable)
        : colDef.kind !== 'blob' && colDef.kind !== 'json';
    if (isSortable) sortableColumnSet.add(prop);
    if (isFilterable) filterableColumnSet.add(prop);
  }

  // 7. Default sort (allowlisted to sortable visible columns)
  let defaultSort = null;
  if (cfg.defaultSort && cfg.defaultSort.field) {
    const colDef = entityMeta.getColumn(String(cfg.defaultSort.field));
    if (colDef && sortableColumnSet.has(colDef.propertyName)) {
      defaultSort = {
        field: colDef.propertyName,
        dir: String(cfg.defaultSort.dir || 'ASC').toUpperCase() === 'DESC' ? 'DESC' : 'ASC',
      };
    }
  }
  if (!defaultSort) {
    const createdAtCol = entityMeta.getCreatedAtColumn();
    if (createdAtCol && sortableColumnSet.has(createdAtCol.propertyName)) {
      defaultSort = { field: createdAtCol.propertyName, dir: 'DESC' };
    } else if (sortableColumnSet.has(pkCol.propertyName)) {
      defaultSort = { field: pkCol.propertyName, dir: 'ASC' };
    } else {
      const firstSortable = visibleColumns.find((c) => sortableColumnSet.has(c.propertyName));
      defaultSort = { field: firstSortable ? firstSortable.propertyName : pkCol.propertyName, dir: 'ASC' };
    }
  }

  // 8. Normalize custom row & bulk actions
  /** @type {Array<any>} */
  const actions = [];
  /** @type {Map<string, any>} */
  const actionsById = new Map();
  if (Array.isArray(cfg.actions)) {
    for (const rawAct of cfg.actions) {
      if (!rawAct || typeof rawAct !== 'object') continue;
      const id = assertSafeSlug(String(rawAct.id), `action id on "${slug}"`);
      if (actionsById.has(id)) {
        throw new AdminSecurityError(`Duplicate admin action id "${id}" on resource "${slug}".`, 'ADMIN_DUPLICATE_ACTION');
      }
      if (typeof rawAct.handler !== 'function') {
        throw new TypeError(`Admin action "${id}" on resource "${slug}" requires a handler function.`);
      }
      if (
        rawAct.permission !== undefined &&
        typeof rawAct.permission !== 'boolean' &&
        typeof rawAct.permission !== 'function'
      ) {
        throw new AdminSecurityError(
          `Invalid permission on admin action "${id}" of resource "${slug}": expected a boolean or function.`,
          'ADMIN_INVALID_ACTION_PERMISSION'
        );
      }
      const scope = rawAct.scope === 'bulk' ? 'bulk' : 'row';
      const normalizedAction = {
        id,
        label: String(rawAct.label || humanizeLabel(id)),
        scope,
        icon: rawAct.icon ? String(rawAct.icon) : undefined,
        variant: rawAct.variant ? String(rawAct.variant) : 'default',
        confirm: rawAct.confirm === true ? `Are you sure you want to run "${rawAct.label || id}"?` : (rawAct.confirm ? String(rawAct.confirm) : null),
        allowDeleted: Boolean(rawAct.allowDeleted),
        maxBulkIds: rawAct.maxBulkIds !== undefined ? Math.max(1, Math.min(10_000, Number(rawAct.maxBulkIds) || 100)) : null,
        permission: rawAct.permission === undefined ? null : rawAct.permission,
        handler: rawAct.handler,
      };
      actions.push(normalizedAction);
      actionsById.set(id, normalizedAction);
    }
  }

  // 9. Derive Zod-like @nulweld/schema create & update schemas directly from `entityMeta.toSchema()`
  const { createSchema, updateSchema } = buildAdminSchemas(entityMeta, hiddenFields, readOnlyFields);

  const displayField = inferDisplayField(entityMeta, hiddenFields, cfg.displayField);

  // Build exclusion sets for write stripping (hidden + readOnly, both property & DB column names; on update also PK)
  /** @type {Set<string>} */
  const createStripSet = new Set([...hiddenFields, ...hiddenColumnNames, ...readOnlyFields, ...readOnlyColumnNames]);
  /** @type {Set<string>} */
  const updateStripSet = new Set([...createStripSet, pkCol.propertyName, pkCol.columnName]);

  // Visible read-only field list (never includes hidden fields!)
  const visibleReadOnlyFields = [...readOnlyFields].filter((f) => visibleColumnSet.has(f));
  /** @type {Record<string, any>} */
  const rawPermissions = {};
  const hasPermissionsConfig = cfg.permissions !== undefined;
  if (hasPermissionsConfig) {
    if (!cfg.permissions || typeof cfg.permissions !== 'object' || Array.isArray(cfg.permissions)) {
      throw new AdminSecurityError(
        `Invalid permissions configuration on admin resource "${slug}": expected a plain object.`,
        'ADMIN_INVALID_PERMISSIONS'
      );
    }
    assertNoPrototypePollution(cfg.permissions, `permissions on "${slug}"`);
    for (const permKey of Object.getOwnPropertyNames(cfg.permissions)) {
      if (!VALID_PERMISSION_KEYS.has(permKey)) {
        throw new AdminSecurityError(
          `Invalid permission key "${permKey}" on admin resource "${slug}". Allowed keys: canView, canCreate, canEdit, canDelete, canRestore.`,
          'ADMIN_INVALID_PERMISSIONS'
        );
      }
      const permVal = cfg.permissions[permKey];
      if (permVal !== undefined && typeof permVal !== 'boolean' && typeof permVal !== 'function') {
        throw new AdminSecurityError(
          `Invalid permission "${permKey}" on admin resource "${slug}": expected a boolean or function.`,
          'ADMIN_INVALID_PERMISSIONS'
        );
      }
      if (permVal !== undefined) {
        rawPermissions[permKey] = permVal;
      }
    }
  }

  const deletedAtHidden = Boolean(deletedAtCol && hiddenFields.has(deletedAtCol.propertyName));
  const versionHidden = Boolean(versionCol && hiddenFields.has(versionCol.propertyName));

  return {
    entity,
    entityMeta,
    slug,
    name: entityMeta.name,
    table: entityMeta.table,
    schema: entityMeta.schema ?? null,
    label,
    singularLabel,
    icon,
    description,
    pkCol,
    deletedAtCol,
    deletedAtHidden,
    versionCol,
    versionHidden,
    softDelete: Boolean(deletedAtCol),
    versioned: Boolean(versionCol),
    displayField,
    hiddenFields,
    hiddenColumnNames,
    readOnlyFields,
    visibleReadOnlyFields,
    visibleColumns,
    visibleColumnNames,
    visibleColumnSet,
    sortableColumnSet,
    filterableColumnSet,
    searchableFields,
    listColumns,
    defaultSort,
    fields,
    permissions: rawPermissions,
    hasPermissionsConfig,
    hooks: cfg.hooks || {},
    actions,
    actionsById,
    createSchema,
    updateSchema,
    createStripSet,
    updateStripSet,
  };
}

/**
 * Strip all `hiddenFields` (both JS property names and DB column names) from a record
 * and convert non-JSON primitives (`BigInt`, `Date`, `Buffer`/`Uint8Array`) cleanly.
 *
 * @param {any} resource
 * @param {any} record
 * @returns {Record<string, any> | null}
 */
export function sanitizeRecordForResponse(resource, record) {
  if (!record || typeof record !== 'object') return null;
  /** @type {Record<string, any>} */
  const out = {};
  for (const colDef of resource.visibleColumns) {
    const prop = colDef.propertyName;
    if (resource.hiddenFields.has(prop) || resource.hiddenColumnNames.has(colDef.columnName)) {
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(record, prop)) continue;
    out[prop] = serializeJsonValue(record[prop]);
  }
  return out;
}

/**
 * Recursively convert JS values into JSON-safe representations (handling BigInt, Date, Buffer)
 * with bounded depth and node budgets to prevent stack overflows and DAG expansion DoS.
 * @param {any} val
 * @param {WeakSet<object>} [seen]
 * @param {number} [depth=0]
 * @param {{ nodes: number, maxDepth: number, maxNodes: number }} [budget]
 * @returns {any}
 */
export function serializeJsonValue(
  val,
  seen = new WeakSet(),
  depth = 0,
  budget = { nodes: 0, maxDepth: DEFAULT_MAX_SERIALIZE_DEPTH, maxNodes: DEFAULT_MAX_SERIALIZE_NODES }
) {
  if (budget.nodes >= budget.maxNodes) return '[Truncated]';
  budget.nodes += 1;

  if (val === null || val === undefined) return val;
  if (typeof val === 'function' || typeof val === 'symbol') return null;
  if (typeof val === 'bigint') return val.toString();
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.toISOString();
  if (Buffer.isBuffer(val)) return val.toString('base64');
  if (val instanceof Uint8Array) return Buffer.from(val).toString('base64');
  if (typeof val === 'object') {
    if (seen.has(val)) return '[Circular]';
    if (depth >= budget.maxDepth) return '[MaxDepth]';
    seen.add(val);
    try {
      if (Array.isArray(val)) {
        const out = [];
        for (let i = 0; i < val.length; i++) {
          if (budget.nodes >= budget.maxNodes) {
            out.push('[Truncated]');
            break;
          }
          let item;
          try {
            item = val[i];
          } catch {
            out.push('[Unreadable]');
            continue;
          }
          out.push(serializeJsonValue(item, seen, depth + 1, budget));
        }
        return out;
      }
      /** @type {Record<string, any>} */
      const copy = {};
      let keys;
      try {
        keys = Object.keys(val);
      } catch {
        return '[Unreadable]';
      }
      for (const key of keys) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        if (budget.nodes >= budget.maxNodes) {
          copy[key] = '[Truncated]';
          break;
        }
        let child;
        try {
          child = val[key];
        } catch {
          copy[key] = '[Unreadable]';
          continue;
        }
        if (child === undefined || typeof child === 'function' || typeof child === 'symbol') continue;
        copy[key] = serializeJsonValue(child, seen, depth + 1, budget);
      }
      return copy;
    } finally {
      seen.delete(val);
    }
  }
  return val;
}

/**
 * Recursively sanitize an arbitrary custom action result, stripping any keys matching
 * the resource's `hiddenFields` or `hiddenColumnNames` (so returning raw ORM entity objects
 * from an action handler can never leak sensitive columns into JSON responses or audit logs),
 * with bounded depth and node budgets.
 *
 * @param {any} resource
 * @param {any} val
 * @param {WeakSet<object>} [seen]
 * @param {number} [depth=0]
 * @param {{ nodes: number, maxDepth: number, maxNodes: number }} [budget]
 * @returns {any}
 */
export function sanitizeActionResult(
  resource,
  val,
  seen = new WeakSet(),
  depth = 0,
  budget = { nodes: 0, maxDepth: DEFAULT_MAX_SERIALIZE_DEPTH, maxNodes: DEFAULT_MAX_SERIALIZE_NODES }
) {
  if (budget.nodes >= budget.maxNodes) return '[Truncated]';
  budget.nodes += 1;

  if (val === null || val === undefined) return null;
  if (typeof val === 'function' || typeof val === 'symbol') return null;
  if (typeof val === 'bigint') return val.toString();
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.toISOString();
  if (Buffer.isBuffer(val)) return val.toString('base64');
  if (val instanceof Uint8Array) return Buffer.from(val).toString('base64');
  if (typeof val === 'object') {
    if (seen.has(val)) return '[Circular]';
    if (depth >= budget.maxDepth) return '[MaxDepth]';
    seen.add(val);
    try {
      if (Array.isArray(val)) {
        const out = [];
        for (let i = 0; i < val.length; i++) {
          if (budget.nodes >= budget.maxNodes) {
            out.push('[Truncated]');
            break;
          }
          let item;
          try {
            item = val[i];
          } catch {
            out.push('[Unreadable]');
            continue;
          }
          out.push(sanitizeActionResult(resource, item, seen, depth + 1, budget));
        }
        return out;
      }
      /** @type {Record<string, any>} */
      const copy = {};
      let keys;
      try {
        keys = Object.keys(val);
      } catch {
        return '[Unreadable]';
      }
      for (const key of keys) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        if (resource?.hiddenFields?.has(key) || resource?.hiddenColumnNames?.has(key)) continue;
        if (budget.nodes >= budget.maxNodes) {
          copy[key] = '[Truncated]';
          break;
        }
        let child;
        try {
          child = val[key];
        } catch {
          copy[key] = '[Unreadable]';
          continue;
        }
        if (child === undefined || typeof child === 'function' || typeof child === 'symbol') continue;
        copy[key] = sanitizeActionResult(resource, child, seen, depth + 1, budget);
      }
      return copy;
    } finally {
      seen.delete(val);
    }
  }
  return val;
}

export const UUID_SYNTAX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DECIMAL_SYNTAX_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
export const ISO_DATE_ONLY_RE = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
export const ISO_DATETIME_RE =
  /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:[T ]([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/i;

/**
 * Verify a `YYYY-MM-DD` calendar date triplet actually exists (rejects e.g. `2026-02-30`).
 * @param {number} year
 * @param {number} month
 * @param {number} day
 * @returns {boolean}
 */
export function isValidCalendarDateParts(year, month, day) {
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    !Number.isNaN(dt.getTime()) &&
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * Validate a typed scalar string (`uuid`, `decimal`, `date`, `datetime`, `timestamp`) and return
 * the trimmed value or throw `400 BadRequestException`.
 * @param {string} kind
 * @param {string} rawStr
 * @param {string} label
 * @returns {string}
 */
export function validateTypedColumnSyntax(kind, rawStr, label) {
  const trimmed = String(rawStr).trim();
  if (kind === 'uuid') {
    if (!UUID_SYNTAX_RE.test(trimmed)) {
      throw new BadRequestException(`Invalid UUID ${label} "${trimmed}"`);
    }
    return trimmed;
  }
  if (kind === 'decimal') {
    if (!DECIMAL_SYNTAX_RE.test(trimmed)) {
      throw new BadRequestException(`Invalid decimal ${label} "${trimmed}"`);
    }
    return trimmed;
  }
  if (kind === 'date') {
    const m = ISO_DATE_ONLY_RE.exec(trimmed);
    if (!m || !isValidCalendarDateParts(Number(m[1]), Number(m[2]), Number(m[3]))) {
      throw new BadRequestException(`Invalid date ${label} "${trimmed}" (expected YYYY-MM-DD)`);
    }
    return trimmed;
  }
  if (kind === 'datetime' || kind === 'timestamp') {
    const m = ISO_DATETIME_RE.exec(trimmed);
    if (
      !m ||
      !isValidCalendarDateParts(Number(m[1]), Number(m[2]), Number(m[3])) ||
      Number.isNaN(Date.parse(trimmed))
    ) {
      throw new BadRequestException(`Invalid ${kind} ${label} "${trimmed}"`);
    }
    return trimmed;
  }
  return rawStr;
}

/**
 * Coerce a route parameter `:id` (or bulk action ID) into the entity primary key column's native type.
 * Throws `400 BadRequestException` on malformed numeric/UUID/decimal/date/datetime primary keys.
 *
 * @param {any} resource
 * @param {any} rawId
 * @returns {string | number | bigint}
 */
export function coercePrimaryKey(resource, rawId) {
  const pkCol = resource.pkCol;
  if (rawId === undefined || rawId === null || rawId === '') {
    throw new BadRequestException(`Missing primary key "${pkCol.propertyName}"`);
  }
  if (
    typeof rawId === 'object' ||
    typeof rawId === 'boolean' ||
    typeof rawId === 'function' ||
    typeof rawId === 'symbol'
  ) {
    throw new BadRequestException(
      `Invalid primary key "${pkCol.propertyName}" for "${resource.slug}": expected a scalar string or number.`
    );
  }
  if (pkCol.kind === 'int') {
    const str = typeof rawId === 'number' ? String(rawId) : String(rawId).trim();
    if (!str) {
      throw new BadRequestException(`Invalid integer primary key "${String(rawId)}" for "${resource.slug}"`);
    }
    const num = typeof rawId === 'number' ? rawId : Number(str);
    if (!Number.isInteger(num) || !Number.isSafeInteger(num)) {
      throw new BadRequestException(`Invalid integer primary key "${String(rawId)}" for "${resource.slug}"`);
    }
    return num;
  }
  if (pkCol.kind === 'bigint') {
    const str = typeof rawId === 'bigint' ? rawId.toString() : String(rawId).trim();
    if (!str) {
      throw new BadRequestException(`Invalid bigint primary key "${String(rawId)}" for "${resource.slug}"`);
    }
    try {
      return typeof rawId === 'bigint' ? rawId : BigInt(str);
    } catch {
      throw new BadRequestException(`Invalid bigint primary key "${String(rawId)}" for "${resource.slug}"`);
    }
  }
  const strId = String(rawId);
  if (
    pkCol.kind === 'uuid' ||
    pkCol.kind === 'decimal' ||
    pkCol.kind === 'date' ||
    pkCol.kind === 'datetime' ||
    pkCol.kind === 'timestamp'
  ) {
    return validateTypedColumnSyntax(pkCol.kind, strId, `primary key for "${resource.slug}"`);
  }
  return strId;
}

/**
 * Normalize & validate custom Admin pages (`pages: [{ id, label, icon?, component, description?, permission? }]`).
 * Enforces safe page slugs, same-origin relative component URLs, and strict permission types at config time.
 *
 * @param {any[]} rawPages
 * @returns {Array<{
 *   id: string,
 *   label: string,
 *   icon: string,
 *   description: string,
 *   component: string,
 *   permission: boolean | ((ctx: any) => boolean | Promise<boolean>) | null,
 * }>}
 */
export function normalizeAdminPages(rawPages) {
  if (!Array.isArray(rawPages)) return [];
  /** @type {Array<any>} */
  const pages = [];
  /** @type {Set<string>} */
  const seen = new Set();

  for (const raw of rawPages) {
    if (!raw || typeof raw !== 'object') continue;
    assertNoPrototypePollution(raw, 'AdminModule pages');
    const id = assertSafeSlug(String(raw.id), 'page id');
    if (seen.has(id)) {
      throw new AdminSecurityError(`Duplicate admin page id "${id}".`, 'ADMIN_DUPLICATE_PAGE');
    }
    seen.add(id);
    const component = assertSafeComponentUrl(raw.component, `pages["${id}"].component`);
    if (
      raw.permission !== undefined &&
      typeof raw.permission !== 'boolean' &&
      typeof raw.permission !== 'function'
    ) {
      throw new AdminSecurityError(
        `Invalid permission on admin page "${id}": expected a boolean or function.`,
        'ADMIN_INVALID_PAGE_PERMISSION'
      );
    }
    pages.push({
      id,
      label: String(raw.label || humanizeLabel(id)),
      icon: raw.icon ? String(raw.icon) : 'layout',
      description: raw.description ? String(raw.description) : '',
      component,
      permission: raw.permission === undefined ? null : raw.permission,
    });
  }
  return pages;
}

const CSV_FORMULA_PREFIX_RE =
  /^(?:[=+\-@\t\r\n]|[\s\x00-\x1f\x7f\u00a0\u2000-\u200f\u202a-\u202e\u2060-\u2069\ufeff]+[=+\-@\t\r\n])/;

/**
 * Safely encode a single CSV cell per RFC 4180 with OWASP CWE-1236 formula-injection defense.
 * Neutralizes any string cell starting with `=`, `+`, `-`, `@`, `\t`, `\r`, or `\n` (including
 * leading whitespace, C0/DEL control, zero-width, or BiDi format characters before a trigger)
 * by prepending a single quote `'`.
 * Pure finite numeric values (`typeof value === 'number' | 'bigint'`) are preserved as numbers.
 *
 * @param {any} value
 * @returns {string}
 */
export function escapeCsvCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  let str;
  if (value instanceof Date) {
    str = Number.isNaN(value.getTime()) ? '' : value.toISOString();
  } else if (typeof value === 'object') {
    try {
      str = JSON.stringify(serializeJsonValue(value));
    } catch {
      str = '';
    }
  } else {
    str = String(value);
  }
  if (CSV_FORMULA_PREFIX_RE.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Serialize sanitized visible records for an Admin resource into RFC 4180 UTF-8 CSV
 * strictly using `resource.visibleColumns` (never exporting `hiddenFields`) with
 * OWASP CWE-1236 formula-injection neutralization on every header and cell.
 *
 * @param {any} resource
 * @param {Array<Record<string, any>>} records
 * @returns {string}
 */
export function serializeRecordsToCsv(resource, records) {
  const columns = (resource?.visibleColumns || []).filter(
    (colDef) =>
      !resource.hiddenFields?.has(colDef.propertyName) &&
      !resource.hiddenColumnNames?.has(colDef.columnName)
  );
  const headerLine = columns.map((c) => escapeCsvCell(c.propertyName)).join(',');
  const lines = [headerLine];
  for (const row of records || []) {
    const safeRow = sanitizeRecordForResponse(resource, row) || {};
    const cells = columns.map((c) =>
      escapeCsvCell(Object.prototype.hasOwnProperty.call(safeRow, c.propertyName) ? safeRow[c.propertyName] : '')
    );
    lines.push(cells.join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}
