import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildProject } from '../../packages/cli/lib/builder.mjs';
import { createWorkspaceWatcher, startDevServer } from '../../packages/cli/lib/dev-server.mjs';
import { auditProject } from '../../packages/cli/lib/audit.mjs';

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
});
