// @ts-check
/**
 * Isomorphic runtime compatibility helpers (Browser + Node 22/24+).
 * Feature-detects Node 24 globals (`RegExp.escape`, `Error.isError`) with
 * tiny zero-dependency fallbacks and centralizes prototype-pollution guards.
 */

/** @type {ReadonlySet<string>} */
export const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Checks whether a property key is a prototype-pollution hazard.
 * @param {PropertyKey} key
 * @returns {boolean}
 */
export function isForbiddenKey(key) {
  return typeof key === 'string' && FORBIDDEN_KEYS.has(key);
}

/**
 * Safe `Object.hasOwn` wrapper.
 * @param {object} obj
 * @param {PropertyKey} key
 * @returns {boolean}
 */
export function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Defines a data property safely without invoking prototype setters (e.g. `__proto__`).
 * @param {Record<string, unknown>} target
 * @param {string} key
 * @param {unknown} value
 */
export function defineSafeProperty(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * Feature-detected `RegExp.escape` (Node 24+) with standard fallback.
 * @param {string} value
 * @returns {string}
 */
export function escapeRegExp(value) {
  const reCtor = /** @type {RegExpConstructor & { escape?: (s: string) => string }} */ (RegExp);
  if (typeof reCtor.escape === 'function') {
    return reCtor.escape(value);
  }
  return String(value).replace(/[\\^$.*+?()[\]{}|/\-]/g, '\\$&');
}

/**
 * Feature-detected `Error.isError` (Node 24+) with cross-realm fallback.
 * @param {unknown} value
 * @returns {value is Error}
 */
export function isError(value) {
  const errCtor = /** @type {ErrorConstructor & { isError?: (v: unknown) => v is Error }} */ (Error);
  if (typeof errCtor.isError === 'function') {
    return errCtor.isError(value);
  }
  return (
    value instanceof Error ||
    (typeof value === 'object' &&
      value !== null &&
      Object.prototype.toString.call(value) === '[object Error]')
  );
}

const REGEXP_SOURCE_GET = Object.getOwnPropertyDescriptor(RegExp.prototype, 'source')?.get;
const MAP_SIZE_GET = Object.getOwnPropertyDescriptor(Map.prototype, 'size')?.get;
const SET_SIZE_GET = Object.getOwnPropertyDescriptor(Set.prototype, 'size')?.get;
const ARRAYBUFFER_BYTELENGTH_GET = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  'byteLength',
)?.get;
const SHARED_ARRAYBUFFER_BYTELENGTH_GET =
  typeof SharedArrayBuffer !== 'undefined'
    ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')?.get
    : undefined;

/**
 * Cross-realm-safe `Date` check verified via internal `[[DateValue]]` slot (unspoofable).
 * @param {unknown} value
 * @returns {value is Date}
 */
export function isDate(value) {
  if (value instanceof Date) return true;
  if (typeof value !== 'object' || value === null) return false;
  if (Object.prototype.toString.call(value) !== '[object Date]') return false;
  try {
    Date.prototype.getTime.call(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads a Date's epoch timestamp safely across realms.
 * @param {Date} value
 * @returns {number}
 */
export function getDateTime(value) {
  return Date.prototype.getTime.call(value);
}

/**
 * Cross-realm-safe `RegExp` check verified via internal slot.
 * @param {unknown} value
 * @returns {value is RegExp}
 */
export function isRegExp(value) {
  if (value instanceof RegExp) return true;
  if (typeof value !== 'object' || value === null) return false;
  if (Object.prototype.toString.call(value) !== '[object RegExp]') return false;
  if (typeof REGEXP_SOURCE_GET !== 'function') return false;
  try {
    REGEXP_SOURCE_GET.call(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Cross-realm-safe `Map` check verified via internal slot.
 * @param {unknown} value
 * @returns {value is Map<unknown, unknown>}
 */
export function isMap(value) {
  if (value instanceof Map) return true;
  if (typeof value !== 'object' || value === null) return false;
  if (Object.prototype.toString.call(value) !== '[object Map]') return false;
  if (typeof MAP_SIZE_GET !== 'function') return false;
  try {
    MAP_SIZE_GET.call(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Cross-realm-safe `Set` check verified via internal slot.
 * @param {unknown} value
 * @returns {value is Set<unknown>}
 */
export function isSet(value) {
  if (value instanceof Set) return true;
  if (typeof value !== 'object' || value === null) return false;
  if (Object.prototype.toString.call(value) !== '[object Set]') return false;
  if (typeof SET_SIZE_GET !== 'function') return false;
  try {
    SET_SIZE_GET.call(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Cross-realm-safe `ArrayBuffer` check verified via internal slot.
 * @param {unknown} value
 * @returns {value is ArrayBuffer}
 */
export function isArrayBuffer(value) {
  if (value instanceof ArrayBuffer) return true;
  if (typeof value !== 'object' || value === null) return false;
  if (Object.prototype.toString.call(value) !== '[object ArrayBuffer]') return false;
  if (typeof ARRAYBUFFER_BYTELENGTH_GET !== 'function') return false;
  try {
    ARRAYBUFFER_BYTELENGTH_GET.call(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Cross-realm-safe `SharedArrayBuffer` check verified via internal slot.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSharedArrayBuffer(value) {
  if (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) return true;
  if (typeof value !== 'object' || value === null) return false;
  if (Object.prototype.toString.call(value) !== '[object SharedArrayBuffer]') return false;
  if (typeof SHARED_ARRAYBUFFER_BYTELENGTH_GET !== 'function') return false;
  try {
    SHARED_ARRAYBUFFER_BYTELENGTH_GET.call(value);
    return true;
  } catch {
    return false;
  }
}

const TEMPORAL_CONSTRUCTOR_NAMES = new Set([
  'Instant',
  'ZonedDateTime',
  'PlainDate',
  'PlainTime',
  'PlainDateTime',
  'PlainYearMonth',
  'PlainMonthDay',
  'Duration',
]);

/**
 * Detects genuine TC39 `Temporal.*` built-in value objects (e.g. `Temporal.Instant`,
 * `Temporal.PlainDate`) verified against real `globalThis.Temporal` constructor prototypes.
 * Rejects `Object.prototype`, `null`-prototype, own `Symbol.toStringTag` spoofs, and
 * environments where `globalThis.Temporal` is absent.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isTemporalObject(value) {
  if (typeof value !== 'object' || value === null) return false;
  const temporal = /** @type {Record<string, any> | undefined} */ (globalThis).Temporal;
  if (typeof temporal !== 'object' || temporal === null) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto === null || proto === Object.prototype) return false;
  if (hasOwn(value, Symbol.toStringTag)) return false;
  const tag = Object.prototype.toString.call(value);
  if (!tag.startsWith('[object Temporal.') || !tag.endsWith(']')) return false;
  const typeName = tag.slice('[object Temporal.'.length, -1);
  if (!TEMPORAL_CONSTRUCTOR_NAMES.has(typeName)) return false;
  const ctor = temporal[typeName];
  if (typeof ctor !== 'function' || !ctor.prototype || typeof ctor.prototype !== 'object') {
    return false;
  }
  if (proto !== ctor.prototype) return false;
  if (
    typeof ctor.prototype.toString === 'function' &&
    ctor.prototype.toString !== Object.prototype.toString
  ) {
    try {
      ctor.prototype.toString.call(value);
    } catch {
      return false;
    }
  }
  return true;
}

const DEFAULT_URL_PROTOCOLS = Object.freeze(['http:', 'https:']);
const HIERARCHICAL_URL_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:', 'ftp:']);
const URL_UNSAFE_CHARS_RE = /[\s\x00-\x1f\x7f]/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const HOST_PORT_RE = /^(?:localhost|[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+):\d+(?:[/?#]|$)/i;
const URL_TLD_RE = /^(?:[a-z]{2,}|xn--[a-z0-9-]{2,})$/i;

/**
 * Normalizes a protocol allowlist (accepting `'http'` or `'http:'`).
 * @param {readonly string[] | undefined} protocols
 * @returns {readonly string[]}
 */
function normalizeUrlProtocols(protocols) {
  if (!Array.isArray(protocols) || protocols.length === 0) {
    return DEFAULT_URL_PROTOCOLS;
  }
  return protocols.map((p) => {
    const lower = String(p).toLowerCase();
    return lower.endsWith(':') ? lower : `${lower}:`;
  });
}

/**
 * Shared safe URL validator for both `s.string().url()` and `@IsUrl()`.
 * Enforces an explicit protocol allowlist (defaulting to `http:` / `https:`),
 * requires exact `//` authority delimiters for hierarchical special schemes,
 * and rejects backslashes in the authority component to prevent WHATWG vs RFC 3986
 * parser-differential bypasses (e.g. `https://trusted.com\@evil.com`, `https:evil.com`).
 *
 * @param {string} val
 * @param {{ protocols?: readonly string[], require_tld?: boolean, require_protocol?: boolean }} [opts]
 * @returns {boolean}
 */
export function isValidUrl(val, opts = {}) {
  if (typeof val !== 'string' || val.length === 0 || URL_UNSAFE_CHARS_RE.test(val)) {
    return false;
  }
  const allowed = normalizeUrlProtocols(opts.protocols);
  const hasExplicitScheme = URL_SCHEME_RE.test(val) && !HOST_PORT_RE.test(val);
  let candidate = val;
  if (!hasExplicitScheme) {
    if (opts.require_protocol !== false) {
      return false;
    }
    if (val.startsWith('/') || val.startsWith('\\')) {
      return false;
    }
    const defaultScheme = allowed.find((p) => HIERARCHICAL_URL_PROTOCOLS.has(p));
    if (!defaultScheme) {
      return false;
    }
    candidate = `${defaultScheme}//${val}`;
  }

  const colonIdx = candidate.indexOf(':');
  if (colonIdx <= 0) {
    return false;
  }
  const rawScheme = candidate.slice(0, colonIdx + 1).toLowerCase();
  const afterScheme = candidate.slice(colonIdx + 1);
  if (HIERARCHICAL_URL_PROTOCOLS.has(rawScheme)) {
    if (!afterScheme.startsWith('//')) {
      return false;
    }
    const rest = afterScheme.slice(2);
    const authEnd = rest.search(/[/?#]/);
    const authority = authEnd === -1 ? rest : rest.slice(0, authEnd);
    if (authority.length === 0 || authority.includes('\\')) {
      return false;
    }
  } else if (afterScheme.startsWith('//')) {
    const rest = afterScheme.slice(2);
    const authEnd = rest.search(/[/?#]/);
    const authority = authEnd === -1 ? rest : rest.slice(0, authEnd);
    if (authority.includes('\\')) {
      return false;
    }
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return false;
  }
  const proto = parsed.protocol.toLowerCase();
  if (!allowed.includes(proto)) {
    return false;
  }
  if ((proto === 'http:' || proto === 'https:') && !parsed.hostname) {
    return false;
  }
  if (opts.require_tld === true) {
    if (parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')) {
      return false;
    }
    const host = parsed.hostname.endsWith('.') ? parsed.hostname.slice(0, -1) : parsed.hostname;
    const parts = host.split('.');
    if (
      parts.length < 2 ||
      parts.some((p) => p.length === 0) ||
      !URL_TLD_RE.test(parts[parts.length - 1])
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Checks whether a value is a non-null, non-array, non-built-in record object.
 * Accepts plain objects (`{}`), `Object.create(null)`, cross-realm plain objects, and DTO class instances,
 * while rejecting primitives, `null`, `Array`, `Date`, `RegExp`, `Map`, `Set`, `Temporal.*`,
 * TypedArrays/DataView (`ArrayBuffer.isView`), and `ArrayBuffer`/`SharedArrayBuffer` across realms.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isRecordObject(value) {
  if (typeof value !== 'object' || value === null) return false;
  if (Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) return true;
  if (
    isDate(value) ||
    isRegExp(value) ||
    isMap(value) ||
    isSet(value) ||
    isTemporalObject(value) ||
    ArrayBuffer.isView(value) ||
    isArrayBuffer(value) ||
    isSharedArrayBuffer(value)
  ) {
    return false;
  }
  return true;
}

const MAX_FORBIDDEN_SCAN_DEPTH = 64;
const MAX_FORBIDDEN_SCAN_NODES = 10_000;

/**
 * Cycle-safe, depth- and node-bounded recursive scanner for prototype-pollution own keys
 * (`__proto__`, `constructor`, `prototype`) across objects, arrays, collections, and binary views/buffers.
 *
 * Checks own forbidden keys in O(1) via `hasOwn` on every visited object (including arrays and
 * TypedArrays/ArrayBuffers) without allocating `Object.getOwnPropertyNames()` or iterating byte indices.
 *
 * @param {unknown} value
 * @param {{ addIssue: (issue: { path?: readonly (string | number)[], code?: string, message: string }) => void }} ctx
 * @param {{ maxDepth?: number, maxNodes?: number, basePath?: readonly (string | number)[], state?: { seen: WeakSet<object>, nodes: number, limitReported: boolean } }} [opts]
 * @returns {boolean} `true` if any forbidden key or traversal bound violation was detected
 */
export function scanForbiddenKeys(value, ctx, opts = {}) {
  if (value === null || typeof value !== 'object') return false;
  const maxDepth = opts.maxDepth ?? MAX_FORBIDDEN_SCAN_DEPTH;
  const maxNodes = opts.maxNodes ?? MAX_FORBIDDEN_SCAN_NODES;
  const rootPath = opts.basePath ?? [];
  const state = opts.state ?? { seen: new WeakSet(), nodes: 0, limitReported: false };

  /**
   * @param {unknown} val
   * @param {readonly (string | number)[]} relPath
   * @param {number} depth
   * @returns {boolean}
   */
  const walk = (val, relPath, depth) => {
    if (val === null || typeof val !== 'object') return false;
    if (state.seen.has(val)) return false;
    if (depth > maxDepth) {
      ctx.addIssue({
        path: relPath,
        code: 'max_depth',
        message: `Maximum nesting depth (${maxDepth}) exceeded`,
      });
      return true;
    }
    if (state.nodes >= maxNodes) {
      if (!state.limitReported) {
        state.limitReported = true;
        ctx.addIssue({
          path: relPath,
          code: 'max_depth',
          message: `Maximum traversal size (${maxNodes} objects) exceeded`,
        });
      }
      return true;
    }
    state.nodes++;
    state.seen.add(val);

    let found = false;
    for (const key of FORBIDDEN_KEYS) {
      if (hasOwn(val, key)) {
        found = true;
        ctx.addIssue({
          path: relPath.concat(key),
          code: 'forbidden_key',
          message: `Forbidden property key "${key}" is not allowed`,
        });
      }
    }
    if (found) {
      return true;
    }

    // Binary views and buffers: O(1) own-key check above is sufficient (never iterate byte indices)
    if (
      ArrayBuffer.isView(val) ||
      isArrayBuffer(val) ||
      isSharedArrayBuffer(val)
    ) {
      return false;
    }

    if (Array.isArray(val)) {
      const keys = Object.keys(val);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const n = Number(k);
        const seg = Number.isInteger(n) && n >= 0 && String(n) === k ? n : k;
        if (walk(/** @type {any} */ (val)[k], relPath.concat(seg), depth + 1)) {
          found = true;
        }
        if (state.nodes >= maxNodes && state.limitReported) return true;
      }
      return found;
    }

    if (isMap(val)) {
      let idx = 0;
      for (const [k, v] of Map.prototype.entries.call(val)) {
        if (walk(k, relPath.concat(idx), depth + 1)) found = true;
        if (state.nodes >= maxNodes && state.limitReported) return true;
        if (walk(v, relPath.concat(idx), depth + 1)) found = true;
        if (state.nodes >= maxNodes && state.limitReported) return true;
        idx++;
      }
      return found;
    }

    if (isSet(val)) {
      let idx = 0;
      for (const v of Set.prototype.values.call(val)) {
        if (walk(v, relPath.concat(idx), depth + 1)) found = true;
        if (state.nodes >= maxNodes && state.limitReported) return true;
        idx++;
      }
      return found;
    }

    if (isRecordObject(val)) {
      const keys = Object.keys(val);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (walk(/** @type {any} */ (val)[k], relPath.concat(k), depth + 1)) {
          found = true;
        }
        if (state.nodes >= maxNodes && state.limitReported) return true;
      }
      return found;
    }

    return false;
  };

  return walk(value, rootPath, 0);
}

/**
 * Checks whether a value is a plain object (`Object.prototype`, `null` prototype, or cross-realm plain object).
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isPlainObject(value) {
  if (!isRecordObject(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto === null || proto === Object.prototype) return true;
  return (
    Object.getPrototypeOf(proto) === null &&
    Object.prototype.toString.call(value) === '[object Object]'
  );
}

/**
 * Returns a human-readable type label for error messages.
 * @param {unknown} value
 * @returns {string}
 */
export function describeValueType(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'array';
  if (isDate(value)) {
    return Number.isNaN(getDateTime(value)) ? 'invalid date' : 'date';
  }
  if (typeof value === 'number' && Number.isNaN(value)) return 'NaN';
  return typeof value;
}

/**
 * Counts decimal places of a finite number (including scientific notation).
 * @param {number} num
 * @returns {number}
 */
export function countDecimals(num) {
  const str = String(num);
  const eIdx = str.search(/[eE]/);
  if (eIdx !== -1) {
    const base = str.slice(0, eIdx);
    const exp = Number(str.slice(eIdx + 1));
    const dot = base.indexOf('.');
    const frac = dot === -1 ? 0 : base.length - dot - 1;
    return Math.max(0, frac - exp);
  }
  const dot = str.indexOf('.');
  return dot === -1 ? 0 : str.length - dot - 1;
}

/**
 * Safely deep-clones non-primitive static default values so separate parses / DTO instances
 * never share mutable arrays, objects, or Dates, while always stripping prototype-pollution keys
 * (`__proto__`, `constructor`, `prototype`).
 * @template T
 * @param {T} val
 * @param {number} [depth=0]
 * @param {WeakMap<object, unknown>} [seen]
 * @returns {T}
 */
export function cloneDefaultValue(val, depth = 0, seen = new WeakMap()) {
  if (val === null || typeof val !== 'object' || depth > 64) {
    return val;
  }
  if (seen.has(val)) {
    return /** @type {any} */ (seen.get(val));
  }
  if (isDate(val)) {
    return /** @type {any} */ (new Date(getDateTime(val)));
  }
  if (isRegExp(val)) {
    return /** @type {any} */ (new RegExp(val.source, val.flags));
  }
  if (Array.isArray(val)) {
    /** @type {unknown[]} */
    const outArr = new Array(val.length);
    seen.set(val, outArr);
    for (let i = 0; i < val.length; i++) {
      if (i in val) {
        outArr[i] = cloneDefaultValue(val[i], depth + 1, seen);
      }
    }
    return /** @type {any} */ (outArr);
  }
  if (isMap(val)) {
    const outMap = new Map();
    seen.set(val, outMap);
    for (const [k, v] of Map.prototype.entries.call(val)) {
      outMap.set(cloneDefaultValue(k, depth + 1, seen), cloneDefaultValue(v, depth + 1, seen));
    }
    return /** @type {any} */ (outMap);
  }
  if (isSet(val)) {
    const outSet = new Set();
    seen.set(val, outSet);
    for (const v of Set.prototype.values.call(val)) {
      outSet.add(cloneDefaultValue(v, depth + 1, seen));
    }
    return /** @type {any} */ (outSet);
  }
  if (isPlainObject(val)) {
    const proto = Object.getPrototypeOf(val);
    /** @type {Record<string, unknown>} */
    const copy = proto === null ? Object.create(null) : {};
    seen.set(val, copy);
    for (const key of Object.keys(val)) {
      if (!isForbiddenKey(key)) {
        defineSafeProperty(copy, key, cloneDefaultValue(/** @type {any} */ (val)[key], depth + 1, seen));
      }
    }
    return /** @type {any} */ (copy);
  }
  if (
    typeof structuredClone === 'function' &&
    (ArrayBuffer.isView(val) || isArrayBuffer(val) || isSharedArrayBuffer(val))
  ) {
    try {
      return structuredClone(val);
    } catch {
      // Fallback for non-structuredCloneable objects
    }
  }
  /** @type {Record<string, unknown>} */
  const copy = {};
  seen.set(val, copy);
  for (const key of Object.keys(val)) {
    if (!isForbiddenKey(key)) {
      defineSafeProperty(copy, key, cloneDefaultValue(/** @type {any} */ (val)[key], depth + 1, seen));
    }
  }
  return /** @type {any} */ (copy);
}

/**
 * Converts a value into a JSON-serializable representation for descriptors.
 * Returns `undefined` when the value cannot be safely serialized (e.g. functions/symbols).
 * @param {unknown} value
 * @returns {unknown}
 */
export function toSerializableValue(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (isDate(value)) {
    const ms = getDateTime(value);
    return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => toSerializableValue(item));
  }
  if (isPlainObject(value)) {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const key of Object.keys(value)) {
      if (isForbiddenKey(key)) continue;
      const serialized = toSerializableValue(value[key]);
      if (serialized !== undefined) {
        defineSafeProperty(out, key, serialized);
      }
    }
    return out;
  }
  return undefined;
}
