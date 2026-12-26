// @ts-check
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  SchemaBuilder,
  introspectDatabase,
  buildSnapshotFromEntities,
  diffSnapshots,
} from './schema-builder.js';
import { EntityManager } from './repository.js';
import { isSqlFragment, compileSql } from './sql-tag.js';
import { MigrationError } from './errors.js';
import { sha256, toSnakeCase } from './utils.js';

const MIGRATIONS_TABLE = '_nulweld_migrations';
const SEEDS_TABLE = '_nulweld_seeds';
const PG_ADVISORY_LOCK_KEY = 728194623;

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
    this.migrations = migrations.slice().sort((a, b) => String(a.name).localeCompare(String(b.name)));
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
    if (dialectName === 'postgres') {
      await conn.query(`SELECT pg_advisory_lock(${PG_ADVISORY_LOCK_KEY})`);
    } else if (dialectName === 'mysql') {
      const res = await conn.query(`SELECT GET_LOCK('nulweld_orm_migrations', 30) AS acquired`);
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
    try {
      if (dialectName === 'postgres') {
        await conn.query(`SELECT pg_advisory_unlock(${PG_ADVISORY_LOCK_KEY})`);
      } else if (dialectName === 'mysql') {
        await conn.query(`SELECT RELEASE_LOCK('nulweld_orm_migrations')`);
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
      const pending = this.migrations.filter((m) => !appliedSet.has(m.name));

      for (const mig of pending) {
        const checksum = computeMigrationChecksum(mig);
        const start = performance.now();
        const sb = new SchemaBuilder(d);
        const txManager = new EntityManager(this.dataSource, conn);
        const txState = { conn, manager: txManager, savepointDepth: 0 };
        const ctx = {
          dataSource: this.dataSource,
          manager: txManager,
          connection: conn,
          dialect: d,
          getRepository: (E) => txManager.getRepository(E),
          query: (s, p, opts) => {
            if (isSqlFragment(s)) {
              const compiled = compileSql(s, d, 1);
              return conn.query(compiled.text, compiled.params, opts);
            }
            return conn.query(s, p, opts);
          },
          execute: (s, p, opts) => {
            if (isSqlFragment(s)) {
              const compiled = compileSql(s, d, 1);
              return conn.execute(compiled.text, compiled.params, opts);
            }
            return conn.execute(s, p, opts);
          },
        };

        const useTx = Boolean(d.supportsTransactionalDdl);
        if (useTx) {
          await conn.begin({ immediate: true });
        }
        try {
          const executionMs = await this.dataSource._txStorage.run(txState, async () => {
            await mig.up(sb, ctx);
            await sb.execute(conn);

            const elapsed = Math.max(0, Math.round(performance.now() - start));
            const appliedAtParam = d.name === 'mysql' ? new Date() : new Date().toISOString();
            await conn.execute(
              `INSERT INTO ${d.quoteIdent(MIGRATIONS_TABLE)} (${d.quoteIdent('name')}, ${d.quoteIdent('checksum')}, ${d.quoteIdent('applied_at')}, ${d.quoteIdent('execution_ms')}) VALUES (${d.placeholder(1)}, ${d.placeholder(2)}, ${d.placeholder(3)}, ${d.placeholder(4)})`,
              [mig.name, checksum, appliedAtParam, elapsed]
            );
            return elapsed;
          });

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
          throw new MigrationError(
            `Migration "${mig.name}" failed during up(): ${err instanceof Error ? err.message : String(err)}`,
            { migrationName: mig.name, cause: err }
          );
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
    const steps = Math.max(1, Math.trunc(options.steps ?? 1));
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
        const txManager = new EntityManager(this.dataSource, conn);
        const txState = { conn, manager: txManager, savepointDepth: 0 };
        const ctx = {
          dataSource: this.dataSource,
          manager: txManager,
          connection: conn,
          dialect: d,
          getRepository: (E) => txManager.getRepository(E),
          query: (s, p, opts) => {
            if (isSqlFragment(s)) {
              const compiled = compileSql(s, d, 1);
              return conn.query(compiled.text, compiled.params, opts);
            }
            return conn.query(s, p, opts);
          },
          execute: (s, p, opts) => {
            if (isSqlFragment(s)) {
              const compiled = compileSql(s, d, 1);
              return conn.execute(compiled.text, compiled.params, opts);
            }
            return conn.execute(s, p, opts);
          },
        };

        const useTx = Boolean(d.supportsTransactionalDdl);
        if (useTx) {
          await conn.begin({ immediate: true });
        }
        try {
          await this.dataSource._txStorage.run(txState, async () => {
            await mig.down(sb, ctx);
            await sb.execute(conn);
            await conn.execute(
              `DELETE FROM ${d.quoteIdent(MIGRATIONS_TABLE)} WHERE ${d.quoteIdent('name')} = ${d.placeholder(1)}`,
              [mig.name]
            );
          });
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
          throw new MigrationError(
            `Migration "${mig.name}" failed during down(): ${err instanceof Error ? err.message : String(err)}`,
            { migrationName: mig.name, cause: err }
          );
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
 * Extracts serializable column metadata for `addColumn` / `t.column(...)` codegen.
 * @param {any} column
 */
function buildSerializableColumnConfig(column) {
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
  if (column.hasDefault) {
    cfg.hasDefault = true;
    if (column.defaultValue !== undefined) cfg.defaultValue = column.defaultValue;
  }
  if (column.generated) cfg.generated = column.generated;
  if (column.isCreatedAt) cfg.isCreatedAt = true;
  if (column.isUpdatedAt) cfg.isUpdatedAt = true;
  if (column.isDeletedAt) cfg.isDeletedAt = true;
  if (column.isVersion) cfg.isVersion = true;
  if (column.references) cfg.references = column.references;
  return cfg;
}

/**
 * Emits a SchemaBuilder column builder expression string for codegen.
 * Preserves column metadata and falls back to `t.column(name, config)` for custom kinds.
 * @param {any} colDef
 */
function emitColumnCode(colDef) {
  const colName = JSON.stringify(colDef.columnName);
  if (colDef.isCreatedAt) {
    return `t.createdAt(${colName})`;
  }
  if (colDef.isUpdatedAt) {
    return `t.updatedAt(${colName})`;
  }
  if (colDef.isDeletedAt) {
    return `t.deletedAt(${colName})`;
  }
  if (colDef.isVersion) {
    return `t.version(${colName})`;
  }

  const kind = colDef.kind || 'text';
  if (!KNOWN_TABLE_BUILDER_KINDS.has(kind)) {
    return `t.column(${colName}, ${JSON.stringify(buildSerializableColumnConfig(colDef))})`;
  }

  let call;
  switch (kind) {
    case 'decimal':
      call = `t.decimal(${colName}, ${colDef.precision ?? 10}, ${colDef.scale ?? 2})`;
      break;
    case 'varchar':
      call = `t.varchar(${colName}, ${colDef.length ?? 255})`;
      break;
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
  if (colDef.hasDefault && colDef.defaultValue !== null && colDef.defaultValue !== undefined) {
    call += `.default(${JSON.stringify(colDef.defaultValue)})`;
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
      prevSnapshot = await introspectDatabase(options.dataSource.driver);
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
  const migrationName = `${ts}_${safeSlug}`;
  const ext = options.format ?? 'ts';
  const filename = `${migrationName}.${ext}`;

  /** @type {string[]} */
  const upLines = [];
  /** @type {string[]} */
  const downLines = [];

  for (const tbl of diff.tablesToCreate) {
    const schemaOpt = tbl.schema ? `, { schema: ${JSON.stringify(tbl.schema)} }` : '';
    upLines.push(`    schema.createTable(${JSON.stringify(tbl.name)}, (t) => {`);
    const pkCols = [];
    for (const colDef of Object.values(tbl.columns)) {
      upLines.push(`      ${emitColumnCode(colDef)};`);
      if (colDef.primary) pkCols.push(colDef.columnName);
    }
    if (pkCols.length > 1) {
      upLines.push(`      t.primaryKey(${JSON.stringify(pkCols)});`);
    }
    for (const idx of Object.values(tbl.indexes ?? {})) {
      /** @type {Record<string, any>} */
      const idxOpts = {};
      if (idx.unique) idxOpts.unique = true;
      if (idx.where) idxOpts.where = idx.where;
      const optStr = Object.keys(idxOpts).length > 0 ? `, ${JSON.stringify(idxOpts)}` : '';
      upLines.push(
        `      t.index(${JSON.stringify(idx.name)}, ${JSON.stringify(idx.columns)}${optStr});`
      );
    }
    upLines.push(`    }${schemaOpt});`);
  }

  for (const { table, column } of diff.columnsToAdd) {
    const colCfg = buildSerializableColumnConfig(column);
    const tblSchema = nextSnapshot.tables[table]?.schema;
    const schemaOpt = tblSchema ? `, { schema: ${JSON.stringify(tblSchema)} }` : '';
    upLines.push(
      `    schema.addColumn(${JSON.stringify(table)}, ${JSON.stringify(column.columnName)}, ${JSON.stringify(colCfg)}${schemaOpt});`
    );
  }

  for (const { table, index } of diff.indexesToAdd) {
    /** @type {Record<string, any>} */
    const idxOpts = {};
    if (index.unique) idxOpts.unique = true;
    if (index.where) idxOpts.where = index.where;
    const tblSchema = nextSnapshot.tables[table]?.schema;
    if (tblSchema) idxOpts.schema = tblSchema;
    const optStr = Object.keys(idxOpts).length > 0 ? `, ${JSON.stringify(idxOpts)}` : '';
    upLines.push(
      `    schema.addIndex(${JSON.stringify(table)}, ${JSON.stringify(index.name)}, ${JSON.stringify(index.columns)}${optStr});`
    );
  }

  for (const { table, indexName } of diff.indexesToDrop) {
    const tblSchema = prevSnapshot?.tables?.[table]?.schema;
    const schemaOpt = tblSchema ? `, { schema: ${JSON.stringify(tblSchema)} }` : '';
    upLines.push(`    schema.dropIndex(${JSON.stringify(indexName)}, ${JSON.stringify(table)}${schemaOpt});`);
  }

  for (const { table, columnName } of diff.columnsToDrop) {
    const tblSchema = prevSnapshot?.tables?.[table]?.schema;
    const schemaOpt = tblSchema ? `, { schema: ${JSON.stringify(tblSchema)} }` : '';
    upLines.push(`    schema.dropColumn(${JSON.stringify(table)}, ${JSON.stringify(columnName)}${schemaOpt});`);
  }

  for (const tableName of diff.tablesToDrop) {
    const tblSchema = prevSnapshot?.tables?.[tableName]?.schema;
    const schemaOpt = tblSchema ? `, { schema: ${JSON.stringify(tblSchema)} }` : '';
    upLines.push(`    schema.dropTable(${JSON.stringify(tableName)}${schemaOpt});`);
  }

  // Reverse operations for down(schema)
  for (const { table, index } of diff.indexesToAdd.slice().reverse()) {
    const tblSchema = nextSnapshot.tables[table]?.schema;
    const schemaOpt = tblSchema ? `, { schema: ${JSON.stringify(tblSchema)} }` : '';
    downLines.push(`    schema.dropIndex(${JSON.stringify(index.name)}, ${JSON.stringify(table)}${schemaOpt});`);
  }
  for (const { table, column } of diff.columnsToAdd.slice().reverse()) {
    const tblSchema = nextSnapshot.tables[table]?.schema;
    const schemaOpt = tblSchema ? `, { schema: ${JSON.stringify(tblSchema)} }` : '';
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
    await fs.writeFile(options.snapshotPath, JSON.stringify(nextSnapshot, null, 2) + '\n', 'utf8');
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
