import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import {
  SsrModule,
  WebAppModule,
  compress,
  computeImportMapCspHashes,
  createServer,
  defineController,
  defineModule,
  isCompressibleContentType,
  negotiateEncoding,
  buildSitemapXml,
  buildRobotsTxt,
  route,
} from '../../packages/server/index.js';
import {
  createDemoServer,
  parseServeArgs,
  startDemoServer,
} from '../../scripts/serve-demo.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

describe('@nulweld/server — compress(), SSR htmlAttrs/dedupe, sitemap.xml, robots.txt & ssrCache', () => {
  it('negotiates Brotli and Gzip encodings per RFC 9110 q-values', () => {
    assert.equal(negotiateEncoding('gzip, deflate, br', { brotli: true, gzip: true }), 'br');
    assert.equal(negotiateEncoding('gzip;q=1.0, br;q=0.5', { brotli: true, gzip: true }), 'gzip');
    assert.equal(negotiateEncoding('br;q=0, gzip', { brotli: true, gzip: true }), 'gzip');
    assert.equal(negotiateEncoding('br;q=0, gzip;q=0', { brotli: true, gzip: true }), null);
    assert.equal(negotiateEncoding('identity', { brotli: true, gzip: true }), null);
  });

  it('compresses HTML/JSON with Brotli & Gzip, skips small/binary/SSE payloads, and serves SSR SEO + cached ETag 304', async () => {
    let renderCount = 0;
    const largeText = 'Nulweld Runtime SSR Content '.repeat(120);

    const AppMod = defineModule({
      name: 'SsrSeoTestMod',
      imports: [
        WebAppModule.forRoot({
          mode: 'ssr',
          template:
            '<!doctype html><html lang="en" class="nc-theme-default"><head><title>Fallback</title><meta name="description" content="Fallback desc"><!--ssr-head--></head><body><div id="app"><!--ssr-outlet--></div><!--ssr-state--></body></html>',
          ssrStateMode: 'json',
          ssrHeaders: { 'cache-control': 'public, max-age=0, must-revalidate' },
          ssrCache: { ttlMs: 30_000, maxEntries: 32, varyByCookies: ['nw-theme'] },
          seo: {
            siteUrl: 'https://nulweld.dev',
            sitemap: {
              routes: [
                { path: '/', priority: 1.0, changefreq: 'weekly' },
                { path: '/docs/getting-started', priority: 0.8 },
              ],
            },
            robots: { allow: ['/'], disallow: ['/health/'] },
          },
          render: (ctx) => {
            renderCount++;
            if (ctx.pathname === '/missing') {
              return {
                html: '<h1>404</h1>',
                head: '<title>Not Found</title><meta name="robots" content="noindex" />',
                status: 404,
              };
            }
            const theme = ctx.cookies?.['nw-theme'] === 'default' ? 'nc-theme-default' : 'nc-theme-dark';
            return {
              html: `<main>${largeText}</main>`,
              head: '<title>Real SSR Title</title><meta name="description" content="Real SSR Desc" />',
              htmlAttrs: { lang: 'de', class: theme },
              state: { theme },
            };
          },
        }),
      ],
    });

    const app = await createServer(AppMod, { accessLog: false, shutdownHooks: false, logger: { level: 'silent' }, autoInit: false });
    app.use(compress({ threshold: 256 }));
    await app.init();

    try {
      // 1. Brotli-compressed SSR response with patched <html lang/class> & deduplicated <title>/<meta description>
      const brRes = await app.fetch(new Request('http://127.0.0.1:4500/', { headers: { 'accept-encoding': 'br, gzip' } }));
      assert.equal(brRes.status, 200);
      assert.equal(brRes.headers.get('content-encoding'), 'br');
      assert.match(brRes.headers.get('vary') || '', /Accept-Encoding/i);
      assert.match(brRes.headers.get('vary') || '', /Cookie/i);
      const etag = brRes.headers.get('etag');
      assert.ok(etag && etag.startsWith('W/'));

      const decoded = brotliDecompressSync(Buffer.from(await brRes.arrayBuffer())).toString('utf8');
      assert.ok(decoded.includes('<html lang="de" class="nc-theme-dark">'));
      assert.equal((decoded.match(/<title>/g) || []).length, 1, 'Template fallback <title> must be deduplicated');
      assert.equal((decoded.match(/name="description"/g) || []).length, 1, 'Template fallback description must be deduplicated');
      assert.ok(decoded.includes('<title>Real SSR Title</title>'));
      assert.ok(decoded.includes('type="application/json"'));
      assert.equal(renderCount, 1);

      // 2. Second request hits SSR cache (renderCount stays 1) and honors If-None-Match -> 304
      const res304 = await app.fetch(
        new Request('http://127.0.0.1:4500/', { headers: { 'if-none-match': etag } }),
      );
      assert.equal(res304.status, 304);
      assert.equal(renderCount, 1);

      // 3. Different theme cookie varies cache key and renders light class
      const gzRes = await app.fetch(
        new Request('http://127.0.0.1:4500/', {
          headers: { 'accept-encoding': 'gzip', cookie: 'nw-theme=default' },
        }),
      );
      assert.equal(gzRes.status, 200);
      assert.equal(gzRes.headers.get('content-encoding'), 'gzip');
      const gzHtml = gunzipSync(Buffer.from(await gzRes.arrayBuffer())).toString('utf8');
      assert.ok(gzHtml.includes('class="nc-theme-default"'));
      assert.equal(renderCount, 2);

      // 4. 404 status is preserved and never cached
      const notFoundRes = await app.fetch(new Request('http://127.0.0.1:4500/missing'));
      assert.equal(notFoundRes.status, 404);

      // 5. Built-in /sitemap.xml and /robots.txt
      const smRes = await app.fetch(new Request('http://127.0.0.1:4500/sitemap.xml'));
      assert.equal(smRes.status, 200);
      assert.match(smRes.headers.get('content-type') || '', /application\/xml/);
      const smXml = await smRes.text();
      assert.ok(smXml.includes('<loc>https://nulweld.dev/</loc>'));
      assert.ok(smXml.includes('<loc>https://nulweld.dev/docs/getting-started</loc>'));

      const robRes = await app.fetch(new Request('http://127.0.0.1:4500/robots.txt'));
      assert.equal(robRes.status, 200);
      const robTxt = await robRes.text();
      assert.ok(robTxt.includes('Allow: /'));
      assert.ok(robTxt.includes('Disallow: /health/'));
      assert.ok(robTxt.includes('Sitemap: https://nulweld.dev/sitemap.xml'));

      // Pure builder helpers
      assert.ok(buildSitemapXml('https://example.com', ['/a&b']).includes('&amp;'));
      assert.ok(buildRobotsTxt('https://example.com').includes('Sitemap: https://example.com/sitemap.xml'));
    } finally {
      await app.close();
    }
  });

  it('C-2: packages/server/package.json files list includes compress.js and every re-exported local module', () => {
    const pkgJson = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'packages', 'server', 'package.json'), 'utf8'),
    );
    const indexSrc = fs.readFileSync(path.join(REPO_ROOT, 'packages', 'server', 'index.js'), 'utf8');
    const filesSet = new Set(pkgJson.files);
    assert.ok(filesSet.has('compress.js'), 'compress.js must be included in packages/server/package.json "files"');

    const reExportMatches = [...indexSrc.matchAll(/from\s+['"]\.\/([^'"]+)['"]/g)];
    assert.ok(reExportMatches.length >= 10);
    for (const m of reExportMatches) {
      assert.ok(filesSet.has(m[1]), `Re-exported module "./${m[1]}" must be listed in packages/server/package.json "files"`);
    }
  });

  it('C-3 & M-9: ssrResponseCache isolates Authorization, ctx.responseHeaders (setCookie/Cache-Control/Vary:*), Content-Encoding, non-HTML, and ttlMs<=0', async () => {
    let renderCount = 0;

    const app = await createServer(
      defineModule({
        name: 'SsrCachePrivacyMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            template: '<!doctype html><html><head><!--ssr-head--></head><body><div id="app"><!--ssr-outlet--></div></body></html>',
            ssrHeaders: { 'cache-control': 'public, max-age=0, must-revalidate' },
            ssrCache: { ttlMs: 30_000, maxEntries: 32 },
            render: (ctx) => {
              renderCount++;
              const auth = ctx.getHeader('authorization');
              if (auth) {
                return { html: `<p>SECRET:${auth}:${renderCount}</p>` };
              }
              if (ctx.pathname === '/ctx-cookie') {
                ctx.setCookie('session', `tok-${renderCount}`);
                return { html: `<p>COOKIE_USER:${renderCount}</p>` };
              }
              if (ctx.pathname === '/ctx-private') {
                ctx.setHeader('Cache-Control', 'private, no-store');
                return { html: `<p>PRIVATE_CTX:${renderCount}</p>` };
              }
              if (ctx.pathname === '/ctx-vary-star') {
                ctx.setHeader('Vary', '*');
                return { html: `<p>VARY_STAR_CTX:${renderCount}</p>` };
              }
              if (ctx.pathname === '/res-vary-star') {
                return { html: `<p>VARY_STAR_RES:${renderCount}</p>`, headers: { Vary: 'Accept-Encoding, *' } };
              }
              if (ctx.pathname === '/pre-encoded') {
                return new Response(`PRE_ENCODED:${renderCount}`, {
                  status: 200,
                  headers: { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' },
                });
              }
              if (ctx.pathname === '/non-html') {
                return new Response(JSON.stringify({ renderCount }), {
                  status: 200,
                  headers: { 'content-type': 'application/json; charset=utf-8' },
                });
              }
              return { html: `<p>PUBLIC:${renderCount}</p>` };
            },
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    try {
      // 1. Public request caches normally
      const pub1 = await app.fetch(new Request('http://127.0.0.1:4500/'));
      assert.equal(pub1.status, 200);
      assert.ok((await pub1.text()).includes('PUBLIC:1'));
      assert.equal(renderCount, 1);

      // 2. Authorization request MUST bypass cache lookup AND store, and downgrade public Cache-Control
      const auth1 = await app.fetch(
        new Request('http://127.0.0.1:4500/', { headers: { authorization: 'Bearer user-a-secret' } }),
      );
      assert.equal(auth1.status, 200);
      assert.match(auth1.headers.get('cache-control') || '', /private.*no-store/i);
      assert.ok((await auth1.text()).includes('SECRET:Bearer user-a-secret:2'));
      assert.equal(renderCount, 2);

      // 3. Another Authorization request bypasses cache and never sees user-a's response
      const auth2 = await app.fetch(
        new Request('http://127.0.0.1:4500/', { headers: { authorization: 'Bearer user-b-secret' } }),
      );
      assert.equal(auth2.status, 200);
      assert.ok((await auth2.text()).includes('SECRET:Bearer user-b-secret:3'));
      assert.equal(renderCount, 3);

      // 4. Subsequent unauthenticated request hits clean public cache (renderCount stays 3)
      const pub2 = await app.fetch(new Request('http://127.0.0.1:4500/'));
      const pub2Text = await pub2.text();
      assert.ok(pub2Text.includes('PUBLIC:1'));
      assert.equal(pub2Text.includes('SECRET'), false);
      assert.equal(renderCount, 3);

      // 5. ctx.setCookie() via ctx.responseHeaders prevents caching AND downgrades public Cache-Control
      const ck1 = await app.fetch(new Request('http://127.0.0.1:4500/ctx-cookie'));
      assert.ok((ck1.headers.get('set-cookie') || '').includes('session=tok-4'));
      assert.match(ck1.headers.get('cache-control') || '', /private.*no-store/i);
      assert.ok((await ck1.text()).includes('COOKIE_USER:4'));
      const ck2 = await app.fetch(new Request('http://127.0.0.1:4500/ctx-cookie'));
      assert.ok((await ck2.text()).includes('COOKIE_USER:5'), 'ctx.setCookie() response must never be served from ssrResponseCache');

      // 6. ctx.setHeader('Cache-Control', 'private, no-store') prevents caching
      const pr1 = await app.fetch(new Request('http://127.0.0.1:4500/ctx-private'));
      assert.match(pr1.headers.get('cache-control') || '', /private.*no-store/i);
      assert.ok((await pr1.text()).includes('PRIVATE_CTX:6'));
      const pr2 = await app.fetch(new Request('http://127.0.0.1:4500/ctx-private'));
      assert.ok((await pr2.text()).includes('PRIVATE_CTX:7'));

      // 7. Vary: * via ctx.setHeader OR rendered.headers prevents caching
      const vs1 = await app.fetch(new Request('http://127.0.0.1:4500/ctx-vary-star'));
      assert.ok((await vs1.text()).includes('VARY_STAR_CTX:8'));
      const vs2 = await app.fetch(new Request('http://127.0.0.1:4500/ctx-vary-star'));
      assert.ok((await vs2.text()).includes('VARY_STAR_CTX:9'));

      const rvs1 = await app.fetch(new Request('http://127.0.0.1:4500/res-vary-star'));
      assert.ok((await rvs1.text()).includes('VARY_STAR_RES:10'));
      const rvs2 = await app.fetch(new Request('http://127.0.0.1:4500/res-vary-star'));
      assert.ok((await rvs2.text()).includes('VARY_STAR_RES:11'));

      // 8. Pre-encoded Content-Encoding and non-HTML JSON responses are never stored in ssrResponseCache
      const pe1 = await app.fetch(new Request('http://127.0.0.1:4500/pre-encoded'));
      assert.equal(await pe1.text(), 'PRE_ENCODED:12');
      const pe2 = await app.fetch(new Request('http://127.0.0.1:4500/pre-encoded'));
      assert.equal(await pe2.text(), 'PRE_ENCODED:13');

      const j1 = await app.fetch(new Request('http://127.0.0.1:4500/non-html'));
      assert.deepEqual(await j1.json(), { renderCount: 14 });
      const j2 = await app.fetch(new Request('http://127.0.0.1:4500/non-html'));
      assert.deepEqual(await j2.json(), { renderCount: 15 });
    } finally {
      await app.close();
    }

    // 9. ttlMs <= 0 disables caching cleanly
    let zeroTtlRenders = 0;
    const zeroTtlApp = await createServer(
      defineModule({
        name: 'ZeroTtlCacheMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            ssrHeaders: { 'cache-control': 'public, max-age=60' },
            ssrCache: { ttlMs: 0 },
            render: () => ({ html: `<p>R${++zeroTtlRenders}</p>` }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );
    try {
      assert.ok((await (await zeroTtlApp.fetch('http://127.0.0.1:4500/')).text()).includes('R1'));
      assert.ok((await (await zeroTtlApp.fetch('http://127.0.0.1:4500/')).text()).includes('R2'));
    } finally {
      await zeroTtlApp.close();
    }
  });

  it('H-6: patchHtmlTagAttrs blocks $\' breakout XSS, on*/style/prototype attrs, leading HTML comments, and data-* attribute corruption', async () => {
    const evilAttrs = {
      lang: `en$'" onload=alert(1)`,
      class: 'nc-theme-dark',
      onclick: 'alert(1)',
      ONLOAD: 'alert(2)',
      style: 'background:url(javascript:alert(1))',
      constructor: 'bad',
      prototype: 'bad',
    };
    Object.defineProperty(evilAttrs, '__proto__', { value: 'bad', enumerable: true });

    const app = await createServer(
      defineModule({
        name: 'HtmlAttrHardeningMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            template:
              '<!-- <html lang="fake-comment"> -->\n<!doctype html>\n<html data-lang="keep-fr" data-info="class=keep-val" itemscope lang="en"><head><!--ssr-head--></head><body><div id="app"><!--ssr-outlet--></div></body></html>',
            render: () => ({
              html: '<main>safe</main>',
              htmlAttrs: evilAttrs,
            }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    try {
      const res = await app.fetch(new Request('http://127.0.0.1:4500/'));
      assert.equal(res.status, 200);
      const html = await res.text();

      // Leading HTML comment must be untouched
      assert.ok(html.startsWith('<!-- <html lang="fake-comment"> -->\n<!doctype html>\n'));

      // Extract the real opening <html ...> tag after DOCTYPE
      const realHtmlMatch = /<!doctype html>\n(<html\b[^>]*>)/i.exec(html);
      assert.ok(realHtmlMatch, `Expected real <html> tag in: ${html}`);
      const openTag = realHtmlMatch[1];

      // Existing data-lang, data-info, and boolean itemscope preserved intact
      assert.ok(openTag.includes('data-lang="keep-fr"'), `data-lang corrupted: ${openTag}`);
      assert.ok(openTag.includes('data-info="class=keep-val"'), `data-info corrupted: ${openTag}`);
      assert.ok(/\bitemscope\b/.test(openTag), `boolean itemscope lost: ${openTag}`);

      // $' must NOT expand $& into unescaped quotes (no attribute breakout!)
      assert.ok(openTag.includes('lang="en$&#39;&quot; onload=alert(1)"'), `Unexpected lang escaping: ${openTag}`);
      assert.ok(openTag.includes('class="nc-theme-dark"'), `class not added: ${openTag}`);

      // Forbidden attributes must NEVER appear outside quoted values
      assert.equal(/\bonclick\s*=/i.test(openTag), false, `onclick must be rejected: ${openTag}`);
      assert.equal(/\bstyle\s*=/i.test(openTag), false, `style must be rejected: ${openTag}`);
      assert.equal(/\bconstructor\s*=/i.test(openTag), false, `constructor must be rejected: ${openTag}`);
      assert.equal(/\bprototype\s*=/i.test(openTag), false, `prototype must be rejected: ${openTag}`);
      assert.equal(/\b__proto__\s*=/i.test(openTag), false, `__proto__ must be rejected: ${openTag}`);
      // Exact opening tag match proves no attribute breakout, no forbidden attrs, and preserved data-*/boolean attrs
      assert.equal(
        openTag,
        '<html data-lang="keep-fr" data-info="class=keep-val" itemscope lang="en$&#39;&quot; onload=alert(1)" class="nc-theme-dark">',
      );
    } finally {
      await app.close();
    }
  });

  it('H-7, M-12 & L-5: enforces trustProxy opt-in, origin-scoped SSR cache key, dynamic SEO Cache-Control, and robots.txt CRLF/coercion hardening', async () => {
    const prevSiteUrl = process.env.SITE_URL;
    delete process.env.SITE_URL;

    let untrustedRenders = 0;
    const untrustedApp = await createServer(
      defineModule({
        name: 'UntrustedProxyMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            ssrHeaders: { 'cache-control': 'public, max-age=0, must-revalidate' },
            ssrCache: { ttlMs: 30_000 },
            seo: {
              sitemap: { routes: ['/'] },
              robots: { allow: ['/'] },
            },
            render: (_ctx, meta) => ({
              html: `<p>ORIGIN:${meta?.siteUrl}:${++untrustedRenders}</p>`,
            }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    let trustedRenders = 0;
    const trustedApp = await createServer(
      defineModule({
        name: 'TrustedProxyMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            trustProxy: true,
            ssrHeaders: { 'cache-control': 'public, max-age=0, must-revalidate' },
            ssrCache: { ttlMs: 30_000 },
            seo: {
              sitemap: { routes: ['/'] },
              robots: { allow: ['/'] },
            },
            render: (_ctx, meta) => ({
              html: `<p>TRUSTED:${meta?.siteUrl}:${++trustedRenders}</p>`,
            }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    const staticSeoApp = await createServer(
      defineModule({
        name: 'StaticSeoOriginMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            seo: {
              siteUrl: 'https://nulweld.dev/ignored/subpath',
              sitemap: { routes: ['/'] },
              robots: { allow: ['/'] },
            },
            render: (_ctx, meta) => ({ html: `<p>${meta?.siteUrl}</p>` }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    const badSiteUrlApp = await createServer(
      defineModule({
        name: 'BadSiteUrlMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            seo: {
              siteUrl: 'https://user:pass@evil.example.com',
              sitemap: { routes: ['/'] },
            },
            render: (_ctx, meta) => ({ html: `<p>${meta?.siteUrl}</p>` }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    try {
      // 1. Without trustProxy, X-Forwarded-Proto/Host are IGNORED
      const spoofedHome = await untrustedApp.fetch(
        new Request('http://site-a.test/', {
          headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.attacker.test' },
        }),
      );
      assert.ok((await spoofedHome.text()).includes('ORIGIN:http://site-a.test:1'));

      // 2. Origin is part of buildSsrCacheKey() — site-b.test gets a distinct cache entry
      const siteBHome = await untrustedApp.fetch(new Request('http://site-b.test/'));
      assert.ok((await siteBHome.text()).includes('ORIGIN:http://site-b.test:2'));

      // 3. Dynamic sitemap.xml & robots.txt (no static siteUrl) MUST NOT emit public Cache-Control
      const dynSm = await untrustedApp.fetch(
        new Request('http://site-a.test/sitemap.xml', {
          headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.attacker.test' },
        }),
      );
      assert.equal(dynSm.status, 200);
      assert.equal(dynSm.headers.get('cache-control'), 'private, no-store');
      assert.match(dynSm.headers.get('vary') || '', /Host/i);
      const dynSmXml = await dynSm.text();
      assert.ok(dynSmXml.includes('<loc>http://site-a.test/</loc>'));
      assert.equal(dynSmXml.includes('evil.attacker.test'), false);

      const dynRob = await untrustedApp.fetch(new Request('http://site-a.test/robots.txt'));
      assert.equal(dynRob.status, 200);
      assert.equal(dynRob.headers.get('cache-control'), 'private, no-store');
      assert.match(dynRob.headers.get('vary') || '', /Host/i);
      assert.ok((await dynRob.text()).includes('Sitemap: http://site-a.test/sitemap.xml'));

      // 4. With trustProxy: true, valid X-Forwarded-* headers are honored and validated strictly via new URL()
      const proxiedRes = await trustedApp.fetch(
        new Request('http://127.0.0.1:4500/', {
          headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'docs.nulweld.dev' },
        }),
      );
      assert.ok((await proxiedRes.text()).includes('TRUSTED:https://docs.nulweld.dev:1'));

      // Invalid port / userinfo / bad proto in X-Forwarded-* are rejected safely
      for (const badHeaders of [
        { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.test:99999' },
        { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'user:pass@evil.test' },
        { 'x-forwarded-proto': 'javascript', 'x-forwarded-host': 'evil.test' },
      ]) {
        const badRes = await trustedApp.fetch(new Request('http://127.0.0.1:4500/sitemap.xml', { headers: badHeaders }));
        const xml = await badRes.text();
        assert.ok(xml.includes('<loc>http://127.0.0.1:4500/</loc>'), `Invalid forwarded headers must be rejected: ${xml}`);
      }

      // 5. Static seo.siteUrl normalizes to u.origin and allows public caching on sitemap/robots
      const stSm = await staticSeoApp.fetch(new Request('http://127.0.0.1:4500/sitemap.xml'));
      assert.equal(stSm.headers.get('cache-control'), 'public, max-age=3600');
      assert.ok((await stSm.text()).includes('<loc>https://nulweld.dev/</loc>'));

      // 6. Invalid seo.siteUrl (with userinfo) is rejected cleanly
      const badStatic = await badSiteUrlApp.fetch(new Request('http://safe-local.test/sitemap.xml'));
      const badStaticXml = await badStatic.text();
      assert.ok(badStaticXml.includes('<loc>http://safe-local.test/</loc>'));
      assert.equal(badStaticXml.includes('user:pass'), false);

      // 7. M-12: buildRobotsTxt coerces non-strings, trims sitemap before protocol check, and strips CRLF/control chars
      assert.ok(buildRobotsTxt(/** @type {any} */ (null)).includes('Sitemap: /sitemap.xml'));
      assert.ok(
        buildRobotsTxt('  https://nulweld.dev/  ', { sitemap: '  https://cdn.nulweld.dev/sm.xml  ' }).includes(
          'Sitemap: https://cdn.nulweld.dev/sm.xml',
        ),
      );
      const crlfSafe = buildRobotsTxt('https://nulweld.dev\r\nUser-agent: evil', {
        allow: ['/\r\nDisallow: /secret'],
        disallow: ['/admin\nAllow: /pwn'],
        sitemap: '/sitemap.xml\r\nAllow: /injected',
      });
      const lines = crlfSafe.trim().split('\n');
      assert.equal(lines.some((l) => l.trim() === 'User-agent: evil'), false);
      assert.equal(lines.some((l) => l.trim() === 'Disallow: /secret'), false);
      assert.equal(lines.some((l) => l.trim() === 'Allow: /pwn'), false);
      assert.equal(lines.some((l) => l.trim() === 'Allow: /injected'), false);
    } finally {
      if (prevSiteUrl === undefined) delete process.env.SITE_URL;
      else process.env.SITE_URL = prevSiteUrl;
      await untrustedApp.close();
      await trustedApp.close();
      await staticSeoApp.close();
      await badSiteUrlApp.close();
    }
  });

  it('H-8, M-6 & M-13: hardens compress() for 206/Content-Range, HEAD/304 Vary, streaming & abort, x-gzip, bounded RFC 9110 qvalues, anchored MIME, and weak ETags', async () => {
    // 1. M-13 pure unit checks: x-gzip alias, bounded length/directives, RFC 9110 qvalues, anchored MIME
    assert.equal(negotiateEncoding('x-gzip', { brotli: true, gzip: true }), 'gzip');
    assert.equal(negotiateEncoding('gzip;q=0.2, x-gzip;q=0.9, br;q=0.5', { brotli: true, gzip: true }), 'gzip');
    assert.equal(negotiateEncoding('x-gzip;q=0.9, gzip;q=0.2, br;q=0.5', { brotli: true, gzip: true }), 'gzip');
    assert.equal(negotiateEncoding('br;q=1.5', { brotli: true, gzip: true }), null);
    assert.equal(negotiateEncoding('br;q=-0.5', { brotli: true, gzip: true }), null);
    assert.equal(negotiateEncoding('br;q=0.1234', { brotli: true, gzip: true }), null);
    assert.equal(negotiateEncoding('br;q=NaN, gzip', { brotli: true, gzip: true }), 'gzip');
    assert.equal(negotiateEncoding('gzip,'.repeat(600), { brotli: true, gzip: true }), null); // > 2048 bytes
    assert.equal(negotiateEncoding(`${'foo, '.repeat(35)}br`, { brotli: true, gzip: true }), null); // > 32 directives

    assert.equal(isCompressibleContentType(undefined), false);
    assert.equal(isCompressibleContentType(null), false);
    assert.equal(isCompressibleContentType(''), false);
    assert.equal(isCompressibleContentType('application/vnd.api+json'), true);
    assert.equal(isCompressibleContentType('application/hal+xml; charset=utf-8'), true);
    assert.equal(isCompressibleContentType('image/svg+xml'), true);
    assert.equal(isCompressibleContentType('application/json-evil'), false);
    assert.equal(isCompressibleContentType('image/svg+xml-evil'), false);
    assert.equal(isCompressibleContentType('text/event-stream'), false);
    assert.equal(isCompressibleContentType('image/png'), false);

    // 2. HTTP integration tests for 206, 205, Content-Range, HEAD/304 Vary, w/ ETag, streaming, large body, abort
    let releaseProgressive = null;
    const repeated2k = 'Compressible payload chunk '.repeat(100);
    const large100k = 'Large streaming payload line for zlib streaming test.\n'.repeat(2000); // > 64 KiB

    const CompressCtrl = defineController('/c', {
      setup: () => ({
        partial206: route.get('/partial', () => {
          return new Response(repeated2k, {
            status: 206,
            headers: {
              'content-type': 'text/plain; charset=utf-8',
              'content-range': `bytes 0-${Buffer.byteLength(repeated2k) - 1}/10000`,
            },
          });
        }),
        reset205: route.get('/reset', () => new Response(null, { status: 205, headers: { 'content-type': 'text/plain' } })),
        notMod304: route.get('/not-mod', () => new Response(null, { status: 304, headers: { etag: 'W/"x"' } })),
        notModImg: route.get('/not-mod-img', () => new Response(null, { status: 304, headers: { 'content-type': 'image/png' } })),
        headHtml: route.get('/head-html', () => new Response(repeated2k, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': String(Buffer.byteLength(repeated2k)) },
        })),
        headImg: route.get('/head-img', () => new Response(new Uint8Array(2048), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        })),
        weakLower: route.get('/weak-etag', () => new Response(repeated2k, {
          status: 200,
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'content-length': String(Buffer.byteLength(repeated2k)),
            etag: 'w/"lower-1"',
          },
        })),
        strongEtag: route.get('/strong-etag', () => new Response(repeated2k, {
          status: 200,
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'content-length': String(Buffer.byteLength(repeated2k)),
            etag: '"strong-1"',
          },
        })),
        smallFastPath: route.get('/small', () => new Response('tiny', {
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8', 'content-length': '4' },
        })),
        largeStream: route.get('/large', () => new Response(large100k, {
          status: 200,
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'content-length': String(Buffer.byteLength(large100k)),
            etag: '"big-1"',
          },
        })),
        progressive: route.get('/progressive', () => {
          const enc = new TextEncoder();
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(enc.encode('CHUNK_ONE_'.repeat(40)));
              releaseProgressive = () => {
                controller.enqueue(enc.encode('CHUNK_TWO_'.repeat(40)));
                controller.close();
              };
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          });
        }),
      }),
    });

    const app = await createServer(
      defineModule({
        name: 'CompressHardeningMod',
        controllers: [CompressCtrl],
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            ssrHeaders: { 'cache-control': 'public, max-age=0, must-revalidate' },
            ssrCache: { ttlMs: 30_000, varyByCookies: ['nw-theme'] },
            render: () => ({ html: `<main>${repeated2k}</main>` }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' }, autoInit: false },
    );
    app.use(compress({ threshold: 256 }));
    await app.init();

    try {
      // H-8: 206 Partial Content / Content-Range MUST NOT be compressed
      const r206 = await app.fetch(new Request('http://127.0.0.1:4500/c/partial', { headers: { 'accept-encoding': 'br, gzip' } }));
      assert.equal(r206.status, 206);
      assert.equal(r206.headers.get('content-encoding'), null);
      assert.equal(await r206.text(), repeated2k);

      // H-8: 205 Reset Content untouched
      const r205 = await app.fetch(new Request('http://127.0.0.1:4500/c/reset', { headers: { 'accept-encoding': 'br' } }));
      assert.equal(r205.status, 205);
      assert.equal(r205.headers.get('content-encoding'), null);

      // H-8: 304 without content-type & cached SSR 304 MUST include Vary: Accept-Encoding
      const r304 = await app.fetch(new Request('http://127.0.0.1:4500/c/not-mod', { headers: { 'accept-encoding': 'br' } }));
      assert.equal(r304.status, 304);
      assert.match(r304.headers.get('vary') || '', /Accept-Encoding/i);

      const r304Img = await app.fetch(new Request('http://127.0.0.1:4500/c/not-mod-img', { headers: { 'accept-encoding': 'br' } }));
      assert.equal(r304Img.status, 304);
      assert.equal(r304Img.headers.get('vary'), null);

      // Cached SSR 304 preserves BOTH Cookie and Accept-Encoding in Vary!
      const ssr1 = await app.fetch(new Request('http://127.0.0.1:4500/', { headers: { 'accept-encoding': 'br' } }));
      const ssrEtag = ssr1.headers.get('etag');
      assert.ok(ssrEtag);
      const ssr304 = await app.fetch(
        new Request('http://127.0.0.1:4500/', { headers: { 'accept-encoding': 'br', 'if-none-match': ssrEtag } }),
      );
      assert.equal(ssr304.status, 304);
      assert.match(ssr304.headers.get('vary') || '', /Cookie/i);
      assert.match(ssr304.headers.get('vary') || '', /Accept-Encoding/i);

      // H-8: HEAD on compressible resource emits Vary: Accept-Encoding (without Content-Encoding); binary does not
      const headRes = await app.fetch(new Request('http://127.0.0.1:4500/c/head-html', { method: 'HEAD', headers: { 'accept-encoding': 'br' } }));
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('content-encoding'), null);
      assert.match(headRes.headers.get('vary') || '', /Accept-Encoding/i);

      const headImgRes = await app.fetch(new Request('http://127.0.0.1:4500/c/head-img', { method: 'HEAD', headers: { 'accept-encoding': 'br' } }));
      assert.equal(headImgRes.headers.get('vary'), null);

      // M-13: ETag weakening normalizes lowercase w/ -> W/ instead of W/w/
      const weakRes = await app.fetch(new Request('http://127.0.0.1:4500/c/weak-etag', { headers: { 'accept-encoding': 'gzip' } }));
      assert.equal(weakRes.headers.get('content-encoding'), 'gzip');
      assert.equal(weakRes.headers.get('etag'), 'W/"lower-1"');

      const strongRes = await app.fetch(new Request('http://127.0.0.1:4500/c/strong-etag', { headers: { 'accept-encoding': 'x-gzip' } }));
      assert.equal(strongRes.headers.get('content-encoding'), 'gzip');
      assert.equal(strongRes.headers.get('etag'), 'W/"strong-1"');

      // M-6: Known Content-Length < threshold fast-paths uncompressed with Vary: Accept-Encoding
      const smallRes = await app.fetch(new Request('http://127.0.0.1:4500/c/small', { headers: { 'accept-encoding': 'br' } }));
      assert.equal(smallRes.headers.get('content-encoding'), null);
      assert.match(smallRes.headers.get('vary') || '', /Accept-Encoding/i);
      assert.equal(await smallRes.text(), 'tiny');

      // M-6: Large body (> 64 KiB) streams through zlib (deletes Content-Length, weakens ETag, decompresses intact)
      const largeRes = await app.fetch(new Request('http://127.0.0.1:4500/c/large', { headers: { 'accept-encoding': 'br' } }));
      assert.equal(largeRes.status, 200);
      assert.equal(largeRes.headers.get('content-encoding'), 'br');
      assert.equal(largeRes.headers.get('content-length'), null);
      assert.equal(largeRes.headers.get('etag'), 'W/"big-1"');
      const largeDecoded = brotliDecompressSync(Buffer.from(await largeRes.arrayBuffer())).toString('utf8');
      assert.equal(largeDecoded, large100k);

      // M-6: Progressive stream returns Response headers IMMEDIATELY before stream closes (never buffers full body!)
      const progRes = await app.fetch(new Request('http://127.0.0.1:4500/c/progressive', { headers: { 'accept-encoding': 'gzip' } }));
      assert.equal(progRes.status, 200);
      assert.equal(progRes.headers.get('content-encoding'), 'gzip');
      assert.equal(progRes.headers.get('content-length'), null);
      assert.equal(typeof releaseProgressive, 'function', 'Response must return before progressive stream closes');
      releaseProgressive();
      const progDecoded = gunzipSync(Buffer.from(await progRes.arrayBuffer())).toString('utf8');
      assert.equal(progDecoded, 'CHUNK_ONE_'.repeat(40) + 'CHUNK_TWO_'.repeat(40));

      // M-6: Pre-aborted ctx.signal skips compression cleanly
      const abortedCtrl = new AbortController();
      abortedCtrl.abort(new Error('client gone'));
      const mw = compress({ threshold: 10 });
      const abortedRes = await mw(
        {
          method: 'GET',
          signal: abortedCtrl.signal,
          getHeader: (h) => (h.toLowerCase() === 'accept-encoding' ? 'br' : null),
        },
        async () => new Response(repeated2k, {
          status: 200,
          headers: { 'content-type': 'text/plain', 'content-length': String(Buffer.byteLength(repeated2k)) },
        }),
      );
      assert.equal(abortedRes.headers.get('content-encoding'), null);
      assert.match(abortedRes.headers.get('vary') || '', /Accept-Encoding/i);

      // M-6: Mid-stream ctx.signal abort destroys source + compressor streams cleanly without crashing Node
      const midAbortCtrl = new AbortController();
      let sourceCanceled = false;
      const slowStream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('streaming-chunk-'.repeat(40)));
        },
        cancel() {
          sourceCanceled = true;
        },
      });
      const midRes = await mw(
        {
          method: 'GET',
          signal: midAbortCtrl.signal,
          getHeader: (h) => (h.toLowerCase() === 'accept-encoding' ? 'gzip' : null),
        },
        async () => new Response(slowStream, {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        }),
      );
      assert.equal(midRes.headers.get('content-encoding'), 'gzip');
      const midReader = midRes.body.getReader();
      midAbortCtrl.abort(new Error('mid-stream disconnect'));
      await assert.rejects(async () => {
        while (true) {
          const { done } = await midReader.read();
          if (done) break;
        }
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(sourceCanceled, true, 'Aborting ctx.signal must cancel upstream ReadableStream');
    } finally {
      await app.close();
    }
  });

  it('H-9 & L-4: live index.html swap under NODE_ENV=" PRODUCTION " invalidates templateCache AND ssrResponseCache to match refreshed CSP hash', async () => {
    const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-h9-ssr-swap-'));
    const prevNodeEnv = process.env.NODE_ENV;
    let app = null;
    try {
      process.env.NODE_ENV = ' PRODUCTION ';
      const htmlV1 =
        '<!doctype html><html><head><script type="importmap">{"imports":{"@nulweld/web":"/v1.js"}}</script><!--ssr-head--></head><body><div id="app"><!--ssr-outlet--></div><!--ssr-state--></body></html>\n';
      const htmlV2 =
        '<!doctype html><html><head><script type="importmap">{"imports":{"@nulweld/web":"/v2-brand-new-bundle.js"}}</script><!--ssr-head--></head><body><div id="app"><!--ssr-outlet--></div><!--ssr-state--></body></html>\n';
      const indexPath = path.join(tmpDist, 'index.html');
      fs.writeFileSync(indexPath, htmlV1, 'utf8');

      const ssrDir = path.join(tmpDist, '.ssr');
      fs.mkdirSync(ssrDir, { recursive: true });
      fs.writeFileSync(
        path.join(ssrDir, 'ssr.mjs'),
        `export function render() { return { html: '<main>SSR Live Body</main>', head: '<title>Live</title>', state: { ok: true } }; }\n`,
        'utf8',
      );
      fs.writeFileSync(path.join(ssrDir, 'ssr-manifest.json'), JSON.stringify({ ssrEntry: 'ssr.mjs' }), 'utf8');

      const expectedHashV1 = computeImportMapCspHashes(htmlV1)[0];
      const expectedHashV2 = computeImportMapCspHashes(htmlV2)[0];
      assert.notEqual(expectedHashV1, expectedHashV2);

      const created = await createDemoServer({
        distDir: tmpDist,
        siteUrl: 'https://nulweld.dev',
        accessLog: false,
        shutdownHooks: false,
        logger: { level: 'silent' },
      });
      app = created.app;
      assert.equal(created.mode, 'ssr');

      // 1. First request populates BOTH templateCache AND ssrResponseCache with V1
      const res1 = await app.fetch(new Request('http://127.0.0.1:4500/'));
      assert.equal(res1.status, 200);
      const body1 = await res1.text();
      assert.ok(body1.includes('/v1.js'));
      assert.ok((res1.headers.get('content-security-policy') || '').includes(expectedHashV1));

      // 2. Live deploy swaps index.html on disk WITHOUT restarting the server
      fs.writeFileSync(indexPath, htmlV2, 'utf8');

      // 3. Second request immediately invalidates both templateCache and ssrResponseCache -> V2 HTML + matching V2 CSP hash!
      const res2 = await app.fetch(new Request('http://127.0.0.1:4500/'));
      assert.equal(res2.status, 200);
      const body2 = await res2.text();
      const csp2 = res2.headers.get('content-security-policy') || '';
      assert.ok(body2.includes('/v2-brand-new-bundle.js'), `Expected V2 template HTML, got: ${body2}`);
      assert.equal(body2.includes('/v1.js'), false, 'Stale V1 HTML must not be served from templateCache or ssrResponseCache');
      assert.ok(csp2.includes(expectedHashV2), `Expected V2 CSP hash ${expectedHashV2}, got: ${csp2}`);
      assert.equal(computeImportMapCspHashes(body2)[0], expectedHashV2);
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (app) await app.close();
      fs.rmSync(tmpDist, { recursive: true, force: true });
    }
  });

  it('H-10 & M-9: supports varyByHeaders with case-insensitive values, Vary emission, and collision-proof JSON cache keys', async () => {
    let renderCount = 0;
    const app = await createServer(
      defineModule({
        name: 'VaryByHeadersMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            ssrHeaders: { 'cache-control': 'public, max-age=0, must-revalidate' },
            ssrCache: {
              ttlMs: 30_000,
              varyByCookies: ['a', 'b'],
              varyByHeaders: ['Accept-Language', 'X-Region'],
            },
            render: (ctx) => ({
              html: `<p>R${++renderCount}|lang=${ctx.getHeader('accept-language')}|a=${ctx.cookies.a || ''}|b=${ctx.cookies.b || ''}</p>`,
            }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    try {
      // 1. Different Accept-Language headers partition cache and emit Vary: Cookie, Accept-Language, X-Region
      const rEn = await app.fetch(new Request('http://127.0.0.1:4500/', { headers: { 'accept-language': 'en-US' } }));
      assert.ok((await rEn.text()).includes('R1|lang=en-US'));
      const varyHeader = rEn.headers.get('vary') || '';
      assert.match(varyHeader, /Cookie/i);
      assert.match(varyHeader, /Accept-Language/i);
      assert.match(varyHeader, /X-Region/i);

      // 2. Lowercased header match hits existing cache entry (renderCount stays 1)
      const rEnUpper = await app.fetch(new Request('http://127.0.0.1:4500/', { headers: { 'accept-language': 'EN-US' } }));
      assert.ok((await rEnUpper.text()).includes('R1|lang=en-US'));
      assert.equal(renderCount, 1);

      // 3. Different Accept-Language misses cache and renders fresh
      const rFr = await app.fetch(new Request('http://127.0.0.1:4500/', { headers: { 'accept-language': 'fr-FR' } }));
      assert.ok((await rFr.text()).includes('R2|lang=fr-FR'));
      assert.equal(renderCount, 2);

      // 4. M-9: Cookie values containing '&' / '=' never collide with adjacent cookie boundaries
      const c1 = await app.fetch(new Request('http://127.0.0.1:4500/', { headers: { cookie: 'a=1%26b%3D2' } }));
      assert.ok((await c1.text()).includes('R3|'));
      const c2 = await app.fetch(new Request('http://127.0.0.1:4500/', { headers: { cookie: 'a=1; b=2' } }));
      assert.ok((await c2.text()).includes('R4|'), 'a="1&b=2" must not collide with a="1", b="2"');
    } finally {
      await app.close();
    }
  });

  it('M-8: dedupeTemplateHeadTags skips templates without <!--ssr-head-->, scopes strictly to <head> outside comments, and preserves data-name/data-rel/SVG <title>', async () => {
    // 1. Template WITHOUT <!--ssr-head--> must preserve its fallback <title> and <meta name="description">
    const noPlaceholderApp = await createServer(
      defineModule({
        name: 'NoHeadPlaceholderMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            template:
              '<!doctype html><html><head><title>Keep Fallback Title</title><meta name="description" content="Keep Fallback Desc"></head><body><div id="app"><!--ssr-outlet--></div></body></html>',
            render: () => ({
              html: '<main>Body</main>',
              head: '<title>Unused Head</title><meta name="description" content="Unused Desc" />',
            }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    // 2. Template WITH <!--ssr-head--> deduplicates ONLY real <head> tags outside comments
    const scopedApp = await createServer(
      defineModule({
        name: 'ScopedHeadDedupeMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            template:
              '<!doctype html><html><head><!-- <title>Commented Title</title> --><meta data-name="description" content="custom-data"><link data-rel="canonical" href="/keep-data"><title>Fallback Title</title><meta name="description" content="Fallback Desc"><link rel="canonical" href="https://old.example.com"><!--ssr-head--></head><body><svg><title>Chart SVG Title</title></svg><div id="app"><!--ssr-outlet--></div></body></html>',
            render: () => ({
              html: '<main>Real Body</main>',
              head: '<title>Authoritative Title</title><meta name="description" content="Authoritative Desc" /><link rel="canonical" href="https://new.example.com" />',
            }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    try {
      const noPhHtml = await (await noPlaceholderApp.fetch(new Request('http://127.0.0.1:4500/'))).text();
      assert.ok(noPhHtml.includes('<title>Keep Fallback Title</title>'));
      assert.ok(noPhHtml.includes('content="Keep Fallback Desc"'));

      const scopedHtml = await (await scopedApp.fetch(new Request('http://127.0.0.1:4500/'))).text();
      assert.ok(scopedHtml.includes('<!-- <title>Commented Title</title> -->'), 'Commented <title> must be preserved');
      assert.ok(scopedHtml.includes('<meta data-name="description" content="custom-data">'), 'data-name attr must not be deleted');
      assert.ok(scopedHtml.includes('<link data-rel="canonical" href="/keep-data">'), 'data-rel attr must not be deleted');
      assert.ok(scopedHtml.includes('<svg><title>Chart SVG Title</title></svg>'), 'Body SVG <title> must be preserved');
      assert.equal(scopedHtml.includes('Fallback Title'), false);
      assert.equal(scopedHtml.includes('Fallback Desc'), false);
      assert.equal(scopedHtml.includes('https://old.example.com'), false);
      assert.ok(scopedHtml.includes('<title>Authoritative Title</title>'));
      assert.ok(scopedHtml.includes('content="Authoritative Desc"'));
      assert.ok(scopedHtml.includes('href="https://new.example.com"'));
    } finally {
      await noPlaceholderApp.close();
      await scopedApp.close();
    }
  });

  it('M-10 & M-11: evaluates excludePatterns before SEO, honors robots:false, prefix-aware Sitemap URL, retries transient ssrEntry failures, and rejects whitespace ssrEntry', async () => {
    // M-11: whitespace-only ssrEntry rejected in mode: 'ssr'
    assert.throws(
      () => WebAppModule.forRoot({ mode: 'ssr', ssrEntry: '   ' }),
      TypeError,
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-m10-m11-'));
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<!doctype html><html><body>SPA_OK</body></html>', 'utf8');

    // M-11: mode: 'auto' with whitespace ssrEntry falls back cleanly to SPA mode
    const autoSpaApp = await createServer(
      defineModule({
        name: 'AutoWhitespaceSpaMod',
        imports: [WebAppModule.forRoot({ mode: 'auto', root: tmpDir, ssrEntry: '   ' })],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    // M-10: excludePatterns checked BEFORE /sitemap.xml & /robots.txt
    const excludedSeoApp = await createServer(
      defineModule({
        name: 'ExcludedSeoMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            exclude: ['/sitemap.xml', '/robots.txt'],
            seo: {
              siteUrl: 'https://nulweld.dev',
              sitemap: { routes: ['/'] },
              robots: { allow: ['/'] },
            },
            render: () => ({ html: '<p>ok</p>' }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    // M-10: robots: false disables /robots.txt even when sitemap is enabled; prefix != '/' updates Sitemap: URL
    const noRobotsApp = await createServer(
      defineModule({
        name: 'NoRobotsMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            seo: {
              siteUrl: 'https://nulweld.dev',
              sitemap: { routes: ['/'] },
              robots: false,
            },
            render: () => ({ html: '<p>ok</p>' }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    const prefixedApp = await createServer(
      defineModule({
        name: 'PrefixedSeoMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            prefix: '/docs',
            seo: {
              siteUrl: 'https://nulweld.dev',
              sitemap: { routes: ['/docs/intro'] },
              robots: { allow: ['/docs/'] },
            },
            render: () => ({ html: '<p>docs</p>' }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    // M-10: transient ssrEntry import failure clears cached rejected promise so subsequent request succeeds
    const missingEntryPath = path.join(tmpDir, 'transient-ssr.mjs');
    const retrySsrApp = await createServer(
      defineModule({
        name: 'TransientSsrRetryMod',
        imports: [
          WebAppModule.forRoot({
            mode: 'ssr',
            ssrEntry: missingEntryPath,
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    // Also verify SsrModule honors trustProxy: true/false
    const ssrTrustApp = await createServer(
      defineModule({
        name: 'SsrModTrustProxy',
        imports: [
          SsrModule.forRoot({
            trustProxy: true,
            render: (_ctx, meta) => ({ html: `<p>SSRMOD:${meta?.siteUrl}</p>` }),
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    try {
      const spaRes = await autoSpaApp.fetch(new Request('http://127.0.0.1:4500/'));
      assert.equal(spaRes.status, 200);
      assert.ok((await spaRes.text()).includes('SPA_OK'));

      assert.equal((await excludedSeoApp.fetch(new Request('http://127.0.0.1:4500/sitemap.xml'))).status, 404);
      assert.equal((await excludedSeoApp.fetch(new Request('http://127.0.0.1:4500/robots.txt'))).status, 404);

      assert.equal((await noRobotsApp.fetch(new Request('http://127.0.0.1:4500/sitemap.xml'))).status, 200);
      assert.equal((await noRobotsApp.fetch(new Request('http://127.0.0.1:4500/robots.txt'))).status, 404);

      const prefRob = await prefixedApp.fetch(new Request('http://127.0.0.1:4500/docs/robots.txt'));
      assert.equal(prefRob.status, 200);
      assert.ok((await prefRob.text()).includes('Sitemap: https://nulweld.dev/docs/sitemap.xml'));

      // First request fails with 500 because transient-ssr.mjs does not exist yet
      const firstTry = await retrySsrApp.fetch(new Request('http://127.0.0.1:4500/'));
      assert.equal(firstTry.status, 500);
      // Now materialize the SSR entry file; second request MUST recover and return 200!
      fs.writeFileSync(missingEntryPath, `export function render() { return { html: '<main>RECOVERED</main>' }; }\n`, 'utf8');
      const secondTry = await retrySsrApp.fetch(new Request('http://127.0.0.1:4500/'));
      assert.equal(secondTry.status, 200);
      assert.ok((await secondTry.text()).includes('RECOVERED'));

      // SsrModule trustProxy check
      const ssrTrustRes = await ssrTrustApp.fetch(
        new Request('http://127.0.0.1:4500/', {
          headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'edge.nulweld.dev' },
        }),
      );
      assert.ok((await ssrTrustRes.text()).includes('SSRMOD:https://edge.nulweld.dev'));
    } finally {
      await autoSpaApp.close();
      await excludedSeoApp.close();
      await noRobotsApp.close();
      await prefixedApp.close();
      await retrySsrApp.close();
      await ssrTrustApp.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('M-7, L-6 & H-7 (serve-demo & ecosystem): rejects escaping/symlinked ssrManifest.ssrEntry, validates CLI args strictly, forwards startDemoServer options, and configures ecosystem SITE_URL', async () => {
    // L-6: parseServeArgs --site-url & strict error handling
    const withSite = parseServeArgs(['--port', '4600', '--site-url', 'https://nulweld.dev']);
    assert.equal(withSite.port, '4600');
    assert.equal(withSite.siteUrl, 'https://nulweld.dev');
    assert.equal(parseServeArgs(['--site-url=https://staging.nulweld.dev']).siteUrl, 'https://staging.nulweld.dev');
    assert.throws(() => parseServeArgs(['--bogus']), /Unknown argument: --bogus/);
    assert.throws(() => parseServeArgs(['--port']), /Missing value for --port/);
    assert.throws(() => parseServeArgs(['--port', '--host', '127.0.0.1']), /Missing or invalid value for --port/);
    assert.throws(() => parseServeArgs(['--site-url=']), /Missing value for --site-url/);

    // H-7: ecosystem.config.cjs sets production SITE_URL
    const require = createRequire(import.meta.url);
    const ecoPath = path.join(REPO_ROOT, 'ecosystem.config.cjs');
    delete require.cache[ecoPath];
    const eco = require(ecoPath);
    assert.equal(eco.apps[0].env_production.SITE_URL, 'https://nulweld.dev');

    // M-7: traversal and symlink escape in .ssr/ssr-manifest.json fall back cleanly to SPA mode
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-m7-l6-'));
    let appTraversal = null;
    let appSymlink = null;
    let started = null;
    try {
      const outsideEntry = path.join(tmpBase, 'outside-evil.mjs');
      fs.writeFileSync(outsideEntry, `export function render() { return { html: '<p>ESCAPED</p>' }; }\n`, 'utf8');

      // 1. Lexical traversal (../../outside-evil.mjs) rejected -> SPA fallback
      const distTrav = path.join(tmpBase, 'dist-trav');
      fs.mkdirSync(path.join(distTrav, '.ssr'), { recursive: true });
      fs.writeFileSync(path.join(distTrav, 'index.html'), '<!doctype html><html><body>SPA_SAFE</body></html>', 'utf8');
      fs.writeFileSync(
        path.join(distTrav, '.ssr', 'ssr-manifest.json'),
        JSON.stringify({ ssrEntry: '../../outside-evil.mjs' }),
        'utf8',
      );
      const travSrv = await createDemoServer({
        distDir: distTrav,
        accessLog: false,
        shutdownHooks: false,
        logger: { level: 'silent' },
      });
      appTraversal = travSrv.app;
      assert.equal(travSrv.mode, 'spa', 'Path-traversing ssrEntry must be ignored and fall back to SPA mode');

      // 2. Symlink inside .ssr/ pointing outside .ssr/ rejected via realpathSync -> SPA fallback
      const distSym = path.join(tmpBase, 'dist-sym');
      fs.mkdirSync(path.join(distSym, '.ssr'), { recursive: true });
      fs.writeFileSync(path.join(distSym, 'index.html'), '<!doctype html><html><body>SPA_SYM_SAFE</body></html>', 'utf8');
      const symEntry = path.join(distSym, '.ssr', 'linked.mjs');
      let symCreated = false;
      try {
        fs.symlinkSync(outsideEntry, symEntry);
        symCreated = true;
      } catch {
        symCreated = false;
      }
      if (symCreated) {
        fs.writeFileSync(
          path.join(distSym, '.ssr', 'ssr-manifest.json'),
          JSON.stringify({ ssrEntry: 'linked.mjs' }),
          'utf8',
        );
        const symSrv = await createDemoServer({
          distDir: distSym,
          accessLog: false,
          shutdownHooks: false,
          logger: { level: 'silent' },
        });
        appSymlink = symSrv.app;
        assert.equal(symSrv.mode, 'spa', 'Symlink-escaping ssrEntry must be rejected via realpathSync');
      }

      // 3. L-6: startDemoServer forwards siteUrl, enableHsts, maxAge, drainTimeoutMs, logger
      const distFwd = path.join(tmpBase, 'dist-fwd');
      fs.mkdirSync(path.join(distFwd, '.ssr'), { recursive: true });
      fs.writeFileSync(
        path.join(distFwd, 'index.html'),
        '<!doctype html><html><head><!--ssr-head--></head><body><div id="app"><!--ssr-outlet--></div></body></html>',
        'utf8',
      );
      fs.writeFileSync(
        path.join(distFwd, '.ssr', 'ssr.mjs'),
        `export function render(_ctx, meta) { return { html: '<p>SITE:' + meta.siteUrl + '</p>' }; }\nexport function getSitemapRoutes() { return ['/']; }\n`,
        'utf8',
      );
      fs.writeFileSync(path.join(distFwd, '.ssr', 'ssr-manifest.json'), JSON.stringify({ ssrEntry: 'ssr.mjs' }), 'utf8');

      started = await startDemoServer({
        distDir: distFwd,
        host: '127.0.0.1',
        port: 0,
        siteUrl: 'https://forwarded.nulweld.dev',
        enableHsts: true,
        maxAge: 7200,
        drainTimeoutMs: 1234,
        logger: { level: 'silent' },
        accessLog: false,
        shutdownHooks: false,
        silent: true,
      });
      assert.equal(started.app._options.drainTimeoutMs, 1234);
      const res = await fetch(`http://127.0.0.1:${started.info.port}/`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('strict-transport-security') || '', /max-age=31536000/);
      assert.ok((await res.text()).includes('SITE:https://forwarded.nulweld.dev'));
    } finally {
      if (appTraversal) await appTraversal.close();
      if (appSymlink) await appSymlink.close();
      if (started?.app) await started.app.close();
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
