// @ts-check
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { MysqlDialect } from '../dialects/mysql-dialect.js';

// MySQL Capability Flags
const CLIENT_LONG_PASSWORD = 0x00000001;
const CLIENT_FOUND_ROWS = 0x00000002;
const CLIENT_LONG_FLAG = 0x00000004;
const CLIENT_CONNECT_WITH_DB = 0x00000008;
const CLIENT_PROTOCOL_41 = 0x00000200;
const CLIENT_SSL = 0x00000800;
const CLIENT_TRANSACTIONS = 0x00002000;
const CLIENT_SECURE_CONNECTION = 0x00008000;
const CLIENT_PLUGIN_AUTH = 0x00080000;
const CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA = 0x00200000;
const CLIENT_DEPRECATE_EOF = 0x01000000;

// Server Status Flags
const SERVER_STATUS_IN_TRANS = 0x0001;
const SERVER_MORE_RESULTS_EXISTS = 0x0008;

// MySQL Command Bytes
const COM_QUIT = 0x01;
const COM_QUERY = 0x03;
const COM_PING = 0x0e;
const COM_STMT_PREPARE = 0x16;
const COM_STMT_EXECUTE = 0x17;
const COM_STMT_CLOSE = 0x19;

// MySQL Field Type Constants
const MYSQL_TYPE_DECIMAL = 0x00;
const MYSQL_TYPE_TINY = 0x01;
const MYSQL_TYPE_SHORT = 0x02;
const MYSQL_TYPE_LONG = 0x03;
const MYSQL_TYPE_FLOAT = 0x04;
const MYSQL_TYPE_DOUBLE = 0x05;
const MYSQL_TYPE_NULL = 0x06;
const MYSQL_TYPE_TIMESTAMP = 0x07;
const MYSQL_TYPE_LONGLONG = 0x08;
const MYSQL_TYPE_INT24 = 0x09;
const MYSQL_TYPE_DATE = 0x0a;
const MYSQL_TYPE_TIME = 0x0b;
const MYSQL_TYPE_DATETIME = 0x0c;
const MYSQL_TYPE_YEAR = 0x0d;
const MYSQL_TYPE_VARCHAR = 0x0f;
const MYSQL_TYPE_BIT = 0x10;
const MYSQL_TYPE_JSON = 0xf5;
const MYSQL_TYPE_NEWDECIMAL = 0xf6;
const MYSQL_TYPE_ENUM = 0xf7;
const MYSQL_TYPE_SET = 0xf8;
const MYSQL_TYPE_TINY_BLOB = 0xf9;
const MYSQL_TYPE_MEDIUM_BLOB = 0xfa;
const MYSQL_TYPE_LONG_BLOB = 0xfb;
const MYSQL_TYPE_BLOB = 0xfc;
const MYSQL_TYPE_VAR_STRING = 0xfd;
const MYSQL_TYPE_STRING = 0xfe;

const FIELD_FLAG_UNSIGNED = 0x0020;
const CHARSET_BINARY = 63;
const MAX_PACKET_PAYLOAD = 0xffffff; // 16,777,215 bytes
const MAX_ACCUMULATED_PACKET_BYTES = 256 * 1024 * 1024; // 256 MiB DoS bound
const MAX_READY_PACKETS = 65_536;
const MAX_RESULT_SETS = 1_024;
const MAX_RESULT_COLUMNS = 65_535;

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

/** @type {Record<string, number>} */
const CHARSET_MAP = {
  utf8mb4: 45, // utf8mb4_general_ci (universal across MySQL 5.7/8.x/MariaDB)
  utf8mb4_general_ci: 45,
  utf8mb4_unicode_ci: 224,
  utf8mb4_0900_ai_ci: 255,
  utf8: 33,
  utf8mb3: 33,
  latin1: 8,
  binary: 63,
};

/** @type {Record<number, string>} */
const ERRNO_CODES = {
  1044: 'ER_DBACCESS_DENIED_ERROR',
  1045: 'ER_ACCESS_DENIED_ERROR',
  1049: 'ER_BAD_DB_ERROR',
  1054: 'ER_BAD_FIELD_ERROR',
  1062: 'ER_DUP_ENTRY',
  1064: 'ER_PARSE_ERROR',
  1146: 'ER_NO_SUCH_TABLE',
  1205: 'ER_LOCK_WAIT_TIMEOUT',
  1213: 'ER_LOCK_DEADLOCK',
  1364: 'ER_NO_DEFAULT_FOR_FIELD',
  1451: 'ER_ROW_IS_REFERENCED_2',
  1452: 'ER_NO_REFERENCED_ROW_2',
};

import { normalizeTransactionOptions } from '../tx-options.js';

const ALLOWED_ISOLATION_LEVELS = new Set([
  'READ UNCOMMITTED',
  'READ COMMITTED',
  'REPEATABLE READ',
  'SERIALIZABLE',
]);

/**
 * Rich MySQL wire-protocol error parsed from `ERR_Packet` (`0xff`).
 */
export class MysqlError extends Error {
  /**
   * @param {string} message
   * @param {{ errno?: number, sqlState?: string, code?: string }} [info]
   */
  constructor(message, info = {}) {
    super(message);
    this.name = 'MysqlError';
    /** @type {number} */
    this.errno = info.errno ?? 0;
    /** @type {string | undefined} */
    this.sqlState = info.sqlState;
    /** @type {string} */
    this.code = info.code || ERRNO_CODES[this.errno] || (this.errno ? `MYSQL_${this.errno}` : 'MYSQL_ERROR');
  }
}

/**
 * @typedef {object} MysqlFieldInfo
 * @property {string} catalog
 * @property {string} schema
 * @property {string} table
 * @property {string} orgTable
 * @property {string} name
 * @property {string} orgName
 * @property {number} charset
 * @property {number} columnLength
 * @property {number} columnType
 * @property {number} flags
 * @property {number} decimals
 */

/**
 * @typedef {object} QueryResult
 * @property {Record<string, any>[]} rows
 * @property {number} rowCount
 * @property {number | bigint} [insertId]
 * @property {MysqlFieldInfo[]} [fields]
 */

/**
 * @typedef {object} QueryOptions
 * @property {AbortSignal} [signal]
 * @property {boolean} [prepared]
 */

/**
 * @typedef {object} MysqlDriverConfig
 * @property {string} host
 * @property {number} port
 * @property {string} [socketPath]
 * @property {string} user
 * @property {string} password
 * @property {string} database
 * @property {number} charsetNumber
 * @property {string} [timezone]
 * @property {false | 'prefer' | 'require'} sslMode
 * @property {Record<string, any>} sslOptions
 * @property {boolean} allowPublicKeyRetrieval
 * @property {number} min
 * @property {number} max
 * @property {number} idleTimeoutMs
 * @property {number} acquireTimeoutMs
 * @property {number} connectTimeoutMs
 * @property {boolean} keepAlive
 */

/**
 * Redact embedded credentials (`user:pass@`) from a connection URI before formatting error messages.
 * @param {unknown} uri
 * @returns {string}
 */
function redactConnectionUri(uri) {
  return String(uri).replace(/:\/\/[^/?#]*@/g, '://***@');
}

/**
 * Validate a finite integer option within `[minVal, maxVal]`.
 * @param {string} name
 * @param {unknown} val
 * @param {number} minVal
 * @param {number} [maxVal]
 * @returns {number}
 */
function requireFiniteInt(name, val, minVal, maxVal = Number.MAX_SAFE_INTEGER) {
  const n = Number(val);
  if (typeof val === 'boolean' || !Number.isFinite(n) || !Number.isInteger(n) || n < minVal || n > maxVal) {
    throw new RangeError(`Invalid MySQL option "${name}": ${val}`);
  }
  return n;
}

/**
 * Validate a finite numeric option within `[minVal, maxVal]`.
 * @param {string} name
 * @param {unknown} val
 * @param {number} minVal
 * @param {number} [maxVal]
 * @returns {number}
 */
function requireFiniteNumber(name, val, minVal, maxVal = Number.MAX_SAFE_INTEGER) {
  const n = Number(val);
  if (typeof val === 'boolean' || !Number.isFinite(n) || n < minVal || n > maxVal) {
    throw new RangeError(`Invalid MySQL option "${name}": ${val}`);
  }
  return n;
}

/**
 * Validate and normalize an optional MySQL session `time_zone` value.
 * @param {unknown} tz
 * @returns {string | undefined}
 */
function normalizeMysqlTimezone(tz) {
  if (tz === undefined || tz === null || tz === '') return undefined;
  const s = String(tz).trim();
  if (s === 'Z' || s === 'z') return '+00:00';
  if (
    s.length > 64 ||
    !/^(?:SYSTEM|UTC|[+-](?:0\d|1[0-4]):[0-5]\d|[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*)$/.test(s)
  ) {
    throw new RangeError(`Invalid MySQL timezone: ${tz}`);
  }
  return s;
}

/**
 * Parse a `mysql://` connection URI into config fields.
 * @param {string} uri
 * @returns {Partial<MysqlDriverConfig>}
 */
export function parseMysqlConnectionString(uri) {
  /** @type {URL} */
  let url;
  try {
    url = new URL(uri);
  } catch {
    throw new TypeError(`Invalid MySQL connection URL: ${redactConnectionUri(uri)}`);
  }
  if (url.protocol !== 'mysql:' && url.protocol !== 'mysqls:') {
    throw new Error(`Unsupported MySQL connection URL protocol: ${url.protocol}`);
  }
  /** @type {Partial<MysqlDriverConfig>} */
  const out = {};
  if (url.hostname) {
    out.host =
      url.hostname.startsWith('[') && url.hostname.endsWith(']')
        ? url.hostname.slice(1, -1)
        : url.hostname;
  }
  if (url.port) {
    const p = Number.parseInt(url.port, 10);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw new RangeError(`Invalid MySQL port: ${url.port}`);
    }
    out.port = p;
  }
  if (url.username) out.user = decodeURIComponent(url.username);
  if (url.password) out.password = decodeURIComponent(url.password);
  const db = url.pathname.replace(/^\/+/, '');
  if (db) out.database = decodeURIComponent(db);

  if (url.protocol === 'mysqls:') {
    out.sslMode = 'require';
    out.sslOptions = { rejectUnauthorized: true };
  }

  const sslParam = url.searchParams.get('ssl') ?? url.searchParams.get('ssl-mode') ?? url.searchParams.get('sslmode');
  if (sslParam !== null) {
    const v = sslParam.toLowerCase();
    if (v === 'false' || v === '0' || v === 'disabled' || v === 'disable') {
      out.sslMode = false;
    } else if (v === 'preferred' || v === 'prefer') {
      out.sslMode = 'prefer';
      out.sslOptions = { rejectUnauthorized: false };
    } else if (v === 'required' || v === 'require') {
      out.sslMode = 'require';
      out.sslOptions = { rejectUnauthorized: false };
    } else if (
      v === 'true' ||
      v === '1' ||
      v === 'verify_ca' ||
      v === 'verify_identity' ||
      v === 'verify-ca' ||
      v === 'verify-full'
    ) {
      out.sslMode = 'require';
      out.sslOptions = { rejectUnauthorized: true };
    } else {
      throw new Error(`Unsupported MySQL ssl/sslmode value: ${sslParam}`);
    }
  }

  const charset = url.searchParams.get('charset');
  if (charset) {
    out.charsetNumber = resolveCharsetNumber(charset);
  }

  const tz = url.searchParams.get('timezone');
  if (tz !== null && tz !== '') {
    out.timezone = normalizeMysqlTimezone(tz);
  }

  const pubKey = url.searchParams.get('allowPublicKeyRetrieval');
  if (pubKey !== null) {
    out.allowPublicKeyRetrieval = pubKey === 'true' || pubKey === '1';
  }

  const maxParam = url.searchParams.get('max') ?? url.searchParams.get('connectionLimit');
  if (maxParam) {
    const n = Number.parseInt(maxParam, 10);
    if (Number.isInteger(n) && n >= 1) out.max = n;
  }
  const minParam = url.searchParams.get('min');
  if (minParam) {
    const n = Number.parseInt(minParam, 10);
    if (Number.isInteger(n) && n >= 0) out.min = n;
  }

  return out;
}

/**
 * @param {string | number | undefined} charset
 * @returns {number}
 */
function resolveCharsetNumber(charset) {
  if (typeof charset === 'number' && Number.isInteger(charset) && charset > 0 && charset <= 255) {
    return charset;
  }
  if (typeof charset === 'string') {
    const mapped = CHARSET_MAP[charset.toLowerCase()];
    if (mapped) return mapped;
  }
  return CHARSET_MAP.utf8mb4;
}

/**
 * Normalize MySQL driver constructor options.
 * @param {string | Record<string, any>} [options]
 * @returns {MysqlDriverConfig}
 */
function normalizeConfig(options = {}) {
  const opts = typeof options === 'string' ? { connectionString: options } : (options || {});
  const uri = opts.connectionString || opts.url;
  const parsed = typeof uri === 'string' && uri.length > 0 ? parseMysqlConnectionString(uri) : {};
  const pool = opts.pool && typeof opts.pool === 'object' ? opts.pool : {};

  /** @type {false | 'prefer' | 'require'} */
  let sslMode = parsed.sslMode ?? false;
  /** @type {Record<string, any>} */
  let sslOptions = { ...(parsed.sslOptions || {}) };

  if (opts.ssl === true) {
    sslMode = 'require';
    sslOptions = { ...sslOptions, rejectUnauthorized: true };
  } else if (opts.ssl === false) {
    sslMode = false;
    sslOptions = {};
  } else if (opts.ssl && typeof opts.ssl === 'object') {
    if (opts.ssl.mode !== undefined && opts.ssl.mode !== 'prefer' && opts.ssl.mode !== 'require') {
      throw new Error(`Unsupported MySQL ssl.mode value: ${opts.ssl.mode}`);
    }
    sslMode = opts.ssl.mode === 'prefer' ? 'prefer' : 'require';
    sslOptions = {
      ...sslOptions,
      ...opts.ssl,
      rejectUnauthorized: opts.ssl.rejectUnauthorized !== undefined ? opts.ssl.rejectUnauthorized : true,
    };
    delete sslOptions.mode;
  } else if (opts.ssl !== undefined && opts.ssl !== null) {
    // Fail closed: a string such as 'require' / 'verify-full' / 'true' (typically from an env var)
    // or a number used to fall through here and silently connect in plaintext.
    throw new TypeError(
      `Unsupported MySQL ssl option ${JSON.stringify(opts.ssl)}: expected true, false, or an options object ` +
        `such as { mode: 'require', ca, rejectUnauthorized }.`
    );
  }

  const port = requireFiniteInt('port', opts.port ?? parsed.port ?? 3306, 1, 65535);
  const max = requireFiniteInt('max', opts.max ?? opts.connectionLimit ?? pool.max ?? parsed.max ?? 10, 1);
  const rawMin = requireFiniteInt('min', opts.min ?? pool.min ?? parsed.min ?? 0, 0);
  const min = Math.min(max, rawMin);
  const idleTimeoutMs = requireFiniteNumber('idleTimeoutMs', opts.idleTimeoutMs ?? pool.idleTimeoutMs ?? 30_000, 0);
  const acquireTimeoutMs = requireFiniteNumber('acquireTimeoutMs', opts.acquireTimeoutMs ?? pool.acquireTimeoutMs ?? 10_000, 1);
  const connectTimeoutMs = requireFiniteNumber('connectTimeoutMs', opts.connectTimeoutMs ?? parsed.connectTimeoutMs ?? 10_000, 1);
  const timezone = normalizeMysqlTimezone(opts.timezone !== undefined ? opts.timezone : parsed.timezone);

  return {
    host: String(opts.host ?? parsed.host ?? '127.0.0.1'),
    port,
    socketPath: opts.socketPath ? String(opts.socketPath) : undefined,
    user: String(opts.user ?? opts.username ?? parsed.user ?? 'root'),
    password: String(opts.password ?? parsed.password ?? ''),
    database: String(opts.database ?? parsed.database ?? ''),
    charsetNumber: opts.charset !== undefined
      ? resolveCharsetNumber(opts.charset)
      : (parsed.charsetNumber ?? CHARSET_MAP.utf8mb4),
    timezone,
    sslMode,
    sslOptions,
    allowPublicKeyRetrieval: opts.allowPublicKeyRetrieval ?? parsed.allowPublicKeyRetrieval ?? false,
    min,
    max,
    idleTimeoutMs,
    acquireTimeoutMs,
    connectTimeoutMs,
    keepAlive: opts.keepAlive !== false,
  };
}

// ---------------------------------------------------------------------------
// Cryptographic Authentication Helpers
// ---------------------------------------------------------------------------

/**
 * @param {Buffer} a
 * @param {Buffer} b
 * @returns {Buffer}
 */
function xorBuffers(a, b) {
  if (!Buffer.isBuffer(b) || b.length === 0) {
    throw new Error('MySQL authentication scramble must not be empty');
  }
  const out = Buffer.allocUnsafe(a.length);
  for (let i = 0; i < a.length; i++) {
    out[i] = a[i] ^ b[i % b.length];
  }
  return out;
}

/**
 * `mysql_native_password`: `SHA1(password) XOR SHA1(scramble || SHA1(SHA1(password)))`.
 * @param {string} password
 * @param {Buffer} scramble
 * @returns {Buffer}
 */
export function computeMysqlNativeAuth(password, scramble) {
  if (!Buffer.isBuffer(scramble) || scramble.length === 0) {
    throw new Error('MySQL authentication scramble must not be empty');
  }
  if (!password) return Buffer.alloc(0);
  const stage1 = crypto.createHash('sha1').update(password, 'utf8').digest();
  const stage2 = crypto.createHash('sha1').update(stage1).digest();
  const stage3 = crypto.createHash('sha1').update(scramble).update(stage2).digest();
  return xorBuffers(stage1, stage3);
}

/**
 * `caching_sha2_password` fast-auth scramble:
 * `SHA256(password) XOR SHA256(SHA256(SHA256(password)) || scramble)`.
 * Note: digest order is `stage2` THEN `scramble` (reverse of `mysql_native_password`).
 * @param {string} password
 * @param {Buffer} scramble
 * @returns {Buffer}
 */
export function computeCachingSha2Auth(password, scramble) {
  if (!Buffer.isBuffer(scramble) || scramble.length === 0) {
    throw new Error('MySQL authentication scramble must not be empty');
  }
  if (!password) return Buffer.alloc(0);
  const stage1 = crypto.createHash('sha256').update(password, 'utf8').digest();
  const stage2 = crypto.createHash('sha256').update(stage1).digest();
  const stage3 = crypto.createHash('sha256').update(stage2).update(scramble).digest();
  return xorBuffers(stage1, stage3);
}

/**
 * Encrypt NUL-terminated password XORed cyclically with scramble using server's RSA public key (OAEP).
 * @param {string} password
 * @param {Buffer} scramble
 * @param {string} publicKeyPem
 * @returns {Buffer}
 */
export function encryptCachingSha2Password(password, scramble, publicKeyPem) {
  if (typeof password !== 'string' || password.includes('\0')) {
    throw new TypeError('MySQL password must not contain NUL bytes');
  }
  if (!Buffer.isBuffer(scramble) || scramble.length === 0) {
    throw new Error('MySQL authentication scramble must not be empty');
  }
  const pwdNul = Buffer.concat([Buffer.from(password, 'utf8'), Buffer.from([0x00])]);
  const xored = xorBuffers(pwdNul, scramble);
  return crypto.publicEncrypt(
    {
      key: publicKeyPem,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
    },
    xored
  );
}

// ---------------------------------------------------------------------------
// Length-Encoded & Binary Protocol Primitives
// ---------------------------------------------------------------------------

/**
 * Read a MySQL length-encoded integer starting at `offset`.
 * @param {Buffer} buf
 * @param {number} offset
 * @returns {{ value: number | bigint | null, nextOffset: number }}
 */
function readLenencInt(buf, offset) {
  if (offset < 0 || offset >= buf.length) {
    throw new Error('Truncated MySQL packet while reading length-encoded integer');
  }
  const first = buf[offset];
  if (first < 0xfb) {
    return { value: first, nextOffset: offset + 1 };
  }
  if (first === 0xfb) {
    return { value: null, nextOffset: offset + 1 };
  }
  if (first === 0xfc) {
    if (offset + 3 > buf.length) {
      throw new Error('Truncated MySQL packet while reading 2-byte length-encoded integer');
    }
    return { value: buf.readUInt16LE(offset + 1), nextOffset: offset + 3 };
  }
  if (first === 0xfd) {
    if (offset + 4 > buf.length) {
      throw new Error('Truncated MySQL packet while reading 3-byte length-encoded integer');
    }
    const val = buf[offset + 1] | (buf[offset + 2] << 8) | (buf[offset + 3] << 16);
    return { value: val, nextOffset: offset + 4 };
  }
  if (first === 0xfe) {
    if (offset + 9 > buf.length) {
      throw new Error('Truncated MySQL packet while reading 8-byte length-encoded integer');
    }
    const bi = buf.readBigUInt64LE(offset + 1);
    const value = bi <= MAX_SAFE_BIGINT ? Number(bi) : bi;
    return { value, nextOffset: offset + 9 };
  }
  throw new Error(`Invalid MySQL length-encoded integer prefix: 0x${first.toString(16)}`);
}

/**
 * Encode a non-negative integer as MySQL length-encoded integer bytes.
 * @param {number} value
 * @returns {Buffer}
 */
function encodeLenencInt(value) {
  if (value < 0xfb) {
    return Buffer.from([value]);
  }
  if (value < 0x10000) {
    const b = Buffer.allocUnsafe(3);
    b[0] = 0xfc;
    b.writeUInt16LE(value, 1);
    return b;
  }
  if (value < 0x1000000) {
    const b = Buffer.allocUnsafe(4);
    b[0] = 0xfd;
    b[1] = value & 0xff;
    b[2] = (value >>> 8) & 0xff;
    b[3] = (value >>> 16) & 0xff;
    return b;
  }
  const b = Buffer.allocUnsafe(9);
  b[0] = 0xfe;
  b.writeBigUInt64LE(BigInt(value), 1);
  return b;
}

/**
 * Encode a UTF-8 string or raw Buffer with a length-encoded prefix.
 * @param {string | Buffer} data
 * @returns {Buffer}
 */
function encodeLenencBytes(data) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  return Buffer.concat([encodeLenencInt(bytes.length), bytes]);
}

/**
 * Read a length-encoded string slice from `buf`.
 * @param {Buffer} buf
 * @param {number} offset
 * @returns {{ value: Buffer | null, nextOffset: number }}
 */
function readLenencBytes(buf, offset) {
  const { value: len, nextOffset } = readLenencInt(buf, offset);
  if (len === null) {
    return { value: null, nextOffset };
  }
  const n = Number(len);
  if (!Number.isSafeInteger(n) || n < 0 || nextOffset + n > buf.length) {
    throw new Error('Truncated MySQL packet while reading length-encoded bytes');
  }
  return {
    value: buf.subarray(nextOffset, nextOffset + n),
    nextOffset: nextOffset + n,
  };
}

/**
 * Read a length-encoded UTF-8 string.
 * @param {Buffer} buf
 * @param {number} offset
 * @returns {{ value: string, nextOffset: number }}
 */
function readLenencString(buf, offset) {
  const { value, nextOffset } = readLenencBytes(buf, offset);
  return { value: value ? value.toString('utf8') : '', nextOffset };
}

/**
 * Frame a logical MySQL payload into one or more 4-byte-header packets (handling >= 16MiB multi-packet splitting).
 * @param {Buffer} payload
 * @param {number} seqId
 * @returns {{ frames: Buffer, nextSeqId: number }}
 */
function framePackets(payload, seqId) {
  /** @type {Buffer[]} */
  const chunks = [];
  let seq = seqId & 0xff;
  let offset = 0;

  do {
    const remaining = payload.length - offset;
    const size = Math.min(remaining, MAX_PACKET_PAYLOAD);
    const header = Buffer.allocUnsafe(4);
    header[0] = size & 0xff;
    header[1] = (size >>> 8) & 0xff;
    header[2] = (size >>> 16) & 0xff;
    header[3] = seq;
    seq = (seq + 1) & 0xff;
    chunks.push(header);
    if (size > 0) {
      chunks.push(payload.subarray(offset, offset + size));
    }
    offset += size;
    // Per MySQL spec, if final chunk was exactly 0xffffff bytes, send an extra 0-byte packet
    if (size === MAX_PACKET_PAYLOAD && offset === payload.length) {
      const zeroHdr = Buffer.from([0, 0, 0, seq]);
      seq = (seq + 1) & 0xff;
      chunks.push(zeroHdr);
    }
  } while (offset < payload.length);

  return { frames: Buffer.concat(chunks), nextSeqId: seq };
}

/**
 * Parse a MySQL `ERR_Packet` (`0xff`).
 * @param {Buffer} pkt
 * @returns {MysqlError}
 */
function parseErrPacket(pkt) {
  const errno = pkt.length >= 3 ? pkt.readUInt16LE(1) : 0;
  let sqlState;
  let messageOffset = 3;
  if (pkt.length >= 9 && pkt[3] === 0x23 /* '#' */) {
    sqlState = pkt.subarray(4, 9).toString('ascii');
    messageOffset = 9;
  }
  const message = pkt.subarray(messageOffset).toString('utf8') || 'MySQL error';
  return new MysqlError(message, { errno, sqlState });
}

/**
 * Parse a MySQL `OK_Packet` (`0x00`, or `0xfe` result-set terminator when `CLIENT_DEPRECATE_EOF` is active).
 * @param {Buffer} pkt
 * @returns {{ affectedRows: number, insertId: number | bigint, statusFlags: number, warnings: number }}
 */
function parseOkPacket(pkt) {
  if (pkt.length < 3) {
    throw new Error('Truncated MySQL OK_Packet');
  }
  const r1 = readLenencInt(pkt, 1);
  const r2 = readLenencInt(pkt, r1.nextOffset);
  let pos = r2.nextOffset;
  const statusFlags = pos + 2 <= pkt.length ? pkt.readUInt16LE(pos) : 0;
  pos += 2;
  const warnings = pos + 2 <= pkt.length ? pkt.readUInt16LE(pos) : 0;
  return {
    affectedRows: Number(r1.value ?? 0),
    insertId: r2.value ?? 0,
    statusFlags,
    warnings,
  };
}

/**
 * Parse a MySQL `ColumnDefinition41` packet.
 * @param {Buffer} pkt
 * @returns {MysqlFieldInfo}
 */
function parseColumnDefinition(pkt) {
  let pos = 0;
  const catalog = readLenencString(pkt, pos); pos = catalog.nextOffset;
  const schema = readLenencString(pkt, pos); pos = schema.nextOffset;
  const table = readLenencString(pkt, pos); pos = table.nextOffset;
  const orgTable = readLenencString(pkt, pos); pos = orgTable.nextOffset;
  const name = readLenencString(pkt, pos); pos = name.nextOffset;
  const orgName = readLenencString(pkt, pos); pos = orgName.nextOffset;
  // Length of fixed-length fields (0x0c)
  const fixedLen = readLenencInt(pkt, pos); pos = fixedLen.nextOffset;
  if (pos + 10 > pkt.length) {
    throw new Error('Truncated MySQL ColumnDefinition41 fixed fields');
  }
  const charset = pkt.readUInt16LE(pos); pos += 2;
  const columnLength = pkt.readUInt32LE(pos); pos += 4;
  const columnType = pkt[pos++];
  const flags = pkt.readUInt16LE(pos); pos += 2;
  const decimals = pkt[pos++];

  return {
    catalog: catalog.value,
    schema: schema.value,
    table: table.value,
    orgTable: orgTable.value,
    name: name.value,
    orgName: orgName.value,
    charset,
    columnLength,
    columnType,
    flags,
    decimals,
  };
}

/**
 * Check if a packet terminates a result-set row stream (EOF or DEPRECATE_EOF OK).
 * @param {Buffer} pkt
 * @param {boolean} deprecateEof
 * @returns {boolean}
 */
function isResultSetTerminator(pkt, deprecateEof) {
  if (pkt.length === 0 || pkt[0] !== 0xfe) return false;
  return deprecateEof ? pkt.length < MAX_PACKET_PAYLOAD : pkt.length < 9;
}

/**
 * Parse MySQL text date/datetime string into UTC `Date` (preserving years < 100 accurately).
 * @param {string} str
 * @returns {Date | null}
 */
function parseMysqlTextDate(str) {
  if (!str || str.startsWith('0000-00-00')) return null;
  const m = /^(\d{1,4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?)?/.exec(str);
  if (!m) return new Date(str);
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const day = Number(m[3]);
  const hour = m[4] ? Number(m[4]) : 0;
  const min = m[5] ? Number(m[5]) : 0;
  const sec = m[6] ? Number(m[6]) : 0;
  const ms = m[7] ? Number(m[7].padEnd(3, '0').slice(0, 3)) : 0;
  const d = new Date(0);
  d.setUTCFullYear(year, month, day);
  d.setUTCHours(hour, min, sec, ms);
  return d;
}

/**
 * Decode a single MySQL Text Protocol row column value.
 * @param {Buffer} raw
 * @param {MysqlFieldInfo} field
 * @returns {any}
 */
function decodeTextFieldValue(raw, field) {
  const t = field.columnType;
  if (
    t === MYSQL_TYPE_BIT ||
    ((t === MYSQL_TYPE_TINY_BLOB ||
      t === MYSQL_TYPE_MEDIUM_BLOB ||
      t === MYSQL_TYPE_LONG_BLOB ||
      t === MYSQL_TYPE_BLOB ||
      t === MYSQL_TYPE_VAR_STRING ||
      t === MYSQL_TYPE_STRING ||
      t === MYSQL_TYPE_VARCHAR) &&
      field.charset === CHARSET_BINARY)
  ) {
    return Buffer.from(raw);
  }

  const str = raw.toString('utf8');
  switch (t) {
    case MYSQL_TYPE_TINY:
    case MYSQL_TYPE_SHORT:
    case MYSQL_TYPE_LONG:
    case MYSQL_TYPE_INT24:
    case MYSQL_TYPE_YEAR:
      return Number.parseInt(str, 10);
    case MYSQL_TYPE_LONGLONG: {
      const bi = BigInt(str);
      return bi >= MIN_SAFE_BIGINT && bi <= MAX_SAFE_BIGINT ? Number(bi) : bi;
    }
    case MYSQL_TYPE_FLOAT:
    case MYSQL_TYPE_DOUBLE:
      return Number.parseFloat(str);
    case MYSQL_TYPE_DECIMAL:
    case MYSQL_TYPE_NEWDECIMAL:
      return str;
    case MYSQL_TYPE_JSON:
      return JSON.parse(str);
    case MYSQL_TYPE_DATE:
    case MYSQL_TYPE_DATETIME:
    case MYSQL_TYPE_TIMESTAMP:
      return parseMysqlTextDate(str);
    default:
      return str;
  }
}

/**
 * Decode a MySQL Text Result-Set Row packet into a safe row object.
 * @param {Buffer} pkt
 * @param {MysqlFieldInfo[]} fields
 * @returns {Record<string, any>}
 */
function parseTextRow(pkt, fields) {
  /** @type {Record<string, any>} */
  const row = {};
  let pos = 0;
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    const { value: raw, nextOffset } = readLenencBytes(pkt, pos);
    pos = nextOffset;
    const decoded = raw === null ? null : decodeTextFieldValue(raw, field);
    Object.defineProperty(row, field.name, {
      value: decoded,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return row;
}

/**
 * Decode one binary column value from a MySQL Binary Result-Set Row packet.
 * @param {Buffer} pkt
 * @param {number} pos
 * @param {MysqlFieldInfo} field
 * @returns {{ value: any, nextOffset: number }}
 */
function decodeBinaryFieldValue(pkt, pos, field) {
  const unsigned = (field.flags & FIELD_FLAG_UNSIGNED) !== 0;
  const t = field.columnType;

  switch (t) {
    case MYSQL_TYPE_NULL:
      return { value: null, nextOffset: pos };
    case MYSQL_TYPE_TINY:
      if (pos + 1 > pkt.length) throw new Error('Truncated MySQL binary TINY field');
      return { value: unsigned ? pkt.readUInt8(pos) : pkt.readInt8(pos), nextOffset: pos + 1 };
    case MYSQL_TYPE_SHORT:
    case MYSQL_TYPE_YEAR:
      if (pos + 2 > pkt.length) throw new Error('Truncated MySQL binary SHORT field');
      return { value: unsigned ? pkt.readUInt16LE(pos) : pkt.readInt16LE(pos), nextOffset: pos + 2 };
    case MYSQL_TYPE_LONG:
    case MYSQL_TYPE_INT24:
      if (pos + 4 > pkt.length) throw new Error('Truncated MySQL binary LONG field');
      return { value: unsigned ? pkt.readUInt32LE(pos) : pkt.readInt32LE(pos), nextOffset: pos + 4 };
    case MYSQL_TYPE_LONGLONG: {
      if (pos + 8 > pkt.length) throw new Error('Truncated MySQL binary LONGLONG field');
      const bi = unsigned ? pkt.readBigUInt64LE(pos) : pkt.readBigInt64LE(pos);
      const value = bi >= MIN_SAFE_BIGINT && bi <= MAX_SAFE_BIGINT ? Number(bi) : bi;
      return { value, nextOffset: pos + 8 };
    }
    case MYSQL_TYPE_FLOAT:
      if (pos + 4 > pkt.length) throw new Error('Truncated MySQL binary FLOAT field');
      return { value: pkt.readFloatLE(pos), nextOffset: pos + 4 };
    case MYSQL_TYPE_DOUBLE:
      if (pos + 8 > pkt.length) throw new Error('Truncated MySQL binary DOUBLE field');
      return { value: pkt.readDoubleLE(pos), nextOffset: pos + 8 };
    case MYSQL_TYPE_DATE:
    case MYSQL_TYPE_DATETIME:
    case MYSQL_TYPE_TIMESTAMP: {
      if (pos + 1 > pkt.length) throw new Error('Truncated MySQL binary DATE/DATETIME length');
      const len = pkt[pos++];
      if (len === 0) return { value: null, nextOffset: pos };
      if (len !== 4 && len !== 7 && len !== 11) {
        throw new Error(`Invalid MySQL binary DATE/DATETIME length: ${len}`);
      }
      if (pos + len > pkt.length) {
        throw new Error('Truncated MySQL binary DATE/DATETIME payload');
      }
      const year = pkt.readUInt16LE(pos);
      const month = pkt[pos + 2] - 1;
      const day = pkt[pos + 3];
      let hour = 0;
      let minute = 0;
      let second = 0;
      let ms = 0;
      if (len >= 7) {
        hour = pkt[pos + 4];
        minute = pkt[pos + 5];
        second = pkt[pos + 6];
      }
      if (len >= 11) {
        const micro = pkt.readUInt32LE(pos + 7);
        ms = Math.floor(micro / 1000);
      }
      if (year === 0 && pkt[pos + 2] === 0 && day === 0) {
        return { value: null, nextOffset: pos + len };
      }
      const d = new Date(0);
      d.setUTCFullYear(year, month, day);
      d.setUTCHours(hour, minute, second, ms);
      return { value: d, nextOffset: pos + len };
    }
    case MYSQL_TYPE_TIME: {
      if (pos + 1 > pkt.length) throw new Error('Truncated MySQL binary TIME length');
      const len = pkt[pos++];
      if (len === 0) return { value: '00:00:00', nextOffset: pos };
      if (len !== 8 && len !== 12) {
        throw new Error(`Invalid MySQL binary TIME length: ${len}`);
      }
      if (pos + len > pkt.length) {
        throw new Error('Truncated MySQL binary TIME payload');
      }
      const isNegative = pkt[pos] === 1;
      const days = pkt.readUInt32LE(pos + 1);
      const hours = days * 24 + pkt[pos + 5];
      const minutes = pkt[pos + 6];
      const seconds = pkt[pos + 7];
      let out = `${isNegative ? '-' : ''}${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
      if (len >= 12) {
        const micro = pkt.readUInt32LE(pos + 8);
        if (micro > 0) out += '.' + String(micro).padStart(6, '0');
      }
      return { value: out, nextOffset: pos + len };
    }
    case MYSQL_TYPE_DECIMAL:
    case MYSQL_TYPE_NEWDECIMAL: {
      const res = readLenencBytes(pkt, pos);
      return { value: res.value ? res.value.toString('utf8') : null, nextOffset: res.nextOffset };
    }
    case MYSQL_TYPE_JSON: {
      const res = readLenencBytes(pkt, pos);
      return { value: res.value ? JSON.parse(res.value.toString('utf8')) : null, nextOffset: res.nextOffset };
    }
    case MYSQL_TYPE_BIT:
    case MYSQL_TYPE_TINY_BLOB:
    case MYSQL_TYPE_MEDIUM_BLOB:
    case MYSQL_TYPE_LONG_BLOB:
    case MYSQL_TYPE_BLOB:
    case MYSQL_TYPE_VARCHAR:
    case MYSQL_TYPE_VAR_STRING:
    case MYSQL_TYPE_STRING:
    case MYSQL_TYPE_ENUM:
    case MYSQL_TYPE_SET:
    default: {
      const res = readLenencBytes(pkt, pos);
      if (res.value === null) return { value: null, nextOffset: res.nextOffset };
      if (t === MYSQL_TYPE_BIT || field.charset === CHARSET_BINARY) {
        return { value: Buffer.from(res.value), nextOffset: res.nextOffset };
      }
      return { value: res.value.toString('utf8'), nextOffset: res.nextOffset };
    }
  }
}

/**
 * Decode a MySQL Binary Result-Set Row packet (`0x00` + NULL bitmap with 2-bit offset + binary values).
 * @param {Buffer} pkt
 * @param {MysqlFieldInfo[]} fields
 * @returns {Record<string, any>}
 */
function parseBinaryRow(pkt, fields) {
  if (pkt.length === 0) {
    throw new Error('Empty MySQL binary row packet');
  }
  if (pkt[0] !== 0x00) {
    throw new Error(`Expected MySQL binary row header 0x00, got 0x${pkt[0].toString(16)}`);
  }
  const colCount = fields.length;
  const nullBitmapLen = Math.floor((colCount + 7 + 2) / 8);
  if (1 + nullBitmapLen > pkt.length) {
    throw new Error('Truncated MySQL binary row NULL bitmap');
  }
  const nullBitmap = pkt.subarray(1, 1 + nullBitmapLen);
  let pos = 1 + nullBitmapLen;

  /** @type {Record<string, any>} */
  const row = {};
  for (let i = 0; i < colCount; i++) {
    const field = fields[i];
    const bitIndex = i + 2;
    const isNull = (nullBitmap[Math.floor(bitIndex / 8)] & (1 << (bitIndex % 8))) !== 0;
    let value;
    if (isNull) {
      value = null;
    } else {
      const decoded = decodeBinaryFieldValue(pkt, pos, field);
      value = decoded.value;
      pos = decoded.nextOffset;
    }
    Object.defineProperty(row, field.name, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return row;
}

/**
 * Encode one JS parameter value into MySQL `COM_STMT_EXECUTE` binary type + payload.
 * Never interpolates values into SQL strings.
 * @param {any} value
 * @returns {{ isNull: boolean, typeByte: number, unsignedFlag: number, bytes: Buffer | null }}
 */
function encodeBinaryParam(value) {
  if (value === null || value === undefined) {
    return { isNull: true, typeByte: MYSQL_TYPE_NULL, unsignedFlag: 0x00, bytes: null };
  }
  if (typeof value === 'boolean') {
    return { isNull: false, typeByte: MYSQL_TYPE_TINY, unsignedFlag: 0x00, bytes: Buffer.from([value ? 1 : 0]) };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RangeError(`Cannot encode non-finite number parameter: ${value}`);
    }
    if (Number.isInteger(value)) {
      if (value >= -2147483648 && value <= 2147483647) {
        const b = Buffer.allocUnsafe(4);
        b.writeInt32LE(value, 0);
        return { isNull: false, typeByte: MYSQL_TYPE_LONG, unsignedFlag: 0x00, bytes: b };
      }
      if (Number.isSafeInteger(value)) {
        const b = Buffer.allocUnsafe(8);
        b.writeBigInt64LE(BigInt(value), 0);
        return { isNull: false, typeByte: MYSQL_TYPE_LONGLONG, unsignedFlag: 0x00, bytes: b };
      }
    }
    const b = Buffer.allocUnsafe(8);
    b.writeDoubleLE(value, 0);
    return { isNull: false, typeByte: MYSQL_TYPE_DOUBLE, unsignedFlag: 0x00, bytes: b };
  }
  if (typeof value === 'bigint') {
    if (value >= 0n && value <= 0xffffffffffffffffn) {
      const b = Buffer.allocUnsafe(8);
      b.writeBigUInt64LE(value, 0);
      return { isNull: false, typeByte: MYSQL_TYPE_LONGLONG, unsignedFlag: 0x80, bytes: b };
    }
    if (value >= -0x8000000000000000n && value <= 0x7fffffffffffffffn) {
      const b = Buffer.allocUnsafe(8);
      b.writeBigInt64LE(value, 0);
      return { isNull: false, typeByte: MYSQL_TYPE_LONGLONG, unsignedFlag: 0x00, bytes: b };
    }
    return { isNull: false, typeByte: MYSQL_TYPE_VAR_STRING, unsignedFlag: 0x00, bytes: encodeLenencBytes(value.toString()) };
  }
  if (Buffer.isBuffer(value)) {
    return { isNull: false, typeByte: MYSQL_TYPE_BLOB, unsignedFlag: 0x00, bytes: encodeLenencBytes(value) };
  }
  if (value instanceof Uint8Array) {
    const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    return { isNull: false, typeByte: MYSQL_TYPE_BLOB, unsignedFlag: 0x00, bytes: encodeLenencBytes(buf) };
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new RangeError('Cannot encode invalid Date parameter');
    }
    const year = value.getUTCFullYear();
    if (year < 0 || year > 9999) {
      throw new RangeError(`MySQL DATETIME year out of range: ${year}`);
    }
    const b = Buffer.allocUnsafe(12);
    b[0] = 11; // binary DATETIME length with microseconds
    b.writeUInt16LE(year, 1);
    b[3] = value.getUTCMonth() + 1;
    b[4] = value.getUTCDate();
    b[5] = value.getUTCHours();
    b[6] = value.getUTCMinutes();
    b[7] = value.getUTCSeconds();
    b.writeUInt32LE(value.getUTCMilliseconds() * 1000, 8);
    return { isNull: false, typeByte: MYSQL_TYPE_DATETIME, unsignedFlag: 0x00, bytes: b };
  }
  if (typeof value === 'object') {
    return { isNull: false, typeByte: MYSQL_TYPE_VAR_STRING, unsignedFlag: 0x00, bytes: encodeLenencBytes(JSON.stringify(value)) };
  }
  return { isNull: false, typeByte: MYSQL_TYPE_VAR_STRING, unsignedFlag: 0x00, bytes: encodeLenencBytes(String(value)) };
}

/**
 * Create an AbortError from an AbortSignal.
 * @param {AbortSignal} signal
 * @returns {Error}
 */
function toAbortError(signal) {
  if (signal.reason instanceof Error) return signal.reason;
  const err = new Error(typeof signal.reason === 'string' ? signal.reason : 'MySQL query aborted');
  err.name = 'AbortError';
  return err;
}

// ---------------------------------------------------------------------------
// Single Wire Connection (`MysqlWireClient`)
// ---------------------------------------------------------------------------

const FALLBACK_ERROR_HANDLER = Symbol('mysqlFallbackError');

/**
 * O(1)-append chunk queue eliminating O(N²) `Buffer.concat` reallocations across fragmented reads.
 */
class ByteQueue {
  constructor() {
    /** @type {Buffer[]} */
    this._chunks = [];
    this._head = 0;
    this._offset = 0;
    this.length = 0;
  }

  /** @param {Buffer} chunk */
  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    this._chunks.push(chunk);
    this.length += chunk.length;
  }

  /**
   * Copy `n` bytes from the front without consuming them. Caller must ensure `this.length >= n`.
   * @param {Buffer} target
   * @param {number} n
   */
  peekInto(target, n) {
    let written = 0;
    let idx = this._head;
    let off = this._offset;
    while (written < n) {
      const c = this._chunks[idx];
      const take = Math.min(c.length - off, n - written);
      c.copy(target, written, off, off + take);
      written += take;
      idx++;
      off = 0;
    }
  }

  /**
   * Consume and return `n` bytes from the front of the queue.
   * @param {number} n
   * @returns {Buffer}
   */
  consume(n) {
    if (n === 0) return Buffer.alloc(0);
    const first = this._chunks[this._head];
    if (first.length - this._offset >= n) {
      const slice = first.subarray(this._offset, this._offset + n);
      this._offset += n;
      this.length -= n;
      if (this._offset === first.length) {
        this._chunks[this._head] = /** @type {any} */ (undefined);
        this._head++;
        this._offset = 0;
        this._compact();
      }
      return slice;
    }
    const out = Buffer.allocUnsafe(n);
    let written = 0;
    while (written < n) {
      const c = this._chunks[this._head];
      const take = Math.min(c.length - this._offset, n - written);
      c.copy(out, written, this._offset, this._offset + take);
      written += take;
      this._offset += take;
      this.length -= take;
      if (this._offset === c.length) {
        this._chunks[this._head] = /** @type {any} */ (undefined);
        this._head++;
        this._offset = 0;
      }
    }
    this._compact();
    return out;
  }

  clear() {
    this._chunks = [];
    this._head = 0;
    this._offset = 0;
    this.length = 0;
  }

  _compact() {
    if (this._head >= this._chunks.length) {
      this._chunks = [];
      this._head = 0;
      this._offset = 0;
    } else if (this._head > 64 && this._head * 2 >= this._chunks.length) {
      this._chunks = this._chunks.slice(this._head);
      this._head = 0;
    }
  }
}

/**
 * Attach a persistent fallback `'error'` listener on a socket if not already present.
 * @param {net.Socket | tls.TLSSocket} sock
 * @param {(err: Error) => void} [onErr]
 */
function ensureFallbackErrorListener(sock, onErr) {
  const existing = /** @type {any} */ (sock)[FALLBACK_ERROR_HANDLER];
  if (existing) return;
  /** @param {Error} err */
  const handler = (err) => {
    if (onErr) onErr(err);
  };
  /** @type {any} */ (sock)[FALLBACK_ERROR_HANDLER] = handler;
  sock.on('error', handler);
}

/**
 * Remove the temporary fallback `'error'` listener once permanent error listeners are attached.
 * @param {net.Socket | tls.TLSSocket} sock
 */
function removeFallbackErrorListener(sock) {
  const existing = /** @type {any} */ (sock)[FALLBACK_ERROR_HANDLER];
  if (existing) {
    sock.removeListener('error', existing);
    delete /** @type {any} */ (sock)[FALLBACK_ERROR_HANDLER];
  }
}

/**
 * Low-level single MySQL 4.1+/8.x wire-protocol client over `node:net` / `node:tls`.
 */
class MysqlWireClient extends EventEmitter {
  /**
   * @param {MysqlDriverConfig} config
   */
  constructor(config) {
    super();
    this.config = config;
    /** @type {net.Socket | tls.TLSSocket | null} */
    this.socket = null;
    this.isTls = false;
    this.connected = false;
    this.closed = false;
    this.broken = false;

    this.serverVersion = '';
    this.connectionId = 0;
    this.clientCaps = 0;
    this.deprecateEof = false;
    this.statusFlags = 0;

    // Packet framing & multi-packet assembly state (chunk queue avoids O(N²) concat)
    this._recvQueue = new ByteQueue();
    this._headerBuf = Buffer.allocUnsafe(4);
    /** @type {Buffer[]} */
    this._multiParts = [];
    this._multiBytes = 0;
    this._multiStartSeq = 0;
    this._multiExpectedSeq = 0;

    /** @type {Array<{ startSeqId: number, seqId: number, payload: Buffer }>} */
    this._readyPackets = [];
    this._readyPacketsHead = 0;
    this._readyPacketBytes = 0;
    /** @type {Array<{ resolve: (p: { startSeqId: number, seqId: number, payload: Buffer }) => void, reject: (e: Error) => void }>} */
    this._packetWaiters = [];

    // Track in-flight connect/TLS sockets so quit() aborts handshakes immediately
    /** @type {Set<net.Socket | tls.TLSSocket>} */
    this._connectingSockets = new Set();

    // Serialized command chain so wire protocol packets never interleave
    /** @type {Promise<any>} */
    this._commandTail = Promise.resolve();
    this._pendingCommands = 0;

    // Bound listener refs so we can cleanly swap TCP -> TLS socket
    this._onDataBound = (/** @type {Buffer | string} */ chunk) => {
      this._onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };
    this._onErrorBound = (/** @type {Error} */ err) => {
      this._handleSocketFailure(err);
    };
    this._onCloseBound = () => {
      this.closed = true;
      if (!this.broken) {
        this.broken = true;
        this._failPacketWaiters(new Error('MySQL connection closed unexpectedly'));
        this.emit('broken');
      }
    };
  }

  /**
   * Number of unread logical packets currently buffered.
   * @returns {number}
   */
  get _readyPacketCount() {
    return this._readyPackets.length - this._readyPacketsHead;
  }

  /**
   * Whether any unread packets, partial framing bytes, or multi-packet fragments are buffered.
   * @returns {boolean}
   */
  get _hasUnreadData() {
    return (
      this._readyPacketCount > 0 ||
      this._recvQueue.length > 0 ||
      this._multiParts.length > 0 ||
      (this.socket?.readableLength ?? 0) > 0
    );
  }

  /**
   * Whether the server currently reports an open transaction (`SERVER_STATUS_IN_TRANS`).
   * @returns {boolean}
   */
  get inTransaction() {
    return (this.statusFlags & SERVER_STATUS_IN_TRANS) !== 0;
  }

  /**
   * Connect TCP, read Handshake v10, optionally upgrade TLS, and complete auth plugin flow.
   * @returns {Promise<void>}
   */
  async connect() {
    let timedOut = false;
    /** @type {Error | null} */
    let handoffError = null;
    /** @type {net.Socket | null} */
    let rawSocket = null;
    /** @type {tls.TLSSocket | null} */
    let activeTlsSocket = null;
    const timeoutErr = new Error(`MySQL connection timed out after ${this.config.connectTimeoutMs}ms`);
    const recordHandoffError = (/** @type {Error} */ err) => {
      if (!handoffError) handoffError = err;
    };
    const connectTimer = setTimeout(() => {
      timedOut = true;
      this.broken = true;
      this.closed = true;
      this._failPacketWaiters(timeoutErr);
      if (activeTlsSocket && !activeTlsSocket.destroyed) activeTlsSocket.destroy();
      if (this.socket && !this.socket.destroyed) this.socket.destroy();
      if (rawSocket && !rawSocket.destroyed) rawSocket.destroy();
    }, this.config.connectTimeoutMs);
    if (typeof connectTimer.unref === 'function') connectTimer.unref();

    try {
      rawSocket = await this._openTcpSocket((s) => {
        rawSocket = s;
        this._connectingSockets.add(s);
        ensureFallbackErrorListener(s, recordHandoffError);
      });
      if (timedOut) throw timeoutErr;
      if (this.closed) throw new Error('MySQL connection closed');
      if (handoffError) throw handoffError;

      this.socket = rawSocket;
      this._attachListeners(rawSocket);
      removeFallbackErrorListener(rawSocket);

      // 1. Read Initial Handshake Packet v10 (seq 0)
      const hsPkt = await this._readPacket(0);
      if (hsPkt.payload.length === 0) {
        throw new Error('Empty MySQL handshake packet');
      }
      if (hsPkt.payload[0] === 0xff) {
        throw parseErrPacket(hsPkt.payload);
      }
      const hs = this._parseHandshakeV10(hsPkt.payload);
      this.serverVersion = hs.serverVersion;
      this.connectionId = hs.connectionId;
      this.statusFlags = hs.statusFlags;

      if ((hs.serverCaps & CLIENT_PROTOCOL_41) === 0) {
        throw new Error('MySQL server does not support Protocol 4.1');
      }

      // 2. Negotiate capability flags
      let desiredCaps =
        CLIENT_LONG_PASSWORD |
        CLIENT_FOUND_ROWS |
        CLIENT_LONG_FLAG |
        CLIENT_PROTOCOL_41 |
        CLIENT_TRANSACTIONS |
        CLIENT_SECURE_CONNECTION |
        CLIENT_PLUGIN_AUTH |
        CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA |
        CLIENT_DEPRECATE_EOF;

      if (this.config.database) {
        desiredCaps |= CLIENT_CONNECT_WITH_DB;
      }

      let useTls = false;
      if (this.config.sslMode) {
        if ((hs.serverCaps & CLIENT_SSL) !== 0) {
          desiredCaps |= CLIENT_SSL;
          useTls = true;
        } else if (this.config.sslMode === 'require') {
          throw new Error('MySQL server does not support SSL/TLS');
        }
      }

      this.clientCaps = (desiredCaps & hs.serverCaps) >>> 0;
      this.deprecateEof = (this.clientCaps & CLIENT_DEPRECATE_EOF) !== 0;

      let nextSeq = (hsPkt.seqId + 1) & 0xff;

      // 3. Optional SSLRequest + TLS socket upgrade
      if (useTls) {
        // Guard against STARTTLS pre-TLS plaintext response injection
        if (this._hasUnreadData || rawSocket.readableLength > 0) {
          throw new Error(
            'MySQL STARTTLS security violation: unsolicited pre-TLS plaintext data received before TLS upgrade'
          );
        }

        const sslReq = Buffer.alloc(32);
        sslReq.writeUInt32LE(this.clientCaps, 0);
        sslReq.writeUInt32LE(MAX_PACKET_PAYLOAD, 4);
        sslReq[8] = this.config.charsetNumber;

        // Re-attach fallback error listener on rawSocket BEFORE detaching active listeners
        ensureFallbackErrorListener(rawSocket, recordHandoffError);
        this._detachListeners(rawSocket);

        // Re-verify no pre-TLS bytes slipped into buffers before detaching
        if (this._hasUnreadData || rawSocket.readableLength > 0) {
          throw new Error(
            'MySQL STARTTLS security violation: unsolicited pre-TLS plaintext data received before TLS upgrade'
          );
        }

        const { frames: sslFrames, nextSeqId: afterSslSeq } = framePackets(sslReq, nextSeq);
        nextSeq = afterSslSeq;
        rawSocket.write(sslFrames);

        const tlsSocket = await this._upgradeTls(rawSocket, (ts) => {
          activeTlsSocket = ts;
          this._connectingSockets.add(ts);
          ensureFallbackErrorListener(ts, recordHandoffError);
        });
        if (timedOut) {
          tlsSocket.destroy();
          throw timeoutErr;
        }
        if (this.closed) {
          tlsSocket.destroy();
          throw new Error('MySQL connection closed');
        }
        if (handoffError) {
          tlsSocket.destroy();
          throw handoffError;
        }
        this.socket = tlsSocket;
        this.isTls = true;
        this._attachListeners(tlsSocket);
        removeFallbackErrorListener(tlsSocket);
        // Keep a no-op error listener on rawSocket so late underlying TCP errors never crash Node
        removeFallbackErrorListener(rawSocket);
        ensureFallbackErrorListener(rawSocket);
      }

      // 4. Send HandshakeResponse41
      let currentPlugin = hs.authPluginName || 'mysql_native_password';
      let currentScramble = hs.scramble;
      const initialAuth = this._computePluginAuth(currentPlugin, currentScramble);
      const hsResp = this._buildHandshakeResponse41(initialAuth, currentPlugin);
      nextSeq = this._writePacket(hsResp, nextSeq);

      // 5. Complete authentication state machine (OK / ERR / AuthSwitchRequest / AuthMoreData)
      let authenticated = false;
      for (let round = 0; round < 10; round++) {
        const pkt = await this._readPacket(nextSeq);
        nextSeq = (pkt.seqId + 1) & 0xff;
        if (pkt.payload.length === 0) {
          throw new Error('Empty MySQL authentication packet');
        }
        const header = pkt.payload[0];

        if (header === 0x00) {
          const ok = parseOkPacket(pkt.payload);
          this.statusFlags = ok.statusFlags;
          authenticated = true;
          break;
        }

        if (header === 0xff) {
          throw parseErrPacket(pkt.payload);
        }

        if (header === 0xfe) {
          // AuthSwitchRequest
          const nul = pkt.payload.indexOf(0, 1);
          if (nul === -1) {
            throw new Error('Malformed MySQL AuthSwitchRequest packet');
          }
          currentPlugin = pkt.payload.subarray(1, nul).toString('utf8');
          let rawData = pkt.payload.subarray(nul + 1);
          if (rawData.length > 0 && rawData[rawData.length - 1] === 0x00) {
            rawData = rawData.subarray(0, rawData.length - 1);
          }
          currentScramble = Buffer.from(rawData);
          const switchedAuth = this._computePluginAuth(currentPlugin, currentScramble);
          nextSeq = this._writePacket(switchedAuth, nextSeq);
          continue;
        }

        if (header === 0x01) {
          // AuthMoreData is only valid during caching_sha2_password authentication
          if (currentPlugin !== 'caching_sha2_password') {
            throw new Error(`Unexpected MySQL AuthMoreData packet for auth plugin: ${currentPlugin}`);
          }
          if (pkt.payload.length < 2) {
            throw new Error('Truncated MySQL AuthMoreData packet');
          }
          const sub = pkt.payload[1];
          if (sub === 0x03) {
            // Fast auth succeeded — next packet will be OK_Packet
            continue;
          }
          if (sub === 0x04) {
            // Perform full authentication
            if (this.isTls) {
              const certVerified = this.config.sslOptions.rejectUnauthorized !== false;
              if (!certVerified && !this.config.allowPublicKeyRetrieval) {
                throw new MysqlError(
                  'caching_sha2_password full authentication refused over unverified TLS (rejectUnauthorized: false); enable certificate verification or set allowPublicKeyRetrieval: true',
                  { errno: 1045, sqlState: '28000', code: 'ER_ACCESS_DENIED_ERROR' }
                );
              }
              if (typeof this.config.password === 'string' && this.config.password.includes('\0')) {
                throw new TypeError('MySQL password must not contain NUL bytes');
              }
              const plainPwd = Buffer.concat([Buffer.from(this.config.password, 'utf8'), Buffer.from([0x00])]);
              nextSeq = this._writePacket(plainPwd, nextSeq);
              continue;
            }
            if (!this.config.allowPublicKeyRetrieval) {
              throw new MysqlError(
                'caching_sha2_password full authentication over non-TLS requires allowPublicKeyRetrieval: true',
                { errno: 1045, sqlState: '28000', code: 'ER_ACCESS_DENIED_ERROR' }
              );
            }
            // Request RSA public key (0x02)
            nextSeq = this._writePacket(Buffer.from([0x02]), nextSeq);
            const keyPkt = await this._readPacket(nextSeq);
            nextSeq = (keyPkt.seqId + 1) & 0xff;
            if (keyPkt.payload.length === 0) {
              throw new Error('Empty MySQL RSA public key packet');
            }
            if (keyPkt.payload[0] === 0xff) {
              throw parseErrPacket(keyPkt.payload);
            }
            if (keyPkt.payload[0] !== 0x01) {
              throw new Error(`Expected AuthMoreData (0x01) with RSA public key, got 0x${keyPkt.payload[0].toString(16)}`);
            }
            const pem = keyPkt.payload.subarray(1).toString('utf8');
            const encrypted = encryptCachingSha2Password(this.config.password, currentScramble, pem);
            nextSeq = this._writePacket(encrypted, nextSeq);
            continue;
          }
          throw new Error(`Unsupported MySQL AuthMoreData code: 0x${sub.toString(16)}`);
        }

        throw new Error(`Unexpected MySQL authentication packet header: 0x${header.toString(16)}`);
      }

      if (!authenticated) {
        throw new Error('MySQL authentication exceeded maximum handshake rounds');
      }

      if (this.config.timezone) {
        await this._executeTextQuery(`SET time_zone = '${this.config.timezone}'`);
      }

      this.connected = true;
    } catch (err) {
      const finalErr = timedOut ? timeoutErr : (err instanceof Error ? err : new Error(String(err)));
      this.broken = true;
      this.closed = true;
      this._failPacketWaiters(finalErr);
      activeTlsSocket?.destroy();
      this.socket?.destroy();
      rawSocket?.destroy();
      throw finalErr;
    } finally {
      clearTimeout(connectTimer);
      if (rawSocket) this._connectingSockets.delete(rawSocket);
      if (activeTlsSocket) this._connectingSockets.delete(activeTlsSocket);
    }
  }

  /**
   * Compute initial scramble token for the negotiated auth plugin.
   * @param {string} pluginName
   * @param {Buffer} scramble
   * @returns {Buffer}
   */
  _computePluginAuth(pluginName, scramble) {
    if (pluginName === 'mysql_native_password') {
      return computeMysqlNativeAuth(this.config.password, scramble);
    }
    if (pluginName === 'caching_sha2_password') {
      return computeCachingSha2Auth(this.config.password, scramble);
    }
    throw new Error(`Unsupported MySQL authentication plugin: ${pluginName}`);
  }

  /**
   * Parse MySQL Initial Handshake Packet v10.
   * @param {Buffer} buf
   */
  _parseHandshakeV10(buf) {
    if (buf.length < 1) {
      throw new Error('Empty MySQL HandshakeV10 packet');
    }
    const protocolVersion = buf[0];
    if (protocolVersion !== 10) {
      throw new Error(`Unsupported MySQL handshake protocol version: ${protocolVersion}`);
    }
    const verEnd = buf.indexOf(0, 1);
    if (verEnd === -1) {
      throw new Error('Malformed MySQL HandshakeV10: missing server version NUL terminator');
    }
    const serverVersion = buf.subarray(1, verEnd).toString('utf8');
    let pos = verEnd + 1;
    if (pos + 4 + 8 + 1 + 2 > buf.length) {
      throw new Error('Truncated MySQL HandshakeV10 packet');
    }
    const connectionId = buf.readUInt32LE(pos); pos += 4;
    const authPart1 = buf.subarray(pos, pos + 8); pos += 8;
    pos += 1; // filler 0x00
    const capLow = buf.readUInt16LE(pos); pos += 2;

    let serverCaps = capLow;
    let statusFlags = 0;
    let authDataLen = 0;
    /** @type {Buffer} */
    let authPart2 = Buffer.alloc(0);
    let authPluginName = 'mysql_native_password';

    if (pos < buf.length) {
      if (pos + 1 + 2 + 2 + 1 + 10 > buf.length) {
        throw new Error('Truncated MySQL HandshakeV10 capability block');
      }
      pos += 1; // default server charset
      statusFlags = buf.readUInt16LE(pos); pos += 2;
      const capHigh = buf.readUInt16LE(pos); pos += 2;
      serverCaps = ((capHigh << 16) | capLow) >>> 0;
      authDataLen = (serverCaps & CLIENT_PLUGIN_AUTH) !== 0 ? buf[pos] : 0;
      pos += 1;
      pos += 10; // reserved 10 zero bytes

      if ((serverCaps & CLIENT_SECURE_CONNECTION) !== 0) {
        const part2Len = Math.max(13, authDataLen - 8);
        const end = Math.min(buf.length, pos + part2Len);
        let rawPart2 = buf.subarray(pos, end);
        pos = end;
        if (rawPart2.length > 0 && rawPart2[rawPart2.length - 1] === 0x00) {
          rawPart2 = rawPart2.subarray(0, rawPart2.length - 1);
        }
        authPart2 = rawPart2;
      }

      if ((serverCaps & CLIENT_PLUGIN_AUTH) !== 0 && pos < buf.length) {
        const nul = buf.indexOf(0, pos);
        authPluginName = buf.subarray(pos, nul === -1 ? buf.length : nul).toString('utf8');
      }
    }

    return {
      serverVersion,
      connectionId,
      serverCaps,
      statusFlags,
      scramble: Buffer.concat([authPart1, authPart2]),
      authPluginName,
    };
  }

  /**
   * Build `HandshakeResponse41` payload.
   * @param {Buffer} authResponse
   * @param {string} authPluginName
   * @returns {Buffer}
   */
  _buildHandshakeResponse41(authResponse, authPluginName) {
    if (this.config.user.includes('\0')) {
      throw new TypeError('MySQL username must not contain NUL (\\0) bytes');
    }
    if (this.config.database.includes('\0')) {
      throw new TypeError('MySQL database name must not contain NUL (\\0) bytes');
    }
    if (authPluginName && authPluginName.includes('\0')) {
      throw new TypeError('MySQL auth plugin name must not contain NUL (\\0) bytes');
    }

    const header = Buffer.alloc(32);
    header.writeUInt32LE(this.clientCaps, 0);
    header.writeUInt32LE(MAX_PACKET_PAYLOAD, 4);
    header[8] = this.config.charsetNumber;

    /** @type {Buffer[]} */
    const parts = [
      header,
      Buffer.from(this.config.user, 'utf8'),
      Buffer.from([0x00]),
    ];

    if ((this.clientCaps & CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA) !== 0) {
      parts.push(encodeLenencInt(authResponse.length), authResponse);
    } else if ((this.clientCaps & CLIENT_SECURE_CONNECTION) !== 0) {
      parts.push(Buffer.from([authResponse.length]), authResponse);
    } else {
      parts.push(authResponse, Buffer.from([0x00]));
    }

    if ((this.clientCaps & CLIENT_CONNECT_WITH_DB) !== 0 && this.config.database) {
      parts.push(Buffer.from(this.config.database, 'utf8'), Buffer.from([0x00]));
    }

    if ((this.clientCaps & CLIENT_PLUGIN_AUTH) !== 0 && authPluginName) {
      parts.push(Buffer.from(authPluginName, 'utf8'), Buffer.from([0x00]));
    }

    return Buffer.concat(parts);
  }

  /**
   * @param {(sock: net.Socket) => void} [onSocket]
   * @returns {Promise<net.Socket>}
   */
  _openTcpSocket(onSocket) {
    const cfg = this.config;
    return new Promise((resolve, reject) => {
      const sock = cfg.socketPath
        ? net.createConnection({ path: cfg.socketPath })
        : net.createConnection({ host: cfg.host, port: cfg.port });
      if (onSocket) onSocket(sock);
      ensureFallbackErrorListener(sock);
      let settled = false;

      const onConnect = () => {
        if (settled) return;
        settled = true;
        sock.removeListener('error', onError);
        sock.removeListener('close', onClose);
        if (!cfg.socketPath) {
          if (cfg.keepAlive) sock.setKeepAlive(true);
          sock.setNoDelay(true);
        }
        resolve(sock);
      };
      /** @param {Error} err */
      const onError = (err) => {
        if (settled) return;
        settled = true;
        sock.removeListener('connect', onConnect);
        sock.removeListener('close', onClose);
        reject(err);
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        sock.removeListener('connect', onConnect);
        sock.removeListener('error', onError);
        reject(new Error('MySQL TCP socket closed before connecting'));
      };

      sock.once('connect', onConnect);
      sock.once('error', onError);
      sock.once('close', onClose);
    });
  }

  /**
   * @param {net.Socket} rawSocket
   * @param {(tlsSock: tls.TLSSocket) => void} [onTlsSocket]
   * @returns {Promise<tls.TLSSocket>}
   */
  _upgradeTls(rawSocket, onTlsSocket) {
    const cfg = this.config;
    return new Promise((resolve, reject) => {
      let settled = false;
      const tlsSock = tls.connect({
        socket: rawSocket,
        // `host` is what Node verifies the certificate against when no `servername` is set. Without it,
        // an IP target (no SNI) was checked against 'localhost': a cert valid only for localhost was
        // accepted for any IP, and a correct IP-SAN cert was rejected.
        host: cfg.socketPath ? undefined : cfg.host,
        servername: cfg.socketPath || net.isIP(cfg.host) ? undefined : cfg.host,
        ...cfg.sslOptions,
      });
      if (onTlsSocket) onTlsSocket(tlsSock);
      ensureFallbackErrorListener(tlsSock);
      const onSecure = () => {
        if (settled) return;
        settled = true;
        tlsSock.removeListener('error', onError);
        tlsSock.removeListener('close', onClose);
        resolve(tlsSock);
      };
      /** @param {Error} err */
      const onError = (err) => {
        if (settled) return;
        settled = true;
        tlsSock.removeListener('secureConnect', onSecure);
        tlsSock.removeListener('close', onClose);
        tlsSock.destroy();
        reject(err);
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        tlsSock.removeListener('secureConnect', onSecure);
        tlsSock.removeListener('error', onError);
        reject(new Error('MySQL socket closed during TLS handshake'));
      };
      tlsSock.once('secureConnect', onSecure);
      tlsSock.once('error', onError);
      tlsSock.once('close', onClose);
    });
  }

  /** @param {net.Socket | tls.TLSSocket} sock */
  _attachListeners(sock) {
    sock.on('data', this._onDataBound);
    sock.on('error', this._onErrorBound);
    sock.on('close', this._onCloseBound);
  }

  /** @param {net.Socket | tls.TLSSocket} sock */
  _detachListeners(sock) {
    sock.removeListener('data', this._onDataBound);
    sock.removeListener('error', this._onErrorBound);
    sock.removeListener('close', this._onCloseBound);
  }

  /**
   * Parse incoming TCP bytes into MySQL packets (including multi-packet >= 16MiB reassembly).
   * @param {Buffer} chunk
   */
  _onData(chunk) {
    this._recvQueue.push(chunk);

    while (this._recvQueue.length >= 4) {
      this._recvQueue.peekInto(this._headerBuf, 4);
      const pLen = this._headerBuf[0] | (this._headerBuf[1] << 8) | (this._headerBuf[2] << 16);
      const seqId = this._headerBuf[3];
      const total = 4 + pLen;
      if (this._recvQueue.length < total) {
        break;
      }

      const rawFrame = this._recvQueue.consume(total);
      const slice = Buffer.from(rawFrame.subarray(4));

      if (this._multiParts.length > 0 && seqId !== this._multiExpectedSeq) {
        this._handleSocketFailure(
          new Error(`MySQL multi-packet sequence mismatch: expected ${this._multiExpectedSeq}, got ${seqId}`)
        );
        return;
      }

      if (pLen === MAX_PACKET_PAYLOAD) {
        if (this._multiParts.length === 0) {
          this._multiStartSeq = seqId;
        }
        this._multiExpectedSeq = (seqId + 1) & 0xff;
        this._multiBytes += pLen;
        if (this._multiBytes > MAX_ACCUMULATED_PACKET_BYTES) {
          this._handleSocketFailure(new Error('MySQL multi-packet payload exceeded maximum allowed size'));
          return;
        }
        this._multiParts.push(slice);
        continue;
      }

      let startSeqId = seqId;
      let fullPayload = slice;
      if (this._multiParts.length > 0) {
        startSeqId = this._multiStartSeq;
        this._multiBytes += pLen;
        if (this._multiBytes > MAX_ACCUMULATED_PACKET_BYTES) {
          this._handleSocketFailure(new Error('MySQL multi-packet payload exceeded maximum allowed size'));
          return;
        }
        this._multiParts.push(slice);
        fullPayload = Buffer.concat(this._multiParts);
        this._multiParts = [];
        this._multiBytes = 0;
      }

      this._enqueuePacket({ startSeqId, seqId, payload: fullPayload });
      if (this.broken || this.closed) return;
    }
  }

  /**
   * @param {{ startSeqId: number, seqId: number, payload: Buffer }} packet
   */
  _enqueuePacket(packet) {
    if (this._packetWaiters.length > 0) {
      const waiter = /** @type {NonNullable<typeof this._packetWaiters[0]>} */ (this._packetWaiters.shift());
      waiter.resolve(packet);
      return;
    }
    if (
      this._readyPacketCount >= MAX_READY_PACKETS ||
      this._readyPacketBytes + packet.payload.length > MAX_ACCUMULATED_PACKET_BYTES
    ) {
      this._handleSocketFailure(new Error('MySQL unread packet queue exceeded maximum allowed size'));
      return;
    }
    this._readyPackets.push(packet);
    this._readyPacketBytes += packet.payload.length;
  }

  /**
   * Read the next raw logical packet from the stream without sequence checking.
   * @returns {Promise<{ startSeqId: number, seqId: number, payload: Buffer }>}
   */
  _readRawPacket() {
    if (this._readyPacketCount > 0) {
      const pkt = this._readyPackets[this._readyPacketsHead];
      this._readyPackets[this._readyPacketsHead] = /** @type {any} */ (undefined);
      this._readyPacketsHead++;
      this._readyPacketBytes -= pkt.payload.length;
      if (this._readyPacketsHead >= this._readyPackets.length) {
        this._readyPackets = [];
        this._readyPacketsHead = 0;
      } else if (this._readyPacketsHead > 64 && this._readyPacketsHead * 2 >= this._readyPackets.length) {
        this._readyPackets = this._readyPackets.slice(this._readyPacketsHead);
        this._readyPacketsHead = 0;
      }
      return Promise.resolve(pkt);
    }
    if (this.broken || this.closed) {
      return Promise.reject(new Error('MySQL connection is closed'));
    }
    return new Promise((resolve, reject) => {
      this._packetWaiters.push({ resolve, reject });
    });
  }

  /**
   * Read the next complete logical MySQL packet from the stream, validating its sequence ID (mod 256).
   * @param {number} [expectedSeq]
   * @returns {Promise<{ startSeqId: number, seqId: number, payload: Buffer }>}
   */
  async _readPacket(expectedSeq) {
    const pkt = await this._readRawPacket();
    if (expectedSeq !== undefined) {
      const exp = expectedSeq & 0xff;
      if (pkt.startSeqId !== exp) {
        const err = new Error(`MySQL packet sequence mismatch: expected ${exp}, got ${pkt.startSeqId}`);
        this._handleSocketFailure(err);
        throw err;
      }
    }
    return pkt;
  }

  /**
   * Write a framed MySQL packet starting at `seqId`, returning the next sequence ID.
   * @param {Buffer} payload
   * @param {number} seqId
   * @returns {number}
   */
  _writePacket(payload, seqId) {
    if (!this.socket || this.broken || this.closed) {
      throw new Error('MySQL connection is closed');
    }
    const { frames, nextSeqId } = framePackets(payload, seqId);
    this.socket.write(frames);
    return nextSeqId;
  }

  /**
   * @param {Error} err
   */
  _handleSocketFailure(err) {
    if (this.broken) return;
    this.broken = true;
    this.socket?.destroy();
    this._failPacketWaiters(err);
    this.emit('broken', err);
  }

  /**
   * @param {Error} err
   */
  _failPacketWaiters(err) {
    while (this._packetWaiters.length > 0) {
      const w = this._packetWaiters.shift();
      w?.reject(err);
    }
  }

  /**
   * Run a command exclusively on this wire connection.
   * Registers abort listener immediately so queued commands reject promptly on abort.
   * @template T
   * @param {() => Promise<T>} fn
   * @param {AbortSignal} [signal]
   * @returns {Promise<T>}
   */
  _runExclusive(fn, signal) {
    if (this.broken || this.closed) {
      return Promise.reject(new Error('MySQL connection is closed'));
    }
    if (signal?.aborted) {
      return Promise.reject(toAbortError(signal));
    }

    this._pendingCommands++;
    let pendingActive = true;
    const releasePending = () => {
      if (pendingActive) {
        pendingActive = false;
        this._pendingCommands--;
      }
    };

    let started = false;
    let queuedAborted = false;

    return new Promise((resolve, reject) => {
      /** @type {(() => void) | null} */
      let cleanupQueuedAbort = null;
      if (signal) {
        const onQueuedAbort = () => {
          if (started) return;
          queuedAborted = true;
          releasePending();
          reject(toAbortError(signal));
        };
        signal.addEventListener('abort', onQueuedAbort, { once: true });
        cleanupQueuedAbort = () => signal.removeEventListener('abort', onQueuedAbort);
      }

      const exec = async () => {
        started = true;
        if (cleanupQueuedAbort) {
          cleanupQueuedAbort();
          cleanupQueuedAbort = null;
        }
        if (queuedAborted) {
          return /** @type {any} */ (undefined);
        }
        if (this.broken || this.closed) {
          throw new Error('MySQL connection is closed');
        }
        if (signal?.aborted) {
          throw toAbortError(signal);
        }

        if (!signal) {
          return await fn();
        }

        let aborted = false;
        /** @type {() => void} */
        let onAbort = () => {};
        const abortPromise = new Promise((_, rej) => {
          onAbort = () => {
            aborted = true;
            // Evict aborted socket so unread response packets cannot desync subsequent callers
            const err = toAbortError(signal);
            this._handleSocketFailure(err);
            rej(err);
          };
          signal.addEventListener('abort', onAbort, { once: true });
        });

        try {
          return await Promise.race([fn(), abortPromise]);
        } finally {
          signal.removeEventListener('abort', onAbort);
          if (aborted) {
            this.broken = true;
          }
        }
      };

      const resultPromise = this._commandTail.then(exec, exec);
      this._commandTail = resultPromise.then(
        () => undefined,
        () => undefined
      );
      resultPromise.then(
        (val) => {
          releasePending();
          if (!queuedAborted) resolve(val);
        },
        (err) => {
          releasePending();
          if (!queuedAborted) reject(err);
        }
      );
    });
  }

  /**
   * Execute a SQL query using Binary Prepared Statement Protocol when `params.length > 0`,
   * or Text Protocol (`COM_QUERY`) when `params` is empty.
   * @param {string} sql
   * @param {any[]} [params]
   * @param {QueryOptions} [opts]
   * @returns {Promise<QueryResult>}
   */
  query(sql, params = [], opts) {
    const paramList = Array.isArray(params) ? params : [];
    const usePrepared = paramList.length > 0 || opts?.prepared === true;
    return this._runExclusive(
      () => (usePrepared ? this._executePrepared(sql, paramList) : this._executeTextQuery(sql)),
      opts?.signal
    );
  }

  /**
   * Read one logical result set (OK_Packet, ERR_Packet, or ColumnDefs + Rows + Terminator)
   * and validate sequence numbers throughout.
   * @param {number} expectedSeq
   * @param {boolean} isBinary
   * @returns {Promise<{ result: QueryResult, nextSeq: number }>}
   */
  async _readSingleResult(expectedSeq, isBinary) {
    let seq = expectedSeq & 0xff;
    const first = await this._readPacket(seq);
    seq = (first.seqId + 1) & 0xff;
    if (first.payload.length === 0) {
      throw new Error('Empty MySQL response packet');
    }
    const head = first.payload[0];
    if (head === 0xff) {
      this.statusFlags &= ~SERVER_MORE_RESULTS_EXISTS;
      const err = parseErrPacket(first.payload);
      /** @type {any} */ (err)._mysqlServerError = true;
      throw err;
    }
    if (head === 0xfb) {
      throw new Error('MySQL LOCAL INFILE requests are not permitted');
    }
    if (head === 0x00) {
      const ok = parseOkPacket(first.payload);
      this.statusFlags = ok.statusFlags;
      return {
        result: { rows: [], rowCount: ok.affectedRows, insertId: ok.insertId },
        nextSeq: seq,
      };
    }

    // Text or Binary result set
    const colCountVal = readLenencInt(first.payload, 0).value;
    const colCount = Number(colCountVal);
    if (!Number.isInteger(colCount) || colCount < 1 || colCount > MAX_RESULT_COLUMNS) {
      throw new Error(`Invalid MySQL result set column count: ${colCountVal}`);
    }
    /** @type {MysqlFieldInfo[]} */
    const fields = [];
    for (let i = 0; i < colCount; i++) {
      const colPkt = await this._readPacket(seq);
      seq = (colPkt.seqId + 1) & 0xff;
      fields.push(parseColumnDefinition(colPkt.payload));
    }

    if (!this.deprecateEof) {
      const eof = await this._readPacket(seq);
      seq = (eof.seqId + 1) & 0xff;
      if (eof.payload.length === 0) {
        throw new Error('Empty MySQL EOF packet after column definitions');
      }
      if (eof.payload[0] === 0xff) {
        this.statusFlags &= ~SERVER_MORE_RESULTS_EXISTS;
        const err = parseErrPacket(eof.payload);
        /** @type {any} */ (err)._mysqlServerError = true;
        throw err;
      }
      if (eof.payload[0] !== 0xfe) {
        throw new Error(`Expected MySQL EOF packet (0xfe), got 0x${eof.payload[0].toString(16)}`);
      }
      if (eof.payload.length >= 5) {
        this.statusFlags = eof.payload.readUInt16LE(3);
      }
    }

    /** @type {Record<string, any>[]} */
    const rows = [];
    while (true) {
      const rowPkt = await this._readPacket(seq);
      seq = (rowPkt.seqId + 1) & 0xff;
      if (rowPkt.payload.length === 0) {
        throw new Error('Empty MySQL row packet');
      }
      if (rowPkt.payload[0] === 0xff) {
        this.statusFlags &= ~SERVER_MORE_RESULTS_EXISTS;
        const err = parseErrPacket(rowPkt.payload);
        /** @type {any} */ (err)._mysqlServerError = true;
        throw err;
      }
      if (isResultSetTerminator(rowPkt.payload, this.deprecateEof)) {
        if (this.deprecateEof) {
          this.statusFlags = parseOkPacket(rowPkt.payload).statusFlags;
        } else if (rowPkt.payload.length >= 5) {
          this.statusFlags = rowPkt.payload.readUInt16LE(3);
        }
        break;
      }
      rows.push(isBinary ? parseBinaryRow(rowPkt.payload, fields) : parseTextRow(rowPkt.payload, fields));
    }

    return {
      result: { rows, rowCount: rows.length, fields },
      nextSeq: seq,
    };
  }

  /**
   * Read the initial result and drain any trailing multi-result sets / OK_Packets
   * indicated by `SERVER_MORE_RESULTS_EXISTS` (`0x0008`).
   * @param {number} initialExpectedSeq
   * @param {boolean} isBinary
   * @returns {Promise<QueryResult>}
   */
  async _readAllResults(initialExpectedSeq, isBinary) {
    const first = await this._readSingleResult(initialExpectedSeq, isBinary);
    let seq = first.nextSeq;
    let count = 1;
    while ((this.statusFlags & SERVER_MORE_RESULTS_EXISTS) !== 0) {
      if (count >= MAX_RESULT_SETS) {
        throw new Error(`MySQL multi-result set count exceeded limit (${MAX_RESULT_SETS})`);
      }
      const next = await this._readSingleResult(seq, isBinary);
      seq = next.nextSeq;
      count++;
    }
    return first.result;
  }

  /**
   * Execute `COM_QUERY` (text protocol) for parameterless statements.
   * @param {string} sql
   * @returns {Promise<QueryResult>}
   */
  async _executeTextQuery(sql) {
    const sqlBuf = Buffer.from(sql, 'utf8');
    const payload = Buffer.allocUnsafe(1 + sqlBuf.length);
    payload[0] = COM_QUERY;
    sqlBuf.copy(payload, 1);
    const expectedSeq = this._writePacket(payload, 0);

    try {
      return await this._readAllResults(expectedSeq, false);
    } catch (err) {
      if (!/** @type {any} */ (err)?._mysqlServerError) {
        this._handleSocketFailure(err instanceof Error ? err : new Error(String(err)));
      }
      throw err;
    }
  }

  /**
   * Execute Binary Prepared Statement Protocol (`COM_STMT_PREPARE` -> `COM_STMT_EXECUTE` -> `COM_STMT_CLOSE`).
   * @param {string} sql
   * @param {any[]} params
   * @returns {Promise<QueryResult>}
   */
  async _executePrepared(sql, params) {
    // 1. COM_STMT_PREPARE
    const sqlBuf = Buffer.from(sql, 'utf8');
    const prepPayload = Buffer.allocUnsafe(1 + sqlBuf.length);
    prepPayload[0] = COM_STMT_PREPARE;
    sqlBuf.copy(prepPayload, 1);
    let prepSeq = this._writePacket(prepPayload, 0);

    let statementId = 0;
    let numParams = 0;
    let prepProtocolError = false;
    try {
      const prepOk = await this._readPacket(prepSeq);
      prepSeq = (prepOk.seqId + 1) & 0xff;
      if (prepOk.payload.length === 0) {
        throw new Error('Empty COM_STMT_PREPARE_OK response');
      }
      if (prepOk.payload[0] === 0xff) {
        prepProtocolError = true;
        throw parseErrPacket(prepOk.payload);
      }
      if (prepOk.payload[0] !== 0x00 || prepOk.payload.length < 12) {
        throw new Error('Malformed COM_STMT_PREPARE_OK response');
      }

      statementId = prepOk.payload.readUInt32LE(1);
      const numColumns = prepOk.payload.readUInt16LE(5);
      numParams = prepOk.payload.readUInt16LE(7);

      // Drain parameter definition packets
      if (numParams > 0) {
        for (let i = 0; i < numParams; i++) {
          const p = await this._readPacket(prepSeq);
          prepSeq = (p.seqId + 1) & 0xff;
        }
        if (!this.deprecateEof) {
          const eof = await this._readPacket(prepSeq); // intermediate EOF
          prepSeq = (eof.seqId + 1) & 0xff;
          if (eof.payload.length === 0) {
            throw new Error('Empty MySQL EOF packet after prepared statement parameter definitions');
          }
          if (eof.payload[0] === 0xff) {
            throw parseErrPacket(eof.payload);
          }
          if (eof.payload[0] !== 0xfe) {
            throw new Error(
              `Expected MySQL EOF packet (0xfe) after parameter definitions, got 0x${eof.payload[0].toString(16)}`
            );
          }
        }
      }

      // Drain column definition packets
      if (numColumns > 0) {
        for (let i = 0; i < numColumns; i++) {
          const c = await this._readPacket(prepSeq);
          prepSeq = (c.seqId + 1) & 0xff;
        }
        if (!this.deprecateEof) {
          const eof = await this._readPacket(prepSeq); // intermediate EOF
          prepSeq = (eof.seqId + 1) & 0xff;
          if (eof.payload.length === 0) {
            throw new Error('Empty MySQL EOF packet after prepared statement column definitions');
          }
          if (eof.payload[0] === 0xff) {
            throw parseErrPacket(eof.payload);
          }
          if (eof.payload[0] !== 0xfe) {
            throw new Error(
              `Expected MySQL EOF packet (0xfe) after column definitions, got 0x${eof.payload[0].toString(16)}`
            );
          }
        }
      }
    } catch (err) {
      if (!prepProtocolError) {
        this._handleSocketFailure(err instanceof Error ? err : new Error(String(err)));
      }
      throw err;
    }

    try {
      if (params.length !== numParams) {
        throw new Error(`Prepared statement expects ${numParams} parameter(s), received ${params.length}`);
      }

      // 2. Build COM_STMT_EXECUTE packet BEFORE writing so encode errors do not desync the stream
      const header = Buffer.allocUnsafe(10);
      header[0] = COM_STMT_EXECUTE;
      header.writeUInt32LE(statementId, 1);
      header[5] = 0x00; // CURSOR_TYPE_NO_CURSOR
      header.writeUInt32LE(1, 6); // iteration_count = 1

      /** @type {Buffer[]} */
      const execParts = [header];

      if (params.length > 0) {
        const encoded = params.map(encodeBinaryParam);
        const nullBitmapLen = Math.floor((encoded.length + 7) / 8);
        const nullBitmap = Buffer.alloc(nullBitmapLen);
        const typesBuf = Buffer.allocUnsafe(encoded.length * 2);
        /** @type {Buffer[]} */
        const valueBufs = [];

        for (let i = 0; i < encoded.length; i++) {
          const p = encoded[i];
          if (p.isNull) {
            nullBitmap[Math.floor(i / 8)] |= 1 << (i % 8);
          }
          typesBuf[i * 2] = p.typeByte;
          typesBuf[i * 2 + 1] = p.unsignedFlag;
          if (!p.isNull && p.bytes) {
            valueBufs.push(p.bytes);
          }
        }

        execParts.push(nullBitmap, Buffer.from([0x01]), typesBuf, ...valueBufs);
      }

      const execPacket = Buffer.concat(execParts);
      const execExpectedSeq = this._writePacket(execPacket, 0);

      try {
        return await this._readAllResults(execExpectedSeq, true);
      } catch (err) {
        if (!/** @type {any} */ (err)?._mysqlServerError) {
          this._handleSocketFailure(err instanceof Error ? err : new Error(String(err)));
        }
        throw err;
      }
    } finally {
      // 3. Always release server-side prepared statement via COM_STMT_CLOSE (no response packet)
      if (!this.broken && !this.closed && this.socket) {
        try {
          const closeBuf = Buffer.allocUnsafe(5);
          closeBuf[0] = COM_STMT_CLOSE;
          closeBuf.writeUInt32LE(statementId, 1);
          this._writePacket(closeBuf, 0);
        } catch {
          // Ignore close write failure if socket already tore down
        }
      }
    }
  }

  /**
   * Send `COM_PING` (`0x0e`) and verify `OK_Packet`.
   * @returns {Promise<boolean>}
   */
  ping() {
    return this._runExclusive(async () => {
      const expectedSeq = this._writePacket(Buffer.from([COM_PING]), 0);
      try {
        const pkt = await this._readPacket(expectedSeq);
        if (pkt.payload.length === 0) {
          throw new Error('Empty MySQL COM_PING response packet');
        }
        if (pkt.payload[0] === 0x00) {
          const ok = parseOkPacket(pkt.payload);
          this.statusFlags = ok.statusFlags;
          return true;
        }
        if (pkt.payload[0] === 0xff) {
          throw parseErrPacket(pkt.payload);
        }
        return false;
      } catch (err) {
        this._handleSocketFailure(err instanceof Error ? err : new Error(String(err)));
        throw err;
      }
    });
  }

  /**
   * Gracefully send `COM_QUIT` (`0x01`) and close socket.
   * @returns {Promise<void>}
   */
  async quit() {
    if (this.closed && !this.socket && this._connectingSockets.size === 0) return;
    this.closed = true;
    this.broken = true;
    this._failPacketWaiters(new Error('MySQL connection closed'));
    for (const s of this._connectingSockets) {
      if (!s.destroyed) s.destroy();
    }
    this._connectingSockets.clear();
    const sock = this.socket;
    this.socket = null;
    if (sock && !sock.destroyed) {
      try {
        const { frames } = framePackets(Buffer.from([COM_QUIT]), 0);
        await new Promise((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(t);
            resolve(undefined);
          };
          const t = setTimeout(() => {
            sock.destroy();
            finish();
          }, 250);
          if (typeof t.unref === 'function') t.unref();
          sock.once('close', finish);
          sock.end(frames);
        });
      } catch {
        sock.destroy();
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Pooled Connection Wrapper (`MysqlConnection`)
// ---------------------------------------------------------------------------

/**
 * Pooled MySQL connection implementing `DriverConnection` + `[Symbol.asyncDispose]()`.
 */
export class MysqlConnection {
  /**
   * @param {MysqlDriver} driver
   * @param {MysqlWireClient} client
   */
  constructor(driver, client) {
    this._driver = driver;
    this._client = client;
    this._released = false;
  }

  /**
   * Whether the server currently reports an active transaction.
   * @returns {boolean}
   */
  get inTransaction() {
    return this._client.inTransaction;
  }

  _assertActive() {
    if (this._released) {
      throw new Error('Cannot use a MySQL connection after it has been released');
    }
  }

  /**
   * Execute a query returning `{ rows, rowCount, insertId, fields }`.
   * @param {string} sql
   * @param {any[]} [params]
   * @param {QueryOptions} [opts]
   * @returns {Promise<QueryResult>}
   */
  query(sql, params = [], opts) {
    this._assertActive();
    return this._client.query(sql, params, opts);
  }

  /**
   * Execute a statement returning `{ rowCount, insertId }`.
   * @param {string} sql
   * @param {any[]} [params]
   * @param {QueryOptions} [opts]
   * @returns {Promise<{ rowCount: number, insertId?: number | bigint }>}
   */
  async execute(sql, params = [], opts) {
    const res = await this.query(sql, params, opts);
    return { rowCount: res.rowCount, insertId: res.insertId };
  }

  /**
   * Start a MySQL transaction (`START TRANSACTION`).
   * @param {{ isolationLevel?: string }} [opts]
   * @returns {Promise<void>}
   */
  async begin(opts) {
    this._assertActive();
    const { level, readOnly } = normalizeTransactionOptions(opts);
    const modes = [level ? `ISOLATION LEVEL ${level}` : '', readOnly ? 'READ ONLY' : ''].filter(Boolean);
    if (modes.length) await this._client.query(`SET TRANSACTION ${modes.join(', ')}`);
    await this._client.query('START TRANSACTION');
  }

  /**
   * Commit the active transaction (`COMMIT`).
   * @returns {Promise<void>}
   */
  async commit() {
    this._assertActive();
    await this._client.query('COMMIT');
  }

  /**
   * Roll back the active transaction (`ROLLBACK`).
   * @returns {Promise<void>}
   */
  async rollback() {
    this._assertActive();
    await this._client.query('ROLLBACK');
  }

  /**
   * Create a named savepoint.
   * @param {string} name
   * @returns {Promise<void>}
   */
  async savepoint(name) {
    this._assertActive();
    await this._client.query(`SAVEPOINT ${this._driver.dialect.quoteIdent(name)}`);
  }

  /**
   * Release a named savepoint.
   * @param {string} name
   * @returns {Promise<void>}
   */
  async releaseSavepoint(name) {
    this._assertActive();
    await this._client.query(`RELEASE SAVEPOINT ${this._driver.dialect.quoteIdent(name)}`);
  }

  /**
   * Roll back to a named savepoint.
   * @param {string} name
   * @returns {Promise<void>}
   */
  async rollbackToSavepoint(name) {
    this._assertActive();
    await this._client.query(`ROLLBACK TO SAVEPOINT ${this._driver.dialect.quoteIdent(name)}`);
  }

  /**
   * Send `COM_PING` directly on this connection.
   * @returns {Promise<boolean>}
   */
  ping() {
    this._assertActive();
    return this._client.ping();
  }

  /**
   * Release this connection back to the pool (`await using`).
   * @returns {Promise<void>}
   */
  async [Symbol.asyncDispose]() {
    if (!this._released) {
      await this._driver.releaseConnection(this);
    }
  }
}

// ---------------------------------------------------------------------------
// Pooled `MysqlDriver` implementing `DatabaseDriver`
// ---------------------------------------------------------------------------

/**
 * Zero-dependency MySQL 4.1+/8.x wire-protocol database driver with connection pooling.
 */
export class MysqlDriver {
  /**
   * @param {string | Record<string, any>} [options]
   */
  constructor(options = {}) {
    this.config = normalizeConfig(options);
    this.dialect = new MysqlDialect();
    this._closed = false;
    this._connected = false;
    /** @type {Promise<void> | null} */
    this._connectPromise = null;
    /** @type {Promise<void> | null} */
    this._closePromise = null;

    /** @type {Set<MysqlWireClient>} */
    this._allClients = new Set();
    /** @type {Set<MysqlWireClient>} */
    this._pendingClients = new Set();
    /** @type {Set<Promise<void>>} */
    this._closingPromises = new Set();
    /** @type {Array<{ client: MysqlWireClient, timer: ReturnType<typeof setTimeout> | null }>} */
    this._idle = [];
    /** @type {Array<{ resolve: (c: MysqlConnection) => void, reject: (e: Error) => void, timer: ReturnType<typeof setTimeout>, cleanupSignal?: () => void, settled: boolean }>} */
    this._waiters = [];
    /** @type {Set<{ resolve: (c: MysqlConnection) => void, reject: (e: Error) => void, timer: ReturnType<typeof setTimeout>, cleanupSignal?: () => void, settled: boolean }>} */
    this._pendingWaiters = new Set();
    this._creating = 0;
  }

  /**
   * Whether the driver pool is currently connected and not closed.
   * @returns {boolean}
   */
  get isConnected() {
    return !this._closed && (this._connected || this._allClients.size > 0);
  }

  /**
   * Pool statistics for diagnostics and testing.
   * @returns {{ total: number, idle: number, active: number, waiting: number }}
   */
  get poolStats() {
    const total = this._allClients.size;
    const idle = this._idle.length;
    return {
      total,
      idle,
      active: total - idle,
      waiting: this._waiters.length,
    };
  }

  /**
   * Initialize connection pool and verify server connectivity/auth.
   * @returns {Promise<void>}
   */
  async connect() {
    if (this._closed) {
      throw new Error('MysqlDriver has been closed');
    }
    if (this._connectPromise) {
      return this._connectPromise;
    }
    this._connectPromise = (async () => {
      try {
        const target = Math.max(1, this.config.min);
        const needed = Math.max(0, target - (this._allClients.size + this._creating));
        const creations = [];
        for (let i = 0; i < needed; i++) {
          creations.push(this._createAndPoolIdle());
        }
        const results = await Promise.allSettled(creations);
        const firstFailure = results.find((r) => r.status === 'rejected');
        if (firstFailure) {
          if (!this._connected) {
            for (const entry of this._idle) {
              if (entry.timer) clearTimeout(entry.timer);
            }
            this._idle = [];
            for (const client of Array.from(this._allClients)) {
              this._allClients.delete(client);
              this._quitTracked(client);
            }
            await Promise.allSettled(Array.from(this._closingPromises));
          }
          throw firstFailure.reason;
        }
        if (this._closed) {
          throw new Error('MysqlDriver has been closed');
        }
        this._connected = true;
      } finally {
        this._connectPromise = null;
      }
    })();
    return this._connectPromise;
  }

  async _createAndPoolIdle() {
    const client = await this._createWireClient();
    if (this._closed) {
      this._evictClient(client);
      return;
    }
    this._returnIdleClient(client);
  }

  /**
   * @returns {Promise<MysqlWireClient>}
   */
  async _createWireClient() {
    if (this._closed) {
      throw new Error('MysqlDriver has been closed');
    }
    this._creating++;
    const client = new MysqlWireClient(this.config);
    this._pendingClients.add(client);
    try {
      await client.connect();
      if (this._closed) {
        this._quitTracked(client);
        throw new Error('MysqlDriver has been closed');
      }
      this._allClients.add(client);
      client.on('broken', () => {
        this._evictClient(client);
      });
      return client;
    } finally {
      this._pendingClients.delete(client);
      this._creating--;
    }
  }

  /**
   * Check whether a wire client is healthy, non-transactional, has no pending commands, and no unread bytes/packets.
   * @param {MysqlWireClient} client
   * @returns {boolean}
   */
  _isClientHealthyIdle(client) {
    return (
      !client.broken &&
      !client.closed &&
      !client.inTransaction &&
      client._pendingCommands === 0 &&
      !client._hasUnreadData
    );
  }

  /**
   * Track an async client quit promise so `close()` awaits full teardown.
   * @param {MysqlWireClient} client
   */
  _quitTracked(client) {
    const p = client.quit().catch(() => {});
    this._closingPromises.add(p);
    p.finally(() => this._closingPromises.delete(p));
  }

  /**
   * Pop a healthy idle client (LIFO), evicting any broken, dirty, busy, or desynchronized clients.
   * @returns {MysqlWireClient | null}
   */
  _popHealthyIdleClient() {
    while (this._idle.length > 0) {
      const entry = /** @type {NonNullable<typeof this._idle[0]>} */ (this._idle.pop());
      if (entry.timer) clearTimeout(entry.timer);
      if (!this._isClientHealthyIdle(entry.client)) {
        this._allClients.delete(entry.client);
        this._quitTracked(entry.client);
        continue;
      }
      return entry.client;
    }
    return null;
  }

  /**
   * Evict a broken/expired connection from the pool.
   * @param {MysqlWireClient} client
   */
  _evictClient(client) {
    const idx = this._idle.findIndex((entry) => entry.client === client);
    if (idx !== -1) {
      const [entry] = this._idle.splice(idx, 1);
      if (entry.timer) clearTimeout(entry.timer);
    }
    this._allClients.delete(client);
    this._quitTracked(client);
    if (!this._closed) {
      this._fulfillWaiters();
    }
  }

  /**
   * Return a healthy wire client to the idle pool or hand it to a queued waiter.
   * @param {MysqlWireClient} client
   */
  _returnIdleClient(client) {
    if (this._closed || !this._isClientHealthyIdle(client)) {
      this._evictClient(client);
      return;
    }

    while (this._waiters.length > 0) {
      const waiter = /** @type {NonNullable<typeof this._waiters[0]>} */ (this._waiters.shift());
      if (waiter.settled) continue;
      waiter.settled = true;
      clearTimeout(waiter.timer);
      waiter.cleanupSignal?.();
      waiter.resolve(new MysqlConnection(this, client));
      return;
    }

    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;
    if (this.config.idleTimeoutMs > 0) {
      timer = setTimeout(() => {
        if (this._allClients.size > this.config.min) {
          this._evictClient(client);
        }
      }, this.config.idleTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }

    this._idle.push({ client, timer });
  }

  _fulfillWaiters() {
    while (this._waiters.length > 0 && !this._closed) {
      const idleClient = this._popHealthyIdleClient();
      if (idleClient) {
        const waiter = /** @type {NonNullable<typeof this._waiters[0]>} */ (this._waiters.shift());
        if (waiter.settled) {
          this._returnIdleClient(idleClient);
          continue;
        }
        waiter.settled = true;
        clearTimeout(waiter.timer);
        waiter.cleanupSignal?.();
        waiter.resolve(new MysqlConnection(this, idleClient));
        continue;
      }

      if (this._allClients.size + this._creating < this.config.max) {
        const waiter = /** @type {NonNullable<typeof this._waiters[0]>} */ (this._waiters.shift());
        if (waiter.settled) continue;
        this._pendingWaiters.add(waiter);
        this._createWireClient().then(
          (client) => {
            this._pendingWaiters.delete(waiter);
            if (waiter.settled) {
              this._returnIdleClient(client);
              return;
            }
            waiter.settled = true;
            clearTimeout(waiter.timer);
            waiter.cleanupSignal?.();
            if (this._closed) {
              this._evictClient(client);
              waiter.reject(new Error('MysqlDriver has been closed'));
            } else {
              waiter.resolve(new MysqlConnection(this, client));
            }
          },
          (err) => {
            this._pendingWaiters.delete(waiter);
            if (!waiter.settled) {
              waiter.settled = true;
              clearTimeout(waiter.timer);
              waiter.cleanupSignal?.();
              waiter.reject(err);
            }
            if (!this._closed) this._fulfillWaiters();
          }
        );
        continue;
      }
      break;
    }
  }

  /**
   * Borrow a `MysqlConnection` from the pool.
   * @param {{ signal?: AbortSignal, acquireTimeoutMs?: number }} [opts]
   * @returns {Promise<MysqlConnection>}
   */
  async acquireConnection(opts) {
    if (this._closed) {
      throw new Error('MysqlDriver has been closed');
    }
    const signal = opts?.signal;
    if (signal?.aborted) {
      throw toAbortError(signal);
    }
    const acquireTimeoutMs =
      opts?.acquireTimeoutMs !== undefined
        ? requireFiniteNumber('acquireTimeoutMs', opts.acquireTimeoutMs, 1)
        : this.config.acquireTimeoutMs;

    const idleClient = this._popHealthyIdleClient();
    if (idleClient) {
      return new MysqlConnection(this, idleClient);
    }

    if (this._allClients.size + this._creating < this.config.max) {
      const createPromise = this._createWireClient();
      let client;
      if (signal) {
        /** @type {() => void} */
        let onAbort = () => {};
        const abortPromise = new Promise((_, reject) => {
          onAbort = () => reject(toAbortError(signal));
          signal.addEventListener('abort', onAbort, { once: true });
        });
        try {
          client = await Promise.race([createPromise, abortPromise]);
        } catch (err) {
          createPromise.then(
            (c) => this._returnIdleClient(c),
            () => {
              if (!this._closed) this._fulfillWaiters();
            }
          );
          if (!this._closed) this._fulfillWaiters();
          throw err;
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      } else {
        try {
          client = await createPromise;
        } catch (err) {
          if (!this._closed) this._fulfillWaiters();
          throw err;
        }
      }
      if (this._closed) {
        this._evictClient(client);
        throw new Error('MysqlDriver has been closed');
      }
      return new MysqlConnection(this, client);
    }

    return new Promise((resolve, reject) => {
      /** @type {{ resolve: (c: MysqlConnection) => void, reject: (e: Error) => void, timer: ReturnType<typeof setTimeout>, cleanupSignal?: () => void, settled: boolean }} */
      const waiter = {
        resolve,
        reject,
        settled: false,
        timer: setTimeout(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          waiter.cleanupSignal?.();
          this._pendingWaiters.delete(waiter);
          const idx = this._waiters.indexOf(waiter);
          if (idx !== -1) this._waiters.splice(idx, 1);
          reject(new Error(`MySQL pool acquire timed out after ${acquireTimeoutMs}ms`));
        }, acquireTimeoutMs),
      };
      if (typeof waiter.timer.unref === 'function') waiter.timer.unref();

      if (signal) {
        const onAbort = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          clearTimeout(waiter.timer);
          this._pendingWaiters.delete(waiter);
          const idx = this._waiters.indexOf(waiter);
          if (idx !== -1) this._waiters.splice(idx, 1);
          reject(toAbortError(signal));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanupSignal = () => signal.removeEventListener('abort', onAbort);
      }

      this._waiters.push(waiter);
    });
  }

  /**
   * Release a borrowed `MysqlConnection` back to the pool.
   * Rolls back uncommitted open transactions or evicts broken, busy, or desynchronized sockets.
   * @param {MysqlConnection} conn
   * @returns {Promise<void>}
   */
  async releaseConnection(conn) {
    if (!conn || conn._released) return;
    conn._released = true;
    const client = conn._client;
    if (
      this._closed ||
      client.broken ||
      client.closed ||
      client._pendingCommands > 0 ||
      client._hasUnreadData
    ) {
      this._evictClient(client);
      return;
    }
    if (client.inTransaction) {
      try {
        await client.query('ROLLBACK');
      } catch {
        this._evictClient(client);
        return;
      }
      if (!this._isClientHealthyIdle(client)) {
        this._evictClient(client);
        return;
      }
    }
    this._returnIdleClient(client);
  }

  /**
   * Execute a SQL query on a pooled connection.
   * @param {string} sql
   * @param {any[]} [params]
   * @param {QueryOptions} [opts]
   * @returns {Promise<QueryResult>}
   */
  async query(sql, params = [], opts) {
    if (opts?.signal?.aborted) {
      throw toAbortError(opts.signal);
    }
    const conn = await this.acquireConnection(opts);
    try {
      return await conn.query(sql, params, opts);
    } finally {
      await this.releaseConnection(conn);
    }
  }

  /**
   * Execute a SQL statement returning `{ rowCount, insertId }`.
   * @param {string} sql
   * @param {any[]} [params]
   * @param {QueryOptions} [opts]
   * @returns {Promise<{ rowCount: number, insertId?: number | bigint }>}
   */
  async execute(sql, params = [], opts) {
    const res = await this.query(sql, params, opts);
    return { rowCount: res.rowCount, insertId: res.insertId };
  }

  /**
   * Health-check connectivity using native MySQL `COM_PING` (`0x0e`).
   * @returns {Promise<boolean>}
   */
  async ping() {
    if (this._closed) return false;
    let conn = null;
    try {
      conn = await this.acquireConnection();
      return await conn.ping();
    } catch {
      return false;
    } finally {
      if (conn) await this.releaseConnection(conn);
    }
  }

  /**
   * Gracefully send `COM_QUIT` on all pooled and in-flight connections and reject all queued/shifted waiters.
   * @returns {Promise<void>}
   */
  async close() {
    if (this._closePromise) return this._closePromise;
    this._closePromise = (async () => {
      this._closed = true;
      this._connected = false;
      const closeErr = new Error('MysqlDriver closed');

      while (this._waiters.length > 0) {
        const w = this._waiters.shift();
        if (w && !w.settled) {
          w.settled = true;
          clearTimeout(w.timer);
          w.cleanupSignal?.();
          w.reject(closeErr);
        }
      }

      for (const w of Array.from(this._pendingWaiters)) {
        this._pendingWaiters.delete(w);
        if (!w.settled) {
          w.settled = true;
          clearTimeout(w.timer);
          w.cleanupSignal?.();
          w.reject(closeErr);
        }
      }

      for (const entry of this._idle) {
        if (entry.timer) clearTimeout(entry.timer);
      }
      this._idle = [];

      const clients = new Set([...this._allClients, ...this._pendingClients]);
      this._allClients.clear();
      const teardowns = Array.from(clients, (c) => c.quit().catch(() => {}));
      await Promise.allSettled([...teardowns, ...this._closingPromises]);
    })();
    return this._closePromise;
  }

  /**
   * Explicit async resource disposal (`await using`).
   * @returns {Promise<void>}
   */
  async [Symbol.asyncDispose]() {
    await this.close();
  }
}

/**
 * Create a new `MysqlDriver` instance.
 * @param {string | Record<string, any>} [options]
 * @returns {MysqlDriver}
 */
export function createMysqlDriver(options = {}) {
  return new MysqlDriver(options);
}
