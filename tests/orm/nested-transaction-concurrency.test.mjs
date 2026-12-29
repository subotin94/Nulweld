import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DataSource, defineEntity, col } from '../../packages/orm/index.js';

const NoteEntity = defineEntity({
  name: 'SpNote',
  table: 'sp_notes',
  columns: {
    id: col.int().primaryKey().autoIncrement(),
    label: col.varchar(40).notNull(),
  },
});

async function openDataSource() {
  const ds = new DataSource({ type: 'sqlite', database: ':memory:', entities: [NoteEntity], synchronize: true });
  await ds.initialize();
  return ds;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const labels = async (ds) => (await ds.getRepository(NoteEntity).find({ order: { id: 'ASC' } })).map((n) => n.label);

describe('concurrent nested transactions (savepoints)', () => {
  it('rolls back a failing nested transaction even when a sibling finishes first', async () => {
    const ds = await openDataSource();
    try {
      const repo = ds.getRepository(NoteEntity);
      await ds.transaction(async () => {
        const results = await Promise.allSettled([
          ds.transaction(async () => {
            await repo.save({ label: 'A1' });
          }),
          ds.transaction(async () => {
            await repo.save({ label: 'B1' });
            await sleep(20);
            throw new Error('B failed');
          }),
        ]);
        assert.equal(results[0].status, 'fulfilled');
        assert.equal(results[1].status, 'rejected');
      });
      assert.deepEqual(await labels(ds), ['A1'], "the failed sibling's writes must not commit");
    } finally {
      await ds.destroy();
    }
  });

  it('keeps a successful nested transaction when a sibling started earlier fails later', async () => {
    const ds = await openDataSource();
    try {
      const repo = ds.getRepository(NoteEntity);
      await ds.transaction(async () => {
        await Promise.allSettled([
          ds.transaction(async () => {
            await repo.save({ label: 'A1' });
            await sleep(20);
            throw new Error('A failed');
          }),
          ds.transaction(async () => {
            await repo.save({ label: 'B1' });
          }),
        ]);
      });
      assert.deepEqual(await labels(ds), ['B1'], "a sibling's rollback must not undo the other's writes");
    } finally {
      await ds.destroy();
    }
  });

  it('runs sibling savepoints one at a time, in call order', async () => {
    const ds = await openDataSource();
    try {
      const events = [];
      await ds.transaction(async () => {
        await Promise.all(
          ['a', 'b', 'c'].map((name, i) =>
            ds.transaction(async () => {
              events.push(`${name}:start`);
              await sleep(15 - i * 5);
              events.push(`${name}:end`);
            })
          )
        );
      });
      assert.deepEqual(events, ['a:start', 'a:end', 'b:start', 'b:end', 'c:start', 'c:end']);
    } finally {
      await ds.destroy();
    }
  });

  it('still nests sequentially and inside another savepoint without deadlocking', async () => {
    const ds = await openDataSource();
    try {
      const repo = ds.getRepository(NoteEntity);
      await ds.transaction(async () => {
        await ds.transaction(async () => {
          await repo.save({ label: 'outer' });
          await ds.transaction(async () => {
            await repo.save({ label: 'inner-kept' });
          });
          await assert.rejects(
            ds.transaction(async () => {
              await repo.save({ label: 'inner-dropped' });
              throw new Error('inner failed');
            }),
            /inner failed/
          );
          // Concurrent grandchildren inside a savepoint scope are serialised too.
          await Promise.all([
            ds.transaction(async () => void (await repo.save({ label: 'g1' }))),
            ds.transaction(async () => void (await repo.save({ label: 'g2' }))),
          ]);
        });
        await ds.transaction(async () => {
          await repo.save({ label: 'second' });
        });
      });
      assert.deepEqual(await labels(ds), ['outer', 'inner-kept', 'g1', 'g2', 'second']);
    } finally {
      await ds.destroy();
    }
  });
});
