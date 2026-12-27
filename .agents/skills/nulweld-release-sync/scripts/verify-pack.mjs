#!/usr/bin/env node
/**
 * Zero-dependency standalone npm pack verifier for `@nulweld/*`.
 *
 * Stages all packages via `scripts/pack-packages.mjs` into an isolated OS temp
 * directory, verifies zero escaping relative imports or `new URL('../...')`
 * references remain, checks zero-dep manifest invariants and `@nulweld/*`
 * peerDependencies declarations, then cleans up the temp directory.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  extractImportSpecifiers,
  extractRequireSpecifiers,
} from '../../../../packages/cli/lib/lexer.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../../..');

const CHECK_EXT_RE = /\.(?:m?js|cjs|mts|d\.ts|d\.mts)$/i;
const FORBIDDEN_SCRIPTS = new Set([
  'preinstall',
  'install',
  'postinstall',
  'preprepare',
  'prepare',
  'postprepare',
  'prepublish',
]);

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function isInside(rootDir, targetPath) {
  const r = process.platform === 'win32' ? path.resolve(rootDir).toLowerCase() : path.resolve(rootDir);
  const t = process.platform === 'win32' ? path.resolve(targetPath).toLowerCase() : path.resolve(targetPath);
  const rel = path.relative(r, t);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function barePackageRoot(specifier) {
  if (!specifier.startsWith('@nulweld/')) return null;
  const parts = specifier.split('/');
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-pack-verify-'));
let errors = 0;

try {
  console.log(`[verify-pack] Staging @nulweld/* packages into ${tmpDir}...`);
  const packRun = spawnSync(
    process.execPath,
    ['scripts/pack-packages.mjs', '--out', tmpDir],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  if (packRun.status !== 0) {
    console.error('[verify-pack] scripts/pack-packages.mjs FAILED:');
    if (packRun.stdout) console.error(packRun.stdout);
    if (packRun.stderr) console.error(packRun.stderr);
    process.exit(1);
  }

  const pkgDirs = fs
    .readdirSync(tmpDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  let filesChecked = 0;

  for (const entry of pkgDirs) {
    const pkgRoot = path.join(tmpDir, entry.name);
    const manifestPath = path.join(pkgRoot, 'package.json');
    if (!fs.existsSync(manifestPath)) continue;
    const pkg = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const pkgName = pkg.name || entry.name;

    // 1. Zero-dep manifest checks
    if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
      errors++;
      console.error(`[verify-pack] ${pkgName}: non-empty dependencies in staged package.json`);
    }
    if (pkg.devDependencies && Object.keys(pkg.devDependencies).length > 0) {
      errors++;
      console.error(`[verify-pack] ${pkgName}: non-empty devDependencies in staged package.json`);
    }
    for (const scriptName of Object.keys(pkg.scripts || {})) {
      if (FORBIDDEN_SCRIPTS.has(scriptName)) {
        errors++;
        console.error(`[verify-pack] ${pkgName}: forbidden lifecycle script "${scriptName}"`);
      }
    }

    const declaredPeers = new Set(Object.keys(pkg.peerDependencies || {}));
    const files = walkFiles(pkgRoot);

    for (const file of files) {
      if (!CHECK_EXT_RE.test(file)) continue;
      filesChecked++;
      const relFile = path.relative(pkgRoot, file).split(path.sep).join('/');
      const isDts = /\.d\.m?ts$/i.test(file);
      const src = fs.readFileSync(file, 'utf8');

      // 2. Check ES imports & require specifiers
      const specs = [
        ...extractImportSpecifiers(src),
        ...extractRequireSpecifiers(src),
      ];
      for (const s of specs) {
        if (s.specifier.startsWith('./') || s.specifier.startsWith('../')) {
          const resolved = path.resolve(path.dirname(file), s.specifier);
          if (!isInside(pkgRoot, resolved)) {
            errors++;
            console.error(
              `[verify-pack] ${pkgName}/${relFile}:${s.line} escaping relative import "${s.specifier}"`,
            );
          }
        } else if (!isDts && s.specifier.startsWith('@nulweld/')) {
          const depPkg = barePackageRoot(s.specifier);
          // Ignore browser import-map string literals in HTML/templates; extractImportSpecifiers only parses real imports
          if (depPkg && depPkg !== pkgName && !declaredPeers.has(depPkg)) {
            // Flag runtime imports of sibling @nulweld/* missing from peerDependencies (except CLI templates/scaffolds)
            if (pkgName !== '@nulweld/cli') {
              errors++;
              console.error(
                `[verify-pack] ${pkgName}/${relFile}:${s.line} imports "${depPkg}" but does not list it in peerDependencies`,
              );
            }
          }
        }
      }

      // 3. Check `new URL('../...', import.meta.url)` escapes
      const urlRe = /\bnew\s+URL\(\s*['"](\.\.?\/[^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g;
      let m;
      while ((m = urlRe.exec(src)) !== null) {
        const resolved = path.resolve(path.dirname(file), m[1]);
        if (!isInside(pkgRoot, resolved)) {
          errors++;
          console.error(
            `[verify-pack] ${pkgName}/${relFile}: escaping new URL("${m[1]}", import.meta.url)`,
          );
        }
      }
    }
  }

  if (errors > 0) {
    console.error(`[verify-pack] FAILED with ${errors} error(s) across ${pkgDirs.length} packages.`);
    process.exit(1);
  }
  console.log(
    `[verify-pack] OK (${pkgDirs.length} staged packages, ${filesChecked} files verified, 0 escaping imports).`,
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
