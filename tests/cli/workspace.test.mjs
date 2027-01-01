import { describe, it, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  auditProject,
  buildProject,
  buildProjectGraph,
  buildTaskGraph,
  checkWorkspaceBoundaries,
  compileServerProject,
  computeAffectedProjects,
  computeTaskHash,
  createWorkspaceWatcher,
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
import { resolveOptionalDecoratorCompilerPath } from '../../packages/cli/lib/utils.mjs';
import { packPackages } from '../../scripts/pack-packages.mjs';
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

  it('M-20: generated backend app templates use the fail-closed isProductionEnv() check, never a raw or narrow NODE_ENV test', async () => {
    const dir = makeTempDir('m20-gen-');
    await initProject({ dir, preset: 'empty', name: 'm20ws', scope: 'm20ws', silent: true });
    await generateProject({ generator: 'app', name: 'api', appType: 'backend', dir, silent: true });

    const appModSrc = fs.readFileSync(path.join(dir, 'apps', 'api', 'app.module.ts'), 'utf8');
    const mainSrc = fs.readFileSync(path.join(dir, 'apps', 'api', 'main.ts'), 'utf8');
    assert.equal(/process\.env\.NODE_ENV\s*[!=]==\s*['"]production['"]/.test(appModSrc), false, 'app.module.ts must not use raw NODE_ENV === production');
    assert.equal(/process\.env\.NODE_ENV\s*[!=]==\s*['"]production['"]/.test(mainSrc), false, 'main.ts must not use raw NODE_ENV ===/!== production');
    // Unset, `staging` and mistyped NODE_ENV must count as production (DevTools off, no synchronize).
    for (const [label, src] of [['app.module.ts', appModSrc], ['main.ts', mainSrc]]) {
      assert.ok(src.includes('const isProd = isProductionEnv();'), `${label} must use isProductionEnv()`);
      assert.match(src, /import \{[^}]*\bisProductionEnv\b[^}]*\} from '@nulweld\/server';/, `${label} must import isProductionEnv`);
      assert.equal(src.includes("['production', 'prod']"), false, `${label} must not use the narrow production/prod check`);
    }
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

  it('H-6, H-7, M-8, M-9, L-4: builder handles root barrels (./, ../, /), preserves non-module HTML/CSS attrs, rewrites trailing-slash bare barrels & exact dir maps, supports dotted names, null-proto/longest-prefix baseImports, and <script src="/entry"> modulepreload', async (t) => {
    const outer = makeTempDir('nulweld-build-fixes-');
    t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
    const wsDir = path.join(outer, 'ws');
    const write = (rel, content) => {
      const full = path.join(wsDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };

    write(
      'nulweld.json',
      JSON.stringify({
        name: 'bf-ws',
        imports: {
          '@custom-ui/': '/libs/ui/',
          '@custom-ui/special/': '/libs/special/',
          '@widgets-exact': '/libs/ui/components',
        },
        workspace: { version: 1, scope: 'acme', boundaries: { enforce: true } },
      }),
    );
    write(
      'libs/ui/project.json',
      JSON.stringify({ name: 'ui', projectType: 'library', runtime: 'browser', importPath: '@acme/ui', entry: 'libs/ui/index.ts' }),
    );
    write('libs/ui/index.ts', `export const UI_ROOT = 'ui';\n`);
    write('libs/ui/components/index.ts', `export const COMP = 'comp';\n`);
    write('libs/ui/dual.ts', `export const DUAL = 'file';\n`);
    write('libs/ui/dual/index.ts', `export const DUAL = 'dir';\n`);
    write('libs/ui/v1.0/index.ts', `export const LIB_V1 = '1.0';\n`);

    write(
      'libs/special/project.json',
      JSON.stringify({ name: 'special', projectType: 'library', runtime: 'browser', importPath: '@acme/special', entry: 'libs/special/index.ts' }),
    );
    write('libs/special/index.ts', `export const SPECIAL = 'sp';\n`);
    write('libs/special/item.ts', `export const SPECIAL_ITEM = 'special-wins';\n`);

    write(
      'apps/web/project.json',
      JSON.stringify({ name: 'web', projectType: 'application', runtime: 'browser' }),
    );
    // Root barrel `index.ts` (H-6) + `about.ts` + `widgets/index.ts` + `entry/index.ts` (L-4) + dotted modules (M-9)
    write('apps/web/index.ts', `export const ROOT_VAL = 'root';\n`);
    write('apps/web/about.ts', `export const ABOUT = 'about';\n`);
    write('apps/web/widgets/index.ts', `export const WIDGET = 'widget';\n`);
    write('apps/web/orders.service.ts', `export const ORDERS_SVC = 'orders';\n`);
    write('apps/web/v1.0/index.ts', `export const APP_V1 = 'app-v1';\n`);
    write('apps/web/entry/dep.ts', `export const ENTRY_DEP = 'dep';\n`);
    write('apps/web/entry/index.ts', `import { ENTRY_DEP } from './dep.ts';\nexport const ENTRY = ENTRY_DEP;\n`);
    write('apps/web/sub/page.ts', `import { ROOT_VAL } from '../';\nexport const PAGE = ROOT_VAL;\n`);
    write(
      'apps/web/app.ts',
      [
        `import { ROOT_VAL as R1 } from './';`,
        `import { ROOT_VAL as R2 } from '/';`,
        `import { PAGE } from './sub/page.ts';`,
        `import { DUAL } from '@acme/ui/dual/';`,
        `import { COMP as C1 } from '@acme/ui/components/';`,
        `import { COMP as C2 } from '@widgets-exact';`,
        `import { ORDERS_SVC } from './orders.service';`,
        `import { APP_V1 } from './v1.0';`,
        `import { LIB_V1 } from '@custom-ui/v1.0';`,
        `import { SPECIAL_ITEM } from '@custom-ui/special/item';`,
        `import { WIDGET } from './widgets';`,
        `export const ALL = [R1, R2, PAGE, DUAL, C1, C2, ORDERS_SVC, APP_V1, LIB_V1, SPECIAL_ITEM, WIDGET];`,
      ].join('\n') + '\n',
    );
    write('apps/web/styles.css', `.hero { background-image: url("/widgets"); }\n`);
    write(
      'apps/web/index.html',
      [
        '<!DOCTYPE html>',
        '<html><head>',
        '  <link rel="canonical" href="/widgets">',
        '  <link rel="canonical" href="/">',
        '  <link rel="canonical" href="/about">',
        '  <link rel="stylesheet" href="/styles.css">',
        '</head><body>',
        '  <img src="/widgets" alt="w">',
        '  <source src="/widgets">',
        '  <script type="module" src="/app.ts"></script>',
        '  <script type="module" src="/entry"></script>',
        '</body></html>',
      ].join('\n') + '\n',
    );

    const outDir = path.join(wsDir, 'dist', 'web');

    // L-4: with a null-prototype import map, `toString` is NOT resolved through Object.prototype.toString.
    // It is therefore an unmapped bare import, which now fails the build instead of shipping verbatim.
    const appTsPath = path.join(wsDir, 'apps', 'web', 'app.ts');
    const appTsSource = fs.readFileSync(appTsPath, 'utf8');
    fs.writeFileSync(appTsPath, `import 'toString';\n${appTsSource}`);
    await assert.rejects(
      buildProject({ dir: path.join(wsDir, 'apps', 'web'), out: outDir, workspaceRoot: wsDir, silent: true }),
      /"toString" \(no import map entry\)/,
    );
    fs.writeFileSync(appTsPath, appTsSource);

    const res = await buildProject({
      dir: path.join(wsDir, 'apps', 'web'),
      out: outDir,
      workspaceRoot: wsDir,
      silent: true,
    });

    // H-6: No protocol-relative `//index.*` asset keys or rewrites, no duplicate root index
    for (const [k, v] of Object.entries(res.manifest)) {
      assert.equal(k.startsWith('//'), false, `Manifest key must never be protocol-relative: ${k}`);
      assert.equal(v.startsWith('//'), false, `Manifest value must never be protocol-relative: ${v}`);
    }
    const hashedRootIdx = res.manifest['/index.js'];
    assert.match(hashedRootIdx || '', /^\/index\.[0-9a-f]{8}\.js$/);
    const builtApp = fs.readFileSync(path.join(outDir, res.manifest['/app.js'].replace(/^\/+/, '')), 'utf8');
    const builtSub = fs.readFileSync(path.join(outDir, res.manifest['/sub/page.js'].replace(/^\/+/, '')), 'utf8');
    assert.equal(builtApp.includes('//index.'), false, 'app.js must never emit protocol-relative //index.<hash>.js');
    assert.ok(builtApp.includes(`'./${hashedRootIdx.slice(1)}'`), `Expected './' to rewrite to ./index.<hash>.js, got:\n${builtApp}`);
    assert.ok(builtApp.includes(`'${hashedRootIdx}'`), `Expected '/' to rewrite to /index.<hash>.js, got:\n${builtApp}`);
    assert.ok(builtSub.includes(`'../${hashedRootIdx.slice(1)}'`), `Expected '../' to rewrite to ../index.<hash>.js, got:\n${builtSub}`);

    // H-7: Non-module HTML <link>/<img>/<source> and CSS url() stay untouched
    const builtHtml = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
    assert.ok(builtHtml.includes('<link rel="canonical" href="/widgets">'), 'canonical /widgets must not be corrupted');
    assert.ok(builtHtml.includes('<link rel="canonical" href="/">'), 'canonical / must not be corrupted');
    assert.ok(builtHtml.includes('<link rel="canonical" href="/about">'), 'canonical /about must not be corrupted');
    assert.ok(builtHtml.includes('<img src="/widgets" alt="w">'), '<img src="/widgets"> must not be corrupted');
    assert.ok(builtHtml.includes('<source src="/widgets">'), '<source src="/widgets"> must not be corrupted');
    const builtCss = fs.readFileSync(path.join(outDir, res.manifest['/styles.css'].replace(/^\/+/, '')), 'utf8');
    assert.ok(builtCss.includes('url("/widgets")'), `CSS url("/widgets") must not be corrupted, got:\n${builtCss}`);

    // M-8: Trailing-slash bare barrels rewrite directly to hashed root-relative URLs; exact dir mapping hashed
    const hashedDualBarrel = res.manifest['/libs/ui/dual/index.js'];
    const hashedCompBarrel = res.manifest['/libs/ui/components/index.js'];
    assert.match(hashedDualBarrel || '', /^\/libs\/ui\/dual\/index\.[0-9a-f]{8}\.js$/);
    assert.match(hashedCompBarrel || '', /^\/libs\/ui\/components\/index\.[0-9a-f]{8}\.js$/);
    assert.ok(builtApp.includes(`'${hashedDualBarrel}'`), `Expected @acme/ui/dual/ rewrite, got:\n${builtApp}`);
    assert.ok(builtApp.includes(`'${hashedCompBarrel}'`), `Expected @acme/ui/components/ rewrite, got:\n${builtApp}`);
    assert.equal(res.prodImports['@widgets-exact'], hashedCompBarrel, '@widgets-exact exact dir mapping must resolve to hashed barrel');

    // M-9: Dotted module & barrel names
    const hashedOrders = res.manifest['/orders.service.js'];
    const hashedAppV1 = res.manifest['/v1.0/index.js'];
    const hashedLibV1 = res.manifest['/libs/ui/v1.0/index.js'];
    assert.match(hashedOrders || '', /^\/orders\.service\.[0-9a-f]{8}\.js$/);
    assert.match(hashedAppV1 || '', /^\/v1\.0\/index\.[0-9a-f]{8}\.js$/);
    assert.match(hashedLibV1 || '', /^\/libs\/ui\/v1\.0\/index\.[0-9a-f]{8}\.js$/);
    assert.equal(res.prodImports['@custom-ui/v1.0'], hashedLibV1);

    // L-4: Longest-prefix-first matching (`@custom-ui/special/item` -> `/libs/special/item.<hash>.js`) & `<script type="module" src="/entry">` modulepreload
    const hashedSpecialItem = res.manifest['/libs/special/item.js'];
    assert.match(hashedSpecialItem || '', /^\/libs\/special\/item\.[0-9a-f]{8}\.js$/);
    assert.equal(res.prodImports['@custom-ui/special/item'], hashedSpecialItem);
    const hashedEntryBarrel = res.manifest['/entry/index.js'];
    const hashedEntryDep = res.manifest['/entry/dep.js'];
    assert.match(hashedEntryBarrel || '', /^\/entry\/index\.[0-9a-f]{8}\.js$/);
    assert.match(hashedEntryDep || '', /^\/entry\/dep\.[0-9a-f]{8}\.js$/);
    assert.ok(builtHtml.includes(`<script type="module" src="${hashedEntryBarrel}"></script>`));
    assert.ok(builtHtml.includes(`<link rel="modulepreload" href="${hashedEntryBarrel}">`));
    assert.ok(builtHtml.includes(`<link rel="modulepreload" href="${hashedEntryDep}">`));
  });

  it('M-9, M-10, M-13, L-5: dev-server handles dotted modules, dual index.html/index.ts dirs, live barrel rename/shadowing, canonicalized dev module barrel specifiers, and blocks intra-root symlink 302 leaks', async (t) => {
    const outer = makeTempDir('nulweld-dev-fixes-');
    t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
    const wsDir = path.join(outer, 'ws');
    const write = (rel, content) => {
      const full = path.join(wsDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };

    write(
      'nulweld.json',
      JSON.stringify({
        name: 'dev-fix-ws',
        imports: { '@custom-ui/': '/libs/ui/' },
        workspace: { version: 1, scope: 'acme', boundaries: { enforce: true } },
      }),
    );
    write(
      'libs/ui/project.json',
      JSON.stringify({ name: 'ui', projectType: 'library', runtime: 'browser', importPath: '@acme/ui', entry: 'libs/ui/index.ts' }),
    );
    write('libs/ui/index.ts', `export const UI = 1;\n`);
    write('libs/ui/components/index.ts', `export const C = 'ts-barrel';\n`);
    write('libs/ui/extra/index.ts', `export const E = 'extra';\n`);
    write('libs/ui/v1.0/index.ts', `export const V1 = 'v1';\n`);

    write(
      'libs/node-only/project.json',
      JSON.stringify({ name: 'node-only', projectType: 'library', runtime: 'node', importPath: '@acme/node-only', entry: 'libs/node-only/index.ts' }),
    );
    write('libs/node-only/index.ts', `export const SECRET = 'node';\n`);
    write('libs/node-only/sub/index.ts', `export const SUB = 'secret';\n`);

    write(
      'apps/web/project.json',
      JSON.stringify({ name: 'web', projectType: 'application', runtime: 'browser' }),
    );
    write('apps/web/index.html', `<!DOCTYPE html><html><head></head><body><script type="module" src="/app.ts"></script></body></html>\n`);
    write('apps/web/orders.service.ts', `export const ORD = 'orders';\n`);
    write('apps/web/v1.0/index.ts', `export const APP_V1 = 'app-v1';\n`);
    write('apps/web/widgets/index.ts', `export const W = 'widget';\n`);
    // M-10: directory containing BOTH index.html AND index.ts
    write('apps/web/sub/index.html', `<!DOCTYPE html><html><body>SUB_PAGE</body></html>\n`);
    write('apps/web/sub/index.ts', `export const SUB_MOD = 'module-ok';\n`);
    write(
      'apps/web/app.ts',
      `import { W } from './widgets';\nimport { E } from '@custom-ui/extra';\nimport { C } from '@acme/ui/components';\nexport const OUT = [W, E, C];\n`,
    );
    write('apps/web/plain.js', `import { W } from './widgets';\nexport const P = W;\n`);

    const dev = await startDevServer({
      dir: path.join(wsDir, 'apps', 'web'),
      port: 0,
      workspaceRoot: wsDir,
      managedWatch: true,
      silent: true,
    });
    t.after(() => dev.close());

    const watcher = createWorkspaceWatcher({
      workspaceRoot: wsDir,
      frontends: [dev],
      silent: true,
    });
    t.after(() => watcher.close());

    // M-9: Dotted modules & barrels work in dev, while unknown dotted paths return 404 (not SPA HTML)
    const ordRes = await fetch(`${dev.url}/orders.service`, { headers: { Accept: '*/*', 'Sec-Fetch-Dest': 'script' } });
    assert.equal(ordRes.status, 200);
    assert.match(await ordRes.text(), /ORD = 'orders'/);

    const v1Res = await fetch(`${dev.url}/v1.0`, { redirect: 'manual', headers: { Accept: '*/*', 'Sec-Fetch-Dest': 'script' } });
    assert.equal(v1Res.status, 302);
    assert.equal(v1Res.headers.get('location'), '/v1.0/index.ts');

    const libV1Res = await fetch(`${dev.url}/libs/ui/v1.0`, { redirect: 'manual', headers: { Accept: '*/*', 'Sec-Fetch-Dest': 'script' } });
    assert.equal(libV1Res.status, 302);
    assert.equal(libV1Res.headers.get('location'), '/libs/ui/v1.0/index.ts');

    const missingDotted = await fetch(`${dev.url}/missing.foo`, { headers: { Accept: 'text/html' } });
    assert.equal(missingDotted.status, 404, 'Unknown dotted path must return 404, not SPA HTML');

    // M-10: Directory with BOTH index.html & index.ts serves JS barrel for script requests, HTML for browser navigations
    const subScript = await fetch(`${dev.url}/sub`, { redirect: 'manual', headers: { Accept: '*/*', 'Sec-Fetch-Dest': 'script' } });
    assert.equal(subScript.status, 302);
    assert.equal(subScript.headers.get('location'), '/sub/index.ts');

    const subSlashScript = await fetch(`${dev.url}/sub/`, { redirect: 'manual', headers: { Accept: '*/*', 'Sec-Fetch-Dest': 'script' } });
    assert.equal(subSlashScript.status, 200);
    assert.match(subSlashScript.headers.get('content-type') || '', /text\/javascript/i);
    assert.match(await subSlashScript.text(), /SUB_MOD = 'module-ok'/);

    const subHtml = await fetch(`${dev.url}/sub`, { redirect: 'manual', headers: { Accept: 'text/html' } });
    assert.equal(subHtml.status, 200);
    assert.match(subHtml.headers.get('content-type') || '', /text\/html/i);
    assert.match(await subHtml.text(), /SUB_PAGE/);

    // M-13 part 2: Dev JS/TS responses canonicalize barrel specifiers to avoid browser 302 duplicate singletons,
    // while direct GET /widgets still returns 302!
    const appCode = await (await fetch(`${dev.url}/app.ts`)).text();
    assert.ok(appCode.includes("'./widgets/index.ts'"), `Expected ./widgets canonicalized to ./widgets/index.ts, got:\n${appCode}`);
    assert.ok(appCode.includes("'/libs/ui/extra/index.ts'"), `Expected @custom-ui/extra canonicalized to /libs/ui/extra/index.ts, got:\n${appCode}`);
    const plainJsCode = await (await fetch(`${dev.url}/plain.js`)).text();
    assert.ok(plainJsCode.includes("'./widgets/index.ts'"), `Expected .js relative barrel canonicalized, got:\n${plainJsCode}`);

    const directWidget = await fetch(`${dev.url}/widgets`, { redirect: 'manual', headers: { Accept: '*/*', 'Sec-Fetch-Dest': 'script' } });
    assert.equal(directWidget.status, 302);
    assert.equal(directWidget.headers.get('location'), '/widgets/index.ts');

    // M-13 part 1: Live barrel rename (`index.ts` -> `index.tsx`) and sibling shadowing (`components.ts`) update <script type="importmap"> immediately
    const html1 = await (await fetch(`${dev.url}/`)).text();
    assert.ok(html1.includes('"@acme/ui/components": "/libs/ui/components/index.ts"'));

    const oldIdx = path.join(wsDir, 'libs', 'ui', 'components', 'index.ts');
    const newIdx = path.join(wsDir, 'libs', 'ui', 'components', 'index.tsx');
    fs.renameSync(oldIdx, newIdx);
    await watcher.handleFiles([oldIdx, newIdx]);
    const html2 = await (await fetch(`${dev.url}/`)).text();
    assert.ok(html2.includes('"@acme/ui/components": "/libs/ui/components/index.tsx"'), `Expected renamed barrel in importmap, got:\n${html2}`);

    const shadowFile = path.join(wsDir, 'libs', 'ui', 'components.ts');
    write('libs/ui/components.ts', `export const C = 'shadow-file';\n`);
    await watcher.handleFiles([shadowFile]);
    const html3 = await (await fetch(`${dev.url}/`)).text();
    assert.equal(html3.includes('"@acme/ui/components":'), false, `Shadowed barrel must be removed from live importmap, got:\n${html3}`);

    // M-13 cache invalidation: creating sibling `widgets.ts` invalidates cached barrel rewrite in `app.ts`
    write('apps/web/widgets.ts', `export const W = 'widget-sibling';\n`);
    const appCodeAfterShadow = await (await fetch(`${dev.url}/app.ts`)).text();
    assert.ok(
      appCodeAfterShadow.includes("from './widgets'"),
      `Creating sibling widgets.ts must invalidate cached barrel rewrite in app.ts, got:\n${appCodeAfterShadow}`,
    );

    // L-5: Intra-root symlink to libs/node-only returns 403 (never 302 existence leak!)
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(path.join(wsDir, 'libs', 'node-only', 'sub'), path.join(wsDir, 'sneaky-node'), linkType);
    const rootDev = await startDevServer({
      dir: wsDir,
      port: 0,
      workspaceRoot: wsDir,
      managedWatch: true,
      silent: true,
    });
    t.after(() => rootDev.close());
    const leakRes = await fetch(`${rootDev.url}/sneaky-node`, {
      redirect: 'manual',
      headers: { Accept: '*/*', 'Sec-Fetch-Dest': 'script' },
    });
    assert.equal(leakRes.status, 403, 'Intra-root symlink pointing into libs/node-only must return 403, never 302');
  });

  it('M-11, M-14, L-6: resolver parity (trailing-slash dual/, subpath-only libs, .tsx-before-.ts), compileServerProject needsDecoratorTransform (accessor & param props), query/hash stripping, and barrel test-helper cache tracking', async (t) => {
    const outer = makeTempDir('nulweld-parity-m11-');
    t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
    const wsDir = path.join(outer, 'ws');
    const write = (rel, content) => {
      const full = path.join(wsDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };

    write(
      'nulweld.json',
      JSON.stringify({ name: 'parity-ws', workspace: { version: 1, scope: 'acme', boundaries: { enforce: true } } }),
    );
    // 1. Subpath-only workspace lib (NO root index.ts!)
    write(
      'libs/subonly/project.json',
      JSON.stringify({ name: 'subonly', projectType: 'library', runtime: 'browser', importPath: '@acme/subonly' }),
    );
    write('libs/subonly/components/index.tsx', `export const SUB_COMP = 'tsx';\n`);
    write('libs/subonly/components/index.ts', `export const SUB_COMP = 'ts';\n`);
    write('libs/subonly/dual.ts', `export const DUAL = 'file';\n`);
    write('libs/subonly/dual/index.tsx', `export const DUAL = 'dir-tsx';\n`);
    write('libs/subonly/dual/index.ts', `export const DUAL = 'dir-ts';\n`);

    // 2. Lib with BOTH index.tsx and index.ts to verify canonical `.tsx`-before-`.ts` default entry order
    write(
      'libs/tsxfirst/project.json',
      JSON.stringify({ name: 'tsxfirst', projectType: 'library', runtime: 'isomorphic', importPath: '@acme/tsxfirst' }),
    );
    write('libs/tsxfirst/index.tsx', `export const FIRST = 'tsx';\n`);
    write('libs/tsxfirst/index.ts', `export const FIRST = 'ts';\n`);

    const ws = loadWorkspace(wsDir, { rootDir: wsDir });
    // M-11: subpath-only lib registered with prefix & barrel, without bogus root entry
    assert.equal(ws.browserLibImports['@acme/subonly'], undefined);
    assert.equal(ws.browserLibImports['@acme/subonly/'], '/libs/subonly/');
    assert.equal(ws.browserLibImports['@acme/subonly/components'], '/libs/subonly/components/index.tsx');
    // M-11: `.tsx` before `.ts` in resolveDefaultEntry
    assert.ok(ws.projects.tsxfirst.entryAbs.endsWith('index.tsx'), `Expected index.tsx before index.ts, got ${ws.projects.tsxfirst.entryAbs}`);
    // M-11 + L-6: trailing-slash `dual/` resolves strictly to `dual/index.tsx`, query/hash stripped
    const dualFileHit = resolveWorkspaceLibSpecifier(ws, '@acme/subonly/dual?v=1#top');
    assert.ok(dualFileHit && dualFileHit.diskPath.endsWith('dual.ts'));
    const dualDirHit = resolveWorkspaceLibSpecifier(ws, '@acme/subonly/dual/?v=2#frag');
    assert.ok(dualDirHit && dualDirHit.diskPath.endsWith(path.join('dual', 'index.tsx')));
    const rootQueryHit = resolveWorkspaceLibSpecifier(ws, '@acme/tsxfirst?cache=1');
    assert.ok(rootQueryHit && rootQueryHit.diskPath.endsWith('index.tsx'));

    // M-11 + M-14: compileServerProject trailing-slash `./dual/`, `.tsx` before `.ts`, and undecorated `accessor` + parameter properties
    write('apps/api/project.json', JSON.stringify({ name: 'api', projectType: 'application', runtime: 'node' }));
    write('apps/api/dual.ts', `export const DUAL = 'file';\n`);
    write('apps/api/dual/index.ts', `export const DUAL = 'dir';\n`);
    write(
      'apps/api/undecorated.ts',
      `export class Counter {\n  accessor value = 10;\n  constructor(public readonly label: string) {}\n}\n`,
    );
    write(
      'apps/api/main.ts',
      `import { DUAL as D_DIR } from './dual/';\nimport { DUAL as D_FILE } from './dual';\nimport { Counter } from './undecorated.ts';\nconst c = new Counter('ok');\nc.value += 5;\nconsole.log(JSON.stringify({ dir: D_DIR, file: D_FILE, label: c.label, value: c.value }));\n`,
    );
    const serverOut = path.join(wsDir, 'dist', 'api');
    const compiled = await compileServerProject({
      entry: path.join(wsDir, 'apps', 'api', 'main.ts'),
      outDir: serverOut,
      workspaceRoot: wsDir,
      silent: true,
    });
    const runRes = spawnSync(process.execPath, [compiled.entry], { encoding: 'utf8' });
    assert.equal(runRes.status, 0, `Compiled server failed: ${runRes.stderr}`);
    const parsedOut = JSON.parse(runRes.stdout.trim());
    assert.deepEqual(parsedOut, { dir: 'dir', file: 'file', label: 'ok', value: 15 });

    // L-6: collectLocalTestHelperFiles tracks directory barrel test helpers (`./helpers` -> `helpers/index.ts`)
    write(
      'apps/api/project.json',
      JSON.stringify({
        name: 'api',
        projectType: 'application',
        runtime: 'node',
        targets: {
          test: {
            executor: 'nulweld:test',
            options: { files: ['tests/api.test.mjs'] },
          },
        },
      }),
    );
    write('tests/helpers/leaf.mjs', `export const HELPER_VAL = 1;\n`);
    write('tests/helpers/index.mjs', `export { HELPER_VAL } from './leaf.mjs';\n`);
    write('tests/api.test.mjs', `import { HELPER_VAL } from './helpers';\nexport const T = HELPER_VAL;\n`);

    const ws2 = loadWorkspace(wsDir, { rootDir: wsDir });
    const g2 = buildProjectGraph(ws2);
    const testTarget = resolveProjectTarget(ws2, 'api', 'test').target;
    const th1 = computeTaskHash(ws2, g2, { projectName: 'api', targetName: 'test', target: testTarget });
    write('tests/helpers/leaf.mjs', `export const HELPER_VAL = 2;\n`);
    const th2 = computeTaskHash(ws2, g2, { projectName: 'api', targetName: 'test', target: testTarget });
    assert.notEqual(th1, th2, 'computeTaskHash for test target must invalidate when barrel test helper changes');
  });

  it('Gap #27: concurrent run-many -t build (backend + decorated TSX frontend) in a cold Node process never races import() vs createRequire() on decorator-compiler.mjs', async (t) => {
    const outer = makeTempDir('nulweld-gap27-parallel-build-');
    t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
    const wsDir = path.join(outer, 'ws');
    const write = (rel, content) => {
      const full = path.join(wsDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };

    write(
      'nulweld.json',
      JSON.stringify({
        name: 'gap27-ws',
        imports: {
          '@nulweld/web': '/packages/core/index.js',
        },
        workspace: { version: 1, scope: 'gap27', boundaries: { enforce: true } },
      }),
    );

    // Backend app using `@Controller` / `@Get` decorators (`compileServerProject`)
    write(
      'apps/backend/project.json',
      JSON.stringify({
        name: 'backend',
        projectType: 'application',
        runtime: 'node',
        targets: {
          build: {
            executor: 'nulweld:build-server',
            options: {
              entry: 'apps/backend/main.ts',
              out: 'dist/apps/backend',
            },
          },
        },
      }),
    );
    write(
      'apps/backend/main.ts',
      `import { Controller, Get } from '@nulweld/server';\n@Controller('/health')\nexport class HealthController {\n  @Get('/')\n  ping() { return { ok: true }; }\n}\n`,
    );

    // Frontend app using `@Component` / `@Signal` decorators in `.tsx` (`buildProject` -> `compileTsx`)
    write(
      'apps/website/project.json',
      JSON.stringify({
        name: 'website',
        projectType: 'application',
        runtime: 'browser',
        targets: {
          build: {
            executor: 'nulweld:build',
            options: {
              out: 'dist/apps/website',
            },
          },
        },
      }),
    );
    write(
      'apps/website/index.html',
      `<!DOCTYPE html><html><head></head><body><script type="module" src="/app.tsx"></script></body></html>\n`,
    );
    write(
      'apps/website/app.tsx',
      `import { Component, Signal } from '@nulweld/web';\n@Component()\nexport class AppView extends Component {\n  @Signal() count = 1;\n  render() { return <div>{this.count}</div>; }\n}\n`,
    );

    const cliBin = path.resolve(process.cwd(), 'packages/cli/nulweld.mjs');

    // Run 3 independent cold-start Node processes executing `run-many -t build --parallel 2 --skip-cache`
    // so `decorator-compiler.mjs` is freshly loaded while backend:build & website:build race concurrently.
    for (let attempt = 1; attempt <= 3; attempt++) {
      const res = spawnSync(
        process.execPath,
        [cliBin, 'run-many', '-t', 'build', '--parallel', '2', '--skip-cache'],
        { cwd: wsDir, encoding: 'utf8' },
      );
      assert.equal(
        res.status,
        0,
        `Attempt ${attempt} failed (exit=${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
      );
      assert.equal(
        (res.stderr || '').includes('Cannot require() ES Module'),
        false,
        `Must never emit ERR_REQUIRE_ASYNC_MODULE race error:\n${res.stderr}`,
      );
    }

    // Verify both build outputs compiled decorators cleanly (zero raw @Component/@Controller remaining)
    const builtServer = fs.readFileSync(path.join(wsDir, 'dist', 'apps', 'backend', 'main.js'), 'utf8');
    assert.equal(builtServer.includes('@Controller'), false, 'Backend build must lower @Controller');
    const webFiles = fs.readdirSync(path.join(wsDir, 'dist', 'apps', 'website'));
    const appJs = webFiles.find((f) => /^app\.[0-9a-f]{8}\.js$/.test(f));
    assert.ok(appJs, `Expected hashed app.*.js in dist/apps/website, got: ${webFiles.join(', ')}`);
    const builtWeb = fs.readFileSync(path.join(wsDir, 'dist', 'apps', 'website', appJs), 'utf8');
    assert.equal(builtWeb.includes('@Component'), false, 'Frontend build must lower @Component');
    assert.equal(builtWeb.includes('@Signal'), false, 'Frontend build must lower @Signal');
  });

  it('M-4: preloadDecoratorCompiler isolates per-canonical-href cache & in-flight promises across all 4 concurrent/distinct-path scenarios in cold Node 24 subprocesses', (t) => {
    const tmpDir = makeTempDir('nulweld-m4-preload-');
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const tsxCompilerUrl = pathToFileURL(path.join(REPO_ROOT, 'packages', 'cli', 'tsx-compiler.mjs')).href;
    const realCompilerPath = path.join(REPO_ROOT, 'packages', 'server', 'decorator-compiler.mjs');
    const missingCompilerPath = path.join(tmpDir, 'does-not-exist', 'decorator-compiler.mjs');
    const dirCompilerPath = path.join(tmpDir, 'compiler-is-a-dir');
    fs.mkdirSync(dirCompilerPath, { recursive: true });

    // Synthetic distinct compilers A & B for scenario (d)
    const compilerAPath = path.join(tmpDir, 'compiler-a.mjs');
    const compilerBPath = path.join(tmpDir, 'compiler-b.mjs');
    const stubBody = (tag) =>
      `export const TAG = ${JSON.stringify(tag)};\n` +
      `export function transformDecoratorsDetailed(src) {\n` +
      `  return { code: src, transformed: false, usesClassHelper: false, usesMemberHelper: false, usesParamHelper: false, warnings: [] };\n` +
      `}\n`;
    fs.writeFileSync(compilerAPath, stubBody('A'), 'utf8');
    fs.writeFileSync(compilerBPath, stubBody('B'), 'utf8');

    const runCold = (label, script) => {
      const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      assert.equal(
        res.status,
        0,
        `M-4 ${label} failed (exit=${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
      );
      assert.equal(
        (res.stderr || '').includes('Cannot require() ES Module'),
        false,
        `M-4 ${label} must never trigger ERR_REQUIRE_ASYNC_MODULE:\n${res.stderr}`,
      );
      assert.equal(
        (res.stderr || '').includes('ERR_REQUIRE_ASYNC_MODULE'),
        false,
        `M-4 ${label} must never trigger ERR_REQUIRE_ASYNC_MODULE:\n${res.stderr}`,
      );
      return JSON.parse(res.stdout.trim());
    };

    // Scenario (a): Missing compilerPath (required: false) -> compileTsx() racing concurrently with real compilerPath (required: true)
    const resA = runCold(
      'scenario-a',
      `
      import { preloadDecoratorCompiler, compileTsx } from ${JSON.stringify(tsxCompilerUrl)};
      const src = 'import { Component, Signal } from "@nulweld/web";\\n@Component()\\nexport class A { @Signal() n = 1; render() { return <div>{this.n}</div>; } }\\n';
      const p1 = preloadDecoratorCompiler({ compilerPath: ${JSON.stringify(missingCompilerPath)}, required: false })
        .then(() => compileTsx(src, 'a.tsx'));
      const p2 = preloadDecoratorCompiler({ compilerPath: ${JSON.stringify(realCompilerPath)}, required: true });
      const [compiled, mod] = await Promise.all([p1, p2]);
      console.log(JSON.stringify({
        hasRawAtComponent: compiled.includes('@Component'),
        hasHelper: compiled.includes('__applyClassDecorators'),
        hasTransformFn: typeof mod?.transformDecoratorsDetailed === 'function',
      }));
      `,
    );
    assert.deepEqual(resA, { hasRawAtComponent: false, hasHelper: true, hasTransformFn: true });

    // Scenario (b): Missing compilerPath (required: false) racing concurrently with default { required: true }
    const resB = runCold(
      'scenario-b',
      `
      import { preloadDecoratorCompiler } from ${JSON.stringify(tsxCompilerUrl)};
      const [m1, m2] = await Promise.all([
        preloadDecoratorCompiler({ compilerPath: ${JSON.stringify(missingCompilerPath)}, required: false }),
        preloadDecoratorCompiler({ required: true }),
      ]);
      console.log(JSON.stringify({
        m1Valid: typeof m1?.transformDecoratorsDetailed === 'function',
        m2Valid: typeof m2?.transformDecoratorsDetailed === 'function',
        sameModule: m1 === m2,
      }));
      `,
    );
    assert.deepEqual(resB, { m1Valid: true, m2Valid: true, sameModule: true });

    // Scenario (c): Invalid directory path (ERR_UNSUPPORTED_DIR_IMPORT) concurrently with valid compilerPath & default path
    const resC = runCold(
      'scenario-c',
      `
      import { preloadDecoratorCompiler } from ${JSON.stringify(tsxCompilerUrl)};
      const [rInvalid, rValid, rDefault] = await Promise.allSettled([
        preloadDecoratorCompiler({ compilerPath: ${JSON.stringify(dirCompilerPath)}, required: false }),
        preloadDecoratorCompiler({ compilerPath: ${JSON.stringify(realCompilerPath)}, required: true }),
        preloadDecoratorCompiler({ required: true }),
      ]);
      console.log(JSON.stringify({
        invalidStatus: rInvalid.status,
        invalidCode: rInvalid.status === 'rejected' ? rInvalid.reason?.code : null,
        validStatus: rValid.status,
        validFn: rValid.status === 'fulfilled' && typeof rValid.value?.transformDecoratorsDetailed === 'function',
        defaultStatus: rDefault.status,
        sameMod: rValid.status === 'fulfilled' && rDefault.status === 'fulfilled' && rValid.value === rDefault.value,
      }));
      `,
    );
    assert.deepEqual(resC, {
      invalidStatus: 'rejected',
      invalidCode: 'ERR_UNSUPPORTED_DIR_IMPORT',
      validStatus: 'fulfilled',
      validFn: true,
      defaultStatus: 'fulfilled',
      sameMod: true,
    });

    // Scenario (d): Distinct compilerPaths honored after caching (never returns stale wrong compiler)
    const resD = runCold(
      'scenario-d',
      `
      import { preloadDecoratorCompiler } from ${JSON.stringify(tsxCompilerUrl)};
      const mA1 = await preloadDecoratorCompiler({ compilerPath: ${JSON.stringify(compilerAPath)}, required: true });
      const mB = await preloadDecoratorCompiler({ compilerPath: ${JSON.stringify(compilerBPath)}, required: true });
      const mA2 = await preloadDecoratorCompiler({ compilerPath: ${JSON.stringify(compilerAPath)}, required: true });
      const mDef = await preloadDecoratorCompiler({ required: true });
      console.log(JSON.stringify({
        tagA1: mA1.TAG,
        tagB: mB.TAG,
        sameA: mA1 === mA2,
        distinctAB: mA1 !== mB,
        defHasNoTag: mDef.TAG === undefined,
        defValid: typeof mDef.transformDecoratorsDetailed === 'function',
      }));
      `,
    );
    assert.deepEqual(resD, {
      tagA1: 'A',
      tagB: 'B',
      sameA: true,
      distinctAB: true,
      defHasNoTag: true,
      defValid: true,
    });
  });

  it('M-5 & M-6: resolveOptionalDecoratorCompilerPath filters dirs/misses without double-import, emits friendly peer error, and createWorkspaceWatcher preloads workspace-local decorator compiler', (t) => {
    const tmpDir = makeTempDir('nulweld-m5-m6-');
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    // 1. Unit checks for resolveOptionalDecoratorCompilerPath: ignores directory at decorator-compiler.mjs & prefers appDir over rootDir
    const wsUnit = path.join(tmpDir, 'unit-ws');
    const appUnit = path.join(wsUnit, 'apps', 'app1');
    const bogusPkgDir = path.join(wsUnit, 'custom-packages');
    fs.mkdirSync(path.join(bogusPkgDir, 'server', 'decorator-compiler.mjs'), { recursive: true }); // directory, NOT a regular file
    const appLocalCompiler = path.join(appUnit, 'node_modules', '@nulweld', 'server', 'decorator-compiler.mjs');
    const rootLocalCompiler = path.join(wsUnit, 'node_modules', '@nulweld', 'server', 'decorator-compiler.mjs');
    fs.mkdirSync(path.dirname(appLocalCompiler), { recursive: true });
    fs.mkdirSync(path.dirname(rootLocalCompiler), { recursive: true });
    fs.writeFileSync(appLocalCompiler, 'export const SRC = "app";\n', 'utf8');
    fs.writeFileSync(rootLocalCompiler, 'export const SRC = "root";\n', 'utf8');

    const pickedApp = resolveOptionalDecoratorCompilerPath(bogusPkgDir, wsUnit, appUnit);
    assert.equal(path.resolve(pickedApp), path.resolve(appLocalCompiler), 'Must skip directory candidate and prefer appDir over rootDir');

    fs.rmSync(appLocalCompiler, { force: true });
    const pickedRoot = resolveOptionalDecoratorCompilerPath(bogusPkgDir, wsUnit, appUnit);
    assert.equal(path.resolve(pickedRoot), path.resolve(rootLocalCompiler), 'Must fall back to rootDir regular file');

    // 2. Stage packages once so we can test a truly isolated @nulweld/cli copy (no sibling @nulweld/server)
    const stagedDir = path.join(tmpDir, 'staged');
    const staged = packPackages({ rootDir: REPO_ROOT, outDir: stagedDir, silent: true });
    assert.equal(staged.ok, true);

    const isolatedCliDir = path.join(tmpDir, 'isolated-cli');
    fs.cpSync(path.join(stagedDir, 'cli'), isolatedCliDir, { recursive: true });

    // M-5 isolated workspace WITHOUT @nulweld/server anywhere:
    // - resolveOptionalDecoratorCompilerPath returns null (never non-existent candidates[0])
    // - preloadDecoratorCompiler({ compilerPath: null, required: false }) returns null with ONLY 1 import attempt (zero double-import)
    // - compileServerProject throws friendly "@nulweld/server" peer error (never raw ERR_MODULE_NOT_FOUND)
    const noServerWs = path.join(tmpDir, 'no-server-ws');
    fs.mkdirSync(path.join(noServerWs, 'apps', 'api'), { recursive: true });
    fs.writeFileSync(path.join(noServerWs, 'nulweld.json'), JSON.stringify({ name: 'no-server-ws' }), 'utf8');
    fs.writeFileSync(path.join(noServerWs, 'apps', 'api', 'main.ts'), 'export const ok = true;\n', 'utf8');

    const isolatedUtilsUrl = pathToFileURL(path.join(isolatedCliDir, 'lib', 'utils.mjs')).href;
    const isolatedTsxUrl = pathToFileURL(path.join(isolatedCliDir, 'tsx-compiler.mjs')).href;
    const isolatedBuilderUrl = pathToFileURL(path.join(isolatedCliDir, 'lib', 'builder.mjs')).href;

    const m5Script = `
      import { registerHooks } from 'node:module';
      const fileImportSpecifiers = [];
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier.startsWith('file:') && (specifier.includes('decorator-compiler') || specifier.includes('__unresolved_peer__'))) {
            fileImportSpecifiers.push(specifier);
          }
          return nextResolve(specifier, context);
        },
      });
      const { resolveOptionalDecoratorCompilerPath } = await import(${JSON.stringify(isolatedUtilsUrl)});
      const { preloadDecoratorCompiler } = await import(${JSON.stringify(isolatedTsxUrl)});
      const { compileServerProject } = await import(${JSON.stringify(isolatedBuilderUrl)});

      const optPath = resolveOptionalDecoratorCompilerPath(
        null,
        ${JSON.stringify(noServerWs)},
        ${JSON.stringify(path.join(noServerWs, 'apps', 'api'))},
      );
      const beforePreload = fileImportSpecifiers.length;
      const optionalMod = await preloadDecoratorCompiler({ compilerPath: optPath, required: false });
      const optionalImports = fileImportSpecifiers.slice(beforePreload);

      let requiredErr = null;
      try {
        await preloadDecoratorCompiler({ compilerPath: optPath, required: true });
      } catch (err) {
        requiredErr = { message: err?.message || String(err), code: err?.code || null };
      }

      let serverBuildErr = null;
      try {
        await compileServerProject({
          entry: ${JSON.stringify(path.join(noServerWs, 'apps', 'api', 'main.ts'))},
          outDir: ${JSON.stringify(path.join(noServerWs, 'dist', 'api'))},
          workspaceRoot: ${JSON.stringify(noServerWs)},
          silent: true,
        });
      } catch (err) {
        serverBuildErr = { message: err?.message || String(err), code: err?.code || null };
      }

      console.log(JSON.stringify({
        optPath,
        optionalMod,
        optionalImports,
        requiredErr,
        serverBuildErr,
      }));
    `;
    const m5Res = spawnSync(process.execPath, ['--input-type=module', '-e', m5Script], {
      cwd: noServerWs,
      encoding: 'utf8',
    });
    assert.equal(m5Res.status, 0, `M-5 isolated subprocess failed:\nSTDOUT:\n${m5Res.stdout}\nSTDERR:\n${m5Res.stderr}`);
    const m5Out = JSON.parse(m5Res.stdout.trim());
    assert.equal(m5Out.optPath, null, 'resolveOptionalDecoratorCompilerPath must return null when @nulweld/server is absent');
    assert.equal(m5Out.optionalMod, null, 'preloadDecoratorCompiler({ compilerPath: null, required: false }) must return null');
    assert.equal(
      m5Out.optionalImports.length,
      1,
      `Missing compilerPath must issue exactly 1 file import() attempt (no double-import), got: ${JSON.stringify(m5Out.optionalImports)}`,
    );
    assert.match(m5Out.requiredErr.message, /install optional peer "@nulweld\/server"/i);
    assert.equal(m5Out.requiredErr.code, null);
    assert.match(m5Out.serverBuildErr.message, /install optional peer "@nulweld\/server"/i);
    assert.notEqual(m5Out.serverBuildErr.code, 'ERR_MODULE_NOT_FOUND', 'compileServerProject must emit friendly peer error, not raw ERR_MODULE_NOT_FOUND');

    // M-6: isolated global CLI (NO sibling @nulweld/server) running backend-only createWorkspaceWatcher
    // (startDevServer NEVER runs) validates decorated isomorphic libs/shared/dto.ts by preloading
    // <workspaceRoot>/node_modules/@nulweld/server/decorator-compiler.mjs
    const m6Ws = path.join(tmpDir, 'm6-consumer-ws');
    const writeM6 = (rel, content) => {
      const full = path.join(m6Ws, ...rel.split('/'));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };
    writeM6('package.json', JSON.stringify({ name: 'm6-consumer', type: 'module' }));
    writeM6(
      'nulweld.json',
      JSON.stringify({
        name: 'm6-consumer',
        workspace: { version: 1, scope: 'm6', boundaries: { enforce: true } },
      }),
    );
    writeM6(
      'libs/shared/project.json',
      JSON.stringify({
        name: 'shared',
        projectType: 'library',
        runtime: 'isomorphic',
        importPath: '@m6/shared',
      }),
    );
    writeM6(
      'libs/shared/index.ts',
      `export { OrderDto } from './dto.ts';\n`,
    );
    writeM6(
      'libs/shared/dto.ts',
      `const IsString = () => (_target: any, _key: string) => {};\nexport class OrderDto {\n  @IsString()\n  code: string = 'ORD-1';\n}\n`,
    );
    writeM6(
      'apps/api/project.json',
      JSON.stringify({
        name: 'api',
        projectType: 'application',
        runtime: 'node',
      }),
    );
    writeM6('apps/api/main.ts', `import { OrderDto } from '@m6/shared';\nexport const dto = new OrderDto();\n`);
    fs.cpSync(
      path.join(stagedDir, 'server'),
      path.join(m6Ws, 'node_modules', '@nulweld', 'server'),
      { recursive: true },
    );

    const isolatedDevServerUrl = pathToFileURL(path.join(isolatedCliDir, 'lib', 'dev-server.mjs')).href;
    const dtoAbsPath = path.join(m6Ws, 'libs', 'shared', 'dto.ts');
    const apiEntryPath = path.join(m6Ws, 'apps', 'api', 'main.ts');
    const m6Script = `
      import { createWorkspaceWatcher } from ${JSON.stringify(isolatedDevServerUrl)};
      const events = [];
      let restarts = 0;
      const backendStub = {
        projectName: 'api',
        entry: ${JSON.stringify(apiEntryPath)},
        entryDir: ${JSON.stringify(path.dirname(apiEntryPath))},
        restart: async () => {
          restarts++;
          return { ok: true, durationMs: 1 };
        },
        getLastErrorOutput: () => '',
      };
      const watcher = createWorkspaceWatcher({
        workspaceRoot: ${JSON.stringify(m6Ws)},
        frontends: [],
        backends: [backendStub],
        silent: true,
        onEvent: (ev) => events.push(ev),
      });
      try {
        watcher.refreshGraph();
        await watcher.handleFiles([${JSON.stringify(dtoAbsPath)}]);
      } finally {
        watcher.close();
      }
      console.log(JSON.stringify({
        compileErrors: events.filter((e) => e?.type === 'compile-error'),
        eventTypes: events.map((e) => e?.type),
        restarts,
        reloadCount: watcher.getStats().reloadCount,
      }));
    `;
    const m6Res = spawnSync(process.execPath, ['--input-type=module', '-e', m6Script], {
      cwd: m6Ws,
      encoding: 'utf8',
    });
    assert.equal(m6Res.status, 0, `M-6 isolated watcher subprocess failed:\nSTDOUT:\n${m6Res.stdout}\nSTDERR:\n${m6Res.stderr}`);
    const m6Out = JSON.parse(m6Res.stdout.trim());
    assert.deepEqual(
      m6Out.compileErrors,
      [],
      `createWorkspaceWatcher must preload workspace-local decorator compiler for decorated isomorphic dto.ts, got errors: ${JSON.stringify(m6Out)}`,
    );
    assert.equal(m6Out.restarts, 1, `Expected affected backend to restart after clean validation, got: ${JSON.stringify(m6Out)}`);
    assert.equal(m6Out.reloadCount >= 1, true, `Expected watcher reloadCount >= 1, got: ${JSON.stringify(m6Out)}`);

    // Contrast check: when @nulweld/server is absent from node_modules, validating decorated dto.ts MUST emit compile-error
    fs.rmSync(path.join(m6Ws, 'node_modules'), { recursive: true, force: true });
    const m6MissingRes = spawnSync(process.execPath, ['--input-type=module', '-e', m6Script], {
      cwd: m6Ws,
      encoding: 'utf8',
    });
    assert.equal(m6MissingRes.status, 0, `M-6 contrast subprocess failed:\n${m6MissingRes.stderr}`);
    const m6MissingOut = JSON.parse(m6MissingRes.stdout.trim());
    assert.equal(
      m6MissingOut.compileErrors.length,
      1,
      `Expected compile-error when @nulweld/server is missing, proving dto.ts decorators were compiled: ${JSON.stringify(m6MissingOut)}`,
    );
    assert.equal(m6MissingOut.restarts, 0, 'Backend must not restart when compile-on-save validation fails');
  });
});
