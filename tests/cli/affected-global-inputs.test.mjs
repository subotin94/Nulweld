import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadWorkspace } from '../../packages/cli/lib/workspace.mjs';
import { buildProjectGraph } from '../../packages/cli/lib/graph.mjs';
import { computeAffectedProjects } from '../../packages/cli/lib/affected.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('affected: inputs that every project depends on', () => {
  const ws = loadWorkspace(REPO_ROOT);
  const graph = buildProjectGraph(ws);
  const all = ws.projectList.map((p) => p.name).sort();
  const affectedBy = (file) => computeAffectedProjects(ws, graph, { files: [file] }).affectedProjects;

  for (const file of [
    'packages/cli/tsx-compiler.mjs',
    'packages/cli/scss-compiler.mjs',
    'packages/cli/lib/builder.mjs',
    'nulweld.lock.json',
    'vendor/some-pkg/index.js',
    'scripts/pack-packages.mjs',
  ]) {
    it(`treats a change to ${file} as affecting every project`, () => {
      assert.deepEqual([...affectedBy(file)].sort(), all);
    });
  }

  it('keeps ordinary project changes scoped', () => {
    assert.deepEqual(affectedBy('apps/demo/app.tsx'), ['demo']);
    assert.ok(!affectedBy('libs/erp-shared/index.ts').includes('demo'));
  });
});
