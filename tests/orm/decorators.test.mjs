import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  DataSource,
  ENTITY_META,
  COLUMNS_META,
  RELATIONS_META,
  INDEXES_META,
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
    assert.ok(custIdxNames.includes('idx_customerentity_country'));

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
});
