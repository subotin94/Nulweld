// @ts-check
/**
 * Zero-dependency HTTP Response Compression Middleware (`brotli` & `gzip`) for `@nulweld/server`.
 * Uses Node.js built-in `node:zlib` with RFC 9110 `Accept-Encoding` q-value negotiation,
 * `Vary: Accept-Encoding`, ETag weakening, and binary/SSE bypass.
 */

import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import {
  brotliCompress,
  createBrotliCompress,
  createGzip,
  gzip,
  constants as zlibConstants,
} from 'node:zlib';

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const MAX_ACCEPT_ENCODING_LEN = 2048;
const MAX_ACCEPT_ENCODING_DIRECTIVES = 32;
const RFC9110_QVALUE_RE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;
const STREAM_BUFFER_CAP = 64 * 1024;

const COMPRESSIBLE_CONTENT_TYPE_RE =
  /^(?:text\/[a-z0-9.+-]+|application\/(?:javascript|x-javascript|ecmascript|json|xml|wasm|[a-z0-9.+-]+\+(?:json|xml))|image\/svg\+xml)$/i;

const NON_COMPRESSIBLE_CONTENT_TYPE_RE =
  /^(?:text\/event-stream$|image\/(?!svg\+xml$)|video\/|audio\/|font\/|application\/(?:octet-stream|zip|gzip|x-gzip|x-bzip2|pdf)$)/i;

/**
 * Parse `Accept-Encoding` with RFC 9110 quality weights and return best supported encoding.
 * Enforces bounded header length (<= 2048) and directive count (<= 32), validates RFC 9110 qvalue syntax,
 * and aliases `x-gzip` to `gzip` (retaining highest quality weight).
 * @param {string | null | undefined} header
 * @param {{ brotli: boolean, gzip: boolean }} supported
 * @returns {'br' | 'gzip' | null}
 */
export function negotiateEncoding(header, supported) {
  if (!header || typeof header !== 'string') return null;
  if (header.length > MAX_ACCEPT_ENCODING_LEN) return null;

  /** @type {Record<string, number>} */
  const weights = Object.create(null);
  let wildcardQ = -1;

  const parts = header.split(',');
  const limit = Math.min(parts.length, MAX_ACCEPT_ENCODING_DIRECTIVES);
  for (let i = 0; i < limit; i++) {
    const raw = parts[i].trim();
    if (!raw) continue;
    const [encRaw, ...params] = raw.split(';');
    let enc = encRaw.trim().toLowerCase();
    if (!enc) continue;
    if (enc === 'x-gzip') enc = 'gzip';

    let q = 1;
    let invalidParam = false;
    for (let j = 0; j < params.length; j++) {
      const p = params[j].trim();
      if (!p) continue;
      const eqIdx = p.indexOf('=');
      if (eqIdx === -1) continue;
      const paramName = p.slice(0, eqIdx).trim().toLowerCase();
      if (paramName === 'q') {
        const qRaw = p.slice(eqIdx + 1).trim();
        if (!RFC9110_QVALUE_RE.test(qRaw)) {
          invalidParam = true;
          break;
        }
        q = Number(qRaw);
      }
    }
    if (invalidParam) continue;

    if (enc === '*') {
      wildcardQ = wildcardQ < 0 ? q : Math.max(wildcardQ, q);
    } else {
      weights[enc] = weights[enc] === undefined ? q : Math.max(weights[enc], q);
    }
  }

  const brQ = supported.brotli ? (weights.br !== undefined ? weights.br : wildcardQ > 0 ? wildcardQ : 0) : 0;
  const gzQ = supported.gzip ? (weights.gzip !== undefined ? weights.gzip : wildcardQ > 0 ? wildcardQ : 0) : 0;

  if (brQ <= 0 && gzQ <= 0) return null;
  // Prefer Brotli when quality is equal or higher
  if (brQ >= gzQ && brQ > 0) return 'br';
  if (gzQ > 0) return 'gzip';
  return null;
}

/**
 * Check whether a MIME content-type string is compressible.
 * @param {string | null | undefined} contentType
 * @returns {boolean}
 */
export function isCompressibleContentType(contentType) {
  if (!contentType || typeof contentType !== 'string') return false;
  const base = contentType.split(';', 1)[0].trim().toLowerCase();
  if (!base) return false;
  if (NON_COMPRESSIBLE_CONTENT_TYPE_RE.test(base)) return false;
  return COMPRESSIBLE_CONTENT_TYPE_RE.test(base);
}

/**
 * Append a header token to `Vary` without duplication.
 * @param {Headers} headers
 * @param {string} value
 */
function appendVary(headers, value) {
  const existing = headers.get('vary');
  if (!existing) {
    headers.set('vary', value);
    return;
  }
  const tokens = existing.split(',').map((t) => t.trim().toLowerCase());
  if (tokens.includes('*') || tokens.includes(value.toLowerCase())) return;
  headers.set('vary', `${existing}, ${value}`);
}

/**
 * RFC 9110 §8.8.3.3: weaken a strong ETag when applying content coding;
 * preserve already-weak ETags (normalizing lowercase `w/` to `W/`).
 * @param {Headers} headers
 */
function weakenEtag(headers) {
  const rawEtag = headers.get('etag');
  if (!rawEtag) return;
  const trimmed = rawEtag.trim();
  if (!trimmed) return;
  if (/^W\//i.test(trimmed)) {
    if (trimmed.startsWith('w/')) {
      headers.set('etag', `W/${trimmed.slice(2)}`);
    }
    return;
  }
  headers.set('etag', `W/${trimmed}`);
}

/**
 * Stream a Web `ReadableStream` through Node `zlib` Brotli or Gzip with full error and abort cleanup.
 * @param {ReadableStream} webBody
 * @param {'br' | 'gzip'} encoding
 * @param {{ brotliQuality: number, gzipLevel: number, sizeHint: number | null, signal?: AbortSignal | null }} opts
 * @returns {ReadableStream}
 */
function createCompressedWebStream(webBody, encoding, opts) {
  const source = Readable.fromWeb(/** @type {any} */ (webBody));
  const compressor =
    encoding === 'br'
      ? createBrotliCompress({
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: opts.brotliQuality,
            ...(typeof opts.sizeHint === 'number' && Number.isFinite(opts.sizeHint) && opts.sizeHint > 0
              ? { [zlibConstants.BROTLI_PARAM_SIZE_HINT]: opts.sizeHint }
              : {}),
          },
        })
      : createGzip({ level: opts.gzipLevel });

  /** @type {(() => void) | null} */
  let onAbort = null;
  const cleanupSignal = () => {
    if (opts.signal && onAbort) {
      opts.signal.removeEventListener('abort', onAbort);
      onAbort = null;
    }
  };

  const destroyStreams = (err) => {
    cleanupSignal();
    if (!source.destroyed) source.destroy(err);
    if (!compressor.destroyed) compressor.destroy(err);
  };

  if (opts.signal) {
    if (opts.signal.aborted) {
      const reason = opts.signal.reason instanceof Error ? opts.signal.reason : new Error('Request aborted');
      destroyStreams(reason);
    } else {
      onAbort = () => {
        const reason = opts.signal?.reason instanceof Error ? opts.signal.reason : new Error('Request aborted');
        destroyStreams(reason);
      };
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  source.on('error', (err) => {
    cleanupSignal();
    if (!compressor.destroyed) compressor.destroy(err);
  });
  compressor.on('error', (err) => {
    cleanupSignal();
    if (!source.destroyed) source.destroy(err);
  });
  compressor.once('end', cleanupSignal);
  compressor.once('close', () => {
    cleanupSignal();
    if (!source.destroyed && !source.readableEnded) {
      source.destroy();
    }
  });

  source.pipe(compressor);
  return /** @type {ReadableStream} */ (/** @type {unknown} */ (Readable.toWeb(compressor)));
}

/**
 * Create zero-dependency Brotli / Gzip response compression middleware for `@nulweld/server`.
 *
 * @param {{
 *   threshold?: number,
 *   brotli?: boolean,
 *   gzip?: boolean,
 *   brotliQuality?: number,
 *   gzipLevel?: number,
 *   filter?: (ctx: any, response: Response) => boolean,
 * }} [options]
 */
export function compress(options = {}) {
  const threshold = Number.isFinite(options.threshold) ? Math.max(0, Number(options.threshold)) : 1024;
  const allowBr = options.brotli !== false;
  const allowGzip = options.gzip !== false;
  const brotliQuality = Number.isFinite(options.brotliQuality)
    ? Math.max(0, Math.min(11, Number(options.brotliQuality)))
    : 4;
  const gzipLevel = Number.isFinite(options.gzipLevel)
    ? Math.max(1, Math.min(9, Number(options.gzipLevel)))
    : 6;
  const customFilter = typeof options.filter === 'function' ? options.filter : null;

  return async function compressMiddleware(ctx, next) {
    const response = await next();
    if (!(response instanceof Response)) return response;

    // Never compress 1xx, 204, 205, 206 Partial Content, Content-Range, or already-encoded responses
    if (
      response.status < 200 ||
      response.status === 204 ||
      response.status === 205 ||
      response.status === 206 ||
      response.headers.has('content-range') ||
      response.headers.has('content-encoding')
    ) {
      return response;
    }

    const cacheControl = response.headers.get('cache-control') || '';
    if (/\bno-transform\b/i.test(cacheControl)) return response;

    const contentType = response.headers.get('content-type');

    // 304 Not Modified: preserve Vary: Accept-Encoding whenever content-type is compressible or omitted
    if (response.status === 304) {
      const shouldVary304 = customFilter
        ? customFilter(ctx, response)
        : (contentType === null || isCompressibleContentType(contentType));
      if (!shouldVary304) return response;
      const headers = new Headers(response.headers);
      appendVary(headers, 'Accept-Encoding');
      return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    const shouldCompress = customFilter
      ? customFilter(ctx, response)
      : isCompressibleContentType(contentType);
    if (!shouldCompress) return response;

    // Always advertise Vary: Accept-Encoding on compressible resources so CDNs/proxies cache safely
    const headers = new Headers(response.headers);
    appendVary(headers, 'Accept-Encoding');

    // HEAD: never compress body, but still emit Vary: Accept-Encoding
    if (ctx.method === 'HEAD') {
      if (response.body) {
        response.body.cancel().catch(() => {});
      }
      return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    if (!response.body) {
      return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    if (ctx.signal?.aborted) {
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    const encoding = negotiateEncoding(
      ctx.getHeader?.('accept-encoding') ?? ctx.request?.headers?.get('accept-encoding'),
      { brotli: allowBr, gzip: allowGzip },
    );
    if (!encoding) {
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    const rawContentLength = headers.get('content-length');
    const knownLength =
      rawContentLength !== null && /^\d+$/.test(rawContentLength.trim())
        ? Number(rawContentLength.trim())
        : null;

    // Fast-path: known Content-Length below threshold -> skip buffering & compression
    if (knownLength !== null && knownLength < threshold) {
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    // Small-to-medium known-size bodies: buffered compression (skips if compressed >= raw)
    if (knownLength !== null && knownLength <= STREAM_BUFFER_CAP) {
      const rawBuf = Buffer.from(await response.arrayBuffer());
      if (ctx.signal?.aborted || rawBuf.length < threshold) {
        return new Response(rawBuf, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }

      const compressed =
        encoding === 'br'
          ? await brotliCompressAsync(rawBuf, {
              params: {
                [zlibConstants.BROTLI_PARAM_QUALITY]: brotliQuality,
                [zlibConstants.BROTLI_PARAM_SIZE_HINT]: rawBuf.length,
              },
            })
          : await gzipAsync(rawBuf, { level: gzipLevel });

      // Only use compressed output if it actually reduces size
      if (compressed.length >= rawBuf.length) {
        return new Response(rawBuf, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }

      headers.set('content-encoding', encoding);
      headers.set('content-length', String(compressed.length));
      weakenEtag(headers);

      return new Response(compressed, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    // Progressive streams (unknown Content-Length) or large bodies (> 64 KiB): stream directly through zlib
    headers.set('content-encoding', encoding);
    headers.delete('content-length');
    weakenEtag(headers);

    const compressedStream = createCompressedWebStream(response.body, encoding, {
      brotliQuality,
      gzipLevel,
      sizeHint: knownLength,
      signal: ctx.signal,
    });

    return new Response(compressedStream, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };
}
