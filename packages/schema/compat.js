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

/**
 * Checks whether a value is a non-null, non-array, non-built-in record object.
 * Accepts plain objects (`{}`), `Object.create(null)`, and DTO class instances,
 * while rejecting primitives, `null`, `Array`, `Date`, `RegExp`, `Map`, `Set`.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isRecordObject(value) {
  if (typeof value !== 'object' || value === null) return false;
  if (Array.isArray(value)) return false;
  if (
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof Map ||
    value instanceof Set
  ) {
    return false;
  }
  return true;
}

/**
 * Checks whether a value is a plain object (`Object.prototype` or `null` prototype).
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isPlainObject(value) {
  if (!isRecordObject(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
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
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'invalid date' : 'date';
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
 * never share mutable arrays, objects, or Dates.
 * @template T
 * @param {T} val
 * @param {number} [depth=0]
 * @returns {T}
 */
export function cloneDefaultValue(val, depth = 0) {
  if (val === null || typeof val !== 'object' || depth > 64) {
    return val;
  }
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(val);
    } catch {
      // Fallback for non-structuredCloneable objects
    }
  }
  if (val instanceof Date) {
    return /** @type {any} */ (new Date(val.getTime()));
  }
  if (Array.isArray(val)) {
    return /** @type {any} */ (val.map((item) => cloneDefaultValue(item, depth + 1)));
  }
  /** @type {Record<string, unknown>} */
  const copy = {};
  for (const key of Object.keys(val)) {
    if (!isForbiddenKey(key)) {
      defineSafeProperty(copy, key, cloneDefaultValue(/** @type {any} */ (val)[key], depth + 1));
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
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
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
