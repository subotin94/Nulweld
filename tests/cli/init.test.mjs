import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as cliExports from '../../packages/cli/nulweld.mjs';
import {
  initProject,
  promptInitOptions,
  startDevServer,
  auditProject,
  buildProject,
  isNodeAllowedFile,
  loadWorkspace,
} from '../../packages/cli/nulweld.mjs';
import {
  sanitizePackageName,
  VALID_INIT_TEMPLATES,
  VALID_INIT_PRESETS,
  VALID_RENDER_MODES,
} from '../../packages/cli/lib/init.mjs';
import { compileTsx } from '../../packages/cli/tsx-compiler.mjs';
import { compileScss } from '../../packages/cli/scss-compiler.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const CLI_ENTRY = path.join(REPO_ROOT, 'packages', 'cli', 'nulweld.mjs');
const TOKENS_CSS_PATH = path.join(REPO_ROOT, 'packages', 'styles', 'tokens.css');

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function collectDefinedDesignTokens() {
  const css = fs.readFileSync(TOKENS_CSS_PATH, 'utf8');
  const defined = new Set();
  const re = /(--[a-zA-Z0-9_-]+)\s*:/g;
  let m;
  while ((m = re.exec(css)) !== null) {
    defined.add(m[1]);
  }
  return defined;
}

function extractUsedTokens(css) {
  const used = [];
  const re = /var\(\s*(--[a-zA-Z0-9_-]+)/g;
  let m;
  while ((m = re.exec(css)) !== null) {
    used.push(m[1]);
  }
  return used;
}

describe('CLI modular facade backwards compatibility (`packages/cli/nulweld.mjs`)', () => {
  it('re-exports every public programmatic API function including workspace & init exports', () => {
    const expectedFunctions = [
      'hasUnsafeRawPath',
      'resolveSafePath',
      'extractImportSpecifiers',
      'startBackendServer',
      'startDevServer',
      'compileServerProject',
      'buildProject',
      'addPackage',
      'runTests',
      'dbGenerate',
      'dbMigrate',
      'dbRevert',
      'dbStatus',
      'dbSeed',
      'isNodeAllowedFile',
      'auditProject',
      'initProject',
      'generateProject',
      'loadWorkspace',
      'buildProjectGraph',
      'topoSortProjects',
      'buildTaskGraph',
      'formatProjectGraph',
      'checkWorkspaceBoundaries',
      'computeTaskHash',
      'resetCache',
      'computeAffectedProjects',
      'runTarget',
      'runMany',
      'runAffected',
    ];
    for (const fnName of expectedFunctions) {
      assert.equal(
        typeof cliExports[fnName],
        'function',
        `Expected packages/cli/nulweld.mjs to export function "${fnName}"`
      );
    }
    assert.deepEqual([...VALID_INIT_TEMPLATES], ['fullstack', 'frontend', 'backend', 'empty']);
    assert.deepEqual([...VALID_INIT_PRESETS], ['fullstack', 'frontend', 'backend', 'empty']);
    assert.deepEqual([...VALID_RENDER_MODES], ['ssr', 'spa', 'api-only']);
    assert.equal(typeof promptInitOptions, 'function');
  });
});

describe('CLI `init` workspace-first scaffolder (`initProject` & `nulweld init`)', () => {
  it('sanitizes plain and scoped package names safely', () => {
    assert.equal(sanitizePackageName('My Cool App!'), 'my-cool-app');
    assert.equal(sanitizePackageName('@Acme Corp / Orders App'), '@acme-corp/orders-app');
    assert.equal(sanitizePackageName('..bad..name..'), 'bad-name');
    assert.equal(sanitizePackageName('', { fallback: 'nulweld-app' }), 'nulweld-app');
    assert.throws(() => sanitizePackageName('   ', { strict: true }), /cannot be empty/i);
    assert.throws(() => sanitizePackageName('///', { strict: true }), /invalid --name/i);
    assert.throws(() => sanitizePackageName('@bad/', { strict: true }), /invalid scoped --name/i);
  });

  it('validates arguments, rejects unknown templates, null bytes, file targets, and non-empty directories without --force', async () => {
    const ws = makeTempDir('init-validate-');

    await assert.rejects(() => initProject({ dir: '', silent: true }), /missing target directory/i);
    await assert.rejects(() => initProject({ dir: '   ', silent: true }), /missing target directory/i);
    await assert.rejects(() => initProject({ dir: 'bad\0dir', silent: true }), /null bytes/i);
    await assert.rejects(
      () => initProject({ dir: path.join(ws, 'unknown-tpl'), template: 'vue', silent: true }),
      /unknown template/i
    );

    // Existing regular file cannot be overwritten even with --force
    const fileTarget = path.join(ws, 'not-a-dir.txt');
    fs.writeFileSync(fileTarget, 'hello', 'utf8');
    await assert.rejects(
      () => initProject({ dir: fileTarget, force: true, silent: true }),
      /not a directory/i
    );

    // Existing non-empty directory rejected unless force: true
    const nonEmptyDir = path.join(ws, 'existing-non-empty');
    fs.mkdirSync(nonEmptyDir, { recursive: true });
    fs.writeFileSync(path.join(nonEmptyDir, 'keep.txt'), 'original', 'utf8');

    await assert.rejects(
      () => initProject({ dir: nonEmptyDir, template: 'frontend', silent: true }),
      /not empty.*--force/i
    );

    // Allowed with force: true
    const forced = await initProject({
      dir: nonEmptyDir,
      template: 'frontend',
      name: 'forced-app',
      force: true,
      silent: true,
    });
    assert.equal(forced.name, 'forced-app');
    assert.equal(fs.existsSync(path.join(nonEmptyDir, 'apps', 'forced-app', 'app.tsx')), true);
    assert.equal(fs.existsSync(path.join(nonEmptyDir, 'apps', 'forced-app', 'project.json')), true);

    // Existing EMPTY directory is allowed without --force
    const emptyDir = path.join(ws, 'existing-empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    const inEmpty = await initProject({ dir: emptyDir, template: 'frontend', silent: true });
    assert.equal(inEmpty.template, 'frontend');
    assert.equal(fs.existsSync(path.join(emptyDir, 'package.json')), true);
  });

  it('scaffolds `--preset frontend` workspace with 0 audit violations, valid design tokens, TSX/SCSS compilation, and clean production build', async () => {
    const ws = makeTempDir('init-frontend-');
    const targetDir = path.join(ws, 'my-frontend-app');

    const res = await initProject({
      dir: targetDir,
      template: 'frontend',
      name: '@acme/Frontend Starter!',
      silent: true,
    });

    assert.equal(res.dir, targetDir);
    assert.equal(res.template, 'frontend');
    assert.equal(res.name, '@acme/frontend-starter');
    assert.equal(res.scope, 'acme');
    assert.equal(fs.existsSync(path.join(targetDir, 'apps', 'frontend-starter', 'project.json')), true);
    assert.equal(fs.existsSync(path.join(targetDir, 'apps', 'frontend-starter', 'app.tsx')), true);
    assert.equal(fs.existsSync(path.join(targetDir, 'apps', 'frontend-starter', 'frontend-starter.test.ts')), true);
    assert.equal(fs.existsSync(path.join(targetDir, 'libs', '.gitkeep')), true);

    // 1. Verify zero-dep manifest & workspace discovery
    const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf8'));
    assert.equal(pkg.name, '@acme/frontend-starter');
    assert.equal(pkg.type, 'module');
    assert.equal(pkg.engines.node, '>=24.0.0');
    assert.deepEqual(pkg.dependencies, {});
    assert.deepEqual(pkg.devDependencies, {});

    const loaded = loadWorkspace(targetDir);
    assert.equal(loaded.isWorkspace, true);
    assert.ok(loaded.projects['frontend-starter']);

    // 2. Verify auditProject passes with 0 violations
    const auditRes = auditProject({ dir: targetDir, silent: true });
    assert.equal(auditRes.ok, true, `Expected 0 audit violations, got: ${JSON.stringify(auditRes.violations)}`);
    assert.equal(auditRes.violations.length, 0);

    // 3. Verify TSX & SCSS compile cleanly and every var(--...) token exists in tokens.css
    const appDir = path.join(targetDir, 'apps', 'frontend-starter');
    const appSource = fs.readFileSync(path.join(appDir, 'app.tsx'), 'utf8');
    const compiledJs = compileTsx(appSource, path.join(appDir, 'app.tsx'));
    assert.ok(compiledJs.includes('createApp'), 'Compiled TSX should contain createApp');
    assert.ok(compiledJs.includes('nulweldComponents'), 'Compiled TSX should contain nulweldComponents');

    const scssSource = fs.readFileSync(path.join(appDir, 'styles.scss'), 'utf8');
    const { css } = compileScss(scssSource, path.join(appDir, 'styles.scss'), { rootDir: appDir });
    const definedTokens = collectDefinedDesignTokens();
    const usedTokens = extractUsedTokens(css);
    assert.ok(usedTokens.length > 0, 'Expected scaffolded styles.scss to reference design tokens');
    for (const token of usedTokens) {
      assert.ok(definedTokens.has(token), `Token "${token}" in frontend styles.scss is not defined in tokens.css`);
    }
    assert.equal(/#[0-9a-f]{3,8}\b|rgb\(|rgba\(/i.test(css), false, 'Scaffolded CSS must not hardcode raw colors');

    // 4. Verify production build succeeds cleanly out of the box
    const outDir = path.join(ws, 'frontend-dist');
    const built = await buildProject({ dir: appDir, out: outDir, silent: true });
    assert.ok(built.files.length > 0);
    assert.ok(fs.existsSync(path.join(outDir, 'index.html')));
    const distHtml = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
    assert.ok(distHtml.includes('<script type="importmap">'));
    assert.ok(distHtml.includes('rel="modulepreload"'));
    assert.ok(Object.keys(built.manifest).some((k) => k === '/app.js'));
    assert.ok(Object.keys(built.manifest).some((k) => k === '/styles.css'));
  });

  it('scaffolds `--preset backend` and `--preset empty` workspaces cleanly with 0 audit violations', async () => {
    const ws = makeTempDir('init-be-empty-');

    const beDir = path.join(ws, 'orders-service');
    const beRes = await initProject({ dir: beDir, preset: 'backend', silent: true });
    assert.equal(beRes.preset, 'backend');
    assert.equal(fs.existsSync(path.join(beDir, 'apps', 'orders-service', 'main.ts')), true);
    assert.equal(fs.existsSync(path.join(beDir, 'apps', 'orders-service', 'project.json')), true);
    const beAudit = auditProject({ dir: beDir, silent: true });
    assert.equal(beAudit.ok, true, `Expected 0 audit violations for backend workspace, got: ${JSON.stringify(beAudit.violations)}`);

    const emptyDir = path.join(ws, 'blank-ws');
    const emptyRes = await initProject({ dir: emptyDir, preset: 'empty', silent: true });
    assert.equal(emptyRes.preset, 'empty');
    assert.equal(fs.existsSync(path.join(emptyDir, 'apps', '.gitkeep')), true);
    assert.equal(fs.existsSync(path.join(emptyDir, 'libs', '.gitkeep')), true);
    const emptyAudit = auditProject({ dir: emptyDir, silent: true });
    assert.equal(emptyAudit.ok, true, `Expected 0 audit violations for empty workspace, got: ${JSON.stringify(emptyAudit.violations)}`);
  });

  it('scaffolds `--preset fullstack` workspace with shared lib, 0 audit violations, strict browser boundaries, and clean full-stack build', async () => {
    const ws = makeTempDir('init-fullstack-');
    const targetDir = path.join(ws, 'tasks');

    const res = await initProject({
      dir: targetDir,
      template: 'fullstack',
      silent: true,
    });

    assert.equal(res.dir, targetDir);
    assert.equal(res.template, 'fullstack');
    assert.equal(res.name, 'tasks');
    assert.equal(fs.existsSync(path.join(targetDir, 'apps', 'tasks-web', 'app.tsx')), true);
    assert.equal(fs.existsSync(path.join(targetDir, 'apps', 'tasks-api', 'main.ts')), true);
    assert.equal(fs.existsSync(path.join(targetDir, 'libs', 'tasks-shared', 'index.ts')), true);

    // 1. Verify zero-dep manifest
    const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf8'));
    assert.equal(pkg.name, 'tasks');
    assert.equal(pkg.engines.node, '>=24.0.0');
    assert.deepEqual(pkg.dependencies, {});
    assert.deepEqual(pkg.devDependencies, {});

    // 2. Verify auditProject passes with 0 violations on fullstack workspace
    assert.equal(isNodeAllowedFile('server/main.ts', '.ts'), true);
    assert.equal(isNodeAllowedFile('web/app.tsx', '.tsx'), false);
    const auditRes = auditProject({ dir: targetDir, silent: true });
    assert.equal(auditRes.ok, true, `Expected 0 audit violations, got: ${JSON.stringify(auditRes.violations)}`);
    assert.equal(auditRes.violations.length, 0);

    // 3. Verify web TSX & SCSS compile cleanly and every var(--...) token exists in tokens.css
    const webDir = path.join(targetDir, 'apps', 'tasks-web');
    const webAppPath = path.join(webDir, 'app.tsx');
    const compiledWeb = compileTsx(fs.readFileSync(webAppPath, 'utf8'), webAppPath);
    assert.ok(compiledWeb.includes('createTypedClient'));
    assert.ok(compiledWeb.includes('@tasks/tasks-shared'), 'Browser app imports shared workspace lib alias');

    const webScssPath = path.join(webDir, 'styles.scss');
    const { css } = compileScss(fs.readFileSync(webScssPath, 'utf8'), webScssPath, { rootDir: webDir });
    const definedTokens = collectDefinedDesignTokens();
    const usedTokens = extractUsedTokens(css);
    assert.ok(usedTokens.length > 0);
    for (const token of usedTokens) {
      assert.ok(definedTokens.has(token), `Token "${token}" in fullstack styles.scss is not defined in tokens.css`);
    }
    assert.equal(/#[0-9a-f]{3,8}\b|rgb\(|rgba\(/i.test(css), false, 'Scaffolded fullstack CSS must not hardcode raw colors');

    // 4. Verify `build --api` compiles web frontend (with @tasks/tasks-shared) AND AOT-compiles decorated server + shared lib into dist/server/
    const outDir = path.join(ws, 'fullstack-dist');
    const built = await buildProject({
      dir: webDir,
      out: outDir,
      api: path.join(targetDir, 'apps', 'tasks-api', 'main.ts'),
      silent: true,
    });
    assert.ok(built.serverBuild, 'Expected serverBuild metadata');
    assert.ok(fs.existsSync(built.serverBuild.entry), 'Expected compiled dist/server/main.js');
    assert.ok(fs.existsSync(path.join(outDir, 'server', 'app.module.js')));
    assert.ok(fs.existsSync(path.join(outDir, 'server', 'entities.js')));
    assert.ok(
      fs.existsSync(path.join(outDir, 'server', '__external', 'libs', 'tasks-shared', 'index.js')),
      'Expected libs/tasks-shared/index.ts to be compiled and bundled into __external/libs/tasks-shared/index.js'
    );
    assert.ok(
      built.prodImports['@tasks/tasks-shared'] && built.prodImports['@tasks/tasks-shared'].startsWith('/libs/tasks-shared/index.'),
      'Expected hashed @tasks/tasks-shared entry in production browser import map'
    );

    const compiledAppMod = fs.readFileSync(path.join(outDir, 'server', 'app.module.js'), 'utf8');
    assert.ok(compiledAppMod.includes('__applyClassDecorators'), 'Expected lowered class decorators in server/app.module.js');
    assert.ok(compiledAppMod.includes('__external/libs/tasks-shared/index.js'), 'Expected rewritten import to bundled shared lib');

    // 5. Verify browser boundary STILL rejects runtime @nulweld/orm or node:fs
    const badWebFile = path.join(webDir, 'leak.ts');
    fs.writeFileSync(
      badWebFile,
      "import fs from 'node:fs';\nimport { DataSource } from '@nulweld/orm';\nexport { fs, DataSource };\n",
      'utf8'
    );
    const dirtyAudit = auditProject({ dir: targetDir, silent: true });
    assert.equal(dirtyAudit.ok, false);
    const leakedSpecs = new Set(dirtyAudit.violations.map((v) => v.specifier));
    assert.ok(leakedSpecs.has('node:fs'), 'Browser file importing node:fs must be flagged');
    assert.ok(leakedSpecs.has('@nulweld/orm'), 'Browser file importing @nulweld/orm at runtime must be flagged');
  });

  it('supports CLI subprocess `nulweld init <dir> --preset ... --name ... --force` and exits non-zero on invalid args', () => {
    const ws = makeTempDir('init-cli-proc-');
    const target = path.join(ws, 'cli-app');

    const okRun = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'init', target, '--preset', 'frontend', '--name', 'cli-demo'],
      { encoding: 'utf8' }
    );
    assert.equal(okRun.status, 0, `Expected exit 0, stderr: ${okRun.stderr}`);
    assert.ok(okRun.stdout.includes('Scaffolded Nulweld Workspace (frontend) "cli-demo"'));
    assert.equal(fs.existsSync(path.join(target, 'apps', 'cli-demo', 'app.tsx')), true);

    const blockedRun = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'init', target, '--template', 'frontend'],
      { encoding: 'utf8' }
    );
    assert.notEqual(blockedRun.status, 0);
    assert.match(blockedRun.stderr, /not empty|--force/i);

    const forcedRun = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'init', '--force', target, '--template', 'fullstack', '--name', 'cli-fullstack'],
      { encoding: 'utf8' }
    );
    assert.equal(forcedRun.status, 0, `Expected exit 0 with --force, stderr: ${forcedRun.stderr}`);
    assert.equal(fs.existsSync(path.join(target, 'apps', 'cli-fullstack-api', 'main.ts')), true);

    const badTpl = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'init', path.join(ws, 'bad'), '--template', 'unknown'],
      { encoding: 'utf8' }
    );
    assert.notEqual(badTpl.status, 0);
    assert.match(badTpl.stderr, /unknown template/i);
  });

  it('supports interactive promptInitOptions wizard for fullstack, frontend, backend, and empty choices', async () => {
    async function runPrompt(lines, initial = {}) {
      const input = new PassThrough();
      const output = new PassThrough();
      const outChunks = [];
      output.on('data', (c) => outChunks.push(c.toString('utf8')));
      const promise = promptInitOptions({ ...initial, input, output });
      for (const line of lines) {
        input.write(`${line}\n`);
      }
      input.end();
      const answers = await promise;
      return { answers, transcript: outChunks.join('') };
    }

    const ssrRun = await runPrompt(['my-ssr-app', '', '1', '1']);
    assert.equal(ssrRun.answers.dir, 'my-ssr-app');
    assert.equal(ssrRun.answers.name, 'my-ssr-app');
    assert.equal(ssrRun.answers.template, 'fullstack');
    assert.equal(ssrRun.answers.render, 'ssr');
    assert.ok(ssrRun.transcript.includes('Select backend hosting & rendering mode'));

    const spaRun = await runPrompt(['my-spa-app', 'custom-spa', '1', '2']);
    assert.equal(spaRun.answers.template, 'fullstack');
    assert.equal(spaRun.answers.render, 'spa');
    assert.equal(spaRun.answers.name, 'custom-spa');

    const feRun = await runPrompt(['my-fe-app', '', '2']);
    assert.equal(feRun.answers.template, 'frontend');
    assert.equal(feRun.answers.render, 'spa');

    const beRun = await runPrompt(['my-be-app', '', '3']);
    assert.equal(beRun.answers.template, 'backend');
    assert.equal(beRun.answers.render, 'api-only');

    const emptyRun = await runPrompt(['my-empty-ws', '', '4']);
    assert.equal(emptyRun.answers.template, 'empty');
  });

  it('scaffolds `--preset fullstack --render ssr` with declared SSR boundary, 0 audit violations, AOT .tsx SSR compilation, and ssr-manifest.json', async () => {
    const ws = makeTempDir('init-fullstack-ssr-');
    const targetDir = path.join(ws, 'tasks-ssr');

    const res = await initProject({
      dir: targetDir,
      template: 'fullstack',
      render: 'ssr',
      silent: true,
    });
    assert.equal(res.template, 'fullstack');
    assert.equal(res.render, 'ssr');

    await assert.rejects(
      () => initProject({ dir: path.join(ws, 'bad-render'), template: 'fullstack', render: 'invalid', silent: true }),
      /unknown render mode/i,
    );

    const apiDir = path.join(targetDir, 'apps', 'tasks-ssr-api');
    const webDir = path.join(targetDir, 'apps', 'tasks-ssr-web');
    const apiProj = JSON.parse(fs.readFileSync(path.join(apiDir, 'project.json'), 'utf8'));
    assert.deepEqual(apiProj.ssr, {
      project: 'tasks-ssr-web',
      entry: 'apps/tasks-ssr-web/app.tsx',
    });

    const appModSrc = fs.readFileSync(path.join(apiDir, 'app.module.ts'), 'utf8');
    assert.ok(appModSrc.includes('WebAppModule.forRootAsync'));
    assert.ok(appModSrc.includes("mode: 'ssr'"));
    assert.ok(appModSrc.includes("from '../tasks-ssr-web/app.tsx'"));

    const webAppSrc = fs.readFileSync(path.join(webDir, 'app.tsx'), 'utf8');
    assert.ok(webAppSrc.includes('@Component()'));
    assert.ok(webAppSrc.includes('getSsrState'));

    const auditRes = auditProject({ dir: targetDir, silent: true });
    assert.equal(auditRes.ok, true, `Expected 0 audit violations, got: ${JSON.stringify(auditRes.violations)}`);

    const outDir = path.join(ws, 'ssr-dist');
    const built = await buildProject({
      dir: webDir,
      out: outDir,
      api: path.join(apiDir, 'main.ts'),
      silent: true,
    });

    assert.equal(built.clientOutDir, path.join(outDir, 'client'));
    assert.ok(fs.existsSync(path.join(outDir, 'client', 'index.html')), 'Expected dist/client/index.html');
    assert.equal(fs.existsSync(path.join(outDir, 'ssr-manifest.json')), false, 'ssr-manifest.json must not live in dist/ root');
    assert.equal(built.ssrManifestPath, path.join(outDir, 'server', 'ssr-manifest.json'));
    assert.ok(built.ssrManifestPath && fs.existsSync(built.ssrManifestPath), 'Expected dist/server/ssr-manifest.json');
    const ssrManifest = JSON.parse(fs.readFileSync(built.ssrManifestPath, 'utf8'));
    assert.equal(ssrManifest.clientDir, '../client');
    assert.equal(ssrManifest.entryHtml, 'index.html');
    assert.equal(ssrManifest.serverEntry, 'main.js');
    assert.ok(
      fs.existsSync(path.join(outDir, 'server', '__external', 'apps', 'tasks-ssr-web', 'app.js')),
      'Expected server-imported apps/tasks-ssr-web/app.tsx to be AOT-compiled into dist/server/__external/apps/tasks-ssr-web/app.js',
    );
  });

  it('supports `nulweld dev --api ... --ssr` live SSR proxy with /libs/* serving and dev HMR injection', async () => {
    const dev = await startDevServer({
      dir: path.join(REPO_ROOT, 'apps', 'erp-web'),
      port: 0,
      api: path.join(REPO_ROOT, 'apps', 'erp-api', 'main.ts'),
      apiPort: 0,
      ssr: true,
      apiEnv: { DATABASE_PATH: ':memory:' },
      apiStdio: 'pipe',
      workspaceRoot: REPO_ROOT,
      silent: true,
    });
    try {
      const htmlRes = await fetch(`${dev.url}/`, { headers: { Accept: 'text/html' } });
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes('Nulweld Full-Stack'), 'Expected SSR HTML from backend via dev --ssr');
      assert.ok(html.includes('__NULWELD_SSR_STATE__'), 'Expected SSR state script');
      assert.ok(html.includes('/__nulweld_hmr'), 'Expected dev HMR script injected into SSR HTML');
      assert.ok(html.includes('@workspace/erp-shared'), 'Expected @workspace/erp-shared auto-merged into dev importmap');

      // Workspace lib served & compiled from /libs/*
      const libRes = await fetch(`${dev.url}/libs/erp-shared/index.ts`);
      assert.equal(libRes.status, 200);
      const libJs = await libRes.text();
      assert.ok(libJs.includes('CreateOrderFormSchema'));

      // Browser .tsx asset still served & compiled by dev server
      const tsxRes = await fetch(`${dev.url}/app.tsx`);
      assert.equal(tsxRes.status, 200);
      const js = await tsxRes.text();
      assert.ok(js.includes('FullstackApp'));

      // Extensionless non-HTML Accept must NOT be hijacked by SSR proxy
      const jsonAcceptRes = await fetch(`${dev.url}/nonexistent-endpoint`, {
        headers: { Accept: 'application/json, */*' },
      });
      const jsonBody = await jsonAcceptRes.text();
      assert.equal(jsonBody.includes('__NULWELD_SSR_STATE__'), false);
    } finally {
      await dev.close();
    }
  });

  it('boots compiled dist/server/main.js from fullstack SSR workspace build, serves SSR + API, and blocks /server/* and ssr-manifest.json', async () => {
    const tmpBase = path.join(REPO_ROOT, '.nulweld', 'tmp');
    fs.mkdirSync(tmpBase, { recursive: true });
    const ws = fs.mkdtempSync(path.join(tmpBase, 'verify-init-ssr-prod-'));
    try {
      const targetDir = path.join(ws, 'tasks-prod-ssr');
      const outDir = path.join(ws, 'dist');

      await initProject({
        dir: targetDir,
        template: 'fullstack',
        render: 'ssr',
        silent: true,
      });

      const webDir = path.join(targetDir, 'apps', 'tasks-prod-ssr-web');
      const apiDir = path.join(targetDir, 'apps', 'tasks-prod-ssr-api');

      const webAppSrc = fs.readFileSync(path.join(webDir, 'app.tsx'), 'utf8');
      assert.ok(webAppSrc.includes('if (!parsed.ok)'), 'Scaffolded app.tsx must check parsed.ok');
      assert.equal(webAppSrc.includes('parsed.success'), false, 'Scaffolded app.tsx must not use parsed.success');

      const built = await buildProject({
        dir: webDir,
        out: outDir,
        api: path.join(apiDir, 'main.ts'),
        workspaceRoot: REPO_ROOT,
        silent: true,
      });

      const appModPath = path.join(outDir, 'server', 'app.module.js');
      const mod = await import(`${pathToFileURL(appModPath).href}?t=${Date.now()}`);
      const app = await mod.createFullstackApp({ database: ':memory:', accessLog: false, shutdownHooks: false });
      try {
        const homeRes = await app.fetch('/');
        assert.equal(homeRes.status, 200);
        const homeHtml = await homeRes.text();
        assert.ok(homeHtml.includes('__NULWELD_SSR_STATE__'), 'Compiled server must render SSR state');

        const createRes = await app.fetch('/api/tasks', {
          method: 'POST',
          json: { title: 'Ship isolated dist/client' },
        });
        assert.equal(createRes.status, 201);
        const listRes = await app.fetch('/api/tasks');
        assert.equal(listRes.status, 200);
        const list = await listRes.json();
        assert.equal(list.length, 1);
        assert.equal(list[0].title, 'Ship isolated dist/client');

        for (const secretPath of [
          '/server/main.js',
          '/server/app.module.js',
          '/server/entities.js',
          '/ssr-manifest.json',
          '/server/ssr-manifest.json',
        ]) {
          const leakRes = await app.fetch(secretPath);
          assert.equal(leakRes.status, 404, `Compiled server artifact ${secretPath} must return 404, got ${leakRes.status}`);
        }
        const travRes = await app.fetch('/../server/main.js');
        assert.ok(travRes.status === 403 || travRes.status === 404);
      } finally {
        await app.close();
      }

      assert.ok(built.clientOutDir.endsWith('client'));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it('refuses symlinked targetDir and symlinked subdirectories in initProject() even with --force', async () => {
    const outer = makeTempDir('init-symlink-guard-');
    const outsideVictim = path.join(outer, 'outside-victim');
    fs.mkdirSync(outsideVictim, { recursive: true });
    const markerFile = path.join(outsideVictim, 'keep.txt');
    fs.writeFileSync(markerFile, 'ORIGINAL_OUTSIDE', 'utf8');

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';

    // 1. Symlinked targetDir itself must be rejected even with force: true
    const linkedTarget = path.join(outer, 'linked-target');
    fs.symlinkSync(outsideVictim, linkedTarget, linkType);
    await assert.rejects(
      () => initProject({ dir: linkedTarget, template: 'frontend', force: true, silent: true }),
      /symlink/i,
    );
    assert.equal(fs.existsSync(path.join(outsideVictim, 'package.json')), false);

    // 2. Symlinked subdirectory (`apps/`) inside targetDir must be rejected even with force: true
    const trapDir = path.join(outer, 'trap-ws');
    fs.mkdirSync(trapDir, { recursive: true });
    fs.symlinkSync(outsideVictim, path.join(trapDir, 'apps'), linkType);
    await assert.rejects(
      () => initProject({ dir: trapDir, template: 'frontend', name: 'trap-app', force: true, silent: true }),
      /symlink|escap/i,
    );
    assert.equal(fs.existsSync(path.join(outsideVictim, 'trap-app')), false);
    assert.equal(fs.readFileSync(markerFile, 'utf8'), 'ORIGINAL_OUTSIDE');
  });

  it('handles standalone build --api portable decorator imports, init EOF abort, and --render flag validation', async () => {
    const ws = makeTempDir('init-standalone-dec-');
    const targetDir = path.join(ws, 'standalone-app');
    await initProject({ dir: targetDir, template: 'fullstack', render: 'spa', silent: true });
    const outDir = path.join(ws, 'dist');
    await buildProject({
      dir: path.join(targetDir, 'apps', 'standalone-app-web'),
      out: outDir,
      api: path.join(targetDir, 'apps', 'standalone-app-api', 'main.ts'),
      silent: true,
    });
    const compiledAppMod = fs.readFileSync(path.join(outDir, 'server', 'app.module.js'), 'utf8');
    assert.ok(
      compiledAppMod.includes('from "@nulweld/server/decorators"') || compiledAppMod.includes("from '@nulweld/server/decorators'"),
      'Standalone build must emit portable @nulweld/server/decorators import',
    );
    assert.equal(compiledAppMod.includes('packages/server/decorators.js'), false);

    const eofInput = new PassThrough();
    const eofOutput = new PassThrough();
    const promptPromise = promptInitOptions({ input: eofInput, output: eofOutput });
    eofInput.end();
    await assert.rejects(() => promptPromise, /cancelled/i);

    await assert.rejects(
      () => initProject({ dir: path.join(ws, 'fe-bad-render'), template: 'frontend', render: 'ssr', silent: true }),
      /only supported with "--preset fullstack"/i,
    );

    const inferredTarget = path.join(ws, 'inferred-ssr');
    const inferredRun = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'init', inferredTarget, '--render', 'ssr', '--yes'],
      { encoding: 'utf8' },
    );
    assert.equal(inferredRun.status, 0, `Expected exit 0, stderr: ${inferredRun.stderr}`);
    assert.equal(fs.existsSync(path.join(inferredTarget, 'apps', 'inferred-ssr-api', 'app.module.ts')), true);

    // L-8: --no-npm is recognized as a boolean flag and forces zero-dep mode (dependencies: {})
    const noNpmTarget = path.join(ws, 'no-npm-app');
    const noNpmRun = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'init', '--no-npm', noNpmTarget, '--preset', 'frontend', '--no-ai', '--yes'],
      { encoding: 'utf8' },
    );
    assert.equal(noNpmRun.status, 0, `Expected --no-npm init exit 0, stderr: ${noNpmRun.stderr}`);
    const noNpmPkg = JSON.parse(fs.readFileSync(path.join(noNpmTarget, 'package.json'), 'utf8'));
    assert.deepEqual(noNpmPkg.dependencies, {});
    assert.deepEqual(noNpmPkg.devDependencies, {});
  });
});
