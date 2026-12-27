#!/usr/bin/env node
/**
 * Zero-dependency .d.ts integrity & hazard checker for Nulweld packages.
 *
 * 1. Runs `tests/cli/dts-check.test.mjs` for full export parity.
 * 2. Scans all `packages/**\/*.d.ts` for TS2484-class duplicate export conflicts
 *    (local `export interface/type/class/const/function X` colliding with
 *    `export { X } from '...'` in the same file).
 * 3. Verifies every `types` path in `packages/*\/package.json` exists on disk.
 * 4. Runs `tsc --noEmit` automatically if `tsc` is available on PATH (optional).
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const PACKAGES_DIR = path.join(REPO_ROOT, 'packages');

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\r\n]*/g, '');
}

function walkDts(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkDts(full, out);
    else if (entry.name.endsWith('.d.ts') || entry.name.endsWith('.d.mts')) out.push(full);
  }
  return out;
}

function collectExportTypesPaths(node, out) {
  if (!node || typeof node !== 'object') return;
  if (typeof node.types === 'string') out.push(node.types);
  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') collectExportTypesPaths(val, out);
  }
}

let failures = 0;

// 1. Run existing dts-check test suite
console.log('[check-dts] Running tests/cli/dts-check.test.mjs...');
const testRun = spawnSync(process.execPath, ['--test', 'tests/cli/dts-check.test.mjs'], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
});
if (testRun.status !== 0) {
  failures++;
  console.error('[check-dts] FAILED tests/cli/dts-check.test.mjs:');
  if (testRun.stdout) console.error(testRun.stdout);
  if (testRun.stderr) console.error(testRun.stderr);
} else {
  console.log('[check-dts] tests/cli/dts-check.test.mjs PASSED');
}

// 2. Check package.json types targets & duplicate re-export collisions (TS2484 class)
const dtsFiles = walkDts(PACKAGES_DIR);
for (const file of dtsFiles) {
  const rel = path.relative(REPO_ROOT, file).split(path.sep).join('/');
  const clean = stripComments(fs.readFileSync(file, 'utf8'));

  const localDecls = new Set();
  const declRe =
    /\bexport\s+(?:declare\s+)?(?:abstract\s+)?(?:const|let|var|function|class|interface|type|enum|namespace)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  let m;
  while ((m = declRe.exec(clean)) !== null) {
    localDecls.add(m[1]);
  }

  const reExportRe = /\bexport\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"][^'"]+['"]/g;
  while ((m = reExportRe.exec(clean)) !== null) {
    for (const part of m[1].split(',')) {
      const cleaned = part.replace(/\btype\s+/g, '').trim();
      if (!cleaned) continue;
      const asMatch = /\bas\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cleaned);
      const exportedName = asMatch ? asMatch[1] : (/^([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cleaned)?.[1] || null);
      if (exportedName && localDecls.has(exportedName)) {
        failures++;
        console.error(
          `[check-dts] TS2484 hazard in ${rel}: "${exportedName}" is both declared locally and re-exported with "export { ... } from ..."`,
        );
      }
    }
  }
}

for (const entry of fs.readdirSync(PACKAGES_DIR, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const pkgDir = path.join(PACKAGES_DIR, entry.name);
  const pkgPath = path.join(pkgDir, 'package.json');
  if (!fs.existsSync(pkgPath)) continue;
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const typeTargets = [];
  if (typeof pkg.types === 'string') typeTargets.push(pkg.types);
  if (pkg.exports) collectExportTypesPaths(pkg.exports, typeTargets);
  for (const relTarget of typeTargets) {
    if (relTarget.includes('*')) continue;
    const absTarget = path.resolve(pkgDir, relTarget);
    if (!fs.existsSync(absTarget)) {
      failures++;
      console.error(`[check-dts] Missing types target "${relTarget}" declared in packages/${entry.name}/package.json`);
    }
  }
}

// 3. Optional tsc --noEmit if globally installed on developer machine
const tscBin = process.platform === 'win32' ? 'tsc.cmd' : 'tsc';
const tscProbe = spawnSync(tscBin, ['--version'], { cwd: REPO_ROOT, encoding: 'utf8', shell: process.platform === 'win32' });
if (tscProbe.status === 0) {
  console.log(`[check-dts] Found ${tscProbe.stdout.trim()}; running tsc --noEmit...`);
  const tscRun = spawnSync(tscBin, ['--noEmit', '-p', 'tsconfig.json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (tscRun.status !== 0) {
    failures++;
    console.error('[check-dts] tsc --noEmit reported errors:');
    if (tscRun.stdout) console.error(tscRun.stdout);
    if (tscRun.stderr) console.error(tscRun.stderr);
  } else {
    console.log('[check-dts] tsc --noEmit PASSED');
  }
} else {
  console.log('[check-dts] Global tsc not installed (expected in zero-dep setup); skipped tsc --noEmit.');
}

if (failures > 0) {
  console.error(`[check-dts] FAILED with ${failures} issue(s).`);
  process.exit(1);
}
console.log(`[check-dts] OK (${dtsFiles.length} .d.ts files checked).`);
