// @ts-check
/**
 * `NodeHttp2Adapter` — Zero-dependency `node:http2` adapter supporting HTTP/2 over TLS
 * (with `allowHTTP1: true` fallback) and cleartext h2c, bridging cleanly to Web `Request`/`Response`.
 */

import http2 from 'node:http2';
import {
  buildNodeRawHeaders,
  createSafeNodeRequestBodyStream,
  scheduleSocketCloseAfterFlush,
} from './http-adapter.js';

const HTTP2_FORBIDDEN_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'te',
]);

/**
 * Safely construct a canonical request URL from HTTP/2 `:authority`/`host` and `req.url`.
 * @param {string} protocol
 * @param {string | string[] | undefined} rawAuthority
 * @param {string} rawUrl
 * @returns {string}
 */
function buildH2RequestUrl(protocol, rawAuthority, rawUrl) {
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
    const authStr = Array.isArray(rawAuthority) ? rawAuthority[0] : rawAuthority;
    if (authStr !== undefined) {
      const authority = String(authStr).trim();
      if (!authority || /[\s/\\?#@\x00-\x1f\x7f]/.test(authority)) {
        const err = new Error('Invalid :authority or Host header');
        /** @type {any} */ (err).status = 400;
        throw err;
      }
      try {
        const expectedHost = new URL(`${parsed.protocol}//${authority}`).host.toLowerCase();
        if (parsed.host.toLowerCase() !== expectedHost) {
          const err = new Error('Absolute request URL authority does not match :authority header');
          /** @type {any} */ (err).status = 400;
          throw err;
        }
      } catch (err) {
        if (/** @type {any} */ (err)?.status === 400) throw err;
        const bad = new Error('Invalid :authority or Host header');
        /** @type {any} */ (bad).status = 400;
        throw bad;
      }
    }
    return parsed.href;
  }
  const authStr = Array.isArray(rawAuthority) ? rawAuthority[0] : rawAuthority;
  const authority = authStr === undefined ? '127.0.0.1' : String(authStr).trim();
  if (!authority || /[\s/\\?#@\x00-\x1f\x7f]/.test(authority)) {
    const err = new Error('Invalid :authority or Host header');
    /** @type {any} */ (err).status = 400;
    throw err;
  }
  const pathPart = rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`;
  try {
    return new URL(`${protocol}://${authority}${pathPart}`).href;
  } catch {
    const err = new Error('Invalid request URL or :authority header');
    /** @type {any} */ (err).status = 400;
    throw err;
  }
}

/**
 * Convert an `Http2ServerRequest` to a standard Web `Request`.
 * Populates `host` from `:authority` when absent and aborts on post-body disconnect.
 * @param {http2.Http2ServerRequest} req
 * @param {string} protocol
 * @param {http2.Http2ServerResponse} [res]
 * @returns {{ request: Request, ip: string }}
 */
function h2RequestToWebRequest(req, protocol, res) {
  const rawAuthHeader = req.headers[':authority'];
  const rawHostHeader = req.headers.host;
  const authVal = Array.isArray(rawAuthHeader) ? rawAuthHeader[0] : rawAuthHeader;
  const hostVal = Array.isArray(rawHostHeader) ? rawHostHeader[0] : rawHostHeader;

  if (authVal !== undefined && hostVal !== undefined) {
    const normAuth = String(authVal).trim();
    const normHost = String(hostVal).trim();
    if (
      !normAuth ||
      !normHost ||
      /[\s/\\?#@\x00-\x1f\x7f]/.test(normAuth) ||
      /[\s/\\?#@\x00-\x1f\x7f]/.test(normHost)
    ) {
      const err = new Error('Invalid :authority or Host header');
      /** @type {any} */ (err).status = 400;
      throw err;
    }
    let parsedAuthHost;
    let parsedHostHost;
    try {
      parsedAuthHost = new URL(`${protocol}://${normAuth}`).host.toLowerCase();
      parsedHostHost = new URL(`${protocol}://${normHost}`).host.toLowerCase();
    } catch {
      const err = new Error('Invalid :authority or Host header');
      /** @type {any} */ (err).status = 400;
      throw err;
    }
    if (parsedAuthHost !== parsedHostHost) {
      const err = new Error('Conflicting :authority and Host headers');
      /** @type {any} */ (err).status = 400;
      throw err;
    }
  }

  const rawAuthority = rawAuthHeader !== undefined ? rawAuthHeader : rawHostHeader;
  const rawUrl = req.url || '/';
  const fullUrl = buildH2RequestUrl(protocol, rawAuthority, rawUrl);

  let headers;
  if (Array.isArray(req.rawHeaders) && req.rawHeaders.length > 0) {
    headers = buildNodeRawHeaders(req);
  } else {
    headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (k.startsWith(':') || v === undefined) continue;
      try {
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else {
          headers.append(k, v);
        }
      } catch {
        // Ignore malformed header lines
      }
    }
  }
  if (!headers.has('host') && req.headers[':authority']) {
    const authVal = Array.isArray(req.headers[':authority'])
      ? req.headers[':authority'][0]
      : req.headers[':authority'];
    if (authVal) headers.set('host', authVal);
  }

  const abortController = new AbortController();
  const abortOnce = (reason) => {
    if (!abortController.signal.aborted) {
      abortController.abort(reason);
    }
  };
  req.once('aborted', () => abortOnce(new Error('HTTP/2 stream aborted')));
  req.once('close', () => {
    if (!req.complete) abortOnce(new Error('HTTP/2 stream closed'));
  });
  if (res) {
    res.once('close', () => {
      if (!res.writableEnded) abortOnce(new Error('HTTP/2 client disconnected before response finished'));
    });
  }

  const method = (req.method || 'GET').toUpperCase();

  // `TRACE`, `TRACK` and `CONNECT` are forbidden Fetch methods: `new Request()` throws for them, which

  // used to surface as a bare 500. No route can serve them, so answer 405.

  if (method === 'TRACE' || method === 'TRACK' || method === 'CONNECT') {

    const err = new Error(`Method ${method} is not allowed`);

    /** @type {any} */ (err).status = 405;

    throw err;

  }
  const hasBody = method !== 'GET' && method !== 'HEAD';

  /** @type {RequestInit & { duplex?: string }} */
  const init = {
    method,
    headers,
    signal: abortController.signal,
  };
  if (hasBody) {
    init.body = /** @type {any} */ (createSafeNodeRequestBodyStream(req));
    init.duplex = 'half';
  }

  return {
    request: new Request(fullUrl, init),
    ip: req.socket?.remoteAddress || '127.0.0.1',
  };
}

/**
 * Stream a Web `Response` back onto an `Http2ServerResponse` (or HTTP/1.1 fallback `ServerResponse`).
 * Strips HTTP/1-only hop-by-hop headers ONLY on native HTTP/2 streams, while honoring `Connection: close`
 * and socket closure on TLS ALPN HTTP/1.1 fallback sockets.
 * @param {Response} webResponse
 * @param {http2.Http2ServerResponse} res
 * @param {{ isHttp1?: boolean, closeConnection?: boolean }} [options]
 */
async function writeWebResponseToH2(webResponse, res, options = {}) {
  const isHttp1 = options?.isHttp1 ?? !res.stream;
  const closeConnection = Boolean(isHttp1 && (options?.closeConnection || webResponse.status === 413));
  const closeSocketAfterFlush = () => {
    if (!closeConnection) return;
    scheduleSocketCloseAfterFlush(res);
  };
  const isClosed = () => Boolean(res.writableEnded || res.destroyed || res.stream?.closed || res.stream?.destroyed);
  if (isClosed()) {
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
    if (!isHttp1 && HTTP2_FORBIDDEN_HEADERS.has(lower)) return;
    outHeaders[lower] = value;
  });
  if (setCookies.length > 0) {
    outHeaders['set-cookie'] = setCookies;
  }
  if (closeConnection) {
    outHeaders['connection'] = 'close';
  }

  try {
    res.writeHead(webResponse.status, outHeaders);
  } catch (err) {
    webResponse.body?.cancel().catch(() => {});
    if (isClosed()) return;
    throw err;
  }

  if (!webResponse.body) {
    try {
      closeSocketAfterFlush();
      if (!isClosed()) res.end();
    } catch {
      // Stream already closed
    }
    return;
  }

  const reader = webResponse.body.getReader();
  const onClose = () => {
    reader.cancel().catch(() => {});
  };
  res.once('close', onClose);

  let streamErrored = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (isClosed()) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (value && value.byteLength > 0) {
        const ok = res.write(value);
        if (!ok && !isClosed()) {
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
    // Mid-stream read error (upstream failure or stream closed early)
    streamErrored = true;
  } finally {
    res.off('close', onClose);
    reader.releaseLock();
    if (streamErrored) {
      if (!isClosed()) {
        try {
          if (res.stream && !res.stream.closed && !res.stream.destroyed) {
            res.stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
          } else {
            res.destroy();
            if (res.socket && !res.socket.destroyed) res.socket.destroy();
          }
        } catch {
          try {
            res.destroy();
          } catch {
            // Stream already closed
          }
        }
      }
    } else if (!isClosed()) {
      try {
        closeSocketAfterFlush();
        res.end();
      } catch {
        // Stream already closed
      }
    }
  }
}

/**
 * HTTP/2 adapter built on `node:http2` (supports TLS with ALPN + HTTP/1.1 fallback, or cleartext h2c).
 */
export class NodeHttp2Adapter {
  /**
   * @param {{
   *   tls?: { key: string | Buffer, cert: string | Buffer, ca?: string | Buffer },
   *   allowHTTP1?: boolean,
   * }} [options]
   */
  constructor(options = {}) {
    this.options = options;
    this.protocol = options.tls ? 'https' : 'http';
    /** @type {http2.Http2Server | http2.Http2SecureServer | null} */
    this.server = null;
    /** @type {Set<http2.ServerHttp2Session>} */
    this._sessions = new Set();
    /** @type {Set<import('node:net').Socket>} */
    this._sockets = new Set();
    /** @type {Set<Promise<any>>} */
    this._inFlight = new Set();
    /** Open `text/event-stream` responses: ended on close() so they never hold shutdown for the drain timeout. */
    this._eventStreams = new Set();
    this._closing = false;
    /** @type {Promise<void> | null} */
    this._closePromise = null;
  }

  /**
   * Start listening on HTTP/2.
   * @param {(request: Request, meta: { ip: string, rawUrl?: string }) => Promise<Response>} handler
   * @param {{ port?: number, host?: string }} [listenOpts]
   */
  async listen(handler, listenOpts = {}) {
    const port = listenOpts.port ?? 0;
    const host = listenOpts.host || '127.0.0.1';
    this._closing = false;
    this._closePromise = null;

    const requestListener = (req, res) => {
      req.on('error', () => {});
      res.on('error', () => {});
      const isHttp1 = !res.stream || req.httpVersionMajor < 2;
      const streamClosed = () => Boolean(res.destroyed || res.stream?.closed || res.stream?.destroyed);

      if (this._closing) {
        try {
          if (!res.headersSent && !res.writableEnded && !streamClosed()) {
            /** @type {Record<string, string>} */
            const h503 = { 'content-type': 'application/problem+json' };
            if (isHttp1) {
              h503['connection'] = 'close';
            }
            res.writeHead(503, h503);
            if (isHttp1) {
              scheduleSocketCloseAfterFlush(res);
            }
            res.end(JSON.stringify({ status: 503, title: 'Service Unavailable', detail: 'Server is shutting down' }));
          }
        } catch {
          // Stream closed before 503 could be written
        }
        return;
      }

      const task = (async () => {
        /** @type {Request | null} */
        let webRequest = null;
        try {
          const { request, ip } = h2RequestToWebRequest(req, this.protocol, res);
          webRequest = request;
          const origRawUrl = req.url || '/';
          const safeRawUrl = /^https?:\/\//i.test(origRawUrl)
            ? origRawUrl.replace(/^https?:\/\/[^/?#\\]+/i, '') || '/'
            : origRawUrl;
          const webResponse = await handler(request, { ip, rawUrl: safeRawUrl });
          const hasPotentialBody =
            Boolean(req.headers['transfer-encoding']) ||
            (req.headers['content-length'] !== undefined && Number(req.headers['content-length']) !== 0);
          const closeConnection = isHttp1 && (webResponse.status === 413 || (!req.complete && hasPotentialBody));
          if (closeConnection && request.body && !request.body.locked) {
            await request.body.cancel().catch(() => {});
          }
          if (/^text\/event-stream\b/i.test(webResponse.headers.get('content-type') || '')) {
            if (this._closing) {
              webResponse.body?.cancel().catch(() => {});
              res.destroy();
              return;
            }
            this._eventStreams.add(res);
            res.once('close', () => this._eventStreams.delete(res));
          }
          await writeWebResponseToH2(webResponse, res, { isHttp1, closeConnection });
        } catch (err) {
          try {
            if (webRequest?.body && !webRequest.body.locked) {
              await webRequest.body.cancel().catch(() => {});
            }
            if (!res.headersSent && !streamClosed()) {
              const errStatus = /** @type {any} */ (err)?.status;
              const isBadReq = errStatus === 400;
              const isBadMethod = errStatus === 405;
              const status = isBadReq ? 400 : isBadMethod ? 405 : 500;
              const title = isBadReq ? 'Bad Request' : isBadMethod ? 'Method Not Allowed' : 'Internal Server Error';
              const detail = isBadReq || isBadMethod
                ? (/** @type {Error} */ (err)?.message || title)
                : 'Unhandled server error';
              /** @type {Record<string, string>} */
              const outHeaders = { 'content-type': 'application/problem+json; charset=utf-8' };
              const shouldClose = isHttp1 && !req.complete;
              if (shouldClose) {
                outHeaders['connection'] = 'close';
              }
              res.writeHead(status, outHeaders);
              if (shouldClose) {
                scheduleSocketCloseAfterFlush(res);
              }
              res.end(JSON.stringify({ status, title, detail }));
            } else if (!res.writableEnded && !streamClosed()) {
              res.end();
            }
          } catch {
            // HTTP/2 stream already closed or reset
          }
        }
      })();

      this._inFlight.add(task);
      task.finally(() => this._inFlight.delete(task)).catch(() => {});
    };

    this.server = this.options.tls
      ? http2.createSecureServer(
          { ...this.options.tls, allowHTTP1: this.options.allowHTTP1 ?? true },
          requestListener
        )
      : http2.createServer(requestListener);

    const trackSocket = (socket) => {
      this._sockets.add(socket);
      socket.once('close', () => this._sockets.delete(socket));
    };
    this.server.on('connection', trackSocket);
    this.server.on('secureConnection', trackSocket);

    this.server.on('sessionError', () => {});
    this.server.on('session', (session) => {
      session.on('error', () => {});
      this._sessions.add(session);
      session.once('close', () => this._sessions.delete(session));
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
   * Gracefully drain in-flight streams and close all HTTP/2 sessions.
   * @param {{ drainTimeoutMs?: number }} [opts]
   */
  async close(opts = {}) {
    if (this._closePromise) return this._closePromise;
    if (!this.server) return;
    this._closing = true;
    const srv = this.server;
    const drainTimeoutMs = opts.drainTimeoutMs ?? 5000;

    this._closePromise = (async () => {
      // Stop accepting new connections immediately before draining in-flight streams
      const serverClosed = new Promise((resolve) => {
        try {
          srv.close(() => resolve());
        } catch {
          resolve();
        }
      });

      // Event streams never finish on their own. Waiting for them made every shutdown with a
      // connected SSE client take the full drain timeout; end them now (clients reconnect).
      for (const stream of this._eventStreams) {
        try {
          stream.destroy();
        } catch {
          // ignore
        }
      }
      this._eventStreams.clear();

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

      // Send GOAWAY gracefully and give sessions a brief grace window to drain before forcing destroy
      const sessionClosePromises = [];
      for (const session of this._sessions) {
        sessionClosePromises.push(
          new Promise((resolve) => {
            if (session.closed || session.destroyed) {
              resolve();
              return;
            }
            try {
              session.close(() => resolve());
            } catch {
              try {
                session.destroy();
              } catch {
                // ignore
              }
              resolve();
            }
          })
        );
      }

      if (sessionClosePromises.length > 0) {
        const goawayGraceMs = Math.min(drainTimeoutMs, 500);
        let goawayTimer;
        await Promise.race([
          Promise.allSettled(sessionClosePromises),
          new Promise((resolve) => {
            goawayTimer = setTimeout(resolve, goawayGraceMs);
            goawayTimer.unref();
          }),
        ]);
        if (goawayTimer) clearTimeout(goawayTimer);
      }

      for (const session of this._sessions) {
        if (!session.destroyed) {
          try {
            session.destroy();
          } catch {
            // ignore
          }
        }
      }
      if (typeof /** @type {any} */ (srv).closeIdleConnections === 'function') {
        try {
          /** @type {any} */ (srv).closeIdleConnections();
        } catch {
          // ignore
        }
      }
      for (const sock of this._sockets) {
        if (!sock.destroyed) {
          try {
            sock.destroy();
          } catch {
            // ignore
          }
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
