// @ts-check
import { assertSafeNativeType } from '../utils.js';

/**
 * @typedef {object} ColumnTypeDef
 * @property {string} [kind]
 * @property {string} [type]
 * @property {number} [length]
 * @property {number} [precision]
 * @property {number} [scale]
 * @property {readonly string[]} [values]
 * @property {readonly string[]} [enumValues]
 * @property {readonly string[]} [enum]
 * @property {boolean} [autoIncrement]
 * @property {boolean} [primary]
 * @property {boolean} [primaryKey]
 * @property {string} [nativeType]
 */

/**
 * Validate and quote a PostgreSQL identifier using double quotes.
 * Escapes embedded double quotes by doubling them and rejects NUL bytes.
 * @param {string} name
 * @returns {string}
 */
function quotePgIdent(name) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new TypeError('SQL identifier must be a non-empty string');
  }
  if (name.includes('\0')) {
    throw new TypeError('SQL identifier must not contain NUL bytes');
  }
  return '"' + name.replace(/"/g, '""') + '"';
}

/**
 * Validate a non-negative safe integer for LIMIT / OFFSET clauses.
 * @param {number} value
 * @param {string} label
 * @returns {number}
 */
function assertNonNegativeInt(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

/**
 * PostgreSQL SQL dialect implementation.
 */
export class PostgresDialect {
  constructor() {
    /** @type {'postgres'} */
    this.name = 'postgres';
    /** @type {boolean} */
    this.supportsReturning = true;
    /** @type {boolean} */
    this.supportsTransactionalDdl = true;
  }

  /**
   * Quote an identifier (table, column, constraint, savepoint, etc.).
   * @param {string} name
   * @returns {string}
   */
  quoteIdent(name) {
    return quotePgIdent(name);
  }

  /**
   * Return 1-based parameter placeholder (`$1`, `$2`, ...).
   * @param {number} index1Based
   * @returns {string}
   */
  placeholder(index1Based) {
    if (typeof index1Based !== 'number' || !Number.isSafeInteger(index1Based) || index1Based < 1) {
      throw new RangeError('Placeholder index must be a positive safe integer (>= 1)');
    }
    return `$${index1Based}`;
  }

  /**
   * Map a portable ORM column definition to a PostgreSQL SQL column type.
   * @param {ColumnTypeDef | string} colDef
   * @returns {string}
   */
  mapColumnType(colDef) {
    /** @type {ColumnTypeDef} */
    const def = typeof colDef === 'string' ? { type: colDef } : (colDef || { type: 'text' });
    if (def.nativeType !== undefined && def.nativeType !== null) {
      return assertSafeNativeType(def.nativeType);
    }

    const type = String(def.kind ?? def.type ?? 'text').toLowerCase();

    if (def.autoIncrement) {
      if (type === 'bigint' || type === 'bigserial' || type === 'int8') return 'BIGSERIAL';
      if (type === 'smallint' || type === 'smallserial' || type === 'int2') return 'SMALLSERIAL';
      return 'SERIAL';
    }

    switch (type) {
      case 'serial':
        return 'SERIAL';
      case 'bigserial':
        return 'BIGSERIAL';
      case 'smallserial':
        return 'SMALLSERIAL';
      case 'uuid':
        return 'UUID';
      case 'int':
      case 'integer':
      case 'int4':
      case 'version':
        return 'INTEGER';
      case 'smallint':
      case 'int2':
        return 'SMALLINT';
      case 'bigint':
      case 'int8':
        return 'BIGINT';
      case 'real':
      case 'float4':
        return 'REAL';
      case 'float':
      case 'double':
      case 'float8':
        return 'DOUBLE PRECISION';
      case 'decimal':
      case 'numeric': {
        const hasP = typeof def.precision === 'number' && Number.isSafeInteger(def.precision) && def.precision > 0;
        const hasS = typeof def.scale === 'number' && Number.isSafeInteger(def.scale) && def.scale >= 0;
        if (hasP && hasS) return `NUMERIC(${def.precision}, ${def.scale})`;
        if (hasP) return `NUMERIC(${def.precision})`;
        return 'NUMERIC';
      }
      case 'varchar':
      case 'string': {
        const len = typeof def.length === 'number' && Number.isSafeInteger(def.length) && def.length > 0
          ? def.length
          : 255;
        return `VARCHAR(${len})`;
      }
      case 'char': {
        const len = typeof def.length === 'number' && Number.isSafeInteger(def.length) && def.length > 0
          ? def.length
          : 1;
        return `CHAR(${len})`;
      }
      case 'text':
        return 'TEXT';
      case 'boolean':
      case 'bool':
        return 'BOOLEAN';
      case 'json':
      case 'jsonb':
        return 'JSONB';
      case 'blob':
      case 'bytea':
      case 'binary':
        return 'BYTEA';
      case 'date':
        return 'DATE';
      case 'time':
        return 'TIME';
      case 'datetime':
      case 'timestamp':
      case 'timestamptz':
      case 'createdat':
      case 'updatedat':
      case 'deletedat':
        return 'TIMESTAMPTZ';
      case 'enum':
        return typeof def.length === 'number' && Number.isSafeInteger(def.length) && def.length > 0
          ? `VARCHAR(${def.length})`
          : 'TEXT';
      default:
        return 'TEXT';
    }
  }

  /**
   * Return PostgreSQL auto-increment primary key clause (`SERIAL PRIMARY KEY` / `BIGSERIAL PRIMARY KEY`).
   * Matches `SqliteDialect.autoIncrementClause` and `SchemaBuilder.buildColumnDdl`.
   * @param {ColumnTypeDef} [colDef]
   * @returns {string}
   */
  autoIncrementClause(colDef) {
    const type = String(colDef?.kind ?? colDef?.type ?? 'int').toLowerCase();
    if (type === 'bigint' || type === 'bigserial' || type === 'int8') {
      return 'BIGSERIAL PRIMARY KEY';
    }
    if (type === 'smallint' || type === 'smallserial' || type === 'int2') {
      return 'SMALLSERIAL PRIMARY KEY';
    }
    return 'SERIAL PRIMARY KEY';
  }

  /**
   * Build PostgreSQL `ON CONFLICT (...) DO UPDATE SET ...` or `DO NOTHING` upsert clause.
   * @param {readonly string[]} conflictCols
   * @param {readonly string[]} [updateCols]
   * @returns {string}
   */
  upsertClause(conflictCols, updateCols = []) {
    const conflicts = Array.isArray(conflictCols) ? conflictCols.map((c) => this.quoteIdent(c)) : [];
    const updates = Array.isArray(updateCols) ? updateCols : [];
    if (conflicts.length === 0 && updates.length > 0) {
      throw new RangeError('PostgreSQL upsertClause requires non-empty conflictCols when updateCols is non-empty');
    }
    const target = conflicts.length > 0 ? `(${conflicts.join(', ')}) ` : '';
    if (updates.length === 0) {
      return `ON CONFLICT ${target}DO NOTHING`;
    }
    const assignments = updates
      .map((col) => {
        const quoted = this.quoteIdent(col);
        return `${quoted} = EXCLUDED.${quoted}`;
      })
      .join(', ');
    return `ON CONFLICT ${target}DO UPDATE SET ${assignments}`;
  }

  /**
   * Row-lock clause for `QueryBuilder.setLock()`.
   * @param {'pessimistic_write' | 'pessimistic_read'} mode
   * @param {'skip_locked' | 'nowait' | undefined} [onLocked]
   * @returns {string}
   */
  lockClause(mode, onLocked) {
    const base = mode === 'pessimistic_write' ? 'FOR UPDATE' : 'FOR SHARE';
    return onLocked === 'skip_locked' ? `${base} SKIP LOCKED` : onLocked === 'nowait' ? `${base} NOWAIT` : base;
  }

  /**
   * Build PostgreSQL `LIMIT` / `OFFSET` pagination clause.
   * @param {number | null | undefined} [limit]
   * @param {number | null | undefined} [offset]
   * @returns {string}
   */
  limitOffset(limit, offset) {
    /** @type {string[]} */
    const parts = [];
    if (limit !== undefined && limit !== null) {
      parts.push(`LIMIT ${assertNonNegativeInt(limit, 'limit')}`);
    }
    if (offset !== undefined && offset !== null) {
      parts.push(`OFFSET ${assertNonNegativeInt(offset, 'offset')}`);
    }
    return parts.join(' ');
  }

  /**
   * Current timestamp SQL expression.
   * @returns {string}
   */
  nowExpression() {
    return 'CURRENT_TIMESTAMP';
  }

  /**
   * SQL query listing user tables in the current PostgreSQL schema.
   * @returns {string}
   */
  currentSchemaIntrospectionSql() {
    return (
      "SELECT table_name AS name, table_name FROM information_schema.tables " +
      "WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' " +
      'ORDER BY table_name'
    );
  }
}

/**
 * Create a new PostgreSQL SQL dialect instance.
 * @returns {PostgresDialect}
 */
export function createPostgresDialect() {
  return new PostgresDialect();
}
