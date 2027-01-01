// @ts-check
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import { types } from 'node:util';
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
const MYSQL_TYPE_NEWDATE = 0x0e;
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
const MYSQL_TYPE_GEOMETRY = 0xff;

const FIELD_FLAG_UNSIGNED = 0x0020;
const CHARSET_BINARY = 63;
const MAX_PACKET_PAYLOAD = 0xffffff; // 16,777,215 bytes
const MAX_ACCUMULATED_PACKET_BYTES = 256 * 1024 * 1024; // 256 MiB DoS bound
const MAX_READY_PACKETS = 65_536;
const MAX_RESULT_SETS = 1_024;
const MAX_RESULT_COLUMNS = 65_535;
const DEFAULT_MAX_CACHED_STATEMENTS = 128;
const MAX_CACHED_STATEMENTS_LIMIT = 16_384;
const MAX_CACHED_STMT_SQL_LENGTH = 65_536;
const MAX_CACHED_COLDEF_COLUMNS = 128;
const MAX_CACHED_COLDEF_BYTES = 16_384;

const COM_PING_FRAME = Buffer.from([1, 0, 0, 0, COM_PING]);
const COM_QUIT_FRAME = Buffer.from([1, 0, 0, 0, COM_QUIT]);
const EMPTY_BUFFER = Buffer.alloc(0);

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const TWO_POW_32 = 4294967296;

/** @type {Record<string, number>} */
const CHARSET_MAP = {
  utf8mb4: 45, // utf8mb4_general_ci (universal across MySQL 5.7/8.x/MariaDB)
  utf8mb4_general_ci: 45,
  utf8mb4_bin: 46,
  utf8mb4_unicode_ci: 224,
  utf8mb4_unicode_520_ci: 246,
  utf8mb4_0900_ai_ci: 255,
  utf8: 33,
  utf8mb3: 33,
  latin1: 8,
  latin1_swedish_ci: 8,
  ascii: 11,
  ascii_general_ci: 11,
  binary: 63,
};

/** @type {Record<number, string>} */
const ERRNO_CODES = {
  1044: 'ER_DBACCESS_DENIED_ERROR',
  1045: 'ER_ACCESS_DENIED_ERROR',
  1049: 'ER_BAD_DB_ERROR',
  1053: 'ER_SERVER_SHUTDOWN',
  1054: 'ER_BAD_FIELD_ERROR',
  1062: 'ER_DUP_ENTRY',
  1064: 'ER_PARSE_ERROR',
  1146: 'ER_NO_SUCH_TABLE',
  1205: 'ER_LOCK_WAIT_TIMEOUT',
  1213: 'ER_LOCK_DEADLOCK',
  1243: 'ER_UNKNOWN_STMT_HANDLER',
  1364: 'ER_NO_DEFAULT_FOR_FIELD',
  1451: 'ER_ROW_IS_REFERENCED_2',
  1452: 'ER_NO_REFERENCED_ROW_2',
  1461: 'ER_MAX_PREPARED_STMT_COUNT_REACHED',
  1615: 'ER_NEED_REPREPARE',
  1927: 'ER_CONNECTION_KILLED',
  4031: 'ER_CLIENT_INTERACTION_TIMEOUT',
};

import { normalizeTransactionOptions } from '../tx-options.js';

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
 * @property {number} maxCachedStatements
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

  const socketPath = url.searchParams.get('socketPath');
  if (socketPath) {
    out.socketPath = socketPath;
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
  const stmtCacheParam = url.searchParams.get('maxCachedStatements') ?? url.searchParams.get('maxPreparedStatements');
  if (stmtCacheParam !== null && stmtCacheParam !== '') {
    out.maxCachedStatements = requireFiniteInt(
      'maxCachedStatements',
      Number(stmtCacheParam),
      0,
      MAX_CACHED_STATEMENTS_LIMIT
    );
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
  const maxCachedStatements = requireFiniteInt(
    'maxCachedStatements',
    opts.maxCachedStatements ??
      opts.maxPreparedStatements ??
      pool.maxCachedStatements ??
      pool.maxPreparedStatements ??
      parsed.maxCachedStatements ??
      DEFAULT_MAX_CACHED_STATEMENTS,
    0,
    MAX_CACHED_STATEMENTS_LIMIT
  );

  return {
    host: String(opts.host ?? parsed.host ?? '127.0.0.1'),
    port,
    socketPath: opts.socketPath ? String(opts.socketPath) : parsed.socketPath,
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
    maxCachedStatements,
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
 * Return encoded byte size of a MySQL length-encoded integer.
 * @param {number} value
 * @returns {number}
 */
function lenencIntSize(value) {
  if (value < 0xfb) return 1;
  if (value < 0x10000) return 3;
  if (value < 0x1000000) return 4;
  return 9;
}

/**
 * Write a non-negative integer as MySQL length-encoded bytes directly into `buf` at `offset`.
 * @param {Buffer} buf
 * @param {number} offset
 * @param {number} value
 * @returns {number}
 */
function writeLenencInt(buf, offset, value) {
  if (value < 0xfb) {
    buf[offset] = value;
    return offset + 1;
  }
  if (value < 0x10000) {
    buf[offset] = 0xfc;
    buf.writeUInt16LE(value, offset + 1);
    return offset + 3;
  }
  if (value < 0x1000000) {
    buf[offset] = 0xfd;
    buf[offset + 1] = value & 0xff;
    buf[offset + 2] = (value >>> 8) & 0xff;
    buf[offset + 3] = (value >>> 16) & 0xff;
    return offset + 4;
  }
  buf[offset] = 0xfe;
  buf.writeBigUInt64LE(BigInt(value), offset + 1);
  return offset + 9;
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
 * Strip leading whitespace and SQL comments (`-- ...`, `# ...`, and `/* ... *\/`) from a SQL string,
 * unwrapping MySQL conditional/executable comments (`/*! ... *\/` / `/*!50000 ... *\/`) instead of
 * discarding their executable body.
 * @param {string} sql
 * @returns {string}
 */
function stripLeadingSqlComments(sql) {
  let s = sql;
  while (true) {
    s = s.trimStart();
    if (s.startsWith('--') || s.startsWith('#')) {
      const nl = s.indexOf('\n');
      if (nl === -1) return '';
      s = s.slice(nl + 1);
      continue;
    }
    if (s.startsWith('/*!')) {
      const m = /^\/\*!\d*/.exec(s);
      s = s.slice(m ? m[0].length : 3);
      continue;
    }
    if (s.startsWith('*/')) {
      s = s.slice(2);
      continue;
    }
    if (s.startsWith('/*')) {
      const end = s.indexOf('*/', 2);
      if (end === -1) return '';
      s = s.slice(end + 2);
      continue;
    }
    return s;
  }
}

/**
 * Classifies whether a SQL statement alters session database context (`'local'`, i.e. `USE`)
 * or shared schema (`'global'`, i.e. `CREATE`/`ALTER`/`DROP`/`RENAME`/`TRUNCATE`) and must
 * invalidate prepared statement caches.
 * @param {string} sql
 * @returns {'none' | 'local' | 'global'}
 */
function classifyStmtCacheInvalidation(sql) {
  if (sql === 'START TRANSACTION' || sql === 'COMMIT' || sql === 'ROLLBACK') return 'none';
  const leading = stripLeadingSqlComments(sql);
  if (leading.length < 3) return 'none';
  if (/^(?:CREATE|ALTER|DROP|RENAME|TRUNCATE)\b/i.test(leading)) return 'global';
  if (/^USE\b/i.test(leading)) return 'local';
  return 'none';
}

/**
 * Frame a logical MySQL payload into one or more 4-byte-header packets (handling >= 16MiB multi-packet splitting).
 * @param {Buffer} payload
 * @param {number} seqId
 * @returns {{ frames: Buffer, nextSeqId: number }}
 */
function framePackets(payload, seqId) {
  let seq = seqId & 0xff;
  if (payload.length < MAX_PACKET_PAYLOAD) {
    const size = payload.length;
    const frame = Buffer.allocUnsafe(4 + size);
    frame[0] = size & 0xff;
    frame[1] = (size >>> 8) & 0xff;
    frame[2] = (size >>> 16) & 0xff;
    frame[3] = seq;
    if (size > 0) {
      payload.copy(frame, 4);
    }
    return { frames: frame, nextSeqId: (seq + 1) & 0xff };
  }

  /** @type {Buffer[]} */
  const chunks = [];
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
 * Parse a MySQL `ColumnDefinition41` packet without intermediate `{ value, nextOffset }` or `subarray` allocations.
 * @param {Buffer} pkt
 * @returns {MysqlFieldInfo}
 */
function parseColumnDefinition(pkt) {
  const pktLen = pkt.length;
  let pos = 0;

  /** @returns {string} */
  const readStr = () => {
    if (pos >= pktLen) {
      throw new Error('Truncated MySQL packet while reading length-encoded integer');
    }
    const first = pkt[pos];
    let len;
    if (first < 0xfb) {
      len = first;
      pos += 1;
    } else if (first === 0xfb) {
      pos += 1;
      return '';
    } else if (first === 0xfc) {
      if (pos + 3 > pktLen) throw new Error('Truncated MySQL packet while reading 2-byte length-encoded integer');
      len = pkt.readUInt16LE(pos + 1);
      pos += 3;
    } else if (first === 0xfd) {
      if (pos + 4 > pktLen) throw new Error('Truncated MySQL packet while reading 3-byte length-encoded integer');
      len = pkt[pos + 1] | (pkt[pos + 2] << 8) | (pkt[pos + 3] << 16);
      pos += 4;
    } else if (first === 0xfe) {
      if (pos + 9 > pktLen) throw new Error('Truncated MySQL packet while reading 8-byte length-encoded integer');
      const bi = pkt.readBigUInt64LE(pos + 1);
      len = Number(bi);
      pos += 9;
    } else {
      throw new Error(`Invalid MySQL length-encoded integer prefix: 0x${first.toString(16)}`);
    }
    if (!Number.isSafeInteger(len) || len < 0 || pos + len > pktLen) {
      throw new Error('Truncated MySQL packet while reading length-encoded bytes');
    }
    if (len === 0) return '';
    const str = pkt.toString('utf8', pos, pos + len);
    pos += len;
    return str;
  };

  const catalog = readStr();
  const schema = readStr();
  const table = readStr();
  const orgTable = readStr();
  const name = readStr();
  const orgName = readStr();

  // Length of fixed-length fields (0x0c)
  if (pos >= pktLen) {
    throw new Error('Truncated MySQL packet while reading length-encoded integer');
  }
  const fixedHead = pkt[pos];
  if (fixedHead < 0xfb) {
    pos += 1;
  } else if (fixedHead === 0xfc) {
    if (pos + 3 > pktLen) throw new Error('Truncated MySQL packet while reading 2-byte length-encoded integer');
    pos += 3;
  } else if (fixedHead === 0xfd) {
    if (pos + 4 > pktLen) throw new Error('Truncated MySQL packet while reading 3-byte length-encoded integer');
    pos += 4;
  } else if (fixedHead === 0xfe) {
    if (pos + 9 > pktLen) throw new Error('Truncated MySQL packet while reading 8-byte length-encoded integer');
    pos += 9;
  } else if (fixedHead === 0xfb) {
    pos += 1;
  } else {
    throw new Error(`Invalid MySQL length-encoded integer prefix: 0x${fixedHead.toString(16)}`);
  }

  if (pos + 10 > pktLen) {
    throw new Error('Truncated MySQL ColumnDefinition41 fixed fields');
  }
  const charset = pkt.readUInt16LE(pos); pos += 2;
  const columnLength = pkt.readUInt32LE(pos); pos += 4;
  const columnType = pkt[pos++];
  const flags = pkt.readUInt16LE(pos); pos += 2;
  const decimals = pkt[pos++];

  return {
    catalog,
    schema,
    table,
    orgTable,
    name,
    orgName,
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
  // Fast path for standard YYYY-MM-DD[ HH:MM:SS[.fff...]] format
  if (str.length >= 10 && str.charCodeAt(4) === 45 && str.charCodeAt(7) === 45) {
    const y0 = str.charCodeAt(0) - 48;
    const y1 = str.charCodeAt(1) - 48;
    const y2 = str.charCodeAt(2) - 48;
    const y3 = str.charCodeAt(3) - 48;
    const m0 = str.charCodeAt(5) - 48;
    const m1 = str.charCodeAt(6) - 48;
    const d0 = str.charCodeAt(8) - 48;
    const d1 = str.charCodeAt(9) - 48;
    if (
      y0 >= 0 && y0 <= 9 && y1 >= 0 && y1 <= 9 && y2 >= 0 && y2 <= 9 && y3 >= 0 && y3 <= 9 &&
      m0 >= 0 && m0 <= 9 && m1 >= 0 && m1 <= 9 && d0 >= 0 && d0 <= 9 && d1 >= 0 && d1 <= 9
    ) {
      const year = y0 * 1000 + y1 * 100 + y2 * 10 + y3;
      const month = m0 * 10 + m1 - 1;
      const day = d0 * 10 + d1;
      let hour = 0;
      let min = 0;
      let sec = 0;
      let ms = 0;
      let valid = true;
      if (str.length > 10) {
        if (
          str.length >= 19 &&
          (str.charCodeAt(10) === 32 || str.charCodeAt(10) === 84) &&
          str.charCodeAt(13) === 58 &&
          str.charCodeAt(16) === 58
        ) {
          const h0 = str.charCodeAt(11) - 48;
          const h1 = str.charCodeAt(12) - 48;
          const mi0 = str.charCodeAt(14) - 48;
          const mi1 = str.charCodeAt(15) - 48;
          const s0 = str.charCodeAt(17) - 48;
          const s1 = str.charCodeAt(18) - 48;
          if (
            h0 >= 0 && h0 <= 9 && h1 >= 0 && h1 <= 9 &&
            mi0 >= 0 && mi0 <= 9 && mi1 >= 0 && mi1 <= 9 &&
            s0 >= 0 && s0 <= 9 && s1 >= 0 && s1 <= 9
          ) {
            hour = h0 * 10 + h1;
            min = mi0 * 10 + mi1;
            sec = s0 * 10 + s1;
            if (str.length > 19) {
              if (str.charCodeAt(19) === 46 && str.length > 20) {
                for (let k = 20; k < str.length; k++) {
                  const fd = str.charCodeAt(k) - 48;
                  if (fd < 0 || fd > 9) {
                    valid = false;
                    break;
                  }
                }
                if (valid) {
                  const f0 = str.charCodeAt(20) - 48;
                  const f1 = str.length > 21 ? str.charCodeAt(21) - 48 : 0;
                  const f2 = str.length > 22 ? str.charCodeAt(22) - 48 : 0;
                  ms = f0 * 100 + f1 * 10 + f2;
                }
              } else {
                valid = false;
              }
            }
          } else {
            valid = false;
          }
        } else {
          valid = false;
        }
      }
      if (valid) {
        if (month < 0 || day < 1) return null;
        if (month <= 11 && day <= 31) {
          if (year >= 100) {
            return new Date(Date.UTC(year, month, day, hour, min, sec, ms));
          }
          const d = new Date(0);
          d.setUTCFullYear(year, month, day);
          d.setUTCHours(hour, min, sec, ms);
          return d;
        }
      }
    }
  }
  const m = /^(\d{1,4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?)?/.exec(str);
  if (!m) return new Date(str);
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const day = Number(m[3]);
  if (month < 0 || day < 1) return null;
  const hour = m[4] ? Number(m[4]) : 0;
  const min = m[5] ? Number(m[5]) : 0;
  const sec = m[6] ? Number(m[6]) : 0;
  const ms = m[7] ? Number(m[7].padEnd(3, '0').slice(0, 3)) : 0;
  if (year >= 100) {
    return new Date(Date.UTC(year, month, day, hour, min, sec, ms));
  }
  const d = new Date(0);
  d.setUTCFullYear(year, month, day);
  d.setUTCHours(hour, min, sec, ms);
  return d;
}

/**
 * JSON.parse reviver that strips prototype-pollution keys from decoded MySQL JSON wire values.
 * @param {string} key
 * @param {unknown} value
 */
function safeJsonReviver(key, value) {
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
    return undefined;
  }
  return value;
}

/**
 * Assign a column value on a row object safely (guarding `__proto__` without slow `Object.defineProperty` on normal columns).
 * @param {Record<string, any>} row
 * @param {string} name
 * @param {any} value
 */
function setRowFieldSafe(row, name, value) {
  if (name === '__proto__') {
    Object.defineProperty(row, name, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    row[name] = value;
  }
}

/**
 * Decode a MySQL Text Result-Set Row packet into a safe row object (inline zero-subarray decoding).
 * @param {Buffer} pkt
 * @param {MysqlFieldInfo[]} fields
 * @param {boolean} hasProtoCol
 * @returns {Record<string, any>}
 */
function parseTextRow(pkt, fields, hasProtoCol) {
  /** @type {Record<string, any>} */
  const row = {};
  const pktLen = pkt.length;
  const colCount = fields.length;
  let pos = 0;

  for (let i = 0; i < colCount; i++) {
    const field = fields[i];
    if (pos >= pktLen) {
      throw new Error('Truncated MySQL packet while reading length-encoded integer');
    }
    const first = pkt[pos];
    let decoded;
    if (first === 0xfb) {
      pos += 1;
      decoded = null;
    } else {
      let len;
      if (first < 0xfb) {
        len = first;
        pos += 1;
      } else if (first === 0xfc) {
        if (pos + 3 > pktLen) throw new Error('Truncated MySQL packet while reading 2-byte length-encoded integer');
        len = pkt.readUInt16LE(pos + 1);
        pos += 3;
      } else if (first === 0xfd) {
        if (pos + 4 > pktLen) throw new Error('Truncated MySQL packet while reading 3-byte length-encoded integer');
        len = pkt[pos + 1] | (pkt[pos + 2] << 8) | (pkt[pos + 3] << 16);
        pos += 4;
      } else if (first === 0xfe) {
        if (pos + 9 > pktLen) throw new Error('Truncated MySQL packet while reading 8-byte length-encoded integer');
        len = Number(pkt.readBigUInt64LE(pos + 1));
        pos += 9;
      } else {
        throw new Error(`Invalid MySQL length-encoded integer prefix: 0x${first.toString(16)}`);
      }
      if (!Number.isSafeInteger(len) || len < 0 || pos + len > pktLen) {
        throw new Error('Truncated MySQL packet while reading length-encoded bytes');
      }
      const start = pos;
      const end = pos + len;
      pos = end;

      const t = field.columnType;
      if (
        t === MYSQL_TYPE_BIT ||
        t === MYSQL_TYPE_GEOMETRY ||
        ((t === MYSQL_TYPE_TINY_BLOB ||
          t === MYSQL_TYPE_MEDIUM_BLOB ||
          t === MYSQL_TYPE_LONG_BLOB ||
          t === MYSQL_TYPE_BLOB ||
          t === MYSQL_TYPE_VAR_STRING ||
          t === MYSQL_TYPE_STRING ||
          t === MYSQL_TYPE_VARCHAR) &&
          field.charset === CHARSET_BINARY)
      ) {
        decoded = Buffer.from(pkt.subarray(start, end));
      } else {
        const str = pkt.toString('utf8', start, end);
        switch (t) {
          case MYSQL_TYPE_TINY:
          case MYSQL_TYPE_SHORT:
          case MYSQL_TYPE_LONG:
          case MYSQL_TYPE_INT24:
          case MYSQL_TYPE_YEAR:
            decoded = Number.parseInt(str, 10);
            break;
          case MYSQL_TYPE_LONGLONG:
            if (len <= 15) {
              decoded = Number.parseInt(str, 10);
            } else {
              const bi = BigInt(str);
              decoded = bi >= MIN_SAFE_BIGINT && bi <= MAX_SAFE_BIGINT ? Number(bi) : bi;
            }
            break;
          case MYSQL_TYPE_FLOAT:
          case MYSQL_TYPE_DOUBLE:
            decoded = Number.parseFloat(str);
            break;
          case MYSQL_TYPE_DECIMAL:
          case MYSQL_TYPE_NEWDECIMAL:
            decoded = str;
            break;
          case MYSQL_TYPE_JSON:
            decoded = JSON.parse(str, safeJsonReviver);
            break;
          case MYSQL_TYPE_DATE:
          case MYSQL_TYPE_NEWDATE:
          case MYSQL_TYPE_DATETIME:
          case MYSQL_TYPE_TIMESTAMP:
            decoded = parseMysqlTextDate(str);
            break;
          default:
            decoded = str;
            break;
        }
      }
    }

    if (hasProtoCol) {
      setRowFieldSafe(row, field.name, decoded);
    } else {
      row[field.name] = decoded;
    }
  }
  return row;
}

/**
 * Decode a MySQL Binary Result-Set Row packet (`0x00` + NULL bitmap with 2-bit offset + binary values).
 * Inlined to eliminate per-field `{ value, nextOffset }`, `subarray`, `BigInt`, and `Object.defineProperty` overhead.
 * @param {Buffer} pkt
 * @param {MysqlFieldInfo[]} fields
 * @param {boolean} hasProtoCol
 * @returns {Record<string, any>}
 */
function parseBinaryRow(pkt, fields, hasProtoCol) {
  const pktLen = pkt.length;
  if (pktLen === 0) {
    throw new Error('Empty MySQL binary row packet');
  }
  if (pkt[0] !== 0x00) {
    throw new Error(`Expected MySQL binary row header 0x00, got 0x${pkt[0].toString(16)}`);
  }
  const colCount = fields.length;
  const nullBitmapLen = (colCount + 9) >> 3;
  let pos = 1 + nullBitmapLen;
  if (pos > pktLen) {
    throw new Error('Truncated MySQL binary row NULL bitmap');
  }

  /** @type {Record<string, any>} */
  const row = {};
  for (let i = 0; i < colCount; i++) {
    const field = fields[i];
    const bitIndex = i + 2;
    let value;
    if ((pkt[1 + (bitIndex >> 3)] & (1 << (bitIndex & 7))) !== 0) {
      value = null;
    } else {
      const t = field.columnType;
      const unsigned = (field.flags & FIELD_FLAG_UNSIGNED) !== 0;

      switch (t) {
        case MYSQL_TYPE_NULL:
          value = null;
          break;
        case MYSQL_TYPE_TINY:
          if (pos + 1 > pktLen) throw new Error('Truncated MySQL binary TINY field');
          value = unsigned ? pkt[pos] : pkt.readInt8(pos);
          pos += 1;
          break;
        case MYSQL_TYPE_SHORT:
        case MYSQL_TYPE_YEAR:
          if (pos + 2 > pktLen) throw new Error('Truncated MySQL binary SHORT field');
          value = unsigned ? pkt.readUInt16LE(pos) : pkt.readInt16LE(pos);
          pos += 2;
          break;
        case MYSQL_TYPE_LONG:
        case MYSQL_TYPE_INT24:
          if (pos + 4 > pktLen) throw new Error('Truncated MySQL binary LONG field');
          value = unsigned ? pkt.readUInt32LE(pos) : pkt.readInt32LE(pos);
          pos += 4;
          break;
        case MYSQL_TYPE_LONGLONG: {
          if (pos + 8 > pktLen) throw new Error('Truncated MySQL binary LONGLONG field');
          const lo = pkt.readUInt32LE(pos);
          if (unsigned) {
            const hi = pkt.readUInt32LE(pos + 4);
            if (hi === 0) {
              value = lo;
            } else if (hi < 0x200000) {
              value = hi * TWO_POW_32 + lo;
            } else {
              value = pkt.readBigUInt64LE(pos);
            }
          } else {
            const hi = pkt.readInt32LE(pos + 4);
            if (hi === 0) {
              value = lo;
            } else if ((hi >= -0x1fffff && hi <= 0x1fffff) || (hi === -0x200000 && lo > 0)) {
              value = hi * TWO_POW_32 + lo;
            } else {
              value = pkt.readBigInt64LE(pos);
            }
          }
          pos += 8;
          break;
        }
        case MYSQL_TYPE_FLOAT:
          if (pos + 4 > pktLen) throw new Error('Truncated MySQL binary FLOAT field');
          value = pkt.readFloatLE(pos);
          pos += 4;
          break;
        case MYSQL_TYPE_DOUBLE:
          if (pos + 8 > pktLen) throw new Error('Truncated MySQL binary DOUBLE field');
          value = pkt.readDoubleLE(pos);
          pos += 8;
          break;
        case MYSQL_TYPE_DATE:
        case MYSQL_TYPE_NEWDATE:
        case MYSQL_TYPE_DATETIME:
        case MYSQL_TYPE_TIMESTAMP: {
          if (pos + 1 > pktLen) throw new Error('Truncated MySQL binary DATE/DATETIME length');
          const len = pkt[pos++];
          if (len === 0) {
            value = null;
            break;
          }
          if (len !== 4 && len !== 7 && len !== 11) {
            throw new Error(`Invalid MySQL binary DATE/DATETIME length: ${len}`);
          }
          if (pos + len > pktLen) {
            throw new Error('Truncated MySQL binary DATE/DATETIME payload');
          }
          const year = pkt.readUInt16LE(pos);
          const rawMonth = pkt[pos + 2];
          const day = pkt[pos + 3];
          if (rawMonth === 0 || day === 0) {
            value = null;
            pos += len;
            break;
          }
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
            ms = Math.floor(pkt.readUInt32LE(pos + 7) / 1000);
          }
          pos += len;
          if (year >= 100) {
            value = new Date(Date.UTC(year, rawMonth - 1, day, hour, minute, second, ms));
          } else {
            const d = new Date(0);
            d.setUTCFullYear(year, rawMonth - 1, day);
            d.setUTCHours(hour, minute, second, ms);
            value = d;
          }
          break;
        }
        case MYSQL_TYPE_TIME: {
          if (pos + 1 > pktLen) throw new Error('Truncated MySQL binary TIME length');
          const len = pkt[pos++];
          if (len === 0) {
            value = '00:00:00';
            break;
          }
          if (len !== 8 && len !== 12) {
            throw new Error(`Invalid MySQL binary TIME length: ${len}`);
          }
          if (pos + len > pktLen) {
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
          pos += len;
          value = out;
          break;
        }
        default: {
          // Length-encoded string / DECIMAL / JSON / BLOB / BIT
          if (pos >= pktLen) {
            throw new Error('Truncated MySQL packet while reading length-encoded integer');
          }
          const first = pkt[pos];
          if (first === 0xfb) {
            pos += 1;
            value = null;
            break;
          }
          let len;
          if (first < 0xfb) {
            len = first;
            pos += 1;
          } else if (first === 0xfc) {
            if (pos + 3 > pktLen) throw new Error('Truncated MySQL packet while reading 2-byte length-encoded integer');
            len = pkt.readUInt16LE(pos + 1);
            pos += 3;
          } else if (first === 0xfd) {
            if (pos + 4 > pktLen) throw new Error('Truncated MySQL packet while reading 3-byte length-encoded integer');
            len = pkt[pos + 1] | (pkt[pos + 2] << 8) | (pkt[pos + 3] << 16);
            pos += 4;
          } else if (first === 0xfe) {
            if (pos + 9 > pktLen) throw new Error('Truncated MySQL packet while reading 8-byte length-encoded integer');
            len = Number(pkt.readBigUInt64LE(pos + 1));
            pos += 9;
          } else {
            throw new Error(`Invalid MySQL length-encoded integer prefix: 0x${first.toString(16)}`);
          }
          if (!Number.isSafeInteger(len) || len < 0 || pos + len > pktLen) {
            throw new Error('Truncated MySQL packet while reading length-encoded bytes');
          }
          const start = pos;
          const end = pos + len;
          pos = end;

          if (t === MYSQL_TYPE_JSON) {
            value = JSON.parse(pkt.toString('utf8', start, end), safeJsonReviver);
          } else if (
            t === MYSQL_TYPE_BIT ||
            t === MYSQL_TYPE_GEOMETRY ||
            (t !== MYSQL_TYPE_DECIMAL && t !== MYSQL_TYPE_NEWDECIMAL && field.charset === CHARSET_BINARY)
          ) {
            value = Buffer.from(pkt.subarray(start, end));
          } else {
            value = len === 0 ? '' : pkt.toString('utf8', start, end);
          }
          break;
        }
      }
    }

    if (hasProtoCol) {
      setRowFieldSafe(row, field.name, value);
    } else {
      row[field.name] = value;
    }
  }
  return row;
}

/**
 * Build a framed `COM_STMT_EXECUTE` packet directly into a single Buffer when under 16MiB
 * (or return an unframed payload for multi-packet splitting when >= 16MiB).
 * Validates all parameters BEFORE allocating or writing so encode errors never desync the wire.
 * Never interpolates values into SQL strings.
 * @param {number} statementId
 * @param {any[]} params
 * @returns {{ framed: boolean, buf: Buffer, expectedSeq: number }}
 */
function buildStmtExecuteBuffer(statementId, params) {
  const paramCount = params.length;
  if (paramCount === 0) {
    const frame = Buffer.allocUnsafe(14);
    frame[0] = 10;
    frame[1] = 0;
    frame[2] = 0;
    frame[3] = 0; // seq 0
    frame[4] = COM_STMT_EXECUTE;
    frame.writeUInt32LE(statementId, 5);
    frame[9] = 0x00; // CURSOR_TYPE_NO_CURSOR
    frame.writeUInt32LE(1, 10); // iteration_count = 1
    return { framed: true, buf: frame, expectedSeq: 1 };
  }

  const nullBitmapLen = (paramCount + 7) >> 3;
  // Pass 1: validate every parameter and compute exact byte sizes (zero allocs for primitives/strings/buffers/dates)
  let valuesSize = 0;
  /** @type {string[] | null} */
  let serializedStrs = null;
  /** @type {number[] | null} */
  let strByteLens = null;

  for (let i = 0; i < paramCount; i++) {
    const v = params[i];
    if (v === null || v === undefined) {
      continue;
    }
    const tv = typeof v;
    if (tv === 'number') {
      if (!Number.isFinite(v)) {
        throw new RangeError(`Cannot encode non-finite number parameter: ${v}`);
      }
      if (Number.isInteger(v) && v >= -2147483648 && v <= 2147483647) {
        valuesSize += 4;
      } else {
        valuesSize += 8;
      }
    } else if (tv === 'string') {
      const byteLen = Buffer.byteLength(v, 'utf8');
      if (!strByteLens) strByteLens = new Array(paramCount);
      strByteLens[i] = byteLen;
      valuesSize += lenencIntSize(byteLen) + byteLen;
    } else if (tv === 'boolean') {
      valuesSize += 1;
    } else if (tv === 'bigint') {
      if (
        (v >= 0n && v <= 0xffffffffffffffffn) ||
        (v >= -0x8000000000000000n && v <= 0x7fffffffffffffffn)
      ) {
        valuesSize += 8;
      } else {
        const s = v.toString();
        const byteLen = Buffer.byteLength(s, 'utf8');
        if (!serializedStrs) serializedStrs = new Array(paramCount);
        if (!strByteLens) strByteLens = new Array(paramCount);
        serializedStrs[i] = s;
        strByteLens[i] = byteLen;
        valuesSize += lenencIntSize(byteLen) + byteLen;
      }
    } else if (Buffer.isBuffer(v)) {
      valuesSize += lenencIntSize(v.length) + v.length;
    } else if (ArrayBuffer.isView(v)) {
      valuesSize += lenencIntSize(v.byteLength) + v.byteLength;
    } else if (types.isArrayBuffer(v)) {
      valuesSize += lenencIntSize(v.byteLength) + v.byteLength;
    } else if (types.isDate(v)) {
      if (Number.isNaN(v.getTime())) {
        throw new RangeError('Cannot encode invalid Date parameter');
      }
      const year = v.getUTCFullYear();
      if (year < 0 || year > 9999) {
        throw new RangeError(`MySQL DATETIME year out of range: ${year}`);
      }
      valuesSize += 12;
    } else if (tv === 'object') {
      const s = JSON.stringify(v);
      const byteLen = Buffer.byteLength(s, 'utf8');
      if (!serializedStrs) serializedStrs = new Array(paramCount);
      if (!strByteLens) strByteLens = new Array(paramCount);
      serializedStrs[i] = s;
      strByteLens[i] = byteLen;
      valuesSize += lenencIntSize(byteLen) + byteLen;
    } else {
      const s = String(v);
      const byteLen = Buffer.byteLength(s, 'utf8');
      if (!serializedStrs) serializedStrs = new Array(paramCount);
      if (!strByteLens) strByteLens = new Array(paramCount);
      serializedStrs[i] = s;
      strByteLens[i] = byteLen;
      valuesSize += lenencIntSize(byteLen) + byteLen;
    }
  }

  const payloadLen = 10 + nullBitmapLen + 1 + paramCount * 2 + valuesSize;
  const singleFrame = payloadLen < MAX_PACKET_PAYLOAD;
  const baseOff = singleFrame ? 4 : 0;
  const buf = Buffer.allocUnsafe(baseOff + payloadLen);

  if (singleFrame) {
    buf[0] = payloadLen & 0xff;
    buf[1] = (payloadLen >>> 8) & 0xff;
    buf[2] = (payloadLen >>> 16) & 0xff;
    buf[3] = 0; // seq 0
  }

  buf[baseOff] = COM_STMT_EXECUTE;
  buf.writeUInt32LE(statementId, baseOff + 1);
  buf[baseOff + 5] = 0x00; // CURSOR_TYPE_NO_CURSOR
  buf.writeUInt32LE(1, baseOff + 6); // iteration_count = 1

  const nullOff = baseOff + 10;
  buf.fill(0, nullOff, nullOff + nullBitmapLen);
  buf[nullOff + nullBitmapLen] = 0x01; // new_params_bind_flag = 1

  let typeOff = nullOff + nullBitmapLen + 1;
  let valOff = typeOff + paramCount * 2;

  // Pass 2: write types, null bitmap, and binary values directly into the single buffer
  for (let i = 0; i < paramCount; i++) {
    const v = params[i];
    if (v === null || v === undefined) {
      buf[nullOff + (i >> 3)] |= 1 << (i & 7);
      buf[typeOff] = MYSQL_TYPE_NULL;
      buf[typeOff + 1] = 0x00;
      typeOff += 2;
      continue;
    }
    const tv = typeof v;
    if (tv === 'number') {
      if (Number.isInteger(v)) {
        if (v >= -2147483648 && v <= 2147483647) {
          buf[typeOff] = MYSQL_TYPE_LONG;
          buf[typeOff + 1] = 0x00;
          buf.writeInt32LE(v, valOff);
          valOff += 4;
        } else if (Number.isSafeInteger(v)) {
          buf[typeOff] = MYSQL_TYPE_LONGLONG;
          buf[typeOff + 1] = 0x00;
          buf.writeBigInt64LE(BigInt(v), valOff);
          valOff += 8;
        } else {
          buf[typeOff] = MYSQL_TYPE_DOUBLE;
          buf[typeOff + 1] = 0x00;
          buf.writeDoubleLE(v, valOff);
          valOff += 8;
        }
      } else {
        buf[typeOff] = MYSQL_TYPE_DOUBLE;
        buf[typeOff + 1] = 0x00;
        buf.writeDoubleLE(v, valOff);
        valOff += 8;
      }
      typeOff += 2;
    } else if (tv === 'string') {
      const byteLen = /** @type {number[]} */ (strByteLens)[i];
      buf[typeOff] = MYSQL_TYPE_VAR_STRING;
      buf[typeOff + 1] = 0x00;
      typeOff += 2;
      valOff = writeLenencInt(buf, valOff, byteLen);
      if (byteLen > 0) {
        buf.write(v, valOff, byteLen, 'utf8');
        valOff += byteLen;
      }
    } else if (tv === 'boolean') {
      buf[typeOff] = MYSQL_TYPE_TINY;
      buf[typeOff + 1] = 0x00;
      typeOff += 2;
      buf[valOff++] = v ? 1 : 0;
    } else if (tv === 'bigint') {
      if (v >= 0n && v <= 0xffffffffffffffffn) {
        buf[typeOff] = MYSQL_TYPE_LONGLONG;
        buf[typeOff + 1] = 0x80;
        typeOff += 2;
        buf.writeBigUInt64LE(v, valOff);
        valOff += 8;
      } else if (v >= -0x8000000000000000n && v <= 0x7fffffffffffffffn) {
        buf[typeOff] = MYSQL_TYPE_LONGLONG;
        buf[typeOff + 1] = 0x00;
        typeOff += 2;
        buf.writeBigInt64LE(v, valOff);
        valOff += 8;
      } else {
        const s = /** @type {string[]} */ (serializedStrs)[i];
        const byteLen = /** @type {number[]} */ (strByteLens)[i];
        buf[typeOff] = MYSQL_TYPE_VAR_STRING;
        buf[typeOff + 1] = 0x00;
        typeOff += 2;
        valOff = writeLenencInt(buf, valOff, byteLen);
        buf.write(s, valOff, byteLen, 'utf8');
        valOff += byteLen;
      }
    } else if (Buffer.isBuffer(v)) {
      buf[typeOff] = MYSQL_TYPE_BLOB;
      buf[typeOff + 1] = 0x00;
      typeOff += 2;
      valOff = writeLenencInt(buf, valOff, v.length);
      if (v.length > 0) {
        v.copy(buf, valOff);
        valOff += v.length;
      }
    } else if (ArrayBuffer.isView(v)) {
      buf[typeOff] = MYSQL_TYPE_BLOB;
      buf[typeOff + 1] = 0x00;
      typeOff += 2;
      valOff = writeLenencInt(buf, valOff, v.byteLength);
      if (v.byteLength > 0) {
        buf.set(new Uint8Array(v.buffer, v.byteOffset, v.byteLength), valOff);
        valOff += v.byteLength;
      }
    } else if (types.isArrayBuffer(v)) {
      buf[typeOff] = MYSQL_TYPE_BLOB;
      buf[typeOff + 1] = 0x00;
      typeOff += 2;
      valOff = writeLenencInt(buf, valOff, v.byteLength);
      if (v.byteLength > 0) {
        buf.set(new Uint8Array(v), valOff);
        valOff += v.byteLength;
      }
    } else if (types.isDate(v)) {
      buf[typeOff] = MYSQL_TYPE_DATETIME;
      buf[typeOff + 1] = 0x00;
      typeOff += 2;
      buf[valOff] = 11; // binary DATETIME length with microseconds
      buf.writeUInt16LE(v.getUTCFullYear(), valOff + 1);
      buf[valOff + 3] = v.getUTCMonth() + 1;
      buf[valOff + 4] = v.getUTCDate();
      buf[valOff + 5] = v.getUTCHours();
      buf[valOff + 6] = v.getUTCMinutes();
      buf[valOff + 7] = v.getUTCSeconds();
      buf.writeUInt32LE(v.getUTCMilliseconds() * 1000, valOff + 8);
      valOff += 12;
    } else {
      const s = /** @type {string[]} */ (serializedStrs)[i];
      const byteLen = /** @type {number[]} */ (strByteLens)[i];
      buf[typeOff] = MYSQL_TYPE_VAR_STRING;
      buf[typeOff + 1] = 0x00;
      typeOff += 2;
      valOff = writeLenencInt(buf, valOff, byteLen);
      if (byteLen > 0) {
        buf.write(s, valOff, byteLen, 'utf8');
        valOff += byteLen;
      }
    }
  }

  return { framed: singleFrame, buf, expectedSeq: 1 };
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
    if (n === 0) return EMPTY_BUFFER;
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
    this._chunks.length = 0;
    this._head = 0;
    this._offset = 0;
    this.length = 0;
  }

  _compact() {
    if (this._head >= this._chunks.length) {
      this._chunks.length = 0;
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
 * @typedef {object} CachedPreparedStmt
 * @property {number} statementId
 * @property {number} numParams
 * @property {number} numColumns
 * @property {Buffer[] | null} colDefBufs
 * @property {MysqlFieldInfo[] | null} fields
 * @property {boolean} hasProtoCol
 */

/**
 * Low-level single MySQL 4.1+/8.x wire-protocol client over `node:net` / `node:tls`.
 */
class MysqlWireClient extends EventEmitter {
  /**
   * @param {MysqlDriverConfig} config
   * @param {MysqlDriver | null} [driver]
   */
  constructor(config, driver = null) {
    super();
    this.config = config;
    this._driver = driver;
    this._idleSince = 0;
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

    // Per-connection LRU prepared statement cache
    /** @type {Map<string, CachedPreparedStmt>} */
    this._stmtCache = new Map();
    this._lastStmtKey = '';
    this._stmtCacheGeneration = driver ? driver._stmtCacheGeneration : 0;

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
    /** @type {((p: { startSeqId: number, seqId: number, payload: Buffer }) => void) | null} */
    this._waiterResolve = null;
    /** @type {((e: Error) => void) | null} */
    this._waiterReject = null;
    /** @type {Array<{ resolve: (p: { startSeqId: number, seqId: number, payload: Buffer }) => void, reject: (e: Error) => void }>} */
    this._packetWaiters = [];

    // Track in-flight connect/TLS sockets so quit() aborts handshakes immediately
    /** @type {Set<net.Socket | tls.TLSSocket>} */
    this._connectingSockets = new Set();

    // Serialized command chain so wire protocol packets never interleave
    /** @type {Promise<any> | null} */
    this._commandTail = null;
    this._pendingCommands = 0;

    // Bound listener refs so we can cleanly swap TCP -> TLS socket
    this._onDataBound = (/** @type {Buffer | string} */ chunk) => {
      this._onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };
    this._onErrorBound = (/** @type {Error} */ err) => {
      this._handleSocketFailure(err);
    };
    this._onEndBound = () => {
      if (!this.broken) {
        this._handleSocketFailure(new Error('MySQL server closed the connection'));
      }
    };
    this._onCloseBound = () => {
      this.closed = true;
      if (!this.broken) {
        this.broken = true;
        this._stmtCache.clear();
        this._lastStmtKey = '';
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
    sock.on('end', this._onEndBound);
    sock.on('close', this._onCloseBound);
  }

  /** @param {net.Socket | tls.TLSSocket} sock */
  _detachListeners(sock) {
    sock.removeListener('data', this._onDataBound);
    sock.removeListener('error', this._onErrorBound);
    sock.removeListener('end', this._onEndBound);
    sock.removeListener('close', this._onCloseBound);
  }

  /**
   * Process one complete MySQL wire frame (handling multi-packet >= 16MiB reassembly).
   * @param {number} pLen
   * @param {number} seqId
   * @param {Buffer} slice
   */
  _processFrame(pLen, seqId, slice) {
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
      return;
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
      this._multiParts.length = 0;
      this._multiBytes = 0;
    }

    this._enqueuePacket({ startSeqId, seqId, payload: fullPayload });
  }

  /**
   * Parse incoming TCP bytes into MySQL packets (including multi-packet >= 16MiB reassembly).
   * Zero-copy linear scan fast path when no partial frame is buffered in `_recvQueue`.
   * @param {Buffer} chunk
   */
  _onData(chunk) {
    if (chunk.length === 0) return;

    // Fast path: scan directly over `chunk` when `_recvQueue` has no pending leftover fragment
    if (this._recvQueue.length === 0) {
      let off = 0;
      const len = chunk.length;
      while (off + 4 <= len) {
        const pLen = chunk[off] | (chunk[off + 1] << 8) | (chunk[off + 2] << 16);
        const total = 4 + pLen;
        if (off + total > len) break;
        const seqId = chunk[off + 3];
        const payload = pLen === 0 ? EMPTY_BUFFER : chunk.subarray(off + 4, off + total);
        off += total;
        this._processFrame(pLen, seqId, payload);
        if (this.broken || this.closed) return;
      }
      if (off < len) {
        const tail = off === 0 ? chunk : chunk.subarray(off);
        if (tail.length + this._readyPacketBytes + this._multiBytes > MAX_ACCUMULATED_PACKET_BYTES) {
          this._handleSocketFailure(new Error('MySQL unread packet queue exceeded maximum allowed size'));
          return;
        }
        this._recvQueue.push(tail);
      }
      return;
    }

    if (
      this._recvQueue.length + chunk.length + this._readyPacketBytes + this._multiBytes >
      MAX_ACCUMULATED_PACKET_BYTES
    ) {
      this._handleSocketFailure(new Error('MySQL unread packet queue exceeded maximum allowed size'));
      return;
    }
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
      const slice = pLen === 0 ? EMPTY_BUFFER : rawFrame.subarray(4);
      this._processFrame(pLen, seqId, slice);
      if (this.broken || this.closed) return;
    }
  }

  /**
   * @param {{ startSeqId: number, seqId: number, payload: Buffer }} packet
   */
  _enqueuePacket(packet) {
    if (this._waiterResolve !== null) {
      const resolve = this._waiterResolve;
      this._waiterResolve = null;
      this._waiterReject = null;
      resolve(packet);
      return;
    }
    if (this._packetWaiters.length > 0) {
      const waiter = /** @type {NonNullable<typeof this._packetWaiters[0]>} */ (this._packetWaiters.shift());
      waiter.resolve(packet);
      return;
    }
    if (this.connected && this._pendingCommands === 0) {
      // Unsolicited packet on an idle connection (e.g., MySQL 8 ER_CLIENT_INTERACTION_TIMEOUT 4031
      // or ER_SERVER_SHUTDOWN 1053). Evict immediately so a dead socket is never handed to borrowers.
      const err =
        packet.payload.length > 0 && packet.payload[0] === 0xff
          ? parseErrPacket(packet.payload)
          : new Error('Unexpected unsolicited packet received on idle MySQL connection');
      this._handleSocketFailure(err);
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
   * Synchronously dequeue a ready packet if buffered, validating sequence ID.
   * Returns `null` when the caller must await the next TCP chunk.
   * @param {number} [expectedSeq]
   * @returns {{ startSeqId: number, seqId: number, payload: Buffer } | null}
   */
  _takeReadyPacket(expectedSeq) {
    if (this._readyPacketsHead >= this._readyPackets.length) {
      return null;
    }
    const pkt = this._readyPackets[this._readyPacketsHead];
    this._readyPackets[this._readyPacketsHead] = /** @type {any} */ (undefined);
    this._readyPacketsHead++;
    this._readyPacketBytes -= pkt.payload.length;
    if (this._readyPacketsHead >= this._readyPackets.length) {
      this._readyPackets.length = 0;
      this._readyPacketsHead = 0;
    } else if (this._readyPacketsHead > 64 && this._readyPacketsHead * 2 >= this._readyPackets.length) {
      this._readyPackets = this._readyPackets.slice(this._readyPacketsHead);
      this._readyPacketsHead = 0;
    }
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
   * Read the next raw logical packet from the stream without sequence checking.
   * @returns {Promise<{ startSeqId: number, seqId: number, payload: Buffer }>}
   */
  _readRawPacket() {
    const ready = this._takeReadyPacket();
    if (ready !== null) {
      return Promise.resolve(ready);
    }
    if (this.broken || this.closed) {
      return Promise.reject(new Error('MySQL connection is closed'));
    }
    return new Promise((resolve, reject) => {
      if (this._waiterResolve === null) {
        this._waiterResolve = resolve;
        this._waiterReject = reject;
      } else {
        this._packetWaiters.push({ resolve, reject });
      }
    });
  }

  /**
   * Read the next complete logical MySQL packet from the stream, validating its sequence ID (mod 256).
   * @param {number} [expectedSeq]
   * @returns {Promise<{ startSeqId: number, seqId: number, payload: Buffer }>}
   */
  async _readPacket(expectedSeq) {
    const ready = this._takeReadyPacket(expectedSeq);
    if (ready !== null) {
      return ready;
    }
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
   * Write a single-byte command + UTF-8 SQL string (e.g. `COM_QUERY` / `COM_STMT_PREPARE`) in one buffer allocation.
   * @param {number} commandByte
   * @param {string} sql
   * @returns {number}
   */
  _writeSqlCommand(commandByte, sql) {
    if (!this.socket || this.broken || this.closed) {
      throw new Error('MySQL connection is closed');
    }
    const sqlBytes = Buffer.byteLength(sql, 'utf8');
    const payloadLen = 1 + sqlBytes;
    if (payloadLen < MAX_PACKET_PAYLOAD) {
      const frame = Buffer.allocUnsafe(4 + payloadLen);
      frame[0] = payloadLen & 0xff;
      frame[1] = (payloadLen >>> 8) & 0xff;
      frame[2] = (payloadLen >>> 16) & 0xff;
      frame[3] = 0; // seq 0
      frame[4] = commandByte;
      if (sqlBytes > 0) {
        frame.write(sql, 5, sqlBytes, 'utf8');
      }
      this.socket.write(frame);
      return 1;
    }
    const payload = Buffer.allocUnsafe(payloadLen);
    payload[0] = commandByte;
    payload.write(sql, 1, sqlBytes, 'utf8');
    return this._writePacket(payload, 0);
  }

  /**
   * Send a fire-and-forget `COM_STMT_CLOSE` (`0x19`) frame (produces no server response packet).
   * @param {number} statementId
   */
  _sendStmtClose(statementId) {
    if (!this.socket || this.broken || this.closed) return;
    try {
      const frame = Buffer.allocUnsafe(9);
      frame[0] = 5;
      frame[1] = 0;
      frame[2] = 0;
      frame[3] = 0; // seq 0
      frame[4] = COM_STMT_CLOSE;
      frame.writeUInt32LE(statementId, 5);
      this.socket.write(frame);
    } catch {
      // Ignore close write failure if socket already tore down
    }
  }

  /**
   * Close all cached prepared statements on this wire connection via a single coalesced write and clear the cache.
   */
  _flushStatementCache() {
    this._lastStmtKey = '';
    const count = this._stmtCache.size;
    if (count === 0) return;
    if (!this.broken && !this.closed && this.socket && !this.socket.destroyed) {
      try {
        const buf = Buffer.allocUnsafe(count * 9);
        let off = 0;
        for (const entry of this._stmtCache.values()) {
          buf[off] = 5;
          buf[off + 1] = 0;
          buf[off + 2] = 0;
          buf[off + 3] = 0;
          buf[off + 4] = COM_STMT_CLOSE;
          buf.writeUInt32LE(entry.statementId, off + 5);
          off += 9;
        }
        this.socket.write(buf);
      } catch {
        // Ignore close write failure if socket already tore down
      }
    }
    this._stmtCache.clear();
    this._lastStmtKey = '';
  }

  /**
   * @param {Error} err
   */
  _handleSocketFailure(err) {
    if (this.broken) return;
    this.broken = true;
    this._stmtCache.clear();
    this._lastStmtKey = '';
    this.socket?.destroy();
    this._failPacketWaiters(err);
    this.emit('broken', err);
  }

  /**
   * @param {Error} err
   */
  _failPacketWaiters(err) {
    if (this._waiterReject !== null) {
      const reject = this._waiterReject;
      this._waiterResolve = null;
      this._waiterReject = null;
      reject(err);
    }
    while (this._packetWaiters.length > 0) {
      const w = this._packetWaiters.shift();
      w?.reject(err);
    }
  }

  /**
   * Run a command exclusively on this wire connection.
   * Uses a zero-queue synchronous-start fast path when uncontended and no `AbortSignal` is supplied;
   * registers abort listener immediately on the serialized slow path so queued commands reject promptly on abort.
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

    // Fast path: uncontended connection without AbortSignal — start synchronously (0 extra microtasks!)
    if (this._pendingCommands === 0 && !signal) {
      this._pendingCommands = 1;
      let settledSync = false;
      /** @type {Promise<T>} */
      const p = (async () => {
        try {
          return await fn();
        } finally {
          settledSync = true;
          this._pendingCommands--;
          if (this._commandTail === p) this._commandTail = null;
        }
      })();
      if (!settledSync) {
        this._commandTail = p;
      }
      return p;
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

      const baseTail = this._commandTail ?? Promise.resolve();
      const resultPromise = baseTail.then(exec, exec);
      const nextTail = resultPromise.then(
        () => {
          if (this._commandTail === nextTail) this._commandTail = null;
        },
        () => {
          if (this._commandTail === nextTail) this._commandTail = null;
        }
      );
      this._commandTail = nextTail;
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
   * @param {CachedPreparedStmt | null} [cachedStmt]
   * @returns {Promise<{ result: QueryResult, nextSeq: number }>}
   */
  async _readSingleResult(expectedSeq, isBinary, cachedStmt = null) {
    let seq = expectedSeq & 0xff;
    const first = this._takeReadyPacket(seq) ?? (await this._readPacket(seq));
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
    let fields;
    let hasProtoCol = false;
    let reusedCachedFields = false;

    if (
      isBinary &&
      cachedStmt !== null &&
      cachedStmt.fields !== null &&
      cachedStmt.colDefBufs !== null &&
      cachedStmt.fields.length === colCount
    ) {
      const cachedFields = cachedStmt.fields;
      const cachedBufs = cachedStmt.colDefBufs;
      let allMatch = true;
      /** @type {MysqlFieldInfo[] | null} */
      let freshFields = null;
      /** @type {Buffer[] | null} */
      let freshBufs = null;
      let freshTotalBytes = 0;

      for (let i = 0; i < colCount; i++) {
        const colPkt = this._takeReadyPacket(seq) ?? (await this._readPacket(seq));
        seq = (colPkt.seqId + 1) & 0xff;
        if (allMatch && colPkt.payload.equals(cachedBufs[i])) {
          continue;
        }
        if (allMatch) {
          allMatch = false;
          freshFields = new Array(colCount);
          freshBufs = colCount <= MAX_CACHED_COLDEF_COLUMNS ? new Array(colCount) : null;
          for (let j = 0; j < i; j++) {
            freshFields[j] = cachedFields[j];
            if (cachedFields[j].name === '__proto__') hasProtoCol = true;
            if (freshBufs) {
              freshBufs[j] = cachedBufs[j];
              freshTotalBytes += cachedBufs[j].length;
            }
          }
        }
        const parsed = parseColumnDefinition(colPkt.payload);
        if (parsed.name === '__proto__') hasProtoCol = true;
        /** @type {MysqlFieldInfo[]} */ (freshFields)[i] = parsed;
        if (freshBufs) {
          freshTotalBytes += colPkt.payload.length;
          if (freshTotalBytes <= MAX_CACHED_COLDEF_BYTES) {
            freshBufs[i] = Buffer.from(colPkt.payload);
          } else {
            freshBufs = null;
          }
        }
      }

      if (allMatch) {
        fields = cachedFields;
        hasProtoCol = cachedStmt.hasProtoCol;
        reusedCachedFields = true;
      } else {
        fields = /** @type {MysqlFieldInfo[]} */ (freshFields);
        if (freshBufs) {
          for (let k = 0; k < fields.length; k++) {
            if (!Object.isFrozen(fields[k])) Object.freeze(fields[k]);
          }
          cachedStmt.fields = fields;
          cachedStmt.colDefBufs = freshBufs;
          cachedStmt.hasProtoCol = hasProtoCol;
          reusedCachedFields = true;
        } else {
          cachedStmt.fields = null;
          cachedStmt.colDefBufs = null;
          cachedStmt.hasProtoCol = false;
        }
      }
    } else {
      fields = new Array(colCount);
      const shouldCacheColDefs = isBinary && cachedStmt !== null && colCount <= MAX_CACHED_COLDEF_COLUMNS;
      /** @type {Buffer[] | null} */
      let colDefBufs = shouldCacheColDefs ? new Array(colCount) : null;
      let totalColDefBytes = 0;

      for (let i = 0; i < colCount; i++) {
        const colPkt = this._takeReadyPacket(seq) ?? (await this._readPacket(seq));
        seq = (colPkt.seqId + 1) & 0xff;
        const parsed = parseColumnDefinition(colPkt.payload);
        if (parsed.name === '__proto__') hasProtoCol = true;
        fields[i] = parsed;
        if (colDefBufs) {
          totalColDefBytes += colPkt.payload.length;
          if (totalColDefBytes <= MAX_CACHED_COLDEF_BYTES) {
            colDefBufs[i] = Buffer.from(colPkt.payload);
          } else {
            colDefBufs = null;
          }
        }
      }

      if (cachedStmt !== null && colDefBufs !== null) {
        for (let k = 0; k < fields.length; k++) {
          Object.freeze(fields[k]);
        }
        cachedStmt.fields = fields;
        cachedStmt.colDefBufs = colDefBufs;
        cachedStmt.hasProtoCol = hasProtoCol;
        reusedCachedFields = true;
      }
    }

    if (!this.deprecateEof) {
      const eof = this._takeReadyPacket(seq) ?? (await this._readPacket(seq));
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
      const rowPkt = this._takeReadyPacket(seq) ?? (await this._readPacket(seq));
      seq = (rowPkt.seqId + 1) & 0xff;
      const payload = rowPkt.payload;
      if (payload.length === 0) {
        throw new Error('Empty MySQL row packet');
      }
      const p0 = payload[0];
      if (p0 === 0xff) {
        this.statusFlags &= ~SERVER_MORE_RESULTS_EXISTS;
        const err = parseErrPacket(payload);
        /** @type {any} */ (err)._mysqlServerError = true;
        throw err;
      }
      if (p0 === 0xfe && isResultSetTerminator(payload, this.deprecateEof)) {
        if (this.deprecateEof) {
          this.statusFlags = parseOkPacket(payload).statusFlags;
        } else if (payload.length >= 5) {
          this.statusFlags = payload.readUInt16LE(3);
        }
        break;
      }
      rows.push(
        isBinary ? parseBinaryRow(payload, fields, hasProtoCol) : parseTextRow(payload, fields, hasProtoCol)
      );
    }

    return {
      result: { rows, rowCount: rows.length, fields: reusedCachedFields ? fields.slice() : fields },
      nextSeq: seq,
    };
  }

  /**
   * Read the initial result and drain any trailing multi-result sets / OK_Packets
   * indicated by `SERVER_MORE_RESULTS_EXISTS` (`0x0008`).
   * @param {number} initialExpectedSeq
   * @param {boolean} isBinary
   * @param {CachedPreparedStmt | null} [cachedStmt]
   * @returns {Promise<QueryResult>}
   */
  async _readAllResults(initialExpectedSeq, isBinary, cachedStmt = null) {
    const first = await this._readSingleResult(initialExpectedSeq, isBinary, cachedStmt);
    if ((this.statusFlags & SERVER_MORE_RESULTS_EXISTS) === 0) {
      return first.result;
    }
    let seq = first.nextSeq;
    let count = 1;
    while ((this.statusFlags & SERVER_MORE_RESULTS_EXISTS) !== 0) {
      if (count >= MAX_RESULT_SETS) {
        throw new Error(`MySQL multi-result set count exceeded limit (${MAX_RESULT_SETS})`);
      }
      const next = await this._readSingleResult(seq, isBinary, null);
      seq = next.nextSeq;
      count++;
    }
    return first.result;
  }

  /**
   * Apply session-local (`USE`) or pool-wide schema DDL (`CREATE`/`ALTER`/`DROP`/`RENAME`/`TRUNCATE`)
   * prepared-statement cache invalidation.
   * @param {'none' | 'local' | 'global'} scope
   */
  _applyStmtCacheInvalidation(scope) {
    if (scope === 'none') return;
    this._flushStatementCache();
    if (scope === 'global' && this._driver) {
      this._driver.clearStatementCache();
      this._stmtCacheGeneration = this._driver._stmtCacheGeneration;
    }
  }

  /**
   * Invalidate per-connection and/or pool-wide prepared statement caches after executing DDL or `USE`.
   * @param {string} sql
   */
  _invalidateStmtCacheForSql(sql) {
    const scope = classifyStmtCacheInvalidation(sql);
    if (scope !== 'none') {
      this._applyStmtCacheInvalidation(scope);
    }
  }

  /**
   * Execute `COM_QUERY` (text protocol) for parameterless statements.
   * @param {string} sql
   * @returns {Promise<QueryResult>}
   */
  async _executeTextQuery(sql) {
    const expectedSeq = this._writeSqlCommand(COM_QUERY, sql);

    try {
      const res = await this._readAllResults(expectedSeq, false, null);
      this._invalidateStmtCacheForSql(sql);
      return res;
    } catch (err) {
      if (!/** @type {any} */ (err)?._mysqlServerError) {
        this._handleSocketFailure(err instanceof Error ? err : new Error(String(err)));
      }
      throw err;
    }
  }

  /**
   * Send `COM_STMT_PREPARE` for `sql` and drain parameter/column metadata packets.
   * @param {string} sql
   * @returns {Promise<{ statementId: number, numParams: number, numColumns: number }>}
   */
  async _prepareStatement(sql) {
    let prepSeq = this._writeSqlCommand(COM_STMT_PREPARE, sql);
    let prepProtocolError = false;

    try {
      const prepOk = this._takeReadyPacket(prepSeq) ?? (await this._readPacket(prepSeq));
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

      const statementId = prepOk.payload.readUInt32LE(1);
      const numColumns = prepOk.payload.readUInt16LE(5);
      const numParams = prepOk.payload.readUInt16LE(7);

      // Drain parameter definition packets
      if (numParams > 0) {
        for (let i = 0; i < numParams; i++) {
          const p = this._takeReadyPacket(prepSeq) ?? (await this._readPacket(prepSeq));
          prepSeq = (p.seqId + 1) & 0xff;
        }
        if (!this.deprecateEof) {
          const eof = this._takeReadyPacket(prepSeq) ?? (await this._readPacket(prepSeq));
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
          const c = this._takeReadyPacket(prepSeq) ?? (await this._readPacket(prepSeq));
          prepSeq = (c.seqId + 1) & 0xff;
        }
        if (!this.deprecateEof) {
          const eof = this._takeReadyPacket(prepSeq) ?? (await this._readPacket(prepSeq));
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

      return { statementId, numParams, numColumns };
    } catch (err) {
      if (!prepProtocolError) {
        this._handleSocketFailure(err instanceof Error ? err : new Error(String(err)));
      }
      throw err;
    }
  }

  /**
   * Execute Binary Prepared Statement Protocol with per-connection LRU statement caching
   * (`COM_STMT_PREPARE` once -> `COM_STMT_EXECUTE` on cache hits -> `COM_STMT_CLOSE` on LRU eviction or teardown).
   * Automatically evicts & retries once on `ER_UNKNOWN_STMT_HANDLER` (1243) or `ER_NEED_REPREPARE` (1615),
   * and flushes cache & retries once on `ER_MAX_PREPARED_STMT_COUNT_REACHED` (1461).
   * @param {string} sql
   * @param {any[]} params
   * @param {boolean} [allowStaleRetry]
   * @returns {Promise<QueryResult>}
   */
  async _executePrepared(sql, params, allowStaleRetry = true) {
    if (this._driver && this._stmtCacheGeneration !== this._driver._stmtCacheGeneration) {
      this._flushStatementCache();
      this._stmtCacheGeneration = this._driver._stmtCacheGeneration;
    }

    const maxCached = this.config.maxCachedStatements;
    let cachedEntry = maxCached > 0 ? this._stmtCache.get(sql) ?? null : null;
    let fromCache = cachedEntry !== null;

    if (cachedEntry !== null) {
      // Refresh LRU order (skip Map mutation when running identical SQL consecutively)
      if (this._lastStmtKey !== sql) {
        this._stmtCache.delete(sql);
        this._stmtCache.set(sql, cachedEntry);
        this._lastStmtKey = sql;
      }
    } else {
      /** @type {{ statementId: number, numParams: number, numColumns: number }} */
      let prepared;
      try {
        prepared = await this._prepareStatement(sql);
      } catch (err) {
        const hasCachedStmts =
          this._stmtCache.size > 0 || (this._driver !== null && this._driver.statementCacheSize > 0);
        if (
          err instanceof MysqlError &&
          err.errno === 1461 /* ER_MAX_PREPARED_STMT_COUNT_REACHED */ &&
          hasCachedStmts &&
          !this.broken &&
          !this.closed
        ) {
          this._flushStatementCache();
          if (this._driver) {
            this._driver.clearStatementCache();
            this._stmtCacheGeneration = this._driver._stmtCacheGeneration;
          }
          prepared = await this._prepareStatement(sql);
        } else {
          throw err;
        }
      }

      if (params.length !== prepared.numParams) {
        this._sendStmtClose(prepared.statementId);
        throw new Error(`Prepared statement expects ${prepared.numParams} parameter(s), received ${params.length}`);
      }

      // Build/validate COM_STMT_EXECUTE BEFORE caching or writing so invalid params never pollute cache or desync wire
      let execFrame;
      try {
        execFrame = buildStmtExecuteBuffer(prepared.statementId, params);
      } catch (err) {
        this._sendStmtClose(prepared.statementId);
        throw err;
      }

      const invalidationScope = classifyStmtCacheInvalidation(sql);
      const canCache =
        maxCached > 0 &&
        sql.length <= MAX_CACHED_STMT_SQL_LENGTH &&
        invalidationScope === 'none';
      if (canCache) {
        if (this._stmtCache.size >= maxCached) {
          const oldestKey = this._stmtCache.keys().next().value;
          if (oldestKey !== undefined) {
            const oldest = this._stmtCache.get(oldestKey);
            this._stmtCache.delete(oldestKey);
            if (this._lastStmtKey === oldestKey) this._lastStmtKey = '';
            if (oldest) this._sendStmtClose(oldest.statementId);
          }
        }
        cachedEntry = {
          statementId: prepared.statementId,
          numParams: prepared.numParams,
          numColumns: prepared.numColumns,
          colDefBufs: null,
          fields: null,
          hasProtoCol: false,
        };
        this._stmtCache.set(sql, cachedEntry);
        this._lastStmtKey = sql;
      }

      let stmtClosed = false;
      try {
        const execExpectedSeq = this._writeExecBuffer(execFrame);
        const res = await this._readAllResults(execExpectedSeq, true, cachedEntry);
        if (invalidationScope !== 'none') {
          this._applyStmtCacheInvalidation(invalidationScope);
        }
        return res;
      } catch (err) {
        if (!/** @type {any} */ (err)?._mysqlServerError) {
          this._handleSocketFailure(err instanceof Error ? err : new Error(String(err)));
        } else if (err instanceof MysqlError && err.errno === 1243 /* ER_UNKNOWN_STMT_HANDLER */) {
          // Backend session lost prepared statements (e.g., proxy/Aurora ZDP swap): drop the
          // unknown entry and flush remaining cached handles via COM_STMT_CLOSE (which MySQL
          // silently ignores for unknown IDs) so neither server handles leak nor IDs collide.
          this._stmtCache.delete(sql);
          this._flushStatementCache();
        } else if (err instanceof MysqlError && err.errno === 1615 /* ER_NEED_REPREPARE */) {
          if (cachedEntry !== null) {
            this._stmtCache.delete(sql);
            if (this._lastStmtKey === sql) this._lastStmtKey = '';
          }
          stmtClosed = true;
          this._sendStmtClose(prepared.statementId);
          if (allowStaleRetry && !this.broken && !this.closed) {
            return await this._executePrepared(sql, params, false);
          }
        }
        throw err;
      } finally {
        if (!canCache && !stmtClosed) {
          this._sendStmtClose(prepared.statementId);
        }
      }
    }

    // Cache-hit execution path (single network roundtrip!)
    if (params.length !== cachedEntry.numParams) {
      throw new Error(`Prepared statement expects ${cachedEntry.numParams} parameter(s), received ${params.length}`);
    }

    const execFrame = buildStmtExecuteBuffer(cachedEntry.statementId, params);
    const execExpectedSeq = this._writeExecBuffer(execFrame);

    try {
      const res = await this._readAllResults(execExpectedSeq, true, cachedEntry);
      this._invalidateStmtCacheForSql(sql);
      return res;
    } catch (err) {
      if (!/** @type {any} */ (err)?._mysqlServerError) {
        this._handleSocketFailure(err instanceof Error ? err : new Error(String(err)));
        throw err;
      }
      if (
        fromCache &&
        err instanceof MysqlError &&
        (err.errno === 1243 /* ER_UNKNOWN_STMT_HANDLER */ || err.errno === 1615 /* ER_NEED_REPREPARE */)
      ) {
        if (err.errno === 1243) {
          // Drop the unknown handle, then flush remaining cached handles via COM_STMT_CLOSE
          // BEFORE re-preparing (MySQL silently ignores COM_STMT_CLOSE for unknown IDs on a
          // swapped backend like Aurora ZDP / ProxySQL, while avoiding server-side leaks if
          // only one handle was invalidated). Prevents stale IDs from colliding with new ones.
          this._stmtCache.delete(sql);
          this._flushStatementCache();
        } else {
          this._stmtCache.delete(sql);
          if (this._lastStmtKey === sql) this._lastStmtKey = '';
          this._sendStmtClose(cachedEntry.statementId);
        }
        if (allowStaleRetry && !this.broken && !this.closed) {
          return await this._executePrepared(sql, params, false);
        }
      }
      throw err;
    }
  }

  /**
   * Write a pre-built `COM_STMT_EXECUTE` frame/payload buffer to the socket.
   * @param {{ framed: boolean, buf: Buffer, expectedSeq: number }} execFrame
   * @returns {number}
   */
  _writeExecBuffer(execFrame) {
    if (!this.socket || this.broken || this.closed) {
      throw new Error('MySQL connection is closed');
    }
    if (execFrame.framed) {
      this.socket.write(execFrame.buf);
      return execFrame.expectedSeq;
    }
    return this._writePacket(execFrame.buf, 0);
  }

  /**
   * Send `COM_PING` (`0x0e`) and verify `OK_Packet`.
   * @returns {Promise<boolean>}
   */
  ping() {
    return this._runExclusive(async () => {
      if (!this.socket || this.broken || this.closed) {
        throw new Error('MySQL connection is closed');
      }
      this.socket.write(COM_PING_FRAME);
      try {
        const pkt = this._takeReadyPacket(1) ?? (await this._readPacket(1));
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
   * Gracefully close cached prepared statements (`COM_STMT_CLOSE`), send `COM_QUIT` (`0x01`), and close socket.
   * @returns {Promise<void>}
   */
  async quit() {
    if (this.closed && !this.socket && this._connectingSockets.size === 0) return;
    const canSendStmtClose =
      !this.broken &&
      !this.closed &&
      this._pendingCommands === 0 &&
      this._stmtCache.size > 0 &&
      Boolean(this.socket && !this.socket.destroyed);

    /** @type {Buffer} */
    let teardownBuf = COM_QUIT_FRAME;
    if (canSendStmtClose) {
      const count = this._stmtCache.size;
      const buf = Buffer.allocUnsafe(count * 9 + COM_QUIT_FRAME.length);
      let off = 0;
      for (const entry of this._stmtCache.values()) {
        buf[off] = 5;
        buf[off + 1] = 0;
        buf[off + 2] = 0;
        buf[off + 3] = 0;
        buf[off + 4] = COM_STMT_CLOSE;
        buf.writeUInt32LE(entry.statementId, off + 5);
        off += 9;
      }
      COM_QUIT_FRAME.copy(buf, off);
      teardownBuf = buf;
    }

    this._stmtCache.clear();
    this._lastStmtKey = '';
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
          sock.end(teardownBuf);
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
    if (modes.length) {
      await this._client.query(`SET TRANSACTION ${modes.join(', ')}`);
    }
    try {
      await this._client.query('START TRANSACTION');
    } catch (err) {
      if (modes.length) {
        // SET TRANSACTION stays armed for the next transaction on this session; mark broken so pool evicts it.
        this._client.broken = true;
      }
      throw err;
    }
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
    /** @type {MysqlWireClient[]} */
    this._idle = [];
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._idleSweepTimer = null;
    /** @type {Array<{ resolve: (c: MysqlConnection) => void, reject: (e: Error) => void, timer: ReturnType<typeof setTimeout>, cleanupSignal?: () => void, settled: boolean }>} */
    this._waiters = [];
    /** @type {Set<{ resolve: (c: MysqlConnection) => void, reject: (e: Error) => void, timer: ReturnType<typeof setTimeout>, cleanupSignal?: () => void, settled: boolean }>} */
    this._pendingWaiters = new Set();
    this._creating = 0;
    this._stmtCacheGeneration = 0;
  }

  /**
   * Whether the driver pool is currently connected and not closed.
   * @returns {boolean}
   */
  get isConnected() {
    return !this._closed && (this._connected || this._allClients.size > 0);
  }

  /**
   * Total number of cached prepared statements across all pooled connections.
   * @returns {number}
   */
  get statementCacheSize() {
    let total = 0;
    for (const c of this._allClients) {
      total += c._stmtCache.size;
    }
    return total;
  }

  /**
   * Clear prepared statement caches across all pooled connections (sending `COM_STMT_CLOSE` on idle sockets
   * and flushing active sockets before their next prepared query or release).
   */
  clearStatementCache() {
    this._stmtCacheGeneration++;
    for (const client of this._idle) {
      if (!client.broken && !client.closed && client._pendingCommands === 0) {
        client._flushStatementCache();
        client._stmtCacheGeneration = this._stmtCacheGeneration;
      }
    }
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
            if (this._idleSweepTimer) {
              clearTimeout(this._idleSweepTimer);
              this._idleSweepTimer = null;
            }
            this._idle.length = 0;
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
    const client = new MysqlWireClient(this.config, this);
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
      Boolean(
        client.socket &&
          !client.socket.destroyed &&
          !client.socket.readableEnded &&
          !client.socket.writableEnded
      ) &&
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
      const client = /** @type {MysqlWireClient} */ (this._idle.pop());
      if (!this._isClientHealthyIdle(client)) {
        this._allClients.delete(client);
        this._quitTracked(client);
        continue;
      }
      return client;
    }
    return null;
  }

  /**
   * Schedule the shared idle-connection reaper timer (avoids per-query `setTimeout`/`clearTimeout` churn).
   * @param {number} delayMs
   */
  _scheduleIdleSweep(delayMs) {
    if (this._idleSweepTimer) {
      clearTimeout(this._idleSweepTimer);
      this._idleSweepTimer = null;
    }
    if (this._closed || this.config.idleTimeoutMs <= 0 || this._idle.length === 0) {
      return;
    }
    this._idleSweepTimer = setTimeout(() => {
      this._idleSweepTimer = null;
      this._runIdleSweep();
    }, Math.max(1, delayMs));
    if (typeof this._idleSweepTimer.unref === 'function') {
      this._idleSweepTimer.unref();
    }
  }

  /**
   * Evict idle clients that have exceeded `idleTimeoutMs` while respecting `config.min`.
   */
  _runIdleSweep() {
    if (this._closed || this.config.idleTimeoutMs <= 0 || this._idle.length === 0) {
      return;
    }
    const now = Date.now();
    const timeout = this.config.idleTimeoutMs;
    let nextRemaining = Infinity;
    let i = 0;
    while (i < this._idle.length) {
      const client = this._idle[i];
      const age = now - client._idleSince;
      if (age >= timeout && this._allClients.size > this.config.min) {
        this._idle.splice(i, 1);
        this._allClients.delete(client);
        this._quitTracked(client);
        continue;
      }
      const remaining = timeout - age;
      if (remaining > 0 && remaining < nextRemaining) {
        nextRemaining = remaining;
      } else if (remaining <= 0 && nextRemaining === Infinity) {
        nextRemaining = timeout;
      }
      i++;
    }
    if (this._idle.length > 0 && nextRemaining < Infinity) {
      this._scheduleIdleSweep(nextRemaining);
    }
  }

  /**
   * Evict a broken/expired connection from the pool.
   * @param {MysqlWireClient} client
   */
  _evictClient(client) {
    const idx = this._idle.indexOf(client);
    if (idx !== -1) {
      this._idle.splice(idx, 1);
    }
    if (this._idle.length === 0 && this._idleSweepTimer) {
      clearTimeout(this._idleSweepTimer);
      this._idleSweepTimer = null;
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

    if (client._stmtCacheGeneration !== this._stmtCacheGeneration) {
      client._flushStatementCache();
      client._stmtCacheGeneration = this._stmtCacheGeneration;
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

    client._idleSince = Date.now();
    this._idle.push(client);
    if (!this._idleSweepTimer && this.config.idleTimeoutMs > 0) {
      this._scheduleIdleSweep(this.config.idleTimeoutMs);
    }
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
   * Roll back an uncommitted transaction on a wire client before returning it to the pool.
   * @param {MysqlWireClient} client
   * @returns {Promise<void>}
   */
  async _rollbackAndReturnClient(client) {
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
    this._returnIdleClient(client);
  }

  /**
   * Fast pooled execution directly on an idle `MysqlWireClient` without allocating a `MysqlConnection` wrapper.
   * @param {MysqlWireClient} client
   * @param {string} sql
   * @param {any[]} params
   * @param {QueryOptions} [opts]
   * @returns {Promise<QueryResult>}
   */
  async _runPooledOnClient(client, sql, params, opts) {
    try {
      return await client.query(sql, params, opts);
    } finally {
      if (
        this._closed ||
        client.broken ||
        client.closed ||
        client._pendingCommands > 0 ||
        client._hasUnreadData
      ) {
        this._evictClient(client);
      } else if (client.inTransaction) {
        await this._rollbackAndReturnClient(client);
      } else {
        this._returnIdleClient(client);
      }
    }
  }

  /**
   * Fallback pooled query path when no idle client is immediately available.
   * @param {string} sql
   * @param {any[]} params
   * @param {QueryOptions} [opts]
   * @returns {Promise<QueryResult>}
   */
  async _querySlow(sql, params, opts) {
    const conn = await this.acquireConnection(opts);
    try {
      return await conn.query(sql, params, opts);
    } finally {
      await this.releaseConnection(conn);
    }
  }

  /**
   * Execute a SQL query on a pooled connection.
   * @param {string} sql
   * @param {any[]} [params]
   * @param {QueryOptions} [opts]
   * @returns {Promise<QueryResult>}
   */
  query(sql, params = [], opts) {
    if (this._closed) {
      return Promise.reject(new Error('MysqlDriver has been closed'));
    }
    if (opts?.signal?.aborted) {
      return Promise.reject(toAbortError(opts.signal));
    }
    if (/** @type {any} */ (opts)?.acquireTimeoutMs !== undefined) {
      try {
        requireFiniteNumber('acquireTimeoutMs', /** @type {any} */ (opts).acquireTimeoutMs, 1);
      } catch (err) {
        return Promise.reject(err);
      }
    }
    const client = this._popHealthyIdleClient();
    if (client) {
      return this._runPooledOnClient(client, sql, params, opts);
    }
    return this._querySlow(sql, params, opts);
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

      if (this._idleSweepTimer) {
        clearTimeout(this._idleSweepTimer);
        this._idleSweepTimer = null;
      }
      this._idle.length = 0;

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
