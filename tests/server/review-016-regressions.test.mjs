import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  SsrModule,
  StaticAssetsModule,
  WebAppModule,
  compress,
  computeImportMapCspHashes,
  createServer,
  defineController,
  defineModule,
  mergeCspScriptHashes,
  route,
  securityHeaders,
} from '../../packages/server/index.js';

const STATIC_CSP = "default-src 'self'; script-src 'self'; object-src 'none'";
const REGISTER_URL = new URL('../../packages/server/register.mjs', import.meta.url).href;
const SECURITY_JS_PATH = new URL('../../packages/server/security.js', import.meta.url);
const INDEX_DTS_PATH = new URL('../../packages/server/index.d.ts', import.meta.url);

describe('@nulweld/server — 0.1.6 Review Regression Fixes (H-5, M-10, M-11, L-8, L-9)', () => {
  // ==========================================================================
  // H-5: securityHeaders() must not clobber per-request CSP nonces staged on
  //      ctx.responseHeaders across WebAppModule / SsrModule / StaticAssetsModule
  //      / 404 / ExceptionFilter / Controller in all 4 middleware orders
  // ==========================================================================
  it('H-5: preserves per-request CSP nonces staged on ctx.responseHeaders across all 4 middleware orders, all hosting/error/controller paths, and ssrResponseCache isolation', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-h5-csp-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    fs.writeFileSync(
      path.join(tmpDir, 'index.html'),
      '<!doctype html><html><head><title>H5</title></head><body><!--ssr-outlet--></body></html>',
      'utf8',
    );
    fs.writeFileSync(path.join(tmpDir, 'app.js'), 'console.log("h5-asset");\n', 'utf8');

    const orders = [
      'sec -> nonce-pre',
      'nonce-pre -> sec',
      'sec -> nonce-post',
      'nonce-post -> sec',
    ];

    /**
     * Register `securityHeaders` and `nonceMw` in one of the 4 orders before `app.init()`.
     */
    function wireSecurityAndNonce(app, order, nextNonce, opts = {}) {
      const secMw = securityHeaders({
        contentSecurityPolicy: STATIC_CSP,
        frameOptions: 'DENY',
        referrerPolicy: 'no-referrer',
      });
      const noncePreMw = async (ctx, next) => {
        if (!opts.skipPaths?.includes(ctx.pathname)) {
          ctx.setHeader('Content-Security-Policy', nextNonce());
        }
        return next();
      };
      const noncePostMw = async (ctx, next) => {
        const res = await next();
        if (opts.onPostInspect && res instanceof Response) {
          opts.onPostInspect(res, ctx);
        }
        if (!opts.skipPaths?.includes(ctx.pathname)) {
          ctx.setHeader('Content-Security-Policy', nextNonce());
        }
        return res;
      };

      if (order === 'sec -> nonce-pre') {
        app.use(secMw);
        app.use(noncePreMw);
      } else if (order === 'nonce-pre -> sec') {
        app.use(noncePreMw);
        app.use(secMw);
      } else if (order === 'sec -> nonce-post') {
        app.use(secMw);
        app.use(noncePostMw);
      } else if (order === 'nonce-post -> sec') {
        app.use(noncePostMw);
        if (opts.withCompress) {
          app.use(compress({ threshold: 16 }));
        }
        app.use(secMw);
      }
    }

    const ApiCtrl = defineController('/api', {
      routes: {
        raw: route.get('/raw', () => ({ ok: true })),
        explicit: route.get('/explicit', () => new Response('explicit-body', { status: 200 })),
        boom: route.get('/boom', () => {
          throw new Error('custom-filter-boom');
        }),
        boomPlain: route.get('/boom-plain', () => {
          throw new Error('custom-filter-plain');
        }),
      },
    });

    for (const order of orders) {
      let nonceSeq = 0;
      const nextNonce = () => `default-src 'self'; script-src 'nonce-req-${++nonceSeq}'`;

      // 1. WebAppModule (SSR + ssrCache + static + SEO + 404 + Controller + custom ExceptionFilter)
      let renderCount = 0;
      let postInspectSeen = null;
      const webApp = await createServer(
        defineModule({
          name: `H5WebApp_${order}`,
          imports: [
            WebAppModule.forRoot({
              mode: 'ssr',
              root: tmpDir,
              ssrHeaders: { 'cache-control': 'public, max-age=60' },
              ssrCache: { ttlMs: 30_000 },
              seo: {
                siteUrl: 'https://h5.example.com',
                robots: { allow: ['/'] },
                sitemap: { routes: ['/'] },
              },
              render: () => {
                renderCount++;
                return { html: `<main>${'ssr-content-'.repeat(20)}${renderCount}</main>` };
              },
            }),
          ],
          controllers: [ApiCtrl],
        }),
        { accessLog: false, shutdownHooks: false, logger: { level: 'silent' }, autoInit: false },
      );

      wireSecurityAndNonce(webApp, order, nextNonce, {
        skipPaths: ['/api/fallback-csp'],
        withCompress: order === 'nonce-post -> sec',
        onPostInspect: (res, ctx) => {
          if (ctx.pathname === '/dashboard' && postInspectSeen === null) {
            postInspectSeen = {
              xfo: res.headers.get('x-frame-options'),
              csp: res.headers.get('content-security-policy'),
            };
          }
        },
      });
      webApp.useGlobalFilters((err, ctx) => {
        if (err instanceof Error && err.message === 'custom-filter-boom') {
          return new Response(JSON.stringify({ handled: true, path: ctx.pathname }), {
            status: 418,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (err instanceof Error && err.message === 'custom-filter-plain') {
          return { handled: 'plain', path: ctx.pathname };
        }
        return undefined;
      });
      await webApp.init();

      try {
        // 1a. WebAppModule SSR cold miss -> nonce-1
        const ssr1 = await webApp.fetch('https://h5.example.com/dashboard', {
          headers: { 'accept-encoding': 'gzip' },
        });
        assert.equal(ssr1.status, 200, `[${order}] WebApp SSR cold status`);
        assert.equal(renderCount, 1);
        assert.equal(
          ssr1.headers.get('content-security-policy'),
          "default-src 'self'; script-src 'nonce-req-1'",
          `[${order}] WebApp SSR cold must preserve nonce-1`,
        );
        assert.equal(ssr1.headers.get('x-frame-options'), 'DENY', `[${order}] keeps X-Frame-Options`);
        assert.equal(ssr1.headers.get('referrer-policy'), 'no-referrer', `[${order}] keeps Referrer-Policy`);
        const etag = ssr1.headers.get('etag');
        assert.ok(etag, `[${order}] SSR cached response emits ETag`);

        if (order === 'nonce-post -> sec') {
          assert.equal(postInspectSeen?.xfo, 'DENY', 'outer post-next middleware can inspect X-Frame-Options from securityHeaders');
          assert.equal(postInspectSeen?.csp, STATIC_CSP, 'outer post-next middleware sees static CSP before overriding');
        }

        // 1b. WebAppModule SSR cache HIT -> renderCount stays 1, receives fresh nonce-2 (never leaks nonce-1!)
        const ssr2 = await webApp.fetch('https://h5.example.com/dashboard');
        assert.equal(ssr2.status, 200);
        assert.equal(renderCount, 1, `[${order}] WebApp SSR second request must hit ssrResponseCache`);
        assert.equal(
          ssr2.headers.get('content-security-policy'),
          "default-src 'self'; script-src 'nonce-req-2'",
          `[${order}] WebApp SSR cache hit must preserve fresh nonce-2 without leaking nonce-1`,
        );
        assert.equal(ssr2.headers.get('x-frame-options'), 'DENY');

        // 1c. WebAppModule SSR 304 ETag hit -> receives fresh nonce-3
        const ssr304 = await webApp.fetch('https://h5.example.com/dashboard', {
          headers: { 'if-none-match': etag },
        });
        assert.equal(ssr304.status, 304);
        assert.equal(
          ssr304.headers.get('content-security-policy'),
          "default-src 'self'; script-src 'nonce-req-3'",
          `[${order}] WebApp SSR 304 hit must preserve nonce-3`,
        );
        assert.equal(ssr304.headers.get('x-frame-options'), 'DENY');

        // 1d. WebAppModule static asset -> nonce-4
        const assetRes = await webApp.fetch('https://h5.example.com/app.js');
        assert.equal(assetRes.status, 200);
        assert.equal(
          assetRes.headers.get('content-security-policy'),
          "default-src 'self'; script-src 'nonce-req-4'",
          `[${order}] WebApp static asset must preserve nonce-4`,
        );
        assert.equal(assetRes.headers.get('x-frame-options'), 'DENY');

        // 1e. WebAppModule SEO /robots.txt -> nonce-5
        const robotsRes = await webApp.fetch('https://h5.example.com/robots.txt');
        assert.equal(robotsRes.status, 200);
        assert.equal(
          robotsRes.headers.get('content-security-policy'),
          "default-src 'self'; script-src 'nonce-req-5'",
          `[${order}] WebApp SEO robots.txt must preserve nonce-5`,
        );

        // 1f. Excluded 404 route -> nonce-6
        const notFoundRes = await webApp.fetch('https://h5.example.com/api/missing');
        assert.equal(notFoundRes.status, 404);
        assert.equal(
          notFoundRes.headers.get('content-security-policy'),
          "default-src 'self'; script-src 'nonce-req-6'",
          `[${order}] 404 response must preserve nonce-6`,
        );
        assert.equal(notFoundRes.headers.get('x-frame-options'), 'DENY');

        // 1g. Custom ExceptionFilter returning Response -> nonce-7
        const filterRes = await webApp.fetch('https://h5.example.com/api/boom');
        assert.equal(filterRes.status, 418);
        assert.equal(
          filterRes.headers.get('content-security-policy'),
          "default-src 'self'; script-src 'nonce-req-7'",
          `[${order}] custom ExceptionFilter response must preserve nonce-7`,
        );
        assert.equal(filterRes.headers.get('x-frame-options'), 'DENY');

        // 1g2. Custom ExceptionFilter returning plain object -> nonce-8
        const filterPlainRes = await webApp.fetch('https://h5.example.com/api/boom-plain');
        assert.equal(filterPlainRes.status, 200);
        assert.equal(
          filterPlainRes.headers.get('content-security-policy'),
          "default-src 'self'; script-src 'nonce-req-8'",
          `[${order}] custom ExceptionFilter plain-object response must preserve nonce-8`,
        );
        assert.equal(filterPlainRes.headers.get('x-frame-options'), 'DENY');

        // 1h. Controller raw return -> nonce-9
        const ctrlRaw = await webApp.fetch('https://h5.example.com/api/raw');
        assert.equal(ctrlRaw.status, 200);
        assert.equal(
          ctrlRaw.headers.get('content-security-policy'),
          "default-src 'self'; script-src 'nonce-req-9'",
          `[${order}] Controller raw return must preserve nonce-9`,
        );
        assert.equal(ctrlRaw.headers.get('x-frame-options'), 'DENY');

        // 1i. Controller explicit Response return -> nonce-10
        const ctrlExplicit = await webApp.fetch('https://h5.example.com/api/explicit');
        assert.equal(ctrlExplicit.status, 200);
        assert.equal(
          ctrlExplicit.headers.get('content-security-policy'),
          "default-src 'self'; script-src 'nonce-req-10'",
          `[${order}] Controller explicit Response must preserve nonce-10`,
        );

        // 1j. Route where nonce middleware does NOT set CSP still gets fallback STATIC_CSP
        const fallbackRes = await webApp.fetch('https://h5.example.com/api/fallback-csp');
        assert.equal(fallbackRes.status, 404);
        assert.equal(
          fallbackRes.headers.get('content-security-policy'),
          STATIC_CSP,
          `[${order}] route without per-request CSP must still receive static fallback CSP`,
        );
      } finally {
        await webApp.close();
      }

      // 2. SsrModule (standalone afterRoutes: false AND afterRoutes: true)
      for (const afterRoutes of [false, true]) {
        const ssrApp = await createServer(
          defineModule({
            name: `H5SsrMod_${order}_${afterRoutes}`,
            imports: [
              SsrModule.forRoot({
                afterRoutes,
                render: () => ({ html: '<p>SSR_MOD</p>' }),
              }),
            ],
          }),
          { accessLog: false, shutdownHooks: false, logger: { level: 'silent' }, autoInit: false },
        );
        wireSecurityAndNonce(ssrApp, order, nextNonce);
        await ssrApp.init();
        try {
          const expectedCsp = `default-src 'self'; script-src 'nonce-req-${nonceSeq + 1}'`;
          const res = await ssrApp.fetch('https://h5.example.com/page');
          assert.equal(res.status, 200);
          assert.equal(
            res.headers.get('content-security-policy'),
            expectedCsp,
            `[${order}] SsrModule(afterRoutes=${afterRoutes}) must preserve per-request nonce CSP`,
          );
          assert.equal(res.headers.get('x-frame-options'), 'DENY');
        } finally {
          await ssrApp.close();
        }
      }

      // 3. StaticAssetsModule (exact file + spaFallback)
      const staticApp = await createServer(
        defineModule({
          name: `H5StaticMod_${order}`,
          imports: [
            StaticAssetsModule.forRoot({
              root: tmpDir,
              spaFallback: true,
            }),
          ],
        }),
        { accessLog: false, shutdownHooks: false, logger: { level: 'silent' }, autoInit: false },
      );
      wireSecurityAndNonce(staticApp, order, nextNonce);
      await staticApp.init();
      try {
        const expectedAssetCsp = `default-src 'self'; script-src 'nonce-req-${nonceSeq + 1}'`;
        const assetRes = await staticApp.fetch('https://h5.example.com/app.js');
        assert.equal(assetRes.status, 200);
        assert.equal(
          assetRes.headers.get('content-security-policy'),
          expectedAssetCsp,
          `[${order}] StaticAssetsModule file must preserve per-request nonce CSP`,
        );
        assert.equal(assetRes.headers.get('x-frame-options'), 'DENY');

        const expectedSpaCsp = `default-src 'self'; script-src 'nonce-req-${nonceSeq + 1}'`;
        const spaRes = await staticApp.fetch('https://h5.example.com/orders/42');
        assert.equal(spaRes.status, 200);
        assert.equal(
          spaRes.headers.get('content-security-policy'),
          expectedSpaCsp,
          `[${order}] StaticAssetsModule spaFallback must preserve per-request nonce CSP`,
        );
        assert.equal(spaRes.headers.get('x-frame-options'), 'DENY');
      } finally {
        await staticApp.close();
      }

      // 3b. WebAppModule (SPA mode: exact asset + SPA fallback)
      const webSpaApp = await createServer(
        defineModule({
          name: `H5WebSpaMod_${order}`,
          imports: [
            WebAppModule.forRoot({
              mode: 'spa',
              root: tmpDir,
            }),
          ],
        }),
        { accessLog: false, shutdownHooks: false, logger: { level: 'silent' }, autoInit: false },
      );
      wireSecurityAndNonce(webSpaApp, order, nextNonce);
      await webSpaApp.init();
      try {
        const expectedWebSpaCsp = `default-src 'self'; script-src 'nonce-req-${nonceSeq + 1}'`;
        const spaFallbackRes = await webSpaApp.fetch('https://h5.example.com/customers/7');
        assert.equal(spaFallbackRes.status, 200);
        assert.equal(
          spaFallbackRes.headers.get('content-security-policy'),
          expectedWebSpaCsp,
          `[${order}] WebAppModule(mode=spa) fallback must preserve per-request nonce CSP`,
        );
        assert.equal(spaFallbackRes.headers.get('x-frame-options'), 'DENY');
      } finally {
        await webSpaApp.close();
      }
    }

    // 4. Precedence check: explicit rendered.headers CSP still beats pre-next middleware CSP
    const explicitRenderApp = await createServer(
      defineModule({
        name: 'H5ExplicitRenderPrecedence',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            render: () => ({
              html: '<p>explicit</p>',
              headers: { 'Content-Security-Policy': "default-src 'none'; script-src 'nonce-from-render'" },
            }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' }, autoInit: false },
    );
    explicitRenderApp.use(async (ctx, next) => {
      ctx.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'nonce-from-pre'");
      return next();
    });
    explicitRenderApp.use(securityHeaders({ contentSecurityPolicy: STATIC_CSP }));
    await explicitRenderApp.init();
    try {
      const res = await explicitRenderApp.fetch('https://h5.example.com/explicit-render');
      assert.equal(res.status, 200);
      assert.equal(
        res.headers.get('content-security-policy'),
        "default-src 'none'; script-src 'nonce-from-render'",
        'explicit rendered.headers CSP must take precedence over pre-next middleware CSP',
      );
    } finally {
      await explicitRenderApp.close();
    }
  });

  // ==========================================================================
  // M-10: packages/server/register.mjs primes tsx-compiler.mjs via
  //       preloadDecoratorCompiler() so Node SSR .tsx compilation never falls
  //       back to synchronous createRequire() of decorator-compiler.mjs
  // ==========================================================================
  it('M-10: register.mjs primes tsx-compiler.mjs with preloadDecoratorCompiler() so decorated .tsx SSR does not fall back to CJS createRequire', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-m10-reg-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const tsxFixture = path.join(tmpDir, 'DecoratedWidget.tsx');
    fs.writeFileSync(
      tsxFixture,
      `import { Component, Signal } from '@nulweld/web';

@Component()
export class DecoratedWidget {
  @Signal() label: string = 'primed-ssr-ok';

  render() {
    return <section data-testid="widget">{this.label}</section>;
  }
}
`,
      'utf8',
    );

    const fixtureUrl = pathToFileURL(tsxFixture).href;
    const probeScript = `
      import Module from 'node:module';
      import { h, renderToString } from '@nulweld/web';

      const origLoad = Module._load;
      const cjsDecoratorLoads = [];
      Module._load = function patchedLoad(request, parent, isMain) {
        if (typeof request === 'string' && request.includes('decorator-compiler')) {
          cjsDecoratorLoads.push(request);
          throw new Error('Unexpected CJS createRequire fallback for decorator-compiler: ' + request);
        }
        return origLoad.apply(this, arguments);
      };

      const { DecoratedWidget } = await import(${JSON.stringify(fixtureUrl)});
      const html = renderToString(h(DecoratedWidget, {}));
      process.stdout.write(JSON.stringify({ html, cjsDecoratorLoads }));
    `;

    const stdout = execFileSync(
      process.execPath,
      ['--import', REGISTER_URL, '--input-type=module', '-e', probeScript],
      { encoding: 'utf8', timeout: 15_000 },
    );
    const parsed = JSON.parse(stdout);
    assert.deepEqual(parsed.cjsDecoratorLoads, []);
    assert.ok(
      parsed.html.includes('primed-ssr-ok'),
      `Expected SSR output to contain "primed-ssr-ok", got: ${parsed.html}`,
    );
  });

  // ==========================================================================
  // M-11: computeImportMapCspHashes() normalizes CRLF / CR to LF per
  //       WHATWG HTML §13.2.3.5
  // ==========================================================================
  it('M-11: computeImportMapCspHashes normalizes CRLF and bare CR newlines to LF per WHATWG HTML §13.2.3.5', () => {
    const lfBody = '\n  {\n    "imports": {\n      "@nulweld/web": "/packages/core/index.js"\n    }\n  }\n';
    const crlfBody = lfBody.replace(/\n/g, '\r\n');
    const crBody = lfBody.replace(/\n/g, '\r');
    const mixedBody = '\r\n  {\r    "imports": {\n      "@nulweld/web": "/packages/core/index.js"\r\n    }\r  }\r\n';
    const doubleCrLfBody = '\r\r\n{"imports":{"a":"/a.js"}}\r\n';
    const doubleLfExpectedBody = '\n\n{"imports":{"a":"/a.js"}}\n';

    const expectedHash = `'sha256-${crypto.createHash('sha256').update(lfBody, 'utf8').digest('base64')}'`;

    const lfHashes = computeImportMapCspHashes(`<script type="importmap">${lfBody}</script>`);
    const crlfHashes = computeImportMapCspHashes(`<script type="importmap">${crlfBody}</script>`);
    const crHashes = computeImportMapCspHashes(`<script type="importmap">${crBody}</script>`);
    const mixedHashes = computeImportMapCspHashes(`<script type="importmap">${mixedBody}</script>`);

    assert.deepEqual(lfHashes, [expectedHash]);
    assert.deepEqual(crlfHashes, lfHashes, 'CRLF importmap must produce the exact same SHA-256 hash as LF');
    assert.deepEqual(crHashes, lfHashes, 'bare CR importmap must produce the exact same SHA-256 hash as LF');
    assert.deepEqual(mixedHashes, lfHashes, 'mixed CRLF/CR/LF importmap must produce the exact same SHA-256 hash as LF');

    // Consecutive CR + CRLF normalizes to LF + LF
    assert.deepEqual(
      computeImportMapCspHashes(`<script type="importmap">${doubleCrLfBody}</script>`),
      computeImportMapCspHashes(`<script type="importmap">${doubleLfExpectedBody}</script>`),
    );

    // Duplicate importmaps differing only in CRLF vs LF deduplicate to a single hash
    const dupHashes = computeImportMapCspHashes(
      `<script type="importmap">${lfBody}</script><script type="importmap">${crlfBody}</script>`,
    );
    assert.deepEqual(dupHashes, [expectedHash]);
  });

  // ==========================================================================
  // L-8: mergeCspScriptHashes() updates explicit script-src-elem without
  //      fabricating it when absent
  // ==========================================================================
  it('L-8: mergeCspScriptHashes updates explicit script-src-elem (string & object) without fabricating it when absent', () => {
    const h1 = "'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='";
    const h2 = "'sha256-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB='";

    // 1. String CSP WITH explicit script-src-elem
    const strWithElem = mergeCspScriptHashes(
      "default-src 'self'; script-src 'self'; script-src-elem 'self' https://cdn.example; object-src 'none'",
      [h1, h2],
    );
    assert.equal(
      strWithElem,
      `default-src 'self'; script-src 'self' ${h1} ${h2}; script-src-elem 'self' https://cdn.example ${h1} ${h2}; object-src 'none'`,
    );
    // Idempotent on second call
    assert.equal(mergeCspScriptHashes(strWithElem, [h1, h2]), strWithElem);

    // 2. String CSP with script-src-elem: 'none' and no script-src (inherits default-src for script-src, strips 'none' in script-src-elem)
    const strElemNone = mergeCspScriptHashes("default-src 'self'; script-src-elem 'none'", [h1]);
    assert.equal(strElemNone, `default-src 'self'; script-src-elem ${h1}; script-src 'self' ${h1}`);

    // 3. String CSP with mixed-case SCRIPT-SRC-ELEM and partial deduplication
    const strMixedCase = mergeCspScriptHashes(
      `script-src 'self'; SCRIPT-SRC-ELEM 'self' ${h1}`,
      [h1, h2],
    );
    assert.equal(
      strMixedCase,
      `script-src 'self' ${h1} ${h2}; SCRIPT-SRC-ELEM 'self' ${h1} ${h2}`,
    );

    // 4. String CSP WITHOUT script-src-elem must NOT fabricate it
    const strWithoutElem = mergeCspScriptHashes("default-src 'self'; script-src 'self'", [h1]);
    assert.equal(strWithoutElem.includes('script-src-elem'), false);
    assert.equal(strWithoutElem, `default-src 'self'; script-src 'self' ${h1}`);

    // 5. Object CSP WITH explicit script-src-elem
    const objInput = {
      'default-src': ["'self'"],
      'script-src': ["'self'"],
      'script-src-elem': ["'self'", 'https://cdn.example'],
    };
    const objMerged = mergeCspScriptHashes(objInput, [h1, h2]);
    assert.deepEqual(objMerged['script-src'], ["'self'", h1, h2]);
    assert.deepEqual(objMerged['script-src-elem'], ["'self'", 'https://cdn.example', h1, h2]);
    assert.deepEqual(objInput['script-src-elem'], ["'self'", 'https://cdn.example'], 'must not mutate input object');
    assert.deepEqual(mergeCspScriptHashes(objMerged, [h1, h2]), objMerged, 'object merge is idempotent');

    // 6. Object CSP with script-src-elem: "'none'" and no script-src
    const objElemNone = mergeCspScriptHashes(
      { 'default-src': "'self'", 'script-src-elem': "'none'" },
      [h1],
    );
    assert.deepEqual(objElemNone['script-src'], ["'self'", h1]);
    assert.deepEqual(objElemNone['script-src-elem'], [h1]);

    // 7. Object CSP with disabled script-src-elem: false must NOT enable/fabricate it
    const objElemFalse = mergeCspScriptHashes(
      { 'default-src': ["'self'"], 'script-src-elem': false },
      [h1],
    );
    assert.equal(objElemFalse['script-src-elem'], false);
    assert.deepEqual(objElemFalse['script-src'], ["'self'", h1]);

    // 8. Object CSP WITHOUT script-src-elem must NOT fabricate it
    const objWithoutElem = mergeCspScriptHashes({ 'default-src': ["'self'"] }, [h1]);
    assert.equal('script-src-elem' in objWithoutElem, false);
    assert.deepEqual(objWithoutElem['script-src'], ["'self'", h1]);
  });

  // ==========================================================================
  // L-9: securityHeaders() JSDoc matches runtime & index.d.ts boolean support
  // ==========================================================================
  it('L-9: securityHeaders() JSDoc declares boolean CSP directive values matching runtime and index.d.ts', async () => {
    const securityJs = fs.readFileSync(SECURITY_JS_PATH, 'utf8');
    const indexDts = fs.readFileSync(INDEX_DTS_PATH, 'utf8');
    assert.match(
      securityJs,
      /contentSecurityPolicy\?:\s*string\s*\|\s*Record<string,\s*string\s*\|\s*string\[\]\s*\|\s*boolean>\s*\|\s*false/,
      'security.js JSDoc must include boolean in contentSecurityPolicy Record value union',
    );
    assert.match(
      indexDts,
      /contentSecurityPolicy\?:\s*string\s*\|\s*Record<string,\s*string\s*\|\s*string\[\]\s*\|\s*boolean>\s*\|\s*false/,
      'index.d.ts must match security.js JSDoc for contentSecurityPolicy',
    );

    const mw = securityHeaders({
      contentSecurityPolicy: {
        'default-src': ["'self'"],
        'upgrade-insecure-requests': true,
        'block-all-mixed-content': false,
      },
    });
    const res = await mw(
      { responseHeaders: new Headers() },
      async () => new Response('ok'),
    );
    const csp = res.headers.get('content-security-policy');
    assert.equal(csp, "default-src 'self'; upgrade-insecure-requests");
  });
});
