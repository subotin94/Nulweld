import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  compileDecorators,
  hasParameterProperties,
  transformDecorators,
} from '../../packages/server/decorator-compiler.mjs';
import {
  registerDecoratorHooks,
  resolveWorkspaceLibSpecifier,
} from '../../packages/server/register.mjs';
import {
  getInjectMetadata,
  getRouteParamsMetadata,
  getRoutesMetadata,
} from '../../packages/server/metadata.js';

const DECORATORS_URL = new URL('../../packages/server/decorators.js', import.meta.url).href;
const REGISTER_DTS_PATH = new URL('../../packages/server/register.d.ts', import.meta.url);

/**
 * Compile TypeScript with decorators and dynamically import via a `data:` ESM URL.
 */
async function importCompiled(tsSource, filename = 'inline.ts', options = {}) {
  const js = compileDecorators(tsSource, filename, {
    importSource: DECORATORS_URL,
    ...options,
  });
  const dataUrl = `data:text/javascript;base64,${Buffer.from(js, 'utf8').toString('base64')}`;
  const mod = await import(dataUrl);
  return { mod, js };
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-srv-reg-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

describe('@nulweld/server — Decorator Compiler & Register Regressions (H-8..H-12, M-2, M-12)', () => {
  // ==========================================================================
  // H-8: scanTypeArgumentsInExpr false positives & unguarded scanFieldEnd
  // ==========================================================================
  it('H-8: guards scanFieldEnd inside braces, rejects comparison/ternary/arithmetic false positives, and updates exprLex cleanly', async () => {
    const src = `
      import { Injectable, Inject } from '${DECORATORS_URL}';

      export class MyService {
        readonly tag = 'my-svc';
      }

      const lo = 1;
      const hi = 10;
      const bag = { true: 1, false: 1, y: 1 };
      const y = 2;
      const z = 3;
      const w = 4;
      const fn = <T>(v: T): T => v;

      @Injectable()
      export class ComparisonAndRegexHost {
        // Unguarded brace comparison followed by regex containing \`};\`
        obj = {
          x: 1 < 2,
          y: 3 >
            /};/.source.length,
        };
        objIdent = {
          a: lo < hi,
          b: hi >
            /};/.source.length,
        };
        // Top-level arithmetic / ternary / in comparisons followed by regex
        addCmp = lo < y + z >
          /a;b/.source.length;
        subCmp = lo < hi - z >
          /a;b/.source.length;
        ternCmp = lo < hi ? y : w >
          /a;b/.source.length;
        inCmp = lo < hi in bag >
          /a;b/.source.length;
        strCmp = 'a' < 'b' + 'c' >
          /a;b/.source.length;
        tplCmp = \`a\` < \`b\` + \`c\` >
          /a;b/.source.length;
        // Valid complex TS generic types in expressions must continue to work
        validMap = new Map<string, (a?: number) => void>();
        validRec: Record<string, { a?: number }> = {};
        validCond = fn<string extends string ? 'yes' : 'no'>('yes');
        validSci = fn<1e-5 | -42>(-42);

        constructor(
          a = 1 < 2 ? 3 : 4 >
            /a,b/.source.length,
          b = lo < y + z >
            /a,b/.source.length,
          c = lo < hi - z >
            /a,b/.source.length,
          d = lo < hi ? y : w >
            /a,b/.source.length,
          e = fn<number>(20) / 2,
          @Inject('DEP') public readonly dep: MyService,
        ) {
          this.ctorArgs = [a, b, c, d, e];
        }

        ctorArgs: unknown[];
      }
    `;

    assert.equal(hasParameterProperties(src), true);
    const { mod } = await importCompiled(src, 'h8-repro.ts');
    const dep = new mod.MyService();
    const inst = new mod.ComparisonAndRegexHost(undefined, undefined, undefined, undefined, undefined, dep);

    assert.equal(inst.dep, dep);
    assert.deepEqual(inst.obj, { x: true, y: true }); // '/};/'.source.length === 2, 3 > 2 === true
    assert.deepEqual(inst.objIdent, { a: true, b: true });
    assert.equal(inst.validCond, 'yes');
    assert.equal(inst.validSci, -42);
    assert.equal(inst.validMap instanceof Map, true);
    assert.equal(inst.ctorArgs[0], 3);
    assert.equal(inst.ctorArgs[4], 10);

    const injectMeta = getInjectMetadata(mod.ComparisonAndRegexHost);
    assert.equal(injectMeta.params[5]?.token, 'DEP');

    // Verify transformDecorators directly also skips generic scan after string/template/regex literals
    const litSrc = `
      @Injectable()
      class LitCmp {
        s = 'a' < 'b' >
          /a;b/.source.length
        t = \`a\` < \`b\` >
          /a;b/.source.length
        r = /x/ < /y/ >
          /a;b/.source.length
        constructor(public ok: boolean) {}
      }
    `;
    const litOut = transformDecorators(litSrc, { filename: 'h8-lit.ts' });
    assert.ok(litOut.includes('this.s = ('));
    assert.ok(litOut.includes('this.t = ('));
    assert.ok(litOut.includes('this.r = ('));
  });

  // ==========================================================================
  // M-2: O(N^2) CPU blowup in scanTypeArgumentsInExpr on chained `<`
  // ==========================================================================
  it('M-2: handles N=5000 chained `<` comparisons in linear time without quadratic blowup', async () => {
    const N = 5000;
    const chain = Array.from({ length: N }, () => 'a').join(' < ');
    const arrChain5000 = `[${Array.from({ length: N }, () => 'a < b').join(', ')}]`;
    const chainedSrc = `
      import { Injectable } from '${DECORATORS_URL}';
      const a = 1;
      const b = 2;
      const fn = <T>(x: T) => x;

      @Injectable()
      export class LinearScanService {
        chained = ${chain};
        stillValid = a < b < fn<string>('ok');
        constructor(
          p = ${chain},
          public readonly tag: string,
        ) {}
      }
    `;
    const arrSrc5000 = `
      import { Injectable } from '${DECORATORS_URL}';
      const a = 1;
      const b = 2;
      const fn = <T>(x: T) => x;

      @Injectable()
      export class LinearArrayService5000 {
        arr = ${arrChain5000};
        stillValid = a < b < fn<string>('ok');
        constructor(
          public readonly tag: string,
        ) {}
      }
    `;

    // Warm up V8 JIT on a small sample so timing reflects algorithmic scaling
    transformDecorators('@Injectable() class W { x = a < b; constructor(public t: string) {} }');
    hasParameterProperties('class W { constructor(p = a < b, public t: string) {} }');

    // Measure our compiler directly at N=5000 (Node 24's WASM SWC parser itself backtracks quadratically / overflows at N~2000)
    const t0 = performance.now();
    assert.equal(hasParameterProperties(chainedSrc), true);
    const transformedChain = transformDecorators(chainedSrc, { filename: 'm2-linear-chain.ts' });
    const chainMs = performance.now() - t0;

    assert.ok(transformedChain.includes('this.tag = tag;'));
    assert.ok(transformedChain.includes("this.stillValid = (a < b < fn<string>('ok'));"));
    assert.ok(
      chainMs < 500,
      `Expected linear transform of N=${N} chained '<' comparisons (<500ms), took ${chainMs.toFixed(1)}ms`,
    );

    const t1 = performance.now();
    const transformedArr = transformDecorators(arrSrc5000, { filename: 'm2-linear-arr5000.ts' });
    const arrMs = performance.now() - t1;
    assert.ok(transformedArr.includes('this.tag = tag;'));
    assert.ok(
      arrMs < 500,
      `Expected linear transform of N=${N} array '<' comparisons (<500ms), took ${arrMs.toFixed(1)}ms`,
    );

    // Also verify end-to-end compileDecorators + runtime execution on unmatched `<` followed by valid generic
    const arrChain100 = `[${Array.from({ length: 100 }, () => 'a < b').join(', ')}]`;
    const runtimeSrc = `
      import { Injectable } from '${DECORATORS_URL}';
      const a = 1;
      const b = 2;
      const fn = <T>(x: T) => x;

      @Injectable()
      export class LinearRuntimeService {
        arr = ${arrChain100};
        stillValid = a < b < fn<number>(99);
        constructor(
          public readonly tag: string,
        ) {}
      }
    `;
    const { mod } = await importCompiled(runtimeSrc, 'm2-runtime.ts');
    const inst = new mod.LinearRuntimeService('ok');
    assert.equal(inst.tag, 'ok');
    assert.equal(inst.arr.length, 100);
    assert.equal(inst.arr[0], true);
    assert.equal(inst.stillValid, true);
  });

  // ==========================================================================
  // H-9: collapseInlineJs multiline semicolon-free TS object types & function() ASI
  // ==========================================================================
  it('H-9: collapses multiline semicolon-free TS object types, generic decorators, and ASI function() expressions cleanly', async () => {
    const src = `
      import { Injectable } from '${DECORATORS_URL}';

      const decCalls: string[] = [];
      function Dec<T = unknown>() {
        return (_target: any, key?: any) => {
          decCalls.push(String(key ?? 'class'));
        };
      }

      const raw: unknown = {
        a: 7,
        b: 'hello',
        nested: { x: 1, y: 'ok' },
        flag: true,
        get(k: string) { return k; },
        set(_k: string, _v: number) {},
      };
      const a = 10;
      const b = 20;

      @Dec<{
        a: number
        b: string
      }>()
      @Injectable()
      export class MultilineCollapseHost {
        constructor(public readonly id: string) {}

        map = new Map<
          string,
          {
            label: string
            count: number
          }
        >()

        store = raw as {
          get(k: string): void
          set(k: string, v: number): void
        }

        typed = raw as {
          a: number
          b: string
        }

        sat = raw satisfies {
          a: number
          b: string
        }

        nestedType = raw as {
          nested: {
            x: number
            y: string
          }
          flag: boolean
          generic: Map<string, Array<number>>
          readonly
          label?: string
          'x-key'?: number
          [k: string]: unknown
        }

        fn = function(x: number) {
          const y = x + 1
          return y
        }

        fnTypedRet = function(x: number): {
          a: number
          b: string
        } {
          const y = x + 1
          return { a: y, b: 'ok' }
        }

        asyncFn = async function(x: number) {
          const y = await Promise.resolve(x)
          return y + 1
        }

        genFn = function*(x: number) {
          yield x
          yield x + 1
        }

        arrowTyped = (p: {
          a: number
          b: string
        }): {
          sum: number
          label: string
        } => {
          const sum = p.a + 1
          return { sum, label: p.b }
        }

        optParamArrow = (p?: {
          a: number
          b: string
        }) => p?.a ?? 0

        ternaryAfterAs = (raw ? raw as {
          a: number
          b: string
        } : {
          a: 1,
          b: 'fallback'
        })

        // Verify normal JS object literals and function-expression division are NOT broken
        jsObj = {
          a,
          b,
          as: 1,
          satisfies: 2,
          method(n: number) {
            const doubled = n * 2
            return doubled
          },
        }

        fnDiv = function() {
          const v = 20
          return v
        }() / 2

        @Dec<{
          code: number
          msg: string
        }>()
        ping() {
          return this.id;
        }
      }

      export { decCalls };
    `;

    const { mod } = await importCompiled(src, 'h9-repro.ts');
    const inst = new mod.MultilineCollapseHost('srv-1');

    assert.equal(inst.id, 'srv-1');
    assert.equal(inst.map instanceof Map, true);
    assert.equal(inst.typed.a, 7);
    assert.equal(inst.typed.b, 'hello');
    assert.equal(inst.sat.a, 7);
    assert.equal(inst.nestedType.flag, true);
    assert.equal(typeof inst.store.get, 'function');
    assert.equal(inst.fn(41), 42);
    assert.deepEqual(inst.fnTypedRet(41), { a: 42, b: 'ok' });
    assert.equal(await inst.asyncFn(9), 10);
    assert.deepEqual([...inst.genFn(5)], [5, 6]);
    assert.deepEqual(inst.arrowTyped({ a: 3, b: 'hi' }), { sum: 4, label: 'hi' });
    assert.equal(inst.optParamArrow(), 0);
    assert.equal(inst.ternaryAfterAs.a, 7);
    assert.equal(inst.jsObj.a, 10);
    assert.equal(inst.jsObj.b, 20);
    assert.equal(inst.jsObj.as, 1);
    assert.equal(inst.jsObj.satisfies, 2);
    assert.equal(inst.jsObj.method(6), 12);
    assert.equal(inst.fnDiv, 10);
    assert.deepEqual(mod.decCalls, ['ping', 'class']);
  });

  // ==========================================================================
  // H-10: Valid multiline generic/union/arrow-return/indexed-access/as/satisfies/nested <T = Default>
  // ==========================================================================
  it('H-10: compiles all 6+ multiline generic, union, arrow-return, indexed-access, satisfies, and nested <T = Default> field initializers', async () => {
    const src = `
      import { Injectable } from '${DECORATORS_URL}';

      const rawNull: unknown = null;
      const rawMap: unknown = new Map<string, number>([['k', 9]]);
      const rawId: unknown = 77;
      const rawRec: unknown = { id: 77 };
      const create = <T>(v: T): T => v;
      const left = 1;
      const right = 2;
      const cond = true;

      @Injectable()
      export class MultilineInitHost {
        constructor(public readonly name: string) {}

        m1 = rawNull as Map<
          string,
          number
        > ?? new Map([['fallback', 1]])

        m2 = rawMap as Map<
          string,
          number
        > satisfies Map<string, number>

        m3 = rawMap as Map<
          string,
          number
        > as unknown

        m4 = rawMap as Map<
          string,
          number
        > !== null

        m5 = rawMap as Map<
          string,
          number
        > === rawMap

        m6 = cond ? rawMap as Map<
          string,
          number
        > : new Map()

        arr = [] as Array<
          string
          | number
        >[]

        idVal = rawId as Record<
          string,
          number
        >['id']

        propVal = (rawRec as Record<
          string,
          number
        >)['id']

        arrow = <T>(x: T): Promise<
          string
          | number
        > => Promise.resolve(String(x))

        bits = 1
          | 2
          & 3

        nested = create<
          <T = string>(x: T) => T
          | null
        >(null as any)

        // Ensure prefix ! before regex after comparison is NOT misread as postfix non-null
        prefixBangRegex = left < right > !/a;b/.test('a;b')
      }
    `;

    const { mod } = await importCompiled(src, 'h10-repro.ts');
    const inst = new mod.MultilineInitHost('ok');

    assert.equal(inst.name, 'ok');
    assert.equal(inst.m1.get('fallback'), 1);
    assert.equal(inst.m2.get('k'), 9);
    assert.equal(inst.m3, inst.m2);
    assert.equal(inst.m4, true);
    assert.equal(inst.m5, true);
    assert.equal(inst.m6.get('k'), 9);
    assert.deepEqual(inst.arr, []);
    assert.equal(inst.idVal, 77);
    assert.equal(inst.propVal, 77);
    assert.equal(await inst.arrow(123), '123');
    assert.equal(inst.bits, 1 | (2 & 3));
    assert.equal(inst.nested, null);
    assert.equal(inst.prefixBangRegex, true);
  });

  // ==========================================================================
  // H-11: Comments abutting tokens without preceding whitespace bypass ASI
  // ==========================================================================
  it('H-11: preserves ASI boundaries when // or /*\\n*/ comments directly abut field values, field types, or return types', async () => {
    const src = `
      import { Controller, Get, Injectable, Param } from '${DECORATORS_URL}';

      @Injectable()
      export class AbuttingCommentFields {
        constructor(public readonly tag: string) {}
        a = 1// line comment abutting init
        b = 2/*
        multiline block comment abutting init
        */c = 3
        d: string// line comment abutting type
        e = 4
        f: string/*
        multiline block comment abutting type
        */g = 5
        inlineOk: string/* same-line comment */ = 'yes'
        inlineMath = 10/* same-line */ + 5
      }

      @Controller('/h11')
      export class AbuttingCommentOverload {
        foo(x: string): string// comment abutting overload return type
        foo(@Param('id') x: any): any { return x; }

        bodyNextLine(): string// comment before next-line body
        { return 'next-line'; }

        bodyAfterBlock(): string/*
        block comment before next-line body
        */{ return 'block-next-line'; }
      }

      @Controller('/h11-abs')
      export abstract class AbuttingCommentAbstract {
        abstract bar(x: string): string// comment abutting abstract return type
        @Get('/baz')
        baz(@Param('id') x: any): any { return x; }

        abstract qux(x: string): string/*
        multiline block comment abutting abstract return type
        */@Get('/quux')
        quux(@Param('slug') s: any): any { return s; }
      }
    `;

    const { mod } = await importCompiled(src, 'h11-repro.ts');
    const fields = new mod.AbuttingCommentFields('t');

    assert.equal(fields.tag, 't');
    assert.equal(fields.a, 1);
    assert.equal(fields.b, 2);
    assert.equal(fields.c, 3);
    assert.equal(fields.d, undefined);
    assert.equal(fields.e, 4);
    assert.equal(fields.f, undefined);
    assert.equal(fields.g, 5);
    assert.equal(fields.inlineOk, 'yes');
    assert.equal(fields.inlineMath, 15);

    const overloadParams = getRouteParamsMetadata(mod.AbuttingCommentOverload, 'foo');
    assert.equal(overloadParams.length, 1);
    assert.equal(overloadParams[0].type, 'param');
    assert.equal(overloadParams[0].data, 'id');
    const ovInst = new mod.AbuttingCommentOverload();
    assert.equal(ovInst.bodyNextLine(), 'next-line');
    assert.equal(ovInst.bodyAfterBlock(), 'block-next-line');

    const absRoutes = getRoutesMetadata(mod.AbuttingCommentAbstract);
    assert.deepEqual(
      absRoutes.map((r) => [r.propertyKey, r.path]),
      [['baz', '/baz'], ['quux', '/quux']],
    );
    assert.equal(getRouteParamsMetadata(mod.AbuttingCommentAbstract, 'baz')[0]?.data, 'id');
    assert.equal(getRouteParamsMetadata(mod.AbuttingCommentAbstract, 'quux')[0]?.data, 'slug');
  });

  // ==========================================================================
  // H-12: scanFieldEnd & scanReturnTypeEnd must not continue across newline into `[`
  // ==========================================================================
  it('H-12: terminates typed fields and return-type overloads before newline-leading computed [SYM] members', async () => {
    const src = `
      import { Controller, Injectable, Param } from '${DECORATORS_URL}';

      export const SYM_FIELD = Symbol('symField');
      export const SYM_METHOD = Symbol('symMethod');
      export const SYM_OVERLOAD = Symbol('symOverload');

      @Injectable()
      export class ComputedAfterField {
        constructor(public readonly dep: string) {}
        name: string
        [SYM_FIELD] = 42
        tuple:
          [string, number] = ['ok', 7]
        sameLineIndexed: Record<string, number>['id'] = 99
      }

      @Controller('/h12-field')
      export class ComputedMethodAfterField {
        name: string
        [SYM_METHOD](@Param('x') x: string) {
          return x;
        }
      }

      @Controller('/h12-ret')
      export class ComputedMethodAfterOverload {
        foo(): string
        [SYM_OVERLOAD](@Param('x') x: string) {
          return x;
        }
      }
    `;

    // Verify no raw @Param leaked into transformed output
    const transformed = transformDecorators(src, { filename: 'h12-repro.ts' });
    assert.equal(transformed.includes('@Param'), false);

    const { mod } = await importCompiled(src, 'h12-repro.ts');
    const inst = new mod.ComputedAfterField('d');
    assert.equal(inst.dep, 'd');
    assert.equal(inst.name, undefined);
    assert.equal(inst[mod.SYM_FIELD], 42);
    assert.deepEqual(inst.tuple, ['ok', 7]);
    assert.equal(inst.sameLineIndexed, 99);

    const fieldMethodParams = getRouteParamsMetadata(mod.ComputedMethodAfterField, mod.SYM_METHOD);
    assert.equal(fieldMethodParams.length, 1);
    assert.equal(fieldMethodParams[0].data, 'x');

    const overloadMethodParams = getRouteParamsMetadata(mod.ComputedMethodAfterOverload, mod.SYM_OVERLOAD);
    assert.equal(overloadMethodParams.length, 1);
    assert.equal(overloadMethodParams[0].data, 'x');
  });

  // ==========================================================================
  // M-12: packages/server/register.mjs workspace lib resolver parity
  // ==========================================================================
  it('M-12: resolves workspace libs with query/hash suffixes, .tsx-before-.ts order, subpath-only libs, and trailing-slash directory imports', async () => {
    await withTempDir(async (root) => {
      fs.writeFileSync(
        path.join(root, 'nulweld.json'),
        JSON.stringify({ name: 'acme', workspace: { scope: 'acme', layout: { libsDir: 'libs' } } }),
      );

      // 1. Lib with both index.ts & index.tsx + dual.ts & dual.tsx & dual/index.tsx & onlyfile.ts
      const uiDir = path.join(root, 'libs', 'ui');
      fs.mkdirSync(path.join(uiDir, 'dual'), { recursive: true });
      fs.writeFileSync(path.join(uiDir, 'project.json'), JSON.stringify({ name: 'ui', importPath: '@acme/ui' }));
      fs.writeFileSync(path.join(uiDir, 'index.ts'), 'export const entry = "ts";\n');
      fs.writeFileSync(path.join(uiDir, 'index.tsx'), 'export const entry = "tsx";\n');
      fs.writeFileSync(path.join(uiDir, 'dual.ts'), 'export const kind = "dual-ts";\n');
      fs.writeFileSync(path.join(uiDir, 'dual.tsx'), 'export const kind = "dual-tsx";\n');
      fs.writeFileSync(path.join(uiDir, 'dual', 'index.ts'), 'export const kind = "dual-dir-ts";\n');
      fs.writeFileSync(path.join(uiDir, 'dual', 'index.tsx'), 'export const kind = "dual-dir-tsx";\n');
      fs.writeFileSync(path.join(uiDir, 'onlyfile.ts'), 'export const kind = "onlyfile";\n');
      fs.writeFileSync(path.join(uiDir, 'counter.ts'), 'export let n = 0; export function inc() { return ++n; }\n');

      // 2. Lib with src/index.tsx and src/index.ts (no root index.*)
      const srcLibDir = path.join(root, 'libs', 'src-lib');
      fs.mkdirSync(path.join(srcLibDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(srcLibDir, 'project.json'), JSON.stringify({ name: 'src-lib', importPath: '@acme/src-lib' }));
      fs.writeFileSync(path.join(srcLibDir, 'src', 'index.ts'), 'export const srcEntry = "ts";\n');
      fs.writeFileSync(path.join(srcLibDir, 'src', 'index.tsx'), 'export const srcEntry = "tsx";\n');

      // 3. Lib with src/index.mjs only
      const mjsLibDir = path.join(root, 'libs', 'mjs-lib');
      fs.mkdirSync(path.join(mjsLibDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(mjsLibDir, 'project.json'), JSON.stringify({ name: 'mjs-lib', importPath: '@acme/mjs-lib' }));
      fs.writeFileSync(path.join(mjsLibDir, 'src', 'index.mjs'), 'export const mjsEntry = "mjs";\n');

      // 4. Subpath-only lib with NO root index file at all
      const subOnlyDir = path.join(root, 'libs', 'subpath-only');
      fs.mkdirSync(path.join(subOnlyDir, 'widgets'), { recursive: true });
      fs.writeFileSync(
        path.join(subOnlyDir, 'project.json'),
        JSON.stringify({ name: 'subpath-only', importPath: '@acme/subpath-only' }),
      );
      fs.writeFileSync(path.join(subOnlyDir, 'widgets', 'card.tsx'), 'export const widget = "card";\n');

      // Consumer file inside the temp workspace
      const consumerFile = path.join(root, 'consumer.mjs');
      fs.writeFileSync(consumerFile, 'export const ok = true;\n');
      const parentURL = pathToFileURL(consumerFile).href;

      // Root entry probe order: .tsx before .ts (and src/index.tsx, src/index.mjs)
      assert.equal(resolveWorkspaceLibSpecifier('@acme/ui', parentURL), path.join(uiDir, 'index.tsx'));
      assert.equal(resolveWorkspaceLibSpecifier('@acme/src-lib', parentURL), path.join(srcLibDir, 'src', 'index.tsx'));
      assert.equal(resolveWorkspaceLibSpecifier('@acme/mjs-lib', parentURL), path.join(mjsLibDir, 'src', 'index.mjs'));

      // Query & hash suffixes stripped before lookup
      assert.equal(resolveWorkspaceLibSpecifier('@acme/ui?v=1', parentURL), path.join(uiDir, 'index.tsx'));
      assert.equal(resolveWorkspaceLibSpecifier('@acme/ui#section', parentURL), path.join(uiDir, 'index.tsx'));
      assert.equal(resolveWorkspaceLibSpecifier('@acme/ui/dual?v=2#top', parentURL), path.join(uiDir, 'dual.tsx'));
      assert.equal(resolveWorkspaceLibSpecifier('@acme/ui/dual/?v=3', parentURL), path.join(uiDir, 'dual', 'index.tsx'));

      // Subpath-only lib (no root index.*)
      assert.equal(resolveWorkspaceLibSpecifier('@acme/subpath-only', parentURL), null);
      assert.equal(
        resolveWorkspaceLibSpecifier('@acme/subpath-only/widgets/card', parentURL),
        path.join(subOnlyDir, 'widgets', 'card.tsx'),
      );

      // Extension probe order (.tsx before .ts) & trailing-slash directory semantics
      assert.equal(resolveWorkspaceLibSpecifier('@acme/ui/dual', parentURL), path.join(uiDir, 'dual.tsx'));
      assert.equal(resolveWorkspaceLibSpecifier('@acme/ui/dual/', parentURL), path.join(uiDir, 'dual', 'index.tsx'));
      assert.equal(resolveWorkspaceLibSpecifier('@acme/ui/onlyfile', parentURL), path.join(uiDir, 'onlyfile.ts'));
      assert.equal(
        resolveWorkspaceLibSpecifier('@acme/ui/onlyfile/', parentURL),
        null,
        'trailing slash must never fall back to sibling file onlyfile.ts',
      );
      // Traversal and leading-slash safety with query strings
      assert.equal(resolveWorkspaceLibSpecifier('@acme/ui/../nulweld.json?v=1', parentURL), null);
      assert.equal(resolveWorkspaceLibSpecifier('@acme/ui//dual', parentURL), null);

      // End-to-end live import via registered hooks preserving query suffixes
      registerDecoratorHooks();
      const importer = path.join(root, 'run.mjs');
      fs.writeFileSync(
        importer,
        [
          `import * as c1 from '@acme/ui/counter?v=1';`,
          `import * as c2 from '@acme/ui/counter?v=2';`,
          `import { kind as dirKind } from '@acme/ui/dual/';`,
          `import { widget } from '@acme/subpath-only/widgets/card';`,
          `export const results = { c1: c1.inc(), c2: c2.inc(), dirKind, widget };`,
        ].join('\n'),
      );
      const loaded = await import(pathToFileURL(importer).href);
      assert.deepEqual(loaded.results, {
        c1: 1,
        c2: 1, // Distinct module instance because ?v=1 vs ?v=2 suffix was preserved!
        dirKind: 'dual-dir-tsx',
        widget: 'card',
      });

      // Verify register.d.ts stays in parity
      const dts = fs.readFileSync(REGISTER_DTS_PATH, 'utf8');
      assert.match(
        dts,
        /export function resolveWorkspaceLibSpecifier\(specifier: string, parentURL\?: string\): string \| null;/,
      );
    });
  });
});
