import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const PACKAGES_DIR = path.join(REPO_ROOT, 'packages');

function walkDtsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkDtsFiles(full, out);
    else if (entry.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

function collectDeclaredExportNames(dtsSource) {
  const names = new Set();
  const stripped = dtsSource
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\r\n]*/g, '');

  const declRe =
    /\bexport\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:const|let|var|function|class|interface|type|enum|namespace)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  let m;
  while ((m = declRe.exec(stripped)) !== null) {
    names.add(m[1]);
  }

  const braceRe = /\bexport\s+(?:type\s+)?\{([^}]+)\}/g;
  while ((m = braceRe.exec(stripped)) !== null) {
    for (const part of m[1].split(',')) {
      const cleaned = part.replace(/\btype\s+/g, '').trim();
      if (!cleaned) continue;
      const asMatch = /\bas\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cleaned);
      if (asMatch) names.add(asMatch[1]);
      else {
        const ident = /^([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cleaned);
        if (ident) names.add(ident[1]);
      }
    }
  }
  return names;
}

describe('TypeScript Declaration (.d.ts) Integrity & Export Parity', () => {
  it('ensures every tsconfig.json path mapping and package.json types target exists on disk', () => {
    const tsconfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'tsconfig.json'), 'utf8'));
    for (const [spec, targets] of Object.entries(tsconfig.compilerOptions.paths || {})) {
      for (const rel of targets) {
        const checkRel = rel.endsWith('/*') ? rel.slice(0, -2) : rel;
        const abs = path.resolve(REPO_ROOT, checkRel);
        assert.ok(fs.existsSync(abs), `tsconfig.json path "${spec}" -> "${rel}" does not exist`);
      }
    }

    for (const entry of fs.readdirSync(PACKAGES_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgDir = path.join(PACKAGES_DIR, entry.name);
      const pkgPath = path.join(pkgDir, 'package.json');
      if (!fs.existsSync(pkgPath)) continue;
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (typeof pkg.types === 'string') {
        assert.ok(
          fs.existsSync(path.resolve(pkgDir, pkg.types)),
          `${pkg.name}: package.json "types" target "${pkg.types}" does not exist`,
        );
      }
      if (pkg.exports && typeof pkg.exports === 'object') {
        for (const [sub, target] of Object.entries(pkg.exports)) {
          if (target && typeof target === 'object' && typeof target.types === 'string') {
            assert.ok(
              fs.existsSync(path.resolve(pkgDir, target.types)),
              `${pkg.name} export "${sub}": types target "${target.types}" does not exist`,
            );
          }
        }
      }
    }
  });

  it('prevents TS2484 duplicate local-declaration vs re-export collisions across all .d.ts files', () => {
    const dtsFiles = walkDtsFiles(PACKAGES_DIR);
    assert.ok(dtsFiles.length >= 10);

    for (const file of dtsFiles) {
      const src = fs.readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\r\n]*/g, '');

      const localExports = new Set();
      const localRe =
        /\bexport\s+(?:declare\s+)?(?:abstract\s+)?(?:const|let|var|function|class|interface|type|enum|namespace)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
      let m;
      while ((m = localRe.exec(src)) !== null) {
        localExports.add(m[1]);
      }

      const reExportRe = /\bexport\s+(?:type\s+)?\{([^}]+)\}\s*from\s*['"][^'"]+['"]/g;
      while ((m = reExportRe.exec(src)) !== null) {
        for (const part of m[1].split(',')) {
          const cleaned = part.replace(/\btype\s+/g, '').trim();
          if (!cleaned) continue;
          const asMatch = /\bas\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cleaned);
          const exportedName = asMatch ? asMatch[1] : cleaned;
          assert.equal(
            localExports.has(exportedName),
            false,
            `TS2484 collision in ${path.relative(REPO_ROOT, file)}: "${exportedName}" is both locally declared and re-exported from another module`,
          );
        }
      }
    }
  });

  it('verifies packages/core/index.d.ts fixes TS2344 SimpleChanges constraint & getSsrState undefined overload', () => {
    const coreDts = fs.readFileSync(path.join(PACKAGES_DIR, 'core', 'index.d.ts'), 'utf8');
    assert.equal(
      /export type SimpleChanges<P extends Record<string, any>/.test(coreDts),
      false,
      'SimpleChanges<P> must not impose extends Record<string, any> while Component<P> is unconstrained (TS2344)',
    );
    assert.ok(
      /export function getSsrState<T = any>\(\s*fallback:\s*undefined,\s*options\?:/.test(coreDts),
      'getSsrState must include an overload accepting fallback: undefined with options',
    );
  });

  it('verifies runtime export parity against index.d.ts across official runtime packages', async () => {
    const runtimePackages = ['core', 'router', 'i18n', 'http', 'schema', 'orm', 'server', 'ui', 'devtools', 'admin'];
    for (const dirName of runtimePackages) {
      const entryJs = path.join(PACKAGES_DIR, dirName, 'index.js');
      const entryDts = path.join(PACKAGES_DIR, dirName, 'index.d.ts');
      const mod = await import(pathToFileURL(entryJs).href);
      let dtsText = fs.readFileSync(entryDts, 'utf8');
      // Include `export * from './...'` targets in declaration set
      const starRe = /\bexport\s+\*\s+from\s+['"](\.[^'"]+)['"]/g;
      let m;
      while ((m = starRe.exec(dtsText)) !== null) {
        const subFile = path.resolve(path.dirname(entryDts), m[1].replace(/\.js$/, '.d.ts'));
        if (fs.existsSync(subFile)) {
          dtsText += '\n' + fs.readFileSync(subFile, 'utf8');
        }
      }
      const declared = collectDeclaredExportNames(dtsText);
      const missing = [];
      for (const key of Object.keys(mod)) {
        if (key === 'default') continue;
        if (!declared.has(key)) {
          missing.push(key);
        }
      }
      assert.deepEqual(
        missing,
        [],
        `packages/${dirName}/index.d.ts is missing declarations for runtime exports: ${missing.join(', ')}`,
      );
    }
  });
});
