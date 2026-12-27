// @ts-check
/**
 * `NodeHttpAdapter` — Zero-dependency `node:http` / `node:https` adapter bridging
 * Node IncomingMessage / ServerResponse <-> Web `Request` / `Response` with streaming
 * body & SSE support, WebSocket `upgrade` hooks, and graceful in-flight draining.
 */

import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';

/**
 * Safely construct a canonical request URL from HTTP/1.1 `Host` and `req.url`
 * (supporting both origin-form and absolute-form request targets; rejects bad `Host` with status 400).
 * @param {string} protocol
 * @param {string | undefined} rawHost
 * @param {string} rawUrl
 * @returns {string}
 */
function buildRequestUrl(protocol, rawHost, rawUrl) {
  if (/^https?:\/\//i.test(rawUrl)) {
    const rawAuthorityPart = rawUrl.replace(/^https?:\/\//i, '').split(/[/?#]/, 1)[0];
    if (rawAuthorityPart.includes('@')) {
      const err = new Error('Userinfo in absolute request URL is not allowed');
      /** @type {any} */ (err).status = 400;
      throw err;
    }
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      const err = new Error('Invalid absolute request URL');
      /** @type {any} */ (err).status = 400;
      throw err;
    }
    if (parsed.username || parsed.password) {
      const err = new Error('Userinfo in absolute request URL is not allowed');
      /** @type {any} */ (err).status = 400;
      throw err;
    }
    const expectedScheme = `${String(protocol || 'http').toLowerCase()}:`;
    if (parsed.protocol.toLowerCase() !== expectedScheme) {
      const err = new Error('Absolute request URL scheme does not match transport protocol');
      /** @type {any} */ (err).status = 400;
      throw err;
    }
    if (rawHost !== undefined) {
      const host = String(rawHost).trim();
      if (!host || /[\s/\\?#@\x00-\x1f\x7f]/.test(host)) {
        const err = new Error('Invalid Host header');
        /** @type {any} */ (err).status = 400;
        throw err;
      }
      try {
        const expectedHost = new URL(`${parsed.protocol}//${host}`).host.toLowerCase();
        if (parsed.host.toLowerCase() !== expectedHost) {
          const err = new Error('Absolute request URL authority does not match Host header');
          /** @type {any} */ (err).status = 400;
          throw err;
        }
      } catch (err) {
        if (/** @type {any} */ (err)?.status === 400) throw err;
        const bad = new Error('Invalid Host header');
        /** @type {any} */ (bad).status = 400;
        throw bad;
      }
    }
    return parsed.href;
  }
  const host = rawHost === undefined ? '127.0.0.1' : String(rawHost).trim();
  if (!host || /[\s/\\?#@\x00-\x1f\x7f]/.test(host)) {
    const err = new Error('Invalid Host header');
    /** @type {any} */ (err).status = 400;
    throw err;
  }
  const pathPart = rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`;
  try {
    return new URL(`${protocol}://${host}${pathPart}`).href;
  } catch {
    const err = new Error('Invalid request URL or Host header');
    /** @type {any} */ (err).status = 400;
    throw err;
  }
}

/**
 * Convert a Node `IncomingMessage` into a standard Web `Request`.
 * @param {http.IncomingMessage} req
 * @param {string} [protocol]
 * @param {http.ServerResponse} [res]
 * @returns {{ request: Request, abortController: AbortController, ip: string }}
 */
export function incomingMessageToWebRequest(req, protocol = 'http', res = undefined) {
  const rawUrl = req.url || '/';
  const fullUrl = buildRequestUrl(protocol, req.headers.host, rawUrl);

  const headers = new Headers();
  const rawHeaders = req.rawHeaders || [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const key = rawHeaders[i];
    const val = rawHeaders[i + 1];
    if (key && val !== undefined) {
      try {
        headers.append(key, val);
      } catch {
        // Ignore malformed header lines
      }
    }
  }

  const abortController = new AbortController();
  const abortOnce = (reason) => {
    if (!abortController.signal.aborted) {
      abortController.abort(reason);
    }
  };
  req.once('aborted', () => abortOnce(new Error('Client aborted request')));
  req.once('close', () => {
    if (!req.complete) {
      abortOnce(new Error('Connection closed before request completed'));
    }
  });
  if (res) {
    res.once('close', () => {
      if (!res.writableEnded) {
        abortOnce(new Error('Client disconnected before response finished'));
      }
    });
  }

  const method = (req.method || 'GET').toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';

  /** @type {RequestInit & { duplex?: string }} */
  const init = {
    method,
    headers,
    signal: abortController.signal,
  };

  if (hasBody) {
    init.body = /** @type {any} */ (Readable.toWeb(req));
    init.duplex = 'half';
  }

  const ip = req.socket?.remoteAddress || '127.0.0.1';
  return {
    request: new Request(fullUrl, init),
    abortController,
    ip,
  };
}

/**
 * Stream a standard Web `Response` back onto a Node `http.ServerResponse`.
 * Preserves multi-value `Set-Cookie` headers and streams SSE/chunks without buffering.
 * @param {Response} webResponse
 * @param {http.ServerResponse} res
 */
export async function writeWebResponseToNode(webResponse, res) {
  if (res.writableEnded || res.destroyed) {
    webResponse.body?.cancel().catch(() => {});
    return;
  }

  /** @type {Record<string, string | string[]>} */
  const outHeaders = Object.create(null);
  const setCookies = typeof webResponse.headers.getSetCookie === 'function'
    ? webResponse.headers.getSetCookie()
    : [];

  webResponse.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === 'set-cookie') return;
    outHeaders[lower] = value;
  });
  if (setCookies.length > 0) {
    outHeaders['set-cookie'] = setCookies;
  }

  try {
    res.writeHead(webResponse.status, webResponse.statusText || undefined, outHeaders);
  } catch (err) {
    webResponse.body?.cancel().catch(() => {});
    if (res.writableEnded || res.destroyed) return;
    throw err;
  }

  if (!webResponse.body) {
    try {
      if (!res.writableEnded && !res.destroyed) res.end();
    } catch {
      // Response stream already closed
    }
    return;
  }

  const reader = webResponse.body.getReader();
  const onClose = () => {
    reader.cancel().catch(() => {});
  };
  res.once('close', onClose);

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.writableEnded || res.destroyed) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (value && value.byteLength > 0) {
        const ok = res.write(value);
        if (!ok && !res.destroyed) {
          await new Promise((resolve) => {
            const done = () => {
              res.off('drain', done);
              res.off('close', done);
              res.off('error', done);
              resolve();
            };
            res.once('drain', done);
            res.once('close', done);
            res.once('error', done);
          });
        }
      }
    }
  } catch {
    // Client disconnected mid-stream
  } finally {
    res.off('close', onClose);
    reader.releaseLock();
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.end();
      } catch {
        // Response stream already closed
      }
    }
  }
}

/**
 * HTTP/1.1 & HTTPS adapter built on `node:http` / `node:https`.
 */
export class NodeHttpAdapter {
  /**
   * @param {{
   *   tls?: { key: string | Buffer, cert: string | Buffer, ca?: string | Buffer },
   *   keepAliveTimeout?: number,
   *   headersTimeout?: number,
   *   requestTimeout?: number,
   *   maxHeaderSize?: number,
   * }} [options]
   */
  constructor(options = {}) {
    this.options = options;
    this.protocol = options.tls ? 'https' : 'http';
    /** @type {http.Server | https.Server | null} */
    this.server = null;
    /** @type {Set<import('node:net').Socket>} */
    this._sockets = new Set();
    /** @type {Set<Promise<any>>} */
    this._inFlight = new Set();
    /** @type {Array<(req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => boolean | void>} */
    this._upgradeHandlers = [];
    this._closing = false;
    /** @type {Promise<void> | null} */
    this._closePromise = null;
  }

  /**
   * Register an HTTP `upgrade` listener (used by zero-dep RFC 6455 WebSocket gateways).
   * @param {(req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => boolean | void} handler
   */
  onUpgrade(handler) {
    this._upgradeHandlers.push(handler);
  }

  /**
   * Start listening on `port` / `host` and dispatch every request to `handler(request, meta)`.
   * @param {(request: Request, meta: { ip: string, rawUrl?: string }) => Promise<Response>} handler
   * @param {{ port?: number, host?: string }} [listenOpts]
   * @returns {Promise<{ port: number, host: string, url: string, server: http.Server | https.Server }>}
   */
  async listen(handler, listenOpts = {}) {
    const port = listenOpts.port ?? 0;
    const host = listenOpts.host || '127.0.0.1';
    this._closing = false;
    this._closePromise = null;

    const requestListener = (req, res) => {
      req.on('error', () => {});
      res.on('error', () => {});

      if (this._closing) {
        try {
          if (!res.headersSent && !res.destroyed) {
            res.writeHead(503, { Connection: 'close', 'Content-Type': 'application/problem+json' });
            res.end(JSON.stringify({ status: 503, title: 'Service Unavailable', detail: 'Server is shutting down' }));
          }
        } catch {
          // Stream closed before 503 could be written
        }
        return;
      }

      const task = (async () => {
        try {
          const { request, ip } = incomingMessageToWebRequest(req, this.protocol, res);
          const origRawUrl = req.url || '/';
          const safeRawUrl = /^https?:\/\//i.test(origRawUrl)
            ? origRawUrl.replace(/^https?:\/\/[^/?#]+/i, '') || '/'
            : origRawUrl;
          const webResponse = await handler(request, { ip, rawUrl: safeRawUrl });
          await writeWebResponseToNode(webResponse, res);
        } catch (err) {
          try {
            if (!res.headersSent && !res.destroyed) {
              const isBadReq = /** @type {any} */ (err)?.status === 400;
              const status = isBadReq ? 400 : 500;
              const title = isBadReq ? 'Bad Request' : 'Internal Server Error';
              const detail = isBadReq
                ? (/** @type {Error} */ (err)?.message || 'Bad Request')
                : 'Unhandled server error';
              res.writeHead(status, { 'Content-Type': 'application/problem+json; charset=utf-8' });
              res.end(JSON.stringify({ status, title, detail }));
            } else if (!res.writableEnded && !res.destroyed) {
              res.end();
            }
          } catch {
            // Response stream already closed or destroyed
          }
        }
      })();

      this._inFlight.add(task);
      task.finally(() => this._inFlight.delete(task)).catch(() => {});
    };

    const serverOpts = {};
    if (typeof this.options.maxHeaderSize === 'number') {
      serverOpts.maxHeaderSize = this.options.maxHeaderSize;
    }

    this.server = this.options.tls
      ? https.createServer({ ...serverOpts, ...this.options.tls }, requestListener)
      : http.createServer(serverOpts, requestListener);

    if (typeof this.options.keepAliveTimeout === 'number') {
      this.server.keepAliveTimeout = this.options.keepAliveTimeout;
    }
    if (typeof this.options.headersTimeout === 'number') {
      this.server.headersTimeout = this.options.headersTimeout;
    }
    if (typeof this.options.requestTimeout === 'number') {
      this.server.requestTimeout = this.options.requestTimeout;
    }

    this.server.on('connection', (socket) => {
      this._sockets.add(socket);
      socket.once('close', () => this._sockets.delete(socket));
    });

    this.server.on('upgrade', (req, socket, head) => {
      if (this._upgradeHandlers.length === 0) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      for (const fn of this._upgradeHandlers) {
        const handled = fn(req, socket, head);
        if (handled) return;
      }
      if (!socket.destroyed) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
      }
    });

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        this.server.off('error', reject);
        resolve();
      });
    });

    const addr = this.server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    const actualHost = typeof addr === 'object' && addr && addr.address ? addr.address : host;
    const formattedHost = actualHost.includes(':') ? `[${actualHost}]` : actualHost;
    return {
      port: actualPort,
      host: actualHost,
      url: `${this.protocol}://${formattedHost}:${actualPort}`,
      server: this.server,
    };
  }

  /**
   * Gracefully stop accepting new connections, drain in-flight requests, and close sockets.
   * @param {{ drainTimeoutMs?: number }} [opts]
   */
  async close(opts = {}) {
    if (this._closePromise) return this._closePromise;
    if (!this.server) return;
    this._closing = true;
    const srv = this.server;
    const drainTimeoutMs = opts.drainTimeoutMs ?? 5000;

    this._closePromise = (async () => {
      // Stop accepting new connections immediately before draining in-flight requests
      const serverClosed = new Promise((resolve) => {
        try {
          srv.close(() => resolve());
        } catch {
          resolve();
        }
      });

      // Close idle keep-alive sockets immediately while allowing active requests to drain
      if (typeof srv.closeIdleConnections === 'function') {
        try {
          srv.closeIdleConnections();
        } catch {
          // ignore
        }
      }

      // Wait for in-flight requests up to drainTimeoutMs
      if (this._inFlight.size > 0) {
        let timer;
        await Promise.race([
          Promise.allSettled([...this._inFlight]),
          new Promise((resolve) => {
            timer = setTimeout(resolve, drainTimeoutMs);
            timer.unref();
          }),
        ]);
        if (timer) clearTimeout(timer);
      }

      if (typeof srv.closeIdleConnections === 'function') {
        try {
          srv.closeIdleConnections();
        } catch {
          // ignore
        }
      }
      for (const sock of this._sockets) {
        try {
          sock.destroy();
        } catch {
          // ignore
        }
      }

      await serverClosed;

      this.server = null;
      this._closing = false;
      this._closePromise = null;
    })();

    return this._closePromise;
  }
}
