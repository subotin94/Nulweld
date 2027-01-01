// @ts-check
/**
 * Targeted repro-first regression tests for verified `[server]` review findings:
 * - H-1: MetricsModule.forRoot() before OrmModule.forRoot() / forRootAsync()
 * - H-2: HTTP/1.1 fast path header-duplication parity (Authorization, Content-Type, Referer, Proxy-Authorization)
 * - H-3: createOpenTelemetryBridge({ meter }) low-cardinality http.route + maxSeriesPerMetric cap + httpRequestChannel route
 * - M-1: MetricsService._setupDiagnostics fault isolation + MetricsRegistry labelNames collision validation
 * - M-2: writeDirectNodeResult invalid status rejection (200..599) + no stale header leak onto fallback error responses
 * - M-3: writeDirectNodeResult preserves route-level Set-Cookie alongside ctx.setCookie()
 * - M-4: parseRawQueryFast preserves leading '?' identically when '%' or '+' is present
 * - L-1: numeric trustProxy hop count on csrf() and defineGateway()
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import diagnostics_channel from 'node:diagnostics_channel';
import net from 'node:net';

import {
  AuthGuard,
  AuthModule,
  JwtService,
  MetricsModule,
  MetricsRegistry,
  MetricsService,
  OrmModule,
  computeWebSocketAccept,
  createOpenTelemetryBridge,
  createServer,
  csrf,
  defineController,
  defineGateway,
  defineModule,
  route,
} from '../../packages/server/index.js';

/**
 * Send a raw HTTP/1.1 payload over TCP so duplicate headers and raw request lines
 * are preserved verbatim on the wire.
 * @param {number} port
 * @param {string} rawPayload
 * @returns {Promise<{ statusCode: number, rawHeaders: string, headers: Record<string, string[]>, body: string }>}
 */
function sendRawHttp(port, rawPayload) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(rawPayload);
    });
    /** @type {Buffer[]} */
    const chunks = [];
    socket.setTimeout(3000, () => {
      socket.destroy();
      reject(new Error('sendRawHttp timed out'));
    });
    socket.on('data', (c) => chunks.push(c));
    socket.on('error', reject);
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const sep = raw.indexOf('\r\n\r\n');
      const head = sep === -1 ? raw : raw.slice(0, sep);
      const body = sep === -1 ? '' : raw.slice(sep + 4);
      const lines = head.split('\r\n');
      const statusMatch = /^HTTP\/1\.[01]\s+(\d+)/.exec(lines[0] || '');
      const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
      /** @type {Record<string, string[]>} */
      const headers = Object.create(null);
      for (let i = 1; i < lines.length; i++) {
        const colon = lines[i].indexOf(':');
        if (colon === -1) continue;
        const name = lines[i].slice(0, colon).trim().toLowerCase();
        const value = lines[i].slice(colon + 1).trim();
        if (!headers[name]) headers[name] = [];
        headers[name].push(value);
      }
      resolve({ statusCode, rawHeaders: head, headers, body });
    });
  });
}

/**
 * Send a raw RFC 6455 WebSocket upgrade request and return the HTTP response status line.
 * @param {number} port
 * @param {string} path
 * @param {Record<string, string>} extraHeaders
 * @returns {Promise<{ statusCode: number, socket: net.Socket }>}
 */
function rawWsUpgrade(port, path, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = computeWebSocketAccept(key);
    const socket = net.connect(port, '127.0.0.1', () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
      ];
      for (const [k, v] of Object.entries(extraHeaders)) {
        lines.push(`${k}: ${v}`);
      }
      lines.push('', '');
      socket.write(lines.join('\r\n'));
    });
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const sep = buf.indexOf('\r\n\r\n');
      if (sep === -1) return;
      const head = buf.subarray(0, sep).toString('utf8');
      const statusCode = Number((head.split('\r\n', 1)[0] || '').split(' ')[1] || 0);
      if (statusCode === 101) {
        assert.ok(head.includes(`Sec-WebSocket-Accept: ${expectedAccept}`));
      }
      resolve({ statusCode, socket });
    });
    socket.once('error', reject);
  });
}

describe('@nulweld/server — Batch 7 Verified Review Fixes (H-1..H-3, M-1..M-4, L-1)', () => {
  // ==========================================================================
  // H-1: MetricsModule.forRoot() before OrmModule.forRoot() / forRootAsync()
  // ==========================================================================
  it('H-1: boots cleanly when MetricsModule.forRoot() precedes OrmModule.forRoot() or OrmModule.forRootAsync()', async () => {
    const appSync = await createServer(
      defineModule({
        name: 'MetricsBeforeOrmSyncMod',
        imports: [
          MetricsModule.forRoot({ collectDefaultMetrics: false, public: true }),
          OrmModule.forRoot({ type: 'sqlite', database: ':memory:' }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } }
    );
    try {
      const rendered = appSync.get(MetricsService).render();
      assert.ok(rendered.includes('orm_datasource_up{datasource="default",dialect="sqlite"} 1'));
    } finally {
      await appSync.close();
    }

    const appAsync = await createServer(
      defineModule({
        name: 'MetricsBeforeOrmAsyncMod',
        imports: [
          MetricsModule.forRoot({ collectDefaultMetrics: false, public: true }),
          OrmModule.forRootAsync({
            useFactory: async () => {
              await new Promise((r) => setTimeout(r, 10));
              return { type: 'sqlite', database: ':memory:' };
            },
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } }
    );
    try {
      const rendered = appAsync.get(MetricsService).render();
      assert.ok(rendered.includes('orm_datasource_up{datasource="default",dialect="sqlite"} 1'));
    } finally {
      await appAsync.close();
    }

    const appExplicitNull = await createServer(
      defineModule({
        name: 'MetricsExplicitNullDsMod',
        imports: [
          MetricsModule.forRoot({ collectDefaultMetrics: false, dataSource: null, public: true }),
          OrmModule.forRoot({ type: 'sqlite', database: ':memory:' }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } }
    );
    try {
      const rendered = appExplicitNull.get(MetricsService).render();
      assert.equal(rendered.includes('orm_datasource_up'), false);
    } finally {
      await appExplicitNull.close();
    }
  });

  // ==========================================================================
  // H-2: HTTP/1.1 fast path duplicate-header parity (Authorization, Content-Type, Referer, Proxy-Authorization)
  // ==========================================================================
  it('H-2: maintains 100% duplicate-header parity between Req #1 and Req #2+ before & after ctx.request materialization with zero overhead on clean traffic', async () => {
    const JWT_SECRET = 'h2-dup-header-parity-secret-0123456789';

    const Ctrl = defineController('/h2', {
      setup() {
        return {
          protectedRoute: route.get('/protected', {
            guards: [AuthGuard],
            handler: (ctx) => ({ sub: ctx.user?.sub }),
          }),
          jsonPost: route.post('/json', (ctx) => ({
            body: ctx.body,
            ct: ctx.getHeader('content-type'),
          })),
          inspect: route.get('/inspect', (ctx) => {
            const authBefore = ctx.getHeader('authorization');
            const refBefore = ctx.getHeader('referer');
            const proxyAuthBefore = ctx.getHeader('proxy-authorization');
            const headersMapBefore = {
              authorization: ctx.headers['authorization'],
              referer: ctx.headers['referer'],
              'proxy-authorization': ctx.headers['proxy-authorization'],
            };
            const webReqAllocatedBefore = ctx._webRequest !== null;
            const rawHeadersAllocatedBefore = ctx._rawHeaders !== null;
            // Now materialize ctx.request
            const req = ctx.request;
            const authAfter = ctx.getHeader('authorization');
            const refAfter = ctx.getHeader('referer');
            const proxyAuthAfter = ctx.getHeader('proxy-authorization');
            return {
              authBefore,
              authAfter,
              reqAuth: req.headers.get('authorization'),
              refBefore,
              refAfter,
              reqRef: req.headers.get('referer'),
              proxyAuthBefore,
              proxyAuthAfter,
              reqProxyAuth: req.headers.get('proxy-authorization'),
              headersMapBefore,
              webReqAllocatedBefore,
              rawHeadersAllocatedBefore,
            };
          }),
          cleanFast: route.get('/clean', (ctx) => ({
            auth: ctx.getHeader('authorization'),
            webReqAllocated: ctx._webRequest !== null,
            rawHeadersAllocated: ctx._rawHeaders !== null,
          })),
        };
      },
    });

    const app = await createServer(
      defineModule({
        name: 'H2DupHeadersMod',
        imports: [AuthModule.forRoot({ jwt: { secret: JWT_SECRET } })],
        controllers: [Ctrl],
      }),
      {
        accessLog: false,
        shutdownHooks: false,
        logger: { level: 'silent' },
        bodyOptions: { strictContentType: true, allowedContentTypes: ['application/json'] },
      }
    );
    const jwt = app.get(JwtService);
    const validToken = jwt.sign({ sub: 'alice' });
    const info = await app.listen(0, '127.0.0.1');

    try {
      // 1. Duplicate Authorization header must be rejected (401) on BOTH Req #1 (Web path) and Req #2 (fast path)
      const dupAuthReq = [
        'GET /h2/protected HTTP/1.1',
        `Host: 127.0.0.1:${info.port}`,
        `Authorization: Bearer ${validToken}`,
        'Authorization: Bearer smuggled-second-token',
        'Connection: close',
        '',
        '',
      ].join('\r\n');

      const authR1 = await sendRawHttp(info.port, dupAuthReq);
      assert.equal(authR1.statusCode, 401, 'Req #1 (Web path) must reject duplicate Authorization');
      const authR2 = await sendRawHttp(info.port, dupAuthReq);
      assert.equal(authR2.statusCode, 401, 'Req #2 (fast path) must reject duplicate Authorization identically');

      // Single valid Authorization succeeds on fast path
      const validAuthReq = [
        'GET /h2/protected HTTP/1.1',
        `Host: 127.0.0.1:${info.port}`,
        `Authorization: Bearer ${validToken}`,
        'Connection: close',
        '',
        '',
      ].join('\r\n');
      const authR3 = await sendRawHttp(info.port, validAuthReq);
      assert.equal(authR3.statusCode, 200);
      assert.deepEqual(JSON.parse(authR3.body), { sub: 'alice' });

      // 2. Duplicate Content-Type must be rejected (415) on fast path identically to Web path
      const payload = '{"ok":true}';
      const dupCtReq = [
        'POST /h2/json HTTP/1.1',
        `Host: 127.0.0.1:${info.port}`,
        'Content-Type: application/json',
        'Content-Type: text/plain',
        `Content-Length: ${Buffer.byteLength(payload)}`,
        'Connection: close',
        '',
        payload,
      ].join('\r\n');
      const ctRes = await sendRawHttp(info.port, dupCtReq);
      assert.equal(ctRes.statusCode, 415);

      // 3. Before & after ctx.request materialization: ctx.getHeader(), ctx.headers, and ctx.request.headers are 100% identical
      const dupInspectReq = [
        'GET /h2/inspect HTTP/1.1',
        `Host: 127.0.0.1:${info.port}`,
        'Authorization: Bearer tok-a',
        'Authorization: Bearer tok-b',
        'Referer: https://one.example/a',
        'Referer: https://two.example/b',
        'Proxy-Authorization: Basic aaa',
        'Proxy-Authorization: Basic bbb',
        'Connection: close',
        '',
        '',
      ].join('\r\n');
      const inspRes = await sendRawHttp(info.port, dupInspectReq);
      assert.equal(inspRes.statusCode, 200);
      const insp = JSON.parse(inspRes.body);
      assert.equal(insp.authBefore, 'Bearer tok-a, Bearer tok-b');
      assert.equal(insp.authAfter, insp.authBefore);
      assert.equal(insp.reqAuth, insp.authBefore);
      assert.equal(insp.refBefore, 'https://one.example/a, https://two.example/b');
      assert.equal(insp.refAfter, insp.refBefore);
      assert.equal(insp.reqRef, insp.refBefore);
      assert.equal(insp.proxyAuthBefore, 'Basic aaa, Basic bbb');
      assert.equal(insp.proxyAuthAfter, insp.proxyAuthBefore);
      assert.equal(insp.reqProxyAuth, insp.proxyAuthBefore);
      assert.deepEqual(insp.headersMapBefore, {
        authorization: 'Bearer tok-a, Bearer tok-b',
        referer: 'https://one.example/a, https://two.example/b',
        'proxy-authorization': 'Basic aaa, Basic bbb',
      });
      assert.equal(insp.webReqAllocatedBefore, false);

      // 4. Clean request (no duplicate headers) allocates neither _webRequest nor _rawHeaders
      const cleanReq = [
        'GET /h2/clean HTTP/1.1',
        `Host: 127.0.0.1:${info.port}`,
        'Authorization: Bearer single-tok',
        'Connection: close',
        '',
        '',
      ].join('\r\n');
      const cleanRes = await sendRawHttp(info.port, cleanReq);
      assert.equal(cleanRes.statusCode, 200);
      assert.deepEqual(JSON.parse(cleanRes.body), {
        auth: 'Bearer single-tok',
        webReqAllocated: false,
        rawHeadersAllocated: false,
      });
    } finally {
      await app.close({ drainTimeoutMs: 500 });
    }
  });

  // ==========================================================================
  // H-3: OpenTelemetry bridge low-cardinality http.route + maxSeriesPerMetric cap
  // ==========================================================================
  it('H-3: publishes matched route on nulweld:http:request and bounds OTel Meter cardinality via http.route and maxSeriesPerMetric', async () => {
    assert.throws(() => createOpenTelemetryBridge({ maxSeriesPerMetric: 0 }), RangeError);
    assert.throws(() => createOpenTelemetryBridge({ maxSeriesPerMetric: -3 }), RangeError);

    const spans = [];
    const reqCounterCalls = [];
    const durHistCalls = [];

    const mockTracer = {
      startSpan(name, opts) {
        const rec = { name, attributes: { ...(opts?.attributes || {}) } };
        spans.push(rec);
        return { end() {}, setStatus() {}, recordException() {} };
      },
    };
    const mockMeter = {
      createCounter(name) {
        return {
          add(value, attributes) {
            if (name === 'http.server.requests') {
              reqCounterCalls.push({ value, attributes: { ...(attributes || {}) } });
            }
          },
        };
      },
      createHistogram(name) {
        return {
          record(value, attributes) {
            if (name === 'http.server.request.duration') {
              durHistCalls.push({ value, attributes: { ...(attributes || {}) } });
            }
          },
        };
      },
    };

    const OrdersCtrl = defineController('/orders', {
      setup() {
        return {
          getOne: route.get('/:id', (ctx) => ({ id: ctx.params.id })),
        };
      },
    });
    const app = await createServer(defineModule({ name: 'H3OtelMod', controllers: [OrdersCtrl] }), {
      accessLog: false,
      shutdownHooks: false,
      logger: { level: 'silent' },
    });
    const info = await app.listen(0, '127.0.0.1');

    const rawEvents = [];
    const onRawHttp = (msg) => rawEvents.push(msg);
    diagnostics_channel.subscribe('nulweld:http:request', onRawHttp);

    const bridge = createOpenTelemetryBridge({
      tracer: mockTracer,
      meter: mockMeter,
      channels: ['nulweld:http:request'],
    });

    try {
      // Hit matched route on both Web path (Req #1) and fast path (Req #2..#15) + socketless app.fetch()
      for (let i = 1; i <= 15; i++) {
        const res = await fetch(`${info.url}/orders/${i}`);
        assert.equal(res.status, 200);
      }
      assert.equal((await app.fetch('/orders/999')).status, 200);

      // Flood 30 distinct unmatched 404 paths
      for (let i = 0; i < 30; i++) {
        const res = await fetch(`${info.url}/attacker/random-probe-${i}`);
        assert.equal(res.status, 404);
      }

      // Pipeline emitted route template for matched routes and null for 404s
      const matchedRaw = rawEvents.filter((e) => e.pathname.startsWith('/orders/'));
      assert.equal(matchedRaw.length, 16);
      assert.ok(matchedRaw.every((e) => e.route === '/orders/:id'));
      const unmatchedRaw = rawEvents.filter((e) => e.pathname.startsWith('/attacker/'));
      assert.equal(unmatchedRaw.length, 30);
      assert.ok(unmatchedRaw.every((e) => e.route === null));

      // OTel Meter NEVER emits raw url.path; uses low-cardinality http.route ('/orders/:id' & '__unmatched__')
      assert.equal(reqCounterCalls.length, 46);
      for (const c of reqCounterCalls) {
        assert.equal('url.path' in c.attributes, false, 'OTel HTTP metric must NOT emit unbounded url.path');
        assert.ok(c.attributes['http.route'] === '/orders/:id' || c.attributes['http.route'] === '__unmatched__');
      }
      const distinctCounterSeries = new Set(reqCounterCalls.map((c) => JSON.stringify(c.attributes)));
      assert.equal(distinctCounterSeries.size, 2, '16 matched + 30 random 404s must collapse into 2 metric series');

      const distinctDurSeries = new Set(durHistCalls.map((h) => JSON.stringify(h.attributes)));
      assert.equal(distinctDurSeries.size, 2);
      for (const h of durHistCalls) {
        assert.equal('url.path' in h.attributes, false);
      }

      // Spans still carry url.path AND http.route when matched
      const orderSpan = spans.find((s) => s.attributes['url.path'] === '/orders/1');
      assert.ok(orderSpan);
      assert.equal(orderSpan.name, 'GET /orders/:id');
      assert.equal(orderSpan.attributes['http.route'], '/orders/:id');
    } finally {
      bridge.close();
      diagnostics_channel.unsubscribe('nulweld:http:request', onRawHttp);
      await app.close({ drainTimeoutMs: 500 });
    }

    // Verify hard maxSeriesPerMetric cap collapses overflow even with high-cardinality normalizePath
    const cappedCounterSeries = new Set();
    const cappedDurSeries = new Set();
    let overflowCounterHits = 0;
    let overflowDurHits = 0;
    const cappedBridge = createOpenTelemetryBridge({
      channels: ['nulweld:http:request'],
      normalizePath: (pathname) => pathname, // deliberately unbounded
      maxSeriesPerMetric: 3,
      meter: {
        createCounter() {
          return {
            add(_val, attrs) {
              cappedCounterSeries.add(JSON.stringify(attrs));
              if (attrs['http.route'] === '__overflow__') overflowCounterHits += 1;
            },
          };
        },
        createHistogram() {
          return {
            record(_val, attrs) {
              cappedDurSeries.add(JSON.stringify(attrs));
              if (attrs['http.route'] === '__overflow__') overflowDurHits += 1;
            },
          };
        },
      },
    });
    try {
      const httpCh = diagnostics_channel.channel('nulweld:http:request');
      for (let i = 0; i < 20; i++) {
        httpCh.publish({ method: 'GET', pathname: `/high-card/${i}`, route: null, status: 200, durationMs: 1 });
      }
      assert.equal(cappedCounterSeries.size, 4, 'Must track at most maxSeriesPerMetric (3) + 1 __overflow__ series');
      assert.equal(cappedDurSeries.size, 4);
      assert.equal(overflowCounterHits, 17);
      assert.equal(overflowDurHits, 17);
    } finally {
      cappedBridge.close();
    }
  });

  // ==========================================================================
  // M-1: MetricsService._setupDiagnostics fault isolation + labelNames collision validation
  // ==========================================================================
  it('M-1: rejects labelNames mismatches on metric reuse and isolates diagnostics_channel listener faults without uncaughtException', async () => {
    const reg = new MetricsRegistry();
    const c1 = reg.counter('jobs_total', 'Jobs', { labelNames: ['queue', 'status'] });
    // Compatible reuse (same label set, even reordered) returns same instance
    assert.strictEqual(reg.counter('jobs_total', 'Jobs', { labelNames: ['status', 'queue'] }), c1);
    // Incompatible labelNames throw clearly for counter, gauge, and histogram
    assert.throws(() => reg.counter('jobs_total', 'Jobs', { labelNames: ['queue'] }), /labelNames/);
    assert.throws(() => reg.counter('jobs_total', 'Jobs', { labelNames: ['other', 'status'] }), /labelNames/);
    assert.throws(() => reg.counter('jobs_total', 'Jobs'), /labelNames/);

    const g1 = reg.gauge('temp_gauge', 'Temp');
    assert.strictEqual(reg.gauge('temp_gauge', 'Temp'), g1);
    assert.throws(() => reg.gauge('temp_gauge', 'Temp', { labelNames: ['sensor'] }), /labelNames/);

    const h1 = reg.histogram('dur_seconds', 'Dur', { labelNames: ['op'] });
    assert.strictEqual(reg.histogram('dur_seconds', 'Dur', { labelNames: ['op'] }), h1);
    assert.throws(() => reg.histogram('dur_seconds', 'Dur', { labelNames: ['op', 'code'] }), /labelNames/);
    assert.throws(() => reg.histogram('dur_seconds', 'Dur', { labelNames: ['le'] }), TypeError);

    // Pre-registered conflicting http_requests_total fails fast at MetricsService registration time without leaking subscribers
    const conflictingReg = new MetricsRegistry();
    conflictingReg.counter('nulweld_http_requests_total', 'Custom', { labelNames: ['custom_only'] });
    assert.throws(
      () => new MetricsService({ registry: conflictingReg, collectDefaultMetrics: false, collectDiagnostics: true }),
      /labelNames/
    );
    assert.equal(diagnostics_channel.hasSubscribers('nulweld:http:request'), false);
    assert.equal(diagnostics_channel.hasSubscribers('nulweld:orm:query'), false);
    assert.equal(diagnostics_channel.hasSubscribers('nulweld:ws:message'), false);

    // Hostile diagnostics_channel payloads must NOT crash the process via nextTick uncaughtException
    const uncaught = [];
    const onUncaught = (err) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);

    const svc = new MetricsService({ collectDefaultMetrics: false, collectDiagnostics: true });
    try {
      const httpCh = diagnostics_channel.channel('nulweld:http:request');
      const ormCh = diagnostics_channel.channel('nulweld:orm:query');
      const wsCh = diagnostics_channel.channel('nulweld:ws:message');

      // Throwing getters + Symbol values that throw in String() / toUpperCase()
      httpCh.publish({
        get method() {
          throw new Error('hostile-http-getter');
        },
      });
      httpCh.publish({ method: Symbol('sym'), pathname: '/x', status: 200 });
      ormCh.publish({
        dialect: Symbol('sym'),
        get sql() {
          throw new Error('hostile-orm-getter');
        },
      });
      wsCh.publish({
        get gateway() {
          throw new Error('hostile-ws-getter');
        },
      });

      // Wait a few ticks to verify diagnostics_channel scheduled zero uncaughtExceptions
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(uncaught.length, 0, `Expected 0 uncaughtExceptions, got: ${uncaught.map((e) => e.message).join(', ')}`);

      // Normal events still record cleanly afterward
      httpCh.publish({ method: 'GET', pathname: '/still-alive', status: 200, durationMs: 5 });
      assert.equal(svc.httpRequestsTotal.get({ method: 'GET', path: '/still-alive', status: '200' }), 1);
    } finally {
      svc.close();
      process.off('uncaughtException', onUncaught);
    }
  });

  // ==========================================================================
  // M-2: writeDirectNodeResult invalid status rejection & no stale header leak on fallback error
  // ==========================================================================
  it('M-2: rejects invalid status codes (999/100/600/NaN) and never leaks stale Content-Length/Content-Type onto fallback error responses', async () => {
    let forcePreSendError = false;
    let fallbackMode = '204';

    const Ctrl = defineController('/m2', {
      setup() {
        return {
          warm: route.get('/warm', () => ({ ok: true })),
          badStatus: route.get('/bad/:code', (ctx) => {
            const raw = ctx.params.code;
            ctx.setHeader('X-Handler-Staged', 'must-not-leak');
            ctx.setStatus(raw === 'nan' ? Number.NaN : Number(raw));
            return { payload: 'hello' };
          }),
          abortWrite: route.get('/abort-write', (ctx) => {
            if (forcePreSendError && ctx._nodeRes) {
              const origEnd = ctx._nodeRes.end.bind(ctx._nodeRes);
              ctx._nodeRes.end = function failingEndOnce(...args) {
                ctx._nodeRes.end = origEnd;
                throw new Error('simulated-pre-send-end-failure');
              };
            }
            return { message: 'large-json-payload-with-content-length' };
          }),
        };
      },
    });

    const app = await createServer(defineModule({ name: 'M2StatusAndRollbackMod', controllers: [Ctrl] }), {
      accessLog: false,
      shutdownHooks: false,
      logger: { level: 'silent' },
      exposeInternalErrors: false,
    });
    app.useGlobalFilters((err) => {
      if (err?.message === 'simulated-pre-send-end-failure') {
        if (fallbackMode === '204') {
          return new Response(null, { status: 204 });
        }
        const enc = new TextEncoder();
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(enc.encode('streamed-fallback-error-body'));
              controller.close();
            },
          }),
          { status: 500, headers: { 'x-fallback': 'stream' } }
        );
      }
      return undefined;
    });

    const info = await app.listen(0, '127.0.0.1');
    try {
      // Warmup handshake (Req #1 -> Web path; subsequent -> direct Node fast path)
      assert.equal((await fetch(`${info.url}/m2/warm`)).status, 200);

      // Invalid statuses must NEVER emit HTTP/1.1 999 / 100 / 600 on fast path — must return RFC 9457 500
      for (const badCode of ['999', '100', '600', 'nan', '200.5']) {
        const res = await sendRawHttp(
          info.port,
          `GET /m2/bad/${badCode} HTTP/1.1\r\nHost: 127.0.0.1:${info.port}\r\nConnection: close\r\n\r\n`
        );
        assert.equal(res.statusCode, 500, `Expected 500 for invalid status ${badCode}, got ${res.statusCode}`);
        assert.equal(res.headers['x-handler-staged'], undefined, `Staged handler header leaked for ${badCode}`);
      }

      // Pre-send write failure -> 204 fallback must NOT inherit stale Content-Type or Content-Length
      forcePreSendError = true;
      fallbackMode = '204';
      const r204 = await sendRawHttp(
        info.port,
        `GET /m2/abort-write HTTP/1.1\r\nHost: 127.0.0.1:${info.port}\r\nConnection: close\r\n\r\n`
      );
      assert.equal(r204.statusCode, 204);
      assert.equal(r204.headers['content-type'], undefined, '204 fallback must not inherit stale Content-Type');
      assert.equal(r204.headers['content-length'], undefined, '204 fallback must not inherit stale Content-Length');

      // Pre-send write failure -> streaming fallback (no Content-Length, no Content-Type) must NOT inherit stale JSON headers
      fallbackMode = 'stream';
      const rStream = await fetch(`${info.url}/m2/abort-write`);
      assert.equal(rStream.status, 500);
      assert.equal(rStream.headers.get('x-fallback'), 'stream');
      assert.equal(rStream.headers.get('content-type'), null, 'Streaming fallback must not inherit stale JSON Content-Type');
      assert.equal(rStream.headers.get('content-length'), null, 'Streaming fallback must not inherit stale Content-Length');
      assert.equal(await rStream.text(), 'streamed-fallback-error-body');
    } finally {
      await app.close({ drainTimeoutMs: 500 });
    }
  });

  // ==========================================================================
  // M-3 & M-4: Route Set-Cookie preservation + parseRawQueryFast leading '?' parity
  // ==========================================================================
  it('M-3 & M-4: preserves route Set-Cookie alongside ctx.setCookie() and preserves leading "?" in query keys with % or +', async () => {
    const Ctrl = defineController('/m34', {
      setup() {
        return {
          singleCookie: route.get('/cookie-single', {
            headers: { 'Set-Cookie': 'route_a=1; Path=/' },
            handler: (ctx) => {
              ctx.setCookie('ctx_b', '2', { path: '/' });
              return { ok: true };
            },
          }),
          arrayCookies: route.get('/cookie-array', {
            headers: { 'Set-Cookie': ['r1=a; Path=/', 'r2=b; Path=/'] },
            handler: (ctx) => {
              ctx.setCookie('ctx_c', '3', { path: '/' });
              return { ok: true };
            },
          }),
          queryEcho: route.get('/q', (ctx) => ({
            query: ctx.query,
            urlParams: Object.fromEntries(ctx.url.searchParams.entries()),
          })),
        };
      },
    });
    const app = await createServer(defineModule({ name: 'M34Mod', controllers: [Ctrl] }), {
      accessLog: false,
      shutdownHooks: false,
      logger: { level: 'silent' },
    });
    const info = await app.listen(0, '127.0.0.1');
    try {
      // Req #1 (Web path) and Req #2 (fast path) preserve both route & ctx Set-Cookie
      for (let i = 1; i <= 2; i++) {
        const res = await fetch(`${info.url}/m34/cookie-single`);
        assert.equal(res.status, 200);
        const cookies = res.headers.getSetCookie();
        assert.equal(cookies.length, 2, `Req #${i} expected 2 Set-Cookie headers, got ${JSON.stringify(cookies)}`);
        assert.ok(cookies.some((c) => c.startsWith('route_a=1')));
        assert.ok(cookies.some((c) => c.startsWith('ctx_b=2')));
      }
      // Array route Set-Cookie preserved without mutating route.headers across repeated fast-path requests
      for (let i = 1; i <= 2; i++) {
        const res = await fetch(`${info.url}/m34/cookie-array`);
        assert.equal(res.status, 200);
        const cookies = res.headers.getSetCookie();
        assert.equal(cookies.length, 3, `Array Req #${i} expected 3 Set-Cookie headers, got ${JSON.stringify(cookies)}`);
        assert.ok(cookies.some((c) => c.startsWith('r1=a')));
        assert.ok(cookies.some((c) => c.startsWith('r2=b')));
        assert.ok(cookies.some((c) => c.startsWith('ctx_c=3')));
      }

      // M-4: leading '?' parity across plain, %20, '+', and triple '???' on fast path AND app.fetch()
      const qCases = [
        ['/m34/q??a=1', { '?a': '1' }],
        ['/m34/q??a=1%202', { '?a': '1 2' }],
        ['/m34/q??a=1+2', { '?a': '1 2' }],
        ['/m34/q???k=x%20y', { '??k': 'x y' }],
      ];
      for (const [reqPath, expected] of qCases) {
        const liveBody = await (await fetch(`${info.url}${reqPath}`)).json();
        assert.deepEqual(liveBody.query, expected, `Live fast-path mismatch for ${reqPath}`);
        assert.deepEqual(liveBody.query, liveBody.urlParams, `ctx.query diverged from ctx.url.searchParams for ${reqPath}`);

        const fetchBody = await (await app.fetch(reqPath)).json();
        assert.deepEqual(fetchBody.query, expected, `app.fetch mismatch for ${reqPath}`);
      }
    } finally {
      await app.close({ drainTimeoutMs: 500 });
    }
  });

  // ==========================================================================
  // L-1: Numeric trustProxy hop resolution on csrf() and defineGateway()
  // ==========================================================================
  it('L-1: supports numeric trustProxy hop counts (and falsy <= 0) consistently in csrf() and defineGateway()', async () => {
    // 1. csrf() with trustProxy: 0 / -1 / 1 / 2
    const makeCsrfApp = async (trustProxy) => {
      const Ctrl = defineController('/csrf', {
        setup() {
          return {
            mutate: route.post('/mutate', () => ({ ok: true })),
          };
        },
      });
      const app = await createServer(defineModule({ name: `CsrfTp_${String(trustProxy)}`, controllers: [Ctrl] }), {
        accessLog: false,
        shutdownHooks: false,
        logger: { level: 'silent' },
      });
      app.use(csrf({ trustProxy }));
      return app;
    };

    const app0 = await makeCsrfApp(0);
    const appNeg = await makeCsrfApp(-1);
    const app1 = await makeCsrfApp(1);
    const app2 = await makeCsrfApp(2);

    try {
      // trustProxy: 0 and -1 ignore X-Forwarded-Proto / X-Forwarded-Host
      for (const app of [app0, appNeg]) {
        const res = await app.fetch('/csrf/mutate', {
          method: 'POST',
          headers: {
            host: 'internal.local',
            origin: 'https://app.example',
            'x-forwarded-proto': 'https',
            'x-forwarded-host': 'app.example',
          },
        });
        assert.equal(res.status, 403);
      }

      // trustProxy: 1 trusts rightmost hop only
      assert.equal(
        (
          await app1.fetch('/csrf/mutate', {
            method: 'POST',
            headers: {
              host: 'internal.local',
              origin: 'https://edge.example',
              'x-forwarded-proto': 'http, https',
              'x-forwarded-host': 'spoof.evil, edge.example',
            },
          })
        ).status,
        200
      );
      assert.equal(
        (
          await app1.fetch('/csrf/mutate', {
            method: 'POST',
            headers: {
              host: 'internal.local',
              origin: 'http://spoof.evil',
              'x-forwarded-proto': 'http, https',
              'x-forwarded-host': 'spoof.evil, edge.example',
            },
          })
        ).status,
        403
      );

      // trustProxy: 2 resolves hop index Math.max(0, tokens.length - 2) = index 1 of 3 tokens
      assert.equal(
        (
          await app2.fetch('/csrf/mutate', {
            method: 'POST',
            headers: {
              host: 'internal.local',
              origin: 'https://public.example',
              'x-forwarded-proto': 'http, https, http',
              'x-forwarded-host': 'spoof.evil, public.example, inner-proxy.local',
            },
          })
        ).status,
        200
      );
      // Spoofed leftmost and inner-proxy rightmost both rejected when trustProxy: 2
      assert.equal(
        (
          await app2.fetch('/csrf/mutate', {
            method: 'POST',
            headers: {
              host: 'internal.local',
              origin: 'http://spoof.evil',
              'x-forwarded-proto': 'http, https, http',
              'x-forwarded-host': 'spoof.evil, public.example, inner-proxy.local',
            },
          })
        ).status,
        403
      );
      assert.equal(
        (
          await app2.fetch('/csrf/mutate', {
            method: 'POST',
            headers: {
              host: 'internal.local',
              origin: 'http://inner-proxy.local',
              'x-forwarded-proto': 'http, https, http',
              'x-forwarded-host': 'spoof.evil, public.example, inner-proxy.local',
            },
          })
        ).status,
        403
      );
    } finally {
      await app0.close();
      await appNeg.close();
      await app1.close();
      await app2.close();
    }

    // 2. defineGateway() with numeric trustProxy: 0 / -1 / 1 / 2
    const gw0 = defineGateway('/ws0', { trustProxy: 0 });
    const gwNeg = defineGateway('/wsneg', { trustProxy: -1 });
    const gw1 = defineGateway('/ws1', { trustProxy: 1 });
    const gw2 = defineGateway('/ws2', { trustProxy: 2 });

    const wsApp = await createServer(
      defineModule({ name: 'L1WsTrustProxyMod', gateways: [gw0, gwNeg, gw1, gw2] }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } }
    );
    const wsInfo = await wsApp.listen(0, '127.0.0.1');
    const httpsOrigin = `https://127.0.0.1:${wsInfo.port}`;

    try {
      // trustProxy: 0 and -1 ignore X-Forwarded-Proto: https -> reject https Origin on plain HTTP
      for (const p of ['/ws0', '/wsneg']) {
        const r = await rawWsUpgrade(wsInfo.port, p, {
          Origin: httpsOrigin,
          'X-Forwarded-Proto': 'https',
        });
        assert.equal(r.statusCode, 403, `Expected 403 for ${p} with trustProxy <= 0`);
        r.socket.destroy();
      }

      // trustProxy: 1 trusts rightmost hop -> 'http, https' allows https Origin, 'https, http' rejects
      const r1Ok = await rawWsUpgrade(wsInfo.port, '/ws1', {
        Origin: httpsOrigin,
        'X-Forwarded-Proto': 'http, https',
      });
      assert.equal(r1Ok.statusCode, 101);
      r1Ok.socket.destroy();

      const r1Bad = await rawWsUpgrade(wsInfo.port, '/ws1', {
        Origin: httpsOrigin,
        'X-Forwarded-Proto': 'https, http',
      });
      assert.equal(r1Bad.statusCode, 403);
      r1Bad.socket.destroy();

      // trustProxy: 2 trusts index Math.max(0, 3 - 2) = 1 -> 'http, https, http' allows https Origin, 'https, http, http' rejects
      const r2Ok = await rawWsUpgrade(wsInfo.port, '/ws2', {
        Origin: httpsOrigin,
        'X-Forwarded-Proto': 'http, https, http',
      });
      assert.equal(r2Ok.statusCode, 101);
      r2Ok.socket.destroy();

      const r2Bad = await rawWsUpgrade(wsInfo.port, '/ws2', {
        Origin: httpsOrigin,
        'X-Forwarded-Proto': 'https, http, http',
      });
      assert.equal(r2Bad.statusCode, 403);
      r2Bad.socket.destroy();
    } finally {
      await wsApp.close({ drainTimeoutMs: 500 });
    }
  });
});
