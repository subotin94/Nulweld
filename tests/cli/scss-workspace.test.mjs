import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildProject } from '../../packages/cli/lib/builder.mjs';
import { createWorkspaceWatcher, startDevServer } from '../../packages/cli/lib/dev-server.mjs';
import { auditProject } from '../../packages/cli/lib/audit.mjs';
import { buildScssCompileOptions, loadWorkspace, resolveProjectTarget } from '../../packages/cli/lib/workspace.mjs';
import { buildProjectGraph } from '../../packages/cli/lib/graph.mjs';
import { checkWorkspaceBoundaries } from '../../packages/cli/lib/boundaries.mjs';
import { computeTaskHash } from '../../packages/cli/lib/cache.mjs';
import { formatCodeFrame, parseErrorLocation } from '../../packages/cli/lib/terminal.mjs';

function makeTempDir(prefix = 'nulweld-scss-ws-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function createFantasyWorkspace(baseDir) {
  const wsDir = path.join(baseDir, 'ws');
  const outsideDir = path.join(baseDir, 'outside');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  writeFile(path.join(outsideDir, 'secret.scss'), '$leaked: #ff00ff;\n.leaked { color: $leaked; }\n');

  writeFile(
    path.join(wsDir, 'nulweld.json'),
    JSON.stringify(
      {
        name: 'fantasy-ws',
        imports: {
          '@projectl/fantasy-styles/': '/libs/resolve-fantasy-ui/styles/',
        },
        workspace: {
          version: 1,
          scope: 'projectl',
          layout: {
            appsDir: 'apps',
            libsDir: 'libs',
            packagesDir: 'packages',
            distDir: 'dist',
          },
          boundaries: {
            enforce: true,
          },
        },
      },
      null,
      2,
    ),
  );

  // Browser UI library with `rf-theme()` + `sass:map`
  writeFile(
    path.join(wsDir, 'libs', 'resolve-fantasy-ui', 'project.json'),
    JSON.stringify(
      {
        name: 'resolve-fantasy-ui',
        projectType: 'library',
        runtime: 'browser',
        importPath: '@projectl/fantasy-ui',
        sourceRoot: 'libs/resolve-fantasy-ui',
        entry: 'libs/resolve-fantasy-ui/index.ts',
        tags: ['type:lib', 'runtime:browser', 'scope:ui'],
      },
      null,
      2,
    ),
  );
  writeFile(
    path.join(wsDir, 'libs', 'resolve-fantasy-ui', 'index.ts'),
    'export const UI_VERSION = "1.0.0";\n',
  );
  writeFile(
    path.join(wsDir, 'libs', 'resolve-fantasy-ui', 'styles', '_theme.scss'),
    `@use 'sass:map';

$rf-tokens: (
  'bg-canvas': #0a0809,
  'text-primary': #efe6d5,
  'accent-gold-bright': #f4ca6c,
  'border-warm': #755b38,
);

@function rf-theme($token) {
  @if not map.has-key($rf-tokens, $token) {
    @error "Unknown resolve-fantasy-ui token: #{$token}";
  }
  @return var(--rf-#{$token}, map.get($rf-tokens, $token));
}

@mixin rf-install-theme() {
  :root {
    @each $key, $value in $rf-tokens {
      --rf-#{$key}: #{$value};
    }
  }
}
`,
  );
  writeFile(
    path.join(wsDir, 'libs', 'resolve-fantasy-ui', 'styles', '_all.scss'),
    `@use './theme' as *;

@include rf-install-theme();

.rf-btn {
  --rf-btn-border: #{rf-theme('border-warm')};
  color: rf-theme('text-primary');
  background: color-mix(in srgb, #{rf-theme('accent-gold-bright')} 30%, transparent);
}
`,
  );

  // Node-only library (must NEVER be importable by browser SCSS)
  writeFile(
    path.join(wsDir, 'libs', 'node-secret', 'project.json'),
    JSON.stringify(
      {
        name: 'node-secret',
        projectType: 'library',
        runtime: 'node',
        importPath: '@projectl/node-secret',
        sourceRoot: 'libs/node-secret',
        entry: 'libs/node-secret/index.ts',
        tags: ['type:lib', 'runtime:node', 'scope:server'],
      },
      null,
      2,
    ),
  );
  writeFile(path.join(wsDir, 'libs', 'node-secret', 'index.ts'), 'export const SECRET = 1;\n');
  writeFile(path.join(wsDir, 'libs', 'node-secret', '_secret.scss'), '.node-leak { color: red; }\n');

  // Frontend app consuming workspace lib SCSS via importPath + relative path
  writeFile(
    path.join(wsDir, 'apps', 'website', 'project.json'),
    JSON.stringify(
      {
        name: 'website',
        projectType: 'application',
        runtime: 'browser',
        sourceRoot: 'apps/website',
        tags: ['type:app', 'runtime:browser', 'scope:web'],
      },
      null,
      2,
    ),
  );
  writeFile(
    path.join(wsDir, 'apps', 'website', 'index.html'),
    `<!DOCTYPE html>
<html>
<head>
  <link rel="stylesheet" href="/styles.scss">
</head>
<body>
  <div id="app"></div>
  <script type="module" src="/main.ts"></script>
</body>
</html>
`,
  );
  writeFile(
    path.join(wsDir, 'apps', 'website', 'main.ts'),
    `import { UI_VERSION } from '@projectl/fantasy-ui';\nconsole.log(UI_VERSION);\n`,
  );
  writeFile(
    path.join(wsDir, 'apps', 'website', 'styles.scss'),
    `@use '@projectl/fantasy-ui/styles/theme' as *;
@use '@projectl/fantasy-ui/styles/all';

.pl-hero {
  background-color: rf-theme('bg-canvas');
  color: rf-theme('text-primary');
  box-shadow: 0 0 24px color-mix(in srgb, #{rf-theme('accent-gold-bright')} 25%, transparent);
}
`,
  );

  return { wsDir, outsideDir };
}

describe('Workspace SCSS resolution in builder.mjs & dev-server.mjs (with strict containment)', () => {
  it('buildProject compiles workspace lib SCSS via importPath alias, nulweld.json alias, and workspace-relative paths', async (t) => {
    const baseDir = makeTempDir('nulweld-scss-build-');
    t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
    const { wsDir } = createFantasyWorkspace(baseDir);

    // 1. Build with `@projectl/fantasy-ui/styles/*` (project.json importPath) -> passes audit + build!
    const auditRes = auditProject({ dir: wsDir, silent: true });
    assert.equal(
      auditRes.violations.filter((v) => v.type.startsWith('boundary_')).length,
      0,
      `Expected 0 boundary violations, got: ${JSON.stringify(auditRes.violations)}`,
    );

    const outDir1 = path.join(wsDir, 'dist', 'build-alias');
    const build1 = await buildProject({
      dir: path.join(wsDir, 'apps', 'website'),
      out: outDir1,
      workspaceRoot: wsDir,
      silent: true,
    });
    const cssAsset1 = Object.values(build1.manifest).find((p) => p.endsWith('.css'));
    assert.ok(cssAsset1, 'Expected compiled CSS asset in build output');
    const css1 = fs.readFileSync(path.join(outDir1, cssAsset1.replace(/^\/+/, '')), 'utf8');
    assert.match(css1, /--rf-bg-canvas:\s*#0a0809;/);
    assert.match(css1, /--rf-btn-border:\s*var\(--rf-border-warm, #755b38\);/);
    assert.match(css1, /color-mix\(in srgb, var\(--rf-accent-gold-bright, #f4ca6c\) 30%, transparent\)/);
    assert.match(css1, /\.pl-hero\s*\{[\s\S]*?background-color:\s*var\(--rf-bg-canvas, #0a0809\);/);
    assert.ok(!css1.includes('rf-theme('));

    // 2. Also compiles via explicit `nulweld.json` `imports` prefix (`@projectl/fantasy-styles/theme`)
    //    AND via workspace-relative path (`../../libs/resolve-fantasy-ui/styles/all`)
    writeFile(
      path.join(wsDir, 'apps', 'website', 'styles.scss'),
      `@use '@projectl/fantasy-styles/theme' as *;
@use '../../libs/resolve-fantasy-ui/styles/all';

.pl-rel {
  color: rf-theme('accent-gold-bright');
}
`,
    );
    const outDir2 = path.join(wsDir, 'dist', 'build-rel');
    const build2 = await buildProject({
      dir: path.join(wsDir, 'apps', 'website'),
      out: outDir2,
      workspaceRoot: wsDir,
      silent: true,
    });
    const cssAsset2 = Object.values(build2.manifest).find((p) => p.endsWith('.css'));
    assert.ok(cssAsset2, 'Expected compiled CSS asset in second build output');
    const css2 = fs.readFileSync(path.join(outDir2, cssAsset2.replace(/^\/+/, '')), 'utf8');
    assert.match(css2, /\.pl-rel\s*\{\s*color:\s*var\(--rf-accent-gold-bright, #f4ca6c\);\s*\}/);
    assert.match(css2, /\.rf-btn\s*\{/);
  });

  it('startDevServer + createWorkspaceWatcher serve workspace lib SCSS and hot-swap CSS when lib partial changes', async (t) => {
    const baseDir = makeTempDir('nulweld-scss-dev-');
    t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
    const { wsDir } = createFantasyWorkspace(baseDir);

    const dev = await startDevServer({
      dir: path.join(wsDir, 'apps', 'website'),
      port: 0,
      workspaceRoot: wsDir,
      managedWatch: true,
      silent: true,
    });
    t.after(() => dev.close());

    /** @type {string[][]} */
    const broadcastedCssTargets = [];
    const origBroadcastCss = dev.broadcastCss;
    dev.broadcastCss = (files, meta) => {
      broadcastedCssTargets.push(files);
      return origBroadcastCss(files, meta);
    };

    /** @type {any[]} */
    const events = [];
    const watcher = createWorkspaceWatcher({
      workspaceRoot: wsDir,
      frontends: [dev],
      silent: true,
      onEvent: (ev) => events.push(ev),
    });
    t.after(() => watcher.close());

    // Initial fetch compiles workspace lib SCSS cleanly
    const res1 = await fetch(`${dev.url}/styles.scss`);
    assert.equal(res1.status, 200);
    const body1 = await res1.text();
    assert.match(body1, /--rf-accent-gold-bright:\s*#f4ca6c;/);
    assert.match(body1, /color-mix\(in srgb, var\(--rf-accent-gold-bright, #f4ca6c\) 25%, transparent\)/);

    // Edit `_theme.scss` inside `libs/resolve-fantasy-ui/styles/` -> watcher recompiles `/styles.scss` & emits CSS hot-swap!
    const themePath = path.join(wsDir, 'libs', 'resolve-fantasy-ui', 'styles', '_theme.scss');
    const updatedTheme = fs.readFileSync(themePath, 'utf8').replace('#f4ca6c', '#ffd700');
    fs.writeFileSync(themePath, updatedTheme, 'utf8');

    await watcher.handleFiles([themePath]);

    const cssEv = events.find((e) => e.type === 'css');
    assert.ok(cssEv, `Expected CSS hot-swap event, got: ${JSON.stringify(events)}`);
    assert.ok(
      broadcastedCssTargets.some((targets) => targets.includes('/styles.scss')),
      `Expected /styles.scss in CSS hot-swap broadcast targets, got: ${JSON.stringify(broadcastedCssTargets)}`,
    );

    const res2 = await fetch(`${dev.url}/styles.scss`);
    assert.equal(res2.status, 200);
    const body2 = await res2.text();
    assert.match(body2, /--rf-accent-gold-bright:\s*#ffd700;/);
    assert.match(body2, /color-mix\(in srgb, var\(--rf-accent-gold-bright, #ffd700\) 25%, transparent\)/);
  });

  it('SECURITY: blocks workspace escape (relative .., alias .., symlink/junction escape) and Node-only workspace libs in both buildProject and startDevServer', async (t) => {
    const baseDir = makeTempDir('nulweld-scss-sec-');
    t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
    const { wsDir, outsideDir } = createFantasyWorkspace(baseDir);

    // Create a junction/dir symlink inside `libs/resolve-fantasy-ui/styles/` escaping to `outsideDir`
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(
      outsideDir,
      path.join(wsDir, 'libs', 'resolve-fantasy-ui', 'styles', 'escaped-link'),
      linkType,
    );

    const appScss = path.join(wsDir, 'apps', 'website', 'styles.scss');
    const blockedCases = [
      {
        label: 'relative traversal escaping workspaceRoot',
        code: `@use '../../../outside/secret';\n.x { color: secret.$leaked; }\n`,
        pattern: /path traversal blocked/i,
      },
      {
        label: 'alias traversal escaping workspaceRoot',
        code: `@use '@projectl/fantasy-ui/../../../outside/secret';\n.x { color: secret.$leaked; }\n`,
        pattern: /path traversal blocked/i,
      },
      {
        label: 'alias traversal escaping into sibling lib',
        code: `@use '@projectl/fantasy-ui/../node-secret/secret';\n`,
        pattern: /path traversal blocked/i,
      },
      {
        label: 'symlink/junction escape inside workspace lib',
        code: `@use '@projectl/fantasy-ui/styles/escaped-link/secret';\n.x { color: secret.$leaked; }\n`,
        pattern: /path traversal blocked/i,
      },
      {
        label: 'Node-only workspace library import via relative path',
        code: `@use '../../libs/node-secret/secret';\n`,
        pattern: /Node-only workspace project "node-secret"/i,
      },
    ];

    // 1. Verify buildProject rejects every attack vector
    for (const tc of blockedCases) {
      writeFile(appScss, tc.code);
      await assert.rejects(
        () =>
          buildProject({
            dir: path.join(wsDir, 'apps', 'website'),
            out: path.join(wsDir, 'dist', 'sec-out'),
            workspaceRoot: wsDir,
            silent: true,
          }),
        tc.pattern,
        `buildProject must block ${tc.label}`,
      );
    }

    // 2. Verify startDevServer rejects every attack vector (500 compile error, never leaking secret.scss)
    const dev = await startDevServer({
      dir: path.join(wsDir, 'apps', 'website'),
      port: 0,
      workspaceRoot: wsDir,
      managedWatch: true,
      silent: true,
    });
    t.after(() => dev.close());

    for (const tc of blockedCases) {
      writeFile(appScss, tc.code);
      dev.invalidateFile(appScss);
      const res = await fetch(`${dev.url}/styles.scss`);
      const text = await res.text();
      assert.notEqual(res.status, 200, `startDevServer must reject ${tc.label}`);
      assert.ok(!text.includes('#ff00ff'), `Must never leak outside secret for ${tc.label}`);
      assert.ok(!text.includes('.node-leak'), `Must never leak node-only lib for ${tc.label}`);
    }
  });

  it('H-2: graph, boundaries, cache, and audit catch nulweld.json aliases, multiline @import, intra-workspace SCSS junctions, and multi-item external @import URLs', (t) => {
    const baseDir = makeTempDir('nulweld-h2-');
    t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
    const { wsDir } = createFantasyWorkspace(baseDir);

    // Add a second app (`apps/other`) to test intra-workspace junction & config alias app->app boundaries
    writeFile(
      path.join(wsDir, 'apps', 'other', 'project.json'),
      JSON.stringify({ name: 'other', projectType: 'application', runtime: 'browser' }, null, 2),
    );
    writeFile(path.join(wsDir, 'apps', 'other', '_other.scss'), '.other { color: blue; }\n');
    writeFile(path.join(wsDir, 'apps', 'other', 'secret.ts'), 'export const OTHER = 1;\n');

    // Add nulweld.json aliases targeting `/libs/node-secret/`, `/apps/other/`, and `/libs/resolve-fantasy-ui/styles/`
    const cfgPath = path.join(wsDir, 'nulweld.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.imports = {
      ...cfg.imports,
      '@secret-exact': '/libs/node-secret/index.ts',
      '@secret-ns/': '/libs/node-secret/',
      '@other-app/': '/apps/other/',
    };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

    // 1. Cache invalidation when a nulweld.json `/libs/*` alias target changes (via graph edge + cache cfgImports)
    writeFile(
      path.join(wsDir, 'apps', 'website', 'styles.scss'),
      `@use '@projectl/fantasy-styles/theme' as *;\n.h2 { color: rf-theme('bg-canvas'); }\n`,
    );
    writeFile(path.join(wsDir, 'apps', 'website', 'main.ts'), 'export const X = 1;\n');
    let ws = loadWorkspace(wsDir, { rootDir: wsDir });
    let graph = buildProjectGraph(ws);
    assert.equal(
      graph.dependencies.website.has('resolve-fantasy-ui'),
      true,
      'nulweld.json alias `@projectl/fantasy-styles/theme` in SCSS must emit graph edge website -> resolve-fantasy-ui',
    );
    const webBuildTarget = resolveProjectTarget(ws, 'website', 'build').target;
    const hashBefore = computeTaskHash(ws, graph, {
      projectName: 'website',
      targetName: 'build',
      target: webBuildTarget,
    });
    const themeFile = path.join(wsDir, 'libs', 'resolve-fantasy-ui', 'styles', '_theme.scss');
    fs.writeFileSync(themeFile, fs.readFileSync(themeFile, 'utf8') + '\n// h2-cache-bump\n', 'utf8');
    const hashAfter = computeTaskHash(ws, graph, {
      projectName: 'website',
      targetName: 'build',
      target: webBuildTarget,
    });
    assert.notEqual(hashBefore, hashAfter, 'computeTaskHash must invalidate when nulweld.json aliased lib changes');

    // 2. JS/TS + SCSS imports via nulweld.json alias to Node-only lib & another app
    writeFile(
      path.join(wsDir, 'apps', 'website', 'alias-leak.ts'),
      `import { SECRET } from '@secret-exact';\nimport { OTHER } from '@other-app/secret';\nexport const A = [SECRET, OTHER];\n`,
    );
    writeFile(path.join(wsDir, 'apps', 'website', '_local.scss'), '.local { display: block; }\n');
    writeFile(
      path.join(wsDir, 'apps', 'website', 'multiline-leak.scss'),
      `@import './local',\n  '@secret-ns/secret',\n  '@projectl/node-secret/secret';\n`,
    );

    // 3. Intra-workspace junction `apps/website/junc -> apps/other` imported via relative & bare relative SCSS paths
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(
      path.join(wsDir, 'apps', 'other'),
      path.join(wsDir, 'apps', 'website', 'junc'),
      linkType,
    );
    writeFile(
      path.join(wsDir, 'apps', 'website', 'junc-leak.scss'),
      `@use './junc/other';\n@use 'junc/nonexistent-partial';\n`,
    );

    // 4. Multi-item external @import URLs (single-line and multiline)
    writeFile(
      path.join(wsDir, 'apps', 'website', 'ext-import.scss'),
      `@import './local', 'https://evil.cdn.example/leak.css';\n@import './local',\n  url(https://evil.cdn.example/multiline.css);\n`,
    );

    ws = loadWorkspace(wsDir, { rootDir: wsDir });
    graph = buildProjectGraph(ws);
    const bounds = checkWorkspaceBoundaries(ws, { graph });
    assert.equal(bounds.ok, false);
    assert.ok(
      bounds.violations.some((v) => v.file.endsWith('alias-leak.ts') && v.type === 'boundary_runtime_mismatch' && v.targetProject === 'node-secret'),
      `Expected boundary_runtime_mismatch for JS @secret-exact alias, got: ${JSON.stringify(bounds.violations)}`,
    );
    assert.ok(
      bounds.violations.some((v) => v.file.endsWith('alias-leak.ts') && v.type === 'boundary_app_to_app' && v.targetProject === 'other'),
      `Expected boundary_app_to_app for JS @other-app alias, got: ${JSON.stringify(bounds.violations)}`,
    );
    assert.ok(
      bounds.violations.some((v) => v.file.endsWith('multiline-leak.scss') && v.specifier === '@secret-ns/secret' && v.targetProject === 'node-secret'),
      `Expected multiline @import @secret-ns/secret violation, got: ${JSON.stringify(bounds.violations)}`,
    );
    assert.ok(
      bounds.violations.some((v) => v.file.endsWith('multiline-leak.scss') && v.specifier === '@projectl/node-secret/secret' && v.targetProject === 'node-secret'),
      `Expected multiline @import @projectl/node-secret/secret violation, got: ${JSON.stringify(bounds.violations)}`,
    );
    assert.ok(
      bounds.violations.some((v) => v.file.endsWith('junc-leak.scss') && v.specifier === './junc/other' && v.type === 'boundary_app_to_app' && v.targetProject === 'other'),
      `Expected intra-workspace SCSS junction ./junc/other violation, got: ${JSON.stringify(bounds.violations)}`,
    );
    assert.ok(
      bounds.violations.some((v) => v.file.endsWith('junc-leak.scss') && v.specifier === 'junc/nonexistent-partial' && v.type === 'boundary_app_to_app' && v.targetProject === 'other'),
      `Expected bare relative SCSS junction with nearest-ancestor realpath violation, got: ${JSON.stringify(bounds.violations)}`,
    );

    const auditRes = auditProject({ dir: wsDir, silent: true });
    assert.ok(
      auditRes.violations.some((v) => v.file.endsWith('ext-import.scss') && v.type === 'external_cdn_asset' && v.specifier === 'https://evil.cdn.example/leak.css'),
      `Expected multi-item external @import violation, got: ${JSON.stringify(auditRes.violations)}`,
    );
    assert.ok(
      auditRes.violations.some((v) => v.file.endsWith('ext-import.scss') && v.type === 'external_cdn_asset' && v.specifier === 'https://evil.cdn.example/multiline.css'),
      `Expected multiline multi-item external @import url(...) violation, got: ${JSON.stringify(auditRes.violations)}`,
    );
  });

  it('H-5: buildScssCompileOptions fails closed on broken manifests, rejects Node-only /packages/* & narrows external allowedAliasRoots, and blocks dotfiles in non-workspace repos', async (t) => {
    const baseDir = makeTempDir('nulweld-h5-');
    t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

    // 1. Broken workspace manifest (`workspaceLoadFailed: true`) fails closed in buildProject & startDevServer
    const brokenBase = path.join(baseDir, 'broken');
    const { wsDir } = createFantasyWorkspace(brokenBase);
    writeFile(path.join(wsDir, 'libs', 'node-secret', 'project.json'), '{ INVALID JSON');
    writeFile(
      path.join(wsDir, 'apps', 'website', 'styles.scss'),
      `@use '../../libs/node-secret/secret';\n`,
    );
    await assert.rejects(
      () =>
        buildProject({
          dir: path.join(wsDir, 'apps', 'website'),
          out: path.join(wsDir, 'dist', 'broken-out'),
          workspaceRoot: wsDir,
          silent: true,
        }),
      /path traversal blocked|escapes/i,
      'buildProject must fail closed to appDir when workspace manifest fails to load',
    );
    const brokenDev = await startDevServer({
      dir: path.join(wsDir, 'apps', 'website'),
      port: 0,
      workspaceRoot: wsDir,
      managedWatch: true,
      silent: true,
    });
    t.after(() => brokenDev.close());
    const brokenRes = await fetch(`${brokenDev.url}/styles.scss`);
    assert.notEqual(brokenRes.status, 200, 'startDevServer must fail closed when workspace manifest is broken');
    assert.ok(!(await brokenRes.text()).includes('.node-leak'));

    // 2. External `/packages/*` narrows allowedAliasRoots & rejects Node-only packages
    const extPkgDir = path.join(baseDir, 'ext-packages');
    writeFile(path.join(extPkgDir, 'styles', 'tokens.css'), ':root { --ok: 1; }\n');
    writeFile(path.join(extPkgDir, 'styles', '.hidden.scss'), '.dot { color: red; }\n');
    writeFile(path.join(extPkgDir, 'server', 'secret.scss'), '.srv { color: red; }\n');
    writeFile(path.join(extPkgDir, 'orm', 'secret.scss'), '.orm { color: red; }\n');
    writeFile(path.join(extPkgDir, 'cli', 'secret.scss'), '.cli { color: red; }\n');
    writeFile(path.join(extPkgDir, 'devtools', 'server.scss'), '.dt { color: red; }\n');
    writeFile(path.join(extPkgDir, 'admin', 'server.scss'), '.adm { color: red; }\n');
    writeFile(path.join(extPkgDir, 'admin', 'client', 'ui.scss'), '.adm-ui { color: green; }\n');

    const standaloneApp = path.join(baseDir, 'standalone');
    writeFile(path.join(standaloneApp, 'styles.scss'), 'body { color: black; }\n');
    writeFile(path.join(standaloneApp, '.secret.scss'), '.hidden { color: red; }\n');

    const opts = buildScssCompileOptions({
      filePath: path.join(standaloneApp, 'styles.scss'),
      mountRoot: standaloneApp,
      workspaceRoot: standaloneApp,
      workspace: null,
      appDir: standaloneApp,
      packagesDir: extPkgDir,
      imports: {
        '@nulweld/styles/': '/packages/styles/',
        '@nulweld/styles-tok': '/packages/styles/tokens.css',
        '@nulweld/server/': '/packages/server/',
        '@nulweld/orm/': '/packages/orm/',
        '@nulweld/cli/': '/packages/cli/',
        '@nulweld/devtools/': '/packages/devtools/',
        '@nulweld/admin/': '/packages/admin/',
        '@nulweld/admin-client/': '/packages/admin/client/',
      },
    });
    assert.ok(opts.aliases['@nulweld/styles/'], 'Browser /packages/styles/ alias must be allowed');
    assert.ok(opts.aliases['@nulweld/styles-tok'], 'Browser /packages/styles/tokens.css alias must be allowed');
    assert.ok(opts.aliases['@nulweld/admin-client/'], 'Browser /packages/admin/client/ alias must be allowed');
    assert.equal(opts.aliases['@nulweld/server/'], undefined, '/packages/server/ must be rejected');
    assert.equal(opts.aliases['@nulweld/orm/'], undefined, '/packages/orm/ must be rejected');
    assert.equal(opts.aliases['@nulweld/cli/'], undefined, '/packages/cli/ must be rejected');
    assert.equal(opts.aliases['@nulweld/devtools/'], undefined, '/packages/devtools/ outside client/ must be rejected');
    assert.equal(opts.aliases['@nulweld/admin/'], undefined, '/packages/admin/ outside client/ must be rejected');
    assert.equal(
      opts.allowedAliasRoots.some((r) => path.resolve(r).toLowerCase() === path.resolve(extPkgDir).toLowerCase()),
      false,
      'allowedAliasRoots must NEVER widen to entire external packagesDir',
    );
    assert.ok(
      opts.allowedAliasRoots.some((r) => path.resolve(r).toLowerCase() === path.resolve(extPkgDir, 'styles').toLowerCase()),
      'allowedAliasRoots must narrow to packages/styles',
    );
    assert.equal(typeof opts.validateTarget, 'function', 'validateTarget must ALWAYS be attached even in non-workspace repos');

    // 3. validateTarget rejects hidden dotfiles in BOTH standalone root and external alias root
    assert.throws(
      () => opts.validateTarget(fs.realpathSync(path.join(standaloneApp, '.secret.scss')), './.secret.scss'),
      /hidden path/i,
    );
    assert.throws(
      () => opts.validateTarget(fs.realpathSync(path.join(extPkgDir, 'styles', '.hidden.scss')), '@nulweld/styles/.hidden.scss'),
      /hidden path/i,
    );
    assert.throws(
      () => opts.validateTarget(fs.realpathSync(path.join(extPkgDir, 'server', 'secret.scss')), '../server/secret.scss'),
      /escapes allowed root|Node-only package/i,
    );

    // End-to-end non-workspace buildProject blocks hidden dotfile import
    writeFile(path.join(standaloneApp, 'index.html'), '<link rel="stylesheet" href="/styles.scss">');
    writeFile(path.join(standaloneApp, 'styles.scss'), `@use './.secret';\n`);
    await assert.rejects(
      () =>
        buildProject({
          dir: standaloneApp,
          out: path.join(baseDir, 'standalone-dist'),
          workspaceRoot: standaloneApp,
          silent: true,
        }),
      /hidden path/i,
      'Non-workspace buildProject must block hidden dotfile SCSS imports',
    );
  });

  it('M-1 (terminal.mjs): parseErrorLocation prefers structured err.file & trailing `in <file>`, and formatCodeFrame blocks hidden/sensitive files', (t) => {
    const tmpDir = makeTempDir('nulweld-m1-term-');
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const realScss = path.join(tmpDir, 'styles.scss');
    const hiddenJson = path.join(tmpDir, '.secret.json');
    const envFile = path.join(tmpDir, '.env');
    writeFile(realScss, 'body {\n  @error "fake .secret.json:1:1";\n}\n');
    writeFile(hiddenJson, '{"apiKey": "TOP_SECRET_DOTFILE_VALUE"}\n');
    writeFile(envFile, 'JWT_SECRET=SUPER_SECRET_ENV\n');

    // 1. Structured err.file/line/column takes precedence over spoofed path in err.message
    const structuredErr = Object.assign(
      new Error(`SCSS @error: see ${hiddenJson}:1:1 in ${realScss}:2:3`),
      { file: realScss, line: 2, column: 3 },
    );
    const loc1 = parseErrorLocation(structuredErr, realScss);
    assert.equal(path.resolve(loc1.file), path.resolve(realScss));
    assert.equal(loc1.line, 2);
    assert.equal(loc1.column, 3);

    // 2. Without err.file, trailing `in <path>:<line>:<col>` wins over earlier spoofed path in message
    const trailingErr = new Error(`SCSS @error: see ${hiddenJson}:1:1 in ${realScss}:2:3`);
    const loc2 = parseErrorLocation(trailingErr, realScss);
    assert.equal(path.resolve(loc2.file), path.resolve(realScss));
    assert.equal(loc2.line, 2);
    assert.equal(loc2.column, 3);

    // 3. Even if an error directly targets a hidden or sensitive file inside rootDir, formatCodeFrame refuses to read it
    const directHiddenErr = new Error(`Parse error in ${hiddenJson}:1:1`);
    const hiddenFrame = formatCodeFrame(directHiddenErr, {
      filePath: realScss,
      rootDir: tmpDir,
      colors: false,
    });
    assert.equal(hiddenFrame.structured.frame.length, 0);
    assert.equal(hiddenFrame.formatted.includes('TOP_SECRET_DOTFILE_VALUE'), false);

    // 4. Symlink inside rootDir pointing to hidden `.env` inside rootDir is also blocked
    const symToHidden = path.join(tmpDir, 'innocent.json');
    let symOk = false;
    try {
      fs.symlinkSync(envFile, symToHidden, 'file');
      symOk = true;
    } catch {}
    if (symOk) {
      const symFrame = formatCodeFrame(new Error(`Parse error in ${symToHidden}:1:1`), {
        filePath: realScss,
        rootDir: tmpDir,
        colors: false,
      });
      assert.equal(symFrame.structured.frame.length, 0);
      assert.equal(symFrame.formatted.includes('SUPER_SECRET_ENV'), false);
    }
  });

  it('M-6: createWorkspaceWatcher resolves SCSS /vendor/ aliases, tracks non-underscore .scss dependents, and clears stuck libs/ partial error overlays', async (t) => {
    const baseDir = makeTempDir('nulweld-m6-');
    t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
    const { wsDir } = createFantasyWorkspace(baseDir);

    // Add root vendor SCSS + non-underscore app SCSS dependency + broken libs/ partial at startup
    writeFile(path.join(wsDir, 'vendor', 'brand', '_vars.scss'), '$vendor-accent: #123456;\n');
    const cfgPath = path.join(wsDir, 'nulweld.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.imports['@vendor-brand/'] = '/vendor/brand/';
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

    const nonPartialDep = path.join(wsDir, 'apps', 'website', 'palette.scss');
    writeFile(nonPartialDep, '$local-tint: #abcdef;\n');

    const libPartial = path.join(wsDir, 'libs', 'resolve-fantasy-ui', 'styles', '_theme.scss');
    const goodTheme = fs.readFileSync(libPartial, 'utf8');
    // Start with a compile error in the libs/ partial BEFORE watcher starts (so primeScssDependencyMap fails!)
    writeFile(libPartial, '@use "sass:map";\n@error "broken theme partial";\n');

    writeFile(
      path.join(wsDir, 'apps', 'website', 'styles.scss'),
      `@use '@vendor-brand/vars' as v;\n@use './palette' as p;\n@use '@projectl/fantasy-ui/styles/theme' as *;\n.box { color: v.$vendor-accent; background: p.$local-tint; border-color: rf-theme('bg-canvas'); }\n`,
    );

    const dev = await startDevServer({
      dir: path.join(wsDir, 'apps', 'website'),
      port: 0,
      workspaceRoot: wsDir,
      managedWatch: true,
      silent: true,
    });
    t.after(() => dev.close());

    /** @type {any[]} */
    const events = [];
    const watcher = createWorkspaceWatcher({
      workspaceRoot: wsDir,
      frontends: [dev],
      silent: true,
      onEvent: (ev) => events.push(ev),
    });
    t.after(() => watcher.close());

    // Trigger initial broken error overlay via HTTP fetch (dep-map has NO entry for `_theme.scss`!)
    const failRes = await fetch(`${dev.url}/styles.scss`);
    assert.notEqual(failRes.status, 200);
    assert.equal(dev.hasActiveErrors(), true, 'Broken libs/ partial must activate dev error overlay');

    // Fix the broken libs/ partial -> watcher must fallback-scan affected frontend styles.scss, resolve /vendor/ alias, and CLEAR error overlay!
    writeFile(libPartial, goodTheme);
    await watcher.handleFiles([libPartial]);
    assert.equal(dev.hasActiveErrors(), false, 'Fixing previously broken libs/ partial must clear stuck dev error overlay');
    const okRes = await fetch(`${dev.url}/styles.scss`);
    assert.equal(okRes.status, 200);
    const css1 = await okRes.text();
    assert.match(css1, /color:\s*#123456;/);
    assert.match(css1, /background:\s*#abcdef;/);

    // Edit non-underscore `palette.scss` -> watcher must invalidate & hot-swap dependent `styles.scss`!
    events.length = 0;
    writeFile(nonPartialDep, '$local-tint: #654321;\n');
    await watcher.handleFiles([nonPartialDep]);
    const cssEv = events.find((e) => e.type === 'css');
    assert.ok(cssEv, `Expected CSS hot-swap after editing non-underscore SCSS dep, got: ${JSON.stringify(events)}`);
    const okRes2 = await fetch(`${dev.url}/styles.scss`);
    assert.equal(okRes2.status, 200);
    assert.match(await okRes2.text(), /background:\s*#654321;/);
  });
});
