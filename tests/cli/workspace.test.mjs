import { describe, it, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  auditProject,
  buildProject,
  buildProjectGraph,
  buildTaskGraph,
  checkWorkspaceBoundaries,
  computeAffectedProjects,
  computeTaskHash,
  discoverProjectTestFiles,
  formatProjectGraph,
  generateProject,
  initProject,
  isBrowserAccessibleLibFile,
  loadWorkspace,
  resetCache,
  resolveProjectOrDir,
  resolveWorkspaceLibSpecifier,
  runAffected,
  runMany,
  runTarget,
  startDevServer,
  topoSortProjects,
} from '../../packages/cli/nulweld.mjs';
import { readCacheEntry, restoreCacheOutputs, writeCacheEntry } from '../../packages/cli/lib/cache.mjs';
import { upsertTsconfigPaths } from '../../packages/cli/lib/generate.mjs';
import { extractImportSpecifiers } from '../../packages/cli/lib/lexer.mjs';
import { transformDevHtml, findImportMapTag, injectIntoHead, injectBeforeBodyClose } from '../../packages/cli/lib/html.mjs';
import { resolveProjectTarget } from '../../packages/cli/lib/workspace.mjs';
import { updateProjectGraphForFiles } from '../../packages/cli/lib/graph.mjs';
import { resolveWorkspaceLibSpecifier as resolveNodeWorkspaceLibSpecifier } from '../../packages/server/register.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const CLI_ENTRY = path.join(REPO_ROOT, 'packages', 'cli', 'nulweld.mjs');

const tempDirs = [];
function makeTempDir(prefix, baseDir = os.tmpdir()) {
  const dir = fs.mkdtempSync(path.join(baseDir, prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    } catch {}
  }
});

describe('Nulweld Workspace Registry & Dependency Graph (Repo Dogfooding)', () => {
  it('discovers all 16 repo projects (apps/demo, apps/erp-web, apps/erp-api, libs/erp-shared, packages/*) and produces an acyclic DAG', () => {
    const ws = loadWorkspace(REPO_ROOT);
    assert.equal(ws.isWorkspace, true);
    assert.equal(ws.scope, 'workspace');
    assert.ok(ws.projects.demo, 'Expected apps/demo project');
    assert.ok(ws.projects['erp-web'], 'Expected apps/erp-web project');
    assert.ok(ws.projects['erp-api'], 'Expected apps/erp-api project');
    assert.ok(ws.projects['erp-shared'], 'Expected libs/erp-shared project');
    assert.equal(ws.projects['erp-shared'].importPath, '@workspace/erp-shared');
    assert.equal(ws.browserLibImports['@workspace/erp-shared'], '/libs/erp-shared/index.ts');

    const libHit = resolveWorkspaceLibSpecifier(ws, '@workspace/erp-shared');
    assert.ok(libHit);
    assert.equal(libHit.project.name, 'erp-shared');
    assert.equal(path.resolve(libHit.diskPath), path.join(REPO_ROOT, 'libs', 'erp-shared', 'index.ts'));
    // Official packages under packages/* must NOT match resolveWorkspaceLibSpecifier
    assert.equal(resolveWorkspaceLibSpecifier(ws, '@nulweld/web'), null);
    assert.equal(resolveWorkspaceLibSpecifier(ws, '@nulweld/web/vdom.js'), null);

    const resolvedProj = resolveProjectOrDir(ws, 'erp-web');
    assert.equal(resolvedProj.kind, 'project');
    assert.equal(resolvedProj.project.name, 'erp-web');

    const graph = buildProjectGraph(ws);
    assert.ok(graph.dependencies['erp-web'].has('erp-shared'), 'erp-web must depend on erp-shared');
    assert.ok(graph.dependencies['erp-web'].has('styles'), 'erp-web must depend on styles via index.html');
    assert.ok(graph.dependencies['demo'].has('styles'), 'demo must depend on styles via index.html');
    assert.equal(graph.dependencies['styles'].has('cli'), false, 'styles must not depend on cli via sync-styles.mjs tooling');
    assert.ok(graph.dependencies['erp-api'].has('erp-shared'), 'erp-api must depend on erp-shared');
    assert.ok(graph.dependencies['erp-api'].has('erp-web'), 'erp-api must depend on erp-web via declared SSR/clientProject');
    assert.equal(graph.dependencies['erp-web'].has('erp-api'), false, 'erp-web must not form a compile-time cycle with erp-api');

    // UI test discovery excludes demo-smoke and styles-tokens to prevent duplicate runs
    const uiTestBasenames = discoverProjectTestFiles(ws, ws.projects.components).map((f) => path.basename(f));
    assert.equal(uiTestBasenames.includes('demo-smoke.test.mjs'), false);
    assert.equal(uiTestBasenames.includes('styles-tokens.test.mjs'), false);
    assert.equal(uiTestBasenames.includes('basic-components.test.mjs'), true);

    // Strictly acyclic topological ordering (throws on cycles)
    const order = topoSortProjects(graph);
    assert.equal(order.length, ws.projectList.length);
    assert.ok(order.indexOf('schema') < order.indexOf('erp-shared'));
    assert.ok(order.indexOf('erp-shared') < order.indexOf('erp-web'));
    assert.ok(order.indexOf('erp-web') < order.indexOf('erp-api'));

    // Task DAG builds `erp-web:build` before `erp-api:build` via `^build`
    const taskDag = buildTaskGraph(ws, graph, [{ projectName: 'erp-api', targetName: 'build' }]);
    assert.ok(taskDag.has('erp-api:build'));
    assert.ok(taskDag.has('erp-web:build'));
    assert.ok(taskDag.get('erp-api:build').deps.has('erp-web:build'));

    // Graph formatters
    assert.ok(formatProjectGraph(graph, 'text').includes('erp-shared'));
    const jsonGraph = JSON.parse(formatProjectGraph(graph, 'json'));
    assert.equal(jsonGraph.nodes.length, ws.projectList.length);
    assert.ok(formatProjectGraph(graph, 'mermaid').startsWith('flowchart LR'));
    assert.ok(formatProjectGraph(graph, 'html').includes('<script type="application/json" id="graph-data">'));
  });

  it('computes reverse-graph affected projects accurately for shared lib, single app, and global config edits', () => {
    const ws = loadWorkspace(REPO_ROOT);
    const graph = buildProjectGraph(ws);

    // 1. Editing libs/erp-shared affects erp-shared, erp-web, and erp-api — NOT demo
    const libAff = computeAffectedProjects(ws, graph, { files: ['libs/erp-shared/index.ts'] });
    assert.deepEqual(libAff.touchedProjects, ['erp-shared']);
    assert.deepEqual(libAff.affectedProjects, ['erp-api', 'erp-shared', 'erp-web']);

    // 1b. Editing packages/styles affects styles, demo, erp-web, and erp-api
    const stylesAff = computeAffectedProjects(ws, graph, { files: ['packages/styles/nulweld-styles.css'] });
    assert.ok(stylesAff.affectedProjects.includes('styles'));
    assert.ok(stylesAff.affectedProjects.includes('demo'));
    assert.ok(stylesAff.affectedProjects.includes('erp-web'));
    assert.ok(stylesAff.affectedProjects.includes('erp-api'));

    // 2. Editing apps/demo affects ONLY demo
    const demoAff = computeAffectedProjects(ws, graph, { files: ['apps/demo/app.tsx'] });
    assert.deepEqual(demoAff.affectedProjects, ['demo']);

    // 3. Editing root nulweld.json marks all projects affected
    const rootAff = computeAffectedProjects(ws, graph, { files: ['nulweld.json'] });
    assert.equal(rootAff.affectsAll, true);
    assert.equal(rootAff.affectedProjects.length, ws.projectList.length);
  });
});

describe('Workspace Module Boundary Engine (`boundaries.mjs`)', () => {
  it('enforces app->app, lib->app, deep relative imports, runtime containment, and tag rules while permitting declared SSR entry', async () => {
    const dir = makeTempDir('ws-boundaries-');
    await initProject({ dir, preset: 'empty', name: 'acme', scope: 'acme', silent: true });

    // Generate two scoped frontend apps, one backend API, one isomorphic lib, one node lib, and one browser lib
    await generateProject({ generator: 'app', name: 'portal', appType: 'frontend', scope: 'portal', dir, silent: true });
    await generateProject({ generator: 'app', name: 'billing', appType: 'frontend', scope: 'billing', dir, silent: true });
    await generateProject({ generator: 'app', name: 'portal-api', appType: 'backend', scope: 'portal', dir, silent: true });
    await generateProject({ generator: 'lib', name: 'shared-iso', runtime: 'isomorphic', scope: 'shared', dir, silent: true });
    await generateProject({ generator: 'lib', name: 'billing-iso', runtime: 'isomorphic', scope: 'billing', dir, silent: true });
    await generateProject({ generator: 'lib', name: 'node-secret', runtime: 'node', scope: 'shared', dir, silent: true });
    await generateProject({ generator: 'lib', name: 'ui-helpers', runtime: 'browser', scope: 'shared', dir, silent: true });

    // Add scope constraint to nulweld.json
    const cfgPath = path.join(dir, 'nulweld.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.workspace.boundaries.rules.push({
      sourceTag: 'scope:portal',
      onlyDependOnLibsWithTags: ['scope:portal', 'scope:shared', 'scope:framework'],
    });
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');

    // Clean baseline passes
    let ws = loadWorkspace(dir);
    assert.equal(checkWorkspaceBoundaries(ws).ok, true);

    // 1. Arbitrary app -> app import is rejected
    const badAppToApp = path.join(dir, 'apps', 'portal', 'bad-app.ts');
    fs.writeFileSync(badAppToApp, "import { App } from '../billing/app.tsx';\nexport { App };\n", 'utf8');
    ws = loadWorkspace(dir);
    let res = checkWorkspaceBoundaries(ws);
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.type === 'boundary_app_to_app'));
    fs.unlinkSync(badAppToApp);

    // 2. Declared SSR entry allows ONLY that exact entry from portal-api -> portal
    const apiProjPath = path.join(dir, 'apps', 'portal-api', 'project.json');
    const apiProj = JSON.parse(fs.readFileSync(apiProjPath, 'utf8'));
    apiProj.ssr = { project: 'portal', entry: 'apps/portal/app.tsx' };
    fs.writeFileSync(apiProjPath, JSON.stringify(apiProj, null, 2) + '\n', 'utf8');
    const ssrImportFile = path.join(dir, 'apps', 'portal-api', 'ssr-bridge.ts');
    fs.writeFileSync(ssrImportFile, "import { App } from '../portal/app.tsx';\nexport { App };\n", 'utf8');
    ws = loadWorkspace(dir);
    assert.equal(checkWorkspaceBoundaries(ws).ok, true, 'Declared SSR entry must be permitted');
    fs.unlinkSync(ssrImportFile);

    // 3. lib -> app is rejected
    const badLibToApp = path.join(dir, 'libs', 'shared-iso', 'bad-lib.ts');
    fs.writeFileSync(badLibToApp, "import { App } from '../../apps/portal/app.tsx';\nexport { App };\n", 'utf8');
    ws = loadWorkspace(dir);
    res = checkWorkspaceBoundaries(ws);
    assert.ok(res.violations.some((v) => v.type === 'boundary_lib_to_app'));
    fs.unlinkSync(badLibToApp);

    // 4. Deep relative import into a library (instead of @acme/shared-iso) is rejected
    const badDeepRel = path.join(dir, 'apps', 'portal', 'deep.ts');
    fs.writeFileSync(badDeepRel, "import { formatDisplayName } from '../../libs/shared-iso/index.ts';\nexport { formatDisplayName };\n", 'utf8');
    ws = loadWorkspace(dir);
    res = checkWorkspaceBoundaries(ws);
    assert.ok(res.violations.some((v) => v.type === 'boundary_deep_relative_import'));
    fs.unlinkSync(badDeepRel);

    // 5. browser -> node library is rejected
    const badRuntime = path.join(dir, 'apps', 'portal', 'node-leak.ts');
    fs.writeFileSync(badRuntime, "import { TokenGeneratorService } from '@acme/node-secret';\nexport { TokenGeneratorService };\n", 'utf8');
    ws = loadWorkspace(dir);
    res = checkWorkspaceBoundaries(ws);
    assert.ok(res.violations.some((v) => v.type === 'boundary_runtime_mismatch'));
    fs.unlinkSync(badRuntime);

    // 6. isomorphic -> browser library is rejected
    const badIso = path.join(dir, 'libs', 'shared-iso', 'browser-leak.ts');
    fs.writeFileSync(badIso, "import { createCounterStore } from '@acme/ui-helpers';\nexport { createCounterStore };\n", 'utf8');
    ws = loadWorkspace(dir);
    res = checkWorkspaceBoundaries(ws);
    assert.ok(res.violations.some((v) => v.type === 'boundary_runtime_mismatch'));
    fs.unlinkSync(badIso);

    // 7. Scope tag constraint (`scope:portal` importing `scope:billing`) is rejected
    const badScope = path.join(dir, 'apps', 'portal', 'scope-leak.ts');
    fs.writeFileSync(badScope, "import { formatDisplayName } from '@acme/billing-iso';\nexport { formatDisplayName };\n", 'utf8');
    ws = loadWorkspace(dir);
    res = checkWorkspaceBoundaries(ws);
    assert.ok(res.violations.some((v) => v.type === 'boundary_tag_constraint'));
    fs.unlinkSync(badScope);

    // 8. Browser app declaring `ssr` pointing to a Node app must STILL be rejected
    const portalProjPath = path.join(dir, 'apps', 'portal', 'project.json');
    const portalProjOrig = fs.readFileSync(portalProjPath, 'utf8');
    const portalProj = JSON.parse(portalProjOrig);
    portalProj.ssr = { project: 'portal-api', entry: 'apps/portal-api/main.ts' };
    fs.writeFileSync(portalProjPath, JSON.stringify(portalProj, null, 2) + '\n', 'utf8');
    const badBrowserSsr = path.join(dir, 'apps', 'portal', 'fake-ssr.ts');
    fs.writeFileSync(badBrowserSsr, "import { bootstrap } from '../portal-api/main.ts';\nexport { bootstrap };\n", 'utf8');
    ws = loadWorkspace(dir);
    res = checkWorkspaceBoundaries(ws);
    assert.ok(res.violations.some((v) => v.type === 'boundary_app_to_app'));
    fs.unlinkSync(badBrowserSsr);
    fs.writeFileSync(portalProjPath, portalProjOrig, 'utf8');

    // 9. Declared SSR bridge across disallowed scope tags (`scope:portal` -> `scope:billing`) is rejected
    apiProj.ssr = { project: 'billing', entry: 'apps/billing/app.tsx' };
    fs.writeFileSync(apiProjPath, JSON.stringify(apiProj, null, 2) + '\n', 'utf8');
    const crossScopeSsr = path.join(dir, 'apps', 'portal-api', 'cross-scope-ssr.ts');
    fs.writeFileSync(crossScopeSsr, "import { App } from '../billing/app.tsx';\nexport { App };\n", 'utf8');
    ws = loadWorkspace(dir);
    res = checkWorkspaceBoundaries(ws);
    assert.ok(res.violations.some((v) => v.type === 'boundary_tag_constraint'));
    fs.unlinkSync(crossScopeSsr);
  });
});

describe('Workspace Generators, Task Runner, Local Cache & Git Affected', () => {
  it('generates apps & libs inside an empty workspace, updates tsconfig.json paths, passes audit/lint/test/build, and caches outputs in .nulweld/cache', async () => {
    const dir = makeTempDir('nulweld-ws-e2e-');
    await initProject({ dir, preset: 'empty', name: 'my-org', scope: 'my-org', silent: true });

    // Generate isomorphic lib + fullstack app (SPA)
    const libGen = await generateProject({
      generator: 'lib',
      name: 'utils',
      runtime: 'isomorphic',
      dir,
      silent: true,
    });
    assert.equal(libGen.projects[0].importPath, '@my-org/utils');

    const fsGen = await generateProject({
      generator: 'app',
      name: 'shop',
      appType: 'fullstack',
      render: 'spa',
      dir,
      silent: true,
    });
    assert.equal(fsGen.projects.length, 3);

    // Verify tsconfig.json paths were automatically updated
    const tsconfig = JSON.parse(fs.readFileSync(path.join(dir, 'tsconfig.json'), 'utf8'));
    assert.deepEqual(tsconfig.compilerOptions.paths['@my-org/utils'], ['./libs/utils/index.ts']);
    assert.deepEqual(tsconfig.compilerOptions.paths['@my-org/shop-shared'], ['./libs/shop-shared/index.ts']);

    // Verify audit passes with 0 violations
    const auditRes = auditProject({ dir, silent: true });
    assert.equal(auditRes.ok, true, `Generated workspace failed audit: ${JSON.stringify(auditRes.violations)}`);

    // Run `run-many -t lint` & `run-many -t test`
    const ws = loadWorkspace(dir);
    const lintRes = await runMany({ workspace: ws, targetName: 'lint', silent: true });
    assert.equal(lintRes.ok, true);
    assert.equal(lintRes.results.length, 4);

    const testRes1 = await runMany({ workspace: ws, targetName: 'test', silent: true });
    assert.equal(testRes1.ok, true, `Generated workspace tests failed: ${JSON.stringify(testRes1.results)}`);
    assert.equal(testRes1.cachedCount, 0);

    // Second run hits .nulweld/cache for every project!
    const testRes2 = await runMany({ workspace: ws, targetName: 'test', silent: true });
    assert.equal(testRes2.ok, true);
    assert.equal(testRes2.cachedCount, testRes2.results.length);

    // Build all apps & verify cache restores deleted dist outputs
    const buildRes1 = await runMany({ workspace: ws, targetName: 'build', silent: true });
    assert.equal(buildRes1.ok, true);
    const shopWebDist = path.join(dir, 'dist', 'apps', 'shop-web', 'index.html');
    assert.equal(fs.existsSync(shopWebDist), true);

    // Delete dist/apps/shop-web and re-run build -> restored cleanly from .nulweld/cache!
    fs.rmSync(path.join(dir, 'dist', 'apps', 'shop-web'), { recursive: true, force: true });
    assert.equal(fs.existsSync(shopWebDist), false);
    const buildRes2 = await runTarget({ workspace: ws, projectName: 'shop-web', targetName: 'build', silent: true });
    assert.equal(buildRes2.ok, true);
    assert.equal(buildRes2.cachedCount, 1);
    assert.equal(fs.existsSync(shopWebDist), true, 'Cache hit must restore dist/apps/shop-web outputs');

    // Editing upstream lib invalidates downstream shop-web hash
    const graph = buildProjectGraph(ws);
    const hashBefore = computeTaskHash(ws, graph, {
      projectName: 'shop-web',
      targetName: 'build',
      target: ws.projects['shop-web'].targets.build,
    });
    fs.appendFileSync(path.join(dir, 'libs', 'shop-shared', 'index.ts'), '\nexport const CACHE_BUST = 1;\n', 'utf8');
    const hashAfter = computeTaskHash(ws, graph, {
      projectName: 'shop-web',
      targetName: 'build',
      target: ws.projects['shop-web'].targets.build,
    });
    assert.notEqual(hashBefore, hashAfter, 'Upstream lib edit must invalidate downstream task hash');

    // Reset cache clears .nulweld/cache
    const resetRes = resetCache(ws, { silent: true });
    assert.equal(resetRes.cleared, true);
    assert.equal(fs.existsSync(resetRes.cacheDir), false);
  });

  it('detects affected projects in a real Git repository and runs only affected targets', async () => {
    const dir = makeTempDir('ws-git-affected-');
    await initProject({ dir, preset: 'empty', name: 'gitws', scope: 'gitws', silent: true });
    await generateProject({ generator: 'app', name: 'alpha', appType: 'frontend', dir, silent: true });
    await generateProject({ generator: 'app', name: 'beta', appType: 'frontend', dir, silent: true });

    const git = (args) =>
      spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
    if (git(['init', '-b', 'main']).status !== 0) {
      git(['init']);
      git(['checkout', '-b', 'main']);
    }
    git(['config', 'user.email', 'test@nulweld.dev']);
    git(['config', 'user.name', 'Nulweld Test']);
    git(['add', '.']);
    assert.equal(git(['commit', '-m', 'init']).status, 0);

    // Edit only apps/alpha
    fs.appendFileSync(path.join(dir, 'apps', 'alpha', 'styles.scss'), '\n/* touched */\n', 'utf8');

    const ws = loadWorkspace(dir);
    const affRes = await runAffected({
      workspace: ws,
      targetName: 'lint',
      base: 'main',
      head: 'HEAD',
      silent: true,
    });
    assert.equal(affRes.ok, true);
    assert.deepEqual(affRes.affected.affectedProjects, ['alpha']);
    assert.deepEqual(affRes.results.map((r) => r.projectName), ['alpha']);
  });

  it('serves /libs/* safely in dev server and rejects /libs/ path traversal with 403', async () => {
    const dev = await startDevServer({
      dir: path.join(REPO_ROOT, 'apps', 'erp-web'),
      port: 0,
      workspaceRoot: REPO_ROOT,
      silent: true,
    });
    try {
      const okLib = await fetch(`${dev.url}/libs/erp-shared/index.ts`);
      assert.equal(okLib.status, 200);
      const code = await okLib.text();
      assert.ok(code.includes('ORDER_CURRENCIES'));

      // Metadata & test files inside libs/ must NEVER be served over HTTP
      const projJsonRes = await fetch(`${dev.url}/libs/erp-shared/project.json`);
      assert.equal(projJsonRes.status, 403);
      const libTestRes = await fetch(`${dev.url}/libs/erp-shared/index.test.ts`);
      assert.equal(libTestRes.status, 403);

      const doubleEncoded = await fetch(`${dev.url}/libs/%252e%252e/package.json`);
      assert.equal(doubleEncoded.status, 403);

      // Raw wire path traversal (bypassing WHATWG fetch client URL normalization)
      const rawStatus = await new Promise((resolve, reject) => {
        const u = new URL(dev.url);
        const req = http.request(
          { hostname: u.hostname, port: Number(u.port), path: '/libs/../package.json', method: 'GET' },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          }
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(rawStatus, 403);
    } finally {
      await dev.close();
    }
  });

  it('supports CLI subprocess commands (`show projects`, `show project`, `graph`) cleanly', () => {
    const showAll = spawnSync(process.execPath, [CLI_ENTRY, 'show', 'projects', '--json'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(showAll.status, 0, showAll.stderr);
    const projects = JSON.parse(showAll.stdout);
    assert.ok(projects.some((p) => p.name === 'erp-shared' && p.importPath === '@workspace/erp-shared'));

    const showOne = spawnSync(process.execPath, [CLI_ENTRY, 'show', 'project', 'erp-api'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(showOne.status, 0, showOne.stderr);
    const detail = JSON.parse(showOne.stdout);
    assert.equal(detail.name, 'erp-api');
    assert.equal(detail.ssr.project, 'erp-web');

    const graphRun = spawnSync(process.execPath, [CLI_ENTRY, 'graph', '--format', 'mermaid'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(graphRun.status, 0, graphRun.stderr);
    assert.ok(graphRun.stdout.includes('erp_api'));

    const badGraphFormat = spawnSync(process.execPath, [CLI_ENTRY, 'graph', '--format', 'xml'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(badGraphFormat.status, 0);
  });

  it('hardens DAG failure propagation, --out caching, audit cache invalidation, /libs/* node-lib blocking, git renames/subdirs, and generator validation', async () => {
    const dir = makeTempDir('nulweld-ws-hardening-');
    await initProject({ dir, preset: 'empty', name: 'hard', scope: 'hard', silent: true });

    await generateProject({ generator: 'app', name: 'fe', appType: 'frontend', dir, silent: true });
    await generateProject({ generator: 'app', name: 'be', appType: 'backend', port: 5055, dir, silent: true });
    await generateProject({ generator: 'lib', name: 'secret-srv', runtime: 'node', dir, silent: true });

    // 1. Backend generator respects explicit --port (5055 instead of default 4000)
    const beProj = JSON.parse(fs.readFileSync(path.join(dir, 'apps', 'be', 'project.json'), 'utf8'));
    assert.equal(beProj.targets.dev.options.port, 5055);

    // 2. Generator rejects invalid --import-path, reserved @nulweld/*, and duplicate project/importPath
    await assert.rejects(
      () => generateProject({ generator: 'lib', name: 'bad1', importPath: "bad';evil", dir, silent: true }),
      /invalid --import-path/i
    );
    await assert.rejects(
      () => generateProject({ generator: 'lib', name: 'bad2', importPath: '@nulweld/custom', dir, silent: true }),
      /reserved/i
    );
    await assert.rejects(
      () => generateProject({ generator: 'lib', name: 'dup-import', importPath: '@hard/secret-srv', dir, silent: true }),
      /already used/i
    );

    // 3. `init --preset fullstack --render api-only` sets build script to `nulweld run-many -t build`
    const apiOnlyDir = makeTempDir('ws-api-only-');
    await initProject({ dir: apiOnlyDir, preset: 'fullstack', render: 'api-only', name: 'svc', silent: true });
    const apiOnlyPkg = JSON.parse(fs.readFileSync(path.join(apiOnlyDir, 'package.json'), 'utf8'));
    assert.equal(apiOnlyPkg.scripts.build, 'nulweld run-many -t build');

    // 4. Dev server /libs/* rejects runtime:node libraries with 403
    let ws = loadWorkspace(dir);
    assert.equal(isBrowserAccessibleLibFile(ws, path.join(dir, 'libs', 'secret-srv', 'index.ts')), false);
    const dev = await startDevServer({
      dir: path.join(dir, 'apps', 'fe'),
      port: 0,
      workspaceRoot: dir,
      silent: true,
    });
    try {
      const nodeLibRes = await fetch(`${dev.url}/libs/secret-srv/index.ts`);
      assert.equal(nodeLibRes.status, 403);
    } finally {
      await dev.close();
    }

    // 5. Custom `--out` caches & restores the custom dir without leaking to prerequisites
    const customOut = path.join(dir, 'custom-fe-dist');
    const buildCustom1 = await runTarget({
      workspace: ws,
      projectName: 'fe',
      targetName: 'build',
      cliOptions: { out: customOut },
      silent: true,
    });
    assert.equal(buildCustom1.ok, true);
    assert.equal(fs.existsSync(path.join(customOut, 'index.html')), true);
    fs.rmSync(customOut, { recursive: true, force: true });
    const buildCustom2 = await runTarget({
      workspace: ws,
      projectName: 'fe',
      targetName: 'build',
      cliOptions: { out: customOut },
      silent: true,
    });
    assert.equal(buildCustom2.ok, true);
    assert.equal(buildCustom2.cachedCount, 1);
    assert.equal(fs.existsSync(path.join(customOut, 'index.html')), true, 'Cache hit must restore custom --out dir');

    // 6. Audit cache is invalidated when a forbidden node_modules directory is created inside project
    const auditPass = await runTarget({ workspace: ws, projectName: 'fe', targetName: 'audit', silent: true });
    assert.equal(auditPass.ok, true);
    const badNmDir = path.join(dir, 'apps', 'fe', 'node_modules');
    fs.mkdirSync(badNmDir, { recursive: true });
    const auditFail = await runTarget({ workspace: ws, projectName: 'fe', targetName: 'audit', silent: true });
    assert.equal(auditFail.ok, false, 'Adding node_modules must invalidate audit cache and fail');
    fs.rmSync(badNmDir, { recursive: true, force: true });

    // 7. Transitive DAG failure propagation (C -> B -> A where A fails) marks BOTH B and C as failed/skipped
    const makeExecProj = (name, cmd, deps = []) => {
      const pDir = path.join(dir, 'apps', name);
      fs.mkdirSync(pDir, { recursive: true });
      fs.writeFileSync(
        path.join(pDir, 'project.json'),
        JSON.stringify({
          name,
          projectType: 'application',
          runtime: 'node',
          implicitDependencies: deps,
          targets: {
            check: {
              executor: 'nulweld:exec',
              cache: false,
              dependsOn: ['^check'],
              options: { command: process.execPath, args: ['-e', cmd] },
            },
          },
        }, null, 2) + '\n',
        'utf8'
      );
    };
    makeExecProj('chain-a', 'process.exit(1)');
    makeExecProj('chain-b', 'process.exit(0)', ['chain-a']);
    makeExecProj('chain-c', 'process.exit(0)', ['chain-b']);
    ws = loadWorkspace(dir);
    const chainRes = await runTarget({ workspace: ws, projectName: 'chain-c', targetName: 'check', silent: true });
    assert.equal(chainRes.ok, false);
    const chainIds = new Set(chainRes.results.map((r) => r.id));
    assert.deepEqual([...chainIds].sort(), ['chain-a:check', 'chain-b:check', 'chain-c:check']);
    assert.equal(chainRes.results.find((r) => r.id === 'chain-b:check').skipped, true);
    assert.equal(chainRes.results.find((r) => r.id === 'chain-c:check').skipped, true);

    // 8. `nulweld:exec` rejects cwd escaping workspace root
    const badCwdProj = path.join(dir, 'apps', 'chain-a', 'project.json');
    const badCwdJson = JSON.parse(fs.readFileSync(badCwdProj, 'utf8'));
    badCwdJson.targets.escape = {
      executor: 'nulweld:exec',
      cache: false,
      options: { command: process.execPath, args: ['-e', '0'], cwd: '..' },
    };
    fs.writeFileSync(badCwdProj, JSON.stringify(badCwdJson, null, 2) + '\n', 'utf8');
    ws = loadWorkspace(dir);
    const escapeRes = await runTarget({ workspace: ws, projectName: 'chain-a', targetName: 'escape', silent: true });
    assert.equal(escapeRes.ok, false);
    assert.match(escapeRes.results[0].stderr, /escapes workspace root/i);

    // 9. Git affected: renames mark BOTH source & destination projects, `base === head` non-HEAD does not leak working tree,
    //    nested git subdirectory workspace works, and unsafe `--base` ref starting with `-` is rejected
    const gitRoot = makeTempDir('ws-git-sub-');
    const nestedWs = path.join(gitRoot, 'packages-ws');
    await initProject({ dir: nestedWs, preset: 'empty', name: 'nested', scope: 'nested', silent: true });
    await generateProject({ generator: 'app', name: 'alpha', appType: 'frontend', dir: nestedWs, silent: true });
    await generateProject({ generator: 'app', name: 'beta', appType: 'frontend', dir: nestedWs, silent: true });
    fs.writeFileSync(path.join(nestedWs, 'apps', 'alpha', 'move-me.ts'), 'export const x = 1;\n', 'utf8');

    const git = (args) => spawnSync('git', args, { cwd: gitRoot, encoding: 'utf8', windowsHide: true });
    if (git(['init', '-b', 'main']).status !== 0) {
      git(['init']);
      git(['checkout', '-b', 'main']);
    }
    git(['config', 'user.email', 'test@nulweld.dev']);
    git(['config', 'user.name', 'Nulweld Test']);
    git(['add', '.']);
    assert.equal(git(['commit', '-m', 'init']).status, 0);

    // Rename file across projects (alpha -> beta) and stage it
    fs.renameSync(
      path.join(nestedWs, 'apps', 'alpha', 'move-me.ts'),
      path.join(nestedWs, 'apps', 'beta', 'move-me.ts')
    );
    git(['add', '-A']);

    const nestedLoaded = loadWorkspace(nestedWs);
    const nestedGraph = buildProjectGraph(nestedLoaded);
    const renameAff = computeAffectedProjects(nestedLoaded, nestedGraph, { base: 'main', head: 'HEAD' });
    assert.deepEqual(renameAff.affectedProjects, ['alpha', 'beta']);

    // `base === head` with non-HEAD ref must not leak uncommitted working-tree changes
    const sameRefAff = computeAffectedProjects(nestedLoaded, nestedGraph, { base: 'main', head: 'main' });
    assert.deepEqual(sameRefAff.affectedProjects, []);

    // Flag-like ref starting with `-` is rejected
    assert.throws(
      () => computeAffectedProjects(nestedLoaded, nestedGraph, { base: '--output=evil', head: 'HEAD' }),
      /invalid git base ref/i
    );

    // 10. `register.mjs` rejects symlinks escaping workspace lib directory
    const outsideSecret = path.join(gitRoot, 'outside.ts');
    fs.writeFileSync(outsideSecret, 'export const secret = 1;\n', 'utf8');
    await generateProject({ generator: 'lib', name: 'sym-lib', runtime: 'isomorphic', dir: nestedWs, silent: true });
    const symlinkTarget = path.join(nestedWs, 'libs', 'sym-lib', 'escape.ts');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideSecret, symlinkTarget, 'file');
      symlinkCreated = true;
    } catch {
      // On Windows without Developer Mode / symlink privilege, skip only the symlink creation sub-check
    }
    if (symlinkCreated) {
      const parentUrl = new URL(`file:///${nestedWs.replace(/\\/g, '/')}/apps/alpha/app.tsx`).href;
      assert.equal(resolveNodeWorkspaceLibSpecifier('@nested/sym-lib/escape.ts', parentUrl), null);
    }
  });

  it('fixes cache data/ hashing, safe cache outputs, task graph cycles & transitive ^target, /libs/* fail-closed guards, committed git renames, register cache, and CLI ergonomics', async () => {
    // 1. Task graph cycle detection (mutual & self-cycles) + transitive ^build across no-build intermediate lib
    const cyclicWs = {
      projects: {
        a: { name: 'a', targets: { build: { executor: 'nulweld:exec', dependsOn: ['^build'], options: {} } } },
        b: { name: 'b', targets: { build: { executor: 'nulweld:exec', dependsOn: ['^build'], options: {} } } },
      },
    };
    assert.throws(
      () =>
        buildTaskGraph(
          cyclicWs,
          { dependencies: { a: new Set(['b']), b: new Set(['a']) } },
          [{ projectName: 'a', targetName: 'build' }]
        ),
      /Circular task dependency detected: a:build -> b:build -> a:build/
    );
    assert.throws(
      () =>
        buildTaskGraph(
          {
            projects: {
              solo: { name: 'solo', targets: { build: { executor: 'nulweld:exec', dependsOn: ['build'], options: {} } } },
            },
          },
          { dependencies: { solo: new Set() } },
          [{ projectName: 'solo', targetName: 'build' }]
        ),
      /Circular task dependency detected: solo:build -> solo:build/
    );

    const transitiveWs = {
      projects: {
        app: { name: 'app', targets: { build: { executor: 'nulweld:build', dependsOn: ['^build'], options: {} } } },
        'lib-mid': { name: 'lib-mid', targets: { test: { executor: 'nulweld:test', dependsOn: [], options: {} } } },
        'lib-base': { name: 'lib-base', targets: { build: { executor: 'nulweld:exec', dependsOn: [], options: {} } } },
      },
    };
    const transTasks = buildTaskGraph(
      transitiveWs,
      { dependencies: { app: new Set(['lib-mid']), 'lib-mid': new Set(['lib-base']), 'lib-base': new Set() } },
      [{ projectName: 'app', targetName: 'build' }]
    );
    assert.ok(transTasks.has('lib-base:build'), 'Transitive ^build must discover upstream build past no-build lib');
    assert.ok(transTasks.get('app:build').deps.has('lib-base:build'));

    // 2. Mermaid formatter deduplicates colliding project IDs (`foo-bar` vs `foo_bar`)
    const mermaidOut = formatProjectGraph(
      {
        nodes: {
          'foo-bar': { name: 'foo-bar', projectType: 'application', runtime: 'browser', rootRel: 'apps/foo-bar', tags: [], importPath: null, targets: [] },
          foo_bar: { name: 'foo_bar', projectType: 'library', runtime: 'isomorphic', rootRel: 'libs/foo_bar', tags: [], importPath: '@x/foo', targets: [] },
        },
        dependencies: { 'foo-bar': new Set(['foo_bar']), foo_bar: new Set() },
        edges: [{ source: 'foo-bar', target: 'foo_bar', type: 'static' }],
      },
      'mermaid'
    );
    assert.ok(mermaidOut.includes('foo_bar["foo-bar'));
    assert.ok(mermaidOut.includes('foo_bar_2["foo_bar'));
    assert.ok(mermaidOut.includes('foo_bar -->|static| foo_bar_2'));

    // 3. Cache hashes `data/` source directories, traces external test helpers, rejects unsafe `outputs`, and honors `cacheableTargets`
    const dir = makeTempDir('nulweld-ws-fixes-');
    await initProject({ dir, preset: 'empty', name: 'fixes', scope: 'fixes', silent: true });
    await generateProject({ generator: 'app', name: 'web', appType: 'frontend', dir, silent: true });
    await generateProject({ generator: 'lib', name: 'iso', runtime: 'isomorphic', dir, silent: true });
    await generateProject({ generator: 'lib', name: 'srv', runtime: 'node', dir, silent: true });

    // Create a `data/` source dir inside `apps/web` (mirrors `apps/demo/data/*`)
    const dataFile = path.join(dir, 'apps', 'web', 'data', 'docs.ts');
    fs.mkdirSync(path.dirname(dataFile), { recursive: true });
    fs.writeFileSync(dataFile, 'export const DOCS_VERSION = 1;\n', 'utf8');

    // Add an external test file importing a local helper module
    const extTestDir = path.join(dir, 'tests', 'ext');
    fs.mkdirSync(extTestDir, { recursive: true });
    const helperFile = path.join(extTestDir, '_helper.mjs');
    const smokeFile = path.join(extTestDir, 'web-smoke.test.mjs');
    fs.writeFileSync(helperFile, 'export const HELPER_VAL = 1;\n', 'utf8');
    fs.writeFileSync(
      smokeFile,
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { HELPER_VAL } from './_helper.mjs';\ntest('smoke', () => assert.ok(HELPER_VAL >= 1));\n",
      'utf8'
    );
    const webProjPath = path.join(dir, 'apps', 'web', 'project.json');
    const webProjJson = JSON.parse(fs.readFileSync(webProjPath, 'utf8'));
    webProjJson.targets.test = { executor: 'nulweld:test', options: { files: ['tests/ext/web-smoke.test.mjs'] } };
    webProjJson.targets.typecheck = { executor: 'nulweld:exec', options: { command: process.execPath, args: ['-e', '0'] } };
    fs.writeFileSync(webProjPath, JSON.stringify(webProjJson, null, 2) + '\n', 'utf8');

    // Configure `cache.cacheableTargets` with custom `typecheck` and without `lint` (removing targetDefaults.lint.cache)
    const cfgPath = path.join(dir, 'nulweld.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.workspace.cache.cacheableTargets = ['build', 'test', 'audit', 'typecheck'];
    delete cfg.workspace.targetDefaults.lint;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');

    let ws = loadWorkspace(dir);
    assert.equal(ws.projects.web.targets.typecheck.cache, true, 'cacheableTargets must enable custom target caching');
    assert.equal(ws.projects.web.targets.lint.cache, false, 'omitting target from cacheableTargets must disable default cache');

    let graph = buildProjectGraph(ws);
    const dataHash1 = computeTaskHash(ws, graph, { projectName: 'web', targetName: 'build', target: ws.projects.web.targets.build });
    const auditDataHash1 = computeTaskHash(ws, graph, { projectName: 'web', targetName: 'audit', target: ws.projects.web.targets.audit });
    fs.writeFileSync(dataFile, 'export const DOCS_VERSION = 2;\n', 'utf8');
    const dataHash2 = computeTaskHash(ws, graph, { projectName: 'web', targetName: 'build', target: ws.projects.web.targets.build });
    const auditDataHash2 = computeTaskHash(ws, graph, { projectName: 'web', targetName: 'audit', target: ws.projects.web.targets.audit });
    assert.notEqual(dataHash1, dataHash2, 'Editing apps/<app>/data/* must invalidate build cache hash');
    assert.notEqual(auditDataHash1, auditDataHash2, 'Editing apps/<app>/data/* must invalidate audit cache hash');

    const testHash1 = computeTaskHash(ws, graph, { projectName: 'web', targetName: 'test', target: ws.projects.web.targets.test });
    fs.writeFileSync(helperFile, 'export const HELPER_VAL = 2;\n', 'utf8');
    const testHash2 = computeTaskHash(ws, graph, { projectName: 'web', targetName: 'test', target: ws.projects.web.targets.test });
    assert.notEqual(testHash1, testHash2, 'Editing local helper imported by external test.options.files must invalidate test hash');

    // Unsafe cache outputs (`.` / `.nulweld` / project root) MUST throw without mutating disk
    assert.throws(
      () => writeCacheEntry(ws, 'deadbeef01'.padEnd(64, '0'), { outputs: ['.'], protectedDirs: [ws.projects.web.rootDir] }),
      /refusing/i
    );
    assert.throws(
      () => writeCacheEntry(ws, 'deadbeef02'.padEnd(64, '0'), { outputs: ['.nulweld'], protectedDirs: [ws.projects.web.rootDir] }),
      /refusing/i
    );
    assert.throws(
      () => writeCacheEntry(ws, 'deadbeef03'.padEnd(64, '0'), { outputs: ['apps/web'], protectedDirs: [ws.projects.web.rootDir] }),
      /refusing/i
    );
    const fakeEntryDir = path.join(dir, '.nulweld', 'cache', 'deadbeef04'.padEnd(64, '0'));
    fs.mkdirSync(path.join(fakeEntryDir, 'outputs'), { recursive: true });
    assert.throws(
      () => restoreCacheOutputs(ws, { entryDir: fakeEntryDir }, ['.'], { protectedDirs: [ws.projects.web.rootDir] }),
      /refusing/i
    );
    assert.equal(fs.existsSync(path.join(dir, 'nulweld.json')), true, 'Workspace root must never be deleted');

    // 4. Collocated test files inside a library importing an app must NOT create a cycle in `graph.dependencies`
    fs.writeFileSync(
      path.join(dir, 'libs', 'iso', 'integration.test.ts'),
      "import { App } from '../../apps/web/app.tsx';\nexport { App };\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'apps', 'web', 'use-iso.ts'),
      "import { formatDisplayName } from '@fixes/iso';\nexport { formatDisplayName };\n",
      'utf8'
    );
    ws = loadWorkspace(dir);
    graph = buildProjectGraph(ws);
    assert.equal(graph.dependencies.iso.has('web'), false, 'Collocated library tests must not add prod graph edges to apps');
    assert.doesNotThrow(() => topoSortProjects(graph));

    // 5. `/libs/*` hardening: dot-directories, `.d.js -> .d.ts` fallback probe, intra-libs symlinks, and fail-closed on broken manifest
    const dotSecret = path.join(dir, 'libs', 'iso', '.secret', 'keys.ts');
    fs.mkdirSync(path.dirname(dotSecret), { recursive: true });
    fs.writeFileSync(dotSecret, 'export const KEY = "nope";\n', 'utf8');
    const dtsFile = path.join(dir, 'libs', 'iso', 'types.d.ts');
    fs.writeFileSync(dtsFile, 'export declare const SECRET_TYPE: string;\n', 'utf8');
    assert.equal(isBrowserAccessibleLibFile(ws, dotSecret), false, 'Dot-directory inside lib must be rejected');

    let intraSymCreated = false;
    const intraSymPath = path.join(dir, 'libs', 'iso', 'sneaky-node.ts');
    try {
      fs.symlinkSync(path.join(dir, 'libs', 'srv', 'index.ts'), intraSymPath, 'file');
      intraSymCreated = true;
    } catch {}
    if (intraSymCreated) {
      assert.equal(isBrowserAccessibleLibFile(ws, intraSymPath), false, 'Intra-libs symlink to runtime:node lib must be rejected');
    }

    const dev = await startDevServer({
      dir: path.join(dir, 'apps', 'web'),
      port: 0,
      workspaceRoot: dir,
      silent: true,
    });
    try {
      const dotRes = await fetch(`${dev.url}/libs/iso/.secret/keys.ts`);
      assert.equal(dotRes.status, 403, 'Dot-directory under /libs/* must return 403');

      const djsProbe = await fetch(`${dev.url}/libs/iso/types.d.js`);
      assert.equal(djsProbe.status, 403, 'Fallback .d.js -> .d.ts probe under /libs/* must return 403');

      if (intraSymCreated) {
        const symRes = await fetch(`${dev.url}/libs/iso/sneaky-node.ts`);
        assert.equal(symRes.status, 403, 'Intra-libs symlink to node lib must return 403');
      }

      // Corrupt a project.json -> dev server /libs/* MUST fail closed (403) and auditProject MUST fail
      const srvProjPath = path.join(dir, 'libs', 'srv', 'project.json');
      const srvProjBackup = fs.readFileSync(srvProjPath, 'utf8');
      fs.writeFileSync(srvProjPath, '{ invalid json', 'utf8');
      try {
        const failClosedRes = await fetch(`${dev.url}/libs/iso/index.ts`);
        assert.equal(failClosedRes.status, 403, 'Broken workspace manifest must fail closed on /libs/*');

        const brokenAudit = auditProject({ dir, silent: true });
        assert.equal(brokenAudit.ok, false, 'Broken project.json must fail audit instead of skipping boundaries');
        assert.ok(brokenAudit.violations.some((v) => v.type === 'invalid_manifest'));
      } finally {
        fs.writeFileSync(srvProjPath, srvProjBackup, 'utf8');
      }
    } finally {
      await dev.close();
      if (intraSymCreated) {
        try { fs.unlinkSync(intraSymPath); } catch {}
      }
    }

    // 6. Extensionless workspace lib subpath imports & `/libs/*` static asset strings in production build
    fs.writeFileSync(path.join(dir, 'libs', 'iso', 'utils.ts'), 'export const UTIL_TAG = "ok";\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'libs', 'iso', 'theme.css'), '.iso-box { display: block; }\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'apps', 'web', 'subpath-check.ts'),
      "import { UTIL_TAG } from '@fixes/iso/utils';\nexport const ASSET = '/libs/iso/theme.css';\nexport { UTIL_TAG };\n",
      'utf8'
    );
    const buildSubRes = await buildProject({
      dir: path.join(dir, 'apps', 'web'),
      out: path.join(dir, 'dist', 'apps', 'web'),
      workspaceRoot: dir,
      silent: true,
    });
    assert.ok(
      buildSubRes.prodImports['@fixes/iso/utils'] &&
        /^\/libs\/iso\/utils\.[0-9a-f]{8}\.js$/.test(buildSubRes.prodImports['@fixes/iso/utils']),
      `Expected hashed extensionless subpath import map entry, got: ${JSON.stringify(buildSubRes.prodImports)}`
    );
    assert.ok(
      Object.keys(buildSubRes.manifest).includes('/libs/iso/theme.css'),
      'Expected /libs/* static asset string token to be traced & hashed in build manifest'
    );

    // 7. Duplicate `importPath` and escaping `entry` are rejected by `loadWorkspace`
    const dupLibDir = path.join(dir, 'libs', 'iso-dup');
    fs.mkdirSync(dupLibDir, { recursive: true });
    fs.writeFileSync(
      path.join(dupLibDir, 'project.json'),
      JSON.stringify({ name: 'iso-dup', projectType: 'library', runtime: 'isomorphic', importPath: '@fixes/iso' }),
      'utf8'
    );
    assert.throws(() => loadWorkspace(dir), /Duplicate importPath/i);
    fs.writeFileSync(
      path.join(dupLibDir, 'project.json'),
      JSON.stringify({ name: 'iso-dup', projectType: 'library', runtime: 'isomorphic', importPath: '@fixes/iso-dup', entry: 'libs/iso/index.ts' }),
      'utf8'
    );
    assert.throws(() => loadWorkspace(dir), /Unsafe entry/i);
    fs.rmSync(dupLibDir, { recursive: true, force: true });

    // 8. Prototype-key names rejected by `generateProject` & `initProject`
    await assert.rejects(
      () => generateProject({ generator: 'app', name: 'constructor', appType: 'frontend', dir, silent: true }),
      /prototype key/i
    );
    await assert.rejects(
      () => initProject({ dir: path.join(dir, 'proto-ws'), preset: 'empty', name: 'prototype', silent: true }),
      /prototype key/i
    );

    // 9. `register.mjs` negative cache recovers when `libs/` is created later and refreshes on `project.json` edits
    const lateWsDir = makeTempDir('nulweld-late-libs-');
    fs.writeFileSync(
      path.join(lateWsDir, 'nulweld.json'),
      JSON.stringify({ name: 'late', workspace: { version: 1, scope: 'late', layout: { libsDir: 'libs' } } }),
      'utf8'
    );
    fs.mkdirSync(path.join(lateWsDir, 'apps', 'a'), { recursive: true });
    const lateParent = new URL(`file:///${lateWsDir.replace(/\\/g, '/')}/apps/a/index.ts`).href;
    // Before `libs/` exists -> returns null
    assert.equal(resolveNodeWorkspaceLibSpecifier('@late/dyn', lateParent), null);
    // Now create `libs/dyn/` in the same process -> must resolve!
    const dynDir = path.join(lateWsDir, 'libs', 'dyn');
    fs.mkdirSync(dynDir, { recursive: true });
    fs.writeFileSync(path.join(dynDir, 'index.ts'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dynDir, 'alt.ts'), 'export const v = 2;\n', 'utf8');
    fs.writeFileSync(
      path.join(dynDir, 'project.json'),
      JSON.stringify({ name: 'dyn', projectType: 'library', runtime: 'isomorphic', importPath: '@late/dyn', entry: 'libs/dyn/index.ts' }),
      'utf8'
    );
    assert.equal(
      path.resolve(resolveNodeWorkspaceLibSpecifier('@late/dyn', lateParent) || ''),
      path.join(dynDir, 'index.ts')
    );
    // Update `project.json` entry (bump mtime explicitly to handle coarse filesystem timestamp granularity)
    const dynProjPath = path.join(dynDir, 'project.json');
    fs.writeFileSync(
      dynProjPath,
      JSON.stringify({ name: 'dyn', projectType: 'library', runtime: 'isomorphic', importPath: '@late/dyn', entry: 'libs/dyn/alt.ts' }),
      'utf8'
    );
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(dynProjPath, future, future);
    assert.equal(
      path.resolve(resolveNodeWorkspaceLibSpecifier('@late/dyn', lateParent) || ''),
      path.join(dynDir, 'alt.ts')
    );

    // 10. Git affected: committed cross-project renames affect BOTH projects, invalid explicit refs throw,
    //     missing default `main` falls back safely to `affectsAll`, and Windows `--files` backslashes normalize
    const gitDir = makeTempDir('nulweld-git-fixes-');
    await initProject({ dir: gitDir, preset: 'empty', name: 'gfix', scope: 'gfix', silent: true });
    await generateProject({ generator: 'app', name: 'one', appType: 'frontend', dir: gitDir, silent: true });
    await generateProject({ generator: 'app', name: 'two', appType: 'frontend', dir: gitDir, silent: true });
    fs.writeFileSync(path.join(gitDir, 'apps', 'one', 'moved.ts'), 'export const m = 1;\n', 'utf8');

    const runG = (args) => spawnSync('git', args, { cwd: gitDir, encoding: 'utf8', windowsHide: true });
    if (runG(['init', '-b', 'main']).status !== 0) {
      runG(['init']);
      runG(['checkout', '-b', 'main']);
    }
    runG(['config', 'user.email', 'test@nulweld.dev']);
    runG(['config', 'user.name', 'Nulweld Test']);
    runG(['add', '.']);
    assert.equal(runG(['commit', '-m', 'base']).status, 0);

    // Create feature branch with a committed rename `apps/one/moved.ts` -> `apps/two/moved.ts`
    assert.equal(runG(['checkout', '-b', 'feat-rename']).status, 0);
    fs.renameSync(path.join(gitDir, 'apps', 'one', 'moved.ts'), path.join(gitDir, 'apps', 'two', 'moved.ts'));
    runG(['add', '-A']);
    assert.equal(runG(['commit', '-m', 'move across projects']).status, 0);

    const gWs = loadWorkspace(gitDir);
    const gGraph = buildProjectGraph(gWs);
    const committedRenameAff = computeAffectedProjects(gWs, gGraph, { base: 'main', head: 'HEAD' });
    assert.deepEqual(committedRenameAff.affectedProjects, ['one', 'two']);

    // Explicit invalid base or head ref throws
    assert.throws(() => computeAffectedProjects(gWs, gGraph, { base: 'no-such-branch', head: 'HEAD' }), /does not exist/i);
    assert.throws(() => computeAffectedProjects(gWs, gGraph, { base: 'main', head: 'no-such-head' }), /does not exist/i);

    // Windows backslash `--files` normalizes cleanly
    const winFilesAff = computeAffectedProjects(gWs, gGraph, { files: ['.\\nulweld.json'] });
    assert.equal(winFilesAff.affectsAll, true);

    // Missing default `main` branch falls back safely to `affectsAll: true` instead of returning `[]`
    assert.equal(runG(['branch', '-D', 'main']).status, 0);
    const missingDefaultAff = computeAffectedProjects(gWs, gGraph, {});
    assert.equal(missingDefaultAff.affectsAll, true);
    assert.deepEqual(missingDefaultAff.affectedProjects, ['one', 'two']);

    // 11. CLI ergonomics: `nulweld lint <unknown>` and `nulweld build <lib-without-build>` fail non-zero
    const badLint = spawnSync(process.execPath, [CLI_ENTRY, 'lint', 'nonexistent-proj'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(badLint.status, 0);
    assert.match(badLint.stderr, /unknown workspace project/i);

    const badBuild = spawnSync(process.execPath, [CLI_ENTRY, 'build', 'erp-shared'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(badBuild.status, 0);
    assert.match(badBuild.stderr, /does not define target "build"/i);

    // 12. Root `nulweld.json` enforces `scope:framework` isolation
    const repoWs = loadWorkspace(REPO_ROOT);
    assert.ok(
      repoWs.boundaries.rules.some(
        (r) => r.sourceTag === 'scope:framework' && Array.isArray(r.onlyDependOnLibsWithTags) && r.onlyDependOnLibsWithTags.includes('scope:framework')
      ),
      'Root nulweld.json must include scope:framework boundary rule'
    );
  });

  it('verifies runner.mjs (TEST_FILE_RE, numeric string parallel, serve rejection, SIGINT cleanup, cache protectedDirs) and lib fixes (lexer, html, graph, cache, affected, workspace)', async () => {
    // 1. lexer.mjs: escape decoding in static/dynamic imports, interpolated dynamic import prefixes, and ASI export { local }
    const lexSpecs = extractImportSpecifiers(
      [
        "import fs1 from '\\x6e\\x6f\\x64\\x65:fs';",
        "import fs2 from '\\u006eode:path';",
        "import fs3 from '\\u{6e}ode:os';",
        "const dyn = import(`@acme/pkg/${name}`);",
        "const dynRel = import(`./chunks/${name}`);",
        "const local = 1;",
        "export { local }",
        "from('./not-a-reexport.js');",
      ].join('\n'),
    );
    const specValues = lexSpecs.map((s) => s.specifier);
    assert.ok(specValues.includes('node:fs'), `Expected decoded node:fs in ${JSON.stringify(specValues)}`);
    assert.ok(specValues.includes('node:path'));
    assert.ok(specValues.includes('node:os'));
    assert.ok(specValues.includes('@acme/pkg/'));
    assert.ok(specValues.includes('./chunks/'));
    assert.equal(specValues.includes('./not-a-reexport.js'), false, 'ASI export { local }\\nfrom(...) must not be treated as re-export');

    // 2. html.mjs: ignores comments & rawtext scripts/styles, preserves importmap attributes, and uses HMR sentinel id
    const trickyHtml = [
      '<!DOCTYPE html><html>',
      '<!-- <head><script type="importmap">{"imports":{"fake":"/fake.js"}}</script></head><body></body> -->',
      '<head>',
      '<script type="importmap" nonce="n-123">{"imports":{"keep":"/keep.js"}}</script>',
      '<script>const fake = "</head></body>/__nulweld_hmr";</script>',
      '</head>',
      '<body><main>App</main></body></html>',
    ].join('\n');
    const foundMap = findImportMapTag(trickyHtml);
    assert.ok(foundMap && foundMap.openTag.includes('nonce="n-123"'));
    const transformed = transformDevHtml(trickyHtml, { '@nulweld/web': '/packages/core/index.js' });
    assert.ok(transformed.includes('<script type="importmap" nonce="n-123">'), 'Original importmap attributes must be preserved');
    assert.ok(transformed.includes('"@nulweld/web": "/packages/core/index.js"'));
    assert.ok(transformed.includes('"keep": "/keep.js"'));
    assert.ok(transformed.includes('id="__nulweld_hmr_client"'), 'HMR script must still inject despite /__nulweld_hmr inside user script');
    assert.ok(transformed.indexOf('id="__nulweld_hmr_client"') > transformed.indexOf('<main>App</main>'));
    assert.ok(injectIntoHead(trickyHtml, '<meta name="x">').indexOf('<meta name="x">') > trickyHtml.indexOf('-->'));
    assert.ok(injectBeforeBodyClose(trickyHtml, '<!-- tail -->').indexOf('<!-- tail -->') > trickyHtml.indexOf('<main>App</main>'));

    // 3. Workspace + runner + graph + cache + affected regression suite
    const dir = makeTempDir('nulweld-part1-reg-');
    await initProject({ dir, preset: 'empty', name: 'reg', scope: 'reg', silent: true });
    await generateProject({ generator: 'app', name: 'web-a', appType: 'frontend', dir, silent: true });
    await generateProject({ generator: 'app', name: 'web-b', appType: 'frontend', dir, silent: true });
    await generateProject({ generator: 'app', name: 'api-a', appType: 'backend', dir, silent: true });
    await generateProject({ generator: 'lib', name: 'shared-a', runtime: 'isomorphic', dir, silent: true });

    // 3a. runner.mjs TEST_FILE_RE discovers .test.tsx, .spec.jsx, .test.cjs
    fs.writeFileSync(path.join(dir, 'apps', 'web-a', 'ui.test.tsx'), 'export {};\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'apps', 'web-a', 'ui.spec.jsx'), 'export {};\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'apps', 'web-a', 'legacy.test.cjs'), 'module.exports = {};\n', 'utf8');
    let ws = loadWorkspace(dir);
    const foundTests = discoverProjectTestFiles(ws, ws.projects['web-a']).map((f) => path.basename(f));
    assert.ok(foundTests.includes('ui.test.tsx'));
    assert.ok(foundTests.includes('ui.spec.jsx'));
    assert.ok(foundTests.includes('legacy.test.cjs'));

    // 3b. workspace.mjs: rejects prototype keys via resolveProjectTarget & colon paths in isBrowserAccessibleLibFile
    assert.throws(() => resolveProjectTarget(ws, '__proto__', 'test'), /Unknown workspace project/i);
    assert.throws(() => resolveProjectTarget(ws, 'web-a', 'toString'), /does not define target/i);
    assert.equal(resolveProjectOrDir(ws, 'constructor').kind, 'dir');
    assert.equal(isBrowserAccessibleLibFile(ws, path.join(dir, 'libs', 'shared-a', 'index.ts:stream')), false);
    const badSrcProjDir = path.join(dir, 'apps', 'bad-src');
    fs.mkdirSync(badSrcProjDir, { recursive: true });
    fs.writeFileSync(
      path.join(badSrcProjDir, 'project.json'),
      JSON.stringify({ name: 'bad-src', projectType: 'application', runtime: 'browser', sourceRoot: 'apps/web-a' }),
      'utf8',
    );
    assert.throws(() => loadWorkspace(dir), /Unsafe sourceRoot/i);
    fs.rmSync(badSrcProjDir, { recursive: true, force: true });

    // 3c. graph.mjs: query/hash stripping, multi-item SCSS @import with comments/urls, and build apiProject edge
    fs.writeFileSync(
      path.join(dir, 'apps', 'web-a', 'extra.scss'),
      [
        '/* url(https://cdn.example.com/a.png) */',
        ".bg { background: url(https://cdn.example.com/bg.png); }",
        "@import './styles.scss', '../../libs/shared-a/index.ts?v=1#top';",
      ].join('\n'),
      'utf8',
    );
    const webAProjPath = path.join(dir, 'apps', 'web-a', 'project.json');
    const webAProj = JSON.parse(fs.readFileSync(webAProjPath, 'utf8'));
    webAProj.targets.build = {
      ...(webAProj.targets.build || {}),
      executor: 'nulweld:build',
      options: { ...(webAProj.targets.build?.options || {}), apiProject: 'api-a' },
    };
    fs.writeFileSync(webAProjPath, JSON.stringify(webAProj, null, 2) + '\n', 'utf8');
    ws = loadWorkspace(dir);
    const graph = buildProjectGraph(ws);
    assert.ok(graph.dependencies['web-a'].has('shared-a'), 'Query/hash-stripped SCSS @import must resolve project edge');
    assert.ok(graph.dependencies['web-a'].has('api-a'), 'build.options.apiProject must add implicit-api graph edge');

    // 3d. cache.mjs: NODE_ENV changes hash, missing outputs refuse to publish, .git & sibling project outputs rejected
    const prevNodeEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'development';
      const hDev = computeTaskHash(ws, graph, { projectName: 'web-b', targetName: 'build', target: ws.projects['web-b'].targets.build });
      process.env.NODE_ENV = 'production';
      const hProd = computeTaskHash(ws, graph, { projectName: 'web-b', targetName: 'build', target: ws.projects['web-b'].targets.build });
      assert.notEqual(hDev, hProd, 'NODE_ENV must affect task cache hash');
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }
    assert.equal(
      writeCacheEntry(ws, '01'.repeat(32), { outputs: ['dist/does-not-exist'] }),
      false,
      'writeCacheEntry must refuse to publish when declared output is missing',
    );
    assert.throws(
      () => writeCacheEntry(ws, '02'.repeat(32), { outputs: ['.git/hooks'] }),
      /\.git|refusing/i,
    );
    assert.throws(
      () => writeCacheEntry(ws, '03'.repeat(32), { outputs: ['apps/web-b'] }),
      /overlaps project|refusing/i,
    );

    // 3e. runner.mjs: runMany rejects interactive serve targets cleanly (dev / server)
    await assert.rejects(
      () => runMany({ workspace: ws, targetName: 'dev', silent: true }),
      /interactive serve target|run-many/i,
    );

    // 3f. runner.mjs: coerces numeric string `parallel` ("1") and kills active children + cleans up SIGINT listeners
    const sleepProjDir = path.join(dir, 'apps', 'sig-test');
    fs.mkdirSync(sleepProjDir, { recursive: true });
    fs.writeFileSync(
      path.join(sleepProjDir, 'project.json'),
      JSON.stringify({
        name: 'sig-test',
        projectType: 'application',
        runtime: 'node',
        targets: {
          quick: {
            executor: 'nulweld:exec',
            cache: false,
            options: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
          },
          hang: {
            executor: 'nulweld:exec',
            cache: false,
            options: { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 30000)'] },
          },
        },
      }),
      'utf8',
    );
    ws = loadWorkspace(dir);

    const strParRes = await runMany({
      workspace: ws,
      targetName: 'quick',
      projects: ['sig-test'],
      parallel: '1',
      silent: true,
    });
    assert.equal(strParRes.ok, true);

    const sigIntBefore = process.listenerCount('SIGINT');
    const sigTermBefore = process.listenerCount('SIGTERM');
    const hangPromise = runTarget({ workspace: ws, projectName: 'sig-test', targetName: 'hang', silent: true });
    setTimeout(() => process.emit('SIGINT'), 150);
    const hangRes = await hangPromise;
    assert.equal(hangRes.ok, false, 'Interrupted task must report failure');
    assert.equal(process.listenerCount('SIGINT'), sigIntBefore, 'SIGINT handler must be cleaned up');
    assert.equal(process.listenerCount('SIGTERM'), sigTermBefore, 'SIGTERM handler must be cleaned up');

    // 3g. affected.mjs: resolves changed files accurately when workspace path traverses a symlink/junction
    const realGitWs = makeTempDir('nulweld-sym-git-real-');
    await initProject({ dir: realGitWs, preset: 'empty', name: 'symgit', scope: 'symgit', silent: true });
    await generateProject({ generator: 'app', name: 'one', appType: 'frontend', dir: realGitWs, silent: true });
    await generateProject({ generator: 'app', name: 'two', appType: 'frontend', dir: realGitWs, silent: true });
    const runSymGit = (args) => spawnSync('git', args, { cwd: realGitWs, encoding: 'utf8', windowsHide: true });
    if (runSymGit(['init', '-b', 'main']).status !== 0) {
      runSymGit(['init']);
      runSymGit(['checkout', '-b', 'main']);
    }
    runSymGit(['config', 'user.email', 'test@nulweld.dev']);
    runSymGit(['config', 'user.name', 'Nulweld Test']);
    runSymGit(['add', '.']);
    assert.equal(runSymGit(['commit', '-m', 'init']).status, 0);
    fs.appendFileSync(path.join(realGitWs, 'apps', 'one', 'styles.scss'), '\n/* changed */\n', 'utf8');

    const linkHolder = makeTempDir('nulweld-sym-git-link-');
    const linkedWsPath = path.join(linkHolder, 'linked-ws');
    fs.symlinkSync(realGitWs, linkedWsPath, process.platform === 'win32' ? 'junction' : 'dir');
    const symWs = loadWorkspace(linkedWsPath);
    const symGraph = buildProjectGraph(symWs);
    const symAff = computeAffectedProjects(symWs, symGraph, { base: 'main', head: 'HEAD' });
    assert.deepEqual(symAff.affectedProjects, ['one']);
  });

  it('H-12, H-22, M-28 & Low generate: symlink/.js->.ts/createRequire/bound-import boundaries, atomic cache & hash completeness, and generator symlink/JSONC safety', async () => {
    const dir = makeTempDir('nulweld-h12-h22-m28-');
    await initProject({ dir, preset: 'empty', name: 'hardened', scope: 'hardened', silent: true });
    await generateProject({ generator: 'app', name: 'alpha', appType: 'frontend', dir, silent: true });
    await generateProject({ generator: 'app', name: 'beta', appType: 'frontend', dir, silent: true });
    await generateProject({ generator: 'app', name: 'api', appType: 'backend', dir, silent: true });

    // 1. H-12: TS ESM `.js` -> `.ts` resolution, createRequire alias, bound dynamic import(ident), and intra-workspace symlink boundary checks
    const betaSecretTs = path.join(dir, 'apps', 'beta', 'secret.ts');
    fs.writeFileSync(betaSecretTs, 'export const secret = 42;\n', 'utf8');

    // 1a. `.js` -> `.ts` relative cross-app import
    const jsToTsFile = path.join(dir, 'apps', 'alpha', 'cross-js-ext.ts');
    fs.writeFileSync(jsToTsFile, "import { secret } from '../beta/secret.js';\nexport const v = secret;\n", 'utf8');
    // 1b. bound dynamic import(ident) cross-app import
    const boundDynFile = path.join(dir, 'apps', 'alpha', 'cross-bound.ts');
    fs.writeFileSync(boundDynFile, "const target = '../beta/secret.ts';\nexport const load = () => import(target);\n", 'utf8');
    // 1c. createRequire alias in Node backend app crossing into frontend app
    const reqAliasFile = path.join(dir, 'apps', 'api', 'cross-req.ts');
    fs.writeFileSync(
      reqAliasFile,
      "import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\nexport const leaked = req('../beta/secret.js');\n",
      'utf8',
    );
    // 1d. Intra-workspace symlink inside alpha pointing to beta/secret.ts
    const symLinkInsideAlpha = path.join(dir, 'apps', 'alpha', 'local-alias.ts');
    const symImporter = path.join(dir, 'apps', 'alpha', 'use-sym.ts');
    let fileSymOk = false;
    try {
      fs.symlinkSync(betaSecretTs, symLinkInsideAlpha, 'file');
      fs.writeFileSync(symImporter, "import { secret } from './local-alias.js';\nexport const s = secret;\n", 'utf8');
      fileSymOk = true;
    } catch {}

    let ws = loadWorkspace(dir);
    let graph = buildProjectGraph(ws);
    const bounds = checkWorkspaceBoundaries(ws, { graph });
    assert.equal(bounds.ok, false);

    // Check resolvedPath for `.js` -> `.ts` points to actual `.ts` file
    const jsEdge = graph.importEdges.find((e) => e.file.endsWith('cross-js-ext.ts') && e.target === 'beta');
    assert.ok(jsEdge, 'TS ESM `.js` -> `.ts` cross-app import must create graph edge');
    assert.ok(jsEdge.resolvedPath.endsWith('secret.ts'), `Expected resolvedPath to end with secret.ts, got ${jsEdge.resolvedPath}`);

    const boundEdge = graph.importEdges.find((e) => e.file.endsWith('cross-bound.ts') && e.target === 'beta');
    assert.ok(boundEdge, 'Bound dynamic import(ident) must create graph edge');

    const reqEdge = graph.importEdges.find((e) => e.file.endsWith('cross-req.ts') && e.target === 'beta');
    assert.ok(reqEdge, 'createRequire alias cross-app import must create graph edge');

    if (fileSymOk) {
      const symEdge = graph.importEdges.find((e) => e.file.endsWith('use-sym.ts') && e.target === 'beta');
      assert.ok(symEdge, 'Intra-workspace file symlink pointing to another project must trip boundary graph');
      assert.ok(
        bounds.violations.some((v) => v.file.endsWith('use-sym.ts') && v.targetProject === 'beta'),
        'Intra-workspace symlink must record boundary violation',
      );
      fs.unlinkSync(symLinkInsideAlpha);
      fs.unlinkSync(symImporter);
    }
    fs.unlinkSync(jsToTsFile);
    fs.unlinkSync(boundDynFile);
    fs.unlinkSync(reqAliasFile);

    // 2. H-22: cache hash validation, atomic collision handling, and non-destructive restoreCacheOutputs
    ws = loadWorkspace(dir);
    assert.equal(readCacheEntry(ws, '../escape'), null, 'Invalid traversal hash must be rejected by readCacheEntry');
    assert.equal(readCacheEntry(ws, 'short-hash'), null, 'Non-64-hex hash must be rejected by readCacheEntry');
    assert.equal(writeCacheEntry(ws, '../escape', { meta: {}, stdout: '', stderr: '' }), false, 'Invalid hash must be rejected by writeCacheEntry');

    const validHash = 'a'.repeat(64);
    const outRel = 'dist/apps/alpha';
    const outAbs = path.join(dir, outRel);
    fs.mkdirSync(outAbs, { recursive: true });
    fs.writeFileSync(path.join(outAbs, 'bundle.js'), 'export const v = 1;\n', 'utf8');

    // Write valid complete cache entry
    assert.equal(
      writeCacheEntry(ws, validHash, { meta: { tag: 'first' }, stdout: 'first', stderr: '', outputs: [outRel] }),
      true,
    );
    // Second concurrent write for the same content-addressed hash MUST preserve existing complete entry cleanly
    assert.equal(
      writeCacheEntry(ws, validHash, { meta: { tag: 'second' }, stdout: 'second', stderr: '', outputs: [outRel] }),
      true,
    );
    const entry1 = readCacheEntry(ws, validHash);
    assert.equal(entry1?.meta?.tag, 'first');

    // Incomplete/corrupt leftover directory at finalDir MUST be atomically moved aside & replaced
    const corruptHash = 'b'.repeat(64);
    const corruptDir = path.join(dir, '.nulweld', 'cache', corruptHash);
    fs.mkdirSync(corruptDir, { recursive: true });
    fs.writeFileSync(path.join(corruptDir, 'meta.json'), '{ truncated', 'utf8');
    assert.equal(
      writeCacheEntry(ws, corruptHash, { meta: { tag: 'recovered' }, stdout: 'ok', stderr: '', outputs: [outRel] }),
      true,
    );
    const entryRecovered = readCacheEntry(ws, corruptHash);
    assert.equal(entryRecovered?.meta?.tag, 'recovered');

    // Non-destructive restoreCacheOutputs: inject a nested symlink inside cached output;
    // restore MUST fail and leave pre-existing destination files intact!
    const poisonHash = 'c'.repeat(64);
    assert.equal(
      writeCacheEntry(ws, poisonHash, { meta: { tag: 'poison' }, stdout: '', stderr: '', outputs: [outRel] }),
      true,
    );
    const poisonEntry = readCacheEntry(ws, poisonHash);
    const cachedKeyDir = fs.readdirSync(path.join(poisonEntry.entryDir, 'outputs'))[0];
    const nestedPoisonLink = path.join(poisonEntry.entryDir, 'outputs', cachedKeyDir, 'nested-evil.js');
    let poisonSymOk = false;
    try {
      fs.symlinkSync(path.join(dir, 'nulweld.json'), nestedPoisonLink, 'file');
      poisonSymOk = true;
    } catch {}
    if (poisonSymOk) {
      fs.writeFileSync(path.join(outAbs, 'bundle.js'), 'export const precious = "keep-me";\n', 'utf8');
      const restored = restoreCacheOutputs(ws, poisonEntry, [outRel]);
      assert.equal(restored, false, 'Restore with nested symlink in cached tree must fail');
      assert.equal(
        fs.readFileSync(path.join(outAbs, 'bundle.js'), 'utf8'),
        'export const precious = "keep-me";\n',
        'Failed restoreCacheOutputs MUST NOT wipe pre-existing destination output',
      );
    }

    // 3. M-28: computeTaskHash invalidates on nulweld.lock.json, root vendor/, and nulweld.json /packages/* edits
    ws = loadWorkspace(dir);
    graph = buildProjectGraph(ws);
    const buildTarget = ws.projects.alpha.targets.build;
    const h0 = computeTaskHash(ws, graph, { projectName: 'alpha', targetName: 'build', target: buildTarget });

    fs.writeFileSync(path.join(dir, 'nulweld.lock.json'), JSON.stringify({ lockfileVersion: 1, packages: { a: { integrity: 'sha256-1' } } }), 'utf8');
    const h1 = computeTaskHash(ws, graph, { projectName: 'alpha', targetName: 'build', target: buildTarget });
    assert.notEqual(h1, h0, 'computeTaskHash must invalidate when nulweld.lock.json changes');

    fs.mkdirSync(path.join(dir, 'vendor', 'chart'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'vendor', 'chart', 'index.js'), 'export const c = 1;\n', 'utf8');
    const h2 = computeTaskHash(ws, graph, { projectName: 'alpha', targetName: 'build', target: buildTarget });
    assert.notEqual(h2, h1, 'computeTaskHash must invalidate when root vendor/ changes');

    fs.mkdirSync(path.join(dir, 'packages', 'theme'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'packages', 'theme', 'tokens.css'), ':root { --x: 1; }\n', 'utf8');
    const cfgPath = path.join(dir, 'nulweld.json');
    const cfgObj = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfgObj.imports = { ...(cfgObj.imports || {}), '@nulweld/theme/': '/packages/theme/' };
    fs.writeFileSync(cfgPath, JSON.stringify(cfgObj, null, 2), 'utf8');
    ws = loadWorkspace(dir);
    graph = buildProjectGraph(ws);
    const h3 = computeTaskHash(ws, graph, { projectName: 'alpha', targetName: 'build', target: ws.projects.alpha.targets.build });
    fs.writeFileSync(path.join(dir, 'packages', 'theme', 'tokens.css'), ':root { --x: 2; }\n', 'utf8');
    const h4 = computeTaskHash(ws, graph, { projectName: 'alpha', targetName: 'build', target: ws.projects.alpha.targets.build });
    assert.notEqual(h4, h3, 'computeTaskHash must invalidate when nulweld.json-enqueued /packages/* asset changes');

    // 4. Low generate: symlink refusal before --force AND JSONC warning in upsertTsconfigPaths
    const symTargetFile = path.join(dir, 'outside-marker.txt');
    fs.writeFileSync(symTargetFile, 'DO_NOT_OVERWRITE', 'utf8');
    const symlinkedAppFile = path.join(dir, 'apps', 'beta', 'index.html');
    let genSymOk = false;
    try {
      fs.unlinkSync(symlinkedAppFile);
      fs.symlinkSync(symTargetFile, symlinkedAppFile, 'file');
      genSymOk = true;
    } catch {}
    if (genSymOk) {
      await assert.rejects(
        () => generateProject({ generator: 'app', name: 'beta', appType: 'frontend', dir, force: true, silent: true }),
        /Refusing to write through symlink/i,
      );
      assert.equal(fs.readFileSync(symTargetFile, 'utf8'), 'DO_NOT_OVERWRITE');
    }

    fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{\n  // JSONC comment\n  "compilerOptions": {},\n}\n', 'utf8');
    const warnMessages = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnMessages.push(args.join(' '));
    try {
      const updated = upsertTsconfigPaths(dir, { '@hardened/util': ['./libs/util/index.ts'] }, { silent: false });
      assert.equal(updated, false);
      assert.ok(warnMessages.some((m) => /JSONC|tsconfig\.json/i.test(m)), 'upsertTsconfigPaths must warn on JSONC');
    } finally {
      console.warn = origWarn;
    }
  });

  it('M-1, M-7 & L-5: hardens HTML/CSS graph extraction, incremental directory pruning, consumer-before-target libs, ..foo.ts, /libs/* symlinks, and Mermaid sanitization', async () => {
    const dir = makeTempDir('nulweld-m1-m7-l5-');
    await initProject({ dir, preset: 'empty', name: 'gws', scope: 'gws', silent: true });
    await generateProject({ generator: 'app', name: 'web', appType: 'frontend', dir, silent: true });
    await generateProject({ generator: 'app', name: 'other', appType: 'frontend', dir, silent: true });
    await generateProject({ generator: 'lib', name: 'iso', runtime: 'isomorphic', dir, silent: true });
    await generateProject({ generator: 'lib', name: 'srv', runtime: 'node', dir, silent: true });

    // Create a local packages/server fixture project inside workspace so /packages/server/index.js maps to a registered node project
    const pkgSrvDir = path.join(dir, 'packages', 'server');
    fs.mkdirSync(pkgSrvDir, { recursive: true });
    fs.writeFileSync(path.join(pkgSrvDir, 'index.js'), 'export const srv = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(pkgSrvDir, 'package.json'),
      JSON.stringify({ name: '@nulweld/server', version: '0.1.0', type: 'module', main: './index.js' }, null, 2) + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(pkgSrvDir, 'project.json'),
      JSON.stringify({ name: 'server', projectType: 'library', runtime: 'node', importPath: '@nulweld/server', entry: 'packages/server/index.js' }, null, 2) + '\n',
      'utf8',
    );

    // 1. M-1: HTML scanHtmlTags (quoted `>`, `<script href src>`, rawtext skip) + HTML/CSS ?query/#hash stripping
    const m1Html = path.join(dir, 'apps', 'web', 'm1-check.html');
    fs.writeFileSync(
      m1Html,
      [
        '<!DOCTYPE html><html><head>',
        '<script data-cond="a > b" type="module" src="/packages/server/index.js"></script>',
        '<script href="ignored" src="/libs/srv/index.ts?v=1#top"></script>',
        '<script>const fake = "<script src=\\"/libs/iso/index.ts\\"></script>";</script>',
        '</head><body></body></html>',
      ].join('\n'),
      'utf8',
    );
    const m1Css = path.join(dir, 'apps', 'web', 'm1-query.scss');
    fs.writeFileSync(
      m1Css,
      [
        "@import '@gws/srv/index.ts?v=1#frag';",
        "@import '@nulweld/server?v=2';",
      ].join('\n') + '\n',
      'utf8',
    );

    let ws = loadWorkspace(dir);
    let graph = buildProjectGraph(ws);
    assert.ok(
      graph.importEdges.some((e) => e.file.endsWith('m1-check.html') && e.target === 'server'),
      'Quoted `>` inside HTML attribute must not truncate <script src="/packages/server/index.js">',
    );
    assert.ok(
      graph.importEdges.some((e) => e.file.endsWith('m1-check.html') && e.target === 'srv'),
      '<script href="ignored" src="..."> must read src (never shadowed by href)',
    );
    assert.equal(
      graph.importEdges.some((e) => e.file.endsWith('m1-check.html') && e.target === 'iso'),
      false,
      'Rawtext <script> body must not produce false-positive HTML graph edges',
    );
    assert.ok(
      graph.importEdges.some((e) => e.file.endsWith('m1-query.scss') && e.target === 'srv'),
      'Query/hash-stripped workspace lib @import in SCSS must resolve target project',
    );
    assert.ok(
      graph.importEdges.some((e) => e.file.endsWith('m1-query.scss') && e.target === 'server'),
      'Query/hash-stripped official package @import in SCSS must resolve target project',
    );
    const m1Bounds = checkWorkspaceBoundaries(ws, { graph });
    assert.equal(m1Bounds.ok, false);
    assert.ok(m1Bounds.violations.some((v) => v.file.endsWith('m1-check.html') && v.targetProject === 'server'));

    fs.unlinkSync(m1Html);
    fs.unlinkSync(m1Css);

    // 2. M-7a: updateProjectGraphForFiles prunes deleted directories without wiping existing directories
    const featDir = path.join(dir, 'apps', 'web', 'feature-dir');
    const featFile = path.join(featDir, 'use-iso.ts');
    fs.mkdirSync(featDir, { recursive: true });
    fs.writeFileSync(featFile, "import { formatDisplayName } from '@gws/iso';\nexport { formatDisplayName };\n", 'utf8');

    ws = loadWorkspace(dir);
    graph = buildProjectGraph(ws);
    assert.equal(graph.dependencies.web.has('iso'), true);

    // Passing an existing directory path must NOT prune living child edges
    const existingDirUpd = updateProjectGraphForFiles(ws, graph, [featDir]);
    assert.equal(existingDirUpd.edgesChanged, false);
    assert.equal(graph.dependencies.web.has('iso'), true, 'Existing directory event must preserve child file edges');

    // Deleting the directory and notifying updateProjectGraphForFiles with the directory path must prune child edges
    fs.rmSync(featDir, { recursive: true, force: true });
    const delDirUpd = updateProjectGraphForFiles(ws, graph, [featDir]);
    assert.equal(delDirUpd.edgesChanged, true);
    assert.equal(graph.dependencies.web.has('iso'), false, 'Deleted directory must prune all cached child file edges');

    // 3. M-7b: Consumer-before-target workspace-lib subpath import records edge before target file exists
    const consumerBeforeTarget = path.join(dir, 'apps', 'web', 'future-consumer.ts');
    fs.writeFileSync(
      consumerBeforeTarget,
      "import { helper } from '@gws/iso/not-created-yet';\nexport { helper };\n",
      'utf8',
    );
    const cbtUpd = updateProjectGraphForFiles(ws, graph, [consumerBeforeTarget]);
    assert.equal(cbtUpd.edgesChanged, true);
    assert.equal(graph.dependencies.web.has('iso'), true, 'Consumer importing non-existent workspace-lib subpath must record edge');
    fs.unlinkSync(consumerBeforeTarget);
    updateProjectGraphForFiles(ws, graph, [consumerBeforeTarget]);
    assert.equal(graph.dependencies.web.has('iso'), false);

    // 4. M-7c: `..foo.ts` inside project root is NOT ignored by incremental graph update
    const dotdotFile = path.join(dir, 'apps', 'web', '..foo.ts');
    fs.writeFileSync(dotdotFile, "import { formatDisplayName } from '@gws/iso';\nexport { formatDisplayName };\n", 'utf8');
    const ddUpd = updateProjectGraphForFiles(ws, graph, [dotdotFile]);
    assert.equal(ddUpd.edgesChanged, true);
    assert.equal(graph.dependencies.web.has('iso'), true, 'Valid ..foo.ts file inside project must be scanned');
    fs.unlinkSync(dotdotFile);
    updateProjectGraphForFiles(ws, graph, [dotdotFile]);

    // 5. M-7c2: Intra-workspace symlink under /libs/* resolves realpath to actual owning project
    const symUnderIso = path.join(dir, 'libs', 'iso', 'sneaky-srv.ts');
    const useSymMount = path.join(dir, 'apps', 'web', 'mount-sym.html');
    let symCreated = false;
    try {
      fs.symlinkSync(path.join(dir, 'libs', 'srv', 'index.ts'), symUnderIso, 'file');
      symCreated = true;
    } catch {}
    if (symCreated) {
      fs.writeFileSync(
        useSymMount,
        '<script type="module" src="/libs/iso/sneaky-srv.ts?v=1"></script>\n',
        'utf8',
      );
      ws = loadWorkspace(dir);
      const symGraph = buildProjectGraph(ws);
      assert.equal(symGraph.dependencies.web.has('srv'), true, 'Symlink under /libs/iso -> libs/srv must map edge to srv');
      const symBounds = checkWorkspaceBoundaries(ws, { graph: symGraph });
      assert.equal(symBounds.ok, false);
      assert.ok(symBounds.violations.some((v) => v.type === 'boundary_runtime_mismatch' && v.targetProject === 'srv'));
      fs.unlinkSync(useSymMount);
      fs.unlinkSync(symUnderIso);
    }

    // 6. L-5: Mermaid formatter prefixes reserved keywords (and fallback IDs) with `p_`, strips \r/\n in labels, sanitizes edge.type
    const reservedMermaid = formatProjectGraph(
      {
        nodes: {
          end: { name: 'end', projectType: 'application', runtime: 'node', rootRel: 'apps/end', tags: [], importPath: null, targets: [] },
          subgraph: { name: 'subgraph', projectType: 'library', runtime: 'isomorphic', rootRel: 'libs/subgraph', tags: [], importPath: null, targets: [] },
          classDef: { name: 'classDef', projectType: 'library', runtime: 'browser', rootRel: 'libs/classDef', tags: [], importPath: null, targets: [] },
          'bad\nname\r': { name: 'bad\nname\r', projectType: 'application', runtime: 'browser', rootRel: 'apps/bad', tags: [], importPath: null, targets: [] },
        },
        dependencies: {
          end: new Set(['subgraph', 'classDef']),
          subgraph: new Set(),
          classDef: new Set(),
          'bad\nname\r': new Set(),
        },
        edges: [
          { source: 'end', target: 'subgraph', type: 'static|weird\nedge\rtype' },
          { source: 'click', target: '123', type: 'implicit|x' },
        ],
      },
      'mermaid',
    );
    assert.ok(reservedMermaid.includes('  p_end["end (application, node)"]'), `Expected p_end node, got:\n${reservedMermaid}`);
    assert.ok(reservedMermaid.includes('  p_subgraph["subgraph (library, isomorphic)"]'));
    assert.ok(reservedMermaid.includes('  p_classDef["classDef (library, browser)"]'));
    assert.ok(reservedMermaid.includes('  bad_name_["badname (application, browser)"]'), `Expected CR/LF stripped label, got:\n${reservedMermaid}`);
    assert.ok(reservedMermaid.includes('  p_end -->|static_weird_edge_type| p_subgraph'), `Expected sanitized edge type, got:\n${reservedMermaid}`);
    assert.ok(reservedMermaid.includes('  p_click -.->|implicit_x| p_123'), `Expected p_-prefixed fallback IDs, got:\n${reservedMermaid}`);
    assert.equal(reservedMermaid.includes('\r'), false, 'Mermaid output must not contain raw CR');
  });

  it('M-20: generated backend app templates normalize NODE_ENV (case-insensitive, trimmed, matching production & prod)', async () => {
    const dir = makeTempDir('m20-gen-');
    await initProject({ dir, preset: 'empty', name: 'm20ws', scope: 'm20ws', silent: true });
    await generateProject({ generator: 'app', name: 'api', appType: 'backend', dir, silent: true });

    const appModSrc = fs.readFileSync(path.join(dir, 'apps', 'api', 'app.module.ts'), 'utf8');
    const mainSrc = fs.readFileSync(path.join(dir, 'apps', 'api', 'main.ts'), 'utf8');
    assert.equal(/process\.env\.NODE_ENV\s*[!=]==\s*['"]production['"]/.test(appModSrc), false, 'app.module.ts must not use raw NODE_ENV === production');
    assert.equal(/process\.env\.NODE_ENV\s*[!=]==\s*['"]production['"]/.test(mainSrc), false, 'main.ts must not use raw NODE_ENV ===/!== production');
    assert.ok(
      appModSrc.includes("['production', 'prod'].includes(String(process.env.NODE_ENV || '').trim().toLowerCase())"),
      'app.module.ts must normalize NODE_ENV for production and prod',
    );
    assert.ok(
      mainSrc.includes("['production', 'prod'].includes(String(process.env.NODE_ENV || '').trim().toLowerCase())"),
      'main.ts must normalize NODE_ENV for production and prod',
    );
  });

  it('M-21: nulweld:build-server with clientProject forwards explicit and inherited client minify option to buildProject', async () => {
    const dir = makeTempDir('m21-minify-');
    await initProject({ dir, preset: 'empty', name: 'm21ws', scope: 'm21ws', silent: true });
    await generateProject({ generator: 'app', name: 'web', appType: 'frontend', dir, silent: true });
    await generateProject({ generator: 'app', name: 'api', appType: 'backend', dir, silent: true });

    // Add a distinctive comment in web's CSS so we can verify minification occurred
    fs.writeFileSync(
      path.join(dir, 'apps', 'web', 'extra.css'),
      '/* M21_STRIP_ME_COMMENT */\n.m21-box {\n  color: red;\n}\n',
      'utf8',
    );
    const webHtmlPath = path.join(dir, 'apps', 'web', 'index.html');
    const webHtml = fs.readFileSync(webHtmlPath, 'utf8');
    fs.writeFileSync(
      webHtmlPath,
      webHtml.replace('</head>', '  <link rel="stylesheet" href="/extra.css">\n</head>'),
      'utf8',
    );

    // Wire api's build-server target to clientProject: "web"
    const apiProjPath = path.join(dir, 'apps', 'api', 'project.json');
    const apiProj = JSON.parse(fs.readFileSync(apiProjPath, 'utf8'));
    apiProj.targets.build.options.clientProject = 'web';
    fs.writeFileSync(apiProjPath, JSON.stringify(apiProj, null, 2) + '\n', 'utf8');

    // 1. Explicit cliOptions.minify: true must minify client assets
    let ws = loadWorkspace(dir);
    let graph = buildProjectGraph(ws);
    const rExplicit = await runTarget({
      workspace: ws,
      graph,
      projectName: 'api',
      targetName: 'build',
      cliOptions: { minify: true, out: 'dist/api-explicit' },
      skipCache: true,
      silent: true,
    });
    assert.equal(rExplicit.ok, true);
    const explicitCssFile = fs
      .readdirSync(path.join(dir, 'dist', 'api-explicit', 'client'))
      .find((f) => f.startsWith('extra.') && f.endsWith('.css'));
    assert.ok(explicitCssFile, 'Expected hashed extra.*.css in dist/api-explicit/client');
    const explicitCss = fs.readFileSync(path.join(dir, 'dist', 'api-explicit', 'client', explicitCssFile), 'utf8');
    assert.equal(explicitCss.includes('M21_STRIP_ME_COMMENT'), false, 'Explicit --minify must minify client CSS');

    // 2. Inherited clientProj.targets.build.options.minify: true must minify client assets
    const webProjPath = path.join(dir, 'apps', 'web', 'project.json');
    const webProj = JSON.parse(fs.readFileSync(webProjPath, 'utf8'));
    webProj.targets.build.options.minify = true;
    fs.writeFileSync(webProjPath, JSON.stringify(webProj, null, 2) + '\n', 'utf8');

    ws = loadWorkspace(dir);
    graph = buildProjectGraph(ws);
    const rInherited = await runTarget({
      workspace: ws,
      graph,
      projectName: 'api',
      targetName: 'build',
      cliOptions: { out: 'dist/api-inherited' },
      skipCache: true,
      silent: true,
    });
    assert.equal(rInherited.ok, true);
    const inheritedCssFile = fs
      .readdirSync(path.join(dir, 'dist', 'api-inherited', 'client'))
      .find((f) => f.startsWith('extra.') && f.endsWith('.css'));
    assert.ok(inheritedCssFile);
    const inheritedCss = fs.readFileSync(path.join(dir, 'dist', 'api-inherited', 'client', inheritedCssFile), 'utf8');
    assert.equal(inheritedCss.includes('M21_STRIP_ME_COMMENT'), false, 'Inherited client build minify:true must minify client CSS');

    // 3. Explicit cliOptions.minify: false overrides client build minify: true
    const rOverrideFalse = await runTarget({
      workspace: ws,
      graph,
      projectName: 'api',
      targetName: 'build',
      cliOptions: { minify: false, out: 'dist/api-unmin' },
      skipCache: true,
      silent: true,
    });
    assert.equal(rOverrideFalse.ok, true);
    const unminCssFile = fs
      .readdirSync(path.join(dir, 'dist', 'api-unmin', 'client'))
      .find((f) => f.startsWith('extra.') && f.endsWith('.css'));
    assert.ok(unminCssFile);
    const unminCss = fs.readFileSync(path.join(dir, 'dist', 'api-unmin', 'client', unminCssFile), 'utf8');
    assert.ok(unminCss.includes('M21_STRIP_ME_COMMENT'), 'Explicit minify:false must override inherited client minify:true');
  });

  it('M-22: computeTaskHash includes vendor/, nulweld.json /packages/* for build-server with clientProject, and external ssrEntry', async () => {
    const dir = makeTempDir('m22-cache-');
    await initProject({ dir, preset: 'empty', name: 'm22ws', scope: 'm22ws', silent: true });
    await generateProject({ generator: 'app', name: 'web', appType: 'frontend', dir, silent: true });
    await generateProject({ generator: 'app', name: 'api', appType: 'backend', dir, silent: true });

    // Create vendor/ asset and unowned local /packages/custom-pkg/ mapped in nulweld.json
    fs.mkdirSync(path.join(dir, 'vendor', 'pkg'), { recursive: true });
    const vendorFile = path.join(dir, 'vendor', 'pkg', 'index.js');
    fs.writeFileSync(vendorFile, 'export const V = 1;\n', 'utf8');

    fs.mkdirSync(path.join(dir, 'packages', 'custom-pkg'), { recursive: true });
    const mappedPkgFile = path.join(dir, 'packages', 'custom-pkg', 'index.js');
    fs.writeFileSync(mappedPkgFile, 'export const P = 1;\n', 'utf8');

    const rootCfgPath = path.join(dir, 'nulweld.json');
    const rootCfg = JSON.parse(fs.readFileSync(rootCfgPath, 'utf8'));
    rootCfg.imports = { ...(rootCfg.imports || {}), '@custom/pkg': '/packages/custom-pkg/index.js' };
    fs.writeFileSync(rootCfgPath, JSON.stringify(rootCfg, null, 2) + '\n', 'utf8');

    // Configure api build-server with clientProject: "web"
    const apiProjPath = path.join(dir, 'apps', 'api', 'project.json');
    const apiProj = JSON.parse(fs.readFileSync(apiProjPath, 'utf8'));
    apiProj.targets.build.options.clientProject = 'web';
    fs.writeFileSync(apiProjPath, JSON.stringify(apiProj, null, 2) + '\n', 'utf8');

    const ws = loadWorkspace(dir);
    const graph = buildProjectGraph(ws);
    const apiTarget = resolveProjectTarget(ws, 'api', 'build').target;

    const h1 = computeTaskHash(ws, graph, { projectName: 'api', targetName: 'build', target: apiTarget });
    fs.writeFileSync(vendorFile, 'export const V = 2;\n', 'utf8');
    const h2 = computeTaskHash(ws, graph, { projectName: 'api', targetName: 'build', target: apiTarget });
    assert.notEqual(h1, h2, 'build-server with clientProject must invalidate hash when vendor/ changes');

    fs.writeFileSync(mappedPkgFile, 'export const P = 2;\n', 'utf8');
    const h3 = computeTaskHash(ws, graph, { projectName: 'api', targetName: 'build', target: apiTarget });
    assert.notEqual(h2, h3, 'build-server with clientProject must invalidate hash when nulweld.json /packages/* target changes');

    // External ssrEntry outside appDir must invalidate nulweld:build hash
    fs.mkdirSync(path.join(dir, 'ssr-shared'), { recursive: true });
    const extSsrFile = path.join(dir, 'ssr-shared', 'entry.ts');
    fs.writeFileSync(extSsrFile, 'export function render() { return { html: "v1" }; }\n', 'utf8');
    const webTarget = resolveProjectTarget(ws, 'web', 'build').target;
    const hs1 = computeTaskHash(ws, graph, {
      projectName: 'web',
      targetName: 'build',
      target: webTarget,
      cliOptions: { ssrEntry: 'ssr-shared/entry.ts' },
    });
    fs.writeFileSync(extSsrFile, 'export function render() { return { html: "v2" }; }\n', 'utf8');
    const hs2 = computeTaskHash(ws, graph, {
      projectName: 'web',
      targetName: 'build',
      target: webTarget,
      cliOptions: { ssrEntry: 'ssr-shared/entry.ts' },
    });
    assert.notEqual(hs1, hs2, 'nulweld:build must invalidate hash when external ssrEntry changes');
  });

  it('M-23: restoreCacheOutputs rolls back all previously swapped outputs in reverse order when a later output swap fails', async () => {
    const dir = makeTempDir('m23-rollback-');
    await initProject({ dir, preset: 'empty', name: 'm23ws', scope: 'm23ws', silent: true });
    const ws = loadWorkspace(dir);

    const outA = path.join(dir, 'dist', 'out-a');
    const outB = path.join(dir, 'dist', 'out-b');
    fs.mkdirSync(outA, { recursive: true });
    fs.mkdirSync(outB, { recursive: true });
    fs.writeFileSync(path.join(outA, 'file.txt'), 'CACHED_A', 'utf8');
    fs.writeFileSync(path.join(outB, 'file.txt'), 'CACHED_B', 'utf8');

    const hash = 'a'.repeat(64);
    writeCacheEntry(ws, hash, {
      outputs: ['dist/out-a', 'dist/out-b'],
      meta: { exitCode: 0, stdout: '', stderr: '' },
    });
    const entry = readCacheEntry(ws, hash);
    assert.ok(entry);

    // Scenario 1: 2nd output fails during backup rename (EBUSY) -> 1st output MUST roll back to ORIGINAL_A
    fs.writeFileSync(path.join(outA, 'file.txt'), 'ORIGINAL_A', 'utf8');
    fs.writeFileSync(path.join(outB, 'file.txt'), 'ORIGINAL_B', 'utf8');

    const realRenameSync = fs.renameSync.bind(fs);
    const backupFailMock = mock.method(fs, 'renameSync', (src, dest) => {
      if (path.resolve(String(src)) === path.resolve(outB) && String(dest).includes('.nulweld-backup-')) {
        const err = new Error('EBUSY simulated');
        err.code = 'EBUSY';
        throw err;
      }
      return realRenameSync(src, dest);
    });
    try {
      const ok = restoreCacheOutputs(ws, entry, ['dist/out-a', 'dist/out-b']);
      assert.equal(ok, false);
    } finally {
      backupFailMock.mock.restore();
    }
    assert.equal(fs.readFileSync(path.join(outA, 'file.txt'), 'utf8'), 'ORIGINAL_A', 'out-a must be rolled back when out-b backup rename fails');
    assert.equal(fs.readFileSync(path.join(outB, 'file.txt'), 'utf8'), 'ORIGINAL_B', 'out-b must remain ORIGINAL_B');
    const leftovers1 = fs.readdirSync(path.join(dir, 'dist')).filter((n) => n.startsWith('.nulweld-'));
    assert.deepEqual(leftovers1, [], 'No temp backup/restore dirs may remain after rollback');

    // Scenario 2: 2nd output fails during stage->dest rename (EPERM) -> BOTH out-b and out-a roll back
    const stageFailMock = mock.method(fs, 'renameSync', (src, dest) => {
      if (String(src).includes('.nulweld-restore-') && path.resolve(String(dest)) === path.resolve(outB)) {
        const err = new Error('EPERM simulated');
        err.code = 'EPERM';
        throw err;
      }
      return realRenameSync(src, dest);
    });
    try {
      const ok = restoreCacheOutputs(ws, entry, ['dist/out-a', 'dist/out-b']);
      assert.equal(ok, false);
    } finally {
      stageFailMock.mock.restore();
    }
    assert.equal(fs.readFileSync(path.join(outA, 'file.txt'), 'utf8'), 'ORIGINAL_A', 'out-a must be rolled back when out-b stage rename fails');
    assert.equal(fs.readFileSync(path.join(outB, 'file.txt'), 'utf8'), 'ORIGINAL_B', 'out-b must be rolled back from its backup');
    const leftovers2 = fs.readdirSync(path.join(dir, 'dist')).filter((n) => n.startsWith('.nulweld-'));
    assert.deepEqual(leftovers2, [], 'No temp backup/restore dirs may remain after stage-fail rollback');

    // Scenario 3: Happy path succeeds and removes all backups
    const okSuccess = restoreCacheOutputs(ws, entry, ['dist/out-a', 'dist/out-b']);
    assert.equal(okSuccess, true);
    assert.equal(fs.readFileSync(path.join(outA, 'file.txt'), 'utf8'), 'CACHED_A');
    assert.equal(fs.readFileSync(path.join(outB, 'file.txt'), 'utf8'), 'CACHED_B');
    const leftovers3 = fs.readdirSync(path.join(dir, 'dist')).filter((n) => n.startsWith('.nulweld-'));
    assert.deepEqual(leftovers3, [], 'All backups must be deleted after full swap succeeds');
  });

  it('Gap #24: resolves extensionless directory barrel imports in loadWorkspace, dev-server.mjs, and builder.mjs (Merkle hash + modulepreload + containment)', async (t) => {
    const outer = makeTempDir('nulweld-dir-barrel-');
    t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
    const wsDir = path.join(outer, 'ws');
    const outsideDir = path.join(outer, 'outside');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'index.ts'), 'export const LEAK = "SECRET";\n', 'utf8');

    const write = (rel, content) => {
      const full = path.join(wsDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };

    write(
      'nulweld.json',
      JSON.stringify({
        name: 'barrel-ws',
        imports: { '@custom-ui/': '/libs/ui/' },
        workspace: { version: 1, scope: 'acme', boundaries: { enforce: true } },
      }),
    );
    write(
      'libs/ui/project.json',
      JSON.stringify({
        name: 'ui',
        projectType: 'library',
        runtime: 'browser',
        importPath: '@acme/ui',
        entry: 'libs/ui/index.ts',
      }),
    );
    write('libs/ui/index.ts', `export * from './components/index.ts';\n`);
    write('libs/ui/components/button.ts', `export const BUTTON_LABEL: string = 'v1';\n`);
    write('libs/ui/components/index.ts', `export { BUTTON_LABEL } from './button.ts';\n`);
    write('libs/ui/extra/badge.ts', `export const BADGE_LABEL: string = 'b1';\n`);
    write('libs/ui/extra/index.ts', `export { BADGE_LABEL } from './badge.ts';\n`);
    // Sibling file precedence check: `dual.ts` must win over `dual/index.ts`
    write('libs/ui/dual.ts', `export const DUAL = 'file';\n`);
    write('libs/ui/dual/index.ts', `export const DUAL = 'dir';\n`);

    // Escaping symlink/junction dir inside `libs/ui/`
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(outsideDir, path.join(wsDir, 'libs', 'ui', 'escaped'), linkType);

    // Node-only lib with subdirectory barrel (must stay blocked for browser)
    write(
      'libs/node-only/project.json',
      JSON.stringify({
        name: 'node-only',
        projectType: 'library',
        runtime: 'node',
        importPath: '@acme/node-only',
        entry: 'libs/node-only/index.ts',
      }),
    );
    write('libs/node-only/index.ts', `export const N = 1;\n`);
    write('libs/node-only/sub/index.ts', `export const SUB_SECRET = 'node';\n`);

    // Frontend app importing both `@acme/ui/components` (lib barrel) and `./widgets` (relative barrel)
    write(
      'apps/web/project.json',
      JSON.stringify({
        name: 'web',
        projectType: 'application',
        runtime: 'browser',
      }),
    );
    write(
      'apps/web/index.html',
      `<!DOCTYPE html><html><head></head><body><script type="module" src="/app.ts"></script></body></html>\n`,
    );
    write('apps/web/widgets/card.ts', `export const WIDGET_NAME: string = 'Card';\n`);
    write('apps/web/widgets/index.ts', `export { WIDGET_NAME } from './card.ts';\n`);
    write(
      'apps/web/app.ts',
      `import { BUTTON_LABEL } from '@acme/ui/components';\nimport { BADGE_LABEL } from '@custom-ui/extra';\nimport { WIDGET_NAME } from './widgets';\nexport const OUT = BUTTON_LABEL + ':' + BADGE_LABEL + ':' + WIDGET_NAME;\n`,
    );

    // 1. loadWorkspace exposes browser lib barrel & excludes node-only lib and sibling-shadowed dir
    const ws = loadWorkspace(wsDir, { rootDir: wsDir });
    assert.equal(ws.browserLibImports['@acme/ui/components'], '/libs/ui/components/index.ts');
    assert.equal(ws.browserLibImports['@acme/ui/dual'], undefined, 'Sibling dual.ts must not be shadowed by dual/index.ts');
    assert.equal(ws.browserLibImports['@acme/node-only/sub'], undefined, 'Node-only lib barrel must stay out of browserLibImports');

    // 2. startDevServer: importmap + directory barrel redirect (preserving browser relative base URL) + containment
    const dev = await startDevServer({
      dir: path.join(wsDir, 'apps', 'web'),
      port: 0,
      workspaceRoot: wsDir,
      managedWatch: true,
      silent: true,
    });
    t.after(() => dev.close());

    const htmlRes = await fetch(`${dev.url}/`);
    const htmlBody = await htmlRes.text();
    assert.ok(htmlBody.includes('"@acme/ui/components": "/libs/ui/components/index.ts"'));

    // Non-trailing-slash script request redirects 302 -> canonical barrel file URL (and follows to 200 JS)
    const manualLibRes = await fetch(`${dev.url}/libs/ui/components`, {
      redirect: 'manual',
      headers: { Accept: '*/*', 'Sec-Fetch-Dest': 'script' },
    });
    assert.equal(manualLibRes.status, 302);
    assert.equal(manualLibRes.headers.get('location'), '/libs/ui/components/index.ts');

    const followLibRes = await fetch(`${dev.url}/libs/ui/components`, {
      headers: { Accept: '*/*', 'Sec-Fetch-Dest': 'script' },
    });
    assert.equal(followLibRes.status, 200);
    assert.match(followLibRes.headers.get('content-type') || '', /text\/javascript/i);
    assert.match(await followLibRes.text(), /export \{ BUTTON_LABEL \} from '\.\/button\.ts'/);

    // Trailing-slash directory barrel serves 200 directly
    const slashLibRes = await fetch(`${dev.url}/libs/ui/components/`, {
      redirect: 'manual',
      headers: { Accept: '*/*', 'Sec-Fetch-Dest': 'script' },
    });
    assert.equal(slashLibRes.status, 200);
    assert.match(await slashLibRes.text(), /BUTTON_LABEL/);

    // Sibling file precedence in dev server (`dual.ts` beats `dual/index.ts` without trailing slash,
    // while explicit trailing slash `/libs/ui/dual/` resolves `dual/index.ts`)
    const dualRes = await fetch(`${dev.url}/libs/ui/dual`, {
      redirect: 'manual',
      headers: { Accept: '*/*', 'Sec-Fetch-Dest': 'script' },
    });
    assert.equal(dualRes.status, 200);
    assert.match(await dualRes.text(), /'file'/);

    const dualSlashRes = await fetch(`${dev.url}/libs/ui/dual/`, {
      redirect: 'manual',
      headers: { Accept: '*/*', 'Sec-Fetch-Dest': 'script' },
    });
    assert.equal(dualSlashRes.status, 200);
    assert.match(await dualSlashRes.text(), /'dir'/);

    // Relative app directory barrel (`./widgets`) redirects to `/widgets/index.ts` for scripts,
    // while HTML page navigation still gets SPA `index.html`!
    const widgetScriptRes = await fetch(`${dev.url}/widgets`, {
      redirect: 'manual',
      headers: { Accept: '*/*', 'Sec-Fetch-Dest': 'script' },
    });
    assert.equal(widgetScriptRes.status, 302);
    assert.equal(widgetScriptRes.headers.get('location'), '/widgets/index.ts');

    const widgetHtmlRes = await fetch(`${dev.url}/widgets`, {
      redirect: 'manual',
      headers: { Accept: 'text/html' },
    });
    assert.equal(widgetHtmlRes.status, 200);
    assert.match(widgetHtmlRes.headers.get('content-type') || '', /text\/html/i);

    // Containment: escaping symlink dir & node-only lib barrel MUST return 403 (never 302/200)
    const escRes = await fetch(`${dev.url}/libs/ui/escaped`, {
      redirect: 'manual',
      headers: { Accept: '*/*', 'Sec-Fetch-Dest': 'script' },
    });
    assert.equal(escRes.status, 403);
    const nodeRes = await fetch(`${dev.url}/libs/node-only/sub`, {
      redirect: 'manual',
      headers: { Accept: '*/*', 'Sec-Fetch-Dest': 'script' },
    });
    assert.equal(nodeRes.status, 403);

    // 3. buildProject: traces barrel deps, rewrites relative barrel imports, emits prodImports,
    //    emits modulepreload for barrel + transitive leaf, and propagates Merkle hash changes!
    const out1 = path.join(wsDir, 'dist', 'build1');
    const b1 = await buildProject({
      dir: path.join(wsDir, 'apps', 'web'),
      out: out1,
      workspaceRoot: wsDir,
      silent: true,
    });

    const hashedCompBarrel1 = b1.prodImports['@acme/ui/components'];
    const hashedCustomBarrel1 = b1.prodImports['@custom-ui/extra'];
    const hashedApp1 = b1.manifest['/app.js'];
    const hashedButton1 = b1.manifest['/libs/ui/components/button.js'];
    const hashedBadge1 = b1.manifest['/libs/ui/extra/badge.js'];
    const hashedWidgetBarrel1 = b1.manifest['/widgets/index.js'];
    assert.match(hashedCompBarrel1 || '', /^\/libs\/ui\/components\/index\.[0-9a-f]{8}\.js$/);
    assert.match(hashedCustomBarrel1 || '', /^\/libs\/ui\/extra\/index\.[0-9a-f]{8}\.js$/);
    assert.ok(hashedApp1 && hashedButton1 && hashedBadge1 && hashedWidgetBarrel1);

    const builtApp1 = fs.readFileSync(path.join(out1, hashedApp1.replace(/^\/+/, '')), 'utf8');
    assert.ok(
      builtApp1.includes(path.posix.relative('/', hashedWidgetBarrel1)),
      `Expected relative './widgets' to rewrite to hashed barrel, got:\n${builtApp1}`,
    );

    const builtHtml1 = fs.readFileSync(path.join(out1, 'index.html'), 'utf8');
    assert.ok(builtHtml1.includes(`<link rel="modulepreload" href="${hashedCompBarrel1}">`), 'Expected modulepreload for @acme/ui/components barrel');
    assert.ok(builtHtml1.includes(`<link rel="modulepreload" href="${hashedCustomBarrel1}">`), 'Expected modulepreload for trailing-slash-resolved @custom-ui/extra barrel');
    assert.ok(builtHtml1.includes(`<link rel="modulepreload" href="${hashedButton1}">`), 'Expected modulepreload for transitive button.js leaf');
    assert.ok(builtHtml1.includes(`<link rel="modulepreload" href="${hashedBadge1}">`), 'Expected modulepreload for transitive badge.js leaf');
    assert.ok(builtHtml1.includes(`<link rel="modulepreload" href="${hashedWidgetBarrel1}">`), 'Expected modulepreload for ./widgets barrel');

    // Merkle hash propagation: mutating `libs/ui/components/button.ts` MUST change hash of BOTH barrel AND app.js!
    write('libs/ui/components/button.ts', `export const BUTTON_LABEL: string = 'v2-changed';\n`);
    const out2 = path.join(wsDir, 'dist', 'build2');
    const b2 = await buildProject({
      dir: path.join(wsDir, 'apps', 'web'),
      out: out2,
      workspaceRoot: wsDir,
      silent: true,
    });
    assert.notEqual(b2.prodImports['@acme/ui/components'], hashedCompBarrel1, 'Barrel Merkle hash must change');
    assert.notEqual(b2.manifest['/app.js'], hashedApp1, 'Importer app.js Merkle hash must propagate through directory barrel');
  });
});
