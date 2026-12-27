import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extractRequireAndCreateRequireSpecifiers,
  packPackages,
} from '../../scripts/pack-packages.mjs';
import { extractImportSpecifiers } from '../../packages/cli/lib/lexer.mjs';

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
        '@nulweld/devtools',
        '@nulweld/http',
        '@nulweld/i18n',
        '@nulweld/orm',
        '@nulweld/router',
        '@nulweld/schema',
        '@nulweld/server',
        '@nulweld/styles',
        '@nulweld/ui',
        '@nulweld/web',
      ]);

      // 1. Verify specific high-signal rewrites
      const stagedButton = fs.readFileSync(path.join(tmpOut, 'ui', 'components', 'button.js'), 'utf8');
      assert.ok(
        stagedButton.includes("'@nulweld/web'") || stagedButton.includes('"@nulweld/web"'),
        'packages/ui/components/button.js should rewrite ../../core/index.js to @nulweld/web',
      );
      assert.equal(
        stagedButton.includes('../../core/index.js'),
        false,
        'packages/ui/components/button.js must not retain ../../core/index.js',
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
      assert.ok(stagedDevToolsClient.includes('@nulweld/ui'));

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
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });
});
