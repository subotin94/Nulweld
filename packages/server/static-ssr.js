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
    ? (str.replace(/^https?:\/\/[^/?#]+/i, '') || '/')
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
 * Decode and normalize a URL pathname for reliable prefix/exclude matching
 * (returns null if URI decoding fails).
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
  const collapsed = decoded.replace(/\/{2,}/g, '/');
  return normalizePath(collapsed || '/');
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
 * Check RFC 9110 weak ETag match for `If-None-Match` (handles `*`, comma-separated lists,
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
  const parts = trimmed.split(',');
  for (let i = 0; i < parts.length; i++) {
    const candidate = parts[i].trim();
    if (!candidate) continue;
    if (candidate === '*' || stripWeak(candidate) === target) {
      return true;
    }
  }
  return false;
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
      const realRoot = fs.realpathSync(rootResolved);
      let lstat = null;
      try {
        lstat = fs.lstatSync(resolved);
      } catch {
        lstat = null;
      }
      if (lstat) {
        // Resolves both regular entries and symlinks; broken symlinks throw ENOENT and return null safely.
        const realTarget = fs.realpathSync(resolved);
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
          const realAncestor = fs.realpathSync(ancestor);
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
        // Truly missing file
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

    const headers = new Headers(options.headers || {});
    if (!headers.has('content-type')) headers.set('Content-Type', contentType);
    if (!headers.has('etag')) headers.set('ETag', etag);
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

    const ifNoneMatch = ctx.request.headers.get('if-none-match');
    if (matchesIfNoneMatch(ifNoneMatch, etag)) {
      await fh.close().catch(() => {});
      return new Response(null, { status: 304, headers });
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

const SCRIPT_OR_COMMENT_RE = /<!--[\s\S]*?-->|<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const IMPORTMAP_TYPE_RE = /(?:^|\s)type\s*=\s*(?:"\s*importmap\s*"|'\s*importmap\s*'|importmap(?=\s|$|\/))/i;

/**
 * Compute CSP Level 3 `'sha256-...'` hashes for every `<script type="importmap">...</script>`
 * block in an HTML document (ignoring HTML comments and hashing exact script text content).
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
    const content = match[2] ?? '';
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
 * Content-Security-Policy string or directive object under `script-src`.
 * Preserves existing `script-src` sources, inherits `default-src` when `script-src` is absent,
 * strips `'none'` when adding hashes, and deduplicates tokens idempotently.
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
    const baseTokens = existingKey
      ? toTokens(next[existingKey])
      : (defaultKey ? toTokens(next[defaultKey]) : []);
    const filtered = baseTokens.filter((t) => t.toLowerCase() !== "'none'");
    for (const h of cleanHashes) {
      if (!filtered.includes(h)) filtered.push(h);
    }
    next[existingKey || 'script-src'] = filtered;
    return /** @type {T} */ (next);
  }

  const raw = typeof csp === 'string' ? csp.trim() : '';
  const directives = raw
    ? raw.split(';').map((d) => d.trim()).filter(Boolean)
    : [];

  let scriptSrcIdx = -1;
  let defaultSrcTokens = /** @type {string[]} */ ([]);
  for (let i = 0; i < directives.length; i++) {
    const parts = directives[i].split(/\s+/).filter(Boolean);
    if (parts.length === 0) continue;
    const name = parts[0].toLowerCase();
    if (name === 'script-src' && scriptSrcIdx === -1) {
      scriptSrcIdx = i;
    } else if (name === 'default-src' && defaultSrcTokens.length === 0) {
      defaultSrcTokens = parts.slice(1);
    }
  }

  if (scriptSrcIdx !== -1) {
    const parts = directives[scriptSrcIdx].split(/\s+/).filter(Boolean);
    const name = parts[0];
    const tokens = parts.slice(1).filter((t) => t.toLowerCase() !== "'none'");
    for (const h of cleanHashes) {
      if (!tokens.includes(h)) tokens.push(h);
    }
    directives[scriptSrcIdx] = `${name} ${tokens.join(' ')}`;
  } else {
    const tokens = defaultSrcTokens.filter((t) => t.toLowerCase() !== "'none'");
    for (const h of cleanHashes) {
      if (!tokens.includes(h)) tokens.push(h);
    }
    directives.push(`script-src ${tokens.join(' ')}`);
  }

  return /** @type {T} */ (directives.join('; '));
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
 * @param {{ loaded: boolean, value: string | null }} templateCache
 * @returns {Promise<Response>}
 */
async function buildSsrResponse(ctx, rendered, options, templateCache) {
  if (rendered instanceof Response) {
    return rendered;
  }

  const shouldCache = options.cacheTemplate ?? (process.env.NODE_ENV === 'production');
  let tpl = options.template || DEFAULT_SSR_TEMPLATE;
  if (!options.template && options.templatePath) {
    if (shouldCache && templateCache.loaded && templateCache.value !== null) {
      tpl = templateCache.value;
    } else {
      try {
        tpl = await fs.promises.readFile(options.templatePath, 'utf8');
        if (shouldCache) {
          templateCache.loaded = true;
          templateCache.value = tpl;
        }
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
  // - Prevents `$'` / `$&` / `` $` `` replacement-pattern injection in stateScript/htmlBody/headExtra.
  // - Prevents htmlBody from injecting subsequent placeholders (`<!--ssr-state-->`, `</body>`).
  const hasHeadPlaceholder = tpl.includes('<!--ssr-head-->');
  const outletToken = tpl.includes('<!--ssr-outlet-->')
    ? '<!--ssr-outlet-->'
    : tpl.includes('<div id="app"></div>')
      ? '<div id="app"></div>'
      : null;
  const hasStatePlaceholder = tpl.includes('<!--ssr-state-->');
  const closingBodyMatch = !hasStatePlaceholder && stateScript ? /<\/body>/i.exec(tpl) : null;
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

  let doc = tpl;
  let replacedState = false;
  if (tokens.length > 0) {
    const pattern = new RegExp(
      tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
      'g'
    );
    let replacedHead = false;
    let replacedOutlet = false;
    doc = tpl.replace(pattern, (match) => {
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

  return new Response(ctx.method === 'HEAD' ? null : doc, { status, headers });
}

/**
 * Create SSR middleware rendering `@nulweld/web` apps via `renderToString()` into an HTML template.
 * @param {{
 *   render: (ctx: any) => (string | { html: string, head?: string, state?: any, status?: number, headers?: Record<string, string> } | Response | null | undefined | Promise<any>),
 *   template?: string,
 *   templatePath?: string,
 *   cacheTemplate?: boolean,
 *   ssrStateKey?: string,
 *   ssrStateMode?: 'script' | 'json',
 *   afterRoutes?: boolean,
 *   path?: any,
 *   exclude?: any[],
 *   headers?: Record<string, string>,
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
  const templateCache = { loaded: false, value: /** @type {string | null} */ (null) };

  return async function ssrMiddleware(ctx, next) {
    if (ctx.method !== 'GET' && ctx.method !== 'HEAD') {
      return next();
    }
    const checkPath = normalizeDecodedPath(ctx.pathname) ?? ctx.pathname;
    if (options.path && !matchPathPattern(options.path, checkPath)) {
      return next();
    }
    if (excludePatterns.some((pat) => matchPathPattern(pat, checkPath, { exactRoot: true }))) {
      return next();
    }

    if (options.afterRoutes) {
      const downstream = await next();
      if (!(downstream instanceof Response) || downstream.status !== 404) {
        return downstream;
      }
      if (path.extname(checkPath)) {
        return downstream;
      }
      const rendered = await options.render(ctx);
      if (rendered === null || rendered === undefined) {
        return downstream;
      }
      if (downstream.body) {
        downstream.body.cancel().catch(() => {});
      }
      return buildSsrResponse(ctx, rendered, options, templateCache);
    }

    // Default standalone mode: invoke render(ctx); returning null/undefined delegates to next()
    const rendered = await options.render(ctx);
    if (rendered === null || rendered === undefined) {
      return next();
    }
    return buildSsrResponse(ctx, rendered, options, templateCache);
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
 * 3. On downstream `404` for non-excluded extensionless routes:
 *    - `mode: 'spa'` serves `<root>/<index>`
 *    - `mode: 'ssr'` renders `render(ctx)` into `<root>/<index>` (or `template`/`templatePath`)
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
 *   render?: (ctx: any) => (string | { html: string, head?: string, state?: any, status?: number, headers?: Record<string, string> } | Response | null | undefined | Promise<any>),
 *   template?: string,
 *   templatePath?: string,
 *   cacheTemplate?: boolean,
 *   ssrStateKey?: string,
 *   ssrStateMode?: 'script' | 'json',
 *   ssrHeaders?: Record<string, string>,
 * }} options
 */
export function createWebAppMiddleware(options) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('WebAppModule.forRoot(options) requires an options object.');
  }

  const effectiveMode =
    options.mode === 'ssr' || (options.mode !== 'spa' && typeof options.render === 'function')
      ? 'ssr'
      : 'spa';

  if (effectiveMode === 'ssr' && typeof options.render !== 'function') {
    throw new TypeError('WebAppModule in "ssr" mode requires a render(ctx) function.');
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
  const templateCache = { loaded: false, value: /** @type {string | null} */ (null) };

  const ssrRenderOptions = {
    template: options.template,
    templatePath: options.templatePath ?? (rootDir ? path.join(rootDir, indexFile) : undefined),
    cacheTemplate: options.cacheTemplate,
    ssrStateKey: options.ssrStateKey,
    ssrStateMode: options.ssrStateMode,
    headers: options.ssrHeaders,
  };

  /** @type {{ realPath: string | null }} */
  const rootIndexCache = { realPath: null };
  async function getRootIndexRealPath() {
    if (!rootDir || !indexFile) return null;
    if (rootIndexCache.realPath !== null) return rootIndexCache.realPath;
    try {
      const resolved = await fs.promises.realpath(path.join(rootDir, indexFile));
      rootIndexCache.realPath = resolved;
      return resolved;
    } catch {
      return null;
    }
  }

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
          // In SSR mode, never serve root index.html statically (regardless of case/encoding/slashes)
          let isRootIndex = false;
          if (effectiveMode === 'ssr') {
            const rootIdxReal = await getRootIndexRealPath();
            if (rootIdxReal) {
              isRootIndex = sameRealPath(resolved.realFile, rootIdxReal);
            } else {
              const normSub = subPath.toLowerCase();
              isRootIndex = normSub === `/${indexFile.toLowerCase()}` || normSub === '/';
            }
          }
          if (!isRootIndex) {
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

    // 3. Do not fallback for excluded backend prefixes or explicit file extensions
    if (excludePatterns.some((pat) => matchPathPattern(pat, decodedPath, { exactRoot: true }))) {
      return downstream;
    }
    if (path.extname(subPath)) {
      return downstream;
    }

    if (effectiveMode === 'ssr') {
      const rendered = await /** @type {Function} */ (options.render)(ctx);
      if (rendered === null || rendered === undefined) {
        return downstream;
      }
      if (downstream.body) {
        downstream.body.cancel().catch(() => {});
      }
      return buildSsrResponse(ctx, rendered, ssrRenderOptions, templateCache);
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
