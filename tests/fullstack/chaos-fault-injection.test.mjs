// @ts-check
/**
 * Chaos, Fault-Injection & Zero-Leak Mini-Soak Test Suite
 *
 * 100% zero external dependencies; exercises:
 *  1. MySQL wire fault-injection (mid-query TCP RST, mid-transaction disconnect,
 *     errno 1213 deadlock & errno 1205 lock-wait timeout retries, concurrent
 *     MigrationRunner.up() lock serialization on MySQL GET_LOCK & PG pg_advisory_lock,
 *     plus optional live-MySQL `KILL <CONNECTION_ID()>` recovery gated on `MYSQL_URL`).
 *  2. HTTP/1.1 & WebSocket chaos (Slowloris partial header/body drip, abrupt mid-POST
 *     socket destroy, truncated chunked POST, mid-response TCP RST, and graceful
 *     `app.close('SIGTERM')` under 20 SSE + 20 authenticated WS + active HTTP load).
 *  3. In-process mini-soak (1,000 HTTP + SQLite ORM requests + 50 WS open/close cycles)
 *     verifying 0 leaked WS clients/rooms and bounded heap growth.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Buffer } from 'node:buffer';

import {
  DataSource,
  MigrationRunner,
  col,
  createMysqlDriver,
  defineEntity,
} from '../../packages/orm/index.js';
import {
  MysqlError,
  computeMysqlNativeAuth,
} from '../../packages/orm/drivers/mysql-driver.js';
import {
  NodeHttpAdapter,
  WS_OPCODES,
  computeWebSocketAccept,
  createServer,
  defineController,
  defineGateway,
  defineModule,
  encodeWsFrame,
  route,
  sse,
} from '../../packages/server/index.js';

// ---------------------------------------------------------------------------
// Shared Chaos Helpers
// ---------------------------------------------------------------------------

/**
 * Send a genuine TCP RST when supported by Node 24 (`resetAndDestroy`),
 * falling back to immediate socket destruction.
 * @param {net.Socket} sock
 */
function forceResetSocket(sock) {
  if (!sock || sock.destroyed) return;
  try {
    if (typeof sock.resetAndDestroy === 'function') {
      sock.resetAndDestroy();
      return;
    }
  } catch {
    // fallback below
  }
  try {
    sock.destroy();
  } catch {
    // ignore
  }
}

/**
 * Poll a synchronous predicate until truthy or timeout.
 * @param {() => boolean} pred
 * @param {number} [timeoutMs]
 */
async function waitForCondition(pred, timeoutMs = 1500) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return pred();
}

/**
 * Capture process-level `uncaughtException` and `unhandledRejection` during a chaos block.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<{ result: T, uncaught: unknown[] }>}
 */
async function runTrackingUncaught(fn) {
  /** @type {unknown[]} */
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err);
  const onUnhandled = (err) => uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onUnhandled);
  try {
    const result = await fn();
    // Give microtasks/timers one tick to surface any stray rejections
    await new Promise((r) => setTimeout(r, 15));
    return { result, uncaught };
  } finally {
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onUnhandled);
  }
}

// ---------------------------------------------------------------------------
// In-Process MySQL 8.x Wire Fault-Injection Server (Zero External Deps)
// ---------------------------------------------------------------------------

const CLIENT_PROTOCOL_41 = 0x00000200;
const CLIENT_TRANSACTIONS = 0x00002000;
const CLIENT_SECURE_CONNECTION = 0x00008000;
const CLIENT_PLUGIN_AUTH = 0x00080000;
const CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA = 0x00200000;
const CLIENT_DEPRECATE_EOF = 0x01000000;

const SERVER_STATUS_IN_TRANS = 0x0001;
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
  if (f === 0xfd) {
    return {
      value: buf[offset + 1] | (buf[offset + 2] << 8) | (buf[offset + 3] << 16),
      nextOffset: offset + 4,
    };
  }
  if (f === 0xfe) return { value: Number(buf.readBigUInt64LE(offset + 1)), nextOffset: offset + 9 };
  return { value: 0, nextOffset: offset + 1 };
}

/** @param {Buffer} payload @param {number} seq */
function mysqlFrame(payload, seq) {
  const sz = payload.length;
  const hdr = Buffer.allocUnsafe(4);
  hdr[0] = sz & 0xff;
  hdr[1] = (sz >>> 8) & 0xff;
  hdr[2] = (sz >>> 16) & 0xff;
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

/** @param {number} errno @param {string} sqlState @param {string} message */
function errPacket(errno, sqlState, message) {
  const hdr = Buffer.allocUnsafe(3);
  hdr[0] = 0xff;
  hdr.writeUInt16LE(errno, 1);
  return Buffer.concat([hdr, Buffer.from('#' + sqlState, 'ascii'), Buffer.from(message, 'utf8')]);
}

/** @param {{ name: string, type: number, charset?: number, flags?: number }} colDef */
function colDefPacket(colDef) {
  const fixed = Buffer.alloc(12);
  fixed.writeUInt16LE(colDef.charset ?? 45, 0);
  fixed.writeUInt32LE(255, 2);
  fixed[6] = colDef.type;
  fixed.writeUInt16LE(colDef.flags ?? 0, 7);
  fixed[9] = 0;
  return Buffer.concat([
    lenencStr('def'),
    lenencStr('chaosdb'),
    lenencStr('tbl'),
    lenencStr('tbl'),
    lenencStr(colDef.name),
    lenencStr(colDef.name),
    Buffer.from([0x0c]),
    fixed,
  ]);
}

/**
 * Decode binary `COM_STMT_EXECUTE` params for the mock server.
 * @param {Buffer} pkt
 * @param {number} numParams
 */
function decodeStmtParams(pkt, numParams) {
  if (numParams === 0) return [];
  let pos = 10;
  const nullBitmapLen = Math.floor((numParams + 7) / 8);
  const nullBitmap = pkt.subarray(pos, pos + nullBitmapLen);
  pos += nullBitmapLen;
  pos += 1; // new_params_bound_flag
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
      values.push(pkt.readInt32LE(pos));
      pos += 4;
    } else if (type === 0x05) {
      values.push(pkt.readDoubleLE(pos));
      pos += 8;
    } else if (type === 0x08) {
      values.push(unsigned ? pkt.readBigUInt64LE(pos) : pkt.readBigInt64LE(pos));
      pos += 8;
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
    } else {
      const r = readLenencInt(pkt, pos);
      values.push(pkt.subarray(r.nextOffset, r.nextOffset + r.value).toString('utf8'));
      pos = r.nextOffset + r.value;
    }
  }
  return values;
}

/**
 * Start a fault-injectable in-process MySQL 8.x TCP wire mock on `127.0.0.1:0`.
 * @param {{
 *   password?: string,
 *   onQuery?: (ctx: any) => boolean | void,
 *   onStmtExecute?: (ctx: any) => boolean | void,
 * }} [opts]
 */
async function startFaultMysqlServer(opts = {}) {
  const password = opts.password ?? 'secret';
  /** @type {Set<net.Socket>} */
  const openSockets = new Set();
  /** @type {Array<{ connId: number, sql: string, prepared: boolean, params: any[] }>} */
  const recordedQueries = [];
  let totalConnections = 0;
  let nextConnId = 1000;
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
   * @param {Array<{ name: string, type: number }>} cols
   * @param {Buffer[]} rows
   * @param {number} seq
   * @param {number} statusFlags
   */
  const sendResultSet = (sock, cols, rows, seq, statusFlags) => {
    let s = sendPkt(sock, lenencInt(cols.length), seq);
    for (const c of cols) s = sendPkt(sock, colDefPacket(c), s);
    for (const r of rows) s = sendPkt(sock, r, s);
    return sendPkt(sock, okPacket(0, 0, statusFlags, 0xfe), s);
  };

  const server = net.createServer((sock) => {
    sock.setNoDelay(true);
    openSockets.add(sock);
    totalConnections++;
    const connId = ++nextConnId;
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

    let stage = 'handshake';
    let statusFlags = SERVER_STATUS_AUTOCOMMIT;
    /** @type {Map<number, { sql: string, numParams: number }>} */
    const stmts = new Map();

    const hsBody = Buffer.concat([
      Buffer.from([10]),
      Buffer.from('8.0.43-chaos-mock\0', 'utf8'),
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

        if (stage === 'handshake') {
          const clientCaps = payload.readUInt32LE(0);
          let pos = 32;
          pos = payload.indexOf(0, pos) + 1;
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
            stage = 'command';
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
          recordedQueries.push({ connId, sql, prepared: false, params: [] });
          const upper = sql.trim().toUpperCase();

          if (opts.onQuery) {
            const handled = opts.onQuery({
              connId,
              sql,
              sock,
              seq: nextSeq,
              statusFlags,
              setStatusFlags: (/** @type {number} */ f) => { statusFlags = f; },
              sendPkt: (/** @type {Buffer} */ p, /** @type {number} */ s = nextSeq) => sendPkt(sock, p, s),
              sendResultSet: (/** @type {any} */ cols, /** @type {Buffer[]} */ rows) =>
                sendResultSet(sock, cols, rows, nextSeq, statusFlags),
            });
            if (handled) continue;
          }

          if (upper === 'START TRANSACTION' || upper === 'BEGIN') {
            statusFlags |= SERVER_STATUS_IN_TRANS;
            sendPkt(sock, okPacket(0, 0, statusFlags), nextSeq);
          } else if (upper === 'COMMIT' || upper === 'ROLLBACK') {
            statusFlags &= ~SERVER_STATUS_IN_TRANS;
            sendPkt(sock, okPacket(0, 0, statusFlags), nextSeq);
          } else if (upper.startsWith('SET TRANSACTION ') || upper.startsWith('CREATE TABLE')) {
            sendPkt(sock, okPacket(0, 0, statusFlags), nextSeq);
          } else if (upper.startsWith('INSERT ') || upper.startsWith('UPDATE ') || upper.startsWith('DELETE ')) {
            sendPkt(sock, okPacket(1, 1, statusFlags), nextSeq);
          } else {
            sendResultSet(sock, [{ name: 'ok', type: 0x03 }], [lenencStr('1')], nextSeq, statusFlags);
          }
          continue;
        }

        if (cmd === 0x16 /* COM_STMT_PREPARE */) {
          const sql = payload.subarray(1).toString('utf8');
          const stmtId = nextStmtId++;
          const numParams = (sql.match(/\?/g) || []).length;
          const numCols = sql.trim().toUpperCase().startsWith('SELECT') ? 1 : 0;
          stmts.set(stmtId, { sql, numParams });

          const prepOk = Buffer.alloc(12);
          prepOk[0] = 0x00;
          prepOk.writeUInt32LE(stmtId, 1);
          prepOk.writeUInt16LE(numCols, 5);
          prepOk.writeUInt16LE(numParams, 7);
          let s = sendPkt(sock, prepOk, nextSeq);
          for (let i = 0; i < numParams; i++) s = sendPkt(sock, colDefPacket({ name: '?', type: 0xfd }), s);
          for (let i = 0; i < numCols; i++) s = sendPkt(sock, colDefPacket({ name: 'val', type: 0xfd }), s);
          continue;
        }

        if (cmd === 0x17 /* COM_STMT_EXECUTE */) {
          const stmtId = payload.readUInt32LE(1);
          const meta = stmts.get(stmtId);
          if (!meta) {
            sendPkt(sock, errPacket(1243, 'HY000', `Unknown statement ${stmtId}`), nextSeq);
            continue;
          }
          const params = decodeStmtParams(payload, meta.numParams);
          recordedQueries.push({ connId, sql: meta.sql, prepared: true, params });

          if (opts.onStmtExecute) {
            const handled = opts.onStmtExecute({
              connId,
              sql: meta.sql,
              stmtId,
              params,
              sock,
              seq: nextSeq,
              statusFlags,
              sendPkt: (/** @type {Buffer} */ p, /** @type {number} */ s = nextSeq) => sendPkt(sock, p, s),
              sendResultSet: (/** @type {any} */ cols, /** @type {Buffer[]} */ rows) =>
                sendResultSet(sock, cols, rows, nextSeq, statusFlags),
            });
            if (handled) continue;
          }

          if (meta.sql.trim().toUpperCase().startsWith('SELECT')) {
            const cols = [{ name: 'val', type: 0xfd }];
            const strVal = String(params[0] ?? 'ok');
            const row = Buffer.concat([Buffer.from([0x00, 0x00]), lenencStr(strVal)]);
            sendResultSet(sock, cols, [row], nextSeq, statusFlags);
          } else {
            sendPkt(sock, okPacket(1, 1, statusFlags), nextSeq);
          }
          continue;
        }

        if (cmd === 0x19 /* COM_STMT_CLOSE */) {
          stmts.delete(payload.readUInt32LE(1));
        }
      }
    });

    sock.on('error', () => {});
    sock.on('close', () => openSockets.delete(sock));
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const addr = /** @type {net.AddressInfo} */ (server.address());

  return {
    host: '127.0.0.1',
    port: addr.port,
    recordedQueries,
    get totalConnections() { return totalConnections; },
    get openSocketCount() { return openSockets.size; },
    async close() {
      for (const s of openSockets) forceResetSocket(s);
      await new Promise((r) => server.close(() => r(undefined)));
    },
  };
}

// ---------------------------------------------------------------------------
// Minimal In-Process PostgreSQL v3.0 Mock Server for pg_advisory_lock Tests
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

/** @param {Array<{ name: string, oid: number }>} cols */
function pgRowDesc(cols) {
  const parts = [i16(cols.length)];
  for (let i = 0; i < cols.length; i++) {
    parts.push(cstr(cols[i].name), i32(0), i16(i + 1), i32(cols[i].oid), i16(-1), i32(-1), i16(0));
  }
  return pgFrame(0x54, parts);
}

/** @param {Array<string | null>} vals */
function pgDataRow(vals) {
  const parts = [i16(vals.length)];
  for (const v of vals) {
    if (v === null) parts.push(i32(-1));
    else {
      const b = Buffer.from(v, 'utf8');
      parts.push(i32(b.length), b);
    }
  }
  return pgFrame(0x44, parts);
}

/** @param {string} tag */
function pgCmdComplete(tag) {
  return pgFrame(0x43, [cstr(tag)]);
}

/** @param {'I' | 'T' | 'E'} status */
function pgReady(status = 'I') {
  return pgFrame(0x5a, [Buffer.from([status.charCodeAt(0)])]);
}

/**
 * Start a minimal PG v3 mock server with trust auth + Simple/Extended query hooks.
 * @param {{ onQuery: (ctx: any) => boolean | void }} opts
 */
async function startFaultPgServer(opts) {
  /** @type {Set<net.Socket>} */
  const openSockets = new Set();
  let nextPid = 2000;

  const server = net.createServer((sock) => {
    sock.setNoDelay(true);
    openSockets.add(sock);
    const pid = ++nextPid;
    let startupDone = false;
    let buf = Buffer.alloc(0);
    /** @type {'I' | 'T' | 'E'} */
    let txStatus = 'I';
    /** @type {{ sql: string, params: any[] } | null} */
    let extState = null;

    const send = (/** @type {Buffer} */ b) => {
      if (!sock.destroyed) sock.write(b);
    };

    const runQuery = (sql, params, extended) => {
      const upper = sql.trim().toUpperCase();
      const handled = opts.onQuery({
        pid,
        sql,
        params,
        extended,
        txStatus,
        setTxStatus: (/** @type {'I' | 'T' | 'E'} */ s) => { txStatus = s; },
        send,
      });
      if (handled) return;

      if (upper === 'BEGIN' || upper.startsWith('BEGIN ')) {
        txStatus = 'T';
        send(Buffer.concat([pgCmdComplete('BEGIN'), pgReady(txStatus)]));
      } else if (upper === 'COMMIT') {
        txStatus = 'I';
        send(Buffer.concat([pgCmdComplete('COMMIT'), pgReady(txStatus)]));
      } else if (upper === 'ROLLBACK') {
        txStatus = 'I';
        send(Buffer.concat([pgCmdComplete('ROLLBACK'), pgReady(txStatus)]));
      } else {
        const prefix = extended ? [pgFrame(0x6e, [])] : [];
        send(Buffer.concat([...prefix, pgCmdComplete('OK'), pgReady(txStatus)]));
      }
    };

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        if (!startupDone) {
          if (buf.length < 8) return;
          const len = buf.readInt32BE(0);
          if (buf.length < len) return;
          const pkt = buf.subarray(0, len);
          buf = buf.subarray(len);
          const code = pkt.readInt32BE(4);
          if (code === 80877103) {
            send(Buffer.from('N', 'ascii'));
            continue;
          }
          startupDone = true;
          send(
            Buffer.concat([
              pgFrame(0x52, [i32(0)]),
              pgFrame(0x53, [cstr('server_version'), cstr('16.4')]),
              pgFrame(0x53, [cstr('client_encoding'), cstr('UTF8')]),
              pgFrame(0x4b, [i32(pid), i32(12345)]),
              pgReady('I'),
            ])
          );
          continue;
        }

        if (buf.length < 5) return;
        const type = buf[0];
        const len = buf.readInt32BE(1);
        if (buf.length < 1 + len) return;
        const payload = buf.subarray(5, 1 + len);
        buf = buf.subarray(1 + len);

        if (type === 0x58 /* X */) {
          sock.end();
          return;
        }
        if (type === 0x51 /* Q */) {
          const nul = payload.indexOf(0);
          const sql = payload.subarray(0, nul === -1 ? payload.length : nul).toString('utf8');
          runQuery(sql, [], false);
        } else if (type === 0x50 /* P */) {
          const stmtEnd = payload.indexOf(0);
          const sqlEnd = payload.indexOf(0, stmtEnd + 1);
          extState = { sql: payload.subarray(stmtEnd + 1, sqlEnd).toString('utf8'), params: [] };
          send(pgFrame(0x31, []));
        } else if (type === 0x42 /* B */) {
          if (!extState) continue;
          let pos = payload.indexOf(0) + 1;
          pos = payload.indexOf(0, pos) + 1;
          const fmtCount = payload.readInt16BE(pos); pos += 2;
          const formats = [];
          for (let i = 0; i < fmtCount; i++) {
            formats.push(payload.readInt16BE(pos)); pos += 2;
          }
          const valCount = payload.readInt16BE(pos); pos += 2;
          const params = [];
          for (let i = 0; i < valCount; i++) {
            const pLen = payload.readInt32BE(pos); pos += 4;
            if (pLen === -1) {
              params.push(null);
            } else {
              const raw = Buffer.from(payload.subarray(pos, pos + pLen));
              pos += pLen;
              const fmt = formats[i] ?? formats[0] ?? 0;
              params.push(fmt === 1 ? raw : raw.toString('utf8'));
            }
          }
          extState.params = params;
          send(pgFrame(0x32, []));
        } else if (type === 0x53 /* S */) {
          if (extState) {
            const st = extState;
            extState = null;
            runQuery(st.sql, st.params, true);
          } else {
            send(pgReady(txStatus));
          }
        }
      }
    });

    sock.on('error', () => {});
    sock.on('close', () => openSockets.delete(sock));
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const addr = /** @type {net.AddressInfo} */ (server.address());

  return {
    host: '127.0.0.1',
    port: addr.port,
    async close() {
      for (const s of openSockets) forceResetSocket(s);
      await new Promise((r) => server.close(() => r(undefined)));
    },
  };
}

// ---------------------------------------------------------------------------
// Minimal Zero-Dependency RFC 6455 WebSocket Test Client
// ---------------------------------------------------------------------------

/**
 * Connect an RFC 6455 WebSocket client over raw `node:net` (zero external deps).
 * @param {{ host: string, port: number, path: string, headers?: Record<string, string> }} cfg
 */
async function connectRawWs({ host, port, path, headers = {} }) {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString('base64');
    const expectedAccept = computeWebSocketAccept(wsKey);
    const socket = net.connect({ host, port });
    socket.setNoDelay(true);
    let headerBuf = Buffer.alloc(0);
    let upgraded = false;
    let recvBuf = Buffer.alloc(0);
    /** @type {any[]} */
    const messages = [];
    /** @type {Array<{ resolve: (v: any) => void }>} */
    const msgWaiters = [];
    /** @type {{ code: number, reason: string } | null} */
    let closeInfo = null;
    /** @type {Array<{ resolve: (v: any) => void }>} */
    const closeWaiters = [];

    const notifyClosed = (info) => {
      if (closeInfo !== null) return;
      closeInfo = info;
      while (closeWaiters.length > 0) closeWaiters.shift().resolve(closeInfo);
    };

    const parseFrames = () => {
      while (recvBuf.length >= 2) {
        const opcode = recvBuf[0] & 0x0f;
        let payloadLen = recvBuf[1] & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (recvBuf.length < 4) return;
          payloadLen = recvBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (recvBuf.length < 10) return;
          payloadLen = Number(recvBuf.readBigUInt64BE(2));
          offset = 10;
        }
        if (recvBuf.length < offset + payloadLen) return;
        const payload = recvBuf.subarray(offset, offset + payloadLen);
        recvBuf = recvBuf.subarray(offset + payloadLen);

        if (opcode === WS_OPCODES.TEXT) {
          const text = payload.toString('utf8');
          let parsed;
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = text;
          }
          if (msgWaiters.length > 0) msgWaiters.shift().resolve(parsed);
          else messages.push(parsed);
        } else if (opcode === WS_OPCODES.PING) {
          if (!socket.destroyed) socket.write(encodeWsFrame(WS_OPCODES.PONG, payload, { mask: true }));
        } else if (opcode === WS_OPCODES.CLOSE) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
          notifyClosed({ code, reason });
        }
      }
    };

    socket.once('close', () => notifyClosed({ code: 1006, reason: '' }));
    socket.on('error', (err) => {
      if (!upgraded) reject(err);
      else notifyClosed({ code: 1006, reason: err.message });
    });

    socket.once('connect', () => {
      const extra = Object.entries(headers)
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join('');
      socket.write(
        `GET ${path} HTTP/1.1\r\n` +
          `Host: ${host}:${port}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${wsKey}\r\n` +
          'Sec-WebSocket-Version: 13\r\n' +
          extra +
          '\r\n'
      );
    });

    socket.on('data', (chunk) => {
      if (!upgraded) {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const idx = headerBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const headStr = headerBuf.subarray(0, idx).toString('utf8');
        const remainder = headerBuf.subarray(idx + 4);
        const statusMatch = /^HTTP\/1\.1\s+(\d+)/.exec(headStr.split('\r\n')[0] || '');
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
        if (statusCode !== 101) {
          socket.destroy();
          resolve({ upgraded: false, statusCode });
          return;
        }
        const acceptMatch = /sec-websocket-accept:\s*([^\r\n]+)/i.exec(headStr);
        if (!acceptMatch || acceptMatch[1].trim() !== expectedAccept) {
          socket.destroy();
          reject(new Error('Invalid Sec-WebSocket-Accept header'));
          return;
        }
        upgraded = true;
        if (remainder.length > 0) {
          recvBuf = Buffer.concat([recvBuf, remainder]);
          parseFrames();
        }
        resolve({
          upgraded: true,
          statusCode: 101,
          sendJson(obj) {
            if (!socket.destroyed) {
              socket.write(encodeWsFrame(WS_OPCODES.TEXT, JSON.stringify(obj), { mask: true }));
            }
          },
          nextMessage(timeoutMs = 2000) {
            if (messages.length > 0) return Promise.resolve(messages.shift());
            return new Promise((res, rej) => {
              const entry = {
                resolve: (m) => {
                  clearTimeout(timer);
                  res(m);
                },
              };
              const timer = setTimeout(() => {
                const idxW = msgWaiters.indexOf(entry);
                if (idxW !== -1) msgWaiters.splice(idxW, 1);
                rej(new Error(`Timed out waiting for WS message after ${timeoutMs}ms`));
              }, timeoutMs);
              msgWaiters.push(entry);
            });
          },
          waitForClose(timeoutMs = 2000) {
            if (closeInfo !== null) return Promise.resolve(closeInfo);
            return new Promise((res, rej) => {
              const entry = {
                resolve: (info) => {
                  clearTimeout(timer);
                  res(info);
                },
              };
              const timer = setTimeout(() => {
                const idxC = closeWaiters.indexOf(entry);
                if (idxC !== -1) closeWaiters.splice(idxC, 1);
                rej(new Error(`Timed out waiting for WS close after ${timeoutMs}ms`));
              }, timeoutMs);
              closeWaiters.push(entry);
            });
          },
          close() {
            if (!socket.destroyed) {
              try {
                socket.write(encodeWsFrame(WS_OPCODES.CLOSE, Buffer.alloc(0), { mask: true }));
              } catch {
                // ignore
              }
              socket.end();
              socket.destroy();
            }
          },
        });
      } else {
        recvBuf = Buffer.concat([recvBuf, chunk]);
        parseFrames();
      }
    });
  });
}

// ---------------------------------------------------------------------------
// 1. MySQL Wire Fault-Injection & Migration Lock Serialization
// ---------------------------------------------------------------------------

describe('Chaos: MySQL wire fault-injection & lock serialization', () => {
  it('mid-query TCP RST / sudden disconnect rejects cleanly, discards dead socket, and auto-reconnects', async () => {
    let textFailOnce = true;
    let prepFailOnce = true;

    const srv = await startFaultMysqlServer({
      onQuery({ sql, sock, seq, statusFlags, sendPkt, sendResultSet }) {
        if (sql.includes('FAIL_MID_RESULT_RST') && textFailOnce) {
          textFailOnce = false;
          // Emit column count & ColumnDefinition41, then brutally RST before row payload
          const s = sendPkt(lenencInt(1), seq);
          sendPkt(colDefPacket({ name: 'val', type: 0x03 }), s);
          setTimeout(() => forceResetSocket(sock), 5);
          return true;
        }
        if (sql.includes('RECOVERED_TEXT')) {
          sendResultSet([{ name: 'answer', type: 0x03 }], [lenencStr('42')]);
          return true;
        }
        if (sql.includes('WARMUP')) {
          sendResultSet([{ name: 'ok', type: 0x03 }], [lenencStr('1')]);
          return true;
        }
        void statusFlags;
        return false;
      },
      onStmtExecute({ sql, params, sock, sendResultSet }) {
        if (sql.includes('FAIL_PREPARED_RST') && prepFailOnce) {
          prepFailOnce = false;
          // Sudden TCP RST mid-COM_STMT_EXECUTE
          forceResetSocket(sock);
          return true;
        }
        if (sql.includes('RECOVERED_PREPARED')) {
          const cols = [{ name: 'echo', type: 0xfd }];
          const row = Buffer.concat([Buffer.from([0x00, 0x00]), lenencStr(String(params[0]))]);
          sendResultSet(cols, [row]);
          return true;
        }
        return false;
      },
    });

    const driver = createMysqlDriver({
      host: srv.host,
      port: srv.port,
      user: 'root',
      password: 'secret',
      max: 1,
    });

    try {
      const { uncaught } = await runTrackingUncaught(async () => {
        // Warm up initial pooled socket
        const r0 = await driver.query('SELECT 1 AS WARMUP');
        assert.equal(r0.rows[0].ok, 1);
        assert.equal(srv.totalConnections, 1);
        assert.equal(driver.poolStats.total, 1);

        // 1. Mid-query TCP RST during COM_QUERY result streaming
        await assert.rejects(() => driver.query('SELECT FAIL_MID_RESULT_RST'), Error);
        assert.equal(
          await waitForCondition(() => driver.poolStats.total === 0),
          true,
          'Dead socket must be evicted from pool after mid-query RST'
        );

        // Next text query auto-reconnects on a fresh TCP socket and succeeds
        const r1 = await driver.query('SELECT RECOVERED_TEXT');
        assert.equal(r1.rows[0].answer, 42);
        assert.equal(srv.totalConnections, 2);
        assert.equal(driver.poolStats.idle, 1);

        // 2. Mid-query TCP RST during binary prepared COM_STMT_EXECUTE
        await assert.rejects(() => driver.query('SELECT ? -- FAIL_PREPARED_RST', ['boom']), Error);
        assert.equal(
          await waitForCondition(() => driver.poolStats.total === 0),
          true,
          'Dead socket must be evicted from pool after prepared RST'
        );

        // Subsequent prepared query re-prepares on a fresh socket and succeeds
        const r2 = await driver.query('SELECT ? -- RECOVERED_PREPARED', ['healthy']);
        assert.equal(r2.rows[0].echo, 'healthy');
        assert.equal(srv.totalConnections, 3);
        assert.equal(driver.poolStats.total, 1);
        assert.equal(driver.poolStats.idle, 1);
      });
      assert.equal(uncaught.length, 0, `Expected 0 uncaught errors, got: ${uncaught.map(String).join('; ')}`);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('mid-transaction TCP disconnect fails cleanly, never returns broken socket to pool, and next transaction succeeds', async () => {
    let dropSecondWrite = true;
    const committedValues = [];

    const srv = await startFaultMysqlServer({
      onQuery({ sql, sock, seq, statusFlags, sendPkt }) {
        if (sql.includes('CRASH_IN_TX') && dropSecondWrite) {
          dropSecondWrite = false;
          forceResetSocket(sock);
          return true;
        }
        if (sql.includes('COMMIT_TX_2')) {
          committedValues.push('tx2-wrote');
          sendPkt(okPacket(1, 7, statusFlags), seq);
          return true;
        }
        return false;
      },
    });

    const ds = new DataSource({
      type: 'mysql',
      host: srv.host,
      port: srv.port,
      user: 'root',
      password: 'secret',
      pool: { max: 1 },
    });

    try {
      await ds.initialize();
      assert.equal(srv.totalConnections, 1);

      // Transaction 1: first statement succeeds, second statement triggers TCP RST mid-tx
      await assert.rejects(
        () =>
          ds.transaction(async (mgr) => {
            await mgr.execute('INSERT INTO audit_log (msg) VALUES ("step1")');
            await mgr.execute('UPDATE audit_log SET msg = "CRASH_IN_TX"');
          }),
        Error
      );

      assert.equal(ds.isInTransaction, false, 'Ambient ALS transaction state must clear after failure');
      assert.equal(
        await waitForCondition(() => ds.driver.poolStats.total === 0 && ds.driver.poolStats.active === 0),
        true,
        'Broken transaction connection must NOT be returned to pool as healthy'
      );

      // Transaction 2: opens a brand-new connection, executes, and commits cleanly
      const txResult = await ds.transaction(async (mgr) => {
        const res = await mgr.execute('INSERT INTO audit_log (msg) VALUES ("COMMIT_TX_2")');
        return res.rowCount;
      });

      assert.equal(txResult, 1);
      assert.deepEqual(committedValues, ['tx2-wrote']);
      assert.equal(srv.totalConnections, 2, 'Next transaction must open a fresh TCP connection');
      assert.equal(ds.driver.poolStats.total, 1);
      assert.equal(ds.driver.poolStats.idle, 1);
      assert.equal(ds.driver.poolStats.active, 0);

      // Verify COMMIT occurred on connection 2 (and not connection 1)
      const conn2Sqls = srv.recordedQueries.filter((q) => q.connId === 1002).map((q) => q.sql.trim().toUpperCase());
      assert.ok(conn2Sqls.includes('START TRANSACTION'), 'New connection must issue START TRANSACTION');
      assert.ok(conn2Sqls.includes('COMMIT'), 'New connection must issue COMMIT');
    } finally {
      await ds.destroy();
      await srv.close();
    }
  });

  it('deadlock (errno 1213) and lock-wait timeout (errno 1205) retry and commit under ds.transaction(fn, { retry: true })', async () => {
    let deadlockRemaining = 2;
    let lockTimeoutRemaining = 1;

    const srv = await startFaultMysqlServer({
      onQuery({ sql, seq, sendPkt }) {
        if (sql.includes('TRIGGER_DEADLOCK')) {
          if (deadlockRemaining > 0) {
            deadlockRemaining--;
            sendPkt(errPacket(1213, '40001', 'Deadlock found when trying to get lock; try restarting transaction'), seq);
            return true;
          }
          sendPkt(okPacket(1, 10, SERVER_STATUS_IN_TRANS), seq);
          return true;
        }
        if (sql.includes('TRIGGER_LOCK_TIMEOUT')) {
          if (lockTimeoutRemaining > 0) {
            lockTimeoutRemaining--;
            sendPkt(errPacket(1205, 'HY000', 'Lock wait timeout exceeded; try restarting transaction'), seq);
            return true;
          }
          sendPkt(okPacket(1, 11, SERVER_STATUS_IN_TRANS), seq);
          return true;
        }
        if (sql.includes('TRIGGER_DUP_KEY')) {
          sendPkt(errPacket(1062, '23000', "Duplicate entry 'x' for key 'PRIMARY'"), seq);
          return true;
        }
        return false;
      },
    });

    const ds = new DataSource({
      type: 'mysql',
      host: srv.host,
      port: srv.port,
      user: 'root',
      password: 'secret',
      pool: { max: 2 },
    });

    try {
      await ds.initialize();

      // 1. Deadlock errno 1213 -> fails twice, retries and commits on attempt 3
      let deadlockAttempts = 0;
      const res1 = await ds.transaction(
        async (mgr) => {
          deadlockAttempts++;
          await mgr.execute('UPDATE accounts SET balance = balance - 10 -- TRIGGER_DEADLOCK');
          return `committed-on-attempt-${deadlockAttempts}`;
        },
        { retry: true }
      );
      assert.equal(deadlockAttempts, 3);
      assert.equal(res1, 'committed-on-attempt-3');

      // 2. Lock-wait timeout errno 1205 -> fails once, retries and commits on attempt 2
      let timeoutAttempts = 0;
      const res2 = await ds.transaction(
        async (mgr) => {
          timeoutAttempts++;
          await mgr.execute('UPDATE inventory SET stock = stock - 1 -- TRIGGER_LOCK_TIMEOUT');
          return `recovered-on-attempt-${timeoutAttempts}`;
        },
        { retry: true }
      );
      assert.equal(timeoutAttempts, 2);
      assert.equal(res2, 'recovered-on-attempt-2');

      // 3. Non-retryable errno 1062 fails immediately without retry
      let dupAttempts = 0;
      await assert.rejects(
        () =>
          ds.transaction(
            async (mgr) => {
              dupAttempts++;
              await mgr.execute('INSERT INTO users (id) VALUES (1) -- TRIGGER_DUP_KEY');
            },
            { retry: true }
          ),
        (err) => err instanceof MysqlError && err.errno === 1062
      );
      assert.equal(dupAttempts, 1, 'Non-retryable ER_DUP_ENTRY must not be retried');

      // Verify rollbacks occurred for failed attempts and pool is healthy
      const sqlLog = srv.recordedQueries.map((q) => q.sql.trim().toUpperCase());
      assert.ok(sqlLog.filter((s) => s === 'ROLLBACK').length >= 4, 'Failed attempts must roll back cleanly');
      assert.equal(sqlLog.filter((s) => s === 'COMMIT').length, 2, 'Exactly 2 transactions should commit');
      assert.equal(ds.driver.poolStats.active, 0);
      assert.equal(ds.driver.poolStats.idle, 1);
    } finally {
      await ds.destroy();
      await srv.close();
    }
  });

  it('concurrent MigrationRunner.up() serializes via MySQL GET_LOCK and PostgreSQL pg_advisory_lock with zero double-execution', async () => {
    // --- Part A: MySQL GET_LOCK / RELEASE_LOCK mutual exclusion ---
    {
      /** @type {Map<string, { owner: number, queue: Array<{ owner: number, grant: () => void }> }>} */
      const locks = new Map();
      /** @type {Array<{ id: number, name: string, checksum: string, applied_at: string, execution_ms: number }>} */
      const migRows = [];
      let getLockCalls = 0;
      let releaseLockCalls = 0;
      let contentionWaits = 0;

      const srv = await startFaultMysqlServer({
        onQuery({ connId, sql, seq, statusFlags, sendPkt, sendResultSet }) {
          const getMatch = /SELECT\s+GET_LOCK\('([^']+)'/i.exec(sql);
          if (getMatch) {
            getLockCalls++;
            const key = getMatch[1];
            let entry = locks.get(key);
            if (!entry) {
              locks.set(key, { owner: connId, queue: [] });
              sendResultSet([{ name: 'acquired', type: 0x03 }], [lenencStr('1')]);
            } else {
              contentionWaits++;
              entry.queue.push({
                owner: connId,
                grant: () => sendResultSet([{ name: 'acquired', type: 0x03 }], [lenencStr('1')]),
              });
            }
            return true;
          }

          const relMatch = /SELECT\s+RELEASE_LOCK\('([^']+)'\)/i.exec(sql);
          if (relMatch) {
            releaseLockCalls++;
            const key = relMatch[1];
            const entry = locks.get(key);
            sendResultSet([{ name: 'released', type: 0x03 }], [lenencStr('1')]);
            if (entry && entry.owner === connId) {
              const next = entry.queue.shift();
              if (next) {
                entry.owner = next.owner;
                setImmediate(() => next.grant());
              } else {
                locks.delete(key);
              }
            }
            return true;
          }

          if (/SELECT\s+`id`,\s*`name`.*FROM\s+`_nulweld_migrations`/i.test(sql)) {
            const cols = [
              { name: 'id', type: 0x03 },
              { name: 'name', type: 0xfd },
              { name: 'checksum', type: 0xfd },
              { name: 'applied_at', type: 0xfd },
              { name: 'execution_ms', type: 0x03 },
            ];
            const rows = migRows.map((r) =>
              Buffer.concat([
                lenencStr(String(r.id)),
                lenencStr(r.name),
                lenencStr(r.checksum),
                lenencStr(r.applied_at),
                lenencStr(String(r.execution_ms)),
              ])
            );
            sendResultSet(cols, rows);
            return true;
          }

          if (/CREATE\s+TABLE/i.test(sql)) {
            sendPkt(okPacket(0, 0, statusFlags), seq);
            return true;
          }
          return false;
        },
        onStmtExecute({ sql, params, seq, statusFlags, sendPkt }) {
          if (/INSERT\s+INTO\s+`_nulweld_migrations`/i.test(sql)) {
            const appliedAt = params[2] instanceof Date ? params[2].toISOString() : String(params[2]);
            migRows.push({
              id: migRows.length + 1,
              name: String(params[0]),
              checksum: String(params[1]),
              applied_at: appliedAt,
              execution_ms: Number(params[3] ?? 0),
            });
            sendPkt(okPacket(1, migRows.length, statusFlags), seq);
            return true;
          }
          return false;
        },
      });

      const ds1 = new DataSource({
        type: 'mysql',
        host: srv.host,
        port: srv.port,
        database: 'mig_lock_db',
        user: 'root',
        password: 'secret',
        pool: { max: 2 },
      });
      const ds2 = new DataSource({
        type: 'mysql',
        host: srv.host,
        port: srv.port,
        database: 'mig_lock_db',
        user: 'root',
        password: 'secret',
        pool: { max: 2 },
      });

      let executions = 0;
      let activeInsideUp = 0;
      let maxConcurrent = 0;

      const migration = {
        name: '20260101_001_create_ledger',
        async up(schema) {
          executions++;
          activeInsideUp++;
          if (activeInsideUp > maxConcurrent) maxConcurrent = activeInsideUp;
          // Deliberate async gap while holding GET_LOCK to force runner2 to contend
          await new Promise((r) => setTimeout(r, 45));
          schema.createTable('ledger', (t) => {
            t.int('id').primaryKey().autoIncrement();
            t.varchar('code', 32).notNull();
          });
          activeInsideUp--;
        },
      };

      try {
        await Promise.all([ds1.initialize(), ds2.initialize()]);
        const runner1 = new MigrationRunner(ds1, [migration]);
        const runner2 = new MigrationRunner(ds2, [migration]);

        const [res1, res2] = await Promise.all([runner1.up(), runner2.up()]);
        assert.equal(executions, 1, 'MySQL migration up() must execute exactly once across concurrent callers');
        assert.equal(maxConcurrent, 1, 'MySQL GET_LOCK must prevent overlapping up() execution');
        assert.equal(res1.applied.length + res2.applied.length, 1);
        assert.equal(getLockCalls, 2);
        assert.equal(releaseLockCalls, 2);
        assert.equal(contentionWaits, 1, 'Second runner must wait on GET_LOCK until first runner releases');
        assert.equal(locks.size, 0, 'All MySQL GET_LOCK entries must be released');
      } finally {
        await ds1.destroy();
        await ds2.destroy();
        await srv.close();
      }
    }

    // --- Part B: PostgreSQL pg_advisory_lock / pg_advisory_unlock mutual exclusion ---
    {
      /** @type {Map<string, { owner: number, queue: Array<{ owner: number, grant: () => void }> }>} */
      const pgLocks = new Map();
      /** @type {Array<{ id: number, name: string, checksum: string, applied_at: string, execution_ms: number }>} */
      const pgMigRows = [];
      let lockCalls = 0;
      let unlockCalls = 0;
      let contentionWaits = 0;

      const pgSrv = await startFaultPgServer({
        onQuery({ pid, sql, params, extended, txStatus, send }) {
          const lockMatch = /SELECT\s+pg_advisory_lock\((-?\d+)\)/i.exec(sql);
          if (lockMatch) {
            lockCalls++;
            const key = lockMatch[1];
            const replyOk = () =>
              send(
                Buffer.concat([
                  pgRowDesc([{ name: 'pg_advisory_lock', oid: 25 }]),
                  pgDataRow(['']),
                  pgCmdComplete('SELECT 1'),
                  pgReady(txStatus),
                ])
              );
            const entry = pgLocks.get(key);
            if (!entry) {
              pgLocks.set(key, { owner: pid, queue: [] });
              replyOk();
            } else {
              contentionWaits++;
              entry.queue.push({ owner: pid, grant: replyOk });
            }
            return true;
          }

          const unlockMatch = /SELECT\s+pg_advisory_unlock\((-?\d+)\)/i.exec(sql);
          if (unlockMatch) {
            unlockCalls++;
            const key = unlockMatch[1];
            send(
              Buffer.concat([
                pgRowDesc([{ name: 'pg_advisory_unlock', oid: 16 }]),
                pgDataRow(['t']),
                pgCmdComplete('SELECT 1'),
                pgReady(txStatus),
              ])
            );
            const entry = pgLocks.get(key);
            if (entry && entry.owner === pid) {
              const next = entry.queue.shift();
              if (next) {
                entry.owner = next.owner;
                setImmediate(() => next.grant());
              } else {
                pgLocks.delete(key);
              }
            }
            return true;
          }

          if (/SELECT\s+"id",\s*"name".*FROM\s+"_nulweld_migrations"/i.test(sql)) {
            const cols = [
              { name: 'id', oid: 23 },
              { name: 'name', oid: 25 },
              { name: 'checksum', oid: 25 },
              { name: 'applied_at', oid: 25 },
              { name: 'execution_ms', oid: 23 },
            ];
            const rows = pgMigRows.map((r) =>
              pgDataRow([String(r.id), r.name, r.checksum, r.applied_at, String(r.execution_ms)])
            );
            send(
              Buffer.concat([
                pgRowDesc(cols),
                ...rows,
                pgCmdComplete(`SELECT ${rows.length}`),
                pgReady(txStatus),
              ])
            );
            return true;
          }

          if (/INSERT\s+INTO\s+"_nulweld_migrations"/i.test(sql)) {
            pgMigRows.push({
              id: pgMigRows.length + 1,
              name: String(params[0]),
              checksum: String(params[1]),
              applied_at: String(params[2]),
              execution_ms: Number(params[3] ?? 0),
            });
            const parts = extended ? [pgFrame(0x6e, [])] : [];
            send(Buffer.concat([...parts, pgCmdComplete('INSERT 0 1'), pgReady(txStatus)]));
            return true;
          }

          return false;
        },
      });

      const pgDs1 = new DataSource({
        type: 'postgres',
        host: pgSrv.host,
        port: pgSrv.port,
        database: 'mig_pg_db',
        user: 'postgres',
        pool: { max: 2 },
      });
      const pgDs2 = new DataSource({
        type: 'postgres',
        host: pgSrv.host,
        port: pgSrv.port,
        database: 'mig_pg_db',
        user: 'postgres',
        pool: { max: 2 },
      });

      let pgExecs = 0;
      let pgActive = 0;
      let pgMaxConc = 0;
      const pgMig = {
        name: '20260101_001_pg_ledger',
        async up(schema) {
          pgExecs++;
          pgActive++;
          if (pgActive > pgMaxConc) pgMaxConc = pgActive;
          await new Promise((r) => setTimeout(r, 45));
          schema.createTable('pg_ledger', (t) => {
            t.int('id').primaryKey().autoIncrement();
          });
          pgActive--;
        },
      };

      try {
        await Promise.all([pgDs1.initialize(), pgDs2.initialize()]);
        const r1 = new MigrationRunner(pgDs1, [pgMig]);
        const r2 = new MigrationRunner(pgDs2, [pgMig]);
        const [a, b] = await Promise.all([r1.up(), r2.up()]);
        assert.equal(pgExecs, 1, 'PG migration up() must execute exactly once across concurrent callers');
        assert.equal(pgMaxConc, 1, 'pg_advisory_lock must prevent overlapping up() execution');
        assert.equal(a.applied.length + b.applied.length, 1);
        assert.equal(lockCalls, 2);
        assert.equal(unlockCalls, 2);
        assert.equal(contentionWaits, 1, 'Second PG runner must wait on pg_advisory_lock');
        assert.equal(pgLocks.size, 0, 'All PG advisory locks must be released');
      } finally {
        await pgDs1.destroy();
        await pgDs2.destroy();
        await pgSrv.close();
      }
    }
  });

  it(
    'live MySQL KILL <CONNECTION_ID()> recovery (mid-query & idle connection eviction + auto-reconnect)',
    { skip: !process.env.MYSQL_URL ? 'Set MYSQL_URL to run live MySQL KILL recovery test' : false },
    async () => {
      const rawUrl = String(process.env.MYSQL_URL);
      const parsed = new URL(rawUrl);
      const targetDb = parsed.pathname.replace(/^\/+/, '');

      // Ensure target database exists if specified so fresh environments pass out of the box
      if (targetDb && /^[A-Za-z0-9_]{1,64}$/.test(targetDb)) {
        const adminDriver = createMysqlDriver({
          host: parsed.hostname || '127.0.0.1',
          port: Number(parsed.port || 3306),
          user: decodeURIComponent(parsed.username || 'root'),
          password: decodeURIComponent(parsed.password || ''),
          allowPublicKeyRetrieval: true,
          max: 1,
        });
        try {
          await adminDriver.connect();
          await adminDriver.execute(`CREATE DATABASE IF NOT EXISTS \`${targetDb}\``);
        } finally {
          await adminDriver.close();
        }
      }

      const driver = createMysqlDriver({
        url: rawUrl,
        allowPublicKeyRetrieval: true,
        max: 1,
      });
      const killer = createMysqlDriver({
        url: rawUrl,
        allowPublicKeyRetrieval: true,
        max: 1,
      });

      try {
        await Promise.all([driver.connect(), killer.connect()]);

        // 1. Mid-query KILL <CONNECTION_ID()> while SELECT SLEEP(10) is running
        const idRes1 = await driver.query('SELECT CONNECTION_ID() AS id');
        const connId1 = Number(idRes1.rows[0].id);
        assert.ok(connId1 > 0, 'Expected valid live MySQL CONNECTION_ID()');

        const t0 = performance.now();
        const slowQuery = driver.query('SELECT SLEEP(10) AS slept');
        setTimeout(() => {
          killer.execute(`KILL ${connId1}`).catch(() => {});
        }, 50);

        await assert.rejects(() => slowQuery, Error, 'Killed in-flight MySQL query must reject cleanly');
        assert.ok(performance.now() - t0 < 3000, 'Killed query must fail promptly without waiting 10s');

        assert.equal(
          await waitForCondition(() => driver.poolStats.total === 0),
          true,
          'Killed MySQL socket must be evicted from pool'
        );

        // Pool recovers automatically on the very next query with a new backend CONNECTION_ID()
        const rec1 = await driver.query('SELECT CONNECTION_ID() AS id, 42 AS answer');
        const connId2 = Number(rec1.rows[0].id);
        assert.equal(Number(rec1.rows[0].answer), 42);
        assert.notEqual(connId2, connId1, 'Recovered query must use a fresh MySQL backend connection');

        // 2. Idle pooled connection killed server-side -> driver evicts and auto-reconnects on prepared query
        await killer.execute(`KILL ${connId2}`);
        assert.equal(
          await waitForCondition(() => driver.poolStats.total === 0),
          true,
          'Server-killed idle MySQL socket must be evicted automatically'
        );

        const rec2 = await driver.query('SELECT ? AS status, CONNECTION_ID() AS id', ['auto-recovered']);
        assert.equal(rec2.rows[0].status, 'auto-recovered');
        assert.notEqual(Number(rec2.rows[0].id), connId2);
      } finally {
        await driver.close();
        await killer.close();
      }
    }
  );
});

// ---------------------------------------------------------------------------
// 2. HTTP/1.1 & WebSocket Chaos
// ---------------------------------------------------------------------------

describe('Chaos: HTTP/1.1 & WebSocket resilience and graceful shutdown', () => {
  it('Slowloris partial header/body drip + abrupt client socket destroy() mid-POST leaks 0 in-flight requests and throws 0 uncaughtException', async () => {
    const ChaosCtrl = defineController('/', {
      setup() {
        return {
          ping: route.get('/ping', () => ({ ok: true })),
          echo: route.post('/echo', ({ body }) => ({ received: body })),
        };
      },
    });
    const AppMod = defineModule({ name: 'SlowlorisChaosMod', controllers: [ChaosCtrl] });
    const adapter = new NodeHttpAdapter({ headersTimeout: 250, requestTimeout: 400 });
    const app = await createServer(AppMod, { adapter, logger: { level: 'silent' } });
    const info = await app.listen(0, '127.0.0.1');

    /** @type {net.Socket[]} */
    const openClients = [];
    /** @type {ReturnType<typeof setInterval>[]} */
    const timers = [];

    try {
      const { uncaught } = await runTrackingUncaught(async () => {
        // Warm up once so NodeHttpAdapter activates direct `_handleNodeHttp` fast path
        const warm = await fetch(`${info.url}/ping`);
        assert.equal(warm.status, 200);

        // Attack 1: Slowloris partial headers (never finish \r\n\r\n; destroy half, timeout half)
        for (let i = 0; i < 6; i++) {
          const sock = net.connect({ host: '127.0.0.1', port: info.port });
          openClients.push(sock);
          sock.on('error', () => {});
          sock.once('connect', () => {
            sock.write('POST /echo HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Drip-');
            let n = 0;
            const t = setInterval(() => {
              if (sock.destroyed || n >= 4) {
                clearInterval(t);
                if (i < 3) forceResetSocket(sock);
                return;
              }
              n++;
              try {
                sock.write(`${n}: a\r\nX-D-`);
              } catch {
                clearInterval(t);
              }
            }, 20);
            timers.push(t);
          });
        }

        // Attack 2: Slowloris body drip + sudden client socket destroy()/RST mid-POST body
        const bodyAborts = Array.from({ length: 10 }, (_, idx) =>
          new Promise((resolve) => {
            const sock = net.connect({ host: '127.0.0.1', port: info.port });
            openClients.push(sock);
            sock.on('error', () => {});
            sock.once('connect', () => {
              sock.write(
                `POST /echo HTTP/1.1\r\n` +
                  `Host: 127.0.0.1:${info.port}\r\n` +
                  'Content-Type: application/json\r\n' +
                  'Content-Length: 4096\r\n' +
                  '\r\n' +
                  '{"chunk":"partial-'
              );
              setTimeout(() => {
                if (!sock.destroyed) {
                  try {
                    sock.write(`drip-${idx}`);
                  } catch {
                    // ignore
                  }
                }
                setTimeout(() => {
                  if (idx % 2 === 0) forceResetSocket(sock);
                  else sock.destroy();
                  resolve(undefined);
                }, 15);
              }, 15);
            });
          })
        );

        await Promise.all(bodyAborts);

        // Wait for Slowloris header timeouts & socket teardown to complete
        const drained = await waitForCondition(() => adapter._inFlightCount === 0, 1200);
        assert.equal(drained, true, `In-flight request count leaked: ${adapter._inFlightCount}`);

        // Server remains 100% responsive for normal GET & POST traffic
        const pingRes = await fetch(`${info.url}/ping`);
        assert.equal(pingRes.status, 200);
        assert.deepEqual(await pingRes.json(), { ok: true });

        const postRes = await fetch(`${info.url}/echo`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ hello: 'after-slowloris' }),
        });
        assert.equal(postRes.status, 200);
        assert.deepEqual(await postRes.json(), { received: { hello: 'after-slowloris' } });
        assert.equal(adapter._inFlightCount, 0);
      });

      assert.equal(uncaught.length, 0, `Unexpected uncaught errors: ${uncaught.map(String).join('; ')}`);
    } finally {
      for (const t of timers) clearInterval(t);
      for (const s of openClients) forceResetSocket(s);
      await app.close();
    }
  });

  it('truncated chunked POST body + abrupt TCP reset mid-response keeps server responsive with 0 leaked in-flight requests', async () => {
    let streamCancelledCount = 0;

    const StreamCtrl = defineController('/', {
      setup() {
        return {
          ping: route.get('/ping', () => ({ ok: true })),
          upload: route.post('/upload', ({ body }) => ({ ok: true, body })),
          stream: route.get('/stream', () => {
            let sent = 0;
            /** @type {ReturnType<typeof setInterval> | null} */
            let timer = null;
            const payload = new Uint8Array(4096).fill(0x61);
            const body = new ReadableStream({
              start(controller) {
                controller.enqueue(payload);
                sent++;
                timer = setInterval(() => {
                  if (sent >= 40) {
                    if (timer) clearInterval(timer);
                    try {
                      controller.close();
                    } catch {
                      // already closed
                    }
                    return;
                  }
                  sent++;
                  try {
                    controller.enqueue(payload);
                  } catch {
                    if (timer) clearInterval(timer);
                  }
                }, 5);
                timer.unref();
              },
              cancel() {
                streamCancelledCount++;
                if (timer) clearInterval(timer);
              },
            });
            return new Response(body, {
              status: 200,
              headers: { 'content-type': 'application/octet-stream' },
            });
          }),
        };
      },
    });

    const AppMod = defineModule({ name: 'ChunkedResetChaosMod', controllers: [StreamCtrl] });
    const app = await createServer(AppMod, { logger: { level: 'silent' } });
    const info = await app.listen(0, '127.0.0.1');

    try {
      const { uncaught } = await runTrackingUncaught(async () => {
        // Warm up fast path
        assert.equal((await fetch(`${info.url}/ping`)).status, 200);

        // 1. Truncated chunked POST bodies (both FIN and abrupt RST) + malformed chunk size
        const chunkedAttacks = Array.from({ length: 8 }, (_, idx) =>
          new Promise((resolve) => {
            const sock = net.connect({ host: '127.0.0.1', port: info.port });
            sock.resume();
            sock.on('error', () => {});
            sock.once('close', () => resolve(undefined));
            sock.once('connect', () => {
              if (idx < 6) {
                // Declares 16-byte chunk (`10\r\n`), sends only 12 bytes and no terminating `0\r\n\r\n`
                sock.write(
                  `POST /upload HTTP/1.1\r\n` +
                    `Host: 127.0.0.1:${info.port}\r\n` +
                    'Content-Type: application/json\r\n' +
                    'Transfer-Encoding: chunked\r\n' +
                    '\r\n' +
                    '10\r\n{"hello":"wo'
                );
                setTimeout(() => {
                  if (idx % 2 === 0) sock.end();
                  else forceResetSocket(sock);
                }, 15);
              } else {
                // Malformed hex chunk length
                sock.write(
                  `POST /upload HTTP/1.1\r\n` +
                    `Host: 127.0.0.1:${info.port}\r\n` +
                    'Content-Type: application/json\r\n' +
                    'Transfer-Encoding: chunked\r\n' +
                    '\r\n' +
                    'ZZZ\r\nbad\r\n'
                );
                setTimeout(() => forceResetSocket(sock), 30);
              }
            });
          })
        );

        // 2. Abrupt TCP RST mid-streaming-response
        const midRespResets = Array.from({ length: 8 }, () =>
          new Promise((resolve) => {
            const sock = net.connect({ host: '127.0.0.1', port: info.port });
            sock.on('error', () => {});
            sock.once('close', () => resolve(undefined));
            sock.once('connect', () => {
              sock.write(`GET /stream HTTP/1.1\r\nHost: 127.0.0.1:${info.port}\r\n\r\n`);
            });
            sock.once('data', () => {
              // Immediately RST as soon as response headers/first chunk arrive
              forceResetSocket(sock);
            });
          })
        );

        await Promise.all([...chunkedAttacks, ...midRespResets]);

        const drained = await waitForCondition(() => app.adapter._inFlightCount === 0, 1200);
        assert.equal(drained, true, `In-flight request count leaked: ${app.adapter._inFlightCount}`);
        assert.ok(streamCancelledCount >= 1, 'Aborted streaming responses must trigger ReadableStream cancel()');

        // Verify server still handles valid chunked POST and GET cleanly
        const validChunked = await new Promise((resolve, reject) => {
          const req = http.request(
            {
              host: '127.0.0.1',
              port: info.port,
              method: 'POST',
              path: '/upload',
              headers: {
                'content-type': 'application/json',
                'transfer-encoding': 'chunked',
              },
            },
            (res) => {
              let data = '';
              res.on('data', (c) => { data += c; });
              res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
            }
          );
          req.on('error', reject);
          req.write('{"status":');
          req.end('"healthy"}');
        });
        assert.equal(validChunked.status, 200);
        assert.deepEqual(validChunked.body, { ok: true, body: { status: 'healthy' } });
        assert.equal(app.adapter._inFlightCount, 0);
      });

      assert.equal(uncaught.length, 0, `Unexpected uncaught errors: ${uncaught.map(String).join('; ')}`);
    } finally {
      await app.close();
    }
  });

  it("graceful shutdown under active load (20 SSE + 20 authenticated WS + active HTTP -> app.close('SIGTERM')) exits cleanly with 0 leaked WS clients/rooms", async () => {
    const VALID_TOKEN = 'chaos-secret-bearer-token';
    let shutdownSignal = null;
    let activeHttpEntered = 0;
    /** @type {() => void} */
    let releaseSlowHttp = () => {};
    const slowHttpGate = new Promise((resolve) => {
      releaseSlowHttp = () => resolve(undefined);
    });

    const LiveCtrl = defineController('/', {
      setup() {
        return {
          sseFeed: route.get('/sse', () =>
            sse(
              async function* (signal) {
                yield { event: 'ready', data: { ok: true } };
                while (!signal.aborted) {
                  await new Promise((resolve) => {
                    const t = setTimeout(resolve, 100);
                    t.unref();
                    signal.addEventListener('abort', () => { clearTimeout(t); resolve(undefined); }, { once: true });
                  });
                  if (!signal.aborted) yield { event: 'tick', data: { ts: Date.now() } };
                }
              },
              { heartbeatMs: 10_000 }
            )
          ),
          slowHttp: route.get('/slow-http', async () => {
            activeHttpEntered++;
            await slowHttpGate;
            return { drained: true };
          }),
        };
      },
    });

    const LiveGateway = defineGateway('/ws/live', {
      heartbeatIntervalMs: 30_000,
      authenticate(token) {
        if (token === VALID_TOKEN) return { id: crypto.randomUUID(), role: 'operator' };
        return null;
      },
      onConnect(client) {
        client.join('broadcast');
        client.join(`user:${client.user.id}`);
        client.sendJson({ type: 'welcome', id: client.id });
      },
    });

    const AppMod = defineModule({
      name: 'GracefulShutdownChaosMod',
      controllers: [LiveCtrl],
      gateways: [LiveGateway],
    });

    const app = await createServer(AppMod, {
      logger: { level: 'silent' },
      drainTimeoutMs: 2500,
    });
    app.onApplicationShutdown((sig) => {
      shutdownSignal = sig;
    });

    const info = await app.listen(0, '127.0.0.1');
    const gw = app.wsServer.gateways[0];
    /** @type {http.ClientRequest[]} */
    const sseReqs = [];
    /** @type {any[]} */
    const wsClients = [];

    try {
      // 1. Open 20 concurrent SSE streams and confirm each receives `event: ready`
      await Promise.all(
        Array.from({ length: 20 }, () =>
          new Promise((resolve, reject) => {
            const req = http.get(`http://127.0.0.1:${info.port}/sse`, (res) => {
              let buf = '';
              res.on('error', () => {});
              res.on('data', (chunk) => {
                buf += chunk.toString('utf8');
                if (buf.includes('event: ready')) resolve(undefined);
              });
            });
            req.on('error', () => {});
            sseReqs.push(req);
            setTimeout(() => reject(new Error('SSE stream failed to emit ready')), 5000).unref();
          })
        )
      );
      assert.equal(app.adapter._eventStreams.size, 20, 'All 20 SSE streams should be tracked as active');

      // 2. Open 20 concurrent authenticated WebSocket connections
      const connectedWs = await Promise.all(
        Array.from({ length: 20 }, async () => {
          const client = await connectRawWs({
            host: '127.0.0.1',
            port: info.port,
            path: '/ws/live',
            headers: { Authorization: `Bearer ${VALID_TOKEN}` },
          });
          assert.equal(client.upgraded, true);
          const welcome = await client.nextMessage(5000);
          assert.equal(welcome.type, 'welcome');
          return client;
        })
      );
      wsClients.push(...connectedWs);

      assert.equal(gw.clients.size, 20, 'All 20 authenticated WS clients must be registered');
      assert.equal(gw.rooms.size, 21, 'Expected 1 shared room + 20 per-user rooms');

      // 3. Fire 10 active in-flight HTTP requests and deterministically wait for all 10 to enter `/slow-http`
      const activeHttpPromises = Array.from({ length: 10 }, () =>
        fetch(`${info.url}/slow-http`, { headers: { connection: 'close' } }).then(async (r) => ({
          status: r.status,
          body: await r.json(),
        }))
      );

      assert.equal(
        await waitForCondition(() => activeHttpEntered === 10, 3000),
        true,
        `Expected all 10 HTTP requests to enter /slow-http before shutdown (got ${activeHttpEntered})`
      );

      const closeStart = performance.now();
      const closePromise = app.close('SIGTERM');
      const releaseTimer = setTimeout(() => releaseSlowHttp(), 40);
      releaseTimer.unref();
      await closePromise;
      const closeMs = performance.now() - closeStart;

      // Verify clean exit WELL within the 2500ms drain timeout (SSE did not stall shutdown!)
      assert.ok(closeMs < 1500, `Graceful shutdown took too long (${closeMs.toFixed(1)}ms >= 1500ms)`);
      assert.equal(shutdownSignal, 'SIGTERM');

      // All active HTTP requests drained cleanly with 200
      const httpResults = await Promise.all(activeHttpPromises);
      for (const r of httpResults) {
        assert.equal(r.status, 200);
        assert.equal(r.body.drained, true);
      }

      // All 20 WS clients notified of close and 0 leaked clients/rooms/streams/inFlight
      await Promise.all(wsClients.map((c) => c.waitForClose(2500)));
      assert.equal(gw.clients.size, 0, '0 WS clients may remain after shutdown');
      assert.equal(gw.rooms.size, 0, '0 WS rooms may remain after shutdown');
      assert.equal(app.adapter._eventStreams.size, 0, '0 SSE streams may remain after shutdown');
      assert.equal(app.adapter._inFlightCount, 0, '0 in-flight HTTP requests may remain after shutdown');
    } finally {
      releaseSlowHttp();
      for (const r of sseReqs) {
        try { r.destroy(); } catch { /* ignore */ }
      }
      for (const c of wsClients) {
        try { c.close(); } catch { /* ignore */ }
      }
      await app.close().catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// 3. In-Process Mini-Soak (Zero-Leak Check)
// ---------------------------------------------------------------------------

describe('Chaos: in-process mini-soak (1,000 HTTP + SQLite ORM + 50 WS cycles)', () => {
  it('completes 1,000 HTTP+SQLite requests and 50 WS open/close cycles with 0 leaked WS clients/rooms and bounded heap', async () => {
    const SoakItem = defineEntity({
      name: 'SoakItem',
      table: 'soak_items',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        sku: col.varchar(64).notNull(),
        qty: col.int().notNull(),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [SoakItem],
      synchronize: true,
      logging: false,
    });
    await ds.initialize();
    const repo = ds.getRepository(SoakItem);

    const SoakCtrl = defineController('/items', {
      setup() {
        return {
          create: route.post('/', async ({ body }) => {
            const created = await repo.insert({ sku: String(body.sku), qty: Number(body.qty) });
            return { id: created.id, sku: created.sku };
          }),
          getOne: route.get('/:id', async ({ params }) => {
            const item = await repo.findOneBy({ id: Number(params.id) });
            return { item };
          }),
        };
      },
    });

    const SoakGateway = defineGateway('/ws/soak', {
      heartbeatIntervalMs: 60_000,
      onConnect(client) {
        client.join('soak-room');
        client.join(`session:${client.id}`);
        client.sendJson({ type: 'ready' });
      },
      onMessage(client, data) {
        client.sendJson({ type: 'echo', data });
      },
    });

    const AppMod = defineModule({
      name: 'MiniSoakAppMod',
      controllers: [SoakCtrl],
      gateways: [SoakGateway],
    });

    const app = await createServer(AppMod, { logger: { level: 'silent' } });
    const info = await app.listen(0, '127.0.0.1');
    const gw = app.wsServer.gateways[0];
    const agent = new http.Agent({ keepAlive: true, maxSockets: 16, maxFreeSockets: 16 });

    /** @param {'GET' | 'POST'} method @param {string} reqPath @param {any} [jsonBody] */
    const sendKeepAlive = (method, reqPath, jsonBody) =>
      new Promise((resolve, reject) => {
        const bodyStr = jsonBody !== undefined ? JSON.stringify(jsonBody) : undefined;
        const headers = bodyStr
          ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(bodyStr)) }
          : {};
        const req = http.request(
          { host: '127.0.0.1', port: info.port, method, path: reqPath, headers, agent },
          (res) => {
            let data = '';
            res.on('data', (c) => { data += c; });
            res.on('end', () => resolve({ status: res.statusCode || 0, body: data }));
          }
        );
        req.on('error', reject);
        if (bodyStr) req.write(bodyStr);
        req.end();
      });

    /** @param {number} idx */
    const runWsCycle = async (idx) => {
      const ws = await connectRawWs({ host: '127.0.0.1', port: info.port, path: '/ws/soak' });
      assert.equal(ws.upgraded, true);
      const ready = await ws.nextMessage(2000);
      assert.equal(ready.type, 'ready');
      ws.sendJson({ seq: idx });
      const echo = await ws.nextMessage(2000);
      assert.equal(echo.type, 'echo');
      ws.close();
      await ws.waitForClose(2000);
    };

    try {
      // Seed 10 warmup items + 5 warmup WS cycles so V8 JIT & SQLite statement cache stabilize
      for (let i = 0; i < 10; i++) {
        const r = await sendKeepAlive('POST', '/items', { sku: `WARM-${i}`, qty: i + 1 });
        assert.equal(r.status, 200);
      }
      for (let i = 0; i < 40; i++) {
        const r = await sendKeepAlive('GET', `/items/${(i % 10) + 1}`);
        assert.equal(r.status, 200);
      }
      await Promise.all(Array.from({ length: 5 }, (_, i) => runWsCycle(i)));
      await waitForCondition(() => gw.clients.size === 0 && gw.rooms.size === 0, 1000);

      if (typeof globalThis.gc === 'function') globalThis.gc();
      const heapBefore = process.memoryUsage().heapUsed;

      // 1,000 HTTP + SQLite ORM requests (200 writes + 800 reads across 10 concurrent workers)
      let nextOp = 0;
      let okHttp = 0;
      const TOTAL_HTTP = 1000;
      await Promise.all(
        Array.from({ length: 10 }, async () => {
          while (true) {
            const idx = nextOp++;
            if (idx >= TOTAL_HTTP) break;
            if (idx % 5 === 0) {
              const res = await sendKeepAlive('POST', '/items', { sku: `SKU-${idx}`, qty: (idx % 20) + 1 });
              assert.equal(res.status, 200);
            } else {
              const res = await sendKeepAlive('GET', `/items/${(idx % 10) + 1}`);
              assert.equal(res.status, 200);
            }
            okHttp++;
          }
        })
      );
      assert.equal(okHttp, TOTAL_HTTP);

      // 50 WS open -> join 2 rooms -> echo -> close cycles (5 batches of 10)
      for (let batch = 0; batch < 5; batch++) {
        await Promise.all(Array.from({ length: 10 }, (_, j) => runWsCycle(batch * 10 + j)));
      }

      assert.equal(
        await waitForCondition(
          () => gw.clients.size === 0 && gw.rooms.size === 0 && app.adapter._inFlightCount === 0,
          1500
        ),
        true,
        `Leaked handles after mini-soak: clients=${gw.clients.size}, rooms=${gw.rooms.size}, inFlight=${app.adapter._inFlightCount}`
      );

      // Verify SQLite row count matches warmup (10) + soak inserts (200)
      const totalRows = await repo.count();
      assert.equal(totalRows, 210);

      if (typeof globalThis.gc === 'function') globalThis.gc();
      const heapAfter = process.memoryUsage().heapUsed;
      const heapDeltaMb = (heapAfter - heapBefore) / (1024 * 1024);
      assert.ok(
        heapDeltaMb < 64,
        `Heap growth exceeded 64 MB bound during 1,000-op mini-soak (${heapDeltaMb.toFixed(2)} MB)`
      );
    } finally {
      agent.destroy();
      await app.close();
      await ds.destroy();
    }
  });
});
