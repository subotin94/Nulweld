import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DataSource,
  defineEntity,
  col,
  TransactionError,
} from '../../packages/orm/index.js';

const LedgerEntity = defineEntity({
  name: 'Ledger',
  table: 'ledger',
  columns: {
    id: col.int().primaryKey().autoIncrement(),
    account: col.varchar(64).notNull(),
    amount: col.int().notNull(),
  },
});

describe('@nulweld/orm — AsyncLocalStorage Ambient Transactions, Nested SAVEPOINTs & TransactionHandle', () => {
  it('propagates ambient transactions across repository calls via AsyncLocalStorage and rolls back on error', async () => {
    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [LedgerEntity],
      synchronize: true,
    });
    await ds.initialize();

    try {
      const repo = ds.getRepository(LedgerEntity);

      // Simulate a separate service calling top-level repo WITHOUT receiving a transaction manager
      async function recordEntry(account, amount) {
        assert.equal(ds.isInTransaction, true);
        return repo.save({ account, amount });
      }

      // Committed transaction
      await ds.transaction(async () => {
        await recordEntry('checking', -100);
        await recordEntry('savings', 100);
      });
      assert.equal(ds.isInTransaction, false);
      assert.equal(await repo.count(), 2);

      // Failed transaction rolls back ALL writes made through top-level repo
      await assert.rejects(
        () =>
          ds.transaction(async () => {
            await recordEntry('checking', -500);
            throw new Error('Insufficient balance');
          }),
        /Insufficient balance/
      );
      assert.equal(await repo.count(), 2);
    } finally {
      await ds.destroy();
    }
  });

  it('supports nested dataSource.transaction() via SQL SAVEPOINTs (inner rollback preserves outer work)', async () => {
    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [LedgerEntity],
      synchronize: true,
    });
    await ds.initialize();

    try {
      const repo = ds.getRepository(LedgerEntity);

      await ds.transaction(async () => {
        await repo.save({ account: 'outer-1', amount: 10 });

        // Inner transaction fails and rolls back to SAVEPOINT sp_1, caught by outer
        await assert.rejects(
          () =>
            ds.transaction(async () => {
              await repo.save({ account: 'inner-fail', amount: 999 });
              throw new Error('Inner boom');
            }),
          /Inner boom/
        );

        // Second nested transaction commits cleanly (SAVEPOINT sp_2 released)
        await ds.transaction(async () => {
          await repo.save({ account: 'inner-ok', amount: 20 });
        });
      });

      const rows = await repo.find({ order: { id: 'ASC' } });
      assert.deepStrictEqual(
        rows.map((r) => r.account),
        ['outer-1', 'inner-ok']
      );

      // Outer rollback also discards already-released inner savepoints
      await assert.rejects(
        () =>
          ds.transaction(async () => {
            await ds.transaction(async () => {
              await repo.save({ account: 'inner-then-outer-abort', amount: 30 });
            });
            throw new Error('Outer abort');
          }),
        /Outer abort/
      );
      assert.equal(await repo.count(), 2);
    } finally {
      await ds.destroy();
    }
  });

  it('serializes concurrent dataSource.transaction() calls safely on SQLite', async () => {
    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [LedgerEntity],
      synchronize: true,
    });
    await ds.initialize();

    try {
      const repo = ds.getRepository(LedgerEntity);
      await Promise.all([
        ds.transaction(async () => {
          await repo.save({ account: 'tx-a1', amount: 1 });
          await new Promise((r) => setTimeout(r, 10));
          await repo.save({ account: 'tx-a2', amount: 2 });
        }),
        ds.transaction(async () => {
          await repo.save({ account: 'tx-b1', amount: 3 });
          await new Promise((r) => setTimeout(r, 5));
          await repo.save({ account: 'tx-b2', amount: 4 });
        }),
      ]);
      assert.equal(await repo.count(), 4);
    } finally {
      await ds.destroy();
    }
  });

  it('supports beginTransaction() TransactionHandle with commit, rollback, and [Symbol.asyncDispose] auto-rollback', async () => {
    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [LedgerEntity],
      synchronize: true,
    });
    await ds.initialize();

    try {
      // 1. Committed TransactionHandle
      const tx1 = await ds.beginTransaction();
      try {
        assert.equal(tx1.isActive, true);
        await tx1.getRepository(LedgerEntity).save({ account: 'handle-commit', amount: 50 });
        await tx1.commit();
        assert.equal(tx1.status, 'committed');
      } finally {
        await tx1[Symbol.asyncDispose](); // no-op since already committed
      }
      assert.equal(await ds.getRepository(LedgerEntity).count(), 1);

      // 2. Uncommitted TransactionHandle auto-rolls back on [Symbol.asyncDispose]() (Node 24 `await using` contract)
      const tx2 = await ds.beginTransaction();
      try {
        await tx2.getRepository(LedgerEntity).save({ account: 'handle-uncommitted', amount: 999 });
        // Simulate early return / thrown error without calling commit()
      } finally {
        await tx2[Symbol.asyncDispose]();
      }
      assert.equal(tx2.status, 'rolled_back');
      assert.equal(await ds.getRepository(LedgerEntity).count(), 1);

      // Using a finalized handle throws TransactionError
      await assert.rejects(() => tx2.query('SELECT 1'), TransactionError);
      await assert.rejects(() => tx2.commit(), TransactionError);

      // 3. Explicit rollback
      const tx3 = await ds.beginTransaction();
      await tx3.getRepository(LedgerEntity).save({ account: 'handle-rollback', amount: 123 });
      await tx3.rollback();
      assert.equal(tx3.status, 'rolled_back');
      assert.equal(await ds.getRepository(LedgerEntity).count(), 1);
    } finally {
      await ds.destroy();
    }
  });

  it('awaits async driver.releaseConnection() in transaction(), beginTransaction() handle, and MigrationRunner', async () => {
    const events = [];
    const mockConn = {
      async query() {
        return { rows: [], rowCount: 0 };
      },
      async execute() {
        return { rowCount: 0 };
      },
      async begin() {
        events.push('begin');
      },
      async commit() {
        events.push('commit');
      },
      async rollback() {
        events.push('rollback');
      },
      async savepoint() {},
      async releaseSavepoint() {},
      async rollbackToSavepoint() {},
    };
    const asyncDriver = {
      dialect: {
        name: 'sqlite',
        quoteIdent: (n) => `"${n}"`,
        placeholder: () => '?',
        supportsReturning: true,
        supportsTransactionalDdl: true,
        mapColumnType: () => 'TEXT',
        autoIncrementClause: () => 'INTEGER PRIMARY KEY AUTOINCREMENT',
        upsertClause: () => '',
        limitOffset: () => '',
        nowExpression: () => 'CURRENT_TIMESTAMP',
        currentSchemaIntrospectionSql: () => 'SELECT 1',
      },
      async connect() {},
      async close() {},
      async query() {
        return { rows: [], rowCount: 0 };
      },
      async execute() {
        return { rowCount: 0 };
      },
      async acquireConnection() {
        events.push('acquire');
        return mockConn;
      },
      async releaseConnection() {
        await new Promise((r) => setTimeout(r, 15));
        events.push('released');
      },
      async ping() {
        return true;
      },
      async [Symbol.asyncDispose]() {},
    };

    const ds = new DataSource({ type: 'custom', driver: asyncDriver });
    await ds.initialize();

    await ds.transaction(async () => {
      events.push('inside-tx');
    });
    assert.deepStrictEqual(events, ['acquire', 'begin', 'inside-tx', 'commit', 'released']);

    events.length = 0;
    const tx = await ds.beginTransaction();
    await tx[Symbol.asyncDispose]();
    assert.deepStrictEqual(events, ['acquire', 'begin', 'rollback', 'released']);

    events.length = 0;
    await ds.runMigrations({ migrations: [] });
    assert.deepStrictEqual(events, ['acquire', 'released']);
  });

  it('rolls back cleanly when TransactionHandle.commit() throws (deferred FK) so subsequent transactions succeed', async () => {
    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [],
    });
    await ds.initialize();
    try {
      await ds.execute('PRAGMA foreign_keys = ON');
      await ds.execute('CREATE TABLE parents (id INTEGER PRIMARY KEY)');
      await ds.execute(
        'CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED)',
      );

      const tx = await ds.beginTransaction();
      await tx.execute('INSERT INTO children (id, parent_id) VALUES (?, ?)', [1, 999]);
      await assert.rejects(() => tx.commit());
      assert.equal(tx.isActive, false);

      // Next transaction MUST succeed (connection was rolled back, not left stuck in BEGIN!)
      await ds.transaction(async (nextTx) => {
        await nextTx.execute('INSERT INTO parents (id) VALUES (?)', [42]);
        await nextTx.execute('INSERT INTO children (id, parent_id) VALUES (?, ?)', [2, 42]);
      });

      const res = await ds.query('SELECT id, parent_id FROM children');
      assert.deepStrictEqual(res.rows, [{ id: 2, parent_id: 42 }]);
    } finally {
      await ds.destroy();
    }
  });

  it('uses SAVEPOINT in EntityManager.transaction() without SQLite deadlock, invalidates EntityManager after close, guards concurrent commit/rollback, releases savepoints after rollback, and preserves primary tx errors', async () => {
    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [LedgerEntity],
      synchronize: true,
    });
    await ds.initialize();
    try {
      // 1. tx.manager.transaction() uses SAVEPOINT on SQLite (NO deadlock!) and enters ambient _txStorage
      const tx = await ds.beginTransaction();
      await tx.getRepository(LedgerEntity).save({ account: 'outer-handle', amount: 10 });

      await assert.rejects(
        () =>
          tx.manager.transaction(async () => {
            // Ambient top-level repo enlists automatically inside tx.manager.transaction()!
            assert.equal(ds.isInTransaction, true);
            await ds.getRepository(LedgerEntity).save({ account: 'inner-sp-fail', amount: 999 });
            throw new Error('savepoint boom');
          }),
        /savepoint boom/
      );

      await tx.manager.transaction(async (subMgr) => {
        await subMgr.getRepository(LedgerEntity).save({ account: 'inner-sp-ok', amount: 25 });
      });

      const capturedRepo = tx.getRepository(LedgerEntity);
      await tx.commit();

      const rows = await ds.getRepository(LedgerEntity).find({ order: { id: 'ASC' } });
      assert.deepStrictEqual(
        rows.map((r) => r.account),
        ['outer-handle', 'inner-sp-ok']
      );

      // 2. EntityManager._invalidate() blocks use-after-close on captured tx repos & managers
      await assert.rejects(() => capturedRepo.find(), TransactionError);
      await assert.rejects(() => tx.manager.query('SELECT 1'), TransactionError);
      await assert.rejects(() => tx.manager.transaction(async () => {}), TransactionError);

      let leakedMgr = null;
      await ds.transaction(async (mgr) => {
        leakedMgr = mgr;
      });
      await assert.rejects(() => leakedMgr.query('SELECT 1'), TransactionError);
      await assert.rejects(() => leakedMgr.execute('DELETE FROM ledger'), TransactionError);
    } finally {
      await ds.destroy();
    }

    // 3. Concurrent commit/rollback prevented by 'committing' state, releaseSavepoint called after rollbackToSavepoint,
    //    releaseConnection error never masks primary tx error, and sync Symbol.dispose catches async rejection cleanly
    const log = [];
    let releaseCommit = null;
    const mockConn = {
      async query() {
        return { rows: [], rowCount: 0 };
      },
      async execute() {
        return { rowCount: 0 };
      },
      async begin() {
        log.push('begin');
      },
      async commit() {
        log.push('commit:start');
        await new Promise((r) => {
          releaseCommit = r;
        });
        log.push('commit:end');
      },
      async rollback() {
        log.push('rollback');
      },
      async savepoint(name) {
        log.push(`sp:${name}`);
      },
      async releaseSavepoint(name) {
        log.push(`release_sp:${name}`);
      },
      async rollbackToSavepoint(name) {
        log.push(`rollback_sp:${name}`);
      },
    };
    let failRelease = false;
    const mockDriver = {
      dialect: { name: 'sqlite', quoteIdent: (n) => `"${n}"`, placeholder: () => '?' },
      async connect() {},
      async close() {},
      async query() {
        return { rows: [], rowCount: 0 };
      },
      async execute() {
        return { rowCount: 0 };
      },
      async acquireConnection() {
        return mockConn;
      },
      async releaseConnection() {
        log.push('releaseConn');
        if (failRelease) throw new Error('release failed');
      },
      async ping() {
        return true;
      },
      async [Symbol.asyncDispose]() {},
    };

    const customDs = new DataSource({ type: 'custom', driver: mockDriver });
    await customDs.initialize();

    // Concurrent commit + rollback race
    const txRace = await customDs.beginTransaction();
    const pCommit = txRace.commit();
    assert.equal(txRace.status, 'committing');
    await assert.rejects(() => txRace.commit(), TransactionError);
    await assert.rejects(() => txRace.rollback(), TransactionError);
    releaseCommit();
    await pCommit;
    assert.equal(txRace.status, 'committed');

    // Nested savepoint calls releaseSavepoint after rollbackToSavepoint AND releaseConnection error does not mask primary tx error
    log.length = 0;
    failRelease = true;
    await assert.rejects(
      () =>
        customDs.transaction(async () => {
          await assert.rejects(
            () =>
              customDs.transaction(async () => {
                throw new Error('inner-err');
              }),
            /inner-err/
          );
          throw new Error('primary-outer-err');
        }),
      /primary-outer-err/
    );
    assert.ok(log.includes('rollback_sp:sp_1'));
    assert.ok(log.includes('release_sp:sp_1'));
    assert.ok(log.indexOf('rollback_sp:sp_1') < log.indexOf('release_sp:sp_1'));

    // Sync [Symbol.dispose]() attaches .catch() so rejected rollback/release does not cause UnhandledPromiseRejection
    const txSync = await customDs.beginTransaction();
    mockConn.rollback = async () => {
      throw new Error('async rollback failure');
    };
    txSync[Symbol.dispose]();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(txSync.status, 'rolled_back');
  });
});
