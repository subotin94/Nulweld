import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  DataSource,
  defineEntity,
  col,
  index,
  sql,
  eq,
  ne,
  gt,
  gte,
  lt,
  lte,
  inList,
  notIn,
  like,
  ilike,
  between,
  isNull,
  isNotNull,
  not,
  or,
  and,
  getRepositoryToken,
  resolveEntityMetadata,
  generateUuidV7,
  generateUuidV4,
  ENTITY_META,
  COLUMNS_META,
  RELATIONS_META,
  INDEXES_META,
  OrmError,
  EntityNotFoundError,
  OptimisticLockError,
  QueryError,
  MigrationError,
  TransactionError,
  ScopeError,
  ProductionSyncError,
  subscribeOrmQueries,
  adaptPgPool,
  adaptMysql2Pool,
  SqliteDialect,
  PostgresDialect,
  MysqlDialect,
  SchemaBuilder,
  buildColumnDdl,
  serializeColumnValue,
} from '../../packages/orm/index.js';

describe('@nulweld/orm — Core Entity Modeling, CRUD, Operators, Scopes & Subscribers', () => {
  it('generates valid, time-ordered, monotonic RFC 9562 UUIDv7 values', () => {
    const ids = [];
    for (let i = 0; i < 100; i += 1) {
      ids.push(generateUuidV7());
    }
    const uuidV7Regex = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    for (const id of ids) {
      assert.match(id, uuidV7Regex);
    }
    // Monotonic lexicographical ordering even within the same millisecond
    const sorted = ids.slice().sort();
    assert.deepStrictEqual(ids, sorted);
    assert.equal(new Set(ids).size, 100);
    assert.match(generateUuidV4(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('supports all col.* types, select(false), immutable column builders, and entity.toSchema()', async () => {
    const baseVarchar = col.varchar(64);
    const nullableVarchar = baseVarchar.nullable();
    assert.equal(baseVarchar.toConfig().nullable, false);
    assert.equal(nullableVarchar.toConfig().nullable, true);

    const UserEntity = defineEntity({
      name: 'User',
      table: 'users',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        email: col.varchar(120).notNull().unique(),
        passwordHash: col.text().notNull().select(false),
        age: col.int().nullable(),
        points: col.bigint().default(0n),
        rating: col.float().default(4.5),
        balance: col.decimal(12, 2).default('0.00'),
        active: col.boolean().default(true),
        role: col.enum(['admin', 'member', 'guest']).default('member'),
        profile: col.json().nullable(),
        avatar: col.blob().nullable(),
        birthDate: col.date().nullable(),
        lastLoginAt: col.datetime().nullable(),
        version: col.version(),
        createdAt: col.createdAt(),
        updatedAt: col.updatedAt(),
        deletedAt: col.deletedAt(),
      },
      indexes: () => [index('idx_users_role_active', ['role', 'active'])],
    });

    // Repository token determinism
    assert.equal(getRepositoryToken(UserEntity), getRepositoryToken(UserEntity));
    assert.notEqual(getRepositoryToken(UserEntity, 'a'), getRepositoryToken(UserEntity, 'b'));

    // entity.toSchema() interop with @nulweld/schema
    const userSchema = UserEntity.toSchema();
    const createSchema = userSchema.pick(['email', 'role', 'age']).partial();
    const parsed = createSchema.parse({ email: 'alice@example.com', role: 'admin', age: 30 });
    assert.equal(parsed.email, 'alice@example.com');
    assert.equal(parsed.role, 'admin');
    // select(false) column is omitted from default toSchema()
    const fullDesc = userSchema.describeSchema();
    const descFields = fullDesc.fields ?? fullDesc.properties ?? fullDesc.shape ?? {};
    assert.equal('passwordHash' in descFields, false);
    assert.equal('email' in descFields, true);
    // invalid enum fails schema validation
    const invalid = createSchema.safeParse({ role: 'superhero' });
    assert.equal(invalid.ok, false);

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [UserEntity],
      synchronize: true,
    });
    await ds.initialize();

    try {
      const repo = ds.getRepository(UserEntity);
      const created = await repo.save({
        email: 'alice@example.com',
        passwordHash: 'scrypt$secret',
        age: 31,
        points: 9007199254740993n,
        rating: 4.9,
        balance: '125.50',
        active: true,
        role: 'admin',
        profile: { theme: 'dark', tags: ['erp'] },
        avatar: Buffer.from([1, 2, 3, 4]),
        birthDate: new Date('1995-05-10T00:00:00.000Z'),
        lastLoginAt: new Date('2026-01-15T12:30:00.000Z'),
      });

      assert.match(created.id, /^[0-9a-f-]{36}$/);
      assert.equal(created.version, 1);
      assert.ok(created.createdAt instanceof Date);
      assert.ok(created.updatedAt instanceof Date);

      // Default insert & find omit select(false) column (passwordHash)
      assert.equal(created.passwordHash, undefined);

      const fetched = await repo.findOneBy({ id: created.id });
      assert.ok(fetched);
      assert.equal(fetched.email, 'alice@example.com');
      assert.equal(fetched.passwordHash, undefined);
      assert.equal(fetched.age, 31);
      assert.equal(fetched.points, 9007199254740993n);
      assert.equal(fetched.balance, '125.50');
      assert.equal(fetched.active, true);
      assert.deepStrictEqual(fetched.profile, { theme: 'dark', tags: ['erp'] });
      assert.deepStrictEqual(fetched.avatar, Buffer.from([1, 2, 3, 4]));
      assert.ok(fetched.birthDate instanceof Date);

      // save() update and upsert() must NOT leak select(false) passwordHash via RETURNING
      const updatedUser = await repo.save({ id: created.id, age: 32, version: created.version });
      assert.equal(updatedUser.age, 32);
      assert.equal(updatedUser.passwordHash, undefined);

      const upsertedUser = await repo.upsert(
        { email: 'alice@example.com', passwordHash: 'scrypt$secret', age: 33 },
        ['email']
      );
      assert.equal(upsertedUser.age, 33);
      assert.equal(upsertedUser.passwordHash, undefined);

      // Explicit addSelect fetches hidden passwordHash
      const withSecret = await repo.findOne({
        where: { id: created.id },
        addSelect: ['passwordHash'],
      });
      assert.equal(withSecret.passwordHash, 'scrypt$secret');

      // QueryBuilder addSelect also fetches hidden column
      const qbWithSecret = await repo
        .createQueryBuilder('u')
        .addSelect('u.passwordHash')
        .where('u.email = :email', { email: 'alice@example.com' })
        .getOne();
      assert.equal(qbWithSecret.passwordHash, 'scrypt$secret');

      // Entity Graph introspection for devtools
      const graph = ds.getEntityGraph();
      assert.equal(graph.entities.length, 1);
      assert.equal(graph.entities[0].name, 'User');
      assert.equal(graph.entities[0].softDelete, true);
      assert.equal(graph.entities[0].versioned, true);
    } finally {
      await ds.destroy();
    }
  });

  it('normalizes decorated classes via Symbol.for(resolve.*) identically to defineEntity()', async () => {
    class BaseDoc {}
    BaseDoc[COLUMNS_META] = {
      createdAt: { isCreatedAt: true },
    };

    class Product extends BaseDoc {}
    Product[ENTITY_META] = { name: 'Product', table: 'products' };
    Product[COLUMNS_META] = {
      id: { type: 'uuid', primary: true, generated: 'uuidv7' },
      sku: { type: 'varchar', length: 32, unique: true, nullable: false },
      price: { type: 'decimal', precision: 10, scale: 2, default: '0.00' },
    };
    Product[RELATIONS_META] = {};
    Product[INDEXES_META] = [{ name: 'idx_products_sku', columns: ['sku'], unique: true }];

    const meta = resolveEntityMetadata(Product);
    assert.equal(meta.name, 'Product');
    assert.equal(meta.table, 'products');
    assert.equal(meta.hasColumn('createdAt'), true);
    assert.equal(meta.hasColumn('sku'), true);

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [Product],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const repo = ds.getRepository(Product);
      const saved = await repo.save({ sku: 'SKU-001', price: '19.99' });
      assert.ok(saved instanceof Product);
      assert.equal(saved.sku, 'SKU-001');
      assert.equal(saved.price, '19.99');
      assert.ok(saved.createdAt instanceof Date);

      const loaded = await repo.findOneOrFail({ where: { sku: 'SKU-001' } });
      assert.ok(loaded instanceof Product);
      assert.equal(loaded.id, saved.id);
    } finally {
      await ds.destroy();
    }
  });

  it('supports full Repository CRUD, upsert, softDelete/restore, and all typed filter operators', async () => {
    const TaskEntity = defineEntity({
      name: 'Task',
      table: 'tasks',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        code: col.varchar(32).notNull().unique(),
        title: col.varchar(200).notNull(),
        priority: col.int().default(1),
        tag: col.varchar(50).nullable(),
        createdAt: col.createdAt(),
        updatedAt: col.updatedAt(),
        deletedAt: col.deletedAt(),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [TaskEntity],
      synchronize: true,
    });
    await ds.initialize();

    try {
      const repo = ds.getRepository(TaskEntity);
      const draft = repo.create({ code: 'T-1', title: 'Alpha Build' });
      assert.equal(draft.priority, 1);

      await repo.insert([
        { code: 'T-1', title: 'Alpha Build', priority: 1, tag: 'backend' },
        { code: 'T-2', title: 'Beta Deploy', priority: 3, tag: 'devops' },
        { code: 'T-3', title: 'Gamma Fix', priority: 5, tag: null },
        { code: 'T-4', title: 'alpha Hotfix', priority: 2, tag: 'backend' },
      ]);

      assert.equal(await repo.count(), 4);
      assert.equal(await repo.exists({ where: { code: eq('T-2') } }), true);
      assert.equal(await repo.exists({ where: { code: eq('T-999') } }), false);

      await assert.rejects(
        () => repo.findOneOrFail({ where: { code: 'MISSING' } }),
        EntityNotFoundError
      );

      // Operators: ne, gt, gte, lt, lte, between, inList, notIn, like, ilike, isNull, isNotNull, not, or, and
      assert.equal((await repo.find({ where: { priority: gt(2) } })).length, 2);
      assert.equal((await repo.find({ where: { priority: gte(2) } })).length, 3);
      assert.equal((await repo.find({ where: { priority: lt(3) } })).length, 2);
      assert.equal((await repo.find({ where: { priority: lte(3) } })).length, 3);
      assert.equal((await repo.find({ where: { priority: ne(3) } })).length, 3);
      assert.equal((await repo.find({ where: { priority: between(2, 4) } })).length, 2);
      assert.equal((await repo.find({ where: { code: inList(['T-1', 'T-3']) } })).length, 2);
      assert.equal((await repo.find({ where: { code: inList([]) } })).length, 0);
      assert.equal((await repo.find({ where: { code: notIn(['T-1', 'T-3']) } })).length, 2);
      assert.equal((await repo.find({ where: { code: notIn([]) } })).length, 4);
      assert.equal((await repo.find({ where: { title: ilike('alpha%') } })).length, 2);
      assert.equal((await repo.find({ where: { title: like('%Deploy') } })).length, 1);
      assert.equal((await repo.find({ where: { tag: isNull() } })).length, 1);
      assert.equal((await repo.find({ where: { tag: isNotNull() } })).length, 3);
      assert.equal((await repo.find({ where: { tag: not(eq('backend')) } })).length, 1);
      assert.equal(
        (await repo.find({ where: or([{ code: 'T-1' }, { priority: gte(5) }]) })).length,
        2
      );
      assert.equal(
        (await repo.find({ where: and([{ tag: 'backend' }, { priority: gte(2) }]) })).length,
        1
      );

      // Pagination via findAndCount
      const [pageItems, total] = await repo.findAndCount({
        order: { priority: 'DESC' },
        skip: 1,
        take: 2,
      });
      assert.equal(total, 4);
      assert.deepStrictEqual(
        pageItems.map((t) => t.code),
        ['T-2', 'T-4']
      );

      // Upsert (insert new + update on conflict)
      const upserted1 = await repo.upsert(
        { code: 'T-2', title: 'Beta Deploy v2', priority: 4, tag: 'ops' },
        ['code']
      );
      assert.equal(upserted1.title, 'Beta Deploy v2');
      assert.equal(upserted1.priority, 4);
      assert.equal(await repo.count(), 4);

      const upserted2 = await repo.upsert(
        { code: 'T-5', title: 'Epsilon', priority: 2, tag: 'qa' },
        ['code']
      );
      assert.equal(upserted2.code, 'T-5');
      assert.equal(await repo.count(), 5);

      // Soft delete & restore
      const softRes = await repo.softDelete({ code: 'T-1' });
      assert.equal(softRes.affected, 1);
      assert.equal(await repo.count(), 4);
      assert.equal(await repo.findOneBy({ code: 'T-1' }), null);
      assert.ok(await repo.findOne({ where: { code: 'T-1' }, withDeleted: true }));

      const restoreRes = await repo.restore({ code: 'T-1' });
      assert.equal(restoreRes.affected, 1);
      assert.equal(await repo.count(), 5);

      // Hard delete
      const delRes = await repo.delete({ code: 'T-5' });
      assert.equal(delRes.affected, 1);
      assert.equal(await repo.count({ withDeleted: true }), 4);
    } finally {
      await ds.destroy();
    }
  });

  it('enforces optimistic locking (OptimisticLockError) on concurrent save() and update()', async () => {
    const DocEntity = defineEntity({
      name: 'Document',
      table: 'documents',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        title: col.varchar(120).notNull(),
        version: col.version(),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [DocEntity],
      synchronize: true,
    });
    await ds.initialize();

    try {
      const repo = ds.getRepository(DocEntity);
      const doc = await repo.save({ title: 'Spec v1' });
      assert.equal(doc.version, 1);

      // Two concurrent readers load version 1
      const copyA = await repo.findOneOrFail({ where: { id: doc.id } });
      const copyB = await repo.findOneOrFail({ where: { id: doc.id } });

      // Writer A succeeds -> version becomes 2
      copyA.title = 'Spec v2';
      const updatedA = await repo.save(copyA);
      assert.equal(updatedA.version, 2);

      // Writer B attempts stale save with version 1 -> OptimisticLockError (409)
      copyB.title = 'Spec stale';
      await assert.rejects(
        () => repo.save(copyB),
        (err) => {
          assert.ok(err instanceof OptimisticLockError);
          assert.equal(err.status, 409);
          assert.equal(err.expectedVersion, 1);
          assert.equal(err.actualVersion, 2);
          return true;
        }
      );

      // update() with stale version also throws OptimisticLockError
      await assert.rejects(
        () => repo.update(doc.id, { title: 'Stale patch', version: 1 }),
        OptimisticLockError
      );

      // update() with matching version succeeds and bumps version to 3
      const okUpd = await repo.update(doc.id, { title: 'Spec v3', version: 2 });
      assert.equal(okUpd.affected, 1);
      const latest = await repo.findOneOrFail({ where: { id: doc.id } });
      assert.equal(latest.version, 3);
      assert.equal(latest.title, 'Spec v3');
    } finally {
      await ds.destroy();
    }
  });

  it('invokes Entity Subscribers and enforces fail-closed multi-tenant scopes with unscoped escape hatch', async () => {
    const tenantAls = new AsyncLocalStorage();
    const events = [];

    const NoteEntity = defineEntity({
      name: 'Note',
      table: 'notes',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        tenantId: col.varchar(64).notNull(),
        body: col.text().notNull(),
        deletedAt: col.deletedAt(),
      },
    });

    const subscriber = {
      listenTo: () => NoteEntity,
      beforeInsert({ entity }) {
        events.push(`beforeInsert:${entity.body}`);
        entity.body = entity.body.trim();
      },
      afterInsert({ entity }) {
        events.push(`afterInsert:${entity.body}`);
      },
      beforeUpdate({ entity }) {
        events.push(`beforeUpdate:${entity.body}`);
      },
      afterUpdate({ entity }) {
        events.push(`afterUpdate:${entity.body}`);
      },
      beforeSoftRemove({ entity }) {
        events.push(`beforeSoftRemove:${entity.body}`);
      },
      beforeRemove({ entity }) {
        events.push(`beforeRemove:${entity.body}`);
      },
      afterRemove({ entity }) {
        events.push(`afterRemove:${entity.body}`);
      },
      afterLoad({ entity }) {
        events.push(`afterLoad:${entity.body}`);
      },
    };

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [NoteEntity],
      subscribers: [subscriber],
      scopes: {
        tenant: {
          appliesTo: (entity) => entity.hasColumn('tenantId'),
          where: () => ({ tenantId: tenantAls.getStore() }),
          beforeInsert: (row) => ({ ...row, tenantId: tenantAls.getStore() }),
        },
      },
      synchronize: true,
    });
    await ds.initialize();

    try {
      const repo = ds.getRepository(NoteEntity);

      // Fail-closed: calling find() or insert() without tenant context throws ScopeError!
      await assert.rejects(() => repo.find(), ScopeError);
      await assert.rejects(() => repo.save({ body: 'orphan' }), ScopeError);

      // Tenant A inserts & reads only Tenant A rows
      const noteA = await tenantAls.run('tenant-a', () => repo.save({ body: '  Hello A  ' }));
      assert.equal(noteA.tenantId, 'tenant-a');
      assert.equal(noteA.body, 'Hello A');

      // Tenant B inserts & sees only Tenant B rows
      const noteB = await tenantAls.run('tenant-b', () => repo.save({ body: 'Hello B' }));
      assert.equal(noteB.tenantId, 'tenant-b');

      const aRows = await tenantAls.run('tenant-a', () => repo.find());
      assert.equal(aRows.length, 1);
      assert.equal(aRows[0].id, noteA.id);

      // Tenant A cannot update or delete Tenant B's note
      const crossUpdate = await tenantAls.run('tenant-a', () =>
        repo.update(noteB.id, { body: 'Hacked' })
      );
      assert.equal(crossUpdate.affected, 0);

      // Explicit unscoped escape hatch for super-admin / system jobs
      const allNotes = await repo.find({ unscoped: ['tenant'] });
      assert.equal(allNotes.length, 2);

      // Update, softDelete, hardDelete trigger all subscriber hooks
      await tenantAls.run('tenant-a', async () => {
        await repo.save({ id: noteA.id, body: 'Hello A2' });
        await repo.softDelete(noteA.id);
        await repo.delete(noteA.id);
      });

      assert.ok(events.includes('beforeInsert:  Hello A  '));
      assert.ok(events.includes('afterInsert:Hello A'));
      assert.ok(events.includes('afterLoad:Hello A'));
      assert.ok(events.includes('beforeUpdate:Hello A2'));
      assert.ok(events.includes('afterUpdate:Hello A2'));
      assert.ok(events.includes('beforeSoftRemove:Hello A2'));
      assert.ok(events.includes('beforeRemove:Hello A2'));
      assert.ok(events.includes('afterRemove:Hello A2'));
    } finally {
      await ds.destroy();
    }
  });

  it('auto-parameterizes sql tagged template (SQL injection proof) and publishes diagnostics_channel telemetry', async () => {
    const ItemEntity = defineEntity({
      name: 'Item',
      table: 'items',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        name: col.varchar(100).notNull(),
        category: col.varchar(50).notNull(),
        amount: col.int().notNull(),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [ItemEntity],
      synchronize: true,
    });
    await ds.initialize();

    const telemetry = [];
    const unsubscribe = subscribeOrmQueries((msg) => telemetry.push(msg));

    try {
      const repo = ds.getRepository(ItemEntity);
      await repo.insert([
        { name: 'Widget', category: 'tools', amount: 10 },
        { name: 'Bolt', category: 'tools', amount: 25 },
        { name: 'Paint', category: 'supplies', amount: 40 },
      ]);

      // Malicious SQL injection payload safely bound as parameter!
      const evilInput = "tools' OR '1'='1";
      const safeRes = await ds.query(
        sql`SELECT ${sql.ident('name')} FROM ${sql.ident('items')} WHERE ${sql.ident('category')} = ${evilInput}`
      );
      assert.equal(safeRes.rows.length, 0);

      // sql.join + nested sql fragment + sql.raw
      const cats = ['tools', 'supplies'];
      const orderDir = sql.raw('DESC');
      const aggRes = await ds.query(
        sql`SELECT ${sql.ident('category')}, SUM(${sql.ident('amount')}) AS total
            FROM ${sql.ident('items')}
            WHERE ${sql.ident('category')} IN (${sql.join(cats, ', ')})
            GROUP BY ${sql.ident('category')}
            ORDER BY total ${orderDir}`
      );
      assert.deepStrictEqual(aggRes.rows, [
        { category: 'supplies', total: 40 },
        { category: 'tools', total: 35 },
      ]);

      // QueryBuilder with where/andWhere/orWhere/orderBy/skip/take/getManyAndCount/getRawMany
      const [qbRows, qbTotal] = await repo
        .createQueryBuilder('i')
        .where('i.category = :cat', { cat: 'tools' })
        .andWhere('i.amount >= :min', { min: 10 })
        .orderBy('i.amount', 'DESC')
        .skip(0)
        .take(1)
        .getManyAndCount();
      assert.equal(qbTotal, 2);
      assert.equal(qbRows.length, 1);
      assert.equal(qbRows[0].name, 'Bolt');

      const rawSummary = await repo
        .createQueryBuilder('i')
        .select(['i.category', 'COUNT(*) AS cnt'])
        .groupBy('i.category')
        .orderBy('i.category', 'ASC')
        .getRawMany();
      assert.deepStrictEqual(rawSummary, [
        { category: 'supplies', cnt: 1 },
        { category: 'tools', cnt: 2 },
      ]);

      // Live SQLite execution of `:...names` spread parameter + parameterized SqlFragment orderBy
      const liveSpreadRows = await repo
        .createQueryBuilder('i')
        .where('i.name IN (:...names)', { names: ['Widget', 'Paint'] })
        .orderBy(sql`CASE WHEN ${sql.ident('i', 'name')} = ${'Paint'} THEN 0 ELSE 1 END`, 'ASC')
        .getMany();
      assert.deepStrictEqual(
        liveSpreadRows.map((r) => r.name),
        ['Paint', 'Widget']
      );

      assert.ok(telemetry.length >= 5);
      assert.equal(telemetry[0].dialect, 'sqlite');
      assert.equal(typeof telemetry[0].durationMs, 'number');
    } finally {
      unsubscribe();
      await ds.destroy();
    }
  });

  it('supports adaptPgPool() and adaptMysql2Pool() external driver adapters without static external deps', async () => {
    const pgLog = [];
    const mockPgClient = {
      async query(text, params) {
        pgLog.push({ text, params });
        return { rows: [{ id: 1 }], rowCount: 1 };
      },
      release() {
        pgLog.push({ released: true });
      },
    };
    const mockPgPool = {
      async query(text, params) {
        pgLog.push({ pool: true, text, params });
        return { rows: [{ ok: 1 }], rowCount: 1 };
      },
      async connect() {
        return mockPgClient;
      },
      async end() {
        pgLog.push({ ended: true });
      },
    };

    const pgDriver = adaptPgPool(mockPgPool);
    assert.equal(pgDriver.dialect.name, 'postgres');
    assert.equal(await pgDriver.ping(), true);
    const pgConn = await pgDriver.acquireConnection();
    await pgConn.begin();
    await pgConn.savepoint('sp_1');
    await pgConn.releaseSavepoint('sp_1');
    await pgConn.commit();
    pgDriver.releaseConnection(pgConn);
    await pgDriver[Symbol.asyncDispose]();
    assert.ok(pgLog.some((e) => e.text === 'BEGIN'));
    assert.ok(pgLog.some((e) => e.text === 'COMMIT'));
    assert.ok(pgLog.some((e) => e.released === true));
    assert.ok(pgLog.some((e) => e.ended === true));

    const myLog = [];
    const mockMysqlConn = {
      async execute(text, params) {
        myLog.push({ text, params });
        return [{ affectedRows: 1, insertId: 42 }, []];
      },
      async query(text, params) {
        myLog.push({ q: text, params });
        return [[{ ok: 1 }], []];
      },
      async beginTransaction() {
        myLog.push({ begin: true });
      },
      async commit() {
        myLog.push({ commit: true });
      },
      async rollback() {
        myLog.push({ rollback: true });
      },
      release() {
        myLog.push({ released: true });
      },
    };
    const mockMysqlPool = {
      async execute(text, params) {
        myLog.push({ pool: true, text, params });
        return [[{ id: 7 }], []];
      },
      async getConnection() {
        return mockMysqlConn;
      },
      async end() {
        myLog.push({ ended: true });
      },
    };

    const myDriver = adaptMysql2Pool(mockMysqlPool);
    assert.equal(myDriver.dialect.name, 'mysql');
    const qRes = await myDriver.query('SELECT ? AS id', [7]);
    assert.deepStrictEqual(qRes.rows, [{ id: 7 }]);
    const myConn = await myDriver.acquireConnection();
    await myConn.begin();
    const exRes = await myConn.execute('INSERT INTO t VALUES (?)', ['x']);
    assert.equal(exRes.insertId, 42);
    await myConn.commit();
    myDriver.releaseConnection(myConn);
    await myDriver[Symbol.asyncDispose]();
    assert.ok(myLog.some((e) => e.begin === true));
    assert.ok(myLog.some((e) => e.commit === true));
    assert.ok(myLog.some((e) => e.ended === true));
  });

  it('generates dialect-specific SQL across PostgresDialect & MysqlDialect and blocks orderBy/prototype-pollution attacks', async () => {
    const EventEntity = defineEntity({
      name: 'Event',
      table: 'events',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        title: col.varchar(100).notNull(),
        score: col.int().default(0),
      },
    });

    // PostgresDialect SQL + SchemaBuilder DDL + QueryBuilder $1..$n + ILIKE + HAVING SqlFragment
    const pgDs = new DataSource({
      type: 'custom',
      driver: adaptPgPool({ async query() { return { rows: [], rowCount: 0 }; } }),
      entities: [EventEntity],
    });
    assert.ok(pgDs.dialect instanceof PostgresDialect);

    const pgBuilt = pgDs
      .getRepository(EventEntity)
      .createQueryBuilder('e')
      .where({ title: ilike('%launch%') })
      .andWhere('e.score >= :min', { min: 10 })
      .groupBy('e.title')
      .having(sql`COUNT(*) > ${2}`)
      .orderBy('e.score', 'DESC')
      .getSqlAndParameters();
    assert.ok(pgBuilt.sql.includes('"e"."title" ILIKE $1'));
    assert.ok(pgBuilt.sql.includes('"e"."score" >= $2'));
    assert.ok(pgBuilt.sql.includes('HAVING (COUNT(*) > $3)'));
    assert.deepStrictEqual(pgBuilt.params, ['%launch%', 10, 2]);

    const pgSb = new SchemaBuilder(pgDs.dialect);
    pgSb.createTable('events', (t) => {
      t.int('id').primaryKey().autoIncrement();
      t.varchar('title', 100).notNull();
    });
    assert.ok(pgSb.toSql()[0].sql.includes('"id" SERIAL PRIMARY KEY'));

    // MysqlDialect SQL + SchemaBuilder DDL + backtick quoting
    const myDs = new DataSource({
      type: 'custom',
      driver: adaptMysql2Pool({ async execute() { return [[], []]; } }),
      entities: [EventEntity],
    });
    assert.ok(myDs.dialect instanceof MysqlDialect);
    const myBuilt = myDs
      .getRepository(EventEntity)
      .createQueryBuilder('e')
      .where({ title: ilike('%launch%') })
      .getSqlAndParameters();
    assert.ok(myBuilt.sql.includes('LOWER(`e`.`title`) LIKE LOWER(?)'));
    const mySb = new SchemaBuilder(myDs.dialect);
    mySb.createTable('events', (t) => {
      t.int('id').primaryKey().autoIncrement();
      t.varchar('title', 100).notNull();
    });
    assert.ok(mySb.toSql()[0].sql.includes('`id` INT AUTO_INCREMENT PRIMARY KEY'));

    // Security: reject SQL injection in orderBy and prototype-pollution keys in setParameter
    const qb = pgDs.getRepository(EventEntity).createQueryBuilder('e');
    assert.throws(() => qb.orderBy('e.score; DROP TABLE events--').getSqlAndParameters());
    assert.throws(() => qb.setParameter('__proto__', { polluted: true }), TypeError);
    assert.throws(() => qb.setParameters(JSON.parse('{"__proto__": {"x": 1}}')), TypeError);

    // Regression: :...ids spread syntax + parameterized SqlFragment in orderBy/groupBy
    const spreadAndOrder = pgDs
      .getRepository(EventEntity)
      .createQueryBuilder('e')
      .where('e.id IN (:...ids)', { ids: [10, 20, 30] })
      .groupBy(sql`COALESCE(${sql.ident('e', 'title')}, ${'fallback'})`)
      .orderBy(sql`CASE WHEN ${sql.ident('e', 'title')} = ${'priority'} THEN 0 ELSE 1 END`, 'ASC')
      .getSqlAndParameters();
    assert.ok(spreadAndOrder.sql.includes('"e"."id" IN ($1, $2, $3)'));
    assert.ok(spreadAndOrder.sql.includes('GROUP BY COALESCE("e"."title", $4)'));
    assert.ok(spreadAndOrder.sql.includes('ORDER BY CASE WHEN "e"."title" = $5 THEN 0 ELSE 1 END ASC'));
    assert.deepStrictEqual(spreadAndOrder.params, [10, 20, 30, 'fallback', 'priority']);

    // Regression: buildColumnDdl handles SMALLSERIAL (PG) & SMALLINT (MySQL) without duplicating type
    const smallCol = { columnName: 'id', kind: 'smallint', primary: true, autoIncrement: true, nullable: false };
    assert.equal(
      buildColumnDdl(smallCol, {
        name: 'postgres',
        quoteIdent: (n) => `"${n}"`,
        mapColumnType: () => 'SMALLINT',
        autoIncrementClause: () => 'SMALLSERIAL PRIMARY KEY',
      }),
      '"id" SMALLSERIAL PRIMARY KEY'
    );
    assert.equal(
      buildColumnDdl(smallCol, {
        name: 'mysql',
        quoteIdent: (n) => `\`${n}\``,
        mapColumnType: () => 'SMALLINT',
        autoIncrementClause: () => 'SMALLINT AUTO_INCREMENT PRIMARY KEY',
      }),
      '`id` SMALLINT AUTO_INCREMENT PRIMARY KEY'
    );

    // Regression: serializeColumnValue preserves Date objects for MySQL binary protocol & ISO strings for SQLite/PG
    const sampleDate = new Date('2026-06-15T10:20:30.123Z');
    const mysqlSerializedDate = serializeColumnValue({ kind: 'datetime' }, sampleDate, myDs.dialect);
    assert.ok(mysqlSerializedDate instanceof Date);
    assert.equal(mysqlSerializedDate.toISOString(), '2026-06-15T10:20:30.123Z');
    const mysqlFromIso = serializeColumnValue({ kind: 'timestamp' }, '2026-06-15T10:20:30.123Z', myDs.dialect);
    assert.ok(mysqlFromIso instanceof Date);
    assert.equal(serializeColumnValue({ kind: 'timestamp' }, sampleDate, pgDs.dialect), '2026-06-15T10:20:30.123Z');

    // Regression: non-RETURNING (MySQL) insert also strips select(false) columns from returned object
    const SecretEntity = defineEntity({
      name: 'Secret',
      table: 'secrets',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        label: col.varchar(64).notNull(),
        tokenHash: col.text().notNull().select(false),
      },
    });
    const myInsertDs = new DataSource({
      type: 'custom',
      driver: adaptMysql2Pool({
        async execute() {
          return [{ affectedRows: 1, insertId: 77 }, []];
        },
      }),
      entities: [SecretEntity],
    });
    const insertedSecret = await myInsertDs.getRepository(SecretEntity).insert({
      label: 'api-key',
      tokenHash: 'hash$123',
    });
    assert.equal(insertedSecret.id, 77);
    assert.equal(insertedSecret.label, 'api-key');
    assert.equal(insertedSecret.tokenHash, undefined);
  });

  it('prevents full-table wipe on empty criteria ([], {}, { id: undefined }, or(), and(), sql.empty) in delete/softDelete/restore/update', async () => {
    const tenantAls = new AsyncLocalStorage();
    const RecordEntity = defineEntity({
      name: 'GuardRecord',
      table: 'guard_records',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        tenantId: col.varchar(32).notNull(),
        title: col.varchar(100).notNull(),
        deletedAt: col.deletedAt(),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [RecordEntity],
      scopes: {
        tenant: {
          appliesTo: (e) => e.hasColumn('tenantId'),
          where: () => ({ tenantId: tenantAls.getStore() }),
          beforeInsert: (row) => ({ ...row, tenantId: tenantAls.getStore() }),
        },
      },
      synchronize: true,
    });
    await ds.initialize();

    try {
      const repo = ds.getRepository(RecordEntity);
      await tenantAls.run('t1', async () => {
        await repo.insert([
          { title: 'Row 1' },
          { title: 'Row 2' },
        ]);

        // Empty array short-circuits cleanly to { affected: 0 }
        assert.deepStrictEqual(await repo.delete([]), { affected: 0 });
        assert.deepStrictEqual(await repo.softDelete([]), { affected: 0 });
        assert.deepStrictEqual(await repo.restore([]), { affected: 0 });
        assert.deepStrictEqual(await repo.update([], { title: 'Wiped' }), { affected: 0 });
        assert.equal(await repo.count(), 2);

        // Empty compiled user WHERE predicates MUST throw QueryError even when a tenant scope is active!
        const emptyCriteriaCases = [
          {},
          { id: undefined },
          [{}],
          or(),
          and(),
          sql.empty,
        ];
        for (const bad of emptyCriteriaCases) {
          await assert.rejects(() => repo.delete(bad), QueryError);
          await assert.rejects(() => repo.softDelete(bad), QueryError);
          await assert.rejects(() => repo.restore(bad), QueryError);
          await assert.rejects(() => repo.update(bad, { title: 'Mutated' }), QueryError);
        }

        // All rows remain completely untouched
        const rows = await repo.find({ order: { id: 'ASC' } });
        assert.deepStrictEqual(rows.map((r) => r.title), ['Row 1', 'Row 2']);
      });
    } finally {
      await ds.destroy();
    }
  });

  it('enforces optimistic locking in update() for or()/and()/sql criteria, rejects eq(undefined), increments version in upsert(), and reports stale/deleted rows in save()', async () => {
    const ArticleEntity = defineEntity({
      name: 'Article',
      table: 'articles',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        slug: col.varchar(64).notNull().unique(),
        title: col.varchar(120).notNull(),
        meta: col.json().nullable(),
        version: col.version(),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [ArticleEntity],
      synchronize: true,
    });
    await ds.initialize();

    try {
      const repo = ds.getRepository(ArticleEntity);
      const a = await repo.save({ slug: 'hello', title: 'v1', meta: 'raw-json-string' });
      assert.equal(a.version, 1);
      // JSON string primitive round-trips faithfully without losing quotes or breaking JSON.parse
      const loadedA = await repo.findOneBy({ id: a.id });
      assert.equal(loadedA.meta, 'raw-json-string');
      await repo.save({ id: a.id, meta: '123', version: 1 });
      const loadedNumStr = await repo.findOneBy({ id: a.id });
      assert.equal(loadedNumStr.meta, '123');
      assert.equal(typeof loadedNumStr.meta, 'string');
      assert.equal(loadedNumStr.version, 2);

      // Optimistic locking MUST NOT be bypassed when update() uses or(), and(), or sql`...` criteria!
      await assert.rejects(
        () => repo.update(or({ id: a.id }, { slug: 'other' }), { title: 'stale-or', version: 1 }),
        OptimisticLockError
      );
      await assert.rejects(
        () => repo.update(and({ id: a.id }, { slug: 'hello' }), { title: 'stale-and', version: 1 }),
        OptimisticLockError
      );
      await assert.rejects(
        () => repo.update(sql`${sql.ident('id')} = ${a.id}`, { title: 'stale-sql', version: 1 }),
        OptimisticLockError
      );

      // Matching version with or() succeeds and bumps version to 3
      const okOr = await repo.update(or({ id: a.id }, { slug: 'other' }), { title: 'v3-or', version: 2 });
      assert.equal(okOr.affected, 1);
      assert.equal((await repo.findOneBy({ id: a.id })).version, 3);

      // upsert() conflict increments version atomically instead of resetting version to 1!
      const upserted = await repo.upsert({ slug: 'hello', title: 'v4-upsert' }, ['slug']);
      assert.equal(upserted.version, 4);
      assert.equal(upserted.title, 'v4-upsert');

      // where-compiler eq(undefined) / ne(undefined) / like(undefined) throw QueryError instead of emitting col = NULL
      await assert.rejects(() => repo.find({ where: { slug: eq(undefined) } }), QueryError);
      await assert.rejects(() => repo.find({ where: { slug: ne(undefined) } }), QueryError);
      await assert.rejects(() => repo.find({ where: { slug: like(undefined) } }), QueryError);
      await assert.rejects(() => repo.find({ where: { slug: between('a', undefined) } }), QueryError);

      // _saveOne() detects concurrent deletion between existsCheck and UPDATE (throws EntityNotFoundError)
      const beforeDelSub = {
        listenTo: () => ArticleEntity,
        async beforeUpdate({ entity }) {
          if (entity.title === 'trigger-concurrent-delete') {
            await ds.execute('DELETE FROM "articles" WHERE "id" = ?', [entity.id]);
          }
        },
      };
      ds.addSubscriber(beforeDelSub);
      await assert.rejects(
        () => repo.save({ id: a.id, title: 'trigger-concurrent-delete', version: 4 }),
        EntityNotFoundError
      );
      ds.removeSubscriber(beforeDelSub);
    } finally {
      await ds.destroy();
    }
  });

  it('handles composite PKs, .select() without PK, escaped "" & NOT IN ([]) in QueryBuilder, @Entity({ schema }), circular FK retry, decimal validation & adapter safety', async () => {
    // 1. Composite PK save(), find(), QueryBuilder getMany() & getCount(), .select() without PK, escaped "" & NOT IN ([])
    const MembershipEntity = defineEntity({
      name: 'Membership',
      table: 'memberships',
      columns: {
        tenantId: col.varchar(32).primaryKey(),
        userId: col.varchar(32).primaryKey(),
        role: col.varchar(32).notNull(),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [MembershipEntity],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const repo = ds.getRepository(MembershipEntity);
      await repo.save({ tenantId: 't1', userId: 'u1', role: 'viewer' });
      await repo.save({ tenantId: 't1', userId: 'u2', role: 'editor' });
      await repo.save({ tenantId: 't2', userId: 'u1', role: 'admin' });
      // Updating composite PK updates only (t1, u1), not (t1, u2)!
      const updated = await repo.save({ tenantId: 't1', userId: 'u1', role: 'owner' });
      assert.equal(updated.role, 'owner');
      const all = await repo.createQueryBuilder('m').orderBy('m.tenantId', 'ASC').addOrderBy('m.userId', 'ASC').getMany();
      assert.equal(all.length, 3);
      assert.equal(all[0].role, 'owner');
      assert.equal(all[1].role, 'editor');
      assert.equal(all[2].role, 'admin');

      // .select() without PK columns MUST NOT collapse rows into 1 entity!
      const rolesOnly = await repo.createQueryBuilder('m').select(['m.role']).orderBy('m.role', 'ASC').getMany();
      assert.equal(rolesOnly.length, 3);
      assert.deepStrictEqual(rolesOnly.map((r) => r.role), ['admin', 'editor', 'owner']);

      // QueryBuilder NOT IN (:...empty) matches ALL rows (not 0 rows from NOT IN (NULL)!)
      const notInEmpty = await repo.createQueryBuilder('m').where('m.role NOT IN (:...roles)', { roles: [] }).getMany();
      assert.equal(notInEmpty.length, 3);
      const inEmpty = await repo.createQueryBuilder('m').where('m.role IN (:...roles)', { roles: [] }).getMany();
      assert.equal(inEmpty.length, 0);
      const negatedInEmpty = await repo.createQueryBuilder('m').where('NOT (m.role IN (:...roles))', { roles: [] }).getMany();
      assert.equal(negatedInEmpty.length, 3);

      // QueryBuilder escaped "" inside double-quoted identifier does not corrupt following :param
      const escSql = repo
        .createQueryBuilder('m')
        .where('"m"."role" = :role AND "weird""ident" IS NOT NULL', { role: 'owner' })
        .getSqlAndParameters();
      assert.ok(escSql.sql.includes('"weird""ident" IS NOT NULL'));
      assert.deepStrictEqual(escSql.params, ['owner']);

      // QueryBuilder take(NaN) / skip(NaN) throw RangeError
      assert.throws(() => repo.createQueryBuilder('m').take(Number.NaN), RangeError);
      assert.throws(() => repo.createQueryBuilder('m').skip(Number.NaN), RangeError);
    } finally {
      await ds.destroy();
    }

    // 2. @Entity({ schema }) SQL emission in Repository & QueryBuilder
    const SchemaEventEntity = defineEntity({
      name: 'SchemaEvent',
      table: 'events',
      schema: 'analytics',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        name: col.varchar(64).notNull(),
      },
    });
    const pgSqlLog = [];
    const pgMockDs = new DataSource({
      type: 'custom',
      driver: adaptPgPool({
        async query(text, params) {
          pgSqlLog.push({ text, params });
          return { rows: [], rowCount: 0 };
        },
      }),
      entities: [SchemaEventEntity],
    });
    await pgMockDs.getRepository(SchemaEventEntity).find();
    assert.ok(pgSqlLog[0].text.includes('FROM "analytics"."events"'));
    const qbSql = pgMockDs.getRepository(SchemaEventEntity).createQueryBuilder('e').getSqlAndParameters();
    assert.ok(qbSql.sql.includes('FROM "analytics"."events" AS "e"'));

    // 3. ensureRelationsFinalized() retries when circular target becomes defined later
    let LateTarget;
    const EarlySource = defineEntity({
      name: 'EarlySource',
      table: 'early_sources',
      columns: { id: col.int().primaryKey() },
      relations: (r) => ({
        late: r.manyToOne(() => LateTarget, { foreignKey: 'lateId' }),
      }),
    });
    // Called while LateTarget is still undefined: must NOT freeze broken FK permanently
    EarlySource.ensureRelationsFinalized();
    assert.equal(EarlySource.getColumn('lateId').references, null);
    LateTarget = defineEntity({
      name: 'LateTarget',
      table: 'late_targets',
      columns: { id: col.bigint().primaryKey() },
    });
    // Retry now resolves target PK kind ('bigint') and references!
    EarlySource.ensureRelationsFinalized();
    assert.equal(EarlySource.getColumn('lateId').kind, 'bigint');
    assert.equal(EarlySource.getColumn('lateId').references?.table, 'late_targets');

    // 4. schema-interop decimal validation rejects arbitrary strings / NaN / Infinity / out-of-bounds
    const PriceEntity = defineEntity({
      name: 'Price',
      table: 'prices',
      columns: {
        id: col.int().primaryKey(),
        amount: col.decimal(6, 2),
      },
    });
    const priceSchema = PriceEntity.toSchema().pick(['amount']);
    assert.equal(priceSchema.safeParse({ amount: '9999.99' }).ok, true);
    assert.equal(priceSchema.safeParse({ amount: '-42.5' }).ok, true);
    assert.equal(priceSchema.safeParse({ amount: 12.5 }).ok, true);
    assert.equal(priceSchema.safeParse({ amount: 'not-a-number' }).ok, false);
    assert.equal(priceSchema.safeParse({ amount: 'NaN' }).ok, false);
    assert.equal(priceSchema.safeParse({ amount: 'Infinity' }).ok, false);
    assert.equal(priceSchema.safeParse({ amount: Number.POSITIVE_INFINITY }).ok, false);
    assert.equal(priceSchema.safeParse({ amount: '10000.00' }).ok, false);
    assert.equal(priceSchema.safeParse({ amount: '1.234' }).ok, false);
    assert.equal(priceSchema.safeParse({ amount: 1e-5 }).ok, false);

    // 5. adaptPgPool & adaptMysql2Pool enforce isolationLevel allowlist and prevent double-release
    let pgReleases = 0;
    const pgIsoLog = [];
    const pgPoolDriver = adaptPgPool({
      async connect() {
        return {
          async query(text) { pgIsoLog.push(text); return { rows: [], rowCount: 0 }; },
          release() { pgReleases += 1; },
        };
      },
      async query() { return { rows: [], rowCount: 0 }; },
      async end() {},
    });
    const pConn = await pgPoolDriver.acquireConnection();
    await assert.rejects(() => pConn.begin({ isolationLevel: 'SERIALIZABLE; DROP TABLE x' }), /Invalid transaction isolation level/i);
    await pConn.begin({ isolationLevel: 'SERIALIZABLE' });
    assert.ok(pgIsoLog.includes('BEGIN ISOLATION LEVEL SERIALIZABLE'));
    await pConn.commit();
    pgPoolDriver.releaseConnection(pConn);
    pgPoolDriver.releaseConnection(pConn); // duplicate release must be a safe no-op!
    assert.equal(pgReleases, 1);
    await assert.rejects(() => pConn.query('SELECT 1'), /released/i);

    let myReleases = 0;
    const myIsoLog = [];
    const myPoolDriver = adaptMysql2Pool({
      async getConnection() {
        return {
          async execute(text) { myIsoLog.push(text); return [[], []]; },
          async query(text) { myIsoLog.push(text); return [[], []]; },
          async beginTransaction() { myIsoLog.push('BEGIN'); },
          async commit() {},
          async rollback() {},
          release() { myReleases += 1; },
        };
      },
      async execute() { return [[], []]; },
      async end() {},
    });
    const mConn = await myPoolDriver.acquireConnection();
    await assert.rejects(() => mConn.begin({ isolationLevel: 'INVALID LEVEL' }), /Invalid transaction isolation level/i);
    await mConn.begin({ isolationLevel: 'REPEATABLE READ' });
    assert.ok(myIsoLog.includes('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ'));
    await mConn.commit();
    await mConn[Symbol.asyncDispose]();
    myPoolDriver.releaseConnection(mConn); // already released via asyncDispose!
    assert.equal(myReleases, 1);

    // 6. QueryBuilder.select()/addSelect() rejects raw SQL injection while allowing safe aggregates, SqlFragment & selectRaw()
    const injQb = pgMockDs.getRepository(SchemaEventEntity).createQueryBuilder('e');
    assert.throws(() => injQb.select('1; DROP TABLE events; --').getSqlAndParameters(), QueryError);
    assert.throws(() => injQb.addSelect('e.name -- comment').getSqlAndParameters(), QueryError);
    const rawOk = pgMockDs
      .getRepository(SchemaEventEntity)
      .createQueryBuilder('e')
      .select(['e.name', 'COUNT(*) AS total'])
      .addSelect(sql`COALESCE(${sql.ident('e', 'name')}, ${'anon'}) AS display_name`)
      .selectRaw('1 AS one')
      .getSqlAndParameters();
    assert.ok(rawOk.sql.includes('SELECT 1 AS one'));

    // 7. Mutable static column default (e.g. col.json().default([])) is cloned per entity instance
    const TaggedEntity = defineEntity({
      name: 'Tagged',
      table: 'tagged',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        tags: col.json().default([]),
      },
    });
    const tagDs = new DataSource({ type: 'sqlite', database: ':memory:', entities: [TaggedEntity], synchronize: true });
    await tagDs.initialize();
    try {
      const tagRepo = tagDs.getRepository(TaggedEntity);
      const t1 = tagRepo.create({});
      const t2 = tagRepo.create({});
      t1.tags.push('first');
      assert.deepStrictEqual(t2.tags, []);
      assert.notEqual(t1.tags, t2.tags);
    } finally {
      await tagDs.destroy();
    }

    // 8. Pool adapters rollback dirty uncommitted transactions upon releaseConnection()
    const pgDirtyLog = [];
    const pgDirtyDriver = adaptPgPool({
      async connect() {
        return {
          async query(text) { pgDirtyLog.push(text); return { rows: [], rowCount: 0 }; },
          release(err) { pgDirtyLog.push(err ? 'destroy' : 'release'); },
        };
      },
      async query() { return { rows: [], rowCount: 0 }; },
      async end() {},
    });
    const dirtyPg = await pgDirtyDriver.acquireConnection();
    await dirtyPg.begin();
    await pgDirtyDriver.releaseConnection(dirtyPg);
    assert.ok(pgDirtyLog.includes('ROLLBACK'));
    assert.ok(pgDirtyLog.includes('release'));
  });

  it('enforces fail-closed scopes recursively (arrays, and/or, {}, eq(undefined)/eq(null), sql.empty) and protects multi-tenant upsert across SQLite, Postgres, and MySQL', async () => {
    const tenantAls = new AsyncLocalStorage();
    const ScopedDoc = defineEntity({
      name: 'ScopedDoc',
      table: 'scoped_docs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        tenantId: col.varchar(32).notNull(),
        code: col.varchar(64).notNull().unique(),
        body: col.text().notNull(),
        version: col.version(),
        deletedAt: col.deletedAt(),
      },
    });

    // 1. Recursive fail-closed scope validation across all condition shapes
    let scopeCondFactory = () => ({ tenantId: undefined });
    const badScopeDs = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [ScopedDoc],
      scopes: {
        tenant: {
          appliesTo: (e) => e.hasColumn('tenantId'),
          where: () => scopeCondFactory(),
        },
      },
      synchronize: true,
    });
    await badScopeDs.initialize();
    try {
      const repo = badScopeDs.getRepository(ScopedDoc);
      const invalidScopes = [
        () => undefined,
        () => null,
        () => ({}),
        () => [],
        () => [{}],
        () => [{ tenantId: undefined }],
        () => [{ tenantId: 't1' }, {}],
        () => and(),
        () => or(),
        () => and({ tenantId: undefined }),
        () => or({ tenantId: 't1' }, { tenantId: undefined }),
        () => ({ tenantId: eq(undefined) }),
        () => ({ tenantId: eq(null) }),
        () => ({ tenantId: not(eq(undefined)) }),
        () => ({ tenantId: inList([undefined]) }),
        () => sql.empty,
        () => sql`   `,
        () => sql`tenant_id = ${undefined}`,
        () => ({ $or: [] }),
        () => ({ $and: [{}] }),
      ];
      for (const factory of invalidScopes) {
        scopeCondFactory = factory;
        await assert.rejects(() => repo.find(), ScopeError);
        await assert.rejects(() => repo.createQueryBuilder('d').getMany(), ScopeError);
      }
    } finally {
      await badScopeDs.destroy();
    }

    // 2. Multi-tenant upsert protection on SQLite + beforeUpdate hook + ownership immutability
    const hookEvents = [];
    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [ScopedDoc],
      subscribers: [
        {
          listenTo: () => ScopedDoc,
          beforeInsert({ entity }) {
            hookEvents.push(`sub.beforeInsert:${entity.code}`);
          },
          afterInsert({ entity }) {
            hookEvents.push(`sub.afterInsert:${entity.code}`);
          },
        },
      ],
      scopes: {
        tenant: {
          appliesTo: (e) => e.hasColumn('tenantId'),
          where: () => ({ tenantId: tenantAls.getStore() }),
          beforeInsert: (row) => {
            hookEvents.push(`scope.beforeInsert:${tenantAls.getStore()}`);
            return { ...row, tenantId: tenantAls.getStore() };
          },
          beforeUpdate: (row) => {
            hookEvents.push(`scope.beforeUpdate:${tenantAls.getStore()}`);
            return { ...row, tenantId: tenantAls.getStore() };
          },
        },
      },
      synchronize: true,
    });
    await ds.initialize();
    try {
      const repo = ds.getRepository(ScopedDoc);
      const docB = await tenantAls.run('tenant-b', () =>
        repo.insert({ code: 'SHARED-CODE', body: 'Tenant B secret' })
      );
      assert.equal(docB.tenantId, 'tenant-b');

      // Tenant A attempts upsert on Tenant B's unique code -> MUST NOT overwrite or hijack Tenant B's row!
      const crossRes = await tenantAls.run('tenant-a', () =>
        repo.upsert({ code: 'SHARED-CODE', body: 'Hijacked by A' }, ['code'])
      );
      assert.equal(crossRes, null);
      assert.ok(hookEvents.includes('scope.beforeUpdate:tenant-a'));
      assert.ok(hookEvents.includes('sub.beforeInsert:SHARED-CODE'));

      // Verify Tenant B's row is completely intact
      const stillB = await tenantAls.run('tenant-b', () => repo.findOneBy({ code: 'SHARED-CODE' }));
      assert.ok(stillB);
      assert.equal(stillB.tenantId, 'tenant-b');
      assert.equal(stillB.body, 'Tenant B secret');
      assert.equal(stillB.version, 1);

      // Tenant B CAN upsert its own row cleanly (and version increments to 2)
      const updatedB = await tenantAls.run('tenant-b', () =>
        repo.upsert({ code: 'SHARED-CODE', body: 'Tenant B updated' }, ['code'])
      );
      assert.ok(updatedB);
      assert.equal(updatedB.body, 'Tenant B updated');
      assert.equal(updatedB.tenantId, 'tenant-b');
      assert.equal(updatedB.version, 2);
      assert.ok(hookEvents.includes('sub.afterInsert:SHARED-CODE'));
    } finally {
      await ds.destroy();
    }

    // 3. Postgres scoped upsert SQL appends table-qualified WHERE and excludes tenant_id from SET
    const pgSql = [];
    const pgDs = new DataSource({
      type: 'custom',
      driver: adaptPgPool({
        async query(text, params) {
          pgSql.push({ text, params });
          return { rows: [], rowCount: 0 };
        },
      }),
      entities: [ScopedDoc],
      scopes: {
        tenant: {
          appliesTo: (e) => e.hasColumn('tenantId'),
          where: () => ({ tenantId: 'pg-t1' }),
          beforeInsert: (row) => ({ ...row, tenantId: 'pg-t1' }),
        },
      },
    });
    await pgDs.getRepository(ScopedDoc).upsert({ code: 'PG-1', body: 'hello' }, ['code']);
    assert.ok(pgSql[0].text.includes('ON CONFLICT ("code") DO UPDATE SET'));
    assert.ok(!pgSql[0].text.includes('"tenant_id" = EXCLUDED."tenant_id"'));
    assert.ok(pgSql[0].text.includes('WHERE ("scoped_docs"."deleted_at" IS NULL) AND ("scoped_docs"."tenant_id" = $'));

    // 4. MySQL scoped upsert rejects missing tenant_id in conflictPaths, rejects active built-in softDelete scope,
    //    and allows when tenantId is included + withDeleted: true or unscoped/withoutScopes
    const mySqlLog = [];
    const myDs = new DataSource({
      type: 'custom',
      driver: adaptMysql2Pool({
        async execute(text, params) {
          mySqlLog.push({ text, params });
          return [{ affectedRows: 1, insertId: 1 }, []];
        },
      }),
      entities: [ScopedDoc],
      scopes: {
        tenant: {
          appliesTo: (e) => e.hasColumn('tenantId'),
          where: () => ({ tenantId: 'my-t1' }),
          beforeInsert: (row) => ({ ...row, tenantId: 'my-t1' }),
        },
      },
    });
    const myRepo = myDs.getRepository(ScopedDoc);
    await assert.rejects(() => myRepo.upsert({ code: 'M-1', body: 'hi' }, ['code']), ScopeError);
    // Built-in softDelete scope also blocks unsafe MySQL upsert unless withDeleted / withoutScopes opts out
    await assert.rejects(
      () => myRepo.upsert({ code: 'M-1', body: 'hi' }, ['tenantId', 'code']),
      (err) => err instanceof ScopeError && err.scopeName === 'softDelete'
    );
    // Allowed when tenantId is included in conflictPaths AND withDeleted: true (and tenant_id/deleted_at excluded from UPDATE SET)
    await myRepo.upsert({ code: 'M-1', body: 'hi' }, ['tenantId', 'code'], { withDeleted: true });
    const myUpsertSql = mySqlLog.find((e) => e.text.includes('ON DUPLICATE KEY UPDATE'));
    assert.ok(myUpsertSql);
    assert.ok(!myUpsertSql.text.includes('`tenant_id` = VALUES(`tenant_id`)'));
    assert.ok(!myUpsertSql.text.includes('`deleted_at` = VALUES(`deleted_at`)'));
    // Allowed when explicitly unscoped or withoutScopes
    await myRepo.upsert({ tenantId: 'my-t1', code: 'M-2', body: 'hi' }, ['code'], { withoutScopes: true });
  });

  it('hardens QueryBuilder (GROUP BY/HAVING count, HAVING parens, array non-spread, empty IN compound/multi-item, param isolation, $, getOne/getRawOne, hyphen alias, dup alias, all-null root)', async () => {
    const MetricEntity = defineEntity({
      name: 'Metric',
      table: 'metric-items',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        group$key: col.varchar(32).notNull(),
        tag: col.varchar(32).nullable(),
        a: col.int().notNull().default(0),
        b: col.int().notNull().default(0),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [MetricEntity],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const repo = ds.getRepository(MetricEntity);
      await repo.insert([
        { group$key: 'g1', tag: null, a: 1, b: 2 },
        { group$key: 'g1', tag: 'x', a: 3, b: 4 },
        { group$key: 'g2', tag: null, a: 5, b: 6 },
        { group$key: 'g3', tag: 'y', a: 10, b: 20 },
      ]);

      // Default alias sanitized for hyphenated table name (`metric-items` -> `metric_items`)
      const defaultQb = repo.createQueryBuilder();
      assert.ok(defaultQb.getSqlAndParameters().sql.includes('AS "metric_items"'));

      // getCount() with GROUP BY & HAVING wraps in subquery and returns exact group count (2 groups: g1, g3 or g1, g2)
      const groupedCount = await repo
        .createQueryBuilder('m')
        .groupBy('m.group$key')
        .having('SUM(m.a) >= :minSum', { minSum: 4 })
        .getCount();
      assert.equal(groupedCount, 3); // g1 (4), g2 (5), g3 (10)

      // Multiple HAVING clauses are individually parenthesized so OR cannot leak precedence
      const multiHaving = repo
        .createQueryBuilder('m')
        .select(['m.group$key', 'SUM(m.a) AS total$a'])
        .groupBy('m.group$key')
        .having('SUM(m.a) = :x OR SUM(m.a) = :y', { x: 4, y: 5 })
        .having('COUNT(*) > :c', { c: 1 })
        .getSqlAndParameters();
      assert.ok(multiHaving.sql.includes('HAVING (SUM("m"."a") = ? OR SUM("m"."a") = ?) AND (COUNT(*) > ?)'));
      assert.equal((await repo.createQueryBuilder('m').groupBy('m.group$key').having('SUM(m.a) = :x OR SUM(m.a) = :y', { x: 4, y: 5 }).having('COUNT(*) > :c', { c: 1 }).getCount()), 1);

      // Per-clause param isolation: reusing `:v` across where() & andWhere() does NOT clobber
      const isolatedRows = await repo
        .createQueryBuilder('m')
        .where('m.group$key = :v', { v: 'g1' })
        .andWhere('m.a = :v', { v: 3 })
        .getMany();
      assert.equal(isolatedRows.length, 1);
      assert.equal(isolatedRows[0].b, 4);

      // Array parameter outside IN without spread does NOT expand (binds single array parameter)
      const nonSpreadBuilt = repo
        .createQueryBuilder('m')
        .where('m.tag = :arr', { arr: ['a', 'b'] })
        .getSqlAndParameters();
      assert.ok(nonSpreadBuilt.sql.includes('"m"."tag" = ?'));
      assert.deepStrictEqual(nonSpreadBuilt.params, [['a', 'b']]);

      // Empty IN (:...ids) on compound LHS (`m.a + m.b`) and multi-item lists
      const compoundEmpty = await repo
        .createQueryBuilder('m')
        .where('m.a + m.b IN (:...vals)', { vals: [] })
        .getMany();
      assert.equal(compoundEmpty.length, 0);

      const compoundNotInEmpty = await repo
        .createQueryBuilder('m')
        .where('m.a + m.b NOT IN (:...vals)', { vals: [] })
        .getMany();
      assert.equal(compoundNotInEmpty.length, 4);

      const multiItemTrailing = await repo
        .createQueryBuilder('m')
        .where("m.group$key IN ('g1', :...extra)", { extra: [] })
        .getMany();
      assert.equal(multiItemTrailing.length, 2);

      const multiItemLeading = await repo
        .createQueryBuilder('m')
        .where("m.group$key NOT IN (:...extra, 'g1')", { extra: [] })
        .getMany();
      assert.equal(multiItemLeading.length, 2);

      const multiItemBothEmpty = await repo
        .createQueryBuilder('m')
        .where('m.group$key NOT IN (:...a, :...b)', { a: [], b: [] })
        .getMany();
      assert.equal(multiItemBothEmpty.length, 4);

      // Root entity with all-null selected column hydrates as { tag: null } instead of crashing
      const nullOnly = await repo
        .createQueryBuilder('m')
        .select(['m.tag'])
        .where('m.tag IS NULL')
        .getMany();
      assert.equal(nullOnly.length, 2);
      assert.deepStrictEqual(nullOnly, [{ tag: null }, { tag: null }]);

      // getOne() does NOT mutate this._take on reusable QueryBuilder
      const reusableQb = repo.createQueryBuilder('m').orderBy('m.id', 'ASC');
      const first = await reusableQb.getOne();
      assert.equal(first.id, 1);
      const allAfterGetOne = await reusableQb.getMany();
      assert.equal(allAfterGetOne.length, 4);

      // getRawOne() applies LIMIT 1 in SQL
      const rawSqls = [];
      const unsub = subscribeOrmQueries((ev) => rawSqls.push(ev.sql));
      try {
        const rawOne = await repo.createQueryBuilder('m').orderBy('m.id', 'ASC').getRawOne();
        assert.equal(rawOne.id, 1);
      } finally {
        unsub();
      }
      assert.ok(rawSqls[0].includes('LIMIT 1'));

      // Duplicate join alias rejected (cannot reuse root alias)
      assert.throws(() => repo.createQueryBuilder('m').leftJoin('m.anything', 'm'), QueryError);

      // relations: { toString: true } throws clean QueryError (Object.create(null) protection)
      await assert.rejects(() => repo.find({ relations: { toString: true } }), QueryError);
      // Falsy relations entries are safely filtered out
      const withFalsyRel = await repo.find({ relations: { nonexistent: false } });
      assert.equal(withFalsyRel.length, 4);
    } finally {
      await ds.destroy();
    }
  });

  it('hardens Repository mutations, dialects, serialization, namingStrategy, DataSource options & sql.join', async () => {
    // 1. Optimistic locking: reject null/NaN version, fall back to version+1 on gte(), increment version on softDelete & restore
    const LockDoc = defineEntity({
      name: 'LockDoc',
      table: 'lock_docs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        title: col.varchar(64).notNull(),
        version: col.version(),
        deletedAt: col.deletedAt(),
      },
    });
    const AutoOnly = defineEntity({
      name: 'AutoOnly',
      table: 'auto_only',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [LockDoc, AutoOnly],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const repo = ds.getRepository(LockDoc);
      const doc = await repo.insert({ title: 'init' });
      assert.equal(doc.version, 1);

      await assert.rejects(() => repo.update({ id: doc.id, version: null }, { title: 'bad' }), QueryError);
      await assert.rejects(() => repo.update({ id: doc.id, version: Number.NaN }, { title: 'bad' }), QueryError);
      await assert.rejects(() => repo.update({ id: doc.id, version: eq(null) }, { title: 'bad' }), QueryError);
      await assert.rejects(() => repo.update(doc.id, { title: 'bad', version: null }), QueryError);
      await assert.rejects(() => repo.update(doc.id, { title: 'bad', version: Number.NaN }), QueryError);

      // gte() on version falls back to atomic `version = version + 1`
      const gteRes = await repo.update({ id: doc.id, version: gte(1) }, { title: 'v2' });
      assert.equal(gteRes.affected, 1);
      assert.equal((await repo.findOneBy({ id: doc.id })).version, 2);

      // softDelete() and restore() increment @VersionColumn
      await repo.softDelete(doc.id);
      const softDeleted = await repo.findOne({ where: { id: doc.id }, withDeleted: true });
      assert.equal(softDeleted.version, 3);
      await repo.restore(doc.id);
      const restored = await repo.findOneBy({ id: doc.id });
      assert.equal(restored.version, 4);

      // Empty-column INSERT uses `DEFAULT VALUES` on SQLite
      const autoRow = await ds.getRepository(AutoOnly).insert({});
      assert.equal(autoRow.id, 1);
    } finally {
      await ds.destroy();
    }

    // 2. MySQL non-RETURNING behaviors: empty insert `() VALUES ()`, nullable cols initialized to null,
    //    no-op save() doesn't falsely throw EntityNotFoundError, and no double JSON.parse on payload or native JSON wire fields!
    const MyEntity = defineEntity({
      name: 'MyRec',
      table: 'my_recs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        note: col.varchar(64).nullable(),
        meta: col.json().nullable(),
      },
    });
    const myLog = [];
    let endCalls = 0;
    const myPool = {
      async execute(text, params) {
        myLog.push({ text, params });
        if (text.startsWith('INSERT INTO `auto_only`')) return [{ affectedRows: 1, insertId: 5 }, []];
        if (text.startsWith('INSERT INTO `my_recs`')) return [{ affectedRows: 1, insertId: 10 }, []];
        if (text.startsWith('UPDATE `my_recs`')) return [{ affectedRows: 0 }, []]; // MySQL no-op update!
        if (text.startsWith('SELECT')) {
          return [
            [{ id: 10, note: null, meta: '123' }],
            [
              { name: 'id', columnType: 0x03 },
              { name: 'note', columnType: 0xfd },
              { name: 'meta', columnType: 0xf5 }, // MYSQL_TYPE_JSON -> already decoded by wire driver!
            ],
          ];
        }
        return [[], []];
      },
      async end() {
        endCalls += 1;
      },
    };
    const myDs = new DataSource({
      type: 'custom',
      driver: adaptMysql2Pool(myPool),
      entities: [MyEntity, AutoOnly],
    });
    await myDs.initialize();
    const myAuto = await myDs.getRepository(AutoOnly).insert({});
    assert.equal(myAuto.id, 5);
    assert.ok(myLog.some((e) => e.text.includes('INSERT INTO `auto_only` () VALUES ()')));

    const myInserted = await myDs.getRepository(MyEntity).insert({ meta: '123' });
    assert.equal(myInserted.note, null);
    assert.equal(myInserted.meta, '123');
    assert.equal(typeof myInserted.meta, 'string');

    // No-op MySQL save() succeeds instead of throwing EntityNotFoundError
    const mySaved = await myDs.getRepository(MyEntity).save({ id: 10, note: null });
    assert.equal(mySaved.id, 10);
    assert.equal(mySaved.meta, '123');
    assert.equal(typeof mySaved.meta, 'string');

    // DataSource.destroy() is idempotent (does not call pool.end() twice)
    await myDs.destroy();
    await myDs.destroy();
    assert.equal(endCalls, 1);

    // 3. Explicit namingStrategy preserved on EntityMetadata even on default snake_case DataSource
    const AsIsEntity = defineEntity({
      name: 'LegacyRow',
      table: 'LegacyRows',
      namingStrategy: 'asis',
      columns: { firstName: col.varchar(64) },
    });
    const snakeDs = new DataSource({ type: 'sqlite', database: ':memory:', entities: [AsIsEntity] });
    assert.equal(snakeDs.getEntityMetadata(AsIsEntity).getColumn('firstName').columnName, 'firstName');

    // 4. Dialects hardening: isSafeInteger, empty conflictCols, nativeType validation, SQLite placeholder >= 1
    const sqd = new SqliteDialect();
    const pgd = new PostgresDialect();
    const myd = new MysqlDialect();
    assert.throws(() => sqd.placeholder(0), RangeError);
    assert.throws(() => sqd.placeholder(1.5), RangeError);
    assert.throws(() => sqd.limitOffset(Number.MAX_SAFE_INTEGER + 1, 0), RangeError);
    assert.throws(() => pgd.limitOffset(Number.MAX_SAFE_INTEGER + 1, 0), RangeError);
    assert.throws(() => myd.limitOffset(Number.MAX_SAFE_INTEGER + 1, 0), RangeError);
    assert.throws(() => sqd.upsertClause([], ['name']), RangeError);
    assert.throws(() => pgd.upsertClause([], ['name']), RangeError);
    assert.equal(sqd.mapColumnType({ nativeType: 'VARCHAR(64)' }), 'VARCHAR(64)');
    assert.equal(pgd.mapColumnType({ nativeType: 'VECTOR(1536)' }), 'VECTOR(1536)');
    assert.equal(myd.mapColumnType({ nativeType: 'BIGINT UNSIGNED' }), 'BIGINT UNSIGNED');
    assert.throws(() => sqd.mapColumnType({ nativeType: 'TEXT; DROP TABLE users--' }), RangeError);
    assert.throws(() => pgd.mapColumnType({ nativeType: 'TEXT DEFAULT (SELECT 1)' }), RangeError);
    assert.throws(() => myd.mapColumnType({ nativeType: 'INT REFERENCES other(id)' }), RangeError);

    // 5. Numeric serialization rejects NaN / Infinity / non-safe integer bigint
    assert.throws(() => serializeColumnValue({ kind: 'int' }, Number.NaN, sqd), RangeError);
    assert.throws(() => serializeColumnValue({ kind: 'float' }, Number.POSITIVE_INFINITY, sqd), RangeError);
    assert.throws(() => serializeColumnValue({ kind: 'decimal', scale: 2 }, Number.NaN, sqd), RangeError);
    assert.throws(() => serializeColumnValue({ kind: 'decimal', scale: 2 }, 'Infinity', sqd), RangeError);
    assert.throws(() => serializeColumnValue({ kind: 'bigint' }, 1.5, sqd), RangeError);

    // 6. DataSource forwards applicationName, typeParsers, charset, keepAlive to drivers
    const customParsers = { 1000: (raw) => raw };
    const pgFwd = new DataSource({
      type: 'postgres',
      applicationName: 'erp-worker',
      typeParsers: customParsers,
      keepAlive: false,
    });
    assert.equal(pgFwd.driver.config.applicationName, 'erp-worker');
    assert.equal(pgFwd.driver.config.typeParsers, customParsers);
    assert.equal(pgFwd.driver.config.keepAlive, false);

    const myFwd = new DataSource({
      type: 'mysql',
      charset: 'utf8mb4_unicode_ci',
      keepAlive: false,
    });
    assert.equal(myFwd.driver.config.charsetNumber, 224);
    assert.equal(myFwd.driver.config.keepAlive, false);

    // 7. sql.join validates separator & OrmError subclasses construct cleanly
    assert.throws(() => sql.join([1, 2], null), TypeError);
    assert.throws(() => sql.join([1, 2], 123), TypeError);
    assert.equal(new OrmError('e').code, 'ORM_ERROR');
    assert.equal(new MigrationError('m', { migrationName: 'x' }).migrationName, 'x');
    assert.equal(new TransactionError('t').code, 'TRANSACTION_ERROR');
    assert.equal(new ProductionSyncError().code, 'PRODUCTION_SYNC_BLOCKED');
  });

  it('[H-15][H-17][M-8][Low] honors withoutScopes in findAndCount/save/update, handles DO NOTHING upsert safely, blocks ReDoS nativeType, and forwards driver options', async () => {
    let activeTenant = 't1';
    const afterInsertIds = [];

    const VersionedDoc = defineEntity({
      name: 'VersionedDoc',
      table: 'versioned_docs',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        tenantId: col.varchar(32).notNull(),
        title: col.varchar(64).notNull(),
        version: col.version(),
        deletedAt: col.deletedAt(),
      },
    });

    const KeyOnlyTag = defineEntity({
      name: 'KeyOnlyTag',
      table: 'key_only_tags',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        tenantId: col.varchar(32).notNull(),
        code: col.varchar(32).notNull().unique(),
        deletedAt: col.deletedAt(),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [VersionedDoc, KeyOnlyTag],
      synchronize: true,
      subscribers: [
        {
          listenTo: () => KeyOnlyTag,
          afterInsert({ entity }) {
            afterInsertIds.push(entity.id);
          },
        },
      ],
      scopes: {
        tenant: {
          appliesTo: (meta) => meta.hasColumn('tenantId'),
          where: () => ({ tenantId: activeTenant }),
          beforeInsert: (row) => (row.tenantId ? row : { ...row, tenantId: activeTenant }),
        },
      },
    });
    await ds.initialize();

    try {
      const docRepo = ds.getRepository(VersionedDoc);
      const tagRepo = ds.getRepository(KeyOnlyTag);

      // Seed rows across two tenants
      activeTenant = 't1';
      const d1 = await docRepo.save({ title: 'T1-Doc' });
      activeTenant = 't2';
      const d2 = await docRepo.save({ title: 'T2-Doc' });
      const d2Soft = await docRepo.save({ title: 'T2-Soft' });
      await docRepo.softDelete(d2Soft.id);

      // 1. [H-15] withoutScopes: ['tenant'] in findAndCount() keeps softDelete active while disabling tenant scope
      activeTenant = 't1';
      const [allActive, totalActive] = await docRepo.findAndCount({ withoutScopes: ['tenant'] });
      assert.equal(allActive.length, 2);
      assert.equal(totalActive, 2, 'findAndCount count must honor withoutScopes: ["tenant"]');

      // [H-15] withoutScopes: ['tenant'] in save() existsCheck & optimistic-lock recheck
      // Updating d2 from activeTenant='t1' with withoutScopes: ['tenant'] must find d2 and update it (not attempt INSERT!)
      const updatedD2 = await docRepo.save(
        { id: d2.id, tenantId: 't2', title: 'T2-Updated', version: d2.version },
        { withoutScopes: ['tenant'] }
      );
      assert.equal(updatedD2.title, 'T2-Updated');
      assert.equal(updatedD2.version, d2.version + 1);

      // Stale version on d2 with withoutScopes: ['tenant'] must trigger OptimisticLockError (recheck sees d2!)
      await assert.rejects(
        () => docRepo.save({ id: d2.id, tenantId: 't2', title: 'Stale', version: d2.version }, { withoutScopes: ['tenant'] }),
        OptimisticLockError
      );

      // [H-15] withoutScopes: ['tenant'] in update() optimistic-lock recheck
      await assert.rejects(
        () => docRepo.update(d2.id, { title: 'StaleUpdate', version: d2.version }, { withoutScopes: ['tenant'] }),
        OptimisticLockError
      );
      const okUpdate = await docRepo.update(
        d2.id,
        { title: 'FreshUpdate', version: updatedD2.version },
        { withoutScopes: ['tenant'] }
      );
      assert.equal(okUpdate.affected, 1);

      // 2. [H-17] ON CONFLICT DO NOTHING (updateCols.length === 0) must NOT fabricate entity or fire afterInsert
      activeTenant = 't1';
      afterInsertIds.length = 0;
      const firstTag = await tagRepo.upsert({ code: 'TAG-A' }, ['code']);
      assert.ok(firstTag?.id);
      assert.equal(afterInsertIds.length, 1);
      assert.equal(afterInsertIds[0], firstTag.id);

      // Conflict on same tenant: updateCols is empty -> DO NOTHING -> returns REAL existing row, NO afterInsert!
      const dupTag = await tagRepo.upsert({ code: 'TAG-A' }, ['code']);
      assert.equal(dupTag?.id, firstTag.id, 'DO NOTHING conflict must return original persisted entity ID, not a fresh UUID');
      assert.equal(afterInsertIds.length, 1, 'DO NOTHING conflict must NOT emit afterInsert');

      // Conflict on DIFFERENT tenant: existing row is outside active tenant scope -> returns null, NO afterInsert!
      activeTenant = 't2';
      const crossTenantDup = await tagRepo.upsert({ code: 'TAG-A' }, ['code']);
      assert.equal(crossTenantDup, null, 'DO NOTHING conflict on row outside active scope must return null');
      assert.equal(afterInsertIds.length, 1, 'Scope-filtered DO NOTHING conflict must NOT emit afterInsert');

      // Conflict on soft-deleted row: filtered out by softDelete scope -> returns null
      activeTenant = 't1';
      await tagRepo.softDelete(firstTag.id);
      const deletedDup = await tagRepo.upsert({ code: 'TAG-A' }, ['code']);
      assert.equal(deletedDup, null, 'DO NOTHING conflict on soft-deleted row must return null');
      const deletedDupWithDeleted = await tagRepo.upsert({ code: 'TAG-A' }, ['code'], { withDeleted: true });
      assert.equal(deletedDupWithDeleted?.id, firstTag.id);

      // 3. [M-8] Linear-time nativeType validation (ReDoS proof)
      const pgd = new PostgresDialect();
      const validTypes = [
        'DOUBLE PRECISION',
        'CHARACTER VARYING(64)',
        'BIGINT UNSIGNED',
        'TIMESTAMP WITH TIME ZONE',
        'NUMERIC(10, 2)',
        'TEXT[]',
        'INTEGER[3]',
      ];
      for (const nt of validTypes) {
        assert.equal(pgd.mapColumnType({ nativeType: nt }), nt);
      }
      const evilNativeType = 'A' + ' '.repeat(60) + '!';
      const t0 = performance.now();
      assert.throws(() => pgd.mapColumnType({ nativeType: evilNativeType }), RangeError);
      const elapsedMs = performance.now() - t0;
      assert.ok(elapsedMs < 50, `Expected linear-time rejection (<50ms), got ${elapsedMs.toFixed(2)}ms`);

      // 4. [Low] DataSource forwards acquireTimeoutMs, socketPath, cancelGraceMs, timezone
      const pgOptsDs = new DataSource({
        type: 'postgres',
        socketPath: '/var/run/postgresql/.s.PGSQL.5432',
        cancelGraceMs: 1500,
        acquireTimeoutMs: 7500,
      });
      assert.equal(pgOptsDs.driver.config.socketPath, '/var/run/postgresql/.s.PGSQL.5432');
      assert.equal(pgOptsDs.driver.config.cancelGraceMs, 1500);
      assert.equal(pgOptsDs.driver.config.acquireTimeoutMs, 7500);

      const sqOptsDs = new DataSource({
        type: 'sqlite',
        database: ':memory:',
        acquireTimeoutMs: 3210,
      });
      assert.equal(sqOptsDs.driver.options.acquireTimeoutMs, 3210);
    } finally {
      await ds.destroy();
    }
  });

  it('[C-2][H-5][M-9][L-2] guards MySQL scoped upsert with IF(), avoids fabricated entity/afterInsert, hardens scope hooks/operators, and declares QueryOptions flags', async () => {
    // 1. [C-2] MySQL scoped upsert wraps every ON DUPLICATE KEY UPDATE assignment (including version) in IF(<scope>, ...)
    //    and returns null without fabricating an entity or emitting afterInsert when post-upsert findOne returns null.
    const ScopedOrder = defineEntity({
      name: 'ScopedOrder',
      table: 'scoped_orders',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        tenantId: col.varchar(32).notNull(),
        sku: col.varchar(64).notNull(),
        name: col.varchar(120).notNull(),
        version: col.version(),
      },
      indexes: () => [index('uq_scoped_orders_tenant_sku', ['tenantId', 'sku'], { unique: true })],
    });

    const mySqlCalls = [];
    const afterInsertEvents = [];
    // Simulate an in-memory MySQL table where id=1 belongs to tenant-a
    let selectRowsToReturn = [];
    let executeAffectedRows = 0;
    const myDs = new DataSource({
      type: 'custom',
      driver: adaptMysql2Pool({
        async execute(text, params) {
          mySqlCalls.push({ text, params });
          if (text.startsWith('SELECT')) {
            return [selectRowsToReturn, []];
          }
          return [{ affectedRows: executeAffectedRows, insertId: 0 }, []];
        },
        async query(text, params) {
          mySqlCalls.push({ text, params });
          if (text.startsWith('SELECT')) {
            return [selectRowsToReturn, []];
          }
          return [{ affectedRows: executeAffectedRows, insertId: 0 }, []];
        },
      }),
      entities: [ScopedOrder],
      subscribers: [
        {
          listenTo: () => ScopedOrder,
          afterInsert({ entity }) {
            afterInsertEvents.push(entity);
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
    const myRepo = myDs.getRepository(ScopedOrder);

    // Cross-tenant PK collision: id=1 belongs to tenant-a; tenant-b attempts upsert on ['tenantId', 'sku']
    selectRowsToReturn = [];
    executeAffectedRows = 0;
    const crossTenantResult = await myRepo.upsert(
      { id: 1, tenantId: 'tenant-b', sku: 'B-1', name: 'PWNED-BY-B' },
      ['tenantId', 'sku']
    );
    assert.equal(crossTenantResult, null, 'MySQL scoped upsert must return null when scoped findOne returns null');
    assert.equal(afterInsertEvents.length, 0, 'Must NOT emit afterInsert when row was not visible/updated in scope');

    const upsertCall = mySqlCalls.find((c) => c.text.includes('ON DUPLICATE KEY UPDATE'));
    assert.ok(upsertCall, 'Expected MySQL ON DUPLICATE KEY UPDATE SQL');
    assert.ok(
      upsertCall.text.includes('`name` = IF((`tenant_id` = ?), VALUES(`name`), `name`)'),
      `Expected conditional IF() guard on name update, got: ${upsertCall.text}`
    );
    assert.ok(
      upsertCall.text.includes('`version` = IF((`tenant_id` = ?), `version` + 1, `version`)'),
      `Expected conditional IF() guard on version increment, got: ${upsertCall.text}`
    );
    // Placeholder count must match params length exactly
    const qMarkCount = (upsertCall.text.match(/\?/g) || []).length;
    assert.equal(qMarkCount, upsertCall.params.length);
    assert.deepStrictEqual(upsertCall.params.slice(-2), ['tenant-b', 'tenant-b']);

    // Even if driver reports rowCount=1, active scopes + null findOne must return null without fabricating entity
    executeAffectedRows = 1;
    selectRowsToReturn = [];
    const hiddenResult = await myRepo.upsert(
      { tenantId: 'tenant-b', sku: 'B-HIDDEN', name: 'Hidden' },
      ['tenantId', 'sku']
    );
    assert.equal(hiddenResult, null);
    assert.equal(afterInsertEvents.length, 0);

    // Same-tenant upsert succeeds, returns hydrated row, and fires afterInsert
    executeAffectedRows = 2;
    selectRowsToReturn = [{ id: 2, tenant_id: 'tenant-b', sku: 'B-2', name: 'Updated B', version: 2 }];
    const ownResult = await myRepo.upsert(
      { tenantId: 'tenant-b', sku: 'B-2', name: 'Updated B' },
      ['tenantId', 'sku']
    );
    assert.equal(ownResult?.id, 2);
    assert.equal(ownResult?.name, 'Updated B');
    assert.equal(afterInsertEvents.length, 1);

    // 2. [H-5] applyScopeMutationHook catches in-place row mutation and rejects null under failClosed: 'strict'
    const NullableTenantEntity = defineEntity({
      name: 'NullableTenantDoc',
      table: 'nullable_tenant_docs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        tenantId: col.varchar(32).nullable(),
        orgId: col.varchar(32).notNull(),
        notes: col.text().nullable(),
        title: col.varchar(64).notNull(),
      },
    });

    let hookMode = 'inplace-undef-new';
    let strictMode = false;
    const h5Ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [NullableTenantEntity],
      scopes: {
        tenant: {
          appliesTo: (e) => e.hasColumn('tenantId'),
          get failClosed() {
            return strictMode ? 'strict' : true;
          },
          where: () => ({ tenantId: 't1' }),
          beforeInsert(row) {
            if (hookMode === 'inplace-undef-new') {
              row.tenantId = undefined;
              return row;
            }
            if (hookMode === 'inplace-undef-wipe') {
              row.tenantId = undefined;
              return row;
            }
            if (hookMode === 'strict-null') {
              return { ...row, tenantId: null };
            }
            if (hookMode === 'strict-inplace-null') {
              row.tenantId = null;
              return row;
            }
            return { ...row, tenantId: 't1' };
          },
        },
      },
      synchronize: true,
    });
    await h5Ds.initialize();
    try {
      const h5Repo = h5Ds.getRepository(NullableTenantEntity);

      // In-place adding undefined on nullable column must fail closed
      strictMode = false;
      hookMode = 'inplace-undef-new';
      await assert.rejects(() => h5Repo.insert({ orgId: 'o1', title: 'A' }), ScopeError);

      // In-place wiping an existing tenantId to undefined must fail closed
      hookMode = 'inplace-undef-wipe';
      await assert.rejects(() => h5Repo.insert({ orgId: 'o1', tenantId: 't1', title: 'B' }), ScopeError);

      // Under failClosed: 'strict', returning null on scope column (spread or in-place) must fail closed
      strictMode = true;
      hookMode = 'strict-null';
      await assert.rejects(() => h5Repo.insert({ orgId: 'o1', title: 'C' }), ScopeError);

      hookMode = 'strict-inplace-null';
      await assert.rejects(() => h5Repo.insert({ orgId: 'o1', tenantId: 't1', title: 'D' }), ScopeError);

      // Under failClosed: 'strict', unrelated caller-supplied nullable field (notes: null) must still succeed!
      hookMode = 'ok';
      const okRow = await h5Repo.insert({ orgId: 'o1', notes: null, title: 'E' });
      assert.equal(okRow.tenantId, 't1');
      assert.equal(okRow.notes, null);
    } finally {
      await h5Ds.destroy();
    }

    // 3. [M-9] Fail-closed scopes reject notIn([]) and not(inList([])) (preventing 1 = 1 tautology)
    //    and align plain { col: null } vs { col: eq(null) } semantics consistently with strict & nullability.
    let m9ScopeCond = () => ({ orgId: 'o1' });
    let m9Strict = false;
    const m9Ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [NullableTenantEntity],
      scopes: {
        sec: {
          appliesTo: () => true,
          get failClosed() {
            return m9Strict ? 'strict' : true;
          },
          where: () => m9ScopeCond(),
        },
      },
      synchronize: true,
    });
    await m9Ds.initialize();
    try {
      const m9Repo = m9Ds.getRepository(NullableTenantEntity);
      await m9Repo.insert({ orgId: 'o1', tenantId: null, title: 'NullTenant' }, { unscoped: true });
      await m9Repo.insert({ orgId: 'o1', tenantId: 't1', title: 'RealTenant' }, { unscoped: true });

      // Empty notIn([]) and not(inList([])) MUST throw ScopeError under fail-closed scopes
      m9Strict = false;
      for (const bad of [
        () => ({ orgId: notIn([]) }),
        () => ({ orgId: not(inList([])) }),
        () => ({ orgId: not(not(notIn([]))) }),
        () => ({ orgId: not(not(not(inList([])))) }),
      ]) {
        m9ScopeCond = bad;
        await assert.rejects(() => m9Repo.find(), ScopeError);
      }

      // Unnegated inList([]) safely compiles to 1 = 0 (returns 0 rows, fails closed)
      m9ScopeCond = () => ({ orgId: inList([]) });
      assert.deepEqual(await m9Repo.find(), []);

      // On non-nullable column (orgId), BOTH { orgId: null } and { orgId: eq(null) } throw ScopeError even when !strict
      m9Strict = false;
      m9ScopeCond = () => ({ orgId: null });
      await assert.rejects(() => m9Repo.find(), ScopeError);
      m9ScopeCond = () => ({ orgId: eq(null) });
      await assert.rejects(() => m9Repo.find(), ScopeError);

      // On nullable column (tenantId), BOTH { tenantId: null } and { tenantId: eq(null) } behave identically:
      // allowed when !strict (matches IS NULL), rejected when failClosed === 'strict' (requiring explicit isNull())
      m9Strict = false;
      m9ScopeCond = () => ({ tenantId: null });
      assert.equal((await m9Repo.find()).length, 1);
      m9ScopeCond = () => ({ tenantId: eq(null) });
      assert.equal((await m9Repo.find()).length, 1);

      m9Strict = true;
      m9ScopeCond = () => ({ tenantId: null });
      await assert.rejects(() => m9Repo.find(), ScopeError);
      m9ScopeCond = () => ({ tenantId: eq(null) });
      await assert.rejects(() => m9Repo.find(), ScopeError);
      m9ScopeCond = () => ({ tenantId: isNull() });
      assert.equal((await m9Repo.find()).length, 1);
    } finally {
      await m9Ds.destroy();
    }

    // 4. [L-2] packages/orm/index.d.ts declares extended?: boolean and prepared?: boolean on QueryOptions
    const { readFileSync } = await import('node:fs');
    const ormDts = readFileSync(new URL('../../packages/orm/index.d.ts', import.meta.url), 'utf8');
    const queryOptsMatch = ormDts.match(/export interface QueryOptions\s*\{([\s\S]*?)\}/);
    assert.ok(queryOptsMatch, 'Expected QueryOptions interface in packages/orm/index.d.ts');
    assert.match(queryOptsMatch[1], /\bextended\?:\s*boolean\b/);
    assert.match(queryOptsMatch[1], /\bprepared\?:\s*boolean\b/);
  });

  it('[H-6][M-7][M-8][M-9] blocks cross-tenant reassignment in update()/save(), rejects null on NOT NULL scope hooks, isolates internal find options, and guards MySQL CLIENT_FOUND_ROWS upsert', async () => {
    // 1. [H-6] Canonical tenant scope WITHOUT beforeUpdate must prevent update() and save() from moving rows across tenants
    const TenantDoc = defineEntity({
      name: 'H6TenantDoc',
      table: 'h6_tenant_docs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        tenantId: col.varchar(32).notNull(),
        region: col.varchar(16).notNull().default('us'),
        title: col.varchar(120).notNull(),
        deletedAt: col.deletedAt(),
      },
    });

    let activeTenant = 'tenant-a';
    const h6Ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [TenantDoc],
      scopes: {
        tenant: {
          appliesTo: (e) => e.hasColumn('tenantId'),
          where: () => ({ tenantId: activeTenant }),
          beforeInsert: (row) => ({ ...row, tenantId: activeTenant }),
          // Intentionally omits beforeUpdate (canonical tenant scope)
        },
        region: {
          appliesTo: (e) => e.hasColumn('region'),
          where: () => ({ region: inList(['us', 'eu']) }),
        },
      },
      synchronize: true,
    });
    await h6Ds.initialize();
    try {
      const repo = h6Ds.getRepository(TenantDoc);
      const docA = await repo.save({ title: 'Tenant A Doc', region: 'us' });
      assert.equal(docA.tenantId, 'tenant-a');

      // Cross-tenant reassignment via update() MUST throw ScopeError and leave row untouched
      await assert.rejects(
        () => repo.update(docA.id, { tenantId: 'tenant-b', title: 'Moved via update' }),
        (err) => err instanceof ScopeError && err.scopeName === 'tenant'
      );
      await assert.rejects(
        () => repo.update(docA.id, { tenantId: null }),
        (err) => err instanceof ScopeError && err.scopeName === 'tenant'
      );

      // Cross-tenant reassignment via save() MUST throw ScopeError and leave row untouched
      await assert.rejects(
        () => repo.save({ id: docA.id, tenantId: 'tenant-b', title: 'Moved via save' }),
        (err) => err instanceof ScopeError && err.scopeName === 'tenant'
      );

      const intact = await repo.findOneBy({ id: docA.id });
      assert.equal(intact?.tenantId, 'tenant-a');
      assert.equal(intact?.title, 'Tenant A Doc');

      // Saving a loaded entity with unchanged tenantId === activeTenant MUST succeed cleanly
      intact.title = 'Legit Save Update';
      const savedOk = await repo.save(intact);
      assert.equal(savedOk.tenantId, 'tenant-a');
      assert.equal(savedOk.title, 'Legit Save Update');

      // update() with matching tenantId succeeds, and non-equality scope column (region) is excluded from SET
      const updOk = await repo.update(docA.id, { tenantId: 'tenant-a', region: 'ap', title: 'Legit Update' });
      assert.equal(updOk.affected, 1);
      const afterUpd = await repo.findOneBy({ id: docA.id });
      assert.equal(afterUpd?.tenantId, 'tenant-a');
      assert.equal(afterUpd?.region, 'us', 'Non-equality scope column must be excluded from UPDATE SET');
      assert.equal(afterUpd?.title, 'Legit Update');

      // Built-in soft-delete transitions (softDelete / restore) MUST continue working unaffected
      const sd = await repo.softDelete(docA.id);
      assert.equal(sd.affected, 1);
      assert.equal(await repo.findOneBy({ id: docA.id }), null);
      const rs = await repo.restore(docA.id);
      assert.equal(rs.affected, 1);
      assert.ok(await repo.findOneBy({ id: docA.id }));

      // Explicit unscoped / withoutScopes allows cross-tenant transfer
      const moved = await repo.update(docA.id, { tenantId: 'tenant-b' }, { withoutScopes: ['tenant'] });
      assert.equal(moved.affected, 1);
      activeTenant = 'tenant-b';
      const nowInB = await repo.findOneBy({ id: docA.id });
      assert.equal(nowInB?.tenantId, 'tenant-b');
    } finally {
      await h6Ds.destroy();
    }

    // 2. [M-7] applyScopeMutationHook rejects null on NOT NULL scope columns under default failClosed: true
    const NonNullScopeDoc = defineEntity({
      name: 'M7NonNullScopeDoc',
      table: 'm7_non_null_scope_docs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        orgId: col.varchar(32).notNull(),
        title: col.varchar(64).notNull(),
      },
    });
    let m7Org = null;
    const m7Ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [NonNullScopeDoc],
      scopes: {
        org: {
          appliesTo: (e) => e.hasColumn('orgId'),
          // Default failClosed: true (NOT 'strict')
          where: () => ({ orgId: m7Org }),
          beforeInsert: (row) => ({ ...row, orgId: m7Org }),
          beforeUpdate: (row) => ({ ...row, orgId: m7Org }),
        },
      },
      synchronize: true,
    });
    await m7Ds.initialize();
    try {
      const m7Repo = m7Ds.getRepository(NonNullScopeDoc);
      m7Org = 'org-1';
      const created = await m7Repo.insert({ title: 'Valid' });
      assert.equal(created.orgId, 'org-1');

      // Missing org context returning null MUST throw ScopeError (403) rather than crashing later with QueryError (500)
      m7Org = null;
      await assert.rejects(
        () => m7Repo.insert({ title: 'NullOrg' }),
        (err) => err instanceof ScopeError && err.scopeName === 'org'
      );
      await assert.rejects(
        () => m7Repo.update(created.id, { title: 'NullOrgUpdate' }),
        (err) => err instanceof ScopeError && err.scopeName === 'org'
      );
    } finally {
      await m7Ds.destroy();
    }

    // 3. [M-8] Raw ...options spread must NOT overwrite internal where/take/select in save(), upsert(), softDelete()
    const OptsEntity = defineEntity({
      name: 'M8OptsEntity',
      table: 'm8_opts_entities',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        code: col.varchar(32).notNull().unique(),
        title: col.varchar(64).nullable(),
        deletedAt: col.deletedAt(),
      },
    });
    const softSubTargets = [];
    const m8Ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [OptsEntity],
      subscribers: [
        {
          listenTo: () => OptsEntity,
          beforeSoftRemove({ entity }) {
            softSubTargets.push(entity.id);
          },
        },
      ],
      synchronize: true,
    });
    await m8Ds.initialize();
    try {
      const m8Repo = m8Ds.getRepository(OptsEntity);
      const row1 = await m8Repo.save({ code: 'C1', title: 'Row 1' });
      const row2 = await m8Repo.save({ code: 'C2', title: 'Row 2' });

      // save() with setParts.length === 0 (only PK provided) and poisoned options.where / options.take
      const savedNoop = await m8Repo.save({ id: row1.id }, { where: { id: row2.id }, take: 0, select: ['code'] });
      assert.equal(savedNoop.id, row1.id, 'save() internal findOne must not be overwritten by options.where/take/select');
      assert.equal(savedNoop.title, 'Row 1');

      // upsert() DO NOTHING (only conflict column provided -> updateCols is empty) with poisoned options.where / options.take
      const upsertedNoop = await m8Repo.upsert(
        { code: 'C1' },
        ['code'],
        { where: { id: row2.id }, take: 0 }
      );
      assert.equal(upsertedNoop?.id, row1.id, 'upsert() internal findOne must not be overwritten by options.where/take');

      // softDelete() subscriber pre-fetch with poisoned options.where / options.take
      softSubTargets.length = 0;
      const sdRes = await m8Repo.softDelete(row1.id, { where: { id: row2.id }, take: 0 });
      assert.equal(sdRes.affected, 1);
      assert.deepStrictEqual(softSubTargets, [row1.id], 'softDelete() internal find must not be overwritten by options.where/take');
    } finally {
      await m8Ds.destroy();
    }

    // 4. [M-9] MySQL CLIENT_FOUND_ROWS: DO NOTHING upsert duplicate no-op & scoped cross-tenant PK collision
    const MyTag = defineEntity({
      name: 'M9MyTag',
      table: 'm9_my_tags',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        code: col.varchar(32).notNull().unique(),
      },
    });
    const myTagAfterInserts = [];
    let tagExistsInDb = false;
    let tagInsertId = 0;
    const myTagDs = new DataSource({
      type: 'custom',
      driver: adaptMysql2Pool({
        async execute(text) {
          if (text.startsWith('SELECT')) {
            return [tagExistsInDb ? [{ id: 10, code: 'TAG-1' }] : [], []];
          }
          // Simulate CLIENT_FOUND_ROWS: affectedRows = 1 even on duplicate no-op!
          return [{ affectedRows: 1, insertId: tagInsertId }, []];
        },
        async query(text) {
          if (text.startsWith('SELECT')) {
            return [tagExistsInDb ? [{ id: 10, code: 'TAG-1' }] : [], []];
          }
          return [{ affectedRows: 1, insertId: tagInsertId }, []];
        },
      }),
      entities: [MyTag],
      subscribers: [
        {
          listenTo: () => MyTag,
          afterInsert({ entity }) {
            myTagAfterInserts.push(entity);
          },
        },
      ],
    });
    const myTagRepo = myTagDs.getRepository(MyTag);

    // Duplicate no-op under CLIENT_FOUND_ROWS (row already exists, affectedRows=1, insertId=0):
    // MUST return existing row WITHOUT emitting afterInsert!
    tagExistsInDb = true;
    tagInsertId = 0;
    const dupTag = await myTagRepo.upsert({ code: 'TAG-1' }, ['code']);
    assert.equal(dupTag?.id, 10);
    assert.equal(myTagAfterInserts.length, 0, 'MySQL DO NOTHING duplicate no-op must NOT emit afterInsert');

    // Fresh insert (row did not exist before insert, insertId=10): MUST emit afterInsert
    tagExistsInDb = false;
    tagInsertId = 10;
    let selectCount = 0;
    const myTagFreshDs = new DataSource({
      type: 'custom',
      driver: adaptMysql2Pool({
        async execute(text) {
          if (text.startsWith('SELECT')) {
            selectCount += 1;
            // First SELECT (pre-check) returns empty; second SELECT (post-insert fetch) returns newly inserted row
            return [selectCount === 1 ? [] : [{ id: 10, code: 'TAG-NEW' }], []];
          }
          return [{ affectedRows: 1, insertId: 10 }, []];
        },
      }),
      entities: [MyTag],
      subscribers: [
        {
          listenTo: () => MyTag,
          afterInsert({ entity }) {
            myTagAfterInserts.push(entity);
          },
        },
      ],
    });
    const freshTag = await myTagFreshDs.getRepository(MyTag).upsert({ code: 'TAG-NEW' }, ['code']);
    assert.equal(freshTag?.id, 10);
    assert.equal(myTagAfterInserts.length, 1, 'MySQL DO NOTHING fresh insert must emit afterInsert');

    // [M-9] Part 2: Scoped MySQL upsert with explicit PK colliding on another tenant's row under CLIENT_FOUND_ROWS
    // Caller supplies id=1 (tenant-a's PK) + (tenant-b, sku='B-2') where tenant-b already owns id=2 for sku='B-2'.
    // IF() guard blocks updating id=1, CLIENT_FOUND_ROWS returns affectedRows=1, and post-fetch by (tenantId, sku) returns id=2!
    const MyScopedOrder = defineEntity({
      name: 'M9ScopedOrder',
      table: 'm9_scoped_orders',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        tenantId: col.varchar(32).notNull(),
        sku: col.varchar(32).notNull(),
        name: col.varchar(64).notNull(),
      },
    });
    const scopedAfterInserts = [];
    const myScopedDs = new DataSource({
      type: 'custom',
      driver: adaptMysql2Pool({
        async execute(text) {
          if (text.startsWith('SELECT')) {
            // Tenant B already owns row id=2 with sku='B-2'
            return [[{ id: 2, tenant_id: 'tenant-b', sku: 'B-2', name: 'Original B' }], []];
          }
          // CLIENT_FOUND_ROWS returns affectedRows=1 on cross-tenant PK=1 no-op
          return [{ affectedRows: 1, insertId: 0 }, []];
        },
      }),
      entities: [MyScopedOrder],
      subscribers: [
        {
          listenTo: () => MyScopedOrder,
          afterInsert({ entity }) {
            scopedAfterInserts.push(entity);
          },
        },
      ],
      scopes: {
        tenant: {
          appliesTo: (e) => e.hasColumn('tenantId'),
          where: () => ({ tenantId: 'tenant-b' }),
          beforeInsert: (row) => ({ ...row, tenantId: 'tenant-b' }),
        },
      },
    });
    const pkMismatchRes = await myScopedDs
      .getRepository(MyScopedOrder)
      .upsert({ id: 1, tenantId: 'tenant-b', sku: 'B-2', name: 'ATTACK' }, ['tenantId', 'sku']);
    assert.equal(pkMismatchRes, null, 'Explicit PK mismatch against fetched row must return null under scoped MySQL upsert');
    assert.equal(scopedAfterInserts.length, 0, 'Must NOT emit afterInsert on scoped MySQL explicit PK collision');
  });

  it('[H-3][L-3][M-4] enforces fail-closed & cross-tenant scope protection on insert()/upsert(), guards version-only update() criteria, and hardens entityToSchema() json/blob columns', async () => {
    // 1. [H-3] Where-only tenant scope (NO beforeInsert hook) + owning-relation cascade + beforeInsert subscriber mutation
    const ScopeParent = defineEntity({
      name: 'H3ScopeParent',
      table: 'h3_scope_parents',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        name: col.varchar(64).notNull(),
      },
    });
    const ScopeChild = defineEntity({
      name: 'H3ScopeChild',
      table: 'h3_scope_children',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        tenantId: col.varchar(32).nullable(),
        code: col.varchar(32).notNull().unique(),
        title: col.varchar(64).notNull(),
      },
      relations: (r) => ({
        parent: r.manyToOne(() => ScopeParent, { foreignKey: 'parentId', nullable: true, cascade: ['insert'] }),
      }),
    });

    let activeTenant = undefined;
    let tamperTenantInSubscriber = null;
    const h3Ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [ScopeParent, ScopeChild],
      subscribers: [
        {
          listenTo: () => ScopeChild,
          beforeInsert({ entity }) {
            if (tamperTenantInSubscriber === '__DELETE__') {
              delete entity.tenantId;
            } else if (tamperTenantInSubscriber !== null) {
              entity.tenantId = tamperTenantInSubscriber;
            }
          },
        },
      ],
      scopes: {
        tenant: {
          appliesTo: (e) => e.hasColumn('tenantId'),
          // Intentionally defines only `where` (NO `beforeInsert` hook)
          where: () => ({ tenantId: activeTenant }),
        },
      },
      synchronize: true,
    });
    await h3Ds.initialize();
    try {
      const parentRepo = h3Ds.getRepository(ScopeParent);
      const childRepo = h3Ds.getRepository(ScopeChild);

      // 1a. Missing tenant context (activeTenant = undefined) fails closed BEFORE owning-relation cascades execute!
      activeTenant = undefined;
      await assert.rejects(
        () => childRepo.insert({ code: 'C-NO-CTX', title: 'Orphan', parent: { name: 'MustNotCascade' } }),
        (err) => err instanceof ScopeError && err.scopeName === 'tenant'
      );
      assert.equal(await parentRepo.count(), 0, 'Missing scope context must fail before cascading parent writes');

      // 1b. Active tenant = 'tenant-a': missing tenantId, null tenantId, and foreign tenantId ALL throw ScopeError on insert()
      activeTenant = 'tenant-a';
      await assert.rejects(
        () => childRepo.insert({ code: 'C-MISSING', title: 'Missing Tenant' }),
        (err) => err instanceof ScopeError && err.scopeName === 'tenant'
      );
      await assert.rejects(
        () => childRepo.insert({ tenantId: null, code: 'C-NULL', title: 'Null Tenant' }),
        (err) => err instanceof ScopeError && err.scopeName === 'tenant'
      );
      await assert.rejects(
        () => childRepo.insert({ tenantId: 'tenant-b', code: 'C-FOREIGN', title: 'Foreign Tenant', parent: { name: 'RolledBackParent' } }),
        (err) => err instanceof ScopeError && err.scopeName === 'tenant'
      );
      assert.equal(await parentRepo.count(), 0, 'Failed insert scope protection must leave cascaded parent rolled back');

      // 1c. Matching tenantId succeeds cleanly
      const validInserted = await childRepo.insert({ tenantId: 'tenant-a', code: 'C-OK', title: 'Tenant A Row' });
      assert.equal(validInserted.tenantId, 'tenant-a');

      // 1d. beforeInsert subscriber mutating or clearing tenantId is blocked on BOTH insert() and upsert()
      tamperTenantInSubscriber = 'tenant-b';
      await assert.rejects(
        () => childRepo.insert({ tenantId: 'tenant-a', code: 'C-SUB-INS', title: 'Sub Spoof' }),
        (err) => err instanceof ScopeError && err.scopeName === 'tenant'
      );
      await assert.rejects(
        () => childRepo.upsert({ tenantId: 'tenant-a', code: 'C-SUB-UPS', title: 'Sub Spoof Upsert' }, ['code']),
        (err) => err instanceof ScopeError && err.scopeName === 'tenant'
      );
      tamperTenantInSubscriber = '__DELETE__';
      await assert.rejects(
        () => childRepo.insert({ tenantId: 'tenant-a', code: 'C-SUB-DEL', title: 'Sub Delete' }),
        (err) => err instanceof ScopeError && err.scopeName === 'tenant'
      );
      tamperTenantInSubscriber = null;

      // 1e. upsert() rejects foreign-tenant insert AND missing/null tenantId with ScopeError
      await assert.rejects(
        () => childRepo.upsert({ tenantId: 'tenant-b', code: 'U-FOREIGN', title: 'Foreign Upsert' }, ['code']),
        (err) => err instanceof ScopeError && err.scopeName === 'tenant'
      );
      await assert.rejects(
        () => childRepo.upsert({ code: 'U-MISSING', title: 'Missing Tenant Upsert' }, ['code']),
        (err) => err instanceof ScopeError && err.scopeName === 'tenant'
      );
      await assert.rejects(
        () => childRepo.upsert({ tenantId: null, code: 'U-NULL', title: 'Null Tenant Upsert' }, ['code']),
        (err) => err instanceof ScopeError && err.scopeName === 'tenant'
      );

      // Matching tenantId upsert succeeds
      const upsertedOk = await childRepo.upsert({ tenantId: 'tenant-a', code: 'C-OK', title: 'Updated A' }, ['code']);
      assert.equal(upsertedOk?.tenantId, 'tenant-a');
      assert.equal(upsertedOk?.title, 'Updated A');

      // Explicit withoutScopes escape hatch still allows cross-tenant admin inserts/upserts
      const adminRow = await childRepo.insert(
        { tenantId: 'tenant-b', code: 'C-ADMIN-B', title: 'Admin Seed' },
        { withoutScopes: ['tenant'] }
      );
      assert.equal(adminRow.tenantId, 'tenant-b');
      const adminUpsert = await childRepo.upsert(
        { tenantId: 'tenant-b', code: 'C-ADMIN-B', title: 'Admin Seed Updated' },
        ['code'],
        { unscoped: true }
      );
      assert.equal(adminUpsert?.title, 'Admin Seed Updated');
    } finally {
      await h3Ds.destroy();
    }

    // 2. [L-3] Repository.update() must NOT throw spurious OptimisticLockError when criteria filters solely on @VersionColumn
    const VersionedDoc = defineEntity({
      name: 'L3VersionedDoc',
      table: 'l3_versioned_docs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        title: col.varchar(64).notNull(),
        version: col.version(),
      },
    });
    const l3Ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [VersionedDoc],
      synchronize: true,
    });
    await l3Ds.initialize();
    try {
      const vRepo = l3Ds.getRepository(VersionedDoc);
      const doc = await vRepo.save({ title: 'Initial' });
      assert.equal(doc.version, 1);

      // Version-only criteria matching 0 rows returns { affected: 0 } (NOT OptimisticLockError)
      const verOnly = await vRepo.update({ version: 99 }, { title: 'NoMatch' });
      assert.deepStrictEqual(verOnly, { affected: 0 });

      // Version + undefined other key fails closed with QueryError (never silently drops undefined criteria)
      await assert.rejects(
        () => vRepo.update({ version: 99, id: undefined }, { title: 'NoMatch' }),
        QueryError
      );

      // Non-empty criteria + stale version STILL throws OptimisticLockError
      await assert.rejects(
        () => vRepo.update({ id: doc.id, version: 99 }, { title: 'Stale' }),
        OptimisticLockError
      );
    } finally {
      await l3Ds.destroy();
    }

    // 3. [M-4] entityToSchema() rejects prototype-pollution keys in json columns and handles large blob Buffers in O(1)
    const JsonBlobEntity = defineEntity({
      name: 'M4JsonBlob',
      table: 'm4_json_blobs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        meta: col.json().nullable(),
        payload: col.blob().nullable(),
      },
    });
    const jbSchema = JsonBlobEntity.toSchema().omit(['id']);
    const badJsonObj = jbSchema.safeParse({
      meta: JSON.parse('{"deep":{"__proto__":{"polluted":true}}}'),
      payload: null,
    });
    assert.equal(badJsonObj.ok, false);
    assert.equal(badJsonObj.issues[0].code, 'forbidden_key');

    const badJsonArr = jbSchema.safeParse({
      meta: [JSON.parse('{"constructor":{"prototype":{"polluted":true}}}')],
      payload: null,
    });
    assert.equal(badJsonArr.ok, false);
    assert.equal(badJsonArr.issues[0].code, 'forbidden_key');

    const bigBlob = Buffer.alloc(1024 * 1024);
    const tBlob = performance.now();
    const okBlob = jbSchema.safeParse({ meta: { ok: [1, 2, 3] }, payload: bigBlob });
    assert.equal(okBlob.ok, true);
    assert.ok(performance.now() - tBlob < 150, 'Large blob Buffer validation must be O(1)');

    const poisonedBlob = Buffer.alloc(16);
    Object.defineProperty(poisonedBlob, '__proto__', { value: { polluted: true } });
    const badBlob = jbSchema.safeParse({ meta: null, payload: poisonedBlob });
    assert.equal(badBlob.ok, false);
    assert.equal(badBlob.issues[0].code, 'forbidden_key');
  });
});
