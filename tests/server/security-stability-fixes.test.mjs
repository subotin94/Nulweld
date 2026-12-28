// @ts-check
/**
 * Targeted regression tests for @nulweld/server review findings:
 * C-1, H-7, H-8, H-9, H-10, M-12, M-13, M-14, M-15, L-6, L-7, L-8, L-9.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

import {
  AuthGuard,
  AuthModule,
  Controller,
  Get,
  HealthModule,
  Injectable,
  Inject,
  JwtService,
  NodeHttp2Adapter,
  PARAM_TYPES_META,
  Public,
  RequirePermissions,
  RequireRoles,
  SetMetadata,
  SsrModule,
  StaticAssetsModule,
  URLPatternCompat,
  UseGuards,
  WebAppModule,
  createServer,
  csrf,
  defineController,
  defineGateway,
  defineModule,
  parseCronExpression,
  route,
} from '../../packages/server/index.js';
import { readClassInjectionSpec } from '../../packages/server/di.js';
import { setOwnMeta } from '../../packages/server/metadata.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

/**
 * Pure-Node zero-dependency self-signed X.509 v3 certificate generator for TLS + ALPN tests.
 * @returns {{ key: string, cert: string }}
 */
function createSelfSignedTlsCert() {
  const encodeLen = (n) => {
    if (n < 0x80) return Buffer.from([n]);
    if (n < 0x100) return Buffer.from([0x81, n]);
    return Buffer.from([0x82, (n >> 8) & 0xff, n & 0xff]);
  };
  const tag = (t, body) => Buffer.concat([Buffer.from([t]), encodeLen(body.length), body]);
  const seq = (...parts) => tag(0x30, Buffer.concat(parts));
  const set = (...parts) => tag(0x31, Buffer.concat(parts));
  const int = (buf) => tag(0x02, buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf);
  const oid = (bytes) => tag(0x06, Buffer.from(bytes));
  const nul = () => Buffer.from([0x05, 0x00]);
  const utf8 = (s) => tag(0x0c, Buffer.from(s, 'utf8'));
  const utc = (d) => {
    const pad = (n) => String(n).padStart(2, '0');
    const s =
      pad(d.getUTCFullYear() % 100) +
      pad(d.getUTCMonth() + 1) +
      pad(d.getUTCDate()) +
      pad(d.getUTCHours()) +
      pad(d.getUTCMinutes()) +
      pad(d.getUTCSeconds()) +
      'Z';
    return tag(0x17, Buffer.from(s, 'ascii'));
  };
  const bits = (buf) => tag(0x03, Buffer.concat([Buffer.from([0]), buf]));

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const sha256WithRsa = seq(oid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]), nul());
  const subject = seq(set(seq(oid([0x55, 0x04, 0x03]), utf8('127.0.0.1'))));
  const now = Date.now();
  const notBefore = new Date(now - 24 * 60 * 60 * 1000);
  const notAfter = new Date(now + 365 * 24 * 60 * 60 * 1000);
  const serial = crypto.randomBytes(8);
  serial[0] = serial[0] & 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  const tbs = seq(
    tag(0xa0, int(Buffer.from([2]))),
    int(serial),
    sha256WithRsa,
    subject,
    seq(utc(notBefore), utc(notAfter)),
    subject,
    publicKey,
  );
  const signature = crypto.sign('sha256', tbs, privateKey);
  const der = seq(tbs, sha256WithRsa, bits(signature));
  const pemBody = der.toString('base64').match(/.{1,64}/g)?.join('\n') || '';
  const cert = `-----BEGIN CERTIFICATE-----\n${pemBody}\n-----END CERTIFICATE-----\n`;
  return { key: String(privateKey), cert };
}

/**
 * Send a raw TCP HTTP/1.1 request and wait for socket EOF / response.
 * @param {number} port
 * @param {string | Buffer} payload
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<{ statusCode: number, raw: string, closedByPeer: boolean }>}
 */
function sendRawTcpRequest(port, payload, opts = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const chunks = [];
    let closedByPeer = false;
    socket.setTimeout(opts.timeoutMs ?? 4000);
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
    socket.on('connect', () => {
      socket.write(payload);
    });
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

describe('@nulweld/server — Security & Stability Regression Fixes (C-1, H-7..H-10, M-12..M-15, L-6..L-9)', () => {
  // ==========================================================================
  // C-1: Unauthenticated 1-Packet Remote Crash on Early Responses w/ Unread Body
  // ==========================================================================
  it('C-1: NodeHttpAdapter survives early 404/401/413 with unread/partial POST body, streaming POSTs, and client aborts without uncaughtException', async () => {
    const JWT_SECRET = 'c1-socket-crash-secret-0123456789abcdef';
    let abortHandled = false;

    const TestCtrl = defineController('/api', {
      routes: {
        ok: route.get('/ok', { public: true, handler: () => ({ alive: true }) }),
        protected: route.post('/protected', {
          guards: [AuthGuard],
          handler: (ctx) => ({ user: ctx.user, body: ctx.body }),
        }),
        upload: route.post('/upload', {
          public: true,
          handler: (ctx) => ({ received: ctx.body }),
        }),
        echo: route.post('/echo', {
          public: true,
          handler: async (ctx) => {
            const text = typeof ctx.body === 'string' ? ctx.body : JSON.stringify(ctx.body);
            return { len: text.length, head: text.slice(0, 8), tail: text.slice(-8) };
          },
        }),
        slowRead: route.post('/slow-read', {
          public: true,
          handler: async (ctx) => {
            try {
              const reader = ctx.request.body?.getReader();
              if (reader) {
                while (true) {
                  const { done } = await reader.read();
                  if (done) break;
                }
              }
            } catch {
              abortHandled = true;
            }
            return { aborted: abortHandled };
          },
        }),
      },
    });

    const AppMod = defineModule({
      name: 'C1SocketApp',
      imports: [AuthModule.forRoot({ jwt: { secret: JWT_SECRET } })],
      controllers: [TestCtrl],
    });

    const app = await createServer(AppMod, {
      accessLog: false,
      shutdownHooks: false,
      logger: { level: 'silent' },
      bodyOptions: { maxBytes: 128, maxTextBytes: 256 * 1024, maxJsonBytes: 256 * 1024 },
    });

    const { port, url } = await app.listen(0, '127.0.0.1');
    try {
      // 1a. Single raw TCP packet: POST /does-not-exist with Content-Length: 10000 and partial body "hello"
      const r404 = await sendRawTcpRequest(
        port,
        `POST /does-not-exist HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 10000\r\n\r\nhello`,
      );
      assert.equal(r404.statusCode, 404, `Expected 404, got ${r404.statusCode}: ${r404.raw}`);
      assert.match(r404.raw, /^connection:\s*close\r?$/im, 'Early 404 with unread body must emit Connection: close');
      assert.equal(r404.closedByPeer, true, 'Server must close socket after early 404 with unread body');

      // 1b. Single raw TCP packet: unauthenticated POST /api/protected with unread body -> 401
      const r401 = await sendRawTcpRequest(
        port,
        `POST /api/protected HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 10000\r\n\r\n{"partial":`,
      );
      assert.equal(r401.statusCode, 401, `Expected 401, got ${r401.statusCode}`);
      assert.match(r401.raw, /^connection:\s*close\r?$/im);
      assert.equal(r401.closedByPeer, true);

      // 1c. Mid-stream 413 on chunked POST /api/upload exceeding maxBytes (128)
      const chunk50 = 'a'.repeat(50);
      const chunk100 = 'b'.repeat(100);
      const r413 = await sendRawTcpRequest(
        port,
        `POST /api/upload HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n` +
          `${chunk50.length.toString(16)}\r\n${chunk50}\r\n` +
          `${chunk100.length.toString(16)}\r\n${chunk100}\r\n`,
      );
      assert.equal(r413.statusCode, 413, `Expected 413, got ${r413.statusCode}: ${r413.raw}`);
      assert.match(r413.raw, /^connection:\s*close\r?$/im);
      assert.equal(r413.closedByPeer, true);

      // 1d. Normal large multi-chunk streaming POST body (> 128KB to exercise backpressure)
      const bigBody = `START:${'x'.repeat(150_000)}:END!`;
      const echoRes = await fetch(`${url}/api/echo`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: bigBody,
      });
      assert.equal(echoRes.status, 200);
      const echoJson = await echoRes.json();
      assert.equal(echoJson.len, bigBody.length);
      assert.equal(echoJson.head, 'START:xx');
      assert.equal(echoJson.tail, 'xxx:END!');

      // 1e. Client aborts mid-POST
      const abortSock = net.connect(port, '127.0.0.1');
      await new Promise((r) => abortSock.once('connect', r));
      abortSock.write(
        `POST /api/slow-read HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: text/plain\r\nContent-Length: 50000\r\n\r\npartial`,
      );
      await new Promise((r) => setTimeout(r, 40));
      abortSock.destroy();
      await new Promise((r) => setTimeout(r, 60));

      // Server must still be completely healthy after all hostile packets
      const okRes = await fetch(`${url}/api/ok`);
      assert.equal(okRes.status, 200);
      assert.deepEqual(await okRes.json(), { alive: true });
    } finally {
      await app.close({ drainTimeoutMs: 500 });
    }
  });

  // ==========================================================================
  // H-7: Inherited Base-Method @Public() vs Derived-Class RBAC / isPublic:false
  // ==========================================================================
  it('H-7: derived-class @RequireRoles, @RequirePermissions, @UseGuards(RequireRoles), and @SetMetadata(isPublic,false) override inherited base-method @Public()', async () => {
    const JWT_SECRET = 'h7-inherited-public-secret-0123456789abcdef';

    class BasePublicMethods {
      secret() {
        return { ok: true };
      }
    }
    Get('/secret')(
      BasePublicMethods.prototype,
      'secret',
      Object.getOwnPropertyDescriptor(BasePublicMethods.prototype, 'secret'),
    );
    Public()(
      BasePublicMethods.prototype,
      'secret',
      Object.getOwnPropertyDescriptor(BasePublicMethods.prototype, 'secret'),
    );

    // Derived A: @RequireRoles('ADMIN') on child class
    class ChildRoles extends BasePublicMethods {}
    Controller('/h7-roles')(ChildRoles);
    RequireRoles('ADMIN')(ChildRoles);

    // Derived B: @RequirePermissions('audit.read') on child class
    class ChildPerms extends BasePublicMethods {}
    Controller('/h7-perms')(ChildPerms);
    RequirePermissions('audit.read')(ChildPerms);

    // Derived C: @UseGuards(RequireRoles('ADMIN')) on child class
    class ChildUseGuardRoles extends BasePublicMethods {}
    Controller('/h7-guard-roles')(ChildUseGuardRoles);
    UseGuards(RequireRoles('ADMIN'))(ChildUseGuardRoles);

    // Derived D: @SetMetadata('isPublic', false) on child class
    class ChildExplicitPrivate extends BasePublicMethods {}
    Controller('/h7-private')(ChildExplicitPrivate);
    SetMetadata('isPublic', false)(ChildExplicitPrivate);

    // Derived E: no RBAC on child class -> base-method @Public() remains public
    class ChildInheritsPublic extends BasePublicMethods {}
    Controller('/h7-public')(ChildInheritsPublic);

    // Same-class control: class @RequireRoles('ADMIN') + same-class method @Public() -> method @Public() wins
    class SameClassOverride {
      open() {
        return { open: true };
      }
      closed() {
        return { closed: true };
      }
    }
    Controller('/h7-same')(SameClassOverride);
    RequireRoles('ADMIN')(SameClassOverride);
    Get('/open')(
      SameClassOverride.prototype,
      'open',
      Object.getOwnPropertyDescriptor(SameClassOverride.prototype, 'open'),
    );
    Public()(
      SameClassOverride.prototype,
      'open',
      Object.getOwnPropertyDescriptor(SameClassOverride.prototype, 'open'),
    );
    Get('/closed')(
      SameClassOverride.prototype,
      'closed',
      Object.getOwnPropertyDescriptor(SameClassOverride.prototype, 'closed'),
    );

    const AppMod = defineModule({
      name: 'H7Mod',
      imports: [AuthModule.forRoot({ jwt: { secret: JWT_SECRET } })],
      controllers: [
        ChildRoles,
        ChildPerms,
        ChildUseGuardRoles,
        ChildExplicitPrivate,
        ChildInheritsPublic,
        SameClassOverride,
      ],
    });

    const app = await createServer(AppMod, { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } });
    app.useGlobalGuards(AuthGuard);
    const jwt = app.get(JwtService);
    const userToken = jwt.sign({ sub: 'u1', roles: ['USER'], permissions: [] });
    const adminToken = jwt.sign({ sub: 'a1', roles: ['ADMIN'], permissions: ['audit.read'] });

    try {
      // Unauthenticated requests to derived protected controllers MUST be 401
      for (const p of ['/h7-roles/secret', '/h7-perms/secret', '/h7-guard-roles/secret', '/h7-private/secret', '/h7-same/closed']) {
        const res = await app.fetch(p);
        assert.equal(res.status, 401, `Unauthenticated GET ${p} must be 401, got ${res.status}`);
      }

      // USER without role/perm gets 403 on RBAC controllers, 200 on auth-only /h7-private
      for (const p of ['/h7-roles/secret', '/h7-perms/secret', '/h7-guard-roles/secret', '/h7-same/closed']) {
        const res = await app.fetch(p, { headers: { authorization: `Bearer ${userToken}` } });
        assert.equal(res.status, 403, `USER GET ${p} must be 403, got ${res.status}`);
      }
      assert.equal(
        (await app.fetch('/h7-private/secret', { headers: { authorization: `Bearer ${userToken}` } })).status,
        200,
      );

      // ADMIN with audit.read succeeds on all protected routes
      for (const p of ['/h7-roles/secret', '/h7-perms/secret', '/h7-guard-roles/secret', '/h7-same/closed']) {
        const res = await app.fetch(p, { headers: { authorization: `Bearer ${adminToken}` } });
        assert.equal(res.status, 200, `ADMIN GET ${p} must be 200, got ${res.status}`);
      }

      // Non-regression: inherited public (without child RBAC) and same-class method @Public() stay public
      assert.equal((await app.fetch('/h7-public/secret')).status, 200);
      assert.equal((await app.fetch('/h7-same/open')).status, 200);
    } finally {
      await app.close();
    }
  });

  // ==========================================================================
  // H-8: HealthModule.forRoot({ guards }) Defaults isPublic to guards.length === 0
  // ==========================================================================
  it('H-8: HealthModule.forRoot({ guards: [AuthGuard, ...] }) disables default isPublic so AuthGuard & RBAC guards are enforced', async () => {
    const JWT_SECRET = 'h8-health-guard-secret-0123456789abcdef';

    const guardedApp = await createServer(
      defineModule({
        name: 'H8GuardedHealthMod',
        imports: [
          AuthModule.forRoot({ jwt: { secret: JWT_SECRET } }),
          HealthModule.forRoot({ guards: [AuthGuard, RequireRoles('OPS')] }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    const defaultApp = await createServer(
      defineModule({
        name: 'H8DefaultHealthMod',
        imports: [
          AuthModule.forRoot({ jwt: { secret: JWT_SECRET } }),
          HealthModule.forRoot(),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );
    defaultApp.useGlobalGuards(AuthGuard);

    const explicitPublicApp = await createServer(
      defineModule({
        name: 'H8ExplicitPublicHealthMod',
        imports: [
          AuthModule.forRoot({ jwt: { secret: JWT_SECRET } }),
          HealthModule.forRoot({ guards: [AuthGuard], public: true }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    const jwt = guardedApp.get(JwtService);
    const userToken = jwt.sign({ sub: 'u1', roles: ['USER'] });
    const opsToken = jwt.sign({ sub: 'o1', roles: ['OPS'] });

    try {
      // Guarded health endpoints reject unauthenticated (401) and non-OPS (403), allow OPS (200)
      assert.equal((await guardedApp.fetch('/health/live')).status, 401);
      assert.equal((await guardedApp.fetch('/health/ready')).status, 401);
      assert.equal((await guardedApp.fetch('/health/live', { headers: { authorization: `Bearer ${userToken}` } })).status, 403);
      assert.equal((await guardedApp.fetch('/health/ready', { headers: { authorization: `Bearer ${userToken}` } })).status, 403);
      assert.equal((await guardedApp.fetch('/health/live', { headers: { authorization: `Bearer ${opsToken}` } })).status, 200);
      assert.equal((await guardedApp.fetch('/health/ready', { headers: { authorization: `Bearer ${opsToken}` } })).status, 200);

      // Default HealthModule.forRoot() (no guards) remains public even with global AuthGuard
      assert.equal((await defaultApp.fetch('/health/live')).status, 200);
      assert.equal((await defaultApp.fetch('/health/ready')).status, 200);

      // Explicit public: true override still honored
      assert.equal((await explicitPublicApp.fetch('/health/live')).status, 200);
    } finally {
      await guardedApp.close();
      await defaultApp.close();
      await explicitPublicApp.close();
    }
  });

  // ==========================================================================
  // H-9: _runExceptionFilters Preserves ctx.responseHeaders + ssrCache Isolation
  // ==========================================================================
  it('H-9: discarded 404 does not drain csrf() Set-Cookie / outer headers, and ssrCache never leaks outer per-request headers across users', async () => {
    const CSRF_SECRET = 'h9-csrf-ssr-secret-0123456789abcdef';
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-h9-'));
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<!doctype html><html><body>SPA_INDEX</body></html>', 'utf8');

    // 4a. WebAppModule SSR + csrf({ secret }) + outer header + ssrCache: true
    let csrfRenderCount = 0;
    const csrfSsrApp = await createServer(
      defineModule({
        name: 'H9CsrfSsrMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            ssrHeaders: { 'cache-control': 'public, max-age=60' },
            ssrCache: { ttlMs: 30_000 },
            render: (ctx) => {
              csrfRenderCount++;
              return { html: `<p>CSRF:${ctx.state.get('csrfToken')}</p>` };
            },
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' }, autoInit: false },
    );
    let outerReqCounter = 0;
    csrfSsrApp.use(async (ctx, next) => {
      outerReqCounter++;
      ctx.setHeader('X-Outer-Req', `req-${outerReqCounter}`);
      return next();
    });
    csrfSsrApp.use(csrf({ secret: CSRF_SECRET }));
    await csrfSsrApp.init();

    // 4b. StaticAssetsModule spaFallback + SsrModule afterRoutes with csrf({ secret })
    const spaApp = await createServer(
      defineModule({
        name: 'H9SpaCsrfMod',
        imports: [StaticAssetsModule.forRoot({ root: tmpDir, spaFallback: true })],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' }, autoInit: false },
    );
    spaApp.use(csrf({ secret: CSRF_SECRET }));
    await spaApp.init();

    const ssrAfterApp = await createServer(
      defineModule({
        name: 'H9SsrAfterCsrfMod',
        imports: [SsrModule.forRoot({ afterRoutes: true, render: () => ({ html: '<p>AFTER_SSR</p>' }) })],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' }, autoInit: false },
    );
    ssrAfterApp.use(csrf({ secret: CSRF_SECRET }));
    await ssrAfterApp.init();

    // 4c. ssrCache isolation: outer per-request nonce header MUST NOT be cached into ssrResponseCache
    let cacheRenderCount = 0;
    let nonceCounter = 0;
    const cacheIsoApp = await createServer(
      defineModule({
        name: 'H9CacheIsoMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            ssrHeaders: { 'cache-control': 'public, max-age=60' },
            ssrCache: { ttlMs: 30_000 },
            render: (ctx) => {
              cacheRenderCount++;
              ctx.setHeader('X-Render-Header', `from-render-${cacheRenderCount}`);
              return { html: `<p>CACHED:${cacheRenderCount}</p>` };
            },
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' }, autoInit: false },
    );
    cacheIsoApp.use(async (ctx, next) => {
      nonceCounter++;
      ctx.setHeader('X-Per-Request-Nonce', `nonce-${nonceCounter}`);
      return next();
    });
    await cacheIsoApp.init();

    try {
      // User A hits SSR page without CSRF cookie -> must get 200, Set-Cookie, X-Outer-Req, private/no-store
      const resA = await csrfSsrApp.fetch('http://127.0.0.1/dashboard');
      assert.equal(resA.status, 200);
      const cookiesA = resA.headers.getSetCookie();
      assert.ok(cookiesA.some((c) => c.startsWith('csrf-token=')), 'User A SSR response must include csrf Set-Cookie');
      assert.equal(resA.headers.get('x-outer-req'), 'req-1');
      assert.equal(resA.headers.get('cache-control'), 'private, no-store', 'Set-Cookie SSR page must downgrade public Cache-Control');
      const htmlA = await resA.text();

      // User B hits same SSR page without CSRF cookie -> MUST NOT receive User A's cached HTML or CSRF token!
      const resB = await csrfSsrApp.fetch('http://127.0.0.1/dashboard');
      assert.equal(resB.status, 200);
      assert.equal(csrfRenderCount, 2, 'Set-Cookie SSR response must NOT be served from ssrCache to User B');
      const cookiesB = resB.headers.getSetCookie();
      assert.ok(cookiesB.some((c) => c.startsWith('csrf-token=')), 'User B SSR response must include its own csrf Set-Cookie');
      assert.equal(resB.headers.get('x-outer-req'), 'req-2');
      const htmlB = await resB.text();
      assert.notEqual(htmlA, htmlB, 'User A and User B must receive distinct CSRF tokens in rendered HTML');

      // StaticAssetsModule spaFallback & SsrModule afterRoutes preserve csrf Set-Cookie
      const spaRes = await spaApp.fetch('http://127.0.0.1/app/page');
      assert.equal(spaRes.status, 200);
      assert.ok(spaRes.headers.getSetCookie().some((c) => c.startsWith('csrf-token=')));

      const ssrAfterRes = await ssrAfterApp.fetch('http://127.0.0.1/app/page');
      assert.equal(ssrAfterRes.status, 200);
      assert.ok(ssrAfterRes.headers.getSetCookie().some((c) => c.startsWith('csrf-token=')));

      // ssrCache isolation: cache HIT preserves X-Render-Header while emitting fresh per-request X-Per-Request-Nonce
      const iso1 = await cacheIsoApp.fetch('http://127.0.0.1/home');
      assert.equal(iso1.status, 200);
      assert.equal(cacheRenderCount, 1);
      assert.equal(iso1.headers.get('x-per-request-nonce'), 'nonce-1');
      assert.equal(iso1.headers.get('x-render-header'), 'from-render-1');

      const iso2 = await cacheIsoApp.fetch('http://127.0.0.1/home');
      assert.equal(iso2.status, 200);
      assert.equal(cacheRenderCount, 1, 'Second request must hit ssrCache');
      assert.equal(iso2.headers.get('x-per-request-nonce'), 'nonce-2', 'Cache hit must NEVER leak User 1 outer nonce');
      assert.equal(iso2.headers.get('x-render-header'), 'from-render-1', 'Cache hit must preserve render-added header');
    } finally {
      await csrfSsrApp.close();
      await spaApp.close();
      await ssrAfterApp.close();
      await cacheIsoApp.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // ==========================================================================
  // H-10: NodeHttp2Adapter TLS ALPN http/1.1 Fallback Connection: close & Socket Close
  // ==========================================================================
  it('H-10: NodeHttp2Adapter TLS allowHTTP1 fallback preserves Connection: close, closes sockets on 413/early 404 without crashing, and keeps h2 working', async () => {
    const tlsCreds = createSelfSignedTlsCert();

    const ApiCtrl = defineController('/h10', {
      routes: {
        echo: route.post('/echo', (ctx) => ({ body: ctx.body })),
        ping: route.get('/ping', () => ({ pong: true })),
      },
    });

    const adapter = new NodeHttp2Adapter({ tls: tlsCreds, allowHTTP1: true });
    const app = await createServer(
      defineModule({ name: 'H10TlsMod', controllers: [ApiCtrl] }),
      {
        adapter,
        accessLog: false,
        shutdownHooks: false,
        logger: { level: 'silent' },
        bodyOptions: { maxBytes: 120 },
      },
    );

    const { port, url } = await app.listen(0, '127.0.0.1');

    /**
     * Send a raw HTTP/1.1 request over TLS negotiating ALPN `http/1.1`.
     * @param {string} rawReq
     */
    const sendTlsHttp1 = (rawReq) =>
      new Promise((resolve, reject) => {
        const sock = tls.connect({
          host: '127.0.0.1',
          port,
          ALPNProtocols: ['http/1.1'],
          rejectUnauthorized: false,
        });
        const chunks = [];
        let alpn = '';
        let closedByPeer = false;
        sock.setTimeout(4000);
        sock.on('timeout', () => {
          sock.destroy();
          const raw = Buffer.concat(chunks).toString('utf8');
          const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(raw);
          resolve({ alpn, statusCode: m ? Number(m[1]) : 0, raw, closedByPeer: false });
        });
        sock.on('error', (err) => {
          if (chunks.length > 0) {
            const raw = Buffer.concat(chunks).toString('utf8');
            const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(raw);
            resolve({ alpn, statusCode: m ? Number(m[1]) : 0, raw, closedByPeer: true });
          } else {
            reject(err);
          }
        });
        sock.on('secureConnect', () => {
          alpn = String(sock.alpnProtocol || '');
          sock.write(rawReq);
        });
        sock.on('data', (c) => chunks.push(c));
        sock.on('end', () => {
          closedByPeer = true;
        });
        sock.on('close', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(raw);
          resolve({ alpn, statusCode: m ? Number(m[1]) : 0, raw, closedByPeer });
        });
      });

    try {
      // 5a. TLS ALPN http/1.1 fallback: early 404 with unread partial body -> Connection: close + socket closed + zero crash
      const r404 = await sendTlsHttp1(
        `POST /missing HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 10000\r\n\r\nhello`,
      );
      assert.equal(r404.alpn, 'http/1.1', 'TLS client must negotiate http/1.1 fallback');
      assert.equal(r404.statusCode, 404);
      assert.match(r404.raw, /^connection:\s*close\r?$/im, 'HTTP/1.1 fallback must NOT strip Connection: close');
      assert.equal(r404.closedByPeer, true, 'HTTP/1.1 fallback must close keep-alive socket on early 404 w/ unread body');

      // 5b. TLS ALPN http/1.1 fallback: 413 Payload Too Large -> Connection: close + socket closed
      const bigPayload = JSON.stringify({ pad: 'z'.repeat(200) });
      const r413 = await sendTlsHttp1(
        `POST /h10/echo HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(bigPayload)}\r\n\r\n${bigPayload}`,
      );
      assert.equal(r413.alpn, 'http/1.1');
      assert.equal(r413.statusCode, 413);
      assert.match(r413.raw, /^connection:\s*close\r?$/im, 'HTTP/1.1 fallback 413 must emit Connection: close');
      assert.equal(r413.closedByPeer, true, 'HTTP/1.1 fallback 413 must close socket after flush');

      // 5c. TLS ALPN http/1.1 fallback: normal small POST works
      const okPayload = JSON.stringify({ ok: 1 });
      const r200 = await sendTlsHttp1(
        `POST /h10/echo HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(okPayload)}\r\nConnection: close\r\n\r\n${okPayload}`,
      );
      assert.equal(r200.alpn, 'http/1.1');
      assert.equal(r200.statusCode, 200);
      assert.ok(r200.raw.includes('{"body":{"ok":1}}'));

      // 5d. Native HTTP/2 over TLS still works and strips forbidden HTTP/1 headers
      const client = http2.connect(url, { rejectUnauthorized: false });
      try {
        const h2Res = await new Promise((resolve, reject) => {
          const req = client.request({
            ':method': 'POST',
            ':path': '/h10/echo',
            'content-type': 'application/json',
          });
          let status = 0;
          let respHeaders = {};
          const chunks = [];
          req.on('response', (h) => {
            status = Number(h[':status']);
            respHeaders = h;
          });
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => resolve({ status, headers: respHeaders, body: Buffer.concat(chunks).toString('utf8') }));
          req.on('error', reject);
          req.end(JSON.stringify({ h2: true }));
        });
        assert.equal(h2Res.status, 200);
        assert.equal(h2Res.headers['connection'], undefined, 'Native HTTP/2 must never emit Connection header');
        assert.equal(h2Res.body, '{"body":{"h2":true}}');
      } finally {
        client.close();
      }
    } finally {
      await app.close({ drainTimeoutMs: 500 });
    }
  });

  // ==========================================================================
  // M-12: WebAppModule SSR Static Suppression Covers Sibling Server Files & .map
  // ==========================================================================
  it('M-12: WebAppModule suppresses all files inside ssrEntry directory (when nested under root) and ${ssrEntry}.map', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-m12-'));
    const serverDir = path.join(tmpDir, 'server');
    const nestedDir = path.join(serverDir, 'internal');
    const siblingPublicDir = path.join(tmpDir, 'server-public');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.mkdirSync(siblingPublicDir, { recursive: true });

    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<!doctype html><html><body><!--ssr-outlet--></body></html>', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'client.js'), 'console.log("client");', 'utf8');
    fs.writeFileSync(path.join(siblingPublicDir, 'ok.js'), 'console.log("ok");', 'utf8');
    fs.writeFileSync(path.join(serverDir, 'entry-server.js'), 'export function render() { return { html: "<main>SSR</main>" }; }\n', 'utf8');
    fs.writeFileSync(path.join(serverDir, 'entry-server.js.map'), '{"version":3,"sources":["secret.ts"]}', 'utf8');
    fs.writeFileSync(path.join(serverDir, 'db-secrets.js'), 'export const SECRET = "leak";', 'utf8');
    fs.writeFileSync(path.join(nestedDir, 'chunk.mjs'), 'export const INTERNAL = 1;', 'utf8');

    // Layout 2: ssrEntry directly inside root
    const flatDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-m12-flat-'));
    fs.writeFileSync(path.join(flatDir, 'index.html'), '<!doctype html><html><body><!--ssr-outlet--></body></html>', 'utf8');
    fs.writeFileSync(path.join(flatDir, 'app.js'), 'console.log("app");', 'utf8');
    fs.writeFileSync(path.join(flatDir, 'entry-server.js'), 'export function render() { return { html: "<main>FLAT</main>" }; }\n', 'utf8');
    fs.writeFileSync(path.join(flatDir, 'entry-server.js.map'), '{"version":3}', 'utf8');

    const nestedApp = await createServer(
      defineModule({
        name: 'M12NestedMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            root: tmpDir,
            ssrEntry: path.join(serverDir, 'entry-server.js'),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    const flatApp = await createServer(
      defineModule({
        name: 'M12FlatMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            root: flatDir,
            ssrEntry: path.join(flatDir, 'entry-server.js'),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    try {
      // Nested dist/server/* must ALL be blocked from static serving
      assert.equal((await nestedApp.fetch('/server/entry-server.js')).status, 404);
      assert.equal((await nestedApp.fetch('/server/entry-server.js.map')).status, 404);
      assert.equal((await nestedApp.fetch('/server/db-secrets.js')).status, 404);
      assert.equal((await nestedApp.fetch('/server/internal/chunk.mjs')).status, 404);

      // Legitimate client files & similarly-prefixed sibling directories remain served
      assert.equal((await nestedApp.fetch('/client.js')).status, 200);
      assert.equal((await nestedApp.fetch('/server-public/ok.js')).status, 200);
      const ssrRes = await nestedApp.fetch('/');
      assert.equal(ssrRes.status, 200);
      assert.ok((await ssrRes.text()).includes('<main>SSR</main>'));

      // Flat layout: entry-server.js and entry-server.js.map blocked, app.js still served
      assert.equal((await flatApp.fetch('/entry-server.js')).status, 404);
      assert.equal((await flatApp.fetch('/entry-server.js.map')).status, 404);
      assert.equal((await flatApp.fetch('/app.js')).status, 200);
    } finally {
      await nestedApp.close();
      await flatApp.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(flatDir, { recursive: true, force: true });
    }
  });

  // ==========================================================================
  // M-13: readClassInjectionSpec() Inherited static inject vs Derived Ctor Meta
  // ==========================================================================
  it('M-13: inherited static inject does not clobber derived class __nulweldParamTypes, PARAM_TYPES_META, or @Inject params', () => {
    class DepA {}
    class DepB {}
    class DepC {}
    class DepX {}

    class BaseSvc {
      static inject = [DepA, DepX];
      constructor(a, x) {
        this.a = a;
        this.x = x;
      }
    }

    class DerivedCompiler extends BaseSvc {
      static __nulweldParamTypes = [DepB];
      constructor(b) {
        super(b, null);
      }
    }

    class DerivedParamMeta extends BaseSvc {
      constructor(b) {
        super(b, null);
      }
    }
    setOwnMeta(DerivedParamMeta, PARAM_TYPES_META, [DepB]);

    class DerivedInjectParam extends BaseSvc {
      constructor(b) {
        super(b, null);
      }
    }
    Inject(DepB)(DerivedInjectParam, undefined, 0);

    class DerivedZeroArg extends BaseSvc {
      static __nulweldParamTypes = [];
      constructor() {
        super(null, null);
      }
    }

    class DerivedInheritsCtor extends BaseSvc {}
    Inject(DepC)(DerivedInheritsCtor.prototype, 'extra');

    class GrandDerived extends DerivedCompiler {}

    assert.deepEqual(
      readClassInjectionSpec(DerivedCompiler).ctorParams.map((p) => p.token),
      [DepB],
      'Derived __nulweldParamTypes must not be clobbered by Base.inject',
    );
    assert.deepEqual(
      readClassInjectionSpec(DerivedParamMeta).ctorParams.map((p) => p.token),
      [DepB],
      'Derived PARAM_TYPES_META must not be clobbered by Base.inject',
    );
    assert.deepEqual(
      readClassInjectionSpec(DerivedInjectParam).ctorParams.map((p) => p.token),
      [DepB],
      'Derived @Inject ctor param must not inherit trailing Base.inject entries',
    );
    assert.deepEqual(
      readClassInjectionSpec(DerivedZeroArg).ctorParams.map((p) => p.token),
      [],
      'Derived 0-arg __nulweldParamTypes must not inherit Base.inject',
    );

    const inheritedSpec = readClassInjectionSpec(DerivedInheritsCtor);
    assert.deepEqual(
      inheritedSpec.ctorParams.map((p) => p.token),
      [DepA, DepX],
      'Derived without own ctor metadata must still inherit Base.inject',
    );
    assert.deepEqual(
      inheritedSpec.properties.map((p) => [p.key, p.token]),
      [['extra', DepC]],
    );

    assert.deepEqual(
      readClassInjectionSpec(GrandDerived).ctorParams.map((p) => p.token),
      [DepB],
      '3-level subclass inheriting Mid.__nulweldParamTypes must not fall back to GrandBase.inject',
    );
  });

  // ==========================================================================
  // M-14: URLPatternCompat ReDoS Guard — Octal Escapes & Nested Quantifiers
  // ==========================================================================
  it('M-14: URLPatternCompat rejects Annex B octal escapes (\\057) and nested quantifiers inside custom constraints', () => {
    const rejectedPatterns = [
      '/files/:p(\\057+)+',
      '/files/:p([\\057]+)+',
      '/files/:p([\\056-\\060]+)+',
      '/files/:p(\\57+)+',
      '/files/(\\057)',
      '/items/:id((a+)+)',
      '/items/:id((a+)+)+',
      '/items/:id(([a-z]+)*)',
      '/items/:id((?:\\d+){2,})',
      '/items/:id(((a+))+)',
      '/items/((a+)+)',
    ];
    for (const pat of rejectedPatterns) {
      assert.throws(
        () => new URLPatternCompat(pat),
        TypeError,
        `URLPatternCompat must reject unsafe pattern: ${pat}`,
      );
    }

    // Legitimate non-nested custom constraints remain supported
    assert.ok(new URLPatternCompat('/items/:id(([a-z]+)-(\\d+))').test('http://x.local/items/abc-123'));
    assert.ok(new URLPatternCompat('/files/:p([^/]+)+').test('http://x.local/files/a/b/c'));
    assert.ok(new URLPatternCompat('/tags/:t([a-z]+)+').test('http://x.local/tags/foo/bar'));
    assert.ok(new URLPatternCompat('/posts/:slug([a-z0-9]+(-[0-9]+)?)').test('http://x.local/posts/hello-42'));
    assert.ok(new URLPatternCompat('/dates/:d(\\d{4}-\\d{2}-\\d{2})').test('http://x.local/dates/2026-12-28'));
  });

  // ==========================================================================
  // M-15: csrf({ secret }) Verifies Cookie HMAC Before Parsing Request Body
  // ==========================================================================
  it('M-15: csrf({ secret }) rejects missing or forged CSRF cookies BEFORE buffering/parsing request body', async () => {
    const secret = 'm15-csrf-hmac-first-secret-0123456789';
    const SubmitCtrl = defineController('/m15', {
      routes: {
        token: route.get('/token', (ctx) => ({ csrf: ctx.state.get('csrfToken') })),
        submit: route.post('/submit', (ctx) => ({ ok: true, body: ctx.body })),
      },
    });

    const app = await createServer(
      defineModule({ name: 'M15CsrfMod', controllers: [SubmitCtrl] }),
      {
        accessLog: false,
        shutdownHooks: false,
        logger: { level: 'silent' },
        bodyOptions: { maxBytes: 120 },
        autoInit: false,
      },
    );
    app.use(csrf({ secret }));
    await app.init();

    try {
      // 1. Forged CSRF cookie + spy ReadableStream body (highWaterMark: 0) -> 403 WITHOUT pulling stream
      let bodyPulled = false;
      const spyStream = new ReadableStream(
        {
          pull(controller) {
            bodyPulled = true;
            controller.enqueue(new TextEncoder().encode('{"_csrf":"forged"}'));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      const forgedReq = new Request('http://127.0.0.1/m15/submit', {
        method: 'POST',
        headers: {
          origin: 'http://127.0.0.1',
          cookie: 'csrf-token=forged.invalidsignature',
          'content-type': 'application/json',
        },
        body: spyStream,
        // @ts-ignore - Node duplex required for streaming Request bodies
        duplex: 'half',
      });
      const forgedRes = await app.fetch(forgedReq);
      assert.equal(forgedRes.status, 403);
      assert.equal(bodyPulled, false, 'csrf() MUST NOT buffer or pull request body when cookie HMAC is invalid');
      assert.equal(forgedReq.bodyUsed, false, 'Request body must remain unread when cookie HMAC fails');

      // 2. Forged CSRF cookie + oversized body (> maxBytes) -> 403 (NOT 413!)
      const oversizedForged = await app.fetch(
        new Request('http://127.0.0.1/m15/submit', {
          method: 'POST',
          headers: {
            origin: 'http://127.0.0.1',
            cookie: 'csrf-token=forged.invalidsignature',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ pad: 'x'.repeat(200) }),
        }),
      );
      assert.equal(oversizedForged.status, 403, 'Invalid cookie HMAC must fail with 403 before body-size parsing (413)');

      // 3. Valid HMAC cookie + matching body _csrf still works
      const tokRes = await app.fetch('http://127.0.0.1/m15/token');
      const { csrf: validTok } = await tokRes.json();
      const okRes = await app.fetch(
        new Request('http://127.0.0.1/m15/submit', {
          method: 'POST',
          headers: {
            origin: 'http://127.0.0.1',
            cookie: `csrf-token=${validTok}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ _csrf: validTok }),
        }),
      );
      assert.equal(okRes.status, 200);
    } finally {
      await app.close();
    }
  });

  // ==========================================================================
  // L-6: WebSocketGatewayRuntime.handleUpgrade() Rejects Explicit Empty Host:
  // ==========================================================================
  it('L-6: WebSocket upgrade rejects explicit empty or whitespace-only Host header with 400 Bad Request', async () => {
    const EchoGw = defineGateway('/ws/l6', {
      heartbeatIntervalMs: 0,
      handlers: {
        message(client, data) {
          client.send(data);
        },
      },
    });
    const app = await createServer(
      defineModule({ name: 'L6WsMod', gateways: [EchoGw] }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );
    const { port } = await app.listen(0, '127.0.0.1');

    try {
      for (const hostHeader of ['Host:', 'Host:   ']) {
        const wsKey = crypto.randomBytes(16).toString('base64');
        const raw =
          `GET /ws/l6 HTTP/1.1\r\n` +
          `${hostHeader}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${wsKey}\r\n` +
          `Sec-WebSocket-Version: 13\r\n\r\n`;
        const res = await sendRawTcpRequest(port, raw);
        assert.equal(res.statusCode, 400, `Upgrade with "${hostHeader}" must return 400, got ${res.statusCode}: ${res.raw}`);
      }
    } finally {
      await app.close({ drainTimeoutMs: 500 });
    }
  });

  // ==========================================================================
  // L-7: parseCronExpression() Prototype-Safe CRON_ALIASES Lookup
  // ==========================================================================
  it('L-7: parseCronExpression() rejects Object.prototype keys cleanly as invalid cron expressions', () => {
    for (const protoKey of ['constructor', 'toString', 'valueOf', '__proto__', 'hasOwnProperty']) {
      assert.throws(
        () => parseCronExpression(protoKey),
        (err) => err instanceof TypeError && /Invalid cron expression/i.test(err.message),
        `parseCronExpression("${protoKey}") must throw TypeError("Invalid cron expression...")`,
      );
    }
    assert.equal(parseCronExpression('@daily').expression, '0 0 * * *');
    assert.equal(parseCronExpression('@HOURLY').expression, '0 * * * *');
  });

  // ==========================================================================
  // L-8: Non-ssrCache & Cold-Cache HEAD SSR Responses Emit Dynamic Vary
  // ==========================================================================
  it('L-8: non-ssrCache and cold-cache HEAD SSR responses emit Vary: Host (and X-Forwarded-* when trustProxy: true)', async () => {
    const prevSiteUrl = process.env.SITE_URL;
    delete process.env.SITE_URL;

    const noCacheNoProxy = await createServer(
      defineModule({
        name: 'L8NoCacheNoProxy',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            render: (_ctx, meta) => ({ html: `<p>${meta?.siteUrl}</p>` }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    const noCacheTrustProxy = await createServer(
      defineModule({
        name: 'L8NoCacheTrustProxy',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            trustProxy: true,
            render: (_ctx, meta) => ({ html: `<p>${meta?.siteUrl}</p>` }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    const coldHeadCache = await createServer(
      defineModule({
        name: 'L8ColdHeadCache',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            trustProxy: true,
            ssrHeaders: { 'cache-control': 'public, max-age=60' },
            ssrCache: { ttlMs: 30_000 },
            render: (_ctx, meta) => ({ html: `<p>${meta?.siteUrl}</p>` }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    const staticSiteApp = await createServer(
      defineModule({
        name: 'L8StaticSite',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            seo: { siteUrl: 'https://static.example.com' },
            render: (_ctx, meta) => ({ html: `<p>${meta?.siteUrl}</p>` }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    try {
      // Non-ssrCache GET & HEAD without trustProxy -> Vary: Host only
      for (const method of ['GET', 'HEAD']) {
        const res = await noCacheNoProxy.fetch(new Request('http://tenant.test/page', { method }));
        assert.equal(res.status, 200);
        const vary = res.headers.get('vary') || '';
        assert.match(vary, /\bHost\b/i, `Non-ssrCache ${method} must include Vary: Host`);
        assert.equal(/X-Forwarded-Host/i.test(vary), false);
      }

      // Non-ssrCache GET & HEAD with trustProxy -> Vary: Host, X-Forwarded-Host, X-Forwarded-Proto
      for (const method of ['GET', 'HEAD']) {
        const res = await noCacheTrustProxy.fetch(
          new Request('http://127.0.0.1/page', {
            method,
            headers: { 'x-forwarded-host': 'edge.test', 'x-forwarded-proto': 'https' },
          }),
        );
        const vary = res.headers.get('vary') || '';
        assert.match(vary, /\bHost\b/i);
        assert.match(vary, /\bX-Forwarded-Host\b/i);
        assert.match(vary, /\bX-Forwarded-Proto\b/i);
      }

      // Cold-cache HEAD with ssrCache enabled -> must ALSO emit dynamic Vary
      const headRes = await coldHeadCache.fetch(
        new Request('http://127.0.0.1/cold-head', {
          method: 'HEAD',
          headers: { 'x-forwarded-host': 'edge.test', 'x-forwarded-proto': 'https' },
        }),
      );
      assert.equal(headRes.status, 200);
      const headVary = headRes.headers.get('vary') || '';
      assert.match(headVary, /\bHost\b/i);
      assert.match(headVary, /\bX-Forwarded-Host\b/i);
      assert.match(headVary, /\bX-Forwarded-Proto\b/i);

      // Static siteUrl -> does NOT emit Vary: Host
      const staticRes = await staticSiteApp.fetch('http://127.0.0.1/page');
      assert.equal(/\bHost\b/i.test(staticRes.headers.get('vary') || ''), false);
    } finally {
      if (prevSiteUrl === undefined) delete process.env.SITE_URL;
      else process.env.SITE_URL = prevSiteUrl;
      await noCacheNoProxy.close();
      await noCacheTrustProxy.close();
      await coldHeadCache.close();
      await staticSiteApp.close();
    }
  });

  // ==========================================================================
  // L-9: .d.ts Parity (ExecutionContext, PipeInput, decorators.d.ts JSDoc)
  // ==========================================================================
  it('L-9: index.d.ts declares ExecutionContext bodyOptions & DTO PipeInput, and decorators.d.ts JSDoc passes CreateTaskDto explicitly', () => {
    const indexDts = fs.readFileSync(path.join(REPO_ROOT, 'packages', 'server', 'index.d.ts'), 'utf8');
    const decoratorsDts = fs.readFileSync(path.join(REPO_ROOT, 'packages', 'server', 'decorators.d.ts'), 'utf8');

    const execCtxCtorMatch = /export declare class ExecutionContext[\s\S]*?constructor\(init:\s*\{([\s\S]*?)\}\);/.exec(indexDts);
    assert.ok(execCtxCtorMatch, 'ExecutionContext constructor declaration must exist in index.d.ts');
    assert.match(execCtxCtorMatch[1], /bodyOptions\?:\s*BodyParserOptions;/, 'ExecutionContext constructor init must include bodyOptions?: BodyParserOptions');

    const pipeInputMatch = /export type PipeInput\s*=\s*([^;]+);/.exec(indexDts);
    assert.ok(pipeInputMatch, 'PipeInput type alias must exist in index.d.ts');
    assert.match(pipeInputMatch[1], /\bConstructor<any>/, 'PipeInput must accept plain DTO constructors (Constructor<any>)');

    assert.ok(
      decoratorsDts.includes('@Body(CreateTaskDto, new ValidationPipe({ whitelist: true }))'),
      'decorators.d.ts JSDoc must pass CreateTaskDto explicitly to @Body(...)',
    );
  });
});
