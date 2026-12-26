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
} from '../../packages/cli/nulweld.mjs';
import {
  sanitizePackageName,
  VALID_INIT_TEMPLATES,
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

/** Collect all CSS custom property definitions (`--token-name:`) from `packages/styles/tokens.css`. */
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

/** Extract all `var(--token-name)` references from compiled CSS. */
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
  it('re-exports every public programmatic API function including initProject', () => {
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
    ];
    for (const fnName of expectedFunctions) {
      assert.equal(
        typeof cliExports[fnName],
        'function',
        `Expected packages/cli/nulweld.mjs to export function "${fnName}"`
      );
    }
    assert.deepEqual([...VALID_INIT_TEMPLATES], ['frontend', 'fullstack']);
    assert.deepEqual([...VALID_RENDER_MODES], ['ssr', 'spa', 'api-only']);
    assert.equal(typeof promptInitOptions, 'function');
  });
});

describe('CLI `init` project scaffolder (`initProject` & `nulweld init`)', () => {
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
    assert.equal(fs.existsSync(path.join(nonEmptyDir, 'src', 'app.tsx')), true);

    // Existing EMPTY directory is allowed without --force
    const emptyDir = path.join(ws, 'existing-empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    const inEmpty = await initProject({ dir: emptyDir, template: 'frontend', silent: true });
    assert.equal(inEmpty.template, 'frontend');
    assert.equal(fs.existsSync(path.join(emptyDir, 'package.json')), true);
  });

  it('scaffolds `--template frontend` with 0 audit violations, valid design tokens, TSX/SCSS compilation, and clean production build', async () => {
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
    assert.deepEqual(res.files, [
      'README.md',
      'index.html',
      'nulweld.json',
      'package.json',
      'src/app.tsx',
      'styles.scss',
      'tsconfig.json',
    ]);

    // 1. Verify zero-dep manifest
    const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf8'));
    assert.equal(pkg.name, '@acme/frontend-starter');
    assert.equal(pkg.type, 'module');
    assert.equal(pkg.engines.node, '>=24.0.0');
    assert.deepEqual(pkg.dependencies, {});
    assert.deepEqual(pkg.devDependencies, {});

    // 2. Verify auditProject passes with 0 violations
    const auditRes = auditProject({ dir: targetDir, silent: true });
    assert.equal(auditRes.ok, true, `Expected 0 audit violations, got: ${JSON.stringify(auditRes.violations)}`);
    assert.equal(auditRes.violations.length, 0);

    // 3. Verify TSX & SCSS compile cleanly and every var(--...) token exists in tokens.css
    const appSource = fs.readFileSync(path.join(targetDir, 'src', 'app.tsx'), 'utf8');
    const compiledJs = compileTsx(appSource, path.join(targetDir, 'src', 'app.tsx'));
    assert.ok(compiledJs.includes('createApp'), 'Compiled TSX should contain createApp');
    assert.ok(compiledJs.includes('nulweldUI'), 'Compiled TSX should contain nulweldUI');

    const scssSource = fs.readFileSync(path.join(targetDir, 'styles.scss'), 'utf8');
    const { css } = compileScss(scssSource, path.join(targetDir, 'styles.scss'), { rootDir: targetDir });
    const definedTokens = collectDefinedDesignTokens();
    const usedTokens = extractUsedTokens(css);
    assert.ok(usedTokens.length > 0, 'Expected scaffolded styles.scss to reference design tokens');
    for (const token of usedTokens) {
      assert.ok(definedTokens.has(token), `Token "${token}" in frontend styles.scss is not defined in tokens.css`);
    }
    assert.equal(/#[0-9a-f]{3,8}\b|rgb\(|rgba\(/i.test(css), false, 'Scaffolded CSS must not hardcode raw colors');

    // 4. Verify production build succeeds cleanly out of the box
    const outDir = path.join(ws, 'frontend-dist');
    const built = await buildProject({ dir: targetDir, out: outDir, silent: true });
    assert.ok(built.files.length > 0);
    assert.ok(fs.existsSync(path.join(outDir, 'index.html')));
    const distHtml = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
    assert.ok(distHtml.includes('<script type="importmap">'));
    assert.ok(distHtml.includes('rel="modulepreload"'));
    assert.ok(Object.keys(built.manifest).some((k) => k === '/src/app.js'));
    assert.ok(Object.keys(built.manifest).some((k) => k === '/styles.css'));
  });

  it('scaffolds `--template fullstack` with 0 audit violations, strict browser boundaries, valid tokens, and clean full-stack `build --api`', async () => {
    const ws = makeTempDir('init-fullstack-');
    const targetDir = path.join(ws, 'tasks-fullstack');

    const res = await initProject({
      dir: targetDir,
      template: 'fullstack',
      silent: true,
    });

    assert.equal(res.dir, targetDir);
    assert.equal(res.template, 'fullstack');
    assert.equal(res.name, 'tasks-fullstack');
    assert.deepEqual(res.files, [
      'README.md',
      'nulweld.json',
      'package.json',
      'server/app.module.ts',
      'server/entities.ts',
      'server/main.ts',
      'shared/task.dto.ts',
      'tsconfig.json',
      'web/app.tsx',
      'web/index.html',
      'web/styles.scss',
    ]);

    // 1. Verify zero-dep manifest
    const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf8'));
    assert.equal(pkg.name, 'tasks-fullstack');
    assert.equal(pkg.engines.node, '>=24.0.0');
    assert.deepEqual(pkg.dependencies, {});
    assert.deepEqual(pkg.devDependencies, {});

    // 2. Verify auditProject passes with 0 violations on standalone fullstack project
    assert.equal(isNodeAllowedFile('server/main.ts', '.ts'), true);
    assert.equal(isNodeAllowedFile('web/app.tsx', '.tsx'), false);
    const auditRes = auditProject({ dir: targetDir, silent: true });
    assert.equal(auditRes.ok, true, `Expected 0 audit violations, got: ${JSON.stringify(auditRes.violations)}`);
    assert.equal(auditRes.violations.length, 0);

    // 3. Verify web TSX & SCSS compile cleanly and every var(--...) token exists in tokens.css
    const webAppPath = path.join(targetDir, 'web', 'app.tsx');
    const compiledWeb = compileTsx(fs.readFileSync(webAppPath, 'utf8'), webAppPath);
    assert.ok(compiledWeb.includes('createTypedClient'));
    assert.ok(!compiledWeb.includes('../shared/task.dto.ts'), 'import type should be stripped from browser output');

    const webScssPath = path.join(targetDir, 'web', 'styles.scss');
    const { css } = compileScss(fs.readFileSync(webScssPath, 'utf8'), webScssPath, {
      rootDir: path.join(targetDir, 'web'),
    });
    const definedTokens = collectDefinedDesignTokens();
    const usedTokens = extractUsedTokens(css);
    assert.ok(usedTokens.length > 0);
    for (const token of usedTokens) {
      assert.ok(definedTokens.has(token), `Token "${token}" in fullstack web/styles.scss is not defined in tokens.css`);
    }
    assert.equal(/#[0-9a-f]{3,8}\b|rgb\(|rgba\(/i.test(css), false, 'Scaffolded fullstack CSS must not hardcode raw colors');

    // 4. Verify `build --api` compiles web frontend AND AOT-compiles decorated server + shared DTO into dist/server/
    const outDir = path.join(ws, 'fullstack-dist');
    const built = await buildProject({
      dir: path.join(targetDir, 'web'),
      out: outDir,
      api: path.join(targetDir, 'server', 'main.ts'),
      silent: true,
    });
    assert.ok(built.serverBuild, 'Expected serverBuild metadata');
    assert.ok(fs.existsSync(built.serverBuild.entry), 'Expected compiled dist/server/main.js');
    assert.ok(fs.existsSync(path.join(outDir, 'server', 'app.module.js')));
    assert.ok(fs.existsSync(path.join(outDir, 'server', 'entities.js')));
    assert.ok(
      fs.existsSync(path.join(outDir, 'server', '__external', 'shared', 'task.dto.js')),
      'Expected shared/task.dto.ts to be compiled and bundled into __external/shared/task.dto.js'
    );

    // Verify decorators were lowered in compiled server output
    const compiledAppMod = fs.readFileSync(path.join(outDir, 'server', 'app.module.js'), 'utf8');
    assert.ok(compiledAppMod.includes('__applyClassDecorators'), 'Expected lowered class decorators in server/app.module.js');
    assert.ok(compiledAppMod.includes('__external/shared/task.dto.js'), 'Expected rewritten import to bundled shared DTO');

    // 5. Verify browser boundary in standalone fullstack project STILL rejects runtime @nulweld/orm or node:fs
    const badWebFile = path.join(targetDir, 'web', 'leak.ts');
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

  it('supports CLI subprocess `nulweld init <dir> --template ... --name ... --force` and exits non-zero on invalid args', () => {
    const ws = makeTempDir('init-cli-proc-');
    const target = path.join(ws, 'cli-app');

    // Initial scaffold via subprocess
    const okRun = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'init', target, '--template', 'frontend', '--name', 'cli-demo'],
      { encoding: 'utf8' }
    );
    assert.equal(okRun.status, 0, `Expected exit 0, stderr: ${okRun.stderr}`);
    assert.ok(okRun.stdout.includes('Scaffolded Nulweld (frontend) project "cli-demo"'));
    assert.equal(fs.existsSync(path.join(target, 'src', 'app.tsx')), true);

    // Re-running without --force exits non-zero
    const blockedRun = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'init', target, '--template', 'frontend'],
      { encoding: 'utf8' }
    );
    assert.notEqual(blockedRun.status, 0);
    assert.match(blockedRun.stderr, /not empty|--force/i);

    // Re-running WITH --force before positional dir works cleanly (`force` is a boolean flag!)
    const forcedRun = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'init', '--force', target, '--template', 'fullstack', '--name', 'cli-fullstack'],
      { encoding: 'utf8' }
    );
    assert.equal(forcedRun.status, 0, `Expected exit 0 with --force, stderr: ${forcedRun.stderr}`);
    assert.equal(fs.existsSync(path.join(target, 'server', 'main.ts')), true);

    // Unknown template exits non-zero
    const badTpl = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'init', path.join(ws, 'bad'), '--template', 'unknown'],
      { encoding: 'utf8' }
    );
    assert.notEqual(badTpl.status, 0);
    assert.match(badTpl.stderr, /unknown template/i);
  });

  it('supports interactive promptInitOptions wizard for fullstack (ssr/spa/api-only) and frontend choices', async () => {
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

    // 1. Default fullstack + SSR selection (press Enter for defaults)
    const ssrRun = await runPrompt(['my-ssr-app', '', '1', '1']);
    assert.equal(ssrRun.answers.dir, 'my-ssr-app');
    assert.equal(ssrRun.answers.name, 'my-ssr-app');
    assert.equal(ssrRun.answers.template, 'fullstack');
    assert.equal(ssrRun.answers.render, 'ssr');
    assert.ok(ssrRun.transcript.includes('Select backend hosting & rendering mode'));

    // 2. Fullstack + Single-Port SPA selection
    const spaRun = await runPrompt(['my-spa-app', 'custom-spa', '1', '2']);
    assert.equal(spaRun.answers.template, 'fullstack');
    assert.equal(spaRun.answers.render, 'spa');
    assert.equal(spaRun.answers.name, 'custom-spa');

    // 3. Fullstack + API-Only selection
    const apiRun = await runPrompt(['my-api-app', '', 'fullstack', 'api-only']);
    assert.equal(apiRun.answers.template, 'fullstack');
    assert.equal(apiRun.answers.render, 'api-only');

    // 4. Frontend-only selection skips rendering mode prompt
    const feRun = await runPrompt(['my-fe-app', '', '2']);
    assert.equal(feRun.answers.template, 'frontend');
    assert.equal(feRun.answers.render, 'spa');
  });

  it('scaffolds `--template fullstack --render ssr` with 0 audit violations, AOT .tsx SSR compilation, and ssr-manifest.json', async () => {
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

    // Reject unknown render mode
    await assert.rejects(
      () => initProject({ dir: path.join(ws, 'bad-render'), template: 'fullstack', render: 'invalid', silent: true }),
      /unknown render mode/i,
    );

    const appModSrc = fs.readFileSync(path.join(targetDir, 'server', 'app.module.ts'), 'utf8');
    assert.ok(appModSrc.includes('WebAppModule.forRootAsync'));
    assert.ok(appModSrc.includes("mode: 'ssr'"));
    assert.ok(appModSrc.includes("from '../web/app.tsx'"));
    assert.ok(appModSrc.includes('OnApplicationBootstrap'));
    assert.ok(appModSrc.includes('OnApplicationShutdown'));

    const webAppSrc = fs.readFileSync(path.join(targetDir, 'web', 'app.tsx'), 'utf8');
    assert.ok(webAppSrc.includes('@Component()'));
    assert.ok(webAppSrc.includes('getSsrState'));
    assert.ok(webAppSrc.includes('onInit'));
    assert.ok(webAppSrc.includes('afterViewInit'));
    assert.ok(webAppSrc.includes('onDestroy'));

    const auditRes = auditProject({ dir: targetDir, silent: true });
    assert.equal(auditRes.ok, true, `Expected 0 audit violations, got: ${JSON.stringify(auditRes.violations)}`);

    const outDir = path.join(ws, 'ssr-dist');
    const built = await buildProject({
      dir: path.join(targetDir, 'web'),
      out: outDir,
      api: path.join(targetDir, 'server', 'main.ts'),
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
      fs.existsSync(path.join(outDir, 'server', '__external', 'web', 'app.js')),
      'Expected server-imported web/app.tsx to be AOT-compiled into dist/server/__external/web/app.js',
    );
  });

  it('supports `nulweld dev --api ... --ssr` live SSR proxy with dev HMR injection', async () => {
    const dev = await startDevServer({
      dir: path.join(REPO_ROOT, 'demo-fullstack', 'web'),
      port: 0,
      api: path.join(REPO_ROOT, 'demo-fullstack', 'server', 'main.ts'),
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
      assert.ok(html.includes('window.__NULWELD_SSR_STATE__='), 'Expected SSR state script');
      assert.ok(html.includes('/__nulweld_hmr'), 'Expected dev HMR script injected into SSR HTML');

      // Browser .tsx asset still served & compiled by dev server
      const tsxRes = await fetch(`${dev.url}/app.tsx`);
      assert.equal(tsxRes.status, 200);
      const js = await tsxRes.text();
      assert.ok(js.includes('FullstackApp'));

      // Extensionless non-HTML Accept: application/json, */* must NOT be hijacked by SSR proxy
      const jsonAcceptRes = await fetch(`${dev.url}/nonexistent-endpoint`, {
        headers: { Accept: 'application/json, */*' },
      });
      const jsonBody = await jsonAcceptRes.text();
      assert.equal(jsonBody.includes('window.__NULWELD_SSR_STATE__='), false);
    } finally {
      await dev.close();
    }
  });

  it('boots compiled dist/server/main.js from fullstack SSR build --api, serves SSR + API, blocks /server/* and ssr-manifest.json, and uses parsed.ok in web/app.tsx', async () => {
    // Place temp project inside REPO_ROOT so monorepo bare-import rewriting resolves @nulweld/* without node_modules
    const ws = fs.mkdtempSync(path.join(REPO_ROOT, '.verify-init-ssr-prod-'));
    tempDirs.push(ws);
    const targetDir = path.join(ws, 'tasks-prod-ssr');
    const outDir = path.join(ws, 'dist');

    await initProject({
      dir: targetDir,
      template: 'fullstack',
      render: 'ssr',
      silent: true,
    });

    // Verify EH1 fix: scaffolded web/app.tsx uses parsed.ok (never parsed.success)
    const webAppSrc = fs.readFileSync(path.join(targetDir, 'web', 'app.tsx'), 'utf8');
    assert.ok(webAppSrc.includes('if (!parsed.ok)'), 'Scaffolded web/app.tsx must check parsed.ok');
    assert.equal(webAppSrc.includes('parsed.success'), false, 'Scaffolded web/app.tsx must not use parsed.success');

    const built = await buildProject({
      dir: path.join(targetDir, 'web'),
      out: outDir,
      api: path.join(targetDir, 'server', 'main.ts'),
      workspaceRoot: REPO_ROOT,
      silent: true,
    });

    // Boot compiled plain-JS dist/server/app.module.js directly (zero TS / zero register hook)
    const appModPath = path.join(outDir, 'server', 'app.module.js');
    const mod = await import(`${pathToFileURL(appModPath).href}?t=${Date.now()}`);
    const app = await mod.createFullstackApp({ database: ':memory:', accessLog: false, shutdownHooks: false });
    try {
      // 1. Live SSR on /
      const homeRes = await app.fetch('/');
      assert.equal(homeRes.status, 200);
      const homeHtml = await homeRes.text();
      assert.ok(homeHtml.includes('window.__NULWELD_SSR_STATE__='), 'Compiled server must render SSR state');

      // 2. API CRUD works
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

      // 3. C1 security check: compiled server code & ssr-manifest.json MUST NEVER be served!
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
      // Traversal attempt from client/ into ../server/main.js must return 403/404
      const travRes = await app.fetch('/../server/main.js');
      assert.ok(travRes.status === 403 || travRes.status === 404);
    } finally {
      await app.close();
    }

    assert.ok(built.clientOutDir.endsWith('client'));
  });

  it('handles standalone build --api portable decorator imports, init EOF abort, and --render flag validation', async () => {
    // 1. Standalone project outside monorepo emits bare '@nulweld/server/decorators' (not host-relative path)
    const ws = makeTempDir('init-standalone-dec-');
    const targetDir = path.join(ws, 'standalone-app');
    await initProject({ dir: targetDir, template: 'fullstack', render: 'spa', silent: true });
    const outDir = path.join(ws, 'dist');
    await buildProject({
      dir: path.join(targetDir, 'web'),
      out: outDir,
      api: path.join(targetDir, 'server', 'main.ts'),
      silent: true,
    });
    const compiledAppMod = fs.readFileSync(path.join(outDir, 'server', 'app.module.js'), 'utf8');
    assert.ok(
      compiledAppMod.includes("from \"@nulweld/server/decorators\"") || compiledAppMod.includes("from '@nulweld/server/decorators'"),
      'Standalone build must emit portable @nulweld/server/decorators import',
    );
    assert.equal(compiledAppMod.includes('packages/server/decorators.js'), false);

    // 2. promptInitOptions rejects cleanly on premature EOF instead of scaffolding defaults
    const eofInput = new PassThrough();
    const eofOutput = new PassThrough();
    const promptPromise = promptInitOptions({ input: eofInput, output: eofOutput });
    eofInput.end();
    await assert.rejects(() => promptPromise, /cancelled/i);

    // 3. --template frontend --render ssr is rejected
    await assert.rejects(
      () => initProject({ dir: path.join(ws, 'fe-bad-render'), template: 'frontend', render: 'ssr', silent: true }),
      /only supported with "--template fullstack"/i,
    );

    // 4. CLI subprocess with --render ssr (without --template) infers fullstack
    const inferredTarget = path.join(ws, 'inferred-ssr');
    const inferredRun = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'init', inferredTarget, '--render', 'ssr', '--yes'],
      { encoding: 'utf8' },
    );
    assert.equal(inferredRun.status, 0, `Expected exit 0, stderr: ${inferredRun.stderr}`);
    assert.equal(fs.existsSync(path.join(inferredTarget, 'server', 'app.module.ts')), true);
  });
});
