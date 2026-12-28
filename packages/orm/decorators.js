// @ts-check
/**
 * TypeORM-style Entity, Column, Relation, and Index decorators for `@nulweld/orm`.
 *
 * Zero external dependencies, zero `reflect-metadata`.
 * Writes exclusively to the shared `Symbol.for('nulweld.*')` symbols in `metadata.js`,
 * matching `@nulweld/server/decorators.js` conventions 100% so decorated entity classes
 * work identically across `@nulweld/orm`, `@nulweld/server`, `@nulweld/admin`, and `@nulweld/devtools`.
 */

import {
  ENTITY_META,
  COLUMNS_META,
  RELATIONS_META,
  INDEXES_META,
  COLUMN_BUILDER_BRAND,
} from './metadata.js';
import { assertSafeKey } from './utils.js';

// ---------------------------------------------------------------------------
// Internal Own-Metadata Helpers (Inheritance-Safe)
// ---------------------------------------------------------------------------

/**
 * Resolves a decorator target (prototype or constructor) to the class constructor.
 * @param {any} target
 * @returns {Function}
 */
function resolveMetaTarget(target) {
  if (typeof target === 'function') return target;
  if (target && typeof target === 'object' && typeof target.constructor === 'function') {
    return target.constructor;
  }
  throw new TypeError('ORM decorator target must be a class constructor or prototype');
}

/**
 * Reads an OWN metadata symbol from `ctor` (never inherits parent's mutable object!).
 * @param {Function} ctor
 * @param {symbol} sym
 * @returns {any}
 */
function getOwnMeta(ctor, sym) {
  return Object.prototype.hasOwnProperty.call(ctor, sym) ? /** @type {any} */ (ctor)[sym] : undefined;
}

/**
 * Writes an OWN non-enumerable metadata symbol onto `ctor`.
 * @param {Function} ctor
 * @param {symbol} sym
 * @param {any} value
 */
function setOwnMeta(ctor, sym, value) {
  Object.defineProperty(ctor, sym, {
    value,
    enumerable: false,
    writable: true,
    configurable: true,
  });
}

/**
 * Merges a shallow patch onto a class's OWN metadata object.
 * @param {any} target
 * @param {symbol} sym
 * @param {Record<string, any>} patch
 */
function mergeClassMeta(target, sym, patch) {
  const ctor = resolveMetaTarget(target);
  const prev = getOwnMeta(ctor, sym);
  const next = prev && typeof prev === 'object' ? { ...prev, ...patch } : { ...patch };
  setOwnMeta(ctor, sym, next);
  return next;
}

/**
 * Exact check for direct bare decorator invocation (`@Column`, `@CreateDateColumn`, etc.)
 * vs factory invocation (`@Column('varchar')`, `@Column({ nullable: true })`).
 * @param {any[]} args
 * @param {'class' | 'member'} kind
 * @returns {boolean}
 */
function isDirectDecoratorCall(args, kind) {
  if (args.length === 0) return false;
  const target = args[0];
  if (kind === 'class') {
    return (
      args.length === 1 &&
      typeof target === 'function' &&
      Boolean(target.prototype && target.prototype.constructor === target)
    );
  }
  if (args.length < 2 || args.length > 3) return false;
  const propKey = args[1];
  if (typeof propKey !== 'string' && typeof propKey !== 'symbol') return false;
  if (
    target &&
    typeof target === 'object' &&
    Object.prototype.hasOwnProperty.call(target, 'constructor') &&
    typeof target.constructor === 'function' &&
    target.constructor.prototype === target
  ) {
    return true;
  }
  if (typeof target === 'function' && target.prototype && target.prototype.constructor === target) {
    return args.length === 2 || args[2] === undefined || typeof args[2] === 'object';
  }
  return false;
}

/**
 * Records or merges an ORM column definition on the target class constructor (`COLUMNS_META`).
 * @param {any} target
 * @param {string | symbol} propertyKey
 * @param {Record<string, any>} colDef
 */
function addOrmColumn(target, propertyKey, colDef) {
  const ctor = resolveMetaTarget(target);
  const existing = getOwnMeta(ctor, COLUMNS_META);
  const map = existing && typeof existing === 'object' ? existing : Object.create(null);
  const key = assertSafeKey(String(propertyKey));
  const prev = map[key] && typeof map[key] === 'object' ? map[key] : null;
  const isBuilder = Boolean(/** @type {any} */ (colDef)[COLUMN_BUILDER_BRAND]);
  if (isBuilder) {
    if (prev) {
      const prevCfg = /** @type {any} */ (prev)[COLUMN_BUILDER_BRAND] ? prev.toConfig() : prev;
      const nextCfg = colDef.toConfig();
      const explicit = /** @type {Set<string> | undefined} */ (/** @type {any} */ (colDef)._explicit);
      const merged = { ...nextCfg };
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
      map[key] = merged;
    } else {
      map[key] = colDef;
    }
  } else if (prev && /** @type {any} */ (prev)[COLUMN_BUILDER_BRAND]) {
    const merged = { ...prev.toConfig(), ...colDef };
    if (colDef.type !== undefined && colDef.kind === undefined) {
      merged.kind = colDef.type;
    }
    map[key] = merged;
  } else if (prev) {
    const merged = { ...prev, ...colDef };
    if (colDef.type !== undefined && colDef.kind === undefined) {
      merged.kind = colDef.type;
    }
    map[key] = merged;
  } else {
    map[key] = colDef;
  }
  setOwnMeta(ctor, COLUMNS_META, map);
  return map;
}

/**
 * Records or merges an ORM relation definition on the target class constructor (`RELATIONS_META`).
 * Merging ensures `@JoinColumn` / `@JoinTable` work regardless of stacking order above/below
 * `@ManyToOne` / `@OneToOne` / `@ManyToMany`.
 * @param {any} target
 * @param {string | symbol} propertyKey
 * @param {Record<string, any>} relPatch
 */
function mergeOrmRelation(target, propertyKey, relPatch) {
  const ctor = resolveMetaTarget(target);
  const existing = getOwnMeta(ctor, RELATIONS_META);
  const map = existing && typeof existing === 'object' ? existing : Object.create(null);
  const key = assertSafeKey(String(propertyKey));
  const prev = map[key] && typeof map[key] === 'object' ? map[key] : null;
  map[key] = prev ? { ...prev, ...relPatch } : { ...relPatch };
  setOwnMeta(ctor, RELATIONS_META, map);
  return map;
}

/**
 * Records an ORM index definition on the target class constructor (`INDEXES_META`).
 * @param {any} target
 * @param {{ name: string, columns: string[], unique?: boolean, where?: string | null }} idxDef
 */
function addOrmIndex(target, idxDef) {
  const ctor = resolveMetaTarget(target);
  const existing = getOwnMeta(ctor, INDEXES_META);
  const list = Array.isArray(existing) ? existing : [];
  list.push(idxDef);
  setOwnMeta(ctor, INDEXES_META, list);
  return list;
}

/**
 * Extracts an inverse property name from a string (`'order'`) or TypeORM-style arrow
 * selector (`(item) => item.order`) via a Proxy (zero `eval`/`new Function`).
 * @param {string | ((obj: any) => any) | undefined | null} inverseSide
 * @returns {string | null}
 */
function resolveInverseSide(inverseSide) {
  if (typeof inverseSide === 'string') return inverseSide;
  if (typeof inverseSide === 'function') {
    /** @type {string | null} */
    let accessed = null;
    const proxy = new Proxy(
      {},
      {
        get(_target, prop) {
          if (typeof prop === 'string' && accessed === null) {
            accessed = prop;
          }
          return undefined;
        },
      },
    );
    try {
      const result = inverseSide(proxy);
      if (typeof result === 'string') return result;
    } catch {
      // Fall back to first accessed property
    }
    return accessed;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Entity Decorator
// ---------------------------------------------------------------------------

/**
 * Marks a class as an `@nulweld/orm` database entity (`Symbol.for('nulweld.entity')`).
 * Supports `@Entity`, `@Entity()`, `@Entity('orders')`, `@Entity({ name, table, schema })`.
 * @param {string | { name?: string, table?: string, schema?: string } | Function} [nameOrOptions]
 */
export function Entity(nameOrOptions) {
  if (isDirectDecoratorCall(Array.from(arguments), 'class')) {
    const target = /** @type {Function} */ (nameOrOptions);
    mergeClassMeta(target, ENTITY_META, { name: target.name });
    return;
  }
  return (/** @type {any} */ target) => {
    const opts =
      typeof nameOrOptions === 'string'
        ? { table: nameOrOptions }
        : nameOrOptions && typeof nameOrOptions === 'object'
          ? nameOrOptions
          : {};
    mergeClassMeta(target, ENTITY_META, {
      ...opts,
      name: opts.name ?? target.name,
    });
  };
}

// ---------------------------------------------------------------------------
// Column Decorators
// ---------------------------------------------------------------------------

/**
 * Declares an ORM table column (`Symbol.for('nulweld.columns')`).
 * Supports `@Column`, `@Column()`, `@Column('varchar')`, `@Column('varchar', { length: 64 })`,
 * `@Column({ type: 'decimal', precision: 12, scale: 2 })`, or `@Column(col.varchar(64))`.
 * @param {string | Record<string, any>} [typeOrOptions]
 * @param {Record<string, any>} [extraOptions]
 */
export function Column(typeOrOptions, extraOptions) {
  if (isDirectDecoratorCall(Array.from(arguments), 'member')) {
    addOrmColumn(arguments[0], arguments[1], {});
    return;
  }
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    let colDef;
    if (
      typeOrOptions &&
      typeof typeOrOptions === 'object' &&
      /** @type {any} */ (typeOrOptions)[COLUMN_BUILDER_BRAND]
    ) {
      colDef = typeOrOptions;
    } else if (typeof typeOrOptions === 'string') {
      colDef = { ...(extraOptions || {}), type: typeOrOptions };
    } else {
      colDef = { ...(typeOrOptions || {}) };
    }
    addOrmColumn(target, propertyKey, colDef);
  };
}

/**
 * Declares an ORM primary key column (non-generated unless configured).
 * Supports `@PrimaryColumn`, `@PrimaryColumn()`, `@PrimaryColumn('varchar', opts)`, `@PrimaryColumn(opts)`.
 * @param {string | Record<string, any>} [typeOrOptions]
 * @param {Record<string, any>} [extraOptions]
 */
export function PrimaryColumn(typeOrOptions, extraOptions) {
  if (isDirectDecoratorCall(Array.from(arguments), 'member')) {
    addOrmColumn(arguments[0], arguments[1], {
      type: 'text',
      primary: true,
      nullable: false,
    });
    return;
  }
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    const base =
      typeof typeOrOptions === 'string'
        ? { ...(extraOptions || {}), type: typeOrOptions }
        : { ...(typeOrOptions || {}) };
    addOrmColumn(target, propertyKey, {
      type: 'text',
      ...base,
      primary: true,
      nullable: false,
    });
  };
}

/**
 * Declares an auto-generated ORM primary key column.
 * Supports `@PrimaryGeneratedColumn`, `@PrimaryGeneratedColumn()`,
 * `@PrimaryGeneratedColumn('increment' | 'uuid' | 'uuidv4' | 'uuidv7')`, or options object.
 * @param {'increment' | 'uuid' | 'uuidv4' | 'uuidv7' | Record<string, any>} [strategyOrOptions='increment']
 * @param {Record<string, any>} [extraOptions]
 */
export function PrimaryGeneratedColumn(strategyOrOptions = 'increment', extraOptions) {
  if (isDirectDecoratorCall(Array.from(arguments), 'member')) {
    addOrmColumn(arguments[0], arguments[1], {
      type: 'int',
      primary: true,
      nullable: false,
      autoIncrement: true,
      generated: 'increment',
    });
    return;
  }
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    const isObj = typeof strategyOrOptions === 'object' && strategyOrOptions !== null;
    const opts = isObj ? strategyOrOptions : extraOptions || {};
    const strategy = isObj ? (opts.strategy ?? opts.generated ?? 'increment') : strategyOrOptions;

    if (strategy === 'uuid' || strategy === 'uuidv7' || strategy === 'uuidv4') {
      addOrmColumn(target, propertyKey, {
        ...opts,
        type: opts.type ?? 'uuid',
        primary: true,
        nullable: false,
        generated: strategy === 'uuid' ? 'uuidv7' : strategy,
      });
    } else {
      addOrmColumn(target, propertyKey, {
        ...opts,
        type: opts.type ?? 'int',
        primary: true,
        nullable: false,
        autoIncrement: true,
        generated: 'increment',
      });
    }
  };
}

/**
 * Declares an automatic creation timestamp column (`createdAt`).
 * @param {...any} args
 */
export function CreateDateColumn(...args) {
  if (isDirectDecoratorCall(args, 'member')) {
    addOrmColumn(args[0], args[1], {
      type: 'timestamp',
      nullable: false,
      isCreatedAt: true,
      generated: 'now',
    });
    return;
  }
  const opts = args[0] && typeof args[0] === 'object' ? args[0] : {};
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    addOrmColumn(target, propertyKey, {
      ...opts,
      type: opts.type ?? 'timestamp',
      nullable: opts.nullable ?? false,
      isCreatedAt: true,
      generated: opts.generated ?? 'now',
    });
  };
}

/**
 * Declares an automatic update timestamp column (`updatedAt`).
 * @param {...any} args
 */
export function UpdateDateColumn(...args) {
  if (isDirectDecoratorCall(args, 'member')) {
    addOrmColumn(args[0], args[1], {
      type: 'timestamp',
      nullable: false,
      isUpdatedAt: true,
      generated: 'now',
    });
    return;
  }
  const opts = args[0] && typeof args[0] === 'object' ? args[0] : {};
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    addOrmColumn(target, propertyKey, {
      ...opts,
      type: opts.type ?? 'timestamp',
      nullable: opts.nullable ?? false,
      isUpdatedAt: true,
      generated: opts.generated ?? 'now',
    });
  };
}

/**
 * Declares a soft-delete timestamp column (`deletedAt`).
 * @param {...any} args
 */
export function DeleteDateColumn(...args) {
  if (isDirectDecoratorCall(args, 'member')) {
    addOrmColumn(args[0], args[1], {
      type: 'timestamp',
      nullable: true,
      isDeletedAt: true,
    });
    return;
  }
  const opts = args[0] && typeof args[0] === 'object' ? args[0] : {};
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    addOrmColumn(target, propertyKey, {
      ...opts,
      type: opts.type ?? 'timestamp',
      nullable: opts.nullable ?? true,
      isDeletedAt: true,
    });
  };
}

/**
 * Declares an optimistic-locking version column (`isVersion: true`, default `1`).
 * @param {...any} args
 */
export function VersionColumn(...args) {
  if (isDirectDecoratorCall(args, 'member')) {
    addOrmColumn(args[0], args[1], {
      type: 'int',
      nullable: false,
      default: 1,
      isVersion: true,
    });
    return;
  }
  const opts = args[0] && typeof args[0] === 'object' ? args[0] : {};
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    addOrmColumn(target, propertyKey, {
      ...opts,
      type: 'int',
      nullable: false,
      default: opts.default ?? 1,
      isVersion: true,
    });
  };
}

// ---------------------------------------------------------------------------
// Index & Unique Decorators
// ---------------------------------------------------------------------------

/**
 * Declares a database index on an entity class or property (`Symbol.for('nulweld.indexes')`).
 * Supports:
 * - Class-level: `@Index('idx_name', ['colA', 'colB'], { unique: true })` or `@Index(['colA', 'colB'], opts)`
 * - Property-level: `@Index`, `@Index()`, `@Index({ unique: true })`, `@Index('idx_email', { unique: true })`
 * @param {any} [nameOrColumnsOrOptions]
 * @param {any} [columnsOrOptions]
 * @param {Record<string, any>} [extraOptions]
 */
export function Index(nameOrColumnsOrOptions, columnsOrOptions, extraOptions) {
  if (isDirectDecoratorCall(Array.from(arguments), 'member')) {
    const target = arguments[0];
    const propertyKey = String(arguments[1]);
    addOrmIndex(target, {
      name: null,
      autoName: true,
      columns: [propertyKey],
      unique: false,
      where: null,
    });
    return;
  }

  return (/** @type {any} */ target, /** @type {string | symbol | undefined} */ propertyKey) => {
    if (propertyKey !== undefined) {
      const prop = String(propertyKey);
      /** @type {string | null} */
      let name = null;
      /** @type {Record<string, any>} */
      let opts = {};
      if (typeof nameOrColumnsOrOptions === 'string') {
        name = nameOrColumnsOrOptions;
        if (columnsOrOptions && typeof columnsOrOptions === 'object') opts = columnsOrOptions;
      } else if (nameOrColumnsOrOptions && typeof nameOrColumnsOrOptions === 'object') {
        opts = nameOrColumnsOrOptions;
        if (typeof opts.name === 'string' && opts.name.length > 0) {
          name = opts.name;
        }
      }
      addOrmIndex(target, {
        name,
        autoName: name === null,
        columns: [prop],
        unique: Boolean(opts.unique),
        where: opts.where ?? null,
      });
      return;
    }

    /** @type {string | null} */
    let name;
    /** @type {string[]} */
    let columns;
    /** @type {Record<string, any>} */
    let opts = {};

    if (typeof nameOrColumnsOrOptions === 'string') {
      name = nameOrColumnsOrOptions;
      columns = Array.isArray(columnsOrOptions) ? columnsOrOptions.slice() : [];
      opts = extraOptions && typeof extraOptions === 'object' ? extraOptions : {};
    } else if (Array.isArray(nameOrColumnsOrOptions)) {
      columns = nameOrColumnsOrOptions.slice();
      opts = columnsOrOptions && typeof columnsOrOptions === 'object' ? columnsOrOptions : {};
      name = typeof opts.name === 'string' && opts.name.length > 0 ? opts.name : null;
    } else {
      throw new TypeError('@Index() at class level requires a column list, e.g. @Index("idx_name", ["colA", "colB"])');
    }

    addOrmIndex(target, {
      name,
      autoName: name === null,
      columns,
      unique: Boolean(opts.unique),
      where: opts.where ?? null,
    });
  };
}

/**
 * Declares a UNIQUE constraint/index on an entity class or column property.
 * Supports:
 * - Class-level: `@Unique('uq_name', ['tenantId', 'code'])` or `@Unique(['tenantId', 'code'])`
 * - Property-level: `@Unique`, `@Unique()`, `@Unique('uq_email')`
 * @param {any} [nameOrColumns]
 * @param {string[]} [maybeColumns]
 */
export function Unique(nameOrColumns, maybeColumns) {
  if (isDirectDecoratorCall(Array.from(arguments), 'member')) {
    const target = arguments[0];
    const propertyKey = String(arguments[1]);
    addOrmColumn(target, propertyKey, { unique: true });
    return;
  }

  return (/** @type {any} */ target, /** @type {string | symbol | undefined} */ propertyKey) => {
    if (propertyKey !== undefined) {
      const prop = String(propertyKey);
      if (typeof nameOrColumns === 'string' && nameOrColumns.length > 0) {
        addOrmIndex(target, {
          name: nameOrColumns,
          autoName: false,
          columns: [prop],
          unique: true,
          where: null,
        });
      } else {
        addOrmColumn(target, prop, { unique: true });
      }
      return;
    }

    /** @type {string | null} */
    let name;
    /** @type {string[]} */
    let columns;

    if (typeof nameOrColumns === 'string') {
      name = nameOrColumns;
      columns = Array.isArray(maybeColumns) ? maybeColumns.slice() : [];
    } else if (Array.isArray(nameOrColumns)) {
      columns = nameOrColumns.slice();
      name = null;
    } else {
      throw new TypeError('@Unique() at class level requires a column list, e.g. @Unique("uq_name", ["tenantId", "code"])');
    }

    addOrmIndex(target, {
      name,
      autoName: name === null,
      autoPrefix: 'uq',
      columns,
      unique: true,
      where: null,
    });
  };
}

// ---------------------------------------------------------------------------
// Relation & JoinColumn / JoinTable Decorators
// ---------------------------------------------------------------------------

/**
 * Factory for ORM relation decorators (`@ManyToOne`, `@OneToMany`, `@OneToOne`, `@ManyToMany`).
 * @param {'oneToOne' | 'manyToOne' | 'oneToMany' | 'manyToMany'} kind
 */
function createRelationDecorator(kind) {
  /**
   * @param {(() => any) | any} targetFn
   * @param {string | ((obj: any) => any) | Record<string, any>} [inverseSideOrOptions]
   * @param {Record<string, any>} [extraOptions]
   */
  return function relationDecorator(targetFn, inverseSideOrOptions, extraOptions) {
    return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
      /** @type {Record<string, any>} */
      let opts = {};
      /** @type {string | null} */
      let mappedBy = null;

      if (typeof inverseSideOrOptions === 'string' || typeof inverseSideOrOptions === 'function') {
        mappedBy = resolveInverseSide(/** @type {string | ((obj: any) => any)} */ (inverseSideOrOptions));
        opts = extraOptions && typeof extraOptions === 'object' ? { ...extraOptions } : {};
      } else if (inverseSideOrOptions && typeof inverseSideOrOptions === 'object') {
        opts = { ...inverseSideOrOptions };
      }

      if (mappedBy && !opts.mappedBy && !opts.inverseSide) {
        opts.mappedBy = mappedBy;
      }

      mergeOrmRelation(target, propertyKey, {
        ...opts,
        kind,
        target: typeof targetFn === 'function' ? targetFn : () => targetFn,
      });
    };
  };
}

export const ManyToOne = createRelationDecorator('manyToOne');
export const OneToMany = createRelationDecorator('oneToMany');
export const OneToOne = createRelationDecorator('oneToOne');
export const ManyToMany = createRelationDecorator('manyToMany');

/**
 * Configures the owning join column for a `@ManyToOne` or `@OneToOne` relation.
 * Supports `@JoinColumn`, `@JoinColumn()`, `@JoinColumn('customer_id')`,
 * or `@JoinColumn({ name: 'customer_id', referencedColumnName?: 'id', foreignKey?: 'customerId' })`.
 * Safe regardless of whether placed above or below `@ManyToOne` / `@OneToOne`.
 * @param {string | { name?: string, foreignKey?: string, referencedColumnName?: string }} [nameOrOptions]
 */
export function JoinColumn(nameOrOptions) {
  if (isDirectDecoratorCall(Array.from(arguments), 'member')) {
    mergeOrmRelation(arguments[0], arguments[1], { owner: true });
    return;
  }
  const opts =
    typeof nameOrOptions === 'string'
      ? { name: nameOrOptions }
      : nameOrOptions && typeof nameOrOptions === 'object'
        ? nameOrOptions
        : {};
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    /** @type {Record<string, any>} */
    const patch = { owner: true };
    if (opts.foreignKey) {
      patch.foreignKey = opts.foreignKey;
    }
    if (opts.name) {
      patch.joinColumnName = opts.name;
      if (!patch.foreignKey) {
        patch.joinColumn = opts.name;
      }
    }
    if (opts.referencedColumnName) {
      patch.referencedColumnName = opts.referencedColumnName;
    }
    mergeOrmRelation(target, propertyKey, patch);
  };
}

/**
 * Configures the join table for an owning `@ManyToMany` relation.
 * @param {string | { name?: string, joinColumn?: string, inverseJoinColumn?: string }} [nameOrOptions]
 */
export function JoinTable(nameOrOptions) {
  if (isDirectDecoratorCall(Array.from(arguments), 'member')) {
    mergeOrmRelation(arguments[0], arguments[1], { owner: true, joinTable: true });
    return;
  }
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    mergeOrmRelation(target, propertyKey, {
      owner: true,
      joinTable: nameOrOptions ?? true,
    });
  };
}
