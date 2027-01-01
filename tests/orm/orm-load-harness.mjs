// @ts-check
/**
 * Reusable, zero-dependency ORM load-test & latency-percentile harness.
 *
 * Adapter-driven so identical relational workloads run cleanly against:
 * - `@nulweld/orm` (`SqliteDriver`, native `MysqlDriver`, `adaptMysql2Pool`)
 * - TypeORM (`mysql2` with `join` and `query` relation strategies, etc.)
 *
 * Measures throughput (ops/sec), latency percentiles (mean, p50, p95, p99),
 * and process memory footprint (RSS / heapUsed).
 */

import { performance } from 'node:perf_hooks';

/**
 * Standardized load profiles sized for developer workstations & CI.
 */
export const ORM_LOAD_PROFILES = Object.freeze({
  smoke: {
    name: 'smoke',
    customers: 20,
    products: 20,
    orders: 60,
    itemsPerOrder: 3,
    warmupOps: 5,
    pointLookups: 40,
    paginatedQueries: 20,
    deepRelationQueries: 10,
    deepRelationPageSize: 15,
    upsertBatchSize: 20,
    upsertRounds: 3,
    txConcurrency: 4,
    txTotalOps: 16,
    rawBaselineQueries: 40,
  },
  quick: {
    name: 'quick',
    customers: 100,
    products: 100,
    orders: 500,
    itemsPerOrder: 4,
    warmupOps: 25,
    pointLookups: 400,
    paginatedQueries: 150,
    deepRelationQueries: 60,
    deepRelationPageSize: 25,
    upsertBatchSize: 100,
    upsertRounds: 10,
    txConcurrency: 12,
    txTotalOps: 120,
    rawBaselineQueries: 400,
  },
  standard: {
    name: 'standard',
    customers: 500,
    products: 300,
    orders: 2500,
    itemsPerOrder: 4,
    warmupOps: 50,
    pointLookups: 2000,
    paginatedQueries: 500,
    deepRelationQueries: 150,
    deepRelationPageSize: 50,
    upsertBatchSize: 250,
    upsertRounds: 20,
    txConcurrency: 24,
    txTotalOps: 400,
    rawBaselineQueries: 2000,
  },
  heavy: {
    name: 'heavy',
    customers: 1000,
    products: 500,
    orders: 10000,
    itemsPerOrder: 5,
    warmupOps: 100,
    pointLookups: 5000,
    paginatedQueries: 1000,
    deepRelationQueries: 300,
    deepRelationPageSize: 50,
    upsertBatchSize: 500,
    upsertRounds: 30,
    txConcurrency: 40,
    txTotalOps: 1000,
    rawBaselineQueries: 5000,
  },
});

const STATUSES = ['pending', 'confirmed', 'shipped', 'delivered', 'cancelled'];
const REGIONS = ['us-east', 'us-west', 'eu-central', 'ap-south'];

/**
 * Deterministic dataset generator so every ORM adapter loads identical rows.
 * @param {typeof ORM_LOAD_PROFILES.quick} profile
 */
export function generateBenchDataset(profile) {
  const baseTime = Date.UTC(2026, 0, 1, 0, 0, 0);
  const customers = [];
  for (let i = 1; i <= profile.customers; i++) {
    customers.push({
      id: i,
      email: `customer-${i}@bench.nulweld.dev`,
      name: `Customer ${i}`,
      region: REGIONS[i % REGIONS.length],
      tier: i % 10 === 0 ? 'enterprise' : i % 3 === 0 ? 'pro' : 'standard',
    });
  }

  const products = [];
  for (let i = 1; i <= profile.products; i++) {
    products.push({
      id: i,
      sku: `SKU-${String(i).padStart(5, '0')}`,
      name: `Industrial Component #${i}`,
      priceCents: 500 + ((i * 173) % 25000),
      stock: 100_000,
    });
  }

  const orders = [];
  const items = [];
  let itemId = 1;
  for (let o = 1; o <= profile.orders; o++) {
    const customerId = ((o - 1) % profile.customers) + 1;
    const status = STATUSES[o % STATUSES.length];
    let totalCents = 0;
    const orderItems = [];
    for (let k = 0; k < profile.itemsPerOrder; k++) {
      const prodIdx = ((o * 7 + k * 13) % profile.products);
      const prod = products[prodIdx];
      const qty = ((o + k) % 5) + 1;
      totalCents += prod.priceCents * qty;
      orderItems.push({
        id: itemId++,
        orderId: o,
        productId: prod.id,
        quantity: qty,
        unitPriceCents: prod.priceCents,
      });
    }
    orders.push({
      id: o,
      orderNumber: `ORD-${String(o).padStart(6, '0')}`,
      customerId,
      status,
      totalCents,
      createdAt: new Date(baseTime + o * 60_000),
    });
    for (const it of orderItems) items.push(it);
  }

  return { customers, products, orders, items };
}

/**
 * Compute latency percentiles and throughput summary from per-op duration samples (ms).
 * @param {number[]} samplesMs
 * @param {number} wallMs
 * @param {number} [itemCount]
 */
export function summarizeSamples(samplesMs, wallMs, itemCount = samplesMs.length) {
  const sorted = samplesMs.slice().sort((a, b) => a - b);
  const n = sorted.length;
  const pct = (p) => {
    if (n === 0) return 0;
    const idx = Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1));
    return Number(sorted[idx].toFixed(3));
  };
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const mem = process.memoryUsage();
  return {
    ops: itemCount,
    samples: n,
    wallMs: Number(wallMs.toFixed(2)),
    opsPerSec: Number(((itemCount / Math.max(wallMs, 0.001)) * 1000).toFixed(1)),
    meanMs: Number((sum / Math.max(1, n)).toFixed(3)),
    p50Ms: pct(50),
    p95Ms: pct(95),
    p99Ms: pct(99),
    minMs: n ? Number(sorted[0].toFixed(3)) : 0,
    maxMs: n ? Number(sorted[n - 1].toFixed(3)) : 0,
    rssMb: Number((mem.rss / (1024 * 1024)).toFixed(1)),
    heapMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
  };
}

/**
 * Execute an async workload function `totalOps` times with bounded concurrency `concurrency`.
 * @param {number} totalOps
 * @param {number} concurrency
 * @param {(index: number) => Promise<void>} fn
 */
export async function runConcurrentWorkload(totalOps, concurrency, fn) {
  const samples = new Array(totalOps);
  let nextIdx = 0;
  const wallStart = performance.now();

  const workers = Array.from({ length: Math.min(concurrency, totalOps) }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= totalOps) break;
      const t0 = performance.now();
      await fn(idx);
      samples[idx] = performance.now() - t0;
    }
  });

  await Promise.all(workers);
  const wallMs = performance.now() - wallStart;
  return summarizeSamples(samples, wallMs, totalOps);
}

/**
 * Run all 7 standardized ORM workloads against an adapter implementing:
 *   init(), resetSchema(), seedBulk(dataset), pointLookup(orderId),
 *   filteredPaginated(status, minTotalCents, limit, offset),
 *   deepRelations(limit, offset), bulkUpsertProducts(rows),
 *   transactionalOrderBump(orderId, productId, deltaQty),
 *   rawBaselineSelect(orderId), destroy()
 *
 * @param {any} adapter
 * @param {{ profile?: keyof typeof ORM_LOAD_PROFILES | typeof ORM_LOAD_PROFILES.quick, concurrency?: number }} [opts]
 */
export async function runOrmLoadBenchmark(adapter, opts = {}) {
  const profile =
    typeof opts.profile === 'string'
      ? ORM_LOAD_PROFILES[opts.profile] || ORM_LOAD_PROFILES.quick
      : opts.profile || ORM_LOAD_PROFILES.quick;
  const readConcurrency = opts.concurrency ?? Math.min(8, profile.txConcurrency);
  const dataset = generateBenchDataset(profile);

  const initStart = performance.now();
  await adapter.init();
  const initMs = Number((performance.now() - initStart).toFixed(2));

  try {
    await adapter.resetSchema();

    // 1. Bulk Insert / Seeding
    const seedStart = performance.now();
    await adapter.seedBulk(dataset);
    const seedWallMs = performance.now() - seedStart;
    const totalSeedRows =
      dataset.customers.length + dataset.products.length + dataset.orders.length + dataset.items.length;
    const bulkInsert = summarizeSamples([seedWallMs], seedWallMs, totalSeedRows);

    // Warm up caches, prepared statements, connection pool, and V8 JIT
    for (let i = 0; i < profile.warmupOps; i++) {
      const id = (i % profile.orders) + 1;
      await adapter.pointLookup(id);
      if (i < 5) {
        await adapter.deepRelations(5, 0);
      }
    }

    // 2. Raw Parameterized Query Baseline (driver floor)
    const rawQueryBaseline = await runConcurrentWorkload(
      profile.rawBaselineQueries,
      readConcurrency,
      async (i) => {
        const id = (i % profile.orders) + 1;
        const row = await adapter.rawBaselineSelect(id);
        if (!row) throw new Error(`rawBaselineSelect(${id}) returned null`);
      }
    );

    // 3. Point Lookup (`findOneBy` by PK)
    const pointLookup = await runConcurrentWorkload(
      profile.pointLookups,
      readConcurrency,
      async (i) => {
        const id = ((i * 37) % profile.orders) + 1;
        const order = await adapter.pointLookup(id);
        if (!order || Number(order.id) !== id) {
          throw new Error(`pointLookup(${id}) returned invalid row`);
        }
      }
    );

    // 4. Filtered + Sorted + Paginated (`findAndCount` / QueryBuilder)
    const filteredPaginated = await runConcurrentWorkload(
      profile.paginatedQueries,
      readConcurrency,
      async (i) => {
        const status = STATUSES[i % STATUSES.length];
        const offset = (i % 5) * 25;
        const res = await adapter.filteredPaginated(status, 1000, 25, offset);
        if (!res || !Array.isArray(res.rows) || typeof res.total !== 'number') {
          throw new Error(`filteredPaginated returned malformed shape`);
        }
      }
    );

    // 5. Deep Relation Graph Loading (Order -> customer + items -> product)
    const deepRelations = await runConcurrentWorkload(
      profile.deepRelationQueries,
      Math.max(1, Math.min(4, readConcurrency)),
      async (i) => {
        const maxOffset = Math.max(0, profile.orders - profile.deepRelationPageSize);
        const offset = maxOffset > 0 ? (i * 17) % maxOffset : 0;
        const rows = await adapter.deepRelations(profile.deepRelationPageSize, offset);
        if (!Array.isArray(rows) || rows.length === 0) {
          throw new Error('deepRelations returned empty list');
        }
        const first = rows[0];
        if (!first.customer || !Array.isArray(first.items) || first.items.length === 0 || !first.items[0].product) {
          throw new Error('deepRelations did not hydrate customer -> items -> product');
        }
      }
    );

    // 6. Bulk Upsert (conflict resolution on unique SKU)
    const upsertSamples = [];
    const upsertWallStart = performance.now();
    for (let r = 0; r < profile.upsertRounds; r++) {
      const batch = dataset.products.slice(0, profile.upsertBatchSize).map((p, idx) => ({
        sku: p.sku,
        name: `${p.name} rev-${r}`,
        priceCents: p.priceCents + ((r + idx) % 100),
        stock: p.stock - r,
      }));
      const t0 = performance.now();
      await adapter.bulkUpsertProducts(batch);
      upsertSamples.push(performance.now() - t0);
    }
    const upsertWallMs = performance.now() - upsertWallStart;
    const bulkUpsert = summarizeSamples(
      upsertSamples,
      upsertWallMs,
      profile.upsertRounds * profile.upsertBatchSize
    );

    // 7. Concurrent Transactional OLTP (read + update order + decrement product stock)
    const concurrentOltpTx = await runConcurrentWorkload(
      profile.txTotalOps,
      profile.txConcurrency,
      async (i) => {
        // Spread across distinct orders/products to measure pool/tx overhead while keeping moderate contention
        const orderId = (i % profile.orders) + 1;
        const productId = (i % profile.products) + 1;
        await adapter.transactionalOrderBump(orderId, productId, 1);
      }
    );

    return {
      adapter: adapter.name,
      dialect: adapter.dialect,
      profile: profile.name,
      initMs,
      workloads: {
        bulkInsert,
        rawQueryBaseline,
        pointLookup,
        filteredPaginated,
        deepRelations,
        bulkUpsert,
        concurrentOltpTx,
      },
    };
  } finally {
    await adapter.destroy();
  }
}
