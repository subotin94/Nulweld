import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http2 from 'node:http2';
import diagnostics_channel from 'node:diagnostics_channel';
import { s } from '../../packages/schema/index.js';
import { createApp, h } from '../../packages/core/index.js';
import {
  ASYNC_DISPOSE,
  BadRequestException,
  Body,
  CONTROLLER_META,
  ConfigModule,
  ConfigService,
  Controller,
  GUARDS_META,
  Get,
  HealthModule,
  HealthService,
  Logger,
  NodeHttp2Adapter,
  NotFoundException,
  ParseBoolPipe,
  ParseIntPipe,
  Post,
  ROUTES_META,
  ROUTE_META,
  ROUTE_PARAMS_META,
  SsrModule,
  StaticAssetsModule,
  UuidPipe,
  ValidationPipe,
  cors,
  createServer,
  defineController,
  defineModule,
  inject,
  route,
  securityHeaders,
} from '../../packages/server/index.js';
import { IsString } from '../../packages/schema/index.js';
import { createTestingModule } from '../../packages/server/testing.js';

describe('@nulweld/server Routing, Pipeline, Adapters, Logger, Config, Health & Static/SSR', () => {
  it('routes via Radix Tree + URLPattern constraints and returns automatic 404 / 405 + Allow + HEAD fallback', async () => {
    const ItemsController = defineController('/api/items', {
      tags: ['Items'],
      setup() {
        return {
          staticSpecial: route.get('/special', () => ({ hit: 'static-special' })),
          byNumericId: route.get('/:id(\\d+)', ({ params }) => ({ hit: 'numeric', id: params.id })),
          bySlug: route.get('/:slug', ({ params }) => ({ hit: 'slug', slug: params.slug })),
          create: route.post('/', { status: 201, handler: ({ body }) => ({ created: body }) }),
          files: route.get('/files/*filepath', ({ params }) => ({ filepath: params.filepath })),
        };
      },
    });

    const app = await createServer(defineModule({ name: 'RouteApp', controllers: [ItemsController] }));
    try {
      // Static beats param
      const r1 = await app.fetch('/api/items/special');
      assert.equal(r1.status, 200);
      assert.deepEqual(await r1.json(), { hit: 'static-special' });

      // URLPattern numeric constraint beats generic :slug, while non-numeric falls through to :slug
      const r2 = await app.fetch('/api/items/42');
      assert.equal(r2.status, 200);
      assert.deepEqual(await r2.json(), { hit: 'numeric', id: '42' });

      const rSlug = await app.fetch('/api/items/hello-world');
      assert.equal(rSlug.status, 200);
      assert.deepEqual(await rSlug.json(), { hit: 'slug', slug: 'hello-world' });

      // Wildcard capture
      const rWild = await app.fetch('/api/items/files/docs/2026/report.pdf');
      assert.equal(rWild.status, 200);
      assert.deepEqual(await rWild.json(), { filepath: 'docs/2026/report.pdf' });

      // Regression: sibling routes sharing param depth preserve distinct param names
      const SiblingCtrl = defineController('/users', {
        setup() {
          return {
            posts: route.get('/:userId/posts', ({ params }) => ({ route: 'posts', params })),
            comments: route.get('/:id/comments', ({ params }) => ({ route: 'comments', params })),
          };
        },
      });
      const sibApp = await createServer(defineModule({ name: 'SibApp', controllers: [SiblingCtrl] }));
      try {
        const pRes = await (await sibApp.fetch('/users/42/posts')).json();
        const cRes = await (await sibApp.fetch('/users/42/comments')).json();
        assert.deepEqual(pRes.params, { userId: '42' });
        assert.deepEqual(cRes.params, { id: '42' });
      } finally {
        await sibApp.close();
      }

      // HEAD fallback to GET
      const rHead = await app.fetch('/api/items/special', { method: 'HEAD' });
      assert.equal(rHead.status, 200);
      assert.equal(await rHead.text(), '');

      // 405 Method Not Allowed with Allow header
      const r405 = await app.fetch('/api/items', { method: 'DELETE' });
      assert.equal(r405.status, 405);
      assert.ok(r405.headers.get('allow')?.includes('POST'));
      const p405 = await r405.json();
      assert.equal(p405.status, 405);
      assert.equal(p405.instance, '/api/items');
      assert.ok(p405.requestId);

      // 404 Not Found RFC 9457
      const r404 = await app.fetch('/api/nonexistent');
      assert.equal(r404.status, 404);
      const p404 = await r404.json();
      assert.equal(p404.title, 'Not Found');
      assert.equal(p404.instance, '/api/nonexistent');
    } finally {
      await app.close();
    }
  });

  it('supports URLPattern regex-constrained routes explicitly', async () => {
    const ConstrainedController = defineController('/orders', {
      setup() {
        return {
          byNum: route.get('/num/:id(\\d+)', ({ params }) => ({ kind: 'number', id: params.id })),
        };
      },
    });
    const app = await createServer(defineModule({ name: 'PatApp', controllers: [ConstrainedController] }));
    try {
      const ok = await app.fetch('/orders/num/9001');
      assert.equal(ok.status, 200);
      assert.deepEqual(await ok.json(), { kind: 'number', id: '9001' });

      const miss = await app.fetch('/orders/num/abc');
      assert.equal(miss.status, 404);
    } finally {
      await app.close();
    }
  });

  it('executes full pipeline order (Middleware -> Guards -> Onion Interceptors -> @nulweld/schema & Standard Schema Pipes -> Handler -> Filters)', async () => {
    const trace = [];

    const CreateOrderSchema = s.object({
      orderNumber: s.string().min(3),
      qty: s.coerce.number().int().min(1),
    });

    const ListQuerySchema = s.object({
      page: s.coerce.number().int().min(1).default(1),
      limit: s.coerce.number().int().max(50).default(10),
    });

    // Custom Standard Schema v1 (`~standard`) validator (simulating third-party Zod/Valibot)
    const StandardTagSchema = {
      '~standard': {
        version: 1,
        vendor: 'custom-standard',
        validate(val) {
          if (val && typeof val.tag === 'string' && val.tag.startsWith('v-')) {
            return { value: { tag: val.tag.toUpperCase() } };
          }
          return { issues: [{ path: [{ key: 'tag' }], message: 'tag must start with v-' }] };
        },
      },
    };

    class TraceGuard {
      canActivate(ctx) {
        trace.push('guard');
        return ctx.getHeader('x-block') !== '1';
      }
    }

    class EnvelopeInterceptor {
      async intercept(ctx, next) {
        trace.push('interceptor:before');
        const data = await next();
        trace.push('interceptor:after');
        return { wrapped: true, data };
      }
    }

    class CustomFilter {
      catchTypes = [NotFoundException];
      catch(err, ctx) {
        trace.push('custom-filter');
        return new Response(JSON.stringify({ customHandled: true, detail: err.detail, req: ctx.requestId }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
    }

    const PipelineController = defineController('/api/orders', {
      tags: ['Orders'],
      guards: [TraceGuard],
      interceptors: [EnvelopeInterceptor],
      filters: [CustomFilter],
      setup() {
        return {
          list: route.get('/', {
            summary: 'List orders',
            query: ListQuerySchema,
            handler: ({ query }) => {
              trace.push('handler:list');
              return query;
            },
          }),
          create: route.post('/', {
            summary: 'Create order',
            status: 201,
            body: CreateOrderSchema,
            handler: ({ body }) => {
              trace.push('handler:create');
              return body;
            },
          }),
          std: route.post('/std', {
            body: StandardTagSchema,
            handler: ({ body }) => body,
          }),
          missing: route.get('/missing', () => {
            throw new NotFoundException('Order 99 missing');
          }),
          optimisticConflict: route.post('/conflict', () => {
            const err = new Error('Version mismatch');
            err.name = 'OptimisticLockError';
            throw err;
          }),
        };
      },
    });

    const httpEvents = [];
    const onHttp = (ev) => httpEvents.push(ev);
    diagnostics_channel.subscribe('nulweld:http:request', onHttp);

    const mod = await createTestingModule({
      name: 'PipelineModule',
      controllers: [PipelineController],
    })
      .use(async (ctx, next) => {
        trace.push('mw:before');
        const res = await next();
        trace.push('mw:after');
        return res;
      })
      .compile();

    try {
      // 1. Coerced query + full onion order
      const r1 = await mod.request('/api/orders?page=3&limit=25');
      assert.equal(r1.status, 200);
      assert.deepEqual(r1.json, { wrapped: true, data: { page: 3, limit: 25 } });
      assert.deepEqual(trace, [
        'mw:before',
        'guard',
        'interceptor:before',
        'handler:list',
        'interceptor:after',
        'mw:after',
      ]);

      // 2. Guard rejection -> 403
      const rBlocked = await mod.request('/api/orders', { headers: { 'x-block': '1' } });
      assert.equal(rBlocked.status, 403);

      // 3. @nulweld/schema validation failure -> RFC 9457 400 with issues
      const rBad = await mod.request('/api/orders', { method: 'POST', json: { orderNumber: 'A', qty: 0 } });
      assert.equal(rBad.status, 400);
      assert.equal(rBad.json.title, 'Validation Failed');
      assert.ok(Array.isArray(rBad.json.issues) && rBad.json.issues.length >= 2);

      // 4. @nulweld/schema validation success -> 201
      const rOk = await mod.request('/api/orders', { method: 'POST', json: { orderNumber: 'ORD-101', qty: '5' } });
      assert.equal(rOk.status, 201);
      assert.deepEqual(rOk.json, { wrapped: true, data: { orderNumber: 'ORD-101', qty: 5 } });

      // 5. Standard Schema v1 (`~standard`) validation pass & fail
      const rStdOk = await mod.request('/api/orders/std', { method: 'POST', json: { tag: 'v-beta' } });
      assert.equal(rStdOk.status, 200);
      assert.deepEqual(rStdOk.json, { wrapped: true, data: { tag: 'V-BETA' } });

      const rStdBad = await mod.request('/api/orders/std', { method: 'POST', json: { tag: 'bad' } });
      assert.equal(rStdBad.status, 400);
      assert.deepEqual(rStdBad.json.issues[0].path, ['tag']);

      // 6. Custom ExceptionFilter catches NotFoundException
      const rCustom = await mod.request('/api/orders/missing');
      assert.equal(rCustom.status, 404);
      assert.equal(rCustom.json.customHandled, true);

      // 7. OptimisticLockError automatically mapped to 409 Conflict
      const rConflict = await mod.request('/api/orders/conflict', { method: 'POST' });
      assert.equal(rConflict.status, 409);
      assert.equal(rConflict.json.title, 'Optimistic Lock Conflict');

      // 8. Route manifest contains schema descriptors for DevTools
      const manifest = mod.getRouteManifest();
      const createMeta = manifest.find((r) => r.method === 'POST' && r.fullPath === '/api/orders');
      assert.ok(createMeta);
      assert.equal(createMeta.status, 201);
      assert.ok(createMeta.schemas.body && createMeta.schemas.body.kind === 'object');
      assert.ok(httpEvents.length >= 6);
    } finally {
      diagnostics_channel.unsubscribe('nulweld:http:request', onHttp);
      await mod.close();
    }
  });

  it('executes symbol-metadata decorated controllers with @Param/@Query/@Body/@Headers/@Req/@Ctx and built-in pipes', async () => {
    class DecoratedUsersController {
      getUser(id, page, active, hdr, ctx) {
        return { id, page, active, hdr, path: ctx.pathname };
      }
      create(body, req) {
        return { created: body, method: req.method };
      }
    }
    DecoratedUsersController[CONTROLLER_META] = { prefix: '/v-users', version: '1' };
    DecoratedUsersController[ROUTES_META] = [
      { method: 'GET', path: '/:id', propertyKey: 'getUser' },
      { method: 'POST', path: '/', propertyKey: 'create' },
    ];
    DecoratedUsersController[ROUTE_META] = {
      methods: {
        create: { status: 201, headers: { 'X-Created-By': 'Resolve' } },
      },
    };
    DecoratedUsersController[ROUTE_PARAMS_META] = {
      getUser: [
        { index: 0, type: 'param', data: 'id', pipes: [UuidPipe] },
        { index: 1, type: 'query', data: 'page', pipes: [ParseIntPipe] },
        { index: 2, type: 'query', data: 'active', pipes: [ParseBoolPipe] },
        { index: 3, type: 'headers', data: 'x-tenant' },
        { index: 4, type: 'ctx' },
      ],
      create: [
        { index: 0, type: 'body', pipes: [new ValidationPipe(s.object({ name: s.string().min(2) }))] },
        { index: 1, type: 'req' },
      ],
    };

    const app = await createServer(defineModule({ name: 'DecMod', controllers: [DecoratedUsersController] }));
    try {
      const uuid = '550e8400-e29b-41d4-a716-446655440000';
      const ok = await app.fetch(`/v1/v-users/${uuid}?page=7&active=true`, {
        headers: { 'x-tenant': 'acme' },
      });
      assert.equal(ok.status, 200);
      assert.deepEqual(await ok.json(), {
        id: uuid,
        page: 7,
        active: true,
        hdr: 'acme',
        path: `/v1/v-users/${uuid}`,
      });

      const badUuid = await app.fetch('/v1/v-users/not-a-uuid?page=1&active=true');
      assert.equal(badUuid.status, 400);

      const postOk = await app.fetch('/v1/v-users', { method: 'POST', json: { name: 'Ada' } });
      assert.equal(postOk.status, 201);
      assert.equal(postOk.headers.get('x-created-by'), 'Resolve');
      assert.deepEqual(await postOk.json(), { created: { name: 'Ada' }, method: 'POST' });

      // Regression: response headers map must NOT leak into route manifest schemas.headers
      const postManifest = app.getRouteManifest().find((r) => r.method === 'POST' && r.fullPath === '/v1/v-users');
      assert.equal(postManifest?.schemas.headers, null);
    } finally {
      await app.close();
    }
  });

  it('serves live HTTP/1.1 via NodeHttpAdapter and HTTP/2 via NodeHttp2Adapter', async () => {
    const PingController = defineController('/ping', {
      setup() {
        return {
          get: route.get('/', (ctx) => {
            ctx.setCookie('a', '1');
            ctx.setCookie('b', '2');
            return { pong: true };
          }),
          echo: route.post('/', ({ body }) => ({ echoed: body })),
        };
      },
    });

    // 1. Live HTTP/1.1
    const app1 = await createServer(defineModule({ name: 'Http1App', controllers: [PingController] }));
    const info1 = await app1.listen(0, '127.0.0.1');
    try {
      const res = await fetch(`${info1.url}/ping`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { pong: true });
      const cookies = res.headers.getSetCookie();
      assert.equal(cookies.length, 2);

      const postRes = await fetch(`${info1.url}/ping`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hello: 'http1' }),
      });
      assert.deepEqual(await postRes.json(), { echoed: { hello: 'http1' } });
    } finally {
      await app1.close();
    }

    // 2. Live HTTP/2 (h2c)
    const app2 = await createServer(defineModule({ name: 'Http2App', controllers: [PingController] }), {
      adapter: new NodeHttp2Adapter(),
    });
    const info2 = await app2.listen(0, '127.0.0.1');
    const client = http2.connect(info2.url);
    try {
      const { status, body } = await new Promise((resolve, reject) => {
        const req = client.request({ ':path': '/ping', ':method': 'GET' });
        let respStatus = 0;
        const chunks = [];
        req.on('response', (headers) => {
          respStatus = Number(headers[':status']);
        });
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => resolve({ status: respStatus, body: Buffer.concat(chunks).toString('utf8') }));
        req.on('error', reject);
        req.end();
      });
      assert.equal(status, 200);
      assert.deepEqual(JSON.parse(body), { pong: true });
    } finally {
      client.close();
      await app2.close();
    }
  });

  it('formats styled ANSI dev logs, JSON prod logs, slow-SQL alerts, and redacts sensitive keys', () => {
    const devLines = [];
    const devLogger = new Logger({
      context: 'OrdersService',
      format: 'pretty',
      colors: true,
      level: 'debug',
      slowSqlMs: 50,
      write: (line) => devLines.push(line),
    });

    devLogger.info('Order saved', { orderId: 'o1', password: 'secret-value', count: 10n });
    devLogger.http({ method: 'POST', path: '/api/orders', status: 201, durationMs: 18.4, requestId: 'abcdef123456' });
    devLogger.sql('SELECT * FROM orders WHERE id = $1', { params: ['o1'], durationMs: 120 });

    assert.equal(devLines.length, 3);
    assert.match(devLines[0], /INF/);
    assert.match(devLines[0], /\[OrdersService\]/);
    assert.match(devLines[0], /\[REDACTED\]/);
    assert.ok(!devLines[0].includes('secret-value'));
    assert.match(devLines[1], /POST/);
    assert.match(devLines[1], /201/);
    assert.match(devLines[1], /#abcdef12/);
    assert.match(devLines[2], /SLOW 120\.0ms/);

    const jsonLines = [];
    const prodLogger = new Logger({
      context: 'Auth',
      format: 'json',
      level: 'info',
      write: (line) => jsonLines.push(line),
    });
    prodLogger.error('Login failed', { authorization: 'Bearer tok', err: new Error('Boom') });
    const parsed = JSON.parse(jsonLines[0]);
    assert.equal(parsed.level, 'error');
    assert.equal(parsed.context, 'Auth');
    assert.equal(parsed.authorization, '[REDACTED]');
    assert.equal(parsed.err.message, 'Boom');
  });

  it('validates environment with ConfigModule and exposes /health/live & /health/ready probes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-srv-cfg-'));
    const envFile = path.join(tmpDir, 'test.env');
    fs.writeFileSync(envFile, 'NULWELD_TEST_PORT=4321\nNULWELD_TEST_NAME=orders-api\n', 'utf8');

    const EnvSchema = s.object({
      NULWELD_TEST_PORT: s.coerce.number().int().min(1000),
      NULWELD_TEST_NAME: s.string().min(1),
    });

    let dbHealthy = true;
    const AppModule = defineModule({
      name: 'OpsModule',
      imports: [
        ConfigModule.forRoot({ envFilePath: envFile, schema: EnvSchema }),
        HealthModule.forRoot({
          indicators: [
            {
              name: 'database',
              check: async () => (dbHealthy ? { status: 'up', details: { pool: 4 } } : { status: 'down', error: 'unreachable' }),
            },
          ],
        }),
      ],
    });

    const app = await createServer(AppModule);
    try {
      const cfg = app.get(ConfigService);
      assert.equal(cfg.get('NULWELD_TEST_PORT'), 4321);
      assert.equal(cfg.get('NULWELD_TEST_NAME'), 'orders-api');

      const live = await app.fetch('/health/live');
      assert.equal(live.status, 200);
      assert.equal((await live.json()).status, 'ok');

      const readyOk = await app.fetch('/health/ready');
      assert.equal(readyOk.status, 200);
      const readyJson = await readyOk.json();
      assert.equal(readyJson.checks.database.status, 'up');

      dbHealthy = false;
      const readyFail = await app.fetch('/health/ready');
      assert.equal(readyFail.status, 503);
      assert.equal((await readyFail.json()).checks.database.status, 'down');
    } finally {
      await app.close();
      delete process.env.NULWELD_TEST_PORT;
      delete process.env.NULWELD_TEST_NAME;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Boot-time config validation failure throws clearly
    await assert.rejects(
      () =>
        createServer(
          defineModule({
            name: 'BadCfgApp',
            imports: [
              ConfigModule.forRoot({
                envFilePath: false,
                source: { PORT: 'not-a-number' },
                schema: s.object({ PORT: s.coerce.number().int() }),
              }),
            ],
          })
        ),
      /ConfigModule validation failed/
    );
  });

  it('serves StaticAssetsModule with immutable caching & traversal rejection, plus SsrModule with @nulweld/web', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-srv-static-'));
    fs.writeFileSync(path.join(tmpDir, 'app.a1b2c3d4.js'), 'console.log("hi");', 'utf8');
    fs.writeFileSync(path.join(tmpDir, '.secret'), 'do-not-leak', 'utf8');
    fs.mkdirSync(path.join(tmpDir, '.git'));
    fs.writeFileSync(path.join(tmpDir, '.git', 'config'), '[core]', 'utf8');

    const HelloView = () => h('main', { class: 'ssr-root' }, h('h1', null, 'Hello SSR'));

    const AppModule = defineModule({
      name: 'WebAppModule',
      imports: [
        StaticAssetsModule.forRoot({ root: tmpDir, prefix: '/assets' }),
        SsrModule.forRoot({
          render: (ctx) => ({
            html: createApp(HelloView).renderToString(),
            state: { path: ctx.pathname, safe: '</script><script>alert(1)</script>' },
          }),
        }),
      ],
    });

    const app = await createServer(AppModule);
    try {
      // Hashed asset receives immutable Cache-Control and ETag -> 304
      const jsRes = await app.fetch('/assets/app.a1b2c3d4.js');
      assert.equal(jsRes.status, 200);
      assert.match(jsRes.headers.get('cache-control') || '', /immutable/);
      const etag = jsRes.headers.get('etag');
      assert.ok(etag);

      const notMod = await app.fetch('/assets/app.a1b2c3d4.js', { headers: { 'if-none-match': etag } });
      assert.equal(notMod.status, 304);

      // Path traversal & dotfiles (raw AND URL-encoded %2e / %2f) blocked with 403
      const trav = await app.fetch('/assets/%2e%2e/package.json');
      assert.equal(trav.status, 403);
      const dot = await app.fetch('/assets/.secret');
      assert.equal(dot.status, 403);
      const encodedDot = await app.fetch('/assets/%2esecret');
      assert.equal(encodedDot.status, 403);
      const encodedGit = await app.fetch('/assets/%2egit/config');
      assert.equal(encodedGit.status, 403);
      const encodedSlash = await app.fetch('/assets/%2e%2f.secret');
      assert.equal(encodedSlash.status, 403);

      // SSR route renders @nulweld/web HTML and safely escapes </script> in serialized state
      const ssrRes = await app.fetch('/dashboard');
      assert.equal(ssrRes.status, 200);
      assert.match(ssrRes.headers.get('content-type') || '', /text\/html/);
      const html = await ssrRes.text();
      assert.match(html, /<h1>Hello SSR<\/h1>/);
      assert.ok(!html.includes('</script><script>alert(1)'));
      assert.ok(html.includes('\\u003c/script\\u003e'));
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prevents percent-encoded path-scoped middleware bypass [H-1], merges parameter ValidationPipe options before stripping [M-4], deduplicates routes, honors combinedMeta, logs JSON HTTP 4xx/5xx levels, and keeps outer headers on 400 query errors', async () => {
    // 1. [H-1] Path-scoped middleware cannot be bypassed via percent-encoding (/%61dmin/data) or exclude traversal
    const AdminCtrl = defineController('/admin', {
      setup() {
        return {
          data: route.get('/data', () => ({ secret: true })),
        };
      },
    });
    const PublicCtrl = defineController('/public', {
      setup() {
        return {
          info: route.get('/info', () => ({ ok: true })),
        };
      },
    });

    const mwHits = [];
    const mwApp = await createServer(
      defineModule({ name: 'MwBypassApp', controllers: [AdminCtrl, PublicCtrl] }),
      { accessLog: false },
    );
    mwApp.use(securityHeaders());
    mwApp.use(cors({ origin: 'https://client.example' }));
    mwApp.use(
      (ctx, next) => {
        mwHits.push(`admin:${ctx.pathname}`);
        return next();
      },
      { path: '/admin/*' },
    );
    mwApp.use(
      (ctx, next) => {
        mwHits.push(`guard:${ctx.pathname}`);
        return next();
      },
      { exclude: '/public/*' },
    );

    try {
      // Encoded /%61dmin/data MUST trigger `{ path: '/admin/*' }`
      await mwApp.fetch('/%61dmin/data');
      assert.ok(mwHits.includes('admin:/%61dmin/data'), `Expected /%61dmin/data to trigger /admin/* middleware: ${JSON.stringify(mwHits)}`);

      // Encoded traversal /public%2f..%2fadmin/data (where WHATWG URL keeps %2f uncollapsed!) MUST trigger BOTH /admin/* AND non-excluded guard
      await mwApp.fetch('/public%2f..%2fadmin/data');
      assert.ok(mwHits.includes('admin:/public%2f..%2fadmin/data'));
      assert.ok(mwHits.includes('guard:/public%2f..%2fadmin/data'));

      // Encoded exclude /%70ublic/info or /public%2Finfo MUST NOT match `exclude: '/public/*'`
      await mwApp.fetch('/%70ublic/info');
      assert.ok(mwHits.includes('guard:/%70ublic/info'));
      await mwApp.fetch('/public%2Finfo');
      assert.ok(mwHits.includes('guard:/public%2Finfo'));

      // Malformed % encoding fails closed (included in path-scoped mw, never excluded)
      await mwApp.fetch('/%ZZ/bad');
      assert.ok(mwHits.includes('admin:/%ZZ/bad'));
      assert.ok(mwHits.includes('guard:/%ZZ/bad'));

      // Legitimate /public/info IS excluded cleanly
      const beforePublic = mwHits.length;
      const pubRes = await mwApp.fetch('/public/info');
      assert.equal(pubRes.status, 200);
      assert.equal(mwHits.length, beforePublic);

      // Low: 400 prototype-pollution query error still receives outer securityHeaders() & cors() headers
      const protoRes = await mwApp.fetch('/public/info?__proto__=polluted', {
        headers: { origin: 'https://client.example' },
      });
      assert.equal(protoRes.status, 400);
      assert.equal(protoRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(protoRes.headers.get('access-control-allow-origin'), 'https://client.example');
    } finally {
      await mwApp.close();
    }

    // 2. [M-4] Parameter-level ValidationPipe({ forbidNonWhitelisted: true }) is NOT bypassed by looser global ValidationPipe({ whitelist: true })
    class CreateWidgetDto {
      name;
    }
    IsString()(CreateWidgetDto.prototype, 'name');

    class WidgetCtrl {
      strictA(dto) {
        return { name: dto.name, isDto: dto instanceof CreateWidgetDto };
      }
      strictB(dto) {
        return { name: dto.name, isDto: dto instanceof CreateWidgetDto };
      }
      loose(dto) {
        return { name: dto.name, keys: Object.keys(dto) };
      }
    }
    Controller({
      prefix: '/widgets',
      meta: { version: '2', status: 201, headers: { 'x-ctrl-meta': 'from-combined' } },
    })(WidgetCtrl);
    Post('/strict-a')(WidgetCtrl.prototype, 'strictA', Object.getOwnPropertyDescriptor(WidgetCtrl.prototype, 'strictA'));
    Body(CreateWidgetDto, new ValidationPipe({ forbidNonWhitelisted: true }))(WidgetCtrl.prototype, 'strictA', 0);
    Post('/strict-b')(WidgetCtrl.prototype, 'strictB', Object.getOwnPropertyDescriptor(WidgetCtrl.prototype, 'strictB'));
    Body(new ValidationPipe(CreateWidgetDto, { forbidNonWhitelisted: true }))(WidgetCtrl.prototype, 'strictB', 0);
    Post('/loose')(WidgetCtrl.prototype, 'loose', Object.getOwnPropertyDescriptor(WidgetCtrl.prototype, 'loose'));
    Body(CreateWidgetDto)(WidgetCtrl.prototype, 'loose', 0);

    // Re-register duplicate GET route to test RouteRegistry/Router deduplication
    const DupCtrlA = defineController('/dup', {
      setup: () => ({ get: route.get('/item', () => ({ version: 'first' })) }),
    });
    const DupCtrlB = defineController('/dup', {
      setup: () => ({ get: route.get('/item', () => ({ version: 'second' })) }),
    });

    const valApp = await createServer(
      defineModule({ name: 'ValMergeApp', controllers: [WidgetCtrl, DupCtrlA, DupCtrlB] }),
      { accessLog: false },
    );
    valApp.useGlobalPipes(new ValidationPipe({ whitelist: true }));

    try {
      // Low: decorated controller reads version, status, headers from combinedMeta
      const okA = await valApp.fetch('/v2/widgets/strict-a', { method: 'POST', json: { name: 'bolt' } });
      assert.equal(okA.status, 201);
      assert.equal(okA.headers.get('x-ctrl-meta'), 'from-combined');
      assert.deepEqual(await okA.json(), { name: 'bolt', isDto: true });

      // Unknown property rejected with 400 (NOT silently stripped by global whitelist pipe!)
      const rejA = await valApp.fetch('/v2/widgets/strict-a', {
        method: 'POST',
        json: { name: 'bolt', extraForbidden: true },
      });
      assert.equal(rejA.status, 400);

      const rejB = await valApp.fetch('/v2/widgets/strict-b', {
        method: 'POST',
        json: { name: 'nut', extraForbidden: true },
      });
      assert.equal(rejB.status, 400);

      // Loose endpoint still strips unknown properties via global whitelist pipe
      const looseRes = await valApp.fetch('/v2/widgets/loose', {
        method: 'POST',
        json: { name: 'washer', extraStripped: true },
      });
      assert.equal(looseRes.status, 201);
      assert.deepEqual(await looseRes.json(), { name: 'washer', keys: ['name'] });

      // Low: re-registered METHOD + path is deduplicated in routes, manifest, and router._allRoutes
      const dupRes = await valApp.fetch('/dup/item');
      assert.equal(dupRes.status, 200);
      assert.deepEqual(await dupRes.json(), { version: 'second' });
      const manifestDups = valApp.getRouteManifest().filter((r) => r.method === 'GET' && r.fullPath === '/dup/item');
      assert.equal(manifestDups.length, 1);
      const routerDups = valApp.routeRegistry.router._allRoutes.filter((r) => r.method === 'GET' && r.path === '/dup/item');
      assert.equal(routerDups.length, 1);
    } finally {
      await valApp.close();
    }

    // 3. Low: JSON mode Logger.http() emits 5xx at 'error', 4xx at 'warn', 2xx at 'info'
    const jsonLines = [];
    const jsonLogger = new Logger({
      format: 'json',
      level: 'info',
      write: (line, lvl) => jsonLines.push({ parsed: JSON.parse(line), lvl }),
    });
    jsonLogger.http({ method: 'GET', path: '/ok', status: 200, durationMs: 2 });
    jsonLogger.http({ method: 'GET', path: '/missing', status: 404, durationMs: 3 });
    jsonLogger.http({ method: 'POST', path: '/boom', status: 500, durationMs: 5 });
    assert.equal(jsonLines[0].parsed.level, 'info');
    assert.equal(jsonLines[1].parsed.level, 'warn');
    assert.equal(jsonLines[2].parsed.level, 'error');
    assert.equal(jsonLines[2].lvl, 'error');
  });
});
