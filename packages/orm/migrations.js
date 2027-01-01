// @ts-check
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  SchemaBuilder,
  getTableSnapshotKey,
  collectEntitySchemas,
  introspectDatabase,
  buildSnapshotFromEntities,
  diffSnapshots,
  parseIntrospectedSqlDefault,
  isBigIntColumn,
  isDateTimeColumn,
  parseUtcIsoDateString,
} from './schema-builder.js';
import { EntityManager } from './repository.js';
import { isSqlFragment, compileSql } from './sql-tag.js';
import { MigrationError } from './errors.js';
import { sha256, toSnakeCase } from './utils.js';

const MIGRATIONS_TABLE = '_nulweld_migrations';
const SEEDS_TABLE = '_nulweld_seeds';
const ALLOWED_MIGRATION_FORMATS = new Set(['ts', 'js', 'mjs']);

/**
 * Computes deterministic database/schema-namespaced migration lock identifiers
 * for PostgreSQL (`pg_advisory_lock` signed 64-bit integer) and MySQL (`GET_LOCK` <= 64 chars).
 * @param {any} dataSource
 * @returns {{ pgKey: string, mysqlKey: string }}
 */
function computeMigrationLockKeys(dataSource) {
  const opts = dataSource?.options ?? {};
  let dbIdent = opts.database ?? '';
  if (!dbIdent && typeof opts.url === 'string' && opts.url.length > 0) {
    try {
      const parsed = new URL(opts.url);
      dbIdent = `${parsed.hostname || ''}:${parsed.port || ''}/${parsed.pathname.replace(/^\/+/, '')}`;
    } catch {
      dbIdent = opts.url;
    }
  }
  const schemaIdent = opts.schema ?? '';
  const seed = `${dbIdent || dataSource?.name || 'default'}:${schemaIdent}:${MIGRATIONS_TABLE}`;
  const digest = sha256(seed);
  const pgKey = BigInt.asIntN(64, BigInt(`0x${digest.slice(0, 16)}`)).toString();
  const mysqlKey = `nulweld_orm_mig_${digest.slice(0, 32)}`;
  return { pgKey, mysqlKey };
}

/**
 * Computes a deterministic SHA-256 checksum for a migration object.
 * @param {any} migration
 * @returns {string}
 */
export function computeMigrationChecksum(migration) {
  if (typeof migration.checksum === 'string' && migration.checksum.length > 0) {
    return migration.checksum;
  }
  const upSource = typeof migration.up === 'function' ? migration.up.toString() : '';
  const downSource = typeof migration.down === 'function' ? migration.down.toString() : '';
  return sha256(`${migration.name}\n${upSource}\n${downSource}`);
}

/**
 * Versioned migration runner backed by `_nulweld_migrations` (SHA-256 checksums, advisory/table lock,
 * transactional execution when supported by dialect, `up`, `down`, and `status`).
 */
export class MigrationRunner {
  /**
   * @param {any} dataSource
   * @param {Array<{ name: string, up: (schema: SchemaBuilder, ctx: any) => Promise<void> | void, down?: (schema: SchemaBuilder, ctx: any) => Promise<void> | void, checksum?: string }>} [migrations]
   */
  constructor(dataSource, migrations = []) {
    this.dataSource = dataSource;
    /** @type {Set<string>} */
    const seenNames = new Set();
    for (const mig of migrations) {
      const name = typeof mig?.name === 'string' ? mig.name.trim() : '';
      if (!name) {
        throw new MigrationError('Every migration must define a non-empty string `name`.');
      }
      if (seenNames.has(name)) {
        throw new MigrationError(`Duplicate migration name "${name}" registered in MigrationRunner.`, {
          migrationName: name,
        });
      }
      seenNames.add(name);
    }
    this.migrations = migrations.slice().sort((a, b) => {
      const an = String(a.name);
      const bn = String(b.name);
      return an < bn ? -1 : an > bn ? 1 : 0;
    });
  }

  /**
   * Ensures the `_nulweld_migrations` metadata table exists.
   * @param {any} executor
   */
  async _ensureTable(executor) {
    const d = this.dataSource.dialect;
    const sb = new SchemaBuilder(d);
    sb.createTable(MIGRATIONS_TABLE, (t) => {
      t.int('id').primaryKey().autoIncrement();
      t.varchar('name', 255).notNull().unique();
      t.varchar('checksum', 64).notNull();
      t.timestamp('applied_at').notNull();
      t.int('execution_ms').notNull().default(0);
    });
    await sb.execute(executor);
  }

  /**
   * Acquires a dialect-specific migration lock to prevent concurrent multi-instance races.
   * @param {any} conn
   */
  async _acquireLock(conn) {
    const dialectName = this.dataSource.dialect.name;
    const { pgKey, mysqlKey } = computeMigrationLockKeys(this.dataSource);
    if (dialectName === 'postgres') {
      await conn.query(`SELECT pg_advisory_lock(${pgKey})`);
    } else if (dialectName === 'mysql') {
      const res = await conn.query(`SELECT GET_LOCK('${mysqlKey}', 30) AS acquired`);
      const acquired = Number(res.rows[0]?.acquired ?? 0);
      if (acquired !== 1) {
        throw new MigrationError('Failed to acquire MySQL migration lock within timeout.');
      }
    }
    // SQLite acquires an exclusive in-process connection + BEGIN IMMEDIATE per transaction
  }

  /**
   * Releases the dialect-specific migration lock.
   * @param {any} conn
   */
  async _releaseLock(conn) {
    const dialectName = this.dataSource.dialect.name;
    const { pgKey, mysqlKey } = computeMigrationLockKeys(this.dataSource);
    try {
      if (dialectName === 'postgres') {
        await conn.query(`SELECT pg_advisory_unlock(${pgKey})`);
      } else if (dialectName === 'mysql') {
        await conn.query(`SELECT RELEASE_LOCK('${mysqlKey}')`);
      }
    } catch {
      // ignore unlock errors during cleanup
    }
  }

  /**
   * Fetches all applied migration rows ordered by id ASC.
   * @param {any} executor
   */
  async _getAppliedRows(executor) {
    const d = this.dataSource.dialect;
    const res = await executor.query(
      `SELECT ${d.quoteIdent('id')}, ${d.quoteIdent('name')}, ${d.quoteIdent('checksum')}, ${d.quoteIdent('applied_at')}, ${d.quoteIdent('execution_ms')} FROM ${d.quoteIdent(MIGRATIONS_TABLE)} ORDER BY ${d.quoteIdent('id')} ASC`
    );
    return res.rows.map((r) => ({
      id: Number(r.id),
      name: String(r.name),
      checksum: String(r.checksum),
      appliedAt: r.applied_at instanceof Date ? r.applied_at.toISOString() : String(r.applied_at),
      executionMs: Number(r.execution_ms ?? 0),
    }));
  }

  /**
   * Validates checksums of applied migrations against registered migration definitions.
   * @param {Array<{ name: string, checksum: string }>} appliedRows
   */
  _verifyChecksums(appliedRows) {
    const byName = new Map(this.migrations.map((m) => [m.name, m]));
    for (const row of appliedRows) {
      const mig = byName.get(row.name);
      if (!mig) continue;
      const expected = computeMigrationChecksum(mig);
      if (row.checksum !== expected) {
        throw new MigrationError(
          `Migration checksum mismatch for "${row.name}": database has "${row.checksum}", code has "${expected}".`,
          { migrationName: row.name }
        );
      }
    }
  }

  /**
   * Returns current applied and pending migration status.
   */
  async status() {
    await this._ensureTable(this.dataSource);
    const applied = await this._getAppliedRows(this.dataSource);
    const appliedNames = new Set(applied.map((r) => r.name));
    const pending = this.migrations
      .filter((m) => !appliedNames.has(m.name))
      .map((m) => ({ name: m.name, checksum: computeMigrationChecksum(m) }));
    return { applied, pending };
  }

  /**
   * Applies all pending migrations (or up to `options.to`) in deterministic order.
   * @param {{ to?: string, skipChecksumValidation?: boolean }} [options]
   */
  async up(options = {}) {
    if (options.to !== undefined) {
      const targetExists = this.migrations.some((m) => m.name === options.to);
      if (!targetExists) {
        throw new MigrationError(
          `Target migration "${options.to}" not found in registered migrations.`,
          { migrationName: options.to }
        );
      }
    }

    const d = this.dataSource.dialect;
    const conn = await this.dataSource.driver.acquireConnection();
    /** @type {Array<{ name: string, checksum: string, executionMs: number }>} */
    const appliedNow = [];

    try {
      await this._acquireLock(conn);
      await this._ensureTable(conn);

      const appliedRows = await this._getAppliedRows(conn);
      if (!options.skipChecksumValidation) {
        this._verifyChecksums(appliedRows);
      }

      const appliedSet = new Set(appliedRows.map((r) => r.name));
      if (options.to !== undefined && appliedSet.has(options.to)) {
        return { applied: [] };
      }

      const pending = this.migrations.filter((m) => !appliedSet.has(m.name));

      for (const mig of pending) {
        const checksum = computeMigrationChecksum(mig);
        const start = performance.now();
        const sb = new SchemaBuilder(d);
        const useTx = Boolean(d.supportsTransactionalDdl);
        const txManager = new EntityManager(this.dataSource, conn, { inTransaction: useTx });
        const txState = { conn, manager: txManager, savepointDepth: 0 };
        const ctx = {
          dataSource: this.dataSource,
          manager: txManager,
          connection: conn,
          dialect: d,
          getRepository: (E) => txManager.getRepository(E),
          // Schema-builder calls are queued. Flush them before any direct statement so a migration
          // can create a table and then read or fill it in the same up()/down(), in source order.
          flush: () => sb.execute(conn),
          query: async (s, p, opts) => {
            await sb.execute(conn);
            if (isSqlFragment(s)) {
              const compiled = compileSql(s, d, 1);
              return conn.query(compiled.text, compiled.params, opts);
            }
            return conn.query(s, p, opts);
          },
          execute: async (s, p, opts) => {
            await sb.execute(conn);
            if (isSqlFragment(s)) {
              const compiled = compileSql(s, d, 1);
              return conn.execute(compiled.text, compiled.params, opts);
            }
            return conn.execute(s, p, opts);
          },
        };

        if (useTx) {
          await conn.begin({ immediate: true });
        }
        try {
          if (d.name === 'sqlite') {
            const recheck = await conn.query(
              `SELECT ${d.quoteIdent('checksum')} FROM ${d.quoteIdent(MIGRATIONS_TABLE)} WHERE ${d.quoteIdent('name')} = ${d.placeholder(1)}`,
              [mig.name]
            );
            if (recheck.rows.length > 0) {
              if (!options.skipChecksumValidation && String(recheck.rows[0].checksum) !== checksum) {
                throw new MigrationError(
                  `Migration checksum mismatch for "${mig.name}": database has "${recheck.rows[0].checksum}", code has "${checksum}".`,
                  { migrationName: mig.name }
                );
              }
              if (useTx) {
                await conn.commit();
              }
              if (options.to && mig.name === options.to) {
                break;
              }
              continue;
            }
          }

          const runBody = async () => {
            await mig.up(sb, ctx);
            await sb.execute(conn);

            const elapsed = Math.max(0, Math.round(performance.now() - start));
            const appliedAtParam = d.name === 'mysql' ? new Date() : new Date().toISOString();
            await conn.execute(
              `INSERT INTO ${d.quoteIdent(MIGRATIONS_TABLE)} (${d.quoteIdent('name')}, ${d.quoteIdent('checksum')}, ${d.quoteIdent('applied_at')}, ${d.quoteIdent('execution_ms')}) VALUES (${d.placeholder(1)}, ${d.placeholder(2)}, ${d.placeholder(3)}, ${d.placeholder(4)})`,
              [mig.name, checksum, appliedAtParam, elapsed]
            );
            return elapsed;
          };

          const executionMs = useTx
            ? await this.dataSource._txStorage.run(txState, runBody)
            : await runBody();

          if (useTx) {
            await conn.commit();
          }
          appliedNow.push({ name: mig.name, checksum, executionMs });
        } catch (err) {
          if (useTx) {
            try {
              await conn.rollback();
            } catch {
              // ignore secondary rollback failure
            }
          }
          if (err instanceof MigrationError) throw err;
          throw new MigrationError(
            `Migration "${mig.name}" failed during up(): ${err instanceof Error ? err.message : String(err)}`,
            { migrationName: mig.name, cause: err }
          );
        } finally {
          txManager._invalidate();
        }

        if (options.to && mig.name === options.to) {
          break;
        }
      }
    } finally {
      await this._releaseLock(conn);
      await this.dataSource.driver.releaseConnection(conn);
      if (typeof this.dataSource.driver.clearStatementCache === 'function') {
        this.dataSource.driver.clearStatementCache();
      }
    }

    return { applied: appliedNow };
  }

  /**
   * Reverts the last `steps` (default 1) applied migrations in reverse order.
   * @param {{ steps?: number }} [options]
   */
  async down(options = {}) {
    const rawSteps = options.steps === undefined ? 1 : options.steps;
    if (typeof rawSteps !== 'number' || !Number.isSafeInteger(rawSteps) || rawSteps < 1) {
      throw new MigrationError(
        `Invalid migration revert steps (${rawSteps}): expected a positive safe integer.`
      );
    }
    const steps = rawSteps;
    const d = this.dataSource.dialect;
    const conn = await this.dataSource.driver.acquireConnection();
    /** @type {Array<{ name: string, executionMs: number }>} */
    const revertedNow = [];

    try {
      await this._acquireLock(conn);
      await this._ensureTable(conn);

      const appliedRows = await this._getAppliedRows(conn);
      const byName = new Map(this.migrations.map((m) => [m.name, m]));
      const toRevert = appliedRows.slice(-steps).reverse();

      for (const row of toRevert) {
        const mig = byName.get(row.name);
        if (!mig) {
          throw new MigrationError(`Cannot revert migration "${row.name}": migration definition not found.`, {
            migrationName: row.name,
          });
        }
        if (typeof mig.down !== 'function') {
          throw new MigrationError(`Migration "${row.name}" does not implement down().`, {
            migrationName: row.name,
          });
        }

        const start = performance.now();
        const sb = new SchemaBuilder(d);
        const useTx = Boolean(d.supportsTransactionalDdl);
        const txManager = new EntityManager(this.dataSource, conn, { inTransaction: useTx });
        const txState = { conn, manager: txManager, savepointDepth: 0 };
        const ctx = {
          dataSource: this.dataSource,
          manager: txManager,
          connection: conn,
          dialect: d,
          getRepository: (E) => txManager.getRepository(E),
          // Schema-builder calls are queued. Flush them before any direct statement so a migration
          // can create a table and then read or fill it in the same up()/down(), in source order.
          flush: () => sb.execute(conn),
          query: async (s, p, opts) => {
            await sb.execute(conn);
            if (isSqlFragment(s)) {
              const compiled = compileSql(s, d, 1);
              return conn.query(compiled.text, compiled.params, opts);
            }
            return conn.query(s, p, opts);
          },
          execute: async (s, p, opts) => {
            await sb.execute(conn);
            if (isSqlFragment(s)) {
              const compiled = compileSql(s, d, 1);
              return conn.execute(compiled.text, compiled.params, opts);
            }
            return conn.execute(s, p, opts);
          },
        };

        if (useTx) {
          await conn.begin({ immediate: true });
        }
        try {
          if (d.name === 'sqlite') {
            const recheck = await conn.query(
              `SELECT 1 FROM ${d.quoteIdent(MIGRATIONS_TABLE)} WHERE ${d.quoteIdent('name')} = ${d.placeholder(1)}`,
              [mig.name]
            );
            if (recheck.rows.length === 0) {
              if (useTx) {
                await conn.commit();
              }
              continue;
            }
          }

          const runBody = async () => {
            await mig.down(sb, ctx);
            await sb.execute(conn);
            await conn.execute(
              `DELETE FROM ${d.quoteIdent(MIGRATIONS_TABLE)} WHERE ${d.quoteIdent('name')} = ${d.placeholder(1)}`,
              [mig.name]
            );
          };

          if (useTx) {
            await this.dataSource._txStorage.run(txState, runBody);
          } else {
            await runBody();
          }

          if (useTx) {
            await conn.commit();
          }
          revertedNow.push({
            name: mig.name,
            executionMs: Math.max(0, Math.round(performance.now() - start)),
          });
        } catch (err) {
          if (useTx) {
            try {
              await conn.rollback();
            } catch {
              // ignore
            }
          }
          if (err instanceof MigrationError) throw err;
          throw new MigrationError(
            `Migration "${mig.name}" failed during down(): ${err instanceof Error ? err.message : String(err)}`,
            { migrationName: mig.name, cause: err }
          );
        } finally {
          txManager._invalidate();
        }
      }
    } finally {
      await this._releaseLock(conn);
      await this.dataSource.driver.releaseConnection(conn);
      if (typeof this.dataSource.driver.clearStatementCache === 'function') {
        this.dataSource.driver.clearStatementCache();
      }
    }

    return { reverted: revertedNow };
  }
}

const KNOWN_TABLE_BUILDER_KINDS = new Set([
  'uuid',
  'int',
  'bigint',
  'float',
  'decimal',
  'varchar',
  'text',
  'boolean',
  'json',
  'blob',
  'date',
  'datetime',
  'timestamp',
  'enum',
]);

/**
 * Serializes a JS value (including `BigInt` and `Date` literals) into valid JS/TS source code without crashing `JSON.stringify`.
 * Rejects non-finite numbers (`NaN`, `Infinity`, `-Infinity`) instead of silently turning them into `null`.
 * @param {unknown} val
 * @returns {string}
 */
function serializeJsLiteral(val) {
  if (typeof val === 'bigint') return `${val.toString()}n`;
  if (typeof val === 'number' && !Number.isFinite(val)) {
    throw new RangeError(`Cannot serialize non-finite numeric literal in migration codegen: ${val}`);
  }
  if (val === null || val === undefined) return 'null';
  if (typeof val !== 'object') return JSON.stringify(val);
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) {
      throw new RangeError('Cannot serialize invalid Date literal in migration codegen');
    }
    return `new Date(${JSON.stringify(val.toISOString())})`;
  }
  if (Array.isArray(val)) {
    return `[${val.map((item) => serializeJsLiteral(item)).join(',')}]`;
  }
  const parts = [];
  for (const [k, v] of Object.entries(val)) {
    if (v === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${serializeJsLiteral(v)}`);
  }
  return `{${parts.join(',')}}`;
}

/**
 * JSON.stringify replacer that encodes BigInt values as decimal strings for snapshot persistence.
 * @param {string} _key
 * @param {unknown} value
 */
function jsonBigIntReplacer(_key, value) {
  return typeof value === 'bigint' ? value.toString() : value;
}

/**
 * Restores JSON-serialized snapshot defaults back to native JS runtime types so `down()` / `addColumn()`
 * migration codegen emits `0n` (for `BIGINT` columns) and `new Date("...")` (for `date`/`datetime`/`timestamp`
 * columns) instead of quoted string literals.
 * @param {any} column
 * @param {unknown} value
 * @returns {unknown}
 */
function restoreSnapshotDefault(column, value) {
  if (isBigIntColumn(column)) {
    if (typeof value === 'number' && Number.isSafeInteger(value)) {
      return BigInt(value);
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (/^[+-]?\d+$/.test(trimmed)) {
        return BigInt(trimmed);
      }
    }
  }
  if (isDateTimeColumn(column) && typeof value === 'string') {
    const parsedDate = parseUtcIsoDateString(value);
    if (parsedDate) {
      return parsedDate;
    }
  }
  return value;
}

/**
 * Serializes a partial index WHERE condition (string or literal-only SqlFragment) to a plain SQL string.
 * @param {unknown} where
 * @param {any} dialect
 * @returns {string | null}
 */
function serializeIndexWhere(where, dialect) {
  if (where === null || where === undefined) return null;
  if (isSqlFragment(where)) {
    const compiled = compileSql(where, dialect, 1);
    if (compiled.params.length > 0) {
      throw new RangeError(
        'Partial index WHERE clauses do not support bound parameters; use literal SQL expressions.'
      );
    }
    return compiled.text.trim() || null;
  }
  const trimmed = String(where).trim();
  return trimmed || null;
}

/**
 * Extracts serializable column metadata for `addColumn` / `t.column(...)` codegen.
 * @param {any} column
 * @param {any} [dialect]
 */
function buildSerializableColumnConfig(column, dialect) {
  /** @type {Record<string, any>} */
  const cfg = {
    kind: column.kind || 'text',
    nullable: Boolean(column.nullable),
  };
  if (column.primary) cfg.primary = true;
  if (column.autoIncrement) cfg.autoIncrement = true;
  if (column.unique) cfg.unique = true;
  if (column.length !== undefined) cfg.length = column.length;
  if (column.precision !== undefined) cfg.precision = column.precision;
  if (column.scale !== undefined) cfg.scale = column.scale;
  if (Array.isArray(column.enumValues)) cfg.enumValues = column.enumValues;
  if (typeof column.defaultRaw === 'string' && column.defaultRaw.length > 0) {
    cfg.hasDefault = true;
    cfg.defaultRaw = column.defaultRaw;
  } else {
    const isLegacyIntrospected =
      column.hasDefault === undefined &&
      column.kind === undefined &&
      column.defaultValue !== null &&
      column.defaultValue !== undefined;
    if (isLegacyIntrospected) {
      const parsed = parseIntrospectedSqlDefault(column.defaultValue, dialect?.name ?? 'sqlite', {
        sqlType: column.sqlType,
      });
      if (parsed.hasDefault) {
        cfg.hasDefault = true;
        if (parsed.defaultRaw !== undefined) {
          cfg.defaultRaw = parsed.defaultRaw;
        } else {
          cfg.defaultValue = parsed.defaultValue;
        }
      }
    } else {
      const isFnDefault = typeof column.defaultValue === 'function';
      const hasDefault =
        !isFnDefault &&
        (column.hasDefault !== undefined
          ? Boolean(column.hasDefault)
          : column.defaultValue !== null && column.defaultValue !== undefined);
      if (hasDefault && column.defaultValue !== undefined) {
        cfg.hasDefault = true;
        cfg.defaultValue = restoreSnapshotDefault(column, column.defaultValue);
      }
    }
  }
  if (column.generated) cfg.generated = column.generated;
  if (column.isCreatedAt) cfg.isCreatedAt = true;
  if (column.isUpdatedAt) cfg.isUpdatedAt = true;
  if (column.isDeletedAt) cfg.isDeletedAt = true;
  if (column.isVersion) cfg.isVersion = true;
  if (column.references) cfg.references = column.references;
  if (column.nativeType) {
    cfg.nativeType = column.nativeType;
  } else if (!column.kind && column.sqlType) {
    cfg.nativeType = column.sqlType;
  }
  return cfg;
}

/**
 * Emits a SchemaBuilder column builder expression string for codegen.
 * Preserves column metadata (including `nativeType`, `defaultRaw`, and introspected `sqlType`) and falls back to `t.column(name, config)`.
 * @param {any} colDef
 * @param {any} [dialect]
 */
function emitColumnCode(colDef, dialect) {
  const colName = JSON.stringify(colDef.columnName);
  if (colDef.isCreatedAt && !colDef.nativeType) {
    return `t.createdAt(${colName})`;
  }
  if (colDef.isUpdatedAt && !colDef.nativeType) {
    return `t.updatedAt(${colName})`;
  }
  if (colDef.isDeletedAt && !colDef.nativeType) {
    return `t.deletedAt(${colName})`;
  }
  if (colDef.isVersion && !colDef.nativeType) {
    return `t.version(${colName})`;
  }

  const kind = colDef.kind || 'text';
  if (
    !KNOWN_TABLE_BUILDER_KINDS.has(kind) ||
    Boolean(colDef.nativeType) ||
    Boolean(colDef.defaultRaw) ||
    (!colDef.kind && Boolean(colDef.sqlType))
  ) {
    return `t.column(${colName}, ${serializeJsLiteral(buildSerializableColumnConfig(colDef, dialect))})`;
  }

  let call;
  switch (kind) {
    case 'decimal': {
      const precision = colDef.precision ?? 10;
      const scale = colDef.scale ?? 2;
      if (typeof precision !== 'number' || !Number.isSafeInteger(precision) || precision < 1) {
        throw new MigrationError(
          `Invalid decimal precision (${precision}) for column "${colDef.columnName}" in migration codegen.`
        );
      }
      if (typeof scale !== 'number' || !Number.isSafeInteger(scale) || scale < 0) {
        throw new MigrationError(
          `Invalid decimal scale (${scale}) for column "${colDef.columnName}" in migration codegen.`
        );
      }
      call = `t.decimal(${colName}, ${precision}, ${scale})`;
      break;
    }
    case 'varchar': {
      const length = colDef.length ?? 255;
      if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 1) {
        throw new MigrationError(
          `Invalid varchar length (${length}) for column "${colDef.columnName}" in migration codegen.`
        );
      }
      call = `t.varchar(${colName}, ${length})`;
      break;
    }
    case 'enum':
      call = `t.enum(${colName}, ${JSON.stringify(colDef.enumValues ?? [])})`;
      break;
    default:
      call = `t.${kind}(${colName})`;
      break;
  }

  if (colDef.primary) call += '.primaryKey()';
  if (colDef.autoIncrement) call += '.autoIncrement()';
  if (!colDef.nullable && !colDef.primary) call += '.notNull()';
  if (colDef.nullable) call += '.nullable()';
  if (colDef.unique && !colDef.primary) call += '.unique()';
  if (
    colDef.hasDefault &&
    colDef.defaultValue !== null &&
    colDef.defaultValue !== undefined &&
    typeof colDef.defaultValue !== 'function'
  ) {
    call += `.default(${serializeJsLiteral(restoreSnapshotDefault(colDef, colDef.defaultValue))})`;
  }
  if (colDef.references) {
    const refOpts = {};
    if (colDef.references.schema) refOpts.schema = colDef.references.schema;
    if (colDef.references.onDelete) refOpts.onDelete = colDef.references.onDelete;
    if (colDef.references.onUpdate) refOpts.onUpdate = colDef.references.onUpdate;
    const optStr = Object.keys(refOpts).length > 0 ? `, ${JSON.stringify(refOpts)}` : '';
    call += `.references(${JSON.stringify(colDef.references.table)}, ${JSON.stringify(colDef.references.column)}${optStr})`;
  }
  return call;
}

/**
 * Emits `schema.createTable(...)` lines for a snapshot table definition.
 * @param {any} tbl
 * @param {any} dialect
 * @param {string[]} lines
 */
function emitCreateTableLines(tbl, dialect, lines) {
  const schemaOpt = tbl.schema ? `, { schema: ${JSON.stringify(tbl.schema)} }` : '';
  lines.push(`    schema.createTable(${JSON.stringify(tbl.name)}, (t) => {`);
  const pkCols = [];
  /** @type {Set<string>} */
  const emittedFks = new Set();
  for (const colDef of Object.values(tbl.columns ?? {})) {
    lines.push(`      ${emitColumnCode(colDef, dialect)};`);
    if (colDef.primary) pkCols.push(colDef.columnName);
    if (colDef.references) {
      emittedFks.add(
        `${colDef.columnName}|${colDef.references.schema ?? ''}|${colDef.references.table}|${colDef.references.column}`
      );
    }
  }
  if (pkCols.length > 1) {
    lines.push(`      t.primaryKey(${JSON.stringify(pkCols)});`);
  }
  for (const fk of tbl.foreignKeys ?? []) {
    if (!fk?.column || !fk?.refTable || !fk?.refColumn) continue;
    const fkKey = `${fk.column}|${fk.refSchema ?? ''}|${fk.refTable}|${fk.refColumn}`;
    const fkKeyNoSchema = `${fk.column}||${fk.refTable}|${fk.refColumn}`;
    if (emittedFks.has(fkKey) || emittedFks.has(fkKeyNoSchema)) continue;
    emittedFks.add(fkKey);
    /** @type {Record<string, any>} */
    const fkOpts = {};
    if (fk.refSchema) fkOpts.refSchema = fk.refSchema;
    if (fk.onDelete) fkOpts.onDelete = fk.onDelete;
    if (fk.onUpdate) fkOpts.onUpdate = fk.onUpdate;
    const optStr = Object.keys(fkOpts).length > 0 ? `, ${JSON.stringify(fkOpts)}` : '';
    lines.push(
      `      t.foreignKey(${JSON.stringify(fk.column)}, ${JSON.stringify(fk.refTable)}, ${JSON.stringify(fk.refColumn)}${optStr});`
    );
  }
  for (const idx of Object.values(tbl.indexes ?? {})) {
    /** @type {Record<string, any>} */
    const idxOpts = {};
    if (idx.unique) idxOpts.unique = true;
    const whereStr = serializeIndexWhere(idx.where, dialect);
    if (whereStr) idxOpts.where = whereStr;
    const optStr = Object.keys(idxOpts).length > 0 ? `, ${JSON.stringify(idxOpts)}` : '';
    lines.push(
      `      t.index(${JSON.stringify(idx.name)}, ${JSON.stringify(idx.columns)}${optStr});`
    );
  }
  lines.push(`    }${schemaOpt});`);
}

/**
 * Hybrid snapshot + live-DB diff migration generator.
 * Diffs registered entities against `.nulweld-orm-snapshot.json` (offline-capable) OR against a live database (`fromDb: true`).
 * Emits portable `SchemaBuilder` `up(schema)` AND reverse `down(schema)` code.
 *
 * @param {{
 *   name: string,
 *   dataSource?: any,
 *   entities?: any[],
 *   dialect?: any,
 *   namingStrategy?: 'snake_case' | 'asis',
 *   fromDb?: boolean,
 *   snapshotPath?: string,
 *   previousSnapshot?: any,
 *   outputDir?: string,
 *   writeSnapshot?: boolean,
 *   format?: 'ts' | 'mjs' | 'js',
 *   timestamp?: string,
 * }} options
 */
/**
 * Topologically orders dropped tables in reverse FK order (children before parents) so `up()`
 * drops dependent tables safely and `down()` (reversing the array) recreates parents before children.
 * @param {readonly string[]} tableKeys
 * @param {Record<string, any>} prevTableMap
 * @returns {string[]}
 */
function sortTablesToDrop(tableKeys, prevTableMap) {
  const keySet = new Set(tableKeys);
  /** @type {Set<string>} */
  const visited = new Set();
  /** @type {Set<string>} */
  const visiting = new Set();
  /** @type {string[]} */
  const parentsFirst = [];

  /** @param {string} tblKey */
  function visit(tblKey) {
    if (visited.has(tblKey) || visiting.has(tblKey)) return;
    visiting.add(tblKey);
    const tbl = Object.hasOwn(prevTableMap, tblKey) ? prevTableMap[tblKey] : null;
    if (tbl) {
      /** @type {Array<{ table: string, schema: string | null }>} */
      const refs = [];
      if (Array.isArray(tbl.foreignKeys)) {
        for (const fk of tbl.foreignKeys) {
          if (fk?.refTable) {
            refs.push({ table: fk.refTable, schema: fk.refSchema ?? null });
          }
        }
      }
      if (tbl.columns && typeof tbl.columns === 'object') {
        for (const col of Object.values(tbl.columns)) {
          if (col?.references?.table) {
            refs.push({ table: col.references.table, schema: col.references.schema ?? null });
          }
        }
      }
      for (const ref of refs) {
        const candidates = [
          ref.schema ? `${ref.schema}.${ref.table}` : ref.table,
          tbl.schema ? `${tbl.schema}.${ref.table}` : ref.table,
          ref.table,
        ];
        for (const cand of candidates) {
          if (cand !== tblKey && keySet.has(cand)) {
            visit(cand);
            break;
          }
        }
      }
    }
    visiting.delete(tblKey);
    visited.add(tblKey);
    parentsFirst.push(tblKey);
  }

  for (const k of tableKeys) visit(k);
  return parentsFirst.reverse();
}

export async function generateMigration(options) {
  if (!options || !options.name) {
    throw new MigrationError('generateMigration() requires a migration `name`.');
  }

  const dialect = options.dialect ?? options.dataSource?.dialect;
  if (!dialect) {
    throw new MigrationError('generateMigration() requires either `dataSource` or `dialect`.');
  }
  const entities = options.entities ?? options.dataSource?.entities ?? [];
  const namingStrategy = options.namingStrategy ?? options.dataSource?.namingStrategy ?? 'snake_case';

  let prevSnapshot = options.previousSnapshot ?? null;
  if (!prevSnapshot) {
    if (options.fromDb) {
      if (!options.dataSource) {
        throw new MigrationError('generateMigration({ fromDb: true }) requires `dataSource`.');
      }
      const extraSchemas = collectEntitySchemas(entities, namingStrategy);
      prevSnapshot = await introspectDatabase(
        options.dataSource.driver,
        extraSchemas.length > 0 ? { schemas: extraSchemas } : {}
      );
    } else if (options.snapshotPath) {
      try {
        const raw = await fs.readFile(options.snapshotPath, 'utf8');
        prevSnapshot = JSON.parse(raw);
      } catch (err) {
        if (/** @type {any} */ (err)?.code !== 'ENOENT') throw err;
        prevSnapshot = { version: 1, dialect: dialect.name, tables: {} };
      }
    } else {
      prevSnapshot = { version: 1, dialect: dialect.name, tables: {} };
    }
  }

  const nextSnapshot = buildSnapshotFromEntities(entities, dialect, namingStrategy);
  const diff = diffSnapshots(prevSnapshot, nextSnapshot);

  const safeSlug = toSnakeCase(options.name).replace(/[^a-z0-9_]/g, '_') || 'migration';
  const ts =
    options.timestamp ??
    new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  if (!/^[A-Za-z0-9_-]+$/.test(String(ts))) {
    throw new MigrationError(`Invalid migration timestamp "${ts}".`);
  }
  const migrationName = `${ts}_${safeSlug}`;
  const ext = options.format ?? 'ts';
  if (typeof ext !== 'string' || !ALLOWED_MIGRATION_FORMATS.has(ext)) {
    throw new MigrationError(
      `Invalid migration format "${ext}". Expected one of: ts, js, mjs.`
    );
  }
  const filename = `${migrationName}.${ext}`;

  // Normalize prevSnapshot lookup by canonical key (supporting legacy bare table keys too)
  /** @type {Record<string, any>} */
  const prevTableMap = Object.create(null);
  if (prevSnapshot?.tables && typeof prevSnapshot.tables === 'object') {
    for (const [rawKey, tbl] of Object.entries(prevSnapshot.tables)) {
      if (!tbl || typeof tbl !== 'object') continue;
      const tblName = tbl.name ?? rawKey;
      const key = tbl.schema ? `${tbl.schema}.${tblName}` : tblName;
      prevTableMap[key] = tbl;
    }
  }

  /** @type {string[]} */
  const upLines = [];
  /** @type {string[]} */
  const downLines = [];

  for (const tbl of diff.tablesToCreate) {
    emitCreateTableLines(tbl, dialect, upLines);
  }

  for (const { table, schema, column } of diff.columnsToAdd) {
    const colCfg = buildSerializableColumnConfig(column, dialect);
    const schemaOpt = schema ? `, { schema: ${JSON.stringify(schema)} }` : '';
    upLines.push(
      `    schema.addColumn(${JSON.stringify(table)}, ${JSON.stringify(column.columnName)}, ${serializeJsLiteral(colCfg)}${schemaOpt});`
    );
  }

  // Drop removed and altered indexes BEFORE dropping columns so indexes referencing dropped columns never block ALTER TABLE DROP COLUMN
  for (const { table, schema, indexName } of diff.indexesToDrop) {
    const schemaOpt = schema ? `, { schema: ${JSON.stringify(schema)} }` : '';
    upLines.push(`    schema.dropIndex(${JSON.stringify(indexName)}, ${JSON.stringify(table)}${schemaOpt});`);
  }

  for (const { table, schema, indexName } of diff.indexesToAlter ?? []) {
    const dropSchemaOpt = schema ? `, { schema: ${JSON.stringify(schema)} }` : '';
    upLines.push(`    schema.dropIndex(${JSON.stringify(indexName)}, ${JSON.stringify(table)}${dropSchemaOpt});`);
  }

  for (const { table, schema, columnName } of diff.columnsToDrop) {
    const schemaOpt = schema ? `, { schema: ${JSON.stringify(schema)} }` : '';
    upLines.push(`    schema.dropColumn(${JSON.stringify(table)}, ${JSON.stringify(columnName)}${schemaOpt});`);
  }

  for (const { table, schema, index } of diff.indexesToAdd) {
    /** @type {Record<string, any>} */
    const idxOpts = {};
    if (index.unique) idxOpts.unique = true;
    const whereStr = serializeIndexWhere(index.where, dialect);
    if (whereStr) idxOpts.where = whereStr;
    if (schema) idxOpts.schema = schema;
    const optStr = Object.keys(idxOpts).length > 0 ? `, ${JSON.stringify(idxOpts)}` : '';
    upLines.push(
      `    schema.addIndex(${JSON.stringify(table)}, ${JSON.stringify(index.name)}, ${JSON.stringify(index.columns)}${optStr});`
    );
  }

  for (const { table, schema, indexName, index } of diff.indexesToAlter ?? []) {
    /** @type {Record<string, any>} */
    const idxOpts = {};
    if (index.unique) idxOpts.unique = true;
    const whereStr = serializeIndexWhere(index.where, dialect);
    if (whereStr) idxOpts.where = whereStr;
    if (schema) idxOpts.schema = schema;
    const optStr = Object.keys(idxOpts).length > 0 ? `, ${JSON.stringify(idxOpts)}` : '';
    upLines.push(
      `    schema.addIndex(${JSON.stringify(table)}, ${JSON.stringify(index.name ?? indexName)}, ${JSON.stringify(index.columns)}${optStr});`
    );
  }

  for (const { table, columnName, changes } of diff.columnsToAlter ?? []) {
    upLines.push(
      `    // TODO: alter column ${JSON.stringify(table)}.${JSON.stringify(columnName)} (${changes.join(', ')})`
    );
  }

  const sortedTablesToDrop = sortTablesToDrop(diff.tablesToDrop, prevTableMap);

  for (const tableKey of sortedTablesToDrop) {
    const prevTbl = Object.hasOwn(prevTableMap, tableKey) ? prevTableMap[tableKey] : null;
    const tableName = prevTbl?.name ?? tableKey;
    const tblSchema = prevTbl?.schema ?? null;
    const schemaOpt = tblSchema ? `, { schema: ${JSON.stringify(tblSchema)} }` : '';
    upLines.push(`    schema.dropTable(${JSON.stringify(tableName)}${schemaOpt});`);
  }

  // Reverse operations for down(schema) in exact reverse order of up(schema)
  for (const tableKey of sortedTablesToDrop.slice().reverse()) {
    const prevTbl = Object.hasOwn(prevTableMap, tableKey) ? prevTableMap[tableKey] : null;
    if (prevTbl) {
      emitCreateTableLines(prevTbl, dialect, downLines);
    }
  }
  for (const { table, columnName, changes } of (diff.columnsToAlter ?? []).slice().reverse()) {
    downLines.push(
      `    // TODO: revert column ${JSON.stringify(table)}.${JSON.stringify(columnName)} (${changes.join(', ')})`
    );
  }
  // Drop altered and newly-added indexes first (before re-adding dropped columns or dropping added columns)
  for (const { table, schema, indexName } of (diff.indexesToAlter ?? []).slice().reverse()) {
    const dropSchemaOpt = schema ? `, { schema: ${JSON.stringify(schema)} }` : '';
    downLines.push(`    schema.dropIndex(${JSON.stringify(indexName)}, ${JSON.stringify(table)}${dropSchemaOpt});`);
  }
  for (const { table, schema, index } of diff.indexesToAdd.slice().reverse()) {
    const schemaOpt = schema ? `, { schema: ${JSON.stringify(schema)} }` : '';
    downLines.push(`    schema.dropIndex(${JSON.stringify(index.name)}, ${JSON.stringify(table)}${schemaOpt});`);
  }
  const resolvePrevTable = (table, tableKey, schema) => {
    if (Object.hasOwn(prevTableMap, tableKey)) return prevTableMap[tableKey];
    const defSchema = prevSnapshot?.defaultSchema;
    if (defSchema) {
      const altKey = schema ? table : getTableSnapshotKey(table, defSchema);
      if (Object.hasOwn(prevTableMap, altKey)) return prevTableMap[altKey];
    }
    return null;
  };
  // Re-add dropped columns BEFORE recreating previous altered/dropped indexes that may reference them
  for (const { table, tableKey, schema, columnName } of diff.columnsToDrop.slice().reverse()) {
    const prevTbl = resolvePrevTable(table, tableKey, schema);
    const prevCol = prevTbl?.columns && Object.hasOwn(prevTbl.columns, columnName) ? prevTbl.columns[columnName] : null;
    if (prevCol) {
      const colCfg = buildSerializableColumnConfig(prevCol, dialect);
      const schemaOpt = schema ? `, { schema: ${JSON.stringify(schema)} }` : '';
      downLines.push(
        `    schema.addColumn(${JSON.stringify(table)}, ${JSON.stringify(prevCol.columnName ?? columnName)}, ${serializeJsLiteral(colCfg)}${schemaOpt});`
      );
    }
  }
  for (const { table, schema, indexName, previous } of (diff.indexesToAlter ?? []).slice().reverse()) {
    if (previous) {
      /** @type {Record<string, any>} */
      const idxOpts = {};
      if (previous.unique) idxOpts.unique = true;
      const whereStr = serializeIndexWhere(previous.where, dialect);
      if (whereStr) idxOpts.where = whereStr;
      if (schema) idxOpts.schema = schema;
      const optStr = Object.keys(idxOpts).length > 0 ? `, ${JSON.stringify(idxOpts)}` : '';
      downLines.push(
        `    schema.addIndex(${JSON.stringify(table)}, ${JSON.stringify(previous.name ?? indexName)}, ${JSON.stringify(previous.columns)}${optStr});`
      );
    }
  }
  for (const { table, tableKey, schema, indexName } of diff.indexesToDrop.slice().reverse()) {
    const prevTbl = resolvePrevTable(table, tableKey, schema);
    const prevIdx = prevTbl?.indexes && Object.hasOwn(prevTbl.indexes, indexName) ? prevTbl.indexes[indexName] : null;
    if (prevIdx) {
      /** @type {Record<string, any>} */
      const idxOpts = {};
      if (prevIdx.unique) idxOpts.unique = true;
      const whereStr = serializeIndexWhere(prevIdx.where, dialect);
      if (whereStr) idxOpts.where = whereStr;
      if (schema) idxOpts.schema = schema;
      const optStr = Object.keys(idxOpts).length > 0 ? `, ${JSON.stringify(idxOpts)}` : '';
      downLines.push(
        `    schema.addIndex(${JSON.stringify(table)}, ${JSON.stringify(prevIdx.name ?? indexName)}, ${JSON.stringify(prevIdx.columns)}${optStr});`
      );
    }
  }
  for (const { table, schema, column } of diff.columnsToAdd.slice().reverse()) {
    const schemaOpt = schema ? `, { schema: ${JSON.stringify(schema)} }` : '';
    downLines.push(`    schema.dropColumn(${JSON.stringify(table)}, ${JSON.stringify(column.columnName)}${schemaOpt});`);
  }
  for (const tbl of diff.tablesToCreate.slice().reverse()) {
    const schemaOpt = tbl.schema ? `, { schema: ${JSON.stringify(tbl.schema)} }` : '';
    downLines.push(`    schema.dropTable(${JSON.stringify(tbl.name)}${schemaOpt});`);
  }

  const schemaType = ext === 'ts' ? ': SchemaBuilder' : '';
  const typeImport = ext === 'ts' ? `import type { SchemaBuilder } from '@nulweld/orm';\n\n` : '';
  const code = `${typeImport}export default {
  name: ${JSON.stringify(migrationName)},

  async up(schema${schemaType}) {
${upLines.length > 0 ? upLines.join('\n') : '    // No schema changes detected'}
  },

  async down(schema${schemaType}) {
${downLines.length > 0 ? downLines.join('\n') : '    // No reverse operations'}
  },
};
`;

  let filePath = null;
  if (options.outputDir && diff.hasChanges) {
    await fs.mkdir(options.outputDir, { recursive: true });
    filePath = path.join(options.outputDir, filename);
    await fs.writeFile(filePath, code, 'utf8');
  }

  if (options.snapshotPath && options.writeSnapshot !== false) {
    await fs.mkdir(path.dirname(options.snapshotPath), { recursive: true });
    await fs.writeFile(
      options.snapshotPath,
      JSON.stringify(nextSnapshot, jsonBigIntReplacer, 2) + '\n',
      'utf8'
    );
  }

  return {
    name: options.name,
    migrationName,
    filename,
    filePath,
    code,
    hasChanges: diff.hasChanges,
    diff,
    snapshot: nextSnapshot,
  };
}

/**
 * Runs idempotent database seeders with DataSource/Repository access.
 * Seeders with `once: true` (or when `options.trackExecuted: true`) are recorded in `_nulweld_seeds`
 * and automatically skipped on subsequent runs.
 *
 * @param {any} dataSource
 * @param {Array<{ name: string, run: (ctx: any) => Promise<void> | void, once?: boolean } | ((ctx: any) => Promise<void> | void)>} seeders
 * @param {{ only?: string[], trackExecuted?: boolean, transactional?: boolean }} [options]
 */
export async function runSeeders(dataSource, seeders, options = {}) {
  const d = dataSource.dialect;
  const trackAll = Boolean(options.trackExecuted);
  const useTx = options.transactional !== false;

  const normalized = seeders.map((entry, i) => {
    if (typeof entry === 'function') {
      // Class constructor with prototype.run or plain function
      if (entry.prototype && typeof entry.prototype.run === 'function') {
        const inst = new /** @type {any} */ (entry)();
        return {
          name: inst.name || entry.name || `seeder_${i + 1}`,
          once: Boolean(inst.once),
          run: (ctx) => inst.run(ctx),
        };
      }
      return {
        name: entry.name || `seeder_${i + 1}`,
        once: false,
        run: entry,
      };
    }
    return {
      name: entry.name || `seeder_${i + 1}`,
      once: Boolean(entry.once),
      run: (ctx) => entry.run(ctx),
    };
  });

  const filtered =
    Array.isArray(options.only) && options.only.length > 0
      ? normalized.filter((s) => options.only.includes(s.name))
      : normalized;

  const needsTracking = trackAll || filtered.some((s) => s.once);
  /** @type {Set<string>} */
  const alreadyRun = new Set();

  if (needsTracking) {
    const sb = new SchemaBuilder(d);
    sb.createTable(SEEDS_TABLE, (t) => {
      t.varchar('name', 255).primaryKey();
      t.timestamp('applied_at').notNull();
    });
    await sb.execute(dataSource);
    const res = await dataSource.query(`SELECT ${d.quoteIdent('name')} FROM ${d.quoteIdent(SEEDS_TABLE)}`);
    for (const r of res.rows) alreadyRun.add(String(r.name));
  }

  /** @type {string[]} */
  const executed = [];
  /** @type {string[]} */
  const skipped = [];

  for (const seeder of filtered) {
    const trackThis = trackAll || seeder.once;
    if (trackThis && alreadyRun.has(seeder.name)) {
      skipped.push(seeder.name);
      continue;
    }

    const runBody = async (manager) => {
      const ctx = {
        dataSource,
        manager,
        getRepository: (E) => manager.getRepository(E),
      };
      await seeder.run(ctx);
      if (trackThis) {
        const appliedAtParam = d.name === 'mysql' ? new Date() : new Date().toISOString();
        await manager.execute(
          `INSERT INTO ${d.quoteIdent(SEEDS_TABLE)} (${d.quoteIdent('name')}, ${d.quoteIdent('applied_at')}) VALUES (${d.placeholder(1)}, ${d.placeholder(2)})`,
          [seeder.name, appliedAtParam]
        );
      }
    };

    if (useTx) {
      await dataSource.transaction(runBody);
    } else {
      await runBody(dataSource.manager);
    }

    alreadyRun.add(seeder.name);
    executed.push(seeder.name);
  }

  return { executed, skipped };
}
