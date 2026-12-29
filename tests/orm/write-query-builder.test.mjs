import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DataSource, defineEntity, col, QueryBuilder } from '../../packages/orm/index.js';

const Order = defineEntity({
  name: 'WqbOrder',
  table: 'wqb_orders',
  columns: {
    id: col.int().primaryKey(),
    status: col.varchar(20).notNull().default('new'),
    total: col.int().notNull().default(0),
    updatedAt: col.updatedAt(),
  },
});

const Line = defineEntity({
  name: 'WqbLine',
  table: 'wqb_lines',
  columns: {
    orderId: col.int().primaryKey(),
    sku: col.varchar(20).primaryKey(),
    qty: col.int().notNull().default(1),
  },
});

async function open() {
  const ds = new DataSource({ type: 'sqlite', database: ':memory:', entities: [Order, Line], synchronize: true });
  await ds.initialize();
  return ds;
}

describe('QueryBuilder insert / update / delete', () => {
  it('inserts, updates and deletes with aliased :named conditions', async () => {
    const ds = await open();
    try {
      const repo = ds.getRepository(Order);
      const ins = await repo
        .createQueryBuilder('o')
        .insert()
        .values([
          { id: 1, total: 5 },
          { id: 2, total: 50 },
          { id: 3, total: 500 },
        ])
        .execute();
      assert.equal(ins.affected, 3);
      assert.deepEqual(ins.identifiers, [{ id: 1 }, { id: 2 }, { id: 3 }]);

      const upd = await repo
        .createQueryBuilder('o')
        .update()
        .set({ status: 'big' })
        .where('o.total > :min', { min: 10 })
        .andWhere('o.status = :s', { s: 'new' })
        .execute();
      assert.equal(upd.affected, 2);
      const rows = await repo.find({ order: { id: 'ASC' } });
      assert.deepEqual(rows.map((r) => r.status), ['new', 'big', 'big']);
      assert.ok(rows[1].updatedAt, 'updatedAt maintained like repo.update()');

      const none = await repo.createQueryBuilder('o').update({ status: 'x' }).where('o.total > :min', { min: 9999 }).execute();
      assert.equal(none.affected, 0);

      const del = await repo.createQueryBuilder('o').delete().where({ status: 'big' }).execute();
      assert.equal(del.affected, 2);
      assert.equal(await repo.count(), 1);
    } finally {
      await ds.destroy();
    }
  });

  it('values are parameterised, never interpolated', async () => {
    const ds = await open();
    try {
      const repo = ds.getRepository(Order);
      await repo.createQueryBuilder().insert({ id: 1, status: 'new' }).execute();
      const evil = "x'; DROP TABLE wqb_orders; --";
      await repo.createQueryBuilder('o').update().set({ status: evil.slice(0, 20) }).where('o.id = :id', { id: 1 }).execute();
      const hit = await repo.createQueryBuilder('o').delete().where('o.status = :s', { s: "new' OR '1'='1" }).execute();
      assert.equal(hit.affected, 0);
      assert.equal(await repo.count(), 1);
    } finally {
      await ds.destroy();
    }
  });

  it('refuses update/delete without a WHERE and supports composite primary keys', async () => {
    const ds = await open();
    try {
      const orders = ds.getRepository(Order);
      await orders.insert([{ id: 1 }, { id: 2 }]);
      await assert.rejects(orders.createQueryBuilder('o').delete().execute(), /require a WHERE clause/);
      await assert.rejects(orders.createQueryBuilder('o').update({ status: 'x' }).execute(), /require a WHERE clause/);
      await assert.rejects(orders.createQueryBuilder('o').update().where('o.id = :id', { id: 1 }).execute(), /needs \.set/);
      assert.equal(await orders.count(), 2);
      const all = await orders.createQueryBuilder('o').update({ status: 'all' }).where('1 = 1').execute();
      assert.equal(all.affected, 2);

      const lines = ds.getRepository(Line);
      await lines.insert([
        { orderId: 1, sku: 'a', qty: 1 },
        { orderId: 1, sku: 'b', qty: 2 },
        { orderId: 2, sku: 'a', qty: 3 },
      ]);
      const upd = await lines.createQueryBuilder('l').update({ qty: 9 }).where('l.orderId = :o', { o: 1 }).execute();
      assert.equal(upd.affected, 2);
      const del = await lines.createQueryBuilder('l').delete().where('l.sku = :s AND l.qty = :q', { s: 'a', q: 9 }).execute();
      assert.equal(del.affected, 1);
      assert.deepEqual((await lines.find({ order: { orderId: 'ASC', sku: 'ASC' } })).map((l) => `${l.orderId}${l.sku}${l.qty}`), ['1b9', '2a3']);
    } finally {
      await ds.destroy();
    }
  });

  it('rolls back with the surrounding transaction and rejects builders without a repository', async () => {
    const ds = await open();
    try {
      const repo = ds.getRepository(Order);
      await repo.insert([{ id: 1 }, { id: 2 }]);
      await assert.rejects(
        ds.transaction(async (mgr) => {
          await mgr.getRepository(Order).createQueryBuilder('o').delete().where('o.id > :n', { n: 0 }).execute();
          throw new Error('abort');
        }),
        /abort/,
      );
      assert.equal(await repo.count(), 2);
      const bare = new QueryBuilder(ds.manager, ds.getEntityMetadata(Order), 'o');
      assert.throws(() => bare.delete(), /created from a repository/);
    } finally {
      await ds.destroy();
    }
  });
});
