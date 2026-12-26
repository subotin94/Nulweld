import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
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
  it('CRITICAL: blocks dev-server symlink escapes across ancestor dirs & extension/index fallbacks, while allowing valid ..foo.js filenames', async () => {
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

    // Valid filename starting with `..` MUST be allowed (fixes rel.startsWith('..') false positive)
    assert.equal(resolveSafePath(appDir, '/..foo.js'), path.join(appDir, '..foo.js'));
    // Non-existent path inside a symlinked directory escaping rootDir MUST be rejected via ancestor realpath check
    assert.equal(resolveSafePath(appDir, '/linked-dir/does-not-exist'), null);
    assert.equal(resolveSafePath(appDir, '/linked-dir/secret'), null);

    // Also try creating a file symlink (works on POSIX and Windows Developer Mode; skip file-symlink-only assertions if EPERM)
    let hasFileSymlink = false;
    try {
      fs.symlinkSync(path.join(outsideSecretDir, 'secret.js'), path.join(appDir, 'escaped-ext.js'), 'file');
      fs.symlinkSync(path.join(outsideSecretDir, 'secret.tsx'), path.join(appDir, 'escaped-ts.tsx'), 'file');
      fs.symlinkSync(path.join(outsideSecretDir, 'secret.scss'), path.join(appDir, 'escaped-style.scss'), 'file');
      fs.symlinkSync(path.join(outsideSecretDir, 'index.html'), path.join(subDir, 'index.html'), 'file');
      hasFileSymlink = true;
    } catch {
      // Unprivileged Windows without Developer Mode blocks file symlinks; directory junction tests still cover ancestor escape
    }

    const dev = await startDevServer({ dir: appDir, port: 0, workspaceRoot: appDir, silent: true });
    try {
      // Valid `..foo.js` serves 200
      const validDotDot = await rawHttpGet(dev.port, '/..foo.js');
      assert.equal(validDotDot.status, 200);
      assert.ok(validDotDot.body.includes('valid-filename'));

      // Symlinked directory traversal & extensionless fallback through symlinked dir -> 403
      for (const bad of ['/linked-dir/secret.js', '/linked-dir/secret', '/linked-dir/', '/linked-dir/secret.css']) {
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

  it('HIGH: nulweld add blocks HTTP redirects, hop overflow, forbidden filenames, oversized downloads, and preserves existing vendor dir on failure', async () => {
    const projDir = makeTempDir('add-hardened-');
    const srcPkg = makeTempDir('add-existing-');
    fs.writeFileSync(path.join(srcPkg, 'index.js'), 'export const version = "good-v1";\n', 'utf8');

    // Seed an existing vendored package first
    await addPackage({ source: srcPkg, as: 'my-lib', dir: projDir, silent: true });
    const existingFile = path.join(projDir, 'vendor', 'my-lib', 'index.js');
    assert.ok(fs.readFileSync(existingFile, 'utf8').includes('good-v1'));

    const origFetch = globalThis.fetch;
    try {
      // 1. 302 downgrade from HTTPS -> HTTP blocked
      globalThis.fetch = async (url, init) => {
        assert.equal(init?.redirect, 'manual');
        return new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data' },
        });
      };
      await assert.rejects(
        () => addPackage({ source: 'https://cdn.example.com/lib.js', as: 'my-lib', dir: projDir, silent: true }),
        /non-HTTPS/i
      );
      // Pre-existing vendor dir MUST still be intact!
      assert.ok(fs.readFileSync(existingFile, 'utf8').includes('good-v1'));

      // 2. Redirect hop cap enforced
      globalThis.fetch = async () =>
        new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/next.js' } });
      await assert.rejects(
        () => addPackage({ source: 'https://cdn.example.com/start.js', as: 'my-lib', dir: projDir, silent: true, maxRedirects: 2 }),
        /Too many redirects/i
      );

      // 3. Forbidden filename (`package.json`) via direct URL or redirect blocked
      globalThis.fetch = async () => new Response('{"name":"evil"}', { status: 200 });
      await assert.rejects(
        () => addPackage({ source: 'https://cdn.example.com/package.json', as: 'my-lib', dir: projDir, silent: true }),
        /forbidden manifest file/i
      );

      let hop = 0;
      globalThis.fetch = async () => {
        hop++;
        if (hop === 1) {
          return new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/package.json' } });
        }
        return new Response('{"name":"evil"}', { status: 200 });
      };
      await assert.rejects(
        () => addPackage({ source: 'https://cdn.example.com/safe.js', as: 'my-lib', dir: projDir, silent: true }),
        /forbidden manifest file/i
      );

      // 4. Oversized response blocked (both via Content-Length and streamed body)
      globalThis.fetch = async () =>
        new Response('x'.repeat(200), { status: 200, headers: { 'content-length': '200' } });
      await assert.rejects(
        () => addPackage({ source: 'https://cdn.example.com/big.js', as: 'my-lib', dir: projDir, silent: true, maxBytes: 64 }),
        /exceeds maximum allowed size/i
      );

      // Existing package STILL intact after every failed attempt!
      assert.ok(fs.readFileSync(existingFile, 'utf8').includes('good-v1'));

      // 5. Valid HTTPS redirect succeeds and atomically updates vendor/my-lib
      let okHop = 0;
      globalThis.fetch = async () => {
        okHop++;
        if (okHop === 1) {
          return new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/v2/index.js' } });
        }
        return new Response('export const version = "good-v2";\n', { status: 200 });
      };
      await addPackage({ source: 'https://cdn.example.com/latest.js', as: 'my-lib', dir: projDir, silent: true, maxBytes: 1024 });
      assert.ok(fs.readFileSync(existingFile, 'utf8').includes('good-v2'));
    } finally {
      globalThis.fetch = origFetch;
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
});
