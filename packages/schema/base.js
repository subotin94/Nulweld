// @ts-check
/**
 * Base schema class and modifier/pipeline wrappers (`optional`, `nullable`,
 * `nullish`, `default`, `transform`, `refine`, `superRefine`, `pipe`,
 * `describe`, `meta`, `example`).
 */

import { cloneDefaultValue, toSerializableValue } from './compat.js';
import { createIssue, SchemaValidationError } from './errors.js';
import { applyDescriptorMeta, applyJsonSchemaMeta, makeJsonSchemaNullable } from './introspect.js';
import { createStandardProps, makeFailureResult } from './standard.js';

export const SCHEMA_SYMBOL = Symbol.for('nulweld.schema');

/**
 * @typedef {{
 *   root: BaseSchema<any, any>,
 *   stack: Set<BaseSchema<any, any>>,
 *   defs: Map<BaseSchema<any, any>, string>,
 *   defSchemas: Record<string, Record<string, unknown>>,
 *   usedNames: Set<string>,
 * }} JsonSchemaContext
 */

/** @type {JsonSchemaContext | null} */
let activeJsonSchemaCtx = null;

/**
 * Returns the active root `toJsonSchema()` serialization context (if any).
 * Used by recursive schemas (e.g. `ClassObjectSchema`) so `$ref: '#'` and root `$defs`
 * always anchor to the actual top-level JSON Schema document.
 * @returns {JsonSchemaContext | null}
 */
export function getActiveJsonSchemaCtx() {
  return activeJsonSchemaCtx;
}

/**
 * @template T
 * @typedef {{ ok: true, data: T } | { ok: false }} InternalParseResult
 */

/**
 * @template T
 * @param {T} data
 * @returns {{ ok: true, data: T }}
 */
export function parseOk(data) {
  return { ok: true, data };
}

/** @type {{ ok: false }} */
export const PARSE_FAIL = Object.freeze({ ok: false });

/**
 * @typedef {import('./errors.js').PathSegment} PathSegment
 * @typedef {import('./errors.js').SchemaIssue} SchemaIssue
 */

/**
 * @typedef {object} ParseContext
 * @property {readonly PathSegment[]} path
 * @property {SchemaIssue[]} issues
 * @property {(issue: { path?: readonly PathSegment[], code?: string, message: string }) => void} addIssue
 */

/**
 * @typedef {object} SchemaMeta
 * @property {string} [description]
 * @property {unknown} [example]
 * @property {boolean} [hasExample]
 * @property {Record<string, unknown>} [meta]
 */

/**
 * Checks whether a value is a `@nulweld/schema` `BaseSchema` instance.
 * @param {unknown} value
 * @returns {value is BaseSchema}
 */
export function isSchema(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    /** @type {Record<symbol, unknown>} */ (value)[SCHEMA_SYMBOL] === true
  );
}

/**
 * Creates a fresh root parse context.
 * @returns {ParseContext}
 */
export function createRootContext() {
  /** @type {SchemaIssue[]} */
  const issues = [];
  return {
    path: [],
    issues,
    addIssue(issue) {
      const subPath = Array.isArray(issue.path) ? issue.path : [];
      issues.push(
        createIssue(
          subPath,
          typeof issue.code === 'string' ? issue.code : 'custom',
          issue.message,
        ),
      );
    },
  };
}

/**
 * Creates a child parse context sharing the root `issues` collector with an extended path.
 * @param {ParseContext} parent
 * @param {PathSegment} segment
 * @returns {ParseContext}
 */
export function createChildContext(parent, segment) {
  const path = parent.path.concat(segment);
  return {
    path,
    issues: parent.issues,
    addIssue(issue) {
      const subPath = Array.isArray(issue.path) ? path.concat(issue.path) : path;
      parent.issues.push(
        createIssue(
          subPath,
          typeof issue.code === 'string' ? issue.code : 'custom',
          issue.message,
        ),
      );
    },
  };
}

/**
 * Creates a scoped parse context with an isolated `issues` buffer (used by unions/intersections).
 * @param {readonly PathSegment[]} basePath
 * @returns {ParseContext}
 */
export function createScopedContext(basePath) {
  /** @type {SchemaIssue[]} */
  const issues = [];
  const path = basePath.slice();
  return {
    path,
    issues,
    addIssue(issue) {
      const subPath = Array.isArray(issue.path) ? path.concat(issue.path) : path;
      issues.push(
        createIssue(
          subPath,
          typeof issue.code === 'string' ? issue.code : 'custom',
          issue.message,
        ),
      );
    },
  };
}

/**
 * Clones metadata object shallowly.
 * @param {SchemaMeta} meta
 * @returns {SchemaMeta}
 */
export function cloneMeta(meta) {
  /** @type {SchemaMeta} */
  const next = {};
  if (meta.description !== undefined) next.description = meta.description;
  if (meta.hasExample) {
    next.hasExample = true;
    next.example = meta.example;
  }
  if (meta.meta) {
    next.meta = Object.assign({}, meta.meta);
  }
  return next;
}

/**
 * Abstract base class for all `@nulweld/schema` schemas.
 * @template [Output=unknown]
 * @template [Input=Output]
 */
export class BaseSchema {
  /**
   * @param {string} kind
   * @param {SchemaMeta} [meta]
   */
  constructor(kind, meta = {}) {
    /** @type {true} */
    this[SCHEMA_SYMBOL] = true;
    /** @type {string} */
    this.kind = kind;
    /** @type {SchemaMeta} */
    this._meta = cloneMeta(meta);
    /** @type {{ readonly version: 1, readonly vendor: string, validate: (value: unknown) => any }} */
    this['~standard'] = createStandardProps(this);
  }

  /**
   * Internal parse hook implemented by subclasses.
   * @param {unknown} _input
   * @param {ParseContext} _ctx
   * @returns {{ ok: true, data: Output } | { ok: false }}
   */
  _parse(_input, _ctx) {
    throw new Error(`_parse() not implemented on ${this.kind} schema`);
  }

  /**
   * Internal clone hook implemented by subclasses for immutable fluent chaining.
   * @param {SchemaMeta} _nextMeta
   * @returns {this}
   */
  _clone(_nextMeta) {
    throw new Error(`_clone() not implemented on ${this.kind} schema`);
  }

  /**
   * Internal descriptor hook implemented by subclasses.
   * @returns {Record<string, unknown>}
   */
  _describe() {
    return {
      kind: this.kind,
      optional: false,
      nullable: false,
    };
  }

  /**
   * Internal JSON Schema hook implemented by subclasses.
   * @returns {Record<string, unknown>}
   */
  _toJsonSchema() {
    return {};
  }

  /**
   * Parses and validates `input`, returning the typed output or throwing `SchemaValidationError`.
   * @param {unknown} input
   * @returns {Output}
   */
  parse(input) {
    const res = this.safeParse(input);
    if (!res.ok) {
      throw new SchemaValidationError(res.issues);
    }
    return res.data;
  }

  /**
   * Parses and validates `input` without throwing validation errors.
   * @param {unknown} input
   * @returns {{ ok: true, data: Output } | { ok: false, issues: readonly SchemaIssue[] }}
   */
  safeParse(input) {
    const ctx = createRootContext();
    const res = this._parse(input, ctx);
    if (res.ok && ctx.issues.length === 0) {
      return { ok: true, data: res.data };
    }
    const issues =
      ctx.issues.length > 0
        ? ctx.issues
        : [createIssue([], 'custom', 'Validation failed')];
    return makeFailureResult(issues);
  }

  /**
   * Returns `true` if this schema accepts `undefined` (wrapped by `optional`, `nullish`, or `default`).
   * @returns {boolean}
   */
  isOptional() {
    return false;
  }

  /**
   * Returns `true` if this schema accepts `null` (wrapped by `nullable` or `nullish`).
   * @returns {boolean}
   */
  isNullable() {
    return false;
  }

  /**
   * Wraps this schema so `undefined` is accepted and returned as `undefined`.
   * @returns {OptionalSchema<Output, Input>}
   */
  optional() {
    return new OptionalSchema(this);
  }

  /**
   * Wraps this schema so `null` is accepted and returned as `null`.
   * @returns {NullableSchema<Output, Input>}
   */
  nullable() {
    return new NullableSchema(this);
  }

  /**
   * Wraps this schema so both `null` and `undefined` are accepted.
   * @returns {OptionalSchema<Output | null, Input | null>}
   */
  nullish() {
    return new OptionalSchema(new NullableSchema(this));
  }

  /**
   * Supplies a default value (or factory function) whenever input is `undefined`.
   * @param {Output | (() => Output)} valueOrFactory
   * @returns {DefaultSchema<Output, Input>}
   */
  default(valueOrFactory) {
    return new DefaultSchema(this, valueOrFactory);
  }

  /**
   * Transforms the parsed output value.
   * @template NewOutput
   * @param {(value: Output, ctx: { path: readonly PathSegment[], addIssue: (issue: { path?: readonly PathSegment[], code?: string, message: string }) => void }) => NewOutput} fn
   * @returns {TransformSchema<NewOutput, Input>}
   */
  transform(fn) {
    if (typeof fn !== 'function') {
      throw new TypeError('transform() expects a function');
    }
    return new TransformSchema(this, fn);
  }

  /**
   * Adds a custom predicate check after parsing succeeds.
   * @param {(value: Output) => unknown} predicate
   * @param {string | { message?: string, path?: readonly PathSegment[], code?: string } | ((value: Output) => string | { message?: string, path?: readonly PathSegment[], code?: string })} [messageOrOptions]
   * @returns {RefineSchema<Output, Input>}
   */
  refine(predicate, messageOrOptions) {
    if (typeof predicate !== 'function') {
      throw new TypeError('refine() expects a predicate function');
    }
    return new RefineSchema(this, predicate, messageOrOptions);
  }

  /**
   * Adds a custom multi-issue refinement callback after parsing succeeds.
   * @param {(value: Output, ctx: { path: readonly PathSegment[], addIssue: (issue: { path?: readonly PathSegment[], code?: string, message: string }) => void }) => void} fn
   * @returns {SuperRefineSchema<Output, Input>}
   */
  superRefine(fn) {
    if (typeof fn !== 'function') {
      throw new TypeError('superRefine() expects a function');
    }
    return new SuperRefineSchema(this, fn);
  }

  /**
   * Pipes this schema's parsed output into another `@nulweld/schema` schema.
   * @template NextOutput
   * @param {BaseSchema<NextOutput, any>} target
   * @returns {PipelineSchema<NextOutput, Input>}
   */
  pipe(target) {
    if (!isSchema(target)) {
      throw new TypeError('pipe() expects a @nulweld/schema instance');
    }
    return new PipelineSchema(this, target);
  }

  /**
   * Attaches a human-readable description used in `describeSchema()` and `toJsonSchema()`.
   * @param {string} text
   * @returns {this}
   */
  describe(text) {
    const nextMeta = cloneMeta(this._meta);
    nextMeta.description = String(text);
    return this._clone(nextMeta);
  }

  /**
   * Attaches arbitrary JSON-serializable metadata (merged shallowly).
   * @param {Record<string, unknown>} obj
   * @returns {this}
   */
  meta(obj) {
    if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
      throw new TypeError('meta() expects a plain object');
    }
    const nextMeta = cloneMeta(this._meta);
    nextMeta.meta = Object.assign({}, nextMeta.meta, obj);
    return this._clone(nextMeta);
  }

  /**
   * Attaches an example value used in `describeSchema()` and `toJsonSchema()`.
   * @param {unknown} value
   * @returns {this}
   */
  example(value) {
    const nextMeta = cloneMeta(this._meta);
    nextMeta.hasExample = true;
    nextMeta.example = value;
    return this._clone(nextMeta);
  }

  /**
   * Emits a rich, JSON-serializable descriptor tree for `@nulweld/devtools` and `@nulweld/admin`.
   * @returns {Record<string, unknown>}
   */
  describeSchema() {
    return applyDescriptorMeta(this._describe(), this._meta);
  }

  /**
   * Emits a JSON Schema 2020-12 / OpenAPI 3.1 compatible schema object.
   * @param {{ includeSchema?: boolean }} [options]
   * @returns {Record<string, unknown>}
   */
  toJsonSchema(options) {
    const isRoot = activeJsonSchemaCtx === null;
    /** @type {JsonSchemaContext} */
    const ctx =
      activeJsonSchemaCtx ??
      {
        root: this,
        stack: new Set(),
        defs: new Map(),
        defSchemas: {},
        usedNames: new Set(),
      };
    if (isRoot) activeJsonSchemaCtx = ctx;
    try {
      const schema = applyJsonSchemaMeta(this._toJsonSchema(), this._meta);
      if (isRoot && Object.keys(ctx.defSchemas).length > 0) {
        schema.$defs = ctx.defSchemas;
      }
      if (options && options.includeSchema) {
        return Object.assign(
          { $schema: 'https://json-schema.org/draft/2020-12/schema' },
          schema,
        );
      }
      return schema;
    } finally {
      if (isRoot) activeJsonSchemaCtx = null;
    }
  }
}

/**
 * Wraps an inner schema to allow `undefined`.
 * @template InnerOutput
 * @template InnerInput
 * @extends {BaseSchema<InnerOutput | undefined, InnerInput | undefined>}
 */
export class OptionalSchema extends BaseSchema {
  /**
   * @param {BaseSchema<InnerOutput, InnerInput>} inner
   * @param {SchemaMeta} [meta]
   */
  constructor(inner, meta) {
    super('optional', meta);
    /** @type {BaseSchema<InnerOutput, InnerInput>} */
    this.inner = inner;
  }

  /** @override */
  isOptional() {
    return true;
  }

  /** @override */
  isNullable() {
    return this.inner.isNullable();
  }

  /**
   * Returns the unwrapped inner schema.
   * @returns {BaseSchema<InnerOutput, InnerInput>}
   */
  unwrap() {
    return this.inner;
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {InternalParseResult<InnerOutput | undefined>}
   */
  _parse(input, ctx) {
    if (input === undefined) {
      return parseOk(undefined);
    }
    return this.inner._parse(input, ctx);
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (new OptionalSchema(this.inner, nextMeta));
  }

  /** @override */
  _describe() {
    const innerDesc = this.inner.describeSchema();
    return Object.assign({}, innerDesc, { optional: true });
  }

  /** @override */
  _toJsonSchema() {
    return this.inner.toJsonSchema();
  }
}

/**
 * Wraps an inner schema to allow `null`.
 * @template InnerOutput
 * @template InnerInput
 * @extends {BaseSchema<InnerOutput | null, InnerInput | null>}
 */
export class NullableSchema extends BaseSchema {
  /**
   * @param {BaseSchema<InnerOutput, InnerInput>} inner
   * @param {SchemaMeta} [meta]
   */
  constructor(inner, meta) {
    super('nullable', meta);
    /** @type {BaseSchema<InnerOutput, InnerInput>} */
    this.inner = inner;
  }

  /** @override */
  isOptional() {
    return this.inner.isOptional();
  }

  /** @override */
  isNullable() {
    return true;
  }

  /**
   * Returns the unwrapped inner schema.
   * @returns {BaseSchema<InnerOutput, InnerInput>}
   */
  unwrap() {
    return this.inner;
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {InternalParseResult<InnerOutput | null>}
   */
  _parse(input, ctx) {
    if (input === null) {
      return parseOk(null);
    }
    return this.inner._parse(input, ctx);
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (new NullableSchema(this.inner, nextMeta));
  }

  /** @override */
  _describe() {
    const innerDesc = this.inner.describeSchema();
    return Object.assign({}, innerDesc, { nullable: true });
  }

  /** @override */
  _toJsonSchema() {
    return makeJsonSchemaNullable(this.inner.toJsonSchema());
  }
}

/**
 * Wraps an inner schema with a default value or lazy default factory for `undefined` inputs.
 * @template InnerOutput
 * @template InnerInput
 * @extends {BaseSchema<InnerOutput, InnerInput | undefined>}
 */
export class DefaultSchema extends BaseSchema {
  /**
   * @param {BaseSchema<InnerOutput, InnerInput>} inner
   * @param {InnerOutput | (() => InnerOutput)} defaultValue
   * @param {SchemaMeta} [meta]
   */
  constructor(inner, defaultValue, meta) {
    super('default', meta);
    /** @type {BaseSchema<InnerOutput, InnerInput>} */
    this.inner = inner;
    /** @type {InnerOutput | (() => InnerOutput)} */
    this.defaultValue = defaultValue;
  }

  /** @override */
  isOptional() {
    return true;
  }

  /** @override */
  isNullable() {
    return this.inner.isNullable();
  }

  /**
   * Returns the unwrapped inner schema.
   * @returns {BaseSchema<InnerOutput, InnerInput>}
   */
  unwrap() {
    return this.inner;
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {InternalParseResult<InnerOutput>}
   */
  _parse(input, ctx) {
    if (input === undefined) {
      const value =
        typeof this.defaultValue === 'function'
          ? /** @type {() => InnerOutput} */ (this.defaultValue)()
          : cloneDefaultValue(this.defaultValue);
      return parseOk(value);
    }
    return this.inner._parse(input, ctx);
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (new DefaultSchema(this.inner, this.defaultValue, nextMeta));
  }

  /** @override */
  _describe() {
    const innerDesc = this.inner.describeSchema();
    /** @type {Record<string, unknown>} */
    const desc = Object.assign({}, innerDesc, {
      optional: true,
      hasDefault: true,
    });
    if (typeof this.defaultValue !== 'function') {
      const serialized = toSerializableValue(this.defaultValue);
      if (serialized !== undefined) {
        desc.default = serialized;
      }
    }
    return desc;
  }

  /** @override */
  _toJsonSchema() {
    const js = Object.assign({}, this.inner.toJsonSchema());
    if (typeof this.defaultValue !== 'function') {
      const serialized = toSerializableValue(this.defaultValue);
      if (serialized !== undefined) {
        js.default = serialized;
      }
    }
    return js;
  }
}

/**
 * Wraps an inner schema with a post-parse transformation function.
 * @template Output
 * @template Input
 * @extends {BaseSchema<Output, Input>}
 */
export class TransformSchema extends BaseSchema {
  /**
   * @param {BaseSchema<any, Input>} inner
   * @param {(value: any, ctx: { path: readonly PathSegment[], addIssue: (issue: { path?: readonly PathSegment[], code?: string, message: string }) => void }) => Output} fn
   * @param {SchemaMeta} [meta]
   */
  constructor(inner, fn, meta) {
    super('transform', meta);
    /** @type {BaseSchema<any, Input>} */
    this.inner = inner;
    this._fn = fn;
  }

  /** @override */
  isOptional() {
    return this.inner.isOptional();
  }

  /** @override */
  isNullable() {
    return this.inner.isNullable();
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {InternalParseResult<Output>}
   */
  _parse(input, ctx) {
    const res = this.inner._parse(input, ctx);
    if (!res.ok) return PARSE_FAIL;
    const beforeCount = ctx.issues.length;
    try {
      const transformed = this._fn(res.data, {
        path: ctx.path,
        addIssue: ctx.addIssue,
      });
      if (ctx.issues.length > beforeCount) {
        return PARSE_FAIL;
      }
      if (isThenable(transformed)) {
        // Parsing is synchronous. Returning the promise as "data" reported success before the
        // transform had run, and its rejection surfaced later as an unhandled rejection.
        Promise.resolve(transformed).catch(() => {});
        throw new TypeError(
          'Schema .transform() callbacks must be synchronous: the callback returned a Promise. ' +
            'Parse first, then run the async step on the parsed value.'
        );
      }
      return parseOk(transformed);
    } catch (err) {
      if (err instanceof SchemaValidationError) {
        for (const issue of err.issues) {
          ctx.addIssue(issue);
        }
        return PARSE_FAIL;
      }
      throw err;
    }
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (new TransformSchema(this.inner, this._fn, nextMeta));
  }

  /** @override */
  _describe() {
    const innerDesc = this.inner.describeSchema();
    return Object.assign({}, innerDesc, { hasTransform: true });
  }

  /** @override */
  _toJsonSchema() {
    return this.inner.toJsonSchema();
  }
}

/**
 * @param {unknown} val
 * @returns {boolean}
 */
export function isThenable(val) {
  return (
    val !== null &&
    (typeof val === 'object' || typeof val === 'function') &&
    typeof /** @type {any} */ (val).then === 'function'
  );
}

/**
 * Wraps an inner schema with a custom predicate refinement.
 * @template Output
 * @template Input
 * @extends {BaseSchema<Output, Input>}
 */
export class RefineSchema extends BaseSchema {
  /**
   * @param {BaseSchema<Output, Input>} inner
   * @param {(value: Output) => unknown} predicate
   * @param {string | { message?: string, path?: readonly PathSegment[], code?: string } | ((value: Output) => string | { message?: string, path?: readonly PathSegment[], code?: string })} [messageOrOptions]
   * @param {SchemaMeta} [meta]
   */
  constructor(inner, predicate, messageOrOptions, meta) {
    super('refine', meta);
    /** @type {BaseSchema<Output, Input>} */
    this.inner = inner;
    this._predicate = predicate;
    this._messageOrOptions = messageOrOptions;
  }

  /** @override */
  isOptional() {
    return this.inner.isOptional();
  }

  /** @override */
  isNullable() {
    return this.inner.isNullable();
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {InternalParseResult<Output>}
   */
  _parse(input, ctx) {
    const res = this.inner._parse(input, ctx);
    if (!res.ok) return res;
    const predicateResult = this._predicate(res.data);
    if (isThenable(predicateResult)) {
      if (typeof /** @type {any} */ (predicateResult).catch === 'function') {
        /** @type {any} */ (predicateResult).catch(() => {});
      }
      throw new TypeError('Async refinements are not supported in synchronous parse()/safeParse()');
    }
    if (predicateResult) {
      return res;
    }
    const rawOpts =
      typeof this._messageOrOptions === 'function'
        ? this._messageOrOptions(res.data)
        : this._messageOrOptions;
    if (typeof rawOpts === 'string') {
      ctx.addIssue({ code: 'custom', message: rawOpts });
    } else if (rawOpts && typeof rawOpts === 'object') {
      ctx.addIssue({
        code: typeof rawOpts.code === 'string' ? rawOpts.code : 'custom',
        message: typeof rawOpts.message === 'string' ? rawOpts.message : 'Invalid input',
        path: Array.isArray(rawOpts.path) ? rawOpts.path : undefined,
      });
    } else {
      ctx.addIssue({ code: 'custom', message: 'Invalid input' });
    }
    return PARSE_FAIL;
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (
      new RefineSchema(this.inner, this._predicate, this._messageOrOptions, nextMeta)
    );
  }

  /** @override */
  _describe() {
    const innerDesc = this.inner.describeSchema();
    return Object.assign({}, innerDesc, { hasRefinements: true });
  }

  /** @override */
  _toJsonSchema() {
    return this.inner.toJsonSchema();
  }
}

/**
 * Wraps an inner schema with a multi-issue `superRefine` callback.
 * @template Output
 * @template Input
 * @extends {BaseSchema<Output, Input>}
 */
export class SuperRefineSchema extends BaseSchema {
  /**
   * @param {BaseSchema<Output, Input>} inner
   * @param {(value: Output, ctx: { path: readonly PathSegment[], addIssue: (issue: { path?: readonly PathSegment[], code?: string, message: string }) => void }) => void} fn
   * @param {SchemaMeta} [meta]
   */
  constructor(inner, fn, meta) {
    super('superRefine', meta);
    /** @type {BaseSchema<Output, Input>} */
    this.inner = inner;
    this._fn = fn;
  }

  /** @override */
  isOptional() {
    return this.inner.isOptional();
  }

  /** @override */
  isNullable() {
    return this.inner.isNullable();
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {InternalParseResult<Output>}
   */
  _parse(input, ctx) {
    const res = this.inner._parse(input, ctx);
    if (!res.ok) return res;
    const beforeCount = ctx.issues.length;
    const refineResult = this._fn(res.data, {
      path: ctx.path,
      addIssue: ctx.addIssue,
    });
    if (isThenable(refineResult)) {
      if (typeof /** @type {any} */ (refineResult).catch === 'function') {
        /** @type {any} */ (refineResult).catch(() => {});
      }
      throw new TypeError('Async refinements are not supported in synchronous parse()/safeParse()');
    }
    if (ctx.issues.length > beforeCount) {
      return PARSE_FAIL;
    }
    return res;
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (new SuperRefineSchema(this.inner, this._fn, nextMeta));
  }

  /** @override */
  _describe() {
    const innerDesc = this.inner.describeSchema();
    return Object.assign({}, innerDesc, { hasRefinements: true });
  }

  /** @override */
  _toJsonSchema() {
    return this.inner.toJsonSchema();
  }
}

/**
 * Pipes the output of `inSchema` into `outSchema`.
 * @template Output
 * @template Input
 * @extends {BaseSchema<Output, Input>}
 */
export class PipelineSchema extends BaseSchema {
  /**
   * @param {BaseSchema<any, Input>} inSchema
   * @param {BaseSchema<Output, any>} outSchema
   * @param {SchemaMeta} [meta]
   */
  constructor(inSchema, outSchema, meta) {
    super('pipeline', meta);
    this.inSchema = inSchema;
    this.outSchema = outSchema;
  }

  /** @override */
  isOptional() {
    return this.inSchema.isOptional();
  }

  /** @override */
  isNullable() {
    return this.inSchema.isNullable() && this.outSchema.isNullable();
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   */
  _parse(input, ctx) {
    const first = this.inSchema._parse(input, ctx);
    if (!first.ok) return first;
    return this.outSchema._parse(first.data, ctx);
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (new PipelineSchema(this.inSchema, this.outSchema, nextMeta));
  }

  /** @override */
  _describe() {
    return this.outSchema.describeSchema();
  }

  /** @override */
  _toJsonSchema() {
    return this.outSchema.toJsonSchema();
  }
}
