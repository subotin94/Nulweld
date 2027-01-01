// @ts-check
/**
 * `NodeHttpAdapter` — Zero-dependency `node:http` / `node:https` adapter bridging
 * Node IncomingMessage / ServerResponse <-> Web `Request` / `Response` with streaming
 * body & SSE support, WebSocket `upgrade` hooks, and graceful in-flight draining.
 */

import http from 'node:http';
import https from 'node:https';

/** Internal symbol used by `NodeHttpAdapter` and `RequestPipeline` to negotiate the direct Node HTTP fast path. */
export const NODE_PIPELINE_HANDSHAKE = Symbol.for('nulweld.server.nodePipelineHandshake');

/** Internal symbol attaching an already-encoded body buffer/null to a Web `Response` to skip `ReadableStream` pumping. */
export const FAST_RESPONSE_BODY = Symbol.for('nulweld.server.fastResponseBody');

const noop = () => {};

const DIRECT_PIPELINE_FORWARDER_RE =
  /^\(\s*([A-Za-z_$][\w$]*)\s*,\s*([A-Za-z_$][\w$]*)\s*\)\s*=>\s*this\.pipeline\.handle\(\s*\1\s*,\s*\2\s*\)$/;

/**
 * Check whether an adapter `handler` is `ResolveServerApp.listen()`'s direct passthrough
 * `(request, meta) => this.pipeline.handle(request, meta)` (never bypassing custom wrappers).
 * @param {Function} handler
 * @returns {boolean}
 */
function isDirectPipelineForwarder(handler) {
  if (typeof handler !== 'function') return false;
  try {
    return DIRECT_PIPELINE_FORWARDER_RE.test(Function.prototype.toString.call(handler).trim());
  } catch {
    return false;
  }
}

// Lookup tables for ASCII characters that WHATWG `new URL` preserves verbatim in path/query.
// Any character with a `0` entry (or `>= 128`, or `/.` in path) falls back to full `new URL(...)`.
const FAST_PATH_CHAR = new Uint8Array(128);
const FAST_QUERY_CHAR = new Uint8Array(128);
for (let c = 33; c < 127; c++) {
  FAST_PATH_CHAR[c] = 1;
  FAST_QUERY_CHAR[c] = 1;
}
// Exclude characters normalized/escaped/special by WHATWG URL in path: " # % < > ? \ ^ ` { }
for (const c of [34, 35, 37, 60, 62, 63, 92, 94, 96, 123, 125]) {
  FAST_PATH_CHAR[c] = 0;
}
// Exclude characters normalized/escaped/special by WHATWG URL in query: " # ' < >
for (const c of [34, 35, 39, 60, 62]) {
  FAST_QUERY_CHAR[c] = 0;
}

/** Bounded caches of WHATWG-validated `rawHost -> canonical host` per scheme. */
const VALIDATED_HTTP_HOSTS = new Map();
const VALIDATED_HTTPS_HOSTS = new Map();
const MAX_VALIDATED_HOST_CACHE = 64;
let lastHttpRawHost = '';
let lastHttpValidHost = '';
let lastHttpsRawHost = '';
let lastHttpsValidHost = '';

/**
 * Validate an HTTP/1.1 `Host` header identically to `buildRequestUrl` using a small bounded cache
 * with a zero-allocation 1-slot fast check for repeated requests to the same Host.
 * Throws an Error with `.status = 400` on invalid `Host`.
 * @param {string} protocol
 * @param {string | undefined} rawHost
 * @returns {string}
 */
function validateOriginHost(protocol, rawHost) {
  if (rawHost === undefined) return '127.0.0.1';
  const isHttps = protocol === 'https';
  if (typeof rawHost === 'string' && rawHost.length > 0) {
    if (!isHttps && rawHost === lastHttpRawHost) return lastHttpValidHost;
    if (isHttps && rawHost === lastHttpsRawHost) return lastHttpsValidHost;
    const cache = isHttps ? VALIDATED_HTTPS_HOSTS : VALIDATED_HTTP_HOSTS;
    const cached = cache.get(rawHost);
    if (cached !== undefined) {
      if (isHttps) {
        lastHttpsRawHost = rawHost;
        lastHttpsValidHost = cached;
      } else {
        lastHttpRawHost = rawHost;
        lastHttpValidHost = cached;
      }
      return cached;
    }
  }

  const host = String(rawHost).trim();
  if (!host || /[\s/\\?#@\x00-\x1f\x7f]/.test(host)) {
    const err = new Error('Invalid Host header');
    /** @type {any} */ (err).status = 400;
    throw err;
  }
  let parsedHost;
  try {
    parsedHost = new URL(`${protocol}://${host}/`).host;
  } catch {
    const err = new Error('Invalid request URL or Host header');
    /** @type {any} */ (err).status = 400;
    throw err;
  }
  if (typeof rawHost === 'string') {
    const cache = isHttps ? VALIDATED_HTTPS_HOSTS : VALIDATED_HTTP_HOSTS;
    if (cache.size < MAX_VALIDATED_HOST_CACHE) {
      cache.set(rawHost, parsedHost);
    }
    if (isHttps) {
      lastHttpsRawHost = rawHost;
      lastHttpsValidHost = parsedHost;
    } else {
      lastHttpRawHost = rawHost;
      lastHttpValidHost = parsedHost;
    }
  }
  return parsedHost;
}

/**
 * Fast-path parser & validator for an incoming HTTP/1.1 request's method, `Host`, and target URL.
 * Produces identical validation errors (`400` / `405`) and canonical pathname/search semantics to
 * `incomingMessageToWebRequest` + `new URL(...)`, while avoiding `new URL`, `new Headers`,
 * `AbortController`, and `new Request` allocations on clean origin-form traffic.
 * @param {http.IncomingMessage} req
 * @param {string} protocol
 * @returns {{
 *   method: string,
 *   protocol: string,
 *   validatedHost: string,
 *   pathname: string,
 *   rawSearch: string,
 *   rawUrl: string,
 *   safeRawUrl: string,
 *   fullUrl: string | null,
 *   parsedUrl: URL | null,
 * }}
 */
export function parseNodeHttpRequestMeta(req, protocol = 'http') {
  const rawMethod = req.method;
  const method =
    rawMethod === 'GET' ||
    rawMethod === 'POST' ||
    rawMethod === 'PUT' ||
    rawMethod === 'PATCH' ||
    rawMethod === 'DELETE' ||
    rawMethod === 'HEAD' ||
    rawMethod === 'OPTIONS'
      ? rawMethod
      : (rawMethod || 'GET').toUpperCase();

  if (method === 'TRACE' || method === 'TRACK' || method === 'CONNECT') {
    const err = new Error(`Method ${method} is not allowed`);
    /** @type {any} */ (err).status = 405;
    throw err;
  }

  const rawUrl = req.url || '/';
  const len = rawUrl.length;

  // Fast path: clean ASCII origin-form target (`/...`) with no dot segments, `%`, `#`, `\`, or spaces
  if (len > 0 && rawUrl.charCodeAt(0) === 47 /* '/' */) {
    let qIdx = -1;
    let prevCode = 47;
    let needsFullUrl = false;
    for (let i = 1; i < len; i++) {
      const c = rawUrl.charCodeAt(i);
      if (qIdx === -1) {
        if (c === 63 /* '?' */) {
          qIdx = i;
        } else if (c >= 128 || FAST_PATH_CHAR[c] === 0 || (c === 46 /* '.' */ && prevCode === 47)) {
          needsFullUrl = true;
          break;
        } else {
          prevCode = c;
        }
      } else if (c >= 128 || FAST_QUERY_CHAR[c] === 0) {
        needsFullUrl = true;
        break;
      }
    }

    if (!needsFullUrl) {
      const validatedHost = validateOriginHost(protocol, req.headers.host);
      const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
      const rawSearch = qIdx === -1 ? '' : rawUrl.slice(qIdx + 1);
      return {
        method,
        protocol,
        validatedHost,
        pathname,
        rawSearch,
        rawUrl,
        safeRawUrl: rawUrl,
        fullUrl: null,
        parsedUrl: null,
      };
    }
  }

  // Fallback path: absolute-form URLs, percent-escapes, dot segments, non-ASCII, fragments, etc.
  const fullUrl = buildRequestUrl(protocol, req.headers.host, rawUrl);
  const parsedUrl = new URL(fullUrl);
  const safeRawUrl = /^https?:\/\//i.test(rawUrl)
    ? rawUrl.replace(/^https?:\/\/[^/?#\\]+/i, '') || '/'
    : rawUrl;
  return {
    method,
    protocol,
    validatedHost: parsedUrl.host,
    pathname: parsedUrl.pathname,
    rawSearch: parsedUrl.search ? parsedUrl.search.slice(1) : '',
    rawUrl,
    safeRawUrl,
    fullUrl,
    parsedUrl,
  };
}

/**
 * Write a protocol-level 400 / 405 / 500 error directly onto an HTTP/1.1 `ServerResponse`.
 * @param {unknown} err
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
export function writeNodeProtocolError(err, req, res) {
  try {
    if (!res.headersSent && !res.destroyed) {
      const errStatus = /** @type {any} */ (err)?.status;
      const isBadReq = errStatus === 400;
      const isBadMethod = errStatus === 405;
      const status = isBadReq ? 400 : isBadMethod ? 405 : 500;
      const title = isBadReq ? 'Bad Request' : isBadMethod ? 'Method Not Allowed' : 'Internal Server Error';
      const detail = isBadReq || isBadMethod
        ? (/** @type {Error} */ (err)?.message || title)
        : 'Unhandled server error';
      /** @type {Record<string, string>} */
      const outHeaders = { 'Content-Type': 'application/problem+json; charset=utf-8' };
      const shouldClose = !req.complete;
      if (shouldClose) {
        outHeaders.Connection = 'close';
      }
      res.writeHead(status, outHeaders);
      if (shouldClose) {
        scheduleSocketCloseAfterFlush(res);
      }
      res.end(JSON.stringify({ status, title, detail }));
    } else if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  } catch {
    // Response stream already closed or destroyed
  }
}

/**
 * Safely bridge a Node `IncomingMessage` or `Http2ServerRequest` into a WHATWG
 * `ReadableStream<Uint8Array>` without `Readable.toWeb(req)`'s listener-retention crash
 * when `request.body.cancel()` is followed by `res.end()` (which calls `req.resume()`).
 *
 * Guarantees:
 * - Immediately detaches `'data'`, `'end'`, `'error'`, `'aborted'`, and `'close'`
 *   listeners from `req` on `cancel()` or terminal stream events before pausing `req`.
 * - Never enqueues into a closed/errored `ReadableStreamDefaultController`.
 * - Applies downstream backpressure by pausing `req` when `controller.desiredSize <= 0`
 *   and resuming on `pull()`.
 * - Defers putting `req` into flowing mode until the first `pull()` so unread early
 *   responses (`401`/`403`/`404`/`405`/`413`) avoid pumping unread bytes.
 *
 * @param {import('node:stream').Readable & { complete?: boolean, aborted?: boolean }} req
 * @returns {ReadableStream<Uint8Array>}
 */
export function createSafeNodeRequestBodyStream(req) {
  let closed = false;
  let dataAttached = false;
  /** @type {ReadableStreamDefaultController<Uint8Array> | null} */
  let streamController = null;

  /** @param {Buffer | Uint8Array | string} chunk */
  const onData = (chunk) => {
    if (closed || !streamController) return;
    const buf =
      chunk instanceof Uint8Array
        ? chunk
        : Buffer.from(String(chunk));
    const bytes = Buffer.isBuffer(buf)
      ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      : buf;
    try {
      streamController.enqueue(bytes);
    } catch {
      cleanup();
      return;
    }
    if (!closed && streamController && (streamController.desiredSize ?? 0) <= 0) {
      try {
        req.pause();
      } catch {
        // ignore
      }
    }
  };

  const onEnd = () => {
    if (closed) return;
    const ctrl = streamController;
    cleanup();
    if (ctrl) {
      try {
        ctrl.close();
      } catch {
        // Already closed/errored
      }
    }
  };

  /** @param {unknown} err */
  const onError = (err) => {
    if (closed) return;
    const ctrl = streamController;
    cleanup();
    if (ctrl) {
      try {
        ctrl.error(err);
      } catch {
        // Already closed/errored
      }
    }
  };

  const onAborted = () => {
    if (closed) return;
    const ctrl = streamController;
    cleanup();
    if (ctrl) {
      try {
        ctrl.error(new Error('Request stream aborted'));
      } catch {
        // Already closed/errored
      }
    }
  };

  const onClose = () => {
    if (closed) return;
    const ctrl = streamController;
    cleanup();
    if (ctrl) {
      try {
        if (req.complete || req.readableEnded) {
          ctrl.close();
        } else {
          ctrl.error(new Error('Request stream closed before completion'));
        }
      } catch {
        // Already closed/errored
      }
    }
  };

  const cleanup = () => {
    closed = true;
    streamController = null;
    if (dataAttached) {
      req.off('data', onData);
      dataAttached = false;
    }
    req.off('end', onEnd);
    req.off('error', onError);
    req.off('aborted', onAborted);
    req.off('close', onClose);
  };

  return new ReadableStream(
    {
      start(controller) {
        streamController = controller;
        if (req.readableEnded) {
          closed = true;
          streamController = null;
          controller.close();
          return;
        }
        if (req.destroyed || req.aborted) {
          closed = true;
          streamController = null;
          if (req.errored) {
            controller.error(req.errored);
          } else if (req.complete) {
            controller.close();
          } else {
            controller.error(new Error('Request stream closed before completion'));
          }
          return;
        }
        req.on('end', onEnd);
        req.on('error', onError);
        req.on('aborted', onAborted);
        req.on('close', onClose);
      },
      pull() {
        if (closed) return;
        if (!dataAttached) {
          dataAttached = true;
          req.on('data', onData);
        }
        try {
          req.resume();
        } catch {
          // ignore
        }
      },
      cancel() {
        cleanup();
        try {
          if (!req.destroyed && !req.readableEnded) {
            req.pause();
          }
        } catch {
          // ignore
        }
      },
    },
    { highWaterMark: 0 }
  );
}

/**
 * Schedule graceful socket closure (with 50ms force-destroy fallback) once an HTTP/1.1
 * `ServerResponse` flushes, ensuring keep-alive connections do not linger after `413`
 * or early responses with unread request bodies.
 * @param {http.ServerResponse | import('node:http2').Http2ServerResponse} res
 */
export function scheduleSocketCloseAfterFlush(res) {
  const sock = res.socket;
  if (!sock || sock.destroyed) return;
  const closeNow = () => {
    try {
      if (!sock.destroyed && sock.writable) sock.end();
    } catch {
      // ignore
    }
    const timer = setTimeout(() => {
      try {
        if (!sock.destroyed) sock.destroy();
      } catch {
        // ignore
      }
    }, 50);
    timer.unref();
    sock.once('close', () => clearTimeout(timer));
  };
  if (res.writableFinished) {
    closeNow();
  } else {
    res.once('finish', closeNow);
  }
}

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
 * Detect whether a Node `IncomingMessage` received any duplicate (or omitted) header lines
 * on the wire. Zero allocations on the fast path; returns `false` when `req.headers` has
 * 1-to-1 parity with `req.rawHeaders`.
 * @param {http.IncomingMessage} req
 * @returns {boolean}
 */
export function hasDuplicateNodeRawHeaders(req) {
  const raw = req.rawHeaders;
  if (!Array.isArray(raw) || raw.length === 0) return false;
  let keyCount = 0;
  const headers = req.headers;
  for (const _ in headers) {
    keyCount += 1;
  }
  return raw.length > keyCount * 2;
}

/**
 * Build a WHATWG `Headers` instance from `req.rawHeaders`, preserving and joining duplicate
 * single-value headers (`Authorization`, `Content-Type`, `Referer`, `Proxy-Authorization`, etc.)
 * identically across Request #1 (Web `Request`) and Request #2+ (direct Node fast path).
 * Skips HTTP/2 `:` pseudo-headers cleanly when called with an `Http2ServerRequest`.
 * @param {http.IncomingMessage | import('node:http2').Http2ServerRequest} req
 * @returns {Headers}
 */
export function buildNodeRawHeaders(req) {
  const headers = new Headers();
  const rawHeaders = req.rawHeaders || [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const key = rawHeaders[i];
    const val = rawHeaders[i + 1];
    if (key && key.charCodeAt(0) !== 58 /* ':' */ && val !== undefined) {
      try {
        headers.append(key, val);
      } catch {
        // Ignore malformed header lines
      }
    }
  }
  return headers;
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

  const headers = buildNodeRawHeaders(req);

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

  const ip = req.socket?.remoteAddress || '127.0.0.1';
  return {
    request: new Request(fullUrl, init),
    abortController,
    ip,
  };
}

const UPGRADE_ERROR_GUARD = Symbol.for('nulweld.ws.upgradeErrorGuard');

/**
 * Attach a defensive pre-connect `'error'` listener to an upgrade socket so
 * client resets (`ECONNRESET`, `EPIPE`, etc.) never crash Node before WebSocket
 * takeover or rejection.
 * @param {import('node:stream').Duplex} socket
 */
function attachPreConnectErrorGuard(socket) {
  if (!socket || typeof socket.on !== 'function') return;
  if (typeof (/** @type {any} */ (socket))[UPGRADE_ERROR_GUARD] === 'function') return;
  const onUpgradeSocketError = () => {
    try {
      if (!socket.destroyed) socket.destroy();
    } catch {
      // ignore
    }
  };
  (/** @type {any} */ (socket))[UPGRADE_ERROR_GUARD] = onUpgradeSocketError;
  socket.on('error', onUpgradeSocketError);
}

/**
 * Safely reject an HTTP upgrade socket with a status line without throwing if
 * the socket is already closed, unwritable, or destroyed.
 * @param {import('node:stream').Duplex} socket
 * @param {string} statusLine
 */
function safeRejectUpgradeSocket(socket, statusLine) {
  if (!socket || socket.destroyed) return;
  try {
    if (socket.writable !== false) {
      socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
    }
  } catch {
    // Socket may have errored or closed concurrently
  }
  try {
    if (!socket.destroyed) socket.destroy();
  } catch {
    // ignore
  }
}

/**
 * Stream a standard Web `Response` back onto a Node `http.ServerResponse`.
 * Preserves multi-value `Set-Cookie` headers and streams SSE/chunks without buffering.
 * @param {Response} webResponse
 * @param {http.ServerResponse} res
 * @param {{ closeConnection?: boolean }} [options]
 */
export async function writeWebResponseToNode(webResponse, res, options = {}) {
  const closeConnection = Boolean(options?.closeConnection || webResponse.status === 413);
  const closeSocketAfterFlush = () => {
    if (!closeConnection) return;
    scheduleSocketCloseAfterFlush(res);
  };

  const hasFastBody =
    !webResponse.bodyUsed && Object.prototype.hasOwnProperty.call(webResponse, FAST_RESPONSE_BODY);
  const fastBody = hasFastBody ? /** @type {any} */ (webResponse)[FAST_RESPONSE_BODY] : undefined;

  if (res.writableEnded || res.destroyed) {
    if (!hasFastBody) {
      webResponse.body?.cancel().catch(() => {});
    }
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
  if (closeConnection) {
    outHeaders['connection'] = 'close';
  }

  try {
    res.writeHead(webResponse.status, webResponse.statusText || undefined, outHeaders);
  } catch (err) {
    if (!hasFastBody) {
      webResponse.body?.cancel().catch(() => {});
    }
    if (res.writableEnded || res.destroyed) return;
    throw err;
  }

  // Fast path: non-streaming Response carrying a pre-serialized string/Buffer/Uint8Array/null payload
  if (hasFastBody) {
    try {
      closeSocketAfterFlush();
      if (!res.writableEnded && !res.destroyed) {
        if (
          fastBody === null ||
          (typeof fastBody === 'string' ? fastBody.length === 0 : fastBody.byteLength === 0)
        ) {
          res.end();
        } else {
          res.end(fastBody);
        }
      }
    } catch {
      // Response stream already closed
    }
    return;
  }

  if (!webResponse.body) {
    try {
      closeSocketAfterFlush();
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

  let streamErrored = false;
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
    // Mid-stream read error (upstream failure or client disconnect)
    streamErrored = true;
  } finally {
    res.off('close', onClose);
    reader.releaseLock();
    if (streamErrored) {
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.destroy();
        } catch {
          // Response stream already closed
        }
        try {
          if (res.socket && !res.socket.destroyed) res.socket.destroy();
        } catch {
          // Socket already destroyed
        }
      }
    } else if (!res.writableEnded && !res.destroyed) {
      try {
        closeSocketAfterFlush();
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
    /** Count of currently in-flight HTTP requests (avoids per-request Set/Promise churn). */
    this._inFlightCount = 0;
    /** @type {(() => void) | null} */
    this._drainResolve = null;
    /** Open `text/event-stream` responses: ended on close() so they never hold shutdown for the drain timeout. */
    this._eventStreams = new Set();
    /** @type {Array<(req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => boolean | void | Promise<boolean | void>>} */
    this._upgradeHandlers = [];
    this._closing = false;
    /** @type {Promise<void> | null} */
    this._closePromise = null;
  }

  /**
   * Mark one in-flight request completed and resolve graceful shutdown drain if idle.
   */
  _finishInFlight() {
    this._inFlightCount -= 1;
    if (this._inFlightCount <= 0) {
      this._inFlightCount = 0;
      if (this._drainResolve !== null) {
        const resolve = this._drainResolve;
        this._drainResolve = null;
        resolve();
      }
    }
  }

  /**
   * Register an open `text/event-stream` response so `close()` ends it immediately instead of waiting for drainTimeoutMs.
   * Returns `false` if the server is already shutting down (and destroys `res`).
   * @param {http.ServerResponse} res
   * @returns {boolean}
   */
  _trackEventStream(res) {
    if (this._closing) {
      try {
        res.destroy();
      } catch {
        // ignore
      }
      return false;
    }
    this._eventStreams.add(res);
    res.once('close', () => this._eventStreams.delete(res));
    return true;
  }

  /**
   * Register an HTTP `upgrade` listener (used by zero-dep RFC 6455 WebSocket gateways).
   * @param {(req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => boolean | void | Promise<boolean | void>} handler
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

    const canUseFastPath = isDirectPipelineForwarder(handler);
    /** @type {any} */
    let fastPipeline = null;
    let handshakeAttempted = false;

    const handleWebRequest = async (req, res) => {
      /** @type {Request | null} */
      let webRequest = null;
      try {
        const { request, ip } = incomingMessageToWebRequest(req, this.protocol, res);
        webRequest = request;
        const origRawUrl = req.url || '/';
        const safeRawUrl = /^https?:\/\//i.test(origRawUrl)
          ? origRawUrl.replace(/^https?:\/\/[^/?#\\]+/i, '') || '/'
          : origRawUrl;
        /** @type {any} */
        const meta = { ip, rawUrl: safeRawUrl };
        if (canUseFastPath && !handshakeAttempted) {
          handshakeAttempted = true;
          meta[NODE_PIPELINE_HANDSHAKE] = (pipeline) => {
            if (pipeline && typeof pipeline._handleNodeHttp === 'function') {
              fastPipeline = pipeline;
            }
          };
        }
        const webResponse = await handler(request, meta);
        const hasPotentialBody =
          Boolean(req.headers['transfer-encoding']) ||
          (req.headers['content-length'] !== undefined && Number(req.headers['content-length']) !== 0);
        const closeConnection = webResponse.status === 413 || (!req.complete && hasPotentialBody);
        if (closeConnection && request.body && !request.body.locked) {
          await request.body.cancel().catch(() => {});
        }
        if (/^text\/event-stream\b/i.test(webResponse.headers.get('content-type') || '')) {
          if (!this._trackEventStream(res)) {
            webResponse.body?.cancel().catch(() => {});
            return;
          }
        }
        await writeWebResponseToNode(webResponse, res, { closeConnection });
      } catch (err) {
        if (webRequest?.body && !webRequest.body.locked) {
          await webRequest.body.cancel().catch(() => {});
        }
        writeNodeProtocolError(err, req, res);
      } finally {
        this._finishInFlight();
      }
    };

    const requestListener = (req, res) => {
      req.on('error', noop);
      res.on('error', noop);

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

      this._inFlightCount += 1;
      if (fastPipeline !== null) {
        fastPipeline._handleNodeHttp(req, res, this.protocol, this);
        return;
      }

      handleWebRequest(req, res);
    };

    const serverOpts = { noDelay: true };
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
      if (typeof socket.setNoDelay === 'function') {
        socket.setNoDelay(true);
      }
      this._sockets.add(socket);
      socket.once('close', () => this._sockets.delete(socket));
    });

    this.server.on('upgrade', (req, socket, head) => {
      attachPreConnectErrorGuard(socket);

      if (this._closing) {
        safeRejectUpgradeSocket(socket, '503 Service Unavailable');
        return;
      }

      if (this._upgradeHandlers.length === 0) {
        safeRejectUpgradeSocket(socket, '404 Not Found');
        return;
      }

      const dispatchUpgrades = async () => {
        for (const fn of this._upgradeHandlers) {
          let handled;
          try {
            handled = fn(req, socket, head);
          } catch {
            safeRejectUpgradeSocket(socket, '500 Internal Server Error');
            return;
          }
          if (handled && typeof (/** @type {any} */ (handled)).then === 'function') {
            let asyncResult;
            try {
              asyncResult = await handled;
            } catch {
              safeRejectUpgradeSocket(socket, '500 Internal Server Error');
              return;
            }
            if (asyncResult !== false) return;
            continue;
          }
          if (handled) return;
        }
        safeRejectUpgradeSocket(socket, '404 Not Found');
      };

      dispatchUpgrades().catch(() => {
        safeRejectUpgradeSocket(socket, '500 Internal Server Error');
      });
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

      if (this._inFlightCount > 0) {
        let timer;
        await Promise.race([
          new Promise((resolve) => {
            if (this._inFlightCount <= 0) {
              resolve();
            } else {
              this._drainResolve = resolve;
            }
          }),
          new Promise((resolve) => {
            timer = setTimeout(resolve, drainTimeoutMs);
            timer.unref();
          }),
        ]);
        if (timer) clearTimeout(timer);
        this._drainResolve = null;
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
