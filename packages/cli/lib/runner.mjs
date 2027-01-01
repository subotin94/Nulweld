/**
 * Workspace Task Runner (`run`, `run-many`, `affected`) with DAG dependency ordering,
 * parallel execution, content-addressed local cache (`.nulweld/cache`), and built-in executors.
 * Zero external dependencies.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { buildProjectGraph, buildTaskGraph } from './graph.mjs';
import { checkWorkspaceBoundaries } from './boundaries.mjs';
import {
  computeTaskHash,
  readCacheEntry,
  restoreCacheOutputs,
  writeCacheEntry,
} from './cache.mjs';
import { computeAffectedProjects } from './affected.mjs';
import { resolveProjectTarget, sameDiskPath } from './workspace.mjs';
import { isPathInside, resolveWorkspacePackageFile, toPosix, validateSafeDiskPath, walkFiles } from './utils.mjs';
import { startBackendServer, startDevServer } from './dev-server.mjs';
import { buildProject, compileServerProject } from './builder.mjs';
import { auditProject } from './audit.mjs';
import {
  GLYPHS,
  createStyler,
  formatCard,
  formatDuration,
  formatTable,
  getNulweldVersion,
} from './terminal.mjs';

const TEST_WALK_IGNORE = new Set(['.git', 'node_modules', 'dist', '.nulweld', 'coverage', '.verify-dist']);
const TEST_FILE_RE = /\.(?:test|spec)\.(?:mjs|js|ts|mts|cjs|tsx|jsx)$/i;
const SERVE_EXECUTORS = new Set(['nulweld:dev', 'nulweld:server']);

function isExcludedByTestOptions(workspaceRoot, absFile, opts) {
  if (!Array.isArray(opts?.exclude) || opts.exclude.length === 0) return false;
  for (const relExcl of opts.exclude) {
    if (typeof relExcl !== 'string' || !relExcl.trim()) continue;
    const absExcl = path.resolve(workspaceRoot, relExcl.trim());
    if (sameDiskPath(absExcl, absFile) || isPathInside(absExcl, absFile)) {
      return true;
    }
  }
  return false;
}

export function discoverProjectTestFiles(workspace, project) {
  const opts = project.targets?.test?.options || {};
  const found = new Set();
  const ignorePaths = workspace.distDir ? new Set([path.resolve(workspace.distDir)]) : new Set();

  if (Array.isArray(opts.files) && opts.files.length > 0) {
    for (const rel of opts.files) {
      const abs = validateSafeDiskPath(workspace.rootDir, path.resolve(workspace.rootDir, rel));
      if (abs && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        found.add(abs);
      }
    }
  }

  const testDirs = Array.isArray(opts.testDirs)
    ? opts.testDirs
    : typeof opts.testDir === 'string'
      ? [opts.testDir]
      : [];
  for (const relDir of testDirs) {
    const absDir = validateSafeDiskPath(workspace.rootDir, path.resolve(workspace.rootDir, relDir));
    if (absDir && fs.existsSync(absDir) && fs.statSync(absDir).isDirectory()) {
      for (const file of walkFiles(absDir, TEST_WALK_IGNORE, ignorePaths)) {
        if (TEST_FILE_RE.test(file) && !isExcludedByTestOptions(workspace.rootDir, file, opts)) {
          found.add(file);
        }
      }
    }
  }

  // Also discover collocated tests inside the project root itself
  for (const file of walkFiles(project.rootDir, TEST_WALK_IGNORE, ignorePaths)) {
    if (TEST_FILE_RE.test(file) && !isExcludedByTestOptions(workspace.rootDir, file, opts)) {
      found.add(file);
    }
  }

  return [...found].sort();
}

function spawnBuffered(cmd, args, { cwd, env, prefix = '', streamOutput = true, activeChildren = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      env: env || process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    if (activeChildren) {
      activeChildren.add(child);
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (status) => {
      if (settled) return;
      settled = true;
      if (activeChildren) {
        activeChildren.delete(child);
      }
      resolve({ status, stdout, stderr });
    };
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout += text;
      if (streamOutput) {
        process.stdout.write(prefix ? prefixLines(text, prefix) : text);
      }
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderr += text;
      if (streamOutput) {
        process.stderr.write(prefix ? prefixLines(text, prefix) : text);
      }
    });
    child.on('error', (err) => {
      const msg = `${err.message}\n`;
      stderr += msg;
      finish(1);
    });
    child.on('close', (code) => {
      finish(code ?? 1);
    });
  });
}

function prefixLines(text, prefix) {
  return text.replace(/^/gm, (m, offset) => (offset === text.length ? '' : prefix));
}

function resolveApiEntryFromProject(workspace, apiProjectName) {
  const apiProj = workspace.projects?.[apiProjectName];
  if (!apiProj) {
    throw new Error(`Referenced apiProject "${apiProjectName}" does not exist in workspace.`);
  }
  const entryRel =
    apiProj.targets?.dev?.options?.entry ||
    apiProj.targets?.build?.options?.entry ||
    apiProj.entry ||
    toPosix(path.join(apiProj.rootRel, 'main.ts'));
  return {
    project: apiProj,
    entry: path.resolve(workspace.rootDir, entryRel),
    port: apiProj.targets?.dev?.options?.port ?? 3000,
  };
}

/**
 * Executes a single target executor without cache lookup (used internally by `runTaskNode`).
 */
async function executeTarget({
  workspace,
  graph,
  project,
  targetName,
  target,
  cliOptions = {},
  silent = false,
  prefix = '',
  activeChildren = null,
}) {
  const opts = { ...(target.options || {}), ...(cliOptions || {}) };
  const executor = target.executor;

  if (executor === 'nulweld:dev') {
    const dir = opts.dir ? path.resolve(workspace.rootDir, opts.dir) : project.rootDir;
    let api = opts.api || null;
    let apiPort = opts.apiPort ?? opts['api-port'] ?? 3000;
    let apiProjectName = null;
    if (!api && typeof opts.apiProject === 'string' && opts.apiProject) {
      const resolvedApi = resolveApiEntryFromProject(workspace, opts.apiProject);
      api = resolvedApi.entry;
      apiProjectName = resolvedApi.project.name;
      if (opts.apiPort === undefined && opts['api-port'] === undefined) {
        apiPort = resolvedApi.port;
      }
    }
    const srv = await startDevServer({
      dir,
      projectName: project.name,
      port: opts.port ?? 4200,
      host: opts.host ?? '127.0.0.1',
      allowedHosts: opts.allowedHosts ?? opts['allowed-hosts'] ?? [],
      proxy: opts.proxy ?? null,
      api,
      apiPort,
      apiProjectName,
      decorators: opts.decorators ?? 'auto',
      ssr: Boolean(opts.ssr),
      verbose: Boolean(opts.verbose),
      workspaceRoot: workspace.rootDir,
      silent,
    });
    return { ok: true, exitCode: 0, stdout: '', stderr: '', handle: srv };
  }

  if (executor === 'nulweld:server') {
    const entry = opts.entry
      ? path.resolve(workspace.rootDir, opts.entry)
      : path.join(project.rootDir, 'main.ts');
    const runner = await startBackendServer({
      entry,
      projectName: project.name,
      watch: opts.watch !== undefined ? Boolean(opts.watch) : true,
      port: opts.port ?? 3000,
      host: opts.host ?? '127.0.0.1',
      decorators: opts.decorators ?? 'auto',
      verbose: Boolean(opts.verbose),
      cwd: workspace.rootDir,
      workspaceRoot: workspace.rootDir,
      silent,
    });
    return { ok: true, exitCode: 0, stdout: '', stderr: '', handle: runner };
  }

  if (executor === 'nulweld:build') {
    const dir = opts.dir ? path.resolve(workspace.rootDir, opts.dir) : project.rootDir;
    const out = opts.out
      ? path.resolve(workspace.rootDir, opts.out)
      : path.join(workspace.distDir, project.rootRel);
    let api = opts.api ? path.resolve(workspace.rootDir, opts.api) : null;
    if (!api && typeof opts.apiProject === 'string' && opts.apiProject) {
      api = resolveApiEntryFromProject(workspace, opts.apiProject).entry;
    }
    let ssrEntry = null;
    if (opts.ssrEntry) {
      const fromWs = path.resolve(workspace.rootDir, opts.ssrEntry);
      const fromDir = path.resolve(dir, opts.ssrEntry);
      ssrEntry = fs.existsSync(fromWs) ? fromWs : (fs.existsSync(fromDir) ? fromDir : fromWs);
    } else if (opts.ssr) {
      for (const cand of ['ssr.tsx', 'ssr.ts', 'entry-server.tsx', 'entry-server.ts']) {
        const full = path.join(dir, cand);
        if (fs.existsSync(full)) {
          ssrEntry = full;
          break;
        }
      }
    }
    const minify = opts.minify !== undefined ? Boolean(opts.minify) : false;
    const res = await buildProject({
      dir,
      out,
      api,
      ssrEntry,
      minify,
      externals: opts.externals,
      workspaceRoot: workspace.rootDir,
      silent: true,
    });
    const outRel = toPosix(path.relative(workspace.rootDir, res.outDir));
    const ssrSuffix = res.ssrManifestPath ? ' + SSR' : '';
    const summary = `Built ${project.name}${ssrSuffix} -> ${outRel} (${res.files.length} files, ${res.totalBytes} B)\n`;
    if (!silent) process.stdout.write(`${prefix}${summary}`);
    return { ok: true, exitCode: 0, stdout: summary, stderr: '', result: res };
  }

  if (executor === 'nulweld:build-server') {
    const entry = opts.entry
      ? path.resolve(workspace.rootDir, opts.entry)
      : path.join(project.rootDir, 'main.ts');
    const out = opts.out
      ? path.resolve(workspace.rootDir, opts.out)
      : path.join(workspace.distDir, project.rootRel);

    if (typeof opts.clientProject === 'string' && opts.clientProject) {
      const clientProj = workspace.projects?.[opts.clientProject];
      if (!clientProj) {
        throw new Error(`Referenced clientProject "${opts.clientProject}" does not exist in workspace.`);
      }
      const minify =
        opts.minify !== undefined
          ? Boolean(opts.minify)
          : Boolean(clientProj.targets?.build?.options?.minify);
      const rawSsrEntry = opts.ssrEntry || clientProj.targets?.build?.options?.ssrEntry || null;
      let ssrEntry = null;
      if (rawSsrEntry) {
        const fromWs = path.resolve(workspace.rootDir, rawSsrEntry);
        const fromClient = path.resolve(clientProj.rootDir, rawSsrEntry);
        ssrEntry = fs.existsSync(fromWs) ? fromWs : (fs.existsSync(fromClient) ? fromClient : fromWs);
      } else if (opts.ssr) {
        for (const cand of ['ssr.tsx', 'ssr.ts', 'entry-server.tsx', 'entry-server.ts']) {
          const full = path.join(clientProj.rootDir, cand);
          if (fs.existsSync(full)) {
            ssrEntry = full;
            break;
          }
        }
      }
      const res = await buildProject({
        dir: clientProj.rootDir,
        out,
        api: entry,
        ssrEntry,
        minify,
        externals: opts.externals,
        workspaceRoot: workspace.rootDir,
        silent: true,
      });
      const outRel = toPosix(path.relative(workspace.rootDir, res.outDir));
      const summary = `Built full-stack ${project.name} (+ ${clientProj.name}) -> ${outRel} (client: ${res.files.length}, server: ${res.serverBuild?.files?.length ?? 0})\n`;
      if (!silent) process.stdout.write(`${prefix}${summary}`);
      return { ok: true, exitCode: 0, stdout: summary, stderr: '', result: res };
    }

    const serverRes = await compileServerProject({
      entry,
      outDir: out,
      packagesDir: workspace.packagesDir,
      workspaceRoot: workspace.rootDir,
      silent: true,
    });
    const outRel = toPosix(path.relative(workspace.rootDir, serverRes.outDir));
    const summary = `Built server ${project.name} -> ${outRel} (${serverRes.files.length} files)\n`;
    if (!silent) process.stdout.write(`${prefix}${summary}`);
    return { ok: true, exitCode: 0, stdout: summary, stderr: '', result: serverRes };
  }

  if (executor === 'nulweld:test') {
    const testFiles = discoverProjectTestFiles(workspace, project);
    if (testFiles.length === 0) {
      const msg = `No test files found for ${project.name} (0 skipped)\n`;
      if (!silent) process.stdout.write(`${prefix}${msg}`);
      return { ok: true, exitCode: 0, stdout: msg, stderr: '', files: [] };
    }
    const nodeArgs = [];
    const registerPath = resolveWorkspacePackageFile(workspace.rootDir, 'server', 'register.mjs');
    if (registerPath && fs.existsSync(registerPath)) {
      nodeArgs.push('--import', pathToFileURL(registerPath).href);
    }
    nodeArgs.push('--test', ...testFiles);
    const res = await spawnBuffered(process.execPath, nodeArgs, {
      cwd: workspace.rootDir,
      // `@nulweld/server` treats an unset NODE_ENV as production; test runs default to `test`.
      env: process.env.NODE_ENV ? process.env : { ...process.env, NODE_ENV: 'test' },
      prefix,
      streamOutput: !silent,
      activeChildren,
    });
    return {
      ok: res.status === 0,
      exitCode: res.status,
      stdout: res.stdout,
      stderr: res.stderr,
      files: testFiles,
    };
  }

  if (executor === 'nulweld:audit') {
    const auditRes = auditProject({
      dir: project.rootDir,
      silent: true,
      workspace,
      graph,
      projectName: project.name,
    });
    if (auditRes.ok) {
      const msg = `Audit PASSED for ${project.name} (${auditRes.filesScanned} files, 0 violations)\n`;
      if (!silent) process.stdout.write(`${prefix}${msg}`);
      return { ok: true, exitCode: 0, stdout: msg, stderr: '', result: auditRes };
    }
    const errLines = [
      `Audit FAILED for ${project.name} (${auditRes.violations.length} violation${auditRes.violations.length === 1 ? '' : 's'}):`,
      ...auditRes.violations.map((v) => `  - [${v.type}] ${v.message}`),
      '',
    ].join('\n');
    if (!silent) process.stderr.write(prefix ? prefixLines(errLines, prefix) : errLines);
    return { ok: false, exitCode: 1, stdout: '', stderr: errLines, result: auditRes };
  }

  if (executor === 'nulweld:lint') {
    const boundaryRes = checkWorkspaceBoundaries(workspace, { graph, projects: [project.name] });
    if (!boundaryRes.ok) {
      const errLines = [
        `Lint FAILED for ${project.name} (${boundaryRes.violations.length} boundary violation${boundaryRes.violations.length === 1 ? '' : 's'}):`,
        ...boundaryRes.violations.map((v) => `  - [${v.rule}] ${v.message}`),
        '',
      ].join('\n');
      if (!silent) process.stderr.write(prefix ? prefixLines(errLines, prefix) : errLines);
      return { ok: false, exitCode: 1, stdout: '', stderr: errLines, result: boundaryRes };
    }
    const msg = `Lint PASSED for ${project.name} (workspace boundaries verified; full @nulweld/lint AST rules scheduled for Phase 3)\n`;
    if (!silent) process.stdout.write(`${prefix}${msg}`);
    return { ok: true, exitCode: 0, stdout: msg, stderr: '', result: boundaryRes };
  }

  if (executor === 'nulweld:exec') {
    const cmd = opts.command;
    const args = Array.isArray(opts.args) ? opts.args.map(String) : [];
    if (typeof cmd !== 'string' || !cmd.trim()) {
      throw new Error(`Executor "nulweld:exec" for ${project.name}:${targetName} requires options.command.`);
    }
    const rawCwd = opts.cwd ? path.resolve(workspace.rootDir, opts.cwd) : project.rootDir;
    const execCwd = validateSafeDiskPath(workspace.rootDir, rawCwd);
    if (!execCwd) {
      throw new Error(`Unsafe cwd "${opts.cwd}" in ${project.name}:${targetName} escapes workspace root.`);
    }
    const res = await spawnBuffered(cmd, args, {
      cwd: execCwd,
      prefix,
      streamOutput: !silent,
      activeChildren,
    });
    return { ok: res.status === 0, exitCode: res.status, stdout: res.stdout, stderr: res.stderr };
  }

  throw new Error(`Unknown Nulweld executor "${executor}" in ${project.name}:${targetName}`);
}

/**
 * Resolves effective cacheable `outputs` for a task node, honoring CLI `--out` overrides so
 * cache storage & restoration never target a stale default output directory.
 */
function resolveEffectiveTaskOutputs(workspace, node, cliOptions = {}) {
  const executor = node.target.executor;
  const isBuildExecutor = executor === 'nulweld:build' || executor === 'nulweld:build-server';
  if (isBuildExecutor && typeof cliOptions?.out === 'string' && cliOptions.out.trim()) {
    const absOut = path.resolve(workspace.rootDir, cliOptions.out.trim());
    const safeOut = validateSafeDiskPath(workspace.rootDir, absOut);
    if (!safeOut) {
      // Output escapes workspace root (e.g. external temp/deploy path): execute cleanly without caching
      return { cacheable: false, outputs: [] };
    }
    const relOut = toPosix(path.relative(workspace.rootDir, safeOut));
    return { cacheable: Boolean(relOut), outputs: relOut ? [relOut] : [] };
  }
  return {
    cacheable: true,
    outputs: Array.isArray(node.target.outputs) ? node.target.outputs : [],
  };
}

function collectProtectedCacheDirs(workspace, node) {
  const dirs = new Set();
  if (workspace?.rootDir) {
    dirs.add(path.join(workspace.rootDir, '.git'));
  }
  if (node?.project?.rootDir) dirs.add(node.project.rootDir);
  if (node?.project?.sourceRootDir) dirs.add(node.project.sourceRootDir);
  const projList = Array.isArray(workspace?.projectList)
    ? workspace.projectList
    : Object.values(workspace?.projects || {});
  for (const proj of projList) {
    if (proj?.rootDir) dirs.add(proj.rootDir);
    if (proj?.sourceRootDir) dirs.add(proj.sourceRootDir);
  }
  return [...dirs];
}

/**
 * Runs a single task node with optional `.nulweld/cache` lookup & write.
 */
async function runTaskNode({
  workspace,
  graph,
  node,
  cliOptions = {},
  skipCache = false,
  silent = false,
  prefix = '',
  activeChildren = null,
}) {
  const startedAt = Date.now();
  const { cacheable: outputsCacheable, outputs: effectiveOutputs } = resolveEffectiveTaskOutputs(
    workspace,
    node,
    cliOptions
  );
  const canCache = Boolean(
    !skipCache &&
    outputsCacheable &&
    workspace.cache?.enabled &&
    node.target.cache &&
    !SERVE_EXECUTORS.has(node.target.executor)
  );

  const protectedDirs = collectProtectedCacheDirs(workspace, node);
  let hash = null;
  if (canCache) {
    hash = computeTaskHash(workspace, graph, {
      projectName: node.projectName,
      targetName: node.targetName,
      target: node.target,
      cliOptions,
    });
    const cached = readCacheEntry(workspace, hash);
    if (cached && restoreCacheOutputs(workspace, cached, effectiveOutputs, { protectedDirs })) {
      if (!silent) {
        const c = createStyler();
        if (cached.stdout) {
          process.stdout.write(prefix ? prefixLines(cached.stdout, prefix) : cached.stdout);
        }
        if (cached.stderr) {
          process.stderr.write(prefix ? prefixLines(cached.stderr, prefix) : cached.stderr);
        }
        process.stdout.write(
          `  ${c.cyan(GLYPHS.info)} ${c.bold(node.id)} ${c.cyan('cached')} ${c.dim(`(${formatDuration(Date.now() - startedAt)})`)}\n`,
        );
      }
      return {
        id: node.id,
        projectName: node.projectName,
        targetName: node.targetName,
        ok: true,
        exitCode: 0,
        cached: true,
        hash,
        durationMs: Date.now() - startedAt,
        stdout: cached.stdout,
        stderr: cached.stderr,
      };
    }
  }

  const execRes = await executeTarget({
    workspace,
    graph,
    project: node.project,
    targetName: node.targetName,
    target: node.target,
    cliOptions,
    silent,
    prefix,
    activeChildren,
  });

  if (canCache && hash && execRes.ok) {
    writeCacheEntry(workspace, hash, {
      meta: { project: node.projectName, target: node.targetName },
      stdout: execRes.stdout,
      stderr: execRes.stderr,
      outputs: effectiveOutputs,
      protectedDirs,
    });
  }

  return {
    id: node.id,
    projectName: node.projectName,
    targetName: node.targetName,
    ok: execRes.ok,
    exitCode: execRes.exitCode,
    cached: false,
    hash,
    durationMs: Date.now() - startedAt,
    stdout: execRes.stdout,
    stderr: execRes.stderr,
    handle: execRes.handle,
    result: execRes.result,
  };
}

function coerceParallel(parallel) {
  if (typeof parallel === 'number' && Number.isInteger(parallel) && parallel > 0) {
    return parallel;
  }
  if (typeof parallel === 'string' && /^\s*\d+\s*$/.test(parallel)) {
    const parsed = Number.parseInt(parallel.trim(), 10);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return Math.max(1, Math.min(4, os.cpus().length - 1));
}

/**
 * Executes a DAG of task nodes in dependency order with bounded parallelism.
 */
async function executeTaskDag({
  workspace,
  graph,
  taskMap,
  rootTaskIds = null,
  parallel = null,
  skipCache = false,
  cliOptions = {},
  silent = false,
}) {
  const serveNodes = [...taskMap.values()].filter((node) => SERVE_EXECUTORS.has(node.target.executor));
  if (serveNodes.length > 0) {
    const ids = serveNodes.map((n) => n.id).join(', ');
    throw new Error(
      `Interactive serve executor ("nulweld:dev" / "nulweld:server") cannot be executed inside a task DAG (${ids}). Use "nulweld dev" or "nulweld run <project>:<target>" instead.`
    );
  }

  const maxParallel = Math.max(1, coerceParallel(parallel));

  const remaining = new Set(taskMap.keys());
  const completed = new Map(); // id -> result
  const inFlight = new Set();
  const activeChildren = new Set();
  const multi = taskMap.size > 1;
  const startedAll = Date.now();
  let aborted = false;

  const terminateChildren = (signal) => {
    aborted = true;
    for (const child of activeChildren) {
      try {
        if (child && !child.killed && child.exitCode === null) {
          const sent = child.kill(process.platform === 'win32' ? undefined : signal);
          if (!sent) child.kill();
        }
      } catch {
        try {
          child.kill();
        } catch {}
      }
    }
  };
  const onSigInt = () => terminateChildren('SIGINT');
  const onSigTerm = () => terminateChildren('SIGTERM');

  function isReady(id) {
    const node = taskMap.get(id);
    for (const depId of node.deps) {
      const depRes = completed.get(depId);
      if (!depRes || !depRes.ok) return false;
    }
    return true;
  }

  function hasFailedDep(id) {
    const node = taskMap.get(id);
    for (const depId of node.deps) {
      const depRes = completed.get(depId);
      if (depRes && !depRes.ok) return true;
    }
    return false;
  }

  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  try {
    await new Promise((resolve) => {
      function schedule() {
        if (aborted) {
          for (const id of [...remaining]) {
            remaining.delete(id);
            const node = taskMap.get(id);
            completed.set(id, {
              id,
              projectName: node.projectName,
              targetName: node.targetName,
              ok: false,
              exitCode: 130,
              cached: false,
              skipped: true,
              durationMs: 0,
              stdout: '',
              stderr: `Skipped ${id} because execution was interrupted.\n`,
            });
          }
          if (inFlight.size === 0) {
            resolve();
          }
          return;
        }

        // Fixpoint loop: transitively mark all tasks whose prerequisite (direct or indirect) failed
        let markedAny = true;
        while (markedAny) {
          markedAny = false;
          for (const id of [...remaining]) {
            if (hasFailedDep(id)) {
              remaining.delete(id);
              markedAny = true;
              const node = taskMap.get(id);
              completed.set(id, {
                id,
                projectName: node.projectName,
                targetName: node.targetName,
                ok: false,
                exitCode: 1,
                cached: false,
                skipped: true,
                durationMs: 0,
                stdout: '',
                stderr: `Skipped ${id} because a prerequisite task failed.\n`,
              });
            }
          }
        }

        if (remaining.size === 0 && inFlight.size === 0) {
          resolve();
          return;
        }

        const readyIds = [...remaining].filter((id) => isReady(id)).sort();
        for (const id of readyIds) {
          if (inFlight.size >= maxParallel) break;
          remaining.delete(id);
          inFlight.add(id);
          const node = taskMap.get(id);
          const prefix = multi ? `[${id}] ` : '';
          // Only apply caller-provided `cliOptions` (e.g. `--out`) to requested root tasks,
          // never leaking them into transitive prerequisite dependencies.
          const nodeCliOptions = !rootTaskIds || rootTaskIds.has(id) ? cliOptions : {};

          runTaskNode({
            workspace,
            graph,
            node,
            cliOptions: nodeCliOptions,
            skipCache,
            silent,
            prefix,
            activeChildren,
          })
            .then((res) => {
              completed.set(id, res);
            })
            .catch((err) => {
              const msg = `${err?.message || err}\n`;
              if (!silent) process.stderr.write(`${prefix}${msg}`);
              completed.set(id, {
                id,
                projectName: node.projectName,
                targetName: node.targetName,
                ok: false,
                exitCode: 1,
                cached: false,
                durationMs: 0,
                stdout: '',
                stderr: msg,
              });
            })
            .finally(() => {
              inFlight.delete(id);
              schedule();
            });
        }

        if (inFlight.size === 0 && remaining.size > 0) {
          // Safety valve: mark any unrunnable tasks as failed so DAG execution never exits 0 on a stall
          for (const id of [...remaining]) {
            remaining.delete(id);
            const node = taskMap.get(id);
            const msg = `Task ${id} could not run because a prerequisite dependency was never satisfied.\n`;
            if (!silent) process.stderr.write(`${multi ? `[${id}] ` : ''}${msg}`);
            completed.set(id, {
              id,
              projectName: node.projectName,
              targetName: node.targetName,
              ok: false,
              exitCode: 1,
              cached: false,
              skipped: true,
              durationMs: 0,
              stdout: '',
              stderr: msg,
            });
          }
          resolve();
        }
      }

      schedule();
    });
  } finally {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
  }

  const results = [...completed.values()];
  const failed = results.filter((r) => !r.ok);
  const cachedCount = results.filter((r) => r.cached).length;
  const totalMs = Date.now() - startedAll;

  if (!silent && multi) {
    const c = createStyler();
    const okCount = results.length - failed.length;
    const rows = results
      .slice()
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((r) => [
        r.ok
          ? (r.cached ? c.cyan(`${GLYPHS.info} cached`) : c.green(`${GLYPHS.ok} passed`))
          : (r.skipped ? c.yellow(`${GLYPHS.warn} skipped`) : c.red(`${GLYPHS.err} failed`)),
        c.bold(r.id),
        c.dim(formatDuration(r.durationMs || 0)),
      ]);
    const summaryStatus =
      failed.length === 0
        ? c.green(`${GLYPHS.ok} ${okCount}/${results.length} succeeded`)
        : c.red(`${GLYPHS.err} ${okCount}/${results.length} succeeded (${failed.length} failed)`);
    const cacheTag = cachedCount > 0 ? c.cyan(` · ${cachedCount} cached`) : '';

    console.log('');
    console.log(formatTable(['Status', 'Task', 'Time'], rows, { align: ['left', 'left', 'right'] }));
    console.log('');
    console.log(
      formatCard({
        title: `NULWELD v${getNulweldVersion()}`,
        subtitle: 'runner',
        lines: [
          '',
          `  ${summaryStatus}${cacheTag} ${c.dim(`in ${formatDuration(totalMs)}`)}`,
          ...(failed.length > 0 ? [`  ${c.red('Failed:')} ${failed.map((f) => f.id).join(', ')}`] : []),
          '',
        ],
      }),
    );
    console.log('');
  }

  return {
    ok: failed.length === 0,
    exitCode: failed.length === 0 ? 0 : 1,
    results,
    cachedCount,
    durationMs: totalMs,
  };
}

/**
 * Runs `<projectName>:<targetName>` along with any `dependsOn` prerequisites.
 */
export async function runTarget({
  workspace,
  graph = null,
  projectName,
  targetName,
  cliOptions = {},
  skipCache = false,
  parallel = null,
  silent = false,
}) {
  const { project, target } = resolveProjectTarget(workspace, projectName, targetName);
  const resolvedGraph = graph || buildProjectGraph(workspace);

  // Interactive serve targets (`dev` / `server`) execute directly and return their server handle
  if (target.executor === 'nulweld:dev' || target.executor === 'nulweld:server') {
    const node = { id: `${projectName}:${targetName}`, projectName, targetName, project, target, deps: new Set() };
    const res = await runTaskNode({ workspace, graph: resolvedGraph, node, cliOptions, skipCache: true, silent });
    return {
      ...res,
      results: [res],
      cachedCount: 0,
    };
  }

  const taskMap = buildTaskGraph(workspace, resolvedGraph, [{ projectName, targetName }]);
  return executeTaskDag({
    workspace,
    graph: resolvedGraph,
    taskMap,
    rootTaskIds: new Set([`${projectName}:${targetName}`]),
    parallel,
    skipCache,
    cliOptions,
    silent,
  });
}

/**
 * Runs `<targetName>` across many (or all) workspace projects in topological dependency order.
 */
export async function runMany({
  workspace,
  targetName,
  projects = null,
  exclude = null,
  parallel = null,
  skipCache = false,
  cliOptions = {},
  silent = false,
}) {
  if (!targetName) {
    throw new Error('Missing target name. Usage: nulweld run-many -t <target> [--projects a,b] [--parallel N]');
  }
  const graph = buildProjectGraph(workspace);
  const excludeSet = new Set(Array.isArray(exclude) ? exclude : []);
  const requested = Array.isArray(projects) && projects.length > 0
    ? projects
    : workspace.projectList.map((p) => p.name);

  const rootTasks = [];
  for (const name of requested) {
    if (excludeSet.has(name)) continue;
    const proj = workspace.projects[name];
    if (!proj) {
      throw new Error(`Unknown project "${name}" in --projects.`);
    }
    if (proj.targets?.[targetName]) {
      rootTasks.push({ projectName: name, targetName });
    }
  }

  if (rootTasks.length === 0) {
    if (!silent) console.log(`\n  No workspace projects define target "${targetName}".\n`);
    return { ok: true, exitCode: 0, results: [], cachedCount: 0, durationMs: 0 };
  }

  const taskMap = buildTaskGraph(workspace, graph, rootTasks);
  const serveNodes = [...taskMap.values()].filter((node) => SERVE_EXECUTORS.has(node.target.executor));
  if (serveNodes.length > 0) {
    const ids = serveNodes.map((n) => n.id).join(', ');
    throw new Error(
      `Cannot run interactive serve target "${targetName}" via run-many (${ids}). Use "nulweld dev --all" for multi-app development or "nulweld run <project>:${targetName}" for a single server.`
    );
  }
  return executeTaskDag({
    workspace,
    graph,
    taskMap,
    rootTaskIds: new Set(rootTasks.map((t) => `${t.projectName}:${t.targetName}`)),
    parallel,
    skipCache,
    cliOptions,
    silent,
  });
}

/**
 * Computes git-affected projects and runs `<targetName>` across them in dependency order.
 */
export async function runAffected({
  workspace,
  targetName,
  base = null,
  head = 'HEAD',
  files = null,
  parallel = null,
  skipCache = false,
  cliOptions = {},
  silent = false,
}) {
  if (!targetName) {
    throw new Error('Missing target name. Usage: nulweld affected -t <target> [--base main] [--head HEAD]');
  }
  const graph = buildProjectGraph(workspace);
  const affectedInfo = computeAffectedProjects(workspace, graph, { base, head, files });

  if (!silent && affectedInfo.warning) {
    console.warn(`  [nulweld affected] ${affectedInfo.warning}`);
  }

  if (affectedInfo.affectedProjects.length === 0) {
    if (!silent) {
      console.log(`\n  No affected projects found (base: ${affectedInfo.base}, head: ${affectedInfo.head}).\n`);
    }
    return { ok: true, exitCode: 0, results: [], cachedCount: 0, durationMs: 0, affected: affectedInfo };
  }

  if (!silent) {
    console.log(
      `\n  Affected projects (${affectedInfo.affectedProjects.length}): ${affectedInfo.affectedProjects.join(', ')}`
    );
  }

  const res = await runMany({
    workspace,
    targetName,
    projects: affectedInfo.affectedProjects,
    parallel,
    skipCache,
    cliOptions,
    silent,
  });
  return { ...res, affected: affectedInfo };
}
