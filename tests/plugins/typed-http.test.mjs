import fs from 'node:fs';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { h, createApp, inject, renderToString } from '../../packages/core/index.js';
import {
  createHttpClient,
  createTypedClient,
  interpolatePath,
  HttpError,
  TYPED_HTTP_TOKEN,
} from '../../packages/http/index.js';
import { s } from '../../packages/schema/index.js';
import {
  createServer,
  defineModule,
  defineController,
  route,
  NotFoundException,
} from '../../packages/server/index.js';

function makeJsonResponse(body, { status = 200, statusText = 'OK', headers = {} } = {}) {
  const hdrs = new Headers(headers);
  if (body !== null && body !== undefined && !hdrs.has('content-type')) {
    hdrs.set('content-type', 'application/json');
  }
  const payload = body === null || body === undefined || status === 204 ? null : JSON.stringify(body);
  return new Response(payload, { status, statusText, headers: hdrs });
}

describe('@nulweld/http — createTypedClient() typed full-stack RPC client', () => {
  it('interpolates :param, optional :param?, and *wildcard segments safely with URI encoding', () => {
    assert.equal(
      interpolatePath('/orders/:id/items/:itemId', { id: 'ORD 1/2', itemId: 42 }, 'GET'),
      '/orders/ORD%201%2F2/items/42'
    );
    assert.equal(interpolatePath('/files/:name?', {}), '/files');
    assert.equal(interpolatePath('/files/:name?', { name: 'report.pdf' }), '/files/report.pdf');
    assert.equal(
      interpolatePath('/assets/*filePath', { filePath: 'docs/my report/v1.pdf' }),
      '/assets/docs/my%20report/v1.pdf'
    );
    assert.throws(
      () => interpolatePath('/orders/:id', {}, 'GET'),
      /Missing required route parameter ":id" for GET \/orders\/:id/
    );
    // Prototype-pollution safety: inherited Object.prototype keys must NOT satisfy :toString
    assert.throws(
      () => interpolatePath('/items/:toString', {}, 'GET'),
      /Missing required route parameter ":toString"/
    );
  });

  it('handles nested endpoint maps, shorthands, query serialization, POST/PATCH/DELETE, headers, and does not leak path params into query', async () => {
    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url, init });
      if (init.method === 'DELETE') {
        return makeJsonResponse(null, { status: 204, statusText: 'No Content' });
      }
      return makeJsonResponse({
        method: init.method,
        url,
        headers: init.headers,
        body: init.body ? JSON.parse(init.body) : null,
      });
    };

    const api = createTypedClient({
      baseUrl: 'https://erp.example.test/api',
      headers: { 'X-Client': 'nulweld', 'X-Drop': 'yes' },
      fetch: mockFetch,
      routes: {
        health: 'GET /health',
        orders: {
          list: { method: 'GET', path: '/orders' },
          getOne: { method: 'GET', path: '/orders/:id', headers: { 'X-Route': 'order-detail' } },
          create: { method: 'POST', path: '/orders' },
          update: { method: 'PATCH', path: '/orders/:id' },
          remove: { method: 'DELETE', path: '/orders/:id' },
        },
        customers: {
          prefix: '/customers',
          routes: {
            byId: 'GET /:customerId',
          },
        },
      },
    });

    // Ensure Proxy is safe to await / Promise.resolve (never acts as a thenable)
    const awaited = await Promise.resolve(api);
    assert.equal(awaited, api);
    assert.equal(api.nonexistent, undefined);
    assert.equal(api.orders.unknownMethod, undefined);
    assert.equal(api.orders.getOne.method, 'GET');
    assert.equal(api.orders.getOne.path, '/orders/:id');

    // Flat shorthand GET with zero arguments
    const health = await api.health();
    assert.equal(health.url, 'https://erp.example.test/api/health');

    // GET with query arrays & null/undefined omission
    await api.orders.list({
      query: { page: 2, pageSize: 25, status: ['draft', 'confirmed'], ignored: undefined, nil: null },
    });
    assert.equal(
      calls[1].url,
      'https://erp.example.test/api/orders?page=2&pageSize=25&status=draft&status=confirmed'
    );

    // GET with :id path param + query + merged/overridden/dropped headers
    const detail = await api.orders.getOne({
      params: { id: 'ORD/99' },
      query: { include: 'items' },
      headers: { 'X-Trace': 'abc', 'X-Drop': undefined, Authorization: 'Bearer tok-1' },
    });
    assert.equal(detail.url, 'https://erp.example.test/api/orders/ORD%2F99?include=items');
    assert.equal(detail.headers['X-Client'], 'nulweld');
    assert.equal(detail.headers['X-Route'], 'order-detail');
    assert.equal(detail.headers['X-Trace'], 'abc');
    assert.equal(detail.headers['Authorization'], 'Bearer tok-1');
    assert.equal('X-Drop' in detail.headers, false);

    // POST with JSON body
    const created = await api.orders.create({
      body: { orderNumber: 'ORD-101', totalAmount: 250.5 },
    });
    assert.equal(created.method, 'POST');
    assert.equal(created.url, 'https://erp.example.test/api/orders');
    assert.equal(created.headers['Content-Type'], 'application/json');
    assert.deepEqual(created.body, { orderNumber: 'ORD-101', totalAmount: 250.5 });

    // PATCH with path param + body
    const patched = await api.orders.update({
      params: { id: 'ord-1' },
      body: { status: 'shipped' },
    });
    assert.equal(patched.method, 'PATCH');
    assert.equal(patched.url, 'https://erp.example.test/api/orders/ord-1');
    assert.deepEqual(patched.body, { status: 'shipped' });

    // DELETE returning 204 -> null
    const deleted = await api.orders.remove({ params: { id: 'ord-1' } });
    assert.equal(deleted, null);
    assert.equal(calls[5].init.method, 'DELETE');
    assert.equal(calls[5].url, 'https://erp.example.test/api/orders/ord-1');

    // Controller-style { prefix, routes } descriptor
    const customer = await api.customers.byId({ params: { customerId: 'cust-7' } });
    assert.equal(customer.url, 'https://erp.example.test/api/customers/cust-7');
  });

  it('propagates HttpError with RFC 9457 detail and runs onRequest/onError hooks', async () => {
    const errors = [];
    const baseClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      onRequest: (cfg) => {
        cfg.headers['X-Signed'] = 'yes';
      },
      onError: (err) => {
        errors.push(err);
      },
      fetch: async (_url, init) => {
        assert.equal(init.headers['X-Signed'], 'yes');
        return makeJsonResponse(
          {
            type: 'https://nulweld.dev/errors/validation',
            title: 'Validation Failed',
            status: 400,
            detail: 'orderNumber must be at least 3 chars',
            issues: [{ path: ['orderNumber'], code: 'too_small', message: 'Too short' }],
          },
          { status: 400, statusText: 'Bad Request' }
        );
      },
    });

    const api = createTypedClient({
      client: baseClient,
      routes: {
        orders: {
          create: { method: 'POST', path: '/orders' },
        },
      },
    });

    assert.equal(api.$http, baseClient);

    await assert.rejects(
      () => api.orders.create({ body: { orderNumber: 'x' } }),
      (err) => {
        assert.ok(err instanceof HttpError);
        assert.equal(err.status, 400);
        assert.equal(err.message, 'orderNumber must be at least 3 chars');
        assert.equal(err.body.issues.length, 1);
        return true;
      }
    );
    assert.equal(errors.length, 1);
  });

  it('builds a live typed client from @nulweld/server getRouteManifest() and calls app.fetch() end-to-end', async () => {
    const store = new Map([['ord-1', { id: 'ord-1', orderNumber: 'ORD-001', status: 'draft' }]]);

    const OrdersController = defineController('/api/orders', {
      name: 'OrdersController',
      setup() {
        return {
          list: route.get('/', {
            query: s.object({
              status: s.string().optional(),
            }),
            handler: ({ query }) => {
              const items = [...store.values()].filter((o) => !query.status || o.status === query.status);
              return { items, total: items.length };
            },
          }),
          getOne: route.get('/:id', {
            params: s.object({ id: s.string() }),
            handler: ({ params }) => {
              const found = store.get(params.id);
              if (!found) throw new NotFoundException(`Order ${params.id} not found`);
              return found;
            },
          }),
          create: route.post('/', {
            status: 201,
            body: s.object({ orderNumber: s.string().min(3) }),
            handler: ({ body }) => {
              const created = { id: `ord-${store.size + 1}`, orderNumber: body.orderNumber, status: 'draft' };
              store.set(created.id, created);
              return created;
            },
          }),
          patch: route.patch('/:id', {
            params: s.object({ id: s.string() }),
            body: s.object({ status: s.enum(['draft', 'confirmed', 'shipped']) }),
            handler: ({ params, body }) => {
              const existing = store.get(params.id);
              if (!existing) throw new NotFoundException(`Order ${params.id} not found`);
              const next = { ...existing, status: body.status };
              store.set(params.id, next);
              return next;
            },
          }),
          remove: route.delete('/:id', {
            status: 204,
            params: s.object({ id: s.string() }),
            handler: ({ params }) => {
              store.delete(params.id);
              return null;
            },
          }),
        };
      },
    });

    const AppModule = defineModule({
      name: 'AppModule',
      controllers: [OrdersController],
    });

    const serverApp = await createServer(AppModule, { logger: false });
    try {
      const api = createTypedClient({
        baseUrl: 'http://nulweld.local/api',
        manifest: serverApp.getRouteManifest(),
        fetch: (url, init) => serverApp.fetch(new Request(url, init)),
      });

      const created = await api.orders.create({ body: { orderNumber: 'ORD-002' } });
      assert.equal(created.id, 'ord-2');
      assert.equal(created.orderNumber, 'ORD-002');

      const updated = await api.orders.patch({ params: { id: 'ord-2' }, body: { status: 'confirmed' } });
      assert.equal(updated.status, 'confirmed');

      const filtered = await api.orders.list({ query: { status: 'confirmed' } });
      assert.equal(filtered.total, 1);
      assert.equal(filtered.items[0].id, 'ord-2');

      const fetched = await api.orders.getOne({ params: { id: 'ord-1' } });
      assert.equal(fetched.orderNumber, 'ORD-001');

      await assert.rejects(
        () => api.orders.getOne({ params: { id: 'missing-id' } }),
        (err) => err instanceof HttpError && err.status === 404 && /missing-id/.test(err.message)
      );

      const del = await api.orders.remove({ params: { id: 'ord-2' } });
      assert.equal(del, null);
      assert.equal((await api.orders.list()).total, 1);

      // Regression: passing an existing createHttpClient({ baseUrl: '.../api' }) + manifest must NOT double /api/api
      const sharedClient = createHttpClient({
        baseUrl: 'http://nulweld.local/api',
        fetch: (url, init) => serverApp.fetch(new Request(url, init)),
      });
      assert.equal(sharedClient.baseUrl, 'http://nulweld.local/api');
      const apiFromExisting = createTypedClient({
        client: sharedClient,
        manifest: serverApp.getRouteManifest(),
      });
      const viaExisting = await apiFromExisting.orders.list();
      assert.equal(viaExisting.total, 1);
      assert.equal(viaExisting.items[0].id, 'ord-1');
    } finally {
      await serverApp.close();
    }
  });

  it('supports zero-config convention proxy mode and Nulweld DI plugin installation', async () => {
    const seen = [];
    const api = createTypedClient({
      baseUrl: '/api',
      fetch: async (url, init) => {
        seen.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
        return makeJsonResponse({ ok: true });
      },
    });

    await api.orders.list({ query: { page: 1 } });
    await api.orders.getOne({ params: { id: '42' } });
    await api.orders.create({ body: { orderNumber: 'ORD-9' } });
    await api.orders.patch({ params: { id: '42' }, body: { status: 'shipped' } });
    await api.orders.remove({ params: { id: '42' } });

    assert.deepEqual(seen, [
      { url: '/api/orders?page=1', method: 'GET', body: null },
      { url: '/api/orders/42', method: 'GET', body: null },
      { url: '/api/orders', method: 'POST', body: { orderNumber: 'ORD-9' } },
      { url: '/api/orders/42', method: 'PATCH', body: { status: 'shipped' } },
      { url: '/api/orders/42', method: 'DELETE', body: null },
    ]);

    let injected = null;
    const Probe = () => {
      injected = inject(TYPED_HTTP_TOKEN);
      return h('div', null, injected === api ? 'wired' : 'missing');
    };
    const app = createApp(Probe).use(api);
    assert.equal(app.inject(TYPED_HTTP_TOKEN), api);
    assert.ok(renderToString(app).includes('wired'));
  });

  it('rejects . and .. path traversal in interpolatePath, supports multiple custom DI tokens, enforces non-callable explicit namespaces, and satisfies Proxy ownKeys/descriptor invariants', () => {
    // 1. Path traversal rejection in :param and *wildcard
    assert.throws(() => interpolatePath('/api/orders/:id/status', { id: '..' }, 'GET'), /path traversal/i);
    assert.throws(() => interpolatePath('/api/orders/:id/status', { id: '.' }, 'GET'), /path traversal/i);
    assert.throws(() => interpolatePath('/assets/*filePath', { filePath: 'a/../secret.txt' }, 'GET'), /path traversal/i);
    assert.throws(() => interpolatePath('/assets/*filePath', { filePath: './secret.txt' }, 'GET'), /path traversal/i);
    assert.throws(() => interpolatePath('/assets/*filePath', { filePath: '..' }, 'GET'), /path traversal/i);
    // Dots inside normal filenames remain allowed
    assert.equal(interpolatePath('/files/:name', { name: 'v1.2..final.pdf' }), '/files/v1.2..final.pdf');

    // 2. Multiple typed clients with distinct custom DI tokens do not collide in app.use()
    const ORDERS_TOKEN = Symbol('orders-api');
    const BILLING_TOKEN = Symbol('billing-api');
    const ordersApi = createTypedClient({
      token: ORDERS_TOKEN,
      baseUrl: '/orders-api',
      routes: { orders: { list: 'GET /orders', getOne: 'GET /orders/:id' } },
    });
    const billingApi = createTypedClient({
      token: BILLING_TOKEN,
      baseUrl: '/billing-api',
      routes: { invoices: { list: 'GET /invoices' } },
    });

    assert.notEqual(ordersApi.name, billingApi.name);
    const app = createApp(() => h('div')).use(ordersApi).use(billingApi);
    assert.equal(app.inject(ORDERS_TOKEN), ordersApi);
    assert.equal(app.inject(BILLING_TOKEN), billingApi);

    // 3. Explicit non-root namespace is NOT callable and satisfies Object.keys / spread Proxy invariants
    assert.equal(typeof ordersApi.orders, 'object');
    assert.throws(() => ordersApi.orders(), TypeError);
    assert.deepEqual(Object.keys(ordersApi.orders), ['list', 'getOne']);
    const spreadNs = { ...ordersApi.orders };
    assert.equal(typeof spreadNs.list, 'function');
    assert.equal(typeof spreadNs.getOne, 'function');

    const rootKeys = Object.keys(ordersApi);
    assert.ok(rootKeys.includes('orders'));
    assert.ok(rootKeys.includes('name'));
    assert.doesNotThrow(() => ({ ...ordersApi }));

    // 4. Zero-config convention mode proxy also satisfies Object.keys / spread without TypeError
    const convApi = createTypedClient({ baseUrl: '/api' });
    assert.equal(typeof convApi.orders, 'function');
    assert.deepEqual(Object.keys(convApi.orders), []);
    assert.deepEqual({ ...convApi.orders }, {});
  });

  it('prevents SSRF/host hijack via empty :param, empty *wildcard, protocol-relative paths, and root-level convention routes', async () => {
    // 1. Empty string for required :param is rejected
    assert.throws(() => interpolatePath('/:tenant/evil.com', { tenant: '' }, 'GET'), /Empty required route parameter ":tenant"/);
    assert.throws(() => interpolatePath('/orders/:id/items', { id: '' }, 'GET'), /Empty required route parameter ":id"/);

    // Optional :param? with empty string is skipped cleanly (no leading //)
    assert.equal(interpolatePath('/:opt?/orders', { opt: '' }), '/orders');

    // 2. Empty leading *wildcard is skipped cleanly so joined path never collapses to //
    assert.equal(interpolatePath('/*prefix/evil.com', { prefix: '' }), '/evil.com');
    assert.equal(interpolatePath('/*prefix/evil.com', { prefix: '///' }), '/evil.com');
    assert.equal(interpolatePath('/files/*rest', { rest: '' }), '/files');
    assert.equal(interpolatePath('/*rest', { rest: '' }), '/');

    // 3. Protocol-relative // or /\ templates / interpolated results are forbidden
    assert.throws(() => interpolatePath('/:opt?//evil.com', {}), /Protocol-relative/i);
    assert.throws(() => interpolatePath('//evil.com/steal'), /Protocol-relative/i);
    assert.throws(() => interpolatePath('//evil.com/:id', { id: '1' }), /Protocol-relative/i);
    assert.throws(() => interpolatePath('/\\evil.com/steal'), /Protocol-relative/i);

    const seen = [];
    const mockFetch = async (url, init) => {
      seen.push({ url, method: init.method });
      return makeJsonResponse({ ok: true });
    };

    // 4. Root-level convention routes never produce //host SSRF
    const convApi = createTypedClient({
      baseUrl: 'https://api.example.test',
      fetch: mockFetch,
    });
    await convApi.get({ params: { id: 'evil.com' } });
    await convApi.list();
    await convApi.delete({ params: { id: 'evil.com' } });
    await convApi.create({ body: { x: 1 } });
    assert.deepEqual(seen, [
      { url: 'https://api.example.test/evil.com', method: 'GET' },
      { url: 'https://api.example.test/', method: 'GET' },
      { url: 'https://api.example.test/evil.com', method: 'DELETE' },
      { url: 'https://api.example.test/', method: 'POST' },
    ]);

    // 5. Explicit route tree rejects protocol-relative route paths at invoke time
    const badTreeApi = createTypedClient({
      baseUrl: 'https://api.example.test',
      fetch: mockFetch,
      routes: {
        hijack: { method: 'GET', path: '//evil.com/exfil' },
        collapsed: { method: 'GET', path: '/:opt?//evil.com/exfil' },
      },
    });
    assert.throws(() => badTreeApi.hijack(), /Protocol-relative/i);
    assert.throws(() => badTreeApi.collapsed({}), /Protocol-relative/i);

    // 6. H-9: ASCII whitespace & control-character obfuscation of protocol-relative paths is rejected
    const obfuscatedPaths = [
      ' //evil.com/exfil',
      '\t//evil.com/exfil',
      '/\t/evil.com/exfil',
      '/\n/evil.com/exfil',
      '/\r/evil.com/exfil',
      '\x00//evil.com/exfil',
      '\x7f/orders',
      ' /\\evil.com/exfil',
      ' \\evil.com/exfil',
      ' /:opt?//evil.com/exfil',
    ];
    for (const bad of obfuscatedPaths) {
      assert.throws(
        () => interpolatePath(bad, {}),
        /Protocol-relative/i,
        `interpolatePath must reject obfuscated path ${JSON.stringify(bad)}`,
      );
    }

    const obfuscatedApi = createTypedClient({
      baseUrl: 'https://api.example.test',
      fetch: mockFetch,
      routes: {
        ws: { method: 'GET', path: ' //evil.com/steal' },
        tab: { method: 'GET', path: '/\t/evil.com/steal' },
        ctrl: { method: 'GET', path: '/orders/\x00evil' },
      },
    });
    assert.throws(() => obfuscatedApi.ws(), /Protocol-relative/i);
    assert.throws(() => obfuscatedApi.tab(), /Protocol-relative/i);
    assert.throws(() => obfuscatedApi.ctrl(), /Protocol-relative/i);

    // 7. Symbol.for() registered tokens and dynamic Symbol() tokens both derive stable non-colliding plugin names,
    //    and buildTreeFromManifest filters BLOCKED_PROXY_KEYS on both namespace and handler
    const regTok1 = Symbol.for('nulweld.test.typed.a');
    const regTok2 = Symbol.for('nulweld.test.typed.b');
    const dynTok = Symbol('dyn-typed');
    const regClient1 = createTypedClient({ token: regTok1, routes: { ok: 'GET /ok' } });
    const regClient1Again = createTypedClient({ token: regTok1, routes: { ok: 'GET /ok' } });
    const regClient2 = createTypedClient({ token: regTok2, routes: { ok: 'GET /ok' } });
    const dynClient = createTypedClient({ token: dynTok, routes: { ok: 'GET /ok' } });
    assert.equal(regClient1.name, regClient1Again.name);
    assert.notEqual(regClient1.name, regClient2.name);
    assert.notEqual(regClient1.name, dynClient.name);

    const manifestClient = createTypedClient({
      baseUrl: 'https://api.example.test',
      fetch: mockFetch,
      manifest: [
        { method: 'GET', fullPath: '/__proto__/a', controller: '__proto__', handler: 'list' },
        { method: 'GET', fullPath: '/constructor/a', controller: 'constructor', handler: 'list' },
        { method: 'GET', fullPath: '/orders/proto', controller: 'OrdersController', handler: '__proto__' },
        { method: 'GET', fullPath: '/orders/then', controller: 'OrdersController', handler: 'then' },
        { method: 'GET', fullPath: '/orders', controller: 'OrdersController', handler: 'list' },
      ],
    });
    assert.equal(Object.keys(manifestClient.$routes).includes('__proto__'), false);
    assert.equal(Object.keys(manifestClient.$routes).includes('constructor'), false);
    assert.deepEqual(Object.keys(manifestClient.$routes.orders), ['list']);
  });

  it('rejects path traversal & query/wildcard injection in convention mode (H-2) and allows Headers on RouteDescriptorInput (L-1)', async () => {
    const seen = [];
    const mockFetch = async (url, init) => {
      seen.push({ url, method: init.method, headers: init.headers });
      return makeJsonResponse({ ok: true });
    };

    const api = createTypedClient({
      baseUrl: 'https://api.example.com/api/v1',
      headers: { Authorization: 'Bearer secret-token' },
      fetch: mockFetch,
    });

    // 1. Resource / action dot-segment traversal, separators, wildcards, query/hash, controls
    assert.throws(() => api['orders']['..']['..']['admin'].list(), /Invalid convention route/i);
    assert.throws(() => api['orders']['.'].list(), /Invalid convention route/i);
    assert.throws(() => api['orders']['..'](), /Invalid convention route/i);
    assert.throws(() => api['orders']['.'](), /Invalid convention route/i);
    assert.throws(() => api['orders']['a/b'].list(), /Invalid convention route/i);
    assert.throws(() => api['orders']['a\\b'].list(), /Invalid convention route/i);
    assert.throws(() => api['orders']['admin?role=superadmin'].list(), /Invalid convention route/i);
    assert.throws(() => api['orders']['a#frag'].list(), /Invalid convention route/i);
    assert.throws(() => api['orders']['*wild'].list(), /Invalid convention route/i);
    assert.throws(() => api['orders']['\x00bad'].list(), /Invalid convention route/i);
    assert.throws(() => api[''].list(), /Invalid convention route/i);

    // 2. Malicious params keys injecting path traversal, query params, regex constraints, or controls
    const badParamKeys = [
      'x?/../../../admin/secret?role=superadmin',
      '..',
      '.',
      '',
      'a/b',
      'a\\b',
      'a:b',
      'a?b',
      'a*b',
      'id(foo)',
      'id#frag',
      'id\r\nx',
    ];
    for (const badKey of badParamKeys) {
      assert.throws(
        () => api.orders.get({ params: { [badKey]: '1' } }),
        /Invalid convention route parameter key/i,
        `must reject convention param key ${JSON.stringify(badKey)}`,
      );
    }

    assert.equal(seen.length, 0, 'rejected convention calls must never invoke fetch');

    // Valid convention calls still succeed
    await api.orders.get({ params: { id: 'ord-42' } });
    await api.orders.exportCsv({ params: { year: '2026' } });
    assert.deepEqual(
      seen.map((c) => `${c.method} ${c.url}`),
      [
        'GET https://api.example.com/api/v1/orders/ord-42',
        'GET https://api.example.com/api/v1/orders/exportCsv/2026',
      ],
    );

    // 3. L-1 & L-5: RouteDescriptorInput.headers accepts Headers instances and tuple arrays (HttpHeadersInput) both at runtime and in index.d.ts
    const hdrApi = createTypedClient({
      baseUrl: 'https://api.example.com/api/v1',
      fetch: mockFetch,
      routes: {
        orders: {
          list: {
            method: 'GET',
            path: '/orders',
            headers: new Headers({ 'X-Route-Header': 'from-headers-instance' }),
          },
          export: {
            method: 'GET',
            path: '/orders/export',
            headers: [
              ['X-Tuple-Header', 'from-tuple'],
              ['X-Override', 'base'],
            ],
          },
        },
      },
    });
    await hdrApi.orders.list();
    assert.equal(seen[seen.length - 1].headers['x-route-header'], 'from-headers-instance');

    await hdrApi.orders.export({ headers: [['x-override', 'call']] });
    assert.equal(seen[seen.length - 1].headers['X-Tuple-Header'], 'from-tuple');
    assert.equal(seen[seen.length - 1].headers['x-override'], 'call');

    const httpDts = fs.readFileSync(new URL('../../packages/http/index.d.ts', import.meta.url), 'utf8');
    assert.match(
      httpDts,
      /export type RouteDescriptorInput =[\s\S]*?headers\?: HttpHeadersInput;/,
    );
    assert.match(
      httpDts,
      /export type HttpHeadersInput =[\s\S]*?ReadonlyArray<\[string, string \| undefined \| null\]>;/,
    );
  });

  it('H-3: rejects scheme-prefixed relative route paths in interpolatePath and createTypedClient while preserving absolute https:// templates', async () => {
    const schemeRelativePaths = [
      'http:evil.com/steal',
      'http:/evil.com/steal',
      'http:\\evil.com/steal',
      'https:evil.com/steal',
      '  HTTP:evil.com/steal',
      'javascript:alert(1)',
      'ftp:evil.com/file',
    ];
    for (const bad of schemeRelativePaths) {
      assert.throws(
        () => interpolatePath(bad, {}),
        /Protocol-relative/i,
        `interpolatePath must reject scheme-prefixed relative path ${JSON.stringify(bad)}`,
      );
    }
    assert.throws(() => interpolatePath('http:evil.com/:id', { id: '42' }), /Protocol-relative/i);
    assert.throws(() => interpolatePath(':opt?/http:evil.com', {}), /Protocol-relative/i);

    const seen = [];
    const mockFetch = async (url, init) => {
      seen.push({ url, method: init.method, headers: init.headers });
      return makeJsonResponse({ ok: true });
    };

    const api = createTypedClient({
      baseUrl: '',
      headers: { Authorization: 'Bearer secret' },
      fetch: mockFetch,
      routes: {
        badNoSlash: { method: 'GET', path: 'http:evil.com/steal' },
        badOneSlash: { method: 'GET', path: 'http:/evil.com/steal' },
        badBackslash: { method: 'GET', path: 'http:\\evil.com/steal' },
        badOptional: { method: 'GET', path: ':opt?/http:evil.com/steal' },
        absOk: { method: 'GET', path: 'https://partner.example.test/orders/:id' },
        colonAfterSlash: { method: 'GET', path: '/orders/v1:export' },
        relColonAfterSlash: { method: 'GET', path: 'orders/v1:export' },
      },
    });

    assert.throws(() => api.badNoSlash(), /Protocol-relative/i);
    assert.throws(() => api.badOneSlash(), /Protocol-relative/i);
    assert.throws(() => api.badBackslash(), /Protocol-relative/i);
    assert.throws(() => api.badOptional({}), /Protocol-relative/i);
    assert.equal(seen.length, 0);

    // Absolute http(s):// templates and valid paths containing colons after '/' remain supported
    await api.absOk({ params: { id: '99' } });
    assert.equal(seen[0].url, 'https://partner.example.test/orders/99');
    assert.equal('Authorization' in seen[0].headers, false);

    await api.colonAfterSlash();
    assert.equal(seen[1].url, '/orders/v1:export');
    await api.relColonAfterSlash();
    assert.equal(seen[2].url, 'orders/v1:export');
    assert.equal(interpolatePath('/:id', { id: 'http:evil.com' }), '/http%3Aevil.com');
  });
});
