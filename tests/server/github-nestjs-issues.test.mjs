import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {
  AuthGuard,
  AuthModule,
  BadRequestException,
  Body,
  CircularDependencyError,
  Controller,
  DefaultValuePipe,
  Get,
  Header,
  Headers as HeadersParam,
  HttpCode,
  Injectable,
  ModuleRef,
  OpenApiModule,
  Param,
  ParseBoolPipe,
  ParseFloatPipe,
  ParseIntPipe,
  Post,
  Public,
  Query,
  Redirect,
  Scope,
  StaticAssetsModule,
  UseFilters,
  UseGuards,
  UseInterceptors,
  UuidPipe,
  WS_OPCODES,
  WebSocketConnection,
  computeWebSocketAccept,
  cors,
  createServer,
  createToken,
  defineController,
  defineGateway,
  defineModule,
  defineService,
  encodeWsFrame,
  forwardRef,
  inject,
  route,
  securityHeaders,
} from '../../packages/server/index.js';
import { createTestingModule } from '../../packages/server/testing.js';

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
    } catch {
      // ignore
    }
  }
});

/**
 * Helper to connect a raw RFC 6455 WebSocket client over TCP so tests can send
 * arbitrary malformed frames (RSV bits, reserved opcodes, MSB=1 64-bit lengths, etc.).
 */
function connectRawWs({ port, path: wsPath, headers = {} }) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.createConnection({ port, host: '127.0.0.1' }, () => {
      const extra = Object.entries(headers)
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join('');
      socket.write(
        `GET ${wsPath} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${key}\r\n` +
          'Sec-WebSocket-Version: 13\r\n' +
          extra +
          '\r\n',
      );
    });

    let handshakeBuf = Buffer.alloc(0);
    let upgraded = false;
    let raw = Buffer.alloc(0);
    const frames = [];
    const waiters = [];

    const pushFrame = (f) => {
      if (waiters.length > 0) waiters.shift()(f);
      else frames.push(f);
    };

    const parseFrames = () => {
      while (raw.length >= 2) {
        const opcode = raw[0] & 0x0f;
        let len = raw[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (raw.length < 4) return;
          len = raw.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (raw.length < 10) return;
          len = Number(raw.readBigUInt64BE(2));
          off = 10;
        }
        if (raw.length < off + len) return;
        const payload = raw.subarray(off, off + len);
        raw = raw.subarray(off + len);
        pushFrame({
          opcode,
          payload,
          text: opcode === WS_OPCODES.TEXT ? payload.toString('utf8') : null,
          closeCode: opcode === WS_OPCODES.CLOSE && payload.length >= 2 ? payload.readUInt16BE(0) : null,
          closeReason: opcode === WS_OPCODES.CLOSE && payload.length > 2 ? payload.subarray(2).toString('utf8') : '',
        });
      }
    };

    socket.on('data', (chunk) => {
      if (!upgraded) {
        handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
        const sep = handshakeBuf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const head = handshakeBuf.subarray(0, sep).toString('latin1');
        const rest = handshakeBuf.subarray(sep + 4);
        upgraded = true;
        const statusCode = Number(head.split(' ')[1]);
        if (statusCode !== 101) {
          resolve({ statusCode, socket });
          return;
        }
        assert.ok(head.includes(computeWebSocketAccept(key)));
        raw = Buffer.from(rest);
        resolve({
          statusCode,
          socket,
          sendRaw: (buf) => socket.write(buf),
          sendText: (text) => socket.write(encodeWsFrame(WS_OPCODES.TEXT, text, { mask: true })),
          nextFrame: (timeoutMs = 2000) =>
            new Promise((res, rej) => {
              if (frames.length > 0) return res(frames.shift());
              const timer = setTimeout(() => rej(new Error('Timed out waiting for WS frame')), timeoutMs);
              waiters.push((f) => {
                clearTimeout(timer);
                res(f);
              });
            }),
        });
        parseFrames();
      } else {
        raw = Buffer.concat([raw, chunk]);
        parseFrames();
      }
    });

    socket.once('error', reject);
  });
}

/** Build a masked client frame with raw header control (for protocol violation tests). */
function buildRawMaskedClientFrame({ fin = true, rsv = 0, opcode, payload = Buffer.alloc(0), rawLenByte = null, extLenBuf = null }) {
  const b0 = (fin ? 0x80 : 0x00) | ((rsv & 0x07) << 4) | (opcode & 0x0f);
  const maskKey = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ maskKey[i & 3];

  if (rawLenByte !== null) {
    return Buffer.concat([Buffer.from([b0, 0x80 | (rawLenByte & 0x7f)]), extLenBuf || Buffer.alloc(0), maskKey, masked]);
  }
  return encodeWsFrame(opcode, payload, { fin, mask: true });
}

// ============================================================================
// 1. NestJS DI, Global Enhancers, Request Scope & Circular Dependencies
// ============================================================================
describe('Upstream NestJS DI, global enhancers & circular dependencies', () => {
  // Refs: nestjs/nest#8805 (guard dependency resolution across module boundaries)
  it('resolves global guards, interceptors, pipes, and filters from root AppModule DI on child routes & 404s (nestjs/nest#8805)', async () => {
    const ROOT_SECRET = createToken('ROOT_SECRET');

    class RootGuard {
      static inject = [ROOT_SECRET];
      constructor(secret) {
        this.secret = secret;
      }
      canActivate(ctx) {
        return ctx.getHeader('x-secret') === this.secret;
      }
    }

    class RootInterceptor {
      static inject = [ROOT_SECRET];
      constructor(secret) {
        this.secret = secret;
      }
      async intercept(ctx, next) {
        const res = await next();
        ctx.setHeader('x-intercepted-by', this.secret);
        return res;
      }
    }

    class RootFilter {
      static inject = [ROOT_SECRET];
      constructor(secret) {
        this.secret = secret;
      }
      catch(err, ctx) {
        const status = err?.status || 500;
        return new Response(
          JSON.stringify({ handledBy: this.secret, status, path: ctx?.pathname }),
          { status, headers: { 'content-type': 'application/json' } },
        );
      }
    }

    // Child feature module intentionally does NOT import ROOT_SECRET or RootGuard/RootFilter
    const ChildController = defineController('/child', {
      setup() {
        return {
          ping: route.get('/ping', () => ({ ok: true })),
        };
      },
    });
    const ChildModule = defineModule({
      name: 'ChildModule',
      controllers: [ChildController],
    });
    const AppModule = defineModule({
      name: 'RootAppModule',
      imports: [ChildModule],
      providers: [
        { provide: ROOT_SECRET, useValue: 'top-secret-42' },
        RootGuard,
        RootInterceptor,
        RootFilter,
      ],
    });

    const app = await createServer(AppModule, {
      accessLog: false,
      shutdownHooks: false,
      logger: { level: 'silent' },
    });
    app.useGlobalGuards(RootGuard);
    app.useGlobalInterceptors(RootInterceptor);
    app.useGlobalFilters(RootFilter);

    try {
      // Denied by RootGuard (resolved from RootAppModule, not ChildModule!) -> caught by RootFilter
      const denied = await app.fetch('/child/ping');
      assert.equal(denied.status, 403);
      assert.deepEqual(await denied.json(), {
        handledBy: 'top-secret-42',
        status: 403,
        path: '/child/ping',
      });

      // Authorized -> passes RootGuard & RootInterceptor on child module route
      const ok = await app.fetch('/child/ping', { headers: { 'x-secret': 'top-secret-42' } });
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get('x-intercepted-by'), 'top-secret-42');
      assert.deepEqual(await ok.json(), { ok: true });

      // 404 Not Found (route === null) -> RootFilter STILL resolves from RootAppModule with DI!
      const missing = await app.fetch('/does-not-exist');
      assert.equal(missing.status, 404);
      assert.deepEqual(await missing.json(), {
        handledBy: 'top-secret-42',
        status: 404,
        path: '/does-not-exist',
      });
    } finally {
      await app.close();
    }

    // Also verify createTestingModule().overrideProvider() is honored for global guards on child routes!
    const testMod = await createTestingModule({
      imports: [ChildModule],
      providers: [{ provide: ROOT_SECRET, useValue: 'real' }, RootGuard],
    })
      .overrideProvider(RootGuard)
      .useValue({ canActivate: () => true })
      .compile();
    testMod.app.useGlobalGuards(RootGuard);
    try {
      const res = await testMod.fetch('/child/ping');
      assert.equal(res.status, 200);
    } finally {
      await testMod.close();
    }
  });

  // Refs: nestjs/nest#18181, nestjs/nest#18172 (async request-scoped providers in guards/interceptors/filters)
  it('supports async REQUEST-scoped providers inside Guards, Interceptors, Pipes, and Filters without sync-factory errors', async () => {
    const ASYNC_REQ_CTX = createToken('ASYNC_REQ_CTX');
    let reqCounter = 0;

    class AsyncReqGuard {
      static inject = [ASYNC_REQ_CTX];
      constructor(reqInfo) {
        this.reqInfo = reqInfo;
      }
      canActivate(ctx) {
        ctx.state.set('guardReqId', this.reqInfo.seq);
        return true;
      }
    }
    Injectable({ scope: Scope.REQUEST })(AsyncReqGuard);

    class AsyncReqInterceptor {
      static inject = [ASYNC_REQ_CTX];
      constructor(reqInfo) {
        this.reqInfo = reqInfo;
      }
      async intercept(ctx, next) {
        const res = await next();
        return { ...res, interceptorSeq: this.reqInfo.seq };
      }
    }
    Injectable({ scope: Scope.REQUEST })(AsyncReqInterceptor);

    class AsyncReqFilter {
      static inject = [ASYNC_REQ_CTX];
      constructor(reqInfo) {
        this.reqInfo = reqInfo;
      }
      catch(err) {
        return new Response(JSON.stringify({ filterSeq: this.reqInfo.seq, msg: err.message }), {
          status: 418,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    Injectable({ scope: Scope.REQUEST })(AsyncReqFilter);

    const Api = defineController('/async-req', {
      guards: [AsyncReqGuard],
      interceptors: [AsyncReqInterceptor],
      filters: [AsyncReqFilter],
      setup() {
        return {
          ok: route.get('/ok', (ctx) => ({ guardSeq: ctx.state.get('guardReqId') })),
          fail: route.get('/fail', () => {
            throw new Error('boom');
          }),
        };
      },
    });

    const AppModule = defineModule({
      name: 'AsyncReqMod',
      controllers: [Api],
      providers: [
        {
          provide: ASYNC_REQ_CTX,
          scope: Scope.REQUEST,
          useFactory: async () => {
            await Promise.resolve();
            return { seq: ++reqCounter };
          },
        },
        AsyncReqGuard,
        AsyncReqInterceptor,
        AsyncReqFilter,
      ],
    });

    const app = await createServer(AppModule, {
      accessLog: false,
      shutdownHooks: false,
      logger: { level: 'silent' },
    });
    try {
      // Guard and Interceptor in the SAME request share the SAME async REQUEST-scoped instance,
      // while concurrent requests get distinct isolated instances!
      const [r1, r2] = await Promise.all([app.fetch('/async-req/ok'), app.fetch('/async-req/ok')]);
      const b1 = await r1.json();
      const b2 = await r2.json();
      assert.equal(b1.guardSeq, b1.interceptorSeq);
      assert.equal(b2.guardSeq, b2.interceptorSeq);
      assert.notEqual(b1.guardSeq, b2.guardSeq);

      const errRes = await app.fetch('/async-req/fail');
      assert.equal(errRes.status, 418);
      const errBody = await errRes.json();
      assert.equal(errBody.msg, 'boom');
      assert.ok(errBody.filterSeq > 0);
    } finally {
      await app.close();
    }
  });

  // Refs: nestjs/nest#17870, nestjs/nest#18181, nestjs/nest#18858
  it('detects 3-way circular dependencies, avoids false cycles on private tokens across modules, preserves forwardRef instanceof, and resolves mutual module re-exports', async () => {
    // 1. 3-way circular custom provider cycle MUST throw CircularDependencyError (nestjs/nest#17870)
    const A = createToken('CycleA');
    const B = createToken('CycleB');
    const C = createToken('CycleC');
    const CycleMod = defineModule({
      name: 'Cycle3Mod',
      providers: [
        { provide: A, inject: [B], useFactory: (b) => ({ b }) },
        { provide: B, inject: [C], useFactory: (c) => ({ c }) },
        { provide: C, inject: [A], useFactory: (a) => ({ a }) },
      ],
    });
    await assert.rejects(
      () => createServer(CycleMod, { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } }),
      (err) => err instanceof CircularDependencyError && err.cycle.length >= 4,
    );

    // 2. Distinct modules sharing the same private LOCAL_TOKEN must NOT trigger false CircularDependencyError
    const SHARED_PRIVATE_TOKEN = createToken('LOCAL_CONFIG');
    const SVC_B = createToken('SVC_B');
    const ModB = defineModule({
      name: 'ModB',
      providers: [
        { provide: SHARED_PRIVATE_TOKEN, useValue: { origin: 'B' } },
        { provide: SVC_B, inject: [SHARED_PRIVATE_TOKEN], useFactory: (cfg) => ({ fromB: cfg.origin }) },
      ],
      exports: [SVC_B],
    });
    const ModA = defineModule({
      name: 'ModA',
      imports: [ModB],
      providers: [
        { provide: SHARED_PRIVATE_TOKEN, inject: [SVC_B], useFactory: (svcB) => ({ origin: 'A', dep: svcB.fromB }) },
      ],
      exports: [SHARED_PRIVATE_TOKEN],
    });
    const appPriv = await createServer(ModA, { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } });
    try {
      assert.deepEqual(appPriv.get(SHARED_PRIVATE_TOKEN), { origin: 'A', dep: 'B' });
    } finally {
      await appPriv.close();
    }

    // 3. forwardRef() proxy supports `instanceof` after initialization (nestjs/nest#18858)
    class Alpha {
      static inject = [forwardRef(() => Beta)];
      constructor(beta) {
        this.beta = beta;
      }
      who() {
        return 'alpha';
      }
    }
    class Beta {
      static inject = [forwardRef(() => Alpha)];
      constructor(alpha) {
        this.alpha = alpha;
      }
      who() {
        return 'beta';
      }
    }
    const FwdApp = await createServer(
      defineModule({ name: 'FwdMod', providers: [Alpha, Beta] }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );
    try {
      const alpha = FwdApp.get(Alpha);
      const beta = FwdApp.get(Beta);
      assert.equal(beta.alpha instanceof Alpha, true);
      assert.equal(alpha.beta instanceof Beta, true);
      assert.equal(beta.alpha.who(), 'alpha');
    } finally {
      await FwdApp.close();
    }

    // 4. Mutual re-export module cycle preserves all exports regardless of import order
    const TOK_M1 = createToken('TOK_M1');
    const TOK_M2 = createToken('TOK_M2');
    let M1;
    let M2;
    M1 = defineModule({
      name: 'MutualM1',
      imports: [forwardRef(() => M2)],
      providers: [{ provide: TOK_M1, useValue: 'from-m1' }],
      exports: [TOK_M1, forwardRef(() => M2)],
    });
    M2 = defineModule({
      name: 'MutualM2',
      imports: [forwardRef(() => M1)],
      providers: [{ provide: TOK_M2, useValue: 'from-m2' }],
      exports: [TOK_M2, forwardRef(() => M1)],
    });
    const ConsumerCtrl = defineController('/mutual', {
      setup() {
        const v1 = inject(TOK_M1);
        const v2 = inject(TOK_M2);
        return { get: route.get('/', () => ({ v1, v2 })) };
      },
    });
    const ConsumerMod = defineModule({
      name: 'ConsumerMod',
      imports: [M2],
      controllers: [ConsumerCtrl],
    });
    const mutApp = await createServer(ConsumerMod, { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } });
    try {
      const res = await mutApp.fetch('/mutual');
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { v1: 'from-m1', v2: 'from-m2' });
    } finally {
      await mutApp.close();
    }

    // 5. One-sided forwardRef between cyclic REQUEST-scoped providers settles cleanly without hanging (nestjs/nest#18181)
    const REQ_A = createToken('REQ_A');
    const REQ_B = createToken('REQ_B');
    const ReqCycleMod = defineModule({
      name: 'ReqCycleMod',
      providers: [
        { provide: REQ_A, scope: Scope.REQUEST, inject: [REQ_B], useFactory: (b) => ({ name: 'A', b }) },
        { provide: REQ_B, scope: Scope.REQUEST, inject: [forwardRef(() => REQ_A)], useFactory: (a) => ({ name: 'B', a }) },
      ],
    });
    const reqApp = await createServer(ReqCycleMod, { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } });
    try {
      await reqApp.container.requestContext.run({ requestId: 'req-cyc-1' }, async () => {
        const modRef = reqApp.get(ModuleRef);
        const a = await modRef.resolve(REQ_A);
        assert.equal(a.name, 'A');
        assert.equal(a.b.name, 'B');
        assert.equal(a.b.a.name, 'A');
      });
    } finally {
      await reqApp.close();
    }
  });
});

// ============================================================================
// 2. Pipes, Param Prototype Isolation, @Redirect & @Header Hardening
// ============================================================================
describe('Upstream NestJS & Express pipes, params, @Redirect & @Header edge cases', () => {
  // Refs: nestjs/nest#5036, nestjs/nest#5748, expressjs/express#7660
  it('hardens ParseFloatPipe, DefaultValuePipe(NaN), own-property @Query/@Body extraction, @Redirect status validation order, and @Header CRLF rejection', async () => {
    // 1. ParseFloatPipe rejects whitespace, booleans, arrays, hex/octal/binary literals, NaN, Infinity
    const floatPipe = new ParseFloatPipe();
    assert.equal(floatPipe.transform('3.14'), 3.14);
    assert.equal(floatPipe.transform(' -0.5e2 '), -50);
    assert.equal(floatPipe.transform(42), 42);
    for (const bad of ['   ', '', true, false, [], {}, '0x10', '0b11', '0o10', 'Infinity', '-Infinity', 'NaN', '12px', null, undefined]) {
      assert.throws(() => floatPipe.transform(bad, { data: 'price' }), BadRequestException, `Expected ParseFloatPipe to reject ${JSON.stringify(bad)}`);
    }

    // 2. DefaultValuePipe handles NaN (nestjs/nest#5036) while preserving 0 and false
    const defPipe = new DefaultValuePipe(10);
    assert.equal(defPipe.transform(undefined), 10);
    assert.equal(defPipe.transform(null), 10);
    assert.equal(defPipe.transform(''), 10);
    assert.equal(defPipe.transform(Number.NaN), 10);
    assert.equal(defPipe.transform(0), 0);
    assert.equal(defPipe.transform(false), false);

    // 3. @Header() rejects CRLF / NUL / invalid header names immediately
    assert.throws(() => Header('X-Test', 'ok\r\nSet-Cookie: a=1'), TypeError);
    assert.throws(() => Header('X-Test', 'ok\nInjected: 1'), TypeError);
    assert.throws(() => Header('X-Test', 'ok\0bad'), TypeError);
    assert.throws(() => Header('Invalid Header', 'ok'), TypeError);

    // 4. @Query('toString') / @Body('valueOf') must NOT leak Object.prototype methods,
    //    and @Redirect() with invalid status MUST NOT leak Location header onto 500 error (expressjs/express#7660)
    class EdgeCtrl {
      protoQuery(toStr, valOf) {
        return { toStrType: typeof toStr, valOfType: typeof valOf };
      }
      badRedirect() {
        return { url: '/secret-next', statusCode: 200 };
      }
      goodRedirect() {
        return { url: '/ok-next', statusCode: 301 };
      }
    }
    Controller('/edge')(EdgeCtrl);
    Post('/proto')(EdgeCtrl.prototype, 'protoQuery', Object.getOwnPropertyDescriptor(EdgeCtrl.prototype, 'protoQuery'));
    Query('toString')(EdgeCtrl.prototype, 'protoQuery', 0);
    Body('valueOf')(EdgeCtrl.prototype, 'protoQuery', 1);

    Get('/bad-redir')(EdgeCtrl.prototype, 'badRedirect', Object.getOwnPropertyDescriptor(EdgeCtrl.prototype, 'badRedirect'));
    Redirect('/fallback', 302)(EdgeCtrl.prototype, 'badRedirect', Object.getOwnPropertyDescriptor(EdgeCtrl.prototype, 'badRedirect'));

    Get('/good-redir')(EdgeCtrl.prototype, 'goodRedirect', Object.getOwnPropertyDescriptor(EdgeCtrl.prototype, 'goodRedirect'));
    Redirect('/fallback', 302)(EdgeCtrl.prototype, 'goodRedirect', Object.getOwnPropertyDescriptor(EdgeCtrl.prototype, 'goodRedirect'));

    const app = await createServer(
      defineModule({ name: 'EdgeMod', controllers: [EdgeCtrl] }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );
    try {
      const protoRes = await app.fetch('/edge/proto?other=1', { method: 'POST', json: { a: 1 } });
      assert.equal(protoRes.status, 200);
      assert.deepEqual(await protoRes.json(), { toStrType: 'undefined', valOfType: 'undefined' });

      // expressjs/express#7660: invalid statusCode 200 throws RangeError -> 500 WITHOUT leaked Location header!
      const badRedirRes = await app.fetch('/edge/bad-redir');
      assert.equal(badRedirRes.status, 500);
      assert.equal(badRedirRes.headers.get('location'), null);

      const goodRedirRes = await app.fetch('/edge/good-redir');
      assert.equal(goodRedirRes.status, 301);
      assert.equal(goodRedirRes.headers.get('location'), '/ok-next');
    } finally {
      await app.close();
    }
  });
});

// ============================================================================
// 3. Fastify & Express Router / Error / Content-Length / CORS Hardening
// ============================================================================
describe('Upstream Fastify & Express routing, error, Content-Length & CORS issues', () => {
  // Refs: fastify/fastify#7410 (error with throwing status/message/headers getter)
  it('survives thrown errors whose status/message/name/headers getters throw (fastify/fastify#7410)', async () => {
    const Ctrl = defineController('/err', {
      setup() {
        return {
          hostile: route.get('/hostile', () => {
            const err = new Error('hidden');
            Object.defineProperty(err, 'status', {
              get() {
                throw new Error('status getter boom');
              },
            });
            Object.defineProperty(err, 'message', {
              get() {
                throw new Error('message getter boom');
              },
            });
            Object.defineProperty(err, 'headers', {
              get() {
                throw new Error('headers getter boom');
              },
            });
            throw err;
          }),
        };
      },
    });

    for (const errorFormat of ['problem', 'nest']) {
      const app = await createServer(
        defineModule({ name: 'HostileErrMod', controllers: [Ctrl] }),
        { accessLog: false, shutdownHooks: false, logger: { level: 'silent' }, errorFormat },
      );
      try {
        const res = await app.fetch('/err/hostile');
        assert.equal(res.status, 500);
        const body = await res.json();
        assert.equal(errorFormat === 'nest' ? body.statusCode : body.status, 500);
      } finally {
        await app.close();
      }
    }
  });

  // Refs: expressjs/express#5353, expressjs/express#4906, fastify/fastify#5735, fastify/fastify#7231
  it('returns 400 Bad Request for malformed percent-encoding in matched route params and runs outer middleware/filters (express#5353, fastify#5735/#7231)', async () => {
    let filterCaughtStatus = null;
    const Ctrl = defineController('/api', {
      setup() {
        return {
          user: route.get('/users/:id', (ctx) => ({ id: ctx.params.id })),
          file: route.get('/files/*rest', (ctx) => ({ rest: ctx.params.rest })),
          regex: route.get('/items/:code([A-Za-z0-9%]+)', (ctx) => ({ code: ctx.params.code })),
        };
      },
    });

    const app = await createServer(
      defineModule({ name: 'BadUrlMod', controllers: [Ctrl] }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );
    app.use(securityHeaders());
    app.use(cors({ origin: 'https://client.test' }));
    app.useGlobalFilters((err) => {
      filterCaughtStatus = err?.status;
      return undefined; // fall through to DefaultExceptionFilter
    });

    try {
      for (const badPath of [
        '/api/users/%ZZ',
        '/api/users/%E0%A4%A',
        '/api/users/%c0%af',
        '/api/users/$%^',
        '/api/files/dir/%ZZ',
        '/api/items/abc%ZZ',
      ]) {
        filterCaughtStatus = null;
        const res = await app.fetch(badPath, { headers: { origin: 'https://client.test' } });
        assert.equal(res.status, 400, `Expected 400 for ${badPath}, got ${res.status}`);
        assert.equal(filterCaughtStatus, 400, `Exception filter must observe 400 for ${badPath}`);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('access-control-allow-origin'), 'https://client.test');
      }

      // Live HTTP/1.1 fast-path also returns 400 (no silent bypass)
      const fastApp = await createServer(
        defineModule({ name: 'FastBadUrlMod', controllers: [Ctrl] }),
        { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
      );
      const info = await fastApp.listen(0, '127.0.0.1');
      try {
        // Warm up handshake
        const warm = await fetch(`${info.url}/api/users/42`);
        assert.equal(warm.status, 200);
        // Send raw malformed %ZZ over TCP to bypass URL auto-encoding
        const rawStatus = await new Promise((resolve, reject) => {
          const sock = net.connect(info.port, '127.0.0.1', () => {
            sock.write(`GET /api/users/%ZZ HTTP/1.1\r\nHost: 127.0.0.1:${info.port}\r\nConnection: close\r\n\r\n`);
          });
          let out = '';
          sock.on('data', (d) => (out += d.toString('latin1')));
          sock.on('end', () => resolve(Number(out.split(' ')[1])));
          sock.on('error', reject);
        });
        assert.equal(rawStatus, 400);
      } finally {
        await fastApp.close();
      }
    } finally {
      await app.close();
    }
  });

  // Refs: fastify/fastify#3411 (duplicate / structurally colliding routes)
  it('deduplicates structurally colliding param routes (/users/:id vs /users/:userId) and enforces onDuplicateRoute: "error" | "warn" (fastify/fastify#3411)', async () => {
    const CtrlA = defineController('/users', {
      setup: () => ({ byId: route.get('/:id', (ctx) => ({ from: 'A', id: ctx.params.id })) }),
    });
    const CtrlB = defineController('/users', {
      setup: () => ({ byUserId: route.get('/:userId', (ctx) => ({ from: 'B', userId: ctx.params.userId })) }),
    });

    // 1. Default 'overwrite' keeps routes/manifest/openapi/router deduplicated (no phantom route)
    const appOverwrite = await createServer(
      defineModule({ name: 'DupMod', controllers: [CtrlA, CtrlB] }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );
    try {
      assert.equal(appOverwrite.getRouteManifest().length, 1);
      assert.equal(appOverwrite.routeRegistry.router._allRoutes.length, 1);
      assert.deepEqual(Object.keys(appOverwrite.getOpenApiDocument().paths), ['/users/{userId}']);
      const res = await appOverwrite.fetch('/users/99');
      assert.deepEqual(await res.json(), { from: 'B', userId: '99' });
    } finally {
      await appOverwrite.close();
    }

    // 2. onDuplicateRoute: 'error' fails fast at boot
    await assert.rejects(
      () =>
        createServer(defineModule({ name: 'DupErrMod', controllers: [CtrlA, CtrlB] }), {
          accessLog: false,
          shutdownHooks: false,
          logger: { level: 'silent' },
          onDuplicateRoute: 'error',
        }),
      /Duplicate route registration/,
    );

    // 3. onDuplicateRoute: 'warn' logs warning and overwrites
    const warnings = [];
    const appWarn = await createServer(
      defineModule({ name: 'DupWarnMod', controllers: [CtrlA, CtrlB] }),
      {
        accessLog: false,
        shutdownHooks: false,
        onDuplicateRoute: 'warn',
        logger: {
          level: 'warn',
          format: 'json',
          write: (line, lvl) => {
            if (lvl === 'warn') warnings.push(line);
          },
        },
      },
    );
    try {
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /Duplicate route GET \/users\/:userId/);
    } finally {
      await appWarn.close();
    }
  });

  // Refs: fastify/fastify#5715, fastify/fastify#5405 (invalid/negative/conflicting Content-Length) & CORS CRLF
  it('rejects malformed/negative/hex/conflicting Content-Length with 400 and hardens CORS against CRLF reflection (fastify#5715/#5405)', async () => {
    const Ctrl = defineController('/echo', {
      setup: () => ({
        post: route.post('/', (ctx) => ({ body: ctx.body })),
        get: route.get('/', () => ({ ok: true })),
      }),
    });

    const app = await createServer(
      defineModule({ name: 'ClCorsMod', controllers: [Ctrl] }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' }, bodyOptions: { maxBytes: 1024 } },
    );
    app.use(
      cors({
        origin: (origin) => {
          if (origin === 'https://buggy-callback.test') return 'https://buggy.test\r\nX-Injected: 1';
          if (origin === 'https://unicode-callback.test') return 'https://evil.test/\u2603';
          return origin === 'https://good.test';
        },
      }),
    );

    try {
      for (const badCl of ['-1', 'abc', '0x10', '1e2', '1.5', '10, 20', '']) {
        const res = await app.fetch('/echo', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': badCl },
          body: '{"a":1}',
        });
        assert.equal(res.status, 400, `Expected 400 for Content-Length: "${badCl}", got ${res.status}`);
      }

      // Identical repeated Content-Length is valid per RFC 9110 §8.6
      const dupOk = await app.fetch('/echo', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '7, 7' },
        body: '{"a":1}',
      });
      assert.equal(dupOk.status, 200);
      assert.deepEqual(await dupOk.json(), { body: { a: 1 } });

      // Oversized valid Content-Length still returns 413
      const tooBig = await app.fetch('/echo', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '2048' },
        body: '{"a":1}',
      });
      assert.equal(tooBig.status, 413);

      // Buggy CORS origin callback returning CRLF or non-ASCII >0x7E must NOT crash with 500 or emit header
      for (const origin of ['https://buggy-callback.test', 'https://unicode-callback.test']) {
        const badCors = await app.fetch('/echo', { headers: { origin } });
        assert.equal(badCors.status, 200);
        assert.equal(badCors.headers.get('access-control-allow-origin'), null);
        assert.equal(badCors.headers.get('x-injected'), null);
      }

      // Preflight with invalid Access-Control-Request-Headers (semicolon, CR, LF, VT, FF, NBSP) must NOT throw 500 or reflect unsafe header
      const badPreflight = await app.fetch('/echo', {
        method: 'OPTIONS',
        headers: {
          origin: 'https://good.test',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'x-ok;bad=1',
        },
      });
      assert.equal(badPreflight.status, 204);
      assert.equal(badPreflight.headers.get('access-control-allow-origin'), 'https://good.test');
      assert.equal(badPreflight.headers.get('access-control-allow-headers'), null);

      const directCors = cors({ origin: 'https://good.test' });
      for (const badAcrh of ['x-a,\nx-b', 'x-a,\rx-b', 'x-a,\vx-b', 'x-a,\fx-b', 'x-a,\u00a0x-b']) {
        const hdrMap = new Map([
          ['origin', 'https://good.test'],
          ['access-control-request-method', 'POST'],
          ['access-control-request-headers', badAcrh],
        ]);
        const mockCtx = {
          method: 'OPTIONS',
          request: {
            headers: {
              get: (k) => hdrMap.get(String(k).toLowerCase()) ?? null,
              has: (k) => hdrMap.has(String(k).toLowerCase()),
            },
          },
          responseHeaders: new Headers(),
        };
        const preRes = await directCors(mockCtx, async () => new Response('ok'));
        assert.equal(preRes.status, 204);
        assert.equal(preRes.headers.get('access-control-allow-origin'), 'https://good.test');
        assert.equal(preRes.headers.get('access-control-allow-headers'), null);
      }

      // Valid OWS (space / HTAB) in Access-Control-Request-Headers is still reflected
      const goodPreflight = await app.fetch('/echo', {
        method: 'OPTIONS',
        headers: {
          origin: 'https://good.test',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'Content-Type, \tX-Custom-Header',
        },
      });
      assert.equal(goodPreflight.status, 204);
      assert.equal(goodPreflight.headers.get('access-control-allow-headers'), 'Content-Type, \tX-Custom-Header');
    } finally {
      await app.close();
    }
  });
});

// ============================================================================
// 4. Express / RFC 9110 Static File HTTP Range, 206, 416, If-Range & 304
// ============================================================================
describe('Upstream Express static file HTTP Range, 206/416, If-Range & If-Modified-Since (express#1181/#1652)', () => {
  it('serves 206 Partial Content, 416 Range Not Satisfiable, If-Range, HEAD Range, Last-Modified/If-Modified-Since, and quoted-comma If-None-Match', async () => {
    const dir = makeTempDir('nulweld-range-');
    fs.writeFileSync(path.join(dir, 'alpha.txt'), 'abcdefghijklmnopqrstuvwxyz'); // 26 bytes
    fs.writeFileSync(path.join(dir, 'empty.txt'), ''); // 0 bytes

    const app = await createServer(
      defineModule({
        name: 'StaticRangeMod',
        imports: [StaticAssetsModule.forRoot({ root: dir })],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    try {
      // Full GET advertises Accept-Ranges & Last-Modified
      const full = await app.fetch('/alpha.txt');
      assert.equal(full.status, 200);
      assert.equal(full.headers.get('accept-ranges'), 'bytes');
      const lastMod = full.headers.get('last-modified');
      const etag = full.headers.get('etag');
      assert.ok(lastMod);
      assert.ok(etag);
      assert.equal(await full.text(), 'abcdefghijklmnopqrstuvwxyz');

      // Standard bounded range bytes=0-4
      const r1 = await app.fetch('/alpha.txt', { headers: { range: 'bytes=0-4' } });
      assert.equal(r1.status, 206);
      assert.equal(r1.headers.get('content-range'), 'bytes 0-4/26');
      assert.equal(r1.headers.get('content-length'), '5');
      assert.equal(await r1.text(), 'abcde');

      // Open-ended range bytes=20-
      const r2 = await app.fetch('/alpha.txt', { headers: { range: 'bytes=20-' } });
      assert.equal(r2.status, 206);
      assert.equal(r2.headers.get('content-range'), 'bytes 20-25/26');
      assert.equal(r2.headers.get('content-length'), '6');
      assert.equal(await r2.text(), 'uvwxyz');

      // Suffix range bytes=-4 & clamped suffix bytes=-999
      const r3 = await app.fetch('/alpha.txt', { headers: { range: 'bytes=-4' } });
      assert.equal(r3.status, 206);
      assert.equal(r3.headers.get('content-range'), 'bytes 22-25/26');
      assert.equal(await r3.text(), 'wxyz');

      const r4 = await app.fetch('/alpha.txt', { headers: { range: 'bytes=-999' } });
      assert.equal(r4.status, 206);
      assert.equal(r4.headers.get('content-range'), 'bytes 0-25/26');
      assert.equal((await r4.text()).length, 26);

      // End clamped past EOF
      const r5 = await app.fetch('/alpha.txt', { headers: { range: 'bytes=23-9999' } });
      assert.equal(r5.status, 206);
      assert.equal(r5.headers.get('content-range'), 'bytes 23-25/26');
      assert.equal(await r5.text(), 'xyz');

      // HEAD with Range returns 206 + Content-Range + Content-Length + empty body
      const headRange = await app.fetch('/alpha.txt', { method: 'HEAD', headers: { range: 'bytes=0-4' } });
      assert.equal(headRange.status, 206);
      assert.equal(headRange.headers.get('content-range'), 'bytes 0-4/26');
      assert.equal(headRange.headers.get('content-length'), '5');
      assert.equal(await headRange.text(), '');

      // Unsatisfiable ranges -> 416 Range Not Satisfiable with Content-Range: bytes */size
      for (const unsat of ['bytes=100-200', 'bytes=10-5', 'bytes=-0']) {
        const res = await app.fetch('/alpha.txt', { headers: { range: unsat } });
        assert.equal(res.status, 416, `Expected 416 for Range: ${unsat}`);
        assert.equal(res.headers.get('content-range'), 'bytes */26');
        assert.equal(await res.text(), '');
      }

      // Empty 0-byte file with Range -> 416 with bytes */0
      const emptyRange = await app.fetch('/empty.txt', { headers: { range: 'bytes=0-' } });
      assert.equal(emptyRange.status, 416);
      assert.equal(emptyRange.headers.get('content-range'), 'bytes */0');

      // Multi-range DoS protection (express#1652): ignores multi-range, serves 200 full file
      const multi = await app.fetch('/alpha.txt', { headers: { range: 'bytes=0-1, 2-3, 4-5' } });
      assert.equal(multi.status, 200);
      assert.equal(await multi.text(), 'abcdefghijklmnopqrstuvwxyz');

      // If-Range: matching Last-Modified -> 206; mismatched date -> 200; weak ETag -> 200 (RFC 9110 §13.1.5)
      const irDateOk = await app.fetch('/alpha.txt', { headers: { range: 'bytes=0-3', 'if-range': lastMod } });
      assert.equal(irDateOk.status, 206);
      assert.equal(await irDateOk.text(), 'abcd');

      const irDateMiss = await app.fetch('/alpha.txt', {
        headers: { range: 'bytes=0-3', 'if-range': 'Wed, 21 Oct 2015 07:28:00 GMT' },
      });
      assert.equal(irDateMiss.status, 200);
      assert.equal((await irDateMiss.text()).length, 26);

      const irWeakEtag = await app.fetch('/alpha.txt', { headers: { range: 'bytes=0-3', 'if-range': etag } });
      assert.equal(irWeakEtag.status, 200); // default ETag is weak W/"..." so If-Range MUST NOT match!

      // If-Modified-Since -> 304 when unchanged; ignored when If-None-Match is present (RFC 9110 §13.1.3)
      const ims304 = await app.fetch('/alpha.txt', { headers: { 'if-modified-since': lastMod } });
      assert.equal(ims304.status, 304);
      const imsOverridden = await app.fetch('/alpha.txt', {
        headers: { 'if-modified-since': lastMod, 'if-none-match': '"does-not-match"' },
      });
      assert.equal(imsOverridden.status, 200);
    } finally {
      await app.close();
    }

    // Quoted comma inside strong ETag works with BOTH If-None-Match and If-Range
    const customApp = await createServer(
      defineModule({
        name: 'StrongEtagMod',
        imports: [StaticAssetsModule.forRoot({ root: dir, headers: { ETag: '"part1,part2"' } })],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );
    try {
      const inm = await customApp.fetch('/alpha.txt', {
        headers: { 'if-none-match': '"other,val", "part1,part2"' },
      });
      assert.equal(inm.status, 304);
      const irStrong = await customApp.fetch('/alpha.txt', {
        headers: { range: 'bytes=0-2', 'if-range': '"part1,part2"' },
      });
      assert.equal(irStrong.status, 206);
      assert.equal(await irStrong.text(), 'abc');
    } finally {
      await customApp.close();
    }
  });
});

// ============================================================================
// 5. websockets/ws RFC 6455 Frame Validation & Gateway Security
// ============================================================================
describe('Upstream websockets/ws RFC 6455 frame validation & gateway hardening', () => {
  // Refs: websockets/ws#1874, #1350, #1837, #1922, #1985, #1971, #2169, #2247
  it('immediately rejects reserved opcodes, invalid fragmentation, MSB=1 64-bit length, non-zero RSV, fragmented control frames, invalid close codes, and WS prototype pollution', async () => {
    const receivedEvents = [];
    const Gw = defineGateway('/ws/strict', {
      heartbeatIntervalMs: 0,
      maxPayloadBytes: 64,
      events: {
        update: (_client, data) => {
          receivedEvents.push(data);
          return { ok: true };
        },
      },
    });

    const app = await createServer(
      defineModule({ name: 'WsStrictMod', gateways: [Gw] }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );
    const info = await app.listen(0, '127.0.0.1');

    try {
      // 1. Reserved opcode 0x3 with declared huge length (500 > maxPayloadBytes=64) -> MUST close with 1002 (NOT 1009, NOT wait for bytes!) (ws#1874)
      const c1 = await connectRawWs({ port: info.port, path: '/ws/strict' });
      const ext16 = Buffer.alloc(2);
      ext16.writeUInt16BE(500, 0);
      c1.sendRaw(buildRawMaskedClientFrame({ opcode: 0x3, rawLenByte: 126, extLenBuf: ext16 }));
      const f1 = await c1.nextFrame();
      assert.equal(f1.opcode, WS_OPCODES.CLOSE);
      assert.equal(f1.closeCode, 1002);
      c1.socket.destroy();

      // 2. Stray CONTINUATION (0x0) without active fragment -> immediate 1002 (ws#1350)
      const c2 = await connectRawWs({ port: info.port, path: '/ws/strict' });
      c2.sendRaw(buildRawMaskedClientFrame({ opcode: WS_OPCODES.CONTINUATION, payload: Buffer.from('stray') }));
      const f2 = await c2.nextFrame();
      assert.equal(f2.closeCode, 1002);
      c2.socket.destroy();

      // 3. New TEXT frame during active fragmented message -> immediate 1002 (ws#1874)
      const c3 = await connectRawWs({ port: info.port, path: '/ws/strict' });
      c3.sendRaw(encodeWsFrame(WS_OPCODES.TEXT, 'part1', { fin: false, mask: true }));
      c3.sendRaw(encodeWsFrame(WS_OPCODES.TEXT, 'illegal-second-start', { fin: true, mask: true }));
      const f3 = await c3.nextFrame();
      assert.equal(f3.closeCode, 1002);
      c3.socket.destroy();

      // 4. 64-bit payload length with MSB=1 -> 1002 Protocol Error (NOT 1009!) (ws#1837)
      const c4 = await connectRawWs({ port: info.port, path: '/ws/strict' });
      const msbSet = Buffer.from([0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05]);
      c4.sendRaw(buildRawMaskedClientFrame({ opcode: WS_OPCODES.TEXT, rawLenByte: 127, extLenBuf: msbSet }));
      const f4 = await c4.nextFrame();
      assert.equal(f4.closeCode, 1002);
      c4.socket.destroy();

      // 5. Non-zero RSV1 bit without negotiated extension -> 1002 (ws#2169)
      const c5 = await connectRawWs({ port: info.port, path: '/ws/strict' });
      c5.sendRaw(buildRawMaskedClientFrame({ rsv: 0x4, opcode: WS_OPCODES.TEXT, payload: Buffer.from('hi'), rawLenByte: 2 }));
      const f5 = await c5.nextFrame();
      assert.equal(f5.closeCode, 1002);
      c5.socket.destroy();

      // 6. Fragmented PING control frame (FIN=0) -> 1002 (ws#2247)
      const c6 = await connectRawWs({ port: info.port, path: '/ws/strict' });
      c6.sendRaw(encodeWsFrame(WS_OPCODES.PING, 'hi', { fin: false, mask: true }));
      const f6 = await c6.nextFrame();
      assert.equal(f6.closeCode, 1002);
      c6.socket.destroy();

      // 7. Invalid wire close codes (1004, 1006, 1015) and 1-byte close frame -> 1002 (ws#1922/#1985)
      for (const badCode of [1004, 1006, 1015, 2999]) {
        const cBad = await connectRawWs({ port: info.port, path: '/ws/strict' });
        const body = Buffer.alloc(2);
        body.writeUInt16BE(badCode, 0);
        cBad.sendRaw(encodeWsFrame(WS_OPCODES.CLOSE, body, { mask: true }));
        const reply = await cBad.nextFrame();
        assert.equal(reply.closeCode, 1002, `Expected 1002 for invalid wire close code ${badCode}`);
        cBad.socket.destroy();
      }
      const c1Byte = await connectRawWs({ port: info.port, path: '/ws/strict' });
      c1Byte.sendRaw(encodeWsFrame(WS_OPCODES.CLOSE, Buffer.from([0x03]), { mask: true }));
      assert.equal((await c1Byte.nextFrame()).closeCode, 1002);
      c1Byte.socket.destroy();

      // 8. Prototype pollution payload in WS {event, data} JSON is rejected cleanly
      const cProto = await connectRawWs({ port: info.port, path: '/ws/strict' });
      cProto.sendText('{"event":"update","data":{"__proto__":{"polluted":true}}}');
      const errFrame = await cProto.nextFrame();
      const errPayload = JSON.parse(errFrame.text);
      assert.equal(errPayload.event, 'error');
      assert.equal(receivedEvents.length, 0);
      assert.equal(({}).polluted, undefined);
      cProto.socket.destroy();

      // 9. Backpressure overflow detaches client from gateway.clients & rooms immediately
      const gwRuntime = app.wsServer.gateways[0];
      const fakeSock = {
        destroyed: false,
        writableLength: 4096,
        write() {},
        pause() {},
        end(_f, cb) {
          if (cb) cb();
        },
        destroy() {
          this.destroyed = true;
        },
        once() {},
      };
      const conn = new WebSocketConnection({
        socket: /** @type {any} */ (fakeSock),
        gateway: gwRuntime,
        request: new Request('http://127.0.0.1/ws/strict'),
        params: {},
        query: {},
        maxPayloadBytes: 64,
        maxBufferedBytes: 512,
      });
      gwRuntime.clients.add(conn);
      gwRuntime.join(conn, 'room-bp');
      assert.equal(gwRuntime.clients.has(conn), true);
      conn.send('overflow');
      assert.equal(conn.readyState, 3);
      assert.equal(gwRuntime.clients.has(conn), false);
      assert.equal(gwRuntime.rooms.has('room-bp'), false);
    } finally {
      await app.close();
    }
  });
});

// ============================================================================
// 6. NestJS OpenAPI 3.1 Generation Edge Cases
// ============================================================================
describe('Upstream NestJS OpenAPI 3.1 generation edge cases (nestjs/swagger#30, #3268)', () => {
  it('handles nested regex path constraints, individual @Param/@Query/@Headers pipes, non-destructive operationId deduplication, global AuthGuard, and postStatus', async () => {
    class ItemsCtrl {
      findOne(id, page, active, apiKey) {
        return { id, page, active, apiKey };
      }
      create() {
        return { created: true };
      }
      get_1() {
        return { a: 1 };
      }
      publicPing() {
        return { pong: true };
      }
    }
    Controller('/items')(ItemsCtrl);
    Get('/:id((?:[0-9]+|abc))')(ItemsCtrl.prototype, 'findOne', Object.getOwnPropertyDescriptor(ItemsCtrl.prototype, 'findOne'));
    Param('id', UuidPipe)(ItemsCtrl.prototype, 'findOne', 0);
    Query('page', new DefaultValuePipe(1), ParseIntPipe)(ItemsCtrl.prototype, 'findOne', 1);
    Query('active', ParseBoolPipe)(ItemsCtrl.prototype, 'findOne', 2);
    HeadersParam('x-api-key')(ItemsCtrl.prototype, 'findOne', 3);

    Post('/')(ItemsCtrl.prototype, 'create', Object.getOwnPropertyDescriptor(ItemsCtrl.prototype, 'create'));
    Get('/dup-a')(ItemsCtrl.prototype, 'get_1', Object.getOwnPropertyDescriptor(ItemsCtrl.prototype, 'get_1'));
    Get('/dup-b')(ItemsCtrl.prototype, 'get_1', Object.getOwnPropertyDescriptor(ItemsCtrl.prototype, 'get_1'));
    Get('/public')(ItemsCtrl.prototype, 'publicPing', Object.getOwnPropertyDescriptor(ItemsCtrl.prototype, 'publicPing'));
    Public()(ItemsCtrl.prototype, 'publicPing', Object.getOwnPropertyDescriptor(ItemsCtrl.prototype, 'publicPing'));

    const app = await createServer(
      defineModule({
        name: 'OaEdgeMod',
        imports: [
          AuthModule.forRoot({ jwt: { secret: 'openapi-test-secret-0123456789abcdef' } }),
          OpenApiModule.forRoot({ info: { title: 'Edge API', version: '1.0.0' } }),
        ],
        controllers: [ItemsCtrl],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' }, postStatus: 201 },
    );
    app.useGlobalGuards(AuthGuard);

    try {
      const doc = app.getOpenApiDocument();
      const httpDoc = await (await app.fetch('/openapi.json')).json();

      for (const d of [doc, httpDoc]) {
        // Nested regex parens produce clean `/items/{id}` (no stray `)`)
        assert.ok(d.paths['/items/{id}'], `Expected /items/{id} in ${JSON.stringify(Object.keys(d.paths))}`);
        const getOp = d.paths['/items/{id}'].get;
        assert.deepEqual(
          getOp.parameters.find((p) => p.name === 'id'),
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        );
        assert.deepEqual(
          getOp.parameters.find((p) => p.name === 'page'),
          { name: 'page', in: 'query', required: false, schema: { type: 'integer', default: 1 } },
        );
        assert.deepEqual(
          getOp.parameters.find((p) => p.name === 'active'),
          { name: 'active', in: 'query', required: true, schema: { type: 'boolean' } },
        );
        assert.deepEqual(
          getOp.parameters.find((p) => p.name === 'x-api-key'),
          { name: 'x-api-key', in: 'header', required: false, schema: { type: 'string' } },
        );

        // Global AuthGuard populates security on protected routes, omits on @Public()
        assert.deepEqual(getOp.security, [{ bearerAuth: [] }]);
        assert.ok(d.components.securitySchemes?.bearerAuth);
        assert.equal(d.paths['/items/public'].get.security, undefined);

        // Configured postStatus: 201 reflected on POST routes without explicit @HttpCode
        assert.ok(d.paths['/items'].post.responses['201']);

        // Non-destructive operationId deduplication on handler ending in _1
        const idA = d.paths['/items/dup-a'].get.operationId;
        const idB = d.paths['/items/dup-b'].get.operationId;
        assert.equal(idA, 'ItemsCtrl_get_1');
        assert.equal(idB, 'ItemsCtrl_get_1_2');
      }
    } finally {
      await app.close();
    }
  });
});
