import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DataSource,
  defineEntity,
  col,
  isRetryableTransactionError,
} from '../../packages/orm/index.js';
import { adaptPgPool, adaptMysql2Pool } from '../../packages/orm/drivers/adapters.js';

const Account = defineEntity({
  name: 'Account',
  table: 'accounts',
  columns: { id: col.int().primaryKey().autoIncrement(), balance: col.int().notNull() },
});

function pgDs(log) {
  return new DataSource({
    type: 'custom',
    driver: adaptPgPool({
      async query(text, params) { log.push(text); return { rows: [], rowCount: 0 }; },
      async connect() {
        return { async query(text) { log.push(text); return { rows: [], rowCount: 0 }; }, release() {} };
      },
      async end() {},
    }),
    entities: [Account],
  });
}
function myDs(log) {
  const conn = {
    async execute(t) { log.push(t); return [[], []]; },
    async query(t) { log.push(t); return [[], []]; },
    async beginTransaction() { log.push('BEGIN'); },
    async commit() {}, async rollback() {}, release() {},
  };
  return new DataSource({
    type: 'custom',
    driver: adaptMysql2Pool({ async getConnection() { return conn; }, async execute(t) { log.push(t); return [[], []]; }, async end() {} }),
    entities: [Account],
  });
}

describe('@nulweld/orm � QueryBuilder.setLock()', () => {
  it('emits FOR UPDATE / FOR SHARE on Postgres and MySQL, with SKIP LOCKED / NOWAIT', () => {
    for (const ds of [pgDs([]), myDs([])]) {
      const qb = () => ds.getRepository(Account).createQueryBuilder('a').where('a.id = :id', { id: 1 });
      assert.match(qb().setLock('pessimistic_write').getSqlAndParameters().sql, /WHERE .* FOR UPDATE$/);
      assert.match(qb().setLock('pessimistic_read').getSqlAndParameters().sql, / FOR SHARE$/);
      assert.match(qb().limit(1).setLock('pessimistic_write', { onLocked: 'skip_locked' }).getSqlAndParameters().sql, /LIMIT 1 FOR UPDATE SKIP LOCKED$/);
      assert.match(qb().setLock('pessimistic_read', { onLocked: 'nowait' }).getSqlAndParameters().sql, / FOR SHARE NOWAIT$/);
      assert.doesNotMatch(qb().setLock('pessimistic_write').setLock(null).getSqlAndParameters().sql, /FOR /);
      assert.throws(() => qb().setLock('bogus'), RangeError);
      assert.throws(() => qb().setLock('pessimistic_write', { onLocked: 'x; DROP' }), RangeError);
    }
  });

  it('is ignored on SQLite and works inside a transaction', async () => {
    const ds = new DataSource({ type: 'sqlite', database: ':memory:', entities: [Account], synchronize: true });
    await ds.initialize();
    try {
      await ds.getRepository(Account).save({ balance: 10 });
      const row = await ds.transaction(async (m) => {
        const qb = m.getRepository(Account).createQueryBuilder('a').where('a.id = :id', { id: 1 }).setLock('pessimistic_write');
        assert.doesNotMatch(qb.getSqlAndParameters().sql, /FOR /);
        return qb.getOne();
      });
      assert.equal(row.balance, 10);
    } finally {
      await ds.destroy();
    }
  });

  it('sends the lock SQL through a Postgres transaction', async () => {
    const log = [];
    const ds = pgDs(log);
    await ds.transaction((m) => m.getRepository(Account).createQueryBuilder('a').setLock('pessimistic_write').getMany());
    assert.ok(log.some((s) => /FOR UPDATE$/.test(s)));
  });
});

describe('@nulweld/orm � transaction isolation level & READ ONLY', () => {
  it('Postgres: BEGIN ISOLATION LEVEL x READ ONLY', async () => {
    const log = [];
    const ds = pgDs(log);
    await ds.transaction(async () => {}, { isolationLevel: 'serializable', readOnly: true });
    await ds.transaction(async () => {}, { isolationLevel: 'READ COMMITTED' });
    await ds.transaction(async () => {}, { readOnly: true });
    await ds.transaction(async () => {});
    assert.deepEqual(log.filter((s) => s.startsWith('BEGIN')), [
      'BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY',
      'BEGIN ISOLATION LEVEL READ COMMITTED',
      'BEGIN READ ONLY',
      'BEGIN',
    ]);
    await assert.rejects(() => ds.transaction(async () => {}, { isolationLevel: 'X; DROP TABLE a' }), /Invalid transaction isolation level/);
  });

  it('MySQL: SET TRANSACTION ISOLATION LEVEL x, READ ONLY before BEGIN (also via beginTransaction)', async () => {
    const log = [];
    const ds = myDs(log);
    await ds.transaction(async () => {}, { isolationLevel: 'REPEATABLE READ', readOnly: true });
    assert.deepEqual(log.slice(0, 2), ['SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY', 'BEGIN']);
    log.length = 0;
    const tx = await ds.beginTransaction({ readOnly: true });
    await tx.commit();
    assert.deepEqual(log.slice(0, 2), ['SET TRANSACTION READ ONLY', 'BEGIN']);
  });
});

describe('@nulweld/orm � transaction retry on deadlock / lock wait', () => {
  const mysqlDeadlock = () => Object.assign(new Error('Deadlock found'), { errno: 1213, code: 'ER_LOCK_DEADLOCK' });

  it('classifies MySQL and Postgres lock errors', () => {
    assert.equal(isRetryableTransactionError(mysqlDeadlock()), true);
    assert.equal(isRetryableTransactionError({ errno: 1205 }), true);
    assert.equal(isRetryableTransactionError({ code: '40P01' }), true);
    assert.equal(isRetryableTransactionError({ code: '40001' }), true);
    assert.equal(isRetryableTransactionError({ code: '55P03' }), true);
    assert.equal(isRetryableTransactionError(new Error('x', { cause: mysqlDeadlock() })), true);
    assert.equal(isRetryableTransactionError({ errno: 1062 }), false);
    assert.equal(isRetryableTransactionError(new Error('boom')), false);
  });

  it('retries up to 3 times then rethrows; fresh transaction each attempt', async () => {
    const log = [];
    const ds = pgDs(log);
    let calls = 0;
    await assert.rejects(
      () => ds.transaction(async () => { calls++; throw mysqlDeadlock(); }, { retry: { baseDelayMs: 0 } }),
      (e) => e.errno === 1213
    );
    assert.equal(calls, 4); // 1 attempt + 3 retries
    assert.equal(log.filter((s) => s === 'ROLLBACK').length, 4);
  });

  it('succeeds after a transient failure and never retries other errors or without opt-in', async () => {
    const ds = pgDs([]);
    let n = 0;
    const r = await ds.transaction(async () => { if (++n < 3) throw { code: '40P01' }; return 'ok'; }, { retry: true, baseDelayMs: 0 });
    assert.equal(r, 'ok');
    assert.equal(n, 3);
    let m = 0;
    await assert.rejects(() => ds.transaction(async () => { m++; throw new Error('nope'); }, { retry: { baseDelayMs: 0 } }));
    assert.equal(m, 1);
    let k = 0;
    await assert.rejects(() => ds.transaction(async () => { k++; throw mysqlDeadlock(); }));
    assert.equal(k, 1);
  });

  it('caps retries at 3 and does not retry nested (savepoint) calls', async () => {
    const ds = pgDs([]);
    let n = 0;
    await assert.rejects(() => ds.transaction(async () => { n++; throw { code: '40P01' }; }, { retry: { retries: 99, baseDelayMs: 0 } }));
    assert.equal(n, 4);
    let inner = 0;
    await assert.rejects(() => ds.transaction(async (m) => {
      await m.transaction(async () => { inner++; throw { code: '40P01' }; }, { retry: true });
    }));
    assert.equal(inner, 1);
  });
});
