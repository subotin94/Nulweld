// @ts-check
/**
 * `StaticAssetsModule` & `SsrModule` — Serve hashed `@nulweld/web` `dist/` assets
 * with strict path-traversal / symlink-escape rejection and `Cache-Control: immutable`,
 * plus optional `@nulweld/web` `renderToString()` SSR on a single production port.
 * Zero external dependencies.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { isProductionEnv } from './compat.js';
import { createToken } from './di.js';
import { defineModule } from './module.js';
import { matchPathPattern, normalizePath } from './router.js';

export const SSR_OPTIONS = createToken('SSR_OPTIONS');
export const WEB_APP_OPTIONS = createToken('WEB_APP_OPTIONS');

const SAFE_JS_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const FORBIDDEN_SSR_STATE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const IS_CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';
const DEFAULT_SSR_TEMPLATE =
  '<!doctype html><html><head><meta charset="utf-8"><!--ssr-head--></head><body><div id="app"><!--ssr-outlet--></div><!--ssr-state--></body></html>';
const DEFAULT_SSR_EXCLUDES = ['/api/*', '/health/*', '/__devtools/*', '/admin/*', '/ws/*'];

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.wasm': 'application/wasm',
});

const DEFAULT_HASHED_RE = /[.-][a-f0-9]{8,}\.[a-z0-9]+$/i;

/**
 * Strip `http(s)://authority` origin prefix (if present) and query/hash suffix from a raw URL.
 * Keeps non-origin colons (such as Windows drive letters `C:` or NTFS `::$DATA`) intact for rejection.
 * @param {string} rawUrl
 * @returns {string}
 */
function extractRawPathFromUrl(rawUrl) {
  const str = String(rawUrl || '/');
  const withoutOrigin = /^https?:\/\//i.test(str)
    ? (str.replace(/^https?:\/\/[^/?#\\]+/i, '') || '/')
    : str;
  return withoutOrigin.split(/[?#]/, 1)[0];
}

/**
 * Inspect an already-decoded path string for traversal, null bytes, backslashes, or colons
 * without calling `decodeURIComponent` a second time (preserving literal `%` filenames like `discount-50%.png`).
 * @param {string} decodedPath
 * @returns {boolean}
 */
function hasUnsafeDecodedPath(decodedPath) {
  if (typeof decodedPath !== 'string') return true;
  if (decodedPath.includes('\0') || decodedPath.includes('\\') || decodedPath.includes(':')) return true;
  for (const seg of decodedPath.split('/')) {
    if (seg === '..') return true;
  }
  return false;
}

/**
 * Check whether a `path.relative(root, target)` result escapes `root`
 * without falsely flagging dot-prefixed filenames like `..foo.js`.
 * @param {string} rel
 * @returns {boolean}
 */
function isEscapingRelative(rel) {
  return rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);
}

/**
 * Inspect raw URL path for traversal, null bytes, backslashes, or encoded `..`.
 * @param {string} rawUrlPath
 * @returns {boolean}
 */
export function hasUnsafePath(rawUrlPath) {
  if (typeof rawUrlPath !== 'string') return true;
  const raw = rawUrlPath.split(/[?#]/, 1)[0];
  if (raw.includes('\0') || /%00/i.test(raw)) return true;
  if (raw.includes('\\') || /%5c/i.test(raw) || /%2f/i.test(raw)) return true;
  if (raw.includes(':') || /%3a/i.test(raw)) return true;

  for (const seg of raw.split('/')) {
    if (seg === '..') return true;
    const lower = seg.toLowerCase();
    if (lower === '%2e%2e' || lower === '.%2e' || lower === '%2e.') return true;
  }

  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return true;
  }
  return hasUnsafeDecodedPath(decoded);
}

/**
 * Resolve `.` and `..` path segments in a POSIX pathname without filesystem access.
 * @param {string} p
 * @returns {string}
 */
function normalizePosixPathname(p) {
  const parts = String(p || '/').split('/');
  /** @type {string[]} */
  const stack = [];
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return '/' + stack.join('/');
}

/**
 * Check whether a raw or percent-decoded pathname contains traversal (`..`), backslashes, or null bytes.
 * @param {string} rawPath
 * @param {string} decodedPath
 * @returns {boolean}
 */
function hasSsrUnsafePath(rawPath, decodedPath) {
  if (rawPath.includes('\0') || /%00/i.test(rawPath)) return true;
  if (rawPath.includes('\\') || /%5c/i.test(rawPath)) return true;
  if (decodedPath.includes('\0') || decodedPath.includes('\\')) return true;

  for (const seg of rawPath.split('/')) {
    const lower = seg.toLowerCase();
    if (lower === '..' || lower === '%2e%2e' || lower === '.%2e' || lower === '%2e.') {
      return true;
    }
  }
  for (const seg of decodedPath.split('/')) {
    if (seg === '..') return true;
  }
  return false;
}

/**
 * Analyze raw and parsed request paths for SSR `path` / `exclude` matching.
 * Returns `null` when decoding fails or when unsafe traversal/backslash/null-byte
 * sequences are present so `createSsrMiddleware` fails closed and delegates to `next()`.
 * @param {string} rawUrlPath
 * @param {string} pathname
 * @returns {{ checkPath: string, candidates: string[] } | null}
 */
function analyzeSsrPath(rawUrlPath, pathname) {
  const raw = String(rawUrlPath || '/');
  const parsed = String(pathname || '/');
  if (!raw.startsWith('/')) {
    return null;
  }

  let decodedRaw;
  let decodedParsed;
  try {
    decodedRaw = decodeURIComponent(raw);
    decodedParsed = decodeURIComponent(parsed);
  } catch {
    return null;
  }

  if (hasSsrUnsafePath(raw, decodedRaw) || hasSsrUnsafePath(parsed, decodedParsed)) {
    return null;
  }

  const normRaw = normalizePath(raw.replace(/\/{2,}/g, '/') || '/');
  const normDecodedRaw = normalizePath(decodedRaw.replace(/\/{2,}/g, '/') || '/');
  const posixDecodedRaw = normalizePath(normalizePosixPathname(decodedRaw));
  const normParsed = normalizePath(parsed.replace(/\/{2,}/g, '/') || '/');
  const normDecodedParsed = normalizePath(decodedParsed.replace(/\/{2,}/g, '/') || '/');
  const posixDecodedParsed = normalizePath(normalizePosixPathname(decodedParsed));

  const candidates = [...new Set([
    normRaw,
    normDecodedRaw,
    posixDecodedRaw,
    normParsed,
    normDecodedParsed,
    posixDecodedParsed,
  ])];

  return {
    checkPath: posixDecodedParsed,
    candidates,
  };
}

/**
 * Decode and normalize a URL pathname (including POSIX `.` / `..` resolution) for
 * reliable prefix/exclude matching (returns null if URI decoding fails).
 * @param {string} rawPath
 * @returns {string | null}
 */
function normalizeDecodedPath(rawPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  return normalizePath(normalizePosixPathname(decoded));
}

/**
 * Compare two resolved filesystem paths respecting platform case-sensitivity.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function sameRealPath(a, b) {
  return IS_CASE_INSENSITIVE_FS ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Check whether `childReal` is equal to or nested inside `parentReal`,
 * respecting platform case-sensitivity and avoiding prefix-collision traps.
 * @param {string} parentReal
 * @param {string} childReal
 * @returns {boolean}
 */
function isPathInside(parentReal, childReal) {
  const normParent = IS_CASE_INSENSITIVE_FS ? parentReal.toLowerCase() : parentReal;
  const normChild = IS_CASE_INSENSITIVE_FS ? childReal.toLowerCase() : childReal;
  const rel = path.relative(normParent, normChild);
  return !isEscapingRelative(rel);
}

/**
 * Check whether any relative path segment is a dotfile/dotdir (e.g. `.env`, `.git`).
 * @param {string} relPath
 * @returns {boolean}
 */
function hasDotSegment(relPath) {
  if (!relPath) return false;
  return relPath
    .split(path.sep)
    .filter(Boolean)
    .some((seg) => seg.startsWith('.'));
}

/**
 * Split a comma-separated RFC 9110 ETag list while respecting quoted strings (e.g. `"a,b", W/"c"`).
 * @param {string} raw
 * @returns {string[]}
 */
function splitEtagList(raw) {
  /** @type {string[]} */
  const parts = [];
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '"' && (i === 0 || raw[i - 1] !== '\\')) {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      const token = raw.slice(start, i).trim();
      if (token) parts.push(token);
      start = i + 1;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Check RFC 9110 weak ETag match for `If-None-Match` (handles `*`, quoted commas, comma-separated lists,
 * and weak/strong prefix normalization).
 * @param {string | null} headerVal
 * @param {string} etag
 * @returns {boolean}
 */
function matchesIfNoneMatch(headerVal, etag) {
  if (!headerVal) return false;
  const trimmed = headerVal.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;
  const stripWeak = (t) => (t.startsWith('W/') || t.startsWith('w/') ? t.slice(2).trim() : t);
  const target = stripWeak(etag.trim());
  const parts = splitEtagList(trimmed);
  for (let i = 0; i < parts.length; i++) {
    const candidate = parts[i];
    if (candidate === '*' || stripWeak(candidate) === target) {
      return true;
    }
  }
  return false;
}

const BYTE_RANGE_UINT_RE = /^\d+$/;

/**
 * Parse a single RFC 9110 §14.1.2 HTTP `Range: bytes=...` header against a file of `size` bytes.
 * Multi-range requests (comma-separated) and non-`bytes` units return `{ status: 'ignore' }` so
 * the server serves the full `200 OK` representation cleanly (preventing multipart range DoS, `expressjs/express#1652`).
 * @param {string | null} rangeHeader
 * @param {number} size
 * @returns {{ status: 'ignore' } | { status: 'unsatisfiable' } | { status: 'ok', start: number, end: number }}
 */
function parseSingleByteRange(rangeHeader, size) {
  if (!rangeHeader || typeof rangeHeader !== 'string') return { status: 'ignore' };
  const trimmed = rangeHeader.trim();
  const eqIdx = trimmed.indexOf('=');
  if (eqIdx === -1) return { status: 'ignore' };
  const unit = trimmed.slice(0, eqIdx).trim().toLowerCase();
  if (unit !== 'bytes') return { status: 'ignore' };
  const spec = trimmed.slice(eqIdx + 1).trim();
  if (!spec || spec.includes(',')) return { status: 'ignore' };

  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1 || spec.indexOf('-', dashIdx + 1) !== -1) return { status: 'ignore' };

  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();

  if (!startStr && !endStr) return { status: 'ignore' };

  // Suffix-byte-range: `bytes=-N`
  if (!startStr) {
    if (!BYTE_RANGE_UINT_RE.test(endStr)) return { status: 'ignore' };
    const suffixLen = Number(endStr);
    if (!Number.isSafeInteger(suffixLen) || suffixLen === 0 || size <= 0) {
      return { status: 'unsatisfiable' };
    }
    const start = Math.max(0, size - suffixLen);
    return { status: 'ok', start, end: size - 1 };
  }

  if (!BYTE_RANGE_UINT_RE.test(startStr)) return { status: 'ignore' };
  const start = Number(startStr);
  if (!Number.isSafeInteger(start)) return { status: 'ignore' };

  // Open-ended byte-range: `bytes=S-`
  if (!endStr) {
    if (size <= 0 || start >= size) return { status: 'unsatisfiable' };
    return { status: 'ok', start, end: size - 1 };
  }

  if (!BYTE_RANGE_UINT_RE.test(endStr)) return { status: 'ignore' };
  const rawEnd = Number(endStr);
  if (!Number.isSafeInteger(rawEnd)) return { status: 'ignore' };
  if (start > rawEnd || size <= 0 || start >= size) {
    return { status: 'unsatisfiable' };
  }
  return { status: 'ok', start, end: Math.min(rawEnd, size - 1) };
}

/**
 * Evaluate RFC 9110 §13.1.5 `If-Range` precondition (strong ETag OR exact HTTP-date match).
 * Weak ETags (`W/...`) never match `If-Range` per RFC 9110 §13.1.5.
 * @param {string | null} ifRangeHeader
 * @param {string} etag
 * @param {string} lastModified
 * @param {number} mtimeMs
 * @returns {boolean}
 */
function matchesIfRange(ifRangeHeader, etag, lastModified, mtimeMs) {
  if (!ifRangeHeader) return true;
  const trimmed = ifRangeHeader.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('"') || /^W\//i.test(trimmed)) {
    // RFC 9110 §13.1.5 requires strong ETag comparison
    if (/^W\//i.test(trimmed) || /^W\//i.test(etag.trim())) return false;
    return trimmed === etag.trim();
  }
  if (trimmed === lastModified) return true;
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return false;
  return Math.floor(parsed / 1000) === Math.floor(mtimeMs / 1000);
}

/**
 * Safely resolve a request pathname inside `rootDir` while blocking path traversal,
 * symlink escapes, and dotfile targets (including symlinks pointing to dotfiles).
 * @param {string} rootDir
 * @param {string} rawUrlPath
 * @param {{ allowDotfiles?: boolean }} [options]
 * @returns {string | null}
 */
export function resolveStaticSafePath(rootDir, rawUrlPath, options = {}) {
  if (hasUnsafePath(rawUrlPath)) return null;
  const raw = rawUrlPath.split(/[?#]/, 1)[0];
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const rootResolved = path.resolve(rootDir);
  const relSegment = decoded.replace(/^\/+/, '');
  const resolved = path.resolve(rootResolved, relSegment);
  const rel = path.relative(rootResolved, resolved);
  if (isEscapingRelative(rel)) return null;
  if (!options.allowDotfiles && hasDotSegment(rel)) return null;

  if (fs.existsSync(rootResolved)) {
    try {
      // `.native` asks the OS for the canonical path, which expands Windows 8.3 short names
      // (`ENV~1` -> `.env`); the JS implementation keeps the alias and hides the dotfile.
      const realRoot = fs.realpathSync.native(rootResolved);
      let lstat = null;
      try {
        lstat = fs.lstatSync(resolved);
      } catch {
        lstat = null;
      }
      if (lstat) {
        // Resolves both regular entries and symlinks; broken symlinks throw ENOENT and return null safely.
        const realTarget = fs.realpathSync.native(resolved);
        const realRel = path.relative(realRoot, realTarget);
        if (isEscapingRelative(realRel)) return null;
        if (!options.allowDotfiles && hasDotSegment(realRel)) return null;
        return realTarget;
      }
      // Verify nearest existing ancestor (including broken symlinks via lstatSync) cannot escape root
      let ancestor = path.dirname(resolved);
      while (ancestor) {
        let ancStat = null;
        try {
          ancStat = fs.lstatSync(ancestor);
        } catch {
          ancStat = null;
        }
        if (ancStat) {
          // Resolves regular directories and valid symlinks; broken symlinks throw ENOENT -> caught -> returns null.
          const realAncestor = fs.realpathSync.native(ancestor);
          const ancRel = path.relative(realRoot, realAncestor);
          if (isEscapingRelative(ancRel)) return null;
          if (!options.allowDotfiles && hasDotSegment(ancRel)) return null;
          break;
        }
        const parent = path.dirname(ancestor);
        if (parent === ancestor) return null;
        ancestor = parent;
      }
    } catch {
      return null;
    }
  }
  return resolved;
}

/**
 * Async path resolver using `fs.promises` (zero sync FS calls on request hot path).
 * Distinguishes traversal/symlink escapes (`forbidden`), dotfiles (`dotfile`), missing (`missing`), and valid (`ok`).
 * @param {string} rootDir
 * @param {string} subPath
 * @param {{ alreadyDecoded?: boolean }} [opts]
 * @returns {Promise<{ status: 'ok', realFile: string } | { status: 'dotfile' | 'forbidden' | 'missing' }>}
 */
async function resolveStaticPathAsync(rootDir, subPath, opts = undefined) {
  let raw;
  let decoded;
  if (opts?.alreadyDecoded) {
    if (hasUnsafeDecodedPath(subPath)) return { status: 'forbidden' };
    raw = subPath;
    decoded = subPath;
  } else {
    if (hasUnsafePath(subPath)) return { status: 'forbidden' };
    raw = subPath.split(/[?#]/, 1)[0];
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return { status: 'forbidden' };
    }
  }

  const rawSegments = raw.split('/').filter(Boolean);
  const decodedSegments = decoded.split('/').filter(Boolean);
  if (
    rawSegments.some((seg) => seg.startsWith('.')) ||
    decodedSegments.some((seg) => seg.startsWith('.'))
  ) {
    return { status: 'dotfile' };
  }

  const relSegment = decoded.replace(/^\/+/, '');
  const resolved = path.resolve(rootDir, relSegment);
  const rel = path.relative(rootDir, resolved);
  if (isEscapingRelative(rel)) {
    return { status: 'forbidden' };
  }
  if (hasDotSegment(rel)) {
    return { status: 'dotfile' };
  }

  let realRoot;
  try {
    realRoot = await fs.promises.realpath(rootDir);
  } catch {
    return { status: 'missing' };
  }

  let realTarget;
  try {
    realTarget = await fs.promises.realpath(resolved);
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      try {
        const lstat = await fs.promises.lstat(resolved);
        if (lstat.isSymbolicLink()) return { status: 'forbidden' };
      } catch {
        // Target itself does not exist; walk ancestors to catch broken or escaping ancestor symlinks
      }
      let ancestor = path.dirname(resolved);
      while (ancestor) {
        let ancStat = null;
        try {
          ancStat = await fs.promises.lstat(ancestor);
        } catch {
          ancStat = null;
        }
        if (ancStat) {
          let realAncestor;
          try {
            realAncestor = await fs.promises.realpath(ancestor);
          } catch {
            // Broken symlink or unreadable ancestor -> fail closed
            return { status: 'forbidden' };
          }
          const ancRel = path.relative(realRoot, realAncestor);
          if (isEscapingRelative(ancRel)) {
            return { status: 'forbidden' };
          }
          if (hasDotSegment(ancRel)) {
            return { status: 'dotfile' };
          }
          break;
        }
        const parent = path.dirname(ancestor);
        if (parent === ancestor) {
          return { status: 'forbidden' };
        }
        ancestor = parent;
      }
      return { status: 'missing' };
    }
    return { status: 'forbidden' };
  }

  const realRel = path.relative(realRoot, realTarget);
  if (isEscapingRelative(realRel)) {
    return { status: 'forbidden' };
  }
  if (hasDotSegment(realRel)) {
    return { status: 'dotfile' };
  }

  return { status: 'ok', realFile: realTarget };
}

/**
 * Open and stream a validated static file with ETag, Cache-Control, preserved user headers,
 * multi-ETag `If-None-Match`, and HEAD handling.
 * @param {string} targetFile
 * @param {any} ctx
 * @param {{ headers?: Record<string, string>, maxAge?: number }} options
 * @param {RegExp} immutableRe
 * @param {number} maxAge
 * @returns {Promise<Response | null>}
 */
async function serveStaticFile(targetFile, ctx, options, immutableRe, maxAge) {
  let fh;
  try {
    fh = await fs.promises.open(targetFile, 'r');
  } catch {
    return null;
  }

  try {
    const stat = await fh.stat();
    if (!stat.isFile()) {
      await fh.close().catch(() => {});
      return null;
    }

    const ext = path.extname(targetFile).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
    const lastModified = stat.mtime.toUTCString();

    const headers = new Headers(options.headers || {});
    if (!headers.has('content-type')) headers.set('Content-Type', contentType);
    if (!headers.has('etag')) headers.set('ETag', etag);
    if (!headers.has('last-modified')) headers.set('Last-Modified', lastModified);
    if (!headers.has('accept-ranges')) headers.set('Accept-Ranges', 'bytes');
    if (!headers.has('x-content-type-options')) headers.set('X-Content-Type-Options', 'nosniff');

    if (!headers.has('cache-control')) {
      const baseName = path.basename(targetFile);
      if (immutableRe.global || immutableRe.sticky) immutableRe.lastIndex = 0;
      if (immutableRe.test(baseName)) {
        headers.set('Cache-Control', 'public, max-age=31536000, immutable');
      } else if (ext === '.html' || ext === '.htm') {
        headers.set('Cache-Control', 'no-cache');
      } else if (maxAge > 0) {
        headers.set('Cache-Control', `public, max-age=${Math.floor(maxAge)}`);
      } else {
        headers.set('Cache-Control', 'no-cache');
      }
    }

    const effectiveEtag = headers.get('etag') || etag;
    const effectiveLastModified = headers.get('last-modified') || lastModified;
    const ifNoneMatch = ctx.request.headers.get('if-none-match');
    if (ifNoneMatch !== null) {
      if (matchesIfNoneMatch(ifNoneMatch, effectiveEtag)) {
        await fh.close().catch(() => {});
        return new Response(null, { status: 304, headers });
      }
    } else {
      // RFC 9110 §13.1.3: evaluate If-Modified-Since ONLY when If-None-Match is absent
      const ifModifiedSince = ctx.request.headers.get('if-modified-since');
      if (ifModifiedSince) {
        const imsMs = Date.parse(ifModifiedSince);
        if (!Number.isNaN(imsMs) && Math.floor(stat.mtimeMs / 1000) <= Math.floor(imsMs / 1000)) {
          await fh.close().catch(() => {});
          return new Response(null, { status: 304, headers });
        }
      }
    }

    const rangeHeader = ctx.request.headers.get('range');
    if (rangeHeader) {
      const ifRange = ctx.request.headers.get('if-range');
      if (matchesIfRange(ifRange, effectiveEtag, effectiveLastModified, stat.mtimeMs)) {
        const parsedRange = parseSingleByteRange(rangeHeader, stat.size);
        if (parsedRange.status === 'unsatisfiable') {
          await fh.close().catch(() => {});
          headers.set('Content-Range', `bytes */${stat.size}`);
          headers.delete('Content-Length');
          return new Response(null, { status: 416, headers });
        }
        if (parsedRange.status === 'ok') {
          const { start, end } = parsedRange;
          const chunkLen = end - start + 1;
          headers.set('Content-Range', `bytes ${start}-${end}/${stat.size}`);
          headers.set('Content-Length', String(chunkLen));
          if (ctx.method === 'HEAD') {
            await fh.close().catch(() => {});
            return new Response(null, { status: 206, headers });
          }
          const rangeStream = fh.createReadStream({ start, end, autoClose: true });
          const webRangeStream = Readable.toWeb(rangeStream);
          return new Response(/** @type {any} */ (webRangeStream), { status: 206, headers });
        }
      }
    }

    headers.set('Content-Length', String(stat.size));
    if (ctx.method === 'HEAD') {
      await fh.close().catch(() => {});
      return new Response(null, { status: 200, headers });
    }

    const nodeStream = fh.createReadStream({ autoClose: true });
    const webStream = Readable.toWeb(nodeStream);
    return new Response(/** @type {any} */ (webStream), { status: 200, headers });
  } catch (err) {
    await fh.close().catch(() => {});
    throw err;
  }
}

/**
 * Create static asset middleware serving files from `root` with ETag, immutable caching
 * for hashed bundles, async streamed responses, and strict path-traversal / symlink-escape protection.
 * @param {{
 *   root: string,
 *   prefix?: string,
 *   index?: string | false,
 *   spaFallback?: boolean,
 *   immutablePattern?: RegExp,
 *   maxAge?: number,
 *   dotfiles?: 'deny' | 'ignore',
 *   headers?: Record<string, string>,
 * }} options
 */
export function createStaticAssetsMiddleware(options) {
  if (!options || !options.root) {
    throw new TypeError('StaticAssetsModule.forRoot({ root }) requires a `root` directory path.');
  }
  const rootDir = path.resolve(options.root);
  const prefix = normalizePath(options.prefix || '/');
  const indexFile = options.index === false ? null : (options.index || 'index.html');
  const immutableRe = options.immutablePattern || DEFAULT_HASHED_RE;
  const maxAge = options.maxAge ?? 0;

  const forbiddenResponse = () =>
    new Response('Forbidden', { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' } });

  return async function staticAssetsMiddleware(ctx, next) {
    if (ctx.method !== 'GET' && ctx.method !== 'HEAD') {
      return next();
    }

    const rawPathOnly = extractRawPathFromUrl(ctx.rawUrl || ctx.url.pathname);
    const reqPathRaw = rawPathOnly.startsWith('/') ? rawPathOnly : ctx.url.pathname;
    if (hasUnsafePath(rawPathOnly)) {
      const candidatePath = normalizeDecodedPath(reqPathRaw);
      if (prefix === '/' || !candidatePath || candidatePath === prefix || candidatePath.startsWith(prefix + '/') || reqPathRaw === prefix || reqPathRaw.startsWith(prefix + '/')) {
        return forbiddenResponse();
      }
      return next();
    }

    const decodedPath = normalizeDecodedPath(reqPathRaw);
    if (!decodedPath) {
      return forbiddenResponse();
    }
    if (prefix !== '/' && decodedPath !== prefix && !decodedPath.startsWith(prefix + '/')) {
      return next();
    }

    const subPath = prefix === '/' ? decodedPath : (decodedPath.slice(prefix.length) || '/');
    if (hasUnsafeDecodedPath(subPath)) {
      return forbiddenResponse();
    }

    const resolved = await resolveStaticPathAsync(rootDir, subPath, { alreadyDecoded: true });
    if (resolved.status === 'forbidden') {
      return forbiddenResponse();
    }
    if (resolved.status === 'dotfile') {
      if (options.dotfiles === 'ignore') {
        return next();
      }
      if (subPath === '/.well-known' || subPath.startsWith('/.well-known/')) {
        const downstream = await next();
        if (ctx.route && downstream instanceof Response) {
          return downstream;
        }
        if (downstream instanceof Response && downstream.body) {
          downstream.body.cancel().catch(() => {});
        }
      }
      return forbiddenResponse();
    }

    let targetFile = null;
    if (resolved.status === 'ok') {
      let stat = null;
      try {
        stat = await fs.promises.stat(resolved.realFile);
      } catch {
        stat = null;
      }
      if (stat && stat.isFile()) {
        targetFile = resolved.realFile;
      } else if (stat && stat.isDirectory() && indexFile) {
        const idxRes = await resolveStaticPathAsync(rootDir, path.posix.join(subPath, indexFile), { alreadyDecoded: true });
        if (idxRes.status === 'ok') {
          try {
            const idxStat = await fs.promises.stat(idxRes.realFile);
            if (idxStat.isFile()) targetFile = idxRes.realFile;
          } catch {
            targetFile = null;
          }
        }
      }
    }

    if (targetFile) {
      const fileRes = await serveStaticFile(targetFile, ctx, options, immutableRe, maxAge);
      if (fileRes) return fileRes;
    }

    // Call downstream routes first so API routes are never shadowed by SPA fallback!
    const downstream = await next();

    // Optional SPA index fallback: ONLY when downstream returned 404 on extensionless paths
    if (
      options.spaFallback &&
      indexFile &&
      !path.extname(subPath) &&
      downstream instanceof Response &&
      downstream.status === 404
    ) {
      const fallbackRes = await resolveStaticPathAsync(rootDir, `/${indexFile}`, { alreadyDecoded: true });
      if (fallbackRes.status === 'ok') {
        const fallbackResponse = await serveStaticFile(fallbackRes.realFile, ctx, options, immutableRe, maxAge);
        if (fallbackResponse) {
          if (downstream.body) {
            downstream.body.cancel().catch(() => {});
          }
          return fallbackResponse;
        }
      }
    }

    return downstream;
  };
}

/**
 * Dynamic `StaticAssetsModule` serving production static assets via middleware.
 */
export const StaticAssetsModule = {
  /**
   * @param {Parameters<typeof createStaticAssetsMiddleware>[0]} options
   */
  forRoot(options) {
    const mw = createStaticAssetsMiddleware(options);
    return {
      module: defineModule({
        name: 'StaticAssetsModule',
      }),
      middleware: [mw],
    };
  },
};

const SCRIPT_OR_COMMENT_RE = /<!--[\s\S]*?-->|<script\b([^>]*)>([\s\S]*?)<\/script(?=[\s/>])[^>]*>/gi;
const IMPORTMAP_TYPE_RE = /(?:^|\s)type\s*=\s*(?:"\s*importmap\s*"|'\s*importmap\s*'|importmap(?=\s|$|\/))/i;

/**
 * Compute CSP Level 3 `'sha256-...'` hashes for every `<script type="importmap">...</script>`
 * block in an HTML document (ignoring HTML comments and hashing script text content after
 * WHATWG HTML §13.2.3.5 CRLF/CR-to-LF newline normalization).
 * @param {string} html
 * @returns {string[]}
 */
export function computeImportMapCspHashes(html) {
  if (typeof html !== 'string' || !html) return [];
  /** @type {string[]} */
  const hashes = [];
  /** @type {Set<string>} */
  const seen = new Set();
  SCRIPT_OR_COMMENT_RE.lastIndex = 0;
  let match;
  while ((match = SCRIPT_OR_COMMENT_RE.exec(html)) !== null) {
    const attrs = match[1];
    if (attrs === undefined) continue; // HTML comment match
    if (!IMPORTMAP_TYPE_RE.test(attrs)) continue;
    const content = (match[2] ?? '').replace(/\r\n?/g, '\n');
    const digest = crypto.createHash('sha256').update(content, 'utf8').digest('base64');
    const token = `'sha256-${digest}'`;
    if (!seen.has(token)) {
      seen.add(token);
      hashes.push(token);
    }
  }
  return hashes;
}

/**
 * Normalize CSP hash tokens (ensuring `'sha256-...'` quoting when given bare hashes) and deduplicate.
 * @param {readonly string[]} hashes
 * @returns {string[]}
 */
function normalizeCspHashTokens(hashes) {
  if (!Array.isArray(hashes) || hashes.length === 0) return [];
  /** @type {string[]} */
  const out = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (let i = 0; i < hashes.length; i++) {
    const raw = hashes[i];
    if (typeof raw !== 'string') continue;
    let tok = raw.trim();
    if (!tok) continue;
    if (/^sha(?:256|384|512)-[A-Za-z0-9+/=_-]+$/i.test(tok)) {
      tok = `'${tok}'`;
    }
    if (!seen.has(tok)) {
      seen.add(tok);
      out.push(tok);
    }
  }
  return out;
}

/**
 * Merge CSP script hash tokens (e.g. from `computeImportMapCspHashes(html)`) into a
 * Content-Security-Policy string or directive object under `script-src` (and explicit
 * `script-src-elem` when already present).
 * Preserves existing `script-src` / `script-src-elem` sources, inherits `default-src`
 * when `script-src` is absent, strips `'none'` when adding hashes, and deduplicates
 * tokens idempotently without fabricating `script-src-elem` when absent.
 * @template {string | Record<string, string | string[] | boolean>} T
 * @param {T} csp
 * @param {readonly string[]} hashes
 * @returns {T}
 */
export function mergeCspScriptHashes(csp, hashes) {
  const cleanHashes = normalizeCspHashTokens(hashes);
  if (cleanHashes.length === 0) return csp;

  if (csp && typeof csp === 'object') {
    /** @type {Record<string, any>} */
    const next = { ...csp };
    const existingKey = Object.keys(next).find((k) => k.toLowerCase() === 'script-src');
    const existingElemKey = Object.keys(next).find((k) => k.toLowerCase() === 'script-src-elem');
    const defaultKey = Object.keys(next).find((k) => k.toLowerCase() === 'default-src');
    const toTokens = (val) => {
      if (Array.isArray(val)) {
        return val.flatMap((v) => String(v).trim().split(/\s+/)).filter(Boolean);
      }
      if (typeof val === 'string') {
        return val.trim().split(/\s+/).filter(Boolean);
      }
      return [];
    };
    const mergeTokens = (baseTokens) => {
      const filtered = baseTokens.filter((t) => t.toLowerCase() !== "'none'");
      for (const h of cleanHashes) {
        if (!filtered.includes(h)) filtered.push(h);
      }
      return filtered;
    };
    const baseTokens = existingKey
      ? toTokens(next[existingKey])
      : (defaultKey ? toTokens(next[defaultKey]) : []);
    next[existingKey || 'script-src'] = mergeTokens(baseTokens);
    if (
      existingElemKey &&
      next[existingElemKey] !== false &&
      next[existingElemKey] !== null &&
      next[existingElemKey] !== undefined
    ) {
      next[existingElemKey] = mergeTokens(toTokens(next[existingElemKey]));
    }
    return /** @type {T} */ (next);
  }

  const raw = typeof csp === 'string' ? csp.trim() : '';
  const directives = raw
    ? raw.split(';').map((d) => d.trim()).filter(Boolean)
    : [];

  let scriptSrcIdx = -1;
  let scriptSrcElemIdx = -1;
  let defaultSrcTokens = /** @type {string[]} */ ([]);
  for (let i = 0; i < directives.length; i++) {
    const parts = directives[i].split(/\s+/).filter(Boolean);
    if (parts.length === 0) continue;
    const name = parts[0].toLowerCase();
    if (name === 'script-src' && scriptSrcIdx === -1) {
      scriptSrcIdx = i;
    } else if (name === 'script-src-elem' && scriptSrcElemIdx === -1) {
      scriptSrcElemIdx = i;
    } else if (name === 'default-src' && defaultSrcTokens.length === 0) {
      defaultSrcTokens = parts.slice(1);
    }
  }

  /** @param {number} idx */
  const mergeDirectiveAt = (idx) => {
    const parts = directives[idx].split(/\s+/).filter(Boolean);
    const name = parts[0];
    const tokens = parts.slice(1).filter((t) => t.toLowerCase() !== "'none'");
    for (const h of cleanHashes) {
      if (!tokens.includes(h)) tokens.push(h);
    }
    directives[idx] = `${name} ${tokens.join(' ')}`;
  };

  if (scriptSrcIdx !== -1) {
    mergeDirectiveAt(scriptSrcIdx);
  } else {
    const tokens = defaultSrcTokens.filter((t) => t.toLowerCase() !== "'none'");
    for (const h of cleanHashes) {
      if (!tokens.includes(h)) tokens.push(h);
    }
    directives.push(`script-src ${tokens.join(' ')}`);
  }

  if (scriptSrcElemIdx !== -1) {
    mergeDirectiveAt(scriptSrcElemIdx);
  }

  return /** @type {T} */ (directives.join('; '));
}

const SAFE_HTML_ATTR_RE = /^[a-zA-Z][a-zA-Z0-9:_-]*$/;
const FORBIDDEN_HTML_ATTR_NAMES = new Set(['__proto__', 'constructor', 'prototype', 'style']);
const CONTROL_CHAR_RE = /[\r\n\x00-\x1f\x7f]/;
const SAFE_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const HEAD_TITLE_RE = /<title(?:\s[^>]*)?>[\s\S]*?<\/title\s*>\s*/i;
const HEAD_META_DESC_RE = /<meta(?=\s)[^>]*\s+name\s*=\s*(?:(["'])\s*description\s*\1|description(?=[\s/>]))[^>]*>\s*/i;
const HEAD_LINK_CANONICAL_RE = /<link(?=\s)[^>]*\s+rel\s*=\s*(?:(["'])\s*canonical\s*\1|canonical(?=[\s/>]))[^>]*>\s*/i;

/** @param {string} name */
function isSafeHtmlAttrName(name) {
  if (typeof name !== 'string' || !SAFE_HTML_ATTR_RE.test(name)) return false;
  const lower = name.toLowerCase();
  if (FORBIDDEN_HTML_ATTR_NAMES.has(lower)) return false;
  if (lower.startsWith('on')) return false;
  return true;
}

/** @param {unknown} v */
function escapeAttrValue(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** @param {unknown} v */
function escapeXml(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Locate the real root `<html ...>` opening tag after leading whitespace, BOM, DOCTYPE,
 * XML processing instructions, and HTML comments (never matching inside comments or body).
 * @param {string} doc
 * @returns {{ start: number, end: number, attrsStart: number, attrsEnd: number, selfClosing: boolean } | null}
 */
function findRootHtmlOpenTag(doc) {
  let pos = 0;
  const len = doc.length;
  if (len > 0 && doc.charCodeAt(0) === 0xfeff) pos = 1;

  while (pos < len) {
    while (pos < len && /\s/.test(doc[pos])) pos++;
    if (pos >= len) return null;

    if (doc.startsWith('<!--', pos)) {
      const closeIdx = doc.indexOf('-->', pos + 4);
      if (closeIdx === -1) return null;
      pos = closeIdx + 3;
      continue;
    }

    if (/^<!doctype\b/i.test(doc.slice(pos, pos + 16))) {
      const closeIdx = doc.indexOf('>', pos + 9);
      if (closeIdx === -1) return null;
      pos = closeIdx + 1;
      continue;
    }

    if (doc.startsWith('<?', pos)) {
      const closeIdx = doc.indexOf('?>', pos + 2);
      if (closeIdx === -1) return null;
      pos = closeIdx + 2;
      continue;
    }

    if (/^<html(?=[\s/>])/i.test(doc.slice(pos, pos + 6))) {
      const start = pos;
      const attrsStart = pos + 5;
      let i = attrsStart;
      let quote = '';
      while (i < len) {
        const ch = doc[i];
        if (quote) {
          if (ch === quote) quote = '';
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '>') {
          let attrsEnd = i;
          let selfClosing = false;
          let k = i - 1;
          while (k >= attrsStart && /\s/.test(doc[k])) k--;
          if (k >= attrsStart && doc[k] === '/') {
            selfClosing = true;
            attrsEnd = k;
          }
          return { start, end: i + 1, attrsStart, attrsEnd, selfClosing };
        }
        i++;
      }
      return null;
    }

    return null;
  }
  return null;
}

/**
 * Tokenize an HTML opening tag's attribute string into an ordered case-insensitive Map.
 * Handles double-quoted, single-quoted, unquoted, and boolean attributes safely.
 * @param {string} attrsStr
 * @returns {Map<string, { name: string, raw: string }>}
 */
function parseHtmlAttributes(attrsStr) {
  /** @type {Map<string, { name: string, raw: string }>} */
  const map = new Map();
  const len = attrsStr.length;
  let i = 0;

  while (i < len) {
    while (i < len && (/\s/.test(attrsStr[i]) || attrsStr[i] === '/')) i++;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(attrsStr[i])) i++;
    const name = attrsStr.slice(nameStart, i);
    if (!name) {
      i++;
      continue;
    }
    const lowerName = name.toLowerCase();

    let afterName = i;
    while (afterName < len && /\s/.test(attrsStr[afterName])) afterName++;

    if (afterName < len && attrsStr[afterName] === '=') {
      let valPos = afterName + 1;
      while (valPos < len && /\s/.test(attrsStr[valPos])) valPos++;
      let valEnd = valPos;
      if (valPos < len && (attrsStr[valPos] === '"' || attrsStr[valPos] === "'")) {
        const q = attrsStr[valPos];
        valEnd = valPos + 1;
        while (valEnd < len && attrsStr[valEnd] !== q) valEnd++;
        if (valEnd < len) valEnd++;
      } else {
        while (valEnd < len && !/[\s>]/.test(attrsStr[valEnd])) valEnd++;
      }
      const raw = attrsStr.slice(nameStart, valEnd);
      if (!map.has(lowerName)) {
        map.set(lowerName, { name, raw });
      }
      i = valEnd;
    } else {
      if (!map.has(lowerName)) {
        map.set(lowerName, { name, raw: name });
      }
      i = afterName;
    }
  }
  return map;
}

/**
 * Safely patch attributes (e.g., `lang`, `class`, `dir`) onto the real opening `<html ...>` tag
 * without `String.prototype.replace` substitution patterns, blocking `on*`, `style`, and prototype keys.
 * @param {string} doc
 * @param {Record<string, string | null | undefined> | undefined} htmlAttrs
 * @returns {string}
 */
function patchHtmlTagAttrs(doc, htmlAttrs) {
  if (!htmlAttrs || typeof htmlAttrs !== 'object') return doc;
  const entries = Object.entries(htmlAttrs).filter(
    ([k, v]) => isSafeHtmlAttrName(k) && v !== undefined && v !== null,
  );
  if (entries.length === 0) return doc;

  const tag = findRootHtmlOpenTag(doc);
  if (!tag) return doc;

  const attrMap = parseHtmlAttributes(doc.slice(tag.attrsStart, tag.attrsEnd));
  for (let i = 0; i < entries.length; i++) {
    const [name, rawVal] = entries[i];
    const escaped = escapeAttrValue(rawVal);
    attrMap.set(name.toLowerCase(), { name, raw: `${name}="${escaped}"` });
  }

  /** @type {string[]} */
  const serialized = [];
  for (const entry of attrMap.values()) {
    serialized.push(entry.raw);
  }
  const openTag = serialized.length > 0
    ? `<html ${serialized.join(' ')}${tag.selfClosing ? ' /' : ''}>`
    : `<html${tag.selfClosing ? ' /' : ''}>`;

  return doc.slice(0, tag.start) + openTag + doc.slice(tag.end);
}

/**
 * Locate the inner slice `[innerStart, innerEnd]` of the real `<head>...</head>` block,
 * skipping HTML comments (`<!-- ... -->`).
 * @param {string} tpl
 * @returns {{ innerStart: number, innerEnd: number } | null}
 */
function findHeadInnerRange(tpl) {
  const openRe = /<!--[\s\S]*?-->|<head(?:\s[^>]*)?>/gi;
  let m;
  let innerStart = -1;
  while ((m = openRe.exec(tpl)) !== null) {
    if (m[0].startsWith('<!--')) continue;
    innerStart = m.index + m[0].length;
    break;
  }
  if (innerStart === -1) return null;

  const closeRe = /<!--[\s\S]*?-->|<\/head\s*>/gi;
  closeRe.lastIndex = innerStart;
  while ((m = closeRe.exec(tpl)) !== null) {
    if (m[0].startsWith('<!--')) continue;
    return { innerStart, innerEnd: m.index };
  }
  return null;
}

/**
 * Remove the first match of `tagRe` inside `headInner`, skipping HTML comments (`<!-- ... -->`).
 * @param {string} headInner
 * @param {RegExp} tagRe
 * @returns {string}
 */
function removeFirstHeadTagOutsideComments(headInner, tagRe) {
  const commentRe = /<!--[\s\S]*?-->/g;
  let cursor = 0;
  let m;
  while ((m = commentRe.exec(headInner)) !== null) {
    const chunk = headInner.slice(cursor, m.index);
    const replaced = chunk.replace(tagRe, '');
    if (replaced !== chunk) {
      return headInner.slice(0, cursor) + replaced + headInner.slice(m.index);
    }
    cursor = m.index + m[0].length;
  }
  const tail = headInner.slice(cursor);
  const replacedTail = tail.replace(tagRe, '');
  if (replacedTail !== tail) {
    return headInner.slice(0, cursor) + replacedTail;
  }
  return headInner;
}

/**
 * Remove fallback `<title>` / `<meta name="description">` / `<link rel="canonical">` strictly
 * inside the real `<head>...</head>` block (skipping HTML comments) when `headExtra` supplies
 * authoritative per-route tags.
 * @param {string} tpl
 * @param {string} headExtra
 * @returns {string}
 */
function dedupeTemplateHeadTags(tpl, headExtra) {
  if (!headExtra) return tpl;
  const range = findHeadInnerRange(tpl);
  if (!range) return tpl;

  const headExtraNoComments = headExtra.replace(/<!--[\s\S]*?-->/g, '');
  let headInner = tpl.slice(range.innerStart, range.innerEnd);
  if (HEAD_TITLE_RE.test(headExtraNoComments)) {
    headInner = removeFirstHeadTagOutsideComments(headInner, HEAD_TITLE_RE);
  }
  if (HEAD_META_DESC_RE.test(headExtraNoComments)) {
    headInner = removeFirstHeadTagOutsideComments(headInner, HEAD_META_DESC_RE);
  }
  if (HEAD_LINK_CANONICAL_RE.test(headExtraNoComments)) {
    headInner = removeFirstHeadTagOutsideComments(headInner, HEAD_LINK_CANONICAL_RE);
  }
  return tpl.slice(0, range.innerStart) + headInner + tpl.slice(range.innerEnd);
}

/**
 * Parse and strictly validate an HTTP(S) origin via `new URL()`, rejecting control chars,
 * userinfo (`user:pass@`), non-HTTP(S) schemes, and invalid hosts/ports.
 * @param {unknown} raw
 * @returns {string | null}
 */
function parseSafeOrigin(raw) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  const authorityPart = trimmed.replace(/^https?:\/\//i, '').split(/[/?#]/, 1)[0];
  if (!authorityPart || authorityPart.includes('@')) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.host || parsed.username || parsed.password) return null;
  if (!parsed.origin || parsed.origin === 'null') return null;
  return parsed.origin;
}

/**
 * Resolve a safe canonical site origin (`https://example.com`) and report whether it came
 * from static configuration (`configured` / `SITE_URL`) vs. per-request headers.
 * Only trusts `X-Forwarded-Proto` / `X-Forwarded-Host` when `options.trustProxy === true`.
 * @param {any} ctx
 * @param {string | undefined} configured
 * @param {{ trustProxy?: boolean }} [options]
 * @returns {{ siteUrl: string, isStatic: boolean }}
 */
function resolveCanonicalSiteUrlInfo(ctx, configured, options = {}) {
  const rawConfigured =
    configured !== undefined && configured !== null && String(configured).trim() !== ''
      ? configured
      : process.env.SITE_URL;
  const staticOrigin = parseSafeOrigin(rawConfigured);
  if (staticOrigin) {
    return { siteUrl: staticOrigin, isStatic: true };
  }

  if (options.trustProxy === true && ctx) {
    const xfProtoTokens = String(
      ctx.getHeader?.('x-forwarded-proto') ?? ctx.request?.headers?.get('x-forwarded-proto') ?? '',
    )
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const xfProtoRaw = xfProtoTokens.length > 0 ? xfProtoTokens[xfProtoTokens.length - 1] : '';
    const xfHostTokens = String(
      ctx.getHeader?.('x-forwarded-host') ?? ctx.request?.headers?.get('x-forwarded-host') ?? '',
    )
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const xfHostRaw = xfHostTokens.length > 0 ? xfHostTokens[xfHostTokens.length - 1] : '';
    if (xfProtoRaw || xfHostRaw) {
      const protoOk = !xfProtoRaw || xfProtoRaw === 'http' || xfProtoRaw === 'https';
      const hostOk = !xfHostRaw || (!CONTROL_CHAR_RE.test(xfHostRaw) && !/[\s/\\?#@]/.test(xfHostRaw));
      if (protoOk && hostOk) {
        const proto = xfProtoRaw || (ctx?.url?.protocol === 'https:' ? 'https' : 'http');
        const host = xfHostRaw || ctx?.url?.host || '';
        if (host) {
          const proxiedOrigin = parseSafeOrigin(`${proto}://${host}`);
          if (proxiedOrigin) {
            return { siteUrl: proxiedOrigin, isStatic: false };
          }
        }
      }
    }
  }

  if (ctx?.url?.origin && ctx.url.origin !== 'null') {
    const reqOrigin = parseSafeOrigin(ctx.url.origin);
    if (reqOrigin) {
      return { siteUrl: reqOrigin, isStatic: false };
    }
  }

  return { siteUrl: 'http://localhost', isStatic: false };
}

/**
 * Strip CR/LF and ASCII control characters from a single-line robots.txt directive value.
 * @param {unknown} val
 * @returns {string}
 */
function sanitizeRobotsValue(val) {
  return String(val ?? '').replace(/[\r\n\x00-\x1f\x7f]+/g, '').trim();
}

/**
 * Read a header value from a `Headers` instance or plain object case-insensitively.
 * @param {any} bag
 * @param {string} name
 * @returns {string | null}
 */
function readHeaderValue(bag, name) {
  if (!bag) return null;
  if (typeof bag.get === 'function') {
    return bag.get(name);
  }
  if (typeof bag === 'object') {
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(bag)) {
      if (k.toLowerCase() === target && v !== undefined && v !== null) {
        return Array.isArray(v) ? v.join(', ') : String(v);
      }
    }
  }
  return null;
}

/**
 * Check whether a `Headers` instance or plain header object contains a header (including `Set-Cookie`).
 * @param {any} bag
 * @param {string} name
 * @returns {boolean}
 */
function hasHeaderValue(bag, name) {
  if (!bag) return false;
  if (name.toLowerCase() === 'set-cookie' && typeof bag.getSetCookie === 'function') {
    if (bag.getSetCookie().length > 0) return true;
  }
  if (typeof bag.has === 'function') {
    return bag.has(name);
  }
  return readHeaderValue(bag, name) !== null;
}

/**
 * Check whether a `Vary` header value contains `*`.
 * @param {string | null} varyVal
 * @returns {boolean}
 */
function hasWildcardVary(varyVal) {
  if (!varyVal) return false;
  return varyVal.split(',').some((tok) => tok.trim() === '*');
}

/**
 * Append a header token to `Vary` without duplication (respecting `*`).
 * @param {Headers} headers
 * @param {string} token
 */
function appendVaryHeader(headers, token) {
  const existing = headers.get('vary');
  if (!existing) {
    headers.set('vary', token);
    return;
  }
  const tokens = existing.split(',').map((t) => t.trim().toLowerCase());
  if (tokens.includes('*') || tokens.includes(token.toLowerCase())) return;
  headers.set('vary', `${existing}, ${token}`);
}

/**
 * Append dynamic-origin `Vary` tokens (`Host`, plus `X-Forwarded-Host` and `X-Forwarded-Proto`
 * when `trustProxy: true`) whenever `siteUrl` was derived from request headers.
 * @param {Response} response
 * @param {{ siteUrl: string, isStatic: boolean }} siteUrlInfo
 * @param {boolean} trustProxy
 * @returns {Response}
 */
function applyDynamicSiteUrlVary(response, siteUrlInfo, trustProxy) {
  if (siteUrlInfo.isStatic) return response;
  const headers = new Headers(response.headers);
  appendVaryHeader(headers, 'Host');
  if (trustProxy) {
    appendVaryHeader(headers, 'X-Forwarded-Host');
    appendVaryHeader(headers, 'X-Forwarded-Proto');
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Snapshot non-Set-Cookie headers from `ctx.responseHeaders` prior to calling `renderFn(ctx)`
 * so `ssrResponseCache` only stores headers written by `renderFn(ctx)` and never leaks outer
 * per-request middleware headers (such as CSP nonces or rate-limit headers) across cached users.
 * @param {any} bag
 * @returns {Map<string, string>}
 */
/**
 * Snapshot non-Set-Cookie headers from `ctx.responseHeaders` prior to calling `renderFn(ctx)`
 * so `ssrResponseCache` only stores headers written by `renderFn(ctx)` and never leaks outer
 * per-request middleware headers (such as CSP nonces or rate-limit headers) across cached users.
 * @param {any} bag
 * @returns {Map<string, string>}
 */
function snapshotResponseHeaders(bag) {
  /** @type {Map<string, string>} */
  const snap = new Map();
  if (!bag) return snap;
  if (typeof bag.forEach === 'function') {
    bag.forEach((v, k) => {
      const lower = k.toLowerCase();
      if (lower !== 'set-cookie') snap.set(lower, String(v));
    });
  } else if (typeof bag === 'object') {
    for (const [k, v] of Object.entries(bag)) {
      if (v === undefined || v === null) continue;
      const lower = k.toLowerCase();
      if (lower !== 'set-cookie') snap.set(lower, Array.isArray(v) ? v.join(', ') : String(v));
    }
  }
  return snap;
}

/**
 * Merge only non-Set-Cookie headers added or modified on `ctx.responseHeaders` during `renderFn(ctx)`
 * onto `response`, leaving outer pre-render middleware headers untouched on `ctx.responseHeaders`
 * (so they are never cached into `ssrResponseCache` and are still applied at outer pipeline exit).
 * Explicit `rendered.headers` (or `rendered instanceof Response`) take precedence over `ctx.setHeader()`,
 * while render-added `ctx.setHeader()` takes precedence over default `ssrHeaders` / template defaults.
 * @param {Response} response
 * @param {any} ctx
 * @param {any} rendered
 * @param {Map<string, string>} preRenderHeaders
 * @returns {{ response: Response, renderSetCacheControl: boolean }}
 */
function mergeRenderAddedCtxHeaders(response, ctx, rendered, preRenderHeaders) {
  let renderSetCacheControl = false;
  if (!ctx?.responseHeaders) {
    return { response, renderSetCacheControl };
  }

  const isExplicitResponse = rendered instanceof Response;
  /** @type {Set<string>} */
  const explicitRenderedHeaderNames = new Set();
  if (!isExplicitResponse && rendered && typeof rendered === 'object' && rendered.headers) {
    for (const k of Object.keys(rendered.headers)) {
      explicitRenderedHeaderNames.add(k.toLowerCase());
    }
  }

  const merged = new Headers(response.headers);
  let mutated = false;
  /** @type {Array<{ key: string, preVal: string | undefined }>} */
  const restoreEntries = [];

  const handleEntry = (v, k) => {
    const lower = k.toLowerCase();
    if (lower === 'set-cookie') return;
    const strVal = Array.isArray(v) ? v.join(', ') : String(v);
    const preVal = preRenderHeaders.get(lower);
    if (preVal === strVal) return;

    if (lower === 'cache-control') {
      renderSetCacheControl = true;
    }

    if (lower === 'vary') {
      const preTokens = new Set(
        (preVal || '')
          .split(',')
          .map((tok) => tok.trim().toLowerCase())
          .filter(Boolean),
      );
      for (const tok of strVal.split(',')) {
        const trimmed = tok.trim();
        if (trimmed && !preTokens.has(trimmed.toLowerCase())) {
          appendVaryHeader(merged, trimmed);
          mutated = true;
        }
      }
      restoreEntries.push({ key: k, preVal });
      return;
    }

    const blockedByExplicit = isExplicitResponse
      ? merged.has(k)
      : explicitRenderedHeaderNames.has(lower);
    if (!blockedByExplicit) {
      merged.set(k, strVal);
      mutated = true;
    }
    restoreEntries.push({ key: k, preVal });
  };

  if (typeof ctx.responseHeaders.forEach === 'function') {
    ctx.responseHeaders.forEach((v, k) => handleEntry(v, k));
    if (ctx.responseHeaders instanceof Headers) {
      for (let i = 0; i < restoreEntries.length; i++) {
        const entry = restoreEntries[i];
        if (entry.preVal !== undefined) {
          ctx.responseHeaders.set(entry.key, entry.preVal);
        } else {
          ctx.responseHeaders.delete(entry.key);
        }
      }
    }
  } else if (typeof ctx.responseHeaders === 'object') {
    for (const [k, v] of Object.entries(ctx.responseHeaders)) {
      if (v !== undefined && v !== null) handleEntry(v, k);
    }
  }

  if (!mutated) {
    return { response, renderSetCacheControl };
  }
  return {
    response: new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: merged,
    }),
    renderSetCacheControl,
  };
}

/**
 * Compute a lightweight filesystem stat signature for template cache revalidation.
 * @param {string | undefined} templatePath
 * @returns {Promise<string | null>}
 */
async function getTemplateStatSignature(templatePath) {
  if (!templatePath) return null;
  try {
    const st = await fs.promises.stat(templatePath);
    return `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`;
  } catch {
    return null;
  }
}

/**
 * Build XML sitemap string from route definitions.
 * @param {string} siteUrl
 * @param {Array<string | { path: string, lastmod?: string, changefreq?: string, priority?: number }>} routes
 */
export function buildSitemapXml(siteUrl, routes) {
  const base = String(siteUrl || '').replace(/\/+$/, '');
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ];
  const seen = new Set();
  for (let i = 0; i < routes.length; i++) {
    const entry = routes[i];
    const routePath = typeof entry === 'string' ? entry : entry?.path;
    if (!routePath || typeof routePath !== 'string') continue;
    const norm = routePath.startsWith('/') ? routePath : `/${routePath}`;
    if (seen.has(norm)) continue;
    seen.add(norm);
    const loc = `${base}${norm === '/' ? '/' : norm}`;
    lines.push('  <url>');
    lines.push(`    <loc>${escapeXml(loc)}</loc>`);
    if (typeof entry === 'object' && entry.lastmod) {
      lines.push(`    <lastmod>${escapeXml(entry.lastmod)}</lastmod>`);
    }
    if (typeof entry === 'object' && entry.changefreq) {
      lines.push(`    <changefreq>${escapeXml(entry.changefreq)}</changefreq>`);
    }
    if (typeof entry === 'object' && typeof entry.priority === 'number' && Number.isFinite(entry.priority)) {
      const p = Math.max(0, Math.min(1, entry.priority));
      lines.push(`    <priority>${p.toFixed(1)}</priority>`);
    }
    lines.push('  </url>');
  }
  lines.push('</urlset>');
  return lines.join('\n') + '\n';
}

/**
 * Build `robots.txt` text from configuration.
 * @param {string} siteUrl
 * @param {{ allow?: string[], disallow?: string[], sitemap?: boolean | string }} [opts]
 */
export function buildRobotsTxt(siteUrl, opts = {}) {
  const safeBase = sanitizeRobotsValue(siteUrl).replace(/\/+$/, '');
  const lines = ['User-agent: *'];
  const rawAllow = Array.isArray(opts?.allow) && opts.allow.length > 0 ? opts.allow : ['/'];
  for (const p of rawAllow) {
    const clean = sanitizeRobotsValue(p);
    if (clean) lines.push(`Allow: ${clean}`);
  }
  if (Array.isArray(opts?.disallow)) {
    for (const p of opts.disallow) {
      const clean = sanitizeRobotsValue(p);
      if (clean) lines.push(`Disallow: ${clean}`);
    }
  }
  if (opts?.sitemap !== false) {
    const cleanSitemap = typeof opts?.sitemap === 'string' ? sanitizeRobotsValue(opts.sitemap) : '';
    const smUrl = cleanSitemap
      ? (/^https?:\/\//i.test(cleanSitemap)
          ? cleanSitemap
          : `${safeBase}${cleanSitemap.startsWith('/') ? '' : '/'}${cleanSitemap}`)
      : `${safeBase}/sitemap.xml`;
    lines.push('');
    lines.push(`Sitemap: ${smUrl}`);
  }
  return lines.join('\n') + '\n';
}

/**
 * Safely serialize initial SSR hydration state for inline `<script>` or `<script type="application/json">` embedding.
 * Escapes `<`, `>`, `&`, `\u2028`, `\u2029` to prevent `</script>` injection.
 * Handles non-JSON-serializable values (`JSON.stringify(state) === undefined`) safely.
 * @param {any} state
 * @param {{ json?: boolean }} [opts]
 * @returns {string}
 */
function safeSerializeSsrState(state, opts = undefined) {
  const json = JSON.stringify(state);
  if (json === undefined) {
    return opts?.json ? 'null' : 'undefined';
  }
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Render an SSR payload into an HTML template in a single XSS-safe pass.
 * @param {any} ctx
 * @param {any} rendered
 * @param {{
 *   template?: string,
 *   templatePath?: string,
 *   cacheTemplate?: boolean,
 *   ssrStateKey?: string,
 *   ssrStateMode?: 'script' | 'json',
 *   headers?: Record<string, string>,
 * }} options
 * @param {{ loaded: boolean, value: string | null, statKey: string | null }} templateCache
 * @param {string | null} [precomputedTemplateSig]
 * @returns {Promise<Response>}
 */
async function buildSsrResponse(ctx, rendered, options, templateCache, precomputedTemplateSig = undefined) {
  if (rendered instanceof Response) {
    return rendered;
  }

  const shouldCache = options.cacheTemplate ?? isProductionEnv();
  let tpl = options.template || DEFAULT_SSR_TEMPLATE;
  if (!options.template && options.templatePath) {
    if (shouldCache) {
      const currentSig =
        precomputedTemplateSig !== undefined
          ? precomputedTemplateSig
          : await getTemplateStatSignature(options.templatePath);
      if (
        templateCache.loaded &&
        templateCache.value !== null &&
        currentSig !== null &&
        templateCache.statKey === currentSig
      ) {
        tpl = templateCache.value;
      } else {
        try {
          const freshTpl = await fs.promises.readFile(options.templatePath, 'utf8');
          const sigAfterRead = currentSig ?? (await getTemplateStatSignature(options.templatePath));
          templateCache.loaded = true;
          templateCache.value = freshTpl;
          templateCache.statKey = sigAfterRead;
          tpl = freshTpl;
        } catch {
          tpl = templateCache.loaded && templateCache.value !== null
            ? templateCache.value
            : DEFAULT_SSR_TEMPLATE;
        }
      }
    } else {
      try {
        tpl = await fs.promises.readFile(options.templatePath, 'utf8');
      } catch {
        tpl = DEFAULT_SSR_TEMPLATE;
      }
    }
  }

  const stateKey =
    typeof options.ssrStateKey === 'string' &&
    SAFE_JS_IDENT_RE.test(options.ssrStateKey) &&
    !FORBIDDEN_SSR_STATE_KEYS.has(options.ssrStateKey)
      ? options.ssrStateKey
      : '__NULWELD_SSR_STATE__';
  const stateMode = options.ssrStateMode === 'json' ? 'json' : 'script';

  const htmlBody = typeof rendered === 'string' ? rendered : String(rendered.html || '');
  const headExtra = typeof rendered === 'object' && rendered.head ? String(rendered.head) : '';
  const htmlAttrs = typeof rendered === 'object' && rendered.htmlAttrs && typeof rendered.htmlAttrs === 'object'
    ? rendered.htmlAttrs
    : undefined;
  let stateScript = '';
  if (typeof rendered === 'object' && rendered.state !== undefined) {
    if (stateMode === 'json') {
      stateScript = `<script id="${stateKey}" type="application/json">${safeSerializeSsrState(rendered.state, { json: true })}</script>`;
    } else {
      stateScript = `<script>window.${stateKey}=${safeSerializeSsrState(rendered.state)};</script>`;
    }
  }
  const status = typeof rendered === 'object' && typeof rendered.status === 'number' ? rendered.status : 200;

  // Single-pass template replacement with a function replacer:
  // - Only deduplicate template fallback head tags when `<!--ssr-head-->` is present and `headExtra` will be injected.
  // - Prevents `$'` / `$&` / `` $` `` replacement-pattern injection in stateScript/htmlBody/headExtra.
  // - Prevents htmlBody from injecting subsequent placeholders (`<!--ssr-state-->`, `</body>`).
  const hasHeadPlaceholder = tpl.includes('<!--ssr-head-->');
  const preparedTpl = hasHeadPlaceholder && headExtra
    ? dedupeTemplateHeadTags(tpl, headExtra)
    : tpl;
  const outletToken = preparedTpl.includes('<!--ssr-outlet-->')
    ? '<!--ssr-outlet-->'
    : preparedTpl.includes('<div id="app"></div>')
      ? '<div id="app"></div>'
      : null;
  const hasStatePlaceholder = preparedTpl.includes('<!--ssr-state-->');
  const closingBodyMatch = !hasStatePlaceholder && stateScript ? /<\/body>/i.exec(preparedTpl) : null;
  const stateToken = hasStatePlaceholder
    ? '<!--ssr-state-->'
    : closingBodyMatch
      ? closingBodyMatch[0]
      : null;

  /** @type {string[]} */
  const tokens = [];
  if (hasHeadPlaceholder) tokens.push('<!--ssr-head-->');
  if (outletToken) tokens.push(outletToken);
  if (stateToken) tokens.push(stateToken);

  let doc = preparedTpl;
  let replacedState = false;
  if (tokens.length > 0) {
    const pattern = new RegExp(
      tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
      'g'
    );
    let replacedHead = false;
    let replacedOutlet = false;
    doc = preparedTpl.replace(pattern, (match) => {
      if (match === '<!--ssr-head-->' && !replacedHead) {
        replacedHead = true;
        return headExtra;
      }
      if (outletToken && match === outletToken && !replacedOutlet) {
        replacedOutlet = true;
        return outletToken === '<div id="app"></div>'
          ? `<div id="app">${htmlBody}</div>`
          : htmlBody;
      }
      if (stateToken && match === stateToken && !replacedState) {
        replacedState = true;
        return !hasStatePlaceholder
          ? `${stateScript}${match}`
          : stateScript;
      }
      return match;
    });
  }
  if (!outletToken) {
    doc += htmlBody;
  }
  if (stateScript && !replacedState) {
    doc += stateScript;
  }
  if (htmlAttrs) {
    doc = patchHtmlTagAttrs(doc, htmlAttrs);
  }

  const headers = new Headers(options.headers || {});
  if (typeof rendered === 'object' && rendered.headers) {
    for (const [k, v] of Object.entries(rendered.headers)) {
      headers.set(k, v);
    }
  }
  if (!headers.has('content-type')) {
    headers.set('content-type', 'text/html; charset=utf-8');
  }
  if (!headers.has('x-content-type-options')) {
    headers.set('x-content-type-options', 'nosniff');
  }
  if (!headers.has('cache-control')) {
    headers.set('cache-control', 'private, no-cache');
  }
  const isNullBodyStatus = status === 204 || status === 205 || status === 304;
  if (!isNullBodyStatus && !headers.has('content-length') && !headers.has('content-encoding')) {
    headers.set('content-length', String(Buffer.byteLength(doc, 'utf8')));
  }

  return new Response(isNullBodyStatus || ctx.method === 'HEAD' ? null : doc, { status, headers });
}

/**
 * Create SSR middleware rendering `@nulweld/web` apps via `renderToString()` into an HTML template.
 * @param {{
 *   render: (ctx: any, meta?: { siteUrl: string }) => (string | { html: string, head?: string, htmlAttrs?: Record<string, string | null | undefined>, state?: any, status?: number, headers?: Record<string, string> } | Response | null | undefined | Promise<any>),
 *   template?: string,
 *   templatePath?: string,
 *   cacheTemplate?: boolean,
 *   ssrStateKey?: string,
 *   ssrStateMode?: 'script' | 'json',
 *   afterRoutes?: boolean,
 *   path?: any,
 *   exclude?: any[],
 *   headers?: Record<string, string>,
 *   seo?: { siteUrl?: string },
 *   trustProxy?: boolean,
 * }} options
 */
export function createSsrMiddleware(options) {
  if (!options || typeof options.render !== 'function') {
    throw new TypeError('SsrModule.forRoot({ render }) requires a render(ctx) function.');
  }
  if (options.ssrStateKey !== undefined) {
    if (
      typeof options.ssrStateKey !== 'string' ||
      !SAFE_JS_IDENT_RE.test(options.ssrStateKey) ||
      FORBIDDEN_SSR_STATE_KEYS.has(options.ssrStateKey)
    ) {
      throw new TypeError(`Invalid ssrStateKey: ${String(options.ssrStateKey)}`);
    }
  }
  if (options.ssrStateMode !== undefined && options.ssrStateMode !== 'script' && options.ssrStateMode !== 'json') {
    throw new TypeError(`Invalid ssrStateMode: ${String(options.ssrStateMode)}. Expected 'script' or 'json'.`);
  }

  const excludePatterns = Array.isArray(options.exclude)
    ? options.exclude
    : DEFAULT_SSR_EXCLUDES;
  const trustProxy = options.trustProxy === true;
  const templateCache = {
    loaded: false,
    value: /** @type {string | null} */ (null),
    statKey: /** @type {string | null} */ (null),
  };

  return async function ssrMiddleware(ctx, next) {
    if (ctx.method !== 'GET' && ctx.method !== 'HEAD') {
      return next();
    }
    const rawPathOnly = extractRawPathFromUrl(ctx.rawUrl || ctx.pathname);
    const ssrPathInfo = analyzeSsrPath(rawPathOnly, ctx.pathname);
    if (!ssrPathInfo) {
      return next();
    }
    const { checkPath, candidates } = ssrPathInfo;
    if (options.path && !candidates.every((c) => matchPathPattern(options.path, c))) {
      return next();
    }
    if (excludePatterns.some((pat) => candidates.some((c) => matchPathPattern(pat, c, { exactRoot: true })))) {
      return next();
    }

    const siteUrlInfo = resolveCanonicalSiteUrlInfo(ctx, options.seo?.siteUrl, { trustProxy });
    const siteUrl = siteUrlInfo.siteUrl;

    if (options.afterRoutes) {
      const downstream = await next();
      if (!(downstream instanceof Response) || downstream.status !== 404) {
        return downstream;
      }
      if (path.extname(checkPath)) {
        return downstream;
      }
      const preRenderHeaders = snapshotResponseHeaders(ctx.responseHeaders);
      const rendered = await options.render(ctx, { siteUrl });
      if (rendered === null || rendered === undefined) {
        return downstream;
      }
      if (downstream.body) {
        downstream.body.cancel().catch(() => {});
      }
      const built = await buildSsrResponse(ctx, rendered, options, templateCache);
      const { response: mergedRes } = mergeRenderAddedCtxHeaders(built, ctx, rendered, preRenderHeaders);
      return applyDynamicSiteUrlVary(mergedRes, siteUrlInfo, trustProxy);
    }

    // Default standalone mode: invoke render(ctx); returning null/undefined delegates to next()
    const preRenderHeaders = snapshotResponseHeaders(ctx.responseHeaders);
    const rendered = await options.render(ctx, { siteUrl });
    if (rendered === null || rendered === undefined) {
      return next();
    }
    const built = await buildSsrResponse(ctx, rendered, options, templateCache);
    const { response: mergedRes } = mergeRenderAddedCtxHeaders(built, ctx, rendered, preRenderHeaders);
    return applyDynamicSiteUrlVary(mergedRes, siteUrlInfo, trustProxy);
  };
}

/**
 * Dynamic `SsrModule` serving server-rendered `@nulweld/web` HTML pages on the same port.
 * Supports both synchronous `forRoot(options)` and DI-enabled `forRootAsync({ imports?, inject?, useFactory })`.
 */
export const SsrModule = {
  /**
   * @param {Parameters<typeof createSsrMiddleware>[0]} options
   */
  forRoot(options) {
    const mw = createSsrMiddleware(options);
    return {
      module: defineModule({
        name: 'SsrModule',
      }),
      providers: [{ provide: SSR_OPTIONS, useValue: options }],
      exports: [SSR_OPTIONS],
      middleware: [mw],
    };
  },

  /**
   * Register `SsrModule` asynchronously with DI providers (e.g. `DataSource`, services, `ConfigService`).
   * @param {{
   *   imports?: any[],
   *   inject?: any[],
   *   useFactory: (...deps: any[]) => Parameters<typeof createSsrMiddleware>[0] | Promise<Parameters<typeof createSsrMiddleware>[0]>,
   * }} asyncOptions
   */
  forRootAsync(asyncOptions) {
    if (!asyncOptions || typeof asyncOptions.useFactory !== 'function') {
      throw new TypeError('SsrModule.forRootAsync({ useFactory }) requires a useFactory function.');
    }
    /** @type {{ mw: ((ctx: any, next: () => Promise<any>) => Promise<any>) | null }} */
    const resolvedBox = { mw: null };

    const deferredMiddleware = async function deferredSsrMiddleware(ctx, next) {
      if (!resolvedBox.mw) return next();
      return resolvedBox.mw(ctx, next);
    };

    return {
      module: defineModule({
        name: 'SsrModule',
      }),
      imports: Array.isArray(asyncOptions.imports) ? asyncOptions.imports : [],
      providers: [
        {
          provide: SSR_OPTIONS,
          inject: Array.isArray(asyncOptions.inject) ? asyncOptions.inject : [],
          useFactory: async (...deps) => {
            const opts = await asyncOptions.useFactory(...deps);
            resolvedBox.mw = createSsrMiddleware(opts);
            return opts;
          },
        },
      ],
      exports: [SSR_OPTIONS],
      middleware: [deferredMiddleware],
    };
  },
};

/**
 * Create unified single-port frontend hosting middleware coordinating hashed static assets
 * AND either SPA `index.html` fallback OR `@nulweld/web` SSR without `index.html` shadowing
 * or API route shadowing.
 *
 * Execution order per `GET`/`HEAD` request:
 * 1. Exact static file under `root` (in `ssr` mode, skips directory `index.html` so `/` hits SSR).
 * 2. Downstream backend routes (`await next()`) so `/api/*`, `/health/*`, `/__devtools/*`, `/admin/*`,
 *    and custom controllers always take precedence.
 * 3. On downstream `404` for non-excluded routes:
 *    - Built-in `/sitemap.xml` & `/robots.txt` when configured
 *    - On extensionless routes:
 *      - `mode: 'spa'` serves `<root>/<index>`
 *      - `mode: 'ssr'` renders `render(ctx)` / `ssrEntry` into `<root>/<index>` (or `template`/`templatePath`)
 *
 * @param {{
 *   mode?: 'spa' | 'ssr' | 'auto',
 *   root?: string,
 *   prefix?: string,
 *   index?: string,
 *   exclude?: any[],
 *   immutablePattern?: RegExp,
 *   maxAge?: number,
 *   dotfiles?: 'deny' | 'ignore',
 *   headers?: Record<string, string>,
 *   render?: (ctx: any, meta?: { siteUrl: string }) => (string | { html: string, head?: string, htmlAttrs?: Record<string, string | null | undefined>, state?: any, status?: number, headers?: Record<string, string> } | Response | null | undefined | Promise<any>),
 *   ssrEntry?: string,
 *   template?: string,
 *   templatePath?: string,
 *   cacheTemplate?: boolean,
 *   ssrStateKey?: string,
 *   ssrStateMode?: 'script' | 'json',
 *   ssrHeaders?: Record<string, string>,
 *   seo?: {
 *     siteUrl?: string,
 *     sitemap?: false | { routes: Array<string | { path: string, lastmod?: string, changefreq?: string, priority?: number }> | ((ctx: any) => any) },
 *     robots?: false | { allow?: string[], disallow?: string[], sitemap?: boolean | string },
 *   },
 *   ssrCache?: boolean | {
 *     ttlMs?: number,
 *     maxEntries?: number,
 *     varyByCookies?: string[],
 *     varyByHeaders?: string[],
 *   },
 *   trustProxy?: boolean,
 * }} options
 */
export function createWebAppMiddleware(options) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('WebAppModule.forRoot(options) requires an options object.');
  }

  const resolvedSsrEntryPath =
    typeof options.ssrEntry === 'string' && options.ssrEntry.trim().length > 0
      ? path.resolve(options.ssrEntry.trim())
      : null;
  const hasSsrRenderer = typeof options.render === 'function' || resolvedSsrEntryPath !== null;
  const effectiveMode =
    options.mode === 'ssr' || (options.mode !== 'spa' && hasSsrRenderer)
      ? 'ssr'
      : 'spa';

  if (effectiveMode === 'ssr' && !hasSsrRenderer) {
    throw new TypeError('WebAppModule in "ssr" mode requires a render(ctx) function or ssrEntry module path.');
  }
  if (effectiveMode === 'spa' && !options.root) {
    throw new TypeError('WebAppModule in "spa" mode requires a `root` directory path.');
  }
  if (options.ssrStateKey !== undefined) {
    if (
      typeof options.ssrStateKey !== 'string' ||
      !SAFE_JS_IDENT_RE.test(options.ssrStateKey) ||
      FORBIDDEN_SSR_STATE_KEYS.has(options.ssrStateKey)
    ) {
      throw new TypeError(`Invalid ssrStateKey: ${String(options.ssrStateKey)}`);
    }
  }
  if (options.ssrStateMode !== undefined && options.ssrStateMode !== 'script' && options.ssrStateMode !== 'json') {
    throw new TypeError(`Invalid ssrStateMode: ${String(options.ssrStateMode)}. Expected 'script' or 'json'.`);
  }

  const rootDir = options.root ? path.resolve(options.root) : null;
  const prefix = normalizePath(options.prefix || '/');
  const indexFile = options.index || 'index.html';
  const immutableRe = options.immutablePattern || DEFAULT_HASHED_RE;
  const maxAge = options.maxAge ?? 0;
  const excludePatterns = Array.isArray(options.exclude)
    ? options.exclude
    : DEFAULT_SSR_EXCLUDES;
  const trustProxy = options.trustProxy === true;
  const templateCache = {
    loaded: false,
    value: /** @type {string | null} */ (null),
    statKey: /** @type {string | null} */ (null),
  };

  /** @type {Promise<any> | null} */
  let ssrEntryPromise = null;

  async function resolveSsrModule() {
    if (!resolvedSsrEntryPath) return null;
    if (!ssrEntryPromise) {
      ssrEntryPromise = import(pathToFileURL(resolvedSsrEntryPath).href).catch((err) => {
        ssrEntryPromise = null;
        throw err;
      });
    }
    return ssrEntryPromise;
  }

  const seoConfig = options.seo && typeof options.seo === 'object' ? options.seo : null;
  const ssrCacheOpt = options.ssrCache;
  const ssrCacheEnabled = Boolean(ssrCacheOpt);
  const ssrCacheTtlMs =
    typeof ssrCacheOpt === 'object' && Number.isFinite(ssrCacheOpt.ttlMs)
      ? Math.max(0, Number(ssrCacheOpt.ttlMs))
      : 60_000;
  const ssrCacheMaxEntries =
    typeof ssrCacheOpt === 'object' && Number.isFinite(ssrCacheOpt.maxEntries)
      ? Math.max(1, Number(ssrCacheOpt.maxEntries))
      : 200;
  const ssrCacheVaryCookies =
    typeof ssrCacheOpt === 'object' && Array.isArray(ssrCacheOpt.varyByCookies)
      ? ssrCacheOpt.varyByCookies.map((c) => String(c))
      : [];
  const ssrCacheVaryHeaders = (() => {
    if (typeof ssrCacheOpt !== 'object' || !Array.isArray(ssrCacheOpt.varyByHeaders)) return [];
    /** @type {Array<{ lower: string, canonical: string }>} */
    const out = [];
    const seen = new Set();
    for (let i = 0; i < ssrCacheOpt.varyByHeaders.length; i++) {
      const trimmed = String(ssrCacheOpt.varyByHeaders[i] || '').trim();
      if (!trimmed || !SAFE_HEADER_NAME_RE.test(trimmed)) continue;
      const lower = trimmed.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      out.push({ lower, canonical: trimmed });
    }
    return out;
  })();
  /** @type {Map<string, { body: string, status: number, headers: Array<[string, string]>, etag: string, expiresAt: number }>} */
  const ssrResponseCache = new Map();
  /** @type {string | null} */
  let lastSsrCacheTemplateSig = null;

  /**
   * @param {any} ctx
   * @param {string} pathname
   * @param {string} siteUrl
   * @param {string | null} templateSig
   */
  function buildSsrCacheKey(ctx, pathname, siteUrl, templateSig) {
    const search = ctx.url?.search || '';
    const cookies = ctx.cookies || {};
    const cookieValues = ssrCacheVaryCookies.map((name) => String(cookies[name] ?? ''));
    const headerValues = ssrCacheVaryHeaders.map(({ lower }) => {
      const val = ctx.getHeader?.(lower) ?? ctx.request?.headers?.get(lower) ?? '';
      return String(val).trim().toLowerCase();
    });
    return JSON.stringify([
      siteUrl,
      templateSig || '',
      pathname,
      search,
      cookieValues,
      headerValues,
    ]);
  }

  const ssrRenderOptions = {
    template: options.template,
    templatePath: options.templatePath ?? (rootDir ? path.join(rootDir, indexFile) : undefined),
    cacheTemplate: options.cacheTemplate,
    ssrStateKey: options.ssrStateKey,
    ssrStateMode: options.ssrStateMode,
    headers: options.ssrHeaders,
  };

  /**
   * Lazily resolve and cache `fs.promises.realpath` for a protected SSR file path.
   * @param {string | null | undefined} filePath
   */
  function createLazyRealPathGetter(filePath) {
    /** @type {{ realPath: string | null }} */
    const cache = { realPath: null };
    return async function getRealPath() {
      if (!filePath) return null;
      if (cache.realPath !== null) return cache.realPath;
      try {
        const resolved = await fs.promises.realpath(filePath);
        cache.realPath = resolved;
        return resolved;
      } catch {
        return null;
      }
    };
  }

  const getRealRootPath = createLazyRealPathGetter(rootDir);
  const getRootIndexRealPath = createLazyRealPathGetter(
    rootDir && indexFile ? path.join(rootDir, indexFile) : null,
  );
  const getSsrEntryRealPath = createLazyRealPathGetter(resolvedSsrEntryPath);
  const customTemplatePath =
    typeof options.templatePath === 'string' && options.templatePath.trim().length > 0
      ? path.resolve(options.templatePath.trim())
      : null;
  const getTemplateRealPath = createLazyRealPathGetter(customTemplatePath);

  const forbiddenResponse = () =>
    new Response('Forbidden', { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' } });

  return async function webAppMiddleware(ctx, next) {
    if (ctx.method !== 'GET' && ctx.method !== 'HEAD') {
      return next();
    }

    const rawPathOnly = extractRawPathFromUrl(ctx.rawUrl || ctx.url.pathname);
    const reqPathRaw = rawPathOnly.startsWith('/') ? rawPathOnly : ctx.url.pathname;
    if (hasUnsafePath(rawPathOnly)) {
      const candidatePath = normalizeDecodedPath(reqPathRaw);
      if (prefix === '/' || !candidatePath || candidatePath === prefix || candidatePath.startsWith(prefix + '/') || reqPathRaw === prefix || reqPathRaw.startsWith(prefix + '/')) {
        return forbiddenResponse();
      }
      return next();
    }

    const decodedPath = normalizeDecodedPath(reqPathRaw);
    if (!decodedPath) {
      return forbiddenResponse();
    }
    if (prefix !== '/' && decodedPath !== prefix && !decodedPath.startsWith(prefix + '/')) {
      return next();
    }

    const subPath = prefix === '/' ? decodedPath : (decodedPath.slice(prefix.length) || '/');
    if (hasUnsafeDecodedPath(subPath)) {
      return forbiddenResponse();
    }

    // 1. Try exact static asset under `rootDir` (if configured)
    if (rootDir) {
      const resolved = await resolveStaticPathAsync(rootDir, subPath, { alreadyDecoded: true });
      if (resolved.status === 'forbidden') {
        return forbiddenResponse();
      }
      if (resolved.status === 'dotfile') {
        if (options.dotfiles === 'ignore') {
          return next();
        }
        if (subPath === '/.well-known' || subPath.startsWith('/.well-known/')) {
          const downstream = await next();
          if (ctx.route && downstream instanceof Response) {
            return downstream;
          }
          if (downstream instanceof Response && downstream.body) {
            downstream.body.cancel().catch(() => {});
          }
        }
        return forbiddenResponse();
      }

      let targetFile = null;
      if (resolved.status === 'ok') {
        let stat = null;
        try {
          stat = await fs.promises.stat(resolved.realFile);
        } catch {
          stat = null;
        }
        if (stat && stat.isFile()) {
          // In SSR mode, never serve root index.html, ssrEntry, or custom templatePath statically
          let suppressStatic = false;
          if (effectiveMode === 'ssr') {
            const rootIdxReal = await getRootIndexRealPath();
            if (rootIdxReal) {
              suppressStatic = sameRealPath(resolved.realFile, rootIdxReal);
            } else {
              const normSub = subPath.toLowerCase();
              suppressStatic = normSub === `/${indexFile.toLowerCase()}` || normSub === '/';
            }
            if (!suppressStatic && resolvedSsrEntryPath) {
              const ssrEntryReal = await getSsrEntryRealPath();
              if (ssrEntryReal) {
                if (
                  sameRealPath(resolved.realFile, ssrEntryReal) ||
                  sameRealPath(resolved.realFile, `${ssrEntryReal}.map`)
                ) {
                  suppressStatic = true;
                } else {
                  const realRoot = await getRealRootPath();
                  const ssrEntryDir = path.dirname(ssrEntryReal);
                  if (
                    realRoot &&
                    isPathInside(realRoot, ssrEntryDir) &&
                    !sameRealPath(realRoot, ssrEntryDir) &&
                    isPathInside(ssrEntryDir, resolved.realFile)
                  ) {
                    suppressStatic = true;
                  }
                }
              }
            }
            if (!suppressStatic && customTemplatePath) {
              const tplReal = await getTemplateRealPath();
              if (tplReal && sameRealPath(resolved.realFile, tplReal)) {
                suppressStatic = true;
              }
            }
          }
          if (!suppressStatic) {
            targetFile = resolved.realFile;
          }
        } else if (stat && stat.isDirectory() && effectiveMode === 'spa' && indexFile) {
          const idxRes = await resolveStaticPathAsync(rootDir, path.posix.join(subPath, indexFile), { alreadyDecoded: true });
          if (idxRes.status === 'ok') {
            try {
              const idxStat = await fs.promises.stat(idxRes.realFile);
              if (idxStat.isFile()) targetFile = idxRes.realFile;
            } catch {
              targetFile = null;
            }
          }
        }
      }

      if (targetFile) {
        const fileRes = await serveStaticFile(targetFile, ctx, options, immutableRe, maxAge);
        if (fileRes) return fileRes;
      }
    }

    // 2. Always execute downstream routes first so API/Health/DevTools/Admin routes take precedence
    const downstream = await next();
    if (!(downstream instanceof Response) || downstream.status !== 404) {
      return downstream;
    }

    // 3. Do not serve SEO or SPA/SSR fallbacks for excluded backend prefixes
    if (excludePatterns.some((pat) => matchPathPattern(pat, decodedPath, { exactRoot: true }))) {
      return downstream;
    }

    const siteUrlInfo = resolveCanonicalSiteUrlInfo(ctx, seoConfig?.siteUrl, { trustProxy });
    const siteUrl = siteUrlInfo.siteUrl;

    // 4. Built-in framework SEO endpoints (`/sitemap.xml` & `/robots.txt`)
    if ((seoConfig || resolvedSsrEntryPath) && (subPath === '/sitemap.xml' || subPath === '/robots.txt')) {
      const ssrModForSeo = resolvedSsrEntryPath ? await resolveSsrModule() : null;
      const seoCacheControl = siteUrlInfo.isStatic ? 'public, max-age=3600' : 'private, no-store';
      const seoVary = siteUrlInfo.isStatic
        ? null
        : (trustProxy ? 'Host, X-Forwarded-Host, X-Forwarded-Proto' : 'Host');

      if (subPath === '/sitemap.xml' && seoConfig?.sitemap !== false) {
        const sitemapCfg = seoConfig?.sitemap;
        const routeSource =
          sitemapCfg && typeof sitemapCfg === 'object' && sitemapCfg.routes
            ? sitemapCfg.routes
            : ssrModForSeo && typeof ssrModForSeo.getSitemapRoutes === 'function'
              ? ssrModForSeo.getSitemapRoutes
              : null;
        if (routeSource) {
          const routesList = typeof routeSource === 'function' ? await routeSource(ctx) : routeSource;
          if (Array.isArray(routesList)) {
            if (downstream.body) downstream.body.cancel().catch(() => {});
            const xml = buildSitemapXml(siteUrl, routesList);
            /** @type {Record<string, string>} */
            const smHeaders = {
              'content-type': 'application/xml; charset=utf-8',
              'content-length': String(Buffer.byteLength(xml, 'utf8')),
              'cache-control': seoCacheControl,
              'x-content-type-options': 'nosniff',
            };
            if (seoVary) smHeaders['vary'] = seoVary;
            return new Response(ctx.method === 'HEAD' ? null : xml, {
              status: 200,
              headers: smHeaders,
            });
          }
        }
      }

      const hasSitemapEnabled =
        seoConfig?.sitemap !== false &&
        Boolean(seoConfig?.sitemap || typeof ssrModForSeo?.getSitemapRoutes === 'function');
      if (
        subPath === '/robots.txt' &&
        seoConfig?.robots !== false &&
        (seoConfig?.robots || hasSitemapEnabled)
      ) {
        if (downstream.body) downstream.body.cancel().catch(() => {});
        const robotsOpts =
          seoConfig?.robots && typeof seoConfig.robots === 'object' ? { ...seoConfig.robots } : {};
        if (robotsOpts.sitemap === undefined && prefix !== '/') {
          robotsOpts.sitemap = `${prefix}/sitemap.xml`;
        }
        const txt = buildRobotsTxt(siteUrl, robotsOpts);
        /** @type {Record<string, string>} */
        const robHeaders = {
          'content-type': 'text/plain; charset=utf-8',
          'content-length': String(Buffer.byteLength(txt, 'utf8')),
          'cache-control': seoCacheControl,
          'x-content-type-options': 'nosniff',
        };
        if (seoVary) robHeaders['vary'] = seoVary;
        return new Response(ctx.method === 'HEAD' ? null : txt, {
          status: 200,
          headers: robHeaders,
        });
      }
    }

    // 5. Do not fallback for explicit file extensions
    if (path.extname(subPath)) {
      return downstream;
    }

    if (effectiveMode === 'ssr') {
      const authHeader = ctx.getHeader?.('authorization') ?? ctx.request?.headers?.get('authorization');
      const hasAuthorization = authHeader !== null && authHeader !== undefined;

      const templateSig =
        !ssrRenderOptions.template && ssrRenderOptions.templatePath
          ? await getTemplateStatSignature(ssrRenderOptions.templatePath)
          : null;
      if (templateSig !== null && lastSsrCacheTemplateSig !== null && templateSig !== lastSsrCacheTemplateSig) {
        ssrResponseCache.clear();
      }
      if (templateSig !== null) {
        lastSsrCacheTemplateSig = templateSig;
      }

      const hasPreRenderSetCookie = hasHeaderValue(ctx.responseHeaders, 'set-cookie');
      const canUseSsrCache = ssrCacheEnabled && ssrCacheTtlMs > 0 && !hasAuthorization && !hasPreRenderSetCookie;
      const cacheKey = canUseSsrCache ? buildSsrCacheKey(ctx, decodedPath, siteUrl, templateSig) : null;
      if (cacheKey && ssrResponseCache.has(cacheKey)) {
        const cached = ssrResponseCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
          // LRU refresh
          ssrResponseCache.delete(cacheKey);
          ssrResponseCache.set(cacheKey, cached);
          if (downstream.body) downstream.body.cancel().catch(() => {});
          const inm = ctx.getHeader?.('if-none-match') ?? ctx.request?.headers?.get('if-none-match') ?? null;
          if (matchesIfNoneMatch(inm, cached.etag)) {
            const h304 = new Headers(cached.headers);
            h304.delete('content-type');
            h304.delete('content-length');
            return new Response(null, { status: 304, headers: h304 });
          }
          return new Response(ctx.method === 'HEAD' ? null : cached.body, {
            status: cached.status,
            headers: new Headers(cached.headers),
          });
        }
        ssrResponseCache.delete(cacheKey);
      }

      let renderFn = typeof options.render === 'function' ? options.render : null;
      if (!renderFn && resolvedSsrEntryPath) {
        const mod = await resolveSsrModule();
        renderFn =
          typeof mod?.render === 'function'
            ? mod.render
            : typeof mod?.default === 'function'
              ? mod.default
              : null;
        if (!renderFn) {
          throw new Error(`SSR entry "${resolvedSsrEntryPath}" must export a render(ctx) or default function.`);
        }
      }

      const preRenderHeaders = snapshotResponseHeaders(ctx.responseHeaders);
      const rendered = await /** @type {Function} */ (renderFn)(ctx, { siteUrl });
      if (rendered === null || rendered === undefined) {
        return downstream;
      }
      if (downstream.body) {
        downstream.body.cancel().catch(() => {});
      }

      let response = await buildSsrResponse(ctx, rendered, ssrRenderOptions, templateCache, templateSig);
      const mergedRender = mergeRenderAddedCtxHeaders(response, ctx, rendered, preRenderHeaders);
      response = mergedRender.response;

      const hasSetCookie =
        hasHeaderValue(response.headers, 'set-cookie') ||
        hasHeaderValue(ctx.responseHeaders, 'set-cookie');
      const hasContentEncoding =
        hasHeaderValue(response.headers, 'content-encoding') ||
        hasHeaderValue(ctx.responseHeaders, 'content-encoding');
      const resCacheControl = readHeaderValue(response.headers, 'cache-control') || '';
      const ctxCacheControl = readHeaderValue(ctx.responseHeaders, 'cache-control') || '';
      const isPrivateOrNoStore =
        /\b(?:no-store|private)\b/i.test(resCacheControl) ||
        /\b(?:no-store|private)\b/i.test(ctxCacheControl);
      const hasVaryStar =
        hasWildcardVary(readHeaderValue(response.headers, 'vary')) ||
        hasWildcardVary(readHeaderValue(ctx.responseHeaders, 'vary'));
      const effectiveContentType = (
        readHeaderValue(ctx.responseHeaders, 'content-type') ||
        readHeaderValue(response.headers, 'content-type') ||
        ''
      ).toLowerCase();
      const isHtmlResponse = effectiveContentType.includes('text/html');

      // Prevent downstream CDNs from caching authenticated or Set-Cookie HTML via default `ssrHeaders: { 'cache-control': 'public, ...' }`
      if ((hasAuthorization || hasSetCookie) && !(rendered instanceof Response)) {
        const renderSetCacheControl =
          mergedRender.renderSetCacheControl ||
          (typeof rendered === 'object' &&
            rendered.headers &&
            Object.keys(rendered.headers).some((k) => k.toLowerCase() === 'cache-control')) ||
          hasHeaderValue(ctx.responseHeaders, 'cache-control');
        if (!renderSetCacheControl && /\bpublic\b/i.test(resCacheControl)) {
          const safeHeaders = new Headers(response.headers);
          safeHeaders.set('cache-control', 'private, no-store');
          response = new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers: safeHeaders,
          });
        }
      }

      if (
        cacheKey &&
        ssrCacheTtlMs > 0 &&
        response.status === 200 &&
        isHtmlResponse &&
        !hasSetCookie &&
        !hasContentEncoding &&
        !isPrivateOrNoStore &&
        !hasVaryStar
      ) {
        const bodyText = ctx.method === 'HEAD' ? null : await response.text();
        if (bodyText !== null) {
          const etag = `W/"${crypto.createHash('sha1').update(bodyText).digest('base64url')}"`;
          const headers = new Headers(response.headers);
          headers.set('etag', etag);
          headers.set('content-length', String(Buffer.byteLength(bodyText, 'utf8')));
          if (!siteUrlInfo.isStatic) {
            appendVaryHeader(headers, 'Host');
            if (trustProxy) {
              appendVaryHeader(headers, 'X-Forwarded-Host');
              appendVaryHeader(headers, 'X-Forwarded-Proto');
            }
          }
          if (ssrCacheVaryCookies.length > 0) {
            appendVaryHeader(headers, 'Cookie');
          }
          for (let i = 0; i < ssrCacheVaryHeaders.length; i++) {
            appendVaryHeader(headers, ssrCacheVaryHeaders[i].canonical);
          }
          const headerPairs = /** @type {Array<[string, string]>} */ ([...headers.entries()]);
          if (ssrResponseCache.size >= ssrCacheMaxEntries) {
            const oldestKey = ssrResponseCache.keys().next().value;
            if (oldestKey !== undefined) ssrResponseCache.delete(oldestKey);
          }
          ssrResponseCache.set(cacheKey, {
            body: bodyText,
            status: 200,
            headers: headerPairs,
            etag,
            expiresAt: Date.now() + ssrCacheTtlMs,
          });
          const inm = ctx.getHeader?.('if-none-match') ?? ctx.request?.headers?.get('if-none-match') ?? null;
          if (matchesIfNoneMatch(inm, etag)) {
            const h304 = new Headers(headers);
            h304.delete('content-type');
            h304.delete('content-length');
            return new Response(null, { status: 304, headers: h304 });
          }
          return new Response(bodyText, { status: 200, headers });
        }
      }

      return applyDynamicSiteUrlVary(response, siteUrlInfo, trustProxy);
    }

    // SPA fallback to `<rootDir>/<indexFile>`
    if (rootDir && indexFile) {
      const fallbackRes = await resolveStaticPathAsync(rootDir, `/${indexFile}`, { alreadyDecoded: true });
      if (fallbackRes.status === 'ok') {
        const fallbackResponse = await serveStaticFile(fallbackRes.realFile, ctx, options, immutableRe, maxAge);
        if (fallbackResponse) {
          if (downstream.body) {
            downstream.body.cancel().catch(() => {});
          }
          return fallbackResponse;
        }
      }
    }

    return downstream;
  };
}

/**
 * Unified single-port frontend hosting module (`WebAppModule`) for `@nulweld/server`.
 * Supports both `mode: 'spa'` (hashed static assets + `index.html` fallback) and
 * `mode: 'ssr'` (hashed static assets + `@nulweld/web` `renderToString()` SSR),
 * with both `forRoot(options)` and DI-enabled `forRootAsync({ imports?, inject?, useFactory })`.
 */
export const WebAppModule = {
  /**
   * @param {Parameters<typeof createWebAppMiddleware>[0]} options
   */
  forRoot(options) {
    const mw = createWebAppMiddleware(options);
    return {
      module: defineModule({
        name: 'WebAppModule',
      }),
      providers: [{ provide: WEB_APP_OPTIONS, useValue: options }],
      exports: [WEB_APP_OPTIONS],
      middleware: [mw],
    };
  },

  /**
   * Register `WebAppModule` asynchronously with DI providers (e.g. `DataSource`, services, `ConfigService`).
   * @param {{
   *   imports?: any[],
   *   inject?: any[],
   *   useFactory: (...deps: any[]) => Parameters<typeof createWebAppMiddleware>[0] | Promise<Parameters<typeof createWebAppMiddleware>[0]>,
   * }} asyncOptions
   */
  forRootAsync(asyncOptions) {
    if (!asyncOptions || typeof asyncOptions.useFactory !== 'function') {
      throw new TypeError('WebAppModule.forRootAsync({ useFactory }) requires a useFactory function.');
    }
    /** @type {{ mw: ((ctx: any, next: () => Promise<any>) => Promise<any>) | null }} */
    const resolvedBox = { mw: null };

    const deferredMiddleware = async function deferredWebAppMiddleware(ctx, next) {
      if (!resolvedBox.mw) return next();
      return resolvedBox.mw(ctx, next);
    };

    return {
      module: defineModule({
        name: 'WebAppModule',
      }),
      imports: Array.isArray(asyncOptions.imports) ? asyncOptions.imports : [],
      providers: [
        {
          provide: WEB_APP_OPTIONS,
          inject: Array.isArray(asyncOptions.inject) ? asyncOptions.inject : [],
          useFactory: async (...deps) => {
            const opts = await asyncOptions.useFactory(...deps);
            resolvedBox.mw = createWebAppMiddleware(opts);
            return opts;
          },
        },
      ],
      exports: [WEB_APP_OPTIONS],
      middleware: [deferredMiddleware],
    };
  },
};
