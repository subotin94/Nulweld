// @ts-check
import { types } from 'node:util';
import {
  ENTITY_META,
  COLUMNS_META,
  RELATIONS_META,
  INDEXES_META,
  COLUMN_BUILDER_BRAND,
  RELATION_BUILDER_BRAND,
  ENTITY_DEF_BRAND,
  isColumnBuilder,
  isRelationBuilder,
} from './metadata.js';
import {
  assertSafeKey,
  toSnakeCase,
  fromIsoTimestamp,
  toIsoTimestamp,
  generateUuidV7,
  generateUuidV4,
} from './utils.js';
import { entityToSchema } from './schema-interop.js';

/**
 * Normalizes column type aliases (useful for decorated classes like `@Column({ type: 'integer' })`).
 * @param {string | undefined} rawType
 * @returns {string}
 */
function normalizeColumnKind(rawType) {
  if (!rawType) return 'text';
  const t = String(rawType).toLowerCase();
  switch (t) {
    case 'uuid':
    case 'uuidv4':
    case 'uuidv7':
      return 'uuid';
    case 'int':
    case 'integer':
    case 'int4':
    case 'smallint':
    case 'serial':
      return 'int';
    case 'bigint':
    case 'int8':
    case 'bigserial':
      return 'bigint';
    case 'float':
    case 'double':
    case 'real':
    case 'number':
      return 'float';
    case 'decimal':
    case 'numeric':
      return 'decimal';
    case 'varchar':
    case 'string':
    case 'char':
      return 'varchar';
    case 'text':
      return 'text';
    case 'boolean':
    case 'bool':
      return 'boolean';
    case 'json':
    case 'jsonb':
      return 'json';
    case 'blob':
    case 'bytea':
    case 'buffer':
    case 'binary':
      return 'blob';
    case 'date':
      return 'date';
    case 'datetime':
      return 'datetime';
    case 'timestamp':
    case 'timestamptz':
      return 'timestamp';
    case 'enum':
      return 'enum';
    default:
      return t;
  }
}

/**
 * Immutable fluent column builder used with `col.*` inside `defineEntity(...)`.
 */
export class ColumnBuilder {
  /**
   * @param {Record<string, any>} config
   * @param {Iterable<string>} [explicitKeys]
   */
  constructor(config, explicitKeys) {
    this[COLUMN_BUILDER_BRAND] = true;
    /** @type {Set<string>} */
    this._explicit = new Set(explicitKeys ?? []);
    /** @type {Record<string, any>} */
    this._config = {
      kind: 'text',
      primary: false,
      autoIncrement: false,
      generated: null,
      nullable: false,
      unique: false,
      hasDefault: false,
      defaultValue: undefined,
      columnName: null,
      select: true,
      length: undefined,
      precision: undefined,
      scale: undefined,
      enumValues: undefined,
      isCreatedAt: false,
      isUpdatedAt: false,
      isDeletedAt: false,
      isVersion: false,
      comment: undefined,
      ...config,
    };
  }

  /**
   * @param {Record<string, any>} patch
   * @returns {ColumnBuilder}
   */
  _clone(patch) {
    const nextExplicit = new Set(this._explicit);
    for (const k of Object.keys(patch)) nextExplicit.add(k);
    return new ColumnBuilder({ ...this._config, ...patch }, nextExplicit);
  }

  primaryKey() {
    return this._clone({ primary: true, nullable: false });
  }

  autoIncrement() {
    return this._clone({ autoIncrement: true, generated: 'increment' });
  }

  /**
   * @param {'uuidv4' | 'uuidv7' | 'increment'} [strategy='uuidv7']
   */
  generated(strategy = 'uuidv7') {
    const patch = { generated: strategy };
    if (strategy === 'increment') {
      patch.autoIncrement = true;
    }
    return this._clone(patch);
  }

  nullable(flag = true) {
    return this._clone({ nullable: Boolean(flag) });
  }

  notNull() {
    return this._clone({ nullable: false });
  }

  unique(flag = true) {
    return this._clone({ unique: Boolean(flag) });
  }

  /**
   * @param {unknown} valueOrFn
   */
  default(valueOrFn) {
    return this._clone({ hasDefault: true, defaultValue: valueOrFn });
  }

  /**
   * @param {string} name
   */
  columnName(name) {
    return this._clone({ columnName: String(name) });
  }

  /**
   * @param {boolean} [flag=true]
   */
  select(flag = true) {
    return this._clone({ select: Boolean(flag) });
  }

  /**
   * @param {string} text
   */
  comment(text) {
    return this._clone({ comment: String(text) });
  }

  /**
   * Returns a plain normalized column config snapshot.
   */
  toConfig() {
    return { ...this._config };
  }
}

/**
 * Column builder namespace (`col.uuid()`, `col.varchar(64)`, `col.createdAt()`, etc.).
 */
export const col = Object.freeze({
  uuid: () => new ColumnBuilder({ kind: 'uuid' }),
  int: () => new ColumnBuilder({ kind: 'int' }),
  bigint: () => new ColumnBuilder({ kind: 'bigint' }),
  float: () => new ColumnBuilder({ kind: 'float' }),
  decimal: (precision = 10, scale = 2) => new ColumnBuilder({ kind: 'decimal', precision, scale }),
  varchar: (length = 255) => new ColumnBuilder({ kind: 'varchar', length }),
  text: () => new ColumnBuilder({ kind: 'text' }),
  boolean: () => new ColumnBuilder({ kind: 'boolean' }),
  json: () => new ColumnBuilder({ kind: 'json' }),
  blob: () => new ColumnBuilder({ kind: 'blob' }),
  date: () => new ColumnBuilder({ kind: 'date' }),
  datetime: () => new ColumnBuilder({ kind: 'datetime' }),
  timestamp: () => new ColumnBuilder({ kind: 'timestamp' }),
  /**
   * @param {readonly string[]} values
   */
  enum: (values) => {
    if (!Array.isArray(values) || values.length === 0) {
      throw new TypeError('col.enum(values) requires a non-empty array of enum values');
    }
    return new ColumnBuilder({ kind: 'enum', enumValues: values.slice() });
  },
  createdAt: () =>
    new ColumnBuilder({
      kind: 'timestamp',
      nullable: false,
      isCreatedAt: true,
      generated: 'now',
    }),
  updatedAt: () =>
    new ColumnBuilder({
      kind: 'timestamp',
      nullable: false,
      isUpdatedAt: true,
      generated: 'now',
    }),
  deletedAt: () =>
    new ColumnBuilder({
      kind: 'timestamp',
      nullable: true,
      isDeletedAt: true,
    }),
  version: () =>
    new ColumnBuilder({
      kind: 'int',
      nullable: false,
      hasDefault: true,
      defaultValue: 1,
      isVersion: true,
    }),
});

/**
 * Normalizes a cascade option (`true | false | ('insert'|'update'|'remove')[]`) to a Set.
 * @param {boolean | string[] | undefined} cascade
 * @returns {Set<string>}
 */
function normalizeCascade(cascade) {
  if (cascade === true) return new Set(['insert', 'update']);
  if (Array.isArray(cascade)) return new Set(cascade.map((c) => String(c).toLowerCase()));
  return new Set();
}

/**
 * Checks whether a class constructor itself (not via prototype inheritance) carries ENTITY_META.
 * @param {any} fn
 * @returns {boolean}
 */
function hasOwnEntityMeta(fn) {
  if (typeof fn !== 'function') return false;
  if (Object.hasOwn(fn, ENTITY_META) && fn[ENTITY_META]) return true;
  if (fn.prototype && Object.hasOwn(fn.prototype, ENTITY_META) && fn.prototype[ENTITY_META]) return true;
  return false;
}

/**
 * Creates a RelationBuilder descriptor.
 * @param {'oneToOne' | 'manyToOne' | 'oneToMany' | 'manyToMany'} kind
 * @param {(() => any) | any} target
 * @param {Record<string, any>} [options]
 */
function makeRelation(kind, target, options = {}) {
  return Object.freeze({
    [RELATION_BUILDER_BRAND]: true,
    kind,
    target: typeof target === 'function' && !hasOwnEntityMeta(target)
      ? target
      : () => target,
    foreignKey: options.foreignKey ?? options.joinColumn ?? null,
    referencedColumnName: options.referencedColumnName ?? null,
    mappedBy: options.mappedBy ?? options.inverseSide ?? null,
    owner: options.owner,
    joinTable: options.joinTable ?? null,
    onDelete: options.onDelete ?? null,
    onUpdate: options.onUpdate ?? null,
    cascade: normalizeCascade(options.cascade),
    nullable: options.nullable,
  });
}

/**
 * Relation builder helpers (both exported standalone and passed as `r` into `relations: (r) => ({ ... })`).
 */
export function oneToOne(target, options = {}) {
  return makeRelation('oneToOne', target, options);
}

export function manyToOne(target, options = {}) {
  return makeRelation('manyToOne', target, options);
}

export function oneToMany(target, options = {}) {
  return makeRelation('oneToMany', target, options);
}

export function manyToMany(target, options = {}) {
  return makeRelation('manyToMany', target, options);
}

const relationFactoryHelpers = Object.freeze({
  oneToOne,
  manyToOne,
  oneToMany,
  manyToMany,
});

/**
 * Declares an index on an entity.
 * @param {string} name
 * @param {string[]} columns
 * @param {{ unique?: boolean, where?: string }} [options]
 */
export function index(name, columns, options = {}) {
  if (!name || typeof name !== 'string') {
    throw new TypeError('index(name, columns) requires a non-empty index name');
  }
  if (!Array.isArray(columns) || columns.length === 0) {
    throw new TypeError('index(name, columns) requires a non-empty array of column names');
  }
  return Object.freeze({
    name,
    columns: columns.slice(),
    unique: Boolean(options.unique),
    where: options.where ?? null,
  });
}

/**
 * Normalizes a column config (from ColumnBuilder or decorator metadata) into a frozen ColumnMetadata object.
 * @param {string} propertyName
 * @param {any} raw
 * @param {'snake_case' | 'asis'} namingStrategy
 */
function normalizeColumn(propertyName, raw, namingStrategy) {
  assertSafeKey(propertyName);
  const cfg = isColumnBuilder(raw) ? raw.toConfig() : { ...(raw || {}) };
  let kind = normalizeColumnKind(cfg.kind ?? cfg.type);
  let generated = cfg.generated ?? null;
  let autoIncrement = Boolean(cfg.autoIncrement);

  if (generated === 'uuid') {
    generated = 'uuidv7';
    if (!cfg.kind && !cfg.type) kind = 'uuid';
  } else if (generated === 'increment' || generated === 'rowid') {
    autoIncrement = true;
    if (!cfg.kind && !cfg.type) kind = 'int';
  }

  const isCreatedAt = Boolean(cfg.isCreatedAt);
  const isUpdatedAt = Boolean(cfg.isUpdatedAt);
  const isDeletedAt = Boolean(cfg.isDeletedAt);
  const isVersion = Boolean(cfg.isVersion);

  if (isCreatedAt || isUpdatedAt) {
    kind = 'timestamp';
    generated = generated ?? 'now';
  }
  if (isDeletedAt) {
    kind = 'timestamp';
  }
  if (isVersion) {
    kind = 'int';
  }

  const explicitColName = cfg.columnName ?? cfg.name ?? null;
  const dbColumnName =
    explicitColName || (namingStrategy === 'asis' ? propertyName : toSnakeCase(propertyName));

  const hasDefault =
    cfg.hasDefault !== undefined
      ? Boolean(cfg.hasDefault)
      : Object.prototype.hasOwnProperty.call(cfg, 'default') ||
        Object.prototype.hasOwnProperty.call(cfg, 'defaultValue') ||
        isVersion;

  const defaultValue =
    cfg.defaultValue !== undefined
      ? cfg.defaultValue
      : cfg.default !== undefined
        ? cfg.default
        : isVersion
          ? 1
          : undefined;

  const primary = Boolean(cfg.primary || cfg.primaryKey);
  const nullable = primary
    ? false
    : cfg.nullable !== undefined
      ? Boolean(cfg.nullable)
      : isDeletedAt
        ? true
        : false;

  return {
    propertyName,
    columnName: dbColumnName,
    kind,
    primary,
    autoIncrement,
    generated,
    nullable,
    unique: Boolean(cfg.unique),
    hasDefault,
    defaultValue,
    select: cfg.select !== undefined ? Boolean(cfg.select) : true,
    length: cfg.length,
    precision: cfg.precision,
    scale: cfg.scale,
    enumValues: cfg.enumValues ?? cfg.enum ?? undefined,
    isCreatedAt,
    isUpdatedAt,
    isDeletedAt,
    isVersion,
    isForeignKey: Boolean(cfg.isForeignKey),
    references: cfg.references ?? null,
    nativeType: cfg.nativeType ?? undefined,
    comment: cfg.comment ?? undefined,
  };
}

/**
 * Normalizes a raw relation descriptor (from builder or decorator metadata).
 * @param {string} propertyName
 * @param {any} raw
 */
function normalizeRelation(propertyName, raw) {
  assertSafeKey(propertyName);
  const kindRaw = raw.kind ?? raw.type;
  /** @type {'oneToOne' | 'manyToOne' | 'oneToMany' | 'manyToMany'} */
  const kind = kindRaw;
  const targetThunk =
    typeof raw.target === 'function' && !hasOwnEntityMeta(raw.target)
      ? raw.target
      : typeof raw.targetFn === 'function'
        ? raw.targetFn
        : () => raw.target;

  const isOwning =
    kind === 'manyToOne'
      ? true
      : kind === 'oneToOne'
        ? raw.owner !== undefined
          ? Boolean(raw.owner)
          : !raw.mappedBy && !raw.inverseSide
        : kind === 'manyToMany'
          ? raw.owner !== undefined
            ? Boolean(raw.owner)
            : Boolean(raw.joinTable) || (!raw.mappedBy && !raw.inverseSide)
          : false;

  return {
    propertyName,
    kind,
    targetThunk,
    isOwning,
    foreignKey: raw.foreignKey ?? raw.joinColumn ?? (kind === 'manyToOne' || (kind === 'oneToOne' && isOwning) ? `${propertyName}Id` : null),
    joinColumnName: raw.joinColumnName ?? null,
    referencedColumnName: raw.referencedColumnName ?? null,
    mappedBy: raw.mappedBy ?? raw.inverseSide ?? null,
    joinTable: raw.joinTable ?? null,
    onDelete: raw.onDelete ?? null,
    onUpdate: raw.onUpdate ?? null,
    cascade: raw.cascade instanceof Set ? raw.cascade : normalizeCascade(raw.cascade),
    nullable: raw.nullable,
  };
}

/**
 * Normalized EntityMetadata representing either a `defineEntity(...)` definition or a decorated class.
 */
export class EntityMetadata {
  /**
   * @param {{
   *   name: string,
   *   table: string,
   *   schema?: string | null,
   *   target?: Function | null,
   *   rawColumns: Record<string, any>,
   *   rawRelations?: ((r: typeof relationFactoryHelpers) => Record<string, any>) | Record<string, any> | null,
   *   rawIndexes?: (() => any[]) | any[] | null,
   *   namingStrategy?: 'snake_case' | 'asis',
   *   source?: any,
   * }} config
   */
  constructor(config) {
    this[ENTITY_DEF_BRAND] = true;
    this[ENTITY_META] = this;
    this.isNormalizedEntity = true;
    this.name = config.name;
    this.table = config.table;
    this.schema = config.schema ?? null;
    this.target = config.target ?? null;
    this.source = config.source ?? this;
    /** @type {'snake_case' | 'asis'} */
    this.namingStrategy = config.namingStrategy ?? 'snake_case';
    this._hasExplicitNamingStrategy = Boolean(config.hasExplicitNamingStrategy);
    this._rawColumns = config.rawColumns || {};
    this._rawRelations = config.rawRelations || null;
    this._rawIndexes = config.rawIndexes || null;

    /** @type {Record<string, any>} */
    this.columns = Object.create(null);
    /** @type {Map<string, any>} */
    this._byProp = new Map();
    /** @type {Map<string, any>} */
    this._byCol = new Map();

    for (const [prop, rawCol] of Object.entries(this._rawColumns)) {
      const colMeta = normalizeColumn(prop, rawCol, this.namingStrategy);
      this.columns[prop] = colMeta;
      this._byProp.set(prop, colMeta);
      this._byCol.set(colMeta.columnName, colMeta);
    }

    /** @type {Record<string, any> | null} */
    this._relations = null;
    /** @type {any[] | null} */
    this._indexes = null;
    this._relationsResolved = false;
    this._fkSynthesized = false;
    this._fkSynthesizing = false;
  }

  /**
   * Resolves relation definitions lazily (safe for circular `() => OtherEntity` references).
   * @returns {Record<string, any>}
   */
  get relations() {
    if (!this._relations) {
      this._relations = Object.create(null);
      if (this._rawRelations) {
        const raw =
          typeof this._rawRelations === 'function'
            ? this._rawRelations(relationFactoryHelpers)
            : this._rawRelations;
        if (raw && typeof raw === 'object') {
          for (const [relProp, relDef] of Object.entries(raw)) {
            assertSafeKey(relProp);
            this._relations[relProp] = normalizeRelation(relProp, relDef);
          }
        }
      }
    }
    return this._relations;
  }

  /**
   * Synthesizes implicit FK columns for owning `manyToOne` / `oneToOne` relations
   * and attaches FK `references` metadata onto columns. Safe to call multiple times.
   */
  ensureRelationsFinalized() {
    if (this._fkSynthesized || this._fkSynthesizing) return;
    this._fkSynthesizing = true;
    let allResolved = true;
    try {
      const rels = this.relations;
      for (const rel of Object.values(rels)) {
        if ((rel.kind === 'manyToOne' || (rel.kind === 'oneToOne' && rel.isOwning)) && rel.foreignKey) {
          const fkProp = rel.foreignKey;
          let targetMeta = null;
          let targetPk = null;
          try {
            const targetEntity = rel.targetThunk();
            if (targetEntity) {
              targetMeta = resolveEntityMetadata(targetEntity, this.namingStrategy);
              const pks = targetMeta.getPrimaryColumns();
              targetPk = rel.referencedColumnName
                ? targetMeta.getColumn(rel.referencedColumnName)
                : (pks[0] ?? null);
            }
          } catch {
            // Target may not be resolvable yet if called prematurely (e.g. circular TDZ); will retry on next call
          }

          if (!targetMeta || !targetPk) {
            allResolved = false;
          }

          const refInfo = targetMeta && targetPk
            ? {
                entity: targetMeta.name,
                table: targetMeta.table,
                schema: targetMeta.schema ?? null,
                column: targetPk.columnName,
                property: targetPk.propertyName,
                onDelete: rel.onDelete ?? null,
                onUpdate: rel.onUpdate ?? null,
              }
            : null;

          const existing =
            this._byProp.get(fkProp) ??
            this._byCol.get(fkProp) ??
            (rel.joinColumnName ? this._byCol.get(rel.joinColumnName) : null) ??
            null;

          if (!existing) {
            const inferredKind = targetPk ? targetPk.kind : 'uuid';
            const defaultCamelProp = `${rel.propertyName}Id`;
            const useCamelProp =
              Boolean(rel.joinColumnName) &&
              fkProp === rel.joinColumnName &&
              toSnakeCase(defaultCamelProp) === rel.joinColumnName &&
              !this._byProp.has(defaultCamelProp);
            const resolvedFkProp = useCamelProp ? defaultCamelProp : fkProp;
            const fkCol = normalizeColumn(
              resolvedFkProp,
              {
                kind: inferredKind,
                columnName: rel.joinColumnName ?? undefined,
                length: targetPk?.length,
                precision: targetPk?.precision,
                scale: targetPk?.scale,
                nullable: rel.nullable !== undefined ? Boolean(rel.nullable) : true,
                unique: rel.kind === 'oneToOne',
                isForeignKey: true,
                references: refInfo,
              },
              this.namingStrategy
            );
            if (!targetPk) {
              fkCol._synthesizedUnresolved = true;
            }
            rel.foreignKey = fkCol.propertyName;
            this.columns[fkCol.propertyName] = fkCol;
            this._byProp.set(fkCol.propertyName, fkCol);
            this._byCol.set(fkCol.columnName, fkCol);
          } else {
            existing.isForeignKey = true;
            rel.foreignKey = existing.propertyName;
            if (targetPk && existing._synthesizedUnresolved) {
              existing.kind = targetPk.kind;
              existing.length = targetPk.length;
              existing.precision = targetPk.precision;
              existing.scale = targetPk.scale;
              delete existing._synthesizedUnresolved;
            }
            if (refInfo && !existing.references) {
              existing.references = refInfo;
            }
          }
        }
      }
      if (allResolved) {
        this._fkSynthesized = true;
      }
    } finally {
      this._fkSynthesizing = false;
    }
  }

  /**
   * Resolves declared indexes lazily.
   * @returns {Array<{ name: string, columns: string[], columnNames: string[], unique: boolean, where: string | null }>}
   */
  get indexes() {
    this.ensureRelationsFinalized();
    if (!this._indexes) {
      const raw =
        typeof this._rawIndexes === 'function'
          ? this._rawIndexes()
          : Array.isArray(this._rawIndexes)
            ? this._rawIndexes
            : [];
      this._indexes = raw.map((idx) => {
        const cols = Array.isArray(idx.columns) ? idx.columns : [idx.columns];
        const columnNames = cols.map((c) => {
          const colMeta = this.getColumn(c);
          return colMeta ? colMeta.columnName : (this.namingStrategy === 'asis' ? c : toSnakeCase(c));
        });
        const prefix = idx.unique && idx.autoPrefix === 'uq' ? 'uq' : 'idx';
        const resolvedName =
          idx.name && !idx.autoName
            ? idx.name
            : `${prefix}_${this.table}_${columnNames.join('_')}`;
        return {
          name: resolvedName,
          columns: cols.slice(),
          columnNames,
          unique: Boolean(idx.unique),
          where: idx.where ?? null,
        };
      });
    }
    return this._indexes;
  }

  /**
   * Returns all ColumnMetadata items (including synthesized relation FK columns).
   */
  getColumns() {
    this.ensureRelationsFinalized();
    return Array.from(this._byProp.values());
  }

  /**
   * Looks up a column by JS property name OR SQL column name.
   * @param {string} name
   */
  getColumn(name) {
    this.ensureRelationsFinalized();
    return this._byProp.get(name) ?? this._byCol.get(name) ?? null;
  }

  /**
   * Returns true if the entity has a column with the given property name or DB column name.
   * @param {string} name
   * @returns {boolean}
   */
  hasColumn(name) {
    return this.getColumn(name) !== null;
  }

  /**
   * Returns primary key column(s).
   */
  getPrimaryColumns() {
    return this.getColumns().filter((c) => c.primary);
  }

  /**
   * Returns the single primary key column (or throws if missing).
   */
  getPrimaryColumn() {
    const pks = this.getPrimaryColumns();
    if (pks.length === 0) {
      throw new Error(`Entity "${this.name}" does not define a primaryKey column.`);
    }
    return pks[0];
  }

  getDeletedAtColumn() {
    return this.getColumns().find((c) => c.isDeletedAt) ?? null;
  }

  getVersionColumn() {
    return this.getColumns().find((c) => c.isVersion) ?? null;
  }

  getCreatedAtColumn() {
    return this.getColumns().find((c) => c.isCreatedAt) ?? null;
  }

  getUpdatedAtColumn() {
    return this.getColumns().find((c) => c.isUpdatedAt) ?? null;
  }

  /**
   * Resolves a relation's target EntityMetadata + join info.
   * @param {string} relName
   */
  resolveRelation(relName) {
    this.ensureRelationsFinalized();
    assertSafeKey(relName);
    const rel = Object.hasOwn(this.relations, relName) ? this.relations[relName] : null;
    if (!rel) return null;
    const targetRaw = rel.targetThunk();
    const targetMeta = resolveEntityMetadata(targetRaw, this.namingStrategy);
    targetMeta.ensureRelationsFinalized();

    if (rel.kind === 'manyToOne' || (rel.kind === 'oneToOne' && rel.isOwning)) {
      const fkCol = this.getColumn(rel.foreignKey);
      let targetPk;
      if (rel.referencedColumnName) {
        targetPk = targetMeta.getColumn(rel.referencedColumnName);
        if (!targetPk) {
          throw new Error(
            `Referenced column "${rel.referencedColumnName}" not found on target entity "${targetMeta.name}" for relation "${this.name}.${relName}".`
          );
        }
      } else {
        targetPk = targetMeta.getPrimaryColumn();
      }
      return {
        ...rel,
        targetMeta,
        fkCol,
        targetPk,
      };
    }

    if (rel.kind === 'oneToMany' || (rel.kind === 'oneToOne' && !rel.isOwning)) {
      let inverseFkCol = null;
      let inverseRel = null;
      if (rel.mappedBy) {
        assertSafeKey(rel.mappedBy);
        inverseRel = Object.hasOwn(targetMeta.relations, rel.mappedBy) ? targetMeta.relations[rel.mappedBy] : null;
        if (inverseRel && inverseRel.foreignKey) {
          inverseFkCol = targetMeta.getColumn(inverseRel.foreignKey);
        } else {
          inverseFkCol = targetMeta.getColumn(rel.mappedBy);
        }
      }
      if (!inverseFkCol) {
        // Fallback: search target relations pointing back to this entity
        for (const cand of Object.values(targetMeta.relations)) {
          if ((cand.kind === 'manyToOne' || cand.kind === 'oneToOne') && cand.foreignKey) {
            try {
              const candTarget = resolveEntityMetadata(cand.targetThunk(), this.namingStrategy);
              if (candTarget.table === this.table) {
                inverseRel = cand;
                inverseFkCol = targetMeta.getColumn(cand.foreignKey);
                break;
              }
            } catch {
              // ignore
            }
          }
        }
      }
      if (!inverseFkCol) {
        throw new Error(
          `Cannot resolve inverse foreign key for relation "${this.name}.${relName}" (mappedBy="${rel.mappedBy}").`
        );
      }
      const refColName = inverseRel?.referencedColumnName ?? rel.referencedColumnName ?? null;
      let sourcePk;
      if (refColName) {
        sourcePk = this.getColumn(refColName);
        if (!sourcePk) {
          throw new Error(
            `Referenced column "${refColName}" not found on entity "${this.name}" for relation "${this.name}.${relName}".`
          );
        }
      } else {
        sourcePk = this.getPrimaryColumn();
      }
      return {
        ...rel,
        targetMeta,
        sourcePk,
        inverseFkCol,
      };
    }

    if (rel.kind === 'manyToMany') {
      const sourcePk = this.getPrimaryColumn();
      const targetPk = targetMeta.getPrimaryColumn();
      let joinTableName;
      let joinTableSchema = null;
      let joinColumn;
      let inverseJoinColumn;

      if (rel.isOwning) {
        const jt = rel.joinTable;
        if (typeof jt === 'string') {
          joinTableName = jt;
          joinTableSchema = this.schema ?? null;
          joinColumn = `${toSnakeCase(this.name)}_id`;
          inverseJoinColumn = `${toSnakeCase(targetMeta.name)}_id`;
        } else if (jt && typeof jt === 'object') {
          joinTableName = jt.name || `${this.table}_${targetMeta.table}`;
          joinTableSchema = jt.schema ?? this.schema ?? null;
          joinColumn = jt.joinColumn || `${toSnakeCase(this.name)}_id`;
          inverseJoinColumn = jt.inverseJoinColumn || `${toSnakeCase(targetMeta.name)}_id`;
        } else {
          joinTableName = `${this.table}_${targetMeta.table}`;
          joinTableSchema = this.schema ?? null;
          joinColumn = `${toSnakeCase(this.name)}_id`;
          inverseJoinColumn = `${toSnakeCase(targetMeta.name)}_id`;
        }
      } else {
        // Inverse ManyToMany: locate owning side on targetMeta
        const owningRel =
          rel.mappedBy && Object.hasOwn(targetMeta.relations, rel.mappedBy)
            ? targetMeta.relations[rel.mappedBy]
            : null;
        if (!owningRel) {
          throw new Error(
            `Cannot resolve owning ManyToMany side for "${this.name}.${relName}" (mappedBy="${rel.mappedBy}").`
          );
        }
        if (owningRel.kind !== 'manyToMany' || !owningRel.isOwning) {
          throw new Error(
            `Invalid ManyToMany configuration for "${this.name}.${relName}": target relation "${targetMeta.name}.${owningRel.propertyName}" is not an owning ManyToMany side (declare @JoinTable or joinTable on one side).`
          );
        }
        const owningResolved = targetMeta.resolveRelation(owningRel.propertyName);
        joinTableName = owningResolved.joinTableName;
        joinTableSchema = owningResolved.joinTableSchema ?? null;
        joinColumn = owningResolved.inverseJoinColumn;
        inverseJoinColumn = owningResolved.joinColumn;
      }

      return {
        ...rel,
        targetMeta,
        sourcePk,
        targetPk,
        joinTableName,
        joinTableSchema,
        joinColumn,
        inverseJoinColumn,
      };
    }

    return { ...rel, targetMeta };
  }

  /**
   * Converts this entity's columns into a @nulweld/schema ObjectSchema.
   * @param {{ includeHidden?: boolean }} [options]
   */
  toSchema(options = {}) {
    return entityToSchema(this, options);
  }

  /**
   * Creates a serializable descriptor for @nulweld/devtools and @nulweld/admin.
   */
  describe() {
    const cols = this.getColumns().map((c) => ({
      propertyName: c.propertyName,
      columnName: c.columnName,
      kind: c.kind,
      primary: c.primary,
      autoIncrement: c.autoIncrement,
      generated: c.generated,
      nullable: c.nullable,
      unique: c.unique,
      hasDefault: c.hasDefault,
      defaultValue: typeof c.defaultValue === 'function' ? '[function]' : c.defaultValue,
      select: c.select,
      length: c.length,
      precision: c.precision,
      scale: c.scale,
      enumValues: c.enumValues,
      isCreatedAt: c.isCreatedAt,
      isUpdatedAt: c.isUpdatedAt,
      isDeletedAt: c.isDeletedAt,
      isVersion: c.isVersion,
      isForeignKey: c.isForeignKey,
      references: c.references,
    }));

    const rels = Object.values(this.relations).map((r) => {
      let targetName = null;
      let targetTable = null;
      try {
        const tm = resolveEntityMetadata(r.targetThunk(), this.namingStrategy);
        targetName = tm.name;
        targetTable = tm.table;
      } catch {
        // unresolved
      }
      return {
        propertyName: r.propertyName,
        kind: r.kind,
        targetName,
        targetTable,
        isOwning: r.isOwning,
        foreignKey: r.foreignKey,
        mappedBy: r.mappedBy,
        onDelete: r.onDelete,
        onUpdate: r.onUpdate,
        cascade: Array.from(r.cascade),
      };
    });

    return {
      name: this.name,
      table: this.table,
      schema: this.schema,
      softDelete: Boolean(this.getDeletedAtColumn()),
      versioned: Boolean(this.getVersionColumn()),
      columns: cols,
      relations: rels,
      indexes: this.indexes.map((i) => ({
        name: i.name,
        columns: i.columns,
        columnNames: i.columnNames,
        unique: i.unique,
        where: i.where ?? null,
      })),
    };
  }
}

/**
 * Primary zero-compile entity definition API (`defineEntity({ name, table, columns, relations, indexes })`).
 * @param {{
 *   name: string,
 *   table?: string,
 *   schema?: string,
 *   columns: Record<string, ColumnBuilder | Record<string, any>>,
 *   relations?: ((r: typeof relationFactoryHelpers) => Record<string, any>) | Record<string, any>,
 *   indexes?: (() => any[]) | any[],
 *   namingStrategy?: 'snake_case' | 'asis',
 * }} config
 * @returns {EntityMetadata}
 */
export function defineEntity(config) {
  if (!config || typeof config !== 'object') {
    throw new TypeError('defineEntity(config) requires a configuration object');
  }
  if (!config.name || typeof config.name !== 'string') {
    throw new TypeError('defineEntity(config) requires a non-empty string `name`');
  }
  if (!config.columns || typeof config.columns !== 'object') {
    throw new TypeError(`defineEntity("${config.name}") requires a \`columns\` object`);
  }
  const table = config.table || toSnakeCase(config.name);
  return new EntityMetadata({
    name: config.name,
    table,
    schema: config.schema ?? null,
    target: null,
    rawColumns: config.columns,
    rawRelations: config.relations ?? null,
    rawIndexes: config.indexes ?? null,
    namingStrategy: config.namingStrategy ?? 'snake_case',
    hasExplicitNamingStrategy: config.namingStrategy !== undefined,
  });
}

/**
 * Merges a subclass column/relation metadata entry onto an inherited parent entry without
 * wiping parent column types, lengths, or relation kinds/targets.
 * @param {any} prev
 * @param {any} next
 */
function mergeDecoratedEntry(prev, next) {
  if (!prev || typeof prev !== 'object' || !next || typeof next !== 'object') {
    return next;
  }
  const prevCfg = isColumnBuilder(prev)
    ? prev.toConfig()
    : isRelationBuilder(prev) && typeof prev.toConfig === 'function'
      ? prev.toConfig()
      : prev;
  if (isColumnBuilder(next)) {
    const nextCfg = next.toConfig();
    const explicit = /** @type {Set<string> | undefined} */ (/** @type {any} */ (next)._explicit);
    const merged = { ...prevCfg, ...nextCfg };
    if (prevCfg.unique && !explicit?.has('unique')) merged.unique = true;
    if (prevCfg.primary && !explicit?.has('primary')) {
      merged.primary = true;
      merged.nullable = false;
    }
    if (prevCfg.autoIncrement && !explicit?.has('autoIncrement')) merged.autoIncrement = true;
    if (prevCfg.generated && !explicit?.has('generated')) merged.generated = prevCfg.generated;
    if (prevCfg.nullable !== undefined && !explicit?.has('nullable')) merged.nullable = prevCfg.nullable;
    if (prevCfg.select === false && !explicit?.has('select')) merged.select = false;
    if (prevCfg.columnName && !explicit?.has('columnName')) merged.columnName = prevCfg.columnName;
    if (prevCfg.hasDefault && !explicit?.has('defaultValue')) {
      merged.hasDefault = true;
      merged.defaultValue = prevCfg.defaultValue;
    }
    if (prevCfg.comment !== undefined && !explicit?.has('comment')) merged.comment = prevCfg.comment;
    if (nextCfg.kind !== undefined && nextCfg.type === undefined) delete merged.type;
    return merged;
  }
  const nextCfg =
    isRelationBuilder(next) && typeof next.toConfig === 'function' ? next.toConfig() : next;
  const merged = { ...prevCfg, ...nextCfg };
  if (nextCfg.type !== undefined && nextCfg.kind === undefined) {
    merged.kind = nextCfg.type;
  }
  return merged;
}

/**
 * Collects metadata stored via Symbol across a class and its prototype chain (base -> derived).
 * @param {Function} ctor
 * @param {symbol} sym
 */
function collectDecoratedMap(ctor, sym) {
  /** @type {Function[]} */
  const chain = [];
  let cur = ctor;
  while (cur && cur !== Function.prototype && cur !== Object.prototype) {
    chain.unshift(cur);
    cur = Object.getPrototypeOf(cur);
  }
  /** @type {Record<string, any>} */
  const merged = Object.create(null);
  for (const fn of chain) {
    const proto = /** @type {any} */ (fn).prototype;
    const sources = [
      proto && Object.prototype.hasOwnProperty.call(proto, sym) ? proto[sym] : undefined,
      Object.prototype.hasOwnProperty.call(fn, sym) ? /** @type {any} */ (fn)[sym] : undefined,
    ];
    for (const src of sources) {
      if (!src) continue;
      if (src instanceof Map) {
        for (const [k, v] of src.entries()) {
          const key = assertSafeKey(String(k));
          merged[key] = merged[key] !== undefined ? mergeDecoratedEntry(merged[key], v) : v;
        }
      } else if (Array.isArray(src)) {
        for (const item of src) {
          if (item && (item.propertyName || item.propertyKey || item.name)) {
            const key = assertSafeKey(String(item.propertyName ?? item.propertyKey ?? item.name));
            merged[key] = merged[key] !== undefined ? mergeDecoratedEntry(merged[key], item) : item;
          }
        }
      } else if (typeof src === 'object') {
        for (const [k, v] of Object.entries(src)) {
          const key = assertSafeKey(k);
          merged[key] = merged[key] !== undefined ? mergeDecoratedEntry(merged[key], v) : v;
        }
      }
    }
  }
  return merged;
}

/**
 * Collects index arrays stored via INDEXES_META across class & prototype chain.
 * @param {Function} ctor
 */
function collectDecoratedIndexes(ctor) {
  /** @type {Function[]} */
  const chain = [];
  let cur = ctor;
  while (cur && cur !== Function.prototype && cur !== Object.prototype) {
    chain.unshift(cur);
    cur = Object.getPrototypeOf(cur);
  }
  /** @type {any[]} */
  const out = [];
  for (const fn of chain) {
    const proto = /** @type {any} */ (fn).prototype;
    const sources = [
      proto && Object.prototype.hasOwnProperty.call(proto, INDEXES_META) ? proto[INDEXES_META] : undefined,
      Object.prototype.hasOwnProperty.call(fn, INDEXES_META) ? /** @type {any} */ (fn)[INDEXES_META] : undefined,
    ];
    for (const src of sources) {
      if (Array.isArray(src)) {
        for (const item of src) out.push(item);
      }
    }
  }
  return out;
}

/** @type {WeakMap<object, Map<string, EntityMetadata>>} */
const normalizedEntityCache = new WeakMap();

/**
 * Normalizes either a `defineEntity(...)` definition OR a `@Entity()`-decorated class
 * into the exact same `EntityMetadata` object.
 *
 * @param {any} entityOrClass
 * @param {'snake_case' | 'asis'} [namingStrategy='snake_case']
 * @returns {EntityMetadata}
 */
export function resolveEntityMetadata(entityOrClass, namingStrategy = 'snake_case') {
  if (!entityOrClass) {
    throw new TypeError('resolveEntityMetadata() received null/undefined entity');
  }
  if (entityOrClass instanceof EntityMetadata) {
    if (entityOrClass._hasExplicitNamingStrategy || entityOrClass.namingStrategy === namingStrategy) {
      return entityOrClass;
    }
    let cache = normalizedEntityCache.get(entityOrClass);
    if (!cache) {
      cache = new Map();
      normalizedEntityCache.set(entityOrClass, cache);
    }
    let alt = cache.get(namingStrategy);
    if (!alt) {
      alt = new EntityMetadata({
        name: entityOrClass.name,
        table: entityOrClass.table,
        schema: entityOrClass.schema,
        target: entityOrClass.target,
        rawColumns: entityOrClass._rawColumns,
        rawRelations: entityOrClass._rawRelations,
        rawIndexes: entityOrClass._rawIndexes,
        namingStrategy,
        source: entityOrClass,
      });
      cache.set(namingStrategy, alt);
    }
    return alt;
  }

  if (typeof entityOrClass === 'function') {
    const rawMeta = Object.hasOwn(entityOrClass, ENTITY_META)
      ? /** @type {any} */ (entityOrClass)[ENTITY_META]
      : entityOrClass.prototype && Object.hasOwn(entityOrClass.prototype, ENTITY_META)
        ? /** @type {any} */ (entityOrClass).prototype[ENTITY_META]
        : undefined;
    if (!rawMeta) {
      throw new TypeError(
        `Class "${entityOrClass.name || '(anonymous)'}" is not decorated with @Entity() (missing Symbol.for('nulweld.entity')).`
      );
    }

    const entityOpts = typeof rawMeta === 'string' ? { table: rawMeta } : rawMeta;
    const effectiveNamingStrategy = entityOpts.namingStrategy ?? namingStrategy;

    let cache = normalizedEntityCache.get(entityOrClass);
    if (!cache) {
      cache = new Map();
      normalizedEntityCache.set(entityOrClass, cache);
    }
    const existing = cache.get(effectiveNamingStrategy);
    if (existing) return existing;

    const name = entityOpts.name || entityOrClass.name || 'Entity';
    const table = entityOpts.table || toSnakeCase(name);
    const rawColumns = collectDecoratedMap(entityOrClass, COLUMNS_META);
    const rawRelations = collectDecoratedMap(entityOrClass, RELATIONS_META);
    const rawIndexes = collectDecoratedIndexes(entityOrClass);

    const meta = new EntityMetadata({
      name,
      table,
      schema: entityOpts.schema ?? null,
      target: entityOrClass,
      rawColumns,
      rawRelations,
      rawIndexes,
      namingStrategy: effectiveNamingStrategy,
      hasExplicitNamingStrategy: entityOpts.namingStrategy !== undefined,
      source: entityOrClass,
    });
    cache.set(effectiveNamingStrategy, meta);
    return meta;
  }

  throw new TypeError('Expected an entity created via defineEntity() or a class decorated with @Entity().');
}

/** @type {WeakMap<object, Map<string, symbol>>} */
const repoTokenCache = new WeakMap();

/**
 * Returns a deterministic DI injection token for a given Entity's Repository<T>.
 * Works identically for both `defineEntity(...)` objects and `@Entity()` classes.
 *
 * @param {any} entity
 * @param {string} [dataSourceName='default']
 * @returns {symbol}
 */
export function getRepositoryToken(entity, dataSourceName = 'default') {
  if (!entity || (typeof entity !== 'object' && typeof entity !== 'function')) {
    throw new TypeError('getRepositoryToken(Entity) requires a valid entity definition or class');
  }
  const meta = resolveEntityMetadata(entity);
  const keyTarget = meta.source ?? entity;
  let byDs = repoTokenCache.get(keyTarget);
  if (!byDs) {
    byDs = new Map();
    repoTokenCache.set(keyTarget, byDs);
  }
  let token = byDs.get(dataSourceName);
  if (!token) {
    token = Symbol(`nulweld.orm.repository:${dataSourceName}:${meta.name}`);
    byDs.set(dataSourceName, token);
  }
  return token;
}

/**
 * JSON.stringify replacer that rejects prototype-pollution keys (`__proto__`,
 * `constructor`, `prototype`) on both raw objects and values returned by custom `.toJSON()`.
 * @param {string} key
 * @param {unknown} value
 */
function safeJsonStringifyReplacer(key, value) {
  if (key !== '') {
    assertSafeKey(key);
  }
  if (value && typeof value === 'object' && Object.hasOwn(value, '__proto__')) {
    assertSafeKey('__proto__');
  }
  return value;
}

/**
 * JSON.parse reviver that strips prototype-pollution keys from hydrated JSON columns.
 * @param {string} key
 * @param {unknown} value
 */
function safeJsonReviver(key, value) {
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
    return undefined;
  }
  return value;
}

/**
 * Checks whether a decoded JSON value contains any own prototype-pollution key
 * (`__proto__`, `constructor`, `prototype`) anywhere in its object/array graph.
 * Zero-allocation fast path for clean payloads.
 * @param {unknown} value
 * @param {WeakSet<object>} [visited]
 * @returns {boolean}
 */
function hasForbiddenJsonKey(value, visited = new WeakSet()) {
  if (!value || typeof value !== 'object') return false;
  if (types.isDate(value) || Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return false;
  if (visited.has(value)) return false;
  visited.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (hasForbiddenJsonKey(value[i], visited)) return true;
    }
    return false;
  }

  if (
    Object.hasOwn(value, '__proto__') ||
    Object.hasOwn(value, 'constructor') ||
    Object.hasOwn(value, 'prototype')
  ) {
    return true;
  }

  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i += 1) {
    if (hasForbiddenJsonKey(/** @type {any} */ (value)[keys[i]], visited)) {
      return true;
    }
  }
  return false;
}

/**
 * Deep-clones a decoded JSON object/array graph stripping own `__proto__`, `constructor`,
 * and `prototype` keys while preserving shared DAG references and cycles safely.
 * @param {unknown} value
 * @param {WeakMap<object, unknown>} [clones]
 * @returns {unknown}
 */
function cloneSanitizedJsonValue(value, clones = new WeakMap()) {
  if (!value || typeof value !== 'object') return value;
  if (types.isDate(value) || Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return value;
  if (clones.has(value)) return clones.get(value);

  if (Array.isArray(value)) {
    const out = new Array(value.length);
    clones.set(value, out);
    for (let i = 0; i < value.length; i += 1) {
      out[i] = cloneSanitizedJsonValue(value[i], clones);
    }
    return out;
  }

  /** @type {Record<string, unknown>} */
  const clean = {};
  clones.set(value, clean);
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    clean[k] = cloneSanitizedJsonValue(/** @type {any} */ (value)[k], clones);
  }
  return clean;
}

/**
 * Recursively strips own prototype-pollution keys (`__proto__`, `constructor`, `prototype`)
 * from pre-decoded JSON objects/arrays returned by native PG/MySQL wire drivers.
 * Returns the original value untouched when no forbidden keys exist (zero-copy fast path).
 * @param {unknown} value
 * @returns {unknown}
 */
function sanitizeDecodedJsonValue(value) {
  if (!hasForbiddenJsonKey(value)) return value;
  return cloneSanitizedJsonValue(value);
}

/**
 * Serializes a JS property value for SQL binding according to column metadata and dialect.
 * @param {any} colDef
 * @param {unknown} value
 * @param {{ name: string }} dialect
 */
export function serializeColumnValue(colDef, value, dialect) {
  if (value === null || value === undefined) return null;
  switch (colDef.kind) {
    case 'boolean':
      return dialect.name === 'postgres' ? Boolean(value) : value ? 1 : 0;
    case 'json': {
      const encoded = JSON.stringify(value, safeJsonStringifyReplacer);
      if (encoded === undefined) {
        throw new TypeError(`Cannot serialize non-JSON value for json column "${colDef.propertyName ?? colDef.columnName ?? 'json'}"`);
      }
      return encoded;
    }
    case 'date':
    case 'datetime':
    case 'timestamp':
      if (dialect.name === 'mysql') {
        const dt = types.isDate(value)
          ? (value instanceof Date ? value : new Date(Date.prototype.getTime.call(value)))
          : fromIsoTimestamp(value);
        if (dt && !Number.isNaN(Date.prototype.getTime.call(dt))) {
          return dt;
        }
      }
      return toIsoTimestamp(value);
    case 'decimal': {
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
          throw new RangeError(
            `Cannot serialize non-finite number (${value}) for decimal column "${colDef.propertyName ?? colDef.columnName ?? 'decimal'}"`
          );
        }
        return value.toFixed(colDef.scale ?? 2);
      }
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed)) {
          throw new RangeError(
            `Invalid decimal value "${value}" for column "${colDef.propertyName ?? colDef.columnName ?? 'decimal'}"`
          );
        }
        return trimmed;
      }
      return String(value);
    }
    case 'bigint':
      if (typeof value === 'bigint') return value;
      if (typeof value === 'number' && !Number.isSafeInteger(value)) {
        throw new RangeError(
          `Cannot serialize non-safe integer (${value}) for bigint column "${colDef.propertyName ?? colDef.columnName ?? 'bigint'}"`
        );
      }
      return BigInt(/** @type {any} */ (value));
    case 'int': {
      const num = Number(value);
      if (!Number.isFinite(num)) {
        throw new RangeError(
          `Cannot serialize non-finite number (${value}) for int column "${colDef.propertyName ?? colDef.columnName ?? 'int'}"`
        );
      }
      return Math.trunc(num);
    }
    case 'float': {
      const num = Number(value);
      if (!Number.isFinite(num)) {
        throw new RangeError(
          `Cannot serialize non-finite number (${value}) for float column "${colDef.propertyName ?? colDef.columnName ?? 'float'}"`
        );
      }
      return num;
    }
    case 'blob':
      if (Buffer.isBuffer(value) || value instanceof Uint8Array) return value;
      if (ArrayBuffer.isView(value)) {
        return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      }
      if (typeof value === 'string') return Buffer.from(value);
      return value;
    default:
      return value;
  }
}

/**
 * Extracts column names from a query result's `fields` metadata that were already decoded from
 * native PostgreSQL JSON/JSONB (OIDs 114/3802) or MySQL JSON (type 0xf5) by the wire driver,
 * preventing double `JSON.parse()` on JSON string primitives like `"123"` or `"[1,2]"`.
 * @param {Array<Record<string, any>> | undefined} fields
 * @returns {Set<string> | null}
 */
export function extractDecodedJsonFields(fields) {
  if (!Array.isArray(fields) || fields.length === 0) return null;
  /** @type {Set<string> | null} */
  let set = null;
  for (const f of fields) {
    if (!f || typeof f.name !== 'string') continue;
    const pgOid = f.dataTypeOid ?? f.dataTypeID ?? f.type;
    const myType = f.columnType ?? f.type;
    if (pgOid === 114 || pgOid === 3802 || myType === 0xf5) {
      if (!set) set = new Set();
      set.add(f.name);
    }
  }
  return set;
}

/**
 * Hydrates a raw SQL row value back into its typed JS representation.
 * @param {any} colDef
 * @param {unknown} rawValue
 * @param {{ skipJsonParse?: boolean }} [opts]
 */
export function hydrateColumnValue(colDef, rawValue, opts = {}) {
  if (rawValue === null || rawValue === undefined) return null;
  switch (colDef.kind) {
    case 'boolean':
      if (typeof rawValue === 'boolean') return rawValue;
      if (typeof rawValue === 'number') return rawValue !== 0;
      return rawValue === '1' || rawValue === 'true' || rawValue === 't';
    case 'int':
      return typeof rawValue === 'number' ? rawValue : Number(rawValue);
    case 'bigint':
      return typeof rawValue === 'bigint' ? rawValue : BigInt(/** @type {any} */ (rawValue));
    case 'float':
      return typeof rawValue === 'number' ? rawValue : Number(rawValue);
    case 'decimal':
      if (typeof rawValue === 'number') {
        return rawValue.toFixed(colDef.scale ?? 2);
      }
      return String(rawValue);
    case 'json':
      if (typeof rawValue === 'string' && !opts.skipJsonParse) {
        try {
          return JSON.parse(rawValue, safeJsonReviver);
        } catch {
          return rawValue;
        }
      }
      return sanitizeDecodedJsonValue(rawValue);
    case 'date':
    case 'datetime':
    case 'timestamp':
      return fromIsoTimestamp(rawValue);
    case 'blob':
      if (Buffer.isBuffer(rawValue)) return rawValue;
      if (ArrayBuffer.isView(rawValue)) {
        return Buffer.from(new Uint8Array(rawValue.buffer, rawValue.byteOffset, rawValue.byteLength));
      }
      return rawValue;
    default:
      return rawValue;
  }
}

/**
 * Safely clones mutable static column defaults (arrays, plain objects, Dates, etc.)
 * so entity instances never share the same reference.
 * @template T
 * @param {T} val
 * @returns {T}
 */
export function cloneColumnDefault(val) {
  if (val === null || typeof val !== 'object') return val;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(val);
    } catch {}
  }
  if (Array.isArray(val)) {
    return /** @type {any} */ (val.map((item) => cloneColumnDefault(item)));
  }
  if (types.isDate(val)) {
    return /** @type {any} */ (new Date(Date.prototype.getTime.call(val)));
  }
  return /** @type {any} */ ({ ...val });
}

/**
 * Generates an automatic value for a column on insert when omitted.
 * @param {any} colDef
 * @param {Date} now
 */
export function generateColumnDefault(colDef, now) {
  if (colDef.isCreatedAt || colDef.isUpdatedAt) {
    return now;
  }
  if (colDef.generated === 'uuidv7') {
    return generateUuidV7();
  }
  if (colDef.generated === 'uuidv4') {
    return generateUuidV4();
  }
  if (colDef.hasDefault) {
    return typeof colDef.defaultValue === 'function'
      ? colDef.defaultValue()
      : cloneColumnDefault(colDef.defaultValue);
  }
  if (colDef.isVersion) {
    return 1;
  }
  return undefined;
}

/**
 * Hydrates a raw DB row object into an entity object (or class instance if decorated class).
 * @param {EntityMetadata} meta
 * @param {Record<string, unknown>} row
 * @param {string} [prefix='']
 * @param {{ allowAllNull?: boolean, skipJsonParse?: boolean, decodedJsonFields?: Set<string> | null }} [opts]
 */
export function hydrateEntityRow(meta, row, prefix = '', opts = {}) {
  const target = meta.target ? new /** @type {any} */ (meta.target)() : {};
  let hasAnyValue = false;
  const decodedJsonFields = opts.decodedJsonFields ?? null;
  for (const colDef of meta.getColumns()) {
    const key = prefix ? `${prefix}${colDef.columnName}` : colDef.columnName;
    if (Object.prototype.hasOwnProperty.call(row, key)) {
      const skipJsonParse = Boolean(opts.skipJsonParse || (decodedJsonFields && decodedJsonFields.has(key)));
      const val = hydrateColumnValue(colDef, row[key], { skipJsonParse });
      if (val !== null) hasAnyValue = true;
      target[colDef.propertyName] = val;
    } else if (!prefix && Object.prototype.hasOwnProperty.call(row, colDef.propertyName)) {
      const skipJsonParse = Boolean(
        opts.skipJsonParse || (decodedJsonFields && decodedJsonFields.has(colDef.propertyName))
      );
      const val = hydrateColumnValue(colDef, row[colDef.propertyName], { skipJsonParse });
      if (val !== null) hasAnyValue = true;
      target[colDef.propertyName] = val;
    } else if (meta.target && colDef.select === false) {
      delete target[colDef.propertyName];
    }
  }
  if (prefix && !hasAnyValue && !opts.allowAllNull) return null;
  return target;
}
