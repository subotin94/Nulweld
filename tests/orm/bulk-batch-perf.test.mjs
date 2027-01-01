import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  DataSource,
  defineEntity,
  col,
  index,
  manyToOne,
  ScopeError,
  subscribeOrmQueries,
  adaptPgPool,
  adaptMysql2Pool,
  Entity,
  PrimaryGeneratedColumn,
  Column,
} from '../../packages/orm/index.js';

describe('@nulweld/orm — Multi-Row Batched insert() & upsert()', () => {
  it('batches multi-row insert() into a single SQL statement on SQLite and chunks safely under SQLite param ceiling', async () => {
    const ItemEntity = defineEntity({
      name: 'BatchItem',
      table: 'batch_items',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        code: col.varchar(32).notNull().unique(),
        title: col.varchar(120).notNull(),
        price: col.int().default(100),
        tags: col.json().default([]),
        secret: col.text().notNull().select(false),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [ItemEntity],
      synchronize: true,
    });
    await ds.initialize();

    const insertSqlEvents = [];
    const unsub = subscribeOrmQueries((ev) => {
      if (ev.operation === 'insert') insertSqlEvents.push(ev);
    });

    try {
      const repo = ds.getRepository(ItemEntity);

      // Empty array short-circuits cleanly with 0 SQL statements
      assert.deepStrictEqual(await repo.insert([]), []);
      assert.equal(insertSqlEvents.length, 0);

      // 25 rows x 5 insert columns = 125 params -> MUST execute in 1 single multi-row SQL statement!
      const batch25 = Array.from({ length: 25 }, (_, i) => ({
        code: `C-${i + 1}`,
        title: `Item ${i + 1}`,
        secret: `sec-${i + 1}`,
      }));
      const res25 = await repo.insert(batch25);
      assert.equal(res25.length, 25);
      assert.equal(insertSqlEvents.length, 1, 'Expected 25-row insert to execute in 1 batched SQL statement');
      assert.equal(insertSqlEvents[0].params.length, 25 * 5);
      assert.deepStrictEqual(
        res25.map((r) => r.id),
        Array.from({ length: 25 }, (_, i) => i + 1)
      );
      // Hidden select(false) column never leaks; static default array is cloned per row
      assert.equal(res25[0].secret, undefined);
      assert.equal(res25[24].secret, undefined);
      res25[0].tags.push('mutated');
      assert.deepStrictEqual(res25[1].tags, [], 'Static default array must not be shared across batched rows');

      // 250 rows x 5 cols = 1250 params -> exceeds SQLite 900-param cap -> splits into 2 chunks (180 + 70)
      insertSqlEvents.length = 0;
      const batch250 = Array.from({ length: 250 }, (_, i) => ({
        code: `BIG-${i + 1}`,
        title: `Big ${i + 1}`,
        price: (i + 1) * 10,
        secret: `s-${i + 1}`,
      }));
      const res250 = await repo.insert(batch250);
      assert.equal(res250.length, 250);
      assert.equal(insertSqlEvents.length, 2, 'Expected 1250 params on SQLite to split into 2 safe chunks');
      assert.ok(insertSqlEvents.every((e) => e.params.length <= 900), 'Every SQLite chunk must stay <= 900 params');
      assert.equal(insertSqlEvents[0].params.length, 180 * 5);
      assert.equal(insertSqlEvents[1].params.length, 70 * 5);
      assert.equal(res250[0].code, 'BIG-1');
      assert.equal(res250[249].code, 'BIG-250');
      assert.equal(await repo.count(), 275);

      // SQL injection payloads inside batched values remain strictly parameterized
      const evilRows = [
        { code: "EVIL-1'); DROP TABLE batch_items; --", title: 'Safe 1', secret: 'x' },
        { code: "EVIL-2' OR '1'='1", title: 'Safe 2', secret: 'y' },
      ];
      const evilRes = await repo.insert(evilRows);
      assert.equal(evilRes.length, 2);
      assert.equal(evilRes[0].code, evilRows[0].code);
      assert.equal(await repo.count(), 277);
    } finally {
      unsub();
      await ds.destroy();
    }
  });

  it('handles heterogeneous insert column shapes, empty-column entities, decorated classes, and non-cascading/cascading relations', async () => {
    const ParentEntity = defineEntity({
      name: 'BatchParent',
      table: 'batch_parents',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        name: col.varchar(64).notNull(),
      },
    });
    const ChildEntity = defineEntity({
      name: 'BatchChild',
      table: 'batch_children',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        label: col.varchar(64).notNull(),
      },
      relations: (r) => ({
        parent: r.manyToOne(() => ParentEntity, { foreignKey: 'parentId', nullable: true, cascade: ['insert'] }),
      }),
    });
    const AutoOnlyEntity = defineEntity({
      name: 'BatchAutoOnly',
      table: 'batch_auto_only',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
      },
    });

    class DecoratedItem {
      secret = 'default-class-secret';
    }
    Entity({ name: 'DecoratedBatchItem', table: 'decorated_batch_items' })(DecoratedItem);
    PrimaryGeneratedColumn('increment')(DecoratedItem.prototype, 'id');
    Column('varchar')(DecoratedItem.prototype, 'name');
    Column({ type: 'text', select: false })(DecoratedItem.prototype, 'secret');

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [ParentEntity, ChildEntity, AutoOnlyEntity, DecoratedItem],
      synchronize: true,
    });
    await ds.initialize();

    try {
      // Heterogeneous shapes: omitted autoIncrement id -> explicit id -> omitted autoIncrement id
      const parentRepo = ds.getRepository(ParentEntity);
      const parents = await parentRepo.insert([
        { name: 'P-auto-1' },
        { id: 500, name: 'P-explicit-500' },
        { name: 'P-auto-after' },
      ]);
      assert.equal(parents.length, 3);
      assert.equal(parents[0].id, 1);
      assert.equal(parents[1].id, 500);
      assert.ok(parents[2].id > 500);

      // Empty-column entity array [{}, {}, {}] uses DEFAULT VALUES per row on SQLite
      const autoRows = await ds.getRepository(AutoOnlyEntity).insert([{}, {}, {}]);
      assert.deepStrictEqual(
        autoRows.map((r) => r.id),
        [1, 2, 3]
      );

      // Decorated class batch insert returns real class instances and strips select(false) field initializers
      const decItems = await ds
        .getRepository(DecoratedItem)
        .insert([
          { name: 'A', secret: 's1' },
          { name: 'B', secret: 's2' },
          { name: 'C', secret: 's3' },
        ]);
      assert.equal(decItems.length, 3);
      assert.ok(decItems.every((item) => item instanceof DecoratedItem));
      assert.ok(
        decItems.every((item) => !Object.prototype.hasOwnProperty.call(item, 'secret') && item.secret === undefined),
        'Decorated class select(false) field initializer must be stripped on SQLite batched insert'
      );

      // Verify same select(false) class field initializer stripping on non-RETURNING (MySQL) batched insert
      const myDecDs = new DataSource({
        type: 'custom',
        driver: adaptMysql2Pool({
          async execute(_text, params) {
            return [{ affectedRows: params.length / 2, insertId: 10 }, []];
          },
        }),
        entities: [DecoratedItem],
      });
      const myDecItems = await myDecDs.getRepository(DecoratedItem).insert([
        { name: 'M1', secret: 'ms1' },
        { name: 'M2', secret: 'ms2' },
      ]);
      assert.equal(myDecItems.length, 2);
      assert.ok(myDecItems.every((item) => item instanceof DecoratedItem));
      assert.deepStrictEqual(
        myDecItems.map((item) => item.id),
        [10, 11]
      );
      assert.ok(
        myDecItems.every((item) => !Object.prototype.hasOwnProperty.call(item, 'secret') && item.secret === undefined),
        'Decorated class select(false) field initializer must be stripped on MySQL batched insert'
      );

      // Cascading owning relation in array insert still cascades atomically via _insertOne fallback
      const childRepo = ds.getRepository(ChildEntity);
      const cascaded = await childRepo.insert([
        { label: 'C1', parent: { name: 'CascadedP1' } },
        { label: 'C2', parent: { name: 'CascadedP2' } },
      ]);
      assert.equal(cascaded.length, 2);
      assert.ok(cascaded[0].parentId && cascaded[1].parentId);
      assert.equal(cascaded[0].parent.name, 'CascadedP1');
      assert.equal(cascaded[1].parent.name, 'CascadedP2');

      // Non-cascading owning relation (no cascade) extracts FK cleanly in batched path
      const LinkChild = defineEntity({
        name: 'BatchLinkChild',
        table: 'batch_link_children',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          label: col.varchar(64).notNull(),
        },
        relations: {
          parent: manyToOne(() => ParentEntity, { foreignKey: 'parentId', nullable: true }),
        },
      });
      ds.registerEntity(LinkChild);
      await ds.synchronize();
      const linked = await ds.getRepository(LinkChild).insert([
        { label: 'L1', parent: { id: 500 } },
        { label: 'L2', parent: null },
      ]);
      assert.equal(linked[0].parentId, 500);
      assert.deepStrictEqual(linked[0].parent, { id: 500 });
      assert.equal(linked[1].parentId, null);
    } finally {
      await ds.destroy();
    }
  });

  it('enforces fail-closed multi-tenant scopes and beforeInsert/afterInsert subscribers atomically on batched insert()', async () => {
    const tenantAls = new AsyncLocalStorage();
    const events = [];
    let spoofOnCode = null;

    const ScopedNote = defineEntity({
      name: 'BatchScopedNote',
      table: 'batch_scoped_notes',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        tenantId: col.varchar(32).notNull(),
        code: col.varchar(32).notNull().unique(),
        body: col.text().notNull(),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [ScopedNote],
      subscribers: [
        {
          listenTo: () => ScopedNote,
          beforeInsert({ entity }) {
            events.push(`before:${entity.code}`);
            entity.body = entity.body.trim();
            if (spoofOnCode && entity.code === spoofOnCode) {
              entity.tenantId = 'evil-tenant';
            }
          },
          afterInsert({ entity }) {
            events.push(`after:${entity.code}:${entity.body}`);
          },
        },
      ],
      scopes: {
        tenant: {
          appliesTo: (m) => m.hasColumn('tenantId'),
          where: () => ({ tenantId: tenantAls.getStore() }),
        },
      },
      synchronize: true,
    });
    await ds.initialize();

    try {
      const repo = ds.getRepository(ScopedNote);

      // Missing scope context fails closed before any SQL runs
      await assert.rejects(
        () => repo.insert([{ code: 'N1', body: 'a' }, { code: 'N2', body: 'b' }]),
        ScopeError
      );

      // Cross-tenant row in position #2 rejects ENTIRE batch before ANY row is written
      await assert.rejects(
        () =>
          tenantAls.run('tenant-a', () =>
            repo.insert([
              { tenantId: 'tenant-a', code: 'N1', body: 'ok' },
              { tenantId: 'tenant-a', code: 'N2', body: 'ok' },
              { tenantId: 'tenant-b', code: 'N3', body: 'foreign' },
            ])
          ),
        ScopeError
      );
      assert.equal(await repo.count({ unscoped: true }), 0, 'No rows may be written when any row violates tenant scope');

      // beforeInsert subscriber spoofing tenantId on row #2 rejects ENTIRE batch before any write
      spoofOnCode = 'N2';
      await assert.rejects(
        () =>
          tenantAls.run('tenant-a', () =>
            repo.insert([
              { tenantId: 'tenant-a', code: 'N1', body: 'ok' },
              { tenantId: 'tenant-a', code: 'N2', body: 'spoofed' },
            ])
          ),
        ScopeError
      );
      spoofOnCode = null;
      assert.equal(await repo.count({ unscoped: true }), 0);

      // Valid batch executes subscribers in order and persists trimmed values
      events.length = 0;
      const inserted = await tenantAls.run('tenant-a', () =>
        repo.insert([
          { tenantId: 'tenant-a', code: 'OK-1', body: '  Alpha  ' },
          { tenantId: 'tenant-a', code: 'OK-2', body: '  Beta  ' },
        ])
      );
      assert.equal(inserted.length, 2);
      assert.deepStrictEqual(
        inserted.map((r) => r.body),
        ['Alpha', 'Beta']
      );
      assert.deepStrictEqual(events, [
        'before:OK-1',
        'before:OK-2',
        'after:OK-1:Alpha',
        'after:OK-2:Beta',
      ]);
    } finally {
      await ds.destroy();
    }
  });

  it('batches multi-row upsert() on SQLite preserving defaults, heterogeneous shapes, version increments, duplicate keys, and chunking', async () => {
    const ProductEntity = defineEntity({
      name: 'BatchUpsertProduct',
      table: 'batch_upsert_products',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        sku: col.varchar(40).notNull().unique(),
        name: col.varchar(120).notNull(),
        price: col.int().default(500),
        active: col.boolean().default(true),
        token: col.uuid().generated('uuidv7'),
        secret: col.varchar(64).default('hidden-val').select(false),
        version: col.version(),
        createdAt: col.createdAt(),
        updatedAt: col.updatedAt(),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [ProductEntity],
      synchronize: true,
    });
    await ds.initialize();

    const upsertSqlEvents = [];
    const unsub = subscribeOrmQueries((ev) => {
      if (ev.operation === 'upsert') upsertSqlEvents.push(ev);
    });

    try {
      const repo = ds.getRepository(ProductEntity);

      // 1. Seed 5 rows via batched upsert (1 SQL statement)
      const seeded = await repo.upsert(
        [
          { sku: 'SKU-1', name: 'P1', price: 100, active: false },
          { sku: 'SKU-2', name: 'P2', price: 200, active: false },
          { sku: 'SKU-3', name: 'P3', price: 300, active: false },
          { sku: 'SKU-4', name: 'P4', price: 400, active: false },
          { sku: 'SKU-5', name: 'P5', price: 500, active: false },
        ],
        ['sku']
      );
      assert.equal(upsertSqlEvents.length, 1);
      assert.equal(seeded.length, 5);
      assert.ok(seeded.every((r) => r.version === 1 && r.active === false && r.secret === undefined));
      const origToken1 = seeded[0].token;
      const origCreatedAt1 = seeded[0].createdAt.getTime();

      // 2. Mixed insert + update batch omitting `active` and `token` (defaulted columns):
      //    Must NOT reset existing rows' `active: false` to default `true`, must preserve `token` & `createdAt`,
      //    must increment `version` 1 -> 2 on existing rows, and start at `version = 1` + default `active: true` on new rows!
      upsertSqlEvents.length = 0;
      const mixed = await repo.upsert(
        [
          { sku: 'SKU-1', name: 'P1-v2', price: 150 },
          { sku: 'SKU-3', name: 'P3-v2', price: 350 },
          { sku: 'SKU-6', name: 'P6-new', price: 600 },
          { sku: 'SKU-7', name: 'P7-new', price: 700 },
        ],
        ['sku']
      );
      assert.equal(upsertSqlEvents.length, 1, 'Homogeneous 4-row mixed insert+update upsert must run in 1 SQL statement');
      assert.equal(mixed.length, 4);
      assert.equal(mixed[0].sku, 'SKU-1');
      assert.equal(mixed[0].name, 'P1-v2');
      assert.equal(mixed[0].version, 2);
      assert.equal(mixed[0].active, false, 'Omitted default boolean must NOT overwrite stored false');
      assert.equal(mixed[0].token, origToken1, 'Omitted generated UUID must NOT be regenerated');
      assert.equal(mixed[0].createdAt.getTime(), origCreatedAt1, 'createdAt must not change on conflict');
      assert.equal(mixed[0].secret, undefined);

      assert.equal(mixed[1].sku, 'SKU-3');
      assert.equal(mixed[1].version, 2);
      assert.equal(mixed[1].active, false);

      assert.equal(mixed[2].sku, 'SKU-6');
      assert.equal(mixed[2].version, 1);
      assert.equal(mixed[2].active, true, 'New row receives column default true');

      assert.equal(mixed[3].sku, 'SKU-7');
      assert.equal(mixed[3].version, 1);

      // 3. Heterogeneous shapes in one call: row 0 updates only `price`, row 1 updates `active`, row 2 updates only `price`
      //    Must split into shape runs so row 0 does not clobber SKU-2's `active: false`!
      upsertSqlEvents.length = 0;
      const hetero = await repo.upsert(
        [
          { sku: 'SKU-2', name: 'P2-v2', price: 222 },
          { sku: 'SKU-4', name: 'P4-v2', active: true },
          { sku: 'SKU-5', name: 'P5-v2', price: 555 },
        ],
        ['sku']
      );
      assert.equal(upsertSqlEvents.length, 3, 'Heterogeneous updateCols shapes must run separately');
      assert.equal(hetero[0].active, false);
      assert.equal(hetero[0].price, 222);
      assert.equal(hetero[1].active, true);
      assert.equal(hetero[1].price, 400, 'SKU-4 omitted price must keep stored 400 instead of default 500');
      assert.equal(hetero[2].active, false);
      assert.equal(hetero[2].price, 555);

      // 4. Duplicate conflict keys within the same batch split cleanly into consecutive chunks & bump version twice
      upsertSqlEvents.length = 0;
      const dupes = await repo.upsert(
        [
          { sku: 'SKU-1', name: 'P1-v3', price: 160 },
          { sku: 'SKU-1', name: 'P1-v4', price: 170 },
        ],
        ['sku']
      );
      assert.equal(upsertSqlEvents.length, 2, 'Duplicate conflict key in same batch must split into separate chunks');
      assert.equal(dupes[0].version, 3);
      assert.equal(dupes[0].price, 160);
      assert.equal(dupes[1].version, 4);
      assert.equal(dupes[1].price, 170);

      // 5. Large batch exceeding SQLite 900-param limit chunks cleanly
      upsertSqlEvents.length = 0;
      const largeBatch = Array.from({ length: 140 }, (_, i) => ({
        sku: `BULK-${i + 1}`,
        name: `Bulk ${i + 1}`,
        price: 1000 + i,
      }));
      const largeRes = await repo.upsert(largeBatch, ['sku']);
      assert.equal(largeRes.length, 140);
      // 9 inserted cols per row -> floor(900 / 9) = 100 rows/chunk -> 2 chunks (100 + 40)
      assert.equal(upsertSqlEvents.length, 2);
      assert.ok(upsertSqlEvents.every((e) => e.params.length <= 900));
      assert.equal(largeRes[0].sku, 'BULK-1');
      assert.equal(largeRes[139].sku, 'BULK-140');
    } finally {
      unsub();
      await ds.destroy();
    }
  });

  it('enforces multi-tenant scopes, DO NOTHING, hidden conflict columns, composite PKs, and subscribers in batched SQLite upsert()', async () => {
    let activeTenant = 'tenant-a';
    const afterInserts = [];

    const ScopedDoc = defineEntity({
      name: 'BatchScopedDoc',
      table: 'batch_scoped_docs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        tenantId: col.varchar(32).notNull(),
        code: col.varchar(40).notNull().unique(),
        body: col.text().notNull(),
        version: col.version(),
        deletedAt: col.deletedAt(),
      },
    });

    const KeyOnlyTag = defineEntity({
      name: 'BatchKeyOnlyTag',
      table: 'batch_key_only_tags',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        tenantId: col.varchar(32).notNull(),
        code: col.varchar(40).notNull().unique(),
        deletedAt: col.deletedAt(),
      },
    });

    const CompositeMember = defineEntity({
      name: 'BatchCompositeMember',
      table: 'batch_composite_members',
      columns: {
        orgId: col.varchar(32).primaryKey(),
        userId: col.varchar(32).primaryKey(),
        role: col.varchar(32).notNull(),
        version: col.version(),
      },
    });

    const HiddenKeyEntity = defineEntity({
      name: 'BatchHiddenKey',
      table: 'batch_hidden_keys',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        apiKeyHash: col.varchar(64).notNull().unique().select(false),
        label: col.varchar(64).notNull(),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [ScopedDoc, KeyOnlyTag, CompositeMember, HiddenKeyEntity],
      subscribers: [
        {
          listenTo: () => [ScopedDoc, KeyOnlyTag],
          afterInsert({ entity }) {
            afterInserts.push(entity.code);
          },
        },
      ],
      scopes: {
        tenant: {
          appliesTo: (m) => m.hasColumn('tenantId'),
          where: () => ({ tenantId: activeTenant }),
          beforeInsert: (row) => (row.tenantId ? row : { ...row, tenantId: activeTenant }),
          beforeUpdate: (row) => (row.tenantId ? row : { ...row, tenantId: activeTenant }),
        },
      },
      synchronize: true,
    });
    await ds.initialize();

    try {
      const docRepo = ds.getRepository(ScopedDoc);
      const tagRepo = ds.getRepository(KeyOnlyTag);
      const memberRepo = ds.getRepository(CompositeMember);
      const hiddenRepo = ds.getRepository(HiddenKeyEntity);

      // Seed Tenant B and Tenant A docs
      activeTenant = 'tenant-b';
      await docRepo.insert({ code: 'B-SECRET', body: 'Tenant B Only' });
      activeTenant = 'tenant-a';
      await docRepo.insert({ code: 'A-OWN', body: 'Tenant A v1' });

      // Tenant A runs a single batched upsert containing:
      //  [0] fresh insert for tenant-a
      //  [1] cross-tenant conflict on Tenant B's unique `code`
      //  [2] own-tenant update for tenant-a
      afterInserts.length = 0;
      const scopedRes = await docRepo.upsert(
        [
          { code: 'A-NEW', body: 'Fresh A' },
          { code: 'B-SECRET', body: 'HIJACKED BY A' },
          { code: 'A-OWN', body: 'Tenant A v2' },
        ],
        ['code']
      );
      assert.equal(scopedRes.length, 3);
      assert.equal(scopedRes[0]?.code, 'A-NEW');
      assert.equal(scopedRes[0]?.version, 1);
      assert.equal(scopedRes[1], null, 'Cross-tenant conflict inside batch must return null');
      assert.equal(scopedRes[2]?.code, 'A-OWN');
      assert.equal(scopedRes[2]?.body, 'Tenant A v2');
      assert.equal(scopedRes[2]?.version, 2);
      assert.deepStrictEqual(afterInserts, ['A-NEW', 'A-OWN'], 'afterInsert must fire only for mutated rows');

      // Verify Tenant B's row was completely untouched
      activeTenant = 'tenant-b';
      const stillB = await docRepo.findOneBy({ code: 'B-SECRET' });
      assert.equal(stillB?.body, 'Tenant B Only');
      assert.equal(stillB?.version, 1);

      // DO NOTHING batched upsert (updateCols.length === 0):
      // Seed T-SAME (tenant-a), T-SOFT (tenant-a soft-deleted), T-OTHER (tenant-b)
      activeTenant = 'tenant-b';
      await tagRepo.insert({ code: 'T-OTHER' });
      activeTenant = 'tenant-a';
      const tSame = await tagRepo.insert({ code: 'T-SAME' });
      const tSoft = await tagRepo.insert({ code: 'T-SOFT' });
      await tagRepo.softDelete(tSoft.id);

      afterInserts.length = 0;
      const doNothingRes = await tagRepo.upsert(
        [
          { code: 'T-FRESH' },
          { code: 'T-SAME' },
          { code: 'T-OTHER' },
          { code: 'T-SOFT' },
        ],
        ['code'],
        // Poisoned options must NOT corrupt internal batched fetch
        { where: { code: 'WRONG' }, take: 0 }
      );
      assert.equal(doNothingRes.length, 4);
      assert.equal(doNothingRes[0]?.code, 'T-FRESH');
      assert.equal(doNothingRes[1]?.id, tSame.id, 'Same-tenant DO NOTHING conflict returns original persisted entity');
      assert.equal(doNothingRes[2], null, 'Cross-tenant DO NOTHING conflict returns null');
      assert.equal(doNothingRes[3], null, 'Soft-deleted DO NOTHING conflict returns null');
      assert.deepStrictEqual(afterInserts, ['T-FRESH'], 'DO NOTHING batch emits afterInsert ONLY for freshly inserted row');

      // Composite PK batched upsert (both single-varying & multi-varying composite keys)
      const compRes1 = await memberRepo.upsert(
        [
          { orgId: 'o1', userId: 'u1', role: 'viewer' },
          { orgId: 'o1', userId: 'u2', role: 'editor' },
          { orgId: 'o2', userId: 'u1', role: 'admin' },
        ],
        ['orgId', 'userId']
      );
      assert.equal(compRes1.length, 3);
      assert.ok(compRes1.every((m) => m.version === 1));
      const compRes2 = await memberRepo.upsert(
        [
          { orgId: 'o1', userId: 'u1', role: 'owner' },
          { orgId: 'o2', userId: 'u1', role: 'superadmin' },
        ],
        ['orgId', 'userId']
      );
      assert.equal(compRes2[0].role, 'owner');
      assert.equal(compRes2[0].version, 2);
      assert.equal(compRes2[1].role, 'superadmin');
      assert.equal(compRes2[1].version, 2);

      // Hidden select(false) conflict column matches rows cleanly without leaking the secret value
      const hid1 = await hiddenRepo.upsert(
        [
          { apiKeyHash: 'hash-1', label: 'Key 1' },
          { apiKeyHash: 'hash-2', label: 'Key 2' },
        ],
        ['apiKeyHash']
      );
      assert.equal(hid1.length, 2);
      assert.equal(hid1[0].label, 'Key 1');
      assert.equal(hid1[0].apiKeyHash, undefined);
      assert.equal(hid1[1].label, 'Key 2');
      assert.equal(hid1[1].apiKeyHash, undefined);
    } finally {
      await ds.destroy();
    }
  });

  it('generates exact $1..$N placeholders, scope WHERE guards, chunking, and duplicate-key splitting on Postgres', async () => {
    const PgOrder = defineEntity({
      name: 'PgBatchOrder',
      table: 'pg_batch_orders',
      columns: {
        id: col.int().primaryKey(),
        tenantId: col.varchar(32).notNull(),
        sku: col.varchar(40).notNull().unique(),
        name: col.varchar(80).notNull(),
        price: col.int().notNull(),
        version: col.version(),
      },
    });

    const pgLog = [];
    const pgDs = new DataSource({
      type: 'custom',
      driver: adaptPgPool({
        async query(text, params) {
          pgLog.push({ text, params });
          // Echo back minimal rows for RETURNING matching our input tuples
          if (text.includes('RETURNING')) {
            return { rows: [], rowCount: 0 };
          }
          return { rows: [], rowCount: 0 };
        },
      }),
      entities: [PgOrder],
      scopes: {
        tenant: {
          appliesTo: (m) => m.hasColumn('tenantId'),
          where: () => ({ tenantId: 'pg-t1' }),
          beforeInsert: (row) => ({ ...row, tenantId: 'pg-t1' }),
        },
      },
    });
    const repo = pgDs.getRepository(PgOrder);

    // 1. Batched insert chunking across 4,000-param ceiling (700 rows x 6 cols = 4200 -> 2 chunks: 666 + 34)
    const rows700 = Array.from({ length: 700 }, (_, i) => ({
      id: i + 1,
      sku: `PG-${i + 1}`,
      name: `Item ${i + 1}`,
      price: i * 10,
    }));
    const insRes = await repo.insert(rows700);
    assert.equal(insRes.length, 700);
    assert.equal(pgLog.length, 2, 'Expected 4200 params on Postgres to split into 2 chunks');
    assert.equal(pgLog[0].params.length, 666 * 6);
    assert.equal(pgLog[1].params.length, 34 * 6);
    assert.ok(pgLog[0].text.includes('$3996'));
    assert.ok(!pgLog[0].text.includes('$3997'));
    assert.ok(pgLog[1].text.includes('$1') && pgLog[1].text.includes('$204'));

    // 2. Scoped batched upsert appends WHERE ("pg_batch_orders"."tenant_id" = $N) AFTER all VALUES placeholders
    pgLog.length = 0;
    await repo.upsert(
      [
        { id: 1, sku: 'S1', name: 'One', price: 10 },
        { id: 2, sku: 'S2', name: 'Two', price: 20 },
        { id: 3, sku: 'S3', name: 'Three', price: 30 },
      ],
      ['sku']
    );
    assert.equal(pgLog.length, 1);
    const up = pgLog[0];
    // 3 rows x 6 cols = 18 value params + 1 scope param = 19 total ($1..$19)
    assert.equal(up.params.length, 19);
    assert.ok(up.text.includes('($1, $2, $3, $4, $5, $6), ($7, $8, $9, $10, $11, $12), ($13, $14, $15, $16, $17, $18)'));
    assert.ok(up.text.includes('ON CONFLICT ("sku") DO UPDATE SET'));
    assert.ok(!up.text.includes('"tenant_id" = EXCLUDED."tenant_id"'));
    assert.ok(up.text.includes('"version" = "pg_batch_orders"."version" + 1'));
    assert.ok(up.text.includes('WHERE ("pg_batch_orders"."tenant_id" = $19)'));
    assert.equal(up.params[18], 'pg-t1');

    // 3. Duplicate conflict keys in same batch emit separate statements so PG never hits 21000
    pgLog.length = 0;
    await repo.upsert(
      [
        { id: 10, sku: 'DUP', name: 'First', price: 10 },
        { id: 11, sku: 'DUP', name: 'Second', price: 20 },
      ],
      ['sku']
    );
    assert.equal(pgLog.length, 2, 'Duplicate conflict keys must split into separate PG statements');
  });

  it('batches MySQL insert (with insertId & bigint offsets) and MySQL upsert (batched post-fetch, scoped IF() guards, PK mismatch, and DO NOTHING)', async () => {
    // 1. Batched insert with autoIncrement insertId + chunking + bigint autoIncrement
    const MyAutoEntity = defineEntity({
      name: 'MyAutoRec',
      table: 'my_auto_recs',
      columns: {
        id: col.bigint().primaryKey().autoIncrement(),
        code: col.varchar(32).notNull(),
        val: col.int().notNull(),
        secret: col.text().notNull().select(false),
      },
    });

    const insLog = [];
    let nextId = 9007199254740990n; // tests bigint precision past MAX_SAFE_INTEGER!
    const myInsDs = new DataSource({
      type: 'custom',
      driver: adaptMysql2Pool({
        async execute(text, params) {
          insLog.push({ text, params });
          const startId = nextId;
          const rowsInStmt = params.length / 3;
          nextId += BigInt(rowsInStmt);
          return [{ affectedRows: rowsInStmt, insertId: startId }, []];
        },
      }),
      entities: [MyAutoEntity],
    });

    const bigInsertInput = Array.from({ length: 1400 }, (_, i) => ({
      code: `K-${i}`,
      val: i,
      secret: `hidden-${i}`,
    }));
    const bigInsertRes = await myInsDs.getRepository(MyAutoEntity).insert(bigInsertInput);
    assert.equal(bigInsertRes.length, 1400);
    // 3 insert cols x 1400 = 4200 params -> 2 chunks (1333 + 67) under 4000-param ceiling
    assert.equal(insLog.length, 2);
    assert.equal(insLog[0].params.length, 1333 * 3);
    assert.equal(insLog[1].params.length, 67 * 3);
    assert.equal(bigInsertRes[0].id, 9007199254740990n);
    assert.equal(bigInsertRes[5].id, 9007199254740995n);
    assert.equal(bigInsertRes[1333].id, 9007199254740990n + 1333n);
    assert.equal(bigInsertRes[0].secret, undefined);

    // 2. Scoped MySQL multi-row upsert: IF() guard on every update col + version, single batched post-fetch,
    //    and CLIENT_FOUND_ROWS explicit PK mismatch rejection!
    const MyScopedOrder = defineEntity({
      name: 'MyBatchScopedOrder',
      table: 'my_batch_scoped_orders',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        tenantId: col.varchar(32).notNull(),
        sku: col.varchar(40).notNull(),
        name: col.varchar(80).notNull(),
        version: col.version(),
      },
      indexes: () => [index('uq_my_batch_tenant_sku', ['tenantId', 'sku'], { unique: true })],
    });

    const upsertLog = [];
    const scopedAfterInserts = [];
    const myScopedDs = new DataSource({
      type: 'custom',
      driver: adaptMysql2Pool({
        async execute(text, params) {
          upsertLog.push({ text, params });
          if (text.startsWith('SELECT')) {
            // Tenant B owns id=2 (B-2) and id=3 (B-3); B-MISSING belongs to tenant-a so not returned!
            return [
              [
                { id: 2, tenant_id: 'tenant-b', sku: 'B-2', name: 'Original B2', version: 1 },
                { id: 3, tenant_id: 'tenant-b', sku: 'B-3', name: 'Updated B3', version: 2 },
              ],
              [],
            ];
          }
          // CLIENT_FOUND_ROWS returns affectedRows > 0 even when row 0 was a guarded cross-tenant PK collision
          return [{ affectedRows: 3, insertId: 0 }, []];
        },
      }),
      entities: [MyScopedOrder],
      subscribers: [
        {
          listenTo: () => MyScopedOrder,
          afterInsert({ entity }) {
            scopedAfterInserts.push(entity.sku);
          },
        },
      ],
      scopes: {
        tenant: {
          appliesTo: (m) => m.hasColumn('tenantId'),
          where: () => ({ tenantId: 'tenant-b' }),
          beforeInsert: (row) => ({ ...row, tenantId: 'tenant-b' }),
          beforeUpdate: (row) => ({ ...row, tenantId: 'tenant-b' }),
        },
      },
    });

    const scopedUpsertRes = await myScopedDs.getRepository(MyScopedOrder).upsert(
      [
        // [0] Cross-tenant PK collision (id=1 owned by tenant-a) while tenant-b owns id=2 for B-2 -> explicit PK mismatch!
        { id: 1, tenantId: 'tenant-b', sku: 'B-2', name: 'ATTACK-B2' },
        // [1] Cross-tenant PK collision (id=9 owned by tenant-a) and B-MISSING doesn't exist for tenant-b -> fetched=null!
        { id: 9, tenantId: 'tenant-b', sku: 'B-MISSING', name: 'ATTACK-MISSING' },
        // [2] Legit same-tenant update matching id=3
        { id: 3, tenantId: 'tenant-b', sku: 'B-3', name: 'Updated B3' },
      ],
      ['tenantId', 'sku']
    );

    // Must execute exactly 1 batched INSERT ... ON DUPLICATE KEY UPDATE + 1 batched SELECT!
    assert.equal(upsertLog.length, 2, 'Expected 1 batched INSERT + 1 batched SELECT for 3-row MySQL upsert');
    const insCall = upsertLog[0];
    const selCall = upsertLog[1];
    assert.ok(insCall.text.includes('ON DUPLICATE KEY UPDATE'));
    assert.ok(insCall.text.includes('`name` = IF((`tenant_id` = ?), VALUES(`name`), `name`)'));
    assert.ok(insCall.text.includes('`version` = IF((`tenant_id` = ?), `version` + 1, `version`)'));
    assert.equal((insCall.text.match(/\?/g) || []).length, insCall.params.length);
    assert.deepStrictEqual(insCall.params.slice(-2), ['tenant-b', 'tenant-b']);
    // Constant tenantId + varying sku uses indexed IN query in post-fetch!
    assert.ok(selCall.text.includes('`sku` IN (?, ?, ?)'), `Expected indexed IN query, got: ${selCall.text}`);

    assert.equal(scopedUpsertRes.length, 3);
    assert.equal(scopedUpsertRes[0], null, 'Explicit PK mismatch must return null');
    assert.equal(scopedUpsertRes[1], null, 'Missing scoped row must return null');
    assert.equal(scopedUpsertRes[2]?.id, 3);
    assert.equal(scopedUpsertRes[2]?.name, 'Updated B3');
    assert.deepStrictEqual(scopedAfterInserts, ['B-3'], 'afterInsert must fire ONLY for valid mutated row');

    // 3. Batched MySQL DO NOTHING under CLIENT_FOUND_ROWS: 1 pre-check SELECT + 1 INSERT + 1 post-fetch SELECT
    const MyTag = defineEntity({
      name: 'MyBatchTag',
      table: 'my_batch_tags',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        code: col.varchar(32).notNull().unique(),
      },
    });
    const doNothingLog = [];
    const tagAfterInserts = [];
    let selectCallIdx = 0;
    const myTagDs = new DataSource({
      type: 'custom',
      driver: adaptMysql2Pool({
        async execute(text, params) {
          doNothingLog.push({ text, params });
          if (text.startsWith('SELECT')) {
            selectCallIdx += 1;
            if (selectCallIdx === 1) {
              // Pre-check: TAG-OLD already exists; TAG-NEW does not
              return [[{ id: 10, code: 'TAG-OLD' }], []];
            }
            // Post-fetch: both now exist
            return [
              [
                { id: 10, code: 'TAG-OLD' },
                { id: 11, code: 'TAG-NEW' },
              ],
              [],
            ];
          }
          // CLIENT_FOUND_ROWS: affectedRows = 2, insertId = 11 for the newly inserted row
          return [{ affectedRows: 2, insertId: 11 }, []];
        },
      }),
      entities: [MyTag],
      subscribers: [
        {
          listenTo: () => MyTag,
          afterInsert({ entity }) {
            tagAfterInserts.push(entity.code);
          },
        },
      ],
    });

    const dnRes = await myTagDs.getRepository(MyTag).upsert(
      [{ code: 'TAG-OLD' }, { code: 'TAG-NEW' }],
      ['code']
    );
    assert.equal(doNothingLog.length, 3, 'Expected 1 pre-check SELECT + 1 batched INSERT + 1 post-fetch SELECT');
    assert.equal(dnRes.length, 2);
    assert.equal(dnRes[0]?.id, 10);
    assert.equal(dnRes[1]?.id, 11);
    assert.deepStrictEqual(tagAfterInserts, ['TAG-NEW'], 'MySQL DO NOTHING batch must emit afterInsert ONLY for new rows');
  });
});
