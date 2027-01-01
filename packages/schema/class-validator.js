// @ts-check
/**
 * Zero-dependency `class-validator` & `class-transformer` style DTO decorators,
 * transformation, validation, and `@nulweld/schema` `ObjectSchema` compilation.
 *
 * Isomorphic (Browser + Node 22/24+), zero external dependencies, zero `reflect-metadata`.
 */

import {
  BaseSchema,
  OptionalSchema,
  PARSE_FAIL,
  cloneMeta,
  createChildContext,
  getActiveJsonSchemaCtx,
  isThenable,
  parseOk,
} from './base.js';
import {
  FORBIDDEN_KEYS,
  cloneDefaultValue,
  countDecimals,
  defineSafeProperty,
  describeValueType,
  getDateTime,
  hasOwn,
  isArrayBuffer,
  isDate,
  isError,
  isForbiddenKey,
  isMap,
  isRegExp,
  isSet,
  isSharedArrayBuffer,
  isTemporalObject,
  isValidUrl,
} from './compat.js';
import { ArraySchema, ObjectSchema, unwrapOptional } from './composites.js';
import { SchemaValidationError } from './errors.js';
import {
  BooleanSchema,
  DateSchema,
  EnumSchema,
  NumberSchema,
  StringSchema,
  UnknownSchema,
} from './primitives.js';

// ---------------------------------------------------------------------------
// Metadata Symbols & Internal Constants
// ---------------------------------------------------------------------------

/** Shared symbol storing own class-validator/transformer metadata on DTO constructors. */
export const CLASS_SCHEMA_SYMBOL = Symbol.for('nulweld.schema.class');

/** Optional parameter/property design-type metadata symbols emitted by compilers. */
const PARAM_TYPES_LOWER_SYM = Symbol.for('nulweld.paramtypes');
const PARAM_TYPES_CAMEL_SYM = Symbol.for('nulweld.paramTypes');
const DESIGN_TYPE_SYM = Symbol.for('nulweld.designType');

/** Internal non-enumerable symbol used to detect cycles & bound recursion depth. */
const MAX_NESTING_DEPTH = 64;

/** Maximum object/array graph nodes visited per validation/serialization call to block O(2^d) DAG blowups. */
const MAX_GRAPH_NODES = 100_000;

// Linear-time validation regexes (zero ReDoS)
const EMAIL_RE =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

const UUID_ALL_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_VERSION_RES = Object.freeze({
  '1': /^[0-9a-f]{8}-[0-9a-f]{4}-1[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  '2': /^[0-9a-f]{8}-[0-9a-f]{4}-2[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  '3': /^[0-9a-f]{8}-[0-9a-f]{4}-3[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  '4': /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  '5': /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  '6': /^[0-9a-f]{8}-[0-9a-f]{4}-6[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  '7': /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  '8': /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
});

const TRUTHY_STRINGS = new Set(['true', '1', 'yes', 'on']);
const FALSY_STRINGS = new Set(['false', '0', 'no', 'off']);

/**
 * @typedef {object} ValidationDecoratorOptions
 * @property {string | ((args: { property: string, value: unknown, constraints?: unknown[] }) => string)} [message]
 * @property {boolean} [each]
 * @property {readonly string[]} [groups]
 * @property {boolean} [always]
 */

/**
 * @typedef {object} ValidationRule
 * @property {string} name
 * @property {(value: unknown, obj: any, property: string) => boolean} validate
 * @property {(property: string, value: unknown) => string} defaultMessage
 * @property {ValidationDecoratorOptions['message']} [message]
 * @property {boolean} [each]
 * @property {readonly string[] | null} [groups]
 * @property {boolean} [always]
 * @property {string} [kind]
 * @property {any} [meta]
 */

/**
 * @typedef {object} TransformEntry
 * @property {(params: { value: unknown, obj: Record<string, unknown>, key: string }) => unknown} fn
 * @property {readonly string[] | null} [groups]
 * @property {boolean} [toPlainOnly]
 * @property {boolean} [toClassOnly]
 */

/**
 * @typedef {object} PropertyMeta
 * @property {ValidationRule[]} rules
 * @property {TransformEntry[]} transforms
 * @property {(() => any) | null} typeFn
 * @property {boolean} optional
 * @property {Array<{ groups: readonly string[] | null, always: boolean }>} optionalEntries
 * @property {boolean} nullable
 * @property {Array<{ groups: readonly string[] | null, always: boolean }>} nullableEntries
 * @property {boolean} defined
 * @property {Array<{ groups: readonly string[] | null, always: boolean }>} definedEntries
 * @property {boolean} hasDefault
 * @property {unknown} defaultValue
 * @property {boolean} expose
 * @property {string | null} exposeName
 * @property {readonly string[] | null} exposeGroups
 * @property {boolean} exclude
 * @property {boolean} excludeToPlainOnly
 * @property {boolean} excludeToClassOnly
 * @property {readonly string[] | null} excludeGroups
 * @property {{ each: boolean, message?: ValidationDecoratorOptions['message'], groups?: readonly string[] | null, always?: boolean } | null} validateNested
 */

/**
 * @typedef {object} ClassOwnMeta
 * @property {Record<string, PropertyMeta>} properties
 * @property {boolean} excludeClass
 * @property {boolean} excludeClassToPlainOnly
 * @property {boolean} excludeClassToClassOnly
 * @property {boolean} exposeClass
 * @property {number} version
 */

// ---------------------------------------------------------------------------
// Internal Utilities
// ---------------------------------------------------------------------------

/**
 * Resolves a decorator target (prototype or constructor) to the class constructor.
 * @param {any} target
 * @returns {Function}
 */
function resolveTargetCtor(target) {
  if (typeof target === 'function') return target;
  if (target && typeof target === 'object' && typeof target.constructor === 'function') {
    return target.constructor;
  }
  throw new TypeError('Decorator target must be a class constructor or prototype');
}

/**
 * Detects whether a zero-required-arg property decorator was called directly as `@IsString`
 * rather than as a factory `@IsString(...)`.
 * Exact prototype check prevents false positives on options objects, RegExps, arrays, etc.
 * @param {IArguments | any[]} args
 * @returns {boolean}
 */
function isDirectPropertyDecorator(args) {
  if (args.length < 2 || args.length > 3) return false;
  const target = args[0];
  const propKey = args[1];
  if (typeof propKey !== 'string' && typeof propKey !== 'symbol') return false;
  if (
    target &&
    typeof target === 'object' &&
    Object.prototype.hasOwnProperty.call(target, 'constructor') &&
    typeof target.constructor === 'function' &&
    target.constructor.prototype === target
  ) {
    return true;
  }
  if (typeof target === 'function' && target.prototype && target.prototype.constructor === target) {
    return args.length === 2 || args[2] === undefined || typeof args[2] === 'object';
  }
  return false;
}

/**
 * Detects whether a class-or-property decorator (`@Expose`, `@Exclude`) was called directly
 * on a class (`@Exclude class Foo {}`) or property (`@Exclude secret!: string`).
 * @param {IArguments | any[]} args
 * @returns {'class' | 'property' | null}
 */
function detectDirectClassOrPropertyDecorator(args) {
  if (args.length === 1 && typeof args[0] === 'function' && args[0].prototype?.constructor === args[0]) {
    return 'class';
  }
  if (isDirectPropertyDecorator(args)) {
    return 'property';
  }
  return null;
}

/**
 * Checks whether a value is a plain/DTO record object (rejects null, primitives, arrays,
 * Date, RegExp, Map, Set, TypedArrays/Buffers, URL, Error, Promise, WeakMap/WeakSet).
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isDtoOrPlainObject(value) {
  if (typeof value !== 'object' || value === null) return false;
  if (Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) return true;
  if (ArrayBuffer.isView(value) || isArrayBuffer(value) || isSharedArrayBuffer(value)) return false;
  if (
    isDate(value) ||
    isRegExp(value) ||
    isMap(value) ||
    isSet(value) ||
    isTemporalObject(value) ||
    value instanceof WeakMap ||
    value instanceof WeakSet ||
    value instanceof Error ||
    value instanceof Promise
  ) {
    return false;
  }
  if (typeof URL !== 'undefined' && value instanceof URL) return false;
  if (typeof URLSearchParams !== 'undefined' && value instanceof URLSearchParams) return false;
  return true;
}

/**
 * Checks whether `key` resolves on `instance`'s prototype chain to a method or a getter-only accessor
 * so non-whitelisted `plainToInstance()` never shadows class methods or inherited read-only getters.
 * @param {object} instance
 * @param {string} key
 * @returns {boolean}
 */
function isPrototypeMethodOrReadonlyGetter(instance, key) {
  let proto = Object.getPrototypeOf(instance);
  while (proto !== null) {
    const desc = Object.getOwnPropertyDescriptor(proto, key);
    if (desc) {
      if (typeof desc.value === 'function') return true;
      if (typeof desc.get === 'function' && typeof desc.set !== 'function') return true;
      return false;
    }
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}

const REGEXP_SOURCE_GET = Object.getOwnPropertyDescriptor(RegExp.prototype, 'source')?.get;
const REGEXP_FLAGS_GET = Object.getOwnPropertyDescriptor(RegExp.prototype, 'flags')?.get;
const TYPED_ARRAY_PROTO = Object.getPrototypeOf(Uint8Array.prototype);
const TYPED_ARRAY_TAG_GET = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, Symbol.toStringTag)?.get;
const TYPED_ARRAY_BUFFER_GET = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'buffer')?.get;
const TYPED_ARRAY_BYTEOFFSET_GET = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'byteOffset')?.get;
const TYPED_ARRAY_BYTELENGTH_GET = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'byteLength')?.get;
const DATAVIEW_BUFFER_GET = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer')?.get;
const DATAVIEW_BYTEOFFSET_GET = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteOffset')?.get;
const DATAVIEW_BYTELENGTH_GET = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength')?.get;
const SHARED_ARRAYBUFFER_BYTELENGTH_GET =
  typeof SharedArrayBuffer !== 'undefined'
    ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')?.get
    : undefined;
const URL_HREF_GET =
  typeof URL !== 'undefined' ? Object.getOwnPropertyDescriptor(URL.prototype, 'href')?.get : undefined;

/** @type {Record<string, any>} */
const TYPED_ARRAY_CTORS = Object.freeze({
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array,
  ...(typeof /** @type {any} */ (globalThis).Float16Array === 'function'
    ? { Float16Array: /** @type {any} */ (globalThis).Float16Array }
    : {}),
});

/**
 * Cross-realm-safe `URL` check verified via internal `[[URL]]` slot.
 * @param {unknown} value
 * @returns {value is URL}
 */
function isUrlObject(value) {
  if (typeof URL === 'undefined' || typeof value !== 'object' || value === null) return false;
  if (value instanceof URL) return true;
  if (Object.prototype.toString.call(value) !== '[object URL]' || typeof URL_HREF_GET !== 'function') {
    return false;
  }
  try {
    URL_HREF_GET.call(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Cross-realm-safe `URLSearchParams` check verified via internal slot.
 * @param {unknown} value
 * @returns {value is URLSearchParams}
 */
function isUrlSearchParamsObject(value) {
  if (typeof URLSearchParams === 'undefined' || typeof value !== 'object' || value === null) return false;
  if (value instanceof URLSearchParams) return true;
  if (Object.prototype.toString.call(value) !== '[object URLSearchParams]') return false;
  try {
    URLSearchParams.prototype.toString.call(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reconstructs a clean native `ArrayBufferView` (`Buffer`, TypedArray, or `DataView`)
 * using intrinsic prototype getters so poisoned own `constructor`/`__proto__` properties are never consulted.
 * @param {ArrayBufferView} value
 * @returns {ArrayBufferView}
 */
function cloneNativeBinaryView(value) {
  if (
    typeof DATAVIEW_BUFFER_GET === 'function' &&
    typeof DATAVIEW_BYTEOFFSET_GET === 'function' &&
    typeof DATAVIEW_BYTELENGTH_GET === 'function'
  ) {
    let isDv = false;
    let srcBuf;
    let byteOffset = 0;
    let byteLength = 0;
    try {
      srcBuf = DATAVIEW_BUFFER_GET.call(value);
      byteOffset = DATAVIEW_BYTEOFFSET_GET.call(value);
      byteLength = DATAVIEW_BYTELENGTH_GET.call(value);
      isDv = true;
    } catch {
      isDv = false;
    }
    if (isDv) {
      const copyBuf = new ArrayBuffer(byteLength);
      new Uint8Array(copyBuf).set(new Uint8Array(srcBuf, byteOffset, byteLength));
      return new DataView(copyBuf);
    }
  }
  const srcBuf =
    typeof TYPED_ARRAY_BUFFER_GET === 'function' ? TYPED_ARRAY_BUFFER_GET.call(value) : value.buffer;
  const byteOffset =
    typeof TYPED_ARRAY_BYTEOFFSET_GET === 'function'
      ? TYPED_ARRAY_BYTEOFFSET_GET.call(value)
      : value.byteOffset;
  const byteLength =
    typeof TYPED_ARRAY_BYTELENGTH_GET === 'function'
      ? TYPED_ARRAY_BYTELENGTH_GET.call(value)
      : value.byteLength;
  const copyBuf = new ArrayBuffer(byteLength);
  new Uint8Array(copyBuf).set(new Uint8Array(srcBuf, byteOffset, byteLength));
  const bufCtor = /** @type {any} */ (globalThis).Buffer;
  if (typeof bufCtor === 'function' && typeof bufCtor.isBuffer === 'function' && bufCtor.isBuffer(value)) {
    return bufCtor.from(copyBuf);
  }
  const taTag = typeof TYPED_ARRAY_TAG_GET === 'function' ? TYPED_ARRAY_TAG_GET.call(value) : undefined;
  const Ctor = (typeof taTag === 'string' && TYPED_ARRAY_CTORS[taTag]) || Uint8Array;
  return new Ctor(copyBuf);
}

/**
 * Copies safe own enumerable properties from `src` onto `dst`, stripping forbidden keys recursively.
 * @param {object} src
 * @param {object} dst
 * @param {number} depth
 * @param {Map<object, unknown>} seen
 * @param {{ nodes: number }} budget
 */
function copySafeOwnEnumerableProps(src, dst, depth, seen, budget) {
  for (const key of Object.getOwnPropertyNames(src)) {
    if (isForbiddenKey(key)) continue;
    if (!Object.prototype.propertyIsEnumerable.call(src, key)) continue;
    defineSafeProperty(
      /** @type {any} */ (dst),
      key,
      stripForbiddenKeysDeep(/** @type {any} */ (src)[key], depth + 1, seen, budget),
    );
  }
}

/**
 * Reconstructs the `max_depth` path from a memoized clean node whose `depth + height > MAX_NESTING_DEPTH`.
 * @param {object} startNode
 * @param {number} startDepth
 * @param {Map<object, { height: number, deepestKey: string | null, deepestChild?: unknown }>} cleanMemo
 * @returns {string[]}
 */
function reconstructMaxDepthPath(startNode, startDepth, cleanMemo) {
  /** @type {string[]} */
  const path = [];
  let cur = startNode;
  let curDepth = startDepth;
  while (curDepth <= MAX_NESTING_DEPTH && cur !== null && typeof cur === 'object') {
    const entry = cleanMemo.get(cur);
    if (!entry || entry.deepestKey === null) break;
    path.push(entry.deepestKey);
    cur = entry.deepestChild !== undefined ? entry.deepestChild : /** @type {any} */ (cur)[entry.deepestKey];
    curDepth += 1;
  }
  return path;
}

/**
 * Depth- and height-memoized forbidden-key & nesting-depth scanner (`O(V + E)` on diamond DAGs),
 * bounded by `MAX_GRAPH_NODES` so cyclic diamond graphs cannot trigger O(2^d) traversal.
 * @param {unknown} value
 * @param {Map<unknown, number>} activeDepths
 * @param {number} depth
 * @param {Map<object, { height: number, deepestKey: string | null, deepestChild?: unknown }>} cleanMemo
 * @param {{ nodes: number }} budget
 * @returns {{ issue: { kind: 'forbidden_key' | 'max_depth' | 'max_complexity', path: string[] } | null, height: number, lowlink: number }}
 */
function scanNestedForbiddenKey(value, activeDepths, depth, cleanMemo, budget) {
  if (value === null || typeof value !== 'object') {
    return { issue: null, height: -1, lowlink: Infinity };
  }
  if (depth > MAX_NESTING_DEPTH) {
    return { issue: { kind: 'max_depth', path: [] }, height: 0, lowlink: Infinity };
  }
  const activeAt = activeDepths.get(value);
  if (activeAt !== undefined) {
    return { issue: null, height: 0, lowlink: activeAt };
  }
  const cached = cleanMemo.get(value);
  if (cached !== undefined) {
    if (depth + cached.height <= MAX_NESTING_DEPTH) {
      return { issue: null, height: cached.height, lowlink: Infinity };
    }
    return {
      issue: { kind: 'max_depth', path: reconstructMaxDepthPath(value, depth, cleanMemo) },
      height: cached.height,
      lowlink: Infinity,
    };
  }

  if (++budget.nodes > MAX_GRAPH_NODES) {
    return { issue: { kind: 'max_complexity', path: [] }, height: 0, lowlink: Infinity };
  }

  if (ArrayBuffer.isView(value) || isArrayBuffer(value) || isSharedArrayBuffer(value)) {
    for (const fk of FORBIDDEN_KEYS) {
      if (hasOwn(value, fk)) {
        return { issue: { kind: 'forbidden_key', path: [fk] }, height: 0, lowlink: Infinity };
      }
    }
    cleanMemo.set(value, { height: 0, deepestKey: null });
    return { issue: null, height: 0, lowlink: Infinity };
  }

  activeDepths.set(value, depth);
  let maxHeight = 0;
  /** @type {string | null} */
  let deepestKey = null;
  /** @type {unknown} */
  let deepestChild;
  let minLowlink = Infinity;
  try {
    if (Array.isArray(value)) {
      for (const fk of FORBIDDEN_KEYS) {
        if (hasOwn(value, fk)) {
          return { issue: { kind: 'forbidden_key', path: [fk] }, height: 0, lowlink: Infinity };
        }
      }
      const arrKeys = Object.keys(value);
      for (let i = 0; i < arrKeys.length; i++) {
        const k = arrKeys[i];
        const elemVal = /** @type {any} */ (value)[k];
        const sub = scanNestedForbiddenKey(elemVal, activeDepths, depth + 1, cleanMemo, budget);
        if (sub.issue) {
          return {
            issue: { kind: sub.issue.kind, path: [k, ...sub.issue.path] },
            height: maxHeight,
            lowlink: minLowlink,
          };
        }
        if (sub.lowlink < minLowlink) minLowlink = sub.lowlink;
        const childH = sub.height + 1;
        if (childH > maxHeight) {
          maxHeight = childH;
          deepestKey = k;
          deepestChild = elemVal;
        }
      }
    } else if (isMap(value)) {
      for (const fk of FORBIDDEN_KEYS) {
        if (hasOwn(value, fk)) {
          return { issue: { kind: 'forbidden_key', path: [fk] }, height: 0, lowlink: Infinity };
        }
      }
      for (const ownKey of Object.getOwnPropertyNames(value)) {
        if (isForbiddenKey(ownKey)) {
          return { issue: { kind: 'forbidden_key', path: [ownKey] }, height: 0, lowlink: Infinity };
        }
        const ownVal = /** @type {any} */ (value)[ownKey];
        const sub = scanNestedForbiddenKey(ownVal, activeDepths, depth + 1, cleanMemo, budget);
        if (sub.issue) {
          return {
            issue: { kind: sub.issue.kind, path: [ownKey, ...sub.issue.path] },
            height: maxHeight,
            lowlink: minLowlink,
          };
        }
        if (sub.lowlink < minLowlink) minLowlink = sub.lowlink;
        const childH = sub.height + 1;
        if (childH > maxHeight) {
          maxHeight = childH;
          deepestKey = ownKey;
          deepestChild = ownVal;
        }
      }
      let idx = 0;
      for (const [k, v] of Map.prototype.entries.call(value)) {
        const seg = String(idx);
        const subK = scanNestedForbiddenKey(k, activeDepths, depth + 1, cleanMemo, budget);
        if (subK.issue) {
          return {
            issue: { kind: subK.issue.kind, path: [seg, ...subK.issue.path] },
            height: maxHeight,
            lowlink: minLowlink,
          };
        }
        if (subK.lowlink < minLowlink) minLowlink = subK.lowlink;
        if (subK.height + 1 > maxHeight) {
          maxHeight = subK.height + 1;
          deepestKey = seg;
          deepestChild = k;
        }
        const subV = scanNestedForbiddenKey(v, activeDepths, depth + 1, cleanMemo, budget);
        if (subV.issue) {
          return {
            issue: { kind: subV.issue.kind, path: [seg, ...subV.issue.path] },
            height: maxHeight,
            lowlink: minLowlink,
          };
        }
        if (subV.lowlink < minLowlink) minLowlink = subV.lowlink;
        if (subV.height + 1 > maxHeight) {
          maxHeight = subV.height + 1;
          deepestKey = seg;
          deepestChild = v;
        }
        idx += 1;
      }
    } else if (isSet(value)) {
      for (const fk of FORBIDDEN_KEYS) {
        if (hasOwn(value, fk)) {
          return { issue: { kind: 'forbidden_key', path: [fk] }, height: 0, lowlink: Infinity };
        }
      }
      for (const ownKey of Object.getOwnPropertyNames(value)) {
        if (isForbiddenKey(ownKey)) {
          return { issue: { kind: 'forbidden_key', path: [ownKey] }, height: 0, lowlink: Infinity };
        }
        const ownVal = /** @type {any} */ (value)[ownKey];
        const sub = scanNestedForbiddenKey(ownVal, activeDepths, depth + 1, cleanMemo, budget);
        if (sub.issue) {
          return {
            issue: { kind: sub.issue.kind, path: [ownKey, ...sub.issue.path] },
            height: maxHeight,
            lowlink: minLowlink,
          };
        }
        if (sub.lowlink < minLowlink) minLowlink = sub.lowlink;
        const childH = sub.height + 1;
        if (childH > maxHeight) {
          maxHeight = childH;
          deepestKey = ownKey;
          deepestChild = ownVal;
        }
      }
      let idx = 0;
      for (const entryVal of Set.prototype.values.call(value)) {
        const seg = String(idx);
        const sub = scanNestedForbiddenKey(entryVal, activeDepths, depth + 1, cleanMemo, budget);
        if (sub.issue) {
          return {
            issue: { kind: sub.issue.kind, path: [seg, ...sub.issue.path] },
            height: maxHeight,
            lowlink: minLowlink,
          };
        }
        if (sub.lowlink < minLowlink) minLowlink = sub.lowlink;
        if (sub.height + 1 > maxHeight) {
          maxHeight = sub.height + 1;
          deepestKey = seg;
          deepestChild = entryVal;
        }
        idx += 1;
      }
    } else {
      for (const key of Object.getOwnPropertyNames(value)) {
        if (isForbiddenKey(key)) {
          return { issue: { kind: 'forbidden_key', path: [key] }, height: 0, lowlink: Infinity };
        }
        const propVal = /** @type {any} */ (value)[key];
        const sub = scanNestedForbiddenKey(propVal, activeDepths, depth + 1, cleanMemo, budget);
        if (sub.issue) {
          return {
            issue: { kind: sub.issue.kind, path: [key, ...sub.issue.path] },
            height: maxHeight,
            lowlink: minLowlink,
          };
        }
        if (sub.lowlink < minLowlink) minLowlink = sub.lowlink;
        const childH = sub.height + 1;
        if (childH > maxHeight) {
          maxHeight = childH;
          deepestKey = key;
          deepestChild = propVal;
        }
      }
    }
    if (minLowlink >= depth) {
      cleanMemo.set(value, { height: maxHeight, deepestKey, deepestChild });
    }
    return { issue: null, height: maxHeight, lowlink: minLowlink };
  } finally {
    activeDepths.delete(value);
  }
}

/**
 * Checks recursively whether an object/array graph contains any own prototype-pollution key,
 * exceeds `MAX_NESTING_DEPTH`, or exceeds `MAX_GRAPH_NODES` (failing closed).
 * @param {unknown} value
 * @param {Map<unknown, number>} [activeDepths]
 * @param {number} [depth]
 * @param {Map<object, { height: number, deepestKey: string | null, deepestChild?: unknown }>} [cleanMemo]
 * @param {{ nodes: number }} [budget]
 * @returns {{ kind: 'forbidden_key' | 'max_depth' | 'max_complexity', path: string[] } | null}
 */
function findNestedForbiddenKey(
  value,
  activeDepths = new Map(),
  depth = 0,
  cleanMemo = new Map(),
  budget = { nodes: 0 },
) {
  return scanNestedForbiddenKey(value, activeDepths, depth, cleanMemo, budget).issue;
}

/**
 * Deeply clones plain objects/arrays/Maps/Sets (preserving native internal slots on built-ins
 * and prototypes on class instances) while stripping all own forbidden prototype-pollution keys
 * (`__proto__`, `constructor`, `prototype`). Bounds total visited graph nodes against
 * `MAX_GRAPH_NODES` and preserves sparse arrays without materializing `0..length` dense slots.
 * @param {unknown} value
 * @param {number} [depth=0]
 * @param {Map<object, unknown>} [seen]
 * @param {{ nodes: number }} [budget]
 * @returns {unknown}
 */
function stripForbiddenKeysDeep(value, depth = 0, seen = new Map(), budget = { nodes: 0 }) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > MAX_NESTING_DEPTH) {
    throw new SchemaValidationError([
      {
        path: [],
        code: 'max_depth',
        message: `Maximum nesting depth (${MAX_NESTING_DEPTH}) exceeded`,
      },
    ]);
  }
  if (seen.has(value)) return seen.get(value);
  if (++budget.nodes > MAX_GRAPH_NODES) {
    throw new SchemaValidationError([
      {
        path: [],
        code: 'max_complexity',
        message: `Maximum DTO graph traversal node limit (${MAX_GRAPH_NODES}) exceeded`,
      },
    ]);
  }

  // Always recursively clone Map/Set so forbidden keys on the container or inside keys/values/entries are stripped
  if (isMap(value)) {
    const outMap = new Map();
    seen.set(value, outMap);
    for (const [k, v] of Map.prototype.entries.call(value)) {
      outMap.set(
        stripForbiddenKeysDeep(k, depth + 1, seen, budget),
        stripForbiddenKeysDeep(v, depth + 1, seen, budget),
      );
    }
    copySafeOwnEnumerableProps(value, outMap, depth, seen, budget);
    return outMap;
  }
  if (isSet(value)) {
    const outSet = new Set();
    seen.set(value, outSet);
    for (const entryVal of Set.prototype.values.call(value)) {
      outSet.add(stripForbiddenKeysDeep(entryVal, depth + 1, seen, budget));
    }
    copySafeOwnEnumerableProps(value, outSet, depth, seen, budget);
    return outSet;
  }

  const hasOwnForbidden =
    hasOwn(value, '__proto__') || hasOwn(value, 'constructor') || hasOwn(value, 'prototype');

  // Binary views & buffers: O(1) fast-path when clean; native copy preserving internal slots when poisoned
  if (ArrayBuffer.isView(value)) {
    if (!hasOwnForbidden) return value;
    const outView = cloneNativeBinaryView(value);
    seen.set(value, outView);
    return outView;
  }
  if (isArrayBuffer(value)) {
    if (!hasOwnForbidden) return value;
    const outAb = ArrayBuffer.prototype.slice.call(value, 0);
    seen.set(value, outAb);
    return outAb;
  }
  if (isSharedArrayBuffer(value)) {
    if (!hasOwnForbidden) return value;
    const sabLen =
      typeof SHARED_ARRAYBUFFER_BYTELENGTH_GET === 'function'
        ? SHARED_ARRAYBUFFER_BYTELENGTH_GET.call(value)
        : /** @type {SharedArrayBuffer} */ (value).byteLength;
    const outSab = new SharedArrayBuffer(sabLen);
    new Uint8Array(outSab).set(new Uint8Array(/** @type {SharedArrayBuffer} */ (value)));
    seen.set(value, outSab);
    return outSab;
  }

  if (isDate(value)) {
    if (!hasOwnForbidden && Object.keys(value).length === 0) return value;
    const outDate = new Date(getDateTime(value));
    seen.set(value, outDate);
    copySafeOwnEnumerableProps(value, outDate, depth, seen, budget);
    return outDate;
  }
  if (isRegExp(value)) {
    if (!hasOwnForbidden && Object.keys(value).length === 0) return value;
    const source = typeof REGEXP_SOURCE_GET === 'function' ? REGEXP_SOURCE_GET.call(value) : value.source;
    const flags = typeof REGEXP_FLAGS_GET === 'function' ? REGEXP_FLAGS_GET.call(value) : value.flags;
    const outRe = new RegExp(source, flags);
    if (typeof value.lastIndex === 'number') outRe.lastIndex = value.lastIndex;
    seen.set(value, outRe);
    copySafeOwnEnumerableProps(value, outRe, depth, seen, budget);
    return outRe;
  }
  if (isUrlObject(value)) {
    if (!hasOwnForbidden && Object.keys(value).length === 0) return value;
    const href = typeof URL_HREF_GET === 'function' ? URL_HREF_GET.call(value) : value.href;
    const outUrl = new URL(href);
    seen.set(value, outUrl);
    copySafeOwnEnumerableProps(value, outUrl, depth, seen, budget);
    return outUrl;
  }
  if (isUrlSearchParamsObject(value)) {
    if (!hasOwnForbidden && Object.keys(value).length === 0) return value;
    const outParams = new URLSearchParams(URLSearchParams.prototype.toString.call(value));
    seen.set(value, outParams);
    copySafeOwnEnumerableProps(value, outParams, depth, seen, budget);
    return outParams;
  }
  if (isError(value)) {
    if (!hasOwnForbidden && !hasOwn(value, 'cause') && Object.keys(value).length === 0) return value;
    const message = typeof /** @type {any} */ (value).message === 'string' ? /** @type {any} */ (value).message : '';
    /** @type {Error} */
    let outErr;
    if (typeof AggregateError === 'function' && value instanceof AggregateError) {
      outErr = new AggregateError([], message);
      seen.set(value, outErr);
      if (Array.isArray(/** @type {any} */ (value).errors)) {
        /** @type {any} */ (outErr).errors = /** @type {any} */ (value).errors.map((e) =>
          stripForbiddenKeysDeep(e, depth + 1, seen, budget),
        );
      }
    } else {
      const ErrCtor =
        value instanceof TypeError
          ? TypeError
          : value instanceof RangeError
            ? RangeError
            : value instanceof SyntaxError
              ? SyntaxError
              : value instanceof ReferenceError
                ? ReferenceError
                : value instanceof URIError
                  ? URIError
                  : value instanceof EvalError
                    ? EvalError
                    : Error;
      outErr = new ErrCtor(message);
      seen.set(value, outErr);
    }
    if (hasOwn(value, 'name') && typeof /** @type {any} */ (value).name === 'string') {
      Object.defineProperty(outErr, 'name', {
        value: /** @type {any} */ (value).name,
        writable: true,
        enumerable: false,
        configurable: true,
      });
    }
    if (hasOwn(value, 'stack') && typeof /** @type {any} */ (value).stack === 'string') {
      Object.defineProperty(outErr, 'stack', {
        value: /** @type {any} */ (value).stack,
        writable: true,
        enumerable: false,
        configurable: true,
      });
    }
    if (hasOwn(value, 'cause')) {
      Object.defineProperty(outErr, 'cause', {
        value: stripForbiddenKeysDeep(/** @type {any} */ (value).cause, depth + 1, seen, budget),
        writable: true,
        enumerable: false,
        configurable: true,
      });
    }
    copySafeOwnEnumerableProps(value, outErr, depth, seen, budget);
    return outErr;
  }
  if (isTemporalObject(value)) {
    if (!hasOwnForbidden && Object.keys(value).length === 0) return value;
    const temporal = /** @type {Record<string, any>} */ (globalThis).Temporal;
    const tag = Object.prototype.toString.call(value);
    const typeName = tag.slice('[object Temporal.'.length, -1);
    const ctor = temporal?.[typeName];
    if (typeof ctor?.from === 'function') {
      const outTemporal = ctor.from(value);
      seen.set(value, outTemporal);
      copySafeOwnEnumerableProps(value, outTemporal, depth, seen, budget);
      return outTemporal;
    }
    throw new SchemaValidationError([
      {
        path: [],
        code: 'forbidden_key',
        message: 'Forbidden property key is not allowed on Temporal object',
      },
    ]);
  }
  if (value instanceof WeakMap || value instanceof WeakSet || value instanceof Promise) {
    if (!hasOwnForbidden && Object.keys(value).length === 0) return value;
    throw new SchemaValidationError([
      {
        path: [],
        code: 'forbidden_key',
        message: 'Forbidden property key is not allowed on non-cloneable built-in object',
      },
    ]);
  }

  if (Array.isArray(value)) {
    /** @type {unknown[]} */
    const out = [];
    seen.set(value, out);
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (isForbiddenKey(key)) continue;
      defineSafeProperty(
        /** @type {any} */ (out),
        key,
        stripForbiddenKeysDeep(/** @type {any} */ (value)[key], depth + 1, seen, budget),
      );
    }
    if (out.length < value.length) {
      out.length = value.length;
    }
    return out;
  }

  const proto = Object.getPrototypeOf(value);
  /** @type {Record<string, unknown>} */
  const out = proto === Object.prototype ? {} : Object.create(proto);
  seen.set(value, out);
  copySafeOwnEnumerableProps(value, out, depth, seen, budget);
  return out;
}

/**
 * Extracts allowed values from an array or TypeScript enum object (handling reverse numeric mappings).
 * @param {readonly unknown[] | Record<string, unknown>} enumOrValues
 * @returns {unknown[]}
 */
function extractEnumValues(enumOrValues) {
  if (Array.isArray(enumOrValues)) {
    return enumOrValues.slice();
  }
  if (enumOrValues && typeof enumOrValues === 'object') {
    const obj = /** @type {Record<string, unknown>} */ (enumOrValues);
    const out = [];
    for (const key of Object.keys(obj)) {
      const val = obj[key];
      // Skip TypeScript numeric enum reverse mappings (where obj[String(obj[k])] === k)
      if (typeof val === 'string' && hasOwn(obj, val) && typeof obj[val] === 'number' && String(obj[val]) === key) {
        continue;
      }
      out.push(val);
    }
    return out;
  }
  throw new TypeError('@IsEnum() expects a non-empty array or enum object');
}

/**
 * Linear-time RFC 5322 email validation.
 * @param {string} val
 * @returns {boolean}
 */
function isValidEmail(val) {
  if (val.length > 254) return false;
  const atIdx = val.indexOf('@');
  if (atIdx <= 0 || atIdx > 64) return false;
  const local = val.slice(0, atIdx);
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) {
    return false;
  }
  return EMAIL_RE.test(val);
}

/**
 * Safe URL validator defaulting to `http:` / `https:` (blocking `javascript:`, `data:`, `file:`,
 * missing-`//` special schemes, and backslash authority parser differentials).
 * @param {string} val
 * @param {{ protocols?: readonly string[], require_tld?: boolean, require_protocol?: boolean }} [opts]
 * @returns {boolean}
 */
function isValidSafeUrl(val, opts = {}) {
  return isValidUrl(val, opts);
}

/**
 * Formats a constraint failure message cleanly.
 * @param {ValidationRule} rule
 * @param {string} property
 * @param {unknown} value
 * @returns {string}
 */
function formatRuleMessage(rule, property, value) {
  if (typeof rule.message === 'function') {
    return String(rule.message({ property, value }));
  }
  if (typeof rule.message === 'string') {
    return rule.message;
  }
  return rule.defaultMessage(property, value);
}

/**
 * Checks whether a rule or transform should execute for the requested `groups`.
 * @param {readonly string[] | null | undefined} itemGroups
 * @param {boolean | undefined} always
 * @param {readonly string[] | undefined} activeGroups
 * @returns {boolean}
 */
function matchesGroups(itemGroups, always, activeGroups) {
  if (always === true) return true;
  const hasActive = Array.isArray(activeGroups) && activeGroups.length > 0;
  const hasItem = Array.isArray(itemGroups) && itemGroups.length > 0;
  if (!hasActive) {
    return !hasItem;
  }
  if (!hasItem) {
    return true;
  }
  for (const g of itemGroups) {
    if (activeGroups.includes(g)) return true;
  }
  return false;
}

/**
 * Checks whether an inherited `@IsDefined` entry or rule is suppressed by a subclass
 * grouped `@IsOptional({ groups })` override for the current `activeGroups`.
 * @param {readonly { groups: readonly string[] | null, always: boolean }[] | undefined} suppressedBy
 * @param {readonly string[] | undefined} activeGroups
 * @returns {boolean}
 */
function isSuppressedByOptionalOverride(suppressedBy, activeGroups) {
  if (!Array.isArray(suppressedBy) || suppressedBy.length === 0) return false;
  return suppressedBy.some((ov) => matchesGroups(ov.groups, ov.always, activeGroups));
}

// ---------------------------------------------------------------------------
// Own & Inherited Class Metadata Registry
// ---------------------------------------------------------------------------

/**
 * Creates an empty PropertyMeta record.
 * @returns {PropertyMeta}
 */
function createEmptyPropertyMeta() {
  return {
    rules: [],
    transforms: [],
    typeFn: null,
    optional: false,
    optionalEntries: [],
    nullable: false,
    nullableEntries: [],
    defined: false,
    definedEntries: [],
    hasDefault: false,
    defaultValue: undefined,
    expose: false,
    exposeName: null,
    exposeGroups: null,
    exclude: false,
    excludeToPlainOnly: false,
    excludeToClassOnly: false,
    excludeGroups: null,
    validateNested: null,
  };
}

/**
 * Reads OWN class metadata on `ctor` without walking the prototype chain.
 * @param {Function} ctor
 * @returns {ClassOwnMeta | null}
 */
function getOwnClassMeta(ctor) {
  if (typeof ctor !== 'function') return null;
  if (!Object.prototype.hasOwnProperty.call(ctor, CLASS_SCHEMA_SYMBOL)) {
    return null;
  }
  return /** @type {any} */ (ctor)[CLASS_SCHEMA_SYMBOL] ?? null;
}

/**
 * Gets or initializes OWN class metadata on `ctor` (never mutates parent class metadata).
 * @param {any} target
 * @returns {ClassOwnMeta}
 */
function ensureOwnClassMeta(target) {
  const ctor = resolveTargetCtor(target);
  let meta = getOwnClassMeta(ctor);
  if (!meta) {
    meta = {
      properties: Object.create(null),
      excludeClass: false,
      excludeClassToPlainOnly: false,
      excludeClassToClassOnly: false,
      exposeClass: false,
      version: 0,
    };
    Object.defineProperty(ctor, CLASS_SCHEMA_SYMBOL, {
      value: meta,
      enumerable: false,
      writable: true,
      configurable: true,
    });
  }
  meta.version += 1;
  return meta;
}

/**
 * Gets or initializes OWN property metadata on `ctor` for `propertyKey`.
 * @param {any} target
 * @param {string | symbol} propertyKey
 * @returns {PropertyMeta}
 */
function ensureOwnPropertyMeta(target, propertyKey) {
  const key = String(propertyKey);
  if (isForbiddenKey(key)) {
    throw new TypeError(`Forbidden DTO property key "${key}" is not allowed`);
  }
  const classMeta = ensureOwnClassMeta(target);
  if (!classMeta.properties[key]) {
    classMeta.properties[key] = createEmptyPropertyMeta();
  }
  return classMeta.properties[key];
}

/**
 * Resolves merged class metadata across the full inheritance chain (base -> derived)
 * without ever mutating ancestor metadata.
 * @param {Function} ctor
 * @returns {{ properties: Record<string, PropertyMeta>, excludeClass: boolean, exposeClass: boolean, propertyNames: string[] }}
 */
function getResolvedClassMeta(ctor) {
  /** @type {Function[]} */
  const chain = [];
  let cur = ctor;
  while (cur && cur !== Function.prototype && cur !== Object.prototype) {
    chain.unshift(cur);
    cur = Object.getPrototypeOf(cur);
  }

  /** @type {Record<string, PropertyMeta>} */
  const properties = Object.create(null);
  let excludeClass = false;
  let excludeClassToPlainOnly = false;
  let excludeClassToClassOnly = false;
  let exposeClass = false;

  for (const cls of chain) {
    const own = getOwnClassMeta(cls);
    if (!own) continue;
    if (own.excludeClass) {
      excludeClass = true;
      excludeClassToPlainOnly = Boolean(own.excludeClassToPlainOnly);
      excludeClassToClassOnly = Boolean(own.excludeClassToClassOnly);
      exposeClass = false;
    }
    if (own.exposeClass) {
      exposeClass = true;
      excludeClass = false;
      excludeClassToPlainOnly = false;
      excludeClassToClassOnly = false;
    }

    for (const key of Object.keys(own.properties)) {
      const src = own.properties[key];
      const existing = properties[key];
      if (!existing) {
        properties[key] = {
          rules: src.rules.slice(),
          transforms: src.transforms.slice(),
          typeFn: src.typeFn,
          optional: src.optional,
          optionalEntries: src.optionalEntries.map((e) => ({
            groups: e.groups ? e.groups.slice() : null,
            always: e.always,
          })),
          nullable: src.nullable,
          nullableEntries: src.nullableEntries.map((e) => ({
            groups: e.groups ? e.groups.slice() : null,
            always: e.always,
          })),
          defined: src.defined,
          definedEntries: src.definedEntries.map((e) => ({
            groups: e.groups ? e.groups.slice() : null,
            always: e.always,
          })),
          hasDefault: src.hasDefault,
          defaultValue: src.defaultValue,
          expose: src.expose,
          exposeName: src.exposeName,
          exposeGroups: src.exposeGroups ? src.exposeGroups.slice() : null,
          exclude: src.exclude,
          excludeToPlainOnly: src.excludeToPlainOnly,
          excludeToClassOnly: src.excludeToClassOnly,
          excludeGroups: src.excludeGroups ? src.excludeGroups.slice() : null,
          validateNested: src.validateNested ? { ...src.validateNested } : null,
        };
      } else {
        const hasUnconditionalDefined =
          src.defined &&
          (src.definedEntries.length === 0 ||
            src.definedEntries.some((e) => !e.groups || e.groups.length === 0 || e.always));
        const hasUnconditionalOptional =
          src.optional &&
          !hasUnconditionalDefined &&
          (src.optionalEntries.length === 0 ||
            src.optionalEntries.some((e) => !e.groups || e.groups.length === 0 || e.always));
        if (hasUnconditionalOptional) {
          existing.defined = false;
          existing.definedEntries = [];
          existing.rules = existing.rules.filter((r) => r.kind !== 'isDefined');
        } else if (src.optional && !hasUnconditionalDefined && src.optionalEntries.length > 0) {
          const groupedOverrides = src.optionalEntries
            .filter((e) => Array.isArray(e.groups) && e.groups.length > 0)
            .map((e) => ({ groups: e.groups.slice(), always: Boolean(e.always) }));
          if (groupedOverrides.length > 0) {
            existing.definedEntries = existing.definedEntries.map((e) => ({
              ...e,
              suppressedBy: e.suppressedBy
                ? e.suppressedBy.concat(groupedOverrides)
                : groupedOverrides.slice(),
            }));
            existing.rules = existing.rules.map((r) =>
              r.kind === 'isDefined'
                ? {
                    ...r,
                    suppressedBy: r.suppressedBy
                      ? r.suppressedBy.concat(groupedOverrides)
                      : groupedOverrides.slice(),
                  }
                : r,
            );
          }
        }
        existing.rules = existing.rules.concat(src.rules);
        existing.transforms = existing.transforms.concat(src.transforms);
        if (src.typeFn) existing.typeFn = src.typeFn;
        if (src.optional) existing.optional = true;
        if (src.optionalEntries.length > 0) {
          existing.optionalEntries = existing.optionalEntries.concat(
            src.optionalEntries.map((e) => ({
              groups: e.groups ? e.groups.slice() : null,
              always: e.always,
            })),
          );
        }
        if (src.nullable) existing.nullable = true;
        if (src.nullableEntries.length > 0) {
          existing.nullableEntries = existing.nullableEntries.concat(
            src.nullableEntries.map((e) => ({
              groups: e.groups ? e.groups.slice() : null,
              always: e.always,
            })),
          );
        }
        if (src.defined) {
          existing.defined = true;
          existing.definedEntries = existing.definedEntries.concat(
            src.definedEntries.map((e) => ({
              groups: e.groups ? e.groups.slice() : null,
              always: e.always,
            })),
          );
          if (hasUnconditionalDefined) {
            existing.optional = false;
            existing.optionalEntries = [];
          }
        }
        if (src.hasDefault) {
          existing.hasDefault = true;
          existing.defaultValue = src.defaultValue;
        }
        if (src.expose) {
          existing.expose = true;
          existing.exclude = false;
          if (src.exposeName !== null) existing.exposeName = src.exposeName;
          if (src.exposeGroups !== null) existing.exposeGroups = src.exposeGroups.slice();
        }
        if (src.exclude) {
          existing.exclude = true;
          existing.expose = false;
          existing.excludeToPlainOnly = src.excludeToPlainOnly;
          existing.excludeToClassOnly = src.excludeToClassOnly;
          if (src.excludeGroups !== null) existing.excludeGroups = src.excludeGroups.slice();
        }
        if (src.validateNested) {
          existing.validateNested = { ...src.validateNested };
        }
      }
    }
  }

  return {
    properties,
    excludeClass,
    excludeClassToPlainOnly,
    excludeClassToClassOnly,
    exposeClass,
    propertyNames: Object.keys(properties),
  };
}

/**
 * Checks whether class-level `@Exclude()` applies during plain-to-class hydration & validation.
 * @param {{ excludeClass: boolean, excludeClassToPlainOnly: boolean, excludeClassToClassOnly: boolean }} resolved
 * @returns {boolean}
 */
function isClassExcludedForClass(resolved) {
  return Boolean(
    resolved.excludeClass && (!resolved.excludeClassToPlainOnly || resolved.excludeClassToClassOnly),
  );
}

/**
 * Checks whether a DTO property is excluded from plain-to-class hydration, schema compilation,
 * whitelist allowance, and class validation under the given `activeGroups`.
 * @param {ReturnType<typeof getResolvedClassMeta>} resolved
 * @param {string} propName
 * @param {readonly string[] | undefined} activeGroups
 * @returns {boolean}
 */
function isPropertyExcludedForClass(resolved, propName, activeGroups) {
  const pm = resolved.properties[propName];
  if (!pm) return true;
  if (
    pm.exclude &&
    (!pm.excludeToPlainOnly || pm.excludeToClassOnly) &&
    matchesGroups(pm.excludeGroups, false, activeGroups)
  ) {
    return true;
  }
  if (isClassExcludedForClass(resolved)) {
    if (!pm.expose) return true;
    if (pm.exposeGroups && !matchesGroups(pm.exposeGroups, false, activeGroups)) return true;
  } else if (pm.expose && pm.exposeGroups && !matchesGroups(pm.exposeGroups, false, activeGroups)) {
    return true;
  }
  return false;
}

/**
 * Checks whether a value is a decorated DTO class (has `Symbol.for('nulweld.schema.class')`
 * anywhere on its class inheritance chain).
 * @param {unknown} target
 * @returns {boolean}
 */
export function isDtoClass(target) {
  if (typeof target !== 'function') return false;
  let cur = /** @type {Function} */ (target);
  while (cur && cur !== Function.prototype && cur !== Object.prototype) {
    if (getOwnClassMeta(cur) !== null) return true;
    cur = Object.getPrototypeOf(cur);
  }
  return false;
}

/**
 * Helper to register a validation rule on a property (using `unshift` so stacked
 * decorators written top-to-bottom run in natural top-to-bottom order).
 * @param {any} target
 * @param {string | symbol} propertyKey
 * @param {ValidationRule} rule
 */
function addRule(target, propertyKey, rule) {
  const pm = ensureOwnPropertyMeta(target, propertyKey);
  pm.rules.unshift(rule);
}

/**
 * Helper to register a transform on a property (using `unshift` so stacked
 * transforms written top-to-bottom run in natural top-to-bottom order).
 * @param {any} target
 * @param {string | symbol} propertyKey
 * @param {TransformEntry} entry
 */
function addTransform(target, propertyKey, entry) {
  const pm = ensureOwnPropertyMeta(target, propertyKey);
  pm.transforms.unshift(entry);
}

/**
 * Helper to build a dual-mode decorator (supports both `@Dec` and `@Dec(opts)`).
 * @param {(target: any, propertyKey: string | symbol, opts: ValidationDecoratorOptions) => void} register
 */
function makeDualPropertyDecorator(register) {
  return function dualDecorator(...args) {
    if (isDirectPropertyDecorator(args)) {
      register(args[0], args[1], {});
      return;
    }
    const opts = args[0] && typeof args[0] === 'object' ? args[0] : {};
    return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
      register(target, propertyKey, opts);
    };
  };
}

// ---------------------------------------------------------------------------
// Type & Presence Decorators
// ---------------------------------------------------------------------------

export const IsDefined = makeDualPropertyDecorator((target, propertyKey, opts) => {
  const pm = ensureOwnPropertyMeta(target, propertyKey);
  pm.defined = true;
  pm.definedEntries.push({
    groups: Array.isArray(opts.groups) ? opts.groups.slice() : null,
    always: Boolean(opts.always),
  });
  addRule(target, propertyKey, {
    name: 'isDefined',
    kind: 'isDefined',
    message: opts.message,
    each: Boolean(opts.each),
    groups: opts.groups ?? null,
    always: opts.always,
    validate: (v) => v !== undefined && v !== null,
    defaultMessage: (p) => `${p} should not be null or undefined`,
  });
});

export const IsOptional = makeDualPropertyDecorator((target, propertyKey, opts) => {
  const pm = ensureOwnPropertyMeta(target, propertyKey);
  pm.optional = true;
  pm.optionalEntries.push({
    groups: Array.isArray(opts.groups) ? opts.groups.slice() : null,
    always: Boolean(opts.always),
  });
});

export const IsNullable = makeDualPropertyDecorator((target, propertyKey, opts) => {
  const pm = ensureOwnPropertyMeta(target, propertyKey);
  pm.nullable = true;
  pm.nullableEntries.push({
    groups: Array.isArray(opts.groups) ? opts.groups.slice() : null,
    always: Boolean(opts.always),
  });
});

export const IsString = makeDualPropertyDecorator((target, propertyKey, opts) => {
  addRule(target, propertyKey, {
    name: 'isString',
    kind: 'isString',
    message: opts.message,
    each: Boolean(opts.each),
    groups: opts.groups ?? null,
    always: opts.always,
    validate: (v) => typeof v === 'string',
    defaultMessage: (p) => `${p} must be a string`,
  });
});

/**
 * `@IsNumber(options?, validationOptions?)` or bare `@IsNumber`.
 * Rejects `NaN` and `Infinity` by default unless `allowNaN` / `allowInfinity` is explicitly set.
 * @param {...any} args
 */
export function IsNumber(...args) {
  if (isDirectPropertyDecorator(args)) {
    registerIsNumber(args[0], args[1], {}, {});
    return;
  }
  const numOpts = args[0] && typeof args[0] === 'object' ? args[0] : {};
  const valOpts = args[1] && typeof args[1] === 'object' ? args[1] : numOpts;
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    registerIsNumber(target, propertyKey, numOpts, valOpts);
  };
}

/**
 * @param {any} target
 * @param {string | symbol} propertyKey
 * @param {{ allowNaN?: boolean, allowInfinity?: boolean, maxDecimalPlaces?: number }} numOpts
 * @param {ValidationDecoratorOptions} valOpts
 */
function registerIsNumber(target, propertyKey, numOpts, valOpts) {
  const allowNaN = Boolean(numOpts.allowNaN);
  const allowInfinity = Boolean(numOpts.allowInfinity);
  const maxDec = typeof numOpts.maxDecimalPlaces === 'number' ? numOpts.maxDecimalPlaces : undefined;

  addRule(target, propertyKey, {
    name: 'isNumber',
    kind: 'isNumber',
    meta: { allowNaN, allowInfinity, maxDecimalPlaces: maxDec },
    message: valOpts.message,
    each: Boolean(valOpts.each),
    groups: valOpts.groups ?? null,
    always: valOpts.always,
    validate: (v) => {
      if (typeof v !== 'number') return false;
      if (Number.isNaN(v)) return allowNaN;
      if (!Number.isFinite(v)) return allowInfinity;
      if (maxDec !== undefined && countDecimals(v) > maxDec) {
        return false;
      }
      return true;
    },
    defaultMessage: (p) => `${p} must be a finite number`,
  });
}

export const IsInt = makeDualPropertyDecorator((target, propertyKey, opts) => {
  addRule(target, propertyKey, {
    name: 'isInt',
    kind: 'isInt',
    message: opts.message,
    each: Boolean(opts.each),
    groups: opts.groups ?? null,
    always: opts.always,
    validate: (v) => typeof v === 'number' && Number.isInteger(v),
    defaultMessage: (p) => `${p} must be an integer number`,
  });
});

export const IsBoolean = makeDualPropertyDecorator((target, propertyKey, opts) => {
  addRule(target, propertyKey, {
    name: 'isBoolean',
    kind: 'isBoolean',
    message: opts.message,
    each: Boolean(opts.each),
    groups: opts.groups ?? null,
    always: opts.always,
    validate: (v) => typeof v === 'boolean',
    defaultMessage: (p) => `${p} must be a boolean value`,
  });
});

export const IsDate = makeDualPropertyDecorator((target, propertyKey, opts) => {
  addRule(target, propertyKey, {
    name: 'isDate',
    kind: 'isDate',
    message: opts.message,
    each: Boolean(opts.each),
    groups: opts.groups ?? null,
    always: opts.always,
    validate: (v) => isDate(v) && !Number.isNaN(getDateTime(v)),
    defaultMessage: (p) => `${p} must be a valid Date instance`,
  });
});

export const IsArray = makeDualPropertyDecorator((target, propertyKey, opts) => {
  addRule(target, propertyKey, {
    name: 'isArray',
    kind: 'isArray',
    message: opts.message,
    each: Boolean(opts.each),
    groups: opts.groups ?? null,
    always: opts.always,
    validate: (v) => Array.isArray(v),
    defaultMessage: (p) => `${p} must be an array`,
  });
});

export const IsObject = makeDualPropertyDecorator((target, propertyKey, opts) => {
  addRule(target, propertyKey, {
    name: 'isObject',
    kind: 'isObject',
    message: opts.message,
    each: Boolean(opts.each),
    groups: opts.groups ?? null,
    always: opts.always,
    validate: (v) => isDtoOrPlainObject(v),
    defaultMessage: (p) => `${p} must be an object`,
  });
});

/**
 * `@IsEnum(enumOrValues, opts?)`
 * Accepts either a readonly array of values (`['EUR', 'USD']`) or a TypeScript enum object.
 * @param {readonly unknown[] | Record<string, unknown>} enumOrValues
 * @param {ValidationDecoratorOptions} [opts={}]
 */
export function IsEnum(enumOrValues, opts = {}) {
  const values = extractEnumValues(enumOrValues);
  if (values.length === 0) {
    throw new TypeError('@IsEnum() requires at least one enum value');
  }
  const valueSet = new Set(values);
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    addRule(target, propertyKey, {
      name: 'isEnum',
      kind: 'isEnum',
      meta: { values },
      message: opts.message,
      each: Boolean(opts.each),
      groups: opts.groups ?? null,
      always: opts.always,
      validate: (v) => valueSet.has(v),
      defaultMessage: (p) => `${p} must be one of the following values: ${values.join(', ')}`,
    });
  };
}

// ---------------------------------------------------------------------------
// String Decorators
// ---------------------------------------------------------------------------

export const IsNotEmpty = makeDualPropertyDecorator((target, propertyKey, opts) => {
  addRule(target, propertyKey, {
    name: 'isNotEmpty',
    kind: 'isNotEmpty',
    message: opts.message,
    each: Boolean(opts.each),
    groups: opts.groups ?? null,
    always: opts.always,
    validate: (v) => v !== '' && v !== null && v !== undefined,
    defaultMessage: (p) => `${p} should not be empty`,
  });
});

/**
 * `@MinLength(n, opts?)`
 * @param {number} min
 * @param {ValidationDecoratorOptions} [opts={}]
 */
export function MinLength(min, opts = {}) {
  if (typeof min !== 'number' || !Number.isFinite(min) || min < 0) {
    throw new RangeError('@MinLength() requires a non-negative finite number');
  }
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    addRule(target, propertyKey, {
      name: 'minLength',
      kind: 'minLength',
      meta: { min },
      message: opts.message,
      each: Boolean(opts.each),
      groups: opts.groups ?? null,
      always: opts.always,
      validate: (v) => typeof v === 'string' && v.length >= min,
      defaultMessage: (p) => `${p} must be longer than or equal to ${min} characters`,
    });
  };
}

/**
 * `@MaxLength(n, opts?)`
 * @param {number} max
 * @param {ValidationDecoratorOptions} [opts={}]
 */
export function MaxLength(max, opts = {}) {
  if (typeof max !== 'number' || !Number.isFinite(max) || max < 0) {
    throw new RangeError('@MaxLength() requires a non-negative finite number');
  }
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    addRule(target, propertyKey, {
      name: 'maxLength',
      kind: 'maxLength',
      meta: { max },
      message: opts.message,
      each: Boolean(opts.each),
      groups: opts.groups ?? null,
      always: opts.always,
      validate: (v) => typeof v === 'string' && v.length <= max,
      defaultMessage: (p) => `${p} must be shorter than or equal to ${max} characters`,
    });
  };
}

/**
 * `@Length(min, max?, opts?)`
 * @param {number} min
 * @param {number | ValidationDecoratorOptions} [maxOrOpts]
 * @param {ValidationDecoratorOptions} [maybeOpts]
 */
export function Length(min, maxOrOpts, maybeOpts) {
  if (typeof min !== 'number' || !Number.isFinite(min) || min < 0) {
    throw new RangeError('@Length() min requires a non-negative finite number');
  }
  const max = typeof maxOrOpts === 'number' ? maxOrOpts : undefined;
  if (max !== undefined && (!Number.isFinite(max) || max < 0 || max < min)) {
    throw new RangeError('@Length() max must be a finite number greater than or equal to min');
  }
  const opts = typeof maxOrOpts === 'object' && maxOrOpts !== null ? maxOrOpts : (maybeOpts || {});
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    addRule(target, propertyKey, {
      name: 'isLength',
      kind: 'isLength',
      meta: { min, max },
      message: opts.message,
      each: Boolean(opts.each),
      groups: opts.groups ?? null,
      always: opts.always,
      validate: (v) =>
        typeof v === 'string' && v.length >= min && (max === undefined || v.length <= max),
      defaultMessage: (p) =>
        max === undefined
          ? `${p} must be longer than or equal to ${min} characters`
          : `${p} must be between ${min} and ${max} characters`,
    });
  };
}

export const IsEmail = makeDualPropertyDecorator((target, propertyKey, opts) => {
  addRule(target, propertyKey, {
    name: 'isEmail',
    kind: 'isEmail',
    message: opts.message,
    each: Boolean(opts.each),
    groups: opts.groups ?? null,
    always: opts.always,
    validate: (v) => typeof v === 'string' && isValidEmail(v),
    defaultMessage: (p) => `${p} must be an email`,
  });
});

/**
 * `@IsUrl(urlOpts?, validationOpts?)` or bare `@IsUrl`.
 * Safe by default: allows only `http:` and `https:` URLs unless `protocols` is explicitly overridden.
 * @param {...any} args
 */
export function IsUrl(...args) {
  if (isDirectPropertyDecorator(args)) {
    registerIsUrl(args[0], args[1], {}, {});
    return;
  }
  const urlOpts = args[0] && typeof args[0] === 'object' ? args[0] : {};
  const valOpts = args[1] && typeof args[1] === 'object' ? args[1] : urlOpts;
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    registerIsUrl(target, propertyKey, urlOpts, valOpts);
  };
}

/**
 * @param {any} target
 * @param {string | symbol} propertyKey
 * @param {{ protocols?: readonly string[], require_tld?: boolean, require_protocol?: boolean }} urlOpts
 * @param {ValidationDecoratorOptions} valOpts
 */
function registerIsUrl(target, propertyKey, urlOpts, valOpts) {
  addRule(target, propertyKey, {
    name: 'isUrl',
    kind: 'isUrl',
    meta: { urlOpts },
    message: valOpts.message,
    each: Boolean(valOpts.each),
    groups: valOpts.groups ?? null,
    always: valOpts.always,
    validate: (v) => typeof v === 'string' && isValidSafeUrl(v, urlOpts),
    defaultMessage: (p) => `${p} must be a valid URL address`,
  });
}

/**
 * `@IsUUID(version?, opts?)` or bare `@IsUUID`.
 * @param {...any} args
 */
export function IsUUID(...args) {
  if (isDirectPropertyDecorator(args)) {
    registerIsUuid(args[0], args[1], 'all', {});
    return;
  }
  const version = typeof args[0] === 'string' || typeof args[0] === 'number' ? String(args[0]) : 'all';
  if (version !== 'all' && !Object.prototype.hasOwnProperty.call(UUID_VERSION_RES, version)) {
    throw new RangeError(
      `@IsUUID() unsupported UUID version "${version}". Expected "1".."8" or "all"`,
    );
  }
  const opts =
    typeof args[0] === 'object' && args[0] !== null
      ? args[0]
      : (args[1] && typeof args[1] === 'object' ? args[1] : {});
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    registerIsUuid(target, propertyKey, version, opts);
  };
}

/**
 * @param {any} target
 * @param {string | symbol} propertyKey
 * @param {string} version
 * @param {ValidationDecoratorOptions} opts
 */
function registerIsUuid(target, propertyKey, version, opts) {
  let re;
  if (version === 'all') {
    re = UUID_ALL_RE;
  } else if (Object.prototype.hasOwnProperty.call(UUID_VERSION_RES, version)) {
    re = /** @type {Record<string, RegExp>} */ (UUID_VERSION_RES)[version];
  } else {
    throw new RangeError(
      `@IsUUID() unsupported UUID version "${version}". Expected "1".."8" or "all"`,
    );
  }
  addRule(target, propertyKey, {
    name: 'isUuid',
    kind: 'isUuid',
    meta: { version },
    message: opts.message,
    each: Boolean(opts.each),
    groups: opts.groups ?? null,
    always: opts.always,
    validate: (v) => typeof v === 'string' && re.test(v),
    defaultMessage: (p) => `${p} must be a UUID`,
  });
}

/**
 * `@Matches(regex, opts?)`
 * @param {RegExp} regex
 * @param {ValidationDecoratorOptions} [opts={}]
 */
export function Matches(regex, opts = {}) {
  if (!(regex instanceof RegExp)) {
    throw new TypeError('@Matches() expects a RegExp instance');
  }
  const safeFlags = regex.flags.replace(/[gy]/g, '');
  const safeRe = safeFlags === regex.flags ? regex : new RegExp(regex.source, safeFlags);
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    addRule(target, propertyKey, {
      name: 'matches',
      kind: 'matches',
      meta: { regex: safeRe },
      message: opts.message,
      each: Boolean(opts.each),
      groups: opts.groups ?? null,
      always: opts.always,
      validate: (v) => typeof v === 'string' && safeRe.test(v),
      defaultMessage: (p) => `${p} must match ${safeRe} regular expression`,
    });
  };
}

/**
 * `@IsIn(values, opts?)`
 * @param {readonly unknown[]} values
 * @param {ValidationDecoratorOptions} [opts={}]
 */
export function IsIn(values, opts = {}) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new TypeError('@IsIn() requires a non-empty array of allowed values');
  }
  const list = values.slice();
  const valueSet = new Set(list);
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    addRule(target, propertyKey, {
      name: 'isIn',
      kind: 'isIn',
      meta: { values: list },
      message: opts.message,
      each: Boolean(opts.each),
      groups: opts.groups ?? null,
      always: opts.always,
      validate: (v) => valueSet.has(v),
      defaultMessage: (p) => `${p} must be one of the following values: ${list.join(', ')}`,
    });
  };
}

// ---------------------------------------------------------------------------
// Number Decorators
// ---------------------------------------------------------------------------

/**
 * `@Min(n, opts?)`
 * @param {number} min
 * @param {ValidationDecoratorOptions} [opts={}]
 */
export function Min(min, opts = {}) {
  if (typeof min !== 'number' || Number.isNaN(min)) {
    throw new RangeError('@Min() requires a non-NaN number');
  }
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    addRule(target, propertyKey, {
      name: 'min',
      kind: 'min',
      meta: { min },
      message: opts.message,
      each: Boolean(opts.each),
      groups: opts.groups ?? null,
      always: opts.always,
      validate: (v) => typeof v === 'number' && Number.isFinite(v) && v >= min,
      defaultMessage: (p) => `${p} must not be less than ${min}`,
    });
  };
}

/**
 * `@Max(n, opts?)`
 * @param {number} max
 * @param {ValidationDecoratorOptions} [opts={}]
 */
export function Max(max, opts = {}) {
  if (typeof max !== 'number' || Number.isNaN(max)) {
    throw new RangeError('@Max() requires a non-NaN number');
  }
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    addRule(target, propertyKey, {
      name: 'max',
      kind: 'max',
      meta: { max },
      message: opts.message,
      each: Boolean(opts.each),
      groups: opts.groups ?? null,
      always: opts.always,
      validate: (v) => typeof v === 'number' && Number.isFinite(v) && v <= max,
      defaultMessage: (p) => `${p} must not be greater than ${max}`,
    });
  };
}

export const IsPositive = makeDualPropertyDecorator((target, propertyKey, opts) => {
  addRule(target, propertyKey, {
    name: 'isPositive',
    kind: 'isPositive',
    message: opts.message,
    each: Boolean(opts.each),
    groups: opts.groups ?? null,
    always: opts.always,
    validate: (v) => typeof v === 'number' && Number.isFinite(v) && v > 0,
    defaultMessage: (p) => `${p} must be a positive number`,
  });
});

export const IsNegative = makeDualPropertyDecorator((target, propertyKey, opts) => {
  addRule(target, propertyKey, {
    name: 'isNegative',
    kind: 'isNegative',
    message: opts.message,
    each: Boolean(opts.each),
    groups: opts.groups ?? null,
    always: opts.always,
    validate: (v) => typeof v === 'number' && Number.isFinite(v) && v < 0,
    defaultMessage: (p) => `${p} must be a negative number`,
  });
});

// ---------------------------------------------------------------------------
// Array & Nested Decorators
// ---------------------------------------------------------------------------

/**
 * `@ArrayMinSize(n, opts?)`
 * @param {number} min
 * @param {ValidationDecoratorOptions} [opts={}]
 */
export function ArrayMinSize(min, opts = {}) {
  if (typeof min !== 'number' || !Number.isFinite(min) || min < 0) {
    throw new RangeError('@ArrayMinSize() requires a non-negative finite number');
  }
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    addRule(target, propertyKey, {
      name: 'arrayMinSize',
      kind: 'arrayMinSize',
      meta: { min },
      message: opts.message,
      each: false,
      groups: opts.groups ?? null,
      always: opts.always,
      validate: (v) => Array.isArray(v) && v.length >= min,
      defaultMessage: (p) => `${p} must contain at least ${min} elements`,
    });
  };
}

/**
 * `@ArrayMaxSize(n, opts?)`
 * @param {number} max
 * @param {ValidationDecoratorOptions} [opts={}]
 */
export function ArrayMaxSize(max, opts = {}) {
  if (typeof max !== 'number' || !Number.isFinite(max) || max < 0) {
    throw new RangeError('@ArrayMaxSize() requires a non-negative finite number');
  }
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    addRule(target, propertyKey, {
      name: 'arrayMaxSize',
      kind: 'arrayMaxSize',
      meta: { max },
      message: opts.message,
      each: false,
      groups: opts.groups ?? null,
      always: opts.always,
      validate: (v) => Array.isArray(v) && v.length <= max,
      defaultMessage: (p) => `${p} must contain no more than ${max} elements`,
    });
  };
}

export const ValidateNested = makeDualPropertyDecorator((target, propertyKey, opts) => {
  const pm = ensureOwnPropertyMeta(target, propertyKey);
  pm.validateNested = {
    each: Boolean(opts.each),
    message: opts.message,
    groups: opts.groups ?? null,
    always: opts.always,
  };
});

/**
 * `@Type(() => NestedDtoClass)` — specifies the target DTO class or primitive constructor
 * for `plainToInstance()` recursion and `classToSchema()` nested schema generation.
 * @param {() => any} typeFn
 */
export function Type(typeFn) {
  if (typeof typeFn !== 'function') {
    throw new TypeError('@Type() expects a function returning a constructor, e.g. @Type(() => ItemDto)');
  }
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    const pm = ensureOwnPropertyMeta(target, propertyKey);
    pm.typeFn = typeFn;
  };
}

// ---------------------------------------------------------------------------
// Transform & Serialization Decorators
// ---------------------------------------------------------------------------

/**
 * `@Transform(({ value, obj, key }) => nextValue, opts?)`
 * @param {(params: { value: any, obj: Record<string, any>, key: string }) => unknown} fn
 * @param {{ groups?: readonly string[], toPlainOnly?: boolean, toClassOnly?: boolean }} [opts={}]
 */
export function Transform(fn, opts = {}) {
  if (typeof fn !== 'function') {
    throw new TypeError('@Transform() expects a transform function');
  }
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    addTransform(target, propertyKey, {
      fn,
      groups: opts.groups ?? null,
      toPlainOnly: Boolean(opts.toPlainOnly),
      toClassOnly: Boolean(opts.toClassOnly),
    });
  };
}

export const Trim = makeDualPropertyDecorator((target, propertyKey, opts) => {
  const trOpts = /** @type {any} */ (opts);
  addTransform(target, propertyKey, {
    fn: ({ value }) => (typeof value === 'string' ? value.trim() : value),
    groups: opts.groups ?? null,
    toPlainOnly: Boolean(trOpts.toPlainOnly),
    toClassOnly: Boolean(trOpts.toClassOnly),
  });
});

export const ToLowerCase = makeDualPropertyDecorator((target, propertyKey, opts) => {
  const trOpts = /** @type {any} */ (opts);
  addTransform(target, propertyKey, {
    fn: ({ value }) => (typeof value === 'string' ? value.toLowerCase() : value),
    groups: opts.groups ?? null,
    toPlainOnly: Boolean(trOpts.toPlainOnly),
    toClassOnly: Boolean(trOpts.toClassOnly),
  });
});

export const ToNumber = makeDualPropertyDecorator((target, propertyKey, opts) => {
  const trOpts = /** @type {any} */ (opts);
  addTransform(target, propertyKey, {
    fn: ({ value }) => {
      if (value === undefined || value === null || typeof value === 'number') return value;
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed.length === 0) return value;
        const n = Number(trimmed);
        return Number.isFinite(n) ? n : value;
      }
      if (typeof value === 'boolean') return value ? 1 : 0;
      if (typeof value === 'bigint') return Number(value);
      return value;
    },
    groups: opts.groups ?? null,
    toPlainOnly: Boolean(trOpts.toPlainOnly),
    toClassOnly: trOpts.toClassOnly !== undefined ? Boolean(trOpts.toClassOnly) : !trOpts.toPlainOnly,
  });
});

export const ToBoolean = makeDualPropertyDecorator((target, propertyKey, opts) => {
  const trOpts = /** @type {any} */ (opts);
  addTransform(target, propertyKey, {
    fn: ({ value }) => {
      if (value === undefined || value === null || typeof value === 'boolean') return value;
      if (typeof value === 'string') {
        const norm = value.trim().toLowerCase();
        if (TRUTHY_STRINGS.has(norm)) return true;
        if (FALSY_STRINGS.has(norm)) return false;
        return value;
      }
      if (typeof value === 'number') {
        if (value === 1) return true;
        if (value === 0) return false;
      }
      return value;
    },
    groups: opts.groups ?? null,
    toPlainOnly: Boolean(trOpts.toPlainOnly),
    toClassOnly: trOpts.toClassOnly !== undefined ? Boolean(trOpts.toClassOnly) : !trOpts.toPlainOnly,
  });
});

export const ToDate = makeDualPropertyDecorator((target, propertyKey, opts) => {
  const trOpts = /** @type {any} */ (opts);
  addTransform(target, propertyKey, {
    fn: ({ value }) => {
      if (value === undefined || value === null || isDate(value)) return value;
      if (typeof value === 'string') {
        if (value.trim().length === 0) return value;
        const d = new Date(value);
        return Number.isNaN(d.getTime()) ? value : d;
      }
      if (typeof value === 'number' && Number.isFinite(value)) {
        const d = new Date(value);
        return Number.isNaN(d.getTime()) ? value : d;
      }
      return value;
    },
    groups: opts.groups ?? null,
    toPlainOnly: Boolean(trOpts.toPlainOnly),
    toClassOnly: trOpts.toClassOnly !== undefined ? Boolean(trOpts.toClassOnly) : !trOpts.toPlainOnly,
  });
});

/**
 * `@Default(valueOrFactory)` — supplies a default value when input is `undefined`.
 * Non-primitive static defaults (arrays, objects, Dates) are deep-cloned per instance!
 * @param {unknown} valueOrFactory
 */
export function Default(valueOrFactory) {
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    const pm = ensureOwnPropertyMeta(target, propertyKey);
    pm.hasDefault = true;
    pm.defaultValue = valueOrFactory;
  };
}

/**
 * `@Expose(opts?)` or bare `@Expose` (class-level or property-level).
 * @param {...any} args
 */
export function Expose(...args) {
  const direct = detectDirectClassOrPropertyDecorator(args);
  if (direct === 'class') {
    const cm = ensureOwnClassMeta(args[0]);
    cm.exposeClass = true;
    cm.excludeClass = false;
    return;
  }
  if (direct === 'property') {
    const pm = ensureOwnPropertyMeta(args[0], args[1]);
    pm.expose = true;
    pm.exclude = false;
    return;
  }
  const opts = args[0] && typeof args[0] === 'object' ? args[0] : {};
  return (/** @type {any} */ target, /** @type {string | symbol | undefined} */ propertyKey) => {
    if (propertyKey === undefined) {
      const cm = ensureOwnClassMeta(target);
      cm.exposeClass = true;
      cm.excludeClass = false;
      return;
    }
    const pm = ensureOwnPropertyMeta(target, propertyKey);
    pm.expose = true;
    pm.exclude = false;
    pm.exposeName = typeof opts.name === 'string' && !isForbiddenKey(opts.name) ? opts.name : null;
    pm.exposeGroups = Array.isArray(opts.groups) ? opts.groups.slice() : null;
  };
}

/**
 * `@Exclude(opts?)` or bare `@Exclude` (class-level or property-level).
 * @param {...any} args
 */
export function Exclude(...args) {
  const direct = detectDirectClassOrPropertyDecorator(args);
  if (direct === 'class') {
    const cm = ensureOwnClassMeta(args[0]);
    cm.excludeClass = true;
    cm.exposeClass = false;
    return;
  }
  if (direct === 'property') {
    const pm = ensureOwnPropertyMeta(args[0], args[1]);
    pm.exclude = true;
    pm.expose = false;
    return;
  }
  const opts = args[0] && typeof args[0] === 'object' ? args[0] : {};
  return (/** @type {any} */ target, /** @type {string | symbol | undefined} */ propertyKey) => {
    if (propertyKey === undefined) {
      const cm = ensureOwnClassMeta(target);
      cm.excludeClass = true;
      cm.excludeClassToPlainOnly = Boolean(opts.toPlainOnly);
      cm.excludeClassToClassOnly = Boolean(opts.toClassOnly);
      cm.exposeClass = false;
      return;
    }
    const pm = ensureOwnPropertyMeta(target, propertyKey);
    pm.exclude = true;
    pm.expose = false;
    pm.excludeToPlainOnly = Boolean(opts.toPlainOnly);
    pm.excludeToClassOnly = Boolean(opts.toClassOnly);
    pm.excludeGroups = Array.isArray(opts.groups) ? opts.groups.slice() : null;
  };
}

// ---------------------------------------------------------------------------
// Transformation: `plainToInstance` & `instanceToPlain`
// ---------------------------------------------------------------------------

/**
 * Converts a single value using a `@Type(() => Target)` constructor (nested DTO or primitive).
 * @param {any} TypeCtor
 * @param {unknown} val
 * @param {Record<string, any>} opts
 * @param {number} depth
 * @returns {unknown}
 */
function convertWithTypeCtor(TypeCtor, val, opts, depth, path) {
  if (depth > MAX_NESTING_DEPTH) {
    throw new SchemaValidationError([
      {
        path: Array.isArray(path) ? path.slice() : [],
        code: 'max_depth',
        message: `Maximum DTO nesting depth (${MAX_NESTING_DEPTH}) exceeded`,
      },
    ]);
  }
  const budget = opts._budget ?? { count: 0, limit: MAX_GRAPH_NODES };
  budget.count += 1;
  if (budget.count > budget.limit) {
    throw new SchemaValidationError([
      {
        path: Array.isArray(path) ? path.slice() : [],
        code: 'max_complexity',
        message: `Maximum DTO hydration node limit (${budget.limit}) exceeded`,
      },
    ]);
  }
  if (val === undefined || val === null || !TypeCtor) return val;
  if (Array.isArray(val)) {
    const nextOpts = opts._budget === budget ? opts : { ...opts, _budget: budget };
    const out = [];
    for (let idx = 0; idx < val.length; idx += 1) {
      out.push(convertWithTypeCtor(TypeCtor, val[idx], nextOpts, depth + 1, path.concat(idx)));
    }
    return out;
  }
  if (TypeCtor === Number) {
    if (typeof val === 'number') return val;
    if (typeof val === 'string' && val.trim().length > 0) {
      const n = Number(val.trim());
      return Number.isFinite(n) ? n : val;
    }
    if (typeof val === 'boolean') return val ? 1 : 0;
    return val;
  }
  if (TypeCtor === String) {
    if (typeof val === 'string') return val;
    if (typeof val === 'number' || typeof val === 'boolean' || typeof val === 'bigint') {
      return String(val);
    }
    return val;
  }
  if (TypeCtor === Boolean) {
    if (typeof val === 'boolean') return val;
    if (typeof val === 'string') {
      const norm = val.trim().toLowerCase();
      if (TRUTHY_STRINGS.has(norm)) return true;
      if (FALSY_STRINGS.has(norm)) return false;
    }
    if (val === 1) return true;
    if (val === 0) return false;
    return val;
  }
  if (TypeCtor === Date) {
    if (isDate(val)) return val;
    if (typeof val === 'string' && val.trim().length > 0) {
      const d = new Date(val);
      return Number.isNaN(d.getTime()) ? val : d;
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      const d = new Date(val);
      return Number.isNaN(d.getTime()) ? val : d;
    }
    return val;
  }
  if (TypeCtor === BigInt) {
    if (typeof val === 'bigint') return val;
    if (typeof val === 'number' && Number.isInteger(val)) return BigInt(val);
    if (typeof val === 'string' && val.trim().length > 0) {
      try {
        return BigInt(val.trim());
      } catch {
        return val;
      }
    }
    return val;
  }
  if (typeof TypeCtor === 'function' && isDtoOrPlainObject(val)) {
    if (val instanceof TypeCtor || opts.skipNestedDtoHydration) return val;
    const childOpts = {
      whitelist: opts.whitelist,
      forbidNonWhitelisted: opts.forbidNonWhitelisted,
      skipNestedForbiddenCheck: opts.skipNestedForbiddenCheck,
      groups: opts.groups,
      hydratedInstances: opts.hydratedInstances,
      _forbiddenCleanMemo: opts._forbiddenCleanMemo,
      _forbiddenScanBudget: opts._forbiddenScanBudget,
      _forbiddenStripBudget: opts._forbiddenStripBudget,
      _budget: budget,
    };
    return plainToInstanceInternal(TypeCtor, val, childOpts, depth + 1, path);
  }
  return val;
}

/**
 * Internal recursive implementation of `plainToInstance` with nesting depth guard.
 * @template T
 * @param {new (...args: any[]) => T} DtoClass
 * @param {unknown} plain
 * @param {Record<string, any>} opts
 * @param {number} depth
 * @param {readonly (string | number)[]} [path=[]]
 * @returns {T}
 */
function plainToInstanceInternal(DtoClass, plain, opts, depth, path = []) {
  if (depth > MAX_NESTING_DEPTH) {
    throw new SchemaValidationError([
      { path: path.slice(), code: 'max_depth', message: `Maximum DTO nesting depth (${MAX_NESTING_DEPTH}) exceeded` },
    ]);
  }
  if (typeof DtoClass !== 'function') {
    throw new TypeError('plainToInstance() expects a DTO class constructor');
  }

  const budget = opts._budget ?? { count: 0, limit: MAX_GRAPH_NODES };
  budget.count += 1;
  if (budget.count > budget.limit) {
    throw new SchemaValidationError([
      {
        path: path.slice(),
        code: 'max_complexity',
        message: `Maximum DTO hydration node limit (${budget.limit}) exceeded`,
      },
    ]);
  }

  const resolved = getResolvedClassMeta(DtoClass);
  const instance = new DtoClass();
  if (!isDtoOrPlainObject(plain)) {
    if (opts.hydratedInstances instanceof WeakSet) {
      opts.hydratedInstances.add(instance);
    }
    return instance;
  }

  const forbiddenCleanMemo = opts._forbiddenCleanMemo ?? new Map();
  const forbiddenScanBudget = opts._forbiddenScanBudget ?? { nodes: 0 };
  const forbiddenStripBudget = opts._forbiddenStripBudget ?? { nodes: 0 };
  const effectiveOpts =
    opts._budget === budget &&
    opts._forbiddenCleanMemo === forbiddenCleanMemo &&
    opts._forbiddenScanBudget === forbiddenScanBudget &&
    opts._forbiddenStripBudget === forbiddenStripBudget
      ? opts
      : {
          ...opts,
          _budget: budget,
          _forbiddenCleanMemo: forbiddenCleanMemo,
          _forbiddenScanBudget: forbiddenScanBudget,
          _forbiddenStripBudget: forbiddenStripBudget,
        };

  const whitelist = Boolean(opts.whitelist || opts.forbidNonWhitelisted);
  const forbidNonWhitelisted = Boolean(opts.forbidNonWhitelisted);
  const preserveExtraneousForValidation = Boolean(opts.preserveExtraneousForValidation);
  const activeGroups = opts.groups;
  const allowedProps = opts.allowedProperties instanceof Set ? opts.allowedProperties : null;
  const extraKeys = opts.extraKeys instanceof Set ? opts.extraKeys : null;
  const dtoPropList = allowedProps
    ? resolved.propertyNames.filter((p) => allowedProps.has(p))
    : resolved.propertyNames;
  const activeDtoProps = dtoPropList.filter((p) => !isPropertyExcludedForClass(resolved, p, activeGroups));

  // Build map from exposeName -> propertyName so renamed incoming keys work too
  /** @type {Map<string, string>} */
  const aliasToProp = new Map();
  for (const propName of activeDtoProps) {
    const pm = resolved.properties[propName];
    if (pm.exposeName) {
      aliasToProp.set(pm.exposeName, propName);
    }
  }

  // Whitelisted keys are strictly active (non-excluded) decorated DTO properties
  // (and their @Expose({ name }) aliases) — excluded and undecorated fields are never mass-assignable.
  const allowedKeys = new Set(activeDtoProps);
  for (const alias of aliasToProp.keys()) {
    allowedKeys.add(alias);
  }
  if (extraKeys) {
    for (const ek of extraKeys) allowedKeys.add(ek);
  }

  // Track explicitly excluded DTO properties (and their @Expose({ name }) aliases)
  // so passthrough mode copies projected-out keys (.omit()/.pick()) without leaking @Exclude() / group-excluded fields.
  /** @type {Set<string>} */
  const excludedKeys = new Set();
  for (const propName of resolved.propertyNames) {
    if (isPropertyExcludedForClass(resolved, propName, activeGroups)) {
      excludedKeys.add(propName);
      const alias = resolved.properties[propName]?.exposeName;
      if (alias) excludedKeys.add(alias);
    }
  }

  // Build a prototype-pollution-free plain view for @Transform({ obj })
  /** @type {Record<string, unknown>} */
  const safePlain = {};
  /** @type {import('./errors.js').SchemaIssue[]} */
  const strictIssues = [];
  for (const key of Object.getOwnPropertyNames(plain)) {
    if (isForbiddenKey(key)) {
      if (forbidNonWhitelisted) {
        strictIssues.push({
          path: path.concat(key),
          code: 'forbidden_key',
          message: `Forbidden property key "${key}" is not allowed`,
        });
      }
      continue;
    }
    if (!Object.prototype.propertyIsEnumerable.call(plain, key)) continue;
    let rawVal = /** @type {any} */ (plain)[key];
    if (!opts.skipNestedForbiddenCheck && rawVal !== null && typeof rawVal === 'object') {
      const scan = findNestedForbiddenKey(rawVal, new Map(), depth + 1, forbiddenCleanMemo, forbiddenScanBudget);
      if (scan) {
        if (scan.kind === 'max_depth') {
          throw new SchemaValidationError([
            {
              path: path.concat(key, ...scan.path),
              code: 'max_depth',
              message: `Maximum nesting depth (${MAX_NESTING_DEPTH}) exceeded`,
            },
          ]);
        }
        if (scan.kind === 'max_complexity') {
          throw new SchemaValidationError([
            {
              path: path.concat(key, ...scan.path),
              code: 'max_complexity',
              message: `Maximum DTO graph traversal node limit (${MAX_GRAPH_NODES}) exceeded`,
            },
          ]);
        }
        if (forbidNonWhitelisted) {
          const badKey = scan.path[scan.path.length - 1];
          strictIssues.push({
            path: path.concat(key, ...scan.path),
            code: 'forbidden_key',
            message: `Forbidden property key "${badKey}" is not allowed`,
          });
        } else {
          rawVal = stripForbiddenKeysDeep(rawVal, depth + 1, new Map(), forbiddenStripBudget);
        }
      }
    }
    defineSafeProperty(safePlain, key, rawVal);
    if (!allowedKeys.has(key) && forbidNonWhitelisted) {
      strictIssues.push({
        path: path.concat(key),
        code: 'whitelistValidation',
        message: `property ${key} should not exist`,
      });
    }
  }

  if (forbidNonWhitelisted && strictIssues.length > 0) {
    throw new SchemaValidationError(strictIssues);
  }

  const excludeClassForClass = isClassExcludedForClass(resolved);

  // Preserve extraneous keys when hydrating a nested plain object for forbidNonWhitelisted validation
  // (even when the child DTO class has class-level @Exclude()), or copy unknown & projected-out keys when not whitelisting.
  if (preserveExtraneousForValidation) {
    for (const key of Object.keys(safePlain)) {
      if (!allowedKeys.has(key)) {
        defineSafeProperty(/** @type {any} */ (instance), key, safePlain[key]);
      }
    }
  } else if (!whitelist && !excludeClassForClass) {
    for (const key of Object.keys(safePlain)) {
      if (
        !allowedKeys.has(key) &&
        !excludedKeys.has(key) &&
        !isPrototypeMethodOrReadonlyGetter(instance, key)
      ) {
        defineSafeProperty(/** @type {any} */ (instance), key, safePlain[key]);
      }
    }
  }

  // Process all active DTO properties
  for (const propName of activeDtoProps) {
    const pm = resolved.properties[propName];

    const sourceKey =
      hasOwn(safePlain, propName)
        ? propName
        : (pm.exposeName && hasOwn(safePlain, pm.exposeName) ? pm.exposeName : null);

    let val = sourceKey !== null ? safePlain[sourceKey] : /** @type {any} */ (instance)[propName];

    const isPartialProp = Boolean(
      opts.partial || (opts.partialProperties instanceof Set && opts.partialProperties.has(propName)),
    );

    // Apply @Default when undefined (skipped for omitted properties in partial mode)
    if (val === undefined && pm.hasDefault && !isPartialProp) {
      val =
        typeof pm.defaultValue === 'function'
          ? /** @type {() => unknown} */ (pm.defaultValue)()
          : cloneDefaultValue(pm.defaultValue);
    }

    // Apply @Type(() => Target) recursion / primitive coercion
    if (pm.typeFn && val !== undefined && val !== null) {
      const skipOversized =
        opts.skipOversizedArrayHydration &&
        Array.isArray(val) &&
        pm.transforms.length === 0 &&
        pm.rules.some(
          (r) =>
            r.kind === 'arrayMaxSize' &&
            matchesGroups(r.groups, r.always, activeGroups) &&
            val.length > r.meta.max,
        );
      if (!skipOversized) {
        const TypeCtor = pm.typeFn();
        val = convertWithTypeCtor(TypeCtor, val, effectiveOpts, depth, path.concat(propName));
      }
    }

    // Apply @Transform / @Trim / @ToLowerCase / @ToNumber / @ToBoolean / @ToDate
    for (const tr of pm.transforms) {
      if (tr.toPlainOnly && !tr.toClassOnly) continue;
      if (!matchesGroups(tr.groups, false, activeGroups)) continue;
      const prevVal = val;
      val = tr.fn({ value: val, obj: safePlain, key: propName });
      if (isThenable(val) && val !== prevVal) {
        Promise.resolve(val).catch(() => {});
        throw new TypeError(
          '@Transform() callbacks must be synchronous: the callback returned a Promise.',
        );
      }
    }

    if (val !== undefined || sourceKey !== null || hasOwn(/** @type {any} */ (instance), propName)) {
      defineSafeProperty(/** @type {any} */ (instance), propName, val);
    }
  }

  if (opts.hydratedInstances instanceof WeakSet) {
    opts.hydratedInstances.add(instance);
  }
  return instance;
}

/**
 * Instantiates a DTO class (or array of DTOs) from plain JSON/object data.
 * Strips `__proto__`/`constructor`/`prototype`, applies `@Default`, `@Type`, and `@Transform`.
 *
 * @template T
 * @param {new (...args: any[]) => T} DtoClass
 * @param {unknown} plain
 * @param {{ whitelist?: boolean, forbidNonWhitelisted?: boolean, groups?: readonly string[] }} [options={}]
 * @returns {any}
 */
export function plainToInstance(DtoClass, plain, options = {}) {
  if (Array.isArray(plain)) {
    return plain.map((item) => plainToInstanceInternal(DtoClass, item, options, 0));
  }
  return plainToInstanceInternal(DtoClass, plain, options, 0);
}

/**
 * Serializes a DTO instance (or array of instances) into a plain JSON-safe object,
 * respecting `@Exclude()`, `@Expose()`, and `excludeExtraneousValues`.
 *
 * @param {unknown} instance
 * @param {{ excludeExtraneousValues?: boolean, groups?: readonly string[] }} [options={}]
 * @returns {any}
 */
export function instanceToPlain(instance, options = {}) {
  return instanceToPlainInternal(instance, options, new Map(), 0, { count: 0, limit: MAX_GRAPH_NODES });
}

/**
 * @param {unknown} value
 * @param {{ excludeExtraneousValues?: boolean, groups?: readonly string[] }} options
 * @param {Map<unknown, unknown>} activeAncestors
 * @param {number} depth
 * @param {{ count: number, limit: number }} budget
 * @returns {any}
 */
function instanceToPlainInternal(value, options, activeAncestors, depth, budget) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (depth > MAX_NESTING_DEPTH) {
    throw new SchemaValidationError([
      {
        path: [],
        code: 'max_depth',
        message: `Maximum serialization nesting depth (${MAX_NESTING_DEPTH}) exceeded`,
      },
    ]);
  }
  if (activeAncestors.has(value)) {
    return activeAncestors.get(value);
  }
  if (isDate(value)) {
    return new Date(getDateTime(value));
  }
  const proto = Object.getPrototypeOf(value);
  const ctor = proto ? proto.constructor : undefined;
  const hasMeta = typeof ctor === 'function' && isDtoClass(ctor);
  if (
    ArrayBuffer.isView(value) ||
    isArrayBuffer(value) ||
    isSharedArrayBuffer(value) ||
    isRegExp(value) ||
    isMap(value) ||
    isSet(value) ||
    (!hasMeta && isTemporalObject(value))
  ) {
    return value;
  }

  budget.count += 1;
  if (budget.count > budget.limit) {
    throw new SchemaValidationError([
      {
        path: [],
        code: 'max_complexity',
        message: `Maximum serialization node limit (${budget.limit}) exceeded`,
      },
    ]);
  }

  if (Array.isArray(value)) {
    /** @type {unknown[]} */
    const outArr = [];
    activeAncestors.set(value, outArr);
    try {
      for (let i = 0; i < value.length; i++) {
        outArr.push(instanceToPlainInternal(value[i], options, activeAncestors, depth + 1, budget));
      }
      return outArr;
    } finally {
      activeAncestors.delete(value);
    }
  }

  const resolved = hasMeta ? getResolvedClassMeta(ctor) : null;
  const excludeClassForPlain = Boolean(
    resolved?.excludeClass && (!resolved.excludeClassToClassOnly || resolved.excludeClassToPlainOnly),
  );
  const excludeAllByDefault = Boolean(options.excludeExtraneousValues || excludeClassForPlain);
  const activeGroups = options.groups;

  /** @type {Record<string, unknown>} */
  const out = {};
  activeAncestors.set(value, out);
  try {
    const keys = Object.keys(value);

    for (const key of keys) {
      if (isForbiddenKey(key)) continue;
      const pm = resolved ? resolved.properties[key] : null;

      // Determine exclusion / exposure
      if (pm) {
        if (
          pm.exclude &&
          (!pm.excludeToClassOnly || pm.excludeToPlainOnly) &&
          matchesGroups(pm.excludeGroups, false, activeGroups)
        ) {
          continue;
        }
        if (excludeAllByDefault) {
          if (!pm.expose) continue;
          if (pm.exposeGroups && !matchesGroups(pm.exposeGroups, false, activeGroups)) continue;
        } else if (pm.expose && pm.exposeGroups && !matchesGroups(pm.exposeGroups, false, activeGroups)) {
          continue;
        }
      } else if (excludeAllByDefault) {
        continue;
      }

      let fieldVal = /** @type {any} */ (value)[key];

      if (pm) {
        for (const tr of pm.transforms) {
          if (tr.toClassOnly && !tr.toPlainOnly) continue;
          if (!matchesGroups(tr.groups, false, activeGroups)) continue;
          const prevFieldVal = fieldVal;
          fieldVal = tr.fn({ value: fieldVal, obj: /** @type {any} */ (value), key });
          if (isThenable(fieldVal) && fieldVal !== prevFieldVal) {
            Promise.resolve(fieldVal).catch(() => {});
            throw new TypeError(
              '@Transform() callbacks must be synchronous: the callback returned a Promise.',
            );
          }
        }
      }

      const outKey = pm?.exposeName && !isForbiddenKey(pm.exposeName) ? pm.exposeName : key;
      defineSafeProperty(out, outKey, instanceToPlainInternal(fieldVal, options, activeAncestors, depth + 1, budget));
    }

    return out;
  } finally {
    activeAncestors.delete(value);
  }
}

// ---------------------------------------------------------------------------
// Validation: `ClassValidationError`, `validateSync`, `validate`, `validateOrReject`
// ---------------------------------------------------------------------------

/**
 * Structured property validation error returned by `validate()` / `validateSync()`.
 */
export class ClassValidationError {
  /**
   * @param {{
   *   target?: object,
   *   property: string,
   *   value?: unknown,
   *   constraints?: Record<string, string>,
   *   children?: ClassValidationError[],
   * }} init
   */
  constructor(init) {
    if (init.target !== undefined) {
      this.target = init.target;
    }
    /** @type {string} */
    this.property = init.property;
    /** @type {unknown} */
    this.value = init.value;
    /** @type {Record<string, string>} */
    this.constraints = init.constraints ? { ...init.constraints } : {};
    /** @type {ClassValidationError[]} */
    this.children = Array.isArray(init.children) ? init.children : [];
  }
}

/**
 * Shared traversal state for `validateInstanceInternal` and `collectNestedForbiddenErrors`.
 * Provides cycle tracking, depth-aware height memoization (O(V + E) on diamond DAGs), and a node budget.
 * @returns {{
 *   activeDepths: Map<unknown, number>,
 *   activePlainDepths: Map<Function, Map<object, number>>,
 *   forbiddenCleanMemo: Map<object, { height: number, deepestKey: string | null, deepestChild?: unknown }>,
 *   validatedCleanMemo: Map<object, { height: number }>,
 *   validatedHydratedCleanMemo: Map<object, { height: number }>,
 *   hydratedPlainCleanMemo: Map<Function, Map<object, { height: number }>>,
 *   budget: { count: number, limit: number },
 * }}
 */
function createValidationWalkState() {
  return {
    activeDepths: new Map(),
    activePlainDepths: new Map(),
    forbiddenCleanMemo: new Map(),
    validatedCleanMemo: new Map(),
    validatedHydratedCleanMemo: new Map(),
    hydratedPlainCleanMemo: new Map(),
    budget: { count: 0, limit: MAX_GRAPH_NODES },
  };
}

/**
 * Internal height-memoized forbidden-key & max-depth error collector (`O(V + E)` on clean diamond DAGs).
 * @param {unknown} value
 * @param {ReturnType<typeof createValidationWalkState>} state
 * @param {number} depth
 * @returns {{ errors: ClassValidationError[], height: number, lowlink: number }}
 */
function collectNestedForbiddenErrorsWithMeta(value, state, depth) {
  if (value === null || typeof value !== 'object') {
    return { errors: [], height: -1, lowlink: Infinity };
  }
  if (depth > MAX_NESTING_DEPTH) {
    return {
      errors: [
        new ClassValidationError({
          property: '',
          value,
          constraints: { maxDepth: `Maximum validation nesting depth (${MAX_NESTING_DEPTH}) exceeded` },
        }),
      ],
      height: 0,
      lowlink: Infinity,
    };
  }
  const activeAt = state.activeDepths.get(value);
  if (activeAt !== undefined) {
    return { errors: [], height: 0, lowlink: activeAt };
  }
  const cached = state.forbiddenCleanMemo.get(value);
  if (cached !== undefined) {
    if (depth + cached.height <= MAX_NESTING_DEPTH) {
      return { errors: [], height: cached.height, lowlink: Infinity };
    }
    const maxPath = reconstructMaxDepthPath(value, depth, state.forbiddenCleanMemo);
    /** @type {ClassValidationError} */
    let leafErr = new ClassValidationError({
      property: '',
      value,
      constraints: { maxDepth: `Maximum validation nesting depth (${MAX_NESTING_DEPTH}) exceeded` },
    });
    for (let i = maxPath.length - 1; i >= 0; i -= 1) {
      leafErr = new ClassValidationError({
        property: maxPath[i],
        children: [leafErr],
      });
    }
    return { errors: [leafErr], height: cached.height, lowlink: Infinity };
  }

  state.budget.count += 1;
  if (state.budget.count > state.budget.limit) {
    return {
      errors: [
        new ClassValidationError({
          property: '',
          value,
          constraints: { maxComplexity: `Maximum validation node limit (${state.budget.limit}) exceeded` },
        }),
      ],
      height: 0,
      lowlink: Infinity,
    };
  }

  /** @type {ClassValidationError[]} */
  const found = [];
  if (ArrayBuffer.isView(value) || isArrayBuffer(value) || isSharedArrayBuffer(value)) {
    for (const fk of FORBIDDEN_KEYS) {
      if (hasOwn(value, fk)) {
        found.push(
          new ClassValidationError({
            target: value,
            property: fk,
            value: /** @type {any} */ (value)[fk],
            constraints: { forbidden_key: `Forbidden property key "${fk}" is not allowed` },
          }),
        );
      }
    }
    if (found.length === 0) {
      state.forbiddenCleanMemo.set(value, { height: 0, deepestKey: null });
    }
    return { errors: found, height: 0, lowlink: Infinity };
  }

  state.activeDepths.set(value, depth);
  let maxHeight = 0;
  /** @type {string | null} */
  let deepestKey = null;
  /** @type {unknown} */
  let deepestChild;
  let minLowlink = Infinity;
  try {
    if (Array.isArray(value)) {
      for (const fk of FORBIDDEN_KEYS) {
        if (hasOwn(value, fk)) {
          found.push(
            new ClassValidationError({
              target: value,
              property: fk,
              value: /** @type {any} */ (value)[fk],
              constraints: { forbidden_key: `Forbidden property key "${fk}" is not allowed` },
            }),
          );
        }
      }
      const arrKeys = Object.keys(value);
      for (let i = 0; i < arrKeys.length; i++) {
        const k = arrKeys[i];
        const elemVal = /** @type {any} */ (value)[k];
        const sub = collectNestedForbiddenErrorsWithMeta(elemVal, state, depth + 1);
        if (sub.lowlink < minLowlink) minLowlink = sub.lowlink;
        const childH = sub.height + 1;
        if (childH > maxHeight) {
          maxHeight = childH;
          deepestKey = k;
          deepestChild = elemVal;
        }
        if (sub.errors.length > 0) {
          found.push(
            new ClassValidationError({
              target: value,
              property: k,
              value: elemVal,
              children: sub.errors,
            }),
          );
          if (state.budget.count > state.budget.limit) break;
        }
      }
    } else if (isMap(value)) {
      for (const fk of FORBIDDEN_KEYS) {
        if (hasOwn(value, fk)) {
          found.push(
            new ClassValidationError({
              target: value,
              property: fk,
              value: /** @type {any} */ (value)[fk],
              constraints: { forbidden_key: `Forbidden property key "${fk}" is not allowed` },
            }),
          );
        }
      }
      for (const ownKey of Object.keys(value)) {
        if (isForbiddenKey(ownKey)) continue;
        const ownVal = /** @type {any} */ (value)[ownKey];
        const sub = collectNestedForbiddenErrorsWithMeta(ownVal, state, depth + 1);
        if (sub.lowlink < minLowlink) minLowlink = sub.lowlink;
        const childH = sub.height + 1;
        if (childH > maxHeight) {
          maxHeight = childH;
          deepestKey = ownKey;
          deepestChild = ownVal;
        }
        if (sub.errors.length > 0) {
          found.push(
            new ClassValidationError({
              target: value,
              property: ownKey,
              value: ownVal,
              children: sub.errors,
            }),
          );
          if (state.budget.count > state.budget.limit) break;
        }
      }
      if (state.budget.count <= state.budget.limit) {
        let idx = 0;
        for (const [k, v] of Map.prototype.entries.call(value)) {
          const seg = String(idx);
          const subK = collectNestedForbiddenErrorsWithMeta(k, state, depth + 1);
          if (subK.lowlink < minLowlink) minLowlink = subK.lowlink;
          if (subK.height + 1 > maxHeight) {
            maxHeight = subK.height + 1;
            deepestKey = seg;
            deepestChild = k;
          }
          if (subK.errors.length > 0) {
            found.push(
              new ClassValidationError({
                target: value,
                property: seg,
                value: k,
                children: subK.errors,
              }),
            );
            if (state.budget.count > state.budget.limit) break;
          }
          const subV = collectNestedForbiddenErrorsWithMeta(v, state, depth + 1);
          if (subV.lowlink < minLowlink) minLowlink = subV.lowlink;
          if (subV.height + 1 > maxHeight) {
            maxHeight = subV.height + 1;
            deepestKey = seg;
            deepestChild = v;
          }
          if (subV.errors.length > 0) {
            found.push(
              new ClassValidationError({
                target: value,
                property: seg,
                value: v,
                children: subV.errors,
              }),
            );
            if (state.budget.count > state.budget.limit) break;
          }
          idx += 1;
        }
      }
    } else if (isSet(value)) {
      for (const fk of FORBIDDEN_KEYS) {
        if (hasOwn(value, fk)) {
          found.push(
            new ClassValidationError({
              target: value,
              property: fk,
              value: /** @type {any} */ (value)[fk],
              constraints: { forbidden_key: `Forbidden property key "${fk}" is not allowed` },
            }),
          );
        }
      }
      for (const ownKey of Object.keys(value)) {
        if (isForbiddenKey(ownKey)) continue;
        const ownVal = /** @type {any} */ (value)[ownKey];
        const sub = collectNestedForbiddenErrorsWithMeta(ownVal, state, depth + 1);
        if (sub.lowlink < minLowlink) minLowlink = sub.lowlink;
        const childH = sub.height + 1;
        if (childH > maxHeight) {
          maxHeight = childH;
          deepestKey = ownKey;
          deepestChild = ownVal;
        }
        if (sub.errors.length > 0) {
          found.push(
            new ClassValidationError({
              target: value,
              property: ownKey,
              value: ownVal,
              children: sub.errors,
            }),
          );
          if (state.budget.count > state.budget.limit) break;
        }
      }
      if (state.budget.count <= state.budget.limit) {
        let idx = 0;
        for (const entryVal of Set.prototype.values.call(value)) {
          const seg = String(idx);
          const sub = collectNestedForbiddenErrorsWithMeta(entryVal, state, depth + 1);
          if (sub.lowlink < minLowlink) minLowlink = sub.lowlink;
          if (sub.height + 1 > maxHeight) {
            maxHeight = sub.height + 1;
            deepestKey = seg;
            deepestChild = entryVal;
          }
          if (sub.errors.length > 0) {
            found.push(
              new ClassValidationError({
                target: value,
                property: seg,
                value: entryVal,
                children: sub.errors,
              }),
            );
            if (state.budget.count > state.budget.limit) break;
          }
          idx += 1;
        }
      }
    } else {
      for (const key of Object.getOwnPropertyNames(value)) {
        if (isForbiddenKey(key)) {
          found.push(
            new ClassValidationError({
              target: value,
              property: key,
              value: /** @type {any} */ (value)[key],
              constraints: { forbidden_key: `Forbidden property key "${key}" is not allowed` },
            }),
          );
          continue;
        }
        if (!Object.prototype.propertyIsEnumerable.call(value, key)) continue;
        const propVal = /** @type {any} */ (value)[key];
        const sub = collectNestedForbiddenErrorsWithMeta(propVal, state, depth + 1);
        if (sub.lowlink < minLowlink) minLowlink = sub.lowlink;
        const childH = sub.height + 1;
        if (childH > maxHeight) {
          maxHeight = childH;
          deepestKey = key;
          deepestChild = propVal;
        }
        if (sub.errors.length > 0) {
          found.push(
            new ClassValidationError({
              target: value,
              property: key,
              value: propVal,
              children: sub.errors,
            }),
          );
          if (state.budget.count > state.budget.limit) break;
        }
      }
    }
    if (found.length === 0 && minLowlink >= depth) {
      state.forbiddenCleanMemo.set(value, { height: maxHeight, deepestKey, deepestChild });
    }
    return { errors: found, height: maxHeight, lowlink: minLowlink };
  } finally {
    state.activeDepths.delete(value);
  }
}

/**
 * Recursively collects `ClassValidationError` trees for own/nested forbidden prototype-pollution keys
 * or excessive nesting depth inside arbitrary plain objects/arrays.
 * @param {unknown} value
 * @param {ReturnType<typeof createValidationWalkState>} state
 * @param {number} depth
 * @returns {ClassValidationError[]}
 */
function collectNestedForbiddenErrors(value, state, depth) {
  return collectNestedForbiddenErrorsWithMeta(value, state, depth).errors;
}

/**
 * Internal recursive validation of a DTO instance returning errors plus subtree height/lowlink for memoization.
 * @param {any} instance
 * @param {Record<string, any>} opts
 * @param {ReturnType<typeof createValidationWalkState>} state
 * @param {number} depth
 * @returns {{ errors: ClassValidationError[], height: number, lowlink: number }}
 */
function validateInstanceWithMeta(instance, opts, state, depth) {
  if (depth > MAX_NESTING_DEPTH) {
    return {
      errors: [
        new ClassValidationError({
          property: '',
          value: instance,
          constraints: { maxDepth: `Maximum validation nesting depth (${MAX_NESTING_DEPTH}) exceeded` },
        }),
      ],
      height: 0,
      lowlink: Infinity,
    };
  }
  if (!isDtoOrPlainObject(instance)) {
    return {
      errors: [
        new ClassValidationError({
          property: '',
          value: instance,
          constraints: { isObject: `Expected DTO object instance, received ${describeValueType(instance)}` },
        }),
      ],
      height: 0,
      lowlink: Infinity,
    };
  }
  const activeAt = state.activeDepths.get(instance);
  if (activeAt !== undefined) {
    return { errors: [], height: 0, lowlink: activeAt };
  }

  const skipWhitelistHere = Boolean(opts.skipRootWhitelistCheck || opts.hydratedInstances?.has(instance));
  const canMemo = depth > 0;
  const cleanMap = skipWhitelistHere ? state.validatedHydratedCleanMemo : state.validatedCleanMemo;
  if (canMemo) {
    const cached = cleanMap.get(instance);
    if (cached !== undefined) {
      if (depth + cached.height <= MAX_NESTING_DEPTH) {
        return { errors: [], height: cached.height, lowlink: Infinity };
      }
      return {
        errors: [
          new ClassValidationError({
            property: '',
            value: instance,
            constraints: { maxDepth: `Maximum validation nesting depth (${MAX_NESTING_DEPTH}) exceeded` },
          }),
        ],
        height: cached.height,
        lowlink: Infinity,
      };
    }
  }

  state.budget.count += 1;
  if (state.budget.count > state.budget.limit) {
    return {
      errors: [
        new ClassValidationError({
          property: '',
          value: instance,
          constraints: { maxComplexity: `Maximum validation node limit (${state.budget.limit}) exceeded` },
        }),
      ],
      height: 0,
      lowlink: Infinity,
    };
  }

  state.activeDepths.set(instance, depth);
  let maxHeight = 0;
  let minLowlink = Infinity;
  try {
    const proto = Object.getPrototypeOf(instance);
    const ctor = proto ? proto.constructor : undefined;
    const resolved = typeof ctor === 'function' ? getResolvedClassMeta(ctor) : null;
    /** @type {ClassValidationError[]} */
    const errors = [];

    // Always detect forbidden own prototype-pollution keys
    for (const key of Object.getOwnPropertyNames(instance)) {
      if (isForbiddenKey(key)) {
        errors.push(
          new ClassValidationError({
            target: instance,
            property: key,
            value: instance[key],
            constraints: { forbidden_key: `Forbidden property key "${key}" is not allowed` },
          }),
        );
      }
    }

    if (!resolved) {
      for (const key of Object.keys(instance)) {
        if (isForbiddenKey(key)) continue;
        const sub = collectNestedForbiddenErrorsWithMeta(instance[key], state, depth + 1);
        if (sub.lowlink < minLowlink) minLowlink = sub.lowlink;
        if (sub.height + 1 > maxHeight) maxHeight = sub.height + 1;
        if (sub.errors.length > 0) {
          errors.push(
            new ClassValidationError({
              target: instance,
              property: key,
              value: instance[key],
              children: sub.errors,
            }),
          );
        }
      }
      if (canMemo && errors.length === 0 && minLowlink >= depth) {
        cleanMap.set(instance, { height: maxHeight });
      }
      return { errors, height: maxHeight, lowlink: minLowlink };
    }

    const activeGroups = opts.groups;
    const skipMissing = Boolean(opts.skipMissingProperties);
    const partialMode = Boolean(opts.partial);
    const partialProps = opts.partialProperties instanceof Set ? opts.partialProperties : null;
    const requiredProps = opts.requiredProperties instanceof Set ? opts.requiredProperties : null;
    const stopAtFirst = Boolean(opts.stopAtFirstError);
    const allowedProps = opts.allowedProperties instanceof Set ? opts.allowedProperties : null;
    const extraKeys = opts.extraKeys instanceof Set ? opts.extraKeys : null;
    const dtoPropList = allowedProps
      ? resolved.propertyNames.filter((p) => allowedProps.has(p))
      : resolved.propertyNames;
    const activeDtoProps = dtoPropList.filter((p) => !isPropertyExcludedForClass(resolved, p, activeGroups));
    const activeDtoPropSet = new Set(activeDtoProps);

    // Scan own enumerable non-active properties for nested forbidden keys before optional whitelist stripping
    for (const key of Object.keys(instance)) {
      if (isForbiddenKey(key) || activeDtoPropSet.has(key)) continue;
      const val = instance[key];
      if (val !== null && typeof val === 'object') {
        const sub = collectNestedForbiddenErrorsWithMeta(val, state, depth + 1);
        if (sub.lowlink < minLowlink) minLowlink = sub.lowlink;
        if (sub.height + 1 > maxHeight) maxHeight = sub.height + 1;
        if (sub.errors.length > 0) {
          errors.push(
            new ClassValidationError({
              target: instance,
              property: key,
              value: val,
              children: sub.errors,
            }),
          );
        }
      }
    }

    if (!skipWhitelistHere && (opts.whitelist || opts.forbidNonWhitelisted)) {
      const allowed = new Set(activeDtoProps);
      if (extraKeys) {
        for (const ek of extraKeys) allowed.add(ek);
      }
      for (const key of Object.keys(instance)) {
        if (isForbiddenKey(key)) continue;
        if (!allowed.has(key)) {
          // Skip uninitialized `undefined` class fields declared on the DTO (e.g. excluded/group-filtered properties)
          if (hasOwn(resolved.properties, key) && instance[key] === undefined) {
            continue;
          }
          if (opts.forbidNonWhitelisted) {
            errors.push(
              new ClassValidationError({
                target: instance,
                property: key,
                value: instance[key],
                constraints: { whitelistValidation: `property ${key} should not exist` },
              }),
            );
          } else if (opts.whitelist) {
            delete instance[key];
          }
        }
      }
    }

    const nestedHydrateOpts = {
      whitelist: Boolean(opts.whitelist || opts.forbidNonWhitelisted),
      forbidNonWhitelisted: false,
      groups: activeGroups,
      skipNestedDtoHydration: true,
      _forbiddenCleanMemo: state.forbiddenCleanMemo,
      _budget: state.budget,
    };

    const childValidateOpts = {
      groups: activeGroups,
      skipMissingProperties: opts.skipMissingProperties,
      whitelist: opts.whitelist,
      forbidNonWhitelisted: opts.forbidNonWhitelisted,
      stopAtFirstError: opts.stopAtFirstError,
      hydratedInstances: opts.hydratedInstances,
    };

    const hydratedChildValidateOpts = {
      ...childValidateOpts,
      skipRootWhitelistCheck: true,
    };

    /**
     * Scans a nested plain object recursively for forbidden prototype-pollution keys and
     * enforces `forbidNonWhitelisted` / `whitelist` against the target DTO's active (non-excluded) keys.
     * @param {any} rawObj
     * @param {Function} ExpectedCtor
     * @returns {{ errors: ClassValidationError[], height: number, lowlink: number }}
     */
    const inspectNestedPlainObject = (rawObj, ExpectedCtor) => {
      const sub = collectNestedForbiddenErrorsWithMeta(rawObj, state, depth + 1);
      const nestedErrors = sub.errors.slice();
      if (opts.whitelist || opts.forbidNonWhitelisted) {
        const childResolved = getResolvedClassMeta(ExpectedCtor);
        const childAllowed = new Set();
        for (const p of childResolved.propertyNames) {
          if (isPropertyExcludedForClass(childResolved, p, activeGroups)) continue;
          childAllowed.add(p);
          const alias = childResolved.properties[p]?.exposeName;
          if (alias) childAllowed.add(alias);
        }
        for (const k of Object.keys(rawObj)) {
          if (isForbiddenKey(k)) continue;
          if (!childAllowed.has(k)) {
            if (opts.forbidNonWhitelisted) {
              nestedErrors.push(
                new ClassValidationError({
                  target: rawObj,
                  property: k,
                  value: rawObj[k],
                  constraints: { whitelistValidation: `property ${k} should not exist` },
                }),
              );
            } else if (opts.whitelist) {
              delete rawObj[k];
            }
          }
        }
      }
      return { errors: nestedErrors, height: sub.height, lowlink: sub.lowlink };
    };

    /**
     * Hydrates a nested plain object for validation, gracefully absorbing max_depth errors
     * already reported by `inspectNestedPlainObject`.
     * @param {any} ExpectedCtor
     * @param {any} rawObj
     * @returns {any}
     */
    const hydrateNestedForValidation = (ExpectedCtor, rawObj) => {
      try {
        return plainToInstanceInternal(ExpectedCtor, rawObj, nestedHydrateOpts, depth + 1);
      } catch (err) {
        if (err instanceof SchemaValidationError) {
          return new ExpectedCtor();
        }
        throw err;
      }
    };

    /**
     * Validates a single nested child object (plain or DTO instance) with height memoization.
     * @param {any} childVal
     * @param {any} ExpectedCtor
     * @returns {{ errors: ClassValidationError[], height: number, lowlink: number }}
     */
    const validateNestedChild = (childVal, ExpectedCtor) => {
      const needsHydrate = Boolean(ExpectedCtor && isDtoClass(ExpectedCtor) && !(childVal instanceof ExpectedCtor));
      if (!needsHydrate) {
        const childProto = childVal !== null && typeof childVal === 'object' ? Object.getPrototypeOf(childVal) : null;
        const childCtor = childProto ? childProto.constructor : null;
        const childIsDto = typeof childCtor === 'function' && childCtor !== Object && isDtoClass(childCtor);
        if (!childIsDto && !(ExpectedCtor && isDtoClass(ExpectedCtor))) {
          // `@ValidateNested()` without `@Type(() => Dto)` on a plain object has no rules to apply.
          // Reporting it as valid let unvalidated nested input through; fail closed instead
          // (the equivalent of class-validator's `forbidUnknownValues`).
          return {
            errors: [
              new ClassValidationError({
                property: '',
                value: childVal,
                constraints: {
                  unknownValue:
                    'nested value cannot be validated: add @Type(() => NestedDto) next to @ValidateNested()',
                },
              }),
            ],
            height: 0,
            lowlink: Infinity,
          };
        }
        return validateInstanceWithMeta(childVal, childValidateOpts, state, depth + 1);
      }
      if (depth + 1 > MAX_NESTING_DEPTH) {
        return {
          errors: [
            new ClassValidationError({
              property: '',
              value: childVal,
              constraints: { maxDepth: `Maximum validation nesting depth (${MAX_NESTING_DEPTH}) exceeded` },
            }),
          ],
          height: 0,
          lowlink: Infinity,
        };
      }
      let activeCtorMap = state.activePlainDepths.get(ExpectedCtor);
      const activePlainAt = activeCtorMap ? activeCtorMap.get(childVal) : undefined;
      if (activePlainAt !== undefined) {
        return { errors: [], height: 0, lowlink: activePlainAt };
      }
      let ctorCache = state.hydratedPlainCleanMemo.get(ExpectedCtor);
      const cachedPlain = ctorCache ? ctorCache.get(childVal) : undefined;
      if (cachedPlain !== undefined && depth + 1 + cachedPlain.height <= MAX_NESTING_DEPTH) {
        return { errors: [], height: cachedPlain.height, lowlink: Infinity };
      }
      if (!activeCtorMap) {
        activeCtorMap = new Map();
        state.activePlainDepths.set(ExpectedCtor, activeCtorMap);
      }
      activeCtorMap.set(childVal, depth + 1);
      try {
        const inspected = inspectNestedPlainObject(childVal, ExpectedCtor);
        const targetObj = hydrateNestedForValidation(ExpectedCtor, childVal);
        const nestedRes = validateInstanceWithMeta(targetObj, hydratedChildValidateOpts, state, depth + 1);
        const combinedErrors =
          inspected.errors.length > 0 ? [...inspected.errors, ...nestedRes.errors] : nestedRes.errors;
        const combinedHeight = Math.max(inspected.height, nestedRes.height);
        const combinedLowlink = Math.min(inspected.lowlink, nestedRes.lowlink);
        if (combinedErrors.length === 0 && combinedLowlink >= depth + 1) {
          if (!ctorCache) {
            ctorCache = new Map();
            state.hydratedPlainCleanMemo.set(ExpectedCtor, ctorCache);
          }
          ctorCache.set(childVal, { height: combinedHeight });
        }
        return { errors: combinedErrors, height: combinedHeight, lowlink: combinedLowlink };
      } finally {
        activeCtorMap.delete(childVal);
      }
    };

    for (const propName of activeDtoProps) {
      const pm = resolved.properties[propName];
      const value = instance[propName];

      const isDefinedActive =
        pm.definedEntries.length > 0
          ? pm.definedEntries.some(
              (e) =>
                matchesGroups(e.groups, e.always, activeGroups) &&
                !isSuppressedByOptionalOverride(e.suppressedBy, activeGroups),
            )
          : pm.defined;
      const isOptionalActive =
        pm.optionalEntries.length > 0
          ? pm.optionalEntries.some((e) => matchesGroups(e.groups, e.always, activeGroups))
          : pm.optional;
      const isNullableActive =
        pm.nullableEntries.length > 0
          ? pm.nullableEntries.some((e) => matchesGroups(e.groups, e.always, activeGroups))
          : pm.nullable;

      const isPartialProp = Boolean(partialMode || (partialProps && partialProps.has(propName)));
      const isForcedRequired = Boolean(requiredProps && requiredProps.has(propName));

      // Skip validation when partial / optional / nullable / skipMissingProperties
      if (
        value === undefined &&
        !isForcedRequired &&
        (isPartialProp || (!isDefinedActive && (isOptionalActive || skipMissing)))
      ) {
        continue;
      }
      if (value === null && !isDefinedActive && isNullableActive) {
        continue;
      }

      /** @type {Record<string, string>} */
      const constraints = {};
      /** @type {ClassValidationError[]} */
      const children = [];

      const exceededArrayMax =
        Array.isArray(value) &&
        pm.rules.some(
          (r) =>
            r.kind === 'arrayMaxSize' &&
            matchesGroups(r.groups, r.always, activeGroups) &&
            value.length > r.meta.max,
        );

      for (const rule of pm.rules) {
        if (!matchesGroups(rule.groups, rule.always, activeGroups)) {
          continue;
        }
        if (rule.kind === 'isDefined' && isSuppressedByOptionalOverride(rule.suppressedBy, activeGroups)) {
          continue;
        }
        if (rule.each) {
          if (exceededArrayMax) continue;
          if (!Array.isArray(value)) {
            constraints[rule.name] = formatRuleMessage(rule, propName, value);
            if (stopAtFirst) break;
            continue;
          }
          let allValid = true;
          for (let i = 0; i < value.length; i++) {
            if (!rule.validate(value[i], instance, propName)) {
              allValid = false;
              break;
            }
          }
          if (!allValid) {
            constraints[rule.name] = formatRuleMessage(rule, propName, value);
            if (stopAtFirst) break;
          }
        } else if (!rule.validate(value, instance, propName)) {
          constraints[rule.name] = formatRuleMessage(rule, propName, value);
          if (stopAtFirst) break;
        }
      }

      const ranValidateNested = Boolean(
        pm.validateNested &&
        matchesGroups(pm.validateNested.groups, pm.validateNested.always, activeGroups),
      );

      // Handle @ValidateNested()
      if (ranValidateNested) {
        const vn = /** @type {NonNullable<PropertyMeta['validateNested']>} */ (pm.validateNested);
        const ExpectedCtor = pm.typeFn ? pm.typeFn() : null;

        if (vn.each) {
          if (!Array.isArray(value)) {
            constraints.nestedValidation =
              typeof vn.message === 'string'
                ? vn.message
                : `${propName} must be an array of nested objects`;
            if (value !== null && typeof value === 'object') {
              const sub = collectNestedForbiddenErrorsWithMeta(value, state, depth + 1);
              if (sub.lowlink < minLowlink) minLowlink = sub.lowlink;
              if (sub.height + 1 > maxHeight) maxHeight = sub.height + 1;
              for (const fe of sub.errors) {
                children.push(fe);
              }
            }
          } else {
            for (const fk of FORBIDDEN_KEYS) {
              if (hasOwn(value, fk)) {
                children.push(
                  new ClassValidationError({
                    target: value,
                    property: fk,
                    value: /** @type {any} */ (value)[fk],
                    constraints: { forbidden_key: `Forbidden property key "${fk}" is not allowed` },
                  }),
                );
              }
            }
            if (!exceededArrayMax) {
              for (let i = 0; i < value.length; i++) {
                const elem = value[i];
                if (!isDtoOrPlainObject(elem)) {
                  state.budget.count += 1;
                  if (state.budget.count > state.budget.limit) {
                    children.push(
                      new ClassValidationError({
                        target: instance,
                        property: String(i),
                        value: elem,
                        constraints: {
                          maxComplexity: `Maximum validation node limit (${state.budget.limit}) exceeded`,
                        },
                      }),
                    );
                    break;
                  }
                  let elemForbidden = [];
                  if (elem !== null && typeof elem === 'object') {
                    const sub = collectNestedForbiddenErrorsWithMeta(elem, state, depth + 1);
                    if (sub.lowlink < minLowlink) minLowlink = sub.lowlink;
                    if (sub.height + 1 > maxHeight) maxHeight = sub.height + 1;
                    elemForbidden = sub.errors;
                  }
                  children.push(
                    new ClassValidationError({
                      target: instance,
                      property: String(i),
                      value: elem,
                      constraints: {
                        nestedValidation:
                          typeof vn.message === 'string'
                            ? vn.message
                            : `each value in nested property ${propName} must be an object`,
                      },
                      children: elemForbidden,
                    }),
                  );
                  continue;
                }
                const elemRes = validateNestedChild(elem, ExpectedCtor);
                if (elemRes.lowlink < minLowlink) minLowlink = elemRes.lowlink;
                if (elemRes.height + 1 > maxHeight) maxHeight = elemRes.height + 1;
                if (elemRes.errors.length > 0) {
                  children.push(
                    new ClassValidationError({
                      target: instance,
                      property: String(i),
                      value: elem,
                      children: elemRes.errors,
                    }),
                  );
                }
                if (state.budget.count > state.budget.limit) break;
              }
            }
          }
        } else {
          if (!isDtoOrPlainObject(value)) {
            constraints.nestedValidation =
              typeof vn.message === 'string'
                ? vn.message
                : `nested property ${propName} must be an object`;
            if (value !== null && typeof value === 'object') {
              const sub = collectNestedForbiddenErrorsWithMeta(value, state, depth + 1);
              if (sub.lowlink < minLowlink) minLowlink = sub.lowlink;
              if (sub.height + 1 > maxHeight) maxHeight = sub.height + 1;
              for (const fe of sub.errors) {
                children.push(fe);
              }
            }
          } else {
            const childRes = validateNestedChild(value, ExpectedCtor);
            if (childRes.lowlink < minLowlink) minLowlink = childRes.lowlink;
            if (childRes.height + 1 > maxHeight) maxHeight = childRes.height + 1;
            for (const ne of childRes.errors) {
              children.push(ne);
            }
          }
        }
      } else if (value !== null && typeof value === 'object') {
        // Scan nested plain objects/arrays on non-@ValidateNested fields (e.g., @IsObject(), @IsArray())
        const sub = collectNestedForbiddenErrorsWithMeta(value, state, depth + 1);
        if (sub.lowlink < minLowlink) minLowlink = sub.lowlink;
        if (sub.height + 1 > maxHeight) maxHeight = sub.height + 1;
        for (const fe of sub.errors) {
          children.push(fe);
        }
      }

      if (value === undefined && isForcedRequired && Object.keys(constraints).length === 0 && children.length === 0) {
        constraints.isDefined = `${propName} should not be undefined`;
      }

      if (Object.keys(constraints).length > 0 || children.length > 0) {
        errors.push(
          new ClassValidationError({
            target: instance,
            property: propName,
            value,
            constraints,
            children,
          }),
        );
      }
    }

    if (canMemo && errors.length === 0 && minLowlink >= depth) {
      cleanMap.set(instance, { height: maxHeight });
    }
    return { errors, height: maxHeight, lowlink: minLowlink };
  } finally {
    state.activeDepths.delete(instance);
  }
}

/**
 * Internal recursive validation of a DTO instance.
 * @param {any} instance
 * @param {Record<string, any>} opts
 * @param {ReturnType<typeof createValidationWalkState>} [state]
 * @param {number} [depth]
 * @returns {ClassValidationError[]}
 */
function validateInstanceInternal(instance, opts, state = createValidationWalkState(), depth = 0) {
  return validateInstanceWithMeta(instance, opts, state, depth).errors;
}

/**
 * Synchronously validates a DTO instance and returns `ClassValidationError[]`.
 * @param {object} instance
 * @param {{
 *   groups?: readonly string[],
 *   skipMissingProperties?: boolean,
 *   whitelist?: boolean,
 *   forbidNonWhitelisted?: boolean,
 *   stopAtFirstError?: boolean,
 * }} [options={}]
 * @returns {ClassValidationError[]}
 */
export function validateSync(instance, options = {}) {
  return validateInstanceInternal(instance, options, createValidationWalkState(), 0);
}

/**
 * Asynchronously validates a DTO instance and resolves to `ClassValidationError[]`.
 * @param {object} instance
 * @param {{
 *   groups?: readonly string[],
 *   skipMissingProperties?: boolean,
 *   whitelist?: boolean,
 *   forbidNonWhitelisted?: boolean,
 *   stopAtFirstError?: boolean,
 * }} [options={}]
 * @returns {Promise<ClassValidationError[]>}
 */
export async function validate(instance, options = {}) {
  return validateSync(instance, options);
}

/**
 * Flattens nested `ClassValidationError[]` into `@nulweld/schema` `SchemaIssue[]`
 * with accurate dotted/indexed paths (e.g. `['items', 1, 'sku']`).
 * @param {readonly ClassValidationError[]} errors
 * @param {readonly (string | number)[]} [prefix=[]]
 * @returns {import('./errors.js').SchemaIssue[]}
 */
function flattenClassErrorsToIssues(errors, prefix = []) {
  /** @type {import('./errors.js').SchemaIssue[]} */
  const issues = [];
  for (const err of errors) {
    const seg = /^\d+$/.test(err.property) ? Number(err.property) : err.property;
    const nextPath = err.property === '' ? prefix.slice() : prefix.concat(seg);
    if (err.constraints) {
      for (const [code, message] of Object.entries(err.constraints)) {
        issues.push({
          path: nextPath,
          code,
          message,
        });
      }
    }
    if (Array.isArray(err.children) && err.children.length > 0) {
      const nested = flattenClassErrorsToIssues(err.children, nextPath);
      for (const item of nested) issues.push(item);
    }
  }
  return issues;
}

/**
 * Validates a DTO instance and throws `SchemaValidationError` with path-accurate issues on failure.
 * @param {object} instance
 * @param {{
 *   groups?: readonly string[],
 *   skipMissingProperties?: boolean,
 *   whitelist?: boolean,
 *   forbidNonWhitelisted?: boolean,
 *   stopAtFirstError?: boolean,
 * }} [options={}]
 * @returns {Promise<void>}
 */
export async function validateOrReject(instance, options = {}) {
  const errors = validateSync(instance, options);
  if (errors.length > 0) {
    throw new SchemaValidationError(flattenClassErrorsToIssues(errors));
  }
}

// ---------------------------------------------------------------------------
// Schema Compilation: `classToSchema(DtoClass)` -> real `ObjectSchema`
// ---------------------------------------------------------------------------

/**
 * Builds an `@nulweld/schema` field schema from a single DTO property's metadata so
 * `describeSchema()` and `toJsonSchema()` emit complete OpenAPI 3.1 / JSON Schema metadata.
 * @param {PropertyMeta} pm
 * @param {WeakMap<Function, BaseSchema<any, any>>} building
 * @param {{ unknownKeys?: 'strip' | 'strict' | 'passthrough', groups?: readonly string[] }} [compileOpts={}]
 * @returns {BaseSchema<any, any>}
 */
function buildFieldSchema(pm, building, compileOpts = {}) {
  const activeGroups = compileOpts.groups;
  const rules = pm.rules.filter(
    (r) =>
      matchesGroups(r.groups, r.always, activeGroups) &&
      !(r.kind === 'isDefined' && isSuppressedByOptionalOverride(r.suppressedBy, activeGroups)),
  );
  const hasEachRule = rules.some((r) => r.each);
  const validateNestedActive =
    pm.validateNested && matchesGroups(pm.validateNested.groups, pm.validateNested.always, activeGroups)
      ? pm.validateNested
      : null;
  const hasArrayRule =
    rules.some((r) => r.kind === 'isArray' || r.kind === 'arrayMinSize' || r.kind === 'arrayMaxSize') ||
    Boolean(validateNestedActive?.each) ||
    hasEachRule;

  const TypeCtor = pm.typeFn ? pm.typeFn() : null;

  /**
   * Builds the scalar/nested element schema from rules matching `eachFlag`.
   * @param {boolean} eachFlag
   * @returns {BaseSchema<any, any>}
   */
  function buildInnerSchema(eachFlag) {
    if (validateNestedActive && TypeCtor && isDtoClass(TypeCtor)) {
      return compileClassSchemaInternal(TypeCtor, compileOpts, building);
    }

    const relevant = rules.filter((r) => Boolean(r.each) === eachFlag);
    const hasKind = (k) => relevant.some((r) => r.kind === k);
    const findRule = (k) => relevant.find((r) => r.kind === k);

    const enumRule = findRule('isEnum') ?? findRule('isIn');
    if (enumRule && Array.isArray(enumRule.meta?.values)) {
      const vals = enumRule.meta.values.filter((v) => typeof v === 'string' || typeof v === 'number');
      if (vals.length > 0) {
        return new EnumSchema(vals);
      }
    }

    if (
      hasKind('isString') ||
      hasKind('minLength') ||
      hasKind('maxLength') ||
      hasKind('isLength') ||
      hasKind('isEmail') ||
      hasKind('isUrl') ||
      hasKind('isUuid') ||
      hasKind('matches') ||
      TypeCtor === String
    ) {
      let str = new StringSchema();
      for (const r of relevant) {
        if (r.kind === 'isNotEmpty') str = str.nonempty();
        else if (r.kind === 'minLength') str = str.min(r.meta.min);
        else if (r.kind === 'maxLength') str = str.max(r.meta.max);
        else if (r.kind === 'isLength') {
          str = str.min(r.meta.min);
          if (r.meta.max !== undefined) str = str.max(r.meta.max);
        } else if (r.kind === 'isEmail') str = str.email();
        else if (r.kind === 'isUrl') {
          const urlOpts = r.meta?.urlOpts ? { ...r.meta.urlOpts } : {};
          if (typeof r.message === 'string') urlOpts.message = r.message;
          str = str.url(urlOpts);
        } else if (r.kind === 'isUuid') str = str.uuid();
        else if (r.kind === 'matches') str = str.regex(r.meta.regex);
      }
      return str;
    }

    if (
      hasKind('isNumber') ||
      hasKind('isInt') ||
      hasKind('min') ||
      hasKind('max') ||
      hasKind('isPositive') ||
      hasKind('isNegative') ||
      TypeCtor === Number
    ) {
      /** @type {BaseSchema<any, any>} */
      let num = new NumberSchema();
      /** @type {number | undefined} */
      let maxDecimalPlaces;
      for (const r of relevant) {
        if (r.kind === 'isNumber') {
          if (r.meta?.allowInfinity) num = /** @type {NumberSchema} */ (num).allowInfinity();
          else num = /** @type {NumberSchema} */ (num).finite();
          if (typeof r.meta?.maxDecimalPlaces === 'number') {
            maxDecimalPlaces =
              maxDecimalPlaces === undefined
                ? r.meta.maxDecimalPlaces
                : Math.min(maxDecimalPlaces, r.meta.maxDecimalPlaces);
          }
        } else if (r.kind === 'isInt') num = /** @type {NumberSchema} */ (num).int();
        else if (r.kind === 'min') num = /** @type {NumberSchema} */ (num).min(r.meta.min);
        else if (r.kind === 'max') num = /** @type {NumberSchema} */ (num).max(r.meta.max);
        else if (r.kind === 'isPositive') num = /** @type {NumberSchema} */ (num).positive();
        else if (r.kind === 'isNegative') num = /** @type {NumberSchema} */ (num).negative();
      }
      if (maxDecimalPlaces !== undefined) {
        const limit = maxDecimalPlaces;
        num = num.refine(
          (v) => typeof v === 'number' && Number.isFinite(v) && countDecimals(v) <= limit,
          `Number must have at most ${limit} decimal place${limit === 1 ? '' : 's'}`,
        );
      }
      return num;
    }

    if (hasKind('isBoolean') || TypeCtor === Boolean) {
      return new BooleanSchema();
    }

    if (hasKind('isDate') || TypeCtor === Date) {
      return new DateSchema();
    }

    if (TypeCtor && isDtoClass(TypeCtor)) {
      return compileClassSchemaInternal(TypeCtor, compileOpts, building);
    }

    if (hasKind('isObject')) {
      return new ObjectSchema({});
    }

    if (hasKind('isNotEmpty')) {
      return new UnknownSchema().refine(
        (v) => v !== '' && v !== null && v !== undefined,
        'Value should not be empty',
      );
    }

    return new UnknownSchema();
  }

  /** @type {BaseSchema<any, any>} */
  let fieldSchema;
  if (hasArrayRule) {
    const itemSchema = buildInnerSchema(true);
    let arr = new ArraySchema(itemSchema);
    for (const r of rules) {
      if (r.kind === 'arrayMinSize') arr = arr.min(r.meta.min);
      else if (r.kind === 'arrayMaxSize') arr = arr.max(r.meta.max);
    }
    fieldSchema = arr;
  } else {
    fieldSchema = buildInnerSchema(false);
  }

  const isDefinedActive =
    pm.definedEntries.length > 0
      ? pm.definedEntries.some(
          (e) =>
            matchesGroups(e.groups, e.always, activeGroups) &&
            !isSuppressedByOptionalOverride(e.suppressedBy, activeGroups),
        )
      : pm.defined;
  const isOptionalActive =
    pm.optionalEntries.length > 0
      ? pm.optionalEntries.some((e) => matchesGroups(e.groups, e.always, activeGroups))
      : pm.optional;
  const isNullableActive =
    pm.nullableEntries.length > 0
      ? pm.nullableEntries.some((e) => matchesGroups(e.groups, e.always, activeGroups))
      : pm.nullable;

  if (isNullableActive && !isDefinedActive) {
    fieldSchema = fieldSchema.nullable();
  }
  if (pm.hasDefault) {
    fieldSchema = fieldSchema.default(pm.defaultValue);
  } else if (isOptionalActive && !isDefinedActive) {
    fieldSchema = fieldSchema.optional();
  }

  return fieldSchema;
}

/**
 * Normalizes a `keys` argument accepted as either `readonly string[]` or `Record<string, boolean>`.
 * @param {readonly string[] | Record<string, boolean>} keysOrMask
 * @returns {Set<string>}
 */
function normalizeClassKeySelection(keysOrMask) {
  /** @type {Set<string>} */
  const selected = new Set();
  if (Array.isArray(keysOrMask)) {
    for (const key of keysOrMask) {
      if (typeof key === 'string') selected.add(key);
    }
    return selected;
  }
  if (keysOrMask && typeof keysOrMask === 'object') {
    const mask = /** @type {Record<string, boolean>} */ (keysOrMask);
    for (const key of Object.keys(mask)) {
      if (mask[key] === true) selected.add(key);
    }
    return selected;
  }
  throw new TypeError('Expected an array of keys or a { [key]: true } mask object');
}

/**
 * Resolves a key selection (which may contain either JS property names or `@Expose({ name })` aliases)
 * against a shape key using the class's resolved metadata.
 * @param {Set<string>} selected
 * @param {string} shapeKey
 * @param {ReturnType<typeof getResolvedClassMeta>} resolved
 * @returns {boolean}
 */
function matchesSelectedShapeKey(selected, shapeKey, resolved) {
  if (selected.has(shapeKey)) return true;
  const alias = resolved.properties[shapeKey]?.exposeName;
  return Boolean(alias && selected.has(alias));
}

/**
 * Encodes a single RFC 6901 JSON Pointer reference token (`~` -> `~0`, `/` -> `~1`).
 * @param {string} segment
 * @returns {string}
 */
function encodeJsonPointerSegment(segment) {
  return String(segment).replace(/~/g, '~0').replace(/\//g, '~1');
}

/** @type {Set<ClassObjectSchema<any>> | null} */
let activeDescribeStack = null;

/**
 * Allocates a unique `$defs` name for a nested recursive `ClassObjectSchema`.
 * @param {import('./base.js').JsonSchemaContext} ctx
 * @param {ClassObjectSchema<any>} schema
 * @returns {string}
 */
function getOrCreateJsonDefName(ctx, schema) {
  const existing = ctx.defs.get(schema);
  if (existing) return existing;
  const base = (schema.dtoClass && schema.dtoClass.name) || 'RecursiveDto';
  let candidate = base;
  let suffix = 2;
  while (ctx.usedNames.has(candidate)) {
    candidate = `${base}_${suffix++}`;
  }
  ctx.usedNames.add(candidate);
  ctx.defs.set(schema, candidate);
  return candidate;
}

/**
 * `ObjectSchema` subclass bound to a decorated DTO class.
 * - `instanceof ObjectSchema === true` (100% compatible with `~standard`, `toJsonSchema()`, `describeSchema()`, `.strict()`, `.strip()`, `.passthrough()`, `.pick()`, `.omit()`, `.partial()`, `.required()`).
 * - `parse()` / `safeParse()` runs `plainToInstance()` + `validateSync()` and returns a genuine `instanceof DtoClass`.
 *
 * @template T
 * @extends {ObjectSchema<any>}
 */
export class ClassObjectSchema extends ObjectSchema {
  /**
   * @param {new (...args: any[]) => T} dtoClass
   * @param {Record<string, BaseSchema<any, any>>} shape
   * @param {{
   *   unknownKeys?: 'strip' | 'strict' | 'passthrough',
   *   explicitUnknownKeys?: boolean,
   *   groups?: readonly string[],
   *   partial?: boolean,
   *   partialProps?: ReadonlySet<string> | null,
   *   requiredProps?: ReadonlySet<string> | null,
   *   allowedDtoProps?: ReadonlySet<string> | null,
   *   extraShape?: Record<string, BaseSchema<any, any>> | null,
   *   meta?: import('./base.js').SchemaMeta,
   * }} [opts={}]
   */
  constructor(dtoClass, shape, opts = {}) {
    super(shape, opts);
    /** @type {new (...args: any[]) => T} */
    this.dtoClass = dtoClass;
    /** @type {readonly string[] | undefined} */
    this._groups = opts.groups;
    /** @type {boolean} */
    this._partial = Boolean(opts.partial);
    /** @type {Set<string> | null} */
    this._partialProps = opts.partialProps ? new Set(opts.partialProps) : null;
    /** @type {Set<string> | null} */
    this._requiredProps = opts.requiredProps ? new Set(opts.requiredProps) : null;
    /** @type {Set<string> | null} */
    this._allowedDtoProps = opts.allowedDtoProps ? new Set(opts.allowedDtoProps) : null;
    /** @type {Record<string, BaseSchema<any, any>> | null} */
    this._extraShape = opts.extraShape ? { ...opts.extraShape } : null;
  }

  /** @param {Record<string, any>} [overrides] */
  _derive(nextShape, overrides = {}) {
    return new ClassObjectSchema(this.dtoClass, nextShape, {
      unknownKeys: overrides.unknownKeys ?? this._unknownKeys,
      explicitUnknownKeys: overrides.explicitUnknownKeys ?? this._explicitUnknownKeys,
      groups: this._groups,
      partial: overrides.partial !== undefined ? overrides.partial : this._partial,
      partialProps: overrides.partialProps !== undefined ? overrides.partialProps : this._partialProps,
      requiredProps: overrides.requiredProps !== undefined ? overrides.requiredProps : this._requiredProps,
      allowedDtoProps:
        overrides.allowedDtoProps !== undefined ? overrides.allowedDtoProps : this._allowedDtoProps,
      extraShape: overrides.extraShape !== undefined ? overrides.extraShape : this._extraShape,
      meta: overrides.meta ?? cloneMeta(this._meta),
    });
  }

  /** @override */
  _clone(nextMeta) {
    return /** @type {this} */ (this._derive(this.shape, { meta: nextMeta }));
  }

  /** @override */
  strict() {
    return this._derive(this.shape, { unknownKeys: 'strict', explicitUnknownKeys: true });
  }

  /** @override */
  strip() {
    return this._derive(this.shape, { unknownKeys: 'strip', explicitUnknownKeys: true });
  }

  /** @override */
  passthrough() {
    return this._derive(this.shape, { unknownKeys: 'passthrough', explicitUnknownKeys: true });
  }

  /**
   * @override
   * @param {readonly string[] | Record<string, boolean>} [keysOrMask]
   */
  partial(keysOrMask) {
    const selected = keysOrMask !== undefined ? normalizeClassKeySelection(keysOrMask) : null;
    const resolved = getResolvedClassMeta(this.dtoClass);
    const currentDtoProps = this._allowedDtoProps ?? new Set(resolved.propertyNames);

    /** @type {Set<string>} */
    const nextPartialProps = new Set(this._partial ? currentDtoProps : (this._partialProps ?? []));
    /** @type {Set<string> | null} */
    const nextRequiredProps = this._requiredProps ? new Set(this._requiredProps) : null;

    if (selected === null) {
      for (const p of currentDtoProps) {
        nextPartialProps.add(p);
      }
      if (nextRequiredProps) nextRequiredProps.clear();
    } else {
      for (const p of currentDtoProps) {
        const alias = resolved.properties[p]?.exposeName;
        if (selected.has(p) || (alias && selected.has(alias))) {
          nextPartialProps.add(p);
          nextRequiredProps?.delete(p);
        }
      }
    }

    /** @type {Record<string, BaseSchema<any, any>>} */
    const nextShape = {};
    for (const key of Object.keys(this.shape)) {
      const field = this.shape[key];
      const shouldWrap = selected === null || matchesSelectedShapeKey(selected, key, resolved);
      defineSafeProperty(
        nextShape,
        key,
        shouldWrap && !(field instanceof OptionalSchema) ? field.optional() : field,
      );
    }

    /** @type {Record<string, BaseSchema<any, any>> | null} */
    let nextExtra = null;
    if (this._extraShape) {
      nextExtra = {};
      for (const key of Object.keys(this._extraShape)) {
        const field = this._extraShape[key];
        const shouldWrap = selected === null || selected.has(key);
        defineSafeProperty(
          nextExtra,
          key,
          shouldWrap && !(field instanceof OptionalSchema) ? field.optional() : field,
        );
      }
    }

    return this._derive(nextShape, {
      partial: selected === null ? true : this._partial,
      partialProps: nextPartialProps.size > 0 ? nextPartialProps : null,
      requiredProps: nextRequiredProps && nextRequiredProps.size > 0 ? nextRequiredProps : null,
      extraShape: nextExtra,
    });
  }

  /**
   * @override
   * @param {readonly string[] | Record<string, boolean>} [keysOrMask]
   */
  required(keysOrMask) {
    const selected = keysOrMask !== undefined ? normalizeClassKeySelection(keysOrMask) : null;
    const resolved = getResolvedClassMeta(this.dtoClass);
    const currentDtoProps = this._allowedDtoProps ?? new Set(resolved.propertyNames);

    /** @type {Set<string>} */
    const nextPartialProps = new Set(this._partial ? currentDtoProps : (this._partialProps ?? []));
    /** @type {Set<string>} */
    const nextRequiredProps = new Set(this._requiredProps ?? []);

    if (selected === null) {
      nextPartialProps.clear();
      for (const p of currentDtoProps) {
        nextRequiredProps.add(p);
      }
    } else {
      for (const p of currentDtoProps) {
        const alias = resolved.properties[p]?.exposeName;
        if (selected.has(p) || (alias && selected.has(alias))) {
          nextPartialProps.delete(p);
          nextRequiredProps.add(p);
        }
      }
    }

    /** @type {Record<string, BaseSchema<any, any>>} */
    const nextShape = {};
    for (const key of Object.keys(this.shape)) {
      let field = this.shape[key];
      if (selected === null || matchesSelectedShapeKey(selected, key, resolved)) {
        field = unwrapOptional(field);
      }
      defineSafeProperty(nextShape, key, field);
    }

    /** @type {Record<string, BaseSchema<any, any>> | null} */
    let nextExtra = null;
    if (this._extraShape) {
      nextExtra = {};
      for (const key of Object.keys(this._extraShape)) {
        let field = this._extraShape[key];
        if (selected === null || selected.has(key)) {
          field = unwrapOptional(field);
        }
        defineSafeProperty(nextExtra, key, field);
      }
    }

    return this._derive(nextShape, {
      partial: false,
      partialProps: nextPartialProps.size > 0 ? nextPartialProps : null,
      requiredProps: nextRequiredProps.size > 0 ? nextRequiredProps : null,
      extraShape: nextExtra,
    });
  }

  /**
   * @override
   * @param {readonly string[] | Record<string, boolean>} keysOrMask
   */
  pick(keysOrMask) {
    const selected = normalizeClassKeySelection(keysOrMask);
    const resolved = getResolvedClassMeta(this.dtoClass);
    const currentDtoProps = this._allowedDtoProps ?? new Set(resolved.propertyNames);
    /** @type {Set<string>} */
    const nextDtoProps = new Set();
    for (const p of currentDtoProps) {
      const alias = resolved.properties[p]?.exposeName;
      if (selected.has(p) || (alias && selected.has(alias))) {
        nextDtoProps.add(p);
      }
    }
    /** @type {Set<string> | null} */
    let nextPartialProps = null;
    if (this._partialProps) {
      const filtered = new Set([...this._partialProps].filter((p) => nextDtoProps.has(p)));
      if (filtered.size > 0) nextPartialProps = filtered;
    }
    /** @type {Set<string> | null} */
    let nextRequiredProps = null;
    if (this._requiredProps) {
      const filtered = new Set([...this._requiredProps].filter((p) => nextDtoProps.has(p)));
      if (filtered.size > 0) nextRequiredProps = filtered;
    }
    /** @type {Record<string, BaseSchema<any, any>>} */
    const nextShape = {};
    for (const key of Object.keys(this.shape)) {
      if (matchesSelectedShapeKey(selected, key, resolved)) {
        defineSafeProperty(nextShape, key, this.shape[key]);
      }
    }
    /** @type {Record<string, BaseSchema<any, any>> | null} */
    let nextExtra = null;
    if (this._extraShape) {
      for (const key of Object.keys(this._extraShape)) {
        if (selected.has(key)) {
          if (!nextExtra) nextExtra = {};
          defineSafeProperty(nextExtra, key, this._extraShape[key]);
        }
      }
    }
    return this._derive(nextShape, {
      allowedDtoProps: nextDtoProps,
      partialProps: nextPartialProps,
      requiredProps: nextRequiredProps,
      extraShape: nextExtra,
    });
  }

  /**
   * @override
   * @param {readonly string[] | Record<string, boolean>} keysOrMask
   */
  omit(keysOrMask) {
    const omitted = normalizeClassKeySelection(keysOrMask);
    const resolved = getResolvedClassMeta(this.dtoClass);
    const currentDtoProps = this._allowedDtoProps ?? new Set(resolved.propertyNames);
    /** @type {Set<string>} */
    const nextDtoProps = new Set();
    for (const p of currentDtoProps) {
      const alias = resolved.properties[p]?.exposeName;
      if (!omitted.has(p) && !(alias && omitted.has(alias))) {
        nextDtoProps.add(p);
      }
    }
    /** @type {Set<string> | null} */
    let nextPartialProps = null;
    if (this._partialProps) {
      const filtered = new Set([...this._partialProps].filter((p) => nextDtoProps.has(p)));
      if (filtered.size > 0) nextPartialProps = filtered;
    }
    /** @type {Set<string> | null} */
    let nextRequiredProps = null;
    if (this._requiredProps) {
      const filtered = new Set([...this._requiredProps].filter((p) => nextDtoProps.has(p)));
      if (filtered.size > 0) nextRequiredProps = filtered;
    }
    /** @type {Record<string, BaseSchema<any, any>>} */
    const nextShape = {};
    for (const key of Object.keys(this.shape)) {
      if (!matchesSelectedShapeKey(omitted, key, resolved)) {
        defineSafeProperty(nextShape, key, this.shape[key]);
      }
    }
    /** @type {Record<string, BaseSchema<any, any>> | null} */
    let nextExtra = null;
    if (this._extraShape) {
      for (const key of Object.keys(this._extraShape)) {
        if (!omitted.has(key)) {
          if (!nextExtra) nextExtra = {};
          defineSafeProperty(nextExtra, key, this._extraShape[key]);
        }
      }
    }
    return this._derive(nextShape, {
      allowedDtoProps: nextDtoProps,
      partialProps: nextPartialProps,
      requiredProps: nextRequiredProps,
      extraShape: nextExtra,
    });
  }

  /**
   * @override
   * @param {Record<string, BaseSchema<any, any>>} extraShape
   */
  extend(extraShape) {
    if (!extraShape || typeof extraShape !== 'object' || Array.isArray(extraShape)) {
      throw new TypeError('extend() expects a plain shape object');
    }
    const resolved = getResolvedClassMeta(this.dtoClass);
    const currentDtoProps = new Set(this._allowedDtoProps ?? resolved.propertyNames);
    /** @type {Set<string> | null} */
    const nextPartialProps = this._partialProps ? new Set(this._partialProps) : null;
    /** @type {Set<string> | null} */
    const nextRequiredProps = this._requiredProps ? new Set(this._requiredProps) : null;
    /** @type {Map<string, string>} */
    const aliasToDtoProp = new Map();
    for (const p of resolved.propertyNames) {
      const alias = resolved.properties[p]?.exposeName;
      if (alias) aliasToDtoProp.set(alias, p);
    }
    /** @type {Record<string, BaseSchema<any, any>>} */
    const nextShape = { ...this.shape };
    /** @type {Record<string, BaseSchema<any, any>>} */
    const nextExtra = { ...(this._extraShape || {}) };
    for (const key of Object.keys(extraShape)) {
      if (isForbiddenKey(key)) {
        throw new TypeError(`Forbidden schema shape key: "${key}"`);
      }
      defineSafeProperty(nextShape, key, extraShape[key]);
      defineSafeProperty(nextExtra, key, extraShape[key]);
      // Overridden DTO keys (by property name or `@Expose({ name })` alias) are validated via `extraShape` instead of the base DTO rule
      const mappedDtoProp = aliasToDtoProp.get(key);
      currentDtoProps.delete(key);
      nextPartialProps?.delete(key);
      nextRequiredProps?.delete(key);
      if (mappedDtoProp) {
        currentDtoProps.delete(mappedDtoProp);
        nextPartialProps?.delete(mappedDtoProp);
        nextRequiredProps?.delete(mappedDtoProp);
      }
    }
    return this._derive(nextShape, {
      allowedDtoProps: currentDtoProps,
      partialProps: nextPartialProps && nextPartialProps.size > 0 ? nextPartialProps : null,
      requiredProps: nextRequiredProps && nextRequiredProps.size > 0 ? nextRequiredProps : null,
      extraShape: nextExtra,
    });
  }

  /**
   * @override
   * @param {ObjectSchema<any>} other
   */
  merge(other) {
    if (!(other instanceof ObjectSchema)) {
      throw new TypeError('merge() expects an ObjectSchema instance');
    }
    const extended = this.extend(other.shape);
    if (other._explicitUnknownKeys) {
      return extended._derive(extended.shape, {
        unknownKeys: other._unknownKeys,
        explicitUnknownKeys: true,
      });
    }
    return extended;
  }

  /**
   * @override
   * @param {unknown} input
   * @param {import('./base.js').ParseContext} ctx
   * @returns {import('./base.js').InternalParseResult<T>}
   */
  _parse(input, ctx) {
    if (!isDtoOrPlainObject(input)) {
      ctx.addIssue({
        code: 'invalid_type',
        message: `Expected object, received ${describeValueType(input)}`,
      });
      return PARSE_FAIL;
    }

    // Reject prototype-pollution keys, excessive nesting depth, and cyclic DAG complexity (fail closed)
    const scanIssue = findNestedForbiddenKey(input);
    if (scanIssue) {
      if (scanIssue.kind === 'max_depth') {
        ctx.addIssue({
          path: scanIssue.path,
          code: 'max_depth',
          message: `Maximum nesting depth (${MAX_NESTING_DEPTH}) exceeded`,
        });
      } else if (scanIssue.kind === 'max_complexity') {
        ctx.addIssue({
          path: scanIssue.path,
          code: 'max_complexity',
          message: `Maximum DTO graph traversal node limit (${MAX_GRAPH_NODES}) exceeded`,
        });
      } else {
        const badKey = scanIssue.path[scanIssue.path.length - 1];
        ctx.addIssue({
          path: scanIssue.path,
          code: 'forbidden_key',
          message: `Forbidden property key "${badKey}" is not allowed`,
        });
      }
      return PARSE_FAIL;
    }

    const beforeIssues = ctx.issues.length;
    const isStrict = this._unknownKeys === 'strict';
    const isStrip = this._unknownKeys === 'strip';
    const extraKeys = this._extraShape ? new Set(Object.keys(this._extraShape)) : null;
    const hydratedInstances = new WeakSet();

    let instance;
    try {
      instance = plainToInstanceInternal(
        this.dtoClass,
        input,
        {
          whitelist: isStrip || isStrict,
          forbidNonWhitelisted: isStrict,
          skipNestedForbiddenCheck: true,
          skipOversizedArrayHydration: true,
          groups: this._groups,
          partial: this._partial,
          partialProperties: this._partialProps,
          allowedProperties: this._allowedDtoProps,
          extraKeys,
          hydratedInstances,
        },
        0,
      );
    } catch (err) {
      if (err instanceof SchemaValidationError) {
        for (const issue of err.issues) {
          ctx.addIssue(issue);
        }
        return PARSE_FAIL;
      }
      throw err;
    }

    const classErrors = validateInstanceInternal(
      instance,
      {
        groups: this._groups,
        whitelist: isStrip,
        forbidNonWhitelisted: isStrict,
        skipRootWhitelistCheck: true,
        partial: this._partial,
        partialProperties: this._partialProps,
        requiredProperties: this._requiredProps,
        allowedProperties: this._allowedDtoProps,
        extraKeys,
        hydratedInstances,
      },
      createValidationWalkState(),
      0,
    );
    if (classErrors.length > 0) {
      const issues = flattenClassErrorsToIssues(classErrors);
      for (const issue of issues) {
        ctx.addIssue(issue);
      }
    }

    // Validate and apply any extended/merged extra shape fields onto the DTO instance
    if (this._extraShape) {
      for (const key of Object.keys(this._extraShape)) {
        const fieldSchema = this._extraShape[key];
        const hasInputKey = hasOwn(input, key);
        const rawVal = hasInputKey ? /** @type {any} */ (input)[key] : undefined;
        const childCtx = createChildContext(ctx, key);
        const res = fieldSchema._parse(rawVal, childCtx);
        if (res.ok) {
          if (res.data !== undefined || hasInputKey) {
            defineSafeProperty(/** @type {any} */ (instance), key, res.data);
          }
        }
      }
    }

    if (ctx.issues.length > beforeIssues) {
      return PARSE_FAIL;
    }
    return parseOk(instance);
  }

  /** @override */
  _describe() {
    const isRoot = activeDescribeStack === null;
    const stack = activeDescribeStack ?? new Set();
    if (stack.has(this)) {
      return {
        kind: 'object',
        optional: false,
        nullable: false,
        ref: (this.dtoClass && this.dtoClass.name) || 'AnonymousDto',
        circular: true,
      };
    }
    if (isRoot) activeDescribeStack = stack;
    stack.add(this);
    try {
      return super._describe();
    } finally {
      stack.delete(this);
      if (isRoot) activeDescribeStack = null;
    }
  }

  /** @override */
  _toJsonSchema() {
    const ctx = getActiveJsonSchemaCtx();
    if (!ctx) {
      return super._toJsonSchema();
    }
    if (this !== ctx.root) {
      const existingDef = ctx.defs.get(this);
      if (existingDef && hasOwn(ctx.defSchemas, existingDef)) {
        return { $ref: `#/$defs/${encodeJsonPointerSegment(existingDef)}` };
      }
    }
    if (ctx.stack.has(this)) {
      if (this === ctx.root) {
        return { $ref: '#' };
      }
      const defName = getOrCreateJsonDefName(ctx, this);
      return { $ref: `#/$defs/${encodeJsonPointerSegment(defName)}` };
    }
    ctx.stack.add(this);
    try {
      const js = super._toJsonSchema();
      const nestedDefName = ctx.defs.get(this);
      if (nestedDefName && this !== ctx.root) {
        defineSafeProperty(ctx.defSchemas, nestedDefName, js);
        return { $ref: `#/$defs/${encodeJsonPointerSegment(nestedDefName)}` };
      }
      return js;
    } finally {
      ctx.stack.delete(this);
    }
  }
}

/**
 * Internal recursive compiler for `classToSchema` handling circular self-referencing DTOs.
 * @template T
 * @param {new (...args: any[]) => T} DtoClass
 * @param {{ unknownKeys?: 'strip' | 'strict' | 'passthrough', groups?: readonly string[] }} opts
 * @param {WeakMap<Function, BaseSchema<any, any>>} building
 * @returns {ClassObjectSchema<T>}
 */
function compileClassSchemaInternal(DtoClass, opts, building) {
  if (typeof DtoClass !== 'function') {
    throw new TypeError('classToSchema() expects a DTO class constructor');
  }
  const inProgress = building.get(DtoClass);
  if (inProgress) {
    return /** @type {ClassObjectSchema<T>} */ (inProgress);
  }

  const resolved = getResolvedClassMeta(DtoClass);
  const compiled = new ClassObjectSchema(DtoClass, {}, opts);
  building.set(DtoClass, compiled);

  /** @type {Record<string, BaseSchema<any, any>>} */
  const shape = {};
  for (const propName of resolved.propertyNames) {
    if (isPropertyExcludedForClass(resolved, propName, opts.groups)) continue;
    defineSafeProperty(shape, propName, buildFieldSchema(resolved.properties[propName], building, opts));
  }

  compiled.shape = Object.freeze(shape);
  return compiled;
}

/**
 * Compiles any decorated DTO class into a real `@nulweld/schema` `ObjectSchema`
 * (supporting `parse()`, `safeParse()`, `~standard`, `.toJsonSchema()`, `.describeSchema()`,
 * `.strict()`, `.strip()`, `.passthrough()`, `.pick()`, `.omit()`, `.partial()`).
 *
 * @template T
 * @param {new (...args: any[]) => T} DtoClass
 * @param {{ unknownKeys?: 'strip' | 'strict' | 'passthrough', groups?: readonly string[] }} [options={}]
 * @returns {ClassObjectSchema<T>}
 */
export function classToSchema(DtoClass, options = {}) {
  return compileClassSchemaInternal(DtoClass, options, new WeakMap());
}

export { PARAM_TYPES_LOWER_SYM, PARAM_TYPES_CAMEL_SYM, DESIGN_TYPE_SYM };
