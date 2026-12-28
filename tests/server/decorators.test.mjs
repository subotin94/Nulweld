import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  hasCodeDecorator,
  hasParameterProperties,
  needsDecoratorTransform,
  transformDecorators,
  transformDecoratorsDetailed,
  compileDecorators,
} from '../../packages/server/decorator-compiler.mjs';
import {
  registerDecoratorHooks,
  unregisterDecoratorHooks,
  isDecoratorHookRegistered,
} from '../../packages/server/register.mjs';
import * as Decorators from '../../packages/server/decorators.js';
import {
  MODULE_META,
  CONTROLLER_META,
  ROUTES_META,
  INJECTABLE_META,
  INJECT_META,
  PARAM_TYPES_META,
  ROUTE_PARAMS_META,
  GUARDS_META,
  INTERCEPTORS_META,
  PIPES_META,
  FILTERS_META,
  ROUTE_META,
  getRoutesMetadata,
  getRouteParamsMetadata,
  getInjectMetadata,
  getPipelineMetadata,
  getRouteCustomMeta,
} from '../../packages/server/metadata.js';

const DECORATORS_URL = new URL('../../packages/server/decorators.js', import.meta.url).href;
const SERVER_URL = new URL('../../packages/server/index.js', import.meta.url).href;
const ORM_URL = new URL('../../packages/orm/index.js', import.meta.url).href;
const SCHEMA_URL = new URL('../../packages/schema/index.js', import.meta.url).href;
const REGISTER_URL = new URL('../../packages/server/register.mjs', import.meta.url).href;
const REGISTER_PATH = fileURLToPath(REGISTER_URL);

/**
 * Compile TypeScript with decorators and dynamically import it via a `data:` ESM URL
 * (zero `eval` / `new Function`).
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

/**
 * Helper to create a clean temporary directory for live `module.registerHooks` file imports.
 */
function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-dec-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

// ---------------------------------------------------------------------------
// 1. Fast-Path Bailout & Lexer Edge Cases
// ---------------------------------------------------------------------------

describe('decorator-compiler — fast-path bailout & lexer edge cases', () => {
  it('bails out unmodified when no @ appears outside strings, templates, comments, and regexes', () => {
    const plain = `
      // @Controller('/ignored')
      /**
       * @Injectable()
       * @param {string} email - user@example.com
       * @returns {boolean}
       */
      export const supportEmail = 'support@nulweld.dev';
      export const altEmail = "admin@nulweld.dev";
      export const mailto = \`mailto:\${supportEmail}@relay.internal\`;
      export const emailRegex = /^[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}$/i;
      export function check(a: number, b: number): number {
        return a / b; // division not regex @NotADecorator
      }
      export class PlainHelper {
        name: string = 'plain@helper';
      }
    `;

    assert.equal(hasCodeDecorator(plain), false);
    const detailed = transformDecoratorsDetailed(plain, { filename: 'plain.ts' });
    assert.equal(detailed.transformed, false);
    assert.strictEqual(detailed.code, plain);
    assert.strictEqual(transformDecorators(plain), plain);
  });

  it('detects @ in actual code even when surrounded by strings/comments/regexes', () => {
    const src = `
      const re = /foo@bar/;
      // @Fake
      const email = 'a@b.com';
      @Injectable()
      export class RealService {}
    `;
    assert.equal(hasCodeDecorator(src), true);
  });
});

// ---------------------------------------------------------------------------
// 2. Class, Method, Field & Parameter Decorator Lowering
// ---------------------------------------------------------------------------

describe('decorator-compiler — class, method, field & param lowering', () => {
  it('lowers class decorators in standard TS bottom-to-top order and supports class replacement', async () => {
    const src = `
      export const order: string[] = [];

      function Top(tag: string) {
        order.push('eval:' + tag);
        return (target: any) => {
          order.push('apply:' + tag);
          return class extends target {
            wrappedBy = tag;
          };
        };
      }

      function Bottom(tag: string) {
        order.push('eval:' + tag);
        return (target: any) => {
          order.push('apply:' + tag);
          target.bottomTagged = true;
        };
      }

      @Top('A')
      @Bottom('B')
      export class Widget {
        kind = 'widget';
      }
    `;

    const { mod } = await importCompiled(src, 'class-order.ts');
    assert.deepEqual(mod.order, ['eval:A', 'eval:B', 'apply:B', 'apply:A']);
    const instance = new mod.Widget();
    assert.equal(instance.kind, 'widget');
    assert.equal(instance.wrappedBy, 'A');
    assert.equal(mod.Widget.bottomTagged, true);
  });

  it('supports export default class, anonymous export default class, export @Dec class, abstract class, nested classes & class expressions', async () => {
    const src1 = `
      const tags: string[] = [];
      const Tag = (t: string) => (cls: any) => { cls.__tag = t; tags.push(t); };

      @Tag('default-named')
      export default class DefaultNamed {
        value = 1;
      }
      export { tags };
    `;
    const r1 = await importCompiled(src1, 'default-named.ts');
    assert.equal(r1.mod.default.__tag, 'default-named');
    assert.equal(new r1.mod.default().value, 1);

    const src2 = `
      const Tag = (t: string) => (cls: any) => { cls.__tag = t; return class extends cls { extra = 99; }; };

      @Tag('anon-default')
      export default class {
        base = 7;
      }
    `;
    const r2 = await importCompiled(src2, 'anon-default.ts');
    const inst2 = new r2.mod.default();
    assert.equal(inst2.base, 7);
    assert.equal(inst2.extra, 99);
    assert.equal(r2.mod.default.__tag, 'anon-default');

    const src3 = `
      const Tag = (t: string) => (cls: any) => { cls.__tag = t; };

      export @Tag('after-export') abstract class AbstractBase {
        abstract compute(): number;
        baseVal = 5;
      }

      export function makeLocal() {
        @Tag('nested-local')
        class LocalClass {
          ok = true;
        }
        return LocalClass;
      }

      export const ExprClass = @Tag('class-expr') class {
        v = 123;
      };
    `;
    const r3 = await importCompiled(src3, 'variants.ts');
    assert.equal(r3.mod.AbstractBase.__tag, 'after-export');
    const LocalClass = r3.mod.makeLocal();
    assert.equal(LocalClass.__tag, 'nested-local');
    assert.equal(new LocalClass().ok, true);
    assert.equal(r3.mod.ExprClass.__tag, 'class-expr');
    assert.equal(new r3.mod.ExprClass().v, 123);
  });

  it('lowers method, static method, getter/setter, computed, async/generator, keyword-named methods, and descriptor mutations', async () => {
    const src = `
      export const ROUTE_SYM = Symbol('customRoute');
      export const recorded: Array<{ key: any; isStatic: boolean; hasDesc: boolean }> = [];

      function Track() {
        return (target: any, key: string | symbol, descriptor?: PropertyDescriptor) => {
          recorded.push({
            key,
            isStatic: typeof target === 'function',
            hasDesc: Boolean(descriptor),
          });
        };
      }

      function DoubleResult() {
        return (_target: any, _key: string, descriptor: PropertyDescriptor) => {
          const orig = descriptor.value;
          // Mutate descriptor.value in-place without returning descriptor
          descriptor.value = function (...args: any[]) {
            return orig.apply(this, args) * 2;
          };
        };
      }

      export class Demo {
        private _val = 10;

        @Track()
        @DoubleResult()
        calc(n: number): number {
          return n + 1;
        }

        @Track()
        static ping(): string {
          return 'pong';
        }

        @Track()
        get val(): number {
          return this._val;
        }

        @Track()
        set val(v: number) {
          this._val = v;
        }

        @Track()
        async get(id: string): Promise<string> {
          return 'get:' + id;
        }

        @Track()
        delete(id: string): string {
          return 'del:' + id;
        }

        @Track()
        async *stream() {
          yield 1;
          yield 2;
        }

        @Track()
        [ROUTE_SYM](): string {
          return 'sym-ok';
        }
      }
    `;

    const { mod } = await importCompiled(src, 'methods.ts');
    const d = new mod.Demo();
    assert.equal(d.calc(4), 10); // (4 + 1) * 2 via in-place descriptor mutation
    assert.equal(mod.Demo.ping(), 'pong');
    assert.equal(d.val, 10);
    d.val = 25;
    assert.equal(d.val, 25);
    assert.equal(await d.get('42'), 'get:42');
    assert.equal(d.delete('42'), 'del:42');
    assert.equal(d[mod.ROUTE_SYM](), 'sym-ok');

    const streamed = [];
    for await (const chunk of d.stream()) streamed.push(chunk);
    assert.deepEqual(streamed, [1, 2]);

    const keys = mod.recorded.map((r) => `${r.isStatic ? 'static:' : ''}${String(r.key)}`);
    assert.ok(keys.includes('calc'));
    assert.ok(keys.includes('static:ping'));
    assert.ok(keys.includes('val'));
    assert.ok(keys.includes('get'));
    assert.ok(keys.includes('delete'));
    assert.ok(keys.includes('stream'));
    assert.ok(keys.includes('Symbol(customRoute)'));
    assert.ok(mod.recorded.every((r) => r.hasDesc));
  });

  it('lowers property/field decorators including ASI (no semicolons) and multiline object types & initializers', async () => {
    const src = `
      export const fields: Array<{ key: string; isStatic: boolean; hasDesc: boolean }> = [];
      const Field = () => (target: any, key: string, desc?: any) => {
        fields.push({ key, isStatic: typeof target === 'function', hasDesc: desc !== undefined });
      };

      export class AsiEntity {
        @Field()
        id!: string

        @Field()
        static tableTag: string = 'asi'

        @Field()
        config: {
          retries: number
          label: string
        } = {
          retries: 3,
          label: 'default',
        }

        @Field()
        status: 'draft' | 'active' = 'draft'

        @Field()
        readonly notes?: string
      }
    `;

    const { mod } = await importCompiled(src, 'fields-asi.ts');
    const inst = new mod.AsiEntity();
    assert.equal(inst.status, 'draft');
    assert.deepEqual(inst.config, { retries: 3, label: 'default' });
    assert.equal(mod.AsiEntity.tableTag, 'asi');
    assert.deepEqual(
      mod.fields,
      [
        { key: 'id', isStatic: false, hasDesc: false },
        { key: 'config', isStatic: false, hasDesc: false },
        { key: 'status', isStatic: false, hasDesc: false },
        { key: 'notes', isStatic: false, hasDesc: false },
        { key: 'tableTag', isStatic: true, hasDesc: false },
      ],
    );
  });

  it('lowers method & constructor parameter decorators including destructured params and TS this-param offset', async () => {
    const src = `
      export const params: Array<{ method: any; index: number; tag: string }> = [];
      const P = (tag: string) => (_t: any, key: string | undefined, index: number) => {
        params.push({ method: key ?? 'constructor', index, tag });
      };

      export class ParamDemo {
        constructor(
          @P('c0') a: string,
          @P('c1-a') @P('c1-b') b: number,
        ) {}

        handle(
          this: ParamDemo,
          @P('m0') id: string,
          @P('m1') { name }: { name: string },
        ) {
          return id + ':' + name;
        }
      }
    `;

    const { mod } = await importCompiled(src, 'params.ts');
    const inst = new mod.ParamDemo('x', 1);
    assert.equal(inst.handle('7', { name: 'ada' }), '7:ada');

    // Method param decorators run before constructor param decorators; stacked decorators apply bottom-to-top
    assert.deepEqual(mod.params, [
      { method: 'handle', index: 0, tag: 'm0' },
      { method: 'handle', index: 1, tag: 'm1' },
      { method: 'constructor', index: 0, tag: 'c0' },
      { method: 'constructor', index: 1, tag: 'c1-b' },
      { method: 'constructor', index: 1, tag: 'c1-a' },
    ]);
  });

  it('preserves leading shebangs and handles regex literals inside field initializers & decorators', async () => {
    const src = `#!/usr/bin/env node
      const Tag = (_re: RegExp) => (cls: any) => { cls.tagged = true; };

      @Tag(/^[a-z]+@[a-z]+\\)$/)
      export class RegexFieldDemo {
        patterns = [/foo;"@bar/g, /baz/i]
        flag = !/a@b/.test('x')
      }
    `;
    const js = compileDecorators(src, 'shebang.ts', { importSource: DECORATORS_URL });
    assert.ok(js.startsWith('#!/usr/bin/env node\n'));
    // Strip shebang for data: import verification
    const withoutShebang = js.replace(/^#![^\n]*\n/, '');
    const mod = await import(`data:text/javascript;base64,${Buffer.from(withoutShebang, 'utf8').toString('base64')}`);
    assert.equal(mod.RegexFieldDemo.tagged, true);
    const inst = new mod.RegexFieldDemo();
    assert.equal(inst.patterns.length, 2);
    assert.equal(inst.flag, true);
  });

  it('preserves ASI statement separation when collapsing multiline decorator callbacks while maintaining 1:1 line numbers', async () => {
    const src = [
      `import { UseGuards, Controller, Get } from ${JSON.stringify(DECORATORS_URL)};`, // 1
      `@Controller('/asi-guard')`,                                                     // 2
      `@UseGuards((ctx: any) => {`,                                                    // 3
      `  const a = 1`,                                                                 // 4
      `  const b = 2`,                                                                 // 5
      `  const obj = {`,                                                               // 6
      `    sum: a + b,`,                                                               // 7
      `  }`,                                                                           // 8
      `  return obj.sum > 0 && ctx !== null`,                                          // 9
      `})`,                                                                            // 10
      `@UseGuards({`,                                                                  // 11
      `  canActivate(ctx: any): boolean {`,                                            // 12
      `    const ok = ctx`,                                                            // 13
      `      ?.allowed`,                                                               // 14
      `    if (!ok)`,                                                                  // 15
      `      return false`,                                                            // 16
      `    return true`,                                                               // 17
      `  },`,                                                                          // 18
      `})`,                                                                            // 19
      `export class AsiGuardController {`,                                             // 20
      `  @Get('/ping')`,                                                               // 21
      `  ping() {`,                                                                    // 22
      `    return 'line-23';`,                                                         // 23
      `  }`,                                                                           // 24
      `}`,                                                                             // 25
    ].join('\n');

    const { mod, js } = await importCompiled(src, 'asi-guard.ts');
    // Line 23 must still align on line 23!
    const jsLines = js.split('\n');
    assert.ok(jsLines[22].includes(`return 'line-23'`), `Expected line 23 preserved, got: ${jsLines[22]}`);
    const guards = getPipelineMetadata(mod.AsiGuardController, GUARDS_META);
    assert.equal(guards.length, 2);
    assert.equal(guards[0]({}), true);
    assert.equal(guards[1].canActivate({ allowed: true }), true);
    assert.equal(guards[1].canActivate({ allowed: false }), false);
  });

  it('excludes class generic type parameters from static __nulweldParamTypes', async () => {
    const src = `
      import { Injectable } from ${JSON.stringify(DECORATORS_URL)};

      export class RealDep { tag = 'real'; }

      @Injectable()
      export class GenericService<T, const U extends { id: string } = { id: string }, out V = unknown> {
        constructor(
          private readonly item: T,
          private readonly extra: U,
          private readonly dep: RealDep,
          private readonly other?: V | null,
        ) {}
      }
    `;

    const { mod } = await importCompiled(src, 'generic-class.ts');
    assert.deepEqual(mod.GenericService.__nulweldParamTypes, [
      undefined,
      undefined,
      mod.RealDep,
      undefined,
    ]);
    const inst = new mod.GenericService('hello', { id: '1' }, new mod.RealDep(), 42);
    assert.equal(inst.item, 'hello');
    assert.equal(inst.dep.tag, 'real');
  });

  it('handles < comparison operators and generic calls in default parameter values without corrupting subsequent params', async () => {
    const src = `
      import { Injectable } from ${JSON.stringify(DECORATORS_URL)};

      export class Dep { ok = true; }

      @Injectable()
      export class ComparisonDefaultService {
        constructor(
          public readonly flag: boolean = 1 < 2,
          private readonly dep: Dep = new Dep(),
          public readonly map: Map<string, number> = new Map<string, number>(),
          public readonly cmp2: boolean = 5 > 3 && 2 < 4,
        ) {}
      }
    `;

    const { mod } = await importCompiled(src, 'cmp-default.ts');
    assert.deepEqual(mod.ComparisonDefaultService.__nulweldParamTypes, [
      undefined,
      mod.Dep,
      Map,
      undefined,
    ]);
    const inst = new mod.ComparisonDefaultService();
    assert.equal(inst.flag, true);
    assert.equal(inst.dep.ok, true);
    assert.ok(inst.map instanceof Map);
    assert.equal(inst.cmp2, true);
  });

  it('distinguishes TypeScript postfix non-null assertion ! from prefix ! during ASI field scanning', async () => {
    const src = `
      import { Entity, Column } from ${JSON.stringify(DECORATORS_URL)};

      (globalThis as any).__resolveTestVal = 'from-global';

      @Entity('postfix_bang')
      export class PostfixBangEntity {
        @Column() a = (globalThis as any).__resolveTestVal!
        @Column() b: string = 'ok'
        @Column() c = !/foo@bar/.test('baz')
        @Column() d = 1 !=
          2
      }
    `;

    const { mod } = await importCompiled(src, 'postfix-bang.ts');
    const cols = mod.PostfixBangEntity[Symbol.for('nulweld.columns')];
    assert.deepEqual(Object.keys(cols), ['a', 'b', 'c', 'd']);
    const inst = new mod.PostfixBangEntity();
    assert.equal(inst.a, 'from-global');
    assert.equal(inst.b, 'ok');
    assert.equal(inst.c, true);
    assert.equal(inst.d, true);
    delete globalThis.__resolveTestVal;
  });

  it('handles multiline decorators containing // line comments and preserves source line numbers', async () => {
    const src = [
      `import { Controller, Get } from ${JSON.stringify(DECORATORS_URL)};`, // line 1
      `@Controller({`,                                                       // line 2
      `  // controller prefix comment`,                                      // line 3
      `  prefix: '/orders',`,                                                // line 4
      `  tags: ['Orders'],`,                                                 // line 5
      `})`,                                                                  // line 6
      `export class LineCheckController {`,                                  // line 7
      `  @Get('/fail')`,                                                     // line 8
      `  failHere() {`,                                                      // line 9
      `    return new Error('boom');`,                                       // line 10
      `  }`,                                                                 // line 11
      `}`,                                                                   // line 12
    ].join('\n');

    const { mod, js } = await importCompiled(src, 'line-check.ts');
    const jsLines = js.split('\n');
    // Line 10 in original source (`return new Error('boom');`) must still be on line 10!
    assert.ok(jsLines[9].includes(`return new Error('boom')`), `Expected line 10 to match, got: ${jsLines[9]}`);
    const ctrl = new mod.LineCheckController();
    assert.equal(ctrl.failHere().message, 'boom');
  });
});

// ---------------------------------------------------------------------------
// 3. Constructor Parameter Types, Parameter Properties & Subclass super()
// ---------------------------------------------------------------------------

describe('decorator-compiler — constructor param types, parameter properties & super()', () => {
  it('emits static __nulweldParamTypes, parameter property assignments, and excludes primitives / @Inject / local interfaces', async () => {
    const src = `
      import { Injectable, Inject, Optional } from ${JSON.stringify(DECORATORS_URL)};

      export const CONFIG_TOKEN = Symbol('CONFIG');
      export interface AppConfig { port: number }
      export class OrdersService {}
      export class LoggerService {}

      @Injectable()
      export class CheckoutService {
        constructor(
          private readonly orders: OrdersService,
          @Inject(CONFIG_TOKEN) public readonly cfg: AppConfig,
          protected label: string = 'default',
          count: number = 0,
          active: boolean = true,
          @Optional() private logger?: LoggerService | null,
        ) {}
      }
    `;

    const { mod } = await importCompiled(src, 'ctor-di.ts');
    assert.deepEqual(mod.CheckoutService.__nulweldParamTypes, [
      mod.OrdersService,
      undefined, // @Inject(CONFIG_TOKEN)
      undefined, // string
      undefined, // number
      undefined, // boolean
      mod.LoggerService, // LoggerService | null unwrapped cleanly
    ]);
    assert.deepEqual(mod.CheckoutService[PARAM_TYPES_META], mod.CheckoutService.__nulweldParamTypes);

    const orders = new mod.OrdersService();
    const logger = new mod.LoggerService();
    const svc = new mod.CheckoutService(orders, { port: 4000 }, undefined, 3, false, logger);
    assert.strictEqual(svc.orders, orders);
    assert.deepEqual(svc.cfg, { port: 4000 });
    assert.equal(svc.label, 'default');
    assert.strictEqual(svc.logger, logger);

    const injectMeta = getInjectMetadata(mod.CheckoutService);
    assert.equal(injectMeta.params[1].token, mod.CONFIG_TOKEN);
    assert.equal(injectMeta.params[5].optional, true);
  });

  it('warns clearly and emits undefined when constructor param references an `import type` binding without @Inject', () => {
    const src = `
      import type { TypeOnlyService } from './fake.ts';
      import { type AlsoTypeOnly, RealService } from './real.ts';
      import { Injectable, Inject } from '@nulweld/server';

      @Injectable()
      export class WarnedService {
        constructor(
          private readonly a: TypeOnlyService,
          @Inject('TOKEN') private readonly b: AlsoTypeOnly,
          private readonly c: RealService,
        ) {}
      }
    `;

    const warnings = [];
    const res = transformDecoratorsDetailed(src, {
      filename: 'warned.ts',
      onWarning: (w) => warnings.push(w),
    });

    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes('TypeOnlyService'));
    assert.ok(warnings[0].includes('import type'));
    assert.ok(res.code.includes('static __nulweldParamTypes = [undefined, undefined, RealService];'));
  });

  it('preserves subclass super(...) execution order for parameter properties (including branching super, super.method(), comments, and strings)', async () => {
    const src = `
      import { Injectable } from ${JSON.stringify(DECORATORS_URL)};

      export class BaseService {
        baseTag: string;
        initLog: string[] = [];
        constructor(tag: string) {
          this.baseTag = tag;
        }
        onInit() {
          this.initLog.push('base-init:' + this.baseTag);
        }
      }

      @Injectable()
      export class DerivedService extends BaseService {
        afterTag: string;
        constructor(
          private readonly name: string,
          public readonly flag: boolean,
        ) {
          // super() in comment must be ignored
          const fake = 'super() in string must be ignored';
          const helper = () => 'arrow fn';
          if (flag) {
            super('branch-true:' + helper());
          } else {
            super('branch-false');
          }
          super.onInit();
          this.afterTag = this.name + ':' + fake.length;
        }
      }
    `;

    const { mod } = await importCompiled(src, 'subclass-super.ts');
    const a = new mod.DerivedService('alpha', true);
    assert.equal(a.baseTag, 'branch-true:arrow fn');
    assert.equal(a.name, 'alpha');
    assert.equal(a.flag, true);
    assert.deepEqual(a.initLog, ['base-init:branch-true:arrow fn']);
    assert.ok(a.afterTag.startsWith('alpha:'));

    const b = new mod.DerivedService('beta', false);
    assert.equal(b.baseTag, 'branch-false');
    assert.equal(b.name, 'beta');
    assert.equal(b.flag, false);
  });
});

// ---------------------------------------------------------------------------
// 4. Runtime Decorators (`packages/server/decorators.js`) Metadata Shapes
// ---------------------------------------------------------------------------

describe('decorators.js — Server & ORM runtime metadata registry', () => {
  it('attaches exact Symbol.for("nulweld.*") server metadata shapes across Module, Global, Controller, routes, params, pipeline & auth decorators', async () => {
    const src = `
      import {
        Module, Global, Controller, Injectable, Inject, Optional,
        Get, Post, Put, Patch, Delete, Head, Options,
        HttpCode, Header, Param, Query, Body, Headers, Req, Ctx,
        UseGuards, UseInterceptors, UsePipes, UseFilters,
        SetMetadata, Public, RequireRoles, RequirePermissions, Version,
      } from ${JSON.stringify(DECORATORS_URL)};

      export const TOKEN = Symbol('CFG');
      export class GuardA {}
      export class GuardB {}
      export class InterA {}
      export class PipeA {}
      export class FilterA {}

      @Injectable({ scope: 'REQUEST' })
      export class SampleService {
        @Inject(TOKEN)
        @Optional()
        config!: unknown;
      }

      @Controller('/api/items')
      @Version('1')
      @UseGuards(GuardA)
      @UseInterceptors(InterA)
      @UsePipes(PipeA)
      @UseFilters(FilterA)
      @Header('X-Controller', 'items')
      export class ItemsController {
        constructor(private readonly svc: SampleService) {}

        @Get('/')
        @Public()
        @SetMetadata('feature', 'catalog')
        list(@Query('page') page: string, @Headers('x-req') hdr: string, @Req() req: Request, @Ctx() ctx: any) {
          return { page, hdr, req, ctx };
        }

        @Post('/')
        @HttpCode(201)
        @Header('X-Created', 'true')
        @UseGuards(GuardB)
        @RequireRoles('ADMIN', 'EDITOR')
        @RequirePermissions('items.write')
        create(@Body(PipeA) payload: any) {
          return payload;
        }

        @Put('/:id') update(@Param('id', PipeA) id: string) { return id; }
        @Patch('/:id') patch(@Param('id') id: string) { return id; }
        @Delete('/:id') remove(@Param('id') id: string) { return id; }
        @Head('/:id') check() {}
        @Options('/') opts() {}
      }

      @Global()
      @Module({
        controllers: [ItemsController],
        providers: [SampleService],
        exports: [SampleService],
      })
      export class ItemsModule {}
    `;

    const { mod } = await importCompiled(src, 'server-meta.ts');

    // Module + Global
    assert.equal(mod.ItemsModule[MODULE_META].global, true);
    assert.deepEqual(mod.ItemsModule[MODULE_META].controllers, [mod.ItemsController]);
    assert.deepEqual(mod.ItemsModule[MODULE_META].providers, [mod.SampleService]);
    assert.deepEqual(mod.ItemsModule[MODULE_META].exports, [mod.SampleService]);

    // Injectable + property @Inject/@Optional
    assert.deepEqual(mod.SampleService[INJECTABLE_META], { scope: 'REQUEST' });
    const svcInject = getInjectMetadata(mod.SampleService);
    assert.deepEqual(svcInject.properties.config, { token: mod.TOKEN, optional: true });

    // Controller + Routes
    assert.equal(mod.ItemsController[CONTROLLER_META].prefix, '/api/items');
    assert.deepEqual(mod.ItemsController.__nulweldParamTypes, [mod.SampleService]);
    const routes = getRoutesMetadata(mod.ItemsController);
    assert.deepEqual(
      routes.map((r) => `${r.method} ${r.path} -> ${String(r.propertyKey)}`),
      [
        'GET / -> list',
        'POST / -> create',
        'PUT /:id -> update',
        'PATCH /:id -> patch',
        'DELETE /:id -> remove',
        'HEAD /:id -> check',
        'OPTIONS / -> opts',
      ],
    );

    // Route params
    assert.deepEqual(getRouteParamsMetadata(mod.ItemsController, 'list'), [
      { index: 0, type: 'query', data: 'page' },
      { index: 1, type: 'headers', data: 'x-req' },
      { index: 2, type: 'req' },
      { index: 3, type: 'ctx' },
    ]);
    assert.deepEqual(getRouteParamsMetadata(mod.ItemsController, 'create'), [
      { index: 0, type: 'body', pipes: [mod.PipeA] },
    ]);
    assert.deepEqual(getRouteParamsMetadata(mod.ItemsController, 'update'), [
      { index: 0, type: 'param', data: 'id', pipes: [mod.PipeA] },
    ]);

    // Pipeline metadata
    assert.deepEqual(getPipelineMetadata(mod.ItemsController, GUARDS_META), [mod.GuardA]);
    assert.deepEqual(getPipelineMetadata(mod.ItemsController, GUARDS_META, 'create'), [mod.GuardB]);
    assert.deepEqual(getPipelineMetadata(mod.ItemsController, INTERCEPTORS_META), [mod.InterA]);
    assert.deepEqual(getPipelineMetadata(mod.ItemsController, PIPES_META), [mod.PipeA]);
    assert.deepEqual(getPipelineMetadata(mod.ItemsController, FILTERS_META), [mod.FilterA]);

    // Custom route metadata (Public, Roles, Permissions, HttpCode, Header, Version, SetMetadata)
    const listMeta = getRouteCustomMeta(mod.ItemsController, 'list');
    assert.equal(listMeta.isPublic, true);
    assert.equal(listMeta.feature, 'catalog');
    assert.equal(listMeta.version, '1');
    assert.deepEqual(listMeta.headers, { 'X-Controller': 'items' });

    const createMeta = getRouteCustomMeta(mod.ItemsController, 'create');
    assert.equal(createMeta.status, 201);
    assert.deepEqual(createMeta.headers, { 'X-Controller': 'items', 'X-Created': 'true' });
    assert.deepEqual(createMeta.roles, ['ADMIN', 'EDITOR']);
    assert.deepEqual(createMeta.permissions, ['items.write']);
  });

  it('attaches exact Symbol.for("nulweld.*") ORM metadata shapes including @Entity, columns, relations, @Index and @Version', async () => {
    const src = `
      import {
        Entity, Column, PrimaryColumn, PrimaryGeneratedColumn,
        ManyToOne, OneToMany, OneToOne, ManyToMany,
        CreateDateColumn, UpdateDateColumn, DeleteDateColumn, VersionColumn, Version, Index,
      } from ${JSON.stringify(DECORATORS_URL)};

      @Entity('customers')
      @Index('uq_customers_email', ['email'], { unique: true })
      export class Customer {
        @PrimaryGeneratedColumn('uuid')
        id!: string;

        @Column({ type: 'varchar', length: 120 })
        @Index()
        email!: string;

        @OneToMany(() => Order, (o) => o.customer, { cascade: ['insert', 'update'] })
        orders!: Order[];

        @Version()
        lockVersion!: number;
      }

      @Entity({ name: 'Order', table: 'orders' })
      @Index(['customerId', 'status'])
      export class Order {
        @PrimaryColumn('uuid')
        id!: string;

        @Column('varchar', { length: 64 })
        orderNumber!: string;

        @Column({ type: 'enum', enum: ['draft', 'confirmed'], default: 'draft' })
        status!: string;

        @ManyToOne(() => Customer, { foreignKey: 'customerId', onDelete: 'RESTRICT' })
        customer!: Customer;

        @OneToOne(() => Customer, { owner: false, mappedBy: 'latestOrder' })
        ownerRef?: Customer;

        @ManyToMany(() => Customer, { joinTable: 'order_watchers' })
        watchers?: Customer[];

        @CreateDateColumn()
        createdAt!: Date;

        @UpdateDateColumn()
        updatedAt!: Date;

        @DeleteDateColumn()
        deletedAt!: Date | null;

        @VersionColumn()
        version!: number;
      }
    `;

    const { mod } = await importCompiled(src, 'orm-meta.ts');
    const ENTITY_SYM = Symbol.for('nulweld.entity');
    const COLS_SYM = Symbol.for('nulweld.columns');
    const RELS_SYM = Symbol.for('nulweld.relations');
    const IDXS_SYM = Symbol.for('nulweld.indexes');

    assert.deepEqual(mod.Customer[ENTITY_SYM], { name: 'Customer', table: 'customers' });
    assert.equal(mod.Customer[COLS_SYM].id.primary, true);
    assert.equal(mod.Customer[COLS_SYM].id.generated, 'uuidv7');
    assert.equal(mod.Customer[COLS_SYM].lockVersion.isVersion, true);
    assert.equal(mod.Customer[RELS_SYM].orders.kind, 'oneToMany');
    assert.equal(mod.Customer[RELS_SYM].orders.mappedBy, 'customer');
    assert.equal(mod.Customer[RELS_SYM].orders.target(), mod.Order);

    assert.equal(mod.Customer[IDXS_SYM].length, 2);
    assert.ok(mod.Customer[IDXS_SYM].some((i) => i.name === 'uq_customers_email' && i.unique === true));
    assert.ok(mod.Customer[IDXS_SYM].some((i) => i.columns[0] === 'email'));

    assert.deepEqual(mod.Order[ENTITY_SYM], { name: 'Order', table: 'orders' });
    assert.equal(mod.Order[COLS_SYM].id.primary, true);
    assert.equal(mod.Order[COLS_SYM].createdAt.isCreatedAt, true);
    assert.equal(mod.Order[COLS_SYM].updatedAt.isUpdatedAt, true);
    assert.equal(mod.Order[COLS_SYM].deletedAt.isDeletedAt, true);
    assert.equal(mod.Order[COLS_SYM].version.isVersion, true);
    assert.equal(mod.Order[RELS_SYM].customer.kind, 'manyToOne');
    assert.equal(mod.Order[RELS_SYM].customer.foreignKey, 'customerId');
    assert.equal(mod.Order[RELS_SYM].ownerRef.kind, 'oneToOne');
    assert.equal(mod.Order[RELS_SYM].watchers.kind, 'manyToMany');
    assert.equal(mod.Order[IDXS_SYM].length, 1);
    assert.deepEqual(mod.Order[IDXS_SYM][0].columns, ['customerId', 'status']);
  });
});

// ---------------------------------------------------------------------------
// 5. Live `module.registerHooks` `.ts` / `.mts` Import Execution
// ---------------------------------------------------------------------------

describe('register.mjs — live module.registerHooks .ts/.mts import execution', () => {
  it('transparently compiles and imports real decorated .ts and .mts files with cross-file TS imports', async () => {
    assert.equal(isDecoratorHookRegistered(), true);

    await withTempDir(async (dir) => {
      const plainTs = path.join(dir, 'plain.ts');
      const serviceTs = path.join(dir, 'greeter.service.ts');
      const controllerMts = path.join(dir, 'greeter.controller.mts');

      // Plain non-decorated TS file (hits fast-path bailout -> native Node TS stripping)
      fs.writeFileSync(
        plainTs,
        `export function formatGreeting(prefix: string, name: string): string {
          return \`\${prefix}, \${name}! (contact@nulweld.dev)\`;
        }\n`,
      );

      // Decorated .ts service
      fs.writeFileSync(
        serviceTs,
        `import { Injectable } from ${JSON.stringify(DECORATORS_URL)};
        import { formatGreeting } from './plain.ts';

        @Injectable()
        export class GreeterService {
          greet(name: string): string {
            return formatGreeting('Hello', name);
          }
        }\n`,
      );

      // Decorated .mts controller importing .ts service + constructor parameter property
      fs.writeFileSync(
        controllerMts,
        `import { Controller, Get, Param } from ${JSON.stringify(DECORATORS_URL)};
        import { GreeterService } from './greeter.service.ts';

        @Controller('/greet')
        export class GreeterController {
          constructor(private readonly greeter: GreeterService) {}

          @Get('/:name')
          sayHello(@Param('name') name: string): string {
            return this.greeter.greet(name);
          }
        }\n`,
      );

      const svcMod = await import(pathToFileURL(serviceTs).href);
      const ctrlMod = await import(pathToFileURL(controllerMts).href);

      assert.deepEqual(ctrlMod.GreeterController.__nulweldParamTypes, [svcMod.GreeterService]);
      assert.equal(ctrlMod.GreeterController[CONTROLLER_META].prefix, '/greet');

      const instance = new ctrlMod.GreeterController(new svcMod.GreeterService());
      assert.equal(instance.sayHello('Nulweld'), 'Hello, Nulweld! (contact@nulweld.dev)');
    });
  });

  it('works via CLI `node --import ./packages/server/register.mjs app.ts` subprocess', async () => {
    await withTempDir(async (dir) => {
      const appTs = path.join(dir, 'cli-app.ts');
      fs.writeFileSync(
        appTs,
        `import { Controller, Get, Injectable } from ${JSON.stringify(DECORATORS_URL)};

        @Injectable()
        class MathService {
          double(n: number): number { return n * 2; }
        }

        @Controller('/math')
        class MathController {
          constructor(private readonly math: MathService) {}

          @Get('/double')
          run(n: number): number { return this.math.double(n); }
        }

        const ctrl = new MathController(new MathService());
        console.log(JSON.stringify({
          prefix: (MathController as any)[Symbol.for('nulweld.controller')].prefix,
          paramType: (MathController as any).__nulweldParamTypes[0].name,
          value: ctrl.run(21),
        }));
        `,
      );

      const stdout = execFileSync(
        process.execPath,
        ['--import', pathToFileURL(REGISTER_PATH).href, appTs],
        { encoding: 'utf8' },
      ).trim();

      const parsed = JSON.parse(stdout);
      assert.deepEqual(parsed, {
        prefix: '/math',
        paramType: 'MathService',
        value: 42,
      });
    });
  });

  it('handles braceless if/else super(...), export default @Dec class, bare decorators, @ inside decorator strings, and BaseEntity sibling isolation', async () => {
    const src = `
      import {
        Injectable, Global, Public, Optional, Entity, Column,
        PrimaryGeneratedColumn, CreateDateColumn, Index, Module, Controller, Get, Req, Ctx,
      } from ${JSON.stringify(DECORATORS_URL)};

      class Base {
        tag: string;
        constructor(tag: string) { this.tag = tag; }
      }

      @Injectable
      export class BracelessDerived extends Base {
        constructor(private readonly code: number, flag: boolean) {
          if (flag) super('yes');
          else super('no');
        }
      }

      export class BaseRecord {
        @PrimaryGeneratedColumn('uuid')
        id!: string;

        @CreateDateColumn
        createdAt!: Date;
      }

      @Entity('alpha_records')
      export class AlphaRecord extends BaseRecord {
        @Column({ default: () => 'alpha@nulweld.dev' })
        @Index
        email!: string;
      }

      @Entity('beta_records')
      export class BetaRecord extends BaseRecord {
        @Column
        title!: string;
      }

      @Global
      @Module({ providers: [BracelessDerived] })
      export class BareGlobalModule {}

      export default @Controller('/bare') class BareController {
        constructor(@Optional private readonly missing?: BracelessDerived) {}

        @Get('/info')
        @Public
        info(@Req req: any, @Ctx ctx: any) {
          return { req, ctx, missing: this.missing };
        }
      }
    `;

    const { mod } = await importCompiled(src, 'edge-cases.ts');
    const d1 = new mod.BracelessDerived(10, true);
    const d2 = new mod.BracelessDerived(20, false);
    assert.equal(d1.tag, 'yes');
    assert.equal(d1.code, 10);
    assert.equal(d2.tag, 'no');
    assert.equal(d2.code, 20);

    // Sibling entity column metadata must not leak across subclasses
    const COLS = Symbol.for('nulweld.columns');
    assert.deepEqual(Object.keys(mod.BaseRecord[COLS]), ['id', 'createdAt']);
    assert.deepEqual(Object.keys(mod.AlphaRecord[COLS]), ['email']);
    assert.deepEqual(Object.keys(mod.BetaRecord[COLS]), ['title']);
    assert.equal(mod.AlphaRecord[COLS].email.default(), 'alpha@nulweld.dev');

    // Bare decorators without ()
    assert.equal(mod.BareGlobalModule[MODULE_META].global, true);
    assert.equal(mod.default[CONTROLLER_META].prefix, '/bare');
    assert.equal(getRouteCustomMeta(mod.default, 'info').isPublic, true);
    assert.deepEqual(getRouteParamsMetadata(mod.default, 'info'), [
      { index: 0, type: 'req' },
      { index: 1, type: 'ctx' },
    ]);
    assert.equal(getInjectMetadata(mod.default).params[0].optional, true);
  });

  it('supports programmatic unregisterDecoratorHooks() and re-registration with custom options', () => {
    const before = isDecoratorHookRegistered();
    assert.equal(before, true);
    unregisterDecoratorHooks();
    assert.equal(isDecoratorHookRegistered(), false);
    const handle = registerDecoratorHooks();
    assert.equal(handle.isActive(), true);
    assert.equal(isDecoratorHookRegistered(), true);
    // Calling registerDecoratorHooks() again is idempotent
    const sameHandle = registerDecoratorHooks();
    assert.strictEqual(sameHandle, handle);
  });

  it('handles query-string cache-busting on .ts imports via registerHooks', async () => {
    await withTempDir(async (dir) => {
      const fileTs = path.join(dir, 'cache-bust.ts');
      fs.writeFileSync(
        fileTs,
        `import { Injectable } from ${JSON.stringify(DECORATORS_URL)};
        @Injectable()
        export class BustService { version = 1; }\n`,
      );
      const baseHref = pathToFileURL(fileTs).href;
      const m1 = await import(`${baseHref}?v=1`);
      const m2 = await import(`${baseHref}?v=2`);
      assert.equal(new m1.BustService().version, 1);
      assert.equal(new m2.BustService().version, 1);
      assert.notStrictEqual(m1.BustService, m2.BustService);
    });
  });
});

// ---------------------------------------------------------------------------
// 6. Full End-to-End Integration with @nulweld/server + @nulweld/orm + @nulweld/schema
// ---------------------------------------------------------------------------

describe('end-to-end — decorated @Module/@Controller/@Injectable/@Entity via createServer() & DataSource', () => {
  it('executes decorated @Entity classes with relations, soft-delete, indexes, and optimistic locking through @nulweld/orm DataSource', async () => {
    const { DataSource, OptimisticLockError, eq } = await import(ORM_URL);

    await withTempDir(async (dir) => {
      const entitiesTs = path.join(dir, 'entities.ts');
      fs.writeFileSync(
        entitiesTs,
        `import {
          Entity, Column, PrimaryGeneratedColumn,
          ManyToOne, OneToMany, CreateDateColumn, UpdateDateColumn,
          DeleteDateColumn, VersionColumn, Version, Index,
        } from ${JSON.stringify(DECORATORS_URL)};

        @Entity('e2e_customers')
        @Index('uq_e2e_customers_email', ['email'], { unique: true })
        export class CustomerEntity {
          @PrimaryGeneratedColumn('uuid')
          id!: string;

          @Column({ type: 'varchar', length: 120 })
          name!: string;

          @Column({ type: 'varchar', length: 160 })
          email!: string;

          @OneToMany(() => OrderEntity, (o: OrderEntity) => o.customer)
          orders!: OrderEntity[];

          @Version()
          lockVer!: number;

          @CreateDateColumn()
          createdAt!: Date;
        }

        @Entity('e2e_orders')
        @Index('uq_e2e_orders_number', ['orderNumber'], { unique: true })
        export class OrderEntity {
          @PrimaryGeneratedColumn('uuid')
          id!: string;

          @Column({ type: 'varchar', length: 64 })
          orderNumber!: string;

          @Column({ type: 'varchar', length: 32, default: 'draft' })
          status!: string;

          @Column({ type: 'int', default: 0 })
          totalCents!: number;

          @ManyToOne(() => CustomerEntity, { foreignKey: 'customerId', onDelete: 'RESTRICT' })
          customer!: CustomerEntity;

          @Column({ type: 'uuid' })
          customerId!: string;

          @CreateDateColumn()
          createdAt!: Date;

          @UpdateDateColumn()
          updatedAt!: Date;

          @DeleteDateColumn()
          deletedAt!: Date | null;

          @VersionColumn()
          version!: number;
        }
        `,
      );

      const { CustomerEntity, OrderEntity } = await import(pathToFileURL(entitiesTs).href);

      const ds = new DataSource({
        type: 'sqlite',
        database: ':memory:',
        synchronize: true,
        entities: [CustomerEntity, OrderEntity],
      });
      await ds.initialize();

      try {
        const customersRepo = ds.getRepository(CustomerEntity);
        const ordersRepo = ds.getRepository(OrderEntity);

        const customer = await customersRepo.save({
          name: 'Ada Lovelace',
          email: 'ada@nulweld.dev',
        });
        assert.ok(customer instanceof CustomerEntity);
        assert.ok(customer.id);
        assert.equal(customer.lockVer, 1);

        const order = await ordersRepo.save({
          orderNumber: 'ORD-1001',
          status: 'confirmed',
          totalCents: 4990,
          customerId: customer.id,
        });
        assert.ok(order instanceof OrderEntity);
        assert.equal(order.version, 1);
        assert.equal(order.deletedAt, null);

        // Batched relation loading (N:1 and 1:N)
        const loadedOrder = await ordersRepo.findOne({
          where: { id: eq(order.id) },
          relations: { customer: true },
        });
        assert.equal(loadedOrder.customer.email, 'ada@nulweld.dev');

        const loadedCustomer = await customersRepo.findOne({
          where: { id: eq(customer.id) },
          relations: { orders: true },
        });
        assert.equal(loadedCustomer.orders.length, 1);
        assert.equal(loadedCustomer.orders[0].orderNumber, 'ORD-1001');

        // Optimistic locking via @VersionColumn()
        const updated = await ordersRepo.save({
          ...loadedOrder,
          totalCents: 5500,
        });
        assert.equal(updated.version, 2);

        await assert.rejects(
          () => ordersRepo.save({ ...order, totalCents: 9999 }), // stale version: 1
          (err) => err instanceof OptimisticLockError,
        );

        // Soft delete & restore via @DeleteDateColumn()
        await ordersRepo.softDelete({ id: eq(order.id) });
        assert.equal(await ordersRepo.count(), 0);
        const withDel = await ordersRepo.find({ withDeleted: true });
        assert.equal(withDel.length, 1);
        assert.ok(withDel[0].deletedAt instanceof Date);

        await ordersRepo.restore({ id: eq(order.id) });
        assert.equal(await ordersRepo.count(), 1);
      } finally {
        await ds.destroy();
      }
    });
  });

  it('boots a full decorated @Module/@Global/@Controller/@Injectable/@Entity app via createServer() and serves HTTP via app.fetch()', async () => {
    const { createServer, JwtService } = await import(SERVER_URL);

    await withTempDir(async (dir) => {
      const appTs = path.join(dir, 'full-app.ts');
      fs.writeFileSync(
        appTs,
        `import {
          Module, Global, Controller, Injectable, Inject, Optional,
          Get, Post, Delete, HttpCode, Header,
          Param, Query, Body, Headers, Req, Ctx,
          UseGuards, UseInterceptors,
          SetMetadata, Public, RequireRoles, RequirePermissions,
          Entity, Column, PrimaryGeneratedColumn, CreateDateColumn, DeleteDateColumn, VersionColumn,
        } from ${JSON.stringify(DECORATORS_URL)};
        import {
          AuthModule, AuthGuard, OrmModule, UuidPipe,
          NotFoundException, createToken,
        } from ${JSON.stringify(SERVER_URL)};
        import { DataSource, getRepositoryToken, eq } from ${JSON.stringify(ORM_URL)};
        import { s } from ${JSON.stringify(SCHEMA_URL)};

        export const APP_CONFIG = createToken('APP_CONFIG');
        export const OPTIONAL_CACHE = createToken('OPTIONAL_CACHE');

        export interface AppCfg {
          currency: string;
        }

        @Entity('srv_orders')
        export class Order {
          @PrimaryGeneratedColumn('uuid')
          id!: string;

          @Column({ type: 'varchar', length: 64 })
          orderNumber!: string;

          @Column({ type: 'varchar', length: 32, default: 'draft' })
          status!: string;

          @CreateDateColumn()
          createdAt!: Date;

          @DeleteDateColumn()
          deletedAt!: Date | null;

          @VersionColumn()
          version!: number;
        }

        const CreateOrderSchema = s.object({
          orderNumber: s.string().min(3).max(64),
          status: s.enum(['draft', 'confirmed']).default('draft'),
        });

        @Injectable()
        export class WrapInterceptor {
          async intercept(ctx: any, next: () => Promise<any>) {
            const data = await next();
            return { ok: true, trace: ctx.getHeader('x-trace') ?? null, data };
          }
        }

        @Injectable()
        export class OrdersService {
          constructor(
            @Inject(getRepositoryToken(Order)) private readonly ordersRepo: any,
            private readonly dataSource: DataSource,
            @Inject(APP_CONFIG) private readonly config: AppCfg,
            @Optional() @Inject(OPTIONAL_CACHE) private readonly cache?: any,
          ) {}

          async list(status?: string) {
            const where = status ? { status: eq(status) } : undefined;
            const items = await this.ordersRepo.find({ where });
            return {
              currency: this.config.currency,
              hasCache: Boolean(this.cache),
              connected: this.dataSource.isInitialized,
              items,
            };
          }

          async findOne(id: string) {
            const item = await this.ordersRepo.findOne({ where: { id: eq(id) } });
            if (!item) throw new NotFoundException(\`Order \${id} not found\`);
            return item;
          }

          async create(dto: { orderNumber: string; status?: string }) {
            return this.ordersRepo.save({
              orderNumber: dto.orderNumber,
              status: dto.status ?? 'draft',
            });
          }

          async remove(id: string) {
            await this.findOne(id);
            await this.ordersRepo.softDelete({ id: eq(id) });
            return { deleted: true, id };
          }
        }

        @Controller('/api/orders')
        @UseGuards(AuthGuard)
        @UseInterceptors(WrapInterceptor)
        @Header('X-Service', 'orders-decorated')
        export class OrdersController {
          constructor(private readonly ordersService: OrdersService) {}

          @Get('/ping')
          @Public()
          @SetMetadata('probe', true)
          ping(@Ctx() ctx: any) {
            return { pong: true, probe: ctx.getMetadata('probe') };
          }

          @Get('/')
          @RequirePermissions('orders.read')
          list(@Query('status') status: string | undefined, @Headers('x-trace') trace: string | undefined) {
            return this.ordersService.list(status).then((r) => ({ ...r, headerTrace: trace ?? null }));
          }

          @Get('/:id')
          @RequirePermissions('orders.read')
          getOne(@Param('id', UuidPipe) id: string) {
            return this.ordersService.findOne(id);
          }

          @Post('/')
          @HttpCode(201)
          @Header('X-Created', 'true')
          @RequirePermissions('orders.write')
          create(@Body(CreateOrderSchema) dto: { orderNumber: string; status: string }, @Req() req: Request) {
            return this.ordersService.create(dto).then((saved) => ({
              ...saved,
              methodSeen: req.method,
            }));
          }

          @Delete('/:id')
          @RequireRoles('ADMIN')
          remove(@Param('id', UuidPipe) id: string) {
            return this.ordersService.remove(id);
          }
        }

        @Global()
        @Module({
          providers: [{ provide: APP_CONFIG, useValue: { currency: 'USD' } }],
          exports: [APP_CONFIG],
        })
        export class SharedConfigModule {}

        @Module({
          imports: [OrmModule.forFeature([Order])],
          controllers: [OrdersController],
          providers: [OrdersService, WrapInterceptor],
          exports: [OrdersService],
        })
        export class OrdersModule {}

        @Module({
          imports: [
            SharedConfigModule,
            AuthModule.forRoot({ jwt: { secret: 'decorator-e2e-secret-key-2026', algorithms: ['HS256'] } }),
            OrmModule.forRoot({
              type: 'sqlite',
              database: ':memory:',
              synchronize: true,
              entities: [Order],
            }),
            OrdersModule,
          ],
        })
        export class AppModule {}
        `,
      );

      const { AppModule } = await import(pathToFileURL(appTs).href);
      const app = await createServer(AppModule, { logger: false });

      try {
        const jwt = app.get(JwtService);
        const viewerToken = jwt.sign({ sub: 'u-viewer', roles: ['VIEWER'], permissions: ['orders.read'] });
        const adminToken = jwt.sign({ sub: 'u-admin', roles: ['ADMIN'], permissions: ['orders.read', 'orders.write'] });

        // 1. @Public() route succeeds without auth + carries @Header + @UseInterceptors + @SetMetadata
        const pingRes = await app.fetch(new Request('http://nulweld.local/api/orders/ping', {
          headers: { 'x-trace': 'tr-1' },
        }));
        assert.equal(pingRes.status, 200);
        assert.equal(pingRes.headers.get('x-service'), 'orders-decorated');
        assert.deepEqual(await pingRes.json(), {
          ok: true,
          trace: 'tr-1',
          data: { pong: true, probe: true },
        });

        // 2. Protected route without token -> 401
        const unauthRes = await app.fetch(new Request('http://nulweld.local/api/orders'));
        assert.equal(unauthRes.status, 401);

        // 3. Viewer with `orders.read` cannot POST (`orders.write`) -> 403
        const forbiddenPost = await app.fetch(new Request('http://nulweld.local/api/orders', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${viewerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ orderNumber: 'ORD-001' }),
        }));
        assert.equal(forbiddenPost.status, 403);

        // 4. Admin POST with invalid body -> 400 RFC 9457 validation error from @Body(CreateOrderSchema)
        const invalidPost = await app.fetch(new Request('http://nulweld.local/api/orders', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${adminToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ orderNumber: 'X' }), // min length is 3
        }));
        assert.equal(invalidPost.status, 400);
        const invalidBody = await invalidPost.json();
        assert.equal(invalidBody.status, 400);
        assert.ok(Array.isArray(invalidBody.issues) && invalidBody.issues.length > 0);

        // 5. Admin POST with valid body -> 201 + @Header('X-Created', 'true') + persisted SQLite entity!
        const createRes = await app.fetch(new Request('http://nulweld.local/api/orders', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${adminToken}`,
            'content-type': 'application/json',
            'x-trace': 'tr-create',
          },
          body: JSON.stringify({ orderNumber: 'ORD-2026', status: 'confirmed' }),
        }));
        assert.equal(createRes.status, 201);
        assert.equal(createRes.headers.get('x-created'), 'true');
        assert.equal(createRes.headers.get('x-service'), 'orders-decorated');
        const createdPayload = await createRes.json();
        assert.equal(createdPayload.ok, true);
        assert.equal(createdPayload.trace, 'tr-create');
        assert.equal(createdPayload.data.orderNumber, 'ORD-2026');
        assert.equal(createdPayload.data.status, 'confirmed');
        assert.equal(createdPayload.data.methodSeen, 'POST');
        const createdId = createdPayload.data.id;
        assert.ok(createdId);

        // 6. Viewer GET /api/orders?status=confirmed -> 200 with DI-injected @Global config + @Optional missing cache + DataSource
        const listRes = await app.fetch(new Request('http://nulweld.local/api/orders?status=confirmed', {
          headers: {
            authorization: `Bearer ${viewerToken}`,
            'x-trace': 'tr-list',
          },
        }));
        assert.equal(listRes.status, 200);
        const listPayload = await listRes.json();
        assert.equal(listPayload.data.currency, 'USD');
        assert.equal(listPayload.data.hasCache, false);
        assert.equal(listPayload.data.connected, true);
        assert.equal(listPayload.data.headerTrace, 'tr-list');
        assert.equal(listPayload.data.items.length, 1);
        assert.equal(listPayload.data.items[0].id, createdId);

        // 7. GET /api/orders/:id validates @Param('id', UuidPipe) -> 400 on bad UUID, 200 on real UUID
        const badUuidRes = await app.fetch(new Request('http://nulweld.local/api/orders/not-a-uuid', {
          headers: { authorization: `Bearer ${viewerToken}` },
        }));
        assert.equal(badUuidRes.status, 400);

        const getOneRes = await app.fetch(new Request(`http://nulweld.local/api/orders/${createdId}`, {
          headers: { authorization: `Bearer ${viewerToken}` },
        }));
        assert.equal(getOneRes.status, 200);
        const onePayload = await getOneRes.json();
        assert.equal(onePayload.data.orderNumber, 'ORD-2026');

        // 8. DELETE /api/orders/:id enforces @RequireRoles('ADMIN') -> 403 for viewer, 200 for admin
        const viewerDelRes = await app.fetch(new Request(`http://nulweld.local/api/orders/${createdId}`, {
          method: 'DELETE',
          headers: { authorization: `Bearer ${viewerToken}` },
        }));
        assert.equal(viewerDelRes.status, 403);

        const adminDelRes = await app.fetch(new Request(`http://nulweld.local/api/orders/${createdId}`, {
          method: 'DELETE',
          headers: { authorization: `Bearer ${adminToken}` },
        }));
        assert.equal(adminDelRes.status, 200);
        assert.deepEqual((await adminDelRes.json()).data, { deleted: true, id: createdId });

        // 9. Deleted order returns 404 via NotFoundException
        const afterDelRes = await app.fetch(new Request(`http://nulweld.local/api/orders/${createdId}`, {
          headers: { authorization: `Bearer ${viewerToken}` },
        }));
        assert.equal(afterDelRes.status, 404);
      } finally {
        await app.close();
      }
    });
  });
});

// ---------------------------------------------------------------------------
// 7. Regression Suite — Section 3.10 Compiler & Lexer Fixes (Issues 1–9)
// ---------------------------------------------------------------------------

describe('decorator-compiler — Section 3.10 regression fixes', () => {
  it('1. emits valid space before extends/implements on anonymous decorated classes', async () => {
    const srcDefault = `
      const Tag = (t: string) => (cls: any) => { cls.__tag = t; };
      export class Base {
        baseVal = 'from-base';
      }
      export default @Tag('anon-default-extends') class extends Base {
        childVal = 'from-child';
      }
    `;
    const r1 = await importCompiled(srcDefault, 'anon-default-extends.ts');
    assert.equal(r1.mod.default.__tag, 'anon-default-extends');
    assert.ok(r1.js.includes('__nulweld_class_0 extends Base'), `Expected space before extends, got:\n${r1.js}`);
    const i1 = new r1.mod.default();
    assert.ok(i1 instanceof r1.mod.Base);
    assert.equal(i1.baseVal, 'from-base');
    assert.equal(i1.childVal, 'from-child');

    const srcVariants = `
      const Tag = (t: string) => (cls: any) => { cls.__tag = t; return cls; };
      export interface IFoo { kind: string; }
      export class Base<T = string> {
        value: T;
        constructor(v: T) { this.value = v; }
      }

      export const ExprExtends = @Tag('expr-extends') class extends Base<number> implements IFoo {
        kind = 'expr';
      };

      export const MultilineExtends = @Tag('multiline-extends') class
        extends Base<string> {
        kind = 'multi';
      };

      export const CommentExtends = @Tag('comment-extends') class/*c*/extends Base<string> {
        kind = 'comment';
      };

      export default @Tag('generic-anon') class<T> extends Base<T> implements IFoo {
        kind = 'generic';
      }
    `;
    const r2 = await importCompiled(srcVariants, 'anon-extends-variants.ts');
    assert.equal(r2.mod.ExprExtends.__tag, 'expr-extends');
    assert.equal(new r2.mod.ExprExtends(42).value, 42);
    assert.equal(r2.mod.MultilineExtends.__tag, 'multiline-extends');
    assert.equal(new r2.mod.MultilineExtends('hi').value, 'hi');
    assert.equal(r2.mod.CommentExtends.__tag, 'comment-extends');
    assert.equal(new r2.mod.CommentExtends('ok').value, 'ok');
    assert.equal(r2.mod.default.__tag, 'generic-anon');
    assert.equal(new r2.mod.default('gen').value, 'gen');
  });

  it('2. detects and compiles non-decorated TypeScript files with constructor parameter properties (without breaking hasCodeDecorator)', async () => {
    const nonDecorated = `
      export class BaseItem {
        tag: string = 'base';
      }

      export class PlainBox extends BaseItem {
        constructor(
          public name: string,
          private secret: number,
          protected readonly role: string = 'user',
          override tag: string = 'overridden',
          flag: boolean = 1 < 2,
          public readonly reqInit?: RequestInit,
        ) {
          super();
        }
        reveal() {
          return { name: this.name, secret: this.secret, role: this.role, tag: this.tag };
        }
      }
    `;

    // hasCodeDecorator remains strictly false (no @ in code)
    assert.equal(hasCodeDecorator(nonDecorated), false);
    assert.equal(hasParameterProperties(nonDecorated), true);
    assert.equal(needsDecoratorTransform(nonDecorated), true);

    const detailed = transformDecoratorsDetailed(nonDecorated, { filename: 'plain-box.ts' });
    assert.equal(detailed.transformed, true);
    assert.equal(detailed.usesClassHelper, false);
    assert.equal(detailed.usesMemberHelper, false);
    assert.equal(detailed.usesParamHelper, false);
    assert.equal(detailed.warnings.length, 0);
    // Must not emit __nulweldParamTypes for plain non-decorated classes (avoids ReferenceError on RequestInit)
    assert.equal(detailed.code.includes('__nulweldParamTypes'), false);

    const { mod } = await importCompiled(nonDecorated, 'plain-box.ts');
    const box = new mod.PlainBox('Ada', 7);
    assert.deepEqual(box.reveal(), { name: 'Ada', secret: 7, role: 'user', tag: 'overridden' });

    // False-positive checks: comments, strings, or parameters literally named `private`/`readonly`
    const noParamProps = `
      // constructor(public fake: string) {}
      const s = "constructor(private fake: number) {}";
      export class LiteralNames {
        constructor(private: string, readonly: boolean, override: number) {
          void private;
          void readonly;
          void override;
        }
      }
    `;
    assert.equal(hasParameterProperties(noParamProps), false);
    assert.equal(needsDecoratorTransform(noParamProps), false);

    // Live module.registerHooks import of a real non-decorated .ts file with parameter properties
    await withTempDir(async (dir) => {
      const fileTs = path.join(dir, 'param-props-only.ts');
      fs.writeFileSync(
        fileTs,
        `export class Point {
          constructor(
            public readonly x: number,
            private readonly y: number,
            protected label: string = 'pt',
          ) {}
          describe(): string {
            return \`\${this.label}(\${this.x},\${this.y})\`;
          }
        }\n`,
      );
      const imported = await import(pathToFileURL(fileTs).href);
      const pt = new imported.Point(3, 4);
      assert.equal(pt.x, 3);
      assert.equal(pt.describe(), 'pt(3,4)');
    });
  });

  it('3. lexes regex literals after return/throw/yield/case/else/if/semicolon/block inside class field arrow & function initializers', async () => {
    const src = `
      export const decoratedFields: string[] = [];
      const Field = () => (_t: any, key: string) => { decoratedFields.push(key); };

      export class RegexFields {
        @Field()
        fromReturn = (s: string) => { return /a}b/.test(s); }

        @Field()
        fromThrow = (flag: boolean) => { if (flag) throw /err}msg/; return 'ok'; }

        @Field()
        fromYield = function* () { yield /y}1/; yield /y}2/; }

        @Field()
        fromSwitch = (x: any) => {
          switch (x) {
            case /c}1/: return 1
            default: return 0
          }
        }

        @Field()
        fromElseAndIf = (ok: boolean, s: string) => {
          if (ok) return /i}1/.test(s)
          else return /e}2/.test(s)
        }

        @Field()
        fromSemiAndBlock = (s: string) => {
          const x = 1; /s}1/.test(s);
          if (x > 0) { void x; } /b}2/.test(s);
          return /a}b/.test(s)
        }

        @Field()
        afterAll: string = 'survived'
      }
    `;

    const { mod } = await importCompiled(src, 'regex-fields.ts');
    assert.deepEqual(mod.decoratedFields, [
      'fromReturn',
      'fromThrow',
      'fromYield',
      'fromSwitch',
      'fromElseAndIf',
      'fromSemiAndBlock',
      'afterAll',
    ]);
    const inst = new mod.RegexFields();
    assert.equal(inst.fromReturn('a}b'), true);
    assert.equal(inst.fromReturn('nope'), false);
    assert.equal(inst.fromThrow(false), 'ok');
    assert.throws(() => inst.fromThrow(true), (e) => e instanceof RegExp && e.source === 'err}msg');
    assert.deepEqual([...inst.fromYield()].map((r) => r.source), ['y}1', 'y}2']);
    assert.equal(inst.fromElseAndIf(true, 'i}1'), true);
    assert.equal(inst.fromElseAndIf(false, 'e}2'), true);
    assert.equal(inst.fromSemiAndBlock('a}b'), true);
    assert.equal(inst.afterAll, 'survived');
  });

  it('4. disambiguates contextual `of / 2` and `}` after object/function/class expressions vs statement blocks', async () => {
    // Division after `of`, `{}`, `function() {}`, `class {}`, and TS postfix `!` MUST NOT hide decorators on the same line!
    const srcDivision = `
      const Tag = (t: string) => (cls: any) => { cls.__tag = t; };
      const of = 20;
      export const r1 = of / 2; @Tag('after-of') export class AfterOf { ratio = 10 / 2; }
      export const r2 = ({ valueOf: () => 30 } as any) / 2;
      export const r3 = ({ valueOf: () => 40 } as any) / 3;
      const objDiv = { valueOf() { return 50; } } as any;
      export const r4 = { valueOf() { return 60; } } as any;
      export const r5 = {} / 2; @Tag('after-obj') export class AfterObj { ratio = 12 / 2; }
      export const r6 = function() { return 1; } / 2; @Tag('after-fn-expr') export class AfterFnExpr { ratio = 14 / 2; }
      export const r7 = class {} / 2; @Tag('after-cls-expr') export class AfterClsExpr { ratio = 16 / 2; }
      export function loopWithOfDiv() {
        let sum = 0;
        for (let i = of / 2; i < 24 / 2; i++) {
          @Tag('in-for-of-div') class LoopCls { v = i; }
          sum += new LoopCls().v + ((LoopCls as any).__tag ? 1 : 0);
        }
        return sum;
      }
      export const nonNullVal: number | null = 100;
      export const r8 = nonNullVal! / 2; @Tag('after-bang') export class AfterBang { ratio = 18 / 2; }
    `;

    assert.equal(hasCodeDecorator(srcDivision), true);
    const { mod } = await importCompiled(srcDivision, 'division-lex.ts');
    assert.equal(mod.r1, 10);
    assert.equal(mod.AfterOf.__tag, 'after-of');
    assert.equal(mod.AfterObj.__tag, 'after-obj');
    assert.equal(mod.AfterFnExpr.__tag, 'after-fn-expr');
    assert.equal(mod.AfterClsExpr.__tag, 'after-cls-expr');
    assert.equal(mod.AfterBang.__tag, 'after-bang');
    assert.equal(mod.r8, 50);
    // i = 10 (10+1) + i = 11 (11+1) = 23
    assert.equal(mod.loopWithOfDiv(), 23);

    // Genuine regexes containing `@Fake` after statement blocks, declarations, arrow blocks, and `for (... of ...)` MUST be ignored!
    const srcRegexesOnly = `
      if (true) { const a = 1; } /@FakeInBlock/.test('x');
      function decl() {} /@FakeAfterFnDecl/.test('x');
      class Decl {} /@FakeAfterClsDecl/.test('x');
      const arrow = () => { return 1; }
      /@FakeAfterArrow/.test('x');
      for (const x of /@FakeInForOf/.exec('x') ?? []) { void x; }
      for (const of of /@FakeOfIdent/.exec('x') ?? []) { void of; }
    `;
    assert.equal(hasCodeDecorator(srcRegexesOnly), false);
  });

  it('5. treats classes after `case:`, `default:`, and statement labels as declarations while preserving object & ternary class expressions', async () => {
    const src = `
      const Tag = (t: string) => (cls: any) => { cls.__tag = t; return cls; };

      export function pickFromSwitch(kind: number, cond: boolean) {
        switch (kind) {
          case 1: @Tag('case-1') class CaseOne { val = 1; } return new CaseOne();
          case cond ? 2 : 3:
            @Tag('case-ternary')
            class CaseTernary { val = 23; }
            return { inst: new CaseTernary(), tag: (CaseTernary as any).__tag };
          default: @Tag('default-case') class DefaultCls { val = 99; } return new DefaultCls();
        }
      }

      export function labeledBlock() {
        outer: {
          @Tag('in-label-block')
          class InsideLabel { ok = true; }
          return { inst: new InsideLabel(), tag: (InsideLabel as any).__tag };
        }
      }

      export const objMap = {
        A: @Tag('obj-prop') class ObjPropCls { kind = 'obj'; },
      };

      export function ternaryExpr(flag: boolean) {
        const Cls = flag
          ? @Tag('tern-true') class TrueCls { side = 'T'; }
          : @Tag('tern-false') class FalseCls { side = 'F'; };
        return { inst: new Cls(), tag: (Cls as any).__tag };
      }
    `;

    const { mod } = await importCompiled(src, 'case-default-label.ts');
    const c1 = mod.pickFromSwitch(1, true);
    assert.equal(c1.val, 1);
    assert.equal(c1.constructor.__tag, 'case-1');

    const c2 = mod.pickFromSwitch(2, true);
    assert.equal(c2.inst.val, 23);
    assert.equal(c2.tag, 'case-ternary');

    const def = mod.pickFromSwitch(999, false);
    assert.equal(def.val, 99);
    assert.equal(def.constructor.__tag, 'default-case');

    const lbl = mod.labeledBlock();
    assert.equal(lbl.inst.ok, true);
    assert.equal(lbl.tag, 'in-label-block');

    assert.equal(mod.objMap.A.__tag, 'obj-prop');
    assert.equal(new mod.objMap.A().kind, 'obj');

    assert.equal(mod.ternaryExpr(true).tag, 'tern-true');
    assert.equal(mod.ternaryExpr(true).inst.side, 'T');
    assert.equal(mod.ternaryExpr(false).tag, 'tern-false');
    assert.equal(mod.ternaryExpr(false).inst.side, 'F');

    // Direct labeled statement `lbl: @Dec() class Foo {}` must not be lowered as a class expression IIFE
    const labeledOut = transformDecorators(`lbl: @Tag('x') class Foo {}`, { filename: 'lbl.ts' });
    assert.equal(labeledOut.includes('(() =>'), false, `Should not lower labeled class as IIFE, got: ${labeledOut}`);
    assert.ok(labeledOut.includes('lbl: class Foo {}'));
  });

  it('6. hoists non-literal computed property keys on decorated members so key expressions evaluate exactly ONCE in spec order', async () => {
    const src = `
      export const evalLog: string[] = [];
      export const counts = {
        method: 0,
        paramOnly: 0,
        getter: 0,
        setter: 0,
        field: 0,
        staticMethod: 0,
        staticField: 0,
        freshSym: 0,
      };
      export const seenKeys: any[] = [];

      const Wrap = (prefix: string) => (_t: any, key: any, desc?: PropertyDescriptor) => {
        seenKeys.push(key);
        if (desc && typeof desc.value === 'function') {
          const orig = desc.value;
          desc.value = function (...args: any[]) {
            return prefix + ':' + orig.apply(this, args);
          };
        }
      };
      const P = () => (_t: any, key: any, idx: number) => {
        seenKeys.push(['param', key, idx]);
      };

      function makeBase() {
        evalLog.push('base');
        return class Base {};
      }
      function keyFor(name: keyof typeof counts, ret: any) {
        counts[name]++;
        evalLog.push('key:' + name);
        return ret;
      }
      export let capturedSym: symbol;
      function makeFreshSym() {
        counts.freshSym++;
        evalLog.push('key:freshSym');
        capturedSym = Symbol('unique-method');
        return capturedSym;
      }

      export class ComputedOnce extends makeBase() {
        private _v = 0;

        [(evalLog.push('key:plainBefore'), 'plainBefore')]() { return 'before'; }

        @Wrap('wrapped')
        [keyFor('method', 'dynMethod')](@P() arg: string): string {
          return arg;
        }

        [(evalLog.push('key:plainBetween'), 'plainBetween')]() { return 'between'; }

        [keyFor('paramOnly', 'onlyParam')](@P() x: number): number {
          return x + 1;
        }

        @Wrap('get')
        get [keyFor('getter', 'dynProp')]() {
          return this._v;
        }

        @Wrap('set')
        set [keyFor('setter', 'dynSetter')](@P() v: number) {
          this._v = v;
        }

        @Wrap('field')
        [keyFor('field', 'dynField')] = 42;

        @Wrap('staticM')
        static [keyFor('staticMethod', 'dynStaticM')]() {
          return 'st';
        }

        @Wrap('staticF')
        static [keyFor('staticField', 'dynStaticF')] = 99;

        @Wrap('sym')
        [makeFreshSym()]() {
          return 'from-sym';
        }
      }
    `;

    const { mod } = await importCompiled(src, 'computed-hoist.ts');

    // Every computed key expression evaluated EXACTLY ONCE (not 2x-4x!)
    assert.deepEqual(mod.counts, {
      method: 1,
      paramOnly: 1,
      getter: 1,
      setter: 1,
      field: 1,
      staticMethod: 1,
      staticField: 1,
      freshSym: 1,
    });

    // Exact ECMAScript evaluation order preserved: extends -> plainBefore -> method -> plainBetween -> ...
    assert.deepEqual(mod.evalLog, [
      'base',
      'key:plainBefore',
      'key:method',
      'key:plainBetween',
      'key:paramOnly',
      'key:getter',
      'key:setter',
      'key:field',
      'key:staticMethod',
      'key:staticField',
      'key:freshSym',
    ]);

    const inst = new mod.ComputedOnce();
    assert.equal(inst.dynMethod('hi'), 'wrapped:hi');
    assert.equal(inst.onlyParam(5), 6);
    inst.dynSetter = 77;
    assert.equal(inst.dynProp, 77);
    assert.equal(inst.dynField, 42);
    assert.equal(mod.ComputedOnce.dynStaticM(), 'staticM:st');
    assert.equal(mod.ComputedOnce.dynStaticF, 99);
    // Fresh Symbol() key wrapped cleanly because decorator saw the exact same Symbol instance!
    assert.equal(inst[mod.capturedSym](), 'sym:from-sym');
  });

  it('7. supports `await` inside decorated class expressions without breaking synchronous class expressions with nested async methods', async () => {
    const src = `
      const Tag = (t: string) => (cls: any) => { cls.__tag = t; return cls; };
      const Meta = (m: string) => (target: any, key: any) => {
        const ctor = typeof target === 'function' ? target : target.constructor;
        ctor.__meta = [...(ctor.__meta ?? []), \`\${String(key)}:\${m}\`];
      };
      const P = (p: string) => (target: any, key: any, idx: number) => {
        const ctor = typeof target === 'function' ? target : target.constructor;
        ctor.__params = [...(ctor.__params ?? []), \`\${String(key)}[\${idx}]=\${p}\`];
      };

      async function getVal(v: string) { return Promise.resolve(v); }
      async function getBase() {
        return class AsyncBase {
          fromBase = 'async-base';
        };
      }

      // 1. await inside class decorator, extends, member decorator, param decorator, and computed key
      export async function buildAsyncClasses() {
        const C1 = @Tag(await getVal('dec-await')) class {
          x = 1;
        };

        const C2 = @Tag('ext-await') class extends (await getBase()) {
          @Meta(await getVal('m-val'))
          [await getVal('dynRun')](@P(await getVal('p-val')) n: number) {
            return n * 2;
          }
        };

        // Concise async arrow returning a decorated class expression with await
        const makeInline = async () => @Tag(await getVal('arrow-await')) class {
          ok = true;
        };
        const C3 = await makeInline();

        return { C1, C2, C3 };
      }

      // 2. Top-level await in decorated class expression
      export const TopLevelAwaitCls = @Tag(await getVal('top-level')) class extends (await getBase()) {
        top = true;
      };

      // 3. Synchronous function containing a decorated class expression with nested async methods/callbacks
      //    (MUST NOT emit outer await / async IIFE!)
      export function buildSyncWithNestedAsync() {
        const C = @Tag('sync-ok') @Meta('guard') class {
          async fetchData() {
            return await Promise.resolve('nested-async');
          }
        };
        const WithObjMethod = @((cls: any) => {
          cls.__checker = {
            async canActivate(): Promise<boolean> {
              return await Promise.resolve(true);
            },
          };
          cls.__arrow = async () => await Promise.resolve('arr');
        }) class {
          v = 5;
        };
        return { C, WithObjMethod };
      }
    `;

    const { mod, js } = await importCompiled(src, 'await-class-expr.ts');
    const { C1, C2, C3 } = await mod.buildAsyncClasses();
    assert.equal(C1.__tag, 'dec-await');
    assert.equal(new C1().x, 1);

    assert.equal(C2.__tag, 'ext-await');
    assert.deepEqual(C2.__meta, ['dynRun:m-val']);
    assert.deepEqual(C2.__params, ['dynRun[0]=p-val']);
    const i2 = new C2();
    assert.equal(i2.fromBase, 'async-base');
    assert.equal(i2.dynRun(21), 42);

    assert.equal(C3.__tag, 'arrow-await');
    assert.equal(new C3().ok, true);

    assert.equal(mod.TopLevelAwaitCls.__tag, 'top-level');
    assert.equal(new mod.TopLevelAwaitCls().fromBase, 'async-base');

    // Synchronous function returns synchronously (not a Promise!)
    const syncRes = mod.buildSyncWithNestedAsync();
    assert.equal(syncRes.C.__tag, 'sync-ok');
    assert.equal(await new syncRes.C().fetchData(), 'nested-async');
    assert.equal(await syncRes.WithObjMethod.__checker.canActivate(), true);
    assert.equal(await syncRes.WithObjMethod.__arrow(), 'arr');
    assert.ok(js.includes('await (async () =>'), 'Expected async IIFE for outer await expressions');
  });

  it('8. preserves parameter-property + class-field initialization order (base, derived super(), private fields, computed fields, and line numbers)', async () => {
    const src = `
      export const initOrder: string[] = [];
      export const decorated: string[] = [];
      export let compKeyCalls = 0;
      const Field = () => (_t: any, k: any) => { decorated.push(String(k)); };
      function makeDynKey() {
        compKeyCalls++;
        return 'dynProp';
      }

      export class BaseOrder {
        baseTag: string;
        constructor(tag: string) {
          initOrder.push('super:' + tag);
          this.baseTag = tag;
        }
      }

      export class UserBox {
        a = (initOrder.push('a:' + this.name), this.name.toUpperCase());
        @Field()
        b: string = (initOrder.push('b:' + this.a), this.a + '!');
        #secret = (initOrder.push('priv:' + this.b), 'sec:' + this.b);
        @Field()
        [makeDynKey()] = this.name + ':dyn';
        static kind = 'UserBox';

        constructor(public name: string, private suffix: string = '?') {
          initOrder.push('ctor:' + this.c);
        }

        // Field declared AFTER constructor must also see parameter properties!
        c = (initOrder.push('c:' + this.suffix), this.b + this.suffix);

        getSecret() {
          return this.#secret;
        }
      }

      export class DerivedBox extends BaseOrder {
        summary = \`\${this.baseTag}:\${this.owner}\`;
        doubled = this.summary + '|' + this.summary;
        afterSuper: string;

        constructor(public owner: string, flag: boolean) {
          if (flag) super('YES');
          else super('NO');
          this.afterSuper = this.doubled;
        }
      }
    `;

    const { mod } = await importCompiled(src, 'param-prop-order.ts');
    const u1 = new mod.UserBox('Ada');
    assert.equal(u1.name, 'Ada');
    assert.equal(u1.a, 'ADA');
    assert.equal(u1.b, 'ADA!');
    assert.equal(u1.c, 'ADA!?');
    assert.equal(u1.getSecret(), 'sec:ADA!');
    assert.equal(u1.dynProp, 'Ada:dyn');
    assert.equal(mod.UserBox.kind, 'UserBox');
    assert.deepEqual(mod.decorated, ['b', 'dynProp']);
    assert.deepEqual(mod.initOrder, [
      'a:Ada',
      'b:ADA',
      'priv:ADA!',
      'c:?',
      'ctor:ADA!?',
    ]);

    // Instantiating a second time MUST NOT re-invoke makeDynKey()!
    const u2 = new mod.UserBox('Grace', '!!');
    assert.equal(u2.dynProp, 'Grace:dyn');
    assert.equal(u2.c, 'GRACE!!!');
    assert.equal(mod.compKeyCalls, 1);

    // Derived class with branching super()
    const d1 = new mod.DerivedBox('Linus', true);
    assert.equal(d1.summary, 'YES:Linus');
    assert.equal(d1.doubled, 'YES:Linus|YES:Linus');
    assert.equal(d1.afterSuper, 'YES:Linus|YES:Linus');

    const d2 = new mod.DerivedBox('Ken', false);
    assert.equal(d2.summary, 'NO:Ken');
    assert.equal(d2.afterSuper, 'NO:Ken|NO:Ken');

    // Non-decorated class with parameter property + field ordering via live register.mjs
    await withTempDir(async (dir) => {
      const fileTs = path.join(dir, 'field-order-plain.ts');
      fs.writeFileSync(
        fileTs,
        `export class Greeting {
          message = 'Hello, ' + this.name;
          constructor(public name: string) {}
        }\n`,
      );
      const imported = await import(pathToFileURL(fileTs).href);
      const g = new imported.Greeting('World');
      assert.equal(g.name, 'World');
      assert.equal(g.message, 'Hello, World');
    });
  });

  it('9. lowers TC39 `accessor` fields (decorated, non-decorated, static, computed, private, and with param props) and rejects invalid usage cleanly', async () => {
    const srcNonDec = `
      export let accKeyCalls = 0;
      function makeAccKey() {
        accKeyCalls++;
        return 'dynAcc';
      }

      export abstract class AbsWithAcc {
        abstract accessor absVal: number;
      }

      export class AccDemo extends AbsWithAcc {
        override accessor absVal: number = 1;
        public accessor count: number = 10;
        accessor empty?: string;
        static accessor label: string = 'initial';
        accessor [makeAccKey()]: number = 42;
        accessor #priv: string = 'hidden';
        accessor 'kebab-key': string = 'kebab';
        accessor full = this.first + ' ' + this.last;

        // Plain field named \`accessor\` (with newline before next field) must stay a regular field
        accessor
        plainAfter = 7;

        constructor(public first: string, public last: string) {
          super();
        }

        readPriv() { return this.#priv; }
        writePriv(v: string) { this.#priv = v; }
      }
    `;

    assert.equal(hasCodeDecorator(srcNonDec), false);
    assert.equal(needsDecoratorTransform(srcNonDec), true);

    const { mod } = await importCompiled(srcNonDec, 'accessor-nondec.ts');
    assert.equal(mod.accKeyCalls, 1);
    const inst = new mod.AccDemo('Ada', 'Lovelace');
    assert.equal(inst.absVal, 1);
    assert.equal(inst.count, 10);
    inst.count = 25;
    assert.equal(inst.count, 25);
    assert.equal(inst.empty, undefined);
    inst.empty = 'filled';
    assert.equal(inst.empty, 'filled');
    assert.equal(mod.AccDemo.label, 'initial');
    mod.AccDemo.label = 'updated';
    assert.equal(mod.AccDemo.label, 'updated');
    assert.equal(inst.dynAcc, 42);
    inst.dynAcc = 100;
    assert.equal(inst.dynAcc, 100);
    assert.equal(inst.readPriv(), 'hidden');
    inst.writePriv('updated-priv');
    assert.equal(inst.readPriv(), 'updated-priv');
    assert.equal(inst['kebab-key'], 'kebab');
    assert.equal(inst.full, 'Ada Lovelace');
    assert.equal(inst.plainAfter, 7);

    // Backing storage is truly private (not exposed in Object.keys) and prototype holds get/set descriptor
    const protoDesc = Object.getOwnPropertyDescriptor(mod.AccDemo.prototype, 'count');
    assert.equal(typeof protoDesc?.get, 'function');
    assert.equal(typeof protoDesc?.set, 'function');
    assert.equal(Object.keys(inst).some((k) => k.includes('__nulweld_acc')), false);

    // Decorated auto-accessor receives real { get, set } descriptor and allows interception!
    const srcDec = `
      export const log: string[] = [];
      export let decAccKeyCalls = 0;
      function makeKey() { decAccKeyCalls++; return 'tracked'; }

      function Trace() {
        return (_target: any, key: string | symbol, descriptor: PropertyDescriptor) => {
          const origGet = descriptor.get!;
          const origSet = descriptor.set!;
          descriptor.get = function () {
            const v = origGet.call(this);
            log.push(\`get:\${String(key)}=\${v}\`);
            return v;
          };
          descriptor.set = function (v: any) {
            log.push(\`set:\${String(key)}=\${v}\`);
            origSet.call(this, v);
          };
        };
      }

      export class TrackedAcc {
        @Trace()
        accessor score: number = 5;

        @Trace()
        accessor [makeKey()]: string = 'init';
      }
    `;
    const rDec = await importCompiled(srcDec, 'accessor-dec.ts');
    assert.equal(rDec.mod.decAccKeyCalls, 1);
    const t = new rDec.mod.TrackedAcc();
    assert.equal(t.score, 5);
    t.score = 99;
    assert.equal(t.score, 99);
    assert.equal(t.tracked, 'init');
    t.tracked = 'done';
    assert.equal(t.tracked, 'done');
    assert.deepEqual(rDec.mod.log, [
      'get:score=5',
      'set:score=99',
      'get:score=99',
      'get:tracked=init',
      'set:tracked=done',
      'get:tracked=done',
    ]);

    // Live register.mjs import of non-decorated .ts file with only `accessor`
    await withTempDir(async (dir) => {
      const fileTs = path.join(dir, 'accessor-only.ts');
      fs.writeFileSync(
        fileTs,
        `export class LiveAcc {
          accessor value: number = 123;
        }\n`,
      );
      const imported = await import(pathToFileURL(fileTs).href);
      const a = new imported.LiveAcc();
      assert.equal(a.value, 123);
      a.value = 456;
      assert.equal(a.value, 456);
    });

    // Plain field & method literally named `accessor` must not trigger transform or break
    const literalAccessor = `
      export class PlainAcc {
        accessor = 1;
      }
      export class PlainAccMethod {
        accessor() { return 2; }
      }
    `;
    assert.equal(needsDecoratorTransform(literalAccessor), false);

    // Invalid `accessor` on method or combined with `declare` throws clear SyntaxError
    assert.throws(
      () => compileDecorators(`export class Bad { accessor foo() {} }`, 'bad-acc-method.ts'),
      (err) => err instanceof SyntaxError && err.message.includes("'accessor' modifier cannot be applied to a method"),
    );
    assert.throws(
      () => compileDecorators(`export class Bad2 { declare accessor x: number; }`, 'bad-declare-acc.ts'),
      (err) => err instanceof SyntaxError && err.message.includes("'declare' modifier cannot be used with 'accessor'"),
    );
  });

  it('10. balances multi-line generic field initializers and comparison operators (<, >, ^) without premature ASI', async () => {
    const src = `
      function Track() {
        return (_target: any, _key: string | symbol) => {};
      }

      function createCache<K, V>(limit: number) {
        const m = new Map<K, V>();
        return { map: m, limit };
      }

      function sql<Row>(parts: TemplateStringsArray) {
        return parts.join('');
      }

      export class InMemoryHideoutRepository<TOwnerId extends string = string> {
        private readonly states = new Map<
          TOwnerId,
          {
            wipeId: string;
            stations: Map<
              string,
              { level: number; upgradeEndsAt: number | null; }
            >;
          }
        >();

        @Track()
        private readonly cache = createCache<
          string,
          Array<Map<string, Set<number>>>
        >(64)

        private readonly query = sql<
          { id: number; name: string }
        >\`SELECT 1\`

        private readonly mapper = <
          T extends string,
          U = number
        >(x: T, y: U): [T, U] => [x, y]

        private readonly casted = new Map() as Map<
          string,
          number
        >

        private readonly cmpLt = 2 <
          5
        private readonly cmpGt = 9 >
          3
        private readonly bitXor = 6 ^
          3

        // Non-generic comparison across adjacent ASI fields MUST NOT swallow the next field
        a = 1 < 2
        b = 5 > (3)

        constructor(private readonly defaultWipeId = 'wipe_1') {}

        getSummary() {
          this.states.set('owner_1' as TOwnerId, {
            wipeId: this.defaultWipeId,
            stations: new Map([['forge', { level: 2, upgradeEndsAt: null }]]),
          });
          return {
            wipe: this.states.get('owner_1' as TOwnerId)?.wipeId,
            forgeLevel: this.states.get('owner_1' as TOwnerId)?.stations.get('forge')?.level,
            cacheLimit: this.cache.limit,
            query: this.query,
            mapped: this.mapper('hi', 7),
            castedSize: this.casted.size,
            cmpLt: this.cmpLt,
            cmpGt: this.cmpGt,
            bitXor: this.bitXor,
            a: this.a,
            b: this.b,
          };
        }
      }
    `;

    const { mod } = await importCompiled(src, 'multiline-generic-init.ts');
    const repo = new mod.InMemoryHideoutRepository('wipe_7');
    assert.deepEqual(repo.getSummary(), {
      wipe: 'wipe_7',
      forgeLevel: 2,
      cacheLimit: 64,
      query: 'SELECT 1',
      mapped: ['hi', 7],
      castedSize: 0,
      cmpLt: true,
      cmpGt: true,
      bitXor: 5,
      a: true,
      b: true,
    });
  });
});
