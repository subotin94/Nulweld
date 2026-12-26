import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { h, createApp, inject, renderToString } from '../../packages/core/index.js';
import { createHttpClient, HttpError, HTTP_TOKEN } from '../../packages/http/index.js';

function makeResponse(body, { status = 200, statusText = 'OK', headers = {} } = {}) {
  const isObj = body !== null && typeof body === 'object' && typeof body !== 'string';
  const payload = body === null || body === undefined ? '' : isObj ? JSON.stringify(body) : String(body);
  const hdrs = new Headers(headers);
  if (isObj && !hdrs.has('content-type')) {
    hdrs.set('content-type', 'application/json');
  }
  return new Response(status === 204 ? null : payload, { status, statusText, headers: hdrs });
}

describe('@nulweld/http — requests, JSON, interceptors & errors', () => {
  it('sends GET/POST/PUT/PATCH/DELETE with baseUrl, params, headers, and auto JSON', async () => {
    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url, init });
      if (init.method === 'DELETE') {
        return makeResponse(null, { status: 204, statusText: 'No Content' });
      }
      return makeResponse({ ok: true, method: init.method, echo: init.body ? JSON.parse(init.body) : null });
    };

    const http = createHttpClient({
      baseUrl: 'https://api.example.test/v1/',
      headers: { 'X-App': 'nulweld', 'X-Remove-Me': '1' },
      fetch: mockFetch,
    });

    assert.equal(http.name, '@nulweld/http');
    assert.equal(http.version, '0.1.0');

    const getRes = await http.get('/orders', {
      params: { status: 'open', tag: ['a', 'b'], ignored: undefined },
      headers: { 'x-remove-me': undefined, 'X-Trace': 't1' },
    });
    assert.equal(getRes.ok, true);
    assert.equal(calls[0].url, 'https://api.example.test/v1/orders?status=open&tag=a&tag=b');
    assert.equal(calls[0].init.headers['X-App'], 'nulweld');
    assert.equal(calls[0].init.headers['X-Trace'], 't1');
    assert.equal('X-Remove-Me' in calls[0].init.headers, false);

    const postRes = await http.post('orders', { customer: 'Acme', total: 420 });
    assert.equal(calls[1].url, 'https://api.example.test/v1/orders');
    assert.equal(calls[1].init.method, 'POST');
    assert.equal(calls[1].init.headers['Content-Type'], 'application/json');
    assert.deepEqual(postRes.echo, { customer: 'Acme', total: 420 });

    const putRes = await http.put('/orders/1', { total: 500 });
    assert.equal(putRes.method, 'PUT');

    const patchRes = await http.patch('/orders/1', { status: 'shipped' });
    assert.equal(patchRes.method, 'PATCH');

    const delRes = await http.delete('/orders/1');
    assert.equal(delRes, null, '204 No Content must resolve to null');
  });

  it('passes raw bodies untouched and returns plain text responses', async () => {
    let seenBody = null;
    let seenHeaders = null;
    const http = createHttpClient({
      baseUrl: 'https://api.example.test',
      fetch: async (_url, init) => {
        seenBody = init.body;
        seenHeaders = init.headers;
        return new Response('pong', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      },
    });

    const text = await http.post('/ping', 'raw-payload');
    assert.equal(text, 'pong');
    assert.equal(seenBody, 'raw-payload');
    assert.equal('Content-Type' in seenHeaders, false);
  });

  it('runs async onRequest interceptor and passes modified headers/url through', async () => {
    let seenAuth = '';
    let seenUrl = '';

    const http = createHttpClient({
      baseUrl: 'https://api.example.test',
      onRequest: async (cfg) => {
        cfg.headers['Authorization'] = 'Bearer secret-token';
        return { ...cfg, url: cfg.url + '?signed=1' };
      },
      fetch: async (url, init) => {
        seenUrl = url;
        seenAuth = init.headers['Authorization'];
        return makeResponse({ ok: true });
      },
    });

    await http.get('/profile');
    assert.equal(seenAuth, 'Bearer secret-token');
    assert.equal(seenUrl, 'https://api.example.test/profile?signed=1');
  });

  it('throws typed HttpError and invokes onError exactly once on 4xx/5xx responses', async () => {
    const errorHookCalls = [];

    const http = createHttpClient({
      baseUrl: 'https://api.example.test',
      onError: (err, cfg) => {
        errorHookCalls.push({ err, method: cfg.method });
      },
      fetch: async () =>
        makeResponse(
          { message: 'Order not found', code: 'ORD_404' },
          { status: 404, statusText: 'Not Found' }
        ),
    });

    await assert.rejects(
      () => http.get('/orders/999'),
      (err) => {
        assert.ok(err instanceof HttpError);
        assert.equal(err.status, 404);
        assert.equal(err.statusText, 'Not Found');
        assert.equal(err.url, 'https://api.example.test/orders/999');
        assert.equal(err.message, 'Order not found');
        assert.deepEqual(err.body, { message: 'Order not found', code: 'ORD_404' });
        return true;
      }
    );

    assert.equal(errorHookCalls.length, 1, 'onError must be invoked exactly once');
    assert.equal(errorHookCalls[0].method, 'GET');
  });

  it('aborts hung requests via AbortController timeout and throws HttpError(408)', async () => {
    const errorHookCalls = [];
    let fetchAborted = false;

    const http = createHttpClient({
      baseUrl: 'https://api.example.test',
      timeoutMs: 30,
      onError: (err) => errorHookCalls.push(err),
      fetch: async (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            fetchAborted = true;
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        }),
    });

    await assert.rejects(
      () => http.get('/slow'),
      (err) => {
        assert.ok(err instanceof HttpError);
        assert.equal(err.status, 408);
        assert.equal(err.statusText, 'Request Timeout');
        assert.equal(err.url, 'https://api.example.test/slow');
        return true;
      }
    );

    assert.equal(fetchAborted, true);
    assert.equal(errorHookCalls.length, 1);
  });

  it('wraps network errors in HttpError(0) and supports external AbortSignal', async () => {
    const networkClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      fetch: async () => {
        throw new TypeError('Failed to fetch');
      },
    });

    await assert.rejects(
      () => networkClient.get('/down'),
      (err) => {
        assert.ok(err instanceof HttpError);
        assert.equal(err.status, 0);
        assert.match(err.message, /Failed to fetch/);
        return true;
      }
    );

    const externalAbort = new AbortController();
    externalAbort.abort(new Error('Cancelled by user'));
    const abortClient = createHttpClient({
      fetch: async (_url, init) => {
        if (init.signal.aborted) throw init.signal.reason;
        return makeResponse({ ok: true });
      },
    });

    await assert.rejects(
      () => abortClient.get('https://api.example.test/x', { signal: externalAbort.signal }),
      (err) => err instanceof HttpError && err.status === 0
    );
  });

  it('installs as Nulweld plugin and exposes client via inject(HTTP_TOKEN)', () => {
    const http = createHttpClient({ baseUrl: '/api' });
    let injected = null;

    const Probe = () => {
      injected = inject(HTTP_TOKEN);
      return h('span', null, injected ? 'ready' : 'missing');
    };

    const app = createApp(Probe).use(http);
    assert.equal(app.inject(HTTP_TOKEN), http);

    const htmlStr = renderToString(app);
    assert.equal(injected, http);
    assert.ok(htmlStr.includes('ready'));
  });

  it('throws a descriptive error if inject(HTTP_TOKEN) is called without installing the plugin', () => {
    const Bad = () => {
      inject(HTTP_TOKEN);
      return h('div', null, 'nope');
    };
    assert.throws(() => renderToString(createApp(Bad)), /No provider found/);
  });

  it('strips sensitive defaultHeaders and credentials on cross-origin URLs relative to baseUrl and places query params before #hash', async () => {
    const seen = [];
    const http = createHttpClient({
      baseUrl: 'https://api.example.test/v1',
      headers: {
        Authorization: 'Bearer super-secret',
        'X-API-Key': 'key-123',
        Cookie: 'sid=abc',
        'X-App': 'nulweld',
      },
      credentials: 'include',
      fetch: async (url, init) => {
        seen.push({ url, headers: init.headers, credentials: init.credentials });
        return makeResponse({ ok: true });
      },
    });

    // 1. Same-origin request keeps Authorization, X-API-Key, Cookie, credentials AND puts query before #hash
    await http.get('/orders#summary', { params: { page: 2 } });
    assert.equal(seen[0].url, 'https://api.example.test/v1/orders?page=2#summary');
    assert.equal(seen[0].headers['Authorization'], 'Bearer super-secret');
    assert.equal(seen[0].headers['X-API-Key'], 'key-123');
    assert.equal(seen[0].credentials, 'include');

    // Existing query + #hash appends cleanly before #hash
    await http.get('/orders?status=open#top', { params: { page: 3 } });
    assert.equal(seen[1].url, 'https://api.example.test/v1/orders?status=open&page=3#top');

    // 2. Cross-origin absolute URL strips sensitive defaultHeaders and credentials
    await http.get('https://evil.example/exfil');
    assert.equal(seen[2].url, 'https://evil.example/exfil');
    assert.equal('Authorization' in seen[2].headers, false);
    assert.equal('X-API-Key' in seen[2].headers, false);
    assert.equal('Cookie' in seen[2].headers, false);
    assert.equal(seen[2].credentials, undefined);
    assert.equal(seen[2].headers['X-App'], 'nulweld');

    // 3. Scheme downgrade (http vs https) is cross-origin
    await http.get('http://api.example.test/v1/orders', { credentials: 'include' });
    assert.equal('Authorization' in seen[3].headers, false);
    assert.equal(seen[3].credentials, undefined);

    // 4. Protocol-relative //evil.example is cross-origin
    await http.get('//evil.example/steal', { credentials: 'include' });
    assert.equal('Authorization' in seen[4].headers, false);
    assert.equal(seen[4].credentials, undefined);
  });

  it('keeps timeout and external AbortSignal active while reading a stalled response body', async () => {
    const hungBodyFetch = async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      url: 'https://api.example.test/stream',
      headers: new Headers({ 'content-type': 'application/json' }),
      text: () => new Promise(() => {}), // Headers resolved, body stalls forever!
    });

    // 1. Timeout aborts stalled body read with HttpError(408)
    const timeoutClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      timeoutMs: 30,
      fetch: hungBodyFetch,
    });
    await assert.rejects(
      () => timeoutClient.get('/stream'),
      (err) => err instanceof HttpError && err.status === 408 && err.statusText === 'Request Timeout',
    );

    // 2. External AbortSignal aborts stalled body read with HttpError(0)
    const ac = new AbortController();
    const signalClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      timeoutMs: 5000,
      fetch: hungBodyFetch,
    });
    setTimeout(() => ac.abort(new Error('user-cancel-body')), 20);
    await assert.rejects(
      () => signalClient.get('/stream', { signal: ac.signal }),
      (err) => err instanceof HttpError && err.status === 0,
    );
  });

  it('strips sensitive headers/credentials cross-origin when baseUrl is empty, blocks /\\evil, re-checks after onRequest, and avoids unhandled rejection on pre-aborted body read', async () => {
    const prevLoc = globalThis.location;
    globalThis.location = /** @type {any} */ ({ origin: 'https://app.example.test', href: 'https://app.example.test/dashboard' });
    try {
      const seen = [];
      const client = createHttpClient({
        baseUrl: '',
        headers: {
          Authorization: 'Bearer top-secret',
          'X-API-Key': 'api-key',
          Cookie: 'sid=1',
          'X-Safe': 'ok',
        },
        credentials: 'include',
        fetch: async (url, init) => {
          seen.push({ url, headers: init.headers, credentials: init.credentials });
          return makeResponse({ ok: true });
        },
      });

      // Same-origin relative path retains credentials & Authorization
      await client.get('/api/me');
      assert.equal(seen[0].headers['Authorization'], 'Bearer top-secret');
      assert.equal(seen[0].credentials, 'include');

      // Absolute cross-origin, protocol-relative //, and backslash /\ all strip credentials & sensitive headers
      for (const badUrl of ['https://evil.example/a', '//evil.example/b', '/\\evil.example/c']) {
        await client.get(badUrl);
        const last = seen[seen.length - 1];
        assert.equal('Authorization' in last.headers, false, `${badUrl} must strip Authorization`);
        assert.equal('X-API-Key' in last.headers, false, `${badUrl} must strip X-API-Key`);
        assert.equal('Cookie' in last.headers, false, `${badUrl} must strip Cookie`);
        assert.equal(last.credentials, undefined, `${badUrl} must strip credentials`);
        assert.equal(last.headers['X-Safe'], 'ok');
      }

      // onRequest interceptor rewriting relative URL to cross-origin still triggers stripping
      const mutClient = createHttpClient({
        baseUrl: '',
        headers: { Authorization: 'Bearer secret' },
        credentials: 'include',
        onRequest(cfg) {
          cfg.url = 'https://redirected.evil.example/hook';
          return cfg;
        },
        fetch: async (url, init) => {
          seen.push({ url, headers: init.headers, credentials: init.credentials });
          return makeResponse({ ok: true });
        },
      });
      await mutClient.get('/api/local');
      const mutLast = seen[seen.length - 1];
      assert.equal('Authorization' in mutLast.headers, false);
      assert.equal(mutLast.credentials, undefined);

      // Pre-aborted AbortSignal during body parse must not emit an unhandledRejection
      let unhandled = 0;
      const onUnhandled = () => {
        unhandled++;
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const ac = new AbortController();
        const abortClient = createHttpClient({
          baseUrl: 'https://app.example.test',
          fetch: async () => {
            ac.abort(new Error('abort-before-body'));
            return {
              ok: true,
              status: 200,
              statusText: 'OK',
              url: 'https://app.example.test/x',
              headers: new Headers({ 'content-type': 'application/json' }),
              text: () => Promise.reject(new Error('stream aborted')),
            };
          },
        });
        await assert.rejects(() => abortClient.get('/x', { signal: ac.signal }), (e) => e instanceof HttpError && e.status === 0);
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(unhandled, 0);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    } finally {
      if (prevLoc === undefined) delete globalThis.location;
      else globalThis.location = prevLoc;
    }
  });
});
