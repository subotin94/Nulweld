// @ts-check
import { resolveEntityMetadata } from './entity.js';
import { isColumnBuilder } from './metadata.js';
import { isSqlFragment, compileSql } from './sql-tag.js';
import { ProductionSyncError } from './errors.js';
import { assertSafeKey, toSnakeCase, quoteTableName } from './utils.js';

const INTERNAL_TABLES = new Set(['_nulweld_migrations', '_nulweld_seeds']);

/**
 * Builds a deterministic snapshot map key for a table (schema-qualified when `schema` is set).
 * @param {string} tableName
 * @param {string | null | undefined} [schema]
 * @returns {string}
 */
export function getTableSnapshotKey(tableName, schema) {
  return schema ? `${schema}.${tableName}` : tableName;
}

/**
 * Collects all distinct explicit non-empty schema names declared on entities and their
 * ManyToMany `@JoinTable({ schema })` relation options (finalizing relations first).
 * @param {any[]} entities
 * @param {'snake_case' | 'asis'} [namingStrategy='snake_case']
 * @returns {string[]}
 */
export function collectEntitySchemas(entities, namingStrategy = 'snake_case') {
  /** @type {Set<string>} */
  const schemas = new Set();
  for (const e of entities ?? []) {
    try {
      const meta = resolveEntityMetadata(e, namingStrategy);
      if (typeof meta.schema === 'string' && meta.schema.length > 0) {
        schemas.add(meta.schema);
      }
      meta.ensureRelationsFinalized?.();
      for (const rel of Object.values(meta.relations ?? {})) {
        const jtSchema =
          rel?.joinTable && typeof rel.joinTable === 'object' ? rel.joinTable.schema : null;
        if (typeof jtSchema === 'string' && jtSchema.length > 0) {
          schemas.add(jtSchema);
        }
      }
    } catch {
      if (typeof e?.schema === 'string' && e.schema.length > 0) {
        schemas.add(e.schema);
      }
    }
  }
  return Array.from(schemas);
}

/**
 * Normalizes and validates a partial-index WHERE predicate (literal-only SqlFragment or string).
 * Rejects bound parameters and SQL statement-break/comment sequences (`;`, `--`, `/*`, `*\/`, NUL).
 * @param {unknown} rawWhere
 * @param {any} dialect
 * @returns {string | null}
 */
function normalizeIndexWhere(rawWhere, dialect) {
  if (rawWhere === null || rawWhere === undefined) return null;
  let text = '';
  if (isSqlFragment(rawWhere)) {
    const compiled = compileSql(rawWhere, dialect, 1);
    if (compiled.params.length > 0) {
      throw new RangeError(
        'Partial index WHERE clauses do not support bound parameters; use literal SQL expressions.'
      );
    }
    text = compiled.text.trim();
  } else {
    text = String(rawWhere).trim();
  }
  if (!text) return null;
  if (/[;\0]|--|\/\*|\*\//.test(text)) {
    throw new RangeError(`Unsafe SQL in partial index WHERE clause: "${text}"`);
  }
  return text;
}

const ALLOWED_FK_ACTIONS = new Set([
  'CASCADE',
  'SET NULL',
  'SET DEFAULT',
  'RESTRICT',
  'NO ACTION',
]);

/**
 * Validates a foreign key ON DELETE / ON UPDATE action against the SQL standard allowlist.
 * @param {unknown} action
 * @param {string} label
 * @returns {string | null}
 */
function normalizeFkAction(action, label) {
  if (action === null || action === undefined || action === '') return null;
  const normalized = String(action).toUpperCase().replace(/\s+/g, ' ').trim();
  if (!ALLOWED_FK_ACTIONS.has(normalized)) {
    throw new RangeError(`Invalid foreign key ${label} action: "${action}"`);
  }
  return normalized;
}

/**
 * Escapes a string literal safely for SQL DDL defaults (escaping backslashes for MySQL).
 * @param {string} value
 * @param {any} dialect
 * @returns {string}
 */
function escapeDefaultString(value, dialect) {
  let out = String(value);
  if (dialect.name === 'mysql') {
    out = out.replace(/\\/g, '\\\\');
  }
  return out.replace(/'/g, "''");
}

/**
 * Validates a raw SQL default expression (e.g. introspected `(strftime(...))`, `CURRENT_TIMESTAMP`, `now()`)
 * against SQL statement-break/comment sequences.
 * @param {string} expr
 * @returns {string}
 */
function normalizeRawDefaultExpr(expr) {
  const trimmed = String(expr).trim();
  if (!trimmed) {
    throw new RangeError('Raw SQL default expression must not be empty');
  }
  if (/[;\0]|--|\/\*|\*\//.test(trimmed)) {
    throw new RangeError(`Unsafe SQL in column DEFAULT expression: "${trimmed}"`);
  }
  return trimmed;
}

const UTC_ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;

/**
 * Checks whether a column definition / snapshot entry represents a 64-bit integer (`BIGINT`) column,
 * matching either normalized `kind`/`type` or an explicit `nativeType`/`sqlType` declaration.
 * @param {any} col
 * @returns {boolean}
 */
export function isBigIntColumn(col) {
  if (!col || typeof col !== 'object') return false;
  const kind = String(col.kind ?? col.type ?? '').toLowerCase();
  if (kind === 'bigint' || kind === 'int8' || kind === 'bigserial') return true;
  const rawType = String(col.nativeType || col.sqlType || '').trim();
  return /^(?:BIGINT|INT8|BIGSERIAL)\b/i.test(rawType);
}

/**
 * Checks whether a column definition / snapshot entry represents a `date`, `datetime`, or `timestamp` column,
 * matching either normalized `kind`/`type` or an explicit `nativeType`/`sqlType` declaration.
 * @param {any} col
 * @returns {boolean}
 */
export function isDateTimeColumn(col) {
  if (!col || typeof col !== 'object') return false;
  const kind = String(col.kind ?? col.type ?? '').toLowerCase();
  if (kind === 'date' || kind === 'datetime' || kind === 'timestamp' || kind === 'timestamptz') {
    return true;
  }
  const rawType = String(col.nativeType || col.sqlType || '').trim();
  return /^(?:DATE|DATETIME|TIMESTAMP|TIMESTAMPTZ)\b/i.test(rawType);
}

/**
 * Parses a strict UTC ISO-8601 timestamp string (`YYYY-MM-DDTHH:mm:ss(.sss)?Z`) into a `Date`,
 * rejecting invalid calendar dates that JS `Date` would otherwise silently roll over (e.g. `2026-02-31`).
 * @param {string} value
 * @returns {Date | null}
 */
export function parseUtcIsoDateString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = UTC_ISO_DATE_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const ms = match[7] ? Number(match[7].padEnd(3, '0')) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const d = new Date(trimmed);
  if (
    Number.isNaN(d.getTime()) ||
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() + 1 !== month ||
    d.getUTCDate() !== day ||
    d.getUTCHours() !== hour ||
    d.getUTCMinutes() !== minute ||
    d.getUTCSeconds() !== second ||
    d.getUTCMilliseconds() !== ms
  ) {
    return null;
  }
  return d;
}

/**
 * Normalizes a raw column default returned by live database introspection (`PRAGMA table_info`,
 * PostgreSQL `information_schema.columns.column_default`, or MySQL `information_schema.columns.column_default`)
 * into `{ hasDefault, defaultValue, defaultRaw }` so codegen never double-quotes SQL literals or expressions.
 *
 * @param {unknown} rawDefault
 * @param {string} dialectName
 * @param {{ sqlType?: string, extra?: string }} [meta]
 * @returns {{ hasDefault: boolean, defaultValue: unknown, defaultRaw?: string }}
 */
export function parseIntrospectedSqlDefault(rawDefault, dialectName, meta = {}) {
  if (rawDefault === null || rawDefault === undefined) {
    return { hasDefault: false, defaultValue: null };
  }
  const str = String(rawDefault);
  const trimmed = str.trim();

  if (dialectName === 'mysql') {
    const extraUpper = String(meta.extra ?? '').toUpperCase();
    const sqlTypeUpper = String(meta.sqlType ?? '').toUpperCase();
    if (extraUpper.includes('DEFAULT_GENERATED')) {
      return { hasDefault: true, defaultValue: trimmed, defaultRaw: trimmed };
    }
    if (/^CURRENT_TIMESTAMP(?:\(\d*\))?$/i.test(trimmed) || /^current_timestamp\(\)$/i.test(trimmed)) {
      return { hasDefault: true, defaultValue: trimmed, defaultRaw: trimmed };
    }
    if (
      /^(?:TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|BIGINT|FLOAT|DOUBLE|DECIMAL|NUMERIC)\b/.test(sqlTypeUpper) &&
      /^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)
    ) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && String(n) === trimmed && (!Number.isInteger(n) || Number.isSafeInteger(n))) {
        return { hasDefault: true, defaultValue: n };
      }
      return { hasDefault: true, defaultValue: trimmed, defaultRaw: trimmed };
    }
    return { hasDefault: true, defaultValue: str };
  }

  // SQLite & PostgreSQL return raw SQL default expressions
  if (/^NULL(?:::[A-Za-z0-9_ "[\]()]+)?$/i.test(trimmed)) {
    return { hasDefault: true, defaultValue: null };
  }

  // Single-quoted SQL string literal (with optional Postgres text/varchar type cast)
  const strLiteralMatch =
    dialectName === 'postgres'
      ? trimmed.match(/^'((?:[^']|'')*)'(?:::(?:character varying|varchar|text|bpchar|character)(?:\(\d+\))?)?$/i)
      : trimmed.match(/^'((?:[^']|'')*)'$/);
  if (strLiteralMatch) {
    return { hasDefault: true, defaultValue: strLiteralMatch[1].replace(/''/g, "'") };
  }

  // Postgres boolean literal
  if (dialectName === 'postgres' && /^(?:TRUE|FALSE)$/i.test(trimmed)) {
    return { hasDefault: true, defaultValue: trimmed.toUpperCase() === 'TRUE' };
  }

  // Unquoted numeric literal (preserving exact precision via defaultRaw when not safely representable as JS Number)
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n) && String(n) === trimmed && (!Number.isInteger(n) || Number.isSafeInteger(n))) {
      return { hasDefault: true, defaultValue: n };
    }
  }

  // Any remaining SQL expression (e.g. `(strftime(...))`, `CURRENT_TIMESTAMP`, `now()`, `nextval(...)`, `(-1)`, `TRUE`)
  return { hasDefault: true, defaultValue: trimmed, defaultRaw: trimmed };
}

/**
 * Checks whether `expr` is enclosed by a single matching pair of outer parentheses.
 * @param {string} expr
 * @param {boolean} [allowBackslashEscape=false]
 * @returns {boolean}
 */
function isWrappedInOuterParens(expr, allowBackslashEscape = false) {
  if (!expr.startsWith('(') || !expr.endsWith(')')) return false;
  let depth = 0;
  let inSingle = false;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (inSingle) {
      if (allowBackslashEscape && ch === '\\') {
        i++;
        continue;
      }
      if (ch === "'") {
        if (expr[i + 1] === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0 && i < expr.length - 1) return false;
    }
  }
  return depth === 0 && !inSingle;
}

/**
 * Formats a default value for SQL DDL.
 * @param {any} colDef
 * @param {any} dialect
 * @returns {string | null}
 */
function formatDefaultClause(colDef, dialect) {
  if (colDef.generated === 'now' || colDef.isCreatedAt || colDef.isUpdatedAt) {
    const nowExpr = dialect.nowExpression();
    if (dialect.name === 'mysql') {
      return `DEFAULT ${nowExpr}`;
    }
    return `DEFAULT (${nowExpr})`;
  }
  const isMysqlExprDefaultType =
    dialect.name === 'mysql' &&
    /\b(JSON|TEXT|TINYTEXT|MEDIUMTEXT|LONGTEXT|BLOB|TINYBLOB|MEDIUMBLOB|LONGBLOB)\b/i.test(
      String(colDef.nativeType || dialect.mapColumnType(colDef) || colDef.kind || colDef.type || '')
    );
  if (colDef.hasDefault && typeof colDef.defaultRaw === 'string' && colDef.defaultRaw.length > 0) {
    const rawExpr = normalizeRawDefaultExpr(colDef.defaultRaw);
    if (
      dialect.name === 'sqlite' &&
      !isWrappedInOuterParens(rawExpr) &&
      !/^(?:NULL|TRUE|FALSE|CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME|[+-]?(?:\d+(?:\.\d+)?|\.\d+)|'(?:[^']|'')*'|X'[0-9A-Fa-f]*')$/i.test(
        rawExpr
      )
    ) {
      return `DEFAULT (${rawExpr})`;
    }
    if (dialect.name === 'mysql' && !isWrappedInOuterParens(rawExpr, true)) {
      const isMysqlLiteralOrCurrentTs =
        /^(?:NULL|TRUE|FALSE|CURRENT_TIMESTAMP(?:\(\d*\))?|[+-]?(?:\d+(?:\.\d+)?|\.\d+)|'(?:\\.|''|[^'\\])*'|[bxX]'[0-9A-Fa-f]*')$/i.test(
          rawExpr
        );
      if (!isMysqlLiteralOrCurrentTs || (isMysqlExprDefaultType && /^'(?:\\.|''|[^'\\])*'$/.test(rawExpr))) {
        return `DEFAULT (${rawExpr})`;
      }
    }
    return `DEFAULT ${rawExpr}`;
  }
  if (!colDef.hasDefault || colDef.defaultValue === undefined || typeof colDef.defaultValue === 'function') {
    return null;
  }
  const v = colDef.defaultValue;
  if (v === null) return 'DEFAULT NULL';
  if (typeof v === 'boolean') {
    return dialect.name === 'postgres' ? `DEFAULT ${v ? 'TRUE' : 'FALSE'}` : `DEFAULT ${v ? 1 : 0}`;
  }
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) {
      throw new RangeError(`Invalid non-finite numeric default value: ${v}`);
    }
    return `DEFAULT ${v}`;
  }
  if (typeof v === 'bigint') {
    return `DEFAULT ${v}`;
  }
  if (isBigIntColumn(colDef) && typeof v === 'string' && /^[+-]?\d+$/.test(v.trim())) {
    return `DEFAULT ${BigInt(v.trim())}`;
  }
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) {
      throw new RangeError('Invalid Date default value');
    }
    if (dialect.name === 'mysql') {
      const colKind = String(colDef.kind ?? colDef.type ?? '').toLowerCase();
      const nativeType = String(colDef.nativeType ?? '').trim().toUpperCase();
      const isDateOnly = nativeType
        ? /^DATE\b/.test(nativeType) && !/^DATETIME\b/.test(nativeType)
        : colKind === 'date';
      const iso = v.toISOString();
      const mysqlDate = isDateOnly ? iso.slice(0, 10) : iso.replace('T', ' ').replace('Z', '');
      return `DEFAULT '${escapeDefaultString(mysqlDate, dialect)}'`;
    }
    return `DEFAULT '${escapeDefaultString(v.toISOString(), dialect)}'`;
  }
  const rawLiteral = typeof v === 'string' ? v : JSON.stringify(v);
  const escaped = escapeDefaultString(rawLiteral, dialect);
  return isMysqlExprDefaultType ? `DEFAULT ('${escaped}')` : `DEFAULT '${escaped}'`;
}

/**
 * Builds a single column DDL definition string for CREATE TABLE / ALTER TABLE ADD COLUMN.
 * @param {any} colDef
 * @param {any} dialect
 * @param {{ compositePk?: boolean, isAlter?: boolean }} [opts]
 * @returns {string}
 */
export function buildColumnDdl(colDef, dialect, opts = {}) {
  const colName = dialect.quoteIdent(colDef.columnName);
  const compositePk = Boolean(opts.compositePk);

  if (colDef.autoIncrement && colDef.primary && !compositePk && !opts.isAlter) {
    const ai = String(dialect.autoIncrementClause(colDef) || '').trim();
    if (dialect.name === 'sqlite') {
      return `${colName} ${ai}`;
    }
    // For Postgres (`GENERATED BY DEFAULT AS IDENTITY` / `SERIAL` / `SMALLSERIAL` / `BIGSERIAL`) and MySQL (`AUTO_INCREMENT`):
    const hasType = /^(BIGSERIAL|SMALLSERIAL|SERIAL|INT|INTEGER|BIGINT|SMALLINT|TINYINT|MEDIUMINT)\b/i.test(ai);
    const hasPk = /\bPRIMARY\s+KEY\b/i.test(ai);
    const typePart = hasType ? ai : `${dialect.mapColumnType(colDef)} ${ai}`;
    return `${colName} ${typePart}${hasPk ? '' : ' PRIMARY KEY'}`;
  }

  /** @type {string[]} */
  const parts = [colName, dialect.mapColumnType(colDef)];

  if (colDef.primary && !compositePk && !opts.isAlter) {
    parts.push('PRIMARY KEY');
  }
  if (!colDef.nullable) {
    parts.push('NOT NULL');
  }
  if (colDef.unique && !colDef.primary) {
    parts.push('UNIQUE');
  }

  const defSql = formatDefaultClause(colDef, dialect);
  if (defSql) {
    // SQLite ALTER TABLE ADD COLUMN disallows non-constant expression defaults like DEFAULT (strftime(...)) or DEFAULT CURRENT_TIMESTAMP
    if (
      opts.isAlter &&
      dialect.name === 'sqlite' &&
      (defSql.startsWith('DEFAULT (') || /^DEFAULT\s+(?:CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME)\b/i.test(defSql))
    ) {
      // Skip expression default on SQLite ALTER TABLE; app layer populates timestamps
    } else {
      parts.push(defSql);
    }
  }

  if (colDef.references && !opts.isAlter && dialect.name !== 'mysql') {
    const ref = colDef.references;
    const refTableSql = quoteTableName(dialect, ref.table, ref.schema);
    let fkSql = `REFERENCES ${refTableSql} (${dialect.quoteIdent(ref.column)})`;
    const onDelete = normalizeFkAction(ref.onDelete, 'ON DELETE');
    const onUpdate = normalizeFkAction(ref.onUpdate, 'ON UPDATE');
    if (onDelete) fkSql += ` ON DELETE ${onDelete}`;
    if (onUpdate) fkSql += ` ON UPDATE ${onUpdate}`;
    parts.push(fkSql);
  }

  return parts.join(' ');
}

/**
 * Fluent column builder inside `SchemaBuilder.createTable(name, (t) => { ... })`.
 */
class TableColumnDef {
  /**
   * @param {string} name
   * @param {Record<string, any>} cfg
   */
  constructor(name, cfg) {
    /** @type {Record<string, any>} */
    this._cfg = {
      columnName: name,
      propertyName: name,
      kind: cfg.kind ?? 'text',
      primary: Boolean(cfg.primary),
      autoIncrement: Boolean(cfg.autoIncrement),
      generated: cfg.generated ?? null,
      nullable: cfg.nullable !== undefined ? Boolean(cfg.nullable) : true,
      unique: Boolean(cfg.unique),
      hasDefault: Boolean(cfg.hasDefault),
      defaultValue: cfg.defaultValue,
      defaultRaw: cfg.defaultRaw,
      length: cfg.length,
      precision: cfg.precision,
      scale: cfg.scale,
      enumValues: cfg.enumValues,
      isCreatedAt: Boolean(cfg.isCreatedAt),
      isUpdatedAt: Boolean(cfg.isUpdatedAt),
      isDeletedAt: Boolean(cfg.isDeletedAt),
      isVersion: Boolean(cfg.isVersion),
      references: cfg.references ?? null,
      nativeType: cfg.nativeType ?? undefined,
    };
  }

  primaryKey() {
    this._cfg.primary = true;
    this._cfg.nullable = false;
    return this;
  }

  autoIncrement() {
    this._cfg.autoIncrement = true;
    return this;
  }

  nullable(flag = true) {
    this._cfg.nullable = Boolean(flag);
    return this;
  }

  notNull() {
    this._cfg.nullable = false;
    return this;
  }

  unique(flag = true) {
    this._cfg.unique = Boolean(flag);
    return this;
  }

  default(value) {
    this._cfg.hasDefault = true;
    this._cfg.defaultValue = value;
    return this;
  }

  /**
   * @param {string} table
   * @param {string} [column='id']
   * @param {{ onDelete?: string, onUpdate?: string }} [opts]
   */
  references(table, column = 'id', opts = {}) {
    this._cfg.references = {
      table,
      schema: opts.schema ?? null,
      column,
      onDelete: opts.onDelete ?? null,
      onUpdate: opts.onUpdate ?? null,
    };
    return this;
  }

  toConfig() {
    return { ...this._cfg };
  }
}

/**
 * Table builder passed into `schema.createTable('orders', (t) => { ... })`.
 */
export class TableBuilder {
  /** @param {string} tableName */
  constructor(tableName) {
    this.tableName = tableName;
    /** @type {TableColumnDef[]} */
    this.columns = [];
    /** @type {string[] | null} */
    this.compositePrimaryKey = null;
    /** @type {Array<{ column: string, refTable: string, refColumn: string, refSchema?: string | null, onDelete?: string | null, onUpdate?: string | null }>} */
    this.foreignKeys = [];
    /** @type {Array<{ name: string, columns: string[], unique: boolean, where?: string | null }>} */
    this.indexes = [];
  }

  /** @param {string} name @param {Record<string, any>} cfg */
  _add(name, cfg) {
    const c = new TableColumnDef(name, cfg);
    this.columns.push(c);
    return c;
  }

  uuid(name) {
    return this._add(name, { kind: 'uuid' });
  }
  int(name) {
    return this._add(name, { kind: 'int' });
  }
  bigint(name) {
    return this._add(name, { kind: 'bigint' });
  }
  float(name) {
    return this._add(name, { kind: 'float' });
  }
  decimal(name, precision = 10, scale = 2) {
    return this._add(name, { kind: 'decimal', precision, scale });
  }
  varchar(name, length = 255) {
    return this._add(name, { kind: 'varchar', length });
  }
  text(name) {
    return this._add(name, { kind: 'text' });
  }
  boolean(name) {
    return this._add(name, { kind: 'boolean' });
  }
  json(name) {
    return this._add(name, { kind: 'json' });
  }
  blob(name) {
    return this._add(name, { kind: 'blob' });
  }
  date(name) {
    return this._add(name, { kind: 'date' });
  }
  datetime(name) {
    return this._add(name, { kind: 'datetime' });
  }
  timestamp(name) {
    return this._add(name, { kind: 'timestamp' });
  }
  enum(name, values) {
    return this._add(name, { kind: 'enum', enumValues: values });
  }
  createdAt(name = 'created_at') {
    return this._add(name, { kind: 'timestamp', nullable: false, isCreatedAt: true, generated: 'now' });
  }
  updatedAt(name = 'updated_at') {
    return this._add(name, { kind: 'timestamp', nullable: false, isUpdatedAt: true, generated: 'now' });
  }
  deletedAt(name = 'deleted_at') {
    return this._add(name, { kind: 'timestamp', nullable: true, isDeletedAt: true });
  }
  version(name = 'version') {
    return this._add(name, { kind: 'int', nullable: false, hasDefault: true, defaultValue: 1, isVersion: true });
  }
  /**
   * @param {string} name
   * @param {Record<string, any>} colDef
   */
  column(name, colDef) {
    const cfg = isColumnBuilder(colDef) ? colDef.toConfig() : colDef;
    return this._add(name, cfg);
  }
  /** @param {string[]} cols */
  primaryKey(cols) {
    this.compositePrimaryKey = cols.slice();
    return this;
  }
  /**
   * @param {string} column
   * @param {string} refTable
   * @param {string} refColumn
   * @param {{ onDelete?: string, onUpdate?: string, refSchema?: string | null, schema?: string | null }} [opts]
   */
  foreignKey(column, refTable, refColumn, opts = {}) {
    this.foreignKeys.push({
      column,
      refTable,
      refColumn,
      refSchema: opts.refSchema ?? opts.schema ?? null,
      onDelete: opts.onDelete ?? null,
      onUpdate: opts.onUpdate ?? null,
    });
    return this;
  }
  /**
   * @param {string} name
   * @param {string[]} columns
   * @param {{ unique?: boolean, where?: string | null }} [opts]
   */
  index(name, columns, opts = {}) {
    this.indexes.push({
      name,
      columns: columns.slice(),
      unique: Boolean(opts.unique),
      where: opts.where ?? null,
    });
    return this;
  }
  /**
   * @param {string} name
   * @param {string[]} columns
   * @param {{ where?: string | null }} [opts]
   */
  unique(name, columns, opts = {}) {
    return this.index(name, columns, { unique: true, where: opts.where ?? null });
  }
}

/**
 * Portable DDL SchemaBuilder used by migrations (`up(schema)` / `down(schema)`) and `synchronize`.
 */
export class SchemaBuilder {
  /**
   * @param {any} dialect
   */
  constructor(dialect) {
    this.dialect = dialect;
    /** @type {Array<{ sql: string, params: unknown[] }>} */
    this._statements = [];
  }

  /**
   * Queues a CREATE TABLE statement (plus any declared table indexes).
   * @param {string} tableName
   * @param {((t: TableBuilder) => void) | Record<string, any>} builderOrCols
   * @param {{ ifNotExists?: boolean, schema?: string | null }} [opts]
   */
  createTable(tableName, builderOrCols, opts = {}) {
    const d = this.dialect;
    const tb = new TableBuilder(tableName);
    if (typeof builderOrCols === 'function') {
      builderOrCols(tb);
    } else if (builderOrCols && typeof builderOrCols === 'object') {
      for (const [colName, raw] of Object.entries(builderOrCols)) {
        const cfg = isColumnBuilder(raw) ? raw.toConfig() : raw;
        tb._add(cfg.columnName || colName, cfg);
      }
    }

    const colConfigs = tb.columns.map((c) => c.toConfig());
    const pkCols = tb.compositePrimaryKey ?? colConfigs.filter((c) => c.primary).map((c) => c.columnName);
    const hasCompositePk = pkCols.length > 1 || Boolean(tb.compositePrimaryKey);

    /** @type {string[]} */
    const defs = colConfigs.map((c) => buildColumnDdl(c, d, { compositePk: hasCompositePk }));
    if (hasCompositePk && pkCols.length > 0) {
      defs.push(`PRIMARY KEY (${pkCols.map((c) => d.quoteIdent(c)).join(', ')})`);
    }

    // Collect table-level FOREIGN KEY clauses.
    // MySQL InnoDB ignores inline column-level REFERENCES, so promote column references to table-level FKs on MySQL.
    /** @type {Array<{ column: string, refTable: string, refColumn: string, refSchema?: string | null, onDelete?: string | null, onUpdate?: string | null }>} */
    const tableFks = tb.foreignKeys.slice();
    if (d.name === 'mysql') {
      const seenFks = new Set(tableFks.map((fk) => `${fk.column}|${fk.refTable}|${fk.refColumn}`));
      for (const c of colConfigs) {
        if (!c.references) continue;
        const key = `${c.columnName}|${c.references.table}|${c.references.column}`;
        if (seenFks.has(key)) continue;
        seenFks.add(key);
        tableFks.push({
          column: c.columnName,
          refTable: c.references.table,
          refColumn: c.references.column,
          refSchema: c.references.schema ?? null,
          onDelete: c.references.onDelete ?? null,
          onUpdate: c.references.onUpdate ?? null,
        });
      }
    }

    for (const fk of tableFks) {
      const refTableSql = quoteTableName(d, fk.refTable, fk.refSchema);
      let fkSql = `FOREIGN KEY (${d.quoteIdent(fk.column)}) REFERENCES ${refTableSql} (${d.quoteIdent(fk.refColumn)})`;
      const onDelete = normalizeFkAction(fk.onDelete, 'ON DELETE');
      const onUpdate = normalizeFkAction(fk.onUpdate, 'ON UPDATE');
      if (onDelete) fkSql += ` ON DELETE ${onDelete}`;
      if (onUpdate) fkSql += ` ON UPDATE ${onUpdate}`;
      defs.push(fkSql);
    }

    const ifNotExists = opts.ifNotExists !== false ? 'IF NOT EXISTS ' : '';
    const tableSql = quoteTableName(d, tableName, opts.schema);
    this._statements.push({
      sql: `CREATE TABLE ${ifNotExists}${tableSql} (${defs.join(', ')})`,
      params: [],
    });

    for (const idx of tb.indexes) {
      this.addIndex(tableName, idx.name, idx.columns, {
        unique: idx.unique,
        where: idx.where,
        schema: opts.schema,
      });
    }
    return this;
  }

  /**
   * Queues a DROP TABLE statement.
   * @param {string} tableName
   * @param {{ ifExists?: boolean, schema?: string | null }} [opts]
   */
  dropTable(tableName, opts = {}) {
    const ifExists = opts.ifExists !== false ? 'IF EXISTS ' : '';
    const tableSql = quoteTableName(this.dialect, tableName, opts.schema);
    this._statements.push({
      sql: `DROP TABLE ${ifExists}${tableSql}`,
      params: [],
    });
    return this;
  }

  /**
   * Queues an ALTER TABLE ADD COLUMN statement.
   * @param {string} tableName
   * @param {string} colName
   * @param {any} colDef
   * @param {{ schema?: string | null }} [opts]
   */
  addColumn(tableName, colName, colDef, opts = {}) {
    const d = this.dialect;
    const cfg = isColumnBuilder(colDef) ? colDef.toConfig() : { ...(colDef || {}) };
    const normalized = {
      ...cfg,
      columnName: cfg.columnName || colName,
      nullable: cfg.nullable !== undefined ? cfg.nullable : true,
    };
    const ddl = buildColumnDdl(normalized, d, { isAlter: true });
    const tableSql = quoteTableName(d, tableName, opts.schema);
    this._statements.push({
      sql: `ALTER TABLE ${tableSql} ADD COLUMN ${ddl}`,
      params: [],
    });
    return this;
  }

  /**
   * Queues an ALTER TABLE DROP COLUMN statement.
   * @param {string} tableName
   * @param {string} colName
   * @param {{ schema?: string | null }} [opts]
   */
  dropColumn(tableName, colName, opts = {}) {
    const d = this.dialect;
    const tableSql = quoteTableName(d, tableName, opts.schema);
    this._statements.push({
      sql: `ALTER TABLE ${tableSql} DROP COLUMN ${d.quoteIdent(colName)}`,
      params: [],
    });
    return this;
  }

  /**
   * Queues a CREATE [UNIQUE] INDEX statement (preserving partial index WHERE clauses on SQLite/Postgres).
   * @param {string} tableName
   * @param {string} indexName
   * @param {string[]} columns
   * @param {{ unique?: boolean, ifNotExists?: boolean, where?: string | import('./sql-tag.js').SqlFragment | null, schema?: string | null }} [opts]
   */
  addIndex(tableName, indexName, columns, opts = {}) {
    const d = this.dialect;
    const uniqueSql = opts.unique ? 'UNIQUE ' : '';
    const ifNotExists = opts.ifNotExists !== false && d.name !== 'mysql' ? 'IF NOT EXISTS ' : '';
    const colList = columns.map((c) => d.quoteIdent(c)).join(', ');
    // SQLite requires `CREATE INDEX schema.idx ON tbl (...)`, whereas Postgres/MySQL use `ON schema.tbl (...)`
    const indexSql =
      d.name === 'sqlite' && opts.schema
        ? quoteTableName(d, indexName, opts.schema)
        : d.quoteIdent(indexName);
    const tableSql =
      d.name === 'sqlite' && opts.schema
        ? d.quoteIdent(tableName)
        : quoteTableName(d, tableName, opts.schema);
    const validatedWhere = normalizeIndexWhere(opts.where, d);
    const whereSql = validatedWhere && d.name !== 'mysql' ? ` WHERE ${validatedWhere}` : '';
    this._statements.push({
      sql: `CREATE ${uniqueSql}INDEX ${ifNotExists}${indexSql} ON ${tableSql} (${colList})${whereSql}`,
      params: [],
    });
    return this;
  }

  /**
   * Queues a DROP INDEX statement.
   * @param {string} indexName
   * @param {string} [tableName]
   * @param {{ schema?: string | null }} [opts]
   */
  dropIndex(indexName, tableName, opts = {}) {
    const d = this.dialect;
    if (d.name === 'mysql') {
      if (!tableName) {
        throw new RangeError(`MySQL dropIndex("${indexName}") requires a tableName.`);
      }
      const tableSql = quoteTableName(d, tableName, opts.schema);
      this._statements.push({
        sql: `DROP INDEX ${d.quoteIdent(indexName)} ON ${tableSql}`,
        params: [],
      });
    } else {
      const idxSql = quoteTableName(d, indexName, opts.schema);
      this._statements.push({
        sql: `DROP INDEX IF EXISTS ${idxSql}`,
        params: [],
      });
    }
    return this;
  }

  /**
   * Queues a raw SQL statement or parameterized `sql\`...\`` fragment (for data migrations).
   * @param {string | import('./sql-tag.js').SqlFragment} sqlOrFragment
   * @param {unknown[]} [params]
   */
  raw(sqlOrFragment, params = []) {
    if (isSqlFragment(sqlOrFragment)) {
      const compiled = compileSql(sqlOrFragment, this.dialect, 1);
      this._statements.push({ sql: compiled.text, params: compiled.params });
    } else {
      this._statements.push({ sql: String(sqlOrFragment), params: params.slice() });
    }
    return this;
  }

  /**
   * Returns all queued statements without executing them.
   */
  toSql() {
    return this._statements.slice();
  }

  /**
   * Executes all queued statements in sequence against an executor (`conn`, `manager`, or `dataSource`),
   * then clears the queue.
   * @param {{ query?: Function, execute: Function }} executor
   */
  async execute(executor) {
    const batch = this._statements.splice(0);
    for (const stmt of batch) {
      await executor.execute(stmt.sql, stmt.params);
    }
    return batch.length;
  }
}

/**
 * Introspects a live database into a normalized SchemaSnapshot.
 * @param {any} driver
 * @param {{ schemas?: string[] }} [opts]
 */
export async function introspectDatabase(driver, opts = {}) {
  const dialect = driver.dialect;
  /** @type {{ version: number, dialect: string, tables: Record<string, any> }} */
  const snapshot = {
    version: 1,
    dialect: dialect.name,
    tables: Object.create(null),
  };

  if (dialect.name === 'sqlite') {
    /** @type {string[]} */
    const explicitSchemas = [];
    if (Array.isArray(opts.schemas)) {
      for (const s of opts.schemas) {
        if (typeof s === 'string' && s.length > 0) {
          assertSafeKey(s);
          if (!explicitSchemas.includes(s)) explicitSchemas.push(s);
        }
      }
    }

    /** @type {Set<string> | null} */
    let attachedSchemas = null;
    if (explicitSchemas.length > 0) {
      snapshot.defaultSchema = 'main';
      const dbListRes = await driver.query('PRAGMA database_list');
      attachedSchemas = new Set(
        (dbListRes.rows ?? [])
          .map((r) => String(r.name ?? ''))
          .filter((name) => name.length > 0)
      );
    }

    /** @type {Array<string | null>} */
    const targetSchemas = explicitSchemas.includes('main')
      ? explicitSchemas
      : [null, ...explicitSchemas];

    for (const targetSchema of targetSchemas) {
      if (targetSchema !== null && attachedSchemas && !attachedSchemas.has(targetSchema)) {
        continue;
      }
      const qSchema = targetSchema ? dialect.quoteIdent(targetSchema) : null;
      const pragmaPrefix = qSchema ? `${qSchema}.` : '';
      const tablesSql = qSchema
        ? `SELECT name FROM ${qSchema}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
        : dialect.currentSchemaIntrospectionSql();
      const tablesRes = await driver.query(tablesSql);

      for (const row of tablesRes.rows) {
        const tableName = String(row.name);
        if (INTERNAL_TABLES.has(tableName)) continue;
        assertSafeKey(tableName);

        const colsRes = await driver.query(`PRAGMA ${pragmaPrefix}table_info(${dialect.quoteIdent(tableName)})`);
        /** @type {Record<string, any>} */
        const columns = Object.create(null);
        for (const c of colsRes.rows) {
          const colName = assertSafeKey(String(c.name));
          const sqlType = String(c.type || 'TEXT').toUpperCase();
          const parsedDefault = parseIntrospectedSqlDefault(c.dflt_value ?? null, 'sqlite', { sqlType });
          /** @type {Record<string, any>} */
          const colEntry = {
            columnName: colName,
            sqlType,
            nullable: Number(c.notnull) === 0 && Number(c.pk) === 0,
            primary: Number(c.pk) > 0,
            hasDefault: parsedDefault.hasDefault,
            defaultValue: parsedDefault.defaultValue,
          };
          if (parsedDefault.defaultRaw !== undefined) {
            colEntry.defaultRaw = parsedDefault.defaultRaw;
          }
          columns[colName] = colEntry;
        }

        const idxListRes = await driver.query(`PRAGMA ${pragmaPrefix}index_list(${dialect.quoteIdent(tableName)})`);
        /** @type {Record<string, any>} */
        const indexes = Object.create(null);
        for (const idx of idxListRes.rows) {
          const idxName = assertSafeKey(String(idx.name));
          if (idxName.startsWith('sqlite_autoindex_')) continue;
          const idxInfoRes = await driver.query(`PRAGMA ${pragmaPrefix}index_info(${dialect.quoteIdent(idxName)})`);
          const idxCols = idxInfoRes.rows
            .sort((a, b) => Number(a.seqno) - Number(b.seqno))
            .map((r) => String(r.name));
          indexes[idxName] = {
            name: idxName,
            columns: idxCols,
            unique: Number(idx.unique) === 1,
          };
        }

        const fkRes = await driver.query(`PRAGMA ${pragmaPrefix}foreign_key_list(${dialect.quoteIdent(tableName)})`);
        const foreignKeys = fkRes.rows.map((f) => ({
          column: String(f.from),
          refTable: String(f.table),
          refColumn: String(f.to),
          onDelete: f.on_delete && f.on_delete !== 'NO ACTION' ? String(f.on_delete) : null,
          onUpdate: f.on_update && f.on_update !== 'NO ACTION' ? String(f.on_update) : null,
        }));

        const tblKey = assertSafeKey(getTableSnapshotKey(tableName, targetSchema));
        snapshot.tables[tblKey] = { name: tableName, schema: targetSchema, columns, indexes, foreignKeys };
      }
    }
    return snapshot;
  }

  if (dialect.name === 'postgres') {
    /** @type {string[]} */
    const explicitSchemas = [];
    if (Array.isArray(opts.schemas)) {
      for (const s of opts.schemas) {
        if (typeof s === 'string' && s.length > 0 && !explicitSchemas.includes(s)) {
          explicitSchemas.push(s);
        }
      }
    }
    /** @type {string | null} */
    let activeDefaultSchema = null;
    if (explicitSchemas.length > 0) {
      const schemaRes = await driver.query(`SELECT current_schema() AS schema`);
      const row0 = schemaRes.rows?.[0];
      const rawDefault = row0?.schema ?? row0?.current_schema ?? null;
      if (typeof rawDefault === 'string' && rawDefault.length > 0) {
        activeDefaultSchema = rawDefault;
        snapshot.defaultSchema = activeDefaultSchema;
      }
    }
    /** @type {Array<string | null>} */
    const targetSchemas =
      activeDefaultSchema && explicitSchemas.includes(activeDefaultSchema)
        ? explicitSchemas
        : [null, ...explicitSchemas];

    for (const targetSchema of targetSchemas) {
      const tablesRes = targetSchema
        ? await driver.query(
            `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name`,
            [targetSchema]
          )
        : await driver.query(
            `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name`
          );

      for (const row of tablesRes.rows) {
        const tableName = assertSafeKey(String(row.name ?? row.table_name));
        if (INTERNAL_TABLES.has(tableName)) continue;
        const schemaFilterSql = targetSchema ? '$2' : 'current_schema()';
        const qParams = targetSchema ? [tableName, targetSchema] : [tableName];

        const colsRes = await driver.query(
          `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = ${schemaFilterSql} AND table_name = $1 ORDER BY ordinal_position`,
          qParams
        );
        /** @type {Record<string, any>} */
        const columns = Object.create(null);
        for (const c of colsRes.rows) {
          const colName = assertSafeKey(String(c.column_name));
          const sqlType = String(c.data_type || 'TEXT').toUpperCase();
          const parsedDefault = parseIntrospectedSqlDefault(c.column_default ?? null, 'postgres', { sqlType });
          /** @type {Record<string, any>} */
          const colEntry = {
            columnName: colName,
            sqlType,
            nullable: String(c.is_nullable).toUpperCase() === 'YES',
            primary: false,
            hasDefault: parsedDefault.hasDefault,
            defaultValue: parsedDefault.defaultValue,
          };
          if (parsedDefault.defaultRaw !== undefined) {
            colEntry.defaultRaw = parsedDefault.defaultRaw;
          }
          columns[colName] = colEntry;
        }

        // Introspect primary key columns
        const pkRes = await driver.query(
          `SELECT kcu.column_name FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = ${schemaFilterSql} AND tc.table_name = $1 ORDER BY kcu.ordinal_position`,
          qParams
        );
        for (const pkRow of pkRes.rows) {
          const pkCol = String(pkRow.column_name);
          if (Object.hasOwn(columns, pkCol)) {
            columns[pkCol].primary = true;
          }
        }

        // Introspect explicit non-PK, non-constraint-backed indexes (excludes implicit UNIQUE constraint indexes)
        const idxRes = await driver.query(
          `SELECT i.relname AS index_name, ix.indisunique AS is_unique, a.attname AS column_name, array_position(ix.indkey::int2[], a.attnum) AS seq FROM pg_class t JOIN pg_namespace ns ON ns.oid = t.relnamespace JOIN pg_index ix ON t.oid = ix.indrelid JOIN pg_class i ON i.oid = ix.indexrelid JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(ix.indkey) LEFT JOIN pg_constraint con ON con.conindid = ix.indexrelid WHERE ns.nspname = ${schemaFilterSql} AND t.relname = $1 AND NOT ix.indisprimary AND con.oid IS NULL ORDER BY i.relname, seq`,
          qParams
        );
        /** @type {Record<string, { name: string, columns: string[], unique: boolean }>} */
        const indexes = Object.create(null);
        for (const idxRow of idxRes.rows) {
          const idxName = assertSafeKey(String(idxRow.index_name));
          if (!Object.hasOwn(indexes, idxName)) {
            indexes[idxName] = {
              name: idxName,
              columns: [],
              unique: Boolean(idxRow.is_unique),
            };
          }
          indexes[idxName].columns.push(String(idxRow.column_name));
        }

        // Introspect foreign keys (ordinal-aligned via pg_constraint + pg_attribute so composite FKs never cartesian-multiply)
        const fkRes = await driver.query(
          `SELECT src_att.attname AS column_name, ref_ns.nspname AS ref_schema, ref_rel.relname AS ref_table, ref_att.attname AS ref_column, CASE c.confdeltype WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' WHEN 'd' THEN 'SET DEFAULT' WHEN 'r' THEN 'RESTRICT' ELSE 'NO ACTION' END AS on_delete, CASE c.confupdtype WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' WHEN 'd' THEN 'SET DEFAULT' WHEN 'r' THEN 'RESTRICT' ELSE 'NO ACTION' END AS on_update FROM pg_constraint c JOIN pg_class src_rel ON src_rel.oid = c.conrelid JOIN pg_namespace src_ns ON src_ns.oid = src_rel.relnamespace JOIN pg_class ref_rel ON ref_rel.oid = c.confrelid JOIN pg_namespace ref_ns ON ref_ns.oid = ref_rel.relnamespace JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS cols(src_attnum, ref_attnum, ord) ON true JOIN pg_attribute src_att ON src_att.attrelid = c.conrelid AND src_att.attnum = cols.src_attnum JOIN pg_attribute ref_att ON ref_att.attrelid = c.confrelid AND ref_att.attnum = cols.ref_attnum WHERE c.contype = 'f' AND src_ns.nspname = ${schemaFilterSql} AND src_rel.relname = $1 ORDER BY c.conname, cols.ord`,
          qParams
        );
        const foreignKeys = fkRes.rows.map((f) => {
          const onDel = f.on_delete ?? f.delete_rule ?? null;
          const onUpd = f.on_update ?? f.update_rule ?? null;
          return {
            column: String(f.column_name),
            refSchema: f.ref_schema ? String(f.ref_schema) : null,
            refTable: String(f.ref_table),
            refColumn: String(f.ref_column),
            onDelete: onDel && String(onDel).toUpperCase() !== 'NO ACTION' ? String(onDel) : null,
            onUpdate: onUpd && String(onUpd).toUpperCase() !== 'NO ACTION' ? String(onUpd) : null,
          };
        });

        const tblKey = assertSafeKey(getTableSnapshotKey(tableName, targetSchema));
        snapshot.tables[tblKey] = { name: tableName, schema: targetSchema, columns, indexes, foreignKeys };
      }
    }
    return snapshot;
  }

  if (dialect.name === 'mysql') {
    /** @type {string[]} */
    const explicitSchemas = [];
    if (Array.isArray(opts.schemas)) {
      for (const s of opts.schemas) {
        if (typeof s === 'string' && s.length > 0 && !explicitSchemas.includes(s)) {
          explicitSchemas.push(s);
        }
      }
    }
    /** @type {string | null} */
    let activeDefaultSchema = null;
    if (explicitSchemas.length > 0) {
      const schemaRes = await driver.query('SELECT DATABASE() AS `schema`');
      const row0 = schemaRes.rows?.[0];
      const rawDefault = row0?.schema ?? row0?.SCHEMA ?? row0?.['DATABASE()'] ?? null;
      if (typeof rawDefault === 'string' && rawDefault.length > 0) {
        activeDefaultSchema = rawDefault;
        snapshot.defaultSchema = activeDefaultSchema;
      }
    }
    /** @type {Array<string | null>} */
    const targetSchemas =
      activeDefaultSchema && explicitSchemas.includes(activeDefaultSchema)
        ? explicitSchemas
        : [null, ...explicitSchemas];

    for (const targetSchema of targetSchemas) {
      const tablesRes = targetSchema
        ? await driver.query(
            `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? AND table_type = 'BASE TABLE' ORDER BY table_name`,
            [targetSchema]
          )
        : await driver.query(
            `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name`
          );

      for (const row of tablesRes.rows) {
        const tableName = assertSafeKey(String(row.name ?? row.TABLE_NAME ?? row.table_name));
        if (INTERNAL_TABLES.has(tableName)) continue;
        const schemaExpr = targetSchema ? '?' : 'DATABASE()';
        const qParams = targetSchema ? [targetSchema, tableName] : [tableName];

        const colsRes = await driver.query(
          `SELECT column_name, column_type, is_nullable, column_key, column_default, extra FROM information_schema.columns WHERE table_schema = ${schemaExpr} AND table_name = ? ORDER BY ordinal_position`,
          qParams
        );
        /** @type {Record<string, any>} */
        const columns = Object.create(null);
        for (const c of colsRes.rows) {
          const colName = assertSafeKey(String(c.column_name ?? c.COLUMN_NAME));
          const colKey = String(c.column_key ?? c.COLUMN_KEY ?? '');
          const sqlType = String(c.column_type ?? c.COLUMN_TYPE ?? c.data_type ?? c.DATA_TYPE ?? 'TEXT').toUpperCase();
          const rawDefault = c.column_default ?? c.COLUMN_DEFAULT ?? null;
          const extra = String(c.extra ?? c.EXTRA ?? '');
          const parsedDefault = parseIntrospectedSqlDefault(rawDefault, 'mysql', { sqlType, extra });
          /** @type {Record<string, any>} */
          const colEntry = {
            columnName: colName,
            sqlType,
            nullable: String(c.is_nullable ?? c.IS_NULLABLE).toUpperCase() === 'YES',
            primary: colKey === 'PRI',
            unique: colKey === 'UNI',
            hasDefault: parsedDefault.hasDefault,
            defaultValue: parsedDefault.defaultValue,
          };
          if (parsedDefault.defaultRaw !== undefined) {
            colEntry.defaultRaw = parsedDefault.defaultRaw;
          }
          columns[colName] = colEntry;
        }

        // Introspect non-PRIMARY indexes
        const idxRes = await driver.query(
          `SELECT index_name, column_name, non_unique, seq_in_index FROM information_schema.statistics WHERE table_schema = ${schemaExpr} AND table_name = ? AND index_name <> 'PRIMARY' ORDER BY index_name, seq_in_index`,
          qParams
        );
        /** @type {Record<string, { name: string, columns: string[], unique: boolean }>} */
        const rawIndexes = Object.create(null);
        for (const idxRow of idxRes.rows) {
          const idxName = assertSafeKey(String(idxRow.index_name ?? idxRow.INDEX_NAME));
          const idxCol = String(idxRow.column_name ?? idxRow.COLUMN_NAME);
          const nonUnique = Number(idxRow.non_unique ?? idxRow.NON_UNIQUE ?? 1);
          if (!Object.hasOwn(rawIndexes, idxName)) {
            rawIndexes[idxName] = {
              name: idxName,
              columns: [],
              unique: nonUnique === 0,
            };
          }
          rawIndexes[idxName].columns.push(idxCol);
        }

        // Introspect foreign keys (including constraint_name and ref_schema so InnoDB auto-FK indexes are excluded cleanly)
        const fkRes = await driver.query(
          `SELECT kcu.constraint_name, kcu.column_name, kcu.referenced_table_schema AS ref_schema, kcu.referenced_table_name AS ref_table, kcu.referenced_column_name AS ref_column, rc.delete_rule AS on_delete, rc.update_rule AS on_update FROM information_schema.key_column_usage kcu JOIN information_schema.referential_constraints rc ON kcu.constraint_name = rc.constraint_name AND kcu.table_schema = rc.constraint_schema WHERE kcu.table_schema = ${schemaExpr} AND kcu.table_name = ? AND kcu.referenced_table_name IS NOT NULL ORDER BY kcu.ordinal_position`,
          qParams
        );
        /** @type {Set<string>} */
        const fkConstraintNames = new Set();
        /** @type {Set<string>} */
        const fkColumns = new Set();
        const foreignKeys = fkRes.rows.map((f) => {
          const cName = f.constraint_name ?? f.CONSTRAINT_NAME;
          const col = String(f.column_name ?? f.COLUMN_NAME);
          if (cName) fkConstraintNames.add(String(cName));
          fkColumns.add(col);
          const onDel = f.on_delete ?? f.DELETE_RULE ?? null;
          const onUpd = f.on_update ?? f.UPDATE_RULE ?? null;
          const refSchemaRaw = f.ref_schema ?? f.REFERENCED_TABLE_SCHEMA ?? null;
          return {
            column: col,
            refSchema: refSchemaRaw ? String(refSchemaRaw) : null,
            refTable: String(f.ref_table ?? f.REFERENCED_TABLE_NAME),
            refColumn: String(f.ref_column ?? f.REFERENCED_COLUMN_NAME),
            onDelete: onDel && String(onDel).toUpperCase() !== 'NO ACTION' ? String(onDel) : null,
            onUpdate: onUpd && String(onUpd).toUpperCase() !== 'NO ACTION' ? String(onUpd) : null,
          };
        });

        // Filter out implicit single-column UNIQUE indexes and InnoDB auto-created FK support indexes
        /** @type {Record<string, { name: string, columns: string[], unique: boolean }>} */
        const indexes = Object.create(null);
        for (const [idxName, idx] of Object.entries(rawIndexes)) {
          if (idx.unique && idx.columns.length === 1 && idxName === idx.columns[0]) {
            if (Object.hasOwn(columns, idx.columns[0])) {
              columns[idx.columns[0]].unique = true;
            }
            continue;
          }
          if (
            !idx.unique &&
            idx.columns.length === 1 &&
            fkColumns.has(idx.columns[0]) &&
            (idxName === idx.columns[0] || fkConstraintNames.has(idxName) || /_ibfk_\d+$/i.test(idxName))
          ) {
            continue;
          }
          indexes[idxName] = idx;
        }

        const tblKey = assertSafeKey(getTableSnapshotKey(tableName, targetSchema));
        snapshot.tables[tblKey] = { name: tableName, schema: targetSchema, columns, indexes, foreignKeys };
      }
    }
    return snapshot;
  }

  return snapshot;
}

/**
 * Topologically sorts entity metadata so referenced parent tables come before dependent FK tables.
 * Keys entities by schema+table so identically named tables in separate schemas never collide.
 * @param {any[]} metas
 */
function topologicalSortEntities(metas) {
  /** @type {Map<string, any>} */
  const byKey = new Map();
  for (const m of metas) {
    byKey.set(getTableSnapshotKey(m.table, m.schema), m);
  }
  /** @type {Set<string>} */
  const visited = new Set();
  /** @type {Set<string>} */
  const visiting = new Set();
  /** @type {any[]} */
  const ordered = [];

  /** @param {any} meta */
  function visit(meta) {
    const key = getTableSnapshotKey(meta.table, meta.schema);
    if (visited.has(key) || visiting.has(key)) return;
    visiting.add(key);
    for (const colDef of meta.getColumns()) {
      const ref = colDef.references;
      if (ref?.table) {
        const refKey = getTableSnapshotKey(ref.table, ref.schema ?? null);
        const target = byKey.get(refKey) ?? byKey.get(getTableSnapshotKey(ref.table, meta.schema)) ?? byKey.get(ref.table);
        if (target && getTableSnapshotKey(target.table, target.schema) !== key) {
          visit(target);
        }
      }
    }
    visiting.delete(key);
    visited.add(key);
    ordered.push(meta);
  }

  for (const m of metas) visit(m);
  return ordered;
}

/**
 * Builds a normalized SchemaSnapshot from registered EntityMetadata definitions (including ManyToMany join tables).
 * @param {any[]} entities
 * @param {any} dialect
 * @param {'snake_case' | 'asis'} [namingStrategy='snake_case']
 */
export function buildSnapshotFromEntities(entities, dialect, namingStrategy = 'snake_case') {
  const metas = entities.map((e) => {
    const m = resolveEntityMetadata(e, namingStrategy);
    m.ensureRelationsFinalized();
    return m;
  });

  const sortedMetas = topologicalSortEntities(metas);

  /** @type {{ version: number, dialect: string, tables: Record<string, any> }} */
  const snapshot = {
    version: 1,
    dialect: dialect.name,
    tables: Object.create(null),
  };

  for (const meta of sortedMetas) {
    /** @type {Record<string, any>} */
    const columns = Object.create(null);
    /** @type {any[]} */
    const foreignKeys = [];

    for (const colDef of meta.getColumns()) {
      const colName = assertSafeKey(colDef.columnName);
      const isFnDefault = typeof colDef.defaultValue === 'function';
      const hasDefaultRaw = typeof colDef.defaultRaw === 'string' && colDef.defaultRaw.length > 0;
      const hasSqlDefault =
        !isFnDefault && Boolean(colDef.hasDefault) && (hasDefaultRaw || colDef.defaultValue !== undefined);
      /** @type {Record<string, any>} */
      const colSnapshot = {
        propertyName: colDef.propertyName,
        columnName: colName,
        kind: colDef.kind,
        sqlType: dialect.mapColumnType(colDef).toUpperCase(),
        primary: colDef.primary,
        autoIncrement: colDef.autoIncrement,
        generated: colDef.generated,
        nullable: colDef.nullable,
        unique: colDef.unique,
        hasDefault: hasSqlDefault,
        defaultValue: hasSqlDefault ? (colDef.defaultValue ?? null) : null,
        length: colDef.length,
        precision: colDef.precision,
        scale: colDef.scale,
        enumValues: colDef.enumValues,
        isCreatedAt: colDef.isCreatedAt,
        isUpdatedAt: colDef.isUpdatedAt,
        isDeletedAt: colDef.isDeletedAt,
        isVersion: colDef.isVersion,
        references: colDef.references,
        nativeType: colDef.nativeType,
      };
      if (hasSqlDefault && hasDefaultRaw) {
        colSnapshot.defaultRaw = colDef.defaultRaw;
      }
      columns[colName] = colSnapshot;
      if (colDef.references) {
        foreignKeys.push({
          column: colName,
          refSchema: colDef.references.schema ?? null,
          refTable: colDef.references.table,
          refColumn: colDef.references.column,
          onDelete: colDef.references.onDelete,
          onUpdate: colDef.references.onUpdate,
        });
      }
    }

    /** @type {Record<string, any>} */
    const indexes = Object.create(null);
    for (const idx of meta.indexes) {
      const idxName = assertSafeKey(idx.name);
      indexes[idxName] = {
        name: idxName,
        columns: idx.columnNames.slice(),
        unique: idx.unique,
        where: normalizeIndexWhere(idx.where, dialect),
      };
    }

    const tblKey = assertSafeKey(getTableSnapshotKey(meta.table, meta.schema));
    snapshot.tables[tblKey] = {
      name: meta.table,
      schema: meta.schema ?? null,
      columns,
      indexes,
      foreignKeys,
    };
  }

  // Synthesize ManyToMany join tables
  for (const meta of sortedMetas) {
    for (const rel of Object.values(meta.relations)) {
      if (rel.kind !== 'manyToMany' || !rel.isOwning) continue;
      const resolved = meta.resolveRelation(rel.propertyName);
      const jtName = resolved.joinTableName;
      const jtSchema = resolved.joinTableSchema ?? meta.schema ?? null;
      const jtKey = assertSafeKey(getTableSnapshotKey(jtName, jtSchema));
      if (Object.hasOwn(snapshot.tables, jtKey)) continue;

      const srcPk = resolved.sourcePk;
      const tgtPk = resolved.targetPk;
      const onDelete = rel.onDelete || 'CASCADE';

      const jtCols = Object.create(null);
      jtCols[assertSafeKey(resolved.joinColumn)] = {
        columnName: resolved.joinColumn,
        kind: srcPk.kind,
        sqlType: dialect.mapColumnType(srcPk).toUpperCase(),
        primary: true,
        autoIncrement: false,
        nullable: false,
        unique: false,
        hasDefault: false,
        defaultValue: null,
        length: srcPk.length,
        references: {
          table: meta.table,
          schema: meta.schema ?? null,
          column: srcPk.columnName,
          onDelete,
          onUpdate: rel.onUpdate,
        },
      };
      jtCols[assertSafeKey(resolved.inverseJoinColumn)] = {
        columnName: resolved.inverseJoinColumn,
        kind: tgtPk.kind,
        sqlType: dialect.mapColumnType(tgtPk).toUpperCase(),
        primary: true,
        autoIncrement: false,
        nullable: false,
        unique: false,
        hasDefault: false,
        defaultValue: null,
        length: tgtPk.length,
        references: {
          table: resolved.targetMeta.table,
          schema: resolved.targetMeta.schema ?? null,
          column: tgtPk.columnName,
          onDelete,
          onUpdate: rel.onUpdate,
        },
      };

      const jtIdxName = assertSafeKey(`idx_${toSnakeCase(jtName)}_${toSnakeCase(resolved.inverseJoinColumn)}`);
      const jtIndexes = Object.create(null);
      jtIndexes[jtIdxName] = {
        name: jtIdxName,
        columns: [resolved.inverseJoinColumn],
        unique: false,
      };

      snapshot.tables[jtKey] = {
        name: jtName,
        schema: jtSchema,
        isJoinTable: true,
        columns: jtCols,
        indexes: jtIndexes,
        foreignKeys: [
          {
            column: resolved.joinColumn,
            refSchema: meta.schema ?? null,
            refTable: meta.table,
            refColumn: srcPk.columnName,
            onDelete,
            onUpdate: rel.onUpdate,
          },
          {
            column: resolved.inverseJoinColumn,
            refSchema: resolved.targetMeta.schema ?? null,
            refTable: resolved.targetMeta.table,
            refColumn: tgtPk.columnName,
            onDelete,
            onUpdate: rel.onUpdate,
          },
        ],
      };
    }
  }

  return snapshot;
}

/**
 * Normalizes a SQL type string for structural diff comparison across snapshots & live databases.
 * @param {unknown} rawSqlType
 * @param {boolean} [stripParams=false]
 * @returns {string}
 */
function normalizeComparableSqlType(rawSqlType, stripParams = false) {
  let t = String(rawSqlType || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .replace(/\s*\(\s*/g, '(')
    .replace(/\s*,\s*/g, ',')
    .replace(/\s*\)/g, ')');
  if (t === 'CHARACTER VARYING') t = 'VARCHAR';
  else if (t.startsWith('CHARACTER VARYING(')) t = 'VARCHAR' + t.slice('CHARACTER VARYING'.length);
  else if (t === 'CHARACTER') t = 'CHAR';
  else if (t.startsWith('CHARACTER(')) t = 'CHAR' + t.slice('CHARACTER'.length);
  else if (t === 'INT4' || t === 'INTEGER' || t === 'SERIAL') t = 'INT';
  else if (t === 'INT8' || t === 'BIGSERIAL') t = 'BIGINT';
  else if (t === 'INT2' || t === 'SMALLSERIAL') t = 'SMALLINT';
  else if (t === 'BOOL' || t === 'TINYINT(1)') t = 'BOOLEAN';
  else if (t === 'DOUBLE PRECISION' || t === 'FLOAT8') t = 'DOUBLE';
  else if (t === 'REAL' || t === 'FLOAT4') t = 'FLOAT';
  else if (t === 'TIMESTAMP WITH TIME ZONE') t = 'TIMESTAMPTZ';
  else if (t === 'TIMESTAMP WITHOUT TIME ZONE') t = 'TIMESTAMP';
  else if (t === 'NUMERIC') t = 'DECIMAL';
  else if (t.startsWith('NUMERIC(')) t = 'DECIMAL' + t.slice('NUMERIC'.length);
  t = t.replace(/^(TINYINT|SMALLINT|MEDIUMINT|INT|BIGINT)\(\d+\)$/, '$1');
  if (stripParams) {
    t = t.replace(/\([^)]*\)$/, '');
  }
  return t;
}

/**
 * Serializes a column default metadata value deterministically for snapshot comparison.
 * @param {any} col
 * @returns {string}
 */
function serializeComparableDefault(col) {
  if (col.generated === 'now' || col.isCreatedAt || col.isUpdatedAt) {
    return '__NOW__';
  }
  if (!col.hasDefault) return '__NONE__';
  if (typeof col.defaultRaw === 'string' && col.defaultRaw.length > 0) {
    return `raw:${col.defaultRaw}`;
  }
  const v = col.defaultValue;
  if (v === undefined || typeof v === 'function') return '__NONE__';
  if (v === null) return '__NULL__';
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) {
      throw new RangeError('Invalid Date default value');
    }
    return `date:${v.toISOString()}`;
  }
  if (typeof v === 'bigint') return `bigint:${v.toString()}`;
  if (isDateTimeColumn(col) && typeof v === 'string') {
    const parsedDate = parseUtcIsoDateString(v);
    if (parsedDate) {
      return `date:${parsedDate.toISOString()}`;
    }
  }
  if (isBigIntColumn(col)) {
    if (typeof v === 'number' && Number.isSafeInteger(v)) {
      return `bigint:${BigInt(v).toString()}`;
    }
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if (/^[+-]?\d+$/.test(trimmed)) {
        return `bigint:${BigInt(trimmed).toString()}`;
      }
    }
  }
  return JSON.stringify(v);
}

/**
 * Serializes a column foreign-key reference deterministically for snapshot comparison.
 * @param {any} ref
 * @returns {string}
 */
function serializeComparableRef(ref) {
  if (!ref || !ref.table) return '';
  return JSON.stringify({
    schema: ref.schema ?? null,
    table: ref.table,
    column: ref.column ?? 'id',
    onDelete: ref.onDelete ? String(ref.onDelete).toUpperCase() : null,
    onUpdate: ref.onUpdate ? String(ref.onUpdate).toUpperCase() : null,
  });
}

/**
 * Detects structural alterations between a previous and next snapshot column definition.
 * Safely accounts for partial metadata returned by live database introspection (`prevCol.kind === undefined`).
 * @param {any} prevCol
 * @param {any} nextCol
 * @returns {string[]}
 */
function detectColumnChanges(prevCol, nextCol) {
  /** @type {string[]} */
  const changes = [];
  const isLivePrev = prevCol.kind === undefined;

  if (prevCol.sqlType !== undefined && nextCol.sqlType !== undefined) {
    const stripParams = isLivePrev && !String(prevCol.sqlType).includes('(');
    const prevType = normalizeComparableSqlType(prevCol.sqlType, stripParams);
    const nextType = normalizeComparableSqlType(nextCol.sqlType, stripParams);
    if (prevType !== nextType) {
      changes.push('type');
    }
  } else if (!isLivePrev && prevCol.kind !== nextCol.kind) {
    changes.push('type');
  }

  if (Boolean(prevCol.nullable) !== Boolean(nextCol.nullable)) {
    changes.push('nullable');
  }

  if (Boolean(prevCol.primary) !== Boolean(nextCol.primary)) {
    changes.push('primary');
  }

  if (!isLivePrev) {
    if (
      (prevCol.length ?? null) !== (nextCol.length ?? null) ||
      (prevCol.precision ?? null) !== (nextCol.precision ?? null) ||
      (prevCol.scale ?? null) !== (nextCol.scale ?? null) ||
      (prevCol.nativeType ?? null) !== (nextCol.nativeType ?? null) ||
      JSON.stringify(prevCol.enumValues ?? null) !== JSON.stringify(nextCol.enumValues ?? null)
    ) {
      if (!changes.includes('type')) changes.push('type');
    }
    if (Boolean(prevCol.unique) !== Boolean(nextCol.unique)) {
      changes.push('unique');
    }
    if (serializeComparableDefault(prevCol) !== serializeComparableDefault(nextCol)) {
      changes.push('default');
    }
    if (serializeComparableRef(prevCol.references) !== serializeComparableRef(nextCol.references)) {
      changes.push('references');
    }
  }

  return changes;
}

/**
 * Detects whether an existing index definition changed columns, uniqueness, or partial WHERE predicate.
 * @param {any} prevIdx
 * @param {any} nextIdx
 * @returns {boolean}
 */
function hasIndexChanged(prevIdx, nextIdx) {
  if (Boolean(prevIdx.unique) !== Boolean(nextIdx.unique)) return true;
  const prevCols = Array.isArray(prevIdx.columns) ? prevIdx.columns : [];
  const nextCols = Array.isArray(nextIdx.columns) ? nextIdx.columns : [];
  if (prevCols.length !== nextCols.length) return true;
  for (let i = 0; i < prevCols.length; i += 1) {
    if (prevCols[i] !== nextCols[i]) return true;
  }
  if (prevIdx.where !== undefined && (prevIdx.where ?? null) !== (nextIdx.where ?? null)) {
    return true;
  }
  return false;
}

/**
 * Computes structural diff between two SchemaSnapshots (`fromSnapshot` -> `toSnapshot`).
 * Uses null-safe own-property checks and schema-qualified keys.
 * @param {any} fromSnapshot
 * @param {any} toSnapshot
 */
export function diffSnapshots(fromSnapshot, toSnapshot) {
  /** @type {Record<string, any>} */
  const prevTables = Object.create(null);
  if (fromSnapshot?.tables && typeof fromSnapshot.tables === 'object') {
    for (const [rawKey, tbl] of Object.entries(fromSnapshot.tables)) {
      if (!tbl || typeof tbl !== 'object') continue;
      const tblName = tbl.name ?? rawKey;
      const canonicalKey = assertSafeKey(getTableSnapshotKey(tblName, tbl.schema ?? null));
      prevTables[canonicalKey] = tbl;
    }
  }

  /** @type {Record<string, any>} */
  const nextTables = Object.create(null);
  if (toSnapshot?.tables && typeof toSnapshot.tables === 'object') {
    for (const [rawKey, tbl] of Object.entries(toSnapshot.tables)) {
      if (!tbl || typeof tbl !== 'object') continue;
      const tblName = tbl.name ?? rawKey;
      const canonicalKey = assertSafeKey(getTableSnapshotKey(tblName, tbl.schema ?? null));
      nextTables[canonicalKey] = tbl;
    }
  }

  /** @type {any[]} */
  const tablesToCreate = [];
  /** @type {string[]} */
  const tablesToDrop = [];
  /** @type {Array<{ table: string, tableKey: string, schema: string | null, column: any }>} */
  const columnsToAdd = [];
  /** @type {Array<{ table: string, tableKey: string, schema: string | null, columnName: string }>} */
  const columnsToDrop = [];
  /** @type {Array<{ table: string, tableKey: string, schema: string | null, columnName: string, previous: any, column: any, changes: string[] }>} */
  const columnsToAlter = [];
  /** @type {Array<{ table: string, tableKey: string, schema: string | null, index: any }>} */
  const indexesToAdd = [];
  /** @type {Array<{ table: string, tableKey: string, schema: string | null, indexName: string }>} */
  const indexesToDrop = [];
  /** @type {Array<{ table: string, tableKey: string, schema: string | null, indexName: string, previous: any, index: any }>} */
  const indexesToAlter = [];

  const defaultSchema = fromSnapshot?.defaultSchema ?? toSnapshot?.defaultSchema ?? null;
  /** @type {Set<string>} */
  const matchedPrevKeys = new Set();

  for (const [tableKey, nextTable] of Object.entries(nextTables)) {
    const tableName = nextTable.name ?? tableKey;
    const tblSchema = nextTable.schema ?? null;
    let matchedPrevKey = Object.hasOwn(prevTables, tableKey) ? tableKey : null;
    if (!matchedPrevKey && defaultSchema) {
      const altKey =
        tblSchema === null
          ? assertSafeKey(getTableSnapshotKey(tableName, defaultSchema))
          : tblSchema === defaultSchema
            ? assertSafeKey(tableName)
            : null;
      if (altKey && Object.hasOwn(prevTables, altKey) && !Object.hasOwn(nextTables, altKey)) {
        matchedPrevKey = altKey;
      }
    }
    const prevTable = matchedPrevKey ? prevTables[matchedPrevKey] : null;
    if (!prevTable) {
      tablesToCreate.push(nextTable);
      continue;
    }
    matchedPrevKeys.add(matchedPrevKey);

    const prevCols = prevTable.columns ?? Object.create(null);
    const nextCols = nextTable.columns ?? Object.create(null);
    for (const [colName, nextCol] of Object.entries(nextCols)) {
      if (!Object.hasOwn(prevCols, colName)) {
        columnsToAdd.push({ table: tableName, tableKey, schema: tblSchema, column: nextCol });
      } else {
        const changes = detectColumnChanges(prevCols[colName], nextCol);
        if (changes.length > 0) {
          columnsToAlter.push({
            table: tableName,
            tableKey,
            schema: tblSchema,
            columnName: colName,
            previous: prevCols[colName],
            column: nextCol,
            changes,
          });
        }
      }
    }

    for (const colName of Object.keys(prevCols)) {
      if (!Object.hasOwn(nextCols, colName)) {
        columnsToDrop.push({ table: tableName, tableKey, schema: tblSchema, columnName: colName });
      }
    }

    const prevIndexes = prevTable.indexes ?? Object.create(null);
    const nextIndexes = nextTable.indexes ?? Object.create(null);
    for (const [idxName, nextIdx] of Object.entries(nextIndexes)) {
      if (!Object.hasOwn(prevIndexes, idxName)) {
        indexesToAdd.push({ table: tableName, tableKey, schema: tblSchema, index: nextIdx });
      } else if (hasIndexChanged(prevIndexes[idxName], nextIdx)) {
        indexesToAlter.push({
          table: tableName,
          tableKey,
          schema: tblSchema,
          indexName: idxName,
          previous: prevIndexes[idxName],
          index: nextIdx,
        });
      }
    }
    for (const idxName of Object.keys(prevIndexes)) {
      if (!Object.hasOwn(nextIndexes, idxName)) {
        indexesToDrop.push({ table: tableName, tableKey, schema: tblSchema, indexName: idxName });
      }
    }
  }

  for (const tableKey of Object.keys(prevTables)) {
    if (!matchedPrevKeys.has(tableKey) && !Object.hasOwn(nextTables, tableKey)) {
      tablesToDrop.push(tableKey);
    }
  }

  const hasChanges =
    tablesToCreate.length > 0 ||
    tablesToDrop.length > 0 ||
    columnsToAdd.length > 0 ||
    columnsToDrop.length > 0 ||
    columnsToAlter.length > 0 ||
    indexesToAdd.length > 0 ||
    indexesToDrop.length > 0 ||
    indexesToAlter.length > 0;

  return {
    hasChanges,
    tablesToCreate,
    tablesToDrop,
    columnsToAdd,
    columnsToDrop,
    columnsToAlter,
    indexesToAdd,
    indexesToDrop,
    indexesToAlter,
  };
}

/**
 * Synchronizes registered DataSource entities with the live database.
 * Hard-blocked in the production posture unless `allowUnsafeProductionSync: true` is explicitly passed.
 * The posture fails closed, like `@nulweld/server`'s `isProductionEnv()`: only an explicit
 * `NODE_ENV` of `development`, `dev`, `test`, `testing` or `local` (or an unset `NODE_ENV` under the
 * Node test runner) allows synchronize; `staging`, typos and an unset `NODE_ENV` are production.
 *
 * @param {any} dataSource
 * @param {{ dropUnusedColumns?: boolean }} [options]
 */
/** `NODE_ENV` values that opt out of the production posture (kept in step with `@nulweld/server`). */
const SYNC_NON_PRODUCTION_NODE_ENVS = new Set(['development', 'dev', 'test', 'testing', 'local']);

export async function synchronizeSchema(dataSource, options = {}) {
  const normalizedEnv = String(process.env.NODE_ENV ?? '').trim().toLowerCase();
  const isNonProduction =
    SYNC_NON_PRODUCTION_NODE_ENVS.has(normalizedEnv) ||
    (normalizedEnv === '' && Boolean(process.env.NODE_TEST_CONTEXT));
  if (!isNonProduction && dataSource.options?.allowUnsafeProductionSync !== true) {
    throw new ProductionSyncError();
  }

  const extraSchemas = collectEntitySchemas(dataSource.entities, dataSource.namingStrategy);
  const liveSnapshot = await introspectDatabase(
    dataSource.driver,
    extraSchemas.length > 0 ? { schemas: extraSchemas } : {}
  );
  const desiredSnapshot = buildSnapshotFromEntities(
    dataSource.entities,
    dataSource.dialect,
    dataSource.namingStrategy
  );
  const diff = diffSnapshots(liveSnapshot, desiredSnapshot);

  const builder = new SchemaBuilder(dataSource.dialect);

  for (const tbl of diff.tablesToCreate) {
    builder.createTable(
      tbl.name,
      (t) => {
        const pkCols = [];
        for (const colDef of Object.values(tbl.columns)) {
          t.column(colDef.columnName, colDef);
          if (colDef.primary) pkCols.push(colDef.columnName);
        }
        if (pkCols.length > 1) {
          t.primaryKey(pkCols);
        }
        for (const idx of Object.values(tbl.indexes ?? {})) {
          t.index(idx.name, idx.columns, { unique: idx.unique, where: idx.where ?? null });
        }
      },
      tbl.schema ? { schema: tbl.schema } : {}
    );
  }

  for (const { table, schema, column } of diff.columnsToAdd) {
    builder.addColumn(table, column.columnName, column, schema ? { schema } : {});
  }

  if (options.dropUnusedColumns) {
    /** @type {Set<string>} */
    const droppedIdxKeys = new Set();
    for (const { table, tableKey, schema, indexName } of diff.indexesToDrop) {
      builder.dropIndex(indexName, table, schema ? { schema } : {});
      droppedIdxKeys.add(`${tableKey}\0${indexName}`);
    }
    // Also drop any remaining live index referencing a column about to be dropped
    /** @type {Map<string, Set<string>>} */
    const droppedColsByTable = new Map();
    for (const { tableKey, columnName } of diff.columnsToDrop) {
      let set = droppedColsByTable.get(tableKey);
      if (!set) {
        set = new Set();
        droppedColsByTable.set(tableKey, set);
      }
      set.add(columnName);
    }
    for (const [tableKey, colSet] of droppedColsByTable.entries()) {
      const liveTbl = Object.hasOwn(liveSnapshot.tables, tableKey)
        ? liveSnapshot.tables[tableKey]
        : liveSnapshot.defaultSchema &&
            Object.hasOwn(liveSnapshot.tables, getTableSnapshotKey(tableKey, liveSnapshot.defaultSchema))
          ? liveSnapshot.tables[getTableSnapshotKey(tableKey, liveSnapshot.defaultSchema)]
          : null;
      if (!liveTbl?.indexes) continue;
      for (const [idxName, idx] of Object.entries(liveTbl.indexes)) {
        if (droppedIdxKeys.has(`${tableKey}\0${idxName}`)) continue;
        if (Array.isArray(idx.columns) && idx.columns.some((c) => colSet.has(c))) {
          builder.dropIndex(idxName, liveTbl.name ?? tableKey, liveTbl.schema ? { schema: liveTbl.schema } : {});
          droppedIdxKeys.add(`${tableKey}\0${idxName}`);
        }
      }
    }
    for (const { table, schema, columnName } of diff.columnsToDrop) {
      builder.dropColumn(table, columnName, schema ? { schema } : {});
    }
  }

  for (const { table, schema, index } of diff.indexesToAdd) {
    builder.addIndex(table, index.name, index.columns, {
      unique: index.unique,
      where: index.where ?? null,
      schema: schema ?? null,
    });
  }

  let count = 0;
  if (builder.toSql().length > 0) {
    if (dataSource.dialect.supportsTransactionalDdl && !dataSource.isInTransaction) {
      count = await dataSource.transaction(async (txMgr) => builder.execute(txMgr));
    } else {
      count = await builder.execute(dataSource);
    }
  }
  if (typeof dataSource.driver.clearStatementCache === 'function') {
    dataSource.driver.clearStatementCache();
  }
  return { executedStatements: count, diff };
}
