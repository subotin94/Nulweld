// @ts-check
/**
 * Regression & parity tests for the optimized HTTP/1.1 hot path across
 * `NodeHttpAdapter` (`http-adapter.js`), `RequestPipeline` (`pipeline.js`), and `Router` (`router.js`):
 * - Direct fast-path engagement & lazy `ctx.request` / `ctx.url` / `ctx.headers` / `ctx.cookies` / `ctx.signal`
 * - Response serialization parity (JSON, UTF-8 byte length, text, binary, HEAD, 204, Set-Cookie, Vary, explicit Response)
 * - Middleware header mutations (`securityHeaders`, `cors`, `rateLimit`, pre/post-next, path-scoped)
 * - Error handling, prototype pollution, bad Host / forbidden TRACE, and C-1 unread-body closing on fast path
 * - Streaming `ReadableStream` & `sse()` responses + graceful shutdown
 * - HTTP/1.1 keep-alive socket reuse & standalone `NodeHttpAdapter` compatibility
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import diagnostics_channel from 'node:diagnostics_channel';
import {
  NodeHttpAdapter,
  RequestContext,
  Router,
  cors,
  createServer,
  defineController,
  defineModule,
  inject,
  rateLimit,
  route,
  securityHeaders,
  sse,
} from '../../packages/server/index.js';

/**
 * Send a raw TCP HTTP/1.1 payload and wait for socket close or timeout.
 * @param {number} port
 * @param {string} payload
 * @param {number} [timeoutMs]
 * @returns {Promise<{ statusCode: number, raw: string, closedByPeer: boolean }>}
 */
function sendRawTcp(port, payload, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    /** @type {Buffer[]} */
    const chunks = [];
    let closedByPeer = false;
    socket.setTimeout(timeoutMs);
    socket.on('timeout', () => {
      socket.destroy();
      const raw = Buffer.concat(chunks).toString('utf8');
      const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(raw);
      resolve({ statusCode: m ? Number(m[1]) : 0, raw, closedByPeer: false });
    });
    socket.on('error', (err) => {
      if (chunks.length > 0) {
        const raw = Buffer.concat(chunks).toString('utf8');
        const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(raw);
        resolve({ statusCode: m ? Number(m[1]) : 0, raw, closedByPeer: true });
      } else {
        reject(err);
      }
    });
    socket.on('connect', () => socket.write(payload));
    socket.on('data', (c) => chunks.push(c));
    socket.on('end', () => {
      closedByPeer = true;
    });
    socket.on('close', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(raw);
      resolve({ statusCode: m ? Number(m[1]) : 0, raw, closedByPeer });
    });
  });
}

describe('@nulweld/server — HTTP/1.1 Hot-Path Optimizations & Parity', () => {
  it('1. engages zero-Web-Request fast path on requests #2+ and lazily materializes ctx.request, ctx.url, ctx.headers, ctx.cookies, ctx.signal & rawBody identically to app.fetch()', async () => {
    let abortObservedResolve;
    const abortObserved = new Promise((r) => {
      abortObservedResolve = r;
    });
    let slowEnteredResolve;
    const slowEntered = new Promise((r) => {
      slowEnteredResolve = r;
    });

    const ParityCtrl = defineController('/api', {
      setup() {
        const reqCtx = inject(RequestContext);
        return {
          warmup: route.get('/warmup', () => ({ warm: true })),
          fastOnly: route.get('/fast/:id', (ctx) => ({
            id: ctx.params.id,
            q: ctx.query,
            hdr: ctx.getHeader('x-custom'),
            alsReqId: reqCtx.requestId,
            ctxReqId: ctx.requestId,
            webRequestAllocated: ctx._webRequest !== null,
            urlAllocated: ctx._url !== null,
            responseHeadersAllocated: ctx._responseHeaders !== null,
            stateAllocated: ctx._state !== null,
          })),
          lazyReqGet: route.get('/lazy-get', (ctx) => {
            const before = ctx._webRequest !== null;
            const req = ctx.request;
            const after = ctx._webRequest !== null;
            return {
              before,
              after,
              isRequest: req instanceof Request,
              method: req.method,
              url: req.url,
              pathname: ctx.url.pathname,
              search: ctx.url.search,
              xMulti: req.headers.get('x-multi'),
              headersObjCustom: ctx.headers['x-multi'],
              cookieA: ctx.cookies.a,
              cookieB: ctx.cookies.b,
            };
          }),
          lazyReqPost: route.post('/lazy-post', (ctx) => {
            const body = ctx.body;
            const before = ctx._webRequest !== null;
            const req = ctx.request;
            return {
              body,
              before,
              isRequest: req instanceof Request,
              method: req.method,
              ct: req.headers.get('content-type'),
            };
          }),
          rawHook: route.post('/webhook', {
            rawBody: true,
            handler: async (ctx) => ({
              rawUtf8: ctx.rawBody?.toString('utf8'),
              parsed: ctx.body,
              reqText: await ctx.request.text(),
            }),
          }),
          slowAbort: route.get('/slow-abort', (ctx) => {
            slowEnteredResolve();
            return new Promise((resolve) => {
              const t = setTimeout(() => resolve({ aborted: false }), 2500);
              const sig = reqCtx.signal;
              assert.equal(sig, ctx.signal, 'RequestContext.signal must return the same AbortSignal as ctx.signal');
              sig.addEventListener(
                'abort',
                () => {
                  clearTimeout(t);
                  abortObservedResolve(true);
                  resolve({ aborted: true });
                },
                { once: true },
              );
            });
          }),
        };
      },
    });

    const app = await createServer(defineModule({ name: 'HotpathParityMod', controllers: [ParityCtrl] }), {
      logger: { level: 'silent' },
      accessLog: false,
      shutdownHooks: false,
    });
    const info = await app.listen(0, '127.0.0.1');

    try {
      // Request #1 completes handshake; requests #2+ run on direct Node HTTP fast path
      const warmRes = await fetch(`${info.url}/api/warmup`);
      assert.equal(warmRes.status, 200);

      // Fast-path GET without touching ctx.request: zero Web Request / URL / Headers / State Map
      const fastRes = await fetch(`${info.url}/api/fast/77?tag=alpha&tag=beta&empty=`, {
        headers: { 'x-custom': 'fast-ok', 'x-request-id': 'req-fast-77' },
      });
      assert.equal(fastRes.status, 200);
      assert.equal(fastRes.headers.get('x-request-id'), 'req-fast-77');
      const fastJson = await fastRes.json();
      assert.equal(fastJson.id, '77');
      assert.deepEqual(fastJson.q, { tag: ['alpha', 'beta'], empty: '' });
      assert.equal(fastJson.hdr, 'fast-ok');
      assert.equal(fastJson.alsReqId, 'req-fast-77');
      assert.equal(fastJson.ctxReqId, 'req-fast-77');
      assert.equal(fastJson.webRequestAllocated, false, 'Fast path must NOT allocate Web Request when unused');
      assert.equal(fastJson.urlAllocated, false, 'Fast path must NOT allocate URL when unused');
      assert.equal(fastJson.responseHeadersAllocated, false, 'Fast path must NOT allocate responseHeaders when unused');
      assert.equal(fastJson.stateAllocated, false, 'Fast path must NOT allocate state Map when unused');

      // Lazy ctx.request materialization on GET (matches app.fetch parity)
      const lazyGetRes = await fetch(`${info.url}/api/lazy-get?q=hello%20world+1`, {
        headers: { 'x-multi': 'one', cookie: 'a=10; b=two%20words' },
      });
      assert.equal(lazyGetRes.status, 200);
      const lazyGet = await lazyGetRes.json();
      assert.equal(lazyGet.before, false);
      assert.equal(lazyGet.after, true);
      assert.equal(lazyGet.isRequest, true);
      assert.equal(lazyGet.method, 'GET');
      assert.equal(lazyGet.pathname, '/api/lazy-get');
      assert.equal(lazyGet.search, '?q=hello%20world+1');
      assert.equal(lazyGet.xMulti, 'one');
      assert.equal(lazyGet.headersObjCustom, 'one');
      assert.equal(lazyGet.cookieA, '10');
      assert.equal(lazyGet.cookieB, 'two words');

      // Socketless app.fetch() parity check
      const fetchParity = await (
        await app.fetch('/api/lazy-get?q=hello%20world+1', {
          headers: { 'x-multi': 'one', cookie: 'a=10; b=two%20words' },
        })
      ).json();
      assert.equal(fetchParity.isRequest, true);
      assert.equal(fetchParity.xMulti, lazyGet.xMulti);
      assert.equal(fetchParity.cookieA, lazyGet.cookieA);
      assert.equal(fetchParity.cookieB, lazyGet.cookieB);

      // Lazy ctx.request after direct Node JSON body parsing on POST
      const lazyPostRes = await fetch(`${info.url}/api/lazy-post`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ orderId: 99 }),
      });
      assert.equal(lazyPostRes.status, 200);
      const lazyPost = await lazyPostRes.json();
      assert.deepEqual(lazyPost.body, { orderId: 99 });
      assert.equal(lazyPost.before, false, 'JSON POST body must be parsed directly from Node IncomingMessage');
      assert.equal(lazyPost.isRequest, true);
      assert.equal(lazyPost.method, 'POST');
      assert.equal(lazyPost.ct, 'application/json');

      // @RawBodyCapture / rawBody: true on fast path preserves raw bytes, parsed body, and lazy ctx.request.text()
      const webhookBody = '{"event":"paid","amount":1200}';
      const whRes = await fetch(`${info.url}/api/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: webhookBody,
      });
      assert.equal(whRes.status, 200);
      const whJson = await whRes.json();
      assert.equal(whJson.rawUtf8, webhookBody);
      assert.deepEqual(whJson.parsed, { event: 'paid', amount: 1200 });
      assert.equal(whJson.reqText, webhookBody);

      // Lazy ctx.signal / RequestContext.signal aborts on client disconnect on fast path
      const sock = net.connect(info.port, '127.0.0.1', () => {
        sock.write(`GET /api/slow-abort HTTP/1.1\r\nHost: 127.0.0.1:${info.port}\r\n\r\n`);
      });
      await slowEntered;
      sock.destroy();
      const wasAborted = await Promise.race([
        abortObserved,
        new Promise((_, rej) => setTimeout(() => rej(new Error('Timed out waiting for lazy signal abort')), 2000)),
      ]);
      assert.equal(wasAborted, true);
    } finally {
      await app.close({ drainTimeoutMs: 500 });
    }
  });

  it('2. preserves exact response parity (UTF-8 JSON, text, binary, 204, HEAD Content-Length, multi Set-Cookie, Vary merge, explicit Response, diagnostics_channel)', async () => {
    const events = [];
    const onReq = (ev) => events.push(ev);
    diagnostics_channel.subscribe('nulweld:http:request', onReq);

    const RespCtrl = defineController('/resp', {
      setup() {
        return {
          utf8: route.get('/utf8', () => ({ msg: 'héllo 🚀 日本語' })),
          text: route.get('/text', () => 'plain-text-body'),
          bin: route.get('/bin', () => Buffer.from([0xde, 0xad, 0xbe, 0xef])),
          empty: route.get('/empty', { status: 204, handler: () => null }),
          headersAndCookies: route.get('/headers', {
            headers: { 'X-Route-Default': 'from-route', Vary: 'Accept-Encoding' },
            handler: (ctx) => {
              ctx.setHeader('X-Route-Default', 'overridden-by-ctx');
              ctx.setHeader('Vary', 'Origin, Accept-Encoding');
              ctx.setCookie('c1', 'v1', { httpOnly: true });
              ctx.setCookie('c2', 'v2', { sameSite: 'Strict' });
              return { ok: true };
            },
          }),
          explicit: route.get('/explicit', (ctx) => {
            ctx.setHeader('X-Staged', 'merged');
            return new Response('explicit-text', {
              status: 202,
              headers: { 'content-type': 'text/plain', 'x-explicit': '1' },
            });
          }),
        };
      },
    });

    const app = await createServer(defineModule({ name: 'RespParityMod', controllers: [RespCtrl] }), {
      logger: { level: 'silent' },
      accessLog: false,
      shutdownHooks: false,
    });
    const info = await app.listen(0, '127.0.0.1');

    try {
      await fetch(`${info.url}/resp/text`); // warmup handshake

      // Multi-byte UTF-8 JSON exact Content-Length
      const utf8Res = await fetch(`${info.url}/resp/utf8`);
      assert.equal(utf8Res.status, 200);
      const utf8Text = await utf8Res.text();
      assert.equal(Number(utf8Res.headers.get('content-length')), Buffer.byteLength(utf8Text, 'utf8'));
      assert.deepEqual(JSON.parse(utf8Text), { msg: 'héllo 🚀 日本語' });

      // HEAD fallback to GET preserves exact UTF-8 Content-Length with empty body
      const headRes = await fetch(`${info.url}/resp/utf8`, { method: 'HEAD' });
      assert.equal(headRes.status, 200);
      assert.equal(Number(headRes.headers.get('content-length')), Buffer.byteLength(utf8Text, 'utf8'));
      assert.equal(await headRes.text(), '');

      // Text & binary & 204
      const txtRes = await fetch(`${info.url}/resp/text`);
      assert.match(txtRes.headers.get('content-type') || '', /^text\/plain/);
      assert.equal(await txtRes.text(), 'plain-text-body');

      const binRes = await fetch(`${info.url}/resp/bin`);
      assert.equal(binRes.headers.get('content-type'), 'application/octet-stream');
      assert.deepEqual(Buffer.from(await binRes.arrayBuffer()), Buffer.from([0xde, 0xad, 0xbe, 0xef]));

      const emptyRes = await fetch(`${info.url}/resp/empty`);
      assert.equal(emptyRes.status, 204);
      assert.equal(await emptyRes.text(), '');

      // Route header override, Vary deduplication, multi-value Set-Cookie
      const hdrRes = await fetch(`${info.url}/resp/headers`);
      assert.equal(hdrRes.status, 200);
      assert.equal(hdrRes.headers.get('x-route-default'), 'overridden-by-ctx');
      assert.equal(hdrRes.headers.get('vary'), 'Accept-Encoding, Origin');
      const setCookies = hdrRes.headers.getSetCookie();
      assert.equal(setCookies.length, 2);
      assert.ok(setCookies.some((c) => c.startsWith('c1=v1')));
      assert.ok(setCookies.some((c) => c.startsWith('c2=v2')));

      // Explicit Response merges staged ctx headers
      const expRes = await fetch(`${info.url}/resp/explicit`);
      assert.equal(expRes.status, 202);
      assert.equal(expRes.headers.get('x-explicit'), '1');
      assert.equal(expRes.headers.get('x-staged'), 'merged');
      assert.equal(await expRes.text(), 'explicit-text');

      // diagnostics_channel observed live fast-path requests
      assert.ok(events.some((e) => e.pathname === '/resp/utf8' && e.status === 200));
      assert.ok(events.some((e) => e.pathname === '/resp/explicit' && e.status === 202));
    } finally {
      diagnostics_channel.unsubscribe('nulweld:http:request', onReq);
      await app.close({ drainTimeoutMs: 500 });
    }
  });

  it('3. preserves middleware header mutations (securityHeaders, cors, rateLimit, pre/post-next, path-scoped) on live HTTP/1.1 fast path', async () => {
    const MwCtrl = defineController('/', {
      setup() {
        return {
          ok: route.get('/api/ok', () => ({ ok: true })),
          admin: route.get('/admin/data', () => ({ secret: true })),
        };
      },
    });

    const app = await createServer(defineModule({ name: 'MwHotpathMod', controllers: [MwCtrl] }), {
      logger: { level: 'silent' },
      accessLog: false,
      shutdownHooks: false,
    });
    app.use(securityHeaders({ frameOptions: 'DENY' }));
    app.use(cors({ origin: 'https://trusted.example' }));
    app.use(rateLimit({ windowMs: 60_000, limit: 20 }));
    app.use(async (ctx, next) => {
      ctx.setHeader('X-Pre-Mw', 'pre-1');
      const res = await next();
      ctx.setHeader('X-Post-Mw', 'post-1');
      return res;
    });
    app.use(
      async (ctx, next) => {
        ctx.setHeader('X-Admin-Scoped', 'hit');
        return next();
      },
      { path: '/admin/*' },
    );

    const info = await app.listen(0, '127.0.0.1');
    try {
      // Warmup handshake
      await fetch(`${info.url}/api/ok`);

      // Fast-path request #2 with middleware onion
      const res = await fetch(`${info.url}/api/ok`, {
        headers: { origin: 'https://trusted.example' },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('access-control-allow-origin'), 'https://trusted.example');
      assert.equal(res.headers.get('x-pre-mw'), 'pre-1');
      assert.equal(res.headers.get('x-post-mw'), 'post-1');
      assert.equal(res.headers.get('x-admin-scoped'), null);
      assert.ok(res.headers.get('ratelimit-limit'));
      assert.deepEqual(await res.json(), { ok: true });

      // Path-scoped middleware still catches percent-encoded /%61dmin/data on live HTTP/1.1
      const encRes = await sendRawTcp(
        info.port,
        `GET /%61dmin/data HTTP/1.1\r\nHost: 127.0.0.1:${info.port}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(encRes.statusCode, 200);
      assert.match(encRes.raw, /^x-admin-scoped:\s*hit\r?$/im);
    } finally {
      await app.close({ drainTimeoutMs: 500 });
    }
  });

  it('4. preserves error handling, prototype-pollution rejection, protocol validation, and C-1 unread-body closing on fast path (requests #2+)', async () => {
    const ErrCtrl = defineController('/err', {
      setup() {
        return {
          ok: route.get('/ok', () => ({ alive: true })),
          circular: route.get('/circular', () => {
            /** @type {any} */
            const obj = {};
            obj.self = obj;
            return obj;
          }),
          customErr: route.get('/custom', () => {
            const err = new Error('custom-boom');
            /** @type {any} */ (err).code = 'E_CUSTOM';
            throw err;
          }),
          echo: route.post('/echo', ({ body }) => ({ body })),
        };
      },
    });

    const app = await createServer(defineModule({ name: 'ErrHotpathMod', controllers: [ErrCtrl] }), {
      logger: { level: 'silent' },
      accessLog: false,
      shutdownHooks: false,
      exposeInternalErrors: false,
      bodyOptions: { maxBytes: 128 },
    });
    app.useGlobalFilters((err) => {
      if (/** @type {any} */ (err)?.code === 'E_CUSTOM') {
        return { filtered: true };
      }
      return undefined;
    });

    const info = await app.listen(0, '127.0.0.1');
    try {
      // Warmup request #1 so all subsequent error/C-1 checks execute on direct fast path
      assert.equal((await fetch(`${info.url}/err/ok`)).status, 200);

      // 404 & 405 + Allow
      const r404 = await fetch(`${info.url}/err/missing`);
      assert.equal(r404.status, 404);
      const b404 = await r404.json();
      assert.equal(b404.status, 404);
      assert.equal(b404.instance, '/err/missing');

      const r405 = await fetch(`${info.url}/err/ok`, { method: 'DELETE' });
      assert.equal(r405.status, 405);
      assert.ok((r405.headers.get('allow') || '').includes('GET'));

      // Circular JSON return caught cleanly as 500 RFC 9457 (does not hang or crash)
      const rCirc = await fetch(`${info.url}/err/circular`);
      assert.equal(rCirc.status, 500);
      const bCirc = await rCirc.json();
      assert.equal(bCirc.detail, 'Internal Server Error');

      // Custom exception filter returning plain object
      const rCust = await fetch(`${info.url}/err/custom`);
      assert.equal(rCust.status, 200);
      assert.deepEqual(await rCust.json(), { filtered: true });

      // Query & JSON prototype-pollution rejected with 400 on fast path
      assert.equal((await fetch(`${info.url}/err/ok?__proto__[polluted]=1`)).status, 400);
      assert.equal((await fetch(`${info.url}/err/ok?a.constructor.prototype=1`)).status, 400);
      const rProtoJson = await fetch(`${info.url}/err/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"__proto__":{"isAdmin":true}}',
      });
      assert.equal(rProtoJson.status, 400);

      // Bad Host -> 400, forbidden TRACE -> 405 on fast path
      const rBadHost = await sendRawTcp(
        info.port,
        'GET /err/ok HTTP/1.1\r\nHost: bad host@evil\r\nConnection: close\r\n\r\n',
      );
      assert.equal(rBadHost.statusCode, 400);

      const rTrace = await sendRawTcp(
        info.port,
        `TRACE /err/ok HTTP/1.1\r\nHost: 127.0.0.1:${info.port}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(rTrace.statusCode, 405);

      // C-1 on fast path: early 404 with unread partial body closes connection cleanly
      const rEarly404 = await sendRawTcp(
        info.port,
        `POST /err/no-such-route HTTP/1.1\r\nHost: 127.0.0.1:${info.port}\r\nContent-Length: 10000\r\n\r\npartial`,
      );
      assert.equal(rEarly404.statusCode, 404);
      assert.match(rEarly404.raw, /^connection:\s*close\r?$/im);
      assert.equal(rEarly404.closedByPeer, true);

      // C-1 on fast path: mid-stream chunked 413 closes connection cleanly
      const c60 = 'a'.repeat(60);
      const c100 = 'b'.repeat(100);
      const r413 = await sendRawTcp(
        info.port,
        `POST /err/echo HTTP/1.1\r\nHost: 127.0.0.1:${info.port}\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n` +
          `${c60.length.toString(16)}\r\n${c60}\r\n` +
          `${c100.length.toString(16)}\r\n${c100}\r\n`,
      );
      assert.equal(r413.statusCode, 413);
      assert.match(r413.raw, /^connection:\s*close\r?$/im);
      assert.equal(r413.closedByPeer, true);

      // Server remains completely healthy after all error & C-1 probes
      assert.deepEqual(await (await fetch(`${info.url}/err/ok`)).json(), { alive: true });
    } finally {
      await app.close({ drainTimeoutMs: 500 });
    }
  });

  it('5. streams ReadableStream & sse() cleanly on fast path and closes open SSE streams promptly on shutdown', async () => {
    const StreamCtrl = defineController('/stream', {
      setup() {
        return {
          warm: route.get('/warm', () => ({ ok: true })),
          chunks: route.get('/chunks', () => {
            const enc = new TextEncoder();
            return new ReadableStream({
              start(controller) {
                controller.enqueue(enc.encode('chunk-1|'));
                controller.enqueue(enc.encode('chunk-2|'));
                controller.enqueue(enc.encode('chunk-3'));
                controller.close();
              },
            });
          }),
          events: route.get('/events', () =>
            sse(
              async function* () {
                yield { event: 'tick', data: { n: 1 } };
                yield { event: 'tick', data: { n: 2 } };
              },
              { heartbeatMs: 0 },
            ),
          ),
          openSse: route.get('/open-sse', (ctx) =>
            sse(
              async function* () {
                yield { event: 'ready', data: 'connected' };
                await new Promise((resolve) => {
                  if (ctx.signal.aborted) resolve();
                  else ctx.signal.addEventListener('abort', () => resolve(), { once: true });
                });
              },
              { heartbeatMs: 0 },
            ),
          ),
        };
      },
    });

    const app = await createServer(defineModule({ name: 'StreamHotpathMod', controllers: [StreamCtrl] }), {
      logger: { level: 'silent' },
      accessLog: false,
      shutdownHooks: false,
      drainTimeoutMs: 3000,
    });
    const info = await app.listen(0, '127.0.0.1');

    try {
      await fetch(`${info.url}/stream/warm`);

      const chunkRes = await fetch(`${info.url}/stream/chunks`);
      assert.equal(chunkRes.status, 200);
      assert.equal(await chunkRes.text(), 'chunk-1|chunk-2|chunk-3');

      const sseRes = await fetch(`${info.url}/stream/events`);
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.headers.get('content-type') || '', /^text\/event-stream/);
      const sseText = await sseRes.text();
      assert.ok(sseText.includes('event: tick\ndata: {"n":1}'));
      assert.ok(sseText.includes('event: tick\ndata: {"n":2}'));

      // Open SSE connection must be ended immediately by app.close() (not held for 3000ms drainTimeoutMs)
      const openRes = await fetch(`${info.url}/stream/open-sse`);
      const reader = openRes.body.getReader();
      const first = await reader.read();
      assert.ok(new TextDecoder().decode(first.value).includes('connected'));

      const closeStart = performance.now();
      await app.close();
      const closeElapsed = performance.now() - closeStart;
      assert.ok(closeElapsed < 1500, `Expected open SSE shutdown < 1500ms, got ${closeElapsed.toFixed(1)}ms`);
      await reader.cancel().catch(() => {});
    } finally {
      await app.close();
    }
  });

  it('6. reuses a single HTTP/1.1 keep-alive socket across 200 mixed requests, preserves standalone NodeHttpAdapter Web Request contract, and keeps Router static/dynamic/percent precedence exact', async () => {
    // 6a. Router static O(1) vs param vs URLPattern vs wildcard vs percent-encoded static precedence
    const router = new Router();
    router.add('GET', '/users/me', { id: 'static-me' });
    router.add('GET', '/users/:id', { id: 'param-id' });
    router.add('GET', '/items/:num(\\d+)', { id: 'regex-num' });
    router.add('GET', '/items/:slug', { id: 'param-slug' });
    router.add('GET', '/files/*rest', { id: 'wildcard' });

    assert.equal(router.match('GET', '/users/me').route.id, 'static-me');
    assert.equal(router.match('GET', '/users/m%65').route.id, 'static-me');
    const dynUser = router.match('GET', '/users/42');
    assert.equal(dynUser.route.id, 'param-id');
    assert.equal(dynUser.params.id, '42');
    assert.equal(router.match('GET', '/items/123').route.id, 'regex-num');
    assert.equal(router.match('GET', '/items/abc').route.id, 'param-slug');
    assert.equal(router.match('GET', '/files/a/b/c.txt').params.rest, 'a/b/c.txt');

    // 6b. Keep-alive single-socket reuse across 200 mixed GET/query/chunked-POST/CL-POST requests
    const KaCtrl = defineController('/ka', {
      setup() {
        return {
          stat: route.get('/static', ({ query }) => ({ kind: 'static', n: Number(query.n || 0) })),
          item: route.get('/items/:id', ({ params }) => ({ kind: 'item', id: Number(params.id) })),
          post: route.post('/items/:id', ({ params, body }) => ({ kind: 'post', id: Number(params.id), v: body.v })),
        };
      },
    });
    const app = await createServer(defineModule({ name: 'KeepAliveMod', controllers: [KaCtrl] }), {
      logger: { level: 'silent' },
      accessLog: false,
      shutdownHooks: false,
    });
    const info = await app.listen(0, '127.0.0.1');
    let connections = 0;
    info.server.on('connection', () => {
      connections += 1;
    });
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });

    const reqOnce = (method, path, body, includeCL) =>
      new Promise((resolve, reject) => {
        /** @type {Record<string, string | number>} */
        const headers = {};
        if (body !== undefined) {
          headers['content-type'] = 'application/json';
          if (includeCL) headers['content-length'] = Buffer.byteLength(body);
        }
        const req = http.request({ host: '127.0.0.1', port: info.port, method, path, headers, agent }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              connection: res.headers.connection,
              json: JSON.parse(Buffer.concat(chunks).toString('utf8')),
            }),
          );
        });
        req.on('error', reject);
        if (body !== undefined) req.write(body);
        req.end();
      });

    try {
      for (let i = 0; i < 200; i++) {
        const mod = i % 4;
        if (mod === 0) {
          const r = await reqOnce('GET', `/ka/static?n=${i}`);
          assert.equal(r.status, 200);
          assert.equal(r.connection, 'keep-alive');
          assert.deepEqual(r.json, { kind: 'static', n: i });
        } else if (mod === 1) {
          const r = await reqOnce('GET', `/ka/items/${i}`);
          assert.equal(r.status, 200);
          assert.deepEqual(r.json, { kind: 'item', id: i });
        } else if (mod === 2) {
          // Chunked POST (no Content-Length)
          const r = await reqOnce('POST', `/ka/items/${i}`, JSON.stringify({ v: i }), false);
          assert.equal(r.status, 200);
          assert.deepEqual(r.json, { kind: 'post', id: i, v: i });
        } else {
          // Fixed Content-Length POST
          const r = await reqOnce('POST', `/ka/items/${i}`, JSON.stringify({ v: i * 2 }), true);
          assert.equal(r.status, 200);
          assert.deepEqual(r.json, { kind: 'post', id: i, v: i * 2 });
        }
      }
      assert.equal(connections, 1, `Expected all 200 mixed requests to reuse 1 keep-alive TCP socket, got ${connections}`);
    } finally {
      agent.destroy();
      await app.close({ drainTimeoutMs: 500 });
    }

    // 6c. Standalone NodeHttpAdapter custom handler always receives genuine Web Request on every call
    const standalone = new NodeHttpAdapter();
    const seenIsRequest = [];
    const sInfo = await standalone.listen(
      async (req) => {
        seenIsRequest.push(req instanceof Request);
        return new Response(JSON.stringify({ url: req.url }), {
          headers: { 'content-type': 'application/json' },
        });
      },
      { port: 0, host: '127.0.0.1' },
    );
    try {
      for (let i = 0; i < 3; i++) {
        const r = await fetch(`${sInfo.url}/standalone/${i}`);
        assert.equal(r.status, 200);
        const body = await r.json();
        assert.ok(body.url.endsWith(`/standalone/${i}`));
      }
      assert.deepEqual(seenIsRequest, [true, true, true]);
    } finally {
      await standalone.close({ drainTimeoutMs: 500 });
    }
  });
});
