#!/usr/bin/env node
/**
 * Nulweld Zero-Dependency CLI
 * Commands: init | dev | server | build | add | test | audit | db:generate | db:migrate | db:revert | db:status | db:seed
 * Thin CLI entrypoint & backwards-compatible programmatic re-export facade over `packages/cli/lib/*.mjs`.
 * Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { BOOLEAN_CLI_FLAGS } from './lib/constants.mjs';
import {
  findWorkspaceRoot,
  hasUnsafeRawPath,
  parsePortOption,
  resolveSafePath,
  resolveWorkspacePackageFile,
  toPosix,
} from './lib/utils.mjs';
import { extractImportSpecifiers } from './lib/lexer.mjs';
import { startBackendServer, startDevServer } from './lib/dev-server.mjs';
import { buildProject, compileServerProject } from './lib/builder.mjs';
import { addPackage } from './lib/vendor.mjs';
import { dbGenerate, dbMigrate, dbRevert, dbSeed, dbStatus } from './lib/db.mjs';
import { auditProject, isNodeAllowedFile } from './lib/audit.mjs';
import { initProject, promptInitOptions, VALID_INIT_TEMPLATES, VALID_RENDER_MODES } from './lib/init.mjs';

export {
  hasUnsafeRawPath,
  resolveSafePath,
  extractImportSpecifiers,
  startBackendServer,
  startDevServer,
  compileServerProject,
  buildProject,
  addPackage,
  dbGenerate,
  dbMigrate,
  dbRevert,
  dbStatus,
  dbSeed,
  isNodeAllowedFile,
  auditProject,
  initProject,
  promptInitOptions,
  VALID_INIT_TEMPLATES,
  VALID_RENDER_MODES,
};

// ============================================================================
// TEST RUNNER (`test`)
// ============================================================================

export function runTests({ root = process.cwd(), filter = null } = {}) {
  const rootDir = findWorkspaceRoot(root);
  const testsDir = path.join(rootDir, 'tests');
  if (!fs.existsSync(testsDir)) {
    console.error(`Tests directory not found: ${testsDir}`);
    return { status: 1, files: [] };
  }

  const entries = fs.readdirSync(testsDir, { recursive: true });
  let testFiles = entries
    .map((e) => String(e))
    .filter((e) => e.endsWith('.test.mjs'))
    .map((e) => path.join(testsDir, e))
    .filter((full) => fs.existsSync(full) && fs.statSync(full).isFile())
    .sort();

  if (filter) {
    const needle = filter.toLowerCase();
    testFiles = testFiles.filter((f) => toPosix(f).toLowerCase().includes(needle));
  }

  if (testFiles.length === 0) {
    console.error('No *.test.mjs files found.');
    return { status: 1, files: [] };
  }

  const nodeArgs = [];
  const registerPath = resolveWorkspacePackageFile(rootDir, 'server', 'register.mjs');
  if (registerPath && fs.existsSync(registerPath)) {
    nodeArgs.push('--import', pathToFileURL(registerPath).href);
  }
  nodeArgs.push('--test', ...testFiles);

  const result = spawnSync(process.execPath, nodeArgs, {
    stdio: 'inherit',
    cwd: rootDir,
  });

  return { status: result.status ?? 1, files: testFiles };
}

// ============================================================================
// CLI Argument Parser & Entrypoint
// ============================================================================

function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        if (BOOLEAN_CLI_FLAGS.has(key)) {
          flags[key] = true;
          continue;
        }
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function printHelp() {
  console.log(`
Nulweld & Full-Stack CLI (Zero-Dependency · Native TSX, SCSS, Server & ORM)

Usage:
  npm start                                                                     (runs dev demo --port 3000)
  npm run start:fullstack                                                       (runs full-stack dev + API proxy)
  nulweld init [dir] [--template frontend|fullstack] [--render ssr|spa|api-only] [--name <pkg>] [--yes] [--force]
  nulweld dev [dir=demo] [--port 3000] [--host 127.0.0.1]
                  [--proxy http://...]
                  [--api <serverEntry>] [--api-port 4000] [--ssr] [--decorators|--no-decorators]
  nulweld server <entry> [--watch] [--port 4000] [--host 127.0.0.1] [--decorators|--no-decorators]
  nulweld build [dir=demo] [--out dist] [--api <serverEntry>]
  nulweld db:generate <name> [--config <file>] [--from-db] [--out <dir>] [--format ts|js]
  nulweld db:migrate [--config <file>] [--to <name>]
  nulweld db:revert [--config <file>] [--steps 1]
  nulweld db:status [--config <file>]
  nulweld db:seed [name] [--config <file>]
  nulweld add <localPathOrHttpsUrl> --as <specifier> [--dir .]
  nulweld test [filter]
  nulweld audit [dir=.]
`);
}

async function main() {
  const { positionals, flags } = parseCliArgs(process.argv.slice(2));
  const command = positionals[0];

  if (!command || command === 'help' || flags.help) {
    printHelp();
    process.exit(0);
  }

  switch (command) {
    case 'init': {
      let dir = positionals[1];
      let template = flags.template !== undefined ? flags.template : undefined;
      let render = flags.render !== undefined ? flags.render : undefined;
      let name = flags.name !== undefined ? (typeof flags.name === 'string' ? flags.name : '') : undefined;
      const force = Boolean(flags.force);
      const silent = Boolean(flags.silent);
      const nonInteractive = Boolean(flags.yes || flags['non-interactive'] || flags['no-interactive']);
      const isInteractiveTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);

      // `--render` is a full-stack hosting mode; infer `fullstack` if `--template` was omitted
      if (render !== undefined && template === undefined) {
        template = 'fullstack';
      }

      const needsWizard =
        !dir ||
        template === undefined ||
        (String(template).trim().toLowerCase() === 'fullstack' && render === undefined);

      if (!nonInteractive && isInteractiveTty && needsWizard) {
        const answers = await promptInitOptions({ dir, template, render, name, force });
        dir = answers.dir;
        template = answers.template;
        render = answers.render;
        name = answers.name;
      }

      await initProject({
        dir,
        template: template !== undefined ? template : 'frontend',
        render: render !== undefined ? render : 'spa',
        name,
        force,
        silent,
      });
      break;
    }

    case 'dev': {
      const dir = positionals[1] || 'demo';
      const port = flags.port !== undefined ? parsePortOption(flags.port, 'port') : 3000;
      const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
      const proxy = typeof flags.proxy === 'string' ? flags.proxy : null;
      const api = typeof flags.api === 'string' ? flags.api : null;
      const apiPort = flags['api-port'] !== undefined ? parsePortOption(flags['api-port'], 'api-port') : 4000;
      const decorators = flags['no-decorators'] ? false : (flags.decorators ? true : 'auto');
      const ssr = Boolean(flags.ssr);
      const srv = await startDevServer({ dir, port, host, proxy, api, apiPort, decorators, ssr });
      const shutdown = async () => {
        await srv.close();
        process.exit(0);
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
      break;
    }

    case 'server': {
      const entry = positionals[1];
      const port = flags.port !== undefined ? parsePortOption(flags.port, 'port') : 4000;
      const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
      const watch = Boolean(flags.watch);
      const decorators = flags['no-decorators'] ? false : (flags.decorators ? true : 'auto');
      const runner = await startBackendServer({ entry, watch, port, host, decorators });
      const shutdown = async () => {
        await runner.close();
        process.exit(0);
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
      if (!watch) {
        const child = runner.getChild();
        if (child) {
          child.once('exit', (code) => process.exit(code ?? 0));
        }
      }
      break;
    }

    case 'build': {
      const dir = positionals[1] || 'demo';
      const out = typeof flags.out === 'string' ? flags.out : 'dist';
      const api = typeof flags.api === 'string' ? flags.api : null;
      await buildProject({ dir, out, api });
      break;
    }

    case 'db:generate': {
      const name = positionals[1];
      const config = typeof flags.config === 'string' ? flags.config : null;
      const fromDb = Boolean(flags['from-db']);
      const out = typeof flags.out === 'string' ? flags.out : null;
      const snapshot = typeof flags.snapshot === 'string' ? flags.snapshot : null;
      const format = typeof flags.format === 'string' ? flags.format : 'ts';
      await dbGenerate({ name, config, fromDb, out, snapshot, format });
      break;
    }

    case 'db:migrate': {
      const config = typeof flags.config === 'string' ? flags.config : null;
      const to = typeof flags.to === 'string' ? flags.to : undefined;
      await dbMigrate({ config, to });
      break;
    }

    case 'db:revert': {
      const config = typeof flags.config === 'string' ? flags.config : null;
      const steps = flags.steps !== undefined ? flags.steps : 1;
      await dbRevert({ config, steps });
      break;
    }

    case 'db:status': {
      const config = typeof flags.config === 'string' ? flags.config : null;
      await dbStatus({ config });
      break;
    }

    case 'db:seed': {
      const name = positionals[1] || null;
      const config = typeof flags.config === 'string' ? flags.config : null;
      await dbSeed({ name, config });
      break;
    }

    case 'add': {
      const source = positionals[1];
      const as = typeof flags.as === 'string' ? flags.as : null;
      const dir = typeof flags.dir === 'string' ? flags.dir : '.';
      await addPackage({ source, as, dir });
      break;
    }

    case 'test': {
      const filter = positionals[1] || null;
      const res = runTests({ filter });
      process.exit(res.status);
      break;
    }

    case 'audit': {
      const dir = positionals[1] || '.';
      const res = auditProject({ dir });
      process.exit(res.ok ? 0 : 1);
      break;
    }

    default:
      console.error(`Unknown command: ${command}`);
      printHelp();
      process.exit(1);
  }
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  main().catch((err) => {
    console.error(`[nulweld-cli] Error: ${err?.message || err}`);
    process.exit(1);
  });
}
