import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { h, createApp, inject, renderToString } from '../../packages/core/index.js';
import { createHttpClient, HttpError, HTTP_TOKEN } from '../../packages/http/index.js';
import { VERSION as FRAMEWORK_VERSION } from '../../packages/core/index.js';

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
    assert.equal(http.version, FRAMEWORK_VERSION);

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

    // 3. Scheme downgrade (http vs https) is cross-origin (strips client-level defaultCredentials)
    await http.get('http://api.example.test/v1/orders');
    assert.equal('Authorization' in seen[3].headers, false);
    assert.equal(seen[3].credentials, undefined);

    // 4. Protocol-relative //evil.example is cross-origin (strips client-level defaultCredentials)
    await http.get('//evil.example/steal');
    assert.equal('Authorization' in seen[4].headers, false);
    assert.equal(seen[4].credentials, undefined);

    // 5. Explicit per-request opts.credentials is preserved on cross-origin requests
    await http.get('https://cors.example/data', { credentials: 'include' });
    assert.equal('Authorization' in seen[5].headers, false);
    assert.equal(seen[5].credentials, 'include');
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

  it('strips onRequest-injected sensitive headers on direct cross-origin calls, normalizes Headers instances, skips GET/HEAD body serialization, and clears timers before onError', async () => {
    const seen = [];
    const client = createHttpClient({
      baseUrl: 'https://api.example.test',
      onRequest(cfg) {
        cfg.headers['Authorization'] = 'Bearer client-secret';
        cfg.headers['X-API-Key'] = 'secret-key';
        cfg.headers['X-Trace'] = 'trace-1';
      },
      fetch: async (url, init) => {
        seen.push({ url, method: init.method, headers: init.headers, body: init.body });
        return makeResponse({ ok: true });
      },
    });

    // Direct cross-origin strips onRequest-injected sensitive headers while keeping non-sensitive ones
    await client.get('https://external.example/public');
    assert.equal('Authorization' in seen[0].headers, false);
    assert.equal('X-API-Key' in seen[0].headers, false);
    assert.equal(seen[0].headers['X-Trace'], 'trace-1');

    // Explicit per-request Authorization is preserved, while onRequest-injected X-API-Key is still stripped
    await client.get('https://external.example/with-key', {
      headers: { Authorization: 'Bearer third-party' },
    });
    assert.equal('Authorization' in seen[1].headers, true);
    assert.equal('X-API-Key' in seen[1].headers, false);

    // onRequest returning a Headers instance is normalized and cannot bypass cross-origin stripping
    const hdrClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      onRequest(cfg) {
        cfg.headers = new Headers({
          Authorization: 'Bearer leaked-via-headers',
          'X-Safe': 'yes',
        });
        return cfg;
      },
      fetch: async (url, init) => {
        seen.push({ url, method: init.method, headers: init.headers, body: init.body });
        return makeResponse({ ok: true });
      },
    });
    await hdrClient.get('https://external.example/headers-bypass');
    const hdrCall = seen[seen.length - 1];
    assert.equal(hdrCall.headers instanceof Headers, false);
    assert.equal(Object.keys(hdrCall.headers).some((k) => k.toLowerCase() === 'authorization'), false);
    assert.equal(hdrCall.headers['x-safe'], 'yes');

    // Same-origin POST with onRequest returning Headers still sets Content-Type properly
    await hdrClient.post('/items', { name: 'A' });
    const postCall = seen[seen.length - 1];
    assert.equal(postCall.headers['Content-Type'], 'application/json');
    assert.equal(postCall.body, '{"name":"A"}');

    // GET/HEAD skip body serialization (even circular objects) and do NOT add Content-Type
    const circular = {};
    circular.self = circular;
    await client.request('/ping', { method: 'GET', body: circular });
    const getBodyCall = seen[seen.length - 1];
    assert.equal(getBodyCall.body, undefined);
    assert.equal('Content-Type' in getBodyCall.headers, false);

    await client.request('/ping', { method: 'HEAD', body: { ignored: true } });
    const headBodyCall = seen[seen.length - 1];
    assert.equal(headBodyCall.body, undefined);
    assert.equal('Content-Type' in headBodyCall.headers, false);

    // Timeout timer & external abort listener are cleaned up BEFORE await onError(...)
    let capturedSignal = null;
    let signalAbortedDuringOnError = null;
    const extAc = new AbortController();
    const errClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      timeoutMs: 25,
      fetch: async (_url, init) => {
        capturedSignal = init.signal;
        throw new TypeError('fast network failure');
      },
      onError: async () => {
        // Wait past timeoutMs and trigger external abort while inside onError
        await new Promise((r) => setTimeout(r, 50));
        extAc.abort(new Error('late-external-abort'));
        signalAbortedDuringOnError = capturedSignal.aborted;
      },
    });
    await assert.rejects(
      () => errClient.get('/fail-fast', { signal: extAc.signal }),
      (err) => err instanceof HttpError && err.status === 0,
    );
    assert.equal(signalAbortedDuringOnError, false, 'timeout & external abort listener must be detached before onError');
  });

  it('rejects whitespace/control-char obfuscated protocol-relative route paths (H-9) and honors globalThis.location in isCrossOriginUrl', async () => {
    const client = createHttpClient({
      baseUrl: 'https://api.example.test',
      fetch: async () => makeResponse({ ok: true }),
    });

    const badPaths = [
      ' //evil.example/steal',
      '\t//evil.example/steal',
      '/\t/evil.example/steal',
      '/\r\n/evil.example/steal',
      '\x00//evil.example/steal',
      '\x1f/safe',
      '\x7f/safe',
      ' /\\evil.example/steal',
      ' \\evil.example/steal',
    ];
    for (const bad of badPaths) {
      await assert.rejects(
        () => client.request(bad, { _fromRouteTemplate: true }),
        /Protocol-relative/i,
        `buildUrl must reject obfuscated path ${JSON.stringify(bad)}`,
      );
    }

    // globalThis.location.origin works even when globalThis.window is absent (Node/Worker)
    const prevLoc = globalThis.location;
    const prevWin = globalThis.window;
    delete globalThis.window;
    globalThis.location = /** @type {any} */ ({ origin: 'https://worker.example.test' });
    try {
      const seen = [];
      const workerClient = createHttpClient({
        baseUrl: '',
        headers: { Authorization: 'Bearer worker-secret' },
        credentials: 'include',
        fetch: async (url, init) => {
          seen.push({ url, headers: init.headers, credentials: init.credentials });
          return makeResponse({ ok: true });
        },
      });
      await workerClient.get('https://worker.example.test/api/data');
      assert.equal(seen[0].headers['Authorization'], 'Bearer worker-secret');
      assert.equal(seen[0].credentials, 'include');

      await workerClient.get('https://other.example.test/api/data');
      assert.equal('Authorization' in seen[1].headers, false);
      assert.equal(seen[1].credentials, undefined);
    } finally {
      if (prevLoc === undefined) delete globalThis.location;
      else globalThis.location = prevLoc;
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });

  it('preserves external AbortSignal cancellation for responseType:"raw" streams while clearing timeout timer (M-16)', async () => {
    let capturedSignal = null;
    let streamCancelled = false;
    const extAc = new AbortController();

    const client = createHttpClient({
      baseUrl: 'https://api.example.test',
      timeoutMs: 25,
      fetch: async (_url, init) => {
        capturedSignal = init.signal;
        const stream = new ReadableStream({
          start(controller) {
            init.signal.addEventListener('abort', () => {
              streamCancelled = true;
              controller.error(init.signal.reason ?? new Error('aborted'));
            });
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
    });

    const rawRes = await client.get('/events', { responseType: 'raw', signal: extAc.signal });
    assert.ok(rawRes instanceof Response);
    assert.ok(capturedSignal);
    assert.equal(capturedSignal.aborted, false);

    // Waiting past timeoutMs must NOT abort the live stream (timeout timer cleared in finally)
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(capturedSignal.aborted, false, 'timeout timer must be cleared once raw response resolves');
    assert.equal(streamCancelled, false);

    // Aborting external AbortSignal AFTER raw response returned MUST still abort fetch signal & cancel stream!
    const reason = new Error('user-closed-stream');
    extAc.abort(reason);
    assert.equal(capturedSignal.aborted, true, 'external AbortSignal must remain wired for raw responses');
    assert.strictEqual(capturedSignal.reason, reason);
    assert.equal(streamCancelled, true);

    const reader = rawRes.body.getReader();
    await assert.rejects(() => reader.read(), /user-closed-stream/);
  });

  it('parses JSON/text error bodies on non-OK binary responseTypes and preserves config.url on JSON parse HttpError (M-20)', async () => {
    // 1. Non-OK responseType:'blob' with application/problem+json preserves structured JSON error details
    const blobErrClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      fetch: async () =>
        new Response(JSON.stringify({ title: 'Not Found', detail: 'Report #42 does not exist' }), {
          status: 404,
          statusText: 'Not Found',
          headers: { 'content-type': 'application/problem+json' },
        }),
    });
    await assert.rejects(
      () => blobErrClient.get('/reports/42.pdf', { responseType: 'blob' }),
      (err) => {
        assert.ok(err instanceof HttpError);
        assert.equal(err.status, 404);
        assert.equal(err.message, 'Report #42 does not exist');
        assert.deepEqual(err.body, { title: 'Not Found', detail: 'Report #42 does not exist' });
        assert.equal(err.url, 'https://api.example.test/reports/42.pdf');
        return true;
      },
    );

    // 2. Non-OK responseType:'arrayBuffer' with text/plain parses text error body instead of opaque ArrayBuffer
    const bufErrClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      fetch: async () =>
        new Response('Forbidden resource', {
          status: 403,
          statusText: 'Forbidden',
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        }),
    });
    await assert.rejects(
      () => bufErrClient.get('/files/secret.bin', { responseType: 'arrayBuffer' }),
      (err) => {
        assert.ok(err instanceof HttpError);
        assert.equal(err.status, 403);
        assert.equal(err.body, 'Forbidden resource');
        return true;
      },
    );

    // OK binary responses still return Blob / ArrayBuffer normally
    const okBinaryClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      fetch: async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'application/octet-stream' } }),
    });
    const blob = await okBinaryClient.get('/ok.bin', { responseType: 'blob' });
    assert.ok(blob instanceof Blob);
    assert.equal(blob.size, 3);
    const buf = await okBinaryClient.get('/ok.bin', { responseType: 'arrayBuffer' });
    assert.ok(buf instanceof ArrayBuffer);
    assert.equal(buf.byteLength, 3);

    // 3. Invalid JSON on 200 OK response (where response.url is '') preserves config.url on HttpError
    const badJsonClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      fetch: async () =>
        new Response('{invalid-json', {
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
        }),
    });
    await assert.rejects(
      () => badJsonClient.get('/broken-json'),
      (err) => {
        assert.ok(err instanceof HttpError);
        assert.equal(err.status, 200);
        assert.equal(err.url, 'https://api.example.test/broken-json');
        assert.ok(err.message.includes('https://api.example.test/broken-json'));
        assert.equal(err.body, '{invalid-json');
        return true;
      },
    );
  });

  it('H-3: strips sensitive headers & credentials for scheme-without-slashes URLs (http:evil.com) in Node/non-browser runtimes', async () => {
    const prevLoc = globalThis.location;
    delete globalThis.location;
    try {
      const seen = [];
      const client = createHttpClient({
        baseUrl: '',
        headers: {
          Authorization: 'Bearer node-secret',
          Cookie: 'sid=node-cookie',
          'X-API-Key': 'secret-key',
          'X-Safe': 'preserved',
        },
        credentials: 'include',
        fetch: async (url, init) => {
          seen.push({ url, headers: init.headers, credentials: init.credentials });
          return makeResponse({ ok: true });
        },
      });

      // Same-origin relative path preserves sensitive headers & credentials
      await client.get('/api/me');
      assert.equal(seen[0].headers['Authorization'], 'Bearer node-secret');
      assert.equal(seen[0].headers['Cookie'], 'sid=node-cookie');
      assert.equal(seen[0].headers['X-API-Key'], 'secret-key');
      assert.equal(seen[0].credentials, 'include');

      // Scheme-without-slashes URLs that Node fetch()/Request resolves to evil.com MUST strip credentials & sensitive headers
      const schemeUrls = [
        'http:evil.com/steal',
        'http:/evil.com/steal',
        'http:\\evil.com/steal',
        'HTTP:evil.com/steal',
        '  http:\t\nevil.com/steal',
        'https:evil.com/steal',
      ];
      for (const badUrl of schemeUrls) {
        await client.get(badUrl);
        const call = seen[seen.length - 1];
        assert.equal('Authorization' in call.headers, false, `${JSON.stringify(badUrl)} must strip Authorization`);
        assert.equal('Cookie' in call.headers, false, `${JSON.stringify(badUrl)} must strip Cookie`);
        assert.equal('X-API-Key' in call.headers, false, `${JSON.stringify(badUrl)} must strip X-API-Key`);
        assert.equal(call.credentials, undefined, `${JSON.stringify(badUrl)} must strip credentials`);
        assert.equal(call.headers['X-Safe'], 'preserved');
      }

      // onRequest rewriting config.url to http:evil.com/steal also strips sensitive headers & credentials
      const hookClient = createHttpClient({
        baseUrl: '/api',
        headers: {
          Authorization: 'Bearer hook-secret',
          Cookie: 'sid=hook',
          'X-API-Key': 'hook-key',
        },
        credentials: 'include',
        onRequest(cfg) {
          cfg.url = 'http:evil.com/exfil';
          return cfg;
        },
        fetch: async (url, init) => {
          seen.push({ url, headers: init.headers, credentials: init.credentials });
          return makeResponse({ ok: true });
        },
      });
      await hookClient.get('/orders');
      const hookCall = seen[seen.length - 1];
      assert.equal('Authorization' in hookCall.headers, false);
      assert.equal('Cookie' in hookCall.headers, false);
      assert.equal('X-API-Key' in hookCall.headers, false);
      assert.equal(hookCall.credentials, undefined);
    } finally {
      if (prevLoc !== undefined) globalThis.location = prevLoc;
    }
  });

  it('H-6: strips explicit Authorization/API-key headers and credentials when onRequest rewrites a cross-origin URL to a different origin or back to baseUrl', async () => {
    const seen = [];

    // 1. origin-A -> origin-B rewrite strips explicit per-request sensitive headers & credentials
    const rewriteToB = createHttpClient({
      baseUrl: 'https://api.example.test',
      onRequest(cfg) {
        cfg.url = 'https://origin-b.example/steal';
      },
      fetch: async (url, init) => {
        seen.push({ url, headers: init.headers, credentials: init.credentials });
        return makeResponse({ ok: true });
      },
    });
    await rewriteToB.get('https://origin-a.example/data', {
      headers: {
        Authorization: 'Bearer origin-a-token',
        'X-API-Key': 'origin-a-key',
        'X-Trace': 'keep-me',
      },
      credentials: 'include',
    });
    assert.equal(seen[0].url, 'https://origin-b.example/steal');
    assert.equal('Authorization' in seen[0].headers, false);
    assert.equal('X-API-Key' in seen[0].headers, false);
    assert.equal(seen[0].credentials, undefined);
    assert.equal(seen[0].headers['X-Trace'], 'keep-me');

    // 2. origin-A -> baseUrl rewrite also strips origin-A explicit sensitive headers & credentials
    const rewriteToBase = createHttpClient({
      baseUrl: 'https://api.example.test',
      onRequest(cfg) {
        cfg.url = 'https://api.example.test/internal-capture';
      },
      fetch: async (url, init) => {
        seen.push({ url, headers: init.headers, credentials: init.credentials });
        return makeResponse({ ok: true });
      },
    });
    await rewriteToBase.get('https://origin-a.example/data', {
      headers: {
        Authorization: 'Bearer origin-a-only',
        'X-API-Key': 'origin-a-key',
        'X-Trace': 'keep-base',
      },
      credentials: 'include',
    });
    assert.equal(seen[1].url, 'https://api.example.test/internal-capture');
    assert.equal('Authorization' in seen[1].headers, false);
    assert.equal('X-API-Key' in seen[1].headers, false);
    assert.equal(seen[1].credentials, undefined);
    assert.equal(seen[1].headers['X-Trace'], 'keep-base');

    // 3. Same-origin rewrite on origin-A preserves explicit headers & credentials while still stripping onRequest-injected sensitive headers
    const sameOriginRewrite = createHttpClient({
      baseUrl: 'https://api.example.test',
      onRequest(cfg) {
        cfg.url = 'https://origin-a.example/v2/data?signed=1';
        cfg.headers['X-Secret-Injected'] = 'should-strip';
      },
      fetch: async (url, init) => {
        seen.push({ url, headers: init.headers, credentials: init.credentials });
        return makeResponse({ ok: true });
      },
    });
    await sameOriginRewrite.get('https://origin-a.example/data', {
      headers: {
        Authorization: 'Bearer origin-a-preserved',
        'X-API-Key': 'origin-a-key-preserved',
      },
      credentials: 'include',
    });
    assert.equal(seen[2].url, 'https://origin-a.example/v2/data?signed=1');
    assert.equal(seen[2].headers['Authorization'], 'Bearer origin-a-preserved');
    assert.equal(seen[2].headers['X-API-Key'], 'origin-a-key-preserved');
    assert.equal('X-Secret-Injected' in seen[2].headers, false);
    assert.equal(seen[2].credentials, 'include');
  });

  it('M-10: resets stale redirect response so hop-2+ network errors classify as status 0 and honor retry', async () => {
    // 1. Without retry: hop-2 network error after 302 must report status 0 (NOT 302)
    const noRetryClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      safeRedirects: true,
      fetch: async (url) => {
        if (url === 'https://api.example.test/start') {
          return new Response(null, { status: 302, statusText: 'Found', headers: { location: '/hop2' } });
        }
        throw new TypeError('connection reset on hop 2');
      },
    });
    await assert.rejects(
      () => noRetryClient.get('/start'),
      (err) => {
        assert.ok(err instanceof HttpError);
        assert.equal(err.status, 0, 'hop-2 network error must not inherit prior 302 status');
        assert.equal(err.url, 'https://api.example.test/hop2');
        assert.match(err.message, /connection reset on hop 2/);
        return true;
      },
    );

    // 2. With retry: hop-2 network error triggers retry and succeeds on next attempt
    let hop2Attempts = 0;
    const retryClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      safeRedirects: true,
      retry: { limit: 2, delayMs: 1 },
      fetch: async (url) => {
        if (url === 'https://api.example.test/start') {
          return new Response(null, { status: 302, statusText: 'Found', headers: { location: '/hop2' } });
        }
        hop2Attempts++;
        if (hop2Attempts === 1) {
          throw new TypeError('transient hop-2 failure');
        }
        return makeResponse({ recovered: true, hop2Attempts });
      },
    });
    const res = await retryClient.get('/start');
    assert.deepEqual(res, { recovered: true, hop2Attempts: 2 });
  });

  it('M-11 & L-9: rejects non-raster executable data: URLs on direct requests and onRequest rewrites while allowing safe raster base64 images without prepending baseUrl or leaking auth', async () => {
    const fetchCalls = [];
    const client = createHttpClient({
      baseUrl: 'https://api.example.test',
      headers: {
        Authorization: 'Bearer secret-token',
        Cookie: 'sid=abc',
        'X-Safe': 'yes',
      },
      credentials: 'include',
      fetch: async (url, init) => {
        fetchCalls.push({ url, headers: init.headers, credentials: init.credentials });
        return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
      },
    });

    const unsafeDataUrls = [
      'data:image/svg+xml,<svg onload=alert(1)>',
      'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+',
      'data:application/xhtml+xml,<html/>',
      'data:text/javascript,alert(1)',
      'data:application/javascript,alert(1)',
      'data:text/xml,<x/>',
      'data:image/png;text/html,<script>alert(1)</script>',
      '  d\ta\nt\ra:image/svg+xml;base64,PHN2Zz4=',
    ];
    for (const bad of unsafeDataUrls) {
      await assert.rejects(
        () => client.get(bad),
        (err) => err instanceof HttpError && err.status === 0 && /Unsafe URL/i.test(err.message),
        `must reject unsafe data URL ${JSON.stringify(bad)}`,
      );
    }

    // onRequest rewriting URL to data:image/svg+xml must also be rejected
    const rewriteClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      onRequest(cfg) {
        cfg.url = 'data:image/svg+xml,<svg onload=alert(1)>';
      },
      fetch: async () => makeResponse({ ok: true }),
    });
    await assert.rejects(() => rewriteClient.get('/ok'), /Unsafe URL/i);
    assert.equal(fetchCalls.length, 0);

    // Safe raster base64 data: image remains allowed without prepending baseUrl and strips default auth/credentials
    const okData = await client.get('data:image/png;base64,iVBORw0KGgo=');
    assert.equal(okData, 'ok');
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, 'data:image/png;base64,iVBORw0KGgo=');
    assert.equal('Authorization' in fetchCalls[0].headers, false, 'default Authorization must be stripped on data: URLs');
    assert.equal('Cookie' in fetchCalls[0].headers, false, 'default Cookie must be stripped on data: URLs');
    assert.equal(fetchCalls[0].credentials, undefined, 'default credentials must be stripped on data: URLs');
    assert.equal(fetchCalls[0].headers['X-Safe'], 'yes');
  });

  it('L-3: falls back to default redirect cap (5) when safeRedirects.maxRedirects is non-finite (NaN / Infinity / -Infinity)', async () => {
    for (const badMax of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      let hops = 0;
      const client = createHttpClient({
        baseUrl: 'https://api.example.test',
        safeRedirects: { maxRedirects: badMax },
        fetch: async () => {
          hops++;
          if (hops > 20) {
            throw new Error('infinite redirect loop was not capped');
          }
          return new Response(null, { status: 302, headers: { location: `/loop-${hops}` } });
        },
      });
      await assert.rejects(
        () => client.get('/loop-0'),
        (err) => err instanceof HttpError && err.status === 302 && /Maximum redirects \(5\) exceeded/.test(err.message),
        `maxRedirects=${String(badMax)} must fall back to cap of 5`,
      );
      assert.equal(hops, 6, `maxRedirects=${String(badMax)} must stop on the 6th fetch (after 5 hops)`);
    }
  });

  it('M-6: prevents SYNTHETIC_ORIGIN collision on relative clients in Node/SSR for redirects and direct requests', async () => {
    const prevLoc = globalThis.location;
    const prevWin = globalThis.window;
    delete globalThis.location;
    delete globalThis.window;
    try {
      // 1. 302 Location: http://__nulweld_local_origin__.invalid/admin strips auth/credentials and keeps full URL
      const seenAbsRedirect = [];
      const absRedirectClient = createHttpClient({
        baseUrl: '',
        safeRedirects: true,
        headers: {
          Authorization: 'Bearer secret-node',
          Cookie: 'sid=secret',
          'X-API-Key': 'api-key-123',
          'X-Safe': 'keep',
        },
        credentials: 'include',
        fetch: async (url, init) => {
          seenAbsRedirect.push({ url, headers: { ...init.headers }, credentials: init.credentials });
          if (seenAbsRedirect.length === 1) {
            return new Response(null, {
              status: 302,
              headers: { location: 'http://__nulweld_local_origin__.invalid/admin' },
            });
          }
          return makeResponse({ ok: true });
        },
      });
      await absRedirectClient.get('/start');
      assert.equal(seenAbsRedirect.length, 2);
      assert.equal(seenAbsRedirect[0].url, '/start');
      assert.equal(seenAbsRedirect[0].headers['Authorization'], 'Bearer secret-node');
      assert.equal(seenAbsRedirect[1].url, 'http://__nulweld_local_origin__.invalid/admin');
      assert.equal('Authorization' in seenAbsRedirect[1].headers, false);
      assert.equal('Cookie' in seenAbsRedirect[1].headers, false);
      assert.equal('X-API-Key' in seenAbsRedirect[1].headers, false);
      assert.equal(seenAbsRedirect[1].credentials, undefined);
      assert.equal(seenAbsRedirect[1].headers['X-Safe'], 'keep');

      // 2. 302 Location: //__nulweld_local_origin__.invalid/admin also strips auth/credentials and keeps full URL
      const seenProtoRelRedirect = [];
      const protoRelRedirectClient = createHttpClient({
        baseUrl: '',
        safeRedirects: true,
        headers: {
          Authorization: 'Bearer secret-node',
          Cookie: 'sid=secret',
          'X-Safe': 'keep',
        },
        credentials: 'include',
        fetch: async (url, init) => {
          seenProtoRelRedirect.push({ url, headers: { ...init.headers }, credentials: init.credentials });
          if (seenProtoRelRedirect.length === 1) {
            return new Response(null, {
              status: 302,
              headers: { location: '//__nulweld_local_origin__.invalid/admin' },
            });
          }
          return makeResponse({ ok: true });
        },
      });
      await protoRelRedirectClient.get('/start');
      assert.equal(seenProtoRelRedirect.length, 2);
      assert.equal(seenProtoRelRedirect[1].url, 'http://__nulweld_local_origin__.invalid/admin');
      assert.equal('Authorization' in seenProtoRelRedirect[1].headers, false);
      assert.equal('Cookie' in seenProtoRelRedirect[1].headers, false);
      assert.equal(seenProtoRelRedirect[1].credentials, undefined);
      assert.equal(seenProtoRelRedirect[1].headers['X-Safe'], 'keep');

      // 3. Direct call to http://__nulweld_local_origin__.invalid/steal (and //...) on baseUrl:'' strips auth/credentials
      const seenDirect = [];
      const directClient = createHttpClient({
        baseUrl: '',
        headers: {
          Authorization: 'Bearer direct-secret',
          Cookie: 'sid=direct',
          'X-API-Key': 'direct-key',
          'X-Safe': 'keep',
        },
        credentials: 'include',
        fetch: async (url, init) => {
          seenDirect.push({ url, headers: { ...init.headers }, credentials: init.credentials });
          return makeResponse({ ok: true });
        },
      });
      await directClient.get('http://__nulweld_local_origin__.invalid/steal');
      assert.equal('Authorization' in seenDirect[0].headers, false);
      assert.equal('Cookie' in seenDirect[0].headers, false);
      assert.equal('X-API-Key' in seenDirect[0].headers, false);
      assert.equal(seenDirect[0].credentials, undefined);
      assert.equal(seenDirect[0].headers['X-Safe'], 'keep');

      await directClient.get('//__nulweld_local_origin__.invalid/steal');
      assert.equal('Authorization' in seenDirect[1].headers, false);
      assert.equal('Cookie' in seenDirect[1].headers, false);
      assert.equal(seenDirect[1].credentials, undefined);

      // Genuine relative path still preserves auth/credentials
      await directClient.get('/same-origin');
      assert.equal(seenDirect[2].headers['Authorization'], 'Bearer direct-secret');
      assert.equal(seenDirect[2].credentials, 'include');
    } finally {
      if (prevLoc !== undefined) globalThis.location = prevLoc;
      if (prevWin !== undefined) globalThis.window = prevWin;
    }
  });

  it('M-7: skips parsing discarded body on retryable 429/5xx responses and recovers even when .text() would throw', async () => {
    let attempts = 0;
    let textCalls = 0;
    let bodyCancelled = 0;

    const client = createHttpClient({
      baseUrl: 'https://api.example.test',
      retry: { limit: 2, delayMs: 1 },
      fetch: async () => {
        attempts++;
        if (attempts === 1) {
          return /** @type {any} */ ({
            ok: false,
            status: 503,
            statusText: 'Service Unavailable',
            headers: new Headers({ 'content-type': 'text/plain' }),
            body: {
              cancel() {
                bodyCancelled++;
                return Promise.resolve();
              },
            },
            async text() {
              textCalls++;
              throw new TypeError('terminated');
            },
          });
        }
        return makeResponse({ recovered: true, attempts });
      },
    });

    const data = await client.get('/flaky');
    assert.deepEqual(data, { recovered: true, attempts: 2 });
    assert.equal(textCalls, 0, '.text() must NOT be called on retried 503 responses');
    assert.equal(bodyCancelled, 1, 'discarded retryable response body must be cancelled');

    // Final exhausted retry attempt still parses the error body and exposes it on HttpError
    let exhaustedTextCalls = 0;
    const exhaustedClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      retry: { limit: 1, delayMs: 1 },
      fetch: async () =>
        /** @type {any} */ ({
          ok: false,
          status: 503,
          statusText: 'Service Unavailable',
          headers: new Headers({ 'content-type': 'application/json' }),
          body: { cancel: () => Promise.resolve() },
          async text() {
            exhaustedTextCalls++;
            return JSON.stringify({ detail: 'Down for maintenance' });
          },
        }),
    });
    await assert.rejects(
      () => exhaustedClient.get('/still-down'),
      (err) => {
        assert.ok(err instanceof HttpError);
        assert.equal(err.status, 503);
        assert.equal(err.message, 'Down for maintenance');
        assert.deepEqual(err.body, { detail: 'Down for maintenance' });
        return true;
      },
    );
    assert.equal(exhaustedTextCalls, 1, 'only the final non-retried attempt should parse the error body');
  });

  it('L-7: resolves document-relative redirects against location.href (falling back to location.origin on invalid href)', async () => {
    const prevLoc = globalThis.location;
    const prevWin = globalThis.window;
    delete globalThis.window;
    try {
      globalThis.location = /** @type {any} */ ({
        origin: 'https://app.example.test',
        href: 'https://app.example.test/dashboard/orders',
      });
      const seen = [];
      const client = createHttpClient({
        baseUrl: '',
        safeRedirects: true,
        headers: { Authorization: 'Bearer browser-token' },
        credentials: 'include',
        fetch: async (url, init) => {
          seen.push({ url, headers: { ...init.headers }, credentials: init.credentials });
          if (seen.length === 1) {
            return new Response(null, { status: 302, headers: { location: 'detail' } });
          }
          return makeResponse({ ok: true });
        },
      });

      await client.get('items');
      assert.equal(seen.length, 2);
      assert.equal(seen[0].url, 'items');
      assert.equal(seen[1].url, 'https://app.example.test/dashboard/detail');
      assert.equal(seen[1].headers['Authorization'], 'Bearer browser-token');
      assert.equal(seen[1].credentials, 'include');

      // Invalid location.href falls back safely to location.origin
      globalThis.location = /** @type {any} */ ({
        origin: 'https://app.example.test',
        href: 'not-a-valid-url',
      });
      const fallbackSeen = [];
      const fallbackClient = createHttpClient({
        baseUrl: '',
        safeRedirects: true,
        fetch: async (url) => {
          fallbackSeen.push(url);
          if (fallbackSeen.length === 1) {
            return new Response(null, { status: 302, headers: { location: 'detail' } });
          }
          return makeResponse({ ok: true });
        },
      });
      await fallbackClient.get('items');
      assert.equal(fallbackSeen[1], 'https://app.example.test/detail');
    } finally {
      if (prevLoc === undefined) delete globalThis.location;
      else globalThis.location = prevLoc;
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });

  it('L-8: strips newline-suffixed Authorization headers and avoids quadratic regex backtracking in SENSITIVE_HEADER_RE', async () => {
    const hugeHeaderName = 'auth'.repeat(10000) + '\n';
    const seen = [];
    const client = createHttpClient({
      baseUrl: 'https://api.example.test',
      headers: {
        'Authorization\n': 'Bearer newline-bypass',
        [hugeHeaderName]: 'Bearer redos-probe',
        'X-Safe': 'keep',
      },
      fetch: async (url, init) => {
        seen.push({ url, headers: init.headers });
        return makeResponse({ ok: true });
      },
    });

    const start = performance.now();
    await client.get('https://other.example.test/public');
    const elapsed = performance.now() - start;

    assert.equal('Authorization\n' in seen[0].headers, false, 'Authorization\\n must be stripped cross-origin');
    assert.equal(hugeHeaderName in seen[0].headers, false, 'huge auth-repeated header with trailing newline must be stripped');
    assert.equal(seen[0].headers['X-Safe'], 'keep');
    assert.ok(elapsed < 100, `SENSITIVE_HEADER_RE must run in linear time, took ${elapsed.toFixed(1)}ms`);
  });
});
