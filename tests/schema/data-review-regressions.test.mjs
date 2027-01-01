// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  s,
  Expose,
  Exclude,
  Transform,
  Type,
  classToSchema,
  validateSync,
  plainToInstance,
  instanceToPlain,
  SchemaValidationError,
} from '../../packages/schema/index.js';
import { isTemporalObject } from '../../packages/schema/compat.js';

describe('@nulweld/schema — Review Regressions ([M-5], [M-6])', () => {
  it('[M-5] blocks Symbol.toStringTag spoofing of isTemporalObject() from bypassing stripForbiddenKeysDeep() and @Exclude()', () => {
    // 1. Plain/null-proto/custom-proto spoofed Temporal objects are rejected when globalThis.Temporal is absent
    const hadNativeTemporal = Object.hasOwn(globalThis, 'Temporal');
    const prevTemporalDesc = Object.getOwnPropertyDescriptor(globalThis, 'Temporal');

    try {
      if (hadNativeTemporal) {
        delete /** @type {any} */ (globalThis).Temporal;
      }

      const plainSpoof = { [Symbol.toStringTag]: 'Temporal.Instant', epochMilliseconds: 1700000000000 };
      const nullProtoSpoof = Object.assign(Object.create(null), {
        [Symbol.toStringTag]: 'Temporal.PlainDate',
      });
      const customProtoSpoof = Object.create({ [Symbol.toStringTag]: 'Temporal.Instant' });

      assert.equal(isTemporalObject(plainSpoof), false);
      assert.equal(isTemporalObject(nullProtoSpoof), false);
      assert.equal(isTemporalObject(customProtoSpoof), false);

      // 2. Spoofed Temporal tag CANNOT bypass stripForbiddenKeysDeep() during plainToInstance()
      class PayloadHolderDto {}
      Expose()(PayloadHolderDto.prototype, 'payload');

      const poisonedSpoof = Object.create({ [Symbol.toStringTag]: 'Temporal.Instant' });
      poisonedSpoof.safe = 'ok';
      Object.defineProperty(poisonedSpoof, '__proto__', {
        value: { polluted: true },
        enumerable: true,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(poisonedSpoof, 'constructor', {
        value: { prototype: { hacked: true } },
        enumerable: true,
        writable: true,
        configurable: true,
      });

      const hydrated = plainToInstance(PayloadHolderDto, { payload: poisonedSpoof });
      assert.notEqual(hydrated.payload, poisonedSpoof);
      assert.equal(hydrated.payload.safe, 'ok');
      assert.equal(Object.hasOwn(hydrated.payload, '__proto__'), false);
      assert.equal(Object.hasOwn(hydrated.payload, 'constructor'), false);
      assert.equal(/** @type {any} */ ({}).polluted, undefined);

      // Even a real Date with an own enumerable __proto__ must NOT skip stripForbiddenKeysDeep()
      const poisonedDate = new Date('2026-06-15T00:00:00.000Z');
      Object.defineProperty(poisonedDate, '__proto__', {
        value: { datePolluted: true },
        enumerable: true,
        writable: true,
        configurable: true,
      });
      const hydratedDateHolder = plainToInstance(PayloadHolderDto, { payload: poisonedDate });
      assert.ok(hydratedDateHolder.payload instanceof Date);
      assert.notEqual(hydratedDateHolder.payload, poisonedDate);
      assert.equal(Object.hasOwn(hydratedDateHolder.payload, '__proto__'), false);
      assert.equal(hydratedDateHolder.payload.toISOString(), '2026-06-15T00:00:00.000Z');

      // 3. DTO class spoofing Symbol.toStringTag CANNOT bypass @Exclude() in instanceToPlain()
      class SpoofedSecretDto {
        username = 'alice';
        passwordHash = 'super-secret-hash';
        get [Symbol.toStringTag]() {
          return 'Temporal.Instant';
        }
      }
      Expose()(SpoofedSecretDto.prototype, 'username');
      Exclude()(SpoofedSecretDto.prototype, 'passwordHash');

      const userDto = new SpoofedSecretDto();
      const plainUser = instanceToPlain(userDto);
      assert.deepEqual(plainUser, { username: 'alice' });
      assert.equal('passwordHash' in plainUser, false);

      // Also verify nested inside an outer DTO and with own Symbol.toStringTag
      const ownTagUser = new SpoofedSecretDto();
      Object.defineProperty(ownTagUser, Symbol.toStringTag, {
        value: 'Temporal.PlainDate',
        configurable: true,
      });
      class WrapperDto {}
      Expose()(WrapperDto.prototype, 'user');
      const wrapped = new WrapperDto();
      /** @type {any} */ (wrapped).user = ownTagUser;
      const wrappedPlain = instanceToPlain(wrapped);
      assert.deepEqual(wrappedPlain, { user: { username: 'alice' } });
      assert.equal('passwordHash' in wrappedPlain.user, false);

      // 4. When globalThis.Temporal IS present, only genuine built-in prototype instances
      //    (without own Symbol.toStringTag and passing brand checks) are accepted.
      class BrandedTemporalInstant {
        #ms;
        constructor(ms) {
          this.#ms = ms;
        }
        get [Symbol.toStringTag]() {
          return 'Temporal.Instant';
        }
        toString() {
          // Throws TypeError if receiver lacks #ms private brand (like real Temporal internal slots)
          return new Date(this.#ms).toISOString();
        }
      }
      Object.defineProperty(globalThis, 'Temporal', {
        value: { Instant: BrandedTemporalInstant },
        configurable: true,
        writable: true,
      });

      const realInstant = new BrandedTemporalInstant(1700000000000);
      assert.equal(isTemporalObject(realInstant), true);
      assert.equal(s.object({}).safeParse(realInstant).ok, false);

      // Forged Object.create(Temporal.Instant.prototype) fails brand check -> false
      const forgedProtoInstant = Object.create(BrandedTemporalInstant.prototype);
      assert.equal(isTemporalObject(forgedProtoInstant), false);

      // Own Symbol.toStringTag on an otherwise genuine instance is rejected -> false
      const ownTagInstant = new BrandedTemporalInstant(1700000000000);
      Object.defineProperty(ownTagInstant, Symbol.toStringTag, {
        value: 'Temporal.Instant',
        configurable: true,
      });
      assert.equal(isTemporalObject(ownTagInstant), false);

      // Plain / null-proto / DTO class remain rejected even when globalThis.Temporal exists
      assert.equal(isTemporalObject(plainSpoof), false);
      assert.equal(isTemporalObject(nullProtoSpoof), false);
      assert.equal(isTemporalObject(userDto), false);
      assert.deepEqual(instanceToPlain(userDto), { username: 'alice' });
    } finally {
      if (hadNativeTemporal && prevTemporalDesc) {
        Object.defineProperty(globalThis, 'Temporal', prevTemporalDesc);
      } else {
        delete /** @type {any} */ (globalThis).Temporal;
      }
    }
  });

  it('[M-6] stripForbiddenKeysDeep() handles huge sparse arrays in O(populated) time without OOM and enforces MAX_GRAPH_NODES', () => {
    class SparseHolderDto {}
    Expose()(SparseHolderDto.prototype, 'items');

    // Sparse array with length 50,000,001 and only 2 populated entries + own forbidden key
    /** @type {any[]} */
    const sparse = [];
    sparse[50_000_000] = JSON.parse('{"safe":"tail","__proto__":{"polluted":true}}');
    sparse[12] = JSON.parse('{"safe":"mid","constructor":{"bad":1}}');
    Object.defineProperty(sparse, '__proto__', {
      value: { arrayPolluted: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    sparse.length = 60_000_000;

    const startMs = performance.now();
    const inst = plainToInstance(SparseHolderDto, { items: sparse });
    const elapsedMs = performance.now() - startMs;

    assert.ok(elapsedMs < 500, `Expected sparse-array stripping to finish quickly, took ${elapsedMs.toFixed(1)}ms`);
    assert.ok(Array.isArray(inst.items));
    assert.equal(inst.items.length, 60_000_000);
    assert.deepEqual(Object.keys(inst.items), ['12', '50000000']);
    assert.equal(0 in inst.items, false, 'Sparse holes must not be materialized into dense slots');
    assert.equal(Object.hasOwn(inst.items, '__proto__'), false);
    assert.deepEqual(inst.items[12], { safe: 'mid' });
    assert.equal(Object.hasOwn(inst.items[12], 'constructor'), false);
    assert.deepEqual(inst.items[50_000_000], { safe: 'tail' });
    assert.equal(Object.hasOwn(inst.items[50_000_000], '__proto__'), false);
    assert.equal(/** @type {any} */ ({}).polluted, undefined);
    assert.equal(/** @type {any} */ ({}).arrayPolluted, undefined);

    // Budget bound: wide graph exceeding MAX_GRAPH_NODES (100,000) fails closed with max_complexity
    // Split across two sibling properties so each scan/strip stays under a single call if unshared,
    // verifying shared budget enforcement across plainToInstance().
    const half = Array.from({ length: 55_000 }, () => ({}));
    half.push(JSON.parse('{"__proto__":{"x":1}}'));
    class WideDto {}
    Expose()(WideDto.prototype, 'a');
    Expose()(WideDto.prototype, 'b');

    assert.throws(
      () => plainToInstance(WideDto, { a: half, b: Array.from({ length: 55_000 }, () => ({})) }),
      (err) => {
        assert.ok(err instanceof SchemaValidationError);
        assert.equal(err.issues[0].code, 'max_complexity');
        return true;
      },
    );
  });

  it('[M-3] detects forbidden keys inside Map/Set containers (incl. @Transform) and preserves native internal slots when stripping', () => {
    class ContainerDto {}
    Expose()(ContainerDto.prototype, 'data');

    class JsonToMapDto {}
    Expose()(JsonToMapDto.prototype, 'entries');
    Transform(({ value }) => {
      if (typeof value === 'string') {
        return new Map(Object.entries(JSON.parse(value)));
      }
      return value;
    })(JsonToMapDto.prototype, 'entries');

    const schema = classToSchema(ContainerDto);
    const transformSchema = classToSchema(JsonToMapDto);

    // 1. __proto__ inside Map key
    const mapBadKey = new Map([[JSON.parse('{"__proto__":{"m3Polluted":true},"k":1}'), 'ok']]);
    const resMapKey = schema.safeParse({ data: mapBadKey });
    assert.equal(resMapKey.ok, false);
    assert.ok(resMapKey.issues.some((i) => i.code === 'forbidden_key'));

    const instMapKey = new ContainerDto();
    /** @type {any} */ (instMapKey).data = mapBadKey;
    const errsMapKey = validateSync(instMapKey);
    assert.ok(errsMapKey.length > 0, 'validateSync must reject __proto__ inside Map key');

    // 2. __proto__ inside Map value
    const mapBadVal = new Map([['item', JSON.parse('{"__proto__":{"m3Polluted":true},"v":2}')]]);
    const resMapVal = schema.safeParse({ data: mapBadVal });
    assert.equal(resMapVal.ok, false);
    assert.ok(resMapVal.issues.some((i) => i.code === 'forbidden_key'));

    const instMapVal = new ContainerDto();
    /** @type {any} */ (instMapVal).data = mapBadVal;
    const errsMapVal = validateSync(instMapVal);
    assert.ok(errsMapVal.length > 0, 'validateSync must reject __proto__ inside Map value');

    // 3. __proto__ inside Set entry
    const setBadEntry = new Set([JSON.parse('{"__proto__":{"m3Polluted":true},"s":3}')]);
    const resSetEntry = schema.safeParse({ data: setBadEntry });
    assert.equal(resSetEntry.ok, false);
    assert.ok(resSetEntry.issues.some((i) => i.code === 'forbidden_key'));

    const instSetEntry = new ContainerDto();
    /** @type {any} */ (instSetEntry).data = setBadEntry;
    const errsSetEntry = validateSync(instSetEntry);
    assert.ok(errsSetEntry.length > 0, 'validateSync must reject __proto__ inside Set entry');

    // 4. @Transform JSON -> Map carrying nested __proto__ must be rejected by classToSchema and validateSync
    const resTransform = transformSchema.safeParse({
      entries: '{"safe":{"ok":1},"evil":{"__proto__":{"m3Polluted":true}}}',
    });
    assert.equal(resTransform.ok, false, 'classToSchema must reject __proto__ created inside Map by @Transform');
    assert.ok(resTransform.issues.some((i) => i.code === 'forbidden_key'));

    const transformedInst = plainToInstance(JsonToMapDto, {
      entries: '{"evil":{"__proto__":{"m3Polluted":true}}}',
    });
    const errsTransform = validateSync(transformedInst);
    assert.ok(errsTransform.length > 0, 'validateSync must reject __proto__ inside transformed Map');

    // 5. Cyclic Map / Set without forbidden keys validate cleanly without infinite recursion
    const cyclicMap = new Map();
    cyclicMap.set('self', cyclicMap);
    const cyclicSet = new Set();
    cyclicSet.add(cyclicSet);
    assert.equal(schema.safeParse({ data: cyclicMap }).ok, true);
    assert.equal(schema.safeParse({ data: cyclicSet }).ok, true);

    // 6. Deeply nested Maps exceeding MAX_NESTING_DEPTH fail closed with max_depth
    /** @type {Map<any, any>} */
    let deepMap = new Map([['leaf', 1]]);
    for (let i = 0; i < 70; i++) {
      deepMap = new Map([['next', deepMap]]);
    }
    const resDeep = schema.safeParse({ data: deepMap });
    assert.equal(resDeep.ok, false);
    assert.ok(resDeep.issues.some((i) => i.code === 'max_depth'));

    // 7. plainToInstance() / stripForbiddenKeysDeep() preserves working internal slots on native built-ins
    //    carrying own __proto__ (and poisoned own constructor)
    /** @param {object} obj */
    const attachPoison = (obj) => {
      Object.defineProperty(obj, '__proto__', {
        value: { m3Polluted: true },
        enumerable: true,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(obj, 'constructor', {
        value: () => {
          throw new Error('Poisoned constructor must never be invoked');
        },
        enumerable: true,
        writable: true,
        configurable: true,
      });
      return obj;
    };

    // 7a. Map with own __proto__ + nested __proto__ in key & value
    const poisonedMap = attachPoison(
      new Map([
        [JSON.parse('{"id":1,"__proto__":{"bad":1}}'), JSON.parse('{"ok":true,"__proto__":{"bad":2}}')],
        ['plain', 'value'],
      ]),
    );
    const strippedMapHolder = plainToInstance(ContainerDto, { data: poisonedMap });
    assert.ok(strippedMapHolder.data instanceof Map);
    assert.notEqual(strippedMapHolder.data, poisonedMap);
    assert.equal(strippedMapHolder.data.size, 2);
    assert.equal(strippedMapHolder.data.get('plain'), 'value');
    assert.equal(Object.hasOwn(strippedMapHolder.data, '__proto__'), false);
    assert.equal(Object.hasOwn(strippedMapHolder.data, 'constructor'), false);
    const [[firstK, firstV]] = Array.from(strippedMapHolder.data.entries());
    assert.deepEqual(firstK, { id: 1 });
    assert.equal(Object.hasOwn(firstK, '__proto__'), false);
    assert.deepEqual(firstV, { ok: true });
    assert.equal(Object.hasOwn(firstV, '__proto__'), false);

    // 7b. Set with own __proto__ + nested __proto__ in entry
    const poisonedSet = attachPoison(
      new Set([JSON.parse('{"tag":"a","__proto__":{"bad":3}}'), 'clean']),
    );
    const strippedSetHolder = plainToInstance(ContainerDto, { data: poisonedSet });
    assert.ok(strippedSetHolder.data instanceof Set);
    assert.notEqual(strippedSetHolder.data, poisonedSet);
    assert.equal(strippedSetHolder.data.size, 2);
    assert.equal(strippedSetHolder.data.has('clean'), true);
    assert.equal(Object.hasOwn(strippedSetHolder.data, '__proto__'), false);
    const [setObj] = Array.from(strippedSetHolder.data.values());
    assert.deepEqual(setObj, { tag: 'a' });
    assert.equal(Object.hasOwn(setObj, '__proto__'), false);

    // 7c. Uint8Array, Buffer, DataView, ArrayBuffer, SharedArrayBuffer carrying own __proto__ + poisoned constructor
    const poisonedU8 = attachPoison(new Uint8Array([10, 20, 30, 40]).subarray(1, 4));
    const strippedU8 = plainToInstance(ContainerDto, { data: poisonedU8 }).data;
    assert.ok(strippedU8 instanceof Uint8Array);
    assert.equal(strippedU8.byteLength, 3);
    assert.deepEqual(Array.from(strippedU8), [20, 30, 40]);
    assert.equal(Object.hasOwn(strippedU8, '__proto__'), false);
    assert.equal(Object.hasOwn(strippedU8, 'constructor'), false);

    const poisonedBuf = attachPoison(Buffer.from('nulweld'));
    const strippedBuf = plainToInstance(ContainerDto, { data: poisonedBuf }).data;
    assert.equal(Buffer.isBuffer(strippedBuf), true);
    assert.equal(strippedBuf.byteLength, 7);
    assert.equal(strippedBuf.toString('utf8'), 'nulweld');
    assert.equal(Object.hasOwn(strippedBuf, '__proto__'), false);

    const dvBacking = new ArrayBuffer(8);
    new DataView(dvBacking).setUint32(4, 0xdeadbeef);
    const poisonedDv = attachPoison(new DataView(dvBacking, 4, 4));
    const strippedDv = plainToInstance(ContainerDto, { data: poisonedDv }).data;
    assert.ok(strippedDv instanceof DataView);
    assert.equal(strippedDv.byteLength, 4);
    assert.equal(strippedDv.getUint32(0), 0xdeadbeef);
    assert.equal(Object.hasOwn(strippedDv, '__proto__'), false);

    const rawAb = new Uint8Array([7, 8, 9]).buffer;
    const poisonedAb = attachPoison(rawAb);
    const strippedAb = plainToInstance(ContainerDto, { data: poisonedAb }).data;
    assert.ok(strippedAb instanceof ArrayBuffer);
    assert.equal(strippedAb.byteLength, 3);
    assert.deepEqual(Array.from(new Uint8Array(strippedAb)), [7, 8, 9]);
    assert.equal(Object.hasOwn(strippedAb, '__proto__'), false);

    if (typeof SharedArrayBuffer !== 'undefined') {
      const rawSab = new SharedArrayBuffer(4);
      new Uint8Array(rawSab).set([1, 2, 3, 4]);
      const poisonedSab = attachPoison(rawSab);
      const strippedSab = plainToInstance(ContainerDto, { data: poisonedSab }).data;
      assert.ok(strippedSab instanceof SharedArrayBuffer);
      assert.equal(strippedSab.byteLength, 4);
      assert.deepEqual(Array.from(new Uint8Array(strippedSab)), [1, 2, 3, 4]);
      assert.equal(Object.hasOwn(strippedSab, '__proto__'), false);
    }

    // 7d. URL and URLSearchParams carrying own __proto__
    const poisonedUrl = attachPoison(new URL('https://nulweld.dev/docs?tab=schema#top'));
    const strippedUrl = plainToInstance(ContainerDto, { data: poisonedUrl }).data;
    assert.ok(strippedUrl instanceof URL);
    assert.equal(strippedUrl.href, 'https://nulweld.dev/docs?tab=schema#top');
    assert.equal(strippedUrl.hostname, 'nulweld.dev');
    assert.equal(strippedUrl.searchParams.get('tab'), 'schema');
    assert.equal(Object.hasOwn(strippedUrl, '__proto__'), false);

    const poisonedParams = attachPoison(new URLSearchParams('a=1&b=2'));
    const strippedParams = plainToInstance(ContainerDto, { data: poisonedParams }).data;
    assert.ok(strippedParams instanceof URLSearchParams);
    assert.equal(strippedParams.size, 2);
    assert.equal(strippedParams.get('a'), '1');
    assert.equal(strippedParams.get('b'), '2');
    assert.equal(Object.hasOwn(strippedParams, '__proto__'), false);

    // 7e. TypeError carrying own __proto__ + poisoned cause
    const poisonedErr = attachPoison(
      new TypeError('bad input', { cause: JSON.parse('{"detail":"x","__proto__":{"bad":4}}') }),
    );
    const strippedErr = plainToInstance(ContainerDto, { data: poisonedErr }).data;
    assert.ok(strippedErr instanceof TypeError);
    assert.equal(strippedErr.message, 'bad input');
    assert.deepEqual(strippedErr.cause, { detail: 'x' });
    assert.equal(Object.hasOwn(strippedErr.cause, '__proto__'), false);
    assert.equal(Object.hasOwn(strippedErr, '__proto__'), false);

    assert.equal(/** @type {any} */ ({}).m3Polluted, undefined);
  });

  it('[L-5] convertWithTypeCtor() forwards _forbiddenStripBudget across nested @Type() DTO hydrations', () => {
    class NestedChildDto {}
    Expose()(NestedChildDto.prototype, 'payload');

    class NestedParentDto {}
    Expose()(NestedParentDto.prototype, 'items');
    Type(() => NestedChildDto)(NestedParentDto.prototype, 'items');

    // Small batch succeeds and strips __proto__
    const smallItems = [0, 1].map((i) => ({
      payload: Object.assign(JSON.parse('{"__proto__":{"l5Polluted":true}}'), {
        nodes: Array.from({ length: 5 }, (_, j) => ({ id: i * 10 + j })),
      }),
    }));
    const smallInst = plainToInstance(NestedParentDto, { items: smallItems });
    assert.equal(smallInst.items.length, 2);
    assert.ok(smallInst.items[0] instanceof NestedChildDto);
    assert.equal(Object.hasOwn(smallInst.items[0].payload, '__proto__'), false);
    assert.equal(smallInst.items[0].payload.nodes.length, 5);

    // Large batch: 40 nested @Type() children x 3,000 objects each = 120,000 > MAX_GRAPH_NODES (100,000).
    // Each payload has own __proto__ at root so findNestedForbiddenKey exits in 1 node per child
    // (total scan budget ~40 << 100,000), specifically exercising shared _forbiddenStripBudget!
    const largeItems = Array.from({ length: 40 }, () => {
      const payload = JSON.parse('{"__proto__":{"l5Polluted":true}}');
      payload.list = Array.from({ length: 3_000 }, () => ({ v: 1 }));
      return { payload };
    });

    assert.throws(
      () => plainToInstance(NestedParentDto, { items: largeItems }),
      (err) => {
        assert.ok(err instanceof SchemaValidationError);
        assert.equal(err.issues[0].code, 'max_complexity');
        return true;
      },
    );
    assert.equal(/** @type {any} */ ({}).l5Polluted, undefined);
  });
});
