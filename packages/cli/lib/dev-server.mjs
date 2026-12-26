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
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  CLI_PACKAGES_DIR,
  FULLSTACK_PROXY_PREFIXES,
  MIME_TYPES,
  SECURITY_HEADERS,
  SERVER_WATCH_EXTENSIONS,
  WATCHED_EXTENSIONS,
  WS_PROXY_PREFIXES,
} from './constants.mjs';
import {
  formatHostForUrl,
  hasUnsafeRawPath,
  isPathInside,
  isScssPartialPath,
  loadConsumerNpm,
  parsePortOption,
  readNulweldConfig,
  resolveSafePath,
  resolveWorkspacePackageFile,
  shouldIgnoreWatchPath,
  toPosix,
  validateSafeDiskPath,
  findWorkspaceRoot,
  walkFiles,
} from './utils.mjs';
import { transformDevHtml } from './html.mjs';
import { findOwningProject, isBrowserAccessibleLibFile, loadWorkspace } from './workspace.mjs';
import { buildProjectGraph } from './graph.mjs';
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
import { compileTsx, compileTs } from '../tsx-compiler.mjs';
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
  const connectHost = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
  return new Promise((resolve, reject) => {
    let retryTimer = null;
    function attempt() {
      if (isExited()) {
        reject(new Error(`Backend server process exited before listening on ${formatHostForUrl(connectHost)}:${port}`));
        return;
      }
      const sock = net.connect({ host: connectHost, port });
      let settled = false;
      sock.once('connect', () => {
        settled = true;
        if (retryTimer) clearTimeout(retryTimer);
        sock.destroy();
        resolve(true);
      });
      sock.once('error', () => {
        sock.destroy();
        if (settled) return;
        if (Date.now() >= deadline) {
          reject(new Error(`Timed out waiting for backend server on ${formatHostForUrl(connectHost)}:${port}`));
          return;
        }
        retryTimer = setTimeout(attempt, 40);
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

function normalizePathKey(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const CONFIG_MANIFEST_NAMES = new Set(['nulweld.json', 'project.json']);
const CODE_OR_ASSET_REGRAPH_EXTS = new Set(['.tsx', '.ts', '.mts', '.jsx', '.js', '.mjs', '.html', '.htm', '.scss', '.css']);
const STYLE_EXTS = new Set(['.css', '.scss']);
const SSR_RESTART_EXTENSIONS = new Set(['.tsx', '.ts', '.mts', '.jsx', '.js', '.mjs', '.html', '.htm']);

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
        if (!closed && !restartInFlight && code && code !== 0 && typeof onCrash === 'function') {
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
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        resolve();
      };
      const killTimer = setTimeout(() => {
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
      }, 2000);
      killTimer.unref();
      proc.once('exit', finish);
      proc.once('close', finish);
      try {
        if (process.platform === 'win32' && proc.pid) {
          const tk = spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
          tk.on('error', () => {
            try { proc.kill('SIGTERM'); } catch { finish(); }
          });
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
      let lastRes = await runRestartOnce(reason, shouldWait);
      while (!closed && pendingRestart) {
        const next = pendingRestart;
        pendingRestart = null;
        lastRes = await runRestartOnce(next.reason, next.waitForReady);
      }
      return lastRes;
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
          }, 120);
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

  const url = `http://${formatHostForUrl(host)}:${resolvedPort}`;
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
  if (hasUnsafeRawPath(rawUrl)) {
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

function proxyRequest(req, res, baseProxyUrl) {
  const targetUrl = buildSafeProxyUrl(req.url || '/', baseProxyUrl);
  if (!targetUrl) {
    res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden: Unsafe proxy path');
    return;
  }

  const transport = targetUrl.protocol === 'https:' ? https : http;
  const origHost = req.headers.host || '';
  const headers = { ...req.headers };
  delete headers['x-forwarded-host'];
  delete headers['x-forwarded-proto'];
  headers.host = targetUrl.host;
  if (origHost) {
    headers['x-forwarded-host'] = origHost;
  }
  headers['x-forwarded-proto'] = 'http';
  const upstream = transport.request(
    targetUrl,
    { method: req.method, headers },
    (upRes) => {
      const outHeaders = { ...upRes.headers };
      const existingLower = new Set(Object.keys(outHeaders).map((k) => k.toLowerCase()));
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
        if (!existingLower.has(k.toLowerCase())) {
          outHeaders[k] = v;
        }
      }
      res.writeHead(upRes.statusCode || 502, outHeaders);
      upRes.pipe(res);
    },
  );

  upstream.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    }
    if (!res.writableEnded) {
      res.end(`Proxy error: ${err.message}`);
    }
  });

  res.on('close', () => {
    if (!res.writableEnded) {
      upstream.destroy();
    }
  });

  req.pipe(upstream);
}

/**
 * Raw TCP/TLS WebSocket Upgrade proxy for `/ws/*` paths with strict path-traversal,
 * origin-pinning, and CRLF header sanitization.
 */
function proxyWebSocketUpgrade(req, socket, head, baseProxyUrl, activeSockets) {
  const rawUrl = req.url || '/';
  const targetUrl = buildSafeProxyUrl(rawUrl, baseProxyUrl);
  if (!targetUrl) {
    try {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    } catch {}
    socket.destroy();
    return;
  }

  if (!matchesPathPrefix(targetUrl.pathname, WS_PROXY_PREFIXES)) {
    try {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    } catch {}
    socket.destroy();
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
  upstream.once('data', () => {
    responseStarted = true;
  });

  const cleanup = () => {
    activeSockets.delete(socket);
    activeSockets.delete(upstream);
    if (!socket.destroyed) socket.destroy();
    if (!upstream.destroyed) upstream.destroy();
  };

  socket.on('error', cleanup);
  socket.on('close', cleanup);
  upstream.on('error', () => {
    if (!responseStarted && !socket.destroyed) {
      try {
        socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      } catch {}
    }
    cleanup();
  });
  upstream.on('close', cleanup);

  const onConnect = () => {
    const reqPath = `${targetUrl.pathname}${targetUrl.search}`;
    const lines = [`${req.method || 'GET'} ${reqPath} HTTP/1.1`];
    const rawHeaders = Array.isArray(req.rawHeaders) ? req.rawHeaders : [];
    let hasHost = false;
    const origHost = typeof req.headers.host === 'string' ? req.headers.host : '';

    for (let i = 0; i < rawHeaders.length; i += 2) {
      const name = String(rawHeaders[i] ?? '');
      const val = String(rawHeaders[i + 1] ?? '');
      if (/[\r\n]/.test(name) || /[\r\n]/.test(val) || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) continue;
      const lower = name.toLowerCase();
      if (lower === 'x-forwarded-host' || lower === 'x-forwarded-proto') continue;
      if (lower === 'host') {
        lines.push(`Host: ${targetUrl.host}`);
        hasHost = true;
      } else {
        lines.push(`${name}: ${val}`);
      }
    }
    if (!hasHost) {
      lines.push(`Host: ${targetUrl.host}`);
    }
    if (origHost && !/[\r\n]/.test(origHost)) {
      lines.push(`X-Forwarded-Host: ${origHost}`);
    }
    lines.push('X-Forwarded-Proto: http');
    lines.push('', '');

    upstream.write(lines.join('\r\n'));
    if (head && head.length > 0) {
      upstream.write(head);
    }
    upstream.pipe(socket);
    socket.pipe(upstream);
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

  const client = upstreamUrl.protocol === 'https:' ? https : http;
  const fwdHeaders = { ...req.headers };
  const origHost = req.headers.host;
  delete fwdHeaders['x-forwarded-host'];
  delete fwdHeaders['x-forwarded-proto'];
  fwdHeaders.host = upstreamUrl.host;
  if (origHost) {
    fwdHeaders['x-forwarded-host'] = origHost;
  }
  fwdHeaders['x-forwarded-proto'] = 'http';
  delete fwdHeaders['accept-encoding'];

  let totalBytes = 0;
  let aborted = false;

  const sendGatewayError = (message) => {
    if (aborted) return;
    aborted = true;
    if (!res.headersSent) {
      res.writeHead(502, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    }
    if (!res.writableEnded) {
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
      const contentType = String(proxyRes.headers['content-type'] || '');
      const status = proxyRes.statusCode || 200;
      const chunks = [];

      proxyRes.on('error', (err) => {
        sendGatewayError(`502 Bad Gateway (dev SSR proxy response failed: ${err.message})`);
      });

      proxyRes.on('data', (c) => {
        if (aborted) return;
        totalBytes += c.length;
        if (totalBytes > MAX_SSR_PROXY_BYTES) {
          proxyReq.destroy();
          proxyRes.destroy();
          sendGatewayError('502 Bad Gateway (dev SSR HTML response exceeded size limit)');
          return;
        }
        chunks.push(c);
      });

      proxyRes.on('end', () => {
        if (aborted || res.writableEnded) return;
        const rawBuf = Buffer.concat(chunks);
        const outHeaders = {};
        const existingLower = new Set();
        for (const [k, v] of Object.entries(proxyRes.headers)) {
          const lower = k.toLowerCase();
          if (lower === 'content-length' || lower === 'transfer-encoding' || lower === 'cache-control') {
            continue;
          }
          outHeaders[k] = v;
          existingLower.add(lower);
        }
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

  proxyReq.on('error', (err) => {
    sendGatewayError(`502 Bad Gateway (dev SSR proxy to ${targetBaseUrl.origin} failed: ${err.message})`);
  });

  res.on('close', () => {
    if (!res.writableEnded) {
      aborted = true;
      proxyReq.destroy();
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
  debounceMs = 75,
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

  let workspace = null;
  let graph = null;
  let closed = false;
  let debounceTimer = null;
  let processChain = Promise.resolve();
  let reloadCount = 0;
  let lastChanged = null;
  const watchers = [];
  const pendingFiles = new Set();
  // Map<normalizedPartialAbsPath, Set<entryAbsPath>>
  const scssPartialMap = new Map();

  function refreshGraph() {
    try {
      const ws = loadWorkspace(rootDir, { rootDir });
      workspace = ws;
      graph = ws?.isWorkspace ? buildProjectGraph(ws) : null;
      if (typeof onGraphRefresh === 'function') {
        onGraphRefresh({ workspace, graph });
      }
    } catch {
      // Keep previous graph if JSON is temporarily mid-write
    }
    return { workspace, graph };
  }

  function recordScssDependencies(entryAbs, deps) {
    if (!entryAbs || !Array.isArray(deps)) return;
    const normEntry = path.resolve(entryAbs);
    for (const dep of deps) {
      if (!dep) continue;
      const key = normalizePathKey(dep);
      if (!scssPartialMap.has(key)) {
        scssPartialMap.set(key, new Set());
      }
      scssPartialMap.get(key).add(normEntry);
    }
  }

  function primeScssDependencyMap() {
    for (const fe of frontends) {
      if (!fe?.appDir || !fs.existsSync(fe.appDir)) continue;
      const files = walkFiles(fe.appDir, new Set(['.git', 'node_modules', 'dist', '.nulweld']));
      for (const file of files) {
        if (path.extname(file).toLowerCase() !== '.scss' || isScssPartialPath(file)) continue;
        try {
          const src = fs.readFileSync(file, 'utf8');
          const { dependencies } = compileScss(src, file, { rootDir: fe.appDir });
          recordScssDependencies(file, dependencies);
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
    if (!isScssPartialPath(absFile)) {
      return [absFile];
    }
    const entries = new Set();
    const key = normalizePathKey(absFile);
    const mapped = scssPartialMap.get(key);
    if (mapped) {
      for (const e of mapped) {
        if (fs.existsSync(e)) entries.add(e);
      }
    }
    // Check live per-frontend maps too
    for (const fe of affectedFrontends) {
      const feMap = typeof fe.getScssDepMap === 'function' ? fe.getScssDepMap() : null;
      const feMapped = feMap?.get(key);
      if (feMapped) {
        for (const e of feMapped) {
          if (fs.existsSync(e)) entries.add(e);
        }
      }
    }
    // Fallback: compile top-level .scss files in owning frontend appDir
    if (entries.size === 0) {
      for (const fe of affectedFrontends) {
        if (!fe.appDir || !isPathInside(fe.appDir, absFile)) continue;
        for (const f of walkFiles(fe.appDir, new Set(['.git', 'node_modules', 'dist', '.nulweld']))) {
          if (path.extname(f).toLowerCase() === '.scss' && !isScssPartialPath(f)) {
            entries.add(f);
          }
        }
      }
    }
    return [...entries];
  }

  function validateChangedFiles(absFiles, affectedFrontends) {
    // Map<frontend, Set<webCssPath>>
    const cssTargetsByFrontend = new Map();
    const validatedRelFiles = new Set();
    for (const fe of affectedFrontends) {
      cssTargetsByFrontend.set(fe, new Set());
    }

    for (const absFile of absFiles) {
      if (!fs.existsSync(absFile)) continue;
      let stat;
      try {
        stat = fs.statSync(absFile);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;

      const ext = path.extname(absFile).toLowerCase();
      const relDisplay = toPosix(path.relative(rootDir, absFile));
      const owner = workspace?.isWorkspace ? findOwningProject(workspace, absFile) : null;
      const ownerName = owner?.name || affectedFrontends.find((fe) => isPathInside(fe.appDir, absFile))?.projectName || null;

      // 1. SCSS compilation check & partial tracking
      if (ext === '.scss') {
        const entries = findScssEntriesForFile(absFile, affectedFrontends);
        for (const entryPath of entries) {
          const entryFe = affectedFrontends.find((fe) => isPathInside(fe.appDir, entryPath));
          const compileRoot = entryFe?.appDir || path.dirname(entryPath);
          try {
            const raw = fs.readFileSync(entryPath, 'utf8');
            const { dependencies } = compileScss(raw, entryPath, { rootDir: compileRoot });
            recordScssDependencies(entryPath, dependencies);
            validatedRelFiles.add(relDisplay);
            validatedRelFiles.add(toPosix(path.relative(rootDir, entryPath)));
            for (const fe of affectedFrontends) {
              const wp = typeof fe.webPathForDiskFile === 'function' ? fe.webPathForDiskFile(entryPath) : null;
              if (wp) cssTargetsByFrontend.get(fe)?.add(wp);
            }
          } catch (err) {
            const fallbackFile = isScssPartialPath(absFile) ? absFile : entryPath;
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

      // 2. Browser/isomorphic TSX/JSX/TS/MTS compile-on-save check
      const isNodeOnly = owner?.runtime === 'node';
      if (!isNodeOnly && (ext === '.tsx' || ext === '.jsx' || ext === '.ts' || ext === '.mts')) {
        // Skip test/spec and .d.ts files
        if (absFile.endsWith('.d.ts') || absFile.endsWith('.d.mts') || /\.(?:test|spec)\.(?:ts|tsx|mts|js|mjs)$/i.test(absFile)) {
          continue;
        }
        try {
          const raw = fs.readFileSync(absFile, 'utf8');
          if (ext === '.tsx' || ext === '.jsx') {
            compileTsx(raw, absFile);
          } else {
            compileTs(raw, absFile);
          }
          validatedRelFiles.add(relDisplay);
        } catch (err) {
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

  async function processFileBatch(absFiles) {
    if (closed || absFiles.length === 0) return;
    const startedAt = Date.now();

    // Refresh workspace dependency graph when manifests or source files change so newly added imports propagate live
    const shouldRefreshGraph = absFiles.some((f) => {
      const base = path.basename(f).toLowerCase();
      const ext = path.extname(f).toLowerCase();
      return CONFIG_MANIFEST_NAMES.has(base) || CODE_OR_ASSET_REGRAPH_EXTS.has(ext);
    });
    if (shouldRefreshGraph && workspace?.isWorkspace) {
      refreshGraph();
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

    // Compile-on-save validation before restarting/reloading
    const validation = validateChangedFiles(absFiles, impact.affectedFrontends);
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
            if (!silent) {
              process.stdout.write(
                `${pref.formatLine(beName, `${c.green(GLYPHS.ok)} ready ${c.dim(`in ${formatDuration(res?.durationMs || 0)}`)}`)}\n`,
              );
            }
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

  function scheduleChange(absPath) {
    if (closed || !absPath) return;
    pendingFiles.add(path.resolve(absPath));
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      const batch = [...pendingFiles];
      pendingFiles.clear();
      processChain = processChain.then(() => processFileBatch(batch)).catch(() => {});
    }, debounceMs);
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

    // Watch root `nulweld.json` for import map / workspace changes
    const rootCfg = path.join(rootDir, 'nulweld.json');
    if (fs.existsSync(rootCfg)) {
      try {
        const w = fs.watch(rootCfg, () => {
          if (closed) return;
          scheduleChange(rootCfg);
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
    pendingFiles.clear();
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
      const resolved = files.map((f) => path.resolve(rootDir, f));
      processChain = processChain.then(() => processFileBatch(resolved)).catch(() => {});
      return processChain;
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
  const packagesDir = fs.existsSync(path.join(appDir, 'packages'))
    ? path.join(appDir, 'packages')
    : fs.existsSync(path.join(rootDir, 'packages'))
      ? path.join(rootDir, 'packages')
      : CLI_PACKAGES_DIR;
  const libsDir = workspace?.libsDir || path.join(rootDir, 'libs');

  const appVendorDir = path.join(appDir, 'vendor');
  const rootVendorDir = path.join(rootDir, 'vendor');

  const detectedProject = workspace?.isWorkspace ? findOwningProject(workspace, appDir) : null;
  const resolvedProjectName = projectName || detectedProject?.name || path.basename(appDir) || 'web';

  const sharedPrefixer = prefixer || createProjectPrefixer();
  sharedPrefixer.register(resolvedProjectName);
  const devLogger = createCliLogger({ silent: silent || managedWatch, verbose });

  function getWorkspaceState() {
    if (!workspace?.isWorkspace && !workspaceLoadFailed) {
      return { workspace, failed: false };
    }
    try {
      const fresh = loadWorkspace(appDir, { rootDir });
      workspace = fresh;
      workspaceLoadFailed = false;
      return { workspace: fresh, failed: false };
    } catch {
      workspaceLoadFailed = true;
      return { workspace: null, failed: true };
    }
  }

  function isLibsRequestAllowed(candidatePath, wsState = getWorkspaceState()) {
    if (wsState.failed) return false;
    if (wsState.workspace?.isWorkspace && !isBrowserAccessibleLibFile(wsState.workspace, candidatePath)) {
      return false;
    }
    return true;
  }

  function getEffectiveResolveImports() {
    const { config } = readNulweldConfig(appDir, rootDir);
    const { workspace: activeWs } = getWorkspaceState();
    const libImports = activeWs?.browserLibImports || {};
    return { ...libImports, ...(config?.imports || {}) };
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
    const detectedApiProj = workspace?.isWorkspace ? findOwningProject(workspace, path.resolve(process.cwd(), api)) : null;
    const resolvedApiName = apiProjectName || detectedApiProj?.name || path.basename(path.dirname(path.resolve(process.cwd(), api))) || 'api';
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

  const sseClients = new Set();
  const activeErrors = new Map(); // normalizedFileKey -> structuredError
  const scssDepMap = new Map();

  function getLatestActiveError() {
    let latest = null;
    for (const val of activeErrors.values()) latest = val;
    return latest;
  }

  function writeSseEvent(eventName, payload) {
    const chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(chunk);
      } catch {
        sseClients.delete(client);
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

  function recordScssDeps(entryAbs, deps) {
    if (!entryAbs || !Array.isArray(deps)) return;
    const normEntry = path.resolve(entryAbs);
    for (const dep of deps) {
      if (!dep) continue;
      const key = normalizePathKey(dep);
      if (!scssDepMap.has(key)) scssDepMap.set(key, new Set());
      scssDepMap.get(key).add(normEntry);
    }
  }

  function webPathForDiskFile(absPath) {
    const resolved = path.resolve(absPath);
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
    for (const client of sseClients) {
      try {
        client.write(': ping\n\n');
      } catch {
        sseClients.delete(client);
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
    if (fs.existsSync(safe)) {
      let stat;
      try {
        stat = fs.statSync(safe);
      } catch {
        return { status: 'missing', path: null };
      }
      if (stat.isFile()) {
        if (isLibsMount && !isLibsRequestAllowed(safe, wsState || getWorkspaceState())) {
          return { status: 'forbidden', path: null };
        }
        return { status: 'ok', path: safe };
      }
    }
    return { status: 'missing', path: null };
  }

  function sendFile(req, res, filePath, mountRoot) {
    let realRoot;
    let realFile;
    try {
      realRoot = fs.realpathSync(path.resolve(mountRoot));
      realFile = fs.realpathSync(path.resolve(filePath));
    } catch {
      throw new Error('Forbidden: unable to resolve file safely inside root');
    }
    if (!isPathInside(realRoot, realFile)) {
      throw new Error('Forbidden: symlink escapes root directory');
    }
    const stat = fs.statSync(realFile);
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
      const rawHtml = fs.readFileSync(realFile, 'utf8');
      const html = transformDevHtml(rawHtml, getEffectiveResolveImports(), npmInfo.imports);
      const buf = Buffer.from(html, 'utf8');
      res.writeHead(200, { ...headers, 'Content-Length': buf.length });
      res.end(req.method === 'HEAD' ? undefined : buf);
      return;
    }

    if (ext === '.tsx' || ext === '.jsx') {
      const tsxSource = fs.readFileSync(realFile, 'utf8');
      const relDisplay = toPosix(path.relative(rootDir, realFile));
      try {
        const compiled = compileTsx(tsxSource, realFile);
        broadcastClearError([relDisplay]);
        const buf = Buffer.from(compiled, 'utf8');
        res.writeHead(200, { ...headers, 'Content-Length': buf.length });
        res.end(req.method === 'HEAD' ? undefined : buf);
      } catch (err) {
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
      const tsSource = fs.readFileSync(realFile, 'utf8');
      const relDisplay = toPosix(path.relative(rootDir, realFile));
      try {
        const compiled = compileTs(tsSource, realFile);
        broadcastClearError([relDisplay]);
        const buf = Buffer.from(compiled, 'utf8');
        res.writeHead(200, { ...headers, 'Content-Length': buf.length });
        res.end(req.method === 'HEAD' ? undefined : buf);
      } catch (err) {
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
      const scssSource = fs.readFileSync(realFile, 'utf8');
      const relDisplay = toPosix(path.relative(rootDir, realFile));
      try {
        const { css, dependencies } = compileScss(scssSource, realFile, { rootDir: realRoot });
        handle.recordScssDeps(realFile, dependencies);
        if (internalWatcher) internalWatcher.recordScssDependencies(realFile, dependencies);
        broadcastClearError([
          relDisplay,
          ...(Array.isArray(dependencies) ? dependencies.map((d) => toPosix(path.relative(rootDir, d))) : []),
        ]);
        const buf = Buffer.from(css, 'utf8');
        res.writeHead(200, { ...headers, 'Content-Length': buf.length });
        res.end(req.method === 'HEAD' ? undefined : buf);
      } catch (err) {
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

    const buf = fs.readFileSync(realFile);
    res.writeHead(200, { ...headers, 'Content-Length': buf.length });
    res.end(req.method === 'HEAD' ? undefined : buf);
  }

  const server = http.createServer((req, res) => {
    const rawUrl = req.url || '/';

    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//') || hasUnsafeRawPath(rawUrl)) {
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
    const pathname = urlObj.pathname;

    // SSE live-reload, CSS hot-swap, and error-overlay endpoint
    if (pathname === '/__nulweld_hmr') {
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      const currentErr = getLatestActiveError();
      if (currentErr) {
        res.write(`event: error\ndata: ${JSON.stringify(currentErr)}\n\n`);
      }
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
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
      !pathname.startsWith('/__npm/') &&
      !pathname.startsWith('/packages/') &&
      !pathname.startsWith('/libs/') &&
      !pathname.startsWith('/vendor/') &&
      path.extname(pathname) === '' &&
      wantsHtmlEarly
    ) {
      proxySsrHtmlRequest(req, res, proxyBaseUrl, () => {
        return { resolveImports: getEffectiveResolveImports(), npmImports: npmInfo.imports };
      });
      return;
    }

    let resolved = null;
    let isSpecialMount = false;
    let isLibsMount = false;
    let libsWsState = null;
    let activeMountRoot = appDir;

    if (pathname.startsWith('/__npm/')) {
      isSpecialMount = true;
      activeMountRoot = path.join(npmInfo.npmBaseDir, 'node_modules');
      resolved = resolveNpmRequest(pathname, npmInfo.npmBaseDir, npmInfo.packageDirs);
      if (!resolved) {
        res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 Not Found');
        return;
      }
    } else if (pathname.startsWith('/packages/')) {
      isSpecialMount = true;
      activeMountRoot = packagesDir;
      const subPath = pathname.slice('/packages'.length);
      resolved = resolveSafePath(packagesDir, subPath);
      if (resolved === null) {
        res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('403 Forbidden');
        return;
      }
    } else if (pathname.startsWith('/libs/')) {
      isSpecialMount = true;
      isLibsMount = true;
      activeMountRoot = libsDir;
      const subPath = pathname.slice('/libs'.length);
      resolved = resolveSafePath(libsDir, subPath);
      if (resolved === null) {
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
    } else if (pathname.startsWith('/vendor/')) {
      isSpecialMount = true;
      const subPath = pathname.slice('/vendor'.length);
      const fromApp = resolveSafePath(appVendorDir, subPath);
      const fromRoot = resolveSafePath(rootVendorDir, subPath);
      if (fromApp === null && fromRoot === null) {
        res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('403 Forbidden');
        return;
      }
      if (fromApp && fs.existsSync(fromApp) && fs.statSync(fromApp).isFile()) {
        resolved = fromApp;
        activeMountRoot = appVendorDir;
      } else if (fromRoot && fs.existsSync(fromRoot) && fs.statSync(fromRoot).isFile()) {
        resolved = fromRoot;
        activeMountRoot = rootVendorDir;
      }
    } else {
      activeMountRoot = appDir;
      resolved = resolveSafePath(appDir, pathname);
      if (resolved === null) {
        res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('403 Forbidden');
        return;
      }
    }

    const fallbackOpts = { isLibsMount, wsState: libsWsState };
    try {
      if (resolved && fs.existsSync(resolved)) {
        const stat = fs.statSync(resolved);
        if (stat.isFile()) {
          sendFile(req, res, resolved, activeMountRoot);
          return;
        }
        if (stat.isDirectory()) {
          const check = validateFallbackCandidate(activeMountRoot, path.join(resolved, 'index.html'), fallbackOpts);
          if (check.status === 'forbidden') {
            res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('403 Forbidden');
            return;
          }
          if (check.status === 'ok') {
            sendFile(req, res, check.path, activeMountRoot);
            return;
          }
        }
      }

      if (resolved && resolved.endsWith('.js')) {
        const stem = resolved.slice(0, -3);
        for (const ext of ['.tsx', '.ts']) {
          const check = validateFallbackCandidate(activeMountRoot, stem + ext, fallbackOpts);
          if (check.status === 'forbidden') {
            res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('403 Forbidden');
            return;
          }
          if (check.status === 'ok') {
            sendFile(req, res, check.path, activeMountRoot);
            return;
          }
        }
      }

      if (resolved && resolved.endsWith('.css')) {
        const scssCandidate = resolved.slice(0, -4) + '.scss';
        if (!isScssPartialPath(scssCandidate)) {
          const check = validateFallbackCandidate(activeMountRoot, scssCandidate, fallbackOpts);
          if (check.status === 'forbidden') {
            res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('403 Forbidden');
            return;
          }
          if (check.status === 'ok') {
            sendFile(req, res, check.path, activeMountRoot);
            return;
          }
        }
      }

      const acceptHeader = String(req.headers.accept || '');
      const wantsHtml = acceptHeader.includes('text/html') && req.headers['sec-fetch-dest'] !== 'script';
      if (resolved && path.extname(pathname) === '' && !wantsHtml) {
        for (const ext of ['.tsx', '.ts', '.js', '.mjs']) {
          const check = validateFallbackCandidate(activeMountRoot, resolved + ext, fallbackOpts);
          if (check.status === 'forbidden') {
            res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('403 Forbidden');
            return;
          }
          if (check.status === 'ok') {
            sendFile(req, res, check.path, activeMountRoot);
            return;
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
    if (!proxyBaseUrl) {
      try {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      } catch {}
      socket.destroy();
      return;
    }
    proxyWebSocketUpgrade(req, socket, head, proxyBaseUrl, activeWsSockets);
  });

  try {
    await new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      server.once('error', onError);
      server.listen(validatedPort, host, () => {
        server.off('error', onError);
        resolve();
      });
    });
  } catch (err) {
    cleanupBackgroundResources();
    if (apiServer) await apiServer.close();
    throw err;
  }

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : validatedPort;
  const url = `http://${formatHostForUrl(host)}:${actualPort}`;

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
    webPathForDiskFile,
    recordScssDeps,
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
