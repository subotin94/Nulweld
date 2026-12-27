import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DataSource,
  SqliteDialect,
  createSqliteDialect,
  SqliteDriver,
  createSqliteDriver,
  defineEntity,
  col,
  QueryError,
} from '../../packages/orm/index.js';

describe('@nulweld/orm — SqliteDialect & SqliteDriver', () => {
  it('implements the full SqlDialect contract accurately', () => {
    const d = createSqliteDialect();
    assert.ok(d instanceof SqliteDialect);
    assert.equal(d.name, 'sqlite');
    assert.equal(d.supportsReturning, true);
    assert.equal(d.supportsTransactionalDdl, true);
    assert.equal(d.quoteIdent('orders'), '"orders"');
    assert.equal(d.quoteIdent('a"b'), '"a""b"');
    assert.equal(d.placeholder(1), '?');
    assert.equal(d.placeholder(5), '?');
    assert.equal(d.mapColumnType({ kind: 'uuid' }), 'TEXT');
    assert.equal(d.mapColumnType({ kind: 'int' }), 'INTEGER');
    assert.equal(d.mapColumnType({ kind: 'float' }), 'REAL');
    assert.equal(d.mapColumnType({ kind: 'decimal', precision: 12, scale: 2 }), 'DECIMAL(12, 2)');
    assert.equal(d.mapColumnType({ kind: 'blob' }), 'BLOB');
    assert.equal(d.autoIncrementClause({ kind: 'int' }), 'INTEGER PRIMARY KEY AUTOINCREMENT');
    assert.equal(
      d.upsertClause(['tenant_id', 'code'], ['title', 'updated_at']),
      'ON CONFLICT ("tenant_id", "code") DO UPDATE SET "title" = excluded."title", "updated_at" = excluded."updated_at"'
    );
    assert.equal(d.upsertClause(['id'], []), 'ON CONFLICT ("id") DO NOTHING');
    assert.equal(d.limitOffset(10, 20), 'LIMIT 10 OFFSET 20');
    assert.equal(d.limitOffset(10, 0), 'LIMIT 10');
    assert.equal(d.limitOffset(null, 5), 'LIMIT -1 OFFSET 5');
    assert.ok(d.nowExpression().includes('now'));
    assert.ok(d.currentSchemaIntrospectionSql().includes('sqlite_master'));
  });

  it('enforces PRAGMA foreign_keys = ON, busy_timeout, LRU statement cache, ping, AbortSignal, and dispose', async () => {
    const driver = createSqliteDriver({
      database: ':memory:',
      maxCachedStatements: 3,
      busyTimeoutMs: 4000,
    });
    assert.ok(driver instanceof SqliteDriver);
    await driver.connect();

    assert.equal(await driver.ping(), true);

    const fkPragma = await driver.query('PRAGMA foreign_keys');
    assert.equal(Number(fkPragma.rows[0].foreign_keys), 1);

    const btPragma = await driver.query('PRAGMA busy_timeout');
    assert.equal(Number(btPragma.rows[0].timeout), 4000);

    // Foreign key constraint enforcement
    await driver.execute('CREATE TABLE parents (id INTEGER PRIMARY KEY)');
    await driver.execute('CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parents(id))');
    await assert.rejects(
      () => driver.execute('INSERT INTO children (id, parent_id) VALUES (?, ?)', [1, 999]),
      QueryError
    );

    // LRU cache eviction capped at maxCachedStatements (3)
    await driver.query('SELECT 1 AS v');
    await driver.query('SELECT 2 AS v');
    await driver.query('SELECT 3 AS v');
    await driver.query('SELECT 4 AS v');
    assert.equal(driver.statementCacheSize, 3);

    // AbortSignal cancels before running
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => driver.query('SELECT 1', [], { signal: ac.signal }),
      QueryError
    );

    // Async disposal closes connection cleanly
    await driver[Symbol.asyncDispose]();
    assert.equal(driver.isConnected, false);
    assert.equal(await driver.ping(), false);
  });

  it('opens file-backed SQLite database in WAL mode and persists across re-connections', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nulweld-orm-sqlite-'));
    const dbFile = path.join(tmpDir, 'test.sqlite');

    const CounterEntity = defineEntity({
      name: 'Counter',
      table: 'counters',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        label: col.varchar(64).notNull(),
        value: col.int().default(0),
      },
    });

    try {
      const ds1 = new DataSource({
        type: 'sqlite',
        database: dbFile,
        entities: [CounterEntity],
        synchronize: true,
      });
      await ds1.initialize();

      const modeRes = await ds1.query('PRAGMA journal_mode');
      assert.equal(String(modeRes.rows[0].journal_mode).toLowerCase(), 'wal');

      await ds1.getRepository(CounterEntity).save({ label: 'visits', value: 42 });
      await ds1[Symbol.asyncDispose]();

      // Reopen and verify persistence
      const ds2 = new DataSource({
        type: 'sqlite',
        database: dbFile,
        entities: [CounterEntity],
      });
      await ds2.initialize();
      try {
        const row = await ds2.getRepository(CounterEntity).findOneBy({ label: 'visits' });
        assert.ok(row);
        assert.equal(row.value, 42);
      } finally {
        ds2[Symbol.dispose]();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('hardens SqliteDialect against NUL bytes and non-finite/invalid ints and supports SqliteConnection[Symbol.asyncDispose]', async () => {
    const d = createSqliteDialect();
    assert.throws(() => d.quoteIdent(''), TypeError);
    assert.throws(() => d.quoteIdent('bad\0ident'), TypeError);
    assert.throws(() => d.limitOffset(Number.NaN, 0), RangeError);
    assert.throws(() => d.limitOffset(10, Number.NaN), RangeError);
    assert.throws(() => d.limitOffset(-1, 0), RangeError);
    assert.throws(() => d.limitOffset(1.5, 0), RangeError);
    assert.throws(() => d.mapColumnType({ kind: 'decimal', precision: Number.NaN, scale: 2 }), RangeError);
    assert.throws(() => d.mapColumnType({ kind: 'decimal', precision: 10, scale: -1 }), RangeError);
    assert.throws(() => d.mapColumnType({ kind: 'varchar', length: 0 }), RangeError);
    assert.throws(() => d.mapColumnType({ kind: 'varchar', length: Number.POSITIVE_INFINITY }), RangeError);

    // SqliteConnection[Symbol.asyncDispose] releases exclusive connection lock
    const driver = createSqliteDriver({ database: ':memory:' });
    await driver.connect();
    try {
      const conn1 = await driver.acquireConnection();
      await conn1[Symbol.asyncDispose]();
      // Subsequent acquire must succeed immediately without deadlocking
      const conn2 = await driver.acquireConnection();
      const res = await conn2.query('SELECT 1 AS ok');
      assert.equal(res.rows[0].ok, 1);
      await conn2[Symbol.asyncDispose]();
    } finally {
      await driver.close();
    }
  });

  it('rejects queued waiters on close(), honors acquireConnection signal/timeout/while-lock, validates options, strips SQL comments on DDL cache invalidation, detects mode=memory URIs, and normalizes safe insertId', async () => {
    // 1. Validate numeric options (busyTimeoutMs, acquireTimeoutMs, maxCachedStatements)
    assert.throws(() => createSqliteDriver({ busyTimeoutMs: Number.NaN }), RangeError);
    assert.throws(() => createSqliteDriver({ busyTimeoutMs: -1 }), RangeError);
    assert.throws(() => createSqliteDriver({ busyTimeoutMs: Number.POSITIVE_INFINITY }), RangeError);
    assert.throws(() => createSqliteDriver({ acquireTimeoutMs: Number.NaN }), RangeError);
    assert.throws(() => createSqliteDriver({ acquireTimeoutMs: -5 }), RangeError);
    assert.throws(() => createSqliteDriver({ maxCachedStatements: 1.5 }), RangeError);

    // 2. URI memory DB detection (`file:...?mode=memory`) skips WAL pragma cleanly
    const uriMem = createSqliteDriver({ database: 'file:nulweld_uri_mem?mode=memory&cache=shared', wal: true });
    await uriMem.connect();
    try {
      const mode = await uriMem.query('PRAGMA journal_mode');
      assert.equal(String(mode.rows[0].journal_mode).toLowerCase(), 'memory');
    } finally {
      await uriMem.close();
    }

    // 3. _closeSync()/close() rejects queued acquireConnection() waiters instead of resolving them
    const dClose = createSqliteDriver({ database: ':memory:' });
    await dClose.connect();
    const held = await dClose.acquireConnection();
    const queuedWaiter = dClose.acquireConnection();
    await dClose.close();
    await assert.rejects(() => queuedWaiter, /closed/i);
    dClose.releaseConnection(held);

    // 4. acquireConnection honors AbortSignal and configurable acquireTimeoutMs without deadlocking
    const dLock = createSqliteDriver({ database: ':memory:', acquireTimeoutMs: 60 });
    await dLock.connect();
    try {
      const c1 = await dLock.acquireConnection();

      // Abort while waiting
      const ac = new AbortController();
      const abortedWait = dLock.acquireConnection({ signal: ac.signal });
      setTimeout(() => ac.abort(new Error('sqlite-wait-aborted')), 15);
      await assert.rejects(() => abortedWait, /sqlite-wait-aborted/);

      // Timeout while waiting
      const t0 = Date.now();
      await assert.rejects(() => dLock.acquireConnection(), /timed out/i);
      assert.ok(Date.now() - t0 < 1000);

      // Concurrent contention: while-loop guarantees strict mutual exclusion
      let activeCount = 0;
      let maxConcurrent = 0;
      const runTask = async () => {
        const c = await dLock.acquireConnection({ acquireTimeoutMs: 2000 });
        activeCount++;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        await new Promise((r) => setTimeout(r, 10));
        activeCount--;
        dLock.releaseConnection(c);
      };
      const tasks = Promise.all([runTask(), runTask(), runTask()]);
      dLock.releaseConnection(c1);
      await tasks;
      assert.equal(maxConcurrent, 1);

      // 5. Comment-prefixed DDL & VACUUM invalidate prepared statement cache, and safe insertId is normalized to number
      await dLock.execute('CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)');
      const ins1 = await dLock.execute('INSERT INTO items (name) VALUES (?)', ['alpha']);
      assert.equal(typeof ins1.insertId, 'number');
      assert.equal(ins1.insertId, 1);
      const ins2 = await dLock.query('INSERT INTO items (name) VALUES (?)', ['beta']);
      assert.equal(typeof ins2.insertId, 'number');
      assert.equal(ins2.insertId, 2);

      await dLock.query('SELECT * FROM items');
      assert.ok(dLock.statementCacheSize > 0);
      await dLock.execute('/* comment */\n-- line comment\nALTER TABLE items ADD COLUMN extra TEXT');
      assert.equal(dLock.statementCacheSize, 0);

      await dLock.query('SELECT * FROM items');
      assert.ok(dLock.statementCacheSize > 0);
      await dLock.execute('-- cleanup\nVACUUM');
      assert.equal(dLock.statementCacheSize, 0);
    } finally {
      await dLock.close();
    }
  });

  it('[M-12] guarantees strict FIFO waiter handoff with zero lock-barging under contention', async () => {
    const driver = createSqliteDriver({ database: ':memory:', acquireTimeoutMs: 2000 });
    await driver.connect();
    try {
      const order = [];
      const c1 = await driver.acquireConnection();

      // Queue waiters w1, w2, w3 while c1 holds the lock
      const w1 = driver.acquireConnection().then((conn) => {
        order.push('w1');
        return conn;
      });
      const w2 = driver.acquireConnection().then((conn) => {
        order.push('w2');
        return conn;
      });
      const w3 = driver.acquireConnection().then((conn) => {
        order.push('w3');
        return conn;
      });

      // Release c1 and IMMEDIATELY call acquireConnection() synchronously (before microtasks flush).
      // Without direct lock handoff, w4 would barge ahead of w1!
      driver.releaseConnection(c1);
      const w4 = driver.acquireConnection().then((conn) => {
        order.push('w4');
        return conn;
      });

      const conn1 = await w1;
      // Another synchronous barge attempt while handing off from w1 -> w2
      driver.releaseConnection(conn1);
      const w5 = driver.acquireConnection().then((conn) => {
        order.push('w5');
        return conn;
      });

      const conn2 = await w2;
      driver.releaseConnection(conn2);
      const conn3 = await w3;
      driver.releaseConnection(conn3);
      const conn4 = await w4;
      driver.releaseConnection(conn4);
      const conn5 = await w5;
      driver.releaseConnection(conn5);

      assert.deepEqual(order, ['w1', 'w2', 'w3', 'w4', 'w5']);

      // Verify aborted queued waiter is skipped cleanly during handoff without losing lock
      const holder = await driver.acquireConnection();
      const ac = new AbortController();
      const aborted = driver.acquireConnection({ signal: ac.signal });
      const survivor = driver.acquireConnection();
      ac.abort(new Error('cancel-middle'));
      await assert.rejects(() => aborted, /cancel-middle/);
      driver.releaseConnection(holder);
      const survivorConn = await survivor;
      const pingRes = await survivorConn.query('SELECT 1 AS ok');
      assert.equal(pingRes.rows[0].ok, 1);
      driver.releaseConnection(survivorConn);
    } finally {
      await driver.close();
    }
  });
});
