#!/usr/bin/env node
/**
 * Unscoped `nulweld` CLI wrapper (`npx nulweld ...`).
 * Delegates directly to `@nulweld/cli` with zero external dependencies.
 */

import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

function resolveCliEntry() {
  try {
    const resolved = import.meta.resolve('@nulweld/cli/nulweld.mjs');
    if (resolved && resolved.startsWith('file:')) {
      return fileURLToPath(resolved);
    }
  } catch {}
  return null;
}

const cliEntry = resolveCliEntry();
if (!cliEntry) {
  console.error(
    'Error: Peer package "@nulweld/cli" was not found.\n' +
      'Install `@nulweld/cli` (`npm install -D @nulweld/cli`) or run:\n' +
      '  npx @nulweld/cli <command>\n',
  );
  process.exit(1);
}

const res = spawnSync(process.execPath, [cliEntry, ...process.argv.slice(2)], {
  stdio: 'inherit',
  cwd: process.cwd(),
});

if (res.error) {
  console.error(res.error.message || res.error);
  process.exit(1);
}
if (res.signal) {
  process.exit(128 + (os.constants.signals[res.signal] ?? 1));
}
process.exit(res.status ?? 1);
