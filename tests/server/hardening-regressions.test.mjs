import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  AuthGuard,
  AuthModule,
  CircularDependencyError,
  CONTROLLER_META,
  HealthModule,
  Injectable,
  JwtService,
  Logger,
  MemoryRateLimitStore,
  NodeHttp2Adapter,
  PasswordService,
  Public,
  RequestContext,
  RequireAnyPermission,
  RequirePermissions,
  RequireRoles,
  ROUTES_META,
  ROUTE_PARAMS_META,
  SchedulerService,
  Scope,
  SsrModule,
  StaticAssetsModule,
  ValidationPipe,
  WS_OPCODES,
  bodyParser,
  computeWebSocketAccept,
  cors,
  createServer,
  createToken,
  defineController,
  defineGateway,
  defineModule,
  encodeWsFrame,
  getNextCronDate,
  inject,
  matchPathPattern,
  normalizeToHttpException,
  parseCronExpression,
  parseRequestBody,
  rateLimit,
  resolveStaticSafePath,
  route,
  serializeCookie,
  sse,
} from '../../packages/server/index.js';
import { IsString, MinLength, s } from '../../packages/schema/index.js';

function rawHttpExchange(port, rawReq) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ port, host: '127.0.0.1' }, () => {
      sock.write(rawReq);
    });
    const chunks = [];
    sock.on('data', (c) => chunks.push(c));
    sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    sock.on('error', reject);
  });
}

function connectCustomWs({ port, path: reqPath = '/ws/test', method = 'GET', headers = {}, includeDefaults = true }) {
  return new Promise((resolve, reject) => {
    const key = headers['Sec-WebSocket-Key'] ?? crypto.randomBytes(16).toString('base64');
    const hdrs = includeDefaults
      ? {
          Host: `127.0.0.1:${port}`,
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13',
          ...headers,
        }
      : { ...headers };

    const socket = net.createConnection({ port, host: '127.0.0.1' }, () => {
      const lines = Object.entries(hdrs)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join('');
      socket.write(`${method} ${reqPath} HTTP/1.1\r\n${lines}\r\n`);
    });

    let handshakeBuf = Buffer.alloc(0);
    let upgraded = false;
    let frameBuf = Buffer.alloc(0);
    const receivedFrames = [];
    const waiters = [];

    function parseServerFrames(chunk) {
      frameBuf = frameBuf.length === 0 ? chunk : Buffer.concat([frameBuf, chunk]);
      while (frameBuf.length >= 2) {
        const opcode = frameBuf[0] & 0x0f;
        let len = frameBuf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (frameBuf.length < 4) return;
          len = frameBuf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (frameBuf.length < 10) return;
          len = Number(frameBuf.readBigUInt64BE(2));
          offset = 10;
        }
        if (frameBuf.length < offset + len) return;
        const payload = frameBuf.subarray(offset, offset + len);
        frameBuf = frameBuf.subarray(offset + len);
        const frame = {
          opcode,
          payload,
          text: opcode === WS_OPCODES.TEXT ? payload.toString('utf8') : null,
          closeCode: opcode === WS_OPCODES.CLOSE && payload.length >= 2 ? payload.readUInt16BE(0) : null,
          closeReason: opcode === WS_OPCODES.CLOSE && payload.length > 2 ? payload.subarray(2) : Buffer.alloc(0),
        };
        if (waiters.length > 0) waiters.shift()(frame);
        else receivedFrames.push(frame);
      }
    }

    socket.on('data', (chunk) => {
      if (!upgraded) {
        handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
        const sep = handshakeBuf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const headerText = handshakeBuf.subarray(0, sep).toString('utf8');
        const rest = handshakeBuf.subarray(sep + 4);
        const statusCode = Number(headerText.split('\r\n', 1)[0].split(' ')[1]);
        upgraded = true;
        if (statusCode !== 101) {
          resolve({ statusCode, headerText, socket });
          return;
        }
        assert.ok(headerText.includes(`Sec-WebSocket-Accept: ${computeWebSocketAccept(key)}`));
        if (rest.length > 0) parseServerFrames(rest);
        resolve({
          statusCode,
          socket,
          sendRaw: (buf) => socket.write(buf),
          nextFrame: (timeoutMs = 2000) => {
            if (receivedFrames.length > 0) return Promise.resolve(receivedFrames.shift());
            return new Promise((res, rej) => {
              const t = setTimeout(() => rej(new Error('Timed out waiting for WS frame')), timeoutMs);
              waiters.push((f) => {
                clearTimeout(t);
                res(f);
              });
            });
          },
          close: () => {
            socket.write(encodeWsFrame(WS_OPCODES.CLOSE, Buffer.from([0x03, 0xe8]), { mask: true }));
            socket.end();
          },
        });
      } else {
        parseServerFrames(chunk);
      }
    });
    socket.once('error', reject);
  });
}

describe('@nulweld/server Hardening & Security Regressions', () => {
  it('1. executes plain-function and arrow-function guards/pipes/interceptors/filters and fails closed on invalid guards', async () => {
    function plainDenyGuard(ctx) {
      return ctx.getHeader('x-key') === 'valid';
    }
    const arrowDenyGuard = (ctx) => ctx.getHeader('x-arrow') === 'ok';
    const undefinedGuard = () => undefined;
    function plainPipe(val) {
      return { ...val, piped: true };
    }
    const arrowInterceptor = async (_ctx, next) => ({ intercepted: true, inner: await next() });
    function plainFilter(err) {
      return { caughtByFnFilter: true, msg: err.message };
    }

    const Ctrl = defineController('/fn-guards', {
      setup() {
        return {
          plain: route.get('/plain', { guards: [plainDenyGuard], handler: () => ({ ok: 'plain' }) }),
          arrow: route.get('/arrow', { guards: [arrowDenyGuard], handler: () => ({ ok: 'arrow' }) }),
          invalidObj: route.get('/invalid-obj', { guards: [/** @type {any} */ ({})], handler: () => ({ leaked: true }) }),
          undefResult: route.get('/undef', { guards: [undefinedGuard], handler: () => ({ leaked: true }) }),
          piped: route.post('/piped', {
            pipes: [plainPipe],
            interceptors: [arrowInterceptor],
            handler: ({ body }) => body,
          }),
          filtered: route.get('/filtered', {
            filters: [plainFilter],
            handler: () => {
              throw new Error('boom-from-handler');
            },
          }),
        };
      },
    });

    const app = await createServer(defineModule({ name: 'FnGuardMod', controllers: [Ctrl] }));
    try {
      assert.equal((await app.fetch('/fn-guards/plain')).status, 403);
      assert.equal((await app.fetch('/fn-guards/plain', { headers: { 'x-key': 'valid' } })).status, 200);

      assert.equal((await app.fetch('/fn-guards/arrow')).status, 403);
      assert.equal((await app.fetch('/fn-guards/arrow', { headers: { 'x-arrow': 'ok' } })).status, 200);

      // Fail closed on invalid guard object & falsy undefined return
      assert.equal((await app.fetch('/fn-guards/invalid-obj')).status, 403);
      assert.equal((await app.fetch('/fn-guards/undef')).status, 403);

      // Plain function pipe + arrow interceptor
      const pipedRes = await app.fetch('/fn-guards/piped', { method: 'POST', json: { a: 1 } });
      assert.equal(pipedRes.status, 200);
      assert.deepEqual(await pipedRes.json(), { intercepted: true, inner: { a: 1, piped: true } });

      // Plain function exception filter
      const filtRes = await app.fetch('/fn-guards/filtered');
      assert.equal(filtRes.status, 200);
      assert.deepEqual(await filtRes.json(), { caughtByFnFilter: true, msg: 'boom-from-handler' });
    } finally {
      await app.close();
    }
  });

  it('2. prevents SSR template replacement-pattern XSS ($&, $\', $`, $$), placeholder hijacking, and undefined state crash', async () => {
    let mode = 'dollar';
    const app = await createServer(
      defineModule({
        name: 'SsrSecMod',
        imports: [
          SsrModule.forRoot({
            render: () => {
              if (mode === 'dollar') {
                return {
                  html: '<p>Price: $& $\' $` $$ <!--ssr-state--> </body></p>',
                  head: '<meta name="x" content="$\' $&">',
                  state: { bio: "x$'y$&z$`w$$" },
                };
              }
              return {
                html: '<p>ok</p>',
                state: () => {},
              };
            },
          }),
        ],
      })
    );
    try {
      const res1 = await app.fetch('/page');
      assert.equal(res1.status, 200);
      const html1 = await res1.text();
      // Literal state preserved without interpreting `$'` to duplicate `</body></html>` inside `<script>`
      // (Note: `&` is escaped to `\u0026` by safeSerializeSsrState)
      assert.ok(html1.includes('window.__NULWELD_SSR_STATE__={"bio":"x$\'y$\\u0026z$`w$$"};'));
      assert.equal((html1.match(/<\/script>/g) || []).length, 1);
      assert.equal((html1.match(/window\.__NULWELD_SSR_STATE__/g) || []).length, 1);
      // htmlBody's literal `<!--ssr-state-->` must NOT have been replaced with stateScript
      assert.ok(html1.includes('<div id="app"><p>Price: $& $\' $` $$ <!--ssr-state--> </body></p></div><script>'));

      // Non-JSON-serializable state (`JSON.stringify` === undefined) does not crash
      mode = 'undef';
      const res2 = await app.fetch('/page');
      assert.equal(res2.status, 200);
      const html2 = await res2.text();
      assert.ok(html2.includes('window.__NULWELD_SSR_STATE__=undefined;'));
    } finally {
      await app.close();
    }
  });

  it('3. enforces AND-across-scopes RBAC constraint groups and accumulates stacked RBAC decorators', async () => {
    const JWT_SECRET = 'rbac-groups-secret-key';

    // 3a. Functional controller: class RequireRoles('ADMIN') + route RequireRoles('SUPERADMIN')
    const FunctionalRbacCtrl = defineController('/rbac/fn', {
      guards: [AuthGuard, RequireRoles('ADMIN')],
      setup() {
        return {
          superOnly: route.get('/super', {
            guards: [RequireRoles('SUPERADMIN')],
            handler: () => ({ ok: 'super' }),
          }),
          anyPerms: route.get('/any-perms', {
            meta: { anyPermissions: ['a', 'b'] },
            guards: [RequireAnyPermission('c', 'd')],
            handler: () => ({ ok: 'any-perms' }),
          }),
        };
      },
    });

    // 3b. Decorated class with class + method RBAC + stacked decorators + bare @Public
    class DecoratedRbacCtrl {
      nuke() { return { ok: 'nuked' }; }
      stackedPerms() { return { ok: 'stacked-perms' }; }
      stackedRoles() { return { ok: 'stacked-roles' }; }
      openBare() { return { ok: 'bare-public' }; }
    }
    DecoratedRbacCtrl[CONTROLLER_META] = { prefix: '/rbac/dec', guards: [AuthGuard] };
    DecoratedRbacCtrl[ROUTES_META] = [
      { method: 'GET', path: '/nuke', propertyKey: 'nuke' },
      { method: 'GET', path: '/stacked-perms', propertyKey: 'stackedPerms' },
      { method: 'GET', path: '/stacked-roles', propertyKey: 'stackedRoles' },
      { method: 'GET', path: '/bare-public', propertyKey: 'openBare' },
    ];
    // Apply decorators directly (bottom-to-top just like TS)
    RequireRoles('ADMIN')(DecoratedRbacCtrl);
    RequireRoles('SUPERADMIN')(DecoratedRbacCtrl.prototype, 'nuke');

    RequirePermissions('p2')(DecoratedRbacCtrl.prototype, 'stackedPerms');
    RequirePermissions('p1')(DecoratedRbacCtrl.prototype, 'stackedPerms');

    RequireRoles('AUDITOR')(DecoratedRbacCtrl.prototype, 'stackedRoles');
    RequireRoles('MANAGER', 'DIRECTOR')(DecoratedRbacCtrl.prototype, 'stackedRoles');

    // Bare @Public on method (no parens)
    Public(DecoratedRbacCtrl.prototype, 'openBare', Object.getOwnPropertyDescriptor(DecoratedRbacCtrl.prototype, 'openBare'));

    const app = await createServer(
      defineModule({
        name: 'RbacGroupsApp',
        imports: [AuthModule.forRoot({ jwt: { algorithm: 'HS256', secret: JWT_SECRET } })],
        controllers: [FunctionalRbacCtrl, DecoratedRbacCtrl],
      })
    );

    const jwt = app.get(JwtService);
    const authHdr = (claims) => ({ authorization: `Bearer ${jwt.sign(claims)}` });

    try {
      // Bare @Public bypasses class-level AuthGuard + RequireRoles('ADMIN')
      assert.equal((await app.fetch('/rbac/dec/bare-public')).status, 200);

      // Class ADMIN + Method SUPERADMIN: ADMIN alone MUST be 403, SUPERADMIN alone MUST be 403, BOTH -> 200
      assert.equal((await app.fetch('/rbac/fn/super', { headers: authHdr({ sub: '1', roles: ['ADMIN'] }) })).status, 403);
      assert.equal((await app.fetch('/rbac/fn/super', { headers: authHdr({ sub: '1', roles: ['SUPERADMIN'] }) })).status, 403);
      assert.equal((await app.fetch('/rbac/fn/super', { headers: authHdr({ sub: '1', roles: ['ADMIN', 'SUPERADMIN'] }) })).status, 200);

      assert.equal((await app.fetch('/rbac/dec/nuke', { headers: authHdr({ sub: '1', roles: ['ADMIN'] }) })).status, 403);
      assert.equal((await app.fetch('/rbac/dec/nuke', { headers: authHdr({ sub: '1', roles: ['SUPERADMIN'] }) })).status, 403);
      assert.equal((await app.fetch('/rbac/dec/nuke', { headers: authHdr({ sub: '1', roles: ['ADMIN', 'SUPERADMIN'] }) })).status, 200);

      // Multiple RequireAnyPermission groups: (a || b) && (c || d)
      assert.equal((await app.fetch('/rbac/fn/any-perms', { headers: authHdr({ sub: '1', roles: ['ADMIN'], permissions: ['a'] }) })).status, 403);
      assert.equal((await app.fetch('/rbac/fn/any-perms', { headers: authHdr({ sub: '1', roles: ['ADMIN'], permissions: ['c'] }) })).status, 403);
      assert.equal((await app.fetch('/rbac/fn/any-perms', { headers: authHdr({ sub: '1', roles: ['ADMIN'], permissions: ['a', 'd'] }) })).status, 200);

      // Stacked @RequirePermissions('p1') + @RequirePermissions('p2') requires BOTH
      assert.equal((await app.fetch('/rbac/dec/stacked-perms', { headers: authHdr({ sub: '1', roles: ['ADMIN'], permissions: ['p1'] }) })).status, 403);
      assert.equal((await app.fetch('/rbac/dec/stacked-perms', { headers: authHdr({ sub: '1', roles: ['ADMIN'], permissions: ['p2'] }) })).status, 403);
      assert.equal((await app.fetch('/rbac/dec/stacked-perms', { headers: authHdr({ sub: '1', roles: ['ADMIN'], permissions: ['p1', 'p2'] }) })).status, 200);

      // Stacked @RequireRoles: class(ADMIN) && method(MANAGER || DIRECTOR) && method(AUDITOR)
      assert.equal((await app.fetch('/rbac/dec/stacked-roles', { headers: authHdr({ sub: '1', roles: ['ADMIN', 'MANAGER'] }) })).status, 403);
      assert.equal((await app.fetch('/rbac/dec/stacked-roles', { headers: authHdr({ sub: '1', roles: ['ADMIN', 'AUDITOR'] }) })).status, 403);
      assert.equal((await app.fetch('/rbac/dec/stacked-roles', { headers: authHdr({ sub: '1', roles: ['ADMIN', 'DIRECTOR', 'AUDITOR'] }) })).status, 200);
    } finally {
      await app.close();
    }
  });

  it('4 & 5 & 6. hardens rateLimit (trustProxy + maxKeys), cors (origin:true+credentials, null, Vary), and parseRequestBody (multipart & allowlist)', async () => {
    // 4a. Bounded MemoryRateLimitStore
    const boundedStore = new MemoryRateLimitStore({ maxKeys: 3, maxKeyLength: 8 });
    try {
      for (let i = 0; i < 20; i++) {
        boundedStore.increment(`key-${i}`, 60_000);
      }
      assert.ok(boundedStore._hits.size <= 3);
      boundedStore.resetKey('aaaaaaaa_1');
      boundedStore.increment('aaaaaaaa_1', 60_000);
      const second = boundedStore.increment('aaaaaaaa_2', 60_000);
      assert.equal(second.count, 2); // truncated to 8 chars -> same key
    } finally {
      boundedStore.close();
    }

    // 4b. rateLimit without trustProxy ignores spoofed X-Forwarded-For
    const PingCtrl = defineController('/rl', {
      setup() {
        return {
          get: route.get('/', () => ({ ok: true })),
          post: route.post('/', ({ body }) => ({ body })),
        };
      },
    });
    const rlStore = new MemoryRateLimitStore();
    const appNoProxy = await createServer(defineModule({ name: 'RlNoProxy', controllers: [PingCtrl] }));
    appNoProxy.use(rateLimit({ windowMs: 10_000, limit: 2, store: rlStore }));
    try {
      assert.equal((await appNoProxy.fetch('/rl', { headers: { 'x-forwarded-for': '1.1.1.1' } })).status, 200);
      assert.equal((await appNoProxy.fetch('/rl', { headers: { 'x-forwarded-for': '2.2.2.2' } })).status, 200);
      // 3rd request from same ctx.ip with rotating X-Forwarded-For MUST be rate limited (429)!
      assert.equal((await appNoProxy.fetch('/rl', { headers: { 'x-forwarded-for': '3.3.3.3' } })).status, 429);
    } finally {
      rlStore.close();
      await appNoProxy.close();
    }

    // 4c. rateLimit with trustProxy: 1 reads X-Forwarded-For from the RIGHT (immune to leftmost spoofing)
    const rlStore2 = new MemoryRateLimitStore();
    const appProxy = await createServer(defineModule({ name: 'RlProxy', controllers: [PingCtrl] }));
    appProxy.use(rateLimit({ windowMs: 10_000, limit: 1, trustProxy: 1, store: rlStore2 }));
    try {
      assert.equal((await appProxy.fetch('/rl', { headers: { 'x-forwarded-for': 'spoof-1, 203.0.113.5' } })).status, 200);
      assert.equal((await appProxy.fetch('/rl', { headers: { 'x-forwarded-for': 'spoof-2, 203.0.113.5' } })).status, 429);
      assert.equal((await appProxy.fetch('/rl', { headers: { 'x-forwarded-for': 'spoof-3, 203.0.113.6' } })).status, 200);
    } finally {
      rlStore2.close();
      await appProxy.close();
    }

    // 5. CORS hardening
    assert.throws(() => cors({ origin: true, credentials: true }), /CORS security violation/);

    const appCors = await createServer(defineModule({ name: 'CorsApp', controllers: [PingCtrl] }));
    appCors.use(cors({ origin: () => '*', credentials: true }));
    try {
      const rStarCb = await appCors.fetch('/rl', { headers: { origin: 'https://evil.example' } });
      assert.equal(rStarCb.headers.get('access-control-allow-origin'), null);
      assert.match(rStarCb.headers.get('vary') || '', /Origin/i);
    } finally {
      await appCors.close();
    }

    const appCorsNull = await createServer(defineModule({ name: 'CorsNullApp', controllers: [PingCtrl] }));
    appCorsNull.use(cors({ origin: /.*/ }));
    try {
      const rNull = await appCorsNull.fetch('/rl', { headers: { origin: 'null' } });
      assert.equal(rNull.headers.get('access-control-allow-origin'), null);
      assert.match(rNull.headers.get('vary') || '', /Origin/i);
    } finally {
      await appCorsNull.close();
    }

    // 6. parseRequestBody multipart bounds, malformed 400, maxMultipartParts, headerless allowedContentTypes
    const fdBig = new FormData();
    fdBig.set('payload', 'x'.repeat(400));
    const reqBigMp = new Request('http://nulweld.local/upload', { method: 'POST', body: fdBig });
    await assert.rejects(() => parseRequestBody(reqBigMp, { maxBytes: 128 }), (err) => err.status === 413);

    const fdMany = new FormData();
    for (let i = 0; i < 6; i++) fdMany.append('item', String(i));
    const reqManyMp = new Request('http://nulweld.local/upload', { method: 'POST', body: fdMany });
    await assert.rejects(() => parseRequestBody(reqManyMp, { maxMultipartParts: 5 }), (err) => err.status === 413);

    const fdOk = new FormData();
    fdOk.append('item', 'a');
    fdOk.append('item', 'b');
    const reqOkMp = new Request('http://nulweld.local/upload', { method: 'POST', body: fdOk });
    assert.deepEqual(await parseRequestBody(reqOkMp, { maxMultipartParts: 5 }), { item: ['a', 'b'] });

    // Malformed multipart -> 400 BadRequestException (NOT 500 TypeError)
    const badMp = new Request('http://nulweld.local/upload', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data' }, // missing boundary!
      body: '--broken',
    });
    await assert.rejects(() => parseRequestBody(badMp), (err) => err.status === 400);

    // Non-empty headerless request rejected with 415 when allowedContentTypes is set
    const appCt = await createServer(defineModule({ name: 'CtApp', controllers: [PingCtrl] }));
    appCt.use(bodyParser({ allowedContentTypes: ['application/json'] }));
    try {
      const noCtWithBody = new Request('http://nulweld.local/rl', {
        method: 'POST',
        body: new Uint8Array([123, 125]),
      });
      // Strip auto-set content-type if any
      noCtWithBody.headers.delete('content-type');
      const r415 = await appCt.fetch(noCtWithBody);
      assert.equal(r415.status, 415);

      // Empty POST without Content-Type still allowed
      const emptyPost = await appCt.fetch('/rl', { method: 'POST' });
      assert.equal(emptyPost.status, 200);
    } finally {
      await appCt.close();
    }
  });

  it('7. hardens WebSocket handshake/Origin/guards-ALS/maxFragments/UTF-8/close-codes and SSE lone-CR/backpressure/prod-redaction', async () => {
    let observedGuardRequestId = null;

    class AlsCheckingGuard {
      reqCtx = inject(RequestContext);
      canActivate() {
        observedGuardRequestId = this.reqCtx.requestId;
        return Boolean(this.reqCtx.requestId);
      }
    }

    function plainWsAllowGuard(ctx) {
      return ctx.query.deny !== '1';
    }
    const arrowWsGuard = (ctx) => ctx.query.arrowDeny !== '1';

    const DefaultOriginGw = defineGateway('/ws/default', {
      guards: [AlsCheckingGuard, plainWsAllowGuard, arrowWsGuard],
      maxPayloadBytes: 256,
      maxFragments: 3,
      heartbeatIntervalMs: 0,
      onMessage(client, data) {
        client.send(`echo:${data}`);
      },
    });

    const StrictOriginGw = defineGateway('/ws/strict', {
      allowedOrigins: ['https://trusted.nulweld.dev'],
      heartbeatIntervalMs: 0,
    });

    const ThrowingOriginGw = defineGateway('/ws/throwing-origin', {
      allowedOrigins: () => {
        throw new Error('origin predicate exploded');
      },
      heartbeatIntervalMs: 0,
    });

    const InvalidGuardGw = defineGateway('/ws/badguard', {
      guards: [/** @type {any} */ ({})],
      heartbeatIntervalMs: 0,
    });

    const app = await createServer(
      defineModule({
        name: 'WsHardeningApp',
        gateways: [DefaultOriginGw, StrictOriginGw, ThrowingOriginGw, InvalidGuardGw],
      })
    );
    const info = await app.listen(0, '127.0.0.1');

    try {
      // Handshake checks: non-GET, missing Connection:Upgrade, missing Version, invalid Key, bad Host
      const rPost = await connectCustomWs({ port: info.port, path: '/ws/default', method: 'POST' });
      assert.equal(rPost.statusCode, 400);
      rPost.socket.destroy();

      // Direct handleUpgrade checks for missing Connection:Upgrade and malformed Host (bypassing Node's own HTTP parser)
      const makeMockSocket = () => {
        const chunks = [];
        return {
          chunks,
          destroyed: false,
          writableLength: 0,
          write(d) { chunks.push(String(d)); },
          destroy() { this.destroyed = true; },
          end() { this.destroyed = true; },
          once() {},
          on() {},
          off() {},
        };
      };
      const noConnSock = makeMockSocket();
      const validKey = crypto.randomBytes(16).toString('base64');
      app.wsServer.handleUpgrade(
        /** @type {any} */ ({
          method: 'GET',
          url: '/ws/default',
          headers: {
            host: '127.0.0.1:3000',
            upgrade: 'websocket',
            connection: 'keep-alive',
            'sec-websocket-key': validKey,
            'sec-websocket-version': '13',
          },
        }),
        /** @type {any} */ (noConnSock),
        Buffer.alloc(0)
      );
      await new Promise((r) => setTimeout(r, 10));
      assert.match(noConnSock.chunks.join(''), /^HTTP\/1\.1 400 Bad Request/);
      assert.equal(noConnSock.destroyed, true);

      const badHostSock = makeMockSocket();
      app.wsServer.handleUpgrade(
        /** @type {any} */ ({
          method: 'GET',
          url: '/ws/default',
          headers: {
            host: 'evil host@bad',
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-key': validKey,
            'sec-websocket-version': '13',
          },
        }),
        /** @type {any} */ (badHostSock),
        Buffer.alloc(0)
      );
      await new Promise((r) => setTimeout(r, 10));
      assert.match(badHostSock.chunks.join(''), /^HTTP\/1\.1 400 Bad Request/);
      assert.equal(badHostSock.destroyed, true);

      const rNoVer = await connectCustomWs({ port: info.port, path: '/ws/default', headers: { 'Sec-WebSocket-Version': null } });
      assert.equal(rNoVer.statusCode, 400);
      rNoVer.socket.destroy();

      const rBadKey = await connectCustomWs({ port: info.port, path: '/ws/default', headers: { 'Sec-WebSocket-Key': 'not-16-bytes' } });
      assert.equal(rBadKey.statusCode, 400);
      rBadKey.socket.destroy();

      // Origin CSWSH defense: default gateway rejects cross-origin & null, allows same-origin
      const rCrossOrigin = await connectCustomWs({ port: info.port, path: '/ws/default', headers: { Origin: 'https://evil.example' } });
      assert.equal(rCrossOrigin.statusCode, 403);
      rCrossOrigin.socket.destroy();

      const rNullOrigin = await connectCustomWs({ port: info.port, path: '/ws/default', headers: { Origin: 'null' } });
      assert.equal(rNullOrigin.statusCode, 403);
      rNullOrigin.socket.destroy();

      // Explicit allowedOrigins
      const rStrictNoOrigin = await connectCustomWs({ port: info.port, path: '/ws/strict' });
      assert.equal(rStrictNoOrigin.statusCode, 403);
      rStrictNoOrigin.socket.destroy();

      const rStrictOk = await connectCustomWs({ port: info.port, path: '/ws/strict', headers: { Origin: 'https://trusted.nulweld.dev' } });
      assert.equal(rStrictOk.statusCode, 101);
      rStrictOk.close();

      // Throwing custom allowedOrigins predicate fails closed with 403 Forbidden
      const rThrowOrigin = await connectCustomWs({ port: info.port, path: '/ws/throwing-origin', headers: { Origin: 'https://trusted.nulweld.dev' } });
      assert.equal(rThrowOrigin.statusCode, 403);
      rThrowOrigin.socket.destroy();

      // Plain/arrow/invalid WS guards
      const rPlainDeny = await connectCustomWs({ port: info.port, path: '/ws/default?deny=1' });
      assert.equal(rPlainDeny.statusCode, 403);
      rPlainDeny.socket.destroy();

      const rArrowDeny = await connectCustomWs({ port: info.port, path: '/ws/default?arrowDeny=1' });
      assert.equal(rArrowDeny.statusCode, 403);
      rArrowDeny.socket.destroy();

      const rInvalidGuard = await connectCustomWs({ port: info.port, path: '/ws/badguard' });
      assert.equal(rInvalidGuard.statusCode, 403);
      rInvalidGuard.socket.destroy();

      // Valid same-origin connection runs guard inside RequestContext ALS & decodes 1-byte chunked frames
      const cOk = await connectCustomWs({
        port: info.port,
        path: '/ws/default',
        headers: { Origin: `http://127.0.0.1:${info.port}`, 'X-Request-Id': 'ws-als-123' },
      });
      assert.equal(cOk.statusCode, 101);
      assert.equal(observedGuardRequestId, 'ws-als-123');

      const framed = encodeWsFrame(WS_OPCODES.TEXT, 'chunked-hello', { mask: true });
      for (let i = 0; i < framed.length; i++) {
        cOk.sendRaw(framed.subarray(i, i + 1));
      }
      const echo = await cOk.nextFrame();
      assert.equal(echo.text, 'echo:chunked-hello');
      cOk.close();

      // Zero-byte continuation flood exceeds maxFragments (3) -> 1009
      const cFrag = await connectCustomWs({ port: info.port, path: '/ws/default' });
      assert.equal(cFrag.statusCode, 101);
      cFrag.sendRaw(encodeWsFrame(WS_OPCODES.TEXT, '', { fin: false, mask: true }));
      cFrag.sendRaw(encodeWsFrame(WS_OPCODES.CONTINUATION, '', { fin: false, mask: true }));
      cFrag.sendRaw(encodeWsFrame(WS_OPCODES.CONTINUATION, '', { fin: false, mask: true }));
      cFrag.sendRaw(encodeWsFrame(WS_OPCODES.CONTINUATION, '', { fin: false, mask: true }));
      const fragClose = await cFrag.nextFrame();
      assert.equal(fragClose.opcode, WS_OPCODES.CLOSE);
      assert.equal(fragClose.closeCode, 1009);
      cFrag.socket.destroy();

      // Invalid UTF-8 in TEXT frame -> 1007
      const cUtf8 = await connectCustomWs({ port: info.port, path: '/ws/default' });
      cUtf8.sendRaw(encodeWsFrame(WS_OPCODES.TEXT, Buffer.from([0xff, 0xfe, 0x80]), { mask: true }));
      const utf8Close = await cUtf8.nextFrame();
      assert.equal(utf8Close.opcode, WS_OPCODES.CLOSE);
      assert.equal(utf8Close.closeCode, 1007);
      cUtf8.socket.destroy();

      // Invalid wire close code (1005) -> 1002
      const cBadClose = await connectCustomWs({ port: info.port, path: '/ws/default' });
      const badCloseBody = Buffer.alloc(2);
      badCloseBody.writeUInt16BE(1005, 0);
      cBadClose.sendRaw(encodeWsFrame(WS_OPCODES.CLOSE, badCloseBody, { mask: true }));
      const badCloseReply = await cBadClose.nextFrame();
      assert.equal(badCloseReply.opcode, WS_OPCODES.CLOSE);
      assert.equal(badCloseReply.closeCode, 1002);
      cBadClose.socket.destroy();

      // Close reason multi-byte UTF-8 truncation preserves valid UTF-8
      const cEmoji = await connectCustomWs({ port: info.port, path: '/ws/default' });
      const gwRuntime = app.wsServer.gateways.find((g) => g.path === '/ws/default');
      const liveClient = [...gwRuntime.clients][gwRuntime.clients.size - 1];
      liveClient.close(1000, '😀'.repeat(40)); // 160 bytes -> must truncate cleanly at 120 bytes (30 emojis)
      const emojiClose = await cEmoji.nextFrame();
      assert.equal(emojiClose.opcode, WS_OPCODES.CLOSE);
      assert.equal(emojiClose.closeCode, 1000);
      assert.ok(emojiClose.closeReason.length <= 123);
      const decodedReason = new TextDecoder('utf-8', { fatal: true }).decode(emojiClose.closeReason);
      assert.equal(decodedReason, '😀'.repeat(30));
      cEmoji.socket.destroy();

      // Write backpressure (`maxBufferedBytes`) closes with 1008 & graceful close(1000) schedules destroy timeout
      let bpDestroyed = false;
      const bpSocket = {
        destroyed: false,
        writableLength: 2048,
        write() {},
        pause() {},
        end(_frame, cb) { if (cb) cb(); },
        destroy() { this.destroyed = true; bpDestroyed = true; },
        once() {},
      };
      const { WebSocketConnection } = await import('../../packages/server/index.js');
      const bpConn = new WebSocketConnection({
        socket: /** @type {any} */ (bpSocket),
        gateway: gwRuntime,
        request: new Request('http://127.0.0.1/ws/default'),
        params: {},
        query: {},
        maxPayloadBytes: 256,
        maxBufferedBytes: 1024,
      });
      bpConn.send('hello');
      assert.equal(bpConn.readyState, 3);
      assert.equal(bpDestroyed, true);

      let graceDestroyed = false;
      const graceSocket = {
        destroyed: false,
        writableLength: 0,
        write() {},
        end() {}, // peer never sends FIN
        destroy() { this.destroyed = true; graceDestroyed = true; },
        once() {},
      };
      const graceConn = new WebSocketConnection({
        socket: /** @type {any} */ (graceSocket),
        gateway: gwRuntime,
        request: new Request('http://127.0.0.1/ws/default'),
        params: {},
        query: {},
        maxPayloadBytes: 256,
      });
      graceConn.close(1000, 'bye', { closeTimeoutMs: 20 });
      await new Promise((r) => setTimeout(r, 45));
      assert.equal(graceDestroyed, true);
    } finally {
      await app.close();
    }

    // SSE: lone \r injection blocked, pull() backpressure, externalSignal listener cleanup, production error redaction
    let producedCount = 0;
    let removedExternalListener = false;
    const extAc = new AbortController();
    const origRemove = extAc.signal.removeEventListener.bind(extAc.signal);
    extAc.signal.removeEventListener = (...args) => {
      removedExternalListener = true;
      return origRemove(...args);
    };
    const sseResp = sse(
      async function* () {
        producedCount++;
        yield { comment: 'c1\revent: evil', data: 'line1\revent: injected\rdata: bad' };
        producedCount++;
        yield 'second';
        producedCount++;
        yield 'third';
      },
      { signal: extAc.signal, heartbeatMs: 0 }
    );
    // Because pull() provides backpressure, generator shouldn't have eagerly exhausted all 3 items yet
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(producedCount <= 2);

    const sseBody = await sseResp.text();
    assert.ok(sseBody.includes(': c1\n: event: evil\n'));
    assert.ok(sseBody.includes('data: line1\ndata: event: injected\ndata: data: bad\n'));
    assert.ok(!sseBody.includes('\r'));
    assert.equal(removedExternalListener, true);

    // Production error redaction in SSE
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const errSse = sse(
        async function* () {
          throw new Error('secret-db-password-leak');
        },
        { heartbeatMs: 0 }
      );
      const errText = await errSse.text();
      assert.ok(!errText.includes('secret-db-password-leak'));
      assert.ok(errText.includes('Stream error'));
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  it('8. detects Scope.REQUEST contagion, circular useExisting aliases, resilient shutdown, and concurrent app.init()', async () => {
    // 8a. Scope.REQUEST injected into SINGLETON fails fast at compile time
    class ReqOnlySvc {}
    Injectable(ReqOnlySvc, { scope: Scope.REQUEST });
    class BadSingleton {
      req = inject(ReqOnlySvc);
    }
    await assert.rejects(
      () => createServer(defineModule({ name: 'ScopeContagion', providers: [ReqOnlySvc, BadSingleton] })),
      /DI Scope Error/
    );

    // 8b. Circular useExisting aliases throw CircularDependencyError (no stack overflow)
    const TOK_A = createToken('ALIAS_A');
    const TOK_B = createToken('ALIAS_B');
    await assert.rejects(
      () =>
        createServer(
          defineModule({
            name: 'AliasCycle',
            providers: [
              { provide: TOK_A, useExisting: TOK_B },
              { provide: TOK_B, useExisting: TOK_A },
            ],
          })
        ),
      (err) => err instanceof CircularDependencyError
    );

    // 8c. Resilient shutdown: throwing onModuleDestroy still runs subsequent providers' onModuleDestroy
    const destroyed = [];
    class HealthySvc {
      onModuleDestroy() { destroyed.push('healthy'); }
    }
    class FailingSvc {
      onModuleDestroy() {
        destroyed.push('failing');
        throw new Error('destroy crash');
      }
    }
    const appShut = await createServer(
      defineModule({ name: 'ResilientShut', providers: [HealthySvc, FailingSvc] }),
      { logger: { level: 'silent' } }
    );
    await appShut.close();
    assert.deepEqual(destroyed, ['failing', 'healthy']);

    // 8d. Concurrent app.fetch() on autoInit:false deduplicates init() via _initPromise
    let factoryCalls = 0;
    const ASYNC_TOK = createToken('ASYNC_INIT');
    const InitCtrl = defineController('/init', {
      setup() {
        const val = inject(ASYNC_TOK);
        return { get: route.get('/', () => ({ val })) };
      },
    });
    const lazyApp = await createServer(
      defineModule({
        name: 'ConcurrentInit',
        controllers: [InitCtrl],
        providers: [
          {
            provide: ASYNC_TOK,
            useFactory: async () => {
              factoryCalls++;
              await new Promise((r) => setTimeout(r, 25));
              return 'ready';
            },
          },
        ],
      }),
      { autoInit: false }
    );
    try {
      const [r1, r2, r3] = await Promise.all([
        lazyApp.fetch('/init'),
        lazyApp.fetch('/init'),
        lazyApp.fetch('/init'),
      ]);
      assert.equal(factoryCalls, 1);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 200);
    } finally {
      await lazyApp.close();
    }
  });

  it('9. fixes StaticAssetsModule/SsrModule double-mount, spaFallback ordering, matchPathPattern /prefix/*, symlink dotfiles, headers, multi-ETag', async (t) => {
    // 9a. matchPathPattern /prefix/* matches both /prefix and /prefix/sub + stateful regex reset
    assert.equal(matchPathPattern('/admin/*', '/admin'), true);
    assert.equal(matchPathPattern('/admin/*', '/admin/'), true);
    assert.equal(matchPathPattern('/admin/*', '/admin/users'), true);
    assert.equal(matchPathPattern('/admin/*', '/admin2'), false);
    const statefulRe = /\/admin/g;
    assert.equal(matchPathPattern(statefulRe, '/admin/a'), true);
    assert.equal(matchPathPattern(statefulRe, '/admin/b'), true);

    // 9b. StaticAssetsModule single registration, spaFallback after next(), custom headers, multi-ETag, symlink/junction escape & dotfile blocking
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-static-hardening-'));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-static-outside-'));
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<html>SPA</html>', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'hello.txt'), 'hello-streamed', 'utf8');
    fs.writeFileSync(path.join(tmpDir, '.hidden'), 'top-secret', 'utf8');
    fs.mkdirSync(path.join(tmpDir, '.secret-dir'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.secret-dir', 'dot-secret.txt'), 'dot-dir-secret', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'outside-secret', 'utf8');

    // Directory symlink / Windows junction escape links (works without Developer Mode / admin on Windows)
    const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(outsideDir, path.join(tmpDir, 'escape-dir'), dirLinkType);
    fs.symlinkSync(path.join(tmpDir, '.secret-dir'), path.join(tmpDir, 'innocent-dir'), dirLinkType);

    let fileSymlinkCreated = false;
    try {
      fs.symlinkSync(path.join(tmpDir, '.hidden'), path.join(tmpDir, 'innocent.txt'));
      fileSymlinkCreated = true;
    } catch (err) {
      t.diagnostic(
        `File symlink creation unavailable (${err?.code || err?.message || err}); verified directory ${dirLinkType} escapes instead`,
      );
    }

    let ssrCallCount = 0;
    const ApiCtrl = defineController('/api', {
      setup() {
        return {
          orders: route.get('/orders', () => ({ orders: [1, 2] })),
        };
      },
    });

    const app = await createServer(
      defineModule({
        name: 'StaticSpaApp',
        controllers: [ApiCtrl],
        imports: [
          StaticAssetsModule.forRoot({
            root: tmpDir,
            spaFallback: true,
            headers: { 'Cache-Control': 'private, max-age=45', 'X-Custom': 'yes' },
          }),
          SsrModule.forRoot({
            path: '/ssr/*',
            render: () => {
              ssrCallCount++;
              return '<p>ssr-once</p>';
            },
          }),
        ],
      })
    );

    try {
      // Exactly 1 middleware per module (no double registration!)
      assert.equal(app.pipeline.middlewares.length, 2);

      // SsrModule runs once per request (and /ssr matches /ssr/*)
      const ssrRes = await app.fetch('/ssr');
      assert.equal(ssrRes.status, 200);
      assert.equal(ssrCallCount, 1);

      // spaFallback does NOT shadow /api/orders!
      const apiRes = await app.fetch('/api/orders');
      assert.equal(apiRes.status, 200);
      assert.deepEqual(await apiRes.json(), { orders: [1, 2] });

      // Unknown extensionless route gets SPA index.html
      const spaRes = await app.fetch('/dashboard/analytics');
      assert.equal(spaRes.status, 200);
      assert.equal(await spaRes.text(), '<html>SPA</html>');

      // Custom Cache-Control preserved + multi-ETag If-None-Match
      const fileRes = await app.fetch('/hello.txt');
      assert.equal(fileRes.status, 200);
      assert.equal(await fileRes.text(), 'hello-streamed');
      assert.equal(fileRes.headers.get('cache-control'), 'private, max-age=45');
      assert.equal(fileRes.headers.get('x-custom'), 'yes');
      const etag = fileRes.headers.get('etag');
      assert.ok(etag);

      const multiEtag = await app.fetch('/hello.txt', {
        headers: { 'if-none-match': `"other-etag", ${etag}` },
      });
      assert.equal(multiEtag.status, 304);

      const starEtag = await app.fetch('/hello.txt', { headers: { 'if-none-match': '*' } });
      assert.equal(starEtag.status, 304);

      // Directory junction / symlink escaping root or targeting hidden dotdir is always blocked
      assert.equal(resolveStaticSafePath(tmpDir, '/escape-dir/secret.txt'), null);
      const escapeDirRes = await app.fetch('/escape-dir/secret.txt');
      assert.equal(escapeDirRes.status, 403);

      assert.equal(resolveStaticSafePath(tmpDir, '/innocent-dir/dot-secret.txt'), null);
      const dotDirRes = await app.fetch('/innocent-dir/dot-secret.txt');
      assert.equal(dotDirRes.status, 403);

      if (fileSymlinkCreated) {
        assert.equal(resolveStaticSafePath(tmpDir, '/innocent.txt'), null);
        const symRes = await app.fetch('/innocent.txt');
        assert.equal(symRes.status, 403);
      }
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('11. hardens crypto, pipeline headers/filters, prod 5xx/health redaction, HTTP/1 & HTTP/2 adapters, scheduler, logger, cookies & ValidationPipe metatype', async () => {
    // 11a. PasswordService strict hex, r/p bounds, OWASP N=65536 support
    const pw = new PasswordService();
    assert.equal(await pw.verify('pass', 'scrypt$16384$8$1$nothex$nothex'), false);
    assert.equal(await pw.verify('pass', 'scrypt$16384$8$1$abc$abcd'), false); // odd hex
    assert.equal(await pw.verify('pass', 'scrypt$16384$8$1$0011$0011'), false); // too short
    assert.equal(await pw.verify('pass', 'scrypt$16384$100$1$' + 'aa'.repeat(16) + '$' + 'bb'.repeat(32)), false); // r > 64
    assert.equal(await pw.verify('pass', 'scrypt$16384$8$50$' + 'aa'.repeat(16) + '$' + 'bb'.repeat(32)), false); // p > 16
    const owaspPw = new PasswordService({ N: 65536, r: 8, p: 1, keyLength: 32 });
    const owaspHash = await owaspPw.hash('StrongPass123!');
    assert.equal(await owaspPw.verify('StrongPass123!', owaspHash), true);

    // 11b. JWT canonical base64url + Ed25519 PEM inference
    const ed = crypto.generateKeyPairSync('ed25519');
    const edPrivPem = ed.privateKey.export({ type: 'pkcs8', format: 'pem' });
    const edPubPem = ed.publicKey.export({ type: 'spki', format: 'pem' });
    const edFromPem = new JwtService({ privateKey: edPrivPem, publicKey: edPubPem });
    assert.equal(edFromPem.algorithm, 'EdDSA');
    const edTok = edFromPem.sign({ sub: 'ed-pem' });
    assert.equal(edFromPem.verify(edTok).sub, 'ed-pem');

    // Malleable non-canonical base64url signature (flipping unused trailing bit) rejected
    const hs = new JwtService({ secret: 'canon-secret' });
    const hsTok = hs.sign({ sub: 'u1' });
    const [hPart, pPart, sPart] = hsTok.split('.');
    // 32-byte HMAC = 43 base64url chars (last char has 2 trailing unused bits)
    const lastCh = sPart[sPart.length - 1];
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const altChar = alphabet[alphabet.indexOf(lastCh) ^ 1];
    const malleableSig = sPart.slice(0, -1) + altChar;
    assert.throws(() => hs.verify(`${hPart}.${pPart}.${malleableSig}`), /Malformed JWT signature|Invalid JWT signature/);

    // 11c. normalizeToResponse honors ctx.setHeader('Content-Type') + post-next() headers + throwing filter caught + X-Request-Id sanitized
    class CreateNoteDto {
      constructor() {
        this.title = '';
      }
    }
    IsString()(CreateNoteDto.prototype, 'title');
    MinLength(3)(CreateNoteDto.prototype, 'title');

    class MetatypeCtrl {
      create(dto) {
        return { isInstance: dto instanceof CreateNoteDto, title: dto.title };
      }
    }
    MetatypeCtrl[CONTROLLER_META] = { prefix: '/notes' };
    MetatypeCtrl[ROUTES_META] = [{ method: 'POST', path: '/', propertyKey: 'create' }];
    MetatypeCtrl[ROUTE_PARAMS_META] = {
      create: [{ index: 0, type: 'body', metatype: CreateNoteDto }],
    };

    const PipeCtrl = defineController('/pipe', {
      setup() {
        return {
          html: route.get('/html', (ctx) => {
            ctx.setHeader('Content-Type', 'text/html; charset=utf-8');
            return '<h1>Hello</h1>';
          }),
          crashFilter: route.get('/crash-filter', {
            filters: [
              () => {
                throw new Error('filter-itself-crashed');
              },
            ],
            handler: () => {
              throw new Error('route-crashed');
            },
          }),
        };
      },
    });

    const pipeApp = await createServer(
      defineModule({ name: 'PipeHardening', controllers: [PipeCtrl, MetatypeCtrl] }),
      { logger: { level: 'silent' }, exposeInternalErrors: false }
    );
    pipeApp.use(async (ctx, next) => {
      const res = await next();
      ctx.setHeader('X-Post-Next', 'applied');
      ctx.setCookie('post_cookie', 'ok');
      return res;
    });
    pipeApp.useGlobalPipes(new ValidationPipe({ forbidNonWhitelisted: true }));

    try {
      const htmlRes = await pipeApp.fetch('/pipe/html', {
        headers: { 'x-request-id': 'bad\x1b[31minjected' },
      });
      assert.equal(htmlRes.status, 200);
      assert.equal(htmlRes.headers.get('content-type'), 'text/html; charset=utf-8');
      assert.equal(htmlRes.headers.get('x-post-next'), 'applied');
      assert.ok(htmlRes.headers.getSetCookie().some((c) => c.startsWith('post_cookie=ok')));
      // Malicious X-Request-Id replaced with a clean UUID
      const rid = htmlRes.headers.get('x-request-id') || '';
      assert.ok(!rid.includes('\x1b') && !rid.includes('injected'));

      // Throwing filter returns clean RFC 9457 500 without crashing or leaking message in prod mode
      const crashRes = await pipeApp.fetch('/pipe/crash-filter');
      assert.equal(crashRes.status, 500);
      const crashBody = await crashRes.json();
      assert.equal(crashBody.detail, 'Internal Server Error');

      // Global ValidationPipe receives metatype from ROUTE_PARAMS_META
      const badNote = await pipeApp.fetch('/notes', { method: 'POST', json: { title: 'Hello', extra: 1 } });
      assert.equal(badNote.status, 400);
      const okNote = await pipeApp.fetch('/notes', { method: 'POST', json: { title: 'Hello' } });
      assert.equal(okNote.status, 200);
      assert.deepEqual(await okNote.json(), { isInstance: true, title: 'Hello' });
    } finally {
      await pipeApp.close();
    }

    // 11d. Production 5xx & /health/ready redaction
    const raw502 = Object.assign(new Error('postgres://admin:pw@internal:5432 failed'), { status: 502 });
    const normProd = normalizeToHttpException(raw502, { exposeInternalErrors: false });
    assert.equal(normProd.status, 502);
    assert.ok(!normProd.detail.includes('postgres://'));

    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const healthApp = await createServer(
      defineModule({
        name: 'ProdHealth',
        imports: [
          HealthModule.forRoot({
            indicators: [{ name: 'db', check: () => { throw new Error('ECONNREFUSED 10.0.0.9:5432'); } }],
          }),
        ],
      })
    );
    try {
      const hRes = await healthApp.fetch('/health/ready');
      assert.equal(hRes.status, 503);
      const hBody = await hRes.json();
      assert.equal(hBody.checks.db.status, 'down');
      assert.equal(hBody.checks.db.error, undefined);
    } finally {
      await healthApp.close();
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }

    // 11e. HTTP/1.1 bad Host -> 400 & post-body disconnect abort; HTTP/2 :authority -> host & te stripped
    let abortedSignal = false;
    let resolveHandlerEntered;
    const handlerEntered = new Promise((resolve) => {
      resolveHandlerEntered = resolve;
    });
    let resolveAbortObserved;
    const abortObserved = new Promise((resolve) => {
      resolveAbortObserved = resolve;
    });
    const waitWithTimeout = (promise, ms, label) => {
      let timer;
      return Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label} (${ms}ms)`)), ms);
        }),
      ]).finally(() => clearTimeout(timer));
    };

    const AdapterCtrl = defineController('/adp', {
      setup() {
        return {
          host: route.get('/host', (ctx) => {
            ctx.setHeader('te', 'trailers');
            return { host: ctx.getHeader('host') };
          }),
          slow: route.get('/slow', (ctx) => {
            resolveHandlerEntered();
            return new Promise((resolve) => {
              const fallbackTimer = setTimeout(() => resolve({ done: true }), 1500);
              ctx.signal.addEventListener(
                'abort',
                () => {
                  clearTimeout(fallbackTimer);
                  abortedSignal = true;
                  resolveAbortObserved();
                  resolve({ aborted: true });
                },
                { once: true },
              );
            });
          }),
        };
      },
    });
    const h1App = await createServer(defineModule({ name: 'H1Adp', controllers: [AdapterCtrl] }));
    const h1Info = await h1App.listen(0, '127.0.0.1');
    try {
      const badHostRaw = await rawHttpExchange(
        h1Info.port,
        'GET /adp/host HTTP/1.1\r\nHost: bad host@evil\r\nConnection: close\r\n\r\n'
      );
      assert.match(badHostRaw, /^HTTP\/1\.1 400 Bad Request/);

      // Post-body disconnect on GET triggers ctx.signal abort (event-driven coordination, no flaky sleeps)
      const abortSock = net.createConnection({ port: h1Info.port, host: '127.0.0.1' }, () => {
        abortSock.write(`GET /adp/slow HTTP/1.1\r\nHost: 127.0.0.1:${h1Info.port}\r\n\r\n`);
      });
      await waitWithTimeout(handlerEntered, 3000, '/adp/slow handler entry');
      abortSock.destroy();
      await waitWithTimeout(abortObserved, 3000, '/adp/slow ctx.signal abort');
      assert.equal(abortedSignal, true);
    } finally {
      await h1App.close();
    }

    const h2App = await createServer(defineModule({ name: 'H2Adp', controllers: [AdapterCtrl] }), {
      adapter: new NodeHttp2Adapter(),
    });
    const h2Info = await h2App.listen(0, '127.0.0.1');
    const h2Client = http2.connect(h2Info.url);
    try {
      const h2Res = await new Promise((resolve, reject) => {
        const req = h2Client.request({ ':path': '/adp/host', ':method': 'GET' });
        let respHeaders = {};
        const chunks = [];
        req.on('response', (hdrs) => { respHeaders = hdrs; });
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => resolve({ headers: respHeaders, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
        req.on('error', reject);
        req.end();
      });
      assert.ok(h2Res.body.host && h2Res.body.host.includes(String(h2Info.port)));
      assert.equal(h2Res.headers.te, undefined);
    } finally {
      h2Client.close();
      await h2App.close();
    }

    // 11f. Scheduler: allowOverlap activeRuns Set, fast impossible cron, 8-year leap span, dayOfWeek step cap
    const t0 = performance.now();
    assert.equal(getNextCronDate('0 0 31 2 *'), null);
    assert.equal(getNextCronDate('0 0 31 4 *'), null);
    const impossibleCronMs = performance.now() - t0;
    assert.ok(
      impossibleCronMs < 500,
      `Expected impossible cron dates to short-circuit quickly (took ${impossibleCronMs.toFixed(1)}ms)`,
    );

    const leap2104 = getNextCronDate('0 0 29 2 *', new Date(2096, 2, 1));
    assert.ok(leap2104);
    assert.equal(leap2104.getFullYear(), 2104);
    assert.equal(leap2104.getMonth(), 1);
    assert.equal(leap2104.getDate(), 29);

    const dowStep = parseCronExpression('0 0 * * 1/2');
    assert.deepEqual([...dowStep.dayOfWeek.values].sort(), [1, 3, 5]);

    const sched = new SchedulerService();
    const releases = [];
    let resolvedRuns = 0;
    sched.addInterval(
      'overlap-job',
      60_000,
      () =>
        new Promise((resolve) => {
          releases.push(() => {
            resolvedRuns++;
            resolve('ok');
          });
        }),
      { allowOverlap: true }
    );
    const run1 = sched.trigger('overlap-job');
    const run2 = sched.trigger('overlap-job');
    assert.equal(sched.listJobs()[0].running, true);
    releases[0]();
    await run1;
    // Run 2 is STILL running!
    assert.equal(sched.listJobs()[0].running, true);
    const stopPromise = sched.stopAll();
    setTimeout(() => releases[1](), 15);
    await stopPromise;
    await run2;
    assert.equal(resolvedRuns, 2);
    assert.equal(sched.listJobs()[0].running, false);

    // 11g. Logger ANSI / CRLF sanitization
    const lines = [];
    const logger = new Logger({ context: 'Test', format: 'pretty', colors: false, write: (l) => lines.push(l) });
    logger.info('hello \x1b[31mRED\x1b[0m\r\nFAKE LINE');
    logger.http({ method: 'GET', path: '/a\x1b[2J\r\n/b', status: 200, durationMs: 1, requestId: 'id\x1b[31m' });
    assert.ok(!lines[0].includes('\x1b'));
    assert.ok(!lines[0].includes('\n'));
    assert.ok(!lines[1].includes('\x1b'));
    assert.ok(!lines[1].includes('\n'));

    // 11h. serializeCookie hardening
    assert.throws(() => serializeCookie('bad;name', '1'), TypeError);
    assert.throws(() => serializeCookie('ok', '1', { path: '/\r\nSet-Cookie: evil=1' }), TypeError);
    assert.throws(() => serializeCookie('ok', '1', { domain: 'a.com; bad' }), TypeError);
    assert.throws(() => serializeCookie('ok', '1', { sameSite: /** @type {any} */ ('Invalid') }), TypeError);
    assert.throws(() => serializeCookie('ok', '1', { sameSite: 'None', secure: false }), TypeError);
    assert.throws(() => serializeCookie('ok', '1', { maxAge: Number.NaN }), TypeError);
    assert.throws(() => serializeCookie('ok', '1', { expires: new Date('invalid') }), TypeError);
    assert.match(serializeCookie('ok', '1', { sameSite: 'None' }), /Secure; SameSite=None/);
  });

  it('12. blocks cross-scheme WS CSWSH (http: -> wss:), HTTP/1.1 absolute-form Host mismatch, and double-validating transforming route body schemas', async () => {
    // 12a. WebSocket CSWSH rejects http:// Origin against TLS-encrypted wss:// socket
    const WsGw = defineGateway('/ws/tls', { heartbeatIntervalMs: 0 });
    const wsApp = await createServer(defineModule({ name: 'WsSchemeApp', gateways: [WsGw] }));
    try {
      const chunks = [];
      const mockTlsSocket = {
        encrypted: true,
        destroyed: false,
        writableLength: 0,
        write(d) { chunks.push(String(d)); },
        destroy() { this.destroyed = true; },
        end() { this.destroyed = true; },
        once() {},
        on() {},
        off() {},
      };
      wsApp.wsServer.handleUpgrade(
        /** @type {any} */ ({
          method: 'GET',
          url: '/ws/tls',
          socket: { encrypted: true },
          headers: {
            host: 'app.example.test',
            origin: 'http://app.example.test',
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-key': crypto.randomBytes(16).toString('base64'),
            'sec-websocket-version': '13',
          },
        }),
        /** @type {any} */ (mockTlsSocket),
        Buffer.alloc(0),
      );
      await new Promise((r) => setTimeout(r, 15));
      assert.match(chunks.join(''), /^HTTP\/1\.1 403 Forbidden/);
    } finally {
      await wsApp.close();
    }

    // 12b. HTTP/1.1 absolute-form req.url with mismatched Host returns 400 Bad Request
    const EchoCtrl = defineController('/echo', {
      setup() {
        return {
          get: route.get('/', (ctx) => ({ origin: ctx.url.origin })),
          postNum: route.post('/num', {
            body: s.object({ count: s.string().transform((v) => Number(v)) }),
            handler: (ctx) => ({ count: ctx.body.count, type: typeof ctx.body.count }),
          }),
        };
      },
    });
    const app = await createServer(defineModule({ name: 'AbsHostApp', controllers: [EchoCtrl] }));
    app.useGlobalPipes(new ValidationPipe());
    const info = await app.listen(0, '127.0.0.1');
    try {
      const mismatchRaw = await rawHttpExchange(
        info.port,
        `GET http://evil.example/echo HTTP/1.1\r\nHost: 127.0.0.1:${info.port}\r\nConnection: close\r\n\r\n`,
      );
      assert.match(mismatchRaw, /^HTTP\/1\.1 400 Bad Request/);

      // 12c. defineController transforming body schema is NOT double-validated by global ValidationPipe
      const numRes = await app.fetch('/echo/num', { method: 'POST', json: { count: '42' } });
      assert.equal(numRes.status, 200);
      assert.deepEqual(await numRes.json(), { count: 42, type: 'number' });
    } finally {
      await app.close();
    }
  });

  it('13. closes HTTP/1.1 keep-alive socket with Connection: close on 413 Payload Too Large [M-1] and blocks percent-encoded middleware bypass [H-1]', async () => {
    const UploadCtrl = defineController('/upload', {
      setup() {
        return {
          post: route.post('/', (ctx) => ({ received: ctx.body })),
        };
      },
    });
    const AdminCtrl = defineController('/admin', {
      setup() {
        return {
          data: route.get('/data', () => ({ ok: true })),
        };
      },
    });

    const app = await createServer(
      defineModule({ name: 'PayloadCloseApp', controllers: [UploadCtrl, AdminCtrl] }),
      { accessLog: false, bodyOptions: { maxBytes: 64 } },
    );
    app.use(
      (ctx) => new Response('blocked-by-admin-mw', { status: 403 }),
      { path: '/admin/*' },
    );

    const info = await app.listen(0, '127.0.0.1');
    try {
      // [H-1] /%61dmin/data MUST NOT bypass `{ path: '/admin/*' }`
      const encodedAdminRes = await app.fetch('/%61dmin/data');
      assert.equal(encodedAdminRes.status, 403);
      assert.equal(await encodedAdminRes.text(), 'blocked-by-admin-mw');

      // [M-1a] Content-Length > maxBytes over keep-alive TCP socket: returns 413 + Connection: close and closes socket cleanly
      const clResult = await new Promise((resolve, reject) => {
        const sock = net.createConnection({ port: info.port, host: '127.0.0.1' }, () => {
          // Intentionally declare 100KB body and send only 512 bytes (unread body remains) with Connection: keep-alive
          sock.write(
            'POST /upload HTTP/1.1\r\n' +
              `Host: 127.0.0.1:${info.port}\r\n` +
              'Content-Type: application/json\r\n' +
              'Content-Length: 100000\r\n' +
              'Connection: keep-alive\r\n\r\n' +
              '{"a":"' + 'x'.repeat(500),
          );
        });
        let raw = '';
        let closed = false;
        const timer = setTimeout(() => {
          sock.destroy();
          resolve({ raw, closed });
        }, 2000);
        sock.on('data', (c) => { raw += c.toString('utf8'); });
        sock.on('close', () => {
          closed = true;
          clearTimeout(timer);
          resolve({ raw, closed });
        });
        sock.on('error', (err) => {
          if (raw) {
            clearTimeout(timer);
            resolve({ raw, closed: true });
          } else {
            clearTimeout(timer);
            reject(err);
          }
        });
      });
      assert.equal(clResult.closed, true, 'Keep-alive socket must close after 413 with unread Content-Length body');
      assert.match(clResult.raw, /^HTTP\/1\.1 413 /);
      assert.match(clResult.raw, /\r\nconnection:\s*close\r\n/i);

      // [M-1b] Chunked body exceeding maxBytes mid-stream: returns 413 + Connection: close and closes socket cleanly
      const chunkedResult = await new Promise((resolve, reject) => {
        const sock = net.createConnection({ port: info.port, host: '127.0.0.1' }, () => {
          const chunk = 'a'.repeat(256);
          sock.write(
            'POST /upload HTTP/1.1\r\n' +
              `Host: 127.0.0.1:${info.port}\r\n` +
              'Content-Type: text/plain\r\n' +
              'Transfer-Encoding: chunked\r\n' +
              'Connection: keep-alive\r\n\r\n' +
              `${chunk.length.toString(16)}\r\n${chunk}\r\n`,
          );
        });
        let raw = '';
        let closed = false;
        const timer = setTimeout(() => {
          sock.destroy();
          resolve({ raw, closed });
        }, 2000);
        sock.on('data', (c) => { raw += c.toString('utf8'); });
        sock.on('close', () => {
          closed = true;
          clearTimeout(timer);
          resolve({ raw, closed });
        });
        sock.on('error', (err) => {
          if (raw) {
            clearTimeout(timer);
            resolve({ raw, closed: true });
          } else {
            clearTimeout(timer);
            reject(err);
          }
        });
      });
      assert.equal(chunkedResult.closed, true, 'Keep-alive socket must close after chunked 413');
      assert.match(chunkedResult.raw, /^HTTP\/1\.1 413 /);
      assert.match(chunkedResult.raw, /\r\nconnection:\s*close\r\n/i);
    } finally {
      await app.close();
    }
  });
});
