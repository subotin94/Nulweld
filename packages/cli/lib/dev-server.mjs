/**
 * Backend server runner (`server`), HTTP/WS reverse proxy,
 * workspace-graph file watcher (`createWorkspaceWatcher`),
 * and full-stack dev server with native TSX/SCSS compilation, CSS hot-swap,
 * compile-on-save code frames, and SSE error overlay (`dev`)
 * for `@nulweld/cli`. Zero external dependencies.
 */

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  CLI_PACKAGES_DIR,
  FULLSTACK_PROXY_PREFIXES,
  KNOWN_FILE_EXTENSIONS,
  MIME_TYPES,
  SECURITY_HEADERS,
  SERVER_WATCH_EXTENSIONS,
  WATCHED_EXTENSIONS,
  WS_PROXY_PREFIXES,
} from './constants.mjs';
import {
  filterShadowedPackageImports,
  formatHostForUrl,
  hasUnsafeRawPath,
  isPathInside,
  isScssPartialPath,
  isSensitiveOrHiddenPath,
  loadConsumerNpm,
  normalizeConnectHost,
  parsePortOption,
  readNulweldConfig,
  resolveOfficialPackageAsset,
  resolveOptionalDecoratorCompilerPath,
  resolveSafePath,
  resolveWorkspacePackageFile,
  sha256Hex,
  shouldIgnoreWatchPath,
  toPosix,
  validateSafeDiskPath,
  findWorkspaceRoot,
  walkFiles,
} from './utils.mjs';
import { rewriteImportSpecifiers } from './lexer.mjs';
import { transformDevHtml } from './html.mjs';
import {
  buildScssCompileOptions,
  findOwningProject,
  isBrowserAccessibleLibFile,
  loadWorkspace,
} from './workspace.mjs';
import { buildProjectGraph, updateProjectGraphForFiles } from './graph.mjs';
import {
  GLYPHS,
  createCliLogger,
  createProjectPrefixer,
  createStyler,
  formatCard,
  formatCodeFrame,
  formatDuration,
  getNulweldVersion,
  stripAnsi,
  supportsColor,
} from './terminal.mjs';
import { compileTsx, compileTs, preloadDecoratorCompiler } from '../tsx-compiler.mjs';
import { compileScss } from '../scss-compiler.mjs';
import { resolveNpmRequest } from '../npm-resolver.mjs';

function allocateFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, host, () => {
      const addr = probe.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/**
 * Probes whether `(host, port)` is available to bind.
 * Port `0` always resolves as available (ephemeral port).
 */
export function checkPortAvailable(host = '127.0.0.1', port = 4200) {
  if (port === 0) return Promise.resolve({ ok: true, code: null });
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', (err) => {
      resolve({ ok: false, code: err?.code || 'EADDRINUSE', error: err });
    });
    probe.listen(port, host, () => {
      probe.close(() => resolve({ ok: true, code: null }));
    });
  });
}

function waitForTcpPort(host, port, { timeoutMs = 6000, isExited = () => false } = {}) {
  const deadline = Date.now() + timeoutMs;
  const connectHost = normalizeConnectHost(host);
  return new Promise((resolve, reject) => {
    let retryTimer = null;
    let activeSock = null;
    let finished = false;

    const cleanup = () => {
      clearTimeout(deadlineTimer);
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (activeSock) {
        try { activeSock.destroy(); } catch {}
        activeSock = null;
      }
    };

    const finishOk = () => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve(true);
    };

    const finishErr = (err) => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(err);
    };

    const deadlineTimer = setTimeout(() => {
      finishErr(new Error(`Timed out waiting for backend server on ${formatHostForUrl(connectHost)}:${port}`));
    }, Math.max(1, timeoutMs));
    deadlineTimer.unref();

    function attempt() {
      if (finished) return;
      if (isExited()) {
        finishErr(new Error(`Backend server process exited before listening on ${formatHostForUrl(connectHost)}:${port}`));
        return;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        finishErr(new Error(`Timed out waiting for backend server on ${formatHostForUrl(connectHost)}:${port}`));
        return;
      }
      const sock = net.connect({ host: connectHost, port });
      activeSock = sock;
      let attemptSettled = false;
      sock.setTimeout(Math.min(Math.max(50, remaining), 250));
      sock.once('timeout', () => {
        sock.destroy(new Error('TCP connect attempt timed out'));
      });
      sock.once('connect', () => {
        attemptSettled = true;
        finishOk();
      });
      sock.once('error', () => {
        if (activeSock === sock) activeSock = null;
        sock.destroy();
        if (finished || attemptSettled) return;
        attemptSettled = true;
        if (isExited()) {
          finishErr(new Error(`Backend server process exited before listening on ${formatHostForUrl(connectHost)}:${port}`));
          return;
        }
        if (Date.now() >= deadline) {
          finishErr(new Error(`Timed out waiting for backend server on ${formatHostForUrl(connectHost)}:${port}`));
          return;
        }
        retryTimer = setTimeout(attempt, 15);
        retryTimer.unref();
      });
    }
    attempt();
  });
}

function killChildProcessSync(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  if (process.platform === 'win32' && proc.pid) {
    try {
      spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {}
  }
  try {
    proc.kill('SIGKILL');
  } catch {}
}

const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';
const MAX_SSE_CLIENT_BUFFER_BYTES = 1024 * 1024; // 1 MB

function normalizePathKey(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function startsWithMountPrefix(pathname, prefix) {
  if (CASE_INSENSITIVE_FS) {
    return pathname.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return pathname.startsWith(prefix);
}

function resolveDecodedPath(rootDir, decodedPath) {
  if (
    typeof decodedPath !== 'string' ||
    decodedPath.includes('\0') ||
    decodedPath.includes('\\') ||
    decodedPath.includes(':')
  ) {
    return null;
  }
  const rootResolved = path.resolve(rootDir);
  const relSegment = decodedPath.replace(/^\/+/, '');
  const resolved = path.resolve(rootResolved, relSegment);
  return validateSafeDiskPath(rootResolved, resolved);
}

function statsMatch(a, b) {
  return Boolean(a && b && a.mtimeNs === b.mtimeNs && a.size === b.size);
}

const CONFIG_MANIFEST_NAMES = new Set(['nulweld.json', 'project.json']);
const FULL_REGRAPH_MANIFEST_NAMES = new Set(['nulweld.json', 'project.json', 'package.json']);
const CODE_OR_ASSET_REGRAPH_EXTS = new Set(['.tsx', '.ts', '.mts', '.jsx', '.js', '.mjs', '.html', '.htm', '.scss', '.css']);
const STYLE_EXTS = new Set(['.css', '.scss']);
const SSR_RESTART_EXTENSIONS = new Set(['.tsx', '.ts', '.mts', '.jsx', '.js', '.mjs', '.html', '.htm']);
const MAX_DEV_COMPILE_CACHE_ENTRIES = 512;
const MAX_DEV_STATIC_CACHE_BYTES = 2 * 1024 * 1024; // 2 MB

function statBigIntSafe(filePath) {
  try {
    return fs.statSync(filePath, { bigint: true });
  } catch {
    return null;
  }
}

function safeRealpathOrResolved(filePath) {
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function makeWeakEtag(buf) {
  return `W/"${buf.length.toString(16)}-${sha256Hex(buf).slice(0, 16)}"`;
}

function matchesIfNoneMatch(ifNoneMatchHeader, etag) {
  if (typeof ifNoneMatchHeader !== 'string' || !ifNoneMatchHeader.trim() || !etag) {
    return false;
  }
  const trimmed = ifNoneMatchHeader.trim();
  if (trimmed === '*') return true;
  const extractOpaque = (rawTag) => {
    const t = rawTag.trim();
    if (t.startsWith('W/"') && t.endsWith('"')) return t.slice(2);
    if (t.startsWith('"') && t.endsWith('"')) return t;
    return null;
  };
  const target = extractOpaque(etag);
  if (!target) return false;
  for (const part of trimmed.split(',')) {
    const candidate = extractOpaque(part);
    if (candidate && candidate === target) return true;
  }
  return false;
}

function isPathInsideOrReal(rootCandidate, targetPath, realTargetPath = null) {
  if (!rootCandidate || !targetPath) return false;
  if (isPathInside(rootCandidate, targetPath)) return true;
  const realRoot = safeRealpathOrResolved(rootCandidate);
  const realTarget = realTargetPath || safeRealpathOrResolved(targetPath);
  return isPathInside(realRoot, realTarget);
}

function snapshotScssDeps(deps) {
  if (!Array.isArray(deps) || deps.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const dep of deps) {
    if (!dep) continue;
    const abs = path.resolve(dep);
    const dedupKey = normalizePathKey(safeRealpathOrResolved(abs));
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const st = statBigIntSafe(abs);
    out.push({
      path: abs,
      mtimeNs: st ? st.mtimeNs : -1n,
      size: st ? st.size : -1n,
    });
  }
  return out;
}

function scssDepSnapshotsMatch(before, after) {
  if (!Array.isArray(before) || !Array.isArray(after) || before.length !== after.length) {
    return false;
  }
  const beforeMap = new Map();
  for (const d of before) {
    if (!d || !d.path) return false;
    beforeMap.set(normalizePathKey(safeRealpathOrResolved(d.path)), d);
  }
  if (beforeMap.size !== after.length) return false;
  for (const d of after) {
    if (!d || !d.path || d.mtimeNs === -1n || d.size === -1n) return false;
    const prev = beforeMap.get(normalizePathKey(safeRealpathOrResolved(d.path)));
    if (!prev || prev.mtimeNs !== d.mtimeNs || prev.size !== d.size) {
      return false;
    }
  }
  return true;
}

function allScssDepsExist(depSnapshots) {
  if (!Array.isArray(depSnapshots)) return false;
  for (const d of depSnapshots) {
    if (!d || d.mtimeNs === -1n || d.size === -1n) return false;
  }
  return true;
}

function hasBackendRelevantExt(absFile) {
  const base = path.basename(absFile).toLowerCase();
  if (CONFIG_MANIFEST_NAMES.has(base)) return true;
  if (base === '.env' || base.startsWith('.env.')) return true;
  return SERVER_WATCH_EXTENSIONS.has(path.extname(base));
}

function normalizeErrorFileKey(filePath) {
  if (!filePath) return '__global__';
  const posix = String(filePath).replace(/\\/g, '/').replace(/^\.\//, '');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

/**
 * Filter child backend stdout lines in non-verbose mode so noisy `◆ DBG` / `◈ SQL`
 * entries stay hidden while slow SQL (`[SLOW ...]`), warnings, errors, and regular `INF`
 * lines (even if their message mentions the word "SQL") are always preserved.
 */
export function shouldShowBackendLogLine(line, { verbose = false } = {}) {
  if (verbose) return true;
  const plain = stripAnsi(line);
  if (/(?:^|\s)[◆◈]\s+(?:DBG|SQL)\b/.test(plain) && !/\[SLOW\b|▲\s+WRN\b|✖\s+ERR\b/.test(plain)) {
    return false;
  }
  return true;
}

/**
 * Launch a `@nulweld/server` entry directly with Node (`--watch` restart, optional `--decorators` hook).
 */
export async function startBackendServer({
  entry,
  projectName = null,
  watch = false,
  managedWatch = false,
  managedByDev = false,
  port = 3000,
  host = '127.0.0.1',
  decorators = 'auto',
  cwd = process.cwd(),
  workspaceRoot = null,
  env = null,
  stdio = 'inherit',
  prefixer = null,
  verbose = false,
  silent = false,
  waitForReady = false,
  readyTimeoutMs = 6000,
  onRestarting = null,
  onRestarted = null,
  onCrash = null,
} = {}) {
  if (!entry) {
    throw new Error('Missing server entry path. Usage: nulweld server <entry> [--watch] [--port 3000] [--decorators|--no-decorators]');
  }
  const validatedPort = parsePortOption(port, 'port');
  const entryPath = path.resolve(cwd, entry);
  if (!fs.existsSync(entryPath) || !fs.statSync(entryPath).isFile()) {
    throw new Error(`Server entry file does not exist: ${entryPath}`);
  }

  const rootDir = workspaceRoot ? path.resolve(workspaceRoot) : findWorkspaceRoot(path.dirname(entryPath));
  const resolvedPort = validatedPort === 0 ? await allocateFreePort(host) : validatedPort;
  const label = projectName || path.basename(path.dirname(entryPath)) || 'api';

  const nodeArgs = [];
  let decoratorsEnabled = false;
  if (decorators !== false) {
    const registerPath = resolveWorkspacePackageFile(rootDir, 'server', 'register.mjs');
    if (registerPath && fs.existsSync(registerPath)) {
      nodeArgs.push('--import', pathToFileURL(registerPath).href);
      decoratorsEnabled = true;
    } else if (decorators === true) {
      throw new Error(`Decorator register hook not found at: ${registerPath}`);
    }
  }
  nodeArgs.push(entryPath);

  const useColor = supportsColor();
  const isPiped = stdio === 'pipe' || Boolean(prefixer);
  const childEnv = {
    // `@nulweld/server` treats an unset NODE_ENV as production. A watched or dev-managed backend is a
    // development run, so default it; an explicit NODE_ENV (and plain `nulweld server`) is left alone.
    ...((watch || managedByDev) && !process.env.NODE_ENV ? { NODE_ENV: 'development' } : {}),
    ...process.env,
    PORT: String(resolvedPort),
    HOST: String(host),
    ...(managedByDev ? { NULWELD_MANAGED_BY_DEV: '1' } : {}),
    ...(isPiped && useColor
      ? { FORCE_COLOR: '1' }
      : isPiped && !useColor && process.env.FORCE_COLOR === undefined
        ? { NO_COLOR: '1' }
        : {}),
    ...(env || {}),
  };

  let child = null;
  let closed = false;
  let closePromise = null;
  let exitedEarly = false;
  let startupComplete = !waitForReady;
  let restartCount = 0;
  let restartInFlight = null;
  let pendingRestart = null;
  let isVerbose = Boolean(verbose);
  const watchers = [];
  let debounceTimer = null;
  let detachPipes = [];
  let recentStderr = [];

  const onProcessExit = () => {
    killChildProcessSync(child);
  };
  process.once('exit', onProcessExit);

  function cleanupPipes() {
    for (const fn of detachPipes) {
      try { fn(); } catch {}
    }
    detachPipes = [];
  }

  function recordStderrLine(line) {
    if (!line) return;
    recentStderr.push(line);
    if (recentStderr.length > 50) {
      recentStderr.shift();
    }
  }

  const effectiveStdio = prefixer && stdio === 'inherit' ? 'pipe' : stdio;

  function spawnChild() {
    exitedEarly = false;
    recentStderr = [];
    cleanupPipes();
    const proc = spawn(process.execPath, nodeArgs, {
      cwd,
      env: childEnv,
      stdio: effectiveStdio,
    });
    child = proc;

    if (effectiveStdio === 'pipe') {
      if (prefixer && !silent) {
        const detachOut = prefixer.pipeStream(label, proc.stdout, {
          targetStream: process.stdout,
          filter: (line) => shouldShowBackendLogLine(line, { verbose: isVerbose }),
        });
        const detachErr = prefixer.pipeStream(label, proc.stderr, {
          targetStream: process.stderr,
          onLine: recordStderrLine,
          filter: (line) => {
            if (isVerbose) return true;
            const plain = stripAnsi(line);
            if (/ExperimentalWarning:\s*(?:stripTypeScriptTypes|SQLite)|Use `node --trace-warnings/i.test(plain)) {
              return false;
            }
            return true;
          },
        });
        detachPipes.push(detachOut, detachErr);
      } else {
        // Always drain piped stdout when silent/unprefixed so the child never blocks on a full OS pipe buffer.
        proc.stdout?.resume();
        if (proc.stderr) {
          let buf = '';
          const onErrData = (chunk) => {
            buf += chunk.toString('utf8');
            let nl = buf.indexOf('\n');
            while (nl !== -1) {
              recordStderrLine(buf.slice(0, nl).replace(/\r$/, ''));
              buf = buf.slice(nl + 1);
              nl = buf.indexOf('\n');
            }
          };
          const onErrEnd = () => {
            if (buf) {
              recordStderrLine(buf.replace(/\r$/, ''));
              buf = '';
            }
          };
          proc.stderr.on('data', onErrData);
          proc.stderr.on('end', onErrEnd);
          detachPipes.push(() => {
            proc.stderr?.off('data', onErrData);
            proc.stderr?.off('end', onErrEnd);
          });
        }
      }
    }

    proc.once('exit', (code, signal) => {
      if (child === proc) {
        exitedEarly = true;
        const crashed = (code !== null && code !== 0) || Boolean(signal);
        if (!closed && startupComplete && !restartInFlight && crashed && typeof onCrash === 'function') {
          onCrash({
            projectName: label,
            code,
            signal,
            stderr: recentStderr.join('\n'),
          });
        }
      }
    });
    return proc;
  }

  async function stopChild(proc) {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    await new Promise((resolve) => {
      let done = false;
      let procExited = false;
      let treeKillDone = process.platform !== 'win32' || !proc.pid;
      let tkProc = null;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        resolve();
      };
      const maybeFinish = () => {
        if (procExited && treeKillDone) finish();
      };
      const onProcExit = () => {
        procExited = true;
        maybeFinish();
      };
      const fallbackDelayMs = process.platform === 'win32' ? 2000 : 1500;
      const killTimer = setTimeout(() => {
        if (tkProc && tkProc.exitCode === null && tkProc.signalCode === null) {
          try { tkProc.kill(); } catch {}
        }
        if (process.platform === 'win32' && proc.pid) {
          try {
            spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true,
            });
          } catch {}
        }
        try { proc.kill('SIGKILL'); } catch {}
        finish();
      }, fallbackDelayMs);
      killTimer.unref();
      proc.once('exit', onProcExit);
      proc.once('close', onProcExit);
      try {
        if (process.platform === 'win32' && proc.pid) {
          // Use non-blocking `taskkill /T /F` on Windows so the entire backend process tree
          // (including spawned grandchild helpers/workers) terminates cleanly without orphans.
          const tk = spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
          tkProc = tk;
          let tkSettled = false;
          const finishTreeKill = (fallbackKill) => {
            if (tkSettled) return;
            tkSettled = true;
            treeKillDone = true;
            if (proc.exitCode !== null || proc.signalCode !== null) {
              procExited = true;
            } else if (fallbackKill) {
              try { proc.kill(); } catch { procExited = true; }
            }
            maybeFinish();
          };
          tk.once('error', () => finishTreeKill(true));
          tk.once('exit', (code) => finishTreeKill(code !== 0));
        } else {
          proc.kill('SIGTERM');
        }
      } catch {
        finish();
      }
    });
  }

  async function close() {
    if (closePromise) return closePromise;
    closed = true;
    pendingRestart = null;
    closePromise = (async () => {
      process.off('exit', onProcessExit);
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = null;
      for (const w of watchers) {
        try { w.close(); } catch {}
      }
      watchers.length = 0;
      cleanupPipes();
      await stopChild(child);
      child = null;
    })();
    return closePromise;
  }

  const standaloneLogger = createCliLogger({ silent: silent || managedByDev, verbose: isVerbose });

  async function runRestartOnce(reason, shouldWait) {
    const startedAt = Date.now();
    const prev = child;
    if (typeof onRestarting === 'function') {
      try { await onRestarting({ projectName: label, reason }); } catch {}
    } else if (!silent && !managedByDev) {
      const c = standaloneLogger.c;
      standaloneLogger.reload(
        `restarting${reason ? c.dim(` (${reason})`) : ''}…`,
        c.cyan(label),
      );
    }
    await stopChild(prev);
    if (closed) return { ok: false, durationMs: Date.now() - startedAt };
    restartCount++;
    spawnChild();
    if (shouldWait && !closed) {
      await waitForTcpPort(host, resolvedPort, {
        timeoutMs: readyTimeoutMs,
        isExited: () => exitedEarly,
      });
    }
    const durationMs = Date.now() - startedAt;
    if (typeof onRestarted === 'function') {
      try { await onRestarted({ projectName: label, reason, durationMs, restartCount }); } catch {}
    } else if (!silent && !managedByDev && shouldWait) {
      standaloneLogger.ok(`ready in ${formatDuration(durationMs)}`, standaloneLogger.c.cyan(label));
    }
    return { ok: true, durationMs };
  }

  async function restart(reason = '', { waitForReady: shouldWait = false } = {}) {
    if (closed) return { ok: false, durationMs: 0 };
    if (restartInFlight) {
      pendingRestart = {
        reason: reason || pendingRestart?.reason || '',
        waitForReady: Boolean(pendingRestart?.waitForReady || shouldWait),
      };
      return restartInFlight;
    }
    restartInFlight = (async () => {
      let lastRes = null;
      let lastErr = null;
      let currentTask = { reason, waitForReady: shouldWait };
      while (!closed && currentTask) {
        try {
          lastRes = await runRestartOnce(currentTask.reason, currentTask.waitForReady);
          lastErr = null;
        } catch (err) {
          lastErr = err;
        }
        if (closed) {
          pendingRestart = null;
          break;
        }
        currentTask = pendingRestart;
        pendingRestart = null;
      }
      if (lastErr) throw lastErr;
      return lastRes || { ok: false, durationMs: 0 };
    })().finally(() => {
      restartInFlight = null;
    });
    return restartInFlight;
  }

  spawnChild();

  if (watch && !managedWatch) {
    const entryDir = path.dirname(entryPath);
    const backendWatchDirs = [entryDir];
    let ws = null;
    let graph = null;
    let ownerProj = null;
    try {
      ws = loadWorkspace(entryDir, { rootDir });
      if (ws?.isWorkspace) {
        graph = buildProjectGraph(ws);
        ownerProj = findOwningProject(ws, entryPath);
      }
    } catch {}

    const libsWatchDir = ws?.libsDir || path.join(rootDir, 'libs');
    const pkgsWatchDir = ws?.packagesDir || path.join(rootDir, 'packages');
    for (const extraDir of [libsWatchDir, pkgsWatchDir]) {
      if (
        extraDir &&
        fs.existsSync(extraDir) &&
        !backendWatchDirs.some((d) => normalizePathKey(d) === normalizePathKey(extraDir))
      ) {
        backendWatchDirs.push(extraDir);
      }
    }

    const isRelevantToBackend = (watchDir, relFilename) => {
      if (normalizePathKey(watchDir) === normalizePathKey(entryDir)) return true;
      if (!ws?.isWorkspace || !graph || !ownerProj) {
        return normalizePathKey(watchDir) === normalizePathKey(libsWatchDir);
      }
      const absFile = path.resolve(watchDir, relFilename);
      const changedOwner = findOwningProject(ws, absFile);
      if (!changedOwner) return false;
      if (changedOwner.name === ownerProj.name) return true;
      // Reverse BFS from changedOwner to see if ownerProj depends on it
      const visited = new Set([changedOwner.name]);
      const queue = [changedOwner.name];
      while (queue.length > 0) {
        const cur = queue.shift();
        for (const dep of graph.dependents[cur] || []) {
          if (dep === ownerProj.name) return true;
          if (!visited.has(dep)) {
            visited.add(dep);
            queue.push(dep);
          }
        }
      }
      return false;
    };

    for (const watchDir of backendWatchDirs) {
      try {
        const watcher = fs.watch(watchDir, { recursive: true }, (_eventType, filename) => {
          if (closed) return;
          const name = filename ? String(filename) : '';
          if (shouldIgnoreWatchPath(name, SERVER_WATCH_EXTENSIONS)) return;
          if (!isRelevantToBackend(watchDir, name)) return;
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => {
            restart(name, { waitForReady: true }).catch((err) => {
              if (!silent && !managedByDev) {
                standaloneLogger.error(`restart failed: ${err?.message || err}`, standaloneLogger.c.red(label));
              }
            });
          }, 40);
        });
        watcher.on('error', () => {});
        watchers.push(watcher);
      } catch {
        // Ignore platforms where recursive watch isn't supported
      }
    }
  }

  if (waitForReady) {
    try {
      await waitForTcpPort(host, resolvedPort, {
        timeoutMs: readyTimeoutMs,
        isExited: () => exitedEarly,
      });
      if (exitedEarly) {
        throw new Error(`Backend server process exited before listening on ${formatHostForUrl(host)}:${resolvedPort}`);
      }
      startupComplete = true;
    } catch (err) {
      const errLog = recentStderr.join('\n').trim();
      await close();
      if (err instanceof Error) {
        if (errLog) err.stderr = errLog;
        if (!err.code && /\bEADDRINUSE\b|address already in use/i.test(errLog)) {
          err.code = 'EADDRINUSE';
        }
      }
      throw err;
    }
  }

  const connectHost = normalizeConnectHost(host);
  const url = `http://${formatHostForUrl(connectHost)}:${resolvedPort}`;
  if (!silent && !managedByDev) {
    const c = createStyler();
    const relEntry = toPosix(path.relative(rootDir, entryPath));
    console.log(
      '\n' +
        formatCard({
          title: `NULWELD v${getNulweldVersion()}`,
          subtitle: 'server',
          lines: [
            '',
            `  ${c.cyan(GLYPHS.arrow)} ${c.bold(label.padEnd(10))} ${c.url(url)}`,
            `  ${c.dim('Entry'.padEnd(12))} ${c.white(relEntry)}`,
            `  ${c.dim('Watch'.padEnd(12))} ${watch ? c.green('enabled') : c.gray('disabled')}`,
            `  ${c.dim('Decorators'.padEnd(12))} ${decoratorsEnabled ? c.cyan('@nulweld/server/register') : c.dim('native zero-compile')}`,
            '',
          ],
        }) +
        '\n',
    );
  }

  return {
    entry: entryPath,
    entryDir: path.dirname(entryPath),
    projectName: label,
    port: resolvedPort,
    host,
    url,
    watch: Boolean(watch),
    decorators: decoratorsEnabled,
    nodeArgs,
    getChild: () => child,
    getRestartCount: () => restartCount,
    getLastErrorOutput: () => recentStderr.join('\n').trim(),
    setVerbose: (next) => {
      isVerbose = Boolean(next);
    },
    restart,
    close,
  };
}

function matchesPathPrefix(pathname, prefixes) {
  for (const prefix of prefixes) {
    if (pathname === prefix || pathname.startsWith(prefix + '/')) {
      return true;
    }
  }
  return false;
}

function parseProxyBaseUrl(proxyTarget) {
  if (!proxyTarget) return null;
  const parsed = new URL(proxyTarget);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported proxy target protocol: ${parsed.protocol}`);
  }
  const normalizedHost = normalizeConnectHost(parsed.hostname);
  if (normalizedHost !== parsed.hostname) {
    parsed.hostname = formatHostForUrl(normalizedHost);
  }
  return parsed;
}

/**
 * Validates and builds a safe upstream proxy URL, preventing path traversal and open-proxy SSRF
 * via protocol-relative URLs (e.g. `//evil.example/api`).
 */
function buildSafeProxyUrl(rawUrl, baseProxyUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
    return null;
  }
  if (hasUnsafeRawPath(rawUrl, { allowColon: true })) {
    return null;
  }
  let targetUrl;
  try {
    targetUrl = new URL(rawUrl, baseProxyUrl);
  } catch {
    return null;
  }
  if (targetUrl.origin !== baseProxyUrl.origin) {
    return null;
  }
  return targetUrl;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

const MAX_PROXY_REQUEST_BYTES = 25 * 1024 * 1024; // 25 MB
const PROXY_UPSTREAM_TIMEOUT_MS = 30_000;
const MAX_WS_UPGRADE_HEADER_BYTES = 16 * 1024; // 16 KB
const WS_KEY_RE = /^[A-Za-z0-9+/]{22}==$/;

function parseConnectionHeaderTokens(connHeader) {
  const tokens = new Set();
  if (!connHeader) return tokens;
  const list = Array.isArray(connHeader) ? connHeader : [connHeader];
  for (const item of list) {
    for (const part of String(item).split(',')) {
      const name = part.trim().toLowerCase();
      if (name) tokens.add(name);
    }
  }
  return tokens;
}

function stripHopByHopHeaders(rawHeaders, extraStrip = []) {
  const drop = new Set(HOP_BY_HOP_HEADERS);
  for (const name of parseConnectionHeaderTokens(rawHeaders?.connection)) {
    drop.add(name);
  }
  for (const name of extraStrip) {
    drop.add(String(name).toLowerCase());
  }
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders || {})) {
    if (drop.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

function parseHostHeader(rawHost) {
  if (typeof rawHost !== 'string') return null;
  const trimmed = rawHost.trim();
  if (!trimmed || /[\r\n\s/@\\]/.test(trimmed)) return null;
  if (trimmed.startsWith('[')) {
    const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(trimmed);
    if (!m) return null;
    if (m[2] !== undefined) {
      const p = Number(m[2]);
      if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
    }
    return { hostname: m[1].toLowerCase(), port: m[2] || null };
  }
  const m = /^([^:]+)(?::(\d+))?$/.exec(trimmed);
  if (!m) return null;
  if (m[2] !== undefined) {
    const p = Number(m[2]);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
  }
  return { hostname: m[1].toLowerCase(), port: m[2] || null };
}

function normalizeAllowedHostname(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('[') && s.endsWith(']')) {
    s = s.slice(1, -1);
  }
  const zoneIdx = s.indexOf('%');
  if (zoneIdx !== -1) {
    s = s.slice(0, zoneIdx);
  }
  return s;
}

export function buildAllowedHostnames(configuredHost, extraAllowedHosts = []) {
  const allowed = new Set(['localhost', '127.0.0.1', '::1']);
  const norm = normalizeAllowedHostname(configuredHost);
  if (norm === '0.0.0.0' || norm === '::') {
    try {
      const ifaces = os.networkInterfaces();
      for (const entries of Object.values(ifaces || {})) {
        if (!Array.isArray(entries)) continue;
        for (const info of entries) {
          if (!info || !info.address || info.internal) continue;
          const fam = info.family;
          if (norm === '0.0.0.0' && fam !== 'IPv4' && fam !== 4) continue;
          const addr = normalizeAllowedHostname(info.address);
          if (addr) allowed.add(addr);
        }
      }
    } catch {}
  } else if (norm) {
    allowed.add(norm);
  }
  const extras = Array.isArray(extraAllowedHosts)
    ? extraAllowedHosts
    : typeof extraAllowedHosts === 'string'
      ? extraAllowedHosts.split(',')
      : [];
  for (const entry of extras) {
    const h = normalizeAllowedHostname(entry);
    if (h) allowed.add(h);
  }
  return allowed;
}

function isAllowedRequestHost(req, allowedHostnames) {
  const rawHost = req.headers.host;
  if (rawHost === undefined) {
    return req.httpVersionMajor === 1 && req.httpVersionMinor === 0;
  }
  const parsed = parseHostHeader(rawHost);
  if (!parsed) return false;
  return allowedHostnames.has(parsed.hostname);
}

function isAllowedSameOriginHeader(req, allowedHostnames, actualPort) {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  if (typeof origin !== 'string' || !origin.trim() || origin.trim().toLowerCase() === 'null') {
    return false;
  }
  let parsedOrigin;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return false;
  }
  if (parsedOrigin.protocol !== 'http:') return false;
  const originHost = parsedOrigin.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!allowedHostnames.has(originHost)) return false;
  const originPort = parsedOrigin.port || '80';
  const hostParsed = parseHostHeader(req.headers.host);
  const expectedPort = hostParsed?.port || (actualPort ? String(actualPort) : '80');
  if (originPort !== expectedPort) return false;
  if (hostParsed && originHost !== hostParsed.hostname) return false;
  return true;
}

/**
 * Guard dev-server HTTP requests against cross-site script/subresource exfiltration
 * (Vite CVE-2025-24010) while still allowing top-level browser navigations and
 * same-site multi-port local dev servers (`vitejs/vite#21849`).
 */
function isAllowedDevRequestOrigin(req, allowedHostnames) {
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (typeof origin !== 'string' || !origin.trim() || origin.trim().toLowerCase() === 'null') {
      return false;
    }
    let parsedOrigin;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      return false;
    }
    if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
      return false;
    }
    const originHost = parsedOrigin.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!allowedHostnames.has(originHost)) {
      return false;
    }
  }

  const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    const method = String(req.method || 'GET').toUpperCase();
    const secFetchMode = String(req.headers['sec-fetch-mode'] || '').trim().toLowerCase();
    const secFetchDest = String(req.headers['sec-fetch-dest'] || '').trim().toLowerCase();
    const isSafeTopLevelNav =
      (method === 'GET' || method === 'HEAD') &&
      ((secFetchMode === 'navigate' && (!secFetchDest || secFetchDest === 'document')) ||
        (!secFetchMode && secFetchDest === 'document'));
    if (!isSafeTopLevelNav) {
      return false;
    }
  }

  return true;
}

const BLOCKED_SENSITIVE_FILENAMES = new Set([
  'project.json',
  'nulweld.json',
  'nulweld.lock.json',
]);

function isBlockedDevFilePath(mountRoot, targetPath) {
  if (!mountRoot || !targetPath) return true;
  if (isSensitiveOrHiddenPath(mountRoot, targetPath, { allowWellKnown: true, includeLogs: false })) {
    return true;
  }
  const rel = toPosix(path.relative(path.resolve(mountRoot), path.resolve(targetPath)));
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('../')) return false;
  const base = path.posix.basename(rel).toLowerCase();
  if (BLOCKED_SENSITIVE_FILENAMES.has(base)) return true;
  return false;
}

function readFileWithRetrySync(filePath, encoding = undefined, maxRetries = 4) {
  for (let attempt = 0; ; attempt++) {
    try {
      return encoding !== undefined ? fs.readFileSync(filePath, encoding) : fs.readFileSync(filePath);
    } catch (err) {
      const code = err && err.code;
      if ((code === 'EBUSY' || code === 'EPERM') && attempt < maxRetries) {
        const delayMs = 15 * (attempt + 1);
        if (typeof SharedArrayBuffer === 'function' && typeof Atomics?.wait === 'function') {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
        } else {
          const until = Date.now() + delayMs;
          while (Date.now() < until) { /* short bounded wait */ }
        }
        continue;
      }
      throw err;
    }
  }
}

function proxyRequest(req, res, baseProxyUrl) {
  const targetUrl = buildSafeProxyUrl(req.url || '/', baseProxyUrl);
  if (!targetUrl) {
    res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden: Unsafe proxy path');
    return;
  }

  const declaredLen = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_PROXY_REQUEST_BYTES) {
    res.writeHead(413, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('413 Payload Too Large');
    req.resume();
    return;
  }

  const transport = targetUrl.protocol === 'https:' ? https : http;
  const origHost = typeof req.headers.host === 'string' ? req.headers.host : '';
  const headers = stripHopByHopHeaders(req.headers, ['x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-for']);
  headers.host = targetUrl.host;
  if (origHost) {
    headers['x-forwarded-host'] = origHost;
  }
  headers['x-forwarded-proto'] = 'http';
  headers['x-forwarded-for'] = req.socket?.remoteAddress || '127.0.0.1';

  let activeUpRes = null;
  let aborted = false;

  const failProxy = (status, message) => {
    if (aborted) return;
    aborted = true;
    try { activeUpRes?.destroy(); } catch {}
    try { upstream.destroy(); } catch {}
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    }
    if (!res.writableEnded && !res.destroyed) {
      res.end(message);
    }
  };

  const upstream = transport.request(
    targetUrl,
    { method: req.method, headers },
    (upRes) => {
      activeUpRes = upRes;
      const contentType = String(upRes.headers['content-type'] || '').toLowerCase();
      if (contentType.includes('text/event-stream')) {
        upstream.setTimeout(0);
      }

      upRes.on('error', (err) => {
        if (aborted) return;
        aborted = true;
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(502, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`Proxy response error: ${err.message}`);
        } else if (!res.destroyed) {
          res.destroy();
        }
      });
      upRes.on('aborted', () => {
        if (!res.writableEnded && !res.destroyed) {
          res.destroy();
        }
      });

      const outHeaders = stripHopByHopHeaders(upRes.headers);
      const existingLower = new Set(Object.keys(outHeaders).map((k) => k.toLowerCase()));
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
        if (!existingLower.has(k.toLowerCase())) {
          outHeaders[k] = v;
        }
      }
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(upRes.statusCode || 502, outHeaders);
      }
      upRes.pipe(res);
    },
  );

  upstream.setTimeout(PROXY_UPSTREAM_TIMEOUT_MS, () => {
    failProxy(504, '504 Gateway Timeout: Upstream proxy request timed out');
  });

  upstream.on('error', (err) => {
    failProxy(502, `Proxy error: ${err.message}`);
  });

  const tearDownUpstream = () => {
    aborted = true;
    try { activeUpRes?.destroy(); } catch {}
    try { upstream.destroy(); } catch {}
  };

  req.on('error', tearDownUpstream);
  req.on('aborted', tearDownUpstream);
  res.on('error', tearDownUpstream);
  res.on('close', () => {
    if (!res.writableEnded || (activeUpRes && !activeUpRes.complete)) {
      tearDownUpstream();
    }
  });

  let reqBytes = 0;
  req.on('data', (chunk) => {
    if (aborted) return;
    reqBytes += chunk.length;
    if (reqBytes > MAX_PROXY_REQUEST_BYTES) {
      req.unpipe(upstream);
      failProxy(413, '413 Payload Too Large');
      req.resume();
    }
  });

  req.pipe(upstream);
}

/**
 * Raw TCP/TLS WebSocket Upgrade proxy for `/ws/*` paths with strict method/upgrade/key validation,
 * path-traversal, origin-pinning, hop-by-hop/header sanitization, and 101-gated response buffering.
 */
function proxyWebSocketUpgrade(req, socket, head, baseProxyUrl, activeSockets, preUpgradeErrorListener = null) {
  const rejectEarly = (statusLine) => {
    if (!socket.destroyed && socket.writable) {
      try {
        socket.write(`${statusLine}\r\nConnection: close\r\n\r\n`);
      } catch {}
    }
    if (!socket.destroyed) socket.destroy();
  };

  const rawUrl = req.url || '/';
  const targetUrl = buildSafeProxyUrl(rawUrl, baseProxyUrl);
  if (!targetUrl) {
    rejectEarly('HTTP/1.1 403 Forbidden');
    return;
  }

  let normalizedWsPath;
  try {
    normalizedWsPath = path.posix.normalize(decodeURIComponent(targetUrl.pathname));
  } catch {
    rejectEarly('HTTP/1.1 400 Bad Request');
    return;
  }

  if (!matchesPathPrefix(normalizedWsPath, WS_PROXY_PREFIXES)) {
    rejectEarly('HTTP/1.1 404 Not Found');
    return;
  }

  const wsKey = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'].trim() : '';
  if (
    req.method !== 'GET' ||
    String(req.headers.upgrade || '').toLowerCase() !== 'websocket' ||
    !WS_KEY_RE.test(wsKey)
  ) {
    rejectEarly('HTTP/1.1 400 Bad Request');
    return;
  }

  if (socket.destroyed) {
    return;
  }

  const isSecure = targetUrl.protocol === 'https:';
  const targetPort = Number(targetUrl.port) || (isSecure ? 443 : 80);
  const targetHost =
    targetUrl.hostname.startsWith('[') && targetUrl.hostname.endsWith(']')
      ? targetUrl.hostname.slice(1, -1)
      : targetUrl.hostname;
  const connectOpts = isSecure
    ? {
        host: targetHost,
        port: targetPort,
        ...(net.isIP(targetHost) === 0 ? { servername: targetHost } : {}),
      }
    : { host: targetHost, port: targetPort };
  const upstream = isSecure ? tls.connect(connectOpts) : net.connect(connectOpts);

  activeSockets.add(socket);
  activeSockets.add(upstream);

  let responseStarted = false;
  let cleanedUp = false;

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    activeSockets.delete(socket);
    activeSockets.delete(upstream);
    if (!socket.destroyed) socket.destroy();
    if (!upstream.destroyed) upstream.destroy();
  };

  socket.on('error', cleanup);
  if (typeof preUpgradeErrorListener === 'function') {
    socket.off('error', preUpgradeErrorListener);
  }
  socket.on('close', cleanup);
  upstream.on('error', () => {
    if (!responseStarted && !socket.destroyed && socket.writable) {
      try {
        socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      } catch {}
    }
    cleanup();
  });
  upstream.on('close', cleanup);

  upstream.setTimeout(15000, () => {
    if (!responseStarted && !socket.destroyed && socket.writable) {
      try {
        socket.write('HTTP/1.1 504 Gateway Timeout\r\nConnection: close\r\n\r\n');
      } catch {}
    }
    cleanup();
  });

  const onConnect = () => {
    const reqPath = `${targetUrl.pathname}${targetUrl.search}`;
    const lines = [`GET ${reqPath} HTTP/1.1`];
    const rawHeaders = Array.isArray(req.rawHeaders) ? req.rawHeaders : [];
    const origHost = typeof req.headers.host === 'string' ? req.headers.host : '';

    const strippedHeaders = new Set([
      ...HOP_BY_HOP_HEADERS,
      ...parseConnectionHeaderTokens(req.headers.connection),
      'content-length',
      'transfer-encoding',
      'x-forwarded-for',
      'x-forwarded-host',
      'x-forwarded-proto',
      'host',
    ]);

    lines.push(`Host: ${targetUrl.host}`);
    lines.push('Connection: Upgrade');
    lines.push('Upgrade: websocket');

    for (let i = 0; i < rawHeaders.length; i += 2) {
      const name = String(rawHeaders[i] ?? '');
      const val = String(rawHeaders[i + 1] ?? '');
      if (/[\r\n]/.test(name) || /[\r\n]/.test(val) || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) continue;
      const lower = name.toLowerCase();
      if (strippedHeaders.has(lower)) continue;
      lines.push(`${name}: ${val}`);
    }
    if (origHost && !/[\r\n]/.test(origHost)) {
      lines.push(`X-Forwarded-Host: ${origHost}`);
    }
    lines.push('X-Forwarded-Proto: http');
    const remoteAddr = req.socket?.remoteAddress || '127.0.0.1';
    if (remoteAddr && !/[\r\n]/.test(remoteAddr)) {
      lines.push(`X-Forwarded-For: ${remoteAddr}`);
    }
    lines.push('', '');

    // Buffer upstream response headers until `\r\n\r\n` before forwarding `head` or piping client -> upstream
    let respBuf = Buffer.alloc(0);
    const onHandshakeData = (chunk) => {
      respBuf = respBuf.length === 0 ? chunk : Buffer.concat([respBuf, chunk]);
      const headerEnd = respBuf.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (respBuf.length > MAX_WS_UPGRADE_HEADER_BYTES) {
          upstream.off('data', onHandshakeData);
          if (!socket.destroyed && socket.writable) {
            try {
              socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
            } catch {}
          }
          cleanup();
        }
        return;
      }

      upstream.off('data', onHandshakeData);
      responseStarted = true;

      const headBytes = respBuf.subarray(0, headerEnd + 4);
      const restBytes = respBuf.subarray(headerEnd + 4);
      const headerText = respBuf.subarray(0, headerEnd).toString('latin1');
      const headerLines = headerText.split('\r\n');
      const statusLine = headerLines[0] || '';

      if (/^HTTP\/1\.1\s+101(?:\s|$)/i.test(statusLine)) {
        upstream.setTimeout(0);
        if (!socket.destroyed && socket.writable) {
          socket.write(headBytes);
          if (restBytes.length > 0) {
            socket.write(restBytes);
          }
        }
        if (head && head.length > 0 && !upstream.destroyed) {
          upstream.write(head);
        }
        upstream.pipe(socket);
        socket.pipe(upstream);
        return;
      }

      // Non-101 upstream response: NEVER write `head` or pipe client bytes to upstream;
      // forward upstream response cleanly to client and close both sockets.
      let contentLength = null;
      for (let i = 1; i < headerLines.length; i++) {
        const colon = headerLines[i].indexOf(':');
        if (colon === -1) continue;
        const hName = headerLines[i].slice(0, colon).trim().toLowerCase();
        if (hName === 'content-length') {
          const parsedCl = Number(headerLines[i].slice(colon + 1).trim());
          if (Number.isInteger(parsedCl) && parsedCl >= 0) {
            contentLength = parsedCl;
          }
        }
      }

      if (!socket.destroyed && socket.writable) {
        socket.write(headBytes);
        if (restBytes.length > 0) {
          socket.write(restBytes);
        }
      }

      if (contentLength !== null && restBytes.length >= contentLength) {
        upstream.destroy();
        if (!socket.destroyed) {
          socket.end(() => cleanup());
        } else {
          cleanup();
        }
        return;
      }

      upstream.setTimeout(5000, () => {
        if (!socket.destroyed) socket.end(() => cleanup());
        else cleanup();
      });

      let bodyBytes = restBytes.length;
      upstream.on('data', (more) => {
        if (!socket.destroyed && socket.writable) socket.write(more);
        bodyBytes += more.length;
        if (contentLength !== null && bodyBytes >= contentLength) {
          upstream.destroy();
          if (!socket.destroyed) socket.end(() => cleanup());
          else cleanup();
        }
      });
      upstream.on('end', () => {
        if (!socket.destroyed) socket.end(() => cleanup());
        else cleanup();
      });
    };

    upstream.on('data', onHandshakeData);
    upstream.write(lines.join('\r\n'));
  };

  if (isSecure) {
    upstream.once('secureConnect', onConnect);
  } else {
    upstream.once('connect', onConnect);
  }
}

const MAX_SSR_PROXY_BYTES = 10 * 1024 * 1024;

/**
 * Fetch an SSR HTML document from the local backend server during `nulweld dev --api ... --ssr`
 * and inject the live dev import map + HMR client script when the response is `text/html`.
 */
function proxySsrHtmlRequest(req, res, targetBaseUrl, getImports) {
  const upstreamUrl = buildSafeProxyUrl(req.url || '/', targetBaseUrl);
  if (!upstreamUrl) {
    if (!res.headersSent) {
      res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    }
    if (!res.writableEnded) {
      res.end('403 Forbidden: Unsafe proxy path');
    }
    return;
  }

  const declaredLen = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_PROXY_REQUEST_BYTES) {
    if (!res.headersSent) {
      res.writeHead(413, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    }
    if (!res.writableEnded) {
      res.end('413 Payload Too Large');
    }
    req.resume();
    return;
  }

  const client = upstreamUrl.protocol === 'https:' ? https : http;
  const origHost = typeof req.headers.host === 'string' ? req.headers.host : '';
  const fwdHeaders = stripHopByHopHeaders(req.headers, [
    'x-forwarded-host',
    'x-forwarded-proto',
    'x-forwarded-for',
    'accept-encoding',
  ]);
  fwdHeaders.host = upstreamUrl.host;
  if (origHost) {
    fwdHeaders['x-forwarded-host'] = origHost;
  }
  fwdHeaders['x-forwarded-proto'] = 'http';
  fwdHeaders['x-forwarded-for'] = req.socket?.remoteAddress || '127.0.0.1';

  let totalBytes = 0;
  let aborted = false;
  let activeProxyRes = null;

  const sendGatewayError = (message, status = 502) => {
    if (aborted) return;
    aborted = true;
    try { activeProxyRes?.destroy(); } catch {}
    try { proxyReq.destroy(); } catch {}
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    }
    if (!res.writableEnded && !res.destroyed) {
      res.end(message);
    }
  };

  const proxyReq = client.request(
    {
      protocol: upstreamUrl.protocol,
      hostname: upstreamUrl.hostname,
      port: upstreamUrl.port || (upstreamUrl.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
      headers: fwdHeaders,
    },
    (proxyRes) => {
      activeProxyRes = proxyRes;
      const contentType = String(proxyRes.headers['content-type'] || '');
      const status = proxyRes.statusCode || 200;
      const chunks = [];

      proxyRes.on('error', (err) => {
        sendGatewayError(`502 Bad Gateway (dev SSR proxy response failed: ${err.message})`);
      });
      proxyRes.on('aborted', () => {
        sendGatewayError('502 Bad Gateway (dev SSR proxy response aborted)');
      });

      proxyRes.on('data', (c) => {
        if (aborted) return;
        totalBytes += c.length;
        if (totalBytes > MAX_SSR_PROXY_BYTES) {
          sendGatewayError('502 Bad Gateway (dev SSR HTML response exceeded size limit)');
          return;
        }
        chunks.push(c);
      });

      proxyRes.on('end', () => {
        if (aborted || res.writableEnded || res.destroyed) return;
        const rawBuf = Buffer.concat(chunks);
        const outHeaders = stripHopByHopHeaders(proxyRes.headers, ['content-length', 'cache-control']);
        const existingLower = new Set(Object.keys(outHeaders).map((k) => k.toLowerCase()));
        for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
          if (!existingLower.has(k.toLowerCase())) {
            outHeaders[k] = v;
            existingLower.add(k.toLowerCase());
          }
        }
        outHeaders['cache-control'] = 'no-store';

        if (
          (contentType.toLowerCase().includes('text/html') && status < 300) ||
          (status === 404 && contentType.toLowerCase().includes('text/html'))
        ) {
          const { resolveImports, npmImports } = getImports();
          const transformed = transformDevHtml(rawBuf.toString('utf8'), resolveImports, npmImports);
          const buf = Buffer.from(transformed, 'utf8');
          outHeaders['content-length'] = String(buf.length);
          res.writeHead(status, outHeaders);
          res.end(req.method === 'HEAD' ? undefined : buf);
          return;
        }

        outHeaders['content-length'] = String(rawBuf.length);
        res.writeHead(status, outHeaders);
        res.end(req.method === 'HEAD' ? undefined : rawBuf);
      });
    },
  );

  proxyReq.setTimeout(PROXY_UPSTREAM_TIMEOUT_MS, () => {
    sendGatewayError('504 Gateway Timeout (dev SSR proxy timed out)', 504);
  });

  proxyReq.on('error', (err) => {
    sendGatewayError(`502 Bad Gateway (dev SSR proxy to ${targetBaseUrl.origin} failed: ${err.message})`);
  });

  const tearDownSsr = () => {
    aborted = true;
    try { activeProxyRes?.destroy(); } catch {}
    try { proxyReq.destroy(); } catch {}
  };

  req.on('error', tearDownSsr);
  req.on('aborted', tearDownSsr);
  res.on('error', tearDownSsr);
  res.on('close', () => {
    if (!res.writableEnded || (activeProxyRes && !activeProxyRes.complete)) {
      tearDownSsr();
    }
  });

  let reqBytes = 0;
  req.on('data', (chunk) => {
    if (aborted) return;
    reqBytes += chunk.length;
    if (reqBytes > MAX_PROXY_REQUEST_BYTES) {
      req.unpipe(proxyReq);
      sendGatewayError('413 Payload Too Large', 413);
      req.resume();
    }
  });

  req.pipe(proxyReq);
}

/**
 * Workspace-graph-aware file watcher coordinating compile-on-save validation,
 * console code-frame build errors, browser error overlays, CSS/SCSS hot-swap,
 * ordered backend restarts (wait-for-ready), and targeted multi-app refreshes.
 */
export function createWorkspaceWatcher({
  workspaceRoot,
  frontends = [],
  backends = [],
  debounceMs = 25,
  maxWaitMs = null,
  logger = null,
  prefixer = null,
  silent = false,
  verbose = false,
  onGraphRefresh = null,
  onEvent = null,
} = {}) {
  const rootDir = path.resolve(workspaceRoot || process.cwd());
  const log = logger || createCliLogger({ silent, verbose });
  const pref = prefixer || createProjectPrefixer();
  const allowedExtensions = new Set([...WATCHED_EXTENSIONS, ...SERVER_WATCH_EXTENSIONS]);
  const effectiveDebounceMs = Number.isFinite(debounceMs) && debounceMs >= 0 ? debounceMs : 25;
  const effectiveMaxWaitMs =
    Number.isFinite(maxWaitMs) && maxWaitMs > 0 ? maxWaitMs : Math.max(effectiveDebounceMs * 4, 150);

  let workspace = null;
  let workspaceLoadFailed = false;
  let graph = null;
  let closed = false;
  let debounceTimer = null;
  let firstPendingAt = 0;
  let drainPromise = null;
  let reloadCount = 0;
  let lastChanged = null;
  const watchers = [];
  const pendingFiles = new Set();
  const queuedOsFiles = new Set();
  const queuedExplicitBatches = [];
  // Map<normAbsPath, { mtimeNs: bigint, size: bigint, contentHash: string | null }>
  const lastFileSnapshots = new Map();
  // Map<normalizedPartialAbsPath, Set<entryAbsPath>>
  const scssPartialMap = new Map();
  // Reverse index Map<normalizedEntryKey, { entryAbs: string, depKeys: Set<string> }>
  const scssEntryToDeps = new Map();
  let decoratorCompilerLoaded = false;

  async function ensureDecoratorCompilerPreloaded(absFile, candidateFrontends = frontends) {
    const realFile = safeRealpathOrResolved(absFile);
    const matchingFe =
      candidateFrontends.find(
        (fe) =>
          isPathInsideOrReal(fe?.appDir, absFile, realFile) ||
          isPathInsideOrReal(fe?.libsDir, absFile, realFile) ||
          isPathInsideOrReal(fe?.packagesDir, absFile, realFile),
      ) ||
      candidateFrontends[0] ||
      frontends[0] ||
      null;
    const pkgDir = matchingFe?.packagesDir || workspace?.packagesDir || null;
    const appDir = matchingFe?.appDir || null;
    const optionalCompilerPath = resolveOptionalDecoratorCompilerPath(pkgDir, rootDir, appDir);
    if (decoratorCompilerLoaded && !optionalCompilerPath) return;
    const mod = await preloadDecoratorCompiler({
      compilerPath: optionalCompilerPath,
      required: false,
    });
    if (mod) {
      decoratorCompilerLoaded = true;
    }
  }

  function refreshGraph() {
    try {
      const ws = loadWorkspace(rootDir, { rootDir });
      workspace = ws;
      workspaceLoadFailed = false;
      graph = ws?.isWorkspace ? buildProjectGraph(ws) : null;
      for (const fe of frontends) {
        fe.refreshWorkspace?.(workspace);
      }
      if (typeof onGraphRefresh === 'function') {
        onGraphRefresh({ workspace, graph });
      }
    } catch {
      workspaceLoadFailed = true;
      // Keep previous graph if JSON is temporarily mid-write
    }
    return { workspace, graph };
  }

  function toLogicalWorkspacePath(absPath) {
    if (!absPath) return absPath;
    const resolved = path.resolve(absPath);
    if (isPathInside(rootDir, resolved)) return resolved;
    const realRoot = safeRealpathOrResolved(rootDir);
    const realTarget = safeRealpathOrResolved(resolved);
    if (isPathInside(realRoot, realTarget)) {
      return path.resolve(rootDir, path.relative(realRoot, realTarget));
    }
    for (const fe of frontends) {
      for (const base of [fe?.appDir, fe?.libsDir, fe?.packagesDir]) {
        if (!base) continue;
        if (isPathInside(base, resolved)) return resolved;
        const realBase = safeRealpathOrResolved(base);
        if (isPathInside(realBase, realTarget)) {
          return path.resolve(base, path.relative(realBase, realTarget));
        }
      }
    }
    return resolved;
  }

  function recordScssDependencies(entryAbs, deps) {
    if (!entryAbs) return;
    const logicalEntry = toLogicalWorkspacePath(entryAbs);
    const entryKey = normalizePathKey(safeRealpathOrResolved(logicalEntry));

    // Prune stale edges previously recorded for this SCSS entry
    const prev = scssEntryToDeps.get(entryKey);
    if (prev) {
      for (const oldKey of prev.depKeys) {
        const set = scssPartialMap.get(oldKey);
        if (set) {
          set.delete(prev.entryAbs);
          if (set.size === 0) scssPartialMap.delete(oldKey);
        }
      }
      scssEntryToDeps.delete(entryKey);
    }

    if (!Array.isArray(deps) || deps.length === 0) return;
    const nextDepKeys = new Set();
    const depPaths = [];
    const seenRealDeps = new Set();
    for (const dep of deps) {
      if (!dep) continue;
      const realDep = safeRealpathOrResolved(dep);
      const realDepKey = normalizePathKey(realDep);
      if (!seenRealDeps.has(realDepKey)) {
        seenRealDeps.add(realDepKey);
        depPaths.push(realDep);
      }
      const keysForDep = new Set([
        normalizePathKey(dep),
        realDepKey,
        normalizePathKey(toLogicalWorkspacePath(dep)),
      ]);
      for (const key of keysForDep) {
        nextDepKeys.add(key);
        if (!scssPartialMap.has(key)) {
          scssPartialMap.set(key, new Set());
        }
        scssPartialMap.get(key).add(logicalEntry);
      }
    }
    if (nextDepKeys.size > 0) {
      scssEntryToDeps.set(entryKey, { entryAbs: logicalEntry, depKeys: nextDepKeys, depPaths });
    }
  }

  function resolveScssOptionsForFile(filePath, candidateFrontends = frontends) {
    const mountRoot = resolveCompileRootForFile(filePath, candidateFrontends);
    const realFile = safeRealpathOrResolved(filePath);
    const matchingFe =
      candidateFrontends.find(
        (fe) =>
          isPathInsideOrReal(fe?.appDir, filePath, realFile) ||
          isPathInsideOrReal(fe?.libsDir, filePath, realFile) ||
          isPathInsideOrReal(fe?.packagesDir, filePath, realFile),
      ) || candidateFrontends[0] || null;
    const imports =
      typeof matchingFe?.getEffectiveResolveImports === 'function'
        ? matchingFe.getEffectiveResolveImports()
        : workspace?.baseImports || null;
    return buildScssCompileOptions({
      filePath,
      mountRoot,
      workspaceRoot: rootDir,
      workspace,
      workspaceLoadFailed,
      appDir: matchingFe?.appDir || null,
      libsDir: matchingFe?.libsDir || workspace?.libsDir || null,
      packagesDir: matchingFe?.packagesDir || workspace?.packagesDir || null,
      appVendorDir: matchingFe?.appDir ? path.join(matchingFe.appDir, 'vendor') : null,
      rootVendorDir: path.join(rootDir, 'vendor'),
      imports,
    });
  }

  function primeScssDependencyMap() {
    for (const fe of frontends) {
      if (!fe?.appDir || !fs.existsSync(fe.appDir)) continue;
      const files = walkFiles(fe.appDir, new Set(['.git', 'node_modules', 'dist', '.nulweld']));
      for (const file of files) {
        if (path.extname(file).toLowerCase() !== '.scss' || isScssPartialPath(file)) continue;
        try {
          const stBefore = statBigIntSafe(file);
          if (!stBefore || !stBefore.isFile()) continue;
          const src = fs.readFileSync(file, 'utf8');
          const scssOpts = resolveScssOptionsForFile(file, [fe]);
          let { css, dependencies } = compileScss(src, file, scssOpts);
          let stAfter = statBigIntSafe(file);
          let depsAfter = snapshotScssDeps(dependencies);
          recordScssDependencies(file, dependencies);
          if (!statsMatch(stBefore, stAfter) || !allScssDepsExist(depsAfter)) {
            continue;
          }
          let finalStat = stBefore;
          let finalDepSnapshots = depsAfter;
          if (dependencies.length > 0) {
            // Verify cold-discovered SCSS partials did not mutate during initial compile
            const stBefore2 = stAfter;
            const depsBefore2 = depsAfter;
            const src2 = fs.readFileSync(file, 'utf8');
            const res2 = compileScss(src2, file, scssOpts);
            const stAfter2 = statBigIntSafe(file);
            const depsAfter2 = snapshotScssDeps(res2.dependencies);
            recordScssDependencies(file, res2.dependencies);
            if (!statsMatch(stBefore2, stAfter2) || !scssDepSnapshotsMatch(depsBefore2, depsAfter2)) {
              continue;
            }
            css = res2.css;
            dependencies = res2.dependencies;
            finalStat = stBefore2;
            finalDepSnapshots = depsBefore2;
          }
          fe.primeCompiledCache?.(file, {
            kind: 'scss',
            mtimeNs: finalStat.mtimeNs,
            size: finalStat.size,
            code: css,
            dependencies,
            depSnapshots: finalDepSnapshots,
          });
        } catch {
          // Syntax errors are surfaced on save or request
        }
      }
    }
  }

  refreshGraph();
  primeScssDependencyMap();

  function getTransitiveDependents(projectName) {
    const affected = new Set([projectName]);
    if (!graph?.dependents) return affected;
    const queue = [projectName];
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const dep of graph.dependents[cur] || []) {
        if (!affected.has(dep)) {
          affected.add(dep);
          queue.push(dep);
        }
      }
    }
    return affected;
  }

  function computeAffected(absFiles) {
    const ownerProjects = new Set();
    const affectedProjects = new Set();
    const backendAffectedProjects = new Set();
    const affectedBackendSet = new Set();
    const affectedFrontendSet = new Set();
    let isGlobalConfig = false;

    for (const absFile of absFiles) {
      const base = path.basename(absFile).toLowerCase();
      if (CONFIG_MANIFEST_NAMES.has(base)) {
        isGlobalConfig = true;
      }

      const fileRelevantToBackend = hasBackendRelevantExt(absFile);
      const owner = workspace?.isWorkspace ? findOwningProject(workspace, absFile) : null;
      if (owner) {
        ownerProjects.add(owner.name);
        const transitive = getTransitiveDependents(owner.name);
        const isBrowserApp = owner.projectType === 'application' && owner.runtime === 'browser';
        for (const name of transitive) {
          affectedProjects.add(name);
          // Do not restart Node backends on browser-app edits via static SSR graph edges
          // (or on pure stylesheet/asset edits); SSR restarts are explicitly gated by `fe.ssr` below.
          if (fileRelevantToBackend && !isBrowserApp) {
            backendAffectedProjects.add(name);
          }
        }
      }

      // Direct path containment fallback (supports raw dir apps & non-workspace setups)
      for (const be of backends) {
        if (be.entryDir && isPathInside(be.entryDir, absFile)) {
          if (fileRelevantToBackend) {
            affectedBackendSet.add(be);
          }
          if (be.projectName) {
            ownerProjects.add(be.projectName);
            affectedProjects.add(be.projectName);
            if (fileRelevantToBackend) {
              backendAffectedProjects.add(be.projectName);
            }
          }
        } else if (!workspace?.isWorkspace && fileRelevantToBackend && workspace?.libsDir && isPathInside(workspace.libsDir, absFile)) {
          affectedBackendSet.add(be);
        }
      }

      for (const fe of frontends) {
        if (fe.appDir && isPathInside(fe.appDir, absFile)) {
          affectedFrontendSet.add(fe);
          if (fe.projectName) {
            ownerProjects.add(fe.projectName);
            affectedProjects.add(fe.projectName);
          }
        } else if (!workspace?.isWorkspace) {
          if (
            (fe.packagesDir && isPathInside(fe.packagesDir, absFile)) ||
            (fe.libsDir && isPathInside(fe.libsDir, absFile))
          ) {
            affectedFrontendSet.add(fe);
          }
        }
      }

      // Cross-workspace SCSS partial dependency propagation (covers shared workspace partials
      // imported via relative paths or aliases even when not reflected in static project graph)
      if (path.extname(absFile).toLowerCase() === '.scss') {
        const lookupKeys = new Set([
          normalizePathKey(absFile),
          normalizePathKey(safeRealpathOrResolved(absFile)),
          normalizePathKey(toLogicalWorkspacePath(absFile)),
        ]);
        const dependentEntries = new Set();
        for (const key of lookupKeys) {
          const mapped = scssPartialMap.get(key);
          if (mapped) {
            for (const entryAbs of mapped) dependentEntries.add(entryAbs);
          }
          for (const fe of frontends) {
            const feMap = typeof fe.getScssDepMap === 'function' ? fe.getScssDepMap() : null;
            const feMapped = feMap?.get(key);
            if (feMapped) {
              for (const entryAbs of feMapped) dependentEntries.add(entryAbs);
            }
          }
        }
        for (const entryAbs of dependentEntries) {
          const realEntryAbs = safeRealpathOrResolved(entryAbs);
          for (const fe of frontends) {
            if (fe.appDir && isPathInsideOrReal(fe.appDir, entryAbs, realEntryAbs)) {
              affectedFrontendSet.add(fe);
            }
          }
        }
      }
    }

    if (isGlobalConfig && absFiles.some((f) => path.basename(f).toLowerCase() === 'nulweld.json')) {
      for (const be of backends) affectedBackendSet.add(be);
      for (const fe of frontends) affectedFrontendSet.add(fe);
    }

    // Map affected projects -> registered backends & frontends
    for (const be of backends) {
      if (be.projectName && backendAffectedProjects.has(be.projectName)) {
        affectedBackendSet.add(be);
      }
    }
    for (const fe of frontends) {
      if (fe.projectName && affectedProjects.has(fe.projectName)) {
        affectedFrontendSet.add(fe);
      }
    }

    // SSR link: if a frontend file with SSR_RESTART_EXTENSIONS changed and frontend runs in SSR mode, restart its backend
    const hasSsrRestartExt = absFiles.some((f) => SSR_RESTART_EXTENSIONS.has(path.extname(f).toLowerCase()));
    if (hasSsrRestartExt) {
      for (const fe of affectedFrontendSet) {
        if (fe.ssr && fe.backendRef) {
          affectedBackendSet.add(fe.backendRef);
        }
      }
    }

    // Backend -> Frontend link: any frontend linked to an affected backend also reloads after backend restarts
    for (const fe of frontends) {
      if (fe.backendRef && affectedBackendSet.has(fe.backendRef)) {
        affectedFrontendSet.add(fe);
      }
    }

    return {
      isGlobalConfig,
      ownerProjects: [...ownerProjects],
      affectedProjects: [...affectedProjects],
      affectedBackends: [...affectedBackendSet],
      affectedFrontends: [...affectedFrontendSet],
    };
  }

  function findScssEntriesForFile(absFile, affectedFrontends) {
    const ext = path.extname(absFile).toLowerCase();
    if (ext !== '.scss') return [];
    const entries = new Map(); // normRealKey -> logicalEntryPath
    const addEntry = (e) => {
      if (!e || !fs.existsSync(e)) return;
      const logical = toLogicalWorkspacePath(e);
      const dedupKey = normalizePathKey(safeRealpathOrResolved(logical));
      if (!entries.has(dedupKey)) {
        entries.set(dedupKey, logical);
      }
    };
    const lookupKeys = new Set([
      normalizePathKey(absFile),
      normalizePathKey(safeRealpathOrResolved(absFile)),
      normalizePathKey(toLogicalWorkspacePath(absFile)),
    ]);
    for (const key of lookupKeys) {
      const mapped = scssPartialMap.get(key);
      if (mapped) {
        for (const e of mapped) addEntry(e);
      }
    }
    // Check live per-frontend maps too (for both `_partial.scss` and non-underscore `.scss` modules)
    for (const fe of affectedFrontends) {
      const feMap = typeof fe.getScssDepMap === 'function' ? fe.getScssDepMap() : null;
      if (!feMap) continue;
      for (const key of lookupKeys) {
        const feMapped = feMap.get(key);
        if (feMapped) {
          for (const e of feMapped) addEntry(e);
        }
      }
    }
    const isPartial = isScssPartialPath(absFile);
    const realAbsFile = safeRealpathOrResolved(absFile);
    const inAnyAffectedAppDir = affectedFrontends.some(
      (fe) => fe?.appDir && isPathInsideOrReal(fe.appDir, absFile, realAbsFile),
    );
    // Fallback: when dep-maps have no recorded entries (e.g. a libs/ partial started broken before
    // primeScssDependencyMap succeeded), scan top-level `.scss` entries in every affected frontend.
    if (entries.size === 0 && (isPartial || !inAnyAffectedAppDir)) {
      for (const fe of affectedFrontends) {
        if (!fe?.appDir || !fs.existsSync(fe.appDir)) continue;
        for (const f of walkFiles(fe.appDir, new Set(['.git', 'node_modules', 'dist', '.nulweld']))) {
          if (path.extname(f).toLowerCase() === '.scss' && !isScssPartialPath(f)) {
            addEntry(f);
          }
        }
      }
    }
    if (!isPartial) {
      addEntry(toLogicalWorkspacePath(absFile));
    }
    return [...entries.values()];
  }

  async function readFileForValidation(
    filePath,
    maxRetries = 4,
    { retryTransientEmpty = false, encoding = 'utf8' } = {},
  ) {
    const emptyContent = encoding === null ? Buffer.alloc(0) : '';
    let retriedEnoent = false;
    let retriedEmpty = false;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const stBefore = statBigIntSafe(filePath);
        if (!stBefore) {
          if (!retriedEnoent && attempt < maxRetries) {
            retriedEnoent = true;
            await new Promise((r) => setTimeout(r, 15));
            continue;
          }
          return { ok: false, missing: true, content: emptyContent, stat: null };
        }
        if (!stBefore.isFile()) {
          return { ok: false, missing: true, content: emptyContent, stat: null };
        }
        if (retryTransientEmpty && stBefore.size === 0n && !retriedEmpty && attempt < maxRetries) {
          retriedEmpty = true;
          await new Promise((r) => setTimeout(r, 15));
          continue;
        }
        const content =
          encoding !== null && encoding !== undefined
            ? fs.readFileSync(filePath, encoding)
            : fs.readFileSync(filePath);
        const stAfter = statBigIntSafe(filePath);
        if (!stAfter || !stAfter.isFile() || !statsMatch(stBefore, stAfter)) {
          if (attempt < maxRetries) {
            await new Promise((r) => setTimeout(r, 15));
            continue;
          }
          if (!stAfter || !stAfter.isFile()) {
            return { ok: false, missing: true, content: emptyContent, stat: null };
          }
          return { ok: true, missing: false, content, stat: null };
        }
        return { ok: true, missing: false, content, stat: stBefore };
      } catch (err) {
        const code = err?.code;
        if (code === 'ENOENT') {
          if (!retriedEnoent && attempt < maxRetries) {
            retriedEnoent = true;
            await new Promise((r) => setTimeout(r, 15));
            continue;
          }
          return { ok: false, missing: true, content: emptyContent, stat: null };
        }
        if ((code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') && attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }
    return { ok: false, missing: true, content: emptyContent, stat: null };
  }

  function resolveCompileRootForFile(filePath, affectedFrontends) {
    const realFile = safeRealpathOrResolved(filePath);
    for (const fe of affectedFrontends) {
      if (isPathInsideOrReal(fe.appDir, filePath, realFile)) return fe.appDir;
      if (isPathInsideOrReal(fe.libsDir, filePath, realFile)) return fe.libsDir;
      if (isPathInsideOrReal(fe.packagesDir, filePath, realFile)) return fe.packagesDir;
    }
    if (isPathInsideOrReal(workspace?.libsDir, filePath, realFile)) return workspace.libsDir;
    if (isPathInsideOrReal(workspace?.packagesDir, filePath, realFile)) return workspace.packagesDir;
    return path.dirname(filePath);
  }

  async function validateChangedFiles(
    absFiles,
    affectedFrontends,
    { prefetchedByFile = null, transformedJsxByFile = null } = {},
  ) {
    // Map<frontend, Set<webCssPath>>
    const cssTargetsByFrontend = new Map();
    const validatedRelFiles = new Set();
    for (const fe of affectedFrontends) {
      cssTargetsByFrontend.set(fe, new Set());
    }

    for (const absFile of absFiles) {
      if (closed) break;
      const normKey = normalizePathKey(absFile);
      const prefetched = prefetchedByFile?.get(normKey) || null;
      const stat = prefetched?.stat || statBigIntSafe(absFile);
      if (!stat || !stat.isFile()) continue;

      const ext = path.extname(absFile).toLowerCase();
      const relDisplay = toPosix(path.relative(rootDir, absFile));
      const owner = workspace?.isWorkspace ? findOwningProject(workspace, absFile) : null;
      const ownerName = owner?.name || affectedFrontends.find((fe) => isPathInside(fe.appDir, absFile))?.projectName || null;

      // 1. SCSS compilation check, partial tracking & dev compile-cache pre-warming
      if (ext === '.scss') {
        const entries = findScssEntriesForFile(absFile, affectedFrontends);
        for (const entryPath of entries) {
          if (closed) break;
          const scssOpts = resolveScssOptionsForFile(entryPath, affectedFrontends);
          try {
            const entryKey = normalizePathKey(entryPath);
            const entryRealKey = normalizePathKey(safeRealpathOrResolved(entryPath));
            const knownDepsBefore = new Map();
            const prevRecorded = scssEntryToDeps.get(entryRealKey);
            if (prevRecorded && Array.isArray(prevRecorded.depPaths)) {
              for (const depPath of prevRecorded.depPaths) {
                const dReal = safeRealpathOrResolved(depPath);
                const dKey = normalizePathKey(dReal);
                const dStat = statBigIntSafe(dReal);
                if (dStat && dStat.isFile()) {
                  knownDepsBefore.set(dKey, { path: dReal, mtimeNs: dStat.mtimeNs, size: dStat.size });
                }
              }
            }
            const absRealKey = normalizePathKey(safeRealpathOrResolved(absFile));
            if (absRealKey !== entryRealKey && stat && stat.isFile()) {
              const pReal = safeRealpathOrResolved(absFile);
              knownDepsBefore.set(absRealKey, {
                path: pReal,
                mtimeNs: stat.mtimeNs,
                size: stat.size,
              });
            }

            const preEntry = prefetchedByFile?.get(entryKey);
            const readRes =
              preEntry && typeof preEntry.content === 'string' && preEntry.stat
                ? { ok: true, missing: false, content: preEntry.content, stat: preEntry.stat }
                : await readFileForValidation(entryPath, 4, { retryTransientEmpty: true });
            if (readRes.missing) continue;
            let { css, dependencies } = compileScss(readRes.content, entryPath, scssOpts);
            let stAfter = statBigIntSafe(entryPath);
            let depsAfter = snapshotScssDeps(dependencies);
            recordScssDependencies(entryPath, dependencies);
            validatedRelFiles.add(relDisplay);
            validatedRelFiles.add(toPosix(path.relative(rootDir, entryPath)));
            if (Array.isArray(dependencies)) {
              for (const dep of dependencies) {
                if (dep) {
                  validatedRelFiles.add(toPosix(path.relative(rootDir, toLogicalWorkspacePath(dep))));
                }
              }
            }

            let canPrime = Boolean(readRes.stat && statsMatch(readRes.stat, stAfter) && allScssDepsExist(depsAfter));
            let hasUnknownDep = false;
            if (canPrime) {
              for (const depSnap of depsAfter) {
                const depKey = normalizePathKey(safeRealpathOrResolved(depSnap.path));
                const beforeDep = knownDepsBefore.get(depKey);
                if (!beforeDep) {
                  hasUnknownDep = true;
                } else if (beforeDep.mtimeNs !== depSnap.mtimeNs || beforeDep.size !== depSnap.size) {
                  canPrime = false;
                  break;
                }
              }
            }
            let finalStat = readRes.stat;
            let finalDepSnapshots = depsAfter;
            if (canPrime && hasUnknownDep) {
              // Newly added SCSS partial: verify stability with a pre-snapshotted compile before priming
              const stBefore2 = stAfter;
              const depsBefore2 = depsAfter;
              const readRes2 = await readFileForValidation(entryPath, 2, { retryTransientEmpty: true });
              if (!readRes2.missing && readRes2.stat && statsMatch(stBefore2, readRes2.stat)) {
                const res2 = compileScss(readRes2.content, entryPath, scssOpts);
                const stAfter2 = statBigIntSafe(entryPath);
                const depsAfter2 = snapshotScssDeps(res2.dependencies);
                recordScssDependencies(entryPath, res2.dependencies);
                if (statsMatch(stBefore2, stAfter2) && scssDepSnapshotsMatch(depsBefore2, depsAfter2)) {
                  css = res2.css;
                  dependencies = res2.dependencies;
                  finalStat = stBefore2;
                  finalDepSnapshots = depsBefore2;
                } else {
                  canPrime = false;
                }
              } else {
                canPrime = false;
              }
            }

            for (const fe of affectedFrontends) {
              if (canPrime && finalStat) {
                fe.primeCompiledCache?.(entryPath, {
                  kind: 'scss',
                  mtimeNs: finalStat.mtimeNs,
                  size: finalStat.size,
                  code: css,
                  dependencies,
                  depSnapshots: finalDepSnapshots,
                });
              } else {
                fe.recordScssDeps?.(entryPath, dependencies);
                fe.invalidateFile?.(entryPath);
              }
              const wp = typeof fe.webPathForDiskFile === 'function' ? fe.webPathForDiskFile(entryPath) : null;
              if (wp) cssTargetsByFrontend.get(fe)?.add(wp);
            }
          } catch (err) {
            for (const fe of affectedFrontends) {
              fe.invalidateFile?.(entryPath);
            }
            const fallbackFile =
              normalizePathKey(safeRealpathOrResolved(absFile)) !== normalizePathKey(safeRealpathOrResolved(entryPath))
                ? absFile
                : entryPath;
            const fallbackDisplay = toPosix(path.relative(rootDir, fallbackFile));
            const frame = log.codeFrame(err, {
              filePath: fallbackFile,
              displayPath: fallbackDisplay,
              rootDir,
              project: ownerName,
            });
            for (const fe of affectedFrontends) {
              fe.broadcastError?.(frame.structured);
            }
            return { ok: false, error: frame.structured, cssTargetsByFrontend, validatedRelFiles: [] };
          }
        }
        continue;
      }

      if (ext === '.css') {
        validatedRelFiles.add(relDisplay);
        for (const fe of affectedFrontends) {
          const wp = typeof fe.webPathForDiskFile === 'function' ? fe.webPathForDiskFile(absFile) : null;
          if (wp) cssTargetsByFrontend.get(fe)?.add(wp);
        }
        continue;
      }

      // 2. Browser/isomorphic TSX/JSX/TS/MTS compile-on-save check + compile-cache pre-warming
      const isNodeOnly = owner?.runtime === 'node';
      if (!isNodeOnly && (ext === '.tsx' || ext === '.jsx' || ext === '.ts' || ext === '.mts')) {
        // Skip test/spec and .d.ts files
        if (absFile.endsWith('.d.ts') || absFile.endsWith('.d.mts') || /\.(?:test|spec)\.(?:ts|tsx|mts|js|mjs)$/i.test(absFile)) {
          continue;
        }
        try {
          const readRes =
            prefetched && typeof prefetched.content === 'string' && prefetched.stat
              ? { ok: true, missing: false, content: prefetched.content, stat: prefetched.stat }
              : await readFileForValidation(absFile, 4, { retryTransientEmpty: true });
          if (readRes.missing) continue;
          await ensureDecoratorCompilerPreloaded(absFile, affectedFrontends);
          const isJsx = ext === '.tsx' || ext === '.jsx';
          const jsxEntry = isJsx ? transformedJsxByFile?.get(normKey) || null : null;
          const pretransformedJsx =
            jsxEntry && jsxEntry.source === readRes.content ? jsxEntry.detailed : null;
          const compiled = isJsx
            ? compileTsx(readRes.content, absFile, pretransformedJsx ? { pretransformedJsx } : undefined)
            : compileTs(readRes.content, absFile);
          validatedRelFiles.add(relDisplay);
          if (readRes.stat) {
            const cacheKind = isJsx ? 'tsx' : 'ts';
            for (const fe of affectedFrontends) {
              fe.primeCompiledCache?.(absFile, {
                kind: cacheKind,
                mtimeNs: readRes.stat.mtimeNs,
                size: readRes.stat.size,
                code: compiled,
              });
            }
          }
        } catch (err) {
          for (const fe of affectedFrontends) {
            fe.invalidateFile?.(absFile);
          }
          const frame = log.codeFrame(err, {
            filePath: absFile,
            displayPath: relDisplay,
            rootDir,
            project: ownerName,
          });
          for (const fe of affectedFrontends) {
            fe.broadcastError?.(frame.structured);
          }
          return { ok: false, error: frame.structured, cssTargetsByFrontend, validatedRelFiles: [] };
        }
      }
    }

    return { ok: true, error: null, cssTargetsByFrontend, validatedRelFiles: [...validatedRelFiles] };
  }

  async function prefetchAndFilterOsBatch(absFiles, { fromFsWatch = false } = {}) {
    const prefetchedByFile = new Map();
    const sourceByFile = new Map();
    const effectiveFiles = [];

    for (const rawFile of absFiles) {
      if (closed) break;
      const absFile = path.resolve(rawFile);
      const key = normalizePathKey(absFile);
      const ext = path.extname(absFile).toLowerCase();
      const isTextScannable =
        CODE_OR_ASSET_REGRAPH_EXTS.has(ext) ||
        FULL_REGRAPH_MANIFEST_NAMES.has(path.basename(absFile).toLowerCase());

      if (!fromFsWatch) {
        effectiveFiles.push(absFile);
        continue;
      }

      const prevSnap = lastFileSnapshots.get(key) || null;
      let st = statBigIntSafe(absFile);
      // Handle transient ENOENT during atomic editor save-and-rename
      if (!st) {
        await new Promise((r) => setTimeout(r, 15));
        st = statBigIntSafe(absFile);
      }
      if (!st || !st.isFile()) {
        lastFileSnapshots.delete(key);
        effectiveFiles.push(absFile);
        continue;
      }

      // Skip phantom duplicate OS events ONLY when mtimeNs, size, AND content hash all match the last processed write
      if (st.size <= BigInt(MAX_DEV_STATIC_CACHE_BYTES)) {
        const readRes = await readFileForValidation(absFile, 4, {
          retryTransientEmpty: true,
          encoding: isTextScannable ? 'utf8' : null,
        });
        if (readRes.missing) {
          lastFileSnapshots.delete(key);
          effectiveFiles.push(absFile);
          continue;
        }
        const curStat = readRes.stat;
        const contentHash = sha256Hex(readRes.content);
        if (
          curStat &&
          prevSnap &&
          prevSnap.mtimeNs === curStat.mtimeNs &&
          prevSnap.size === curStat.size &&
          prevSnap.contentHash === contentHash
        ) {
          continue;
        }
        if (curStat) {
          lastFileSnapshots.set(key, {
            mtimeNs: curStat.mtimeNs,
            size: curStat.size,
            contentHash,
          });
        } else {
          lastFileSnapshots.delete(key);
        }
        if (isTextScannable && typeof readRes.content === 'string') {
          if (curStat) {
            prefetchedByFile.set(key, { content: readRes.content, stat: curStat });
          }
          sourceByFile.set(key, readRes.content);
        }
        effectiveFiles.push(absFile);
      } else {
        if (prevSnap && prevSnap.mtimeNs === st.mtimeNs && prevSnap.size === st.size) {
          continue;
        }
        lastFileSnapshots.set(key, {
          mtimeNs: st.mtimeNs,
          size: st.size,
          contentHash: null,
        });
        effectiveFiles.push(absFile);
      }
    }

    return { effectiveFiles, prefetchedByFile, sourceByFile };
  }

  async function processFileBatch(rawAbsFiles, { fromFsWatch = false } = {}) {
    if (closed || !Array.isArray(rawAbsFiles) || rawAbsFiles.length === 0) return;
    const startedAt = Date.now();

    const { effectiveFiles: absFiles, prefetchedByFile, sourceByFile } = await prefetchAndFilterOsBatch(rawAbsFiles, {
      fromFsWatch,
    });
    if (closed || absFiles.length === 0) return;

    // Invalidate frontend compile/static caches for changed files (and any SCSS entries depending on a changed `.scss` file)
    for (const absFile of absFiles) {
      const scssEntries = path.extname(absFile).toLowerCase() === '.scss'
        ? findScssEntriesForFile(absFile, frontends)
        : [];
      for (const fe of frontends) {
        fe.invalidateFile?.(absFile);
        for (const entryPath of scssEntries) {
          fe.invalidateFile?.(entryPath);
        }
      }
    }

    // Full manifest reload ONLY when nulweld.json / project.json / package.json changes;
    // refresh workspace lib barrel import maps when files inside `workspace.libsDir` change;
    // otherwise incrementally update ONLY the edited file(s) in the dependency graph (< 2ms vs ~1,500ms).
    const hasManifestChange = absFiles.some((f) =>
      FULL_REGRAPH_MANIFEST_NAMES.has(path.basename(f).toLowerCase()),
    );
    const hasLibsChange = Boolean(
      workspace?.libsDir &&
        absFiles.some((f) => isPathInsideOrReal(workspace.libsDir, f, safeRealpathOrResolved(f))),
    );
    const hasCodeOrAssetChange = absFiles.some((f) =>
      CODE_OR_ASSET_REGRAPH_EXTS.has(path.extname(f).toLowerCase()),
    );

    const transformedJsxByFile = new Map();
    if (workspace?.isWorkspace) {
      if (hasManifestChange || !graph) {
        refreshGraph();
      } else {
        if (hasLibsChange) {
          try {
            const freshWs = loadWorkspace(rootDir, { rootDir });
            workspace = freshWs;
            workspaceLoadFailed = false;
            for (const fe of frontends) {
              fe.refreshWorkspace?.(workspace);
            }
          } catch {
            for (const fe of frontends) {
              fe.refreshWorkspace?.();
            }
          }
        }
        if (hasCodeOrAssetChange) {
          try {
            const upd = updateProjectGraphForFiles(workspace, graph, absFiles, {
              sourceByFile,
              transformedJsxByFile,
            });
            graph = upd.graph;
            if (upd.edgesChanged && typeof onGraphRefresh === 'function') {
              onGraphRefresh({ workspace, graph });
            }
          } catch {
            refreshGraph();
          }
        }
      }
    }

    const impact = computeAffected(absFiles);
    const relFiles = absFiles.map((f) => toPosix(path.relative(rootDir, f)));
    lastChanged = { files: relFiles, at: new Date().toISOString(), owners: impact.ownerProjects };

    if (impact.affectedBackends.length === 0 && impact.affectedFrontends.length === 0) {
      log.debug(`ignoring unaffected change: ${relFiles.join(', ')}`, 'watch');
      if (typeof onEvent === 'function') {
        onEvent({ type: 'ignored', files: relFiles, impact });
      }
      return;
    }

    const c = log.c;
    const primaryFile = relFiles[0];
    const extraCount = relFiles.length > 1 ? c.dim(` (+${relFiles.length - 1} more)`) : '';
    const ownerTag = impact.ownerProjects[0] || 'workspace';

    if (log.verbose) {
      const chain = [
        ...impact.ownerProjects,
        ...impact.affectedBackends.map((b) => b.projectName),
        ...impact.affectedFrontends.map((f) => f.projectName),
      ].filter(Boolean);
      const uniqueChain = [...new Set(chain)];
      log.reload(
        `${c.white(primaryFile)}${extraCount} ${c.dim(`(${uniqueChain.join(' -> ')})`)}`,
        c.cyan(ownerTag),
      );
    } else {
      log.reload(`${c.white(primaryFile)}${extraCount}`, c.cyan(ownerTag));
    }

    // Compile-on-save validation (and dev-server compile-cache pre-warming) before restarting/reloading
    const validation = await validateChangedFiles(absFiles, impact.affectedFrontends, {
      prefetchedByFile,
      transformedJsxByFile,
    });
    if (closed) return;
    if (!validation.ok) {
      if (typeof onEvent === 'function') {
        onEvent({ type: 'compile-error', files: relFiles, error: validation.error, impact });
      }
      return;
    }

    // 1. Restart affected backends first and wait for TCP readiness
    const failedBackends = [];
    if (impact.affectedBackends.length > 0) {
      await Promise.all(
        impact.affectedBackends.map(async (be) => {
          const beName = be.projectName || 'api';
          if (!silent) {
            process.stdout.write(
              `${pref.formatLine(beName, `${c.cyan(GLYPHS.reload)} restarting${c.dim(` (${ownerTag} changed)`)}…`)}\n`,
            );
          }
          try {
            const res = await be.restart(primaryFile, { waitForReady: true });
            if (closed) return;
            if (!silent) {
              process.stdout.write(
                `${pref.formatLine(beName, `${c.green(GLYPHS.ok)} ready ${c.dim(`in ${formatDuration(res?.durationMs || 0)}`)}`)}\n`,
              );
            }
          } catch (err) {
            if (closed) return;
            const stderrText = (err?.stderr || be.getLastErrorOutput?.() || '').trim();
            const entryRel = toPosix(path.relative(rootDir, be.entry));
            const frameInput = stderrText
              ? {
                  kind: 'Backend Restart Error',
                  message: stderrText,
                  detail: stderrText,
                  file: entryRel,
                }
              : {
                  kind: 'Backend Restart Error',
                  message: err?.message || 'Backend failed to restart',
                  detail: String(err?.message || err),
                  file: entryRel,
                };
            const frame = log.codeFrame(frameInput, {
              filePath: be.entry,
              displayPath: entryRel,
              rootDir,
              project: beName,
            });
            failedBackends.push({ backend: be, error: frame.structured });
            for (const fe of impact.affectedFrontends) {
              if (fe.backendRef === be) {
                fe.broadcastError?.(frame.structured);
              }
            }
          }
        }),
      );
    }

    if (closed) return;

    if (failedBackends.length > 0) {
      if (typeof onEvent === 'function') {
        onEvent({ type: 'backend-error', files: relFiles, failedBackends, impact });
      }
      return;
    }

    // 2. Update affected frontends (CSS hot-swap when style-only & no backend restarted; otherwise full reload)
    const isStyleOnly =
      impact.affectedBackends.length === 0 &&
      absFiles.every((f) => STYLE_EXTS.has(path.extname(f).toLowerCase()));

    reloadCount++;
    const elapsed = formatDuration(Date.now() - startedAt);

    const clearedFileTargets =
      impact.affectedBackends.length > 0 || impact.isGlobalConfig
        ? null
        : [...new Set([...relFiles, ...(validation.validatedRelFiles || [])])];

    for (const fe of impact.affectedFrontends) {
      const feName = fe.projectName || 'web';
      fe.broadcastClearError?.(clearedFileTargets);
      const hasRemainingErrors = Boolean(fe.hasActiveErrors?.());
      const clients = fe.getClientCount?.() ?? 0;
      const clientLabel = clients === 1 ? '1 client' : `${clients} clients`;

      if (isStyleOnly) {
        const cssFiles = [...(validation.cssTargetsByFrontend.get(fe) || [])];
        fe.broadcastCss?.(cssFiles, {
          file: primaryFile,
          owners: impact.ownerProjects,
          clearError: !hasRemainingErrors,
        });
        if (!silent) {
          process.stdout.write(
            `${pref.formatLine(feName, `${c.green(GLYPHS.ok)} css hot-swap ${c.dim(`(${clientLabel}, ${elapsed})`)}`)}\n`,
          );
        }
      } else {
        fe.broadcastReload?.(primaryFile, { owners: impact.ownerProjects, clearAll: !hasRemainingErrors });
        if (!silent) {
          process.stdout.write(
            `${pref.formatLine(feName, `${c.green(GLYPHS.ok)} reloaded ${c.dim(`(${clientLabel}, ${elapsed})`)}`)}\n`,
          );
        }
      }
    }

    if (typeof onEvent === 'function') {
      onEvent({
        type: isStyleOnly ? 'css' : 'reload',
        files: relFiles,
        impact,
        durationMs: Date.now() - startedAt,
      });
    }
  }

  function drainQueue() {
    if (drainPromise) return drainPromise;
    drainPromise = (async () => {
      while (!closed && (queuedExplicitBatches.length > 0 || queuedOsFiles.size > 0)) {
        if (queuedExplicitBatches.length > 0) {
          const item = queuedExplicitBatches.shift();
          try {
            await processFileBatch(item.files, { fromFsWatch: false });
          } catch (err) {
            log.error(`watcher error: ${err?.message || err}`, 'watch');
          } finally {
            item.resolve();
          }
          continue;
        }
        if (queuedOsFiles.size > 0) {
          const batch = [...queuedOsFiles];
          queuedOsFiles.clear();
          try {
            await processFileBatch(batch, { fromFsWatch: true });
          } catch (err) {
            log.error(`watcher error: ${err?.message || err}`, 'watch');
          }
        }
      }
    })().finally(() => {
      drainPromise = null;
      if (!closed && (queuedExplicitBatches.length > 0 || queuedOsFiles.size > 0)) {
        drainQueue();
      }
    });
    return drainPromise;
  }

  function flushPendingOsFiles() {
    debounceTimer = null;
    firstPendingAt = 0;
    if (closed || pendingFiles.size === 0) return;
    for (const f of pendingFiles) {
      queuedOsFiles.add(f);
    }
    pendingFiles.clear();
    drainQueue();
  }

  function scheduleChange(absPath) {
    if (closed || !absPath) return;
    pendingFiles.add(path.resolve(absPath));
    const now = Date.now();
    if (firstPendingAt === 0) {
      firstPendingAt = now;
    }
    if (debounceTimer) clearTimeout(debounceTimer);
    const elapsed = now - firstPendingAt;
    const wait = Math.max(0, Math.min(effectiveDebounceMs, effectiveMaxWaitMs - elapsed));
    debounceTimer = setTimeout(flushPendingOsFiles, wait);
  }

  function start() {
    const dirSet = new Map(); // normKey -> absDir
    const addWatchDir = (dir) => {
      if (!dir || !fs.existsSync(dir)) return;
      try {
        if (!fs.statSync(dir).isDirectory()) return;
      } catch {
        return;
      }
      const norm = normalizePathKey(dir);
      // Avoid redundant nested watcher if an ancestor is already watched
      for (const existing of dirSet.values()) {
        if (isPathInside(existing, dir)) return;
      }
      for (const [k, existing] of dirSet.entries()) {
        if (isPathInside(dir, existing)) dirSet.delete(k);
      }
      dirSet.set(norm, path.resolve(dir));
    };

    if (workspace?.isWorkspace) {
      addWatchDir(workspace.appsDir);
      addWatchDir(workspace.libsDir);
      if (workspace.packagesDir && isPathInside(rootDir, workspace.packagesDir)) {
        addWatchDir(workspace.packagesDir);
      }
    }

    for (const fe of frontends) {
      addWatchDir(fe.appDir);
      addWatchDir(fe.libsDir);
      if (fe.packagesDir && isPathInside(rootDir, fe.packagesDir)) {
        addWatchDir(fe.packagesDir);
      }
    }
    for (const be of backends) {
      addWatchDir(be.entryDir);
    }

    for (const watchDir of dirSet.values()) {
      try {
        const w = fs.watch(watchDir, { recursive: true }, (_eventType, filename) => {
          if (closed) return;
          const name = filename ? String(filename) : '';
          if (shouldIgnoreWatchPath(name, allowedExtensions)) return;
          scheduleChange(path.resolve(watchDir, name));
        });
        w.on('error', () => {});
        watchers.push(w);
      } catch {
        // Ignore platforms without recursive fs.watch support on a dir
      }
    }

    // Watch rootDir non-recursively for `nulweld.json` changes so atomic save-and-rename editors keep firing
    const rootCfg = path.join(rootDir, 'nulweld.json');
    if (fs.existsSync(rootDir)) {
      try {
        const w = fs.watch(rootDir, { recursive: false }, (_eventType, filename) => {
          if (closed) return;
          const base = filename ? path.basename(String(filename)).toLowerCase() : '';
          if (base === 'nulweld.json' || (!base && fs.existsSync(rootCfg))) {
            scheduleChange(rootCfg);
          }
        });
        w.on('error', () => {});
        watchers.push(w);
      } catch {}
    }

    return api;
  }

  function close() {
    if (closed) return;
    closed = true;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = null;
    firstPendingAt = 0;
    pendingFiles.clear();
    queuedOsFiles.clear();
    while (queuedExplicitBatches.length > 0) {
      queuedExplicitBatches.shift().resolve();
    }
    lastFileSnapshots.clear();
    for (const w of watchers) {
      try { w.close(); } catch {}
    }
    watchers.length = 0;
  }

  async function triggerReloadAll(reason = 'manual') {
    for (const fe of frontends) {
      fe.broadcastClearError?.();
      fe.broadcastReload?.(reason, { manual: true });
    }
  }

  async function triggerRestartBackends(reason = 'manual') {
    const c = log.c;
    const results = [];
    const succeededBackends = new Set();
    for (const be of backends) {
      const beName = be.projectName || 'api';
      if (!silent) {
        process.stdout.write(`${pref.formatLine(beName, `${c.cyan(GLYPHS.reload)} restarting (${reason})…`)}\n`);
      }
      try {
        const res = await be.restart(reason, { waitForReady: true });
        if (!silent) {
          process.stdout.write(
            `${pref.formatLine(beName, `${c.green(GLYPHS.ok)} ready ${c.dim(`in ${formatDuration(res?.durationMs || 0)}`)}`)}\n`,
          );
        }
        succeededBackends.add(be);
        results.push({ backend: be, ok: true });
      } catch (err) {
        const stderrText = (err?.stderr || be.getLastErrorOutput?.() || '').trim();
        const entryRel = toPosix(path.relative(rootDir, be.entry));
        const frameInput = stderrText
          ? {
              kind: 'Backend Restart Error',
              message: stderrText,
              detail: stderrText,
              file: entryRel,
            }
          : {
              kind: 'Backend Restart Error',
              message: err?.message || 'Backend failed to restart',
              detail: String(err?.message || err),
              file: entryRel,
            };
        const frame = log.codeFrame(frameInput, {
          filePath: be.entry,
          displayPath: entryRel,
          rootDir,
          project: beName,
        });
        for (const fe of frontends) {
          if (fe.backendRef === be) {
            fe.broadcastError?.(frame.structured);
          }
        }
        results.push({ backend: be, ok: false, error: err });
      }
    }
    for (const fe of frontends) {
      if (fe.backendRef && succeededBackends.has(fe.backendRef)) {
        fe.broadcastClearError?.();
        fe.broadcastReload?.(reason, { manual: true });
      }
    }
    return results;
  }

  const api = {
    start,
    close,
    refreshGraph,
    recordScssDependencies,
    computeAffected,
    handleFiles: (files) => {
      if (closed) return Promise.resolve();
      const resolved = files.map((f) => path.resolve(rootDir, f));
      return new Promise((resolve) => {
        queuedExplicitBatches.push({ files: resolved, resolve });
        drainQueue();
      });
    },
    triggerReloadAll,
    triggerRestartBackends,
    getWorkspace: () => workspace,
    getGraph: () => graph,
    getStats: () => ({
      reloadCount,
      lastChanged,
      watchedDirs: watchers.length,
      projectCount: workspace?.projectList?.length || 0,
    }),
  };

  return api;
}

export async function startDevServer({
  dir = 'demo',
  projectName = null,
  port = 4200,
  host = '127.0.0.1',
  allowedHosts = [],
  proxy = null,
  api = null,
  apiPort = 3000,
  apiProjectName = null,
  decorators = 'auto',
  ssr = false,
  apiEnv = null,
  apiStdio = 'inherit',
  workspaceRoot = null,
  managedWatch = false,
  prefixer = null,
  verbose = false,
  silent = false,
} = {}) {
  const validatedPort = parsePortOption(port, 'port');
  const validatedApiPort = api ? parsePortOption(apiPort, 'api-port') : apiPort;
  const appDir = path.resolve(process.cwd(), dir);
  if (!fs.existsSync(appDir) || !fs.statSync(appDir).isDirectory()) {
    throw new Error(`Dev directory does not exist: ${appDir}`);
  }

  const rootDir = workspaceRoot ? path.resolve(workspaceRoot) : findWorkspaceRoot(appDir);
  let workspace = null;
  let workspaceLoadFailed = false;
  try {
    workspace = loadWorkspace(appDir, { rootDir });
  } catch {
    workspace = null;
    workspaceLoadFailed = true;
  }
  const appPackagesDir = path.join(appDir, 'packages');
  const rootPackagesDir = path.join(rootDir, 'packages');
  const hasAppPackagesDir = fs.existsSync(appPackagesDir) && fs.statSync(appPackagesDir).isDirectory();
  const hasRootPackagesDir = fs.existsSync(rootPackagesDir) && fs.statSync(rootPackagesDir).isDirectory();
  const hasLocalPackagesDir = hasAppPackagesDir || hasRootPackagesDir;
  const packagesDir = hasAppPackagesDir
    ? appPackagesDir
    : hasRootPackagesDir
      ? rootPackagesDir
      : CLI_PACKAGES_DIR;
  const optionalCompilerPath = resolveOptionalDecoratorCompilerPath(packagesDir, rootDir, appDir);
  await preloadDecoratorCompiler({ compilerPath: optionalCompilerPath, required: false });
  const libsDir = workspace?.libsDir || path.join(rootDir, 'libs');

  const appVendorDir = path.join(appDir, 'vendor');
  const rootVendorDir = path.join(rootDir, 'vendor');

  const detectedProject = workspace?.isWorkspace ? findOwningProject(workspace, appDir) : null;
  const resolvedProjectName = projectName || detectedProject?.name || path.basename(appDir) || 'web';

  const sharedPrefixer = prefixer || createProjectPrefixer();
  sharedPrefixer.register(resolvedProjectName);
  const devLogger = createCliLogger({ silent: silent || managedWatch, verbose });

  const rootCfgPath = path.join(rootDir, 'nulweld.json');
  const appCfgPath = path.join(appDir, 'nulweld.json');
  let cachedWsStamp = null;
  let cachedConfigState = null; // { stamp: string, result: { path, config } }
  let workspaceVersion = 0;

  const LIB_STAMP_IGNORE_DIRS = new Set([
    '.git', 'node_modules', 'dist', '.nulweld', 'coverage', '.verify-dist', '.verify-vendor',
  ]);
  const LIB_BARREL_STAMP_EXTS = new Set(['.tsx', '.ts', '.js', '.mjs']);

  function computeLibStructureStamp(projRootDir, maxDepth = 4) {
    const items = [];
    function scan(dir, depth) {
      if (depth > maxDepth) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (LIB_STAMP_IGNORE_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        const childPath = path.join(dir, entry.name);
        let isDir = entry.isDirectory();
        let isFile = entry.isFile();
        if (entry.isSymbolicLink()) {
          try {
            const st = fs.statSync(childPath);
            isDir = st.isDirectory();
            isFile = st.isFile();
          } catch {
            continue;
          }
        }
        if (isDir) {
          items.push(`d:${depth}:${entry.name}`);
          scan(childPath, depth + 1);
        } else if (isFile) {
          const ext = path.extname(entry.name).toLowerCase();
          if (LIB_BARREL_STAMP_EXTS.has(ext)) {
            items.push(`f:${depth}:${entry.name}`);
          }
        }
      }
    }
    scan(projRootDir, 1);
    return items.join(',');
  }

  function computeWorkspaceManifestStamp(ws) {
    const parts = [];
    const addStat = (label, p) => {
      const st = p ? statBigIntSafe(p) : null;
      parts.push(st ? `${label}:${st.mtimeNs}:${st.size}` : `${label}:-`);
    };
    addStat('cfg', rootCfgPath);
    if (ws) {
      addStat('apps', ws.appsDir);
      addStat('libs', ws.libsDir);
      addStat('pkgs', ws.packagesDir);
      for (const proj of ws.projectList || []) {
        addStat(proj.name, proj.manifestPath);
        if (proj.isWorkspaceLib) {
          parts.push(`libtree:${proj.name}:${computeLibStructureStamp(proj.rootDir)}`);
        }
      }
    }
    return parts.join('|');
  }

  if (workspace?.isWorkspace) {
    cachedWsStamp = computeWorkspaceManifestStamp(workspace);
  }

  function refreshWorkspace(nextWs = null) {
    cachedConfigState = null;
    workspaceVersion++;
    if (nextWs) {
      workspace = nextWs;
      workspaceLoadFailed = false;
      cachedWsStamp = nextWs.isWorkspace ? computeWorkspaceManifestStamp(nextWs) : null;
      return;
    }
    cachedWsStamp = null;
  }

  function getWorkspaceState({ force = false } = {}) {
    if (!workspace?.isWorkspace && !workspaceLoadFailed && !force) {
      return { workspace, failed: false };
    }
    if (!force && !workspaceLoadFailed && workspace?.isWorkspace && cachedWsStamp !== null) {
      if (computeWorkspaceManifestStamp(workspace) === cachedWsStamp) {
        return { workspace, failed: false };
      }
    }
    try {
      const fresh = loadWorkspace(appDir, { rootDir });
      workspace = fresh;
      workspaceLoadFailed = false;
      workspaceVersion++;
      cachedWsStamp = fresh?.isWorkspace ? computeWorkspaceManifestStamp(fresh) : null;
      return { workspace: fresh, failed: false };
    } catch {
      workspaceLoadFailed = true;
      workspaceVersion++;
      cachedWsStamp = null;
      return { workspace: null, failed: true };
    }
  }

  function getCachedNulweldConfig() {
    const stApp = statBigIntSafe(appCfgPath);
    const stRoot = normalizePathKey(appCfgPath) === normalizePathKey(rootCfgPath) ? stApp : statBigIntSafe(rootCfgPath);
    const stamp = `${stApp ? `${stApp.mtimeNs}:${stApp.size}` : '-'}|${stRoot ? `${stRoot.mtimeNs}:${stRoot.size}` : '-'}`;
    if (cachedConfigState && cachedConfigState.stamp === stamp) {
      return cachedConfigState.result;
    }
    const result = readNulweldConfig(appDir, rootDir);
    cachedConfigState = { stamp, result };
    return result;
  }

  function isLibsRequestAllowed(candidatePath, wsState = getWorkspaceState()) {
    if (wsState.failed) return false;
    if (wsState.workspace?.isWorkspace && !isBrowserAccessibleLibFile(wsState.workspace, candidatePath)) {
      // Force-refresh workspace once before denying in case a nested lib project.json was just created
      const freshState = getWorkspaceState({ force: true });
      if (freshState.failed) return false;
      if (freshState.workspace?.isWorkspace && !isBrowserAccessibleLibFile(freshState.workspace, candidatePath)) {
        return false;
      }
    }
    return true;
  }

  function getEffectiveResolveImports() {
    const { config } = getCachedNulweldConfig();
    const { workspace: activeWs } = getWorkspaceState();
    const libImports = activeWs?.browserLibImports || {};
    const filteredCfgImports = filterShadowedPackageImports(config?.imports || {}, npmInfo.imports, packagesDir, {
      hasLocalPackagesDir,
    });
    return { ...libImports, ...filteredCfgImports };
  }

  const sseClients = new Set();
  const activeErrors = new Map(); // normalizedFileKey -> structuredError
  const scssDepMap = new Map();
  const scssEntryToDeps = new Map();
  const compileCache = new Map(); // normRealFile -> { kind, mtimeNs, size, buf, etag, contentType, deps }
  let cacheHits = 0;
  let cacheMisses = 0;
  let notModifiedCount = 0;
  const allowedHostnames = buildAllowedHostnames(host, allowedHosts);
  let actualPort = validatedPort;

  function setCompileCacheEntry(normKey, entry) {
    if (compileCache.has(normKey)) {
      compileCache.delete(normKey);
    }
    compileCache.set(normKey, entry);
    if (compileCache.size > MAX_DEV_COMPILE_CACHE_ENTRIES) {
      const oldestKey = compileCache.keys().next().value;
      if (oldestKey !== undefined) compileCache.delete(oldestKey);
    }
  }

  const BARREL_PROBE_EXTS = ['.tsx', '.ts', '.js', '.mjs'];

  function getValidCompileCacheEntry(normKey, stat, expectedKind) {
    const entry = compileCache.get(normKey);
    if (!entry || entry.kind !== expectedKind || entry.mtimeNs !== stat.mtimeNs || entry.size !== stat.size) {
      return null;
    }
    if (expectedKind === 'scss' && Array.isArray(entry.deps) && entry.deps.length > 0) {
      for (const dep of entry.deps) {
        const depStat = statBigIntSafe(dep.path);
        if (!depStat || depStat.mtimeNs !== dep.mtimeNs || depStat.size !== dep.size) {
          compileCache.delete(normKey);
          return null;
        }
      }
    }
    if (Array.isArray(entry.barrelChecks) && entry.barrelChecks.length > 0) {
      for (const chk of entry.barrelChecks) {
        if (!fs.existsSync(chk.barrelPath)) {
          compileCache.delete(normKey);
          return null;
        }
        if (!chk.isTrailingSlash) {
          for (const ext of BARREL_PROBE_EXTS) {
            if (fs.existsSync(chk.siblingBase + ext)) {
              compileCache.delete(normKey);
              return null;
            }
          }
        }
        const chosenIdx = BARREL_PROBE_EXTS.indexOf(chk.chosenExt);
        for (let k = 0; k < chosenIdx; k++) {
          if (fs.existsSync(path.join(chk.dirPath, 'index' + BARREL_PROBE_EXTS[k]))) {
            compileCache.delete(normKey);
            return null;
          }
        }
      }
    }
    if (entry.usedBareImports) {
      getWorkspaceState();
      getCachedNulweldConfig();
      if (
        entry.workspaceVersion !== workspaceVersion ||
        entry.configStamp !== (cachedConfigState?.stamp || null)
      ) {
        compileCache.delete(normKey);
        return null;
      }
    }
    // LRU touch
    compileCache.delete(normKey);
    compileCache.set(normKey, entry);
    return entry;
  }

  function invalidateFile(absPath) {
    if (!absPath) return;
    const normAbs = normalizePathKey(absPath);
    const normReal = normalizePathKey(safeRealpathOrResolved(absPath));
    compileCache.delete(normAbs);
    compileCache.delete(normReal);
    // Also invalidate any SCSS entry that depends on this partial
    for (const lookupKey of new Set([normAbs, normReal])) {
      const dependents = scssDepMap.get(lookupKey);
      if (dependents) {
        for (const entryAbs of dependents) {
          compileCache.delete(normalizePathKey(entryAbs));
          compileCache.delete(normalizePathKey(safeRealpathOrResolved(entryAbs)));
        }
      }
    }
  }

  function primeCompiledCache(
    absPath,
    { kind, mtimeNs, size, code, dependencies = [], depSnapshots = null } = {},
  ) {
    if (!absPath || typeof code !== 'string' || typeof mtimeNs !== 'bigint' || typeof size !== 'bigint') {
      return false;
    }
    const logicalEntry = toLogicalMountPath(absPath);
    const realFile = safeRealpathOrResolved(logicalEntry);
    const normReal = normalizePathKey(realFile);
    if (kind === 'scss' && Array.isArray(dependencies)) {
      recordScssDeps(logicalEntry, dependencies);
    }
    const stAfter = statBigIntSafe(realFile);
    if (!stAfter || !stAfter.isFile() || stAfter.mtimeNs !== mtimeNs || stAfter.size !== size) {
      compileCache.delete(normReal);
      return false;
    }
    const deps = kind === 'scss' ? snapshotScssDeps(dependencies) : [];
    if (kind === 'scss') {
      if (!allScssDepsExist(deps)) {
        compileCache.delete(normReal);
        return false;
      }
      if (Array.isArray(depSnapshots) && !scssDepSnapshotsMatch(depSnapshots, deps)) {
        compileCache.delete(normReal);
        return false;
      }
    }
    let finalCode = code;
    let barrelChecks = [];
    let usedBareImports = false;
    let primedWsVersion = workspaceVersion;
    let primedConfigStamp = cachedConfigState?.stamp || null;
    if (kind === 'tsx' || kind === 'ts') {
      const rw = rewriteDevBarrelSpecifiers(code, logicalEntry);
      finalCode = rw.code;
      barrelChecks = rw.barrelChecks;
      usedBareImports = rw.usedBareImports;
      primedWsVersion = rw.workspaceVersion;
      primedConfigStamp = rw.configStamp;
    }
    const ext = path.extname(realFile).toLowerCase();
    const contentType = MIME_TYPES[ext] || (kind === 'scss' ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8');
    const buf = Buffer.from(finalCode, 'utf8');
    const etag = makeWeakEtag(buf);
    setCompileCacheEntry(normReal, {
      kind,
      mtimeNs,
      size,
      buf,
      etag,
      contentType,
      deps,
      barrelChecks,
      usedBareImports,
      workspaceVersion: primedWsVersion,
      configStamp: primedConfigStamp,
    });
    return true;
  }

  function sendCachedResponse(req, res, headers, entry) {
    if (matchesIfNoneMatch(req.headers['if-none-match'], entry.etag)) {
      notModifiedCount++;
      res.writeHead(304, {
        ...SECURITY_HEADERS,
        'Cache-Control': 'no-cache',
        ETag: entry.etag,
      });
      res.end();
      return;
    }
    res.writeHead(200, {
      ...headers,
      'Cache-Control': 'no-cache',
      ETag: entry.etag,
      'Content-Length': entry.buf.length,
    });
    res.end(req.method === 'HEAD' ? undefined : entry.buf);
  }

  function getLatestActiveError() {
    let latest = null;
    for (const val of activeErrors.values()) latest = val;
    return latest;
  }

  function writeSseEvent(eventName, payload) {
    const chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of [...sseClients]) {
      if (client.destroyed || client.writableEnded || client.writableFinished) {
        sseClients.delete(client);
        continue;
      }
      if (client.writableLength > MAX_SSE_CLIENT_BUFFER_BYTES) {
        sseClients.delete(client);
        try { client.destroy(); } catch {}
        continue;
      }
      try {
        client.write(chunk);
      } catch {
        sseClients.delete(client);
        try { client.destroy(); } catch {}
      }
    }
  }

  function broadcastReload(changedFile, meta = {}) {
    if (meta.clearAll !== false) {
      activeErrors.clear();
    }
    writeSseEvent('reload', { file: changedFile || '', ...meta });
  }

  function broadcastCss(files = [], meta = {}) {
    writeSseEvent('css', {
      files: Array.isArray(files) ? files : [],
      clearError: activeErrors.size === 0,
      ...meta,
    });
  }

  function broadcastError(structuredError) {
    if (!structuredError) return;
    const key = normalizeErrorFileKey(structuredError.file);
    activeErrors.delete(key);
    activeErrors.set(key, structuredError);
    writeSseEvent('error', structuredError);
  }

  function broadcastClearError(clearedFiles = null) {
    if (activeErrors.size === 0) return;
    if (Array.isArray(clearedFiles)) {
      let removedAny = false;
      for (const f of clearedFiles) {
        if (!f) continue;
        const key = normalizeErrorFileKey(f);
        if (activeErrors.delete(key)) {
          removedAny = true;
        }
      }
      if (!removedAny) return;
      if (activeErrors.size === 0) {
        writeSseEvent('clear-error', {});
      }
      return;
    }
    activeErrors.clear();
    writeSseEvent('clear-error', {});
  }

  // Optional full-stack backend runner (`--api <serverEntry>`)
  let apiServer = null;
  if (api) {
    const backendEnv = {
      ...(ssr
        ? {
            NULWELD_DEV_SSR: '1',
            NULWELD_RENDER_MODE: 'ssr',
            NULWELD_WEB_DIR: appDir,
          }
        : {}),
      ...(apiEnv || {}),
    };
    const resolvedApiAbs = path.resolve(process.cwd(), api);
    const detectedApiProj = workspace?.isWorkspace ? findOwningProject(workspace, resolvedApiAbs) : null;
    const resolvedApiName = apiProjectName || detectedApiProj?.name || path.basename(path.dirname(resolvedApiAbs)) || 'api';
    sharedPrefixer.register(resolvedApiName);

    apiServer = await startBackendServer({
      entry: api,
      projectName: resolvedApiName,
      watch: true,
      managedWatch: true,
      managedByDev: true,
      port: validatedApiPort,
      host,
      decorators,
      cwd: process.cwd(),
      workspaceRoot: rootDir,
      env: Object.keys(backendEnv).length > 0 ? backendEnv : null,
      stdio: silent ? apiStdio : 'pipe',
      prefixer: silent ? null : sharedPrefixer,
      verbose,
      silent,
      waitForReady: true,
      onCrash: ({ projectName: crashedName, code, signal, stderr }) => {
        const stderrText = String(stderr || '').trim();
        const entryRel = toPosix(path.relative(rootDir, resolvedApiAbs));
        const exitDesc = signal ? `terminated by signal ${signal}` : `exited with code ${code}`;
        const frame = formatCodeFrame(
          {
            kind: 'Backend Crash',
            message: stderrText || `Backend "${crashedName}" ${exitDesc}`,
            detail: stderrText || `Backend "${crashedName}" ${exitDesc}`,
            file: entryRel,
          },
          {
            filePath: resolvedApiAbs,
            displayPath: entryRel,
            rootDir,
            project: crashedName,
          },
        );
        if (!silent) process.stderr.write(`\n${frame.formatted}\n\n`);
        broadcastError(frame.structured);
      },
    });
  }

  const effectiveProxy = proxy || (apiServer ? apiServer.url : null);
  let proxyBaseUrl = null;
  try {
    proxyBaseUrl = parseProxyBaseUrl(effectiveProxy);
  } catch (err) {
    if (apiServer) await apiServer.close();
    throw err;
  }

  const activeWsSockets = new Set();

  // Optional consumer node_modules ESM discovery (0 overhead if no node_modules exists)
  const npmInfo = loadConsumerNpm(appDir, rootDir);
  const npmCount = Object.keys(npmInfo.packageDirs).length;

  function toLogicalMountPath(absPath) {
    if (!absPath) return absPath;
    const resolved = path.resolve(absPath);
    if (isPathInside(appDir, resolved)) return resolved;
    if (packagesDir && isPathInside(packagesDir, resolved)) return resolved;
    if (libsDir && isPathInside(libsDir, resolved)) return resolved;
    const real = safeRealpathOrResolved(resolved);
    const realAppDir = safeRealpathOrResolved(appDir);
    if (isPathInside(realAppDir, real)) {
      return path.resolve(appDir, path.relative(realAppDir, real));
    }
    if (packagesDir) {
      const realPkgDir = safeRealpathOrResolved(packagesDir);
      if (isPathInside(realPkgDir, real)) {
        return path.resolve(packagesDir, path.relative(realPkgDir, real));
      }
    }
    if (libsDir) {
      const realLibsDir = safeRealpathOrResolved(libsDir);
      if (isPathInside(realLibsDir, real)) {
        return path.resolve(libsDir, path.relative(realLibsDir, real));
      }
    }
    return resolved;
  }

  function recordScssDeps(entryAbs, deps) {
    if (!entryAbs) return;
    const logicalEntry = toLogicalMountPath(entryAbs);
    const entryKey = normalizePathKey(safeRealpathOrResolved(logicalEntry));
    const prev = scssEntryToDeps.get(entryKey);
    if (prev) {
      for (const oldKey of prev.depKeys) {
        const set = scssDepMap.get(oldKey);
        if (set) {
          set.delete(prev.entryAbs);
          if (set.size === 0) scssDepMap.delete(oldKey);
        }
      }
      scssEntryToDeps.delete(entryKey);
    }
    if (!Array.isArray(deps) || deps.length === 0) return;
    const nextDepKeys = new Set();
    const depPaths = [];
    const seenRealDeps = new Set();
    for (const dep of deps) {
      if (!dep) continue;
      const realDep = safeRealpathOrResolved(dep);
      const realDepKey = normalizePathKey(realDep);
      if (!seenRealDeps.has(realDepKey)) {
        seenRealDeps.add(realDepKey);
        depPaths.push(realDep);
      }
      const keysForDep = new Set([
        normalizePathKey(dep),
        realDepKey,
        normalizePathKey(toLogicalMountPath(dep)),
      ]);
      for (const key of keysForDep) {
        nextDepKeys.add(key);
        if (!scssDepMap.has(key)) scssDepMap.set(key, new Set());
        scssDepMap.get(key).add(logicalEntry);
      }
    }
    if (nextDepKeys.size > 0) {
      scssEntryToDeps.set(entryKey, { entryAbs: logicalEntry, depKeys: nextDepKeys, depPaths });
    }
  }

  function webPathForDiskFile(absPath) {
    const resolved = toLogicalMountPath(absPath);
    if (isPathInside(appDir, resolved)) {
      return '/' + toPosix(path.relative(appDir, resolved));
    }
    if (packagesDir && isPathInside(packagesDir, resolved)) {
      return '/packages/' + toPosix(path.relative(packagesDir, resolved));
    }
    if (libsDir && isPathInside(libsDir, resolved)) {
      return '/libs/' + toPosix(path.relative(libsDir, resolved));
    }
    return null;
  }

  const heartbeat = setInterval(() => {
    for (const client of [...sseClients]) {
      if (client.destroyed || client.writableEnded || client.writableFinished) {
        sseClients.delete(client);
        continue;
      }
      if (client.writableLength > MAX_SSE_CLIENT_BUFFER_BYTES) {
        sseClients.delete(client);
        try { client.destroy(); } catch {}
        continue;
      }
      try {
        client.write(': ping\n\n');
      } catch {
        sseClients.delete(client);
        try { client.destroy(); } catch {}
      }
    }
  }, 25000);
  heartbeat.unref();

  let internalWatcher = null;

  function cleanupBackgroundResources() {
    clearInterval(heartbeat);
    if (internalWatcher) {
      internalWatcher.close();
      internalWatcher = null;
    }
    for (const client of sseClients) {
      try { client.end(); } catch {}
    }
    sseClients.clear();
    for (const sock of activeWsSockets) {
      try { sock.destroy(); } catch {}
    }
    activeWsSockets.clear();
  }

  function validateFallbackCandidate(mountRoot, candidatePath, { isLibsMount = false, wsState = null } = {}) {
    const safe = validateSafeDiskPath(mountRoot, candidatePath);
    if (safe === null) {
      return { status: 'forbidden', path: null };
    }
    if (isBlockedDevFilePath(mountRoot, safe)) {
      return { status: 'forbidden', path: null };
    }
    if (fs.existsSync(safe)) {
      let stat;
      let realRoot;
      let realFile;
      try {
        stat = fs.statSync(safe);
        realRoot = fs.realpathSync.native(path.resolve(mountRoot));
        realFile = fs.realpathSync.native(safe);
      } catch {
        return { status: 'missing', path: null };
      }
      if (!isPathInside(realRoot, realFile) || isBlockedDevFilePath(realRoot, realFile)) {
        return { status: 'forbidden', path: null };
      }
      if (stat.isFile()) {
        const activeWsState = wsState || getWorkspaceState();
        if (isLibsMount) {
          if (!isLibsRequestAllowed(safe, activeWsState)) {
            return { status: 'forbidden', path: null };
          }
        } else if (libsDir) {
          const realLibsDir = safeRealpathOrResolved(libsDir);
          const inLogicalLibs = isPathInside(libsDir, safe);
          const inRealLibs = isPathInside(realLibsDir, realFile);
          if (inLogicalLibs || inRealLibs) {
            const candidateForLibsCheck = inLogicalLibs
              ? safe
              : path.resolve(libsDir, path.relative(realLibsDir, realFile));
            if (!isLibsRequestAllowed(candidateForLibsCheck, activeWsState)) {
              return { status: 'forbidden', path: null };
            }
          }
        }
        return { status: 'ok', path: safe };
      }
    }
    return { status: 'missing', path: null };
  }

  function resolveDevDiskMountForWebPath(webPath) {
    const clean = path.posix.normalize(webPath.startsWith('/') ? webPath : '/' + webPath);
    if (clean.startsWith('/__npm/')) return null;
    if (clean.startsWith('/packages/')) {
      const hit = resolveOfficialPackageAsset(packagesDir, clean.slice('/packages'.length), {
        npmBaseDir: npmInfo.npmBaseDir,
        packageDirs: npmInfo.packageDirs,
      });
      return hit.blocked || !hit.disk ? null : { disk: hit.disk, root: hit.root, isLibsMount: false };
    }
    if (clean.startsWith('/libs/')) {
      const disk = resolveSafePath(libsDir, clean.slice('/libs'.length));
      return disk ? { disk, root: libsDir, isLibsMount: true } : null;
    }
    if (clean.startsWith('/vendor/')) {
      const sub = clean.slice('/vendor'.length);
      const fromApp = resolveSafePath(appVendorDir, sub);
      if (fromApp && fs.existsSync(fromApp)) {
        return { disk: fromApp, root: appVendorDir, isLibsMount: false };
      }
      const fromRoot = resolveSafePath(rootVendorDir, sub);
      return fromRoot ? { disk: fromRoot, root: rootVendorDir, isLibsMount: false } : null;
    }
    const disk = resolveSafePath(appDir, clean);
    return disk ? { disk, root: appDir, isLibsMount: false } : null;
  }

  function rewriteDevBarrelSpecifiers(code, logicalFile) {
    const currentWsVersion = workspaceVersion;
    const currentConfigStamp = cachedConfigState?.stamp || null;
    if (!code || (!code.includes('import') && !code.includes('export'))) {
      return {
        code,
        barrelChecks: [],
        usedBareImports: false,
        workspaceVersion: currentWsVersion,
        configStamp: currentConfigStamp,
      };
    }
    const fromWebPath = webPathForDiskFile(logicalFile);
    if (!fromWebPath) {
      return {
        code,
        barrelChecks: [],
        usedBareImports: false,
        workspaceVersion: currentWsVersion,
        configStamp: currentConfigStamp,
      };
    }

    const fromWebDir = path.posix.dirname(fromWebPath);
    const barrelChecks = [];
    let usedBareImports = false;
    let lazyWsState = null;
    let lazyEffectiveImports = null;
    let lazySortedPrefixes = null;
    let finalWsVersion = currentWsVersion;
    let finalConfigStamp = currentConfigStamp;

    const getLazyWsState = () => {
      if (!lazyWsState) lazyWsState = getWorkspaceState();
      return lazyWsState;
    };

    const getLazyImports = () => {
      if (!lazyEffectiveImports) {
        lazyEffectiveImports = getEffectiveResolveImports();
        finalWsVersion = workspaceVersion;
        finalConfigStamp = cachedConfigState?.stamp || null;
        lazySortedPrefixes = Object.entries(lazyEffectiveImports)
          .filter(([k, v]) => k.endsWith('/') && typeof v === 'string')
          .sort((a, b) => b[0].length - a[0].length);
      }
      return { imports: lazyEffectiveImports, prefixes: lazySortedPrefixes };
    };

    const tryResolveDirectoryBarrel = (targetWeb, isTrailingSlash) => {
      const dirBase =
        targetWeb === '/' ? '' : (targetWeb.endsWith('/') ? targetWeb.slice(0, -1) : targetWeb);
      const baseExt = path.posix.extname(dirBase).toLowerCase();
      if (KNOWN_FILE_EXTENSIONS.has(baseExt)) return null;

      const mount = resolveDevDiskMountForWebPath(targetWeb);
      if (!mount || !mount.disk) return null;
      const wsState = mount.isLibsMount ? getLazyWsState() : null;
      const fbOpts = { isLibsMount: mount.isLibsMount, wsState };

      if (!isTrailingSlash) {
        const directCheck = validateFallbackCandidate(mount.root, mount.disk, fbOpts);
        if (directCheck.status === 'ok' || directCheck.status === 'forbidden') return null;
        for (const ext of BARREL_PROBE_EXTS) {
          const sibCheck = validateFallbackCandidate(mount.root, mount.disk + ext, fbOpts);
          if (sibCheck.status === 'ok' || sibCheck.status === 'forbidden') return null;
        }
      }

      let isDir = false;
      try {
        isDir = fs.existsSync(mount.disk) && fs.statSync(mount.disk).isDirectory();
      } catch {
        isDir = false;
      }
      if (!isDir) return null;

      for (const ext of BARREL_PROBE_EXTS) {
        const idxCheck = validateFallbackCandidate(mount.root, path.join(mount.disk, 'index' + ext), fbOpts);
        if (idxCheck.status === 'forbidden') return null;
        if (idxCheck.status === 'ok') {
          const canonicalWeb = webPathForDiskFile(idxCheck.path);
          if (!canonicalWeb) return null;
          return {
            canonicalWeb,
            barrelPath: idxCheck.path,
            dirPath: mount.disk,
            siblingBase: mount.disk,
            isTrailingSlash,
            chosenExt: ext,
          };
        }
      }
      return null;
    };

    let rewrittenCode;
    try {
      rewrittenCode = rewriteImportSpecifiers(code, (rawSpec) => {
        if (!rawSpec || /^(?:https?:|data:|blob:|node:|\/\/)/i.test(rawSpec)) return rawSpec;
        const suffixMatch = rawSpec.match(/([?#].*)$/);
        const suffix = suffixMatch ? suffixMatch[1] : '';
        const cleanSpec = suffix ? rawSpec.slice(0, -suffix.length) : rawSpec;
        if (!cleanSpec) return rawSpec;

        const isExplicitRelative =
          cleanSpec === '.' ||
          cleanSpec === '..' ||
          cleanSpec.startsWith('./') ||
          cleanSpec.startsWith('../');
        const isRootRelative = cleanSpec.startsWith('/');

        if (isExplicitRelative || isRootRelative) {
          const isTrailingSlash = cleanSpec.endsWith('/') || cleanSpec === '.' || cleanSpec === '..';
          const targetWeb = isRootRelative
            ? path.posix.normalize(cleanSpec)
            : path.posix.normalize(path.posix.join(fromWebDir, cleanSpec));
          const hit = tryResolveDirectoryBarrel(targetWeb, isTrailingSlash);
          if (!hit) return rawSpec;
          barrelChecks.push(hit);
          if (isRootRelative) {
            return hit.canonicalWeb + suffix;
          }
          let rel = path.posix.relative(fromWebDir, hit.canonicalWeb);
          if (!rel.startsWith('.')) rel = './' + rel;
          return rel + suffix;
        }

        // Bare specifier matching a `nulweld.json` / workspace import-map directory target or trailing-slash prefix
        const { imports: effImports, prefixes } = getLazyImports();
        if (Object.hasOwn(effImports, cleanSpec)) {
          const exactTarget = effImports[cleanSpec];
          if (typeof exactTarget === 'string' && !exactTarget.startsWith('/__npm/')) {
            const normTarget = path.posix.normalize(
              exactTarget.startsWith('/') ? exactTarget : '/' + exactTarget,
            );
            const hit = tryResolveDirectoryBarrel(normTarget, exactTarget.endsWith('/'));
            if (hit) {
              usedBareImports = true;
              barrelChecks.push(hit);
              return hit.canonicalWeb + suffix;
            }
          }
          return rawSpec;
        }

        for (const [key, target] of prefixes) {
          if (!cleanSpec.startsWith(key)) continue;
          if (target.startsWith('/__npm/')) break;
          const sub = cleanSpec.slice(key.length);
          const targetWeb = path.posix.normalize(target + sub);
          const hit = tryResolveDirectoryBarrel(targetWeb, cleanSpec.endsWith('/'));
          if (hit) {
            usedBareImports = true;
            barrelChecks.push(hit);
            return hit.canonicalWeb + suffix;
          }
          break;
        }

        return rawSpec;
      });
    } catch {
      return {
        code,
        barrelChecks: [],
        usedBareImports: false,
        workspaceVersion: currentWsVersion,
        configStamp: currentConfigStamp,
      };
    }

    return {
      code: rewrittenCode,
      barrelChecks,
      usedBareImports,
      workspaceVersion: finalWsVersion,
      configStamp: finalConfigStamp,
    };
  }

  function sendFile(req, res, filePath, mountRoot) {
    if (isBlockedDevFilePath(mountRoot, filePath)) {
      throw new Error('Forbidden: access to sensitive or hidden file is not allowed');
    }
    let realRoot;
    let realFile;
    try {
      // `.native` asks the OS for the canonical path, which expands Windows 8.3 short names
      // (`ENV~1` -> `.env`, `PROJEC~1.JSO` -> `project.json`). The JS implementation keeps the alias,
      // so the sensitive-file blocklist below never saw the real name.
      realRoot = fs.realpathSync.native(path.resolve(mountRoot));
      realFile = fs.realpathSync.native(path.resolve(filePath));
    } catch {
      throw new Error('Forbidden: unable to resolve file safely inside root');
    }
    if (!isPathInside(realRoot, realFile)) {
      throw new Error('Forbidden: symlink escapes root directory');
    }
    if (isBlockedDevFilePath(realRoot, realFile)) {
      throw new Error('Forbidden: access to sensitive or hidden file is not allowed');
    }
    if (libsDir) {
      const realLibsDir = safeRealpathOrResolved(libsDir);
      const inLogicalLibs = isPathInside(libsDir, filePath);
      const inRealLibs = isPathInside(realLibsDir, realFile);
      if (inLogicalLibs || inRealLibs) {
        const candidateForLibsCheck = inLogicalLibs
          ? filePath
          : path.resolve(libsDir, path.relative(realLibsDir, realFile));
        if (!isLibsRequestAllowed(candidateForLibsCheck)) {
          throw new Error('Forbidden: access to restricted workspace library file is not allowed');
        }
      }
    }
    const stat = fs.statSync(realFile, { bigint: true });
    if (!stat.isFile()) {
      throw new Error('Forbidden: target is not a file');
    }

    const ext = path.extname(realFile).toLowerCase();

    if (isScssPartialPath(realFile)) {
      res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found: SCSS partials cannot be served directly');
      return;
    }

    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const headers = {
      ...SECURITY_HEADERS,
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
    };

    if (ext === '.html' || ext === '.htm') {
      const rawHtml = readFileWithRetrySync(realFile, 'utf8');
      const html = transformDevHtml(rawHtml, getEffectiveResolveImports(), npmInfo.imports);
      const buf = Buffer.from(html, 'utf8');
      res.writeHead(200, { ...headers, 'Content-Length': buf.length });
      res.end(req.method === 'HEAD' ? undefined : buf);
      return;
    }

    const normReal = normalizePathKey(realFile);
    const logicalFile = toLogicalMountPath(filePath);
    const relDisplay = toPosix(path.relative(rootDir, logicalFile));

    if (ext === '.tsx' || ext === '.jsx') {
      const cached = getValidCompileCacheEntry(normReal, stat, 'tsx');
      if (cached) {
        cacheHits++;
        if (activeErrors.size > 0) broadcastClearError([relDisplay]);
        sendCachedResponse(req, res, headers, cached);
        return;
      }
      cacheMisses++;
      const stBefore = statBigIntSafe(realFile);
      const tsxSource = readFileWithRetrySync(realFile, 'utf8');
      try {
        const compiled = compileTsx(tsxSource, realFile);
        const rw = rewriteDevBarrelSpecifiers(compiled, logicalFile);
        const stAfter = statBigIntSafe(realFile);
        const buf = Buffer.from(rw.code, 'utf8');
        const stable = statsMatch(stBefore, stAfter);
        const entry = {
          kind: 'tsx',
          mtimeNs: (stBefore || stat).mtimeNs,
          size: (stBefore || stat).size,
          buf,
          etag: makeWeakEtag(buf),
          contentType,
          deps: [],
          barrelChecks: rw.barrelChecks,
          usedBareImports: rw.usedBareImports,
          workspaceVersion: rw.workspaceVersion,
          configStamp: rw.configStamp,
        };
        if (stable) {
          setCompileCacheEntry(normReal, entry);
        } else {
          compileCache.delete(normReal);
        }
        broadcastClearError([relDisplay]);
        sendCachedResponse(req, res, headers, entry);
      } catch (err) {
        compileCache.delete(normReal);
        const frame = formatCodeFrame(err, {
          filePath: realFile,
          displayPath: relDisplay,
          rootDir,
          project: resolvedProjectName,
        });
        if (!silent) process.stderr.write(`\n${frame.formatted}\n\n`);
        broadcastError(frame.structured);
        throw err;
      }
      return;
    }

    if (ext === '.ts' || ext === '.mts') {
      const cached = getValidCompileCacheEntry(normReal, stat, 'ts');
      if (cached) {
        cacheHits++;
        if (activeErrors.size > 0) broadcastClearError([relDisplay]);
        sendCachedResponse(req, res, headers, cached);
        return;
      }
      cacheMisses++;
      const stBefore = statBigIntSafe(realFile);
      const tsSource = readFileWithRetrySync(realFile, 'utf8');
      try {
        const compiled = compileTs(tsSource, realFile);
        const rw = rewriteDevBarrelSpecifiers(compiled, logicalFile);
        const stAfter = statBigIntSafe(realFile);
        const buf = Buffer.from(rw.code, 'utf8');
        const stable = statsMatch(stBefore, stAfter);
        const entry = {
          kind: 'ts',
          mtimeNs: (stBefore || stat).mtimeNs,
          size: (stBefore || stat).size,
          buf,
          etag: makeWeakEtag(buf),
          contentType,
          deps: [],
          barrelChecks: rw.barrelChecks,
          usedBareImports: rw.usedBareImports,
          workspaceVersion: rw.workspaceVersion,
          configStamp: rw.configStamp,
        };
        if (stable) {
          setCompileCacheEntry(normReal, entry);
        } else {
          compileCache.delete(normReal);
        }
        broadcastClearError([relDisplay]);
        sendCachedResponse(req, res, headers, entry);
      } catch (err) {
        compileCache.delete(normReal);
        const frame = formatCodeFrame(err, {
          filePath: realFile,
          displayPath: relDisplay,
          rootDir,
          project: resolvedProjectName,
        });
        if (!silent) process.stderr.write(`\n${frame.formatted}\n\n`);
        broadcastError(frame.structured);
        throw err;
      }
      return;
    }

    if (ext === '.scss') {
      const cached = getValidCompileCacheEntry(normReal, stat, 'scss');
      if (cached) {
        cacheHits++;
        if (activeErrors.size > 0) {
          broadcastClearError([
            relDisplay,
            ...cached.deps.map((d) => toPosix(path.relative(rootDir, toLogicalMountPath(d.path)))),
          ]);
        }
        sendCachedResponse(req, res, headers, cached);
        return;
      }
      cacheMisses++;
      const knownDepsBefore = new Map();
      const prevRecorded = scssEntryToDeps.get(normReal);
      if (prevRecorded && Array.isArray(prevRecorded.depPaths)) {
        for (const depPath of prevRecorded.depPaths) {
          const dReal = safeRealpathOrResolved(depPath);
          const dStat = statBigIntSafe(dReal);
          if (dStat && dStat.isFile()) {
            knownDepsBefore.set(normalizePathKey(dReal), {
              path: dReal,
              mtimeNs: dStat.mtimeNs,
              size: dStat.size,
            });
          }
        }
      }
      const stBefore = statBigIntSafe(realFile);
      const scssSource = readFileWithRetrySync(realFile, 'utf8');
      const { workspace: activeWs, failed: activeWsFailed } = getWorkspaceState();
      const scssOpts = buildScssCompileOptions({
        filePath: realFile,
        mountRoot: realRoot,
        workspaceRoot: rootDir,
        workspace: activeWs,
        workspaceLoadFailed: activeWsFailed,
        appDir,
        libsDir,
        packagesDir,
        appVendorDir,
        rootVendorDir,
        imports: getEffectiveResolveImports(),
      });
      try {
        let { css, dependencies } = compileScss(scssSource, realFile, scssOpts);
        let stAfter = statBigIntSafe(realFile);
        let depsAfter = snapshotScssDeps(dependencies);
        handle.recordScssDeps(logicalFile, dependencies);
        if (internalWatcher) internalWatcher.recordScssDependencies(logicalFile, dependencies);

        let stable = statsMatch(stBefore, stAfter) && allScssDepsExist(depsAfter);
        let hasUnknownDep = false;
        if (stable) {
          for (const depSnap of depsAfter) {
            const depKey = normalizePathKey(safeRealpathOrResolved(depSnap.path));
            const prevDep = knownDepsBefore.get(depKey);
            if (!prevDep) {
              hasUnknownDep = true;
            } else if (prevDep.mtimeNs !== depSnap.mtimeNs || prevDep.size !== depSnap.size) {
              stable = false;
              break;
            }
          }
        }

        let finalStat = stBefore || stat;
        let finalDeps = depsAfter;
        if (stable && hasUnknownDep) {
          // Verify cold-discovered SCSS partials did not mutate mid-compile before caching
          const stBefore2 = stAfter;
          const depsBefore2 = depsAfter;
          const scssSource2 = readFileWithRetrySync(realFile, 'utf8');
          const res2 = compileScss(scssSource2, realFile, scssOpts);
          const stAfter2 = statBigIntSafe(realFile);
          const depsAfter2 = snapshotScssDeps(res2.dependencies);
          handle.recordScssDeps(logicalFile, res2.dependencies);
          if (internalWatcher) internalWatcher.recordScssDependencies(logicalFile, res2.dependencies);
          css = res2.css;
          dependencies = res2.dependencies;
          if (statsMatch(stBefore2, stAfter2) && scssDepSnapshotsMatch(depsBefore2, depsAfter2)) {
            finalStat = stBefore2;
            finalDeps = depsBefore2;
          } else {
            stable = false;
            finalDeps = depsAfter2;
          }
        }

        const buf = Buffer.from(css, 'utf8');
        const entry = {
          kind: 'scss',
          mtimeNs: finalStat.mtimeNs,
          size: finalStat.size,
          buf,
          etag: makeWeakEtag(buf),
          contentType,
          deps: finalDeps,
        };
        if (stable) {
          setCompileCacheEntry(normReal, entry);
        } else {
          compileCache.delete(normReal);
        }
        broadcastClearError([
          relDisplay,
          ...(Array.isArray(dependencies)
            ? dependencies.map((d) => toPosix(path.relative(rootDir, toLogicalMountPath(d))))
            : []),
        ]);
        sendCachedResponse(req, res, headers, entry);
      } catch (err) {
        compileCache.delete(normReal);
        const frame = formatCodeFrame(err, {
          filePath: realFile,
          displayPath: relDisplay,
          rootDir,
          project: resolvedProjectName,
        });
        if (!silent) process.stderr.write(`\n${frame.formatted}\n\n`);
        broadcastError(frame.structured);
        throw err;
      }
      return;
    }

    if (
      (ext === '.js' || ext === '.mjs') &&
      (!packagesDir || !isPathInside(packagesDir, realFile)) &&
      stat.size <= BigInt(MAX_DEV_STATIC_CACHE_BYTES)
    ) {
      const cached = getValidCompileCacheEntry(normReal, stat, 'js');
      if (cached) {
        cacheHits++;
        sendCachedResponse(req, res, headers, cached);
        return;
      }
      cacheMisses++;
      const stBefore = statBigIntSafe(realFile);
      const jsSource = readFileWithRetrySync(realFile, 'utf8');
      const rw = rewriteDevBarrelSpecifiers(jsSource, logicalFile);
      const stAfter = statBigIntSafe(realFile);
      const buf = Buffer.from(rw.code, 'utf8');
      const stable = statsMatch(stBefore, stAfter);
      const entry = {
        kind: 'js',
        mtimeNs: (stBefore || stat).mtimeNs,
        size: (stBefore || stat).size,
        buf,
        etag: makeWeakEtag(buf),
        contentType,
        deps: [],
        barrelChecks: rw.barrelChecks,
        usedBareImports: rw.usedBareImports,
        workspaceVersion: rw.workspaceVersion,
        configStamp: rw.configStamp,
      };
      if (stable) {
        setCompileCacheEntry(normReal, entry);
      } else {
        compileCache.delete(normReal);
      }
      sendCachedResponse(req, res, headers, entry);
      return;
    }

    if (stat.size <= BigInt(MAX_DEV_STATIC_CACHE_BYTES)) {
      const cached = getValidCompileCacheEntry(normReal, stat, 'static');
      if (cached) {
        cacheHits++;
        sendCachedResponse(req, res, headers, cached);
        return;
      }
      cacheMisses++;
      const stBefore = statBigIntSafe(realFile);
      const buf = readFileWithRetrySync(realFile);
      const stAfter = statBigIntSafe(realFile);
      const stable = statsMatch(stBefore, stAfter);
      const entry = {
        kind: 'static',
        mtimeNs: (stBefore || stat).mtimeNs,
        size: (stBefore || stat).size,
        buf,
        etag: makeWeakEtag(buf),
        contentType,
        deps: [],
      };
      if (stable) {
        setCompileCacheEntry(normReal, entry);
      } else {
        compileCache.delete(normReal);
      }
      sendCachedResponse(req, res, headers, entry);
      return;
    }

    const buf = readFileWithRetrySync(realFile);
    res.writeHead(200, { ...headers, 'Content-Length': buf.length });
    res.end(req.method === 'HEAD' ? undefined : buf);
  }

  const server = http.createServer((req, res) => {
    // DNS rebinding guard: enforce Host allowlist
    if (!isAllowedRequestHost(req, allowedHostnames)) {
      res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('403 Forbidden: Invalid Host header');
      return;
    }

    // Cross-origin & cross-site subresource guard (blocks untrusted Origin & cross-site <script>/fetch exfiltration)
    if (!isAllowedDevRequestOrigin(req, allowedHostnames)) {
      res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('403 Forbidden: Cross-origin dev request blocked');
      return;
    }

    const rawUrl = req.url || '/';

    // RFC 9112 §3.2 (Vite CVE-2025-32395): `#` fragment is invalid in an HTTP request-target
    if (rawUrl.includes('#')) {
      res.writeHead(400, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('400 Bad Request: Invalid request-target');
      return;
    }

    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//') || hasUnsafeRawPath(rawUrl, { allowColon: true })) {
      res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('403 Forbidden: Unsafe path');
      return;
    }

    let urlObj;
    try {
      urlObj = new URL(rawUrl, `http://${formatHostForUrl(host)}`);
    } catch {
      res.writeHead(400, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('400 Bad Request: Malformed URL');
      return;
    }
    const rawPathname = urlObj.pathname;
    let decodedPathname;
    try {
      decodedPathname = decodeURIComponent(rawPathname);
    } catch {
      res.writeHead(400, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('400 Bad Request: Malformed URL encoding');
      return;
    }
    const pathname = path.posix.normalize(decodedPathname);
    if (!pathname.startsWith('/')) {
      res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('403 Forbidden: Unsafe path');
      return;
    }

    // SSE live-reload, CSS hot-swap, and error-overlay endpoint
    if (pathname === '/__nulweld_hmr') {
      if (req.method !== 'GET') {
        res.writeHead(405, { ...SECURITY_HEADERS, Allow: 'GET', 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('405 Method Not Allowed');
        return;
      }
      if (!isAllowedSameOriginHeader(req, allowedHostnames, actualPort)) {
        res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('403 Forbidden: Cross-origin HMR stream blocked');
        return;
      }
      req.socket?.setNoDelay?.(true);
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.flushHeaders?.();
      const removeClient = () => sseClients.delete(res);
      req.on('close', removeClient);
      res.on('close', removeClient);
      res.on('error', removeClient);
      try {
        res.write(': connected\n\n');
        const currentErr = getLatestActiveError();
        if (currentErr) {
          res.write(`event: error\ndata: ${JSON.stringify(currentErr)}\n\n`);
        }
        if (!res.destroyed && !res.writableEnded) {
          sseClients.add(res);
        }
      } catch {
        sseClients.delete(res);
      }
      return;
    }

    // Reverse proxy for /api/*, /__devtools/*, /admin/*, /health/*, /ws/*
    if (proxyBaseUrl && matchesPathPrefix(pathname, FULLSTACK_PROXY_PREFIXES)) {
      proxyRequest(req, res, proxyBaseUrl);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('405 Method Not Allowed');
      return;
    }

    // Dev SSR document proxy: when `--ssr` is active, proxy extensionless HTML page requests to backend SSR
    const acceptHeaderEarly = String(req.headers.accept || '').toLowerCase();
    const secFetchDest = String(req.headers['sec-fetch-dest'] || '').toLowerCase();
    const isNonDocumentDest =
      secFetchDest !== '' && secFetchDest !== 'document' && secFetchDest !== 'iframe';
    const wantsHtmlEarly =
      !isNonDocumentDest &&
      (secFetchDest === 'document' || acceptHeaderEarly.includes('text/html'));
    if (
      ssr &&
      proxyBaseUrl &&
      !startsWithMountPrefix(pathname, '/__npm/') &&
      !startsWithMountPrefix(pathname, '/packages/') &&
      !startsWithMountPrefix(pathname, '/libs/') &&
      !startsWithMountPrefix(pathname, '/vendor/') &&
      path.extname(pathname) === '' &&
      wantsHtmlEarly
    ) {
      proxySsrHtmlRequest(req, res, proxyBaseUrl, () => {
        return { resolveImports: getEffectiveResolveImports(), npmImports: npmInfo.imports };
      });
      return;
    }

    // Strictly forbid colons / encoded colons on all local disk mounts (including /__npm/*)
    if (hasUnsafeRawPath(rawUrl)) {
      res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('403 Forbidden: Unsafe path');
      return;
    }

    let resolved = null;
    let isSpecialMount = false;
    let isLibsMount = false;
    let libsWsState = null;
    let activeMountRoot = appDir;
    let extraCandidates = []; // [{ path, root }] for secondary mount fallback (e.g. rootVendorDir)

    if (startsWithMountPrefix(pathname, '/__npm/')) {
      isSpecialMount = true;
      activeMountRoot = path.join(npmInfo.npmBaseDir, 'node_modules');
      const npmRequestPath = rawPathname.startsWith('/__npm/')
        ? rawPathname
        : '/__npm' + pathname.slice('/__npm'.length);
      resolved = resolveNpmRequest(npmRequestPath, npmInfo.npmBaseDir, npmInfo.packageDirs);
      if (!resolved) {
        res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 Not Found');
        return;
      }
      if (isBlockedDevFilePath(activeMountRoot, resolved)) {
        res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('403 Forbidden');
        return;
      }
    } else if (startsWithMountPrefix(pathname, '/packages/')) {
      isSpecialMount = true;
      const subPath = pathname.slice('/packages'.length);
      const pkgHit = resolveOfficialPackageAsset(packagesDir, subPath, {
        npmBaseDir: npmInfo.npmBaseDir,
        packageDirs: npmInfo.packageDirs,
      });
      activeMountRoot = pkgHit.root;
      resolved = pkgHit.disk;
      if (pkgHit.blocked || resolved === null || isBlockedDevFilePath(activeMountRoot, resolved)) {
        res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('403 Forbidden');
        return;
      }
    } else if (startsWithMountPrefix(pathname, '/libs/')) {
      isSpecialMount = true;
      isLibsMount = true;
      activeMountRoot = libsDir;
      const subPath = pathname.slice('/libs'.length);
      resolved = resolveDecodedPath(libsDir, subPath);
      if (resolved === null || isBlockedDevFilePath(libsDir, resolved)) {
        res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('403 Forbidden');
        return;
      }
      libsWsState = getWorkspaceState();
      if (!isLibsRequestAllowed(resolved, libsWsState)) {
        res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('403 Forbidden');
        return;
      }
    } else if (startsWithMountPrefix(pathname, '/vendor/')) {
      isSpecialMount = true;
      const subPath = pathname.slice('/vendor'.length);
      const appVendorExists = fs.existsSync(appVendorDir);
      const rootVendorExists = fs.existsSync(rootVendorDir);
      const fromApp = resolveDecodedPath(appVendorDir, subPath);
      const fromRoot = resolveDecodedPath(rootVendorDir, subPath);
      if (
        (appVendorExists && fromApp === null) ||
        (rootVendorExists && fromRoot === null) ||
        (fromApp === null && fromRoot === null)
      ) {
        res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('403 Forbidden');
        return;
      }
      if (
        (fromApp && isBlockedDevFilePath(appVendorDir, fromApp)) ||
        (fromRoot && isBlockedDevFilePath(rootVendorDir, fromRoot))
      ) {
        res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('403 Forbidden');
        return;
      }
      const vendorMounts = [];
      if (appVendorExists && fromApp) {
        vendorMounts.push({ path: fromApp, root: appVendorDir });
      }
      if (rootVendorExists && fromRoot && normalizePathKey(rootVendorDir) !== normalizePathKey(appVendorDir)) {
        vendorMounts.push({ path: fromRoot, root: rootVendorDir });
      }
      if (vendorMounts.length > 0) {
        const directHit = vendorMounts.find((m) => fs.existsSync(m.path) && fs.statSync(m.path).isFile());
        if (directHit) {
          resolved = directHit.path;
          activeMountRoot = directHit.root;
        } else {
          resolved = vendorMounts[0].path;
          activeMountRoot = vendorMounts[0].root;
          extraCandidates = vendorMounts.slice(1);
        }
      }
    } else {
      activeMountRoot = appDir;
      resolved = resolveDecodedPath(appDir, pathname);
      if (resolved === null || isBlockedDevFilePath(appDir, resolved)) {
        res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('403 Forbidden');
        return;
      }
      if (libsDir && isPathInside(libsDir, resolved)) {
        isLibsMount = true;
        libsWsState = getWorkspaceState();
        if (!isLibsRequestAllowed(resolved, libsWsState)) {
          res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('403 Forbidden');
          return;
        }
      }
    }

    const fallbackOpts = { isLibsMount, wsState: libsWsState };
    const candidateMounts = resolved ? [{ path: resolved, root: activeMountRoot }, ...extraCandidates] : [];
    const wantsHtml = acceptHeaderEarly.includes('text/html') && secFetchDest !== 'script';
    try {
      for (const cand of candidateMounts) {
        if (fs.existsSync(cand.path)) {
          const stat = fs.statSync(cand.path);
          if (stat.isFile()) {
            sendFile(req, res, cand.path, cand.root);
            return;
          }
          if (stat.isDirectory()) {
            const hasJsBarrel =
              !wantsHtml &&
              BARREL_PROBE_EXTS.some((ext) => {
                const bCheck = validateFallbackCandidate(
                  cand.root,
                  path.join(cand.path, 'index' + ext),
                  fallbackOpts,
                );
                return bCheck.status === 'ok' || bCheck.status === 'forbidden';
              });
            if (wantsHtml || !hasJsBarrel) {
              const check = validateFallbackCandidate(cand.root, path.join(cand.path, 'index.html'), fallbackOpts);
              if (check.status === 'forbidden') {
                res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('403 Forbidden');
                return;
              }
              if (check.status === 'ok' && (wantsHtml || secFetchDest !== 'script')) {
                sendFile(req, res, check.path, cand.root);
                return;
              }
            }
          }
        }
      }

      if (resolved && resolved.endsWith('.js')) {
        for (const cand of candidateMounts) {
          const stem = cand.path.slice(0, -3);
          for (const ext of ['.tsx', '.ts']) {
            const check = validateFallbackCandidate(cand.root, stem + ext, fallbackOpts);
            if (check.status === 'forbidden') {
              res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
              res.end('403 Forbidden');
              return;
            }
            if (check.status === 'ok') {
              sendFile(req, res, check.path, cand.root);
              return;
            }
          }
        }
      }

      if (resolved && resolved.endsWith('.css')) {
        for (const cand of candidateMounts) {
          const scssCandidate = cand.path.slice(0, -4) + '.scss';
          if (!isScssPartialPath(scssCandidate)) {
            const check = validateFallbackCandidate(cand.root, scssCandidate, fallbackOpts);
            if (check.status === 'forbidden') {
              res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
              res.end('403 Forbidden');
              return;
            }
            if (check.status === 'ok') {
              sendFile(req, res, check.path, cand.root);
              return;
            }
          }
        }
      }

      const pathnameForExt = pathname.endsWith('/') && pathname.length > 1 ? pathname.slice(0, -1) : pathname;
      const pathnameExt = path.posix.extname(pathnameForExt).toLowerCase();
      if (resolved && !KNOWN_FILE_EXTENSIONS.has(pathnameExt) && !wantsHtml) {
        for (const cand of candidateMounts) {
          if (!pathname.endsWith('/')) {
            for (const ext of ['.tsx', '.ts', '.js', '.mjs']) {
              const check = validateFallbackCandidate(cand.root, cand.path + ext, fallbackOpts);
              if (check.status === 'forbidden') {
                res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('403 Forbidden');
                return;
              }
              if (check.status === 'ok') {
                sendFile(req, res, check.path, cand.root);
                return;
              }
            }
          }
          // Directory barrel fallback (e.g. `/libs/ui/components` -> `/libs/ui/components/index.ts`
          // or relative `./components` -> `/components/index.tsx`), preserving strict containment.
          // Redirect non-trailing-slash directory requests to the canonical barrel file URL so
          // browser ES module relative imports (`./rf-button.tsx`) resolve against the directory.
          let isDir = false;
          try {
            isDir = fs.existsSync(cand.path) && fs.statSync(cand.path).isDirectory();
          } catch {
            isDir = false;
          }
          if (isDir) {
            for (const ext of ['.tsx', '.ts', '.js', '.mjs']) {
              const check = validateFallbackCandidate(
                cand.root,
                path.join(cand.path, 'index' + ext),
                fallbackOpts,
              );
              if (check.status === 'forbidden') {
                res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('403 Forbidden');
                return;
              }
              if (check.status === 'ok') {
                if (!pathname.endsWith('/')) {
                  const rawWebTarget =
                    webPathForDiskFile(check.path) || `${pathname.replace(/\/+$/, '')}/index${ext}`;
                  const safeLoc =
                    '/' +
                    rawWebTarget
                      .replace(/^\/+/, '')
                      .split('/')
                      .map((seg) => encodeURIComponent(seg))
                      .join('/');
                  const rawSearch = urlObj.search || '';
                  const querySuffix = /[\r\n]/.test(rawSearch) ? '' : rawSearch;
                  res.writeHead(302, {
                    ...SECURITY_HEADERS,
                    Location: `${safeLoc}${querySuffix}`,
                    'Cache-Control': 'no-store',
                  });
                  res.end();
                  return;
                }
                sendFile(req, res, check.path, cand.root);
                return;
              }
            }
          }
        }
      }

      if (!isSpecialMount && path.extname(pathname) === '') {
        const spaCheck = validateFallbackCandidate(appDir, path.join(appDir, 'index.html'));
        if (spaCheck.status === 'forbidden') {
          res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('403 Forbidden');
          return;
        }
        if (spaCheck.status === 'ok') {
          sendFile(req, res, spaCheck.path, appDir);
          return;
        }
      }

      res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
    } catch (err) {
      const msg = String(err?.message || err);
      const status = /traversal|escapes|outside|forbidden/i.test(msg) ? 403 : 500;
      res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`${status} ${status === 403 ? 'Forbidden' : 'Internal Server Error'}: ${msg}`);
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const onPreUpgradeError = () => {
      try { socket.destroy(); } catch {}
    };
    socket.on('error', onPreUpgradeError);

    const rejectUpgrade = (statusLine) => {
      if (!socket.destroyed && socket.writable) {
        try {
          socket.write(`${statusLine}\r\nConnection: close\r\n\r\n`);
        } catch {}
      }
      if (!socket.destroyed) socket.destroy();
    };

    if (!isAllowedRequestHost(req, allowedHostnames)) {
      rejectUpgrade('HTTP/1.1 403 Forbidden');
      return;
    }
    if (!isAllowedSameOriginHeader(req, allowedHostnames, actualPort)) {
      rejectUpgrade('HTTP/1.1 403 Forbidden');
      return;
    }
    if (typeof req.url === 'string' && req.url.includes('#')) {
      rejectUpgrade('HTTP/1.1 400 Bad Request');
      return;
    }
    if (!proxyBaseUrl) {
      rejectUpgrade('HTTP/1.1 404 Not Found');
      return;
    }
    proxyWebSocketUpgrade(req, socket, head, proxyBaseUrl, activeWsSockets, onPreUpgradeError);
  });

  try {
    await new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      server.once('error', onError);
      server.listen(validatedPort, host, () => {
        server.off('error', onError);
        const listeningAddr = server.address();
        actualPort = typeof listeningAddr === 'object' && listeningAddr ? listeningAddr.port : validatedPort;
        resolve();
      });
    });
  } catch (err) {
    cleanupBackgroundResources();
    if (apiServer) await apiServer.close();
    throw err;
  }

  const connectHost = normalizeConnectHost(host);
  const url = `http://${formatHostForUrl(connectHost)}:${actualPort}`;

  const handle = {
    server,
    url,
    port: actualPort,
    host,
    appDir,
    packagesDir,
    libsDir,
    projectName: resolvedProjectName,
    ssr: Boolean(ssr),
    apiServer,
    backendRef: apiServer,
    apiUrl: apiServer ? apiServer.url : null,
    apiPort: apiServer ? apiServer.port : null,
    npmInfo,
    broadcastReload,
    broadcastCss,
    broadcastError,
    broadcastClearError,
    hasActiveErrors: () => activeErrors.size > 0,
    getClientCount: () => sseClients.size,
    getScssDepMap: () => scssDepMap,
    getEffectiveResolveImports,
    webPathForDiskFile,
    recordScssDeps,
    invalidateFile,
    primeCompiledCache,
    refreshWorkspace,
    getCacheStats: () => ({
      size: compileCache.size,
      hits: cacheHits,
      misses: cacheMisses,
      notModified: notModifiedCount,
    }),
    setVerbose: (next) => {
      devLogger.setVerbose(next);
      apiServer?.setVerbose?.(next);
    },
    watcher: null,
    close: async () => {
      cleanupBackgroundResources();
      await new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      });
      if (apiServer) {
        await apiServer.close();
      }
    },
  };

  if (!managedWatch) {
    internalWatcher = createWorkspaceWatcher({
      workspaceRoot: rootDir,
      frontends: [handle],
      backends: apiServer ? [apiServer] : [],
      logger: devLogger,
      prefixer: sharedPrefixer,
      silent,
      verbose,
    }).start();
    handle.watcher = internalWatcher;
  }

  if (!silent && !managedWatch) {
    const c = createStyler();
    const modeTag = ssr ? 'ssr' : 'spa';
    const cardLines = [
      '',
      `  ${c.dim('Frontend')}`,
      `   ${c.cyan(GLYPHS.arrow)} ${c.bold(resolvedProjectName.padEnd(11))} ${c.url(`${url}/`)}   ${c.dim(`(${modeTag}${effectiveProxy ? ` · proxy -> ${apiServer ? apiServer.projectName : effectiveProxy}` : ''})`)}`,
    ];
    if (apiServer) {
      cardLines.push(
        '',
        `  ${c.dim('Backend')}`,
        `   ${c.magenta(GLYPHS.arrow)} ${c.bold(apiServer.projectName.padEnd(11))} ${c.url(`${apiServer.url}/`)}   ${c.dim('(/api · /__devtools · /admin · /ws)')}`,
      );
    }
    const stats = internalWatcher?.getStats?.();
    cardLines.push(
      '',
      `  ${c.dim('Compilers'.padEnd(11))} ${c.white('.tsx / .ts -> ESM · .scss -> CSS')} ${c.dim('(zero-dep)')}`,
    );
    if (npmCount > 0) {
      cardLines.push(
        `  ${c.dim('npm ESM'.padEnd(11))} ${c.white(`${npmCount} consumer package${npmCount === 1 ? '' : 's'}`)} ${c.dim('via /__npm/*')}`,
      );
    }
    cardLines.push(
      `  ${c.dim('Watcher'.padEnd(11))} ${c.green('graph-aware SSE HMR + CSS hot-swap')}${stats?.projectCount ? c.dim(` (${stats.projectCount} workspace projects)`) : ''}`,
      '',
    );

    console.log(
      '\n' +
        formatCard({
          title: `NULWELD v${getNulweldVersion()}`,
          subtitle: 'dev',
          lines: cardLines,
        }) +
        '\n',
    );
    for (const w of npmInfo.warnings) {
      devLogger.warn(w, 'npm-resolver');
    }
  }

  return handle;
}
