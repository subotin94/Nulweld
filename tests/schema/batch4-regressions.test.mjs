import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { s, ValidateNested, IsString, Type, validate, plainToInstance } from '../../packages/schema/index.js';

describe('@nulweld/schema batch 4 regressions', () => {
  it('s.enum() reports a deep or cyclic input as an issue instead of overflowing the stack', () => {
    const schema = s.enum(['a', 'b']);
    const deep = {};
    let cursor = deep;
    for (let i = 0; i < 20000; i++) {
      cursor.x = {};
      cursor = cursor.x;
    }
    const cyclic = {};
    cyclic.self = cyclic;
    for (const input of [deep, cyclic, [cyclic]]) {
      const res = schema.safeParse(input);
      assert.equal(res.ok ?? res.success, false);
    }
    const long = schema.safeParse('z'.repeat(5000));
    const issues = long.issues ?? long.error?.issues;
    assert.ok(issues[0].message.length < 300, 'echoed input is truncated');
    const plain = schema.safeParse('c');
    assert.match((plain.issues ?? plain.error.issues)[0].message, /Expected one of "a", "b", received "c"/);
  });

  it('a transform that returns a Promise throws instead of reporting success with a pending value', async () => {
    const schema = s.string().transform(async (v) => `${v}!`);
    assert.throws(() => schema.safeParse('a'), /must be synchronous/);
    const rejecting = s.string().transform(() => Promise.reject(new Error('late')));
    assert.throws(() => rejecting.safeParse('a'), /must be synchronous/);
    await new Promise((resolve) => setImmediate(resolve)); // no unhandled rejection from `late`
    assert.equal(s.string().transform((v) => v.length).parse('abc'), 3);
  });

  it('@ValidateNested() without @Type() fails closed on plain nested input', async () => {
    class Child {
      name;
    }
    IsString()(Child.prototype, 'name');

    class Untyped {
      child;
    }
    ValidateNested()(Untyped.prototype, 'child');

    class Typed {
      child;
    }
    ValidateNested()(Typed.prototype, 'child');
    Type(() => Child)(Typed.prototype, 'child');

    const untyped = await validate(plainToInstance(Untyped, { child: { name: 5 } }));
    assert.equal(untyped.length, 1);
    assert.match(JSON.stringify(untyped), /@Type\(\(\) => NestedDto\)/);

    assert.equal((await validate(plainToInstance(Typed, { child: { name: 'ok' } }))).length, 0);
    assert.equal((await validate(plainToInstance(Typed, { child: { name: 5 } }))).length, 1);

    // A hand-built DTO instance needs no @Type.
    const manual = new Untyped();
    manual.child = Object.assign(new Child(), { name: 'ok' });
    assert.equal((await validate(manual)).length, 0);
  });
});
