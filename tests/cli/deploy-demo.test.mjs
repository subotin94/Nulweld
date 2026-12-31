import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildProject } from '../../packages/cli/lib/builder.mjs';
import { computeImportMapCspHashes } from '../../packages/server/index.js';
import {
  DEFAULT_DRAIN_TIMEOUT_MS,
  createDemoServer,
  formatDisplayUrl,
  normalizeCanonicalSiteOrigin,
  parsePort,
  parseServeArgs,
  pickFirstNonEmpty,
  resolveDemoSeoRedirect,
} from '../../scripts/serve-demo.mjs';
import { findDeployConflicts, resolveTargetPort } from '../../scripts/check-pm2-target.mjs';
import {
  SEMVER_RE,
  assertCleanGitWorkingTree,
  assertSafeWindowsShellArgs,
  bumpWorkspaceVersions,
  interpretRegistryVersionCheck,
  parseCliArgs,
  redactSensitiveArgs,
  resolveNpmInvoker,
  validateDistTag,
  validateOtp,
  validatePublishablePackages,
  validateRegistryUrl,
} from '../../scripts/publish-packages.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

function findNativeBash() {
  if (process.platform === 'win32') {
    const candidates = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
    ];
    for (const cand of candidates) {
      if (fs.existsSync(cand)) return cand;
    }
    return null;
  }
  const probe = spawnSync('bash', ['--version'], { encoding: 'utf8' });
  return probe.status === 0 ? 'bash' : null;
}

describe('Production Demo Server (scripts/serve-demo.mjs)', () => {
  it('validates ports and parses CLI arguments cleanly', () => {
    assert.equal(parsePort(undefined), 3004);
    assert.equal(parsePort(''), 3004);
    assert.equal(parsePort('4600'), 4600);
    assert.equal(parsePort('0'), 0);
    assert.throws(() => parsePort('abc'), /Invalid PORT/);
    assert.throws(() => parsePort('70000'), /Invalid PORT/);
    assert.throws(() => parsePort('-1'), /Invalid PORT/);

    const parsed = parseServeArgs(['--port', '4700', '--host=0.0.0.0', '--dir', 'dist/apps/demo']);
    assert.deepEqual(parsed, {
      port: '4700',
      host: '0.0.0.0',
      dir: 'dist/apps/demo',
      help: false,
    });
  });

  it('fails fast when distDir/index.html is missing', async () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-empty-dist-'));
    try {
      await assert.rejects(
        () => createDemoServer({ distDir: emptyDir, accessLog: false, shutdownHooks: false }),
        /Demo production build not found/i,
      );
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it('serves production-built apps/demo with SPA fallback, immutable caching, importmap CSP hash, and health probes', async () => {
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-demo-serve-'));
    let app = null;
    try {
      const built = await buildProject({
        dir: path.join(REPO_ROOT, 'apps', 'demo'),
        out: tmpOut,
        workspaceRoot: REPO_ROOT,
        silent: true,
      });

      const hashedAppPath = built.manifest['/app.js'];
      assert.ok(hashedAppPath && /^\/app\.[a-f0-9]{8}\.js$/.test(hashedAppPath), `Expected hashed /app.js, got ${hashedAppPath}`);

      const created = await createDemoServer({
        distDir: tmpOut,
        accessLog: false,
        shutdownHooks: false,
        enableHsts: true,
        logger: { level: 'silent' },
      });
      app = created.app;
      assert.ok(created.importMapHashes.length >= 1, 'Expected at least one SHA-256 CSP hash for importmap');

      const info = await app.listen({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${info.port}`;

      // 1. Health endpoints
      const liveRes = await fetch(`${base}/health/live`);
      assert.equal(liveRes.status, 200);
      assert.equal(liveRes.headers.get('cache-control'), 'no-store');
      const liveJson = await liveRes.json();
      assert.equal(liveJson.status, 'ok');

      const readyRes = await fetch(`${base}/health/ready`);
      assert.equal(readyRes.status, 200);
      const readyJson = await readyRes.json();
      assert.equal(readyJson.status, 'ok');
      assert.equal(readyJson.checks.assets.status, 'up');

      // 2. Root index.html with security headers & importmap CSP hash
      const rootRes = await fetch(`${base}/`);
      assert.equal(rootRes.status, 200);
      assert.equal(rootRes.headers.get('cache-control'), 'no-cache');
      assert.equal(rootRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(rootRes.headers.get('x-frame-options'), 'SAMEORIGIN');
      assert.match(rootRes.headers.get('strict-transport-security') || '', /max-age=31536000/);
      const csp = rootRes.headers.get('content-security-policy') || '';
      assert.ok(csp.includes(created.importMapHashes[0]), `Expected CSP to include importmap hash ${created.importMapHashes[0]}, got: ${csp}`);
      assert.ok(!/script-src[^;]*'unsafe-inline'/.test(csp), `script-src must not allow unsafe-inline: ${csp}`);
      const rootHtml = await rootRes.text();
      assert.ok(rootHtml.includes('<script type="importmap">'));

      // 3. SPA client-side routes fall back to index.html
      for (const spaRoute of ['/docs', '/docs/getting-started', '/components/nc-button', '/playground']) {
        const spaRes = await fetch(`${base}${spaRoute}`);
        assert.equal(spaRes.status, 200, `Expected SPA fallback 200 for ${spaRoute}`);
        assert.match(spaRes.headers.get('content-type') || '', /text\/html/);
        const body = await spaRes.text();
        assert.ok(body.includes('<div id="app">'));
      }

      // 4. Content-hashed JS asset gets immutable Cache-Control
      const assetRes = await fetch(`${base}${hashedAppPath}`);
      assert.equal(assetRes.status, 200);
      assert.equal(assetRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      assert.match(assetRes.headers.get('content-type') || '', /text\/javascript/);

      // 5. llms.txt served directly
      const llmsRes = await fetch(`${base}/llms.txt`);
      assert.equal(llmsRes.status, 200);
      assert.match(llmsRes.headers.get('content-type') || '', /text\/plain/);

      // 6. Explicit missing file extension returns 404 (not SPA index.html)
      const missingRes = await fetch(`${base}/does-not-exist.js`);
      assert.equal(missingRes.status, 404);

      // 7. Encoded path traversal & dotfile probes are strictly rejected with 403
      //    (Use node:http directly so WHATWG fetch URL normalization does not collapse /%2e%2e client-side.)
      const traversalStatus = await new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port: info.port, path: '/%2e%2e/package.json' }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on('error', reject);
      });
      assert.equal(traversalStatus, 403);

      const dotfileRes = await fetch(`${base}/.env`);
      assert.equal(dotfileRes.status, 403);
    } finally {
      if (app) await app.close();
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it('serves standalone SSR-built apps/demo with Runtime SSR HTML, Dark-default/cookie theme, Brotli/Gzip, sitemap.xml, robots.txt, real 404, and 403 on /.ssr/', async () => {
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-demo-ssr-serve-'));
    let app = null;
    try {
      const built = await buildProject({
        dir: path.join(REPO_ROOT, 'apps', 'demo'),
        out: tmpOut,
        ssrEntry: path.join(REPO_ROOT, 'apps', 'demo', 'ssr.tsx'),
        minify: true,
        workspaceRoot: REPO_ROOT,
        silent: true,
      });
      assert.ok(built.ssrManifestPath && fs.existsSync(built.ssrManifestPath));

      const created = await createDemoServer({
        distDir: tmpOut,
        siteUrl: 'https://nulweld.dev',
        accessLog: false,
        shutdownHooks: false,
        logger: { level: 'silent' },
      });
      app = created.app;
      assert.equal(created.mode, 'ssr');

      // 1. Root SSR renders Dark-default HTML with SEO head + JSON-LD + hydration state
      const homeRes = await app.fetch(new Request('http://127.0.0.1:4500/'));
      assert.equal(homeRes.status, 200);
      const homeHtml = await homeRes.text();
      assert.ok(homeHtml.includes('<html lang="en" class="nc-theme-dark">'));
      assert.ok(homeHtml.includes('Full-Stack Web.'));
      assert.ok(homeHtml.includes('rel="canonical" href="https://nulweld.dev/"'));
      assert.ok(homeHtml.includes('application/ld+json'));
      assert.ok(homeHtml.includes('id="__NULWELD_SSR_STATE__" type="application/json"'));

      // 2. Cookie-synced Light + German SSR renders zero-flash <html lang="de" class="nc-theme-default">
      const deLightRes = await app.fetch(
        new Request('http://127.0.0.1:4500/', { headers: { cookie: 'nw-theme=default; nw-locale=de' } }),
      );
      const deLightHtml = await deLightRes.text();
      assert.ok(deLightHtml.includes('<html lang="de" class="nc-theme-default">'));
      assert.ok(deLightHtml.includes('Null Abhängigkeiten.'));

      // 3. Docs & Components routes render per-route <title> and canonical
      const docRes = await app.fetch(new Request('http://127.0.0.1:4500/docs/getting-started'));
      assert.equal(docRes.status, 200);
      const docHtml = await docRes.text();
      assert.ok(docHtml.includes('<title>Getting Started — Documentation · Nulweld</title>'));

      // 4. Unknown route returns real HTTP 404
      const missingRes = await app.fetch(new Request('http://127.0.0.1:4500/no-such-route'));
      assert.equal(missingRes.status, 404);

      // 5. Brotli compression negotiated automatically
      const brRes = await app.fetch(
        new Request('http://127.0.0.1:4500/', { headers: { 'accept-encoding': 'br, gzip' } }),
      );
      assert.equal(brRes.status, 200);
      assert.equal(brRes.headers.get('content-encoding'), 'br');

      // 6. Auto-served sitemap.xml and robots.txt (deduplicated canonical URLs only)
      const smRes = await app.fetch(new Request('http://127.0.0.1:4500/sitemap.xml'));
      assert.equal(smRes.status, 200);
      const smXml = await smRes.text();
      assert.ok(smXml.includes('<loc>https://nulweld.dev/docs/getting-started</loc>'));
      assert.ok(smXml.includes('<loc>https://nulweld.dev/components/button</loc>'));
      assert.equal(
        smXml.includes('<loc>https://nulweld.dev/docs</loc>'),
        false,
        'sitemap.xml must omit duplicate /docs alias in favor of /docs/getting-started',
      );
      const smLocs = [...smXml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
      assert.equal(smLocs.length, 58, `Expected 58 unique canonical sitemap URLs, got ${smLocs.length}`);

      const robotsRes = await app.fetch(new Request('http://127.0.0.1:4500/robots.txt'));
      assert.equal(robotsRes.status, 200);
      assert.ok((await robotsRes.text()).includes('Sitemap: https://nulweld.dev/sitemap.xml'));

      // 7. Single-hop 301 SEO redirects for /docs, trailing slashes, and /index.html
      const redirectCases = [
        ['/docs', '/docs/getting-started'],
        ['/docs/', '/docs/getting-started'],
        ['/docs/?ref=nav', '/docs/getting-started?ref=nav'],
        ['/index.html', '/'],
        ['/index.html?utm=1', '/?utm=1'],
        ['/index.html/', '/'],
        ['/components/', '/components'],
        ['/components/button/', '/components/button'],
        ['/docs/orm-database/', '/docs/orm-database'],
        ['/playground/?tab=tokens', '/playground?tab=tokens'],
      ];
      for (const [reqPath, expectedLoc] of redirectCases) {
        const redirRes = await app.fetch(new Request(`http://127.0.0.1:4500${reqPath}`));
        assert.equal(redirRes.status, 301, `Expected 301 for ${reqPath}, got ${redirRes.status}`);
        assert.equal(redirRes.headers.get('location'), expectedLoc, `Unexpected Location for ${reqPath}`);
        assert.equal(redirRes.headers.get('x-content-type-options'), 'nosniff');
      }

      // HEAD redirect works with empty body; POST is never redirected
      const headRedir = await app.fetch(new Request('http://127.0.0.1:4500/docs/', { method: 'HEAD' }));
      assert.equal(headRedir.status, 301);
      assert.equal(headRedir.headers.get('location'), '/docs/getting-started');
      const postDocs = await app.fetch(new Request('http://127.0.0.1:4500/docs/', { method: 'POST' }));
      assert.notEqual(postDocs.status, 301);

      // 8. Canonical HTTP Link headers on /llms.txt and /llms-full.txt (200 & 304)
      for (const txtPath of ['/llms.txt', '/llms-full.txt']) {
        const txtRes = await app.fetch(new Request(`http://127.0.0.1:4500${txtPath}`));
        assert.equal(txtRes.status, 200);
        assert.equal(
          txtRes.headers.get('link'),
          `<https://nulweld.dev${txtPath}>; rel="canonical"`,
          `${txtPath} must emit HTTP Link canonical header`,
        );
        const etag = txtRes.headers.get('etag');
        assert.ok(etag, `${txtPath} should provide ETag`);
        const notModRes = await app.fetch(
          new Request(`http://127.0.0.1:4500${txtPath}`, { headers: { 'if-none-match': etag } }),
        );
        assert.equal(notModRes.status, 304);
        assert.equal(
          notModRes.headers.get('link'),
          `<https://nulweld.dev${txtPath}>; rel="canonical"`,
          `${txtPath} 304 must preserve HTTP Link canonical header`,
        );
      }

      // 9. /favicon.ico is served with 200 OK, image/x-icon, and valid multi-res ICO header
      const favRes = await app.fetch(new Request('http://127.0.0.1:4500/favicon.ico'));
      assert.equal(favRes.status, 200);
      assert.match(favRes.headers.get('content-type') || '', /image\/x-icon/);
      const favBuf = new Uint8Array(await favRes.arrayBuffer());
      assert.ok(favBuf.length > 64, 'favicon.ico must be non-empty');
      assert.deepEqual([...favBuf.subarray(0, 6)], [0, 0, 1, 0, 2, 0], 'Expected valid 2-image ICO header');

      // 10. /.ssr/* and dotfiles (with or without trailing slash) are strictly blocked (403 Forbidden)
      const ssrLeakRes = await app.fetch(new Request('http://127.0.0.1:4500/.ssr/ssr.js'));
      assert.equal(ssrLeakRes.status, 403);
      const dotTrailRes = await app.fetch(new Request('http://127.0.0.1:4500/.ssr/'));
      assert.equal(dotTrailRes.status, 403);
      const envTrailRes = await app.fetch(new Request('http://127.0.0.1:4500/.env/'));
      assert.equal(envTrailRes.status, 403);

      // 11. Pure helper unit checks: open-redirect prevention & origin sanitization
      assert.equal(resolveDemoSeoRedirect('//evil.com/', new URL('https://nulweld.dev//evil.com/')), null);
      assert.equal(resolveDemoSeoRedirect('///evil.com/', new URL('https://nulweld.dev///evil.com/')), null);
      assert.equal(resolveDemoSeoRedirect('/%2e%2e/', new URL('https://nulweld.dev/')), null);
      assert.equal(resolveDemoSeoRedirect('/.env/', new URL('https://nulweld.dev/.env/')), null);
      assert.equal(resolveDemoSeoRedirect('/health/', new URL('https://nulweld.dev/health/')), null);
      assert.equal(resolveDemoSeoRedirect('/health/live/', new URL('https://nulweld.dev/health/live/')), null);
      assert.equal(resolveDemoSeoRedirect('/foo%0d%0a/', new URL('https://nulweld.dev/foo%0d%0a/')), null);
      assert.equal(normalizeCanonicalSiteOrigin('https://nulweld.dev/'), 'https://nulweld.dev');
      assert.equal(normalizeCanonicalSiteOrigin('javascript:alert(1)'), null);
      assert.equal(normalizeCanonicalSiteOrigin('https://user:pass@nulweld.dev'), null);
      assert.equal(normalizeCanonicalSiteOrigin('https://nulweld.dev\r\nX-Inject: 1'), null);
    } finally {
      if (app) await app.close();
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it('M-11 & L-5: refreshes CSP importmap hash live on index.html swap, brackets IPv6 URLs, handles empty PORT="", and drains under PM2 kill_timeout', async () => {
    // L-5 pure helpers
    assert.equal(formatDisplayUrl('127.0.0.1', 4500), 'http://127.0.0.1:4500');
    assert.equal(formatDisplayUrl('0.0.0.0', 4500), 'http://127.0.0.1:4500');
    assert.equal(formatDisplayUrl('::', 4500), 'http://[::1]:4500');
    assert.equal(formatDisplayUrl('::1', 4500), 'http://[::1]:4500');
    assert.equal(formatDisplayUrl('[::1]', 4500), 'http://[::1]:4500');
    assert.equal(formatDisplayUrl('fe80::1', 4500), 'http://[fe80::1]:4500');
    assert.equal(parsePort(pickFirstNonEmpty(undefined, '', '   ', '4612'), 4500), 4612);
    assert.equal(DEFAULT_DRAIN_TIMEOUT_MS, 3500);

    const require = createRequire(import.meta.url);
    const eco = require(path.join(REPO_ROOT, 'ecosystem.config.cjs'));
    assert.ok(DEFAULT_DRAIN_TIMEOUT_MS < eco.apps[0].kill_timeout, 'drainTimeoutMs must be strictly less than PM2 kill_timeout');

    // M-11 live CSP importmap hash refresh without server restart
    const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-csp-swap-'));
    let app = null;
    try {
      const htmlV1 =
        '<!doctype html><html><head><script type="importmap">{"imports":{"@nulweld/web":"/v1.js"}}</script></head><body>v1</body></html>\n';
      const htmlV2 =
        '<!doctype html><html><head><script type="importmap">{"imports":{"@nulweld/web":"/v2-updated-bundle.js"}}</script></head><body>v2</body></html>\n';
      const indexPath = path.join(tmpDist, 'index.html');
      fs.writeFileSync(indexPath, htmlV1, 'utf8');

      const expectedHashV1 = computeImportMapCspHashes(htmlV1)[0];
      const expectedHashV2 = computeImportMapCspHashes(htmlV2)[0];
      assert.notEqual(expectedHashV1, expectedHashV2);

      const created = await createDemoServer({
        distDir: tmpDist,
        accessLog: false,
        shutdownHooks: false,
        logger: { level: 'silent' },
      });
      app = created.app;
      assert.equal(app._options.drainTimeoutMs, 3500);

      const info = await app.listen({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${info.port}`;

      const res1 = await fetch(`${base}/`);
      assert.equal(res1.status, 200);
      const csp1 = res1.headers.get('content-security-policy') || '';
      assert.ok(csp1.includes(expectedHashV1), `Expected v1 CSP hash ${expectedHashV1}, got ${csp1}`);

      // Swap index.html on disk WITHOUT restarting the server
      fs.writeFileSync(indexPath, htmlV2, 'utf8');

      const res2 = await fetch(`${base}/`);
      assert.equal(res2.status, 200);
      const csp2 = res2.headers.get('content-security-policy') || '';
      assert.ok(csp2.includes(expectedHashV2), `Expected updated v2 CSP hash ${expectedHashV2}, got ${csp2}`);
      assert.equal(csp2.includes(expectedHashV1), false, 'Stale v1 CSP hash must not persist after index.html swap');
    } finally {
      if (app) await app.close();
      fs.rmSync(tmpDist, { recursive: true, force: true });
    }
  });
});

describe('PM2 Ecosystem & Collision Guard (ecosystem.config.cjs, scripts/check-pm2-target.mjs)', () => {
  it('loads zero-dep ecosystem.config.cjs with inline defaults and process.env overrides', () => {
    const require = createRequire(import.meta.url);
    const ecoPath = path.join(REPO_ROOT, 'ecosystem.config.cjs');
    delete require.cache[ecoPath];
    const defaultEco = require(ecoPath);
    assert.equal(defaultEco.apps.length, 1);
    assert.equal(defaultEco.apps[0].name, 'nulweld-demo');
    assert.equal(defaultEco.apps[0].script, 'scripts/serve-demo.mjs');
    assert.equal(defaultEco.apps[0].env_production.PORT, '3004');
    assert.equal(defaultEco.apps[0].env_production.HOST, '127.0.0.1');
    assert.equal(defaultEco.apps[0].env_production.DEMO_DIST_DIR, 'dist/apps/demo');
    assert.equal(defaultEco.apps[0].env_production.NODE_ENV, 'production');

    // Verify process.env overrides via isolated Node subprocess
    const res = spawnSync(
      process.execPath,
      ['-e', `console.log(JSON.stringify(require(${JSON.stringify(ecoPath)}).apps[0]))`],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PM2_APP_NAME: 'nulweld-staging',
          PORT: '4599',
          HOST: '0.0.0.0',
          NODE_BIN: '/opt/node24/bin/node',
          DISABLE_HSTS: 'true',
        },
        encoding: 'utf8',
      },
    );
    assert.equal(res.status, 0, res.stderr);
    const appCfg = JSON.parse(res.stdout.trim());
    assert.equal(appCfg.name, 'nulweld-staging');
    assert.equal(appCfg.interpreter, '/opt/node24/bin/node');
    assert.equal(appCfg.env_production.PORT, '4599');
    assert.equal(appCfg.env_production.HOST, '0.0.0.0');
    assert.equal(appCfg.env_production.DISABLE_HSTS, 'true');
  });

  it('detects PM2 app-name and port collisions across sibling apps while permitting same-dir redeploys', () => {
    const deployDir = path.join(os.tmpdir(), 'nulweld-deploy-dir');
    const otherDir = path.join(os.tmpdir(), 'sibling-app-prod');
    const target = { name: 'nulweld-demo', env: { PORT: '4500' } };

    // 1. Redeploying the same app from the same directory -> safe
    assert.deepEqual(
      findDeployConflicts(
        target,
        [{ name: 'nulweld-demo', pm2_env: { pm_cwd: deployDir, PORT: '4500' } }],
        deployDir,
      ),
      [],
    );

    // 2. Coexisting with sibling services on ports 3000 and 4300 (plus non-listen DB_PORT) -> safe
    assert.deepEqual(
      findDeployConflicts(
        target,
        [
          { name: 'sibling-api', pm2_env: { pm_cwd: otherDir, PORT: '3000', DB_PORT: '4500' } },
          { name: 'sibling-web', pm2_env: { pm_cwd: otherDir, WEB_PORT: '4300' } },
        ],
        deployDir,
      ),
      [],
    );

    // 3. Same PM2 app name in another directory -> blocked
    const nameConflicts = findDeployConflicts(
      target,
      [{ name: 'nulweld-demo', pm2_env: { pm_cwd: otherDir, PORT: '4501' } }],
      deployDir,
    );
    assert.equal(nameConflicts.length, 1);
    assert.match(nameConflicts[0], /already runs from/i);

    // 4. Port collision with another app (including custom *_PORT env vars) -> blocked
    const portConflicts = findDeployConflicts(
      { name: 'nulweld-demo', env: { PORT: '4300' } },
      [{ name: 'sibling-web', pm2_env: { pm_cwd: otherDir, WEB_PORT: '4300' } }],
      deployDir,
    );
    assert.equal(portConflicts.length, 1);
    assert.match(portConflicts[0], /Port 4300 belongs to/i);

    // 5. Whitespace in app name or invalid port -> blocked
    const badName = findDeployConflicts({ name: 'nulweld demo', env: { PORT: '4500' } }, [], deployDir);
    assert.ok(badName.some((c) => /whitespace/i.test(c)));

    // 6. M-13: Missing/empty pm_cwd is NEVER skipped (blocks both name and port collisions with 'unknown cwd')
    const missingCwdName = findDeployConflicts(
      target,
      [{ name: 'nulweld-demo', pm2_env: { PORT: '4501' } }],
      deployDir,
    );
    assert.equal(missingCwdName.length, 1);
    assert.match(missingCwdName[0], /unknown cwd/i);

    const missingCwdPort = findDeployConflicts(
      target,
      [{ name: 'mystery-app', pm2_env: { pm_cwd: '', PORT: '4500' } }],
      deployDir,
    );
    assert.equal(missingCwdPort.length, 1);
    assert.match(missingCwdPort[0], /Port 4500 belongs to "mystery-app" \(unknown cwd\)/i);

    // 7. M-13: Port 0 and >65535 are strictly rejected
    const zeroPort = findDeployConflicts({ name: 'nulweld-demo', env: { PORT: '0' } }, [], deployDir);
    assert.ok(zeroPort.some((c) => /between 1 and 65535/i.test(c)));
    const highPort = findDeployConflicts({ name: 'nulweld-demo', env: { PORT: '65536' } }, [], deployDir);
    assert.ok(highPort.some((c) => /between 1 and 65535/i.test(c)));

    // 8. M-13: CLI prints resolved targetPort (not undefined) when only NULWELD_DEMO_PORT is set
    assert.equal(resolveTargetPort({ PORT: '', NULWELD_DEMO_PORT: '4567' }), '4567');
    const tmpEcoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-eco-m13-'));
    try {
      const tmpEcoPath = path.join(tmpEcoDir, 'ecosystem.config.cjs');
      fs.writeFileSync(
        tmpEcoPath,
        `module.exports = { apps: [{ name: 'nulweld-demo', env_production: { NULWELD_DEMO_PORT: '4567' } }] };\n`,
        'utf8',
      );
      const cliRes = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, 'scripts', 'check-pm2-target.mjs'), '--ecosystem', tmpEcoPath, '--cwd', deployDir],
        { input: '[]', encoding: 'utf8' },
      );
      assert.equal(cliRes.status, 0, cliRes.stderr);
      assert.equal(cliRes.stdout.trim(), 'nulweld-demo 4567');
    } finally {
      fs.rmSync(tmpEcoDir, { recursive: true, force: true });
    }
  });
});

describe('CI Package Publish Helpers (scripts/publish-packages.mjs)', () => {
  it('parses --skip-existing and --registry CLI flags', () => {
    const opts = parseCliArgs([
      '--publish',
      '--skip-existing',
      '--skip-smoke',
      '--registry',
      'https://registry.npmjs.org/',
    ]);
    assert.equal(opts.publish, true);
    assert.equal(opts.skipExisting, true);
    assert.equal(opts.skipSmoke, true);
    assert.equal(opts.registry, 'https://registry.npmjs.org/');
  });

  it('interprets npm registry version lookups accurately and throws on auth/network errors', () => {
    assert.equal(
      interpretRegistryVersionCheck({ status: 0, stdout: '"0.1.0"\n', stderr: '' }, '@nulweld/web', '0.1.0'),
      true,
    );
    assert.equal(
      interpretRegistryVersionCheck({ status: 0, stdout: '["0.1.0","0.2.0"]', stderr: '' }, '@nulweld/web', '0.2.0'),
      true,
    );
    assert.equal(
      interpretRegistryVersionCheck({ status: 0, stdout: '', stderr: '' }, '@nulweld/web', '0.2.0'),
      false,
    );
    assert.equal(
      interpretRegistryVersionCheck(
        { status: 1, stdout: '', stderr: 'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@nulweld%2fweb' },
        '@nulweld/web',
        '0.1.0',
      ),
      false,
    );
    assert.throws(
      () =>
        interpretRegistryVersionCheck(
          { status: 1, stdout: '', stderr: 'npm error code E401\nnpm error Unable to authenticate' },
          '@nulweld/web',
          '0.1.0',
        ),
      /Failed to query registry/i,
    );
  });

  it('M-3 & M-15: fails closed on unknown/missing/flag-like/unsafe CLI args and resolves npm-cli.js with shell:false', () => {
    // 1. Unknown flags and missing/flag-like values throw (M-15)
    assert.throws(() => parseCliArgs(['--dryrun']), /Unknown argument: --dryrun/);
    assert.throws(() => parseCliArgs(['--publish', '--tag']), /Missing value for --tag/);
    assert.throws(() => parseCliArgs(['--tag', '--skip-existing']), /Invalid or missing value.*--tag/);
    assert.throws(() => parseCliArgs(['--registry', '--publish']), /Invalid or missing value.*--registry/);
    assert.throws(() => parseCliArgs(['--out=']), /Invalid or missing value.*--out/);

    // 2. Strict validation of --tag, --otp, --registry (M-3)
    assert.equal(validateDistTag('latest'), 'latest');
    assert.equal(validateDistTag('next.1_rc-2'), 'next.1_rc-2');
    assert.throws(() => validateDistTag('latest&calc'), /Invalid --tag/);
    assert.throws(() => validateDistTag('bad tag'), /Invalid --tag/);
    assert.throws(() => validateDistTag('-bad'), /Invalid --tag/);

    assert.equal(validateOtp('123456'), '123456');
    assert.equal(validateOtp('12345678'), '12345678');
    assert.throws(() => validateOtp('12345'), /Invalid --otp/);
    assert.throws(() => validateOtp('123456789'), /Invalid --otp/);
    assert.throws(() => validateOtp('123456&whoami'), /Invalid --otp/);

    assert.equal(validateRegistryUrl('https://registry.npmjs.org/'), 'https://registry.npmjs.org/');
    assert.equal(validateRegistryUrl('http://localhost:4873'), 'http://localhost:4873');
    assert.throws(() => validateRegistryUrl('file:///etc/passwd'), /Invalid --registry/);
    assert.throws(() => validateRegistryUrl('https://evil.test/?a=1&b=2'), /Invalid --registry/);
    assert.throws(() => validateRegistryUrl('https://evil.test/ foo'), /Invalid --registry/);
    assert.throws(() => validateRegistryUrl('https://evil.test/%TEMP%'), /Invalid --registry/);
    assert.throws(() => parseCliArgs(['--tag', 'next&calc']), /Invalid --tag/);
    assert.throws(() => parseCliArgs(['--otp', 'abc']), /Invalid --otp/);
    assert.throws(() => parseCliArgs(['--registry', 'https://evil.test/&calc']), /Invalid --registry/);

    // 3. Windows shell metacharacter guard (M-3)
    assert.doesNotThrow(() => assertSafeWindowsShellArgs(['publish', '--tag', 'latest']));
    for (const bad of ['foo&calc', 'a|b', 'a>b', 'a<b', 'a^b', '%TEMP%', '!bang', '"quote"', 'a\nb', 'C:\\Program Files\\x.tgz']) {
      assert.throws(() => assertSafeWindowsShellArgs([bad]), /shell: true/i);
    }

    // 4. resolveNpmInvoker resolves npm_execpath and PATH-adjacent npm-cli.js with shell:false
    const tmpInv = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-npm-invoker-'));
    try {
      const fakeExec = path.join(tmpInv, 'isolated-node', 'node.exe');
      fs.mkdirSync(path.dirname(fakeExec), { recursive: true });
      fs.writeFileSync(fakeExec, '', 'utf8');

      // 4a. npm_execpath pointing to npm-cli.js wins with shell:false
      const customNpmCli = path.join(tmpInv, 'custom', 'npm-cli.js');
      fs.mkdirSync(path.dirname(customNpmCli), { recursive: true });
      fs.writeFileSync(customNpmCli, '// mock npm-cli\n', 'utf8');
      const viaEnv = resolveNpmInvoker({
        env: { npm_execpath: customNpmCli, PATH: '' },
        execPath: fakeExec,
        platform: 'win32',
      });
      assert.equal(viaEnv.useShell, false);
      assert.equal(viaEnv.command, fakeExec);
      assert.deepEqual(viaEnv.prefixArgs, [customNpmCli]);

      // 4b. PATH-adjacent node_modules/npm/bin/npm-cli.js (Volta/Scoop/fnm/nvm-windows)
      const voltaBin = path.join(tmpInv, 'volta', 'bin');
      const voltaNpmCli = path.join(tmpInv, 'volta', 'node_modules', 'npm', 'bin', 'npm-cli.js');
      fs.mkdirSync(voltaBin, { recursive: true });
      fs.mkdirSync(path.dirname(voltaNpmCli), { recursive: true });
      fs.writeFileSync(voltaNpmCli, '// mock volta npm-cli\n', 'utf8');
      const viaPath = resolveNpmInvoker({
        env: { PATH: voltaBin },
        execPath: fakeExec,
        platform: 'win32',
      });
      assert.equal(viaPath.useShell, false);
      assert.equal(viaPath.command, fakeExec);
      assert.deepEqual(viaPath.prefixArgs, [voltaNpmCli]);
    } finally {
      fs.rmSync(tmpInv, { recursive: true, force: true });
    }
  });

  it('M-16: enforces strict SemVer 2.0.0, git cleanliness before --publish (--allow-dirty opt-out), pnpm.overrides check, credential-free registry URLs, and --otp redaction', () => {
    // 1. Strict SemVer 2.0.0 rejects leading zeros, trailing '-', empty identifiers
    for (const valid of ['0.1.0', '1.2.3-rc.1', '1.0.0-0.3.7+build.123']) {
      assert.equal(SEMVER_RE.test(valid), true, `Expected valid SemVer "${valid}"`);
    }
    for (const invalid of ['01.02.03', '1.0.0-', '1.0.0-..1', '1.0.0-01', '1.0.0+']) {
      assert.equal(SEMVER_RE.test(invalid), false, `Expected invalid SemVer "${invalid}" to be rejected`);
      assert.throws(() => bumpWorkspaceVersions(invalid, { rootDir: os.tmpdir(), silent: true }), /Invalid semver/i);
    }

    // 2. Credential-bearing --registry URLs are rejected without echoing secrets
    for (const badReg of ['https://user:secretpass@registry.npmjs.org/', 'https://ghp_secret@registry.npmjs.org/']) {
      assert.throws(
        () => validateRegistryUrl(badReg),
        (err) => {
          assert.match(err.message, /embedded credentials/i);
          assert.equal(err.message.includes('secretpass'), false);
          assert.equal(err.message.includes('ghp_secret'), false);
          return true;
        },
      );
    }

    // 3. --otp redaction in redactSensitiveArgs, validateOtp, and --dry-run output
    assert.deepEqual(
      redactSensitiveArgs(['publish', '--tag', 'latest', '--otp', '123456', '--otp=654321']),
      ['publish', '--tag', 'latest', '--otp', '******', '--otp=******'],
    );
    assert.throws(
      () => validateOtp('98765'),
      (err) => {
        assert.match(err.message, /Invalid --otp/);
        assert.equal(err.message.includes('98765'), false, 'validateOtp must not echo raw OTP');
        return true;
      },
    );
    assert.equal(parseCliArgs(['--publish', '--allow-dirty']).allowDirty, true);

    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-m16-pub-'));
    try {
      // 3b. Dry-run with --otp redacts the OTP value and works even if repo working tree is dirty
      const dryRunRes = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, 'scripts', 'publish-packages.mjs'), '--dry-run', '--skip-smoke', '--otp', '654321', '--out', path.join(tmpOut, 'pack')],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      assert.equal(dryRunRes.status, 0, dryRunRes.stderr);
      assert.ok(dryRunRes.stdout.includes('--otp ******'), 'Dry-run must redact --otp value');
      assert.equal(dryRunRes.stdout.includes('654321'), false, 'Dry-run must never print raw OTP');

      // 4. validatePublishablePackages rejects non-empty pnpm.overrides
      const badPkgDir = path.join(tmpOut, 'pnpm-ov');
      fs.mkdirSync(badPkgDir, { recursive: true });
      fs.writeFileSync(path.join(badPkgDir, 'LICENSE'), 'MIT\n', 'utf8');
      fs.writeFileSync(path.join(badPkgDir, 'README.md'), '# Test\n', 'utf8');
      fs.writeFileSync(
        path.join(badPkgDir, 'package.json'),
        JSON.stringify(
          {
            name: '@nulweld/sample',
            version: '0.1.0',
            license: 'MIT',
            homepage: 'https://nulweld.dev',
            repository: { type: 'git', url: 'https://example.test/repo.git' },
            bugs: { url: 'https://example.test/issues' },
            publishConfig: { access: 'public' },
            engines: { node: '>=24.0.0' },
            pnpm: { overrides: { lodash: '4.17.21' } },
          },
          null,
          2,
        ),
        'utf8',
      );
      const val = validatePublishablePackages([{ name: '@nulweld/sample', outDir: badPkgDir }]);
      assert.equal(val.ok, false);
      assert.ok(val.errors.some((e) => /pnpm\.overrides/.test(e)));

      // 5. assertCleanGitWorkingTree passes on a clean git repo and throws on a dirty git repo
      const gitDir = path.join(tmpOut, 'git-repo');
      fs.mkdirSync(gitDir, { recursive: true });
      const gitInit = spawnSync('git', ['init'], { cwd: gitDir, encoding: 'utf8' });
      if (gitInit.status === 0) {
        spawnSync('git', ['config', 'user.email', 'test@nulweld.dev'], { cwd: gitDir, encoding: 'utf8' });
        spawnSync('git', ['config', 'user.name', 'Nulweld Test'], { cwd: gitDir, encoding: 'utf8' });
        fs.writeFileSync(path.join(gitDir, 'README.md'), '# Clean\n', 'utf8');
        spawnSync('git', ['add', 'README.md'], { cwd: gitDir, encoding: 'utf8' });
        spawnSync('git', ['commit', '-m', 'init'], { cwd: gitDir, encoding: 'utf8' });

        assert.doesNotThrow(() => assertCleanGitWorkingTree(gitDir));

        fs.writeFileSync(path.join(gitDir, 'dirty.txt'), 'untracked\n', 'utf8');
        assert.throws(() => assertCleanGitWorkingTree(gitDir), /dirty git working tree.*--allow-dirty/i);
      }
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });
});

describe('Deploy Script & Azure Pipelines Hardening (H-5, M-2, M-10, M-11, M-14, L-4)', () => {
  it('M-2 & M-14: Azure Pipelines YAML avoids inline $(...) macros in Bash@3 scripts, derives .npmrc scope dynamically, and handles main/PR cleanly', () => {
    const ymlPath = path.join(REPO_ROOT, '.azure-pipelines', 'nulweld-deploy.yml');
    const yml = fs.readFileSync(ymlPath, 'utf8');
    assert.equal(yml.includes('\r\n'), false, '.azure-pipelines/nulweld-deploy.yml must use LF line endings');

    // Extract every Bash@3 `script: |` block and verify ZERO Azure Pipelines $(...) macros appear inside
    const scriptBlocks = [];
    const lines = yml.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\s*)script:\s*\|\s*$/.exec(lines[i]);
      if (!m) continue;
      const baseIndent = m[1].length;
      const body = [];
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j];
        if (line.trim() === '') {
          body.push(line);
          continue;
        }
        const indent = line.length - line.trimStart().length;
        if (indent <= baseIndent) break;
        body.push(line);
      }
      scriptBlocks.push(body.join('\n'));
    }
    assert.ok(scriptBlocks.length >= 6, 'Expected multiple Bash@3 script blocks in pipeline YAML');

    const forbiddenMacros = [
      '$(Build.Reason)',
      '$(Agent.TempDirectory)',
      '$(npmRegistry)',
      '$(demoAppName)',
      '$(demoPort)',
      '$(NPM_TOKEN)',
    ];
    for (const block of scriptBlocks) {
      for (const macro of forbiddenMacros) {
        assert.equal(block.includes(macro), false, `Found forbidden inline macro ${macro} inside Bash@3 script block`);
      }
    }

    // Required env: mappings present
    assert.match(yml, /BUILD_REASON:\s*\$\(Build\.Reason\)/);
    assert.match(yml, /AGENT_TEMP_DIR:\s*\$\(Agent\.TempDirectory\)/);
    assert.match(yml, /NPM_REGISTRY:\s*\$\(npmRegistry\)/);
    assert.match(yml, /PM2_APP_NAME:\s*\$\(demoAppName\)/);
    assert.match(yml, /PORT:\s*\$\(demoPort\)/);

    // No hardcoded npmjs auth scope or unquoted <<EOF heredoc
    assert.equal(yml.includes('//registry.npmjs.org/:_authToken'), false);
    assert.equal(yml.includes('<<EOF'), false);
    assert.match(yml, /printf\s+'registry=%s\\n%s:_authToken=%s\\n'/);

    // M-14: safe default expansion under set -u & no HEAD~1-only diff on main
    assert.match(yml, /\$\{SYSTEM_PULLREQUEST_TARGETBRANCH:-main\}/);
    assert.equal(yml.includes('git rev-parse HEAD~1'), false);

    // Run dynamic auth scope derivation in bash when available
    const bashExe = findNativeBash();
    if (bashExe) {
      const probe = spawnSync(
        bashExe,
        [
          '-c',
          `set -euo pipefail
           for reg in "https://registry.npmjs.org/" "https://pkgs.dev.azure.com/org/_packaging/feed/npm/registry"; do
             no_proto="\${reg#https://}"
             no_proto="\${no_proto#http://}"
             while [[ "$no_proto" == */ ]]; do no_proto="\${no_proto%/}"; done
             printf '%s => //%s/\\n' "$reg" "$no_proto"
           done`,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(probe.status, 0, probe.stderr);
      assert.ok(probe.stdout.includes('https://registry.npmjs.org/ => //registry.npmjs.org/'));
      assert.ok(
        probe.stdout.includes(
          'https://pkgs.dev.azure.com/org/_packaging/feed/npm/registry => //pkgs.dev.azure.com/org/_packaging/feed/npm/registry/',
        ),
      );
    }
  });

  it('H-5, M-10, M-11 & L-4: validates deploy-demo.sh timeout injection, canonical target guards, atomic locking, failed first-deploy pm2 delete, and health timeout/host', () => {
    const deployScript = path.join(REPO_ROOT, 'scripts', 'deploy-demo.sh');
    const src = fs.readFileSync(deployScript, 'utf8');
    assert.equal(src.includes('\r\n'), false, 'scripts/deploy-demo.sh must use LF line endings');
    assert.match(src, /AbortSignal\.timeout\(5000\)/, 'L-4: Node fetch health fallback must enforce timeout');

    const bashExe = findNativeBash();
    if (!bashExe) return;

    // 0. Syntax check with bash -n
    const syntax = spawnSync(bashExe, ['-n', deployScript], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(syntax.status, 0, `deploy-demo.sh bash syntax check failed: ${syntax.stderr}`);

    // 1. H-5: Bash arithmetic injection & non-integer --health-timeout / HEALTH_TIMEOUT_SECONDS rejected immediately
    const tmpH5 = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-h5-proof-'));
    try {
      const proofFile = path.join(tmpH5, 'pwned.txt');
      const proofPosix = proofFile.replace(/\\/g, '/');
      const badTimeouts = [
        { env: { HEALTH_TIMEOUT_SECONDS: `SECONDS[$(touch "${proofPosix}")]` }, args: ['--skip-pull', '--skip-build'] },
        { env: {}, args: ['--health-timeout', `a[$(touch "${proofPosix}")]=0`, '--skip-pull'] },
        { env: {}, args: ['--health-timeout', '30s', '--skip-pull'] },
        { env: {}, args: ['--health-timeout', '0', '--skip-pull'] },
        { env: {}, args: ['--health-timeout=-5', '--skip-pull'] },
      ];
      for (const tc of badTimeouts) {
        const res = spawnSync(bashExe, [deployScript, ...tc.args], {
          cwd: REPO_ROOT,
          env: { ...process.env, ...tc.env },
          encoding: 'utf8',
        });
        assert.notEqual(res.status, 0, `Expected non-zero exit for invalid timeout ${JSON.stringify(tc)}`);
        assert.match(res.stderr, /Invalid --health-timeout/i);
        assert.equal(fs.existsSync(proofFile), false, 'Injected command must NEVER execute');
      }
    } finally {
      fs.rmSync(tmpH5, { recursive: true, force: true });
    }

    // 2. M-10 & M-11 end-to-end bash tests using isolated mock NODE_BIN + mock pm2 in os.tmpdir()
    const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-deploy-sh-'));
    try {
      const mockBinDir = path.join(tmpWork, 'bin');
      const pm2LogPath = path.join(tmpWork, 'pm2.log');
      const targetDir = path.join(tmpWork, 'deploy-target');
      fs.mkdirSync(mockBinDir, { recursive: true });
      fs.mkdirSync(targetDir, { recursive: true });

      // Mock node wrapper that reports v24.0.0 for version checks and delegates real JS execution to process.execPath
      const mockNodeSh = path.join(mockBinDir, 'mock-node.sh');
      const realNodePosix = process.execPath.replace(/\\/g, '/');
      fs.writeFileSync(
        mockNodeSh,
        [
          '#!/usr/bin/env bash',
          'if [ "${1:-}" = "-v" ]; then echo "v24.0.0"; exit 0; fi',
          'if [ "${1:-}" = "-p" ] && [ "${2:-}" = \'process.versions.node.split(".")[0]\' ]; then echo "24"; exit 0; fi',
          `exec "${realNodePosix}" "$@"`,
          '',
        ].join('\n'),
        { mode: 0o755 },
      );

      // Mock pm2 logging all calls
      const mockPm2Sh = path.join(mockBinDir, 'pm2');
      const pm2LogPosix = pm2LogPath.replace(/\\/g, '/');
      fs.writeFileSync(
        mockPm2Sh,
        [
          '#!/usr/bin/env bash',
          `printf '%s\\n' "$*" >> "${pm2LogPosix}"`,
          'case "${1:-}" in',
          '  ping) echo "pong"; exit 0 ;;',
          '  jlist) echo "[]"; exit 0 ;;',
          '  startOrReload|delete|save|logs) exit 0 ;;',
          '  *) exit 0 ;;',
          'esac',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );

      const envWithMocks = {
        ...process.env,
        NODE_BIN: mockNodeSh.replace(/\\/g, '/'),
        PATH: `${mockBinDir}${path.delimiter}${process.env.PATH || ''}`,
      };

      // 2a. M-10: Reject existing subdirectory inside $REPO_ROOT (e.g. `packages`)
      const subDirRes = spawnSync(
        bashExe,
        [deployScript, '--deploy-dir', 'packages', '--skip-pull', '--skip-build'],
        { cwd: REPO_ROOT, env: envWithMocks, encoding: 'utf8' },
      );
      assert.notEqual(subDirRes.status, 0);
      assert.match(subDirRes.stderr, /inside the repository root/i);

      // 2b. M-10: Reject non-existent subdirectory inside $REPO_ROOT without creating it
      const phantomSub = path.join(REPO_ROOT, 'packages', '__m10_should_not_exist__');
      const phantomRes = spawnSync(
        bashExe,
        [deployScript, '--deploy-dir', 'packages/__m10_should_not_exist__', '--skip-pull', '--skip-build'],
        { cwd: REPO_ROOT, env: envWithMocks, encoding: 'utf8' },
      );
      assert.notEqual(phantomRes.status, 0);
      assert.match(phantomRes.stderr, /inside the repository root/i);
      assert.equal(fs.existsSync(phantomSub), false, 'Must not create directories inside REPO_ROOT');

      // 2c. M-10: Symlink pointing to $REPO_ROOT/packages is canonicalized via pwd -P and rejected
      const symlinkTarget = path.join(tmpWork, 'link-to-packages');
      let linkMade = false;
      try {
        fs.symlinkSync(path.join(REPO_ROOT, 'packages'), symlinkTarget, process.platform === 'win32' ? 'junction' : 'dir');
        linkMade = true;
      } catch {}
      if (linkMade) {
        const symRes = spawnSync(
          bashExe,
          [deployScript, '--deploy-dir', symlinkTarget, '--skip-pull', '--skip-build'],
          { cwd: REPO_ROOT, env: envWithMocks, encoding: 'utf8' },
        );
        assert.notEqual(symRes.status, 0);
        assert.match(symRes.stderr, /inside the repository root/i);
      }

      // 2d. M-11 & M-17: Active lock (live PID) blocks concurrent deploy without removing it,
      //     while stale lock (dead PID) is automatically removed and retried cleanly
      const lockDir = path.join(targetDir, '.deploy.lock');
      fs.mkdirSync(lockDir, { recursive: true });
      const holderPidFile = path.join(tmpWork, 'live-holder.pid');
      const liveHolder = spawn(
        bashExe,
        ['-c', `printf '%s\\n' "$$" > "${holderPidFile.replace(/\\/g, '/')}"; sleep 30`],
        { stdio: 'ignore' },
      );
      try {
        const deadline = Date.now() + 3000;
        while (!fs.existsSync(holderPidFile) && Date.now() < deadline) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }
        const livePid = fs.readFileSync(holderPidFile, 'utf8').trim();
        assert.match(livePid, /^[1-9][0-9]*$/);
        fs.writeFileSync(path.join(lockDir, 'pid'), `${livePid}\n`, 'utf8');
        const lockRes = spawnSync(
          bashExe,
          [deployScript, '--deploy-dir', targetDir, '--skip-pull', '--skip-build'],
          { cwd: REPO_ROOT, env: envWithMocks, encoding: 'utf8' },
        );
        assert.notEqual(lockRes.status, 0);
        assert.match(lockRes.stderr, /Another deploy is already in progress/i);
        assert.ok(fs.existsSync(lockDir), 'Contending deploy must NOT delete the active lock directory');
      } finally {
        try {
          liveHolder.kill('SIGKILL');
        } catch {}
        fs.rmSync(lockDir, { recursive: true, force: true });
      }

      // 2d-ii. M-17: Stale lock with dead PID is recovered automatically (warn + remove + re-acquire)
      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(path.join(lockDir, 'pid'), '999999\n', 'utf8');
      const staleRes = spawnSync(
        bashExe,
        [deployScript, '--deploy-dir', targetDir, '--skip-pull', '--skip-build', '--health-timeout', '1'],
        {
          cwd: REPO_ROOT,
          env: { ...envWithMocks, HEALTH_URL: 'http://127.0.0.1:1/health/ready' },
          encoding: 'utf8',
        },
      );
      assert.match(staleRes.stderr, /Removing stale deploy lock \(dead pid 999999\)/i);
      assert.equal(fs.existsSync(lockDir), false, 'EXIT trap must release recovered lock after run');

      // 2d-iii. M-17: `--deploy-dir "tmp-a/tmp-b/../tmp-c"` is rejected BEFORE mkdir -p with zero orphaned dirs in REPO_ROOT
      const orphanRoot = path.join(REPO_ROOT, '__m17_tmp_a__');
      const dotdotRes = spawnSync(
        bashExe,
        [deployScript, '--deploy-dir', '__m17_tmp_a__/__m17_tmp_b__/../__m17_tmp_c__', '--skip-pull', '--skip-build'],
        { cwd: REPO_ROOT, env: envWithMocks, encoding: 'utf8' },
      );
      assert.notEqual(dotdotRes.status, 0);
      assert.match(dotdotRes.stderr, /inside the repository root/i);
      assert.equal(fs.existsSync(orphanRoot), false, 'Must not leave orphaned intermediate directories inside REPO_ROOT');

      // 2e. M-11: Failed first deploy (HAS_BACKUP=0) in an isolated temp repo runs `pm2 delete` and releases lock
      const fakeRepo = path.join(tmpWork, 'fake-repo');
      fs.mkdirSync(path.join(fakeRepo, 'scripts'), { recursive: true });
      fs.mkdirSync(path.join(fakeRepo, 'packages', 'server'), { recursive: true });
      fs.mkdirSync(path.join(fakeRepo, 'packages', 'schema'), { recursive: true });
      fs.mkdirSync(path.join(fakeRepo, 'dist', 'apps', 'demo'), { recursive: true });
      fs.copyFileSync(deployScript, path.join(fakeRepo, 'scripts', 'deploy-demo.sh'));
      fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'check-pm2-target.mjs'), path.join(fakeRepo, 'scripts', 'check-pm2-target.mjs'));
      fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'serve-demo.mjs'), path.join(fakeRepo, 'scripts', 'serve-demo.mjs'));
      fs.copyFileSync(path.join(REPO_ROOT, 'ecosystem.config.cjs'), path.join(fakeRepo, 'ecosystem.config.cjs'));
      fs.writeFileSync(path.join(fakeRepo, 'package.json'), '{"name":"fake-repo","version":"0.1.0"}\n', 'utf8');
      fs.writeFileSync(path.join(fakeRepo, 'nulweld.json'), '{"name":"fake-repo","version":"0.1.0"}\n', 'utf8');
      fs.writeFileSync(path.join(fakeRepo, 'packages', 'server', 'index.js'), 'export {};\n', 'utf8');
      fs.writeFileSync(path.join(fakeRepo, 'packages', 'schema', 'index.js'), 'export {};\n', 'utf8');
      fs.writeFileSync(path.join(fakeRepo, 'dist', 'apps', 'demo', 'index.html'), '<!doctype html><html><body>stub</body></html>\n', 'utf8');

      const firstFailDir = path.join(tmpWork, 'fresh-first-deploy');
      const failRes = spawnSync(
        bashExe,
        [path.join(fakeRepo, 'scripts', 'deploy-demo.sh'), '--deploy-dir', firstFailDir, '--skip-pull', '--skip-build', '--health-timeout', '1'],
        {
          cwd: fakeRepo,
          env: {
            ...envWithMocks,
            // Unreachable closed local port so wait_for_health fails cleanly within 1s
            HEALTH_URL: 'http://127.0.0.1:1/health/ready',
          },
          encoding: 'utf8',
        },
      );
      assert.notEqual(failRes.status, 0);
      assert.match(failRes.stderr, /Removed nulweld-demo after failed first-deploy health check/i);
      const pm2Log = fs.readFileSync(pm2LogPath, 'utf8');
      assert.match(pm2Log, /^delete nulweld-demo$/m, 'Failed first deploy must invoke `pm2 delete nulweld-demo`');
      assert.equal(
        fs.existsSync(path.join(firstFailDir, '.deploy.lock')),
        false,
        'EXIT trap must release .deploy.lock after failed deploy',
      );

      // 2f. M-11 Mode B: Failed first deploy in-place (no existing dist backup) also invokes `pm2 delete`
      fs.writeFileSync(pm2LogPath, '', 'utf8');
      fs.rmSync(path.join(fakeRepo, 'dist', 'apps', 'demo'), { recursive: true, force: true });
      // Create a minimal build stub by passing a fake cli/nulweld.mjs that writes dist/apps/demo/index.html
      fs.mkdirSync(path.join(fakeRepo, 'packages', 'cli'), { recursive: true });
      fs.writeFileSync(
        path.join(fakeRepo, 'packages', 'cli', 'nulweld.mjs'),
        `import fs from 'node:fs'; fs.mkdirSync('dist/apps/demo', { recursive: true }); fs.writeFileSync('dist/apps/demo/index.html', '<html></html>');\n`,
        'utf8',
      );
      const modeBFail = spawnSync(
        bashExe,
        [path.join(fakeRepo, 'scripts', 'deploy-demo.sh'), '--skip-pull', '--health-timeout', '1'],
        {
          cwd: fakeRepo,
          env: {
            ...envWithMocks,
            HEALTH_URL: 'http://127.0.0.1:1/health/ready',
          },
          encoding: 'utf8',
        },
      );
      assert.notEqual(modeBFail.status, 0);
      assert.match(modeBFail.stderr, /Removed nulweld-demo after failed first-deploy health check/i);
      const modeBLog = fs.readFileSync(pm2LogPath, 'utf8');
      assert.match(modeBLog, /^delete nulweld-demo$/m, 'Mode B failed first deploy must invoke `pm2 delete nulweld-demo`');
      assert.equal(
        fs.existsSync(path.join(fakeRepo, '.nulweld-demo-deploy.lock')),
        false,
        'Mode B EXIT trap must release .nulweld-demo-deploy.lock',
      );

      // 2g. L-4: Verify resolve_probe_host helper handles 0.0.0.0, ::, ::1, [::1], and explicit IPs
      const probeHostRes = spawnSync(
        bashExe,
        [
          '-c',
          `set -euo pipefail
           eval "$(sed -n '/^resolve_probe_host()/,/^}/p' '${deployScript.replace(/\\/g, '/')}')"
           printf '%s\\n' "$(resolve_probe_host '0.0.0.0')" "$(resolve_probe_host '::')" "$(resolve_probe_host '::1')" "$(resolve_probe_host '[::1]')" "$(resolve_probe_host '10.0.0.5')"`,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(probeHostRes.status, 0, probeHostRes.stderr);
      assert.deepEqual(probeHostRes.stdout.trim().split(/\r?\n/), ['127.0.0.1', '[::1]', '[::1]', '[::1]', '10.0.0.5']);

      // 6. L-9: Empty or whitespace-only `--deploy-dir` must fail fast instead of falling through to Mode B
      for (const emptyArgs of [
        ['--deploy-dir', '', '--skip-pull', '--skip-build'],
        ['--deploy-dir=', '--skip-pull', '--skip-build'],
        ['--deploy-dir', '   ', '--skip-pull', '--skip-build'],
        ['--deploy-dir=   ', '--skip-pull', '--skip-build'],
      ]) {
        const emptyRes = spawnSync(bashExe, [deployScript, ...emptyArgs], {
          cwd: REPO_ROOT,
          env: envWithMocks,
          encoding: 'utf8',
        });
        assert.notEqual(
          emptyRes.status,
          0,
          `Expected non-zero exit for ${JSON.stringify(emptyArgs)}, got stdout:\n${emptyRes.stdout}`,
        );
        assert.match(
          emptyRes.stderr,
          /--deploy-dir requires a non-empty directory path/i,
          `Unexpected stderr for ${JSON.stringify(emptyArgs)}: ${emptyRes.stderr}`,
        );
      }
    } finally {
      fs.rmSync(tmpWork, { recursive: true, force: true });
    }
  });

  it('GitHub Actions npm Trusted Publishing workflow uses OIDC + provenance safely and matches all 14 package repository URLs', () => {
    const ghYmlPath = path.join(REPO_ROOT, '.github', 'workflows', 'publish-npm.yml');
    const ghYml = fs.readFileSync(ghYmlPath, 'utf8');
    assert.equal(ghYml.includes('\r\n'), false, '.github/workflows/publish-npm.yml must use LF line endings');

    // Uses GitHub-hosted runner, Node 24, OIDC id-token: write, and checks bundled npm >= 11.5.1
    // before falling back to a pinned npm install with --ignore-scripts (M-16: no floating npm@latest)
    assert.match(ghYml, /runs-on:\s*ubuntu-latest/);
    assert.match(ghYml, /node-version:\s*['"]?24['"]?/);
    assert.equal(ghYml.includes('npm@latest'), false, 'M-16: publish-npm.yml must not run unpinned npm@latest');
    assert.match(ghYml, /MIN_NPM_VERSION="11\.5\.1"/);
    assert.match(ghYml, /npm install -g --ignore-scripts "npm@\$\{MIN_NPM_VERSION\}"/);
    assert.match(ghYml, /id-token:\s*write/);
    assert.match(ghYml, /--publish\s+--provenance\s+--skip-existing\s+--skip-smoke/);

    // Valid GitHub Actions glob pattern (not regex `+`)
    assert.match(ghYml, /tags:\s*\n\s*-\s*['"]v\[0-9\]\*\.\[0-9\]\*\.\[0-9\]\*['"]/);

    // Zero static npm tokens or setup-node registry-url .npmrc token scaffolding in active YAML
    const ghActiveYml = ghYml
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    assert.equal(ghActiveYml.includes('NPM_TOKEN'), false, 'Trusted Publishing workflow must not reference NPM_TOKEN');
    assert.equal(ghActiveYml.includes('NODE_AUTH_TOKEN'), false, 'Trusted Publishing workflow must not reference NODE_AUTH_TOKEN');
    assert.equal(ghActiveYml.includes('registry-url:'), false, 'Omit setup-node registry-url so no empty _authToken .npmrc is written');

    // Never interpolate ${{ ... }} directly inside run: shell blocks (prevents workflow injection)
    const runBlocks = [];
    const lines = ghYml.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\s*)run:\s*\|\s*$/.exec(lines[i]);
      if (!m) continue;
      const baseIndent = m[1].length;
      const body = [];
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j];
        if (line.trim() === '') {
          body.push(line);
          continue;
        }
        const indent = line.length - line.trimStart().length;
        if (indent <= baseIndent) break;
        body.push(line);
      }
      runBlocks.push(body.join('\n'));
    }
    assert.ok(runBlocks.length >= 3, 'Expected multi-line run blocks in publish-npm.yml');
    for (const block of runBlocks) {
      assert.equal(block.includes('${{'), false, `Found unsafe inline expression \${{ ... }} inside run: block:\n${block}`);
    }

    // Azure Pipelines defaults publishPackages to false so GitHub Actions owns npm publishing
    const azYml = fs.readFileSync(path.join(REPO_ROOT, '.azure-pipelines', 'nulweld-deploy.yml'), 'utf8');
    assert.match(
      azYml,
      /-\s*name:\s*publishPackages[\s\S]*?default:\s*false/,
      'Azure Pipelines publishPackages parameter should default to false',
    );

    // Every publishable package manifest declares the exact GitHub repository URL expected by provenance
    const expectedRepoUrl = 'git+https://github.com/subotin94/Nulweld.git';
    for (const parent of ['packages', 'npm']) {
      const parentDir = path.join(REPO_ROOT, parent);
      for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const manifestPath = path.join(parentDir, entry.name, 'package.json');
        if (!fs.existsSync(manifestPath)) continue;
        const pkg = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        assert.equal(
          pkg.repository?.url,
          expectedRepoUrl,
          `${pkg.name} repository.url must match ${expectedRepoUrl} for npm provenance`,
        );
      }
    }
  });
});
