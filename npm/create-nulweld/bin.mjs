#!/usr/bin/env node
/**
 * `npm create nulweld@latest [dir]` launcher.
 * Delegates directly to `@nulweld/cli` (`nulweld init ...`) with zero external dependencies.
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
      'Run with npm 7+ (`npm create nulweld@latest`) or install `@nulweld/cli` directly:\n' +
      '  npx @nulweld/cli init my-app\n',
  );
  process.exit(1);
}

const userArgs = process.argv.slice(2);
const forwarded =
  userArgs[0] === 'init' || userArgs[0] === '--help' || userArgs[0] === '-h'
    ? userArgs
    : ['init', ...userArgs];

const res = spawnSync(process.execPath, [cliEntry, ...forwarded], {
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
