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

import { PostgresDialect, createPostgresDialect } from '../../packages/orm/dialects/postgres-dialect.js';
import {
  PostgresDriver,
  createPostgresDriver,
  PostgresError,
  parsePostgresConnectionString,
  parsePgArray,
} from '../../packages/orm/drivers/postgres-driver.js';
import { adaptPgPool } from '../../packages/orm/drivers/adapters.js';
import { DataSource } from '../../packages/orm/index.js';

// ---------------------------------------------------------------------------
// Minimal Pure-JS Self-Signed X.509 Certificate Builder (Zero External Deps)
// ---------------------------------------------------------------------------

/**
 * @param {number} tag
 * @param {Buffer} content
 * @returns {Buffer}
 */
function derTag(tag, content) {
  const len = content.length;
  /** @type {Buffer} */
  let lenBuf;
  if (len < 0x80) {
    lenBuf = Buffer.from([len]);
  } else if (len < 0x100) {
    lenBuf = Buffer.from([0x81, len]);
  } else {
    lenBuf = Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
  }
  return Buffer.concat([Buffer.from([tag]), lenBuf, content]);
}

/**
 * Generate an ephemeral self-signed RSA X.509 certificate + key PEM pair in pure Node.js.
 * @returns {{ key: string, cert: string }}
 */
function generateSelfSignedCert() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spkiDer = /** @type {Buffer} */ (publicKey.export({ type: 'spki', format: 'der' }));

  // OID 1.2.840.113549.1.1.11 (sha256WithRSAEncryption) + NULL
  const sigAlg = derTag(
    0x30,
    Buffer.concat([
      Buffer.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]),
      Buffer.from([0x05, 0x00]),
    ])
  );

  // CN=localhost
  const cnOid = Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]);
  const cnVal = derTag(0x0c, Buffer.from('localhost', 'utf8'));
  const name = derTag(0x30, derTag(0x31, derTag(0x30, Buffer.concat([cnOid, cnVal]))));

  const validity = derTag(
    0x30,
    Buffer.concat([
      derTag(0x17, Buffer.from('240101000000Z', 'ascii')),
      derTag(0x17, Buffer.from('350101000000Z', 'ascii')),
    ])
  );

  const versionV3 = derTag(0xa0, Buffer.from([0x02, 0x01, 0x02]));
  const serial = Buffer.from([0x02, 0x01, 0x01]);

  const tbs = derTag(0x30, Buffer.concat([versionV3, serial, sigAlg, name, validity, name, spkiDer]));
  const signature = crypto.sign('sha256', tbs, privateKey);
  const sigBitString = derTag(0x03, Buffer.concat([Buffer.from([0x00]), signature]));
  const certDer = derTag(0x30, Buffer.concat([tbs, sigAlg, sigBitString]));

  const b64 = certDer.toString('base64').replace(/(.{64})/g, '$1\n');
  return {
    key: String(privateKey.export({ type: 'pkcs8', format: 'pem' })),
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
  };
}

// ---------------------------------------------------------------------------
// Real Ephemeral PostgreSQL v3.0 Wire-Protocol Mock Server
// ---------------------------------------------------------------------------

/**
 * @param {number} typeByte
 * @param {Buffer[]} chunks
 * @returns {Buffer}
 */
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

/**
 * Build a PG `RowDescription` ('T') packet.
 * @param {Array<{ name: string, oid: number, format?: number }>} cols
 */
function pgRowDesc(cols) {
  const parts = [i16(cols.length)];
  for (let i = 0; i < cols.length; i++) {
    const c = cols[i];
    parts.push(cstr(c.name), i32(0), i16(i + 1), i32(c.oid), i16(-1), i32(-1), i16(c.format ?? 0));
  }
  return pgFrame(0x54 /* 'T' */, parts);
}

/**
 * Build a PG `DataRow` ('D') packet.
 * @param {Array<string | Buffer | null>} vals
 */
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

/**
 * Build a PG `ErrorResponse` ('E') packet.
 * @param {Record<string, string>} fieldMap
 */
function pgError(fieldMap) {
  const parts = [];
  for (const [k, v] of Object.entries(fieldMap)) {
    parts.push(Buffer.from([k.charCodeAt(0)]), cstr(v));
  }
  parts.push(Buffer.from([0]));
  return pgFrame(0x45 /* 'E' */, parts);
}

/** @param {'I' | 'T' | 'E'} status */
function pgReady(status = 'I') {
  return pgFrame(0x5a /* 'Z' */, [Buffer.from([status.charCodeAt(0)])]);
}

/** @param {string} tag */
function pgCommandComplete(tag) {
  return pgFrame(0x43 /* 'C' */, [cstr(tag)]);
}

/**
 * Start a mock PostgreSQL v3.0 TCP (+ optional TLS) server on `127.0.0.1:0`.
 * @param {object} [opts]
 */
async function startMockPgServer(opts = {}) {
  const {
    authMode = 'trust', // 'trust' | 'cleartext' | 'md5' | 'scram'
    password = 'secret',
    tamperServerSignature = false,
    tamperServerNonce = false,
    tlsCreds = null, // { key, cert } or null
    fragmentBytes = 0, // if > 0, chunk writes to test streaming parser
    onQuery = null,
    onCancel = null,
    resetCancelSocket = false,
    failConnectionNumbers = null,
  } = opts;

  let nextPid = 1000;
  /** @type {Map<number, { secretKey: number, cancelFn: (() => void) | null }>} */
  const activeBackends = new Map();
  /** @type {Set<net.Socket | tls.TLSSocket>} */
  const openSockets = new Set();
  /** @type {Array<{ sql: string, params: any[], extended: boolean, formats: number[], oids: number[] }>} */
  const recordedQueries = [];
  /** @type {Array<{ pid: number, secretKey: number }>} */
  const cancelRequests = [];
  let terminatedCount = 0;
  let totalConnections = 0;

  /**
   * Write buffer optionally fragmented into tiny chunks to verify streaming reassembly.
   * @param {net.Socket | tls.TLSSocket} sock
   * @param {Buffer} buf
   */
  const send = (sock, buf) => {
    if (sock.destroyed) return;
    if (!fragmentBytes) {
      sock.write(buf);
      return;
    }
    for (let i = 0; i < buf.length; i += fragmentBytes) {
      sock.write(buf.subarray(i, Math.min(buf.length, i + fragmentBytes)));
    }
  };

  const server = net.createServer((rawSocket) => {
    rawSocket.setNoDelay(true);
    totalConnections++;
    const connNum = totalConnections;
    /** @type {net.Socket | tls.TLSSocket} */
    let sock = rawSocket;
    openSockets.add(sock);

    const pid = ++nextPid;
    const secretKey = crypto.randomInt(1, 0x7fffffff);
    const backendEntry = { secretKey, cancelFn: /** @type {(() => void) | null} */ (null) };
    activeBackends.set(pid, backendEntry);

    let startupDone = false;
    let buf = Buffer.alloc(0);
    /** @type {'I' | 'T' | 'E'} */
    let txStatus = 'I';
    let startupUser = '';
    /** @type {Buffer | null} */
    let md5Salt = null;
    /** @type {any} */
    let scramCtx = null;
    /** @type {{ sql: string, oids: number[], params: any[], formats: number[], steps: string[] } | null} */
    let extState = null;

    const finishStartup = () => {
      send(
        sock,
        Buffer.concat([
          pgFrame(0x52, [i32(0)]), // AuthenticationOk
          pgFrame(0x53, [cstr('server_version'), cstr('16.4')]),
          pgFrame(0x53, [cstr('client_encoding'), cstr('UTF8')]),
          pgFrame(0x4b, [i32(pid), i32(secretKey)]), // BackendKeyData
          pgReady('I'),
        ])
      );
    };

    /**
     * @param {string} sql
     * @param {any[]} params
     * @param {boolean} extended
     * @param {number[]} formats
     * @param {number[]} oids
     */
    const executeSql = (sql, params, extended, formats, oids) => {
      recordedQueries.push({ sql, params, extended, formats, oids });
      const upper = sql.trim().toUpperCase();

      if (onQuery) {
        const handled = onQuery({
          sql,
          params,
          extended,
          formats,
          oids,
          sock,
          txStatus,
          setTxStatus: (/** @type {'I' | 'T' | 'E'} */ s) => { txStatus = s; },
          send: (/** @type {Buffer} */ b) => send(sock, b),
          registerCancel: (/** @type {() => void} */ fn) => { backendEntry.cancelFn = fn; },
        });
        if (handled) return;
      }

      if (upper === 'BEGIN' || upper.startsWith('BEGIN ')) {
        txStatus = 'T';
        send(sock, Buffer.concat([pgCommandComplete('BEGIN'), pgReady(txStatus)]));
        return;
      }
      if (upper === 'COMMIT') {
        txStatus = 'I';
        send(sock, Buffer.concat([pgCommandComplete('COMMIT'), pgReady(txStatus)]));
        return;
      }
      if (upper === 'ROLLBACK') {
        txStatus = 'I';
        send(sock, Buffer.concat([pgCommandComplete('ROLLBACK'), pgReady(txStatus)]));
        return;
      }
      if (upper.startsWith('SAVEPOINT ')) {
        send(sock, Buffer.concat([pgCommandComplete('SAVEPOINT'), pgReady(txStatus)]));
        return;
      }
      if (upper.startsWith('RELEASE SAVEPOINT ')) {
        send(sock, Buffer.concat([pgCommandComplete('RELEASE'), pgReady(txStatus)]));
        return;
      }
      if (upper.startsWith('ROLLBACK TO SAVEPOINT ')) {
        send(sock, Buffer.concat([pgCommandComplete('ROLLBACK'), pgReady(txStatus)]));
        return;
      }
      if (upper === 'SELECT 1') {
        send(
          sock,
          Buffer.concat([
            pgRowDesc([{ name: '?column?', oid: 23 }]),
            pgDataRow(['1']),
            pgCommandComplete('SELECT 1'),
            pgReady(txStatus),
          ])
        );
        return;
      }
      // Default echo response
      send(
        sock,
        Buffer.concat([
          pgRowDesc([{ name: 'echo_sql', oid: 25 }, { name: 'param_count', oid: 23 }]),
          pgDataRow([sql, String(params.length)]),
          pgCommandComplete('SELECT 1'),
          pgReady(txStatus),
        ])
      );
    };

    const handleData = (/** @type {Buffer} */ chunk) => {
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
            // SSLRequest
            if (tlsCreds) {
              sock.write(Buffer.from('S', 'ascii'));
              sock.removeListener('data', handleData);
              const tlsSock = new tls.TLSSocket(/** @type {net.Socket} */ (sock), {
                isServer: true,
                key: tlsCreds.key,
                cert: tlsCreds.cert,
              });
              openSockets.delete(sock);
              openSockets.add(tlsSock);
              sock = tlsSock;
              tlsSock.on('data', handleData);
              tlsSock.on('error', () => {});
              tlsSock.on('close', () => {
                openSockets.delete(tlsSock);
                activeBackends.delete(pid);
              });
              return;
            }
            sock.write(Buffer.from('N', 'ascii'));
            continue;
          }

          if (code === 80877102) {
            // CancelRequest
            const targetPid = pkt.readInt32BE(8);
            const targetSecret = pkt.readInt32BE(12);
            const overTls = sock instanceof tls.TLSSocket;
            cancelRequests.push({ pid: targetPid, secretKey: targetSecret, overTls });
            const target = activeBackends.get(targetPid);
            if (target && target.secretKey === targetSecret && target.cancelFn) {
              const fn = target.cancelFn;
              target.cancelFn = null;
              fn();
            }
            if (onCancel) onCancel({ pid: targetPid, secretKey: targetSecret, overTls });
            if (resetCancelSocket && typeof /** @type {any} */ (sock).resetAndDestroy === 'function') {
              /** @type {any} */ (sock).resetAndDestroy();
            } else {
              sock.end();
            }
            return;
          }

          // StartupMessage (protocol 3.0)
          startupDone = true;
          if (failConnectionNumbers && failConnectionNumbers.has(connNum)) {
            send(sock, pgError({ S: 'FATAL', C: '53300', M: 'too many connections (simulated transient failure)' }));
            sock.end();
            return;
          }
          let pos = 8;
          while (pos < pkt.length - 1) {
            const kEnd = pkt.indexOf(0, pos);
            if (kEnd === -1 || kEnd === pos) break;
            const k = pkt.subarray(pos, kEnd).toString('utf8');
            pos = kEnd + 1;
            const vEnd = pkt.indexOf(0, pos);
            const v = pkt.subarray(pos, vEnd === -1 ? pkt.length : vEnd).toString('utf8');
            pos = vEnd + 1;
            if (k === 'user') startupUser = v;
          }

          if (authMode === 'trust') {
            finishStartup();
          } else if (authMode === 'cleartext') {
            send(sock, pgFrame(0x52, [i32(3)]));
          } else if (authMode === 'md5') {
            md5Salt = crypto.randomBytes(4);
            send(sock, pgFrame(0x52, [i32(5), md5Salt]));
          } else if (authMode === 'scram') {
            send(sock, pgFrame(0x52, [i32(10), cstr('SCRAM-SHA-256'), Buffer.from([0])]));
          }
          continue;
        }

        // Standard framed Frontend message: type (1) + len (4) + payload (len - 4)
        if (buf.length < 5) return;
        const type = buf[0];
        const len = buf.readInt32BE(1);
        if (buf.length < 1 + len) return;
        const payload = buf.subarray(5, 1 + len);
        buf = buf.subarray(1 + len);

        if (type === 0x58 /* 'X' Terminate */) {
          terminatedCount++;
          sock.end();
          return;
        }

        if (type === 0x70 /* 'p' Password / SASL */) {
          if (authMode === 'cleartext') {
            const nul = payload.indexOf(0);
            const recvPwd = payload.subarray(0, nul === -1 ? payload.length : nul).toString('utf8');
            if (recvPwd === password) {
              finishStartup();
            } else {
              send(sock, pgError({ S: 'FATAL', C: '28P01', M: 'password authentication failed' }));
              sock.end();
              return;
            }
          } else if (authMode === 'md5' && md5Salt) {
            const nul = payload.indexOf(0);
            const recvHash = payload.subarray(0, nul === -1 ? payload.length : nul).toString('utf8');
            const inner = crypto.createHash('md5').update(password + startupUser, 'utf8').digest('hex');
            const expected = 'md5' + crypto.createHash('md5').update(inner, 'ascii').update(md5Salt).digest('hex');
            if (recvHash === expected) {
              finishStartup();
            } else {
              send(sock, pgError({ S: 'FATAL', C: '28P01', M: 'md5 authentication failed' }));
              sock.end();
              return;
            }
          } else if (authMode === 'scram') {
            if (!scramCtx) {
              // SASLInitialResponse
              const mechEnd = payload.indexOf(0);
              const mech = payload.subarray(0, mechEnd).toString('utf8');
              assert.equal(mech, 'SCRAM-SHA-256');
              const respLen = payload.readInt32BE(mechEnd + 1);
              const clientFirst = payload.subarray(mechEnd + 5, mechEnd + 5 + respLen).toString('utf8');
              const bare = clientFirst.slice(3); // strip 'n,,'
              const rMatch = /r=([^,]+)/.exec(bare);
              const clientNonce = rMatch ? rMatch[1] : '';
              const salt = crypto.randomBytes(16);
              const iterations = 4096;
              const serverNonce = tamperServerNonce
                ? 'WRONG_PREFIX_' + crypto.randomBytes(12).toString('base64')
                : clientNonce + crypto.randomBytes(12).toString('base64');
              const serverFirst = `r=${serverNonce},s=${salt.toString('base64')},i=${iterations}`;
              scramCtx = { bare, serverFirst, salt, iterations, serverNonce };
              send(sock, pgFrame(0x52, [i32(11), Buffer.from(serverFirst, 'utf8')]));
            } else {
              // SASLResponse
              const clientFinal = payload.toString('utf8');
              const pIdx = clientFinal.lastIndexOf(',p=');
              const clientFinalWithoutProof = clientFinal.slice(0, pIdx);
              const clientProof = Buffer.from(clientFinal.slice(pIdx + 3), 'base64');

              const saltedPwd = crypto.pbkdf2Sync(
                Buffer.from(password.normalize('NFKC'), 'utf8'),
                scramCtx.salt,
                scramCtx.iterations,
                32,
                'sha256'
              );
              const clientKey = crypto.createHmac('sha256', saltedPwd).update('Client Key').digest();
              const storedKey = crypto.createHash('sha256').update(clientKey).digest();
              const serverKey = crypto.createHmac('sha256', saltedPwd).update('Server Key').digest();
              const authMsg = `${scramCtx.bare},${scramCtx.serverFirst},${clientFinalWithoutProof}`;
              const clientSig = crypto.createHmac('sha256', storedKey).update(authMsg).digest();

              // Recover ClientKey = ClientProof XOR ClientSignature and verify SHA256(recovered) === StoredKey
              const recoveredClientKey = Buffer.allocUnsafe(clientProof.length);
              for (let i = 0; i < clientProof.length; i++) {
                recoveredClientKey[i] = clientProof[i] ^ clientSig[i];
              }
              const recoveredStoredKey = crypto.createHash('sha256').update(recoveredClientKey).digest();
              if (!crypto.timingSafeEqual(recoveredStoredKey, storedKey)) {
                send(sock, pgError({ S: 'FATAL', C: '28P01', M: 'SCRAM-SHA-256 authentication failed' }));
                sock.end();
                return;
              }

              let serverSig = crypto.createHmac('sha256', serverKey).update(authMsg).digest();
              if (tamperServerSignature) {
                serverSig = Buffer.from(serverSig);
                serverSig[0] ^= 0xff;
              }
              send(sock, pgFrame(0x52, [i32(12), Buffer.from(`v=${serverSig.toString('base64')}`, 'utf8')]));
              finishStartup();
            }
          }
          continue;
        }

        if (type === 0x51 /* 'Q' Simple Query */) {
          const nul = payload.indexOf(0);
          const sql = payload.subarray(0, nul === -1 ? payload.length : nul).toString('utf8');
          executeSql(sql, [], false, [], []);
          continue;
        }

        if (type === 0x50 /* 'P' Parse */) {
          const stmtEnd = payload.indexOf(0);
          const sqlEnd = payload.indexOf(0, stmtEnd + 1);
          const sql = payload.subarray(stmtEnd + 1, sqlEnd).toString('utf8');
          const oidCount = payload.readInt16BE(sqlEnd + 1);
          const oids = [];
          let pos = sqlEnd + 3;
          for (let i = 0; i < oidCount; i++) {
            oids.push(payload.readInt32BE(pos));
            pos += 4;
          }
          extState = { sql, oids, params: [], formats: [], steps: ['P'] };
          send(sock, pgFrame(0x31 /* '1' ParseComplete */, []));
          continue;
        }

        if (type === 0x42 /* 'B' Bind */) {
          if (!extState) continue;
          extState.steps.push('B');
          let pos = payload.indexOf(0) + 1; // portal
          pos = payload.indexOf(0, pos) + 1; // stmt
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
          extState.formats = formats;
          extState.params = params;
          send(sock, pgFrame(0x32 /* '2' BindComplete */, []));
          continue;
        }

        if (type === 0x44 /* 'D' Describe */) {
          if (extState) extState.steps.push('D');
          continue;
        }

        if (type === 0x45 /* 'E' Execute */) {
          if (extState) extState.steps.push('E');
          continue;
        }

        if (type === 0x53 /* 'S' Sync */) {
          if (extState) {
            extState.steps.push('S');
            const st = extState;
            extState = null;
            executeSql(st.sql, st.params, true, st.formats, st.oids);
          } else {
            send(sock, pgReady(txStatus));
          }
          continue;
        }
      }
    };

    rawSocket.on('data', handleData);
    rawSocket.on('error', () => {});
    rawSocket.on('close', () => {
      openSockets.delete(rawSocket);
      activeBackends.delete(pid);
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {net.AddressInfo} */ (server.address());

  return {
    host: '127.0.0.1',
    port: addr.port,
    recordedQueries,
    cancelRequests,
    get terminatedCount() { return terminatedCount; },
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
// 1. PostgresDialect Tests
// ---------------------------------------------------------------------------

describe('PostgresDialect', () => {
  it('exposes dialect capabilities and quotes identifiers safely', () => {
    const d = createPostgresDialect();
    assert.ok(d instanceof PostgresDialect);
    assert.equal(d.name, 'postgres');
    assert.equal(d.supportsReturning, true);
    assert.equal(d.supportsTransactionalDdl, true);

    assert.equal(d.quoteIdent('orders'), '"orders"');
    assert.equal(d.quoteIdent('weird"col'), '"weird""col"');
    assert.throws(() => d.quoteIdent(''), TypeError);
    assert.throws(() => d.quoteIdent('bad\0ident'), TypeError);
  });

  it('generates 1-based placeholders, column types, upsert, pagination, and introspection SQL', () => {
    const d = new PostgresDialect();
    assert.equal(d.placeholder(1), '$1');
    assert.equal(d.placeholder(12), '$12');
    assert.throws(() => d.placeholder(0), RangeError);

    assert.equal(d.mapColumnType({ kind: 'uuid' }), 'UUID');
    assert.equal(d.mapColumnType({ kind: 'int' }), 'INTEGER');
    assert.equal(d.mapColumnType({ kind: 'int', autoIncrement: true }), 'SERIAL');
    assert.equal(d.mapColumnType({ kind: 'bigint', autoIncrement: true }), 'BIGSERIAL');
    assert.equal(d.mapColumnType({ type: 'float' }), 'DOUBLE PRECISION');
    assert.equal(d.mapColumnType({ kind: 'decimal', precision: 12, scale: 2 }), 'NUMERIC(12, 2)');
    assert.equal(d.mapColumnType({ kind: 'varchar', length: 64 }), 'VARCHAR(64)');
    assert.equal(d.mapColumnType({ kind: 'text' }), 'TEXT');
    assert.equal(d.mapColumnType({ kind: 'boolean' }), 'BOOLEAN');
    assert.equal(d.mapColumnType({ kind: 'json' }), 'JSONB');
    assert.equal(d.mapColumnType({ kind: 'blob' }), 'BYTEA');
    assert.equal(d.mapColumnType({ kind: 'date' }), 'DATE');
    assert.equal(d.mapColumnType({ kind: 'datetime' }), 'TIMESTAMPTZ');
    assert.equal(d.mapColumnType({ kind: 'timestamp' }), 'TIMESTAMPTZ');
    assert.equal(d.mapColumnType({ kind: 'enum', enumValues: ['a', 'b'] }), 'TEXT');

    assert.equal(d.autoIncrementClause({ kind: 'int', autoIncrement: true }), 'SERIAL PRIMARY KEY');
    assert.equal(d.autoIncrementClause({ kind: 'bigint', autoIncrement: true }), 'BIGSERIAL PRIMARY KEY');

    assert.equal(
      d.upsertClause(['tenant_id', 'order_number'], ['status', 'total_amount']),
      'ON CONFLICT ("tenant_id", "order_number") DO UPDATE SET "status" = EXCLUDED."status", "total_amount" = EXCLUDED."total_amount"'
    );
    assert.equal(d.upsertClause(['id'], []), 'ON CONFLICT ("id") DO NOTHING');

    assert.equal(d.limitOffset(25, 50), 'LIMIT 25 OFFSET 50');
    assert.equal(d.limitOffset(10, null), 'LIMIT 10');
    assert.equal(d.limitOffset(null, 5), 'OFFSET 5');
    assert.equal(d.limitOffset(null, null), '');
    assert.throws(() => d.limitOffset(-1, 0), RangeError);

    assert.equal(d.nowExpression(), 'CURRENT_TIMESTAMP');
    assert.match(d.currentSchemaIntrospectionSql(), /information_schema\.tables/i);
  });

  it('parses postgres:// and postgresql:// connection strings accurately', () => {
    const cfg = parsePostgresConnectionString(
      'postgresql://alice:p%40ss%2Fword@db.example.com:5433/erp_prod?sslmode=verify-full&application_name=erp&max=20&min=2'
    );
    assert.equal(cfg.host, 'db.example.com');
    assert.equal(cfg.port, 5433);
    assert.equal(cfg.user, 'alice');
    assert.equal(cfg.password, 'p@ss/word');
    assert.equal(cfg.database, 'erp_prod');
    assert.equal(cfg.sslMode, 'require');
    assert.equal(cfg.sslOptions?.rejectUnauthorized, true);
    assert.equal(cfg.applicationName, 'erp');
    assert.equal(cfg.max, 20);
    assert.equal(cfg.min, 2);
  });
});

// ---------------------------------------------------------------------------
// 2. PostgreSQL Wire Protocol Authentication & TLS Tests
// ---------------------------------------------------------------------------

describe('PostgresDriver wire protocol authentication & TLS', () => {
  it('authenticates with AuthenticationOk, Cleartext, MD5, and full SCRAM-SHA-256', async () => {
    for (const authMode of ['trust', 'cleartext', 'md5', 'scram']) {
      const srv = await startMockPgServer({ authMode, password: 's3cr3t-password!' });
      const driver = createPostgresDriver({
        connectionString: `postgres://alice:${encodeURIComponent('s3cr3t-password!')}@127.0.0.1:${srv.port}/appdb`,
      });
      try {
        await driver.connect();
        assert.equal(await driver.ping(), true);
      } finally {
        await driver.close();
        await srv.close();
      }
    }
  });

  it('rejects bad passwords on SCRAM-SHA-256 and MD5 with PostgresError (28P01)', async () => {
    for (const authMode of ['md5', 'scram']) {
      const srv = await startMockPgServer({ authMode, password: 'correct-password' });
      const driver = createPostgresDriver({
        host: srv.host,
        port: srv.port,
        user: 'alice',
        password: 'wrong-password',
        database: 'appdb',
      });
      try {
        await assert.rejects(
          () => driver.connect(),
          (err) => err instanceof PostgresError && err.code === '28P01'
        );
      } finally {
        await driver.close();
        await srv.close();
      }
    }
  });

  it('rejects SCRAM-SHA-256 server impersonation (tampered server signature or invalid nonce)', async () => {
    const badSigSrv = await startMockPgServer({
      authMode: 'scram',
      password: 'secret',
      tamperServerSignature: true,
    });
    const d1 = createPostgresDriver({ host: badSigSrv.host, port: badSigSrv.port, user: 'u', password: 'secret' });
    try {
      await assert.rejects(() => d1.connect(), /server signature verification failed/i);
    } finally {
      await d1.close();
      await badSigSrv.close();
    }

    const badNonceSrv = await startMockPgServer({
      authMode: 'scram',
      password: 'secret',
      tamperServerNonce: true,
    });
    const d2 = createPostgresDriver({ host: badNonceSrv.host, port: badNonceSrv.port, user: 'u', password: 'secret' });
    try {
      await assert.rejects(() => d2.connect(), /invalid server nonce/i);
    } finally {
      await d2.close();
      await badNonceSrv.close();
    }
  });

  it('upgrades to real TLS via SSLRequest -> tls.connect and runs SCRAM-SHA-256 over TLS', async () => {
    const tlsCreds = generateSelfSignedCert();
    const srv = await startMockPgServer({ authMode: 'scram', password: 'tls-password', tlsCreds });
    const driver = createPostgresDriver({
      host: srv.host,
      port: srv.port,
      user: 'tls_user',
      password: 'tls-password',
      database: 'secure_db',
      ssl: { ca: tlsCreds.cert, rejectUnauthorized: true, servername: 'localhost' },
    });
    try {
      await driver.connect();
      const res = await driver.query('SELECT $1::text AS msg', ['encrypted-hello']);
      assert.equal(res.rowCount, 1);
      assert.equal(srv.recordedQueries[0].extended, true);
      assert.deepEqual(srv.recordedQueries[0].params, ['encrypted-hello']);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('rejects unrecognised ssl option values instead of silently connecting in plaintext', () => {
    for (const bad of ['require', 'verify-full', 'true', 'false', '', 1, 0]) {
      assert.throws(
        () => createPostgresDriver({ host: '127.0.0.1', port: 5432, ssl: /** @type {any} */ (bad) }),
        /Unsupported PostgreSQL ssl option/,
        `ssl: ${JSON.stringify(bad)} must be rejected`
      );
    }
    for (const ok of [undefined, null, true, false, { mode: 'prefer' }, {}]) {
      assert.doesNotThrow(() => createPostgresDriver({ host: '127.0.0.1', port: 5432, ssl: /** @type {any} */ (ok) }));
    }
  });

  it('verifies the TLS certificate against an IP host, not against "localhost"', async () => {
    // The mock certificate is valid for CN=localhost only. Connecting to 127.0.0.1 without an
    // explicit servername must fail identity verification rather than fall back to 'localhost'.
    const tlsCreds = generateSelfSignedCert();
    const srv = await startMockPgServer({ authMode: 'trust', tlsCreds });
    const driver = createPostgresDriver({
      host: '127.0.0.1',
      port: srv.port,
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

  it('handles SSLRequest rejection ("N") according to require vs prefer mode', async () => {
    const srv = await startMockPgServer({ authMode: 'trust', tlsCreds: null });
    const reqDriver = createPostgresDriver({ host: srv.host, port: srv.port, ssl: true });
    const prefDriver = createPostgresDriver({ host: srv.host, port: srv.port, ssl: { mode: 'prefer' } });
    try {
      await assert.rejects(() => reqDriver.connect(), /rejected SSL\/TLS/i);
      await prefDriver.connect();
      assert.equal(await prefDriver.ping(), true);
    } finally {
      await reqDriver.close();
      await prefDriver.close();
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Extended Query Protocol, OID Codecs, Errors, Transactions, Cancel & Pool
// ---------------------------------------------------------------------------

describe('PostgresDriver queries, OID codecs, errors, transactions, cancel & pooling', () => {
  it('uses Extended Query Protocol with parameterized values (never interpolated) and handles fragmented TCP', async () => {
    const srv = await startMockPgServer({
      authMode: 'scram',
      password: 'pw',
      fragmentBytes: 3, // split every backend response into 3-byte TCP chunks!
    });
    const driver = createPostgresDriver({ host: srv.host, port: srv.port, user: 'u', password: 'pw' });
    try {
      await driver.connect();
      const injection = "'; DROP TABLE users; --";
      const binaryBuf = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
      const dt = new Date('2026-05-01T10:20:30.456Z');

      const res = await driver.query(
        'INSERT INTO items (name, payload, active, count, meta, created_at, note) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [injection, binaryBuf, true, 42, { ok: true }, dt, null]
      );
      assert.equal(res.rowCount, 1);

      const q = srv.recordedQueries[0];
      assert.equal(q.extended, true);
      assert.ok(q.sql.includes('$1') && !q.sql.includes('DROP TABLE'), 'Parameters must never be interpolated');
      assert.equal(q.params[0], injection);
      assert.ok(Buffer.isBuffer(q.params[1]));
      assert.deepEqual(q.params[1], binaryBuf);
      assert.equal(q.formats[1], 1); // binary format for bytea
      assert.equal(q.oids[1], 17); // OID 17 bytea
      assert.equal(q.params[2], 'true');
      assert.equal(q.params[3], '42');
      assert.equal(q.params[4], '{"ok":true}');
      assert.equal(q.params[5], '2026-05-01T10:20:30.456Z');
      assert.equal(q.params[6], null);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('decodes all required PostgreSQL OIDs and 1D arrays safely (including __proto__ column guard)', async () => {
    const srv = await startMockPgServer({
      onQuery({ send, txStatus }) {
        const cols = [
          { name: 'b_true', oid: 16 },
          { name: 'b_false', oid: 16 },
          { name: 'i2', oid: 21 },
          { name: 'i4', oid: 23 },
          { name: 'i8_safe', oid: 20 },
          { name: 'i8_big', oid: 20 },
          { name: 'f4', oid: 700 },
          { name: 'f8', oid: 701 },
          { name: 'num', oid: 1700 },
          { name: 'txt', oid: 25 },
          { name: 'vc', oid: 1043 },
          { name: 'uid', oid: 2950 },
          { name: 'j', oid: 114 },
          { name: 'jb', oid: 3802 },
          { name: 'bin_hex', oid: 17 },
          { name: 'bin_esc', oid: 17 },
          { name: 'dt', oid: 1082 },
          { name: 'ts', oid: 1114 },
          { name: 'tstz', oid: 1184 },
          { name: 'int_arr', oid: 1007 },
          { name: 'txt_arr', oid: 1009 },
          { name: 'vc_arr', oid: 1015 },
          { name: 'uuid_arr', oid: 2951 },
          { name: 'empty_arr', oid: 1009 },
          { name: 'null_col', oid: 25 },
          { name: '__proto__', oid: 25 },
        ];
        const row = [
          't',
          'f',
          '32000',
          '-42',
          '9007199254740991',
          '9223372036854775807',
          '3.25',
          '123.456789',
          '9999999999999.99',
          'hello 🌍',
          'varchar-val',
          '0194f2a8-1234-7abc-8def-0123456789ab',
          '{"a":1}',
          '{"nested":[true,null]}',
          '\\xdeadbeef',
          'A\\\\\\000B',
          '2026-03-15',
          '2026-03-15 14:30:45.123456',
          '2026-03-15 14:30:45.5+02',
          '{1,2,NULL,-5}',
          '{"hello, world","a\\"b",NULL,"NULL",plain}',
          '{alpha,beta}',
          '{0194f2a8-1234-7abc-8def-0123456789ab,NULL}',
          '{}',
          null,
          'safe-value',
        ];
        send(Buffer.concat([pgRowDesc(cols), pgDataRow(row), pgCommandComplete('SELECT 1'), pgReady(txStatus)]));
        return true;
      },
    });

    const driver = createPostgresDriver({ host: srv.host, port: srv.port });
    try {
      const res = await driver.query('SELECT * FROM all_types');
      assert.equal(res.rowCount, 1);
      const r = res.rows[0];
      assert.equal(r.b_true, true);
      assert.equal(r.b_false, false);
      assert.equal(r.i2, 32000);
      assert.equal(r.i4, -42);
      assert.equal(r.i8_safe, 9007199254740991);
      assert.equal(r.i8_big, 9223372036854775807n);
      assert.equal(r.f4, 3.25);
      assert.equal(r.f8, 123.456789);
      assert.equal(r.num, '9999999999999.99');
      assert.equal(r.txt, 'hello 🌍');
      assert.equal(r.vc, 'varchar-val');
      assert.equal(r.uid, '0194f2a8-1234-7abc-8def-0123456789ab');
      assert.deepEqual(r.j, { a: 1 });
      assert.deepEqual(r.jb, { nested: [true, null] });
      assert.deepEqual(r.bin_hex, Buffer.from([0xde, 0xad, 0xbe, 0xef]));
      assert.deepEqual(r.bin_esc, Buffer.from([0x41, 0x5c, 0x00, 0x42]));
      assert.equal(r.dt.toISOString(), '2026-03-15T00:00:00.000Z');
      assert.equal(r.ts.toISOString(), '2026-03-15T14:30:45.123Z');
      assert.equal(r.tstz.toISOString(), '2026-03-15T12:30:45.500Z');
      assert.deepEqual(r.int_arr, [1, 2, null, -5]);
      assert.deepEqual(r.txt_arr, ['hello, world', 'a"b', null, 'NULL', 'plain']);
      assert.deepEqual(r.vc_arr, ['alpha', 'beta']);
      assert.deepEqual(r.uuid_arr, ['0194f2a8-1234-7abc-8def-0123456789ab', null]);
      assert.deepEqual(r.empty_arr, []);
      assert.equal(r.null_col, null);
      // Verify Object.prototype was NOT polluted
      assert.equal(Object.prototype.toString.call({}), '[object Object]');
      assert.equal(Object.getOwnPropertyDescriptor(r, '__proto__')?.value, 'safe-value');
      assert.deepEqual(parsePgArray('[1:2]={10,20}', (x) => Number(x)), [10, 20]);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('parses rich PostgresError fields and keeps connection usable after ReadyForQuery', async () => {
    const srv = await startMockPgServer({
      onQuery({ sql, send, txStatus }) {
        if (sql.includes('DUPLICATE')) {
          send(
            Buffer.concat([
              pgError({
                S: 'ERROR',
                C: '23505',
                M: 'duplicate key value violates unique constraint "uq_users_email"',
                D: 'Key (email)=(a@b.com) already exists.',
                s: 'public',
                t: 'users',
                c: 'email',
                n: 'uq_users_email',
              }),
              pgReady(txStatus),
            ])
          );
          return true;
        }
        return false;
      },
    });

    const driver = createPostgresDriver({ host: srv.host, port: srv.port, max: 1 });
    try {
      await assert.rejects(
        () => driver.execute('INSERT INTO users (email) VALUES ($1) -- DUPLICATE', ['a@b.com']),
        (err) =>
          err instanceof PostgresError &&
          err.code === '23505' &&
          err.detail === 'Key (email)=(a@b.com) already exists.' &&
          err.constraint === 'uq_users_email' &&
          err.table === 'users' &&
          err.column === 'email' &&
          err.schema === 'public'
      );
      // Connection must be cleanly resynced and still usable
      assert.equal(await driver.ping(), true);
      assert.equal(srv.totalConnections, 1);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('supports transactions, savepoints, and automatic rollback on unreleased open transaction', async () => {
    const srv = await startMockPgServer();
    const driver = createPostgresDriver({ host: srv.host, port: srv.port, max: 1 });
    try {
      const conn = await driver.acquireConnection();
      await conn.begin({ isolationLevel: 'SERIALIZABLE' });
      assert.equal(conn.txStatus, 'T');
      await conn.savepoint('sp_1');
      await conn.rollbackToSavepoint('sp_1');
      await conn.savepoint('sp_2');
      await conn.releaseSavepoint('sp_2');
      await conn.commit();
      assert.equal(conn.txStatus, 'I');
      await driver.releaseConnection(conn);

      // Verify releasing while still in transaction triggers automatic ROLLBACK
      const conn2 = await driver.acquireConnection();
      await conn2.begin();
      assert.equal(conn2.txStatus, 'T');
      await conn2[Symbol.asyncDispose]();

      const sqls = srv.recordedQueries.map((q) => q.sql);
      assert.deepEqual(sqls, [
        'BEGIN ISOLATION LEVEL SERIALIZABLE',
        'SAVEPOINT "sp_1"',
        'ROLLBACK TO SAVEPOINT "sp_1"',
        'SAVEPOINT "sp_2"',
        'RELEASE SAVEPOINT "sp_2"',
        'COMMIT',
        'BEGIN',
        'ROLLBACK',
      ]);
      // Connection reused without opening a second socket
      assert.equal(srv.totalConnections, 1);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('sends out-of-band CancelRequest when AbortSignal aborts an in-flight query', async () => {
    /** @type {() => void} */
    let markSleepStarted = () => {};
    const sleepStarted = new Promise((r) => { markSleepStarted = () => r(undefined); });
    const srv = await startMockPgServer({
      onQuery({ sql, send, txStatus, registerCancel }) {
        if (sql.includes('pg_sleep')) {
          registerCancel(() => {
            send(
              Buffer.concat([
                pgError({
                  S: 'ERROR',
                  C: '57014',
                  M: 'canceling statement due to user request',
                }),
                pgReady(txStatus),
              ])
            );
          });
          markSleepStarted();
          return true;
        }
        return false;
      },
    });

    const driver = createPostgresDriver({ host: srv.host, port: srv.port, max: 1 });
    try {
      // Pre-aborted signal rejects without sending query
      const preAc = new AbortController();
      preAc.abort(new Error('already aborted'));
      await assert.rejects(() => driver.query('SELECT 1', [], { signal: preAc.signal }), /already aborted/);
      assert.equal(srv.recordedQueries.length, 0);

      // In-flight cancel triggers CancelRequest
      const ac = new AbortController();
      const pending = driver.query('SELECT pg_sleep($1)', [10], { signal: ac.signal });
      await Promise.race([sleepStarted, pending.catch(() => {})]);
      ac.abort();

      await assert.rejects(
        () => pending,
        (err) => err instanceof PostgresError && err.code === '57014'
      );
      assert.equal(srv.cancelRequests.length, 1);
      // Original connection remains healthy and reusable
      assert.equal(await driver.ping(), true);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('enforces pool max, acquireTimeoutMs, broken-socket eviction, and [Symbol.asyncDispose]()', async () => {
    const srv = await startMockPgServer();
    const driver = createPostgresDriver({
      host: srv.host,
      port: srv.port,
      min: 0,
      max: 2,
      acquireTimeoutMs: 80,
      idleTimeoutMs: 60,
    });

    try {
      const c1 = await driver.acquireConnection();
      const c2 = await driver.acquireConnection();
      assert.equal(driver.poolStats.active, 2);

      // 3rd acquire times out when pool is saturated
      await assert.rejects(() => driver.acquireConnection(), /pool acquire timed out/i);

      // Queued acquire succeeds as soon as c1 is released
      const c3Promise = driver.acquireConnection();
      setTimeout(() => {
        driver.releaseConnection(c1);
      }, 15);
      const c3 = await c3Promise;
      await driver.releaseConnection(c2);
      await driver.releaseConnection(c3);
      assert.equal(driver.poolStats.idle, 2);

      // Broken socket eviction: kill server sockets, verify driver transparently reconnects
      srv.destroyAllSockets();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(await driver.ping(), true);

      // Idle timeout shrinks idle pool back down to min (0)
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(driver.poolStats.idle, 0);

      // Dispose sends Terminate ('X') and closes cleanly
      await driver.ping();
      await driver[Symbol.asyncDispose]();
      assert.ok(srv.terminatedCount >= 1);
      assert.equal(await driver.ping(), false);
      await assert.rejects(() => driver.acquireConnection(), /closed/i);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('handles immediate TCP RST on CancelRequest without crashing and wakes queued waiters after connect failure', async () => {
    // 1. CancelRequest socket immediate RST (resetAndDestroy) must not emit unhandled socket error
    /** @type {() => void} */
    let markRstStarted = () => {};
    const rstStarted = new Promise((r) => { markRstStarted = () => r(undefined); });
    const rstSrv = await startMockPgServer({
      resetCancelSocket: true,
      onQuery({ sql, send, txStatus, registerCancel }) {
        if (sql.includes('slow_rst')) {
          registerCancel(() => {
            send(Buffer.concat([pgError({ S: 'ERROR', C: '57014', M: 'canceled' }), pgReady(txStatus)]));
          });
          markRstStarted();
          return true;
        }
        return false;
      },
    });
    const d1 = createPostgresDriver({ host: rstSrv.host, port: rstSrv.port, max: 1 });
    try {
      const ac = new AbortController();
      const q = d1.query('SELECT slow_rst($1)', [1], { signal: ac.signal });
      await Promise.race([rstStarted, q.catch(() => {})]);
      ac.abort();
      await assert.rejects(() => q, (err) => err instanceof PostgresError && err.code === '57014');
      assert.equal(await d1.ping(), true);
    } finally {
      await d1.close();
      await rstSrv.close();
    }

    // 2. When _createWireClient() rejects for a queued waiter, subsequent waiters wake immediately (not stranded)
    const flakeSrv = await startMockPgServer({ failConnectionNumbers: new Set([2]) });
    const d2 = createPostgresDriver({
      host: flakeSrv.host,
      port: flakeSrv.port,
      max: 1,
      acquireTimeoutMs: 2000,
    });
    try {
      const c1 = await d2.acquireConnection();
      // Queue two waiters while max=1 is occupied
      const w1 = d2.acquireConnection();
      const w2 = d2.acquireConnection();
      // Kill active connection -> evicts c1, wakes w1 -> conn #2 fails -> must immediately wake w2 for conn #3!
      flakeSrv.destroyAllSockets();

      const t0 = Date.now();
      await assert.rejects(() => w1, (err) => err instanceof PostgresError && err.code === '53300');
      const c3 = await w2;
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 1000, `Second waiter should wake immediately, took ${elapsed}ms`);
      assert.equal((await c3.query('SELECT 1')).rowCount, 1);
      await d2.releaseConnection(c3);
      await d2.releaseConnection(c1);
    } finally {
      await d2.close();
      await flakeSrv.close();
    }
  });

  it('catches _onData decode errors cleanly, preserves connection on param encode throw, and reads unsigned OIDs via readUInt32BE', async () => {
    // 1. Malformed JSON DataRow inside _onData must NOT crash Node; must reject & evict broken socket
    const badSrv = await startMockPgServer({
      onQuery({ sql, send, txStatus }) {
        if (sql.includes('BAD_JSON')) {
          send(Buffer.concat([
            pgRowDesc([{ name: 'doc', oid: 3802 /* jsonb */ }]),
            pgDataRow(['{not-valid-json']),
            pgCommandComplete('SELECT 1'),
            pgReady(txStatus),
          ]));
          return true;
        }
        if (sql.includes('HIGH_OID')) {
          // Unsigned OID >= 0x80000000 (would be negative under readInt32BE!)
          const highOid = 0x90000001; // 2415919105
          const colParts = [i16(1), cstr('custom_col'), i32(0), i16(1)];
          const oidBuf = Buffer.allocUnsafe(4);
          oidBuf.writeUInt32BE(highOid, 0);
          colParts.push(oidBuf, i16(-1), i32(-1), i16(0));
          send(Buffer.concat([
            pgFrame(0x54, colParts),
            pgDataRow(['hello-oid']),
            pgCommandComplete('SELECT 1'),
            pgReady(txStatus),
          ]));
          return true;
        }
        return false;
      },
    });

    const driver = createPostgresDriver({ host: badSrv.host, port: badSrv.port, max: 1 });
    try {
      await assert.rejects(() => driver.query('SELECT * FROM BAD_JSON'), SyntaxError);
      // Next query recovers on a fresh socket (broken socket evicted)
      const highRes = await driver.query('SELECT * FROM HIGH_OID');
      assert.equal(highRes.rows[0].custom_col, 'hello-oid');
      assert.equal(highRes.fields?.[0]?.dataTypeOid, 0x90000001);
      assert.ok(badSrv.totalConnections >= 2);

      // 2. Parameter encoding throw (circular JSON) MUST NOT wedge _active on the pooled connection!
      const circular = {};
      circular.self = circular;
      await assert.rejects(() => driver.query('SELECT $1::jsonb', [circular]), TypeError);
      // Connection must STILL be usable immediately (not wedged!)
      assert.equal(await driver.ping(), true);
      const afterCircular = await driver.query('SELECT 1');
      assert.equal(afterCircular.rowCount, 1);
    } finally {
      await driver.close();
      await badSrv.close();
    }
  });

  it('rejects in-flight queries on driver.close() / terminate(), enforces ssl: true over sslmode=require, enforces connectTimeoutMs, and honors acquire signal', async () => {
    // 1. terminate() / close() rejects in-flight query immediately (no hang!)
    /** @type {() => void} */
    let markHangStarted = () => {};
    const hangStarted = new Promise((r) => { markHangStarted = () => r(undefined); });
    const hangSrv = await startMockPgServer({
      onQuery({ sql }) {
        if (sql.includes('HANG_PG')) {
          markHangStarted();
          return true;
        }
        return false;
      },
    });
    const hangDriver = createPostgresDriver({ host: hangSrv.host, port: hangSrv.port, max: 1 });
    try {
      await hangDriver.connect();
      const pending = hangDriver.query('SELECT * FROM HANG_PG');
      const pendingRejection = assert.rejects(() => pending, /terminated|closed/i);
      await Promise.race([hangStarted, pending.catch(() => {})]);
      const t0 = Date.now();
      await hangDriver.close();
      await pendingRejection;
      assert.ok(Date.now() - t0 < 1000, 'In-flight PG query must reject promptly on close/terminate');
    } finally {
      await hangSrv.close();
    }

    // 2. Explicit ssl: true overrides sslmode=require (rejectUnauthorized stays true -> rejects self-signed cert)
    const tlsCreds = generateSelfSignedCert();
    const tlsSrv = await startMockPgServer({ authMode: 'trust', tlsCreds });
    const strictSslDriver = createPostgresDriver({
      connectionString: `postgres://u:p@127.0.0.1:${tlsSrv.port}/db?sslmode=require`,
      ssl: true,
    });
    try {
      await assert.rejects(() => strictSslDriver.connect());
    } finally {
      await strictSslDriver.close();
      await tlsSrv.close();
    }

    // 3. connectTimeoutMs covers stalled SSL negotiation / startup auth after TCP connect
    const stallSockets = new Set();
    const stallServer = net.createServer((sock) => {
      stallSockets.add(sock);
      sock.on('error', () => {});
      sock.on('close', () => stallSockets.delete(sock));
      // Accept TCP, never respond to SSLRequest or StartupMessage
    });
    await new Promise((r) => stallServer.listen(0, '127.0.0.1', () => r(undefined)));
    const stallPort = /** @type {net.AddressInfo} */ (stallServer.address()).port;
    const timeoutDriver = createPostgresDriver({
      host: '127.0.0.1',
      port: stallPort,
      ssl: { mode: 'prefer', rejectUnauthorized: false },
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

    // 4. acquireConnection({ signal }) cancels queued waiters without leaking pool slots
    const poolSrv = await startMockPgServer();
    const poolDriver = createPostgresDriver({
      host: poolSrv.host,
      port: poolSrv.port,
      max: 1,
      acquireTimeoutMs: 5000,
    });
    try {
      const held = await poolDriver.acquireConnection();
      const ac = new AbortController();
      const waiting = poolDriver.acquireConnection({ signal: ac.signal });
      setTimeout(() => ac.abort(new Error('pg-cancel-acquire')), 20);
      await assert.rejects(() => waiting, /pg-cancel-acquire/);
      await poolDriver.releaseConnection(held);
      assert.equal(await poolDriver.ping(), true);
    } finally {
      await poolDriver.close();
      await poolSrv.close();
    }
  });

  it('hardens URL parsing (IPv6 brackets, sanitized errors, fail-closed SSL), numeric options, and NUL-byte injection', async () => {
    // 1. IPv6 brackets stripped
    const ipv6 = parsePostgresConnectionString('postgres://alice:pw@[::1]:5433/mydb');
    assert.equal(ipv6.host, '::1');
    assert.equal(ipv6.port, 5433);

    // 2. Invalid URL throws TypeError with redacted credentials and NO .input property
    assert.throws(
      () => parsePostgresConnectionString('postgres://admin:TopSecretPass@bad host:99999/db'),
      (err) => {
        assert.ok(err instanceof TypeError);
        assert.ok(!err.message.includes('TopSecretPass'), 'Password must be stripped from error message');
        assert.ok(err.message.includes('***@'));
        assert.equal('input' in err, false, 'Error must not expose raw .input property');
        return true;
      }
    );

    // 3. Fail closed on unrecognized sslmode / ssl query params
    assert.throws(() => parsePostgresConnectionString('postgres://u:p@127.0.0.1/db?sslmode=bogus'), /sslmode/i);
    assert.throws(() => parsePostgresConnectionString('postgres://u:p@127.0.0.1/db?ssl=maybe'), /ssl/i);

    // 4. opts.ssl object defaults rejectUnauthorized: true even over ?sslmode=require
    const tlsCreds = generateSelfSignedCert();
    const tlsSrv = await startMockPgServer({ authMode: 'trust', tlsCreds });
    const objSslDriver = createPostgresDriver({
      connectionString: `postgres://u:p@127.0.0.1:${tlsSrv.port}/db?sslmode=require`,
      ssl: { servername: 'localhost' }, // rejectUnauthorized omitted => MUST default to true!
    });
    try {
      await assert.rejects(() => objSslDriver.connect());
    } finally {
      await objSslDriver.close();
      await tlsSrv.close();
    }

    // 5. Numeric range/finite validation
    assert.throws(() => createPostgresDriver({ port: 0 }), RangeError);
    assert.throws(() => createPostgresDriver({ port: 70000 }), RangeError);
    assert.throws(() => createPostgresDriver({ port: Number.NaN }), RangeError);
    assert.throws(() => createPostgresDriver({ max: 0 }), RangeError);
    assert.throws(() => createPostgresDriver({ min: -1 }), RangeError);
    assert.throws(() => createPostgresDriver({ connectTimeoutMs: Number.NaN }), RangeError);
    assert.throws(() => createPostgresDriver({ acquireTimeoutMs: 0 }), RangeError);
    assert.throws(() => createPostgresDriver({ idleTimeoutMs: -1 }), RangeError);

    // 6. Wire protocol NUL-byte injection blocked in startup params and SQL strings
    const srv = await startMockPgServer({ authMode: 'trust' });
    const nulUserDriver = createPostgresDriver({ host: srv.host, port: srv.port, user: 'alice\0evil', database: 'db' });
    const okDriver = createPostgresDriver({ host: srv.host, port: srv.port, user: 'alice', database: 'db' });
    try {
      await assert.rejects(() => nulUserDriver.connect(), TypeError);
      await okDriver.connect();
      await assert.rejects(() => okDriver.query('SELECT 1\0; DROP TABLE users'), TypeError);
      await assert.rejects(() => okDriver.query('SELECT $1\0', ['x']), TypeError);
      // Connection remains healthy after rejected client-side NUL query
      assert.equal(await okDriver.ping(), true);
    } finally {
      await nulUserDriver.close();
      await okDriver.close();
      await srv.close();
    }
  });

  it('enforces PG auth state machine & SCRAM-SHA-256 bounds (no ReadyForQuery before AuthOk, no post-startup R, no SCRAM downgrade, strict iterations/salt/m=/duplicates)', async () => {
    /**
     * Helper to run a one-shot malicious raw PG server responding to StartupMessage / SASLInitialResponse.
     * @param {(sock: net.Socket, msgNum: number, data: Buffer) => void} handler
     */
    const runRogueServer = async (handler) => {
      const sockets = new Set();
      const server = net.createServer((sock) => {
        sockets.add(sock);
        sock.on('error', () => {});
        sock.on('close', () => sockets.delete(sock));
        let msgNum = 0;
        sock.on('data', (chunk) => {
          msgNum++;
          handler(sock, msgNum, chunk);
        });
      });
      await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
      const port = /** @type {net.AddressInfo} */ (server.address()).port;
      return {
        port,
        async close() {
          for (const s of sockets) s.destroy();
          await new Promise((r) => server.close(() => r(undefined)));
        },
      };
    };

    // 1. ReadyForQuery before AuthenticationOk
    const noAuthOkSrv = await runRogueServer((sock, n) => {
      if (n === 1) sock.write(pgReady('I'));
    });
    const d1 = createPostgresDriver({ host: '127.0.0.1', port: noAuthOkSrv.port });
    try {
      await assert.rejects(() => d1.connect(), /ReadyForQuery received before AuthenticationOk/i);
    } finally {
      await d1.close();
      await noAuthOkSrv.close();
    }

    // 2. SCRAM downgrade to cleartext password (authType 3) mid-SCRAM
    const downgradeSrv = await runRogueServer((sock, n) => {
      if (n === 1) sock.write(pgFrame(0x52, [i32(10), cstr('SCRAM-SHA-256'), Buffer.from([0])]));
      else if (n === 2) sock.write(pgFrame(0x52, [i32(3)]));
    });
    const d2 = createPostgresDriver({ host: '127.0.0.1', port: downgradeSrv.port, password: 'pw' });
    try {
      await assert.rejects(() => d2.connect(), /during SCRAM-SHA-256/i);
    } finally {
      await d2.close();
      await downgradeSrv.close();
    }

    // 3. SCRAM malformed challenges: iterations < 4096, > 250000, m= extension, duplicate key, bad base64 salt, short salt
    const scramCases = [
      { makeMsg: (cn) => `r=${cn}srv,s=${crypto.randomBytes(16).toString('base64')},i=100`, match: /out of bounds/i },
      { makeMsg: (cn) => `r=${cn}srv,s=${crypto.randomBytes(16).toString('base64')},i=300000`, match: /out of bounds/i },
      { makeMsg: (cn) => `m=ext,r=${cn}srv,s=${crypto.randomBytes(16).toString('base64')},i=4096`, match: /mandatory extension/i },
      { makeMsg: (cn) => `r=${cn}srv,r=${cn}srv2,s=${crypto.randomBytes(16).toString('base64')},i=4096`, match: /Duplicate SCRAM/i },
      { makeMsg: (cn) => `r=${cn}srv,s=!!!not-valid-base64!!!,i=4096`, match: /salt/i },
      { makeMsg: (cn) => `r=${cn}srv,s=${crypto.randomBytes(4).toString('base64')},i=4096`, match: /salt/i },
    ];
    for (const tc of scramCases) {
      const srv = await runRogueServer((sock, n, chunk) => {
        if (n === 1) {
          sock.write(pgFrame(0x52, [i32(10), cstr('SCRAM-SHA-256'), Buffer.from([0])]));
        } else if (n === 2) {
          const text = chunk.toString('utf8');
          const m = /r=([^,\0]+)/.exec(text);
          const cn = m ? m[1] : 'nonce';
          sock.write(pgFrame(0x52, [i32(11), Buffer.from(tc.makeMsg(cn), 'utf8')]));
        }
      });
      const drv = createPostgresDriver({ host: '127.0.0.1', port: srv.port, password: 'pw' });
      try {
        await assert.rejects(() => drv.connect(), tc.match);
      } finally {
        await drv.close();
        await srv.close();
      }
    }

    // 4. Unsolicited 'R' message after startup evicts connection cleanly
    const postAuthSrv = await startMockPgServer({
      onQuery({ sql, send }) {
        if (sql.includes('INJECT_AUTH')) {
          send(pgFrame(0x52, [i32(3)]));
          return true;
        }
        return false;
      },
    });
    const dPost = createPostgresDriver({ host: postAuthSrv.host, port: postAuthSrv.port, max: 1 });
    try {
      await assert.rejects(() => dPost.query('SELECT INJECT_AUTH'), /Unexpected PostgreSQL Authentication/i);
      assert.equal(await dPost.ping(), true);
    } finally {
      await dPost.close();
      await postAuthSrv.close();
    }
  });

  it('rejects COPY responses cleanly, fails immediately on FATAL/idle ErrorResponse, resets rows on multi-statement RowDescription, and decodes 2D arrays + BC/LMT/early dates', async () => {
    const srv = await startMockPgServer({
      onQuery({ sql, send, txStatus }) {
        if (sql.includes('DO_COPY')) {
          send(pgFrame(0x47 /* CopyInResponse */, [Buffer.from([0, 0, 0])]));
          return true;
        }
        if (sql.includes('DO_FATAL')) {
          send(pgError({ S: 'FATAL', V: 'FATAL', C: '57P01', M: 'terminating connection due to administrator command' }));
          return true;
        }
        if (sql.includes('MULTI_STMT')) {
          send(
            Buffer.concat([
              pgRowDesc([{ name: 'first_col', oid: 23 }]),
              pgDataRow(['111']),
              pgCommandComplete('SELECT 1'),
              pgRowDesc([{ name: 'second_col', oid: 25 }]),
              pgDataRow(['fresh-second']),
              pgCommandComplete('SELECT 1'),
              pgReady(txStatus),
            ])
          );
          return true;
        }
        if (sql.includes('DATES_AND_2D')) {
          const cols = [
            { name: 'early_dt', oid: 1082 },
            { name: 'bc_dt', oid: 1082 },
            { name: 'bc_ts', oid: 1114 },
            { name: 'lmt_neg', oid: 1184 },
            { name: 'lmt_pos', oid: 1184 },
            { name: 'matrix', oid: 1007 },
            { name: 'str_matrix', oid: 1009 },
          ];
          const row = [
            '0050-06-15',
            '0044-03-15 BC',
            '0001-01-01 00:00:00 BC',
            '1850-01-01 12:00:00-04:56:02',
            '1900-01-01 00:00:00+00:09:21',
            '{{1,2},{3,NULL}}',
            '[1:2][1:2]={{"a,b","c\\"d"},{NULL,"NULL"}}',
          ];
          send(Buffer.concat([pgRowDesc(cols), pgDataRow(row), pgCommandComplete('SELECT 1'), pgReady(txStatus)]));
          return true;
        }
        return false;
      },
    });

    const driver = createPostgresDriver({ host: srv.host, port: srv.port, max: 1 });
    try {
      // COPY response rejected and connection replaced
      await assert.rejects(() => driver.query('COPY users FROM STDIN -- DO_COPY'), /COPY protocol is not supported/i);
      assert.equal(await driver.ping(), true);

      // FATAL ErrorResponse without ReadyForQuery rejects immediately (does not hang!)
      await assert.rejects(
        () => driver.query('SELECT DO_FATAL'),
        (err) => err instanceof PostgresError && err.code === '57P01'
      );
      assert.equal(await driver.ping(), true);

      // Multi-statement Simple Query resets rows on 2nd RowDescription
      const multi = await driver.query('SELECT 1; SELECT 2 -- MULTI_STMT');
      assert.deepEqual(multi.rows, [{ second_col: 'fresh-second' }]);

      // 2D arrays + early (<100), BC, and sub-minute LMT dates
      const res = await driver.query('SELECT * FROM DATES_AND_2D');
      const r = res.rows[0];
      assert.equal(r.early_dt.getUTCFullYear(), 50);
      assert.equal(r.early_dt.getUTCMonth(), 5);
      assert.equal(r.early_dt.getUTCDate(), 15);
      assert.equal(r.bc_dt.getUTCFullYear(), -43); // 44 BC -> astronomical year -43
      assert.equal(r.bc_dt.getUTCMonth(), 2);
      assert.equal(r.bc_dt.getUTCDate(), 15);
      assert.equal(r.bc_ts.getUTCFullYear(), 0); // 1 BC -> astronomical year 0
      assert.equal(r.lmt_neg.toISOString(), '1850-01-01T16:56:02.000Z');
      assert.equal(r.lmt_pos.toISOString(), '1899-12-31T23:50:39.000Z');
      assert.deepEqual(r.matrix, [[1, 2], [3, null]]);
      assert.deepEqual(r.str_matrix, [['a,b', 'c"d'], [null, 'NULL']]);

      // Recursive 2D array parameter formatting (vs array of plain objects -> JSON)
      await driver.query('SELECT $1::int[][], $2::jsonb', [
        [[1, 2], [3, null]],
        [{ k: 'v' }],
      ]);
      const recorded = srv.recordedQueries[srv.recordedQueries.length - 1];
      assert.equal(recorded.params[0], '{{1,2},{3,NULL}}');
      assert.equal(recorded.params[1], '[{"k":"v"}]');
      assert.deepEqual(parsePgArray('{{10,20},{30,40}}', Number), [[10, 20], [30, 40]]);
    } finally {
      await driver.close();
      await srv.close();
    }
  });

  it('destroys socket on cancel grace timeout, aborts queued queries immediately, tracks isConnected, evicts busy connections on release, aborts handshakes on close(), and supports socketPath', async () => {
    // 1. Cancel grace timeout destroys socket when server ignores CancelRequest
    /** @type {() => void} */
    let markIgnoreCancelStarted = () => {};
    const ignoreCancelStarted = new Promise((r) => { markIgnoreCancelStarted = () => r(undefined); });
    const ignoreCancelSrv = await startMockPgServer({
      onQuery({ sql }) {
        if (sql.includes('IGNORE_CANCEL')) {
          markIgnoreCancelStarted();
          return true; // never replies!
        }
        return false;
      },
    });
    const dCancel = createPostgresDriver({
      host: ignoreCancelSrv.host,
      port: ignoreCancelSrv.port,
      max: 1,
      cancelGraceMs: 60,
    });
    try {
      assert.equal(dCancel.isConnected, false);
      await dCancel.connect();
      assert.equal(dCancel.isConnected, true);

      const ac = new AbortController();
      const pending = dCancel.query('SELECT IGNORE_CANCEL', [], { signal: ac.signal });
      await Promise.race([ignoreCancelStarted, pending.catch(() => {})]);
      ac.abort(new Error('cancel-grace-abort'));
      const t0 = Date.now();
      await assert.rejects(() => pending, /cancel-grace-abort/);
      assert.ok(Date.now() - t0 < 1000);
      assert.equal(await dCancel.ping(), true);
    } finally {
      await dCancel.close();
      assert.equal(dCancel.isConnected, false);
      await ignoreCancelSrv.close();
    }

    // 2. Queued query B aborts immediately while query A completes cleanly on the same connection;
    //    releasing a connection with in-flight query evicts it cleanly.
    let finishSlowA = null;
    /** @type {() => void} */
    let markSlowAStarted = () => {};
    const slowAStarted = new Promise((r) => { markSlowAStarted = () => r(undefined); });
    const queueSrv = await startMockPgServer({
      onQuery({ sql, send, txStatus }) {
        if (sql.includes('SLOW_A')) {
          finishSlowA = () =>
            send(
              Buffer.concat([
                pgRowDesc([{ name: 'a', oid: 23 }]),
                pgDataRow(['42']),
                pgCommandComplete('SELECT 1'),
                pgReady(txStatus),
              ])
            );
          markSlowAStarted();
          return true;
        }
        if (sql.includes('BUSY_RELEASE')) {
          return true; // stays in-flight when connection is released
        }
        return false;
      },
    });
    const dQueue = createPostgresDriver({ host: queueSrv.host, port: queueSrv.port, max: 1 });
    try {
      const conn = await dQueue.acquireConnection();
      const qA = conn.query('SELECT SLOW_A');
      const acB = new AbortController();
      const qB = conn.query('SELECT QUEUED_B', [], { signal: acB.signal });

      await Promise.race([slowAStarted, qA.catch(() => {})]);
      const t0 = Date.now();
      acB.abort(new Error('queued-b-aborted'));
      await assert.rejects(() => qB, /queued-b-aborted/);
      assert.ok(Date.now() - t0 < 500, 'Queued query B must reject immediately without waiting for A');

      // Query A still finishes cleanly on the same socket
      assert.ok(finishSlowA);
      finishSlowA();
      const resA = await qA;
      assert.equal(resA.rows[0].a, 42);
      await dQueue.releaseConnection(conn);

      // Releasing a connection while a query is in flight evicts it instead of returning busy socket to pool
      const conn2 = await dQueue.acquireConnection();
      const dangling = conn2.query('SELECT BUSY_RELEASE');
      const danglingErr = assert.rejects(() => dangling, /terminated|closed/i);
      await dQueue.releaseConnection(conn2);
      await danglingErr;
      assert.equal(dQueue.poolStats.total, 0);
      assert.equal(await dQueue.ping(), true);
    } finally {
      await dQueue.close();
      await queueSrv.close();
    }

      // 3. driver.close() aborts in-flight handshakes and rejects shifted waiters promptly
    const stallSockets = new Set();
    const stallServer = net.createServer((s) => {
      stallSockets.add(s);
      s.on('error', () => {});
      s.on('close', () => stallSockets.delete(s));
    });
    await new Promise((r) => stallServer.listen(0, '127.0.0.1', () => r(undefined)));
    const stallPort = /** @type {net.AddressInfo} */ (stallServer.address()).port;
    const dStall = createPostgresDriver({
      host: '127.0.0.1',
      port: stallPort,
      max: 1,
      connectTimeoutMs: 10_000,
      acquireTimeoutMs: 10_000,
    });
    try {
      const c1 = dStall.acquireConnection();
      const w1 = dStall.acquireConnection();
      const c1Rej = assert.rejects(() => c1, /closed|terminated/i);
      const w1Rej = assert.rejects(() => w1, /closed/i);
      await new Promise((r) => setTimeout(r, 25));
      const t0 = Date.now();
      await dStall.close();
      await Promise.all([c1Rej, w1Rej]);
      assert.ok(Date.now() - t0 < 1000, 'close() must abort in-flight handshakes and reject waiters immediately');
    } finally {
      for (const s of stallSockets) s.destroy();
      await new Promise((r) => stallServer.close(() => r(undefined)));
    }

    // 3b. Timeout during TLS upgrade destroys rawSocket & tlsSocket without unhandled 'error' event
    const tlsHangSockets = new Set();
    const tlsHangSrv = net.createServer((s) => {
      tlsHangSockets.add(s);
      s.on('error', () => {});
      s.on('close', () => tlsHangSockets.delete(s));
      s.once('data', () => {
        // Accept SSLRequest ('S'), then never respond to TLS ClientHello
        s.write(Buffer.from('S', 'ascii'));
      });
    });
    await new Promise((r) => tlsHangSrv.listen(0, '127.0.0.1', () => r(undefined)));
    const tlsHangPort = /** @type {net.AddressInfo} */ (tlsHangSrv.address()).port;
    const dTlsHang = createPostgresDriver({
      host: '127.0.0.1',
      port: tlsHangPort,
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
        ? `\\\\.\\pipe\\nulweld-pg-test-${process.pid}-${Date.now()}`
        : path.join(os.tmpdir(), `nulweld-pg-test-${process.pid}-${Date.now()}.sock`);
    const pipeSockets = new Set();
    const pipeServer = net.createServer((sock) => {
      pipeSockets.add(sock);
      sock.on('error', () => {});
      sock.on('close', () => pipeSockets.delete(sock));
      let started = false;
      sock.on('data', (chunk) => {
        if (!started) {
          started = true;
          sock.write(Buffer.concat([pgFrame(0x52, [i32(0)]), pgReady('I')]));
          return;
        }
        if (chunk[0] === 0x58) {
          sock.end();
          return;
        }
        sock.write(
          Buffer.concat([
            pgRowDesc([{ name: 'via_pipe', oid: 23 }]),
            pgDataRow(['1']),
            pgCommandComplete('SELECT 1'),
            pgReady('I'),
          ])
        );
      });
    });
    await new Promise((r) => pipeServer.listen(pipePath, () => r(undefined)));
    const pipeDriver = createPostgresDriver({ socketPath: pipePath });
    try {
      const res = await pipeDriver.query('SELECT 1');
      assert.equal(res.rows[0].via_pipe, 1);
    } finally {
      await pipeDriver.close();
      for (const s of pipeSockets) s.destroy();
      await new Promise((r) => pipeServer.close(() => r(undefined)));
      if (process.platform !== 'win32') {
        await fs.rm(pipePath, { force: true }).catch(() => {});
      }
    }
  });

  it('hardens adaptPgPool() against failed rollback, checked-out client error events, and asyncDispose rollback awaiting', async () => {
    const events = [];
    const makeFakeClient = ({ failRollback = false, slowRollback = false } = {}) => {
      const emitter = new EventEmitter();
      return Object.assign(emitter, {
        async query(sql) {
          events.push({ sql });
          if (sql === 'ROLLBACK') {
            if (slowRollback) await new Promise((r) => setTimeout(r, 25));
            if (failRollback) throw new Error('rollback failed');
          }
          return { rows: [], rowCount: 0 };
        },
        release(destroy) {
          events.push({ released: true, destroy: Boolean(destroy) });
        },
      });
    };

    // 1. Failed rollback marks _broken -> release(true)
    const cFail = makeFakeClient({ failRollback: true });
    const d1 = adaptPgPool({ async query() { return { rows: [], rowCount: 0 }; }, async connect() { return cFail; } });
    const conn1 = await d1.acquireConnection();
    await conn1.begin();
    await assert.rejects(() => conn1.rollback(), /rollback failed/);
    await d1.releaseConnection(conn1);
    assert.deepEqual(events[events.length - 1], { released: true, destroy: true });

    // 2. Checked-out client emitting 'error' does not crash Node, destroys on release, and detaches listener
    const cErr = makeFakeClient();
    const d2 = adaptPgPool({ async query() { return { rows: [], rowCount: 0 }; }, async connect() { return cErr; } });
    const conn2 = await d2.acquireConnection();
    assert.equal(cErr.listenerCount('error'), 1);
    cErr.emit('error', new Error('unexpected socket drop'));
    await d2.releaseConnection(conn2);
    assert.equal(cErr.listenerCount('error'), 0);
    assert.deepEqual(events[events.length - 1], { released: true, destroy: true });

    // 3. [Symbol.asyncDispose]() returns/awaits async rollback promise from releaseConnection()
    const cSlow = makeFakeClient({ slowRollback: true });
    const d3 = adaptPgPool({ async query() { return { rows: [], rowCount: 0 }; }, async connect() { return cSlow; } });
    const conn3 = await d3.acquireConnection();
    await conn3.begin();
    const lenBefore = events.length;
    await conn3[Symbol.asyncDispose]();
    const afterEvents = events.slice(lenBefore);
    assert.ok(afterEvents.some((e) => e.sql === 'ROLLBACK'));
    assert.ok(afterEvents.some((e) => e.released === true && e.destroy === false));
  });

  it('[H-10][M-9][Low] negotiates TLS on CancelRequest with graceful FIN, blocks pre-TLS plaintext injection, and clears stale rows on multi-statement CommandComplete', async () => {
    const tlsCreds = generateSelfSignedCert();

    // 1. [H-10] CancelRequest over ssl: { rejectUnauthorized: false } MUST negotiate SSLRequest + TLS
    //    (never transmit CancelRequest in cleartext) and close gracefully without premature RST
    let cancelReceivedOverTls = false;
    /** @type {() => void} */
    let markTlsQueryStarted = () => {};
    const tlsQueryStarted = new Promise((r) => { markTlsQueryStarted = () => r(undefined); });
    const tlsSrv = await startMockPgServer({
      tlsCreds,
      onCancel({ overTls }) {
        cancelReceivedOverTls = overTls;
      },
      onQuery({ sql, send, txStatus, registerCancel }) {
        if (sql.includes('slow_tls_cancel')) {
          registerCancel(() => {
            send(Buffer.concat([pgError({ S: 'ERROR', C: '57014', M: 'canceling statement due to user request' }), pgReady(txStatus)]));
          });
          markTlsQueryStarted();
          return true;
        }
        return false;
      },
    });
    const tlsDriver = createPostgresDriver({
      host: tlsSrv.host,
      port: tlsSrv.port,
      max: 1,
      ssl: { rejectUnauthorized: false },
    });
    try {
      const ac = new AbortController();
      const q = tlsDriver.query('SELECT slow_tls_cancel($1)', [1], { signal: ac.signal });
      await Promise.race([tlsQueryStarted, q.catch(() => {})]);
      ac.abort();
      await assert.rejects(() => q, (err) => err instanceof PostgresError && err.code === '57014');
      assert.equal(cancelReceivedOverTls, true, 'CancelRequest MUST be sent over TLS when ssl is enabled');
      assert.equal(tlsSrv.cancelRequests.length, 1);
      assert.equal(tlsSrv.cancelRequests[0].overTls, true);
      assert.equal(await tlsDriver.ping(), true);
    } finally {
      await tlsDriver.close();
      await tlsSrv.close();
    }

    // 2. [H-10] Under sslMode: 'require', if server refuses SSL ('N') on the cancel socket,
    //    client MUST NOT send cleartext CancelRequest bytes!
    let sawCleartextCancelAfterSslDeny = false;
    let cancelSslRefusals = 0;
    /** @type {() => void} */
    let markDenyQueryStarted = () => {};
    const denyQueryStarted = new Promise((r) => { markDenyQueryStarted = () => r(undefined); });
    const denyCancelTlsSockets = new Set();
    let connIdx = 0;
    const denyCancelSrv = net.createServer((sock) => {
      denyCancelTlsSockets.add(sock);
      const myIdx = ++connIdx;
      let buf = Buffer.alloc(0);
      let upgraded = false;
      let started = false;
      /** @type {net.Socket | tls.TLSSocket} */
      let active = sock;

      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (true) {
          if (!started) {
            if (buf.length < 8) return;
            const len = buf.readInt32BE(0);
            if (buf.length < len) return;
            const pkt = buf.subarray(0, len);
            buf = buf.subarray(len);
            const code = pkt.readInt32BE(4);
            if (code === 80877103 /* SSLRequest */) {
              if (myIdx === 1) {
                // Accept TLS on main query connection
                active.write(Buffer.from('S', 'ascii'));
                active.removeListener('data', onData);
                const tlsSock = new tls.TLSSocket(/** @type {net.Socket} */ (active), {
                  isServer: true,
                  key: tlsCreds.key,
                  cert: tlsCreds.cert,
                });
                denyCancelTlsSockets.add(tlsSock);
                active = tlsSock;
                upgraded = true;
                tlsSock.on('data', onData);
                tlsSock.on('error', () => {});
                return;
              }
              // Refuse TLS on cancel socket!
              cancelSslRefusals++;
              active.write(Buffer.from('N', 'ascii'));
              continue;
            }
            if (code === 80877102 /* CancelRequest */ && !upgraded) {
              sawCleartextCancelAfterSslDeny = true;
              active.end();
              return;
            }
            started = true;
            active.write(
              Buffer.concat([
                pgFrame(0x52, [i32(0)]),
                pgFrame(0x4b, [i32(7777), i32(8888)]),
                pgReady('I'),
              ])
            );
            continue;
          }
          // Swallow extended query frames to keep query in-flight until cancelGraceMs fires
          if (buf.length > 0) {
            buf = Buffer.alloc(0);
            markDenyQueryStarted();
          }
          return;
        }
      };
      active.on('data', onData);
      active.on('error', () => {});
    });
    await new Promise((r) => denyCancelSrv.listen(0, '127.0.0.1', () => r(undefined)));
    const denyAddr = /** @type {net.AddressInfo} */ (denyCancelSrv.address());
    const denyDriver = createPostgresDriver({
      host: '127.0.0.1',
      port: denyAddr.port,
      max: 1,
      ssl: { rejectUnauthorized: false },
      cancelGraceMs: 1000,
    });
    try {
      const ac = new AbortController();
      const q = denyDriver.query('SELECT slow_refuse_tls($1)', [1], { signal: ac.signal });
      await Promise.race([denyQueryStarted, q.catch(() => {})]);
      ac.abort();
      await assert.rejects(() => q, /aborted/i);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(cancelSslRefusals, 1, 'Cancel socket must have sent SSLRequest');
      assert.equal(
        sawCleartextCancelAfterSslDeny,
        false,
        'CancelRequest MUST NEVER be sent in cleartext after server rejects SSL under sslMode=require'
      );
    } finally {
      await denyDriver.close();
      for (const s of denyCancelTlsSockets) s.destroy();
      await new Promise((r) => denyCancelSrv.close(() => r(undefined)));
    }

    // 3. [M-9] Pre-TLS plaintext injection guard in _negotiateSsl() (both 'S' + trailing and 'N' + trailing)
    for (const injectedReply of ['Sinjected-plaintext', 'Ninjected-plaintext']) {
      const injSockets = new Set();
      const injSrv = net.createServer((sock) => {
        injSockets.add(sock);
        sock.once('data', () => {
          sock.write(Buffer.from(injectedReply, 'ascii'));
        });
        sock.on('error', () => {});
      });
      await new Promise((r) => injSrv.listen(0, '127.0.0.1', () => r(undefined)));
      const injAddr = /** @type {net.AddressInfo} */ (injSrv.address());
      const injDriver = createPostgresDriver({
        host: '127.0.0.1',
        port: injAddr.port,
        max: 1,
        ssl: { mode: 'prefer', rejectUnauthorized: false },
      });
      try {
        await assert.rejects(
          () => injDriver.connect(),
          /STARTTLS security violation|unsolicited trailing/i
        );
      } finally {
        await injDriver.close();
        for (const s of injSockets) s.destroy();
        await new Promise((r) => injSrv.close(() => r(undefined)));
      }
    }

    // 4. [Low] Simple multi-statement query clears stale fields/rows on subsequent non-row CommandComplete
    const multiSrv = await startMockPgServer({
      onQuery({ sql, send, txStatus }) {
        if (sql.includes('MULTI_STMT_CLEAR')) {
          send(
            Buffer.concat([
              pgRowDesc([{ name: 'stale_col', oid: 23 }]),
              pgDataRow(['42']),
              pgCommandComplete('SELECT 1'),
              pgCommandComplete('UPDATE 3'),
              pgReady(txStatus),
            ])
          );
          return true;
        }
        return false;
      },
    });
    const multiDriver = createPostgresDriver({ host: multiSrv.host, port: multiSrv.port, max: 1 });
    try {
      const res = await multiDriver.query('SELECT 42; UPDATE t SET x = 1 -- MULTI_STMT_CLEAR');
      assert.deepEqual(res.rows, []);
      assert.deepEqual(res.fields, []);
      assert.equal(res.rowCount, 3);
    } finally {
      await multiDriver.close();
      await multiSrv.close();
    }
  });

  it('[M-5] refuses cleartext CancelRequest downgrade under sslMode=prefer when main session negotiated TLS', async () => {
    const tlsCreds = generateSelfSignedCert();
    let sawCleartextCancel = false;
    let cancelSslRefusals = 0;
    /** @type {() => void} */
    let markQueryStarted = () => {};
    const queryStarted = new Promise((r) => { markQueryStarted = () => r(undefined); });
    const sockets = new Set();
    let connIdx = 0;

    const srv = net.createServer((sock) => {
      sockets.add(sock);
      const myIdx = ++connIdx;
      let buf = Buffer.alloc(0);
      let upgraded = false;
      let started = false;
      /** @type {net.Socket | tls.TLSSocket} */
      let active = sock;

      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (true) {
          if (!started) {
            if (buf.length < 8) return;
            const len = buf.readInt32BE(0);
            if (buf.length < len) return;
            const pkt = buf.subarray(0, len);
            buf = buf.subarray(len);
            const code = pkt.readInt32BE(4);
            if (code === 80877103 /* SSLRequest */) {
              if (myIdx === 1) {
                active.write(Buffer.from('S', 'ascii'));
                active.removeListener('data', onData);
                const tlsSock = new tls.TLSSocket(/** @type {net.Socket} */ (active), {
                  isServer: true,
                  key: tlsCreds.key,
                  cert: tlsCreds.cert,
                });
                sockets.add(tlsSock);
                active = tlsSock;
                upgraded = true;
                tlsSock.on('data', onData);
                tlsSock.on('error', () => {});
                return;
              }
              // Simulate MITM downgrading CancelRequest socket to cleartext ('N')
              cancelSslRefusals += 1;
              active.write(Buffer.from('N', 'ascii'));
              continue;
            }
            if (code === 80877102 /* CancelRequest */ && !upgraded) {
              sawCleartextCancel = true;
              active.end();
              return;
            }
            started = true;
            active.write(
              Buffer.concat([
                pgFrame(0x52, [i32(0)]),
                pgFrame(0x4b, [i32(1234), i32(5678)]),
                pgReady('I'),
              ])
            );
            continue;
          }
          if (buf.length > 0) {
            buf = Buffer.alloc(0);
            markQueryStarted();
          }
          return;
        }
      };
      active.on('data', onData);
      active.on('error', () => {});
    });

    await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(undefined)));
    const addr = /** @type {net.AddressInfo} */ (srv.address());
    const driver = createPostgresDriver({
      host: '127.0.0.1',
      port: addr.port,
      max: 1,
      ssl: { mode: 'prefer', rejectUnauthorized: false },
      cancelGraceMs: 1000,
    });
    try {
      const ac = new AbortController();
      const q = driver.query('SELECT slow_prefer_tls($1)', [1], { signal: ac.signal });
      await Promise.race([queryStarted, q.catch(() => {})]);
      ac.abort();
      await assert.rejects(() => q, /aborted/i);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(cancelSslRefusals, 1, 'Cancel socket must attempt SSLRequest');
      assert.equal(
        sawCleartextCancel,
        false,
        'CancelRequest MUST NOT downgrade to cleartext under sslMode=prefer when main session is TLS'
      );
    } finally {
      await driver.close();
      for (const s of sockets) s.destroy();
      await new Promise((r) => srv.close(() => r(undefined)));
    }
  });

  it('[M-10] cleans up partial warmup sockets on PostgresDriver.connect() failure and invokes driver.close() unconditionally in DataSource.destroy()', async () => {
    const srv = await startMockPgServer({
      authMode: 'trust',
      failConnectionNumbers: new Set([2]),
    });
    const driver = createPostgresDriver({
      host: '127.0.0.1',
      port: srv.port,
      min: 3,
      max: 5,
      idleTimeoutMs: 5000,
    });
    try {
      await assert.rejects(() => driver.connect());
      // Allow server-side socket close events to settle
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(driver.poolStats.total, 0, 'Partial warmup failure must evict all opened clients');
      assert.equal(driver.isConnected, false, 'Driver must not report connected after failed warmup');
      assert.equal(srv.openSocketCount, 0, 'All partially warmed sockets must be closed on server');
    } finally {
      await driver.close();
      await srv.close();
    }

    // DataSource.destroy() must always invoke idempotent driver.close() even when !_initialized and !driver.isConnected
    let closeCalls = 0;
    const ds = new DataSource({
      type: 'custom',
      driver: {
        dialect: createPostgresDialect(),
        get isConnected() {
          return false;
        },
        async connect() {},
        async close() {
          closeCalls += 1;
        },
        async query() {
          return { rows: [], rowCount: 0 };
        },
        async execute() {
          return { rowCount: 0 };
        },
        async acquireConnection() {
          throw new Error('not used');
        },
        async releaseConnection() {},
        async ping() {
          return false;
        },
      },
    });
    await ds.destroy();
    assert.equal(closeCalls, 1, 'DataSource.destroy() must invoke driver.close() even when not initialized/connected');
  });

  it('[M-5][M-7][L-5] deduplicates concurrent connect() calls, redacts passwords containing @ in invalid URLs, and honors per-call acquireTimeoutMs', async () => {
    // 1. [M-5] Concurrent connect() calls await the same handshake promise and clean up partial pool on failure
    const failSrv = await startMockPgServer({
      authMode: 'trust',
      failConnectionNumbers: new Set([2]),
    });
    const failDriver = createPostgresDriver({
      host: '127.0.0.1',
      port: failSrv.port,
      min: 3,
      max: 5,
      idleTimeoutMs: 5000,
    });
    try {
      const [r1, r2] = await Promise.allSettled([failDriver.connect(), failDriver.connect()]);
      assert.equal(r1.status, 'rejected', 'First concurrent connect() must reject on partial warmup failure');
      assert.equal(r2.status, 'rejected', 'Second concurrent connect() must NOT resolve early before handshake finishes');
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(failDriver.isConnected, false, 'Driver must remain disconnected after concurrent connect() failure');
      assert.equal(failDriver.poolStats.total, 0, 'Partial pool must be cleaned up after concurrent connect() failure');
      assert.equal(failSrv.openSocketCount, 0, 'Server sockets must all be closed after concurrent connect() failure');
    } finally {
      await failDriver.close();
      await failSrv.close();
    }

    // Concurrent connect() on healthy server resolves both callers only once all `min` clients are ready
    const okSrv = await startMockPgServer({ authMode: 'trust' });
    const okDriver = createPostgresDriver({
      host: '127.0.0.1',
      port: okSrv.port,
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
      () => parsePostgresConnectionString('postgres://admin:p@ssW0rd!@bad host:5432/mydb?email=a@b.com'),
      (err) => {
        assert.ok(err instanceof TypeError);
        assert.ok(!err.message.includes('ssW0rd'), `Password suffix leaked in error: ${err.message}`);
        assert.ok(!err.message.includes('p@ss'), `Password prefix leaked in error: ${err.message}`);
        assert.ok(err.message.includes('postgres://***@bad host:5432/mydb?email=a@b.com'), `Unexpected redacted URL: ${err.message}`);
        return true;
      }
    );

    // 3. [L-5] acquireConnection({ acquireTimeoutMs }) overrides pool default timeout and validates invalid values
    const toSrv = await startMockPgServer({ authMode: 'trust' });
    const toDriver = createPostgresDriver({
      host: '127.0.0.1',
      port: toSrv.port,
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
          /PostgreSQL pool acquire timed out after 40ms/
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
