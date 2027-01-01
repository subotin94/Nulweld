// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import vm from 'node:vm';
import fs from 'node:fs';
import { Buffer } from 'node:buffer';

import { DataSource } from '../../packages/orm/index.js';

import {
  MysqlDriver,
  createMysqlDriver,
  MysqlError,
  parseMysqlConnectionString,
} from '../../packages/orm/drivers/mysql-driver.js';
import {
  PostgresDriver,
  createPostgresDriver,
  PostgresError,
  parsePostgresConnectionString,
  decodePgValue,
} from '../../packages/orm/drivers/postgres-driver.js';
import { createSqliteDriver } from '../../packages/orm/drivers/sqlite-driver.js';
import { adaptMysql2Pool } from '../../packages/orm/drivers/adapters.js';
import { createMysqlDialect } from '../../packages/orm/dialects/mysql-dialect.js';
import { createPostgresDialect } from '../../packages/orm/dialects/postgres-dialect.js';
import { createSqliteDialect } from '../../packages/orm/dialects/sqlite-dialect.js';

// ===========================================================================
// Minimal Local Mock Servers for Wire Protocol Regression Tests
// ===========================================================================

const MYSQL_CAPS =
  0x00000001 | // CLIENT_LONG_PASSWORD
  0x00000002 | // CLIENT_FOUND_ROWS
  0x00000004 | // CLIENT_LONG_FLAG
  0x00000200 | // CLIENT_PROTOCOL_41
  0x00002000 | // CLIENT_TRANSACTIONS
  0x00008000 | // CLIENT_SECURE_CONNECTION
  0x00080000 | // CLIENT_PLUGIN_AUTH
  0x00200000 | // CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA
  0x01000000;  // CLIENT_DEPRECATE_EOF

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
  return Buffer.concat([hdr, payload]);
}

/** @param {number} [affected] @param {number} [insertId] @param {number} [status] @param {number} [header] */
function mysqlOk(affected = 0, insertId = 0, status = SERVER_STATUS_AUTOCOMMIT, header = 0x00) {
  const tail = Buffer.alloc(4);
  tail.writeUInt16LE(status, 0);
  return Buffer.concat([Buffer.from([header]), lenencInt(affected), lenencInt(insertId), tail]);
}

/** @param {number} errno @param {string} sqlState @param {string} msg */
function mysqlErr(errno, sqlState, msg) {
  const hdr = Buffer.allocUnsafe(3);
  hdr[0] = 0xff;
  hdr.writeUInt16LE(errno, 1);
  return Buffer.concat([hdr, Buffer.from('#' + sqlState, 'ascii'), Buffer.from(msg, 'utf8')]);
}

/** @param {{ name: string, type: number, charset?: number, flags?: number }} col */
function mysqlColDef(col) {
  const fixed = Buffer.alloc(12);
  fixed.writeUInt16LE(col.charset ?? 45, 0);
  fixed.writeUInt32LE(255, 2);
  fixed[6] = col.type;
  fixed.writeUInt16LE(col.flags ?? 0, 7);
  return Buffer.concat([
    lenencStr('def'),
    lenencStr('db'),
    lenencStr('t'),
    lenencStr('t'),
    lenencStr(col.name),
    lenencStr(col.name),
    Buffer.from([0x0c]),
    fixed,
  ]);
}

function mysqlHandshakePacket() {
  const scramble1 = Buffer.from('12345678', 'ascii');
  const scramble2 = Buffer.from('abcdefghijkl', 'ascii');
  const capLow = Buffer.allocUnsafe(2);
  capLow.writeUInt16LE(MYSQL_CAPS & 0xffff, 0);
  const capHigh = Buffer.allocUnsafe(2);
  capHigh.writeUInt16LE((MYSQL_CAPS >>> 16) & 0xffff, 0);
  const status = Buffer.allocUnsafe(2);
  status.writeUInt16LE(SERVER_STATUS_AUTOCOMMIT, 0);
  const connId = Buffer.allocUnsafe(4);
  connId.writeUInt32LE(1, 0);
  return Buffer.concat([
    Buffer.from([10]),
    Buffer.from('8.0.36-nulweld-mock\0', 'utf8'),
    connId,
    scramble1,
    Buffer.from([0x00]),
    capLow,
    Buffer.from([45]),
    status,
    capHigh,
    Buffer.from([21]),
    Buffer.alloc(10),
    scramble2,
    Buffer.from([0x00]),
    Buffer.from('mysql_native_password\0', 'utf8'),
  ]);
}

/**
 * Start a lightweight programmable MySQL wire mock server.
 * @param {{
 *   onQuery?: (ctx: { sql: string, sock: net.Socket, send: (p: Buffer, seq: number) => void, seq: number, connIndex: number }) => void,
 *   onStmtPrepare?: (ctx: { sql: string, sock: net.Socket, send: (p: Buffer, seq: number) => void, seq: number, stmts: Map<number, string>, allocStmtId: () => number }) => void,
 *   onStmtExecute?: (ctx: { stmtId: number, payload: Buffer, sock: net.Socket, send: (p: Buffer, seq: number) => void, seq: number, stmts: Map<number, string> }) => void,
 *   onStmtClose?: (stmtId: number) => void,
 * }} handlers
 */
async function startMockMysql(handlers) {
  /** @type {Set<net.Socket>} */
  const sockets = new Set();
  let connCounter = 0;
  let nextStmtId = 1;
  /** @type {Map<number, string>} */
  const stmts = new Map();
  /** @type {number[]} */
  const closedStmts = [];

  const server = net.createServer((sock) => {
    sockets.add(sock);
    const connIndex = ++connCounter;
    let authed = false;
    let buf = Buffer.alloc(0);

    /** @param {Buffer} p @param {number} seq */
    const send = (p, seq) => {
      if (!sock.destroyed) sock.write(mysqlFrame(p, seq));
    };

    send(mysqlHandshakePacket(), 0);

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf[0] | (buf[1] << 8) | (buf[2] << 16);
        const seq = buf[3];
        if (buf.length < 4 + len) break;
        const payload = buf.subarray(4, 4 + len);
        buf = buf.subarray(4 + len);

        if (!authed) {
          authed = true;
          send(mysqlOk(0, 0), (seq + 1) & 0xff);
          continue;
        }
        const cmd = payload[0];
        const nextSeq = (seq + 1) & 0xff;
        if (cmd === 0x01 /* COM_QUIT */) {
          sock.end();
          continue;
        }
        if (cmd === 0x0e /* COM_PING */) {
          send(mysqlOk(0, 0), nextSeq);
          continue;
        }
        if (cmd === 0x03 /* COM_QUERY */) {
          const sql = payload.subarray(1).toString('utf8');
          if (handlers.onQuery) {
            handlers.onQuery({ sql, sock, send, seq: nextSeq, connIndex });
          } else {
            send(mysqlOk(0, 0), nextSeq);
          }
          continue;
        }
        if (cmd === 0x16 /* COM_STMT_PREPARE */) {
          const sql = payload.subarray(1).toString('utf8');
          if (handlers.onStmtPrepare) {
            handlers.onStmtPrepare({
              sql,
              sock,
              send,
              seq: nextSeq,
              stmts,
              allocStmtId: () => nextStmtId++,
            });
          } else {
            const id = nextStmtId++;
            stmts.set(id, sql);
            const paramCount = (sql.match(/\?/g) || []).length;
            const ok = Buffer.alloc(12);
            ok[0] = 0x00;
            ok.writeUInt32LE(id, 1);
            ok.writeUInt16LE(1, 5); // num_columns
            ok.writeUInt16LE(paramCount, 7); // num_params
            let s = nextSeq;
            send(ok, s++);
            for (let i = 0; i < paramCount; i++) send(mysqlColDef({ name: '?', type: 0xfd }), s++);
            send(mysqlColDef({ name: 'v', type: 0xfd }), s++);
          }
          continue;
        }
        if (cmd === 0x17 /* COM_STMT_EXECUTE */) {
          const stmtId = payload.readUInt32LE(1);
          if (handlers.onStmtExecute) {
            handlers.onStmtExecute({ stmtId, payload, sock, send, seq: nextSeq, stmts });
          } else {
            send(mysqlOk(0, 0), nextSeq);
          }
          continue;
        }
        if (cmd === 0x19 /* COM_STMT_CLOSE */) {
          const stmtId = payload.readUInt32LE(1);
          closedStmts.push(stmtId);
          stmts.delete(stmtId);
          handlers.onStmtClose?.(stmtId);
        }
      }
    });

    sock.on('close', () => sockets.delete(sock));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {net.AddressInfo} */ (server.address());

  return {
    host: '127.0.0.1',
    port: addr.port,
    sockets,
    stmts,
    closedStmts,
    get connectionCount() {
      return connCounter;
    },
    resetBackendStatements() {
      stmts.clear();
      nextStmtId = 1;
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    },
  };
}

// ---------------------------------------------------------------------------
// Minimal Local Mock Server for PostgreSQL v3.0 Wire Protocol
// ---------------------------------------------------------------------------

/** @param {number} typeByte @param {Buffer[]} chunks */
function pgFrame(typeByte, chunks) {
  const body = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
  const out = Buffer.allocUnsafe(5 + body.length);
  out[0] = typeByte;
  out.writeInt32BE(4 + body.length, 1);
  body.copy(out, 5);
  return out;
}

/** @param {string} s */
function cstr(s) {
  return Buffer.concat([Buffer.from(s, 'utf8'), Buffer.from([0])]);
}

/** @param {number} n */
function i32(n) {
  const b = Buffer.allocUnsafe(4);
  b.writeInt32BE(n, 0);
  return b;
}

/** @param {number} n */
function i16(n) {
  const b = Buffer.allocUnsafe(2);
  b.writeInt16BE(n, 0);
  return b;
}

/** @param {Array<{ name: string, oid: number, format?: number }>} cols */
function pgRowDesc(cols) {
  const parts = [i16(cols.length)];
  for (let i = 0; i < cols.length; i++) {
    const c = cols[i];
    parts.push(cstr(c.name), i32(0), i16(i + 1), i32(c.oid), i16(-1), i32(-1), i16(c.format ?? 0));
  }
  return pgFrame(0x54 /* 'T' */, parts);
}

/** @param {Array<string | Buffer | null>} vals */
function pgDataRow(vals) {
  const parts = [i16(vals.length)];
  for (const v of vals) {
    if (v === null) {
      parts.push(i32(-1));
    } else {
      const b = Buffer.isBuffer(v) ? v : Buffer.from(v, 'utf8');
      parts.push(i32(b.length), b);
    }
  }
  return pgFrame(0x44 /* 'D' */, parts);
}

function pgReady(status = 'I') {
  return pgFrame(0x5a /* 'Z' */, [Buffer.from(status, 'ascii')]);
}

function pgCmdComplete(tag) {
  return pgFrame(0x43 /* 'C' */, [cstr(tag)]);
}

/**
 * Start a lightweight programmable PostgreSQL v3.0 wire mock server.
 * @param {(ctx: { sql: string, params: Array<Buffer | null>, sock: net.Socket, connIndex: number }) => void} onQuery
 */
async function startMockPostgres(onQuery) {
  /** @type {Set<net.Socket>} */
  const sockets = new Set();
  let connCounter = 0;

  const server = net.createServer((sock) => {
    sockets.add(sock);
    const connIndex = ++connCounter;
    let started = false;
    let buf = Buffer.alloc(0);
    let pendingSql = '';
    /** @type {Array<Buffer | null>} */
    let pendingParams = [];

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length > 0) {
        if (!started) {
          if (buf.length < 4) break;
          const len = buf.readInt32BE(0);
          if (buf.length < len) break;
          buf = buf.subarray(len);
          started = true;
          sock.write(
            Buffer.concat([
              pgFrame(0x52, [i32(0)]), // AuthenticationOk
              pgFrame(0x4b, [i32(100 + connIndex), i32(999)]), // BackendKeyData
              pgReady('I'),
            ])
          );
          continue;
        }
        if (buf.length < 5) break;
        const type = buf[0];
        const len = buf.readInt32BE(1);
        if (buf.length < 1 + len) break;
        const payload = buf.subarray(5, 1 + len);
        buf = buf.subarray(1 + len);

        if (type === 0x58 /* 'X' Terminate */) {
          sock.end();
          continue;
        }
        if (type === 0x51 /* 'Q' Simple Query */) {
          const nul = payload.indexOf(0);
          const sql = payload.subarray(0, nul === -1 ? payload.length : nul).toString('utf8');
          onQuery({ sql, params: [], sock, connIndex });
          continue;
        }
        if (type === 0x50 /* 'P' Parse */) {
          const sEnd = payload.indexOf(0, 0);
          const qEnd = payload.indexOf(0, sEnd + 1);
          pendingSql = payload.subarray(sEnd + 1, qEnd).toString('utf8');
          continue;
        }
        if (type === 0x42 /* 'B' Bind */) {
          let pos = payload.indexOf(0, 0) + 1; // portal
          pos = payload.indexOf(0, pos) + 1; // stmt
          const fmtCount = payload.readInt16BE(pos);
          pos += 2 + fmtCount * 2;
          const paramCount = payload.readInt16BE(pos);
          pos += 2;
          pendingParams = [];
          for (let i = 0; i < paramCount; i++) {
            const pLen = payload.readInt32BE(pos);
            pos += 4;
            if (pLen === -1) {
              pendingParams.push(null);
            } else {
              pendingParams.push(Buffer.from(payload.subarray(pos, pos + pLen)));
              pos += pLen;
            }
          }
          continue;
        }
        if (type === 0x53 /* 'S' Sync */) {
          onQuery({ sql: pendingSql, params: pendingParams, sock, connIndex });
          pendingSql = '';
          pendingParams = [];
        }
      }
    });

    sock.on('close', () => sockets.delete(sock));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {net.AddressInfo} */ (server.address());

  return {
    host: '127.0.0.1',
    port: addr.port,
    sockets,
    get connectionCount() {
      return connCounter;
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    },
  };
}

// ===========================================================================
// 1. MySQL Wire Driver & Dialect Regression Tests (sidorares/node-mysql2)
// ===========================================================================

describe('Upstream GitHub Driver Issues — MySQL (sidorares/node-mysql2)', () => {
  it('sidorares/node-mysql2#3726 & #805: flushes all cached prepared handles on ER_UNKNOWN_STMT_HANDLER (1243) so swapped backend IDs cannot collide and execute the wrong query', async () => {
    /** @type {string[]} */
    const executedSqls = [];
    let forceFirst1615 = false;

    const srv = await startMockMysql({
      onStmtExecute({ stmtId, send, seq, stmts }) {
        const sql = stmts.get(stmtId);
        if (!sql) {
          send(mysqlErr(1243, 'HY000', `Unknown prepared statement handler (${stmtId}) given to mysqld_stmt_execute`), seq);
          return;
        }
        if (forceFirst1615) {
          forceFirst1615 = false;
          send(mysqlErr(1615, 'HY000', 'Prepared statement needs to be re-prepared'), seq);
          return;
        }
        executedSqls.push(sql);
        const label = sql.includes('users') ? 'from_users' : sql.includes('orders') ? 'from_orders' : 'from_other';
        let s = seq;
        send(lenencInt(1), s++);
        send(mysqlColDef({ name: 'src', type: 0xfd, charset: 45 }), s++);
        // Binary row: 0x00 header + 1-byte NULL bitmap (0x00) + lenenc string
        send(Buffer.concat([Buffer.from([0x00, 0x00]), lenencStr(label)]), s++);
        send(mysqlOk(0, 0, SERVER_STATUS_AUTOCOMMIT, 0xfe), s++);
      },
    });

    const driver = createMysqlDriver({
      host: srv.host,
      port: srv.port,
      user: 'root',
      password: 'pw',
      max: 1,
      maxCachedStatements: 16,
    });

    try {
      // Cache two distinct prepared statements: users => stmtId 1, orders => stmtId 2
      const r1 = await driver.query('SELECT name FROM users WHERE id = ?', [1]);
      assert.equal(r1.rows[0].src, 'from_users');
      const r2 = await driver.query('SELECT total FROM orders WHERE id = ?', [2]);
      assert.equal(r2.rows[0].src, 'from_orders');
      assert.equal(driver.statementCacheSize, 2);

      // Simulate Aurora ZDP / ProxySQL backend session swap: server resets prepared map and stmtId counter to 1!
      srv.resetBackendStatements();

      // Execute orders (client cached as stmtId 2) -> gets 1243 -> must clear ALL cached handles
      // and re-prepare orders (new server assigns stmtId = 1 to orders!)
      const r3 = await driver.query('SELECT total FROM orders WHERE id = ?', [3]);
      assert.equal(r3.rows[0].src, 'from_orders');

      // Now execute users! Previously, stale cached stmtId=1 for users would have silently
      // executed orders (returning 'from_orders')! With our fix, users re-prepares cleanly.
      const r4 = await driver.query('SELECT name FROM users WHERE id = ?', [4]);
      assert.equal(r4.rows[0].src, 'from_users');

      // Also verify ER_NEED_REPREPARE (1615) on initial prepare->execute retries once transparently
      forceFirst1615 = true;
      const r5 = await driver.query('SELECT val FROM fresh_table WHERE id = ?', [5]);
      assert.equal(r5.rows[0].src, 'from_other');

      // Verify ER_UNKNOWN_STMT_HANDLER (1243) on the sole cached entry resets _lastStmtKey
      driver.clearStatementCache();
      await driver.ping();
      await driver.query('SELECT name FROM users WHERE id = ?', [6]);
      assert.equal(driver.statementCacheSize, 1);
      srv.resetBackendStatements();
      const r6 = await driver.query('SELECT name FROM users WHERE id = ?', [7]);
      assert.equal(r6.rows[0].src, 'from_users');
      assert.equal(driver.statementCacheSize, 1);
    } finally {
      await driver.close();
      await srv.close();
    }

    // Verify cache-miss ER_NEED_REPREPARE (1615) with maxCachedStatements: 0 (!canCache) does NOT double-close
    let failFirst1615Uncached = true;
    const srvNoCache = await startMockMysql({
      onStmtExecute({ stmtId, send, seq, stmts }) {
        if (failFirst1615Uncached) {
          failFirst1615Uncached = false;
          send(mysqlErr(1615, 'HY000', 'Prepared statement needs to be re-prepared'), seq);
          return;
        }
        assert.ok(stmts.has(stmtId));
        send(mysqlOk(1, 0), seq);
      },
    });
    const drvNoCache = createMysqlDriver({
      host: srvNoCache.host,
      port: srvNoCache.port,
      user: 'root',
      password: 'pw',
      max: 1,
      maxCachedStatements: 0,
    });
    try {
      const res = await drvNoCache.execute('UPDATE t SET x = ?', [1]);
      assert.equal(res.rowCount, 1);
      await drvNoCache.ping(); // flush wire
      const closedStmt1 = srvNoCache.closedStmts.filter((id) => id === 1);
      const closedStmt2 = srvNoCache.closedStmts.filter((id) => id === 2);
      assert.equal(closedStmt1.length, 1, 'Failed uncached stmtId=1 must be closed exactly once (no double COM_STMT_CLOSE)');
      assert.equal(closedStmt2.length, 1, 'Retried uncached stmtId=2 must be closed exactly once');
    } finally {
      await drvNoCache.close();
      await srvNoCache.close();
    }
  });

  it('sidorares/node-mysql2#1925, #683 & #447: immediately evicts idle pooled connections on unsolicited ER_CLIENT_INTERACTION_TIMEOUT (4031) or server TCP FIN', async () => {
    const srv = await startMockMysql({
      onQuery({ send, seq, connIndex }) {
        let s = seq;
        send(lenencInt(1), s++);
        send(mysqlColDef({ name: 'conn', type: 0x03 }), s++);
        send(lenencStr(String(connIndex)), s++);
        send(mysqlOk(0, 0, SERVER_STATUS_AUTOCOMMIT, 0xfe), s++);
      },
    });

    const driver = createMysqlDriver({
      host: srv.host,
      port: srv.port,
      user: 'root',
      password: 'pw',
      max: 2,
    });

    try {
      // 1. Verify MySQL 8 disconnect error code mapping
      const err4031 = new MysqlError('timeout', { errno: 4031 });
      assert.equal(err4031.code, 'ER_CLIENT_INTERACTION_TIMEOUT');
      assert.equal(new MysqlError('shutdown', { errno: 1053 }).code, 'ER_SERVER_SHUTDOWN');
      assert.equal(new MysqlError('killed', { errno: 1927 }).code, 'ER_CONNECTION_KILLED');

      // 2. Borrow & return connection #1 to idle pool
      const first = await driver.query('SELECT 1');
      assert.equal(first.rows[0].conn, 1);
      assert.equal(driver.poolStats.idle, 1);

      // Server sends unsolicited ER_CLIENT_INTERACTION_TIMEOUT (4031) while socket is still open & idle
      const [sock1] = Array.from(srv.sockets);
      sock1.write(mysqlFrame(mysqlErr(4031, 'HY000', 'The client was disconnected by the server because of inactivity'), 0));

      // Wait briefly for TCP delivery; pool must evict the dead idle socket immediately
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(driver.poolStats.idle, 0);
      assert.equal(driver.poolStats.total, 0);

      // Next query transparently opens fresh connection #2 and succeeds
      const second = await driver.query('SELECT 2');
      assert.equal(second.rows[0].conn, 2);
      assert.equal(driver.poolStats.idle, 1);

      // 3. Server sends TCP FIN (end) on idle connection #2
      const [sock2] = Array.from(srv.sockets);
      sock2.end();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(driver.poolStats.idle, 0);

      // Next query transparently opens fresh connection #3 and succeeds
      const third = await driver.query('SELECT 3');
      assert.equal(third.rows[0].conn, 3);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('sidorares/node-mysql2#3856, #1089 & #3699: handles utf8mb4_0900_bin (309), partial zero dates, MYSQL_TYPE_NEWDATE, MYSQL_TYPE_GEOMETRY, and ?socketPath= URI', async () => {
    // 1. Connection URI charset & socketPath parsing
    const parsed = parseMysqlConnectionString('mysql://u:p@localhost/app?charset=utf8mb4_bin&socketPath=/tmp/mysql.sock');
    assert.equal(parsed.charsetNumber, 46);
    assert.equal(parsed.socketPath, '/tmp/mysql.sock');
    const drvCfg = createMysqlDriver('mysql://u:p@localhost/app?charset=utf8mb4_unicode_520_ci&socketPath=/var/run/mysqld/mysqld.sock').config;
    assert.equal(drvCfg.charsetNumber, 246);
    assert.equal(drvCfg.socketPath, '/var/run/mysqld/mysqld.sock');

    const wkb = Buffer.from([0x00, 0x00, 0xff, 0xfe, 0x01, 0x02]);
    const cols = [
      { name: 'utf8_bin_col', type: 0xfd, charset: 309 }, // utf8mb4_0900_bin (MySQL 8.0+)
      { name: 'partial_zero_month', type: 0x0a, charset: 63 }, // DATE: 2025-00-00
      { name: 'partial_zero_day', type: 0x0c, charset: 63 }, // DATETIME: 2025-02-00 10:20:30
      { name: 'newdate_col', type: 0x0e, charset: 63 }, // MYSQL_TYPE_NEWDATE
      { name: 'geom_col', type: 0xff, charset: 63 }, // MYSQL_TYPE_GEOMETRY
    ];

    const srv = await startMockMysql({
      onQuery({ send, seq }) {
        let s = seq;
        send(lenencInt(cols.length), s++);
        for (const c of cols) send(mysqlColDef(c), s++);
        send(
          Buffer.concat([
            lenencStr('hello 🚀'),
            lenencStr('2025-00-00'),
            lenencStr('2025-02-00 10:20:30'),
            lenencStr('2025-07-04'),
            lenencStr(wkb),
          ]),
          s++
        );
        send(mysqlOk(0, 0, SERVER_STATUS_AUTOCOMMIT, 0xfe), s++);
      },
      onStmtExecute({ send, seq }) {
        let s = seq;
        send(lenencInt(cols.length), s++);
        for (const c of cols) send(mysqlColDef(c), s++);
        // Binary row: header 0x00 + 1-byte NULL bitmap (0x00, 5 cols => (5+9)>>3 = 1 byte)
        const zeroMonthBin = Buffer.from([4, 0xe9, 0x07, 0, 0]); // year=2025, month=0, day=0
        const zeroDayBin = Buffer.from([7, 0xe9, 0x07, 2, 0, 10, 20, 30]); // year=2025, month=2, day=0
        const validNewDateBin = Buffer.from([4, 0xe9, 0x07, 7, 4]); // 2025-07-04
        send(
          Buffer.concat([
            Buffer.from([0x00, 0x00]),
            lenencStr('hello 🚀'),
            zeroMonthBin,
            zeroDayBin,
            validNewDateBin,
            lenencStr(wkb),
          ]),
          s++
        );
        send(mysqlOk(0, 0, SERVER_STATUS_AUTOCOMMIT, 0xfe), s++);
      },
    });

    const driver = createMysqlDriver({ host: srv.host, port: srv.port, user: 'root', password: 'pw' });
    try {
      // Text protocol
      const textRes = await driver.query('SELECT * FROM types_test');
      const tr = textRes.rows[0];
      assert.equal(tr.utf8_bin_col, 'hello 🚀');
      assert.equal(tr.partial_zero_month, null, '2025-00-00 must decode to null, not 2024-11-30');
      assert.equal(tr.partial_zero_day, null, '2025-02-00 must decode to null, not 2025-01-31');
      assert.ok(tr.newdate_col instanceof Date);
      assert.equal(tr.newdate_col.toISOString(), '2025-07-04T00:00:00.000Z');
      assert.ok(Buffer.isBuffer(tr.geom_col));
      assert.deepEqual(tr.geom_col, wkb);

      // Binary prepared statement protocol
      const binRes = await driver.query('SELECT * FROM types_test WHERE id = ?', [1]);
      const br = binRes.rows[0];
      assert.equal(br.utf8_bin_col, 'hello 🚀');
      assert.equal(br.partial_zero_month, null);
      assert.equal(br.partial_zero_day, null);
      assert.ok(br.newdate_col instanceof Date);
      assert.equal(br.newdate_col.toISOString(), '2025-07-04T00:00:00.000Z');
      assert.ok(Buffer.isBuffer(br.geom_col));
      assert.deepEqual(br.geom_col, wkb);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('brianc/node-postgres#2860 & nodejs/node#61396 parity + MySQL begin(): encodes cross-realm Date/Uint8Array/DataView/ArrayBuffer cleanly and evicts session if START TRANSACTION fails after SET TRANSACTION', async () => {
    /** @type {Array<{ type: number, raw: Buffer }>} */
    const capturedExecs = [];
    let failStartTx = false;

    const srv = await startMockMysql({
      onQuery({ sql, send, seq }) {
        if (sql === 'START TRANSACTION' && failStartTx) {
          send(mysqlErr(1205, 'HY000', 'Lock wait timeout exceeded'), seq);
          return;
        }
        send(mysqlOk(0, 0), seq);
      },
      onStmtExecute({ payload, send, seq }) {
        // COM_STMT_EXECUTE layout for 1 param:
        // [0] cmd, [1..4] stmtId, [5] flags, [6..9] iterCount, [10] nullBitmap (1 byte), [11] newParamsBoundFlag, [12..13] type, [14..] value
        capturedExecs.push({ type: payload[12], raw: Buffer.from(payload.subarray(14)) });
        send(mysqlOk(1, 0), seq);
      },
    });

    const driver = createMysqlDriver({ host: srv.host, port: srv.port, user: 'root', password: 'pw', max: 1 });
    try {
      const crossRealmDate = vm.runInNewContext('new Date("2025-06-15T10:20:30.456Z")');
      assert.equal(crossRealmDate instanceof Date, false);
      await driver.execute('INSERT INTO events (ts) VALUES (?)', [crossRealmDate]);
      assert.equal(capturedExecs[0].type, 0x0c /* MYSQL_TYPE_DATETIME */);
      assert.equal(capturedExecs[0].raw.readUInt16LE(1), 2025);

      // Cross-realm Uint8Array, DataView slice, and ArrayBuffer must encode as MYSQL_TYPE_BLOB (0xfc)
      const crossU8 = vm.runInNewContext('new Uint8Array([0xde, 0xad, 0xbe, 0xef])');
      const crossAb = vm.runInNewContext('new Uint8Array([0xca, 0xfe]).buffer');
      const dvSlice = new DataView(new Uint8Array([0x00, 0x11, 0x22, 0x33]).buffer, 1, 2);
      assert.equal(crossU8 instanceof Uint8Array, false);
      assert.equal(crossAb instanceof ArrayBuffer, false);

      await driver.execute('INSERT INTO blobs (b) VALUES (?)', [crossU8]);
      assert.equal(capturedExecs[1].type, 0xfc /* MYSQL_TYPE_BLOB */);
      assert.deepEqual(capturedExecs[1].raw, Buffer.from([4, 0xde, 0xad, 0xbe, 0xef]));

      await driver.execute('INSERT INTO blobs (b) VALUES (?)', [crossAb]);
      assert.equal(capturedExecs[2].type, 0xfc /* MYSQL_TYPE_BLOB */);
      assert.deepEqual(capturedExecs[2].raw, Buffer.from([2, 0xca, 0xfe]));

      await driver.execute('INSERT INTO blobs (b) VALUES (?)', [dvSlice]);
      assert.equal(capturedExecs[3].type, 0xfc /* MYSQL_TYPE_BLOB */);
      assert.deepEqual(capturedExecs[3].raw, Buffer.from([2, 0x11, 0x22]));

      // If START TRANSACTION fails after SET TRANSACTION, releasing the connection must evict it
      failStartTx = true;
      const conn = await driver.acquireConnection();
      await assert.rejects(() => conn.begin({ isolationLevel: 'SERIALIZABLE', readOnly: true }), MysqlError);
      await driver.releaseConnection(conn);
      assert.equal(driver.poolStats.total, 0, 'Tainted connection after failed START TRANSACTION must be evicted');
    } finally {
      await driver.close();
      await srv.close();
    }
  });
});

// ===========================================================================
// 2. PostgreSQL Wire Driver & Dialect Regression Tests (brianc/node-postgres)
// ===========================================================================

describe('Upstream GitHub Driver Issues — PostgreSQL (brianc/node-postgres)', () => {
  it('brianc/node-postgres#3872, #442 & nodejs/node#61396: encodes Buffer/TypedArray/ArrayBuffer scalars & bytea[] arrays cleanly and decodes _bytea, _date, _timestamp, _timestamptz, _json, _jsonb arrays', async () => {
    /** @type {Array<Buffer | null>} */
    const receivedParams = [];

    const srv = await startMockPostgres(({ params, sock }) => {
      for (const p of params) receivedParams.push(p);
      sock.write(
        Buffer.concat([
          pgRowDesc([
            { name: 'bytes_arr', oid: 1001 }, // _bytea
            { name: 'dates_arr', oid: 1182 }, // _date
            { name: 'ts_arr', oid: 1115 }, // _timestamp
            { name: 'tstz_arr', oid: 1185 }, // _timestamptz
            { name: 'json_arr', oid: 199 }, // _json
            { name: 'jsonb_arr', oid: 3807 }, // _jsonb
          ]),
          pgDataRow([
            '{"\\\\xdeadbeef",NULL,"\\\\x0102"}',
            '{2025-01-15,NULL}',
            '{"2025-01-15 12:30:00",NULL}',
            '{"2025-01-15 12:30:00+00"}',
            '{"{\\"a\\":1}",NULL}',
            '{"{\\"b\\":[2,3]}"}',
          ]),
          pgCmdComplete('SELECT 1'),
          pgReady('I'),
        ])
      );
    });

    const driver = createPostgresDriver({ host: srv.host, port: srv.port, user: 'pg', database: 'test' });
    try {
      const crossU8 = vm.runInNewContext('new Uint8Array([0x01, 0x02])');
      const crossAb = vm.runInNewContext('new Uint8Array([0xca, 0xfe]).buffer');
      assert.equal(crossU8 instanceof Uint8Array, false);
      assert.equal(crossAb instanceof ArrayBuffer, false);

      const binArr = [Buffer.from([0xde, 0xad, 0xbe, 0xef]), null, crossU8, crossAb];
      const res = await driver.query('SELECT $1::bytea[], $2::bytea, $3::bytea', [binArr, crossU8, crossAb]);

      // Wire parameter must be PG array literal (NOT JSON [{"type":"Buffer",...}] or {})
      assert.equal(receivedParams[0]?.toString('utf8'), '{"\\\\xdeadbeef",NULL,"\\\\x0102","\\\\xcafe"}');
      // Scalar cross-realm Uint8Array & ArrayBuffer must be sent as raw binary bytes (OID 17, format 1)
      assert.deepEqual(receivedParams[1], Buffer.from([0x01, 0x02]));
      assert.deepEqual(receivedParams[2], Buffer.from([0xca, 0xfe]));

      const row = res.rows[0];
      assert.equal(row.bytes_arr.length, 3);
      assert.deepEqual(row.bytes_arr[0], Buffer.from([0xde, 0xad, 0xbe, 0xef]));
      assert.equal(row.bytes_arr[1], null);
      assert.deepEqual(row.bytes_arr[2], Buffer.from([0x01, 0x02]));

      assert.equal(row.dates_arr[0].toISOString(), '2025-01-15T00:00:00.000Z');
      assert.equal(row.dates_arr[1], null);
      assert.equal(row.ts_arr[0].toISOString(), '2025-01-15T12:30:00.000Z');
      assert.equal(row.ts_arr[1], null);
      assert.equal(row.tstz_arr[0].toISOString(), '2025-01-15T12:30:00.000Z');
      assert.deepEqual(row.json_arr, [{ a: 1 }, null]);
      assert.deepEqual(row.jsonb_arr, [{ b: [2, 3] }]);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('brianc/node-postgres#1832: decodes binary-format date (1082) and timestamp/timestamptz (1114/1184) accurately including pre-2000 negative offsets & +/-Infinity, and validates binary jsonb version', () => {
    // 1. Binary date (int32 days since 2000-01-01)
    const pre2000Date = i32(-1); // 1999-12-31
    assert.equal(decodePgValue(1082, pre2000Date, 1).toISOString(), '1999-12-31T00:00:00.000Z');
    const unixEpochDate = i32(-10957); // 1970-01-01
    assert.equal(decodePgValue(1082, unixEpochDate, 1).toISOString(), '1970-01-01T00:00:00.000Z');
    assert.equal(decodePgValue(1082, i32(0x7fffffff), 1), Infinity);
    assert.equal(decodePgValue(1082, i32(-0x80000000), 1), -Infinity);

    // 2. Binary timestamp / timestamptz (int64 microseconds since 2000-01-01T00:00:00Z)
    const bufUs = (/** @type {bigint} */ us) => {
      const b = Buffer.allocUnsafe(8);
      b.writeBigInt64BE(us, 0);
      return b;
    };
    // -1 µs before 2000-01-01 => 1999-12-31T23:59:59.999Z (NOT 2000-01-01!)
    assert.equal(decodePgValue(1114, bufUs(-1n), 1).toISOString(), '1999-12-31T23:59:59.999Z');
    assert.equal(decodePgValue(1184, bufUs(-946684800000000n), 1).toISOString(), '1970-01-01T00:00:00.000Z');
    assert.equal(decodePgValue(1184, bufUs(1500000n), 1).toISOString(), '2000-01-01T00:00:01.500Z');
    assert.equal(decodePgValue(1114, bufUs(0x7fffffffffffffffn), 1), Infinity);
    assert.equal(decodePgValue(1184, bufUs(-0x8000000000000000n), 1), -Infinity);

    // 3. Binary jsonb version byte validation
    const validJsonb = Buffer.concat([Buffer.from([0x01]), Buffer.from('{"ok":true}', 'utf8')]);
    assert.deepEqual(decodePgValue(3802, validJsonb, 1), { ok: true });
    const badVerJsonb = Buffer.concat([Buffer.from([0x02]), Buffer.from('{"ok":true}', 'utf8')]);
    assert.throws(() => decodePgValue(3802, badVerJsonb, 1), /Unsupported PostgreSQL binary jsonb version: 2/);
  });

  it('brianc/node-postgres#2860 & #3318: encodes cross-realm Date scalars & arrays and rejects Invalid Date with RangeError without desyncing the connection', async () => {
    /** @type {string[][]} */
    const calls = [];

    const srv = await startMockPostgres(({ params, sock }) => {
      calls.push(params.map((p) => (p ? p.toString('utf8') : 'NULL')));
      sock.write(
        Buffer.concat([
          pgRowDesc([{ name: 'ok', oid: 23 }]),
          pgDataRow(['1']),
          pgCmdComplete('SELECT 1'),
          pgReady('I'),
        ])
      );
    });

    const driver = createPostgresDriver({ host: srv.host, port: srv.port, user: 'pg', database: 'test', max: 1 });
    try {
      // Cross-realm Date as scalar and inside array
      const crossDate = vm.runInNewContext('new Date("2025-08-20T09:15:00.123Z")');
      assert.equal(crossDate instanceof Date, false);
      await driver.query('SELECT $1::timestamptz, $2::timestamptz[]', [crossDate, [crossDate, null]]);
      assert.equal(calls[0][0], '2025-08-20T09:15:00.123Z');
      assert.equal(calls[0][1], '{"2025-08-20T09:15:00.123Z",NULL}');

      // Invalid Date (scalar & array) must throw clean RangeError before touching wire
      await assert.rejects(
        () => driver.query('SELECT $1::timestamptz', [new Date(Number.NaN)]),
        (err) => err instanceof RangeError && /invalid Date/i.test(err.message)
      );
      await assert.rejects(
        () => driver.query('SELECT $1::timestamptz[]', [[new Date(undefined)]]),
        (err) => err instanceof RangeError && /invalid Date/i.test(err.message)
      );

      // Connection remains clean & synchronized for subsequent queries
      const after = await driver.query('SELECT 1 AS ok');
      assert.equal(after.rows[0].ok, 1);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('brianc/node-postgres#2718, #2112, #725 & #3146: reaps idle connections above min after growth, evicts half-closed sockets, parses interleaved Notice/Notification, and parses ?host=/path URI', async () => {
    // 1. Libpq / CloudSQL Unix socket URI parsing (?host=/dir and optional &port=)
    const sockCfg1 = parsePostgresConnectionString('postgresql:///mydb?host=/var/run/postgresql');
    assert.equal(sockCfg1.socketPath, '/var/run/postgresql/.s.PGSQL.5432');
    const sockCfg2 = parsePostgresConnectionString('postgresql://u:p@/mydb?host=/cloudsql/proj:us:inst&port=5433');
    assert.equal(sockCfg2.port, 5433);
    assert.equal(sockCfg2.socketPath, '/cloudsql/proj:us:inst/.s.PGSQL.5433');
    const sockCfg3 = parsePostgresConnectionString('postgresql:///mydb?host=/tmp/.s.PGSQL.5432');
    assert.equal(sockCfg3.socketPath, '/tmp/.s.PGSQL.5432');
    assert.equal(
      createPostgresDriver('postgresql:///mydb?host=/var/run/postgresql').config.socketPath,
      '/var/run/postgresql/.s.PGSQL.5432'
    );

    /** @type {PostgresError[]} */
    const notices = [];
    /** @type {Array<{ processId: number, channel: string, payload: string }>} */
    const notifications = [];

    const srv = await startMockPostgres(({ sql, sock, connIndex }) => {
      if (sql === 'SELECT interleaved') {
        // Interleave ParameterStatus ('S'), NoticeResponse ('N'), NotificationResponse ('A') mid-query
        const noticePayload = Buffer.concat([
          Buffer.from([0x53]), cstr('NOTICE'),
          Buffer.from([0x43]), cstr('00000'),
          Buffer.from([0x4d]), cstr('hello notice'),
          Buffer.from([0]),
        ]);
        const notifyPayload = Buffer.concat([i32(4321), cstr('orders_chan'), cstr('{"orderId":99}')]);
        const paramPayload = Buffer.concat([cstr('TimeZone'), cstr('UTC')]);
        sock.write(
          Buffer.concat([
            pgRowDesc([{ name: 'conn', oid: 23 }]),
            pgFrame(0x53 /* 'S' */, [paramPayload]),
            pgFrame(0x4e /* 'N' */, [noticePayload]),
            pgFrame(0x41 /* 'A' */, [notifyPayload]),
            pgDataRow([String(connIndex)]),
            pgCmdComplete('SELECT 1'),
            pgReady('I'),
          ])
        );
        return;
      }
      sock.write(
        Buffer.concat([
          pgRowDesc([{ name: 'conn', oid: 23 }]),
          pgDataRow([String(connIndex)]),
          pgCmdComplete('SELECT 1'),
          pgReady('I'),
        ])
      );
    });

    const driver = createPostgresDriver({
      host: srv.host,
      port: srv.port,
      user: 'pg',
      database: 'test',
      min: 1,
      max: 3,
      idleTimeoutMs: 60,
      onNotice: (n) => notices.push(n),
      onNotification: (n) => notifications.push(n),
    });

    try {
      await driver.connect();
      assert.equal(driver.poolStats.total, 1);

      // 2. Interleaved NoticeResponse & NotificationResponse mid-query
      const res = await driver.query('SELECT interleaved');
      assert.equal(res.rows[0].conn, 1);
      assert.equal(notices.length, 1);
      assert.equal(notices[0].message, 'hello notice');
      assert.equal(notifications.length, 1);
      assert.deepEqual(notifications[0], {
        processId: 4321,
        channel: 'orders_chan',
        payload: '{"orderId":99}',
      });

      // 3. Wait past idleTimeoutMs while total === min (1): client 1 stays alive, timer must keep rescheduling
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(driver.poolStats.total, 1);

      // Grow pool to 2 connections, then release both; shared idle sweep must reap excess back down to min (1)
      const c1 = await driver.acquireConnection();
      const c2 = await driver.acquireConnection();
      assert.equal(driver.poolStats.total, 2);
      await driver.releaseConnection(c1);
      await driver.releaseConnection(c2);
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(driver.poolStats.total, 1, 'Excess idle connection must be reaped back to min even after prior min-protected sweep');

      // 4. Server sends TCP FIN (end) on idle socket -> immediately evicted, next query opens fresh connection
      for (const s of srv.sockets) s.end();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(driver.poolStats.idle, 0);
      const afterFin = await driver.query('SELECT 1');
      assert.ok(afterFin.rows[0].conn >= 3);
    } finally {
      await driver.close();
      await srv.close();
    }

    // 5. Throwing onNotice / onNotification user callbacks must NEVER tear down a healthy PG wire socket
    let throwingNoticeHits = 0;
    let throwingNotifyHits = 0;
    const srvThrow = await startMockPostgres(({ sql, sock, connIndex }) => {
      if (sql === 'SELECT trigger_callbacks') {
        const noticePayload = Buffer.concat([
          Buffer.from([0x53]), cstr('NOTICE'),
          Buffer.from([0x4d]), cstr('boom-notice'),
          Buffer.from([0]),
        ]);
        const notifyPayload = Buffer.concat([i32(77), cstr('chan'), cstr('boom-notify')]);
        sock.write(
          Buffer.concat([
            pgRowDesc([{ name: 'conn', oid: 23 }]),
            pgFrame(0x4e /* 'N' */, [noticePayload]),
            pgFrame(0x41 /* 'A' */, [notifyPayload]),
            pgDataRow([String(connIndex)]),
            pgCmdComplete('SELECT 1'),
            pgReady('I'),
          ])
        );
        return;
      }
      sock.write(
        Buffer.concat([
          pgRowDesc([{ name: 'conn', oid: 23 }]),
          pgDataRow([String(connIndex)]),
          pgCmdComplete('SELECT 1'),
          pgReady('I'),
        ])
      );
    });
    const drvThrow = createPostgresDriver({
      host: srvThrow.host,
      port: srvThrow.port,
      user: 'pg',
      database: 'test',
      max: 1,
      onNotice: () => {
        throwingNoticeHits++;
        throw new Error('user onNotice boom');
      },
      onNotification: () => {
        throwingNotifyHits++;
        throw new Error('user onNotification boom');
      },
    });
    try {
      const r1 = await drvThrow.query('SELECT trigger_callbacks');
      assert.equal(r1.rows[0].conn, 1);
      assert.equal(throwingNoticeHits, 1);
      assert.equal(throwingNotifyHits, 1);
      // Socket must still be healthy and reused (same connIndex === 1)
      const r2 = await drvThrow.query('SELECT still_alive');
      assert.equal(r2.rows[0].conn, 1, 'Throwing onNotice/onNotification must not kill the pooled socket');
    } finally {
      await drvThrow.close();
      await srvThrow.close();
    }
  });
});

// ===========================================================================
// 3. SQLite Driver Regression Tests (nodejs/node & WiseLibs/better-sqlite3)
// ===========================================================================

describe('Upstream GitHub Driver Issues — SQLite (nodejs/node & WiseLibs/better-sqlite3)', () => {
  it('WiseLibs/better-sqlite3#739: honors foreignKeys: false explicitly (overriding node:sqlite SQLITE_DEFAULT_FOREIGN_KEYS=1)', async () => {
    const driver = createSqliteDriver({ database: ':memory:', foreignKeys: false });
    await driver.connect();
    try {
      const pragma = await driver.query('PRAGMA foreign_keys');
      assert.equal(Number(pragma.rows[0].foreign_keys), 0);

      await driver.execute('CREATE TABLE parents (id INTEGER PRIMARY KEY)');
      await driver.execute('CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parents(id))');
      // Must succeed when foreignKeys: false
      const ins = await driver.execute('INSERT INTO children (id, parent_id) VALUES (?, ?)', [1, 999]);
      assert.equal(ins.rowCount, 1);
    } finally {
      await driver.close();
    }
  });

  it('nodejs/node#59764: non-DML / read-only / 0-change statements report rowCount === 0 (never stale changes from prior writes)', async () => {
    const driver = createSqliteDriver({ database: ':memory:' });
    await driver.connect();
    try {
      await driver.execute('CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE)');
      const ins1 = await driver.execute('INSERT INTO items (name) VALUES (?)', ['alpha']);
      assert.equal(ins1.rowCount, 1);
      assert.equal(ins1.insertId, 1);

      // Previously, DDL / PRAGMA / SELECT via execute() leaked stale changes=1 and insertId=1 from ins1!
      const ddlExec = await driver.execute('CREATE TABLE other (x INT)');
      assert.equal(ddlExec.rowCount, 0);
      assert.equal(ddlExec.insertId, 0);

      const ddlQuery = await driver.query('CREATE INDEX idx_other_x ON other (x)');
      assert.equal(ddlQuery.rowCount, 0);
      assert.equal(ddlQuery.insertId, 0);

      const pragmaExec = await driver.execute('PRAGMA cache_size = 2000');
      assert.equal(pragmaExec.rowCount, 0);

      const selectExec = await driver.execute('SELECT * FROM items');
      assert.equal(selectExec.rowCount, 0);

      // 0-row INSERT OR IGNORE and 0-row DELETE must report rowCount === 0 and insertId === 0
      const dupIgnore = await driver.execute('INSERT OR IGNORE INTO items (name) VALUES (?)', ['alpha']);
      assert.equal(dupIgnore.rowCount, 0);
      assert.equal(dupIgnore.insertId, 0);

      const delNone = await driver.execute('DELETE FROM items WHERE name = ?', ['nonexistent']);
      assert.equal(delNone.rowCount, 0);

      // Real DML (including truncate-optimized DELETE FROM table) still reports exact rowCount
      await driver.execute('INSERT INTO items (name) VALUES (?)', ['beta']);
      const upd = await driver.execute('UPDATE items SET name = ? WHERE name = ?', ['beta2', 'beta']);
      assert.equal(upd.rowCount, 1);

      const delAll = await driver.execute('DELETE FROM items');
      assert.equal(delAll.rowCount, 2);
    } finally {
      await driver.close();
    }
  });

  it('nodejs/node#63826, #66464, #61396 & WiseLibs/better-sqlite3#1048: binds safe integers as INTEGER, preserves >2^53 rowids, and handles cross-realm Date/ArrayBuffer & Invalid Date', async () => {
    const driver = createSqliteDriver({ database: ':memory:' });
    await driver.connect();
    try {
      // 1. nodejs/node#63826: JS integers bind as SQLite INTEGER (not REAL/double)
      const intCheck = await driver.query("SELECT typeof(?) AS tp, 3 / ? AS div, json_object('n', ?) AS j, ? AS echo", [2, 2, 2, 42]);
      assert.equal(intCheck.rows[0].tp, 'integer');
      assert.equal(intCheck.rows[0].div, 1);
      assert.equal(intCheck.rows[0].j, '{"n":2}');
      assert.equal(typeof intCheck.rows[0].echo, 'number');
      assert.equal(intCheck.rows[0].echo, 42);

      // Non-integer floats stay REAL
      const floatCheck = await driver.query('SELECT typeof(?) AS tp, ? AS val', [2.5, 2.5]);
      assert.equal(floatCheck.rows[0].tp, 'real');
      assert.equal(floatCheck.rows[0].val, 2.5);

      // 2. nodejs/node#66464: lastInsertRowid > 2^53 does not throw ERR_OUT_OF_RANGE on insert or subsequent delete
      await driver.execute('CREATE TABLE big_ids (id INTEGER PRIMARY KEY, label TEXT)');
      const hugeId = 2n ** 53n + 5n; // 9007199254740997n
      const insBig = await driver.execute('INSERT INTO big_ids (id, label) VALUES (?, ?)', [hugeId, 'huge']);
      assert.equal(insBig.rowCount, 1);
      assert.equal(insBig.insertId, hugeId);
      const delOther = await driver.execute('DELETE FROM big_ids WHERE label = ?', ['missing']);
      assert.equal(delOther.rowCount, 0);

      // 3. Cross-realm Date (brianc/node-postgres#2860), cross-realm ArrayBuffer (nodejs/node#61396), and Invalid Date (#3318)
      const crossDate = vm.runInNewContext('new Date("2025-11-12T08:09:10.500Z")');
      const crossAb = vm.runInNewContext('new Uint8Array([0xca, 0xfe, 0xba, 0xbe]).buffer');
      assert.equal(crossDate instanceof Date, false);
      assert.equal(crossAb instanceof ArrayBuffer, false);

      const res = await driver.query('SELECT ? AS dt, ? AS bin', [crossDate, crossAb]);
      assert.equal(res.rows[0].dt, '2025-11-12T08:09:10.500Z');
      assert.deepEqual(Buffer.from(/** @type {Uint8Array} */ (res.rows[0].bin)), Buffer.from([0xca, 0xfe, 0xba, 0xbe]));

      await assert.rejects(
        () => driver.query('SELECT ?', [new Date(Number.NaN)]),
        (err) => err instanceof RangeError && /invalid Date/i.test(err.message)
      );
    } finally {
      await driver.close();
    }
  });
});

// ===========================================================================
// 4. Adapters & SQL Dialects Regression Tests
// ===========================================================================

describe('Upstream GitHub Driver Issues — Adapters & SQL Dialects', () => {
  it('sidorares/node-mysql2#4122: adaptMysql2Pool normalizes undefined bind params to null without mutating caller input and destroys connection if begin() fails after SET TRANSACTION', async () => {
    /** @type {unknown[][]} */
    const capturedExecParams = [];
    let destroyed = false;
    let released = false;

    const fakePool = {
      async execute(_sql, params) {
        for (const p of params) {
          if (p === undefined) {
            throw new TypeError('Bind parameters must not contain undefined. To pass SQL NULL specify JS null');
          }
        }
        capturedExecParams.push(params);
        return [[{ ok: 1 }], []];
      },
      async query() {
        return [[{ ok: 1 }], []];
      },
      async getConnection() {
        return {
          async query() {
            return [{ affectedRows: 0 }, []];
          },
          async beginTransaction() {
            throw new Error('START TRANSACTION failed');
          },
          destroy() {
            destroyed = true;
          },
          release() {
            released = true;
          },
        };
      },
      async end() {},
    };

    const driver = adaptMysql2Pool(fakePool);
    const input = ['alice', undefined, 42];
    const res = await driver.query('SELECT ? AS a, ? AS b, ? AS c', input);
    assert.equal(res.rows[0].ok, 1);
    assert.deepEqual(capturedExecParams[0], ['alice', null, 42]);
    assert.deepEqual(input, ['alice', undefined, 42], 'Caller params array must not be mutated');

    const conn = await driver.acquireConnection();
    await assert.rejects(() => conn.begin({ isolationLevel: 'SERIALIZABLE' }), /START TRANSACTION failed/);
    await driver.releaseConnection(conn);
    assert.equal(destroyed, true, 'Tainted mysql2 connection must be destroyed instead of returned to pool');
    assert.equal(released, false);
  });

  it('SQL Dialects: rejects NUL bytes in MySQL ENUM DDL, maps int2/int8 autoIncrement in Postgres, and unifies SQLite type aliases', () => {
    const myd = createMysqlDialect();
    assert.throws(
      () => myd.mapColumnType({ kind: 'enum', values: ['active', 'bad\0value'] }),
      TypeError
    );

    const pgd = createPostgresDialect();
    assert.equal(pgd.mapColumnType({ type: 'int8', autoIncrement: true }), 'BIGSERIAL');
    assert.equal(pgd.mapColumnType({ type: 'int2', autoIncrement: true }), 'SMALLSERIAL');

    const sqd = createSqliteDialect();
    assert.equal(sqd.mapColumnType('int'), 'INTEGER');
    assert.equal(sqd.mapColumnType('INT8'), 'INTEGER');
    assert.equal(sqd.mapColumnType({ type: 'bool' }), 'INTEGER');
    assert.equal(sqd.mapColumnType({ type: 'double' }), 'REAL');
    assert.equal(sqd.mapColumnType({ type: 'numeric', precision: 8, scale: 3 }), 'DECIMAL(8, 3)');
    assert.equal(sqd.mapColumnType({ type: 'jsonb' }), 'TEXT');
    assert.equal(sqd.mapColumnType({ type: 'bytea' }), 'BLOB');
    assert.equal(sqd.mapColumnType({ type: 'timestamptz' }), 'TEXT');
  });

  // ---------------------------------------------------------------------------
  // [M-6] DataSource forwards top-level maxCachedStatements / maxPreparedStatements
  //       to MysqlDriver and packages/orm/index.d.ts declares MySQL cache APIs
  // ---------------------------------------------------------------------------
  it('[M-6] DataSource forwards maxCachedStatements / maxPreparedStatements to MysqlDriver and index.d.ts declares MySQL cache APIs', () => {
    const dsTop = new DataSource({
      type: 'mysql',
      host: '127.0.0.1',
      maxCachedStatements: 17,
    });
    assert.equal(/** @type {any} */ (dsTop.driver).config.maxCachedStatements, 17);

    // Explicit 0 disables statement caching (not dropped by falsy fallback)
    const dsZero = new DataSource({
      type: 'mysql',
      host: '127.0.0.1',
      maxCachedStatements: 0,
    });
    assert.equal(/** @type {any} */ (dsZero.driver).config.maxCachedStatements, 0);

    // Top-level maxPreparedStatements alias is forwarded
    const dsPrep = new DataSource({
      type: 'mysql',
      host: '127.0.0.1',
      maxPreparedStatements: 23,
    });
    assert.equal(/** @type {any} */ (dsPrep.driver).config.maxCachedStatements, 23);

    // pool.maxCachedStatements takes precedence over top-level option
    const dsPoolWins = new DataSource({
      type: 'mysql',
      host: '127.0.0.1',
      maxCachedStatements: 17,
      pool: { maxCachedStatements: 9 },
    });
    assert.equal(/** @type {any} */ (dsPoolWins.driver).config.maxCachedStatements, 9);

    // URL query parameter is preserved when neither top-level nor pool sets it
    const dsUrl = new DataSource({
      type: 'mysql',
      url: 'mysql://127.0.0.1:3306/app?maxCachedStatements=11',
    });
    assert.equal(/** @type {any} */ (dsUrl.driver).config.maxCachedStatements, 11);

    // Verify packages/orm/index.d.ts declares MysqlDriverOptions & MysqlDriver statement-cache APIs
    const dts = fs.readFileSync(new URL('../../packages/orm/index.d.ts', import.meta.url), 'utf8');
    const mysqlOptsBlock = dts.slice(
      dts.indexOf('export interface MysqlDriverOptions'),
      dts.indexOf('export declare class SqliteDriver')
    );
    assert.match(mysqlOptsBlock, /maxCachedStatements\?:\s*number;/);
    assert.match(mysqlOptsBlock, /maxPreparedStatements\?:\s*number;/);

    const mysqlDriverBlock = dts.slice(
      dts.indexOf('export declare class MysqlDriver'),
      dts.indexOf('export declare function createMysqlDriver')
    );
    assert.match(mysqlDriverBlock, /readonly\s+statementCacheSize:\s*number;/);
    assert.match(mysqlDriverBlock, /clearStatementCache\(\):\s*void;/);
  });

  // ---------------------------------------------------------------------------
  // [L-4] Native PG & MySQL wire decoders strip prototype-pollution keys from JSON
  // ---------------------------------------------------------------------------
  it('[L-4] PostgreSQL decodePgValue strips __proto__/constructor/prototype in text, binary, and array JSON/JSONB', () => {
    const rawJson = '{"ok":1,"__proto__":{"polluted":true},"constructor":{"prototype":{"hacked":true}},"nested":{"prototype":{"x":1},"safe":"yes"}}';
    const rawBuf = Buffer.from(rawJson, 'utf8');
    const binaryJsonbBuf = Buffer.concat([Buffer.from([0x01]), rawBuf]);

    const cases = [
      decodePgValue(3802, binaryJsonbBuf, 1), // binary jsonb
      decodePgValue(114, rawBuf, 1),          // binary json
      decodePgValue(114, rawBuf, 0),          // text json
      decodePgValue(3802, rawBuf, 0),         // text jsonb
    ];
    for (const val of cases) {
      assert.equal(val.ok, 1);
      assert.equal(val.nested.safe, 'yes');
      assert.equal(Object.hasOwn(val, '__proto__'), false);
      assert.equal(Object.hasOwn(val, 'constructor'), false);
      assert.equal(Object.hasOwn(val.nested, 'prototype'), false);
    }

    // _json (199) and _jsonb (3807) arrays
    const pgArrLiteral = `{"${rawJson.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"}`;
    for (const oid of [199, 3807]) {
      const arr = decodePgValue(oid, Buffer.from(pgArrLiteral, 'utf8'), 0);
      assert.equal(arr.length, 1);
      assert.equal(arr[0].ok, 1);
      assert.equal(Object.hasOwn(arr[0], '__proto__'), false);
      assert.equal(Object.hasOwn(arr[0], 'constructor'), false);
      assert.equal(Object.hasOwn(arr[0].nested, 'prototype'), false);
    }
    assert.equal(/** @type {any} */ ({}).polluted, undefined);
    assert.equal(/** @type {any} */ ({}).hacked, undefined);
  });

  it('[L-4] MySQL wire decoder strips __proto__/constructor/prototype from MYSQL_TYPE_JSON in both text and binary rows', async () => {
    const rawJson = '{"ok":2,"__proto__":{"polluted":true},"constructor":{"evil":1},"nested":{"prototype":{"bad":1},"keep":"yes"}}';
    const jsonBuf = Buffer.from(rawJson, 'utf8');
    const MYSQL_TYPE_JSON = 0xf5;

    const srv = await startMockMysql({
      onQuery({ send, seq }) {
        let s = seq;
        send(lenencInt(1), s++);
        send(mysqlColDef({ name: 'doc', type: MYSQL_TYPE_JSON }), s++);
        send(lenencStr(jsonBuf), s++);
        send(mysqlOk(0, 0, SERVER_STATUS_AUTOCOMMIT, 0xfe), s++);
      },
      onStmtPrepare({ sql, send, seq, stmts, allocStmtId }) {
        const id = allocStmtId();
        stmts.set(id, sql);
        const paramCount = (sql.match(/\?/g) || []).length;
        const ok = Buffer.alloc(12);
        ok[0] = 0x00;
        ok.writeUInt32LE(id, 1);
        ok.writeUInt16LE(1, 5); // 1 result column
        ok.writeUInt16LE(paramCount, 7);
        let s = seq;
        send(ok, s++);
        for (let i = 0; i < paramCount; i++) send(mysqlColDef({ name: '?', type: 0xfd }), s++);
        send(mysqlColDef({ name: 'doc', type: MYSQL_TYPE_JSON }), s++);
      },
      onStmtExecute({ send, seq }) {
        let s = seq;
        send(lenencInt(1), s++);
        send(mysqlColDef({ name: 'doc', type: MYSQL_TYPE_JSON }), s++);
        // Binary row: 0x00 header + 1-byte NULL bitmap (0x00 = not null) + lenenc JSON string
        send(Buffer.concat([Buffer.from([0x00, 0x00]), lenencStr(jsonBuf)]), s++);
        send(mysqlOk(0, 0, SERVER_STATUS_AUTOCOMMIT, 0xfe), s++);
      },
    });

    const driver = createMysqlDriver({ host: srv.host, port: srv.port, user: 'root', database: 'db' });
    try {
      await driver.connect();

      // Text protocol row (no params -> COM_QUERY)
      const textRes = await driver.query('SELECT doc FROM items');
      const textDoc = textRes.rows[0].doc;
      assert.equal(textDoc.ok, 2);
      assert.equal(textDoc.nested.keep, 'yes');
      assert.equal(Object.hasOwn(textDoc, '__proto__'), false);
      assert.equal(Object.hasOwn(textDoc, 'constructor'), false);
      assert.equal(Object.hasOwn(textDoc.nested, 'prototype'), false);

      // Binary protocol row (with param -> COM_STMT_PREPARE + COM_STMT_EXECUTE)
      const binRes = await driver.query('SELECT doc FROM items WHERE id = ?', [1]);
      const binDoc = binRes.rows[0].doc;
      assert.equal(binDoc.ok, 2);
      assert.equal(binDoc.nested.keep, 'yes');
      assert.equal(Object.hasOwn(binDoc, '__proto__'), false);
      assert.equal(Object.hasOwn(binDoc, 'constructor'), false);
      assert.equal(Object.hasOwn(binDoc.nested, 'prototype'), false);
    } finally {
      await driver.close();
      await srv.close();
    }
  });
});
