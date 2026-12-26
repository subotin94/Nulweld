// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';

import { PostgresDialect, createPostgresDialect } from '../../packages/orm/dialects/postgres-dialect.js';
import {
  PostgresDriver,
  createPostgresDriver,
  PostgresError,
  parsePostgresConnectionString,
  parsePgArray,
} from '../../packages/orm/drivers/postgres-driver.js';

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
            cancelRequests.push({ pid: targetPid, secretKey: targetSecret });
            const target = activeBackends.get(targetPid);
            if (target && target.secretKey === targetSecret && target.cancelFn) {
              const fn = target.cancelFn;
              target.cancelFn = null;
              fn();
            }
            if (onCancel) onCancel({ pid: targetPid, secretKey: targetSecret });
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
      setTimeout(() => ac.abort(), 30);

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
    const rstSrv = await startMockPgServer({
      resetCancelSocket: true,
      onQuery({ sql, send, txStatus, registerCancel }) {
        if (sql.includes('slow_rst')) {
          registerCancel(() => {
            send(Buffer.concat([pgError({ S: 'ERROR', C: '57014', M: 'canceled' }), pgReady(txStatus)]));
          });
          return true;
        }
        return false;
      },
    });
    const d1 = createPostgresDriver({ host: rstSrv.host, port: rstSrv.port, max: 1 });
    try {
      const ac = new AbortController();
      const q = d1.query('SELECT slow_rst($1)', [1], { signal: ac.signal });
      setTimeout(() => ac.abort(), 20);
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
    const hangSrv = await startMockPgServer({
      onQuery({ sql }) {
        if (sql.includes('HANG_PG')) return true;
        return false;
      },
    });
    const hangDriver = createPostgresDriver({ host: hangSrv.host, port: hangSrv.port, max: 1 });
    try {
      await hangDriver.connect();
      const pending = hangDriver.query('SELECT * FROM HANG_PG');
      const pendingRejection = assert.rejects(() => pending, /terminated|closed/i);
      await new Promise((r) => setTimeout(r, 25));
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
});
