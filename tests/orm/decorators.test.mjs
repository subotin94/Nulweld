import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  DataSource,
  ENTITY_META,
  COLUMNS_META,
  RELATIONS_META,
  INDEXES_META,
  Entity,
  PrimaryGeneratedColumn,
  PrimaryColumn,
  Column,
  Index,
  Unique,
  ManyToOne,
  OneToMany,
  ManyToMany,
  JoinColumn,
  JoinTable,
  col,
  isEntityTarget,
  resolveEntityMetadata,
  entityToSchema,
} from '../../packages/orm/index.js';
import {
  AuditedBaseEntity,
  CustomerEntity,
  ProfileEntity,
  TagEntity,
  OrderEntity,
  OrderItemEntity,
  TenantCodeEntity,
} from './_entity-fixtures.ts';

describe('@nulweld/orm — TypeORM-style Decorators (End-to-End with SQLite)', () => {
  /** @type {DataSource | null} */
  let ds = null;

  afterEach(async () => {
    if (ds) {
      await ds.destroy();
      ds = null;
    }
  });

  it('writes shared Symbol.for("nulweld.*") metadata with inheritance safety and no duplicate FK columns', () => {
    assert.equal(isEntityTarget(CustomerEntity), true);
    assert.equal(isEntityTarget(OrderEntity), true);
    assert.equal(isEntityTarget(OrderItemEntity), true);
    assert.equal(isEntityTarget(TenantCodeEntity), true);

    assert.equal(CustomerEntity[ENTITY_META].table, 'customers');
    assert.equal(OrderEntity[ENTITY_META].table, 'orders');
    assert.ok(AuditedBaseEntity[COLUMNS_META].id);
    assert.ok(OrderEntity[RELATIONS_META].customer);
    assert.ok(Array.isArray(CustomerEntity[INDEXES_META]));

    // Resolving metadata inherits base audit columns cleanly
    const custMeta = resolveEntityMetadata(CustomerEntity);
    assert.equal(custMeta.table, 'customers');
    assert.equal(custMeta.getPrimaryColumns()[0].propertyName, 'id');
    assert.equal(custMeta.getPrimaryColumns()[0].generated, 'uuidv7');
    assert.equal(custMeta.getCreatedAtColumn()?.propertyName, 'createdAt');
    assert.equal(custMeta.getUpdatedAtColumn()?.propertyName, 'updatedAt');
    assert.equal(custMeta.getDeletedAtColumn()?.propertyName, 'deletedAt');
    assert.equal(custMeta.getVersionColumn()?.propertyName, 'version');

    // No index duplication across subclasses
    const custIdxNames = custMeta.indexes.map((i) => i.name);
    assert.equal(new Set(custIdxNames).size, custIdxNames.length);
    assert.ok(custIdxNames.includes('idx_customers_country_name'));
    assert.ok(custIdxNames.includes('uq_customers_email'));
    assert.ok(custIdxNames.includes('idx_customers_country'));

    // Explicit `@Column('uuid') customerId` + `@JoinColumn({ name: 'customer_id' })` produces ONE column, not two
    const orderMeta = resolveEntityMetadata(OrderEntity);
    const customerIdCols = orderMeta.getColumns().filter(
      (c) => c.propertyName === 'customerId' || c.columnName === 'customer_id',
    );
    assert.equal(customerIdCols.length, 1);
    assert.equal(customerIdCols[0].propertyName, 'customerId');
    assert.equal(customerIdCols[0].columnName, 'customer_id');

    // `@JoinColumn('order_id')` without explicit `@Column` auto-derives camelCase `orderId` -> `order_id`
    const itemMeta = resolveEntityMetadata(OrderItemEntity);
    const orderFkCol = itemMeta.getColumn('orderId');
    assert.ok(orderFkCol, 'expected auto-derived orderId FK column');
    assert.equal(orderFkCol.columnName, 'order_id');

    // `@JoinColumn` placed ABOVE `@OneToOne` still merges cleanly and sets owner=true
    const profileMeta = resolveEntityMetadata(ProfileEntity);
    profileMeta.ensureRelationsFinalized();
    const custRel = profileMeta.relations.customer;
    assert.ok(custRel);
    assert.equal(custRel.isOwning, true);
    assert.equal(custRel.foreignKey, 'customerId');
    assert.equal(profileMeta.getColumn('customerId')?.columnName, 'customer_id');

    // Bare `@Column` on TenantCodeEntity.label & `@PrimaryColumn` on codeKey
    const tenantMeta = resolveEntityMetadata(TenantCodeEntity);
    assert.equal(tenantMeta.getPrimaryColumns()[0].propertyName, 'codeKey');
    assert.equal(tenantMeta.getPrimaryColumns()[0].generated, null);
    assert.ok(tenantMeta.getColumn('label'));
    assert.ok(tenantMeta.indexes.some((i) => i.name === 'uq_tenant_code' && i.unique));
  });

  it('synchronizes tables & indexes and runs full CRUD, soft-delete, restore, and optimistic locking', async () => {
    ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [CustomerEntity, ProfileEntity, OrderEntity, OrderItemEntity, TagEntity, TenantCodeEntity],
      synchronize: true,
    });
    await ds.initialize();

    // Verify indexes were actually created in SQLite DDL
    const { rows: indexRows } = await ds.query(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%'`,
    );
    const createdIndexNames = indexRows.map((r) => r.name);
    assert.ok(createdIndexNames.includes('idx_customers_country_name'), `indexes: ${createdIndexNames}`);
    assert.ok(createdIndexNames.includes('uq_customers_email'));
    assert.ok(createdIndexNames.includes('uq_tenant_code'));

    const customerRepo = ds.getRepository(CustomerEntity);
    const alice = await customerRepo.save(
      customerRepo.create({ name: 'Alice GmbH', email: 'alice@example.com', country: 'DE' }),
    );

    assert.ok(typeof alice.id === 'string' && alice.id.length === 36);
    assert.ok(alice.createdAt instanceof Date);
    assert.ok(alice.updatedAt instanceof Date);
    assert.equal(alice.deletedAt, null);
    assert.equal(alice.version, 1);

    // Update increments @VersionColumn
    alice.name = 'Alice AG';
    const updated = await customerRepo.save(alice);
    assert.equal(updated.name, 'Alice AG');
    assert.equal(updated.version, 2);

    // Optimistic lock conflict when saving stale version
    await assert.rejects(
      () => customerRepo.save({ ...updated, version: 1, name: 'Stale Write' }),
      /optimistic|version|conflict/i,
    );

    // Soft delete hides row from normal find, visible with withDeleted: true, restorable
    await customerRepo.softDelete({ id: alice.id });
    assert.equal(await customerRepo.findOne({ where: { id: alice.id } }), null);

    const deletedRow = await customerRepo.findOne({ where: { id: alice.id }, withDeleted: true });
    assert.ok(deletedRow);
    assert.ok(deletedRow.deletedAt instanceof Date);

    await customerRepo.restore({ id: alice.id });
    const restored = await customerRepo.findOne({ where: { id: alice.id } });
    assert.ok(restored);
    assert.equal(restored.deletedAt, null);
  });

  it('enforces @Unique (single & composite) and supports @PrimaryColumn natural keys', async () => {
    ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [CustomerEntity, ProfileEntity, OrderEntity, OrderItemEntity, TagEntity, TenantCodeEntity],
      synchronize: true,
    });
    await ds.initialize();

    const customerRepo = ds.getRepository(CustomerEntity);
    await customerRepo.save(customerRepo.create({ name: 'One', email: 'dup@example.com' }));
    await assert.rejects(
      () => customerRepo.save(customerRepo.create({ name: 'Two', email: 'dup@example.com' })),
      /UNIQUE/i,
    );

    const tenantRepo = ds.getRepository(TenantCodeEntity);
    const saved = await tenantRepo.save(
      tenantRepo.create({ codeKey: 'k1', tenantId: 't1', code: 'INV', label: 'Invoices' }),
    );
    assert.equal(saved.codeKey, 'k1');

    // Same (tenantId, code) triggers composite @Unique violation
    await assert.rejects(
      () =>
        tenantRepo.save(
          tenantRepo.create({ codeKey: 'k2', tenantId: 't1', code: 'INV', label: 'Duplicate' }),
        ),
      /UNIQUE/i,
    );

    // Different tenant with same code succeeds
    const otherTenant = await tenantRepo.save(
      tenantRepo.create({ codeKey: 'k3', tenantId: 't2', code: 'INV', label: 'Tenant 2 Invoices' }),
    );
    assert.equal(otherTenant.tenantId, 't2');
  });

  it('loads @OneToOne, @ManyToOne, @OneToMany, and @ManyToMany relations with @JoinColumn & @JoinTable', async () => {
    ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [CustomerEntity, ProfileEntity, OrderEntity, OrderItemEntity, TagEntity, TenantCodeEntity],
      synchronize: true,
    });
    await ds.initialize();

    const customerRepo = ds.getRepository(CustomerEntity);
    const profileRepo = ds.getRepository(ProfileEntity);
    const orderRepo = ds.getRepository(OrderEntity);
    const itemRepo = ds.getRepository(OrderItemEntity);
    const tagRepo = ds.getRepository(TagEntity);

    const customer = await customerRepo.save(
      customerRepo.create({ name: 'Nordic Tools', email: 'ops@nordic.example', country: 'SE' }),
    );

    const profile = await profileRepo.save(
      profileRepo.create({ bio: 'B2B supplier', customerId: customer.id }),
    );
    assert.equal(profile.id, 1);

    const urgentTag = await tagRepo.save(tagRepo.create({ slug: 'urgent' }));
    const exportTag = await tagRepo.save(tagRepo.create({ slug: 'export' }));

    const order = await orderRepo.save(
      orderRepo.create({
        orderNumber: 'ORD-2026-001',
        totalAmount: 199.5,
        customerId: customer.id,
        tags: [urgentTag, exportTag],
      }),
    );
    assert.equal(order.status, 'draft');

    await itemRepo.save(itemRepo.create({ sku: 'BOLT-10', qty: 5, unitPrice: 19.9, orderId: order.id }));
    await itemRepo.save(itemRepo.create({ sku: 'NUT-10', qty: 10, unitPrice: 10.0, orderId: order.id }));

    // Load Order with @ManyToOne customer, @OneToMany items, @ManyToMany tags
    const loadedOrder = await orderRepo.findOne({
      where: { id: order.id },
      relations: { customer: true, items: true, tags: true },
    });
    assert.ok(loadedOrder);
    assert.equal(loadedOrder.customer.email, 'ops@nordic.example');
    assert.equal(loadedOrder.items.length, 2);
    assert.deepEqual(
      loadedOrder.items.map((i) => i.sku).sort(),
      ['BOLT-10', 'NUT-10'],
    );
    assert.deepEqual(
      loadedOrder.tags.map((t) => t.slug).sort(),
      ['export', 'urgent'],
    );

    // Load Customer with @OneToOne profile & @OneToMany orders
    const loadedCustomer = await customerRepo.findOne({
      where: { id: customer.id },
      relations: { profile: true, orders: true },
    });
    assert.ok(loadedCustomer);
    assert.equal(loadedCustomer.profile.bio, 'B2B supplier');
    assert.equal(loadedCustomer.orders.length, 1);
    assert.equal(loadedCustomer.orders[0].orderNumber, 'ORD-2026-001');
  });

  it('interoperates with entityToSchema() for @nulweld/schema validation & JSON Schema', () => {
    const orderMeta = resolveEntityMetadata(OrderEntity);
    const schema = entityToSchema(orderMeta);
    const jsonSchema = schema.toJsonSchema();
    assert.equal(jsonSchema.type, 'object');
    assert.ok(jsonSchema.properties.orderNumber);
    assert.ok(jsonSchema.properties.totalAmount);
    assert.ok(jsonSchema.properties.customerId);
    assert.ok(jsonSchema.properties.createdAt);
  });

  it('handles bare @JoinTable, M2M non-owning guard, referencedColumnName, inherited @Index/@Unique, stacked @Column(col.*)+@Unique, and own-property @Entity detection', async () => {
    // 1. Inherited unnamed @Index() and @Unique() compute per-subclass table-scoped names
    class SharedBase {}
    PrimaryGeneratedColumn('increment')(SharedBase.prototype, 'id');
    Column('varchar', { length: 32 })(SharedBase.prototype, 'tenantId');
    Index()(SharedBase.prototype, 'tenantId');
    Column('varchar', { length: 64 })(SharedBase.prototype, 'code');
    Unique(['tenantId', 'code'])(SharedBase);

    class SubAlpha extends SharedBase {}
    Entity('sub_alpha')(SubAlpha);
    class SubBeta extends SharedBase {}
    Entity('sub_beta')(SubBeta);

    const alphaIdx = resolveEntityMetadata(SubAlpha).indexes.map((i) => i.name);
    const betaIdx = resolveEntityMetadata(SubBeta).indexes.map((i) => i.name);
    assert.ok(alphaIdx.includes('idx_sub_alpha_tenant_id'));
    assert.ok(alphaIdx.includes('uq_sub_alpha_tenant_id_code'));
    assert.ok(betaIdx.includes('idx_sub_beta_tenant_id'));
    assert.ok(betaIdx.includes('uq_sub_beta_tenant_id_code'));

    // 2. Undecorated subclass of @Entity() is NOT mistakenly detected as an entity
    class PlainSubclass extends SubAlpha {}
    assert.equal(isEntityTarget(PlainSubclass), false);
    assert.throws(() => resolveEntityMetadata(PlainSubclass), TypeError);

    // 3. @Column(col.varchar(64)) stacked ABOVE @Unique() preserves unique=true and emits no duplicate unique index
    class StackedColEntity {}
    Entity('stacked_cols')(StackedColEntity);
    PrimaryGeneratedColumn('increment')(StackedColEntity.prototype, 'id');
    // Bottom-up decorator evaluation order: @Unique() runs first, then @Column(col.varchar(64))
    Unique()(StackedColEntity.prototype, 'email');
    Column(col.varchar(64))(StackedColEntity.prototype, 'email');

    const stackedMeta = resolveEntityMetadata(StackedColEntity);
    assert.equal(stackedMeta.getColumn('email').unique, true);
    assert.equal(stackedMeta.getColumn('email').length, 64);
    assert.equal(stackedMeta.indexes.length, 0, 'Unnamed property @Unique() must not add a duplicate index');

    // 4. Bare @JoinTable sets owner: true & joinTable: true; invalid double-inverse M2M throws cleanly (no stack overflow)
    class BareLeft {}
    class BareRight {}
    Entity('bare_left')(BareLeft);
    PrimaryGeneratedColumn('increment')(BareLeft.prototype, 'id');
    ManyToMany(() => BareRight, 'lefts')(BareLeft.prototype, 'rights');
    JoinTable(BareLeft.prototype, 'rights'); // bare @JoinTable!

    Entity('bare_right')(BareRight);
    PrimaryGeneratedColumn('increment')(BareRight.prototype, 'id');
    ManyToMany(() => BareLeft, 'rights')(BareRight.prototype, 'lefts');

    const leftRel = resolveEntityMetadata(BareLeft).resolveRelation('rights');
    assert.equal(leftRel.isOwning, true);
    assert.equal(leftRel.joinTableName, 'bare_left_bare_right');
    const rightRel = resolveEntityMetadata(BareRight).resolveRelation('lefts');
    assert.equal(rightRel.isOwning, false);
    assert.equal(rightRel.joinTableName, 'bare_left_bare_right');

    // Misconfigured M2M where BOTH sides have mappedBy and neither is owning -> clear Error, no RangeError stack overflow
    class BadM2mA {}
    class BadM2mB {}
    Entity('bad_a')(BadM2mA);
    PrimaryGeneratedColumn('increment')(BadM2mA.prototype, 'id');
    ManyToMany(() => BadM2mB, { mappedBy: 'as', owner: false })(BadM2mA.prototype, 'bs');
    Entity('bad_b')(BadM2mB);
    PrimaryGeneratedColumn('increment')(BadM2mB.prototype, 'id');
    ManyToMany(() => BadM2mA, { mappedBy: 'bs', owner: false })(BadM2mB.prototype, 'as');
    assert.throws(() => resolveEntityMetadata(BadM2mA).resolveRelation('bs'), /not an owning ManyToMany side/i);

    // 5. @JoinColumn({ referencedColumnName }) honored on both ManyToOne and inverse OneToMany end-to-end
    class CountryRef {}
    class CityRef {}
    Entity('ref_countries')(CountryRef);
    PrimaryGeneratedColumn('increment')(CountryRef.prototype, 'id');
    Column('varchar', { length: 4, unique: true })(CountryRef.prototype, 'isoCode');
    Column('varchar', { length: 64 })(CountryRef.prototype, 'name');
    OneToMany(() => CityRef, 'country')(CountryRef.prototype, 'cities');

    Entity('ref_cities')(CityRef);
    PrimaryGeneratedColumn('increment')(CityRef.prototype, 'id');
    Column('varchar', { length: 64 })(CityRef.prototype, 'name');
    Column('varchar', { length: 4 })(CityRef.prototype, 'countryCode');
    ManyToOne(() => CountryRef, 'cities')(CityRef.prototype, 'country');
    JoinColumn({ name: 'country_code', foreignKey: 'countryCode', referencedColumnName: 'isoCode' })(
      CityRef.prototype,
      'country'
    );

    ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [CountryRef, CityRef],
      synchronize: true,
    });
    await ds.initialize();
    const cRepo = ds.getRepository(CountryRef);
    const cityRepo = ds.getRepository(CityRef);
    await cRepo.save({ isoCode: 'JP', name: 'Japan' });
    await cityRepo.save({ name: 'Tokyo', countryCode: 'JP' });
    await cityRepo.save({ name: 'Osaka', countryCode: 'JP' });

    const loadedCity = await cityRepo.findOne({ where: { name: 'Tokyo' }, relations: { country: true } });
    assert.equal(loadedCity.country.name, 'Japan');
    const loadedCountry = await cRepo.findOne({ where: { isoCode: 'JP' }, relations: { cities: true } });
    assert.deepEqual(loadedCountry.cities.map((c) => c.name).sort(), ['Osaka', 'Tokyo']);
  });

  it('[H-18] subclass decorators merge with inherited parent column and relation metadata without overwriting or mutating parent', async () => {
    class BaseOrg {}
    Entity('base_orgs')(BaseOrg);
    PrimaryGeneratedColumn('increment')(BaseOrg.prototype, 'id');
    Column('varchar', { length: 80 })(BaseOrg.prototype, 'name');

    class BaseDoc {}
    PrimaryGeneratedColumn('increment')(BaseDoc.prototype, 'id');
    Column('varchar', { length: 100, nullable: false })(BaseDoc.prototype, 'code');
    Column(col.varchar(80).nullable())(BaseDoc.prototype, 'tag');
    ManyToOne(() => BaseOrg, { onDelete: 'CASCADE' })(BaseDoc.prototype, 'org');

    class SubDoc extends BaseDoc {}
    Entity('sub_docs')(SubDoc);
    // Subclass adds @Unique() to inherited varchar(100) column and @Column override to builder column
    Unique()(SubDoc.prototype, 'code');
    Unique()(SubDoc.prototype, 'tag');
    // Subclass customizes @JoinColumn on inherited @ManyToOne relation
    JoinColumn({ name: 'custom_org_id' })(SubDoc.prototype, 'org');

    // Also resolve a sibling subclass to prove BaseDoc metadata was NOT mutated
    class PlainSubDoc extends BaseDoc {}
    Entity('plain_sub_docs')(PlainSubDoc);

    const subMeta = resolveEntityMetadata(SubDoc);
    const plainMeta = resolveEntityMetadata(PlainSubDoc);

    // SubDoc preserves parent column kind/length AND gains unique: true
    const subCode = subMeta.getColumn('code');
    assert.equal(subCode.kind, 'varchar');
    assert.equal(subCode.length, 100);
    assert.equal(subCode.nullable, false);
    assert.equal(subCode.unique, true);

    const subTag = subMeta.getColumn('tag');
    assert.equal(subTag.kind, 'varchar');
    assert.equal(subTag.length, 80);
    assert.equal(subTag.nullable, true);
    assert.equal(subTag.unique, true);

    // SubDoc preserves inherited ManyToOne kind/target/onDelete AND gains custom joinColumnName
    const subOrgRel = subMeta.resolveRelation('org');
    assert.equal(subOrgRel.kind, 'manyToOne');
    assert.equal(subOrgRel.targetMeta.target, BaseOrg);
    assert.equal(subOrgRel.onDelete, 'CASCADE');
    assert.equal(subOrgRel.fkCol.columnName, 'custom_org_id');

    // Parent metadata untouched on sibling subclass
    assert.equal(plainMeta.getColumn('code').unique, false);
    assert.equal(plainMeta.getColumn('tag').unique, false);
    assert.equal(plainMeta.resolveRelation('org').fkCol.columnName, 'org_id');

    // End-to-end persistence smoke check on SQLite
    ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [BaseOrg, SubDoc],
      synchronize: true,
    });
    await ds.initialize();
    const org = await ds.getRepository(BaseOrg).save({ name: 'Acme' });
    const doc = await ds.getRepository(SubDoc).save({ code: 'DOC-1', tag: 'alpha', org });
    const fetched = await ds.getRepository(SubDoc).findOne({ where: { id: doc.id }, relations: { org: true } });
    assert.equal(fetched.code, 'DOC-1');
    assert.equal(fetched.org.name, 'Acme');
    // Unique constraint on code is active in SQLite DDL
    await assert.rejects(() => ds.getRepository(SubDoc).save({ code: 'DOC-1', tag: 'beta', org }));
  });

  it('[M-8] subclass and stacked @Column(type) overrides parent ColumnBuilder kind cleanly', () => {
    class BaseItem {}
    Entity('base_items')(BaseItem);
    PrimaryGeneratedColumn('increment')(BaseItem.prototype, 'id');
    Column(col.varchar(80).nullable())(BaseItem.prototype, 'metric');
    Column(col.text().notNull())(BaseItem.prototype, 'priority');

    class SubItem extends BaseItem {}
    Entity('sub_items')(SubItem);
    Column('int')(SubItem.prototype, 'metric');
    Column({ type: 'bigint' })(SubItem.prototype, 'priority');

    // Stacked on the same class (TS evaluates bottom-to-top: ColumnBuilder first, then @Column('int') above it)
    class StackedItem {}
    Entity('stacked_items')(StackedItem);
    PrimaryGeneratedColumn('increment')(StackedItem.prototype, 'id');
    Column(col.varchar(50).notNull())(StackedItem.prototype, 'rank');
    Column('int')(StackedItem.prototype, 'rank');

    const baseMeta = resolveEntityMetadata(BaseItem);
    const subMeta = resolveEntityMetadata(SubItem);
    const stackedMeta = resolveEntityMetadata(StackedItem);

    assert.equal(baseMeta.getColumn('metric').kind, 'varchar');
    assert.equal(baseMeta.getColumn('priority').kind, 'text');
    assert.equal(subMeta.getColumn('metric').kind, 'int');
    assert.equal(subMeta.getColumn('metric').nullable, true);
    assert.equal(subMeta.getColumn('priority').kind, 'bigint');
    assert.equal(subMeta.getColumn('priority').nullable, false);
    assert.equal(stackedMeta.getColumn('rank').kind, 'int');
    assert.equal(stackedMeta.getColumn('rank').nullable, false);
  });
});
