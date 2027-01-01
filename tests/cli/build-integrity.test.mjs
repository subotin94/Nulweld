import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildProject } from '../../packages/cli/lib/builder.mjs';

const tempDirs = [];
function makeApp(files) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-build-integrity-'));
  tempDirs.push(ws);
  const all = {
    'nulweld.json': JSON.stringify({ workspace: { scope: '@ws' }, imports: {} }),
    'apps/web/project.json': JSON.stringify({ name: 'web', projectType: 'application', runtime: 'browser' }),
    'apps/web/index.html': '<!doctype html><html><body><script type="module" src="./app.ts"></script></body></html>',
    ...files,
  };
  for (const [rel, content] of Object.entries(all)) {
    const abs = path.join(ws, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return ws;
}
const build = (ws) =>
  buildProject({ dir: path.join(ws, 'apps/web'), out: path.join(ws, 'dist/web'), workspaceRoot: ws, silent: true });

function readAllJs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { recursive: true })) {
    const abs = path.join(dir, String(entry));
    if (abs.endsWith('.js') && fs.statSync(abs).isFile()) out.push(fs.readFileSync(abs, 'utf8'));
  }
  return out;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe('build integrity', () => {
  it('fails on a relative import of a file that does not exist', async () => {
    const ws = makeApp({ 'apps/web/app.ts': "import x from './does-not-exist.ts';\nconsole.log(x);\n" });
    await assert.rejects(build(ws), /unresolved import[\s\S]*apps\/web\/app\.ts[\s\S]*does-not-exist\.ts[\s\S]*file not found/);
    assert.ok(!fs.existsSync(path.join(ws, 'dist/web')), 'no partial output is written');
  });

  it('fails on a bare specifier with no import map entry', async () => {
    const ws = makeApp({ 'apps/web/app.ts': "import { nope } from '@totally/missing';\nconsole.log(nope);\n" });
    await assert.rejects(build(ws), /unresolved import[\s\S]*@totally\/missing[\s\S]*no import map entry/);
  });

  it('lets declared externals through: the externals option and project.json build options', async () => {
    const appTs = "const cfg = await import('/runtime-config.js');\nimport 'optional-peer/sub';\nconsole.log(cfg);\n";
    const viaOption = makeApp({ 'apps/web/app.ts': appTs });
    await assert.rejects(build(viaOption), /unresolved imports[\s\S]*externals/);
    const built = await buildProject({
      dir: path.join(viaOption, 'apps/web'),
      out: path.join(viaOption, 'dist/web'),
      workspaceRoot: viaOption,
      silent: true,
      externals: ['/runtime-config.js', 'optional-peer/'],
    });
    assert.ok(built);
    const js = readAllJs(path.join(viaOption, 'dist/web')).join('\n');
    assert.ok(js.includes('/runtime-config.js') && js.includes('optional-peer/sub'), 'external specifiers are kept verbatim');

    const viaProject = makeApp({
      'apps/web/app.ts': appTs,
      'apps/web/project.json': JSON.stringify({
        name: 'web',
        projectType: 'application',
        runtime: 'browser',
        targets: { build: { options: { externals: ['/runtime-config.js', 'optional-peer/*'] } } },
      }),
    });
    assert.ok(await build(viaProject));
    // An external never hides a different unresolved import.
    fs.writeFileSync(path.join(viaProject, 'apps/web/app.ts'), appTs + "import './gone.ts';\n");
    await assert.rejects(build(viaProject), /1 unresolved import:[\s\S]*gone\.ts/);
  });

  it('builds resolvable relative, extensionless and dynamic imports', async () => {
    const ws = makeApp({
      'apps/web/app.ts': "import { a } from './a.ts';\nimport { b } from './b';\nconst c = await import('./c.ts');\nconsole.log(a, b, c);\n",
      'apps/web/a.ts': 'export const a: number = 1;\n',
      'apps/web/b.ts': 'export const b: number = 2;\n',
      'apps/web/c.ts': 'export const c: number = 3;\n',
    });
    const built = await build(ws);
    assert.ok(built);
    const js = readAllJs(path.join(ws, 'dist/web')).join('\n');
    assert.ok(!/from\s+['"][^'"]+\.ts['"]/.test(js), 'no .ts specifier is left in the output');
  });

  it('never embeds absolute build-machine paths in sourceURL comments', async () => {
    const ws = makeApp({
      'nulweld.json': JSON.stringify({ workspace: { scope: '@ws' }, imports: { '@nulweld/web': '/packages/core/index.js' } }),
      'apps/web/app.ts': "import { view } from './view.tsx';\nconsole.log(view);\n",
      'apps/web/view.tsx': 'export const view: unknown = <div>hi</div>;\n',
    });
    await build(ws);
    const sources = readAllJs(path.join(ws, 'dist/web'));
    const urls = sources.flatMap((code) => [...code.matchAll(/\/\/# sourceURL=(.*)/g)].map((m) => m[1].trim()));
    assert.ok(urls.length >= 2, 'compiled TS/TSX keeps a sourceURL');
    for (const url of urls) {
      assert.ok(!path.isAbsolute(url) && !/^[A-Za-z]:[\\/]/.test(url) && !url.includes('\\'), `sourceURL must be relative POSIX: ${url}`);
    }
    assert.ok(urls.includes('apps/web/view.tsx'));
    for (const code of sources) assert.ok(!code.includes(ws), 'the workspace path must not appear in output');
  });
});
