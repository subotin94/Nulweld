// @ts-check
/**
 * Composite schemas:
 * `object`, `array`, `tuple`, `record`, `union`, `discriminatedUnion`, `intersection`.
 */

import {
  BaseSchema,
  NullableSchema,
  OptionalSchema,
  PARSE_FAIL,
  PipelineSchema,
  RefineSchema,
  SuperRefineSchema,
  TransformSchema,
  cloneMeta,
  createChildContext,
  createScopedContext,
  isSchema,
  parseOk,
} from './base.js';
import {
  defineSafeProperty,
  describeValueType,
  hasOwn,
  isForbiddenKey,
  isRecordObject,
  toSerializableValue,
} from './compat.js';
import { EnumSchema, LiteralSchema, StringSchema } from './primitives.js';

/**
 * @typedef {import('./base.js').ParseContext} ParseContext
 * @typedef {import('./base.js').SchemaMeta} SchemaMeta
 * @typedef {Record<string, BaseSchema<any, any>>} ObjectShape
 * @typedef {'strip' | 'strict' | 'passthrough'} UnknownKeysMode
 */

/**
 * Recursively removes `OptionalSchema` wrappers, including through `NullableSchema`,
 * `RefineSchema`, `SuperRefineSchema`, `TransformSchema`, and `PipelineSchema`
 * (e.g. `s.string().optional().nullable()` becomes `s.string().nullable()`).
 * @param {BaseSchema<any, any>} schema
 * @returns {BaseSchema<any, any>}
 */
export function unwrapOptional(schema) {
  if (schema instanceof OptionalSchema) {
    return unwrapOptional(schema.unwrap());
  }
  if (schema instanceof NullableSchema) {
    const inner = unwrapOptional(schema.unwrap());
    return inner === schema.unwrap()
      ? schema
      : new NullableSchema(inner, cloneMeta(schema._meta));
  }
  if (schema instanceof RefineSchema) {
    const inner = unwrapOptional(schema.inner);
    return inner === schema.inner
      ? schema
      : new RefineSchema(inner, schema._predicate, schema._messageOrOptions, cloneMeta(schema._meta));
  }
  if (schema instanceof SuperRefineSchema) {
    const inner = unwrapOptional(schema.inner);
    return inner === schema.inner
      ? schema
      : new SuperRefineSchema(inner, schema._fn, cloneMeta(schema._meta));
  }
  if (schema instanceof TransformSchema) {
    const inner = unwrapOptional(schema.inner);
    return inner === schema.inner
      ? schema
      : new TransformSchema(inner, schema._fn, cloneMeta(schema._meta));
  }
  if (schema instanceof PipelineSchema) {
    const inNext = unwrapOptional(schema.inSchema);
    return inNext === schema.inSchema
      ? schema
      : new PipelineSchema(inNext, schema.outSchema, cloneMeta(schema._meta));
  }
  return schema;
}

/**
 * Normalizes a `keys` argument accepted as either `readonly string[]` or `Record<string, boolean>`.
 * @param {readonly string[] | Record<string, boolean>} keysOrMask
 * @returns {Set<string>}
 */
function normalizeKeySelection(keysOrMask) {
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
 * Validates and copies an object shape defensively, rejecting prototype-pollution keys.
 * @param {ObjectShape} shape
 * @returns {ObjectShape}
 */
function sanitizeShape(shape) {
  if (typeof shape !== 'object' || shape === null || Array.isArray(shape)) {
    throw new TypeError('s.object() expects a plain shape object');
  }
  /** @type {ObjectShape} */
  const clean = {};
  for (const key of Object.getOwnPropertyNames(shape)) {
    if (isForbiddenKey(key)) {
      throw new TypeError(`Forbidden schema key "${key}" is not allowed`);
    }
    const fieldSchema = shape[key];
    if (!isSchema(fieldSchema)) {
      throw new TypeError(`Shape property "${key}" must be a @nulweld/schema instance`);
    }
    defineSafeProperty(clean, key, fieldSchema);
  }
  return Object.freeze(clean);
}

/**
 * Scans an object's own property names for prototype-pollution keys and records issues.
 * @param {Record<string, unknown>} input
 * @param {ParseContext} ctx
 * @returns {boolean} `true` if any forbidden key was detected
 */
function rejectForbiddenOwnKeys(input, ctx) {
  let found = false;
  for (const key of Object.getOwnPropertyNames(input)) {
    if (isForbiddenKey(key)) {
      found = true;
      ctx.addIssue({
        path: [key],
        code: 'forbidden_key',
        message: `Forbidden property key "${key}" is not allowed`,
      });
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// ObjectSchema
// ---------------------------------------------------------------------------

/**
 * @template {ObjectShape} [Shape=ObjectShape]
 * @extends {BaseSchema<Record<string, any>, Record<string, any>>}
 */
export class ObjectSchema extends BaseSchema {
  /**
   * @param {Shape} shape
   * @param {{ unknownKeys?: UnknownKeysMode, explicitUnknownKeys?: boolean, meta?: SchemaMeta }} [opts]
   */
  constructor(shape, opts = {}) {
    super('object', opts.meta);
    /** @type {Readonly<Shape>} */
    this.shape = /** @type {Readonly<Shape>} */ (sanitizeShape(shape));
    /** @type {UnknownKeysMode} */
    this._unknownKeys = opts.unknownKeys ?? 'strip';
    /** @type {boolean} */
    this._explicitUnknownKeys = Boolean(opts.explicitUnknownKeys);
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (
      new ObjectSchema(this.shape, {
        unknownKeys: this._unknownKeys,
        explicitUnknownKeys: this._explicitUnknownKeys,
        meta: nextMeta,
      })
    );
  }

  /** Rejects unrecognized keys with `unrecognized_keys`. */
  strict() {
    return new ObjectSchema(this.shape, {
      unknownKeys: 'strict',
      explicitUnknownKeys: true,
      meta: cloneMeta(this._meta),
    });
  }

  /** Drops unrecognized keys (default) while still rejecting prototype-pollution keys. */
  strip() {
    return new ObjectSchema(this.shape, {
      unknownKeys: 'strip',
      explicitUnknownKeys: true,
      meta: cloneMeta(this._meta),
    });
  }

  /** Preserves unrecognized keys while still rejecting prototype-pollution keys. */
  passthrough() {
    return new ObjectSchema(this.shape, {
      unknownKeys: 'passthrough',
      explicitUnknownKeys: true,
      meta: cloneMeta(this._meta),
    });
  }

  /**
   * Makes all properties (or selected properties) optional.
   * @param {readonly string[] | Record<string, boolean>} [keysOrMask]
   */
  partial(keysOrMask) {
    const selected = keysOrMask ? normalizeKeySelection(keysOrMask) : null;
    /** @type {ObjectShape} */
    const nextShape = {};
    for (const key of Object.keys(this.shape)) {
      const field = this.shape[key];
      const shouldWrap = selected === null || selected.has(key);
      defineSafeProperty(
        nextShape,
        key,
        shouldWrap && !(field instanceof OptionalSchema) ? field.optional() : field,
      );
    }
    return new ObjectSchema(nextShape, {
      unknownKeys: this._unknownKeys,
      explicitUnknownKeys: this._explicitUnknownKeys,
      meta: cloneMeta(this._meta),
    });
  }

  /**
   * Unwraps `OptionalSchema` (including through `NullableSchema`) on all properties (or selected properties).
   * @param {readonly string[] | Record<string, boolean>} [keysOrMask]
   */
  required(keysOrMask) {
    const selected = keysOrMask ? normalizeKeySelection(keysOrMask) : null;
    /** @type {ObjectShape} */
    const nextShape = {};
    for (const key of Object.keys(this.shape)) {
      /** @type {BaseSchema<any, any>} */
      let field = this.shape[key];
      if (selected === null || selected.has(key)) {
        field = unwrapOptional(field);
      }
      defineSafeProperty(nextShape, key, field);
    }
    return new ObjectSchema(nextShape, {
      unknownKeys: this._unknownKeys,
      explicitUnknownKeys: this._explicitUnknownKeys,
      meta: cloneMeta(this._meta),
    });
  }

  /**
   * Picks a subset of properties by key array (`['a', 'b']`) or mask (`{ a: true }`).
   * @param {readonly string[] | Record<string, boolean>} keysOrMask
   */
  pick(keysOrMask) {
    const selected = normalizeKeySelection(keysOrMask);
    /** @type {ObjectShape} */
    const nextShape = {};
    for (const key of Object.keys(this.shape)) {
      if (selected.has(key)) {
        defineSafeProperty(nextShape, key, this.shape[key]);
      }
    }
    return new ObjectSchema(nextShape, {
      unknownKeys: this._unknownKeys,
      explicitUnknownKeys: this._explicitUnknownKeys,
      meta: cloneMeta(this._meta),
    });
  }

  /**
   * Omits a subset of properties by key array (`['a', 'b']`) or mask (`{ a: true }`).
   * @param {readonly string[] | Record<string, boolean>} keysOrMask
   */
  omit(keysOrMask) {
    const omitted = normalizeKeySelection(keysOrMask);
    /** @type {ObjectShape} */
    const nextShape = {};
    for (const key of Object.keys(this.shape)) {
      if (!omitted.has(key)) {
        defineSafeProperty(nextShape, key, this.shape[key]);
      }
    }
    return new ObjectSchema(nextShape, {
      unknownKeys: this._unknownKeys,
      explicitUnknownKeys: this._explicitUnknownKeys,
      meta: cloneMeta(this._meta),
    });
  }

  /**
   * Extends this object schema with additional or overridden shape fields.
   * @param {ObjectShape} extraShape
   */
  extend(extraShape) {
    const cleanExtra = sanitizeShape(extraShape);
    /** @type {ObjectShape} */
    const nextShape = {};
    for (const key of Object.keys(this.shape)) {
      defineSafeProperty(nextShape, key, this.shape[key]);
    }
    for (const key of Object.keys(cleanExtra)) {
      defineSafeProperty(nextShape, key, cleanExtra[key]);
    }
    return new ObjectSchema(nextShape, {
      unknownKeys: this._unknownKeys,
      explicitUnknownKeys: this._explicitUnknownKeys,
      meta: cloneMeta(this._meta),
    });
  }

  /**
   * Merges another `ObjectSchema` into this one (other's keys override on collision).
   * @param {ObjectSchema<any>} other
   */
  merge(other) {
    if (!(other instanceof ObjectSchema)) {
      throw new TypeError('merge() expects an ObjectSchema instance');
    }
    /** @type {ObjectShape} */
    const nextShape = {};
    for (const key of Object.keys(this.shape)) {
      defineSafeProperty(nextShape, key, this.shape[key]);
    }
    for (const key of Object.keys(other.shape)) {
      defineSafeProperty(nextShape, key, other.shape[key]);
    }
    const mode = other._explicitUnknownKeys ? other._unknownKeys : this._unknownKeys;
    return new ObjectSchema(nextShape, {
      unknownKeys: mode,
      explicitUnknownKeys: other._explicitUnknownKeys || this._explicitUnknownKeys,
      meta: cloneMeta(this._meta),
    });
  }

  /**
   * Returns an `EnumSchema` of this object's declared keys.
   */
  keyof() {
    const keys = Object.keys(this.shape);
    if (keys.length === 0) {
      throw new Error('Cannot call keyof() on an empty ObjectSchema');
    }
    return new EnumSchema(keys);
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {import('./base.js').InternalParseResult<Record<string, any>>}
   */
  _parse(input, ctx) {
    if (!isRecordObject(input)) {
      ctx.addIssue({
        code: 'invalid_type',
        message: `Expected object, received ${describeValueType(input)}`,
      });
      return PARSE_FAIL;
    }

    if (rejectForbiddenOwnKeys(input, ctx)) {
      return PARSE_FAIL;
    }

    const beforeIssues = ctx.issues.length;
    /** @type {Record<string, unknown>} */
    const out = {};
    const shapeKeys = Object.keys(this.shape);

    for (const key of shapeKeys) {
      const fieldSchema = this.shape[key];
      const hasInputKey = hasOwn(input, key);
      const rawVal = hasInputKey ? input[key] : undefined;
      const childCtx = createChildContext(ctx, key);
      const res = fieldSchema._parse(rawVal, childCtx);
      if (res.ok) {
        if (res.data !== undefined || hasInputKey) {
          defineSafeProperty(out, key, res.data);
        }
      }
    }

    /** @type {string[]} */
    const unknownKeys = [];
    for (const key of Object.keys(input)) {
      if (!hasOwn(this.shape, key)) {
        unknownKeys.push(key);
      }
    }

    if (unknownKeys.length > 0) {
      if (this._unknownKeys === 'strict') {
        ctx.addIssue({
          code: 'unrecognized_keys',
          message: `Unrecognized key(s) in object: ${unknownKeys.map((k) => `'${k}'`).join(', ')}`,
        });
      } else if (this._unknownKeys === 'passthrough') {
        const MAX_PASSTHROUGH_DEPTH = 64;
        /** @type {WeakSet<object>} */
        const seen = new WeakSet();
        /**
         * Recursively scan passed-through objects/arrays for forbidden prototype-pollution keys.
         * @param {unknown} val
         * @param {ParseContext} subCtx
         * @param {number} depth
         * @returns {boolean}
         */
        const hasUnsafePassthrough = (val, subCtx, depth) => {
          if (val === null || typeof val !== 'object') return false;
          if (depth > MAX_PASSTHROUGH_DEPTH) {
            subCtx.addIssue({
              code: 'max_depth',
              message: `Maximum nesting depth (${MAX_PASSTHROUGH_DEPTH}) exceeded`,
            });
            return true;
          }
          if (seen.has(val)) return false;
          seen.add(val);
          if (Array.isArray(val)) {
            let found = false;
            for (let i = 0; i < val.length; i++) {
              if (hasUnsafePassthrough(val[i], createChildContext(subCtx, i), depth + 1)) {
                found = true;
              }
            }
            return found;
          }
          if (isRecordObject(val)) {
            if (rejectForbiddenOwnKeys(val, subCtx)) {
              return true;
            }
            let found = false;
            for (const k of Object.keys(val)) {
              if (hasUnsafePassthrough(/** @type {any} */ (val)[k], createChildContext(subCtx, k), depth + 1)) {
                found = true;
              }
            }
            return found;
          }
          return false;
        };
        for (const key of unknownKeys) {
          const val = input[key];
          if (!hasUnsafePassthrough(val, createChildContext(ctx, key), 0)) {
            defineSafeProperty(out, key, val);
          }
        }
      }
    }

    if (ctx.issues.length > beforeIssues) {
      return PARSE_FAIL;
    }
    return parseOk(out);
  }

  /** @override */
  _describe() {
    /** @type {Record<string, unknown>} */
    const fields = {};
    /** @type {string[]} */
    const required = [];

    for (const key of Object.keys(this.shape)) {
      const fieldSchema = this.shape[key];
      defineSafeProperty(fields, key, fieldSchema.describeSchema());
      if (!fieldSchema.isOptional()) {
        required.push(key);
      }
    }

    return {
      kind: 'object',
      optional: false,
      nullable: false,
      unknownKeys: this._unknownKeys,
      required,
      fields,
    };
  }

  /** @override */
  _toJsonSchema() {
    /** @type {Record<string, unknown>} */
    const properties = {};
    /** @type {string[]} */
    const required = [];

    for (const key of Object.keys(this.shape)) {
      const fieldSchema = this.shape[key];
      defineSafeProperty(properties, key, fieldSchema.toJsonSchema());
      if (!fieldSchema.isOptional()) {
        required.push(key);
      }
    }

    /** @type {Record<string, unknown>} */
    const js = {
      type: 'object',
      properties,
    };
    if (required.length > 0) {
      js.required = required;
    }
    if (this._unknownKeys === 'strict') {
      js.additionalProperties = false;
    } else if (this._unknownKeys === 'passthrough') {
      js.additionalProperties = true;
    }
    return js;
  }
}

// ---------------------------------------------------------------------------
// ArraySchema
// ---------------------------------------------------------------------------

/**
 * @typedef {
 *   | { kind: 'min', value: number, message?: string }
 *   | { kind: 'max', value: number, message?: string }
 *   | { kind: 'length', value: number, message?: string }
 * } ArrayCheck
 */

/**
 * @template ItemOutput
 * @template [ItemInput=ItemOutput]
 * @extends {BaseSchema<ItemOutput[], ItemInput[]>}
 */
export class ArraySchema extends BaseSchema {
  /**
   * @param {BaseSchema<ItemOutput, ItemInput>} item
   * @param {{ checks?: ArrayCheck[], meta?: SchemaMeta }} [opts]
   */
  constructor(item, opts = {}) {
    if (!isSchema(item)) {
      throw new TypeError('s.array() expects a @nulweld/schema item schema');
    }
    super('array', opts.meta);
    /** @type {BaseSchema<ItemOutput, ItemInput>} */
    this.item = item;
    /** @type {BaseSchema<ItemOutput, ItemInput>} */
    this.element = item;
    /** @type {ArrayCheck[]} */
    this._checks = Array.isArray(opts.checks) ? opts.checks.slice() : [];
  }

  /**
   * @param {ArrayCheck} check
   * @returns {ArraySchema<ItemOutput, ItemInput>}
   */
  _addCheck(check) {
    return new ArraySchema(this.item, {
      checks: this._checks.concat(check),
      meta: cloneMeta(this._meta),
    });
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (
      new ArraySchema(this.item, {
        checks: this._checks.slice(),
        meta: nextMeta,
      })
    );
  }

  /**
   * @param {number} n
   * @param {string} [message]
   */
  min(n, message) {
    return this._addCheck({ kind: 'min', value: n, message });
  }

  /**
   * @param {number} n
   * @param {string} [message]
   */
  max(n, message) {
    return this._addCheck({ kind: 'max', value: n, message });
  }

  /**
   * @param {number} n
   * @param {string} [message]
   */
  length(n, message) {
    return this._addCheck({ kind: 'length', value: n, message });
  }

  /** @param {string} [message] */
  nonempty(message) {
    return this._addCheck({
      kind: 'min',
      value: 1,
      message: message ?? 'Array must contain at least 1 element',
    });
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {import('./base.js').InternalParseResult<ItemOutput[]>}
   */
  _parse(input, ctx) {
    if (!Array.isArray(input)) {
      ctx.addIssue({
        code: 'invalid_type',
        message: `Expected array, received ${describeValueType(input)}`,
      });
      return PARSE_FAIL;
    }

    const beforeIssues = ctx.issues.length;
    for (const check of this._checks) {
      if (check.kind === 'min' && input.length < check.value) {
        ctx.addIssue({
          code: 'too_small',
          message:
            check.message ??
            `Array must contain at least ${check.value} element${check.value === 1 ? '' : 's'}`,
        });
      } else if (check.kind === 'max' && input.length > check.value) {
        ctx.addIssue({
          code: 'too_big',
          message:
            check.message ??
            `Array must contain at most ${check.value} element${check.value === 1 ? '' : 's'}`,
        });
      } else if (check.kind === 'length' && input.length !== check.value) {
        ctx.addIssue({
          code: input.length < check.value ? 'too_small' : 'too_big',
          message:
            check.message ??
            `Array must contain exactly ${check.value} element${check.value === 1 ? '' : 's'}`,
        });
      }
    }

    /** @type {ItemOutput[]} */
    const out = new Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const childCtx = createChildContext(ctx, i);
      const res = this.item._parse(input[i], childCtx);
      if (res.ok) {
        out[i] = res.data;
      }
    }

    if (ctx.issues.length > beforeIssues) {
      return PARSE_FAIL;
    }
    return parseOk(out);
  }

  /** @override */
  _describe() {
    /** @type {Record<string, unknown>} */
    const constraints = {};
    for (const check of this._checks) {
      if (check.kind === 'min') {
        constraints.minItems =
          typeof constraints.minItems === 'number'
            ? Math.max(constraints.minItems, check.value)
            : check.value;
      } else if (check.kind === 'max') {
        constraints.maxItems =
          typeof constraints.maxItems === 'number'
            ? Math.min(constraints.maxItems, check.value)
            : check.value;
      } else if (check.kind === 'length') {
        constraints.length = check.value;
        constraints.minItems =
          typeof constraints.minItems === 'number'
            ? Math.max(constraints.minItems, check.value)
            : check.value;
        constraints.maxItems =
          typeof constraints.maxItems === 'number'
            ? Math.min(constraints.maxItems, check.value)
            : check.value;
      }
    }
    /** @type {Record<string, unknown>} */
    const desc = {
      kind: 'array',
      optional: false,
      nullable: false,
      item: this.item.describeSchema(),
    };
    if (Object.keys(constraints).length > 0) desc.constraints = constraints;
    return desc;
  }

  /** @override */
  _toJsonSchema() {
    /** @type {Record<string, unknown>} */
    const js = {
      type: 'array',
      items: this.item.toJsonSchema(),
    };
    for (const check of this._checks) {
      if (check.kind === 'min') {
        js.minItems =
          typeof js.minItems === 'number' ? Math.max(js.minItems, check.value) : check.value;
      } else if (check.kind === 'max') {
        js.maxItems =
          typeof js.maxItems === 'number' ? Math.min(js.maxItems, check.value) : check.value;
      } else if (check.kind === 'length') {
        js.minItems =
          typeof js.minItems === 'number' ? Math.max(js.minItems, check.value) : check.value;
        js.maxItems =
          typeof js.maxItems === 'number' ? Math.min(js.maxItems, check.value) : check.value;
      }
    }
    return js;
  }
}

// ---------------------------------------------------------------------------
// TupleSchema
// ---------------------------------------------------------------------------

/**
 * @extends {BaseSchema<unknown[], unknown[]>}
 */
export class TupleSchema extends BaseSchema {
  /**
   * @param {readonly BaseSchema<any, any>[]} items
   * @param {{ rest?: BaseSchema<any, any> | null, meta?: SchemaMeta }} [opts]
   */
  constructor(items, opts = {}) {
    if (!Array.isArray(items) || !items.every((item) => isSchema(item))) {
      throw new TypeError('s.tuple() expects an array of @nulweld/schema instances');
    }
    super('tuple', opts.meta);
    /** @type {readonly BaseSchema<any, any>[]} */
    this.items = Object.freeze(items.slice());
    /** @type {BaseSchema<any, any> | null} */
    this._rest = opts.rest ?? null;
  }

  /**
   * Allows trailing rest elements validated by `restSchema`.
   * @param {BaseSchema<any, any>} restSchema
   */
  rest(restSchema) {
    if (!isSchema(restSchema)) {
      throw new TypeError('tuple.rest() expects a @nulweld/schema instance');
    }
    return new TupleSchema(this.items, {
      rest: restSchema,
      meta: cloneMeta(this._meta),
    });
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (
      new TupleSchema(this.items, { rest: this._rest, meta: nextMeta })
    );
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {import('./base.js').InternalParseResult<unknown[]>}
   */
  _parse(input, ctx) {
    if (!Array.isArray(input)) {
      ctx.addIssue({
        code: 'invalid_type',
        message: `Expected tuple (array), received ${describeValueType(input)}`,
      });
      return PARSE_FAIL;
    }

    const beforeIssues = ctx.issues.length;
    if (input.length < this.items.length) {
      ctx.addIssue({
        code: 'too_small',
        message: `Tuple must contain at least ${this.items.length} element${this.items.length === 1 ? '' : 's'}`,
      });
    } else if (!this._rest && input.length > this.items.length) {
      ctx.addIssue({
        code: 'too_big',
        message: `Tuple must contain at most ${this.items.length} element${this.items.length === 1 ? '' : 's'}`,
      });
    }

    /** @type {unknown[]} */
    const out = [];
    const fixedLen = Math.min(input.length, this.items.length);
    for (let i = 0; i < fixedLen; i++) {
      const res = this.items[i]._parse(input[i], createChildContext(ctx, i));
      if (res.ok) out.push(res.data);
    }

    if (this._rest && input.length > this.items.length) {
      for (let i = this.items.length; i < input.length; i++) {
        const res = this._rest._parse(input[i], createChildContext(ctx, i));
        if (res.ok) out.push(res.data);
      }
    }

    if (ctx.issues.length > beforeIssues) {
      return PARSE_FAIL;
    }
    return parseOk(out);
  }

  /** @override */
  _describe() {
    /** @type {Record<string, unknown>} */
    const desc = {
      kind: 'tuple',
      optional: false,
      nullable: false,
      items: this.items.map((item) => item.describeSchema()),
    };
    if (this._rest) {
      desc.rest = this._rest.describeSchema();
    }
    return desc;
  }

  /** @override */
  _toJsonSchema() {
    /** @type {Record<string, unknown>} */
    const js = {
      type: 'array',
      minItems: this.items.length,
    };
    if (this.items.length > 0) {
      js.prefixItems = this.items.map((item) => item.toJsonSchema());
    }
    if (this._rest) {
      js.items = this._rest.toJsonSchema();
    } else {
      js.maxItems = this.items.length;
      js.items = false;
    }
    return js;
  }
}

// ---------------------------------------------------------------------------
// RecordSchema
// ---------------------------------------------------------------------------

/**
 * @template {string} [K=string]
 * @template [V=unknown]
 * @extends {BaseSchema<Record<K, V>, Record<string, unknown>>}
 */
export class RecordSchema extends BaseSchema {
  /**
   * @param {BaseSchema<K, any>} keySchema
   * @param {BaseSchema<V, any>} valueSchema
   * @param {SchemaMeta} [meta]
   */
  constructor(keySchema, valueSchema, meta) {
    if (!isSchema(keySchema) || !isSchema(valueSchema)) {
      throw new TypeError('s.record() expects @nulweld/schema key and value schemas');
    }
    super('record', meta);
    /** @type {BaseSchema<K, any>} */
    this.keySchema = keySchema;
    /** @type {BaseSchema<V, any>} */
    this.valueSchema = valueSchema;
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (
      new RecordSchema(this.keySchema, this.valueSchema, nextMeta)
    );
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {import('./base.js').InternalParseResult<Record<K, V>>}
   */
  _parse(input, ctx) {
    if (!isRecordObject(input)) {
      ctx.addIssue({
        code: 'invalid_type',
        message: `Expected record object, received ${describeValueType(input)}`,
      });
      return PARSE_FAIL;
    }

    if (rejectForbiddenOwnKeys(input, ctx)) {
      return PARSE_FAIL;
    }

    const beforeIssues = ctx.issues.length;
    /** @type {Record<string, unknown>} */
    const out = {};

    for (const key of Object.keys(input)) {
      const childCtx = createChildContext(ctx, key);
      const keyRes = this.keySchema._parse(key, childCtx);
      const valRes = this.valueSchema._parse(input[key], childCtx);
      if (keyRes.ok && valRes.ok) {
        const finalKey = String(keyRes.data);
        if (isForbiddenKey(finalKey)) {
          childCtx.addIssue({
            code: 'forbidden_key',
            message: `Forbidden property key "${finalKey}" is not allowed`,
          });
        } else {
          defineSafeProperty(out, finalKey, valRes.data);
        }
      }
    }

    if (ctx.issues.length > beforeIssues) {
      return PARSE_FAIL;
    }
    return parseOk(/** @type {Record<K, V>} */ (out));
  }

  /** @override */
  _describe() {
    return {
      kind: 'record',
      optional: false,
      nullable: false,
      key: this.keySchema.describeSchema(),
      value: this.valueSchema.describeSchema(),
    };
  }

  /** @override */
  _toJsonSchema() {
    /** @type {Record<string, unknown>} */
    const js = {
      type: 'object',
      additionalProperties: this.valueSchema.toJsonSchema(),
    };
    const isPlainStringKey =
      this.keySchema instanceof StringSchema && this.keySchema._checks.length === 0;
    if (!isPlainStringKey) {
      js.propertyNames = this.keySchema.toJsonSchema();
    }
    return js;
  }
}

// ---------------------------------------------------------------------------
// UnionSchema
// ---------------------------------------------------------------------------

/**
 * @extends {BaseSchema<unknown, unknown>}
 */
export class UnionSchema extends BaseSchema {
  /**
   * @param {readonly BaseSchema<any, any>[]} options
   * @param {SchemaMeta} [meta]
   */
  constructor(options, meta) {
    if (!Array.isArray(options) || options.length < 1 || !options.every((o) => isSchema(o))) {
      throw new TypeError('s.union() expects a non-empty array of @nulweld/schema instances');
    }
    super('union', meta);
    /** @type {readonly BaseSchema<any, any>[]} */
    this.options = Object.freeze(options.slice());
  }

  /** @override */
  isOptional() {
    return this.options.some((o) => o.isOptional());
  }

  /** @override */
  isNullable() {
    return this.options.some((o) => o.isNullable());
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (new UnionSchema(this.options, nextMeta));
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {import('./base.js').InternalParseResult<unknown>}
   */
  _parse(input, ctx) {
    /** @type {string[]} */
    const branchMessages = [];
    for (const option of this.options) {
      const scoped = createScopedContext(ctx.path);
      const res = option._parse(input, scoped);
      if (res.ok && scoped.issues.length === 0) {
        return parseOk(res.data);
      }
      if (scoped.issues.length > 0) {
        branchMessages.push(scoped.issues[0].message);
      }
    }

    const detail = branchMessages.length > 0 ? ` (${branchMessages.join(' | ')})` : '';
    ctx.addIssue({
      code: 'invalid_union',
      message: `Input did not match any union variant${detail}`,
    });
    return PARSE_FAIL;
  }

  /** @override */
  _describe() {
    return {
      kind: 'union',
      optional: this.isOptional(),
      nullable: this.isNullable(),
      options: this.options.map((o) => o.describeSchema()),
    };
  }

  /** @override */
  _toJsonSchema() {
    return {
      anyOf: this.options.map((o) => o.toJsonSchema()),
    };
  }
}

// ---------------------------------------------------------------------------
// DiscriminatedUnionSchema
// ---------------------------------------------------------------------------

/**
 * Extracts discriminator values from a branch field schema (`LiteralSchema` or `EnumSchema`).
 * @param {BaseSchema<any, any>} fieldSchema
 * @returns {readonly (string | number | boolean | bigint | null | undefined)[]}
 */
function extractDiscriminatorValues(fieldSchema) {
  if (fieldSchema instanceof LiteralSchema) {
    return [fieldSchema.value];
  }
  if (fieldSchema instanceof EnumSchema) {
    return fieldSchema.values;
  }
  throw new TypeError(
    's.discriminatedUnion() requires every option discriminator field to be s.literal() or s.enum()',
  );
}

/**
 * @extends {BaseSchema<Record<string, any>, Record<string, any>>}
 */
export class DiscriminatedUnionSchema extends BaseSchema {
  /**
   * @param {string} discriminator
   * @param {readonly ObjectSchema<any>[]} options
   * @param {SchemaMeta} [meta]
   */
  constructor(discriminator, options, meta) {
    if (typeof discriminator !== 'string' || discriminator.length === 0) {
      throw new TypeError('s.discriminatedUnion() requires a non-empty discriminator key');
    }
    if (isForbiddenKey(discriminator)) {
      throw new TypeError(`Forbidden discriminator key "${discriminator}" is not allowed`);
    }
    if (
      !Array.isArray(options) ||
      options.length < 1 ||
      !options.every((o) => o instanceof ObjectSchema)
    ) {
      throw new TypeError('s.discriminatedUnion() expects a non-empty array of ObjectSchema options');
    }
    super('discriminatedUnion', meta);
    /** @type {string} */
    this.discriminator = discriminator;
    /** @type {readonly ObjectSchema<any>[]} */
    this.options = Object.freeze(options.slice());
    /** @type {Map<unknown, ObjectSchema<any>>} */
    this._optionMap = new Map();

    for (const option of this.options) {
      if (!hasOwn(option.shape, discriminator)) {
        throw new TypeError(
          `Every s.discriminatedUnion() option must declare discriminator property "${discriminator}"`,
        );
      }
      const values = extractDiscriminatorValues(option.shape[discriminator]);
      for (const val of values) {
        if (this._optionMap.has(val)) {
          throw new TypeError(
            `Duplicate discriminator value ${JSON.stringify(String(val))} for "${discriminator}"`,
          );
        }
        this._optionMap.set(val, option);
      }
    }
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (
      new DiscriminatedUnionSchema(this.discriminator, this.options, nextMeta)
    );
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {import('./base.js').InternalParseResult<Record<string, any>>}
   */
  _parse(input, ctx) {
    if (!isRecordObject(input)) {
      ctx.addIssue({
        code: 'invalid_type',
        message: `Expected object, received ${describeValueType(input)}`,
      });
      return PARSE_FAIL;
    }

    if (rejectForbiddenOwnKeys(input, ctx)) {
      return PARSE_FAIL;
    }

    const discVal = hasOwn(input, this.discriminator) ? input[this.discriminator] : undefined;
    const matched = this._optionMap.get(discVal);
    if (!matched) {
      const validValues = Array.from(this._optionMap.keys())
        .map((v) => JSON.stringify(toSerializableValue(v) ?? String(v)))
        .join(', ');
      ctx.addIssue({
        path: [this.discriminator],
        code: 'invalid_union_discriminator',
        message: `Invalid discriminator value for "${this.discriminator}". Expected one of ${validValues}`,
      });
      return PARSE_FAIL;
    }

    return matched._parse(input, ctx);
  }

  /** @override */
  _describe() {
    return {
      kind: 'discriminatedUnion',
      optional: false,
      nullable: false,
      discriminator: this.discriminator,
      options: this.options.map((o) => o.describeSchema()),
    };
  }

  /** @override */
  _toJsonSchema() {
    return {
      oneOf: this.options.map((o) => o.toJsonSchema()),
      discriminator: { propertyName: this.discriminator },
    };
  }
}

// ---------------------------------------------------------------------------
// IntersectionSchema
// ---------------------------------------------------------------------------

const MAX_INTERSECTION_DEPTH = 64;

/**
 * Recursively merges two intersection outputs with depth and cycle guards.
 * Returns `{ ok: true, data }` or `{ ok: false }` on irreconcilable conflict or depth overflow.
 * @param {unknown} a
 * @param {unknown} b
 * @param {number} [depth=0]
 * @param {WeakMap<object, WeakMap<object, unknown>>} [seen]
 * @returns {{ ok: true, data: unknown } | { ok: false }}
 */
function mergeIntersectionValues(a, b, depth = 0, seen = new WeakMap()) {
  if (depth > MAX_INTERSECTION_DEPTH) {
    return { ok: false };
  }
  if (Object.is(a, b)) {
    return { ok: true, data: a };
  }
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime() ? { ok: true, data: a } : { ok: false };
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return { ok: false };
    let bMap = seen.get(a);
    if (bMap && bMap.has(b)) {
      return { ok: true, data: bMap.get(b) };
    }
    if (!bMap) {
      bMap = new WeakMap();
      seen.set(a, bMap);
    }
    /** @type {unknown[]} */
    const merged = new Array(a.length);
    bMap.set(b, merged);
    for (let i = 0; i < a.length; i++) {
      const res = mergeIntersectionValues(a[i], b[i], depth + 1, seen);
      if (!res.ok) return { ok: false };
      merged[i] = res.data;
    }
    return { ok: true, data: merged };
  }
  if (isRecordObject(a) && isRecordObject(b)) {
    let bMap = seen.get(a);
    if (bMap && bMap.has(b)) {
      return { ok: true, data: bMap.get(b) };
    }
    if (!bMap) {
      bMap = new WeakMap();
      seen.set(a, bMap);
    }
    /** @type {Record<string, unknown>} */
    const out = {};
    bMap.set(b, out);
    for (const key of Object.keys(a)) {
      if (isForbiddenKey(key)) return { ok: false };
      defineSafeProperty(out, key, a[key]);
    }
    for (const key of Object.keys(b)) {
      if (isForbiddenKey(key)) return { ok: false };
      if (hasOwn(out, key)) {
        const res = mergeIntersectionValues(out[key], b[key], depth + 1, seen);
        if (!res.ok) return { ok: false };
        defineSafeProperty(out, key, res.data);
      } else {
        defineSafeProperty(out, key, b[key]);
      }
    }
    return { ok: true, data: out };
  }
  return { ok: false };
}

/**
 * @template LeftOut
 * @template RightOut
 * @template [LeftIn=LeftOut]
 * @template [RightIn=RightOut]
 * @extends {BaseSchema<LeftOut & RightOut, LeftIn & RightIn>}
 */
export class IntersectionSchema extends BaseSchema {
  /**
   * @param {BaseSchema<LeftOut, LeftIn>} left
   * @param {BaseSchema<RightOut, RightIn>} right
   * @param {SchemaMeta} [meta]
   */
  constructor(left, right, meta) {
    if (!isSchema(left) || !isSchema(right)) {
      throw new TypeError('s.intersection() expects two @nulweld/schema instances');
    }
    super('intersection', meta);
    /** @type {BaseSchema<LeftOut, LeftIn>} */
    this.left = left;
    /** @type {BaseSchema<RightOut, RightIn>} */
    this.right = right;
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (new IntersectionSchema(this.left, this.right, nextMeta));
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {import('./base.js').InternalParseResult<LeftOut & RightOut>}
   */
  _parse(input, ctx) {
    const leftCtx = createScopedContext(ctx.path);
    const rightCtx = createScopedContext(ctx.path);
    const leftRes = this.left._parse(input, leftCtx);
    const rightRes = this.right._parse(input, rightCtx);

    if (!leftRes.ok || leftCtx.issues.length > 0 || !rightRes.ok || rightCtx.issues.length > 0) {
      for (const issue of leftCtx.issues) ctx.issues.push(issue);
      for (const issue of rightCtx.issues) ctx.issues.push(issue);
      return PARSE_FAIL;
    }

    const merged = mergeIntersectionValues(leftRes.data, rightRes.data);
    if (!merged.ok) {
      ctx.addIssue({
        code: 'invalid_intersection',
        message: 'Intersection results could not be merged',
      });
      return PARSE_FAIL;
    }
    return parseOk(/** @type {LeftOut & RightOut} */ (merged.data));
  }

  /** @override */
  _describe() {
    return {
      kind: 'intersection',
      optional: false,
      nullable: false,
      left: this.left.describeSchema(),
      right: this.right.describeSchema(),
    };
  }

  /** @override */
  _toJsonSchema() {
    return {
      allOf: [this.left.toJsonSchema(), this.right.toJsonSchema()],
    };
  }
}
