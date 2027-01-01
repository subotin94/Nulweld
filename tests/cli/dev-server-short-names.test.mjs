import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { startDevServer } from '../../packages/cli/lib/dev-server.mjs';

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** Windows 8.3 alias of a file name inside `dir`, or null when the volume has none. */
function shortNameOf(dir, name) {
  try {
    const out = execFileSync('cmd.exe', ['/d', '/c', 'dir', '/x', '/a'], { cwd: dir, encoding: 'utf8' });
    for (const line of out.split(/\r?\n/)) {
      if (!line.trimEnd().endsWith(` ${name}`)) continue;
      const alias = line.trim().split(/\s+/).at(-2);
      if (alias && alias.includes('~') && alias.toLowerCase() !== name.toLowerCase()) return alias;
    }
  } catch {
    // not Windows, or `dir` unavailable
  }
  return null;
}

describe('dev server blocklist and Windows 8.3 short names', () => {
  it('blocks sensitive files requested through their short-name alias', async (t) => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-dev-8dot3-'));
    tempDirs.push(ws);
    fs.writeFileSync(path.join(ws, 'index.html'), '<!doctype html><html><body>ok</body></html>');
    fs.writeFileSync(path.join(ws, '.env'), 'S=1\n');
    fs.writeFileSync(path.join(ws, 'project.json'), '{"name":"x"}');
    fs.writeFileSync(path.join(ws, 'public-notes.txt'), 'hello');

    const dev = await startDevServer({ dir: ws, port: 0, host: '127.0.0.1', workspaceRoot: ws, silent: true });
    const base = `http://127.0.0.1:${dev.port}`;
    try {
      assert.equal((await fetch(`${base}/.env`)).status, 403);
      assert.equal((await fetch(`${base}/project.json`)).status, 403);
      const ok = await fetch(`${base}/public-notes.txt`);
      assert.equal(ok.status, 200);
      assert.equal(await ok.text(), 'hello');

      const aliases = ['.env', 'project.json'].map((name) => [name, shortNameOf(ws, name)]).filter(([, a]) => a);
      if (aliases.length === 0) {
        t.diagnostic('no 8.3 short names on this volume/platform: alias requests not exercised');
        return;
      }
      for (const [name, alias] of aliases) {
        const res = await fetch(`${base}/${alias}`);
        const body = await res.text();
        assert.notEqual(res.status, 200, `${alias} (alias of ${name}) must not be served`);
        assert.ok(!body.includes('S=1') && !body.includes('"name":"x"'), `${alias} must not leak ${name}`);
      }
      // A harmless file is still reachable through its alias.
      const benign = shortNameOf(ws, 'public-notes.txt');
      if (benign) assert.equal((await fetch(`${base}/${benign}`)).status, 200);
    } finally {
      await dev.close();
    }
  });
});
