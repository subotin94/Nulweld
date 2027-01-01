// @ts-check
/**
 * Live server, schema, ORM, and DI container introspection engine for `@nulweld/devtools`.
 * Produces a strictly JSON-serializable manifest consumed by `/__devtools/api/manifest.json`
 * and the Nulweld UI Fluent Developer Portal.
 * Zero external dependencies.
 */

import {
  DATA_SOURCE_TOKEN,
  RouteRegistry,
  isProductionEnv as serverIsProductionEnv,
} from '../server/index.js';

export const DEVTOOLS_INTERNAL_CONTROLLER = Symbol.for('nulweld.devtools.internalController');

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SENSITIVE_META_KEY_RE =
  /(?:pass(?:word|wd)?|secret|token|(?:api|private|access|signing|encryption|master)[_-]?key|credential|auth(?:orization)?|bearer|cookie|session|jwt|salt|hash|connection[_-]?string|database[_-]?url|csrf|xsrf)/i;
const LOCAL_DEV_ENVS = Object.freeze(new Set(['development', 'dev', 'test', 'testing', 'local']));
const DEFAULT_MAX_JSON_DEPTH = 24;
const DEFAULT_MAX_JSON_NODES = 25_000;

/**
 * Create a mutable node/depth budget shared across a single recursive sanitization traversal.
 * @param {number} [maxDepth]
 * @param {number} [maxNodes]
 */
function createSanitizeBudget(maxDepth = DEFAULT_MAX_JSON_DEPTH, maxNodes = DEFAULT_MAX_JSON_NODES) {
  return {
    nodes: 0,
    maxDepth,
    maxNodes,
  };
}

/** @type {Record<string, '1:1' | 'N:1' | '1:N' | 'N:M'>} */
const RELATION_CARDINALITY = Object.freeze({
  oneToOne: '1:1',
  manyToOne: 'N:1',
  oneToMany: '1:N',
  manyToMany: 'N:M',
});

/**
 * Return the normalized lower-case `NODE_ENV` string (trimmed).
 * @returns {string}
 */
export function getNormalizedNodeEnv() {
  return typeof process !== 'undefined' ? String(process.env?.NODE_ENV || '').trim().toLowerCase() : '';
}

/**
 * Determine whether the current process must use its production posture. Delegates to
 * `@nulweld/server`'s fail-closed check: anything other than an explicit non-production
 * `NODE_ENV` (`development`, `dev`, `test`, `testing`, `local`) is production.
 * @returns {boolean}
 */
export function isProductionEnv() {
  return serverIsProductionEnv();
}

/**
 * Optional peer reference to `@nulweld/orm` for `DataSource` token discovery.
 * Falls back cleanly when `@nulweld/orm` is not used.
 * @type {any}
 */
let cachedOrmPeer = null;
try {
  cachedOrmPeer = await import('../orm/index.js');
} catch {
  try {
    const resolvedOrm = import.meta.resolve('@nulweld/orm');
    if (resolvedOrm) {
      cachedOrmPeer = await import(resolvedOrm);
    }
  } catch {
    cachedOrmPeer = null;
  }
}

/**
 * Recursively convert any value into a safe, circular-free, prototype-pollution-free
 * JSON-serializable snapshot so `/api/manifest.json` never crashes on unusual metadata.
 * Enforces depth & node budgets to prevent stack overflows and DAG expansion DoS,
 * serializes binary buffers compactly, and tolerates throwing getters cleanly.
 * @param {any} value
 * @param {WeakSet<object>} [seen]
 * @param {{
 *   redactSensitive?: boolean,
 *   depth?: number,
 *   maxDepth?: number,
 *   maxNodes?: number,
 *   budget?: { nodes: number, maxDepth: number, maxNodes: number },
 * }} [opts]
 * @returns {any}
 */
export function sanitizeForJson(value, seen = new WeakSet(), opts = {}) {
  const depth = typeof opts?.depth === 'number' ? opts.depth : 0;
  const maxDepth = typeof opts?.maxDepth === 'number' ? opts.maxDepth : DEFAULT_MAX_JSON_DEPTH;
  const maxNodes = typeof opts?.maxNodes === 'number' ? opts.maxNodes : DEFAULT_MAX_JSON_NODES;
  const budget = opts?.budget || createSanitizeBudget(maxDepth, maxNodes);

  if (budget.nodes >= budget.maxNodes) {
    return '[Truncated]';
  }
  budget.nodes += 1;

  if (value === null || value === undefined) return value === undefined ? null : null;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return value;
  if (t === 'number') return Number.isFinite(value) ? value : String(value);
  if (t === 'bigint') return value.toString();
  if (t === 'symbol') return value.toString();
  if (t === 'function') return `[Function${value.name ? `: ${value.name}` : ''}]`;

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (value instanceof RegExp) {
    return value.toString();
  }
  if (value instanceof Error) {
    return { name: value.name, message: value.message };
  }
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
    return `[Binary: ${value.byteLength} bytes]`;
  }
  if (ArrayBuffer.isView(value)) {
    return `[Binary: ${value.byteLength} bytes]`;
  }
  if (value instanceof ArrayBuffer) {
    return `[Binary: ${value.byteLength} bytes]`;
  }

  if (seen.has(value)) {
    return '[Circular]';
  }
  if (depth >= budget.maxDepth) {
    return '[MaxDepth]';
  }
  seen.add(value);

  const redact = Boolean(opts?.redactSensitive);
  const childOpts = { redactSensitive: redact, depth: depth + 1, budget };

  try {
    if (Array.isArray(value)) {
      const arr = [];
      for (let i = 0; i < value.length; i++) {
        if (budget.nodes >= budget.maxNodes) {
          arr.push('[Truncated]');
          break;
        }
        let item;
        try {
          item = value[i];
        } catch {
          arr.push('[Unreadable]');
          continue;
        }
        arr.push(sanitizeForJson(item, seen, childOpts));
      }
      return arr;
    }
    if (value instanceof Set) {
      const arr = [];
      for (const item of value) {
        if (budget.nodes >= budget.maxNodes) {
          arr.push('[Truncated]');
          break;
        }
        arr.push(sanitizeForJson(item, seen, childOpts));
      }
      return arr;
    }
    if (value instanceof Map) {
      /** @type {Record<string, any>} */
      const out = {};
      for (const [k, v] of value.entries()) {
        const key = String(k);
        if (FORBIDDEN_KEYS.has(key)) continue;
        if (budget.nodes >= budget.maxNodes) {
          out[key] = '[Truncated]';
          break;
        }
        out[key] = redact && SENSITIVE_META_KEY_RE.test(key) ? '[REDACTED]' : sanitizeForJson(v, seen, childOpts);
      }
      return out;
    }

    /** @type {Record<string, any>} */
    const out = {};
    let keys;
    try {
      keys = Object.keys(value);
    } catch {
      return '[Unreadable]';
    }
    for (const key of keys) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (budget.nodes >= budget.maxNodes) {
        out[key] = '[Truncated]';
        break;
      }
      let v;
      try {
        v = value[key];
      } catch {
        out[key] = '[Unreadable]';
        continue;
      }
      if (v === undefined) continue;
      out[key] = redact && SENSITIVE_META_KEY_RE.test(key) ? '[REDACTED]' : sanitizeForJson(v, seen, childOpts);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Recursively walk a serialized route schema descriptor (`params`, `query`, `body`, `headers`, `response`),
 * redacting `default`, `example`, `examples`, and nested `meta` values with `'[REDACTED]'` whenever
 * a field key or meta key matches `SENSITIVE_META_KEY_RE`.
 * @param {any} desc
 * @param {boolean} [isSensitiveField=false]
 * @param {WeakSet<object>} [seen]
 * @param {number} [depth=0]
 * @param {{ nodes: number, maxDepth: number, maxNodes: number }} [budget]
 * @returns {any}
 */
function sanitizeSchemaDescriptor(
  desc,
  isSensitiveField = false,
  seen = new WeakSet(),
  depth = 0,
  budget = createSanitizeBudget()
) {
  if (desc === null || desc === undefined || typeof desc !== 'object') {
    return sanitizeForJson(desc, seen, { depth, budget });
  }
  if (seen.has(desc)) return '[Circular]';
  if (depth >= budget.maxDepth) return '[MaxDepth]';
  if (budget.nodes >= budget.maxNodes) return '[Truncated]';
  budget.nodes += 1;
  seen.add(desc);

  try {
    if (Array.isArray(desc)) {
      const arr = [];
      for (let i = 0; i < desc.length; i++) {
        if (budget.nodes >= budget.maxNodes) {
          arr.push('[Truncated]');
          break;
        }
        let item;
        try {
          item = desc[i];
        } catch {
          arr.push('[Unreadable]');
          continue;
        }
        arr.push(sanitizeSchemaDescriptor(item, isSensitiveField, seen, depth + 1, budget));
      }
      return arr;
    }

    /** @type {Record<string, any>} */
    const out = {};
    let keys;
    try {
      keys = Object.keys(desc);
    } catch {
      return '[Unreadable]';
    }
    for (const key of keys) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (budget.nodes >= budget.maxNodes) {
        out[key] = '[Truncated]';
        break;
      }
      let v;
      try {
        v = desc[key];
      } catch {
        out[key] = '[Unreadable]';
        continue;
      }
      if (v === undefined) continue;

      if (key === 'default' || key === 'example' || key === 'const') {
        out[key] = isSensitiveField
          ? '[REDACTED]'
          : sanitizeForJson(v, seen, { redactSensitive: true, depth: depth + 1, budget });
      } else if (key === 'examples' || key === 'values' || key === 'enum') {
        if (isSensitiveField) {
          if (Array.isArray(v)) {
            const redactedArr = [];
            for (let i = 0; i < v.length; i++) {
              if (budget.nodes >= budget.maxNodes) {
                redactedArr.push('[Truncated]');
                break;
              }
              budget.nodes += 1;
              redactedArr.push('[REDACTED]');
            }
            out[key] = redactedArr;
          } else {
            out[key] = '[REDACTED]';
          }
        } else {
          out[key] = sanitizeForJson(v, seen, { redactSensitive: true, depth: depth + 1, budget });
        }
      } else if (key === 'meta') {
        out[key] = isSensitiveField
          ? '[REDACTED]'
          : sanitizeForJson(v, seen, { redactSensitive: true, depth: depth + 1, budget });
      } else if (
        (key === 'fields' ||
          key === 'shape' ||
          key === 'properties' ||
          key === '$defs' ||
          key === 'definitions' ||
          key === 'patternProperties' ||
          key === 'dependentSchemas') &&
        v &&
        typeof v === 'object' &&
        !Array.isArray(v)
      ) {
        /** @type {Record<string, any>} */
        const mappedFields = {};
        let fieldKeys;
        try {
          fieldKeys = Object.keys(v);
        } catch {
          out[key] = '[Unreadable]';
          continue;
        }
        for (const fieldKey of fieldKeys) {
          if (FORBIDDEN_KEYS.has(fieldKey)) continue;
          if (budget.nodes >= budget.maxNodes) {
            mappedFields[fieldKey] = '[Truncated]';
            break;
          }
          let fieldDesc;
          try {
            fieldDesc = v[fieldKey];
          } catch {
            mappedFields[fieldKey] = '[Unreadable]';
            continue;
          }
          const childSensitive = isSensitiveField || SENSITIVE_META_KEY_RE.test(fieldKey);
          mappedFields[fieldKey] = sanitizeSchemaDescriptor(fieldDesc, childSensitive, seen, depth + 1, budget);
        }
        out[key] = mappedFields;
      } else if (
        key === 'item' ||
        key === 'items' ||
        key === 'prefixItems' ||
        key === 'additionalItems' ||
        key === 'contains' ||
        key === 'rest' ||
        key === 'key' ||
        key === 'options' ||
        key === 'left' ||
        key === 'right' ||
        key === 'oneOf' ||
        key === 'anyOf' ||
        key === 'allOf' ||
        key === 'not' ||
        key === 'if' ||
        key === 'then' ||
        key === 'else' ||
        key === 'additionalProperties' ||
        key === 'propertyNames' ||
        key === 'unevaluatedProperties' ||
        key === 'unevaluatedItems' ||
        key === 'contentSchema'
      ) {
        out[key] = sanitizeSchemaDescriptor(v, isSensitiveField, seen, depth + 1, budget);
      } else if (key === 'value') {
        if (v && typeof v === 'object') {
          let isLiteral = false;
          if (isSensitiveField) {
            try {
              isLiteral = desc.kind === 'literal';
            } catch {
              isLiteral = true;
            }
          }
          out[key] = isSensitiveField && isLiteral
            ? '[REDACTED]'
            : sanitizeSchemaDescriptor(v, isSensitiveField, seen, depth + 1, budget);
        } else {
          out[key] = isSensitiveField
            ? '[REDACTED]'
            : sanitizeForJson(v, seen, { redactSensitive: true, depth: depth + 1, budget });
        }
      } else if (SENSITIVE_META_KEY_RE.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = sanitizeForJson(v, seen, {
          redactSensitive: true,
          depth: depth + 1,
          budget,
        });
      }
    }
    return out;
  } finally {
    seen.delete(desc);
  }
}

/**
 * Check whether an object duck-types a `@nulweld/orm` `DataSource`.
 * @param {any} candidate
 * @returns {boolean}
 */
function isDataSourceLike(candidate) {
  return Boolean(
    candidate &&
    typeof candidate === 'object' &&
    typeof candidate.getEntityGraph === 'function' &&
    Array.isArray(candidate.entities)
  );
}

/**
 * Locate the active `@nulweld/orm` `DataSource` from explicit options or DI container.
 * @param {any} container
 * @param {any} [explicitDataSource]
 * @returns {any | null}
 */
export function resolveDataSource(container, explicitDataSource = null) {
  if (isDataSourceLike(explicitDataSource)) {
    return explicitDataSource;
  }
  if (!container) return null;

  // 1. Try canonical `DATA_SOURCE_TOKEN` registered by `OrmModule`
  try {
    const byToken = container.get(DATA_SOURCE_TOKEN, { strict: false, optional: true });
    if (isDataSourceLike(byToken)) return byToken;
  } catch {
    // ignore
  }

  // 2. Try `@nulweld/orm` `DataSource` constructor token
  if (cachedOrmPeer?.DataSource) {
    try {
      const byClass = container.get(cachedOrmPeer.DataSource, { strict: false, optional: true });
      if (isDataSourceLike(byClass)) return byClass;
    } catch {
      // ignore
    }
  }

  // 3. Fallback: scan already-initialized singleton providers for a DataSource instance
  if (Array.isArray(container.modules)) {
    for (const modNode of container.modules) {
      if (!modNode?.providers) continue;
      for (const rec of modNode.providers.values()) {
        if (rec?.initialized && isDataSourceLike(rec.instance)) {
          return rec.instance;
        }
      }
    }
  }

  return null;
}

/**
 * Normalize relation kind (`oneToOne`, `manyToOne`, `oneToMany`, `manyToMany`)
 * to ER cardinality notation (`1:1`, `N:1`, `1:N`, `N:M`).
 * @param {string} kind
 * @returns {'1:1' | 'N:1' | '1:N' | 'N:M' | string}
 */
export function formatRelationCardinality(kind) {
  return RELATION_CARDINALITY[kind] || String(kind || 'N:1');
}

/**
 * Collect rich, serializable ORM metadata (entities, columns with PK/FK/unique/nullable/
 * indexed/softDelete/version flags, relation edges with `1:1`/`N:1`/`1:N`/`N:M` cardinality,
 * and live migration status) from a `@nulweld/orm` `DataSource`.
 * @param {any | null} dataSource
 */
export async function collectOrmMetadata(dataSource) {
  if (!isDataSourceLike(dataSource)) {
    return {
      connected: false,
      dataSource: null,
      dialect: null,
      entities: [],
      relations: [],
      migrations: {
        available: false,
        applied: [],
        pending: [],
        total: 0,
        upToDate: true,
        reason: 'No DataSource registered',
      },
    };
  }

  // Ensure lazy entity relations & implicit FKs are finalized before describing
  for (const meta of dataSource.entities || []) {
    if (typeof meta?.ensureRelationsFinalized === 'function') {
      try {
        meta.ensureRelationsFinalized();
      } catch {
        // tolerate partially configured entities
      }
    }
  }

  const rawGraph = dataSource.getEntityGraph();
  const rawEntities = Array.isArray(rawGraph?.entities) ? rawGraph.entities : [];

  /** @type {Array<any>} */
  const allRelationEdges = [];

  const entities = rawEntities.map((entity) => {
    const indexes = Array.isArray(entity.indexes) ? entity.indexes : [];

    /** @type {Map<string, string[]>} */
    const columnIndexMap = new Map();
    for (const idx of indexes) {
      const idxName = String(idx.name || '');
      const colRefs = [
        ...(Array.isArray(idx.columns) ? idx.columns : []),
        ...(Array.isArray(idx.columnNames) ? idx.columnNames : []),
      ];
      for (const ref of colRefs) {
        const list = columnIndexMap.get(ref) || [];
        if (idxName && !list.includes(idxName)) list.push(idxName);
        columnIndexMap.set(ref, list);
      }
    }

    const columns = (Array.isArray(entity.columns) ? entity.columns : []).map((col) => {
      const byProp = columnIndexMap.get(col.propertyName) || [];
      const byCol = columnIndexMap.get(col.columnName) || [];
      const indexNames = [...new Set([...byProp, ...byCol])];
      const indexed = indexNames.length > 0;

      const isSensitiveCol =
        col.select === false ||
        SENSITIVE_META_KEY_RE.test(String(col.propertyName || '')) ||
        SENSITIVE_META_KEY_RE.test(String(col.columnName || ''));

      return {
        propertyName: col.propertyName,
        columnName: col.columnName,
        kind: col.kind,
        primary: Boolean(col.primary),
        foreignKey: Boolean(col.isForeignKey),
        isForeignKey: Boolean(col.isForeignKey),
        unique: Boolean(col.unique),
        nullable: Boolean(col.nullable),
        indexed,
        indexNames,
        softDelete: Boolean(col.isDeletedAt),
        isDeletedAt: Boolean(col.isDeletedAt),
        version: Boolean(col.isVersion),
        isVersion: Boolean(col.isVersion),
        isCreatedAt: Boolean(col.isCreatedAt),
        isUpdatedAt: Boolean(col.isUpdatedAt),
        autoIncrement: Boolean(col.autoIncrement),
        generated: col.generated ?? null,
        hasDefault: Boolean(col.hasDefault),
        defaultValue: col.hasDefault
          ? (isSensitiveCol ? '[REDACTED]' : sanitizeForJson(col.defaultValue, new WeakSet(), { redactSensitive: true }))
          : undefined,
        select: col.select !== false,
        length: col.length ?? null,
        precision: col.precision ?? null,
        scale: col.scale ?? null,
        enumValues: Array.isArray(col.enumValues)
          ? (isSensitiveCol ? col.enumValues.map(() => '[REDACTED]') : col.enumValues.slice())
          : null,
        references: col.references ? sanitizeForJson(col.references) : null,
      };
    });

    const relations = (Array.isArray(entity.relations) ? entity.relations : []).map((rel) => {
      const cardinality = formatRelationCardinality(rel.kind);
      const edge = {
        id: `${entity.name}.${rel.propertyName}->${rel.targetName || 'Unknown'}`,
        fromEntity: entity.name,
        fromTable: entity.table,
        toEntity: rel.targetName || null,
        toTable: rel.targetTable || null,
        propertyName: rel.propertyName,
        kind: rel.kind,
        cardinality,
        isOwning: Boolean(rel.isOwning),
        foreignKey: rel.foreignKey || null,
        mappedBy: rel.mappedBy || null,
        onDelete: rel.onDelete || null,
        onUpdate: rel.onUpdate || null,
        cascade: Array.isArray(rel.cascade) ? rel.cascade.slice() : [],
      };
      allRelationEdges.push(edge);
      return {
        propertyName: rel.propertyName,
        kind: rel.kind,
        cardinality,
        targetName: rel.targetName || null,
        targetTable: rel.targetTable || null,
        isOwning: Boolean(rel.isOwning),
        foreignKey: rel.foreignKey || null,
        mappedBy: rel.mappedBy || null,
        onDelete: rel.onDelete || null,
        onUpdate: rel.onUpdate || null,
        cascade: Array.isArray(rel.cascade) ? rel.cascade.slice() : [],
      };
    });

    return {
      name: entity.name,
      table: entity.table,
      schema: entity.schema ?? null,
      softDelete: Boolean(entity.softDelete),
      versioned: Boolean(entity.versioned),
      columns,
      relations,
      indexes: indexes.map((idx) => ({
        name: idx.name,
        columns: Array.isArray(idx.columns) ? idx.columns.slice() : [],
        columnNames: Array.isArray(idx.columnNames) ? idx.columnNames.slice() : [],
        unique: Boolean(idx.unique),
      })),
    };
  });

  // Collect migration status safely
  let migrations = {
    available: false,
    applied: /** @type {any[]} */ ([]),
    pending: /** @type {any[]} */ ([]),
    total: 0,
    upToDate: true,
    reason: /** @type {string | null} */ (null),
  };

  if (typeof dataSource.getMigrationStatus === 'function') {
    if (dataSource.isInitialized) {
      try {
        const status = await dataSource.getMigrationStatus();
        const applied = Array.isArray(status?.applied) ? sanitizeForJson(status.applied) : [];
        const pending = Array.isArray(status?.pending) ? sanitizeForJson(status.pending) : [];
        migrations = {
          available: true,
          applied,
          pending,
          total: applied.length + pending.length,
          upToDate: pending.length === 0,
          reason: null,
        };
      } catch {
        const declared = Array.isArray(dataSource.migrations)
          ? dataSource.migrations.map((m) => ({ name: String(m?.name || 'unknown') }))
          : [];
        migrations = {
          available: false,
          applied: [],
          pending: declared,
          total: declared.length,
          upToDate: declared.length === 0,
          reason: 'Migration status unavailable',
        };
      }
    } else {
      const declared = Array.isArray(dataSource.migrations)
        ? dataSource.migrations.map((m) => ({ name: String(m?.name || 'unknown') }))
        : [];
      migrations = {
        available: false,
        applied: [],
        pending: declared,
        total: declared.length,
        upToDate: declared.length === 0,
        reason: 'DataSource not initialized',
      };
    }
  }

  return {
    connected: Boolean(dataSource.isInitialized),
    dataSource: rawGraph?.dataSource || dataSource.name || 'default',
    dialect: rawGraph?.dialect || dataSource.dialect?.name || dataSource.type || 'unknown',
    entities,
    relations: allRelationEdges,
    migrations,
  };
}

/**
 * Group flat route manifest entries into `Module -> Controller -> Route[]`.
 * @param {any[]} routes
 */
export function groupRoutesByModuleAndController(routes) {
  /** @type {Map<string, Map<string, any[]>>} */
  const moduleMap = new Map();

  for (const r of routes) {
    const modName = String(r.module || 'Root');
    const ctrlName = String(r.controller || 'DefaultController');
    let ctrlMap = moduleMap.get(modName);
    if (!ctrlMap) {
      ctrlMap = new Map();
      moduleMap.set(modName, ctrlMap);
    }
    let list = ctrlMap.get(ctrlName);
    if (!list) {
      list = [];
      ctrlMap.set(ctrlName, list);
    }
    list.push(r);
  }

  /** @type {Array<{ module: string, routeCount: number, controllers: Array<{ name: string, routes: any[] }> }>} */
  const groups = [];
  for (const [modName, ctrlMap] of moduleMap.entries()) {
    /** @type {Array<{ name: string, routes: any[] }>} */
    const controllers = [];
    let routeCount = 0;
    for (const [ctrlName, ctrlRoutes] of ctrlMap.entries()) {
      controllers.push({ name: ctrlName, routes: ctrlRoutes });
      routeCount += ctrlRoutes.length;
    }
    groups.push({ module: modName, routeCount, controllers });
  }
  return groups;
}

/**
 * Collect the live route manifest from an explicit `RouteRegistry`, a DI-registered
 * `RouteRegistry`, or directly by compiling `container.controllerEntries` via `RouteRegistry`.
 *
 * @param {any} container
 * @param {{
 *   routeRegistry?: any,
 *   globalPrefix?: string,
 *   versionPrefix?: string,
 *   includeInternalRoutes?: boolean,
 * }} [options]
 */
export function collectRouteManifest(container, options = {}) {
  const includeInternal = Boolean(options.includeInternalRoutes);
  /** @type {any[]} */
  let rawRoutes = [];

  if (options.routeRegistry && typeof options.routeRegistry.getRouteManifest === 'function') {
    rawRoutes = options.routeRegistry.getRouteManifest();
  } else {
    let diRegistry = null;
    if (container && typeof container.get === 'function') {
      try {
        diRegistry = container.get(RouteRegistry, { strict: false, optional: true });
      } catch {
        diRegistry = null;
      }
    }

    if (diRegistry && typeof diRegistry.getRouteManifest === 'function') {
      rawRoutes = diRegistry.getRouteManifest();
    } else if (container && Array.isArray(container.controllerEntries)) {
      const registry = new RouteRegistry({
        globalPrefix: options.globalPrefix || '',
        versionPrefix: options.versionPrefix || 'v',
      });
      for (const entry of container.controllerEntries) {
        if (!includeInternal && entry?.controllerDef?.[DEVTOOLS_INTERNAL_CONTROLLER]) {
          continue;
        }
        try {
          registry.registerController(
            entry.controllerDef,
            entry.instance,
            entry.moduleNode,
            container,
            entry.setupResult
          );
        } catch {
          // Do not fail entire introspection if an individual controller fails setup
        }
      }
      rawRoutes = registry.getRouteManifest();
    }
  }

  const filtered = includeInternal
    ? rawRoutes
    : rawRoutes.filter((r) => !(r.module === 'DevToolsModule' && r.controller === 'DevToolsController'));

  const routes = filtered.map((r) => {
    if (!r || typeof r !== 'object') {
      return sanitizeForJson(r);
    }
    /** @type {Record<string, any>} */
    const shallowRoute = {};
    for (const key of Object.keys(r)) {
      if (FORBIDDEN_KEYS.has(key) || key === 'meta' || key === 'schemas') continue;
      try {
        shallowRoute[key] = r[key];
      } catch {
        shallowRoute[key] = '[Unreadable]';
      }
    }
    const sanitized = sanitizeForJson(shallowRoute);
    if (sanitized && typeof sanitized === 'object') {
      if (Object.prototype.hasOwnProperty.call(r, 'meta')) {
        let rawMeta;
        try {
          rawMeta = r.meta;
        } catch {
          rawMeta = '[Unreadable]';
        }
        if (rawMeta !== undefined) {
          sanitized.meta =
            rawMeta && typeof rawMeta === 'object'
              ? sanitizeForJson(rawMeta, new WeakSet(), { redactSensitive: true })
              : sanitizeForJson(rawMeta);
        }
      }
      if (Object.prototype.hasOwnProperty.call(r, 'schemas')) {
        let rawSchemas;
        try {
          rawSchemas = r.schemas;
        } catch {
          rawSchemas = '[Unreadable]';
        }
        if (rawSchemas && typeof rawSchemas === 'object') {
          /** @type {Record<string, any>} */
          const safeSchemas = {};
          for (const slot of ['params', 'query', 'body', 'headers', 'response']) {
            if (Object.prototype.hasOwnProperty.call(rawSchemas, slot)) {
              let slotVal;
              try {
                slotVal = rawSchemas[slot];
              } catch {
                safeSchemas[slot] = '[Unreadable]';
                continue;
              }
              safeSchemas[slot] = slotVal
                ? sanitizeSchemaDescriptor(slotVal)
                : null;
            }
          }
          for (const extraSlot of Object.keys(rawSchemas)) {
            if (FORBIDDEN_KEYS.has(extraSlot) || Object.prototype.hasOwnProperty.call(safeSchemas, extraSlot)) {
              continue;
            }
            let slotVal;
            try {
              slotVal = rawSchemas[extraSlot];
            } catch {
              safeSchemas[extraSlot] = '[Unreadable]';
              continue;
            }
            const isSensitiveSlot = SENSITIVE_META_KEY_RE.test(extraSlot);
            if (slotVal && typeof slotVal === 'object') {
              safeSchemas[extraSlot] = sanitizeSchemaDescriptor(slotVal, isSensitiveSlot);
            } else if (slotVal !== undefined && slotVal !== null) {
              safeSchemas[extraSlot] = isSensitiveSlot
                ? '[REDACTED]'
                : sanitizeForJson(slotVal);
            } else {
              safeSchemas[extraSlot] = null;
            }
          }
          sanitized.schemas = safeSchemas;
        } else if (rawSchemas !== undefined) {
          sanitized.schemas = sanitizeForJson(rawSchemas);
        }
      }
    }
    return sanitized;
  });
  const routeGroups = groupRoutesByModuleAndController(routes);

  return { routes, routeGroups };
}

/**
 * Collect the live DI `ModuleContainer` graph with derived import edges and scope summary.
 * @param {any} container
 */
export function collectDiGraph(container) {
  if (!container || typeof container.getModuleGraph !== 'function') {
    return {
      rootModule: null,
      modules: [],
      edges: [],
      summary: {
        moduleCount: 0,
        globalModuleCount: 0,
        providerCount: 0,
        controllerCount: 0,
        scopes: { SINGLETON: 0, REQUEST: 0, TRANSIENT: 0 },
      },
    };
  }

  const raw = container.getModuleGraph();
  const modules = Array.isArray(raw?.modules) ? sanitizeForJson(raw.modules) : [];

  /** @type {Array<{ from: string, to: string }>} */
  const edges = [];
  /** @type {Set<string>} */
  const edgeKeys = new Set();

  let globalModuleCount = 0;
  let providerCount = 0;
  let controllerCount = 0;
  /** @type {Record<string, number>} */
  const scopes = { SINGLETON: 0, REQUEST: 0, TRANSIENT: 0 };

  for (const mod of modules) {
    if (mod.global) globalModuleCount += 1;
    const provs = Array.isArray(mod.providers) ? mod.providers : [];
    const ctrls = Array.isArray(mod.controllers) ? mod.controllers : [];
    providerCount += provs.length;
    controllerCount += ctrls.length;

    for (const p of provs) {
      const sc = String(p.scope || 'SINGLETON').toUpperCase();
      scopes[sc] = (scopes[sc] || 0) + 1;
    }

    for (const imp of Array.isArray(mod.imports) ? mod.imports : []) {
      const key = `${mod.name}->${imp}`;
      if (!edgeKeys.has(key)) {
        edgeKeys.add(key);
        edges.push({ from: mod.name, to: imp });
      }
    }
  }

  return {
    rootModule: raw?.rootModule || null,
    modules,
    edges,
    summary: {
      moduleCount: modules.length,
      globalModuleCount,
      providerCount,
      controllerCount,
      scopes,
    },
  };
}

/**
 * Assemble the complete live introspection manifest returned by `GET <path>/api/manifest.json`.
 *
 * @param {{
 *   container?: any,
 *   routeRegistry?: any,
 *   precomputedRoutes?: { routes: any[], routeGroups: any[] } | null,
 *   dataSource?: any,
 *   title?: string,
 *   basePath?: string,
 *   globalPrefix?: string,
 *   versionPrefix?: string,
 *   includeInternalRoutes?: boolean,
 *   personas?: Array<{ label: string, token?: string, headers?: Record<string, string>, description?: string }>,
 * }} [options]
 */
export async function buildDevToolsManifest(options = {}) {
  const container = options.container || null;
  const { routes, routeGroups } =
    options.precomputedRoutes &&
    Array.isArray(options.precomputedRoutes.routes) &&
    Array.isArray(options.precomputedRoutes.routeGroups)
      ? options.precomputedRoutes
      : collectRouteManifest(container, {
          routeRegistry: options.routeRegistry,
          globalPrefix: options.globalPrefix,
          versionPrefix: options.versionPrefix,
          includeInternalRoutes: options.includeInternalRoutes,
        });

  const ds = resolveDataSource(container, options.dataSource);
  const orm = await collectOrmMetadata(ds);
  const di = collectDiGraph(container);

  const normalizedEnv = getNormalizedNodeEnv();
  const redactPersonas = !LOCAL_DEV_ENVS.has(normalizedEnv);

  const personas = Array.isArray(options.personas)
    ? options.personas
        .filter((p) => p && typeof p === 'object' && p.label)
        .map((p) => {
          if (redactPersonas) {
            /** @type {Record<string, any>} */
            const safeHeaders = {};
            if (p.headers && typeof p.headers === 'object') {
              for (const [hk, hv] of Object.entries(p.headers)) {
                if (FORBIDDEN_KEYS.has(hk) || SENSITIVE_META_KEY_RE.test(hk)) continue;
                safeHeaders[hk] = sanitizeForJson(hv);
              }
            }
            return {
              label: String(p.label),
              token: '',
              headers: safeHeaders,
              description: typeof p.description === 'string' ? p.description : '',
            };
          }
          return {
            label: String(p.label),
            token: typeof p.token === 'string' ? p.token : '',
            headers: p.headers && typeof p.headers === 'object' ? sanitizeForJson(p.headers) : {},
            description: typeof p.description === 'string' ? p.description : '',
          };
        })
    : [];

  return {
    meta: {
      title: String(options.title || 'Nulweld API Explorer'),
      basePath: String(options.basePath || '/__devtools'),
      generatedAt: new Date().toISOString(),
      nodeVersion: typeof process !== 'undefined' ? process.version : 'unknown',
      environment:
        (typeof process !== 'undefined' && process.env?.NODE_ENV?.trim()) ||
        (isProductionEnv() ? 'production' : 'development'),
    },
    personas,
    routes,
    routeGroups,
    orm,
    di,
  };
}
