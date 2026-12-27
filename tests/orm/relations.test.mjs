import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DataSource,
  defineEntity,
  col,
  sql,
  subscribeOrmQueries,
} from '../../packages/orm/index.js';

describe('@nulweld/orm — Explicit Batched Relations, Cascades, ManyToMany & QueryBuilder Joins', () => {
  it('loads ManyToOne, OneToMany, and nested relations via batched WHERE fk IN (...) queries with zero N+1', async () => {
    const CustomerEntity = defineEntity({
      name: 'Customer',
      table: 'customers',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        name: col.varchar(100).notNull(),
      },
      relations: (r) => ({
        orders: r.oneToMany(() => OrderEntity, { mappedBy: 'customer' }),
      }),
    });

    const ProductEntity = defineEntity({
      name: 'Product',
      table: 'products',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        sku: col.varchar(50).notNull().unique(),
        title: col.varchar(120).notNull(),
      },
    });

    const OrderEntity = defineEntity({
      name: 'Order',
      table: 'orders',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        orderNumber: col.varchar(64).notNull(),
        status: col.enum(['draft', 'confirmed']).default('draft'),
        deletedAt: col.deletedAt(),
      },
      relations: (r) => ({
        customer: r.manyToOne(() => CustomerEntity, { foreignKey: 'customerId', onDelete: 'RESTRICT' }),
        items: r.oneToMany(() => OrderItemEntity, { mappedBy: 'order', cascade: ['insert', 'update'] }),
      }),
    });

    const OrderItemEntity = defineEntity({
      name: 'OrderItem',
      table: 'order_items',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        quantity: col.int().notNull(),
        unitPrice: col.decimal(10, 2).notNull(),
      },
      relations: (r) => ({
        order: r.manyToOne(() => OrderEntity, { foreignKey: 'orderId', onDelete: 'CASCADE' }),
        product: r.manyToOne(() => ProductEntity, { foreignKey: 'productId', onDelete: 'RESTRICT' }),
      }),
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [CustomerEntity, ProductEntity, OrderEntity, OrderItemEntity],
      synchronize: true,
    });
    await ds.initialize();

    try {
      const custRepo = ds.getRepository(CustomerEntity);
      const prodRepo = ds.getRepository(ProductEntity);
      const orderRepo = ds.getRepository(OrderEntity);

      const c1 = await custRepo.save({ name: 'Acme Corp' });
      const c2 = await custRepo.save({ name: 'Globex Inc' });
      const p1 = await prodRepo.save({ sku: 'SKU-A', title: 'Steel Plate' });
      const p2 = await prodRepo.save({ sku: 'SKU-B', title: 'Copper Rod' });

      // Cascade insert orders + items (6 orders across 2 customers, 2 items each)
      for (let i = 1; i <= 6; i += 1) {
        const savedOrder = await orderRepo.save({
          orderNumber: `ORD-${i}`,
          status: i % 2 === 0 ? 'confirmed' : 'draft',
          customerId: i <= 3 ? c1.id : c2.id,
          items: [
            { quantity: i, unitPrice: '10.00', productId: p1.id },
            { quantity: i * 2, unitPrice: '25.50', productId: p2.id },
          ],
        });
        assert.equal(savedOrder.items.length, 2);
        assert.equal(savedOrder.items[0].orderId, savedOrder.id);
      }

      // Count SQL queries executed during deep nested batched load!
      const queries = [];
      const unsub = subscribeOrmQueries((ev) => queries.push(ev.sql));
      let loadedOrders;
      try {
        loadedOrders = await orderRepo.find({
          relations: { customer: true, items: { product: true } },
          order: { orderNumber: 'ASC' },
        });
      } finally {
        unsub();
      }

      // Must be strictly 4 queries total:
      // 1. SELECT orders
      // 2. SELECT customers WHERE id IN (...)
      // 3. SELECT order_items WHERE order_id IN (...)
      // 4. SELECT products WHERE id IN (...)
      assert.equal(queries.length, 4, `Expected 4 batched queries (no N+1), got ${queries.length}: ${queries.join(' | ')}`);
      assert.ok(queries[1].includes('IN ('));
      assert.ok(queries[2].includes('IN ('));
      assert.ok(queries[3].includes('IN ('));

      assert.equal(loadedOrders.length, 6);
      assert.equal(loadedOrders[0].customer.name, 'Acme Corp');
      assert.equal(loadedOrders[5].customer.name, 'Globex Inc');
      assert.equal(loadedOrders[0].items.length, 2);
      assert.ok(loadedOrders[0].items.some((it) => it.product.sku === 'SKU-A'));
      assert.ok(loadedOrders[0].items.some((it) => it.product.sku === 'SKU-B'));

      // Verify zero implicit lazy loading when relations are NOT requested
      const bareOrder = await orderRepo.findOneBy({ orderNumber: 'ORD-1' });
      assert.equal(bareOrder.customer, undefined);
      assert.equal(bareOrder.items, undefined);

      // Cascade update modifies child item in place
      const targetOrder = loadedOrders[0];
      targetOrder.status = 'confirmed';
      targetOrder.items[0].quantity = 99;
      await orderRepo.save(targetOrder);
      const reloaded = await orderRepo.findOne({
        where: { id: targetOrder.id },
        relations: ['items'],
      });
      assert.equal(reloaded.status, 'confirmed');
      assert.ok(reloaded.items.some((it) => it.quantity === 99));

      // QueryBuilder leftJoinAndSelect + innerJoinAndSelect + deduplication + pagination
      const [qbOrders, qbTotal] = await orderRepo
        .createQueryBuilder('o')
        .innerJoinAndSelect('o.customer', 'c')
        .leftJoinAndSelect('o.items', 'it')
        .where('c.name = :name', { name: 'Acme Corp' })
        .orderBy('o.orderNumber', 'ASC')
        .skip(0)
        .take(2)
        .getManyAndCount();
      assert.equal(qbTotal, 3);
      assert.equal(qbOrders.length, 2);
      assert.equal(qbOrders[0].customer.name, 'Acme Corp');
      assert.equal(qbOrders[0].items.length, 2);
    } finally {
      await ds.destroy();
    }
  });

  it('supports OneToOne (owning & inverse) and ManyToMany join tables with bidirectional loading', async () => {
    const UserEntity = defineEntity({
      name: 'Account',
      table: 'accounts',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        username: col.varchar(64).notNull().unique(),
      },
      relations: (r) => ({
        profile: r.oneToOne(() => ProfileEntity, { mappedBy: 'account', cascade: ['insert', 'update'] }),
        roles: r.manyToMany(() => RoleEntity, {
          joinTable: { name: 'account_roles', joinColumn: 'account_id', inverseJoinColumn: 'role_id' },
          cascade: ['insert', 'update'],
        }),
      }),
    });

    const ProfileEntity = defineEntity({
      name: 'Profile',
      table: 'profiles',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        bio: col.text().nullable(),
      },
      relations: (r) => ({
        account: r.oneToOne(() => UserEntity, { foreignKey: 'accountId', onDelete: 'CASCADE' }),
      }),
    });

    const RoleEntity = defineEntity({
      name: 'Role',
      table: 'roles',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        code: col.varchar(40).notNull().unique(),
      },
      relations: (r) => ({
        accounts: r.manyToMany(() => UserEntity, { mappedBy: 'roles' }),
      }),
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [UserEntity, ProfileEntity, RoleEntity],
      synchronize: true,
    });
    await ds.initialize();

    try {
      const userRepo = ds.getRepository(UserEntity);
      const roleRepo = ds.getRepository(RoleEntity);
      const profileRepo = ds.getRepository(ProfileEntity);

      const adminRole = await roleRepo.save({ code: 'ADMIN' });
      const editorRole = await roleRepo.save({ code: 'EDITOR' });

      const alice = await userRepo.save({
        username: 'alice',
        profile: { bio: 'Architect' },
        roles: [adminRole, editorRole],
      });
      const bob = await userRepo.save({
        username: 'bob',
        profile: { bio: 'Reviewer' },
        roles: [editorRole],
      });

      // Owning ManyToMany + inverse OneToOne loading
      const users = await userRepo.find({
        relations: { profile: true, roles: true },
        order: { username: 'ASC' },
      });
      assert.equal(users.length, 2);
      assert.equal(users[0].profile.bio, 'Architect');
      assert.deepStrictEqual(
        users[0].roles.map((r) => r.code).sort(),
        ['ADMIN', 'EDITOR']
      );
      assert.deepStrictEqual(
        users[1].roles.map((r) => r.code),
        ['EDITOR']
      );

      // Owning OneToOne loading
      const loadedProfile = await profileRepo.findOne({
        where: { accountId: alice.id },
        relations: { account: true },
      });
      assert.equal(loadedProfile.account.username, 'alice');

      // Inverse ManyToMany loading (Role -> accounts)
      const editorWithAccounts = await roleRepo.findOne({
        where: { code: 'EDITOR' },
        relations: { accounts: true },
      });
      assert.deepStrictEqual(
        editorWithAccounts.accounts.map((u) => u.username).sort(),
        ['alice', 'bob']
      );

      // Updating ManyToMany replaces join table membership cleanly
      await userRepo.save({ id: alice.id, username: 'alice', roles: [adminRole] });
      const refreshedAlice = await userRepo.findOne({
        where: { id: alice.id },
        relations: { roles: true },
      });
      assert.deepStrictEqual(
        refreshedAlice.roles.map((r) => r.code),
        ['ADMIN']
      );

      // QueryBuilder leftJoinAndSelect across ManyToMany
      const qbRoles = await roleRepo
        .createQueryBuilder('r')
        .leftJoinAndSelect('r.accounts', 'a')
        .where('r.code = :code', { code: 'ADMIN' })
        .getOne();
      assert.equal(qbRoles.accounts.length, 1);
      assert.equal(qbRoles.accounts[0].username, 'alice');
    } finally {
      await ds.destroy();
    }
  });

  it('respects cascade: [insert] vs [update] granularity, rolls back M2M sync atomically on failure, and hydrates bigint nested joins accurately', async () => {
    // 1. cascade: ['insert'] vs ['update'] granularity
    const InsertOnlyParent = defineEntity({
      name: 'InsertOnlyParent',
      table: 'io_parents',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        title: col.varchar(64).notNull(),
      },
      relations: (r) => ({
        children: r.oneToMany(() => InsertOnlyChild, { mappedBy: 'parent', cascade: ['insert'] }),
      }),
    });
    const InsertOnlyChild = defineEntity({
      name: 'InsertOnlyChild',
      table: 'io_children',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        label: col.varchar(64).notNull(),
      },
      relations: (r) => ({
        parent: r.manyToOne(() => InsertOnlyParent, { foreignKey: 'parentId', onDelete: 'CASCADE' }),
      }),
    });

    const UpdateOnlyParent = defineEntity({
      name: 'UpdateOnlyParent',
      table: 'uo_parents',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        title: col.varchar(64).notNull(),
      },
      relations: (r) => ({
        children: r.oneToMany(() => UpdateOnlyChild, { mappedBy: 'parent', cascade: ['update'] }),
      }),
    });
    const UpdateOnlyChild = defineEntity({
      name: 'UpdateOnlyChild',
      table: 'uo_children',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        label: col.varchar(64).notNull(),
      },
      relations: (r) => ({
        parent: r.manyToOne(() => UpdateOnlyParent, { foreignKey: 'parentId', onDelete: 'CASCADE' }),
      }),
    });

    // 2. Transactional M2M sync rollback + 3. Bigint nested joins
    const BigOrder = defineEntity({
      name: 'BigOrder',
      table: 'big_orders',
      columns: {
        id: col.bigint().primaryKey(),
        code: col.varchar(32).notNull(),
      },
      relations: (r) => ({
        lines: r.oneToMany(() => BigLine, { mappedBy: 'order' }),
      }),
    });
    const BigLine = defineEntity({
      name: 'BigLine',
      table: 'big_lines',
      columns: {
        id: col.bigint().primaryKey(),
        sku: col.varchar(32).notNull(),
      },
      relations: (r) => ({
        order: r.manyToOne(() => BigOrder, { foreignKey: 'orderId', onDelete: 'CASCADE' }),
        tags: r.manyToMany(() => BigTag, {
          joinTable: { name: 'big_line_tags', joinColumn: 'line_id', inverseJoinColumn: 'tag_id' },
        }),
      }),
    });
    const BigTag = defineEntity({
      name: 'BigTag',
      table: 'big_tags',
      columns: {
        id: col.bigint().primaryKey(),
        name: col.varchar(32).notNull(),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [InsertOnlyParent, InsertOnlyChild, UpdateOnlyParent, UpdateOnlyChild, BigOrder, BigLine, BigTag],
      synchronize: true,
    });
    await ds.initialize();

    try {
      // Insert-only cascade: inserts children on parent insert, does NOT update children on parent update!
      const ioParentRepo = ds.getRepository(InsertOnlyParent);
      const ioChildRepo = ds.getRepository(InsertOnlyChild);
      const p1 = await ioParentRepo.save({ title: 'P1', children: [{ label: 'orig' }] });
      assert.equal(await ioChildRepo.count(), 1);
      const c1 = (await ioChildRepo.find())[0];
      await ioParentRepo.save({ id: p1.id, title: 'P1-updated', children: [{ id: c1.id, label: 'mutated' }] });
      assert.equal((await ioChildRepo.findOneBy({ id: c1.id })).label, 'orig', 'cascade: [insert] must not cascade on update');

      // Update-only cascade: does NOT insert children on parent insert, DOES update existing children on parent update!
      const uoParentRepo = ds.getRepository(UpdateOnlyParent);
      const uoChildRepo = ds.getRepository(UpdateOnlyChild);
      const u1 = await uoParentRepo.save({ title: 'U1', children: [{ label: 'ignored-on-insert' }] });
      assert.equal(await uoChildRepo.count(), 0, 'cascade: [update] must not cascade on insert');
      const existingUc = await uoChildRepo.save({ label: 'before', parentId: u1.id });
      await uoParentRepo.save({
        id: u1.id,
        title: 'U1-updated',
        children: [{ id: existingUc.id, label: 'after' }, { label: 'new-child-skipped' }],
      });
      assert.equal(await uoChildRepo.count(), 1, 'cascade: [update] must not insert brand-new children');
      assert.equal((await uoChildRepo.findOneBy({ id: existingUc.id })).label, 'after');

      // Bigint nested joins: Order -> lines (bigint PK) -> tags (multiple tags per line)
      const orderRepo = ds.getRepository(BigOrder);
      const lineRepo = ds.getRepository(BigLine);
      const tagRepo = ds.getRepository(BigTag);
      const tA = await tagRepo.save({ id: 1001n, name: 'fragile' });
      const tB = await tagRepo.save({ id: 1002n, name: 'express' });
      const ord = await orderRepo.save({ id: 5001n, code: 'BO-1' });
      const line = await lineRepo.save({ id: 9001n, sku: 'GLASS-1', orderId: ord.id, tags: [tA, tB] });

      const joinedOrder = await orderRepo
        .createQueryBuilder('o')
        .leftJoinAndSelect('o.lines', 'l')
        .leftJoinAndSelect('l.tags', 't')
        .where('o.id = :id', { id: 5001n })
        .getOne();
      assert.ok(joinedOrder);
      assert.equal(joinedOrder.lines.length, 1);
      assert.equal(joinedOrder.lines[0].id, 9001n);
      assert.deepStrictEqual(
        joinedOrder.lines[0].tags.map((t) => t.name).sort(),
        ['express', 'fragile'],
        'Both grandchild tags must attach to the same bigint-PK child without losing nested rows'
      );

      // Transactional M2M sync: failing INSERT (invalid FK tag_id) rolls back DELETE so existing links remain intact!
      await assert.rejects(() =>
        lineRepo.save({
          id: line.id,
          sku: 'GLASS-1',
          orderId: ord.id,
          tags: [tA, { id: 999999n, name: 'non-existent-fk' }],
        })
      );
      const afterFailedSync = await lineRepo.findOne({ where: { id: line.id }, relations: ['tags'] });
      assert.deepStrictEqual(
        afterFailedSync.tags.map((t) => t.name).sort(),
        ['express', 'fragile'],
        'Failed M2M sync must roll back DELETE and preserve previous links'
      );
    } finally {
      await ds.destroy();
    }
  });

  it('parenthesizes JOIN ON extraCondition/scopes, supports SqlFragment joins, fixes 3-level shared intermediate hydration, filter-only to-many take(), afterLoad on joins, Buffer PKs, hidden FK/PK, and cascade remove', async () => {
    const Addr = defineEntity({
      name: 'Addr',
      table: 'rel_addrs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        tenantId: col.varchar(16).notNull(),
        city: col.varchar(64).notNull(),
        customerId: col.int().notNull().select(false),
      },
      relations: (r) => ({
        customer: r.manyToOne(() => Cust, { foreignKey: 'customerId' }),
      }),
    });
    const Cust = defineEntity({
      name: 'Cust',
      table: 'rel_custs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        tenantId: col.varchar(16).notNull(),
        name: col.varchar(64).notNull(),
      },
      relations: (r) => ({
        addresses: r.oneToMany(() => Addr, { mappedBy: 'customer', cascade: ['remove'] }),
        orders: r.oneToMany(() => Ord, { mappedBy: 'customer' }),
      }),
    });
    const Ord = defineEntity({
      name: 'Ord',
      table: 'rel_ords',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        tenantId: col.varchar(16).notNull(),
        code: col.varchar(32).notNull(),
      },
      relations: (r) => ({
        customer: r.manyToOne(() => Cust, { foreignKey: 'customerId' }),
        lines: r.oneToMany(() => Line, { mappedBy: 'order', cascade: ['insert', 'remove'] }),
      }),
    });
    const Line = defineEntity({
      name: 'Line',
      table: 'rel_lines',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        tenantId: col.varchar(16).notNull(),
        sku: col.varchar(32).notNull(),
      },
      relations: (r) => ({
        order: r.manyToOne(() => Ord, { foreignKey: 'orderId' }),
      }),
    });

    // Binary PK/FK entities for Buffer Map-key normalization
    const BinParent = defineEntity({
      name: 'BinParent',
      table: 'bin_parents',
      columns: {
        id: col.blob().primaryKey(),
        label: col.varchar(32).notNull(),
      },
      relations: (r) => ({
        kids: r.oneToMany(() => BinChild, { mappedBy: 'parent' }),
      }),
    });
    const BinChild = defineEntity({
      name: 'BinChild',
      table: 'bin_children',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        name: col.varchar(32).notNull(),
        parentId: col.blob().notNull(),
      },
      relations: (r) => ({
        parent: r.manyToOne(() => BinParent, { foreignKey: 'parentId' }),
      }),
    });

    let activeTenant = 't1';
    const loadedEvents = [];
    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [Cust, Addr, Ord, Line, BinParent, BinChild],
      scopes: {
        tenant: {
          appliesTo: (e) => e.hasColumn('tenantId'),
          where: () => ({ tenantId: activeTenant }),
          beforeInsert: (row) => ({ ...row, tenantId: activeTenant }),
        },
      },
      subscribers: [
        {
          afterLoad({ entityMeta, entity }) {
            loadedEvents.push(`${entityMeta.name}:${entity.name ?? entity.code ?? entity.city ?? entity.sku ?? ''}`);
          },
        },
      ],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const custRepo = ds.getRepository(Cust);
      const addrRepo = ds.getRepository(Addr);
      const ordRepo = ds.getRepository(Ord);
      const lineRepo = ds.getRepository(Line);

      // Tenant 1 data: 1 shared customer with 2 addresses and 2 orders (each with 2 lines)
      activeTenant = 't1';
      const c1 = await custRepo.insert({ name: 'SharedCo' });
      await addrRepo.insert([
        { city: 'Berlin', customerId: c1.id },
        { city: 'Munich', customerId: c1.id },
      ]);
      const o1 = await ordRepo.insert({
        code: 'O-1',
        customerId: c1.id,
        lines: [{ sku: 'A' }, { sku: 'B' }],
      });
      const o2 = await ordRepo.insert({
        code: 'O-2',
        customerId: c1.id,
        lines: [{ sku: 'A' }, { sku: 'C' }],
      });

      // Tenant 2 data that MUST NOT leak through unparenthesized OR in JOIN ON!
      activeTenant = 't2';
      const c2 = await custRepo.insert({ name: 'OtherTenantCo' });
      await ordRepo.insert({ code: 'O-T2', customerId: c2.id, lines: [{ sku: 'SECRET' }] });

      activeTenant = 't1';

      // 1. JOIN extraCondition with `OR` MUST be parenthesized so it cannot bypass FK or tenant scope!
      const joinOrBuilt = ordRepo
        .createQueryBuilder('o')
        .leftJoinAndSelect('o.lines', 'l', 'l.sku = :a OR l.sku = :b', { a: 'A', b: 'SECRET' })
        .orderBy('o.id', 'ASC')
        .getSqlAndParameters();
      assert.ok(joinOrBuilt.sql.includes('AND ("l"."tenant_id" = ?) AND ("l"."sku" = ? OR "l"."sku" = ?)'));
      const joinOrRows = await ordRepo
        .createQueryBuilder('o')
        .leftJoinAndSelect('o.lines', 'l', 'l.sku = :a OR l.sku = :b', { a: 'A', b: 'SECRET' })
        .orderBy('o.id', 'ASC')
        .getMany();
      assert.equal(joinOrRows.length, 2);
      assert.deepStrictEqual(joinOrRows[0].lines.map((l) => l.sku), ['A']);
      assert.deepStrictEqual(joinOrRows[1].lines.map((l) => l.sku), ['A']);

      // SqlFragment in JOIN extraCondition
      const joinFragRows = await ordRepo
        .createQueryBuilder('o')
        .leftJoinAndSelect('o.lines', 'l', sql`${sql.ident('l', 'sku')} = ${'B'}`)
        .where('o.id = :id', { id: o1.id })
        .getMany();
      assert.deepStrictEqual(joinFragRows[0].lines.map((l) => l.sku), ['B']);

      // 2. 3-level join hydration: O1 and O2 share Customer c1 -> BOTH must get c1.addresses = [Berlin, Munich]!
      loadedEvents.length = 0;
      const threeLevel = await ordRepo
        .createQueryBuilder('o')
        .innerJoinAndSelect('o.customer', 'c')
        .leftJoinAndSelect('c.addresses', 'a')
        .orderBy('o.id', 'ASC')
        .getMany();
      assert.equal(threeLevel.length, 2);
      assert.deepStrictEqual(threeLevel[0].customer.addresses.map((a) => a.city).sort(), ['Berlin', 'Munich']);
      assert.deepStrictEqual(threeLevel[1].customer.addresses.map((a) => a.city).sort(), ['Berlin', 'Munich']);
      // afterLoad emitted on joined entities too!
      assert.ok(loadedEvents.includes('Cust:SharedCo'));
      assert.ok(loadedEvents.includes('Addr:Berlin'));

      // Duplicate addSelect on joined alias is deduplicated
      const dedupQb = ordRepo
        .createQueryBuilder('o')
        .leftJoinAndSelect('o.customer', 'c')
        .addSelect('c.name')
        .addSelect('c.name')
        .getSqlAndParameters();
      const nameOccurrences = dedupQb.sql.split('"c"."name"').length - 1;
      assert.equal(nameOccurrences, 1);

      // 3. Filter-only to-many join (`innerJoin`, NOT `AndSelect`) respects `.take(2)` on deduplicated roots!
      const filterOnlyTake = await ordRepo
        .createQueryBuilder('o')
        .innerJoin('o.lines', 'l')
        .orderBy('o.id', 'ASC')
        .take(2)
        .getMany();
      assert.equal(filterOnlyTake.length, 2);
      assert.deepStrictEqual(filterOnlyTake.map((o) => o.code), ['O-1', 'O-2']);

      // 4. Hidden inverse FK (`Addr.customerId` has `select: false`) still batches relations without leaking customerId
      const custWithAddrs = await custRepo.findOne({ where: { id: c1.id }, relations: { addresses: true } });
      assert.equal(custWithAddrs.addresses.length, 2);
      assert.equal(custWithAddrs.addresses[0].customerId, undefined);

      // 5. Buffer PK/FK batched relation loading via serializePkPart
      const binId = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
      await ds.getRepository(BinParent).insert({ id: binId, label: 'BinRoot' });
      await ds.getRepository(BinChild).insert({ name: 'BinKid', parentId: Buffer.from([0xde, 0xad, 0xbe, 0xef]) });
      const loadedBin = await ds.getRepository(BinParent).find({ relations: { kids: true } });
      assert.equal(loadedBin.length, 1);
      assert.equal(loadedBin[0].kids.length, 1);
      assert.equal(loadedBin[0].kids[0].name, 'BinKid');

      // 6. cascade: ['remove'] deletes child Lines when deleting Order o1
      assert.equal(await lineRepo.count(), 4);
      await ordRepo.delete(o1.id);
      assert.equal(await lineRepo.count(), 2);
      assert.equal(await ordRepo.count(), 1);
      // And deleting Cust c1 cascades remove to Addresses (o2 deleted first)
      await ordRepo.delete(o2.id);
      await custRepo.delete(c1.id);
      assert.equal(await addrRepo.count(), 0);
    } finally {
      await ds.destroy();
    }
  });

  it('[H-15][H-16][M-10] forwards withoutScopes in relation batching/cascades, updates reassigned/nulled owning relations on save(), and rolls back failed cascades atomically', async () => {
    let activeTenant = 't1';

    const OrgEntity = defineEntity({
      name: 'RelOrg',
      table: 'rel_orgs',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        tenantId: col.varchar(32).notNull(),
        name: col.varchar(64).notNull(),
      },
      relations: (r) => ({
        tickets: r.oneToMany(() => TicketEntity, { mappedBy: 'org' }),
      }),
    });

    const TicketEntity = defineEntity({
      name: 'RelTicket',
      table: 'rel_tickets',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        tenantId: col.varchar(32).notNull(),
        code: col.varchar(32).notNull().unique(),
      },
      relations: (r) => ({
        org: r.manyToOne(() => OrgEntity, {
          foreignKey: 'orgId',
          nullable: true,
          cascade: ['insert', 'update'],
        }),
        entries: r.oneToMany(() => TicketEntryEntity, {
          mappedBy: 'ticket',
          cascade: ['insert', 'update'],
        }),
      }),
    });

    const TicketEntryEntity = defineEntity({
      name: 'RelTicketEntry',
      table: 'rel_ticket_entries',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        tenantId: col.varchar(32).notNull(),
        seq: col.varchar(32).notNull().unique(),
      },
      relations: (r) => ({
        ticket: r.manyToOne(() => TicketEntity, { foreignKey: 'ticketId' }),
      }),
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [OrgEntity, TicketEntity, TicketEntryEntity],
      synchronize: true,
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
      const orgRepo = ds.getRepository(OrgEntity);
      const ticketRepo = ds.getRepository(TicketEntity);
      const entryRepo = ds.getRepository(TicketEntryEntity);

      // 1. [H-16] Reassigning owning relation on loaded entity updates FK, and assigning null clears nullable FK
      activeTenant = 't1';
      const org1 = await orgRepo.save({ name: 'Org One' });
      const org2 = await orgRepo.save({ name: 'Org Two' });
      const t1 = await ticketRepo.save({ code: 'TK-1', org: org1 });
      assert.equal(t1.orgId, org1.id);

      // Reload entity so both tLoaded.orgId (org1.id) and tLoaded.org exist
      const tLoaded = await ticketRepo.findOne({ where: { id: t1.id }, relations: { org: true } });
      assert.equal(tLoaded.orgId, org1.id);
      tLoaded.org = org2;
      await ticketRepo.save(tLoaded);
      const afterReassign = await ticketRepo.findOne({ where: { id: t1.id }, relations: { org: true } });
      assert.equal(afterReassign.orgId, org2.id, 'save() must update FK when owning relation is reassigned');
      assert.equal(afterReassign.org.name, 'Org Two');

      // Explicitly nulling nullable owning relation clears FK to null
      afterReassign.org = null;
      await ticketRepo.save(afterReassign);
      const afterNull = await ticketRepo.findOne({ where: { id: t1.id }, relations: { org: true } });
      assert.equal(afterNull.orgId, null, 'save() must clear nullable FK when owning relation is set to null');
      assert.equal(afterNull.org, null);

      // 2. [H-15] withoutScopes: ['tenant'] forwarded in _loadRelationsBatch and _cascadeRelatedEntity
      activeTenant = 't2';
      const orgT2 = await orgRepo.save({ name: 'CrossTenant Org' });
      // Save a ticket in t1 referencing orgT2 with withoutScopes: ['tenant'] (cascade existsCheck sees orgT2 and updates it!)
      activeTenant = 't1';
      const crossTicket = await ticketRepo.save(
        { code: 'TK-CROSS', tenantId: 't1', org: { id: orgT2.id, tenantId: 't2', name: 'CrossTenant Org Updated' } },
        { withoutScopes: ['tenant'] }
      );
      assert.equal(crossTicket.orgId, orgT2.id);

      // Without withoutScopes: ['tenant'], t1 cannot load orgT2
      const scopedLoad = await ticketRepo.findOne({ where: { id: crossTicket.id }, relations: { org: true } });
      assert.equal(scopedLoad.org, null);
      // With withoutScopes: ['tenant'], _loadRelationsBatch loads orgT2 cleanly
      const crossLoad = await ticketRepo.findOne({
        where: { id: crossTicket.id },
        relations: { org: true },
        withoutScopes: ['tenant'],
      });
      assert.equal(crossLoad.org?.id, orgT2.id);
      assert.equal(crossLoad.org?.name, 'CrossTenant Org Updated');

      // 3. [M-10] Atomic cascade rollback on insert() and save() (both standalone and nested inside outer transaction)
      // Pre-seed unique entry seq 'DUP-SEQ' to force the 2nd cascaded child to fail!
      const baseTicket = await ticketRepo.save({ code: 'TK-BASE', entries: [{ seq: 'DUP-SEQ' }] });
      assert.equal(await entryRepo.count(), 1);
      const ticketsBefore = await ticketRepo.count();

      // Failing cascade in insert() MUST roll back parent ticket AND first child entry
      await assert.rejects(() =>
        ticketRepo.insert({
          code: 'TK-FAIL-INSERT',
          entries: [{ seq: 'OK-BEFORE-FAIL-1' }, { seq: 'DUP-SEQ' }],
        })
      );
      assert.equal(await ticketRepo.count(), ticketsBefore, 'Failed insert() cascade must roll back parent row');
      assert.equal(await entryRepo.findOne({ where: { seq: 'OK-BEFORE-FAIL-1' } }), null);

      // Failing cascade in save() MUST roll back parent update AND first child entry
      await assert.rejects(() =>
        ticketRepo.save({
          id: baseTicket.id,
          code: 'TK-BASE-SHOULD-ROLLBACK',
          entries: [{ seq: 'OK-BEFORE-FAIL-2' }, { seq: 'DUP-SEQ' }],
        })
      );
      const unchangedBase = await ticketRepo.findOne({ where: { id: baseTicket.id } });
      assert.equal(unchangedBase.code, 'TK-BASE', 'Failed save() cascade must roll back parent mutation');
      assert.equal(await entryRepo.findOne({ where: { seq: 'OK-BEFORE-FAIL-2' } }), null);

      // Nested inside outer ds.transaction(): failing cascade rolls back its savepoint cleanly without poisoning outer tx
      await ds.transaction(async (em) => {
        const txTicketRepo = em.getRepository(TicketEntity);
        await txTicketRepo.insert({ code: 'TK-OUTER-OK' });
        await assert.rejects(() =>
          txTicketRepo.save({
            code: 'TK-INNER-FAIL',
            entries: [{ seq: 'INNER-CHILD-1' }, { seq: 'DUP-SEQ' }],
          })
        );
      });
      assert.ok(await ticketRepo.findOne({ where: { code: 'TK-OUTER-OK' } }), 'Outer transaction row must survive inner savepoint rollback');
      assert.equal(await ticketRepo.findOne({ where: { code: 'TK-INNER-FAIL' } }), null);
      assert.equal(await entryRepo.findOne({ where: { seq: 'INNER-CHILD-1' } }), null);
    } finally {
      await ds.destroy();
    }
  });

  it('[M-11] uses two-phase bounded PK pagination for QueryBuilder take()/skip()/getOne() with to-many joins', async () => {
    const AuthorEntity = defineEntity({
      name: 'PgAuthor',
      table: 'pg_authors',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        name: col.varchar(64).notNull(),
      },
    });

    const PostEntity = defineEntity({
      name: 'PgPost',
      table: 'pg_posts',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        rank: col.int().notNull(),
        title: col.varchar(64).notNull(),
      },
      relations: (r) => ({
        author: r.manyToOne(() => AuthorEntity, { foreignKey: 'authorId' }),
        comments: r.oneToMany(() => CommentEntity, { mappedBy: 'post', cascade: ['insert'] }),
      }),
    });

    const CommentEntity = defineEntity({
      name: 'PgComment',
      table: 'pg_comments',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        score: col.int().notNull(),
        body: col.varchar(64).notNull(),
      },
      relations: (r) => ({
        post: r.manyToOne(() => PostEntity, { foreignKey: 'postId' }),
      }),
    });

    // Composite PK root with to-many join
    const CompOrder = defineEntity({
      name: 'PgCompOrder',
      table: 'pg_comp_orders',
      columns: {
        tenant: col.varchar(16).primaryKey(),
        num: col.int().primaryKey(),
        label: col.varchar(32).notNull(),
      },
      relations: (r) => ({
        items: r.oneToMany(() => CompItem, { mappedBy: 'order' }),
      }),
    });

    const CompItem = defineEntity({
      name: 'PgCompItem',
      table: 'pg_comp_items',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        orderTenant: col.varchar(16).notNull(),
        orderNum: col.int().notNull(),
        sku: col.varchar(32).notNull(),
      },
      relations: (r) => ({
        order: r.manyToOne(() => CompOrder, { foreignKey: 'orderNum', referencedColumnName: 'num' }),
      }),
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [AuthorEntity, PostEntity, CommentEntity, CompOrder, CompItem],
      synchronize: true,
    });
    await ds.initialize();

    try {
      const authorRepo = ds.getRepository(AuthorEntity);
      const postRepo = ds.getRepository(PostEntity);
      const aB = await authorRepo.save({ name: 'Bravo' });
      const aA = await authorRepo.save({ name: 'Alpha' });

      // Insert 6 posts, each with 3 comments (18 child rows total)
      for (let i = 1; i <= 6; i++) {
        await postRepo.save({
          rank: i,
          title: `Post-${i}`,
          author: i % 2 === 0 ? aA : aB,
          comments: [
            { score: i * 10 + 1, body: `P${i}-C1` },
            { score: i * 10 + 2, body: `P${i}-C2` },
            { score: i * 10 + 3, body: `P${i}-C3` },
          ],
        });
      }

      const loggedSql = [];
      const unsub = subscribeOrmQueries((ev) => loggedSql.push(ev.sql));
      try {
        // 1. skip(1).take(2) ordered by root column: must issue Phase 1 bounded PK query + Phase 2 IN (...)
        loggedSql.length = 0;
        const page = await postRepo
          .createQueryBuilder('p')
          .leftJoinAndSelect('p.comments', 'c')
          .orderBy('p.rank', 'ASC')
          .skip(1)
          .take(2)
          .getMany();

        assert.deepEqual(page.map((p) => p.title), ['Post-2', 'Post-3']);
        assert.equal(page[0].comments.length, 3);
        assert.equal(page[1].comments.length, 3);
        assert.equal(loggedSql.length, 2, 'Expected exactly 2 queries (Phase 1 PK page + Phase 2 hydration)');
        assert.ok(loggedSql[0].includes('LIMIT 2 OFFSET 1'), 'Phase 1 must bound root PK fetch with LIMIT/OFFSET');
        assert.ok(loggedSql[1].includes('IN ('), 'Phase 2 must fetch only the selected root PKs via IN (...)');

        // 2. getOne() with to-many join must ALSO use bounded LIMIT 1 two-phase pagination (never full-table scan!)
        loggedSql.length = 0;
        const one = await postRepo
          .createQueryBuilder('p')
          .leftJoinAndSelect('p.comments', 'c')
          .orderBy('p.rank', 'DESC')
          .getOne();
        assert.equal(one.title, 'Post-6');
        assert.equal(one.comments.length, 3);
        assert.equal(loggedSql.length, 2);
        assert.ok(loggedSql[0].includes('LIMIT 1'));

        // 3. Ordering by joined to-one column (author.name) + tie-break on root column
        const byAuthor = await postRepo
          .createQueryBuilder('p')
          .innerJoinAndSelect('p.author', 'a')
          .leftJoinAndSelect('p.comments', 'c')
          .orderBy('a.name', 'ASC')
          .addOrderBy('p.rank', 'ASC')
          .skip(1)
          .take(2)
          .getMany();
        // Alpha posts are 2, 4, 6; skipping 1 -> Post-4, Post-6
        assert.deepEqual(byAuthor.map((p) => p.title), ['Post-4', 'Post-6']);
        assert.equal(byAuthor[0].author.name, 'Alpha');
        assert.equal(byAuthor[0].comments.length, 3);

        // 4. Ordering by joined to-many column (c.score DESC)
        const byCommentScore = await postRepo
          .createQueryBuilder('p')
          .leftJoinAndSelect('p.comments', 'c')
          .orderBy('c.score', 'DESC')
          .take(2)
          .getMany();
        assert.deepEqual(byCommentScore.map((p) => p.title), ['Post-6', 'Post-5']);
        assert.equal(byCommentScore[0].comments.length, 3);

        // 5. getManyAndCount() with two-phase pagination
        const [pagedRows, totalCount] = await postRepo
          .createQueryBuilder('p')
          .leftJoinAndSelect('p.comments', 'c')
          .where('p.rank >= :min', { min: 3 })
          .orderBy('p.rank', 'ASC')
          .skip(1)
          .take(2)
          .getManyAndCount();
        assert.equal(totalCount, 4);
        assert.deepEqual(pagedRows.map((p) => p.title), ['Post-4', 'Post-5']);
        assert.equal(pagedRows[0].comments.length, 3);

        // 6. Empty page (skip beyond total) short-circuits Phase 2 (only 1 SQL query!)
        loggedSql.length = 0;
        const emptyPage = await postRepo
          .createQueryBuilder('p')
          .leftJoinAndSelect('p.comments', 'c')
          .orderBy('p.rank', 'ASC')
          .skip(50)
          .take(2)
          .getMany();
        assert.deepEqual(emptyPage, []);
        assert.equal(loggedSql.length, 1, 'Empty Phase 1 page must short-circuit Phase 2');
      } finally {
        unsub();
      }
    } finally {
      await ds.destroy();
    }
  });
});
