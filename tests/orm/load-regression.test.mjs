// @ts-check
/**
 * Zero-dependency ORM load-test regression suite for `@nulweld/orm`.
 *
 * Always runs the fast `smoke` profile on in-memory SQLite (`node:sqlite`) under `npm test`.
 * Also runs a live MySQL `MysqlDriver` smoke load test whenever `MYSQL_URL` is configured
 * in the environment.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runOrmLoadBenchmark } from './orm-load-harness.mjs';
import { createNulweldOrmBenchAdapter } from './nulweld-bench-adapter.mjs';

describe('@nulweld/orm Reusable Load Regression Suite', () => {
  it('completes all 7 relational workloads cleanly on SQLite (smoke profile)', async () => {
    const adapter = createNulweldOrmBenchAdapter({
      name: '@nulweld/orm (SQLite :memory:)',
      dataSourceOptions: { type: 'sqlite', database: ':memory:' },
    });

    const report = await runOrmLoadBenchmark(adapter, { profile: 'smoke', concurrency: 4 });
    assert.equal(report.profile, 'smoke');
    for (const [k, stats] of Object.entries(report.workloads)) {
      assert.ok(stats.ops > 0, `Workload ${k} executed 0 ops`);
      assert.ok(stats.opsPerSec > 0, `Workload ${k} reported non-positive ops/sec`);
      assert.ok(stats.p99Ms >= stats.p50Ms, `Workload ${k} percentiles inverted`);
    }
  });

  it('runs live MySQL MysqlDriver smoke load test when MYSQL_URL is configured', { skip: !process.env.MYSQL_URL }, async () => {
    const adapter = createNulweldOrmBenchAdapter({
      name: '@nulweld/orm (native MysqlDriver)',
      dialect: 'mysql',
      dataSourceOptions: {
        type: 'mysql',
        url: process.env.MYSQL_URL,
        pool: { max: 8 },
      },
      async resetSchemaFn(ds) {
        await ds.execute('SET FOREIGN_KEY_CHECKS = 0');
        await ds.execute('DROP TABLE IF EXISTS bench_order_items');
        await ds.execute('DROP TABLE IF EXISTS bench_orders');
        await ds.execute('DROP TABLE IF EXISTS bench_products');
        await ds.execute('DROP TABLE IF EXISTS bench_customers');
        await ds.execute('SET FOREIGN_KEY_CHECKS = 1');
        await ds.synchronize();
      },
    });

    const report = await runOrmLoadBenchmark(adapter, { profile: 'smoke', concurrency: 4 });
    for (const [k, stats] of Object.entries(report.workloads)) {
      assert.ok(stats.ops > 0, `MySQL workload ${k} executed 0 ops`);
      assert.ok(stats.opsPerSec > 0, `MySQL workload ${k} reported non-positive ops/sec`);
    }
  });
});
