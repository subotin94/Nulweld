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
import { fileURLToPath, pathToFileURL } from 'node:url';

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
import { checkPortAvailable, shouldShowBackendLogLine, startBackendServer, startDevServer } from './lib/dev-server.mjs';
import { attachInteractiveShortcuts, createWorkspaceWatcher, parseDevTargetSpec, startWorkspaceDev } from './lib/watcher.mjs';
import { buildProject, compileServerProject } from './lib/builder.mjs';
import {
  GLYPHS,
  createStyler,
  formatCard,
  formatTable,
  getNulweldVersion,
} from './lib/terminal.mjs';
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
  buildResourceFiles,
  VALID_GENERATORS,
  VALID_APP_TYPES,
  VALID_LIB_RUNTIMES,
} from './lib/generate.mjs';
import { buildConsumerAiFiles, initConsumerAi, normalizeAiTargets, VALID_AI_TARGETS } from './lib/ai.mjs';
import { createNulweldMcpHandler, startMcpServer } from './lib/mcp.mjs';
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
  checkPortAvailable,
  shouldShowBackendLogLine,
  attachInteractiveShortcuts,
  createWorkspaceWatcher,
  parseDevTargetSpec,
  startWorkspaceDev,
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
  buildResourceFiles,
  buildConsumerAiFiles,
  initConsumerAi,
  normalizeAiTargets,
  VALID_AI_TARGETS,
  createNulweldMcpHandler,
  startMcpServer,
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
    // `@nulweld/server` treats an unset NODE_ENV as production; test runs default to `test`.
    env: process.env.NODE_ENV ? process.env : { ...process.env, NODE_ENV: 'test' },
  });

  return { status: result.status ?? 1, files: testFiles };
}

// ============================================================================
// CLI Argument Parser & Entrypoint
// ============================================================================

const SHORT_FLAG_ALIASES = Object.freeze({
  t: 'target',
  p: 'projects',
  h: 'help',
});

function parseBooleanFlagValue(rawVal) {
  const lower = String(rawVal).trim().toLowerCase();
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  if (lower === 'true' || lower === '1' || lower === 'yes' || lower === '') return true;
  return rawVal;
}

function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        const rawVal = arg.slice(eq + 1);
        flags[key] = BOOLEAN_CLI_FLAGS.has(key) ? parseBooleanFlagValue(rawVal) : rawVal;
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
  const c = createStyler();
  const cmd = (text) => c.cyan(text);
  const opt = (text) => c.dim(text);
  const section = (title) => `\n  ${c.bold(c.white(title))}`;

  console.log(
    '\n' +
      formatCard({
        title: `NULWELD v${getNulweldVersion()}`,
        subtitle: 'Zero-Dependency Workspace & Full-Stack CLI',
        lines: [
          '',
          `  ${c.cyan(GLYPHS.arrow)} ${c.bold('npm start'.padEnd(24))} ${c.dim('Dev server for apps/demo (:4200)')}`,
          `  ${c.cyan(GLYPHS.arrow)} ${c.bold('npm run start:fullstack'.padEnd(24))} ${c.dim('Full-stack erp-web (:4200) + erp-api (:3000)')}`,
          `  ${c.cyan(GLYPHS.arrow)} ${c.bold('npm run dev:all'.padEnd(24))} ${c.dim('All workspace apps with graph-aware live reload')}`,
          '',
        ],
      }) +
      [
        section('Workspace Scaffolding & Generators'),
        `    ${cmd('nulweld init')} ${opt('[dir] [--preset fullstack|frontend|backend|empty] [--render ssr|spa|api-only] [--name <pkg>] [--scope <scope>] [--agents all|universal,claude,cursor,copilot] [--no-ai] [--no-mcp] [--strict-zero-dep] [--yes] [--force]')}`,
        `    ${cmd('nulweld generate|g app')} ${opt('<name> [--type frontend|backend|fullstack] [--render spa|ssr|api-only] [--scope <tag>] [--port 4200] [--api-port 3000] [--dry-run]')}`,
        `    ${cmd('nulweld generate|g lib')} ${opt('<name> [--runtime isomorphic|browser|node] [--scope <tag>] [--import-path <alias>] [--dry-run]')}`,
        `    ${cmd('nulweld generate|g resource')} ${opt('<name> [--project <api-app>] [--shared <isomorphic-lib>] [--dry-run] [--force]')}`,
        section('AI & Agent Tooling'),
        `    ${cmd('nulweld ai')} ${opt('[init|sync] [--dir .] [--agents all|universal,claude,cursor,copilot] [--force] [--no-mcp] [--strict-zero-dep] [--json]')}`,
        `    ${cmd('nulweld mcp')} ${opt('[--dir .] [--allow-write]   (zero-dep stdio MCP server: docs, UI tokens, graph, audit, DevTools)')}`,
        section('Dev Watcher & Servers'),
        `    ${cmd('nulweld dev')} ${opt('[project[:port]...] [--all] [--port 4200] [--api-port 3000] [--host 127.0.0.1] [--allowed-hosts a,b] [--proxy http://...] [--api <entry>] [--ssr] [--verbose]')}`,
        `    ${cmd('nulweld server')} ${opt('<project|entry> [--watch] [--port 3000] [--host 127.0.0.1] [--decorators|--no-decorators] [--verbose]')}`,
        section('Workspace Orchestration (Nx-style)'),
        `    ${cmd('nulweld run')} ${opt('<project>:<target> [--skip-cache] [--parallel N]')}`,
        `    ${cmd('nulweld run-many')} ${opt('-t <target> [--projects a,b] [--exclude c] [--parallel N] [--skip-cache]')}`,
        `    ${cmd('nulweld affected')} ${opt('-t <target> [--base main] [--head HEAD] [--parallel N] [--skip-cache]')}`,
        `    ${cmd('nulweld graph')} ${opt('[--format text|json|mermaid|html] [--out <file>]')}`,
        `    ${cmd('nulweld show projects')} ${opt('[--affected] [--type app|lib] [--json]')}`,
        `    ${cmd('nulweld show project')} ${opt('<name> [--json]')}`,
        `    ${cmd('nulweld reset')} ${opt('(clears .nulweld/cache)')}`,
        section('Build, Test, Audit & ORM'),
        `    ${cmd('nulweld build')} ${opt('[project|dir=demo] [--out dist] [--api <entry>] [--external <spec,...>] [--skip-cache]')}`,
        `    ${cmd('nulweld test')} ${opt('[project|filter] [--skip-cache]')}`,
        `    ${cmd('nulweld lint')} ${opt('[project] [--skip-cache] [--json]')}`,
        `    ${cmd('nulweld audit')} ${opt('[project|dir=.] [--skip-cache] [--json]')}`,
        `    ${cmd('nulweld db:generate')} ${opt('<name> [--config <file>] [--from-db] [--out <dir>] [--format ts|js|mjs]')}`,
        `    ${cmd('nulweld db:migrate|db:revert|db:status|db:seed')} ${opt('[--config <file>] [--json]')}`,
        `    ${cmd('nulweld add')} ${opt('<localPathOrHttpsUrl> --as <specifier> [--dir .] [--integrity sha256-...]')}`,
        '',
      ].join('\n')
  );
}

function attachHandleShutdown(handle, { watch = true } = {}) {
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      if (handle && typeof handle.close === 'function') {
        await handle.close();
      }
    } finally {
      process.exit(0);
    }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  if (!watch && handle && typeof handle.getChild === 'function') {
    const child = handle.getChild();
    if (child) {
      child.once('exit', (code) => {
        if (shuttingDown) return;
        process.exit(code === null ? 1 : code);
      });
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
        ai: flags['no-ai'] ? false : flags.ai !== undefined ? Boolean(flags.ai) : true,
        agents: flags.agents !== undefined ? flags.agents : flags.targets,
        mcp: flags['no-mcp'] ? false : flags.mcp !== undefined ? Boolean(flags.mcp) : true,
        strictZeroDep: Boolean(flags['strict-zero-dep']),
        npm: flags['no-npm'] ? false : flags.npm !== undefined ? Boolean(flags.npm) : undefined,
        force,
        silent,
      });
      break;
    }

    case 'ai': {
      const sub = (positionals[1] || 'init').trim().toLowerCase();
      if (sub !== 'init' && sub !== 'sync') {
        throw new Error(`Unknown "ai" subcommand "${sub}". Usage: nulweld ai [init|sync] [--dir .] [--agents all|universal,claude,cursor,copilot] [--force] [--no-mcp] [--strict-zero-dep] [--json]`);
      }
      if (flags.dir !== undefined && (typeof flags.dir !== 'string' || !flags.dir.trim())) {
        throw new Error('Invalid --dir value: expected a directory path.');
      }
      const res = initConsumerAi({
        dir: flags.dir !== undefined ? flags.dir : process.cwd(),
        agents: flags.agents !== undefined ? flags.agents : flags.targets,
        force: sub === 'sync' || Boolean(flags.force),
        includeMcp: flags['no-mcp'] ? false : flags.mcp !== undefined ? Boolean(flags.mcp) : true,
        strictZeroDep: Boolean(flags['strict-zero-dep']),
        silent: Boolean(flags.silent || flags.json),
      });
      if (flags.json) {
        process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      }
      break;
    }

    case 'mcp': {
      if (flags.dir !== undefined && (typeof flags.dir !== 'string' || !flags.dir.trim())) {
        throw new Error('Invalid --dir value: expected a directory path.');
      }
      const cwd = flags.dir !== undefined ? path.resolve(process.cwd(), flags.dir) : process.cwd();
      const srv = startMcpServer({
        cwd,
        allowWrite: Boolean(flags['allow-write']),
      });
      process.once('SIGINT', () => {
        srv.close();
        process.exit(0);
      });
      process.once('SIGTERM', () => {
        srv.close();
        process.exit(0);
      });
      break;
    }

    case 'generate':
    case 'g': {
      const generator = positionals[1];
      const name = positionals[2];
      const res = await generateProject({
        generator,
        name,
        appType: typeof flags.type === 'string' ? flags.type : 'frontend',
        render: typeof flags.render === 'string' ? flags.render : 'spa',
        runtime: typeof flags.runtime === 'string' ? flags.runtime : 'isomorphic',
        scope: typeof flags.scope === 'string' ? flags.scope : null,
        importPath: typeof flags['import-path'] === 'string' ? flags['import-path'] : null,
        project: typeof flags.project === 'string' ? flags.project : null,
        shared: typeof flags.shared === 'string' ? flags.shared : null,
        port: flags.port !== undefined ? parsePortOption(flags.port, 'port') : undefined,
        apiPort: flags['api-port'] !== undefined ? parsePortOption(flags['api-port'], 'api-port') : undefined,
        dir: typeof flags.dir === 'string' ? flags.dir : process.cwd(),
        dryRun: Boolean(flags['dry-run']),
        force: Boolean(flags.force),
        silent: Boolean(flags.silent || flags.json),
      });
      if (flags.json) {
        process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      }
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
      if (typeof flags['allowed-hosts'] === 'string') cliOptions.allowedHosts = parseListFlag(flags['allowed-hosts']) || [];
      if (typeof flags.out === 'string') cliOptions.out = path.resolve(process.cwd(), flags.out);
      if (typeof flags.api === 'string') cliOptions.api = path.resolve(process.cwd(), flags.api);
      if (typeof flags['ssr-entry'] === 'string') {
        const proj = workspace.projects?.[projectName];
        const fromCwd = path.resolve(process.cwd(), flags['ssr-entry']);
        const fromProj = proj?.rootDir ? path.resolve(proj.rootDir, flags['ssr-entry']) : null;
        cliOptions.ssrEntry = fs.existsSync(fromCwd)
          ? fromCwd
          : fromProj && fs.existsSync(fromProj)
            ? fromProj
            : fromCwd;
      }
      if (flags['no-minify']) cliOptions.minify = false;
      else if (flags.minify !== undefined) cliOptions.minify = Boolean(flags.minify);
      if (typeof flags.external === 'string') cliOptions.externals = flags.external;
      if (flags.ssr) cliOptions.ssr = true;
      if (flags.watch) cliOptions.watch = true;
      if (flags.verbose) cliOptions.verbose = true;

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
      const output = formatProjectGraph(graph, format, { colors: format === 'text' && !flags.out ? undefined : false });
      if (typeof flags.out === 'string' && flags.out.trim()) {
        const outPath = path.resolve(process.cwd(), flags.out.trim());
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, output, 'utf8');
        if (!flags.silent) {
          const c = createStyler();
          console.log(`\n  ${c.green(GLYPHS.ok)} Wrote workspace graph ${c.dim(`(${format})`)} ${c.gray(GLYPHS.arrow)} ${c.cyan(outPath)}\n`);
        }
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
          const c = createStyler();
          const colorRuntime = (rt) =>
            rt === 'browser' ? c.cyan(rt) : rt === 'node' ? c.magenta(rt) : c.green(rt);
          const rows = list.map((p) => [
            c.bold(p.name),
            p.projectType === 'application' ? c.white('app') : c.dim('lib'),
            colorRuntime(p.runtime),
            c.dim(p.rootRel),
            p.importPath ? c.cyan(p.importPath) : c.gray('—'),
          ]);
          console.log('');
          console.log(formatTable(['Project', 'Type', 'Runtime', 'Root', 'Import Path'], rows));
          console.log(`\n  ${c.dim(`${list.length} workspace project${list.length === 1 ? '' : 's'}`)}\n`);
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
      const targetArgs = positionals.slice(1);
      const port = flags.port !== undefined ? parsePortOption(flags.port, 'port') : undefined;
      const apiPort = flags['api-port'] !== undefined ? parsePortOption(flags['api-port'], 'api-port') : undefined;
      const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
      const allowedHosts = parseListFlag(flags['allowed-hosts']) || [];
      const proxy = typeof flags.proxy === 'string' ? flags.proxy : null;
      const api = typeof flags.api === 'string' ? flags.api : null;
      const decorators = flags['no-decorators'] ? false : (flags.decorators ? true : 'auto');
      const ssr = Boolean(flags.ssr);
      const all = Boolean(flags.all);
      const verbose = Boolean(flags.verbose);
      const silent = Boolean(flags.silent);
      const interactive = !flags['no-interactive'] && !flags['non-interactive'];

      const handle = await startWorkspaceDev({
        targets: targetArgs,
        all,
        host,
        allowedHosts,
        port,
        apiPort,
        proxy,
        api,
        ssr,
        decorators,
        verbose,
        silent,
        interactive,
        cwd: process.cwd(),
      });
      attachHandleShutdown(handle, { watch: true });
      break;
    }

    case 'server': {
      const targetArg = positionals[1];
      const workspace = loadWorkspace(process.cwd());
      let entry = targetArg;
      let defaultPort = 3000;
      let projectName = null;
      if (targetArg && workspace.projects?.[targetArg]) {
        const proj = workspace.projects[targetArg];
        projectName = proj.name;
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
        projectName,
        watch,
        port,
        host,
        decorators,
        verbose: Boolean(flags.verbose),
        silent: Boolean(flags.silent),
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
        if (typeof flags['ssr-entry'] === 'string') {
          const fromCwd = path.resolve(process.cwd(), flags['ssr-entry']);
          const fromProj = path.resolve(resolved.dir, flags['ssr-entry']);
          cliOptions.ssrEntry = fs.existsSync(fromCwd) ? fromCwd : (fs.existsSync(fromProj) ? fromProj : fromCwd);
        } else if (flags.ssr) {
          for (const cand of ['ssr.tsx', 'ssr.ts', 'entry-server.tsx', 'entry-server.ts']) {
            const full = path.join(resolved.dir, cand);
            if (fs.existsSync(full)) {
              cliOptions.ssrEntry = full;
              break;
            }
          }
        }
        if (flags['no-minify']) cliOptions.minify = false;
        else if (flags.minify) cliOptions.minify = true;
        if (typeof flags.external === 'string') cliOptions.externals = flags.external;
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
      let ssrEntry = typeof flags['ssr-entry'] === 'string' ? flags['ssr-entry'] : null;
      if (!ssrEntry && flags.ssr) {
        for (const cand of ['ssr.tsx', 'ssr.ts', 'entry-server.tsx', 'entry-server.ts']) {
          const full = path.join(resolved.dir, cand);
          if (fs.existsSync(full)) {
            ssrEntry = full;
            break;
          }
        }
      }
      const minify = flags['no-minify'] ? false : Boolean(flags.minify);
      const externals = typeof flags.external === 'string' ? flags.external : [];
      await buildProject({ dir: resolved.dir, out, api, ssrEntry, minify, externals });
      break;
    }

    case 'db:generate': {
      const name = positionals[1];
      const config = typeof flags.config === 'string' ? flags.config : null;
      const fromDb = Boolean(flags['from-db']);
      const out = typeof flags.out === 'string' ? flags.out : null;
      const snapshot = typeof flags.snapshot === 'string' ? flags.snapshot : null;
      const format = flags.format !== undefined ? flags.format : 'ts';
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
      const status = await dbStatus({ config, silent: Boolean(flags.silent || flags.json) });
      if (flags.json) {
        process.stdout.write(
          JSON.stringify(
            {
              appliedCount: status.applied.length,
              pendingCount: status.pending.length,
              applied: status.applied,
              pending: status.pending,
            },
            null,
            2,
          ) + '\n',
        );
      }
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
      const integrity = typeof flags.integrity === 'string' ? flags.integrity : null;
      await addPackage({ source, as, dir, integrity });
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
      if (flags.json) {
        let projects = null;
        if (arg) {
          const resolved = resolveProjectOrDir(workspace, arg);
          if (resolved.kind !== 'project') {
            const avail = workspace.projectList.map((p) => p.name).join(', ') || '(none)';
            throw new Error(`Unknown workspace project "${arg}". Available projects: ${avail}`);
          }
          projects = [resolved.project.name];
        }
        const boundaryRes = checkWorkspaceBoundaries(workspace, { projects });
        process.stdout.write(
          JSON.stringify(
            {
              ok: boundaryRes.ok,
              projectsChecked: projects || workspace.projectList.map((p) => p.name),
              violationCount: boundaryRes.violations.length,
              violations: boundaryRes.violations,
            },
            null,
            2,
          ) + '\n',
        );
        process.exit(boundaryRes.ok ? 0 : 1);
      }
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
      let workspace = null;
      try {
        workspace = loadWorkspace(process.cwd());
      } catch {
        workspace = null;
      }
      const isWorkspaceProject = Boolean(arg && arg !== '.' && workspace?.projects && Object.hasOwn(workspace.projects, arg));
      if (flags.json) {
        const dir = isWorkspaceProject ? workspace.projects[arg].rootDir : arg;
        const projectName = isWorkspaceProject ? arg : null;
        const res = auditProject({
          dir,
          projectName,
          workspace: projectName ? workspace : null,
          json: true,
          silent: Boolean(flags.silent),
          allowNulweldNpm: Boolean(flags['allow-nulweld-npm']),
        });
        process.exit(res.ok ? 0 : 1);
      }
      if (isWorkspaceProject && !flags['allow-nulweld-npm']) {
        const res = await runTarget({
          workspace,
          projectName: arg,
          targetName: 'audit',
          skipCache: Boolean(flags['skip-cache']),
          silent: Boolean(flags.silent),
        });
        process.exit(res.exitCode ?? (res.ok ? 0 : 1));
      }
      const dir = isWorkspaceProject ? workspace.projects[arg].rootDir : arg;
      const projectName = isWorkspaceProject ? arg : null;
      const res = auditProject({
        dir,
        projectName,
        workspace: projectName ? workspace : null,
        silent: Boolean(flags.silent),
        allowNulweldNpm: Boolean(flags['allow-nulweld-npm']),
      });
      process.exit(res.ok ? 0 : 1);
      break;
    }

    default:
      console.error(`Unknown command: ${command}`);
      printHelp();
      process.exit(1);
  }
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  const invokedPath = path.resolve(process.argv[1]);
  try {
    const realSelf = fs.realpathSync(selfPath);
    const realInvoked = fs.realpathSync(invokedPath);
    return process.platform === 'win32'
      ? realSelf.toLowerCase() === realInvoked.toLowerCase()
      : realSelf === realInvoked;
  } catch {
    return import.meta.url === pathToFileURL(invokedPath).href;
  }
}

const isMain = isExecutedDirectly();

if (isMain) {
  main().catch((err) => {
    const c = createStyler(undefined);
    console.error(`\n  ${c.red(GLYPHS.err)} ${c.bold(c.red('Error:'))} ${err?.message || err}\n`);
    process.exit(1);
  });
}
