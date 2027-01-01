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
 * Validate and quote a MySQL identifier using backticks.
 * Escapes embedded backticks by doubling them and rejects NUL bytes.
 * @param {string} name
 * @returns {string}
 */
function quoteMysqlIdent(name) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new TypeError('SQL identifier must be a non-empty string');
  }
  if (name.includes('\0')) {
    throw new TypeError('SQL identifier must not contain NUL bytes');
  }
  return '`' + name.replace(/`/g, '``') + '`';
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
 * Escape a string literal for MySQL ENUM('a', 'b') DDL definitions.
 * @param {string} value
 * @returns {string}
 */
function escapeSqlStringLiteral(value) {
  const str = String(value);
  if (str.includes('\0')) {
    throw new TypeError('SQL string literal must not contain NUL bytes');
  }
  return "'" + str.replace(/\\/g, '\\\\').replace(/'/g, "''") + "'";
}

/**
 * MySQL 8.x / 5.7+ SQL dialect implementation.
 */
export class MysqlDialect {
  constructor() {
    /** @type {'mysql'} */
    this.name = 'mysql';
    /** @type {boolean} */
    this.supportsReturning = false;
    /** @type {boolean} */
    this.supportsTransactionalDdl = false;
  }

  /**
   * Quote an identifier using MySQL backticks.
   * @param {string} name
   * @returns {string}
   */
  quoteIdent(name) {
    return quoteMysqlIdent(name);
  }

  /**
   * Return positional MySQL parameter placeholder (`?`).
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
   * Map a portable ORM column definition to a MySQL SQL column type.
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

    switch (type) {
      case 'uuid':
        return 'CHAR(36)';
      case 'int':
      case 'integer':
      case 'int4':
      case 'serial':
      case 'version':
        return 'INT';
      case 'smallint':
      case 'int2':
        return 'SMALLINT';
      case 'tinyint':
        return 'TINYINT';
      case 'bigint':
      case 'int8':
      case 'bigserial':
        return 'BIGINT';
      case 'real':
      case 'float4':
        return 'FLOAT';
      case 'float':
      case 'double':
      case 'float8':
        return 'DOUBLE';
      case 'decimal':
      case 'numeric': {
        const hasP = typeof def.precision === 'number' && Number.isSafeInteger(def.precision) && def.precision > 0;
        const hasS = typeof def.scale === 'number' && Number.isSafeInteger(def.scale) && def.scale >= 0;
        if (hasP && hasS) return `DECIMAL(${def.precision}, ${def.scale})`;
        if (hasP) return `DECIMAL(${def.precision})`;
        return 'DECIMAL(10, 2)';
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
        return 'TINYINT(1)';
      case 'json':
      case 'jsonb':
        return 'JSON';
      case 'blob':
      case 'bytea':
      case 'binary':
        return 'LONGBLOB';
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
        return 'DATETIME(3)';
      case 'enum': {
        const vals = Array.isArray(def.enumValues)
          ? def.enumValues
          : (Array.isArray(def.values) ? def.values : (Array.isArray(def.enum) ? def.enum : null));
        if (vals && vals.length > 0) {
          return `ENUM(${vals.map((v) => escapeSqlStringLiteral(v)).join(', ')})`;
        }
        return 'VARCHAR(255)';
      }
      default:
        return 'TEXT';
    }
  }

  /**
   * Return MySQL auto-increment primary key clause (`INT AUTO_INCREMENT PRIMARY KEY` / `BIGINT AUTO_INCREMENT PRIMARY KEY`).
   * Matches `SqliteDialect.autoIncrementClause` and `SchemaBuilder.buildColumnDdl`.
   * @param {ColumnTypeDef} [colDef]
   * @returns {string}
   */
  autoIncrementClause(colDef) {
    const type = String(colDef?.kind ?? colDef?.type ?? 'int').toLowerCase();
    if (type === 'bigint' || type === 'bigserial' || type === 'int8') {
      return 'BIGINT AUTO_INCREMENT PRIMARY KEY';
    }
    if (type === 'smallint' || type === 'int2') {
      return 'SMALLINT AUTO_INCREMENT PRIMARY KEY';
    }
    return 'INT AUTO_INCREMENT PRIMARY KEY';
  }

  /**
   * Build MySQL `ON DUPLICATE KEY UPDATE ...` upsert clause.
   * When `guardSql` is provided, every assignment is conditionally guarded via
   * `IF(<guardSql>, VALUES(col), col)` so collisions on unrelated PK/unique keys
   * outside the active scope cannot mutate protected rows.
   * @param {readonly string[]} conflictCols
   * @param {readonly string[]} [updateCols]
   * @param {string | null} [guardSql]
   * @returns {string}
   */
  upsertClause(conflictCols, updateCols = [], guardSql = null) {
    const updates = Array.isArray(updateCols) ? updateCols : [];
    if (updates.length > 0) {
      const assignments = updates
        .map((col) => {
          const quoted = this.quoteIdent(col);
          if (guardSql) {
            return `${quoted} = IF(${guardSql}, VALUES(${quoted}), ${quoted})`;
          }
          return `${quoted} = VALUES(${quoted})`;
        })
        .join(', ');
      return `ON DUPLICATE KEY UPDATE ${assignments}`;
    }
    const conflicts = Array.isArray(conflictCols) ? conflictCols : [];
    if (conflicts.length > 0) {
      const first = this.quoteIdent(conflicts[0]);
      return `ON DUPLICATE KEY UPDATE ${first} = ${first}`;
    }
    throw new Error('MySQL upsertClause requires at least one update or conflict column');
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
   * Build MySQL `LIMIT` / `OFFSET` pagination clause.
   * When `offset` is given without `limit`, uses MySQL's documented `LIMIT 18446744073709551615 OFFSET N`.
   * @param {number | null | undefined} [limit]
   * @param {number | null | undefined} [offset]
   * @returns {string}
   */
  limitOffset(limit, offset) {
    const hasLimit = limit !== undefined && limit !== null;
    const hasOffset = offset !== undefined && offset !== null;
    if (!hasLimit && !hasOffset) return '';
    if (hasLimit && hasOffset) {
      return `LIMIT ${assertNonNegativeInt(limit, 'limit')} OFFSET ${assertNonNegativeInt(offset, 'offset')}`;
    }
    if (hasLimit) {
      return `LIMIT ${assertNonNegativeInt(limit, 'limit')}`;
    }
    return `LIMIT 18446744073709551615 OFFSET ${assertNonNegativeInt(/** @type {number} */ (offset), 'offset')}`;
  }

  /**
   * Current timestamp SQL expression matching `DATETIME(3)` precision.
   * @returns {string}
   */
  nowExpression() {
    return 'CURRENT_TIMESTAMP(3)';
  }

  /**
   * SQL query listing user tables in the current MySQL database.
   * @returns {string}
   */
  currentSchemaIntrospectionSql() {
    return (
      "SELECT table_name AS name, table_name FROM information_schema.tables " +
      "WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' " +
      'ORDER BY table_name'
    );
  }
}

/**
 * Create a new MySQL SQL dialect instance.
 * @returns {MysqlDialect}
 */
export function createMysqlDialect() {
  return new MysqlDialect();
}
