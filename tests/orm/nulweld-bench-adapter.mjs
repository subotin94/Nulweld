// @ts-check
/**
 * Reusable `@nulweld/orm` relational schema + load-harness adapter.
 * Supports SQLite (`node:sqlite`), built-in zero-dep `MysqlDriver`, and external
 * `adaptMysql2Pool` drivers with zero external dependencies.
 */

import {
  DataSource,
  col,
  defineEntity,
  gte,
  index,
  manyToOne,
  oneToMany,
  sql,
} from '../../packages/orm/index.js';

/**
 * Create the standardized 4-table ERP/e-commerce benchmark entities.
 */
export function createNulweldBenchEntities() {
  const BenchCustomer = defineEntity({
    name: 'BenchCustomer',
    table: 'bench_customers',
    columns: {
      id: col.int().primaryKey(),
      email: col.varchar(160).notNull().unique(),
      name: col.varchar(120).notNull(),
      region: col.varchar(40).notNull(),
      tier: col.varchar(32).notNull(),
    },
    indexes: [index('idx_bench_cust_region', ['region'])],
  });

  const BenchProduct = defineEntity({
    name: 'BenchProduct',
    table: 'bench_products',
    columns: {
      id: col.int().primaryKey(),
      sku: col.varchar(64).notNull().unique(),
      name: col.varchar(160).notNull(),
      priceCents: col.int().notNull(),
      stock: col.int().notNull(),
    },
  });

  const BenchOrder = defineEntity({
    name: 'BenchOrder',
    table: 'bench_orders',
    columns: {
      id: col.int().primaryKey(),
      orderNumber: col.varchar(64).notNull().unique(),
      customerId: col.int().notNull(),
      status: col.varchar(32).notNull(),
      totalCents: col.int().notNull(),
      createdAt: col.datetime().notNull(),
      version: col.version(),
      deletedAt: col.deletedAt(),
    },
    relations: {
      customer: manyToOne(() => BenchCustomer, { foreignKey: 'customerId' }),
      items: oneToMany(() => BenchOrderItem, { inverseSide: 'order', foreignKey: 'orderId' }),
    },
    indexes: [index('idx_bench_orders_status_total', ['status', 'totalCents'])],
  });

  const BenchOrderItem = defineEntity({
    name: 'BenchOrderItem',
    table: 'bench_order_items',
    columns: {
      id: col.int().primaryKey(),
      orderId: col.int().notNull(),
      productId: col.int().notNull(),
      quantity: col.int().notNull(),
      unitPriceCents: col.int().notNull(),
    },
    relations: {
      order: manyToOne(() => BenchOrder, { foreignKey: 'orderId' }),
      product: manyToOne(() => BenchProduct, { foreignKey: 'productId' }),
    },
    indexes: [
      index('idx_bench_items_order', ['orderId']),
      index('idx_bench_items_product', ['productId']),
    ],
  });

  return { BenchCustomer, BenchProduct, BenchOrder, BenchOrderItem };
}

/**
 * Create a reusable `@nulweld/orm` load-harness adapter.
 *
 * @param {{
 *   name: string,
 *   dialect?: string,
 *   dataSourceOptions: any,
 *   resetSchemaFn?: (ds: DataSource) => Promise<void>,
 *   onDestroy?: () => Promise<void> | void,
 * }} cfg
 */
export function createNulweldOrmBenchAdapter(cfg) {
  const { BenchCustomer, BenchProduct, BenchOrder, BenchOrderItem } = createNulweldBenchEntities();
  /** @type {DataSource | null} */
  let ds = null;
  let productRepo;
  let orderRepo;

  return {
    name: cfg.name,
    dialect: cfg.dialect || cfg.dataSourceOptions.type || 'custom',

    async init() {
      ds = new DataSource({
        ...cfg.dataSourceOptions,
        entities: [BenchCustomer, BenchProduct, BenchOrder, BenchOrderItem],
        logging: false,
      });
      await ds.initialize();
      productRepo = ds.getRepository(BenchProduct);
      orderRepo = ds.getRepository(BenchOrder);
    },

    getDataSource() {
      return ds;
    },

    async resetSchema() {
      if (typeof cfg.resetSchemaFn === 'function') {
        await cfg.resetSchemaFn(ds);
      } else {
        await ds.synchronize();
      }
    },

    async seedBulk(dataset) {
      const CHUNK = 200;
      await ds.transaction(async (mgr) => {
        const cRepo = mgr.getRepository(BenchCustomer);
        const pRepo = mgr.getRepository(BenchProduct);
        const oRepo = mgr.getRepository(BenchOrder);
        const iRepo = mgr.getRepository(BenchOrderItem);

        for (let i = 0; i < dataset.customers.length; i += CHUNK) {
          await cRepo.insert(dataset.customers.slice(i, i + CHUNK));
        }
        for (let i = 0; i < dataset.products.length; i += CHUNK) {
          await pRepo.insert(dataset.products.slice(i, i + CHUNK));
        }
        for (let i = 0; i < dataset.orders.length; i += CHUNK) {
          await oRepo.insert(dataset.orders.slice(i, i + CHUNK));
        }
        for (let i = 0; i < dataset.items.length; i += CHUNK) {
          await iRepo.insert(dataset.items.slice(i, i + CHUNK));
        }
      });
    },

    async rawBaselineSelect(orderId) {
      const res = await ds.query(sql`SELECT id, order_number, total_cents FROM bench_orders WHERE id = ${orderId}`);
      return res.rows[0] || null;
    },

    async pointLookup(orderId) {
      return orderRepo.findOneBy({ id: orderId });
    },

    async filteredPaginated(status, minTotalCents, limit, offset) {
      const [rows, total] = await orderRepo.findAndCount({
        where: { status, totalCents: gte(minTotalCents) },
        order: { createdAt: 'DESC' },
        take: limit,
        skip: offset,
      });
      return { rows, total };
    },

    async deepRelations(limit, offset) {
      return orderRepo.find({
        relations: { customer: true, items: { product: true } },
        order: { id: 'ASC' },
        take: limit,
        skip: offset,
      });
    },

    async bulkUpsertProducts(rows) {
      const withIds = rows.map((r) => ({
        id: Number(r.sku.slice(4)),
        ...r,
      }));
      await productRepo.upsert(withIds, ['sku']);
    },

    async transactionalOrderBump(orderId, productId, deltaQty) {
      await ds.transaction(
        async (mgr) => {
          const oRepo = mgr.getRepository(BenchOrder);
          const pRepo = mgr.getRepository(BenchProduct);
          const order = await oRepo.findOneBy({ id: orderId });
          const product = await pRepo.findOneBy({ id: productId });
          if (!order || !product) return;
          await mgr.execute(
            sql`UPDATE bench_orders SET total_cents = total_cents + ${product.priceCents * deltaQty} WHERE id = ${orderId}`
          );
          await mgr.execute(
            sql`UPDATE bench_products SET stock = stock - ${deltaQty} WHERE id = ${productId}`
          );
        },
        { retry: true }
      );
    },

    async destroy() {
      if (ds && ds.isInitialized) {
        await ds.destroy();
      }
      ds = null;
      if (typeof cfg.onDestroy === 'function') {
        await cfg.onDestroy();
      }
    },
  };
}
