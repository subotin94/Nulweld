import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  AuthGuard,
  AuthModule,
  JwtService,
  MemoryRateLimitStore,
  PasswordService,
  Public,
  RequestContext,
  RequireAnyPermission,
  RequirePermissions,
  RequireRoles,
  bodyParser,
  cors,
  createServer,
  csrf,
  defineController,
  defineModule,
  getSignedCookie,
  inject,
  rateLimit,
  route,
  securityHeaders,
  setSignedCookie,
  signCookieValue,
  verifySignedCookie,
} from '../../packages/server/index.js';

describe('@nulweld/server Security Middleware & AuthModule', () => {
  it('rejects prototype pollution keys (__proto__, constructor, prototype) in JSON, query, and form bodies', async () => {
    const EchoController = defineController('/api/echo', {
      setup() {
        return {
          post: route.post('/', ({ body, query }) => ({ body, query })),
          get: route.get('/', ({ query }) => ({ query })),
        };
      },
    });
    const app = await createServer(defineModule({ name: 'ProtoApp', controllers: [EchoController] }));
    try {
      // Top-level __proto__ in raw JSON
      const r1 = await app.fetch('/api/echo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"name":"ok","__proto__":{"isAdmin":true}}',
      });
      assert.equal(r1.status, 400);
      assert.equal(({}).isAdmin, undefined);

      // Nested constructor.prototype in JSON
      const r2 = await app.fetch('/api/echo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"nested":{"constructor":{"prototype":{"pwned":1}}}}',
      });
      assert.equal(r2.status, 400);

      // Query string __proto__ & bracket notation
      const r3 = await app.fetch('/api/echo?__proto__=evil');
      assert.equal(r3.status, 400);
      const r4 = await app.fetch('/api/echo?user.__proto__.admin=true');
      assert.equal(r4.status, 400);

      // URL-encoded form body prototype key
      const r5 = await app.fetch('/api/echo', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'prototype=bad&name=ok',
      });
      assert.equal(r5.status, 400);

      // Multipart form-data nested dot/bracket prototype keys rejected with 400
      const fdDot = new FormData();
      fdDot.set('user.__proto__.polluted', 'yes');
      const r6 = await app.fetch('/api/echo', { method: 'POST', body: fdDot });
      assert.equal(r6.status, 400);

      const fdBracket = new FormData();
      fdBracket.set('a[constructor][prototype]', 'yes');
      const r7 = await app.fetch('/api/echo', { method: 'POST', body: fdBracket });
      assert.equal(r7.status, 400);

      // Clean payload succeeds
      const rOk = await app.fetch('/api/echo', {
        method: 'POST',
        json: { safe: 'value', nested: { count: 2 } },
      });
      assert.equal(rOk.status, 200);
    } finally {
      await app.close();
    }
  });

  it('enforces body byte limits (413), content-type allowlists (415), securityHeaders, cors, and rateLimit', async () => {
    const ApiController = defineController('/api', {
      setup() {
        return {
          ping: route.get('/ping', () => ({ ok: true })),
          upload: route.post('/upload', ({ body }) => ({ size: JSON.stringify(body).length })),
        };
      },
    });

    const store = new MemoryRateLimitStore();
    const app = await createServer(defineModule({ name: 'SecApp', controllers: [ApiController] }));
    app.use(securityHeaders({ contentSecurityPolicy: { "default-src": "'self'" }, hsts: true }));
    app.use(cors({ origin: ['https://app.nulweld.dev'], credentials: true, maxAge: 600 }));
    app.use(rateLimit({ windowMs: 10_000, limit: 3, store }));
    app.use(bodyParser({ maxJsonBytes: 64, allowedContentTypes: ['application/json'] }));

    try {
      // Misconfigured CORS wildcard + credentials throws fast
      assert.throws(() => cors({ origin: '*', credentials: true }), /CORS security violation/);

      // Preflight OPTIONS for allowed origin
      const preflight = await app.fetch('/api/ping', {
        method: 'OPTIONS',
        headers: {
          origin: 'https://app.nulweld.dev',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'authorization, content-type',
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://app.nulweld.dev');
      assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');

      // Disallowed origin gets no ACAO header
      const r1 = await app.fetch('/api/ping', { headers: { origin: 'https://evil.example' } });
      assert.equal(r1.status, 200);
      assert.equal(r1.headers.get('access-control-allow-origin'), null);
      assert.equal(r1.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(r1.headers.get('x-frame-options'), 'DENY');
      assert.match(r1.headers.get('content-security-policy') || '', /default-src 'self'/);
      assert.match(r1.headers.get('strict-transport-security') || '', /max-age=/);
      assert.equal(r1.headers.get('ratelimit-limit'), '3');
      assert.equal(r1.headers.get('ratelimit-remaining'), '2');

      // Oversized body -> 413 Payload Too Large
      const rBig = await app.fetch('/api/upload', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: 'x'.repeat(200) }),
      });
      assert.equal(rBig.status, 413);

      // Disallowed content type -> 415
      const rType = await app.fetch('/api/upload', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'plain',
      });
      assert.equal(rType.status, 415);

      // 4th request exceeds rate limit of 3 -> 429 + Retry-After + outer cors & securityHeaders preserved!
      const r429 = await app.fetch('/api/ping', { headers: { origin: 'https://app.nulweld.dev' } });
      assert.equal(r429.status, 429);
      assert.ok(Number(r429.headers.get('retry-after')) >= 1);
      assert.equal(r429.headers.get('access-control-allow-origin'), 'https://app.nulweld.dev');
      assert.equal(r429.headers.get('x-content-type-options'), 'nosniff');

      // Regression: outer cors() & securityHeaders() decorate 404 & 405 responses too
      store.resetKey('127.0.0.1');
      const r404 = await app.fetch('/api/does-not-exist', { headers: { origin: 'https://app.nulweld.dev' } });
      assert.equal(r404.status, 404);
      assert.equal(r404.headers.get('access-control-allow-origin'), 'https://app.nulweld.dev');
      assert.equal(r404.headers.get('x-content-type-options'), 'nosniff');

      const r405 = await app.fetch('/api/ping', {
        method: 'DELETE',
        headers: { origin: 'https://app.nulweld.dev' },
      });
      assert.equal(r405.status, 405);
      assert.equal(r405.headers.get('access-control-allow-origin'), 'https://app.nulweld.dev');
      assert.equal(r405.headers.get('x-content-type-options'), 'nosniff');
    } finally {
      store.close();
      await app.close();
    }
  });

  it('signs & verifies JWTs with HS256, RS256, and EdDSA while blocking alg:none & key-confusion attacks', () => {
    // 1. HS256
    const hs = new JwtService({ algorithm: 'HS256', secret: 'super-secret-key-32-chars-minimum', issuer: 'nulweld-auth', audience: 'nulweld-api' });
    const token = hs.sign({ sub: 'u1', role: 'ADMIN' }, { expiresIn: '10m' });
    const verified = hs.verify(token);
    assert.equal(verified.sub, 'u1');
    assert.equal(verified.iss, 'nulweld-auth');

    // Tampered payload rejected
    const [h, , sig] = token.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({ sub: 'u1', role: 'SUPERADMIN' })).toString('base64url');
    assert.throws(() => hs.verify(`${h}.${forgedPayload}.${sig}`), /Invalid JWT signature/);

    // `alg: none` rejected
    const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    assert.throws(() => hs.verify(`${noneHeader}.${forgedPayload}.fake`), /Disallowed JWT algorithm/);
    assert.throws(() => hs.verify(`${noneHeader}.${forgedPayload}.`), /Malformed JWT/);

    // Expired token rejected
    const expired = hs.sign({ sub: 'u1', exp: Math.floor(Date.now() / 1000) - 10 });
    assert.throws(() => hs.verify(expired), /expired/i);

    // Wrong issuer / audience rejected
    assert.throws(() => hs.verify(token, { issuer: 'wrong-iss' }), /issuer/i);
    assert.throws(() => hs.verify(token, { audience: 'wrong-aud' }), /audience/i);

    // 2. RS256 + Key-Confusion Defense (trying to pass HS256 signed with RSA publicKey PEM!)
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsJwt = new JwtService({ algorithm: 'RS256', privateKey: rsa.privateKey, publicKey: rsa.publicKey });
    const rsToken = rsJwt.sign({ sub: 'rsa-user' }, { expiresIn: 60 });
    assert.equal(rsJwt.verify(rsToken).sub, 'rsa-user');

    const pubPem = rsa.publicKey.export({ type: 'spki', format: 'pem' });
    const confusedHs = new JwtService({ algorithm: 'HS256', secret: pubPem }).sign({ sub: 'attacker' });
    assert.throws(() => rsJwt.verify(confusedHs), /not permitted by allowlist/);

    // 3. EdDSA (Ed25519)
    const ed = crypto.generateKeyPairSync('ed25519');
    const edJwt = new JwtService({ algorithm: 'EdDSA', privateKey: ed.privateKey, publicKey: ed.publicKey });
    const edToken = edJwt.sign({ sub: 'ed-user' }, { expiresIn: '5m' });
    assert.equal(edJwt.verify(edToken).sub, 'ed-user');
  });

  it('hashes & verifies passwords with crypto.scrypt and HMAC-signs cookies safely', async () => {
    const pw = new PasswordService();
    const h1 = await pw.hash('CorrectHorseBatteryStaple!');
    const h2 = await pw.hash('CorrectHorseBatteryStaple!');
    assert.notEqual(h1, h2); // unique random salt per hash
    assert.match(h1, /^scrypt\$16384\$8\$1\$/);
    assert.equal(await pw.verify('CorrectHorseBatteryStaple!', h1), true);
    assert.equal(await pw.verify('WrongPassword', h1), false);

    const signed = signCookieValue('session-123', 'cookie-secret');
    assert.equal(verifySignedCookie(signed, 'cookie-secret'), 'session-123');
    assert.equal(verifySignedCookie(signed + 'x', 'cookie-secret'), null);
    assert.equal(verifySignedCookie('tampered.mac', 'cookie-secret'), null);
  });

  it('enforces AuthGuard, Public(), RequireRoles, RequirePermissions, RequireAnyPermission & signed cookie auth', async () => {
    const COOKIE_SECRET = 'cookie-hmac-secret-key';

    class OrdersSvc {
      reqCtx = inject(RequestContext);
      whoami() {
        return { user: this.reqCtx.user?.sub, tenantId: this.reqCtx.tenantId };
      }
    }

    const SecuredController = defineController('/api/secured', {
      guards: [AuthGuard],
      setup() {
        const svc = inject(OrdersSvc);
        const jwt = inject(JwtService);
        return {
          publicHealth: route.get('/public', {
            guards: [Public()],
            handler: () => ({ open: true }),
          }),
          login: route.post('/login', {
            public: true,
            handler: (ctx) => {
              const token = jwt.sign({
                sub: 'user-42',
                tenantId: 'tenant-9',
                roles: ['OPERATOR'],
                permissions: ['orders.read'],
              });
              setSignedCookie(ctx, 'nulweld_session', token, COOKIE_SECRET);
              return { token };
            },
          }),
          me: route.get('/me', (ctx) => ({
            ...svc.whoami(),
            cookieVerified: Boolean(getSignedCookie(ctx, 'nulweld_session', COOKIE_SECRET)),
          })),
          readOrders: route.get('/orders', {
            guards: [RequirePermissions('orders.read')],
            handler: () => ({ ok: 'read' }),
          }),
          writeOrders: route.post('/orders', {
            guards: [RequirePermissions('orders.write')],
            handler: () => ({ ok: 'write' }),
          }),
          anyPerm: route.get('/reports', {
            guards: [RequireAnyPermission('reports.admin', 'orders.read')],
            handler: () => ({ ok: 'reports' }),
          }),
          adminOnly: route.delete('/nuke', {
            guards: [RequireRoles('ADMIN')],
            handler: () => ({ ok: 'nuked' }),
          }),
        };
      },
    });

    const AppModule = defineModule({
      name: 'AuthApp',
      imports: [
        AuthModule.forRoot({
          jwt: { algorithm: 'HS256', secret: 'jwt-app-secret', expiresIn: '1h' },
          cookieName: 'nulweld_session',
          cookieSecret: COOKIE_SECRET,
        }),
      ],
      controllers: [SecuredController],
      providers: [OrdersSvc],
    });

    const app = await createServer(AppModule);
    try {
      // Public route bypasses AuthGuard
      const pub = await app.fetch('/api/secured/public');
      assert.equal(pub.status, 200);

      // Missing auth -> 401
      const unauth = await app.fetch('/api/secured/orders');
      assert.equal(unauth.status, 401);

      // Login sets signed HttpOnly cookie & returns JWT
      const loginRes = await app.fetch('/api/secured/login', { method: 'POST' });
      assert.equal(loginRes.status, 200);
      const { token } = await loginRes.json();
      const setCookie = loginRes.headers.get('set-cookie') || '';
      assert.match(setCookie, /HttpOnly/);
      const cookiePair = setCookie.split(';', 1)[0];

      // Cookie-based auth populates RequestContext.user & tenantId
      const meRes = await app.fetch('/api/secured/me', { headers: { cookie: cookiePair } });
      assert.equal(meRes.status, 200);
      assert.deepEqual(await meRes.json(), { user: 'user-42', tenantId: 'tenant-9', cookieVerified: true });

      // Tampered cookie -> 401
      const badCookie = await app.fetch('/api/secured/me', { headers: { cookie: 'nulweld_session=tampered.val' } });
      assert.equal(badCookie.status, 401);

      // Bearer RBAC checks
      const headers = { authorization: `Bearer ${token}` };
      assert.equal((await app.fetch('/api/secured/orders', { headers })).status, 200);
      assert.equal((await app.fetch('/api/secured/orders', { method: 'POST', headers })).status, 403);
      assert.equal((await app.fetch('/api/secured/reports', { headers })).status, 200);
      assert.equal((await app.fetch('/api/secured/nuke', { method: 'DELETE', headers })).status, 403);
    } finally {
      await app.close();
    }
  });

  it('enforces csrf() fail-closed default requireOrigin, lazy _csrf form/JSON body parsing, and schemeful allowSameSite [H-2]', async () => {
    const FormCtrl = defineController('/csrf', {
      setup() {
        return {
          get: route.get('/', () => ({ ok: true })),
          post: route.post('/submit', (ctx) => ({ ok: true, body: ctx.body })),
        };
      },
    });

    // 1. Default csrf() without secret fails CLOSED when Origin/Referer/Sec-Fetch-Site are all absent
    const defaultApp = await createServer(defineModule({ name: 'CsrfDefaultApp', controllers: [FormCtrl] }), { accessLog: false });
    defaultApp.use(csrf());
    try {
      const noOrigin = await defaultApp.fetch('https://api.example.com/csrf/submit', { method: 'POST', json: { a: 1 } });
      assert.equal(noOrigin.status, 403);

      const sameOrigin = await defaultApp.fetch('https://api.example.com/csrf/submit', {
        method: 'POST',
        headers: { origin: 'https://api.example.com' },
        json: { a: 1 },
      });
      assert.equal(sameOrigin.status, 200);

      const sameOriginFetchSite = await defaultApp.fetch('https://api.example.com/csrf/submit', {
        method: 'POST',
        headers: { 'sec-fetch-site': 'same-origin' },
        json: { a: 1 },
      });
      assert.equal(sameOriginFetchSite.status, 200);
    } finally {
      await defaultApp.close();
    }

    // 2. csrf({ secret }) lazily parses _csrf from urlencoded form AND JSON bodies without prior bodyParser()
    const secret = 'super-secret-csrf-hmac-key-0123456789';
    const csrfTokenMw = csrf({ secret });
    const tokenApp = await createServer(defineModule({ name: 'CsrfTokenApp', controllers: [FormCtrl] }), { accessLog: false });
    tokenApp.use(csrfTokenMw);
    try {
      const token = csrfTokenMw.generateToken();

      // URL-encoded form body with _csrf
      const formOk = await tokenApp.fetch('https://api.example.com/csrf/submit', {
        method: 'POST',
        headers: {
          origin: 'https://api.example.com',
          cookie: `csrf-token=${encodeURIComponent(token)}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ _csrf: token, title: 'Quarterly Report' }).toString(),
      });
      assert.equal(formOk.status, 200);
      assert.deepEqual(await formOk.json(), {
        ok: true,
        body: { _csrf: token, title: 'Quarterly Report' },
      });

      // JSON body with _csrf (and cached ctx.body passed to handler)
      const jsonOk = await tokenApp.fetch('https://api.example.com/csrf/submit', {
        method: 'POST',
        headers: {
          origin: 'https://api.example.com',
          cookie: `csrf-token=${encodeURIComponent(token)}`,
        },
        json: { _csrf: token, count: 5 },
      });
      assert.equal(jsonOk.status, 200);
      assert.deepEqual(await jsonOk.json(), { ok: true, body: { _csrf: token, count: 5 } });

      // Wrong _csrf in form body -> 403
      const formBad = await tokenApp.fetch('https://api.example.com/csrf/submit', {
        method: 'POST',
        headers: {
          origin: 'https://api.example.com',
          cookie: `csrf-token=${encodeURIComponent(token)}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ _csrf: 'forged.token', title: 'Evil' }).toString(),
      });
      assert.equal(formBad.status, 403);

      // Malformed JSON body -> 400 cleanly (never unhandled 500)
      const malformedJson = await tokenApp.fetch('https://api.example.com/csrf/submit', {
        method: 'POST',
        headers: {
          origin: 'https://api.example.com',
          cookie: `csrf-token=${encodeURIComponent(token)}`,
          'content-type': 'application/json',
        },
        body: '{invalid-json',
      });
      assert.equal(malformedJson.status, 400);
    } finally {
      await tokenApp.close();
    }

    // 3. csrf({ allowSameSite: true }) works with real browser Origin + Sec-Fetch-Site: same-site while blocking downgrade/null/spoof
    const sameSiteApp = await createServer(defineModule({ name: 'CsrfSameSiteApp', controllers: [FormCtrl] }), { accessLog: false });
    sameSiteApp.use(csrf({ allowSameSite: true }));
    try {
      // Valid same-site subdomain over matching https: scheme -> 200
      const validSubdomain = await sameSiteApp.fetch('https://api.example.com/csrf/submit', {
        method: 'POST',
        headers: {
          origin: 'https://app.example.com',
          'sec-fetch-site': 'same-site',
        },
        json: { ok: 1 },
      });
      assert.equal(validSubdomain.status, 200);

      // Valid same-site different port on localhost over matching http: scheme -> 200
      const validPort = await sameSiteApp.fetch('http://localhost:3000/csrf/submit', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:4200',
          'sec-fetch-site': 'same-site',
        },
        json: { ok: 2 },
      });
      assert.equal(validPort.status, 200);

      // Scheme downgrade http: -> https: MUST be rejected -> 403
      const schemeDowngrade = await sameSiteApp.fetch('https://api.example.com/csrf/submit', {
        method: 'POST',
        headers: {
          origin: 'http://app.example.com',
          'sec-fetch-site': 'same-site',
        },
        json: { ok: 3 },
      });
      assert.equal(schemeDowngrade.status, 403);

      // Origin: null MUST be rejected even with Sec-Fetch-Site: same-site -> 403
      const nullOrigin = await sameSiteApp.fetch('https://api.example.com/csrf/submit', {
        method: 'POST',
        headers: {
          origin: 'null',
          'sec-fetch-site': 'same-site',
        },
        json: { ok: 4 },
      });
      assert.equal(nullOrigin.status, 403);

      // Referer with null origin (data:) MUST be rejected -> 403
      const nullReferer = await sameSiteApp.fetch('https://api.example.com/csrf/submit', {
        method: 'POST',
        headers: {
          referer: 'data:text/html,hi',
          'sec-fetch-site': 'same-site',
        },
        json: { ok: 5 },
      });
      assert.equal(nullReferer.status, 403);

      // Cross-site Origin spoofed with Sec-Fetch-Site: same-site MUST be rejected -> 403
      const spoofedDomain = await sameSiteApp.fetch('https://api.example.com/csrf/submit', {
        method: 'POST',
        headers: {
          origin: 'https://evil.org',
          'sec-fetch-site': 'same-site',
        },
        json: { ok: 6 },
      });
      assert.equal(spoofedDomain.status, 403);
    } finally {
      await sameSiteApp.close();
    }
  });
});
