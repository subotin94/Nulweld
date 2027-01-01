// @ts-check
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import { types } from 'node:util';
import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { PostgresDialect } from '../dialects/postgres-dialect.js';

const PG_PROTOCOL_VERSION = 196608; // 3.0 (0x00030000)
const PG_SSL_REQUEST_CODE = 80877103; // 0x04d2162f
const PG_CANCEL_REQUEST_CODE = 80877102; // 0x04d2162e
const MAX_MESSAGE_BYTES = 256 * 1024 * 1024; // 256 MiB safety bound
const PG_EPOCH_MS = Date.UTC(2000, 0, 1); // 946684800000
const MS_PER_DAY = 86_400_000;

import { normalizeTransactionOptions } from '../tx-options.js';

/**
 * Rich PostgreSQL wire-protocol error parsed from Backend `ErrorResponse` ('E').
 */
export class PostgresError extends Error {
  /**
   * @param {string} message
   * @param {Record<string, string | undefined>} [fields]
   */
  constructor(message, fields = {}) {
    super(message);
    this.name = 'PostgresError';
    /** @type {string | undefined} */
    this.severity = fields.severity;
    /** @type {string | undefined} */
    this.severityNonLocalized = fields.severityNonLocalized;
    /** @type {string | undefined} */
    this.code = fields.code;
    /** @type {string | undefined} */
    this.detail = fields.detail;
    /** @type {string | undefined} */
    this.hint = fields.hint;
    /** @type {string | undefined} */
    this.position = fields.position;
    /** @type {string | undefined} */
    this.internalPosition = fields.internalPosition;
    /** @type {string | undefined} */
    this.internalQuery = fields.internalQuery;
    /** @type {string | undefined} */
    this.where = fields.where;
    /** @type {string | undefined} */
    this.schema = fields.schema;
    /** @type {string | undefined} */
    this.table = fields.table;
    /** @type {string | undefined} */
    this.column = fields.column;
    /** @type {string | undefined} */
    this.dataType = fields.dataType;
    /** @type {string | undefined} */
    this.constraint = fields.constraint;
    /** @type {string | undefined} */
    this.file = fields.file;
    /** @type {string | undefined} */
    this.line = fields.line;
    /** @type {string | undefined} */
    this.routine = fields.routine;
  }
}

/**
 * @typedef {object} PostgresFieldInfo
 * @property {string} name
 * @property {number} tableOid
 * @property {number} columnAttrId
 * @property {number} dataTypeOid
 * @property {number} dataTypeSize
 * @property {number} typeModifier
 * @property {number} formatCode
 */

/**
 * @typedef {object} QueryResult
 * @property {Record<string, any>[]} rows
 * @property {number} rowCount
 * @property {number | string | bigint} [insertId]
 * @property {PostgresFieldInfo[]} [fields]
 */

/**
 * @typedef {object} QueryOptions
 * @property {AbortSignal} [signal]
 * @property {boolean} [extended]
 */

/**
 * @typedef {object} PostgresDriverConfig
 * @property {string} host
 * @property {number} port
 * @property {string} [socketPath]
 * @property {string} user
 * @property {string} password
 * @property {string} database
 * @property {string} applicationName
 * @property {false | 'prefer' | 'require'} sslMode
 * @property {Record<string, any>} sslOptions
 * @property {number} min
 * @property {number} max
 * @property {number} idleTimeoutMs
 * @property {number} acquireTimeoutMs
 * @property {number} connectTimeoutMs
 * @property {number} cancelGraceMs
 * @property {boolean} keepAlive
 * @property {Record<number, (raw: Buffer, formatCode: number) => any>} [typeParsers]
 * @property {(notice: PostgresError) => void} [onNotice]
 * @property {(notification: { processId: number, channel: string, payload: string }) => void} [onNotification]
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
    throw new RangeError(`Invalid PostgreSQL option "${name}": ${val}`);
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
    throw new RangeError(`Invalid PostgreSQL option "${name}": ${val}`);
  }
  return n;
}

/**
 * Parse a `postgres://` or `postgresql://` connection string into config fields.
 * @param {string} uri
 * @returns {Partial<PostgresDriverConfig>}
 */
export function parsePostgresConnectionString(uri) {
  /** @type {URL} */
  let url;
  let hasEmptyHost = false;
  try {
    url = new URL(uri);
  } catch {
    // Support standard libpq / CloudSQL Unix-socket URIs with credentials and empty host, e.g.:
    // postgresql://user:pass@/mydb?host=/cloudsql/proj:region:inst (brianc/node-postgres#3146)
    const emptyHostMatch = /^(postgres(?:ql)?:\/\/[^/?#]*@)(?=[/:?#]|$)/i.exec(uri);
    if (emptyHostMatch) {
      try {
        url = new URL(
          emptyHostMatch[1] + 'nulweld-empty-host.invalid' + uri.slice(emptyHostMatch[1].length)
        );
        hasEmptyHost = true;
      } catch {
        throw new TypeError(`Invalid PostgreSQL connection URL: ${redactConnectionUri(uri)}`);
      }
    } else {
      throw new TypeError(`Invalid PostgreSQL connection URL: ${redactConnectionUri(uri)}`);
    }
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error(`Unsupported PostgreSQL connection URL protocol: ${url.protocol}`);
  }
  /** @type {Partial<PostgresDriverConfig>} */
  const out = {};
  if (url.hostname && !hasEmptyHost) {
    out.host =
      url.hostname.startsWith('[') && url.hostname.endsWith(']')
        ? url.hostname.slice(1, -1)
        : url.hostname;
  }
  if (url.port) {
    const parsedPort = Number.parseInt(url.port, 10);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw new RangeError(`Invalid PostgreSQL port: ${url.port}`);
    }
    out.port = parsedPort;
  }
  if (url.username) out.user = decodeURIComponent(url.username);
  if (url.password) out.password = decodeURIComponent(url.password);
  const dbPath = url.pathname.replace(/^\/+/, '');
  if (dbPath) out.database = decodeURIComponent(dbPath);

  const sslmode = url.searchParams.get('sslmode');
  const sslParam = url.searchParams.get('ssl');
  if (sslmode !== null) {
    const mode = sslmode.toLowerCase();
    if (mode === 'disable') {
      out.sslMode = false;
    } else if (mode === 'prefer' || mode === 'allow') {
      out.sslMode = 'prefer';
      out.sslOptions = { rejectUnauthorized: false };
    } else if (mode === 'require') {
      out.sslMode = 'require';
      out.sslOptions = { rejectUnauthorized: false };
    } else if (mode === 'verify-ca' || mode === 'verify-full') {
      out.sslMode = 'require';
      out.sslOptions = { rejectUnauthorized: true };
    } else {
      throw new Error(`Unsupported PostgreSQL sslmode value: ${sslmode}`);
    }
  } else if (sslParam !== null) {
    const v = sslParam.toLowerCase();
    if (v === 'true' || v === '1') {
      out.sslMode = 'require';
      out.sslOptions = { rejectUnauthorized: true };
    } else if (v === 'false' || v === '0') {
      out.sslMode = false;
    } else {
      throw new Error(`Unsupported PostgreSQL ssl parameter value: ${sslParam}`);
    }
  }

  const appName = url.searchParams.get('application_name');
  if (appName) out.applicationName = appName;

  const portParam = url.searchParams.get('port');
  if (portParam !== null && portParam !== '' && out.port === undefined) {
    const parsedQueryPort = Number.parseInt(portParam, 10);
    if (!/^\d+$/.test(portParam) || !Number.isInteger(parsedQueryPort) || parsedQueryPort < 1 || parsedQueryPort > 65535) {
      throw new RangeError(`Invalid PostgreSQL port: ${portParam}`);
    }
    out.port = parsedQueryPort;
  }

  const hostParam = url.searchParams.get('host');
  if (hostParam) {
    if (hostParam.startsWith('/')) {
      const sockPort = out.port ?? 5432;
      out.socketPath = hostParam.includes('.s.PGSQL.')
        ? hostParam
        : `${hostParam.replace(/\/+$/, '')}/.s.PGSQL.${sockPort}`;
    } else if (!out.host) {
      out.host =
        hostParam.length > 2 && hostParam.startsWith('[') && hostParam.endsWith(']')
          ? hostParam.slice(1, -1)
          : hostParam;
    }
  }
  const socketPathParam = url.searchParams.get('socketPath');
  if (socketPathParam && !out.socketPath) {
    out.socketPath = socketPathParam;
  }

  const connectTimeout = url.searchParams.get('connect_timeout');
  if (connectTimeout) {
    const sec = Number(connectTimeout);
    if (Number.isFinite(sec) && sec > 0) out.connectTimeoutMs = sec * 1000;
  }

  const maxParam = url.searchParams.get('max') ?? url.searchParams.get('pool_max');
  if (maxParam) {
    const n = Number.parseInt(maxParam, 10);
    if (Number.isInteger(n) && n >= 1) out.max = n;
  }
  const minParam = url.searchParams.get('min') ?? url.searchParams.get('pool_min');
  if (minParam) {
    const n = Number.parseInt(minParam, 10);
    if (Number.isInteger(n) && n >= 0) out.min = n;
  }

  return out;
}

/**
 * Normalize driver constructor options.
 * @param {string | Record<string, any>} [options]
 * @returns {PostgresDriverConfig}
 */
function normalizeConfig(options = {}) {
  const opts = typeof options === 'string' ? { connectionString: options } : (options || {});
  const uri = opts.connectionString || opts.url;
  const parsed = typeof uri === 'string' && uri.length > 0 ? parsePostgresConnectionString(uri) : {};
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
      throw new Error(`Unsupported PostgreSQL ssl.mode value: ${opts.ssl.mode}`);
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
      `Unsupported PostgreSQL ssl option ${JSON.stringify(opts.ssl)}: expected true, false, or an options object ` +
        `such as { mode: 'require', ca, rejectUnauthorized }.`
    );
  }

  const port = requireFiniteInt('port', opts.port ?? parsed.port ?? 5432, 1, 65535);
  const max = requireFiniteInt('max', opts.max ?? pool.max ?? parsed.max ?? 10, 1);
  const rawMin = requireFiniteInt('min', opts.min ?? pool.min ?? parsed.min ?? 0, 0);
  const min = Math.min(max, rawMin);
  const idleTimeoutMs = requireFiniteNumber('idleTimeoutMs', opts.idleTimeoutMs ?? pool.idleTimeoutMs ?? 30_000, 0);
  const acquireTimeoutMs = requireFiniteNumber('acquireTimeoutMs', opts.acquireTimeoutMs ?? pool.acquireTimeoutMs ?? 10_000, 1);
  const connectTimeoutMs = requireFiniteNumber('connectTimeoutMs', opts.connectTimeoutMs ?? parsed.connectTimeoutMs ?? 10_000, 1);
  const cancelGraceMs = requireFiniteNumber('cancelGraceMs', opts.cancelGraceMs ?? 2_000, 1);

  return {
    host: String(opts.host ?? parsed.host ?? '127.0.0.1'),
    port,
    socketPath: opts.socketPath ? String(opts.socketPath) : parsed.socketPath,
    user: String(opts.user ?? opts.username ?? parsed.user ?? 'postgres'),
    password: String(opts.password ?? parsed.password ?? ''),
    database: String(opts.database ?? parsed.database ?? opts.user ?? opts.username ?? parsed.user ?? 'postgres'),
    applicationName: String(opts.applicationName ?? parsed.applicationName ?? 'nulweld-orm'),
    sslMode,
    sslOptions,
    min,
    max,
    idleTimeoutMs,
    acquireTimeoutMs,
    connectTimeoutMs,
    cancelGraceMs,
    keepAlive: opts.keepAlive !== false,
    typeParsers: opts.typeParsers,
    onNotice: typeof opts.onNotice === 'function' ? opts.onNotice : undefined,
    onNotification: typeof opts.onNotification === 'function' ? opts.onNotification : undefined,
  };
}

// ---------------------------------------------------------------------------
// Cryptographic helpers (MD5 + SCRAM-SHA-256)
// ---------------------------------------------------------------------------

/**
 * @param {Buffer | string} key
 * @param {Buffer | string} data
 * @returns {Buffer}
 */
function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

/**
 * @param {Buffer | string} data
 * @returns {Buffer}
 */
function sha256(data) {
  return crypto.createHash('sha256').update(data).digest();
}

/**
 * @param {Buffer} a
 * @param {Buffer} b
 * @returns {Buffer}
 */
function xorBuffers(a, b) {
  if (a.length !== b.length) {
    throw new Error('Cannot XOR buffers of unequal length');
  }
  const out = Buffer.allocUnsafe(a.length);
  for (let i = 0; i < a.length; i++) {
    out[i] = a[i] ^ b[i];
  }
  return out;
}

/**
 * Strictly decode canonical base64, rejecting invalid characters or non-canonical padding.
 * @param {string} b64
 * @returns {Buffer | null}
 */
function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || b64.length === 0 || b64.length % 4 !== 0) {
    return null;
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    return null;
  }
  const buf = Buffer.from(b64, 'base64');
  if (buf.toString('base64') !== b64) {
    return null;
  }
  return buf;
}

/**
 * Parse comma-separated `k=v` SCRAM attributes strictly (RFC 5802).
 * Rejects mandatory extensions (`m=`), duplicate keys, and malformed attributes.
 * @param {string} msg
 * @returns {Record<string, string>}
 */
function parseScramAttributes(msg) {
  /** @type {Record<string, string>} */
  const out = Object.create(null);
  if (!msg) return out;
  for (const part of msg.split(',')) {
    const eq = part.indexOf('=');
    if (eq !== 1 || !/^[A-Za-z]$/.test(part[0])) {
      throw new Error(`Malformed SCRAM-SHA-256 attribute: ${part}`);
    }
    const key = part[0];
    if (key === 'm') {
      throw new Error('SCRAM-SHA-256 mandatory extension (m=) is not supported');
    }
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      throw new Error(`Duplicate SCRAM-SHA-256 attribute: ${key}`);
    }
    out[key] = part.slice(2);
  }
  return out;
}

/**
 * Compute PostgreSQL MD5 password digest: `'md5' + md5(md5(password + user) + salt)`.
 * @param {string} user
 * @param {string} password
 * @param {Buffer} salt
 * @returns {string}
 */
function computePgMd5Password(user, password, salt) {
  const inner = crypto
    .createHash('md5')
    .update(password, 'utf8')
    .update(user, 'utf8')
    .digest('hex');
  const outer = crypto
    .createHash('md5')
    .update(inner, 'ascii')
    .update(salt)
    .digest('hex');
  return 'md5' + outer;
}

// ---------------------------------------------------------------------------
// OID Type Decoders & Array Parser
// ---------------------------------------------------------------------------

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

/**
 * Decode 64-bit signed integer string to `number` if safe, else `bigint`.
 * @param {string} str
 * @returns {number | bigint}
 */
function decodeInt8String(str) {
  const bi = BigInt(str);
  if (bi >= MIN_SAFE_BIGINT && bi <= MAX_SAFE_BIGINT) {
    return Number(bi);
  }
  return bi;
}

/**
 * Decode PostgreSQL `bytea` text representation (`\x...` hex or legacy escape format).
 * @param {string} str
 * @returns {Buffer}
 */
function decodeByteaText(str) {
  if (str.startsWith('\\x') || str.startsWith('\\X')) {
    return Buffer.from(str.slice(2), 'hex');
  }
  /** @type {number[]} */
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    if (ch === 0x5c /* \ */) {
      if (str.charCodeAt(i + 1) === 0x5c) {
        bytes.push(0x5c);
        i++;
      } else {
        const oct = str.slice(i + 1, i + 4);
        bytes.push(Number.parseInt(oct, 8));
        i += 3;
      }
    } else {
      bytes.push(ch & 0xff);
    }
  }
  return Buffer.from(bytes);
}

/**
 * Format a 16-byte binary UUID as canonical lowercase RFC 4122 string.
 * @param {Buffer} buf
 * @returns {string}
 */
function decodeBinaryUuid(buf) {
  const hex = buf.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Parse a PostgreSQL `date`, `timestamp`, or `timestamptz` string into a JS `Date`.
 * Supports years < 100, `BC` suffixes, and sub-minute LMT timezone offsets (`+HH:MM:SS`).
 * @param {string} str
 * @param {boolean} isDateOnly
 * @returns {Date | number}
 */
function decodePgDate(str, isDateOnly) {
  if (str === 'infinity') return Infinity;
  if (str === '-infinity') return -Infinity;

  let s = str.trim();
  let isBc = false;
  if (/\s+BC$/i.test(s)) {
    isBc = true;
    s = s.replace(/\s+BC$/i, '');
  }

  const m =
    /^(\d{1,6})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?)?(?:(Z)|([+-])(\d{2})(?::?(\d{2})(?::(\d{2}))?)?)?$/i.exec(
      s
    );
  if (!m) {
    return new Date(str);
  }

  let year = Number(m[1]);
  if (isBc) {
    year = 1 - year;
  }
  const month = Number(m[2]) - 1;
  const day = Number(m[3]);
  const hour = isDateOnly || !m[4] ? 0 : Number(m[4]);
  const min = isDateOnly || !m[5] ? 0 : Number(m[5]);
  const sec = isDateOnly || !m[6] ? 0 : Number(m[6]);
  const ms = isDateOnly || !m[7] ? 0 : Number(m[7].padEnd(3, '0').slice(0, 3));

  const d = new Date(0);
  d.setUTCFullYear(year, month, day);
  d.setUTCHours(hour, min, sec, ms);

  if (!isDateOnly && m[9]) {
    const sign = m[9] === '-' ? -1 : 1;
    const tzH = Number(m[10]);
    const tzM = m[11] ? Number(m[11]) : 0;
    const tzS = m[12] ? Number(m[12]) : 0;
    const offsetMs = sign * (tzH * 3600 + tzM * 60 + tzS) * 1000;
    d.setTime(d.getTime() - offsetMs);
  }
  return d;
}

const MAX_PG_ARRAY_DEPTH = 64;

/**
 * Parse a PostgreSQL 1D or multi-dimensional nested array text literal
 * (e.g. `{1,2,NULL,4}`, `{"a,b","c\"d",NULL}`, or `{{1,2},{3,NULL}}`).
 * @template T
 * @param {string} text
 * @param {(item: string) => T} parseElem
 * @returns {any[]}
 */
export function parsePgArray(text, parseElem) {
  let src = text;
  // Strip optional explicit lower-bound prefix like `[1:3]={...}` or `[1:2][1:3]={{...}}`
  if (src.startsWith('[')) {
    const eqIdx = src.indexOf('=');
    if (eqIdx !== -1) src = src.slice(eqIdx + 1);
  }
  if (!src.startsWith('{') || !src.endsWith('}')) {
    throw new Error(`Invalid PostgreSQL array literal: ${text}`);
  }

  /**
   * @param {number} pos
   * @param {number} depth
   * @returns {{ value: any[], nextPos: number }}
   */
  const parseLevel = (pos, depth) => {
    if (depth > MAX_PG_ARRAY_DEPTH) {
      throw new Error('PostgreSQL array nesting depth exceeded maximum limit');
    }
    if (src[pos] !== '{') {
      throw new Error(`Invalid PostgreSQL array literal: ${text}`);
    }
    pos++; // skip '{'
    /** @type {any[]} */
    const out = [];
    if (src[pos] === '}') {
      return { value: out, nextPos: pos + 1 };
    }

    while (pos < src.length) {
      if (src[pos] === '{') {
        const sub = parseLevel(pos, depth + 1);
        out.push(sub.value);
        pos = sub.nextPos;
      } else if (src[pos] === '"') {
        pos++; // opening quote
        let val = '';
        let closed = false;
        while (pos < src.length) {
          const ch = src[pos];
          if (ch === '\\') {
            pos++;
            if (pos >= src.length) {
              throw new Error(`Invalid PostgreSQL array literal: ${text}`);
            }
            val += src[pos++];
          } else if (ch === '"') {
            pos++; // closing quote
            closed = true;
            break;
          } else {
            val += ch;
            pos++;
          }
        }
        if (!closed) {
          throw new Error(`Invalid PostgreSQL array literal: ${text}`);
        }
        out.push(parseElem(val));
      } else {
        const start = pos;
        while (pos < src.length && src[pos] !== ',' && src[pos] !== '}') {
          pos++;
        }
        const token = src.slice(start, pos);
        if (token.length === 0) {
          throw new Error(`Invalid PostgreSQL array literal: ${text}`);
        }
        if (token.toUpperCase() === 'NULL') {
          out.push(null);
        } else {
          out.push(parseElem(token));
        }
      }

      if (src[pos] === ',') {
        pos++;
        if (pos >= src.length || src[pos] === '}') {
          throw new Error(`Invalid PostgreSQL array literal: ${text}`);
        }
      } else if (src[pos] === '}') {
        return { value: out, nextPos: pos + 1 };
      } else {
        throw new Error(`Invalid PostgreSQL array literal: ${text}`);
      }
    }
    throw new Error(`Invalid PostgreSQL array literal: ${text}`);
  };

  const parsed = parseLevel(0, 0);
  if (parsed.nextPos !== src.length) {
    throw new Error(`Invalid PostgreSQL array literal: ${text}`);
  }
  return parsed.value;
}

/**
 * JSON.parse reviver that strips prototype-pollution keys from decoded PostgreSQL JSON/JSONB wire values.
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
 * Decode a single PostgreSQL field value by OID and format code.
 * @param {number} oid
 * @param {Buffer} raw
 * @param {number} formatCode 0 = text, 1 = binary
 * @param {Record<number, (raw: Buffer, formatCode: number) => any>} [customParsers]
 * @returns {any}
 */
export function decodePgValue(oid, raw, formatCode, customParsers) {
  if (customParsers && typeof customParsers[oid] === 'function') {
    return customParsers[oid](raw, formatCode);
  }

  // Binary format decoding
  if (formatCode === 1) {
    switch (oid) {
      case 16: // bool
        if (raw.length < 1) throw new Error('Truncated PostgreSQL binary bool');
        return raw[0] !== 0;
      case 17: // bytea
        return Buffer.from(raw);
      case 21: // int2
        if (raw.length < 2) throw new Error('Truncated PostgreSQL binary int2');
        return raw.readInt16BE(0);
      case 23: // int4
        if (raw.length < 4) throw new Error('Truncated PostgreSQL binary int4');
        return raw.readInt32BE(0);
      case 20: { // int8
        if (raw.length < 8) throw new Error('Truncated PostgreSQL binary int8');
        const bi = raw.readBigInt64BE(0);
        return bi >= MIN_SAFE_BIGINT && bi <= MAX_SAFE_BIGINT ? Number(bi) : bi;
      }
      case 700: // float4
        if (raw.length < 4) throw new Error('Truncated PostgreSQL binary float4');
        return raw.readFloatBE(0);
      case 701: // float8
        if (raw.length < 8) throw new Error('Truncated PostgreSQL binary float8');
        return raw.readDoubleBE(0);
      case 2950: // uuid
        if (raw.length < 16) throw new Error('Truncated PostgreSQL binary uuid');
        return decodeBinaryUuid(raw);
      case 1082: { // date (int32 days since 2000-01-01, negative for pre-2000)
        if (raw.length < 4) throw new Error('Truncated PostgreSQL binary date');
        const days = raw.readInt32BE(0);
        if (days === 0x7fffffff) return Infinity;
        if (days === -0x80000000) return -Infinity;
        return new Date(PG_EPOCH_MS + days * MS_PER_DAY);
      }
      case 1114: // timestamp
      case 1184: { // timestamptz (int64 microseconds since 2000-01-01T00:00:00Z)
        if (raw.length < 8) throw new Error('Truncated PostgreSQL binary timestamp');
        const us = raw.readBigInt64BE(0);
        if (us === 0x7fffffffffffffffn) return Infinity;
        if (us === -0x8000000000000000n) return -Infinity;
        const ms = us >= 0n ? us / 1000n : (us - 999n) / 1000n;
        return new Date(PG_EPOCH_MS + Number(ms));
      }
      case 3802: // jsonb (1-byte version prefix 0x01)
        if (raw.length < 1) throw new Error('Truncated PostgreSQL binary jsonb');
        if (raw[0] !== 0x01) {
          throw new Error(`Unsupported PostgreSQL binary jsonb version: ${raw[0]}`);
        }
        return JSON.parse(raw.subarray(1).toString('utf8'), safeJsonReviver);
      case 114: // json
        return JSON.parse(raw.toString('utf8'), safeJsonReviver);
      default:
        return Buffer.from(raw);
    }
  }

  // Text format decoding
  const str = raw.toString('utf8');
  switch (oid) {
    case 16: // bool
      return str === 't' || str === 'true' || str === '1';
    case 21: // int2
    case 23: // int4
      return Number.parseInt(str, 10);
    case 20: // int8
      return decodeInt8String(str);
    case 700: // float4
    case 701: // float8
      return Number.parseFloat(str);
    case 1700: // numeric / decimal (exact string preservation)
      return str;
    case 25: // text
    case 1043: // varchar
    case 1042: // bpchar
    case 19: // name
    case 18: // char
    case 2950: // uuid
      return str;
    case 114: // json
    case 3802: // jsonb
      return JSON.parse(str, safeJsonReviver);
    case 17: // bytea
      return decodeByteaText(str);
    case 1082: // date
      return decodePgDate(str, true);
    case 1114: // timestamp
    case 1184: // timestamptz
      return decodePgDate(str, false);
    case 1000: // _bool
      return parsePgArray(str, (s) => s === 't' || s === 'true' || s === '1');
    case 1001: // _bytea
      return parsePgArray(str, decodeByteaText);
    case 1005: // _int2
    case 1007: // _int4
      return parsePgArray(str, (s) => Number.parseInt(s, 10));
    case 1016: // _int8
      return parsePgArray(str, decodeInt8String);
    case 1021: // _float4
    case 1022: // _float8
      return parsePgArray(str, (s) => Number.parseFloat(s));
    case 1182: // _date
      return parsePgArray(str, (s) => decodePgDate(s, true));
    case 1115: // _timestamp
    case 1185: // _timestamptz
      return parsePgArray(str, (s) => decodePgDate(s, false));
    case 199: // _json
    case 3807: // _jsonb
      return parsePgArray(str, (s) => JSON.parse(s, safeJsonReviver));
    case 1231: // _numeric
    case 1002: // _char
    case 1009: // _text
    case 1014: // _bpchar
    case 1015: // _varchar
    case 2951: // _uuid
      return parsePgArray(str, (s) => s);
    default:
      return str;
  }
}

// ---------------------------------------------------------------------------
// Wire Protocol Message Encoders & Decoders
// ---------------------------------------------------------------------------

/**
 * Recursively check whether an array contains any plain non-Array/non-Date object element.
 * @param {any[]} arr
 * @returns {boolean}
 */
function containsPlainObject(arr) {
  for (const item of arr) {
    if (
      item === null ||
      item === undefined ||
      types.isDate(item) ||
      Buffer.isBuffer(item) ||
      ArrayBuffer.isView(item) ||
      types.isArrayBuffer(item)
    ) {
      continue;
    }
    if (Array.isArray(item)) {
      if (containsPlainObject(item)) return true;
    } else if (typeof item === 'object') {
      return true;
    }
  }
  return false;
}

/**
 * Format a JS array (1D or nested multidimensional) into a PostgreSQL array text literal.
 * @param {any[]} arr
 * @returns {string}
 */
function formatPgArrayParam(arr) {
  const parts = arr.map((item) => {
    if (item === null || item === undefined) return 'NULL';
    if (Array.isArray(item)) return formatPgArrayParam(item);
    if (types.isDate(item)) {
      if (Number.isNaN(item.getTime())) {
        throw new RangeError('Cannot encode invalid Date parameter');
      }
      return '"' + item.toISOString() + '"';
    }
    if (Buffer.isBuffer(item)) {
      return '"\\\\x' + item.toString('hex') + '"';
    }
    if (ArrayBuffer.isView(item)) {
      return '"\\\\x' + Buffer.from(item.buffer, item.byteOffset, item.byteLength).toString('hex') + '"';
    }
    if (types.isArrayBuffer(item)) {
      return '"\\\\x' + Buffer.from(new Uint8Array(item)).toString('hex') + '"';
    }
    if (typeof item === 'boolean') return item ? 'true' : 'false';
    if (typeof item === 'number' || typeof item === 'bigint') return String(item);
    const s = String(item);
    return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  });
  return '{' + parts.join(',') + '}';
}

/**
 * Encode a JS parameter for PostgreSQL Extended Query `Bind`.
 * Never interpolates values into SQL strings.
 * @param {any} value
 * @returns {{ isNull: boolean, oid: number, format: number, bytes: Buffer | null }}
 */
function encodePgParameter(value) {
  if (value === null || value === undefined) {
    return { isNull: true, oid: 0, format: 0, bytes: null };
  }
  if (Buffer.isBuffer(value)) {
    return { isNull: false, oid: 17, format: 1, bytes: value };
  }
  if (ArrayBuffer.isView(value)) {
    return {
      isNull: false,
      oid: 17,
      format: 1,
      bytes: Buffer.from(value.buffer, value.byteOffset, value.byteLength),
    };
  }
  if (types.isArrayBuffer(value)) {
    return {
      isNull: false,
      oid: 17,
      format: 1,
      bytes: Buffer.from(new Uint8Array(value)),
    };
  }
  if (typeof value === 'boolean') {
    return { isNull: false, oid: 0, format: 0, bytes: Buffer.from(value ? 'true' : 'false', 'utf8') };
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    return { isNull: false, oid: 0, format: 0, bytes: Buffer.from(String(value), 'utf8') };
  }
  if (types.isDate(value)) {
    if (Number.isNaN(value.getTime())) {
      throw new RangeError('Cannot encode invalid Date parameter');
    }
    return { isNull: false, oid: 0, format: 0, bytes: Buffer.from(value.toISOString(), 'utf8') };
  }
  if (Array.isArray(value)) {
    const encoded = containsPlainObject(value) ? JSON.stringify(value) : formatPgArrayParam(value);
    return { isNull: false, oid: 0, format: 0, bytes: Buffer.from(encoded, 'utf8') };
  }
  if (typeof value === 'object') {
    return { isNull: false, oid: 0, format: 0, bytes: Buffer.from(JSON.stringify(value), 'utf8') };
  }
  return { isNull: false, oid: 0, format: 0, bytes: Buffer.from(String(value), 'utf8') };
}

/**
 * Build a framed Frontend message: `type (1) + len (4) + payload`.
 * @param {number} typeByte
 * @param {Buffer[]} chunks
 * @returns {Buffer}
 */
function buildMessage(typeByte, chunks) {
  let payloadLen = 0;
  for (const c of chunks) payloadLen += c.length;
  const totalLen = 1 + 4 + payloadLen;
  const out = Buffer.allocUnsafe(totalLen);
  out[0] = typeByte;
  out.writeInt32BE(4 + payloadLen, 1);
  let pos = 5;
  for (const c of chunks) {
    c.copy(out, pos);
    pos += c.length;
  }
  return out;
}

/**
 * @param {string} str
 * @returns {Buffer}
 */
function cstring(str) {
  if (typeof str !== 'string') {
    throw new TypeError('PostgreSQL wire string must be a string');
  }
  if (str.includes('\0')) {
    throw new TypeError('PostgreSQL wire string must not contain NUL (\\0) bytes');
  }
  const strBuf = Buffer.from(str, 'utf8');
  const out = Buffer.allocUnsafe(strBuf.length + 1);
  strBuf.copy(out, 0);
  out[strBuf.length] = 0;
  return out;
}

/**
 * @param {number} val
 * @returns {Buffer}
 */
function int16Buf(val) {
  const b = Buffer.allocUnsafe(2);
  b.writeInt16BE(val, 0);
  return b;
}

/**
 * @param {number} val
 * @returns {Buffer}
 */
function int32Buf(val) {
  const b = Buffer.allocUnsafe(4);
  b.writeInt32BE(val, 0);
  return b;
}

/**
 * Build `SSLRequest` packet.
 * @returns {Buffer}
 */
function buildSslRequest() {
  const buf = Buffer.allocUnsafe(8);
  buf.writeInt32BE(8, 0);
  buf.writeInt32BE(PG_SSL_REQUEST_CODE, 4);
  return buf;
}

/**
 * Build `CancelRequest` packet.
 * @param {number} processId
 * @param {number} secretKey
 * @returns {Buffer}
 */
function buildCancelRequest(processId, secretKey) {
  const buf = Buffer.allocUnsafe(16);
  buf.writeInt32BE(16, 0);
  buf.writeInt32BE(PG_CANCEL_REQUEST_CODE, 4);
  buf.writeInt32BE(processId, 8);
  buf.writeInt32BE(secretKey, 12);
  return buf;
}

/**
 * Build `StartupMessage` packet.
 * @param {PostgresDriverConfig} cfg
 * @returns {Buffer}
 */
function buildStartupMessage(cfg) {
  /** @type {Buffer[]} */
  const parts = [
    int32Buf(PG_PROTOCOL_VERSION),
    cstring('user'),
    cstring(cfg.user),
  ];
  if (cfg.database) {
    parts.push(cstring('database'), cstring(cfg.database));
  }
  parts.push(cstring('client_encoding'), cstring('UTF8'));
  if (cfg.applicationName) {
    parts.push(cstring('application_name'), cstring(cfg.applicationName));
  }
  parts.push(Buffer.from([0]));

  let bodyLen = 0;
  for (const p of parts) bodyLen += p.length;
  const out = Buffer.allocUnsafe(4 + bodyLen);
  out.writeInt32BE(4 + bodyLen, 0);
  let pos = 4;
  for (const p of parts) {
    p.copy(out, pos);
    pos += p.length;
  }
  return out;
}

/**
 * Build pipelined Extended Query messages: Parse + Bind + Describe(Portal) + Execute + Sync.
 * @param {string} sql
 * @param {any[]} params
 * @returns {Buffer}
 */
function buildExtendedQueryPipeline(sql, params) {
  if (params.length > 32767) {
    throw new RangeError(`PostgreSQL Extended Query supports at most 32767 parameters (received ${params.length})`);
  }
  const encoded = params.map(encodePgParameter);

  // 1. Parse ('P') unnamed statement ""
  /** @type {Buffer[]} */
  const parseParts = [
    Buffer.from([0]), // statement name ""
    cstring(sql),
    int16Buf(encoded.length),
  ];
  for (const p of encoded) {
    parseParts.push(int32Buf(p.oid));
  }
  const parseMsg = buildMessage(0x50 /* 'P' */, parseParts);

  // 2. Bind ('B') unnamed portal "" to unnamed statement ""
  /** @type {Buffer[]} */
  const bindParts = [
    Buffer.from([0]), // portal name ""
    Buffer.from([0]), // statement name ""
    int16Buf(encoded.length), // param format code count
  ];
  for (const p of encoded) {
    bindParts.push(int16Buf(p.format));
  }
  bindParts.push(int16Buf(encoded.length)); // param value count
  for (const p of encoded) {
    if (p.isNull || !p.bytes) {
      bindParts.push(int32Buf(-1));
    } else {
      bindParts.push(int32Buf(p.bytes.length), p.bytes);
    }
  }
  // Request all result columns in text format (1 format code = 0)
  bindParts.push(int16Buf(1), int16Buf(0));
  const bindMsg = buildMessage(0x42 /* 'B' */, bindParts);

  // 3. Describe ('D') portal ""
  const describeMsg = buildMessage(0x44 /* 'D' */, [Buffer.from([0x50 /* 'P' */, 0])]);

  // 4. Execute ('E') portal "", maxRows = 0 (unlimited)
  const executeMsg = buildMessage(0x45 /* 'E' */, [Buffer.from([0]), int32Buf(0)]);

  // 5. Sync ('S')
  const syncMsg = buildMessage(0x53 /* 'S' */, []);

  return Buffer.concat([parseMsg, bindMsg, describeMsg, executeMsg, syncMsg]);
}

/**
 * Parse a PostgreSQL `ErrorResponse` ('E') or `NoticeResponse` ('N') payload.
 * @param {Buffer} payload
 * @returns {PostgresError}
 */
function parseErrorResponse(payload) {
  /** @type {Record<string, string | undefined>} */
  const fields = {};
  let offset = 0;
  while (offset < payload.length) {
    const code = payload[offset++];
    if (code === 0) break;
    const nul = payload.indexOf(0, offset);
    const end = nul === -1 ? payload.length : nul;
    const val = payload.subarray(offset, end).toString('utf8');
    offset = end + 1;
    switch (code) {
      case 0x53: fields.severity = val; break;              // 'S'
      case 0x56: fields.severityNonLocalized = val; break;  // 'V'
      case 0x43: fields.code = val; break;                  // 'C'
      case 0x4d: fields.message = val; break;               // 'M'
      case 0x44: fields.detail = val; break;                // 'D'
      case 0x48: fields.hint = val; break;                  // 'H'
      case 0x50: fields.position = val; break;              // 'P'
      case 0x70: fields.internalPosition = val; break;      // 'p'
      case 0x71: fields.internalQuery = val; break;         // 'q'
      case 0x57: fields.where = val; break;                 // 'W'
      case 0x73: fields.schema = val; break;                // 's'
      case 0x74: fields.table = val; break;                 // 't'
      case 0x63: fields.column = val; break;                // 'c'
      case 0x64: fields.dataType = val; break;              // 'd'
      case 0x6e: fields.constraint = val; break;            // 'n'
      case 0x46: fields.file = val; break;                  // 'F'
      case 0x4c: fields.line = val; break;                  // 'L'
      case 0x52: fields.routine = val; break;               // 'R'
      default: break;
    }
  }
  return new PostgresError(fields.message || 'PostgreSQL error', fields);
}

/**
 * Parse a `RowDescription` ('T') payload.
 * @param {Buffer} payload
 * @returns {PostgresFieldInfo[]}
 */
function parseRowDescription(payload) {
  if (payload.length < 2) {
    throw new Error('Truncated PostgreSQL RowDescription message');
  }
  const count = payload.readInt16BE(0);
  if (count < 0) {
    throw new Error(`Invalid PostgreSQL RowDescription field count: ${count}`);
  }
  /** @type {PostgresFieldInfo[]} */
  const fields = [];
  let offset = 2;
  for (let i = 0; i < count; i++) {
    const nul = payload.indexOf(0, offset);
    if (nul === -1 || nul + 1 + 18 > payload.length) {
      throw new Error('Truncated PostgreSQL RowDescription field entry');
    }
    const name = payload.subarray(offset, nul).toString('utf8');
    offset = nul + 1;
    const tableOid = payload.readUInt32BE(offset); offset += 4;
    const columnAttrId = payload.readInt16BE(offset); offset += 2;
    const dataTypeOid = payload.readUInt32BE(offset); offset += 4;
    const dataTypeSize = payload.readInt16BE(offset); offset += 2;
    const typeModifier = payload.readInt32BE(offset); offset += 4;
    const formatCode = payload.readInt16BE(offset); offset += 2;
    fields.push({
      name,
      tableOid,
      columnAttrId,
      dataTypeOid,
      dataTypeSize,
      typeModifier,
      formatCode,
    });
  }
  return fields;
}

/**
 * Parse a `DataRow` ('D') payload into a plain row object (prototype-pollution safe).
 * @param {Buffer} payload
 * @param {PostgresFieldInfo[]} fields
 * @param {Record<number, (raw: Buffer, formatCode: number) => any>} [customParsers]
 * @returns {Record<string, any>}
 */
function parseDataRow(payload, fields, customParsers) {
  if (payload.length < 2) {
    throw new Error('Truncated PostgreSQL DataRow message');
  }
  const colCount = payload.readInt16BE(0);
  if (colCount < 0) {
    throw new Error(`Invalid PostgreSQL DataRow column count: ${colCount}`);
  }
  /** @type {Record<string, any>} */
  const row = {};
  let offset = 2;
  for (let i = 0; i < colCount; i++) {
    if (offset + 4 > payload.length) {
      throw new Error('Truncated PostgreSQL DataRow column length');
    }
    const len = payload.readInt32BE(offset);
    offset += 4;
    const field = fields[i];
    const colName = field ? field.name : `col_${i}`;
    let value;
    if (len === -1) {
      value = null;
    } else {
      if (len < 0 || offset + len > payload.length) {
        throw new Error(`Truncated PostgreSQL DataRow column payload (len=${len})`);
      }
      const slice = payload.subarray(offset, offset + len);
      offset += len;
      value = field
        ? decodePgValue(field.dataTypeOid, slice, field.formatCode, customParsers)
        : slice.toString('utf8');
    }
    Object.defineProperty(row, colName, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return row;
}

/**
 * Extract affected/returned row count from PostgreSQL `CommandComplete` tag.
 * @param {string} tag
 * @returns {number | null}
 */
function parseCommandTagRowCount(tag) {
  const m = /^(?:SELECT|INSERT\s+\d+|UPDATE|DELETE|MOVE|FETCH|COPY|MERGE)\s+(\d+)$/.exec(tag.trim());
  if (!m) return null;
  return Number.parseInt(m[1], 10);
}

/**
 * Create an AbortError from an AbortSignal.
 * @param {AbortSignal} signal
 * @returns {Error}
 */
function toAbortError(signal) {
  if (signal.reason instanceof Error) return signal.reason;
  const err = new Error(typeof signal.reason === 'string' ? signal.reason : 'PostgreSQL query aborted');
  err.name = 'AbortError';
  return err;
}

// ---------------------------------------------------------------------------
// Single Wire Connection (`PostgresWireClient`) + Pool Wrapper (`PostgresConnection`)
// ---------------------------------------------------------------------------

const FALLBACK_ERROR_HANDLER = Symbol('pgFallbackError');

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
   * Copy `n` bytes from the front of the queue without consuming them.
   * Caller must ensure `this.length >= n`.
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
 * Low-level single PostgreSQL v3.0 TCP/TLS wire connection.
 */
class PostgresWireClient extends EventEmitter {
  /**
   * @param {PostgresDriverConfig} config
   */
  constructor(config) {
    super();
    this.config = config;
    this._idleSince = 0;
    /** @type {net.Socket | tls.TLSSocket | null} */
    this.socket = null;
    this.isTls = false;
    this.connected = false;
    this.closed = false;
    this.broken = false;
    /** @type {'I' | 'T' | 'E'} */
    this.txStatus = 'I';
    /** @type {number} */
    this.backendProcessId = 0;
    /** @type {number} */
    this.backendSecretKey = 0;
    /** @type {Map<string, string>} */
    this.serverParams = new Map();

    // Streaming frame buffer (chunk queue avoids O(N²) concat)
    this._recvQueue = new ByteQueue();
    this._headerBuf = Buffer.allocUnsafe(5);

    // Track in-flight connect/TLS sockets so terminate() aborts handshakes immediately
    /** @type {Set<net.Socket | tls.TLSSocket>} */
    this._connectingSockets = new Set();

    // Startup handshake state
    /** @type {{ resolve: () => void, reject: (err: Error) => void, scram: any, authOk: boolean } | null} */
    this._startup = null;

    // Serialized query queue
    /** @type {Array<{ sql: string, params: any[], opts?: QueryOptions, resolve: (r: QueryResult) => void, reject: (e: Error) => void, cleanupQueuedAbort?: () => void }>} */
    this._queue = [];
    /** @type {{ fields: PostgresFieldInfo[], rows: Record<string, any>[], commandTag: string | null, error: Error | null, resolve: (r: QueryResult) => void, reject: (e: Error) => void, cleanupSignal?: () => void } | null} */
    this._active = null;
  }

  /**
   * Open TCP (+ optional TLS) socket and complete startup + auth handshake.
   * @returns {Promise<void>}
   */
  async connect() {
    const cfg = this.config;
    let timedOut = false;
    /** @type {Error | null} */
    let handoffError = null;
    /** @type {net.Socket | null} */
    let rawSocket = null;
    /** @type {tls.TLSSocket | null} */
    let activeTlsSocket = null;
    const timeoutErr = new Error(`PostgreSQL connection timed out after ${cfg.connectTimeoutMs}ms`);
    const recordHandoffError = (/** @type {Error} */ err) => {
      if (!handoffError) handoffError = err;
    };
    const connectTimer = setTimeout(() => {
      timedOut = true;
      this.broken = true;
      this.closed = true;
      this._failPending(timeoutErr);
      if (activeTlsSocket && !activeTlsSocket.destroyed) activeTlsSocket.destroy();
      if (this.socket && !this.socket.destroyed) this.socket.destroy();
      if (rawSocket && !rawSocket.destroyed) rawSocket.destroy();
    }, cfg.connectTimeoutMs);
    if (typeof connectTimer.unref === 'function') connectTimer.unref();

    try {
      rawSocket = await this._openTcpSocket((s) => {
        rawSocket = s;
        this._connectingSockets.add(s);
        ensureFallbackErrorListener(s, recordHandoffError);
      });
      if (timedOut) throw timeoutErr;
      if (this.closed) throw new Error('PostgreSQL connection closed');
      if (handoffError) throw handoffError;

      if (cfg.sslMode) {
        const accepted = await this._negotiateSsl(rawSocket);
        if (timedOut) throw timeoutErr;
        if (this.closed) throw new Error('PostgreSQL connection closed');
        if (handoffError) throw handoffError;
        if (accepted) {
          const tlsSock = await this._upgradeTls(rawSocket, (ts) => {
            activeTlsSocket = ts;
            this._connectingSockets.add(ts);
            ensureFallbackErrorListener(ts, recordHandoffError);
          });
          if (timedOut) {
            tlsSock.destroy();
            throw timeoutErr;
          }
          if (this.closed) {
            tlsSock.destroy();
            throw new Error('PostgreSQL connection closed');
          }
          if (handoffError) {
            tlsSock.destroy();
            throw handoffError;
          }
          this.socket = tlsSock;
          this.isTls = true;
        } else if (cfg.sslMode === 'require') {
          throw new Error('PostgreSQL server rejected SSL/TLS upgrade');
        } else {
          this.socket = rawSocket;
        }
      } else {
        this.socket = rawSocket;
      }

      if (this.socket.destroyed) {
        throw handoffError || new Error('PostgreSQL socket destroyed during handshake');
      }

      this._attachSocketListeners(this.socket);
      removeFallbackErrorListener(this.socket);
      // Keep a no-op error listener on rawSocket if wrapped in TLS so late underlying errors never crash Node
      if (this.isTls && rawSocket) {
        removeFallbackErrorListener(rawSocket);
        ensureFallbackErrorListener(rawSocket);
      }

      await new Promise((resolve, reject) => {
        if (timedOut) {
          reject(timeoutErr);
          return;
        }
        if (this.closed || this.broken) {
          reject(new Error('PostgreSQL connection closed'));
          return;
        }
        this._startup = { resolve: () => resolve(undefined), reject, scram: null, authOk: false };
        const startupMsg = buildStartupMessage(cfg);
        /** @type {net.Socket} */ (this.socket).write(startupMsg);
      });

      this.connected = true;
    } catch (err) {
      const finalErr = timedOut ? timeoutErr : (err instanceof Error ? err : new Error(String(err)));
      this.broken = true;
      this.closed = true;
      this._failPending(finalErr);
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
   * @param {(sock: net.Socket) => void} [onSocket]
   * @param {number} [timeoutMs]
   * @returns {Promise<net.Socket>}
   */
  _openTcpSocket(onSocket, timeoutMs) {
    const cfg = this.config;
    return new Promise((resolve, reject) => {
      const sock = cfg.socketPath
        ? net.createConnection({ path: cfg.socketPath })
        : net.createConnection({ host: cfg.host, port: cfg.port });
      if (onSocket) onSocket(sock);
      ensureFallbackErrorListener(sock);
      let settled = false;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let timer = null;
      if (typeof timeoutMs === 'number' && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          sock.destroy();
          reject(new Error(`PostgreSQL connection timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        sock.removeListener('connect', onConnect);
        sock.removeListener('error', onError);
        sock.removeListener('close', onClose);
      };

      const onConnect = () => {
        if (settled) return;
        settled = true;
        cleanup();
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
        cleanup();
        reject(err);
      };

      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('PostgreSQL TCP socket closed before connecting'));
      };

      sock.once('connect', onConnect);
      sock.once('error', onError);
      sock.once('close', onClose);
    });
  }

  /**
   * Send SSLRequest and read the 1-byte server reply ('S' or 'N').
   * @param {net.Socket} sock
   * @returns {Promise<boolean>}
   */
  _negotiateSsl(sock) {
    return new Promise((resolve, reject) => {
      let settled = false;
      /** @param {Buffer} chunk */
      const onData = (chunk) => {
        if (settled || chunk.length === 0) return;
        settled = true;
        cleanup();
        if (chunk.length > 1 || sock.readableLength > 0) {
          sock.destroy();
          reject(
            new Error(
              'PostgreSQL STARTTLS security violation: unsolicited pre-TLS plaintext data received after SSLRequest response'
            )
          );
          return;
        }
        const byte = chunk[0];
        if (byte === 0x53 /* 'S' */) {
          resolve(true);
        } else if (byte === 0x4e /* 'N' */) {
          resolve(false);
        } else {
          reject(new Error(`Unexpected PostgreSQL SSLRequest response byte: 0x${byte.toString(16)}`));
        }
      };
      /** @param {Error} err */
      const onError = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('PostgreSQL socket closed during SSL negotiation'));
      };
      const cleanup = () => {
        sock.removeListener('data', onData);
        sock.removeListener('error', onError);
        sock.removeListener('close', onClose);
      };
      sock.on('data', onData);
      sock.once('error', onError);
      sock.once('close', onClose);
      sock.write(buildSslRequest());
    });
  }

  /**
   * Upgrade TCP socket to TLS via `node:tls`.
   * @param {net.Socket} rawSocket
   * @param {(tlsSock: tls.TLSSocket) => void} [onTlsSocket]
   * @returns {Promise<tls.TLSSocket>}
   */
  _upgradeTls(rawSocket, onTlsSocket) {
    const cfg = this.config;
    return new Promise((resolve, reject) => {
      let settled = false;
      const tlsOpts = {
        socket: rawSocket,
        // `host` is what Node verifies the certificate against when no `servername` is set. Without it,
        // an IP target (no SNI) was checked against 'localhost': a cert valid only for localhost was
        // accepted for any IP, and a correct IP-SAN cert was rejected.
        host: cfg.socketPath ? undefined : cfg.host,
        servername: cfg.socketPath || net.isIP(cfg.host) ? undefined : cfg.host,
        ...cfg.sslOptions,
      };
      const tlsSock = tls.connect(tlsOpts);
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
        reject(new Error('PostgreSQL socket closed during TLS handshake'));
      };
      tlsSock.once('secureConnect', onSecure);
      tlsSock.once('error', onError);
      tlsSock.once('close', onClose);
    });
  }

  /**
   * Attach frame-parsing and lifecycle listeners to the active socket.
   * @param {net.Socket | tls.TLSSocket} sock
   */
  _attachSocketListeners(sock) {
    sock.on('data', (chunk) => {
      this._onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    sock.on('error', (err) => {
      this._handleSocketFailure(err);
    });
    sock.on('end', () => {
      if (!this.broken) {
        this._handleSocketFailure(new Error('PostgreSQL server closed the connection'));
      }
    });
    sock.on('close', () => {
      this.closed = true;
      if (!this.broken) {
        this.broken = true;
        this._failPending(new Error('PostgreSQL connection closed unexpectedly'));
        this.emit('broken');
      }
    });
  }

  /**
   * Append incoming TCP bytes and dispatch all complete v3.0 backend messages.
   * @param {Buffer} chunk
   */
  _onData(chunk) {
    this._recvQueue.push(chunk);

    while (this._recvQueue.length >= 5) {
      this._recvQueue.peekInto(this._headerBuf, 5);
      const type = this._headerBuf[0];
      const msgLen = this._headerBuf.readInt32BE(1);
      if (msgLen < 4 || msgLen > MAX_MESSAGE_BYTES) {
        this._handleSocketFailure(new Error(`Invalid PostgreSQL message length: ${msgLen}`));
        return;
      }
      const totalLen = 1 + msgLen;
      if (this._recvQueue.length < totalLen) {
        break;
      }
      const frame = this._recvQueue.consume(totalLen);
      const payload = frame.subarray(5);
      try {
        this._dispatchMessage(type, payload);
      } catch (err) {
        this._handleSocketFailure(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      if (this.broken || this.closed) return;
    }
  }

  /**
   * Dispatch one parsed PostgreSQL backend message.
   * @param {number} type
   * @param {Buffer} payload
   */
  _dispatchMessage(type, payload) {
    switch (type) {
      case 0x52: // 'R' Authentication
        this._handleAuth(payload);
        return;
      case 0x53: { // 'S' ParameterStatus
        const nul1 = payload.indexOf(0);
        if (nul1 !== -1) {
          const key = payload.subarray(0, nul1).toString('utf8');
          const nul2 = payload.indexOf(0, nul1 + 1);
          const val = payload.subarray(nul1 + 1, nul2 === -1 ? payload.length : nul2).toString('utf8');
          this.serverParams.set(key, val);
        }
        return;
      }
      case 0x4b: // 'K' BackendKeyData
        if (payload.length >= 8) {
          this.backendProcessId = payload.readInt32BE(0);
          this.backendSecretKey = payload.readInt32BE(4);
        }
        return;
      case 0x4e: { // 'N' NoticeResponse
        const notice = parseErrorResponse(payload);
        try {
          this.emit('notice', notice);
        } catch {
          // Isolate listener errors from wire protocol framing
        }
        if (this.config.onNotice) {
          try {
            this.config.onNotice(notice);
          } catch {
            // Isolate user callback errors so healthy connections are never torn down
          }
        }
        return;
      }
      case 0x41: { // 'A' NotificationResponse (Int32 pid + cstr channel + cstr payload)
        if (payload.length >= 4) {
          const processId = payload.readInt32BE(0);
          const nul1 = payload.indexOf(0, 4);
          const channel = payload.subarray(4, nul1 === -1 ? payload.length : nul1).toString('utf8');
          const payloadStart = nul1 === -1 ? payload.length : nul1 + 1;
          const nul2 = payload.indexOf(0, payloadStart);
          const msgPayload = payload.subarray(payloadStart, nul2 === -1 ? payload.length : nul2).toString('utf8');
          const notification = { processId, channel, payload: msgPayload };
          try {
            this.emit('notification', notification);
          } catch {
            // Isolate listener errors from wire protocol framing
          }
          if (this.config.onNotification) {
            try {
              this.config.onNotification(notification);
            } catch {
              // Isolate user callback errors so healthy connections are never torn down
            }
          }
        }
        return;
      }
      case 0x5a: { // 'Z' ReadyForQuery
        const statusChar = payload.length > 0 ? String.fromCharCode(payload[0]) : 'I';
        this.txStatus = statusChar === 'T' || statusChar === 'E' ? statusChar : 'I';
        if (this._startup) {
          const st = this._startup;
          this._startup = null;
          if (!st.authOk) {
            const err = new Error('PostgreSQL protocol violation: ReadyForQuery received before AuthenticationOk');
            this._handleSocketFailure(err);
            st.reject(err);
            return;
          }
          if (st.scram && !st.scram.verified) {
            const err = new Error('SCRAM-SHA-256 authentication incomplete: server signature was not verified');
            this._handleSocketFailure(err);
            st.reject(err);
            return;
          }
          st.resolve();
          return;
        }
        if (this._active) {
          const active = this._active;
          this._active = null;
          if (active.cleanupSignal) active.cleanupSignal();
          if (active.error) {
            active.reject(active.error);
          } else {
            const tagCount = active.commandTag ? parseCommandTagRowCount(active.commandTag) : null;
            const rowCount = tagCount !== null ? tagCount : active.rows.length;
            active.resolve({
              rows: active.rows,
              rowCount,
              fields: active.fields,
            });
          }
          this._pumpQueue();
        }
        return;
      }
      case 0x45: { // 'E' ErrorResponse
        const err = parseErrorResponse(payload);
        const sev = (err.severityNonLocalized || err.severity || '').toUpperCase();
        const isFatal = sev === 'FATAL' || sev === 'PANIC';
        if (this._startup) {
          const st = this._startup;
          this._startup = null;
          this.broken = true;
          this.socket?.destroy();
          st.reject(err);
          return;
        }
        if (!this._active || isFatal) {
          if (this._active && !this._active.error) {
            this._active.error = err;
          }
          this._handleSocketFailure(err);
          return;
        }
        // Non-fatal error on active query: wait for ReadyForQuery ('Z') so stream stays synchronized
        if (!this._active.error) {
          this._active.error = err;
        }
        return;
      }
      case 0x54: // 'T' RowDescription
        if (this._active) {
          this._active.fields = parseRowDescription(payload);
          this._active.rows = [];
          this._active.commandTag = null;
        }
        return;
      case 0x44: // 'D' DataRow
        if (this._active) {
          this._active.rows.push(parseDataRow(payload, this._active.fields, this.config.typeParsers));
        }
        return;
      case 0x43: { // 'C' CommandComplete
        if (this._active) {
          if (this._active.commandTag !== null) {
            this._active.fields = [];
            this._active.rows = [];
          }
          const nul = payload.indexOf(0);
          this._active.commandTag = payload.subarray(0, nul === -1 ? payload.length : nul).toString('utf8');
        }
        return;
      }
      case 0x47: // 'G' CopyInResponse
      case 0x48: // 'H' CopyOutResponse
      case 0x57: // 'W' CopyBothResponse
        this._handleSocketFailure(new Error('PostgreSQL COPY protocol is not supported'));
        return;
      case 0x31: // '1' ParseComplete
      case 0x32: // '2' BindComplete
      case 0x33: // '3' CloseComplete
      case 0x6e: // 'n' NoData
      case 0x49: // 'I' EmptyQueryResponse
      case 0x73: // 's' PortalSuspended
        return;
      default:
        return;
    }
  }

  /**
   * Handle Backend `Authentication` ('R') messages: Ok, Cleartext, MD5, SCRAM-SHA-256.
   * @param {Buffer} payload
   */
  _handleAuth(payload) {
    if (!this._startup) {
      this._handleSocketFailure(new Error('Unexpected PostgreSQL Authentication message after startup'));
      return;
    }
    if (this._startup.authOk) {
      this._failStartup(new Error('Unexpected PostgreSQL Authentication message after AuthenticationOk'));
      return;
    }
    if (payload.length < 4) {
      this._failStartup(new Error('Truncated PostgreSQL Authentication message'));
      return;
    }
    const authType = payload.readInt32BE(0);
    const sock = this.socket;
    if (!sock) return;

    if (authType === 0) {
      // AuthenticationOk
      if (this._startup.scram && !this._startup.scram.verified) {
        this._failStartup(new Error('SCRAM-SHA-256 protocol violation: AuthenticationOk before server signature verification'));
        return;
      }
      this._startup.authOk = true;
      return;
    }

    // Once SCRAM-SHA-256 has started, disallow downgrading or switching to non-SCRAM challenges
    if (this._startup.scram && authType !== 11 && authType !== 12) {
      this._failStartup(
        new Error(`Unexpected PostgreSQL authentication challenge (${authType}) during SCRAM-SHA-256 handshake`)
      );
      return;
    }

    if (authType === 3) {
      // AuthenticationCleartextPassword
      const msg = buildMessage(0x70 /* 'p' */, [cstring(this.config.password)]);
      sock.write(msg);
      return;
    }

    if (authType === 5) {
      // AuthenticationMD5Password (4-byte salt)
      if (payload.length < 8) {
        this._failStartup(new Error('Malformed PostgreSQL MD5 authentication challenge'));
        return;
      }
      const salt = payload.subarray(4, 8);
      const digest = computePgMd5Password(this.config.user, this.config.password, salt);
      const msg = buildMessage(0x70 /* 'p' */, [cstring(digest)]);
      sock.write(msg);
      return;
    }

    if (authType === 10) {
      // AuthenticationSASL: list of NUL-terminated mechanism names ending in empty string
      /** @type {string[]} */
      const mechanisms = [];
      let pos = 4;
      while (pos < payload.length) {
        const nul = payload.indexOf(0, pos);
        if (nul === -1 || nul === pos) break;
        mechanisms.push(payload.subarray(pos, nul).toString('utf8'));
        pos = nul + 1;
      }
      if (!mechanisms.includes('SCRAM-SHA-256')) {
        this._failStartup(
          new Error(`Server SASL mechanisms [${mechanisms.join(', ')}] do not include SCRAM-SHA-256`)
        );
        return;
      }
      const clientNonce = crypto.randomBytes(18).toString('base64');
      const gs2Header = 'n,,';
      const clientFirstMessageBare = `n=,r=${clientNonce}`;
      const clientFirstMessage = gs2Header + clientFirstMessageBare;
      const clientFirstBuf = Buffer.from(clientFirstMessage, 'utf8');

      this._startup.scram = {
        stage: 'initial',
        clientNonce,
        gs2Header,
        clientFirstMessageBare,
        expectedServerSignature: null,
        verified: false,
      };

      const saslInit = buildMessage(0x70 /* 'p' */, [
        cstring('SCRAM-SHA-256'),
        int32Buf(clientFirstBuf.length),
        clientFirstBuf,
      ]);
      sock.write(saslInit);
      return;
    }

    if (authType === 11) {
      // AuthenticationSASLContinue
      const scram = this._startup.scram;
      if (!scram || scram.stage !== 'initial') {
        this._failStartup(new Error('Unexpected AuthenticationSASLContinue message'));
        return;
      }
      const serverFirstMessage = payload.subarray(4).toString('utf8');
      /** @type {Record<string, string>} */
      let attrs;
      try {
        attrs = parseScramAttributes(serverFirstMessage);
      } catch (err) {
        this._failStartup(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      const serverNonce = attrs.r;
      const saltB64 = attrs.s;
      const iterStr = attrs.i;

      if (!serverNonce || !serverNonce.startsWith(scram.clientNonce) || serverNonce.length <= scram.clientNonce.length) {
        this._failStartup(new Error('SCRAM-SHA-256 invalid server nonce'));
        return;
      }
      if (!saltB64) {
        this._failStartup(new Error('SCRAM-SHA-256 missing salt'));
        return;
      }
      const salt = decodeStrictBase64(saltB64);
      if (!salt || salt.length < 8) {
        this._failStartup(new Error('SCRAM-SHA-256 invalid or too-short salt'));
        return;
      }
      if (!iterStr || !/^\d+$/.test(iterStr)) {
        this._failStartup(new Error(`SCRAM-SHA-256 invalid iteration count: ${iterStr}`));
        return;
      }
      const iterations = Number.parseInt(iterStr, 10);
      if (!Number.isInteger(iterations) || iterations < 4096 || iterations > 250_000) {
        this._failStartup(new Error(`SCRAM-SHA-256 iteration count out of bounds (4096..250000): ${iterStr}`));
        return;
      }

      scram.stage = 'computing';
      const normalizedPwd = Buffer.from(this.config.password.normalize('NFKC'), 'utf8');
      crypto.pbkdf2(normalizedPwd, salt, iterations, 32, 'sha256', (err, saltedPassword) => {
        if (this.broken || this.closed || !this._startup || this._startup.scram !== scram || !this.socket || this.socket.destroyed) {
          return;
        }
        if (err) {
          this._failStartup(err);
          return;
        }
        try {
          const clientKey = hmacSha256(saltedPassword, 'Client Key');
          const storedKey = sha256(clientKey);
          const channelBinding = Buffer.from(scram.gs2Header, 'utf8').toString('base64');
          const clientFinalWithoutProof = `c=${channelBinding},r=${serverNonce}`;
          const authMessage = `${scram.clientFirstMessageBare},${serverFirstMessage},${clientFinalWithoutProof}`;
          const clientSignature = hmacSha256(storedKey, authMessage);
          const clientProof = xorBuffers(clientKey, clientSignature);
          const serverKey = hmacSha256(saltedPassword, 'Server Key');
          scram.expectedServerSignature = hmacSha256(serverKey, authMessage);
          scram.stage = 'final';

          const clientFinalMessage = `${clientFinalWithoutProof},p=${clientProof.toString('base64')}`;
          const saslResp = buildMessage(0x70 /* 'p' */, [Buffer.from(clientFinalMessage, 'utf8')]);
          this.socket.write(saslResp);
        } catch (writeErr) {
          this._failStartup(writeErr instanceof Error ? writeErr : new Error(String(writeErr)));
        }
      });
      return;
    }

    if (authType === 12) {
      // AuthenticationSASLFinal
      const scram = this._startup.scram;
      if (!scram || scram.stage !== 'final' || !scram.expectedServerSignature) {
        this._failStartup(new Error('Unexpected AuthenticationSASLFinal message'));
        return;
      }
      const serverFinalMessage = payload.subarray(4).toString('utf8');
      /** @type {Record<string, string>} */
      let attrs;
      try {
        attrs = parseScramAttributes(serverFinalMessage);
      } catch (err) {
        this._failStartup(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      if (attrs.e) {
        this._failStartup(new Error(`SCRAM-SHA-256 server error: ${attrs.e}`));
        return;
      }
      if (!attrs.v) {
        this._failStartup(new Error('SCRAM-SHA-256 missing server signature'));
        return;
      }
      const receivedSig = decodeStrictBase64(attrs.v);
      const expectedSig = /** @type {Buffer} */ (scram.expectedServerSignature);
      if (!receivedSig || receivedSig.length !== expectedSig.length || !crypto.timingSafeEqual(receivedSig, expectedSig)) {
        this._failStartup(new Error('SCRAM-SHA-256 server signature verification failed'));
        return;
      }
      scram.verified = true;
      return;
    }

    this._failStartup(new Error(`Unsupported PostgreSQL authentication type: ${authType}`));
  }

  /**
   * @param {Error} err
   */
  _failStartup(err) {
    this.broken = true;
    this.socket?.destroy();
    if (this._startup) {
      const st = this._startup;
      this._startup = null;
      st.reject(err);
    }
  }

  /**
   * @param {Error} err
   */
  _handleSocketFailure(err) {
    if (this.broken) return;
    this.broken = true;
    this.socket?.destroy();
    this._failPending(err);
    this.emit('broken', err);
  }

  /**
   * @param {Error} err
   */
  _failPending(err) {
    if (this._startup) {
      const st = this._startup;
      this._startup = null;
      st.reject(err);
    }
    if (this._active) {
      const active = this._active;
      this._active = null;
      if (active.cleanupSignal) active.cleanupSignal();
      active.reject(active.error || err);
    }
    while (this._queue.length > 0) {
      const item = this._queue.shift();
      item?.cleanupQueuedAbort?.();
      item?.reject(err);
    }
  }

  /**
   * Execute a SQL query on this wire connection (serialized).
   * Uses Extended Query Protocol whenever `params.length > 0`.
   * @param {string} sql
   * @param {any[]} [params]
   * @param {QueryOptions} [opts]
   * @returns {Promise<QueryResult>}
   */
  query(sql, params = [], opts) {
    if (this.closed || this.broken || !this.socket) {
      return Promise.reject(new Error('PostgreSQL connection is closed'));
    }
    if (opts?.signal?.aborted) {
      return Promise.reject(toAbortError(opts.signal));
    }

    return new Promise((resolve, reject) => {
      /** @type {{ sql: string, params: any[], opts?: QueryOptions, resolve: (r: QueryResult) => void, reject: (e: Error) => void, cleanupQueuedAbort?: () => void }} */
      const entry = {
        sql,
        params: Array.isArray(params) ? params : [],
        opts,
        resolve,
        reject,
      };
      const signal = opts?.signal;
      if (signal) {
        const onQueuedAbort = () => {
          const idx = this._queue.indexOf(entry);
          if (idx !== -1) {
            this._queue.splice(idx, 1);
            reject(toAbortError(signal));
          }
        };
        signal.addEventListener('abort', onQueuedAbort, { once: true });
        entry.cleanupQueuedAbort = () => signal.removeEventListener('abort', onQueuedAbort);
      }
      this._queue.push(entry);
      this._pumpQueue();
    });
  }

  /**
   * Dequeue and send the next pending query when idle.
   */
  _pumpQueue() {
    if (this._active || this._queue.length === 0) return;
    if (this.closed || this.broken || !this.socket) {
      this._failPending(new Error('PostgreSQL connection is closed'));
      return;
    }

    const next = /** @type {NonNullable<typeof this._queue[0]>} */ (this._queue.shift());
    next.cleanupQueuedAbort?.();
    const signal = next.opts?.signal;
    if (signal?.aborted) {
      next.reject(toAbortError(signal));
      this._pumpQueue();
      return;
    }

    const useExtended = next.params.length > 0 || next.opts?.extended === true;
    /** @type {Buffer} */
    let wireBytes;
    try {
      wireBytes = useExtended
        ? buildExtendedQueryPipeline(next.sql, next.params)
        : buildMessage(0x51 /* 'Q' */, [cstring(next.sql)]);
    } catch (err) {
      next.reject(err instanceof Error ? err : new Error(String(err)));
      this._pumpQueue();
      return;
    }

    /** @type {() => void} */
    let cleanupSignal = () => {};
    if (signal) {
      /** @type {ReturnType<typeof setTimeout> | null} */
      let cancelTimer = null;
      const onAbort = () => {
        const abortErr = toAbortError(signal);
        if (!this.backendProcessId && !this.backendSecretKey) {
          this._handleSocketFailure(abortErr);
          return;
        }
        cancelTimer = setTimeout(() => {
          if (this._active && this._active.cleanupSignal === cleanupSignal) {
            this._handleSocketFailure(abortErr);
          }
        }, this.config.cancelGraceMs);
        if (typeof cancelTimer.unref === 'function') cancelTimer.unref();

        // Send out-of-band CancelRequest to PostgreSQL backend; destroy socket if cancel delivery fails
        this._sendCancelRequest().catch(() => {
          if (cancelTimer) {
            clearTimeout(cancelTimer);
            cancelTimer = null;
          }
          if (this._active && this._active.cleanupSignal === cleanupSignal) {
            this._handleSocketFailure(abortErr);
          }
        });
      };
      signal.addEventListener('abort', onAbort, { once: true });
      cleanupSignal = () => {
        signal.removeEventListener('abort', onAbort);
        if (cancelTimer) {
          clearTimeout(cancelTimer);
          cancelTimer = null;
        }
      };
    }

    this._active = {
      fields: [],
      rows: [],
      commandTag: null,
      error: null,
      resolve: next.resolve,
      reject: next.reject,
      cleanupSignal,
    };

    try {
      this.socket.write(wireBytes);
    } catch (err) {
      this._handleSocketFailure(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * Open an ephemeral TCP/TLS connection and transmit PostgreSQL `CancelRequest`.
   * @returns {Promise<void>}
   */
  async _sendCancelRequest() {
    if (!this.backendProcessId && !this.backendSecretKey) {
      throw new Error('PostgreSQL backend cancel key is not available');
    }
    const cfg = this.config;
    /** @type {net.Socket | null} */
    let rawCancelSock = null;
    /** @type {net.Socket | tls.TLSSocket | null} */
    let cancelSock = null;
    let timedOut = false;
    const timeoutErr = new Error(`PostgreSQL CancelRequest timed out after ${cfg.connectTimeoutMs}ms`);
    const connectTimer = setTimeout(() => {
      timedOut = true;
      if (cancelSock && !cancelSock.destroyed) cancelSock.destroy();
      if (rawCancelSock && !rawCancelSock.destroyed) rawCancelSock.destroy();
    }, cfg.connectTimeoutMs);
    if (typeof connectTimer.unref === 'function') connectTimer.unref();

    try {
      rawCancelSock = await this._openTcpSocket((s) => {
        rawCancelSock = s;
      }, cfg.connectTimeoutMs);
      if (timedOut) throw timeoutErr;
      cancelSock = rawCancelSock;

      if (cfg.sslMode || this.isTls) {
        const accepted = await this._negotiateSsl(rawCancelSock);
        if (timedOut) throw timeoutErr;
        if (accepted) {
          cancelSock = await this._upgradeTls(rawCancelSock, (ts) => {
            cancelSock = ts;
          });
          if (timedOut) throw timeoutErr;
          ensureFallbackErrorListener(rawCancelSock);
        } else if (cfg.sslMode === 'require' || this.isTls) {
          throw new Error('PostgreSQL server rejected SSL/TLS upgrade for CancelRequest');
        }
      }

      clearTimeout(connectTimer);
      const activeSock = cancelSock;
      const packet = buildCancelRequest(this.backendProcessId, this.backendSecretKey);
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(closeTimer);
          activeSock.removeListener('end', finish);
          activeSock.removeListener('close', finish);
          activeSock.removeListener('error', finish);
          resolve(undefined);
        };
        const closeTimer = setTimeout(finish, 500);
        if (typeof closeTimer.unref === 'function') closeTimer.unref();
        activeSock.once('end', finish);
        activeSock.once('close', finish);
        activeSock.once('error', finish);
        activeSock.resume();
        activeSock.end(packet);
      });
    } finally {
      clearTimeout(connectTimer);
      if (cancelSock && !cancelSock.destroyed) cancelSock.destroy();
      if (rawCancelSock && rawCancelSock !== cancelSock && !rawCancelSock.destroyed) {
        rawCancelSock.destroy();
      }
    }
  }

  /**
   * Gracefully send `Terminate` ('X') and close socket.
   * @returns {Promise<void>}
   */
  async terminate() {
    if (this.closed && !this.socket && this._connectingSockets.size === 0) return;
    this.closed = true;
    this.broken = true;
    this._failPending(new Error('PostgreSQL connection terminated'));
    for (const s of this._connectingSockets) {
      if (!s.destroyed) s.destroy();
    }
    this._connectingSockets.clear();
    const sock = this.socket;
    this.socket = null;
    if (sock && !sock.destroyed) {
      try {
        const term = buildMessage(0x58 /* 'X' */, []);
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
          sock.end(term);
        });
      } catch {
        sock.destroy();
      }
    }
  }
}

/**
 * Pooled PostgreSQL connection implementing `DriverConnection` + `[Symbol.asyncDispose]()`.
 */
export class PostgresConnection {
  /**
   * @param {PostgresDriver} driver
   * @param {PostgresWireClient} client
   */
  constructor(driver, client) {
    this._driver = driver;
    this._client = client;
    this._released = false;
  }

  /**
   * Transaction status reported by server `ReadyForQuery` ('I' | 'T' | 'E').
   * @returns {'I' | 'T' | 'E'}
   */
  get txStatus() {
    return this._client.txStatus;
  }

  /**
   * Ensure connection has not been released back to the pool.
   */
  _assertActive() {
    if (this._released) {
      throw new Error('Cannot use a PostgreSQL connection after it has been released');
    }
  }

  /**
   * Execute a query returning rows and rowCount.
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
   * @returns {Promise<{ rowCount: number, insertId?: number | string | bigint }>}
   */
  async execute(sql, params = [], opts) {
    const res = await this.query(sql, params, opts);
    return { rowCount: res.rowCount, insertId: res.insertId };
  }

  /**
   * Begin a transaction (`BEGIN`).
   * @param {{ isolationLevel?: string }} [opts]
   * @returns {Promise<void>}
   */
  async begin(opts) {
    this._assertActive();
    const { level, readOnly } = normalizeTransactionOptions(opts);
    const sql = ['BEGIN', level ? `ISOLATION LEVEL ${level}` : '', readOnly ? 'READ ONLY' : ''].filter(Boolean).join(' ');
    await this._client.query(sql);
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
   * Release this connection back to the owning driver pool.
   * @returns {Promise<void>}
   */
  async [Symbol.asyncDispose]() {
    if (!this._released) {
      await this._driver.releaseConnection(this);
    }
  }
}

// ---------------------------------------------------------------------------
// Pooled `PostgresDriver` implementing `DatabaseDriver`
// ---------------------------------------------------------------------------

/**
 * Zero-dependency PostgreSQL v3.0 wire-protocol database driver with connection pooling.
 */
export class PostgresDriver {
  /**
   * @param {string | Record<string, any>} [options]
   */
  constructor(options = {}) {
    this.config = normalizeConfig(options);
    this.dialect = new PostgresDialect();
    this._closed = false;
    this._connected = false;
    /** @type {Promise<void> | null} */
    this._connectPromise = null;
    /** @type {Promise<void> | null} */
    this._closePromise = null;

    /** @type {Set<PostgresWireClient>} */
    this._allClients = new Set();
    /** @type {Set<PostgresWireClient>} */
    this._pendingClients = new Set();
    /** @type {Set<Promise<void>>} */
    this._closingPromises = new Set();
    /** @type {PostgresWireClient[]} */
    this._idle = [];
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._idleSweepTimer = null;
    /** @type {Array<{ resolve: (c: PostgresConnection) => void, reject: (e: Error) => void, timer: ReturnType<typeof setTimeout>, cleanupSignal?: () => void, settled: boolean }>} */
    this._waiters = [];
    /** @type {Set<{ resolve: (c: PostgresConnection) => void, reject: (e: Error) => void, timer: ReturnType<typeof setTimeout>, cleanupSignal?: () => void, settled: boolean }>} */
    this._pendingWaiters = new Set();
    /** @type {number} */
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
   * Initialize the connection pool and verify connectivity.
   * @returns {Promise<void>}
   */
  async connect() {
    if (this._closed) {
      throw new Error('PostgresDriver has been closed');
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
              this._terminateTracked(client);
            }
            await Promise.allSettled(Array.from(this._closingPromises));
          }
          throw firstFailure.reason;
        }
        if (this._closed) {
          throw new Error('PostgresDriver has been closed');
        }
        this._connected = true;
      } finally {
        this._connectPromise = null;
      }
    })();
    return this._connectPromise;
  }

  /**
   * @returns {Promise<void>}
   */
  async _createAndPoolIdle() {
    const client = await this._createWireClient();
    if (this._closed) {
      this._evictClient(client);
      return;
    }
    this._returnIdleClient(client);
  }

  /**
   * Open and authenticate a new `PostgresWireClient`.
   * @returns {Promise<PostgresWireClient>}
   */
  async _createWireClient() {
    if (this._closed) {
      throw new Error('PostgresDriver has been closed');
    }
    this._creating++;
    const client = new PostgresWireClient(this.config);
    this._pendingClients.add(client);
    try {
      await client.connect();
      if (this._closed) {
        const p = client.terminate().catch(() => {});
        this._closingPromises.add(p);
        p.finally(() => this._closingPromises.delete(p));
        throw new Error('PostgresDriver has been closed');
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
   * Check whether a wire client is healthy and completely idle (no active/queued queries or open transaction).
   * @param {PostgresWireClient} client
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
      client.txStatus === 'I' &&
      client._active === null &&
      client._queue.length === 0
    );
  }

  /**
   * Track an async client termination promise so `close()` awaits full teardown.
   * @param {PostgresWireClient} client
   */
  _terminateTracked(client) {
    const p = client.terminate().catch(() => {});
    this._closingPromises.add(p);
    p.finally(() => this._closingPromises.delete(p));
  }

  /**
   * Pop a healthy idle client (LIFO), evicting any stale, broken, dirty, or busy clients.
   * @returns {PostgresWireClient | null}
   */
  _popHealthyIdleClient() {
    while (this._idle.length > 0) {
      const client = /** @type {PostgresWireClient} */ (this._idle.pop());
      if (!this._isClientHealthyIdle(client)) {
        this._allClients.delete(client);
        this._terminateTracked(client);
        continue;
      }
      return client;
    }
    return null;
  }

  /**
   * Schedule the shared idle-connection reaper timer (avoids per-query timer churn and
   * ensures connections that were protected by `min` are reaped once the pool grows above `min`).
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
        this._terminateTracked(client);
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
   * Remove a dead/broken client from tracking and wake any waiter if capacity freed up.
   * @param {PostgresWireClient} client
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
    this._terminateTracked(client);
    if (!this._closed) {
      this._fulfillWaiters();
    }
  }

  /**
   * Place a healthy client into the idle pool or hand it immediately to a queued waiter.
   * @param {PostgresWireClient} client
   */
  _returnIdleClient(client) {
    if (this._closed || !this._isClientHealthyIdle(client)) {
      this._evictClient(client);
      return;
    }

    if (this._waiters.length > 0) {
      while (this._waiters.length > 0) {
        const waiter = /** @type {NonNullable<typeof this._waiters[0]>} */ (this._waiters.shift());
        if (waiter.settled) continue;
        waiter.settled = true;
        clearTimeout(waiter.timer);
        waiter.cleanupSignal?.();
        waiter.resolve(new PostgresConnection(this, client));
        return;
      }
    }

    client._idleSince = Date.now();
    this._idle.push(client);
    if (!this._idleSweepTimer && this.config.idleTimeoutMs > 0) {
      this._scheduleIdleSweep(this.config.idleTimeoutMs);
    }
  }

  /**
   * Attempt to satisfy queued waiters when pool capacity becomes available.
   */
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
        waiter.resolve(new PostgresConnection(this, idleClient));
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
              waiter.reject(new Error('PostgresDriver has been closed'));
            } else {
              waiter.resolve(new PostgresConnection(this, client));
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
   * Borrow a `PostgresConnection` from the pool.
   * @param {{ signal?: AbortSignal, acquireTimeoutMs?: number }} [opts]
   * @returns {Promise<PostgresConnection>}
   */
  async acquireConnection(opts) {
    if (this._closed) {
      throw new Error('PostgresDriver has been closed');
    }
    const signal = opts?.signal;
    if (signal?.aborted) {
      throw toAbortError(signal);
    }
    const acquireTimeoutMs =
      opts?.acquireTimeoutMs !== undefined
        ? requireFiniteNumber('acquireTimeoutMs', opts.acquireTimeoutMs, 1)
        : this.config.acquireTimeoutMs;

    // Pop a healthy idle client (LIFO for cache warmth)
    const idleClient = this._popHealthyIdleClient();
    if (idleClient) {
      return new PostgresConnection(this, idleClient);
    }

    // Open a new connection if below pool max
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
        throw new Error('PostgresDriver has been closed');
      }
      return new PostgresConnection(this, client);
    }

    // Wait for a connection to be released up to acquireTimeoutMs
    return new Promise((resolve, reject) => {
      /** @type {{ resolve: (c: PostgresConnection) => void, reject: (e: Error) => void, timer: ReturnType<typeof setTimeout>, cleanupSignal?: () => void, settled: boolean }} */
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
          reject(new Error(`PostgreSQL pool acquire timed out after ${acquireTimeoutMs}ms`));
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
   * Release a borrowed `PostgresConnection` back to the pool.
   * Connections left with in-flight work, in a failed/open transaction state, or with broken sockets are evicted.
   * @param {PostgresConnection} conn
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
      client._active !== null ||
      client._queue.length > 0
    ) {
      this._evictClient(client);
      return;
    }
    if (client.txStatus !== 'I') {
      // Do not leak open or failed transactions to subsequent borrowers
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
   * Run a parameterized SQL query on a pooled connection.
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
   * @returns {Promise<{ rowCount: number, insertId?: number | string | bigint }>}
   */
  async execute(sql, params = [], opts) {
    const res = await this.query(sql, params, opts);
    return { rowCount: res.rowCount, insertId: res.insertId };
  }

  /**
   * Health-check connectivity with `SELECT 1`.
   * @returns {Promise<boolean>}
   */
  async ping() {
    if (this._closed) return false;
    try {
      await this.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Gracefully terminate all pooled and in-flight connections and reject all queued/shifted waiters.
   * @returns {Promise<void>}
   */
  async close() {
    if (this._closePromise) return this._closePromise;
    this._closePromise = (async () => {
      this._closed = true;
      this._connected = false;
      const closeErr = new Error('PostgresDriver closed');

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
      const teardowns = Array.from(clients, (c) => c.terminate().catch(() => {}));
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
 * Create a new `PostgresDriver` instance.
 * @param {string | Record<string, any>} [options]
 * @returns {PostgresDriver}
 */
export function createPostgresDriver(options = {}) {
  return new PostgresDriver(options);
}
