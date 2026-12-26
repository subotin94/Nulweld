#!/usr/bin/env node
/**
 * Nulweld Zero-Dependency Workspace & Full-Stack CLI
 * Commands:
 *   init | generate (g) | dev | server | build | test | lint | audit | add | reset
 *   run | run-many | affected | graph | show
 *   db:generate | db:migrate | db:revert | db:status | db:seed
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
  walkFiles,
} from './lib/utils.mjs';
import { extractImportSpecifiers } from './lib/lexer.mjs';
import { startBackendServer, startDevServer } from './lib/dev-server.mjs';
import { buildProject, compileServerProject } from './lib/builder.mjs';
import { addPackage } from './lib/vendor.mjs';
import { dbGenerate, dbMigrate, dbRevert, dbSeed, dbStatus } from './lib/db.mjs';
import { auditProject, isNodeAllowedFile } from './lib/audit.mjs';
import {
  initProject,
  promptInitOptions,
  VALID_INIT_TEMPLATES,
  VALID_INIT_PRESETS,
  VALID_RENDER_MODES,
} from './lib/init.mjs';
import {
  generateProject,
  VALID_GENERATORS,
  VALID_APP_TYPES,
  VALID_LIB_RUNTIMES,
} from './lib/generate.mjs';
import {
  loadWorkspace,
  hasWorkspaceConfig,
  buildWorkspaceLibImports,
  resolveWorkspaceLibSpecifier,
  isBrowserAccessibleLibFile,
  resolveProjectOrDir,
  findOwningProject,
  resolveProjectTarget,
} from './lib/workspace.mjs';
import {
  buildProjectGraph,
  topoSortProjects,
  buildTaskGraph,
  formatProjectGraph,
} from './lib/graph.mjs';
import {
  checkWorkspaceBoundaries,
  isNodeAllowedByWorkspace,
  isTokenEnforcedByWorkspace,
} from './lib/boundaries.mjs';
import { computeTaskHash, resetCache } from './lib/cache.mjs';
import { getChangedFiles, computeAffectedProjects } from './lib/affected.mjs';
import { runTarget, runMany, runAffected, discoverProjectTestFiles } from './lib/runner.mjs';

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
  VALID_INIT_PRESETS,
  VALID_RENDER_MODES,
  generateProject,
  VALID_GENERATORS,
  VALID_APP_TYPES,
  VALID_LIB_RUNTIMES,
  loadWorkspace,
  hasWorkspaceConfig,
  buildWorkspaceLibImports,
  resolveWorkspaceLibSpecifier,
  isBrowserAccessibleLibFile,
  resolveProjectOrDir,
  findOwningProject,
  resolveProjectTarget,
  buildProjectGraph,
  topoSortProjects,
  buildTaskGraph,
  formatProjectGraph,
  checkWorkspaceBoundaries,
  isNodeAllowedByWorkspace,
  isTokenEnforcedByWorkspace,
  computeTaskHash,
  resetCache,
  getChangedFiles,
  computeAffectedProjects,
  runTarget,
  runMany,
  runAffected,
  discoverProjectTestFiles,
};

// ============================================================================
// TEST RUNNER (`test`)
// ============================================================================

const TEST_IGNORE_DIRS = new Set(['.git', 'node_modules', 'dist', '.nulweld', 'coverage', '.verify-dist']);
const COLLOCATED_TEST_RE = /\.(?:test|spec)\.(?:mjs|js|ts|mts)$/i;

export function runTests({ root = process.cwd(), filter = null } = {}) {
  const rootDir = findWorkspaceRoot(root);
  const foundSet = new Set();

  // 1. Root `tests/**/*.test.mjs`
  const testsDir = path.join(rootDir, 'tests');
  if (fs.existsSync(testsDir)) {
    const entries = fs.readdirSync(testsDir, { recursive: true });
    for (const e of entries) {
      const s = String(e);
      if (!s.endsWith('.test.mjs')) continue;
      const full = path.join(testsDir, s);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        foundSet.add(path.resolve(full));
      }
    }
  }

  // 2. Collocated tests inside workspace `appsDir` and `libsDir`
  let layoutDirs = ['apps', 'libs'];
  let ignorePaths = new Set();
  try {
    const ws = loadWorkspace(rootDir, { rootDir });
    layoutDirs = [...new Set([ws.layout.appsDir, ws.layout.libsDir])];
    if (ws.distDir) ignorePaths = new Set([path.resolve(ws.distDir)]);
  } catch {}
  for (const sub of layoutDirs) {
    const subDir = path.join(rootDir, sub);
    if (!fs.existsSync(subDir)) continue;
    for (const full of walkFiles(subDir, TEST_IGNORE_DIRS, ignorePaths)) {
      const rel = toPosix(path.relative(rootDir, full));
      if (rel.split('/').some((seg) => seg.startsWith('.verify-'))) continue;
      if (COLLOCATED_TEST_RE.test(full)) {
        foundSet.add(path.resolve(full));
      }
    }
  }

  let testFiles = [...foundSet].sort();

  if (filter) {
    const needle = filter.toLowerCase();
    testFiles = testFiles.filter((f) => toPosix(f).toLowerCase().includes(needle));
  }

  if (testFiles.length === 0) {
    console.error('No test files found.');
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

const SHORT_FLAG_ALIASES = Object.freeze({
  t: 'target',
  p: 'projects',
});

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
        if (next !== undefined && !next.startsWith('-')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg.startsWith('-') && arg.length === 2 && SHORT_FLAG_ALIASES[arg[1]]) {
      const key = SHORT_FLAG_ALIASES[arg[1]];
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function parseListFlag(val) {
  if (typeof val !== 'string' || !val.trim()) return null;
  return val
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseParallelFlag(val) {
  if (val === undefined) return null;
  const n = Number(String(val).trim());
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`Invalid --parallel value "${val}": expected a positive integer.`);
  }
  return n;
}

function printHelp() {
  console.log(`
Nulweld Workspace & Full-Stack CLI (Zero-Dependency · Native TSX, SCSS, Server & ORM)

Usage:
  npm start                                                                     (runs dev demo)
  npm run start:fullstack                                                       (runs dev erp-web + erp-api)

Workspace Scaffolding & Generators:
  nulweld init [dir] [--preset fullstack|frontend|backend|empty] [--render ssr|spa|api-only] [--name <pkg>] [--scope <scope>] [--yes] [--force]
  nulweld generate|g app <name> [--type frontend|backend|fullstack] [--render spa|ssr|api-only] [--scope <tag>] [--port 3000] [--api-port 4000]
  nulweld generate|g lib <name> [--runtime isomorphic|browser|node] [--scope <tag>] [--import-path <alias>]

Workspace Orchestration (Nx-style):
  nulweld run <project>:<target> [--skip-cache] [--parallel N]
  nulweld run-many -t <target> [--projects a,b] [--exclude c] [--parallel N] [--skip-cache]
  nulweld affected -t <target> [--base main] [--head HEAD] [--parallel N] [--skip-cache]
  nulweld graph [--format text|json|mermaid|html] [--out <file>]
  nulweld show projects [--affected] [--type app|lib] [--json]
  nulweld show project <name> [--json]
  nulweld reset                                                                 (clears .nulweld/cache)

Project & Direct Commands:
  nulweld dev [project|dir=demo] [--port 3000] [--host 127.0.0.1] [--proxy http://...] [--api <entry>] [--api-port 4000] [--ssr] [--decorators|--no-decorators]
  nulweld server <project|entry> [--watch] [--port 4000] [--host 127.0.0.1] [--decorators|--no-decorators]
  nulweld build [project|dir=demo] [--out dist] [--api <entry>] [--skip-cache]
  nulweld test [project|filter] [--skip-cache]
  nulweld lint [project] [--skip-cache]
  nulweld audit [project|dir=.] [--skip-cache]
  nulweld db:generate <name> [--config <file>] [--from-db] [--out <dir>] [--format ts|js]
  nulweld db:migrate|db:revert|db:status|db:seed [--config <file>]
  nulweld add <localPathOrHttpsUrl> --as <specifier> [--dir .]
`);
}

function attachHandleShutdown(handle, { watch = true } = {}) {
  const shutdown = async () => {
    if (handle && typeof handle.close === 'function') {
      await handle.close();
    }
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  if (!watch && handle && typeof handle.getChild === 'function') {
    const child = handle.getChild();
    if (child) {
      child.once('exit', (code) => process.exit(code ?? 0));
    }
  }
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
      let template =
        flags.preset !== undefined
          ? flags.preset
          : flags.template !== undefined
            ? flags.template
            : undefined;
      let render = flags.render !== undefined ? flags.render : undefined;
      let name = flags.name !== undefined ? (typeof flags.name === 'string' ? flags.name : '') : undefined;
      const scope = typeof flags.scope === 'string' ? flags.scope : undefined;
      const force = Boolean(flags.force);
      const silent = Boolean(flags.silent);
      const nonInteractive = Boolean(flags.yes || flags['non-interactive'] || flags['no-interactive']);
      const isInteractiveTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);

      if (render !== undefined && template === undefined) {
        template = 'fullstack';
      }

      const needsWizard =
        !dir ||
        template === undefined ||
        (String(template).trim().toLowerCase() === 'fullstack' && render === undefined);

      if (!nonInteractive && isInteractiveTty && needsWizard) {
        const answers = await promptInitOptions({ dir, template, render, name, scope, force });
        dir = answers.dir;
        template = answers.template;
        render = answers.render;
        name = answers.name;
      }

      await initProject({
        dir,
        template: template !== undefined ? template : 'fullstack',
        render: render !== undefined ? render : 'spa',
        name,
        scope,
        force,
        silent,
      });
      break;
    }

    case 'generate':
    case 'g': {
      const generator = positionals[1];
      const name = positionals[2];
      await generateProject({
        generator,
        name,
        appType: typeof flags.type === 'string' ? flags.type : 'frontend',
        render: typeof flags.render === 'string' ? flags.render : 'spa',
        runtime: typeof flags.runtime === 'string' ? flags.runtime : 'isomorphic',
        scope: typeof flags.scope === 'string' ? flags.scope : null,
        importPath: typeof flags['import-path'] === 'string' ? flags['import-path'] : null,
        port: flags.port !== undefined ? parsePortOption(flags.port, 'port') : undefined,
        apiPort: flags['api-port'] !== undefined ? parsePortOption(flags['api-port'], 'api-port') : undefined,
        dir: typeof flags.dir === 'string' ? flags.dir : process.cwd(),
        force: Boolean(flags.force),
        silent: Boolean(flags.silent),
      });
      break;
    }

    case 'run': {
      const targetSpec = positionals[1];
      if (!targetSpec || !targetSpec.includes(':')) {
        throw new Error('Invalid target syntax. Usage: nulweld run <project>:<target>');
      }
      const colonIdx = targetSpec.indexOf(':');
      const projectName = targetSpec.slice(0, colonIdx);
      const targetName = targetSpec.slice(colonIdx + 1);
      const workspace = loadWorkspace(process.cwd());
      const cliOptions = {};
      if (flags.port !== undefined) cliOptions.port = parsePortOption(flags.port, 'port');
      if (flags['api-port'] !== undefined) cliOptions.apiPort = parsePortOption(flags['api-port'], 'api-port');
      if (typeof flags.host === 'string') cliOptions.host = flags.host;
      if (typeof flags.out === 'string') cliOptions.out = path.resolve(process.cwd(), flags.out);
      if (typeof flags.api === 'string') cliOptions.api = path.resolve(process.cwd(), flags.api);
      if (flags.ssr) cliOptions.ssr = true;
      if (flags.watch) cliOptions.watch = true;

      const res = await runTarget({
        workspace,
        projectName,
        targetName,
        cliOptions,
        skipCache: Boolean(flags['skip-cache']),
        parallel: parseParallelFlag(flags.parallel),
        silent: Boolean(flags.silent),
      });
      if (res.handle) {
        attachHandleShutdown(res.handle, { watch: cliOptions.watch ?? res.handle.watch ?? true });
        return;
      }
      process.exit(res.exitCode ?? (res.ok ? 0 : 1));
      break;
    }

    case 'run-many': {
      const workspace = loadWorkspace(process.cwd());
      const targetName = typeof flags.target === 'string' ? flags.target : positionals[1];
      const res = await runMany({
        workspace,
        targetName,
        projects: parseListFlag(flags.projects),
        exclude: parseListFlag(flags.exclude),
        parallel: parseParallelFlag(flags.parallel),
        skipCache: Boolean(flags['skip-cache']),
        silent: Boolean(flags.silent),
      });
      process.exit(res.exitCode ?? (res.ok ? 0 : 1));
      break;
    }

    case 'affected': {
      const workspace = loadWorkspace(process.cwd());
      const targetName = typeof flags.target === 'string' ? flags.target : positionals[1];
      const res = await runAffected({
        workspace,
        targetName,
        base: typeof flags.base === 'string' ? flags.base : null,
        head: typeof flags.head === 'string' ? flags.head : 'HEAD',
        files: parseListFlag(flags.files),
        parallel: parseParallelFlag(flags.parallel),
        skipCache: Boolean(flags['skip-cache']),
        silent: Boolean(flags.silent),
      });
      process.exit(res.exitCode ?? (res.ok ? 0 : 1));
      break;
    }

    case 'graph': {
      const workspace = loadWorkspace(process.cwd());
      const graph = buildProjectGraph(workspace);
      const format = (typeof flags.format === 'string' ? flags.format : (flags.json ? 'json' : 'text')).trim().toLowerCase();
      if (!['text', 'json', 'mermaid', 'html'].includes(format)) {
        throw new Error(`Unknown graph format "${format}". Supported formats: text, json, mermaid, html.`);
      }
      const output = formatProjectGraph(graph, format);
      if (typeof flags.out === 'string' && flags.out.trim()) {
        const outPath = path.resolve(process.cwd(), flags.out.trim());
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, output, 'utf8');
        if (!flags.silent) console.log(`\n  Wrote workspace graph (${format}) to ${outPath}\n`);
      } else {
        process.stdout.write(output);
      }
      break;
    }

    case 'show': {
      const sub = positionals[1];
      const workspace = loadWorkspace(process.cwd());
      if (sub === 'projects') {
        let list = workspace.projectList;
        if (flags.affected) {
          const graph = buildProjectGraph(workspace);
          const aff = computeAffectedProjects(workspace, graph, {
            base: typeof flags.base === 'string' ? flags.base : null,
            head: typeof flags.head === 'string' ? flags.head : 'HEAD',
            files: parseListFlag(flags.files),
          });
          const affSet = new Set(aff.affectedProjects);
          list = list.filter((p) => affSet.has(p.name));
        }
        if (typeof flags.type === 'string') {
          const want = flags.type === 'app' ? 'application' : flags.type === 'lib' ? 'library' : flags.type;
          list = list.filter((p) => p.projectType === want);
        }
        if (flags.json) {
          console.log(
            JSON.stringify(
              list.map((p) => ({
                name: p.name,
                projectType: p.projectType,
                runtime: p.runtime,
                root: p.rootRel,
                importPath: p.importPath,
                tags: p.tags,
                targets: Object.keys(p.targets),
              })),
              null,
              2
            )
          );
        } else {
          for (const p of list) {
            console.log(
              `  ${p.name.padEnd(18)} ${p.projectType.padEnd(12)} ${p.runtime.padEnd(11)} ${p.rootRel}${p.importPath ? `  (${p.importPath})` : ''}`
            );
          }
        }
      } else if (sub === 'project') {
        const name = positionals[2];
        const proj = workspace.projects[name];
        if (!proj) {
          throw new Error(`Unknown workspace project "${name}".`);
        }
        const summary = {
          name: proj.name,
          projectType: proj.projectType,
          runtime: proj.runtime,
          root: proj.rootRel,
          sourceRoot: proj.sourceRootRel,
          importPath: proj.importPath,
          entry: proj.entry,
          tags: proj.tags,
          ssr: proj.ssr ? { project: proj.ssr.project, entry: proj.ssr.entry } : null,
          targets: proj.targets,
        };
        console.log(JSON.stringify(summary, null, 2));
      } else {
        throw new Error('Usage: nulweld show projects [--affected] [--type app|lib] [--json] | nulweld show project <name>');
      }
      break;
    }

    case 'reset': {
      const workspace = loadWorkspace(process.cwd());
      resetCache(workspace, { silent: Boolean(flags.silent) });
      break;
    }

    case 'dev': {
      const targetArg = positionals[1] || 'demo';
      const workspace = loadWorkspace(process.cwd());
      const resolved = resolveProjectOrDir(workspace, targetArg);

      if (resolved.kind === 'project' && resolved.project.targets?.dev) {
        const cliOptions = {};
        if (flags.port !== undefined) cliOptions.port = parsePortOption(flags.port, 'port');
        if (flags['api-port'] !== undefined) cliOptions.apiPort = parsePortOption(flags['api-port'], 'api-port');
        if (typeof flags.host === 'string') cliOptions.host = flags.host;
        if (typeof flags.proxy === 'string') cliOptions.proxy = flags.proxy;
        if (typeof flags.api === 'string') cliOptions.api = flags.api;
        if (flags.ssr) cliOptions.ssr = true;
        if (flags['no-decorators']) cliOptions.decorators = false;
        else if (flags.decorators) cliOptions.decorators = true;

        const res = await runTarget({
          workspace,
          projectName: resolved.project.name,
          targetName: 'dev',
          cliOptions,
          skipCache: true,
          silent: Boolean(flags.silent),
        });
        attachHandleShutdown(res.handle, { watch: true });
        break;
      }

      const port = flags.port !== undefined ? parsePortOption(flags.port, 'port') : 3000;
      const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
      const proxy = typeof flags.proxy === 'string' ? flags.proxy : null;
      const api = typeof flags.api === 'string' ? flags.api : null;
      const apiPort = flags['api-port'] !== undefined ? parsePortOption(flags['api-port'], 'api-port') : 4000;
      const decorators = flags['no-decorators'] ? false : (flags.decorators ? true : 'auto');
      const ssr = Boolean(flags.ssr);
      const srv = await startDevServer({ dir: targetArg, port, host, proxy, api, apiPort, decorators, ssr });
      attachHandleShutdown(srv, { watch: true });
      break;
    }

    case 'server': {
      const targetArg = positionals[1];
      const workspace = loadWorkspace(process.cwd());
      let entry = targetArg;
      let defaultPort = 4000;
      if (targetArg && workspace.projects?.[targetArg]) {
        const proj = workspace.projects[targetArg];
        const rawEntry = proj.targets?.dev?.options?.entry || proj.entry || path.join(proj.rootRel, 'main.ts');
        entry = path.resolve(workspace.rootDir, rawEntry);
        if (proj.targets?.dev?.options?.port !== undefined) {
          defaultPort = proj.targets.dev.options.port;
        }
      }
      const port = flags.port !== undefined ? parsePortOption(flags.port, 'port') : defaultPort;
      const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
      const watch = Boolean(flags.watch);
      const decorators = flags['no-decorators'] ? false : (flags.decorators ? true : 'auto');
      const runner = await startBackendServer({
        entry,
        watch,
        port,
        host,
        decorators,
        workspaceRoot: workspace.rootDir,
      });
      attachHandleShutdown(runner, { watch });
      break;
    }

    case 'build': {
      const targetArg = positionals[1] || 'demo';
      const workspace = loadWorkspace(process.cwd());
      const resolved = resolveProjectOrDir(workspace, targetArg);

      if (resolved.kind === 'project' && !flags.api) {
        if (!resolved.project.targets?.build) {
          const availTargets = Object.keys(resolved.project.targets || {}).join(', ') || '(none)';
          throw new Error(
            `Project "${resolved.project.name}" does not define target "build". Available targets: ${availTargets}`
          );
        }
        const cliOptions = {};
        if (typeof flags.out === 'string') cliOptions.out = path.resolve(process.cwd(), flags.out);
        const res = await runTarget({
          workspace,
          projectName: resolved.project.name,
          targetName: 'build',
          cliOptions,
          skipCache: Boolean(flags['skip-cache']),
          silent: Boolean(flags.silent),
        });
        process.exit(res.exitCode ?? (res.ok ? 0 : 1));
      }

      const out = typeof flags.out === 'string' ? flags.out : 'dist';
      const api = typeof flags.api === 'string' ? flags.api : null;
      await buildProject({ dir: resolved.dir, out, api });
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
      const arg = positionals[1] || null;
      if (arg) {
        const workspace = loadWorkspace(process.cwd());
        if (workspace.projects?.[arg]) {
          const res = await runTarget({
            workspace,
            projectName: arg,
            targetName: 'test',
            skipCache: Boolean(flags['skip-cache']),
            silent: Boolean(flags.silent),
          });
          process.exit(res.exitCode ?? (res.ok ? 0 : 1));
        }
      }
      const res = runTests({ filter: arg });
      process.exit(res.status);
      break;
    }

    case 'lint': {
      const arg = positionals[1] || null;
      const workspace = loadWorkspace(process.cwd());
      if (arg) {
        const resolved = resolveProjectOrDir(workspace, arg);
        if (resolved.kind !== 'project') {
          const avail = workspace.projectList.map((p) => p.name).join(', ') || '(none)';
          throw new Error(`Unknown workspace project "${arg}". Available projects: ${avail}`);
        }
        const res = await runTarget({
          workspace,
          projectName: resolved.project.name,
          targetName: 'lint',
          skipCache: Boolean(flags['skip-cache']),
          silent: Boolean(flags.silent),
        });
        process.exit(res.exitCode ?? (res.ok ? 0 : 1));
      }
      const res = await runMany({
        workspace,
        targetName: 'lint',
        parallel: parseParallelFlag(flags.parallel),
        skipCache: Boolean(flags['skip-cache']),
        silent: Boolean(flags.silent),
      });
      process.exit(res.exitCode ?? (res.ok ? 0 : 1));
      break;
    }

    case 'audit': {
      const arg = positionals[1] || '.';
      const workspace = loadWorkspace(process.cwd());
      if (arg && arg !== '.' && workspace.projects?.[arg]) {
        const res = await runTarget({
          workspace,
          projectName: arg,
          targetName: 'audit',
          skipCache: Boolean(flags['skip-cache']),
          silent: Boolean(flags.silent),
        });
        process.exit(res.exitCode ?? (res.ok ? 0 : 1));
      }
      const res = auditProject({ dir: arg });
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
