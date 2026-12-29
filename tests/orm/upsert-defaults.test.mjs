import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DataSource, defineEntity, col } from '../../packages/orm/index.js';

const AccountEntity = defineEntity({
  name: 'UpsertAccount',
  table: 'upsert_accounts',
  columns: {
    id: col.int().primaryKey(),
    email: col.varchar(120).notNull().unique(),
    amount: col.decimal(12, 2).default('0.00'),
    active: col.boolean().default(false),
    tier: col.varchar(20).default('free'),
    token: col.uuid().generated('uuidv7'),
    note: col.varchar(200).nullable(),
    createdAt: col.createdAt(),
    updatedAt: col.updatedAt(),
  },
});

async function openDataSource() {
  const ds = new DataSource({ type: 'sqlite', database: ':memory:', entities: [AccountEntity], synchronize: true });
  await ds.initialize();
  return ds;
}

describe('Repository.upsert() and column defaults', () => {
  it('does not reset omitted columns to their defaults when the row already exists', async () => {
    const ds = await openDataSource();
    try {
      const repo = ds.getRepository(AccountEntity);
      const created = await repo.save({ id: 1, email: 'a@x.io', amount: '5.00', active: true, tier: 'gold', note: 'keep' });
      const originalToken = created.token;
      assert.ok(originalToken, 'generated token is set on insert');

      const upserted = await repo.upsert({ id: 1, email: 'a@x.io', amount: '9.99' }, ['id']);
      const row = await repo.findOne({ where: { id: 1 } });

      for (const entity of [upserted, row]) {
        assert.equal(entity.amount, '9.99', 'the supplied column is updated');
        assert.equal(entity.active, true, 'an omitted boolean keeps its stored value, not its default');
        assert.equal(entity.tier, 'gold', 'an omitted defaulted column keeps its stored value');
        assert.equal(entity.token, originalToken, 'an omitted generated column is not regenerated');
        assert.equal(entity.note, 'keep');
      }
      assert.equal(row.createdAt.getTime(), created.createdAt.getTime(), 'createdAt is never rewritten');
    } finally {
      await ds.destroy();
    }
  });

  it('still applies defaults on insert and still writes explicitly supplied values on conflict', async () => {
    const ds = await openDataSource();
    try {
      const repo = ds.getRepository(AccountEntity);
      const inserted = await repo.upsert({ id: 2, email: 'b@x.io' }, ['id']);
      assert.equal(inserted.active, false);
      assert.equal(inserted.tier, 'free');
      assert.equal(inserted.amount, '0.00');
      assert.ok(inserted.token);

      // Supplying a column explicitly, even with a value equal to its default, must update it.
      await repo.save({ ...inserted, active: true, tier: 'gold' });
      const reset = await repo.upsert({ id: 2, email: 'b@x.io', active: false, tier: 'free' }, ['id']);
      assert.equal(reset.active, false);
      assert.equal(reset.tier, 'free');
    } finally {
      await ds.destroy();
    }
  });

  it('refreshes updatedAt on conflict even though the caller omitted it', async () => {
    const ds = await openDataSource();
    try {
      const repo = ds.getRepository(AccountEntity);
      const created = await repo.save({ id: 3, email: 'c@x.io' });
      await new Promise((resolve) => setTimeout(resolve, 15));
      const upserted = await repo.upsert({ id: 3, email: 'c@x.io', note: 'touched' }, ['id']);
      assert.ok(upserted.updatedAt.getTime() > created.updatedAt.getTime());
    } finally {
      await ds.destroy();
    }
  });
});
