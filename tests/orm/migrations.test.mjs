import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DataSource,
  defineEntity,
  col,
  index,
  sql,
  SchemaBuilder,
  buildColumnDdl,
  buildSnapshotFromEntities,
  diffSnapshots,
  synchronizeSchema,
  MigrationRunner,
  generateMigration,
  runSeeders,
  introspectDatabase,
  ProductionSyncError,
  MigrationError,
  SqliteDialect,
  MysqlDialect,
  PostgresDialect,
  adaptMysql2Pool,
  adaptPgPool,
} from '../../packages/orm/index.js';

describe('@nulweld/orm — Synchronize, SchemaBuilder, Migrations, Hybrid Diff Generator & Seeders', () => {
  it('blocks synchronize in NODE_ENV=production unless allowUnsafeProductionSync: true', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';

    const SimpleEntity = defineEntity({
      name: 'Simple',
      table: 'simples',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        name: col.varchar(50).notNull(),
      },
    });

    try {
      const dsBlocked = new DataSource({
        type: 'sqlite',
        database: ':memory:',
        entities: [SimpleEntity],
        synchronize: true,
      });
      await assert.rejects(() => dsBlocked.initialize(), ProductionSyncError);

      // Explicit override succeeds
      const dsAllowed = new DataSource({
        type: 'sqlite',
        database: ':memory:',
        entities: [SimpleEntity],
        synchronize: true,
        allowUnsafeProductionSync: true,
      });
      await dsAllowed.initialize();
      assert.equal(await dsAllowed.getRepository(SimpleEntity).count(), 0);
      await dsAllowed.destroy();
    } finally {
      if (prevEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = prevEnv;
      }
    }
  });

  it('runs incremental synchronize adding newly declared columns and indexes without losing data', async () => {
    const V1 = defineEntity({
      name: 'Widget',
      table: 'widgets',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        name: col.varchar(80).notNull(),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [V1],
      synchronize: true,
    });
    await ds.initialize();

    try {
      await ds.getRepository(V1).save({ name: 'Gear' });

      // Evolve entity with a new column + index
      const V2 = defineEntity({
        name: 'Widget',
        table: 'widgets',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          name: col.varchar(80).notNull(),
          sku: col.varchar(40).nullable(),
        },
        indexes: () => [index('idx_widgets_sku', ['sku'])],
      });
      ds._entitiesList = [V2];
      const syncRes = await ds.synchronize();
      assert.equal(syncRes.diff.columnsToAdd.length, 1);
      assert.equal(syncRes.diff.indexesToAdd.length, 1);

      const snapshot = await introspectDatabase(ds.driver);
      assert.ok(snapshot.tables.widgets.columns.sku);
      assert.ok(snapshot.tables.widgets.indexes.idx_widgets_sku);
      const existing = await ds.getRepository(V2).find();
      assert.equal(existing.length, 1);
      assert.equal(existing[0].name, 'Gear');
    } finally {
      await ds.destroy();
    }
  });

  it('executes versioned migrations via _nulweld_migrations (up, down, status, SHA-256 checksum drift detection, data migrations)', async () => {
    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
    });
    await ds.initialize();

    try {
      const m1 = {
        name: '20260101000001_create_accounts',
        async up(schema) {
          schema.createTable('bank_accounts', (t) => {
            t.uuid('id').primaryKey();
            t.varchar('owner', 100).notNull();
            t.int('balance').notNull().default(0);
            t.index('idx_bank_owner', ['owner']);
          });
        },
        async down(schema) {
          schema.dropTable('bank_accounts');
        },
      };

      const m2 = {
        name: '20260101000002_seed_system_account',
        async up(schema) {
          schema.raw(
            sql`INSERT INTO ${sql.ident('bank_accounts')} (${sql.ident('id')}, ${sql.ident('owner')}, ${sql.ident('balance')}) VALUES (${'sys-1'}, ${'Treasury'}, ${1000})`
          );
        },
        async down(schema) {
          schema.raw(
            sql`DELETE FROM ${sql.ident('bank_accounts')} WHERE ${sql.ident('id')} = ${'sys-1'}`
          );
        },
      };

      const runner = new MigrationRunner(ds, [m2, m1]); // intentionally unsorted to test deterministic ordering

      const statusBefore = await runner.status();
      assert.equal(statusBefore.applied.length, 0);
      assert.deepStrictEqual(
        statusBefore.pending.map((p) => p.name),
        ['20260101000001_create_accounts', '20260101000002_seed_system_account']
      );

      const upRes = await runner.up();
      assert.equal(upRes.applied.length, 2);
      assert.equal(upRes.applied[0].checksum.length, 64); // SHA-256 hex

      const rows = await ds.query('SELECT * FROM bank_accounts');
      assert.equal(rows.rows.length, 1);
      assert.equal(rows.rows[0].owner, 'Treasury');

      // Re-running up() is a safe no-op
      const upAgain = await runner.up();
      assert.equal(upAgain.applied.length, 0);

      // Tampering with an applied migration triggers checksum drift error!
      const tamperedM1 = {
        ...m1,
        async up(schema) {
          schema.createTable('bank_accounts', (t) => {
            t.uuid('id').primaryKey();
            t.varchar('owner', 200).notNull(); // modified!
          });
        },
      };
      const tamperedRunner = new MigrationRunner(ds, [tamperedM1, m2]);
      await assert.rejects(() => tamperedRunner.up(), MigrationError);

      // Revert last migration (m2)
      const down1 = await runner.down({ steps: 1 });
      assert.deepStrictEqual(
        down1.reverted.map((r) => r.name),
        ['20260101000002_seed_system_account']
      );
      assert.equal((await ds.query('SELECT * FROM bank_accounts')).rows.length, 0);

      // Revert first migration (m1)
      const down2 = await runner.down({ steps: 1 });
      assert.deepStrictEqual(
        down2.reverted.map((r) => r.name),
        ['20260101000001_create_accounts']
      );
      const snapAfter = await introspectDatabase(ds.driver);
      assert.equal(snapAfter.tables.bank_accounts, undefined);
    } finally {
      await ds.destroy();
    }
  });

  it('generates executable migrations via hybrid snapshot diff and live-DB diff (generateMigration)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nulweld-orm-mig-'));
    const snapshotPath = path.join(tmpDir, '.nulweld-orm-snapshot.json');
    const migrationsDir = path.join(tmpDir, 'migrations');

    const InvoiceV1 = defineEntity({
      name: 'Invoice',
      table: 'invoices',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        number: col.varchar(40).notNull().unique(),
        total: col.decimal(12, 2).default('0.00'),
      },
      indexes: () => [index('idx_invoices_number', ['number'])],
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [InvoiceV1],
    });
    await ds.initialize();

    try {
      // 1. Offline snapshot diff (initial migration)
      const gen1 = await generateMigration({
        name: 'init_invoices',
        dataSource: ds,
        entities: [InvoiceV1],
        snapshotPath,
        outputDir: migrationsDir,
        format: 'mjs',
        timestamp: '20260201000001',
      });
      assert.equal(gen1.hasChanges, true);
      assert.ok(gen1.filePath);
      assert.ok(gen1.code.includes('schema.createTable("invoices"'));
      assert.ok(gen1.code.includes('schema.dropTable("invoices")'));

      // 2. Unchanged entities -> hasChanges: false
      const genNoop = await generateMigration({
        name: 'noop',
        dataSource: ds,
        entities: [InvoiceV1],
        snapshotPath,
        format: 'mjs',
      });
      assert.equal(genNoop.hasChanges, false);

      // 3. Evolve entity -> incremental snapshot diff migration
      const InvoiceV2 = defineEntity({
        name: 'Invoice',
        table: 'invoices',
        columns: {
          id: col.uuid().primaryKey().generated('uuidv7'),
          number: col.varchar(40).notNull().unique(),
          total: col.decimal(12, 2).default('0.00'),
          notes: col.text().nullable(),
        },
        indexes: () => [
          index('idx_invoices_number', ['number']),
          index('idx_invoices_total', ['total']),
        ],
      });

      const gen2 = await generateMigration({
        name: 'add_invoice_notes',
        dataSource: ds,
        entities: [InvoiceV2],
        snapshotPath,
        outputDir: migrationsDir,
        format: 'mjs',
        timestamp: '20260201000002',
      });
      assert.equal(gen2.hasChanges, true);
      assert.ok(gen2.code.includes('schema.addColumn("invoices", "notes"'));
      assert.ok(gen2.code.includes('schema.addIndex("invoices", "idx_invoices_total"'));
      assert.ok(gen2.code.includes('schema.dropColumn("invoices", "notes")'));

      // Dynamically import and EXECUTE both generated migrations (up AND down!) against live SQLite
      const mod1 = (await import(pathToFileURL(gen1.filePath).href)).default;
      const mod2 = (await import(pathToFileURL(gen2.filePath).href)).default;

      const upRes = await ds.runMigrations({ migrations: [mod1, mod2] });
      assert.equal(upRes.applied.length, 2);

      const liveSnap = await introspectDatabase(ds.driver);
      assert.ok(liveSnap.tables.invoices);
      assert.ok(liveSnap.tables.invoices.columns.notes);
      assert.ok(liveSnap.tables.invoices.indexes.idx_invoices_total);

      // 4. Live-DB diff mode (`fromDb: true`) detects newly added column directly from live DB
      const InvoiceV3 = defineEntity({
        name: 'Invoice',
        table: 'invoices',
        columns: {
          id: col.uuid().primaryKey().generated('uuidv7'),
          number: col.varchar(40).notNull().unique(),
          total: col.decimal(12, 2).default('0.00'),
          notes: col.text().nullable(),
          currency: col.varchar(3).default('USD'),
        },
      });
      const genFromDb = await generateMigration({
        name: 'add_currency',
        dataSource: ds,
        entities: [InvoiceV3],
        fromDb: true,
        format: 'ts',
      });
      assert.equal(genFromDb.hasChanges, true);
      assert.equal(genFromDb.diff.columnsToAdd.length, 1);
      assert.equal(genFromDb.diff.columnsToAdd[0].column.columnName, 'currency');

      // Revert both generated migrations cleanly
      const rev = await ds.revertLastMigration({ migrations: [mod1, mod2], steps: 2 });
      assert.equal(rev.reverted.length, 2);
      const afterRevert = await introspectDatabase(ds.driver);
      assert.equal(afterRevert.tables.invoices, undefined);
    } finally {
      await ds.destroy();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('runs idempotent database seeders with once tracking and transactional execution', async () => {
    const SettingEntity = defineEntity({
      name: 'Setting',
      table: 'settings',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        key: col.varchar(64).notNull().unique(),
        value: col.varchar(255).notNull(),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [SettingEntity],
      synchronize: true,
    });
    await ds.initialize();

    try {
      let oneTimeCalls = 0;
      let idempotentCalls = 0;

      const seeders = [
        {
          name: 'seed_initial_settings',
          once: true,
          async run({ getRepository }) {
            oneTimeCalls += 1;
            await getRepository(SettingEntity).insert({ key: 'app.name', value: 'Resolve ERP' });
          },
        },
        {
          name: 'seed_upsert_defaults',
          async run({ getRepository }) {
            idempotentCalls += 1;
            await getRepository(SettingEntity).upsert({ key: 'theme', value: 'fluent-light' }, ['key']);
          },
        },
      ];

      const run1 = await runSeeders(ds, seeders);
      assert.deepStrictEqual(run1.executed, ['seed_initial_settings', 'seed_upsert_defaults']);
      assert.deepStrictEqual(run1.skipped, []);

      // Re-running skips the `once: true` seeder and safely re-runs the idempotent upsert seeder
      const run2 = await runSeeders(ds, seeders);
      assert.deepStrictEqual(run2.executed, ['seed_upsert_defaults']);
      assert.deepStrictEqual(run2.skipped, ['seed_initial_settings']);

      assert.equal(oneTimeCalls, 1);
      assert.equal(idempotentCalls, 2);
      assert.equal(await ds.getRepository(SettingEntity).count(), 2);

      // Direct SchemaBuilder standalone test
      const sb = new SchemaBuilder(ds.dialect);
      sb.createTable('audit_log', (t) => {
        t.int('id').primaryKey().autoIncrement();
        t.text('msg').notNull();
      });
      assert.equal(sb.toSql().length, 1);
      await sb.execute(ds);
      const snap = await introspectDatabase(ds.driver);
      assert.ok(snap.tables.audit_log);
    } finally {
      await ds.destroy();
    }
  });

  it('hardens SchemaBuilder (MySQL table-level FKs, backslash default escaping, FK action allowlist, partial index WHERE, schema qualification)', () => {
    const mySb = new SchemaBuilder(new MysqlDialect());
    mySb.createTable(
      'orders',
      (t) => {
        t.uuid('id').primaryKey();
        t.uuid('customer_id').notNull().references('customers', 'id', { onDelete: 'CASCADE', onUpdate: 'RESTRICT' });
        t.varchar('path', 64).notNull().default('C:\\data\\it\'s');
        t.index('idx_orders_active', ['customer_id'], { unique: true, where: 'deleted_at IS NULL' });
      },
      { schema: 'sales' }
    );
    const myStmts = mySb.toSql();
    // MySQL omits inline REFERENCES and emits table-level FOREIGN KEY constraint
    assert.ok(!myStmts[0].sql.includes('`customer_id` CHAR(36) NOT NULL REFERENCES'));
    assert.ok(myStmts[0].sql.includes('FOREIGN KEY (`customer_id`) REFERENCES `customers` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT'));
    // MySQL backslash + single-quote default escaping
    assert.ok(myStmts[0].sql.includes("DEFAULT 'C:\\\\data\\\\it''s'"));
    // Schema-qualified table name
    assert.ok(myStmts[0].sql.includes('CREATE TABLE IF NOT EXISTS `sales`.`orders`'));
    // MySQL omits unsupported partial index WHERE syntax
    assert.ok(!myStmts[1].sql.includes('WHERE deleted_at IS NULL'));

    // Postgres & SQLite preserve partial index WHERE clauses and table-level FK refSchema accurately
    const pgSb = new SchemaBuilder(new PostgresDialect());
    pgSb.createTable(
      'orders',
      (t) => {
        t.uuid('id').primaryKey();
        t.uuid('customer_id').notNull();
        t.foreignKey('customer_id', 'customers', 'id', { refSchema: 'crm', onDelete: 'CASCADE' });
        t.unique('idx_orders_active', ['customer_id'], { where: 'deleted_at IS NULL' });
      },
      { schema: 'sales' }
    );
    const pgStmts = pgSb.toSql();
    assert.ok(pgStmts[0].sql.includes('CREATE TABLE IF NOT EXISTS "sales"."orders"'));
    assert.ok(pgStmts[0].sql.includes('FOREIGN KEY ("customer_id") REFERENCES "crm"."customers" ("id") ON DELETE CASCADE'));
    assert.ok(pgStmts[1].sql.includes('CREATE UNIQUE INDEX IF NOT EXISTS "idx_orders_active" ON "sales"."orders" ("customer_id") WHERE deleted_at IS NULL'));

    // Invalid ON DELETE / ON UPDATE actions rejected against allowlist
    const badSb = new SchemaBuilder(new PostgresDialect());
    assert.throws(
      () =>
        badSb.createTable('evil', (t) => {
          t.int('id').primaryKey();
          t.int('p_id').references('parents', 'id', { onDelete: 'CASCADE; DROP TABLE users--' });
        }),
      RangeError
    );
  });

  it('introspects PKs, indexes, and FKs on Postgres & MySQL so a 2nd MySQL synchronize() is a no-op, and passes Date for MySQL applied_at', async () => {
    const ParentEntity = defineEntity({
      name: 'Org',
      table: 'orgs',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        slug: col.varchar(64).notNull(),
      },
      indexes: () => [index('idx_orgs_slug', ['slug'], { unique: true })],
    });

    // Mock MySQL driver answering information_schema queries after first sync
    let synced = false;
    const executedSql = [];
    const mockMysqlPool = {
      async execute(text, params) {
        executedSql.push({ text, params });
        if (text.includes('CREATE TABLE') && text.includes('orgs')) {
          synced = true;
          return [{ affectedRows: 0 }, []];
        }
        if (text.includes('GET_LOCK')) {
          return [[{ acquired: 1 }], []];
        }
        if (text.includes('RELEASE_LOCK')) {
          return [[{ released: 1 }], []];
        }
        if (text.includes('information_schema.tables')) {
          return [synced ? [{ name: 'orgs', table_name: 'orgs' }] : [], []];
        }
        if (text.includes('information_schema.columns')) {
          return [[
            { COLUMN_NAME: 'id', DATA_TYPE: 'char', IS_NULLABLE: 'NO', COLUMN_DEFAULT: null, COLUMN_KEY: 'PRI' },
            { COLUMN_NAME: 'slug', DATA_TYPE: 'varchar', IS_NULLABLE: 'NO', COLUMN_DEFAULT: null, COLUMN_KEY: 'UNI' },
          ], []];
        }
        if (text.includes('information_schema.statistics')) {
          return [[
            { INDEX_NAME: 'idx_orgs_slug', COLUMN_NAME: 'slug', NON_UNIQUE: 0, SEQ_IN_INDEX: 1 },
          ], []];
        }
        if (text.includes('information_schema.key_column_usage')) {
          return [[], []];
        }
        return [[], []];
      },
      async getConnection() {
        return {
          execute: (t, p) => mockMysqlPool.execute(t, p),
          query: (t, p) => mockMysqlPool.execute(t, p),
          async beginTransaction() {},
          async commit() {},
          async rollback() {},
          release() {},
        };
      },
      async end() {},
    };

    const myDs = new DataSource({
      type: 'custom',
      driver: adaptMysql2Pool(mockMysqlPool),
      entities: [ParentEntity],
    });
    await myDs.initialize();
    const sync1 = await myDs.synchronize();
    assert.ok(sync1.executedStatements >= 2);
    // 2nd synchronize() MUST introspect existing idx_orgs_slug & PK and execute 0 statements!
    const sync2 = await myDs.synchronize();
    assert.equal(sync2.diff.hasChanges, false);
    assert.equal(sync2.executedStatements, 0);

    // MySQL MigrationRunner.up() and runSeeders() pass Date objects (not ISO strings) for applied_at / executed_at
    const runner = new MigrationRunner(myDs, [
      {
        name: '20260301000001_noop',
        async up() {},
      },
    ]);
    await runner.up();
    const migInsert = executedSql.find((e) => e.text.includes('INSERT INTO `_nulweld_migrations`'));
    assert.ok(migInsert, 'Expected migration insert');
    assert.ok(migInsert.params[2] instanceof Date, 'MySQL applied_at must be a Date instance');

    await runSeeders(myDs, [{ name: 'seed_mysql_date', once: true, async run() {} }]);
    const seedInsert = executedSql.find((e) => e.text.includes('INSERT INTO `_nulweld_seeds`'));
    assert.ok(seedInsert, 'Expected seed insert');
    assert.ok(seedInsert.params[1] instanceof Date, 'MySQL executed_at must be a Date instance');
    await myDs.destroy();

    // Postgres introspectDatabase() populates PKs, indexes, and FKs
    const mockPgPool = {
      async query(text) {
        if (text.includes('GET_LOCK')) {
          return [[{ acquired: 1 }], []];
        }
        if (text.includes('RELEASE_LOCK')) {
          return [[{ released: 1 }], []];
        }
        if (text.includes('information_schema.tables')) {
          return { rows: [{ name: 'items' }], rowCount: 1 };
        }
        if (text.includes('information_schema.columns')) {
          return {
            rows: [
              { column_name: 'id', data_type: 'integer', is_nullable: 'NO', column_default: null },
              { column_name: 'org_id', data_type: 'uuid', is_nullable: 'NO', column_default: null },
            ],
            rowCount: 2,
          };
        }
        if (text.includes("constraint_type = 'PRIMARY KEY'")) {
          return { rows: [{ column_name: 'id' }], rowCount: 1 };
        }
        if (text.includes('pg_index')) {
          return {
            rows: [{ index_name: 'idx_items_org', is_unique: false, column_name: 'org_id', ord: 1 }],
            rowCount: 1,
          };
        }
        if (text.includes("c.contype = 'f'")) {
          return {
            rows: [
              {
                constraint_name: 'fk_items_org',
                column_name: 'org_id',
                ref_schema: 'public',
                ref_table: 'orgs',
                ref_column: 'id',
                on_delete: 'CASCADE',
                on_update: 'NO ACTION',
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
      async end() {},
    };
    const pgSnap = await introspectDatabase(adaptPgPool(mockPgPool));
    assert.equal(pgSnap.tables.items.columns.id.primary, true);
    assert.ok(pgSnap.tables.items.indexes.idx_items_org);
    assert.deepEqual(pgSnap.tables.items.indexes.idx_items_org.columns, ['org_id']);
    assert.equal(pgSnap.tables.items.foreignKeys.length, 1);
    assert.equal(pgSnap.tables.items.foreignKeys[0].refTable, 'orgs');
  });

  it('runs MigrationRunner data migrations using ctx.dataSource.getRepository() and sql fragments without SQLite deadlock and rolls back atomically', async () => {
    const NoteEntity = defineEntity({
      name: 'MigNote',
      table: 'mig_notes',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        body: col.varchar(100).notNull(),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [NoteEntity],
    });
    await ds.initialize();

    try {
      const m1 = {
        name: '20260401000001_create_and_seed_via_repo',
        async up(schema, ctx) {
          schema.createTable('mig_notes', (t) => {
            t.int('id').primaryKey().autoIncrement();
            t.varchar('body', 100).notNull();
          });
          await schema.execute(ctx.connection);
          // Calling ctx.dataSource.getRepository() inside migration must enlist in ambient tx (NO SQLite deadlock!)
          await ctx.dataSource.getRepository(NoteEntity).save({ body: 'from-dataSource-repo' });
          // And ctx.execute(sql`...`) supports SqlFragment directly
          await ctx.execute(sql`INSERT INTO ${sql.ident('mig_notes')} (${sql.ident('body')}) VALUES (${'from-sql-fragment'})`);
        },
        async down(schema) {
          schema.dropTable('mig_notes');
        },
      };

      const m2Failing = {
        name: '20260401000002_atomic_rollback_check',
        async up(_schema, ctx) {
          await ctx.dataSource.getRepository(NoteEntity).save({ body: 'must-roll-back' });
          throw new Error('simulated migration crash');
        },
      };

      await ds.runMigrations({ migrations: [m1] });
      const notes = await ds.getRepository(NoteEntity).find({ order: { id: 'ASC' } });
      assert.deepEqual(notes.map((n) => n.body), ['from-dataSource-repo', 'from-sql-fragment']);

      // Failing data migration must roll back the repo.save() write atomically!
      await assert.rejects(() => ds.runMigrations({ migrations: [m1, m2Failing] }), MigrationError);
      const afterCrash = await ds.getRepository(NoteEntity).find({ order: { id: 'ASC' } });
      assert.deepEqual(afterCrash.map((n) => n.body), ['from-dataSource-repo', 'from-sql-fragment']);
    } finally {
      await ds.destroy();
    }
  });

  it('preserves full column metadata, partial indexes, schema, and custom-kind fallback in generateMigration()', async () => {
    const ParentRef = defineEntity({
      name: 'RefParent',
      table: 'ref_parents',
      schema: 'core',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
      },
    });
    const RichEntity = defineEntity({
      name: 'RichItem',
      table: 'rich_items',
      schema: 'core',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        status: col.enum(['draft', 'live']).default('draft'),
        version: col.version(),
        deletedAt: col.deletedAt(),
      },
      relations: (r) => ({
        parent: r.manyToOne(() => ParentRef, { foreignKey: 'parentId', onDelete: 'CASCADE' }),
      }),
      indexes: () => [index('idx_rich_live', ['status'], { unique: true, where: 'deleted_at IS NULL' })],
    });

    const gen = await generateMigration({
      name: 'rich_schema',
      entities: [ParentRef, RichEntity],
      dialect: new PostgresDialect(),
      format: 'mjs',
      timestamp: '20260401000010',
    });
    assert.equal(gen.hasChanges, true);
    assert.ok(gen.code.includes('schema: "core"'));
    assert.ok(gen.code.includes('enum("status", ["draft","live"])'));
    assert.ok(gen.code.includes('.references("ref_parents", "id"'));
    assert.ok(gen.code.includes('"where":"deleted_at IS NULL"'));
    assert.ok(gen.code.includes('t.version("version")'));
    assert.ok(gen.code.includes('t.deletedAt("deleted_at")'));
    // down() preserves { schema } on dropTable!
    assert.ok(gen.code.includes('schema.dropTable("rich_items", { schema: "core" })'));
    assert.ok(gen.code.includes('schema.dropTable("ref_parents", { schema: "core" })'));

    // Incremental add & drop against schema-qualified previous snapshot preserves { schema } on both up() and down()
    const RichEntityV2 = defineEntity({
      name: 'RichItem',
      table: 'rich_items',
      schema: 'core',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        status: col.enum(['draft', 'live']).default('draft'),
        notes: col.text().nullable(),
      },
      indexes: () => [index('idx_rich_notes', ['notes'])],
    });
    const genDiffSchema = await generateMigration({
      name: 'evolve_rich_schema',
      entities: [RichEntityV2],
      dialect: new PostgresDialect(),
      previousSnapshot: gen.snapshot,
      format: 'mjs',
      timestamp: '20260401000010b',
    });
    assert.ok(genDiffSchema.code.includes('schema.addColumn("rich_items", "notes"'));
    assert.ok(genDiffSchema.code.includes('schema.dropColumn("rich_items", "notes", { schema: "core" })'));
    assert.ok(genDiffSchema.code.includes('schema.dropIndex("idx_rich_notes", "rich_items", { schema: "core" })'));
    assert.ok(genDiffSchema.code.includes('schema.dropIndex("idx_rich_live", "rich_items", { schema: "core" })'));
    assert.ok(genDiffSchema.code.includes('schema.dropColumn("rich_items", "version", { schema: "core" })'));
    assert.ok(genDiffSchema.code.includes('schema.dropTable("ref_parents", { schema: "core" })'));

    // Custom / unknown column kind falls back to t.column(name, config) instead of invalid t.<kind>()
    const customGen = await generateMigration({
      name: 'custom_kind',
      entities: [],
      dialect: new PostgresDialect(),
      previousSnapshot: { version: 1, dialect: 'postgres', tables: {} },
      format: 'mjs',
      timestamp: '20260401000011',
    });
    assert.equal(customGen.hasChanges, false);
    const CustomKindEntity = defineEntity({
      name: 'CustomKind',
      table: 'custom_kinds',
      columns: {
        id: col.int().primaryKey(),
        vec: { kind: 'vector', nullable: true },
      },
    });
    const customGen2 = await generateMigration({
      name: 'custom_kind_col',
      entities: [CustomKindEntity],
      dialect: new PostgresDialect(),
      format: 'mjs',
      timestamp: '20260401000012',
    });
    assert.ok(customGen2.code.includes('t.column("vec"'));
  });

  it('hardens MigrationRunner (options.to, options.steps, ASCII sort, namespaced locks, MySQL non-tx ALS, SQLite re-check, format validation)', async () => {
    const ds = new DataSource({ type: 'sqlite', database: ':memory:' });
    await ds.initialize();
    try {
      const mA = {
        name: '2026_A_first',
        async up(schema) {
          schema.createTable('m_a', (t) => t.int('id').primaryKey());
        },
        async down(schema) {
          schema.dropTable('m_a');
        },
      };
      const mLower = {
        name: '2026_a_second',
        async up(schema) {
          schema.createTable('m_b', (t) => t.int('id').primaryKey());
        },
        async down(schema) {
          schema.dropTable('m_b');
        },
      };
      const runner = new MigrationRunner(ds, [mLower, mA]);
      // Deterministic ASCII code-unit sort: 'A' (65) < 'a' (97)
      assert.deepStrictEqual(
        runner.migrations.map((m) => m.name),
        ['2026_A_first', '2026_a_second']
      );

      // Invalid `options.to` throws MigrationError before running anything
      await assert.rejects(() => runner.up({ to: 'does_not_exist' }), MigrationError);
      assert.equal((await runner.status()).applied.length, 0);

      // Apply only up to mA
      const firstRun = await runner.up({ to: '2026_A_first' });
      assert.deepStrictEqual(firstRun.applied.map((a) => a.name), ['2026_A_first']);

      // Re-running with already-applied `options.to` returns empty immediately without applying mLower!
      const noopTo = await runner.up({ to: '2026_A_first' });
      assert.deepStrictEqual(noopTo.applied, []);
      assert.equal((await runner.status()).pending.length, 1);

      // Invalid `options.steps` in down() rejected
      await assert.rejects(() => runner.down({ steps: 0 }), MigrationError);
      await assert.rejects(() => runner.down({ steps: -2 }), MigrationError);
      await assert.rejects(() => runner.down({ steps: 1.5 }), MigrationError);
      await assert.rejects(() => runner.down({ steps: Number.NaN }), MigrationError);

      // Invalid `format` in generateMigration() rejected (blocks path traversal)
      await assert.rejects(
        () =>
          generateMigration({
            name: 'evil_fmt',
            dataSource: ds,
            entities: [],
            format: /** @type {any} */ ('../evil.mjs'),
          }),
        MigrationError
      );
    } finally {
      await ds.destroy();
    }

    // Namespaced Postgres/MySQL advisory lock keys differ across databases, and MySQL does NOT enter _txStorage
    const locks1 = [];
    const locks2 = [];
    let mysqlInsideAmbientTx = null;
    const makeMyMock = (log) => ({
      async execute(text) {
        log.push(text);
        if (text.includes('GET_LOCK')) return [[{ acquired: 1 }], []];
        return [[], []];
      },
      async getConnection() {
        return {
          execute: (t) => makeMyMock(log).execute(t),
          query: (t) => makeMyMock(log).execute(t),
          async beginTransaction() {},
          async commit() {},
          async rollback() {},
          release() {},
        };
      },
      async end() {},
    });
    const myDs1 = new DataSource({
      type: 'custom',
      database: 'db_alpha',
      driver: adaptMysql2Pool(makeMyMock(locks1)),
    });
    const myDs2 = new DataSource({
      type: 'custom',
      database: 'db_beta',
      driver: adaptMysql2Pool(makeMyMock(locks2)),
    });
    await myDs1.runMigrations({
      migrations: [
        {
          name: '2026_mysql_check',
          async up(_sb, ctx) {
            mysqlInsideAmbientTx = ctx.dataSource.isInTransaction;
          },
        },
      ],
    });
    await myDs2.runMigrations({ migrations: [] });
    assert.equal(mysqlInsideAmbientTx, false, 'MySQL non-transactional DDL must not enter _txStorage');
    const lock1 = locks1.find((s) => s.includes('GET_LOCK'));
    const lock2 = locks2.find((s) => s.includes('GET_LOCK'));
    assert.ok(lock1 && lock2 && lock1 !== lock2, 'Migration locks must be namespaced per database');
  });

  it('hardens SchemaBuilder & generateMigration (partial index safety, SQLite ALTER default, down() drop reversals, schema keys, BigInt defaults, NODE_ENV=prod, PG/MySQL introspection filters, MySQL DDL)', async () => {
    // 1. Partial index WHERE validation: rejects bound params & injection, allows literal SqlFragment
    const pgSb = new SchemaBuilder(new PostgresDialect());
    assert.throws(
      () => pgSb.addIndex('orders', 'idx_bad_param', ['status'], { where: sql`status = ${'open'}` }),
      RangeError
    );
    assert.throws(
      () => pgSb.addIndex('orders', 'idx_bad_inj', ['status'], { where: 'deleted_at IS NULL; DROP TABLE orders--' }),
      RangeError
    );
    pgSb.addIndex('orders', 'idx_lit_frag', ['status'], { where: sql`${sql.ident('deleted_at')} IS NULL` });
    assert.ok(pgSb.toSql()[0].sql.includes('WHERE "deleted_at" IS NULL'));

    // 2. MySQL DDL: no parens around CURRENT_TIMESTAMP(3), dropIndex requires tableName
    const mySb = new SchemaBuilder(new MysqlDialect());
    mySb.createTable('events', (t) => {
      t.int('id').primaryKey().autoIncrement();
      t.createdAt('created_at');
    });
    assert.ok(mySb.toSql()[0].sql.includes('DEFAULT CURRENT_TIMESTAMP(3)'));
    assert.ok(!mySb.toSql()[0].sql.includes('DEFAULT (CURRENT_TIMESTAMP(3))'));
    assert.throws(() => mySb.dropIndex('idx_only_name'), RangeError);

    // 3. SQLite addIndex with schema qualifies index name & ALTER ADD COLUMN keeps literal '(none)' default
    const sqDs = new DataSource({ type: 'sqlite', database: ':memory:' });
    await sqDs.initialize();
    try {
      const sqSb = new SchemaBuilder(sqDs.dialect);
      sqSb.addIndex('orders', 'idx_att', ['status'], { schema: 'attached_db' });
      assert.equal(
        sqSb.toSql()[0].sql,
        'CREATE INDEX IF NOT EXISTS "attached_db"."idx_att" ON "orders" ("status")'
      );

      sqSb.toSql().length = 0;
      const alterSb = new SchemaBuilder(sqDs.dialect);
      alterSb.createTable('notes_alter', (t) => {
        t.int('id').primaryKey().autoIncrement();
      });
      alterSb.addColumn('notes_alter', 'label', col.varchar(32).default('(none)'));
      alterSb.addColumn('notes_alter', 'created_at', col.createdAt().nullable());
      const stmts = alterSb.toSql();
      assert.ok(stmts[1].sql.includes("DEFAULT '(none)'"), `got: ${stmts[1].sql}`);
      assert.ok(!stmts[2].sql.includes('DEFAULT (strftime'), `got: ${stmts[2].sql}`);
      await alterSb.execute(sqDs);
      await sqDs.execute('INSERT INTO "notes_alter" DEFAULT VALUES');
      const row = (await sqDs.query('SELECT "label" FROM "notes_alter"')).rows[0];
      assert.equal(row.label, '(none)');
    } finally {
      await sqDs.destroy();
    }

    // 4. Schema-qualified snapshot keying prevents same-name tables in different schemas from colliding,
    //    BigInt defaults serialize cleanly, and down(schema) reverses dropped tables/columns/indexes!
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nulweld-orm-rev-'));
    try {
      const AnalyticsEvent = defineEntity({
        name: 'AnalyticsEvent',
        table: 'events',
        schema: 'analytics',
        columns: {
          id: col.int().primaryKey(),
          counter: col.bigint().default(0n),
          legacyTag: col.varchar(32).nullable(),
        },
        indexes: () => [
          index('idx_analytics_tag', ['legacyTag'], { where: sql`${sql.ident('legacy_tag')} IS NOT NULL` }),
        ],
      });
      const AuditEvent = defineEntity({
        name: 'AuditEvent',
        table: 'events',
        schema: 'audit',
        columns: {
          id: col.int().primaryKey(),
          actor: col.varchar(64).notNull(),
        },
      });

      const snapshotPath = path.join(tmpDir, 'snap.json');
      const genV1 = await generateMigration({
        name: 'multi_schema_bigint',
        entities: [AnalyticsEvent, AuditEvent],
        dialect: new PostgresDialect(),
        snapshotPath,
        format: 'mjs',
        timestamp: '20260501000001',
      });
      assert.ok(genV1.snapshot.tables['analytics.events']);
      assert.ok(genV1.snapshot.tables['audit.events']);
      assert.ok(genV1.code.includes('.default(0n)'));
      assert.ok(genV1.code.includes('"where":"\\"legacy_tag\\" IS NOT NULL"'));

      // Now drop AuditEvent table, drop legacyTag column & idx_analytics_tag index -> down() MUST recreate ALL of them!
      const AnalyticsEventV2 = defineEntity({
        name: 'AnalyticsEvent',
        table: 'events',
        schema: 'analytics',
        columns: {
          id: col.int().primaryKey(),
          counter: col.bigint().default(0n),
        },
      });
      const genDrop = await generateMigration({
        name: 'drop_stuff',
        entities: [AnalyticsEventV2],
        dialect: new PostgresDialect(),
        previousSnapshot: genV1.snapshot,
        format: 'mjs',
        timestamp: '20260501000002',
      });
      assert.ok(genDrop.code.includes('schema.dropTable("events", { schema: "audit" })'));
      const downSection = genDrop.code.slice(genDrop.code.indexOf('async down'));
      assert.ok(downSection.includes('schema.createTable("events"'));
      assert.ok(downSection.includes('{ schema: "audit" }'));
      assert.ok(downSection.includes('schema.addColumn("events", "legacy_tag"'));
      assert.ok(downSection.includes('schema.addIndex("events", "idx_analytics_tag"'));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }

    // 5. NODE_ENV normalization blocks 'PRODUCTION', ' production ', and 'prod'
    const prevEnv = process.env.NODE_ENV;
    try {
      for (const prodVal of ['PRODUCTION', ' production ', 'prod', 'PROD']) {
        process.env.NODE_ENV = prodVal;
        const blockedDs = new DataSource({ type: 'sqlite', database: ':memory:', synchronize: true });
        await assert.rejects(() => blockedDs.initialize(), ProductionSyncError);
      }
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }

    // 6. Postgres & MySQL introspectDatabase() filter implicit UNIQUE & auto-FK indexes
    const pgIntroSql = [];
    const pgSnap = await introspectDatabase(
      adaptPgPool({
        async query(text) {
          pgIntroSql.push(text);
          if (text.includes('information_schema.tables')) return { rows: [{ name: 'users' }], rowCount: 1 };
          if (text.includes('information_schema.columns')) {
            return { rows: [{ column_name: 'id', data_type: 'integer', is_nullable: 'NO', column_default: null }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
      })
    );
    assert.ok(pgSnap.tables.users);
    const pgIdxQuery = pgIntroSql.find((q) => q.includes('pg_index'));
    assert.ok(pgIdxQuery.includes('LEFT JOIN pg_constraint con ON con.conindid = ix.indexrelid'));
    assert.ok(pgIdxQuery.includes('con.oid IS NULL'));

    const mySnap = await introspectDatabase(
      adaptMysql2Pool({
        async execute(text) {
          if (text.includes('information_schema.tables')) return [[{ name: 'orders' }], []];
          if (text.includes('information_schema.columns')) {
            return [[
              { COLUMN_NAME: 'id', COLUMN_TYPE: 'int', IS_NULLABLE: 'NO', COLUMN_KEY: 'PRI', COLUMN_DEFAULT: null },
              { COLUMN_NAME: 'email', COLUMN_TYPE: 'varchar(120)', IS_NULLABLE: 'NO', COLUMN_KEY: 'UNI', COLUMN_DEFAULT: null },
              { COLUMN_NAME: 'customer_id', COLUMN_TYPE: 'int', IS_NULLABLE: 'NO', COLUMN_KEY: 'MUL', COLUMN_DEFAULT: null },
            ], []];
          }
          if (text.includes('information_schema.statistics')) {
            return [[
              { INDEX_NAME: 'email', COLUMN_NAME: 'email', NON_UNIQUE: 0, SEQ_IN_INDEX: 1 }, // implicit UNIQUE -> filter!
              { INDEX_NAME: 'orders_ibfk_1', COLUMN_NAME: 'customer_id', NON_UNIQUE: 1, SEQ_IN_INDEX: 1 }, // auto FK -> filter!
              { INDEX_NAME: 'idx_orders_custom', COLUMN_NAME: 'customer_id', NON_UNIQUE: 1, SEQ_IN_INDEX: 1 }, // explicit -> keep!
            ], []];
          }
          if (text.includes('information_schema.key_column_usage')) {
            return [[
              { CONSTRAINT_NAME: 'orders_ibfk_1', COLUMN_NAME: 'customer_id', ref_table: 'customers', ref_column: 'id', on_delete: 'CASCADE', on_update: 'NO ACTION' },
            ], []];
          }
          return [[], []];
        },
      })
    );
    assert.equal(mySnap.tables.orders.indexes.email, undefined);
    assert.equal(mySnap.tables.orders.indexes.orders_ibfk_1, undefined);
    assert.ok(mySnap.tables.orders.indexes.idx_orders_custom);
  });

  it('[H-19][M-14][Low] orders dropped tables child-before-parent, passes entity schemas to fromDb introspection, formats Date/MySQL JSON defaults, drops indexes before columns & wraps DDL in tx, diffs column/index alterations, and aligns PG composite FKs + refSchema', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nulweld-mig-h19-'));
    try {
      // 1. [H-19] generateMigration drops child tables BEFORE parent tables in up(), and recreates parent BEFORE child in down()
      const ParentE = defineEntity({
        name: 'DropParent',
        table: 'drop_parents',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          name: col.varchar(64).notNull(),
        },
      });
      const ChildE = defineEntity({
        name: 'DropChild',
        table: 'drop_children',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
        },
        relations: (r) => ({
          parent: r.manyToOne(() => ParentE, { foreignKey: 'parentId', onDelete: 'RESTRICT' }),
        }),
      });

      const snapPath = path.join(tmpDir, 'snapshot.json');
      const migDir = path.join(tmpDir, 'migrations');
      const sqDialect = new SqliteDialect();
      const gen1 = await generateMigration({
        name: 'init_fk',
        entities: [ChildE, ParentE],
        dialect: sqDialect,
        outputDir: migDir,
        snapshotPath: snapPath,
      });
      assert.equal(gen1.hasChanges, true);

      // Now drop BOTH parent and child tables!
      const gen2 = await generateMigration({
        name: 'drop_both_fk',
        entities: [],
        dialect: sqDialect,
        outputDir: migDir,
        snapshotPath: snapPath,
      });
      assert.equal(gen2.hasChanges, true);

      const dropChildPos = gen2.code.indexOf('schema.dropTable("drop_children")');
      const dropParentPos = gen2.code.indexOf('schema.dropTable("drop_parents")');
      assert.ok(dropChildPos > 0 && dropParentPos > 0, `Unexpected drop migration code:\n${gen2.code}`);
      assert.ok(dropChildPos < dropParentPos, 'up() must drop child table BEFORE parent table');

      const downSection = gen2.code.slice(gen2.code.indexOf('async down'));
      const createParentPos = downSection.indexOf('schema.createTable("drop_parents"');
      const createChildPos = downSection.indexOf('schema.createTable("drop_children"');
      assert.ok(createParentPos > 0 && createChildPos > 0, `Unexpected down code:\n${downSection}`);
      assert.ok(createParentPos < createChildPos, 'down() must recreate parent table BEFORE child table');

      // Execute up() and down() live on SQLite with PRAGMA foreign_keys = ON!
      const m1Mod = await import(pathToFileURL(gen1.filePath).href);
      const m2Mod = await import(pathToFileURL(gen2.filePath).href);
      const fkDs = new DataSource({
        type: 'sqlite',
        database: ':memory:',
        entities: [ParentE, ChildE],
        migrations: [m1Mod.default, m2Mod.default],
      });
      await fkDs.initialize();
      try {
        await fkDs.driver.execute('PRAGMA foreign_keys = ON');
        const runner = new MigrationRunner(fkDs, [
          { ...m1Mod.default, name: '20260101000001_init_fk' },
          { ...m2Mod.default, name: '20260101000002_drop_both_fk' },
        ]);
        const { applied } = await runner.up();
        assert.equal(applied.length, 2);
        // Revert drop_both_fk -> runs down() creating parent BEFORE child under foreign_keys=ON!
        const { reverted } = await runner.down({ steps: 1 });
        assert.equal(reverted.length, 1);
        await fkDs.driver.execute("INSERT INTO drop_parents (name) VALUES ('p1')");
        await fkDs.driver.execute('INSERT INTO drop_children (parent_id) VALUES (1)');
      } finally {
        await fkDs.destroy();
      }

      // 2. [H-19] generateMigration({ fromDb: true }) passes extra schemas from schema-qualified entities to introspectDatabase()
      const AuditEntity = defineEntity({
        name: 'AuditLog',
        table: 'audit_logs',
        schema: 'audit',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          msg: col.varchar(64).notNull(),
        },
      });
      const introspectSchemasSeen = [];
      const fromDbDs = new DataSource({
        type: 'custom',
        driver: adaptPgPool({
          async query(text, params) {
            if (text.includes('information_schema.tables')) {
              introspectSchemasSeen.push(...(params || []));
              return { rows: [], rowCount: 0 };
            }
            return { rows: [], rowCount: 0 };
          },
        }),
        entities: [AuditEntity],
      });
      const fromDbGen = await generateMigration({
        name: 'audit_from_db',
        fromDb: true,
        dataSource: fromDbDs,
        entities: [AuditEntity],
        outputDir: path.join(tmpDir, 'm-fromdb'),
        snapshotPath: path.join(tmpDir, 'snap-fromdb.json'),
      });
      assert.equal(fromDbGen.hasChanges, true);
      assert.ok(introspectSchemasSeen.includes('audit'), 'fromDb introspection must pass entity schemas to introspectDatabase');

      // 3. [H-19] formatDefaultClause: Date ISO default & MySQL parenthesized json/text/blob defaults
      const sqd = new SqliteDialect();
      const myd = new MysqlDialect();
      const dateDdl = buildColumnDdl(
        {
          ...col.timestamp().notNull().default(new Date('2026-01-01T00:00:00.000Z')).toConfig(),
          columnName: 'occurred_at',
        },
        sqd
      );
      assert.ok(dateDdl.includes("DEFAULT '2026-01-01T00:00:00.000Z'"), `Unexpected Date DDL: ${dateDdl}`);

      const myJsonDdl = buildColumnDdl(
        { ...col.json().notNull().default({}).toConfig(), columnName: 'meta' },
        myd
      );
      assert.ok(myJsonDdl.includes("DEFAULT ('{}')"), `MySQL JSON default must be parenthesized: ${myJsonDdl}`);

      const myTextDdl = buildColumnDdl(
        { ...col.text().notNull().default('hello').toConfig(), columnName: 'bio' },
        myd
      );
      assert.ok(myTextDdl.includes("DEFAULT ('hello')"), `MySQL TEXT default must be parenthesized: ${myTextDdl}`);

      // 4. [H-19] synchronizeSchema drops indexes referencing dropped columns BEFORE dropColumn (live on SQLite)
      //    and wraps DDL in transaction when supportsTransactionalDdl is true
      const SyncV1 = defineEntity({
        name: 'SyncDropCol',
        table: 'sync_drop_cols',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          keep: col.varchar(32).notNull(),
          legacy: col.varchar(32).nullable(),
        },
        indexes: [index('idx_sync_legacy', ['legacy'])],
      });
      const SyncV2 = defineEntity({
        name: 'SyncDropCol',
        table: 'sync_drop_cols',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          keep: col.varchar(32).notNull(),
        },
      });
      const syncDs = new DataSource({
        type: 'sqlite',
        database: ':memory:',
        entities: [SyncV1],
        synchronize: true,
      });
      await syncDs.initialize();
      try {
        // Now synchronize with SyncV2 + dropUnusedColumns: true on SQLite (which fails ALTER TABLE DROP COLUMN if index still exists!)
        const syncDsV2 = new DataSource({
          type: 'custom',
          driver: syncDs.driver,
          entities: [SyncV2],
        });
        const { diff } = await synchronizeSchema(syncDsV2, { dropUnusedColumns: true });
        assert.ok(diff.indexesToDrop.some((i) => i.indexName === 'idx_sync_legacy'));
        assert.ok(diff.columnsToDrop.some((c) => c.columnName === 'legacy'));
        const afterSnap = await introspectDatabase(syncDs.driver);
        assert.equal(afterSnap.tables.sync_drop_cols.columns.legacy, undefined);
        assert.equal(afterSnap.tables.sync_drop_cols.indexes.idx_sync_legacy, undefined);
      } finally {
        await syncDs.destroy();
      }

      // Transactional DDL wrapping when supportsTransactionalDdl is true: rollback on 2nd DDL failure
      const txLog = [];
      let txQueries = 0;
      const failPgClient = {
        async query(text) {
          txLog.push(text);
          if (text.startsWith('BEGIN') || text.startsWith('ROLLBACK') || text.startsWith('COMMIT')) {
            return { rows: [], rowCount: 0 };
          }
          if (text.includes('CREATE TABLE')) {
            txQueries++;
            if (txQueries === 2) throw new Error('simulated second DDL failure');
          }
          return { rows: [], rowCount: 0 };
        },
        release() {},
      };
      const txPgDs = new DataSource({
        type: 'custom',
        driver: adaptPgPool({
          async query(text) {
            if (text.includes('information_schema.tables')) return { rows: [], rowCount: 0 };
            return { rows: [], rowCount: 0 };
          },
          async connect() {
            return failPgClient;
          },
        }),
        entities: [ParentE, ChildE],
      });
      await assert.rejects(() => synchronizeSchema(txPgDs), /simulated second DDL failure/);
      assert.ok(txLog.some((q) => q.startsWith('BEGIN')), 'Transactional DDL dialect must wrap synchronizeSchema in BEGIN');
      assert.ok(txLog.some((q) => q.startsWith('ROLLBACK')), 'Failed transactional DDL must ROLLBACK');

      // 5. [M-14] diffSnapshots detects columnsToAlter and indexesToAlter while keeping backwards-compatible fields
      const E1 = defineEntity({
        name: 'AlterTarget',
        table: 'alter_targets',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          title: col.varchar(50).notNull(),
          status: col.varchar(20).notNull().default('draft'),
        },
        indexes: [index('idx_alter_title', ['title'], { unique: false })],
      });
      const E2 = defineEntity({
        name: 'AlterTarget',
        table: 'alter_targets',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          title: col.varchar(120).nullable(),
          status: col.varchar(20).notNull().default('open'),
        },
        indexes: [index('idx_alter_title', ['title', 'status'], { unique: true })],
      });
      const snap1 = buildSnapshotFromEntities([E1], sqd);
      const snap2 = buildSnapshotFromEntities([E2], sqd);
      const alterDiff = diffSnapshots(snap1, snap2);
      assert.equal(alterDiff.hasChanges, true);
      assert.equal(alterDiff.columnsToAlter.length, 2);
      const titleAlter = alterDiff.columnsToAlter.find((c) => c.columnName === 'title');
      assert.ok(titleAlter);
      assert.ok(titleAlter.changes.includes('type'));
      assert.ok(titleAlter.changes.includes('nullable'));
      const statusAlter = alterDiff.columnsToAlter.find((c) => c.columnName === 'status');
      assert.ok(statusAlter);
      assert.ok(statusAlter.changes.includes('default'));
      assert.equal(alterDiff.indexesToAlter.length, 1);
      assert.equal(alterDiff.indexesToAlter[0].indexName, 'idx_alter_title');
      assert.deepEqual(alterDiff.indexesToAlter[0].index.columns, ['title', 'status']);
      assert.equal(alterDiff.indexesToAlter[0].index.unique, true);

      // Identical snapshots report hasChanges: false and empty alter arrays
      const sameDiff = diffSnapshots(snap2, snap2);
      assert.equal(sameDiff.hasChanges, false);
      assert.deepEqual(sameDiff.columnsToAlter, []);
      assert.deepEqual(sameDiff.indexesToAlter, []);

      // 6. [Low] Postgres composite FK query uses pg_constraint + unnest(conkey, confkey) WITH ORDINALITY & captures refSchema,
      //    and MySQL introspectDatabase captures refSchema
      const pgFkSql = [];
      const pgCompSnap = await introspectDatabase(
        adaptPgPool({
          async query(text) {
            pgFkSql.push(text);
            if (text.includes('information_schema.tables')) return { rows: [{ name: 'order_lines' }], rowCount: 1 };
            if (text.includes('information_schema.columns')) {
              return {
                rows: [
                  { column_name: 'tenant_id', data_type: 'character varying', is_nullable: 'NO', column_default: null },
                  { column_name: 'order_no', data_type: 'integer', is_nullable: 'NO', column_default: null },
                ],
                rowCount: 2,
              };
            }
            if (text.includes("c.contype = 'f'")) {
              return {
                rows: [
                  {
                    constraint_name: 'fk_lines_order',
                    column_name: 'tenant_id',
                    ref_schema: 'sales',
                    ref_table: 'orders',
                    ref_column: 'tenant_id',
                    on_delete: 'CASCADE',
                    on_update: 'NO ACTION',
                  },
                  {
                    constraint_name: 'fk_lines_order',
                    column_name: 'order_no',
                    ref_schema: 'sales',
                    ref_table: 'orders',
                    ref_column: 'order_no',
                    on_delete: 'CASCADE',
                    on_update: 'NO ACTION',
                  },
                ],
                rowCount: 2,
              };
            }
            return { rows: [], rowCount: 0 };
          },
        })
      );
      const fkQuery = pgFkSql.find((q) => q.includes("c.contype = 'f'"));
      assert.ok(fkQuery, 'PG introspection must query pg_constraint');
      assert.ok(fkQuery.includes('unnest(c.conkey, c.confkey) WITH ORDINALITY'), 'PG FK query must align composite keys via WITH ORDINALITY');
      assert.equal(pgCompSnap.tables.order_lines.foreignKeys.length, 2);
      assert.equal(pgCompSnap.tables.order_lines.foreignKeys[0].refSchema, 'sales');
      assert.equal(pgCompSnap.tables.order_lines.foreignKeys[0].column, 'tenant_id');
      assert.equal(pgCompSnap.tables.order_lines.foreignKeys[0].refColumn, 'tenant_id');
      assert.equal(pgCompSnap.tables.order_lines.foreignKeys[1].column, 'order_no');
      assert.equal(pgCompSnap.tables.order_lines.foreignKeys[1].refColumn, 'order_no');

      const myRefSnap = await introspectDatabase(
        adaptMysql2Pool({
          async execute(text) {
            if (text.includes('information_schema.tables')) return [[{ name: 'shipments' }], []];
            if (text.includes('information_schema.columns')) {
              return [[{ COLUMN_NAME: 'order_id', COLUMN_TYPE: 'int', IS_NULLABLE: 'NO', COLUMN_KEY: 'MUL', COLUMN_DEFAULT: null }], []];
            }
            if (text.includes('information_schema.key_column_usage')) {
              return [[
                {
                  CONSTRAINT_NAME: 'fk_ship_order',
                  COLUMN_NAME: 'order_id',
                  ref_schema: 'erp_prod',
                  ref_table: 'orders',
                  ref_column: 'id',
                  on_delete: 'RESTRICT',
                  on_update: 'CASCADE',
                },
              ], []];
            }
            return [[], []];
          },
        })
      );
      assert.equal(myRefSnap.tables.shipments.foreignKeys[0].refSchema, 'erp_prod');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('[H-4][M-7] deduplicates default schema in introspectDatabase()/generateMigration({ fromDb: true }) and formats MySQL Date DDL defaults', async () => {
    // 1. [H-4] Postgres entity with schema: 'public' (matching current_schema()) must NOT duplicate table under 'orders' and 'public.orders'
    const PgPublicOrder = defineEntity({
      name: 'PgPublicOrder',
      table: 'orders',
      schema: 'public',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        title: col.varchar(64).notNull(),
      },
    });
    const pgQueriedSchemas = [];
    const pgPublicDs = new DataSource({
      type: 'custom',
      driver: adaptPgPool({
        async query(text, params) {
          if (text.includes('current_schema()') && !text.includes('information_schema')) {
            return { rows: [{ schema: 'public' }], rowCount: 1 };
          }
          if (text.includes('information_schema.tables')) {
            pgQueriedSchemas.push(params?.[0] ?? null);
            return { rows: [{ name: 'orders' }], rowCount: 1 };
          }
          if (text.includes('information_schema.columns')) {
            return {
              rows: [
                { column_name: 'id', data_type: 'integer', is_nullable: 'NO', column_default: null },
                { column_name: 'title', data_type: 'character varying', is_nullable: 'NO', column_default: null },
              ],
              rowCount: 2,
            };
          }
          if (text.includes("constraint_type = 'PRIMARY KEY'")) {
            return { rows: [{ column_name: 'id' }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
      }),
      entities: [PgPublicOrder],
    });
    const pgGen = await generateMigration({
      name: 'pg_public_noop',
      dataSource: pgPublicDs,
      entities: [PgPublicOrder],
      fromDb: true,
      format: 'mjs',
    });
    assert.deepStrictEqual(pgQueriedSchemas, ['public'], 'Postgres introspectDatabase must skip null pass when opts.schemas contains current_schema()');
    assert.equal(pgGen.hasChanges, false, `Expected no changes for unchanged public.orders, got diff: ${JSON.stringify(pgGen.diff)}`);
    assert.deepStrictEqual(pgGen.diff.tablesToDrop, []);
    assert.ok(!pgGen.code.includes('dropTable("orders")'), 'Must NEVER emit destructive dropTable("orders")');

    // Mixed Postgres entities: one with schema: 'public' and one with schema: null in same default schema
    const PgDefaultUser = defineEntity({
      name: 'PgDefaultUser',
      table: 'users',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        name: col.varchar(64).notNull(),
      },
    });
    const pgMixedDs = new DataSource({
      type: 'custom',
      driver: adaptPgPool({
        async query(text) {
          if (text.includes('current_schema()') && !text.includes('information_schema')) {
            return { rows: [{ schema: 'public' }], rowCount: 1 };
          }
          if (text.includes('information_schema.tables')) {
            return { rows: [{ name: 'orders' }, { name: 'users' }], rowCount: 2 };
          }
          if (text.includes('information_schema.columns')) {
            return {
              rows: [
                { column_name: 'id', data_type: 'integer', is_nullable: 'NO', column_default: null },
                { column_name: 'title', data_type: 'character varying', is_nullable: 'NO', column_default: null },
                { column_name: 'name', data_type: 'character varying', is_nullable: 'NO', column_default: null },
              ],
              rowCount: 3,
            };
          }
          if (text.includes("constraint_type = 'PRIMARY KEY'")) {
            return { rows: [{ column_name: 'id' }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
      }),
      entities: [PgPublicOrder, PgDefaultUser],
    });
    const pgMixedGen = await generateMigration({
      name: 'pg_mixed_noop',
      dataSource: pgMixedDs,
      entities: [PgPublicOrder, PgDefaultUser],
      fromDb: true,
      format: 'mjs',
    });
    assert.deepStrictEqual(pgMixedGen.diff.tablesToDrop, []);
    assert.deepStrictEqual(pgMixedGen.diff.tablesToCreate, []);

    // 2. [H-4] MySQL entity with schema: 'mydb' (matching DATABASE()) must NOT emit dropTable("orders")
    const MyDbOrder = defineEntity({
      name: 'MyDbOrder',
      table: 'orders',
      schema: 'mydb',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        title: col.varchar(64).notNull(),
      },
    });
    const myQueriedSchemas = [];
    const myDbDs = new DataSource({
      type: 'custom',
      driver: adaptMysql2Pool({
        async execute(text, params) {
          if (text.includes('DATABASE()') && !text.includes('information_schema')) {
            return [[{ schema: 'mydb' }], []];
          }
          if (text.includes('information_schema.tables')) {
            myQueriedSchemas.push(params?.[0] ?? null);
            return [[{ name: 'orders' }], []];
          }
          if (text.includes('information_schema.columns')) {
            return [[
              { COLUMN_NAME: 'id', COLUMN_TYPE: 'int', IS_NULLABLE: 'NO', COLUMN_KEY: 'PRI', COLUMN_DEFAULT: null },
              { COLUMN_NAME: 'title', COLUMN_TYPE: 'varchar(64)', IS_NULLABLE: 'NO', COLUMN_KEY: '', COLUMN_DEFAULT: null },
            ], []];
          }
          return [[], []];
        },
      }),
      entities: [MyDbOrder],
    });
    const myGen = await generateMigration({
      name: 'my_db_noop',
      dataSource: myDbDs,
      entities: [MyDbOrder],
      fromDb: true,
      format: 'mjs',
    });
    assert.deepStrictEqual(myQueriedSchemas, ['mydb'], 'MySQL introspectDatabase must skip null pass when opts.schemas contains DATABASE()');
    assert.equal(myGen.hasChanges, false, `Expected no changes for unchanged mydb.orders, got diff: ${JSON.stringify(myGen.diff)}`);
    assert.deepStrictEqual(myGen.diff.tablesToDrop, []);
    assert.ok(!myGen.code.includes('dropTable("orders")'));

    // 3. [M-7] MySQL Date DDL defaults format as 'YYYY-MM-DD' for date and 'YYYY-MM-DD HH:MM:SS.mmm' for datetime/timestamp
    const myd = new MysqlDialect();
    const pgd = new PostgresDialect();
    const dt = new Date('2026-06-15T14:30:45.123Z');

    const myDateOnlyDdl = buildColumnDdl(
      { ...col.date().notNull().default(dt).toConfig(), columnName: 'birth_date' },
      myd
    );
    assert.ok(myDateOnlyDdl.includes("DEFAULT '2026-06-15'"), `Unexpected MySQL DATE default: ${myDateOnlyDdl}`);
    assert.ok(!myDateOnlyDdl.includes('2026-06-15T') && !myDateOnlyDdl.includes('Z'));

    const myDatetimeDdl = buildColumnDdl(
      { ...col.datetime().notNull().default(dt).toConfig(), columnName: 'occurred_at' },
      myd
    );
    assert.ok(myDatetimeDdl.includes("DEFAULT '2026-06-15 14:30:45.123'"), `Unexpected MySQL DATETIME default: ${myDatetimeDdl}`);

    const myTimestampDdl = buildColumnDdl(
      { ...col.timestamp().notNull().default(dt).toConfig(), columnName: 'logged_at' },
      myd
    );
    assert.ok(myTimestampDdl.includes("DEFAULT '2026-06-15 14:30:45.123'"), `Unexpected MySQL TIMESTAMP default: ${myTimestampDdl}`);

    // Postgres still uses full ISO-8601
    const pgTimestampDdl = buildColumnDdl(
      { ...col.timestamp().notNull().default(dt).toConfig(), columnName: 'logged_at' },
      pgd
    );
    assert.ok(pgTimestampDdl.includes("DEFAULT '2026-06-15T14:30:45.123Z'"));
  });

  it('[M-11][L-4] preserves Date defaults, nativeType, --from-db rollback types/defaults, @JoinTable({ schema }) + SQLite attached DB introspection, and SchemaSnapshot.defaultSchema .d.ts', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nulweld-m11-'));
    try {
      // 1. [M-11] Part 1: serializeJsLiteral emits `new Date(...)` so generated migrations format MySQL Date defaults properly
      const dt = new Date('2026-06-15T14:30:45.123Z');
      const EventWithDateDefault = defineEntity({
        name: 'M11Event',
        table: 'm11_events',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          startsOn: col.date().notNull().default(dt),
          occurredAt: col.datetime().notNull().default(dt),
        },
      });
      const dateGen = await generateMigration({
        name: 'date_defaults',
        entities: [EventWithDateDefault],
        dialect: new MysqlDialect(),
        format: 'mjs',
        timestamp: '20260501000001',
      });
      assert.ok(
        dateGen.code.includes('new Date("2026-06-15T14:30:45.123Z")'),
        `Expected new Date(...) literal in generated migration, got:\n${dateGen.code}`
      );
      const dateMigFile = path.join(tmpDir, 'date_defaults.mjs');
      await fs.writeFile(dateMigFile, dateGen.code, 'utf8');
      const dateMod = (await import(pathToFileURL(dateMigFile).href)).default;
      const mySb = new SchemaBuilder(new MysqlDialect());
      await dateMod.up(mySb);
      const myStmts = mySb.toSql().map((s) => s.sql).join('\n');
      assert.ok(myStmts.includes("DEFAULT '2026-06-15'"), `Expected MySQL DATE default from generated migration, got: ${myStmts}`);
      assert.ok(myStmts.includes("DEFAULT '2026-06-15 14:30:45.123'"), `Expected MySQL DATETIME default from generated migration, got: ${myStmts}`);

      // 2. [M-11] Part 2: emitColumnCode preserves nativeType via t.column(name, config)
      const NativeTypeEntity = defineEntity({
        name: 'M11Native',
        table: 'm11_natives',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          email: { kind: 'text', nullable: false, nativeType: 'CITEXT' },
          rank: { kind: 'int', nullable: false, nativeType: 'SMALLINT' },
        },
      });
      const nativeGen = await generateMigration({
        name: 'native_types',
        entities: [NativeTypeEntity],
        dialect: new PostgresDialect(),
        format: 'mjs',
        timestamp: '20260501000002',
      });
      assert.ok(nativeGen.code.includes('"nativeType":"CITEXT"'), `Expected CITEXT nativeType in generated code:\n${nativeGen.code}`);
      assert.ok(nativeGen.code.includes('"nativeType":"SMALLINT"'), `Expected SMALLINT nativeType in generated code:\n${nativeGen.code}`);
      const nativeMigFile = path.join(tmpDir, 'native_types.mjs');
      await fs.writeFile(nativeMigFile, nativeGen.code, 'utf8');
      const nativeMod = (await import(pathToFileURL(nativeMigFile).href)).default;
      const pgSb = new SchemaBuilder(new PostgresDialect());
      await nativeMod.up(pgSb);
      const pgStmts = pgSb.toSql().map((s) => s.sql).join('\n');
      assert.ok(pgStmts.includes('"email" CITEXT NOT NULL'), `Expected CITEXT DDL, got: ${pgStmts}`);
      assert.ok(pgStmts.includes('"rank" SMALLINT NOT NULL'), `Expected SMALLINT DDL, got: ${pgStmts}`);

      // 3. [M-11] Part 3: generateMigration({ fromDb: true }) rollback preserves introspected sqlType (not TEXT!) & defaults
      const fromDbDs = new DataSource({ type: 'sqlite', database: ':memory:' });
      await fromDbDs.initialize();
      try {
        await fromDbDs.execute(
          'CREATE TABLE "legacy_widgets" ("id" INTEGER PRIMARY KEY, "qty" INTEGER NOT NULL DEFAULT 5, "weight" REAL NOT NULL DEFAULT 1.5)'
        );
        await fromDbDs.execute(
          'CREATE TABLE "kept_items" ("id" INTEGER PRIMARY KEY, "name" TEXT NOT NULL, "score" INTEGER NOT NULL DEFAULT 10)'
        );

        const KeptItemV2 = defineEntity({
          name: 'KeptItem',
          table: 'kept_items',
          columns: {
            id: col.int().primaryKey(),
            name: col.text().notNull(),
            // `score` column removed; `legacy_widgets` table removed
          },
        });

        const fromDbGen = await generateMigration({
          name: 'drop_legacy',
          dataSource: fromDbDs,
          entities: [KeptItemV2],
          fromDb: true,
          format: 'mjs',
          timestamp: '20260501000003',
        });
        assert.equal(fromDbGen.hasChanges, true);
        assert.ok(
          fromDbGen.code.includes('"nativeType":"INTEGER"') && fromDbGen.code.includes('"nativeType":"REAL"'),
          `Expected --from-db down() to preserve INTEGER/REAL via nativeType (not TEXT!), got:\n${fromDbGen.code}`
        );
        assert.ok(
          fromDbGen.code.includes('"hasDefault":true'),
          `Expected --from-db down() to preserve introspected column defaults, got:\n${fromDbGen.code}`
        );

        // Execute generated up() then down() against live SQLite and verify types are restored (NOT TEXT!)
        const fromDbFile = path.join(tmpDir, 'drop_legacy.mjs');
        await fs.writeFile(fromDbFile, fromDbGen.code, 'utf8');
        const fromDbMod = (await import(pathToFileURL(fromDbFile).href)).default;
        const runner = new MigrationRunner(fromDbDs, [fromDbMod]);
        await runner.up();
        await runner.down({ steps: 1 });
        const restoredSnap = await introspectDatabase(fromDbDs.driver);
        assert.equal(restoredSnap.tables.legacy_widgets?.columns.qty?.sqlType, 'INTEGER');
        assert.equal(restoredSnap.tables.legacy_widgets?.columns.weight?.sqlType, 'REAL');
        assert.equal(restoredSnap.tables.kept_items?.columns.score?.sqlType, 'INTEGER');
      } finally {
        await fromDbDs.destroy();
      }

      // 4. [M-11] Part 4: @JoinTable({ schema }) collected into extraSchemas + SQLite attached DB introspection
      const TagEnt = defineEntity({
        name: 'M11Tag',
        table: 'm11_tags',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          label: col.varchar(32).notNull(),
        },
      });
      const PostEnt = defineEntity({
        name: 'M11Post',
        table: 'm11_posts',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          title: col.varchar(64).notNull(),
        },
        relations: (r) => ({
          tags: r.manyToMany(() => TagEnt, {
            joinTable: { name: 'm11_post_tags', schema: 'analytics' },
          }),
        }),
      });

      // 4a. SQLite attached database: synchronize() creates analytics.m11_post_tags, 2nd synchronize() & fromDb are no-ops
      const attachedDs = new DataSource({
        type: 'sqlite',
        database: ':memory:',
        entities: [TagEnt, PostEnt],
      });
      await attachedDs.initialize();
      try {
        await attachedDs.execute(`ATTACH DATABASE ':memory:' AS "analytics"`);
        const sync1 = await attachedDs.synchronize();
        assert.ok(sync1.executedStatements >= 3);

        const snap = await introspectDatabase(attachedDs.driver, { schemas: ['analytics'] });
        assert.equal(snap.defaultSchema, 'main');
        assert.ok(snap.tables['analytics.m11_post_tags'], 'SQLite introspectDatabase must introspect attached analytics schema');
        assert.equal(snap.tables['analytics.m11_post_tags'].schema, 'analytics');

        const sync2 = await attachedDs.synchronize();
        assert.equal(sync2.diff.hasChanges, false, `Expected 2nd synchronize() with @JoinTable({ schema }) to be no-op, got: ${JSON.stringify(sync2.diff)}`);
        assert.equal(sync2.executedStatements, 0);

        const noopGen = await generateMigration({
          name: 'attached_noop',
          dataSource: attachedDs,
          entities: [TagEnt, PostEnt],
          fromDb: true,
          format: 'mjs',
          timestamp: '20260501000004',
        });
        assert.equal(noopGen.hasChanges, false, `Expected fromDb generateMigration with @JoinTable({ schema }) to be no-op, got: ${JSON.stringify(noopGen.diff)}`);
      } finally {
        await attachedDs.destroy();
      }

      // 4b. Postgres fromDb collects joinTable.schema ('analytics') even when entities have schema: null
      const queriedPgSchemas = [];
      const pgJtDs = new DataSource({
        type: 'custom',
        driver: adaptPgPool({
          async query(text, params) {
            if (text.includes('current_schema()') && !text.includes('information_schema')) {
              return { rows: [{ schema: 'public' }], rowCount: 1 };
            }
            if (text.includes('information_schema.tables')) {
              queriedPgSchemas.push(params?.[0] ?? null);
              return { rows: [], rowCount: 0 };
            }
            return { rows: [], rowCount: 0 };
          },
        }),
        entities: [TagEnt, PostEnt],
      });
      await generateMigration({
        name: 'pg_jt_schemas',
        dataSource: pgJtDs,
        entities: [TagEnt, PostEnt],
        fromDb: true,
        format: 'mjs',
        timestamp: '20260501000005',
      });
      assert.ok(
        queriedPgSchemas.includes('analytics'),
        `Expected generateMigration({ fromDb: true }) to pass joinTable.schema "analytics" to introspectDatabase, got: ${JSON.stringify(queriedPgSchemas)}`
      );

      // 5. [L-4] packages/orm/index.d.ts SchemaSnapshot declares defaultSchema?: string
      const ormDts = await fs.readFile(new URL('../../packages/orm/index.d.ts', import.meta.url), 'utf8');
      const snapMatch = ormDts.match(/export interface SchemaSnapshot\s*\{([\s\S]*?)\}/);
      assert.ok(snapMatch, 'Expected SchemaSnapshot interface in packages/orm/index.d.ts');
      assert.match(snapMatch[1], /\bdefaultSchema\?:\s*string\b/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('[M-6] generateMigration({ fromDb: true }) emits valid down(schema) with restored FKs and un-double-quoted SQL defaults', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nulweld-m6-'));
    const ds = new DataSource({ type: 'sqlite', database: ':memory:' });
    await ds.initialize();
    try {
      // Create parent + child tables directly in live SQLite with FK + string, quote-escaped, int, real, and expression defaults
      await ds.execute('CREATE TABLE "m6_parents" ("id" INTEGER PRIMARY KEY, "name" TEXT NOT NULL)');
      await ds.execute(`
        CREATE TABLE "m6_children" (
          "id" INTEGER PRIMARY KEY,
          "parent_id" INTEGER NOT NULL REFERENCES "m6_parents" ("id") ON DELETE CASCADE ON UPDATE RESTRICT,
          "status" TEXT NOT NULL DEFAULT 'active',
          "note" TEXT NOT NULL DEFAULT 'it''s fine',
          "qty" INTEGER NOT NULL DEFAULT 42,
          "ratio" REAL NOT NULL DEFAULT 1.5,
          "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          "touched_at" TEXT DEFAULT CURRENT_TIMESTAMP
        )
      `);

      const M6Parent = defineEntity({
        name: 'M6Parent',
        table: 'm6_parents',
        columns: {
          id: col.int().primaryKey(),
          name: col.text().notNull(),
        },
      });

      // Diff live DB against [M6Parent] only -> up() drops m6_children, down() must recreate it faithfully!
      const gen = await generateMigration({
        name: 'drop_m6_children',
        dataSource: ds,
        entities: [M6Parent],
        fromDb: true,
        format: 'mjs',
        timestamp: '20260601000001',
      });
      assert.equal(gen.hasChanges, true);
      assert.ok(
        gen.code.includes('t.foreignKey("parent_id", "m6_parents", "id", {"onDelete":"CASCADE","onUpdate":"RESTRICT"})'),
        `Expected down(schema) to emit t.foreignKey(...) for introspected FK, got:\n${gen.code}`
      );
      assert.ok(
        gen.code.includes('"defaultValue":"active"') &&
          gen.code.includes('"defaultValue":"it\'s fine"') &&
          gen.code.includes('"defaultValue":42') &&
          gen.code.includes('"defaultValue":1.5') &&
          gen.code.includes(`"defaultRaw":"strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"`) &&
          gen.code.includes('"defaultRaw":"CURRENT_TIMESTAMP"'),
        `Expected introspected defaults to avoid double-quoting, got:\n${gen.code}`
      );

      // Execute generated up() then down() against live SQLite!
      const migFile = path.join(tmpDir, 'drop_m6_children.mjs');
      await fs.writeFile(migFile, gen.code, 'utf8');
      const migMod = (await import(pathToFileURL(migFile).href)).default;
      const runner = new MigrationRunner(ds, [migMod]);
      await runner.up();
      assert.equal((await introspectDatabase(ds.driver)).tables.m6_children, undefined);

      await runner.down({ steps: 1 });

      // Verify restored table defaults actually evaluate properly on INSERT (no '''active''', no '42', no literal 'strftime(...)')
      await ds.execute('INSERT INTO "m6_parents" ("id", "name") VALUES (1, \'Root\')');
      await ds.execute('INSERT INTO "m6_children" ("id", "parent_id") VALUES (10, 1)');
      const rows = (await ds.query('SELECT * FROM "m6_children" WHERE "id" = 10')).rows;
      assert.equal(rows.length, 1);
      assert.equal(rows[0].status, 'active');
      assert.equal(rows[0].note, "it's fine");
      assert.equal(rows[0].qty, 42);
      assert.equal(rows[0].ratio, 1.5);
      assert.match(String(rows[0].created_at), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z$/);
      assert.match(String(rows[0].touched_at), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

      // Verify restored FK constraint is active (rejects dangling parent_id and cascades DELETE)
      await assert.rejects(
        () => ds.execute('INSERT INTO "m6_children" ("id", "parent_id") VALUES (11, 999)'),
        /FOREIGN KEY constraint failed/i
      );
      await ds.execute('DELETE FROM "m6_parents" WHERE "id" = 1');
      assert.equal((await ds.query('SELECT * FROM "m6_children"')).rows.length, 0);

      // Verify Postgres introspected defaults (`'active'::character varying`, `now()`, `true`) & FKs emit valid Postgres DDL
      const pgSnap = await introspectDatabase(
        adaptPgPool({
          async query(text) {
            if (text.includes('information_schema.tables')) return { rows: [{ name: 'pg_old' }], rowCount: 1 };
            if (text.includes('information_schema.columns')) {
              return {
                rows: [
                  { column_name: 'id', data_type: 'integer', is_nullable: 'NO', column_default: "nextval('pg_old_id_seq'::regclass)" },
                  { column_name: 'status', data_type: 'character varying', is_nullable: 'NO', column_default: "'active'::character varying" },
                  { column_name: 'enabled', data_type: 'boolean', is_nullable: 'NO', column_default: 'true' },
                  { column_name: 'created_at', data_type: 'timestamp with time zone', is_nullable: 'NO', column_default: 'now()' },
                ],
                rowCount: 4,
              };
            }
            if (text.includes("constraint_type = 'PRIMARY KEY'")) return { rows: [{ column_name: 'id' }], rowCount: 1 };
            if (text.includes("c.contype = 'f'")) {
              return {
                rows: [{ column_name: 'id', ref_schema: 'public', ref_table: 'orgs', ref_column: 'id', on_delete: 'CASCADE', on_update: 'NO ACTION' }],
                rowCount: 1,
              };
            }
            return { rows: [], rowCount: 0 };
          },
        })
      );
      const pgGen = await generateMigration({
        name: 'drop_pg_old',
        entities: [],
        dialect: new PostgresDialect(),
        previousSnapshot: pgSnap,
        format: 'mjs',
        timestamp: '20260601000002',
      });
      const pgFile = path.join(tmpDir, 'drop_pg_old.mjs');
      await fs.writeFile(pgFile, pgGen.code, 'utf8');
      const pgMod = (await import(pathToFileURL(pgFile).href)).default;
      const pgSb = new SchemaBuilder(new PostgresDialect());
      await pgMod.down(pgSb);
      const pgSql = pgSb.toSql()[0].sql;
      assert.ok(pgSql.includes("DEFAULT nextval('pg_old_id_seq'::regclass)"), `Unexpected PG seq default: ${pgSql}`);
      assert.ok(pgSql.includes("DEFAULT 'active'"), `Unexpected PG varchar default: ${pgSql}`);
      assert.ok(!pgSql.includes("'''active'''"), `PG varchar default must not be double-quoted: ${pgSql}`);
      assert.ok(pgSql.includes('DEFAULT TRUE'), `Unexpected PG bool default: ${pgSql}`);
      assert.ok(pgSql.includes('DEFAULT now()'), `Unexpected PG now() default: ${pgSql}`);
      assert.ok(pgSql.includes('FOREIGN KEY ("id") REFERENCES "public"."orgs" ("id") ON DELETE CASCADE'), `Missing PG FK: ${pgSql}`);
    } finally {
      await ds.destroy();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('Gap #26 [L-6]: diffSnapshots treats JSON-persisted string and legacy numeric bigint defaults as equal to native BigInt defaults', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nulweld-orm-bigint-snap-'));
    try {
      const WalletEntity = defineEntity({
        name: 'Wallet',
        table: 'wallets',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          balance: col.bigint().notNull().default(0n),
          revision: col.bigint().notNull().default(-1n),
          highWatermark: col.bigint().notNull().default(9007199254740993n),
          unsignedCap: { kind: 'int', nullable: false, nativeType: 'BIGINT UNSIGNED', hasDefault: true, defaultValue: 9007199254740993n },
        },
      });

      const dialect = new MysqlDialect();
      const snapshotPath = path.join(tmpDir, '.nulweld-orm-snapshot.json');

      // 1. First generateMigration writes `.nulweld-orm-snapshot.json` AND writes the migration file to outputDir
      const first = await generateMigration({
        name: 'init_wallets',
        entities: [WalletEntity],
        dialect,
        outputDir: tmpDir,
        snapshotPath,
        format: 'mjs',
        timestamp: '20261229000001',
      });
      assert.equal(first.hasChanges, true);
      assert.notEqual(first.filePath, null, 'First generateMigration must write a migration file to outputDir');
      await fs.access(first.filePath);

      // Confirm snapshot persisted decimal strings for bigint defaults
      const persisted = JSON.parse(await fs.readFile(snapshotPath, 'utf8'));
      assert.equal(persisted.tables.wallets.columns.balance.defaultValue, '0');
      assert.equal(persisted.tables.wallets.columns.revision.defaultValue, '-1');
      assert.equal(persisted.tables.wallets.columns.high_watermark.defaultValue, '9007199254740993');
      assert.equal(persisted.tables.wallets.columns.unsigned_cap.defaultValue, '9007199254740993');

      // 2. Immediate second generateMigration against persisted JSON snapshot MUST report zero drift and write no file
      const second = await generateMigration({
        name: 'noop_wallets',
        entities: [WalletEntity],
        dialect,
        outputDir: tmpDir,
        snapshotPath,
        format: 'mjs',
        timestamp: '20261229000002',
      });
      assert.equal(second.hasChanges, false, 'Re-diffing persisted BigInt defaults must report hasChanges: false');
      assert.equal(second.filePath, null, 'No-op generateMigration must not emit a migration file');
      assert.deepEqual(second.diff.columnsToAlter, []);

      // 3. Legacy snapshots that stored numeric defaults (`0`, `-1`) must also match `0n` / `-1n` with zero drift
      const legacySnapshot = structuredClone(persisted);
      legacySnapshot.tables.wallets.columns.balance.defaultValue = 0;
      legacySnapshot.tables.wallets.columns.revision.defaultValue = -1;
      const desiredSnapshot = buildSnapshotFromEntities([WalletEntity], dialect);
      const legacyDiff = diffSnapshots(legacySnapshot, desiredSnapshot);
      assert.equal(legacyDiff.hasChanges, false, 'Legacy numeric bigint defaults must match native BigInt defaults');
      assert.deepEqual(legacyDiff.columnsToAlter, []);

      // 4. Genuine default change (`0n` -> `10n`) MUST still be detected as a `default` alteration
      const ChangedWalletEntity = defineEntity({
        name: 'Wallet',
        table: 'wallets',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          balance: col.bigint().notNull().default(10n),
          revision: col.bigint().notNull().default(-1n),
          highWatermark: col.bigint().notNull().default(9007199254740993n),
          unsignedCap: { kind: 'int', nullable: false, nativeType: 'BIGINT UNSIGNED', hasDefault: true, defaultValue: 9007199254740993n },
        },
      });
      const changedDiff = diffSnapshots(persisted, buildSnapshotFromEntities([ChangedWalletEntity], dialect));
      assert.equal(changedDiff.hasChanges, true);
      assert.equal(changedDiff.columnsToAlter.length, 1);
      assert.equal(changedDiff.columnsToAlter[0].columnName, 'balance');
      assert.deepEqual(changedDiff.columnsToAlter[0].changes, ['default']);

      // 5. Dropping a column (`columnsToDrop` -> buildSerializableColumnConfig) restores `BigInt` literals in down()
      const ShrunkWalletEntity = defineEntity({
        name: 'Wallet',
        table: 'wallets',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          balance: col.bigint().notNull().default(0n),
        },
      });
      const dropColGen = await generateMigration({
        name: 'drop_wallet_cols',
        entities: [ShrunkWalletEntity],
        dialect,
        outputDir: tmpDir,
        previousSnapshot: persisted,
        format: 'mjs',
        timestamp: '20261229000003',
      });
      assert.notEqual(dropColGen.filePath, null);
      assert.ok(
        dropColGen.code.includes('"defaultValue":-1n') &&
          dropColGen.code.includes('"defaultValue":9007199254740993n'),
        `Expected addColumn down() to emit native BigInt literals, got:\n${dropColGen.code}`
      );
      const dropColMod = (await import(pathToFileURL(dropColGen.filePath).href)).default;
      const dropColSb = new SchemaBuilder(dialect);
      await dropColMod.down(dropColSb);
      const dropColSql = dropColSb.toSql().map((s) => s.sql).join('\n');
      assert.ok(dropColSql.includes('`revision` BIGINT NOT NULL DEFAULT -1'), `Unexpected revision DDL: ${dropColSql}`);
      assert.ok(
        dropColSql.includes('`high_watermark` BIGINT NOT NULL DEFAULT 9007199254740993'),
        `Unexpected high_watermark DDL: ${dropColSql}`
      );
      assert.ok(
        dropColSql.includes('`unsigned_cap` BIGINT UNSIGNED NOT NULL DEFAULT 9007199254740993'),
        `Unexpected unsigned_cap DDL: ${dropColSql}`
      );

      // 6. Dropping the table from a JSON-persisted snapshot emits `0n` / `-1n` / `9007199254740993n` in `down()` AND executes cleanly
      const dropGen = await generateMigration({
        name: 'drop_wallets',
        entities: [],
        dialect,
        outputDir: tmpDir,
        previousSnapshot: persisted,
        format: 'mjs',
        timestamp: '20261229000004',
      });
      assert.notEqual(dropGen.filePath, null);
      assert.ok(dropGen.code.includes('.default(0n)'), `Expected .default(0n) in down(), got:\n${dropGen.code}`);
      assert.ok(dropGen.code.includes('.default(-1n)'), `Expected .default(-1n) in down(), got:\n${dropGen.code}`);
      assert.ok(
        dropGen.code.includes('.default(9007199254740993n)'),
        `Expected .default(9007199254740993n) in down(), got:\n${dropGen.code}`
      );
      assert.ok(
        dropGen.code.includes('"nativeType":"BIGINT UNSIGNED"') &&
          dropGen.code.includes('"defaultValue":9007199254740993n'),
        `Expected t.column down() with nativeType BIGINT UNSIGNED to emit 9007199254740993n, got:\n${dropGen.code}`
      );
      assert.equal(dropGen.code.includes('.default("0")'), false, 'down() must not quote bigint defaults as strings');

      // Import & execute generated migrations on both MySQL SchemaBuilder and live SQLite MigrationRunner
      const firstMod = (await import(pathToFileURL(first.filePath).href)).default;
      const dropMod = (await import(pathToFileURL(dropGen.filePath).href)).default;

      const myUpSb = new SchemaBuilder(dialect);
      await firstMod.up(myUpSb);
      const myUpSql = myUpSb.toSql().map((s) => s.sql).join('\n');
      assert.ok(myUpSql.includes('`balance` BIGINT NOT NULL DEFAULT 0'), myUpSql);
      assert.ok(myUpSql.includes('`revision` BIGINT NOT NULL DEFAULT -1'), myUpSql);
      assert.ok(myUpSql.includes('`high_watermark` BIGINT NOT NULL DEFAULT 9007199254740993'), myUpSql);
      assert.ok(myUpSql.includes('`unsigned_cap` BIGINT UNSIGNED NOT NULL DEFAULT 9007199254740993'), myUpSql);

      const myDownSb = new SchemaBuilder(dialect);
      await dropMod.down(myDownSb);
      const myDownSql = myDownSb.toSql().map((s) => s.sql).join('\n');
      assert.ok(myDownSql.includes('`balance` BIGINT NOT NULL DEFAULT 0'), myDownSql);
      assert.ok(myDownSql.includes('`revision` BIGINT NOT NULL DEFAULT -1'), myDownSql);
      assert.ok(myDownSql.includes('`high_watermark` BIGINT NOT NULL DEFAULT 9007199254740993'), myDownSql);
      assert.ok(myDownSql.includes('`unsigned_cap` BIGINT UNSIGNED NOT NULL DEFAULT 9007199254740993'), myDownSql);

      // Execute against live SQLite via MigrationRunner
      const sqliteDs = new DataSource({ type: 'sqlite', database: ':memory:' });
      await sqliteDs.initialize();
      try {
        const runner = new MigrationRunner(sqliteDs, [firstMod, dropMod]);
        await runner.up();
        await runner.down({ steps: 1 });
        await sqliteDs.execute('INSERT INTO "wallets" ("id") VALUES (1)');
        const rows = (await sqliteDs.query('SELECT * FROM "wallets" WHERE "id" = 1')).rows;
        assert.equal(rows.length, 1);
        assert.equal(Number(rows[0].balance), 0);
        assert.equal(Number(rows[0].revision), -1);
      } finally {
        await sqliteDs.destroy();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('[H-3] Date defaults avoid JSON-snapshot drift across all 3 dialects and emit valid MySQL down() DDL for dropTable/dropColumn', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nulweld-orm-h3-date-'));
    try {
      const dt = new Date('2026-06-15T14:30:45.123Z');
      const ScheduleEntity = defineEntity({
        name: 'H3Schedule',
        table: 'h3_schedules',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          startsOn: col.date().notNull().default(dt),
          occurredAt: col.datetime().notNull().default(dt),
          loggedAt: col.timestamp().notNull().default(dt),
          customDt: {
            kind: 'text',
            nullable: false,
            nativeType: 'DATETIME(3)',
            hasDefault: true,
            defaultValue: dt,
          },
          isoText: col.varchar(64).notNull().default('2026-06-15T14:30:45.123Z'),
        },
      });

      // 1. Verify zero false-positive drift after JSON snapshot persistence across SQLite, Postgres, and MySQL
      for (const dialect of [new SqliteDialect(), new PostgresDialect(), new MysqlDialect()]) {
        const snapPath = path.join(tmpDir, `.snap-${dialect.name}.json`);
        const first = await generateMigration({
          name: `init_${dialect.name}`,
          entities: [ScheduleEntity],
          dialect,
          outputDir: path.join(tmpDir, dialect.name),
          snapshotPath: snapPath,
          format: 'mjs',
          timestamp: '20261229100001',
        });
        assert.equal(first.hasChanges, true);
        assert.notEqual(first.filePath, null);

        const second = await generateMigration({
          name: `noop_${dialect.name}`,
          entities: [ScheduleEntity],
          dialect,
          outputDir: path.join(tmpDir, dialect.name),
          snapshotPath: snapPath,
          format: 'mjs',
          timestamp: '20261229100002',
        });
        assert.equal(
          second.hasChanges,
          false,
          `Re-diffing persisted Date defaults on ${dialect.name} must report hasChanges: false, got: ${JSON.stringify(second.diff)}`
        );
        assert.equal(second.filePath, null);
        assert.deepEqual(second.diff.columnsToAlter, []);
      }

      // 2. Genuine Date change IS detected; invalid rollover calendar string (`2026-02-31`) does NOT falsely match March 3
      const myDialect = new MysqlDialect();
      const mySnap = JSON.parse(await fs.readFile(path.join(tmpDir, '.snap-mysql.json'), 'utf8'));
      assert.equal(mySnap.tables.h3_schedules.columns.starts_on.defaultValue, '2026-06-15T14:30:45.123Z');

      const UpdatedSchedule = defineEntity({
        name: 'H3Schedule',
        table: 'h3_schedules',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          startsOn: col.date().notNull().default(new Date('2026-07-01T00:00:00.000Z')),
          occurredAt: col.datetime().notNull().default(dt),
          loggedAt: col.timestamp().notNull().default(dt),
          customDt: {
            kind: 'text',
            nullable: false,
            nativeType: 'DATETIME(3)',
            hasDefault: true,
            defaultValue: dt,
          },
          isoText: col.varchar(64).notNull().default('2026-06-15T14:30:45.123Z'),
        },
      });
      const changedDiff = diffSnapshots(mySnap, buildSnapshotFromEntities([UpdatedSchedule], myDialect));
      assert.equal(changedDiff.hasChanges, true);
      assert.equal(changedDiff.columnsToAlter.length, 1);
      assert.equal(changedDiff.columnsToAlter[0].columnName, 'starts_on');
      assert.deepEqual(changedDiff.columnsToAlter[0].changes, ['default']);

      const rolloverSnap = structuredClone(mySnap);
      rolloverSnap.tables.h3_schedules.columns.starts_on.defaultValue = '2026-02-31T00:00:00.000Z';
      const March3Schedule = defineEntity({
        name: 'H3Schedule',
        table: 'h3_schedules',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          startsOn: col.date().notNull().default(new Date('2026-03-03T00:00:00.000Z')),
          occurredAt: col.datetime().notNull().default(dt),
          loggedAt: col.timestamp().notNull().default(dt),
          customDt: {
            kind: 'text',
            nullable: false,
            nativeType: 'DATETIME(3)',
            hasDefault: true,
            defaultValue: dt,
          },
          isoText: col.varchar(64).notNull().default('2026-06-15T14:30:45.123Z'),
        },
      });
      const rolloverDiff = diffSnapshots(rolloverSnap, buildSnapshotFromEntities([March3Schedule], myDialect));
      assert.equal(rolloverDiff.hasChanges, true, 'Invalid calendar date 2026-02-31 must not roll over to match 2026-03-03');
      assert.equal(rolloverDiff.columnsToAlter[0].columnName, 'starts_on');

      // 3. MySQL dropTable down() restores `new Date(...)` for date/datetime/timestamp/nativeType columns (NOT varchar) and compiles valid MySQL DDL
      const dropTblGen = await generateMigration({
        name: 'drop_h3_schedules',
        entities: [],
        dialect: myDialect,
        outputDir: tmpDir,
        previousSnapshot: mySnap,
        format: 'mjs',
        timestamp: '20261229100003',
      });
      assert.notEqual(dropTblGen.filePath, null);
      assert.ok(
        dropTblGen.code.includes('t.date("starts_on").notNull().default(new Date("2026-06-15T14:30:45.123Z"))'),
        `Expected Date literal on starts_on, got:\n${dropTblGen.code}`
      );
      assert.ok(
        dropTblGen.code.includes('t.datetime("occurred_at").notNull().default(new Date("2026-06-15T14:30:45.123Z"))'),
        `Expected Date literal on occurred_at, got:\n${dropTblGen.code}`
      );
      assert.ok(
        dropTblGen.code.includes('"defaultValue":new Date("2026-06-15T14:30:45.123Z")'),
        `Expected Date literal on custom_dt t.column, got:\n${dropTblGen.code}`
      );
      assert.ok(
        dropTblGen.code.includes('t.varchar("iso_text", 64).notNull().default("2026-06-15T14:30:45.123Z")'),
        `Varchar column must keep string default, got:\n${dropTblGen.code}`
      );

      const dropTblMod = (await import(pathToFileURL(dropTblGen.filePath).href)).default;
      const dropTblSb = new SchemaBuilder(myDialect);
      await dropTblMod.down(dropTblSb);
      const dropTblSql = dropTblSb.toSql().map((s) => s.sql).join('\n');
      assert.ok(dropTblSql.includes("`starts_on` DATE NOT NULL DEFAULT '2026-06-15'"), dropTblSql);
      assert.ok(dropTblSql.includes("`occurred_at` DATETIME(3) NOT NULL DEFAULT '2026-06-15 14:30:45.123'"), dropTblSql);
      assert.ok(dropTblSql.includes("`logged_at` DATETIME(3) NOT NULL DEFAULT '2026-06-15 14:30:45.123'"), dropTblSql);
      assert.ok(dropTblSql.includes("`custom_dt` DATETIME(3) NOT NULL DEFAULT '2026-06-15 14:30:45.123'"), dropTblSql);
      assert.ok(dropTblSql.includes("`iso_text` VARCHAR(64) NOT NULL DEFAULT '2026-06-15T14:30:45.123Z'"), dropTblSql);

      // 4. MySQL dropColumn down() (`schema.addColumn`) restores `new Date(...)` and compiles valid MySQL DDL
      const ReducedSchedule = defineEntity({
        name: 'H3Schedule',
        table: 'h3_schedules',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          isoText: col.varchar(64).notNull().default('2026-06-15T14:30:45.123Z'),
        },
      });
      const dropColsGen = await generateMigration({
        name: 'drop_h3_date_cols',
        entities: [ReducedSchedule],
        dialect: myDialect,
        outputDir: tmpDir,
        previousSnapshot: mySnap,
        format: 'mjs',
        timestamp: '20261229100004',
      });
      assert.notEqual(dropColsGen.filePath, null);
      const dropColsMod = (await import(pathToFileURL(dropColsGen.filePath).href)).default;
      const dropColsSb = new SchemaBuilder(myDialect);
      await dropColsMod.down(dropColsSb);
      const dropColsSql = dropColsSb.toSql().map((s) => s.sql).join('\n');
      assert.ok(
        dropColsSql.includes("ALTER TABLE `h3_schedules` ADD COLUMN `starts_on` DATE NOT NULL DEFAULT '2026-06-15'"),
        dropColsSql
      );
      assert.ok(
        dropColsSql.includes(
          "ALTER TABLE `h3_schedules` ADD COLUMN `occurred_at` DATETIME(3) NOT NULL DEFAULT '2026-06-15 14:30:45.123'"
        ),
        dropColsSql
      );
      assert.ok(
        dropColsSql.includes(
          "ALTER TABLE `h3_schedules` ADD COLUMN `logged_at` DATETIME(3) NOT NULL DEFAULT '2026-06-15 14:30:45.123'"
        ),
        dropColsSql
      );
      assert.ok(
        dropColsSql.includes(
          "ALTER TABLE `h3_schedules` ADD COLUMN `custom_dt` DATETIME(3) NOT NULL DEFAULT '2026-06-15 14:30:45.123'"
        ),
        dropColsSql
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('[H-4] function defaults on NOT NULL columns never emit DEFAULT NULL in synchronizeSchema() or generateMigration()', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nulweld-orm-h4-fn-default-'));
    try {
      let seq = 0;
      const JobV1 = defineEntity({
        name: 'H4Job',
        table: 'h4_jobs',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          code: col.varchar(32).notNull().default(() => `JOB-${++seq}`),
          token: {
            kind: 'varchar',
            length: 32,
            nullable: false,
            nativeType: 'VARCHAR(32)',
            hasDefault: true,
            defaultValue: () => `TOK-${seq}`,
          },
          nullableNote: col.varchar(64).nullable().default(null),
        },
      });

      const myDialect = new MysqlDialect();
      const snap = buildSnapshotFromEntities([JobV1], myDialect);
      assert.equal(snap.tables.h4_jobs.columns.code.hasDefault, false);
      assert.equal(snap.tables.h4_jobs.columns.token.hasDefault, false);
      assert.equal(snap.tables.h4_jobs.columns.nullable_note.hasDefault, true);
      assert.equal(snap.tables.h4_jobs.columns.nullable_note.defaultValue, null);

      // 1. MySQL synchronizeSchema() must NEVER emit `NOT NULL DEFAULT NULL`
      const executedMySql = [];
      const myDs = new DataSource({
        type: 'custom',
        driver: adaptMysql2Pool({
          async execute(text) {
            executedMySql.push(text);
            return [[], []];
          },
        }),
        entities: [JobV1],
      });
      await synchronizeSchema(myDs);
      const createSql = executedMySql.find((s) => s.startsWith('CREATE TABLE'));
      assert.ok(createSql, 'Expected CREATE TABLE DDL from MySQL synchronizeSchema');
      assert.equal(createSql.includes('NOT NULL DEFAULT NULL'), false, `Invalid DDL emitted: ${createSql}`);
      assert.ok(createSql.includes('`code` VARCHAR(32) NOT NULL'), createSql);
      assert.ok(createSql.includes('`token` VARCHAR(32) NOT NULL'), createSql);
      assert.ok(createSql.includes('`nullable_note` VARCHAR(64) DEFAULT NULL'), createSql);

      // 2. Live SQLite synchronize() + Repository.save() still runs JS function defaults while DDL omits DEFAULT NULL
      const sqliteDs = new DataSource({
        type: 'sqlite',
        database: ':memory:',
        entities: [JobV1],
        synchronize: true,
      });
      await sqliteDs.initialize();
      try {
        const pragmaRows = (await sqliteDs.query('PRAGMA table_info("h4_jobs")')).rows;
        const codeInfo = pragmaRows.find((r) => r.name === 'code');
        const tokenInfo = pragmaRows.find((r) => r.name === 'token');
        assert.equal(codeInfo?.dflt_value, null, 'SQLite NOT NULL function-default column must have no SQL default');
        assert.equal(tokenInfo?.dflt_value, null, 'SQLite NOT NULL nativeType function-default column must have no SQL default');

        const repo = sqliteDs.getRepository(JobV1);
        const saved = await repo.save({});
        assert.equal(saved.code, 'JOB-1');
        assert.equal(saved.token, 'TOK-1');
        assert.equal(saved.nullableNote, null);
      } finally {
        await sqliteDs.destroy();
      }

      // 3. generateMigration() createTable (`t.column`) AND addColumn must NOT emit `NOT NULL DEFAULT NULL`
      const initGen = await generateMigration({
        name: 'init_h4_jobs',
        entities: [JobV1],
        dialect: myDialect,
        outputDir: tmpDir,
        format: 'mjs',
        timestamp: '20261229110001',
      });
      const initMod = (await import(pathToFileURL(initGen.filePath).href)).default;
      const initSb = new SchemaBuilder(myDialect);
      await initMod.up(initSb);
      const initSql = initSb.toSql().map((s) => s.sql).join('\n');
      assert.equal(initSql.includes('NOT NULL DEFAULT NULL'), false, `Generated createTable emitted invalid DDL: ${initSql}`);
      assert.ok(initSql.includes('`token` VARCHAR(32) NOT NULL'), initSql);

      const JobV2 = defineEntity({
        name: 'H4Job',
        table: 'h4_jobs',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          code: col.varchar(32).notNull().default(() => `JOB-${++seq}`),
          token: {
            kind: 'varchar',
            length: 32,
            nullable: false,
            nativeType: 'VARCHAR(32)',
            hasDefault: true,
            defaultValue: () => `TOK-${seq}`,
          },
          nullableNote: col.varchar(64).nullable().default(null),
          traceId: col.varchar(64).notNull().default(() => 'TRACE-1'),
        },
      });
      const addColGen = await generateMigration({
        name: 'add_trace_id',
        entities: [JobV2],
        dialect: myDialect,
        outputDir: tmpDir,
        previousSnapshot: snap,
        format: 'mjs',
        timestamp: '20261229110002',
      });
      const addColMod = (await import(pathToFileURL(addColGen.filePath).href)).default;
      const addColSb = new SchemaBuilder(myDialect);
      await addColMod.up(addColSb);
      const addColSql = addColSb.toSql().map((s) => s.sql).join('\n');
      assert.equal(addColSql.includes('NOT NULL DEFAULT NULL'), false, `Generated addColumn emitted invalid DDL: ${addColSql}`);
      assert.ok(addColSql.includes('ALTER TABLE `h4_jobs` ADD COLUMN `trace_id` VARCHAR(64) NOT NULL'), addColSql);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('[M-8][L-5] supports BIGINT nativeType + signed decimal string defaults cleanly and rejects NaN/Infinity in codegen', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nulweld-orm-m8-l5-'));
    try {
      const myDialect = new MysqlDialect();

      // 1. [M-8] nativeType: 'BIGINT UNSIGNED' + leading '+' string default compare equal to native BigInt with zero drift
      const CounterEntity = defineEntity({
        name: 'M8Counter',
        table: 'm8_counters',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          plusSigned: col.bigint().notNull().default(5n),
          unsignedBig: {
            kind: 'int',
            nullable: false,
            nativeType: 'BIGINT UNSIGNED',
            hasDefault: true,
            defaultValue: 9007199254740993n,
          },
        },
      });
      const desiredSnap = buildSnapshotFromEntities([CounterEntity], myDialect);
      const persistedSnap = JSON.parse(
        JSON.stringify(desiredSnap, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))
      );
      // Simulate leading '+' sign string on persisted snapshot
      persistedSnap.tables.m8_counters.columns.plus_signed.defaultValue = '+5';
      persistedSnap.tables.m8_counters.columns.unsigned_big.defaultValue = '+9007199254740993';

      const diff = diffSnapshots(persistedSnap, desiredSnap);
      assert.equal(diff.hasChanges, false, `Expected zero drift for +5 and nativeType BIGINT UNSIGNED, got: ${JSON.stringify(diff)}`);

      const dropGen = await generateMigration({
        name: 'drop_m8_counters',
        entities: [],
        dialect: myDialect,
        outputDir: tmpDir,
        previousSnapshot: persistedSnap,
        format: 'mjs',
        timestamp: '20261229120001',
      });
      assert.ok(dropGen.code.includes('.default(5n)'), `Expected .default(5n) for '+5', got:\n${dropGen.code}`);
      assert.ok(
        dropGen.code.includes('"defaultValue":9007199254740993n'),
        `Expected 9007199254740993n for nativeType BIGINT UNSIGNED, got:\n${dropGen.code}`
      );
      const dropMod = (await import(pathToFileURL(dropGen.filePath).href)).default;
      const dropSb = new SchemaBuilder(myDialect);
      await dropMod.down(dropSb);
      const dropSql = dropSb.toSql().map((s) => s.sql).join('\n');
      assert.ok(dropSql.includes('`plus_signed` BIGINT NOT NULL DEFAULT 5'), dropSql);
      assert.ok(dropSql.includes('`unsigned_big` BIGINT UNSIGNED NOT NULL DEFAULT 9007199254740993'), dropSql);

      // 2. [L-5] formatDefaultClause emits unquoted numeric DEFAULT for decimal string defaults on bigint columns (not varchar!)
      const bigStrDdl = buildColumnDdl(
        { ...col.bigint().notNull().default('9007199254740993').toConfig(), columnName: 'big_str' },
        myDialect
      );
      assert.equal(bigStrDdl, '`big_str` BIGINT NOT NULL DEFAULT 9007199254740993');

      const plusStrDdl = buildColumnDdl(
        {
          columnName: 'unsigned_str',
          kind: 'int',
          nativeType: 'BIGINT UNSIGNED',
          nullable: false,
          hasDefault: true,
          defaultValue: '+42',
        },
        myDialect
      );
      assert.equal(plusStrDdl, '`unsigned_str` BIGINT UNSIGNED NOT NULL DEFAULT 42');

      const varcharNumDdl = buildColumnDdl(
        { ...col.varchar(32).notNull().default('9007199254740993').toConfig(), columnName: 'code_str' },
        myDialect
      );
      assert.equal(varcharNumDdl, "`code_str` VARCHAR(32) NOT NULL DEFAULT '9007199254740993'");

      // 3. [L-5] serializeJsLiteral throws RangeError on NaN / Infinity / -Infinity instead of emitting null
      for (const badVal of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const BadFloatEntity = defineEntity({
          name: 'BadFloat',
          table: 'bad_floats',
          columns: {
            id: col.int().primaryKey(),
            ratio: col.float().notNull().default(badVal),
          },
        });
        await assert.rejects(
          () =>
            generateMigration({
              name: 'bad_float_mig',
              entities: [BadFloatEntity],
              dialect: myDialect,
              format: 'mjs',
            }),
          RangeError
        );
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('[M-9][L-7] MySQL introspectDatabase selects extra, preserves exact BIGINT/DECIMAL defaults, wraps MySQL 8 expr defaults in parens, and .d.ts declares lockClause()', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nulweld-orm-m9-l7-'));
    try {
      let columnsSelectSql = '';
      const mySnap = await introspectDatabase(
        adaptMysql2Pool({
          async execute(text) {
            if (text.includes('information_schema.tables')) {
              return [[{ name: 'm9_items' }], []];
            }
            if (text.includes('information_schema.columns')) {
              columnsSelectSql = text;
              return [
                [
                  { COLUMN_NAME: 'id', COLUMN_TYPE: 'char(36)', IS_NULLABLE: 'NO', COLUMN_KEY: 'PRI', COLUMN_DEFAULT: 'uuid()', EXTRA: 'DEFAULT_GENERATED' },
                  { COLUMN_NAME: 'wrapped_id', COLUMN_TYPE: 'char(36)', IS_NULLABLE: 'NO', COLUMN_KEY: '', COLUMN_DEFAULT: '(uuid())', EXTRA: 'DEFAULT_GENERATED' },
                  { COLUMN_NAME: 'payload', COLUMN_TYPE: 'json', IS_NULLABLE: 'NO', COLUMN_KEY: '', COLUMN_DEFAULT: 'json_object()', EXTRA: 'DEFAULT_GENERATED' },
                  { COLUMN_NAME: 'big_pos', COLUMN_TYPE: 'bigint', IS_NULLABLE: 'NO', COLUMN_KEY: '', COLUMN_DEFAULT: '9007199254740993', EXTRA: '' },
                  { COLUMN_NAME: 'big_neg', COLUMN_TYPE: 'bigint', IS_NULLABLE: 'NO', COLUMN_KEY: '', COLUMN_DEFAULT: '-9007199254740993', EXTRA: '' },
                  { COLUMN_NAME: 'price', COLUMN_TYPE: 'decimal(10,2)', IS_NULLABLE: 'NO', COLUMN_KEY: '', COLUMN_DEFAULT: '0.00', EXTRA: '' },
                  { COLUMN_NAME: 'created_at', COLUMN_TYPE: 'datetime(3)', IS_NULLABLE: 'NO', COLUMN_KEY: '', COLUMN_DEFAULT: 'CURRENT_TIMESTAMP(3)', EXTRA: 'DEFAULT_GENERATED' },
                  { COLUMN_NAME: 'status', COLUMN_TYPE: 'varchar(32)', IS_NULLABLE: 'NO', COLUMN_KEY: '', COLUMN_DEFAULT: 'active', EXTRA: '' },
                ],
                [],
              ];
            }
            return [[], []];
          },
        })
      );

      // 1. introspectDatabase SQL MUST select `extra`
      assert.match(
        columnsSelectSql,
        /\bSELECT\b[^]*\bextra\b[^]*\bFROM information_schema\.columns\b/i,
        `MySQL introspectDatabase must select extra column, got: ${columnsSelectSql}`
      );

      const cols = mySnap.tables.m9_items.columns;
      assert.equal(cols.id.defaultRaw, 'uuid()');
      assert.equal(cols.wrapped_id.defaultRaw, '(uuid())');
      assert.equal(cols.payload.defaultRaw, 'json_object()');
      assert.equal(cols.big_pos.defaultRaw, '9007199254740993');
      assert.equal(cols.big_neg.defaultRaw, '-9007199254740993');
      assert.equal(cols.price.defaultRaw, '0.00');
      assert.equal(cols.created_at.defaultRaw, 'CURRENT_TIMESTAMP(3)');
      assert.equal(cols.status.defaultValue, 'active');
      assert.equal(cols.status.defaultRaw, undefined);

      // 2. Round-trip through generateMigration down() -> MySQL SchemaBuilder emits valid MySQL 8 DDL
      const myDialect = new MysqlDialect();
      const dropGen = await generateMigration({
        name: 'drop_m9_items',
        entities: [],
        dialect: myDialect,
        outputDir: tmpDir,
        previousSnapshot: mySnap,
        format: 'mjs',
        timestamp: '20261229130001',
      });
      const dropMod = (await import(pathToFileURL(dropGen.filePath).href)).default;
      const mySb = new SchemaBuilder(myDialect);
      await dropMod.down(mySb);
      const mySql = mySb.toSql()[0].sql;

      assert.ok(mySql.includes('`id` CHAR(36) PRIMARY KEY NOT NULL DEFAULT (uuid())'), mySql);
      assert.ok(mySql.includes('`wrapped_id` CHAR(36) NOT NULL DEFAULT (uuid())'), mySql);
      assert.equal(mySql.includes('DEFAULT ((uuid()))'), false, `Must not double-wrap already parenthesized expr: ${mySql}`);
      assert.ok(mySql.includes('`payload` JSON NOT NULL DEFAULT (json_object())'), mySql);
      assert.ok(mySql.includes('`big_pos` BIGINT NOT NULL DEFAULT 9007199254740993'), mySql);
      assert.ok(mySql.includes('`big_neg` BIGINT NOT NULL DEFAULT -9007199254740993'), mySql);
      assert.ok(mySql.includes('`price` DECIMAL(10,2) NOT NULL DEFAULT 0.00'), mySql);
      assert.ok(mySql.includes('`created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)'), mySql);
      assert.ok(mySql.includes("`status` VARCHAR(32) NOT NULL DEFAULT 'active'"), mySql);

      // 3. [L-7] packages/orm/index.d.ts declares lockClause on SqlDialect & all 3 concrete dialects
      const ormDts = await fs.readFile(new URL('../../packages/orm/index.d.ts', import.meta.url), 'utf8');
      const ifaceMatch = ormDts.match(/export interface SqlDialect\s*\{([\s\S]*?)\r?\n\}/);
      assert.ok(ifaceMatch, 'Expected SqlDialect interface in packages/orm/index.d.ts');
      assert.match(
        ifaceMatch[1],
        /lockClause\?\(mode:\s*'pessimistic_write'\s*\|\s*'pessimistic_read',\s*onLocked\?:\s*'skip_locked'\s*\|\s*'nowait'\):\s*string;/
      );
      for (const clsName of ['SqliteDialect', 'PostgresDialect', 'MysqlDialect']) {
        const clsMatch = ormDts.match(
          new RegExp(`export declare class ${clsName}\\s+implements\\s+SqlDialect\\s*\\{([\\s\\S]*?)\\r?\\n\\}`)
        );
        assert.ok(clsMatch, `Expected ${clsName} class in packages/orm/index.d.ts`);
        assert.match(
          clsMatch[1],
          /lockClause\(mode:\s*'pessimistic_write'\s*\|\s*'pessimistic_read',\s*onLocked\?:\s*'skip_locked'\s*\|\s*'nowait'\):\s*string;/
        );
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
