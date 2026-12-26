// @ts-check
/**
 * `StaticAssetsModule` & `SsrModule` — Serve hashed `@nulweld/web` `dist/` assets
 * with strict path-traversal / symlink-escape rejection and `Cache-Control: immutable`,
 * plus optional `@nulweld/web` `renderToString()` SSR on a single production port.
 * Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { defineModule } from './module.js';
import { matchPathPattern, normalizePath } from './router.js';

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
 * Inspect raw URL path for traversal, null bytes, backslashes, or encoded `..`.
 * @param {string} rawUrlPath
 * @returns {boolean}
 */
export function hasUnsafePath(rawUrlPath) {
  if (typeof rawUrlPath !== 'string') return true;
  const raw = rawUrlPath.split(/[?#]/, 1)[0];
  if (raw.includes('\0') || /%00/i.test(raw)) return true;
  if (raw.includes('\\') || /%5c/i.test(raw) || /%2f/i.test(raw)) return true;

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
  if (decoded.includes('\0') || decoded.includes('\\')) return true;
  for (const seg of decoded.split('/')) {
    if (seg === '..') return true;
  }
  return false;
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
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  if (!options.allowDotfiles && hasDotSegment(rel)) return null;

  if (fs.existsSync(rootResolved)) {
    try {
      const realRoot = fs.realpathSync(rootResolved);
      if (fs.existsSync(resolved)) {
        const realTarget = fs.realpathSync(resolved);
        const realRel = path.relative(realRoot, realTarget);
        if (realRel.startsWith('..') || path.isAbsolute(realRel)) return null;
        if (!options.allowDotfiles && hasDotSegment(realRel)) return null;
        return realTarget;
      }
      // Verify nearest existing ancestor cannot escape root via directory symlink
      let ancestor = path.dirname(resolved);
      while (ancestor && ancestor !== path.dirname(ancestor) && !fs.existsSync(ancestor)) {
        ancestor = path.dirname(ancestor);
      }
      if (fs.existsSync(ancestor)) {
        const realAncestor = fs.realpathSync(ancestor);
        const ancRel = path.relative(realRoot, realAncestor);
        if (ancRel.startsWith('..') || path.isAbsolute(ancRel)) return null;
        if (!options.allowDotfiles && hasDotSegment(ancRel)) return null;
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
 * @returns {Promise<{ status: 'ok', realFile: string } | { status: 'dotfile' | 'forbidden' | 'missing' }>}
 */
async function resolveStaticPathAsync(rootDir, subPath) {
  if (hasUnsafePath(subPath)) return { status: 'forbidden' };
  const raw = subPath.split(/[?#]/, 1)[0];
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return { status: 'forbidden' };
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
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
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
      return { status: 'missing' };
    }
    return { status: 'forbidden' };
  }

  const realRel = path.relative(realRoot, realTarget);
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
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

    const rawPathOnly = String(ctx.rawUrl || ctx.url.pathname).split(/[?#]/, 1)[0];
    const reqPath = rawPathOnly.startsWith('/') ? rawPathOnly : ctx.url.pathname;
    if (prefix !== '/' && reqPath !== prefix && !reqPath.startsWith(prefix + '/')) {
      return next();
    }

    const subPath = prefix === '/' ? reqPath : (reqPath.slice(prefix.length) || '/');
    if (hasUnsafePath(rawPathOnly) || hasUnsafePath(subPath)) {
      return forbiddenResponse();
    }

    const resolved = await resolveStaticPathAsync(rootDir, subPath);
    if (resolved.status === 'forbidden') {
      return forbiddenResponse();
    }
    if (resolved.status === 'dotfile') {
      return options.dotfiles === 'ignore' ? next() : forbiddenResponse();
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
        const idxRes = await resolveStaticPathAsync(rootDir, path.posix.join(subPath, indexFile));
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
      const fallbackRes = await resolveStaticPathAsync(rootDir, `/${indexFile}`);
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

/**
 * Safely serialize initial SSR hydration state for inline `<script>` embedding.
 * Escapes `<`, `>`, `&`, `\u2028`, `\u2029` to prevent `</script>` injection.
 * Handles non-JSON-serializable values (`JSON.stringify(state) === undefined`) safely.
 * @param {any} state
 * @returns {string}
 */
function safeSerializeSsrState(state) {
  const json = JSON.stringify(state);
  if (json === undefined) {
    return 'undefined';
  }
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Create SSR middleware rendering `@nulweld/web` apps via `renderToString()` into an HTML template.
 * @param {{
 *   render: (ctx: any) => (string | { html: string, head?: string, state?: any, status?: number, headers?: Record<string, string> } | Promise<any>),
 *   template?: string,
 *   templatePath?: string,
 *   path?: any,
 *   exclude?: any[],
 *   headers?: Record<string, string>,
 * }} options
 */
export function createSsrMiddleware(options) {
  if (!options || typeof options.render !== 'function') {
    throw new TypeError('SsrModule.forRoot({ render }) requires a render(ctx) function.');
  }

  const defaultTemplate =
    '<!doctype html><html><head><meta charset="utf-8"><!--ssr-head--></head><body><div id="app"><!--ssr-outlet--></div><!--ssr-state--></body></html>';
  const excludePatterns = Array.isArray(options.exclude)
    ? options.exclude
    : ['/api/*', '/health/*', '/__devtools/*', '/admin/*'];

  return async function ssrMiddleware(ctx, next) {
    if (ctx.method !== 'GET' && ctx.method !== 'HEAD') {
      return next();
    }
    if (options.path && !matchPathPattern(options.path, ctx.pathname)) {
      return next();
    }
    if (excludePatterns.some((pat) => matchPathPattern(pat, ctx.pathname))) {
      return next();
    }

    // Allow explicit API/controller routes to take precedence if they exist; SSR handles non-API views
    const rendered = await options.render(ctx);
    if (rendered === null || rendered === undefined) {
      return next();
    }
    if (rendered instanceof Response) {
      return rendered;
    }

    let tpl = options.template || defaultTemplate;
    if (!options.template && options.templatePath) {
      try {
        tpl = await fs.promises.readFile(options.templatePath, 'utf8');
      } catch {
        tpl = defaultTemplate;
      }
    }

    const htmlBody = typeof rendered === 'string' ? rendered : String(rendered.html || '');
    const headExtra = typeof rendered === 'object' && rendered.head ? String(rendered.head) : '';
    const stateScript = typeof rendered === 'object' && rendered.state !== undefined
      ? `<script>window.__NULWELD_SSR_STATE__=${safeSerializeSsrState(rendered.state)};</script>`
      : '';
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
    const stateToken = tpl.includes('<!--ssr-state-->')
      ? '<!--ssr-state-->'
      : (stateScript && tpl.includes('</body>') ? '</body>' : null);

    /** @type {string[]} */
    const tokens = [];
    if (hasHeadPlaceholder) tokens.push('<!--ssr-head-->');
    if (outletToken) tokens.push(outletToken);
    if (stateToken) tokens.push(stateToken);

    let doc = tpl;
    if (tokens.length > 0) {
      const pattern = new RegExp(
        tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
        'g'
      );
      let replacedHead = false;
      let replacedOutlet = false;
      let replacedState = false;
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
          return stateToken === '</body>'
            ? `${stateScript}</body>`
            : stateScript;
        }
        return match;
      });
    }
    if (!outletToken) {
      doc += htmlBody;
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

    return new Response(ctx.method === 'HEAD' ? null : doc, { status, headers });
  };
}

/**
 * Dynamic `SsrModule` serving server-rendered `@nulweld/web` HTML pages on the same port.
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
      middleware: [mw],
    };
  },
};
