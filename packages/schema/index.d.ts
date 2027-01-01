// Type declarations for @nulweld/schema (zero-dependency isomorphic validation & introspection)

// ---------------------------------------------------------------------------
// Utility & Inference Types
// ---------------------------------------------------------------------------

type Simplify<T> = { [K in keyof T]: T[K] } & {};

type OptionalKeys<T> = {
  [K in keyof T]: undefined extends T[K] ? K : never;
}[keyof T];

type RequiredKeys<T> = Exclude<keyof T, OptionalKeys<T>>;

type AddQuestionMarks<T> = Simplify<
  { [K in RequiredKeys<T>]: T[K] } & { [K in OptionalKeys<T>]?: T[K] }
>;

export type PathSegment = string | number;

export interface SchemaIssue {
  readonly path: readonly PathSegment[];
  readonly code: string;
  readonly message: string;
}

export type SafeParseSuccess<Output> = {
  readonly ok: true;
  readonly data: Output;
};

export type SafeParseFailure = {
  readonly ok: false;
  readonly issues: readonly SchemaIssue[];
  readonly error: SchemaValidationError;
};

export type SafeParseResult<Output> = SafeParseSuccess<Output> | SafeParseFailure;

export interface RefinementContext {
  readonly path: readonly PathSegment[];
  addIssue(issue: {
    path?: readonly PathSegment[];
    code?: string;
    message: string;
  }): void;
}

export type RefineMessageOption<Output> =
  | string
  | {
      message?: string;
      path?: readonly PathSegment[];
      code?: string;
    }
  | ((
      value: Output,
    ) =>
      | string
      | {
          message?: string;
          path?: readonly PathSegment[];
          code?: string;
        });

// ---------------------------------------------------------------------------
// Standard Schema v1 (`~standard`) Types
// ---------------------------------------------------------------------------

export interface StandardSchemaV1PathSegment {
  readonly key: PropertyKey;
}

export interface StandardSchemaV1Issue {
  readonly message: string;
  readonly path?: readonly (PropertyKey | StandardSchemaV1PathSegment)[];
  readonly code?: string;
}

export type StandardSchemaV1Result<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: readonly StandardSchemaV1Issue[] };

export interface StandardSchemaV1Types<Input = unknown, Output = Input> {
  readonly input: Input;
  readonly output: Output;
}

export interface StandardSchemaV1Props<Input = unknown, Output = Input> {
  readonly version: 1;
  readonly vendor: string;
  readonly validate: (
    value: unknown,
  ) => StandardSchemaV1Result<Output> | Promise<StandardSchemaV1Result<Output>>;
  readonly types?: StandardSchemaV1Types<Input, Output>;
}

export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': StandardSchemaV1Props<Input, Output>;
}

export type Infer<T> = T extends { readonly _output: infer Out }
  ? Out
  : T extends StandardSchemaV1<any, infer Out>
    ? Out
    : never;

export type InferOutput<T> = Infer<T>;

export type InferInput<T> = T extends { readonly _input: infer In }
  ? In
  : T extends StandardSchemaV1<infer In, any>
    ? In
    : never;

// ---------------------------------------------------------------------------
// Introspection & JSON Schema Types
// ---------------------------------------------------------------------------

export type SchemaKind =
  | 'string'
  | 'number'
  | 'bigint'
  | 'boolean'
  | 'date'
  | 'literal'
  | 'enum'
  | 'unknown'
  | 'any'
  | 'void'
  | 'object'
  | 'array'
  | 'tuple'
  | 'record'
  | 'union'
  | 'discriminatedUnion'
  | 'intersection';

export interface SchemaDescriptor {
  kind: SchemaKind | string;
  optional: boolean;
  nullable: boolean;
  coerce?: boolean;
  hasDefault?: boolean;
  default?: unknown;
  hasTransform?: boolean;
  hasRefinements?: boolean;
  description?: string;
  example?: unknown;
  meta?: Record<string, unknown>;
  constraints?: Record<string, unknown>;
  value?: unknown;
  values?: readonly (string | number)[];
  unknownKeys?: UnknownKeysMode;
  required?: readonly string[];
  fields?: Record<string, SchemaDescriptor>;
  item?: SchemaDescriptor;
  items?: readonly SchemaDescriptor[];
  rest?: SchemaDescriptor;
  key?: SchemaDescriptor;
  discriminator?: string;
  options?: readonly SchemaDescriptor[];
  left?: SchemaDescriptor;
  right?: SchemaDescriptor;
  ref?: string;
  circular?: boolean;
}

export interface JsonSchemaOptions {
  includeSchema?: boolean;
}

export interface JsonSchema {
  $schema?: string;
  $ref?: string;
  $defs?: Record<string, JsonSchema>;
  type?: string | readonly string[];
  const?: unknown;
  enum?: readonly unknown[];
  format?: string;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalProperties?: boolean | JsonSchema;
  propertyNames?: JsonSchema;
  items?: boolean | JsonSchema;
  prefixItems?: readonly JsonSchema[];
  minItems?: number;
  maxItems?: number;
  anyOf?: readonly JsonSchema[];
  oneOf?: readonly JsonSchema[];
  allOf?: readonly JsonSchema[];
  discriminator?: { propertyName: string };
  description?: string;
  default?: unknown;
  examples?: readonly unknown[];
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Error Class
// ---------------------------------------------------------------------------

export class SchemaValidationError extends Error {
  readonly name: 'SchemaValidationError';
  readonly code: 'SCHEMA_VALIDATION_ERROR';
  readonly issues: readonly SchemaIssue[];

  constructor(issues: readonly SchemaIssue[], message?: string);

  flatten(): {
    formErrors: string[];
    fieldErrors: Record<string, string[]>;
  };

  toJSON(): {
    name: string;
    code: string;
    message: string;
    issues: readonly SchemaIssue[];
  };
}

// ---------------------------------------------------------------------------
// Base Schema & Wrapper Schemas
// ---------------------------------------------------------------------------

export const SCHEMA_SYMBOL: unique symbol;
export const STANDARD_SCHEMA_VENDOR: '@nulweld/schema';

export abstract class BaseSchema<Output = unknown, Input = Output>
  implements StandardSchemaV1<Input, Output>
{
  readonly [SCHEMA_SYMBOL]: true;
  readonly _output: Output;
  readonly _input: Input;
  readonly kind: string;
  readonly '~standard': StandardSchemaV1Props<Input, Output>;

  parse(input: unknown): Output;
  safeParse(input: unknown): SafeParseResult<Output>;

  isOptional(): boolean;
  isNullable(): boolean;

  optional(): OptionalSchema<Output, Input>;
  nullable(): NullableSchema<Output, Input>;
  nullish(): OptionalSchema<Output | null, Input | null>;
  default(
    valueOrFactory: Exclude<Output, undefined> | (() => Exclude<Output, undefined>),
  ): DefaultSchema<Exclude<Output, undefined>, Input>;

  transform<NewOutput>(
    fn: (value: Output, ctx: RefinementContext) => NewOutput,
  ): TransformSchema<NewOutput, Input>;

  refine(
    predicate: (value: Output) => unknown,
    messageOrOptions?: RefineMessageOption<Output>,
  ): RefineSchema<Output, Input>;

  superRefine(
    fn: (value: Output, ctx: RefinementContext) => void,
  ): SuperRefineSchema<Output, Input>;

  pipe<NextOutput>(
    target: BaseSchema<NextOutput, any>,
  ): PipelineSchema<NextOutput, Input>;

  describe(text: string): this;
  meta(obj: Record<string, unknown>): this;
  example(value: unknown): this;

  describeSchema(): SchemaDescriptor;
  toJsonSchema(options?: JsonSchemaOptions): JsonSchema;
}

export class OptionalSchema<InnerOutput, InnerInput = InnerOutput> extends BaseSchema<
  InnerOutput | undefined,
  InnerInput | undefined
> {
  readonly inner: BaseSchema<InnerOutput, InnerInput>;
  constructor(inner: BaseSchema<InnerOutput, InnerInput>);
  unwrap(): BaseSchema<InnerOutput, InnerInput>;
}

export class NullableSchema<InnerOutput, InnerInput = InnerOutput> extends BaseSchema<
  InnerOutput | null,
  InnerInput | null
> {
  readonly inner: BaseSchema<InnerOutput, InnerInput>;
  constructor(inner: BaseSchema<InnerOutput, InnerInput>);
  unwrap(): BaseSchema<InnerOutput, InnerInput>;
}

export class DefaultSchema<InnerOutput, InnerInput = InnerOutput> extends BaseSchema<
  InnerOutput,
  InnerInput | undefined
> {
  readonly inner: BaseSchema<InnerOutput, InnerInput>;
  readonly defaultValue: InnerOutput | (() => InnerOutput);
  constructor(
    inner: BaseSchema<InnerOutput, InnerInput>,
    defaultValue: InnerOutput | (() => InnerOutput),
  );
  unwrap(): BaseSchema<InnerOutput, InnerInput>;
}

export class TransformSchema<Output, Input> extends BaseSchema<Output, Input> {
  readonly inner: BaseSchema<any, Input>;
}

export class RefineSchema<Output, Input = Output> extends BaseSchema<Output, Input> {
  readonly inner: BaseSchema<Output, Input>;
}

export class SuperRefineSchema<Output, Input = Output> extends BaseSchema<Output, Input> {
  readonly inner: BaseSchema<Output, Input>;
}

export class PipelineSchema<Output, Input> extends BaseSchema<Output, Input> {
  readonly inSchema: BaseSchema<any, Input>;
  readonly outSchema: BaseSchema<Output, any>;
}

// ---------------------------------------------------------------------------
// Primitive Schemas
// ---------------------------------------------------------------------------

export interface StringUrlOptions {
  protocols?: readonly string[];
  require_tld?: boolean;
  require_protocol?: boolean;
  message?: string;
}

export class StringSchema<Input = string> extends BaseSchema<string, Input> {
  min(n: number, message?: string): StringSchema<Input>;
  max(n: number, message?: string): StringSchema<Input>;
  length(n: number, message?: string): StringSchema<Input>;
  nonempty(message?: string): StringSchema<Input>;
  email(message?: string): StringSchema<Input>;
  uuid(message?: string): StringSchema<Input>;
  url(messageOrOptions?: string | StringUrlOptions, message?: string): StringSchema<Input>;
  regex(re: RegExp, message?: string): StringSchema<Input>;
  trim(): StringSchema<Input>;
  toLowerCase(): StringSchema<Input>;
  toUpperCase(): StringSchema<Input>;
  startsWith(prefix: string, message?: string): StringSchema<Input>;
  endsWith(suffix: string, message?: string): StringSchema<Input>;
  isoDateTime(message?: string): StringSchema<Input>;
}

export class NumberSchema<Input = number> extends BaseSchema<number, Input> {
  int(message?: string): NumberSchema<Input>;
  min(n: number, message?: string): NumberSchema<Input>;
  max(n: number, message?: string): NumberSchema<Input>;
  positive(message?: string): NumberSchema<Input>;
  nonnegative(message?: string): NumberSchema<Input>;
  negative(message?: string): NumberSchema<Input>;
  nonpositive(message?: string): NumberSchema<Input>;
  finite(message?: string): NumberSchema<Input>;
  allowInfinity(): NumberSchema<Input>;
  multipleOf(step: number, message?: string): NumberSchema<Input>;
}

export class BigIntSchema<Input = bigint> extends BaseSchema<bigint, Input> {
  min(n: bigint, message?: string): BigIntSchema<Input>;
  max(n: bigint, message?: string): BigIntSchema<Input>;
  positive(message?: string): BigIntSchema<Input>;
  nonnegative(message?: string): BigIntSchema<Input>;
  negative(message?: string): BigIntSchema<Input>;
  nonpositive(message?: string): BigIntSchema<Input>;
  multipleOf(step: bigint, message?: string): BigIntSchema<Input>;
}

export class BooleanSchema<Input = boolean> extends BaseSchema<boolean, Input> {}

export class DateSchema<Input = Date> extends BaseSchema<Date, Input> {
  min(date: Date | string | number, message?: string): DateSchema<Input>;
  max(date: Date | string | number, message?: string): DateSchema<Input>;
}

export type LiteralValue = string | number | boolean | bigint | null | undefined;

export class LiteralSchema<T extends LiteralValue> extends BaseSchema<T, T> {
  readonly value: T;
  constructor(value: T);
}

export class EnumSchema<T extends string | number> extends BaseSchema<T, T> {
  readonly values: readonly T[];
  readonly options: readonly T[];
  constructor(values: readonly T[]);
}

export class UnknownSchema extends BaseSchema<unknown, unknown> {}
export class AnySchema extends BaseSchema<any, any> {}
export class VoidSchema extends BaseSchema<void, void> {}

// ---------------------------------------------------------------------------
// Composite Schemas
// ---------------------------------------------------------------------------

export type UnknownKeysMode = 'strip' | 'strict' | 'passthrough';

export type ObjectShape = Record<string, BaseSchema<any, any>>;

export type ObjectOutput<Shape extends ObjectShape> = AddQuestionMarks<{
  [K in keyof Shape]: Infer<Shape[K]>;
}>;

export type ObjectInput<Shape extends ObjectShape> = AddQuestionMarks<{
  [K in keyof Shape]: InferInput<Shape[K]>;
}>;

type UnwrapOptionalSchema<S extends BaseSchema<any, any>> = S extends OptionalSchema<
  infer Out,
  infer In
>
  ? BaseSchema<Exclude<Out, undefined>, Exclude<In, undefined>>
  : S extends NullableSchema<infer Out, infer In>
    ? NullableSchema<Exclude<Out, undefined>, Exclude<In, undefined>>
    : S;

type KeysFromMask<Shape extends ObjectShape, Mask extends Partial<Record<keyof Shape, boolean>>> =
  Extract<keyof Shape, { [K in keyof Mask]: Mask[K] extends true ? K : never }[keyof Mask]>;

export class ObjectSchema<Shape extends ObjectShape = ObjectShape> extends BaseSchema<
  ObjectOutput<Shape>,
  ObjectInput<Shape>
> {
  readonly shape: Readonly<Shape>;
  constructor(shape: Shape);

  strict(): ObjectSchema<Shape>;
  strip(): ObjectSchema<Shape>;
  passthrough(): ObjectSchema<Shape>;

  partial(): ObjectSchema<{
    [K in keyof Shape]: OptionalSchema<Infer<Shape[K]>, InferInput<Shape[K]>>;
  }>;
  partial<K extends keyof Shape>(
    keys: readonly K[],
  ): ObjectSchema<{
    [P in keyof Shape]: P extends K
      ? OptionalSchema<Infer<Shape[P]>, InferInput<Shape[P]>>
      : Shape[P];
  }>;
  partial<Mask extends Partial<Record<keyof Shape, true>>>(
    mask: Mask,
  ): ObjectSchema<{
    [P in keyof Shape]: P extends KeysFromMask<Shape, Mask>
      ? OptionalSchema<Infer<Shape[P]>, InferInput<Shape[P]>>
      : Shape[P];
  }>;

  required(): ObjectSchema<{
    [K in keyof Shape]: UnwrapOptionalSchema<Shape[K]>;
  }>;
  required<K extends keyof Shape>(
    keys: readonly K[],
  ): ObjectSchema<{
    [P in keyof Shape]: P extends K ? UnwrapOptionalSchema<Shape[P]> : Shape[P];
  }>;
  required<Mask extends Partial<Record<keyof Shape, true>>>(
    mask: Mask,
  ): ObjectSchema<{
    [P in keyof Shape]: P extends KeysFromMask<Shape, Mask>
      ? UnwrapOptionalSchema<Shape[P]>
      : Shape[P];
  }>;

  pick<K extends keyof Shape>(keys: readonly K[]): ObjectSchema<Pick<Shape, K>>;
  pick<Mask extends Partial<Record<keyof Shape, true>>>(
    mask: Mask,
  ): ObjectSchema<Pick<Shape, KeysFromMask<Shape, Mask>>>;

  omit<K extends keyof Shape>(keys: readonly K[]): ObjectSchema<Omit<Shape, K>>;
  omit<Mask extends Partial<Record<keyof Shape, true>>>(
    mask: Mask,
  ): ObjectSchema<Omit<Shape, KeysFromMask<Shape, Mask>>>;

  extend<Extra extends ObjectShape>(
    extraShape: Extra,
  ): ObjectSchema<Simplify<Omit<Shape, keyof Extra> & Extra>>;

  merge<Other extends ObjectShape>(
    other: ObjectSchema<Other>,
  ): ObjectSchema<Simplify<Omit<Shape, keyof Other> & Other>>;

  keyof(): EnumSchema<Extract<keyof Shape, string>>;
}

export class ArraySchema<ItemOutput, ItemInput = ItemOutput> extends BaseSchema<
  ItemOutput[],
  ItemInput[]
> {
  readonly item: BaseSchema<ItemOutput, ItemInput>;
  readonly element: BaseSchema<ItemOutput, ItemInput>;
  constructor(item: BaseSchema<ItemOutput, ItemInput>);

  min(n: number, message?: string): ArraySchema<ItemOutput, ItemInput>;
  max(n: number, message?: string): ArraySchema<ItemOutput, ItemInput>;
  length(n: number, message?: string): ArraySchema<ItemOutput, ItemInput>;
  nonempty(message?: string): ArraySchema<ItemOutput, ItemInput>;
}

type TupleOutput<Items extends readonly BaseSchema<any, any>[]> = {
  -readonly [K in keyof Items]: Items[K] extends BaseSchema<any, any> ? Infer<Items[K]> : never;
};

type TupleInput<Items extends readonly BaseSchema<any, any>[]> = {
  -readonly [K in keyof Items]: Items[K] extends BaseSchema<any, any>
    ? InferInput<Items[K]>
    : never;
};

export class TupleSchema<
  Items extends readonly BaseSchema<any, any>[],
  Rest extends BaseSchema<any, any> | null = null,
> extends BaseSchema<
  Rest extends BaseSchema<any, any>
    ? [...TupleOutput<Items>, ...Infer<Rest>[]]
    : TupleOutput<Items>,
  Rest extends BaseSchema<any, any>
    ? [...TupleInput<Items>, ...InferInput<Rest>[]]
    : TupleInput<Items>
> {
  readonly items: Items;
  constructor(items: Items);
  rest<NextRest extends BaseSchema<any, any>>(
    restSchema: NextRest,
  ): TupleSchema<Items, NextRest>;
}

export class RecordSchema<
  K extends string = string,
  V = unknown,
  VIn = V,
> extends BaseSchema<Record<K, V>, Record<string, VIn>> {
  readonly keySchema: BaseSchema<K, any>;
  readonly valueSchema: BaseSchema<V, VIn>;
  constructor(keySchema: BaseSchema<K, any>, valueSchema: BaseSchema<V, VIn>);
}

export class UnionSchema<
  Options extends readonly [BaseSchema<any, any>, ...BaseSchema<any, any>[]],
> extends BaseSchema<Infer<Options[number]>, InferInput<Options[number]>> {
  readonly options: Options;
  constructor(options: Options);
}

export class DiscriminatedUnionSchema<
  Discriminator extends string,
  Options extends readonly [ObjectSchema<any>, ...ObjectSchema<any>[]],
> extends BaseSchema<Infer<Options[number]>, InferInput<Options[number]>> {
  readonly discriminator: Discriminator;
  readonly options: Options;
  constructor(discriminator: Discriminator, options: Options);
}

export class IntersectionSchema<
  Left extends BaseSchema<any, any>,
  Right extends BaseSchema<any, any>,
> extends BaseSchema<
  Simplify<Infer<Left> & Infer<Right>>,
  Simplify<InferInput<Left> & InferInput<Right>>
> {
  readonly left: Left;
  readonly right: Right;
  constructor(left: Left, right: Right);
}

// ---------------------------------------------------------------------------
// Builder Namespace (`s`)
// ---------------------------------------------------------------------------

export interface SchemaCoerceNamespace {
  string(): StringSchema<unknown>;
  number(): NumberSchema<unknown>;
  bigint(): BigIntSchema<unknown>;
  boolean(): BooleanSchema<unknown>;
  date(): DateSchema<unknown>;
}

export interface SchemaBuilderNamespace {
  string(): StringSchema<string>;
  number(): NumberSchema<number>;
  bigint(): BigIntSchema<bigint>;
  boolean(): BooleanSchema<boolean>;
  date(): DateSchema<Date>;
  literal<const T extends LiteralValue>(value: T): LiteralSchema<T>;
  enum<const T extends readonly [string | number, ...(string | number)[]]>(
    values: T,
  ): EnumSchema<T[number]>;
  enum<T extends string | number>(values: readonly T[]): EnumSchema<T>;
  unknown(): UnknownSchema;
  any(): AnySchema;
  void(): VoidSchema;
  object<Shape extends ObjectShape>(shape: Shape): ObjectSchema<Shape>;
  array<ItemOut, ItemIn>(
    item: BaseSchema<ItemOut, ItemIn>,
  ): ArraySchema<ItemOut, ItemIn>;
  tuple<
    const Items extends
      | readonly [BaseSchema<any, any>, ...BaseSchema<any, any>[]]
      | readonly [],
  >(
    items: Items,
  ): TupleSchema<Items>;
  record<VOut, VIn>(valueSchema: BaseSchema<VOut, VIn>): RecordSchema<string, VOut, VIn>;
  record<K extends string, VOut, VIn>(
    keySchema: BaseSchema<K, any>,
    valueSchema: BaseSchema<VOut, VIn>,
  ): RecordSchema<K, VOut, VIn>;
  union<
    const Options extends readonly [BaseSchema<any, any>, ...BaseSchema<any, any>[]],
  >(
    options: Options,
  ): UnionSchema<Options>;
  discriminatedUnion<
    Discriminator extends string,
    const Options extends readonly [ObjectSchema<any>, ...ObjectSchema<any>[]],
  >(
    discriminator: Discriminator,
    options: Options,
  ): DiscriminatedUnionSchema<Discriminator, Options>;
  intersection<Left extends BaseSchema<any, any>, Right extends BaseSchema<any, any>>(
    left: Left,
    right: Right,
  ): IntersectionSchema<Left, Right>;
  readonly coerce: SchemaCoerceNamespace;
}

export const s: SchemaBuilderNamespace;

// ---------------------------------------------------------------------------
// Helpers & Standard Schema Interop
// ---------------------------------------------------------------------------

export function isSchema(value: unknown): value is BaseSchema<any, any>;

export function isStandardSchema(value: unknown): value is StandardSchemaV1<unknown, unknown>;

export function validateStandardSchema<S extends StandardSchemaV1<any, any>>(
  schema: S,
  input: unknown,
): SafeParseResult<Infer<S>> | Promise<SafeParseResult<Infer<S>>>;

export function escapeRegExp(value: string): string;
export function isError(value: unknown): value is Error;

// ---------------------------------------------------------------------------
// Class-Validator & Class-Transformer Style DTO Decorators
// ---------------------------------------------------------------------------

export const CLASS_SCHEMA_SYMBOL: unique symbol;

export interface ValidationDecoratorOptions {
  message?: string | ((args: { property: string; value: unknown; constraints?: unknown[] }) => string);
  each?: boolean;
  groups?: readonly string[];
  always?: boolean;
}

export interface IsNumberOptions extends ValidationDecoratorOptions {
  allowNaN?: boolean;
  allowInfinity?: boolean;
  maxDecimalPlaces?: number;
}

export interface IsUrlOptions extends ValidationDecoratorOptions {
  protocols?: readonly string[];
  require_tld?: boolean;
  require_protocol?: boolean;
}

export interface TransformFnParams<T = any> {
  value: T;
  obj: Record<string, any>;
  key: string;
}

export interface TransformDecoratorOptions {
  groups?: readonly string[];
  toPlainOnly?: boolean;
  toClassOnly?: boolean;
}

export interface ExposeDecoratorOptions {
  name?: string;
  groups?: readonly string[];
}

export interface ExcludeDecoratorOptions {
  toPlainOnly?: boolean;
  toClassOnly?: boolean;
  groups?: readonly string[];
}

export interface PlainToInstanceOptions {
  whitelist?: boolean;
  forbidNonWhitelisted?: boolean;
  groups?: readonly string[];
}

export interface InstanceToPlainOptions {
  excludeExtraneousValues?: boolean;
  groups?: readonly string[];
}

export interface ClassValidateOptions {
  groups?: readonly string[];
  skipMissingProperties?: boolean;
  whitelist?: boolean;
  forbidNonWhitelisted?: boolean;
  stopAtFirstError?: boolean;
}

export interface ClassToSchemaOptions {
  unknownKeys?: UnknownKeysMode;
  groups?: readonly string[];
}

export class ClassValidationError {
  target?: object;
  property: string;
  value?: unknown;
  constraints: Record<string, string>;
  children: ClassValidationError[];
  constructor(init: {
    target?: object;
    property: string;
    value?: unknown;
    constraints?: Record<string, string>;
    children?: ClassValidationError[];
  });
}

export class ClassObjectSchema<T = Record<string, any>> extends ObjectSchema<any> {
  readonly _output: T;
  readonly _input: Record<string, unknown>;
  readonly '~standard': StandardSchemaV1Props<Record<string, unknown>, T>;
  readonly dtoClass: new (...args: any[]) => T;
  readonly shape: Readonly<ObjectShape>;
  constructor(dtoClass: new (...args: any[]) => T, shape: ObjectShape, opts?: Record<string, unknown>);
  parse(input: unknown): T;
  safeParse(input: unknown): SafeParseResult<T>;
  optional(): OptionalSchema<T, Record<string, unknown>>;
  nullable(): NullableSchema<T, Record<string, unknown>>;
  nullish(): OptionalSchema<T | null, Record<string, unknown> | null>;
  default(
    valueOrFactory: Exclude<T, undefined> | (() => Exclude<T, undefined>),
  ): DefaultSchema<Exclude<T, undefined>, Record<string, unknown>>;
  transform<NewOutput>(
    fn: (value: T, ctx: RefinementContext) => NewOutput,
  ): TransformSchema<NewOutput, Record<string, unknown>>;
  refine(
    predicate: (value: T) => unknown,
    messageOrOptions?: RefineMessageOption<T>,
  ): RefineSchema<T, Record<string, unknown>>;
  superRefine(
    fn: (value: T, ctx: RefinementContext) => void,
  ): SuperRefineSchema<T, Record<string, unknown>>;
  pipe<NextOutput>(
    target: BaseSchema<NextOutput, any>,
  ): PipelineSchema<NextOutput, Record<string, unknown>>;
  strict(): ClassObjectSchema<T>;
  strip(): ClassObjectSchema<T>;
  passthrough(): ClassObjectSchema<T>;
  partial(keysOrMask?: readonly string[] | Record<string, boolean>): ClassObjectSchema<Partial<T>>;
  required(keysOrMask?: readonly string[] | Record<string, boolean>): ClassObjectSchema<Required<T>>;
  pick(keysOrMask: readonly string[] | Record<string, boolean>): ClassObjectSchema<Partial<T>>;
  omit(keysOrMask: readonly string[] | Record<string, boolean>): ClassObjectSchema<Partial<T>>;
  extend<Extra extends ObjectShape>(extraShape: Extra): ClassObjectSchema<T & ObjectOutput<Extra>>;
  merge<Other extends ObjectShape>(other: ObjectSchema<Other>): ClassObjectSchema<T & ObjectOutput<Other>>;
  keyof(): EnumSchema<string>;
}

// Type & Presence Decorators
export function IsDefined(options?: ValidationDecoratorOptions): PropertyDecorator;
export function IsDefined(target: object, propertyKey: string | symbol): void;

export function IsOptional(options?: ValidationDecoratorOptions): PropertyDecorator;
export function IsOptional(target: object, propertyKey: string | symbol): void;

export function IsNullable(options?: ValidationDecoratorOptions): PropertyDecorator;
export function IsNullable(target: object, propertyKey: string | symbol): void;

export function IsString(options?: ValidationDecoratorOptions): PropertyDecorator;
export function IsString(target: object, propertyKey: string | symbol): void;

export function IsNumber(
  options?: IsNumberOptions,
  validationOptions?: ValidationDecoratorOptions,
): PropertyDecorator;
export function IsNumber(target: object, propertyKey: string | symbol): void;

export function IsInt(options?: ValidationDecoratorOptions): PropertyDecorator;
export function IsInt(target: object, propertyKey: string | symbol): void;

export function IsBoolean(options?: ValidationDecoratorOptions): PropertyDecorator;
export function IsBoolean(target: object, propertyKey: string | symbol): void;

export function IsDate(options?: ValidationDecoratorOptions): PropertyDecorator;
export function IsDate(target: object, propertyKey: string | symbol): void;

export function IsArray(options?: ValidationDecoratorOptions): PropertyDecorator;
export function IsArray(target: object, propertyKey: string | symbol): void;

export function IsObject(options?: ValidationDecoratorOptions): PropertyDecorator;
export function IsObject(target: object, propertyKey: string | symbol): void;

export function IsEnum(
  enumOrValues: readonly unknown[] | Record<string, unknown>,
  options?: ValidationDecoratorOptions,
): PropertyDecorator;

// String Decorators
export function IsNotEmpty(options?: ValidationDecoratorOptions): PropertyDecorator;
export function IsNotEmpty(target: object, propertyKey: string | symbol): void;

export function MinLength(min: number, options?: ValidationDecoratorOptions): PropertyDecorator;
export function MaxLength(max: number, options?: ValidationDecoratorOptions): PropertyDecorator;
export function Length(
  min: number,
  maxOrOptions?: number | ValidationDecoratorOptions,
  options?: ValidationDecoratorOptions,
): PropertyDecorator;

export function IsEmail(options?: ValidationDecoratorOptions): PropertyDecorator;
export function IsEmail(target: object, propertyKey: string | symbol): void;

export function IsUrl(
  options?: IsUrlOptions,
  validationOptions?: ValidationDecoratorOptions,
): PropertyDecorator;
export function IsUrl(target: object, propertyKey: string | symbol): void;

export function IsUUID(
  versionOrOptions?:
    | '1'
    | '2'
    | '3'
    | '4'
    | '5'
    | '6'
    | '7'
    | '8'
    | 'all'
    | 1
    | 2
    | 3
    | 4
    | 5
    | 6
    | 7
    | 8
    | ValidationDecoratorOptions,
  options?: ValidationDecoratorOptions,
): PropertyDecorator;
export function IsUUID(target: object, propertyKey: string | symbol): void;

export function Matches(regex: RegExp, options?: ValidationDecoratorOptions): PropertyDecorator;
export function IsIn(
  values: readonly unknown[],
  options?: ValidationDecoratorOptions,
): PropertyDecorator;

// Number Decorators
export function Min(min: number, options?: ValidationDecoratorOptions): PropertyDecorator;
export function Max(max: number, options?: ValidationDecoratorOptions): PropertyDecorator;

export function IsPositive(options?: ValidationDecoratorOptions): PropertyDecorator;
export function IsPositive(target: object, propertyKey: string | symbol): void;

export function IsNegative(options?: ValidationDecoratorOptions): PropertyDecorator;
export function IsNegative(target: object, propertyKey: string | symbol): void;

// Array & Nested Decorators
export function ArrayMinSize(min: number, options?: ValidationDecoratorOptions): PropertyDecorator;
export function ArrayMaxSize(max: number, options?: ValidationDecoratorOptions): PropertyDecorator;

export function ValidateNested(options?: ValidationDecoratorOptions): PropertyDecorator;
export function ValidateNested(target: object, propertyKey: string | symbol): void;

export function Type(typeFn: () => Function): PropertyDecorator;

// Transform & Serialization Decorators
export function Transform(
  fn: (params: TransformFnParams) => unknown,
  options?: TransformDecoratorOptions,
): PropertyDecorator;

export function Trim(options?: TransformDecoratorOptions): PropertyDecorator;
export function Trim(target: object, propertyKey: string | symbol): void;

export function ToLowerCase(options?: TransformDecoratorOptions): PropertyDecorator;
export function ToLowerCase(target: object, propertyKey: string | symbol): void;

export function ToNumber(options?: TransformDecoratorOptions): PropertyDecorator;
export function ToNumber(target: object, propertyKey: string | symbol): void;

export function ToBoolean(options?: TransformDecoratorOptions): PropertyDecorator;
export function ToBoolean(target: object, propertyKey: string | symbol): void;

export function ToDate(options?: TransformDecoratorOptions): PropertyDecorator;
export function ToDate(target: object, propertyKey: string | symbol): void;

export function Default<T>(valueOrFactory: T | (() => T)): PropertyDecorator;

export function Expose(options?: ExposeDecoratorOptions): ClassDecorator & PropertyDecorator;
export function Expose(target: Function): void;
export function Expose(target: object, propertyKey: string | symbol): void;

export function Exclude(options?: ExcludeDecoratorOptions): ClassDecorator & PropertyDecorator;
export function Exclude(target: Function): void;
export function Exclude(target: object, propertyKey: string | symbol): void;

// Runtime DTO Helpers
export function isDtoClass(target: unknown): target is new (...args: any[]) => any;

export function plainToInstance<T>(
  DtoClass: new (...args: any[]) => T,
  plain: Record<string, unknown>,
  options?: PlainToInstanceOptions,
): T;
export function plainToInstance<T>(
  DtoClass: new (...args: any[]) => T,
  plain: readonly Record<string, unknown>[],
  options?: PlainToInstanceOptions,
): T[];

export function instanceToPlain<T = Record<string, unknown>>(
  instance: object,
  options?: InstanceToPlainOptions,
): T;
export function instanceToPlain<T = Record<string, unknown>>(
  instances: readonly object[],
  options?: InstanceToPlainOptions,
): T[];

export function validateSync(
  instance: object,
  options?: ClassValidateOptions,
): ClassValidationError[];

export function validate(
  instance: object,
  options?: ClassValidateOptions,
): Promise<ClassValidationError[]>;

export function validateOrReject(
  instance: object,
  options?: ClassValidateOptions,
): Promise<void>;

/**
 * Compiles a `class-validator` decorated DTO class into a full `@nulweld/schema` ObjectSchema
 * with Standard Schema v1 (`~standard`) and JSON Schema introspection support.
 * @example
 * ```ts
 * class CreateTaskDto {
 *   @Trim() @IsString() @MinLength(2) title!: string;
 * }
 * const CreateTaskSchema = classToSchema(CreateTaskDto);
 * const parsed = CreateTaskSchema.safeParse({ title: 'Ship v1' });
 * ```
 */
export function classToSchema<T>(
  DtoClass: new (...args: any[]) => T,
  options?: ClassToSchemaOptions,
): ClassObjectSchema<T>;
