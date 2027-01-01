import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  s,
  SchemaValidationError,
  validateStandardSchema,
  classToSchema,
  plainToInstance,
  instanceToPlain,
  validateSync,
  IsString,
  IsNumber,
  IsInt,
  IsDate,
  IsObject,
  IsEnum,
  IsOptional,
  IsNullable,
  IsEmail,
  IsUrl,
  Min,
  Max,
  MinLength,
  MaxLength,
  Length,
  ArrayMinSize,
  ArrayMaxSize,
  ValidateNested,
  Type,
  Transform,
  Default,
  Expose,
  Exclude,
} from '../../packages/schema/index.js';

describe('@nulweld/schema — Upstream GitHub Issue Regressions (Zod, Valibot, class-validator, class-transformer)', () => {
  // -------------------------------------------------------------------------
  // 1. URL Authority Backslash & Missing-`//` Scheme Parser Differential
  //    Refs: colinhacks/zod#6848, typestack/class-validator#2636,
  //          validatorjs/validator.js#2600 (CVE-2025-56200)
  // -------------------------------------------------------------------------
  it('rejects backslash in URL authority and missing // on hierarchical schemes in s.string().url() and @IsUrl() (colinhacks/zod#6848, typestack/class-validator#2636 / CVE-2025-56200)', () => {
    const urlSchema = s.string().url();
    const customSchema = s.string().url({ protocols: ['https', 'wss', 'ftp', 'mailto'] });
    const noProtoSchema = s.string().url({ require_protocol: false });

    class UrlDto {}
    IsUrl()(UrlDto.prototype, 'url');
    const urlDtoSchema = classToSchema(UrlDto);

    class NoProtoUrlDto {}
    IsUrl({ require_protocol: false })(NoProtoUrlDto.prototype, 'url');
    const noProtoDtoSchema = classToSchema(NoProtoUrlDto);

    const bypassPayloads = [
      'https://trusted.com\\@evil.com/',
      'http://example.com\\@127.0.0.1/',
      'https://example.com\\path',
      'http://user\\:pass@example.com/',
      'https://\\evil.com',
      'https:evil.com',
      'http:example.com/path',
      'HTTPS:evil.com',
      'https:/evil.com',
      'https:///evil.com',
      'http:////evil.com',
      'https:\\\\evil.com',
      'https:/\\evil.com',
    ];

    for (const payload of bypassPayloads) {
      assert.equal(
        urlSchema.safeParse(payload).ok,
        false,
        `expected s.string().url() to reject "${payload}"`,
      );
      assert.equal(
        urlDtoSchema.safeParse({ url: payload }).ok,
        false,
        `expected @IsUrl() to reject "${payload}"`,
      );
    }

    // Backslash authority also rejected when require_protocol: false
    for (const payload of ['example.com\\@evil.com', 'example.com\\path', '\\evil.com']) {
      assert.equal(noProtoSchema.safeParse(payload).ok, false);
      assert.equal(noProtoDtoSchema.safeParse({ url: payload }).ok, false);
    }

    // Hierarchical non-HTTP schemes also require //, non-empty authority, and disallow backslash in authority
    for (const payload of [
      'wss:evil.com',
      'wss:///evil.com',
      'wss://trusted.com\\@evil.com',
      'ftp:evil.com',
      'ftp:///etc/passwd',
    ]) {
      assert.equal(customSchema.safeParse(payload).ok, false);
    }

    // Legitimate URLs (including backslashes in query/fragment per colinhacks/zod#6848 and non-hierarchical mailto:) still pass
    for (const valid of [
      'https://example.com/path?q=a\\b#frag\\c',
      'https://nulweld.dev/api/orders?page=1',
      'http://localhost:3000/api',
      'http://[2001:db8::1]:8080/status',
    ]) {
      assert.equal(urlSchema.safeParse(valid).ok, true, `expected s.string().url() to accept "${valid}"`);
      assert.equal(urlDtoSchema.safeParse({ url: valid }).ok, true, `expected @IsUrl() to accept "${valid}"`);
    }
    assert.equal(customSchema.safeParse('wss://live.nulweld.dev/ws').ok, true);
    assert.equal(customSchema.safeParse('ftp://files.example.com/archive.zip').ok, true);
    assert.equal(customSchema.safeParse('mailto:ops@nulweld.dev').ok, true);
    assert.equal(noProtoSchema.safeParse('example.com:8080/api?q=a\\b').ok, true);
  });

  // -------------------------------------------------------------------------
  // 2. Oversized Array Short-Circuit & Sparse-Array DoS Prevention
  //    Refs: colinhacks/zod#6696, colinhacks/zod#6652, colinhacks/zod#6643
  //          (CVE-2023-54404), open-circle/valibot#1782, open-circle/valibot#1812
  // -------------------------------------------------------------------------
  it('short-circuits oversized arrays before parsing elements and scans sparse arrays in O(actual keys) (colinhacks/zod#6696 / CVE-2023-54404, open-circle/valibot#1782)', () => {
    // 2a. s.array().max() / .length() must not parse 100k+ elements after upper bound fails
    const maxArr = s.array(s.string()).max(2);
    const hugeInvalid = new Array(200_000).fill(0);
    const t0 = performance.now();
    const resMax = maxArr.safeParse(hugeInvalid);
    const elapsedMax = performance.now() - t0;
    assert.equal(resMax.ok, false);
    assert.equal(resMax.issues.length, 1);
    assert.equal(resMax.issues[0].code, 'too_big');
    assert.ok(elapsedMax < 150, `Expected O(1) oversized array rejection, took ${elapsedMax.toFixed(1)}ms`);

    const exactArr = s.array(s.string()).length(2);
    const resExact = exactArr.safeParse(hugeInvalid);
    assert.equal(resExact.ok, false);
    assert.equal(resExact.issues.length, 1);
    assert.equal(resExact.issues[0].code, 'too_big');

    // Sparse array with huge length must also short-circuit immediately
    const sparseHuge = [];
    sparseHuge[10_000_000] = 'x';
    const tSparse = performance.now();
    const resSparse = maxArr.safeParse(sparseHuge);
    assert.equal(resSparse.ok, false);
    assert.equal(resSparse.issues.length, 1);
    assert.equal(resSparse.issues[0].code, 'too_big');
    assert.ok(performance.now() - tSparse < 150);

    // Undersized array with .length(2) still reports both size and element errors
    const resUnder = exactArr.safeParse([123]);
    assert.equal(resUnder.ok, false);
    assert.equal(resUnder.issues.length, 2);
    assert.equal(resUnder.issues[0].code, 'too_small');
    assert.deepEqual(resUnder.issues[1].path, [0]);

    // Sparse array within bounds still validates empty slots as undefined (open-circle/valibot#1782, #1812)
    const sparseSmall = [];
    sparseSmall[1] = 'ok';
    const sparseFail = s.array(s.string()).safeParse(sparseSmall);
    assert.equal(sparseFail.ok, false);
    assert.deepEqual(sparseFail.issues[0].path, [0]);
    assert.deepEqual(s.array(s.string().default('def')).parse(sparseSmall), ['def', 'ok']);

    const tupleSparse = ['head'];
    tupleSparse[2] = 42;
    const tupleRes = s.tuple([s.string()]).rest(s.number()).safeParse(tupleSparse);
    assert.equal(tupleRes.ok, false);
    assert.deepEqual(tupleRes.issues[0].path, [1]);

    // 2b. class-validator: sparse arrays scan in O(actual keys) & catch non-index forbidden array props
    class TagDto {}
    IsString({ each: true })(TagDto.prototype, 'tags');
    const tDtoSparse = performance.now();
    const dtoSparseRes = classToSchema(TagDto).safeParse({ tags: sparseHuge });
    assert.equal(dtoSparseRes.ok, false);
    assert.ok(
      performance.now() - tDtoSparse < 150,
      'Expected O(actual keys) sparse array scan in class-validator',
    );

    const arrWithNonIndexPollution = ['ok'];
    arrWithNonIndexPollution.extra = JSON.parse('{"__proto__":{"polluted":true}}');
    const pollRes = classToSchema(TagDto).safeParse({ tags: arrWithNonIndexPollution });
    assert.equal(pollRes.ok, false);
    assert.equal(pollRes.issues[0].code, 'forbidden_key');

    // 2c. @ArrayMaxSize + @ValidateNested({ each: true }) short-circuits without 100k child errors or allocations
    class ChildItemDto {}
    IsString()(ChildItemDto.prototype, 'name');
    class ParentListDto {}
    ArrayMaxSize(2)(ParentListDto.prototype, 'items');
    ValidateNested({ each: true })(ParentListDto.prototype, 'items');
    Type(() => ChildItemDto)(ParentListDto.prototype, 'items');

    const tNested = performance.now();
    const hugeNestedRes = classToSchema(ParentListDto).safeParse({
      items: new Array(150_000).fill({ name: 123 }),
    });
    const elapsedNested = performance.now() - tNested;
    assert.equal(hugeNestedRes.ok, false);
    assert.equal(hugeNestedRes.issues.length, 1);
    assert.equal(hugeNestedRes.issues[0].code, 'arrayMaxSize');
    assert.ok(elapsedNested < 150, `Expected O(1) oversized @ArrayMaxSize rejection, took ${elapsedNested.toFixed(1)}ms`);

    // 2d. Unbounded @ValidateNested({ each: true }) with huge primitive array respects MAX_GRAPH_NODES budget
    class UnboundedParentDto {}
    ValidateNested({ each: true })(UnboundedParentDto.prototype, 'items');
    Type(() => ChildItemDto)(UnboundedParentDto.prototype, 'items');
    const unboundedInst = new UnboundedParentDto();
    unboundedInst.items = new Array(120_000).fill('bad-primitive');
    const unboundedErrs = validateSync(unboundedInst);
    assert.equal(unboundedErrs.length, 1);
    assert.ok(
      unboundedErrs[0].children.some((c) => Boolean(c.constraints.maxComplexity)),
      'Expected maxComplexity budget guard on huge invalid primitive array',
    );
  });

  // -------------------------------------------------------------------------
  // 3. Exact `multipleOf()` Precision Above MAX_SAFE_INTEGER & Scientific Notation
  //    Refs: colinhacks/zod#6668, colinhacks/zod#5792
  // -------------------------------------------------------------------------
  it('validates multipleOf() exactly for >MAX_SAFE_INTEGER scaled decimals, odd large integers, and scientific notation (colinhacks/zod#6668, colinhacks/zod#5792)', () => {
    // colinhacks/zod#6668 — odd integers above ~1e15 and >MAX_SAFE_INTEGER scaled values
    // 100000000000000.25 * 100 = 10000000000000025 (> MAX_SAFE_INTEGER), which IEEE-754 rounds to ...24
    assert.equal(s.number().multipleOf(2).safeParse(2000000000000001).ok, false);
    assert.equal(s.number().multipleOf(2).safeParse(Number.MAX_SAFE_INTEGER).ok, false);
    assert.equal(s.number().multipleOf(2).safeParse(Number.MAX_SAFE_INTEGER - 1).ok, true);
    assert.equal(s.number().multipleOf(0.25).safeParse(100000000000000.25).ok, true);
    assert.equal(s.number().multipleOf(0.05).safeParse(100000000000000.25).ok, true);
    assert.equal(s.number().multipleOf(0.02).safeParse(100000000000000.25).ok, false);

    // colinhacks/zod#5792 — small scientific notation decimals
    const tiny = s.number().multipleOf(1e-7);
    assert.equal(tiny.safeParse(3e-7).ok, true);
    assert.equal(tiny.safeParse(2.5e-7).ok, false);
    assert.equal(tiny.safeParse(3.3e-7).ok, false);
    assert.equal(tiny.safeParse(-4e-7).ok, true);

    // Extreme exponents must finish in O(log exp) without BigInt memory blowup
    assert.equal(s.number().multipleOf(3).safeParse(1e308).ok, false);
    assert.equal(s.number().multipleOf(3).safeParse(3e300).ok, true);
    assert.equal(s.number().multipleOf(1e300).safeParse(1e-300).ok, false);
    assert.equal(s.number().multipleOf(0.1).safeParse(-0).ok, true);
  });

  // -------------------------------------------------------------------------
  // 4. Cross-Realm Built-ins (`Date`, `Map`, `Set`, `RegExp`, `ArrayBuffer`) & Temporal
  //    Refs: colinhacks/zod#4775, typestack/class-transformer#1858
  // -------------------------------------------------------------------------
  it('handles cross-realm Date/Map/Set/RegExp/plain objects and Temporal-tagged objects safely (colinhacks/zod#4775, typestack/class-transformer#1858)', () => {
    const realmDate = vm.runInNewContext('new Date("2026-06-15T12:00:00.000Z")');
    const realmInvalidDate = vm.runInNewContext('new Date("not-a-date")');
    const realmPlain = vm.runInNewContext('({ name: "alice", count: 3 })');
    const realmMap = vm.runInNewContext('new Map([["a", 1]])');
    const realmSet = vm.runInNewContext('new Set([1, 2])');
    const realmRegExp = vm.runInNewContext('/^abc$/');
    const realmBuf = vm.runInNewContext('new ArrayBuffer(8)');

    // Cross-realm valid Date passes s.date() (including min/max) and @IsDate()
    const dateRange = s.date().min('2026-01-01T00:00:00Z').max('2026-12-31T23:59:59Z');
    assert.equal(dateRange.parse(realmDate), realmDate);
    assert.equal(dateRange.safeParse(realmInvalidDate).ok, false);
    assert.equal(dateRange.safeParse(realmInvalidDate).issues[0].code, 'invalid_date');

    // Forged Symbol.toStringTag cannot spoof isDate()
    const spoofedDate = { [Symbol.toStringTag]: 'Date', getTime: () => 0 };
    assert.equal(s.date().safeParse(spoofedDate).ok, false);

    // Cross-realm built-ins are rejected by s.object(), s.record(), and @IsObject()
    const emptyObj = s.object({});
    for (const nonRecord of [realmDate, realmMap, realmSet, realmRegExp, realmBuf]) {
      assert.equal(emptyObj.safeParse(nonRecord).ok, false);
      assert.equal(s.record(s.unknown()).safeParse(nonRecord).ok, false);
    }

    // Cross-realm plain objects work in s.object(), s.record(), and default cloning (colinhacks/zod#4775)
    assert.deepEqual(
      s.object({ name: s.string(), count: s.number() }).parse(realmPlain),
      { name: 'alice', count: 3 },
    );
    assert.deepEqual(s.record(s.unknown()).parse(realmPlain), { name: 'alice', count: 3 });

    // Cross-realm Date works in @IsDate() and is rejected by @IsObject()
    class EventDto {}
    IsDate()(EventDto.prototype, 'at');
    IsObject()(EventDto.prototype, 'meta');
    const okEvent = plainToInstance(EventDto, { at: realmDate, meta: realmPlain });
    assert.deepEqual(validateSync(okEvent), []);
    const badEvent = plainToInstance(EventDto, { at: spoofedDate, meta: realmDate });
    assert.equal(validateSync(badEvent).length, 2);

    // Genuine Temporal built-in objects are preserved verbatim rather than flattened to `{}` (typestack/class-transformer#1858),
    // while spoofed `Symbol.toStringTag` plain objects are rejected as non-Temporal.
    const hadNativeTemporal = Object.hasOwn(globalThis, 'Temporal');
    const prevTemporalDesc = Object.getOwnPropertyDescriptor(globalThis, 'Temporal');
    class FakeTemporalInstant {
      #ms;
      constructor(ms) {
        this.#ms = ms;
      }
      get epochMilliseconds() {
        return this.#ms;
      }
      get [Symbol.toStringTag]() {
        return 'Temporal.Instant';
      }
      toString() {
        return new Date(this.#ms).toISOString();
      }
    }
    try {
      if (!hadNativeTemporal) {
        Object.defineProperty(globalThis, 'Temporal', {
          value: { Instant: FakeTemporalInstant },
          configurable: true,
          writable: true,
        });
      }
      const realTemporal = hadNativeTemporal
        ? globalThis.Temporal.Instant.fromEpochMilliseconds(1700000000000)
        : new FakeTemporalInstant(1700000000000);
      class TemporalHolderDto {}
      Expose()(TemporalHolderDto.prototype, 'createdAt');
      const tInst = plainToInstance(TemporalHolderDto, { createdAt: realTemporal });
      assert.equal(tInst.createdAt, realTemporal);
      const tPlain = instanceToPlain(tInst);
      assert.equal(tPlain.createdAt, realTemporal);
      assert.equal(s.object({}).safeParse(realTemporal).ok, false);

      // Spoofed tag object without genuine Temporal prototype is NOT treated as Temporal
      const spoofedTemporal = Object.create({ [Symbol.toStringTag]: 'Temporal.Instant', epochMilliseconds: 1700000000000 });
      const spoofPlain = instanceToPlain(plainToInstance(TemporalHolderDto, { createdAt: spoofedTemporal }));
      assert.notEqual(spoofPlain.createdAt, spoofedTemporal);
    } finally {
      if (!hadNativeTemporal) {
        delete globalThis.Temporal;
      } else if (prevTemporalDesc) {
        Object.defineProperty(globalThis, 'Temporal', prevTemporalDesc);
      }
    }
  });

  // -------------------------------------------------------------------------
  // 5. Fail-Fast NaN & Invalid Bounds in Schema Builders and Decorators
  //    Refs: open-circle/valibot#157, typestack/class-validator#2692
  // -------------------------------------------------------------------------
  it('throws RangeError on NaN or invalid negative/inverted bounds in builders and decorators (open-circle/valibot#157, typestack/class-validator#2692)', () => {
    assert.throws(() => s.number().min(Number.NaN), RangeError);
    assert.throws(() => s.number().max(Number.NaN), RangeError);
    assert.throws(() => s.string().min(Number.NaN), RangeError);
    assert.throws(() => s.string().min(-1), RangeError);
    assert.throws(() => s.string().max(Number.POSITIVE_INFINITY), RangeError);
    assert.throws(() => s.string().length(-2), RangeError);
    assert.throws(() => s.array(s.string()).min(Number.NaN), RangeError);
    assert.throws(() => s.array(s.string()).max(-1), RangeError);
    assert.throws(() => s.array(s.string()).length(Number.POSITIVE_INFINITY), RangeError);

    assert.throws(() => Min(Number.NaN), RangeError);
    assert.throws(() => Max(Number.NaN), RangeError);
    assert.throws(() => MinLength(Number.NaN), RangeError);
    assert.throws(() => MinLength(-1), RangeError);
    assert.throws(() => MaxLength(Number.POSITIVE_INFINITY), RangeError);
    assert.throws(() => Length(-1, 5), RangeError);
    assert.throws(() => Length(5, 2), RangeError);
    assert.throws(() => ArrayMinSize(-1), RangeError);
    assert.throws(() => ArrayMaxSize(Number.NaN), RangeError);
  });

  // -------------------------------------------------------------------------
  // 6. Prototype-Pollution-Safe Default Cloning & Safe Record Key Coercion
  //    Refs: colinhacks/zod#6770, colinhacks/zod#6760
  // -------------------------------------------------------------------------
  it('strips prototype-pollution keys from cloned defaults and handles unstringifiable record keys without crashing safeParse (colinhacks/zod#6770, colinhacks/zod#6760)', () => {
    // colinhacks/zod#6770 + prototype-pollution invariant on static defaults
    const pollutedDefault = JSON.parse('{"tags":["a"],"__proto__":{"polluted":true},"constructor":{"bad":1}}');
    const schema = s.object({
      cfg: s.unknown().default(pollutedDefault),
      at: s.date().default(new Date('2026-01-01T00:00:00Z')),
    });

    const first = schema.parse({});
    assert.equal(Object.prototype.hasOwnProperty.call(first.cfg, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(first.cfg, 'constructor'), false);
    assert.equal(/** @type {any} */ ({}).polluted, undefined);

    first.cfg.tags.push('mutated');
    first.at.setUTCFullYear(1999);
    const second = schema.parse({});
    assert.deepEqual(second.cfg.tags, ['a']);
    assert.equal(second.at.getUTCFullYear(), 2026);

    // colinhacks/zod#6760 — key transform returning __proto__ (via toString) or unstringifiable null-proto object
    const keyReturningProto = s.record(
      s.string().transform(() => ({ toString: () => '__proto__' })),
      s.number(),
    );
    const protoKeyRes = keyReturningProto.safeParse({ ok: 1 });
    assert.equal(protoKeyRes.ok, false);
    assert.equal(protoKeyRes.issues[0].code, 'forbidden_key');

    const keyReturningNullProto = s.record(
      s.string().transform(() => Object.create(null)),
      s.number(),
    );
    const nullProtoKeyRes = keyReturningNullProto.safeParse({ ok: 1 });
    assert.equal(nullProtoKeyRes.ok, false);
    assert.equal(nullProtoKeyRes.issues[0].code, 'invalid_type');
  });

  // -------------------------------------------------------------------------
  // 7. Sync Transform Promise Guards & Method/Getter Shadowing Prevention
  //    Refs: typestack/class-transformer#549, typestack/class-transformer#1854,
  //          typestack/class-transformer#1823, typestack/class-transformer#1862,
  //          typestack/class-validator#2709, typestack/class-validator#2703
  // -------------------------------------------------------------------------
  it('rejects async/callable-thenable transforms synchronously and prevents shadowing prototype methods/readonly getters (class-transformer#549, #1823, #1862; class-validator#2703, #2709)', () => {
    // Callable function thenable rejected by BaseSchema.transform()
    const callableThenable = Object.assign(() => {}, { then() {} });
    const fnTransform = s.string().transform(() => callableThenable);
    assert.throws(() => fnTransform.safeParse('hi'), TypeError);

    // Async @Transform() throws synchronously in plainToInstance() and instanceToPlain()
    class AsyncToClassDto {}
    Transform(async ({ value }) => String(value).toUpperCase())(AsyncToClassDto.prototype, 'name');
    assert.throws(
      () => plainToInstance(AsyncToClassDto, { name: 'alice' }),
      (err) => err instanceof TypeError && /synchronous/.test(err.message),
    );

    class AsyncToPlainDto {}
    Transform(async ({ value }) => value, { toPlainOnly: true })(AsyncToPlainDto.prototype, 'name');
    const aInst = new AsyncToPlainDto();
    aInst.name = 'alice';
    assert.throws(
      () => instanceToPlain(aInst),
      (err) => err instanceof TypeError && /synchronous/.test(err.message),
    );

    // Prototype method & inherited read-only getter cannot be shadowed by non-whitelisted plainToInstance (class-transformer#1823, #1862)
    class BaseAuthDto {
      get roleLabel() {
        return 'viewer';
      }
      isAdmin() {
        return false;
      }
    }
    class UserAuthDto extends BaseAuthDto {}
    IsString()(UserAuthDto.prototype, 'name');

    const hydrated = plainToInstance(UserAuthDto, {
      name: 'bob',
      isAdmin: () => true,
      roleLabel: 'superadmin',
      toString: 'hijacked',
      extraSafe: 42,
    });
    assert.equal(hydrated.name, 'bob');
    assert.equal(hydrated.isAdmin(), false);
    assert.equal(hydrated.roleLabel, 'viewer');
    assert.equal(typeof hydrated.toString, 'function');
    assert.equal(hydrated.extraSafe, 42);

    // And under forbidNonWhitelisted: true, those keys are explicitly rejected (class-validator#2709, class-transformer#1862)
    assert.throws(
      () =>
        plainToInstance(
          UserAuthDto,
          { name: 'bob', hasOwnProperty: 'evil', isAdmin: true },
          { whitelist: true, forbidNonWhitelisted: true },
        ),
      (err) =>
        err instanceof SchemaValidationError &&
        err.issues.some((i) => i.path[0] === 'hasOwnProperty' && i.code === 'whitelistValidation') &&
        err.issues.some((i) => i.path[0] === 'isAdmin' && i.code === 'whitelistValidation'),
    );

    // Explicitly decorated DTO properties named toString / hasOwnProperty still validate cleanly (class-validator#2703)
    class ProtoNamedPropDto {}
    IsString()(ProtoNamedPropDto.prototype, 'toString');
    IsString()(ProtoNamedPropDto.prototype, 'hasOwnProperty');
    const validProtoProp = plainToInstance(ProtoNamedPropDto, { toString: 'ok', hasOwnProperty: 'yes' });
    assert.deepEqual(validateSync(validProtoProp), []);
    const badProtoProp = plainToInstance(ProtoNamedPropDto, { toString: 123, hasOwnProperty: 456 });
    assert.deepEqual(
      validateSync(badProtoProp).map((e) => e.property),
      ['toString', 'hasOwnProperty'],
    );
  });

  // -------------------------------------------------------------------------
  // 8. Standard Schema v1 Defensive Result Normalization & Empty-Key Error Paths
  //    Refs: open-circle/valibot#1698, colinhacks/zod#6070
  // -------------------------------------------------------------------------
  it('defensively normalizes malformed Standard Schema v1 results and formats empty-key error paths cleanly (open-circle/valibot#1698, colinhacks/zod#6070)', () => {
    // Malformed issues array containing null does not throw
    const malformedIssueSchema = {
      '~standard': { version: 1, vendor: 'third-party', validate: () => ({ issues: [null] }) },
    };
    const r1 = validateStandardSchema(malformedIssueSchema, 'x');
    assert.equal(r1.ok, false);
    assert.equal(r1.issues.length, 1);
    assert.equal(r1.issues[0].message, 'Invalid input');

    // Empty issues array still reports a non-empty failure issue list
    const emptyIssuesSchema = {
      '~standard': { version: 1, vendor: 'third-party', validate: () => ({ issues: [] }) },
    };
    const r2 = validateStandardSchema(emptyIssuesSchema, 'x');
    assert.equal(r2.ok, false);
    assert.equal(r2.issues.length, 1);

    // Non-array issues field or missing `value` key fails closed instead of returning { ok: true, data: undefined }
    const nonArrayIssuesSchema = {
      '~standard': { version: 1, vendor: 'third-party', validate: () => ({ issues: 'broken' }) },
    };
    assert.equal(validateStandardSchema(nonArrayIssuesSchema, 'x').ok, false);

    const missingValueSchema = {
      '~standard': { version: 1, vendor: 'third-party', validate: () => ({}) },
    };
    assert.equal(validateStandardSchema(missingValueSchema, 'x').ok, false);

    // Valid `{ value: undefined }` still succeeds
    const undefValueSchema = {
      '~standard': { version: 1, vendor: 'third-party', validate: () => ({ value: undefined }) },
    };
    assert.deepEqual(validateStandardSchema(undefValueSchema, undefined), { ok: true, data: undefined });

    // SchemaValidationError constructor handles null issue entries gracefully
    const err = new SchemaValidationError([null, { path: [''], code: 'custom', message: 'empty key error' }]);
    assert.equal(err.issues.length, 2);
    assert.match(err.message, /"": empty key error/);

    // Nested empty key path remains distinct from root-level key (open-circle/valibot#1698)
    const nestedEmpty = new SchemaValidationError([
      { path: ['', 'leaf'], code: 'custom', message: 'nested empty' },
      { path: ['leaf'], code: 'custom', message: 'direct leaf' },
    ]);
    assert.match(nestedEmpty.message, /\.leaf: nested empty/);
    assert.match(nestedEmpty.message, /; leaf: direct leaf/);
  });

  // -------------------------------------------------------------------------
  // 9. Cycle-Safe Self-Referencing & Mutually Recursive `classToSchema()` Introspection
  //    Refs: colinhacks/zod#6822, colinhacks/zod#6027
  // -------------------------------------------------------------------------
  it('emits valid JSON Schema $ref/$defs and populated cyclic shapes for self-referencing and mutually recursive DTOs (colinhacks/zod#6822, colinhacks/zod#6027)', () => {
    class RecursiveNodeDto {}
    IsString()(RecursiveNodeDto.prototype, 'id');
    IsOptional()(RecursiveNodeDto.prototype, 'next');
    IsNullable()(RecursiveNodeDto.prototype, 'next');
    ValidateNested()(RecursiveNodeDto.prototype, 'next');
    Type(() => RecursiveNodeDto)(RecursiveNodeDto.prototype, 'next');
    IsOptional()(RecursiveNodeDto.prototype, 'children');
    ValidateNested({ each: true })(RecursiveNodeDto.prototype, 'children');
    Type(() => RecursiveNodeDto)(RecursiveNodeDto.prototype, 'children');

    const nodeSchema = classToSchema(RecursiveNodeDto);

    // Self-reference points to the real populated ClassObjectSchema (not an empty placeholder `{}`)
    assert.equal(nodeSchema.shape.next.unwrap().unwrap(), nodeSchema);
    assert.deepEqual(nodeSchema.keyof().values, ['id', 'next', 'children']);

    // Root recursive DTO emits JSON Schema 2020-12 `{ $ref: '#' }`
    const rootJs = nodeSchema.toJsonSchema({ includeSchema: true });
    assert.equal(rootJs.$schema, 'https://json-schema.org/draft/2020-12/schema');
    assert.deepEqual(rootJs.properties.next, { anyOf: [{ $ref: '#' }, { type: 'null' }] });
    assert.deepEqual(rootJs.properties.children, { type: 'array', items: { $ref: '#' } });
    assert.doesNotThrow(() => JSON.stringify(rootJs));

    // describeSchema() terminates cleanly with circular metadata
    const rootDesc = nodeSchema.describeSchema();
    assert.equal(rootDesc.fields.next.circular, true);
    assert.equal(rootDesc.fields.next.ref, 'RecursiveNodeDto');
    assert.equal(rootDesc.fields.next.optional, true);
    assert.equal(rootDesc.fields.next.nullable, true);
    assert.equal(rootDesc.fields.children.item.circular, true);
    assert.doesNotThrow(() => JSON.stringify(rootDesc));

    // Nested recursive DTO inside a wrapper emits `$defs` + `#/$defs/<Name>`
    class WrapperDto {}
    ValidateNested()(WrapperDto.prototype, 'root');
    Type(() => RecursiveNodeDto)(WrapperDto.prototype, 'root');

    const wrapperSchema = classToSchema(WrapperDto);
    const wrapperJs = wrapperSchema.toJsonSchema();
    assert.deepEqual(wrapperJs.properties.root, { $ref: '#/$defs/RecursiveNodeDto' });
    assert.ok(wrapperJs.$defs && wrapperJs.$defs.RecursiveNodeDto);
    assert.deepEqual(wrapperJs.$defs.RecursiveNodeDto.properties.children, {
      type: 'array',
      items: { $ref: '#/$defs/RecursiveNodeDto' },
    });

    // Recursive ClassObjectSchema wrapped inside non-ClassObjectSchema anchors $defs at the document root
    const wrappedInObjJs = s.object({ node: nodeSchema }).toJsonSchema({ includeSchema: true });
    assert.equal(wrappedInObjJs.$schema, 'https://json-schema.org/draft/2020-12/schema');
    assert.deepEqual(wrappedInObjJs.properties.node, { $ref: '#/$defs/RecursiveNodeDto' });
    assert.ok(wrappedInObjJs.$defs && wrappedInObjJs.$defs.RecursiveNodeDto);
    assert.deepEqual(wrappedInObjJs.$defs.RecursiveNodeDto.properties.next, {
      anyOf: [{ $ref: '#/$defs/RecursiveNodeDto' }, { type: 'null' }],
    });

    const wrappedInArrJs = s.array(nodeSchema).toJsonSchema();
    assert.deepEqual(wrappedInArrJs.items, { $ref: '#/$defs/RecursiveNodeDto' });
    assert.ok(wrappedInArrJs.$defs && wrappedInArrJs.$defs.RecursiveNodeDto);
    assert.deepEqual(wrappedInArrJs.$defs.RecursiveNodeDto.properties.children, {
      type: 'array',
      items: { $ref: '#/$defs/RecursiveNodeDto' },
    });

    const wrappedWrapperJs = s.object({ w: wrapperSchema }).toJsonSchema();
    assert.equal('$defs' in wrappedWrapperJs.properties.w, false);
    assert.deepEqual(wrappedWrapperJs.properties.w.properties.root, {
      $ref: '#/$defs/RecursiveNodeDto',
    });
    assert.ok(wrappedWrapperJs.$defs && wrappedWrapperJs.$defs.RecursiveNodeDto);

    const nullableRootJs = nodeSchema.nullable().toJsonSchema();
    assert.deepEqual(nullableRootJs.anyOf, [{ $ref: '#/$defs/RecursiveNodeDto' }, { type: 'null' }]);
    assert.ok(nullableRootJs.$defs && nullableRootJs.$defs.RecursiveNodeDto);

    // Mutually recursive DTOs A <-> B also terminate cleanly
    class MutualADto {}
    class MutualBDto {}
    IsString()(MutualADto.prototype, 'a');
    IsOptional()(MutualADto.prototype, 'b');
    ValidateNested()(MutualADto.prototype, 'b');
    Type(() => MutualBDto)(MutualADto.prototype, 'b');
    IsString()(MutualBDto.prototype, 'b');
    IsOptional()(MutualBDto.prototype, 'a');
    ValidateNested()(MutualBDto.prototype, 'a');
    Type(() => MutualADto)(MutualBDto.prototype, 'a');

    const mutualSchema = classToSchema(MutualADto);
    const mutualJs = mutualSchema.toJsonSchema();
    assert.deepEqual(mutualJs.properties.b.properties.a, { $ref: '#' });
    assert.equal(
      mutualSchema.parse({ a: '1', b: { b: '2', a: { a: '3' } } }).b.a.a,
      '3',
    );
  });

  // -------------------------------------------------------------------------
  // [M-8] cloneDefaultValue() strips own __proto__/constructor/prototype keys
  //       on non-plain default objects instead of preserving them via structuredClone
  // -------------------------------------------------------------------------
  it('[M-8] cloneDefaultValue() strips own __proto__/constructor/prototype keys on non-plain defaults while preserving binary views', () => {
    class CustomDefault {
      constructor() {
        this.safe = 'ok';
        this.nested = { ok: 1 };
        Object.defineProperty(this, '__proto__', {
          value: { polluted: true },
          enumerable: true,
          writable: true,
          configurable: true,
        });
        Object.defineProperty(this, 'constructor', {
          value: { prototype: { hacked: true } },
          enumerable: true,
          writable: true,
          configurable: true,
        });
        Object.defineProperty(this, 'prototype', {
          value: { evil: true },
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }

    const customDefaultSchema = s.unknown().default(new CustomDefault());
    const cloned1 = customDefaultSchema.parse(undefined);
    const cloned2 = customDefaultSchema.parse(undefined);
    assert.equal(cloned1.safe, 'ok');
    assert.deepEqual(cloned1.nested, { ok: 1 });
    assert.notEqual(cloned1.nested, cloned2.nested, 'nested objects in cloned default must not share references');
    assert.equal(Object.hasOwn(cloned1, '__proto__'), false);
    assert.equal(Object.hasOwn(cloned1, 'constructor'), false);
    assert.equal(Object.hasOwn(cloned1, 'prototype'), false);
    assert.equal(/** @type {any} */ ({}).polluted, undefined);
    assert.equal(/** @type {any} */ ({}).hacked, undefined);

    // Non-plain Object.create(proto) with own forbidden keys + cyclic reference is cloned safely
    const protoObj = Object.create({ inherited: true });
    protoObj.label = 'v1';
    protoObj.self = protoObj;
    Object.defineProperty(protoObj, '__proto__', {
      value: { pwned: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const cyclicDefaultSchema = s.unknown().default(protoObj);
    const cyclicCloned = cyclicDefaultSchema.parse(undefined);
    assert.equal(cyclicCloned.label, 'v1');
    assert.equal(cyclicCloned.self, cyclicCloned);
    assert.equal(Object.hasOwn(cyclicCloned, '__proto__'), false);

    // Binary/typed view defaults (Uint8Array / ArrayBuffer) still clone cleanly into independent buffers
    const bytesDefault = new Uint8Array([1, 2, 3, 4]);
    const bytesSchema = s.unknown().default(bytesDefault);
    const b1 = bytesSchema.parse(undefined);
    const b2 = bytesSchema.parse(undefined);
    assert.ok(b1 instanceof Uint8Array);
    assert.deepEqual(Array.from(b1), [1, 2, 3, 4]);
    b1[0] = 99;
    assert.equal(b2[0], 1);
    assert.equal(bytesDefault[0], 1);

    const abDefault = new Uint8Array([7, 8, 9]).buffer;
    const abSchema = s.unknown().default(abDefault);
    const ab1 = abSchema.parse(undefined);
    assert.ok(ab1 instanceof ArrayBuffer);
    assert.notEqual(ab1, abDefault);
    assert.deepEqual(Array.from(new Uint8Array(ab1)), [7, 8, 9]);
  });

  // -------------------------------------------------------------------------
  // [L-3] isValidUrl() accepts scheme-less hosts when require_protocol: false
  //       and 'http' is omitted from protocols (synthesizing first hierarchical scheme)
  // -------------------------------------------------------------------------
  it('[L-3] isValidUrl() synthesizes the first hierarchical allowed protocol when require_protocol: false and http is excluded', () => {
    const httpsOnly = s.string().url({ protocols: ['https'], require_protocol: false });
    assert.equal(httpsOnly.safeParse('example.com').ok, true);
    assert.equal(httpsOnly.safeParse('example.com:8443/api/v1?q=1').ok, true);
    assert.equal(httpsOnly.safeParse('https://example.com/api').ok, true);
    assert.equal(httpsOnly.safeParse('http://example.com/api').ok, false);
    assert.equal(httpsOnly.safeParse('example.com\\@evil.com').ok, false);
    assert.equal(httpsOnly.safeParse('/relative/path').ok, false);

    const wssOnly = s.string().url({ protocols: ['wss'], require_protocol: false });
    assert.equal(wssOnly.safeParse('live.nulweld.dev/ws').ok, true);
    assert.equal(wssOnly.safeParse('wss://live.nulweld.dev/ws').ok, true);
    assert.equal(wssOnly.safeParse('ws://live.nulweld.dev/ws').ok, false);
    assert.equal(wssOnly.safeParse('http://live.nulweld.dev/ws').ok, false);

    const ftpOnly = s.string().url({ protocols: ['ftp'], require_protocol: false });
    assert.equal(ftpOnly.safeParse('files.example.com/archive.zip').ok, true);
    assert.equal(ftpOnly.safeParse('http://files.example.com/archive.zip').ok, false);

    // Non-hierarchical-only protocol allowlist rejects scheme-less hosts while still accepting explicit mailto:
    const mailtoOnly = s.string().url({ protocols: ['mailto'], require_protocol: false });
    assert.equal(mailtoOnly.safeParse('example.com').ok, false);
    assert.equal(mailtoOnly.safeParse('mailto:ops@nulweld.dev').ok, true);

    // Mixed non-hierarchical + hierarchical picks the first hierarchical scheme
    const mixed = s.string().url({ protocols: ['mailto', 'https'], require_protocol: false });
    assert.equal(mixed.safeParse('example.com/docs').ok, true);
    assert.equal(mixed.safeParse('mailto:ops@nulweld.dev').ok, true);
    assert.equal(mixed.safeParse('http://example.com/docs').ok, false);

    // @IsUrl decorator mirrors identical behavior
    class WsEndpointDto {}
    IsUrl({ protocols: ['wss'], require_protocol: false })(WsEndpointDto.prototype, 'endpoint');
    const wsDtoSchema = classToSchema(WsEndpointDto);
    assert.equal(wsDtoSchema.safeParse({ endpoint: 'stream.nulweld.dev:8443/events' }).ok, true);
    assert.equal(wsDtoSchema.safeParse({ endpoint: 'http://stream.nulweld.dev/events' }).ok, false);
  });
});
