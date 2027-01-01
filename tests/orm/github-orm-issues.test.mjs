import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  DataSource,
  defineEntity,
  col,
  index,
  oneToMany,
  manyToOne,
  manyToMany,
  Entity,
  Column,
  PrimaryGeneratedColumn,
  Brackets,
  isBrackets,
  eq,
  gt,
  inList,
  notIn,
  like,
  ilike,
  between,
  or,
  and,
  sql,
  QueryError,
  ScopeError,
  MigrationError,
  MigrationRunner,
  generateMigration,
  hydrateColumnValue,
  serializeColumnValue,
  SqliteDialect,
  PostgresDialect,
  MysqlDialect,
  adaptPgPool,
} from '../../packages/orm/index.js';

describe('@nulweld/orm — Upstream GitHub ORM Issues Regression Suite', () => {
  // ---------------------------------------------------------------------------
  // 1. typeorm/typeorm#9316, #2500, #11873 & prisma/prisma#18597
  //    findOneBy({ id: undefined }) / findOne({ where: { id: undefined } })
  //    must NEVER silently drop the filter and return the first row in the table.
  // ---------------------------------------------------------------------------
  it('typeorm#9316 / #2500 / #11873 / prisma#18597: rejects undefined/empty criteria in findOneBy() and undefined keys in findOne()', async () => {
    const User = defineEntity({
      name: 'GhUser',
      table: 'gh_users',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        email: col.varchar(120).notNull().unique(),
        role: col.varchar(32).notNull().default('member'),
        note: col.varchar(120).nullable(),
      },
    });

    const ds = new DataSource({ type: 'sqlite', database: ':memory:', entities: [User], synchronize: true });
    await ds.initialize();
    try {
      const repo = ds.getRepository(User);
      const admin = await repo.save({ email: 'admin@example.com', role: 'admin', note: null });
      const bob = await repo.save({ email: 'bob@example.com', role: 'member', note: 'hello' });

      // Passing undefined/null/empty/undefined-valued criteria to findOneBy MUST throw QueryError
      await assert.rejects(() => repo.findOneBy(undefined), QueryError);
      await assert.rejects(() => repo.findOneBy(null), QueryError);
      await assert.rejects(() => repo.findOneBy({}), QueryError);
      await assert.rejects(() => repo.findOneBy({ id: undefined }), QueryError);
      await assert.rejects(() => repo.findOneBy({ id: undefined, role: 'admin' }), QueryError);
      await assert.rejects(() => repo.findOneBy(or()), QueryError);
      await assert.rejects(() => repo.findOneBy(sql.empty), QueryError);

      // Passing explicit undefined property in findOne / findOneOrFail MUST throw QueryError
      await assert.rejects(() => repo.findOne({ where: { id: undefined } }), QueryError);
      await assert.rejects(() => repo.findOne({ where: { id: undefined, role: 'admin' } }), QueryError);
      await assert.rejects(() => repo.findOne({ where: or({ id: undefined }, { role: 'member' }) }), QueryError);
      await assert.rejects(() => repo.findOneOrFail({ where: { id: undefined } }), QueryError);

      // Explicit null still compiles to IS NULL and matches only NULL rows (never arbitrary first row)
      const nullNote = await repo.findOneBy({ note: null });
      assert.equal(nullNote?.id, admin.id);
      assert.equal(await repo.findOneBy({ email: null }), null);

      // Omitting `where` in findOne({ order }) still legitimately returns the ordered first row
      const latest = await repo.findOne({ order: { id: 'DESC' } });
      assert.equal(latest?.id, bob.id);
    } finally {
      await ds.destroy();
    }
  });

  // ---------------------------------------------------------------------------
  // 2. typeorm/typeorm#13004 & #9316
  //    WriteQueryBuilder empty/whitespace/undefined WHERE bypasses full-table guard
  //    and drops withDeleted()/unscoped() scopes during Phase 2 repository writes.
  // ---------------------------------------------------------------------------
  it('typeorm#13004: WriteQueryBuilder blocks empty/whitespace/undefined WHERE and propagates withDeleted/unscoped', async () => {
    const tenantAls = new AsyncLocalStorage();
    const Item = defineEntity({
      name: 'GhWqbItem',
      table: 'gh_wqb_items',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        tenantId: col.varchar(32).notNull(),
        status: col.varchar(32).notNull().default('open'),
        deletedAt: col.deletedAt(),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [Item],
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
      const repo = ds.getRepository(Item);
      const [a, b] = await tenantAls.run('t1', () => repo.insert([{ status: 'open' }, { status: 'open' }]));

      await tenantAls.run('t1', async () => {
        // Empty / whitespace / undefined WHERE predicates MUST fail closed (never update/delete entire table)
        const emptyPredicates = [{}, { id: undefined }, { id: undefined, status: 'open' }, '', '   ', or(), sql.empty];
        for (const badWhere of emptyPredicates) {
          await assert.rejects(
            () => repo.createQueryBuilder('i').delete().where(badWhere).execute(),
            QueryError
          );
          await assert.rejects(
            () => repo.createQueryBuilder('i').update({ status: 'wiped' }).where(badWhere).execute(),
            QueryError
          );
        }
        assert.equal(await repo.count(), 2);

        // Whitespace-only .where('   ') in SELECT QueryBuilder must not produce invalid `WHERE (   )` SQL
        const wsRows = await repo.createQueryBuilder('i').where('   ').getMany();
        assert.equal(wsRows.length, 2);

        // Prototype pollution keys rejected in WriteQueryBuilder.set()
        assert.throws(
          () => repo.createQueryBuilder('i').update().set(JSON.parse('{"__proto__":{"polluted":true}}')),
          TypeError
        );

        // withDeleted() propagated through WriteQueryBuilder.update()
        await repo.softDelete(a.id);
        const updDeleted = await repo
          .createQueryBuilder('i')
          .withDeleted()
          .update({ status: 'archived' })
          .where('i.id = :id', { id: a.id })
          .execute();
        assert.equal(updDeleted.affected, 1);
        const reloadedA = await repo.findOne({ where: { id: a.id }, withDeleted: true });
        assert.equal(reloadedA?.status, 'archived');
      });

      // unscoped() propagated through WriteQueryBuilder.insert() / update() / delete() outside tenant ALS
      const insUnscoped = await repo
        .createQueryBuilder('i')
        .unscoped(['tenant'])
        .insert({ tenantId: 't2', status: 'sys' })
        .execute();
      assert.equal(insUnscoped.affected, 1);

      const delUnscoped = await repo
        .createQueryBuilder('i')
        .delete()
        .unscoped(['tenant'])
        .where('i.id = :id', { id: b.id })
        .execute();
      assert.equal(delUnscoped.affected, 1);
    } finally {
      await ds.destroy();
    }
  });

  // ---------------------------------------------------------------------------
  // 3. typeorm/typeorm#805, #7261, #11211 & knex/knex#1898, #3548
  //    QueryBuilder Brackets & callback grouping (preserving joined aliases & $1..$N params),
  //    rejecting undefined :param bindings and invalid condition types.
  // ---------------------------------------------------------------------------
  it('typeorm#805 / #7261 / #11211 / knex#1898: supports Brackets & callback grouping with joins and rejects undefined bindings', async () => {
    const Customer = defineEntity({
      name: 'GhCustomer',
      table: 'gh_customers',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        country: col.varchar(8).notNull(),
      },
    });
    const Order = defineEntity({
      name: 'GhOrder',
      table: 'gh_orders',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        status: col.varchar(20).notNull(),
        total: col.int().notNull(),
        vip: col.boolean().default(false),
      },
      relations: {
        customer: manyToOne(() => Customer, { foreignKey: 'customerId' }),
      },
    });

    const ds = new DataSource({ type: 'sqlite', database: ':memory:', entities: [Customer, Order], synchronize: true });
    await ds.initialize();
    try {
      const custRepo = ds.getRepository(Customer);
      const orderRepo = ds.getRepository(Order);
      const de = await custRepo.save({ country: 'DE' });
      const us = await custRepo.save({ country: 'US' });

      await orderRepo.insert([
        { status: 'open', total: 50, vip: false, customerId: de.id },
        { status: 'open', total: 200, vip: false, customerId: de.id },
        { status: 'open', total: 10, vip: true, customerId: us.id },
        { status: 'cancelled', total: 500, vip: true, customerId: de.id },
      ]);

      // Exported Brackets class + joined alias context inside Brackets (typeorm#11211)
      const bracketExpr = new Brackets((sub) => {
        sub
          .where('o.total >= :min AND c.country = :country', { min: 100, country: 'DE' })
          .orWhere('o.vip = :vip', { vip: 1 });
      });
      assert.equal(isBrackets(bracketExpr), true);
      const grouped = await orderRepo
        .createQueryBuilder('o')
        .innerJoinAndSelect('o.customer', 'c')
        .where('o.status = :status', { status: 'open' })
        .andWhere(bracketExpr)
        .orderBy('o.id', 'ASC')
        .getMany();

      assert.deepEqual(
        grouped.map((o) => o.total),
        [200, 10]
      );

      // Direct callback grouping (Knex/TypeORM ergonomics) + nested callback + outer setParameter fallback
      const callbackGrouped = await orderRepo
        .createQueryBuilder('o')
        .innerJoin('o.customer', 'c')
        .setParameter('targetStatus', 'open')
        .where('o.status = :targetStatus')
        .andWhere((sub) => {
          sub
            .where('c.country = :cc', { cc: 'US' })
            .orWhere((inner) => {
              inner.where('c.country = :cc2', { cc2: 'DE' }).andWhere('o.total >= :min', { min: 150 });
            });
        })
        .orderBy('o.total', 'ASC')
        .getMany();
      assert.deepEqual(
        callbackGrouped.map((o) => o.total),
        [10, 200]
      );

      // Postgres $1..$N parameter numbering stays strictly sequential across nested Brackets
      const pgDs = new DataSource({
        type: 'custom',
        driver: adaptPgPool({ async query() { return { rows: [], rowCount: 0 }; } }),
        entities: [Customer, Order],
      });
      const pgBuilt = pgDs
        .getRepository(Order)
        .createQueryBuilder('o')
        .where('o.status = :s', { s: 'open' })
        .andWhere(
          new Brackets((sub) => {
            sub.where('o.total > :a', { a: 10 }).orWhere('o.total < :b', { b: 5 });
          })
        )
        .andWhere('o.vip = :v', { v: true })
        .getSqlAndParameters();
      assert.ok(pgBuilt.sql.includes('$1') && pgBuilt.sql.includes('$2') && pgBuilt.sql.includes('$3') && pgBuilt.sql.includes('$4'));
      assert.deepEqual(pgBuilt.params, ['open', 10, 5, true]);

      // Reject undefined :param and undefined element in :...spread (knex#1898 / #3548)
      assert.throws(
        () => orderRepo.createQueryBuilder('o').where('o.id = :id', { id: undefined }).getSqlAndParameters(),
        QueryError
      );
      assert.throws(
        () => orderRepo.createQueryBuilder('o').where('o.id IN (:...ids)', { ids: [1, undefined] }).getSqlAndParameters(),
        QueryError
      );

      // Reject unsupported condition types instead of silently dropping the WHERE clause
      assert.throws(
        () => orderRepo.createQueryBuilder('o').where(123).getSqlAndParameters(),
        QueryError
      );
      assert.throws(
        () => orderRepo.createQueryBuilder('o').where('o.status = :s', { s: 'open' }).andWhere(undefined).getSqlAndParameters(),
        QueryError
      );
    } finally {
      await ds.destroy();
    }
  });

  // ---------------------------------------------------------------------------
  // 4. typeorm/typeorm#11662 & #5670
  //    QueryBuilder skip/take & *JoinAndSelect when explicit .select() omits root PK
  //    plus manyToMany internal __jt_1 alias collision safety.
  // ---------------------------------------------------------------------------
  it('typeorm#11662 / #5670: deduplicates and preserves pagination order when .select() omits root PK on to-many joins', async () => {
    const Post = defineEntity({
      name: 'GhPost',
      table: 'gh_posts',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        title: col.varchar(80).notNull(),
        rank: col.int().notNull(),
      },
      relations: (r) => ({
        comments: r.oneToMany(() => Comment, { mappedBy: 'post' }),
        tags: r.manyToMany(() => Tag, { joinTable: 'gh_post_tags' }),
      }),
    });
    const Comment = defineEntity({
      name: 'GhComment',
      table: 'gh_comments',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        body: col.varchar(120).notNull(),
      },
      relations: (r) => ({
        post: r.manyToOne(() => Post, { foreignKey: 'postId' }),
      }),
    });
    const Tag = defineEntity({
      name: 'GhTag',
      table: 'gh_tags',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        name: col.varchar(40).notNull(),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [Post, Comment, Tag],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const postRepo = ds.getRepository(Post);
      const commentRepo = ds.getRepository(Comment);
      const tagRepo = ds.getRepository(Tag);

      const t1 = await tagRepo.save({ name: 'orm' });
      const p1 = await postRepo.save({ title: 'First', rank: 10, tags: [t1] });
      const p2 = await postRepo.save({ title: 'Second', rank: 30, tags: [t1] });
      const p3 = await postRepo.save({ title: 'Third', rank: 20, tags: [t1] });

      await commentRepo.insert([
        { body: 'p2-c1', postId: p2.id },
        { body: 'p2-c2', postId: p2.id },
        { body: 'p2-c3', postId: p2.id },
        { body: 'p3-c1', postId: p3.id },
        { body: 'p3-c2', postId: p3.id },
        { body: 'p1-c1', postId: p1.id },
      ]);

      // Explicit .select(['p.title']) omits p.id; two-phase take(2) must return 2 deduplicated posts in rank DESC order
      const page = await postRepo
        .createQueryBuilder('p')
        .select(['p.title'])
        .leftJoinAndSelect('p.comments', 'c')
        .orderBy('p.rank', 'DESC')
        .take(2)
        .getMany();

      assert.equal(page.length, 2, 'must not duplicate root entities when PK is omitted from .select()');
      assert.deepEqual(
        page.map((p) => p.title),
        ['Second', 'Third']
      );
      assert.equal(page[0].id, undefined, 'internally-fetched PK must not leak into explicit .select() projection');
      assert.equal(page[0].comments.length, 3);
      assert.equal(page[1].comments.length, 2);

      // ManyToMany join with user alias `__jt_1` must not collide with internal join-table alias
      const m2mCollision = await postRepo
        .createQueryBuilder('__jt_1')
        .leftJoinAndSelect('__jt_1.tags', 'tg')
        .orderBy('__jt_1.rank', 'DESC')
        .take(1)
        .getMany();
      assert.equal(m2mCollision.length, 1);
      assert.equal(m2mCollision[0].tags.length, 1);
    } finally {
      await ds.destroy();
    }
  });

  // ---------------------------------------------------------------------------
  // 5. typeorm/typeorm#10389 & #13004
  //    Repository.restore() must only affect soft-deleted rows (deleted_at IS NOT NULL),
  //    must not bump version/updatedAt on active rows, and must preserve OR precedence.
  // ---------------------------------------------------------------------------
  it('typeorm#10389 / #13004: restore() only touches soft-deleted rows, preserves active version, and isolates OR criteria', async () => {
    const Doc = defineEntity({
      name: 'GhRestoreDoc',
      table: 'gh_restore_docs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        code: col.varchar(32).notNull().unique(),
        deletedAt: col.deletedAt(),
        updatedAt: col.updatedAt(),
        version: col.version(),
      },
    });

    const ds = new DataSource({ type: 'sqlite', database: ':memory:', entities: [Doc], synchronize: true });
    await ds.initialize();
    try {
      const repo = ds.getRepository(Doc);
      const activeDoc = await repo.save({ code: 'ACTIVE-1' });
      const deletedDoc = await repo.save({ code: 'DELETED-1' });
      await repo.softDelete(deletedDoc.id); // version becomes 2

      // Restoring an already-active row must be a no-op (affected: 0, version unchanged!)
      const activeRes = await repo.restore(activeDoc.id);
      assert.equal(activeRes.affected, 0);
      const reloadedActive = await repo.findOneBy({ id: activeDoc.id });
      assert.equal(reloadedActive?.version, 1);

      // OR criteria matching one active and one soft-deleted row must only restore the deleted one
      const orRes = await repo.restore(or({ code: 'ACTIVE-1' }, { code: 'DELETED-1' }));
      assert.equal(orRes.affected, 1);
      assert.equal((await repo.findOneBy({ id: activeDoc.id }))?.version, 1);
      const restored = await repo.findOneBy({ id: deletedDoc.id });
      assert.equal(restored?.deletedAt, null);
      assert.equal(restored?.version, 3);

      // Calling restore() a second time is idempotent (affected: 0, version stays 3)
      const secondRestore = await repo.restore(deletedDoc.id);
      assert.equal(secondRestore.affected, 0);
      assert.equal((await repo.findOneBy({ id: deletedDoc.id }))?.version, 3);

      // Empty criteria still rejected even with the deleted_at IS NOT NULL guard
      await assert.rejects(() => repo.restore({}), QueryError);
      await assert.rejects(() => repo.restore(or()), QueryError);
    } finally {
      await ds.destroy();
    }
  });

  // ---------------------------------------------------------------------------
  // 6. typeorm/typeorm GHSA-9ggv-8w38-r7pm & drizzle-team/drizzle-orm GHSA-gpj5-g38j-94v9
  //    Strict sort direction allowlist in orderBy/addOrderBy/find({ order }),
  //    prototype-safe identifiers/aliases, and prototype pollution defense in JSON columns.
  // ---------------------------------------------------------------------------
  it('typeorm GHSA-9ggv-8w38-r7pm / drizzle GHSA-gpj5-g38j-94v9: rejects invalid order directions, forbidden aliases, and JSON prototype pollution', async () => {
    const RecordEntity = defineEntity({
      name: 'GhSecRecord',
      table: 'gh_sec_records',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        name: col.varchar(64).notNull(),
        meta: col.json().nullable(),
      },
    });

    const ds = new DataSource({ type: 'sqlite', database: ':memory:', entities: [RecordEntity], synchronize: true });
    await ds.initialize();
    try {
      const repo = ds.getRepository(RecordEntity);
      await repo.save({ name: 'alpha', meta: { ok: true } });

      // Invalid / SQL-injection sort directions MUST throw QueryError instead of silently coercing to ASC
      assert.throws(() => repo.createQueryBuilder('r').orderBy('r.name', 'DESC; DROP TABLE gh_sec_records--'), QueryError);
      assert.throws(() => repo.createQueryBuilder('r').orderBy('r.name', 'ASC').addOrderBy('r.id', 'SIDEWAYS'), QueryError);
      await assert.rejects(() => repo.find({ order: { name: 'DESC; SELECT 1' } }), QueryError);

      // Forbidden prototype-pollution aliases rejected in QueryBuilder & select aliases
      assert.throws(() => repo.createQueryBuilder('__proto__'), TypeError);
      assert.throws(() => repo.createQueryBuilder('constructor'), TypeError);
      assert.throws(() => repo.createQueryBuilder('r').select(['COUNT(*) AS __proto__']).getSqlAndParameters(), TypeError);
      assert.throws(() => repo.createQueryBuilder('r').select(['r.name AS prototype']).getSqlAndParameters(), TypeError);

      // Writing JSON with nested __proto__ / constructor / prototype rejected on serializeColumnValue
      await assert.rejects(
        () => repo.save({ name: 'bad', meta: JSON.parse('{"nested":{"__proto__":{"polluted":true}}}') }),
        TypeError
      );
      await assert.rejects(
        () => repo.save({ name: 'bad2', meta: JSON.parse('{"constructor":{"prototype":{"x":1}}}') }),
        TypeError
      );

      // Legacy/external raw DB row containing __proto__ in JSON column is sanitized on hydration
      await ds.execute(
        'INSERT INTO "gh_sec_records" ("name", "meta") VALUES (?, ?)',
        ['legacy', '{"__proto__":{"isAdmin":true},"constructor":{"bad":1},"safe":"yes"}']
      );
      const hydrated = await repo.findOneBy({ name: 'legacy' });
      assert.ok(hydrated);
      assert.equal(hydrated.meta.safe, 'yes');
      assert.equal(Object.hasOwn(hydrated.meta, '__proto__'), false);
      assert.equal(Object.hasOwn(hydrated.meta, 'constructor'), false);
      assert.equal(({}).isAdmin, undefined);

      // Pre-decoded native PG/MySQL driver JSON objects with nested forbidden keys, shared DAG refs & cycles
      const nestedDecoded = JSON.parse('{"nested":{"__proto__":{"polluted":true},"constructor":{"bad":1},"safe":1}}');
      const sanitizedNested = hydrateColumnValue({ kind: 'json' }, nestedDecoded, { skipJsonParse: true });
      assert.equal(sanitizedNested.nested.safe, 1);
      assert.equal(Object.hasOwn(sanitizedNested.nested, '__proto__'), false);
      assert.equal(Object.hasOwn(sanitizedNested.nested, 'constructor'), false);

      const sharedDirty = JSON.parse('{"__proto__":{"polluted":true},"prototype":{"bad":2},"ok":"v"}');
      const dagPayload = { a: sharedDirty, b: sharedDirty, list: [sharedDirty] };
      const sanitizedDag = hydrateColumnValue({ kind: 'json' }, dagPayload, { skipJsonParse: true });
      assert.equal(sanitizedDag.a.ok, 'v');
      assert.equal(sanitizedDag.a, sanitizedDag.b);
      assert.equal(sanitizedDag.list[0], sanitizedDag.a);
      assert.equal(Object.hasOwn(sanitizedDag.a, '__proto__'), false);
      assert.equal(Object.hasOwn(sanitizedDag.a, 'prototype'), false);

      // Clean pre-decoded objects stay zero-copy
      const cleanObj = { nested: { ok: 42 } };
      assert.equal(hydrateColumnValue({ kind: 'json' }, cleanObj, { skipJsonParse: true }), cleanObj);
    } finally {
      await ds.destroy();
    }
  });

  // ---------------------------------------------------------------------------
  // 7. typeorm/typeorm#11662 & #3857
  //    Repository.find({ select: {} | { id: false } }) broken SQL + hidden nested FK/PK in _loadRelationsBatch.
  // ---------------------------------------------------------------------------
  it('typeorm#11662 / #3857: handles empty/all-false select objects safely and loads nested relations through hidden PK/FK columns', async () => {
    const Org = defineEntity({
      name: 'GhOrg',
      table: 'gh_orgs',
      columns: {
        id: col.int().primaryKey().autoIncrement().select(false),
        code: col.varchar(32).notNull(),
      },
      relations: (r) => ({
        teams: r.oneToMany(() => Team, { mappedBy: 'org' }),
      }),
    });
    const Team = defineEntity({
      name: 'GhTeam',
      table: 'gh_teams',
      columns: {
        id: col.int().primaryKey().autoIncrement().select(false),
        name: col.varchar(40).notNull(),
      },
      relations: (r) => ({
        org: r.manyToOne(() => Org, { foreignKey: 'orgId' }),
        members: r.oneToMany(() => Member, { mappedBy: 'team' }),
      }),
    });
    const Member = defineEntity({
      name: 'GhMember',
      table: 'gh_members',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        handle: col.varchar(40).notNull(),
      },
      relations: (r) => ({
        team: r.manyToOne(() => Team, { foreignKey: 'teamId' }),
      }),
    });

    const ds = new DataSource({ type: 'sqlite', database: ':memory:', entities: [Org, Team, Member], synchronize: true });
    await ds.initialize();
    try {
      const orgRepo = ds.getRepository(Org);
      const teamRepo = ds.getRepository(Team);
      const memberRepo = ds.getRepository(Member);

      const org = await orgRepo.save({ code: 'ACME' });
      const orgRow = await ds.query('SELECT id FROM gh_orgs WHERE code = ?', ['ACME']);
      const orgId = orgRow.rows[0].id;
      await ds.execute('INSERT INTO gh_teams (name, org_id) VALUES (?, ?)', ['Core', orgId]);
      await ds.execute('INSERT INTO gh_teams (name, org_id) VALUES (?, ?)', ['Infra', orgId]);
      const teamId = (await ds.query('SELECT id FROM gh_teams WHERE name = ?', ['Core'])).rows[0].id;
      await memberRepo.save({ handle: 'alice', teamId });

      // select: {} falls back cleanly to default visible columns (no `SELECT  FROM` syntax error)
      const defaultRows = await memberRepo.find({ select: {} });
      assert.equal(defaultRows.length, 1);
      assert.equal(defaultRows[0].handle, 'alice');

      // All-false select object throws clear QueryError (no `SELECT  FROM` syntax error)
      await assert.rejects(() => memberRepo.find({ select: { handle: false } }), QueryError);

      // Nested relations through hidden PK (`Org.id` & `Team.id` both have select(false))
      const loadedMembers = await memberRepo.find({
        relations: { team: { org: true } },
      });
      assert.equal(loadedMembers.length, 1);
      assert.equal(loadedMembers[0].team?.name, 'Core');
      assert.equal(loadedMembers[0].team?.id, undefined, 'hidden Team.id must stay stripped after nested load');
      assert.equal(loadedMembers[0].team?.org?.code, 'ACME');

      const loadedOrgs = await orgRepo.find({
        relations: { teams: { members: true } },
      });
      assert.equal(loadedOrgs.length, 1);
      assert.equal(loadedOrgs[0].teams.length, 2);
      const coreTeam = loadedOrgs[0].teams.find((t) => t.name === 'Core');
      assert.equal(coreTeam?.members.length, 1);
      assert.equal(coreTeam?.members[0].handle, 'alice');
      assert.equal(coreTeam?.id, undefined, 'hidden Team.id must stay stripped');

      // QueryBuilder leftJoinAndSelect WITHOUT explicit .select() on entities with select(false) PKs
      // must deduplicate root entities, hydrate joined children, and keep hidden PKs stripped
      const qbOrgs = await orgRepo
        .createQueryBuilder('o')
        .leftJoinAndSelect('o.teams', 't')
        .orderBy('o.code', 'ASC')
        .take(5)
        .getMany();
      assert.equal(qbOrgs.length, 1, 'root entity with select(false) PK must deduplicate across to-many join rows');
      assert.equal(qbOrgs[0].id, undefined, 'hidden root PK must not leak');
      assert.deepEqual(
        qbOrgs[0].teams.map((t) => t.name).sort(),
        ['Core', 'Infra']
      );
      assert.equal(qbOrgs[0].teams[0].id, undefined, 'hidden joined PK must not leak');
    } finally {
      await ds.destroy();
    }
  });

  // ---------------------------------------------------------------------------
  // 8. typeorm/typeorm#2195, #4640 & drizzle-team/drizzle-orm#1295 & knex/knex#2897
  //    SQL three-valued logic for inList/notIn containing null + reject null in like/ilike/range ops.
  // ---------------------------------------------------------------------------
  it('typeorm#2195 / #4640 / drizzle#1295 / knex#2897: handles null in inList()/notIn() cleanly and rejects null in like/ilike/range operators', async () => {
    const TagItem = defineEntity({
      name: 'GhTagItem',
      table: 'gh_tag_items',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        label: col.varchar(40).notNull(),
        category: col.varchar(40).nullable(),
      },
    });

    const ds = new DataSource({ type: 'sqlite', database: ':memory:', entities: [TagItem], synchronize: true });
    await ds.initialize();
    try {
      const repo = ds.getRepository(TagItem);
      await repo.insert([
        { label: 'a', category: 'ops' },
        { label: 'b', category: 'eng' },
        { label: 'c', category: null },
        { label: 'd', category: 'null' },
      ]);

      // inList(['ops', null]) matches both 'ops' AND NULL rows
      const inWithNull = await repo.find({ where: { category: inList(['ops', null]) }, order: { label: 'ASC' } });
      assert.deepEqual(
        inWithNull.map((r) => r.label),
        ['a', 'c']
      );
      const inOnlyNull = await repo.find({ where: { category: inList([null]) } });
      assert.deepEqual(
        inOnlyNull.map((r) => r.label),
        ['c']
      );

      // notIn(['ops', null]) avoids SQL `NOT IN ('ops', NULL)` returning 0 rows!
      const notInWithNull = await repo.find({ where: { category: notIn(['ops', null]) }, order: { label: 'ASC' } });
      assert.deepEqual(
        notInWithNull.map((r) => r.label),
        ['b', 'd']
      );
      const notInOnlyNull = await repo.find({ where: { category: notIn([null]) }, order: { label: 'ASC' } });
      assert.deepEqual(
        notInOnlyNull.map((r) => r.label),
        ['a', 'b', 'd']
      );

      // like(null) / ilike(null) must NOT silently coerce null to literal string 'null' and match label 'd'!
      await assert.rejects(() => repo.find({ where: { category: like(null) } }), QueryError);
      await assert.rejects(() => repo.find({ where: { category: ilike(null) } }), QueryError);
      await assert.rejects(() => repo.find({ where: { id: gt(null) } }), QueryError);
      await assert.rejects(() => repo.find({ where: { id: between(null, 5) } }), QueryError);
    } finally {
      await ds.destroy();
    }
  });

  // ---------------------------------------------------------------------------
  // 9. knex/knex#3389, #4709 & drizzle-team/drizzle-orm#1936
  //    Concurrent nested savepoints on beginTransaction() must serialize without sp_1 collision;
  //    failed conn.begin() must not issue a spurious ROLLBACK.
  // ---------------------------------------------------------------------------
  it('knex#3389 / #4709 / drizzle#1936: serializes concurrent savepoints on beginTransaction() and skips ROLLBACK when BEGIN fails', async () => {
    const Note = defineEntity({
      name: 'GhTxNote',
      table: 'gh_tx_notes',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        label: col.varchar(40).notNull(),
      },
    });

    const ds = new DataSource({ type: 'sqlite', database: ':memory:', entities: [Note], synchronize: true });
    await ds.initialize();
    try {
      const tx = await ds.beginTransaction();
      try {
        const repo = tx.getRepository(Note);
        const settled = await Promise.allSettled([
          tx.manager.transaction(async (m) => {
            await m.getRepository(Note).save({ label: 'keep-1' });
          }),
          tx.manager.transaction(async (m) => {
            await m.getRepository(Note).save({ label: 'drop-2' });
            await new Promise((r) => setTimeout(r, 15));
            throw new Error('inner-fail');
          }),
          tx.transaction(async (m) => {
            await m.getRepository(Note).save({ label: 'keep-3' });
          }),
        ]);
        assert.equal(settled[0].status, 'fulfilled');
        assert.equal(settled[1].status, 'rejected');
        assert.equal(settled[2].status, 'fulfilled');
        await tx.commit();
      } catch (err) {
        await tx.rollback();
        throw err;
      }
      const rows = await ds.getRepository(Note).find({ order: { id: 'ASC' } });
      assert.deepEqual(
        rows.map((r) => r.label),
        ['keep-1', 'keep-3']
      );
    } finally {
      await ds.destroy();
    }

    // Failed conn.begin() (e.g. invalid isolationLevel) must NOT send a spurious ROLLBACK
    const pgLog = [];
    const pgDs = new DataSource({
      type: 'custom',
      driver: adaptPgPool({
        async query(text) {
          pgLog.push(text);
          return { rows: [], rowCount: 0 };
        },
        async connect() {
          return {
            async query(text) {
              pgLog.push(text);
              return { rows: [], rowCount: 0 };
            },
            release() {},
          };
        },
        async end() {},
      }),
      entities: [Note],
    });
    await assert.rejects(
      () => pgDs.transaction(async () => {}, { isolationLevel: 'BOGUS_LEVEL' }),
      /Invalid transaction isolation level/
    );
    assert.equal(pgLog.filter((s) => s === 'ROLLBACK').length, 0, 'must not emit ROLLBACK when BEGIN never ran');
  });

  // ---------------------------------------------------------------------------
  // 10. typeorm/typeorm GHSA-2rp8-mm9q-fp49 & #9979 / #5117
  //     Migration codegen statement order for columnsToDrop + indexesToAlter (both up & down),
  //     codegen injection guard on length/precision/scale, duplicate migration name rejection,
  //     and upsert duplicate conflictPaths deduplication.
  // ---------------------------------------------------------------------------
  it('typeorm GHSA-2rp8-mm9q-fp49 / #9979: orders index drop before column drop in up/down, blocks codegen injection, rejects duplicate migration names, and deduplicates upsert conflictPaths', async () => {
    const V1 = defineEntity({
      name: 'MigItem',
      table: 'mig_items',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        legacy: col.varchar(32).nullable(),
        code: col.varchar(32).notNull(),
      },
      indexes: [index('idx_mig_composite', ['legacy', 'code'])],
    });
    const V2 = defineEntity({
      name: 'MigItem',
      table: 'mig_items',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        code: col.varchar(32).notNull(),
      },
      indexes: [index('idx_mig_composite', ['code'])],
    });

    const ds = new DataSource({ type: 'sqlite', database: ':memory:', entities: [V1], synchronize: true });
    await ds.initialize();
    try {
      const gen = await generateMigration({
        name: 'drop_legacy_and_shrink_idx',
        dataSource: ds,
        entities: [V2],
        fromDb: true,
        format: 'mjs',
      });
      assert.equal(gen.hasChanges, true);

      // Verify up() drops idx_mig_composite BEFORE dropping column legacy, and down() re-adds column legacy BEFORE recreating idx_mig_composite
      const upBlock = gen.code.slice(gen.code.indexOf('async up('), gen.code.indexOf('async down('));
      const downBlock = gen.code.slice(gen.code.indexOf('async down('));
      assert.ok(
        upBlock.indexOf('dropIndex("idx_mig_composite"') < upBlock.indexOf('dropColumn("mig_items", "legacy")'),
        `up() must drop altered index before dropping column:\n${upBlock}`
      );
      assert.ok(
        downBlock.indexOf('addColumn("mig_items", "legacy"') < downBlock.indexOf('addIndex("mig_items", "idx_mig_composite"'),
        `down() must re-add dropped column before recreating previous index:\n${downBlock}`
      );

      // Execute the generated migration's up() and down() LIVE on SQLite!
      const modUrl = `data:text/javascript;base64,${Buffer.from(gen.code, 'utf8').toString('base64')}`;
      const { default: generatedMig } = await import(modUrl);
      const runner = new MigrationRunner(ds, [generatedMig]);
      await runner.up();
      await runner.down();

      // Codegen injection guard: tampered snapshot length/precision/scale must throw MigrationError (GHSA-2rp8-mm9q-fp49)
      const poisonedPrev = {
        version: 1,
        dialect: 'sqlite',
        tables: {
          evil_tbl: {
            name: 'evil_tbl',
            schema: null,
            columns: {
              id: { columnName: 'id', kind: 'int', primary: true, nullable: false },
              name: { columnName: 'name', kind: 'varchar', length: '32); process.exit(1); //', nullable: true },
            },
            indexes: {},
            foreignKeys: [],
          },
        },
      };
      await assert.rejects(
        () =>
          generateMigration({
            name: 'drop_evil',
            dialect: new SqliteDialect(),
            entities: [],
            previousSnapshot: poisonedPrev,
            format: 'mjs',
          }),
        MigrationError
      );

      // Duplicate migration names rejected upfront in MigrationRunner
      assert.throws(
        () =>
          new MigrationRunner(ds, [
            { name: '001_init', up() {} },
            { name: '001_init', up() {} },
          ]),
        MigrationError
      );

      // Upsert deduplicates duplicate conflictPaths cleanly on SQLite & Postgres
      const UpsertEnt = defineEntity({
        name: 'GhUpsertItem',
        table: 'gh_upsert_items',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          sku: col.varchar(32).notNull().unique(),
          qty: col.int().notNull().default(1),
        },
      });
      const uds = new DataSource({ type: 'sqlite', database: ':memory:', entities: [UpsertEnt], synchronize: true });
      await uds.initialize();
      try {
        const uRepo = uds.getRepository(UpsertEnt);
        await uRepo.upsert({ sku: 'A1', qty: 5 }, ['sku', 'sku']);
        const updated = await uRepo.upsert({ sku: 'A1', qty: 9 }, ['sku', 'sku']);
        assert.equal(updated.qty, 9);
      } finally {
        await uds.destroy();
      }
    } finally {
      await ds.destroy();
    }
  });

  // ---------------------------------------------------------------------------
  // [H-3] Batched upsert() canonicalizes decimal/uuid/date conflict keys,
  //       deduplicates equivalent keys across chunks (preventing PG ERROR 21000),
  //       and correlates CI text / COLLATE NOCASE / positional RETURNING rows.
  // ---------------------------------------------------------------------------
  it('[H-3] batched upsert() canonicalizes decimal/uuid/date keys, prevents PG 21000 chunk dupes, and correlates COLLATE NOCASE & MySQL CI rows', async () => {
    // 1. SQLite decimal + date conflict key canonicalization & afterInsert emission
    const PriceTier = defineEntity({
      name: 'H3PriceTier',
      table: 'h3_price_tiers',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        amount: col.decimal(10, 2).notNull().unique(),
        label: col.varchar(64).notNull(),
      },
    });
    const DailyMetric = defineEntity({
      name: 'H3DailyMetric',
      table: 'h3_daily_metrics',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        day: col.date().notNull().unique(),
        total: col.int().notNull(),
      },
    });

    /** @type {any[]} */
    const afterInserts = [];
    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [PriceTier, DailyMetric],
      subscribers: [
        {
          afterInsert(entity) {
            afterInserts.push(entity);
          },
        },
      ],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const priceRepo = ds.getRepository(PriceTier);
      // Mixed decimal representations ('10', '10.5', '+25.00', '-0.00') vs SQLite numeric -> '10.00', '10.50', '25.00', '0.00'
      const insertedPrices = await priceRepo.upsert(
        [
          { amount: '10', label: 'ten' },
          { amount: '10.5', label: 'ten-half' },
          { amount: '+25.00', label: 'twenty-five' },
          { amount: '-0.00', label: 'zero' },
        ],
        ['amount']
      );
      assert.equal(insertedPrices.length, 4);
      assert.ok(insertedPrices.every((r) => r !== null), 'decimal batch upsert must not drop rows to null');
      assert.deepEqual(
        insertedPrices.map((r) => [r.amount, r.label]),
        [
          ['10.00', 'ten'],
          ['10.50', 'ten-half'],
          ['25.00', 'twenty-five'],
          ['0.00', 'zero'],
        ]
      );
      assert.equal(afterInserts.length, 4, 'afterInsert must emit for every canonicalized decimal row');

      // Duplicate canonical decimal keys in the same batch ('10' and '+10.00' and '10.000') split cleanly
      const updatedDupes = await priceRepo.upsert(
        [
          { amount: '10', label: 'first' },
          { amount: '+10.00', label: 'second' },
          { amount: '10.000', label: 'third' },
        ],
        ['amount']
      );
      assert.equal(updatedDupes.length, 3);
      assert.ok(updatedDupes.every((r) => r !== null));
      assert.equal(updatedDupes[2].label, 'third');
      assert.equal((await priceRepo.findOneBy({ amount: '10.00' }))?.label, 'third');

      // Date conflict key: '2026-05-01' string vs Date('2026-05-01T15:30:45.123Z')
      const metricRepo = ds.getRepository(DailyMetric);
      const insertedMetrics = await metricRepo.upsert(
        [
          { day: '2026-05-01', total: 10 },
          { day: new Date('2026-05-02T15:30:45.123Z'), total: 20 },
        ],
        ['day']
      );
      assert.equal(insertedMetrics.length, 2);
      assert.ok(insertedMetrics.every((r) => r !== null), 'date batch upsert must not drop rows to null');
      assert.equal(insertedMetrics[0].total, 10);
      assert.equal(insertedMetrics[1].total, 20);
    } finally {
      await ds.destroy();
    }

    // 2. SQLite COLLATE NOCASE text conflict column (DO UPDATE, scope-filtered DO UPDATE, and DO NOTHING)
    const tenantAls = new AsyncLocalStorage();
    const NocaseUser = defineEntity({
      name: 'H3NocaseUser',
      table: 'h3_nocase_users',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        tenantId: col.varchar(32).notNull(),
        email: col.varchar(120).notNull(),
        name: col.varchar(64).notNull(),
      },
    });
    const ncDs = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [NocaseUser],
      scopes: {
        tenant: {
          appliesTo: (e) => e.hasColumn('tenantId'),
          where: () => ({ tenantId: tenantAls.getStore() }),
          beforeInsert: (row) => ({ ...row, tenantId: tenantAls.getStore() }),
        },
      },
    });
    await ncDs.initialize();
    try {
      await ncDs.execute(
        'CREATE TABLE "h3_nocase_users" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "tenant_id" VARCHAR(32) NOT NULL, "email" VARCHAR(120) NOT NULL UNIQUE COLLATE NOCASE, "name" VARCHAR(64) NOT NULL)'
      );
      const ncRepo = ncDs.getRepository(NocaseUser);

      // Seed existing rows across tenants with mixed-case email
      await tenantAls.run('t1', () => ncRepo.insert({ email: 'Alice@Example.com', name: 'AliceOrig' }));
      await tenantAls.run('t2', () => ncRepo.insert({ email: 'OtherTenant@Example.com', name: 'T2User' }));

      // Scoped batch upsert where:
      // - 'alice@example.com' conflicts case-insensitively with 'Alice@Example.com' (t1 -> updated & returned)
      // - 'othertenant@example.com' conflicts with t2 row (filtered by scope WHERE -> returns null, so res.rows.length < chunkLen!)
      // - 'bob@example.com' is inserted new
      const scopedBatch = await tenantAls.run('t1', () =>
        ncRepo.upsert(
          [
            { email: 'alice@example.com', name: 'AliceUpdated' },
            { email: 'othertenant@example.com', name: 'HijackAttempt' },
            { email: 'bob@example.com', name: 'BobNew' },
          ],
          ['email']
        )
      );
      assert.equal(scopedBatch.length, 3);
      assert.equal(scopedBatch[0]?.email, 'Alice@Example.com');
      assert.equal(scopedBatch[0]?.name, 'AliceUpdated');
      assert.equal(scopedBatch[1], null, 'cross-tenant conflict must still return null');
      assert.equal(scopedBatch[2]?.email, 'bob@example.com');
      assert.equal(scopedBatch[2]?.name, 'BobNew');

      // Single-column DO NOTHING (updateCols = []) on COLLATE NOCASE returns existing row via CI lookup
      await ncDs.execute(
        'CREATE TABLE "h3_nocase_tags" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "slug" VARCHAR(64) NOT NULL UNIQUE COLLATE NOCASE)'
      );
      const NocaseTag = defineEntity({
        name: 'H3NocaseTag',
        table: 'h3_nocase_tags',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          slug: col.varchar(64).notNull().unique(),
        },
      });
      ncDs.registerEntity(NocaseTag);
      const tagRepo = ncDs.getRepository(NocaseTag);
      await tagRepo.insert({ slug: 'TypeScript' });
      const tagRes = await tagRepo.upsert([{ slug: 'typescript' }, { slug: 'nulweld' }], ['slug']);
      assert.equal(tagRes.length, 2);
      assert.equal(tagRes[0]?.slug, 'TypeScript');
      assert.equal(tagRes[1]?.slug, 'nulweld');

      // Case-sensitive ambiguity guard: when a chunk has BOTH 'Alice' and 'alice' on a case-sensitive
      // unique column and one is scope-filtered (t2), CI fallback MUST NOT falsely cross-match the other!
      await ncDs.execute(
        'CREATE TABLE "h3_cs_users" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "tenant_id" VARCHAR(32) NOT NULL, "email" VARCHAR(120) NOT NULL UNIQUE, "name" VARCHAR(64) NOT NULL)'
      );
      const CsUser = defineEntity({
        name: 'H3CsUser',
        table: 'h3_cs_users',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          tenantId: col.varchar(32).notNull(),
          email: col.varchar(120).notNull().unique(),
          name: col.varchar(64).notNull(),
        },
      });
      ncDs.registerEntity(CsUser);
      const csRepo = ncDs.getRepository(CsUser);
      await tenantAls.run('t2', () => csRepo.insert({ email: 'Alice', name: 'T2Alice' }));
      await tenantAls.run('t1', () => csRepo.insert({ email: 'alice', name: 'T1alice' }));
      const csBatch = await tenantAls.run('t1', () =>
        csRepo.upsert(
          [
            { email: 'Alice', name: 'HijackT2' },
            { email: 'alice', name: 'UpdatedT1' },
          ],
          ['email']
        )
      );
      assert.equal(csBatch[0], null, 'case-sensitive cross-tenant row must stay null and not falsely CI-match sibling row');
      assert.equal(csBatch[1]?.email, 'alice');
      assert.equal(csBatch[1]?.name, 'UpdatedT1');
    } finally {
      await ncDs.destroy();
    }

    // 3. Mock Postgres driver: verifies UUID uppercase/lowercase & decimal/date chunk splitting (no PG 21000)
    //    AND positional fallback when a DB trigger transforms a conflict key on RETURNING
    const PgItem = defineEntity({
      name: 'H3PgItem',
      table: 'h3_pg_items',
      columns: {
        id: col.uuid().primaryKey(),
        amount: col.decimal(10, 2).notNull(),
        day: col.date().notNull(),
        label: col.varchar(64).notNull(),
      },
    });
    /** @type {Array<{ sql: string, params: unknown[] }>} */
    const pgQueries = [];
    const pgAfterInserts = [];
    const mockPgDriver = {
      dialect: new PostgresDialect(),
      isConnected: true,
      async connect() {},
      async close() {},
      async query(sqlStr, params = []) {
        pgQueries.push({ sql: sqlStr, params });
        // Parse row count from VALUES tuples and return PG-canonicalized values (lowercase UUID, fixed-scale numeric, midnight Date)
        const colCount = 4;
        const rowCount = Math.floor(params.length / colCount);
        const rows = [];
        for (let i = 0; i < rowCount; i++) {
          const base = i * colCount;
          rows.push({
            id: String(params[base]).trim().toLowerCase(),
            amount: Number(params[base + 1]).toFixed(2),
            day: new Date(String(params[base + 2]).slice(0, 10) + 'T00:00:00.000Z'),
            label: params[base + 3],
          });
        }
        return { rows, rowCount: rows.length };
      },
      async execute() {
        return { rowCount: 0 };
      },
      async acquireConnection() {
        throw new Error('not used');
      },
      async releaseConnection() {},
      async ping() {
        return true;
      },
    };
    const pgDs = new DataSource({
      type: 'custom',
      driver: mockPgDriver,
      entities: [PgItem],
      subscribers: [{ afterInsert(e) { pgAfterInserts.push(e); } }],
    });
    await pgDs.initialize();
    try {
      const pgRepo = pgDs.getRepository(PgItem);
      const u1Upper = '550E8400-E29B-41D4-A716-446655440000';
      const u1Lower = '550e8400-e29b-41d4-a716-446655440000';
      const u2Upper = '660E8400-E29B-41D4-A716-446655440001';

      // Batch contains both uppercase and lowercase forms of u1 -> MUST split into 2 SQL statements (preventing PG ERROR 21000!)
      const pgRes = await pgRepo.upsert(
        [
          { id: u1Upper, amount: '10', day: '2026-05-01', label: 'v1' },
          { id: u2Upper, amount: '20.5', day: new Date('2026-05-02T18:45:00.000Z'), label: 'v1' },
          { id: u1Lower, amount: '+10.00', day: '2026-05-01T12:00:00.000Z', label: 'v2' },
        ],
        ['id']
      );
      assert.equal(pgRes.length, 3);
      assert.ok(pgRes.every((r) => r !== null), 'PG canonicalized UUID rows must correlate cleanly');
      assert.equal(pgRes[0].id, u1Lower);
      assert.equal(pgRes[1].id, u2Upper.toLowerCase());
      assert.equal(pgRes[2].id, u1Lower);
      assert.equal(pgAfterInserts.length, 3);
      assert.equal(pgQueries.length, 2, 'equivalent uppercase/lowercase UUIDs must split into separate SQL chunks to avoid PG ERROR 21000');

      // Positional RETURNING fallback when DB pads/transforms a conflict column (e.g. CHAR(8) padding)
      // and res.rows.length === chunkLen
      const origQuery = mockPgDriver.query;
      mockPgDriver.query = async (sqlStr, params = []) => {
        const res = await origQuery(sqlStr, params);
        res.rows = res.rows.map((r) => ({ ...r, label: String(r.label).padEnd(8, ' ') }));
        return res;
      };
      const paddedRes = await pgRepo.upsert(
        [
          { id: u1Lower, amount: '10', day: '2026-05-01', label: 'alpha' },
          { id: u2Upper, amount: '20', day: '2026-05-02', label: 'beta' },
        ],
        ['label']
      );
      assert.equal(paddedRes.length, 2);
      assert.equal(paddedRes[0]?.label, 'alpha   ');
      assert.equal(paddedRes[1]?.label, 'beta    ');
      assert.equal(pgAfterInserts.length, 5);
    } finally {
      await pgDs.destroy();
    }

    // 4. Mock MySQL CI collation batch upsert (DO UPDATE post-fetch AND DO NOTHING pre-check)
    const MyUser = defineEntity({
      name: 'H3MyUser',
      table: 'h3_my_users',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        email: col.varchar(120).notNull().unique(),
        name: col.varchar(64).notNull().default('member'),
      },
    });
    /** @type {Map<string, { id: number, email: string, name: string }>} */
    const myStore = new Map([['alice@example.com', { id: 1, email: 'Alice@Example.com', name: 'Orig' }]]);
    let myNextId = 2;
    const myAfterInserts = [];
    const mockMyDriver = {
      dialect: new MysqlDialect(),
      isConnected: true,
      async connect() {},
      async close() {},
      async query(sqlStr, params = []) {
        // SELECT ... WHERE `email` IN (?, ?) with case-insensitive matching (utf8mb4_0900_ai_ci)
        const rows = [];
        for (const p of params) {
          const hit = myStore.get(String(p).toLowerCase());
          if (hit) rows.push({ id: hit.id, email: hit.email, name: hit.name });
        }
        return { rows, rowCount: rows.length };
      },
      async execute(sqlStr, params = []) {
        const isUpdate = sqlStr.includes('`name` = VALUES(`name`)');
        const colCount = 2;
        const n = Math.floor(params.length / colCount);
        let affected = 0;
        let firstInsertId = 0;
        for (let i = 0; i < n; i++) {
          const email = String(params[i * 2]);
          const name = String(params[i * 2 + 1]);
          const low = email.toLowerCase();
          const existing = myStore.get(low);
          if (existing) {
            if (isUpdate) {
              existing.name = name;
              affected += 2;
            } else {
              affected += 1; // CLIENT_FOUND_ROWS on duplicate no-op
            }
          } else {
            const id = myNextId++;
            if (!firstInsertId) firstInsertId = id;
            myStore.set(low, { id, email, name });
            affected += 1;
          }
        }
        return { rowCount: affected, insertId: firstInsertId };
      },
      async acquireConnection() {
        throw new Error('not used');
      },
      async releaseConnection() {},
      async ping() {
        return true;
      },
    };
    const myDs = new DataSource({
      type: 'custom',
      driver: mockMyDriver,
      entities: [MyUser],
      subscribers: [{ afterInsert({ entity }) { myAfterInserts.push(entity); } }],
    });
    await myDs.initialize();
    try {
      const myRepo = myDs.getRepository(MyUser);
      const myRes = await myRepo.upsert(
        [
          { email: 'alice@example.com', name: 'Updated' },
          { email: 'bob@example.com', name: 'Bob' },
        ],
        ['email']
      );
      assert.equal(myRes.length, 2);
      assert.equal(myRes[0]?.email, 'Alice@Example.com');
      assert.equal(myRes[0]?.name, 'Updated');
      assert.equal(myRes[1]?.email, 'bob@example.com');
      assert.equal(myAfterInserts.length, 2);

      // DO NOTHING batch on MySQL CI (name omitted -> insert-only default -> updateCols = []):
      // pre-existing 'ALICE@EXAMPLE.COM' must match 'Alice@Example.com' and NOT emit spurious afterInsert
      myAfterInserts.length = 0;
      const myDoNothing = await myRepo.upsert(
        [
          { email: 'ALICE@EXAMPLE.COM' },
          { email: 'carol@example.com' },
        ],
        ['email']
      );
      assert.equal(myDoNothing.length, 2);
      assert.equal(myDoNothing[0]?.email, 'Alice@Example.com');
      assert.equal(myDoNothing[0]?.name, 'Updated');
      assert.equal(myDoNothing[1]?.email, 'carol@example.com');
      assert.equal(myAfterInserts.length, 1, 'pre-existing CI MySQL duplicate no-op must not emit afterInsert');
      assert.equal(myAfterInserts[0].email, 'carol@example.com');
    } finally {
      await myDs.destroy();
    }
  });

  // ---------------------------------------------------------------------------
  // [H-4] WriteQueryBuilder.execute() inside TransactionHandle must use qb._manager.transaction()
  //       so SQLite never deadlocks and savepoint + subscriber ALS isolation stay intact.
  // ---------------------------------------------------------------------------
  it('[H-4] WriteQueryBuilder.execute() inside TransactionHandle avoids SQLite deadlock, isolates savepoints, and preserves subscriber ALS', async () => {
    const Ledger = defineEntity({
      name: 'H4Ledger',
      table: 'h4_ledger',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        code: col.varchar(32).notNull(),
        status: col.varchar(32).notNull().default('pending'),
      },
    });

    let failNextUpdateSub = false;
    /** @type {number[]} */
    const subscriberVisibleRowCounts = [];

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      acquireTimeoutMs: 250, // Short timeout so any connection-pool deadlock fails immediately
      entities: [Ledger],
      subscribers: [
        {
          async beforeUpdate(_payload, _mgr) {
            // Query via DataSource (ambient ALS) to verify subscriber runs inside the SAME TransactionHandle connection!
            const rows = await ds.query('SELECT COUNT(*) AS cnt FROM "h4_ledger"');
            subscriberVisibleRowCounts.push(Number(rows.rows[0].cnt));
            if (failNextUpdateSub) {
              throw new Error('Injected subscriber failure');
            }
          },
        },
      ],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const repo = ds.getRepository(Ledger);
      await repo.insert({ code: 'INIT', status: 'pending' });

      // 1. Inside TransactionHandle: insert an uncommitted row, then run WriteQueryBuilder update() + delete()
      const tx = await ds.beginTransaction();
      try {
        const txRepo = tx.getRepository(Ledger);
        await txRepo.insert({ code: 'UNCOMMITTED', status: 'pending' });

        // Previously deadlocked on SQLite waiting for pool lock!
        const updRes = await txRepo
          .createQueryBuilder('l')
          .update({ status: 'paid' })
          .where('l.code = :c', { c: 'UNCOMMITTED' })
          .execute();
        assert.equal(updRes.affected, 1);
        // Subscriber saw BOTH committed + uncommitted rows via ds.query() ALS!
        assert.deepEqual(subscriberVisibleRowCounts, [2]);

        // Savepoint rollback inside WriteQueryBuilder preserves earlier uncommitted work in outer TransactionHandle
        failNextUpdateSub = true;
        await assert.rejects(
          () =>
            txRepo
              .createQueryBuilder('l')
              .update({ status: 'failed' })
              .where('l.code = :c', { c: 'INIT' })
              .execute(),
          /Injected subscriber failure/
        );
        failNextUpdateSub = false;

        // Outer TransactionHandle is still active and preserves earlier uncommitted UNCOMMITTED='paid' row
        const inTx = await txRepo.find({ order: { id: 'ASC' } });
        assert.deepEqual(
          inTx.map((r) => [r.code, r.status]),
          [
            ['INIT', 'pending'],
            ['UNCOMMITTED', 'paid'],
          ]
        );

        // Rolling back outer TransactionHandle rolls back ALL writes including WriteQueryBuilder's update
        await tx.rollback();
      } finally {
        if (tx.isActive) await tx.rollback();
      }

      const afterRollback = await repo.find({ order: { id: 'ASC' } });
      assert.deepEqual(
        afterRollback.map((r) => [r.code, r.status]),
        [['INIT', 'pending']]
      );

      // 2. WriteQueryBuilder.delete() inside TransactionHandle commits cleanly
      const tx2 = await ds.beginTransaction();
      try {
        const txRepo2 = tx2.getRepository(Ledger);
        const delRes = await txRepo2
          .createQueryBuilder('l')
          .delete()
          .where('l.code = :c', { c: 'INIT' })
          .execute();
        assert.equal(delRes.affected, 1);
        await tx2.commit();
      } finally {
        if (tx2.isActive) await tx2.rollback();
      }
      assert.equal(await repo.count(), 0);
    } finally {
      await ds.destroy();
    }
  });

  // ---------------------------------------------------------------------------
  // [H-5] Destructive Repository mutations (update, delete, softDelete, restore)
  //       reject undefined criteria keys even when paired with another key.
  // ---------------------------------------------------------------------------
  it('[H-5] update(), delete(), softDelete(), and restore() fail closed on undefined criteria keys paired with other keys', async () => {
    const Doc = defineEntity({
      name: 'H5Doc',
      table: 'h5_docs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        status: col.varchar(32).notNull(),
        title: col.varchar(64).notNull(),
        deletedAt: col.deletedAt(),
      },
    });

    let subCalls = 0;
    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [Doc],
      subscribers: [
        {
          beforeUpdate() { subCalls += 1; },
          beforeRemove() { subCalls += 1; },
          beforeSoftRemove() { subCalls += 1; },
        },
      ],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const repo = ds.getRepository(Doc);
      const a = await repo.insert({ status: 'open', title: 'Alpha' });
      const b = await repo.insert({ status: 'open', title: 'Beta' });

      // Paired undefined key MUST throw QueryError and NEVER widen the write to all status='open' rows
      await assert.rejects(() => repo.update({ status: 'open', id: undefined }, { title: 'Wiped' }), QueryError);
      await assert.rejects(() => repo.update(or({ status: 'open' }, { id: undefined }), { title: 'Wiped' }), QueryError);
      await assert.rejects(() => repo.update({ status: 'open', id: undefined }, { title: 'Wiped' }, { allowEmptyCriteria: true }), QueryError);
      await assert.rejects(() => repo.delete({ status: 'open', id: undefined }), QueryError);
      await assert.rejects(() => repo.delete(and({ status: 'open' }, { id: undefined })), QueryError);
      await assert.rejects(() => repo.softDelete({ status: 'open', id: undefined }), QueryError);
      await assert.rejects(() => repo.softDelete({ status: 'open', id: undefined }, { allowEmptyCriteria: true }), QueryError);

      assert.equal(subCalls, 0, 'subscribers must not fire when undefined criteria keys are rejected');

      // Soft-delete row a legitimately, then ensure restore() rejects paired undefined key
      await repo.softDelete({ id: a.id });
      await assert.rejects(() => repo.restore({ status: 'open', id: undefined }), QueryError);
      await assert.rejects(() => repo.restore({ status: 'open', id: undefined }, { allowEmptyCriteria: true }), QueryError);

      // Verify row b was untouched and row a is still soft-deleted
      const active = await repo.find();
      assert.equal(active.length, 1);
      assert.equal(active[0].id, b.id);
      assert.equal(active[0].title, 'Beta');
    } finally {
      await ds.destroy();
    }
  });

  // ---------------------------------------------------------------------------
  // [M-7] select: false class-field initializers must not leak in find(),
  //       _insertOne(), _insertMany() DEFAULT VALUES, _saveOne(), or upsert().
  // ---------------------------------------------------------------------------
  it('[M-7] strips unselected select: false class-field initializers across find(), insert(), DEFAULT VALUES batch insert, save(), upsert(), and QueryBuilder', async () => {
    class SecretAccount {
      id;
      code = 'auto';
      secret = 'LEAKED_CLASS_INITIALIZER';
      pin = '9999';
    }
    Entity({ table: 'm7_secret_accounts' })(SecretAccount);
    PrimaryGeneratedColumn('increment')(SecretAccount.prototype, 'id');
    Column({ type: 'varchar', length: 32, default: 'auto', nullable: true })(SecretAccount.prototype, 'code');
    Column({ type: 'varchar', length: 64, select: false, nullable: true })(SecretAccount.prototype, 'secret');
    Column({ type: 'varchar', length: 16, select: false, nullable: true })(SecretAccount.prototype, 'pin');

    // Pure DEFAULT VALUES class entity (no explicit non-autoInc defaults)
    class DefaultOnlySecret {
      id;
      secret = 'LEAKED_DEFAULT_VALUES_SECRET';
    }
    Entity({ table: 'm7_default_only_secrets' })(DefaultOnlySecret);
    PrimaryGeneratedColumn('increment')(DefaultOnlySecret.prototype, 'id');
    Column({ type: 'varchar', length: 64, select: false, nullable: true })(DefaultOnlySecret.prototype, 'secret');

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [SecretAccount, DefaultOnlySecret],
      synchronize: true,
    });
    await ds.initialize();
    try {
      await ds.execute('CREATE UNIQUE INDEX "idx_m7_code" ON "m7_secret_accounts" ("code")');
      const repo = ds.getRepository(SecretAccount);
      const defRepo = ds.getRepository(DefaultOnlySecret);

      // 1. _insertOne() RETURNING
      const single = await repo.insert({ code: 'u1', secret: 'db-secret-1', pin: '1111' });
      assert.equal(Object.hasOwn(single, 'secret'), false, '_insertOne() must not leak select: false class initializer');
      assert.equal(Object.hasOwn(single, 'pin'), false);
      assert.equal(single.secret, undefined);

      // 2. _insertMany() DEFAULT VALUES RETURNING
      const defMany = await defRepo.insert([{}, {}]);
      assert.equal(defMany.length, 2);
      for (const row of defMany) {
        assert.equal(Object.hasOwn(row, 'secret'), false, '_insertMany() DEFAULT VALUES must not leak select: false class initializer');
        assert.equal(row.secret, undefined);
      }

      // 3. _saveOne() UPDATE RETURNING
      const saved = await repo.save({ id: single.id, code: 'u1-upd' });
      assert.equal(Object.hasOwn(saved, 'secret'), false, '_saveOne() UPDATE RETURNING must not leak select: false');
      assert.equal(saved.secret, undefined);

      // 4. _executeUpsertSinglePrepared() RETURNING
      const upSingle = await repo.upsert({ code: 'u1-upd', secret: 'db-secret-2', pin: '2222' }, ['code']);
      assert.equal(Object.hasOwn(upSingle, 'secret'), false, '_executeUpsertSinglePrepared() must not leak select: false');
      assert.equal(Object.hasOwn(upSingle, 'pin'), false);

      // 5. _executeUpsertBatchChunk() RETURNING
      const upBatch = await repo.upsert(
        [
          { code: 'u2', secret: 'db-secret-u2', pin: '3333' },
          { code: 'u3', secret: 'db-secret-u3', pin: '4444' },
        ],
        ['code']
      );
      for (const row of upBatch) {
        assert.equal(Object.hasOwn(row, 'secret'), false);
        assert.equal(Object.hasOwn(row, 'pin'), false);
      }

      // 6. find() / findOne() without addSelect strips ALL select: false class initializers
      const foundAll = await repo.find({ order: { id: 'ASC' } });
      assert.equal(foundAll.length, 3);
      for (const row of foundAll) {
        assert.equal(Object.hasOwn(row, 'secret'), false, 'find() must not leak select: false class initializer');
        assert.equal(Object.hasOwn(row, 'pin'), false);
      }

      // 7. find({ addSelect: ['secret'] }) and find({ select: ['id', 'secret'] }) expose ONLY requested hidden column
      const withSecret = await repo.findOne({ where: { code: 'u1-upd' }, addSelect: ['secret'] });
      assert.equal(withSecret?.secret, 'db-secret-2');
      assert.equal(Object.hasOwn(withSecret, 'pin'), false, 'unrequested select: false column must stay stripped');

      const selectExplicit = await repo.findOne({ where: { code: 'u2' }, select: ['id', 'secret'] });
      assert.equal(selectExplicit?.secret, 'db-secret-u2');
      assert.equal(Object.hasOwn(selectExplicit, 'pin'), false);

      // 8. QueryBuilder.getMany() strips unselected select: false and preserves addSelect
      const qbDefault = await repo.createQueryBuilder('a').where('a.code = :c', { c: 'u2' }).getOne();
      assert.equal(Object.hasOwn(qbDefault, 'secret'), false);
      const qbWithSecret = await repo
        .createQueryBuilder('a')
        .addSelect('a.secret')
        .where('a.code = :c', { c: 'u2' })
        .getOne();
      assert.equal(qbWithSecret?.secret, 'db-secret-u2');
      assert.equal(Object.hasOwn(qbWithSecret, 'pin'), false);
    } finally {
      await ds.destroy();
    }
  });

  // ---------------------------------------------------------------------------
  // [L-4] JSON column serialization rejects prototype-pollution keys returned
  //       from custom .toJSON() methods (including self-returning and TOCTOU).
  // ---------------------------------------------------------------------------
  it('[L-4] serializeColumnValue(json) rejects prototype-pollution keys returned by custom .toJSON()', () => {
    const jsonCol = { kind: 'json', propertyName: 'meta', columnName: 'meta' };
    const dialect = new SqliteDialect();

    // Direct .toJSON() returning __proto__
    assert.throws(
      () =>
        serializeColumnValue(
          jsonCol,
          {
            toJSON() {
              return JSON.parse('{"__proto__":{"polluted":true}}');
            },
          },
          dialect
        ),
      TypeError
    );

    // Nested .toJSON() returning constructor / prototype
    assert.throws(
      () =>
        serializeColumnValue(
          jsonCol,
          {
            nested: {
              toJSON() {
                return { constructor: { prototype: { polluted: true } } };
              },
            },
          },
          dialect
        ),
      TypeError
    );

    // .toJSON() returning `this` with forbidden own key (no infinite recursion)
    const selfRef = {
      toJSON() {
        return this;
      },
    };
    Object.defineProperty(selfRef, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });
    assert.throws(() => serializeColumnValue(jsonCol, selfRef, dialect), TypeError);

    // Safe custom .toJSON() still serializes cleanly
    const safeCustom = {
      cents: 4200,
      toJSON() {
        return { amount: '42.00' };
      },
    };
    assert.equal(serializeColumnValue(jsonCol, safeCustom, dialect), '{"amount":"42.00"}');
  });
});
