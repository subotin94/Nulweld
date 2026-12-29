import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  extractRequireAndCreateRequireSpecifiers,
  packPackages,
  validateStagedPackage,
} from '../../scripts/pack-packages.mjs';
import {
  TOPOLOGICAL_PUBLISH_ORDER,
  bumpWorkspaceVersions,
  sortForPublish,
  validatePublishablePackages,
} from '../../scripts/publish-packages.mjs';
import { extractImportSpecifiers } from '../../packages/cli/lib/lexer.mjs';
import { auditProject, initProject } from '../../packages/cli/nulweld.mjs';
import { filterShadowedPackageImports, resolveOfficialPackageAsset } from '../../packages/cli/lib/utils.mjs';
import { discoverNpmImports } from '../../packages/cli/npm-resolver.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function isPathInside(rootDir, targetPath) {
  const normRoot = process.platform === 'win32' ? path.resolve(rootDir).toLowerCase() : path.resolve(rootDir);
  const normTarget = process.platform === 'win32' ? path.resolve(targetPath).toLowerCase() : path.resolve(targetPath);
  const rel = path.relative(normRoot, normTarget);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function collectExportTargets(node, out = []) {
  if (typeof node === 'string') {
    out.push(node);
  } else if (Array.isArray(node)) {
    for (const item of node) collectExportTargets(item, out);
  } else if (node && typeof node === 'object') {
    for (const val of Object.values(node)) collectExportTargets(val, out);
  }
  return out;
}

describe('Publishable Package Staging (scripts/pack-packages.mjs)', () => {
  it('stages all 12 @nulweld/* packages, rewrites cross-package relative specifiers, and validates every manifest target', () => {
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-pack-test-'));
    try {
      const result = packPackages({
        rootDir: REPO_ROOT,
        outDir: tmpOut,
        silent: true,
      });

      assert.equal(result.ok, true);
      assert.equal(result.packages.length, 12, 'Expected all 12 @nulweld/* packages to be staged');

      const stagedNames = result.packages.map((p) => p.name).sort();
      assert.deepEqual(stagedNames, [
        '@nulweld/admin',
        '@nulweld/cli',
        '@nulweld/components',
        '@nulweld/devtools',
        '@nulweld/http',
        '@nulweld/i18n',
        '@nulweld/orm',
        '@nulweld/router',
        '@nulweld/schema',
        '@nulweld/server',
        '@nulweld/styles',
        '@nulweld/web',
      ]);

      // 1. Verify specific high-signal rewrites
      const stagedButton = fs.readFileSync(path.join(tmpOut, 'components', 'components', 'button.js'), 'utf8');
      assert.ok(
        stagedButton.includes("'@nulweld/web'") || stagedButton.includes('"@nulweld/web"'),
        'packages/components/components/button.js should rewrite ../../core/index.js to @nulweld/web',
      );
      assert.equal(
        stagedButton.includes('../../core/index.js'),
        false,
        'packages/components/components/button.js must not retain ../../core/index.js',
      );

      const stagedTsxCompiler = fs.readFileSync(path.join(tmpOut, 'cli', 'tsx-compiler.mjs'), 'utf8');
      assert.ok(
        stagedTsxCompiler.includes("'@nulweld/server/decorator-compiler.mjs'") ||
          stagedTsxCompiler.includes('"@nulweld/server/decorator-compiler.mjs"'),
        'packages/cli/tsx-compiler.mjs should rewrite ../server/decorator-compiler.mjs to @nulweld/server/decorator-compiler.mjs',
      );
      assert.equal(
        stagedTsxCompiler.includes('../server/decorator-compiler.mjs'),
        false,
        'packages/cli/tsx-compiler.mjs must not retain ../server/decorator-compiler.mjs',
      );

      const stagedSyncStyles = fs.readFileSync(path.join(tmpOut, 'styles', 'sync-styles.mjs'), 'utf8');
      assert.ok(
        stagedSyncStyles.includes('@nulweld/cli/scss-compiler.mjs'),
        'packages/styles/sync-styles.mjs should rewrite ../cli/scss-compiler.mjs to @nulweld/cli/scss-compiler.mjs',
      );

      const stagedAdminDts = fs.readFileSync(path.join(tmpOut, 'admin', 'index.d.ts'), 'utf8');
      assert.ok(stagedAdminDts.includes('@nulweld/orm'), 'admin/index.d.ts should rewrite ../orm/index.js to @nulweld/orm');
      assert.ok(stagedAdminDts.includes('@nulweld/server'), 'admin/index.d.ts should rewrite ../server/index.js to @nulweld/server');

      const stagedDevToolsClient = fs.readFileSync(path.join(tmpOut, 'devtools', 'client', 'app.js'), 'utf8');
      assert.ok(stagedDevToolsClient.includes('@nulweld/web'));
      assert.ok(stagedDevToolsClient.includes('@nulweld/components'));

      // Non-import data literals (like INTERNAL_PACKAGE_REWRITES in cli/lib/constants.mjs) must stay intact
      const stagedCliConstants = fs.readFileSync(path.join(tmpOut, 'cli', 'lib', 'constants.mjs'), 'utf8');
      assert.ok(
        stagedCliConstants.includes("'../core/index.js'"),
        'Data table string literals inside cli/lib/constants.mjs must not be corrupted',
      );

      // 2. Independently assert ZERO escaping relative imports across all staged .js/.mjs/.d.ts files
      for (const pkgInfo of result.packages) {
        const pkgDir = pkgInfo.outDir;
        const files = walkFiles(pkgDir);

        for (const file of files) {
          if (!/\.(?:m?js|cjs|mts|d\.ts|d\.mts)$/i.test(file)) continue;
          const src = fs.readFileSync(file, 'utf8');
          const specs = [
            ...extractImportSpecifiers(src),
            ...extractRequireAndCreateRequireSpecifiers(src),
          ];
          for (const entry of specs) {
            if (!entry.specifier.startsWith('./') && !entry.specifier.startsWith('../')) continue;
            const clean = entry.specifier.split(/[?#]/, 1)[0];
            const resolved = path.resolve(path.dirname(file), clean);
            assert.equal(
              isPathInside(pkgDir, resolved),
              true,
              `${pkgInfo.name}: escaping relative import "${entry.specifier}" found in ${path.relative(pkgDir, file)}:${entry.line}`,
            );
          }
        }

        // 3. Independently verify every manifest main/types/bin/style/exports target exists on disk
        const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));

        const assertTargetExists = (label, relTarget) => {
          if (relTarget.includes('*')) {
            const prefixDir = path.resolve(pkgDir, relTarget.slice(0, relTarget.indexOf('*')).replace(/\/$/, '') || '.');
            assert.ok(
              isPathInside(pkgDir, prefixDir) && fs.existsSync(prefixDir) && fs.statSync(prefixDir).isDirectory(),
              `${pkgInfo.name}: missing wildcard ${label} directory "${relTarget}"`,
            );
            assert.ok(walkFiles(prefixDir).length > 0, `${pkgInfo.name}: wildcard ${label} "${relTarget}" matched 0 files`);
            return;
          }
          const abs = path.resolve(pkgDir, relTarget);
          assert.ok(
            isPathInside(pkgDir, abs) && fs.existsSync(abs) && fs.statSync(abs).isFile(),
            `${pkgInfo.name}: missing ${label} target "${relTarget}"`,
          );
        };

        if (typeof manifest.main === 'string') assertTargetExists('main', manifest.main);
        if (typeof manifest.types === 'string') assertTargetExists('types', manifest.types);
        if (typeof manifest.style === 'string') assertTargetExists('style', manifest.style);
        if (typeof manifest.bin === 'string') {
          assertTargetExists('bin', manifest.bin);
        } else if (manifest.bin && typeof manifest.bin === 'object') {
          for (const [k, v] of Object.entries(manifest.bin)) {
            assertTargetExists(`bin.${k}`, v);
          }
        }
        if (manifest.exports) {
          for (const target of collectExportTargets(manifest.exports)) {
            assertTargetExists('exports', target);
          }
        }
      }

      // 4. Verify orm & schema README.md manifest alignment was staged cleanly
      assert.ok(fs.existsSync(path.join(tmpOut, 'orm', 'README.md')));
      assert.ok(fs.existsSync(path.join(tmpOut, 'schema', 'README.md')));

      // 5. Verify `packages/server/register.mjs` rewrote `new URL('../core/index.js', import.meta.url)`
      const stagedRegister = fs.readFileSync(path.join(tmpOut, 'server', 'register.mjs'), 'utf8');
      assert.equal(
        stagedRegister.includes('../core/index.js'),
        false,
        'register.mjs must rewrite new URL("../core/index.js", import.meta.url) to import.meta.resolve("@nulweld/web")',
      );
      assert.ok(stagedRegister.includes('import.meta.resolve("@nulweld/web")'));
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it('H-21: guards --out against packages/root, validates exports/peerDependencies/meta-URLs, and hardens copyEntrySafe', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-pack-h21-'));
    try {
      const writeFile = (rel, content) => {
        const full = path.join(tmpRoot, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
      };

      // Minimal valid 2-package workspace
      writeFile(
        'packages/alpha/package.json',
        JSON.stringify(
          {
            name: '@nulweld/alpha',
            version: '0.1.0',
            type: 'module',
            main: './index.js',
            exports: { '.': './index.js' },
            files: ['index.js', 'lib'],
          },
          null,
          2,
        ),
      );
      writeFile('packages/alpha/index.js', 'export const alpha = 1;\n');
      writeFile('packages/alpha/lib/helper.js', 'export const h = 2;\n');
      writeFile('packages/alpha/lib/.env', 'SECRET=1\n');
      writeFile('packages/alpha/lib/helper.test.js', 'export const t = 1;\n');
      writeFile('packages/alpha/lib/helper.spec.mjs', 'export const s = 1;\n');

      writeFile(
        'packages/beta/package.json',
        JSON.stringify(
          {
            name: '@nulweld/beta',
            version: '0.1.0',
            type: 'module',
            main: './index.js',
            exports: { '.': './index.js' },
            peerDependencies: { '@nulweld/alpha': '^0.1.0' },
            files: ['index.js'],
          },
          null,
          2,
        ),
      );
      writeFile(
        'packages/beta/index.js',
        `import { alpha } from '../alpha/index.js';\nexport const u = new URL('../alpha/index.js', import.meta.url);\nexport const val = alpha;\n`,
      );

      // 1. --out targeting packages/, packages/alpha, or rootDir MUST throw before touching disk
      assert.throws(
        () => packPackages({ rootDir: tmpRoot, outDir: path.join(tmpRoot, 'packages'), silent: true }),
        /Refusing to clear output directory|overlaps/i,
      );
      assert.throws(
        () => packPackages({ rootDir: tmpRoot, outDir: path.join(tmpRoot, 'packages', 'alpha'), silent: true }),
        /inside packages directory/i,
      );
      assert.throws(
        () => packPackages({ rootDir: tmpRoot, outDir: tmpRoot, silent: true }),
        /Refusing to clear output directory|overlaps/i,
      );
      // Confirm source files were NOT deleted
      assert.ok(fs.existsSync(path.join(tmpRoot, 'packages', 'alpha', 'index.js')));

      // 2. Valid pack skips dotfiles and *.test.*/*.spec.*, rewrites meta-URL cleanly, and handles symlink cycles
      const cycleLink = path.join(tmpRoot, 'packages', 'alpha', 'lib', 'loop');
      let symlinkCreated = false;
      try {
        fs.symlinkSync(path.join(tmpRoot, 'packages', 'alpha', 'lib'), cycleLink, process.platform === 'win32' ? 'junction' : 'dir');
        symlinkCreated = true;
      } catch {}

      const outOk = path.join(tmpRoot, 'dist-pack');
      const okRes = packPackages({ rootDir: tmpRoot, outDir: outOk, silent: true });
      assert.equal(okRes.ok, true);
      assert.equal(fs.existsSync(path.join(outOk, 'alpha', 'lib', '.env')), false, 'Dotfiles must not be copied');
      assert.equal(fs.existsSync(path.join(outOk, 'alpha', 'lib', 'helper.test.js')), false, '*.test.js must not be copied');
      assert.equal(fs.existsSync(path.join(outOk, 'alpha', 'lib', 'helper.spec.mjs')), false, '*.spec.mjs must not be copied');
      assert.ok(fs.existsSync(path.join(outOk, 'alpha', 'lib', 'helper.js')));
      const stagedBeta = fs.readFileSync(path.join(outOk, 'beta', 'index.js'), 'utf8');
      assert.ok(stagedBeta.includes("'@nulweld/alpha'"));
      assert.ok(stagedBeta.includes('import.meta.resolve("@nulweld/alpha")'));
      assert.equal(stagedBeta.includes('../alpha/index.js'), false);
      if (symlinkCreated) {
        fs.rmSync(cycleLink, { recursive: true, force: true });
      }

      // 3. Unexported subpath in target `exports` MUST fail validation
      writeFile(
        'packages/beta/index.js',
        `import { h } from '../alpha/lib/helper.js';\nexport const val = h;\n`,
      );
      assert.throws(
        () => packPackages({ rootDir: tmpRoot, outDir: path.join(tmpRoot, 'dist-unexported'), silent: true }),
        /not exported by @nulweld\/alpha\/package\.json/i,
      );

      // 4. Missing `peerDependencies` entry MUST fail validation
      writeFile('packages/beta/index.js', `import { alpha } from '../alpha/index.js';\nexport const val = alpha;\n`);
      writeFile(
        'packages/beta/package.json',
        JSON.stringify(
          {
            name: '@nulweld/beta',
            version: '0.1.0',
            type: 'module',
            main: './index.js',
            exports: { '.': './index.js' },
            files: ['index.js'],
          },
          null,
          2,
        ),
      );
      assert.throws(
        () => packPackages({ rootDir: tmpRoot, outDir: path.join(tmpRoot, 'dist-missing-peer'), silent: true }),
        /missing from @nulweld\/beta\/package\.json "peerDependencies"/i,
      );

      // 5. Unrewritable escaping `new URL('../outside/secret.txt', import.meta.url)` MUST fail validation
      writeFile(
        'packages/beta/package.json',
        JSON.stringify(
          {
            name: '@nulweld/beta',
            version: '0.1.0',
            type: 'module',
            main: './index.js',
            exports: { '.': './index.js' },
            peerDependencies: { '@nulweld/alpha': '^0.1.0' },
            files: ['index.js'],
          },
          null,
          2,
        ),
      );
      writeFile(
        'packages/beta/index.js',
        `export const badUrl = new URL('../outside/secret.txt', import.meta.url);\n`,
      );
      assert.throws(
        () => packPackages({ rootDir: tmpRoot, outDir: path.join(tmpRoot, 'dist-bad-url'), silent: true }),
        /escaping relative new URL\(\.\.\., import\.meta\.url\)/i,
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('stages unscoped wrappers (nulweld + create-nulweld), bundles root LICENSE, validates publish metadata, and supports lockstep bumping', () => {
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-pack-wrappers-'));
    const tmpBump = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-bump-test-'));
    try {
      const staged = packPackages({
        rootDir: REPO_ROOT,
        outDir: tmpOut,
        includeWrappers: true,
        silent: true,
      });

      assert.equal(staged.packages.length, 12);
      assert.equal(staged.wrappers.length, 2);
      assert.deepEqual(staged.wrappers.map((w) => w.name).sort(), ['create-nulweld', 'nulweld']);

      const allStaged = [...staged.packages, ...staged.wrappers];
      for (const rec of allStaged) {
        assert.ok(fs.existsSync(path.join(rec.outDir, 'LICENSE')), `${rec.name} must bundle MIT LICENSE`);
        assert.ok(fs.existsSync(path.join(rec.outDir, 'README.md')), `${rec.name} must bundle README.md`);
      }

      const validation = validatePublishablePackages(allStaged);
      assert.equal(validation.ok, true, `Expected valid publishable manifests, got: ${validation.errors.join('; ')}`);

      const ordered = sortForPublish(allStaged);
      assert.deepEqual(
        ordered.map((r) => r.name),
        [...TOPOLOGICAL_PUBLISH_ORDER],
      );

      // Verify atomic lockstep version bump on synthetic repo copy
      fs.writeFileSync(path.join(tmpBump, 'package.json'), JSON.stringify({ name: 'root', version: '0.1.0' }), 'utf8');
      fs.writeFileSync(path.join(tmpBump, 'nulweld.json'), JSON.stringify({ name: 'root', version: '0.1.0' }), 'utf8');
      fs.mkdirSync(path.join(tmpBump, 'packages', 'components'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpBump, 'packages', 'components', 'package.json'),
        JSON.stringify({ name: '@nulweld/components', version: '0.1.0', peerDependencies: { '@nulweld/web': '^0.1.0' } }),
        'utf8',
      );
      fs.mkdirSync(path.join(tmpBump, 'npm', 'nulweld'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpBump, 'npm', 'nulweld', 'package.json'),
        JSON.stringify({ name: 'nulweld', version: '0.1.0', peerDependencies: { '@nulweld/cli': '^0.1.0' } }),
        'utf8',
      );
      fs.mkdirSync(path.join(tmpBump, 'apps', 'demo'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpBump, 'apps', 'demo', 'version.ts'),
        "export const NULWELD_VERSION = '0.1.0';\n",
        'utf8',
      );

      const bumped = bumpWorkspaceVersions('0.2.0-rc.1', { rootDir: tmpBump, silent: true });
      assert.equal(bumped.version, '0.2.0-rc.1');
      assert.equal(bumped.peerRange, '^0.2.0-rc.1');
      assert.ok(bumped.updatedFiles.includes('apps/demo/version.ts'));
      assert.equal(
        fs.readFileSync(path.join(tmpBump, 'apps', 'demo', 'version.ts'), 'utf8'),
        "export const NULWELD_VERSION = '0.2.0-rc.1';\n",
        'bumpWorkspaceVersions must sync apps/demo/version.ts',
      );
      const uiPkg = JSON.parse(fs.readFileSync(path.join(tmpBump, 'packages', 'components', 'package.json'), 'utf8'));
      assert.equal(uiPkg.version, '0.2.0-rc.1');
      assert.equal(uiPkg.peerDependencies['@nulweld/web'], '^0.2.0-rc.1');
      const wrapPkg = JSON.parse(fs.readFileSync(path.join(tmpBump, 'npm', 'nulweld', 'package.json'), 'utf8'));
      assert.equal(wrapPkg.version, '0.2.0-rc.1');
      assert.equal(wrapPkg.peerDependencies['@nulweld/cli'], '^0.2.0-rc.1');
      assert.ok(
        fs.readFileSync(path.join(tmpBump, 'apps', 'demo', 'llms.txt'), 'utf8').startsWith('# Nulweld v0.2.0-rc.1\n'),
        'bumpWorkspaceVersions must regenerate apps/demo/llms.txt with bumped version',
      );
      assert.ok(
        fs.readFileSync(path.join(tmpBump, 'apps', 'demo', 'llms-full.txt'), 'utf8').startsWith('# Nulweld v0.2.0-rc.1 —'),
        'bumpWorkspaceVersions must regenerate apps/demo/llms-full.txt with bumped version',
      );
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
      fs.rmSync(tmpBump, { recursive: true, force: true });
    }
  });

  it('resolves consumer node_modules/@nulweld/* peers, /packages/core->@nulweld/web fallback, init --npm, and audit --allow-nulweld-npm', async () => {
    const tmpConsumer = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-consumer-npm-'));
    try {
      // 1. initProject({ npm: true }) scaffolds first-party @nulweld/* deps and passes audit --allow-nulweld-npm
      const appRoot = path.join(tmpConsumer, 'shop');
      await initProject({
        dir: appRoot,
        preset: 'frontend',
        npm: true,
        ai: false,
        silent: true,
      });

      const appPkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
      assert.ok(appPkg.dependencies['@nulweld/web']);
      assert.ok(appPkg.dependencies['@nulweld/components']);
      assert.ok(appPkg.dependencies['@nulweld/styles']);
      assert.ok(appPkg.devDependencies['@nulweld/cli']);

      // Populate synthetic node_modules/@nulweld/{web,components,styles} where components declares peerDependencies
      const writeJson = (rel, obj) => {
        const full = path.join(appRoot, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, JSON.stringify(obj, null, 2), 'utf8');
      };
      const writeFile = (rel, text) => {
        const full = path.join(appRoot, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, text, 'utf8');
      };

      writeJson('node_modules/@nulweld/web/package.json', {
        name: '@nulweld/web',
        version: '0.1.0',
        type: 'module',
        exports: { '.': './index.js' },
      });
      writeFile('node_modules/@nulweld/web/index.js', 'export const ok = true;\n');

      writeJson('node_modules/@nulweld/styles/package.json', {
        name: '@nulweld/styles',
        version: '0.1.0',
        type: 'module',
        exports: {
          '.': './nulweld-styles.css',
          './nulweld-styles.css': './nulweld-styles.css',
          './components/*': './components/*',
        },
      });
      writeFile('node_modules/@nulweld/styles/nulweld-styles.css', ':root {}\n');
      writeFile('node_modules/@nulweld/styles/components/nc-button.css', '.nc-button {}\n');

      writeJson('node_modules/@nulweld/components/package.json', {
        name: '@nulweld/components',
        version: '0.1.0',
        type: 'module',
        exports: { '.': './index.js' },
        peerDependencies: { '@nulweld/web': '^0.1.0', '@nulweld/styles': '^0.1.0' },
      });
      writeFile('node_modules/@nulweld/components/index.js', 'export const NcButton = () => null;\n');

      // 2. discoverNpmImports walks peerDependencies and wildcard directory exports
      writeJson('package.json', {
        ...appPkg,
        dependencies: { '@nulweld/components': '^0.1.0' },
      });
      const npmInfo = discoverNpmImports(appRoot);
      assert.equal(npmInfo.imports['@nulweld/components'], '/__npm/@nulweld/components/index.js');
      assert.equal(npmInfo.imports['@nulweld/web'], '/__npm/@nulweld/web/index.js');
      assert.equal(npmInfo.imports['@nulweld/styles/components/'], '/__npm/@nulweld/styles/components/');

      // 3. filterShadowedPackageImports lets npmInfo win when local packages/core does not exist
      const fakePackagesDir = path.join(appRoot, 'packages');
      const filtered = filterShadowedPackageImports(
        { '@nulweld/web': '/packages/core/index.js', '@nulweld/router': '/packages/router/index.js' },
        npmInfo.imports,
        fakePackagesDir,
      );
      assert.equal(filtered['@nulweld/web'], undefined);
      assert.equal(filtered['@nulweld/router'], '/packages/router/index.js');

      // 4. resolveOfficialPackageAsset maps /packages/core/index.js -> node_modules/@nulweld/web/index.js and blocks traversal
      const coreHit = resolveOfficialPackageAsset(fakePackagesDir, '/core/index.js', {
        npmBaseDir: appRoot,
        packageDirs: npmInfo.packageDirs,
      });
      assert.equal(coreHit.blocked, false);
      assert.ok(coreHit.disk && coreHit.disk.endsWith(path.join('@nulweld', 'web', 'index.js')));

      const stylesHit = resolveOfficialPackageAsset(fakePackagesDir, '/styles/nulweld-styles.css', {
        npmBaseDir: appRoot,
        packageDirs: npmInfo.packageDirs,
      });
      assert.equal(stylesHit.blocked, false);
      assert.ok(stylesHit.disk && stylesHit.disk.endsWith(path.join('@nulweld', 'styles', 'nulweld-styles.css')));

      const traversalHit = resolveOfficialPackageAsset(fakePackagesDir, '/core/../../package.json', {
        npmBaseDir: appRoot,
        packageDirs: npmInfo.packageDirs,
      });
      assert.equal(traversalHit.blocked, true);

      // 5. auditProject with allowNulweldNpm allows @nulweld/* deps/node_modules, but still blocks third-party deps
      const okAudit = auditProject({ dir: appRoot, allowNulweldNpm: true, silent: true });
      assert.equal(okAudit.ok, true, `Expected consumer @nulweld/* audit to pass, got: ${JSON.stringify(okAudit.violations)}`);

      // Strict default audit still flags node_modules
      const strictAudit = auditProject({ dir: appRoot, silent: true });
      assert.equal(strictAudit.ok, false);

      // Adding a third-party package in node_modules must STILL fail even with allowNulweldNpm: true
      writeJson('node_modules/left-pad/package.json', { name: 'left-pad', version: '1.0.0' });
      const dirtyAudit = auditProject({ dir: appRoot, allowNulweldNpm: true, silent: true });
      assert.equal(dirtyAudit.ok, false);
      assert.ok(dirtyAudit.violations.some((v) => v.file.includes('left-pad')));
    } finally {
      fs.rmSync(tmpConsumer, { recursive: true, force: true });
    }
  });

  it('M-1: guards npm/ wrappers directory and wrapper/package dirName collisions before touching disk', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-pack-m1-'));
    try {
      const writeFile = (rel, content) => {
        const full = path.join(tmpRoot, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
      };

      writeFile(
        'packages/alpha/package.json',
        JSON.stringify(
          {
            name: '@nulweld/alpha',
            version: '0.1.0',
            type: 'module',
            main: './index.js',
            exports: { '.': './index.js', './package.json': './package.json' },
            files: ['index.js'],
          },
          null,
          2,
        ),
      );
      writeFile('packages/alpha/index.js', 'export const a = 1;\n');

      writeFile(
        'npm/nulweld/package.json',
        JSON.stringify(
          {
            name: 'nulweld',
            version: '0.1.0',
            type: 'module',
            bin: { nulweld: './bin.mjs' },
            files: ['bin.mjs'],
          },
          null,
          2,
        ),
      );
      writeFile('npm/nulweld/bin.mjs', 'console.log("source-intact");\n');

      // 1. --out targeting npm/ or npm/nulweld MUST throw before deleting npm/nulweld/bin.mjs
      assert.throws(
        () => packPackages({ rootDir: tmpRoot, outDir: path.join(tmpRoot, 'npm'), includeWrappers: true, silent: true }),
        /Refusing to clear output directory|overlaps|wrappers directory/i,
      );
      assert.throws(
        () => packPackages({ rootDir: tmpRoot, outDir: path.join(tmpRoot, 'npm', 'nulweld'), includeWrappers: true, silent: true }),
        /inside wrappers directory/i,
      );
      // Confirm source files in npm/nulweld were NOT deleted
      assert.equal(
        fs.readFileSync(path.join(tmpRoot, 'npm', 'nulweld', 'bin.mjs'), 'utf8'),
        'console.log("source-intact");\n',
      );

      // 2. Wrapper dirName colliding with packages/<dirName> MUST throw before staging
      writeFile(
        'npm/alpha/package.json',
        JSON.stringify({ name: 'alpha-wrapper', version: '0.1.0', type: 'module', files: [] }, null, 2),
      );
      assert.throws(
        () => packPackages({ rootDir: tmpRoot, outDir: path.join(tmpRoot, 'dist-collision'), includeWrappers: true, silent: true }),
        /collides with package directory/i,
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('M-15 & L-3: keeps bumpWorkspaceVersions atomic on parse failure, rejects unknown --only, and checks engines.node & dep fields', () => {
    const tmpBump = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-bump-atomic-'));
    const tmpVal = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-val-l3-'));
    try {
      // 1. Two-phase bumpWorkspaceVersions leaves all earlier manifests untouched if a later manifest is malformed
      fs.writeFileSync(path.join(tmpBump, 'package.json'), JSON.stringify({ name: 'root', version: '0.1.0' }, null, 2) + '\n', 'utf8');
      fs.writeFileSync(path.join(tmpBump, 'nulweld.json'), JSON.stringify({ name: 'root', version: '0.1.0' }, null, 2) + '\n', 'utf8');
      fs.mkdirSync(path.join(tmpBump, 'packages', 'core'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpBump, 'packages', 'core', 'package.json'),
        JSON.stringify({ name: '@nulweld/web', version: '0.1.0' }, null, 2) + '\n',
        'utf8',
      );
      fs.mkdirSync(path.join(tmpBump, 'npm', 'nulweld'), { recursive: true });
      fs.writeFileSync(path.join(tmpBump, 'npm', 'nulweld', 'package.json'), '{ invalid json', 'utf8');

      assert.throws(
        () => bumpWorkspaceVersions('0.2.0', { rootDir: tmpBump, silent: true }),
        /Failed to parse JSON manifest/i,
      );
      assert.equal(JSON.parse(fs.readFileSync(path.join(tmpBump, 'package.json'), 'utf8')).version, '0.1.0');
      assert.equal(JSON.parse(fs.readFileSync(path.join(tmpBump, 'nulweld.json'), 'utf8')).version, '0.1.0');
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(tmpBump, 'packages', 'core', 'package.json'), 'utf8')).version,
        '0.1.0',
      );

      // 2. sortForPublish rejects unknown package names or empty --only set
      const sampleRecords = [
        { name: '@nulweld/web', outDir: tmpVal },
        { name: '@nulweld/components', outDir: tmpVal },
      ];
      assert.throws(
        () => sortForPublish(sampleRecords, new Set(['@nulweld/typo'])),
        /Unknown package name\(s\) in --only: @nulweld\/typo/,
      );
      assert.throws(
        () => sortForPublish(sampleRecords, new Set()),
        /--only requires at least one package name/i,
      );

      // 3. L-3: validatePublishablePackages checks engines.node >= 24 and optional/bundled/bundle/overrides
      const makePkgDir = (sub, manifest) => {
        const dir = path.join(tmpVal, sub);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'LICENSE'), 'MIT\n', 'utf8');
        fs.writeFileSync(path.join(dir, 'README.md'), '# Test\n', 'utf8');
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
        return dir;
      };
      const baseValid = {
        name: '@nulweld/sample',
        version: '0.1.0',
        license: 'MIT',
        homepage: 'https://nulweld.dev',
        repository: { type: 'git', url: 'https://example.test/repo.git' },
        bugs: { url: 'https://example.test/issues' },
        publishConfig: { access: 'public' },
        engines: { node: '>=24.0.0' },
        dependencies: {},
        devDependencies: {},
      };

      const oldNodeDir = makePkgDir('old-node', { ...baseValid, engines: { node: '>=22.0.0' } });
      const oldNodeRes = validatePublishablePackages([{ name: '@nulweld/sample', outDir: oldNodeDir }]);
      assert.equal(oldNodeRes.ok, false);
      assert.ok(oldNodeRes.errors.some((e) => /engines\.node.*>= 24/i.test(e)));

      const optDepDir = makePkgDir('opt-dep', {
        ...baseValid,
        optionalDependencies: { fsevents: '^2.0.0' },
        bundledDependencies: ['foo'],
        bundleDependencies: true,
        overrides: { bar: '1.0.0' },
      });
      const optDepRes = validatePublishablePackages([{ name: '@nulweld/sample', outDir: optDepDir }]);
      assert.equal(optDepRes.ok, false);
      assert.ok(optDepRes.errors.some((e) => /optionalDependencies/.test(e)));
      assert.ok(optDepRes.errors.some((e) => /bundledDependencies/.test(e)));
      assert.ok(optDepRes.errors.some((e) => /bundleDependencies/.test(e)));
      assert.ok(optDepRes.errors.some((e) => /overrides/.test(e)));
    } finally {
      fs.rmSync(tmpBump, { recursive: true, force: true });
      fs.rmSync(tmpVal, { recursive: true, force: true });
    }
  });

  it('M-16: exports "./package.json" in all 12 packages/*/package.json manifests and resolves via createRequire', () => {
    const tmpNm = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-m16-exports-'));
    try {
      const pkgFolders = [
        'core',
        'router',
        'i18n',
        'http',
        'schema',
        'orm',
        'server',
        'devtools',
        'admin',
        'styles',
        'components',
        'cli',
      ];
      const names = [];
      for (const folder of pkgFolders) {
        const manifestPath = path.join(REPO_ROOT, 'packages', folder, 'package.json');
        const pkg = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        assert.equal(
          pkg.exports?.['./package.json'],
          './package.json',
          `packages/${folder}/package.json must export "./package.json": "./package.json"`,
        );
        names.push(pkg.name);
        // Copy manifest into synthetic node_modules/@nulweld/<subname>/package.json
        const destDir = path.join(tmpNm, 'node_modules', ...pkg.name.split('/'));
        fs.mkdirSync(destDir, { recursive: true });
        fs.writeFileSync(path.join(destDir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n', 'utf8');
      }

      const consumerAnchor = path.join(tmpNm, 'app.mjs');
      fs.writeFileSync(consumerAnchor, 'export {};\n', 'utf8');
      const req = createRequire(consumerAnchor);
      for (const pkgName of names) {
        const resolved = req.resolve(`${pkgName}/package.json`);
        assert.ok(resolved.endsWith('package.json'), `Expected ${pkgName}/package.json to resolve`);
      }
    } finally {
      fs.rmSync(tmpNm, { recursive: true, force: true });
    }
  });

  it('M-12, L-6 & wrapper READMEs: wrapper bins propagate signal/non-zero exit codes, pack --help documents --include-wrappers, and READMEs note peerDependencies', () => {
    // 1. M-12: Test both npm/nulweld/bin.mjs and npm/create-nulweld/bin.mjs with a child that exits non-zero or by signal
    const tmpBin = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-m12-bin-'));
    try {
      const fakeCliDir = path.join(tmpBin, 'node_modules', '@nulweld', 'cli');
      fs.mkdirSync(fakeCliDir, { recursive: true });
      fs.writeFileSync(
        path.join(fakeCliDir, 'package.json'),
        JSON.stringify({ name: '@nulweld/cli', version: '0.1.0', type: 'module', exports: { './nulweld.mjs': './nulweld.mjs' } }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(fakeCliDir, 'nulweld.mjs'),
        `if (process.argv.includes('--kill-self')) { process.kill(process.pid, 'SIGTERM'); } else { process.exit(7); }\n`,
        'utf8',
      );

      for (const relBin of ['npm/nulweld/bin.mjs', 'npm/create-nulweld/bin.mjs']) {
        const destBin = path.join(tmpBin, path.basename(path.dirname(relBin)) + '-bin.mjs');
        fs.copyFileSync(path.join(REPO_ROOT, relBin), destBin);

        // Non-zero exit propagation
        const exitRes = spawnSync(process.execPath, [destBin, '--help'], { cwd: tmpBin, encoding: 'utf8' });
        assert.equal(exitRes.status, 7, `${relBin} must propagate non-zero child exit code`);

        // Signal termination MUST NEVER exit 0
        const sigRes = spawnSync(process.execPath, [destBin, '--kill-self'], { cwd: tmpBin, encoding: 'utf8' });
        assert.notEqual(sigRes.status, 0, `${relBin} must NOT exit 0 when child terminates via SIGTERM`);
        if (process.platform !== 'win32') {
          assert.equal(sigRes.status, 128 + os.constants.signals.SIGTERM);
        }

        // Source code explicitly maps res.signal -> 128 + os.constants.signals[res.signal] and defaults res.status ?? 1
        const binSrc = fs.readFileSync(path.join(REPO_ROOT, relBin), 'utf8');
        assert.match(binSrc, /if\s*\(\s*res\.signal\s*\)/);
        assert.match(binSrc, /128\s*\+\s*\(os\.constants\.signals\[res\.signal\]\s*\?\?\s*1\)/);
        assert.match(binSrc, /res\.status\s*\?\?\s*1/);
      }
    } finally {
      fs.rmSync(tmpBin, { recursive: true, force: true });
    }

    // 2. L-6: pack-packages.mjs --help includes --include-wrappers
    const helpRes = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'pack-packages.mjs'), '--help'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--include-wrappers/);

    // 3. Wrapper READMEs document yarn/pnpm/--legacy-peer-deps and npx @nulweld/cli
    for (const relReadme of ['npm/nulweld/README.md', 'npm/create-nulweld/README.md']) {
      const readme = fs.readFileSync(path.join(REPO_ROOT, relReadme), 'utf8');
      assert.match(readme, /yarn/i, `${relReadme} should mention yarn`);
      assert.match(readme, /pnpm/i, `${relReadme} should mention pnpm`);
      assert.match(readme, /--legacy-peer-deps/, `${relReadme} should mention --legacy-peer-deps`);
      assert.match(readme, /npx @nulweld\/cli/, `${relReadme} should mention npx @nulweld/cli`);
    }

    // 4. H-1 smoke-test part: publish-packages.mjs verifies DevTools portal HTML + served JS assets
    const publishSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'publish-packages.mjs'), 'utf8');
    assert.match(publishSrc, /renderDevToolsHtml/);
    assert.match(publishSrc, /serveDevToolsAssetResponse/);
    assert.match(publishSrc, /devtools\/client\/app\.js/);
    assert.match(publishSrc, /components\/services\.js/);
    assert.match(publishSrc, /components\/components\/button\.js/);
  });

  it('H-11 & L-10: validateStagedPackage rejects missing local relative imports, accepts .d.ts -> .js/.d.ts, ignores __unresolved_peer__ sentinel, imports staged @nulweld/* entrypoints, and bumps plugin manifests', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-h11-l10-'));
    try {
      const writeFile = (rel, content) => {
        const full = path.join(tmp, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n', 'utf8');
      };

      // 1. Missing local ./missing.js import in staged JS file MUST be rejected
      const brokenJsDir = path.join(tmp, 'broken-js');
      writeFile('broken-js/package.json', {
        name: '@nulweld/broken',
        version: '0.1.0',
        type: 'module',
        main: './index.js',
        exports: { '.': './index.js' },
      });
      writeFile('broken-js/index.js', `export { x } from './missing.js';\n`);
      const brokenJsErrors = validateStagedPackage(
        { dirName: 'broken', name: '@nulweld/broken', pkg: {} },
        brokenJsDir,
      );
      assert.ok(
        brokenJsErrors.some((e) => /missing local relative specifier "\.\/missing\.js"/i.test(e)),
        `Expected missing local ./missing.js error, got: ${JSON.stringify(brokenJsErrors)}`,
      );

      // 2. Missing local import in staged .d.ts file MUST be rejected, while .d.ts importing ./types-only.js
      //    when ./types-only.d.ts exists AND synthetic __unresolved_peer__ sentinel MUST pass
      const dtsDir = path.join(tmp, 'dts-check');
      writeFile('dts-check/package.json', {
        name: '@nulweld/dts-ok',
        version: '0.1.0',
        type: 'module',
        main: './index.js',
        types: './index.d.ts',
        exports: { '.': { types: './index.d.ts', default: './index.js' } },
      });
      writeFile(
        'dts-check/index.js',
        `export const sentinel = (() => { try { return new URL(import.meta.resolve("@nulweld/web")); } catch { return new URL("./__unresolved_peer__", import.meta.url); } })();\n`,
      );
      writeFile('dts-check/types-only.d.ts', 'export interface Foo { id: string; }\n');
      writeFile('dts-check/index.d.ts', `export type { Foo } from './types-only.js';\n`);
      const dtsOkErrors = validateStagedPackage(
        { dirName: 'dts-ok', name: '@nulweld/dts-ok', pkg: {} },
        dtsDir,
      );
      assert.deepEqual(dtsOkErrors, [], `Expected valid .d.ts + __unresolved_peer__ sentinel to pass, got: ${JSON.stringify(dtsOkErrors)}`);

      writeFile('dts-check/index.d.ts', `export type { Ghost } from './ghost.js';\n`);
      const dtsMissingErrors = validateStagedPackage(
        { dirName: 'dts-ok', name: '@nulweld/dts-ok', pkg: {} },
        dtsDir,
      );
      assert.ok(
        dtsMissingErrors.some((e) => /missing local relative specifier "\.\/ghost\.js"/i.test(e)),
        `Expected missing .d.ts import error, got: ${JSON.stringify(dtsMissingErrors)}`,
      );

      // 3. Stage all 12 real packages into isolated node_modules/@nulweld/* and import entrypoints natively
      const stageOut = path.join(tmp, 'staged-all');
      const staged = packPackages({ rootDir: REPO_ROOT, outDir: stageOut, silent: true });
      assert.equal(staged.ok, true);
      const nmRoot = path.join(tmp, 'import-probe');
      for (const rec of staged.packages) {
        const dest = path.join(nmRoot, 'node_modules', ...rec.name.split('/'));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.cpSync(rec.outDir, dest, { recursive: true });
      }
      const probeScript = `
        const checks = [
          ['@nulweld/web', 'signal'],
          ['@nulweld/web', 'HEAD_TOKEN'],
          ['@nulweld/schema', 's'],
          ['@nulweld/router', 'createRouter'],
          ['@nulweld/i18n', 'createI18n'],
          ['@nulweld/http', 'createTypedClient'],
          ['@nulweld/orm', 'DataSource'],
          ['@nulweld/server', 'createServer'],
          ['@nulweld/server', 'compress'],
          ['@nulweld/components', 'NcButton'],
        ];
        for (const [spec, sym] of checks) {
          const mod = await import(spec);
          if (!(sym in mod)) throw new Error('Missing export ' + sym + ' in ' + spec);
        }
        console.log('STAGED_IMPORTS_OK');
      `;
      const probeRes = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
        cwd: nmRoot,
        encoding: 'utf8',
      });
      assert.equal(probeRes.status, 0, `Staged @nulweld/* ESM import failed:\n${probeRes.stderr}\n${probeRes.stdout}`);
      assert.ok(probeRes.stdout.includes('STAGED_IMPORTS_OK'));

      // 4. L-10: bumpWorkspaceVersions updates plugins/nulweld/plugin.json & .claude-plugin/plugin.json
      const bumpRoot = path.join(tmp, 'bump-plugins');
      writeFile('bump-plugins/package.json', { name: 'root', version: '0.1.0' });
      writeFile('bump-plugins/nulweld.json', { name: 'root', version: '0.1.0' });
      writeFile('bump-plugins/plugins/nulweld/plugin.json', { name: 'nulweld', version: '0.1.0' });
      writeFile('bump-plugins/plugins/nulweld/.claude-plugin/plugin.json', { name: 'nulweld', version: '0.1.0' });

      const bumpRes = bumpWorkspaceVersions('0.3.0', { rootDir: bumpRoot, silent: true });
      assert.ok(bumpRes.updatedFiles.includes('plugins/nulweld/plugin.json'));
      assert.ok(bumpRes.updatedFiles.includes('plugins/nulweld/.claude-plugin/plugin.json'));
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(bumpRoot, 'plugins', 'nulweld', 'plugin.json'), 'utf8')).version,
        '0.3.0',
      );
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(bumpRoot, 'plugins', 'nulweld', '.claude-plugin', 'plugin.json'), 'utf8')).version,
        '0.3.0',
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('M-4 & M-7: preserves tsx-compiler.mjs meta-URL rewrite on pack and enforces Phase 1 symlink/regular-file guards in bumpWorkspaceVersions', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-m4-m7-'));
    try {
      const writeFile = (rel, content) => {
        const full = path.join(tmp, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n', 'utf8');
      };

      // 1. M-4 packaging invariant: staged cli/tsx-compiler.mjs rewrites new URL('../server/decorator-compiler.mjs', import.meta.url)
      //    to import.meta.resolve("@nulweld/server/decorator-compiler.mjs") and executes cleanly both with & without @nulweld/server
      const stageOut = path.join(tmp, 'staged');
      const staged = packPackages({ rootDir: REPO_ROOT, outDir: stageOut, silent: true });
      assert.equal(staged.ok, true);

      const stagedTsxCompiler = fs.readFileSync(path.join(stageOut, 'cli', 'tsx-compiler.mjs'), 'utf8');
      assert.ok(
        stagedTsxCompiler.includes('import.meta.resolve("@nulweld/server/decorator-compiler.mjs")'),
        'staged cli/tsx-compiler.mjs must rewrite new URL("../server/decorator-compiler.mjs", import.meta.url) to import.meta.resolve("@nulweld/server/decorator-compiler.mjs")',
      );
      assert.ok(
        stagedTsxCompiler.includes("requireFromHere('@nulweld/server/decorator-compiler.mjs')") ||
          stagedTsxCompiler.includes('requireFromHere("@nulweld/server/decorator-compiler.mjs")'),
        'staged cli/tsx-compiler.mjs must rewrite createRequire specifier to @nulweld/server/decorator-compiler.mjs',
      );
      assert.equal(
        stagedTsxCompiler.includes('../server/decorator-compiler.mjs'),
        false,
        'staged cli/tsx-compiler.mjs must contain zero unrewritten ../server/decorator-compiler.mjs references',
      );

      // Verify staged @nulweld/cli + @nulweld/server installed together resolves defaultHref cleanly
      const nmWithServer = path.join(tmp, 'with-server');
      fs.cpSync(path.join(stageOut, 'cli'), path.join(nmWithServer, 'node_modules', '@nulweld', 'cli'), { recursive: true });
      fs.cpSync(path.join(stageOut, 'server'), path.join(nmWithServer, 'node_modules', '@nulweld', 'server'), { recursive: true });
      const withRes = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { preloadDecoratorCompiler } from '@nulweld/cli/tsx-compiler.mjs'; const mod = await preloadDecoratorCompiler({ required: true }); console.log(typeof mod.transformDecoratorsDetailed);`,
        ],
        { cwd: nmWithServer, encoding: 'utf8' },
      );
      assert.equal(withRes.status, 0, `Staged preload with @nulweld/server failed:\n${withRes.stderr}`);
      assert.equal(withRes.stdout.trim(), 'function');

      // 2. M-7 Case A: symlinked/junctioned apps/demo refuses bump in Phase 1 without mutating package.json or external version.ts
      const externalDemo = path.join(tmp, 'external-demo');
      fs.mkdirSync(externalDemo, { recursive: true });
      const externalVersionPath = path.join(externalDemo, 'version.ts');
      fs.writeFileSync(externalVersionPath, "export const NULWELD_VERSION = 'external-untouched';\n", 'utf8');

      const repoSymlinkDemo = path.join(tmp, 'repo-symlink-demo');
      writeFile('repo-symlink-demo/package.json', { name: 'root', version: '0.1.0' });
      writeFile('repo-symlink-demo/nulweld.json', { name: 'root', version: '0.1.0' });
      writeFile('repo-symlink-demo/plugins/nulweld/plugin.json', { name: 'nulweld', version: '0.1.0' });
      fs.mkdirSync(path.join(repoSymlinkDemo, 'apps'), { recursive: true });
      fs.symlinkSync(
        externalDemo,
        path.join(repoSymlinkDemo, 'apps', 'demo'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );

      assert.throws(
        () => bumpWorkspaceVersions('0.9.0', { rootDir: repoSymlinkDemo, silent: true }),
        /symlink/i,
      );
      assert.equal(
        fs.readFileSync(externalVersionPath, 'utf8'),
        "export const NULWELD_VERSION = 'external-untouched';\n",
        'External version.ts behind symlinked apps/demo must NEVER be overwritten',
      );
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(repoSymlinkDemo, 'package.json'), 'utf8')).version,
        '0.1.0',
        'package.json must stay untouched when Phase 1 rejects symlinked apps/demo',
      );
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(repoSymlinkDemo, 'nulweld.json'), 'utf8')).version,
        '0.1.0',
      );
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(repoSymlinkDemo, 'plugins', 'nulweld', 'plugin.json'), 'utf8')).version,
        '0.1.0',
      );

      // 3. M-7 Case B: symlinked/junctioned apps ancestor refuses bump in Phase 1 without mutating package.json or external target
      const externalApps = path.join(tmp, 'external-apps');
      fs.mkdirSync(path.join(externalApps, 'demo'), { recursive: true });
      const externalAppsVer = path.join(externalApps, 'demo', 'version.ts');
      fs.writeFileSync(externalAppsVer, "export const NULWELD_VERSION = 'external-apps-untouched';\n", 'utf8');

      const repoSymlinkApps = path.join(tmp, 'repo-symlink-apps');
      writeFile('repo-symlink-apps/package.json', { name: 'root', version: '0.1.0' });
      fs.symlinkSync(
        externalApps,
        path.join(repoSymlinkApps, 'apps'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );

      assert.throws(
        () => bumpWorkspaceVersions('0.9.0', { rootDir: repoSymlinkApps, silent: true }),
        /symlink/i,
      );
      assert.equal(fs.readFileSync(externalAppsVer, 'utf8'), "export const NULWELD_VERSION = 'external-apps-untouched';\n");
      assert.equal(JSON.parse(fs.readFileSync(path.join(repoSymlinkApps, 'package.json'), 'utf8')).version, '0.1.0');

      // 4. M-7 Case C: directory at apps/demo/version.ts refuses bump in Phase 1 without mutating package.json/nulweld.json/plugins
      const repoDirVersion = path.join(tmp, 'repo-dir-version');
      writeFile('repo-dir-version/package.json', { name: 'root', version: '0.1.0' });
      writeFile('repo-dir-version/nulweld.json', { name: 'root', version: '0.1.0' });
      writeFile('repo-dir-version/plugins/nulweld/plugin.json', { name: 'nulweld', version: '0.1.0' });
      fs.mkdirSync(path.join(repoDirVersion, 'apps', 'demo', 'version.ts'), { recursive: true });

      assert.throws(
        () => bumpWorkspaceVersions('0.9.0', { rootDir: repoDirVersion, silent: true }),
        /non-regular/i,
      );
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(repoDirVersion, 'package.json'), 'utf8')).version,
        '0.1.0',
        'package.json must stay untouched when Phase 1 rejects directory apps/demo/version.ts',
      );
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(repoDirVersion, 'nulweld.json'), 'utf8')).version,
        '0.1.0',
      );
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(repoDirVersion, 'plugins', 'nulweld', 'plugin.json'), 'utf8')).version,
        '0.1.0',
      );

      // 5. M-7 Case D: directory at apps/demo/llms.txt refuses bump in Phase 1 without mutating package.json or version.ts
      const repoDirLlms = path.join(tmp, 'repo-dir-llms');
      writeFile('repo-dir-llms/package.json', { name: 'root', version: '0.1.0' });
      writeFile('repo-dir-llms/apps/demo/version.ts', "export const NULWELD_VERSION = '0.1.0';\n");
      fs.mkdirSync(path.join(repoDirLlms, 'apps', 'demo', 'llms.txt'), { recursive: true });

      assert.throws(
        () => bumpWorkspaceVersions('0.9.0', { rootDir: repoDirLlms, silent: true }),
        /non-regular/i,
      );
      assert.equal(JSON.parse(fs.readFileSync(path.join(repoDirLlms, 'package.json'), 'utf8')).version, '0.1.0');
      assert.equal(
        fs.readFileSync(path.join(repoDirLlms, 'apps', 'demo', 'version.ts'), 'utf8'),
        "export const NULWELD_VERSION = '0.1.0';\n",
      );

      // 6. M-7 Case E (when OS allows file symlinks): symlinked apps/demo/version.ts refuses bump in Phase 1
      const repoFileSymlink = path.join(tmp, 'repo-file-symlink');
      writeFile('repo-file-symlink/package.json', { name: 'root', version: '0.1.0' });
      fs.mkdirSync(path.join(repoFileSymlink, 'apps', 'demo'), { recursive: true });
      let fileSymlinkCreated = false;
      try {
        fs.symlinkSync(externalVersionPath, path.join(repoFileSymlink, 'apps', 'demo', 'version.ts'), 'file');
        fileSymlinkCreated = true;
      } catch {}
      if (fileSymlinkCreated) {
        assert.throws(
          () => bumpWorkspaceVersions('0.9.0', { rootDir: repoFileSymlink, silent: true }),
          /symlink/i,
        );
        assert.equal(fs.readFileSync(externalVersionPath, 'utf8'), "export const NULWELD_VERSION = 'external-untouched';\n");
        assert.equal(JSON.parse(fs.readFileSync(path.join(repoFileSymlink, 'package.json'), 'utf8')).version, '0.1.0');
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
