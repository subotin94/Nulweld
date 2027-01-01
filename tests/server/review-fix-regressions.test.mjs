import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import diagnostics_channel from 'node:diagnostics_channel';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  BadRequestException,
  HttpException,
  MetricsModule,
  MetricsRegistry,
  MetricsService,
  OrmModule,
  createServer,
  defineController,
  defineModule,
  exceptionToResponse,
  normalizeToHttpException,
  route,
} from '../../packages/server/index.js';
import { registerDecoratorHooks } from '../../packages/server/register.mjs';

/**
 * Send a raw HTTP/1.1 request over TCP so duplicate wire headers (like duplicate Content-Type)
 * are preserved verbatim instead of being coalesced by `fetch()`.
 * @param {number} port
 * @param {string} rawRequest
 * @returns {Promise<{ status: number, headers: Record<string, string[]>, body: string }>}
 */
function sendRawHttp(port, rawRequest) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest);
    });
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const sep = text.indexOf('\r\n\r\n');
      const head = sep === -1 ? text : text.slice(0, sep);
      const body = sep === -1 ? '' : text.slice(sep + 4);
      const lines = head.split('\r\n');
      const statusMatch = lines[0]?.match(/^HTTP\/\d\.\d\s+(\d+)/);
      const status = statusMatch ? Number(statusMatch[1]) : 0;
      /** @type {Record<string, string[]>} */
      const headers = {};
      for (let i = 1; i < lines.length; i++) {
        const idx = lines[i].indexOf(':');
        if (idx === -1) continue;
        const k = lines[i].slice(0, idx).trim().toLowerCase();
        const v = lines[i].slice(idx + 1).trim();
        if (!headers[k]) headers[k] = [];
        headers[k].push(v);
      }
      resolve({ status, headers, body });
    });
  });
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-srv-review9-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

describe('@nulweld/server — Verified Review Findings Regressions (H-1, H-2, M-1..M-5, L-1, L-2)', () => {
  // ==========================================================================
  // H-1: Uncaught sync throw & _inFlightCount leak in _handleNodeHttp + handle()
  // ==========================================================================
  it('H-1: throwing trustProxy predicate hits exception filters on both Req #1 and Req #2 without leaking _inFlightCount', async () => {
    let filterCalls = 0;
    const CustomFilter = {
      catch(err, ctx) {
        filterCalls += 1;
        return new Response(JSON.stringify({ filtered: true, msg: err?.message, reqId: ctx.requestId }), {
          status: 502,
          headers: { 'content-type': 'application/json' },
        });
      },
    };

    const Ctrl = defineController('/ping', {
      setup() {
        return {
          get: route.get('/', { handler: (ctx) => ({ ip: ctx.ip }) }),
        };
      },
    });
    const Mod = defineModule({ name: 'H1TrustMod', controllers: [Ctrl] });
    const app = await createServer(Mod, {
      logger: { level: 'silent' },
      trustProxy: () => {
        throw new Error('trust-proxy-predicate-failed');
      },
    });
    app.useGlobalFilters(CustomFilter);

    const server = await app.listen(0, '127.0.0.1');
    try {
      // Req #1 (Web path)
      const r1 = await fetch(`${server.url}/ping`, {
        headers: { 'X-Forwarded-For': '203.0.113.10' },
      });
      assert.equal(r1.status, 502);
      const b1 = await r1.json();
      assert.equal(b1.filtered, true);
      assert.equal(b1.msg, 'trust-proxy-predicate-failed');

      // Req #2 (Node HTTP/1.1 fast path)
      const r2 = await fetch(`${server.url}/ping`, {
        headers: { 'X-Forwarded-For': '203.0.113.11' },
      });
      assert.equal(r2.status, 502);
      const b2 = await r2.json();
      assert.equal(b2.filtered, true);
      assert.equal(b2.msg, 'trust-proxy-predicate-failed');

      assert.equal(filterCalls, 2);
      assert.equal(/** @type {any} */ (app.adapter)._inFlightCount, 0);
    } finally {
      const t0 = performance.now();
      await app.close({ drainTimeoutMs: 1500 });
      const closeMs = performance.now() - t0;
      assert.ok(closeMs < 1000, `app.close() stalled for ${closeMs.toFixed(0)}ms (leaked _inFlightCount)`);
    }
  });

  it('H-1: synchronous throw inside custom requestContext.run on fast path sends 500 and drains _inFlightCount cleanly', async () => {
    const Ctrl = defineController('/ok', {
      setup() {
        return {
          get: route.get('/', { handler: () => ({ ok: true }) }),
        };
      },
    });
    const Mod = defineModule({ name: 'H1AlsMod', controllers: [Ctrl] });
    const app = await createServer(Mod, { logger: { level: 'silent' } });

    const server = await app.listen(0, '127.0.0.1');
    try {
      // Req #1 establishes the fastPipeline handshake
      const r1 = await fetch(`${server.url}/ok`);
      assert.equal(r1.status, 200);
      assert.deepEqual(await r1.json(), { ok: true });

      // Override requestContext.run to throw synchronously before dispatching _runNodePipeline
      const origRun = app.container.requestContext.run.bind(app.container.requestContext);
      let mode = 'throw-before';
      app.container.requestContext.run = (initial, fn) => {
        if (mode === 'throw-before') {
          throw new Error('sync-als-failure');
        }
        if (mode === 'throw-after') {
          const res = origRun(initial, fn);
          throw new Error('post-dispatch-als-failure');
        }
        return origRun(initial, fn);
      };

      // Req #2: sync throw BEFORE dispatch -> clean 500, no uncaughtException, _inFlightCount === 0
      const r2 = await fetch(`${server.url}/ok`);
      assert.equal(r2.status, 500);
      await r2.text();
      assert.equal(/** @type {any} */ (app.adapter)._inFlightCount, 0);

      // Req #3: sync throw AFTER dispatch -> response still completes, _inFlightCount not double-decremented
      mode = 'throw-after';
      const r3 = await fetch(`${server.url}/ok`);
      assert.equal(r3.status, 200);
      assert.deepEqual(await r3.json(), { ok: true });
      assert.equal(/** @type {any} */ (app.adapter)._inFlightCount, 0);
    } finally {
      const t0 = performance.now();
      await app.close({ drainTimeoutMs: 1500 });
      const closeMs = performance.now() - t0;
      assert.ok(closeMs < 1000, `app.close() stalled for ${closeMs.toFixed(0)}ms`);
    }
  });

  // ==========================================================================
  // H-2: MetricsModule.forRoot() imported before OrmModule.forRoot()/forRootAsync()
  // ==========================================================================
  it('H-2: MetricsModule.forRoot() boots cleanly when imported BEFORE OrmModule.forRoot() and OrmModule.forRootAsync()', async () => {
    // Case A: MetricsModule before OrmModule.forRoot()
    const ModSyncOrder = defineModule({
      name: 'H2SyncOrmApp',
      imports: [
        MetricsModule.forRoot({ collectDefaultMetrics: false, public: true }),
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:' }),
      ],
    });
    const appA = await createServer(ModSyncOrder, { logger: { level: 'silent' } });
    try {
      await appA.init();
      const metrics = appA.get(MetricsService);
      const text = metrics.render();
      assert.match(text, /orm_datasource_up/);
    } finally {
      await appA.close();
    }

    // Case B: MetricsModule before OrmModule.forRootAsync()
    const ModAsyncOrder = defineModule({
      name: 'H2AsyncOrmApp',
      imports: [
        MetricsModule.forRoot({ collectDefaultMetrics: false, public: true }),
        OrmModule.forRootAsync({
          useFactory: async () => {
            await new Promise((r) => setTimeout(r, 5));
            return { type: 'sqlite', database: ':memory:' };
          },
        }),
      ],
    });
    const appB = await createServer(ModAsyncOrder, { logger: { level: 'silent' } });
    try {
      await appB.init();
      const metrics = appB.get(MetricsService);
      const text = metrics.render();
      assert.match(text, /orm_datasource_up/);
    } finally {
      await appB.close();
    }

    // Case C: MetricsModule without OrmModule at all (optional DATA_SOURCE_TOKEN)
    const ModNoOrm = defineModule({
      name: 'H2NoOrmApp',
      imports: [MetricsModule.forRoot({ collectDefaultMetrics: false, public: true })],
    });
    const appC = await createServer(ModNoOrm, { logger: { level: 'silent' } });
    try {
      await appC.init();
      const metrics = appC.get(MetricsService);
      assert.equal(typeof metrics.render(), 'string');
    } finally {
      await appC.close();
    }
  });

  // ==========================================================================
  // M-1: Duplicate Content-Type validation parity between Web path and fast path
  // ==========================================================================
  it('M-1: duplicate Content-Type headers are rejected with 415 on BOTH Req #1 (Web path) and Req #2 (fast path)', async () => {
    const Ctrl = defineController('/items', {
      setup() {
        return {
          create: route.post('/', {
            handler: (ctx) => ({ received: ctx.body, ct: ctx.getHeader('content-type') }),
          }),
        };
      },
    });
    const Mod = defineModule({ name: 'M1Mod', controllers: [Ctrl] });
    const app = await createServer(Mod, {
      logger: { level: 'silent' },
      bodyOptions: {
        strictContentType: true,
        allowedContentTypes: ['application/json'],
      },
    });
    const server = await app.listen(0, '127.0.0.1');
    try {
      const payload = JSON.stringify({ hello: 'world' });
      const dupReq = [
        'POST /items HTTP/1.1',
        `Host: 127.0.0.1:${server.port}`,
        'Content-Type: application/json',
        'Content-Type: text/plain',
        `Content-Length: ${Buffer.byteLength(payload)}`,
        'Connection: close',
        '',
        payload,
      ].join('\r\n');

      // Req #1 (Web path)
      const r1 = await sendRawHttp(server.port, dupReq);
      assert.equal(r1.status, 415);

      // Req #2 (Fast path) — must ALSO be 415!
      const r2 = await sendRawHttp(server.port, dupReq);
      assert.equal(r2.status, 415);

      // Req #3 (Fast path, valid single Content-Type) — must succeed with 200
      const validReq = [
        'POST /items HTTP/1.1',
        `Host: 127.0.0.1:${server.port}`,
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(payload)}`,
        'Connection: close',
        '',
        payload,
      ].join('\r\n');
      const r3 = await sendRawHttp(server.port, validReq);
      assert.equal(r3.status, 200);
      assert.deepEqual(JSON.parse(r3.body), {
        received: { hello: 'world' },
        ct: 'application/json',
      });
    } finally {
      await app.close();
    }
  });

  // ==========================================================================
  // M-2: ExecutionContext.getHeader() must not leak Object.prototype properties
  // ==========================================================================
  it('M-2: ExecutionContext.getHeader() returns null for constructor/__proto__/prototype on both Web and fast paths', async () => {
    const Ctrl = defineController('/hdr', {
      setup() {
        return {
          inspect: route.get('/', {
            handler: (ctx) => ({
              ctorNull: ctx.getHeader('constructor') === null,
              ctorUpperNull: ctx.getHeader('CONSTRUCTOR') === null,
              protoNull: ctx.getHeader('__proto__') === null,
              prototypeNull: ctx.getHeader('prototype') === null,
              toStringNull: ctx.getHeader('toString') === null,
              custom: ctx.getHeader('X-Custom'),
            }),
          }),
        };
      },
    });
    const Mod = defineModule({ name: 'M2Mod', controllers: [Ctrl] });
    const app = await createServer(Mod, { logger: { level: 'silent' } });
    const server = await app.listen(0, '127.0.0.1');
    try {
      for (let i = 1; i <= 2; i++) {
        const res = await fetch(`${server.url}/hdr`, { headers: { 'X-Custom': `req-${i}` } });
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), {
          ctorNull: true,
          ctorUpperNull: true,
          protoNull: true,
          prototypeNull: true,
          toStringNull: true,
          custom: `req-${i}`,
        });
      }
    } finally {
      await app.close();
    }
  });

  // ==========================================================================
  // M-3: Hostile-error hardening in normalizeToHttpException & exceptionToResponse
  // ==========================================================================
  it('M-3: normalizeToHttpException and exceptionToResponse survive null-proto/Symbol/Proxy messages, hostile headers, and throwing getters', async () => {
    // 1. Error with Object.create(null) message
    const nullProtoMsgErr = new Error('placeholder');
    Object.defineProperty(nullProtoMsgErr, 'message', { value: Object.create(null) });
    const norm1 = normalizeToHttpException(nullProtoMsgErr, { exposeInternalErrors: true });
    assert.equal(norm1.status, 500);
    const resp1 = exceptionToResponse(nullProtoMsgErr, { exposeInternalErrors: true });
    assert.equal(resp1.status, 500);
    assert.equal((await resp1.json()).status, 500);

    // 2. Error with Symbol message and throwing toString message
    const symMsgErr = new Error('placeholder');
    Object.defineProperty(symMsgErr, 'message', { value: Symbol('secret-sym') });
    const resp2Hidden = exceptionToResponse(symMsgErr, { exposeInternalErrors: false });
    assert.equal(resp2Hidden.status, 500);
    assert.equal((await resp2Hidden.json()).detail, 'Internal Server Error');

    const throwToStrErr = new Error('placeholder');
    Object.defineProperty(throwToStrErr, 'message', {
      value: {
        toString() {
          throw new Error('toString-boom');
        },
        valueOf() {
          throw new Error('valueOf-boom');
        },
      },
    });
    const resp2b = exceptionToResponse(throwToStrErr, { exposeInternalErrors: true });
    assert.equal(resp2b.status, 500);
    assert.equal((await resp2b.json()).status, 500);

    // 3. Error with status: 400 and Proxy headers whose ownKeys throws
    const hostile400 = new Error('bad');
    /** @type {any} */ (hostile400).status = 400;
    /** @type {any} */ (hostile400).headers = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('ownKeys-boom');
        },
      }
    );
    const resp3 = exceptionToResponse(hostile400);
    assert.equal(resp3.status, 400);
    assert.equal((await resp3.json()).status, 400);

    // 4. HttpException subclass with hostile .headers Proxy AND throwing getter inside headers
    const hostileHttpErr = new HttpException(500, 'oops');
    hostileHttpErr.headers = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('headers-proxy-boom');
        },
      }
    );
    const resp4 = exceptionToResponse(hostileHttpErr);
    assert.equal(resp4.status, 500);
    assert.equal((await resp4.json()).status, 500);

    const partialThrowingHeaders = new HttpException(400, 'partial');
    partialThrowingHeaders.headers = /** @type {any} */ ({
      'X-Good': 'kept',
      get 'X-Bad'() {
        throw new Error('header-getter-boom');
      },
    });
    const resp4b = exceptionToResponse(partialThrowingHeaders);
    assert.equal(resp4b.status, 400);
    assert.equal(resp4b.headers.get('x-good'), 'kept');

    // 5. Unserializable custom body (circular) + throwing type/title/detail getters on HttpException
    const circular = {};
    circular.self = circular;
    const unserializableErr = new BadRequestException('bad', { body: circular });
    Object.defineProperty(unserializableErr, 'type', {
      get() {
        throw new Error('type-getter-boom');
      },
    });
    Object.defineProperty(unserializableErr, 'title', {
      get() {
        throw new Error('title-getter-boom');
      },
    });
    Object.defineProperty(unserializableErr, 'detail', {
      get() {
        throw new Error('detail-getter-boom');
      },
    });
    const resp5 = exceptionToResponse(unserializableErr, { instance: '/hostile', requestId: 'req-m3' });
    assert.equal(resp5.status, 400);
    const body5 = await resp5.json();
    assert.equal(body5.status, 400);
    assert.equal(body5.title, 'Bad Request');
    assert.equal(body5.instance, '/hostile');
    assert.equal(body5.requestId, 'req-m3');

    // 6. Proxy throwing on getPrototypeOf trap (breaks `err instanceof HttpException`)
    const protoTrapProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('proto-trap-boom');
        },
      }
    );
    const resp6 = exceptionToResponse(protoTrapProxy);
    assert.equal(resp6.status, 500);
    assert.equal((await resp6.json()).status, 500);
  });

  // ==========================================================================
  // M-4: MetricsService constructor cleans up diagnostics_channel & event loop monitor on throw
  // ==========================================================================
  it('M-4: MetricsService constructor unsubscribes diagnostics_channel listeners and disables eventLoopMonitor on failure', () => {
    const httpBefore = diagnostics_channel.hasSubscribers('nulweld:http:request');
    const ormBefore = diagnostics_channel.hasSubscribers('nulweld:orm:query');
    const wsBefore = diagnostics_channel.hasSubscribers('nulweld:ws:message');

    // Case 1: invalid dataSource throws AFTER _setupDiagnostics & _setupDefaultNodeMetrics ran
    let destroyCalled = false;
    let monitorEnabledBeforeDestroy = false;
    let monitorEnabledAfterDestroy = true;
    let closedAfterDestroy = false;
    let subsAfterDestroy = -1;
    class InspectableMetricsService extends MetricsService {
      onModuleDestroy() {
        destroyCalled = true;
        monitorEnabledBeforeDestroy = this.isEventLoopMonitorEnabled;
        super.onModuleDestroy();
        monitorEnabledAfterDestroy = this.isEventLoopMonitorEnabled;
        closedAfterDestroy = this.isClosed;
        subsAfterDestroy = this._channelSubscriptions.length;
      }
    }

    assert.throws(
      () =>
        new InspectableMetricsService({
          collectDiagnostics: true,
          collectDefaultMetrics: true,
          dataSource: 'invalid-datasource-string',
        }),
      /registerDataSource/
    );

    assert.equal(diagnostics_channel.hasSubscribers('nulweld:http:request'), httpBefore);
    assert.equal(diagnostics_channel.hasSubscribers('nulweld:orm:query'), ormBefore);
    assert.equal(diagnostics_channel.hasSubscribers('nulweld:ws:message'), wsBefore);
    assert.equal(destroyCalled, true);
    assert.equal(monitorEnabledBeforeDestroy, true);
    assert.equal(monitorEnabledAfterDestroy, false);
    assert.equal(closedAfterDestroy, true);
    assert.equal(subsAfterDestroy, 0);

    // Case 2: conflicting metric in shared registry throws during _setupDefaultNodeMetrics
    const sharedRegistry = new MetricsRegistry({ prefix: '' });
    sharedRegistry.counter('process_resident_memory_bytes', 'Pre-existing conflicting counter', { noPrefix: true });

    assert.throws(() => {
      new MetricsService({
        registry: sharedRegistry,
        collectDiagnostics: true,
        collectDefaultMetrics: true,
      });
    });

    assert.equal(diagnostics_channel.hasSubscribers('nulweld:http:request'), httpBefore);
    assert.equal(diagnostics_channel.hasSubscribers('nulweld:orm:query'), ormBefore);
    assert.equal(diagnostics_channel.hasSubscribers('nulweld:ws:message'), wsBefore);
  });

  // ==========================================================================
  // M-5: register.mjs usesWebDecoratorsOnly() ignores import type / export type from @nulweld/server
  // ==========================================================================
  it('M-5: register.mjs lowers browser @Component/@Signal against @nulweld/web even with import type / export type from @nulweld/server', async () => {
    const coreUrl = new URL('../../packages/core/index.js', import.meta.url).href;
    const srvDecUrl = new URL('../../packages/server/decorators.js', import.meta.url).href;

    await withTempDir(async (dir) => {
      const calls = [];
      /** @type {any} */ (globalThis).__m5RuntimeCalls = calls;

      const webSpy = path.join(dir, 'web-spy.mjs');
      fs.writeFileSync(
        webSpy,
        `
        import * as real from ${JSON.stringify(coreUrl)};
        export function __applyClassDecorators(...args) {
          globalThis.__m5RuntimeCalls.push('web');
          return real.__applyClassDecorators(...args);
        }
        export function __applyMemberDecorators(...args) {
          globalThis.__m5RuntimeCalls.push('web');
          return real.__applyMemberDecorators(...args);
        }
        export function __applyParamDecorators(...args) {
          globalThis.__m5RuntimeCalls.push('web');
          return real.__applyParamDecorators(...args);
        }
        `,
        'utf8'
      );

      const srvSpy = path.join(dir, 'srv-spy.mjs');
      fs.writeFileSync(
        srvSpy,
        `
        import * as real from ${JSON.stringify(srvDecUrl)};
        export function __applyClassDecorators(...args) {
          globalThis.__m5RuntimeCalls.push('server');
          return real.__applyClassDecorators(...args);
        }
        export function __applyMemberDecorators(...args) {
          globalThis.__m5RuntimeCalls.push('server');
          return real.__applyMemberDecorators(...args);
        }
        export function __applyParamDecorators(...args) {
          globalThis.__m5RuntimeCalls.push('server');
          return real.__applyParamDecorators(...args);
        }
        `,
        'utf8'
      );

      registerDecoratorHooks({
        force: true,
        webRuntimeImport: pathToFileURL(webSpy).href,
        runtimeImport: pathToFileURL(srvSpy).href,
      });

      try {
        // 1. Browser file with import type / inline type / import type * / export type referencing @nulweld/server
        const tsFile = path.join(dir, 'web-with-type-import.ts');
        fs.writeFileSync(
          tsFile,
          `
          import type { ExecutionContext } from '@nulweld/server';
          import { type Guard, type RequestContext } from '@nulweld/server';
          import type * as ServerTypes from '@nulweld/server';
          export type { HttpException } from '@nulweld/server';
          export { type BadRequestException } from '@nulweld/server';
          import { Component, Signal } from '@nulweld/web';

          @Component()
          export class CounterWidget {
            @Signal() count = 1;
            accept(_ctx?: ExecutionContext, _g?: Guard, _rc?: RequestContext, _ns?: ServerTypes.RouteDescriptor): number {
              return this.count;
            }
            render() {
              return null;
            }
          }
          `,
          'utf8'
        );

        calls.length = 0;
        const mod = await import(`${pathToFileURL(tsFile).href}?t=${Date.now()}`);
        const widget = new mod.CounterWidget();
        assert.equal(widget.count, 1);
        assert.ok(calls.length > 0 && calls.every((c) => c === 'web'), `Expected only web runtime, got: ${JSON.stringify(calls)}`);

        // 2. Server file with `import type { Component } from '@nulweld/web'` -> must use server runtime
        const srvFile = path.join(dir, 'srv-with-web-type-import.ts');
        fs.writeFileSync(
          srvFile,
          `
          import type { Component } from '@nulweld/web';
          import { type Guard, Injectable, Inject } from '@nulweld/server';

          @Injectable()
          export class MixedServerService {
            constructor(@Inject('CFG') public readonly cfg: string) {}
            tag(_c?: typeof Component, _g?: Guard): string {
              return this.cfg;
            }
          }
          `,
          'utf8'
        );

        calls.length = 0;
        const srvMod = await import(`${pathToFileURL(srvFile).href}?t=${Date.now()}`);
        const svc = new srvMod.MixedServerService('ok');
        assert.equal(svc.cfg, 'ok');
        assert.ok(calls.length > 0 && calls.every((c) => c === 'server'), `Expected only server runtime, got: ${JSON.stringify(calls)}`);

        // 3. Mixed runtime + inline type import from @nulweld/server alongside @nulweld/web -> must use server runtime
        const mixedFile = path.join(dir, 'mixed-runtime-import.ts');
        fs.writeFileSync(
          mixedFile,
          `
          import { Component } from '@nulweld/web';
          import { type Guard, Injectable } from '@nulweld/server';

          @Injectable()
          export class DualService {
            tag(_c?: typeof Component, _g?: Guard): string {
              return 'dual';
            }
          }
          `,
          'utf8'
        );

        calls.length = 0;
        await import(`${pathToFileURL(mixedFile).href}?t=${Date.now()}`);
        assert.ok(calls.length > 0 && calls.every((c) => c === 'server'), `Expected server runtime for mixed import, got: ${JSON.stringify(calls)}`);
      } finally {
        delete /** @type {any} */ (globalThis).__m5RuntimeCalls;
        registerDecoratorHooks({ force: true });
      }
    });
  });

  // ==========================================================================
  // L-1: writeDirectNodeResult merges route.headers['Set-Cookie'] with ctx.setCookie()
  // ==========================================================================
  it('L-1: preserves route.headers["Set-Cookie"] alongside ctx.setCookie() on both Web path and direct Node fast path', async () => {
    const Ctrl = defineController('/cookies', {
      setup() {
        return {
          single: route.get('/single', {
            headers: { 'Set-Cookie': 'route_c=1; Path=/' },
            handler: (ctx) => {
              ctx.setCookie('ctx_c', '2', { path: '/' });
              return { ok: true };
            },
          }),
          multi: route.get('/multi', {
            headers: { 'Set-Cookie': ['r1=a; Path=/', 'r2=b; Path=/'] },
            handler: (ctx) => {
              ctx.setCookie('ctx_c', '3', { path: '/' });
              return { ok: true };
            },
          }),
        };
      },
    });
    const Mod = defineModule({ name: 'L1Mod', controllers: [Ctrl] });
    const app = await createServer(Mod, { logger: { level: 'silent' } });
    const server = await app.listen(0, '127.0.0.1');
    try {
      // Req #1 (Web path) & Req #2 (Fast path) on /cookies/single
      for (let i = 1; i <= 2; i++) {
        const res = await fetch(`${server.url}/cookies/single`);
        assert.equal(res.status, 200);
        const setCookies = res.headers.getSetCookie();
        assert.ok(
          setCookies.some((c) => c.startsWith('route_c=1')),
          `Req #${i} missing route_c Set-Cookie: ${JSON.stringify(setCookies)}`
        );
        assert.ok(
          setCookies.some((c) => c.startsWith('ctx_c=2')),
          `Req #${i} missing ctx_c Set-Cookie: ${JSON.stringify(setCookies)}`
        );
      }

      // Req #3 & #4 (Fast path) on /cookies/multi — must keep all 3 without mutating route.headers array
      for (let i = 3; i <= 4; i++) {
        const res = await fetch(`${server.url}/cookies/multi`);
        assert.equal(res.status, 200);
        const setCookies = res.headers.getSetCookie();
        assert.equal(setCookies.length, 3, `Req #${i} expected 3 Set-Cookie headers, got: ${JSON.stringify(setCookies)}`);
        assert.ok(setCookies.some((c) => c.startsWith('r1=a')));
        assert.ok(setCookies.some((c) => c.startsWith('r2=b')));
        assert.ok(setCookies.some((c) => c.startsWith('ctx_c=3')));
      }
    } finally {
      await app.close();
    }
  });

  // ==========================================================================
  // L-2: parseRawQueryFast leading-? differential with % or +
  // ==========================================================================
  it('L-2: preserves leading "?" in query keys consistently when query contains "+" or "%"', async () => {
    const Ctrl = defineController('/search', {
      setup() {
        return {
          q: route.get('/', {
            handler: (ctx) => ctx.query,
          }),
        };
      },
    });
    const Mod = defineModule({ name: 'L2Mod', controllers: [Ctrl] });
    const app = await createServer(Mod, { logger: { level: 'silent' } });
    const server = await app.listen(0, '127.0.0.1');
    try {
      const cases = [
        ['/search??a=1', { '?a': '1' }],
        ['/search??a=1+2', { '?a': '1 2' }],
        ['/search??a=hello%20world', { '?a': 'hello world' }],
        ['/search???k=x+y', { '??k': 'x y' }],
        ['/search?a=1+2', { a: '1 2' }],
      ];
      // Run twice so both Req #1 (Web path) and Req #2+ (fast path) are exercised
      for (const [reqPath, expected] of cases) {
        const res = await fetch(`${server.url}${reqPath}`);
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), expected, `Mismatch for ${reqPath}`);
      }
      // Re-run first case on fast path as well
      const resFast = await fetch(`${server.url}/search??a=1+2`);
      assert.equal(resFast.status, 200);
      assert.deepEqual(await resFast.json(), { '?a': '1 2' });
    } finally {
      await app.close();
    }
  });
});
