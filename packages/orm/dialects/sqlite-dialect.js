// @ts-check
import { assertSafeNativeType } from '../utils.js';

/**
 * Validates a non-negative finite safe integer (for LIMIT, OFFSET, scale).
 * @param {unknown} value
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
 * Validates a positive finite safe integer (for precision, length).
 * @param {unknown} value
 * @param {string} label
 * @returns {number}
 */
function assertPositiveInt(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} must be a positive safe integer`);
  }
  return value;
}

/**
 * SQLite SQL Dialect implementing the shared SqlDialect contract.
 */
export class SqliteDialect {
  constructor() {
    /** @type {'sqlite'} */
    this.name = 'sqlite';
    this.supportsReturning = true;
    this.supportsTransactionalDdl = true;
  }

  /**
   * Quotes a SQLite identifier safely using double quotes.
   * Rejects empty strings and embedded NUL bytes.
   * @param {string} name
   * @returns {string}
   */
  quoteIdent(name) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new TypeError('SQL identifier must be a non-empty string');
    }
    if (name.includes('\0')) {
      throw new TypeError('SQL identifier must not contain NUL bytes');
    }
    return `"${name.replace(/"/g, '""')}"`;
  }

  /**
   * Returns positional SQLite parameter placeholder (`?`).
   * @param {number} index1Based
   * @returns {string}
   */
  placeholder(index1Based) {
    if (typeof index1Based !== 'number' || !Number.isSafeInteger(index1Based) || index1Based < 1) {
      throw new RangeError('Placeholder index must be a positive safe integer (>= 1)');
    }
    return '?';
  }

  /**
   * Maps an ORM ColumnDef to a SQLite column type.
   * @param {{ kind?: string, type?: string, length?: number, precision?: number, scale?: number, nativeType?: string } | string} colDef
   * @returns {string}
   */
  mapColumnType(colDef) {
    const def = typeof colDef === 'string' ? { type: colDef } : (colDef || { type: 'text' });
    if (def.nativeType !== undefined && def.nativeType !== null) {
      return assertSafeNativeType(def.nativeType);
    }
    const type = String(def.kind ?? def.type ?? 'text').toLowerCase();
    switch (type) {
      case 'uuid':
        return 'TEXT';
      case 'int':
      case 'integer':
      case 'int2':
      case 'int4':
      case 'int8':
      case 'smallint':
      case 'tinyint':
      case 'serial':
      case 'bigserial':
      case 'smallserial':
      case 'version':
      case 'bigint':
      case 'boolean':
      case 'bool':
        return 'INTEGER';
      case 'float':
      case 'real':
      case 'double':
      case 'float4':
      case 'float8':
        return 'REAL';
      case 'decimal':
      case 'numeric': {
        const p = def.precision !== undefined && def.precision !== null
          ? assertPositiveInt(def.precision, 'decimal precision')
          : 10;
        const s = def.scale !== undefined && def.scale !== null
          ? assertNonNegativeInt(def.scale, 'decimal scale')
          : 2;
        return `DECIMAL(${p}, ${s})`;
      }
      case 'varchar':
      case 'string':
      case 'char': {
        if (def.length !== undefined && def.length !== null) {
          return `VARCHAR(${assertPositiveInt(def.length, 'varchar length')})`;
        }
        return 'TEXT';
      }
      case 'text':
      case 'json':
      case 'jsonb':
      case 'date':
      case 'time':
      case 'datetime':
      case 'timestamp':
      case 'timestamptz':
      case 'createdat':
      case 'updatedat':
      case 'deletedat':
      case 'enum':
        return 'TEXT';
      case 'blob':
      case 'bytea':
      case 'binary':
        return 'BLOB';
      default:
        return 'TEXT';
    }
  }

  /**
   * Returns SQLite auto-increment primary key clause.
   * Note: in SQLite, AUTOINCREMENT is only valid on `INTEGER PRIMARY KEY`.
   * @param {{ kind?: string, autoIncrement?: boolean }} _colDef
   * @returns {string}
   */
  autoIncrementClause(_colDef) {
    return 'INTEGER PRIMARY KEY AUTOINCREMENT';
  }

  /**
   * Generates SQLite `ON CONFLICT (...) DO UPDATE SET ...` / `DO NOTHING` upsert clause.
   * @param {string[]} conflictCols
   * @param {string[]} updateCols
   * @returns {string}
   */
  upsertClause(conflictCols, updateCols = []) {
    const conflicts = Array.isArray(conflictCols) ? conflictCols : [];
    const updates = Array.isArray(updateCols) ? updateCols : [];
    if (conflicts.length === 0) {
      if (updates.length > 0) {
        throw new RangeError('SQLite upsertClause requires non-empty conflictCols when updateCols is non-empty');
      }
      return 'ON CONFLICT DO NOTHING';
    }
    const conflictList = conflicts.map((c) => this.quoteIdent(c)).join(', ');
    if (updates.length === 0) {
      return `ON CONFLICT (${conflictList}) DO NOTHING`;
    }
    const sets = updates
      .map((c) => `${this.quoteIdent(c)} = excluded.${this.quoteIdent(c)}`)
      .join(', ');
    return `ON CONFLICT (${conflictList}) DO UPDATE SET ${sets}`;
  }

  /**
   * Row-lock clause for `QueryBuilder.setLock()`.
   * @param {'pessimistic_write' | 'pessimistic_read'} mode
   * @param {'skip_locked' | 'nowait' | undefined} [onLocked]
   * @returns {string}
   */
  lockClause(mode, onLocked) {
    return '';
  }

  /**
   * Generates SQLite LIMIT / OFFSET clause.
   * @param {number | null | undefined} limit
   * @param {number | null | undefined} offset
   * @returns {string}
   */
  limitOffset(limit, offset) {
    const hasLimit = limit !== null && limit !== undefined;
    const validLimit = hasLimit ? assertNonNegativeInt(limit, 'limit') : null;
    const hasRawOffset = offset !== null && offset !== undefined;
    const validOffset = hasRawOffset ? assertNonNegativeInt(offset, 'offset') : null;
    const hasOffset = validOffset !== null && validOffset > 0;
    if (validLimit !== null && hasOffset) {
      return `LIMIT ${validLimit} OFFSET ${validOffset}`;
    }
    if (validLimit !== null) {
      return `LIMIT ${validLimit}`;
    }
    if (hasOffset) {
      return `LIMIT -1 OFFSET ${validOffset}`;
    }
    return '';
  }

  /**
   * SQL expression for current UTC timestamp.
   * @returns {string}
   */
  nowExpression() {
    return `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;
  }

  /**
   * Introspection query listing user tables in the current SQLite database.
   * @returns {string}
   */
  currentSchemaIntrospectionSql() {
    return `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`;
  }
}

/**
 * Factory for SqliteDialect.
 * @returns {SqliteDialect}
 */
export function createSqliteDialect() {
  return new SqliteDialect();
}
