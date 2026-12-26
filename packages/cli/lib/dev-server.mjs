/**
 * Backend server runner (`server`), HTTP/WS reverse proxy,
 * and full-stack dev server with native TSX/SCSS compilation & SSE HMR (`dev`)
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
  validateSafeDiskPath,
  findWorkspaceRoot,
} from './utils.mjs';
import { transformDevHtml } from './html.mjs';
import { isBrowserAccessibleLibFile, loadWorkspace, sameDiskPath } from './workspace.mjs';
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

/**
 * Launch a `@nulweld/server` entry directly with Node (`--watch` restart, optional `--decorators` hook).
 */
export async function startBackendServer({
  entry,
  watch = false,
  port = 4000,
  host = '127.0.0.1',
  decorators = 'auto',
  cwd = process.cwd(),
  workspaceRoot = null,
  env = null,
  stdio = 'inherit',
  silent = false,
  waitForReady = false,
  readyTimeoutMs = 6000,
} = {}) {
  if (!entry) {
    throw new Error('Missing server entry path. Usage: nulweld server <entry> [--watch] [--port 4000] [--decorators|--no-decorators]');
  }
  const validatedPort = parsePortOption(port, 'port');
  const entryPath = path.resolve(cwd, entry);
  if (!fs.existsSync(entryPath) || !fs.statSync(entryPath).isFile()) {
    throw new Error(`Server entry file does not exist: ${entryPath}`);
  }

  const rootDir = workspaceRoot ? path.resolve(workspaceRoot) : findWorkspaceRoot(path.dirname(entryPath));
  const resolvedPort = validatedPort === 0 ? await allocateFreePort(host) : validatedPort;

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

  const childEnv = {
    ...process.env,
    PORT: String(resolvedPort),
    HOST: String(host),
    ...(env || {}),
  };

  let child = null;
  let closed = false;
  let exitedEarly = false;
  let restartCount = 0;
  let restartInFlight = null;
  const watchers = [];
  let debounceTimer = null;

  const onProcessExit = () => {
    killChildProcessSync(child);
  };
  process.once('exit', onProcessExit);

  function spawnChild() {
    exitedEarly = false;
    const proc = spawn(process.execPath, nodeArgs, {
      cwd,
      env: childEnv,
      stdio,
    });
    child = proc;
    proc.once('exit', () => {
      if (child === proc) {
        exitedEarly = true;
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
          // Kill the full child process tree on Windows so grandchildren cannot survive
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
    if (closed) return;
    closed = true;
    process.off('exit', onProcessExit);
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = null;
    for (const w of watchers) {
      try { w.close(); } catch {}
    }
    watchers.length = 0;
    await stopChild(child);
    child = null;
  }

  async function restart(reason = '', { waitForReady: shouldWait = false } = {}) {
    if (closed) return;
    if (restartInFlight) {
      await restartInFlight;
      if (!closed && shouldWait) {
        await waitForTcpPort(host, resolvedPort, {
          timeoutMs: readyTimeoutMs,
          isExited: () => exitedEarly,
        });
      }
      return;
    }
    restartInFlight = (async () => {
      const prev = child;
      if (!silent) {
        console.log(`  [nulweld server] Restarting${reason ? ` (${reason})` : ''}...`);
      }
      await stopChild(prev);
      if (closed) return;
      restartCount++;
      spawnChild();
      if (shouldWait && !closed) {
        await waitForTcpPort(host, resolvedPort, {
          timeoutMs: readyTimeoutMs,
          isExited: () => exitedEarly,
        });
      }
    })().finally(() => {
      restartInFlight = null;
    });
    return restartInFlight;
  }

  spawnChild();

  if (watch) {
    const backendWatchDirs = [path.dirname(entryPath)];
    let libsWatchDir = path.join(rootDir, 'libs');
    try {
      const ws = loadWorkspace(path.dirname(entryPath), { rootDir });
      if (ws?.libsDir) libsWatchDir = ws.libsDir;
    } catch {}
    if (fs.existsSync(libsWatchDir) && !sameDiskPath(libsWatchDir, backendWatchDirs[0])) {
      backendWatchDirs.push(libsWatchDir);
    }
    for (const watchDir of backendWatchDirs) {
      try {
        const watcher = fs.watch(watchDir, { recursive: true }, (_eventType, filename) => {
          if (closed) return;
          const name = filename ? String(filename) : '';
          if (shouldIgnoreWatchPath(name, SERVER_WATCH_EXTENSIONS)) return;
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => {
            restart(name).catch(() => {});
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
    } catch (err) {
      await close();
      throw err;
    }
  }

  const url = `http://${formatHostForUrl(host)}:${resolvedPort}`;
  if (!silent) {
    console.log(`\n  Nulweld Server Runner`);
    console.log(`  Entry:      ${entryPath}`);
    console.log(`  URL:        ${url}`);
    console.log(`  Watch:      ${watch ? 'enabled' : 'disabled'}`);
    console.log(`  Decorators: ${decoratorsEnabled ? 'enabled (@nulweld/server/register)' : 'native zero-compile'}\n`);
  }

  return {
    entry: entryPath,
    port: resolvedPort,
    host,
    url,
    watch: Boolean(watch),
    decorators: decoratorsEnabled,
    nodeArgs,
    getChild: () => child,
    getRestartCount: () => restartCount,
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
    }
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
      // Block CRLF header injection and invalid header names
      if (/[\r\n]/.test(name) || /[\r\n]/.test(val) || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) continue;
      const lower = name.toLowerCase();
      // Strip client-spoofed forwarding headers; proxy appends authoritative values below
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

const MAX_SSR_PROXY_BYTES = 10 * 1024 * 1024; // 10 MiB safety cap for dev SSR HTML buffering
const SSR_RESTART_EXTENSIONS = new Set(['.tsx', '.ts', '.mts', '.jsx', '.js', '.mjs', '.html', '.htm']);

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
  delete fwdHeaders['accept-encoding']; // receive plain UTF-8 HTML so transformDevHtml can inject HMR cleanly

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

export async function startDevServer({
  dir = 'demo',
  port = 3000,
  host = '127.0.0.1',
  proxy = null,
  api = null,
  apiPort = 4000,
  decorators = 'auto',
  ssr = false,
  apiEnv = null,
  apiStdio = 'inherit',
  workspaceRoot = null,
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
    apiServer = await startBackendServer({
      entry: api,
      watch: true,
      port: validatedApiPort,
      host,
      decorators,
      cwd: process.cwd(),
      workspaceRoot: rootDir,
      env: Object.keys(backendEnv).length > 0 ? backendEnv : null,
      stdio: apiStdio,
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

  function broadcastReload(changedFile) {
    const payload = `event: reload\ndata: ${JSON.stringify({ file: changedFile || '' })}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  // Watch appDir + packagesDir for .tsx, .ts, .js, .scss, _partial.scss, .css, .html live reload
  const watchers = [];
  let debounceTimer = null;
  let ssrRestartChain = Promise.resolve();
  const watchTargets = [appDir];
  if (fs.existsSync(packagesDir) && !sameDiskPath(packagesDir, appDir)) {
    watchTargets.push(packagesDir);
  }
  if (libsDir && fs.existsSync(libsDir) && !sameDiskPath(libsDir, appDir)) {
    watchTargets.push(libsDir);
  }

  for (const target of watchTargets) {
    try {
      const watcher = fs.watch(target, { recursive: true }, (_eventType, filename) => {
        const name = filename ? String(filename) : '';
        if (shouldIgnoreWatchPath(name, WATCHED_EXTENSIONS)) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          const ext = path.extname(name).toLowerCase();
          if (ssr && apiServer && SSR_RESTART_EXTENSIONS.has(ext)) {
            ssrRestartChain = ssrRestartChain
              .then(() => apiServer.restart(name, { waitForReady: true }))
              .catch(() => {})
              .then(() => broadcastReload(name));
          } else {
            broadcastReload(name);
          }
        }, 75);
      });
      watcher.on('error', () => {});
      watchers.push(watcher);
    } catch {
      // Ignore platforms where recursive watch on a target isn't supported
    }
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

  function cleanupBackgroundResources() {
    clearInterval(heartbeat);
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = null;
    for (const w of watchers) {
      try { w.close(); } catch {}
    }
    watchers.length = 0;
    for (const client of sseClients) {
      try { client.end(); } catch {}
    }
    sseClients.clear();
    for (const sock of activeWsSockets) {
      try { sock.destroy(); } catch {}
    }
    activeWsSockets.clear();
  }

  /**
   * Validate a candidate filesystem path directly under `mountRoot` via `validateSafeDiskPath()`
   * (without URL `#`/`?` splitting or re-decoding).
   * Returns `{ status: 'ok', path }` if safe & regular file, `{ status: 'forbidden' }` if symlink
   * or traversal escapes `mountRoot`, or `{ status: 'missing' }` if absent.
   */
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
    // Enforce realpath boundary containment right before reading any file (defense-in-depth against symlink escapes)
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
      const compiled = compileTsx(tsxSource, realFile);
      const buf = Buffer.from(compiled, 'utf8');
      res.writeHead(200, { ...headers, 'Content-Length': buf.length });
      res.end(req.method === 'HEAD' ? undefined : buf);
      return;
    }

    if (ext === '.ts' || ext === '.mts') {
      const tsSource = fs.readFileSync(realFile, 'utf8');
      const compiled = compileTs(tsSource, realFile);
      const buf = Buffer.from(compiled, 'utf8');
      res.writeHead(200, { ...headers, 'Content-Length': buf.length });
      res.end(req.method === 'HEAD' ? undefined : buf);
      return;
    }

    if (ext === '.scss') {
      const scssSource = fs.readFileSync(realFile, 'utf8');
      const { css } = compileScss(scssSource, realFile, { rootDir: realRoot });
      const buf = Buffer.from(css, 'utf8');
      res.writeHead(200, { ...headers, 'Content-Length': buf.length });
      res.end(req.method === 'HEAD' ? undefined : buf);
      return;
    }

    const buf = fs.readFileSync(realFile);
    res.writeHead(200, { ...headers, 'Content-Length': buf.length });
    res.end(req.method === 'HEAD' ? undefined : buf);
  }

  const server = http.createServer((req, res) => {
    const rawUrl = req.url || '/';

    // 1. Strict raw path-traversal & protocol-relative URL check before any URL normalization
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

    // 2. SSE live-reload endpoint
    if (pathname === '/__nulweld_hmr') {
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    // 3. Reverse proxy for /api/*, /__devtools/*, /admin/*, /health/*, /ws/*
    if (proxyBaseUrl && matchesPathPrefix(pathname, FULLSTACK_PROXY_PREFIXES)) {
      proxyRequest(req, res, proxyBaseUrl);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('405 Method Not Allowed');
      return;
    }

    // 4. Dev SSR document proxy: when `--ssr` is active, proxy extensionless HTML page requests to backend SSR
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

    // 5. Resolve mounted root: /__npm/*, /packages/*, /libs/*, /vendor/*, or appDir
    let resolved = null;
    let isSpecialMount = false;
    let isLibsMount = false;
    let activeMountRoot = appDir;
    let libsWsState = null;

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

    // 5. Serve exact file, directory index.html, .tsx/.ts/.scss fallbacks, or SPA fallback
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

      // 6. SPA fallback for unknown extensionless routes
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

  // WebSocket TCP upgrade proxy for /ws/*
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

  if (!silent) {
    console.log(`\n  Nulweld Dev Server`);
    console.log(`  Local:     ${url}`);
    console.log(`  App dir:   ${appDir}`);
    console.log(`  Packages:  ${packagesDir}`);
    if (libsDir && fs.existsSync(libsDir)) console.log(`  Libs:      ${libsDir} (/libs/*)`);
    console.log(`  Compilers: .tsx / .ts -> ESM, .scss -> CSS (zero-dep)`);
    if (npmCount > 0) console.log(`  npm ESM:   ${npmCount} consumer package${npmCount === 1 ? '' : 's'} mapped via /__npm/*`);
    if (apiServer) console.log(`  Backend:   ${apiServer.entry} (${apiServer.url})${ssr ? ' [SSR active]' : ''}`);
    if (effectiveProxy) {
      console.log(
        `  Proxy:     /api/*, /__devtools/*, /admin/*, /health/*, /ws/* (WS)${ssr ? ', SSR HTML' : ''} -> ${effectiveProxy}`,
      );
    }
    console.log(`  HMR:       SSE /__nulweld_hmr active\n`);
    for (const w of npmInfo.warnings) {
      console.warn(`  [npm-resolver warning] ${w}`);
    }
  }

  async function close() {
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
  }

  return {
    server,
    url,
    port: actualPort,
    apiServer,
    apiUrl: apiServer ? apiServer.url : null,
    apiPort: apiServer ? apiServer.port : null,
    npmInfo,
    close,
  };
}
