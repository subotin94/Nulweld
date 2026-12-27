/**
 * Workspace-graph multi-app dev orchestrator & Vite-style interactive watcher (`dev`)
 * for `@nulweld/cli`. Coordinates multiple frontends + deduplicated backends,
 * port-collision warnings (no silent auto-port), live dependency graph updates,
 * unified startup card, multiplexed colored log streaming, and interactive TTY shortcuts.
 * Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  checkPortAvailable,
  createWorkspaceWatcher,
  startBackendServer,
  startDevServer,
} from './dev-server.mjs';
import { loadWorkspace, resolveProjectOrDir } from './workspace.mjs';
import { buildProjectGraph } from './graph.mjs';
import { parsePortOption, toPosix } from './utils.mjs';
import {
  GLYPHS,
  createCliLogger,
  createProjectPrefixer,
  createStyler,
  formatCard,
  getNulweldVersion,
} from './terminal.mjs';

export { createWorkspaceWatcher };

/**
 * Parse a positional dev target token that may optionally include a `:port` suffix
 * (e.g. `demo`, `erp-web:4205`, `./apps/demo`, `C:\path\to\app`).
 */
export function parseDevTargetSpec(raw) {
  const token = String(raw || '').trim();
  if (!token) return { target: '', port: undefined };
  const lastColon = token.lastIndexOf(':');
  if (lastColon > 1) {
    const maybePort = token.slice(lastColon + 1);
    const left = token.slice(0, lastColon);
    if (/^\d+$/.test(maybePort) && left && !left.includes('\\') && !left.includes('/')) {
      return {
        target: left,
        port: parsePortOption(maybePort, 'port'),
      };
    }
  }
  return { target: token, port: undefined };
}

function openUrlSafely(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  const safeHref = parsed.href;
  try {
    let cmd;
    let args;
    if (process.platform === 'win32') {
      cmd = 'rundll32';
      args = ['url.dll,FileProtocolHandler', safeHref];
    } else if (process.platform === 'darwin') {
      cmd = 'open';
      args = [safeHref];
    } else {
      cmd = 'xdg-open';
      args = [safeHref];
    }
    const child = spawn(cmd, args, {
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function resolveApiFromWorkspaceProject(workspace, apiProjectName) {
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
    name: apiProj.name,
    entry: path.resolve(workspace.rootDir, entryRel),
    port: apiProj.targets?.dev?.options?.port ?? 3000,
    decorators: apiProj.targets?.dev?.options?.decorators ?? 'auto',
  };
}

/**
 * Attach Vite-style single-keypress shortcuts to an active dev orchestrator in TTY terminals.
 */
export function attachInteractiveShortcuts({
  onReload,
  onRestart,
  onOpen,
  onClear,
  onGraph,
  onToggleVerbose,
  onHelp,
  onQuit,
  stdin = process.stdin,
} = {}) {
  if (!stdin || !stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    return () => {};
  }

  const restoreRawMode = () => {
    try {
      stdin.setRawMode(wasRaw);
      stdin.pause();
    } catch {}
  };

  let active = true;
  const wasRaw = Boolean(stdin.isRaw);
  try {
    stdin.setRawMode(true);
    stdin.resume();
  } catch {
    return () => {};
  }

  const onProcessExit = () => {
    if (active) {
      active = false;
      restoreRawMode();
    }
  };
  process.once('exit', onProcessExit);

  const onData = (chunk) => {
    if (!active) return;
    const str = chunk.toString('utf8');
    // Ctrl+C -> graceful shutdown (even if batched with other bytes)
    if (str.includes('\u0003')) {
      onQuit?.();
      return;
    }
    // Ignore ANSI arrow / escape sequences
    if (str.startsWith('\x1b')) return;
    const key = str.trim().toLowerCase();
    if (!key) return;
    switch (key) {
      case 'r':
        onReload?.();
        break;
      case 's':
        onRestart?.();
        break;
      case 'o':
        onOpen?.();
        break;
      case 'c':
        onClear?.();
        break;
      case 'g':
        onGraph?.();
        break;
      case 'v':
        onToggleVerbose?.();
        break;
      case 'h':
      case '?':
        onHelp?.();
        break;
      case 'q':
        onQuit?.();
        break;
      default:
        break;
    }
  };

  stdin.on('data', onData);

  return () => {
    if (!active) return;
    active = false;
    stdin.off('data', onData);
    process.off('exit', onProcessExit);
    restoreRawMode();
  };
}

/**
 * Orchestrate one or more Nulweld frontend/backend apps under a single workspace-graph watcher.
 * Supports `--all`, multiple positional apps (`demo erp-web`), per-app `name:port`,
 * backend deduplication, port-collision warnings (never auto-porting), unified startup card,
 * colored project-prefixed log streaming, and interactive TTY keyboard shortcuts.
 */
export async function startWorkspaceDev({
  targets = [],
  all = false,
  host = '127.0.0.1',
  allowedHosts = [],
  port = undefined,
  apiPort = undefined,
  proxy = null,
  api = null,
  ssr = false,
  decorators = 'auto',
  verbose = false,
  silent = false,
  interactive = true,
  workspaceRoot = null,
  cwd = process.cwd(),
  onEvent = null,
  onQuit = null,
} = {}) {
  const workspace = loadWorkspace(cwd, { rootDir: workspaceRoot });
  const rootDir = workspace.rootDir;
  const logger = createCliLogger({ silent, verbose });
  const prefixer = createProjectPrefixer();

  const frontendPlans = [];
  const backendPlansMap = new Map(); // key (projectName or absEntry) -> plan
  const seenFrontends = new Set();

  function registerBackendPlan(plan) {
    const key = plan.name || path.resolve(plan.entry);
    if (!backendPlansMap.has(key)) {
      backendPlansMap.set(key, {
        key,
        name: plan.name,
        entry: path.resolve(plan.entry),
        port: plan.port ?? 3000,
        decorators: plan.decorators ?? decorators,
        ssr: Boolean(plan.ssr),
        webDir: plan.webDir || null,
      });
    } else {
      const existing = backendPlansMap.get(key);
      if (plan.ssr) {
        existing.ssr = true;
        if (plan.webDir) existing.webDir = plan.webDir;
      }
      if (plan.explicitPort !== undefined) {
        existing.port = plan.explicitPort;
      }
    }
    return backendPlansMap.get(key);
  }

  // 1. Expand target list from `--all` or positional target specs
  const rawTargets = Array.isArray(targets) && targets.length > 0 ? targets : [];
  if (all) {
    if (!workspace.isWorkspace) {
      throw new Error('`nulweld dev --all` requires a Nulweld workspace with `project.json` projects.');
    }
    const apps = workspace.projectList.filter((p) => p.projectType === 'application');
    if (apps.length === 0) {
      throw new Error('No applications found in this workspace.');
    }
    for (const proj of apps) {
      if (proj.runtime === 'node') {
        const entryRel =
          proj.targets?.dev?.options?.entry ||
          proj.entry ||
          toPosix(path.join(proj.rootRel, 'main.ts'));
        registerBackendPlan({
          name: proj.name,
          entry: path.resolve(rootDir, entryRel),
          port: proj.targets?.dev?.options?.port ?? 3000,
          decorators: proj.targets?.dev?.options?.decorators ?? decorators,
        });
      } else {
        const devOpts = proj.targets?.dev?.options || {};
        const dir = devOpts.dir ? path.resolve(rootDir, devOpts.dir) : proj.rootDir;
        let backendKey = null;
        if (typeof devOpts.apiProject === 'string' && devOpts.apiProject) {
          const resolvedApi = resolveApiFromWorkspaceProject(workspace, devOpts.apiProject);
          const bePlan = registerBackendPlan({
            name: resolvedApi.name,
            entry: resolvedApi.entry,
            port: devOpts.apiPort ?? devOpts['api-port'] ?? resolvedApi.port,
            decorators: devOpts.decorators ?? resolvedApi.decorators,
            ssr: Boolean(ssr || devOpts.ssr),
            webDir: dir,
          });
          backendKey = bePlan.key;
        } else if (typeof devOpts.api === 'string' && devOpts.api) {
          const absApi = path.resolve(rootDir, devOpts.api);
          const bePlan = registerBackendPlan({
            name: path.basename(path.dirname(absApi)) || 'api',
            entry: absApi,
            port: devOpts.apiPort ?? devOpts['api-port'] ?? 3000,
            decorators: devOpts.decorators ?? decorators,
            ssr: Boolean(ssr || devOpts.ssr),
            webDir: dir,
          });
          backendKey = bePlan.key;
        }
        seenFrontends.add(proj.name);
        frontendPlans.push({
          name: proj.name,
          dir,
          port: devOpts.port ?? 4200,
          proxy: devOpts.proxy ?? null,
          backendKey,
          ssr: Boolean(ssr || devOpts.ssr),
          decorators: devOpts.decorators ?? decorators,
        });
      }
    }
  } else {
    const specs = (rawTargets.length > 0 ? rawTargets : ['demo']).map((t) =>
      typeof t === 'string' ? parseDevTargetSpec(t) : t,
    );
    const isSingle = specs.length === 1;

    for (const spec of specs) {
      const resolved = resolveProjectOrDir(workspace, spec.target, cwd);
      if (resolved.kind === 'project') {
        const proj = resolved.project;
        if (proj.runtime === 'node') {
          const entryRel =
            proj.targets?.dev?.options?.entry ||
            proj.entry ||
            toPosix(path.join(proj.rootRel, 'main.ts'));
          const chosenPort =
            spec.port ??
            (isSingle && port !== undefined ? port : undefined) ??
            proj.targets?.dev?.options?.port ??
            3000;
          registerBackendPlan({
            name: proj.name,
            entry: path.resolve(rootDir, entryRel),
            port: chosenPort,
            explicitPort: spec.port ?? (isSingle ? port : undefined),
            decorators: decorators !== 'auto' ? decorators : (proj.targets?.dev?.options?.decorators ?? 'auto'),
          });
          continue;
        }

        if (seenFrontends.has(proj.name)) continue;
        seenFrontends.add(proj.name);

        const devOpts = proj.targets?.dev?.options || {};
        const dir = devOpts.dir ? path.resolve(rootDir, devOpts.dir) : proj.rootDir;
        const chosenPort =
          spec.port ??
          (isSingle && port !== undefined ? port : undefined) ??
          devOpts.port ??
          4200;
        const effectiveSsr = Boolean(ssr || devOpts.ssr);
        const effectiveProxy = (isSingle && proxy) ? proxy : (devOpts.proxy ?? null);

        let backendKey = null;
        if (isSingle && api) {
          const absApi = path.resolve(cwd, api);
          const bePlan = registerBackendPlan({
            name: path.basename(path.dirname(absApi)) || 'api',
            entry: absApi,
            port: apiPort ?? devOpts.apiPort ?? 3000,
            explicitPort: apiPort,
            decorators,
            ssr: effectiveSsr,
            webDir: dir,
          });
          backendKey = bePlan.key;
        } else if (typeof devOpts.apiProject === 'string' && devOpts.apiProject) {
          const resolvedApi = resolveApiFromWorkspaceProject(workspace, devOpts.apiProject);
          const chosenApiPort =
            (isSingle && apiPort !== undefined ? apiPort : undefined) ??
            devOpts.apiPort ??
            devOpts['api-port'] ??
            resolvedApi.port;
          const bePlan = registerBackendPlan({
            name: resolvedApi.name,
            entry: resolvedApi.entry,
            port: chosenApiPort,
            explicitPort: isSingle ? apiPort : undefined,
            decorators: decorators !== 'auto' ? decorators : resolvedApi.decorators,
            ssr: effectiveSsr,
            webDir: dir,
          });
          backendKey = bePlan.key;
        } else if (typeof devOpts.api === 'string' && devOpts.api) {
          const absApi = path.resolve(rootDir, devOpts.api);
          const bePlan = registerBackendPlan({
            name: path.basename(path.dirname(absApi)) || 'api',
            entry: absApi,
            port: (isSingle && apiPort !== undefined ? apiPort : undefined) ?? devOpts.apiPort ?? 3000,
            explicitPort: isSingle ? apiPort : undefined,
            decorators,
            ssr: effectiveSsr,
            webDir: dir,
          });
          backendKey = bePlan.key;
        }

        frontendPlans.push({
          name: proj.name,
          dir,
          port: chosenPort,
          proxy: effectiveProxy,
          backendKey,
          ssr: effectiveSsr,
          decorators: decorators !== 'auto' ? decorators : (devOpts.decorators ?? 'auto'),
        });
      } else {
        const dir = resolved.dir;
        const name = path.basename(dir) || 'web';
        const chosenPort =
          spec.port ??
          (isSingle && port !== undefined ? port : undefined) ??
          4200;
        let backendKey = null;
        if (isSingle && api) {
          const absApi = path.resolve(cwd, api);
          const bePlan = registerBackendPlan({
            name: path.basename(path.dirname(absApi)) || 'api',
            entry: absApi,
            port: apiPort ?? 3000,
            explicitPort: apiPort,
            decorators,
            ssr: Boolean(ssr),
            webDir: dir,
          });
          backendKey = bePlan.key;
        }
        frontendPlans.push({
          name,
          dir,
          port: chosenPort,
          proxy: isSingle ? proxy : null,
          backendKey,
          ssr: Boolean(ssr),
          decorators,
        });
      }
    }
  }

  // Register names upfront so prefix alignment is consistent from the first log line
  for (const plan of frontendPlans) prefixer.register(plan.name);
  for (const plan of backendPlansMap.values()) prefixer.register(plan.name);

  // 2. Start backends first with strict port-collision warning & skip (no silent auto-port)
  const claimedPorts = new Map(); // `${host}:${port}` -> projectName
  const runningBackends = [];
  const runningBackendsByKey = new Map();
  const runningFrontends = [];
  const skipped = [];

  async function tryClaimPort(name, targetPort, kind) {
    if (targetPort === 0) return { ok: true };
    const key = `${host}:${targetPort}`;
    if (claimedPorts.has(key)) {
      const owner = claimedPorts.get(key);
      const reason = `Port ${targetPort} is already assigned to "${owner}" in this session`;
      logger.warn(
        `${reason} — skipping ${kind} "${name}". Specify a unique port (e.g. ${name}:${targetPort + 1} or --port) or update project.json.`,
        'port',
      );
      skipped.push({ name, kind, port: targetPort, reason });
      return { ok: false, reason };
    }
    const probe = await checkPortAvailable(host, targetPort);
    if (!probe.ok) {
      const reason = `Port ${targetPort} on ${host} is already in use (${probe.code || 'EADDRINUSE'})`;
      logger.warn(
        `${reason} — skipping ${kind} "${name}". Free port ${targetPort} or specify another port.`,
        'port',
      );
      skipped.push({ name, kind, port: targetPort, reason });
      return { ok: false, reason };
    }
    claimedPorts.set(key, name);
    return { ok: true };
  }

  for (const plan of backendPlansMap.values()) {
    const claim = await tryClaimPort(plan.name, plan.port, 'backend');
    if (!claim.ok) continue;

    const backendEnv = plan.ssr
      ? {
          NULWELD_DEV_SSR: '1',
          NULWELD_RENDER_MODE: 'ssr',
          ...(plan.webDir ? { NULWELD_WEB_DIR: plan.webDir } : {}),
        }
      : null;

    try {
      const srv = await startBackendServer({
        entry: plan.entry,
        projectName: plan.name,
        watch: true,
        managedWatch: true,
        managedByDev: true,
        port: plan.port,
        host,
        decorators: plan.decorators,
        cwd: rootDir,
        workspaceRoot: rootDir,
        env: backendEnv,
        stdio: 'pipe',
        prefixer: silent ? null : prefixer,
        verbose,
        silent,
        waitForReady: true,
        onCrash: ({ projectName: crashedName, code, signal, stderr }) => {
          const stderrText = String(stderr || '').trim();
          const entryRel = toPosix(path.relative(rootDir, plan.entry));
          const exitDesc = signal ? `terminated by signal ${signal}` : `exited with code ${code}`;
          const frame = logger.codeFrame(
            {
              kind: 'Backend Crash',
              message: stderrText || `Backend "${crashedName}" ${exitDesc}`,
              detail: stderrText || `Backend "${crashedName}" ${exitDesc}`,
              file: entryRel,
            },
            {
              filePath: plan.entry,
              displayPath: entryRel,
              rootDir,
              project: crashedName,
            },
          );
          const crashedSrv = runningBackendsByKey.get(plan.key);
          for (const fe of runningFrontends) {
            if (crashedSrv && fe.backendRef === crashedSrv) {
              fe.broadcastError?.(frame.structured);
            }
          }
          if (typeof onEvent === 'function') {
            onEvent({
              type: 'backend-crash',
              projectName: crashedName,
              code,
              signal,
              error: frame.structured,
            });
          }
        },
      });
      runningBackends.push(srv);
      runningBackendsByKey.set(plan.key, srv);
    } catch (err) {
      if (err?.code === 'EADDRINUSE') {
        claimedPorts.delete(`${host}:${plan.port}`);
        const reason = `Port ${plan.port} on ${host} is already in use (EADDRINUSE)`;
        logger.warn(`${reason} — skipping backend "${plan.name}".`, 'port');
        skipped.push({ name: plan.name, kind: 'backend', port: plan.port, reason });
      } else {
        for (const b of runningBackends) await b.close();
        throw err;
      }
    }
  }

  // 3. Start frontends with strict port-collision warning & skip
  for (const plan of frontendPlans) {
    const claim = await tryClaimPort(plan.name, plan.port, 'frontend');
    if (!claim.ok) continue;

    const linkedBackend = plan.backendKey ? runningBackendsByKey.get(plan.backendKey) || null : null;
    if (plan.backendKey && !linkedBackend) {
      logger.warn(
        `Backend "${plan.backendKey}" was not started — "${plan.name}" will start without a live API proxy.`,
        plan.name,
      );
    }

    try {
      const fe = await startDevServer({
        dir: plan.dir,
        projectName: plan.name,
        port: plan.port,
        host,
        allowedHosts,
        proxy: plan.proxy || (linkedBackend ? linkedBackend.url : null),
        api: null,
        decorators: plan.decorators,
        ssr: plan.ssr && Boolean(linkedBackend),
        workspaceRoot: rootDir,
        managedWatch: true,
        prefixer,
        verbose,
        silent,
      });
      fe.backendRef = linkedBackend;
      fe.apiServer = linkedBackend;
      fe.apiUrl = linkedBackend ? linkedBackend.url : null;
      fe.apiPort = linkedBackend ? linkedBackend.port : null;
      runningFrontends.push(fe);
    } catch (err) {
      if (err?.code === 'EADDRINUSE') {
        claimedPorts.delete(`${host}:${plan.port}`);
        const reason = `Port ${plan.port} on ${host} is already in use (EADDRINUSE)`;
        logger.warn(`${reason} — skipping frontend "${plan.name}".`, 'port');
        skipped.push({ name: plan.name, kind: 'frontend', port: plan.port, reason });
      } else {
        for (const f of runningFrontends) await f.close();
        for (const b of runningBackends) await b.close();
        throw err;
      }
    }
  }

  if (runningFrontends.length === 0 && runningBackends.length === 0) {
    const details = skipped.map((s) => `${s.name} (:${s.port})`).join(', ');
    throw new Error(`No dev servers could start because requested ports are already in use: ${details}`);
  }

  // 4. Start shared workspace-graph watcher across all running frontends & backends
  const watcher = createWorkspaceWatcher({
    workspaceRoot: rootDir,
    frontends: runningFrontends,
    backends: runningBackends,
    logger,
    prefixer,
    silent,
    verbose,
    onEvent,
  }).start();

  // Wire SCSS dependency recording from HTTP requests into the shared watcher
  for (const fe of runningFrontends) {
    const origRecord = fe.recordScssDeps;
    fe.recordScssDeps = (entryAbs, deps) => {
      origRecord?.(entryAbs, deps);
      watcher.recordScssDependencies(entryAbs, deps);
    };
  }

  const canInteract = Boolean(interactive && !silent && process.stdin && process.stdin.isTTY);

  function printStartupCard() {
    if (silent) return;
    const c = createStyler();
    const lines = [''];
    const namePad = Math.max(
      10,
      ...[...runningFrontends, ...runningBackends, ...skipped].map((x) => String(x.projectName || x.name || '').length + 1),
    );

    if (runningFrontends.length > 0) {
      lines.push(`  ${c.dim('Frontend')}`);
      for (const fe of runningFrontends) {
        const mode = fe.ssr ? 'ssr' : 'spa';
        const proxyTag = fe.backendRef
          ? ` · proxy -> ${fe.backendRef.projectName}`
          : '';
        lines.push(
          `   ${c.cyan(GLYPHS.arrow)} ${c.bold(fe.projectName.padEnd(namePad))} ${c.url(`${fe.url}/`)}   ${c.dim(`(${mode}${proxyTag})`)}`,
        );
      }
    }

    if (runningBackends.length > 0) {
      if (lines.length > 1) lines.push('');
      lines.push(`  ${c.dim('Backend')}`);
      for (const be of runningBackends) {
        lines.push(
          `   ${c.magenta(GLYPHS.arrow)} ${c.bold(be.projectName.padEnd(namePad))} ${c.url(`${be.url}/`)}   ${c.dim('(/api · /__devtools · /admin · /ws)')}`,
        );
      }
    }

    if (skipped.length > 0) {
      lines.push('');
      lines.push(`  ${c.yellow('Skipped (port in use)')}`);
      for (const s of skipped) {
        lines.push(
          `   ${c.yellow(GLYPHS.warn)} ${c.bold(s.name.padEnd(namePad))} ${c.yellow(`:${s.port}`)}   ${c.dim(s.reason)}`,
        );
      }
    }

    const stats = watcher.getStats();
    const parts = [];
    if (stats.projectCount > 0) parts.push(`${stats.projectCount} workspace projects`);
    if (runningFrontends.length > 0) parts.push(`${runningFrontends.length} frontend`);
    if (runningBackends.length > 0) parts.push(`${runningBackends.length} backend`);
    lines.push('');
    lines.push(
      `  ${c.dim('Watching'.padEnd(11))} ${c.green(parts.join(' · ') || 'active')} ${c.dim('(graph-aware HMR + CSS hot-swap)')}`,
    );
    if (canInteract) {
      lines.push(
        `  ${c.dim('Shortcuts'.padEnd(11))} ${c.white('r')} ${c.dim('reload ·')} ${c.white('s')} ${c.dim('restart ·')} ${c.white('o')} ${c.dim('open ·')} ${c.white('g')} ${c.dim('graph ·')} ${c.white('v')} ${c.dim('verbose ·')} ${c.white('h')} ${c.dim('help ·')} ${c.white('q')} ${c.dim('quit')}`,
      );
    }
    lines.push('');

    console.log(
      '\n' +
        formatCard({
          title: `NULWELD v${getNulweldVersion()}`,
          subtitle: runningFrontends.length + runningBackends.length > 1 ? 'workspace dev' : 'dev',
          lines,
        }) +
        '\n',
    );
  }

  function printShortcutsHelp() {
    const c = createStyler();
    console.log(
      '\n' +
        formatCard({
          title: 'Shortcuts',
          subtitle: 'interactive watcher',
          lines: [
            '',
            `  ${c.cyan('r')}   ${c.white('Reload all connected browser tabs')}`,
            `  ${c.cyan('s')}   ${c.white('Restart running backend server(s) and reload linked browsers')}`,
            `  ${c.cyan('o')}   ${c.white('Open frontend URL(s) in default browser')}`,
            `  ${c.cyan('c')}   ${c.white('Clear console and reprint status card')}`,
            `  ${c.cyan('g')}   ${c.white('Show watched dependency graph & connected browser clients')}`,
            `  ${c.cyan('v')}   ${c.white('Toggle verbose logging')} ${c.dim(`(currently ${logger.verbose ? 'on' : 'off'})`)}`,
            `  ${c.cyan('h')}   ${c.white('Show this help card')}`,
            `  ${c.cyan('q')}   ${c.white('Quit dev servers cleanly')}`,
            '',
          ],
        }) +
        '\n',
    );
  }

  function printLiveGraph() {
    const c = createStyler();
    const g = watcher.getGraph() || (workspace.isWorkspace ? buildProjectGraph(workspace) : null);
    const stats = watcher.getStats();
    const lines = [''];

    for (const fe of runningFrontends) {
      const deps = g?.dependencies?.[fe.projectName] ? [...g.dependencies[fe.projectName]].sort() : [];
      const clients = fe.getClientCount();
      const depStr = deps.length > 0 ? c.dim(`-> ${deps.join(', ')}`) : c.dim('(no workspace deps)');
      lines.push(
        `  ${c.cyan(GLYPHS.arrow)} ${c.bold(fe.projectName)} ${c.dim(`[${clients} ${clients === 1 ? 'tab' : 'tabs'}]`)}  ${depStr}`,
      );
    }
    for (const be of runningBackends) {
      const deps = g?.dependencies?.[be.projectName] ? [...g.dependencies[be.projectName]].sort() : [];
      const depStr = deps.length > 0 ? c.dim(`-> ${deps.join(', ')}`) : c.dim('(no workspace deps)');
      lines.push(
        `  ${c.magenta(GLYPHS.arrow)} ${c.bold(be.projectName)} ${c.dim(`[restarts: ${be.getRestartCount()}]`)}  ${depStr}`,
      );
    }
    lines.push('');
    lines.push(
      `  ${c.dim(`Total reloads: ${stats.reloadCount} · Watched roots: ${stats.watchedDirs} · Workspace projects: ${stats.projectCount}`)}`,
    );
    lines.push('');

    console.log(
      '\n' +
        formatCard({
          title: 'Watched Graph',
          subtitle: 'live',
          lines,
        }) +
        '\n',
    );
  }

  printStartupCard();

  let closePromise = null;
  let detachShortcuts = () => {};

  async function close() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      detachShortcuts();
      watcher.close();
      await Promise.all([
        ...runningFrontends.map((fe) => fe.close().catch(() => {})),
        ...runningBackends.map((be) => be.close().catch(() => {})),
      ]);
    })();
    return closePromise;
  }

  if (canInteract) {
    detachShortcuts = attachInteractiveShortcuts({
      onReload: () => {
        watcher.triggerReloadAll('manual').then(() => {
          const totalClients = runningFrontends.reduce((sum, fe) => sum + fe.getClientCount(), 0);
          logger.reload(
            `reloaded all frontends ${logger.c.dim(`(${runningFrontends.length} apps, ${totalClients} ${totalClients === 1 ? 'client' : 'clients'})`)}`,
            'dev',
          );
        }).catch(() => {});
      },
      onRestart: () => {
        if (runningBackends.length === 0) {
          logger.info('no backend servers running in this session', 'dev');
          return;
        }
        watcher.triggerRestartBackends('manual').catch(() => {});
      },
      onOpen: () => {
        if (runningFrontends.length === 0) {
          logger.info('no frontend URLs to open', 'dev');
          return;
        }
        for (const fe of runningFrontends) {
          openUrlSafely(`${fe.url}/`);
          logger.info(`opened ${logger.c.cyan(`${fe.url}/`)}`, fe.projectName);
        }
      },
      onClear: () => {
        process.stdout.write('\x1b[2J\x1b[0f');
        printStartupCard();
      },
      onGraph: () => {
        printLiveGraph();
      },
      onToggleVerbose: () => {
        const next = !logger.verbose;
        logger.setVerbose(next);
        for (const fe of runningFrontends) fe.setVerbose?.(next);
        for (const be of runningBackends) be.setVerbose?.(next);
        logger.info(`verbose logging ${next ? logger.c.green('enabled') : logger.c.dim('disabled')}`, 'dev');
      },
      onHelp: () => {
        printShortcutsHelp();
      },
      onQuit: () => {
        if (typeof onQuit === 'function') {
          onQuit();
        } else {
          logger.info('shutting down dev servers…', 'dev');
          close().finally(() => process.exit(0));
        }
      },
    });
  }

  return {
    frontends: runningFrontends,
    backends: runningBackends,
    skipped,
    watcher,
    url: runningFrontends[0]?.url || runningBackends[0]?.url || null,
    port: runningFrontends[0]?.port ?? runningBackends[0]?.port ?? null,
    apiUrl: runningBackends[0]?.url || null,
    apiPort: runningBackends[0]?.port ?? null,
    reloadAll: () => watcher.triggerReloadAll('api'),
    restartBackends: () => watcher.triggerRestartBackends('api'),
    getStatus: () => ({
      frontends: runningFrontends.map((f) => ({ name: f.projectName, url: f.url, port: f.port, clients: f.getClientCount() })),
      backends: runningBackends.map((b) => ({ name: b.projectName, url: b.url, port: b.port, restarts: b.getRestartCount() })),
      skipped: [...skipped],
      stats: watcher.getStats(),
    }),
    close,
  };
}
