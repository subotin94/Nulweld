/**
 * Regression test suite for `@nulweld/devtools` grounded in real-world upstream GitHub issues
 * and security advisories across Swagger UI and GraphiQL.
 *
 * Upstream issues & advisories covered:
 * - swagger-api/swagger-ui#11185 & #9833 (Masking Authorization/API-key/Cookie/password secrets in generated curl/fetch snippets)
 * - swagger-api/swagger-ui#11198 (Parameter regex patterns with Unicode property escapes like `\p{L}`)
 * - swagger-api/swagger-ui#7433 & GHSA-qrmm-w75w-3wpx (SSRF / cross-origin URL bypasses, backslash protocol-relative URLs, embedded credentials)
 * - swagger-api/swagger-ui XSS & unsafe URL scheme validation (`javascript:`, `vbscript:`, `data:`, `file:`)
 * - Production `NODE_ENV` consistency (`testing` allowlist, unset `NODE_ENV` reporting `production`, expanded secret key redaction)
 * - `DevToolsModule.forRoot()` prototype-pollution & unsafe mount-path rejection, `noindex` robots & CSP `form-action 'self'`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { h, renderToString } from '../../packages/core/index.js';
import { s } from '../../packages/schema/index.js';
import { col, defineEntity, DataSource } from '../../packages/orm/index.js';
import {
  DevToolsModule,
  buildDevToolsManifest,
  renderDevToolsHtml,
} from '../../packages/devtools/index.js';
import {
  createServer,
  defineController,
  defineModule,
  route,
} from '../../packages/server/index.js';
import {
  DevToolsApp,
  isSameOriginTarget,
} from '../../packages/devtools/client/app.js';
import {
  coerceFormInput,
  validateDescriptorValue,
} from '../../packages/devtools/client/schema-form.js';
import {
  buildResolvedUrl,
  generateCurlSnippet,
  generateFetchSnippet,
  generateNulweldHttpSnippet,
  redactSensitiveBody,
  redactSensitiveHeaders,
} from '../../packages/devtools/client/snippets.js';
import * as snippetsModule from '../../packages/devtools/client/snippets.js';

describe('@nulweld/devtools — Real-World GitHub Issue & Advisory Regressions', () => {
  // --------------------------------------------------------------------------
  // 1. Credential & Sensitive Header/Body Masking in Code Snippets
  //    Ref: swagger-api/swagger-ui#11185 & swagger-api/swagger-ui#9833
  // --------------------------------------------------------------------------
  it('masks Authorization, Cookie, X-Api-Key, and sensitive JSON body secrets in snippets when redactSecrets is enabled (swagger-ui#11185, #9833)', () => {
    const headers = {
      Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.super-secret-jwt.sig',
      'Proxy-Authorization': 'Basic dXNlcjpwYXNz',
      Cookie: 'sid=super-secret-cookie',
      'X-Api-Key': 'sk_live_987654321',
      'X-Csrf-Token': 'csrf-secret-xyz',
      'X-Tenant-Id': 'tenant-visible',
    };
    const bodyText = JSON.stringify({
      email: 'alice@nulweld.dev',
      author: 'Alice Writer',
      password: 'MySuperSecretPassword!',
      nested: { refreshToken: 'rt_secret_val', note: 'keep-me' },
    });

    const maskedHeaders = redactSensitiveHeaders(headers);
    assert.equal(maskedHeaders.Authorization, 'Bearer <REDACTED>');
    assert.equal(maskedHeaders['Proxy-Authorization'], 'Basic <REDACTED>');
    assert.equal(maskedHeaders.Cookie, '<REDACTED>');
    assert.equal(maskedHeaders['X-Api-Key'], '<REDACTED>');
    assert.equal(maskedHeaders['X-Csrf-Token'], '<REDACTED>');
    assert.equal(maskedHeaders['X-Tenant-Id'], 'tenant-visible');

    const maskedBody = JSON.parse(redactSensitiveBody(bodyText));
    assert.equal(maskedBody.email, 'alice@nulweld.dev');
    assert.equal(maskedBody.author, 'Alice Writer', 'Non-secret field "author" must not be false-positive redacted');
    assert.equal(maskedBody.password, '<REDACTED>');
    assert.equal(maskedBody.nested.refreshToken, '<REDACTED>');
    assert.equal(maskedBody.nested.note, 'keep-me');

    // Deeply nested secrets (>24 levels) must be truncated rather than leaked unredacted
    let deepPayload = { password: 'DEEP_NESTED_SECRET_VALUE' };
    for (let i = 0; i < 30; i++) deepPayload = { layer: deepPayload };
    const maskedDeep = redactSensitiveBody(JSON.stringify(deepPayload));
    assert.equal(maskedDeep.includes('DEEP_NESTED_SECRET_VALUE'), false);
    assert.ok(maskedDeep.includes('<TRUNCATED>'));

    // All three snippet generators redact when redactSecrets: true
    for (const snippet of [
      generateCurlSnippet({ method: 'POST', fullUrl: 'https://api.example.com/login', headers, bodyText, redactSecrets: true }),
      generateFetchSnippet({ method: 'POST', fullUrl: 'https://api.example.com/login', headers, bodyText, redactSecrets: true }),
      generateNulweldHttpSnippet({ method: 'POST', pathWithQuery: '/login', origin: 'https://api.example.com', headers, bodyText, redactSecrets: true }),
    ]) {
      assert.equal(snippet.includes('super-secret-jwt'), false);
      assert.equal(snippet.includes('super-secret-cookie'), false);
      assert.equal(snippet.includes('sk_live_987654321'), false);
      assert.equal(snippet.includes('MySuperSecretPassword!'), false);
      assert.equal(snippet.includes('rt_secret_val'), false);
      assert.ok(snippet.includes('Bearer <REDACTED>'));
      assert.ok(snippet.includes('tenant-visible'));
    }

    // RouteInspector defaults to masked snippets in rendered HTML so Bearer JWTs aren't leaked on screen-shares
    const manifest = {
      meta: { title: 'Test Portal', basePath: '/__devtools', environment: 'development' },
      personas: [],
      routes: [
        {
          id: 'POST /api/login',
          method: 'POST',
          fullPath: '/api/login',
          module: 'AuthModule',
          controller: 'AuthController',
          handler: 'login',
          schemas: {
            body: s.object({
              email: s.string().example('alice@nulweld.dev'),
              password: s.string().example('TOP_SECRET_PASSWORD_999'),
            }).describeSchema(),
          },
        },
      ],
      routeGroups: [],
      orm: { connected: false, entities: [], relations: [], migrations: { available: false, applied: [], pending: [], total: 0, upToDate: true } },
      di: { rootModule: 'AppModule', modules: [], edges: [], summary: { moduleCount: 0, globalModuleCount: 0, providerCount: 0, controllerCount: 0, scopes: {} } },
    };

    const rendered = renderToString(h(DevToolsApp, { initialManifest: manifest, initialTab: 'api' }));
    assert.ok(rendered.includes('Reveal Secrets'), 'Code Snippets card must expose Reveal/Mask Secrets toggle');
    assert.ok(rendered.includes('&lt;REDACTED&gt;'), 'Sensitive body values in default snippet must be masked');
  });

  // --------------------------------------------------------------------------
  // 2. Schema Form: Unsafe URL Scheme XSS Rejection + Unicode `\p{L}` Patterns + Non-Finite Numbers
  //    Ref: swagger-api/swagger-ui#11198 & swagger-ui javascript: URL XSS advisories
  // --------------------------------------------------------------------------
  it('rejects javascript:/vbscript:/data:/file: URLs, supports Unicode \\p{L} regexes, and rejects non-finite numbers (swagger-ui#11198)', () => {
    const urlDesc = s.string().url().describeSchema();
    assert.equal(validateDescriptorValue(urlDesc, 'https://nulweld.dev/docs').ok, true);
    assert.equal(validateDescriptorValue(urlDesc, 'http://localhost:4200').ok, true);

    for (const unsafeUrl of [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(document.domain)',
      'vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'https://nulweld.dev/\r\nX-Injected: 1',
    ]) {
      const res = validateDescriptorValue(urlDesc, unsafeUrl);
      assert.equal(res.ok, false, `Unsafe URL "${unsafeUrl}" must be rejected`);
    }

    // Explicit `protocols` constraint from @nulweld/schema is honored
    const wsUrlDesc = s.string().url({ protocols: ['wss'] }).describeSchema();
    assert.equal(validateDescriptorValue(wsUrlDesc, 'wss://realtime.nulweld.dev/ws').ok, true);
    assert.equal(validateDescriptorValue(wsUrlDesc, 'javascript:alert(1)').ok, false);
    assert.equal(validateDescriptorValue(wsUrlDesc, 'http://realtime.nulweld.dev/ws').ok, false);

    // Unicode property escape `\p{L}` in pattern without explicit `u` flag (swagger-ui#11198)
    const unicodePatternDesc = {
      kind: 'string',
      constraints: { pattern: '^[\\p{L} ]+$' },
    };
    assert.equal(validateDescriptorValue(unicodePatternDesc, 'Renée Müller').ok, true);
    assert.equal(validateDescriptorValue(unicodePatternDesc, 'User123!').ok, false);

    // Non-finite numbers (`Infinity`, `-Infinity`, `1e500`) must NOT silently pass as valid JSON numbers
    const numDesc = s.number().describeSchema();
    assert.equal(coerceFormInput('Infinity', numDesc), 'Infinity');
    assert.equal(coerceFormInput('1e500', numDesc), '1e500');
    assert.equal(validateDescriptorValue(numDesc, Infinity).ok, false);
    assert.equal(validateDescriptorValue(numDesc, -Infinity).ok, false);

    // Prototype-pollution keys (`__proto__`, `constructor`, `prototype`) must fail validation in strict, non-strict, and record schemas
    const strictObjDesc = s.object({ name: s.string() }).strict().describeSchema();
    const looseObjDesc = s.object({ name: s.string() }).describeSchema();
    const recordDesc = s.record(s.string(), s.any()).describeSchema();

    for (const [label, desc, rawJson] of [
      ['strict object', strictObjDesc, '{"name":"ok","__proto__":{"admin":true}}'],
      ['non-strict object', looseObjDesc, '{"name":"ok","__proto__":{"admin":true}}'],
      ['object constructor', looseObjDesc, '{"name":"ok","constructor":{"prototype":{"x":1}}}'],
      ['record __proto__', recordDesc, '{"__proto__":12345}'],
      ['record prototype', recordDesc, '{"prototype":"polluted"}'],
    ]) {
      const res = validateDescriptorValue(desc, JSON.parse(rawJson));
      assert.equal(res.ok, false, `${label} must reject prototype-pollution keys`);
      assert.ok(
        res.issues.some((iss) => iss.code === 'forbidden_key'),
        `${label} must report forbidden_key issue`
      );
    }
  });

  // --------------------------------------------------------------------------
  // 3. SSRF & Cross-Origin Bypass Prevention (Backslash Protocol-Relative & Embedded Credentials)
  //    Ref: swagger-api/swagger-ui#7433 & GHSA-qrmm-w75w-3wpx
  // --------------------------------------------------------------------------
  it('blocks backslash protocol-relative URLs and embedded credentials in buildResolvedUrl & isSameOriginTarget (swagger-ui#7433, GHSA-qrmm-w75w-3wpx)', () => {
    // buildResolvedUrl neutralizes leading `/\` and backslashes in static paths
    const backslashUrl = buildResolvedUrl({
      fullPath: '/\\evil.example/steal',
      origin: 'https://api.example.com',
    });
    assert.equal(backslashUrl.pathWithQuery.startsWith('/\\'), false);
    assert.equal(new URL(backslashUrl.pathWithQuery, 'https://api.example.com').origin, 'https://api.example.com');

    // isSameOriginTarget rejects embedded credentials, backslashes, and control chars
    assert.equal(isSameOriginTarget('https://attacker:secret@api.example.com/v1', 'https://api.example.com'), false);
    assert.equal(isSameOriginTarget('https://user@api.example.com/v1', 'https://api.example.com'), false);
    assert.equal(isSameOriginTarget('/\\evil.example/v1', 'https://api.example.com'), false);
    assert.equal(isSameOriginTarget('\\\\evil.example/v1', 'https://api.example.com'), false);
    assert.equal(isSameOriginTarget('/api/orders\r\nX-Evil: 1', 'https://api.example.com'), false);
    assert.equal(isSameOriginTarget('/api/orders', 'https://api.example.com'), true);
  });

  // --------------------------------------------------------------------------
  // 4. Production Posture, Environment Accuracy, and Expanded Secret Redaction in Manifest
  // --------------------------------------------------------------------------
  it('redacts expanded secret keys (accessKey, signingKey, databaseUrl, connectionString, bearer, csrf/xsrf), aligns testing env, and reports production when NODE_ENV is unset', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevTestCtx = process.env.NODE_TEST_CONTEXT;
    try {
      // 4a. Unset NODE_ENV outside test context must report environment: 'production' and redact personas
      delete process.env.NODE_ENV;
      delete process.env.NODE_TEST_CONTEXT;
      const unsetManifest = await buildDevToolsManifest({
        personas: [
          {
            label: 'Admin',
            token: 'secret-jwt-unset',
            headers: {
              'X-Access-Key': 'AKIA_SECRET',
              'X-Csrf': 'csrf-val',
              'X-Tenant-Id': 't1',
            },
          },
        ],
      });
      assert.equal(unsetManifest.meta.environment, 'production');
      assert.equal(unsetManifest.personas[0].token, '');
      assert.equal('X-Access-Key' in unsetManifest.personas[0].headers, false);
      assert.equal('X-Csrf' in unsetManifest.personas[0].headers, false);
      assert.equal(unsetManifest.personas[0].headers['X-Tenant-Id'], 't1');

      // 4b. NODE_ENV=testing is treated consistently as local-dev (matches @nulweld/server NON_PRODUCTION_NODE_ENVS)
      process.env.NODE_ENV = 'testing';
      const testingManifest = await buildDevToolsManifest({
        personas: [{ label: 'Tester', token: 'local-test-tok' }],
      });
      assert.equal(testingManifest.personas[0].token, 'local-test-tok');

      // 4c. Expanded secret keys in ORM defaults & route schemas (including `shape` subschemas) are redacted
      const ConfigEntity = defineEntity({
        name: 'AppConfig',
        table: 'app_configs',
        columns: {
          id: col.int().primaryKey().autoIncrement(),
          databaseUrl: col.varchar(255).default('postgres://admin:superpass@db.internal/app'),
          signingKey: col.varchar(128).default('SIGNING_KEY_SECRET_VAL'),
          encryptionKey: col.varchar(128).default('ENC_KEY_SECRET_VAL'),
          label: col.varchar(64).default('public-label'),
        },
      });
      const ds = new DataSource({ type: 'sqlite', database: ':memory:', entities: [ConfigEntity] });

      const SecretCtrl = defineController('/cfg', {
        setup: () => ({
          update: route.post('/', {
            body: s.object({
              accessKey: s.string().default('AKIA_LEAK_123'),
              connectionString: s.string().example('mysql://root:pw@host/db'),
              bearer: s.string().example('eyJ_BEARER_LEAK'),
              xsrf: s.string().default('xsrf_leak_val'),
              publicTitle: s.string().example('Hello'),
            }),
            handler: () => ({ ok: true }),
          }),
        }),
      });
      const TestMod = defineModule({ name: 'TestMod', controllers: [SecretCtrl] });
      const app = await createServer(TestMod);
      await app.init();
      try {
        const manifest = await buildDevToolsManifest({ container: app.container, dataSource: ds });
        const serialized = JSON.stringify(manifest);
        assert.equal(serialized.includes('superpass'), false);
        assert.equal(serialized.includes('SIGNING_KEY_SECRET_VAL'), false);
        assert.equal(serialized.includes('ENC_KEY_SECRET_VAL'), false);
        assert.equal(serialized.includes('AKIA_LEAK_123'), false);
        assert.equal(serialized.includes('mysql://root:pw@host/db'), false);
        assert.equal(serialized.includes('eyJ_BEARER_LEAK'), false);
        assert.equal(serialized.includes('xsrf_leak_val'), false);
        assert.ok(serialized.includes('public-label'));
        assert.ok(serialized.includes('Hello'));
      } finally {
        await app.close();
      }
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevTestCtx === undefined) delete process.env.NODE_TEST_CONTEXT;
      else process.env.NODE_TEST_CONTEXT = prevTestCtx;
    }
  });

  // --------------------------------------------------------------------------
  // 5. DevToolsModule.forRoot() Config Validation + Robots / Form-Action CSP Hardening
  // --------------------------------------------------------------------------
  it('rejects prototype pollution and unsafe mount paths in DevToolsModule.forRoot() and sets noindex + form-action self', async () => {
    assert.throws(() => DevToolsModule.forRoot(/** @type {any} */ (null)), TypeError);
    assert.throws(() => DevToolsModule.forRoot(/** @type {any} */ ([])), TypeError);
    assert.throws(
      () => DevToolsModule.forRoot(JSON.parse('{"__proto__":{"polluted":true}}')),
      /Forbidden key/i
    );

    for (const badPath of ['/__devtools/../secret', '/__devtools/%2e%2e/x', 'javascript:alert(1)', '//evil.example']) {
      assert.throws(
        () => DevToolsModule.forRoot({ path: badPath, enabled: true }),
        /unsafe mount path/i,
        `Mount path "${badPath}" must be rejected`
      );
    }

    // HTML shell includes robots noindex, nofollow
    const html = renderDevToolsHtml({ title: 'Portal', basePath: '/__devtools' });
    assert.ok(html.includes('<meta name="robots" content="noindex, nofollow">'));

    // HTTP response includes X-Robots-Tag and CSP form-action 'self'
    const AppMod = defineModule({
      name: 'AppMod',
      imports: [DevToolsModule.forRoot({ enabled: true, public: true })],
    });
    const app = await createServer(AppMod);
    try {
      const res = await app.fetch('/__devtools');
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
      assert.match(res.headers.get('content-security-policy') || '', /form-action 'self'/);
    } finally {
      await app.close();
    }
  });
});

describe('@nulweld/devtools — Review Findings Regressions (M-20, M-21, L-8, L-9)', () => {
  it('[M-20] redacts sensitive query parameters and embedded URL credentials across all snippet generators when redactSecrets is true', () => {
    assert.equal(typeof snippetsModule.redactSensitiveUrl, 'function');
    const redactUrl = snippetsModule.redactSensitiveUrl;

    // Sensitive query params (raw, encoded, repeated, connection_string, database_url) are masked while benign params stay intact
    assert.equal(
      redactUrl('/v1/orders?page=2&api_key=sk_live_999&access%5Ftoken=tok_abc&token=t1&token=t2&author=Alice&database_url=postgres://u:p@h/db'),
      '/v1/orders?page=2&api_key=<REDACTED>&access%5Ftoken=<REDACTED>&token=<REDACTED>&token=<REDACTED>&author=Alice&database_url=<REDACTED>'
    );

    // Embedded username/password credentials on absolute URLs are masked while keeping host/path/port/@-in-path intact
    assert.equal(
      redactUrl('https://alice:hunter2@api.example.com:8443/users/bob@example.com?api_key=sk_123&limit=10#sec'),
      'https://<REDACTED>:<REDACTED>@api.example.com:8443/users/bob@example.com?api_key=<REDACTED>&limit=10#sec'
    );
    assert.equal(
      redactUrl('https://onlyuser@api.example.com/v1?secret=xyz'),
      'https://<REDACTED>@api.example.com/v1?secret=<REDACTED>'
    );
    assert.equal(
      redactUrl('https://:onlypass@api.example.com/v1'),
      'https://:<REDACTED>@api.example.com/v1'
    );
    // Clean origin without trailing slash stays unchanged
    assert.equal(redactUrl('https://api.example.com'), 'https://api.example.com');

    // All three snippet generators redact URL query secrets and embedded credentials when redactSecrets: true
    const fullUrl = 'https://admin:TopSecretPass@api.example.com/v1/export?api_key=sk_live_xyz&access_token=eyJ_tok&page=1';
    const curlMasked = generateCurlSnippet({ method: 'GET', fullUrl, redactSecrets: true });
    const fetchMasked = generateFetchSnippet({ method: 'GET', fullUrl, redactSecrets: true });
    const httpMasked = generateNulweldHttpSnippet({
      method: 'GET',
      origin: 'https://admin:TopSecretPass@api.example.com',
      pathWithQuery: '/v1/export?api_key=sk_live_xyz&access_token=eyJ_tok&page=1',
      redactSecrets: true,
    });

    for (const [label, snippet] of [
      ['curl', curlMasked],
      ['fetch', fetchMasked],
      ['@nulweld/http', httpMasked],
    ]) {
      assert.equal(snippet.includes('TopSecretPass'), false, `${label} must not leak URL password`);
      assert.equal(snippet.includes('admin:'), false, `${label} must not leak URL username`);
      assert.equal(snippet.includes('sk_live_xyz'), false, `${label} must not leak api_key query param`);
      assert.equal(snippet.includes('eyJ_tok'), false, `${label} must not leak access_token query param`);
      assert.ok(snippet.includes('api_key=<REDACTED>'), `${label} must redact api_key to <REDACTED>`);
      assert.ok(snippet.includes('access_token=<REDACTED>'), `${label} must redact access_token to <REDACTED>`);
      assert.ok(snippet.includes('<REDACTED>:<REDACTED>@api.example.com'), `${label} must redact embedded credentials`);
      assert.ok(snippet.includes('page=1'), `${label} must preserve benign query params`);
    }

    // When redactSecrets is false, raw URL values remain untouched
    const curlUnmasked = generateCurlSnippet({ method: 'GET', fullUrl, redactSecrets: false });
    assert.ok(curlUnmasked.includes('sk_live_xyz'));
    assert.ok(curlUnmasked.includes('TopSecretPass'));
  });

  it('[M-21] redacts connection_string/database_url, form-urlencoded bodies, and malformed JSON drafts in redactSensitiveBody()', () => {
    // 1. Valid JSON: connection_string & database_url variants redacted while benign fields preserved
    const validJsonMasked = JSON.parse(
      redactSensitiveBody(
        JSON.stringify({
          connection_string: 'Server=db;Password=super-secret;',
          connectionString: 'mongodb://root:pass@cluster/app',
          database_url: 'postgres://admin:pw@db.internal:5432/erp',
          databaseUrl: 'mysql://u:p@db/erp',
          author: 'Alice',
        })
      )
    );
    assert.equal(validJsonMasked.connection_string, '<REDACTED>');
    assert.equal(validJsonMasked.connectionString, '<REDACTED>');
    assert.equal(validJsonMasked.database_url, '<REDACTED>');
    assert.equal(validJsonMasked.databaseUrl, '<REDACTED>');
    assert.equal(validJsonMasked.author, 'Alice');

    // 2. application/x-www-form-urlencoded payloads (including encoded keys and bracket keys)
    const formMasked = redactSensitiveBody(
      'username=alice&password=MyFormPassword!&client%5Fsecret=cs_999&user%5Bapi_key%5D=sk_form&database_url=postgres%3A%2F%2Fu%3Ap%40h%2Fd&author=Alice'
    );
    assert.equal(formMasked.includes('MyFormPassword!'), false);
    assert.equal(formMasked.includes('cs_999'), false);
    assert.equal(formMasked.includes('sk_form'), false);
    assert.equal(formMasked.includes('postgres'), false);
    assert.ok(formMasked.includes('username=alice'));
    assert.ok(formMasked.includes('password=<REDACTED>'));
    assert.ok(formMasked.includes('client%5Fsecret=<REDACTED>'));
    assert.ok(formMasked.includes('user%5Bapi_key%5D=<REDACTED>'));
    assert.ok(formMasked.includes('database_url=<REDACTED>'));
    assert.ok(formMasked.includes('author=Alice'));

    // 3. Temporarily malformed JSON drafts (trailing comma, unclosed brace, bare value, unterminated string, nested object under sensitive key)
    const malformedDraft = `{
  "email": "alice@nulweld.dev",
  "author": "Alice",
  "password": "DraftSecret\\"Quote",
  "token": 987654321,
  "database_url": "postgres://admin:pw@db/app",
  "credentials": {"raw": "SubtreeSecret"},
  "apiKey": "UnterminatedDraftSecret`;
    const draftMasked = redactSensitiveBody(malformedDraft);
    assert.equal(draftMasked.includes('DraftSecret'), false);
    assert.equal(draftMasked.includes('987654321'), false);
    assert.equal(draftMasked.includes('postgres://admin:pw@db/app'), false);
    assert.equal(draftMasked.includes('SubtreeSecret'), false);
    assert.equal(draftMasked.includes('UnterminatedDraftSecret'), false);
    assert.ok(draftMasked.includes('"email": "alice@nulweld.dev"'));
    assert.ok(draftMasked.includes('"author": "Alice"'));
    assert.ok(draftMasked.includes('"password": "<REDACTED>"'));
    assert.ok(draftMasked.includes('"token": "<REDACTED>"'));
    assert.ok(draftMasked.includes('"database_url": "<REDACTED>"'));

    // Snippet generators apply form & draft redaction when redactSecrets: true
    const formCurl = generateCurlSnippet({
      method: 'POST',
      fullUrl: 'https://api.example.com/oauth/token',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      bodyText: 'grant_type=password&username=alice&password=FormLeak99&client_secret=SecLeak88',
      redactSecrets: true,
    });
    assert.equal(formCurl.includes('FormLeak99'), false);
    assert.equal(formCurl.includes('SecLeak88'), false);
    assert.ok(formCurl.includes('grant_type=password'));
    assert.ok(formCurl.includes('password=<REDACTED>'));
  });

  it('[L-8] rejects control characters, query/fragment delimiters, and whitespace-only mount paths in DevToolsModule.forRoot()', () => {
    for (const badPath of [
      '\r\n/__devtools',
      '/__devtools\n',
      '/__devtools\t',
      '/__devtools\x00',
      '/__devtools\x7f',
      '/__devtools?foo=bar',
      '/__devtools#section',
      '/__devtools?../../etc/passwd',
      '   ',
      '\u00a0',
    ]) {
      assert.throws(
        () => DevToolsModule.forRoot({ path: badPath, enabled: true }),
        /unsafe mount path/i,
        `Mount path ${JSON.stringify(badPath)} must be rejected`
      );
    }

    // Empty string still falls back safely to /__devtools (never root '/')
    const emptyMod = DevToolsModule.forRoot({ path: '', enabled: true });
    const optsProvider = emptyMod.providers.find((p) => p && typeof p === 'object' && 'useValue' in p);
    assert.equal(optsProvider.useValue.path, '/__devtools');
  });

  it('[L-9] rejects nested prototype-pollution keys under any/unknown/standard-schema and undeclared non-strict object fields (cycle-safe)', () => {
    const anyDesc = { kind: 'any' };
    const unknownDesc = { kind: 'unknown' };
    const stdDesc = { kind: 'standard-schema', vendor: 'zod' };
    const looseObjDesc = s.object({ name: s.string() }).describeSchema();

    const payloads = [
      ['nested __proto__ in object', '{"deep":{"__proto__":{"admin":true}}}'],
      ['nested constructor in array', '{"items":[{"constructor":{"prototype":{"pwn":1}}}]}'],
      ['nested prototype key', '{"a":{"b":{"prototype":"bad"}}}'],
    ];

    for (const [schemaLabel, desc] of [
      ['any', anyDesc],
      ['unknown', unknownDesc],
      ['standard-schema', stdDesc],
    ]) {
      for (const [payloadLabel, rawJson] of payloads) {
        const res = validateDescriptorValue(desc, JSON.parse(rawJson));
        assert.equal(res.ok, false, `${schemaLabel} must reject ${payloadLabel}`);
        assert.ok(
          res.issues.some((iss) => iss.code === 'forbidden_key'),
          `${schemaLabel} must emit forbidden_key for ${payloadLabel}`
        );
      }
    }

    // Undeclared fields on non-strict object schemas must be recursively scanned
    for (const [payloadLabel, rawJson] of [
      ['undeclared nested __proto__', '{"name":"ok","extra":{"nested":{"__proto__":{"admin":true}}}}'],
      ['undeclared array constructor', '{"name":"ok","extra":[{"constructor":{"prototype":{"x":1}}}]}'],
    ]) {
      const res = validateDescriptorValue(looseObjDesc, JSON.parse(rawJson));
      assert.equal(res.ok, false, `non-strict object must reject ${payloadLabel}`);
      assert.ok(
        res.issues.some((iss) => iss.code === 'forbidden_key'),
        `non-strict object must emit forbidden_key for ${payloadLabel}`
      );
    }

    // Cycle safety: self-referential objects must not throw RangeError (Maximum call stack size exceeded)
    /** @type {any} */
    const cyclicClean = { name: 'ok', extra: {} };
    cyclicClean.extra.self = cyclicClean.extra;
    assert.equal(validateDescriptorValue(looseObjDesc, cyclicClean).ok, true);
    assert.equal(validateDescriptorValue(anyDesc, cyclicClean).ok, true);

    /** @type {any} */
    const cyclicDirty = { name: 'ok', extra: JSON.parse('{"__proto__":{"admin":true}}') };
    cyclicDirty.extra.self = cyclicDirty.extra;
    const cyclicRes = validateDescriptorValue(looseObjDesc, cyclicDirty);
    assert.equal(cyclicRes.ok, false);
    assert.ok(cyclicRes.issues.some((iss) => iss.code === 'forbidden_key'));
  });

  it('[M-18/M-19] redacts salt/hash keys and SENSITIVE_HEADER_NAME_RE params in URLs, JSON, form-urlencoded, and malformed JSON bodies', () => {
    const redactUrl = snippetsModule.redactSensitiveUrl;

    // salt/hash and header-style query keys + multi-@ userinfo in URL
    assert.equal(
      redactUrl('https://user@foo:p@ss@api.example.com/v1?salt=s_val&hash=h_val&x-api-key=xk_1&author=Alice&authority=org'),
      'https://<REDACTED>:<REDACTED>@api.example.com/v1?salt=<REDACTED>&hash=<REDACTED>&x-api-key=<REDACTED>&author=Alice&authority=org'
    );

    // Valid JSON: salt/hash/passwordSalt/passwordHash redacted while author/authority preserved
    const validJsonMasked = JSON.parse(
      redactSensitiveBody(
        JSON.stringify({
          salt: 'salt-secret-1',
          passwordSalt: 'salt-secret-2',
          hash: 'sha256-hash-secret',
          passwordHash: '$2b$10$hash-secret',
          author: 'Alice',
          authority: 'public-org',
        })
      )
    );
    assert.equal(validJsonMasked.salt, '<REDACTED>');
    assert.equal(validJsonMasked.passwordSalt, '<REDACTED>');
    assert.equal(validJsonMasked.hash, '<REDACTED>');
    assert.equal(validJsonMasked.passwordHash, '<REDACTED>');
    assert.equal(validJsonMasked.author, 'Alice');
    assert.equal(validJsonMasked.authority, 'public-org');

    // Form-urlencoded & malformed JSON drafts with salt & hash
    const formMasked = redactSensitiveBody('salt=my_salt&hash=my_hash&author=Bob');
    assert.equal(formMasked, 'salt=<REDACTED>&hash=<REDACTED>&author=Bob');

    const draftMasked = redactSensitiveBody('{"salt": "draft_salt", "hash": "draft_hash", "author": "Bob",');
    assert.equal(draftMasked.includes('draft_salt'), false);
    assert.equal(draftMasked.includes('draft_hash'), false);
    assert.ok(draftMasked.includes('"salt": "<REDACTED>"'));
    assert.ok(draftMasked.includes('"hash": "<REDACTED>"'));
    assert.ok(draftMasked.includes('"author": "Bob"'));
  });

  it('[L-9] aligns isSafeUrlString() with @nulweld/schema isValidUrl() against parser-differential URLs', () => {
    const httpUrlDesc = { kind: 'string', constraints: { format: 'url' } };
    const multiProtoDesc = {
      kind: 'string',
      constraints: { format: 'url', protocols: ['http:', 'https:', 'ws:', 'wss:', 'ftp:'] },
    };

    // Parser-differential & whitespace URLs must be rejected
    for (const badUrl of [
      'https:evil.com',
      'http:/evil.com',
      'https://trusted.com\\@evil.com',
      'https://evil.com\\path',
      'https:///path',
      'https://example.com/\u00a0foo',
      'https://example.com/\u2000foo',
    ]) {
      const res = validateDescriptorValue(httpUrlDesc, badUrl);
      assert.equal(res.ok, false, `Expected parser-differential URL ${JSON.stringify(badUrl)} to be rejected`);
    }

    for (const badMultiUrl of [
      'ws:example.com/socket',
      'ws://trusted.com\\@evil.com/socket',
      'ws://:8080/socket',
      'wss:///socket',
      'ftp:files.example.com/pub',
      'ftp:///pub',
      'ftp://user@',
    ]) {
      const res = validateDescriptorValue(multiProtoDesc, badMultiUrl);
      assert.equal(res.ok, false, `Expected hierarchical URL ${JSON.stringify(badMultiUrl)} to be rejected`);
    }

    // Valid URLs remain accepted
    assert.equal(validateDescriptorValue(httpUrlDesc, 'https://example.com/path?a=1').ok, true);
    assert.equal(validateDescriptorValue(multiProtoDesc, 'ws://localhost:8080/ws').ok, true);
    assert.equal(validateDescriptorValue(multiProtoDesc, 'wss://realtime.example.com/feed').ok, true);
    assert.equal(validateDescriptorValue(multiProtoDesc, 'ftp://files.example.com/pub').ok, true);
  });

  it('[L-10] falls back to opposite Unicode regex mode instead of retrying failing /u and silently skipping validation', () => {
    // Pattern `\\p{L}` (escaped backslash followed by literal `p{L}`) triggers `/\\[pP]\{/`,
    // fails in `/u` mode (`Incomplete quantifier`), and MUST fall back to non-unicode mode
    // instead of retrying `/u` and silently accepting every string.
    const literalPatternDesc = { kind: 'string', constraints: { pattern: '\\\\p{L}' } };
    assert.equal(
      validateDescriptorValue(literalPatternDesc, 'completely-invalid').ok,
      false,
      'Invalid value must be rejected via non-unicode fallback instead of silently skipping validation'
    );
    assert.equal(validateDescriptorValue(literalPatternDesc, '\\p{L}').ok, true);

    // Identity escape `\-` with `\\p{L}` also fails `/u` mode and succeeds in non-unicode mode
    const identityEscapeDesc = { kind: 'string', constraints: { pattern: '^\\\\p{L}\\-$' } };
    assert.equal(validateDescriptorValue(identityEscapeDesc, 'nope').ok, false);
    assert.equal(validateDescriptorValue(identityEscapeDesc, '\\p{L}-').ok, true);

    // Genuine Unicode property escape still compiles with `/u` and validates properly
    const unicodePropDesc = { kind: 'string', constraints: { pattern: '^[\\p{L}\\s]+$' } };
    assert.equal(validateDescriptorValue(unicodePropDesc, 'Müller').ok, true);
    assert.equal(validateDescriptorValue(unicodePropDesc, '12345').ok, false);
  });

  it('[M-15] redacts multiline PEM secrets without quote desynchronization while preserving unterminated JSON drafts', () => {
    // 1. Multiline PEM private key + subsequent sensitive field (LF)
    const pemDraft =
      '{"privateKey": "-----BEGIN PRIVATE KEY-----\nSECRET_LINE2\n-----END PRIVATE KEY-----", "token": "tok_secret_after_pem"}';
    const pemMasked = redactSensitiveBody(pemDraft);
    assert.equal(pemMasked.includes('BEGIN PRIVATE KEY'), false);
    assert.equal(pemMasked.includes('SECRET_LINE2'), false);
    assert.equal(pemMasked.includes('END PRIVATE KEY'), false);
    assert.equal(pemMasked.includes('tok_secret_after_pem'), false);
    assert.equal(pemMasked, '{"privateKey": "<REDACTED>", "token": "<REDACTED>"}');

    // 2. Multiline PEM private key with CRLF line endings & nested inside sensitive composite object
    const crlfDraft =
      '{"credentials": {"privateKey": "-----BEGIN PRIVATE KEY-----\r\nCRLF_SECRET_LINE\r\n-----END PRIVATE KEY-----"}, "token": "tok_after_crlf", "ok": true}';
    const crlfMasked = redactSensitiveBody(crlfDraft);
    assert.equal(crlfMasked.includes('CRLF_SECRET_LINE'), false);
    assert.equal(crlfMasked.includes('tok_after_crlf'), false);
    assert.ok(crlfMasked.includes('"credentials": "<REDACTED>"'));
    assert.ok(crlfMasked.includes('"token": "<REDACTED>"'));
    assert.ok(crlfMasked.includes('"ok": true'));

    // 3. Genuinely unterminated sensitive string draft still stops before next JSON property line & redacts subsequent secrets
    const unterminatedSensitive = [
      '{',
      '  "apiKey": "unterminated_secret_line',
      '  "token": "tok_next_secret",',
      '  "email": "alice@nulweld.dev"',
      '}',
    ].join('\n');
    const unterminatedSensitiveMasked = redactSensitiveBody(unterminatedSensitive);
    assert.equal(unterminatedSensitiveMasked.includes('unterminated_secret_line'), false);
    assert.equal(unterminatedSensitiveMasked.includes('tok_next_secret'), false);
    assert.ok(unterminatedSensitiveMasked.includes('"apiKey": "<REDACTED>"'));
    assert.ok(unterminatedSensitiveMasked.includes('"token": "<REDACTED>"'));
    assert.ok(unterminatedSensitiveMasked.includes('"email": "alice@nulweld.dev"'));

    // 4. Genuinely unterminated sensitive string before closing container delimiter (`}`)
    const unterminatedBeforeBrace = '{\n  "email": "alice@nulweld.dev",\n  "apiKey": "unterminated_before_brace\n}';
    const beforeBraceMasked = redactSensitiveBody(unterminatedBeforeBrace);
    assert.equal(beforeBraceMasked.includes('unterminated_before_brace'), false);
    assert.ok(beforeBraceMasked.includes('"apiKey": "<REDACTED>"\n}'));
    assert.ok(beforeBraceMasked.includes('"email": "alice@nulweld.dev"'));

    // 5. Genuinely unterminated non-sensitive string draft still redacts subsequent sensitive fields
    const unterminatedNonSensitive = [
      '{',
      '  "note": "unterminated non-sensitive draft',
      '  "token": "tok_after_note"',
      '}',
    ].join('\n');
    const nonSensitiveMasked = redactSensitiveBody(unterminatedNonSensitive);
    assert.equal(nonSensitiveMasked.includes('tok_after_note'), false);
    assert.ok(nonSensitiveMasked.includes('"note": "unterminated non-sensitive draft'));
    assert.ok(nonSensitiveMasked.includes('"token": "<REDACTED>"'));
  });

  it('[M-16] redacts x-www-form-urlencoded bodies containing JSON values and multi-word unquoted/single-quoted secrets in malformed drafts', () => {
    // 1. x-www-form-urlencoded with raw JSON parameter value
    const rawJsonForm =
      'client_secret=cs_super_secret&metadata={"role":"admin","api_key":"nested_secret"}&password=MyPassword123';
    const rawJsonFormMasked = redactSensitiveBody(rawJsonForm);
    assert.equal(rawJsonFormMasked.includes('cs_super_secret'), false);
    assert.equal(rawJsonFormMasked.includes('nested_secret'), false);
    assert.equal(rawJsonFormMasked.includes('MyPassword123'), false);
    assert.ok(rawJsonFormMasked.includes('client_secret=<REDACTED>'));
    assert.ok(rawJsonFormMasked.includes('password=<REDACTED>'));
    assert.ok(rawJsonFormMasked.includes('metadata={"role":"admin","api_key":"<REDACTED>"}'));

    // 2. x-www-form-urlencoded with percent-encoded JSON parameter value
    const encodedJsonForm =
      'client_secret=cs_super_secret&metadata=%7B%22role%22%3A%22admin%22%2C%22api_key%22%3A%22nested_secret%22%7D&password=MyPassword123';
    const encodedJsonFormMasked = redactSensitiveBody(encodedJsonForm);
    assert.equal(encodedJsonFormMasked.includes('cs_super_secret'), false);
    assert.equal(encodedJsonFormMasked.includes('nested_secret'), false);
    assert.equal(encodedJsonFormMasked.includes('MyPassword123'), false);
    const encodedParams = new URLSearchParams(encodedJsonFormMasked);
    assert.equal(encodedParams.get('client_secret'), '<REDACTED>');
    assert.equal(encodedParams.get('password'), '<REDACTED>');
    assert.deepEqual(JSON.parse(encodedParams.get('metadata') || '{}'), {
      role: 'admin',
      api_key: '<REDACTED>',
    });

    // 3. Unquoted multi-word sensitive value in malformed JSON draft
    const unquotedBearer = '{"authorization": Bearer eyJ12345.secret.sig, "ok": true}';
    const unquotedBearerMasked = redactSensitiveBody(unquotedBearer);
    assert.equal(unquotedBearerMasked.includes('Bearer'), false);
    assert.equal(unquotedBearerMasked.includes('eyJ12345'), false);
    assert.equal(unquotedBearerMasked.includes('secret.sig'), false);
    assert.equal(unquotedBearerMasked, '{"authorization": "<REDACTED>", "ok": true}');

    // 4. Single-quoted multi-word sensitive value (including escapes & punctuation)
    const singleQuoted = `{"secret": 'my multi word secret', "ok": true}`;
    const singleQuotedMasked = redactSensitiveBody(singleQuoted);
    assert.equal(singleQuotedMasked.includes('my multi word secret'), false);
    assert.equal(singleQuotedMasked, '{"secret": "<REDACTED>", "ok": true}');

    const singleQuotedEscaped = `{"secret": 'it\\'s a, {tricky} secret', "ok": true}`;
    const singleQuotedEscapedMasked = redactSensitiveBody(singleQuotedEscaped);
    assert.equal(singleQuotedEscapedMasked.includes('tricky'), false);
    assert.equal(singleQuotedEscapedMasked, '{"secret": "<REDACTED>", "ok": true}');
  });

  it('[L-11] redacts sensitive parameters inside URL #hash fragments in redactSensitiveUrl() and snippet generators', () => {
    const redactUrl = snippetsModule.redactSensitiveUrl;

    // 1. OAuth-style fragment parameter list
    assert.equal(
      redactUrl('https://app.example.com/cb#access_token=eyJ_SECRET&state=ok'),
      'https://app.example.com/cb#access_token=<REDACTED>&state=ok'
    );

    // 2. Hash-router URL with query string
    assert.equal(
      redactUrl('https://app.example.com/#/cb?api_key=sk_123&page=1'),
      'https://app.example.com/#/cb?api_key=<REDACTED>&page=1'
    );

    // 3. Fragment secret containing `?` does not leak tail after `?`
    assert.equal(
      redactUrl('https://app.example.com/cb#access_token=eyJ_PART1?part2=leak&state=ok'),
      'https://app.example.com/cb#access_token=<REDACTED>&state=ok'
    );

    // 4. Combined credentials, query string, and hash query string
    assert.equal(
      redactUrl('https://alice:pw@app.example.com/cb?client_secret=cs_1#/cb?api_key=sk_123&page=1'),
      'https://<REDACTED>:<REDACTED>@app.example.com/cb?client_secret=<REDACTED>#/cb?api_key=<REDACTED>&page=1'
    );

    // 5. Plain anchors stay untouched
    assert.equal(redactUrl('https://app.example.com/docs#section-1'), 'https://app.example.com/docs#section-1');
    assert.equal(redactUrl('https://app.example.com/docs#'), 'https://app.example.com/docs#');

    // 6. All three snippet generators redact fragment secrets when redactSecrets: true
    for (const [label, snippet] of [
      [
        'curl',
        generateCurlSnippet({
          method: 'GET',
          fullUrl: 'https://app.example.com/cb#access_token=eyJ_SECRET&state=ok',
          redactSecrets: true,
        }),
      ],
      [
        'fetch',
        generateFetchSnippet({
          method: 'GET',
          fullUrl: 'https://app.example.com/#/cb?api_key=sk_123&page=1',
          redactSecrets: true,
        }),
      ],
      [
        '@nulweld/http',
        generateNulweldHttpSnippet({
          method: 'GET',
          origin: 'https://app.example.com',
          pathWithQuery: '/#/cb?api_key=sk_123&page=1',
          redactSecrets: true,
        }),
      ],
    ]) {
      assert.equal(snippet.includes('eyJ_SECRET'), false, `${label} must not leak #access_token`);
      assert.equal(snippet.includes('sk_123'), false, `${label} must not leak #/cb?api_key`);
      assert.ok(snippet.includes('<REDACTED>'), `${label} must replace sensitive hash param with <REDACTED>`);
    }
  });

  it('[L-13] drops prototype-pollution header keys (__proto__, constructor, prototype) in all snippet generators even when redactSecrets is false', () => {
    const hostileHeaders = JSON.parse(
      '{"__proto__":"evil-proto","constructor":"evil-ctor","prototype":"evil-prototype","X-Safe":"visible-val"}'
    );
    const nullProtoHostile = Object.assign(Object.create(null), {
      __proto__: 'evil-proto',
      constructor: 'evil-ctor',
      prototype: 'evil-prototype',
      'X-Safe': 'visible-val',
    });

    for (const headers of [hostileHeaders, nullProtoHostile]) {
      for (const redactSecrets of [false, true]) {
        const snippets = [
          [
            '@nulweld/http',
            generateNulweldHttpSnippet({
              method: 'GET',
              pathWithQuery: '/api/items',
              origin: 'https://api.example.com',
              headers,
              redactSecrets,
            }),
          ],
          [
            'fetch',
            generateFetchSnippet({
              method: 'GET',
              fullUrl: 'https://api.example.com/api/items',
              headers,
              redactSecrets,
            }),
          ],
          [
            'curl',
            generateCurlSnippet({
              method: 'GET',
              fullUrl: 'https://api.example.com/api/items',
              headers,
              redactSecrets,
            }),
          ],
        ];

        for (const [label, snippet] of snippets) {
          assert.equal(snippet.includes('__proto__'), false, `${label} (redactSecrets=${redactSecrets}) must drop __proto__`);
          assert.equal(snippet.includes('constructor'), false, `${label} (redactSecrets=${redactSecrets}) must drop constructor`);
          assert.equal(snippet.includes('prototype'), false, `${label} (redactSecrets=${redactSecrets}) must drop prototype`);
          assert.equal(snippet.includes('evil-proto'), false);
          assert.equal(snippet.includes('evil-ctor'), false);
          assert.equal(snippet.includes('evil-prototype'), false);
          assert.ok(snippet.includes('X-Safe'), `${label} must preserve benign headers`);
          assert.ok(snippet.includes('visible-val'), `${label} must preserve benign header values`);
        }
      }
    }
  });
});
