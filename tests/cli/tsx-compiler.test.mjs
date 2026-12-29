import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileTsx, compileTs, transformJsx, transformJsxDetailed, hasCodeDecorator } from '../../packages/cli/tsx-compiler.mjs';
import { h, Fragment, renderToString } from '../../packages/core/index.js';

const CORE_URL = pathToFileURL(path.resolve('packages/core/index.js')).href;

/**
 * Dynamically import compiled ESM JS via a data: URL so we execute real compiled `.tsx`
 * output in Node against `packages/core/index.js` without `eval` or `new Function`.
 */
async function importCompiledTsx(tsxSource, filename = 'test.tsx', options = {}) {
  const js = compileTsx(tsxSource, filename, {
    importSource: CORE_URL,
    ...options,
  });
  const dataUrl = `data:text/javascript;base64,${Buffer.from(js, 'utf8').toString('base64')}`;
  const mod = await import(dataUrl);
  return { mod, js };
}

describe('tsx-compiler — zero-dep lexer + recursive-descent TSX compiler', () => {
  it('compiles intrinsic tags, attributes, boolean props, HTML entities, and executes against core', async () => {
    const source = `
      export function Hero({ id, label }: { id: string; label: string }) {
        return (
          <section class="hero" id={id} data-kind="demo" disabled>
            <h1>A &amp; B &lt;C&gt; &quot;D&quot; &#39;E&#39; &rarr; &#x2713;</h1>
            <a title="Save &amp; Continue &rarr;" href="/orders">Go</a>
            <input type="text" value={label} readOnly />
          </section>
        );
      }
    `;

    const { mod, js } = await importCompiledTsx(source, 'hero.tsx');
    assert.ok(js.includes(`import { h } from ${JSON.stringify(CORE_URL)};`));
    assert.ok(!js.includes('Fragment')); // Fragment not used -> not imported

    const htmlOut = renderToString(h(mod.Hero, { id: 'main', label: 'Orders' }));
    assert.equal(
      htmlOut,
      '<section class="hero" id="main" data-kind="demo" disabled><h1>A &amp; B &lt;C&gt; &quot;D&quot; &#39;E&#39; \u2192 \u2713</h1><a title="Save &amp; Continue \u2192" href="/orders">Go</a><input type="text" value="Orders" readonly></section>',
    );
  });

  it('compiles PascalCase components, member-expression components (<Ctx.Provider>), fragments (<>...</>), and generic JSX tags (<Table<Row> />)', async () => {
    const source = `
      import { createContext, getContext } from ${JSON.stringify(CORE_URL)};

      interface Row { id: number; name: string }
      const ThemeCtx = createContext<string>('light');

      function Table<T>({ rows, render }: { rows: T[]; render: (r: T) => any }) {
        return <ul>{rows.map((r) => render(r))}</ul>;
      }

      function Badge({ text }: { text: string }) {
        const theme = getContext(ThemeCtx);
        return <span class={\`badge-\${theme}\`}>{text}</span>;
      }

      export function Page() {
        const rows: Row[] = [{ id: 1, name: 'Alpha' }, { id: 2, name: 'Beta' }];
        return (
          <ThemeCtx.Provider value="dark">
            <>
              <header>Title</header>
              <Table<Row>
                rows={rows}
                render={(row: Row) => (
                  <li key={row.id}>
                    <Badge text={row.name} />
                  </li>
                )}
              />
            </>
          </ThemeCtx.Provider>
        );
      }
    `;

    const { mod, js } = await importCompiledTsx(source, 'page.tsx');
    assert.ok(js.includes(`import { h, Fragment } from ${JSON.stringify(CORE_URL)};`));
    const htmlOut = renderToString(h(mod.Page));
    assert.equal(
      htmlOut,
      '<header>Title</header><ul><li><span class="badge-dark">Alpha</span></li><li><span class="badge-dark">Beta</span></li></ul>',
    );
  });

  it('preserves spread attribute order via Object.assign and handles null/undefined spreads safely', async () => {
    const source = `
      interface BtnProps {
        id?: string;
        class?: string;
        disabled?: boolean;
      }

      export function Buttons() {
        const base: BtnProps = { id: 'b1', class: 'base', disabled: true };
        const extra: BtnProps = { class: 'override' };
        return (
          <div>
            <button {...base} class="final" {...null} {...undefined}>First</button>
            <button class="initial" {...base} {...extra}>Second</button>
            <button {...{ 'aria-label': 'Close', type: 'button' }} />
          </div>
        );
      }
    `;

    const { mod } = await importCompiledTsx(source, 'spread.tsx');
    const htmlOut = renderToString(h(mod.Buttons));
    assert.equal(
      htmlOut,
      '<div><button id="b1" class="final" disabled>First</button><button class="override" id="b1" disabled>Second</button><button aria-label="Close" type="button"></button></div>',
    );
  });

  it('handles arbitrarily nested braces, arrow functions, JSX inside prop expressions, JSX comments, and multiline whitespace normalization', async () => {
    const source = `
      interface Item { id: number; label: string; active: boolean }

      function Slot({ header, renderItem, items }: { header: any; renderItem: (i: Item) => any; items: Item[] }) {
        return (
          <div style={{ display: 'flex', '--gap': '8px' }}>
            {/* Header slot comment should vanish completely */}
            {header}
            {/*
              Multiline JSX comment with <fake> tags and {braces}
            */}
            <p>
              Hello
              {' '}
              world
            </p>
            <span>{'A'} {'B'}</span>
            <ul>{items.map((item) => renderItem(item))}</ul>
          </div>
        );
      }

      export function App() {
        const items: Item[] = [
          { id: 1, label: 'One', active: true },
          { id: 2, label: 'Two', active: false },
        ];
        return (
          <Slot
            header={<h2>Summary</h2>}
            items={items}
            renderItem={(item: Item) => {
              const cls = item.active ? 'on' : 'off';
              return <li key={item.id} class={cls}>{item.label}</li>;
            }}
          />
        );
      }
    `;

    const { mod } = await importCompiledTsx(source, 'nested.tsx');
    const htmlOut = renderToString(h(mod.App));
    assert.equal(
      htmlOut,
      '<div style="display:flex;--gap:8px"><h2>Summary</h2><p>Hello world</p><span>A B</span><ul><li class="on">One</li><li class="off">Two</li></ul></div>',
    );
  });

  it('CRITICAL TS disambiguation: does NOT misparse TS generics, comparisons, regex literals, strings, templates, or comments as JSX', async () => {
    const source = `
      import { signal, computed } from ${JSON.stringify(CORE_URL)};

      interface Order { id: number; total: number; status: 'open' | 'closed' }
      type Mapper = <T>(input: T) => T;
      interface Box {
        <T>(x: T): T;
      }

      const identity = <T,>(x: T): T => x;
      const pick = <T extends Record<string, unknown>, K extends keyof T>(obj: T, key: K): T[K] => obj[key];
      const withDefault = <T = string>(x: T): T => x;
      const constGeneric = <const T,>(x: T): T => x;
      const asyncGeneric = async <T,>(x: T): Promise<T> => x;

      const ordersSig = signal<Order[]>([
        { id: 1, total: 50, status: 'open' },
        { id: 2, total: 200, status: 'closed' },
      ]);
      const lookup = new Map<string, Array<Order>>();
      const record: Record<string, unknown> = { tag: '<div class="fake">' };

      // Comment with <FakeTag /> and <div>not jsx</div>
      /* Block comment with <AnotherFake attr="1">x</AnotherFake> */

      export function DisambiguationCheck() {
        const querySig = signal<string>('');
        const query = querySig.value;
        const tagRegex = /<div[^>]*>/g;
        const tpl = \`<span>\${query || 'plain'}</span>\`;
        const a = 3;
        const b = 7;
        const c = 10;
        const d = 2;
        const cmp = a < b && c > d && (a + 1) < c && [1, 2][0] < 5;
        const obj = { return: 1 };
        const propCmp = obj.return < 5;
        const smallOrders = ordersSig.value.filter((o: Order) => o.total < 100 && o.id > 0);
        const idVal = identity<number>(42);
        const picked = pick({ name: 'Resolve' }, 'name');
        const defVal = withDefault('ok');
        const cVal = constGeneric('const-ok');
        const fnTyped: Mapper = (v) => v;
        const fnVal = fnTyped('mapped');
        const hasDiv = tagRegex.test(String(record.tag));

        return (
          <div data-cmp={String(cmp && propCmp && hasDiv)} data-len={smallOrders.length}>
            <code>(x: number) => void</code>
            <span>{idVal}:{picked}:{defVal}:{cVal}:{fnVal}:{tpl}</span>
          </div>
        );
      }

      export { lookup, asyncGeneric };
    `;

    const { mod } = await importCompiledTsx(source, 'disambig.tsx');
    assert.ok(mod.lookup instanceof Map);
    assert.equal(await mod.asyncGeneric('async-ok'), 'async-ok');

    const htmlOut = renderToString(h(mod.DisambiguationCheck));
    assert.equal(
      htmlOut,
      '<div data-cmp="true" data-len="1"><code>(x: number) =&gt; void</code><span>42:Resolve:ok:const-ok:mapped:&lt;span&gt;plain&lt;/span&gt;</span></div>',
    );
  });

  it('auto-imports only missing JSX identifiers and skips when already imported, aliased, or unused', () => {
    // 1. Neither imported, only h used (appended as hoisted EOF import before //# sourceURL=)
    const c1 = compileTsx('export const el = <div />;', 'a.tsx');
    assert.ok(c1.includes('import { h } from "@nulweld/web";\n'));
    assert.ok(!c1.startsWith('import { h }'), 'Factory import should be hoisted at EOF to preserve line 1');

    // 2. Neither imported, both h and Fragment used
    const c2 = compileTsx('export const el = <><span /></>;', 'b.tsx');
    assert.ok(c2.includes('import { h, Fragment } from "@nulweld/web";\n'));

    // 3. h already imported, Fragment missing -> injects ONLY Fragment
    const c3 = compileTsx('import { h } from "@nulweld/web";\nexport const el = <><span /></>;', 'c.tsx');
    assert.ok(c3.includes('import { Fragment } from "@nulweld/web";\n'));

    // 4. Both already imported (with type import alongside) -> injects NOTHING (still only 1 import statement)
    const c4 = compileTsx('import { h, Fragment, type VNode } from "@nulweld/web";\nexport const el: VNode = <><span /></>;', 'd.tsx');
    assert.equal((c4.match(/\bimport\s*\{/g) || []).length, 1);

    // 5. Aliased import `import { createEl as h }` -> injects NOTHING
    const c5 = compileTsx('import { createEl as h } from "./custom.js";\nexport const el = <div />;', 'e.tsx');
    assert.ok(!c5.includes('@nulweld/web'));

    // 6. Pure TypeScript file with NO JSX -> injects NOTHING
    const c6 = compileTsx('export interface User { id: number }\nexport const double = (n: number): number => n * 2;', 'pure.ts');
    assert.ok(!c6.includes('import { h'));

    // 7. Only `import type { h }` -> stripped by TS, so real value `h` MUST still be auto-imported!
    const c7 = compileTsx('import type { h } from "./types.ts";\nexport const el = <div />;', 'type-only.tsx');
    assert.ok(c7.includes('import { h } from "@nulweld/web";\n'));

    // 8. Local `const h = 1` inside a function does NOT suppress top-level auto-import
    const c8 = compileTsx('function helper() { const h = 1; return h; }\nexport const el = <div />;', 'local.tsx');
    assert.ok(c8.includes('import { h } from "@nulweld/web";\n'));

    // 9. Custom importSource option
    const c9 = compileTsx('export const el = <div />;', 'custom.tsx', { importSource: '../core/index.js' });
    assert.ok(c9.includes('import { h } from "../core/index.js";\n'));

    // 10. ES2022 string import alias `import { "h" as h }` suppresses duplicate auto-import
    const c10 = compileTsx('import { "h" as h, "Fragment" as Fragment } from "./custom.js";\nexport const el = <><div /></>;', 'str-alias.tsx');
    assert.ok(!c10.includes('@nulweld/web'));
  });

  it('handles generic arrow functions returning JSX, TS as/satisfies, bitwise ops, division+regex, empty fragments, and JSX inside template expressions', async () => {
    const source = `
      import { renderToString, type VNode } from ${JSON.stringify(CORE_URL)};

      const wrap = <T,>(item: T): VNode => <em class="w">{String(item)}</em>;
      const wrapGenericRet = <T,>(item: T): VNode<Record<string, T>> => <strong>{String(item)}</strong>;

      export function EdgeCases({ n }: { n: number }) {
        const cfg = { mode: 'fast' as const } satisfies { mode: string };
        const shifted = (1 << 3) <= 8 && (16 >> 1) >= 8;
        const ratio = n / 2;
        const re = /<em[^>]*>/i;
        const snippet = \`inner:\${renderToString(<b>ok</b>)}\`;
        const matched = re.test(renderToString(wrap('x')));
        return (
          <div /* inline tag comment */ data-mode={cfg.mode} data-ok={String(shifted && matched)}>
            <></>
            {wrap(ratio)}
            {wrapGenericRet('done')}
            <span>{snippet}</span>
          </div>
        );
      }
    `;

    const { mod } = await importCompiledTsx(source, 'edge.tsx');
    const out = renderToString(h(mod.EdgeCases, { n: 10 }));
    assert.equal(
      out,
      '<div data-mode="fast" data-ok="true"><em class="w">5</em><strong>done</strong><span>inner:&lt;b&gt;ok&lt;/b&gt;</span></div>',
    );
  });

  it('transformJsx transforms JSX while preserving TypeScript types untouched', () => {
    const out = transformJsx('const x: number = 1; const el = <div id="a">{x}</div>;');
    assert.equal(out, 'const x: number = 1; const el = h("div", { id: "a" }, x);');
  });

  it('reports crisp filename:line:col SyntaxError on unclosed, mismatched, or malformed JSX', () => {
    assert.throws(
      () => compileTsx('const a = 1;\nconst b = <div>\n  <span>hi</div>;', 'views/bad.tsx'),
      (err) => {
        assert.ok(err instanceof SyntaxError);
        assert.match(err.message, /views\/bad\.tsx:3:11:.*Mismatched JSX closing tag.*<\/span>.*<\/div>/);
        return true;
      },
    );

    assert.throws(
      () => compileTsx('export const x = <section>\n  <p>oops</p>;', 'views/unclosed.tsx'),
      (err) => {
        assert.ok(err instanceof SyntaxError);
        assert.match(err.message, /views\/unclosed\.tsx:1:18:.*Unclosed JSX element <section>/);
        return true;
      },
    );

    assert.throws(
      () => compileTsx('export const x = <>\n  <span>hi</span>\n</div>;', 'views/frag.tsx'),
      (err) => {
        assert.ok(err instanceof SyntaxError);
        assert.match(err.message, /views\/frag\.tsx:3:1:.*Mismatched JSX closing tag.*<\/>.*<\/div>/);
        return true;
      },
    );

    assert.throws(
      () => compileTsx('export const x = <div title="unterminated>;', 'views/attr.tsx'),
      (err) => {
        assert.ok(err instanceof SyntaxError);
        assert.match(err.message, /views\/attr\.tsx:1:29:.*Unterminated string attribute/);
        return true;
      },
    );
  });

  it('compiles decorated .tsx class components with browser runtime helpers from @nulweld/web (never @nulweld/server)', async () => {
    const source = `
      const log: string[] = [];
      function Component(opts: { tag: string }) {
        return (target: any) => {
          log.push('class:' + opts.tag + ':' + target.name);
          target.__tag = opts.tag;
          return target;
        };
      }
      function Signal() {
        return (_target: any, key: string | symbol) => {
          log.push('field:' + String(key));
        };
      }
      function Computed() {
        return (_target: any, key: string | symbol, desc?: PropertyDescriptor) => {
          log.push('getter:' + String(key) + ':' + typeof desc?.get);
        };
      }
      function Inject(token: string) {
        return (_target: any, _key: any, idx: number) => {
          log.push('param:' + idx + ':' + token);
        };
      }

      @Component({ tag: 'nc-counter' })
      export class Counter {
        @Signal()
        count: number = 2;

        @Computed()
        get doubled(): number {
          return this.count * 2;
        }

        constructor(@Inject('API') private readonly api: { prefix: string }) {}

        render() {
          return (
            <>
              <div class="counter-box">{this.api.prefix}:{this.count}:{this.doubled}</div>
            </>
          );
        }
      }
      export { log };
    `;

    // Verify default browser runtimeImport is @nulweld/web (never @nulweld/server)
    const defaultJs = compileTsx(source, 'counter.tsx');
    assert.ok(defaultJs.includes('from "@nulweld/web"'));
    assert.ok(!defaultJs.includes('@nulweld/server'));
    assert.ok(defaultJs.includes('__applyClassDecorators'));
    assert.ok(defaultJs.includes('__applyMemberDecorators'));
    assert.ok(defaultJs.includes('__applyParamDecorators'));
    assert.ok(!defaultJs.includes('@Component'));
    assert.ok(!defaultJs.includes('@Signal'));

    // Verify separate runtimeImport option works independently from importSource
    const splitJs = compileTsx(source, 'counter.tsx', {
      importSource: '@nulweld/web',
      runtimeImport: '/custom/runtime.js',
    });
    assert.ok(splitJs.includes('from "@nulweld/web"'));
    assert.ok(splitJs.includes('from "/custom/runtime.js"'));

    // Execute with inline helpers to verify end-to-end semantics
    const withInlineHelpers = `
      function __applyClassDecorators(decs: Function[], target: any) {
        let cur = target;
        for (let i = decs.length - 1; i >= 0; i--) {
          const r = decs[i](cur);
          if (typeof r === 'function') cur = r;
        }
        return cur;
      }
      function __applyMemberDecorators(decs: Function[], target: any, key: any, desc?: PropertyDescriptor) {
        let d = desc;
        for (let i = decs.length - 1; i >= 0; i--) {
          const r = d !== undefined ? decs[i](target, key, d) : decs[i](target, key);
          if (d !== undefined && r && typeof r === 'object') d = r;
        }
        if (d !== undefined) Object.defineProperty(target, key, d);
        return d;
      }
      function __applyParamDecorators(decs: Function[], target: any, key: any, idx: number) {
        for (let i = decs.length - 1; i >= 0; i--) decs[i](target, key, idx);
      }
      ${source}
    `;
    const { mod, js } = await importCompiledTsx(withInlineHelpers, 'counter-exec.tsx');
    // Inline helpers already bound -> must NOT re-import __apply*Decorators
    assert.ok(!js.includes('__applyClassDecorators } from'));
    assert.equal(mod.Counter.__tag, 'nc-counter');
    assert.deepEqual(mod.log, ['field:count', 'getter:doubled:function', 'param:0:API', 'class:nc-counter:Counter']);
    const inst = new mod.Counter({ prefix: 'N' });
    assert.equal(renderToString(inst.render()), '<div class="counter-box">N:2:4</div>');
  });

  it('compileTs lowers decorated browser .ts DTO/service modules and falls back to transform mode for enums', async () => {
    const dtoSource = `
      export enum OrderStatus {
        Pending = 'pending',
        Done = 'done',
      }
      const fields: string[] = [];
      function IsString() { return (_t: any, k: any) => { fields.push('str:' + String(k)); }; }
      function Min(n: number) { return (_t: any, k: any) => { fields.push('min:' + String(k) + ':' + n); }; }

      export class CreateOrderDto {
        @IsString()
        customer!: string;

        @Min(1)
        amount: number = 100;

        status: OrderStatus = OrderStatus.Pending;
      }
      export { fields };
    `;

    const js = compileTs(dtoSource, 'order.dto.ts');
    assert.ok(js.includes('import { __applyMemberDecorators } from "@nulweld/web";\n'));
    assert.ok(!js.includes('@nulweld/server'));
    assert.ok(!js.includes('@IsString'));
    assert.ok(!js.includes('@Min'));
    assert.match(js, /__applyMemberDecorators\(\s*\[\s*IsString\(\)\s*\],\s*CreateOrderDto\.prototype,\s*"customer",\s*undefined\s*\)/);
    assert.match(js, /__applyMemberDecorators\(\s*\[\s*Min\(1\)\s*\],\s*CreateOrderDto\.prototype,\s*"amount",\s*undefined\s*\)/);
    assert.ok(!js.includes('enum OrderStatus'));

    // Also verify runtime execution with inline helper
    const runnable = compileTs(
      `function __applyMemberDecorators(decs: Function[], target: any, key: any) {
        for (let i = decs.length - 1; i >= 0; i--) decs[i](target, key);
      }\n${dtoSource}`,
      'order-exec.dto.ts',
    );
    const mod = await import(`data:text/javascript;base64,${Buffer.from(runnable, 'utf8').toString('base64')}`);
    assert.deepEqual(mod.fields, ['str:customer', 'min:amount:1']);
    const dto = new mod.CreateOrderDto();
    assert.equal(dto.amount, 100);
    assert.equal(dto.status, 'pending');
    assert.equal(mod.OrderStatus.Done, 'done');
  });

  it('preserves trailing newlines for // line comments in JSX attributes, spreads, and children', async () => {
    const source = `
      function Btn({ onClick, label, extra, children }: any) {
        return <button data-extra={extra} data-label={label} data-has-fn={String(typeof onClick === 'function')}>{children}</button>;
      }
      export function View() {
        const fn = () => 'clicked';
        const base = { extra: 'yes' };
        const val = 'body';
        return (
          <Btn
            onClick={
              fn // handler note
            }
            {...base // spread note
            }
            label="ok"
          >
            {val // child note
            }
            <span>!</span>
          </Btn>
        );
      }
    `;
    const { mod } = await importCompiledTsx(source, 'comments.tsx');
    const htmlOut = renderToString(h(mod.View));
    assert.equal(
      htmlOut,
      '<button data-extra="yes" data-label="ok" data-has-fn="true">body<span>!</span></button>',
    );
  });

  it('distinguishes TS postfix non-null ! from prefix ! for generics, comparisons, and division', async () => {
    const source = `
      export function NonNullCases() {
        const o: { fn?: <T>(x: T) => T } = { fn: (x) => x };
        const a: number | null = 10;
        const b = 20;
        const g = o.fn!<string>('ok');
        const cmp = a!<b;
        const div = a! / 2;
        const div2 = a!! / 5;
        const notFlag = !false;
        const regexNot = !/nope/.test('yes');
        return (
          <div data-g={g} data-cmp={String(cmp)} data-div={div} data-div2={div2} data-not={String(notFlag && regexNot)}>
            {!false ? <span>yes</span> : null}
          </div>
        );
      }
    `;
    const { mod } = await importCompiledTsx(source, 'nonnull.tsx');
    const htmlOut = renderToString(h(mod.NonNullCases));
    assert.equal(
      htmlOut,
      '<div data-g="ok" data-cmp="true" data-div="5" data-div2="2" data-not="true"><span>yes</span></div>',
    );
  });

  it('handles => inside generic JSX type args, nested template literals, < >...</>, </div >, and non-global close-tag disambiguation', async () => {
    const source = `
      type Identity = <Box>(x: Box) => Box;
      type IdentityNoSemi = <Box>(x: Box) => Box
      const withNestedTpl = <T,>(x: T, label: string = \`a \${\`b \${1}\`}\`): string => \`\${String(x)}:\${label}\`;

      function Box({ children }: { children?: any }) {
        return <section class="box">{children}</section>;
      }
      function Table<T>({ formatter }: { formatter: T }) {
        return <span>{(formatter as any)(7)}</span>;
      }

      export function Showcase() {
        const id: Identity = (v) => v;
        const id2: IdentityNoSemi = (v) => v;
        return (
          < >
            <Box>{id('one')}:{id2('two')}</Box >
            <Table<(x: number) => string> formatter={(n) => \`#\${n}\`} />
            <div>(x) => y</div >
            <p>{withNestedTpl('k')}</p>
          </ >
        );
      }
    `;
    const { mod } = await importCompiledTsx(source, 'generics-ws.tsx');
    const htmlOut = renderToString(h(mod.Showcase));
    assert.equal(
      htmlOut,
      '<section class="box">one:two</section><span>#7</span><div>(x) =&gt; y</div><p>k:a b 1</p>',
    );
  });

  it('collectTopLevelBindings handles comma declarators, destructuring defaults, and named function/class expressions', () => {
    // Comma declarator binds h -> should NOT auto-import h
    const c1 = compileTsx('const a = 1, h = (t: any) => t;\nexport const el = <div />;', 'comma.tsx');
    assert.ok(!c1.includes('import { h }'));

    // Destructuring default value references h/Fragment -> NOT bindings, MUST auto-import!
    const c2 = compileTsx(
      'const obj: any = {}; const arr: any[] = [];\nconst { x = h } = obj, [y = Fragment] = arr;\nexport const el = <><span />{x}{y}</>;',
      'defaults.tsx',
    );
    assert.ok(c2.includes('import { h, Fragment } from "@nulweld/web";\n'));

    // Named function/class expressions do NOT bind outer h/Fragment -> MUST auto-import!
    const c3 = compileTsx(
      'const f = function h() { return 1; };\nconst C = class Fragment {};\nexport const el = <><div />{f()}{Boolean(C)}</>;',
      'named-expr.tsx',
    );
    assert.ok(c3.includes('import { h, Fragment } from "@nulweld/web";\n'));

    // Top-level export default function h() {} DOES bind h -> should NOT auto-import h
    const c4 = compileTsx('export default function h(t: any) { return t; }\nexport const el = <div />;', 'def-fn.tsx');
    assert.ok(!c4.includes('import { h }'));

    // hasCodeDecorator ignores @ in comments/strings/regexes/templates
    assert.equal(hasCodeDecorator('const email = "a@b.com"; // @Fake()\nconst re = /@foo/; const t = `@bar`;'), false);
    assert.equal(hasCodeDecorator('@Component()\nexport class A {}'), true);
  });

  it('regression (#22): handles `of / 2` division and object-literal `}` division without regex desync across JSX, decorator scan, and binding analysis', async () => {
    // 1. compileTsx with `of / 2` and `{ a: 1 } / 2` followed by string containing `/`
    const source = `
      export function LexerEdge() {
        const of = 10;
        const x = of / 2;
        const y = '/a';
        const objDiv = ({ a: 1 } as any) / 2;
        const rawObjDiv = (function () { return { a: 1 } / 2; })();
        const hits: string[] = [];
        for (const m of /<div>/g.exec('<div>') || []) {
          hits.push(m);
        }
        return <div>{x}{y}:{String(Number.isNaN(objDiv) && Number.isNaN(rawObjDiv))}:{hits.join(',')}</div>;
      }
    `;
    const { mod } = await importCompiledTsx(source, 'of-div.tsx');
    const htmlOut = renderToString(h(mod.LexerEdge));
    assert.equal(htmlOut, '<div>5/a:true:&lt;div&gt;</div>');

    // 2. hasCodeDecorator must not hide decorators after `of / 2`
    assert.equal(
      hasCodeDecorator("const x = of / 2; const y = '/a';\n@Component()\nexport class A {}"),
      true,
    );

    // 3. collectTopLevelBindings must still detect `h` after `of / 2`
    const compiled = compileTsx(
      "const of = 10; const x = of / 2; const y = '/a'; const h = (t: any) => t;\nexport const el = <div />;",
      'of-bindings.tsx',
    );
    assert.ok(!compiled.includes('import { h }'), `Expected h to be detected as top-level binding, got:\n${compiled}`);
  });

  it('compiles keyword-named generic class & object methods (delete<T>, delete<T, U>, async delete<T>, return<T>) alongside JSX', async () => {
    const source = `
      export class Api {
        delete<T>(id: string) {
          return id as unknown as T;
        }
        deletePair<T, U>(a: T, b: U) {
          return [a, b] as const;
        }
        async delete<T>(id: string): Promise<T> {
          return id as unknown as T;
        }
        static return<T>(x: T) {
          return <span class="ret">{String(x)}</span>;
        }
        new<T>(val: T): { v: T } {
          return { v: val };
        }
      }

      export class SingleDelete {
        delete<T>(id: string) { return id; }
      }

      export class MultiDelete {
        delete<T, U>(id: string) { return id; }
      }

      export class AsyncDelete {
        async delete<T>(id: string) { return id; }
      }

      export const objApi = {
        delete<T>(id: T) { return id; },
        async default<T>(label: T) { return <em>{String(label)}</em>; },
      };

      export function RenderCheck() {
        const a = new SingleDelete().delete<string>('o-1');
        const b = new MultiDelete().delete<string, number>('o-2');
        const c = objApi.delete<string>('o-3');
        const d = new Api().new<number>(9).v;
        return (
          <div>
            {a}:{b}:{c}:{d}
            {Api.return('ok')}
            <div>(x) {a}</div>
          </div>
        );
      }
    `;

    const { mod } = await importCompiledTsx(source, 'keyword-methods.tsx');
    assert.equal(await new mod.AsyncDelete().delete('o-4'), 'o-4');
    assert.equal(renderToString(await mod.objApi.default('hi')), '<em>hi</em>');
    assert.equal(
      renderToString(h(mod.RenderCheck)),
      '<div>o-1:o-2:o-3:9<span class="ret">ok</span><div>(x) o-1</div></div>',
    );
  });

  it('does NOT misclassify arrow-like JSX text with comma, semicolon, or assignment as TS generics', async () => {
    const source = `
      type Identity = <Box>(x: Box) => Box;
      function Box({ children }: { children?: any }) {
        return <section>{children}</section>;
      }

      export function ArrowLikeJsx() {
        const c1 = <code>(a) => a, b</code>;
        const c2 = <code>(a) => a; b</code>;
        const c3 = <code>(a) => a = 1</code>;
        const fn: <Box>(x: Box) => Box = (x) => x;
        const id: Identity = (x) => x;
        return (
          <Box>
            {c1}
            {c2}
            {c3}
            <span>{fn('ok')}:{id('yes')}</span>
            {(cb: <Box>(x: Box) => Box) => cb('inner')}
          </Box>
        );
      }
    `;

    const { mod } = await importCompiledTsx(source, 'arrow-jsx-text.tsx');
    const out = renderToString(h(mod.ArrowLikeJsx));
    assert.ok(out.includes('<code>(a) =&gt; a, b</code>'));
    assert.ok(out.includes('<code>(a) =&gt; a; b</code>'));
    assert.ok(out.includes('<code>(a) =&gt; a = 1</code>'));
    assert.ok(out.includes('<span>ok:yes</span>'));
  });

  it('handles namespaced/hyphenated uppercase JSX tags, case/label blocks before regex, regex in scanBalanced, and whitespace before JSX generic args', async () => {
    // 1. Namespaced `:` and hyphenated `-` tags emit string intrinsic tags
    const namespaced = transformJsx('const a = <Svg:Rect width="10" />; const b = <My-Widget active>hi</My-Widget>;');
    assert.equal(
      namespaced,
      'const a = h("Svg:Rect", { width: "10" }); const b = h("My-Widget", { active: true }, "hi");',
    );

    // 2. case/default/label blocks before regex literal in compileTsx and hasCodeDecorator
    const caseLabelSrc = `
      export function SwitchAndLabel(n: number) {
        let matched = false;
        switch (n) {
          case 1: { break; }
          default: { break; }
        }
        lbl: {
          break lbl;
        }
        matched = /<div>/.test('<div>');
        const tern = (n > 0 ? { a: 1 } : { b: 2 } as any) / 2;
        return <span data-matched={String(matched)} data-nan={String(Number.isNaN(tern))}>ok</span>;
      }
    `;
    const { mod: swMod } = await importCompiledTsx(caseLabelSrc, 'case-label.tsx');
    assert.equal(renderToString(h(swMod.SwitchAndLabel, { n: 1 })), '<span data-matched="true" data-nan="true">ok</span>');

    assert.equal(
      hasCodeDecorator('switch (x) { case 1: { break; } /@Fake/.test("a"); }'),
      false,
    );
    assert.equal(
      hasCodeDecorator('lbl: { break lbl; }\n/@Fake/.test("a");'),
      false,
    );
    assert.equal(
      hasCodeDecorator('lbl: { break lbl; }\n/@Fake/.test("a");\n@Real()\nexport class C {}'),
      true,
    );

    // 3. Regex literal containing `)` inside generic arrow parameter default (`scanBalanced`)
    //    and whitespace before generic JSX type args (`<NcTable <Order> />`)
    const rawReCompiled = compileTsx('export const f = <T,>(re = /)/) => re;', 'raw-re.tsx');
    assert.ok(rawReCompiled.includes('re = /)/'), `Expected regex /)/ preserved, got:\n${rawReCompiled}`);

    const regexDefaultSrc = `
      interface Order { id: number }
      function NcTable<T>({ items }: { items: T[] }) {
        return <ul>{items.length}</ul>;
      }
      export const f = <T,>(re = /\\)/, re2 = /[)]/g, ratio = 10 / 2) => ({ re, re2, ratio });
      export function View() {
        const res = f<number>();
        return (
          <div>
            <NcTable <Order> items={[{ id: 1 }]} />
            <span>{String(res.re.test(')'))}:{String(res.re2.test(')'))}:{res.ratio}</span>
          </div>
        );
      }
    `;
    const { mod: reMod } = await importCompiledTsx(regexDefaultSrc, 'scan-balanced-re.tsx');
    assert.equal(
      renderToString(h(reMod.View)),
      '<div><ul>1</ul><span>true:true:5</span></div>',
    );
  });

  it('H-20: handles arrow-function generic constraints/defaults and comments/strings containing </T>', async () => {
    const source = `
      type FnWithLineComment = <T>(x: T) => T;
      // </T>
      type FnWithBlockComment = <U>(x: U) => U; /* </U> */
      type FnWithString = <V>(x: V) => V;
      const note = "end </V> here";
      type FnWithTemplate = <W>(x: W) => W;
      const tpl = \`end </W> here\`;

      const runExtends = <T extends () => void>(x: T) => x;
      const runDefault = <T = () => void>(x: T) => x;
      const runNested = <T extends (a: () => number) => () => string>(x: T) => x;

      export function Check() {
        const f1: FnWithLineComment = (v) => v;
        const f2: FnWithBlockComment = (v) => v;
        const f3: FnWithString = (v) => v;
        const f4: FnWithTemplate = (v) => v;
        let called = false;
        const cb = runExtends(() => { called = true; });
        cb();
        const defCb = runDefault(() => 'ok');
        const nested = runNested((g) => () => String(g()));
        const hexPlusJsx = String(0x1e) + ':' + (0x1e + 1);
        return (
          <div data-called={String(called)} data-note={note} data-tpl={tpl} data-hex={hexPlusJsx}>
            <span>{f1('a')}:{f2('b')}:{f3('c')}:{f4('d')}:{nested(() => 42)()}:{typeof defCb}</span>
            <p>(x) => it's fine</p>
          </div>
        );
      }
    `;
    const { mod } = await importCompiledTsx(source, 'h20-generics.tsx');
    const htmlOut = renderToString(h(mod.Check));
    assert.equal(
      htmlOut,
      '<div data-called="true" data-note="end &lt;/V&gt; here" data-tpl="end &lt;/W&gt; here" data-hex="30:31"><span>a:b:c:d:42:function</span><p>(x) =&gt; it&#39;s fine</p></div>',
    );

    // Non-decimal hex/binary/octal literals followed by `+<div />` must NOT eat `+` as scientific exponent
    const hexJsx = transformJsx('const a = 0x1e+<div />; const b = 0b10+<span />; const c = 1e+5;');
    assert.equal(hexJsx, 'const a = 0x1e+h("div", null); const b = 0b10+h("span", null); const c = 1e+5;');
  });

  it('M-30: preserves 1:1 source line numbers across multiline JSX and appends hoisted imports before //# sourceURL=', async () => {
    const source = [
      'export function MultilineCard({ title }: { title: string }) {', // line 1
      '  return (',                                                     // line 2
      '    <section',                                                   // line 3
      '      class="card"',                                             // line 4
      '      data-title={title}',                                       // line 5
      '    >',                                                          // line 6
      '      <h1>{title}</h1>',                                         // line 7
      '      <p>',                                                      // line 8
      '        {/* dropped comment',                                    // line 9
      '            spanning lines */}',                                 // line 10
      '        <span>{getBody()}</span>',                               // line 11
      '      </p>',                                                     // line 12
      '    </section>',                                                 // line 13
      '  );',                                                           // line 14
      '}',                                                              // line 15
      'function getBody(): string {',                                   // line 16
      '  return "LINE_17_MARKER";',                                     // line 17
      '}',                                                              // line 18
      'export function boom(): never {',                                // line 19
      '  throw new Error("LINE_20_BOOM");',                             // line 20
      '}',                                                              // line 21
    ].join('\n');

    const js = compileTsx(source, 'multiline-card.tsx');
    const lines = js.split('\n');

    // Line 17 & line 20 MUST remain at exact 1-based line indices 17 & 20!
    assert.ok(lines[16].includes('LINE_17_MARKER'), `Expected LINE_17_MARKER on line 17, got:\n${lines.map((l, i) => `${i + 1}: ${l}`).join('\n')}`);
    assert.ok(lines[19].includes('LINE_20_BOOM'), `Expected LINE_20_BOOM on line 20, got:\n${lines.map((l, i) => `${i + 1}: ${l}`).join('\n')}`);
    assert.ok(lines[10].includes('getBody()'), `Expected getBody() on line 11, got line 11="${lines[10]}"`);

    // Factory import must be appended before //# sourceURL=
    const impIdx = js.indexOf('import { h } from "@nulweld/web";');
    const srcUrlIdx = js.indexOf('//# sourceURL=');
    assert.ok(impIdx > js.indexOf('LINE_20_BOOM'), 'Hoisted import should be appended after user code');
    if (srcUrlIdx !== -1) {
      assert.ok(impIdx < srcUrlIdx, 'Hoisted import must appear BEFORE //# sourceURL=');
    }

    // Runtime execution & HTML output still exact
    const { mod } = await importCompiledTsx(source, 'multiline-card.tsx');
    assert.equal(
      renderToString(h(mod.MultilineCard, { title: 'Hello' })),
      '<section class="card" data-title="Hello"><h1>Hello</h1><p><span>LINE_17_MARKER</span></p></section>',
    );
  });

  it('M-8: records factory/fragmentFactory on transformJsxDetailed and validates pretransformedJsx in compileTsx', () => {
    const source = 'export const el = <><div>hi</div></>;';

    // 1. transformJsxDetailed returns matching factory and fragmentFactory metadata
    const defaultPre = transformJsxDetailed(source, { filename: 'm8.tsx' });
    assert.equal(defaultPre.factory, 'h');
    assert.equal(defaultPre.fragmentFactory, 'Fragment');
    assert.equal(defaultPre.usesH, true);
    assert.equal(defaultPre.usesFragment, true);

    const customPre = transformJsxDetailed(source, {
      filename: 'm8.tsx',
      factory: 'myH',
      fragmentFactory: 'MyFrag',
    });
    assert.equal(customPre.factory, 'myH');
    assert.equal(customPre.fragmentFactory, 'MyFrag');
    assert.ok(customPre.code.includes('myH(MyFrag'));

    // 2. Mismatched factory in pretransformedJsx MUST NOT be reused by compileTsx
    const compiledDefault = compileTsx(source, 'm8.tsx', { pretransformedJsx: customPre });
    assert.ok(compiledDefault.includes('h(Fragment'), `Expected fallback to default factory h/Fragment, got:\n${compiledDefault}`);
    assert.ok(!compiledDefault.includes('myH('), 'Must not mix mismatched myH() with default h import');
    assert.ok(compiledDefault.includes('import { h, Fragment } from "@nulweld/web";'));

    // 3. Matching custom factory/fragmentFactory in pretransformedJsx IS reused cleanly
    const sentinelPre = {
      code: 'export const el = myH(MyFrag, null, myH("span", null, "reused"));',
      usesH: true,
      usesFragment: true,
      factory: 'myH',
      fragmentFactory: 'MyFrag',
    };
    const compiledMatching = compileTsx(source, 'm8.tsx', {
      factory: 'myH',
      fragmentFactory: 'MyFrag',
      pretransformedJsx: sentinelPre,
    });
    assert.ok(compiledMatching.includes('"reused"'), 'Valid matching pretransformedJsx should be reused');
    assert.ok(compiledMatching.includes('import { myH, MyFrag } from "@nulweld/web";'));

    // 4. Incomplete or non-boolean usesH/usesFragment pretransformedJsx MUST be rejected (no silent missing imports)
    const missingFlagsPre = {
      code: 'export const el = h("div", null, "fake");',
      factory: 'h',
      fragmentFactory: 'Fragment',
    };
    const compiledMissingFlags = compileTsx('export const el = <div>real</div>;', 'm8.tsx', {
      pretransformedJsx: /** @type {any} */ (missingFlagsPre),
    });
    assert.ok(compiledMissingFlags.includes('"real"'), 'Missing boolean usesH/usesFragment must fall back to fresh transform');
    assert.ok(compiledMissingFlags.includes('import { h } from "@nulweld/web";'));

    const missingFactoryPre = {
      code: 'export const el = h("div", null, "fake");',
      usesH: true,
      usesFragment: false,
    };
    const compiledMissingFactory = compileTsx('export const el = <div>real</div>;', 'm8.tsx', {
      pretransformedJsx: /** @type {any} */ (missingFactoryPre),
    });
    assert.ok(compiledMissingFactory.includes('"real"'), 'Missing factory/fragmentFactory metadata must fall back to fresh transform');
    assert.ok(compiledMissingFactory.includes('import { h } from "@nulweld/web";'));
  });

  it('compiles decorated browser classes with multi-line generic field initializers via compileTs & compileTsx', () => {
    const tsSource = `
      import { Injectable } from '@nulweld/web';

      @Injectable()
      export class StoreService<TKey extends string = string> {
        private readonly entries = new Map<
          TKey,
          { count: number; nested: Map<string, number>; }
        >();

        constructor(private readonly prefix = 'v1') {}

        size(): number {
          return this.entries.size + this.prefix.length;
        }
      }
    `;
    const compiledTs = compileTs(tsSource, 'store.service.ts');
    assert.ok(compiledTs.includes('this.prefix = prefix'), 'Parameter property assignment must be preserved');
    assert.ok(compiledTs.includes('new Map'), 'Multi-line generic Map initializer must compile cleanly');

    const tsxSource = `
      import { Component } from '@nulweld/web';

      @Component()
      export class Panel {
        private readonly cache = new Map<
          string,
          { label: string; items: Array<string>; }
        >();

        constructor(private readonly title = 'Panel') {}

        render() {
          return <section>{this.title}:{this.cache.size}</section>;
        }
      }
    `;
    const compiledTsx = compileTsx(tsxSource, 'panel.tsx');
    assert.ok(compiledTsx.includes('this.title = title'));
    assert.ok(compiledTsx.includes('h("section"'));
  });

  it('cross-cutting regressions (H-8/H-9/H-10/H-11): compiles and executes semicolon-free object types, multiline unions, abutting comments, and ternary regex ctor defaults via compileTs & compileTsx without leaking raw decorators', async () => {
    // H-8(d): constructor default with ternary + regex containing `,` must NOT split parameter list or leak raw @Inject
    const h8Source = `
      import { Injectable, Inject } from '${CORE_URL}';
      class MyService {}

      @Injectable()
      export class CtorRegexService {
        constructor(
          public a = 1 < 2 ? 3 : 4 >
            /a,b/.source.length,
          @Inject('DEP') public dep: MyService,
        ) {}
      }
    `;
    const h8Compiled = compileTs(h8Source, 'ctor-regex.ts', { importSource: CORE_URL });
    assert.ok(!h8Compiled.includes("@Inject('DEP')"), `Raw @Inject must not leak into compiled JS:\n${h8Compiled}`);
    assert.ok(h8Compiled.includes('this.dep = dep'), `Expected lowered parameter property this.dep = dep:\n${h8Compiled}`);
    const h8Mod = await import(`data:text/javascript;base64,${Buffer.from(h8Compiled, 'utf8').toString('base64')}`);
    const depObj = { ok: true };
    const svc = new h8Mod.CtorRegexService(undefined, depObj);
    assert.equal(svc.a, 3);
    assert.equal(svc.dep, depObj);

    // H-9 + H-10 + H-11 in browser @Component() TSX class with constructor parameter property
    const tsxSource = `
      import { Component } from '${CORE_URL}';

      @Component()
      export class CrossCuttingPanel {
        private readonly cache = new Map<
          string,
          {
            label: string
            count: number
          }
        >();
        private readonly data = (null as unknown) as Map<
          string
          | number,
          boolean
        > ?? new Map();
        a: string// abutting comment
        b = 2

        constructor(private readonly title = 'Panel') {}

        render() {
          return <section>{this.title}:{this.cache.size}:{this.data.size}:{this.b}</section>;
        }
      }
    `;
    const { mod, js: compiledTsx } = await importCompiledTsx(tsxSource, 'cross-cutting-panel.tsx');
    assert.ok(compiledTsx.includes('this.title = title'));
    assert.ok(compiledTsx.includes('this.b = (2)') || compiledTsx.includes('this.b = 2'), `Expected field b preserved separately from a:\n${compiledTsx}`);
    const panel = new mod.CrossCuttingPanel('Hero');
    assert.equal(panel.a, undefined);
    assert.equal(panel.b, 2);
    assert.equal(renderToString(panel.render()), '<section>Hero:0:0:2</section>');
  });
});
