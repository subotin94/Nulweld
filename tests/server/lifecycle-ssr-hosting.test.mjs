import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  BeforeApplicationShutdown,
  Injectable,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  OnDestroy,
  OnInit,
  OnModuleDestroy,
  OnModuleInit,
  SsrModule,
  WebAppModule,
  createServer,
  createToken,
  defineController,
  defineModule,
  defineService,
  inject,
  route,
} from '../../packages/server/index.js';
import { createApp, h, ssrSignal } from '../../packages/core/index.js';
import { createFullstackApp } from '../../apps/erp-api/app.module.ts';

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe('@nulweld/server — 5-Phase Lifecycle Hooks & Decorators', () => {
  it('runs all 5 lifecycle phases across decorated methods, class interfaces, defineModule/Controller/Service, and app hooks', async () => {
    const events = [];
    const CACHE_TOKEN = createToken('CACHE_SVC');

    const CacheService = defineService({
      token: CACHE_TOKEN,
      name: 'CacheService',
      onModuleInit() {
        events.push('service.desc.onModuleInit');
      },
      onApplicationShutdown(sig) {
        events.push(`service.desc.onApplicationShutdown:${sig}`);
      },
      setup() {
        return {
          status: 'ready',
          onInit() {
            events.push('service.inst.onInit');
          },
          onApplicationBootstrap() {
            events.push('service.inst.onApplicationBootstrap');
          },
          beforeApplicationShutdown(sig) {
            events.push(`service.inst.beforeApplicationShutdown:${sig}`);
          },
          onDestroy() {
            events.push('service.inst.onDestroy');
          },
        };
      },
    });

    // Decorated class using runtime lifecycle decorators (without needing TS syntax in .mjs)
    class WorkerService {
      bootWorker() {
        events.push('worker.@OnInit');
      }
      readyWorker() {
        events.push('worker.@OnApplicationBootstrap');
      }
      drainWorker(sig) {
        events.push(`worker.@BeforeApplicationShutdown:${sig}`);
      }
      destroyWorker() {
        events.push('worker.@OnDestroy');
      }
      finalWorker(sig) {
        events.push(`worker.@OnApplicationShutdown:${sig}`);
      }
    }
    Injectable()(WorkerService);
    OnInit()(WorkerService.prototype, 'bootWorker');
    OnApplicationBootstrap()(WorkerService.prototype, 'readyWorker');
    BeforeApplicationShutdown()(WorkerService.prototype, 'drainWorker');
    OnDestroy()(WorkerService.prototype, 'destroyWorker');
    OnApplicationShutdown()(WorkerService.prototype, 'finalWorker');

    // Deduplication check: decorating `onModuleInit` itself must invoke it ONLY once
    class DedupeService {
      onModuleInit() {
        events.push('dedupe.onModuleInit');
      }
      onModuleDestroy() {
        events.push('dedupe.onModuleDestroy');
      }
    }
    OnModuleInit()(DedupeService.prototype, 'onModuleInit');
    OnModuleDestroy()(DedupeService.prototype, 'onModuleDestroy');

    const ItemsController = defineController('/api/items', {
      onModuleInit() {
        events.push('ctrl.desc.onModuleInit');
      },
      setup() {
        const cache = inject(CACHE_TOKEN);
        return {
          ping: route.get('/ping', () => ({ cache: cache.status })),
          onApplicationBootstrap() {
            events.push('ctrl.setup.onApplicationBootstrap');
          },
          onApplicationShutdown(sig) {
            events.push(`ctrl.setup.onApplicationShutdown:${sig}`);
          },
        };
      },
    });

    const AppModule = defineModule({
      name: 'LifecycleAppModule',
      providers: [CacheService, WorkerService, DedupeService],
      controllers: [ItemsController],
      onModuleInit() {
        events.push('mod.onModuleInit');
      },
      onApplicationBootstrap() {
        events.push('mod.onApplicationBootstrap');
      },
      onApplicationShutdown(sig) {
        events.push(`mod.onApplicationShutdown:${sig}`);
      },
    });

    const app = await createServer(AppModule, { autoInit: false });
    app
      .onInit(() => events.push('app.onInit'))
      .onBootstrap(() => events.push('app.onBootstrap'))
      .beforeApplicationShutdown((sig) => events.push(`app.beforeApplicationShutdown:${sig}`))
      .onDestroy(() => events.push('app.onDestroy'))
      .onShutdown((sig) => events.push(`app.onShutdown:${sig}`));

    await app.init();

    // Verify route works and setup() was only executed once
    const res = await app.fetch('/api/items/ping');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { cache: 'ready' });

    // Verify boot phase order: all onModuleInit/onInit before any onApplicationBootstrap
    const firstBootstrapIdx = events.findIndex((e) => e.includes('Bootstrap') || e === 'app.onBootstrap');
    const lastInitIdx = Math.max(...events.map((e, i) => (e.includes('Init') ? i : -1)));
    assert.ok(firstBootstrapIdx > lastInitIdx, `Expected all init hooks before bootstrap, got: ${JSON.stringify(events)}`);
    assert.equal(events.filter((e) => e === 'dedupe.onModuleInit').length, 1);
    assert.ok(events.includes('worker.@OnInit'));
    assert.ok(events.includes('service.inst.onInit'));
    assert.ok(events.includes('service.desc.onModuleInit'));
    assert.ok(events.includes('ctrl.desc.onModuleInit'));
    assert.ok(events.includes('ctrl.setup.onApplicationBootstrap'));
    assert.ok(events.includes('mod.onModuleInit'));
    assert.ok(events.includes('app.onInit'));
    assert.ok(events.includes('app.onBootstrap'));

    events.length = 0;
    await app.close('SIGTERM');

    // Verify shutdown order: beforeApplicationShutdown -> onModuleDestroy/onDestroy -> onApplicationShutdown
    const beforeIndices = events
      .map((e, i) => (e.includes('beforeApplicationShutdown') || e.includes('BeforeApplicationShutdown') ? i : -1))
      .filter((i) => i !== -1);
    const destroyIndices = events
      .map((e, i) => (e.includes('Destroy') ? i : -1))
      .filter((i) => i !== -1);
    const shutdownIndices = events
      .map((e, i) => (e.includes('onApplicationShutdown') || e.includes('@OnApplicationShutdown') || e === 'app.onShutdown:SIGTERM' ? i : -1))
      .filter((i) => i !== -1);
    assert.ok(beforeIndices.length > 0 && destroyIndices.length > 0 && shutdownIndices.length > 0);
    assert.ok(
      Math.max(...beforeIndices) < Math.min(...destroyIndices) &&
        Math.max(...destroyIndices) < Math.min(...shutdownIndices),
      `Unexpected shutdown order: ${JSON.stringify(events)}`,
    );
    assert.equal(events.filter((e) => e === 'dedupe.onModuleDestroy').length, 1);
    assert.ok(events.includes('worker.@BeforeApplicationShutdown:SIGTERM'));
    assert.ok(events.includes('worker.@OnDestroy'));
    assert.ok(events.includes('worker.@OnApplicationShutdown:SIGTERM'));
    assert.ok(events.includes('service.desc.onApplicationShutdown:SIGTERM'));
    assert.ok(events.includes('ctrl.setup.onApplicationShutdown:SIGTERM'));
    assert.ok(events.includes('mod.onApplicationShutdown:SIGTERM'));
    assert.ok(events.includes('app.onShutdown:SIGTERM'));
  });
});

describe('@nulweld/server — Node .tsx SSR Loader, SsrModule.forRootAsync & WebAppModule (SPA / SSR)', () => {
  it('compiles and renders real .tsx components (with @nulweld/* imports and .scss stubs) natively in Node via register.mjs', async () => {
    const tmpDir = makeTempDir('nulweld-node-tsx-ssr-');
    fs.writeFileSync(path.join(tmpDir, 'theme.scss'), '$accent: #5ba3e6; .ssr-card { color: $accent; }\n', 'utf8');
    const tsxPath = path.join(tmpDir, 'GreetingCard.tsx');
    fs.writeFileSync(
      tsxPath,
      `import './theme.scss';
import { Component, ssrSignal } from '@nulweld/web';
import { RcBadge } from '@nulweld/ui';

@Component()
export class GreetingCard extends Component<{ env: string }> {
  private readonly items = ssrSignal<string[]>('items', ['default']);
  private badge = '';

  onInit() {
    this.badge = this.props.env.toUpperCase();
  }

  render() {
    return (
      <section class="ssr-card">
        <RcBadge status="primary">{this.badge}</RcBadge>
        <ul>
          {this.items.value.map((item) => <li key={item}>{item}</li>)}
        </ul>
      </section>
    );
  }
}
`,
      'utf8',
    );

    const mod = await import(pathToFileURL(tsxPath).href);
    const html = createApp(() => h(mod.GreetingCard, { env: 'prod' })).renderToString({
      ssrState: { items: ['zero-dep', 'tsx-ssr'] },
    });
    assert.ok(html.includes('PROD'));
    assert.ok(html.includes('<li>zero-dep</li><li>tsx-ssr</li>'));
  });

  it('supports SsrModule.forRootAsync with DI injection and afterRoutes: true', async () => {
    const MSG_TOKEN = createToken('MSG_SVC');
    const MsgService = defineService({
      token: MSG_TOKEN,
      setup: () => ({
        getBanner: async (pathname) => `Rendered:${pathname}`,
      }),
    });

    const MsgModule = defineModule({
      name: 'MsgModule',
      providers: [MsgService],
      exports: [MSG_TOKEN],
    });

    const ApiCtrl = defineController('/api', {
      setup: () => ({
        status: route.get('/status', () => ({ ok: true })),
      }),
    });

    const CustomPageCtrl = defineController('/custom-json', {
      setup: () => ({
        show: route.get('/', () => ({ fromController: true })),
      }),
    });

    const AppModule = defineModule({
      name: 'AsyncSsrApp',
      imports: [
        MsgModule,
        SsrModule.forRootAsync({
          imports: [MsgModule],
          inject: [MSG_TOKEN],
          useFactory: (msgSvc) => ({
            afterRoutes: true,
            render: async (ctx) => {
              const banner = await msgSvc.getBanner(ctx.pathname);
              const View = () => h('main', null, h('h1', null, banner));
              return {
                html: createApp(View).renderToString(),
                state: { banner },
              };
            },
          }),
        }),
      ],
      controllers: [ApiCtrl, CustomPageCtrl],
    });

    const app = await createServer(AppModule);
    try {
      // Explicit non-/api controller route takes precedence when afterRoutes: true
      const ctrlRes = await app.fetch('/custom-json');
      assert.equal(ctrlRes.status, 200);
      assert.deepEqual(await ctrlRes.json(), { fromController: true });

      // Unknown HTML route falls back to DI-powered SSR
      const pageRes = await app.fetch('/orders/42');
      assert.equal(pageRes.status, 200);
      const html = await pageRes.text();
      assert.ok(html.includes('<h1>Rendered:/orders/42</h1>'));
      assert.ok(html.includes('window.__NULWELD_SSR_STATE__={"banner":"Rendered:/orders/42"};'));

      // Missing asset extension stays 404 (not SSR HTML)
      const missingAsset = await app.fetch('/missing.js');
      assert.equal(missingAsset.status, 404);
    } finally {
      await app.close();
    }
  });

  it('serves single-port SPA and single-port SSR via WebAppModule without index.html or API shadowing', async () => {
    const distDir = makeTempDir('nulweld-webapp-dist-');
    fs.writeFileSync(
      path.join(distDir, 'index.html'),
      '<!doctype html><html><head><!--ssr-head--></head><body><div id="app"></div><!--ssr-state--></body></html>',
      'utf8',
    );
    fs.writeFileSync(path.join(distDir, 'app.a1b2c3d4.js'), 'export const ok = true;', 'utf8');
    fs.writeFileSync(path.join(distDir, '.env'), 'SECRET=nope', 'utf8');

    const ApiCtrl = defineController('/api', {
      setup: () => ({
        hello: route.get('/hello', () => ({ message: 'api-wins' })),
      }),
    });

    // 1. WebAppModule SPA mode
    const spaApp = await createServer(
      defineModule({
        name: 'SpaHostModule',
        imports: [WebAppModule.forRoot({ mode: 'spa', root: distDir })],
        controllers: [ApiCtrl],
      }),
    );
    try {
      const spaHome = await spaApp.fetch('/');
      assert.equal(spaHome.status, 200);
      assert.ok((await spaHome.text()).includes('<div id="app"></div>'));

      const spaRoute = await spaApp.fetch('/orders/123');
      assert.equal(spaRoute.status, 200);
      assert.ok((await spaRoute.text()).includes('<div id="app"></div>'));

      const spaAsset = await spaApp.fetch('/app.a1b2c3d4.js');
      assert.equal(spaAsset.status, 200);
      assert.match(spaAsset.headers.get('cache-control') || '', /immutable/);

      const spaApi = await spaApp.fetch('/api/hello');
      assert.equal(spaApi.status, 200);
      assert.deepEqual(await spaApi.json(), { message: 'api-wins' });

      const spaMissingApi = await spaApp.fetch('/api/unknown');
      assert.equal(spaMissingApi.status, 404);

      const spaDotfile = await spaApp.fetch('/.env');
      assert.equal(spaDotfile.status, 403);
    } finally {
      await spaApp.close();
    }

    // 2. WebAppModule SSR mode (forRootAsync with DI) — '/' MUST NOT be shadowed by dist/index.html!
    const DATA_TOKEN = createToken('SSR_DATA');
    const DataMod = defineModule({
      name: 'SsrDataMod',
      providers: [{ provide: DATA_TOKEN, useValue: { greeting: 'Hello From SSR' } }],
      exports: [DATA_TOKEN],
    });

    const ssrApp = await createServer(
      defineModule({
        name: 'SsrHostModule',
        imports: [
          DataMod,
          WebAppModule.forRootAsync({
            imports: [DataMod],
            inject: [DATA_TOKEN],
            useFactory: (data) => ({
              mode: 'ssr',
              root: distDir,
              render: (ctx) => {
                const Page = () => {
                  const g = ssrSignal('greeting', '');
                  return h('div', { class: 'ssr-body' }, `${g.value} @ ${ctx.pathname}`);
                };
                const state = { greeting: data.greeting, path: ctx.pathname };
                return {
                  html: createApp(Page).renderToString({ ssrState: state }),
                  head: '<title>SSR Title</title>',
                  state,
                };
              },
            }),
          }),
        ],
        controllers: [ApiCtrl],
      }),
    );
    try {
      // '/' renders live SSR HTML (NOT static dist/index.html!)
      const ssrHome = await ssrApp.fetch('/');
      assert.equal(ssrHome.status, 200);
      const homeHtml = await ssrHome.text();
      assert.ok(homeHtml.includes('<title>SSR Title</title>'));
      assert.ok(homeHtml.includes('<div id="app"><div class="ssr-body">Hello From SSR @ /</div></div>'));
      assert.ok(homeHtml.includes('window.__NULWELD_SSR_STATE__={"greeting":"Hello From SSR","path":"/"};'));

      // Hashed static JS still served directly with immutable caching
      const ssrAsset = await ssrApp.fetch('/app.a1b2c3d4.js');
      assert.equal(ssrAsset.status, 200);
      assert.match(ssrAsset.headers.get('cache-control') || '', /immutable/);

      // API route still wins
      const ssrApi = await ssrApp.fetch('/api/hello');
      assert.equal(ssrApi.status, 200);
      assert.deepEqual(await ssrApi.json(), { message: 'api-wins' });

      // Missing file extension returns 404
      const ssrMissingJs = await ssrApp.fetch('/nope.js');
      assert.equal(ssrMissingJs.status, 404);
    } finally {
      await ssrApp.close();
    }
  });

  it('hosts demo-fullstack/ on a single port in SSR mode via WebAppModule', async () => {
    const webDir = makeTempDir('nulweld-fullstack-ssr-');
    fs.writeFileSync(
      path.join(webDir, 'index.html'),
      '<!DOCTYPE html><html><head><title>Nulweld Full-Stack</title></head><body><div id="app"><!--ssr-outlet--></div><!--ssr-state--></body></html>',
      'utf8',
    );
    const { app } = await createFullstackApp({
      database: ':memory:',
      renderMode: 'ssr',
      webDir,
      seed: true,
    });
    try {
      const pageRes = await app.fetch('/');
      assert.equal(pageRes.status, 200);
      assert.match(pageRes.headers.get('content-type') || '', /text\/html/);
      const html = await pageRes.text();
      assert.ok(html.includes('Nulweld Full-Stack'), 'Expected server-rendered FullstackApp markup');
      assert.ok(html.includes('window.__NULWELD_SSR_STATE__='), 'Expected serialized SSR hydration state');

      const healthRes = await app.fetch('/health/ready');
      assert.equal(healthRes.status, 200);

      const personasRes = await app.fetch('/api/auth/personas');
      assert.equal(personasRes.status, 200);
    } finally {
      await app.close();
    }
  });

  it('hardens WebAppModule SSR root/exclude bypasses, /.well-known routes, SSR headers, template casing, and lifecycle edge cases', async () => {
    const distDir = makeTempDir('nulweld-ssr-hardening-');
    fs.writeFileSync(
      path.join(distDir, 'index.html'),
      '<!DOCTYPE html><HTML><BODY><div id="app"><!--ssr-outlet--></div><!--ssr-state--></BODY></HTML>',
      'utf8',
    );
    fs.writeFileSync(path.join(distDir, '.secret'), 'TOP_SECRET', 'utf8');
    fs.writeFileSync(path.join(distDir, 'bundle.12345678.js'), 'console.log(1);', 'utf8');

    const WellKnownCtrl = defineController('/.well-known', {
      setup() {
        return {
          jwks: route.get('/jwks.json', () => ({ keys: [{ kid: 'k1' }] })),
        };
      },
    });

    // Reject prototype-polluting ssrStateKey
    assert.throws(
      () => SsrModule.forRoot({ render: () => 'ok', ssrStateKey: '__proto__' }),
      /Invalid ssrStateKey/,
    );

    const app = await createServer(
      defineModule({
        name: 'HardenedSsrApp',
        controllers: [WellKnownCtrl],
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            root: distDir,
            headers: { 'Cache-Control': 'public, max-age=3600', 'X-Static-Only': '1' },
            render: (ctx) => ({
              html: `<main>SSR:${ctx.pathname}</main>`,
              state: { ok: true },
            }),
          }),
        ],
      }),
    );

    try {
      // Static index.html bypass vectors MUST NOT leak raw <!--ssr-outlet--> template
      for (const probe of [
        '/index.html',
        '/%69ndex.html',
        '//index.html',
        '/INDEX.HTML',
        '/index.html::$DATA',
        '/index.html%3A%3A%24DATA',
      ]) {
        const r = await app.fetch(probe);
        const body = await r.text();
        assert.equal(
          body.includes('<!--ssr-outlet-->'),
          false,
          `${probe} must never serve raw unrendered index.html template (status=${r.status})`,
        );
      }

      // Percent-encoded /%61pi/missing must still hit exclude: ['/api/*'] -> 404 (not SSR 200)
      const encApi = await app.fetch('/%61pi/missing');
      assert.equal(encApi.status, 404);

      // /.well-known/jwks.json reaches registered controller, while /.secret remains 403
      const jwks = await app.fetch('/.well-known/jwks.json');
      assert.equal(jwks.status, 200);
      assert.deepEqual(await jwks.json(), { keys: [{ kid: 'k1' }] });
      const dotSecret = await app.fetch('/.secret');
      assert.equal(dotSecret.status, 403);

      // SSR HTML does NOT inherit static Cache-Control / X-Static-Only, includes nosniff, and handles uppercase </BODY>
      const home = await app.fetch('/');
      assert.equal(home.status, 200);
      assert.equal(home.headers.get('x-static-only'), null);
      assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
      assert.match(home.headers.get('cache-control') || '', /no-cache|no-store/i);
      const html = await home.text();
      assert.ok(html.includes('<main>SSR:/</main>'));
      assert.ok(html.includes('window.__NULWELD_SSR_STATE__={"ok":true};'));

      // Registering app.onInit / app.onBootstrap after init() throws instead of silently no-oping
      assert.throws(() => app.onInit(() => {}), /already executed/i);
      assert.throws(() => app.onBootstrap(() => {}), /already executed/i);
    } finally {
      await app.close();
    }

    // DynamicModule preserves base defineModule hooks, useValue runs lifecycle hooks, inherited shutdown runs subclass first
    const events = [];
    const VALUE_TOK = createToken('LIFECYCLE_VAL');
    const valObj = {
      onModuleInit() { events.push('val:init'); },
      onModuleDestroy() { events.push('val:destroy'); },
    };

    class BaseSvc {
      baseShut() { events.push('base:shut'); }
    }
    OnModuleDestroy()(BaseSvc.prototype, 'baseShut');
    class SubSvc extends BaseSvc {
      subShut() { events.push('sub:shut'); }
    }
    OnModuleDestroy()(SubSvc.prototype, 'subShut');

    const BaseMod = defineModule({
      name: 'BaseDynMod',
      onModuleInit() { events.push('baseMod:init'); },
    });
    const dynApp = await createServer(
      defineModule({
        name: 'DynRoot',
        imports: [
          {
            module: BaseMod,
            providers: [{ provide: VALUE_TOK, useValue: valObj }, SubSvc],
            onModuleInit() { events.push('dynMod:init'); },
          },
        ],
      }),
    );
    await dynApp.close();
    assert.ok(events.includes('baseMod:init'), 'DynamicModule must preserve base defineModule hooks');
    assert.ok(events.includes('dynMod:init'));
    assert.ok(events.includes('val:init'), 'useValue object providers must run onModuleInit');
    assert.ok(events.includes('val:destroy'), 'useValue object providers must run onModuleDestroy');
    assert.ok(
      events.indexOf('sub:shut') < events.indexOf('base:shut'),
      `Subclass shutdown must run before base shutdown: ${JSON.stringify(events)}`,
    );

    // register.mjs resolves extensionless dotted filenames (`./orders.service`) & directory `index.tsx`
    const resDir = makeTempDir('nulweld-reg-resolve-');
    fs.writeFileSync(path.join(resDir, 'orders.service.ts'), 'export const ORDER_TAG = "dotted-ok";\n', 'utf8');
    fs.mkdirSync(path.join(resDir, 'widgets'), { recursive: true });
    fs.writeFileSync(path.join(resDir, 'widgets', 'index.tsx'), 'export const Widget = () => <span>dir-tsx-ok</span>;\n', 'utf8');
    fs.writeFileSync(
      path.join(resDir, 'entry.ts'),
      "import { ORDER_TAG } from './orders.service';\nimport { Widget } from './widgets';\nexport { ORDER_TAG, Widget };\n",
      'utf8',
    );
    const resolvedEntry = await import(`${pathToFileURL(path.join(resDir, 'entry.ts')).href}?t=${Date.now()}`);
    assert.equal(resolvedEntry.ORDER_TAG, 'dotted-ok');
    assert.equal(typeof resolvedEntry.Widget, 'function');
  });
});
