// @ts-check
/**
 * Core `@nulweld/admin` runtime service (`AdminService`):
 * - Explicit resource registry (unlisted entities strictly unreachable -> 404)
 * - Server-side SQL projection excluding `hiddenFields`
 * - Server-side `readOnlyFields` & `hiddenFields` stripping before validation/mutation
 * - Per-resource RBAC (`canView`, `canCreate`, `canEdit`, `canDelete`, `canRestore`) & action RBAC
 * - Search, allowlisted sorting, column filtering, pagination, soft-delete trash & restore
 * - Lifecycle hooks (`before*`/`after*`) and structured `onAudit` dispatch
 * Zero external dependencies.
 */

import { DataSource, and, eq, inList, isNotNull, isNull, or, sql } from '../orm/index.js';
import {
  BadRequestException,
  ConflictException,
  DATA_SOURCE_TOKEN,
  ForbiddenException,
  HttpException,
  InternalServerErrorException,
  Logger,
  ModuleRef,
  NotFoundException,
  assertNoPrototypePollution,
  createToken,
  inject,
  safeJsonParse,
  validateWithSchema,
} from '../server/index.js';
import {
  AdminSecurityError,
  assertAdminAuthConfig,
  assertAdminMutationCsrf,
  assertQuerySafe,
  assertRequestPathSafe,
  assertSafeAdminKey,
  assertSafeRouteSegment,
  isProductionEnv,
  normalizeAdminMountPath,
  resolveEffectiveBasePath,
  sanitizeAndStripInput,
  sanitizeUserSummary,
} from './security.js';
import {
  coercePrimaryKey,
  humanizeLabel,
  inferFieldWidget,
  normalizeAdminPages,
  normalizeAdminResource,
  sanitizeActionResult,
  sanitizeRecordForResponse,
  serializeJsonValue,
  serializeRecordsToCsv,
  validateTypedColumnSyntax,
} from './resource.js';

export const ADMIN_OPTIONS = createToken('ADMIN_OPTIONS');

const RESERVED_LIST_QUERY_KEYS = Object.freeze(
  new Set([
    'page',
    'pageSize',
    'limit',
    'search',
    'q',
    'sortBy',
    'sortDir',
    'withDeleted',
    'onlyDeleted',
    'filters',
  ])
);

/**
 * Parse a query boolean flag (`'true'`, `'1'`, `true`).
 * @param {any} value
 * @returns {boolean}
 */
function parseQueryBool(value) {
  if (value === true) return true;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    return lower === 'true' || lower === '1';
  }
  return false;
}

/**
 * Strictly parse an optional JSON body boolean flag (`true`/`false`, `'true'`/`'false'`, `'1'`/`'0'`),
 * rejecting invalid non-boolean values with `400 BadRequestException`.
 * @param {any} value
 * @param {string} fieldName
 * @returns {boolean}
 */
function parseStrictBoolFlag(value, fieldName) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  throw new BadRequestException(`Invalid boolean value for "${fieldName}".`);
}

const MAX_FILTER_ARRAY_ITEMS = 200;
const MAX_FILTER_KEYS = 50;
const MAX_SEARCH_LENGTH = 200;

/**
 * Create an isolated deep clone of a sanitized JSON-safe record snapshot so lifecycle hooks
 * or audit callbacks cannot mutate audit entries or HTTP response bodies.
 * @template T
 * @param {T} snapshot
 * @returns {T}
 */
function cloneSnapshot(snapshot) {
  if (typeof snapshot === 'function' || typeof snapshot === 'symbol') {
    return /** @type {any} */ (null);
  }
  if (snapshot === null || snapshot === undefined || typeof snapshot !== 'object') {
    return snapshot;
  }
  try {
    return structuredClone(snapshot);
  } catch {
    return serializeJsonValue(snapshot);
  }
}

/**
 * Coerce a single filter value to match a column's ORM kind.
 * Strictly rejects non-primitive objects/functions/symbols and malformed typed scalars with `400 BadRequestException`.
 * @param {any} colDef
 * @param {any} rawValue
 * @returns {any}
 */
function coerceFilterScalar(colDef, rawValue) {
  if (rawValue === null || rawValue === '__null__') return null;
  if (
    typeof rawValue === 'object' ||
    typeof rawValue === 'function' ||
    typeof rawValue === 'symbol'
  ) {
    throw new BadRequestException(
      `Invalid filter value for "${colDef.propertyName}": expected a scalar value.`
    );
  }
  const str = typeof rawValue === 'string' ? rawValue : String(rawValue);
  switch (colDef.kind) {
    case 'boolean': {
      const lower = str.trim().toLowerCase();
      if (lower === 'true' || lower === '1') return true;
      if (lower === 'false' || lower === '0') return false;
      throw new BadRequestException(`Invalid boolean filter value "${str}" for "${colDef.propertyName}"`);
    }
    case 'int': {
      const trimmed = str.trim();
      if (!trimmed) {
        throw new BadRequestException(`Invalid integer filter value "${str}" for "${colDef.propertyName}"`);
      }
      const n = Number(trimmed);
      if (!Number.isSafeInteger(n)) {
        throw new BadRequestException(`Invalid integer filter value "${str}" for "${colDef.propertyName}"`);
      }
      return n;
    }
    case 'float': {
      const trimmed = str.trim();
      if (!trimmed) {
        throw new BadRequestException(`Invalid numeric filter value "${str}" for "${colDef.propertyName}"`);
      }
      const n = Number(trimmed);
      if (!Number.isFinite(n)) {
        throw new BadRequestException(`Invalid numeric filter value "${str}" for "${colDef.propertyName}"`);
      }
      return n;
    }
    case 'bigint': {
      const trimmed = str.trim();
      if (!trimmed) {
        throw new BadRequestException(`Invalid bigint filter value "${str}" for "${colDef.propertyName}"`);
      }
      try {
        return BigInt(trimmed);
      } catch {
        throw new BadRequestException(`Invalid bigint filter value "${str}" for "${colDef.propertyName}"`);
      }
    }
    case 'uuid':
    case 'decimal':
    case 'date':
    case 'datetime':
    case 'timestamp':
      return validateTypedColumnSyntax(colDef.kind, str, `filter value for "${colDef.propertyName}"`);
    default:
      return str;
  }
}

/**
 * Map database constraint violations (`UNIQUE`, `FOREIGN KEY`, `NOT NULL`, `CHECK`)
 * into clean RFC 9457 `409 Conflict` / `400 Bad Request` exceptions without leaking raw SQL.
 * Preserves existing `HttpException`, `OptimisticLockError`, `SchemaValidationError`, and `EntityNotFoundError`.
 *
 * @param {unknown} err
 * @param {any} resource
 * @returns {never}
 */
function rethrowMappedDatabaseError(err, resource) {
  if (err instanceof HttpException) {
    throw err;
  }
  if (err && typeof err === 'object') {
    const anyErr = /** @type {any} */ (err);
    if (
      anyErr.name === 'OptimisticLockError' ||
      anyErr.name === 'SchemaValidationError' ||
      anyErr.name === 'EntityNotFoundError'
    ) {
      throw err;
    }

    const codes = [
      anyErr.code,
      anyErr.errcode,
      anyErr.errno,
      anyErr.cause?.code,
      anyErr.cause?.errcode,
      anyErr.cause?.errno,
    ]
      .filter((c) => c !== undefined && c !== null)
      .map((c) => String(c).toUpperCase());

    const combinedMsg = [anyErr.message, anyErr.cause?.message]
      .filter((m) => typeof m === 'string')
      .join(' ');

    const isUnique =
      codes.some((c) => c === '23505' || c === 'SQLITE_CONSTRAINT_UNIQUE' || c === 'SQLITE_CONSTRAINT_PRIMARYKEY' || c === 'ER_DUP_ENTRY' || c === '1062') ||
      /\b(?:UNIQUE|PRIMARY KEY)\s+constraint\s+failed\b/i.test(combinedMsg) ||
      /\bduplicate\s+key\s+value\s+violates\s+unique\s+constraint\b/i.test(combinedMsg) ||
      /\bDuplicate\s+entry\b/i.test(combinedMsg);

    if (isUnique) {
      throw new ConflictException(`A conflicting record already exists in "${resource.slug}".`, {
        title: 'Unique Constraint Conflict',
        type: 'https://nulweld.dev/errors/conflict',
        cause: err,
      });
    }

    const isForeignKey =
      codes.some((c) => c === '23503' || c === 'SQLITE_CONSTRAINT_FOREIGNKEY' || c === 'ER_NO_REFERENCED_ROW' || c === 'ER_NO_REFERENCED_ROW_2' || c === 'ER_ROW_IS_REFERENCED' || c === 'ER_ROW_IS_REFERENCED_2' || c === '1451' || c === '1452') ||
      /\bFOREIGN\s+KEY\s+constraint\s+failed\b/i.test(combinedMsg) ||
      /\bviolates\s+foreign\s+key\s+constraint\b/i.test(combinedMsg) ||
      /\bforeign\s+key\s+constraint\s+fails\b/i.test(combinedMsg);

    if (isForeignKey) {
      throw new ConflictException(`Operation violates a foreign-key constraint on "${resource.slug}".`, {
        title: 'Foreign Key Conflict',
        type: 'https://nulweld.dev/errors/conflict',
        cause: err,
      });
    }

    const isConstraint =
      codes.some((c) => c === '23502' || c === '23514' || c === '22P02' || c === '22007' || c === '22003' || c === 'SQLITE_CONSTRAINT_NOTNULL' || c === 'SQLITE_CONSTRAINT_CHECK') ||
      /\b(?:NOT NULL|CHECK)\s+constraint\s+failed\b/i.test(combinedMsg) ||
      /\binvalid\s+input\s+syntax\s+for\s+type\b/i.test(combinedMsg);

    if (isConstraint) {
      throw new BadRequestException(`Database constraint validation failed on "${resource.slug}".`, {
        title: 'Constraint Violation',
        cause: err,
      });
    }
  }
  throw err;
}

/**
 * Core injectable Admin Service powering all `@nulweld/admin` REST endpoints and metadata introspection.
 */
export class AdminService {
  /**
   * @param {any} [options]
   * @param {any} [injectedDataSource]
   * @param {any} [moduleRef]
   * @param {any} [logger]
   */
  constructor(options, injectedDataSource, moduleRef, logger) {
    const hasExplicitOptions = options !== undefined;
    const hasExplicitDsArg = arguments.length >= 2;
    this.options = hasExplicitOptions ? options : inject(ADMIN_OPTIONS);
    if (this.options?.dataSource) {
      this._injectedDataSource = this.options.dataSource;
    } else if (hasExplicitDsArg) {
      this._injectedDataSource = injectedDataSource || null;
    } else {
      let ds = null;
      try {
        ds = inject(DATA_SOURCE_TOKEN, { optional: true }) || null;
      } catch {
        ds = null;
      }
      if (!ds) {
        try {
          ds = inject(DataSource, { optional: true }) || null;
        } catch {
          ds = null;
        }
      }
      this._injectedDataSource = ds;
    }
    this._moduleRef =
      arguments.length >= 3
        ? (moduleRef || null)
        : (inject(ModuleRef, { optional: true }) || null);
    this._logger =
      arguments.length >= 4
        ? (logger || null)
        : (inject(Logger, { optional: true }) || null);

    this.basePath = normalizeAdminMountPath(this.options?.path);
    this.title = String(this.options.title || 'Nulweld Admin');
    const configuredMaxPageSize = Math.max(1, Math.min(500, Number(this.options.maxPageSize) || 100));
    const configuredDefaultPageSize = Math.max(1, Math.min(200, Number(this.options.defaultPageSize) || 25));
    this.maxPageSize = this.options.maxPageSize !== undefined
      ? configuredMaxPageSize
      : Math.max(configuredDefaultPageSize, configuredMaxPageSize);
    this.defaultPageSize = Math.min(configuredDefaultPageSize, this.maxPageSize);
    this.maxPage = Math.max(1, Math.min(1_000_000, Number(this.options.maxPage) || 100_000));
    this.maxBulkIds = Math.max(1, Math.min(10_000, Number(this.options.maxBulkIds) || 100));
    this.maxExportRows = Math.max(1, Math.min(10_000, Number(this.options.maxExportRows) || 1_000));
    this.onAudit = typeof this.options.onAudit === 'function' ? this.options.onAudit : null;

    /** @type {Array<any>} */
    this.resources = [];
    /** @type {Map<string, any>} */
    this.resourcesBySlug = new Map();
    /** @type {Map<string, Array<any>>} */
    this.resourcesByTable = new Map();
    /** @type {Map<string, Array<any>>} */
    this.resourcesByEntityName = new Map();

    const rawResources = Array.isArray(this.options.resources) ? this.options.resources : [];
    for (const rawRes of rawResources) {
      const normalized = normalizeAdminResource(rawRes);
      if (this.resourcesBySlug.has(normalized.slug)) {
        throw new AdminSecurityError(
          `Duplicate admin resource slug "${normalized.slug}". Specify a unique \`slug\` in defineAdminResource().`,
          'ADMIN_DUPLICATE_RESOURCE'
        );
      }
      this.resources.push(normalized);
      this.resourcesBySlug.set(normalized.slug, normalized);

      const tblKey = this._tableKey(normalized.entityMeta);
      const tblList = this.resourcesByTable.get(tblKey) || [];
      tblList.push(normalized);
      this.resourcesByTable.set(tblKey, tblList);

      const nameList = this.resourcesByEntityName.get(normalized.name) || [];
      nameList.push(normalized);
      this.resourcesByEntityName.set(normalized.name, nameList);
    }

    this.pages = normalizeAdminPages(this.options.pages || []);
  }

  /**
   * Build the schema-qualified table key (`${schema || ''}.${table}`) used to index resources
   * without multi-schema collisions.
   * @param {any} entityMeta
   * @returns {string}
   */
  _tableKey(entityMeta) {
    return `${entityMeta?.schema || ''}.${entityMeta?.table || ''}`;
  }

  /**
   * Resolve candidate registered Admin resources matching `targetMeta` (checking schema-qualified
   * table first, then entity name within the same schema) and select the first candidate permitted
   * by `canView` for `ctx`.
   * @param {any} targetMeta
   * @param {any} ctx
   * @returns {Promise<any | null>}
   */
  async _resolveViewableTargetResource(targetMeta, ctx) {
    if (!targetMeta) return null;
    /** @type {Array<any>} */
    const candidates = [];
    /** @type {Set<any>} */
    const seen = new Set();

    const byTable = this.resourcesByTable.get(this._tableKey(targetMeta));
    if (Array.isArray(byTable)) {
      for (const res of byTable) {
        if (!seen.has(res)) {
          seen.add(res);
          candidates.push(res);
        }
      }
    }

    const targetSchema = targetMeta.schema || '';
    const byName = this.resourcesByEntityName.get(targetMeta.name);
    if (Array.isArray(byName)) {
      for (const res of byName) {
        const resSchema = res.entityMeta?.schema || '';
        if (resSchema !== targetSchema) continue;
        if (targetMeta.table && res.table && res.table !== targetMeta.table) continue;
        if (!seen.has(res)) {
          seen.add(res);
          candidates.push(res);
        }
      }
    }

    for (const candidate of candidates) {
      if (await this.evaluatePermission(candidate, 'canView', ctx)) {
        return candidate;
      }
    }
    return null;
  }

  /**
   * Lifecycle guard: re-verify mandatory auth config during module initialization
   * (prevents NODE_ENV toggling between `forRoot()` and `createServer()`).
   */
  onModuleInit() {
    assertAdminAuthConfig(this.options);
    if (!this.options.authGuard && this.options.allowUnauthenticatedDevOnly && this._logger) {
      this._logger.warn(
        '@nulweld/admin running with allowUnauthenticatedDevOnly: true (development mode only — NEVER deploy without authGuard).'
      );
    }
  }

  /**
   * Per-request production guard: strictly refuse unauthenticated dev-only mode if `NODE_ENV`
   * transitions to `'production'` or `'prod'` after initialization.
   */
  _assertRuntimeAuthSafe() {
    if (isProductionEnv() && !this.options.authGuard) {
      throw new ForbiddenException(
        '@nulweld/admin security violation: unauthenticated dev-only mode is forbidden in production.'
      );
    }
  }

  /**
   * Enforce Admin CSRF & JSON media-type protection with configured proxy/origin options.
   * @param {any} ctx
   */
  _assertCsrf(ctx) {
    assertAdminMutationCsrf(ctx, {
      allowedOrigins: this.options.allowedOrigins,
      trustProxy: Boolean(this.options.trustProxy),
    });
  }

  /**
   * Resolve the active `@nulweld/orm` DataSource.
   * @returns {any}
   */
  getDataSource() {
    const ds =
      this.options.dataSource ||
      this._injectedDataSource ||
      this._moduleRef?.get(DATA_SOURCE_TOKEN, { strict: false, optional: true }) ||
      this._moduleRef?.get(DataSource, { strict: false, optional: true }) ||
      null;
    if (!ds) {
      throw new InternalServerErrorException(
        'AdminModule requires a configured @nulweld/orm DataSource. Import OrmModule.forRoot(...) or pass `dataSource` to AdminModule.forRoot(...).'
      );
    }
    return ds;
  }

  /**
   * Look up a registered Admin resource strictly from the explicit opt-in registry.
   * Unregistered slugs ALWAYS return 404 Not Found.
   * @param {string} rawSlug
   */
  getResourceOrFail(rawSlug) {
    const slug = assertSafeRouteSegment(rawSlug, 'resource slug');
    const resource = this.resourcesBySlug.get(slug);
    if (!resource) {
      throw new NotFoundException(`Admin resource "${slug}" is not registered.`);
    }
    return resource;
  }

  /**
   * Evaluate a per-resource permission hook (`canView`, `canCreate`, `canEdit`, `canDelete`, `canRestore`).
   * - If a resource does NOT configure a `permissions` object at all (e.g., bare entity governed solely by `authGuard`),
   *   all permissions default to `true`.
   * - Once a resource configures ANY entry in `permissions`, omitted keys fail CLOSED (`false`),
   *   except `canRestore` which sensibly inherits `canEdit` (or `canDelete` if `canEdit` is omitted).
   * @param {any} resource
   * @param {'canView' | 'canCreate' | 'canEdit' | 'canDelete' | 'canRestore'} permKey
   * @param {any} ctx
   * @returns {Promise<boolean>}
   */
  async evaluatePermission(resource, permKey, ctx) {
    const perms = resource.permissions || {};
    const hasConfig = Boolean(resource.hasPermissionsConfig || Object.keys(perms).length > 0);
    const check = Object.prototype.hasOwnProperty.call(perms, permKey) ? perms[permKey] : undefined;

    if (check === undefined) {
      if (!hasConfig) return true;
      if (permKey === 'canRestore') {
        if (Object.prototype.hasOwnProperty.call(perms, 'canEdit') && perms.canEdit !== undefined) {
          return this.evaluatePermission(resource, 'canEdit', ctx);
        }
        if (Object.prototype.hasOwnProperty.call(perms, 'canDelete') && perms.canDelete !== undefined) {
          return this.evaluatePermission(resource, 'canDelete', ctx);
        }
      }
      return false;
    }
    if (typeof check === 'boolean') return check;
    if (typeof check === 'function') {
      return Boolean(await check(ctx));
    }
    return false;
  }

  /**
   * Assert a per-resource permission or throw `403 Forbidden`.
   * @param {any} resource
   * @param {'canView' | 'canCreate' | 'canEdit' | 'canDelete' | 'canRestore'} permKey
   * @param {any} ctx
   */
  async assertPermission(resource, permKey, ctx) {
    const allowed = await this.evaluatePermission(resource, permKey, ctx);
    if (!allowed) {
      throw new ForbiddenException(`Permission denied (${permKey}) for admin resource "${resource.slug}".`);
    }
  }

  /**
   * Evaluate permission for a custom action:
   * - Requires `canView` on the resource so unviewable records cannot be accessed via custom actions.
   * - Uses `action.permission` if provided, else falls back to `canEdit`.
   * - Fails closed on unexpected runtime permission types.
   * @param {any} resource
   * @param {any} action
   * @param {any} ctx
   * @returns {Promise<boolean>}
   */
  async evaluateActionPermission(resource, action, ctx) {
    const canView = await this.evaluatePermission(resource, 'canView', ctx);
    if (!canView) return false;
    if (action.permission === null || action.permission === undefined) {
      return this.evaluatePermission(resource, 'canEdit', ctx);
    }
    if (typeof action.permission === 'boolean') {
      return action.permission;
    }
    if (typeof action.permission === 'function') {
      return Boolean(await action.permission(ctx));
    }
    return false;
  }

  /**
   * Emit a structured audit entry via `onAudit` if configured.
   * @param {{
   *   ctx: any,
   *   resource: any,
   *   action: string,
   *   recordId: any,
   *   before: any,
   *   after: any,
   *   soft?: boolean,
   * }} details
   */
  async _emitAudit(details) {
    if (!this.onAudit) return;
    /** @type {Record<string, any>} */
    const entry = {
      actor: sanitizeUserSummary(details.ctx?.user),
      resource: details.resource.slug,
      entity: details.resource.name,
      action: details.action,
      recordId: serializeJsonValue(details.recordId),
      before: details.before,
      after: details.after,
      timestamp: new Date().toISOString(),
      requestId: details.ctx?.requestId || null,
    };
    if (details.soft !== undefined) {
      entry.soft = Boolean(details.soft);
    }
    await this.onAudit(entry);
  }

  /**
   * Resolve safe batched relation labels (`{ [fkProp]: { [fkVal]: { id, label, slug, relation } } }`)
   * ONLY for target entities that are explicitly registered in `resources` AND permitted by `canView`.
   * Selects ONLY `[targetRefProp, targetDisplayField]` — NEVER touches target `hiddenFields` or unregistered tables!
   *
   * @param {any} resource
   * @param {Array<Record<string, any>>} records
   * @param {any} ctx
   * @returns {Promise<Record<string, Record<string, { id: any, label: string, slug: string, relation: string }>>>}
   */
  async _resolveRelationLabels(resource, records, ctx) {
    /** @type {Record<string, Record<string, { id: any, label: string, slug: string, relation: string }>>} */
    const labelMap = Object.create(null);
    if (!Array.isArray(records) || records.length === 0) return labelMap;

    const ds = this.getDataSource();
    const rels = resource.entityMeta.relations || {};

    for (const rel of Object.values(rels)) {
      if (!(rel.kind === 'manyToOne' || (rel.kind === 'oneToOne' && rel.isOwning))) continue;
      if (!rel.foreignKey) continue;

      let resolved = null;
      try {
        resolved = resource.entityMeta.resolveRelation(rel.propertyName);
      } catch {
        continue;
      }
      if (!resolved || !resolved.fkCol || !resolved.targetMeta) continue;
      const fkProp = resolved.fkCol.propertyName;
      if (
        resource.hiddenFields.has(fkProp) ||
        (resolved.fkCol.columnName && resource.hiddenColumnNames.has(resolved.fkCol.columnName))
      ) {
        continue;
      }

      // Only resolve labels for target entities explicitly registered in Admin resources and permitted by `canView`
      const targetResource = await this._resolveViewableTargetResource(resolved.targetMeta, ctx);
      if (!targetResource) continue;

      const targetRefCol = resolved.targetPk || targetResource.pkCol;
      const targetRefProp = targetRefCol.propertyName;
      if (
        targetResource.hiddenFields.has(targetRefProp) ||
        (targetRefCol.columnName && targetResource.hiddenColumnNames.has(targetRefCol.columnName))
      ) {
        continue;
      }

      const fkValues = [
        ...new Set(
          records
            .map((r) => r[fkProp])
            .filter((v) => v !== null && v !== undefined && v !== '')
        ),
      ];
      if (fkValues.length === 0) continue;

      const targetDisplayProp = targetResource.displayField;
      const selectProps = [...new Set([targetRefProp, targetDisplayProp])];

      const targetRepo = ds.getRepository(targetResource.entity);
      const targetRows = await targetRepo.find({
        select: selectProps,
        where: { [targetRefProp]: inList(fkValues) },
        withDeleted: !targetResource.deletedAtHidden,
      });

      /** @type {Record<string, { id: any, label: string, slug: string, relation: string }>} */
      const byFk = Object.create(null);
      for (const tRow of targetRows) {
        const refVal = serializeJsonValue(tRow[targetRefProp]);
        const displayVal = tRow[targetDisplayProp];
        byFk[String(refVal)] = {
          id: refVal,
          label: displayVal !== null && displayVal !== undefined ? String(displayVal) : String(refVal),
          slug: targetResource.slug,
          relation: rel.propertyName,
        };
      }
      labelMap[fkProp] = byFk;
    }

    return labelMap;
  }

  /**
   * Build `GET <path>/api/meta` payload for the authenticated actor.
   * Excludes ALL `hiddenFields` completely and reflects evaluated RBAC permissions.
   * @param {any} ctx
   */
  async getMeta(ctx) {
    this._assertRuntimeAuthSafe();
    assertRequestPathSafe(ctx);
    assertQuerySafe(ctx);

    const serializedResources = [];
    for (const resource of this.resources) {
      const canView = await this.evaluatePermission(resource, 'canView', ctx);
      // Omit unviewable resources completely to prevent leaking tables, columns, relations, actions, and component URLs
      if (!canView) {
        continue;
      }

      const publicSoftDelete = Boolean(resource.softDelete && !resource.deletedAtHidden);
      const [canCreate, canEdit, canDelete, canRestore] = await Promise.all([
        this.evaluatePermission(resource, 'canCreate', ctx),
        this.evaluatePermission(resource, 'canEdit', ctx),
        this.evaluatePermission(resource, 'canDelete', ctx),
        publicSoftDelete ? this.evaluatePermission(resource, 'canRestore', ctx) : Promise.resolve(false),
      ]);

      // Evaluate action permissions (omit unauthorized actions from UI metadata)
      const allowedActions = [];
      for (const act of resource.actions) {
        if (await this.evaluateActionPermission(resource, act, ctx)) {
          allowedActions.push({
            id: act.id,
            label: act.label,
            scope: act.scope,
            icon: act.icon || null,
            variant: act.variant,
            confirm: act.confirm,
            allowDeleted: Boolean(act.allowDeleted && publicSoftDelete),
          });
        }
      }

      // Build safe relation descriptors (only linking to registered Admin target slugs the actor can view)
      const relations = [];
      /** @type {Map<string, any>} */
      const relationByFk = new Map();
      for (const rel of Object.values(resource.entityMeta.relations || {})) {
        let resolved = null;
        try {
          resolved = resource.entityMeta.resolveRelation(rel.propertyName);
        } catch {
          resolved = null;
        }
        const fkProp = resolved?.fkCol?.propertyName || rel.foreignKey || null;
        const fkColName = resolved?.fkCol?.columnName || null;
        if (
          (fkProp && (resource.hiddenFields.has(fkProp) || resource.hiddenColumnNames.has(fkProp))) ||
          (fkColName && resource.hiddenColumnNames.has(fkColName))
        ) {
          continue;
        }

        const targetMeta = resolved?.targetMeta || null;
        const targetRes = targetMeta
          ? await this._resolveViewableTargetResource(targetMeta, ctx)
          : null;
        const targetCanView = Boolean(targetRes);

        const isOwningFk = Boolean(fkProp && (rel.kind === 'manyToOne' || (rel.kind === 'oneToOne' && rel.isOwning)));
        // Omit non-owning relations targeting unregistered or unauthorized entities to avoid leaking relation metadata
        if (!isOwningFk && !targetCanView) {
          continue;
        }

        let targetRefProp = null;
        let canLinkTarget = Boolean(targetRes && targetCanView);
        if (isOwningFk && targetRes && targetCanView) {
          const targetRefCol = resolved?.targetPk || targetRes.pkCol;
          const refProp = targetRefCol?.propertyName || targetRes.pkCol.propertyName;
          const isTargetRefHidden =
            targetRes.hiddenFields.has(refProp) ||
            Boolean(targetRefCol?.columnName && targetRes.hiddenColumnNames.has(targetRefCol.columnName));
          if (isTargetRefHidden) {
            canLinkTarget = false;
          } else {
            targetRefProp = refProp;
          }
        }

        const relDescriptor = {
          name: rel.propertyName,
          kind: rel.kind,
          foreignKey: fkProp,
          isOwning: Boolean(rel.isOwning),
          targetName: canLinkTarget ? targetRes.name : null,
          targetSlug: canLinkTarget ? targetRes.slug : null,
          targetLabel: canLinkTarget ? targetRes.label : null,
          targetDisplayField: canLinkTarget ? targetRes.displayField : null,
          targetReferencedColumn: canLinkTarget ? targetRefProp : null,
        };
        relations.push(relDescriptor);
        if (isOwningFk) {
          relationByFk.set(fkProp, relDescriptor);
        }
      }

      // Build visible column descriptors (hiddenFields are 100% excluded!)
      const columns = resource.visibleColumns.map((colDef) => {
        const prop = colDef.propertyName;
        const fieldCfg = resource.fields[prop] || null;
        const isReadOnly = resource.readOnlyFields.has(prop);
        const relInfo = relationByFk.get(prop) || null;
        const hasRelationPicker = Boolean(relInfo && relInfo.targetSlug);
        const widget = inferFieldWidget(colDef, isReadOnly, hasRelationPicker, fieldCfg);

        return {
          name: prop,
          propertyName: prop,
          label: fieldCfg?.label || humanizeLabel(prop),
          kind: colDef.kind,
          primary: colDef.primary,
          autoIncrement: colDef.autoIncrement,
          generated: colDef.generated || null,
          nullable: colDef.nullable,
          unique: colDef.unique,
          hasDefault: colDef.hasDefault,
          defaultValue: typeof colDef.defaultValue === 'function' ? undefined : serializeJsonValue(colDef.defaultValue),
          readOnly: isReadOnly,
          sortable: resource.sortableColumnSet.has(prop),
          filterable: resource.filterableColumnSet.has(prop),
          searchable: resource.searchableFields.includes(prop),
          isCreatedAt: colDef.isCreatedAt,
          isUpdatedAt: colDef.isUpdatedAt,
          isDeletedAt: colDef.isDeletedAt,
          isVersion: colDef.isVersion,
          isForeignKey: colDef.isForeignKey,
          relation: relInfo,
          enumValues: Array.isArray(colDef.enumValues) ? colDef.enumValues : null,
          length: colDef.length ?? null,
          precision: colDef.precision ?? null,
          scale: colDef.scale ?? null,
          widget,
          options: fieldCfg?.options || (Array.isArray(colDef.enumValues) ? colDef.enumValues.map((v) => ({ label: String(v), value: v })) : null),
          placeholder: fieldCfg?.placeholder || null,
          helpText: fieldCfg?.helpText || null,
          cellComponent: fieldCfg?.cellComponent || null,
          inputComponent: fieldCfg?.inputComponent || null,
        };
      });

      serializedResources.push({
        slug: resource.slug,
        name: resource.name,
        table: resource.table,
        label: resource.label,
        singularLabel: resource.singularLabel,
        icon: resource.icon,
        description: resource.description,
        primaryKey: resource.pkCol.propertyName,
        displayField: resource.displayField,
        softDelete: publicSoftDelete,
        deletedAtField: resource.deletedAtCol && !resource.deletedAtHidden ? resource.deletedAtCol.propertyName : null,
        versioned: Boolean(resource.versioned && !resource.versionHidden),
        listColumns: [...resource.listColumns],
        searchableFields: [...resource.searchableFields],
        readOnlyFields: [...resource.visibleReadOnlyFields],
        defaultSort: resource.defaultSort,
        columns,
        relations,
        fields: resource.fields,
        schema: {
          create: resource.createSchema.describeSchema(),
          update: resource.updateSchema.describeSchema(),
        },
        permissions: {
          canView,
          canCreate,
          canEdit,
          canDelete,
          canRestore,
        },
        actions: allowedActions,
      });
    }

    const allowedPages = [];
    for (const page of this.pages) {
      if (page.permission !== null && page.permission !== undefined) {
        let ok = false;
        if (typeof page.permission === 'boolean') {
          ok = page.permission;
        } else if (typeof page.permission === 'function') {
          ok = Boolean(await page.permission(ctx));
        } else {
          ok = false;
        }
        if (!ok) continue;
      }
      allowedPages.push({
        id: page.id,
        label: page.label,
        icon: page.icon,
        description: page.description,
        component: page.component,
      });
    }

    return {
      title: this.title,
      basePath: resolveEffectiveBasePath(ctx, this.basePath, '/api/meta'),
      defaultPageSize: this.defaultPageSize,
      maxPageSize: this.maxPageSize,
      user: sanitizeUserSummary(ctx.user),
      resources: serializedResources,
      pages: allowedPages,
    };
  }

  /**
   * Parse and validate shared query options (sorting, soft-delete flags, filters, LIKE-escaped search)
   * for both `list()` and `exportRecords()` so hidden-field allowlisting, HPP rejection, and
   * anti-enumeration errors stay 100% consistent.
   *
   * @param {any} resource
   * @param {Record<string, any>} query
   * @param {any} ds
   * @param {{ extraReservedKeys?: Set<string>, extraSingleValueKeys?: string[] }} [opts]
   */
  _buildQueryCriteria(resource, query, ds, opts = {}) {
    const extraReservedKeys = opts.extraReservedKeys || null;
    const singleValueKeys = [
      'page',
      'pageSize',
      'limit',
      'sortBy',
      'sortDir',
      'filters',
      'search',
      'q',
      'onlyDeleted',
      'withDeleted',
      ...(opts.extraSingleValueKeys || []),
    ];
    for (const singleKey of singleValueKeys) {
      if (Array.isArray(query[singleKey])) {
        throw new BadRequestException(`Query parameter "${singleKey}" must not be repeated.`);
      }
    }

    // Sorting (strictly allowlisted to sortable visible columns — uniform error prevents hidden-field enumeration)
    let sortBy = resource.defaultSort.field;
    let sortDir = resource.defaultSort.dir;
    if (query.sortBy !== undefined && String(query.sortBy).trim() !== '') {
      const candidate = assertSafeAdminKey(String(query.sortBy).trim(), 'sortBy');
      const isHidden = resource.hiddenFields.has(candidate) || resource.hiddenColumnNames.has(candidate);
      const colDef = isHidden ? null : resource.entityMeta.getColumn(candidate);
      if (
        isHidden ||
        !colDef ||
        !resource.visibleColumnSet.has(colDef.propertyName) ||
        !resource.sortableColumnSet.has(colDef.propertyName)
      ) {
        throw new BadRequestException(`Invalid or non-sortable column "${candidate}" on resource "${resource.slug}".`);
      }
      sortBy = colDef.propertyName;
      sortDir = 'ASC';
    }
    if (query.sortDir !== undefined && String(query.sortDir).trim() !== '') {
      const dir = String(query.sortDir).trim().toUpperCase();
      if (dir !== 'ASC' && dir !== 'DESC') {
        throw new BadRequestException(`Invalid sortDir "${String(query.sortDir)}". Expected "ASC" or "DESC".`);
      }
      sortDir = dir;
    }

    // Trash / soft-delete view (uniformly rejected when soft-delete is absent or deletedAt is hidden)
    const publicSoftDelete = Boolean(resource.softDelete && !resource.deletedAtHidden);
    const reqOnlyDeleted = parseQueryBool(query.onlyDeleted);
    const reqWithDeleted = parseQueryBool(query.withDeleted);
    if ((reqOnlyDeleted || reqWithDeleted) && !publicSoftDelete) {
      throw new BadRequestException(`Soft-delete filtering is not available on resource "${resource.slug}".`);
    }
    const onlyDeleted = publicSoftDelete && reqOnlyDeleted;
    const withDeleted = publicSoftDelete && (onlyDeleted || reqWithDeleted);

    // Build WHERE conditions (column filters + onlyDeleted + search across searchableFields)
    /** @type {any[]} */
    const whereParts = [];
    let forceEmptyResult = false;

    if (onlyDeleted && resource.deletedAtCol) {
      whereParts.push({ [resource.deletedAtCol.propertyName]: isNotNull() });
    }

    // Collect column filters from `filters=<JSON>`, `filter[col]=val`, `filter.col=val`, and direct query params
    // All non-reserved direct params are routed through the exact same validation loop to prevent hidden-field enumeration.
    /** @type {Map<string, any>} */
    const rawFilters = new Map();

    if (query.filters !== undefined) {
      if (typeof query.filters !== 'string') {
        throw new BadRequestException('Query parameter "filters" must be a JSON object string.');
      }
      if (query.filters.trim() !== '') {
        const parsedFilters = safeJsonParse(query.filters, 'filters query parameter');
        if (!parsedFilters || typeof parsedFilters !== 'object' || Array.isArray(parsedFilters)) {
          throw new BadRequestException('Query parameter "filters" must be a JSON object.');
        }
        for (const [k, v] of Object.entries(parsedFilters)) {
          assertSafeAdminKey(k, 'filters');
          rawFilters.set(k, v);
          if (rawFilters.size > MAX_FILTER_KEYS) {
            throw new BadRequestException(`Too many filter keys (maximum ${MAX_FILTER_KEYS}).`);
          }
        }
      }
    }

    for (const [qKey, qVal] of Object.entries(query)) {
      if (RESERVED_LIST_QUERY_KEYS.has(qKey) || (extraReservedKeys && extraReservedKeys.has(qKey))) continue;
      if (qVal === undefined || qVal === '') continue;

      // Check `filter[col]` or `filter.col`
      const bracketMatch = /^filter\[([^\]]+)\]$/.exec(qKey);
      const dotMatch = /^filter\.(.+)$/.exec(qKey);
      if (bracketMatch || dotMatch) {
        const colKey = assertSafeAdminKey((bracketMatch || dotMatch)[1], 'filter');
        rawFilters.set(colKey, qVal);
      } else {
        const directKey = assertSafeAdminKey(qKey, 'filter');
        rawFilters.set(directKey, qVal);
      }
      if (rawFilters.size > MAX_FILTER_KEYS) {
        throw new BadRequestException(`Too many filter keys (maximum ${MAX_FILTER_KEYS}).`);
      }
    }

    for (const [filterKey, filterVal] of rawFilters.entries()) {
      if (filterVal === undefined || filterVal === '') continue;
      const isHidden = resource.hiddenFields.has(filterKey) || resource.hiddenColumnNames.has(filterKey);
      const colDef = isHidden ? null : resource.entityMeta.getColumn(filterKey);
      if (
        isHidden ||
        !colDef ||
        !resource.visibleColumnSet.has(colDef.propertyName) ||
        !resource.filterableColumnSet.has(colDef.propertyName)
      ) {
        throw new BadRequestException(`Invalid or non-filterable column "${filterKey}" on resource "${resource.slug}".`);
      }
      if (Array.isArray(filterVal)) {
        if (filterVal.length > MAX_FILTER_ARRAY_ITEMS) {
          throw new BadRequestException(`Filter array for "${colDef.propertyName}" exceeds maximum length of ${MAX_FILTER_ARRAY_ITEMS}.`);
        }
        if (filterVal.length === 0) {
          forceEmptyResult = true;
          continue;
        }
        const coercedAll = filterVal.map((v) => coerceFilterScalar(colDef, v));
        const hasNull = coercedAll.some((v) => v === null);
        const nonNulls = coercedAll.filter((v) => v !== null);
        if (hasNull && nonNulls.length > 0) {
          whereParts.push(
            or([
              { [colDef.propertyName]: inList(nonNulls) },
              { [colDef.propertyName]: isNull() },
            ])
          );
        } else if (hasNull) {
          whereParts.push({ [colDef.propertyName]: isNull() });
        } else if (nonNulls.length > 0) {
          whereParts.push({ [colDef.propertyName]: inList(nonNulls) });
        } else {
          forceEmptyResult = true;
        }
      } else {
        const coerced = coerceFilterScalar(colDef, filterVal);
        if (coerced === null) {
          whereParts.push({ [colDef.propertyName]: isNull() });
        } else {
          whereParts.push({ [colDef.propertyName]: eq(coerced) });
        }
      }
    }

    // Search across `searchableFields` (strictly visible columns; length-capped and LIKE-wildcard escaped)
    const searchRaw = query.search ?? query.q ?? '';
    if (typeof searchRaw !== 'string') {
      throw new BadRequestException('Search query must be a string.');
    }
    const searchTerm = searchRaw.trim();
    if (searchTerm.length > MAX_SEARCH_LENGTH) {
      throw new BadRequestException(`Search query exceeds maximum length of ${MAX_SEARCH_LENGTH} characters.`);
    }

    if (!forceEmptyResult && searchTerm && resource.searchableFields.length > 0) {
      const dialectName = String(ds.dialect?.name || ds.type || 'sqlite').toLowerCase();
      // Escape LIKE wildcards (`%`, `_`, and escape char `!`) uniformly across SQLite, Postgres, and MySQL
      const escapedSearch = searchTerm.replace(/[!%_]/g, '!$&');
      const pattern = `%${escapedSearch}%`;
      const searchConds = [];
      for (const prop of resource.searchableFields) {
        const colDef = resource.entityMeta.getColumn(prop);
        if (!colDef) continue;
        const isTextCol = colDef.kind === 'varchar' || colDef.kind === 'text';
        const colIdent = sql.ident(colDef.columnName);
        if (dialectName === 'postgres') {
          const colExpr = isTextCol ? colIdent : sql`CAST(${colIdent} AS TEXT)`;
          searchConds.push(sql`${colExpr} ILIKE ${pattern} ESCAPE '!'`);
        } else if (dialectName === 'mysql') {
          const colExpr = isTextCol ? colIdent : sql`CAST(${colIdent} AS CHAR)`;
          searchConds.push(sql`LOWER(${colExpr}) LIKE LOWER(${pattern}) ESCAPE '!'`);
        } else {
          const colExpr = isTextCol ? colIdent : sql`CAST(${colIdent} AS TEXT)`;
          searchConds.push(sql`LOWER(${colExpr}) LIKE LOWER(${pattern}) ESCAPE '!'`);
        }
      }
      if (searchConds.length > 0) {
        whereParts.push(searchConds.length === 1 ? searchConds[0] : or(searchConds));
      }
    }

    const where = whereParts.length === 0 ? undefined : (whereParts.length === 1 ? whereParts[0] : and(whereParts));
    return { sortBy, sortDir, withDeleted, where, forceEmptyResult };
  }

  /**
   * `GET <path>/api/resources/:slug` — Paginated, searchable, allowlisted-sortable, filterable list.
   * Excludes `hiddenFields` from SQL `SELECT` projection AND rejects sorting/filtering on `hiddenFields`.
   * @param {string} rawSlug
   * @param {any} ctx
   */
  async list(rawSlug, ctx) {
    this._assertRuntimeAuthSafe();
    assertRequestPathSafe(ctx);
    assertQuerySafe(ctx);
    const resource = this.getResourceOrFail(rawSlug);
    await this.assertPermission(resource, 'canView', ctx);

    const query = ctx.query || {};
    assertNoPrototypePollution(query, 'admin list query');

    const ds = this.getDataSource();
    const { sortBy, sortDir, withDeleted, where, forceEmptyResult } = this._buildQueryCriteria(resource, query, ds);

    // Pagination (strictly validated and bounded to prevent OFFSET/LIMIT DoS and HPP)
    let page = 1;
    if (query.page !== undefined && String(query.page).trim() !== '') {
      const rawPage = Number(query.page);
      if (!Number.isSafeInteger(rawPage) || rawPage < 1 || rawPage > this.maxPage) {
        throw new BadRequestException(`Invalid page parameter. Expected an integer between 1 and ${this.maxPage}.`);
      }
      page = rawPage;
    }

    let pageSize = this.defaultPageSize;
    const rawSizeParam = query.pageSize !== undefined ? query.pageSize : query.limit;
    if (rawSizeParam !== undefined && String(rawSizeParam).trim() !== '') {
      const rawSize = Number(rawSizeParam);
      if (!Number.isSafeInteger(rawSize) || rawSize < 1) {
        throw new BadRequestException('Invalid pageSize/limit parameter. Expected a positive integer.');
      }
      pageSize = Math.min(rawSize, this.maxPageSize);
    }

    if (forceEmptyResult) {
      return {
        items: [],
        total: 0,
        page,
        pageSize,
        totalPages: 1,
        sortBy,
        sortDir,
        withDeleted,
        relationLabels: Object.create(null),
      };
    }

    const repo = ds.getRepository(resource.entity);

    // Explicit `select: resource.visibleColumnNames` guarantees SQL SELECT excludes all hiddenFields!
    let rawItems;
    let total;
    try {
      [rawItems, total] = await repo.findAndCount({
        select: resource.visibleColumnNames,
        where,
        order: { [sortBy]: sortDir },
        skip: (page - 1) * pageSize,
        take: pageSize,
        withDeleted,
      });
    } catch (err) {
      rethrowMappedDatabaseError(err, resource);
    }

    const items = rawItems.map((row) => sanitizeRecordForResponse(resource, row));
    const relationLabels = await this._resolveRelationLabels(resource, rawItems, ctx);

    return {
      items,
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      sortBy,
      sortDir,
      withDeleted,
      relationLabels,
    };
  }

  /**
   * `GET <path>/api/export/:slug` — RBAC-protected, bounded CSV or JSON export.
   * - Requires `canView` permission on the registered resource
   * - Excludes ALL `hiddenFields` at SQL `SELECT` level and via `sanitizeRecordForResponse`
   * - Neutralizes CSV formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`, `\n`) per OWASP CWE-1236
   * - Caps exported rows at `maxExportRows` to prevent unbounded export DoS
   * - Emits `onAudit` entry for compliance trails
   *
   * @param {string} rawSlug
   * @param {any} ctx
   * @returns {Promise<Response>}
   */
  async exportRecords(rawSlug, ctx) {
    this._assertRuntimeAuthSafe();
    assertRequestPathSafe(ctx);
    assertQuerySafe(ctx);
    const resource = this.getResourceOrFail(rawSlug);
    await this.assertPermission(resource, 'canView', ctx);

    const query = ctx.query || {};
    assertNoPrototypePollution(query, 'admin export query');

    const ds = this.getDataSource();
    const { sortBy, sortDir, withDeleted, where, forceEmptyResult } = this._buildQueryCriteria(resource, query, ds, {
      extraReservedKeys: new Set(['format', 'maxRows']),
      extraSingleValueKeys: ['format', 'maxRows'],
    });

    const format =
      query.format !== undefined && String(query.format).trim() !== ''
        ? String(query.format).trim().toLowerCase()
        : 'csv';
    if (format !== 'csv' && format !== 'json') {
      throw new BadRequestException(`Invalid export format "${format}". Expected "csv" or "json".`);
    }

    let rowLimit = this.maxExportRows;
    if (query.maxRows !== undefined && String(query.maxRows).trim() !== '') {
      const parsedMax = Number(query.maxRows);
      if (!Number.isSafeInteger(parsedMax) || parsedMax < 1) {
        throw new BadRequestException('Invalid maxRows parameter. Expected a positive integer.');
      }
      rowLimit = Math.min(parsedMax, this.maxExportRows);
    }

    /** @type {any[]} */
    let rawItems = [];
    if (!forceEmptyResult) {
      const repo = ds.getRepository(resource.entity);
      try {
        rawItems = await repo.find({
          select: resource.visibleColumnNames,
          where,
          order: { [sortBy]: sortDir },
          take: rowLimit + 1,
          withDeleted,
        });
      } catch (err) {
        rethrowMappedDatabaseError(err, resource);
      }
    }

    const truncated = rawItems.length > rowLimit;
    const boundedRaw = truncated ? rawItems.slice(0, rowLimit) : rawItems;
    const items = boundedRaw.map((row) => sanitizeRecordForResponse(resource, row));

    await this._emitAudit({
      ctx,
      resource,
      action: 'export',
      recordId: null,
      before: null,
      after: { format, count: items.length, truncated },
    });

    const safeFileName = `${resource.slug}.${format}`;
    if (format === 'json') {
      return new Response(
        JSON.stringify({
          resource: resource.slug,
          count: items.length,
          truncated,
          items,
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': `attachment; filename="${safeFileName}"`,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'X-Admin-Export-Truncated': truncated ? 'true' : 'false',
          },
        }
      );
    }

    const csvBody = serializeRecordsToCsv(resource, items);
    return new Response(csvBody, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${safeFileName}"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Admin-Export-Truncated': truncated ? 'true' : 'false',
      },
    });
  }

  /**
   * `GET <path>/api/resources/:slug/:id` — Single record with safe SQL projection + relation labels.
   * @param {string} rawSlug
   * @param {string} rawId
   * @param {any} ctx
   */
  async getOne(rawSlug, rawId, ctx) {
    this._assertRuntimeAuthSafe();
    assertRequestPathSafe(ctx);
    assertQuerySafe(ctx);
    const resource = this.getResourceOrFail(rawSlug);
    await this.assertPermission(resource, 'canView', ctx);

    const safeIdStr = assertSafeRouteSegment(rawId, 'record id');
    const id = coercePrimaryKey(resource, safeIdStr);
    if (Array.isArray(ctx.query?.withDeleted)) {
      throw new BadRequestException('Query parameter "withDeleted" must not be repeated.');
    }
    const publicSoftDelete = Boolean(resource.softDelete && !resource.deletedAtHidden);
    const reqWithDeleted = parseQueryBool(ctx.query?.withDeleted);
    if (reqWithDeleted && !publicSoftDelete) {
      throw new BadRequestException(`Soft-delete filtering is not available on resource "${resource.slug}".`);
    }
    const withDeleted = publicSoftDelete && reqWithDeleted;

    const ds = this.getDataSource();
    const repo = ds.getRepository(resource.entity);
    const pkProp = resource.pkCol.propertyName;

    let rawRecord;
    try {
      rawRecord = await repo.findOne({
        select: resource.visibleColumnNames,
        where: { [pkProp]: eq(id) },
        withDeleted,
      });
    } catch (err) {
      rethrowMappedDatabaseError(err, resource);
    }
    if (!rawRecord) {
      throw new NotFoundException(`Record "${String(id)}" not found in "${resource.slug}".`);
    }

    const data = sanitizeRecordForResponse(resource, rawRecord);
    const relationLabels = await this._resolveRelationLabels(resource, [rawRecord], ctx);

    return {
      data,
      relationLabels,
    };
  }

  /**
   * `POST <path>/api/resources/:slug` — Strip readOnly/hidden fields, validate via `entity.toSchema()`,
   * run `hooks.beforeCreate` / `hooks.afterCreate`, persist, and fire `onAudit`.
   * @param {string} rawSlug
   * @param {any} ctx
   */
  async create(rawSlug, ctx) {
    this._assertRuntimeAuthSafe();
    assertRequestPathSafe(ctx);
    this._assertCsrf(ctx);
    const resource = this.getResourceOrFail(rawSlug);
    await this.assertPermission(resource, 'canCreate', ctx);

    // Strip hiddenFields & readOnlyFields server-side BEFORE validation
    const stripped = sanitizeAndStripInput(ctx.body, resource.createStripSet, 'admin create body');

    // Validate against schema derived from `entity.toSchema()`
    let payload = await validateWithSchema(resource.createSchema, stripped, 'body');

    // Run `hooks.beforeCreate`
    if (typeof resource.hooks.beforeCreate === 'function') {
      const hookResult = await resource.hooks.beforeCreate(payload, ctx);
      if (hookResult !== undefined) {
        if (!hookResult || typeof hookResult !== 'object' || Array.isArray(hookResult)) {
          throw new InternalServerErrorException(`hooks.beforeCreate on "${resource.slug}" must return an object.`);
        }
        assertNoPrototypePollution(hookResult, 'hooks.beforeCreate result');
        payload = hookResult;
      }
    }

    const ds = this.getDataSource();
    const repo = ds.getRepository(resource.entity);
    const pkProp = resource.pkCol.propertyName;

    let inserted;
    try {
      inserted = await repo.insert(payload);
    } catch (err) {
      rethrowMappedDatabaseError(err, resource);
    }

    // Re-read with explicit safe SQL SELECT projection to ensure zero hiddenFields ever escape
    const pkVal = inserted?.[pkProp];
    let safeRaw = inserted;
    if (pkVal !== undefined && pkVal !== null) {
      let refetched;
      try {
        refetched = await repo.findOne({
          select: resource.visibleColumnNames,
          where: { [pkProp]: eq(pkVal) },
        });
      } catch (err) {
        rethrowMappedDatabaseError(err, resource);
      }
      if (refetched) safeRaw = refetched;
    }

    const safeCreated = sanitizeRecordForResponse(resource, safeRaw);

    await this._emitAudit({
      ctx,
      resource,
      action: 'create',
      recordId: safeCreated?.[pkProp] ?? pkVal,
      before: null,
      after: cloneSnapshot(safeCreated),
    });

    if (typeof resource.hooks.afterCreate === 'function') {
      await resource.hooks.afterCreate(cloneSnapshot(safeCreated), ctx);
    }

    const relationLabels = await this._resolveRelationLabels(resource, safeRaw ? [safeRaw] : [], ctx);

    ctx.setStatus(201);
    return {
      data: safeCreated,
      relationLabels,
    };
  }

  /**
   * `PATCH <path>/api/resources/:slug/:id` — Strip readOnly/hidden/PK fields, validate partial schema,
   * run `hooks.beforeUpdate` / `hooks.afterUpdate`, persist, and fire `onAudit` with `before` & `after`.
   * @param {string} rawSlug
   * @param {string} rawId
   * @param {any} ctx
   */
  async update(rawSlug, rawId, ctx) {
    this._assertRuntimeAuthSafe();
    assertRequestPathSafe(ctx);
    this._assertCsrf(ctx);
    const resource = this.getResourceOrFail(rawSlug);
    await this.assertPermission(resource, 'canView', ctx);
    await this.assertPermission(resource, 'canEdit', ctx);

    const safeIdStr = assertSafeRouteSegment(rawId, 'record id');
    const id = coercePrimaryKey(resource, safeIdStr);

    // Capture optional client-supplied optimistic-lock version BEFORE stripping readOnlyFields
    // (skip when the version column is explicitly hidden so clients cannot probe hidden version values)
    const versionProp = resource.versioned && resource.versionCol ? resource.versionCol.propertyName : null;
    const isVersionHidden = Boolean(resource.versionHidden || (versionProp && resource.hiddenFields.has(versionProp)));
    /** @type {number | null} */
    let clientExpectedVersion = null;
    if (
      versionProp &&
      !isVersionHidden &&
      ctx.body &&
      typeof ctx.body === 'object' &&
      !Array.isArray(ctx.body) &&
      Object.prototype.hasOwnProperty.call(ctx.body, versionProp) &&
      ctx.body[versionProp] !== undefined &&
      ctx.body[versionProp] !== null
    ) {
      const rawVer = ctx.body[versionProp];
      if (
        (typeof rawVer !== 'number' && typeof rawVer !== 'string') ||
        (typeof rawVer === 'string' && rawVer.trim() === '')
      ) {
        throw new BadRequestException(`Invalid optimistic lock "${versionProp}" value.`);
      }
      const parsedVer = typeof rawVer === 'number' ? rawVer : Number(rawVer.trim());
      if (!Number.isSafeInteger(parsedVer) || parsedVer < 1) {
        throw new BadRequestException(`Invalid optimistic lock "${versionProp}" value.`);
      }
      clientExpectedVersion = parsedVer;
    }

    // Strip hiddenFields, readOnlyFields, and primary key BEFORE validation
    const stripped = sanitizeAndStripInput(ctx.body, resource.updateStripSet, 'admin update body');
    const validatedAll = await validateWithSchema(resource.updateSchema, stripped, 'body');

    // Keep ONLY keys explicitly supplied by client after stripping (never overwrite untouched fields)
    /** @type {Record<string, any>} */
    let patch = {};
    for (const key of Object.keys(validatedAll)) {
      if (Object.prototype.hasOwnProperty.call(stripped, key)) {
        patch[key] = validatedAll[key];
      }
    }

    if (Object.keys(patch).length === 0) {
      throw new BadRequestException('Update payload must include at least one editable field.');
    }

    const ds = this.getDataSource();
    const repo = ds.getRepository(resource.entity);
    const pkProp = resource.pkCol.propertyName;

    let existingRaw;
    try {
      existingRaw = await repo.findOne({
        select: resource.visibleColumnNames,
        where: { [pkProp]: eq(id) },
      });
    } catch (err) {
      rethrowMappedDatabaseError(err, resource);
    }
    if (!existingRaw) {
      throw new NotFoundException(`Record "${String(id)}" not found in "${resource.slug}".`);
    }
    const beforeSnapshot = sanitizeRecordForResponse(resource, existingRaw);

    // Run `hooks.beforeUpdate`
    if (typeof resource.hooks.beforeUpdate === 'function') {
      const hookResult = await resource.hooks.beforeUpdate(patch, ctx, cloneSnapshot(beforeSnapshot));
      if (hookResult !== undefined) {
        if (!hookResult || typeof hookResult !== 'object' || Array.isArray(hookResult)) {
          throw new InternalServerErrorException(`hooks.beforeUpdate on "${resource.slug}" must return an object.`);
        }
        assertNoPrototypePollution(hookResult, 'hooks.beforeUpdate result');
        patch = hookResult;
      }
    }

    if (Object.keys(patch).length === 0) {
      throw new BadRequestException('Update payload must include at least one editable field.');
    }

    const updatePayload = { ...patch };
    if (versionProp) {
      if (clientExpectedVersion !== null) {
        updatePayload[versionProp] = clientExpectedVersion;
      } else if (existingRaw[versionProp] !== undefined && existingRaw[versionProp] !== null) {
        const loadedVer = Number(existingRaw[versionProp]);
        if (Number.isSafeInteger(loadedVer)) {
          updatePayload[versionProp] = loadedVer;
        }
      }
    }

    let updateResult;
    try {
      updateResult = await repo.update(id, updatePayload);
    } catch (err) {
      rethrowMappedDatabaseError(err, resource);
    }

    if (updateResult && typeof updateResult.affected === 'number' && updateResult.affected === 0) {
      throw new NotFoundException(`Record "${String(id)}" not found in "${resource.slug}".`);
    }

    let updatedRaw;
    try {
      updatedRaw = await repo.findOne({
        select: resource.visibleColumnNames,
        where: { [pkProp]: eq(id) },
      });
    } catch (err) {
      rethrowMappedDatabaseError(err, resource);
    }
    if (!updatedRaw) {
      throw new NotFoundException(`Record "${String(id)}" not found in "${resource.slug}".`);
    }
    const afterSnapshot = sanitizeRecordForResponse(resource, updatedRaw);

    await this._emitAudit({
      ctx,
      resource,
      action: 'update',
      recordId: id,
      before: cloneSnapshot(beforeSnapshot),
      after: cloneSnapshot(afterSnapshot),
    });

    if (typeof resource.hooks.afterUpdate === 'function') {
      await resource.hooks.afterUpdate(cloneSnapshot(afterSnapshot), ctx, cloneSnapshot(beforeSnapshot));
    }

    const relationLabels = await this._resolveRelationLabels(resource, [updatedRaw], ctx);

    return {
      data: afterSnapshot,
      relationLabels,
    };
  }

  /**
   * `DELETE <path>/api/resources/:slug/:id` — Soft-deletes if entity has `deletedAt`, hard-deletes otherwise.
   * Runs `hooks.beforeDelete` / `hooks.afterDelete` and fires `onAudit`.
   * @param {string} rawSlug
   * @param {string} rawId
   * @param {any} ctx
   */
  async remove(rawSlug, rawId, ctx) {
    this._assertRuntimeAuthSafe();
    assertRequestPathSafe(ctx);
    this._assertCsrf(ctx);
    const resource = this.getResourceOrFail(rawSlug);
    await this.assertPermission(resource, 'canView', ctx);
    await this.assertPermission(resource, 'canDelete', ctx);

    const safeIdStr = assertSafeRouteSegment(rawId, 'record id');
    const id = coercePrimaryKey(resource, safeIdStr);

    const ds = this.getDataSource();
    const repo = ds.getRepository(resource.entity);
    const pkProp = resource.pkCol.propertyName;

    let existingRaw;
    try {
      existingRaw = await repo.findOne({
        select: resource.visibleColumnNames,
        where: { [pkProp]: eq(id) },
      });
    } catch (err) {
      rethrowMappedDatabaseError(err, resource);
    }
    if (!existingRaw) {
      throw new NotFoundException(`Record "${String(id)}" not found in "${resource.slug}".`);
    }
    const beforeSnapshot = sanitizeRecordForResponse(resource, existingRaw);

    if (typeof resource.hooks.beforeDelete === 'function') {
      await resource.hooks.beforeDelete(cloneSnapshot(beforeSnapshot), ctx);
    }

    const publicSoftDelete = Boolean(resource.softDelete && !resource.deletedAtHidden);
    let afterSnapshot = null;
    try {
      if (resource.softDelete) {
        const delResult = await repo.softDelete(id);
        if (delResult && typeof delResult.affected === 'number' && delResult.affected === 0) {
          throw new NotFoundException(`Record "${String(id)}" not found in "${resource.slug}".`);
        }
        if (!resource.deletedAtHidden) {
          const softDeletedRaw = await repo.findOne({
            select: resource.visibleColumnNames,
            where: { [pkProp]: eq(id) },
            withDeleted: true,
          });
          afterSnapshot = sanitizeRecordForResponse(resource, softDeletedRaw);
        }
      } else {
        const delResult = await repo.delete(id);
        if (delResult && typeof delResult.affected === 'number' && delResult.affected === 0) {
          throw new NotFoundException(`Record "${String(id)}" not found in "${resource.slug}".`);
        }
      }
    } catch (err) {
      rethrowMappedDatabaseError(err, resource);
    }

    await this._emitAudit({
      ctx,
      resource,
      action: 'delete',
      soft: resource.softDelete,
      recordId: id,
      before: cloneSnapshot(beforeSnapshot),
      after: cloneSnapshot(afterSnapshot),
    });

    if (typeof resource.hooks.afterDelete === 'function') {
      await resource.hooks.afterDelete(cloneSnapshot(beforeSnapshot), ctx);
    }

    return {
      deleted: true,
      soft: publicSoftDelete,
      id: serializeJsonValue(id),
      data: afterSnapshot,
    };
  }

  /**
   * `POST <path>/api/resources/:slug/:id/restore` — Restores soft-deleted record if `canRestore` passes.
   * Runs `hooks.beforeRestore` / `hooks.afterRestore` and fires `onAudit`.
   * @param {string} rawSlug
   * @param {string} rawId
   * @param {any} ctx
   */
  async restore(rawSlug, rawId, ctx) {
    this._assertRuntimeAuthSafe();
    assertRequestPathSafe(ctx);
    this._assertCsrf(ctx);
    const resource = this.getResourceOrFail(rawSlug);
    await this.assertPermission(resource, 'canView', ctx);
    await this.assertPermission(resource, 'canRestore', ctx);

    if (!resource.softDelete || resource.deletedAtHidden) {
      throw new BadRequestException(`Resource "${resource.slug}" does not support soft-delete / restore.`);
    }

    const safeIdStr = assertSafeRouteSegment(rawId, 'record id');
    const id = coercePrimaryKey(resource, safeIdStr);

    const ds = this.getDataSource();
    const repo = ds.getRepository(resource.entity);
    const pkProp = resource.pkCol.propertyName;
    const deletedAtProp = resource.deletedAtCol.propertyName;

    let existingRaw;
    try {
      existingRaw = await repo.findOne({
        select: resource.visibleColumnNames,
        where: { [pkProp]: eq(id) },
        withDeleted: true,
      });
    } catch (err) {
      rethrowMappedDatabaseError(err, resource);
    }
    if (!existingRaw) {
      throw new NotFoundException(`Record "${String(id)}" not found in "${resource.slug}".`);
    }
    if (existingRaw[deletedAtProp] === null || existingRaw[deletedAtProp] === undefined) {
      throw new BadRequestException(`Record "${String(id)}" in "${resource.slug}" is not soft-deleted.`);
    }
    const beforeSnapshot = sanitizeRecordForResponse(resource, existingRaw);

    if (typeof resource.hooks.beforeRestore === 'function') {
      await resource.hooks.beforeRestore(cloneSnapshot(beforeSnapshot), ctx);
    }

    let restoreResult;
    try {
      restoreResult = await repo.restore({ [pkProp]: eq(id), [deletedAtProp]: isNotNull() });
    } catch (err) {
      rethrowMappedDatabaseError(err, resource);
    }

    if (restoreResult && typeof restoreResult.affected === 'number' && restoreResult.affected === 0) {
      throw new NotFoundException(`Record "${String(id)}" not found or not soft-deleted in "${resource.slug}".`);
    }

    let restoredRaw;
    try {
      restoredRaw = await repo.findOne({
        select: resource.visibleColumnNames,
        where: { [pkProp]: eq(id) },
      });
    } catch (err) {
      rethrowMappedDatabaseError(err, resource);
    }
    if (!restoredRaw) {
      throw new NotFoundException(`Record "${String(id)}" not found in "${resource.slug}".`);
    }
    const afterSnapshot = sanitizeRecordForResponse(resource, restoredRaw);

    await this._emitAudit({
      ctx,
      resource,
      action: 'restore',
      recordId: id,
      before: cloneSnapshot(beforeSnapshot),
      after: cloneSnapshot(afterSnapshot),
    });

    if (typeof resource.hooks.afterRestore === 'function') {
      await resource.hooks.afterRestore(cloneSnapshot(afterSnapshot), ctx);
    }

    return {
      restored: true,
      id: serializeJsonValue(id),
      data: afterSnapshot,
    };
  }

  /**
   * `POST <path>/api/resources/:slug/actions/:actionId` — Execute custom row or bulk action with RBAC + `onAudit`.
   * @param {string} rawSlug
   * @param {string} rawActionId
   * @param {any} ctx
   */
  async executeAction(rawSlug, rawActionId, ctx) {
    this._assertRuntimeAuthSafe();
    assertRequestPathSafe(ctx);
    this._assertCsrf(ctx);
    const resource = this.getResourceOrFail(rawSlug);
    await this.assertPermission(resource, 'canView', ctx);
    const actionId = assertSafeRouteSegment(rawActionId, 'action id');

    const action = resource.actionsById.get(actionId);
    if (!action) {
      throw new NotFoundException(`Action "${actionId}" is not registered on resource "${resource.slug}".`);
    }

    const allowed = await this.evaluateActionPermission(resource, action, ctx);
    if (!allowed) {
      throw new ForbiddenException(`Permission denied for action "${action.id}" on resource "${resource.slug}".`);
    }

    const body = ctx.body ?? {};
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('Action request body must be a JSON object.');
    }
    assertNoPrototypePollution(body, 'admin action body');

    const ds = this.getDataSource();
    const repo = ds.getRepository(resource.entity);
    const pkProp = resource.pkCol.propertyName;

    const publicSoftDelete = Boolean(resource.softDelete && !resource.deletedAtHidden);
    const reqWithDeleted = parseStrictBoolFlag(body.withDeleted, 'withDeleted');
    let withDeleted = false;
    if (reqWithDeleted) {
      if (!publicSoftDelete) {
        throw new BadRequestException(`Soft-delete filtering is not available on resource "${resource.slug}".`);
      }
      if (!action.allowDeleted) {
        throw new ForbiddenException(
          `Action "${action.id}" on resource "${resource.slug}" does not permit operating on soft-deleted records.`
        );
      }
      if (action.permission === null) {
        await this.assertPermission(resource, 'canRestore', ctx);
      }
      withDeleted = true;
    }

    if (action.scope === 'bulk') {
      const rawIds = body.ids;
      if (!Array.isArray(rawIds) || rawIds.length === 0) {
        throw new BadRequestException(`Bulk action "${action.id}" requires a non-empty \`ids\` array.`);
      }
      const maxBulkIds = action.maxBulkIds ?? this.maxBulkIds;
      if (rawIds.length > maxBulkIds) {
        throw new BadRequestException(
          `Bulk action "${action.id}" accepts at most ${maxBulkIds} IDs per request.`
        );
      }
      const coercedIds = [...new Set(rawIds.map((rawId) => coercePrimaryKey(resource, rawId)))];
      let rawRecords;
      try {
        rawRecords = await repo.find({
          select: resource.visibleColumnNames,
          where: { [pkProp]: inList(coercedIds) },
          withDeleted,
        });
      } catch (err) {
        rethrowMappedDatabaseError(err, resource);
      }
      const matchedIds = rawRecords.map((r) => r[pkProp]);
      if (matchedIds.length === 0) {
        throw new NotFoundException(
          `No matching records found for bulk action "${action.id}" on resource "${resource.slug}".`
        );
      }
      const records = rawRecords.map((r) => sanitizeRecordForResponse(resource, r));

      let result;
      try {
        result = await action.handler({
          ids: matchedIds.slice(),
          records: cloneSnapshot(records),
          payload: body.payload,
          ctx,
          dataSource: ds,
          repository: repo,
          resource,
        });
      } catch (err) {
        rethrowMappedDatabaseError(err, resource);
      }

      const safeResult = sanitizeActionResult(resource, result ?? null);

      await this._emitAudit({
        ctx,
        resource,
        action: `action:${action.id}`,
        recordId: matchedIds,
        before: cloneSnapshot(records),
        after: cloneSnapshot(safeResult),
      });

      return {
        ok: true,
        actionId: action.id,
        scope: 'bulk',
        ids: matchedIds.map(serializeJsonValue),
        count: records.length,
        result: safeResult,
      };
    }

    // Row action
    const rawId = body.id ?? body.recordId;
    if (rawId === undefined || rawId === null || rawId === '') {
      throw new BadRequestException(`Row action "${action.id}" requires an \`id\` in the request body.`);
    }
    const id = coercePrimaryKey(resource, rawId);
    let rawRecord;
    try {
      rawRecord = await repo.findOne({
        select: resource.visibleColumnNames,
        where: { [pkProp]: eq(id) },
        withDeleted,
      });
    } catch (err) {
      rethrowMappedDatabaseError(err, resource);
    }
    if (!rawRecord) {
      throw new NotFoundException(`Record "${String(id)}" not found in "${resource.slug}".`);
    }
    const record = sanitizeRecordForResponse(resource, rawRecord);

    let result;
    try {
      result = await action.handler({
        id,
        record: cloneSnapshot(record),
        payload: body.payload,
        ctx,
        dataSource: ds,
        repository: repo,
        resource,
      });
    } catch (err) {
      rethrowMappedDatabaseError(err, resource);
    }

    const safeResult = sanitizeActionResult(resource, result ?? null);

    await this._emitAudit({
      ctx,
      resource,
      action: `action:${action.id}`,
      recordId: id,
      before: cloneSnapshot(record),
      after: cloneSnapshot(safeResult),
    });

    return {
      ok: true,
      actionId: action.id,
      scope: 'row',
      id: serializeJsonValue(id),
      result: safeResult,
    };
  }
}
