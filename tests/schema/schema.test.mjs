import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  s,
  SchemaValidationError,
  BaseSchema,
  isSchema,
  isStandardSchema,
  validateStandardSchema,
  escapeRegExp,
  isError,
  STANDARD_SCHEMA_VENDOR,
} from '../../packages/schema/index.js';

describe('@nulweld/schema — Primitives & String Refinements', () => {
  it('validates strings and enforces left-to-right refinement/transform order', () => {
    const trimmed = s.string().trim().min(3).toLowerCase();
    assert.equal(trimmed.parse('  HeLLo  '), 'hello');

    const tooShort = trimmed.safeParse('  ab  ');
    assert.equal(tooShort.ok, false);
    assert.equal(tooShort.issues[0].code, 'too_small');

    const upper = s.string().trim().toUpperCase().length(4);
    assert.equal(upper.parse('  test  '), 'TEST');
    assert.equal(upper.safeParse('abc').ok, false);
    assert.equal(upper.safeParse('abcde').ok, false);

    const bounded = s.string().min(2).max(5).startsWith('ab').endsWith('yz');
    assert.equal(bounded.parse('abyz'), 'abyz');
    assert.equal(bounded.safeParse('ab1234yz').ok, false);
    assert.equal(bounded.safeParse('xbyz').ok, false);
    assert.equal(bounded.safeParse('abyx').ok, false);

    assert.equal(s.string().nonempty().safeParse('').ok, false);
    assert.equal(s.string().nonempty().parse('a'), 'a');
  });

  it('validates email, uuid (v4/v7/nil), url, regex (including /g flag), and isoDateTime', () => {
    const email = s.string().email();
    assert.equal(email.parse('user.name+tag@example.co.uk'), 'user.name+tag@example.co.uk');
    for (const bad of ['plain', 'a@b', 'a..b@example.com', '.a@example.com', 'a@example..com', 'a b@example.com']) {
      assert.equal(email.safeParse(bad).ok, false, `expected invalid email: ${bad}`);
    }

    const uuid = s.string().uuid();
    assert.equal(uuid.parse('550e8400-e29b-41d4-a716-446655440000'), '550e8400-e29b-41d4-a716-446655440000');
    // RFC 9562 UUIDv7
    assert.equal(uuid.parse('0194f2a8-7c1b-7000-8000-123456789abc'), '0194f2a8-7c1b-7000-8000-123456789abc');
    assert.equal(uuid.parse('00000000-0000-0000-0000-000000000000'), '00000000-0000-0000-0000-000000000000');
    assert.equal(uuid.safeParse('not-a-uuid').ok, false);
    assert.equal(uuid.safeParse('550e8400-e29b-41d4-a716-44665544000g').ok, false);

    const url = s.string().url();
    assert.equal(url.parse('https://nulweld.dev/api/orders?page=1'), 'https://nulweld.dev/api/orders?page=1');
    assert.equal(url.safeParse('not a url').ok, false);

    // Stateful /g regex must not alternate pass/fail across calls
    const codeSchema = s.string().regex(/^ORD-\d+$/g);
    assert.equal(codeSchema.parse('ORD-101'), 'ORD-101');
    assert.equal(codeSchema.parse('ORD-202'), 'ORD-202');
    assert.equal(codeSchema.safeParse('INV-101').ok, false);

    const iso = s.string().isoDateTime();
    assert.equal(iso.parse('2026-12-25T14:36:21Z'), '2026-12-25T14:36:21Z');
    assert.equal(iso.parse('2026-12-25T14:36:21.123+02:00'), '2026-12-25T14:36:21.123+02:00');
    assert.equal(iso.parse('2024-02-29T00:00:00-05:00'), '2024-02-29T00:00:00-05:00');
    for (const bad of [
      '2026-12-25',
      '2026-12-25T14:36:21',
      '2025-02-29T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '2026-01-01T25:00:00Z',
      '2026-01-01T12:00:00+25:00',
    ]) {
      assert.equal(iso.safeParse(bad).ok, false, `expected invalid isoDateTime: ${bad}`);
    }
  });

  it('validates numbers with int, min, max, positive, nonnegative, finite, and float-safe multipleOf', () => {
    assert.equal(s.number().parse(42.5), 42.5);
    assert.equal(s.number().safeParse(NaN).ok, false);
    assert.equal(s.number().safeParse('42').ok, false);

    const intRange = s.number().int().min(1).max(10);
    assert.equal(intRange.parse(1), 1);
    assert.equal(intRange.parse(10), 10);
    assert.equal(intRange.safeParse(1.5).ok, false);
    assert.equal(intRange.safeParse(0).ok, false);
    assert.equal(intRange.safeParse(11).ok, false);

    assert.equal(s.number().positive().safeParse(0).ok, false);
    assert.equal(s.number().positive().parse(0.01), 0.01);
    assert.equal(s.number().nonnegative().parse(0), 0);
    assert.equal(s.number().nonnegative().safeParse(-0.01).ok, false);
    assert.equal(s.number().negative().parse(-1), -1);
    assert.equal(s.number().nonpositive().parse(0), 0);

    // Infinity / -Infinity rejected by default unless .allowInfinity() opt-in is set
    assert.equal(s.number().safeParse(Infinity).ok, false);
    assert.equal(s.number().safeParse(Infinity).issues[0].code, 'not_finite');
    assert.equal(s.number().safeParse(-Infinity).ok, false);
    assert.equal(s.coerce.number().safeParse('Infinity').ok, false);
    assert.equal(s.number().allowInfinity().parse(Infinity), Infinity);
    assert.equal(s.number().allowInfinity().parse(-Infinity), -Infinity);
    const fin = s.number().finite('Must be finite');
    assert.equal(fin.safeParse(Infinity).ok, false);
    assert.equal(fin.safeParse(-Infinity).ok, false);
    assert.equal(fin.safeParse(Infinity).issues.length, 1);
    assert.equal(fin.safeParse(Infinity).issues[0].code, 'not_finite');
    assert.equal(fin.safeParse(Infinity).issues[0].message, 'Must be finite');
    assert.equal(s.number().allowInfinity().finite().safeParse(Infinity).ok, false);

    // Floating-point precision safe multipleOf
    const tenths = s.number().multipleOf(0.1);
    assert.equal(tenths.parse(0.3), 0.3);
    assert.equal(tenths.parse(1.2), 1.2);
    assert.equal(tenths.safeParse(0.35).ok, false);
    assert.equal(tenths.safeParse(0.35).issues[0].code, 'not_multiple_of');

    const quarters = s.number().multipleOf(0.25);
    assert.equal(quarters.parse(1.25), 1.25);
    assert.equal(quarters.parse(-0.75), -0.75);
    assert.equal(quarters.safeParse(0.3).ok, false);
  });

  it('validates bigint, boolean, date, literal, enum, unknown, any, and void', () => {
    const big = s.bigint().min(10n).max(100n).multipleOf(5n);
    assert.equal(big.parse(25n), 25n);
    assert.equal(big.safeParse(25).ok, false);
    assert.equal(big.safeParse(23n).ok, false);
    assert.equal(s.bigint().positive().safeParse(0n).ok, false);
    assert.equal(s.bigint().nonnegative().parse(0n), 0n);

    assert.equal(s.boolean().parse(true), true);
    assert.equal(s.boolean().parse(false), false);
    assert.equal(s.boolean().safeParse('true').ok, false);

    const now = new Date('2026-06-01T00:00:00Z');
    const dateRange = s
      .date()
      .min(new Date('2026-01-01T00:00:00Z'))
      .max(new Date('2026-12-31T23:59:59Z'));
    assert.equal(dateRange.parse(now), now);
    assert.equal(dateRange.safeParse(new Date('invalid')).ok, false);
    assert.equal(dateRange.safeParse(new Date('invalid')).issues[0].code, 'invalid_date');
    assert.equal(dateRange.safeParse('2026-06-01T00:00:00Z').ok, false);
    assert.equal(dateRange.safeParse(new Date('2025-12-31T00:00:00Z')).ok, false);

    assert.equal(s.literal('confirmed').parse('confirmed'), 'confirmed');
    assert.equal(s.literal('confirmed').safeParse('draft').issues[0].code, 'invalid_literal');
    assert.equal(s.literal(42).parse(42), 42);
    assert.equal(s.literal(null).parse(null), null);

    const status = s.enum(['draft', 'confirmed', 'shipped']);
    assert.equal(status.parse('confirmed'), 'confirmed');
    assert.deepEqual(status.values, ['draft', 'confirmed', 'shipped']);
    assert.equal(status.safeParse('archived').issues[0].code, 'invalid_enum_value');
    assert.throws(() => s.enum([]), TypeError);

    assert.deepEqual(s.unknown().parse({ a: 1 }), { a: 1 });
    assert.equal(s.any().parse(123), 123);
    assert.equal(s.void().parse(undefined), undefined);
    assert.equal(s.void().safeParse(null).ok, false);
  });
});

describe('@nulweld/schema — Coercion Namespace (s.coerce.*)', () => {
  it('coerces HTTP query params and rejects JS coercion footguns', () => {
    const ListOrdersQuery = s.object({
      page: s.coerce.number().int().min(1).default(1),
      pageSize: s.coerce.number().int().min(1).max(100).default(20),
      includeDeleted: s.coerce.boolean().default(false),
      since: s.coerce.date().optional(),
      search: s.coerce.string().trim().optional(),
    });

    assert.deepEqual(ListOrdersQuery.parse({}), {
      page: 1,
      pageSize: 20,
      includeDeleted: false,
    });

    const parsed = ListOrdersQuery.parse({
      page: '3',
      pageSize: ' 50 ',
      includeDeleted: 'false',
      since: '2026-05-01T10:00:00Z',
      search: 12345,
    });
    assert.equal(parsed.page, 3);
    assert.equal(parsed.pageSize, 50);
    assert.equal(parsed.includeDeleted, false);
    assert.ok(parsed.since instanceof Date);
    assert.equal(parsed.since.toISOString(), '2026-05-01T10:00:00.000Z');
    assert.equal(parsed.search, '12345');

    // Number coercion rejects empty/whitespace strings, null, arrays, objects
    for (const bad of ['', '   ', 'abc', null, undefined, [], {}]) {
      assert.equal(s.coerce.number().safeParse(bad).ok, false, `expected coerce.number reject: ${String(bad)}`);
    }
    assert.equal(s.coerce.number().parse(true), 1);
    assert.equal(s.coerce.number().parse(false), 0);

    // Boolean coercion handles query string values accurately
    for (const truthy of [true, 'true', 'TRUE', '1', 'yes', 'on', 1]) {
      assert.equal(s.coerce.boolean().parse(truthy), true);
    }
    for (const falsy of [false, 'false', 'FALSE', '0', 'no', 'off', '', 0]) {
      assert.equal(s.coerce.boolean().parse(falsy), false);
    }
    for (const bad of ['maybe', 2, null, undefined, {}]) {
      assert.equal(s.coerce.boolean().safeParse(bad).ok, false);
    }

    // Date coercion
    assert.equal(s.coerce.date().parse(0).toISOString(), '1970-01-01T00:00:00.000Z');
    assert.equal(s.coerce.date().safeParse('').ok, false);
    assert.equal(s.coerce.date().safeParse('not-a-date').ok, false);
    assert.equal(s.coerce.date().safeParse(null).ok, false);

    // String coercion handles Object.create(null) safely
    assert.equal(s.coerce.string().parse(42), '42');
    assert.equal(s.coerce.string().safeParse(Object.create(null)).ok, false);

    // BigInt coercion
    assert.equal(s.coerce.bigint().parse('9007199254740993'), 9007199254740993n);
    assert.equal(s.coerce.bigint().safeParse('3.14').ok, false);
  });
});

describe('@nulweld/schema — Object Schema, Helpers & Prototype-Pollution Security', () => {
  it('supports strip (default), strict, and passthrough modes', () => {
    const Base = s.object({
      id: s.string(),
      count: s.number(),
    });

    // Default: strip drops unknown keys
    assert.deepEqual(Base.parse({ id: 'a', count: 1, extra: 'drop-me' }), {
      id: 'a',
      count: 1,
    });

    // Explicit strip()
    assert.deepEqual(Base.strip().parse({ id: 'a', count: 1, extra: 'drop-me' }), {
      id: 'a',
      count: 1,
    });

    // strict() rejects unknown keys
    const strictRes = Base.strict().safeParse({ id: 'a', count: 1, extra: true });
    assert.equal(strictRes.ok, false);
    assert.equal(strictRes.issues[0].code, 'unrecognized_keys');

    // passthrough() preserves unknown keys
    assert.deepEqual(Base.passthrough().parse({ id: 'a', count: 1, extra: 'keep-me' }), {
      id: 'a',
      count: 1,
      extra: 'keep-me',
    });
  });

  it('rejects __proto__, constructor, and prototype keys in ALL object modes and records', () => {
    const Base = s.object({ name: s.string() });
    const modes = [Base, Base.strip(), Base.strict(), Base.passthrough()];

    const payloads = [
      JSON.parse('{"name":"alice","__proto__":{"polluted":true}}'),
      JSON.parse('{"name":"alice","constructor":{"prototype":{"polluted":true}}}'),
      JSON.parse('{"name":"alice","prototype":{"polluted":true}}'),
    ];

    // Also include non-enumerable own __proto__
    const nonEnum = { name: 'alice' };
    Object.defineProperty(nonEnum, '__proto__', { value: { polluted: true }, enumerable: false });
    payloads.push(nonEnum);

    for (const schema of modes) {
      for (const payload of payloads) {
        const res = schema.safeParse(payload);
        assert.equal(res.ok, false);
        assert.ok(
          res.issues.some((i) => i.code === 'forbidden_key'),
          `expected forbidden_key issue, got ${JSON.stringify(res.issues)}`,
        );
      }
    }

    // Verify record also rejects forbidden keys
    const rec = s.record(s.string());
    const recRes = rec.safeParse(JSON.parse('{"ok":"yes","__proto__":"bad"}'));
    assert.equal(recRes.ok, false);
    assert.equal(recRes.issues[0].code, 'forbidden_key');

    // Verify Object.prototype remained untouched
    assert.equal(/** @type {any} */ ({}).polluted, undefined);

    // Defining a schema with forbidden shape key throws TypeError
    assert.throws(() => s.object(JSON.parse('{"constructor":1}')), TypeError);

    // Inherited Object.prototype keys (like toString) must not satisfy missing fields
    const withToString = s.object({ toString: s.string() });
    assert.equal(withToString.safeParse({}).ok, false);
  });

  it('supports partial, required, pick, omit, extend, merge immutably', () => {
    const Order = s.object({
      id: s.string().uuid(),
      orderNumber: s.string().min(3),
      notes: s.string().optional(),
      status: s.enum(['draft', 'confirmed']),
      nullableTag: s.string().nullish(),
    });

    // pick with array (architecture spec pattern) and mask
    const PickedArr = Order.pick(['orderNumber', 'notes']).extend({
      customerId: s.string().uuid(),
    });
    assert.deepEqual(
      PickedArr.parse({
        orderNumber: 'ORD-101',
        customerId: '550e8400-e29b-41d4-a716-446655440000',
      }),
      {
        orderNumber: 'ORD-101',
        customerId: '550e8400-e29b-41d4-a716-446655440000',
      },
    );

    const PickedMask = Order.pick({ orderNumber: true, status: true });
    assert.deepEqual(PickedMask.parse({ orderNumber: 'ORD-1', status: 'draft' }), {
      orderNumber: 'ORD-1',
      status: 'draft',
    });

    // omit with array and mask
    const Omitted = Order.omit(['id', 'nullableTag']);
    assert.deepEqual(Omitted.parse({ orderNumber: 'ORD-2', status: 'confirmed' }), {
      orderNumber: 'ORD-2',
      status: 'confirmed',
    });
    const OmittedMask = Order.omit({ id: true, notes: true, nullableTag: true });
    assert.deepEqual(OmittedMask.parse({ orderNumber: 'ORD-3', status: 'draft' }), {
      orderNumber: 'ORD-3',
      status: 'draft',
    });

    // partial() and partial(keys)
    const PartialAll = Order.partial();
    assert.deepEqual(PartialAll.parse({}), {});
    const PartialSubset = Order.partial(['status', 'id']);
    assert.equal(PartialSubset.safeParse({ orderNumber: 'ORD-4' }).ok, true);
    assert.equal(PartialSubset.safeParse({}).ok, false);

    // required() unwraps optional (and nullish becomes required nullable!)
    const ReqAll = PartialAll.required();
    assert.equal(ReqAll.safeParse({}).ok, false);
    assert.equal(
      ReqAll.safeParse({
        id: '550e8400-e29b-41d4-a716-446655440000',
        orderNumber: 'ORD-5',
        notes: 'hello',
        status: 'draft',
        nullableTag: null,
      }).ok,
      true,
    );

    // merge()
    const Audit = s.object({ createdBy: s.string() }).strict();
    const Merged = Order.pick(['orderNumber']).merge(Audit);
    assert.deepEqual(Merged.parse({ orderNumber: 'ORD-6', createdBy: 'admin' }), {
      orderNumber: 'ORD-6',
      createdBy: 'admin',
    });
    assert.equal(
      Merged.safeParse({ orderNumber: 'ORD-6', createdBy: 'admin', unknown: 1 }).ok,
      false,
    );

    // Immutability check: original Order still requires id & status
    assert.equal(Order.safeParse({ orderNumber: 'ORD-1' }).ok, false);
  });

  it('accumulates all nested validation errors with accurate paths', () => {
    const Schema = s.object({
      customer: s.object({
        email: s.string().email(),
        age: s.number().int().min(18),
      }),
      items: s.array(
        s.object({
          sku: s.string().min(2),
          qty: s.number().int().positive(),
        }),
      ),
    });

    const res = Schema.safeParse({
      customer: { email: 'bad', age: 12 },
      items: [
        { sku: 'A1', qty: 2 },
        { sku: 'X', qty: 0 },
      ],
    });
    assert.equal(res.ok, false);
    const paths = res.issues.map((i) => i.path);
    assert.deepEqual(paths, [
      ['customer', 'email'],
      ['customer', 'age'],
      ['items', 1, 'sku'],
      ['items', 1, 'qty'],
    ]);
  });
});

describe('@nulweld/schema — Composites (array, tuple, record, union, discriminatedUnion, intersection)', () => {
  it('validates arrays with min, max, length, and nonempty', () => {
    const arr = s.array(s.number().int()).nonempty().max(3);
    assert.deepEqual(arr.parse([1, 2]), [1, 2]);
    assert.equal(arr.safeParse([]).issues[0].code, 'too_small');
    assert.equal(arr.safeParse([1, 2, 3, 4]).issues[0].code, 'too_big');
    assert.equal(s.array(s.string()).length(2).safeParse(['a']).ok, false);
  });

  it('validates tuples and tuple.rest()', () => {
    const pair = s.tuple([s.string(), s.number()]);
    assert.deepEqual(pair.parse(['age', 30]), ['age', 30]);
    assert.equal(pair.safeParse(['age']).issues[0].code, 'too_small');
    assert.equal(pair.safeParse(['age', 30, true]).issues[0].code, 'too_big');

    const withRest = pair.rest(s.boolean());
    assert.deepEqual(withRest.parse(['flags', 2, true, false]), ['flags', 2, true, false]);
    const badRest = withRest.safeParse(['flags', 2, 'nope']);
    assert.equal(badRest.ok, false);
    assert.deepEqual(badRest.issues[0].path, [2]);
  });

  it('validates 1-arg and 2-arg records', () => {
    const scores = s.record(s.number().min(0));
    assert.deepEqual(scores.parse({ alice: 10, bob: 20 }), { alice: 10, bob: 20 });
    const badVal = scores.safeParse({ alice: -5 });
    assert.equal(badVal.ok, false);
    assert.deepEqual(badVal.issues[0].path, ['alice']);

    const keyed = s.record(s.enum(['en', 'de', 'fr']), s.string().min(1));
    assert.deepEqual(keyed.parse({ en: 'Hello', de: 'Hallo' }), { en: 'Hello', de: 'Hallo' });
    assert.equal(keyed.safeParse({ es: 'Hola' }).ok, false);
  });

  it('validates union and discriminatedUnion', () => {
    const Id = s.union([s.string().uuid(), s.number().int().positive()]);
    assert.equal(Id.parse(42), 42);
    assert.equal(Id.parse('550e8400-e29b-41d4-a716-446655440000'), '550e8400-e29b-41d4-a716-446655440000');
    assert.equal(Id.safeParse(false).issues[0].code, 'invalid_union');

    const Event = s.discriminatedUnion('type', [
      s.object({ type: s.literal('created'), orderId: s.string().uuid() }),
      s.object({ type: s.literal('cancelled'), reason: s.string().min(3) }),
      s.object({ type: s.enum(['shipped', 'delivered']), tracking: s.string() }),
    ]);

    assert.deepEqual(
      Event.parse({ type: 'cancelled', reason: 'out of stock' }),
      { type: 'cancelled', reason: 'out of stock' },
    );
    assert.deepEqual(
      Event.parse({ type: 'delivered', tracking: 'TRK-9' }),
      { type: 'delivered', tracking: 'TRK-9' },
    );

    const badBranchField = Event.safeParse({ type: 'cancelled', reason: 'no' });
    assert.equal(badBranchField.ok, false);
    assert.deepEqual(badBranchField.issues[0].path, ['reason']);

    const badTag = Event.safeParse({ type: 'unknown' });
    assert.equal(badTag.ok, false);
    assert.equal(badTag.issues[0].code, 'invalid_union_discriminator');
    assert.deepEqual(badTag.issues[0].path, ['type']);

    // Duplicate discriminator throws at construction
    assert.throws(
      () =>
        s.discriminatedUnion('type', [
          s.object({ type: s.literal('a') }),
          s.object({ type: s.literal('a') }),
        ]),
      TypeError,
    );
  });

  it('validates intersection and merges object outputs recursively', () => {
    const Timestamped = s.object({ createdAt: s.string(), meta: s.object({ a: s.number() }) });
    const Named = s.object({ name: s.string(), meta: s.object({ b: s.boolean() }) });
    const Combined = s.intersection(Timestamped, Named);

    assert.deepEqual(
      Combined.parse({
        createdAt: '2026-01-01',
        name: 'Order',
        meta: { a: 1, b: true },
        extra: 'stripped',
      }),
      {
        createdAt: '2026-01-01',
        name: 'Order',
        meta: { a: 1, b: true },
      },
    );

    // Conflicting transformed intersection values fail cleanly
    const Conflict = s.intersection(
      s.string().transform(() => 'left'),
      s.string().transform(() => 'right'),
    );
    const conflictRes = Conflict.safeParse('input');
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.issues[0].code, 'invalid_intersection');
  });
});

describe('@nulweld/schema — Modifiers, Errors & Immutability', () => {
  it('supports optional, nullable, nullish, default (static & factory), transform, refine, superRefine, pipe', () => {
    assert.equal(s.string().optional().parse(undefined), undefined);
    assert.equal(s.string().optional().safeParse(null).ok, false);

    assert.equal(s.string().nullable().parse(null), null);
    assert.equal(s.string().nullable().safeParse(undefined).ok, false);

    const nullish = s.string().nullish();
    assert.equal(nullish.parse(null), null);
    assert.equal(nullish.parse(undefined), undefined);
    assert.equal(nullish.parse('ok'), 'ok');

    // Factory default creates distinct instances per parse
    const tags = s.array(s.string()).default(() => []);
    const a = tags.parse(undefined);
    const b = tags.parse(undefined);
    assert.notEqual(a, b);
    assert.deepEqual(a, []);

    // Transform & pipe
    const csvToNums = s
      .string()
      .transform((str) => str.split(',').map((part) => Number(part.trim())))
      .pipe(s.array(s.number().int().positive()).nonempty());
    assert.deepEqual(csvToNums.parse('1, 2, 3'), [1, 2, 3]);
    assert.equal(csvToNums.safeParse('1, -2').ok, false);

    // Refine with custom path & message
    const PasswordForm = s
      .object({
        password: s.string().min(8),
        confirm: s.string(),
      })
      .refine((v) => v.password === v.confirm, {
        message: 'Passwords must match',
        path: ['confirm'],
      });
    const pwRes = PasswordForm.safeParse({ password: 'secret123', confirm: 'other123' });
    assert.equal(pwRes.ok, false);
    assert.deepEqual(pwRes.issues[0], {
      path: ['confirm'],
      code: 'custom',
      message: 'Passwords must match',
    });

    // superRefine emitting multiple issues
    const Range = s
      .object({ min: s.number(), max: s.number() })
      .superRefine((val, ctx) => {
        if (val.min > val.max) {
          ctx.addIssue({ path: ['min'], code: 'custom', message: 'min cannot exceed max' });
          ctx.addIssue({ path: ['max'], code: 'custom', message: 'max cannot be below min' });
        }
      });
    const rangeRes = Range.safeParse({ min: 10, max: 5 });
    assert.equal(rangeRes.ok, false);
    assert.equal(rangeRes.issues.length, 2);
    assert.deepEqual(rangeRes.issues[0].path, ['min']);
    assert.deepEqual(rangeRes.issues[1].path, ['max']);
  });

  it('throws SchemaValidationError from parse() and provides clean safeParse() shape', () => {
    const schema = s.object({ name: s.string().min(2), age: s.number() });

    assert.throws(
      () => schema.parse({ name: 'a', age: 'nope' }),
      (err) => {
        assert.ok(err instanceof SchemaValidationError);
        assert.equal(isError(err), true);
        assert.equal(err.code, 'SCHEMA_VALIDATION_ERROR');
        assert.equal(err.issues.length, 2);
        const flat = err.flatten();
        assert.equal(flat.fieldErrors.name.length, 1);
        assert.equal(flat.fieldErrors.age.length, 1);
        const json = err.toJSON();
        assert.equal(json.issues.length, 2);
        return true;
      },
    );

    const safe = schema.safeParse({ name: 'a', age: 'nope' });
    assert.equal(safe.ok, false);
    assert.deepEqual(Object.keys(safe), ['ok', 'issues']);
    assert.ok(safe.error instanceof SchemaValidationError);
  });

  it('keeps base schemas immutable across all chained refinements and metadata', () => {
    const baseStr = s.string();
    const described = baseStr.min(5).describe('Title').example('Hello').meta({ ui: 'input' });
    assert.equal(baseStr.parse('a'), 'a');
    assert.equal(described.safeParse('a').ok, false);
    assert.equal(baseStr.describeSchema().description, undefined);
    assert.equal(described.describeSchema().description, 'Title');
  });
});

describe('@nulweld/schema — Standard Schema v1 (~standard) Interop', () => {
  it('exposes ~standard v1 on every schema and validates via validateStandardSchema()', async () => {
    const UserSchema = s.object({
      id: s.string().uuid(),
      role: s.enum(['admin', 'viewer']).default('viewer'),
    });

    assert.equal(isSchema(UserSchema), true);
    assert.equal(isStandardSchema(UserSchema), true);
    assert.equal(UserSchema['~standard'].version, 1);
    assert.equal(UserSchema['~standard'].vendor, STANDARD_SCHEMA_VENDOR);

    const rawOk = UserSchema['~standard'].validate({
      id: '550e8400-e29b-41d4-a716-446655440000',
    });
    assert.deepEqual(rawOk, {
      value: { id: '550e8400-e29b-41d4-a716-446655440000', role: 'viewer' },
    });

    const rawFail = UserSchema['~standard'].validate({ id: 'bad' });
    assert.ok(Array.isArray(rawFail.issues));
    assert.deepEqual(rawFail.issues[0].path, ['id']);

    // Synchronous validateStandardSchema on @nulweld/schema
    const syncRes = validateStandardSchema(UserSchema, {
      id: '550e8400-e29b-41d4-a716-446655440000',
    });
    assert.equal(syncRes.ok, true);

    // Third-party sync Standard Schema v1 with { key } path objects
    const thirdPartySync = {
      '~standard': {
        version: 1,
        vendor: 'third-party-sync',
        validate(value) {
          if (typeof value === 'object' && value !== null && value.ok === true) {
            return { value: { verified: true } };
          }
          return {
            issues: [{ message: 'Expected ok: true', path: [{ key: 'ok' }] }],
          };
        },
      },
    };
    assert.equal(isSchema(thirdPartySync), false);
    assert.equal(isStandardSchema(thirdPartySync), true);
    assert.deepEqual(validateStandardSchema(thirdPartySync, { ok: true }), {
      ok: true,
      data: { verified: true },
    });
    const thirdPartyFail = validateStandardSchema(thirdPartySync, { ok: false });
    assert.equal(thirdPartyFail.ok, false);
    assert.deepEqual(thirdPartyFail.issues[0], {
      path: ['ok'],
      code: 'custom',
      message: 'Expected ok: true',
    });

    // Third-party async Standard Schema v1
    const thirdPartyAsync = {
      '~standard': {
        version: 1,
        vendor: 'third-party-async',
        async validate(value) {
          return typeof value === 'string'
            ? { value: value.toUpperCase() }
            : { issues: [{ message: 'Must be string', path: ['name'] }] };
        },
      },
    };
    const asyncOk = await validateStandardSchema(thirdPartyAsync, 'hello');
    assert.deepEqual(asyncOk, { ok: true, data: 'HELLO' });
    const asyncFail = await validateStandardSchema(thirdPartyAsync, 123);
    assert.equal(asyncFail.ok, false);
    assert.deepEqual(asyncFail.issues[0].path, ['name']);

    // Non-standard values rejected
    assert.equal(isStandardSchema(null), false);
    assert.equal(isStandardSchema({}), false);
    assert.equal(isStandardSchema({ '~standard': { version: 2, validate() {} } }), false);
    assert.throws(() => validateStandardSchema(/** @type {any} */ ({}), 'x'), TypeError);
  });
});

describe('@nulweld/schema — Introspection (describeSchema & toJsonSchema)', () => {
  it('emits rich JSON-serializable describeSchema() descriptors for devtools & admin', () => {
    const CreateOrder = s
      .object({
        orderNumber: s
          .string()
          .trim()
          .min(3)
          .max(64)
          .startsWith('ORD-')
          .describe('Unique order reference')
          .example('ORD-2026-001')
          .meta({ widget: 'text', searchable: true }),
        customerId: s.string().uuid(),
        status: s.enum(['draft', 'confirmed', 'shipped']).default('draft'),
        notes: s.string().nullable().optional(),
        total: s.number().nonnegative().multipleOf(0.01),
        tags: s.array(s.string()).max(10).default(() => []),
        createdAt: s.date().min(new Date('2026-01-01T00:00:00Z')),
        seq: s.bigint().min(1n),
      })
      .strict()
      .describe('Create order payload');

    const desc = CreateOrder.describeSchema();
    // Must be 100% JSON serializable without throwing on bigint/Date/functions/RegExp
    const roundTrip = JSON.parse(JSON.stringify(desc));

    assert.equal(roundTrip.kind, 'object');
    assert.equal(roundTrip.unknownKeys, 'strict');
    assert.equal(roundTrip.description, 'Create order payload');
    assert.deepEqual(roundTrip.required, ['orderNumber', 'customerId', 'total', 'createdAt', 'seq']);
    assert.equal(roundTrip.fields.orderNumber.description, 'Unique order reference');
    assert.equal(roundTrip.fields.orderNumber.example, 'ORD-2026-001');
    assert.deepEqual(roundTrip.fields.orderNumber.meta, { widget: 'text', searchable: true });
    assert.equal(roundTrip.fields.orderNumber.constraints.minLength, 3);
    assert.equal(roundTrip.fields.orderNumber.constraints.maxLength, 64);
    assert.equal(roundTrip.fields.orderNumber.constraints.startsWith, 'ORD-');
    assert.deepEqual(roundTrip.fields.orderNumber.constraints.transforms, ['trim']);
    assert.equal(roundTrip.fields.status.hasDefault, true);
    assert.equal(roundTrip.fields.status.default, 'draft');
    assert.equal(roundTrip.fields.status.optional, true);
    assert.equal(roundTrip.fields.notes.optional, true);
    assert.equal(roundTrip.fields.notes.nullable, true);
    assert.equal(roundTrip.fields.tags.hasDefault, true);
    assert.equal(roundTrip.fields.tags.default, undefined);
    assert.equal(roundTrip.fields.seq.constraints.min, '1');
  });

  it('emits OpenAPI 3.1 / JSON Schema 2020-12 compatible toJsonSchema()', () => {
    const Schema = s
      .object({
        id: s.string().uuid(),
        email: s.string().email().nullable(),
        page: s.coerce.number().int().min(1).default(1),
        price: s.number().positive().multipleOf(0.5),
        prefix: s.string().startsWith('a+b'),
        both: s.string().startsWith('pre').endsWith('suf'),
        role: s.enum(['admin', 'user']).nullable(),
        pair: s.tuple([s.string(), s.number()]),
        meta: s.record(s.enum(['env', 'region']), s.string()),
        event: s.discriminatedUnion('kind', [
          s.object({ kind: s.literal('a'), val: s.number() }),
          s.object({ kind: s.literal('b'), text: s.string() }),
        ]),
        merged: s.intersection(
          s.object({ a: s.string() }),
          s.object({ b: s.boolean() }),
        ),
        either: s.union([s.string(), s.number()]),
      })
      .strict()
      .describe('Full schema')
      .example({ id: '550e8400-e29b-41d4-a716-446655440000' });

    const js = Schema.toJsonSchema({ includeSchema: true });
    assert.equal(js.$schema, 'https://json-schema.org/draft/2020-12/schema');
    assert.equal(js.type, 'object');
    assert.equal(js.additionalProperties, false);
    assert.equal(js.description, 'Full schema');
    assert.deepEqual(js.examples, [{ id: '550e8400-e29b-41d4-a716-446655440000' }]);
    assert.equal(js.properties.id.format, 'uuid');
    assert.deepEqual(js.properties.email.type, ['string', 'null']);
    assert.equal(js.properties.email.format, 'email');
    assert.equal(js.properties.page.type, 'integer');
    assert.equal(js.properties.page.minimum, 1);
    assert.equal(js.properties.page.default, 1);
    assert.ok(!js.required.includes('page'));
    assert.equal(js.properties.price.exclusiveMinimum, 0);
    assert.equal(js.properties.price.multipleOf, 0.5);
    assert.ok(new RegExp(js.properties.prefix.pattern).test('a+b123'));
    assert.ok(!new RegExp(js.properties.prefix.pattern).test('aaab123'));
    assert.equal(js.properties.both.allOf.length, 2);
    assert.deepEqual(js.properties.role.type, ['string', 'null']);
    assert.deepEqual(js.properties.role.enum, ['admin', 'user', null]);
    assert.equal(js.properties.pair.prefixItems.length, 2);
    assert.equal(js.properties.pair.items, false);
    assert.equal(js.properties.meta.additionalProperties.type, 'string');
    assert.deepEqual(js.properties.meta.propertyNames.enum, ['env', 'region']);
    assert.equal(js.properties.event.oneOf.length, 2);
    assert.deepEqual(js.properties.event.discriminator, { propertyName: 'kind' });
    assert.equal(js.properties.merged.allOf.length, 2);
    assert.equal(js.properties.either.anyOf.length, 2);
  });
});

describe('@nulweld/schema — Node 24 Compat Helpers', () => {
  it('escapeRegExp and isError work reliably on Node 22 and Node 24+', () => {
    const special = 'a+b*c?^$()[]{}\\|.-';
    const re = new RegExp(`^${escapeRegExp(special)}$`);
    assert.equal(re.test(special), true);
    assert.equal(re.test('aaab'), false);

    assert.equal(isError(new Error('boom')), true);
    assert.equal(isError(new SchemaValidationError([])), true);
    assert.equal(isError({ message: 'not an error' }), false);
    assert.equal(isError(null), false);
    assert.ok(s.string() instanceof BaseSchema);
  });
});

describe('@nulweld/schema — Regression Tests (Verifier Audit Fixes)', () => {
  it('SchemaValidationError.flatten() preserves __proto__ as an own property without mutating prototype', () => {
    const schema = s.object({ name: s.string() });
    const res = schema.safeParse(JSON.parse('{"name":"a","__proto__":{"polluted":true}}'));
    assert.equal(res.ok, false);

    const err = new SchemaValidationError(res.issues);
    const flat = err.flatten();
    assert.equal(Object.getPrototypeOf(flat.fieldErrors), Object.prototype);
    assert.deepEqual(Object.keys(flat.fieldErrors), ['__proto__']);
    assert.equal(Array.isArray(Object.getOwnPropertyDescriptor(flat.fieldErrors, '__proto__')?.value), true);
    assert.equal(Object.getOwnPropertyDescriptor(flat.fieldErrors, '__proto__')?.value.length, 1);
  });

  it('discriminatedUnion with bigint literal discriminators formats unmatched errors without throwing', () => {
    const BigEvent = s.discriminatedUnion('kind', [
      s.object({ kind: s.literal(1n), label: s.string() }),
      s.object({ kind: s.literal(2n), count: s.number() }),
    ]);

    assert.deepEqual(BigEvent.parse({ kind: 1n, label: 'ok' }), { kind: 1n, label: 'ok' });

    const unmatched = BigEvent.safeParse({ kind: 3n, label: 'nope' });
    assert.equal(unmatched.ok, false);
    assert.equal(unmatched.issues[0].code, 'invalid_union_discriminator');
    assert.deepEqual(unmatched.issues[0].path, ['kind']);
    assert.match(unmatched.issues[0].message, /"1"/);
    assert.match(unmatched.issues[0].message, /"2"/);
  });

  it('VoidSchema and LiteralSchema(undefined/null) report consistent isOptional/isNullable with describeSchema and toJsonSchema', () => {
    assert.equal(s.void().isOptional(), true);
    assert.equal(s.void().isNullable(), false);
    assert.equal(s.literal(undefined).isOptional(), true);
    assert.equal(s.literal(undefined).isNullable(), false);
    assert.equal(s.literal(null).isOptional(), false);
    assert.equal(s.literal(null).isNullable(), true);
    assert.equal(s.literal('x').isOptional(), false);
    assert.equal(s.literal('x').isNullable(), false);

    const Obj = s.object({
      v: s.void(),
      u: s.literal(undefined),
      n: s.literal(null),
      name: s.string(),
    });

    const desc = Obj.describeSchema();
    assert.deepEqual(desc.required, ['n', 'name']);
    assert.equal(desc.fields.v.optional, true);
    assert.equal(desc.fields.u.optional, true);
    assert.equal(desc.fields.n.optional, false);
    assert.equal(desc.fields.n.nullable, true);

    const js = Obj.toJsonSchema();
    assert.deepEqual(js.required, ['n', 'name']);
  });

  it('restricts s.string().url() to http:/https: by default and supports custom protocol allowlists', () => {
    const defaultUrl = s.string().url();
    assert.equal(defaultUrl.parse('https://nulweld.dev/path'), 'https://nulweld.dev/path');
    assert.equal(defaultUrl.parse('http://localhost:3000/api'), 'http://localhost:3000/api');
    for (const unsafe of [
      'javascript:alert(1)',
      'vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://files.example.com/a.zip',
    ]) {
      assert.equal(defaultUrl.safeParse(unsafe).ok, false, `expected url() to reject ${unsafe}`);
    }

    const customUrl = s.string().url({ protocols: ['https', 'wss:'], message: 'Only https/wss allowed' });
    assert.equal(customUrl.parse('wss://live.nulweld.dev/ws'), 'wss://live.nulweld.dev/ws');
    assert.equal(customUrl.parse('https://nulweld.dev'), 'https://nulweld.dev');
    const rejected = customUrl.safeParse('http://nulweld.dev');
    assert.equal(rejected.ok, false);
    assert.equal(rejected.issues[0].message, 'Only https/wss allowed');
    assert.equal(customUrl.safeParse('javascript:alert(1)').ok, false);
  });

  it('rejects undefined, null, NaN, objects, and arrays in s.coerce.string()', () => {
    const cs = s.coerce.string();
    assert.equal(cs.parse('hello'), 'hello');
    assert.equal(cs.parse(42), '42');
    assert.equal(cs.parse(true), 'true');
    assert.equal(cs.parse(false), 'false');
    assert.equal(cs.parse(9007199254740993n), '9007199254740993');

    for (const bad of [undefined, null, Number.NaN, {}, { a: 1 }, [], [1, 2], Object.create(null), Symbol('x')]) {
      const res = cs.safeParse(bad);
      assert.equal(res.ok, false, `expected coerce.string to reject ${typeof bad}`);
      assert.equal(res.issues[0].code, 'invalid_type');
    }

    // Optional / nullable wrappers still work around s.coerce.string()
    assert.equal(s.coerce.string().optional().parse(undefined), undefined);
    assert.equal(s.coerce.string().nullable().parse(null), null);
  });

  it('deep-clones static non-primitive defaults in DefaultSchema._parse()', () => {
    const schema = s.object({
      tags: s.array(s.string()).default(['initial']),
      meta: s.object({ nested: s.array(s.number()) }).default({ nested: [1] }),
    });

    const first = schema.parse({});
    first.tags.push('mutated');
    first.meta.nested.push(2);

    const second = schema.parse({});
    assert.deepEqual(second.tags, ['initial']);
    assert.deepEqual(second.meta.nested, [1]);
    assert.notEqual(first.tags, second.tags);
    assert.notEqual(first.meta, second.meta);

    // Static defaults are still exposed in toJsonSchema() and describeSchema()
    const js = schema.toJsonSchema();
    assert.deepEqual(js.properties.tags.default, ['initial']);
    assert.deepEqual(js.properties.meta.default, { nested: [1] });
  });

  it('unwraps OptionalSchema through NullableSchema in ObjectSchema.required()', () => {
    const Obj = s.object({
      optNull: s.string().optional().nullable(),
      nullOpt: s.string().nullable().optional(),
      plainOpt: s.number().optional(),
    });

    const Req = Obj.required();
    assert.equal(Req.shape.optNull.isOptional(), false);
    assert.equal(Req.shape.optNull.isNullable(), true);
    assert.equal(Req.shape.nullOpt.isOptional(), false);
    assert.equal(Req.shape.nullOpt.isNullable(), true);
    assert.equal(Req.shape.plainOpt.isOptional(), false);

    assert.equal(Req.safeParse({ nullOpt: null, plainOpt: 1 }).ok, false);
    assert.deepEqual(Req.parse({ optNull: null, nullOpt: null, plainOpt: 1 }), {
      optNull: null,
      nullOpt: null,
      plainOpt: 1,
    });
  });

  it('computes PipelineSchema.isNullable() accurately and emits BigIntSchema JSON Schema bounds', () => {
    assert.equal(s.string().pipe(s.string().nullable()).isNullable(), false);
    assert.equal(s.string().nullable().pipe(s.string()).isNullable(), false);
    assert.equal(s.string().nullable().pipe(s.string().nullable()).isNullable(), true);
    assert.equal(s.string().pipe(s.string().nullable()).safeParse(null).ok, false);
    assert.equal(s.string().nullable().pipe(s.string()).safeParse(null).ok, false);
    assert.equal(s.string().nullable().pipe(s.string().nullable()).parse(null), null);

    const bigJs = s.bigint().min(10n).max(100n).multipleOf(5n).toJsonSchema();
    assert.deepEqual(bigJs, {
      type: 'integer',
      format: 'int64',
      minimum: 10,
      maximum: 100,
      multipleOf: 5,
    });
    assert.equal(s.bigint().positive().toJsonSchema().exclusiveMinimum, 0);
    assert.equal(s.bigint().negative().toJsonSchema().exclusiveMaximum, 0);
    // Huge BigInt beyond MAX_SAFE_INTEGER stays JSON-serializable without throwing
    const hugeJs = s.bigint().min(10n ** 30n).toJsonSchema();
    assert.doesNotThrow(() => JSON.stringify(hugeJs));
  });

  it('rejects nested __proto__/constructor/prototype keys inside ObjectSchema.passthrough() values', () => {
    const schema = s.object({ id: s.number() }).passthrough();
    const ok = schema.safeParse({ id: 1, extra: { nested: { safe: true } } });
    assert.equal(ok.ok, true);

    const polluted = JSON.parse('{"id":1,"extra":{"nested":{"__proto__":{"polluted":true}}}}');
    const bad = schema.safeParse(polluted);
    assert.equal(bad.ok, false);
    assert.equal(bad.issues[0].code, 'forbidden_key');
  });

  it('rejects C0 controls/whitespace in url(), enforces strict require_tld, and supports require_protocol: false safely', () => {
    const basic = s.string().url();
    for (const bad of [
      'https://example.com/\tfoo',
      'https://example.com/\nfoo',
      'https://example.com/a b',
      ' https://example.com',
      'https://example.com/\x00',
    ]) {
      assert.equal(basic.safeParse(bad).ok, false, `expected url() to reject control/whitespace: ${JSON.stringify(bad)}`);
    }

    const withTld = s.string().url({ require_tld: true });
    assert.equal(withTld.safeParse('https://example.com').ok, true);
    assert.equal(withTld.safeParse('https://example.com.').ok, true);
    assert.equal(withTld.safeParse('https://localhost').ok, false);
    assert.equal(withTld.safeParse('https://localhost.').ok, false);
    assert.equal(withTld.safeParse('https://example.c').ok, false);
    assert.equal(withTld.safeParse('https://example.com..').ok, false);

    const noProto = s.string().url({ require_protocol: false });
    assert.equal(noProto.safeParse('example.com').ok, true);
    assert.equal(noProto.safeParse('example.com/api?page=1').ok, true);
    assert.equal(noProto.safeParse('example.com:8080/api').ok, true);
    assert.equal(noProto.safeParse('https://example.com').ok, true);
    assert.equal(noProto.safeParse('javascript:alert(1)').ok, false);
    assert.equal(noProto.safeParse('javascript:80').ok, false);
    assert.equal(noProto.safeParse('data:text/html,<script>').ok, false);
    assert.equal(noProto.safeParse('ftp://example.com/file').ok, false);
    assert.equal(noProto.safeParse('//evil.com/path').ok, false);
    assert.equal(noProto.safeParse('/relative/path').ok, false);
  });

  it('throws TypeError when .refine() or .superRefine() returns a thenable/Promise', () => {
    const asyncRefine = s.string().refine(async () => false, 'async fail');
    assert.throws(
      () => asyncRefine.safeParse('hello'),
      (err) => err instanceof TypeError && /Async refinements are not supported/.test(err.message),
    );
    assert.throws(
      () => asyncRefine.parse('hello'),
      (err) => err instanceof TypeError && /Async refinements are not supported/.test(err.message),
    );

    const asyncSuperRefine = s.string().superRefine(async (_val, ctx) => {
      ctx.addIssue({ message: 'async issue' });
    });
    assert.throws(
      () => asyncSuperRefine.safeParse('hello'),
      (err) => err instanceof TypeError && /Async refinements are not supported/.test(err.message),
    );

    const customThenable = s.number().refine(() => ({ then() {} }));
    assert.throws(
      () => customThenable.safeParse(1),
      (err) => err instanceof TypeError && /Async refinements are not supported/.test(err.message),
    );
  });

  it('wraps DefaultSchema in ObjectSchema.partial() so PATCH payloads do not inject defaults, and omits prefixItems on empty TupleSchema', () => {
    const Order = s.object({
      name: s.string(),
      status: s.enum(['draft', 'confirmed']).default('draft'),
      tags: s.array(s.string()).default(['default']),
    });

    const PatchOrder = Order.partial();
    assert.deepEqual(PatchOrder.parse({ name: 'Updated' }), { name: 'Updated' });

    const PartialStatus = Order.partial(['status']);
    assert.deepEqual(PartialStatus.parse({ name: 'Updated' }), { name: 'Updated', tags: ['default'] });

    // .partial().required() restores defaults
    const Restored = PatchOrder.required();
    assert.deepEqual(Restored.parse({ name: 'New' }), {
      name: 'New',
      status: 'draft',
      tags: ['default'],
    });

    // Empty tuple omits prefixItems in JSON Schema 2020-12
    const emptyTupleJs = s.tuple([]).toJsonSchema();
    assert.equal('prefixItems' in emptyTupleJs, false);
    assert.deepEqual(emptyTupleJs, { type: 'array', minItems: 0, maxItems: 0, items: false });

    const emptyRestTupleJs = s.tuple([]).rest(s.string()).toJsonSchema();
    assert.equal('prefixItems' in emptyRestTupleJs, false);
    assert.deepEqual(emptyRestTupleJs, { type: 'array', minItems: 0, items: { type: 'string' } });
  });

  it('hardens url() TLD/protocol checks, unwrapOptional through wrappers, UnionSchema optional/nullable, intersection depth/cycle guards, and min/max bound intersections', () => {
    // 1. url() require_tld rejects IPv4 & IPv6 literals, accepts ASCII & punycode TLDs
    const tldUrl = s.string().url({ require_tld: true });
    assert.equal(tldUrl.safeParse('http://169.254.169.254/latest/meta-data/').ok, false);
    assert.equal(tldUrl.safeParse('http://127.0.0.1:8080/').ok, false);
    assert.equal(tldUrl.safeParse('http://[::1]/').ok, false);
    assert.equal(tldUrl.safeParse('https://example.xn--p1ai/path').ok, true);
    assert.equal(tldUrl.safeParse('https://example.com/path').ok, true);

    // url() with require_protocol: false synthesizes first hierarchical allowed protocol and still rejects disallowed schemes
    const httpsNoProto = s.string().url({ protocols: ['https'], require_protocol: false });
    assert.equal(httpsNoProto.safeParse('https://example.com').ok, true);
    assert.equal(httpsNoProto.safeParse('example.com').ok, true);
    assert.equal(httpsNoProto.safeParse('http://example.com').ok, false);
    const mailtoNoProto = s.string().url({ protocols: ['mailto'], require_protocol: false });
    assert.equal(mailtoNoProto.safeParse('example.com').ok, false);
    assert.equal(mailtoNoProto.safeParse('mailto:ops@example.com').ok, true);

    // 2. unwrapOptional recurses through RefineSchema, SuperRefineSchema, TransformSchema, PipelineSchema
    const WrappedObj = s.object({
      refined: s.string().optional().refine((v) => v !== 'bad'),
      transformed: s.string().optional().transform((v) => (v ? v.toUpperCase() : v)),
      piped: s.string().optional().pipe(s.string().optional()),
    });
    const RequiredWrapped = WrappedObj.required();
    assert.equal(RequiredWrapped.shape.refined.isOptional(), false);
    assert.equal(RequiredWrapped.shape.transformed.isOptional(), false);
    assert.equal(RequiredWrapped.shape.piped.isOptional(), false);
    assert.equal(RequiredWrapped.safeParse({}).ok, false);
    assert.deepEqual(RequiredWrapped.parse({ refined: 'ok', transformed: 'hi', piped: 'yes' }), {
      refined: 'ok',
      transformed: 'HI',
      piped: 'yes',
    });

    // 3. UnionSchema implements isOptional() and isNullable()
    const optUnion = s.union([s.string(), s.void()]);
    const nullUnion = s.union([s.string(), s.literal(null)]);
    const strictUnion = s.union([s.string(), s.number()]);
    assert.equal(optUnion.isOptional(), true);
    assert.equal(optUnion.isNullable(), false);
    assert.equal(optUnion.describeSchema().optional, true);
    assert.equal(nullUnion.isOptional(), false);
    assert.equal(nullUnion.isNullable(), true);
    assert.equal(nullUnion.describeSchema().nullable, true);
    assert.equal(strictUnion.isOptional(), false);
    assert.equal(strictUnion.isNullable(), false);
    const unionContainer = s.object({ a: optUnion, b: nullUnion, c: strictUnion });
    assert.deepEqual(unionContainer.toJsonSchema().required, ['b', 'c']);

    // 4. mergeIntersectionValues guards excessive depth and handles cycles without stack overflow
    const deepA = {};
    const deepB = {};
    let curA = deepA;
    let curB = deepB;
    for (let i = 0; i < 80; i++) {
      curA.next = {};
      curB.next = {};
      curA = curA.next;
      curB = curB.next;
    }
    const DeepIntersection = s.intersection(
      s.unknown().transform(() => deepA),
      s.unknown().transform(() => deepB),
    );
    const deepRes = DeepIntersection.safeParse(null);
    assert.equal(deepRes.ok, false);
    assert.equal(deepRes.issues[0].code, 'invalid_intersection');

    const cycA = { a: 1 };
    cycA.self = cycA;
    const cycB = { b: 2 };
    cycB.self = cycB;
    const CyclicIntersection = s.intersection(
      s.unknown().transform(() => cycA),
      s.unknown().transform(() => cycB),
    );
    const cycRes = CyclicIntersection.parse(null);
    assert.equal(cycRes.a, 1);
    assert.equal(cycRes.b, 2);
    assert.equal(cycRes.self, cycRes);

    // 5. Intersect min/max properly in BigIntSchema._describe, DateSchema._describe, and StringSchema._toJsonSchema
    const bigDesc = s.bigint().min(10n).min(5n).nonnegative().max(20n).max(50n).describeSchema();
    assert.equal(bigDesc.constraints.min, '10');
    assert.equal(bigDesc.constraints.max, '20');

    const dateDesc = s
      .date()
      .min('2026-06-01T00:00:00.000Z')
      .min('2026-01-01T00:00:00.000Z')
      .max('2026-08-01T00:00:00.000Z')
      .max('2026-12-31T00:00:00.000Z')
      .describeSchema();
    assert.equal(dateDesc.constraints.min, '2026-06-01T00:00:00.000Z');
    assert.equal(dateDesc.constraints.max, '2026-08-01T00:00:00.000Z');

    const strJs = s.string().min(5).max(2).length(3).toJsonSchema();
    assert.equal(strJs.minLength, 5);
    assert.equal(strJs.maxLength, 2);
    const strJs2 = s.string().min(2).max(10).length(5).toJsonSchema();
    assert.equal(strJs2.minLength, 5);
    assert.equal(strJs2.maxLength, 5);
  });

  it('index.d.ts has no ambient definite assignment assertions (TS1255)', () => {
    const dtsSource = readFileSync(new URL('../../packages/schema/index.d.ts', import.meta.url), 'utf8');
    const withoutComments = dtsSource
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\r\n]*/g, '');
    const matches = withoutComments.match(/!\s*:/g) ?? [];
    assert.deepEqual(
      matches,
      [],
      'packages/schema/index.d.ts must not contain ambient definite assignment assertions (!:)',
    );
  });

  it('[L-2] ClassObjectSchema<T> preserves T on ~standard and inherited BaseSchema modifiers in index.d.ts', () => {
    const dtsSource = readFileSync(new URL('../../packages/schema/index.d.ts', import.meta.url), 'utf8');
    const classBlock = dtsSource.match(/export class ClassObjectSchema<[\s\S]*?\n\}/);
    assert.ok(classBlock, 'Expected ClassObjectSchema declaration in packages/schema/index.d.ts');
    const body = classBlock[0];
    assert.match(body, /readonly\s+'~standard':\s*StandardSchemaV1Props<Record<string,\s*unknown>,\s*T>/);
    assert.match(body, /optional\(\):\s*OptionalSchema<T,\s*Record<string,\s*unknown>>/);
    assert.match(body, /nullable\(\):\s*NullableSchema<T,\s*Record<string,\s*unknown>>/);
    assert.match(body, /nullish\(\):\s*OptionalSchema<T\s*\|\s*null,\s*Record<string,\s*unknown>\s*\|\s*null>/);
    assert.match(body, /default\([\s\S]*?\):\s*DefaultSchema<Exclude<T,\s*undefined>,\s*Record<string,\s*unknown>>/);
    assert.match(body, /transform<NewOutput>\([\s\S]*?\):\s*TransformSchema<NewOutput,\s*Record<string,\s*unknown>>/);
    assert.match(body, /refine\([\s\S]*?\):\s*RefineSchema<T,\s*Record<string,\s*unknown>>/);
    assert.match(body, /superRefine\([\s\S]*?\):\s*SuperRefineSchema<T,\s*Record<string,\s*unknown>>/);
    assert.match(body, /pipe<NextOutput>\([\s\S]*?\):\s*PipelineSchema<NextOutput,\s*Record<string,\s*unknown>>/);
  });

  it('[M-4][L-4][L-5] scans unknown/any/passthrough arrays & TypedArrays safely, implements IntersectionSchema isOptional/isNullable, and declares ClassObjectSchema constructor', () => {
    // 1. [M-4] s.unknown() & s.any() reject prototype-pollution keys recursively across objects, arrays, Map, Set, and TypedArrays
    const pollutedObj = JSON.parse('{"nested":{"__proto__":{"polluted":true}}}');
    const pollutedArrElem = [JSON.parse('{"constructor":{"prototype":{"polluted":true}}}')];
    const pollutedArrOwn = [1, 2];
    Object.defineProperty(pollutedArrOwn, '__proto__', { value: { polluted: true }, enumerable: true });
    const pollutedSparseArr = [];
    pollutedSparseArr[1_000_000] = JSON.parse('{"prototype":{"polluted":true}}');
    const pollutedArrExtraProp = [1];
    pollutedArrExtraProp.meta = JSON.parse('{"__proto__":{"polluted":true}}');
    const pollutedMap = new Map([['k', JSON.parse('{"__proto__":{"polluted":true}}')]]);
    const pollutedSet = new Set([JSON.parse('{"constructor":{"x":1}}')]);
    const pollutedTyped = new Uint8Array(16);
    Object.defineProperty(pollutedTyped, '__proto__', { value: { polluted: true }, enumerable: false });

    for (const schema of [s.unknown(), s.any()]) {
      for (const bad of [
        pollutedObj,
        pollutedArrElem,
        pollutedArrOwn,
        pollutedSparseArr,
        pollutedArrExtraProp,
        pollutedMap,
        pollutedSet,
        pollutedTyped,
      ]) {
        const res = schema.safeParse(bad);
        assert.equal(res.ok, false, `Expected ${schema.kind} to reject forbidden key payload`);
        assert.equal(res.issues[0].code, 'forbidden_key');
      }
    }

    // ObjectSchema.passthrough() catches own forbidden keys on arrays, sparse arrays, and non-index array props
    const passSchema = s.object({ id: s.number() }).passthrough();
    for (const badExtra of [pollutedArrOwn, pollutedSparseArr, pollutedArrExtraProp, pollutedTyped]) {
      const res = passSchema.safeParse({ id: 1, extra: badExtra });
      assert.equal(res.ok, false);
      assert.equal(res.issues[0].code, 'forbidden_key');
    }

    // isRecordObject excludes TypedArrays / ArrayBuffer so s.object({}) rejects binary buffers cleanly
    assert.equal(s.object({}).safeParse(new Uint8Array(4)).ok, false);
    assert.equal(s.object({}).safeParse(new ArrayBuffer(4)).ok, false);
    assert.equal(s.object({}).safeParse(new DataView(new ArrayBuffer(4))).ok, false);

    // Large TypedArray / ArrayBuffer scans in O(1) without iterating byte indices
    const bigBytes = new Uint8Array(2 * 1024 * 1024);
    const t0 = performance.now();
    assert.equal(s.unknown().safeParse(bigBytes).ok, true);
    assert.equal(s.any().safeParse(bigBytes).ok, true);
    assert.equal(passSchema.safeParse({ id: 1, bin: bigBytes, raw: new ArrayBuffer(1024) }).ok, true);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 150, `Expected O(1) TypedArray scan (<150ms), took ${elapsedMs.toFixed(1)}ms`);

    // Cycle-safe scanning: clean cyclic objects pass; cyclic objects with forbidden keys fail cleanly
    const cleanCycle = { ok: 1 };
    cleanCycle.self = cleanCycle;
    assert.equal(s.unknown().parse(cleanCycle), cleanCycle);
    assert.equal(s.any().parse(cleanCycle), cleanCycle);
    assert.equal(passSchema.parse({ id: 1, cyc: cleanCycle }).cyc, cleanCycle);

    const dirtyCycle = { ok: 1, bad: JSON.parse('{"__proto__":{"polluted":true}}') };
    dirtyCycle.self = dirtyCycle;
    const dirtyCycRes = s.unknown().safeParse(dirtyCycle);
    assert.equal(dirtyCycRes.ok, false);
    assert.equal(dirtyCycRes.issues[0].code, 'forbidden_key');

    // Depth bound (> 64) and node bound (> 10,000 objects) fail cleanly with max_depth
    const deepChain = {};
    let cur = deepChain;
    for (let i = 0; i < 70; i++) {
      cur.next = {};
      cur = cur.next;
    }
    const deepRes = s.unknown().safeParse(deepChain);
    assert.equal(deepRes.ok, false);
    assert.equal(deepRes.issues[0].code, 'max_depth');

    const hugeWide = Array.from({ length: 10_050 }, () => ({}));
    const wideRes = s.unknown().safeParse(hugeWide);
    assert.equal(wideRes.ok, false);
    assert.equal(wideRes.issues[0].code, 'max_depth');

    // 2. [L-4] IntersectionSchema overrides isOptional() and isNullable() and uses them in _describe()
    const bothOpt = s.intersection(s.string().optional(), s.string().optional());
    assert.equal(bothOpt.isOptional(), true);
    assert.equal(bothOpt.isNullable(), false);
    assert.equal(bothOpt.describeSchema().optional, true);
    assert.equal(bothOpt.describeSchema().nullable, false);

    const oneOpt = s.intersection(s.string().optional(), s.string());
    assert.equal(oneOpt.isOptional(), false);
    assert.equal(oneOpt.describeSchema().optional, false);

    const bothNull = s.intersection(s.string().nullable(), s.string().nullable());
    assert.equal(bothNull.isNullable(), true);
    assert.equal(bothNull.isOptional(), false);
    assert.equal(bothNull.describeSchema().nullable, true);

    const oneNull = s.intersection(s.string().nullable(), s.string());
    assert.equal(oneNull.isNullable(), false);
    assert.equal(oneNull.describeSchema().nullable, false);

    // ObjectSchema required fields reflect IntersectionSchema.isOptional()
    const wrappedObj = s.object({ optInter: bothOpt, reqInter: oneOpt });
    assert.deepEqual(wrappedObj.toJsonSchema().required, ['reqInter']);

    // 3. [L-5] packages/schema/index.d.ts declares ClassObjectSchema constructor
    const dtsSource = readFileSync(new URL('../../packages/schema/index.d.ts', import.meta.url), 'utf8');
    const classBlock = dtsSource.match(/export class ClassObjectSchema<[\s\S]*?\n\}/);
    assert.ok(classBlock, 'Expected ClassObjectSchema declaration in packages/schema/index.d.ts');
    assert.match(
      classBlock[0],
      /constructor\(dtoClass:\s*new\s*\(\.\.\.args:\s*any\[\]\)\s*=>\s*T,\s*shape:\s*ObjectShape,\s*opts\?:\s*Record<string,\s*unknown>\);/,
    );
  });
});

