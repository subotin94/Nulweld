import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { VERSION, createApp } from '../../packages/core/index.js';
import { createRouter } from '../../packages/router/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const readVersion = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8')).version;

describe('framework version', () => {
  it('VERSION matches the root and every package manifest', () => {
    assert.equal(VERSION, readVersion('package.json'));
    for (const dir of fs.readdirSync(path.join(ROOT, 'packages'))) {
      const rel = path.join('packages', dir, 'package.json');
      if (fs.existsSync(path.join(ROOT, rel))) assert.equal(readVersion(rel), VERSION, rel);
    }
  });

  it('the lockstep bump rewrites packages/core/version.js', async () => {
    const os = await import('node:os');
    const { bumpWorkspaceVersions } = await import('../../scripts/publish-packages.mjs');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-bump-version-'));
    try {
      fs.mkdirSync(path.join(tmp, 'packages', 'core'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'x', version: '0.0.1' }));
      fs.writeFileSync(path.join(tmp, 'packages', 'core', 'package.json'), JSON.stringify({ name: '@nulweld/web', version: '0.0.1' }));
      const versionFile = path.join(tmp, 'packages', 'core', 'version.js');
      fs.writeFileSync(versionFile, "// header kept\nexport const VERSION = '0.0.1';\n");
      const res = bumpWorkspaceVersions('9.8.7', { rootDir: tmp, silent: true });
      assert.ok(res.updatedFiles.includes('packages/core/version.js'));
      assert.equal(fs.readFileSync(versionFile, 'utf8'), "// header kept\nexport const VERSION = '9.8.7';\n");

      fs.writeFileSync(versionFile, 'export const NOPE = 1;\n');
      assert.throws(() => bumpWorkspaceVersions('9.8.8', { rootDir: tmp, silent: true }), /Cannot find "export const VERSION/);
      assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'package.json'), 'utf8')).version, '9.8.7', 'nothing written when a target is invalid');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('official plugins report the real version instead of a hard-coded 0.1.0', () => {
    const app = createApp(() => null);
    app.use(createRouter({ routes: [{ path: '/', component: () => null }], mode: 'memory' }));
    const router = app.plugins.find((p) => /router/i.test(p.name));
    assert.ok(router, 'router plugin is registered');
    assert.equal(router.version, VERSION);
    for (const rel of ['packages/components/services.js', 'packages/http/index.js', 'packages/i18n/index.js', 'packages/router/index.js']) {
      assert.ok(!/version:\s*'\d/.test(fs.readFileSync(path.join(ROOT, rel), 'utf8')), `${rel} has no literal plugin version`);
    }
  });
});
