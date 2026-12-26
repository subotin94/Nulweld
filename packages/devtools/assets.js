// @ts-check
/**
 * Hardened static asset server and XSS-safe HTML shell renderer for `@nulweld/devtools`.
 *
 * Security invariants:
 * - Strict path-traversal, encoded-traversal (`%2e%2e`, `%252e`), backslash, null-byte,
 *   dotfile, and symlink-escape rejection (`403 Forbidden`).
 * - Explicit scope allowlist (`devtools/client`, `client`, `core`, `ui`, `styles`)
 *   and explicit web-asset extension allowlist (blocks server code, `package.json`, `.d.ts`, `.md`).
 * - Zero external CDN URLs, zero inline `<script>` tags, strict HTML escaping on all
 *   dynamic configuration/title strings.
 * Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  hasUnsafePath,
  normalizePath,
  resolveStaticSafePath,
} from '../server/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PACKAGES_DIR = path.resolve(__dirname, '..');

const ASSET_SCOPES = Object.freeze({
  'devtools/client': path.resolve(__dirname, 'client'),
  client: path.resolve(__dirname, 'client'),
  core: path.resolve(PACKAGES_DIR, 'core'),
  'ui': path.resolve(PACKAGES_DIR, 'ui'),
  'styles': path.resolve(PACKAGES_DIR, 'styles'),
});

const ALLOWED_EXTENSIONS = Object.freeze(
  new Set(['.js', '.mjs', '.css', '.svg', '.png', '.ico', '.woff2'])
);

const DENIED_FILENAMES = Object.freeze(
  new Set(['package.json', 'sync-styles.mjs', 'sync-manifest.json'])
);

/** @type {Record<string, string>} */
const MIME_TYPES = Object.freeze({
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
});

/**
 * HTML-escape a string for safe inclusion in HTML text content or quoted attributes.
 * @param {unknown} input
 * @returns {string}
 */
export function escapeHtml(input) {
  const str = String(input ?? '');
  let out = '';
  let last = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    let rep = '';
    if (ch === 38) rep = '&amp;';       // &
    else if (ch === 60) rep = '&lt;';   // <
    else if (ch === 62) rep = '&gt;';   // >
    else if (ch === 34) rep = '&quot;'; // "
    else if (ch === 39) rep = '&#39;';  // '
    if (rep) {
      if (i > last) out += str.slice(last, i);
      out += rep;
      last = i + 1;
    }
  }
  return last === 0 ? str : out + str.slice(last);
}

/**
 * Safely serialize JSON for embedding in HTML / script contexts.
 * Escapes `<`, `>`, `&`, `\u2028`, `\u2029` to prevent `</script>` breakouts.
 * @param {unknown} value
 * @returns {string}
 */
export function safeSerializeJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Normalize a raw request URL or pathname into its path-only component (preserving raw `..` / `%2e`).
 * @param {string} rawUrl
 * @returns {string}
 */
function extractRawPathOnly(rawUrl) {
  const s = String(rawUrl || '').split(/[?#]/, 1)[0];
  if (s.startsWith('http://') || s.startsWith('https://')) {
    return s.replace(/^https?:\/\/[^/?#]+/, '') || '/';
  }
  return s;
}

/**
 * Extended unsafe-path detector covering raw and arbitrarily multi-encoded traversal
 * (`..`, `%2e%2e`, `%252e`, `%25252e`, etc.), encoded path separators (`%2f`, `%5c`),
 * null bytes, control characters, and backslashes via iterative decoding.
 * @param {string} rawInput
 * @returns {boolean}
 */
export function isUnsafeAssetPath(rawInput) {
  if (typeof rawInput !== 'string') return true;
  const raw = extractRawPathOnly(rawInput);

  let cur = raw;
  for (let pass = 0; pass < 5; pass++) {
    if (hasUnsafePath(cur)) return true;
    if (/[\u0000-\u001f\u007f]/.test(cur)) return true;
    if (cur.includes('\\')) return true;
    if (/%2f|%5c|%00/i.test(cur)) return true;
    if (cur.split('/').some((seg) => seg === '..')) return true;

    let next;
    try {
      next = decodeURIComponent(cur);
    } catch {
      return true;
    }
    if (next === cur) {
      return false;
    }
    cur = next;
  }

  // Still changing after max decode passes or unsafe after final decode
  if (hasUnsafePath(cur) || /[\u0000-\u001f\u007f]/.test(cur) || cur.includes('\\') || cur.split('/').some((seg) => seg === '..')) {
    return true;
  }
  try {
    if (decodeURIComponent(cur) !== cur) return true;
  } catch {
    return true;
  }
  return false;
}

/**
 * Render the XSS-safe HTML5 shell for the Nulweld UI Fluent Developer Portal.
 * Passes configuration via an escaped `<meta>` tag so zero inline `<script>` tags are required.
 *
 * @param {{
 *   title?: string,
 *   basePath?: string,
 *   manifestPath?: string,
 *   defaultTheme?: 'default' | 'dark',
 * }} [options]
 * @returns {string}
 */
export function renderDevToolsHtml(options = {}) {
  const title = String(options.title || 'Nulweld API Explorer');
  const basePath = normalizePath(options.basePath || '/__devtools');
  const assetPrefix = basePath === '/' ? '/assets' : `${basePath}/assets`;
  const manifestPath = options.manifestPath || (basePath === '/' ? '/api/manifest.json' : `${basePath}/api/manifest.json`);
  const defaultTheme = options.defaultTheme === 'dark' ? 'dark' : 'default';
  const themeClass = defaultTheme === 'dark' ? 'rc-theme-dark' : 'rc-theme-default';

  const configPayload = JSON.stringify({
    title,
    basePath,
    assetPrefix,
    manifestPath,
    defaultTheme,
  });

  return `<!doctype html>
<html lang="en" class="${escapeHtml(themeClass)}" data-rc-theme="${escapeHtml(defaultTheme)}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="nulweld-devtools-config" content="${escapeHtml(configPayload)}">
  <title>${escapeHtml(title)}</title>
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 512 512'%3E%3Crect width='512' height='512' rx='96' fill='%235BA3E6'/%3E%3Cg transform='translate(96 96) scale(7.2727)'%3E%3Cpath d='M2 8.8L12.2 24V43H2V8.8Z' fill='%23ffffff'/%3E%3Cpath d='M2 1H13.8L42 43H30.2L2 1Z' fill='%23ffffff'/%3E%3Cpath d='M31.8 1H42V35.2L31.8 20V1Z' fill='%23ffffff'/%3E%3C/g%3E%3C/svg%3E">
  <link rel="stylesheet" href="${escapeHtml(assetPrefix)}/styles/nulweld-styles.css">
  <link rel="stylesheet" href="${escapeHtml(assetPrefix)}/devtools/client/devtools.css">
</head>
<body class="dt-body">
  <div id="devtools-root" class="dt-boot-shell" role="application" aria-label="${escapeHtml(title)}">
    <div class="dt-boot-loading">
      <div class="dt-boot-title">${escapeHtml(title)}</div>
      <div class="dt-boot-sub">Loading Nulweld Developer Portal&#8230;</div>
    </div>
  </div>
  <script type="module" src="${escapeHtml(assetPrefix)}/devtools/client/app.js"></script>
</body>
</html>
`;
}

/**
 * Resolve an asset subpath (e.g. `devtools/client/app.js`, `core/index.js`, `resolve-styles/tokens.css`,
 * or `client/app.js`) to an absolute file path strictly inside the allowed package directory.
 *
 * Returns:
 * - `{ ok: true, filePath: string, ext: string }`
 * - `{ ok: false, status: 403 | 404, reason: string }`
 *
 * @param {string} rawAssetSubpath
 * @param {Record<string, string>} [scopeMap]
 */
export function resolveDevToolsAsset(rawAssetSubpath, scopeMap = ASSET_SCOPES) {
  if (typeof rawAssetSubpath !== 'string' || rawAssetSubpath.length === 0) {
    return { ok: false, status: 404, reason: 'Empty asset path' };
  }
  if (isUnsafeAssetPath(rawAssetSubpath)) {
    return { ok: false, status: 403, reason: 'Path traversal or unsafe path rejected' };
  }

  let decoded;
  try {
    decoded = decodeURIComponent(rawAssetSubpath.split(/[?#]/, 1)[0]);
  } catch {
    return { ok: false, status: 403, reason: 'Malformed URI encoding' };
  }

  const trimmed = decoded.replace(/^\/+/, '');
  if (!trimmed) {
    return { ok: false, status: 404, reason: 'Empty asset path' };
  }

  // Match longest scope prefix first (`devtools/client` before `client`)
  const scopeKeys = Object.keys(scopeMap).sort((a, b) => b.length - a.length);
  let matchedRoot = null;
  let relWithinScope = null;

  for (const key of scopeKeys) {
    if (trimmed === key) {
      return { ok: false, status: 403, reason: 'Directory access denied' };
    }
    if (trimmed.startsWith(`${key}/`)) {
      matchedRoot = scopeMap[key];
      relWithinScope = trimmed.slice(key.length + 1);
      break;
    }
  }

  if (!matchedRoot || !relWithinScope) {
    return { ok: false, status: 403, reason: 'Unknown or disallowed asset scope' };
  }

  // Reject dotfiles & denied filenames anywhere in the relative path
  const segments = relWithinScope.split('/').filter(Boolean);
  if (segments.length === 0) {
    return { ok: false, status: 404, reason: 'Missing file segment' };
  }
  for (const seg of segments) {
    if (seg.startsWith('.') || seg === '..') {
      return { ok: false, status: 403, reason: 'Dotfile or traversal segment rejected' };
    }
  }

  const fileName = segments[segments.length - 1].toLowerCase();
  if (DENIED_FILENAMES.has(fileName) || fileName.endsWith('.d.ts')) {
    return { ok: false, status: 403, reason: 'Disallowed file type' };
  }

  const ext = path.extname(fileName);
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return { ok: false, status: 403, reason: `Disallowed asset extension "${ext || '(none)'}"` };
  }

  const safePath = resolveStaticSafePath(matchedRoot, `/${relWithinScope}`);
  if (!safePath) {
    return { ok: false, status: 403, reason: 'Resolved path escaped allowed root' };
  }

  // Re-verify resolved relative segments have no dotfile/traversal segments
  const resolvedRel = path.relative(path.resolve(matchedRoot), safePath);
  const resolvedParts = resolvedRel.split(/[\\/]+/).filter(Boolean);
  if (resolvedParts.some((seg) => seg.startsWith('.') || seg === '..')) {
    return { ok: false, status: 403, reason: 'Resolved dotfile segment rejected' };
  }

  return { ok: true, filePath: safePath, ext };
}

/**
 * Serve a validated asset path as a Web `Response` with ETag, `nosniff`, and `HEAD`/`304` support.
 * @param {any} ctx
 * @param {string} rawSubPath
 * @param {Record<string, string>} [scopeMap]
 * @returns {Promise<Response>}
 */
export async function serveDevToolsAssetResponse(ctx, rawSubPath, scopeMap = ASSET_SCOPES) {
  const rawUrl = String(ctx?.rawUrl || ctx?.url?.pathname || '');
  if (rawUrl && isUnsafeAssetPath(rawUrl)) {
    return new Response('Forbidden', {
      status: 403,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  const resolved = resolveDevToolsAsset(rawSubPath, scopeMap);
  if (!resolved.ok) {
    return new Response(resolved.status === 403 ? 'Forbidden' : 'Not Found', {
      status: resolved.status,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  let stat;
  try {
    stat = await fs.promises.stat(resolved.filePath);
  } catch {
    return new Response('Not Found', {
      status: 404,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  if (!stat.isFile()) {
    return new Response('Not Found', {
      status: 404,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  const contentType = MIME_TYPES[resolved.ext] || 'application/octet-stream';
  const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;

  const headers = new Headers();
  headers.set('content-type', contentType);
  headers.set('etag', etag);
  headers.set('cache-control', 'no-cache');
  headers.set('x-content-type-options', 'nosniff');

  const ifNoneMatch = ctx?.request?.headers?.get?.('if-none-match');
  if (ifNoneMatch && ifNoneMatch === etag) {
    return new Response(null, { status: 304, headers });
  }

  if (ctx?.method === 'HEAD') {
    headers.set('content-length', String(stat.size));
    return new Response(null, { status: 200, headers });
  }

  const buf = await fs.promises.readFile(resolved.filePath);
  headers.set('content-length', String(buf.byteLength));
  return new Response(/** @type {any} */ (buf), { status: 200, headers });
}

/**
 * Create middleware inspecting raw unnormalized request URLs under `<basePath>/assets/*`
 * and `<basePath>/client/*` BEFORE URL normalization collapses `..` segments.
 *
 * @param {{
 *   basePath?: string,
 *   rejectTraversalOnly?: boolean,
 * }} [options]
 */
export function createDevToolsAssetMiddleware(options = {}) {
  const basePath = normalizePath(options.basePath || '/__devtools');
  const assetsPrefix = basePath === '/' ? '/assets/' : `${basePath}/assets/`;
  const clientPrefix = basePath === '/' ? '/client/' : `${basePath}/client/`;
  const rejectTraversalOnly = Boolean(options.rejectTraversalOnly);

  return async function devToolsAssetMiddleware(ctx, next) {
    if (ctx.method !== 'GET' && ctx.method !== 'HEAD') {
      return next();
    }

    const rawPathOnly = extractRawPathOnly(ctx.rawUrl || ctx.url?.pathname || '');
    const pathnameOnly = String(ctx.url?.pathname || '');

    const matchesAssetsRaw = rawPathOnly.startsWith(assetsPrefix);
    const matchesClientRaw = rawPathOnly.startsWith(clientPrefix);
    const matchesAssetsNorm = pathnameOnly.startsWith(assetsPrefix);
    const matchesClientNorm = pathnameOnly.startsWith(clientPrefix);
    const matchesPrefixedRaw =
      !matchesAssetsRaw &&
      !matchesClientRaw &&
      (rawPathOnly.includes(assetsPrefix) || rawPathOnly.includes(clientPrefix));

    if (!matchesAssetsRaw && !matchesClientRaw && !matchesAssetsNorm && !matchesClientNorm && !matchesPrefixedRaw) {
      return next();
    }

    if (isUnsafeAssetPath(rawPathOnly)) {
      return new Response('Forbidden', {
        status: 403,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'x-content-type-options': 'nosniff',
        },
      });
    }

    if (rejectTraversalOnly || matchesPrefixedRaw) {
      return next();
    }

    const subPath = matchesAssetsRaw
      ? rawPathOnly.slice(assetsPrefix.length)
      : matchesClientRaw
        ? `client/${rawPathOnly.slice(clientPrefix.length)}`
        : matchesAssetsNorm
          ? pathnameOnly.slice(assetsPrefix.length)
          : `client/${pathnameOnly.slice(clientPrefix.length)}`;

    return serveDevToolsAssetResponse(ctx, subPath);
  };
}
