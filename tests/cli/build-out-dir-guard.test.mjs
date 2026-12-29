import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildProject } from '../../packages/cli/lib/builder.mjs';

const tempDirs = [];
function makeWorkspace() {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-out-guard-'));
  tempDirs.push(ws);
  const write = (rel, content) => {
    const abs = path.join(ws, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  };
  write('nulweld.json', JSON.stringify({ workspace: { scope: '@ws' }, imports: {} }));
  write('apps/web/project.json', JSON.stringify({ name: 'web', projectType: 'application', runtime: 'browser' }));
  write('apps/web/index.html', '<!doctype html><html><body><script type="module" src="./app.js"></script></body></html>');
  write('apps/web/app.js', 'console.log("web");\n');
  write('apps/api/project.json', JSON.stringify({ name: 'api', projectType: 'application', runtime: 'node' }));
  write('apps/api/main.js', 'export const api = true;\n');
  write('libs/shared/project.json', JSON.stringify({ name: 'shared', projectType: 'library', runtime: 'isomorphic' }));
  write('libs/shared/index.js', 'export const shared = true;\n');
  return ws;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe('build --out never clears other workspace projects', () => {
  const cases = [
    ['the libs layout directory', 'libs'],
    ['a sibling library root', 'libs/shared'],
    ['a sibling application root', 'apps/api'],
    ['the apps layout directory', 'apps'],
    ['the .nulweld cache directory', '.nulweld'],
  ];
  for (const [label, rel] of cases) {
    it(`refuses --out pointing at ${label}`, async () => {
      const ws = makeWorkspace();
      await assert.rejects(
        buildProject({
          dir: path.join(ws, 'apps/web'),
          out: path.join(ws, rel),
          workspaceRoot: ws,
          silent: true,
        }),
        /Refusing to clear output directory/,
      );
      assert.ok(fs.existsSync(path.join(ws, 'libs/shared/index.js')), 'library source must survive');
      assert.ok(fs.existsSync(path.join(ws, 'apps/api/main.js')), 'sibling app source must survive');
      assert.ok(fs.existsSync(path.join(ws, 'apps/web/app.js')), 'app source must survive');
    });
  }

  it('still builds into a dedicated dist directory, including one nested inside another project', async () => {
    const ws = makeWorkspace();
    const built = await buildProject({
      dir: path.join(ws, 'apps/web'),
      out: path.join(ws, 'dist/apps/web'),
      workspaceRoot: ws,
      silent: true,
    });
    assert.ok(built);
    assert.ok(fs.existsSync(path.join(ws, 'dist/apps/web/index.html')));
    await buildProject({
      dir: path.join(ws, 'apps/web'),
      out: path.join(ws, 'apps/api/public-build'),
      workspaceRoot: ws,
      silent: true,
    });
    assert.ok(fs.existsSync(path.join(ws, 'apps/api/main.js')));
  });
});
