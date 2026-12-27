import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverNpmImports, resolveNpmRequest } from '../../packages/cli/npm-resolver.mjs';

/**
 * Create a temporary fixture directory with files written from a map,
 * returning `{ dir, cleanup }`. Zero `npm install` ever runs.
 */
function createFixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-npm-resolver-'));
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
  }
  return {
    dir,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('npm-resolver — zero-dep consumer node_modules ESM discovery & secure serving', () => {
  it('returns empty maps immediately when no node_modules/ directory exists (fast-path)', () => {
    const fx = createFixture({
      'package.json': { name: 'zero-dep-app', type: 'module', dependencies: {} },
    });
    try {
      const res = discoverNpmImports(fx.dir);
      assert.equal(Object.getPrototypeOf(res.imports), null);
      assert.equal(Object.getPrototypeOf(res.packageDirs), null);
      assert.deepEqual({ ...res.imports }, {});
      assert.deepEqual({ ...res.packageDirs }, {});
      assert.deepEqual(res.warnings, []);
    } finally {
      fx.cleanup();
    }
  });

  it('resolves unscoped and @scope/pkg dependencies with exports priority (browser > import > default) and static subpath exports', () => {
    const fx = createFixture({
      'package.json': {
        name: 'consumer-app',
        type: 'module',
        dependencies: {
          'tiny-date': '^1.0.0',
          '@acme/ui-icons': '^2.0.0',
          'mod-fallback': '^1.0.0',
          'esm-main': '^1.0.0',
        },
      },
      'node_modules/tiny-date/package.json': {
        name: 'tiny-date',
        version: '1.0.0',
        exports: {
          '.': {
            browser: './esm/browser.js',
            import: './esm/node.js',
            default: './cjs/index.cjs',
          },
          './format': {
            import: './esm/format.js',
            default: './cjs/format.cjs',
          },
          './styles.css': './dist/styles.css',
          './*': './esm/*.js',
        },
      },
      'node_modules/tiny-date/esm/browser.js': 'export const now = () => 1;\n',
      'node_modules/tiny-date/esm/node.js': 'export const now = () => 2;\n',
      'node_modules/tiny-date/esm/format.js': 'export const fmt = (d) => String(d);\n',
      'node_modules/tiny-date/dist/styles.css': '.date { color: blue; }\n',

      'node_modules/@acme/ui-icons/package.json': {
        name: '@acme/ui-icons',
        version: '2.0.0',
        exports: {
          import: './dist/index.mjs',
          default: './dist/fallback.js',
        },
      },
      'node_modules/@acme/ui-icons/dist/index.mjs': 'export const Check = () => "ok";\n',

      'node_modules/mod-fallback/package.json': {
        name: 'mod-fallback',
        version: '1.0.0',
        module: './es/index.js',
        main: './cjs/index.js',
      },
      'node_modules/mod-fallback/es/index.js': 'export const a = 1;\n',

      'node_modules/esm-main/package.json': {
        name: 'esm-main',
        version: '1.0.0',
        type: 'module',
        main: './src/entry.js',
      },
      'node_modules/esm-main/src/entry.js': 'export const b = 2;\n',
    });

    try {
      const res = discoverNpmImports(fx.dir);
      assert.deepEqual(res.warnings, []);
      assert.equal(res.imports['tiny-date'], '/__npm/tiny-date/esm/browser.js');
      assert.equal(res.imports['tiny-date/'], '/__npm/tiny-date/');
      assert.equal(res.imports['tiny-date/format'], '/__npm/tiny-date/esm/format.js');
      assert.equal(res.imports['tiny-date/styles.css'], '/__npm/tiny-date/dist/styles.css');
      assert.equal(res.imports['@acme/ui-icons'], '/__npm/@acme/ui-icons/dist/index.mjs');
      // @acme/ui-icons defines explicit `exports` without `./*`, so blanket prefix is NOT emitted
      assert.equal(res.imports['@acme/ui-icons/'], undefined);
      assert.equal(res.imports['mod-fallback'], '/__npm/mod-fallback/es/index.js');
      assert.equal(res.imports['mod-fallback/'], '/__npm/mod-fallback/');
      assert.equal(res.imports['esm-main'], '/__npm/esm-main/src/entry.js');
      assert.equal(res.imports['esm-main/'], '/__npm/esm-main/');

      // Verify resolveNpmRequest works for both unscoped and scoped packages
      const resolvedBrowser = resolveNpmRequest('/__npm/tiny-date/esm/browser.js?v=1', fx.dir, res.packageDirs);
      assert.equal(resolvedBrowser, fs.realpathSync(path.join(fx.dir, 'node_modules/tiny-date/esm/browser.js')));

      const resolvedScoped = resolveNpmRequest('/__npm/@acme/ui-icons/dist/index.mjs', fx.dir, res.packageDirs);
      assert.equal(resolvedScoped, fs.realpathSync(path.join(fx.dir, 'node_modules/@acme/ui-icons/dist/index.mjs')));
    } finally {
      fx.cleanup();
    }
  });

  it('walks transitive dependencies safely and handles dependency cycles without infinite recursion', () => {
    const fx = createFixture({
      'package.json': {
        name: 'cycle-app',
        dependencies: { 'pkg-a': '1.0.0' },
      },
      'node_modules/pkg-a/package.json': {
        name: 'pkg-a',
        type: 'module',
        main: './index.js',
        dependencies: { 'pkg-b': '1.0.0' },
      },
      'node_modules/pkg-a/index.js': 'import { b } from "pkg-b"; export const a = b + 1;\n',
      'node_modules/pkg-b/package.json': {
        name: 'pkg-b',
        type: 'module',
        main: './index.js',
        dependencies: { 'pkg-a': '1.0.0' }, // cycle back to pkg-a!
      },
      'node_modules/pkg-b/index.js': 'export const b = 41;\n',
    });

    try {
      const res = discoverNpmImports(fx.dir);
      assert.deepEqual(res.warnings, []);
      assert.equal(res.imports['pkg-a'], '/__npm/pkg-a/index.js');
      assert.equal(res.imports['pkg-b'], '/__npm/pkg-b/index.js');
      assert.equal(Object.keys(res.packageDirs).length, 2);
    } finally {
      fx.cleanup();
    }
  });

  it('emits clean warnings for CJS-only packages and skips them from the browser ESM import map', () => {
    const fx = createFixture({
      'package.json': {
        name: 'cjs-warn-app',
        dependencies: {
          'legacy-cjs': '1.0.0',
          'require-only-exports': '1.0.0',
        },
      },
      'node_modules/legacy-cjs/package.json': {
        name: 'legacy-cjs',
        main: './index.js',
      },
      'node_modules/legacy-cjs/index.js': 'module.exports = { legacy: true };\n',
      'node_modules/require-only-exports/package.json': {
        name: 'require-only-exports',
        exports: {
          '.': { require: './index.cjs' },
        },
      },
      'node_modules/require-only-exports/index.cjs': 'module.exports = {};\n',
    });

    try {
      const res = discoverNpmImports(fx.dir);
      assert.equal(res.imports['legacy-cjs'], undefined);
      assert.equal(res.imports['require-only-exports'], undefined);
      assert.equal(res.warnings.length, 2);
      assert.match(res.warnings[0], /legacy-cjs.*CommonJS-only/);
      assert.match(res.warnings[1], /require-only-exports.*CommonJS-only/);
    } finally {
      fx.cleanup();
    }
  });

  it('SECURITY: blocks path traversal, encoded dots, null bytes, unknown packages, and external symlinks/junctions', () => {
    const fx = createFixture({
      'secret.txt': 'TOP_SECRET',
      'package.json': {
        name: 'sec-app',
        dependencies: {
          'safe-pkg': '1.0.0',
          'escaped-pkg': '1.0.0',
          '../evil': '1.0.0',
        },
      },
      'node_modules/safe-pkg/package.json': {
        name: 'safe-pkg',
        type: 'module',
        exports: {
          '.': './index.js',
          './escape': '../../secret.txt',
        },
      },
      'node_modules/safe-pkg/index.js': 'export const ok = true;\n',
      'node_modules/unlisted-pkg/package.json': {
        name: 'unlisted-pkg',
        type: 'module',
        main: './index.js',
      },
      'node_modules/unlisted-pkg/index.js': 'export const secret = 1;\n',
    });

    // External directory + junction symlink escaping node_modules/
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-npm-outside-'));
    fs.writeFileSync(
      path.join(outsideDir, 'package.json'),
      JSON.stringify({ name: 'escaped-pkg', type: 'module', main: './index.js' }),
    );
    fs.writeFileSync(path.join(outsideDir, 'index.js'), 'export const pwn = true;\n');

    try {
      // Directory junction works on Windows without admin privileges; 'dir' symlink on POSIX
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      fs.symlinkSync(outsideDir, path.join(fx.dir, 'node_modules/escaped-pkg'), linkType);
      // Also plant an escaping directory junction INSIDE safe-pkg pointing outside
      fs.symlinkSync(outsideDir, path.join(fx.dir, 'node_modules/safe-pkg/escape-link'), linkType);

      const res = discoverNpmImports(fx.dir);

      // safe-pkg resolves, escaped-pkg & ../evil are rejected, ./escape subpath is rejected
      assert.equal(res.imports['safe-pkg'], '/__npm/safe-pkg/index.js');
      assert.equal(res.imports['safe-pkg/escape'], undefined);
      assert.equal(res.imports['escaped-pkg'], undefined);
      assert.equal(res.imports['../evil'], undefined);
      assert.equal(res.packageDirs['escaped-pkg'], undefined);

      // All malicious resolveNpmRequest payloads MUST return null
      assert.equal(resolveNpmRequest('/__npm/safe-pkg/../../secret.txt', fx.dir, res.packageDirs), null);
      assert.equal(resolveNpmRequest('/__npm/safe-pkg/%2e%2e/%2e%2e/secret.txt', fx.dir, res.packageDirs), null);
      assert.equal(resolveNpmRequest('/__npm/safe-pkg/index.js%00.txt', fx.dir, res.packageDirs), null);
      assert.equal(resolveNpmRequest('/__npm/safe-pkg\\index.js', fx.dir, res.packageDirs), null);
      assert.equal(resolveNpmRequest('/__npm/safe-pkg/escape-link/index.js', fx.dir, res.packageDirs), null);
      assert.equal(resolveNpmRequest('/__npm/unlisted-pkg/index.js', fx.dir, res.packageDirs), null);
      assert.equal(resolveNpmRequest('/__npm/escaped-pkg/index.js', fx.dir, res.packageDirs), null);
      assert.equal(resolveNpmRequest('/__npm/safe-pkg/', fx.dir, res.packageDirs), null);
      assert.equal(resolveNpmRequest('/packages/core/index.js', fx.dir, res.packageDirs), null);

      // Legitimate request still succeeds
      assert.equal(
        resolveNpmRequest('/__npm/safe-pkg/index.js', fx.dir, res.packageDirs),
        fs.realpathSync(path.join(fx.dir, 'node_modules/safe-pkg/index.js')),
      );
    } finally {
      fx.cleanup();
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('SECURITY: rejects prototype-pollution package names, unsafe export subpath keys, non-frontend assets, and honors "browser": false', () => {
    const fx = createFixture({
      'package.json': {
        name: 'hardened-app',
        type: 'module',
        dependencies: {
          constructor: '1.0.0',
          prototype: '1.0.0',
          '@scope/constructor': '1.0.0',
          'xss-exports-pkg': '1.0.0',
          'node-only-exports': '1.0.0',
          'browser-false-top': '1.0.0',
          'browser-false-map': '1.0.0',
        },
      },
      'node_modules/constructor/package.json': { name: 'constructor', type: 'module', main: './index.js' },
      'node_modules/constructor/index.js': 'export const bad = 1;\n',
      'node_modules/xss-exports-pkg/package.json': {
        name: 'xss-exports-pkg',
        type: 'module',
        exports: {
          '.': './index.js',
          './safe': './safe.js',
          './</script><script>alert(1)</script>': './index.js',
          './bad?query': './index.js',
        },
      },
      'node_modules/xss-exports-pkg/index.js': 'export const ok = 1;\n',
      'node_modules/xss-exports-pkg/safe.js': 'export const safe = 2;\n',
      'node_modules/xss-exports-pkg/.env': 'SECRET=1\n',
      'node_modules/xss-exports-pkg/README.md': '# secret readme\n',
      'node_modules/xss-exports-pkg/index.d.ts': 'export const ok: number;\n',
      'node_modules/xss-exports-pkg/cli.cjs': 'module.exports = 1;\n',
      'node_modules/xss-exports-pkg/install.sh': '#!/bin/sh\n',
      'node_modules/node-only-exports/package.json': {
        name: 'node-only-exports',
        type: 'module',
        exports: {
          '.': { browser: false, import: './node-entry.js', default: './node-entry.js' },
        },
      },
      'node_modules/node-only-exports/node-entry.js': 'export const nodeOnly = true;\n',
      'node_modules/browser-false-top/package.json': {
        name: 'browser-false-top',
        type: 'module',
        browser: false,
        main: './index.js',
      },
      'node_modules/browser-false-top/index.js': 'export const topFalse = true;\n',
      'node_modules/browser-false-map/package.json': {
        name: 'browser-false-map',
        type: 'module',
        main: './index.js',
        browser: { './index.js': false },
      },
      'node_modules/browser-false-map/index.js': 'export const mapFalse = true;\n',
    });

    try {
      const res = discoverNpmImports(fx.dir);
      assert.equal(Object.getPrototypeOf(res.imports), null);
      assert.equal(Object.getPrototypeOf(res.packageDirs), null);

      // Prototype keys rejected
      assert.equal(res.imports['constructor'], undefined);
      assert.equal(res.imports['prototype'], undefined);
      assert.equal(res.imports['@scope/constructor'], undefined);
      assert.equal(res.packageDirs['constructor'], undefined);
      assert.equal(resolveNpmRequest('/__npm/constructor/index.js', fx.dir, res.packageDirs), null);
      assert.equal(resolveNpmRequest('/__npm/__proto__/index.js', fx.dir, res.packageDirs), null);

      // Unsafe export subpaths stripped, safe exports preserved
      assert.equal(res.imports['xss-exports-pkg'], '/__npm/xss-exports-pkg/index.js');
      assert.equal(res.imports['xss-exports-pkg/safe'], '/__npm/xss-exports-pkg/safe.js');
      assert.equal(res.imports['xss-exports-pkg/</script><script>alert(1)</script>'], undefined);
      assert.equal(res.imports['xss-exports-pkg/bad?query'], undefined);

      // "browser": false honored in exports, top-level, and map forms (not registered in imports or packageDirs)
      assert.equal(res.imports['node-only-exports'], undefined);
      assert.equal(res.packageDirs['node-only-exports'], undefined);
      assert.equal(res.imports['browser-false-top'], undefined);
      assert.equal(res.packageDirs['browser-false-top'], undefined);
      assert.equal(res.imports['browser-false-map'], undefined);
      assert.equal(res.packageDirs['browser-false-map'], undefined);

      // /__npm/* restricted to safe frontend assets (blocks package.json, dotfiles, .md, .d.ts, .cjs, .sh)
      assert.equal(resolveNpmRequest('/__npm/xss-exports-pkg/package.json', fx.dir, res.packageDirs), null);
      assert.equal(resolveNpmRequest('/__npm/xss-exports-pkg/.env', fx.dir, res.packageDirs), null);
      assert.equal(resolveNpmRequest('/__npm/xss-exports-pkg/README.md', fx.dir, res.packageDirs), null);
      assert.equal(resolveNpmRequest('/__npm/xss-exports-pkg/index.d.ts', fx.dir, res.packageDirs), null);
      assert.equal(resolveNpmRequest('/__npm/xss-exports-pkg/cli.cjs', fx.dir, res.packageDirs), null);
      assert.equal(resolveNpmRequest('/__npm/xss-exports-pkg/install.sh', fx.dir, res.packageDirs), null);
      assert.ok(resolveNpmRequest('/__npm/xss-exports-pkg/safe.js', fx.dir, res.packageDirs));
    } finally {
      fx.cleanup();
    }
  });

  it('discovers nested node_modules dependencies even when appDir traverses a symlink', () => {
    const fx = createFixture({
      'real-app/package.json': {
        name: 'symlink-nested-app',
        type: 'module',
        dependencies: { 'pkg-outer': '1.0.0' },
      },
      'real-app/node_modules/pkg-outer/package.json': {
        name: 'pkg-outer',
        type: 'module',
        main: './index.js',
        dependencies: { 'pkg-inner': '1.0.0' },
      },
      'real-app/node_modules/pkg-outer/index.js': 'import { inner } from "pkg-inner"; export const out = inner;\n',
      'real-app/node_modules/pkg-outer/node_modules/pkg-inner/package.json': {
        name: 'pkg-inner',
        type: 'module',
        main: './index.js',
      },
      'real-app/node_modules/pkg-outer/node_modules/pkg-inner/index.js': 'export const inner = 42;\n',
    });

    const symlinkAppDir = path.join(fx.dir, 'linked-app');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(path.join(fx.dir, 'real-app'), symlinkAppDir, linkType);

    try {
      const res = discoverNpmImports(symlinkAppDir);
      assert.deepEqual(res.warnings, []);
      assert.equal(res.imports['pkg-outer'], '/__npm/pkg-outer/index.js');
      assert.equal(res.imports['pkg-inner'], '/__npm/pkg-inner/index.js');
      assert.ok(resolveNpmRequest('/__npm/pkg-inner/index.js', symlinkAppDir, res.packageDirs));
    } finally {
      fx.cleanup();
    }
  });

  it('respects Object.keys condition order, rejects CJS .js under default/string exports without type:module, falls back past .cjs, supports string browser remapping, enforces exports encapsulation, and walks ancestor node_modules', () => {
    const fx = createFixture({
      'package.json': {
        name: 'advanced-npm-app',
        type: 'module',
        dependencies: {
          'cjs-browser-fallback': '1.0.0',
          'default-js-cjs': '1.0.0',
          'string-exports-cjs': '1.0.0',
          'order-import-first': '1.0.0',
          'browser-string-pkg': '1.0.0',
          'encapsulated-pkg': '1.0.0',
          'wildcard-with-block': '1.0.0',
          'ancestor-a': '1.0.0',
        },
      },
      // 1. Earlier browser condition is .cjs -> continues to import fallback (.mjs)!
      'node_modules/cjs-browser-fallback/package.json': {
        name: 'cjs-browser-fallback',
        exports: {
          '.': {
            browser: './dist/browser.cjs',
            import: './dist/esm.mjs',
            default: './dist/index.js',
          },
        },
      },
      'node_modules/cjs-browser-fallback/dist/browser.cjs': 'module.exports = 1;\n',
      'node_modules/cjs-browser-fallback/dist/esm.mjs': 'export const ok = 1;\n',

      // 2. default: "./index.js" without type:"module" -> rejected as CJS!
      'node_modules/default-js-cjs/package.json': {
        name: 'default-js-cjs',
        exports: {
          '.': { default: './index.js' },
        },
      },
      'node_modules/default-js-cjs/index.js': 'module.exports = 2;\n',

      // 3. String exports: "./index.js" without type:"module" -> rejected as CJS!
      'node_modules/string-exports-cjs/package.json': {
        name: 'string-exports-cjs',
        exports: './index.js',
      },
      'node_modules/string-exports-cjs/index.js': 'module.exports = 3;\n',

      // 4. Object.keys order: `import` before `browser` picks `import`
      'node_modules/order-import-first/package.json': {
        name: 'order-import-first',
        type: 'module',
        exports: {
          '.': {
            import: './first-import.js',
            browser: './second-browser.js',
          },
        },
      },
      'node_modules/order-import-first/first-import.js': 'export const first = true;\n',
      'node_modules/order-import-first/second-browser.js': 'export const second = true;\n',

      // 5. Top-level string "browser": "./dist/browser.mjs" remapping
      'node_modules/browser-string-pkg/package.json': {
        name: 'browser-string-pkg',
        browser: './dist/browser.mjs',
        main: './dist/node.js',
      },
      'node_modules/browser-string-pkg/dist/browser.mjs': 'export const browser = true;\n',
      'node_modules/browser-string-pkg/dist/node.js': 'module.exports = { node: true };\n',

      // 6. Exports encapsulation: "./internal": null and unexported subpaths have NO blanket prefix
      'node_modules/encapsulated-pkg/package.json': {
        name: 'encapsulated-pkg',
        type: 'module',
        exports: {
          '.': './index.js',
          './public': './public.js',
          './internal': null,
        },
      },
      'node_modules/encapsulated-pkg/index.js': 'export const root = 1;\n',
      'node_modules/encapsulated-pkg/public.js': 'export const pub = 2;\n',
      'node_modules/encapsulated-pkg/internal.js': 'export const secret = 3;\n',

      // 7. Wildcard "./*" alongside explicit `"./internal": null` must NOT emit blanket prefix
      'node_modules/wildcard-with-block/package.json': {
        name: 'wildcard-with-block',
        type: 'module',
        exports: {
          '.': './index.js',
          './*': './*.js',
          './internal': null,
        },
      },
      'node_modules/wildcard-with-block/index.js': 'export const ok = 1;\n',
      'node_modules/wildcard-with-block/internal.js': 'export const secret = 2;\n',

      // 8. Multi-level ancestor node_modules walking:
      //    ancestor-a -> ancestor-a/node_modules/@grp/ancestor-b -> ancestor-a/node_modules/ancestor-c
      'node_modules/ancestor-a/package.json': {
        name: 'ancestor-a',
        type: 'module',
        main: './index.js',
        dependencies: { '@grp/ancestor-b': '1.0.0' },
      },
      'node_modules/ancestor-a/index.js': 'export const a = 1;\n',
      'node_modules/ancestor-a/node_modules/@grp/ancestor-b/package.json': {
        name: '@grp/ancestor-b',
        type: 'module',
        main: './index.js',
        dependencies: { 'ancestor-c': '1.0.0' },
      },
      'node_modules/ancestor-a/node_modules/@grp/ancestor-b/index.js': 'export const b = 2;\n',
      'node_modules/ancestor-a/node_modules/ancestor-c/package.json': {
        name: 'ancestor-c',
        type: 'module',
        main: './index.js',
      },
      'node_modules/ancestor-a/node_modules/ancestor-c/index.js': 'export const c = 3;\n',
    });

    try {
      const res = discoverNpmImports(fx.dir);
      // 1. .cjs fallback -> .mjs
      assert.equal(res.imports['cjs-browser-fallback'], '/__npm/cjs-browser-fallback/dist/esm.mjs');
      // 2 & 3. default/string .js without type:"module" rejected
      assert.equal(res.imports['default-js-cjs'], undefined);
      assert.equal(res.imports['string-exports-cjs'], undefined);
      assert.ok(res.warnings.some((w) => w.includes('default-js-cjs') && /CommonJS/i.test(w)));
      assert.ok(res.warnings.some((w) => w.includes('string-exports-cjs') && /CommonJS/i.test(w)));
      // 4. Object.keys order
      assert.equal(res.imports['order-import-first'], '/__npm/order-import-first/first-import.js');
      // 5. Top-level string browser remapping
      assert.equal(res.imports['browser-string-pkg'], '/__npm/browser-string-pkg/dist/browser.mjs');
      assert.equal(res.imports['browser-string-pkg/'], '/__npm/browser-string-pkg/');
      // 6 & 7. Exports encapsulation
      assert.equal(res.imports['encapsulated-pkg'], '/__npm/encapsulated-pkg/index.js');
      assert.equal(res.imports['encapsulated-pkg/public'], '/__npm/encapsulated-pkg/public.js');
      assert.equal(res.imports['encapsulated-pkg/internal'], undefined);
      assert.equal(res.imports['encapsulated-pkg/'], undefined);
      assert.equal(res.imports['wildcard-with-block'], '/__npm/wildcard-with-block/index.js');
      assert.equal(res.imports['wildcard-with-block/internal'], undefined);
      assert.equal(res.imports['wildcard-with-block/'], undefined);
      // 8. Ancestor node_modules resolution
      assert.equal(res.imports['ancestor-a'], '/__npm/ancestor-a/index.js');
      assert.equal(res.imports['@grp/ancestor-b'], '/__npm/@grp/ancestor-b/index.js');
      assert.equal(res.imports['ancestor-c'], '/__npm/ancestor-c/index.js');
      assert.equal(
        resolveNpmRequest('/__npm/ancestor-c/index.js', fx.dir, res.packageDirs),
        fs.realpathSync(path.join(fx.dir, 'node_modules/ancestor-a/node_modules/ancestor-c/index.js')),
      );
    } finally {
      fx.cleanup();
    }
  });

  it('Low npm-resolver: rejects CJS-only wildcard exports and skips dependencies of skipped CJS/browser:false packages', () => {
    const fx = createFixture({
      'package.json': {
        name: 'low-npm-app',
        dependencies: {
          'cjs-wildcard-pkg': '1.0.0',
          'browser-false-parent': '1.0.0',
          'cjs-parent': '1.0.0',
        },
      },
      // ESM main entry, but wildcard "./*" only targets CJS `"require"` -> MUST NOT emit `cjs-wildcard-pkg/` prefix
      'node_modules/cjs-wildcard-pkg/package.json': {
        name: 'cjs-wildcard-pkg',
        exports: {
          '.': { import: './esm/index.mjs', require: './cjs/index.cjs' },
          './*': { require: './cjs/*.cjs' },
        },
      },
      'node_modules/cjs-wildcard-pkg/esm/index.mjs': 'export const ok = 1;\n',
      'node_modules/cjs-wildcard-pkg/cjs/sub.cjs': 'module.exports = { sub: 1 };\n',

      // Skipped "browser": false package whose dependency MUST NOT be enqueued
      'node_modules/browser-false-parent/package.json': {
        name: 'browser-false-parent',
        browser: false,
        type: 'module',
        main: './index.js',
        dependencies: { 'ghost-dep-from-browser-false': '1.0.0' },
      },
      'node_modules/browser-false-parent/index.js': 'export const hidden = 1;\n',
      'node_modules/ghost-dep-from-browser-false/package.json': {
        name: 'ghost-dep-from-browser-false',
        type: 'module',
        main: './index.js',
      },
      'node_modules/ghost-dep-from-browser-false/index.js': 'export const ghost = 1;\n',

      // Skipped CJS-only package whose dependency MUST NOT be enqueued
      'node_modules/cjs-parent/package.json': {
        name: 'cjs-parent',
        main: './index.cjs',
        dependencies: { 'ghost-dep-from-cjs': '1.0.0' },
      },
      'node_modules/cjs-parent/index.cjs': 'module.exports = {};\n',
      'node_modules/ghost-dep-from-cjs/package.json': {
        name: 'ghost-dep-from-cjs',
        type: 'module',
        main: './index.js',
      },
      'node_modules/ghost-dep-from-cjs/index.js': 'export const ghost2 = 1;\n',
    });

    try {
      const res = discoverNpmImports(fx.dir);
      assert.equal(res.imports['cjs-wildcard-pkg'], '/__npm/cjs-wildcard-pkg/esm/index.mjs');
      assert.equal(res.imports['cjs-wildcard-pkg/'], undefined, 'CJS-only wildcard export must NOT register prefix');
      assert.equal(res.imports['browser-false-parent'], undefined);
      assert.equal(res.imports['ghost-dep-from-browser-false'], undefined, 'Deps of browser:false pkg must not be registered');
      assert.equal(res.packageDirs['ghost-dep-from-browser-false'], undefined);
      assert.equal(res.imports['cjs-parent'], undefined);
      assert.equal(res.imports['ghost-dep-from-cjs'], undefined, 'Deps of skipped CJS pkg must not be registered');
      assert.equal(res.packageDirs['ghost-dep-from-cjs'], undefined);
    } finally {
      fx.cleanup();
    }
  });
});
