# `@nulweld/schema`

[Website & Docs](https://nulweld.dev/docs/schema-validation) · [npm (`@nulweld/schema`)](https://www.npmjs.com/package/@nulweld/schema) · [GitHub Repository](https://github.com/subotin94/Nulweld) · [Issues](https://github.com/subotin94/Nulweld/issues)

**Zero-dependency, isomorphic runtime validation, type coercion, Standard Schema v1 (`~standard`), metadata introspection, and JSON Schema 2020-12 / OpenAPI 3.1 export.**

- **0 External Dependencies** (`dependencies: {}`, `devDependencies: {}`, `sideEffects: false`)
- **Isomorphic ESM** — runs identically in modern browsers and Node.js `>=24.0.0` with zero `node:*` imports
- **End-to-End TypeScript Inference** — `Infer<T>` (`InferOutput<T>`) and `InferInput<T>`
- **Standard Schema v1 (`~standard`)** — interoperates cleanly with `@nulweld/server`, `@nulweld/orm`, Zod, Valibot, ArkType, and other Standard Schema tools
- **Prototype-Pollution Safe by Default** — rejects own `__proto__`, `constructor`, and `prototype` keys across every object mode

---

## Installation

```bash
npm install @nulweld/schema
```

Inside the Nulweld workspace (zero-install import map):

```ts
import { s, SchemaValidationError, type Infer } from '@nulweld/schema';
```

---

## Quick Start

```ts
import { s, SchemaValidationError, type Infer } from '@nulweld/schema';

export const CreateOrderSchema = s.object({
  orderNumber: s.string().trim().min(3).max(64),
  customerId: s.string().uuid(),
  currency: s.enum(['EUR', 'USD'] as const).default('EUR'),
  items: s
    .array(
      s.object({
        sku: s.string().trim().nonempty(),
        quantity: s.coerce.number().int().min(1),
        unitPrice: s.coerce.number().nonnegative(),
      }),
    )
    .min(1),
  notes: s.string().max(1000).nullable().optional(),
});

export type CreateOrderInput = Infer<typeof CreateOrderSchema>;

// Throwing parse
const order = CreateOrderSchema.parse(rawPayload);

// Non-throwing safeParse
const result = CreateOrderSchema.safeParse(rawPayload);
if (!result.ok) {
  console.error(result.issues);
  // Lazy SchemaValidationError getter:
  console.error(result.error?.flatten());
}
```

---

## Builders & Coercion Reference

All builders are immutable — chaining returns a new schema instance without mutating the original. String checks and transforms execute in exact insertion order (e.g. `s.string().trim().min(3)` trims whitespace before checking minimum length).

### Primitive Builders (`s.*`)

| Builder | Refinements / Transforms | Notes |
| --- | --- | --- |
| `s.string()` | `.min(n)`, `.max(n)`, `.length(n)`, `.nonempty()`, `.email()`, `.uuid()`, `.url()`, `.regex(re)`, `.trim()`, `.toLowerCase()`, `.toUpperCase()`, `.startsWith(prefix)`, `.endsWith(suffix)`, `.isoDateTime()` | Runs checks & transforms in exact chain order. |
| `s.number()` | `.int()`, `.min(n)`, `.max(n)`, `.positive()`, `.nonnegative()`, `.negative()`, `.nonpositive()`, `.finite()`, `.multipleOf(step)` | Rejects `NaN`; `.multipleOf()` uses decimal-safe arithmetic. |
| `s.bigint()` | `.min(n)`, `.max(n)`, `.positive()`, `.nonnegative()`, `.negative()`, `.nonpositive()`, `.multipleOf(step)` | Native `bigint` validation. |
| `s.boolean()` | — | Strict boolean validation. |
| `s.date()` | `.min(date)`, `.max(date)` | Validates `Date` instance and rejects `Invalid Date`. |
| `s.literal(value)` | — | Exact literal match (`string \| number \| boolean \| bigint \| null \| undefined`). |
| `s.enum(values)` | `.values`, `.options` | Non-empty readonly array of `string \| number` literals. |
| `s.unknown()`, `s.any()`, `s.void()` | — | `s.void()` accepts `undefined` only. |

### Coercion Builders (`s.coerce.*`)

Designed for HTTP query strings, URL parameters, form data, and environment variables (`ConfigModule`):

| Builder | Coercion Rules |
| --- | --- |
| `s.coerce.string()` | Coerces primitives/objects via `String(x)` safely, then runs all `StringSchema` checks. |
| `s.coerce.number()` | Coerces numeric strings (`"42"`, `" 3.14 "`), booleans, and bigints; rejects `""`, whitespace-only strings, `null`, `undefined`, arrays, and objects. |
| `s.coerce.bigint()` | Coerces integer numbers, numeric strings, booleans, and bigints. |
| `s.coerce.boolean()` | HTTP-query-safe: `'true'`, `'1'`, `'yes'`, `'on'`, `1` → `true`; `'false'`, `'0'`, `'no'`, `'off'`, `''`, `0` → `false`; rejects arbitrary strings, `null`, and `undefined`. |
| `s.coerce.date()` | Coerces ISO strings, finite timestamps, or `Date` instances; rejects blank strings and `Invalid Date`. |

### Composite Builders

| Builder | Helpers | Behavior |
| --- | --- | --- |
| `s.object(shape)` | `.strip()` (default), `.strict()`, `.passthrough()`, `.partial(keysOrMask?)`, `.required(keysOrMask?)`, `.pick(keysOrMask)`, `.omit(keysOrMask)`, `.extend(extraShape)`, `.merge(other)`, `.keyof()` | Validates plain objects; `pick`, `omit`, `partial`, and `required` accept both key arrays (`['a', 'b']`) and `{ a: true }` masks. |
| `s.array(item)` | `.min(n)`, `.max(n)`, `.length(n)`, `.nonempty()` | Accumulates all element errors with numeric index paths (e.g. `['items', 2, 'quantity']`). |
| `s.tuple(items)` | `.rest(schema)` | Positional validation; fixed length unless `.rest()` is attached. |
| `s.record(value)` / `s.record(key, value)` | — | Validates keys and values; blocks prototype-pollution keys. |
| `s.union(options)` | — | Returns the first matching branch or reports `invalid_union`. |
| `s.discriminatedUnion(discriminator, options)` | — | O(1) lookup on `s.literal` / `s.enum` discriminator with crisp variant-level field errors. |
| `s.intersection(left, right)` | — | Validates both schemas and recursively merges plain object/array outputs. |

---

## Object Modes & Prototype-Pollution Protection

`s.object(shape)` supports three unknown-key policies:

```ts
const UserSchema = s.object({
  email: s.string().email(),
  name: s.string().min(2),
});

UserSchema.strip();       // Default: drops unknown keys cleanly
UserSchema.strict();      // Rejects any unknown key with a validation issue
UserSchema.passthrough(); // Preserves unknown keys on the output object
```

Derive DTO schemas cleanly without duplication:

```ts
const UpdateUserSchema = UserSchema.partial();
const EmailOnlySchema = UserSchema.pick(['email']);
const PublicUserSchema = UserSchema.omit({ email: true }).extend({
  role: s.enum(['ADMIN', 'VIEWER'] as const),
});
const UserKeySchema = UserSchema.keyof(); // EnumSchema<'email' | 'name'>
```

> **Security Invariant:** Across **all** object modes (`strip`, `strict`, and `passthrough`) as well as `s.record()`, own properties named `__proto__`, `constructor`, or `prototype` are **always rejected** with `code: 'forbidden_key'`.

---

## Modifiers, Parsing & Error Flattening

Every schema extends `BaseSchema` and supports immutable modifiers:

- **Presence & Defaults:** `.optional()`, `.nullable()`, `.nullish()`, `.default(valueOrFactory)`
- **Transforms & Pipelines:** `.transform((value, ctx) => nextValue)`, `.pipe(targetSchema)`
- **Custom Validation:** `.refine(predicate, messageOrOptions?)`, `.superRefine((value, ctx) => { ctx.addIssue(...); })`
- **Metadata:** `.describe(text)`, `.meta(obj)`, `.example(value)`

### `SchemaValidationError` & `.flatten()`

`parse()` throws a `SchemaValidationError` (`code: 'SCHEMA_VALIDATION_ERROR'`). `safeParse()` returns `{ ok: true, data }` or `{ ok: false, issues }` (with a lazy non-enumerable `.error` getter):

```ts
const PasswordSchema = s
  .object({
    password: s.string().min(8),
    confirm: s.string(),
  })
  .refine((v) => v.password === v.confirm, {
    path: ['confirm'],
    message: 'Passwords must match',
  });

const res = PasswordSchema.safeParse({ password: 'short', confirm: 'other' });
if (!res.ok) {
  const flat = res.error!.flatten();
  // {
  //   formErrors: [],
  //   fieldErrors: {
  //     password: ['...'],
  //     confirm: ['Passwords must match']
  //   }
  // }
  console.log(flat);
}
```

---

## Standard Schema v1 (`~standard`) Interop

Every `@nulweld/schema` instance implements the [Standard Schema v1](https://standardschema.dev) contract (`'~standard': { version: 1, vendor: '@nulweld/schema', validate }`, constant `STANDARD_SCHEMA_VENDOR`):

```ts
import {
  s,
  isSchema,
  isStandardSchema,
  validateStandardSchema,
} from '@nulweld/schema';

const EmailSchema = s.string().email();

isSchema(EmailSchema);         // true
isStandardSchema(EmailSchema); // true

// Works uniformly with @nulweld/schema, Zod, Valibot, ArkType, etc.
const result = await validateStandardSchema(EmailSchema, 'dev@nulweld.dev');
if (result.ok) {
  console.log(result.data); // 'dev@nulweld.dev'
}
```

---

## Introspection (`describeSchema()`) & JSON Schema (`toJsonSchema()`)

`@nulweld/schema` emits structured metadata for UI form generators (`@nulweld/devtools`, `@nulweld/admin`) and OpenAPI 3.1 / JSON Schema 2020-12 tooling:

```ts
const ProductSchema = s
  .object({
    sku: s.string().regex(/^[A-Z0-9-]+$/).describe('Stock Keeping Unit').example('CNC-SP-400'),
    price: s.number().nonnegative().meta({ currency: 'EUR' }),
    tags: s.array(s.string()).default([]),
  })
  .describe('Catalog product payload');

// Lightweight JSON-serializable SchemaDescriptor tree
const descriptor = ProductSchema.describeSchema();

// JSON Schema 2020-12 / OpenAPI 3.1 object
const jsonSchema = ProductSchema.toJsonSchema({ includeSchema: true });
```

---

## TypeScript Type Inference (`Infer<T>`)

Extract both output and input types (including coerced or transformed schemas, and any external `StandardSchemaV1` schema):

```ts
import { s, type Infer, type InferOutput, type InferInput } from '@nulweld/schema';

const PaginationSchema = s.object({
  page: s.coerce.number().int().min(1).default(1),
  pageSize: s.coerce.number().int().min(1).max(100).default(20),
});

type Pagination = Infer<typeof PaginationSchema>;       // { page: number; pageSize: number }
type PaginationOut = InferOutput<typeof PaginationSchema>; // alias for Infer<T>
type PaginationIn = InferInput<typeof PaginationSchema>;   // { page?: unknown; pageSize?: unknown }
```

---

## Documentation & Links

- Full guide (schemas, `@nulweld/orm` `entity.toSchema()`, and `@nulweld/http` typed RPC): [Schema & Typed RPC Guide](../../docs/SCHEMA_AND_RPC.md)
- Concise AI / API quick reference: [`AGENTS.md`](./AGENTS.md)
