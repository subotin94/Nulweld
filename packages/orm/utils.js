// @ts-check
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { types } from 'node:util';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Safe regex escaping using native Node 24 RegExp.escape when available.
 * @param {string} value
 * @returns {string}
 */
export function escapeRegExp(value) {
  const str = String(value);
  const nativeEscape = /** @type {any} */ (RegExp).escape;
  if (typeof nativeEscape === 'function') {
    return nativeEscape(str);
  }
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Cross-realm safe error check using native Node 24 Error.isError when available.
 * @param {unknown} value
 * @returns {value is Error}
 */
export function isError(value) {
  const nativeIsError = /** @type {any} */ (Error).isError;
  if (typeof nativeIsError === 'function') {
    return nativeIsError(value);
  }
  return value instanceof Error || Object.prototype.toString.call(value) === '[object Error]';
}

/**
 * Rejects prototype-pollution keys.
 * @param {string} key
 * @returns {string}
 */
export function assertSafeKey(key) {
  if (FORBIDDEN_KEYS.has(key)) {
    throw new TypeError(`Forbidden property key: "${key}"`);
  }
  return key;
}

/**
 * Checks whether a key is safe against prototype pollution.
 * @param {string} key
 * @returns {boolean}
 */
export function isSafeKey(key) {
  return typeof key === 'string' && !FORBIDDEN_KEYS.has(key);
}

/**
 * Converts camelCase or PascalCase identifier to snake_case.
 * @param {string} input
 * @returns {string}
 */
export function toSnakeCase(input) {
  if (!input) return '';
  return String(input)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase();
}

/**
 * Computes SHA-256 hex digest of a string.
 * @param {string} input
 * @returns {string}
 */
export function sha256(input) {
  return createHash('sha256').update(String(input), 'utf8').digest('hex');
}

/**
 * Generates an RFC 4122 UUIDv4 using node:crypto.
 * @returns {string}
 */
export function generateUuidV4() {
  return randomUUID();
}

// Monotonic state for RFC 9562 UUIDv7 (48-bit ms timestamp + 12-bit monotonic rand_a)
let lastUuidV7Ms = -1;
let lastUuidV7Seq = 0;

/**
 * Generates an RFC 9562 UUIDv7 (time-ordered, monotonic within the same millisecond).
 * Layout:
 *  - bits 0..47:  48-bit big-endian Unix epoch timestamp in milliseconds
 *  - bits 48..51: version = 0b0111 (7)
 *  - bits 52..63: 12-bit rand_a (seeded randomly per ms, incremented monotonically on same-ms calls)
 *  - bits 64..65: variant = 0b10
 *  - bits 66..127: 62-bit rand_b
 * @returns {string}
 */
export function generateUuidV7() {
  const bytes = randomBytes(16);
  let nowMs = Date.now();

  if (nowMs > lastUuidV7Ms) {
    lastUuidV7Ms = nowMs;
    lastUuidV7Seq = ((bytes[6] & 0x0f) << 8) | bytes[7];
  } else {
    // Same millisecond or clock went slightly backwards: increment 12-bit sequence
    lastUuidV7Seq = (lastUuidV7Seq + 1) & 0x0fff;
    if (lastUuidV7Seq === 0) {
      // Sequence wrapped within same ms: advance virtual timestamp by 1ms
      lastUuidV7Ms += 1;
    }
    nowMs = lastUuidV7Ms;
  }

  // Write 48-bit big-endian timestamp
  const high = Math.floor(nowMs / 0x100000000);
  const low = nowMs >>> 0;
  bytes[0] = (high >>> 8) & 0xff;
  bytes[1] = high & 0xff;
  bytes[2] = (low >>> 24) & 0xff;
  bytes[3] = (low >>> 16) & 0xff;
  bytes[4] = (low >>> 8) & 0xff;
  bytes[5] = low & 0xff;

  // Version 7 (0111) + 12-bit monotonic seq
  bytes[6] = 0x70 | ((lastUuidV7Seq >>> 8) & 0x0f);
  bytes[7] = lastUuidV7Seq & 0xff;

  // Variant RFC 4122/9562 (10xx xxxx)
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = bytes.toString('hex');
  return (
    hex.slice(0, 8) +
    '-' +
    hex.slice(8, 12) +
    '-' +
    hex.slice(12, 16) +
    '-' +
    hex.slice(16, 20) +
    '-' +
    hex.slice(20, 32)
  );
}

/**
 * Shallow-copies a plain object while rejecting prototype-pollution keys.
 * @template {Record<string, any>} T
 * @param {T | null | undefined} obj
 * @returns {Record<string, any>}
 */
export function toSafePlainObject(obj) {
  /** @type {Record<string, any>} */
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const key of Object.keys(obj)) {
    assertSafeKey(key);
    out[key] = obj[key];
  }
  return out;
}

/**
 * Formats a Date or ISO value to ISO-8601 string for database storage.
 * @param {unknown} value
 * @returns {string | null}
 */
export function toIsoTimestamp(value) {
  if (value === null || value === undefined) return null;
  if (types.isDate(value)) return Date.prototype.toISOString.call(value);
  if (typeof value === 'number') return new Date(value).toISOString();
  return String(value);
}

/**
 * Normalizes a Date-like value back to a Date object (or null).
 * @param {unknown} value
 * @returns {Date | null}
 */
export function fromIsoTimestamp(value) {
  if (value === null || value === undefined) return null;
  if (types.isDate(value)) {
    const ms = Date.prototype.getTime.call(value);
    if (Number.isNaN(ms)) return null;
    return value instanceof Date ? value : new Date(ms);
  }
  const d = new Date(/** @type {string | number} */ (value));
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Validates that a SQL savepoint / simple identifier only contains safe identifier characters.
 * @param {string} name
 * @returns {string}
 */
export function assertSafeIdentifier(name) {
  const str = String(name);
  if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(str)) {
    throw new Error(`Invalid SQL identifier: "${str}"`);
  }
  return assertSafeKey(str);
}

/**
 * Quotes a table name with optional schema qualification (e.g. `"analytics"."events"`).
 * @param {any} dialect
 * @param {string} tableName
 * @param {string | null | undefined} [schemaName]
 * @returns {string}
 */
export function quoteTableName(dialect, tableName, schemaName) {
  if (schemaName) {
    return `${dialect.quoteIdent(schemaName)}.${dialect.quoteIdent(tableName)}`;
  }
  return dialect.quoteIdent(tableName);
}

/**
 * Serializes a hydrated PK/FK value into a collision-free string key segment
 * suitable for JS Map/Set deduplication across bigint, Date, Buffer/Uint8Array, etc.
 * @param {unknown} v
 * @returns {string}
 */
export function serializePkPart(v) {
  if (typeof v === 'bigint') return `bigint:${v.toString()}`;
  if (types.isDate(v)) return `date:${Date.prototype.toISOString.call(v)}`;
  if (Buffer.isBuffer(v)) return `bin:${v.toString('hex')}`;
  if (ArrayBuffer.isView(v)) {
    return `bin:${Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('hex')}`;
  }
  return `${typeof v}:${String(v)}`;
}

const SAFE_NATIVE_TYPE_RE =
  /^[A-Za-z][A-Za-z0-9_]*(?:\s+[A-Za-z][A-Za-z0-9_]*)*(?:\([A-Za-z0-9_, ]+\)(?:\s+[A-Za-z][A-Za-z0-9_]*)*)?(?:\[\d*\])*$/;
const UNSAFE_NATIVE_TYPE_KEYWORDS_RE =
  /\b(DROP|DELETE|INSERT|UPDATE|SELECT|UNION|ALTER|CREATE|EXEC|EXECUTE|REFERENCES|CHECK|DEFAULT|CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|NULL|NOT)\b/i;

/**
 * Validates a dialect `nativeType` string against a safe SQL type allowlist pattern.
 * Prevents SQL injection via custom column `nativeType` overrides in DDL.
 * @param {string} nativeType
 * @returns {string}
 */
export function assertSafeNativeType(nativeType) {
  if (typeof nativeType !== 'string') {
    throw new TypeError('nativeType must be a non-empty string');
  }
  const trimmed = nativeType.trim();
  if (
    !trimmed ||
    trimmed.includes('\0') ||
    !SAFE_NATIVE_TYPE_RE.test(trimmed) ||
    UNSAFE_NATIVE_TYPE_KEYWORDS_RE.test(trimmed)
  ) {
    throw new RangeError(`Unsafe or invalid SQL nativeType: "${nativeType}"`);
  }
  return trimmed;
}
