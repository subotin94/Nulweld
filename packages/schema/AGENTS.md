# `@nulweld/schema` (`packages/schema/`) — Agent API Reference

Zero-dependency isomorphic runtime validation, coercion, Standard Schema v1 (`~standard`), schema introspection, and JSON Schema / OpenAPI 3.1 export (Browser + Node 24+).

Import via `@nulweld/schema` (import map / package exports) or relative path `../schema/index.js` inside the monorepo.

## 1. Primitive & Coercion Builders (`s.*`, `s.coerce.*`)

| Builder | Refinements / Transforms | Notes |
|---|---|---|
| `s.string()` | `.min(n)`, `.max(n)`, `.length(n)`, `.nonempty()`, `.email()`, `.uuid()`, `.url()`, `.regex(re)`, `.trim()`, `.toLowerCase()`, `.toUpperCase()`, `.startsWith(p)`, `.endsWith(s)`, `.isoDateTime()` | Chained in exact insertion order (e.g. `.trim().min(3)` trims before checking length). All builders are immutable. |
| `s.number()` | `.int()`, `.min(n)`, `.max(n)`, `.positive()`, `.nonnegative()`, `.negative()`, `.nonpositive()`, `.finite()`, `.multipleOf(step)` | Rejects `NaN`. `.multipleOf()` uses decimal-safe arithmetic. |
| `s.bigint()` | `.min(n)`, `.max(n)`, `.positive()`, `.nonnegative()`, `.negative()`, `.nonpositive()`, `.multipleOf(step)` | Native `bigint` validation. |
| `s.boolean()` | — | Strict boolean validation. |
| `s.date()` | `.min(date)`, `.max(date)` | Validates `Date` instance and rejects `Invalid Date`. |
| `s.literal(v)` | — | Exact literal match (`string \| number \| boolean \| bigint \| null \| undefined`). |
| `s.enum(values)` | `.values` / `.options` | Non-empty readonly array of string/number literals. |
| `s.unknown()`, `s.any()`, `s.void()` | — | `void()` accepts `undefined` only. |
| `s.coerce.string()` | All `StringSchema` checks | Coerces primitives/objects via `String(x)` safely. |
| `s.coerce.number()` | All `NumberSchema` checks | Coerces numeric strings (`"42"`, `" 3.14 "`), booleans, bigints; rejects `""`, whitespace, `null`, `undefined`, arrays, objects. |
| `s.coerce.bigint()` | All `BigIntSchema` checks | Coerces integer numbers, numeric strings, booleans, bigints. |
| `s.coerce.boolean()` | — | HTTP-query-safe: `'true'/'1'/'yes'/'on'/1 -> true`, `'false'/'0'/'no'/'off'/''/0 -> false`; rejects arbitrary strings/null/undefined. |
| `s.coerce.date()` | All `DateSchema` checks | Coerces ISO strings, finite timestamps, or `Date`; rejects blank strings and invalid dates. |

## 2. Composite Builders (`composites.js`)

| Builder | Helpers | Behavior |
|---|---|---|
| `s.object(shape)` | `.strict()`, `.strip()` (default), `.passthrough()`, `.partial(keys?)`, `.required(keys?)`, `.pick(keys)`, `.omit(keys)`, `.extend(shape)`, `.merge(other)`, `.keyof()` | Default `strip()` drops unknown keys. **Security invariant:** rejects own `__proto__`, `constructor`, and `prototype` keys with `code: 'forbidden_key'` across ALL modes (`strip`, `strict`, `passthrough`). `pick`/`omit`/`partial`/`required` accept both key arrays (`['a', 'b']`) and `{ a: true }` masks. |
| `s.array(item)` | `.min(n)`, `.max(n)`, `.length(n)`, `.nonempty()` | Accumulates all element errors with numeric index paths (`['items', 2, 'qty']`). |
| `s.tuple([...])` | `.rest(schema)` | Positional validation; fixed length unless `.rest()` is attached. |
| `s.record(val)` / `s.record(key, val)` | — | Validates keys and values; rejects `__proto__`/`constructor`/`prototype`. |
| `s.union([...])` | — | Returns first matching branch or `invalid_union`. |
| `s.discriminatedUnion(key, [...])` | — | O(1) discriminator lookup (`s.literal` or `s.enum`); crisp field-level errors on matched variant. |
| `s.intersection(left, right)` | — | Validates both schemas and recursively merges plain object/array outputs. |

## 3. Modifiers, Parsing & Errors (`base.js`, `errors.js`)

- **Modifiers (all immutable):** `.optional()`, `.nullable()`, `.nullish()`, `.default(valOrFn)`, `.transform(fn)`, `.refine(pred, msgOrOpts)`, `.superRefine(fn)`, `.pipe(schema)`, `.describe(text)`, `.meta(obj)`, `.example(val)`.
- **`schema.parse(input)`:** Returns validated output or throws `SchemaValidationError` (`.issues: readonly { path, code, message }[]`, `.flatten()`, `.toJSON()`).
- **`schema.safeParse(input)`:** Returns `{ ok: true, data }` or `{ ok: false, issues }` (with non-enumerable lazy `.error` getter).
- **TypeScript inference:** `Infer<typeof MySchema>` (alias `InferOutput`) and `InferInput<typeof MySchema>`.

## 4. Standard Schema v1 (`standard.js`)

- Every schema exposes `'~standard': { version: 1, vendor: '@nulweld/schema', validate(value) }`.
- `isStandardSchema(x)`: Type guard for any Standard Schema v1 validator (`@nulweld/schema`, Zod, Valibot, ArkType, etc.).
- `validateStandardSchema(schema, input)`: Normalizes sync or async Standard Schema v1 results into `{ ok: true, data } | { ok: false, issues }` (including `{ key }` path segment normalization).

## 5. Introspection & JSON Schema (`introspect.js`)

- `schema.describeSchema()`: Emits a JSON-serializable `SchemaDescriptor` tree (`kind`, `optional`, `nullable`, `coerce`, `hasDefault`, `default`, `constraints`, `fields`, `required`, `description`, `example`, `meta`, etc.) consumed by `@nulweld/devtools` and `@nulweld/admin`.
- `schema.toJsonSchema({ includeSchema? })`: Emits a JSON Schema 2020-12 / OpenAPI 3.1 compatible object (`type`, `properties`, `required`, `additionalProperties`, `prefixItems`, `anyOf`, `oneOf` + `discriminator`, `allOf`, `format`, `pattern`, `examples`, nullable `type: [T, 'null']` / `anyOf`).

## 6. Class-Validator & Class-Transformer DTO Decorators (`class-validator.js`)

Zero-dependency, zero-`reflect-metadata` DTO validation and transformation using `Symbol.for('nulweld.schema.class')` (`CLASS_SCHEMA_SYMBOL`), supporting full class inheritance without mutating parent metadata.

- **Type & Presence:** `@IsDefined()`, `@IsOptional()`, `@IsNullable()`, `@IsString()`, `@IsNumber(opts?)`, `@IsInt()`, `@IsBoolean()`, `@IsDate()`, `@IsArray()`, `@IsObject()`, `@IsEnum(enumOrValues)`
- **String:** `@IsNotEmpty()`, `@MinLength(n)`, `@MaxLength(n)`, `@Length(min, max?)`, `@IsEmail()`, `@IsUrl(opts?)` (`http:`/`https:` safe default), `@IsUUID(version?)`, `@Matches(regex)`, `@IsIn(values)`
- **Number:** `@Min(n)`, `@Max(n)`, `@IsPositive()`, `@IsNegative()`
- **Array & Nested:** `@ArrayMinSize(n)`, `@ArrayMaxSize(n)`, `@ValidateNested({ each?: boolean })`, `@Type(() => NestedDtoClass)`
- **Transform & Serialization:** `@Transform(({ value, obj, key }) => ...)`, `@Trim()`, `@ToLowerCase()`, `@ToNumber()`, `@ToBoolean()`, `@ToDate()`, `@Default(valOrFn)` (deep-clones non-primitive static defaults), `@Expose(opts?)`, `@Exclude(opts?)`
- **Runtime API:**
  - `isDtoClass(target) => boolean`
  - `plainToInstance(DtoClass, plain, { whitelist?, forbidNonWhitelisted?, groups? }?)` — prototype-pollution safe (`__proto__`/`constructor`/`prototype` stripped/rejected), applies `@Default`, `@Type`, `@Transform`, returns genuine `instanceof DtoClass`.
  - `instanceToPlain(instance, { excludeExtraneousValues?, groups? }?)` — respects `@Exclude()` / `@Expose()`.
  - `validate(instance, opts?)` / `validateSync(instance, opts?)` -> `ClassValidationError[]` (`{ property, value, constraints, children }`).
  - `validateOrReject(instance, opts?)` -> throws `SchemaValidationError` with path-accurate issues.
  - `classToSchema(DtoClass, opts?)` -> compiles any decorated DTO class into a real `ClassObjectSchema extends ObjectSchema` (`~standard`, `.toJsonSchema()`, `.describeSchema()`, `.strict()`/`.strip()`/`.passthrough()`).
