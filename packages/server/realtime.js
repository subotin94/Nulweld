// @ts-check
/**
 * Realtime transport layer:
 * 1. Server-Sent Events (`sse(asyncGeneratorOrFn, opts?)`) with heartbeats & `AbortSignal` cleanup.
 * 2. Zero-dependency RFC 6455 WebSocket Server & NestJS-style `defineGateway(path, opts)`
 *    with rooms, broadcast, guards, heartbeats, max payload guard, and `nulweld:ws:message` diagnostics.
 */

import crypto from 'node:crypto';
import diagnostics_channel from 'node:diagnostics_channel';
import { GATEWAY_META, ROUTE_META_KEYS, setOwnMeta } from './metadata.js';
import { Scope, requestContextStorage, runInInjectionContext } from './di.js';
import { ExecutionContext, parseCookies, sanitizeRequestId } from './pipeline.js';
import { resolveClientIp, resolveTrustedProxyHops, safeJsonParse, safeParseSearchParams } from './security.js';
import { normalizePath } from './router.js';
import { createURLPattern, isProductionEnv } from './compat.js';
import { buildNodeRawHeaders } from './http-adapter.js';

export const wsMessageChannel = diagnostics_channel.channel('nulweld:ws:message');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const GATEWAY_DESCRIPTOR_BRAND = Symbol.for('nulweld.gatewayDescriptor');
const UPGRADE_ERROR_GUARD = Symbol.for('nulweld.ws.upgradeErrorGuard');
const WS_KEY_B64_RE = /^[A-Za-z0-9+/]{22}==$/;
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

/**
 * Attach a defensive pre-connect `'error'` listener to an upgrade socket so
 * client disconnects/resets (`ECONNRESET`, `EPIPE`) during handshake/guards
 * never crash Node.js before steady-state handlers take over.
 * @param {import('node:net').Socket} socket
 */
function attachUpgradeErrorGuard(socket) {
  if (!socket || typeof socket.on !== 'function') return;
  if (typeof (/** @type {any} */ (socket))[UPGRADE_ERROR_GUARD] === 'function') return;
  const onPreConnectError = () => {
    try {
      if (!socket.destroyed) socket.destroy();
    } catch {
      // ignore
    }
  };
  (/** @type {any} */ (socket))[UPGRADE_ERROR_GUARD] = onPreConnectError;
  socket.on('error', onPreConnectError);
}

/**
 * Remove the temporary pre-connect `'error'` guard once steady-state error
 * handling is attached.
 * @param {import('node:net').Socket} socket
 */
function detachUpgradeErrorGuard(socket) {
  if (!socket || typeof socket.off !== 'function') return;
  const guard = (/** @type {any} */ (socket))[UPGRADE_ERROR_GUARD];
  if (typeof guard === 'function') {
    socket.off('error', guard);
    delete (/** @type {any} */ (socket))[UPGRADE_ERROR_GUARD];
  }
}

/**
 * Safely reject an HTTP upgrade socket with a status line without throwing if
 * the socket is already closed, unwritable, or destroyed.
 * @param {import('node:net').Socket} socket
 * @param {string} statusLine
 */
function safeRejectSocket(socket, statusLine) {
  if (!socket || socket.destroyed) return;
  try {
    if (socket.writable !== false) {
      socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
    }
  } catch {
    // Socket closed or errored concurrently
  }
  try {
    if (!socket.destroyed) socket.destroy();
  } catch {
    // ignore
  }
}

/**
 * Strictly decode UTF-8 bytes per RFC 6455 §8.1; returns `null` on invalid UTF-8 sequences.
 * @param {Buffer | Uint8Array} buf
 * @returns {string | null}
 */
function decodeUtf8Strict(buf) {
  try {
    return utf8FatalDecoder.decode(buf);
  } catch {
    return null;
  }
}

/**
 * Truncate a UTF-8 string to at most `maxBytes` bytes without splitting multi-byte codepoints.
 * @param {string} str
 * @param {number} maxBytes
 * @returns {Buffer}
 */
function truncateUtf8Bytes(str, maxBytes) {
  const raw = Buffer.from(String(str || ''), 'utf8');
  if (raw.length <= maxBytes) return raw;
  let end = maxBytes;
  while (end > 0 && (raw[end] & 0xc0) === 0x80) {
    end--;
  }
  return raw.subarray(0, end);
}

/**
 * Validate an RFC 6455 §7.4.1 wire close status code.
 * @param {number} code
 * @returns {boolean}
 */
function isValidWireCloseCode(code) {
  if (!Number.isInteger(code)) return false;
  if (code >= 1000 && code <= 1003) return true;
  if (code >= 1007 && code <= 1014) return true;
  if (code >= 3000 && code <= 4999) return true;
  return false;
}

/**
 * Validate a WebSocket `Origin` header against `allowedOrigins` or same-origin `Host`.
 * @param {string | undefined} originHeader
 * @param {string} hostHeader
 * @param {any} allowedOrigins
 * @param {any} req
 * @returns {boolean}
 */
function isWsOriginAllowed(originHeader, hostHeader, allowedOrigins, req, trustProxy = false) {
  const origin = typeof originHeader === 'string' ? originHeader.trim() : '';

  if (allowedOrigins !== undefined) {
    if (allowedOrigins === '*') return true;
    if (allowedOrigins === false) return false;
    if (allowedOrigins === true) {
      return origin.toLowerCase() !== 'null';
    }
    if (!origin) return false;

    if (origin.toLowerCase() === 'null') {
      const explicitNull =
        allowedOrigins === 'null' ||
        (Array.isArray(allowedOrigins) && allowedOrigins.includes('null'));
      if (!explicitNull) return false;
    }

    if (typeof allowedOrigins === 'string') return allowedOrigins === origin;
    if (allowedOrigins instanceof RegExp) {
      if (allowedOrigins.global || allowedOrigins.sticky) allowedOrigins.lastIndex = 0;
      return allowedOrigins.test(origin);
    }
    if (Array.isArray(allowedOrigins)) {
      for (const item of allowedOrigins) {
        if (typeof item === 'string' && item === origin) return true;
        if (item instanceof RegExp) {
          if (item.global || item.sticky) item.lastIndex = 0;
          if (item.test(origin)) return true;
        }
      }
      return false;
    }
    if (typeof allowedOrigins === 'function') {
      try {
        return Boolean(allowedOrigins(origin, req));
      } catch {
        return false;
      }
    }
    return false;
  }

  // Default CSWSH defense when `allowedOrigins` is not specified:
  // Non-browser clients without `Origin` are permitted; browser requests carrying `Origin`
  // MUST match BOTH the target scheme (`https:` for TLS / trusted forwarded HTTPS, `http:` otherwise)
  // AND the target `Host` (hostname + port).
  if (!origin) return true;
  if (origin.toLowerCase() === 'null') return false;
  try {
    const originUrl = new URL(origin);
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false;
    let expectedProtocol = req?.socket?.encrypted ? 'https:' : 'http:';
    const trustProxyHops = resolveTrustedProxyHops(trustProxy);
    if (!req?.socket?.encrypted && trustProxyHops > 0) {
      const fwdProtoRaw = req?.headers?.['x-forwarded-proto'];
      const rawStr = Array.isArray(fwdProtoRaw) ? fwdProtoRaw.join(',') : String(fwdProtoRaw || '');
      const tokens = rawStr
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const fwdProto = tokens.length > 0 ? tokens[Math.max(0, tokens.length - trustProxyHops)] : '';
      if (fwdProto === 'https' || fwdProto === 'wss') {
        expectedProtocol = 'https:';
      }
    }
    if (originUrl.protocol !== expectedProtocol) return false;
    const hostUrl = new URL(`${expectedProtocol}//${hostHeader}`);
    return (
      originUrl.hostname.toLowerCase() === hostUrl.hostname.toLowerCase() &&
      originUrl.port === hostUrl.port
    );
  } catch {
    return false;
  }
}

export const WS_OPCODES = Object.freeze({
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
});

// ============================================================================
// 1. Server-Sent Events (SSE)
// ============================================================================

/**
 * Format a single SSE message chunk according to the EventSource specification.
 * @param {any} item
 * @returns {string}
 */
function formatSseEvent(item) {
  if (item === null || item === undefined) return '';
  if (typeof item === 'object' && ('data' in item || 'event' in item || 'id' in item || 'retry' in item || 'comment' in item)) {
    let chunk = '';
    if (item.comment !== undefined) {
      for (const line of String(item.comment).split(/\r\n|\r|\n/)) {
        chunk += `: ${line}\n`;
      }
    }
    if (item.id !== undefined) chunk += `id: ${String(item.id).replace(/[\r\n]/g, '')}\n`;
    if (item.event !== undefined) chunk += `event: ${String(item.event).replace(/[\r\n]/g, '')}\n`;
    if (typeof item.retry === 'number' && Number.isFinite(item.retry)) {
      chunk += `retry: ${Math.max(0, Math.floor(item.retry))}\n`;
    }
    if ('data' in item) {
      const serialized = typeof item.data === 'string' ? item.data : (JSON.stringify(item.data) ?? '');
      for (const line of serialized.split(/\r\n|\r|\n/)) {
        chunk += `data: ${line}\n`;
      }
    }
    return chunk + '\n';
  }
  const serialized = typeof item === 'string' ? item : (JSON.stringify(item) ?? '');
  return serialized.split(/\r\n|\r|\n/).map((line) => `data: ${line}\n`).join('') + '\n';
}

/**
 * Create a streaming Server-Sent Events Web `Response` from an AsyncGenerator or factory `(signal) => AsyncGenerator`.
 * Uses `ReadableStream` `pull()` backpressure, cleans up external `AbortSignal` listeners, and redacts
 * internal error details in production by default.
 * @param {AsyncIterable<any> | ((signal: AbortSignal) => AsyncIterable<any>)} source
 * @param {{
 *   signal?: AbortSignal,
 *   heartbeatMs?: number,
 *   headers?: Record<string, string>,
 *   retry?: number,
 *   exposeErrors?: boolean,
 * }} [options]
 * @returns {Response}
 */
export function sse(source, options = {}) {
  const externalSignal = options.signal || requestContextStorage.getStore()?.signal;
  const abortController = new AbortController();
  const encoder = new TextEncoder();

  const onExternalAbort = () => abortController.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      abortController.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  /** @type {AsyncIterator<any> | null} */
  let iterator = null;
  /** @type {ReturnType<typeof setInterval> | null} */
  let heartbeatTimer = null;
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
    if (!abortController.signal.aborted) {
      abortController.abort();
    }
    const it = iterator;
    iterator = null;
    if (it && typeof it.return === 'function') {
      Promise.resolve().then(() => it.return()).catch(() => {});
    }
  };

  const stream = new ReadableStream({
    start(controller) {
      if (closed || abortController.signal.aborted) {
        cleanup();
        try {
          controller.close();
        } catch {
          // Already closed
        }
        return;
      }

      const enqueueStr = (str) => {
        if (closed || !str) return;
        try {
          controller.enqueue(encoder.encode(str));
        } catch {
          cleanup();
        }
      };

      if (typeof options.retry === 'number' && Number.isFinite(options.retry)) {
        enqueueStr(`retry: ${Math.max(0, Math.floor(options.retry))}\n\n`);
      }

      const hbMs = options.heartbeatMs ?? 15_000;
      if (hbMs > 0) {
        heartbeatTimer = setInterval(() => {
          if (!closed && controller.desiredSize !== null && controller.desiredSize > 0) {
            enqueueStr(': ping\n\n');
          }
        }, hbMs);
        heartbeatTimer.unref();
      }

      abortController.signal.addEventListener(
        'abort',
        () => {
          cleanup();
          try {
            controller.close();
          } catch {
            // Already closed
          }
        },
        { once: true }
      );
    },
    async pull(controller) {
      if (closed || abortController.signal.aborted) {
        cleanup();
        try {
          controller.close();
        } catch {
          // Already closed
        }
        return;
      }

      try {
        if (!iterator) {
          const iterable = typeof source === 'function' ? source(abortController.signal) : source;
          if (!iterable || typeof iterable[Symbol.asyncIterator] !== 'function') {
            throw new TypeError('sse() requires an AsyncGenerator / AsyncIterable or factory returning one.');
          }
          iterator = iterable[Symbol.asyncIterator]();
        }

        while (!closed && !abortController.signal.aborted) {
          const it = iterator;
          if (!it) break;
          const step = await it.next();
          if (step.done || closed || abortController.signal.aborted) {
            cleanup();
            try {
              controller.close();
            } catch {
              // Already closed
            }
            return;
          }
          const formatted = formatSseEvent(step.value);
          if (formatted) {
            controller.enqueue(encoder.encode(formatted));
            return;
          }
        }
      } catch (err) {
        if (!closed && !abortController.signal.aborted) {
          const exposeErrors = options.exposeErrors ?? !isProductionEnv();
          const msg = exposeErrors && /** @type {Error} */ (err)?.message
            ? /** @type {Error} */ (err).message
            : 'Stream error';
          try {
            controller.enqueue(encoder.encode(formatSseEvent({ event: 'error', data: { message: msg } })));
          } catch {
            // Stream closed
          }
        }
        cleanup();
        try {
          controller.close();
        } catch {
          // Already closed
        }
      }
    },
    cancel() {
      cleanup();
    },
  });

  const headers = new Headers(options.headers || {});
  headers.set('Content-Type', 'text/event-stream; charset=utf-8');
  headers.set('Cache-Control', 'no-cache, no-transform');
  headers.set('Connection', 'keep-alive');
  headers.set('X-Accel-Buffering', 'no');

  return new Response(stream, { status: 200, headers });
}

// ============================================================================
// 2. Zero-Dependency RFC 6455 WebSocket Engine & `defineGateway`
// ============================================================================

/**
 * Compute RFC 6455 `Sec-WebSocket-Accept` handshake value.
 * @param {string} key
 * @returns {string}
 */
export function computeWebSocketAccept(key) {
  return crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
}

/**
 * Encode an RFC 6455 WebSocket frame.
 * Server-to-client frames use `mask = false`; client frames use `mask = true`.
 * @param {number} opcode
 * @param {Buffer | Uint8Array | string} payload
 * @param {{ fin?: boolean, mask?: boolean }} [options]
 * @returns {Buffer}
 */
export function encodeWsFrame(opcode, payload = Buffer.alloc(0), options = {}) {
  const fin = options.fin !== false ? 0x80 : 0x00;
  const masked = Boolean(options.mask);
  const data = Buffer.isBuffer(payload)
    ? payload
    : typeof payload === 'string'
      ? Buffer.from(payload, 'utf8')
      : Buffer.from(payload);

  const len = data.length;
  let headerLen = 2;
  if (len >= 126 && len <= 65535) headerLen += 2;
  else if (len > 65535) headerLen += 8;

  const maskBytesLen = masked ? 4 : 0;
  const frame = Buffer.allocUnsafe(headerLen + maskBytesLen + len);

  frame[0] = fin | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0x00;

  if (len < 126) {
    frame[1] = maskBit | len;
  } else if (len <= 65535) {
    frame[1] = maskBit | 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = maskBit | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }

  let offset = headerLen;
  if (masked) {
    const maskKey = crypto.randomBytes(4);
    maskKey.copy(frame, offset);
    offset += 4;
    for (let i = 0; i < len; i++) {
      frame[offset + i] = data[i] ^ maskKey[i & 3];
    }
  } else {
    data.copy(frame, offset);
  }
  return frame;
}

/**
 * Represents a single live RFC 6455 WebSocket client connection.
 */
export class WebSocketConnection {
  /**
   * @param {{
   *   socket: import('node:net').Socket,
   *   gateway: WebSocketGatewayRuntime,
   *   request: Request,
   *   params: Record<string, string>,
   *   query: Record<string, any>,
   *   user?: any,
   *   maxPayloadBytes: number,
   *   maxFragments?: number,
   *   maxBufferedBytes?: number,
   * }} init
   */
  constructor(init) {
    this.id = crypto.randomUUID();
    this.socket = init.socket;
    this._gateway = init.gateway;
    this.request = init.request;
    this.params = init.params;
    this.query = init.query;
    this.user = init.user;
    this.maxPayloadBytes = init.maxPayloadBytes;
    this.maxFragments = init.maxFragments ?? 128;
    const defaultMaxBuffered = Math.max(1024 * 1024, (init.maxPayloadBytes ?? 1024 * 1024) * 2);
    this.maxBufferedBytes = init.maxBufferedBytes ?? defaultMaxBuffered;
    /** @type {Set<string>} */
    this.rooms = new Set();
    this.isAlive = true;
    this.readyState = 1; // 1 = OPEN, 2 = CLOSING, 3 = CLOSED

    /** @type {Buffer[]} */
    this._recvChunks = [];
    this._recvOffset = 0;
    this._recvBytes = 0;
    /** @type {number | null} */
    this._fragOpcode = null;
    /** @type {Buffer[]} */
    this._fragChunks = [];
    this._fragTotalBytes = 0;
    this._fragCount = 0;
  }

  /**
   * Compatibility accessor for inspecting currently queued receive bytes.
   * @returns {Buffer}
   */
  get _recvBuf() {
    if (this._recvBytes === 0) return Buffer.alloc(0);
    if (this._recvChunks.length === 1) {
      return this._recvChunks[0].subarray(this._recvOffset);
    }
    const first = this._recvChunks[0].subarray(this._recvOffset);
    return Buffer.concat([first, ...this._recvChunks.slice(1)], this._recvBytes);
  }

  /**
   * Write a pre-encoded WebSocket frame while enforcing `maxBufferedBytes` backpressure.
   * @param {Buffer} frame
   * @returns {boolean}
   */
  _writeFrame(frame) {
    if (this.readyState !== 1 || this.socket.destroyed || this.socket.writable === false) return false;
    const queued = typeof this.socket.writableLength === 'number' ? this.socket.writableLength : 0;
    if (queued + frame.length > this.maxBufferedBytes) {
      this.close(1008, 'Write buffer limit exceeded', { destroy: true });
      this._gateway?._detachClient?.(this);
      return false;
    }
    try {
      this.socket.write(frame);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Peek a single byte at logical index `idx` across the chunk queue without concatenating.
   * @param {number} idx
   * @returns {number}
   */
  _peekByte(idx) {
    let rem = idx + this._recvOffset;
    for (let i = 0; i < this._recvChunks.length; i++) {
      const c = this._recvChunks[i];
      if (rem < c.length) return c[rem];
      rem -= c.length;
    }
    return 0;
  }

  /**
   * Peek a 16-bit big-endian unsigned integer at logical offset `idx`.
   * @param {number} idx
   * @returns {number}
   */
  _peekUInt16BE(idx) {
    return (this._peekByte(idx) << 8) | this._peekByte(idx + 1);
  }

  /**
   * Peek a 64-bit big-endian unsigned integer at logical offset `idx`.
   * @param {number} idx
   * @returns {bigint}
   */
  _peekBigUInt64BE(idx) {
    let val = 0n;
    for (let i = 0; i < 8; i++) {
      val = (val << 8n) | BigInt(this._peekByte(idx + i));
    }
    return val;
  }

  /**
   * Consume exactly `count` bytes from the front of the chunk queue.
   * @param {number} count
   * @returns {Buffer}
   */
  _consumeBytes(count) {
    if (count === 0) return Buffer.alloc(0);
    const first = this._recvChunks[0];
    const avail = first.length - this._recvOffset;
    if (avail >= count) {
      const slice = first.subarray(this._recvOffset, this._recvOffset + count);
      this._recvOffset += count;
      this._recvBytes -= count;
      if (this._recvOffset >= first.length) {
        this._recvChunks.shift();
        this._recvOffset = 0;
      }
      return slice;
    }

    const out = Buffer.allocUnsafe(count);
    let written = 0;
    while (written < count && this._recvChunks.length > 0) {
      const chunk = this._recvChunks[0];
      const chunkAvail = chunk.length - this._recvOffset;
      const take = Math.min(chunkAvail, count - written);
      chunk.copy(out, written, this._recvOffset, this._recvOffset + take);
      written += take;
      this._recvOffset += take;
      this._recvBytes -= take;
      if (this._recvOffset >= chunk.length) {
        this._recvChunks.shift();
        this._recvOffset = 0;
      }
    }
    return out;
  }

  /**
   * Send a text string, binary Buffer, or JSON-serializable object.
   * @param {string | Buffer | Uint8Array | Record<string, any>} data
   */
  send(data) {
    if (this.readyState !== 1 || this.socket.destroyed) return;
    if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
      this._writeFrame(encodeWsFrame(WS_OPCODES.BINARY, data));
      return;
    }
    const text = typeof data === 'string' ? data : (JSON.stringify(data) ?? '');
    this._writeFrame(encodeWsFrame(WS_OPCODES.TEXT, text));
  }

  /** @param {any} obj */
  sendJson(obj) {
    this.send(JSON.stringify(obj) ?? 'null');
  }

  /** @param {string | Buffer | Uint8Array} [payload] */
  ping(payload = Buffer.alloc(0)) {
    if (this.readyState !== 1 || this.socket.destroyed) return;
    const buf = Buffer.isBuffer(payload)
      ? payload
      : typeof payload === 'string'
        ? Buffer.from(payload, 'utf8')
        : Buffer.from(payload);
    if (buf.length > 125) {
      throw new RangeError(`WebSocket ping payload exceeds RFC 6455 125-byte limit (${buf.length} bytes).`);
    }
    this._writeFrame(encodeWsFrame(WS_OPCODES.PING, buf));
  }

  /** @param {string | Buffer | Uint8Array} [payload] */
  pong(payload = Buffer.alloc(0)) {
    if (this.readyState !== 1 || this.socket.destroyed) return;
    const buf = Buffer.isBuffer(payload)
      ? payload
      : typeof payload === 'string'
        ? Buffer.from(payload, 'utf8')
        : Buffer.from(payload);
    if (buf.length > 125) {
      throw new RangeError(`WebSocket pong payload exceeds RFC 6455 125-byte limit (${buf.length} bytes).`);
    }
    this._writeFrame(encodeWsFrame(WS_OPCODES.PONG, buf));
  }

  /**
   * Join a named room on this gateway.
   * @param {string} room
   */
  join(room) {
    this._gateway.join(this, room);
  }

  /**
   * Leave a named room on this gateway.
   * @param {string} room
   */
  leave(room) {
    this._gateway.leave(this, room);
  }

  /**
   * Send an RFC 6455 Close frame, release internal buffers, and close/destroy the socket cleanly
   * with a bounded destroy timeout on both forced and graceful closes.
   * @param {number} [code]
   * @param {string} [reason]
   * @param {{ destroy?: boolean, closeTimeoutMs?: number }} [options]
   */
  close(code = 1000, reason = '', options = {}) {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    this._recvChunks = [];
    this._recvOffset = 0;
    this._recvBytes = 0;
    this._fragChunks = [];
    this._fragOpcode = null;
    this._fragTotalBytes = 0;
    this._fragCount = 0;

    const wireCode = isValidWireCloseCode(code) ? code : 1000;
    const reasonBuf = truncateUtf8Bytes(reason, 123);
    const body = Buffer.allocUnsafe(2 + reasonBuf.length);
    body.writeUInt16BE(wireCode, 0);
    reasonBuf.copy(body, 2);
    const forceDestroy =
      Boolean(options.destroy) ||
      wireCode === 1002 ||
      wireCode === 1007 ||
      wireCode === 1008 ||
      wireCode === 1009;

    if (!this.socket.destroyed) {
      if (forceDestroy && typeof this.socket.pause === 'function') {
        this.socket.pause();
      }
      try {
        const frame = encodeWsFrame(WS_OPCODES.CLOSE, body);
        const timeoutMs = forceDestroy ? 50 : (options.closeTimeoutMs ?? 1000);
        const destroyTimer = setTimeout(() => {
          if (!this.socket.destroyed) this.socket.destroy();
        }, timeoutMs);
        destroyTimer.unref();
        this.socket.once('close', () => clearTimeout(destroyTimer));

        if (forceDestroy) {
          this.socket.end(frame, () => {
            clearTimeout(destroyTimer);
            if (!this.socket.destroyed) this.socket.destroy();
          });
        } else {
          this.socket.end(frame);
        }
      } catch {
        if (!this.socket.destroyed) this.socket.destroy();
      }
    }
    this.readyState = 3;
  }

  /**
   * Process incoming TCP bytes, decoding RFC 6455 frames with strict masking,
   * chunk-queue framing (no O(N^2) Buffer.concat), fragment count caps,
   * close-code validation, fatal UTF-8 validation, and max payload enforcement.
   * @param {Buffer} chunk
   * @param {(msg: string | Buffer, info: { opcode: number, isBinary: boolean }) => void} onMessage
   * @param {(code: number, reason: string) => void} onClose
   */
  _onData(chunk, onMessage, onClose) {
    if (this.readyState >= 2 || !chunk || chunk.length === 0) return;
    this._recvChunks.push(chunk);
    this._recvBytes += chunk.length;

    while (this._recvBytes >= 2) {
      const b0 = this._peekByte(0);
      const b1 = this._peekByte(1);
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      const rawPayloadLen = b1 & 0x7f;

      if (rsv !== 0) {
        this.close(1002, 'Non-zero RSV bits', { destroy: true });
        return;
      }

      // RFC 6455 Section 5.1: client frames MUST be masked
      if (!masked) {
        this.close(1002, 'Client frames must be masked', { destroy: true });
        return;
      }

      // RFC 6455 Section 5.5: control frames MUST NOT be fragmented and MUST use 7-bit length <= 125
      // (rejecting non-minimal extended lengths 126/127 as well as oversized control payloads)
      const isControl = opcode >= 0x8;
      if (isControl && (!fin || rawPayloadLen > 125)) {
        this.close(1002, 'Invalid control frame', { destroy: true });
        return;
      }

      // RFC 6455 Section 5.2 & 5.4: reject unknown/reserved opcodes and illegal fragmentation transitions
      // immediately from the 2-byte header BEFORE buffering any payload bytes (`websockets/ws#1874`, `#1350`).
      if (
        opcode !== WS_OPCODES.CONTINUATION &&
        opcode !== WS_OPCODES.TEXT &&
        opcode !== WS_OPCODES.BINARY &&
        opcode !== WS_OPCODES.CLOSE &&
        opcode !== WS_OPCODES.PING &&
        opcode !== WS_OPCODES.PONG
      ) {
        this.close(1002, `Unsupported opcode ${opcode}`, { destroy: true });
        return;
      }
      if (opcode === WS_OPCODES.CONTINUATION && this._fragOpcode === null) {
        this.close(1002, 'Unexpected continuation frame', { destroy: true });
        return;
      }
      if ((opcode === WS_OPCODES.TEXT || opcode === WS_OPCODES.BINARY) && this._fragOpcode !== null) {
        this.close(1002, 'Unexpected data frame during fragmented message', { destroy: true });
        return;
      }

      let payloadLen = rawPayloadLen;
      let offset = 2;
      if (payloadLen === 126) {
        if (this._recvBytes < 4) return;
        payloadLen = this._peekUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._recvBytes < 10) return;
        // RFC 6455 Section 5.2: the most significant bit of 64-bit extended payload length MUST be 0
        if ((this._peekByte(2) & 0x80) !== 0) {
          this.close(1002, 'Invalid 64-bit payload length', { destroy: true });
          return;
        }
        const bigLen = this._peekBigUInt64BE(2);
        if (bigLen > BigInt(Number.MAX_SAFE_INTEGER) || bigLen > BigInt(this.maxPayloadBytes)) {
          this.close(1009, 'Message Too Big', { destroy: true });
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this.maxPayloadBytes) {
        this.close(1009, 'Message Too Big', { destroy: true });
        return;
      }

      const frameTotalLen = offset + 4 + payloadLen;
      if (this._recvBytes < frameTotalLen) {
        // Wait for more TCP bytes
        return;
      }

      // Consume header + mask + payload from chunk queue
      this._consumeBytes(offset);
      const maskKey = this._consumeBytes(4);
      const maskedData = this._consumeBytes(payloadLen);
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = maskedData[i] ^ maskKey[i & 3];
      }

      // Handle control frames immediately (can be interleaved inside fragmented messages)
      if (opcode === WS_OPCODES.PING) {
        this.isAlive = true;
        this.pong(payload);
        continue;
      }
      if (opcode === WS_OPCODES.PONG) {
        this.isAlive = true;
        continue;
      }
      if (opcode === WS_OPCODES.CLOSE) {
        if (payload.length === 1) {
          this.close(1002, 'Invalid close frame payload length', { destroy: true });
          onClose(1002, 'Invalid close frame payload length');
          return;
        }
        if (payload.length === 0) {
          this.close(1000, '');
          onClose(1005, '');
          return;
        }
        const code = payload.readUInt16BE(0);
        if (!isValidWireCloseCode(code)) {
          this.close(1002, 'Invalid close status code', { destroy: true });
          onClose(1002, 'Invalid close status code');
          return;
        }
        const reason = payload.length > 2 ? decodeUtf8Strict(payload.subarray(2)) : '';
        if (reason === null) {
          this.close(1007, 'Invalid UTF-8 in close reason', { destroy: true });
          onClose(1007, 'Invalid UTF-8 in close reason');
          return;
        }
        this.close(code, reason);
        onClose(code, reason);
        return;
      }

      // Data frames (TEXT, BINARY, CONTINUATION)
      if (opcode === WS_OPCODES.TEXT || opcode === WS_OPCODES.BINARY) {
        if (this._fragOpcode !== null) {
          this.close(1002, 'Unexpected data frame during fragmented message', { destroy: true });
          return;
        }
        if (fin) {
          const isBinary = opcode === WS_OPCODES.BINARY;
          if (isBinary) {
            onMessage(payload, { opcode, isBinary: true });
          } else {
            const text = decodeUtf8Strict(payload);
            if (text === null) {
              this.close(1007, 'Invalid UTF-8 payload', { destroy: true });
              return;
            }
            onMessage(text, { opcode, isBinary: false });
          }
        } else {
          this._fragOpcode = opcode;
          this._fragChunks = [payload];
          this._fragTotalBytes = payload.length;
          this._fragCount = 1;
        }
      } else if (opcode === WS_OPCODES.CONTINUATION) {
        if (this._fragOpcode === null) {
          this.close(1002, 'Unexpected continuation frame', { destroy: true });
          return;
        }
        this._fragCount += 1;
        if (this._fragCount > this.maxFragments) {
          this.close(1009, 'Too many message fragments', { destroy: true });
          return;
        }
        this._fragTotalBytes += payload.length;
        if (this._fragTotalBytes > this.maxPayloadBytes) {
          this.close(1009, 'Fragmented message exceeds maxPayloadBytes', { destroy: true });
          return;
        }
        this._fragChunks.push(payload);
        if (fin) {
          const combined = Buffer.concat(this._fragChunks, this._fragTotalBytes);
          const origOp = this._fragOpcode;
          this._fragOpcode = null;
          this._fragChunks = [];
          this._fragTotalBytes = 0;
          this._fragCount = 0;
          const isBinary = origOp === WS_OPCODES.BINARY;
          if (isBinary) {
            onMessage(combined, { opcode: origOp, isBinary: true });
          } else {
            const text = decodeUtf8Strict(combined);
            if (text === null) {
              this.close(1007, 'Invalid UTF-8 payload', { destroy: true });
              return;
            }
            onMessage(text, { opcode: origOp, isBinary: false });
          }
        }
      } else {
        this.close(1002, `Unsupported opcode ${opcode}`, { destroy: true });
        return;
      }
    }
  }
}

/**
 * Define a NestJS-style zero-compile WebSocket Gateway (`defineGateway`).
 * @param {string} path
 * @param {{
 *   name?: string,
 *   guards?: any[],
 *   public?: boolean,
 *   allowedOrigins?: string | string[] | RegExp | boolean | ((origin: string, req: any) => boolean),
 *   trustProxy?: boolean | number,
 *   maxPayloadBytes?: number,
 *   maxFragments?: number,
 *   maxBufferedBytes?: number,
 *   heartbeatIntervalMs?: number,
 *   authenticate?: (token: string | null, ctx: any) => any,
 *   authCloseCode?: number,
 *   authCloseReason?: string,
 *   tokenQueryParam?: string,
 *   events?: Record<string, (client: WebSocketConnection, data: any, gw: WebSocketGatewayRuntime) => any>,
 *   setup?: () => {
 *     onConnect?: (client: WebSocketConnection, gw: WebSocketGatewayRuntime) => any,
 *     onMessage?: (client: WebSocketConnection, data: any, gw: WebSocketGatewayRuntime) => any,
 *     onDisconnect?: (client: WebSocketConnection, info: { code: number, reason: string }, gw: WebSocketGatewayRuntime) => any,
 *     onError?: (client: WebSocketConnection, err: Error, gw: WebSocketGatewayRuntime) => any,
 *   },
 *   onConnect?: (client: WebSocketConnection, gw: WebSocketGatewayRuntime) => any,
 *   onMessage?: (client: WebSocketConnection, data: any, gw: WebSocketGatewayRuntime) => any,
 *   onDisconnect?: (client: WebSocketConnection, info: { code: number, reason: string }, gw: WebSocketGatewayRuntime) => any,
 *   onError?: (client: WebSocketConnection, err: Error, gw: WebSocketGatewayRuntime) => any,
 * }} options
 */
export function defineGateway(path, options) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('defineGateway(path, options) requires an options object.');
  }
  const maxPayloadBytes = options.maxPayloadBytes ?? 1024 * 1024; // 1 MB default
  const maxBufferedBytes = options.maxBufferedBytes ?? Math.max(1024 * 1024, maxPayloadBytes * 2);
  const descriptor = {
    [GATEWAY_DESCRIPTOR_BRAND]: true,
    path: normalizePath(path || '/ws'),
    name: options.name || `Gateway(${path || '/ws'})`,
    guards: Array.isArray(options.guards) ? [...options.guards] : [],
    public: options.public === true,
    allowedOrigins: options.allowedOrigins,
    trustProxy: typeof options.trustProxy === 'number' ? options.trustProxy : Boolean(options.trustProxy),
    maxPayloadBytes,
    maxFragments: options.maxFragments ?? 128,
    maxBufferedBytes,
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? 30_000,
    authenticate: options.authenticate,
    authCloseCode: options.authCloseCode,
    authCloseReason: options.authCloseReason,
    tokenQueryParam: options.tokenQueryParam,
    events: options.events,
    setup: options.setup,
    onConnect: options.onConnect,
    onMessage: options.onMessage,
    onDisconnect: options.onDisconnect,
    onError: options.onError,
    onModuleInit: options.onModuleInit,
    onInit: options.onInit,
    onApplicationBootstrap: options.onApplicationBootstrap,
    beforeApplicationShutdown: options.beforeApplicationShutdown,
    onModuleDestroy: options.onModuleDestroy,
    onDestroy: options.onDestroy,
    onApplicationShutdown: options.onApplicationShutdown,
  };
  setOwnMeta(descriptor, GATEWAY_META, descriptor);
  return descriptor;
}

/**
 * Live WebSocket Gateway runtime managing connected clients, rooms, broadcasting, and heartbeats.
 */
export class WebSocketGatewayRuntime {
  /**
   * @param {any} definition
   * @param {any} moduleNode
   * @param {import('./module.js').ModuleContainer} container
   * @param {any} [precomputedHandlers]
   */
  constructor(definition, moduleNode, container, precomputedHandlers = undefined) {
    this.path = normalizePath(definition.path || '/ws');
    this.name = definition.name || `Gateway(${this.path})`;
    this.moduleNode = moduleNode;
    this.container = container;
    this.guards = Array.isArray(definition.guards) ? definition.guards : [];
    this.isPublic = definition.public === true;
    /**
     * Supplies the application's global guards (`app.useGlobalGuards(...)`). Wired by `ResolveServerApp`
     * so upgrades run the same global guards as HTTP routes; read lazily on every upgrade because
     * global guards may be registered after the gateway is.
     * @type {(() => any[]) | null}
     */
    this.getGlobalGuards = null;
    this.allowedOrigins = definition.allowedOrigins;
    this.trustProxy = typeof definition.trustProxy === 'number' ? definition.trustProxy : Boolean(definition.trustProxy);
    this.maxPayloadBytes = definition.maxPayloadBytes ?? 1024 * 1024;
    this.maxFragments = definition.maxFragments ?? 128;
    this.maxBufferedBytes = definition.maxBufferedBytes ?? Math.max(1024 * 1024, this.maxPayloadBytes * 2);
    this.heartbeatIntervalMs = definition.heartbeatIntervalMs ?? 30_000;
    this._pattern = createURLPattern({ pathname: this.path });
    this.authenticate = typeof definition.authenticate === 'function' ? definition.authenticate : null;
    this.authCloseCode = isValidWireCloseCode(definition.authCloseCode) ? definition.authCloseCode : 4001;
    this.authCloseReason = String(definition.authCloseReason ?? 'Unauthorized');
    this.tokenQueryParam = definition.tokenQueryParam ?? 'token';

    const gwStack = [{ token: definition, name: this.name, scope: Scope.SINGLETON }];
    const handlers = precomputedHandlers !== undefined
      ? precomputedHandlers
      : typeof definition.setup === 'function'
        ? runInInjectionContext((t, o) => container.resolveSync(t, moduleNode, o, gwStack), () => definition.setup())
        : definition;
    this.handlers = handlers || {};

    /** @type {Set<WebSocketConnection>} */
    this.clients = new Set();
    /** @type {Map<string, Set<WebSocketConnection>>} */
    this.rooms = new Map();
    /** @type {ReturnType<typeof setInterval> | null} */
    this._heartbeatTimer = null;

    if (this.heartbeatIntervalMs > 0) {
      this._heartbeatTimer = setInterval(() => this._runHeartbeat(), this.heartbeatIntervalMs);
      this._heartbeatTimer.unref();
    }
  }

  /**
   * Match an upgrade request pathname against this gateway's path pattern.
   * @param {string} pathname
   * @returns {Record<string, string> | null}
   */
  match(pathname) {
    const norm = normalizePath(pathname);
    const res = this._pattern.exec({ pathname: norm });
    if (!res) {
      return null;
    }
    const groups = res.pathname?.groups || {};
    /** @type {Record<string, string>} */
    const params = Object.create(null);
    for (const [k, v] of Object.entries(groups)) {
      if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype' && v !== undefined) {
        if (v.includes('%')) {
          try {
            params[k] = decodeURIComponent(v);
          } catch {
            return null;
          }
        } else {
          params[k] = v;
        }
      }
    }
    return params;
  }

  /**
   * @param {WebSocketConnection} client
   * @param {string} room
   */
  join(client, room) {
    let set = this.rooms.get(room);
    if (!set) {
      set = new Set();
      this.rooms.set(room, set);
    }
    set.add(client);
    client.rooms.add(room);
  }

  /**
   * @param {WebSocketConnection} client
   * @param {string} room
   */
  leave(client, room) {
    const set = this.rooms.get(room);
    if (set) {
      set.delete(client);
      if (set.size === 0) this.rooms.delete(room);
    }
    client.rooms.delete(room);
  }

  /**
   * Remove a client from all rooms and active set.
   * @param {WebSocketConnection} client
   */
  _detachClient(client) {
    this.clients.delete(client);
    for (const room of client.rooms) {
      const set = this.rooms.get(room);
      if (set) {
        set.delete(client);
        if (set.size === 0) this.rooms.delete(room);
      }
    }
    client.rooms.clear();
  }

  /**
   * Broadcast a message to all connected clients on this gateway.
   * @param {any} data
   * @param {{ exclude?: WebSocketConnection }} [opts]
   */
  broadcast(data, opts = {}) {
    for (const client of this.clients) {
      if (opts.exclude && client === opts.exclude) continue;
      client.send(data);
    }
  }

  /**
   * Broadcast a message to all clients inside a specific room.
   * @param {string} room
   * @param {any} data
   * @param {{ exclude?: WebSocketConnection }} [opts]
   */
  broadcastToRoom(room, data, opts = {}) {
    const set = this.rooms.get(room);
    if (!set) return;
    for (const client of set) {
      if (opts.exclude && client === opts.exclude) continue;
      client.send(data);
    }
  }

  /**
   * Fluent room broadcaster (`gw.to('orders').emit(payload)`).
   * @param {string} room
   */
  to(room) {
    return {
      emit: (data, opts) => this.broadcastToRoom(room, data, opts),
      broadcast: (data, opts) => this.broadcastToRoom(room, data, opts),
    };
  }

  _runHeartbeat() {
    for (const client of this.clients) {
      if (!client.isAlive) {
        this._detachClient(client);
        client.socket.destroy();
        continue;
      }
      client.isAlive = false;
      client.ping();
    }
  }

  /**
   * Upgrade an HTTP request socket to RFC 6455 WebSocket after executing global and gateway guards.
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:net').Socket} socket
   * @param {Buffer} head
   * @param {Record<string, string>} params
   */
  async handleUpgrade(req, socket, head, params) {
    attachUpgradeErrorGuard(socket);
    if (!socket || socket.destroyed) return;

    const method = String(req.method || '').toUpperCase();
    const upgradeTokens = String(req.headers.upgrade || '')
      .toLowerCase()
      .split(',')
      .map((s) => s.trim());
    const connectionTokens = String(req.headers.connection || '')
      .toLowerCase()
      .split(',')
      .map((s) => s.trim());
    const wsKeyRaw = req.headers['sec-websocket-key'];
    const wsKey = typeof wsKeyRaw === 'string' ? wsKeyRaw.trim() : '';
    const wsVersion = String(req.headers['sec-websocket-version'] || '').trim();

    const validKey =
      WS_KEY_B64_RE.test(wsKey) &&
      Buffer.from(wsKey, 'base64').length === 16 &&
      Buffer.from(wsKey, 'base64').toString('base64') === wsKey;

    if (
      method !== 'GET' ||
      !upgradeTokens.includes('websocket') ||
      !connectionTokens.includes('upgrade') ||
      wsVersion !== '13' ||
      !validKey
    ) {
      safeRejectSocket(socket, '400 Bad Request');
      return;
    }

    const rawHost = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
    const host = rawHost === undefined ? '127.0.0.1' : String(rawHost).trim();
    if (!host || /[\s/\\?#@\x00-\x1f\x7f]/.test(host)) {
      safeRejectSocket(socket, '400 Bad Request');
      return;
    }

    const originHeader = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
    if (!isWsOriginAllowed(originHeader, host, this.allowedOrigins, req, this.trustProxy)) {
      safeRejectSocket(socket, '403 Forbidden');
      return;
    }

    let url;
    let headers;
    let webRequest;
    try {
      const rawReqUrl = req.url || '/';
      const proto = req.socket?.encrypted ? 'https' : 'http';
      if (/^https?:\/\//i.test(rawReqUrl)) {
        const authPart = rawReqUrl.replace(/^https?:\/\//i, '').split(/[/?#]/, 1)[0];
        if (authPart.includes('@')) {
          throw new Error('Userinfo in absolute WS request target is not allowed');
        }
        url = new URL(rawReqUrl);
        if (url.username || url.password || url.protocol.toLowerCase() !== `${proto}:`) {
          throw new Error('Invalid absolute WS request target');
        }
        if (req.headers.host !== undefined) {
          const expectedHost = new URL(`${url.protocol}//${host}`).host.toLowerCase();
          if (url.host.toLowerCase() !== expectedHost) {
            throw new Error('Absolute WS request target host mismatches Host header');
          }
        }
      } else {
        if (rawReqUrl.startsWith('//')) {
          throw new Error('Protocol-relative WS request target is not allowed');
        }
        const pathPart = rawReqUrl.startsWith('/') ? rawReqUrl : `/${rawReqUrl}`;
        url = new URL(`${proto}://${host}${pathPart}`);
      }
      if (Array.isArray(req.rawHeaders) && req.rawHeaders.length > 0) {
        headers = buildNodeRawHeaders(req);
      } else {
        headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (v === undefined) continue;
          headers.set(k, Array.isArray(v) ? v.join(', ') : v);
        }
      }
      webRequest = new Request(url.href, { method: 'GET', headers });
    } catch {
      safeRejectSocket(socket, '400 Bad Request');
      return;
    }

    const requestId = sanitizeRequestId(headers.get('x-request-id'));

    let query = {};
    try {
      query = safeParseSearchParams(url.searchParams, 'websocket query');
    } catch {
      safeRejectSocket(socket, '400 Bad Request');
      return;
    }

    const abortController = new AbortController();
    const onPreConnectAbort = () => {
      if (!abortController.signal.aborted) {
        abortController.abort(new Error('WebSocket client disconnected during upgrade'));
      }
    };
    socket.once('close', onPreConnectAbort);
    socket.once('error', onPreConnectAbort);
    if (socket.destroyed) {
      onPreConnectAbort();
    }

    const socketIp = req.socket?.remoteAddress || '127.0.0.1';
    const ip = this.trustProxy
      ? resolveClientIp(socketIp, headers.get('x-forwarded-for'), this.trustProxy)
      : socketIp;
    const ctx = new ExecutionContext({
      request: webRequest,
      url,
      requestId,
      signal: abortController.signal,
      ip,
      query,
      cookies: parseCookies(headers.get('cookie')),
    });
    ctx.params = params;
    // `public: true` marks the upgrade like a `@Public()` route, so public-aware guards (the built-in
    // `AuthGuard`) let it through. A gateway with `authenticate` does its own handshake auth below
    // (failing closed), so it is marked public for the GLOBAL guards only: browsers cannot send an
    // `Authorization` header on an upgrade, which a global `AuthGuard` would otherwise demand. The
    // gateway's own `guards` were listed on purpose and always see the gateway's real metadata.
    const gatewayMeta = this.isPublic ? { ...ctx.meta, [ROUTE_META_KEYS.PUBLIC]: true } : ctx.meta;
    const globalGuardMeta = this.authenticate ? { ...gatewayMeta, [ROUTE_META_KEYS.PUBLIC]: true } : gatewayMeta;
    ctx.meta = gatewayMeta;

    // Run global guards, then gateway guards, inside an active RequestContext ALS store (failing CLOSED on invalid guards)
    const contextState = {
      requestId,
      traceId: undefined,
      user: undefined,
      tenantId: undefined,
      signal: abortController.signal,
      startTime: performance.now(),
      method: 'GET',
      pathname: url.pathname,
      store: new Map(),
      requestScopedInstances: new Map(),
      requestScopedPending: new Map(),
    };

    let authFailed = false;
    try {
      const guardPassed = await requestContextStorage.run(contextState, async () => {
        const globalGuards = typeof this.getGlobalGuards === 'function' ? this.getGlobalGuards() || [] : [];
        const guardQueue = [
          ...globalGuards.map((rawGuard) => ({ rawGuard, meta: globalGuardMeta, isGlobal: true })),
          ...this.guards.map((rawGuard) => ({ rawGuard, meta: gatewayMeta, isGlobal: false })),
        ];
        for (const { rawGuard, meta, isGlobal } of guardQueue) {
          if (socket.destroyed) return false;
          ctx.meta = meta;
          const guard = await this.container.resolvePipelineComponentAsync(rawGuard, this.moduleNode, { isGlobal });
          if (!guard) return false;
          let ok;
          if (typeof guard.canActivate === 'function') {
            ok = await guard.canActivate(ctx);
          } else if (typeof guard === 'function') {
            ok = await guard(ctx);
          } else {
            return false;
          }
          if (!ok) return false;
        }
        ctx.meta = gatewayMeta;
        return true;
      });
      if (!guardPassed) {
        safeRejectSocket(socket, '403 Forbidden');
        return;
      }
      if (this.authenticate) {
        // Handshake auth: `Authorization: Bearer <token>` header, else `?token=` query. Browsers cannot read
        // an HTTP 401 on a failed WebSocket upgrade, so failures complete the handshake and then close with
        // a custom code (default 4001) and reason. Fails CLOSED on any throw.
        const authz = headers.get('authorization');
        const bearer = authz ? /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(authz) : null;
        const token = bearer ? bearer[1] : url.searchParams.get(this.tokenQueryParam) || null;
        try {
          const user = token
            ? await requestContextStorage.run(contextState, () => this.authenticate(token, ctx))
            : null;
          if (user) {
            ctx.user = user === true ? ctx.user : user;
            contextState.user = ctx.user;
          } else {
            authFailed = true;
          }
        } catch {
          authFailed = true;
        }
      }
    } catch (err) {
      const status = /** @type {any} */ (err)?.status === 401 ? '401 Unauthorized' : '403 Forbidden';
      safeRejectSocket(socket, status);
      return;
    } finally {
      socket.off('close', onPreConnectAbort);
      socket.off('error', onPreConnectAbort);
    }

    if (socket.destroyed || socket.writable === false) {
      return;
    }

    // Complete RFC 6455 handshake
    const acceptKey = computeWebSocketAccept(wsKey);
    try {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${acceptKey}\r\n` +
          '\r\n'
      );
    } catch {
      try {
        if (!socket.destroyed) socket.destroy();
      } catch {
        // ignore
      }
      return;
    }
    if (socket.destroyed) {
      return;
    }

    if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);

    const client = new WebSocketConnection({
      socket,
      gateway: this,
      request: webRequest,
      params,
      query,
      user: ctx.user,
      maxPayloadBytes: this.maxPayloadBytes,
      maxFragments: this.maxFragments,
      maxBufferedBytes: this.maxBufferedBytes,
    });
    if (authFailed) {
      client.close(this.authCloseCode, this.authCloseReason);
      return;
    }
    this.clients.add(client);

    const invokeOnError = (err) => {
      if (typeof this.handlers.onError === 'function') {
        Promise.resolve()
          .then(() => this.handlers.onError(client, err, this))
          .catch(() => {});
      }
    };

    let disconnectNotified = false;
    const notifyDisconnect = (code, reason) => {
      if (disconnectNotified) return;
      disconnectNotified = true;
      client.readyState = 3;
      this._detachClient(client);
      if (typeof this.handlers.onDisconnect === 'function') {
        Promise.resolve()
          .then(() => this.handlers.onDisconnect(client, { code, reason }, this))
          .catch((err) => invokeOnError(err));
      }
    };

    const handleFrameMessage = (data, info) => {
      if (wsMessageChannel.hasSubscribers) {
        wsMessageChannel.publish({
          gateway: this.name,
          path: this.path,
          clientId: client.id,
          isBinary: info.isBinary,
          bytes: typeof data === 'string' ? Buffer.byteLength(data) : data.length,
        });
      }
      const events = this.handlers.events;
      if (events && typeof events === 'object') {
        if (info.isBinary) {
          if (typeof this.handlers.onMessage !== 'function') {
            client.send({ event: 'error', data: { message: 'Binary messages are not supported' } });
            return;
          }
        } else {
          let env;
          try {
            env = safeJsonParse(typeof data === 'string' ? data : data.toString('utf8'), 'websocket message');
          } catch {
            env = undefined;
          }
          const valid = env && typeof env === 'object' && !Array.isArray(env) && typeof env.event === 'string';
          if (valid && Object.hasOwn(events, env.event) && typeof events[env.event] === 'function') {
            const name = env.event;
            Promise.resolve()
              .then(() => events[name](client, env.data, this))
              .then((result) => {
                if (result !== undefined) client.send({ event: name, data: result });
              })
              .catch((err) => invokeOnError(err));
            return;
          }
          if (typeof this.handlers.onMessage !== 'function') {
            client.send({
              event: 'error',
              data: { message: valid ? `Unknown event: ${env.event.slice(0, 64)}` : 'Invalid message: expected {"event","data"} JSON' },
            });
            return;
          }
        }
      }
      if (typeof this.handlers.onMessage === 'function') {
        Promise.resolve()
          .then(() => this.handlers.onMessage(client, data, this))
          .catch((err) => invokeOnError(err));
      }
    };

    // Buffer incoming socket chunks while async onConnect() runs so `head` is
    // ALWAYS processed strictly before subsequent TCP packets (preserving split-frame order).
    /** @type {Buffer[]} */
    const preConnectChunks = [];
    let preConnectBytes = 0;
    const bufferPreConnectData = (chunk) => {
      if (client.readyState >= 2) return;
      preConnectBytes += chunk.length;
      if (preConnectBytes > this.maxPayloadBytes * 2) {
        client.close(1009, 'Message Too Big', { destroy: true });
        return;
      }
      preConnectChunks.push(chunk);
    };
    socket.on('data', bufferPreConnectData);

    // Attach steady-state error listener BEFORE detaching the pre-connect guard so
    // there is never a window with zero `'error'` listeners.
    socket.on('error', (err) => {
      invokeOnError(err);
      notifyDisconnect(1006, err.message);
    });
    detachUpgradeErrorGuard(socket);

    socket.once('close', () => {
      notifyDisconnect(1006, 'Connection closed');
    });

    if (typeof this.handlers.onConnect === 'function') {
      try {
        await this.handlers.onConnect(client, this);
      } catch (err) {
        socket.off('data', bufferPreConnectData);
        invokeOnError(/** @type {Error} */ (err));
        client.close(1011, 'Internal server error', { destroy: true });
        return;
      }
    }

    socket.off('data', bufferPreConnectData);
    if (client.readyState >= 2 || socket.destroyed) {
      return;
    }

    // Attach steady-state frame decoder and drain `head` followed by any chunks
    // received during async `onConnect` in exact TCP wire order.
    const onLiveData = (chunk) => {
      client._onData(chunk, handleFrameMessage, (code, reason) => notifyDisconnect(code, reason));
    };
    socket.on('data', onLiveData);

    if (head && head.length > 0 && client.readyState === 1) {
      onLiveData(head);
    }
    for (let i = 0; i < preConnectChunks.length && client.readyState === 1; i++) {
      onLiveData(preConnectChunks[i]);
    }
    preConnectChunks.length = 0;
  }

  /**
   * Gracefully close all connected WebSocket clients and stop heartbeat timer.
   */
  close() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    for (const client of [...this.clients]) {
      client.close(1001, 'Server shutting down');
      this._detachClient(client);
    }
  }
}

/**
 * Dispatcher routing HTTP `upgrade` requests across all registered `WebSocketGatewayRuntime` instances.
 */
export class WebSocketServer {
  constructor() {
    /** @type {WebSocketGatewayRuntime[]} */
    this.gateways = [];
  }

  /**
   * @param {WebSocketGatewayRuntime} gateway
   */
  addGateway(gateway) {
    this.gateways.push(gateway);
  }

  /**
   * Handle an incoming HTTP `upgrade` event; returns `true` if a gateway matched.
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:net').Socket} socket
   * @param {Buffer} head
   * @returns {boolean}
   */
  handleUpgrade(req, socket, head) {
    attachUpgradeErrorGuard(socket);
    const rawUrl = req.url || '/';
    if (rawUrl.startsWith('//')) {
      safeRejectSocket(socket, '400 Bad Request');
      return true;
    }
    let pathname;
    if (/^https?:\/\//i.test(rawUrl)) {
      try {
        pathname = new URL(rawUrl).pathname;
      } catch {
        return false;
      }
    } else {
      pathname = rawUrl.split(/[?#]/, 1)[0];
    }
    for (const gw of this.gateways) {
      const params = gw.match(pathname);
      if (params !== null) {
        gw.handleUpgrade(req, socket, head, params).catch(() => {
          if (!socket.destroyed) socket.destroy();
        });
        return true;
      }
    }
    return false;
  }

  close() {
    for (const gw of this.gateways) {
      gw.close();
    }
  }
}
