// @ts-check
/**
 * @nulweld/schema — Zero-dependency isomorphic runtime validation, coercion,
 * Standard Schema v1 (`~standard`), schema introspection, and JSON Schema export.
 */

import {
  BaseSchema,
  DefaultSchema,
  NullableSchema,
  OptionalSchema,
  PipelineSchema,
  RefineSchema,
  SCHEMA_SYMBOL,
  SuperRefineSchema,
  TransformSchema,
  isSchema,
} from './base.js';
import { escapeRegExp, isError } from './compat.js';
import {
  ArraySchema,
  DiscriminatedUnionSchema,
  IntersectionSchema,
  ObjectSchema,
  RecordSchema,
  TupleSchema,
  UnionSchema,
} from './composites.js';
import { SchemaValidationError } from './errors.js';
import {
  AnySchema,
  BigIntSchema,
  BooleanSchema,
  DateSchema,
  EnumSchema,
  LiteralSchema,
  NumberSchema,
  StringSchema,
  UnknownSchema,
  VoidSchema,
} from './primitives.js';
import {
  STANDARD_SCHEMA_VENDOR,
  isStandardSchema,
  validateStandardSchema,
} from './standard.js';
import {
  CLASS_SCHEMA_SYMBOL,
  ClassValidationError,
  ClassObjectSchema,
  IsDefined,
  IsOptional,
  IsNullable,
  IsString,
  IsNumber,
  IsInt,
  IsBoolean,
  IsDate,
  IsArray,
  IsObject,
  IsEnum,
  IsNotEmpty,
  MinLength,
  MaxLength,
  Length,
  IsEmail,
  IsUrl,
  IsUUID,
  Matches,
  IsIn,
  Min,
  Max,
  IsPositive,
  IsNegative,
  ArrayMinSize,
  ArrayMaxSize,
  ValidateNested,
  Type,
  Transform,
  Trim,
  ToLowerCase,
  ToNumber,
  ToBoolean,
  ToDate,
  Default,
  Expose,
  Exclude,
  isDtoClass,
  plainToInstance,
  instanceToPlain,
  validate,
  validateSync,
  validateOrReject,
  classToSchema,
} from './class-validator.js';

/**
 * Coercion builders (`s.coerce.*`) for HTTP query strings, URL params, and env vars.
 */
const coerce = Object.freeze({
  string() {
    return new StringSchema({ coerce: true });
  },
  number() {
    return new NumberSchema({ coerce: true });
  },
  bigint() {
    return new BigIntSchema({ coerce: true });
  },
  boolean() {
    return new BooleanSchema({ coerce: true });
  },
  date() {
    return new DateSchema({ coerce: true });
  },
});

/**
 * Fluent schema builder namespace (`s.*`).
 */
export const s = Object.freeze({
  string() {
    return new StringSchema();
  },
  number() {
    return new NumberSchema();
  },
  bigint() {
    return new BigIntSchema();
  },
  boolean() {
    return new BooleanSchema();
  },
  date() {
    return new DateSchema();
  },
  /**
   * @template {string | number | boolean | bigint | null | undefined} T
   * @param {T} value
   */
  literal(value) {
    return new LiteralSchema(value);
  },
  /**
   * @template {string | number} T
   * @param {readonly T[]} values
   */
  enum(values) {
    return new EnumSchema(values);
  },
  unknown() {
    return new UnknownSchema();
  },
  any() {
    return new AnySchema();
  },
  void() {
    return new VoidSchema();
  },
  /**
   * @template {import('./composites.js').ObjectShape} Shape
   * @param {Shape} shape
   */
  object(shape) {
    return new ObjectSchema(shape);
  },
  /**
   * @template ItemOut
   * @template ItemIn
   * @param {BaseSchema<ItemOut, ItemIn>} item
   */
  array(item) {
    return new ArraySchema(item);
  },
  /**
   * @param {readonly BaseSchema<any, any>[]} items
   */
  tuple(items) {
    return new TupleSchema(items);
  },
  /**
   * Accepts either `s.record(valueSchema)` (string keys) or `s.record(keySchema, valueSchema)`.
   * @param {BaseSchema<any, any>} keyOrValueSchema
   * @param {BaseSchema<any, any>} [valueSchema]
   */
  record(keyOrValueSchema, valueSchema) {
    if (valueSchema === undefined) {
      return new RecordSchema(new StringSchema(), keyOrValueSchema);
    }
    return new RecordSchema(keyOrValueSchema, valueSchema);
  },
  /**
   * @param {readonly BaseSchema<any, any>[]} options
   */
  union(options) {
    return new UnionSchema(options);
  },
  /**
   * @param {string} discriminator
   * @param {readonly ObjectSchema<any>[]} options
   */
  discriminatedUnion(discriminator, options) {
    return new DiscriminatedUnionSchema(discriminator, options);
  },
  /**
   * @template LeftOut
   * @template RightOut
   * @template LeftIn
   * @template RightIn
   * @param {BaseSchema<LeftOut, LeftIn>} left
   * @param {BaseSchema<RightOut, RightIn>} right
   */
  intersection(left, right) {
    return new IntersectionSchema(left, right);
  },
  coerce,
});

export {
  SCHEMA_SYMBOL,
  STANDARD_SCHEMA_VENDOR,
  SchemaValidationError,
  BaseSchema,
  StringSchema,
  NumberSchema,
  BigIntSchema,
  BooleanSchema,
  DateSchema,
  LiteralSchema,
  EnumSchema,
  UnknownSchema,
  AnySchema,
  VoidSchema,
  ObjectSchema,
  ArraySchema,
  TupleSchema,
  RecordSchema,
  UnionSchema,
  DiscriminatedUnionSchema,
  IntersectionSchema,
  OptionalSchema,
  NullableSchema,
  DefaultSchema,
  TransformSchema,
  RefineSchema,
  SuperRefineSchema,
  PipelineSchema,
  isSchema,
  isStandardSchema,
  validateStandardSchema,
  escapeRegExp,
  isError,
  CLASS_SCHEMA_SYMBOL,
  ClassValidationError,
  ClassObjectSchema,
  IsDefined,
  IsOptional,
  IsNullable,
  IsString,
  IsNumber,
  IsInt,
  IsBoolean,
  IsDate,
  IsArray,
  IsObject,
  IsEnum,
  IsNotEmpty,
  MinLength,
  MaxLength,
  Length,
  IsEmail,
  IsUrl,
  IsUUID,
  Matches,
  IsIn,
  Min,
  Max,
  IsPositive,
  IsNegative,
  ArrayMinSize,
  ArrayMaxSize,
  ValidateNested,
  Type,
  Transform,
  Trim,
  ToLowerCase,
  ToNumber,
  ToBoolean,
  ToDate,
  Default,
  Expose,
  Exclude,
  isDtoClass,
  plainToInstance,
  instanceToPlain,
  validate,
  validateSync,
  validateOrReject,
  classToSchema,
};
