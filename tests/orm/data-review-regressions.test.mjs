// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Buffer } from 'node:buffer';

import {
  DataSource,
  defineEntity,
  col,
  index,
  adaptPgPool,
  adaptMysql2Pool,
  serializeColumnValue,
  hydrateColumnValue,
  createSqliteDialect,
  createSqliteDriver,
  createMysqlDialect,
  createMysqlDriver,
} from '../../packages/orm/index.js';
import {
  toIsoTimestamp,
  fromIsoTimestamp,
  serializePkPart,
} from '../../packages/orm/utils.js';
import { computeMysqlNativeAuth } from '../../packages/orm/drivers/mysql-driver.js';
import { parsePostgresConnectionString } from '../../packages/orm/drivers/postgres-driver.js';

// ---------------------------------------------------------------------------
// Minimal Zero-Dep Ephemeral MySQL 8 Mock Server for Pooled DDL Cache Tests
// ---------------------------------------------------------------------------

const CLIENT_PROTOCOL_41 = 0x00000200;
const CLIENT_TRANSACTIONS = 0x00002000;
const CLIENT_SECURE_CONNECTION = 0x00008000;
const CLIENT_PLUGIN_AUTH = 0x00080000;
const CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA = 0x00200000;
const CLIENT_DEPRECATE_EOF = 0x01000000;
const SERVER_STATUS_AUTOCOMMIT = 0x0002;

/** @param {number} v */
function lenencInt(v) {
  if (v < 0xfb) return Buffer.from([v]);
  if (v < 0x10000) {
    const b = Buffer.allocUnsafe(3);
    b[0] = 0xfc;
    b.writeUInt16LE(v, 1);
    return b;
  }
  const b = Buffer.allocUnsafe(4);
  b[0] = 0xfd;
  b[1] = v & 0xff;
  b[2] = (v >>> 8) & 0xff;
  b[3] = (v >>> 16) & 0xff;
  return b;
}

/** @param {string | Buffer} s */
function lenencStr(s) {
  const b = Buffer.isBuffer(s) ? s : Buffer.from(s, 'utf8');
  return Buffer.concat([lenencInt(b.length), b]);
}

/** @param {Buffer} payload @param {number} seq */
function mysqlFrame(payload, seq) {
  const hdr = Buffer.allocUnsafe(4);
  hdr[0] = payload.length & 0xff;
  hdr[1] = (payload.length >>> 8) & 0xff;
  hdr[2] = (payload.length >>> 16) & 0xff;
  hdr[3] = seq & 0xff;
  return { buf: Buffer.concat([hdr, payload]), nextSeq: (seq + 1) & 0xff };
}

/** @param {number} [affected] @param {number} [insertId] @param {number} [status] @param {number} [header] */
function okPacket(affected = 0, insertId = 0, status = SERVER_STATUS_AUTOCOMMIT, header = 0x00) {
  const tail = Buffer.alloc(4);
  tail.writeUInt16LE(status, 0);
  tail.writeUInt16LE(0, 2);
  return Buffer.concat([Buffer.from([header]), lenencInt(affected), lenencInt(insertId), tail]);
}

/** @param {string} name @param {number} type */
function colDefPacket(name, type = 0x03) {
  const fixed = Buffer.alloc(12);
  fixed.writeUInt16LE(45, 0);
  fixed.writeUInt32LE(255, 2);
  fixed[6] = type;
  return Buffer.concat([
    lenencStr('def'),
    lenencStr('testdb'),
    lenencStr('tbl'),
    lenencStr('tbl'),
    lenencStr(name),
    lenencStr(name),
    Buffer.from([0x0c]),
    fixed,
  ]);
}

async function startDdlMockMysqlServer(password = 'secret') {
  /** @type {Set<net.Socket>} */
  const openSockets = new Set();
  /** @type {Array<{ stmtId: number, sql: string, connId: number }>} */
  const preparedLog = [];
  /** @type {Array<{ stmtId: number, connId: number }>} */
  const closedLog = [];
  /** @type {Map<number, { sql: string, numParams: number, connId: number, isSelect: boolean }>} */
  const openStmts = new Map();
  let nextConnId = 1;
  let nextStmtId = 1;

  /** @param {net.Socket} sock @param {Buffer} payload @param {number} seq */
  const sendPkt = (sock, payload, seq) => {
    if (sock.destroyed) return (seq + 1) & 0xff;
    const { buf, nextSeq } = mysqlFrame(payload, seq);
    sock.write(buf);
    return nextSeq;
  };

  const server = net.createServer((sock) => {
    openSockets.add(sock);
    const connId = nextConnId++;
    const scramble = crypto.randomBytes(20);
    let authed = false;
    let recvBuf = Buffer.alloc(0);

    const caps =
      CLIENT_PROTOCOL_41 |
      CLIENT_TRANSACTIONS |
      CLIENT_SECURE_CONNECTION |
      CLIENT_PLUGIN_AUTH |
      CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA |
      CLIENT_DEPRECATE_EOF;
    const hs = Buffer.concat([
      Buffer.from([10]),
      Buffer.from('8.0.36-nulweld-ddl-mock\0', 'ascii'),
      (() => {
        const b = Buffer.alloc(4);
        b.writeUInt32LE(connId, 0);
        return b;
      })(),
      scramble.subarray(0, 8),
      Buffer.from([0x00]),
      (() => {
        const b = Buffer.alloc(2);
        b.writeUInt16LE(caps & 0xffff, 0);
        return b;
      })(),
      Buffer.from([45]),
      (() => {
        const b = Buffer.alloc(2);
        b.writeUInt16LE(SERVER_STATUS_AUTOCOMMIT, 0);
        return b;
      })(),
      (() => {
        const b = Buffer.alloc(2);
        b.writeUInt16LE((caps >>> 16) & 0xffff, 0);
        return b;
      })(),
      Buffer.from([21]),
      Buffer.alloc(10),
      scramble.subarray(8, 20),
      Buffer.from([0x00]),
      Buffer.from('mysql_native_password\0', 'ascii'),
    ]);
    sendPkt(sock, hs, 0);

    sock.on('data', (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      while (recvBuf.length >= 4) {
        const len = recvBuf[0] | (recvBuf[1] << 8) | (recvBuf[2] << 16);
        const seq = recvBuf[3];
        if (recvBuf.length < 4 + len) break;
        const payload = recvBuf.subarray(4, 4 + len);
        recvBuf = recvBuf.subarray(4 + len);
        const nextSeq = (seq + 1) & 0xff;

        if (!authed) {
          let pos = 32;
          const userEnd = payload.indexOf(0, pos);
          pos = userEnd + 1;
          const clientCaps = payload.readUInt32LE(0);
          let authData;
          if (clientCaps & CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA) {
            const aLen = payload[pos++];
            authData = payload.subarray(pos, pos + aLen);
          } else {
            const aLen = payload[pos++];
            authData = payload.subarray(pos, pos + aLen);
          }
          const expected = computeMysqlNativeAuth(password, scramble);
          if (authData.length === expected.length && crypto.timingSafeEqual(authData, expected)) {
            authed = true;
            sendPkt(sock, okPacket(), nextSeq);
          } else {
            sock.end();
          }
          continue;
        }

        const cmd = payload[0];
        if (cmd === 0x01 /* COM_QUIT */) {
          sock.end();
          return;
        }
        if (cmd === 0x0e /* COM_PING */ || cmd === 0x03 /* COM_QUERY */) {
          sendPkt(sock, okPacket(), nextSeq);
          continue;
        }
        if (cmd === 0x16 /* COM_STMT_PREPARE */) {
          const sql = payload.subarray(1).toString('utf8');
          const stmtId = nextStmtId++;
          const numParams = (sql.match(/\?/g) || []).length;
          const isSelect = /^\s*SELECT\b/i.test(sql);
          const numCols = isSelect ? 1 : 0;
          openStmts.set(stmtId, { sql, numParams, connId, isSelect });
          preparedLog.push({ stmtId, sql, connId });

          const prepOk = Buffer.alloc(12);
          prepOk[0] = 0x00;
          prepOk.writeUInt32LE(stmtId, 1);
          prepOk.writeUInt16LE(numCols, 5);
          prepOk.writeUInt16LE(numParams, 7);
          let s = sendPkt(sock, prepOk, nextSeq);
          for (let i = 0; i < numParams; i += 1) {
            s = sendPkt(sock, colDefPacket('?', 0xfd), s);
          }
          for (let i = 0; i < numCols; i += 1) {
            s = sendPkt(sock, colDefPacket('val', 0x03), s);
          }
          continue;
        }
        if (cmd === 0x17 /* COM_STMT_EXECUTE */) {
          const stmtId = payload.readUInt32LE(1);
          const meta = openStmts.get(stmtId);
          if (!meta || !meta.isSelect) {
            sendPkt(sock, okPacket(0, 0), nextSeq);
            continue;
          }
          let s = sendPkt(sock, lenencInt(1), nextSeq);
          s = sendPkt(sock, colDefPacket('val', 0x03), s);
          const rowBuf = Buffer.alloc(6);
          rowBuf[0] = 0x00; // binary row header
          rowBuf[1] = 0x00; // null bitmap
          rowBuf.writeInt32LE(42, 2);
          s = sendPkt(sock, rowBuf, s);
          sendPkt(sock, okPacket(0, 0, SERVER_STATUS_AUTOCOMMIT, 0xfe), s);
          continue;
        }
        if (cmd === 0x19 /* COM_STMT_CLOSE */) {
          const stmtId = payload.readUInt32LE(1);
          openStmts.delete(stmtId);
          closedLog.push({ stmtId, connId });
          continue;
        }
      }
    });

    sock.on('close', () => {
      openSockets.delete(sock);
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = /** @type {net.AddressInfo} */ (server.address());

  return {
    port: addr.port,
    preparedLog,
    closedLog,
    openStmts,
    async close() {
      for (const s of openSockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

describe('@nulweld/orm — Review Regressions ([H-4], [H-5], [M-7], [M-8], [M-9], [L-2])', () => {
  it('[H-4] correlates batched Repository.upsert() rows under DB canonicalization across SQLite, Postgres, and MySQL', async () => {
    // 1. SQLite col.decimal(10, 2) + col.date() + COLLATE NOCASE
    const DecimalTier = defineEntity({
      name: 'H4DecimalTier',
      table: 'h4_decimal_tiers',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        amount: col.decimal(10, 2).notNull().unique(),
        label: col.varchar(64).notNull(),
        version: col.version(),
      },
    });
    const DateLog = defineEntity({
      name: 'H4DateLog',
      table: 'h4_date_logs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        day: col.date().notNull().unique(),
        note: col.varchar(64).notNull(),
        version: col.version(),
      },
    });
    const NocaseUser = defineEntity({
      name: 'H4NocaseUser',
      table: 'h4_nocase_users',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        email: col.varchar(120).notNull(),
        name: col.varchar(80).notNull(),
        version: col.version(),
      },
    });

    const afterInsertEvents = [];
    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [DecimalTier, DateLog, NocaseUser],
      subscribers: [
        {
          afterInsert({ metadata, entity }) {
            afterInsertEvents.push(`${metadata.name}:${entity.id}:${entity.version}`);
          },
        },
      ],
      synchronize: true,
    });
    await ds.initialize();

    try {
      // Recreate h4_nocase_users with SQLite COLLATE NOCASE unique index
      await ds.execute('DROP TABLE "h4_nocase_users"');
      await ds.execute(
        'CREATE TABLE "h4_nocase_users" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "email" VARCHAR(120) NOT NULL UNIQUE COLLATE NOCASE, "name" VARCHAR(80) NOT NULL, "version" INTEGER NOT NULL DEFAULT 1)'
      );

      // 1a. SQLite decimal canonicalization ('20' -> '20.00', '30.5' -> '30.50')
      const decRepo = ds.getRepository(DecimalTier);
      const dec1 = await decRepo.upsert(
        [
          { amount: '20', label: 'Tier A' },
          { amount: '30.5', label: 'Tier B' },
        ],
        ['amount']
      );
      assert.equal(dec1.length, 2);
      assert.ok(dec1[0] && dec1[1], 'Decimal batched upsert must not drop returned rows');
      assert.equal(dec1[0].amount, '20.00');
      assert.equal(dec1[1].amount, '30.50');
      assert.equal(dec1[0].version, 1);

      const dec2 = await decRepo.upsert(
        [
          { amount: '20', label: 'Tier A v2' },
          { amount: '+0030.500', label: 'Tier B v2' },
        ],
        ['amount']
      );
      assert.equal(dec2[0]?.id, dec1[0].id);
      assert.equal(dec2[0]?.label, 'Tier A v2');
      assert.equal(dec2[0]?.version, 2);
      assert.equal(dec2[1]?.id, dec1[1].id);
      assert.equal(dec2[1]?.label, 'Tier B v2');
      assert.equal(dec2[1]?.version, 2);

      // 1b. SQLite date canonicalization ('2026-05-01' vs hydrated Date)
      const dateRepo = ds.getRepository(DateLog);
      const d1 = await dateRepo.upsert(
        [
          { day: '2026-05-01', note: 'first' },
          { day: new Date('2026-05-02T00:00:00.000Z'), note: 'second' },
        ],
        ['day']
      );
      assert.equal(d1.length, 2);
      assert.ok(d1[0] && d1[1], 'Date batched upsert must not drop returned rows');
      assert.equal(d1[0].day.toISOString().slice(0, 10), '2026-05-01');
      assert.equal(d1[1].day.toISOString().slice(0, 10), '2026-05-02');

      const d2 = await dateRepo.upsert(
        [
          { day: '2026-05-01', note: 'first-updated' },
          { day: new Date('2026-05-02T00:00:00.000Z'), note: 'second-updated' },
        ],
        ['day']
      );
      assert.equal(d2[0]?.id, d1[0].id);
      assert.equal(d2[0]?.version, 2);
      assert.equal(d2[1]?.id, d1[1].id);
      assert.equal(d2[1]?.version, 2);

      // 1c. SQLite COLLATE NOCASE unique email: updating 'alice@example.com' via 'Alice@Example.com'
      const userRepo = ds.getRepository(NocaseUser);
      const aliceSeed = await userRepo.insert({ email: 'alice@example.com', name: 'Alice v1' });
      afterInsertEvents.length = 0;

      const nocaseRes = await userRepo.upsert(
        [
          { email: 'Alice@Example.com', name: 'Alice v2' },
          { email: 'Bob@Example.com', name: 'Bob v1' },
        ],
        ['email']
      );
      assert.equal(nocaseRes.length, 2);
      assert.equal(nocaseRes[0]?.id, aliceSeed.id);
      assert.equal(nocaseRes[0]?.email, 'alice@example.com');
      assert.equal(nocaseRes[0]?.name, 'Alice v2');
      assert.equal(nocaseRes[0]?.version, 2);
      assert.equal(nocaseRes[1]?.email, 'Bob@Example.com');
      assert.equal(nocaseRes[1]?.version, 1);
      assert.equal(afterInsertEvents.length, 2, 'afterInsert must fire for both NOCASE-matched and inserted rows');

      // Same-batch case variants on COLLATE NOCASE split cleanly into sequential chunks
      const sameBatchCi = await userRepo.upsert(
        [
          { email: 'Carol@Example.com', name: 'Carol v1' },
          { email: 'carol@example.com', name: 'Carol v2' },
        ],
        ['email']
      );
      assert.equal(sameBatchCi[0]?.version, 1);
      assert.equal(sameBatchCi[1]?.id, sameBatchCi[0]?.id);
      assert.equal(sameBatchCi[1]?.version, 2);
      assert.equal(sameBatchCi[1]?.name, 'Carol v2');
    } finally {
      await ds.destroy();
    }

    // 2. Postgres canonicalization: uppercase/curly UUID, NUMERIC, DATE, CITEXT, and reordered non-case RETURNING
    const PgUuidEntity = defineEntity({
      name: 'H4PgUuid',
      table: 'h4_pg_uuids',
      columns: {
        id: col.uuid().primaryKey(),
        label: col.varchar(64).notNull(),
        version: col.version(),
      },
    });
    const PgTextEntity = defineEntity({
      name: 'H4PgText',
      table: 'h4_pg_texts',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        slug: col.varchar(64).notNull().unique(),
        title: col.varchar(80).notNull(),
        version: col.version(),
      },
    });

    const pgAfterInserts = [];
    const pgDs = new DataSource({
      type: 'custom',
      driver: adaptPgPool({
        async query(text) {
          if (text.includes('"h4_pg_uuids"')) {
            return {
              rows: [
                { id: '550e8400-e29b-41d4-a716-446655440000', label: 'U1', version: 2 },
                { id: '660e8400-e29b-41d4-a716-446655440001', label: 'U2', version: 1 },
              ],
              rowCount: 2,
            };
          }
          // Return rows in REVERSED order where 'café' was canonicalized to 'cafe' by DB trigger/collation!
          return {
            rows: [
              { id: 2, slug: 'bob', title: 'Bob', version: 1 },
              { id: 1, slug: 'cafe', title: 'Café v2', version: 2 },
            ],
            rowCount: 2,
          };
        },
      }),
      entities: [PgUuidEntity, PgTextEntity],
      subscribers: [
        {
          afterInsert({ entity }) {
            pgAfterInserts.push(entity.id);
          },
        },
      ],
    });

    const pgUuidRes = await pgDs.getRepository(PgUuidEntity).upsert(
      [
        { id: '550E8400-E29B-41D4-A716-446655440000', label: 'U1' },
        { id: '{660E8400E29B41D4A716446655440001}', label: 'U2' },
      ],
      ['id']
    );
    assert.equal(pgUuidRes[0]?.id, '550e8400-e29b-41d4-a716-446655440000');
    assert.equal(pgUuidRes[0]?.version, 2);
    assert.equal(pgUuidRes[1]?.id, '660e8400-e29b-41d4-a716-446655440001');
    assert.equal(pgUuidRes[1]?.version, 1);

    pgAfterInserts.length = 0;
    const pgReorderedRes = await pgDs.getRepository(PgTextEntity).upsert(
      [
        { slug: 'café', title: 'Café v2' },
        { slug: 'bob', title: 'Bob' },
      ],
      ['slug']
    );
    assert.equal(pgReorderedRes[0]?.id, 1, 'Reordered canonicalized RETURNING row must still correlate unambiguously');
    assert.equal(pgReorderedRes[0]?.slug, 'cafe');
    assert.equal(pgReorderedRes[1]?.id, 2);
    assert.deepEqual(pgAfterInserts, [1, 2]);

    // 3. MySQL case-insensitive VARCHAR + DO NOTHING preExistingKeys + single-row fallback on non-CI canonicalization
    const MyUser = defineEntity({
      name: 'H4MyUser',
      table: 'h4_my_users',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        email: col.varchar(120).notNull().unique(),
        name: col.varchar(80).notNull(),
        version: col.version(),
      },
    });
    const MyKeyOnly = defineEntity({
      name: 'H4MyKeyOnly',
      table: 'h4_my_key_only',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        code: col.varchar(64).notNull().unique(),
      },
    });

    // 3a. MySQL CI VARCHAR update: 'Alice@Example.com' updates existing 'alice@example.com' (id: 42, version: 2)
    const myCiDs = new DataSource({
      type: 'custom',
      driver: adaptMysql2Pool({
        async execute(text) {
          if (text.startsWith('SELECT')) {
            return [
              [
                { id: 42, email: 'alice@example.com', name: 'Alice v2', version: 2 },
                { id: 43, email: 'Bob@Example.com', name: 'Bob', version: 1 },
              ],
              [],
            ];
          }
          return [{ affectedRows: 3, insertId: 43 }, []];
        },
      }),
      entities: [MyUser],
    });
    const myCiRes = await myCiDs.getRepository(MyUser).upsert(
      [
        { email: 'Alice@Example.com', name: 'Alice v2' },
        { email: 'Bob@Example.com', name: 'Bob' },
      ],
      ['email']
    );
    assert.equal(myCiRes[0]?.id, 42, 'MySQL CI match must return real persisted id instead of fabricating');
    assert.equal(myCiRes[0]?.version, 2, 'MySQL CI match must return incremented version');
    assert.equal(myCiRes[1]?.id, 43);

    // 3b. MySQL DO NOTHING (updateCols.length === 0) with CI preExistingKeys + accent-folded single-row fallback
    const myDnAfter = [];
    const myDnSelects = [];
    let myDnBatchSelectCalls = 0;
    const myDnDs = new DataSource({
      type: 'custom',
      driver: adaptMysql2Pool({
        async execute(text, params) {
          if (text.startsWith('SELECT')) {
            myDnSelects.push({ text, params });
            if (text.includes(' IN (')) {
              myDnBatchSelectCalls += 1;
              if (myDnBatchSelectCalls === 1) {
                // Pre-check: 'alice@example.com' and 'cafe' already exist
                return [
                  [
                    { id: 10, code: 'alice@example.com' },
                    { id: 11, code: 'cafe' },
                  ],
                  [],
                ];
              }
              // Post-fetch batch IN: all 4 rows exist (including accent-folded 'cafe' and 'resume'!)
              return [
                [
                  { id: 10, code: 'alice@example.com' },
                  { id: 11, code: 'cafe' },
                  { id: 12, code: 'resume' },
                  { id: 13, code: 'fresh' },
                ],
                [],
              ];
            }
            // Single-row fallback SELECT (`WHERE code = ?`): MySQL collation matches 'café' -> 'cafe', 'résumé' -> 'resume'
            const q = params[0];
            if (q === 'café') return [[{ id: 11, code: 'cafe' }], []];
            if (q === 'résumé') return [[{ id: 12, code: 'resume' }], []];
            return [[], []];
          }
          // INSERT ... ON DUPLICATE KEY UPDATE
          return [{ affectedRows: 4, insertId: 12 }, []];
        },
      }),
      entities: [MyKeyOnly],
      subscribers: [
        {
          afterInsert({ entity }) {
            myDnAfter.push(`${entity.id}:${entity.code}`);
          },
        },
      ],
    });

    const myDnRes = await myDnDs.getRepository(MyKeyOnly).upsert(
      [
        { code: 'Alice@Example.com' }, // pre-existing via CI
        { code: 'café' },              // pre-existing via accent-folding (resolved by single-row fallback)
        { code: 'résumé' },            // newly inserted via accent-folding (resolved by single-row fallback)
        { code: 'fresh' },             // newly inserted exact match
      ],
      ['code']
    );
    assert.deepEqual(
      myDnRes.map((r) => r?.id),
      [10, 11, 12, 13],
      'All MySQL entries (exact, CI, and non-CI fallback) must return persisted DB ids'
    );
    assert.deepEqual(
      myDnAfter,
      ['12:resume', '13:fresh'],
      'MySQL DO NOTHING must suppress afterInsert for BOTH CI and non-CI pre-existing rows'
    );
    assert.ok(
      myDnSelects.some((s) => !s.text.includes(' IN (') && s.params[0] === 'café'),
      'Expected single-row fallback lookup for unmatched non-CI canonicalized entry'
    );
  });

  it('[H-5] WriteQueryBuilder.execute() runs inside beginTransaction() via savepoint without deadlocking or acquiring a second connection', async () => {
    const Task = defineEntity({
      name: 'H5Task',
      table: 'h5_tasks',
      columns: {
        id: col.int().primaryKey(),
        status: col.varchar(24).notNull().default('open'),
      },
    });

    // 1. SQLite single-connection beginTransaction(): previously deadlocked waiting for a 2nd connection!
    const sqliteDs = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [Task],
      synchronize: true,
    });
    await sqliteDs.initialize();
    try {
      await sqliteDs.getRepository(Task).insert([
        { id: 1, status: 'open' },
        { id: 2, status: 'open' },
        { id: 3, status: 'keep' },
      ]);

      await using tx = await sqliteDs.beginTransaction();
      const txRepo = tx.getRepository(Task);

      const upd = await txRepo
        .createQueryBuilder('t')
        .update()
        .set({ status: 'closed' })
        .where('t.status = :s', { s: 'open' })
        .execute();
      assert.equal(upd.affected, 2);

      const del = await txRepo
        .createQueryBuilder('t')
        .delete()
        .where('t.id = :id', { id: 3 })
        .execute();
      assert.equal(del.affected, 1);

      assert.equal(await txRepo.count(), 2);
      await tx.rollback();

      // Rollback of outer explicit tx must revert both WriteQueryBuilder mutations cleanly
      const afterRollback = await sqliteDs.getRepository(Task).find({ order: { id: 'ASC' } });
      assert.deepEqual(
        afterRollback.map((r) => `${r.id}:${r.status}`),
        ['1:open', '2:open', '3:keep']
      );
    } finally {
      await sqliteDs.destroy();
    }

    // 2. Multi-connection pool: verify NO second connection is acquired and failing WriteQueryBuilder
    //    rolls back its savepoint on the SAME bound connection!
    let acquireCalls = 0;
    /** @type {Array<{ connId: number, op: string }>} */
    const ops = [];
    let updateCalls = 0;

    const fakeDialect = createSqliteDialect();
    const multiConnDriver = {
      dialect: fakeDialect,
      async connect() {},
      async close() {},
      async ping() {
        return true;
      },
      async query() {
        throw new Error('Unexpected pooled query outside bound transaction connection');
      },
      async execute() {
        throw new Error('Unexpected pooled execute outside bound transaction connection');
      },
      async acquireConnection() {
        acquireCalls += 1;
        const connId = acquireCalls;
        return {
          async begin() {
            ops.push({ connId, op: 'BEGIN' });
          },
          async commit() {
            ops.push({ connId, op: 'COMMIT' });
          },
          async rollback() {
            ops.push({ connId, op: 'ROLLBACK' });
          },
          async savepoint(name) {
            ops.push({ connId, op: `SAVEPOINT ${name}` });
          },
          async releaseSavepoint(name) {
            ops.push({ connId, op: `RELEASE ${name}` });
          },
          async rollbackToSavepoint(name) {
            ops.push({ connId, op: `ROLLBACK TO ${name}` });
          },
          async query(sql) {
            ops.push({ connId, op: `QUERY:${sql.slice(0, 20)}` });
            // Return 501 PKs so WriteQueryBuilder splits into 2 chunks (500 + 1)
            const rows = Array.from({ length: 501 }, (_, i) => ({ t__id: i + 1, id: i + 1 }));
            return { rows, rowCount: rows.length };
          },
          async execute() {
            updateCalls += 1;
            ops.push({ connId, op: `UPDATE#${updateCalls}` });
            if (updateCalls === 2) {
              throw new Error('simulated chunk 2 failure');
            }
            return { rowCount: 500 };
          },
        };
      },
      async releaseConnection() {},
    };

    const poolDs = new DataSource({
      type: 'custom',
      driver: multiConnDriver,
      entities: [Task],
    });

    await using tx = await poolDs.beginTransaction();
    await assert.rejects(
      () =>
        tx
          .getRepository(Task)
          .createQueryBuilder('t')
          .update()
          .set({ status: 'done' })
          .where('t.id > :min', { min: 0 })
          .execute(),
      /simulated chunk 2 failure/
    );
    assert.equal(acquireCalls, 1, 'WriteQueryBuilder inside beginTransaction() must NOT acquire a second pool connection');
    assert.ok(ops.every((o) => o.connId === 1), 'All savepoint & write operations must stay on bound conn #1');
    assert.ok(ops.some((o) => o.op === 'SAVEPOINT sp_1'));
    assert.ok(ops.some((o) => o.op === 'ROLLBACK TO sp_1'));
    assert.ok(ops.some((o) => o.op === 'RELEASE sp_1'));
    await tx.rollback();
  });

  it('[M-7] invalidates MySQL prepared-statement caches across pooled connections on DDL, # comments, /*! ... */ comments, and { prepared: true } DDL while keeping USE session-local', async () => {
    const srv = await startDdlMockMysqlServer('secret');
    const driver = createMysqlDriver({
      host: '127.0.0.1',
      port: srv.port,
      user: 'root',
      password: 'secret',
      database: 'testdb',
      max: 2,
      maxCachedStatements: 16,
    });

    try {
      await driver.connect();

      // 1. Pooled cross-connection DDL invalidation (conn2 has empty cache, conn1 has cached stmt!)
      const conn1 = await driver.acquireConnection();
      const conn2 = await driver.acquireConnection();
      try {
        await conn1.query('SELECT val FROM items WHERE id = ?', [1]);
        assert.equal(driver.statementCacheSize, 1);
        assert.equal(srv.preparedLog.length, 1);

        // Cache hit on conn1 before DDL
        await conn1.query('SELECT val FROM items WHERE id = ?', [2]);
        assert.equal(srv.preparedLog.length, 1, 'Expected cache hit before DDL');

        // Conn2 (which has 0 cached statements!) runs schema-wide DDL
        await conn2.query('ALTER TABLE items ADD COLUMN extra INT');

        // Next prepared query on active conn1 must detect generation bump, flush, and re-prepare!
        await conn1.query('SELECT val FROM items WHERE id = ?', [3]);
        assert.equal(srv.preparedLog.length, 2, 'Active conn1 must re-prepare after DDL on conn2');
        assert.ok(srv.closedLog.some((c) => c.stmtId === 1), 'Stale statement on conn1 must be closed');

        // 2. `#` line comment before DDL invalidates across connections
        await conn2.query('# migration comment\nDROP INDEX idx_old ON items');
        await conn1.query('SELECT val FROM items WHERE id = ?', [4]);
        assert.equal(srv.preparedLog.length, 3, '`#` commented DDL must invalidate prepared cache across pool');

        // 3. MySQL conditional executable comment `/*!50000 ... */` unwraps instead of discarding body
        await conn2.query('/*!50000 ALTER TABLE items ADD COLUMN cond_col INT */');
        await conn1.query('SELECT val FROM items WHERE id = ?', [5]);
        assert.equal(srv.preparedLog.length, 4, '`/*!50000 ALTER ... */` must invalidate prepared cache across pool');

        // 3b. Split conditional comment `/*!50000 ALTER*/ TABLE ...` and empty `/*!50000 */ TRUNCATE ...`
        await conn2.query('/*!50000 */ TRUNCATE TABLE items');
        await conn1.query('SELECT val FROM items WHERE id = ?', [6]);
        assert.equal(srv.preparedLog.length, 5, 'Unwrapped conditional comment + TRUNCATE must invalidate cache');

        // 4. `{ prepared: true }` DDL invalidates across pool and does NOT cache the DDL statement itself
        const beforePrepCount = srv.preparedLog.length;
        await conn2.query('ALTER TABLE items ADD COLUMN prep_col INT', [], { prepared: true });
        assert.equal(srv.preparedLog.length, beforePrepCount + 1);
        const ddlStmtId = srv.preparedLog[srv.preparedLog.length - 1].stmtId;
        await conn1.query('SELECT val FROM items WHERE id = ?', [7]);
        assert.equal(
          srv.preparedLog.length,
          beforePrepCount + 2,
          '{ prepared: true } DDL must invalidate cached statements on other pooled connections'
        );
        // Ensure the DDL handle itself was closed and not cached
        assert.ok(srv.closedLog.some((c) => c.stmtId === ddlStmtId), 'Prepared DDL handle must be closed immediately');

        // 5. Session-local `USE other_db` flushes ONLY the executing connection, NOT sibling connections!
        await conn2.query('SELECT val FROM other_tbl WHERE id = ?', [10]);
        assert.equal(driver.statementCacheSize, 2);
        const prepCountBeforeUse = srv.preparedLog.length;

        await conn2.query('# switch db\nUSE other_db');
        assert.equal(driver.statementCacheSize, 1, 'USE must flush only conn2 cache and keep conn1 cached');

        // Conn1 stays a cache hit (no re-prepare!)
        await conn1.query('SELECT val FROM items WHERE id = ?', [8]);
        assert.equal(srv.preparedLog.length, prepCountBeforeUse, 'Sibling conn1 must remain cached after conn2 USE');

        // Conn2 re-prepares after its own USE
        await conn2.query('SELECT val FROM other_tbl WHERE id = ?', [11]);
        assert.equal(srv.preparedLog.length, prepCountBeforeUse + 1, 'conn2 must re-prepare after its own USE');
      } finally {
        await driver.releaseConnection(conn1);
        await driver.releaseConnection(conn2);
      }

      // 6. Idle pooled connection is flushed immediately when another connection runs DDL
      assert.ok(driver.statementCacheSize >= 1);
      await driver.query('CREATE TABLE h7_check (id INT)');
      assert.equal(driver.statementCacheSize, 0, 'Idle pooled connections must flush immediately on DDL');
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('[M-8] rejects prototype-pollution keys returned by custom .toJSON() in col.json() serialization', async () => {
    const sqliteDialect = createSqliteDialect();
    const jsonCol = col.json().toConfig();

    // 1. Root object with custom .toJSON() returning own __proto__
    const evilProtoToJson = {
      safe: 1,
      toJSON() {
        return JSON.parse('{"__proto__":{"admin":true}}');
      },
    };
    assert.throws(
      () => serializeColumnValue(jsonCol, evilProtoToJson, sqliteDialect),
      /Forbidden property key: "__proto__"/
    );

    // 2. Nested object with custom .toJSON() returning constructor / prototype
    const evilNestedToJson = {
      wrapper: {
        toJSON() {
          return { constructor: { prototype: { hacked: true } } };
        },
      },
    };
    assert.throws(
      () => serializeColumnValue(jsonCol, evilNestedToJson, sqliteDialect),
      /Forbidden property key: "constructor"/
    );

    const evilPrototypeKeyToJson = {
      items: [
        {
          toJSON() {
            return { prototype: { bad: 1 } };
          },
        },
      ],
    };
    assert.throws(
      () => serializeColumnValue(jsonCol, evilPrototypeKeyToJson, sqliteDialect),
      /Forbidden property key: "prototype"/
    );

    // 3. Date with overridden .toJSON() returning forbidden key
    const evilDate = new Date('2026-06-15T00:00:00.000Z');
    /** @type {any} */ (evilDate).toJSON = () => JSON.parse('{"__proto__":{"pwned":1}}');
    assert.throws(
      () => serializeColumnValue(jsonCol, evilDate, sqliteDialect),
      /Forbidden property key: "__proto__"/
    );

    // 4. Legitimate custom .toJSON() serializes cleanly
    const goodToJson = {
      secretInternal: 'ignored',
      toJSON() {
        return { ok: true, count: 3 };
      },
    };
    assert.equal(serializeColumnValue(jsonCol, goodToJson, sqliteDialect), '{"ok":true,"count":3}');

    // 5. End-to-end Repository.insert() blocks custom .toJSON() pollution before touching SQLite
    const DocEntity = defineEntity({
      name: 'M8JsonDoc',
      table: 'm8_json_docs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        meta: col.json().notNull(),
      },
    });
    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [DocEntity],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const repo = ds.getRepository(DocEntity);
      await assert.rejects(() => repo.insert({ meta: evilProtoToJson }), /Forbidden property key/);
      assert.equal(await repo.count(), 0);
    } finally {
      await ds.destroy();
    }
  });

  it('[M-9] forwards maxCachedStatements / maxPreparedStatements for MySQL in DataSource and matches index.d.ts declarations', async () => {
    const dsTop = new DataSource({ type: 'mysql', maxCachedStatements: 42 });
    const dsZero = new DataSource({ type: 'mysql', maxCachedStatements: 0 });
    const dsPool = new DataSource({ type: 'mysql', pool: { maxCachedStatements: 17 } });
    const dsAlias = new DataSource({ type: 'mysql', maxPreparedStatements: 33 });
    const dsPoolAlias = new DataSource({ type: 'mysql', pool: { maxPreparedStatements: 21 } });
    const dsUrl = new DataSource({ type: 'mysql', url: 'mysql://127.0.0.1:3306/app?maxCachedStatements=19' });

    assert.equal(dsTop.driver.config.maxCachedStatements, 42);
    assert.equal(dsZero.driver.config.maxCachedStatements, 0);
    assert.equal(dsPool.driver.config.maxCachedStatements, 17);
    assert.equal(dsAlias.driver.config.maxCachedStatements, 33);
    assert.equal(dsPoolAlias.driver.config.maxCachedStatements, 21);
    assert.equal(dsUrl.driver.config.maxCachedStatements, 19);

    // Verify packages/orm/index.d.ts parity for MysqlDriver & MysqlDriverOptions
    const dts = fs.readFileSync(new URL('../../packages/orm/index.d.ts', import.meta.url), 'utf8');
    const mysqlOptsMatch = /export interface MysqlDriverOptions \{[\s\S]*?\n\}/.exec(dts);
    assert.ok(mysqlOptsMatch, 'MysqlDriverOptions declaration must exist');
    assert.match(mysqlOptsMatch[0], /maxCachedStatements\?: number;/);
    assert.match(mysqlOptsMatch[0], /maxPreparedStatements\?: number;/);

    const mysqlDriverMatch = /export declare class MysqlDriver implements DatabaseDriver \{[\s\S]*?\n\}/.exec(dts);
    assert.ok(mysqlDriverMatch, 'MysqlDriver declaration must exist');
    assert.match(mysqlDriverMatch[0], /readonly statementCacheSize: number;/);
    assert.match(mysqlDriverMatch[0], /clearStatementCache\(\): void;/);
  });

  it('[L-2] serializes and hydrates cross-realm Date and Uint8Array/ArrayBufferView values accurately', async () => {
    const realmDate = vm.runInNewContext('new Date("2026-06-15T12:34:56.789Z")');
    const realmInvalidDate = vm.runInNewContext('new Date("not-a-date")');
    const realmBytes = vm.runInNewContext('new Uint8Array([0xde, 0xad, 0xbe, 0xef])');
    const realmSlice = vm.runInNewContext('new Uint8Array([0x00, 0x01, 0x02, 0x03, 0xff]).subarray(1, 4)');

    assert.equal(realmDate instanceof Date, false, 'Precondition: cross-realm Date fails instanceof');
    assert.equal(realmBytes instanceof Uint8Array, false, 'Precondition: cross-realm Uint8Array fails instanceof');

    // utils.js helpers
    assert.equal(toIsoTimestamp(realmDate), '2026-06-15T12:34:56.789Z');
    const parsed = fromIsoTimestamp(realmDate);
    assert.ok(parsed instanceof Date);
    assert.equal(parsed.toISOString(), '2026-06-15T12:34:56.789Z');
    assert.equal(fromIsoTimestamp(realmInvalidDate), null);

    assert.equal(serializePkPart(realmDate), 'date:2026-06-15T12:34:56.789Z');
    assert.equal(serializePkPart(realmBytes), 'bin:deadbeef');
    assert.equal(serializePkPart(realmSlice), 'bin:010203');

    // entity.js serializeColumnValue / hydrateColumnValue across SQLite & MySQL dialects
    const sqliteDialect = createSqliteDialect();
    const mysqlDialect = createMysqlDialect();
    const tsCol = col.timestamp().toConfig();
    const blobCol = col.blob().toConfig();

    assert.equal(serializeColumnValue(tsCol, realmDate, sqliteDialect), '2026-06-15T12:34:56.789Z');
    const myDt = serializeColumnValue(tsCol, realmDate, mysqlDialect);
    assert.ok(myDt instanceof Date);
    assert.equal(myDt.toISOString(), '2026-06-15T12:34:56.789Z');

    const serBlob = serializeColumnValue(blobCol, realmBytes, sqliteDialect);
    assert.ok(Buffer.isBuffer(serBlob));
    assert.deepEqual(Array.from(serBlob), [0xde, 0xad, 0xbe, 0xef]);

    const serSlice = serializeColumnValue(blobCol, realmSlice, sqliteDialect);
    assert.ok(Buffer.isBuffer(serSlice));
    assert.deepEqual(Array.from(serSlice), [0x01, 0x02, 0x03]);

    const hydBlob = hydrateColumnValue(blobCol, realmBytes);
    assert.ok(Buffer.isBuffer(hydBlob));
    assert.deepEqual(Array.from(hydBlob), [0xde, 0xad, 0xbe, 0xef]);
    // Ensure hydrated Buffer is an independent copy
    realmBytes[0] = 0x00;
    assert.equal(hydBlob[0], 0xde);

    // End-to-end SQLite round-trip with cross-realm Date + cross-realm Uint8Array
    const BinEvent = defineEntity({
      name: 'L2BinEvent',
      table: 'l2_bin_events',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        occurredAt: col.timestamp().notNull(),
        payload: col.blob().notNull(),
      },
    });
    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [BinEvent],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const repo = ds.getRepository(BinEvent);
      const freshRealmBytes = vm.runInNewContext('new Uint8Array([0xca, 0xfe, 0xba, 0xbe])');
      const created = await repo.insert({ occurredAt: realmDate, payload: freshRealmBytes });
      const fetched = await repo.findOneBy({ id: created.id });
      assert.ok(fetched);
      assert.ok(fetched.occurredAt instanceof Date);
      assert.equal(fetched.occurredAt.toISOString(), '2026-06-15T12:34:56.789Z');
      assert.ok(Buffer.isBuffer(fetched.payload));
      assert.deepEqual(Array.from(fetched.payload), [0xca, 0xfe, 0xba, 0xbe]);
    } finally {
      await ds.destroy();
    }
  });

  it('[H-3] MySQL upsert() returns null without fabricating unpersisted entities or firing afterInsert on PK/secondary-UNIQUE collisions', async () => {
    const MyItem = defineEntity({
      name: 'H3MyItem',
      table: 'h3_my_items',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        code: col.varchar(32).notNull().unique(),
        email: col.varchar(64).notNull().unique(),
        name: col.varchar(64).notNull(),
      },
    });

    const MyKeyOnly = defineEntity({
      name: 'H3MyKeyOnly',
      table: 'h3_my_key_only',
      columns: {
        id: col.int().primaryKey(),
        code: col.varchar(32).notNull().unique(),
      },
    });

    // 1. Single-row PK collision with updateCols (affectedRows = 2, post-fetch by code returns [])
    {
      const afterInserts = [];
      const ds = new DataSource({
        type: 'custom',
        driver: adaptMysql2Pool({
          async execute(text) {
            if (text.startsWith('SELECT')) {
              // Row id=1 kept code='A' after PK collision; code='B' does not exist
              return [[], []];
            }
            return [{ affectedRows: 2, insertId: 0 }, []];
          },
        }),
        entities: [MyItem],
        subscribers: [{ listenTo: () => MyItem, afterInsert({ entity }) { afterInserts.push(entity); } }],
      });
      const res = await ds.getRepository(MyItem).upsert(
        { id: 1, code: 'B', email: 'b@x.io', name: 'Mutated' },
        ['code']
      );
      assert.equal(res, null, 'Single PK collision with updateCols must return null when post-fetch misses');
      assert.equal(afterInserts.length, 0, 'Must NOT emit afterInsert on single PK collision');
    }

    // 2. Single-row PK collision under CLIENT_FOUND_ROWS (both updateCols non-empty and updateCols empty)
    {
      const afterInserts = [];
      const ds = new DataSource({
        type: 'custom',
        driver: adaptMysql2Pool({
          async execute(text) {
            if (text.startsWith('SELECT')) {
              return [[], []];
            }
            // CLIENT_FOUND_ROWS reports affectedRows = 1 on matched-but-unchanged PK duplicate
            return [{ affectedRows: 1, insertId: 0 }, []];
          },
        }),
        entities: [MyItem, MyKeyOnly],
        subscribers: [
          { listenTo: () => MyItem, afterInsert({ entity }) { afterInserts.push(entity); } },
          { listenTo: () => MyKeyOnly, afterInsert({ entity }) { afterInserts.push(entity); } },
        ],
      });
      const resWithUpdate = await ds.getRepository(MyItem).upsert(
        { id: 1, code: 'B', email: 'b@x.io', name: 'Unchanged' },
        ['code']
      );
      assert.equal(resWithUpdate, null, 'CLIENT_FOUND_ROWS single PK collision (with updateCols) must return null');

      const resNoUpdate = await ds.getRepository(MyKeyOnly).upsert({ id: 1, code: 'B' }, ['code']);
      assert.equal(resNoUpdate, null, 'CLIENT_FOUND_ROWS single PK collision (empty updateCols) must return null');
      assert.equal(afterInserts.length, 0, 'Must NOT emit afterInsert on CLIENT_FOUND_ROWS PK collisions');
    }

    // 3. Batch PK collision NO-OP + valid sibling
    {
      const afterInserts = [];
      const ds = new DataSource({
        type: 'custom',
        driver: adaptMysql2Pool({
          async execute(text, params) {
            if (text.startsWith('SELECT')) {
              // Only valid sibling 'C' exists in DB; PK-colliding 'B' was never persisted under code='B'
              if (params && params.includes('C')) {
                return [[{ id: 2, code: 'C', email: 'c@x.io', name: 'Valid' }], []];
              }
              return [[], []];
            }
            return [{ affectedRows: 2, insertId: 2 }, []];
          },
        }),
        entities: [MyItem],
        subscribers: [{ listenTo: () => MyItem, afterInsert({ entity }) { afterInserts.push(entity.code); } }],
      });
      const res = await ds.getRepository(MyItem).upsert(
        [
          { id: 1, code: 'B', email: 'b@x.io', name: 'Orig' },
          { id: 2, code: 'C', email: 'c@x.io', name: 'Valid' },
        ],
        ['code']
      );
      assert.equal(res.length, 2);
      assert.equal(res[0], null, 'Batch PK-colliding entry must return null');
      assert.equal(res[1]?.id, 2);
      assert.equal(res[1]?.code, 'C');
      assert.deepStrictEqual(afterInserts, ['C'], 'afterInsert must fire ONLY for persisted sibling C');
    }

    // 4. Batch secondary UNIQUE collision (email collides with existing row id=1 whose code is 'A')
    {
      const afterInserts = [];
      const ds = new DataSource({
        type: 'custom',
        driver: adaptMysql2Pool({
          async execute(text, params) {
            if (text.startsWith('SELECT')) {
              if (params && params.includes('C')) {
                return [[{ id: 3, code: 'C', email: 'fresh@x.io', name: 'Fresh' }], []];
              }
              return [[], []];
            }
            // Row 0 updated existing id=1 via UNIQUE(email) (affectedRows=2) + row 1 inserted id=3 (affectedRows=1)
            return [{ affectedRows: 3, insertId: 3 }, []];
          },
        }),
        entities: [MyItem],
        subscribers: [{ listenTo: () => MyItem, afterInsert({ entity }) { afterInserts.push(entity.code); } }],
      });
      const res = await ds.getRepository(MyItem).upsert(
        [
          { code: 'B', email: 'taken@x.io', name: 'CollideEmail' },
          { code: 'C', email: 'fresh@x.io', name: 'Fresh' },
        ],
        ['code']
      );
      assert.equal(res.length, 2);
      assert.equal(res[0], null, 'Batch secondary UNIQUE-colliding entry must return null');
      assert.equal(res[1]?.id, 3);
      assert.equal(res[1]?.code, 'C');
      assert.deepStrictEqual(afterInserts, ['C'], 'afterInsert must fire ONLY for persisted sibling C');
    }

    // 5. Sanity: legitimate single-row insert where post-fetch finds the row AND case where no lookup key exists
    {
      const afterInserts = [];
      const ds = new DataSource({
        type: 'custom',
        driver: adaptMysql2Pool({
          async execute(text) {
            if (text.startsWith('SELECT')) {
              return [[{ id: 7, code: 'OK-1', email: 'ok@x.io', name: 'Inserted' }], []];
            }
            return [{ affectedRows: 1, insertId: 7 }, []];
          },
        }),
        entities: [MyItem],
        subscribers: [{ listenTo: () => MyItem, afterInsert({ entity }) { afterInserts.push(entity.code); } }],
      });
      const ok = await ds.getRepository(MyItem).upsert(
        { code: 'OK-1', email: 'ok@x.io', name: 'Inserted' },
        ['code']
      );
      assert.equal(ok?.id, 7);
      assert.deepStrictEqual(afterInserts, ['OK-1']);
    }
    {
      // Conflict column omitted & no autoIncPk -> no post-fetch lookup is possible, so fallback still works
      const DbGenEntity = defineEntity({
        name: 'H3DbGen',
        table: 'h3_db_gen',
        columns: {
          extKey: col.varchar(32).primaryKey(),
          label: col.varchar(64).notNull(),
          secret: col.varchar(32).nullable().select(false),
        },
      });
      const afterInserts = [];
      const ds = new DataSource({
        type: 'custom',
        driver: adaptMysql2Pool({
          async execute() {
            return [{ affectedRows: 1, insertId: 0 }, []];
          },
        }),
        entities: [DbGenEntity],
        subscribers: [{ listenTo: () => DbGenEntity, afterInsert({ entity }) { afterInserts.push(entity); } }],
      });
      const fallback = await ds.getRepository(DbGenEntity).upsert({ label: 'NoKey', secret: 'shh' }, ['extKey']);
      assert.equal(fallback?.label, 'NoKey');
      assert.equal(fallback?.secret, undefined);
      assert.equal(afterInserts.length, 1);
    }
  });

  it('[M-4] scoped MySQL upsert() supports single-row select(false) PKs and guards explicit PK collisions when updateCols is empty', async () => {
    // 1. Single-row scoped MySQL upsert with select(false) PK succeeds, checks PK, and strips hidden PK
    const HiddenPkOrder = defineEntity({
      name: 'M4HiddenPkOrder',
      table: 'm4_hidden_pk_orders',
      columns: {
        id: col.int().primaryKey().select(false),
        tenantId: col.varchar(32).notNull(),
        sku: col.varchar(40).notNull(),
        name: col.varchar(80).notNull(),
      },
      indexes: () => [index('uq_m4_hidden_pk_tenant_sku', ['tenantId', 'sku'], { unique: true })],
    });

    const sqlLog = [];
    const afterInserts = [];
    const hiddenPkDs = new DataSource({
      type: 'custom',
      driver: adaptMysql2Pool({
        async execute(text, params) {
          sqlLog.push({ text, params });
          if (text.startsWith('SELECT')) {
            // Tenant B owns id=2 for sku='B-2'
            return [[{ id: 2, tenant_id: 'tenant-b', sku: 'B-2', name: 'Updated B2' }], []];
          }
          return [{ affectedRows: 2, insertId: 0 }, []];
        },
      }),
      entities: [HiddenPkOrder],
      subscribers: [
        {
          listenTo: () => HiddenPkOrder,
          afterInsert({ entity }) {
            afterInserts.push({ ...entity });
          },
        },
      ],
      scopes: {
        tenant: {
          appliesTo: (m) => m.hasColumn('tenantId'),
          where: () => ({ tenantId: 'tenant-b' }),
          beforeInsert: (row) => ({ ...row, tenantId: 'tenant-b' }),
        },
      },
    });
    const hiddenRepo = hiddenPkDs.getRepository(HiddenPkOrder);

    // Legitimate single-row upsert matching id=2 MUST succeed and strip hidden id!
    const okSingle = await hiddenRepo.upsert(
      { id: 2, tenantId: 'tenant-b', sku: 'B-2', name: 'Updated B2' },
      ['tenantId', 'sku']
    );
    assert.ok(okSingle, 'Single-row scoped MySQL upsert with select(false) PK must succeed');
    assert.equal(okSingle.sku, 'B-2');
    assert.equal(okSingle.name, 'Updated B2');
    assert.equal(okSingle.id, undefined, 'Hidden select(false) PK must be stripped before return');
    assert.equal('id' in okSingle, false);
    assert.equal(afterInserts.length, 1);
    assert.equal(afterInserts[0].id, undefined, 'Hidden PK must also be stripped before afterInsert');
    const selectCall = sqlLog.find((q) => q.text.startsWith('SELECT'));
    assert.ok(selectCall && selectCall.text.includes('`id`'), 'Post-fetch SELECT must addSelect hidden PK');

    // Cross-tenant PK collision (id=1 owned by tenant-a, fetched tenant-b row has id=2) MUST return null!
    afterInserts.length = 0;
    const collideSingle = await hiddenRepo.upsert(
      { id: 1, tenantId: 'tenant-b', sku: 'B-2', name: 'ATTACK' },
      ['tenantId', 'sku']
    );
    assert.equal(collideSingle, null, 'Single-row scoped MySQL upsert with mismatched hidden PK must return null');
    assert.equal(afterInserts.length, 0);

    // 2. Scoped MySQL upsert with updateCols = [] colliding on another tenant's explicit PK (single & batch)
    const KeyOnlyScoped = defineEntity({
      name: 'M4KeyOnlyScoped',
      table: 'm4_key_only_scoped',
      columns: {
        id: col.int().primaryKey(),
        tenantId: col.varchar(32).notNull(),
        sku: col.varchar(40).notNull(),
      },
      indexes: () => [index('uq_m4_key_only_tenant_sku', ['tenantId', 'sku'], { unique: true })],
    });

    const keyOnlyAfter = [];
    const keyOnlyDs = new DataSource({
      type: 'custom',
      driver: adaptMysql2Pool({
        async execute(text, params) {
          if (text.startsWith('SELECT')) {
            // Tenant B owns id=2 (B-2) and id=3 (B-3); id=1 belongs to Tenant A!
            if (params && params.includes('B-3') && params.includes('B-2')) {
              return [
                [
                  { id: 2, tenant_id: 'tenant-b', sku: 'B-2' },
                  { id: 3, tenant_id: 'tenant-b', sku: 'B-3' },
                ],
                [],
              ];
            }
            if (params && params.includes('B-2')) {
              return [[{ id: 2, tenant_id: 'tenant-b', sku: 'B-2' }], []];
            }
            return [[], []];
          }
          return [{ affectedRows: 1, insertId: 0 }, []];
        },
      }),
      entities: [KeyOnlyScoped],
      subscribers: [{ listenTo: () => KeyOnlyScoped, afterInsert({ entity }) { keyOnlyAfter.push(entity); } }],
      scopes: {
        tenant: {
          appliesTo: (m) => m.hasColumn('tenantId'),
          where: () => ({ tenantId: 'tenant-b' }),
          beforeInsert: (row) => ({ ...row, tenantId: 'tenant-b' }),
        },
      },
    });
    const keyOnlyRepo = keyOnlyDs.getRepository(KeyOnlyScoped);

    // Single-row with updateCols = [] and colliding explicit PK id=1 -> MUST return null!
    const singleNoUpdate = await keyOnlyRepo.upsert(
      { id: 1, tenantId: 'tenant-b', sku: 'B-2' },
      ['tenantId', 'sku']
    );
    assert.equal(singleNoUpdate, null, 'Single-row scoped MySQL DO NOTHING upsert colliding on explicit PK must return null');
    assert.equal(keyOnlyAfter.length, 0);

    // Batch with updateCols = []: entry 0 collides on explicit PK id=1 (-> null), entry 1 matches id=3 (-> returned)
    const batchNoUpdate = await keyOnlyRepo.upsert(
      [
        { id: 1, tenantId: 'tenant-b', sku: 'B-2' },
        { id: 3, tenantId: 'tenant-b', sku: 'B-3' },
      ],
      ['tenantId', 'sku']
    );
    assert.equal(batchNoUpdate.length, 2);
    assert.equal(batchNoUpdate[0], null, 'Batch scoped MySQL DO NOTHING upsert colliding on explicit PK must return null');
    assert.equal(batchNoUpdate[1]?.id, 3);
    assert.equal(batchNoUpdate[1]?.sku, 'B-3');
  });

  it('[M-5] QueryBuilder deduplicates root entities on non-selected to-many joins when .select() omits root PK', async () => {
    const Post = defineEntity({
      name: 'M5Post',
      table: 'm5_posts',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        title: col.varchar(120).notNull(),
      },
      relations: (r) => ({
        comments: r.oneToMany(() => Comment, { inverseSide: 'post' }),
      }),
    });

    const Comment = defineEntity({
      name: 'M5Comment',
      table: 'm5_comments',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        body: col.varchar(200).notNull(),
      },
      relations: (r) => ({
        post: r.manyToOne(() => Post, { foreignKey: 'postId', nullable: false }),
      }),
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [Post, Comment],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const postRepo = ds.getRepository(Post);
      const commentRepo = ds.getRepository(Comment);

      const post = await postRepo.insert({ title: 'Single Root Post' });
      await commentRepo.insert([
        { body: 'Comment 1', postId: post.id },
        { body: 'Comment 2', postId: post.id },
        { body: 'Comment 3', postId: post.id },
      ]);

      // innerJoin without select + .select(['p.title']) omitting root PK must deduplicate to 1 Post and strip id
      const innerRes = await postRepo
        .createQueryBuilder('p')
        .select(['p.title'])
        .innerJoin('p.comments', 'c')
        .getMany();
      assert.equal(innerRes.length, 1, 'Expected 1 deduplicated Post, not 3 duplicated rows');
      assert.equal(innerRes[0].title, 'Single Root Post');
      assert.equal(innerRes[0].id, undefined, 'Internally fetched root PK must be stripped');
      assert.equal('id' in innerRes[0], false);

      // leftJoin without select + .select(['p.title']) also deduplicates cleanly without leaking id
      const leftRes = await postRepo
        .createQueryBuilder('p')
        .select(['p.title'])
        .leftJoin('p.comments', 'c')
        .getMany();
      assert.equal(leftRes.length, 1);
      assert.equal(leftRes[0].title, 'Single Root Post');
      assert.equal('id' in leftRes[0], false);

      // Raw mode must remain untouched (3 raw rows, no internal PK column injected)
      const rawRes = await postRepo
        .createQueryBuilder('p')
        .select(['p.title'])
        .innerJoin('p.comments', 'c')
        .getRawMany();
      assert.equal(rawRes.length, 3);
      assert.deepStrictEqual(Object.keys(rawRes[0]), ['title']);
    } finally {
      await ds.destroy();
    }
  });

  it('[L-2] parsePostgresConnectionString() strips IPv6 brackets from ?host=[::1] query parameter', () => {
    const qIpv6 = parsePostgresConnectionString('postgresql://alice:secret@/mydb?host=[::1]');
    assert.equal(qIpv6.host, '::1');
    assert.equal(qIpv6.database, 'mydb');
    assert.equal(qIpv6.user, 'alice');

    const qIpv6Encoded = parsePostgresConnectionString(
      'postgres://alice:secret@/mydb?host=%5B2001:db8::1%5D&port=5433'
    );
    assert.equal(qIpv6Encoded.host, '2001:db8::1');
    assert.equal(qIpv6Encoded.port, 5433);

    // Authority IPv6 & Unix socket paths continue to work identically
    const authIpv6 = parsePostgresConnectionString('postgresql://alice:secret@[::1]:5434/mydb');
    assert.equal(authIpv6.host, '::1');
    assert.equal(authIpv6.port, 5434);

    const sock = parsePostgresConnectionString('postgresql://alice:secret@/mydb?host=/var/run/postgresql');
    assert.equal(sock.host, undefined);
    assert.equal(sock.socketPath, '/var/run/postgresql/.s.PGSQL.5432');
  });

  it('[L-3] adaptMysql2Pool() normalizes sparse-array holes to null without mutating caller array', async () => {
    /** @type {unknown[][]} */
    const receivedParams = [];
    const driver = adaptMysql2Pool({
      async execute(_sql, params) {
        receivedParams.push(params);
        return [[{ ok: 1 }], []];
      },
    });

    /** @type {unknown[]} */
    const sparse = [];
    sparse[0] = 'first';
    sparse[2] = 'third';
    assert.equal(sparse.length, 3);
    assert.equal(1 in sparse, false, 'Precondition: index 1 is a sparse hole');

    await driver.query('SELECT ?, ?, ?', sparse);
    await driver.execute('INSERT INTO t VALUES (?, ?, ?)', sparse);

    assert.equal(receivedParams.length, 2);
    for (const bound of receivedParams) {
      assert.equal(bound.length, 3);
      assert.equal(1 in bound, true, 'Hole at index 1 must be materialized as an own null element');
      assert.deepStrictEqual(bound, ['first', null, 'third']);
    }
    assert.equal(1 in sparse, false, 'Caller sparse array must not be mutated');
  });

  it('[L-4] forwards maxCachedStatements / maxPreparedStatements consistently across SQLite, MySQL, Postgres & .d.ts', () => {
    // SQLite forwards maxPreparedStatements alias and preserves explicit 0
    const sqAlias = new DataSource({ type: 'sqlite', database: ':memory:', maxPreparedStatements: 45 });
    const sqPref = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      maxCachedStatements: 12,
      maxPreparedStatements: 45,
    });
    const sqZero = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      maxCachedStatements: 0,
      maxPreparedStatements: 45,
    });
    const sqDirect = createSqliteDriver({ database: ':memory:', maxPreparedStatements: 30 });
    assert.equal(sqAlias.driver.options.maxCachedStatements, 45);
    assert.equal(sqPref.driver.options.maxCachedStatements, 12);
    assert.equal(sqZero.driver.options.maxCachedStatements, 0);
    assert.equal(sqDirect.options.maxCachedStatements, 30);

    // MySQL single coalesced precedence: pool.maxCachedStatements > pool.maxPreparedStatements > maxCachedStatements > maxPreparedStatements
    const myPoolPrepOverTopCached = new DataSource({
      type: 'mysql',
      maxCachedStatements: 100,
      pool: { maxPreparedStatements: 20 },
    });
    const myPoolCachedOverPoolPrep = new DataSource({
      type: 'mysql',
      maxCachedStatements: 100,
      pool: { maxCachedStatements: 15, maxPreparedStatements: 20 },
    });
    const myPoolPrepZero = new DataSource({
      type: 'mysql',
      maxCachedStatements: 100,
      pool: { maxPreparedStatements: 0 },
    });
    assert.equal(myPoolPrepOverTopCached.driver.config.maxCachedStatements, 20);
    assert.equal(myPoolCachedOverPoolPrep.driver.config.maxCachedStatements, 15);
    assert.equal(myPoolPrepZero.driver.config.maxCachedStatements, 0);

    // Postgres does not forward unused maxCachedStatements / maxPreparedStatements
    const pgDs = new DataSource({
      type: 'postgres',
      maxCachedStatements: 10,
      maxPreparedStatements: 20,
      pool: { maxCachedStatements: 5 },
    });
    assert.equal('maxCachedStatements' in pgDs.driver.config, false);

    // Verify packages/orm/index.d.ts parity
    const dts = fs.readFileSync(new URL('../../packages/orm/index.d.ts', import.meta.url), 'utf8');
    const sqliteOptsMatch = /export interface SqliteDriverOptions \{[\s\S]*?\n\}/.exec(dts);
    assert.ok(sqliteOptsMatch);
    assert.match(sqliteOptsMatch[0], /maxCachedStatements\?: number;/);
    assert.match(sqliteOptsMatch[0], /maxPreparedStatements\?: number;/);

    const pgOptsMatch = /export interface PostgresDriverOptions \{[\s\S]*?\n\}/.exec(dts);
    assert.ok(pgOptsMatch);
    assert.doesNotMatch(pgOptsMatch[0], /maxCachedStatements|maxPreparedStatements/);
  });

  it('[L-6] freezes cached MySQL MysqlFieldInfo objects so caller mutations cannot corrupt subsequent prepared executes', async () => {
    /** @type {Set<net.Socket>} */
    const openSockets = new Set();
    let execCount = 0;
    const password = 'secret';

    const server = net.createServer((sock) => {
      openSockets.add(sock);
      const scramble = crypto.randomBytes(20);
      let authed = false;
      let recvBuf = Buffer.alloc(0);

      /** @param {Buffer} payload @param {number} seq */
      const sendPkt = (payload, seq) => {
        if (sock.destroyed) return (seq + 1) & 0xff;
        const { buf, nextSeq } = mysqlFrame(payload, seq);
        sock.write(buf);
        return nextSeq;
      };

      const caps =
        CLIENT_PROTOCOL_41 |
        CLIENT_TRANSACTIONS |
        CLIENT_SECURE_CONNECTION |
        CLIENT_PLUGIN_AUTH |
        CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA |
        CLIENT_DEPRECATE_EOF;
      const hs = Buffer.concat([
        Buffer.from([10]),
        Buffer.from('8.0.36-nulweld-l6-mock\0', 'ascii'),
        Buffer.from([1, 0, 0, 0]),
        scramble.subarray(0, 8),
        Buffer.from([0x00]),
        Buffer.from([caps & 0xff, (caps >>> 8) & 0xff]),
        Buffer.from([45]),
        Buffer.from([SERVER_STATUS_AUTOCOMMIT & 0xff, (SERVER_STATUS_AUTOCOMMIT >>> 8) & 0xff]),
        Buffer.from([(caps >>> 16) & 0xff, (caps >>> 24) & 0xff]),
        Buffer.from([21]),
        Buffer.alloc(10),
        scramble.subarray(8, 20),
        Buffer.from([0x00]),
        Buffer.from('mysql_native_password\0', 'ascii'),
      ]);
      sendPkt(hs, 0);

      sock.on('data', (chunk) => {
        recvBuf = Buffer.concat([recvBuf, chunk]);
        while (recvBuf.length >= 4) {
          const len = recvBuf[0] | (recvBuf[1] << 8) | (recvBuf[2] << 16);
          const seq = recvBuf[3];
          if (recvBuf.length < 4 + len) break;
          const payload = recvBuf.subarray(4, 4 + len);
          recvBuf = recvBuf.subarray(4 + len);
          const nextSeq = (seq + 1) & 0xff;

          if (!authed) {
            let pos = 32;
            pos = payload.indexOf(0, pos) + 1;
            const aLen = payload[pos++];
            const authData = payload.subarray(pos, pos + aLen);
            const expected = computeMysqlNativeAuth(password, scramble);
            if (authData.length === expected.length && crypto.timingSafeEqual(authData, expected)) {
              authed = true;
              sendPkt(okPacket(), nextSeq);
            } else {
              sock.end();
            }
            continue;
          }

          const cmd = payload[0];
          if (cmd === 0x01) {
            sock.end();
            return;
          }
          if (cmd === 0x16 /* COM_STMT_PREPARE */) {
            const prepOk = Buffer.alloc(12);
            prepOk[0] = 0x00;
            prepOk.writeUInt32LE(1, 1);
            prepOk.writeUInt16LE(2, 5); // 2 columns
            prepOk.writeUInt16LE(1, 7); // 1 param
            let s = sendPkt(prepOk, nextSeq);
            s = sendPkt(colDefPacket('?', 0xfd), s);
            s = sendPkt(colDefPacket('col_a', 0x03), s);
            sendPkt(colDefPacket('col_b', 0x03), s);
            continue;
          }
          if (cmd === 0x17 /* COM_STMT_EXECUTE */) {
            execCount += 1;
            // On exec #3, change col 2 metadata to exercise partial-mismatch cache refresh path
            const col2Name = execCount >= 3 ? 'col_b_v2' : 'col_b';
            let s = sendPkt(lenencInt(2), nextSeq);
            s = sendPkt(colDefPacket('col_a', 0x03), s);
            s = sendPkt(colDefPacket(col2Name, 0x03), s);
            const rowBuf = Buffer.alloc(10);
            rowBuf[0] = 0x00;
            rowBuf[1] = 0x00;
            rowBuf.writeInt32LE(11, 2);
            rowBuf.writeInt32LE(22, 6);
            s = sendPkt(rowBuf, s);
            sendPkt(okPacket(0, 0, SERVER_STATUS_AUTOCOMMIT, 0xfe), s);
            continue;
          }
          if (cmd === 0x19) continue;
          sendPkt(okPacket(), nextSeq);
        }
      });
      sock.on('close', () => openSockets.delete(sock));
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = /** @type {net.AddressInfo} */ (server.address()).port;
    const driver = createMysqlDriver({
      host: '127.0.0.1',
      port,
      user: 'root',
      password,
      database: 'testdb',
      max: 1,
      maxCachedStatements: 8,
    });

    try {
      await driver.connect();

      // Exec #1: populates cachedStmt.fields
      const r1 = await driver.query('SELECT col_a, col_b FROM t WHERE id = ?', [1]);
      assert.equal(r1.fields?.length, 2);
      assert.equal(Object.isFrozen(r1.fields[0]), true, 'Cached field 0 must be frozen');
      assert.equal(Object.isFrozen(r1.fields[1]), true, 'Cached field 1 must be frozen');
      assert.throws(() => {
        /** @type {any} */ (r1.fields[0]).name = 'corrupted';
      }, TypeError);
      // Mutating the returned wrapper array must NOT affect cachedStmt.fields
      r1.fields.push(/** @type {any} */ ({ name: 'injected' }));

      // Exec #2: cache hit reuses frozen MysqlFieldInfo intact
      const r2 = await driver.query('SELECT col_a, col_b FROM t WHERE id = ?', [2]);
      assert.equal(r2.fields?.length, 2);
      assert.equal(r2.fields[0].name, 'col_a');
      assert.equal(r2.fields[1].name, 'col_b');
      assert.equal(Object.isFrozen(r2.fields[0]), true);
      assert.equal(Object.isFrozen(r2.fields[1]), true);
      assert.deepStrictEqual(r2.rows, [{ col_a: 11, col_b: 22 }]);

      // Exec #3: partial coldef mismatch refreshes cachedStmt.fields and freezes the new field too
      const r3 = await driver.query('SELECT col_a, col_b FROM t WHERE id = ?', [3]);
      assert.equal(r3.fields?.length, 2);
      assert.equal(r3.fields[0].name, 'col_a');
      assert.equal(r3.fields[1].name, 'col_b_v2');
      assert.equal(Object.isFrozen(r3.fields[0]), true);
      assert.equal(Object.isFrozen(r3.fields[1]), true, 'Refreshed cached field 1 must also be frozen');
      assert.deepStrictEqual(r3.rows, [{ col_a: 11, col_b_v2: 22 }]);
    } finally {
      await driver.close();
      for (const s of openSockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
