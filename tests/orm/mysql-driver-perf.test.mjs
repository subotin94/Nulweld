// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';

import {
  createMysqlDriver,
  MysqlError,
  parseMysqlConnectionString,
  computeMysqlNativeAuth,
} from '../../packages/orm/drivers/mysql-driver.js';

// ---------------------------------------------------------------------------
// Minimal Zero-Dep Ephemeral MySQL 8 Wire Mock for Cache / Perf / Edge Tests
// ---------------------------------------------------------------------------

const CLIENT_PROTOCOL_41 = 0x00000200;
const CLIENT_TRANSACTIONS = 0x00002000;
const CLIENT_SECURE_CONNECTION = 0x00008000;
const CLIENT_PLUGIN_AUTH = 0x00080000;
const CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA = 0x00200000;
const CLIENT_DEPRECATE_EOF = 0x01000000;
const SERVER_STATUS_AUTOCOMMIT = 0x0002;
const SERVER_STATUS_IN_TRANS = 0x0001;

/** @param {number} v */
function lenencInt(v) {
  if (v < 0xfb) return Buffer.from([v]);
  if (v < 0x10000) {
    const b = Buffer.allocUnsafe(3);
    b[0] = 0xfc;
    b.writeUInt16LE(v, 1);
    return b;
  }
  if (v < 0x1000000) {
    const b = Buffer.allocUnsafe(4);
    b[0] = 0xfd;
    b[1] = v & 0xff;
    b[2] = (v >>> 8) & 0xff;
    b[3] = (v >>> 16) & 0xff;
    return b;
  }
  const b = Buffer.allocUnsafe(9);
  b[0] = 0xfe;
  b.writeBigUInt64LE(BigInt(v), 1);
  return b;
}

/** @param {string | Buffer} s */
function lenencStr(s) {
  const b = Buffer.isBuffer(s) ? s : Buffer.from(s, 'utf8');
  return Buffer.concat([lenencInt(b.length), b]);
}

/** @param {Buffer} buf @param {number} offset */
function readLenencInt(buf, offset) {
  const f = buf[offset];
  if (f < 0xfb) return { value: f, nextOffset: offset + 1 };
  if (f === 0xfc) return { value: buf.readUInt16LE(offset + 1), nextOffset: offset + 3 };
  if (f === 0xfd) return { value: buf[offset + 1] | (buf[offset + 2] << 8) | (buf[offset + 3] << 16), nextOffset: offset + 4 };
  if (f === 0xfe) return { value: Number(buf.readBigUInt64LE(offset + 1)), nextOffset: offset + 9 };
  return { value: 0, nextOffset: offset + 1 };
}

/** @param {Buffer} payload @param {number} seq */
function mysqlFrame(payload, seq) {
  const parts = [];
  let s = seq & 0xff;
  let off = 0;
  do {
    const sz = Math.min(payload.length - off, 0xffffff);
    const hdr = Buffer.allocUnsafe(4);
    hdr[0] = sz & 0xff;
    hdr[1] = (sz >>> 8) & 0xff;
    hdr[2] = (sz >>> 16) & 0xff;
    hdr[3] = s;
    s = (s + 1) & 0xff;
    parts.push(hdr);
    if (sz > 0) parts.push(payload.subarray(off, off + sz));
    off += sz;
    if (sz === 0xffffff && off === payload.length) {
      parts.push(Buffer.from([0, 0, 0, s]));
      s = (s + 1) & 0xff;
    }
  } while (off < payload.length);
  return { buf: Buffer.concat(parts), nextSeq: s };
}

/** @param {number} [affected] @param {number} [insertId] @param {number} [status] @param {number} [header] */
function okPacket(affected = 0, insertId = 0, status = SERVER_STATUS_AUTOCOMMIT, header = 0x00) {
  const tail = Buffer.alloc(4);
  tail.writeUInt16LE(status, 0);
  tail.writeUInt16LE(0, 2);
  return Buffer.concat([Buffer.from([header]), lenencInt(affected), lenencInt(insertId), tail]);
}

/** @param {number} errno @param {string} sqlState @param {string} message */
function errPacket(errno, sqlState, message) {
  const hdr = Buffer.allocUnsafe(3);
  hdr[0] = 0xff;
  hdr.writeUInt16LE(errno, 1);
  return Buffer.concat([hdr, Buffer.from('#' + sqlState, 'ascii'), Buffer.from(message, 'utf8')]);
}

/** @param {{ name: string, type: number, charset?: number, flags?: number, decimals?: number, length?: number }} col */
function colDefPacket(col) {
  const fixed = Buffer.alloc(12);
  fixed.writeUInt16LE(col.charset ?? 45, 0);
  fixed.writeUInt32LE(col.length ?? 255, 2);
  fixed[6] = col.type;
  fixed.writeUInt16LE(col.flags ?? 0, 7);
  fixed[9] = col.decimals ?? 0;
  return Buffer.concat([
    lenencStr('def'),
    lenencStr('testdb'),
    lenencStr('tbl'),
    lenencStr('tbl'),
    lenencStr(col.name),
    lenencStr(col.name),
    Buffer.from([0x0c]),
    fixed,
  ]);
}

/**
 * Start a mock MySQL server that tracks prepared statement lifecycle (prepare/execute/close/open counts).
 * @param {object} [opts]
 */
async function startPerfMockMysqlServer(opts = {}) {
  const {
    password = 'secret',
    maxServerPreparedStmts = 10_000,
    onQuery = null,
    onStmtPrepare = null,
    onStmtExecute = null,
  } = opts;

  /** @type {Set<net.Socket>} */
  const openSockets = new Set();
  /** @type {Array<{ stmtId: number, sql: string, connId: number }>} */
  const preparedLog = [];
  /** @type {Array<{ stmtId: number, sql: string, params: any[], connId: number }>} */
  const executedLog = [];
  /** @type {Array<{ stmtId: number, connId: number }>} */
  const closedLog = [];
  /** @type {Map<number, { sql: string, numParams: number, connId: number }>} */
  const globalOpenStmts = new Map();
  let peakOpenStmts = 0;
  let totalConnections = 0;
  let nextConnId = 1;
  let nextStmtId = 1;

  /** @param {net.Socket} sock @param {Buffer} payload @param {number} seq */
  const sendPkt = (sock, payload, seq) => {
    if (sock.destroyed) return (seq + 1) & 0xff;
    const { buf, nextSeq } = mysqlFrame(payload, seq);
    sock.write(buf);
    return nextSeq;
  };

  /**
   * @param {net.Socket} sock
   * @param {Array<{ name: string, type: number, charset?: number, flags?: number }>} cols
   * @param {Buffer[]} rowPayloads
   * @param {number} seq
   * @param {number} statusFlags
   */
  const sendResultSet = (sock, cols, rowPayloads, seq, statusFlags) => {
    // Coalesce entire result set into one write (realistic localhost MySQL framing)
    const frames = [];
    let s = seq & 0xff;
    const push = (/** @type {Buffer} */ p) => {
      const f = mysqlFrame(p, s);
      frames.push(f.buf);
      s = f.nextSeq;
    };
    push(lenencInt(cols.length));
    for (const col of cols) push(colDefPacket(col));
    for (const row of rowPayloads) push(row);
    push(okPacket(0, 0, statusFlags, 0xfe));
    if (!sock.destroyed) sock.write(Buffer.concat(frames));
    return s;
  };

  /** @param {Buffer} pkt @param {number} numParams */
  const decodeExecParams = (pkt, numParams) => {
    if (numParams === 0) return [];
    let pos = 10;
    const nullBitmapLen = Math.floor((numParams + 7) / 8);
    const nullBitmap = pkt.subarray(pos, pos + nullBitmapLen);
    pos += nullBitmapLen;
    assert.equal(pkt[pos++], 1);
    const types = [];
    for (let i = 0; i < numParams; i++) {
      types.push({ type: pkt[pos], unsigned: pkt[pos + 1] });
      pos += 2;
    }
    const values = [];
    for (let i = 0; i < numParams; i++) {
      if ((nullBitmap[Math.floor(i / 8)] & (1 << (i % 8))) !== 0) {
        values.push(null);
        continue;
      }
      const { type, unsigned } = types[i];
      if (type === 0x01) {
        values.push(pkt[pos++]);
      } else if (type === 0x03) {
        values.push(pkt.readInt32LE(pos)); pos += 4;
      } else if (type === 0x05) {
        values.push(pkt.readDoubleLE(pos)); pos += 8;
      } else if (type === 0x08) {
        values.push(unsigned ? pkt.readBigUInt64LE(pos) : pkt.readBigInt64LE(pos)); pos += 8;
      } else if (type === 0x0c) {
        const len = pkt[pos++];
        const y = pkt.readUInt16LE(pos);
        const mo = pkt[pos + 2] - 1;
        const d = pkt[pos + 3];
        const h = len >= 7 ? pkt[pos + 4] : 0;
        const mi = len >= 7 ? pkt[pos + 5] : 0;
        const se = len >= 7 ? pkt[pos + 6] : 0;
        const ms = len >= 11 ? Math.floor(pkt.readUInt32LE(pos + 7) / 1000) : 0;
        pos += len;
        values.push(new Date(Date.UTC(y, mo, d, h, mi, se, ms)));
      } else if (type === 0xfc) {
        const r = readLenencInt(pkt, pos);
        values.push(Buffer.from(pkt.subarray(r.nextOffset, r.nextOffset + r.value)));
        pos = r.nextOffset + r.value;
      } else {
        const r = readLenencInt(pkt, pos);
        values.push(pkt.subarray(r.nextOffset, r.nextOffset + r.value).toString('utf8'));
        pos = r.nextOffset + r.value;
      }
    }
    return values;
  };

  const server = net.createServer((sock) => {
    sock.setNoDelay(true);
    totalConnections++;
    const connId = nextConnId++;
    openSockets.add(sock);

    const scramble = Buffer.alloc(20, 0x41);
    const serverCaps =
      0x00000001 |
      0x00000002 |
      0x00000004 |
      0x00000008 |
      CLIENT_PROTOCOL_41 |
      CLIENT_TRANSACTIONS |
      CLIENT_SECURE_CONNECTION |
      CLIENT_PLUGIN_AUTH |
      CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA |
      CLIENT_DEPRECATE_EOF;

    let statusFlags = SERVER_STATUS_AUTOCOMMIT;
    let authed = false;
    /** @type {Set<number>} */
    const connStmtIds = new Set();

    const hsBody = Buffer.concat([
      Buffer.from([10]),
      Buffer.from('8.0.43-perf-mock\0', 'utf8'),
      (() => { const b = Buffer.allocUnsafe(4); b.writeUInt32LE(connId, 0); return b; })(),
      scramble.subarray(0, 8),
      Buffer.from([0x00]),
      (() => { const b = Buffer.allocUnsafe(2); b.writeUInt16LE(serverCaps & 0xffff, 0); return b; })(),
      Buffer.from([45]),
      (() => { const b = Buffer.allocUnsafe(2); b.writeUInt16LE(statusFlags, 0); return b; })(),
      (() => { const b = Buffer.allocUnsafe(2); b.writeUInt16LE((serverCaps >>> 16) & 0xffff, 0); return b; })(),
      Buffer.from([21]),
      Buffer.alloc(10),
      scramble.subarray(8, 20),
      Buffer.from([0x00]),
      Buffer.from('mysql_native_password\0', 'utf8'),
    ]);
    sendPkt(sock, hsBody, 0);

    let buf = Buffer.alloc(0);

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf[0] | (buf[1] << 8) | (buf[2] << 16);
        const seq = buf[3];
        if (buf.length < 4 + len) return;
        const payload = Buffer.from(buf.subarray(4, 4 + len));
        buf = buf.subarray(4 + len);
        const nextSeq = (seq + 1) & 0xff;

        if (!authed) {
          const clientCaps = payload.readUInt32LE(0);
          let pos = payload.indexOf(0, 32) + 1;
          let authData;
          if ((clientCaps & CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA) !== 0) {
            const r = readLenencInt(payload, pos);
            authData = payload.subarray(r.nextOffset, r.nextOffset + r.value);
          } else {
            const aLen = payload[pos++];
            authData = payload.subarray(pos, pos + aLen);
          }
          const expected = computeMysqlNativeAuth(password, scramble);
          if (authData.length === expected.length && crypto.timingSafeEqual(authData, expected)) {
            authed = true;
            sendPkt(sock, okPacket(0, 0, statusFlags), nextSeq);
          } else {
            sendPkt(sock, errPacket(1045, '28000', 'Access denied'), nextSeq);
            sock.end();
          }
          continue;
        }

        const cmd = payload[0];
        if (cmd === 0x01 /* COM_QUIT */) {
          sock.end();
          return;
        }
        if (cmd === 0x0e /* COM_PING */) {
          sendPkt(sock, okPacket(0, 0, statusFlags), nextSeq);
          continue;
        }
        if (cmd === 0x03 /* COM_QUERY */) {
          const sql = payload.subarray(1).toString('utf8');
          if (onQuery) {
            const handled = onQuery({
              sql,
              connId,
              seq: nextSeq,
              statusFlags,
              sendPkt: (/** @type {Buffer} */ p, /** @type {number} */ s) => sendPkt(sock, p, s),
              sendResultSet: (/** @type {any} */ cols, /** @type {Buffer[]} */ rows) =>
                sendResultSet(sock, cols, rows, nextSeq, statusFlags),
            });
            if (handled) continue;
          }
          const upper = sql.trim().toUpperCase();
          if (upper === 'START TRANSACTION') {
            statusFlags |= SERVER_STATUS_IN_TRANS;
            sendPkt(sock, okPacket(0, 0, statusFlags), nextSeq);
          } else if (upper === 'COMMIT' || upper === 'ROLLBACK') {
            statusFlags &= ~SERVER_STATUS_IN_TRANS;
            sendPkt(sock, okPacket(0, 0, statusFlags), nextSeq);
          } else if (
            upper.startsWith('CREATE ') ||
            upper.startsWith('ALTER ') ||
            upper.startsWith('DROP ') ||
            upper.startsWith('TRUNCATE ') ||
            upper.startsWith('USE ') ||
            upper.startsWith('/*')
          ) {
            sendPkt(sock, okPacket(0, 0, statusFlags), nextSeq);
          } else {
            sendResultSet(sock, [{ name: 'ok', type: 0x03 }], [lenencStr('1')], nextSeq, statusFlags);
          }
          continue;
        }
        if (cmd === 0x16 /* COM_STMT_PREPARE */) {
          const sql = payload.subarray(1).toString('utf8');
          if (onStmtPrepare) {
            const handled = onStmtPrepare({
              sql,
              connId,
              seq: nextSeq,
              statusFlags,
              openStmtCount: globalOpenStmts.size,
              sendPkt: (/** @type {Buffer} */ p, /** @type {number} */ s) => sendPkt(sock, p, s),
            });
            if (handled) continue;
          }
          if (globalOpenStmts.size >= maxServerPreparedStmts) {
            sendPkt(
              sock,
              errPacket(1461, '42000', "Can't create more than max_prepared_stmt_count statements"),
              nextSeq
            );
            continue;
          }
          const stmtId = nextStmtId++;
          const numParams = (sql.match(/\?/g) || []).length;
          const numCols = sql.trim().toUpperCase().startsWith('SELECT') ? 1 : 0;
          globalOpenStmts.set(stmtId, { sql, numParams, connId });
          connStmtIds.add(stmtId);
          if (globalOpenStmts.size > peakOpenStmts) peakOpenStmts = globalOpenStmts.size;
          preparedLog.push({ stmtId, sql, connId });

          const prepOk = Buffer.alloc(12);
          prepOk[0] = 0x00;
          prepOk.writeUInt32LE(stmtId, 1);
          prepOk.writeUInt16LE(numCols, 5);
          prepOk.writeUInt16LE(numParams, 7);
          let s = sendPkt(sock, prepOk, nextSeq);
          for (let i = 0; i < numParams; i++) {
            s = sendPkt(sock, colDefPacket({ name: '?', type: 0xfd }), s);
          }
          for (let i = 0; i < numCols; i++) {
            s = sendPkt(sock, colDefPacket({ name: 'val', type: 0x03 }), s);
          }
          continue;
        }
        if (cmd === 0x17 /* COM_STMT_EXECUTE */) {
          const stmtId = payload.readUInt32LE(1);
          const meta = globalOpenStmts.get(stmtId);
          if (!meta || meta.connId !== connId) {
            sendPkt(sock, errPacket(1243, 'HY000', `Unknown prepared statement handler (${stmtId})`), nextSeq);
            continue;
          }
          const params = decodeExecParams(payload, meta.numParams);
          executedLog.push({ stmtId, sql: meta.sql, params, connId });

          if (onStmtExecute) {
            const handled = onStmtExecute({
              sql: meta.sql,
              stmtId,
              params,
              connId,
              seq: nextSeq,
              statusFlags,
              sendPkt: (/** @type {Buffer} */ p, /** @type {number} */ s) => sendPkt(sock, p, s),
              sendResultSet: (/** @type {any} */ cols, /** @type {Buffer[]} */ rows) =>
                sendResultSet(sock, cols, rows, nextSeq, statusFlags),
            });
            if (handled) continue;
          }

          const cols = [{ name: 'val', type: 0x03 }];
          const row = Buffer.alloc(6);
          row[0] = 0x00;
          row[1] = 0x00;
          row.writeInt32LE(typeof params[0] === 'number' ? params[0] : params.length, 2);
          sendResultSet(sock, cols, [row], nextSeq, statusFlags);
          continue;
        }
        if (cmd === 0x19 /* COM_STMT_CLOSE */) {
          const stmtId = payload.readUInt32LE(1);
          globalOpenStmts.delete(stmtId);
          connStmtIds.delete(stmtId);
          closedLog.push({ stmtId, connId });
          continue;
        }
      }
    });

    sock.on('error', () => {});
    sock.on('close', () => {
      openSockets.delete(sock);
      for (const sid of connStmtIds) {
        globalOpenStmts.delete(sid);
      }
      connStmtIds.clear();
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const addr = /** @type {net.AddressInfo} */ (server.address());

  return {
    host: '127.0.0.1',
    port: addr.port,
    preparedLog,
    executedLog,
    closedLog,
    globalOpenStmts,
    get peakOpenStmts() { return peakOpenStmts; },
    get totalConnections() { return totalConnections; },
    dropStmtOnServer(/** @type {number} */ stmtId) {
      globalOpenStmts.delete(stmtId);
    },
    destroyAllSockets() {
      for (const s of openSockets) s.destroy();
    },
    async close() {
      for (const s of openSockets) s.destroy();
      await new Promise((r) => server.close(() => r(undefined)));
    },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('MysqlDriver prepared statement LRU cache, eviction, recovery & hot-path parity', () => {
  it('caches prepared statements per connection (1 prepare for N executes), sends COM_STMT_CLOSE on teardown, and supports maxCachedStatements=0 & URI parsing', async () => {
    // 1. URI option parsing & validation
    const parsed1 = parseMysqlConnectionString('mysql://u:p@127.0.0.1:3306/db?maxCachedStatements=64');
    assert.equal(parsed1.maxCachedStatements, 64);
    const parsed2 = parseMysqlConnectionString('mysql://u:p@127.0.0.1:3306/db?maxPreparedStatements=0');
    assert.equal(parsed2.maxCachedStatements, 0);
    assert.throws(() => parseMysqlConnectionString('mysql://u:p@127.0.0.1:3306/db?maxCachedStatements=-1'), RangeError);
    assert.throws(() => createMysqlDriver({ maxCachedStatements: -1 }), RangeError);
    assert.throws(() => createMysqlDriver({ maxCachedStatements: 1.5 }), RangeError);

    // 2. Cached reuse across 10 parameterized calls on max=1 pool
    const srv = await startPerfMockMysqlServer();
    const driver = createMysqlDriver({
      host: srv.host,
      port: srv.port,
      user: 'u',
      password: 'secret',
      max: 1,
    });
    try {
      for (let i = 1; i <= 10; i++) {
        const res = await driver.query('SELECT ? AS val', [i * 10]);
        assert.equal(res.rows[0].val, i * 10);
      }
      assert.equal(srv.preparedLog.length, 1, 'Repeated parameterized SQL must prepare only once');
      assert.equal(srv.executedLog.length, 10);
      const stmtId = srv.preparedLog[0].stmtId;
      assert.ok(srv.executedLog.every((e) => e.stmtId === stmtId));
      assert.equal(driver.statementCacheSize, 1);
      assert.equal(srv.closedLog.length, 0);

      // Graceful teardown sends COM_STMT_CLOSE before COM_QUIT
      await driver.close();
      assert.equal(driver.statementCacheSize, 0);
      assert.equal(srv.closedLog.length, 1);
      assert.equal(srv.closedLog[0].stmtId, stmtId);
      assert.equal(srv.globalOpenStmts.size, 0);
    } finally {
      await driver.close();
      await srv.close();
    }

    // 3. maxCachedStatements: 0 disables caching and closes immediately every time
    const srv0 = await startPerfMockMysqlServer();
    const uncached = createMysqlDriver({
      host: srv0.host,
      port: srv0.port,
      user: 'u',
      password: 'secret',
      max: 1,
      maxCachedStatements: 0,
    });
    try {
      await uncached.query('SELECT ? AS val', [1]);
      await uncached.query('SELECT ? AS val', [2]);
      await uncached.ping();
      assert.equal(uncached.statementCacheSize, 0);
      assert.equal(srv0.preparedLog.length, 2);
      assert.equal(srv0.closedLog.length, 2);
    } finally {
      await uncached.close();
      await srv0.close();
    }
  });

  it('enforces strict LRU eviction with COM_STMT_CLOSE so server max_prepared_stmt_count never leaks', async () => {
    const srv = await startPerfMockMysqlServer();
    const driver = createMysqlDriver({
      host: srv.host,
      port: srv.port,
      user: 'u',
      password: 'secret',
      max: 1,
      maxCachedStatements: 3,
    });
    try {
      const q1 = 'SELECT ? AS q1';
      const q2 = 'SELECT ? AS q2';
      const q3 = 'SELECT ? AS q3';
      const q4 = 'SELECT ? AS q4';

      await driver.query(q1, [1]);
      await driver.query(q2, [2]);
      await driver.query(q3, [3]);
      assert.equal(srv.preparedLog.length, 3);
      assert.equal(driver.statementCacheSize, 3);
      assert.equal(srv.closedLog.length, 0);

      const id1 = srv.preparedLog[0].stmtId;
      const id2 = srv.preparedLog[1].stmtId;
      const id3 = srv.preparedLog[2].stmtId;

      // Touch q1 -> LRU order becomes [q2, q3, q1]
      await driver.query(q1, [11]);
      assert.equal(srv.preparedLog.length, 3, 'q1 must be a cache hit');

      // Insert q4 -> must evict q2 (oldest), keeping q1 and q3
      await driver.query(q4, [4]);
      await driver.ping();
      assert.equal(srv.preparedLog.length, 4);
      assert.equal(driver.statementCacheSize, 3);
      assert.deepEqual(
        srv.closedLog.map((c) => c.stmtId),
        [id2],
        'LRU eviction must close q2, not refreshed q1'
      );

      // q1 and q3 remain cache hits
      await driver.query(q1, [12]);
      await driver.query(q3, [33]);
      assert.equal(srv.preparedLog.length, 4);
      assert.equal(srv.executedLog[srv.executedLog.length - 2].stmtId, id1);
      assert.equal(srv.executedLog[srv.executedLog.length - 1].stmtId, id3);

      // Churn 40 distinct SQL templates -> open statement count on server stays bounded at <= 3!
      for (let i = 0; i < 40; i++) {
        const res = await driver.query(`SELECT ? AS churn_${i}`, [i]);
        assert.equal(res.rows[0].val, i);
      }
      await driver.ping();
      assert.equal(driver.statementCacheSize, 3);
      assert.equal(srv.globalOpenStmts.size, 3);
      assert.ok(srv.peakOpenStmts <= 4, `Server open statements peaked at ${srv.peakOpenStmts}, expected <= 4`);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('evicts and transparently retries once on ER_UNKNOWN_STMT_HANDLER (1243) and ER_NEED_REPREPARE (1615), and flushes on ER_MAX_PREPARED_STMT_COUNT_REACHED (1461)', async () => {
    let forceNeedReprepareStmtId = -1;
    let alwaysFail1243Sql = '';
    const srv = await startPerfMockMysqlServer({
      maxServerPreparedStmts: 4,
      onStmtExecute({ sql, stmtId, sendPkt, seq }) {
        if (sql === alwaysFail1243Sql) {
          srv.dropStmtOnServer(stmtId);
          sendPkt(errPacket(1243, 'HY000', 'Unknown prepared statement handler'), seq);
          return true;
        }
        if (stmtId === forceNeedReprepareStmtId) {
          forceNeedReprepareStmtId = -1;
          sendPkt(errPacket(1615, 'HY000', 'Prepared statement needs to be re-prepared'), seq);
          return true;
        }
        return false;
      },
    });
    const driver = createMysqlDriver({
      host: srv.host,
      port: srv.port,
      user: 'u',
      password: 'secret',
      max: 1,
      maxCachedStatements: 10,
    });

    try {
      // 1. ER_UNKNOWN_STMT_HANDLER (1243): drop cached stmt on server -> auto-reprepare & succeed!
      const sqlA = 'SELECT ? AS retry_1243';
      assert.equal((await driver.query(sqlA, [7])).rows[0].val, 7);
      const firstIdA = srv.preparedLog[0].stmtId;
      srv.dropStmtOnServer(firstIdA);

      const retriedA = await driver.query(sqlA, [8]);
      assert.equal(retriedA.rows[0].val, 8);
      assert.equal(srv.preparedLog.length, 2, '1243 must trigger exactly one transparent re-prepare');
      const secondIdA = srv.preparedLog[1].stmtId;
      assert.notEqual(secondIdA, firstIdA);

      // Next call reuses the refreshed statement handle
      assert.equal((await driver.query(sqlA, [9])).rows[0].val, 9);
      assert.equal(srv.preparedLog.length, 2);

      // 2. ER_NEED_REPREPARE (1615): closes stale stmt, re-prepares, and succeeds!
      forceNeedReprepareStmtId = secondIdA;
      const closedBefore1615 = srv.closedLog.length;
      const retried1615 = await driver.query(sqlA, [10]);
      assert.equal(retried1615.rows[0].val, 10);
      await driver.ping();
      assert.equal(srv.preparedLog.length, 3);
      assert.ok(
        srv.closedLog.slice(closedBefore1615).some((c) => c.stmtId === secondIdA),
        '1615 must send COM_STMT_CLOSE for the stale statement handle'
      );

      // 3. Persistent 1243 fails cleanly after 1 retry (no infinite loop!)
      const sqlBad = 'SELECT ? AS always_1243';
      await driver.query(sqlBad, [1]); // cache it first
      const preparesBeforeBad = srv.preparedLog.length;
      alwaysFail1243Sql = sqlBad;
      await assert.rejects(
        () => driver.query(sqlBad, [2]),
        (err) => err instanceof MysqlError && err.errno === 1243 && err.code === 'ER_UNKNOWN_STMT_HANDLER'
      );
      assert.equal(srv.preparedLog.length, preparesBeforeBad + 1, 'Retry must be strictly bounded to 1 attempt');
      alwaysFail1243Sql = '';

      // 4. ER_MAX_PREPARED_STMT_COUNT_REACHED (1461): server cap is 4; filling to 4 then preparing a 5th flushes cache & succeeds!
      driver.clearStatementCache();
      await driver.ping();
      assert.equal(driver.statementCacheSize, 0);
      await driver.query('SELECT ? AS cap_1', [1]);
      await driver.query('SELECT ? AS cap_2', [2]);
      await driver.query('SELECT ? AS cap_3', [3]);
      await driver.query('SELECT ? AS cap_4', [4]);
      assert.equal(driver.statementCacheSize, 4);
      const closedBefore1461 = srv.closedLog.length;
      const cap5 = await driver.query('SELECT ? AS cap_5', [5]);
      assert.equal(cap5.rows[0].val, 5);
      await driver.ping();
      assert.equal(driver.statementCacheSize, 1, 'After 1461 flush + retry, only the new statement should be cached');
      assert.equal(srv.closedLog.length, closedBefore1461 + 4, 'All 4 prior cached statements must be closed on 1461 flush');
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('invalidates cached statements on DDL text queries, explicit clearStatementCache(), and connection reset', async () => {
    const srv = await startPerfMockMysqlServer();
    const driver = createMysqlDriver({
      host: srv.host,
      port: srv.port,
      user: 'u',
      password: 'secret',
      max: 2,
    });
    try {
      // Cache statement on conn 1
      await driver.query('SELECT ? AS ddl_test', [42]);
      assert.equal(driver.statementCacheSize, 1);

      // Non-DDL text queries (START TRANSACTION / COMMIT / SELECT 1) keep cache intact
      const conn = await driver.acquireConnection();
      await conn.begin();
      await conn.query('SELECT 1');
      await conn.commit();
      await driver.releaseConnection(conn);
      assert.equal(driver.statementCacheSize, 1);

      // DDL with leading SQL comment invalidates cache and sends COM_STMT_CLOSE
      const closedBeforeDdl = srv.closedLog.length;
      await driver.execute('/* schema migration */ ALTER TABLE items ADD COLUMN x INT');
      await driver.ping();
      assert.equal(driver.statementCacheSize, 0);
      assert.equal(srv.closedLog.length, closedBeforeDdl + 1);

      // Explicit driver.clearStatementCache() flushes both idle AND checked-out connections!
      const c1 = await driver.acquireConnection();
      const c2 = await driver.acquireConnection();
      await c1.query('SELECT ? AS active_c1', [1]);
      await c2.query('SELECT ? AS active_c2', [2]);
      await driver.releaseConnection(c1); // c1 is now idle, c2 is still active
      assert.equal(driver.statementCacheSize, 2);

      driver.clearStatementCache();
      // Idle c1 flushed immediately; active c2 flushes before its next prepared query
      assert.equal(driver.statementCacheSize, 1);
      const preparesBeforeC2 = srv.preparedLog.length;
      await c2.query('SELECT ? AS active_c2', [3]);
      assert.equal(srv.preparedLog.length, preparesBeforeC2 + 1, 'Active connection must re-prepare after clearStatementCache()');
      await driver.releaseConnection(c2);

      // Connection reset / broken socket clears cache and transparently reconnects
      srv.destroyAllSockets();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(driver.statementCacheSize, 0);
      const afterReset = await driver.query('SELECT ? AS active_c2', [99]);
      assert.equal(afterReset.rows[0].val, 99);
      assert.equal(driver.statementCacheSize, 1);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('reuses cached column definitions safely, detects dynamic column changes (including __proto__), and skips caching giant SQL', async () => {
    let callNum = 0;
    const srv = await startPerfMockMysqlServer({
      onStmtExecute({ sql, sendResultSet }) {
        if (!sql.includes('DYNAMIC_COLS')) return false;
        callNum++;
        if (callNum <= 2) {
          const cols = [
            { name: 'id', type: 0x03 },
            { name: 'label', type: 0xfd, charset: 45 },
          ];
          const row = Buffer.concat([
            Buffer.from([0x00, 0x00]),
            (() => { const b = Buffer.allocUnsafe(4); b.writeInt32LE(callNum, 0); return b; })(),
            lenencStr(`row-${callNum}`),
          ]);
          sendResultSet(cols, [row]);
          return true;
        }
        // Call 3: same stmtId returns DIFFERENT columns including __proto__!
        const cols = [
          { name: '__proto__', type: 0xfd, charset: 45 },
          { name: 'extra', type: 0x03 },
        ];
        const row = Buffer.concat([
          Buffer.from([0x00, 0x00]),
          lenencStr('guarded'),
          (() => { const b = Buffer.allocUnsafe(4); b.writeInt32LE(777, 0); return b; })(),
        ]);
        sendResultSet(cols, [row]);
        return true;
      },
    });
    const driver = createMysqlDriver({ host: srv.host, port: srv.port, user: 'u', password: 'secret', max: 1 });
    try {
      const r1 = await driver.query('SELECT ? -- DYNAMIC_COLS', [1]);
      assert.deepEqual(r1.rows, [{ id: 1, label: 'row-1' }]);
      // Mutate returned fields array to confirm cached metadata is isolated
      r1.fields?.push(/** @type {any} */ ({ name: 'mutated' }));

      const r2 = await driver.query('SELECT ? -- DYNAMIC_COLS', [2]);
      assert.deepEqual(r2.rows, [{ id: 2, label: 'row-2' }]);
      assert.equal(r2.fields?.length, 2, 'Mutating previous result.fields must not corrupt cached fields');

      // Call 3 changes wire ColumnDefinition41 bytes for the same cached statement
      const r3 = await driver.query('SELECT ? -- DYNAMIC_COLS', [3]);
      assert.equal(Object.getOwnPropertyDescriptor(r3.rows[0], '__proto__')?.value, 'guarded');
      assert.equal(r3.rows[0].extra, 777);
      assert.equal(({}).constructor, Object, 'Object.prototype must not be polluted');

      // Oversized SQL (> 64 KiB) bypasses statement cache and closes immediately
      const giantSql = `SELECT ? AS v /* ${'x'.repeat(70_000)} */`;
      const closedBeforeGiant = srv.closedLog.length;
      const giantRes = await driver.query(giantSql, [123]);
      assert.equal(giantRes.rows[0].v ?? giantRes.rows[0].val, 123);
      await driver.ping();
      assert.equal(srv.closedLog.length, closedBeforeGiant + 1, 'Oversized SQL must not be retained in cache');
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('decodes 64-bit signed/unsigned LONGLONG boundaries, text dates, all binary param types, and concurrent pool bursts accurately', async () => {
    const srv = await startPerfMockMysqlServer({
      onQuery({ sql, sendResultSet }) {
        if (!sql.includes('TEXT_DATES')) return false;
        const cols = [
          { name: 'd_plain', type: 0x0a },
          { name: 'dt_sec', type: 0x0c },
          { name: 'dt_ms1', type: 0x0c },
          { name: 'dt_us6', type: 0x0c },
          { name: 'dt_iso', type: 0x0c },
          { name: 'dt_zero', type: 0x0c },
          { name: 'dt_early', type: 0x0c },
          { name: 'll_safe', type: 0x08 },
          { name: 'll_big', type: 0x08 },
        ];
        const row = Buffer.concat([
          lenencStr('2026-07-20'),
          lenencStr('2026-07-20 15:45:10'),
          lenencStr('2026-07-20 15:45:10.5'),
          lenencStr('2026-07-20 15:45:10.250000'),
          lenencStr('2026-07-20T15:45:10.5Z'),
          lenencStr('0000-00-00 00:00:00'),
          lenencStr('0050-06-15 08:09:10'),
          lenencStr('9007199254740991'),
          lenencStr('9007199254740992'),
        ]);
        sendResultSet(cols, [row]);
        return true;
      },
      onStmtExecute({ sql, sendResultSet }) {
        if (!sql.includes('LONGLONG_BOUNDS')) return false;
        const UNSIGNED = 0x0020;
        const cols = [
          { name: 'u_zero', type: 0x08, flags: UNSIGNED },
          { name: 'u_max_safe', type: 0x08, flags: UNSIGNED },
          { name: 'u_over_safe', type: 0x08, flags: UNSIGNED },
          { name: 'u_max64', type: 0x08, flags: UNSIGNED },
          { name: 's_neg1', type: 0x08 },
          { name: 's_min_safe', type: 0x08 },
          { name: 's_under_safe', type: 0x08 },
          { name: 's_min64', type: 0x08 },
        ];
        const mkU = (/** @type {bigint} */ v) => { const b = Buffer.allocUnsafe(8); b.writeBigUInt64LE(v, 0); return b; };
        const mkS = (/** @type {bigint} */ v) => { const b = Buffer.allocUnsafe(8); b.writeBigInt64LE(v, 0); return b; };
        const row = Buffer.concat([
          Buffer.from([0x00, 0x00, 0x00]), // 8 cols -> (8+9)>>3 = 2-byte null bitmap
          mkU(0n),
          mkU(9007199254740991n),
          mkU(9007199254740992n),
          mkU(18446744073709551615n),
          mkS(-1n),
          mkS(-9007199254740991n),
          mkS(-9007199254740992n),
          mkS(-9223372036854775808n),
        ]);
        sendResultSet(cols, [row]);
        return true;
      },
    });
    const driver = createMysqlDriver({
      host: srv.host,
      port: srv.port,
      user: 'u',
      password: 'secret',
      min: 1,
      max: 4,
      idleTimeoutMs: 60,
    });
    try {
      // 1. Text date & LONGLONG parsing parity
      const td = (await driver.query('SELECT TEXT_DATES')).rows[0];
      assert.equal(td.d_plain.toISOString(), '2026-07-20T00:00:00.000Z');
      assert.equal(td.dt_sec.toISOString(), '2026-07-20T15:45:10.000Z');
      assert.equal(td.dt_ms1.toISOString(), '2026-07-20T15:45:10.500Z');
      assert.equal(td.dt_us6.toISOString(), '2026-07-20T15:45:10.250Z');
      assert.equal(td.dt_iso.toISOString(), '2026-07-20T15:45:10.500Z');
      assert.equal(td.dt_zero, null);
      assert.equal(td.dt_early.getUTCFullYear(), 50);
      assert.equal(td.ll_safe, 9007199254740991);
      assert.equal(typeof td.ll_safe, 'number');
      assert.equal(td.ll_big, 9007199254740992n);
      assert.equal(typeof td.ll_big, 'bigint');

      // 2. Binary 64-bit LONGLONG boundaries
      const ll = (await driver.query('SELECT ? -- LONGLONG_BOUNDS', [1])).rows[0];
      assert.equal(ll.u_zero, 0);
      assert.equal(ll.u_max_safe, 9007199254740991);
      assert.equal(typeof ll.u_max_safe, 'number');
      assert.equal(ll.u_over_safe, 9007199254740992n);
      assert.equal(typeof ll.u_over_safe, 'bigint');
      assert.equal(ll.u_max64, 18446744073709551615n);
      assert.equal(ll.s_neg1, -1);
      assert.equal(typeof ll.s_neg1, 'number');
      assert.equal(ll.s_min_safe, -9007199254740991);
      assert.equal(typeof ll.s_min_safe, 'number');
      assert.equal(ll.s_under_safe, -9007199254740992n);
      assert.equal(typeof ll.s_under_safe, 'bigint');
      assert.equal(ll.s_min64, -9223372036854775808n);

      // 3. Invalid param on a CACHED statement rejects with RangeError without evicting cache or breaking socket
      await driver.query('SELECT ? AS keep_cached', [5]);
      const preparesBeforeInvalid = srv.preparedLog.length;
      await assert.rejects(() => driver.query('SELECT ? AS keep_cached', [Number.NaN]), RangeError);
      await assert.rejects(() => driver.query('SELECT ? AS keep_cached', [1, 2]), /expects 1 parameter/);
      const stillCached = await driver.query('SELECT ? AS keep_cached', [6]);
      assert.equal(stillCached.rows[0].val, 6);
      assert.equal(srv.preparedLog.length, preparesBeforeInvalid, 'Invalid call must not evict valid cached stmt');

      // 4. Concurrent burst across pool=4 + pipelined commands on a single connection
      const burst = await Promise.all(
        Array.from({ length: 64 }, (_, i) => driver.query('SELECT ? AS burst_val', [i + 100]))
      );
      for (let i = 0; i < 64; i++) {
        assert.equal(burst[i].rows[0].val, i + 100);
      }

      const conn = await driver.acquireConnection();
      const [p1, p2, p3] = await Promise.all([
        conn.query('SELECT ? AS seq_val', [1001]),
        conn.query('SELECT ? AS seq_val', [1002]),
        conn.query('SELECT ? AS seq_val', [1003]),
      ]);
      assert.equal(p1.rows[0].val, 1001);
      assert.equal(p2.rows[0].val, 1002);
      assert.equal(p3.rows[0].val, 1003);
      await driver.releaseConnection(conn);

      // 5. Shared idle reaper evicts connections above min (1) after idleTimeoutMs (60ms)
      assert.ok(driver.poolStats.total >= 2);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(driver.poolStats.total, 1, 'Idle reaper must shrink pool down to min=1');
      assert.equal(await driver.ping(), true);
    } finally {
      await driver.close();
      await srv.close();
    }
  });
});
