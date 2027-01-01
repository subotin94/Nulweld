import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { compileTsx, transformJsx } from '../../packages/cli/tsx-compiler.mjs';

/** Transform JSX only (types preserved) so assertions can pin the exact emitted text. */
const jsx = (source) => transformJsx(source, { filename: 'case.tsx' });

/** Assert a source compiles end-to-end and its JSX was lowered to an `h(...)` call. */
function assertLowered(source, expectedCall = 'h("a", null)') {
  const out = jsx(source);
  assert.ok(out.includes(expectedCall), `expected ${expectedCall} in:\n${out}`);
  assert.ok(!/<\/?[a-z]+\s*\/?>/.test(out.replace(/<[A-Z][^>]*>/g, '')), `JSX left untransformed in:\n${out}`);
  const compiled = compileTsx(source, 'case.tsx');
  assert.ok(compiled.includes(expectedCall), `expected ${expectedCall} in compiled:\n${compiled}`);
}

describe('tsx-compiler — `return <JSX>` after a return-type annotation', () => {
  it('compiles the reported reproductions (return type ending in `]` or `>`)', () => {
    assert.equal(jsx('function f(): VNode[] { return <a/>; }'), 'function f(): VNode[] { return h("a", null); }');
    assert.equal(
      jsx('class A { render(): VNode<P> { return <div/>; } }'),
      'class A { render(): VNode<P> { return h("div", null); } }',
    );
    assert.equal(
      jsx('export function List(): VNode[] {\n return <li>a</li>;\n}'),
      'export function List(): VNode[] {\n return h("li", null, "a");\n}',
    );
    assert.equal(
      jsx('async function f(): Promise<VNode> { const x = await g(); return <div>{x}</div>; }'),
      'async function f(): Promise<VNode> { const x = await g(); return h("div", null, x); }',
    );
    for (const src of [
      'function f(): VNode[] { return <a/>; }',
      'class A { render(): VNode<P> { return <a/>; } }',
      'export function List(): VNode[] {\n return <a>a</a>;\n}',
      'async function f(): Promise<VNode> { const x = await g(); return <a>{x}</a>; }',
    ]) {
      assert.doesNotThrow(() => compileTsx(src, 'case.tsx'));
    }
  });

  it('compiles function declarations whose return type ends in a literal, tuple, object, generic or keyword type', () => {
    const returnTypes = [
      "'a'",
      '"a" | "b"',
      '1',
      '-1',
      '`a${string}`',
      '[A, B]',
      'readonly VNode[]',
      '{ a: 1 }',
      '{ a: 1 }[]',
      '(A | B)',
      'A | B[]',
      'A & B<C>',
      'T extends string ? A[] : B<C>',
      'typeof x',
      'typeof xs[0]',
      'keyof T',
      'void',
      'Map<string, VNode[]>',
      'Promise<Array<VNode>>',
      'Promise<Array<Array<VNode>>>',
      'Array<() => void>',
      '(a: A) => B[]',
    ];
    for (const type of returnTypes) {
      assertLowered(`function f<T>(): ${type} { return <a/>; }`);
      assertLowered(`export default async function <T>(p: P[], q: Q<R>): ${type} {\n  return <a/>;\n}`);
    }
  });

  it('compiles methods, getters, optional/static/async/generic methods and object-literal methods', () => {
    assertLowered('class A { render(): VNode[] { return <a/>; } }');
    assertLowered('class A { get view(): VNode[] { return <a/>; } }');
    assertLowered('class A { render?(): VNode[] { return <a/>; } }');
    assertLowered('class A { static async m<T>(a: T[]): Promise<T[]> { return <a/>; } }');
    assertLowered("class A { private kind(): 'a' | 'b' { return <a/>; } }");
    assertLowered('class A { n(): 1 { return <a/>; } }');
    assertLowered('class A { t(): [A, B] { return <a/>; } }');
    assertLowered('class A { o(): { a: 1 } { return <a/>; } }');
    assertLowered('class A {\n  a(): X<Y>;\n  a(v?: Z): X<Y> {\n    return <a/>;\n  }\n}');
    assertLowered('class A { one(): VNode[] { return <a/>; }\n  two(): Set<VNode> { return <a/>; } }');
    assertLowered('const o = { m(): VNode[] { return <a/>; }, n: 1 };');
    assertLowered('const o = { async m(): Promise<VNode> { return <a/>; } };');
    // Statements inside such a body are statements: a keyword at statement start is not a member name
    assert.equal(
      jsx('class A { m(): VNode[] { if (x) { return <a/>; } return <b/>; } }'),
      'class A { m(): VNode[] { if (x) { return h("a", null); } return h("b", null); } }',
    );
  });

  it('compiles arrow functions and function expressions with such return types', () => {
    assertLowered('const f = (): VNode[] => { return <a/>; }');
    assertLowered('const f = async <T,>(x: T): Promise<VNode<T>> => { return <a/>; };');
    assertLowered("const f = (): 'a' => { return <a/>; };");
    assertLowered('const f = function (): VNode[] { return <a/>; };');
    assertLowered('items.map((it): VNode<P> => { return <a/>; });');
    assertLowered('export default (): VNode[] => <a/>;');
  });

  it('keeps the previously working shapes byte-identical', () => {
    assert.equal(jsx('const f = () => { return <a/>; }'), 'const f = () => { return h("a", null); }');
    assert.equal(jsx('const f = () => <a/>;'), 'const f = () => h("a", null);');
    assert.equal(jsx('function f(): JSX.Element { return <a/>; }'), 'function f(): JSX.Element { return h("a", null); }');
    assert.equal(
      jsx('function f(): Foo<Bar> | null { return <a/>; }'),
      'function f(): Foo<Bar> | null { return h("a", null); }',
    );
    assert.equal(jsx('function f(): VNode[] { return (<a/>); }'), 'function f(): VNode[] { return (h("a", null)); }');
    assert.equal(jsx('function f() { return <a/>; }'), 'function f() { return h("a", null); }');
    assert.equal(jsx('class A { render() { return <a/>; } }'), 'class A { render() { return h("a", null); } }');
  });

  it('lexes a regex literal at statement start after such a function body', () => {
    const decl = 'function f(): A<B> { return 1 }\n/x"y/.test(s)';
    assert.equal(jsx(decl), decl);
    assert.doesNotThrow(() => compileTsx(decl, 'case.tsx'));
    const arr = 'function f(): A[] { return 1 }\n/x\'y/.test(s);\nconst el = <a/>;';
    assert.equal(jsx(arr), 'function f(): A[] { return 1 }\n/x\'y/.test(s);\nconst el = h("a", null);');
    // A function EXPRESSION's closing `}` is still an operand: `/` after it is division
    const expr = 'const n = function (): A[] { return 1 } / 2 / 1;';
    assert.equal(jsx(expr), expr);
  });

  it('still classifies genuine object literals after generics, brackets and ternaries as objects', () => {
    // Keyword-named members (`return`, `delete`, `default`) are only legal in an object literal frame
    const unchanged = [
      'const a = <T,>(x: T) => ({ x });',
      'const c = (x as Foo<Bar>), d = { delete: 1, return: 2 };',
      'const d: Foo<Bar> = { return: 1, default: 2 };',
      'const e: Foo[] = [{ return: 1 }];',
      'const t = k ? (y) : z[0];\nconst o2 = { return<T>(x: T) { return x; } };',
      'const v = a > { valueOf() { return 1 } }.valueOf();',
      'function g(a: number): Foo<Bar>;\nconst o = { return<T>(x: T) { return x; } };',
      'declare function g(): Foo<Bar>\nconst o = { return<T>(x: T) { return x; } };',
      'type Fn = { (a: A): B<C>; delete<T>(k: T): void };',
      'interface Api<T> { get(): Promise<T[]>; delete<K>(k: K): void }',
    ];
    for (const src of unchanged) {
      assert.equal(jsx(src), src);
      assert.doesNotThrow(() => compileTsx(src, 'case.tsx'), src);
    }
    assert.equal(jsx('const b = x ? (y) : { return: <a/> };'), 'const b = x ? (y) : { return: h("a", null) };');
    assert.equal(
      jsx('function g(a: number): Foo<Bar>;\nconst o = { return: <a/> };'),
      'function g(a: number): Foo<Bar>;\nconst o = { return: h("a", null) };',
    );
    assert.equal(
      jsx('const f = <T,>(x: T): Box<T> => ({ return: <a/> });'),
      'const f = <T,>(x: T): Box<T> => ({ return: h("a", null) });',
    );
    assert.equal(
      jsx('const o = { m(): VNode[] { return <a/>; }, return: <b/> };'),
      'const o = { m(): VNode[] { return h("a", null); }, return: h("b", null) };',
    );
  });
});

describe('tsx-compiler — comma (sequence) expressions in JSX containers', () => {
  it('parenthesizes a top-level comma in an attribute container', () => {
    assert.equal(jsx('<a e={f, g} />'), 'h("a", { e: (f, g) })');
    assert.equal(jsx('<a b={c => c, d} />'), 'h("a", { b: (c => c, d) })');
    assert.equal(jsx('<a e={f, g} k="v" />'), 'h("a", { e: (f, g), k: "v" })');
    assert.equal(jsx('<a {...x} e={f, g} />'), 'h("a", Object.assign({}, x, { e: (f, g) }))');
    assert.equal(jsx('<a e={f, g // note\n} />'), 'h("a", { e: (f, g // note\n) })');
  });

  it('parenthesizes a top-level comma in a child container so it stays one child', () => {
    assert.equal(jsx('<a>{a, b}</a>'), 'h("a", null, (a, b))');
    assert.equal(jsx('<a>x{a, b}{c}</a>'), 'h("a", null, "x", (a, b), c)');
    assert.equal(jsx('<>{a, <b/>}</>'), 'h(Fragment, null, (a, h("b", null)))');
  });

  it('evaluates to the LAST operand at runtime instead of leaking extra props/children', async () => {
    const source = [
      'const calls = [];',
      'const h = (tag, props, ...children) => ({ tag, props, children });',
      'const f = () => { calls.push("f"); return 1; };',
      'export const attr = <a e={f(), 2} />;',
      'export const child = <a>{f(), "last"}</a>;',
      'export { calls };',
    ].join('\n');
    const js = compileTsx(source, 'seq.tsx');
    const mod = await import(`data:text/javascript;base64,${Buffer.from(js, 'utf8').toString('base64')}`);
    assert.deepEqual(mod.attr.props, { e: 2 });
    assert.deepEqual(mod.child.children, ['last']);
    assert.deepEqual(mod.calls, ['f', 'f']);
  });

  it('leaves containers without a top-level comma byte-identical (nested commas, spreads)', () => {
    assert.equal(
      jsx('<a e={f(a, b)} g={[1, 2]} h={{ a, b }} i={(a, b)} />'),
      'h("a", { e: f(a, b), g: [1, 2], h: { a, b }, i: (a, b) })',
    );
    assert.equal(jsx('<a>{f(a, b)}{[1, 2]}{`${[a, b]}`}</a>'), 'h("a", null, f(a, b), [1, 2], `${[a, b]}`)');
    assert.equal(jsx('<a on={(x, y) => g(x, y)} />'), 'h("a", { on: (x, y) => g(x, y) })');
    assert.equal(jsx('<a {...x} y={1} />'), 'h("a", Object.assign({}, x, { y: 1 }))');
    assert.equal(jsx('<a y={1} {...f(a, b)} />'), 'h("a", Object.assign({ y: 1 }, f(a, b)))');
    assert.equal(jsx('<a>{...xs}</a>'), 'h("a", null, ...xs)');
    assert.equal(jsx('<a>{...f(a, b)}</a>'), 'h("a", null, ...f(a, b))');
    assert.equal(jsx('<a>{/* a, b */}</a>'), 'h("a", null)');
  });
});

describe('tsx-compiler — JSX nesting depth limit', () => {
  it('reports a positioned SyntaxError instead of a RangeError for absurdly deep JSX', () => {
    const deep = `const x =\n${'<a>'.repeat(3000)}${'</a>'.repeat(3000)};`;
    assert.throws(
      () => compileTsx(deep, 'views/deep.tsx'),
      (err) => {
        assert.ok(err instanceof SyntaxError, `expected SyntaxError, got ${err?.constructor?.name}`);
        assert.ok(!(err instanceof RangeError));
        assert.match(err.message, /views[\\/]deep\.tsx:2:\d+: JSX is nested too deeply/);
        return true;
      },
    );
    const viaContainers = `const x = ${'<a>{'.repeat(3000)}${'}</a>'.repeat(3000)};`;
    assert.throws(() => transformJsx(viaContainers, { filename: 'deep2.tsx' }), /deep2\.tsx:1:\d+: JSX is nested too deeply/);
    const viaAttrs = `const x = ${'<a b=<a b={'.repeat(1500)}1${'} /> />'.repeat(1500)};`;
    assert.throws(() => transformJsx(viaAttrs, { filename: 'deep3.tsx' }), /deep3\.tsx:1:\d+: JSX is nested too deeply/);
  });

  it('still compiles generously deep JSX and does not count siblings toward the limit', () => {
    const nested = `const x = ${'<a>'.repeat(400)}${'</a>'.repeat(400)};`;
    const out = jsx(nested);
    assert.equal(out.split('h("a", null').length - 1, 400);
    const siblings = `const x = <ul>${'<li><b>x</b></li>'.repeat(2000)}</ul>;`;
    assert.equal(jsx(siblings).split('h("li", null').length - 1, 2000);
    // The depth counter unwinds: a second deep tree after the first one still compiles
    const twice = `const x = ${'<a>'.repeat(300)}${'</a>'.repeat(300)};\nconst y = ${'<a>'.repeat(300)}${'</a>'.repeat(300)};`;
    assert.equal(jsx(twice).split('h("a", null').length - 1, 600);
  });
});
