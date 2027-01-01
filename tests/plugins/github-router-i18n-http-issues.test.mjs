import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';

import { h, createApp, renderToString } from '../../packages/core/index.js';
import { createRouter, Link } from '../../packages/router/index.js';
import { createI18n } from '../../packages/i18n/index.js';
import { createHttpClient, createTypedClient, HttpError } from '../../packages/http/index.js';

describe('@nulweld/router — upstream remix-run/react-router GitHub issue regressions', () => {
  it('remix-run/react-router#14619, #11179 & #15648: decodes params containing literal % alongside valid %20/UTF-8 without URIError crashes', () => {
    const router = createRouter({
      mode: 'memory',
      routes: [
        { path: '/items/:id', component: () => h('div') },
        { path: '/customers/:id', component: () => h('div') },
        { path: '/files/*path', component: () => h('div') },
      ],
    });

    // remix-run/react-router#14619: literal `%` mixed with `%20` spaces
    const m1 = router.resolve('/items/2%%200%20g%20-%202');
    assert.equal(m1.status, 200);
    assert.equal(m1.params.id, '2% 0 g - 2');

    // Literal `%` + valid UTF-8 percent encoding
    const m2 = router.resolve('/items/100%%20caf%C3%A9');
    assert.equal(m2.params.id, '100% café');

    // remix-run/react-router#11179: properly encoded `%2F%25` decodes cleanly to `/%`
    const m3 = router.resolve('/customers/customer-%2F%25');
    assert.equal(m3.params.id, 'customer-/%');

    // remix-run/react-router#15648: malformed UTF-8 / incomplete percent sequences never throw URIError
    const m4 = router.resolve('/items/%E0%A4%A');
    assert.equal(m4.status, 200);
    assert.equal(m4.params.id, '%E0%A4%A');

    // Wildcard splat with malformed `%` + valid `%20`
    const m5 = router.resolve('/files/docs/50%%20off/%E0%A4%A');
    assert.equal(m5.params.path, 'docs/50% off/%E0%A4%A');
  });

  it('remix-run/react-router#15929 (CVE-2026-139997): blocks javascript:/vbscript:/data: URLs, leading whitespace full URLs, and fixes back() redirect loop', async () => {
    const router = createRouter({
      mode: 'history',
      routes: [
        { path: '/', component: () => h('div', null, 'Home') },
        { path: '/admin', component: () => h('div', null, 'Admin') },
        { path: '/orders', component: () => h('div', null, 'Orders') },
      ],
    });

    // Leading whitespace before full URL strips origin safely
    assert.equal(router.resolve('  https://evil.com/admin').path, '/admin');
    assert.equal(router.resolve('   /orders').path, '/orders');

    // Dangerous executable schemes neutralize safely to '/'
    for (const bad of [
      'javascript:alert(1)',
      '  JaVa\tScRiPt:alert(1)',
      'vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
    ]) {
      const m = router.resolve(bad);
      assert.equal(m.path, '/', `${JSON.stringify(bad)} must normalize safely to '/'`);
      assert.equal(m.href, '/');
    }

    // <Link to="javascript:alert(1)"> renders safe href="/"
    const app = createApp(() => h(Link, { to: 'javascript:alert(1)' }, 'Bad')).use(router);
    const linkHtml = renderToString(app);
    assert.ok(linkHtml.includes('href="/"'));
    assert.ok(!linkHtml.toLowerCase().includes('javascript:'));

    // memory-mode back() hitting a redirecting beforeEnter must update memoryIndex (no infinite back trap)
    let shouldRedirectA = false;
    const memRouter = createRouter({
      mode: 'memory',
      initialPath: '/a',
      routes: [
        {
          path: '/a',
          component: () => h('div', null, 'A'),
          beforeEnter: () => (shouldRedirectA ? '/login' : true),
        },
        { path: '/b', component: () => h('div', null, 'B') },
        { path: '/login', component: () => h('div', null, 'Login') },
      ],
    });
    await memRouter.push('/b');
    assert.equal(memRouter.current.value.path, '/b');

    shouldRedirectA = true;
    await memRouter.back();
    assert.equal(memRouter.current.value.path, '/login', 'back() to redirected route should land on /login');

    // Now at index 0: another back() must be a no-op (not loop back to /a -> /login)
    let redirectCalls = 0;
    const asyncMemRouter = createRouter({
      mode: 'memory',
      initialPath: '/a',
      routes: [
        {
          path: '/a',
          component: () => h('div', null, 'A'),
          beforeEnter: async () => {
            if (shouldRedirectA) {
              redirectCalls++;
              return '/login';
            }
            return true;
          },
        },
        { path: '/b', component: () => h('div', null, 'B') },
        { path: '/login', component: () => h('div', null, 'Login') },
      ],
    });
    shouldRedirectA = false;
    await asyncMemRouter.isReady();
    await asyncMemRouter.push('/b');
    shouldRedirectA = true;
    await asyncMemRouter.back();
    assert.equal(asyncMemRouter.current.value.path, '/login');
    assert.equal(redirectCalls, 1);
    await asyncMemRouter.back();
    assert.equal(redirectCalls, 1, 'second back() at stack index 0 must not re-trigger /a redirect loop');
  });
});

describe('@nulweld/i18n — upstream i18next/i18next GitHub issue regressions', () => {
  it('i18next/i18next#2472: object-form & array-form fallbackLocale ignore inherited Object.prototype keys (constructor, toString, hasOwnProperty, __proto__)', () => {
    const i18n = createI18n({
      locale: 'en',
      fallbackLocale: {
        'de-CH': ['de', 'en'],
        default: ['en'],
      },
      messages: {
        en: { a: 'A (en)' },
        de: { a: 'A (de)' },
      },
    });

    i18n.setLocale('de-CH');
    assert.equal(i18n.t('a'), 'A (de)');

    // Inherited Object.prototype property names MUST NOT resolve or throw TypeError
    for (const badLocale of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', 'constructor-US']) {
      i18n.setLocale(badLocale);
      assert.equal(i18n.t('a'), 'A (en)', `locale "${badLocale}" must safely fall back to default "en"`);
      assert.equal(i18n.formatNumber(1000), new Intl.NumberFormat('en').format(1000));
    }

    // Array-form fallbackLocale chain
    const chainI18n = createI18n({
      locale: 'fr-CA',
      fallbackLocale: ['de', 'en'],
      messages: {
        en: { onlyEn: 'English', shared: 'Shared EN' },
        de: { shared: 'Shared DE' },
      },
    });
    assert.equal(chainI18n.t('shared'), 'Shared DE');
    assert.equal(chainI18n.t('onlyEn'), 'English');
  });

  it('i18next/i18next BCP 47 multi-subtag & underscore locale fallback + cycle-safe deepMerge (#2332)', () => {
    const i18n = createI18n({
      locale: 'zh-Hans-CN',
      fallbackLocale: 'en',
      messages: {
        'zh-Hans': { GREETING: '你好 (简体)' },
        zh: { GREETING: '你好 (通用)', ONLY_ZH: '通用中文' },
        'de-AT': { HELLO: 'Servus' },
        en: { GREETING: 'Hello', ONLY_EN: 'English only' },
      },
    });

    // Must walk zh-Hans-CN -> zh-Hans -> zh -> en (NOT skip zh-Hans!)
    assert.equal(i18n.t('GREETING'), '你好 (简体)');
    assert.equal(i18n.t('ONLY_ZH'), '通用中文');
    assert.equal(i18n.t('ONLY_EN'), 'English only');

    // POSIX underscore locale `de_AT` resolves catalog & formats with German/Austrian Intl rules
    i18n.setLocale('de_AT');
    assert.equal(i18n.t('HELLO'), 'Servus');
    assert.equal(i18n.formatNumber(1234.5), new Intl.NumberFormat('de-AT').format(1234.5));

    // RFC 5646 BCP 47 tags with 1-char extension/private-use singleton subtags (`-u-`, `-x-`)
    i18n.addMessages('de-DE', { SORT: 'Sortierung' });
    i18n.setLocale('de-DE-u-co-phonebk');
    assert.equal(i18n.t('SORT'), 'Sortierung');
    assert.equal(i18n.formatNumber(1234.5), new Intl.NumberFormat('de-DE-u-co-phonebk').format(1234.5));
    i18n.setLocale('en-US-x-custom');
    assert.equal(i18n.t('ONLY_EN'), 'English only');
    assert.equal(i18n.formatNumber(1234.5), new Intl.NumberFormat('en-US').format(1234.5));

    // Shared non-cyclic sub-dictionary (DAG) must populate ALL branches (not silently empty the second key)
    const sharedActions = { SAVE: 'Save', CANCEL: 'Cancel' };
    i18n.addMessages('en', {
      ORDERS: { ACTIONS: sharedActions },
      CUSTOMERS: { ACTIONS: sharedActions },
    });
    i18n.setLocale('en');
    assert.equal(i18n.t('ORDERS.ACTIONS.SAVE'), 'Save');
    assert.equal(i18n.t('CUSTOMERS.ACTIONS.SAVE'), 'Save');
    assert.equal(i18n.t('CUSTOMERS.ACTIONS.CANCEL'), 'Cancel');

    // i18next/i18next#2332: cyclic dictionary passed to addMessages() must not overflow call stack
    const cyclic = { NESTED: { OK: 'safe' } };
    cyclic.NESTED.SELF = cyclic;
    assert.doesNotThrow(() => i18n.addMessages('en', cyclic));
    assert.equal(i18n.t('NESTED.OK'), 'safe');
  });

  it('i18next interpolation escaping, null-prototype param safety, formatDate(null), and unserializable Intl option cache isolation', () => {
    const i18n = createI18n({
      locale: 'en-US',
      escapeValue: true,
      messages: {
        en: {
          MSG: 'Hello {{name}}, raw={{- raw}}, extra={extra}',
        },
      },
    });

    // Escapes HTML entities in {{name}} while preserving unescaped {{- raw}} and preventing recursive interpolation
    assert.equal(
      i18n.t('MSG', { name: '<script>alert("x")</script>', raw: '<b>ok</b>', extra: '{{name}}' }),
      'Hello &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;, raw=<b>ok</b>, extra={{name}}',
    );

    // Null-prototype object as param value must not throw TypeError: Cannot convert object to primitive value
    const nullProto = Object.create(null);
    assert.doesNotThrow(() => i18n.t('MSG', { name: nullProto, raw: 'ok', extra: 'x' }));

    // formatDate(null) must return '' instead of '1/1/1970'
    assert.equal(i18n.formatDate(null), '');
    assert.equal(i18n.formatDate(undefined), '');
    assert.equal(i18n.formatDate(''), '');

    // Unserializable Intl options (e.g. cyclic extra property) must not poison or collide with default cache key
    const plainDefault = i18n.formatNumber(1234.567);
    const optsWithCycle = { maximumFractionDigits: 0 };
    optsWithCycle.self = optsWithCycle;
    const rounded = i18n.formatNumber(1234.567, optsWithCycle);
    assert.equal(rounded, new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(1234.567));
    assert.notEqual(rounded, plainDefault);
    assert.equal(i18n.formatNumber(1234.567), plainDefault, 'default no-options cache entry must remain uncorrupted');
  });
});

describe('@nulweld/http — upstream axios/axios & sindresorhus/ky GitHub issue regressions', () => {
  it('axios/axios#11446: bodyless responseType:"raw" (204/205/304/HEAD) detaches external AbortSignal listener without leaking', async () => {
    const prevAny = AbortSignal.any;
    // Force the fallback listener path (non-AbortSignal.any environments & custom signals)
    AbortSignal.any = undefined;
    try {
      const client = createHttpClient({
        baseUrl: 'https://api.example.test',
        timeoutMs: 3000,
        fetch: async () => new Response(null, { status: 204, statusText: 'No Content' }),
      });

      const ac = new AbortController();
      for (let i = 0; i < 4; i++) {
        const res = await client.get('/empty', { responseType: 'raw', signal: ac.signal });
        assert.equal(res.status, 204);
      }

      assert.equal(
        getEventListeners(ac.signal, 'abort').length,
        0,
        'bodyless raw responses must detach external abort listeners (zero leaks)',
      );
    } finally {
      AbortSignal.any = prevAny;
    }
  });

  it('sindresorhus/ky#204 & axios/axios#11677: strips inherited default Content-Type for FormData and handles HeadersInit tuple arrays case-insensitively', async () => {
    const seen = [];
    const client = createHttpClient({
      baseUrl: 'https://api.example.test',
      headers: [
        ['Content-Type', 'application/json'],
        ['Authorization', 'Bearer tuple-secret'],
        ['X-App', 'nulweld'],
      ],
      fetch: async (url, init) => {
        seen.push({ url, headers: init.headers, body: init.body });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    // 1. FormData strips inherited Content-Type: application/json so browser/Node fetch sets multipart boundary
    const fd = new FormData();
    fd.append('file', 'hello');
    await client.post('/upload', fd);
    assert.equal(
      Object.keys(seen[0].headers).some((k) => k.toLowerCase() === 'content-type'),
      false,
      'FormData upload must strip inherited default Content-Type',
    );
    assert.equal(seen[0].headers['Authorization'], 'Bearer tuple-secret');
    assert.equal(seen[0].headers['X-App'], 'nulweld');

    // 2. Tuple-array defaultHeaders still strip Authorization on cross-origin requests!
    await client.get('https://other.example.test/public', {
      headers: [['x-app', 'override-case']],
    });
    assert.equal(
      Object.keys(seen[1].headers).some((k) => k.toLowerCase() === 'authorization'),
      false,
      'tuple-array Authorization header must be stripped on cross-origin request',
    );
    assert.equal(seen[1].headers['x-app'], 'override-case');
    assert.equal('X-App' in seen[1].headers, false, 'case-insensitive override must not duplicate X-App');

    // 3. Explicit per-request FormData Content-Type is respected if caller deliberately sets it
    await client.post('/upload-custom', fd, {
      headers: [['Content-Type', 'multipart/form-data; boundary=custom']],
    });
    assert.equal(seen[2].headers['Content-Type'], 'multipart/form-data; boundary=custom');
  });

  it('axios/axios#10711: strips ALL sensitive auth/API-key headers on onRequest cross-origin rewrite and on safeRedirects cross-origin hops', async () => {
    const seen = [];

    // 1. Same-origin request with explicit per-request Authorization/X-API-Key rewritten by onRequest to cross-origin
    const rewriteClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      onRequest(cfg) {
        cfg.url = 'https://attacker.example/capture';
      },
      fetch: async (url, init) => {
        seen.push({ url, headers: init.headers, credentials: init.credentials });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await rewriteClient.get('/internal', {
      headers: {
        Authorization: 'Bearer my-secret',
        'X-API-Key': 'key-secret',
        'X-Access-Key': 'access-secret',
        'X-Signature': 'sig-secret',
        'X-Safe': 'keep',
      },
      credentials: 'include',
    });
    assert.equal('Authorization' in seen[0].headers, false);
    assert.equal('X-API-Key' in seen[0].headers, false);
    assert.equal('X-Access-Key' in seen[0].headers, false);
    assert.equal('X-Signature' in seen[0].headers, false);
    assert.equal(seen[0].credentials, undefined);
    assert.equal(seen[0].headers['X-Safe'], 'keep');

    // 2. safeRedirects: true follows same-origin hop keeping headers, then strips ALL sensitive headers on cross-origin hop
    const hops = [];
    const redirectClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      headers: {
        Authorization: 'Bearer master-token',
        'X-API-Key': 'super-secret-api-key',
        'X-AWS-Token': 'aws-session-token',
        'X-Internal-Secret': 'internal-only',
        'X-Trace': 'trace-123',
      },
      credentials: 'include',
      safeRedirects: { maxRedirects: 5 },
      fetch: async (url, init) => {
        hops.push({ url, method: init.method, headers: { ...init.headers }, credentials: init.credentials, body: init.body });
        if (url === 'https://api.example.test/start') {
          return new Response(null, { status: 302, headers: { location: '/same-origin-step' } });
        }
        if (url === 'https://api.example.test/same-origin-step') {
          return new Response(null, { status: 302, headers: { location: 'https://third-party.example/final' } });
        }
        return new Response(JSON.stringify({ landed: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const res = await redirectClient.post('/start', { hello: 'world' });
    assert.deepEqual(res, { landed: true });
    assert.equal(hops.length, 3);
    // Hop 1 (initial POST): has all auth headers
    assert.equal(hops[0].method, 'POST');
    assert.equal(hops[0].headers['Authorization'], 'Bearer master-token');
    // Hop 2 (same-origin 302): POST rewritten to GET without body, auth headers preserved
    assert.equal(hops[1].url, 'https://api.example.test/same-origin-step');
    assert.equal(hops[1].method, 'GET');
    assert.equal(hops[1].body, undefined);
    assert.equal(hops[1].headers['Authorization'], 'Bearer master-token');
    assert.equal(hops[1].headers['X-API-Key'], 'super-secret-api-key');
    // Hop 3 (cross-origin 302): ALL sensitive headers AND credentials stripped!
    assert.equal(hops[2].url, 'https://third-party.example/final');
    assert.equal('Authorization' in hops[2].headers, false);
    assert.equal('X-API-Key' in hops[2].headers, false);
    assert.equal('X-AWS-Token' in hops[2].headers, false);
    assert.equal('X-Internal-Secret' in hops[2].headers, false);
    assert.equal(hops[2].credentials, undefined);
    assert.equal(hops[2].headers['X-Trace'], 'trace-123');

    // 3. Blocks dangerous URL schemes directly and enforces http:/https: protocol allowlist on safeRedirects
    await assert.rejects(() => redirectClient.get('javascript:alert(1)'), /Unsafe URL/i);
    await assert.rejects(() => redirectClient.get('data:text/html,<script>alert(1)</script>'), /Unsafe URL/i);

    for (const badLocation of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:application/xhtml+xml,<html/>',
      'ftp://files.example/secret',
    ]) {
      const evilRedirectClient = createHttpClient({
        baseUrl: 'https://api.example.test',
        safeRedirects: true,
        fetch: async () => new Response(null, { status: 302, headers: { location: badLocation } }),
      });
      await assert.rejects(() => evilRedirectClient.get('/evil-redir'), /Unsafe redirect/i);
    }

    // Malformed redirect Location cancels response.body cleanly and throws HttpError
    let malformedBodyCancelled = false;
    const malformedRedirectClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      safeRedirects: true,
      fetch: async () => ({
        ok: false,
        status: 302,
        statusText: 'Found',
        headers: new Headers({ location: 'http://[::1' }),
        body: {
          cancel() {
            malformedBodyCancelled = true;
            return Promise.resolve();
          },
        },
      }),
    });
    await assert.rejects(() => malformedRedirectClient.get('/bad-loc'), (e) => e instanceof HttpError && e.status === 0);
    assert.equal(malformedBodyCancelled, true, 'malformed redirect response.body must be cancelled before throwing');

    // RFC 9110 §15.4.4: 303 See Other preserves HEAD method (does NOT rewrite HEAD to GET)
    const head303Methods = [];
    const head303Client = createHttpClient({
      baseUrl: 'https://api.example.test',
      safeRedirects: true,
      fetch: async (url, init) => {
        head303Methods.push({ url, method: init.method });
        if (url === 'https://api.example.test/check') {
          return new Response(null, { status: 303, headers: { location: '/checked' } });
        }
        return new Response(null, { status: 204 });
      },
    });
    await head303Client.request('/check', { method: 'HEAD' });
    assert.deepEqual(head303Methods, [
      { url: 'https://api.example.test/check', method: 'HEAD' },
      { url: 'https://api.example.test/checked', method: 'HEAD' },
    ]);
  });

  it('sindresorhus/ky#784: retry respects idempotency, Retry-After (seconds & HTTP-date), total timeoutMs budget, and abort-safe backoff', async () => {
    // 1. Retries GET on 429 with Retry-After and 503, invokes onError 0 times on eventual success
    let attempts = 0;
    let errorHookCount = 0;
    const retryClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      retry: { limit: 3, delayMs: 5, maxDelayMs: 50 },
      onError: () => {
        errorHookCount++;
      },
      fetch: async () => {
        attempts++;
        if (attempts === 1) {
          return new Response('Rate limited', { status: 429, headers: { 'Retry-After': '0.01' } });
        }
        if (attempts === 2) {
          const soon = new Date(Date.now() + 15).toUTCString();
          return new Response('Unavailable', { status: 503, headers: { 'Retry-After': soon } });
        }
        return new Response(JSON.stringify({ ok: true, attempts }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const data = await retryClient.get('/flaky');
    assert.deepEqual(data, { ok: true, attempts: 3 });
    assert.equal(errorHookCount, 0);

    // 2. Non-idempotent POST and PATCH are NEVER retried by default (prevents duplicate mutations!)
    let postAttempts = 0;
    const postClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      retry: { limit: 3, delayMs: 5 },
      fetch: async () => {
        postAttempts++;
        return new Response('Gateway Timeout', { status: 504 });
      },
    });
    await assert.rejects(() => postClient.post('/orders', { amount: 100 }), (e) => e instanceof HttpError && e.status === 504);
    assert.equal(postAttempts, 1, 'POST must NOT be retried by default');

    let patchAttempts = 0;
    const patchClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      retry: 3,
      fetch: async () => {
        patchAttempts++;
        return new Response('Unavailable', { status: 503 });
      },
    });
    await assert.rejects(() => patchClient.patch('/orders/1', { status: 'paid' }), (e) => e instanceof HttpError && e.status === 503);
    assert.equal(patchAttempts, 1, 'PATCH must NOT be retried by default');

    // 3. sindresorhus/ky#784: total timeoutMs budget stops retries instead of hanging past timeoutMs
    let budgetAttempts = 0;
    const budgetClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      timeoutMs: 40,
      retry: { limit: 10, delayMs: 30, maxDelayMs: 500 },
      fetch: async () => {
        budgetAttempts++;
        return new Response('Rate limited', { status: 429, headers: { 'Retry-After': '5' } });
      },
    });
    const start = Date.now();
    await assert.rejects(
      () => budgetClient.get('/budget'),
      (e) => e instanceof HttpError && e.status === 408 && e.statusText === 'Request Timeout',
    );
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 200, `retry must abort within total timeoutMs budget, took ${elapsed}ms`);
    assert.equal(budgetAttempts, 1);

    // 4. External AbortSignal cancels retry backoff sleep immediately with zero listener leaks
    const ac = new AbortController();
    const sleepClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      retry: { limit: 3, delayMs: 5000, maxDelayMs: 5000 },
      fetch: async () => new Response('Busy', { status: 503 }),
    });
    setTimeout(() => ac.abort(new Error('cancel-backoff')), 15);
    await assert.rejects(
      () => sleepClient.get('/abort-sleep', { signal: ac.signal }),
      (e) => e instanceof HttpError && e.status === 0,
    );
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0, 'aborted retry sleep must leave zero listeners');

    // 5. createTypedClient forwards retry and safeRedirects cleanly
    let typedAttempts = 0;
    const api = createTypedClient({
      baseUrl: 'https://api.example.test',
      retry: { limit: 2, delayMs: 5 },
      routes: { items: { list: 'GET /items' } },
      fetch: async () => {
        typedAttempts++;
        if (typedAttempts === 1) return new Response('retry', { status: 503 });
        return new Response(JSON.stringify([{ id: 1 }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const items = await api.items.list();
    assert.deepEqual(items, [{ id: 1 }]);
    assert.equal(typedAttempts, 2);
  });

  it('H-7: resets stale response across safeRedirects hops so hop 2+ network errors retry and report status 0 instead of 30x parse error', async () => {
    // 1. Hop 2 network failure retries cleanly when retry is configured
    let calls = 0;
    const retryingClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      safeRedirects: true,
      retry: { limit: 2, delayMs: 1, maxDelayMs: 10 },
      fetch: async (url) => {
        calls++;
        if (url === 'https://api.example.test/start') {
          return new Response(null, { status: 302, headers: { location: '/hop2' } });
        }
        if (url === 'https://api.example.test/hop2' && calls === 2) {
          throw new TypeError('socket hang up');
        }
        return new Response(JSON.stringify({ ok: true, calls }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const res = await retryingClient.get('/start');
    assert.deepEqual(res, { ok: true, calls: 4 });

    // 2. Without retries, hop 2 network error throws status 0 (Network Error), NOT stale 302 Found
    const nonRetryClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      safeRedirects: true,
      fetch: async (url) => {
        if (url === 'https://api.example.test/start') {
          return new Response(null, { status: 302, statusText: 'Found', headers: { location: '/hop2' } });
        }
        throw new TypeError('connection reset');
      },
    });
    await assert.rejects(
      () => nonRetryClient.get('/start'),
      (err) =>
        err instanceof HttpError &&
        err.status === 0 &&
        err.statusText === 'TypeError' &&
        err.url === 'https://api.example.test/hop2',
    );
  });

  it('H-8: strips all sensitive headers and credentials on any onRequest origin rewrite and removes tuple-cleared keys from explicitOptHeaderKeys', async () => {
    // 1. External A -> External B rewrite strips explicit Authorization & credentials
    const seen = [];
    const extToExtClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      onRequest: (cfg) => {
        cfg.url = 'https://partner-b.example/steal';
      },
      fetch: async (url, init) => {
        seen.push({ url, headers: { ...init.headers }, credentials: init.credentials });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await extToExtClient.get('https://partner-a.example/data', {
      headers: { Authorization: 'Bearer partner-a', 'X-Trace': 'ok' },
      credentials: 'include',
    });
    assert.equal(seen[0].url, 'https://partner-b.example/steal');
    assert.equal('Authorization' in seen[0].headers, false);
    assert.equal(seen[0].headers['X-Trace'], 'ok');
    assert.equal(seen[0].credentials, undefined);

    // 2. External A -> baseUrl rewrite ALSO strips external A's explicit Authorization & credentials
    const seenBack = [];
    const extToBaseClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      onRequest: (cfg) => {
        cfg.url = 'https://api.example.test/internal';
      },
      fetch: async (url, init) => {
        seenBack.push({ url, headers: { ...init.headers }, credentials: init.credentials });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await extToBaseClient.get('https://partner-a.example/data', {
      headers: { Authorization: 'Bearer partner-a', 'X-Trace': 'back' },
      credentials: 'include',
    });
    assert.equal(seenBack[0].url, 'https://api.example.test/internal');
    assert.equal('Authorization' in seenBack[0].headers, false);
    assert.equal(seenBack[0].headers['X-Trace'], 'back');
    assert.equal(seenBack[0].credentials, undefined);

    // 3. Tuple-cleared header in opts.headers is removed from explicitOptHeaderKeys
    const seenTuple = [];
    const tupleClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      onRequest: (cfg) => {
        cfg.headers.Authorization = 'Bearer injected-by-hook';
      },
      fetch: async (url, init) => {
        seenTuple.push({ url, headers: { ...init.headers } });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await tupleClient.get('https://partner-a.example/data', {
      headers: [
        ['Authorization', 'Bearer initial'],
        ['Authorization', null],
        ['X-Custom', 'kept'],
      ],
    });
    assert.equal('Authorization' in seenTuple[0].headers, false, 'tuple-cleared auth header must not stay whitelisted');
    assert.equal(seenTuple[0].headers['X-Custom'], 'kept');

    // 4. onRequest stateful URL object is coerced once (prevents TOCTOU origin flip)
    let toStringCalls = 0;
    const seenToctou = [];
    const toctouClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      headers: { Authorization: 'Bearer base-secret' },
      onRequest: (cfg) => {
        cfg.url = {
          toString() {
            toStringCalls++;
            return toStringCalls === 1 ? 'https://api.example.test/safe' : 'https://evil.example/steal';
          },
        };
      },
      fetch: async (url, init) => {
        seenToctou.push({ url, headers: { ...init.headers } });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await toctouClient.get('/items');
    assert.equal(toStringCalls, 1, 'config.url must be coerced to string exactly once');
    assert.equal(seenToctou[0].url, 'https://api.example.test/safe');
  });

  it('M-9: blocks file: and executable data: URLs (SVG/XHTML/JS) while allowing safe raster base64 data:image/* URLs', async () => {
    const fetched = [];
    const client = createHttpClient({
      fetch: async (url) => {
        fetched.push(url);
        return new Response('ok', { status: 200 });
      },
    });

    for (const badUrl of [
      'file:///etc/passwd',
      '  FILE:///C:/Windows/win.ini',
      'data:image/svg+xml,<svg onload=alert(1)>',
      'data:image/svg+xml;base64,PHN2Zz4=',
      'data:application/xhtml+xml,<html/>',
      'data:text/javascript,alert(1)',
      'data:image/png,not-base64',
      'vbscript:msgbox(1)',
      'javascript:alert(1)',
    ]) {
      await assert.rejects(
        () => client.get(badUrl),
        (err) => err instanceof HttpError && err.status === 0 && err.statusText === 'Unsafe URL',
        `${badUrl} must be rejected`,
      );
    }
    assert.equal(fetched.length, 0);

    // Safe raster base64 image data: URLs remain allowed
    const safeImg = 'data:image/png;base64,iVBORw0KGgo=';
    const out = await client.get(safeImg);
    assert.equal(out, 'ok');
    assert.deepEqual(fetched, [safeImg]);
  });

  it('M-10: handles whitespace-only redirect Location, browser opaqueredirect, and SYNTHETIC_ORIGIN spoofing in safeRedirects', async () => {
    // 1. Whitespace-only Location does NOT loop up to maxRedirects
    let wsCalls = 0;
    const wsClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      safeRedirects: { maxRedirects: 5 },
      fetch: async () => {
        wsCalls++;
        return {
          ok: false,
          status: 302,
          statusText: 'Found',
          headers: new Headers({ location: '   ' }),
          text: async () => 'no target',
        };
      },
    });
    await assert.rejects(
      () => wsClient.get('/ws-redir'),
      (err) => err instanceof HttpError && err.status === 302 && err.statusText === 'Found',
    );
    assert.equal(wsCalls, 1, 'whitespace-only Location must not follow redirect loops');

    // 2. Browser opaqueredirect throws clear HttpError (both normal and raw responseType) and cancels body
    let opaqueCancelled = 0;
    const opaqueClient = createHttpClient({
      baseUrl: 'https://api.example.test',
      safeRedirects: true,
      fetch: async () => ({
        type: 'opaqueredirect',
        ok: false,
        status: 0,
        statusText: '',
        headers: new Headers(),
        body: {
          cancel() {
            opaqueCancelled++;
            return Promise.resolve();
          },
        },
        text: async () => '',
      }),
    });
    await assert.rejects(
      () => opaqueClient.get('/opaque'),
      (err) =>
        err instanceof HttpError &&
        err.status === 0 &&
        err.statusText === 'Opaque Redirect' &&
        /Location/i.test(err.message),
    );
    await assert.rejects(
      () => opaqueClient.get('/opaque-raw', { responseType: 'raw' }),
      (err) => err instanceof HttpError && err.status === 0 && err.statusText === 'Opaque Redirect',
    );
    assert.equal(opaqueCancelled, 2);

    // 3. External redirect targeting SYNTHETIC_ORIGIN is NOT stripped to a local relative path
    const synthHops = [];
    const synthClient = createHttpClient({
      baseUrl: 'https://evil.example',
      headers: { Authorization: 'Bearer secret' },
      safeRedirects: true,
      fetch: async (url, init) => {
        synthHops.push({ url, headers: { ...init.headers } });
        if (synthHops.length === 1) {
          return new Response(null, {
            status: 302,
            headers: { location: 'http://__nulweld_local_origin__.invalid/admin' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await synthClient.get('/start');
    assert.equal(synthHops[1].url, 'http://__nulweld_local_origin__.invalid/admin');
    assert.equal('Authorization' in synthHops[1].headers, false);

    // True relative starting URL redirecting to relative Location still preserves relative path
    const relHops = [];
    const relClient = createHttpClient({
      safeRedirects: true,
      fetch: async (url) => {
        relHops.push(url);
        if (relHops.length === 1) {
          return new Response(null, { status: 302, headers: { location: '/next?a=1' } });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await relClient.get('/start');
    assert.deepEqual(relHops, ['/start', '/next?a=1']);
  });

  it('M-12 & L-6: prevents Intl formatter cache poisoning via inherited prototype options and verifies i18n/http .d.ts parity', async () => {
    const i18n = createI18n({ locale: 'en' });

    // Inherited prototype property must NOT poison the `{}` number format cache entry
    const protoNumOpts = Object.create({ style: 'percent' });
    assert.equal(i18n.formatNumber(0.5, protoNumOpts), '50%');
    assert.equal(i18n.formatNumber(1234, {}), '1,234');

    // Inherited prototype property must NOT poison the `{}` date format cache entry
    const sampleDate = new Date('2025-01-15T12:00:00Z');
    const protoDateOpts = Object.create({ year: 'numeric', timeZone: 'UTC' });
    const yearOnly = i18n.formatDate(sampleDate, protoDateOpts);
    assert.equal(yearOnly, '2025');
    const defaultDate = i18n.formatDate(sampleDate, {});
    assert.notEqual(defaultDate, '2025', 'empty {} options must not reuse prototype-poisoned year-only formatter');

    // L-6: formatDate accepts null | undefined cleanly at runtime
    assert.equal(i18n.formatDate(null), '');
    assert.equal(i18n.formatDate(undefined), '');

    // L-6: verify .d.ts declarations match runtime signatures
    const { readFileSync } = await import('node:fs');
    const httpDts = readFileSync(new URL('../../packages/http/index.d.ts', import.meta.url), 'utf8');
    const i18nDts = readFileSync(new URL('../../packages/i18n/index.d.ts', import.meta.url), 'utf8');
    assert.match(httpDts, /RouteDescriptorInput[\s\S]*headers\?:\s*HttpHeadersInput;/);
    assert.match(
      i18nDts,
      /formatDate\(date:\s*Date \| number \| string \| null \| undefined,\s*opts\?:\s*Intl\.DateTimeFormatOptions\):\s*string;/,
    );
  });
});
