// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { Buffer } from 'node:buffer';

import { MysqlDialect, createMysqlDialect } from '../../packages/orm/dialects/mysql-dialect.js';
import {
  MysqlDriver,
  createMysqlDriver,
  MysqlError,
  parseMysqlConnectionString,
  computeMysqlNativeAuth,
  computeCachingSha2Auth,
  encryptCachingSha2Password,
} from '../../packages/orm/drivers/mysql-driver.js';
import { adaptMysql2Pool } from '../../packages/orm/drivers/adapters.js';
import { DataSource, defineEntity, col, ScopeError } from '../../packages/orm/index.js';

// ---------------------------------------------------------------------------
// Minimal Pure-JS Self-Signed X.509 Certificate Builder (Zero External Deps)
// ---------------------------------------------------------------------------

/** @param {number} tag @param {Buffer} content */
function derTag(tag, content) {
  const len = content.length;
  const lenBuf =
    len < 0x80
      ? Buffer.from([len])
      : len < 0x100
        ? Buffer.from([0x81, len])
        : Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
  return Buffer.concat([Buffer.from([tag]), lenBuf, content]);
}

function generateSelfSignedCert() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spkiDer = /** @type {Buffer} */ (publicKey.export({ type: 'spki', format: 'der' }));
  const sigAlg = derTag(
    0x30,
    Buffer.concat([
      Buffer.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]),
      Buffer.from([0x05, 0x00]),
    ])
  );
  const cn = derTag(
    0x30,
    derTag(0x31, derTag(0x30, Buffer.concat([Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]), derTag(0x0c, Buffer.from('localhost'))])))
  );
  const validity = derTag(
    0x30,
    Buffer.concat([derTag(0x17, Buffer.from('240101000000Z', 'ascii')), derTag(0x17, Buffer.from('350101000000Z', 'ascii'))])
  );
  const tbs = derTag(0x30, Buffer.concat([derTag(0xa0, Buffer.from([0x02, 0x01, 0x02])), Buffer.from([0x02, 0x01, 0x01]), sigAlg, cn, validity, cn, spkiDer]));
  const sig = crypto.sign('sha256', tbs, privateKey);
  const certDer = derTag(0x30, Buffer.concat([tbs, sigAlg, derTag(0x03, Buffer.concat([Buffer.from([0x00]), sig]))]));
  const b64 = certDer.toString('base64').replace(/(.{64})/g, '$1\n');
  return {
    key: String(privateKey.export({ type: 'pkcs8', format: 'pem' })),
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
  };
}

// ---------------------------------------------------------------------------
// MySQL Packet Framing Helpers for Real Mock Server
// ---------------------------------------------------------------------------

const CLIENT_PROTOCOL_41 = 0x00000200;
const CLIENT_SSL = 0x00000800;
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

/** @param {number} affected @param {number} insertId @param {number} status @param {number} [header] */
function okPacket(affected = 0, insertId = 0, status = SERVER_STATUS_AUTOCOMMIT, header = 0x00) {
  const tail = Buffer.alloc(4);
  tail.writeUInt16LE(status, 0);
  tail.writeUInt16LE(0, 2);
  return Buffer.concat([Buffer.from([header]), lenencInt(affected), lenencInt(insertId), tail]);
}

/** @param {number} status */
function eofPacket(status = SERVER_STATUS_AUTOCOMMIT) {
  const b = Buffer.allocUnsafe(5);
  b[0] = 0xfe;
  b.writeUInt16LE(0, 1);
  b.writeUInt16LE(status, 3);
  return b;
}

/** @param {number} errno @param {string} sqlState @param {string} message */
function errPacket(errno, sqlState, message) {
  const hdr = Buffer.allocUnsafe(3);
  hdr[0] = 0xff;
  hdr.writeUInt16LE(errno, 1);
  return Buffer.concat([hdr, Buffer.from('#' + sqlState, 'ascii'), Buffer.from(message, 'utf8')]);
}

/**
 * Build ColumnDefinition41 packet.
 * @param {{ name: string, type: number, charset?: number, flags?: number, decimals?: number, length?: number }} col
 */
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
 * Start a real ephemeral MySQL 8.x/4.1+ wire-protocol mock server on `127.0.0.1:0`.
 * @param {object} [opts]
 */
async function startMockMysqlServer(opts = {}) {
  const {
    authPlugin = 'caching_sha2_password', // 'mysql_native_password' | 'caching_sha2_password'
    authSwitchTo = null, // optional plugin name to switch to via AuthSwitchRequest
    cachingSha2FastAuth = true, // false => sends 0x01 0x04 full auth flow!
    password = 'secret',
    deprecateEof = true,
    tlsCreds = null,
    fragmentBytes = 0,
    onQuery = null,
    onStmtPrepare = null,
    onStmtExecute = null,
    failConnectionNumbers = null,
  } = opts;

  const rsaPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaPublicPem = String(rsaPair.publicKey.export({ type: 'spki', format: 'pem' }));

  /** @type {Set<net.Socket | tls.TLSSocket>} */
  const openSockets = new Set();
  /** @type {Array<{ sql: string, prepared: boolean, params: any[], stmtId?: number }>} */
  const recordedQueries = [];
  /** @type {number[]} */
  const closedStatements = [];
  let pingCount = 0;
  let quitCount = 0;
  let totalConnections = 0;
  let nextConnId = 100;
  let nextStmtId = 1;

  /** @param {net.Socket | tls.TLSSocket} sock @param {Buffer} payload @param {number} seq */
  const sendPkt = (sock, payload, seq) => {
    if (sock.destroyed) return (seq + 1) & 0xff;
    const { buf, nextSeq } = mysqlFrame(payload, seq);
    if (!fragmentBytes) {
      sock.write(buf);
    } else {
      for (let i = 0; i < buf.length; i += fragmentBytes) {
        sock.write(buf.subarray(i, Math.min(buf.length, i + fragmentBytes)));
      }
    }
    return nextSeq;
  };

  /**
   * Helper to emit a complete result set (text or binary) respecting `clientDeprecateEof`.
   * @param {net.Socket | tls.TLSSocket} sock
   * @param {Array<{ name: string, type: number, charset?: number, flags?: number }>} cols
   * @param {Buffer[]} rowPayloads
   * @param {number} seq
   * @param {boolean} clientDeprecateEof
   * @param {number} statusFlags
   */
  const sendResultSet = (sock, cols, rowPayloads, seq, clientDeprecateEof, statusFlags) => {
    let s = sendPkt(sock, lenencInt(cols.length), seq);
    for (const col of cols) {
      s = sendPkt(sock, colDefPacket(col), s);
    }
    if (!clientDeprecateEof) {
      s = sendPkt(sock, eofPacket(statusFlags), s);
    }
    for (const row of rowPayloads) {
      s = sendPkt(sock, row, s);
    }
    if (clientDeprecateEof) {
      s = sendPkt(sock, okPacket(0, 0, statusFlags, 0xfe), s);
    } else {
      s = sendPkt(sock, eofPacket(statusFlags), s);
    }
    return s;
  };

  const server = net.createServer((rawSocket) => {
    rawSocket.setNoDelay(true);
    totalConnections++;
    const connNum = totalConnections;
    /** @type {net.Socket | tls.TLSSocket} */
    let sock = rawSocket;
    let isTls = false;
    openSockets.add(sock);

    if (failConnectionNumbers && failConnectionNumbers.has(connNum)) {
      sendPkt(sock, errPacket(1040, '08004', 'Too many connections (simulated transient failure)'), 0);
      sock.end();
      rawSocket.on('close', () => openSockets.delete(rawSocket));
      return;
    }

    const connId = ++nextConnId;
    let scramble = crypto.randomBytes(20);
    // Avoid zero bytes inside scramble for clean handshake parsing
    for (let i = 0; i < scramble.length; i++) {
      if (scramble[i] === 0) scramble[i] = 0x41;
    }

    let serverCaps =
      0x00000001 |
      0x00000002 |
      0x00000004 |
      0x00000008 |
      CLIENT_PROTOCOL_41 |
      CLIENT_TRANSACTIONS |
      CLIENT_SECURE_CONNECTION |
      CLIENT_PLUGIN_AUTH |
      CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA;
    if (deprecateEof) serverCaps |= CLIENT_DEPRECATE_EOF;
    if (tlsCreds) serverCaps |= CLIENT_SSL;

    let stage = 'handshake'; // 'handshake' | 'auth_switch' | 'sha2_full' | 'sha2_rsa' | 'command'
    let activePlugin = authPlugin;
    let clientDeprecateEof = false;
    let statusFlags = SERVER_STATUS_AUTOCOMMIT;
    /** @type {Map<number, { sql: string, numParams: number }>} */
    const stmts = new Map();

    // Send Initial Handshake Packet v10 (seq 0)
    const hsBody = Buffer.concat([
      Buffer.from([10]), // protocol version 10
      Buffer.from('8.0.36-resolve-mock\0', 'utf8'),
      (() => { const b = Buffer.allocUnsafe(4); b.writeUInt32LE(connId, 0); return b; })(),
      scramble.subarray(0, 8),
      Buffer.from([0x00]),
      (() => { const b = Buffer.allocUnsafe(2); b.writeUInt16LE(serverCaps & 0xffff, 0); return b; })(),
      Buffer.from([45]), // utf8mb4
      (() => { const b = Buffer.allocUnsafe(2); b.writeUInt16LE(statusFlags, 0); return b; })(),
      (() => { const b = Buffer.allocUnsafe(2); b.writeUInt16LE((serverCaps >>> 16) & 0xffff, 0); return b; })(),
      Buffer.from([21]), // auth_plugin_data_len = 8 + 12 + 1
      Buffer.alloc(10),
      scramble.subarray(8, 20),
      Buffer.from([0x00]),
      Buffer.from(authPlugin + '\0', 'utf8'),
    ]);
    sendPkt(sock, hsBody, 0);

    let buf = Buffer.alloc(0);

    /**
     * Verify auth response token for `plugin` and advance state machine.
     * @param {Buffer} authData
     * @param {number} seq
     */
    const verifyAuthToken = (authData, seq) => {
      if (activePlugin === 'mysql_native_password') {
        const expected = computeMysqlNativeAuth(password, scramble);
        if (authData.length === expected.length && crypto.timingSafeEqual(authData, expected)) {
          stage = 'command';
          sendPkt(sock, okPacket(0, 0, statusFlags), seq);
        } else {
          sendPkt(sock, errPacket(1045, '28000', 'Access denied for user (mysql_native_password)'), seq);
          sock.end();
        }
        return;
      }

      if (activePlugin === 'caching_sha2_password') {
        const expected = computeCachingSha2Auth(password, scramble);
        if (cachingSha2FastAuth) {
          if (authData.length === expected.length && crypto.timingSafeEqual(authData, expected)) {
            stage = 'command';
            const s = sendPkt(sock, Buffer.from([0x01, 0x03]), seq); // fast auth ok
            sendPkt(sock, okPacket(0, 0, statusFlags), s);
          } else {
            sendPkt(sock, errPacket(1045, '28000', 'Access denied for user (caching_sha2_password fast)'), seq);
            sock.end();
          }
          return;
        }
        // Full authentication required (0x01 0x04)
        stage = 'sha2_full';
        sendPkt(sock, Buffer.from([0x01, 0x04]), seq);
      }
    };

    /**
     * Decode `COM_STMT_EXECUTE` binary parameter values for verification in tests.
     * @param {Buffer} pkt
     * @param {number} numParams
     */
    const decodeStmtExecParams = (pkt, numParams) => {
      if (numParams === 0) return [];
      let pos = 10;
      const nullBitmapLen = Math.floor((numParams + 7) / 8);
      const nullBitmap = pkt.subarray(pos, pos + nullBitmapLen);
      pos += nullBitmapLen;
      const newBound = pkt[pos++];
      assert.equal(newBound, 1);
      const types = [];
      for (let i = 0; i < numParams; i++) {
        types.push({ type: pkt[pos], unsigned: pkt[pos + 1] });
        pos += 2;
      }
      const values = [];
      for (let i = 0; i < numParams; i++) {
        const isNull = (nullBitmap[Math.floor(i / 8)] & (1 << (i % 8))) !== 0;
        if (isNull) {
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
          const b = Buffer.from(pkt.subarray(r.nextOffset, r.nextOffset + r.value));
          pos = r.nextOffset + r.value;
          values.push(b);
        } else {
          const r = readLenencInt(pkt, pos);
          const s = pkt.subarray(r.nextOffset, r.nextOffset + r.value).toString('utf8');
          pos = r.nextOffset + r.value;
          values.push(s);
        }
      }
      return values;
    };

    const handleData = (/** @type {Buffer} */ chunk) => {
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
          // SSLRequest is exactly 32 bytes with CLIENT_SSL set
          if (payload.length === 32 && (clientCaps & CLIENT_SSL) !== 0 && !isTls && tlsCreds) {
            sock.removeListener('data', handleData);
            sock.pause();
            if (buf.length > 0) {
              sock.unshift(buf);
              buf = Buffer.alloc(0);
            }
            const tlsSock = new tls.TLSSocket(/** @type {net.Socket} */ (sock), {
              isServer: true,
              key: tlsCreds.key,
              cert: tlsCreds.cert,
            });
            openSockets.delete(sock);
            openSockets.add(tlsSock);
            sock = tlsSock;
            isTls = true;
            tlsSock.on('data', handleData);
            tlsSock.on('error', () => {});
            tlsSock.on('close', () => openSockets.delete(tlsSock));
            return;
          }

          clientDeprecateEof = (clientCaps & CLIENT_DEPRECATE_EOF) !== 0;
          let pos = 32;
          const userEnd = payload.indexOf(0, pos);
          pos = userEnd + 1;

          /** @type {Buffer} */
          let authData;
          if ((clientCaps & CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA) !== 0) {
            const r = readLenencInt(payload, pos);
            authData = payload.subarray(r.nextOffset, r.nextOffset + r.value);
            pos = r.nextOffset + r.value;
          } else {
            const aLen = payload[pos++];
            authData = payload.subarray(pos, pos + aLen);
            pos += aLen;
          }

          if (authSwitchTo) {
            activePlugin = authSwitchTo;
            scramble = crypto.randomBytes(20);
            for (let i = 0; i < scramble.length; i++) if (scramble[i] === 0) scramble[i] = 0x42;
            stage = 'auth_switch';
            sendPkt(
              sock,
              Buffer.concat([Buffer.from([0xfe]), Buffer.from(activePlugin + '\0', 'utf8'), scramble, Buffer.from([0x00])]),
              nextSeq
            );
            continue;
          }

          verifyAuthToken(authData, nextSeq);
          continue;
        }

        if (stage === 'auth_switch') {
          verifyAuthToken(payload, nextSeq);
          continue;
        }

        if (stage === 'sha2_full') {
          if (isTls) {
            // Plaintext password + NUL over TLS
            const nul = payload.indexOf(0);
            const plain = payload.subarray(0, nul === -1 ? payload.length : nul).toString('utf8');
            if (plain === password) {
              stage = 'command';
              sendPkt(sock, okPacket(0, 0, statusFlags), nextSeq);
            } else {
              sendPkt(sock, errPacket(1045, '28000', 'Access denied (TLS full auth)'), nextSeq);
              sock.end();
            }
            continue;
          }
          if (payload.length === 1 && payload[0] === 0x02) {
            // Client requests RSA public key
            stage = 'sha2_rsa';
            sendPkt(sock, Buffer.concat([Buffer.from([0x01]), Buffer.from(rsaPublicPem, 'utf8')]), nextSeq);
            continue;
          }
        }

        if (stage === 'sha2_rsa') {
          const decrypted = crypto.privateDecrypt(
            { key: rsaPair.privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING },
            payload
          );
          const unxored = Buffer.allocUnsafe(decrypted.length);
          for (let i = 0; i < decrypted.length; i++) {
            unxored[i] = decrypted[i] ^ scramble[i % scramble.length];
          }
          const nul = unxored.indexOf(0);
          const plain = unxored.subarray(0, nul === -1 ? unxored.length : nul).toString('utf8');
          if (plain === password) {
            stage = 'command';
            sendPkt(sock, okPacket(0, 0, statusFlags), nextSeq);
          } else {
            sendPkt(sock, errPacket(1045, '28000', 'Access denied (RSA full auth)'), nextSeq);
            sock.end();
          }
          continue;
        }

        // Command phase
        const cmd = payload[0];
        if (cmd === 0x01 /* COM_QUIT */) {
          quitCount++;
          sock.end();
          return;
        }
        if (cmd === 0x0e /* COM_PING */) {
          pingCount++;
          sendPkt(sock, okPacket(0, 0, statusFlags), nextSeq);
          continue;
        }
        if (cmd === 0x03 /* COM_QUERY */) {
          const sql = payload.subarray(1).toString('utf8');
          recordedQueries.push({ sql, prepared: false, params: [] });
          const upper = sql.trim().toUpperCase();

          if (onQuery) {
            const handled = onQuery({
              sql,
              sock,
              seq: nextSeq,
              statusFlags,
              clientDeprecateEof,
              sendPkt: (/** @type {Buffer} */ p, /** @type {number} */ s) => sendPkt(sock, p, s),
              sendResultSet: (/** @type {any} */ cols, /** @type {Buffer[]} */ rows) =>
                sendResultSet(sock, cols, rows, nextSeq, clientDeprecateEof, statusFlags),
            });
            if (handled) continue;
          }

          if (upper === 'START TRANSACTION' || upper === 'BEGIN') {
            statusFlags |= SERVER_STATUS_IN_TRANS;
            sendPkt(sock, okPacket(0, 0, statusFlags), nextSeq);
          } else if (upper === 'COMMIT' || upper === 'ROLLBACK') {
            statusFlags &= ~SERVER_STATUS_IN_TRANS;
            sendPkt(sock, okPacket(0, 0, statusFlags), nextSeq);
          } else if (
            upper.startsWith('SET TRANSACTION ') ||
            upper.startsWith('SAVEPOINT ') ||
            upper.startsWith('RELEASE SAVEPOINT ') ||
            upper.startsWith('ROLLBACK TO SAVEPOINT ')
          ) {
            sendPkt(sock, okPacket(0, 0, statusFlags), nextSeq);
          } else if (upper.startsWith('INSERT ')) {
            sendPkt(sock, okPacket(1, 42, statusFlags), nextSeq);
          } else {
            const cols = [{ name: 'ok', type: 0x03 }];
            const rows = [lenencStr('1')];
            sendResultSet(sock, cols, rows, nextSeq, clientDeprecateEof, statusFlags);
          }
          continue;
        }

        if (cmd === 0x16 /* COM_STMT_PREPARE */) {
          const sql = payload.subarray(1).toString('utf8');
          if (onStmtPrepare) {
            const handled = onStmtPrepare({
              sql,
              sock,
              seq: nextSeq,
              statusFlags,
              clientDeprecateEof,
              sendPkt: (/** @type {Buffer} */ p, /** @type {number} */ s) => sendPkt(sock, p, s),
            });
            if (handled) continue;
          }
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

          if (numParams > 0) {
            for (let i = 0; i < numParams; i++) {
              s = sendPkt(sock, colDefPacket({ name: '?', type: 0xfd }), s);
            }
            if (!clientDeprecateEof) s = sendPkt(sock, eofPacket(statusFlags), s);
          }
          if (numCols > 0) {
            for (let i = 0; i < numCols; i++) {
              s = sendPkt(sock, colDefPacket({ name: 'col', type: 0xfd }), s);
            }
            if (!clientDeprecateEof) s = sendPkt(sock, eofPacket(statusFlags), s);
          }
          continue;
        }

        if (cmd === 0x17 /* COM_STMT_EXECUTE */) {
          const stmtId = payload.readUInt32LE(1);
          const meta = stmts.get(stmtId);
          if (!meta) {
            sendPkt(sock, errPacket(1243, 'HY000', `Unknown prepared statement ${stmtId}`), nextSeq);
            continue;
          }
          const params = decodeStmtExecParams(payload, meta.numParams);
          recordedQueries.push({ sql: meta.sql, prepared: true, params, stmtId });

          if (onStmtExecute) {
            const handled = onStmtExecute({
              sql: meta.sql,
              stmtId,
              params,
              sock,
              seq: nextSeq,
              statusFlags,
              clientDeprecateEof,
              sendPkt: (/** @type {Buffer} */ p, /** @type {number} */ s) => sendPkt(sock, p, s),
              sendResultSet: (/** @type {any} */ cols, /** @type {Buffer[]} */ rows) =>
                sendResultSet(sock, cols, rows, nextSeq, clientDeprecateEof, statusFlags),
            });
            if (handled) continue;
          }

          if (meta.sql.trim().toUpperCase().startsWith('INSERT')) {
            sendPkt(sock, okPacket(1, 99, statusFlags), nextSeq);
          } else {
            // Default binary result set echoing param count
            const cols = [{ name: 'param_count', type: 0x03 }];
            const row = Buffer.alloc(1 + 1 + 4);
            row[0] = 0x00; // binary row header
            row[1] = 0x00; // null bitmap
            row.writeInt32LE(params.length, 2);
            sendResultSet(sock, cols, [row], nextSeq, clientDeprecateEof, statusFlags);
          }
          continue;
        }

        if (cmd === 0x19 /* COM_STMT_CLOSE */) {
          const stmtId = payload.readUInt32LE(1);
          stmts.delete(stmtId);
          closedStatements.push(stmtId);
          // COM_STMT_CLOSE produces NO response packet per MySQL spec
          continue;
        }
      }
    };

    rawSocket.on('data', handleData);
    rawSocket.on('error', () => {});
    rawSocket.on('close', () => openSockets.delete(rawSocket));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {net.AddressInfo} */ (server.address());

  return {
    host: '127.0.0.1',
    port: addr.port,
    recordedQueries,
    closedStatements,
    get pingCount() { return pingCount; },
    get quitCount() { return quitCount; },
    get totalConnections() { return totalConnections; },
    get openSocketCount() { return openSockets.size; },
    destroyAllSockets() {
      for (const s of openSockets) s.destroy();
    },
    async close() {
      for (const s of openSockets) s.destroy();
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    },
  };
}

// ---------------------------------------------------------------------------
// 1. MysqlDialect Tests
// ---------------------------------------------------------------------------

describe('MysqlDialect', () => {
  it('exposes dialect capabilities and quotes identifiers with backticks', () => {
    const d = createMysqlDialect();
    assert.ok(d instanceof MysqlDialect);
    assert.equal(d.name, 'mysql');
    assert.equal(d.supportsReturning, false);
    assert.equal(d.supportsTransactionalDdl, false);

    assert.equal(d.quoteIdent('orders'), '`orders`');
    assert.equal(d.quoteIdent('bad`name'), '`bad``name`');
    assert.throws(() => d.quoteIdent(''), TypeError);
    assert.throws(() => d.quoteIdent('nul\0col'), TypeError);
  });

  it('generates placeholders, MySQL column types, upsert, pagination, and introspection SQL', () => {
    const d = new MysqlDialect();
    assert.equal(d.placeholder(1), '?');
    assert.equal(d.placeholder(5), '?');
    assert.throws(() => d.placeholder(0), RangeError);

    assert.equal(d.mapColumnType({ kind: 'uuid' }), 'CHAR(36)');
    assert.equal(d.mapColumnType({ kind: 'int' }), 'INT');
    assert.equal(d.mapColumnType({ kind: 'bigint' }), 'BIGINT');
    assert.equal(d.mapColumnType({ type: 'float' }), 'DOUBLE');
    assert.equal(d.mapColumnType({ kind: 'decimal', precision: 12, scale: 2 }), 'DECIMAL(12, 2)');
    assert.equal(d.mapColumnType({ kind: 'varchar', length: 64 }), 'VARCHAR(64)');
    assert.equal(d.mapColumnType({ kind: 'text' }), 'TEXT');
    assert.equal(d.mapColumnType({ kind: 'boolean' }), 'TINYINT(1)');
    assert.equal(d.mapColumnType({ kind: 'json' }), 'JSON');
    assert.equal(d.mapColumnType({ kind: 'blob' }), 'LONGBLOB');
    assert.equal(d.mapColumnType({ kind: 'date' }), 'DATE');
    assert.equal(d.mapColumnType({ kind: 'datetime' }), 'DATETIME(3)');
    assert.equal(d.mapColumnType({ kind: 'timestamp' }), 'DATETIME(3)');
    assert.equal(
      d.mapColumnType({ kind: 'enum', enumValues: ['draft', "it's_ok"] }),
      "ENUM('draft', 'it''s_ok')"
    );

    assert.equal(d.autoIncrementClause({ kind: 'int', autoIncrement: true }), 'INT AUTO_INCREMENT PRIMARY KEY');
    assert.equal(d.autoIncrementClause({ kind: 'bigint', autoIncrement: true }), 'BIGINT AUTO_INCREMENT PRIMARY KEY');
    assert.equal(
      d.upsertClause(['id'], ['status', 'total']),
      'ON DUPLICATE KEY UPDATE `status` = VALUES(`status`), `total` = VALUES(`total`)'
    );
    assert.equal(d.upsertClause(['id'], []), 'ON DUPLICATE KEY UPDATE `id` = `id`');

    assert.equal(d.limitOffset(20, 40), 'LIMIT 20 OFFSET 40');
    assert.equal(d.limitOffset(10, null), 'LIMIT 10');
    assert.equal(d.limitOffset(null, 5), 'LIMIT 18446744073709551615 OFFSET 5');
    assert.equal(d.limitOffset(null, null), '');

    assert.equal(d.nowExpression(), 'CURRENT_TIMESTAMP(3)');
    assert.match(d.currentSchemaIntrospectionSql(), /information_schema\.tables/i);
  });

  it('parses mysql:// and mysqls:// connection strings accurately', () => {
    const cfg = parseMysqlConnectionString(
      'mysql://root:s%40cret@127.0.0.1:3307/shop_db?ssl=true&charset=utf8mb4&allowPublicKeyRetrieval=false&max=15&min=2'
    );
    assert.equal(cfg.host, '127.0.0.1');
    assert.equal(cfg.port, 3307);
    assert.equal(cfg.user, 'root');
    assert.equal(cfg.password, 's@cret');
    assert.equal(cfg.database, 'shop_db');
    assert.equal(cfg.sslMode, 'require');
    assert.equal(cfg.charsetNumber, 45);
    assert.equal(cfg.allowPublicKeyRetrieval, false);
    assert.equal(cfg.max, 15);
    assert.equal(cfg.min, 2);
  });
});

// ---------------------------------------------------------------------------
// 2. MySQL Wire Protocol Handshake, Auth Plugins & TLS Tests
// ---------------------------------------------------------------------------

describe('MysqlDriver handshake, authentication plugins & TLS', () => {
  it('authenticates with mysql_native_password and rejects wrong password', async () => {
    const srv = await startMockMysqlServer({ authPlugin: 'mysql_native_password', password: 'native-secret' });
    const okDriver = createMysqlDriver({
      connectionString: `mysql://admin:native-secret@127.0.0.1:${srv.port}/erp`,
    });
    const badDriver = createMysqlDriver({
      host: srv.host,
      port: srv.port,
      user: 'admin',
      password: 'wrong',
    });
    try {
      await okDriver.connect();
      assert.equal(await okDriver.ping(), true);
      assert.equal(srv.pingCount, 1);

      await assert.rejects(
        () => badDriver.connect(),
        (err) => err instanceof MysqlError && err.errno === 1045 && err.sqlState === '28000'
      );
    } finally {
      await okDriver.close();
      await badDriver.close();
      await srv.close();
    }
  });

  it('authenticates with caching_sha2_password fast auth AND full auth via RSA OAEP public key', async () => {
    // 1. Fast auth
    const fastSrv = await startMockMysqlServer({
      authPlugin: 'caching_sha2_password',
      cachingSha2FastAuth: true,
      password: 'sha2-fast-password',
    });
    const fastDriver = createMysqlDriver({
      host: fastSrv.host,
      port: fastSrv.port,
      user: 'app',
      password: 'sha2-fast-password',
    });
    try {
      await fastDriver.connect();
      assert.equal(await fastDriver.ping(), true);
    } finally {
      await fastDriver.close();
      await fastSrv.close();
    }

    // 2. Full auth over non-TLS using RSA public key retrieval + OAEP encryption
    const rsaSrv = await startMockMysqlServer({
      authPlugin: 'caching_sha2_password',
      cachingSha2FastAuth: false,
      password: 'sha2-rsa-password!',
    });
    const rsaDriver = createMysqlDriver({
      host: rsaSrv.host,
      port: rsaSrv.port,
      user: 'app',
      password: 'sha2-rsa-password!',
      allowPublicKeyRetrieval: true,
    });
    const blockedDriver = createMysqlDriver({
      host: rsaSrv.host,
      port: rsaSrv.port,
      user: 'app',
      password: 'sha2-rsa-password!',
      allowPublicKeyRetrieval: false,
    });
    try {
      await rsaDriver.connect();
      assert.equal(await rsaDriver.ping(), true);

      // Must refuse when allowPublicKeyRetrieval is false over plain TCP AND close the socket (zero FD leak)
      await assert.rejects(() => blockedDriver.connect(), /allowPublicKeyRetrieval/i);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(rsaSrv.openSocketCount, 1, 'Failed handshake socket must be destroyed immediately');
    } finally {
      await rsaDriver.close();
      await blockedDriver.close();
      await rsaSrv.close();
    }
  });

  it('upgrades to real TLS via SSLRequest -> tls.connect and completes caching_sha2_password full auth over TLS', async () => {
    const tlsCreds = generateSelfSignedCert();
    const srv = await startMockMysqlServer({
      authPlugin: 'caching_sha2_password',
      cachingSha2FastAuth: false, // triggers 0x01 0x04 -> plaintext password over TLS!
      password: 'tls-full-password',
      tlsCreds,
    });
    const driver = createMysqlDriver({
      host: srv.host,
      port: srv.port,
      user: 'secure_app',
      password: 'tls-full-password',
      database: 'erp',
      ssl: { ca: tlsCreds.cert, rejectUnauthorized: true, servername: 'localhost' },
    });
    try {
      await driver.connect();
      assert.equal(await driver.ping(), true);
      const res = await driver.execute('INSERT INTO logs (msg) VALUES (?)', ['tls-ok']);
      assert.equal(res.rowCount, 1);
      assert.equal(res.insertId, 99);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('rejects unrecognised ssl option values instead of silently connecting in plaintext', () => {
    for (const bad of ['require', 'verify-full', 'true', 'false', '', 1, 0]) {
      assert.throws(
        () => createMysqlDriver({ host: '127.0.0.1', port: 3306, ssl: /** @type {any} */ (bad) }),
        /Unsupported MySQL ssl option/,
        `ssl: ${JSON.stringify(bad)} must be rejected`
      );
    }
    for (const ok of [undefined, null, true, false, { mode: 'prefer' }, {}]) {
      assert.doesNotThrow(() => createMysqlDriver({ host: '127.0.0.1', port: 3306, ssl: /** @type {any} */ (ok) }));
    }
  });

  it('verifies the TLS certificate against an IP host, not against "localhost"', async () => {
    const tlsCreds = generateSelfSignedCert();
    const srv = await startMockMysqlServer({ authPlugin: 'mysql_native_password', password: 'pw', tlsCreds });
    const driver = createMysqlDriver({
      host: '127.0.0.1',
      port: srv.port,
      user: 'app',
      password: 'pw',
      database: 'erp',
      ssl: { ca: tlsCreds.cert, rejectUnauthorized: true },
    });
    try {
      await assert.rejects(
        () => driver.connect(),
        (err) => /altnames|ERR_TLS_CERT_ALTNAME_INVALID|does not match/i.test(`${err?.code} ${err?.message} ${err?.cause?.code} ${err?.cause?.message}`)
      );
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('handles AuthSwitchRequest plugin switching and legacy non-DEPRECATE_EOF mode', async () => {
    const srv = await startMockMysqlServer({
      authPlugin: 'mysql_native_password',
      authSwitchTo: 'caching_sha2_password',
      cachingSha2FastAuth: true,
      deprecateEof: false, // server does not advertise CLIENT_DEPRECATE_EOF
      password: 'switched-password',
      fragmentBytes: 5, // fragment every response into 5-byte TCP chunks
    });
    const driver = createMysqlDriver({
      host: srv.host,
      port: srv.port,
      user: 'switcher',
      password: 'switched-password',
    });
    try {
      await driver.connect();
      const textRes = await driver.query('SELECT 1 AS ok');
      assert.deepEqual(textRes.rows, [{ ok: 1 }]);
      const binRes = await driver.query('SELECT ? AS n', [123]);
      assert.deepEqual(binRes.rows, [{ param_count: 1 }]);
    } finally {
      await driver.close();
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Binary Prepared Statements, Text Results, Multi-Packet, Errors & Pool
// ---------------------------------------------------------------------------

describe('MysqlDriver binary prepared statements, result decoding, errors, transactions & pool', () => {
  it('executes COM_STMT_PREPARE / COM_STMT_EXECUTE / COM_STMT_CLOSE with binary params & binary result set', async () => {
    const srv = await startMockMysqlServer({
      onStmtExecute({ sendResultSet }) {
        const cols = [
          { name: 'tiny_v', type: 0x01 },
          { name: 'short_v', type: 0x02 },
          { name: 'long_v', type: 0x03 },
          { name: 'bigint_safe', type: 0x08 },
          { name: 'bigint_huge', type: 0x08, flags: 0x0020 }, // UNSIGNED
          { name: 'float_v', type: 0x04 },
          { name: 'double_v', type: 0x05 },
          { name: 'dec_v', type: 0xf6 },
          { name: 'dt_v', type: 0x0c },
          { name: 'json_v', type: 0xf5 },
          { name: 'utf8_v', type: 0xfd, charset: 45 },
          { name: 'bin_v', type: 0xfc, charset: 63 },
          { name: 'null_v', type: 0xfd, charset: 45 },
        ];
        // Build binary row: 0x00 + nullBitmap (Math.floor((13 + 7 + 2)/8) = 2 bytes)
        // Column 12 (null_v) => bit index 12 + 2 = 14 => byte 1, bit 6 (0x40)
        const nullBitmap = Buffer.from([0x00, 1 << 6]);
        const tiny = Buffer.from([1]);
        const short = Buffer.allocUnsafe(2); short.writeInt16LE(-1234, 0);
        const long = Buffer.allocUnsafe(4); long.writeInt32LE(987654, 0);
        const biSafe = Buffer.allocUnsafe(8); biSafe.writeBigInt64LE(123456789012n, 0);
        const biHuge = Buffer.allocUnsafe(8); biHuge.writeBigUInt64LE(18446744073709551615n, 0);
        const flt = Buffer.allocUnsafe(4); flt.writeFloatLE(2.5, 0);
        const dbl = Buffer.allocUnsafe(8); dbl.writeDoubleLE(99.125, 0);
        const dec = lenencStr('123456.78');
        const dt = Buffer.allocUnsafe(12);
        dt[0] = 11;
        dt.writeUInt16LE(2026, 1);
        dt[3] = 7;
        dt[4] = 20;
        dt[5] = 15;
        dt[6] = 45;
        dt[7] = 10;
        dt.writeUInt32LE(250_000, 8);
        const js = lenencStr('{"currency":"EUR"}');
        const utf8 = lenencStr('Café ☕ 世界');
        const bin = lenencStr(Buffer.from([0xca, 0xfe, 0xba, 0xbe]));

        const row = Buffer.concat([
          Buffer.from([0x00]),
          nullBitmap,
          tiny,
          short,
          long,
          biSafe,
          biHuge,
          flt,
          dbl,
          dec,
          dt,
          js,
          utf8,
          bin,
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
      maxCachedStatements: 0,
    });
    try {
      const injection = "' OR 1=1; DROP TABLE orders; --";
      const createdAt = new Date('2026-07-20T15:45:10.250Z');
      const rawBin = Buffer.from([1, 2, 3, 4]);

      const res = await driver.query(
        'SELECT * FROM orders WHERE note = ? AND active = ? AND qty = ? AND price = ? AND big = ? AND bin = ? AND dt = ? AND extra = ? AND empty_col = ?',
        [injection, true, 42, 19.95, 9007199254740999n, rawBin, createdAt, { a: 1 }, null]
      );

      // Verify server received binary prepared statement params untouched (never interpolated)
      const q = srv.recordedQueries[0];
      assert.equal(q.prepared, true);
      assert.ok(q.sql.includes('note = ?') && !q.sql.includes('DROP TABLE'));
      assert.equal(q.params[0], injection);
      assert.equal(q.params[1], 1);
      assert.equal(q.params[2], 42);
      assert.equal(q.params[3], 19.95);
      assert.equal(q.params[4], 9007199254740999n);
      assert.deepEqual(q.params[5], rawBin);
      assert.equal(q.params[6].toISOString(), '2026-07-20T15:45:10.250Z');
      assert.equal(q.params[7], '{"a":1}');
      assert.equal(q.params[8], null);

      // Verify binary result set decoding
      assert.equal(res.rowCount, 1);
      const r = res.rows[0];
      assert.equal(r.tiny_v, 1);
      assert.equal(r.short_v, -1234);
      assert.equal(r.long_v, 987654);
      assert.equal(r.bigint_safe, 123456789012);
      assert.equal(r.bigint_huge, 18446744073709551615n);
      assert.equal(r.float_v, 2.5);
      assert.equal(r.double_v, 99.125);
      assert.equal(r.dec_v, '123456.78');
      assert.equal(r.dt_v.toISOString(), '2026-07-20T15:45:10.250Z');
      assert.deepEqual(r.json_v, { currency: 'EUR' });
      assert.equal(r.utf8_v, 'Café ☕ 世界');
      assert.deepEqual(r.bin_v, Buffer.from([0xca, 0xfe, 0xba, 0xbe]));
      assert.equal(r.null_v, null);

      // Verify COM_STMT_CLOSE was transmitted
      await driver.ping(); // fence so server has processed COM_STMT_CLOSE
      assert.deepEqual(srv.closedStatements, [q.stmtId]);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('closes prepared statement even when COM_STMT_EXECUTE fails and guards __proto__ column names', async () => {
    const srv = await startMockMysqlServer({
      onStmtExecute({ sql, sendPkt, seq, sendResultSet }) {
        if (sql.includes('FAIL_EXEC')) {
          sendPkt(errPacket(1452, '23000', 'Cannot add or update a child row: a foreign key constraint fails'), seq);
          return true;
        }
        const cols = [{ name: '__proto__', type: 0xfd, charset: 45 }];
        const row = Buffer.concat([Buffer.from([0x00, 0x00]), lenencStr('safe')]);
        sendResultSet(cols, [row]);
        return true;
      },
    });
    const driver = createMysqlDriver({
      host: srv.host,
      port: srv.port,
      user: 'u',
      password: 'secret',
      max: 1,
      maxCachedStatements: 0,
    });
    try {
      await assert.rejects(
        () => driver.execute('INSERT INTO items (parent_id) VALUES (?) -- FAIL_EXEC', [999]),
        (err) => err instanceof MysqlError && err.errno === 1452 && err.code === 'ER_NO_REFERENCED_ROW_2'
      );
      const res = await driver.query('SELECT ? AS proto_test', ['x']);
      assert.equal(Object.getOwnPropertyDescriptor(res.rows[0], '__proto__')?.value, 'safe');
      assert.equal(Object.prototype.toString.call({}), '[object Object]');

      await driver.ping();
      // Both the failing prepared statement and succeeding one must have been closed via COM_STMT_CLOSE
      assert.equal(srv.closedStatements.length, 2);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('decodes text OK_Packet insertId, utf8mb4 text rows, multi-packet (>16MiB) payloads, and ERR_Packet', async () => {
    const bigText = 'A'.repeat(0xffffff + 1024); // Forces 2-packet MySQL framing (>16 MiB)!
    const srv = await startMockMysqlServer({
      onQuery({ sql, sendPkt, seq, sendResultSet }) {
        if (sql.includes('DUP_ERR')) {
          sendPkt(errPacket(1062, '23000', "Duplicate entry 'x@y.com' for key 'uq_email'"), seq);
          return true;
        }
        if (sql.includes('TEXT_TYPES')) {
          const cols = [
            { name: 'id', type: 0x03 },
            { name: 'title', type: 0xfd, charset: 45 },
            { name: 'amount', type: 0xf6 },
            { name: 'meta', type: 0xf5 },
            { name: 'missing', type: 0xfd, charset: 45 },
          ];
          const row = Buffer.concat([
            lenencStr('7'),
            lenencStr('Hello 🚀 utf8mb4'),
            lenencStr('450.00'),
            lenencStr('{"v":2}'),
            Buffer.from([0xfb]), // NULL
          ]);
          sendResultSet(cols, [row]);
          return true;
        }
        if (sql.includes('MULTI_PKT')) {
          const cols = [{ name: 'blob_text', type: 0xfb, charset: 45 }];
          sendResultSet(cols, [lenencStr(bigText)]);
          return true;
        }
        return false;
      },
    });

    const driver = createMysqlDriver({ host: srv.host, port: srv.port, user: 'u', password: 'secret', max: 1 });
    try {
      const ins = await driver.execute("INSERT INTO orders (num) VALUES ('ORD-1')");
      assert.equal(ins.rowCount, 1);
      assert.equal(ins.insertId, 42);

      const textRes = await driver.query('SELECT * FROM TEXT_TYPES');
      assert.deepEqual(textRes.rows, [
        { id: 7, title: 'Hello 🚀 utf8mb4', amount: '450.00', meta: { v: 2 }, missing: null },
      ]);

      await assert.rejects(
        () => driver.query('INSERT INTO users -- DUP_ERR'),
        (err) => err instanceof MysqlError && err.errno === 1062 && err.code === 'ER_DUP_ENTRY' && err.sqlState === '23000'
      );

      // Multi-packet (> 0xffffff bytes) reassembly
      const bigRes = await driver.query('SELECT blob_text FROM MULTI_PKT');
      assert.equal(bigRes.rows[0].blob_text.length, bigText.length);
      assert.equal(bigRes.rows[0].blob_text.slice(-16), 'A'.repeat(16));
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('supports transactions, savepoints, auto-rollback on dirty release, pooling, broken eviction & [Symbol.asyncDispose]()', async () => {
    const srv = await startMockMysqlServer();
    const driver = createMysqlDriver({
      host: srv.host,
      port: srv.port,
      user: 'u',
      password: 'secret',
      min: 0,
      max: 2,
      acquireTimeoutMs: 80,
      idleTimeoutMs: 60,
    });

    try {
      // Transaction + savepoints
      const conn = await driver.acquireConnection();
      await conn.begin({ isolationLevel: 'REPEATABLE READ' });
      assert.equal(conn.inTransaction, true);
      await conn.savepoint('sp_a');
      await conn.rollbackToSavepoint('sp_a');
      await conn.savepoint('sp_b');
      await conn.releaseSavepoint('sp_b');
      await conn.commit();
      assert.equal(conn.inTransaction, false);
      await driver.releaseConnection(conn);

      // Uncommitted transaction disposed via [Symbol.asyncDispose]() auto-rolls back!
      const dirtyConn = await driver.acquireConnection();
      await dirtyConn.begin();
      assert.equal(dirtyConn.inTransaction, true);
      await dirtyConn[Symbol.asyncDispose]();

      assert.deepEqual(
        srv.recordedQueries.map((q) => q.sql),
        [
          'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ',
          'START TRANSACTION',
          'SAVEPOINT `sp_a`',
          'ROLLBACK TO SAVEPOINT `sp_a`',
          'SAVEPOINT `sp_b`',
          'RELEASE SAVEPOINT `sp_b`',
          'COMMIT',
          'START TRANSACTION',
          'ROLLBACK',
        ]
      );

      // Pool max + acquire timeout + queued wake
      const c1 = await driver.acquireConnection();
      const c2 = await driver.acquireConnection();
      assert.equal(driver.poolStats.active, 2);
      await assert.rejects(() => driver.acquireConnection(), /pool acquire timed out/i);

      const c3P = driver.acquireConnection();
      setTimeout(() => driver.releaseConnection(c1), 15);
      const c3 = await c3P;
      await driver.releaseConnection(c2);
      await driver.releaseConnection(c3);

      // Broken socket eviction + transparent reconnect
      srv.destroyAllSockets();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(await driver.ping(), true);

      // Idle eviction
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(driver.poolStats.idle, 0);

      // Driver disposal sends COM_QUIT and closes cleanly
      assert.equal(await driver.ping(), true);
      await driver[Symbol.asyncDispose]();
      assert.ok(srv.quitCount >= 1);
      assert.equal(await driver.ping(), false);
      await assert.rejects(() => driver.acquireConnection(), /closed/i);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('rejects spurious params when prepared statement expects 0 params and wakes queued waiters after connect failure', async () => {
    // 1. Spurious params when numParams === 0 must reject AND still send COM_STMT_CLOSE
    const srv = await startMockMysqlServer();
    const d1 = createMysqlDriver({ host: srv.host, port: srv.port, user: 'u', password: 'secret', max: 1 });
    try {
      await assert.rejects(
        () => d1.query('SELECT 1', ['extra']),
        /Prepared statement expects 0 parameter\(s\), received 1/
      );
      await d1.ping();
      assert.equal(srv.closedStatements.length, 1);
      assert.equal(srv.recordedQueries.length, 0, 'COM_STMT_EXECUTE must not be sent on param count mismatch');
    } finally {
      await d1.close();
      await srv.close();
    }

    // 2. When _createWireClient() rejects for a queued waiter, subsequent waiters wake immediately (not stranded)
    const flakeSrv = await startMockMysqlServer({ failConnectionNumbers: new Set([2]) });
    const d2 = createMysqlDriver({
      host: flakeSrv.host,
      port: flakeSrv.port,
      user: 'u',
      password: 'secret',
      max: 1,
      acquireTimeoutMs: 2000,
    });
    try {
      const c1 = await d2.acquireConnection();
      const w1 = d2.acquireConnection();
      const w2 = d2.acquireConnection();
      // Destroy active conn -> evicts c1 -> wakes w1 -> conn #2 fails -> must immediately wake w2 for conn #3!
      flakeSrv.destroyAllSockets();

      const t0 = Date.now();
      await assert.rejects(() => w1, (err) => err instanceof MysqlError && err.errno === 1040);
      const c3 = await w2;
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 1000, `Second waiter should wake immediately, took ${elapsed}ms`);
      assert.equal(await c3.ping(), true);
      await d2.releaseConnection(c3);
      await d2.releaseConnection(c1);
    } finally {
      await d2.close();
      await flakeSrv.close();
    }
  });

  it('evicts poisoned connection on mid-result decode error to prevent cross-query data leakage', async () => {
    let queryNum = 0;
    const srv = await startMockMysqlServer({
      onQuery({ sql, sendResultSet }) {
        if (sql.includes('POISON_TEXT')) {
          queryNum++;
          const cols = [{ name: 'payload', type: 0xf5 /* JSON */ }];
          // Row 1 has malformed JSON (throws during decode!), Row 2 is leftover secret data!
          sendResultSet(cols, [lenencStr('{broken-json'), lenencStr('{"secret":"LEAKED_ROW"}')]);
          return true;
        }
        if (sql.includes('CLEAN_QUERY')) {
          const cols = [{ name: 'ok', type: 0xfd, charset: 45 }];
          sendResultSet(cols, [lenencStr('fresh-conn-ok')]);
          return true;
        }
        return false;
      },
    });
    const driver = createMysqlDriver({ host: srv.host, port: srv.port, user: 'u', password: 'secret', max: 1 });
    try {
      await assert.rejects(() => driver.query('SELECT * FROM POISON_TEXT'), SyntaxError);
      assert.equal(queryNum, 1);
      // Next query on max=1 pool MUST reconnect on a fresh socket and NEVER read leftover LEAKED_ROW!
      const clean = await driver.query('SELECT * FROM CLEAN_QUERY');
      assert.deepEqual(clean.rows, [{ ok: 'fresh-conn-ok' }]);
      assert.ok(srv.totalConnections >= 2, 'Poisoned connection must be evicted and replaced');
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('rejects in-flight queries immediately on driver.close() / quit() without hanging', async () => {
    const srv = await startMockMysqlServer({
      onQuery({ sql }) {
        // Intentionally never reply to simulate slow query during shutdown
        if (sql.includes('HANG_FOREVER')) return true;
        return false;
      },
    });
    const driver = createMysqlDriver({ host: srv.host, port: srv.port, user: 'u', password: 'secret', max: 1 });
    try {
      await driver.connect();
      const pending = driver.query('SELECT * FROM HANG_FOREVER');
      const pendingRejection = assert.rejects(() => pending, /closed/i);
      await new Promise((r) => setTimeout(r, 25));
      const t0 = Date.now();
      await driver.close();
      await pendingRejection;
      assert.ok(Date.now() - t0 < 1000, 'In-flight query must reject promptly on close/quit');
    } finally {
      await srv.close();
    }
  });

  it('defaults allowPublicKeyRetrieval to false, enforces ssl: true over sslmode=require, enforces connectTimeoutMs across auth/TLS, and honors acquire signal', async () => {
    // 1. allowPublicKeyRetrieval defaults to false (blocks plaintext MITM RSA fetch)
    const rsaSrv = await startMockMysqlServer({
      authPlugin: 'caching_sha2_password',
      cachingSha2FastAuth: false,
      password: 'secret',
    });
    const defaultDriver = createMysqlDriver({
      host: rsaSrv.host,
      port: rsaSrv.port,
      user: 'app',
      password: 'secret',
    });
    try {
      await assert.rejects(() => defaultDriver.connect(), /allowPublicKeyRetrieval/i);
    } finally {
      await defaultDriver.close();
      await rsaSrv.close();
    }

    // 2. Explicit ssl: true overrides sslmode=require (rejectUnauthorized must stay true -> rejects self-signed cert)
    const tlsCreds = generateSelfSignedCert();
    const tlsSrv = await startMockMysqlServer({
      authPlugin: 'mysql_native_password',
      password: 'secret',
      tlsCreds,
    });
    const strictSslDriver = createMysqlDriver({
      connectionString: `mysql://app:secret@127.0.0.1:${tlsSrv.port}/db?sslmode=require`,
      ssl: true,
    });
    try {
      await assert.rejects(() => strictSslDriver.connect());
    } finally {
      await strictSslDriver.close();
      await tlsSrv.close();
    }

    // 3. connectTimeoutMs covers stalled server handshake (after TCP accept!)
    const stallSockets = new Set();
    const stallServer = net.createServer((sock) => {
      stallSockets.add(sock);
      sock.on('error', () => {});
      sock.on('close', () => stallSockets.delete(sock));
      // Accept TCP but never send HandshakeV10
    });
    await new Promise((r) => stallServer.listen(0, '127.0.0.1', () => r(undefined)));
    const stallPort = /** @type {net.AddressInfo} */ (stallServer.address()).port;
    const timeoutDriver = createMysqlDriver({
      host: '127.0.0.1',
      port: stallPort,
      user: 'app',
      password: 'secret',
      connectTimeoutMs: 60,
    });
    try {
      const t0 = Date.now();
      await assert.rejects(() => timeoutDriver.connect(), /timed out/i);
      assert.ok(Date.now() - t0 < 1000);
    } finally {
      await timeoutDriver.close();
      for (const s of stallSockets) s.destroy();
      await new Promise((r) => stallServer.close(() => r(undefined)));
    }

    // 4. acquireConnection({ signal }) cancels queued waiters promptly
    const poolSrv = await startMockMysqlServer();
    const poolDriver = createMysqlDriver({
      host: poolSrv.host,
      port: poolSrv.port,
      user: 'u',
      password: 'secret',
      max: 1,
      acquireTimeoutMs: 5000,
    });
    try {
      const held = await poolDriver.acquireConnection();
      const ac = new AbortController();
      const waiting = poolDriver.acquireConnection({ signal: ac.signal });
      setTimeout(() => ac.abort(new Error('cancel-acquire')), 20);
      await assert.rejects(() => waiting, /cancel-acquire/);
      await poolDriver.releaseConnection(held);
      assert.equal(await poolDriver.ping(), true);
    } finally {
      await poolDriver.close();
      await poolSrv.close();
    }
  });

  it('encodes safe 64-bit integers as MYSQL_TYPE_LONGLONG (not DOUBLE) and rejects NaN/Infinity/invalid Date', async () => {
    const srv = await startMockMysqlServer();
    const driver = createMysqlDriver({ host: srv.host, port: srv.port, user: 'u', password: 'secret', max: 1 });
    try {
      const bigPos = 5_000_000_000; // > INT32_MAX, still Number.isSafeInteger
      const bigNeg = -5_000_000_000; // < INT32_MIN, still Number.isSafeInteger
      await driver.query('SELECT ?, ?', [bigPos, bigNeg]);
      const q = srv.recordedQueries[0];
      assert.equal(q.prepared, true);
      // Mock decodes MYSQL_TYPE_LONGLONG (0x08) as BigInt, whereas MYSQL_TYPE_DOUBLE (0x05) decodes as Number!
      assert.equal(typeof q.params[0], 'bigint', 'Safe int > INT32_MAX must encode as MYSQL_TYPE_LONGLONG');
      assert.equal(q.params[0], 5_000_000_000n);
      assert.equal(typeof q.params[1], 'bigint', 'Safe int < INT32_MIN must encode as MYSQL_TYPE_LONGLONG');
      assert.equal(q.params[1], -5_000_000_000n);

      // Invalid numeric / Date params must fail with RangeError BEFORE corrupting the wire connection
      await assert.rejects(() => driver.query('SELECT ?', [Number.NaN]), RangeError);
      await assert.rejects(() => driver.query('SELECT ?', [Number.POSITIVE_INFINITY]), RangeError);
      await assert.rejects(() => driver.query('SELECT ?', [new Date('invalid')]), RangeError);

      // Connection stays completely healthy after rejected params!
      assert.equal(await driver.ping(), true);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('blocks STARTTLS pre-TLS plaintext response injection (complete packet and partial trailing bytes)', async () => {
    const buildHsWithSsl = () => {
      const scramble = Buffer.alloc(20, 0x41);
      const caps =
        CLIENT_PROTOCOL_41 |
        CLIENT_SSL |
        CLIENT_TRANSACTIONS |
        CLIENT_SECURE_CONNECTION |
        CLIENT_PLUGIN_AUTH |
        CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA |
        CLIENT_DEPRECATE_EOF;
      return Buffer.concat([
        Buffer.from([10]),
        Buffer.from('8.0.36-mitm\0', 'utf8'),
        Buffer.from([1, 0, 0, 0]),
        scramble.subarray(0, 8),
        Buffer.from([0x00]),
        Buffer.from([caps & 0xff, (caps >>> 8) & 0xff]),
        Buffer.from([45, 0x02, 0x00]),
        Buffer.from([(caps >>> 16) & 0xff, (caps >>> 24) & 0xff]),
        Buffer.from([21]),
        Buffer.alloc(10),
        scramble.subarray(8, 20),
        Buffer.from([0x00]),
        Buffer.from('mysql_native_password\0', 'utf8'),
      ]);
    };

    for (const trailing of [mysqlFrame(okPacket(0, 0, SERVER_STATUS_AUTOCOMMIT), 1).buf, Buffer.from([0x05, 0x00])]) {
      const sockets = new Set();
      let receivedAfterHandshake = false;
      const mitmServer = net.createServer((sock) => {
        sockets.add(sock);
        sock.on('error', () => {});
        sock.on('close', () => sockets.delete(sock));
        sock.on('data', () => {
          receivedAfterHandshake = true;
        });
        const hsFrame = mysqlFrame(buildHsWithSsl(), 0).buf;
        sock.write(Buffer.concat([hsFrame, trailing]));
      });
      await new Promise((r) => mitmServer.listen(0, '127.0.0.1', () => r(undefined)));
      const port = /** @type {net.AddressInfo} */ (mitmServer.address()).port;
      const driver = createMysqlDriver({
        host: '127.0.0.1',
        port,
        user: 'u',
        password: 'pw',
        ssl: { rejectUnauthorized: false },
      });
      try {
        await assert.rejects(() => driver.connect(), /STARTTLS/i);
        assert.equal(receivedAfterHandshake, false, 'Must abort BEFORE sending SSLRequest');
      } finally {
        await driver.close();
        for (const s of sockets) s.destroy();
        await new Promise((r) => mitmServer.close(() => r(undefined)));
      }
    }
  });

  it('drains SERVER_MORE_RESULTS_EXISTS (0x0008) multi-result sets in text & prepared queries, enforces seqId validation, and evicts unread-packet connections on release', async () => {
    const SERVER_MORE_RESULTS_EXISTS = 0x0008;
    const srv = await startMockMysqlServer({
      onQuery({ sql, sock, seq, statusFlags, clientDeprecateEof, sendPkt }) {
        if (sql.includes('CALL_PROC_TEXT')) {
          const moreFlags = statusFlags | SERVER_MORE_RESULTS_EXISTS;
          let s = sendPkt(lenencInt(1), seq);
          s = sendPkt(colDefPacket({ name: 'v', type: 0x03 }), s);
          if (!clientDeprecateEof) s = sendPkt(eofPacket(moreFlags), s);
          s = sendPkt(lenencStr('77'), s);
          s = sendPkt(clientDeprecateEof ? okPacket(0, 0, moreFlags, 0xfe) : eofPacket(moreFlags), s);
          // Trailing OK_Packet closing the stored procedure call (without MORE_RESULTS)
          sendPkt(okPacket(0, 0, statusFlags, 0x00), s);
          return true;
        }
        if (sql.includes('BAD_SEQ')) {
          // Wrong sequence id (9 instead of 1)
          sendPkt(okPacket(0, 0, statusFlags), 9);
          return true;
        }
        if (sql.includes('UNSOLICITED_TRAILING')) {
          let s = sendPkt(okPacket(0, 0, statusFlags), seq);
          // Inject an unexpected trailing packet right behind OK_Packet
          sendPkt(okPacket(0, 0, statusFlags), s);
          return true;
        }
        return false;
      },
      onStmtExecute({ sql, seq, statusFlags, clientDeprecateEof, sendPkt }) {
        if (sql.includes('CALL_PROC_BIN')) {
          const moreFlags = statusFlags | SERVER_MORE_RESULTS_EXISTS;
          let s = sendPkt(lenencInt(1), seq);
          s = sendPkt(colDefPacket({ name: 'n', type: 0x03 }), s);
          if (!clientDeprecateEof) s = sendPkt(eofPacket(moreFlags), s);
          const row = Buffer.alloc(6);
          row[0] = 0x00;
          row[1] = 0x00;
          row.writeInt32LE(88, 2);
          s = sendPkt(row, s);
          s = sendPkt(clientDeprecateEof ? okPacket(0, 0, moreFlags, 0xfe) : eofPacket(moreFlags), s);
          // Trailing OK_Packet without MORE_RESULTS
          sendPkt(okPacket(0, 0, statusFlags, 0x00), s);
          return true;
        }
        return false;
      },
    });

    const driver = createMysqlDriver({ host: srv.host, port: srv.port, user: 'u', password: 'secret', max: 1 });
    try {
      // 1. Multi-result text query drains trailing OK_Packet cleanly
      const r1 = await driver.query('CALL my_proc() -- CALL_PROC_TEXT');
      assert.deepEqual(r1.rows, [{ v: 77 }]);
      assert.equal(await driver.ping(), true);
      assert.equal(srv.totalConnections, 1);

      // 2. Multi-result prepared statement drains trailing OK_Packet cleanly
      const r2 = await driver.query('CALL my_proc(?) -- CALL_PROC_BIN', [1]);
      assert.deepEqual(r2.rows, [{ n: 88 }]);
      assert.equal(await driver.ping(), true);
      assert.equal(srv.totalConnections, 1);

      // 3. seqId mismatch rejects AND evicts poisoned socket
      await assert.rejects(() => driver.query('SELECT BAD_SEQ'), /sequence mismatch/i);
      assert.equal(await driver.ping(), true);
      assert.equal(srv.totalConnections, 2);

      // 4. releaseConnection evicts client with unsolicited buffered packets
      const conn = await driver.acquireConnection();
      await conn.query('SELECT UNSOLICITED_TRAILING');
      const deadline = Date.now() + 1000;
      while (!conn._client._hasUnreadData && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(conn._client._hasUnreadData, true, 'Unsolicited trailing packet must arrive before release');
      await driver.releaseConnection(conn);
      assert.equal(driver.poolStats.total, 0, 'Connection with unread buffered packets must be evicted on release');
      assert.equal(await driver.ping(), true);
      assert.equal(srv.totalConnections, 3);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('hardens URL parsing, IPv6, fail-closed SSL, unverified TLS full-auth guard, NUL-byte rejection, AuthMoreData plugin guard, empty scramble guard, timezone & numeric validation', async () => {
    // 1. IPv6 brackets stripped
    const ipv6 = parseMysqlConnectionString('mysql://root:pw@[::1]:3307/shop');
    assert.equal(ipv6.host, '::1');
    assert.equal(ipv6.port, 3307);

    // 2. Invalid URL throws sanitized TypeError without password or .input
    assert.throws(
      () => parseMysqlConnectionString('mysql://root:UltraSecret99@bad host:99999/db'),
      (err) => {
        assert.ok(err instanceof TypeError);
        assert.ok(!err.message.includes('UltraSecret99'));
        assert.ok(err.message.includes('***@'));
        assert.equal('input' in err, false);
        return true;
      }
    );

    // 3. Fail closed on unrecognized ssl / ssl-mode / sslmode
    assert.throws(() => parseMysqlConnectionString('mysql://u:p@127.0.0.1/db?ssl=bogus'), /ssl/i);
    assert.throws(() => parseMysqlConnectionString('mysql://u:p@127.0.0.1/db?ssl-mode=nope'), /ssl/i);
    assert.throws(() => parseMysqlConnectionString('mysql://u:p@127.0.0.1/db?sslmode=invalid'), /ssl/i);

    // 4. Numeric & timezone validation
    assert.throws(() => createMysqlDriver({ port: 0 }), RangeError);
    assert.throws(() => createMysqlDriver({ port: 65536 }), RangeError);
    assert.throws(() => createMysqlDriver({ max: Number.NaN }), RangeError);
    assert.throws(() => createMysqlDriver({ min: -1 }), RangeError);
    assert.throws(() => createMysqlDriver({ connectTimeoutMs: 0 }), RangeError);
    assert.throws(() => createMysqlDriver({ acquireTimeoutMs: Number.POSITIVE_INFINITY }), RangeError);
    assert.throws(() => createMysqlDriver({ idleTimeoutMs: -1 }), RangeError);
    assert.throws(() => createMysqlDriver({ timezone: "'+00:00'; DROP TABLE x--" }), RangeError);

    // 5. Empty scramble rejected in crypto helpers
    assert.throws(() => computeMysqlNativeAuth('pw', Buffer.alloc(0)), /scramble/i);
    assert.throws(() => computeCachingSha2Auth('pw', Buffer.alloc(0)), /scramble/i);
    assert.throws(() => encryptCachingSha2Password('pw', Buffer.alloc(0), 'pem'), /scramble/i);

    // 6. opts.ssl object defaults rejectUnauthorized: true over ?sslmode=require,
    //    AND caching_sha2_password full-auth over unverified TLS refuses plaintext password unless opted in
    const tlsCreds = generateSelfSignedCert();
    const tlsSrv = await startMockMysqlServer({
      authPlugin: 'caching_sha2_password',
      cachingSha2FastAuth: false,
      password: 'tls-secret',
      tlsCreds,
    });
    const objSslDriver = createMysqlDriver({
      connectionString: `mysql://u:tls-secret@127.0.0.1:${tlsSrv.port}/db?sslmode=require`,
      ssl: { servername: 'localhost' }, // rejectUnauthorized omitted => defaults true -> rejects self-signed cert
    });
    const unverifiedTlsFullAuth = createMysqlDriver({
      host: tlsSrv.host,
      port: tlsSrv.port,
      user: 'u',
      password: 'tls-secret',
      ssl: { rejectUnauthorized: false },
    });
    try {
      await assert.rejects(() => objSslDriver.connect());
      await assert.rejects(() => unverifiedTlsFullAuth.connect(), /unverified TLS/i);
    } finally {
      await objSslDriver.close();
      await unverifiedTlsFullAuth.close();
      await tlsSrv.close();
    }

    // 7. NUL-byte injection in user / database rejected with TypeError
    const basicSrv = await startMockMysqlServer({
      onQuery({ sql, sendPkt, seq, statusFlags }) {
        if (sql.toUpperCase().startsWith('SET TIME_ZONE')) {
          sendPkt(okPacket(0, 0, statusFlags), seq);
          return true;
        }
        return false;
      },
    });
    const nulUser = createMysqlDriver({ host: basicSrv.host, port: basicSrv.port, user: 'root\0evil', password: 'secret' });
    const nulDb = createMysqlDriver({ host: basicSrv.host, port: basicSrv.port, user: 'root', database: 'app\0x', password: 'secret' });
    const tzDriver = createMysqlDriver({
      host: basicSrv.host,
      port: basicSrv.port,
      user: 'root',
      password: 'secret',
      timezone: 'Z',
    });
    try {
      await assert.rejects(() => nulUser.connect(), TypeError);
      await assert.rejects(() => nulDb.connect(), TypeError);

      // 8. Optional timezone issues SET time_zone = '+00:00' after auth
      await tzDriver.connect();
      assert.equal(basicSrv.recordedQueries.length, 1);
      assert.equal(basicSrv.recordedQueries[0].sql, "SET time_zone = '+00:00'");
    } finally {
      await nulUser.close();
      await nulDb.close();
      await tzDriver.close();
      await basicSrv.close();
    }

    // 9. AuthMoreData (0x01) rejected when active plugin is mysql_native_password
    const rogueSockets = new Set();
    const rogueAuthSrv = net.createServer((sock) => {
      rogueSockets.add(sock);
      sock.on('error', () => {});
      sock.on('close', () => rogueSockets.delete(sock));
      const scramble = Buffer.alloc(20, 0x42);
      const caps =
        CLIENT_PROTOCOL_41 | CLIENT_SECURE_CONNECTION | CLIENT_PLUGIN_AUTH | CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA;
      const hsBody = Buffer.concat([
        Buffer.from([10]),
        Buffer.from('8.0.36-rogue\0', 'utf8'),
        Buffer.from([1, 0, 0, 0]),
        scramble.subarray(0, 8),
        Buffer.from([0x00]),
        Buffer.from([caps & 0xff, (caps >>> 8) & 0xff]),
        Buffer.from([45, 0x02, 0x00]),
        Buffer.from([(caps >>> 16) & 0xff, (caps >>> 24) & 0xff]),
        Buffer.from([21]),
        Buffer.alloc(10),
        scramble.subarray(8, 20),
        Buffer.from([0x00]),
        Buffer.from('mysql_native_password\0', 'utf8'),
      ]);
      sock.write(mysqlFrame(hsBody, 0).buf);
      sock.once('data', () => {
        sock.write(mysqlFrame(Buffer.from([0x01, 0x04]), 2).buf);
      });
    });
    await new Promise((r) => rogueAuthSrv.listen(0, '127.0.0.1', () => r(undefined)));
    const roguePort = /** @type {net.AddressInfo} */ (rogueAuthSrv.address()).port;
    const rogueDriver = createMysqlDriver({ host: '127.0.0.1', port: roguePort, user: 'u', password: 'pw' });
    try {
      await assert.rejects(() => rogueDriver.connect(), /AuthMoreData.*mysql_native_password/i);
    } finally {
      await rogueDriver.close();
      for (const s of rogueSockets) s.destroy();
      await new Promise((r) => rogueAuthSrv.close(() => r(undefined)));
    }
  });

  it('rejects LOCAL INFILE (0xfb), huge colCount (>65535), truncated/malformed packets, and preserves years < 100 in text & binary dates', async () => {
    const srv = await startMockMysqlServer({
      onQuery({ sql, sendPkt, seq, sendResultSet }) {
        if (sql.includes('LOCAL_INFILE')) {
          sendPkt(Buffer.concat([Buffer.from([0xfb]), Buffer.from('/etc/passwd', 'utf8')]), seq);
          return true;
        }
        if (sql.includes('HUGE_COLS')) {
          sendPkt(lenencInt(70_000), seq);
          return true;
        }
        if (sql.includes('TRUNC_COLDEF')) {
          let s = sendPkt(lenencInt(1), seq);
          sendPkt(Buffer.from([0x03, 0x64, 0x65, 0x66]), s); // truncated ColumnDefinition
          return true;
        }
        if (sql.includes('EARLY_TEXT_DATE')) {
          sendResultSet(
            [{ name: 'd', type: 0x0c }],
            [lenencStr('0050-06-15 08:09:10')]
          );
          return true;
        }
        return false;
      },
      onStmtExecute({ sql, sendResultSet }) {
        if (sql.includes('BAD_BIN_DATE')) {
          const cols = [{ name: 'd', type: 0x0c }];
          // Invalid binary DATETIME length = 5 (only 0, 4, 7, 11 are valid!)
          const badRow = Buffer.from([0x00, 0x00, 5, 0xea, 0x07, 1, 1, 0]);
          sendResultSet(cols, [badRow]);
          return true;
        }
        if (sql.includes('EARLY_BIN_DATE')) {
          const cols = [{ name: 'd', type: 0x0a }];
          const dt = Buffer.alloc(1 + 1 + 5);
          dt[0] = 0x00; // binary row header
          dt[1] = 0x00; // null bitmap
          dt[2] = 4; // date length 4
          dt.writeUInt16LE(50, 3); // year 50 AD
          dt[5] = 6; // June
          dt[6] = 15;
          sendResultSet(cols, [dt]);
          return true;
        }
        return false;
      },
    });

    const driver = createMysqlDriver({ host: srv.host, port: srv.port, user: 'u', password: 'secret', max: 1 });
    try {
      await assert.rejects(() => driver.query('LOAD DATA LOCAL INFILE -- LOCAL_INFILE'), /LOCAL INFILE/i);
      assert.equal(await driver.ping(), true);

      await assert.rejects(() => driver.query('SELECT HUGE_COLS'), /column count/i);
      assert.equal(await driver.ping(), true);

      await assert.rejects(() => driver.query('SELECT TRUNC_COLDEF'), /Truncated/i);
      assert.equal(await driver.ping(), true);

      await assert.rejects(() => driver.query('SELECT ? -- BAD_BIN_DATE', [1]), /Invalid MySQL binary DATE/i);
      assert.equal(await driver.ping(), true);

      const textDateRes = await driver.query('SELECT EARLY_TEXT_DATE');
      assert.equal(textDateRes.rows[0].d.getUTCFullYear(), 50);
      assert.equal(textDateRes.rows[0].d.getUTCMonth(), 5);
      assert.equal(textDateRes.rows[0].d.getUTCDate(), 15);

      const binDateRes = await driver.query('SELECT ? -- EARLY_BIN_DATE', [1]);
      assert.equal(binDateRes.rows[0].d.getUTCFullYear(), 50);
      assert.equal(binDateRes.rows[0].d.getUTCMonth(), 5);
      assert.equal(binDateRes.rows[0].d.getUTCDate(), 15);
    } finally {
      await driver.close();
      await srv.close();
    }

    // Truncated HandshakeV10 (missing NUL terminator after version) fails cleanly without crashing
    const badHsSockets = new Set();
    const badHsSrv = net.createServer((sock) => {
      badHsSockets.add(sock);
      sock.on('error', () => {});
      sock.on('close', () => badHsSockets.delete(sock));
      sock.write(mysqlFrame(Buffer.from([10, 0x38, 0x2e, 0x30]), 0).buf);
    });
    await new Promise((r) => badHsSrv.listen(0, '127.0.0.1', () => r(undefined)));
    const badHsPort = /** @type {net.AddressInfo} */ (badHsSrv.address()).port;
    const badHsDriver = createMysqlDriver({ host: '127.0.0.1', port: badHsPort, user: 'u', password: 'pw' });
    try {
      await assert.rejects(() => badHsDriver.connect(), /missing server version NUL/i);
    } finally {
      await badHsDriver.close();
      for (const s of badHsSockets) s.destroy();
      await new Promise((r) => badHsSrv.close(() => r(undefined)));
    }
  });

  it('aborts queued commands immediately, evicts busy connections on release, aborts handshakes on close(), tracks isConnected, and supports socketPath', async () => {
    let finishSlowA = null;
    const srv = await startMockMysqlServer({
      onQuery({ sql, sendResultSet }) {
        if (sql.includes('SLOW_A')) {
          finishSlowA = () => sendResultSet([{ name: 'a', type: 0x03 }], [lenencStr('99')]);
          return true;
        }
        if (sql.includes('BUSY_RELEASE')) {
          return true;
        }
        return false;
      },
    });
    const driver = createMysqlDriver({ host: srv.host, port: srv.port, user: 'u', password: 'secret', max: 1 });
    try {
      assert.equal(driver.isConnected, false);
      await driver.connect();
      assert.equal(driver.isConnected, true);

      // 1. Queued query B aborts immediately while query A completes cleanly
      const conn = await driver.acquireConnection();
      const qA = conn.query('SELECT SLOW_A');
      const acB = new AbortController();
      const qB = conn.query('SELECT QUEUED_B', [], { signal: acB.signal });

      const t0 = Date.now();
      setTimeout(() => acB.abort(new Error('mysql-queued-aborted')), 15);
      await assert.rejects(() => qB, /mysql-queued-aborted/);
      assert.ok(Date.now() - t0 < 500, 'Queued MySQL query must reject immediately on abort');

      assert.ok(finishSlowA);
      finishSlowA();
      const resA = await qA;
      assert.equal(resA.rows[0].a, 99);
      await driver.releaseConnection(conn);

      // 2. Releasing connection with in-flight command evicts it cleanly
      const conn2 = await driver.acquireConnection();
      const dangling = conn2.query('SELECT BUSY_RELEASE');
      const danglingRej = assert.rejects(() => dangling, /closed/i);
      await driver.releaseConnection(conn2);
      await danglingRej;
      assert.equal(driver.poolStats.total, 0);
      assert.equal(await driver.ping(), true);
    } finally {
      await driver.close();
      assert.equal(driver.isConnected, false);
      await srv.close();
    }

    // 3. close() aborts in-flight handshakes and rejects shifted waiters promptly
    const stallSockets = new Set();
    const stallSrv = net.createServer((s) => {
      stallSockets.add(s);
      s.on('error', () => {});
      s.on('close', () => stallSockets.delete(s));
    });
    await new Promise((r) => stallSrv.listen(0, '127.0.0.1', () => r(undefined)));
    const stallPort = /** @type {net.AddressInfo} */ (stallSrv.address()).port;
    const dStall = createMysqlDriver({
      host: '127.0.0.1',
      port: stallPort,
      max: 1,
      connectTimeoutMs: 10_000,
      acquireTimeoutMs: 10_000,
    });
    try {
      const c1 = dStall.acquireConnection();
      const w1 = dStall.acquireConnection();
      const c1Rej = assert.rejects(() => c1, /closed/i);
      const w1Rej = assert.rejects(() => w1, /closed/i);
      await new Promise((r) => setTimeout(r, 25));
      const t0 = Date.now();
      await dStall.close();
      await Promise.all([c1Rej, w1Rej]);
      assert.ok(Date.now() - t0 < 1000);
    } finally {
      for (const s of stallSockets) s.destroy();
      await new Promise((r) => stallSrv.close(() => r(undefined)));
    }

    // 3b. Timeout during MySQL TLS upgrade destroys rawSocket & tlsSocket cleanly without unhandled 'error' event
    const tlsHangSockets = new Set();
    const tlsHangSrv = net.createServer((sock) => {
      tlsHangSockets.add(sock);
      sock.on('error', () => {});
      sock.on('close', () => tlsHangSockets.delete(sock));
      const scramble = Buffer.alloc(20, 0x44);
      const caps =
        CLIENT_PROTOCOL_41 |
        CLIENT_SSL |
        CLIENT_SECURE_CONNECTION |
        CLIENT_PLUGIN_AUTH |
        CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA;
      const hsBody = Buffer.concat([
        Buffer.from([10]),
        Buffer.from('8.0.36-tlshang\0', 'utf8'),
        Buffer.from([1, 0, 0, 0]),
        scramble.subarray(0, 8),
        Buffer.from([0x00]),
        Buffer.from([caps & 0xff, (caps >>> 8) & 0xff]),
        Buffer.from([45, 0x02, 0x00]),
        Buffer.from([(caps >>> 16) & 0xff, (caps >>> 24) & 0xff]),
        Buffer.from([21]),
        Buffer.alloc(10),
        scramble.subarray(8, 20),
        Buffer.from([0x00]),
        Buffer.from('mysql_native_password\0', 'utf8'),
      ]);
      sock.write(mysqlFrame(hsBody, 0).buf);
      // Accept SSLRequest and TLS ClientHello, never reply
    });
    await new Promise((r) => tlsHangSrv.listen(0, '127.0.0.1', () => r(undefined)));
    const tlsHangPort = /** @type {net.AddressInfo} */ (tlsHangSrv.address()).port;
    const dTlsHang = createMysqlDriver({
      host: '127.0.0.1',
      port: tlsHangPort,
      user: 'u',
      password: 'pw',
      ssl: { rejectUnauthorized: false },
      connectTimeoutMs: 60,
    });
    try {
      await assert.rejects(() => dTlsHang.connect(), /timed out/i);
      await new Promise((r) => setTimeout(r, 25));
    } finally {
      await dTlsHang.close();
      for (const s of tlsHangSockets) s.destroy();
      await new Promise((r) => tlsHangSrv.close(() => r(undefined)));
    }

    // 4. Unix domain socket / Windows named pipe (`socketPath`) support
    const pipePath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\nulweld-mysql-test-${process.pid}-${Date.now()}`
        : path.join(os.tmpdir(), `nulweld-mysql-test-${process.pid}-${Date.now()}.sock`);
    const pipeSockets = new Set();
    const pipeSrv = net.createServer((sock) => {
      pipeSockets.add(sock);
      sock.on('error', () => {});
      sock.on('close', () => pipeSockets.delete(sock));
      const scramble = Buffer.alloc(20, 0x43);
      const caps =
        CLIENT_PROTOCOL_41 |
        CLIENT_TRANSACTIONS |
        CLIENT_SECURE_CONNECTION |
        CLIENT_PLUGIN_AUTH |
        CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA |
        CLIENT_DEPRECATE_EOF;
      const hsBody = Buffer.concat([
        Buffer.from([10]),
        Buffer.from('8.0.36-pipe\0', 'utf8'),
        Buffer.from([1, 0, 0, 0]),
        scramble.subarray(0, 8),
        Buffer.from([0x00]),
        Buffer.from([caps & 0xff, (caps >>> 8) & 0xff]),
        Buffer.from([45, 0x02, 0x00]),
        Buffer.from([(caps >>> 16) & 0xff, (caps >>> 24) & 0xff]),
        Buffer.from([21]),
        Buffer.alloc(10),
        scramble.subarray(8, 20),
        Buffer.from([0x00]),
        Buffer.from('mysql_native_password\0', 'utf8'),
      ]);
      sock.write(mysqlFrame(hsBody, 0).buf);
      let authed = false;
      sock.on('data', (chunk) => {
        if (!authed) {
          authed = true;
          sock.write(mysqlFrame(okPacket(0, 0, SERVER_STATUS_AUTOCOMMIT), 2).buf);
          return;
        }
        const cmd = chunk[4];
        if (cmd === 0x01) {
          sock.end();
        } else if (cmd === 0x0e) {
          sock.write(mysqlFrame(okPacket(0, 0, SERVER_STATUS_AUTOCOMMIT), 1).buf);
        }
      });
    });
    await new Promise((r) => pipeSrv.listen(pipePath, () => r(undefined)));
    const pipeDriver = createMysqlDriver({ socketPath: pipePath, user: 'u', password: 'pw' });
    try {
      assert.equal(await pipeDriver.ping(), true);
    } finally {
      await pipeDriver.close();
      for (const s of pipeSockets) s.destroy();
      await new Promise((r) => pipeSrv.close(() => r(undefined)));
      if (process.platform !== 'win32') {
        await fs.rm(pipePath, { force: true }).catch(() => {});
      }
    }
  });

  it('hardens adaptMysql2Pool(): uses query() for 0-param and execute() for parameterized SQL, destroys on failed rollback/error, and awaits asyncDispose', async () => {
    const calls = [];
    const makeFakeConn = ({ failRollback = false, slowRollback = false } = {}) => {
      const emitter = new EventEmitter();
      return Object.assign(emitter, {
        async query(sql, params) {
          calls.push({ method: 'query', sql, params });
          return [[{ via: 'query' }], []];
        },
        async execute(sql, params) {
          calls.push({ method: 'execute', sql, params });
          return [[{ via: 'execute' }], []];
        },
        async beginTransaction() {
          calls.push({ method: 'beginTransaction' });
        },
        async rollback() {
          calls.push({ method: 'rollback' });
          if (slowRollback) await new Promise((r) => setTimeout(r, 25));
          if (failRollback) throw new Error('mysql rollback failed');
        },
        release() {
          calls.push({ method: 'release' });
        },
        destroy() {
          calls.push({ method: 'destroy' });
        },
      });
    };

    // 1. Parameterless -> query(), parameterized -> execute()
    const pool = {
      async query(sql, params) {
        calls.push({ method: 'pool.query', sql, params });
        return [[{ ok: 1 }], []];
      },
      async execute(sql, params) {
        calls.push({ method: 'pool.execute', sql, params });
        return [[{ ok: 2 }], []];
      },
      async getConnection() {
        return makeFakeConn();
      },
    };
    const driver = adaptMysql2Pool(pool);
    await driver.query('SELECT 1');
    await driver.query('SELECT ?', [42]);
    assert.equal(calls[0].method, 'pool.query');
    assert.equal(calls[1].method, 'pool.execute');

    // 2. Failed rollback marks _broken -> destroy() on release
    const cFail = makeFakeConn({ failRollback: true });
    const dFail = adaptMysql2Pool({ async query() { return [[], []]; }, async getConnection() { return cFail; } });
    const connFail = await dFail.acquireConnection();
    await connFail.begin();
    await assert.rejects(() => connFail.rollback(), /mysql rollback failed/);
    await dFail.releaseConnection(connFail);
    assert.equal(calls[calls.length - 1].method, 'destroy');

    // 3. Checked-out 'error' event sets _broken -> destroy() on release & detaches listener
    const cErr = makeFakeConn();
    const dErr = adaptMysql2Pool({ async query() { return [[], []]; }, async getConnection() { return cErr; } });
    const connErr = await dErr.acquireConnection();
    assert.equal(cErr.listenerCount('error'), 1);
    cErr.emit('error', new Error('conn drop'));
    await dErr.releaseConnection(connErr);
    assert.equal(cErr.listenerCount('error'), 0);
    assert.equal(calls[calls.length - 1].method, 'destroy');

    // 4. [Symbol.asyncDispose]() awaits async rollback promise from releaseConnection()
    const cSlow = makeFakeConn({ slowRollback: true });
    const dSlow = adaptMysql2Pool({ async query() { return [[], []]; }, async getConnection() { return cSlow; } });
    const connSlow = await dSlow.acquireConnection();
    await connSlow.begin();
    const startIdx = calls.length;
    await connSlow[Symbol.asyncDispose]();
    const after = calls.slice(startIdx).map((c) => c.method);
    assert.deepEqual(after, ['rollback', 'release']);
  });

  it('[H-17][Low] MySQL upsert() enforces built-in softDelete scope protection and DataSource forwards timezone/socketPath/acquireTimeoutMs', async () => {
    const SoftItem = defineEntity({
      name: 'MySoftItem',
      table: 'my_soft_items',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        sku: col.varchar(32).notNull().unique(),
        title: col.varchar(64).notNull(),
        deletedAt: col.deletedAt(),
      },
    });

    const executed = [];
    const ds = new DataSource({
      type: 'custom',
      driver: adaptMysql2Pool({
        async execute(text, params) {
          executed.push({ text, params });
          return [{ affectedRows: 1, insertId: 1 }, []];
        },
        async query(text, params) {
          executed.push({ text, params });
          return [{ affectedRows: 1, insertId: 1 }, []];
        },
      }),
      entities: [SoftItem],
    });
    const repo = ds.getRepository(SoftItem);

    // Must reject unsafe MySQL upsert on soft-deletable entity when softDelete scope is active
    await assert.rejects(
      () => repo.upsert({ sku: 'SKU-1', title: 'Active' }, ['sku']),
      (err) => err instanceof ScopeError && err.scopeName === 'softDelete'
    );

    // Allowed with withDeleted: true
    await repo.upsert({ sku: 'SKU-1', title: 'Active' }, ['sku'], { withDeleted: true });
    const upsertSql = executed.find((q) => q.text.includes('ON DUPLICATE KEY UPDATE'));
    assert.ok(upsertSql, 'Expected MySQL ON DUPLICATE KEY UPDATE');
    assert.ok(!upsertSql.text.includes('`deleted_at` = VALUES(`deleted_at`)'), 'deleted_at must not be overwritten');

    // Also allowed with explicit withoutScopes: ['softDelete']
    await repo.upsert({ sku: 'SKU-2', title: 'Active 2' }, ['sku'], { withoutScopes: ['softDelete'] });
    assert.equal(executed.filter((q) => q.text.includes('ON DUPLICATE KEY UPDATE')).length, 2);

    // DataSource forwards timezone, socketPath, and acquireTimeoutMs to MysqlDriver
    const myDs = new DataSource({
      type: 'mysql',
      timezone: '+02:00',
      socketPath: '/tmp/nulweld-test.sock',
      acquireTimeoutMs: 4321,
    });
    assert.equal(myDs.driver.config.timezone, '+02:00');
    assert.equal(myDs.driver.config.socketPath, '/tmp/nulweld-test.sock');
    assert.equal(myDs.driver.config.acquireTimeoutMs, 4321);
  });

  it('[M-10][L-5] cleans up partial warmup sockets on MysqlDriver.connect() failure, rejects embedded NUL in caching_sha2_password, and validates legacy COM_STMT_PREPARE intermediate EOF packets', async () => {
    // 1. [M-10] Partial warmup failure in MysqlDriver.connect() evicts opened sockets
    const warmupSrv = await startMockMysqlServer({
      authPlugin: 'mysql_native_password',
      password: 'secret',
      failConnectionNumbers: new Set([2]),
    });
    const warmupDriver = createMysqlDriver({
      host: '127.0.0.1',
      port: warmupSrv.port,
      password: 'secret',
      min: 3,
      max: 5,
      idleTimeoutMs: 5000,
    });
    try {
      await assert.rejects(() => warmupDriver.connect());
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(warmupDriver.poolStats.total, 0, 'Partial warmup failure must evict all opened MySQL clients');
      assert.equal(warmupDriver.isConnected, false, 'MysqlDriver must not report connected after failed warmup');
      assert.equal(warmupSrv.openSocketCount, 0, 'All partially warmed MySQL sockets must be closed on server');
    } finally {
      await warmupDriver.close();
      await warmupSrv.close();
    }

    // 2. [L-5] Part A: encryptCachingSha2Password rejects embedded NUL byte with TypeError
    const rsaPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pubPem = String(rsaPair.publicKey.export({ type: 'spki', format: 'pem' }));
    assert.throws(
      () => encryptCachingSha2Password('pass\0word', Buffer.alloc(20, 0x41), pubPem),
      TypeError
    );

    // 2. [L-5] Part B: TLS caching_sha2_password full auth rejects embedded NUL password before sending plaintext
    const tlsCreds = generateSelfSignedCert();
    const tlsFullSrv = await startMockMysqlServer({
      authPlugin: 'caching_sha2_password',
      cachingSha2FastAuth: false,
      password: 'pass',
      tlsCreds,
    });
    const tlsNulDriver = createMysqlDriver({
      host: '127.0.0.1',
      port: tlsFullSrv.port,
      password: 'pass\0truncated',
      ssl: { rejectUnauthorized: false },
      allowPublicKeyRetrieval: true,
    });
    try {
      await assert.rejects(() => tlsNulDriver.connect(), TypeError);
    } finally {
      await tlsNulDriver.close();
      await tlsFullSrv.close();
    }

    // 3. [L-5] Part C: Legacy non-DEPRECATE_EOF COM_STMT_PREPARE validates intermediate EOF packets
    const badModes = [
      { label: 'param-err', phase: 'param', pkt: errPacket(1064, '42000', 'Param EOF error'), expectClass: MysqlError },
      { label: 'param-empty', phase: 'param', pkt: Buffer.alloc(0), expectRe: /Empty MySQL EOF/i },
      { label: 'param-bad-header', phase: 'param', pkt: Buffer.from([0x05, 0x00]), expectRe: /Expected MySQL EOF/i },
      { label: 'col-err', phase: 'col', pkt: errPacket(1064, '42000', 'Col EOF error'), expectClass: MysqlError },
      { label: 'col-empty', phase: 'col', pkt: Buffer.alloc(0), expectRe: /Empty MySQL EOF/i },
      { label: 'col-bad-header', phase: 'col', pkt: Buffer.from([0x07, 0x00]), expectRe: /Expected MySQL EOF/i },
    ];
    for (const mode of badModes) {
      const legacySrv = await startMockMysqlServer({
        authPlugin: 'mysql_native_password',
        password: 'secret',
        deprecateEof: false,
        onStmtPrepare({ seq, statusFlags, sendPkt }) {
          const prepOk = Buffer.alloc(12);
          prepOk[0] = 0x00;
          prepOk.writeUInt32LE(1, 1);
          prepOk.writeUInt16LE(1, 5); // numCols = 1
          prepOk.writeUInt16LE(1, 7); // numParams = 1
          let s = sendPkt(prepOk, seq);
          s = sendPkt(colDefPacket({ name: '?', type: 0xfd }), s);
          if (mode.phase === 'param') {
            sendPkt(mode.pkt, s);
            return true;
          }
          s = sendPkt(eofPacket(statusFlags), s);
          s = sendPkt(colDefPacket({ name: 'col', type: 0xfd }), s);
          sendPkt(mode.pkt, s);
          return true;
        },
      });
      const legacyDriver = createMysqlDriver({
        host: '127.0.0.1',
        port: legacySrv.port,
        password: 'secret',
      });
      try {
        await assert.rejects(
          () => legacyDriver.query('SELECT ?', [1]),
          mode.expectClass ?? mode.expectRe,
          `Legacy COM_STMT_PREPARE mode "${mode.label}" must reject invalid intermediate EOF`
        );
      } finally {
        await legacyDriver.close();
        await legacySrv.close();
      }
    }
  });

  it('[M-5][M-7][M-8][L-5] deduplicates concurrent connect() calls, redacts passwords containing @, evicts broken clients on mid-prepare ERR_Packet, and honors per-call acquireTimeoutMs', async () => {
    // 1. [M-5] Concurrent connect() calls await the same handshake promise and clean up partial pool on failure
    const failSrv = await startMockMysqlServer({
      authPlugin: 'mysql_native_password',
      password: 'secret',
      failConnectionNumbers: new Set([2]),
    });
    const failDriver = createMysqlDriver({
      host: '127.0.0.1',
      port: failSrv.port,
      password: 'secret',
      min: 3,
      max: 5,
      idleTimeoutMs: 5000,
    });
    try {
      const [r1, r2] = await Promise.allSettled([failDriver.connect(), failDriver.connect()]);
      assert.equal(r1.status, 'rejected', 'First concurrent MySQL connect() must reject on partial warmup failure');
      assert.equal(r2.status, 'rejected', 'Second concurrent MySQL connect() must NOT resolve early before handshake finishes');
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(failDriver.isConnected, false, 'MysqlDriver must remain disconnected after concurrent connect() failure');
      assert.equal(failDriver.poolStats.total, 0, 'Partial pool must be cleaned up after concurrent connect() failure');
      assert.equal(failSrv.openSocketCount, 0, 'Server sockets must all be closed after concurrent connect() failure');
    } finally {
      await failDriver.close();
      await failSrv.close();
    }

    // Concurrent connect() on healthy server resolves both callers only once all `min` clients are ready
    const okSrv = await startMockMysqlServer({
      authPlugin: 'mysql_native_password',
      password: 'secret',
    });
    const okDriver = createMysqlDriver({
      host: '127.0.0.1',
      port: okSrv.port,
      password: 'secret',
      min: 2,
      max: 4,
    });
    try {
      await Promise.all([okDriver.connect(), okDriver.connect()]);
      assert.equal(okDriver.isConnected, true);
      assert.equal(okDriver.poolStats.total, 2);
    } finally {
      await okDriver.close();
      await okSrv.close();
    }

    // 2. [M-7] Unencoded `@` in password must NOT leak password suffix in invalid-URL errors
    assert.throws(
      () => parseMysqlConnectionString('mysql://admin:p@ssW0rd!@bad host:3306/mydb?email=a@b.com'),
      (err) => {
        assert.ok(err instanceof TypeError);
        assert.ok(!err.message.includes('ssW0rd'), `Password suffix leaked in error: ${err.message}`);
        assert.ok(!err.message.includes('p@ss'), `Password prefix leaked in error: ${err.message}`);
        assert.ok(err.message.includes('mysql://***@bad host:3306/mydb?email=a@b.com'), `Unexpected redacted URL: ${err.message}`);
        return true;
      }
    );

    // 3. [M-8] Mid-prepare ERR_Packet (at param-EOF or col-EOF) MUST mark wire client broken and evict it from pool,
    //    whereas initial COM_STMT_PREPARE ERR_Packet (before statementId allocated) keeps the healthy connection pooled
    for (const phase of ['param', 'col']) {
      let failOnce = true;
      const errSrv = await startMockMysqlServer({
        authPlugin: 'mysql_native_password',
        password: 'secret',
        deprecateEof: false,
        onStmtPrepare({ seq, statusFlags, sendPkt }) {
          if (!failOnce) return false;
          failOnce = false;
          const prepOk = Buffer.alloc(12);
          prepOk[0] = 0x00;
          prepOk.writeUInt32LE(77, 1); // statementId allocated!
          prepOk.writeUInt16LE(1, 5); // numCols = 1
          prepOk.writeUInt16LE(1, 7); // numParams = 1
          let s = sendPkt(prepOk, seq);
          s = sendPkt(colDefPacket({ name: '?', type: 0xfd }), s);
          if (phase === 'param') {
            sendPkt(errPacket(1064, '42000', 'Mid-prepare param ERR'), s);
            return true;
          }
          s = sendPkt(eofPacket(statusFlags), s);
          s = sendPkt(colDefPacket({ name: 'col', type: 0xfd }), s);
          sendPkt(errPacket(1064, '42000', 'Mid-prepare col ERR'), s);
          return true;
        },
      });
      const errDriver = createMysqlDriver({
        host: '127.0.0.1',
        port: errSrv.port,
        password: 'secret',
        max: 1,
      });
      try {
        await assert.rejects(() => errDriver.query('SELECT ?', [1]), MysqlError);
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(errDriver.poolStats.total, 0, `Mid-prepare ${phase}-EOF ERR_Packet must evict broken client from pool`);
        assert.equal(errSrv.openSocketCount, 0, `Broken socket must be closed after mid-prepare ${phase}-EOF ERR_Packet`);
        // Pool recovers cleanly with a fresh healthy socket
        const healthy = await errDriver.query('SELECT 1');
        assert.equal(healthy.rows.length, 1);
      } finally {
        await errDriver.close();
        await errSrv.close();
      }
    }

    // Initial COM_STMT_PREPARE ERR_Packet (before statementId allocated) keeps connection healthy in pool
    const initErrSrv = await startMockMysqlServer({
      authPlugin: 'mysql_native_password',
      password: 'secret',
      deprecateEof: false,
      onStmtPrepare({ seq, sendPkt }) {
        sendPkt(errPacket(1064, '42000', 'Syntax error on prepare'), seq);
        return true;
      },
    });
    const initErrDriver = createMysqlDriver({
      host: '127.0.0.1',
      port: initErrSrv.port,
      password: 'secret',
      max: 1,
    });
    try {
      await assert.rejects(() => initErrDriver.query('SELECT ?', [1]), MysqlError);
      assert.equal(initErrDriver.poolStats.total, 1, 'Initial COM_STMT_PREPARE ERR_Packet should preserve healthy pooled client');
    } finally {
      await initErrDriver.close();
      await initErrSrv.close();
    }

    // 4. [L-5] acquireConnection({ acquireTimeoutMs }) overrides pool default timeout and validates invalid values
    const toSrv = await startMockMysqlServer({
      authPlugin: 'mysql_native_password',
      password: 'secret',
    });
    const toDriver = createMysqlDriver({
      host: '127.0.0.1',
      port: toSrv.port,
      password: 'secret',
      min: 1,
      max: 1,
      acquireTimeoutMs: 5000,
    });
    try {
      await toDriver.connect();
      const held = await toDriver.acquireConnection();
      try {
        const t0 = performance.now();
        await assert.rejects(
          () => toDriver.acquireConnection({ acquireTimeoutMs: 40 }),
          /MySQL pool acquire timed out after 40ms/
        );
        const elapsed = performance.now() - t0;
        assert.ok(elapsed < 1000, `Expected per-call acquireTimeoutMs=40 to time out quickly, took ${elapsed.toFixed(1)}ms`);
        await assert.rejects(() => toDriver.acquireConnection({ acquireTimeoutMs: 0 }), RangeError);
        await assert.rejects(() => toDriver.acquireConnection({ acquireTimeoutMs: -5 }), RangeError);
        await assert.rejects(() => toDriver.acquireConnection({ acquireTimeoutMs: Number.NaN }), RangeError);
      } finally {
        await toDriver.releaseConnection(held);
      }
    } finally {
      await toDriver.close();
      await toSrv.close();
    }
  });
});
