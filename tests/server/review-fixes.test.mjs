// @ts-check
/**
 * Comprehensive regression tests for `@nulweld/server` review findings (Items 1–34).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import { pathToFileURL } from 'node:url';

import {
  createServer,
  defineModule,
  defineController,
  defineService,
  defineGateway,
  route,
  createToken,
  forwardRef,
  inject,
  Injectable,
  Inject,
  Scope,
  ModuleRef,
  DiEncapsulationError,
  Module,
  Controller,
  Get,
  Post,
  Param,
  Body,
  Ctx,
  UseGuards,
  UseInterceptors,
  UseFilters,
  Public,
  RequireRoles,
  RequirePermissions,
  RequireAnyPermission,
  AuthModule,
  AuthGuard,
  JwtService,
  PasswordService,
  signCookieValue,
  verifySignedCookie,
  setSignedCookie,
  getSignedCookie,
  matchPathPattern,
  URLPatternCompat,
  loadEnvFileSafe,
  parseCookies,
  ValidationPipe,
  HttpException,
  BadRequestException,
  ConfigService,
  ConfigModule,
  Logger,
  redactSensitive,
  cors,
  csrf,
  securityHeaders,
  rateLimit,
  MemoryRateLimitStore,
  StaticAssetsModule,
  WebAppModule,
  createWebAppMiddleware,
  resolveStaticSafePath,
  NodeHttpAdapter,
  NodeHttp2Adapter,
  writeWebResponseToNode,
  sse,
  encodeWsFrame,
  WS_OPCODES,
  EventBus,
  SchedulerService,
  getNextCronDate,
  HealthModule,
  OrmModule,
  getOrmRepositoryToken,
  DATA_SOURCE_TOKEN,
} from '../../packages/server/index.js';
import { createTestingModule } from '../../packages/server/testing.js';
import { compileDecorators } from '../../packages/server/decorator-compiler.mjs';
import {
  registerDecoratorHooks,
  unregisterDecoratorHooks,
  resolveWorkspaceLibSpecifier,
} from '../../packages/server/register.mjs';
import { IsString, MinLength } from '../../packages/schema/index.js';
import { defineEntity, col } from '../../packages/orm/index.js';

/**
 * Helper to dynamically import freshly compiled decorator code via data URL.
 * @param {string} tsSource
 */
async function importCompiledTs(tsSource) {
  const code = compileDecorators(tsSource, 'review-fixture.ts', {
    decoratorImport: new URL('../../packages/server/decorators.js', import.meta.url).href,
  });
  const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  return { code, mod: await import(url) };
}

/**
 * Raw HTTP/1.1 TCP request helper (allows invalid Host, userinfo, absolute-form, etc.).
 * @param {number} port
 * @param {string} rawRequest
 * @returns {Promise<{ statusCode: number, raw: string }>}
 */
function sendRawHttp1(port, rawRequest) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const chunks = [];
    socket.setTimeout(5000);
    socket.on('timeout', () => {
      socket.destroy();
      reject(new Error('Raw HTTP/1.1 socket timed out'));
    });
    socket.on('error', reject);
    socket.on('connect', () => {
      socket.write(rawRequest);
    });
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(raw);
      resolve({ statusCode: m ? Number(m[1]) : 0, raw });
    });
  });
}

/**
 * Raw WebSocket upgrade helper over TCP.
 * @param {number} port
 * @param {string} reqPath
 * @param {Record<string, string>} [extraHeaders]
 */
function rawWsUpgrade(port, reqPath, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1');
    socket.setTimeout(5000);
    let headerBuf = Buffer.alloc(0);
    let settled = false;

    socket.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    socket.on('timeout', () => {
      socket.destroy();
      if (!settled) {
        settled = true;
        reject(new Error('WS upgrade timed out'));
      }
    });
    socket.on('connect', () => {
      const lines = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
      ];
      for (const [k, v] of Object.entries(extraHeaders)) {
        lines.push(`${k}: ${v}`);
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    socket.on('data', (chunk) => {
      if (settled) return;
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const idx = headerBuf.indexOf('\r\n\r\n');
      if (idx !== -1) {
        settled = true;
        const headText = headerBuf.subarray(0, idx).toString('utf8');
        const m = /^HTTP\/1\.1\s+(\d{3})/.exec(headText);
        resolve({
          statusCode: m ? Number(m[1]) : 0,
          headText,
          rest: headerBuf.subarray(idx + 4),
          socket,
        });
      }
    });
  });
}

// ============================================================================
// Suite 1: Critical Fixes (Items 1–3)
// ============================================================================

describe('@nulweld/server Review Fixes — Critical (Items 1–3)', () => {
  it('1. hardens HTTP/1.1 & HTTP/2 adapters against stream/session errors, closed response body leaks, and outHeaders prototype', async () => {
    // 1a. writeWebResponseToNode cancels body when res is already destroyed/ended
    let cancelled = false;
    const stream = new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fakeRes = /** @type {any} */ ({
      writableEnded: true,
      destroyed: true,
      headersSent: false,
      writeHead() {
        throw new Error('should not be called');
      },
      end() {
        throw new Error('should not be called');
      },
    });
    await writeWebResponseToNode(new Response(stream, { status: 200 }), fakeRes);
    assert.equal(cancelled, true, 'response body must be cancelled when res is already closed');

    // 1b. NodeHttpAdapter attaches error listeners and does not crash when handler rejects after disconnect
    const h1 = new NodeHttpAdapter();
    let triggerReject;
    const listenH1 = await h1.listen(
      () => new Promise((_, reject) => {
        triggerReject = reject;
      }),
      { port: 0, host: '127.0.0.1' },
    );
    try {
      const sock = net.connect(listenH1.port, '127.0.0.1');
      await new Promise((r) => sock.once('connect', r));
      sock.write(`GET /boom HTTP/1.1\r\nHost: 127.0.0.1:${listenH1.port}\r\n\r\n`);
      await new Promise((r) => setTimeout(r, 40));
      sock.destroy();
      await new Promise((r) => setTimeout(r, 20));
      if (triggerReject) triggerReject(new Error('boom after disconnect'));
      await new Promise((r) => setTimeout(r, 40));
    } finally {
      await h1.close({ drainTimeoutMs: 200 });
    }

    // 1c. NodeHttp2Adapter registers sessionError listener and survives handler rejection after stream reset
    const h2 = new NodeHttp2Adapter();
    let h2Reject;
    const listenH2 = await h2.listen(
      () => new Promise((_, reject) => {
        h2Reject = reject;
      }),
      { port: 0, host: '127.0.0.1' },
    );
    try {
      assert.ok(h2.server.listenerCount('sessionError') >= 1, 'H2 server must register sessionError listener');
      const client = http2.connect(listenH2.url);
      try {
        const req = client.request({ ':path': '/boom' });
        req.on('error', () => {});
        req.end();
        await new Promise((r) => setTimeout(r, 40));
        req.close(http2.constants.NGHTTP2_CANCEL);
        await new Promise((r) => setTimeout(r, 20));
        if (h2Reject) h2Reject(new Error('h2 boom after reset'));
        await new Promise((r) => setTimeout(r, 40));
      } finally {
        client.close();
      }
    } finally {
      await h2.close({ drainTimeoutMs: 200 });
    }
  });

  it('2. matchPathPattern("/") matches ONLY "/" (never disables middleware globally via exclude: "/") and supports ?/+ syntax', async () => {
    assert.equal(matchPathPattern('/', '/'), true);
    assert.equal(matchPathPattern('/', '/api/orders'), false);
    assert.equal(matchPathPattern('/', '/health'), false);
    assert.equal(matchPathPattern('/*', '/'), true);
    assert.equal(matchPathPattern('/*', '/api/orders'), true);
    assert.equal(matchPathPattern('*', '/api/orders'), true);
    assert.equal(matchPathPattern('/items/:id?', '/items'), true);
    assert.equal(matchPathPattern('/items/:id?', '/items/42'), true);
    assert.equal(matchPathPattern('/files/:parts+', '/files/a/b'), true);
    assert.equal(matchPathPattern('/files/:parts+', '/files'), false);

    // Middleware with { exclude: '/' } MUST still run on /api/orders
    const mwHits = [];
    const TestCtrl = defineController('/api', {
      routes: {
        orders: route.get('/orders', () => ({ ok: true })),
      },
    });
    const RootCtrl = defineController('/', {
      routes: {
        home: route.get('/', () => ({ home: true })),
      },
    });
    const AppMod = defineModule({
      name: 'ExcludeRootApp',
      controllers: [TestCtrl, RootCtrl],
    });
    const app = await createServer(AppMod, { accessLog: false });
    app.use(async (ctx, next) => {
      mwHits.push(ctx.pathname);
      return next();
    }, { exclude: '/' });

    try {
      const r1 = await app.fetch('/');
      assert.equal(r1.status, 200);
      const r2 = await app.fetch('/api/orders');
      assert.equal(r2.status, 200);
      assert.deepEqual(mwHits, ['/api/orders']);
    } finally {
      await app.close();
    }
  });

  it('3. route builder preserves explicit public: false overriding controller-level meta.isPublic: true', async () => {
    const JWT_SECRET = 'test-secret-0123456789abcdef0123456789';
    const PublicCtrl = defineController('/mixed', {
      meta: { isPublic: true },
      routes: {
        open: route.get('/open', () => ({ open: true })),
        secret: route.get('/secret', {
          public: false,
          handler: (ctx) => ({ user: ctx.user?.sub }),
        }),
      },
    });
    const AppMod = defineModule({
      name: 'MixedPublicApp',
      imports: [AuthModule.forRoot({ jwt: { secret: JWT_SECRET } })],
      controllers: [PublicCtrl],
    });
    const app = await createServer(AppMod, { accessLog: false });
    app.useGlobalGuards(AuthGuard);
    try {
      const openRes = await app.fetch('/mixed/open');
      assert.equal(openRes.status, 200);

      const secretUnauth = await app.fetch('/mixed/secret');
      assert.equal(secretUnauth.status, 401, 'public: false must override controller isPublic: true');

      const token = app.get(JwtService).sign({ sub: 'alice' });
      const secretAuth = await app.fetch('/mixed/secret', {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(secretAuth.status, 200);
      assert.deepEqual(await secretAuth.json(), { user: 'alice' });
    } finally {
      await app.close();
    }
  });
});

// ============================================================================
// Suite 2: High Fixes (Items 4–9)
// ============================================================================

describe('@nulweld/server Review Fixes — High Part 1 (Items 4–9)', () => {
  it('4. preserves inherited guards, RBAC groups, routes, param bindings & @Inject properties across controller inheritance', async () => {
    const BASE_TAG = createToken('BASE_TAG');
    const CHILD_TAG = createToken('CHILD_TAG');
    const calls = [];

    const baseGuard = (ctx) => {
      calls.push('baseGuard');
      const roleHeader = ctx.getHeader('x-roles') || '';
      const permHeader = ctx.getHeader('x-perms') || '';
      ctx.user = {
        roles: roleHeader ? roleHeader.split(',') : [],
        permissions: permHeader ? permHeader.split(',') : [],
      };
      return true;
    };
    const childGuard = () => {
      calls.push('childGuard');
      return true;
    };

    class BaseController {
      getItem(id) {
        return {
          id,
          baseTag: this.baseTag,
          childTag: this.childTag,
        };
      }
    }
    Inject(BASE_TAG)(BaseController.prototype, 'baseTag');
    UseGuards(baseGuard)(BaseController);
    RequireRoles('staff')(BaseController);
    Get('/items/:id')(BaseController.prototype, 'getItem', Object.getOwnPropertyDescriptor(BaseController.prototype, 'getItem'));
    Param('id')(BaseController.prototype, 'getItem', 0);

    class ChildController extends BaseController {
      getAdmin() {
        return { admin: true, baseTag: this.baseTag, childTag: this.childTag };
      }
    }
    Controller('/inherited')(ChildController);
    Inject(CHILD_TAG)(ChildController.prototype, 'childTag');
    UseGuards(childGuard)(ChildController);
    RequireRoles('ops')(ChildController);
    Get('/admin')(ChildController.prototype, 'getAdmin', Object.getOwnPropertyDescriptor(ChildController.prototype, 'getAdmin'));

    // Also test stripping inherited class-level @Public() when child method adds @RequireRoles
    class PublicBase {
      baseOpen() {
        return { open: true };
      }
    }
    Public()(PublicBase);
    UseGuards(baseGuard)(PublicBase);
    Get('/open')(PublicBase.prototype, 'baseOpen', Object.getOwnPropertyDescriptor(PublicBase.prototype, 'baseOpen'));

    class RestrictedChild extends PublicBase {
      restricted() {
        return { secret: true };
      }
    }
    Controller('/pub-child')(RestrictedChild);
    Get('/restricted')(RestrictedChild.prototype, 'restricted', Object.getOwnPropertyDescriptor(RestrictedChild.prototype, 'restricted'));
    RequireRoles('auditor')(RestrictedChild.prototype, 'restricted', Object.getOwnPropertyDescriptor(RestrictedChild.prototype, 'restricted'));

    const AppMod = defineModule({
      name: 'InheritanceApp',
      providers: [
        { provide: BASE_TAG, useValue: 'from-base' },
        { provide: CHILD_TAG, useValue: 'from-child' },
      ],
      controllers: [ChildController, RestrictedChild],
    });
    const app = await createServer(AppMod, { accessLog: false });
    try {
      // Missing base role 'staff' -> 403
      const rMissingBaseRole = await app.fetch('/inherited/items/99', {
        headers: { 'x-roles': 'ops' },
      });
      assert.equal(rMissingBaseRole.status, 403);

      // Missing child role 'ops' -> 403
      const rMissingChildRole = await app.fetch('/inherited/items/99', {
        headers: { 'x-roles': 'staff' },
      });
      assert.equal(rMissingChildRole.status, 403);

      // Both base + child roles present -> 200 with inherited @Param('id') AND both @Inject properties AND both guards run!
      calls.length = 0;
      const rOk = await app.fetch('/inherited/items/99', {
        headers: { 'x-roles': 'staff,ops' },
      });
      assert.equal(rOk.status, 200);
      assert.deepEqual(await rOk.json(), {
        id: '99',
        baseTag: 'from-base',
        childTag: 'from-child',
      });
      assert.deepEqual(calls, ['baseGuard', 'childGuard']);

      // Inherited @Public() on PublicBase must be stripped when child method has @RequireRoles('auditor')
      const rOpen = await app.fetch('/pub-child/open');
      assert.equal(rOpen.status, 200);
      const rRestrictedDenied = await app.fetch('/pub-child/restricted', {
        headers: { 'x-roles': 'staff' },
      });
      assert.equal(rRestrictedDenied.status, 403);
      const rRestrictedOk = await app.fetch('/pub-child/restricted', {
        headers: { 'x-roles': 'auditor' },
      });
      assert.equal(rRestrictedOk.status, 200);
    } finally {
      await app.close();
    }
  });

  it('5. decorator-compiler carries forward decorators from TypeScript method overload signatures onto the implementation', async () => {
    const { mod } = await importCompiledTs(`
      import { Controller, Get, UseGuards, RequireRoles, Param } from '${new URL('../../packages/server/decorators.js', import.meta.url).href}';
      import { GUARDS_META, getRoutesMetadata, getPipelineMetadata, getRouteCustomMeta, getRouteParamsMetadata } from '${new URL('../../packages/server/metadata.js', import.meta.url).href}';

      const MyGuard = () => true;

      @Controller('/overloads')
      export class OverloadController {
        @Get('/:id')
        @UseGuards(MyGuard)
        @RequireRoles('admin')
        find(id: string): { id: string };
        find(id: number): { id: number };
        find(@Param('id') id: string | number) {
          return { id };
        }
      }

      export const routes = getRoutesMetadata(OverloadController);
      export const guards = getPipelineMetadata(OverloadController, GUARDS_META, 'find');
      export const meta = getRouteCustomMeta(OverloadController, 'find');
      export const params = getRouteParamsMetadata(OverloadController, 'find');
    `);

    assert.equal(mod.routes.length, 1);
    assert.equal(mod.routes[0].method, 'GET');
    assert.equal(mod.routes[0].path, '/:id');
    assert.equal(mod.routes[0].propertyKey, 'find');
    assert.equal(mod.guards.length, 1);
    assert.deepEqual(mod.meta.roles, ['admin']);
    assert.equal(mod.params.length, 1);
    assert.equal(mod.params[0].type, 'param');
    assert.equal(mod.params[0].data, 'id');
  });

  it('6. synchronous throws inside WS onMessage, onDisconnect, and onError do not crash Node', async () => {
    const seenErrors = [];
    const gw = defineGateway('/ws-sync-throw', {
      onMessage() {
        throw new Error('sync-onMessage-boom');
      },
      onDisconnect() {
        throw new Error('sync-onDisconnect-boom');
      },
      onError(_client, err) {
        seenErrors.push(err.message);
        throw new Error('sync-onError-boom');
      },
    });
    const AppMod = defineModule({ name: 'WsSyncThrowApp', gateways: [gw] });
    const app = await createServer(AppMod, { accessLog: false });
    const info = await app.listen(0, '127.0.0.1');

    let unhandled = null;
    const onUnhandled = (err) => { unhandled = err; };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { statusCode, socket } = await rawWsUpgrade(info.port, '/ws-sync-throw');
      assert.equal(statusCode, 101);
      socket.write(encodeWsFrame(WS_OPCODES.TEXT, 'hello', { mask: true }));
      await new Promise((r) => setTimeout(r, 40));
      socket.write(encodeWsFrame(WS_OPCODES.CLOSE, Buffer.alloc(0), { mask: true }));
      socket.end();
      await new Promise((r) => setTimeout(r, 60));

      assert.equal(unhandled, null, 'must not trigger unhandledRejection');
      assert.ok(seenErrors.includes('sync-onMessage-boom'));
      assert.ok(seenErrors.includes('sync-onDisconnect-boom'));
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await app.close();
    }
  });

  it('7. MemoryRateLimitStore rejects invalid windowMs/max, resists FIFO eviction bypass, fails closed when saturated, and exposes .store/.close()', async () => {
    const store = new MemoryRateLimitStore({ maxKeys: 3, cleanupIntervalMs: 60_000 });
    try {
      assert.throws(() => store.increment('k', 0), RangeError);
      assert.throws(() => store.increment('k', -100), RangeError);
      assert.throws(() => store.increment('k', Number.NaN), RangeError);

      // Exceed limit for attacker key (limit = 2)
      assert.equal(store.increment('attacker', 60_000, 2).count, 1);
      assert.equal(store.increment('attacker', 60_000, 2).count, 2);
      assert.equal(store.increment('attacker', 60_000, 2).count, 3); // blocked!

      // Flood with 10 distinct spoofed keys (non-exceeded) -> must NOT evict actively blocked 'attacker'
      for (let i = 0; i < 10; i++) {
        store.increment(`spoof-${i}`, 60_000, 2);
      }
      const afterFlood = store.increment('attacker', 60_000, 2);
      assert.ok(afterFlood.count > 2, 'actively blocked key must NOT be evicted by spoofed flood');

      // Saturate ALL 3 slots with actively blocked keys -> new key fails closed (count > limit)
      for (const k of ['b1', 'b2']) {
        store.increment(k, 60_000, 2);
        store.increment(k, 60_000, 2);
        store.increment(k, 60_000, 2);
      }
      const saturated = store.increment('brand-new-flood', 60_000, 2);
      assert.ok(saturated.count > 2, '100% blocked store must fail closed with exceeded count');
    } finally {
      store.close();
    }

    assert.throws(() => rateLimit({ windowMs: 0 }), RangeError);
    assert.throws(() => rateLimit({ windowMs: Number.NaN }), RangeError);
    assert.throws(() => rateLimit({ limit: -1 }), RangeError);

    const mw = rateLimit({ windowMs: 10_000, limit: 5 });
    assert.ok(mw.store instanceof MemoryRateLimitStore);
    assert.equal(typeof mw.close, 'function');
    mw.close();
  });

  it('8. StaticAssetsModule allows Request("http://...") and HTTP/1.1 absolute-form URLs while still rejecting C: and ::$DATA with 403', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-static-raw-'));
    fs.writeFileSync(path.join(tmpDir, 'hello.txt'), 'hello-static', 'utf8');
    const AppMod = defineModule({
      name: 'StaticRawUrlApp',
      imports: [StaticAssetsModule.forRoot({ root: tmpDir })],
    });
    const app = await createServer(AppMod, { accessLog: false });
    const info = await app.listen(0, '127.0.0.1');
    try {
      // app.fetch(new Request('http://...'))
      const r1 = await app.fetch(new Request('http://example.com/hello.txt'));
      assert.equal(r1.status, 200);
      assert.equal(await r1.text(), 'hello-static');

      // HTTP/1.1 absolute-form request over raw TCP
      const rawOk = await sendRawHttp1(
        info.port,
        `GET http://127.0.0.1:${info.port}/hello.txt HTTP/1.1\r\nHost: 127.0.0.1:${info.port}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(rawOk.statusCode, 200);
      assert.ok(rawOk.raw.includes('hello-static'));

      // Non-origin colons (Windows drive letter & NTFS ADS) MUST still return 403
      const rDrive = await app.fetch(new Request('http://example.com/C:/Windows/win.ini'));
      assert.equal(rDrive.status, 403);

      const rAds = await app.fetch(new Request('http://example.com/hello.txt::$DATA'));
      assert.equal(rAds.status, 403);
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('9. synchronous throw inside SchedulerService job does not permanently wedge job.running', async () => {
    const sched = new SchedulerService();
    let attempt = 0;
    sched.addInterval(
      'sync-throw-job',
      60_000,
      () => {
        attempt++;
        if (attempt === 1) throw new Error('sync boom');
        return 'recovered';
      },
      { allowOverlap: false, autoStart: false },
    );

    try {
      const r1 = await sched.trigger('sync-throw-job');
      assert.equal(r1.ran, true);
      assert.match(r1.error?.message || '', /sync boom/);

      const status = sched.listJobs().find((j) => j.name === 'sync-throw-job');
      assert.equal(status?.running, false, 'job.running must reset after synchronous throw');

      const r2 = await sched.trigger('sync-throw-job');
      assert.equal(r2.ran, true);
      assert.equal(r2.result, 'recovered');
    } finally {
      await sched.stopAll();
    }
  });
});

// ============================================================================
// Suite 3: High Fixes Part 2 (Items 10–15)
// ============================================================================

describe('@nulweld/server Review Fixes — High Part 2 (Items 10–15)', () => {
  it('10. constructor-injected and factory-inject circular forwardRef() resolves at boot without crashing on proxy.then', async () => {
    // Constructor-injected circular pair
    class Alpha {
      static inject = [forwardRef(() => Beta)];
      constructor(beta) {
        this.beta = beta;
      }
      who() {
        return `alpha->${this.beta.name()}`;
      }
      name() {
        return 'ALPHA';
      }
    }
    class Beta {
      static inject = [forwardRef(() => Alpha)];
      constructor(alpha) {
        this.alpha = alpha;
      }
      who() {
        return `beta->${this.alpha.name()}`;
      }
      name() {
        return 'BETA';
      }
    }

    // Factory-injected circular pair
    const FA = createToken('FA');
    const FB = createToken('FB');
    const AppMod = defineModule({
      name: 'CircularForwardRefApp',
      providers: [
        Alpha,
        Beta,
        {
          provide: FA,
          inject: [forwardRef(() => FB)],
          useFactory: (fb) => ({ tag: 'fa', peer: () => fb.tag }),
        },
        {
          provide: FB,
          inject: [forwardRef(() => FA)],
          useFactory: (fa) => ({ tag: 'fb', peer: () => fa.tag }),
        },
      ],
    });
    const app = await createServer(AppMod, { accessLog: false });
    try {
      const alpha = app.get(Alpha);
      const beta = app.get(Beta);
      assert.equal(alpha.who(), 'alpha->BETA');
      assert.equal(beta.who(), 'beta->ALPHA');

      const fa = app.get(FA);
      const fb = app.get(FB);
      assert.equal(fa.peer(), 'fb');
      assert.equal(fb.peer(), 'fa');
    } finally {
      await app.close();
    }
  });

  it('11. HTTP/1.1 & HTTP/2 reject userinfo, scheme mismatch, empty Host/:authority, and conflicting H2 :authority vs host with 400', async () => {
    const OkCtrl = defineController('/ok', {
      routes: { ping: route.get('/', () => ({ ok: true })) },
    });
    const AppMod = defineModule({ name: 'AdapterValidationApp', controllers: [OkCtrl] });

    // HTTP/1.1 checks
    const appH1 = await createServer(AppMod, { accessLog: false });
    const h1Info = await appH1.listen(0, '127.0.0.1');
    try {
      const rUserinfo = await sendRawHttp1(
        h1Info.port,
        `GET http://user:pass@127.0.0.1:${h1Info.port}/ok HTTP/1.1\r\nHost: 127.0.0.1:${h1Info.port}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(rUserinfo.statusCode, 400, 'HTTP/1.1 must reject userinfo');

      const rScheme = await sendRawHttp1(
        h1Info.port,
        `GET https://127.0.0.1:${h1Info.port}/ok HTTP/1.1\r\nHost: 127.0.0.1:${h1Info.port}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(rScheme.statusCode, 400, 'HTTP/1.1 must reject cleartext https:// scheme spoofing');

      const rEmptyHost = await sendRawHttp1(
        h1Info.port,
        `GET /ok HTTP/1.1\r\nHost: \r\nConnection: close\r\n\r\n`,
      );
      assert.equal(rEmptyHost.statusCode, 400, 'HTTP/1.1 must reject explicitly empty Host header');
    } finally {
      await appH1.close();
    }

    // HTTP/2 (h2c) checks
    const appH2 = await createServer(AppMod, { adapter: 'http2', accessLog: false });
    const h2Info = await appH2.listen(0, '127.0.0.1');
    try {
      const client = http2.connect(h2Info.url);
      const doH2Req = (headers) => new Promise((resolve, reject) => {
        const req = client.request(headers);
        let status = 0;
        req.on('response', (h) => { status = Number(h[':status']); });
        req.on('data', () => {});
        req.on('end', () => resolve(status));
        req.on('error', reject);
        req.end();
      });
      try {
        // Conflicting :authority vs host
        const rConflict = await doH2Req({
          ':path': '/ok',
          ':authority': `127.0.0.1:${h2Info.port}`,
          host: 'evil.example:9999',
        });
        assert.equal(rConflict, 400, 'H2 must reject conflicting :authority and host');

        // Explicitly empty :authority is rejected either by nghttp2 framing or server 400
        await assert.rejects(
          async () => {
            const st = await doH2Req({
              ':path': '/ok',
              ':authority': '',
            });
            if (st === 400) throw new Error('rejected-400');
          },
          /NGHTTP2_PROTOCOL_ERROR|rejected-400/,
        );

        // Userinfo in :authority is rejected with 400 (or nghttp2 protocol error)
        await assert.rejects(
          async () => {
            const st = await doH2Req({
              ':path': '/ok',
              ':authority': `user:pass@127.0.0.1:${h2Info.port}`,
            });
            if (st === 400) throw new Error('rejected-400');
          },
          /NGHTTP2_PROTOCOL_ERROR|rejected-400/,
        );

        // Matching :authority and host succeeds
        const rMatch = await doH2Req({
          ':path': '/ok',
          ':authority': `127.0.0.1:${h2Info.port}`,
          host: `127.0.0.1:${h2Info.port}`,
        });
        assert.equal(rMatch, 200);
      } finally {
        client.close();
      }
    } finally {
      await appH2.close();
    }
  });

  it('12. ModuleRef.get() is strict by default, app.get() stays non-strict, and un-imported module re-export is blocked', async () => {
    const SECRET_TOKEN = createToken('SECRET_TOKEN');
    const HiddenMod = defineModule({
      name: 'HiddenMod',
      providers: [{ provide: SECRET_TOKEN, useValue: 'top-secret' }],
    });
    const ConsumerSvc = defineService({
      name: 'ConsumerSvc',
      setup() {
        const ref = inject(ModuleRef);
        return {
          tryStrict: () => ref.get(SECRET_TOKEN),
          tryNonStrict: () => ref.get(SECRET_TOKEN, { strict: false }),
        };
      },
    });
    const ConsumerMod = defineModule({
      name: 'ConsumerMod',
      providers: [ConsumerSvc],
      exports: [ConsumerSvc],
    });
    const AppMod = defineModule({
      name: 'StrictRefApp',
      imports: [HiddenMod, ConsumerMod],
    });
    const app = await createServer(AppMod, { accessLog: false });
    try {
      const svc = app.get(ConsumerSvc.provide);
      assert.throws(() => svc.tryStrict(), DiEncapsulationError);
      assert.equal(svc.tryNonStrict(), 'top-secret');
      assert.equal(app.get(SECRET_TOKEN), 'top-secret');
    } finally {
      await app.close();
    }

    // Re-exporting a module NOT in `imports` must fail encapsulation
    const EXPORTED_TOK = createToken('EXPORTED_TOK');
    const UnimportedMod = defineModule({
      name: 'UnimportedMod',
      providers: [{ provide: EXPORTED_TOK, useValue: 'leaked' }],
      exports: [EXPORTED_TOK],
    });
    const BadReexporter = defineModule({
      name: 'BadReexporter',
      exports: [UnimportedMod], // NOT imported!
    });
    const LeakConsumer = defineService({
      name: 'LeakConsumer',
      setup() {
        return { val: inject(EXPORTED_TOK) };
      },
    });
    const BadApp = defineModule({
      name: 'BadReexportApp',
      imports: [UnimportedMod, BadReexporter],
      providers: [LeakConsumer],
    });
    // Wait: BadApp imports UnimportedMod directly above, so test via a child module that ONLY imports BadReexporter!
    const IsolatedChild = defineModule({
      name: 'IsolatedChild',
      imports: [BadReexporter],
      providers: [LeakConsumer],
    });
    const LeakApp = defineModule({
      name: 'LeakApp',
      imports: [UnimportedMod, IsolatedChild],
    });
    await assert.rejects(() => createServer(LeakApp, { accessLog: false }), DiEncapsulationError);
  });

  it('13. Logger & redactSensitive strip toJSON/functions, cap depth, keep DAGs non-circular, match separator-insensitive keys, and sanitize CR/CRLF', () => {
    const shared = { ok: 'shared-val' };
    const malicious = {
      api_key: 'sk-1',
      'api-key': 'sk-2',
      database_url: 'postgres://u:p@h/db',
      'private-key': 'pem',
      jwt_secret: 'shh',
      a: shared,
      b: shared,
      toJSON() {
        return { leaked: true };
      },
      fn: () => 'secret',
    };
    const out = redactSensitive(malicious);
    assert.equal(out.api_key, '[REDACTED]');
    assert.equal(out['api-key'], '[REDACTED]');
    assert.equal(out.database_url, '[REDACTED]');
    assert.equal(out['private-key'], '[REDACTED]');
    assert.equal(out.jwt_secret, '[REDACTED]');
    assert.equal(out.a.ok, 'shared-val');
    assert.equal(out.b.ok, 'shared-val', 'non-circular DAG node must not become [Circular]');
    assert.equal('toJSON' in out, false, 'toJSON function must be stripped');
    assert.equal('fn' in out, false, 'functions must be stripped');

    // Depth capping
    let deep = { leaf: true };
    for (let i = 0; i < 30; i++) deep = { child: deep };
    const capped = redactSensitive(deep);
    let cur = capped;
    let depth = 0;
    while (cur && typeof cur === 'object' && 'child' in cur) {
      cur = cur.child;
      depth++;
    }
    assert.equal(cur, '[MaxDepth]');
    assert.ok(depth <= 17);

    // Logger CR / CRLF sanitization in multiline error stacks & JSON safety
    const lines = [];
    const logger = new Logger({
      format: 'pretty',
      colors: false,
      write: (line) => lines.push(line),
    });
    const err = new Error('boom');
    err.stack = 'Error: boom\r\n    at line1\rFAKE_FORGED_LOG';
    logger.error('failed', err);
    assert.equal(lines.some((l) => l.includes('\r')), false, 'raw \\r must be normalized/stripped');
  });

  it('14. handles 204/205/304 null-body statuses and strips body on HEAD responses including explicit Response', async () => {
    const Ctrl = defineController('/bodies', {
      routes: {
        noContent: route.get('/204', (ctx) => {
          ctx.setStatus(204);
          return { ignored: true };
        }),
        resetContent: route.get('/205', (ctx) => {
          ctx.setStatus(205);
          return 'ignored';
        }),
        notModified: route.get('/304', (ctx) => {
          ctx.setStatus(304);
          return 'ignored';
        }),
        explicitHead: route.head('/head-res', () => new Response('should-be-stripped', {
          status: 200,
          headers: { 'X-Keep': 'yes' },
        })),
      },
    });
    const app = await createServer(defineModule({ name: 'NullBodyApp', controllers: [Ctrl] }), { accessLog: false });
    try {
      for (const code of [204, 205, 304]) {
        const res = await app.fetch(`/bodies/${code}`);
        assert.equal(res.status, code);
        assert.equal(await res.text(), '');
      }
      const headRes = await app.fetch('/bodies/head-res', { method: 'HEAD' });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('x-keep'), 'yes');
      assert.equal(await headRes.text(), '');
    } finally {
      await app.close();
    }
  });

  it('15. applies global ValidationPipe options (forbidNonWhitelisted) to defineController route.schemas.*', async () => {
    class CreateItemDto {}
    IsString()(CreateItemDto.prototype, 'name');
    MinLength(2)(CreateItemDto.prototype, 'name');

    const Ctrl = defineController('/items', {
      routes: {
        create: route.post('/', {
          body: CreateItemDto,
          handler: (ctx) => ({ item: ctx.body }),
        }),
      },
    });
    const app = await createServer(defineModule({ name: 'ValPipeApp', controllers: [Ctrl] }), { accessLog: false });
    app.useGlobalPipes(new ValidationPipe({ forbidNonWhitelisted: true }));
    try {
      const bad = await app.fetch('/items', {
        method: 'POST',
        json: { name: 'Widget', extraEvil: 'nope' },
      });
      assert.equal(bad.status, 400, 'global forbidNonWhitelisted must reject unknown property on defineController route');

      const ok = await app.fetch('/items', {
        method: 'POST',
        json: { name: 'Widget' },
      });
      assert.equal(ok.status, 200);
    } finally {
      await app.close();
    }
  });
});

// ============================================================================
// Suite 4: Medium & Low Fixes (Items 16–34)
// ============================================================================

describe('@nulweld/server Review Fixes — Medium & Low (Items 16–34)', () => {
  it('16, 17, 34. memoizes concurrent close()/shutdown(), deduplicates async SINGLETON/REQUEST factories, blocks dirty compile retry, caches ad-hoc REQUEST guards', async () => {
    let destroyCount = 0;
    let singletonFactoryCalls = 0;
    let reqFactoryCalls = 0;
    let reqGuardCtorCalls = 0;

    const ASYNC_SINGLETON = createToken('ASYNC_SINGLETON');
    const ASYNC_REQ = createToken('ASYNC_REQ');

    class AdHocRequestGuard {
      constructor() {
        reqGuardCtorCalls++;
      }
      canActivate() {
        return true;
      }
    }
    Injectable(AdHocRequestGuard, { scope: Scope.REQUEST });

    const Ctrl = defineController('/dedup', {
      guards: [AdHocRequestGuard],
      routes: {
        check: route.get('/', {
          guards: [AdHocRequestGuard],
          handler: async () => {
            const [a, b] = await Promise.all([
              app.resolve(ASYNC_REQ),
              app.resolve(ASYNC_REQ),
            ]);
            return { same: a === b, id: a.id };
          },
        }),
      },
    });

    const AppMod = defineModule({
      name: 'ConcurrencyApp',
      controllers: [Ctrl],
      providers: [
        {
          provide: ASYNC_SINGLETON,
          useFactory: async () => {
            singletonFactoryCalls++;
            await new Promise((r) => setTimeout(r, 20));
            return { s: 1 };
          },
        },
        {
          provide: ASYNC_REQ,
          scope: Scope.REQUEST,
          useFactory: async () => {
            reqFactoryCalls++;
            await new Promise((r) => setTimeout(r, 15));
            return { id: reqFactoryCalls };
          },
        },
      ],
      async onModuleDestroy() {
        destroyCount++;
        await new Promise((r) => setTimeout(r, 15));
      },
    });

    const app = await createServer(AppMod, { accessLog: false });
    // Concurrent singleton resolution on a lazy/uninitialized record deduplicates factory execution
    const rec = app.container.rootModule.providers.get(ASYNC_SINGLETON);
    rec.initialized = false;
    rec.instance = undefined;
    singletonFactoryCalls = 0;
    const [s1, s2] = await Promise.all([
      app.resolve(ASYNC_SINGLETON),
      app.resolve(ASYNC_SINGLETON),
    ]);
    assert.strictEqual(s1, s2);
    assert.equal(singletonFactoryCalls, 1);

    // Concurrent REQUEST-scoped resolution + ad-hoc REQUEST guard caching within one request
    const res = await app.fetch('/dedup');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { same: true, id: 1 });
    assert.equal(reqFactoryCalls, 1);
    assert.equal(reqGuardCtorCalls, 1, 'ad-hoc REQUEST guard must be instantiated once per request');

    // Concurrent app.close() memoization
    const p1 = app.close();
    const p2 = app.close();
    assert.strictEqual(p1, p2);
    await Promise.all([p1, p2]);
    assert.equal(destroyCount, 1);

    // Dirty compile() retry refusal (Item 34)
    const FailingMod = defineModule({
      name: 'FailingCompileMod',
      providers: [
        {
          provide: 'BROKEN',
          useFactory: () => {
            throw new Error('compile-failure');
          },
        },
      ],
    });
    const brokenApp = await createServer(FailingMod, { autoInit: false, accessLog: false });
    await assert.rejects(() => brokenApp.init(), /compile-failure/);
    await assert.rejects(() => brokenApp.init(), /cannot retry init\(\)/i);
  });

  it('18, 22. hardens parseCookies, null-proto headers, @Body(field) on primitive, async interceptor errors, HttpException status clamping & filter errors', async () => {
    const cookies = parseCookies('a=first; a=second; q="; quoted="ok"');
    assert.equal(Object.getPrototypeOf(cookies), null);
    assert.equal(cookies.a, 'first', 'first-wins precedence');
    assert.equal(cookies.q, '"', 'single quote must not be stripped to empty string');
    assert.equal(cookies.quoted, 'ok');

    // HttpException status clamping
    assert.equal(new HttpException(999, 'bad').status, 500);
    assert.equal(new HttpException(Number.NaN, 'bad').status, 500);
    assert.equal(new HttpException(201, 'created').status, 201);

    // @Body('field') on primitive + sync interceptor throw caught by outer interceptor + throwing filter preserving 4xx + early query error real ExecutionContext
    let caughtSyncInterceptor = false;
    let filterSawCtx = false;

    class PrimBodyCtrl {
      prim(field) {
        return { field: field === undefined ? 'UNDEF' : field };
      }
      fail400() {
        throw new BadRequestException('client-mistake');
      }
    }
    Controller('/p18')(PrimBodyCtrl);
    Post('/prim')(PrimBodyCtrl.prototype, 'prim', Object.getOwnPropertyDescriptor(PrimBodyCtrl.prototype, 'prim'));
    Body('field')(PrimBodyCtrl.prototype, 'prim', 0);
    Get('/fail400')(PrimBodyCtrl.prototype, 'fail400', Object.getOwnPropertyDescriptor(PrimBodyCtrl.prototype, 'fail400'));
    UseInterceptors(
      async (_ctx, next) => {
        try {
          return await next();
        } catch (err) {
          if (err.message === 'sync-interceptor-boom') {
            caughtSyncInterceptor = true;
            return { recovered: true };
          }
          throw err;
        }
      },
      () => {
        throw new Error('sync-interceptor-boom');
      },
    )(PrimBodyCtrl.prototype, 'prim', Object.getOwnPropertyDescriptor(PrimBodyCtrl.prototype, 'prim'));
    UseFilters(() => {
      throw new Error('filter-exploded');
    })(PrimBodyCtrl.prototype, 'fail400', Object.getOwnPropertyDescriptor(PrimBodyCtrl.prototype, 'fail400'));

    const app = await createServer(defineModule({ name: 'Pipe18App', controllers: [PrimBodyCtrl] }), { accessLog: false });
    app.useGlobalFilters((err, ctx) => {
      if (ctx && typeof ctx.getHeader === 'function' && ctx.pathname === '/p18/prim') {
        filterSawCtx = true;
      }
      throw err;
    });
    try {
      // Sync-throwing interceptor is caught by upstream interceptor
      const rInt = await app.fetch('/p18/prim', { method: 'POST', json: 'just-a-string' });
      assert.equal(rInt.status, 200);
      assert.equal(caughtSyncInterceptor, true);

      // Throwing filter must NOT overwrite 4xx HttpException with 500
      const r400 = await app.fetch('/p18/fail400');
      assert.equal(r400.status, 400);

      // Early query error (__proto__) passes real ExecutionContext to filters
      const rEarly = await app.fetch('/p18/prim?__proto__=1', { method: 'POST', json: {} });
      assert.equal(rEarly.status, 400);
      assert.equal(filterSawCtx, true);
    } finally {
      await app.close();
    }

    // Separate check for @Body('field') on primitive without interceptor override
    class PurePrimCtrl {
      read(field, ctx) {
        return { isUndef: field === undefined, nullProtoHeaders: Object.getPrototypeOf(ctx.headers) === null };
      }
    }
    Controller('/prim2')(PurePrimCtrl);
    Post('/')(PurePrimCtrl.prototype, 'read', Object.getOwnPropertyDescriptor(PurePrimCtrl.prototype, 'read'));
    Body('field')(PurePrimCtrl.prototype, 'read', 0);
    Ctx()(PurePrimCtrl.prototype, 'read', 1);
    const app2 = await createServer(defineModule({ name: 'Prim2App', controllers: [PurePrimCtrl] }), { accessLog: false });
    try {
      const r = await app2.fetch('/prim2', { method: 'POST', json: 12345 });
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.equal(body.isUndef, true);
      assert.equal(body.nullProtoHeaders, true);
    } finally {
      await app2.close();
    }
  });

  it('19, 20, 21. synchronizes forFeature-only ORM entities + named repo tokens, runs gateway setup() lifecycle once, and redacts/validates ConfigService', async () => {
    // 19. OrmModule.forFeature-only entity synchronized before queries
    const WidgetEntity = defineEntity({
      name: 'WidgetReview',
      table: 'widgets_review',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        label: col.varchar(80).notNull(),
      },
    });
    assert.notEqual(
      getOrmRepositoryToken(WidgetEntity, 'default'),
      getOrmRepositoryToken(WidgetEntity, 'analytics'),
    );

    const FeatureMod = defineModule({
      name: 'WidgetFeatureMod',
      imports: [OrmModule.forFeature([WidgetEntity])],
    });
    const OrmApp = defineModule({
      name: 'OrmReviewApp',
      imports: [
        OrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          synchronize: true,
          // Deliberately NOT listing WidgetEntity in forRoot({ entities })!
        }),
        FeatureMod,
      ],
    });
    const ormApp = await createServer(OrmApp, { accessLog: false });
    try {
      const repo = ormApp.get(getOrmRepositoryToken(WidgetEntity));
      await repo.save({ label: 'synced-from-forFeature' });
      const rows = await repo.find();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].label, 'synced-from-forFeature');
      assert.equal(ormApp.get(DATA_SOURCE_TOKEN).isInitialized, true);
    } finally {
      await ormApp.close();
    }

    // 20. Gateway setup() called once and lifecycle hooks invoked
    let setupCalls = 0;
    const gwEvents = [];
    const gw = defineGateway('/ws-setup-life', {
      setup() {
        setupCalls++;
        return {
          onModuleInit() { gwEvents.push('init'); },
          onModuleDestroy() { gwEvents.push('destroy'); },
          onMessage() {},
        };
      },
    });
    const gwApp = await createServer(defineModule({ name: 'GwLifeApp', gateways: [gw] }), { accessLog: false });
    assert.equal(setupCalls, 1);
    assert.deepEqual(gwEvents, ['init']);
    await gwApp.close();
    assert.deepEqual(gwEvents, ['init', 'destroy']);

    // 21. ConfigService hides #values, redacts JSON/inspect, throws TypeError on unknown schema
    const cfg = new ConfigService({ DB_PASSWORD: 'super-secret-value', PORT: 3000 });
    assert.equal('_values' in cfg, false, 'ConfigService must not expose _values');
    assert.equal(JSON.stringify(cfg).includes('super-secret-value'), false);
    assert.equal(util.inspect(cfg).includes('super-secret-value'), false);
    assert.ok(util.inspect(cfg).includes('DB_PASSWORD'));

    await assert.rejects(
      () => createServer(
        defineModule({
          name: 'BadSchemaConfigApp',
          imports: [ConfigModule.forRoot({ envFilePath: false, source: { A: '1' }, schema: { notASchema: true } })],
        }),
        { accessLog: false },
      ),
      TypeError,
    );
  });

  it('23, 24. fixes URLPatternCompat, loadEnvFileSafe, CORS, CSP booleans, and adds csrf() middleware', async () => {
    // 23. URLPatternCompat inner groups, optional slash, pathname-only string with ?
    const pGroup = new URLPatternCompat({ pathname: '/items/:id(([a-z]+)-(\\d+))' });
    const mGroup = pGroup.exec({ pathname: '/items/abc-123' });
    assert.ok(mGroup);
    assert.equal(mGroup.pathname.groups.id, 'abc-123');

    const pOpt = new URLPatternCompat('/users/:id?');
    assert.equal(pOpt.test('/users'), true);
    assert.equal(pOpt.test('/users/42'), true);
    assert.equal(pOpt.exec('/users/42')?.pathname.groups.id, '42');

    const pStar = new URLPatternCompat('/files/:path*');
    assert.equal(pStar.test('/files'), true);
    assert.equal(pStar.test('/files/a/b/c'), true);

    assert.throws(() => new URLPatternCompat('/a/*/*/*/*/*/z'), TypeError);

    // [M-7] URLPatternCompat ReDoS slash-class bypasses & unclosed `(` rejection
    assert.throws(() => new URLPatternCompat('/files/:p([a/]+)+'), TypeError);
    assert.throws(() => new URLPatternCompat('/files/:p([a\\/]+)*'), TypeError);
    assert.throws(() => new URLPatternCompat('/files/:p([^a]+)+'), TypeError);
    assert.throws(() => new URLPatternCompat('/files/:p([.-0]+)+'), TypeError);
    assert.throws(() => new URLPatternCompat('/files/:p(\\S+)+'), TypeError);
    assert.throws(() => new URLPatternCompat('/users/:id([0-9]+'), TypeError);
    assert.throws(() => new URLPatternCompat('/users/([0-9]+'), TypeError);
    // Safe non-slash character classes remain allowed
    const pSafeNeg = new URLPatternCompat('/files/:p([^/]+)+');
    assert.equal(pSafeNeg.test('/files/a/b/c'), true);
    const pSafeAlpha = new URLPatternCompat('/tags/:t([a-z]+)+');
    assert.equal(pSafeAlpha.test('/tags/foo/bar'), true);

    // loadEnvFileSafe directory check & inline # comment stripping
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-env-'));
    const envFile = path.join(tmpDir, 'test.env');
    fs.writeFileSync(envFile, 'NW_REVIEW_ENV_TEST=hello # inline comment\nNW_REVIEW_ENV_QUOTED="a # b"\n', 'utf8');
    delete process.env.NW_REVIEW_ENV_TEST;
    delete process.env.NW_REVIEW_ENV_QUOTED;
    try {
      assert.equal(loadEnvFileSafe(tmpDir), false, 'directory must return false');
      assert.equal(loadEnvFileSafe(envFile), true);
      assert.equal(process.env.NW_REVIEW_ENV_TEST, 'hello');
      assert.equal(process.env.NW_REVIEW_ENV_QUOTED, 'a # b');
    } finally {
      delete process.env.NW_REVIEW_ENV_TEST;
      delete process.env.NW_REVIEW_ENV_QUOTED;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 24. CORS, CSP boolean true, and csrf()
    assert.throws(() => cors({ origin: ['*'], credentials: true }), Error);

    const Ctrl = defineController('/sec24', {
      routes: {
        get: route.get('/', () => ({ ok: true })),
        post: route.post('/', () => ({ posted: true })),
      },
    });
    const app = await createServer(defineModule({ name: 'Sec24App', controllers: [Ctrl] }), { accessLog: false });
    app.use(securityHeaders({
      contentSecurityPolicy: { 'default-src': "'self'", 'upgrade-insecure-requests': true },
    }));
    app.use(cors({ origin: 'https://app.example', allowedHeaders: [] }), { path: '/sec24' });
    try {
      const preflightEmpty = await app.fetch('/sec24', {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://app.example',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'X-Evil-Header',
        },
      });
      assert.equal(preflightEmpty.headers.get('access-control-allow-headers'), null, 'allowedHeaders: [] must NOT reflect req headers');

      const getRes = await app.fetch('/sec24');
      const csp = getRes.headers.get('content-security-policy') || '';
      assert.ok(csp.includes('upgrade-insecure-requests'));
      assert.equal(csp.includes('upgrade-insecure-requests true'), false);
    } finally {
      await app.close();
    }

    // Vary: Access-Control-Request-Headers when reflecting dynamically
    const appVary = await createServer(defineModule({ name: 'VaryApp', controllers: [Ctrl] }), { accessLog: false });
    appVary.use(cors({ origin: 'https://app.example' }));
    try {
      const preflight = await appVary.fetch('/sec24', {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://app.example',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'X-Custom',
        },
      });
      assert.ok((preflight.headers.get('vary') || '').includes('Access-Control-Request-Headers'));
    } finally {
      await appVary.close();
    }

    // csrf() middleware
    const csrfMw = csrf({ secret: 'csrf-test-secret-0123456789abcdef' });
    const csrfApp = await createServer(defineModule({ name: 'CsrfApp', controllers: [Ctrl] }), { accessLog: false });
    csrfApp.use(csrfMw);
    try {
      // Safe GET issues cookie
      const rGet = await csrfApp.fetch('http://localhost/sec24');
      assert.equal(rGet.status, 200);
      const setCookie = rGet.headers.get('set-cookie') || '';
      assert.ok(setCookie.includes('csrf-token='));

      // Cross-site POST blocked with 403
      const rCross = await csrfApp.fetch('http://localhost/sec24', {
        method: 'POST',
        headers: { 'Sec-Fetch-Site': 'cross-site' },
      });
      assert.equal(rCross.status, 403);

      // Mismatched Origin blocked with 403
      const rOrigin = await csrfApp.fetch('http://localhost/sec24', {
        method: 'POST',
        headers: { Origin: 'https://evil.example' },
      });
      assert.equal(rOrigin.status, 403);

      // Valid double-submit token passes
      const token = csrfMw.generateToken();
      assert.equal(csrfMw.verifyToken(token), true);
      const rOk = await csrfApp.fetch('http://localhost/sec24', {
        method: 'POST',
        headers: {
          'Sec-Fetch-Site': 'same-origin',
          Cookie: `csrf-token=${encodeURIComponent(token)}`,
          'X-CSRF-Token': token,
        },
      });
      assert.equal(rOk.status, 200);

      // Wrong token rejected
      const rBadTok = await csrfApp.fetch('http://localhost/sec24', {
        method: 'POST',
        headers: {
          'Sec-Fetch-Site': 'same-origin',
          Cookie: `csrf-token=${encodeURIComponent(token)}`,
          'X-CSRF-Token': 'tampered.token',
        },
      });
      assert.equal(rBadTok.status, 403);

      // [H-2] Form body `_csrf` parsed lazily without prior bodyParser()
      const rFormTok = await csrfApp.fetch('http://localhost/sec24', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost',
          Cookie: `csrf-token=${encodeURIComponent(token)}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: `_csrf=${encodeURIComponent(token)}`,
      });
      assert.equal(rFormTok.status, 200);
    } finally {
      await csrfApp.close();
    }

    // [H-2] Default csrf() fails closed without Origin/Referer/Sec-Fetch-Site, and allowSameSite allows schemeful same-site Origin
    const csrfOriginApp = await createServer(defineModule({ name: 'CsrfOriginApp', controllers: [Ctrl] }), { accessLog: false });
    csrfOriginApp.use(csrf({ allowSameSite: true }));
    try {
      const missingHdrs = await csrfOriginApp.fetch('https://api.example.test/sec24', { method: 'POST' });
      assert.equal(missingHdrs.status, 403);
      const sameSiteOk = await csrfOriginApp.fetch('https://api.example.test/sec24', {
        method: 'POST',
        headers: { Origin: 'https://web.example.test', 'Sec-Fetch-Site': 'same-site' },
      });
      assert.equal(sameSiteOk.status, 200);
      const downgradeBlocked = await csrfOriginApp.fetch('https://api.example.test/sec24', {
        method: 'POST',
        headers: { Origin: 'http://web.example.test', 'Sec-Fetch-Site': 'same-site' },
      });
      assert.equal(downgradeBlocked.status, 403);
    } finally {
      await csrfOriginApp.close();
    }
  });

  it('25, 26, 27, 28, 29. hardens auth/cookies/JWT/RBAC, realtime/WS/SSE, static-ssr, EventBus, and Scheduler', async () => {
    // 25a. Signed cookie name binding + empty value ""
    const secret = 'cookie-secret-key-0123456789';
    const signedA = signCookieValue('val', secret, 'cookie_a');
    assert.equal(verifySignedCookie(signedA, secret, 'cookie_a'), 'val');
    assert.equal(verifySignedCookie(signedA, secret, 'cookie_b'), null, 'cross-cookie replay must fail');
    const signedEmpty = signCookieValue('', secret, 'empty_c');
    assert.equal(verifySignedCookie(signedEmpty, secret, 'empty_c'), '');

    // 25b. JWT key type validation, 0-byte Buffer secret, clockToleranceSec, header.crit
    assert.throws(() => new JwtService({ algorithm: 'HS256', secret: Buffer.alloc(0) }), Error);
    const { privateKey: edPriv, publicKey: edPub } = crypto.generateKeyPairSync('ed25519');
    assert.throws(() => new JwtService({ algorithm: 'RS256', privateKey: edPriv, publicKey: edPub }), /requires an RSA key/i);
    const jwt = new JwtService({ algorithm: 'HS256', secret: 'valid-secret-0123456789' });
    const tok = jwt.sign({ sub: '1' });
    assert.throws(() => jwt.verify(tok, { clockToleranceSec: -1 }), RangeError);
    assert.throws(() => jwt.verify(tok, { clockToleranceSec: Number.NaN }), RangeError);

    // Craft JWT with unsupported `crit` header signed with valid HMAC
    const critHeader = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT', crit: ['exp'] })).toString('base64url');
    const critPayload = Buffer.from(JSON.stringify({ sub: '1', exp: Math.floor(Date.now() / 1000) + 60 })).toString('base64url');
    const critSig = crypto.createHmac('sha256', 'valid-secret-0123456789').update(`${critHeader}.${critPayload}`).digest('base64url');
    assert.throws(() => jwt.verify(`${critHeader}.${critPayload}.${critSig}`), /critical/i);

    // 25c. PasswordService bounds validation
    assert.throws(() => new PasswordService({ N: 512 }), RangeError);
    assert.throws(() => new PasswordService({ N: 3000 }), RangeError);
    assert.throws(() => new PasswordService({ keyLength: 4 }), RangeError);

    // 25d. Empty RBAC throws TypeError; single string normalizes
    assert.throws(() => RequireRoles(), TypeError);
    assert.throws(() => RequirePermissions('   '), TypeError);
    assert.throws(() => RequireAnyPermission([]), TypeError);
    const SingleRoleCtrl = defineController('/sr', {
      routes: {
        only: route.get('/', {
          roles: 'ADMIN',
          guards: [(ctx) => { ctx.user = { roles: [ctx.getHeader('x-r') || ''] }; return true; }],
          handler: () => ({ ok: true }),
        }),
      },
    });
    const srApp = await createServer(defineModule({ name: 'SingleRoleApp', controllers: [SingleRoleCtrl] }), { accessLog: false });
    try {
      assert.equal((await srApp.fetch('/sr', { headers: { 'x-r': 'USER' } })).status, 403);
      assert.equal((await srApp.fetch('/sr', { headers: { 'x-r': 'ADMIN' } })).status, 200);
    } finally {
      await srApp.close();
    }

    // 26. WS allowedOrigins: true, protocol-relative //, non-minimal control frame 126, ping > 125 bytes, pre-aborted sse()
    let capturedClient = null;
    const wsGw = defineGateway('/ws-h26', {
      allowedOrigins: true,
      trustProxy: true,
      onConnect(client) {
        capturedClient = client;
      },
    });
    const wsApp = await createServer(defineModule({ name: 'Ws26App', gateways: [wsGw] }), { accessLog: false });
    const wsInfo = await wsApp.listen(0, '127.0.0.1');
    try {
      // Protocol-relative //evil.com/ws-h26 must be rejected (400)
      const rProtoRel = await rawWsUpgrade(wsInfo.port, '//evil.com/ws-h26');
      assert.equal(rProtoRel.statusCode, 400);
      rProtoRel.socket.destroy();

      // allowedOrigins: true allows non-null cross-origin
      const rAllowed = await rawWsUpgrade(wsInfo.port, '/ws-h26', { Origin: 'https://any.example' });
      assert.equal(rAllowed.statusCode, 101);
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(capturedClient);
      assert.throws(() => capturedClient.ping(Buffer.alloc(126)), RangeError);

      // Non-minimal extended length (126) on PING control frame must close with 1002
      const maskKey = Buffer.from([1, 2, 3, 4]);
      const badPing = Buffer.concat([
        Buffer.from([0x80 | WS_OPCODES.PING, 0x80 | 126, 0x00, 0x04]),
        maskKey,
        Buffer.from([1 ^ 65, 2 ^ 66, 3 ^ 67, 4 ^ 68]),
      ]);
      const closedPromise = new Promise((resolve) => rAllowed.socket.once('close', resolve));
      rAllowed.socket.write(badPing);
      await closedPromise;
    } finally {
      await wsApp.close();
    }

    // Pre-aborted SSE does not leak heartbeat timer
    const ac = new AbortController();
    ac.abort();
    const sseRes = sse((async function* () { yield { data: 'never' }; })(), {
      signal: ac.signal,
      heartbeatMs: 50,
    });
    assert.equal(await sseRes.text(), '');

    // 27. StaticAssets single decodeURIComponent (%25), ..foo.txt with allowDotfiles, ssrStateKey validation
    const tmpStatic = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-static27-'));
    fs.writeFileSync(path.join(tmpStatic, 'discount-50%.txt'), 'pct-ok', 'utf8');
    fs.writeFileSync(path.join(tmpStatic, '..foo.txt'), 'dotdot-name-ok', 'utf8');
    try {
      const resolvedDotDot = resolveStaticSafePath(tmpStatic, '/..foo.txt', { allowDotfiles: true });
      assert.ok(resolvedDotDot && resolvedDotDot.endsWith('..foo.txt'));

      const stApp = await createServer(
        defineModule({ name: 'St27App', imports: [StaticAssetsModule.forRoot({ root: tmpStatic })] }),
        { accessLog: false },
      );
      try {
        const rPct = await stApp.fetch('/discount-50%25.txt');
        assert.equal(rPct.status, 200);
        assert.equal(await rPct.text(), 'pct-ok');
      } finally {
        await stApp.close();
      }
      assert.throws(() => createWebAppMiddleware({ mode: 'ssr', ssrStateKey: 'bad;alert(1)', render: () => '<p/>' }), TypeError);
    } finally {
      fs.rmSync(tmpStatic, { recursive: true, force: true });
    }

    // 28. EventBus stale unsubscribe guard + onError callback
    const busErrors = [];
    const bus = new EventBus({ onError: (err) => busErrors.push(err.message) });
    const seen = [];
    const unsubOld = bus.on('evt', () => seen.push('old'));
    bus.off('evt');
    bus.on('evt', () => {
      seen.push('new');
      throw new Error('listener-fail');
    });
    unsubOld(); // must NOT remove the new listener set!
    bus.emit('evt', {});
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(seen, ['new']);
    assert.deepEqual(busErrors, ['listener-fail']);

    // 29. SchedulerService invalid tickMs & monotonic getNextCronDate
    const sched = new SchedulerService();
    assert.throws(() => sched.addCron('bad', '* * * * *', () => {}, { tickMs: 0, autoStart: false }), RangeError);
    assert.throws(() => sched.addCron('bad2', '* * * * *', () => {}, { tickMs: Number.NaN, autoStart: false }), RangeError);
    const d1 = getNextCronDate('*/5 * * * *', new Date('2026-11-01T00:00:00Z'));
    assert.ok(d1 instanceof Date);
    const d2 = getNextCronDate('*/5 * * * *', d1);
    assert.ok(d2 && d2.getTime() > d1.getTime());
  });

  it('30, 31, 32, 33, 34. verifies decorator-compiler, register.mjs, package exports, TestingModule, and HealthModule', async () => {
    // 30. decorator-compiler: regex in default param & extends, static __nulweldParamTypes = [] on 0-arg subclass ctor,
    // expression-position super(), multiline block comment ASI, RequestInit/HeadersInit in NON_RUNTIME_TYPES, #private error
    const { mod } = await importCompiledTs(`
      function Tag() { return () => {}; }
      function mixin(re: RegExp) {
        return class Base {
          re = re;
          constructor(public baseVal: string = 'b') {}
          init() { return 'inited:' + this.baseVal; }
        };
      }

      @Tag()
      export class ParentSvc {
        constructor(public initCfg: RequestInit, public hdrs: HeadersInit) {}
      }

      @Tag()
      export class ChildEmptyCtor extends ParentSvc {
        constructor() { super({}, {}); }
      }

      @Tag()
      export class RegexAndSuperExpr extends mixin(/a{b}/) {
        initResult: string;
        constructor(public tag: string, public rx: RegExp = /a, b/) {
          const r = super(tag).init();
          this.initResult = r;
        }
      }
    `);

    assert.deepEqual(mod.ParentSvc.__nulweldParamTypes, [undefined, undefined], 'RequestInit & HeadersInit are TS interfaces');
    assert.equal(Object.hasOwn(mod.ChildEmptyCtor, '__nulweldParamTypes'), true);
    assert.deepEqual(mod.ChildEmptyCtor.__nulweldParamTypes, [], '0-arg subclass ctor emits own empty __nulweldParamTypes');

    const inst = new mod.RegexAndSuperExpr('hello');
    assert.equal(inst.tag, 'hello');
    assert.equal(inst.initResult, 'inited:hello');
    assert.equal(inst.rx.source, 'a, b');
    assert.equal(inst.re.source, 'a{b}');

    // #private member decorator throws clear syntax error
    assert.throws(
      () => compileDecorators(`class X { @Dec #secret = 1; }`, 'priv.ts'),
      /private class member/i,
    );

    // 31. register.mjs: extensionless .ts with tsx: false & ?query suffix + resolveWorkspaceLibSpecifier
    const tmpReg = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-reg31-'));
    fs.writeFileSync(path.join(tmpReg, 'helper.ts'), `export const answer: number = 42;\n`, 'utf8');
    fs.writeFileSync(path.join(tmpReg, 'entry.ts'), `import { answer } from './helper?v=1';\nexport const val: number = answer;\n`, 'utf8');
    unregisterDecoratorHooks();
    registerDecoratorHooks({ tsx: false });
    try {
      const entryMod = await import(pathToFileURL(path.join(tmpReg, 'entry.ts')).href);
      assert.equal(entryMod.val, 42);
      assert.equal(typeof resolveWorkspaceLibSpecifier, 'function');
    } finally {
      unregisterDecoratorHooks();
      registerDecoratorHooks({ tsx: true });
      fs.rmSync(tmpReg, { recursive: true, force: true });
    }

    // 32. package.json exports check
    const pkg = JSON.parse(fs.readFileSync(new URL('../../packages/server/package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.exports['./decorator-compiler.mjs'], './decorator-compiler.mjs');
    assert.equal(pkg.exports['./README.md'], './README.md');
    assert.ok(pkg.files.includes('README.md'));

    // 34a. TestingModuleBuilder with forwardRef & Promise<DynamicModule>
    const TOK = createToken('TEST_TOK');
    const DynMod = defineModule({ name: 'DynAsyncMod', providers: [{ provide: TOK, useValue: 'async-ok' }], exports: [TOK] });
    const asyncDyn = Promise.resolve({ module: DynMod, providers: [{ provide: TOK, useValue: 'async-ok' }], exports: [TOK] });
    const tm = await createTestingModule({
      imports: [forwardRef(() => asyncDyn)],
    }).compile();
    try {
      assert.equal(tm.get(TOK), 'async-ok');
    } finally {
      await tm.close();
    }

    // 34b. HealthModule Cache-Control: no-store & optional public: false + guards
    const healthApp = await createServer(
      defineModule({
        name: 'Health34App',
        imports: [
          HealthModule.forRoot({
            public: false,
            guards: [(ctx) => ctx.getHeader('x-health-key') === 'ok'],
          }),
        ],
      }),
      { accessLog: false },
    );
    try {
      const denied = await healthApp.fetch('/health/live');
      assert.equal(denied.status, 403);
      const allowed = await healthApp.fetch('/health/live', { headers: { 'x-health-key': 'ok' } });
      assert.equal(allowed.status, 200);
      assert.equal(allowed.headers.get('cache-control'), 'no-store');
      const ready = await healthApp.fetch('/health/ready', { headers: { 'x-health-key': 'ok' } });
      assert.equal(ready.status, 200);
      assert.equal(ready.headers.get('cache-control'), 'no-store');
    } finally {
      await healthApp.close();
    }

    // Low: decorator-compiler enforces ECMAScript [no LineTerminator here] for `async` class fields
    const asyncFieldSrc = `
      function FieldDec(target: any, key: string) { target.__fields = (target.__fields || []).concat(key); }
      export class AsyncFieldCls {
        @FieldDec
        async
        syncMethod() { return 42; }
      }
    `;
    const { mod: asyncFieldMod } = await importCompiledTs(asyncFieldSrc);
    const asyncFieldInst = new asyncFieldMod.AsyncFieldCls();
    assert.deepEqual(asyncFieldMod.AsyncFieldCls.prototype.__fields, ['async']);
    assert.equal(asyncFieldInst.syncMethod(), 42);
    assert.equal(asyncFieldInst.syncMethod.constructor.name, 'Function');

    // Low #13: register.mjs usesWebDecoratorsOnly ignores comments/strings & treats @nulweld/orm/@nulweld/schema as non-web
    const tmpWebDet = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-webdet-'));
    try {
      const commentWebFile = path.join(tmpWebDet, 'comment-web.ts');
      fs.writeFileSync(
        commentWebFile,
        `// import { Component } from '@nulweld/web'\n` +
        `const doc = "import { Signal } from '@nulweld/web'";\n` +
        `import { Injectable } from '@nulweld/server';\n` +
        `@Injectable()\n` +
        `export class RealServerSvc { tag = doc; }\n`,
        'utf8',
      );
      const mixedOrmWebFile = path.join(tmpWebDet, 'mixed-orm.ts');
      fs.writeFileSync(
        mixedOrmWebFile,
        `import { h } from '@nulweld/web';\n` +
        `import { Entity, PrimaryColumn } from '@nulweld/orm';\n` +
        `@Entity('mixed_items')\n` +
        `export class MixedItem {\n` +
        `  @PrimaryColumn()\n` +
        `  id!: string;\n` +
        `  render() { return h('span', null, this.id); }\n` +
        `}\n`,
        'utf8',
      );
      const modA = await import(`${pathToFileURL(commentWebFile).href}?t=${Date.now()}`);
      assert.equal(typeof modA.RealServerSvc, 'function');
      assert.ok(modA.RealServerSvc[Symbol.for('nulweld.injectable')], 'Comments/strings mentioning @nulweld/web must NOT hijack server decorator lowering');
      const modB = await import(`${pathToFileURL(mixedOrmWebFile).href}?t=${Date.now()}`);
      assert.equal(typeof modB.MixedItem, 'function');
      assert.ok(modB.MixedItem[Symbol.for('nulweld.entity')], 'Mixed @nulweld/web + @nulweld/orm file must lower with server/ORM runtime');
    } finally {
      fs.rmSync(tmpWebDet, { recursive: true, force: true });
    }
  });
});
