import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http2 from 'node:http2';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  AuthGuard,
  AuthModule,
  BadRequestException,
  Controller,
  Get,
  HealthService,
  Injectable,
  JwtService,
  Logger,
  NodeHttp2Adapter,
  Public,
  RequestContext,
  RequireRoles,
  Scope,
  SetMetadata,
  SsrModule,
  StaticAssetsModule,
  UseGuards,
  WebAppModule,
  compress,
  computeImportMapCspHashes,
  createServer,
  csrf,
  defineController,
  defineModule,
  inject,
  isProductionEnv,
  route,
  setSignedCookie,
  sse,
} from '../../packages/server/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

describe('@nulweld/server — Full-Repo Review Fixes (C-1, H-7..H-10, M-11..M-18, L-3..L-5)', () => {
  // ==========================================================================
  // C-1: Inherited Public() guard vs derived RBAC / isPublic: false
  // ==========================================================================
  it('C-1: derived @RequireRoles / @SetMetadata(isPublic,false) / @UseGuards(RequireRoles) / functional meta override inherited Public() guard', async () => {
    const JWT_SECRET = 'c1-regression-secret-0123456789abcdef';

    // Variant 1: Base @Controller({ guards: [Public()] }) + Child @RequireRoles('ADMIN')
    class BaseCtrlOptPublic {
      read() {
        return { variant: 1 };
      }
    }
    Controller('/base1', { guards: [Public()] })(BaseCtrlOptPublic);
    Get('/data')(
      BaseCtrlOptPublic.prototype,
      'read',
      Object.getOwnPropertyDescriptor(BaseCtrlOptPublic.prototype, 'read'),
    );

    class ChildV1 extends BaseCtrlOptPublic {}
    Controller('/v1')(ChildV1);
    RequireRoles('ADMIN')(ChildV1);

    // Variant 2: Base @UseGuards(Public()) + Child @SetMetadata('isPublic', false)
    class BaseUseGuardsPublic {
      read() {
        return { variant: 2 };
      }
    }
    UseGuards(Public())(BaseUseGuardsPublic);
    Get('/data')(
      BaseUseGuardsPublic.prototype,
      'read',
      Object.getOwnPropertyDescriptor(BaseUseGuardsPublic.prototype, 'read'),
    );

    class ChildV2 extends BaseUseGuardsPublic {}
    Controller('/v2')(ChildV2);
    SetMetadata('isPublic', false)(ChildV2);

    // Variant 3: Base @UseGuards(Public()) + Child @UseGuards(RequireRoles('ADMIN'))
    class ChildV3 extends BaseUseGuardsPublic {}
    Controller('/v3')(ChildV3);
    UseGuards(RequireRoles('ADMIN'))(ChildV3);

    // Variant 4: Base method @UseGuards(Public()) + Child method override @RequireRoles('ADMIN')
    class BaseMethodPublic {
      secret() {
        return { variant: 'base' };
      }
      open() {
        return { open: true };
      }
    }
    Get('/secret')(
      BaseMethodPublic.prototype,
      'secret',
      Object.getOwnPropertyDescriptor(BaseMethodPublic.prototype, 'secret'),
    );
    UseGuards(Public())(
      BaseMethodPublic.prototype,
      'secret',
      Object.getOwnPropertyDescriptor(BaseMethodPublic.prototype, 'secret'),
    );
    Get('/open')(
      BaseMethodPublic.prototype,
      'open',
      Object.getOwnPropertyDescriptor(BaseMethodPublic.prototype, 'open'),
    );
    UseGuards(Public())(
      BaseMethodPublic.prototype,
      'open',
      Object.getOwnPropertyDescriptor(BaseMethodPublic.prototype, 'open'),
    );

    class ChildV4 extends BaseMethodPublic {
      secret() {
        return { variant: 4 };
      }
    }
    Controller('/v4')(ChildV4);
    Get('/secret')(
      ChildV4.prototype,
      'secret',
      Object.getOwnPropertyDescriptor(ChildV4.prototype, 'secret'),
    );
    RequireRoles('ADMIN')(
      ChildV4.prototype,
      'secret',
      Object.getOwnPropertyDescriptor(ChildV4.prototype, 'secret'),
    );

    // Variant 5: Base method @UseGuards(Public()) + Child method @SetMetadata('isPublic', false) without re-declaring @Get
    class ChildV5 extends BaseMethodPublic {
      secret() {
        return { variant: 5 };
      }
    }
    Controller('/v5')(ChildV5);
    SetMetadata('isPublic', false)(
      ChildV5.prototype,
      'secret',
      Object.getOwnPropertyDescriptor(ChildV5.prototype, 'secret'),
    );

    // Variant 6: Functional controller guards: [Public()] with meta: { isPublic: false } or RBAC
    const FnFalseCtrl = defineController('/fn-false', {
      guards: [Public()],
      meta: { isPublic: false },
      routes: {
        data: route.get('/data', () => ({ fn: 'false' })),
      },
    });
    const FnRbacCtrl = defineController('/fn-rbac', {
      guards: [Public()],
      meta: { roles: ['ADMIN'] },
      routes: {
        data: route.get('/data', () => ({ fn: 'rbac' })),
      },
    });
    const FnRouteRbacCtrl = defineController('/fn-route', {
      routes: {
        both: route.get('/both', {
          guards: [Public(), RequireRoles('ADMIN')],
          handler: () => ({ fn: 'both' }),
        }),
        negated: route.get('/negated', {
          guards: [Public()],
          public: false,
          handler: () => ({ fn: 'negated' }),
        }),
      },
    });

    const AppMod = defineModule({
      name: 'C1RbacMod',
      imports: [AuthModule.forRoot({ jwt: { secret: JWT_SECRET } })],
      controllers: [ChildV1, ChildV2, ChildV3, ChildV4, ChildV5, FnFalseCtrl, FnRbacCtrl, FnRouteRbacCtrl],
    });

    const app = await createServer(AppMod, { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } });
    app.useGlobalGuards(AuthGuard);
    const jwt = app.get(JwtService);
    const userToken = jwt.sign({ sub: 'u1', roles: ['USER'] });
    const adminToken = jwt.sign({ sub: 'a1', roles: ['ADMIN'] });

    try {
      // Unauthenticated requests to all protected variants MUST return 401 (never 200!)
      for (const p of [
        '/v1/data',
        '/v2/data',
        '/v3/data',
        '/v4/secret',
        '/v5/secret',
        '/fn-false/data',
        '/fn-rbac/data',
        '/fn-route/both',
        '/fn-route/negated',
      ]) {
        const res = await app.fetch(p);
        assert.equal(res.status, 401, `Unauthenticated GET ${p} must be 401, got ${res.status}`);
      }

      // Inherited non-overridden public method still remains public
      assert.equal((await app.fetch('/v4/open')).status, 200);
      assert.equal((await app.fetch('/v5/open')).status, 200);

      // Non-admin user gets 403 on ADMIN-restricted routes, 200 on non-RBAC auth-only routes
      for (const p of ['/v1/data', '/v3/data', '/v4/secret', '/fn-rbac/data', '/fn-route/both']) {
        const res = await app.fetch(p, { headers: { authorization: `Bearer ${userToken}` } });
        assert.equal(res.status, 403, `USER GET ${p} must be 403, got ${res.status}`);
      }
      for (const p of ['/v2/data', '/v5/secret', '/fn-false/data', '/fn-route/negated']) {
        const res = await app.fetch(p, { headers: { authorization: `Bearer ${userToken}` } });
        assert.equal(res.status, 200, `Authenticated USER GET ${p} must be 200, got ${res.status}`);
      }

      // Admin succeeds on all ADMIN-restricted routes
      for (const p of ['/v1/data', '/v3/data', '/v4/secret', '/fn-rbac/data', '/fn-route/both']) {
        const res = await app.fetch(p, { headers: { authorization: `Bearer ${adminToken}` } });
        assert.equal(res.status, 200, `ADMIN GET ${p} must be 200, got ${res.status}`);
      }

      // Route manifest reflects isPublic: false for all overridden routes
      const manifest = app.getRouteManifest();
      for (const p of ['/v1/data', '/v2/data', '/v3/data', '/v4/secret', '/v5/secret', '/fn-false/data', '/fn-rbac/data']) {
        const entry = manifest.find((r) => r.fullPath === p);
        assert.ok(entry, `Manifest entry missing for ${p}`);
        assert.equal(entry.isPublic, false, `Manifest for ${p} must have isPublic: false`);
      }
    } finally {
      await app.close();
    }
  });

  // ==========================================================================
  // H-7: Mid-stream errors in HTTP/1.1 and HTTP/2 adapters must abort/reset
  // ==========================================================================
  it('H-7: mid-stream ReadableStream errors abort HTTP/1.1 without 0\\r\\n\\r\\n and reset HTTP/2 with NGHTTP2_INTERNAL_ERROR', async () => {
    const StreamCtrl = defineController('/stream', {
      routes: {
        fail: route.get('/fail', () => {
          const enc = new TextEncoder();
          const body = new ReadableStream({
            start(controller) {
              controller.enqueue(enc.encode('partial-chunk-1\n'));
              setTimeout(() => {
                controller.error(new Error('upstream read boom'));
              }, 15);
            },
          });
          return new Response(body, {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          });
        }),
      },
    });

    const Mod1 = defineModule({ name: 'H7Http1Mod', controllers: [StreamCtrl] });
    const app1 = await createServer(Mod1, { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } });
    const info1 = await app1.listen(0, '127.0.0.1');

    const Mod2 = defineModule({ name: 'H7Http2Mod', controllers: [StreamCtrl] });
    const app2 = await createServer(Mod2, {
      adapter: new NodeHttp2Adapter(),
      accessLog: false,
      shutdownHooks: false,
      logger: { level: 'silent' },
    });
    const info2 = await app2.listen(0, '127.0.0.1');

    try {
      // 1. HTTP/1.1 raw TCP MUST NOT receive clean chunked terminator `0\r\n\r\n`
      const rawTcp = await new Promise((resolve, reject) => {
        const sock = net.connect(info1.port, '127.0.0.1');
        const chunks = [];
        sock.on('connect', () => {
          sock.write(`GET /stream/fail HTTP/1.1\r\nHost: 127.0.0.1:${info1.port}\r\nConnection: close\r\n\r\n`);
        });
        sock.on('data', (c) => chunks.push(c));
        sock.on('error', () => resolve(Buffer.concat(chunks).toString('utf8')));
        sock.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
        setTimeout(() => {
          sock.destroy();
          reject(new Error('HTTP/1.1 raw TCP timed out'));
        }, 5000).unref();
      });
      assert.ok(rawTcp.includes('partial-chunk-1\n'), 'Expected partial chunk before mid-stream error');
      assert.equal(
        rawTcp.includes('\r\n0\r\n\r\n'),
        false,
        `HTTP/1.1 mid-stream error MUST NOT emit clean 0\\r\\n\\r\\n terminator: ${JSON.stringify(rawTcp)}`,
      );

      // fetch() MUST reject when consuming truncated HTTP/1.1 stream
      await assert.rejects(async () => {
        const res = await fetch(`${info1.url}/stream/fail`);
        await res.text();
      }, 'fetch() must reject on HTTP/1.1 mid-stream error');

      // 2. HTTP/2 (h2c) MUST reset stream with NGHTTP2_INTERNAL_ERROR (rstCode === 2)
      const h2Result = await new Promise((resolve, reject) => {
        const client = http2.connect(info2.url);
        client.on('error', () => {});
        const req = client.request({ ':path': '/stream/fail', ':method': 'GET' });
        let sawError = false;
        let data = '';
        req.on('data', (chunk) => {
          data += chunk.toString('utf8');
        });
        req.on('error', () => {
          sawError = true;
        });
        req.on('close', () => {
          const rstCode = req.rstCode;
          client.close();
          resolve({ rstCode, sawError, data });
        });
        req.end();
        setTimeout(() => {
          client.destroy();
          reject(new Error('HTTP/2 test timed out'));
        }, 5000).unref();
      });
      assert.equal(
        h2Result.rstCode,
        http2.constants.NGHTTP2_INTERNAL_ERROR,
        `Expected HTTP/2 NGHTTP2_INTERNAL_ERROR (${http2.constants.NGHTTP2_INTERNAL_ERROR}), got rstCode=${h2Result.rstCode}`,
      );
    } finally {
      await app1.close();
      await app2.close();
    }
  });

  // ==========================================================================
  // H-8: Synchronous throw in sse() iterator.return() during cleanup()
  // ==========================================================================
  it('H-8: synchronous throw in custom AsyncIterator.return() during sse() cleanup never throws uncaught exception', async () => {
    let returnCalled = 0;
    const ac = new AbortController();

    const throwingIterable = {
      [Symbol.asyncIterator]() {
        let count = 0;
        return {
          async next() {
            if (count === 0) {
              count++;
              return { value: { event: 'msg', data: 'hello' }, done: false };
            }
            return await new Promise(() => {});
          },
          return() {
            returnCalled++;
            throw new Error('sync return() explosion');
          },
        };
      },
    };

    const res = sse(throwingIterable, { signal: ac.signal, heartbeatMs: 0 });
    const reader = res.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    assert.ok(new TextDecoder().decode(first.value).includes('data: hello'));

    // Trigger abort -> cleanup() -> synchronous throw in iterator.return() must be swallowed safely
    assert.doesNotThrow(() => ac.abort(new Error('disconnect')));
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(returnCalled, 1, 'iterator.return() should have been called once');

    // Also test stream cancel() path with another throwing iterator
    let returnCalledCancel = 0;
    const res2 = sse(
      {
        [Symbol.asyncIterator]() {
          let sent = false;
          return {
            async next() {
              if (!sent) {
                sent = true;
                return { value: 'ping', done: false };
              }
              return await new Promise(() => {});
            },
            return() {
              returnCalledCancel++;
              throw new Error('sync cancel explosion');
            },
          };
        },
      },
      { heartbeatMs: 0 },
    );
    const reader2 = res2.body.getReader();
    await reader2.read();
    await reader2.cancel();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(returnCalledCancel, 1);
  });

  // ==========================================================================
  // H-9: Shared isProductionEnv() across all 7 server modules
  // ==========================================================================
  it('H-9: isProductionEnv() normalizes trim/case and matches "prod" across all 7 server production safeguards', async () => {
    const prevEnv = process.env.NODE_ENV;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-h9-prod-'));

    try {
      for (const val of ['production', 'PRODUCTION', ' production ', 'prod', 'PROD', '  Prod  ']) {
        process.env.NODE_ENV = val;
        assert.equal(isProductionEnv(), true, `Expected isProductionEnv() === true for ${JSON.stringify(val)}`);
      }
      // Fail closed: only an explicit non-production NODE_ENV opts out of the production posture.
      for (const val of ['development', 'DEVELOPMENT', ' dev ', 'test', 'testing', 'local']) {
        process.env.NODE_ENV = val;
        assert.equal(isProductionEnv(), false, `Expected isProductionEnv() === false for ${JSON.stringify(val)}`);
      }
      for (const val of ['staging', 'live', 'qa', 'uat', 'productionish', 'devel']) {
        process.env.NODE_ENV = val;
        assert.equal(isProductionEnv(), true, `Expected isProductionEnv() === true for ${JSON.stringify(val)}`);
      }
      // Unset / empty NODE_ENV is production, except under the Node test runner (NODE_TEST_CONTEXT).
      const prevTestContext = process.env.NODE_TEST_CONTEXT;
      const prevWarn = console.warn;
      const warnings = [];
      console.warn = (...args) => warnings.push(args.join(' '));
      try {
        for (const unset of ['', undefined]) {
          if (unset === undefined) delete process.env.NODE_ENV;
          else process.env.NODE_ENV = unset;
          process.env.NODE_TEST_CONTEXT = 'child-v8';
          assert.equal(isProductionEnv(), false, 'unset NODE_ENV under the test runner is not production');
          delete process.env.NODE_TEST_CONTEXT;
          assert.equal(isProductionEnv(), true, 'unset NODE_ENV outside the test runner is production');
        }
        assert.ok(warnings.length <= 1, 'the unset-NODE_ENV notice is printed at most once');
        assert.match(warnings.join(' ') || 'NODE_ENV is not set', /NODE_ENV is not set/);
      } finally {
        console.warn = prevWarn;
        if (prevTestContext === undefined) delete process.env.NODE_TEST_CONTEXT;
        else process.env.NODE_TEST_CONTEXT = prevTestContext;
      }

      // Verify all 7 server modules under NODE_ENV='production ' and 'prod'
      for (const prodVal of ['PRODUCTION', 'production ', 'prod']) {
        process.env.NODE_ENV = prodVal;

        // 1. Logger defaults to JSON format
        const logger = new Logger({ write: () => {} });
        assert.equal(logger.format, 'json', `Logger must use json format for NODE_ENV=${JSON.stringify(prodVal)}`);

        // 2. HealthService redacts internal probe errors
        const hs = new HealthService({
          indicators: [{ name: 'db', check: () => { throw new Error('SENSITIVE_SQL_ERR'); } }],
        });
        const ready = await hs.checkReadiness();
        assert.equal(ready.ok, false);
        assert.equal(ready.body.checks.db.error, undefined, `HealthService must redact error for NODE_ENV=${JSON.stringify(prodVal)}`);

        // 3. sse() redacts internal error messages
        const sseRes = sse(async function* () {
          throw new Error('SENSITIVE_SSE_ERR');
        }, { heartbeatMs: 0 });
        const sseText = await sseRes.text();
        assert.equal(sseText.includes('SENSITIVE_SSE_ERR'), false, `sse() must redact error for NODE_ENV=${JSON.stringify(prodVal)}`);
        assert.ok(sseText.includes('Stream error'));

        // 4, 5, 6. app.js (500 redaction), auth.js (setSignedCookie Secure), security.js (csrf Secure)
        const TestCtrl = defineController('/h9', {
          routes: {
            boom: route.get('/boom', () => {
              throw new Error('SENSITIVE_DB_PASSWORD');
            }),
            cookie: route.get('/cookie', (ctx) => {
              setSignedCookie(ctx, 'sid', 'abc', 'cookie-secret-1234567890');
              return { ok: true };
            }),
          },
        });
        const app = await createServer(
          defineModule({ name: `H9App_${prodVal.trim()}`, controllers: [TestCtrl] }),
          { accessLog: false, shutdownHooks: false, logger: { level: 'silent' }, autoInit: false },
        );
        app.use(csrf({ secret: 'csrf-secret-1234567890' }));
        await app.init();
        try {
          const boomRes = await app.fetch('/h9/boom');
          assert.equal(boomRes.status, 500);
          const boomJson = await boomRes.json();
          assert.equal(String(boomJson.detail || '').includes('SENSITIVE_DB_PASSWORD'), false);

          const ckRes = await app.fetch('/h9/cookie');
          const setCookies = ckRes.headers.getSetCookie();
          const sidCookie = setCookies.find((c) => c.startsWith('sid='));
          const csrfCookie = setCookies.find((c) => c.startsWith('csrf-token='));
          assert.ok(sidCookie && /;\s*Secure\b/i.test(sidCookie), `setSignedCookie must set Secure for NODE_ENV=${JSON.stringify(prodVal)}`);
          assert.ok(csrfCookie && /;\s*Secure\b/i.test(csrfCookie), `csrf() cookie must set Secure for NODE_ENV=${JSON.stringify(prodVal)}`);
        } finally {
          await app.close();
        }
      }

      // 7. static-ssr.js enables template caching for NODE_ENV='prod'
      process.env.NODE_ENV = 'prod';
      const tplFile = path.join(tmpDir, 'tpl.html');
      fs.writeFileSync(tplFile, '<!doctype html><html><body>V1:<!--ssr-outlet--></body></html>', 'utf8');
      const ssrApp = await createServer(
        defineModule({
          name: 'H9SsrTplCacheMod',
          imports: [
            SsrModule.forRoot({
              templatePath: tplFile,
              render: () => ({ html: '<p>ok</p>' }),
            }),
          ],
        }),
        { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
      );
      try {
        const r1 = await ssrApp.fetch('/page');
        assert.ok((await r1.text()).includes('V1:<p>ok</p>'));
        // Delete template file; with cacheTemplate enabled in 'prod' it falls back to cached template value
        fs.unlinkSync(tplFile);
        const r2 = await ssrApp.fetch('/page');
        assert.ok((await r2.text()).includes('V1:<p>ok</p>'), 'NODE_ENV="prod" must enable SSR template caching');
      } finally {
        await ssrApp.close();
      }
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // ==========================================================================
  // H-10: getClassScope() inherits @Injectable({ scope: Scope.REQUEST | TRANSIENT })
  // ==========================================================================
  it('H-10: inherited @Injectable({ scope: Scope.REQUEST | TRANSIENT }) guards/providers are never cached as singletons', async () => {
    let reqGuardCtorCalls = 0;

    class BaseRequestGuard {
      constructor() {
        reqGuardCtorCalls++;
        this.reqCtx = inject(RequestContext);
        this.capturedRole = this.reqCtx.user?.role;
      }
      canActivate() {
        return this.capturedRole === 'admin';
      }
    }
    Injectable({ scope: Scope.REQUEST })(BaseRequestGuard);

    // Subclass does NOT re-declare @Injectable
    class ChildRequestGuard extends BaseRequestGuard {}

    let transientCtorCalls = 0;
    class BaseTransient {
      constructor() {
        transientCtorCalls++;
        this.id = transientCtorCalls;
      }
    }
    Injectable({ scope: Scope.TRANSIENT })(BaseTransient);
    class ChildTransient extends BaseTransient {}

    class ProtectedCtrl {
      secret() {
        return { ok: 'NORMAL_INHERITED' };
      }
    }
    Controller('/h10')(ProtectedCtrl);
    UseGuards(ChildRequestGuard)(ProtectedCtrl);
    Get('/secret')(
      ProtectedCtrl.prototype,
      'secret',
      Object.getOwnPropertyDescriptor(ProtectedCtrl.prototype, 'secret'),
    );

    const AppMod = defineModule({
      name: 'H10ScopeMod',
      providers: [ChildTransient],
      controllers: [ProtectedCtrl],
    });
    const app = await createServer(AppMod, { accessLog: false, shutdownHooks: false, logger: { level: 'silent' }, autoInit: false });
    app.use((ctx, next) => {
      ctx.user = { role: ctx.getHeader('x-role') || 'guest' };
      return next();
    });
    await app.init();

    try {
      const r1 = await app.fetch('/h10/secret', { headers: { 'x-role': 'admin' } });
      assert.equal(r1.status, 200);
      assert.deepEqual(await r1.json(), { ok: 'NORMAL_INHERITED' });

      // Second request as guest MUST get 403 (fresh REQUEST-scoped guard instance, not Request 1's cached instance!)
      const r2 = await app.fetch('/h10/secret', { headers: { 'x-role': 'guest' } });
      assert.equal(r2.status, 403, 'Inherited Scope.REQUEST guard must not leak admin context to subsequent guest request');
      assert.equal(reqGuardCtorCalls, 2);

      // Subclass of Scope.TRANSIENT produces fresh instances on every resolution
      const t1 = await app.resolve(ChildTransient);
      const t2 = await app.resolve(ChildTransient);
      assert.notEqual(t1, t2, 'Inherited Scope.TRANSIENT provider must not be cached as singleton');
      assert.equal(transientCtorCalls, 2);
    } finally {
      await app.close();
    }
  });

  // ==========================================================================
  // M-11: resolveStaticPathAsync ancestor symlink walk prevents existence oracle
  // ==========================================================================
  it('M-11: StaticAssetsModule returns 403 (not 404/SPA fallback) for missing children under escaping or broken symlinks', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-m11-sym-'));
    const rootDir = path.join(tmpBase, 'public');
    const outsideDir = path.join(tmpBase, 'outside');
    const tempTarget = path.join(tmpBase, 'to-be-deleted');
    const dotDir = path.join(rootDir, '.secret-dir');
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(tempTarget, { recursive: true });
    fs.mkdirSync(dotDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, 'index.html'), '<h1>SPA</h1>', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'real.txt'), 'secret', 'utf8');

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    let linksCreated = false;
    try {
      fs.symlinkSync(outsideDir, path.join(rootDir, 'escape-dir'), linkType);
      fs.symlinkSync(tempTarget, path.join(rootDir, 'broken-dir'), linkType);
      fs.symlinkSync(dotDir, path.join(rootDir, 'dot-alias'), linkType);
      // Remove target after creating link so `broken-dir` is a dangling/broken link
      fs.rmdirSync(tempTarget);
      linksCreated = true;
    } catch {
      linksCreated = false;
    }

    const app = await createServer(
      defineModule({
        name: 'M11StaticMod',
        imports: [
          StaticAssetsModule.forRoot({
            root: rootDir,
            spaFallback: true,
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    try {
      // Normal missing extensionless route still gets SPA fallback 200
      const normalSpa = await app.fetch('/missing/route');
      assert.equal(normalSpa.status, 200);
      assert.ok((await normalSpa.text()).includes('SPA'));

      if (linksCreated) {
        // Existing file via escaping symlink -> 403
        assert.equal((await app.fetch('/escape-dir/real.txt')).status, 403);
        // Non-existent file & extensionless path under escaping symlink -> MUST ALSO be 403 (no existence oracle!)
        assert.equal((await app.fetch('/escape-dir/does-not-exist.txt')).status, 403);
        assert.equal((await app.fetch('/escape-dir/deep/nonexistent')).status, 403);
        // Child under broken/dangling symlink -> 403
        assert.equal((await app.fetch('/broken-dir/child.txt')).status, 403);
        assert.equal((await app.fetch('/broken-dir/sub/child')).status, 403);
        // Missing child under symlink pointing to dotdir inside root -> 403 (dotfile denied)
        assert.equal((await app.fetch('/dot-alias/missing.txt')).status, 403);
      }
    } finally {
      await app.close();
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  // ==========================================================================
  // M-12: resolveCanonicalSiteUrlInfo uses rightmost X-Forwarded-* token
  // ==========================================================================
  it('M-12: resolveCanonicalSiteUrlInfo selects the rightmost non-empty X-Forwarded-Proto and X-Forwarded-Host token', async () => {
    const prevSiteUrl = process.env.SITE_URL;
    delete process.env.SITE_URL;
    const app = await createServer(
      defineModule({
        name: 'M12RightmostProxyMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            trustProxy: true,
            seo: {
              sitemap: { routes: ['/'] },
              robots: { allow: ['/'] },
            },
            render: (_ctx, meta) => ({ html: `<p>SITE:${meta?.siteUrl}</p>` }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    try {
      const headers = {
        'x-forwarded-proto': 'http, https, ',
        'x-forwarded-host': 'spoofed.evil.test, real.nulweld.dev, ',
      };
      const htmlRes = await app.fetch(new Request('http://127.0.0.1:4500/', { headers }));
      const html = await htmlRes.text();
      assert.ok(html.includes('SITE:https://real.nulweld.dev'), `Expected rightmost origin, got: ${html}`);
      assert.equal(html.includes('spoofed.evil.test'), false);

      const smRes = await app.fetch(new Request('http://127.0.0.1:4500/sitemap.xml', { headers }));
      const xml = await smRes.text();
      assert.ok(xml.includes('<loc>https://real.nulweld.dev/</loc>'));
      assert.equal(xml.includes('spoofed.evil.test'), false);
    } finally {
      if (prevSiteUrl === undefined) delete process.env.SITE_URL;
      else process.env.SITE_URL = prevSiteUrl;
      await app.close();
    }
  });

  // ==========================================================================
  // M-13: computeImportMapCspHashes handles HTML5 </script/> & </script attr>
  // ==========================================================================
  it('M-13: computeImportMapCspHashes terminates on HTML5 </script/> and </script attr> without hashing subsequent scripts', () => {
    const json = '{"imports":{"@nulweld/web":"/app.js"}}';
    const expected = computeImportMapCspHashes(`<script type="importmap">${json}</script>`);
    assert.equal(expected.length, 1);

    const slashClosed = computeImportMapCspHashes(
      `<script type="importmap">${json}</script/><script>alert(1)</script>`,
    );
    assert.deepEqual(slashClosed, expected, '</script/> must close the importmap script element');

    const attrClosed = computeImportMapCspHashes(
      `<script type="importmap">${json}</script foo="bar"><script>alert(2)</script>`,
    );
    assert.deepEqual(attrClosed, expected, '</script attr> must close the importmap script element');

    // Non-closing </scriptx> inside script body must NOT prematurely close the tag
    const jsonWithScriptx = '{"imports":{"x":"</scriptx>"}}';
    const nonClosing = computeImportMapCspHashes(`<script type="importmap">${jsonWithScriptx}</script>`);
    assert.equal(nonClosing.length, 1);
    assert.notEqual(nonClosing[0], expected[0]);
  });

  // ==========================================================================
  // M-14: WebAppModule SSR suppresses static serving of ssrEntry & templatePath
  // ==========================================================================
  it('M-14: WebAppModule in SSR mode suppresses static serving of ssrEntry and custom templatePath inside root', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-m14-suppress-'));
    const entryPath = path.join(tmpDir, 'entry-server.mjs');
    const customTplPath = path.join(tmpDir, 'shell.html');
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<!doctype html><html><body>ROOT_INDEX</body></html>', 'utf8');
    fs.writeFileSync(customTplPath, '<!doctype html><html><body>SHELL:<!--ssr-outlet--></body></html>', 'utf8');
    fs.writeFileSync(
      entryPath,
      `export const SECRET_TOKEN = 'server-only-source';\nexport function render() { return { html: '<main>SSR_OK</main>' }; }\n`,
      'utf8',
    );
    fs.writeFileSync(path.join(tmpDir, 'client.js'), 'console.log("public-client");\n', 'utf8');

    const app = await createServer(
      defineModule({
        name: 'M14SuppressMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            root: tmpDir,
            ssrEntry: entryPath,
            templatePath: customTplPath,
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    try {
      // SSR home route works using custom shell + entry-server.mjs
      const homeRes = await app.fetch('/');
      assert.equal(homeRes.status, 200);
      assert.ok((await homeRes.text()).includes('SHELL:<main>SSR_OK</main>'));

      // ssrEntry and custom templatePath MUST NOT be served statically
      const entryRes = await app.fetch('/entry-server.mjs');
      assert.equal(entryRes.status, 404, 'ssrEntry inside root must not be served statically');

      const tplRes = await app.fetch('/shell.html');
      assert.equal(tplRes.status, 404, 'custom templatePath inside root must not be served statically');

      const idxRes = await app.fetch('/index.html');
      assert.equal(idxRes.status, 404, 'root index.html must not be served statically in SSR mode');

      // Normal static assets inside root remain served
      const assetRes = await app.fetch('/client.js');
      assert.equal(assetRes.status, 200);
      assert.ok((await assetRes.text()).includes('public-client'));
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // ==========================================================================
  // M-15 & L-3: Content-Length on in-memory responses + null-body Vary in compress()
  // ==========================================================================
  it('M-15 & L-3: sets Content-Length on controller/error/SEO bodies so compress() honors threshold, and preserves Vary on null-body 200', async () => {
    const bigRepeated = 'compressible-json-data-'.repeat(120);
    const Ctrl = defineController('/m15', {
      routes: {
        tinyJson: route.get('/tiny-json', () => ({ ok: true })),
        tinyText: route.get('/tiny-text', () => 'hello'),
        tinyErr: route.get('/tiny-err', () => {
          throw new BadRequestException('nope');
        }),
        bigJson: route.get('/big-json', () => ({ data: bigRepeated })),
        nullBody200: route.get('/null-200', () => new Response(null, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })),
      },
    });

    const app = await createServer(
      defineModule({
        name: 'M15L3Mod',
        controllers: [Ctrl],
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            seo: {
              siteUrl: 'https://nulweld.dev',
              sitemap: { routes: ['/'] },
              robots: { allow: ['/'] },
            },
            render: () => ({ html: '<p>ok</p>' }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' }, autoInit: false },
    );
    app.use(compress({ threshold: 1024 }));
    await app.init();

    try {
      // Tiny JSON: Content-Length set -> skipped by compress() threshold (no Content-Encoding!)
      const jRes = await app.fetch(new Request('http://127.0.0.1/m15/tiny-json', { headers: { 'accept-encoding': 'br, gzip' } }));
      assert.equal(jRes.status, 200);
      assert.equal(jRes.headers.get('content-encoding'), null);
      assert.equal(jRes.headers.get('content-length'), String(Buffer.byteLength('{"ok":true}')));
      assert.match(jRes.headers.get('vary') || '', /Accept-Encoding/i);

      // Tiny text: Content-Length set -> skipped by threshold
      const tRes = await app.fetch(new Request('http://127.0.0.1/m15/tiny-text', { headers: { 'accept-encoding': 'br, gzip' } }));
      assert.equal(tRes.headers.get('content-encoding'), null);
      assert.equal(tRes.headers.get('content-length'), '5');

      // Tiny RFC 9457 error: Content-Length set -> skipped by threshold
      const eRes = await app.fetch(new Request('http://127.0.0.1/m15/tiny-err', { headers: { 'accept-encoding': 'br, gzip' } }));
      assert.equal(eRes.status, 400);
      assert.equal(eRes.headers.get('content-encoding'), null);
      const eBody = await eRes.text();
      assert.equal(eRes.headers.get('content-length'), String(Buffer.byteLength(eBody, 'utf8')));

      // Tiny /sitemap.xml & /robots.txt: Content-Length set -> skipped by threshold
      const smRes = await app.fetch(new Request('http://127.0.0.1/sitemap.xml', { headers: { 'accept-encoding': 'br, gzip' } }));
      assert.equal(smRes.headers.get('content-encoding'), null);
      const smBody = await smRes.text();
      assert.equal(smRes.headers.get('content-length'), String(Buffer.byteLength(smBody, 'utf8')));

      const robRes = await app.fetch(new Request('http://127.0.0.1/robots.txt', { headers: { 'accept-encoding': 'br, gzip' } }));
      assert.equal(robRes.headers.get('content-encoding'), null);
      const robBody = await robRes.text();
      assert.equal(robRes.headers.get('content-length'), String(Buffer.byteLength(robBody, 'utf8')));

      // Large compressible JSON (> 1024 bytes): buffered compression sets Content-Encoding + smaller Content-Length
      const bigRes = await app.fetch(new Request('http://127.0.0.1/m15/big-json', { headers: { 'accept-encoding': 'gzip' } }));
      assert.equal(bigRes.headers.get('content-encoding'), 'gzip');
      const compLen = Number(bigRes.headers.get('content-length'));
      assert.ok(compLen > 0 && compLen < Buffer.byteLength(bigRepeated));
      const parsed = JSON.parse(gunzipSync(Buffer.from(await bigRes.arrayBuffer())).toString('utf8'));
      assert.equal(parsed.data, bigRepeated);

      // L-3: compressible 200 with null body preserves Vary: Accept-Encoding
      const nullRes = await app.fetch(new Request('http://127.0.0.1/m15/null-200', { headers: { 'accept-encoding': 'br' } }));
      assert.equal(nullRes.status, 200);
      assert.equal(nullRes.headers.get('content-encoding'), null);
      assert.match(nullRes.headers.get('vary') || '', /Accept-Encoding/i);
    } finally {
      await app.close();
    }
  });

  // ==========================================================================
  // M-16: WebAppModule ssrCache merges ctx.responseHeaders & dynamic Vary
  // ==========================================================================
  it('M-16: ssrCache preserves ctx.setHeader() headers on hits (respecting response.headers precedence) and appends dynamic-origin Vary', async () => {
    const prevSiteUrl = process.env.SITE_URL;
    delete process.env.SITE_URL;
    let renderCount = 0;

    const dynApp = await createServer(
      defineModule({
        name: 'M16DynNoProxyMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            ssrHeaders: { 'cache-control': 'public, max-age=60' },
            ssrCache: { ttlMs: 30_000 },
            render: (ctx) => {
              renderCount++;
              ctx.setHeader('X-From-Ctx', `ctx-${renderCount}`);
              ctx.setHeader('X-Precedence', 'ctx-loses');
              ctx.setHeader('Vary', 'Accept-Language');
              return {
                html: `<p>R${renderCount}</p>`,
                headers: { 'X-Precedence': 'res-wins' },
              };
            },
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    const proxiedApp = await createServer(
      defineModule({
        name: 'M16DynTrustProxyMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            trustProxy: true,
            ssrHeaders: { 'cache-control': 'public, max-age=60' },
            ssrCache: { ttlMs: 30_000 },
            render: () => ({ html: '<p>PROXIED</p>' }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    try {
      // Cache MISS
      const r1 = await dynApp.fetch('http://tenant-a.test/');
      assert.equal(r1.status, 200);
      assert.equal(renderCount, 1);
      assert.equal(r1.headers.get('x-from-ctx'), 'ctx-1');
      assert.equal(r1.headers.get('x-precedence'), 'res-wins');
      const vary1 = r1.headers.get('vary') || '';
      assert.match(vary1, /\bHost\b/i);
      assert.match(vary1, /\bAccept-Language\b/i);
      assert.equal(/X-Forwarded-Host/i.test(vary1), false);

      // Cache HIT must preserve ctx.setHeader(), precedence, and Vary
      const r2 = await dynApp.fetch('http://tenant-a.test/');
      assert.equal(r2.status, 200);
      assert.equal(renderCount, 1);
      assert.equal(r2.headers.get('x-from-ctx'), 'ctx-1');
      assert.equal(r2.headers.get('x-precedence'), 'res-wins');
      const vary2 = r2.headers.get('vary') || '';
      assert.match(vary2, /\bHost\b/i);
      assert.match(vary2, /\bAccept-Language\b/i);

      // Dynamic origin with trustProxy: true emits Host, X-Forwarded-Host, X-Forwarded-Proto in Vary
      const p1 = await proxiedApp.fetch(
        new Request('http://127.0.0.1/', {
          headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'edge.example.com' },
        }),
      );
      const pVary = p1.headers.get('vary') || '';
      assert.match(pVary, /\bHost\b/i);
      assert.match(pVary, /\bX-Forwarded-Host\b/i);
      assert.match(pVary, /\bX-Forwarded-Proto\b/i);
    } finally {
      if (prevSiteUrl === undefined) delete process.env.SITE_URL;
      else process.env.SITE_URL = prevSiteUrl;
      await dynApp.close();
      await proxiedApp.close();
    }
  });

  // ==========================================================================
  // M-17 & M-18: createSsrMiddleware malformed % escape + null-body statuses
  // ==========================================================================
  it('M-17 & M-18: createSsrMiddleware fails closed on malformed % escapes and handles 204/205/304 null-body SSR statuses', async () => {
    let renderedPaths = [];
    const app = await createServer(
      defineModule({
        name: 'M17M18Mod',
        imports: [
          SsrModule.forRoot({
            exclude: ['/api/*'],
            render: (ctx) => {
              renderedPaths.push(ctx.pathname);
              if (ctx.pathname === '/s204') return { html: '', status: 204 };
              if (ctx.pathname === '/s205') return { html: '', status: 205 };
              if (ctx.pathname === '/s304') return { html: '', status: 304, headers: { etag: '"v1"' } };
              return { html: `<p>${ctx.pathname}</p>` };
            },
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    try {
      // M-17: Malformed % escape must fail closed to next() (404), NEVER calling render()
      const badRes = await app.fetch('http://127.0.0.1/%61pi/%ZZ');
      assert.equal(badRes.status, 404);
      assert.equal(renderedPaths.length, 0, 'Malformed % escape must not invoke SSR render()');

      // M-18: 204, 205, 304 return cleanly with null body and no content-length (no 500 TypeError)
      for (const status of [204, 205, 304]) {
        const res = await app.fetch(`http://127.0.0.1/s${status}`);
        assert.equal(res.status, status, `Expected status ${status}, got ${res.status}`);
        assert.equal(res.headers.get('content-length'), null);
        assert.equal(await res.text(), '');
      }
      const res304 = await app.fetch('http://127.0.0.1/s304');
      assert.equal(res304.headers.get('etag'), '"v1"');
    } finally {
      await app.close();
    }
  });

  // ==========================================================================
  // L-4: TypeScript declaration parity checks
  // ==========================================================================
  it('L-4: index.d.ts declares WebSocketGatewayRuntime.handleUpgrade & isProductionEnv, decorators.d.ts uses whitelist: true', () => {
    const indexDts = fs.readFileSync(path.join(REPO_ROOT, 'packages', 'server', 'index.d.ts'), 'utf8');
    const decoratorsDts = fs.readFileSync(path.join(REPO_ROOT, 'packages', 'server', 'decorators.d.ts'), 'utf8');

    assert.match(
      indexDts,
      /handleUpgrade\(req:\s*IncomingMessage,\s*socket:\s*Socket,\s*head:\s*Buffer,\s*params:\s*Record<string,\s*string>\):\s*Promise<void>;/,
    );
    assert.match(indexDts, /export declare function isProductionEnv\(\):\s*boolean;/);
    assert.match(indexDts, /bodyOptions\?:\s*BodyParserOptions;/);
    assert.equal(decoratorsDts.includes('ValidationPipe({ transform: true })'), false);
    assert.ok(decoratorsDts.includes('ValidationPipe({ whitelist: true })'));
  });

  // ==========================================================================
  // L-5: csrf({ secret }) forwards app bodyOptions and options.bodyOptions
  // ==========================================================================
  it('L-5: csrf({ secret }) forwards app-level bodyOptions and csrf options.bodyOptions to parseRequestBody', async () => {
    const secret = 'l5-csrf-secret-0123456789abcdef';
    const SubmitCtrl = defineController('/l5', {
      routes: {
        token: route.get('/token', (ctx) => ({ csrf: ctx.state.get('csrfToken') })),
        submit: route.post('/submit', (ctx) => ({ ok: true, body: ctx.body })),
      },
    });

    // 1. App-level bodyOptions.maxBytes = 120 enforced by csrf() lazy body parsing
    const app1 = await createServer(
      defineModule({ name: 'L5AppBodyOptsMod', controllers: [SubmitCtrl] }),
      {
        accessLog: false,
        shutdownHooks: false,
        logger: { level: 'silent' },
        bodyOptions: { maxBytes: 120 },
        autoInit: false,
      },
    );
    app1.use(csrf({ secret }));
    await app1.init();

    // 2. Per-middleware csrf({ bodyOptions }) overrides looser app-level bodyOptions
    const app2 = await createServer(
      defineModule({ name: 'L5CsrfBodyOptsMod', controllers: [SubmitCtrl] }),
      {
        accessLog: false,
        shutdownHooks: false,
        logger: { level: 'silent' },
        bodyOptions: { maxBytes: 4096 },
        autoInit: false,
      },
    );
    app2.use(csrf({ secret, bodyOptions: { maxBytes: 100 } }));
    await app2.init();

    try {
      const tokRes1 = await app1.fetch('http://127.0.0.1/l5/token');
      const { csrf: tok1 } = await tokRes1.json();
      assert.ok(tok1);

      // Oversized JSON body (> 120 bytes) without X-CSRF-Token header -> 413 Payload Too Large!
      const bigRes1 = await app1.fetch(
        new Request('http://127.0.0.1/l5/submit', {
          method: 'POST',
          headers: {
            origin: 'http://127.0.0.1',
            cookie: `csrf-token=${tok1}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ _csrf: tok1, pad: 'x'.repeat(200) }),
        }),
      );
      assert.equal(bigRes1.status, 413, 'csrf() must honor app-level bodyOptions.maxBytes');

      // Small valid body (<= 120 bytes) succeeds with 200
      const okRes1 = await app1.fetch(
        new Request('http://127.0.0.1/l5/submit', {
          method: 'POST',
          headers: {
            origin: 'http://127.0.0.1',
            cookie: `csrf-token=${tok1}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ _csrf: tok1 }),
        }),
      );
      assert.equal(okRes1.status, 200);

      // Per-middleware csrf({ bodyOptions: { maxBytes: 100 } }) overrides app's 4096
      const tokRes2 = await app2.fetch('http://127.0.0.1/l5/token');
      const { csrf: tok2 } = await tokRes2.json();
      const bigRes2 = await app2.fetch(
        new Request('http://127.0.0.1/l5/submit', {
          method: 'POST',
          headers: {
            origin: 'http://127.0.0.1',
            cookie: `csrf-token=${tok2}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ _csrf: tok2, pad: 'y'.repeat(150) }),
        }),
      );
      assert.equal(bigRes2.status, 413, 'csrf({ bodyOptions }) must enforce stricter byte limit');
    } finally {
      await app1.close();
      await app2.close();
    }
  });
});
