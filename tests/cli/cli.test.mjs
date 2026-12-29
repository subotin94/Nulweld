import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  startDevServer,
  buildProject,
  addPackage,
  auditProject,
  resolveSafePath,
  hasUnsafeRawPath,
  extractImportSpecifiers,
} from '../../packages/cli/nulweld.mjs';
import { compileTsx } from '../../packages/cli/tsx-compiler.mjs';
import { HMR_CLIENT_SCRIPT } from '../../packages/cli/lib/constants.mjs';
import { buildAllowedHostnames } from '../../packages/cli/lib/dev-server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_ENTRY = path.resolve(__dirname, '../../packages/cli/nulweld.mjs');

function derTag(tag, content) {
  const len = content.length;
  const lenBuf =
    len < 0x80
      ? Buffer.from([len])
      : len < 0x100
        ? Buffer.from([0x81, len])
        : Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
  return Buffer.concat([Buffer.from([tag]), lenBuf, content]);
}

function generateLocalHttpsCert() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const sigAlg = derTag(
    0x30,
    Buffer.concat([
      Buffer.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]),
      Buffer.from([0x05, 0x00]),
    ]),
  );
  const cn = derTag(
    0x30,
    derTag(0x31, derTag(0x30, Buffer.concat([Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]), derTag(0x0c, Buffer.from('localhost'))]))),
  );
  const validity = derTag(
    0x30,
    Buffer.concat([derTag(0x17, Buffer.from('240101000000Z', 'ascii')), derTag(0x17, Buffer.from('350101000000Z', 'ascii'))]),
  );
  const basicConstraintsExt = derTag(
    0x30,
    Buffer.concat([
      Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x13]),
      Buffer.from([0x01, 0x01, 0xff]),
      derTag(0x04, Buffer.from([0x30, 0x03, 0x01, 0x01, 0xff])),
    ]),
  );
  const sanNames = derTag(
    0x30,
    Buffer.concat([
      derTag(0x82, Buffer.from('localhost', 'ascii')),
      derTag(0x82, Buffer.from('cdn.example.test', 'ascii')),
      derTag(0x87, Buffer.from([127, 0, 0, 1])),
    ]),
  );
  const sanExt = derTag(
    0x30,
    Buffer.concat([Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x11]), derTag(0x04, sanNames)]),
  );
  const extensions = derTag(0xa3, derTag(0x30, Buffer.concat([basicConstraintsExt, sanExt])));
  const tbs = derTag(
    0x30,
    Buffer.concat([
      derTag(0xa0, Buffer.from([0x02, 0x01, 0x02])),
      Buffer.from([0x02, 0x01, 0x01]),
      sigAlg,
      cn,
      validity,
      cn,
      spkiDer,
      extensions,
    ]),
  );
  const sig = crypto.sign('sha256', tbs, privateKey);
  const certDer = derTag(0x30, Buffer.concat([tbs, sigAlg, derTag(0x03, Buffer.concat([Buffer.from([0x00]), sig]))]));
  const b64 = certDer.toString('base64').replace(/(.{64})/g, '$1\n');
  return {
    key: String(privateKey.export({ type: 'pkcs8', format: 'pem' })),
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
  };
}

const tempDirs = [];

function makeTempDir(prefix = 'nulweld-cli-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Uses node:http directly so raw traversal paths like /../secret.txt are sent
 * verbatim without client-side URL normalization.
 */
function rawHttpGet(port, rawPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: rawPath, method: 'GET', headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('CLI security & path-traversal protection', () => {
  it('resolveSafePath rejects .., encoded traversal, backslashes, and null bytes', () => {
    const root = makeTempDir('safe-path-');
    assert.equal(hasUnsafeRawPath('/../secret.txt'), true);
    assert.equal(hasUnsafeRawPath('/%2e%2e/secret.txt'), true);
    assert.equal(hasUnsafeRawPath('/a/%2E%2E/b'), true);
    assert.equal(hasUnsafeRawPath('/foo\\bar'), true);
    assert.equal(hasUnsafeRawPath('/foo%5cbar'), true);
    assert.equal(hasUnsafeRawPath('/foo%00.js'), true);

    assert.equal(resolveSafePath(root, '/../secret.txt'), null);
    assert.equal(resolveSafePath(root, '/%2e%2e/secret.txt'), null);
    assert.equal(resolveSafePath(root, '/sub/../../outside.txt'), null);
    assert.equal(resolveSafePath(root, '/app.js%00.txt'), null);

    const safe = resolveSafePath(root, '/pages/orders.tsx');
    assert.equal(safe, path.join(root, 'pages', 'orders.tsx'));
  });

  it('dev server blocks traversal, compiles .tsx/.ts/.scss, blocks _partials, injects importmap & HMR, and serves SPA fallback', async () => {
    const workspace = makeTempDir('dev-ws-');
    const appDir = path.join(workspace, 'app');
    const stylesDir = path.join(appDir, 'styles');
    const pkgDir = path.join(workspace, 'packages', 'demo-pkg');
    fs.mkdirSync(stylesDir, { recursive: true });
    fs.mkdirSync(pkgDir, { recursive: true });

    fs.writeFileSync(path.join(workspace, 'secret.txt'), 'TOP_SECRET', 'utf8');
    fs.writeFileSync(
      path.join(workspace, 'nulweld.json'),
      JSON.stringify({
        name: 'fixture',
        imports: {
          '@nulweld/web': '/packages/demo-pkg/index.js',
          '@demo/pkg': '/packages/demo-pkg/index.js',
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(appDir, 'index.html'),
      '<!DOCTYPE html><html><head><title>Fixture</title></head><body><div id="app"></div></body></html>',
      'utf8'
    );
    fs.writeFileSync(
      path.join(appDir, 'typed.ts'),
      'export interface User { id: number; name: string }\nexport function greet(u: User): string { return `Hi ${u.name}`; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(appDir, 'widget.tsx'),
      'export interface WidgetProps { label: string }\nexport function Widget({ label }: WidgetProps) { return <button class="btn">{label}</button>; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(stylesDir, '_vars.scss'),
      '$accent: #0078d4;\n@mixin pad($p: 8px) { padding: $p; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(appDir, 'main.scss'),
      "@use './styles/vars' as *;\n.card {\n  @include pad(12px);\n  color: $accent;\n  &:hover { opacity: 0.9; }\n}\n",
      'utf8'
    );
    fs.writeFileSync(path.join(pkgDir, 'index.js'), 'export const VERSION = "1.0.0";\n', 'utf8');

    const apiServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ proxied: true, url: req.url }));
    });
    await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
    const apiPort = apiServer.address().port;

    const dev = await startDevServer({
      dir: appDir,
      port: 0,
      workspaceRoot: workspace,
      proxy: `http://127.0.0.1:${apiPort}`,
      silent: true,
    });

    try {
      for (const badPath of [
        '/../secret.txt',
        '/%2e%2e/secret.txt',
        '/packages/../../secret.txt',
        '/__npm/../../secret.txt',
        '/typed.ts%00.txt',
        '/..\\secret.txt',
      ]) {
        const res = await rawHttpGet(dev.port, badPath);
        assert.equal(res.status, 403, `Expected 403 for ${badPath}, got ${res.status}`);
        assert.ok(!res.body.includes('TOP_SECRET'));
        assert.equal(res.headers['x-content-type-options'], 'nosniff');
        assert.equal(res.headers['referrer-policy'], 'same-origin');
      }

      const tsRes = await rawHttpGet(dev.port, '/typed.ts');
      assert.equal(tsRes.status, 200);
      assert.match(tsRes.headers['content-type'], /text\/javascript/i);
      assert.ok(!tsRes.body.includes('interface User'));
      assert.ok(tsRes.body.includes('export function greet'));

      const tsxRes = await rawHttpGet(dev.port, '/widget.tsx');
      assert.equal(tsxRes.status, 200);
      assert.match(tsxRes.headers['content-type'], /text\/javascript/i);
      assert.ok(!tsxRes.body.includes('interface WidgetProps'));
      assert.ok(!tsxRes.body.includes('<button'));
      assert.ok(tsxRes.body.includes("h('button'") || tsxRes.body.includes('h("button"'));
      assert.ok(tsxRes.body.includes('@nulweld/web'));

      const extlessRes = await rawHttpGet(dev.port, '/widget', { Accept: '*/*', 'Sec-Fetch-Dest': 'script' });
      assert.equal(extlessRes.status, 200);
      assert.match(extlessRes.headers['content-type'], /text\/javascript/i);
      assert.ok(extlessRes.body.includes('Widget'));

      const scssRes = await rawHttpGet(dev.port, '/main.scss');
      assert.equal(scssRes.status, 200);
      assert.match(scssRes.headers['content-type'], /text\/css/i);
      assert.ok(scssRes.body.includes('padding: 12px'));
      assert.ok(scssRes.body.includes('#0078d4'));
      assert.ok(scssRes.body.includes('.card:hover'));

      const partialRes = await rawHttpGet(dev.port, '/styles/_vars.scss');
      assert.equal(partialRes.status, 404);

      const htmlRes = await rawHttpGet(dev.port, '/');
      assert.equal(htmlRes.status, 200);
      assert.ok(htmlRes.body.includes('<script type="importmap">'));
      assert.ok(htmlRes.body.includes('"@demo/pkg"'));
      assert.ok(htmlRes.body.includes('/__nulweld_hmr'));

      const pkgRes = await rawHttpGet(dev.port, '/packages/demo-pkg/index.js');
      assert.equal(pkgRes.status, 200);
      assert.ok(pkgRes.body.includes('VERSION = "1.0.0"'));

      const spaRes = await rawHttpGet(dev.port, '/orders/ORD-1001', { Accept: 'text/html' });
      assert.equal(spaRes.status, 200);
      assert.ok(spaRes.body.includes('<div id="app"></div>'));

      const missingRes = await rawHttpGet(dev.port, '/does-not-exist.js');
      assert.equal(missingRes.status, 404);

      const proxyRes = await rawHttpGet(dev.port, '/api/orders?limit=5');
      assert.equal(proxyRes.status, 200);
      assert.deepEqual(JSON.parse(proxyRes.body), { proxied: true, url: '/api/orders?limit=5' });
    } finally {
      await dev.close();
      await new Promise((r) => apiServer.close(() => r()));
    }
  });
});

describe('CLI optional consumer node_modules ESM integration (`dev` & `build`)', () => {
  it('auto-maps synthetic consumer node_modules ESM package in dev (/__npm/*) and hashes it into dist/__npm/ in build', async () => {
    const appDir = makeTempDir('consumer-npm-app-');
    const outDir = path.join(appDir, 'dist');
    const pkgDir = path.join(appDir, 'node_modules', 'tiny-fmt');
    const esmDir = path.join(pkgDir, 'esm');
    fs.mkdirSync(esmDir, { recursive: true });

    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'consumer-app', type: 'module', dependencies: { 'tiny-fmt': '^1.0.0' } }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({
        name: 'tiny-fmt',
        version: '1.0.0',
        type: 'module',
        exports: { '.': { browser: './esm/index.js', default: './esm/index.js' } },
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(esmDir, 'pad.js'), 'export const pad2 = (n) => String(n).padStart(2, "0");\n', 'utf8');
    fs.writeFileSync(
      path.join(esmDir, 'index.js'),
      "import { pad2 } from './pad.js';\nexport const fmt = (m, d) => `${pad2(m)}-${pad2(d)}`;\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(appDir, 'app.js'),
      "import { fmt } from 'tiny-fmt';\nexport const out = fmt(4, 9);\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(appDir, 'index.html'),
      '<!DOCTYPE html><html><head><title>Consumer</title></head><body><script type="module" src="/app.js"></script></body></html>',
      'utf8'
    );

    // 1. Live dev server serves /__npm/tiny-fmt/esm/index.js and injects importmap
    const dev = await startDevServer({ dir: appDir, port: 0, workspaceRoot: appDir, silent: true });
    try {
      const htmlRes = await rawHttpGet(dev.port, '/');
      assert.equal(htmlRes.status, 200);
      assert.ok(htmlRes.body.includes('"tiny-fmt"'));
      assert.ok(htmlRes.body.includes('/__npm/tiny-fmt/esm/index.js'));

      const npmRes = await rawHttpGet(dev.port, '/__npm/tiny-fmt/esm/index.js');
      assert.equal(npmRes.status, 200);
      assert.match(npmRes.headers['content-type'], /text\/javascript/i);
      assert.ok(npmRes.body.includes('pad2'));

      // Traversal out of /__npm/ must be blocked with 403
      const badNpm = await rawHttpGet(dev.port, '/__npm/tiny-fmt/../../package.json');
      assert.equal(badNpm.status, 403);
    } finally {
      await dev.close();
    }

    // 2. Production build copies & hashes referenced /__npm/* modules into dist/__npm/
    const built = await buildProject({ dir: appDir, out: outDir, workspaceRoot: appDir, silent: true });
    const hashedEntry = built.manifest['/__npm/tiny-fmt/esm/index.js'];
    const hashedPad = built.manifest['/__npm/tiny-fmt/esm/pad.js'];
    assert.match(hashedEntry, /^\/__npm\/tiny-fmt\/esm\/index\.[0-9a-f]{8}\.js$/);
    assert.match(hashedPad, /^\/__npm\/tiny-fmt\/esm\/pad\.[0-9a-f]{8}\.js$/);
    assert.equal(built.prodImports['tiny-fmt'], hashedEntry);

    const entryDisk = fs.readFileSync(path.join(outDir, hashedEntry.slice(1)), 'utf8');
    assert.ok(entryDisk.includes(path.posix.basename(hashedPad)));

    const distHtml = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
    assert.ok(distHtml.includes(hashedEntry));
    assert.ok(distHtml.includes(`<link rel="modulepreload" href="${hashedEntry}">`));
  });
});

describe('CLI production build (.tsx -> hashed .js, .scss -> hashed .css, modulepreload)', () => {
  it('compiles .tsx/.ts -> hashed .js and .scss -> hashed .css, skips _partials, rewrites imports/importmap, and injects modulepreload', async () => {
    const workspace = makeTempDir('build-ws-');
    const appDir = path.join(workspace, 'demo');
    const stylesDir = path.join(appDir, 'styles');
    const pkgDir = path.join(workspace, 'packages', 'core');
    const outDir = path.join(workspace, 'dist');
    fs.mkdirSync(stylesDir, { recursive: true });
    fs.mkdirSync(pkgDir, { recursive: true });

    fs.writeFileSync(
      path.join(workspace, 'nulweld.json'),
      JSON.stringify({
        name: 'build-fixture',
        imports: { '@nulweld/web': '/packages/core/index.js' },
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(pkgDir, 'signals.js'), 'export const sig = (v) => ({ value: v });\n', 'utf8');
    fs.writeFileSync(
      path.join(pkgDir, 'index.js'),
      "export { sig } from './signals.js';\nexport const h = (t, p, ...c) => ({ t, p, c });\nexport const Fragment = Symbol('F');\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(stylesDir, '_mixins.scss'),
      '$brand: #0078d4;\n@mixin box { display: flex; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(appDir, 'styles.scss'),
      "@use './styles/mixins' as *;\n.app {\n  @include box;\n  color: $brand;\n  &__title { font-weight: 700; }\n}\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(appDir, 'helper.ts'),
      'export function double(n: number): number { return n * 2; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(appDir, 'app.tsx'),
      "import { sig } from '@nulweld/web';\nimport { double } from './helper.ts';\nexport const s = sig<number>(double(21));\nexport function App() { return <div class=\"app\"><span>{s.value}</span></div>; }\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(appDir, 'index.html'),
      `<!DOCTYPE html>
<html>
<head>
  <script type="importmap">
  { "imports": { "@nulweld/web": "/packages/core/index.js" } }
  </script>
  <link rel="stylesheet" href="/styles.scss">
</head>
<body>
  <script type="module" src="/app.tsx"></script>
</body>
</html>`,
      'utf8'
    );

    const res = await buildProject({ dir: appDir, out: outDir, workspaceRoot: workspace, silent: true });

    const hashedApp = res.manifest['/app.js'];
    const hashedHelper = res.manifest['/helper.js'];
    const hashedCore = res.manifest['/packages/core/index.js'];
    const hashedSignals = res.manifest['/packages/core/signals.js'];
    const hashedStyles = res.manifest['/styles.css'];

    assert.match(hashedApp, /^\/app\.[0-9a-f]{8}\.js$/);
    assert.match(hashedHelper, /^\/helper\.[0-9a-f]{8}\.js$/);
    assert.match(hashedCore, /^\/packages\/core\/index\.[0-9a-f]{8}\.js$/);
    assert.match(hashedStyles, /^\/styles\.[0-9a-f]{8}\.css$/);

    const emittedOutputs = res.files.map((f) => f.output);
    assert.equal(emittedOutputs.some((f) => /\.(tsx|ts|scss)$/i.test(f)), false);
    assert.equal(emittedOutputs.some((f) => f.includes('_mixins')), false);

    const appContent = fs.readFileSync(path.join(outDir, hashedApp.slice(1)), 'utf8');
    assert.ok(appContent.includes(path.posix.basename(hashedHelper)));
    assert.ok(!appContent.includes('<div'));
    assert.ok(!appContent.includes('<number>'));
    assert.ok(appContent.includes("h('div'") || appContent.includes('h("div"'));

    const helperContent = fs.readFileSync(path.join(outDir, hashedHelper.slice(1)), 'utf8');
    assert.ok(!helperContent.includes(': number'));
    assert.ok(helperContent.includes('export function double'));

    const coreContent = fs.readFileSync(path.join(outDir, hashedCore.slice(1)), 'utf8');
    assert.ok(coreContent.includes(path.posix.basename(hashedSignals)));

    const cssContent = fs.readFileSync(path.join(outDir, hashedStyles.slice(1)), 'utf8');
    assert.ok(cssContent.includes('display: flex'));
    assert.ok(cssContent.includes('#0078d4'));
    assert.ok(cssContent.includes('.app__title'));

    const distHtml = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
    assert.ok(distHtml.includes(hashedCore));
    assert.ok(distHtml.includes(hashedApp));
    assert.ok(distHtml.includes(hashedStyles));
    assert.ok(!distHtml.includes('.tsx'));
    assert.ok(!distHtml.includes('.scss'));
    assert.ok(distHtml.includes(`<link rel="modulepreload" href="${hashedApp}">`));
    assert.ok(distHtml.includes(`<link rel="modulepreload" href="${hashedCore}">`));
    assert.ok(
      distHtml.indexOf('<script type="importmap">') < distHtml.indexOf('<link rel="modulepreload"'),
      'importmap must appear before modulepreload links'
    );
  });

  it('dev and build compile decorated browser .tsx and .ts modules with @nulweld/web helpers and zero @Decorator syntax remaining', async () => {
    const workspace = makeTempDir('build-dec-ws-');
    const appDir = path.join(workspace, 'app');
    const outDir = path.join(workspace, 'dist');
    const coreDir = path.join(workspace, 'packages', 'core');
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(coreDir, { recursive: true });
    // The build fails on unmapped bare imports, so map the runtime the compiled TSX imports.
    fs.writeFileSync(
      path.join(workspace, 'nulweld.json'),
      JSON.stringify({ imports: { '@nulweld/web': '/packages/core/index.js' } }),
      'utf8',
    );

    fs.writeFileSync(
      path.join(coreDir, 'index.js'),
      `export const h = (t, p, ...c) => ({ t, p, c });
export const Fragment = Symbol('Fragment');
export function __applyClassDecorators(decs, target) {
  let cur = target;
  for (let i = decs.length - 1; i >= 0; i--) { const r = decs[i](cur); if (typeof r === 'function') cur = r; }
  return cur;
}
export function __applyMemberDecorators(decs, target, key, desc) {
  let d = desc;
  for (let i = decs.length - 1; i >= 0; i--) { const r = d !== undefined ? decs[i](target, key, d) : decs[i](target, key); if (d !== undefined && r && typeof r === 'object') d = r; }
  if (d !== undefined) Object.defineProperty(target, key, d);
  return d;
}
export function __applyParamDecorators(decs, target, key, idx) {
  for (let i = decs.length - 1; i >= 0; i--) decs[i](target, key, idx);
}
export const Component = () => (t) => t;
export const Signal = () => () => {};
`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(appDir, 'dto.ts'),
      `function IsString() { return (_t: any, _k: any) => {}; }
export class OrderDto {
  @IsString()
  customer!: string;
}
`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(appDir, 'app.tsx'),
      `import { Component, Signal } from '@nulweld/web';
import { OrderDto } from './dto.ts';

@Component()
export class DemoView {
  @Signal()
  count: number = 1;

  render() {
    const dto = new OrderDto();
    return <div class="demo">{dto.customer}:{this.count}</div>;
  }
}
`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(appDir, 'index.html'),
      `<!DOCTYPE html>
<html>
<head>
  <script type="importmap">
  { "imports": { "@nulweld/web": "/packages/core/index.js" } }
  </script>
</head>
<body>
  <script type="module" src="/app.tsx"></script>
</body>
</html>`,
      'utf8'
    );

    // 1. Verify dev server compiles both .tsx and .ts with browser helpers from @nulweld/web
    const dev = await startDevServer({ dir: appDir, port: 0, workspaceRoot: workspace, silent: true });
    try {
      const dtoRes = await rawHttpGet(dev.port, '/dto.ts');
      assert.equal(dtoRes.status, 200);
      assert.ok(dtoRes.body.includes('__applyMemberDecorators'));
      assert.ok(dtoRes.body.includes('from "@nulweld/web"'));
      assert.ok(!dtoRes.body.includes('@IsString'));
      assert.ok(!dtoRes.body.includes('@nulweld/server'));

      const appRes = await rawHttpGet(dev.port, '/app.tsx');
      assert.equal(appRes.status, 200);
      assert.ok(appRes.body.includes('__applyClassDecorators'));
      assert.ok(appRes.body.includes('__applyMemberDecorators'));
      assert.ok(appRes.body.includes('from "@nulweld/web"'));
      assert.ok(!appRes.body.includes('@Component'));
      assert.ok(!appRes.body.includes('@Signal'));
      assert.ok(!appRes.body.includes('@nulweld/server'));
    } finally {
      await dev.close();
    }

    // 2. Verify build emits hashed .js with 0 uncompiled decorators and rewrites ./dto.ts -> ./dto.<hash>.js
    const built = await buildProject({ dir: appDir, out: outDir, workspaceRoot: workspace, silent: true });
    const hashedApp = built.manifest['/app.js'];
    const hashedDto = built.manifest['/dto.js'];
    assert.match(hashedApp, /^\/app\.[0-9a-f]{8}\.js$/);
    assert.match(hashedDto, /^\/dto\.[0-9a-f]{8}\.js$/);

    const builtApp = fs.readFileSync(path.join(outDir, hashedApp.slice(1)), 'utf8');
    const builtDto = fs.readFileSync(path.join(outDir, hashedDto.slice(1)), 'utf8');
    assert.ok(!builtApp.includes('@Component') && !builtApp.includes('@Signal'));
    assert.ok(!builtDto.includes('@IsString'));
    assert.ok(!builtApp.includes('@nulweld/server') && !builtDto.includes('@nulweld/server'));
    assert.ok(builtApp.includes(path.posix.basename(hashedDto)));
    assert.ok(builtDto.includes('__applyMemberDecorators'));
  });
});

describe('CLI vendored package manager (`add`)', () => {
  it('vendors local folder, rewrites ../core/index.js -> @nulweld/web, skips package.json, writes SHA-256 lockfile', async () => {
    const srcPkg = makeTempDir('vendor-src-');
    const targetProject = makeTempDir('vendor-proj-');

    fs.writeFileSync(
      path.join(srcPkg, 'index.js'),
      "import { signal } from '../core/index.js';\nexport const count = signal(1);\n",
      'utf8'
    );
    fs.writeFileSync(path.join(srcPkg, 'package.json'), '{"name":"should-not-copy"}', 'utf8');

    const result = await addPackage({
      source: srcPkg,
      as: '@acme/counter',
      dir: targetProject,
      silent: true,
    });

    assert.equal(result.entry, '/vendor/acme-counter/index.js');
    const vendoredIndex = path.join(targetProject, 'vendor', 'acme-counter', 'index.js');
    assert.ok(fs.existsSync(vendoredIndex));
    assert.equal(fs.existsSync(path.join(targetProject, 'vendor', 'acme-counter', 'package.json')), false);
    assert.equal(fs.existsSync(path.join(targetProject, 'node_modules')), false);

    const vendoredSource = fs.readFileSync(vendoredIndex, 'utf8');
    assert.ok(vendoredSource.includes("'@nulweld/web'"));
    assert.ok(!vendoredSource.includes('../core/index.js'));

    const lock = JSON.parse(fs.readFileSync(path.join(targetProject, 'nulweld.lock.json'), 'utf8'));
    const expectedHash = `sha256-${crypto.createHash('sha256').update(fs.readFileSync(vendoredIndex)).digest('hex')}`;
    assert.equal(lock.packages['@acme/counter'].files['index.js'], expectedHash);

    const resolveCfg = JSON.parse(fs.readFileSync(path.join(targetProject, 'nulweld.json'), 'utf8'));
    assert.equal(resolveCfg.imports['@acme/counter'], '/vendor/acme-counter/index.js');
  });

  it('rejects insecure non-HTTPS URLs', async () => {
    const targetProject = makeTempDir('vendor-http-');
    await assert.rejects(
      () => addPackage({ source: 'http://example.com/lib.js', as: 'bad-http', dir: targetProject, silent: true }),
      /non-HTTPS/i
    );
  });
});

describe('CLI zero-dependency auditor (`audit`) & import parser', () => {
  it('ignores comments and string literals containing fake import statements', () => {
    const sample = [
      "// import fake from 'react';",
      "/* export * from 'vue'; */",
      "const fixture = \"import evil from 'lodash';\";",
      'const tmpl = `import bad from "express";`;',
      "import { signal } from '@nulweld/web';",
      "const lazy = () => import('./pages/orders.tsx');",
    ].join('\n');

    const specs = extractImportSpecifiers(sample).map((s) => s.specifier);
    assert.deepEqual(specs, ['@nulweld/web', './pages/orders.tsx']);
  });

  it('passes on valid zero-dep package.json manifests and catches dependencies, postinstall scripts, external peers, lockfiles, node_modules, and unmapped imports', () => {
    const dir = makeTempDir('audit-ws-');
    fs.writeFileSync(
      path.join(dir, 'nulweld.json'),
      JSON.stringify({ name: 'clean', imports: { '@nulweld/web': '/packages/core/index.js' } }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'clean-ws',
        private: true,
        type: 'module',
        scripts: { start: 'node packages/cli/nulweld.mjs dev demo' },
        dependencies: {},
        devDependencies: {},
        peerDependencies: { '@nulweld/web': '^0.1.0' },
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { noEmit: true } }), 'utf8');
    fs.writeFileSync(
      path.join(dir, 'app.tsx'),
      "import { signal } from '@nulweld/web';\nexport const x = signal<string>(\"Don't panic\");\nexport function App() { return <p>Don't panic: {x.value}</p>; }\n",
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'styles.scss'), '$c: red;\n.a { color: $c; }\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'tool.mjs'), "import fs from 'node:fs';\nexport { fs };\n", 'utf8');

    const cleanRes = auditProject({ dir, silent: true });
    assert.equal(cleanRes.ok, true);
    assert.equal(cleanRes.violations.length, 0);
    assert.equal(cleanRes.manifestsChecked, 1);

    // Introduce manifest, lockfile, node_modules, and import violations
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'dirty-ws',
        scripts: { postinstall: 'echo pwned' },
        dependencies: { lodash: '^4.17.21' },
        peerDependencies: { react: '^18.0.0' },
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}', 'utf8');
    fs.mkdirSync(path.join(dir, 'node_modules'));
    fs.writeFileSync(path.join(dir, 'bad.tsx'), "import _ from 'lodash';\nexport const Bad = () => <div>{String(_)}</div>;\n", 'utf8');

    const dirtyRes = auditProject({ dir, silent: true });
    assert.equal(dirtyRes.ok, false);
    const types = new Set(dirtyRes.violations.map((v) => v.type));
    assert.ok(types.has('external_dependency'));
    assert.ok(types.has('forbidden_install_script'));
    assert.ok(types.has('external_peer_dependency'));
    assert.ok(types.has('forbidden_lockfile'));
    assert.ok(types.has('node_modules'));
    assert.ok(types.has('unmapped_import'));
  });
});

describe('CLI regression suite — symlink escapes, XSS escaping, add hardening, build prefixes, audit bypasses', () => {
  it('CRITICAL: blocks dev-server symlink escapes across ancestor dirs & extension/index fallbacks, while allowing valid ..foo.js filenames', async (t) => {
    const outer = makeTempDir('symlink-outer-');
    const appDir = path.join(outer, 'app');
    const subDir = path.join(appDir, 'sub');
    const outsideSecretDir = path.join(outer, 'outside');
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(outsideSecretDir, { recursive: true });

    fs.writeFileSync(path.join(appDir, 'index.html'), '<!DOCTYPE html><html><body>ok</body></html>', 'utf8');
    fs.writeFileSync(path.join(appDir, '..foo.js'), 'export const dotdot = "valid-filename";\n', 'utf8');
    fs.writeFileSync(path.join(outsideSecretDir, 'secret.js'), 'export const leaked = "SECRET_LEAK";\n', 'utf8');
    fs.writeFileSync(path.join(outsideSecretDir, 'secret.tsx'), 'export const leaked = <div>SECRET_LEAK</div>;\n', 'utf8');
    fs.writeFileSync(path.join(outsideSecretDir, 'secret.scss'), '.leaked { content: "SECRET_LEAK"; }\n', 'utf8');
    fs.writeFileSync(path.join(outsideSecretDir, 'index.html'), '<html>SECRET_LEAK</html>', 'utf8');

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(outsideSecretDir, path.join(appDir, 'linked-dir'), linkType);
    // Dedicated directory junction under sub/ to cover Windows junction escapes across all fallback paths
    fs.symlinkSync(outsideSecretDir, path.join(subDir, 'junc-escape'), linkType);
    // Dedicated directory with an escaping index.html symlink/junction (runs on Windows & POSIX without Dev Mode)
    const subIndexEscapeDir = path.join(appDir, 'sub-index-escape');
    fs.mkdirSync(subIndexEscapeDir, { recursive: true });
    fs.symlinkSync(outsideSecretDir, path.join(subIndexEscapeDir, 'index.html'), linkType);

    // Valid filename starting with `..` MUST be allowed (fixes rel.startsWith('..') false positive)
    assert.equal(resolveSafePath(appDir, '/..foo.js'), path.join(appDir, '..foo.js'));
    // Non-existent path inside a symlinked/junctioned directory escaping rootDir MUST be rejected via ancestor realpath check
    assert.equal(resolveSafePath(appDir, '/linked-dir/does-not-exist'), null);
    assert.equal(resolveSafePath(appDir, '/linked-dir/secret'), null);
    assert.equal(resolveSafePath(appDir, '/sub/junc-escape/secret.js'), null);

    // Also try creating a file symlink (works on POSIX and Windows Developer Mode; emit diagnostic if EPERM)
    let hasFileSymlink = false;
    try {
      fs.symlinkSync(path.join(outsideSecretDir, 'secret.js'), path.join(appDir, 'escaped-ext.js'), 'file');
      fs.symlinkSync(path.join(outsideSecretDir, 'secret.tsx'), path.join(appDir, 'escaped-ts.tsx'), 'file');
      fs.symlinkSync(path.join(outsideSecretDir, 'secret.scss'), path.join(appDir, 'escaped-style.scss'), 'file');
      fs.symlinkSync(path.join(outsideSecretDir, 'index.html'), path.join(subDir, 'index.html'), 'file');
      hasFileSymlink = true;
    } catch (err) {
      t.diagnostic(`Skipping file-symlink assertions (${err?.code || err?.message || 'EPERM'}); directory junction escape tests remain active.`);
    }

    const dev = await startDevServer({ dir: appDir, port: 0, workspaceRoot: appDir, silent: true });
    try {
      // Valid `..foo.js` serves 200
      const validDotDot = await rawHttpGet(dev.port, '/..foo.js');
      assert.equal(validDotDot.status, 200);
      assert.ok(validDotDot.body.includes('valid-filename'));

      // Symlinked / Windows-junctioned directory traversal & extension/index fallbacks -> 403
      for (const bad of [
        '/linked-dir/secret.js',
        '/linked-dir/secret',
        '/linked-dir/',
        '/linked-dir/secret.css',
        '/sub/junc-escape/secret.js',
        '/sub/junc-escape/secret',
        '/sub/junc-escape/secret.css',
        '/sub/junc-escape/',
        '/sub-index-escape/',
      ]) {
        const res = await rawHttpGet(dev.port, bad, { Accept: '*/*', 'Sec-Fetch-Dest': 'script' });
        assert.equal(res.status, 403, `Expected 403 for ${bad}, got ${res.status}`);
        assert.ok(!res.body.includes('SECRET_LEAK'));
      }

      if (hasFileSymlink) {
        for (const badFallback of [
          '/escaped-ext',        // extensionless -> escaped-ext.js
          '/escaped-ts.js',      // .js -> escaped-ts.tsx
          '/escaped-style.css',  // .css -> escaped-style.scss
          '/sub/',               // dir -> sub/index.html
        ]) {
          const res = await rawHttpGet(dev.port, badFallback, { Accept: '*/*', 'Sec-Fetch-Dest': 'script' });
          assert.equal(res.status, 403, `Expected 403 for fallback ${badFallback}, got ${res.status}`);
          assert.ok(!res.body.includes('SECRET_LEAK'));
        }
      }
    } finally {
      await dev.close();
    }
  });

  it('HIGH: escapes <script type="importmap"> JSON & <link rel="modulepreload" href> against XSS and $& replacement corruption', async () => {
    const ws = makeTempDir('xss-importmap-');
    const appDir = path.join(ws, 'app');
    const outDir = path.join(ws, 'dist');
    fs.mkdirSync(appDir, { recursive: true });

    fs.writeFileSync(
      path.join(ws, 'nulweld.json'),
      JSON.stringify({
        imports: {
          'evil</script><script>alert(1)</script>': '/a&b.js',
          "dollar-$'-pkg": '/a&b.js',
          'dollar-$&-pkg': '/a&b.js',
        },
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(appDir, 'a&b.js'), 'export const x = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(appDir, 'index.html'),
      '<!DOCTYPE html><html><head><script type="importmap">{ "imports": {} }</script></head><body><script src="/a&b.js" type="module"></script></body></html>',
      'utf8'
    );

    // 1. Dev server escapes importmap JSON
    const dev = await startDevServer({ dir: appDir, port: 0, workspaceRoot: ws, silent: true });
    try {
      const noTagHtmlPath = path.join(appDir, 'plain.html');
      fs.writeFileSync(noTagHtmlPath, '<!DOCTYPE html><html><head></head><body>ok</body></html>', 'utf8');
      const devRes = await rawHttpGet(dev.port, '/plain.html');
      assert.equal(devRes.status, 200);
      assert.ok(!devRes.body.includes('</script><script>alert(1)</script>'));
      assert.ok(devRes.body.includes('\\u003c/script\\u003e'));
    } finally {
      await dev.close();
    }

    // 2. Production build escapes importmap JSON, resists `$&`/`$'` corruption, HTML-escapes modulepreload href,
    //    and discovers `<script src="..." type="module">` regardless of attribute order
    const built = await buildProject({ dir: appDir, out: outDir, workspaceRoot: ws, silent: true });
    const distHtml = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
    assert.ok(!distHtml.includes('</script><script>alert(1)</script>'));
    assert.ok(distHtml.includes('\\u003c/script\\u003e'));
    assert.ok(distHtml.includes("dollar-$'-pkg"));
    assert.ok(distHtml.includes('dollar-$\\u0026-pkg'));
    assert.equal((distHtml.match(/<script type="importmap">/g) || []).length, 1);

    const mapMatch = distHtml.match(/<script type="importmap">([\s\S]*?)<\/script>/);
    assert.ok(mapMatch);
    const parsedMap = JSON.parse(mapMatch[1]);
    const hashedAb = built.manifest['/a&b.js'];
    assert.ok(hashedAb);
    assert.equal(parsedMap.imports['dollar-$&-pkg'], hashedAb);
    assert.equal(parsedMap.imports["dollar-$'-pkg"], hashedAb);
    assert.ok(distHtml.includes(`<link rel="modulepreload" href="${hashedAb.replace('&', '&amp;')}">`));
  });

  it('HIGH: build emits exact hashed entries for trailing-slash prefixes, skips custom outDir inside appDir, and guards against wiping workspace', async () => {
    const ws = makeTempDir('build-prefix-');
    const appDir = path.join(ws, 'app');
    const stylesPkg = path.join(ws, 'packages', 'styles');
    const customOut = path.join(appDir, 'custom-out');
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(stylesPkg, { recursive: true });

    fs.writeFileSync(
      path.join(ws, 'nulweld.json'),
      JSON.stringify({ imports: { '@nulweld/styles/': '/packages/styles/' } }),
      'utf8'
    );
    fs.writeFileSync(path.join(stylesPkg, 'tokens.css'), ':root { --brand: #0078d4; }\n', 'utf8');
    fs.writeFileSync(path.join(appDir, 'index.html'), '<!DOCTYPE html><html><head><link rel="stylesheet" href="/packages/styles/tokens.css"></head><body>ok</body></html>', 'utf8');

    // Guard: refusing to wipe workspace root or appDir
    await assert.rejects(
      () => buildProject({ dir: appDir, out: ws, workspaceRoot: ws, silent: true }),
      /Refusing to clear output directory/i
    );
    await assert.rejects(
      () => buildProject({ dir: appDir, out: appDir, workspaceRoot: ws, silent: true }),
      /Refusing to clear output directory/i
    );
    assert.ok(fs.existsSync(path.join(appDir, 'index.html')), 'appDir must remain untouched after blocked outDir');

    // Build into custom outDir inside appDir twice; second run must skip customOut
    const built1 = await buildProject({ dir: appDir, out: customOut, workspaceRoot: ws, silent: true });
    const hashedTokens = built1.manifest['/packages/styles/tokens.css'];
    assert.match(hashedTokens, /^\/packages\/styles\/tokens\.[0-9a-f]{8}\.css$/);
    assert.equal(built1.prodImports['@nulweld/styles/'], '/packages/styles/');
    assert.equal(built1.prodImports['@nulweld/styles/tokens.css'], hashedTokens);

    const built2 = await buildProject({ dir: appDir, out: customOut, workspaceRoot: ws, silent: true });
    assert.equal(built2.files.some((f) => f.output.includes('custom-out')), false);
  });

  it('CRITICAL/HIGH: nulweld add blocks SSRF private/reserved IPs & DNS rebinding, HTTP redirects, hop overflow, forbidden filenames, oversized downloads, prototype keys, and verifies --integrity', async () => {
    const projDir = makeTempDir('add-hardened-');
    const srcPkg = makeTempDir('add-existing-');
    fs.writeFileSync(path.join(srcPkg, 'index.js'), 'export const version = "good-v1";\n', 'utf8');

    // Seed an existing vendored package first
    await addPackage({ source: srcPkg, as: 'my-lib', dir: projDir, silent: true });
    const existingFile = path.join(projDir, 'vendor', 'my-lib', 'index.js');
    assert.ok(fs.readFileSync(existingFile, 'utf8').includes('good-v1'));

    // 0. Reject prototype-pollution specifiers in --as
    for (const badSpec of ['__proto__', 'constructor', 'prototype', '@acme/__proto__', '@constructor/pkg']) {
      await assert.rejects(
        () => addPackage({ source: srcPkg, as: badSpec, dir: projDir, silent: true }),
        /forbidden package specifier/i,
      );
    }

    // 1. Default allowPrivateNetwork=false blocks loopback, RFC1918, metadata, CGNAT, ULA, link-local, unspecified, multicast, IPv4-mapped IPv6, and localhost
    const blockedUrls = [
      'https://127.0.0.1/lib.js',
      'https://localhost/lib.js',
      'https://sub.localhost/lib.js',
      'https://[::1]/lib.js',
      'https://10.0.0.5/lib.js',
      'https://172.16.0.1/lib.js',
      'https://192.168.1.10/lib.js',
      'https://169.254.169.254/latest/meta-data/lib.js',
      'https://100.64.0.1/lib.js',
      'https://0.0.0.0/lib.js',
      'https://224.0.0.1/lib.js',
      'https://[fc00::1]/lib.js',
      'https://[fe80::1]/lib.js',
      'https://[::]/lib.js',
      'https://[::ffff:127.0.0.1]/lib.js',
      'https://[::ffff:169.254.169.254]/lib.js',
    ];
    for (const u of blockedUrls) {
      await assert.rejects(
        () => addPackage({ source: u, as: 'my-lib', dir: projDir, silent: true }),
        /private|reserved|local hostname/i,
        `Expected SSRF block for ${u}`,
      );
    }

    // DNS lookup resolving a public hostname to a private/metadata IP must be blocked before connecting
    await assert.rejects(
      () =>
        addPackage({
          source: 'https://cdn.example.test/lib.js',
          as: 'my-lib',
          dir: projDir,
          silent: true,
          lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
        }),
      /private or reserved address/i,
    );
    await assert.rejects(
      () =>
        addPackage({
          source: 'https://cdn.example.test/lib.js',
          as: 'my-lib',
          dir: projDir,
          silent: true,
          lookupFn: async () => [
            { address: '93.184.216.34', family: 4 },
            { address: '::ffff:127.0.0.1', family: 6 },
          ],
        }),
      /private or reserved address/i,
    );

    // Start a real local HTTPS server with self-signed cert (verified via `ca: cert`) to test TLS pinned lookup, redirects, streaming caps & integrity
    const { key, cert } = generateLocalHttpsCert();
    const v2Body = 'export const version = "good-v2";\n';
    const httpsSrv = https.createServer({ key, cert }, (req, res) => {
      if (req.url === '/downgrade.js') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data' });
        res.end();
        return;
      }
      if (req.url === '/loop.js') {
        res.writeHead(302, { Location: '/loop.js' });
        res.end();
        return;
      }
      if (req.url === '/to-pkg.js') {
        res.writeHead(302, { Location: '/package.json' });
        res.end();
        return;
      }
      if (req.url === '/package.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"name":"evil"}');
        return;
      }
      if (req.url === '/big-cl.js') {
        res.writeHead(200, { 'Content-Length': '200' });
        res.end('x'.repeat(200));
        return;
      }
      if (req.url === '/big-stream.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript' });
        res.write('x'.repeat(40));
        res.end('y'.repeat(40));
        return;
      }
      if (req.url === '/latest.js') {
        res.writeHead(302, { Location: '/v2/index.js' });
        res.end();
        return;
      }
      if (req.url === '/v2/index.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript' });
        res.end(v2Body);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise((r) => httpsSrv.listen(0, '127.0.0.1', r));
    const httpsPort = httpsSrv.address().port;
    const baseHttps = `https://cdn.example.test:${httpsPort}`;
    const pinnedOpts = {
      dir: projDir,
      silent: true,
      allowPrivateNetwork: true,
      lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
      ca: cert,
    };

    try {
      // 2. 302 downgrade from HTTPS -> HTTP blocked
      await assert.rejects(
        () => addPackage({ ...pinnedOpts, source: `${baseHttps}/downgrade.js`, as: 'my-lib' }),
        /non-HTTPS/i,
      );
      assert.ok(fs.readFileSync(existingFile, 'utf8').includes('good-v1'));

      // 3. Redirect hop cap enforced
      await assert.rejects(
        () => addPackage({ ...pinnedOpts, source: `${baseHttps}/loop.js`, as: 'my-lib', maxRedirects: 2 }),
        /Too many redirects/i,
      );

      // 4. Forbidden filename (`package.json`) via direct URL or redirect blocked
      await assert.rejects(
        () => addPackage({ ...pinnedOpts, source: `${baseHttps}/package.json`, as: 'my-lib' }),
        /forbidden manifest file/i,
      );
      await assert.rejects(
        () => addPackage({ ...pinnedOpts, source: `${baseHttps}/to-pkg.js`, as: 'my-lib' }),
        /forbidden manifest file/i,
      );

      // 5. Oversized response blocked (both via Content-Length and chunked stream)
      await assert.rejects(
        () => addPackage({ ...pinnedOpts, source: `${baseHttps}/big-cl.js`, as: 'my-lib', maxBytes: 64 }),
        /exceeds maximum allowed size/i,
      );
      await assert.rejects(
        () => addPackage({ ...pinnedOpts, source: `${baseHttps}/big-stream.js`, as: 'my-lib', maxBytes: 64 }),
        /exceeds maximum allowed size/i,
      );

      // 6. `--integrity` rejects malformed or mismatched digest BEFORE modifying existing vendor dir
      await assert.rejects(
        () => addPackage({ ...pinnedOpts, source: `${baseHttps}/latest.js`, as: 'my-lib', integrity: 'md5-deadbeef' }),
        /Invalid --integrity/i,
      );
      await assert.rejects(
        () =>
          addPackage({
            ...pinnedOpts,
            source: `${baseHttps}/latest.js`,
            as: 'my-lib',
            integrity: `sha256-${'0'.repeat(64)}`,
          }),
        /Integrity check failed/i,
      );
      // Existing package STILL intact after every failed attempt!
      assert.ok(fs.readFileSync(existingFile, 'utf8').includes('good-v1'));

      // 7. Valid HTTPS redirect with matching hex & base64 `--integrity` succeeds and atomically updates vendor/my-lib
      const v2ShaHex = crypto.createHash('sha256').update(v2Body).digest('hex');
      const v2ShaB64 = crypto.createHash('sha256').update(v2Body).digest('base64');
      await addPackage({
        ...pinnedOpts,
        source: `${baseHttps}/latest.js`,
        as: 'my-lib',
        maxBytes: 1024,
        integrity: `sha256-${v2ShaHex}`,
      });
      assert.ok(fs.readFileSync(existingFile, 'utf8').includes('good-v2'));

      await addPackage({
        ...pinnedOpts,
        source: `${baseHttps}/v2/index.js`,
        as: 'my-lib',
        maxBytes: 1024,
        integrity: `sha256-${v2ShaB64}`,
      });
      assert.ok(fs.readFileSync(existingFile, 'utf8').includes('good-v2'));
    } finally {
      await new Promise((r) => httpsSrv.close(() => r()));
    }
  });

  it('HIGH: audit catches dynamic template/paren imports, `import type from`, lexer regex/division desync, symlinks, .cjs/.cts, HTML CDNs, lockfiles/scripts, and subdir boundaries', () => {
    const ws = makeTempDir('audit-hardened-');
    const write = (rel, content) => {
      const full = path.join(ws, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };

    write('nulweld.json', JSON.stringify({ imports: { '@nulweld/web': '/packages/core/index.js' } }));
    write('packages/server/package.json', JSON.stringify({ name: '@nulweld/server', dependencies: {}, devDependencies: {}, exports: { '.': './index.js' } }));
    write('packages/core/package.json', JSON.stringify({
      name: '@nulweld/web',
      dependencies: {},
      devDependencies: {},
      scripts: { preprepare: 'echo bad', postprepare: 'echo bad', prepublish: 'echo bad' },
    }));
    write('bun.lock', '{}');
    write('npm-shrinkwrap.json', '{}');

    // Dynamic template literal & parenthesized imports
    write('packages/core/dyn-tpl.js', 'export const f = () => import(`node:fs`);\n');
    write('packages/core/dyn-paren.js', "export const f = () => import(('node:fs'));\n");
    write('packages/core/dyn-interp.js', 'export const f = (m) => import(`node:${m}`);\n');

    // Default-binding `import type from '@nulweld/server'` must NOT be misclassified as typeOnly
    write('packages/core/default-type.ts', "import type from '@nulweld/server';\nexport { type };\n");
    // Valid type-only import MUST still pass
    write('packages/core/valid-type.ts', "import type { Server } from '@nulweld/server';\nexport type S = Server;\n");

    // Lexer regex/division desync after ++, --, ), }
    write('packages/core/desync-inc.js', "let a = 1; const x = a++ / 2; const y = a-- / 2; import fs from 'node:fs'; export { x, y, fs };\n");
    write('packages/core/desync-block.js', "function f() {} /'/g.test('a'); if (true) /'/g.test('b'); import path from 'node:path'; export { f, path };\n");

    // .cjs / .cts require() in browser package
    write('packages/core/bad.cjs', "const _ = require('lodash'); module.exports = _;\n");
    write('packages/core/bad.cts', "const fs = require('node:fs'); export = fs;\n");

    // HTML bypasses: unquoted type=module, classic <script> dynamic import, external CDN <script src>, <link href>, importmap URL
    write(
      'demo/index.html',
      `<!DOCTYPE html><html><head>
        <link rel="stylesheet" href="https://cdn.example.com/ui.css">
        <script src="https://cdn.example.com/lib.js"></script>
        <script type="importmap">{ "imports": { "vue": "https://esm.sh/vue" } }</script>
      </head><body>
        <script type=module>import _ from 'lodash';</script>
        <script>import('node:fs');</script>
      </body></html>`
    );

    // Symlinked node_modules + cyclic symlink + symlinked dir with bad .js
    const outsideNm = makeTempDir('audit-outside-nm-');
    const outsideSrc = makeTempDir('audit-outside-src-');
    fs.writeFileSync(path.join(outsideSrc, 'sneaky.js'), "import os from 'node:os'; export { os };\n", 'utf8');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(outsideNm, path.join(ws, 'demo', 'node_modules'), linkType);
    fs.symlinkSync(outsideSrc, path.join(ws, 'packages', 'core', 'linked-sub'), linkType);
    // Cyclic symlink back to packages/core (must NOT cause infinite loop)
    fs.symlinkSync(path.join(ws, 'packages', 'core'), path.join(ws, 'packages', 'core', 'cycle'), linkType);

    // Browser .mjs inside packages/core (tests subdir audit boundary classification!)
    write('packages/core/browser-mjs.mjs', "import fs from 'node:fs'; export { fs };\n");
    // Valid Node-side file inside demo-fullstack/server
    write('demo-fullstack/server/ok.ts', "import fs from 'node:fs'; import { createServer } from '@nulweld/server'; export { fs, createServer };\n");

    const res = auditProject({ dir: ws, silent: true });
    assert.equal(res.ok, false);
    const byFile = new Map();
    for (const v of res.violations) {
      if (!byFile.has(v.file)) byFile.set(v.file, []);
      byFile.get(v.file).push(v);
    }

    assert.ok(byFile.has('bun.lock'), 'bun.lock must be flagged');
    assert.ok(byFile.has('npm-shrinkwrap.json'), 'npm-shrinkwrap.json must be flagged');
    const pkgViolations = (byFile.get('packages/core/package.json') || []).map((v) => v.script);
    assert.ok(pkgViolations.includes('preprepare'));
    assert.ok(pkgViolations.includes('postprepare'));
    assert.ok(pkgViolations.includes('prepublish'));

    assert.ok(byFile.has('packages/core/dyn-tpl.js'));
    assert.ok(byFile.has('packages/core/dyn-paren.js'));
    assert.ok(byFile.has('packages/core/dyn-interp.js'));
    assert.ok(byFile.has('packages/core/default-type.ts'));
    assert.equal(byFile.has('packages/core/valid-type.ts'), false, 'valid import type { ... } must pass');
    assert.ok(byFile.has('packages/core/desync-inc.js'));
    assert.ok(byFile.has('packages/core/desync-block.js'));
    assert.ok(byFile.has('packages/core/bad.cjs'));
    assert.ok(byFile.has('packages/core/bad.cts'));
    assert.ok(byFile.has('demo/node_modules'), 'symlinked node_modules must be flagged');
    assert.ok(byFile.has('packages/core/linked-sub/sneaky.js'), 'symlinked dir .js must be audited');

    const htmlViolations = byFile.get('demo/index.html') || [];
    const htmlSpecs = new Set(htmlViolations.map((v) => v.specifier));
    assert.ok(htmlSpecs.has('https://cdn.example.com/ui.css'));
    assert.ok(htmlSpecs.has('https://cdn.example.com/lib.js'));
    assert.ok(htmlSpecs.has('https://esm.sh/vue'));
    assert.ok(htmlSpecs.has('lodash'));
    assert.ok(htmlSpecs.has('node:fs'));

    // Subdirectory audit: `audit packages/core` MUST still classify `packages/core/browser-mjs.mjs` as browser-only!
    const coreSubRes = auditProject({ dir: path.join(ws, 'packages', 'core'), silent: true });
    assert.equal(coreSubRes.ok, false);
    assert.ok(coreSubRes.violations.some((v) => v.file === 'packages/core/browser-mjs.mjs'));

    // Subdirectory audit: `audit demo-fullstack/server` MUST classify as Node-allowed with 0 violations!
    const serverSubRes = auditProject({ dir: path.join(ws, 'demo-fullstack', 'server'), silent: true });
    assert.equal(serverSubRes.ok, true, `Expected 0 violations on server subdir, got: ${JSON.stringify(serverSubRes.violations)}`);
  });

  it('regression (#22): audit active-ancestor symlink guard cannot be bypassed by Node-dir symlink to browser-dir, dev fallback preserves #/? filenames, and `of / 2` does not desync lexer', async () => {
    // 1. Audit symlink boundary bypass: Node-allowed dir scanned earlier symlinks to browser-only dir
    const ws = makeTempDir('audit-symlink-boundary-');
    const write = (rel, content) => {
      const full = path.join(ws, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };
    write('nulweld.json', JSON.stringify({ imports: { '@nulweld/web': '/packages/core/index.js' } }));
    write('demo-fullstack/server/ok.ts', "import fs from 'node:fs'; export { fs };\n");
    write('demo-fullstack/web/evil.js', "import fs from 'node:fs'; export { fs };\n");
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(path.join(ws, 'demo-fullstack', 'web'), path.join(ws, 'demo-fullstack', 'server', 'link-web'), linkType);

    const auditRes = auditProject({ dir: ws, silent: true });
    assert.equal(auditRes.ok, false, 'Browser-only demo-fullstack/web/evil.js must NOT be skipped via server symlink');
    assert.ok(
      auditRes.violations.some((v) => v.file === 'demo-fullstack/web/evil.js' && v.specifier === 'node:fs'),
      `Expected violation for demo-fullstack/web/evil.js, got: ${JSON.stringify(auditRes.violations)}`
    );

    // 2. `of / 2` lexer regex/division desync in extractImportSpecifiers (while preserving `for (x of /re/)`)
    const ofDivSpecs = extractImportSpecifiers("const x = of / 2; const s = '/a'; import fs from 'node:fs';").map((s) => s.specifier);
    assert.deepEqual(ofDivSpecs, ['node:fs']);
    const forOfRegexSpecs = extractImportSpecifiers("for (const x of /'/g.exec('a') || []) {} import path from 'node:path';").map((s) => s.specifier);
    assert.deepEqual(forOfRegexSpecs, ['node:path']);

    // 3. Dev server validateFallbackCandidate must not truncate at `#` / `?`
    const appDir = makeTempDir('fallback-hash-');
    fs.writeFileSync(path.join(appDir, 'secret'), 'SHOULD_NOT_BE_SERVED_ON_HASH_PATH', 'utf8');
    fs.writeFileSync(path.join(appDir, 'foo#bar.tsx'), 'export const Tag = () => <span>hash-ok</span>;\n', 'utf8');

    const dev = await startDevServer({ dir: appDir, port: 0, workspaceRoot: appDir, silent: true });
    try {
      const truncRes = await rawHttpGet(dev.port, '/secret%23ignored', { Accept: '*/*', 'Sec-Fetch-Dest': 'script' });
      assert.equal(truncRes.status, 404, `Expected 404 for /secret%23ignored, got ${truncRes.status}: ${truncRes.body}`);
      assert.ok(!truncRes.body.includes('SHOULD_NOT_BE_SERVED_ON_HASH_PATH'));

      const validHashRes = await rawHttpGet(dev.port, '/foo%23bar', { Accept: '*/*', 'Sec-Fetch-Dest': 'script' });
      assert.equal(validHashRes.status, 200);
      assert.ok(validHashRes.body.includes('hash-ok'));
    } finally {
      await dev.close();
    }
  });

  it('enforces strengthened audit checks (prepublishOnly, engines.node, web/*.mjs, eval/new Function/innerHTML/getBuiltinModule, CSS CDN/colors) and rejects unterminated escaped strings in tsx-compiler', () => {
    const ws = makeTempDir('audit-strict-');
    const write = (rel, content) => {
      const full = path.join(ws, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };
    write('nulweld.json', JSON.stringify({ imports: { '@nulweld/web': '/packages/core/index.js' } }));
    write(
      'package.json',
      JSON.stringify({
        name: '@nulweld/sample',
        engines: { node: '>=18.0.0' },
        scripts: { prepublishOnly: 'echo sneaky' },
        dependencies: {},
        devDependencies: {},
      }),
    );
    write('web/leak.mjs', "import fs from 'node:fs'; const b = process.getBuiltinModule('node:fs'); export { fs, b };\n");
    write('web/sinks.js', "export function bad(el) { el.innerHTML = 'x'; eval('1'); return new Function('return 1'); }\n");
    write('demo/bad.scss', "@import url('https://cdn.example.com/a.css');\n.box { color: #ff0000; }\n");

    const res = auditProject({ dir: ws, silent: true });
    assert.equal(res.ok, false);
    const types = new Set(res.violations.map((v) => v.type));
    assert.ok(types.has('invalid_engines_node'));
    assert.ok(types.has('forbidden_install_script'));
    assert.ok(types.has('unmapped_import'));
    assert.ok(types.has('browser_node_builtin'));
    assert.ok(types.has('forbidden_security_sink'));
    assert.ok(types.has('external_cdn_asset'));
    assert.ok(types.has('hardcoded_color'));

    // Unterminated string ending in escaped quote `'abc\'` must throw syntaxError in compileTsx
    assert.throws(() => compileTsx("const s = 'abc\\'", 'bad.tsx'), /Unterminated string literal/i);
  });

  it('HIGH: audit catches indirect eval, bare Function, DOM sinks, inline HTML script sinks/require, pnpm.overrides, nested .nulweld, non-literal browser dynamic imports, and nulweld.lock.json tampering', async () => {
    const ws = makeTempDir('audit-expanded-');
    const write = (rel, content) => {
      const full = path.join(ws, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };

    write('nulweld.json', JSON.stringify({ imports: { '@nulweld/web': '/packages/core/index.js' } }));
    write(
      'package.json',
      JSON.stringify({
        name: 'expanded-audit-ws',
        engines: { node: '>=24.0.0' },
        dependencies: {},
        devDependencies: {},
        overrides: { lodash: '4.17.21' },
        resolutions: { axios: '1.0.0' },
        pnpm: { overrides: { chalk: '5.0.0' } },
      }),
    );
    write('.pnp.cjs', 'module.exports = {};\n');
    write('deno.lock', '{}');
    write('Package-Lock.json', '{}');
    write('src/.nulweld/hidden.js', "import fs from 'node:fs'; export { fs };\n");
    write(
      'web/evasion.js',
      [
        "export function a(el, iframe, mod, safeUrl) {",
        "  (0, eval)('1');",
        "  globalThis.eval('1');",
        "  window.eval('1');",
        "  self.eval('1');",
        "  eval?.('1');",
        "  Function('return 1')();",
        "  globalThis.Function('return 1')();",
        "  el['innerHTML'] = 'x';",
        "  el.outerHTML = 'x';",
        "  el.insertAdjacentHTML('beforeend', 'x');",
        "  document.write('x');",
        "  document.writeln('x');",
        "  iframe.srcdoc = '<p>x</p>';",
        "  mod.require('node:fs');",
        "  import('node:' + 'fs');",
        "  return import(safeUrl);",
        "}",
      ].join('\n'),
    );
    write(
      'demo/inline.html',
      `<!DOCTYPE html><html><body><script>document.write('x'); const fs = require('node:fs');</script></body></html>`,
    );

    // Legitimate file with simple identifier dynamic import + array literal containing sink names must NOT false-positive
    write(
      'web/legit.js',
      `const FORBIDDEN = new Set(['innerHTML', 'outerHTML', 'srcdoc']);\nexport async function load(url) { return FORBIDDEN.has(url) ? null : import(url); }\n`,
    );

    const res = auditProject({ dir: ws, silent: true });
    assert.equal(res.ok, false);
    const byFile = new Map();
    for (const v of res.violations) {
      if (!byFile.has(v.file)) byFile.set(v.file, []);
      byFile.get(v.file).push(v);
    }

    assert.equal(byFile.has('web/legit.js'), false, `web/legit.js must not false-positive: ${JSON.stringify(byFile.get('web/legit.js'))}`);

    const pkgFields = new Set((byFile.get('package.json') || []).map((v) => v.field));
    assert.ok(pkgFields.has('overrides'));
    assert.ok(pkgFields.has('resolutions'));
    assert.ok(pkgFields.has('pnpm.overrides'));

    assert.ok(byFile.has('.pnp.cjs'));
    assert.ok(byFile.has('deno.lock'));
    assert.ok(byFile.has('Package-Lock.json'));
    assert.ok(byFile.has('src/.nulweld/hidden.js'), 'Nested .nulweld must NOT be skipped');

    const evasionMsgs = (byFile.get('web/evasion.js') || []).map((v) => v.message).join('\n');
    assert.match(evasionMsgs, /indirect eval/i);
    assert.match(evasionMsgs, /globalThis\.eval/i);
    assert.match(evasionMsgs, /window\.eval/i);
    assert.match(evasionMsgs, /self\.eval/i);
    assert.match(evasionMsgs, /eval\(\)/i);
    assert.match(evasionMsgs, /Function\(\)/i);
    assert.match(evasionMsgs, /globalThis\.Function/i);
    assert.match(evasionMsgs, /\['innerHTML'\]/i);
    assert.match(evasionMsgs, /\.outerHTML/i);
    assert.match(evasionMsgs, /\.insertAdjacentHTML/i);
    assert.match(evasionMsgs, /document\.write\b/i);
    assert.match(evasionMsgs, /document\.writeln/i);
    assert.match(evasionMsgs, /\.srcdoc/i);
    assert.match(evasionMsgs, /\.require\(\)/i);
    assert.match(evasionMsgs, /non-literal dynamic import/i);

    const htmlViolations = byFile.get('demo/inline.html') || [];
    assert.ok(htmlViolations.some((v) => v.type === 'forbidden_security_sink' && /document\.write/i.test(v.message)));
    assert.ok(htmlViolations.some((v) => v.type === 'unmapped_import' && v.specifier === 'node:fs'));

    // nulweld.lock.json SHA-256 verification
    const vendorWs = makeTempDir('audit-lock-integrity-');
    const vendorSrc = makeTempDir('audit-lock-src-');
    fs.writeFileSync(path.join(vendorSrc, 'index.js'), 'export const val = 42;\n', 'utf8');
    await addPackage({ source: vendorSrc, as: 'clean-pkg', dir: vendorWs, silent: true });

    const cleanLockAudit = auditProject({ dir: vendorWs, silent: true });
    assert.equal(cleanLockAudit.ok, true, `Clean vendored lockfile should pass: ${JSON.stringify(cleanLockAudit.violations)}`);

    // Tamper with vendored file on disk -> integrity_mismatch
    const vendoredFile = path.join(vendorWs, 'vendor', 'clean-pkg', 'index.js');
    fs.writeFileSync(vendoredFile, 'export const val = 999;\n', 'utf8');
    const tamperedFileAudit = auditProject({ dir: vendorWs, silent: true });
    assert.equal(tamperedFileAudit.ok, false);
    assert.ok(tamperedFileAudit.violations.some((v) => v.type === 'integrity_mismatch'));

    // Restore file but tamper with combined integrity hash in nulweld.lock.json -> integrity_mismatch
    fs.writeFileSync(vendoredFile, 'export const val = 42;\n', 'utf8');
    const lockPath = path.join(vendorWs, 'nulweld.lock.json');
    const lockJson = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    lockJson.packages['clean-pkg'].integrity = `sha256-${'f'.repeat(64)}`;
    fs.writeFileSync(lockPath, JSON.stringify(lockJson, null, 2), 'utf8');
    const tamperedCombinedAudit = auditProject({ dir: vendorWs, silent: true });
    assert.equal(tamperedCombinedAudit.ok, false);
    assert.ok(tamperedCombinedAudit.violations.some((v) => v.type === 'integrity_mismatch' && /Combined SHA-256/i.test(v.message)));
  });

  it('HIGH: build supports bare-relative HTML/CSS URLs, merges existing importmap (preserving nonce/custom imports/scopes), and rewrites inline <script type="module">', async () => {
    const ws = makeTempDir('build-html-css-');
    const appDir = path.join(ws, 'app');
    const fontsDir = path.join(appDir, 'fonts');
    const outDir = path.join(ws, 'dist');
    fs.mkdirSync(fontsDir, { recursive: true });

    fs.writeFileSync(path.join(ws, 'nulweld.json'), JSON.stringify({ imports: { '@nulweld/web': '/packages/core/index.js' } }), 'utf8');
    fs.writeFileSync(path.join(fontsDir, 'demo.woff2'), Buffer.from('woff2-bytes'));
    fs.writeFileSync(path.join(appDir, 'tokens.css'), ':root { --fg: #222; }\n', 'utf8');
    fs.writeFileSync(
      path.join(appDir, 'styles.scss'),
      `@import "tokens.css";\n@font-face { font-family: Demo; src: url(fonts/demo.woff2); }\nbody { color: var(--fg); }\n`,
      'utf8',
    );
    fs.writeFileSync(path.join(appDir, 'helper.ts'), 'export const msg: string = "hi";\n', 'utf8');
    fs.writeFileSync(path.join(appDir, 'app.tsx'), 'export const App = () => <div>Bare</div>;\n', 'utf8');
    fs.writeFileSync(
      path.join(appDir, 'index.html'),
      `<!DOCTYPE html>
<html>
<head>
  <script type="importmap" nonce="csp-nonce-123">
  {
    "imports": { "custom-local": "/helper.ts" },
    "scopes": { "/admin/": { "scoped-dep": "/helper.ts" } }
  }
  </script>
  <link rel="stylesheet" href="styles.scss">
</head>
<body>
  <script type="module" src="app.tsx"></script>
  <script type="module">
    import { msg } from './helper.ts';
    console.log(msg);
  </script>
</body>
</html>`,
      'utf8',
    );

    const built = await buildProject({ dir: appDir, out: outDir, workspaceRoot: ws, silent: true });
    const hashedApp = built.manifest['/app.js'];
    const hashedHelper = built.manifest['/helper.js'];
    const hashedStyles = built.manifest['/styles.css'];
    const hashedTokens = built.manifest['/tokens.css'];
    assert.ok(hashedApp && hashedHelper && hashedStyles && hashedTokens);

    const distHtml = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
    assert.ok(distHtml.includes('nonce="csp-nonce-123"'), 'importmap nonce attribute must be preserved');
    assert.ok(distHtml.includes(path.posix.basename(hashedApp)), 'bare-relative src="app.tsx" must be rewritten');
    assert.ok(distHtml.includes(path.posix.basename(hashedStyles)), 'bare-relative href="styles.scss" must be rewritten');
    assert.ok(distHtml.includes(path.posix.basename(hashedHelper)), 'inline <script type="module"> import must be rewritten');
    assert.ok(distHtml.includes(`<link rel="modulepreload" href="${hashedHelper}">`), 'inline module static dep must be preloaded');

    const mapMatch = distHtml.match(/<script type="importmap"[^>]*>([\s\S]*?)<\/script>/);
    assert.ok(mapMatch);
    const parsedMap = JSON.parse(mapMatch[1]);
    assert.equal(parsedMap.imports['custom-local'], hashedHelper);
    assert.equal(parsedMap.scopes['/admin/']['scoped-dep'], hashedHelper);

    const distCss = fs.readFileSync(path.join(outDir, hashedStyles.slice(1)), 'utf8');
    assert.ok(distCss.includes(path.posix.basename(hashedTokens)), 'bare-relative CSS @import must be rewritten');
    assert.ok(distCss.includes('fonts/demo.woff2'));
  });

  it('HIGH: dev server enforces Host allowlist, Origin on HMR, blocks dotfiles/sensitive files (except /.well-known/), fixes /vendor/ symlink+extensions, and CLI handles -h, --, and boolean=false', async () => {
    const outer = makeTempDir('dev-hardened-');
    const ws = path.join(outer, 'ws');
    const appDir = path.join(ws, 'app');
    const appVendorPkg = path.join(appDir, 'vendor', 'pkg');
    const wellKnownDir = path.join(appDir, '.well-known');
    const gitDir = path.join(appDir, '.git');
    const outsideDir = path.join(outer, 'outside');
    fs.mkdirSync(appVendorPkg, { recursive: true });
    fs.mkdirSync(wellKnownDir, { recursive: true });
    fs.mkdirSync(gitDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(path.join(ws, 'nulweld.json'), JSON.stringify({ imports: {} }), 'utf8');
    fs.writeFileSync(path.join(appDir, 'index.html'), '<!DOCTYPE html><html><body>ok</body></html>', 'utf8');
    fs.writeFileSync(path.join(appDir, '.env'), 'SECRET=1\n', 'utf8');
    fs.writeFileSync(path.join(appDir, '.env.local'), 'SECRET=2\n', 'utf8');
    fs.writeFileSync(path.join(gitDir, 'config'), '[core]\n', 'utf8');
    fs.writeFileSync(path.join(appDir, 'cert.pem'), 'PRIVATE\n', 'utf8');
    fs.writeFileSync(path.join(appDir, 'priv.key'), 'KEY\n', 'utf8');
    fs.writeFileSync(path.join(appDir, 'data.sqlite'), 'SQLITE\n', 'utf8');
    fs.writeFileSync(path.join(appDir, 'data.sqlite-wal'), 'WAL\n', 'utf8');
    fs.writeFileSync(path.join(appDir, 'app.db'), 'DB\n', 'utf8');
    fs.writeFileSync(path.join(appDir, 'project.json'), '{"name":"app"}\n', 'utf8');
    fs.writeFileSync(path.join(appDir, 'nulweld.json'), '{"imports":{}}\n', 'utf8');
    fs.writeFileSync(path.join(wellKnownDir, 'security.txt'), 'Contact: security@example.invalid\n', 'utf8');
    fs.writeFileSync(path.join(appVendorPkg, 'widget.tsx'), 'export const V = () => <b>vendor-tsx</b>;\n', 'utf8');
    fs.writeFileSync(path.join(appVendorPkg, 'theme.scss'), '$c: #123456; .v { color: $c; }\n', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'leak.js'), 'export const leaked = 1;\n', 'utf8');

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    // NOTE: rootVendorDir (`ws/vendor`) intentionally does NOT exist!
    fs.symlinkSync(outsideDir, path.join(appDir, 'vendor', 'escaped'), linkType);

    const dev = await startDevServer({ dir: appDir, port: 0, workspaceRoot: ws, silent: true });
    try {
      // 1. Host header DNS-rebinding rejection
      const evilHostRes = await rawHttpGet(dev.port, '/', { Host: 'evil.attacker.example' });
      assert.equal(evilHostRes.status, 403);

      // HTTP/1.0 without Host header is allowed
      const http10Status = await new Promise((resolve, reject) => {
        const sock = net.connect({ host: '127.0.0.1', port: dev.port }, () => {
          sock.write('GET / HTTP/1.0\r\n\r\n');
        });
        let data = '';
        sock.on('data', (c) => { data += c.toString('utf8'); });
        sock.on('end', () => {
          const m = data.match(/HTTP\/1\.[01]\s+(\d+)/);
          resolve(m ? Number(m[1]) : 0);
        });
        sock.on('error', reject);
      });
      assert.equal(http10Status, 200);

      // 2. /__nulweld_hmr rejects non-GET (405) and cross-origin Origin (403)
      const hmrPost = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: dev.port, path: '/__nulweld_hmr', method: 'POST' }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
        req.end();
      });
      assert.equal(hmrPost, 405);

      const hmrCrossOrigin = await rawHttpGet(dev.port, '/__nulweld_hmr', { Origin: 'http://evil.example' });
      assert.equal(hmrCrossOrigin.status, 403);

      // 3. Dotfiles & sensitive files blocked with 403, while /.well-known/ is allowed
      for (const secretPath of [
        '/.env',
        '/.env.local',
        '/.git/config',
        '/cert.pem',
        '/priv.key',
        '/data.sqlite',
        '/data.sqlite-wal',
        '/app.db',
        '/project.json',
        '/nulweld.json',
      ]) {
        const res = await rawHttpGet(dev.port, secretPath);
        assert.equal(res.status, 403, `Expected 403 for sensitive path ${secretPath}, got ${res.status}`);
      }
      const wkRes = await rawHttpGet(dev.port, '/.well-known/security.txt');
      assert.equal(wkRes.status, 200);
      assert.ok(wkRes.body.includes('Contact:'));

      // 4. /vendor/ symlink escape returns 403 even when rootVendorDir doesn't exist, and .tsx/.scss fallbacks work
      const vendorEscape = await rawHttpGet(dev.port, '/vendor/escaped/leak.js');
      assert.equal(vendorEscape.status, 403);

      const vendorTsx = await rawHttpGet(dev.port, '/vendor/pkg/widget.js');
      assert.equal(vendorTsx.status, 200);
      assert.ok(vendorTsx.body.includes('vendor-tsx'));

      const vendorScss = await rawHttpGet(dev.port, '/vendor/pkg/theme.css');
      assert.equal(vendorScss.status, 200);
      assert.ok(vendorScss.body.includes('#123456'));
    } finally {
      await dev.close();
    }

    // 5. CLI arg parser: -h, -- end-of-options, --flag=false
    const helpShort = spawnSync(process.execPath, [CLI_ENTRY, '-h'], { encoding: 'utf8' });
    assert.equal(helpShort.status, 0);
    assert.ok(helpShort.stdout.includes('NULWELD'));

    const endOfOpts = spawnSync(process.execPath, [CLI_ENTRY, 'init', '--', '--help'], { cwd: outer, encoding: 'utf8' });
    // `--help` after `--` is treated as target directory name, NOT help flag (or rejected/created as dir, never prints help)
    assert.equal(endOfOpts.stdout.includes('Workspace Scaffolding & Generators'), false);

    const falseBool = spawnSync(process.execPath, [CLI_ENTRY, 'audit', '--help=false', ws], { encoding: 'utf8' });
    assert.equal(falseBool.status, 0, falseBool.stderr);
    assert.ok(falseBool.stdout.includes('Nulweld Audit PASSED'));
  });

  it('H-11, M-25, M-26: buildProject excludes dotfiles/secrets/DBs/.d.mts/*.test.tsx, safely rewrites HTML tags/head, and keeps prefix .mjs modules', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-build-h11-'));
    tempDirs.push(ws);
    const appDir = path.join(ws, 'app');
    const outDir = path.join(ws, 'dist');
    const write = (rel, content) => {
      const full = path.join(ws, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };

    write(
      'nulweld.json',
      JSON.stringify({
        name: 'h11-app',
        imports: {
          '@nulweld/web': '/packages/core/index.js',
          'my-prefix/': '/vendor/my-prefix/',
        },
      }),
    );
    write('packages/core/index.js', 'export const core = 1;\n');
    write('vendor/my-prefix/mod.mjs', 'export const prefMod = 42;\n');
    write('vendor/my-prefix/sync-styles.mjs', 'export const tooling = true;\n');
    write('vendor/my-prefix/mod.test.mjs', 'export const t = true;\n');
    write('vendor/my-prefix/.env', 'VENDOR_SECRET=1\n');

    // Public app files + sensitive/hidden/test/declaration files that MUST be excluded
    write('app/main.tsx', 'export const app = <div>ok</div>;\n');
    write('app/styles.css', 'body { color: inherit; }\n');
    write('app/.well-known/security.txt', 'Contact: mailto:sec@example.com\n');
    write('app/.env', 'DB_PASS=secret\n');
    write('app/.env.production', 'API_KEY=secret\n');
    write('app/.hidden/leak.js', 'export const secret = 1;\n');
    write('app/cert.pem', 'PRIVATE\n');
    write('app/private.key', 'KEY\n');
    write('app/ca.crt', 'CERT\n');
    write('app/store.sqlite', 'SQLITE\n');
    write('app/store.db', 'DB\n');
    write('app/debug.log', 'LOG\n');
    write('app/types.d.mts', 'export declare const x: number;\n');
    write('app/types.d.cts', 'export declare const y: number;\n');
    write('app/widget.test.tsx', 'export const testA = 1;\n');
    write('app/widget.spec.jsx', 'export const specB = 2;\n');

    // M-25: HTML with commented-out <script>/ </head> and inline script strings mentioning <script src=...> and </head>
    write(
      'app/index.html',
      [
        '<!DOCTYPE html>',
        '<html>',
        '<head>',
        '  <title>H11</title>',
        '  <!-- <link rel="stylesheet" href="./styles.css"> </head> -->',
        '  <link rel="stylesheet" href="./styles.css">',
        '  <script>const sample = "<script src=\\"./main.tsx\\"></script></head>";</script>',
        '</head>',
        '<body>',
        '  <script type="module" src="./main.tsx"></script>',
        '</body>',
        '</html>',
      ].join('\n'),
    );

    const built = await buildProject({ dir: appDir, out: outDir, workspaceRoot: ws, silent: true });
    const emittedSet = new Set(built.files.map((f) => f.original));

    // H-11: sensitive/hidden/test/declaration files MUST NOT be emitted into dist/
    for (const forbidden of [
      '/.env',
      '/.env.production',
      '/.hidden/leak.js',
      '/cert.pem',
      '/private.key',
      '/ca.crt',
      '/store.sqlite',
      '/store.db',
      '/debug.log',
      '/types.d.mts',
      '/types.d.cts',
      '/widget.test.tsx',
      '/widget.spec.jsx',
      '/vendor/my-prefix/.env',
      '/vendor/my-prefix/mod.test.mjs',
      '/vendor/my-prefix/sync-styles.mjs',
    ]) {
      assert.equal(emittedSet.has(forbidden), false, `Forbidden file leaked into dist: ${forbidden}`);
      assert.equal(fs.existsSync(path.join(outDir, forbidden.slice(1))), false, `Forbidden file written on disk: ${forbidden}`);
    }

    // /.well-known/security.txt IS preserved
    assert.ok(fs.existsSync(path.join(outDir, '.well-known', 'security.txt')));

    // M-26: `.mjs` inside prefix dir IS preserved and hashed
    assert.ok(emittedSet.has('/vendor/my-prefix/mod.mjs'), 'Prefix directory .mjs module must be emitted');
    assert.match(built.prodImports['my-prefix/mod.mjs'], /^\/vendor\/my-prefix\/mod\.[0-9a-f]{8}\.mjs$/);

    // M-25: HTML comment and inline script string MUST remain untouched, and modulepreload must be before the REAL </head>
    const outHtml = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
    assert.ok(
      outHtml.includes('<!-- <link rel="stylesheet" href="./styles.css"> </head> -->'),
      'HTML comment must NOT have href rewritten or preload injected inside comment',
    );
    assert.ok(
      outHtml.includes('const sample = "<script src=\\"./main.tsx\\"></script></head>";'),
      'Inline script string literal must NOT be corrupted by HTML attr or </head> rewriting',
    );
    const realHeadCloseIdx = outHtml.lastIndexOf('</head>');
    const preloadIdx = outHtml.indexOf('<link rel="modulepreload"');
    assert.ok(preloadIdx > outHtml.indexOf('const sample ='), 'modulepreload must be injected after inline script');
    assert.ok(preloadIdx < realHeadCloseIdx, 'modulepreload must be injected before the real </head>');
  });

  it('H-12 & Low audit: blocks nulweld.json CDN URLs, createRequire aliases, </script > whitespace, bound dynamic import(ident), CSS string comments, and global.eval', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-audit-h12-'));
    tempDirs.push(ws);
    const write = (rel, content) => {
      const full = path.join(ws, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };

    // 1. nulweld.json CDN URL bypass in both `imports` and `scopes`
    write(
      'nulweld.json',
      JSON.stringify({
        name: 'audit-h12',
        imports: {
          'evil-cdn': 'https://esm.sh/lodash',
          'evil-proto-rel': '//cdn.evil.example/a.js',
          'local-ok': '/vendor/ok.js',
        },
        scopes: {
          '/app/': {
            'scoped-cdn': 'https://unpkg.com/pkg/index.js',
          },
        },
      }),
    );

    // 2. Browser file using the CDN alias (must fail unmapped_import too since CDN entry was refused!)
    //    AND bound dynamic import(ident) for node:*, CDN, and protocol-relative URLs
    //    AND global.eval / global.Function
    write(
      'src/browser-bypasses.js',
      [
        "import x from 'evil-cdn';",
        "const modName = 'node:fs';",
        'const cdnUrl = "https://esm.sh/react";',
        'let protoUrl = `//cdn.evil.example/lib.js`;',
        'export async function bad(runtimeParam) {',
        '  await import(modName);',
        '  await import(cdnUrl);',
        '  await import(protoUrl);',
        '  global.eval("1");',
        '  global.Function("return 1")();',
        '  return import(runtimeParam);',
        '}',
        'export { x };',
      ].join('\n'),
    );

    // Legitimate browser file using runtime parameter `import(url)` AND shadowed param must NOT false-positive
    write(
      'src/browser-legit.js',
      [
        'const UNRELATED_URL = "https://example.com/docs";',
        'export async function loadExt(url) {',
        '  return import(url);',
        '}',
        'export const loadArrow = (UNRELATED_URL) => import(UNRELATED_URL);',
        'export const docs = UNRELATED_URL;',
      ].join('\n'),
    );

    // 3. Node file using createRequire alias bypass + direct chained createRequire()()
    write(
      'scripts/req-bypass.mjs',
      [
        "import { createRequire as makeReq } from 'node:module';",
        'const req = makeReq(import.meta.url);',
        "export const a = req('left-pad');",
        "export const b = makeReq(import.meta.url)('is-odd');",
      ].join('\n'),
    );

    // 4. HTML </script > whitespace closing-tag bypass
    write(
      'src/index.html',
      [
        '<!DOCTYPE html><html><head>',
        '<script src="https://evil.cdn/x.js"></script >',
        '<script>document.write("xss")</script   >',
        '</head><body></body></html>',
      ].join('\n'),
    );

    // 5. CSS string-contained `/*` hiding external CDN url(...)
    write(
      'src/style.css',
      `a::before { content: "/*"; } b { background: url(https://evil.cdn/bg.png); } c::after { content: "*/"; }\n`,
    );

    const res = auditProject({ dir: ws, silent: true });
    assert.equal(res.ok, false);

    const byFile = new Map();
    for (const v of res.violations) {
      if (!byFile.has(v.file)) byFile.set(v.file, []);
      byFile.get(v.file).push(v);
    }

    // Legit file with runtime param & shadowed arrow param must have ZERO violations
    assert.equal(byFile.has('src/browser-legit.js'), false, `Unexpected violations: ${JSON.stringify(byFile.get('src/browser-legit.js'))}`);

    // 1. nulweld.json CDN violations
    const cfgViolations = byFile.get('nulweld.json') || [];
    assert.ok(cfgViolations.some((v) => v.type === 'external_importmap_url' && v.specifier === 'https://esm.sh/lodash'));
    assert.ok(cfgViolations.some((v) => v.type === 'external_importmap_url' && v.specifier === '//cdn.evil.example/a.js'));
    assert.ok(cfgViolations.some((v) => v.type === 'external_importmap_url' && v.specifier === 'https://unpkg.com/pkg/index.js'));

    // 2. Browser bound dynamic imports + refused CDN alias + global.eval/Function
    const brViolations = byFile.get('src/browser-bypasses.js') || [];
    assert.ok(brViolations.some((v) => v.type === 'unmapped_import' && v.specifier === 'evil-cdn'));
    assert.ok(brViolations.some((v) => v.type === 'unmapped_import' && v.specifier === 'node:fs'));
    assert.ok(brViolations.some((v) => v.type === 'unmapped_import' && v.specifier === 'https://esm.sh/react'));
    assert.ok(brViolations.some((v) => v.type === 'unmapped_import' && v.specifier === '//cdn.evil.example/lib.js'));
    assert.ok(brViolations.some((v) => v.type === 'forbidden_security_sink' && /global\.eval/.test(v.message)));
    assert.ok(brViolations.some((v) => v.type === 'forbidden_security_sink' && /global\.Function/.test(v.message)));

    // 3. createRequire aliases caught
    const reqViolations = byFile.get('scripts/req-bypass.mjs') || [];
    assert.ok(reqViolations.some((v) => v.type === 'unmapped_import' && v.specifier === 'left-pad'));
    assert.ok(reqViolations.some((v) => v.type === 'unmapped_import' && v.specifier === 'is-odd'));

    // 4. HTML </script > whitespace caught
    const htmlViolations = byFile.get('src/index.html') || [];
    assert.ok(htmlViolations.some((v) => v.type === 'external_cdn_asset' && v.specifier === 'https://evil.cdn/x.js'));
    assert.ok(htmlViolations.some((v) => v.type === 'forbidden_security_sink' && /document\.write/.test(v.message)));

    // 5. CSS string-aware comment stripping catches hidden CDN url()
    const cssViolations = byFile.get('src/style.css') || [];
    assert.ok(cssViolations.some((v) => v.type === 'external_cdn_asset' && v.specifier === 'https://evil.cdn/bg.png'));
  });

  it('M-23, M-24, M-27, M-29: allowColon option, buildAllowedHostnames + --allowed-hosts, corrupt vendor manifest refusal, and HMR pending clone guard', async () => {
    // M-23: hasUnsafeRawPath blocks colons by default, allows when { allowColon: true }, still blocks traversal
    assert.equal(hasUnsafeRawPath('/api/orders/ORD:123'), true);
    assert.equal(hasUnsafeRawPath('/api/orders/ORD%3A123'), true);
    assert.equal(hasUnsafeRawPath('/api/orders/ORD:123', { allowColon: true }), false);
    assert.equal(hasUnsafeRawPath('/api/orders/ORD%3A123', { allowColon: true }), false);
    assert.equal(hasUnsafeRawPath('/api/../secret:1', { allowColon: true }), true);
    assert.equal(hasUnsafeRawPath('/api/%5csecret:1', { allowColon: true }), true);

    // M-24: buildAllowedHostnames includes local interface IPs on 0.0.0.0 / :: and custom allowedHosts
    const allowWildcard = buildAllowedHostnames('0.0.0.0', ['my-lan.local', 'PREVIEW.EXAMPLE']);
    assert.ok(allowWildcard.has('localhost'));
    assert.ok(allowWildcard.has('127.0.0.1'));
    assert.ok(allowWildcard.has('my-lan.local'));
    assert.ok(allowWildcard.has('preview.example'));

    const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-allowed-host-'));
    tempDirs.push(appDir);
    fs.writeFileSync(path.join(appDir, 'index.html'), '<!DOCTYPE html><html><body>ok</body></html>', 'utf8');
    const dev = await startDevServer({
      dir: appDir,
      port: 0,
      host: '127.0.0.1',
      allowedHosts: ['dev-alias.local'],
      workspaceRoot: appDir,
      silent: true,
    });
    try {
      const okRes = await new Promise((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port: dev.port, path: '/', headers: { Host: `dev-alias.local:${dev.port}` } },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          },
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(okRes, 200, 'Custom allowedHosts entry must be accepted');

      const colonStaticRes = await new Promise((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port: dev.port, path: '/index.html:Zone.Identifier' },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          },
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(colonStaticRes, 403, 'Static disk path containing colon must still return 403');
    } finally {
      await dev.close();
    }

    // M-27: addPackage refuses to overwrite corrupt nulweld.json or nulweld.lock.json
    const vendorWs = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-vendor-corrupt-'));
    tempDirs.push(vendorWs);
    const srcLib = path.join(vendorWs, 'sample-lib.js');
    fs.writeFileSync(srcLib, 'export const ok = 1;\n', 'utf8');
    const corruptJson = '{ "name": "important-workspace", BROKEN ';
    fs.writeFileSync(path.join(vendorWs, 'nulweld.json'), corruptJson, 'utf8');
    await assert.rejects(
      () => addPackage({ source: srcLib, as: 'sample-lib', dir: vendorWs, silent: true }),
      /Refusing to overwrite corrupt nulweld\.json/i,
    );
    assert.equal(
      fs.readFileSync(path.join(vendorWs, 'nulweld.json'), 'utf8'),
      corruptJson,
      'Corrupt nulweld.json must remain untouched on failure',
    );
    assert.equal(fs.existsSync(path.join(vendorWs, 'vendor', 'sample-lib')), false, 'Vendor dir must not be swapped on corrupt manifest');

    fs.writeFileSync(path.join(vendorWs, 'nulweld.json'), JSON.stringify({ name: 'valid', imports: {} }), 'utf8');
    const corruptLock = '{ invalid lock';
    fs.writeFileSync(path.join(vendorWs, 'nulweld.lock.json'), corruptLock, 'utf8');
    await assert.rejects(
      () => addPackage({ source: srcLib, as: 'sample-lib', dir: vendorWs, silent: true }),
      /Refusing to overwrite corrupt nulweld\.lock\.json/i,
    );
    assert.equal(
      fs.readFileSync(path.join(vendorWs, 'nulweld.lock.json'), 'utf8'),
      corruptLock,
      'Corrupt nulweld.lock.json must remain untouched on failure',
    );

    // M-29: HMR CSS hot-swap tags pending clones and decodes URI pathnames
    assert.ok(HMR_CLIENT_SCRIPT.includes('data-nulweld-hmr-pending'));
    assert.ok(HMR_CLIENT_SCRIPT.includes('pendingSwaps'));
    assert.ok(HMR_CLIENT_SCRIPT.includes('decodeURIComponent'));
  });
});
