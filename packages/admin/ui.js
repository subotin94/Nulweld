// @ts-check
/**
 * Server-side HTML shell & allowlisted static asset server for the `@nulweld/admin` Fluent SPA.
 * - Loads Fluent Light/Dark design tokens from `@nulweld/styles` (`../styles/tokens.css`, `base.css`)
 * - Zero external CDNs, zero inline event handlers, strict CSP (`script-src 'self'`), XSS-escaped title/config
 * - Strict asset allowlist + path-traversal rejection
 * Zero external dependencies.
 */

import fs from 'node:fs';
import { ForbiddenException, NotFoundException, hasUnsafePath, normalizePath } from '../server/index.js';
import { extractRawPathname, hasUnsafeApiPath } from './security.js';

const FALLBACK_TOKENS_CSS = `
:root, .nc-theme-default {
  color-scheme: light;
  --color-primary-default: #0078d4;
  --color-primary-hover: #106ebe;
  --color-primary-active: #005a9e;
  --color-primary-transparent-default: rgba(0, 120, 212, 0.08);
  --color-success-default: #107c10;
  --color-success-100: #dff6dd;
  --color-success-700: #094509;
  --alert-success-subtle-background: #dff6dd;
  --alert-success-subtle-color: #094509;
  --color-warning-default: #ffb900;
  --color-warning-100: #fff8e1;
  --color-warning-800: #997000;
  --color-danger-default: #d13438;
  --color-danger-hover: #bc2f32;
  --color-danger-100: #fde7e9;
  --color-danger-700: #a4262c;
  --alert-danger-subtle-background: #fde7e9;
  --alert-danger-subtle-color: #a4262c;
  --dialog-overlay-backdrop-color: rgba(0, 0, 0, 0.48);
  --sidenav-backdrop-color: rgba(0, 0, 0, 0.38);
  --input-focus-shadow: 0 0 0 3px rgba(0, 120, 212, 0.14);
  --color-info-default: #00b7c3;
  --color-control: #ffffff;
  --background-basic-color-1: #ffffff;
  --background-basic-color-2: #faf9f8;
  --background-basic-color-3: #f3f2f1;
  --background-basic-color-4: #edebe9;
  --text-basic-color: #201f1e;
  --text-hint-color: #605e5c;
  --text-disabled-color: #a19f9d;
  --border-basic-color: #edebe9;
  --border-basic-color-2: #d2d0ce;
  --font-family-primary: 'Segoe UI', -apple-system, BlinkMacSystemFont, 'Roboto', sans-serif;
  --font-family-mono: 'Cascadia Code', 'Fira Code', 'Consolas', monospace;
  --border-radius: 4px;
  --radius-lg: 8px;
  --radius-xl: 12px;
  --radius-full: 9999px;
  --shadow: 0 1.6px 3.6px rgba(0, 0, 0, 0.132), 0 0.3px 0.9px rgba(0, 0, 0, 0.108);
  --shadow-lg: 0 6.4px 14.4px rgba(0, 0, 0, 0.132), 0 1.2px 3.6px rgba(0, 0, 0, 0.108);
}
.nc-theme-dark {
  color-scheme: dark;
  --color-primary-default: #5ba3e6;
  --color-primary-hover: #b4d6fa;
  --color-primary-active: #deecf9;
  --color-primary-transparent-default: rgba(91, 163, 230, 0.12);
  --color-success-default: #54b054;
  --alert-success-subtle-background: rgba(16, 124, 16, 0.14);
  --alert-success-subtle-color: #92d492;
  --color-warning-default: #ffd54f;
  --color-danger-default: #e74856;
  --color-danger-hover: #f3a3a6;
  --alert-danger-subtle-background: rgba(209, 52, 56, 0.14);
  --alert-danger-subtle-color: #f3a3a6;
  --color-info-default: #26c6da;
  --background-basic-color-1: #201f1e;
  --background-basic-color-2: #323130;
  --background-basic-color-3: #3b3a39;
  --background-basic-color-4: #605e5c;
  --text-basic-color: #faf9f8;
  --text-hint-color: #d2d0ce;
  --text-disabled-color: #605e5c;
  --border-basic-color: #3b3a39;
  --border-basic-color-2: #605e5c;
  --shadow: 0 1.6px 3.6px rgba(0, 0, 0, 0.38), 0 0.3px 0.9px rgba(0, 0, 0, 0.3);
  --shadow-lg: 0 6.4px 14.4px rgba(0, 0, 0, 0.38), 0 1.2px 3.6px rgba(0, 0, 0, 0.3);
}
`.trim();

/**
 * Escape HTML special characters to prevent XSS in server-rendered HTML templates.
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Safely serialize JSON for embedding inside `<script type="application/json">`.
 * Escapes `<`, `>`, `&`, `\u2028`, `\u2029` so `</script>` breakout is impossible.
 * @param {any} data
 * @returns {string}
 */
export function safeInlineJson(data) {
  return (JSON.stringify(data) ?? 'null')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Safely read a UTF-8 file relative to `import.meta.url`, optionally falling back to
 * `import.meta.resolve(pkgSpecifier)` for standalone installs, then `fallback` if unavailable.
 * @param {string} relUrl
 * @param {string} fallback
 * @param {string | null} [pkgSpecifier=null]
 * @returns {string}
 */
function readPackageFileSafe(relUrl, fallback, pkgSpecifier = null) {
  try {
    return fs.readFileSync(new URL(relUrl, import.meta.url), 'utf8');
  } catch {
    if (pkgSpecifier) {
      try {
        const resolvedUrl = import.meta.resolve(pkgSpecifier);
        if (resolvedUrl && resolvedUrl.startsWith('file:')) {
          return fs.readFileSync(new URL(resolvedUrl), 'utf8');
        }
      } catch {
        // fall through to embedded fallback
      }
    }
    return fallback;
  }
}

/** @type {Map<string, { contentType: string, body: string }> | null} */
let assetCache = null;

/**
 * Load & cache the strictly allowlisted `@nulweld/admin` static assets.
 * @returns {Map<string, { contentType: string, body: string }>}
 */
function getAssetRegistry() {
  if (assetCache) return assetCache;

  const tokensCss = readPackageFileSafe('../styles/tokens.css', FALLBACK_TOKENS_CSS, '@nulweld/styles/tokens.css');
  const baseCss = readPackageFileSafe('../styles/base.css', '', '@nulweld/styles/base.css');
  const adminCss = readPackageFileSafe('./client/admin.css', '');
  const adminAppJs = readPackageFileSafe('./client/admin-app.js', '');

  assetCache = new Map([
    ['tokens.css', { contentType: 'text/css; charset=utf-8', body: `${tokensCss}\n${baseCss}` }],
    ['admin.css', { contentType: 'text/css; charset=utf-8', body: adminCss }],
    ['admin-app.js', { contentType: 'text/javascript; charset=utf-8', body: adminAppJs }],
  ]);

  return assetCache;
}

/**
 * Render the Nulweld UI Fluent Admin SPA HTML shell (`GET <path>`).
 * Embeds ONLY non-sensitive UI bootstrap config (`{ title, basePath }`);
 * all entity metadata and records are fetched exclusively from `authGuard`-protected `<path>/api/**`.
 *
 * @param {{ title?: string, basePath?: string }} [options]
 * @returns {string}
 */
export function renderAdminHtml(options = {}) {
  const title = String(options.title || 'Nulweld Admin');
  const normalizedBase = normalizePath(options.basePath || '/admin');
  const assetPrefix = normalizedBase === '/' ? '/assets' : `${normalizedBase}/assets`;

  const configJson = safeInlineJson({
    title,
    basePath: normalizedBase === '/' ? '' : normalizedBase,
  });

  return `<!doctype html>
<html lang="en" class="nc-theme-default">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${escapeHtml(title)}</title>
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 512 512'%3E%3Crect width='512' height='512' rx='96' fill='%235BA3E6'/%3E%3Cg transform='translate(96 96) scale(7.2727)'%3E%3Cpath d='M2 8.8L12.2 24V43H2V8.8Z' fill='%23ffffff'/%3E%3Cpath d='M2 1H13.8L42 43H30.2L2 1Z' fill='%23ffffff'/%3E%3Cpath d='M31.8 1H42V35.2L31.8 20V1Z' fill='%23ffffff'/%3E%3C/g%3E%3C/svg%3E" />
  <link rel="stylesheet" href="${escapeHtml(assetPrefix)}/tokens.css" />
  <link rel="stylesheet" href="${escapeHtml(assetPrefix)}/admin.css" />
</head>
<body>
  <div id="nulweld-admin-root" class="ra-boot">
    <div class="ra-boot-spinner" role="status" aria-live="polite">Loading ${escapeHtml(title)}…</div>
  </div>
  <script id="nulweld-admin-config" type="application/json">${configJson}</script>
  <script type="module" src="${escapeHtml(assetPrefix)}/admin-app.js"></script>
</body>
</html>
`;
}

/**
 * Build an HTTP `Response` for the Admin SPA HTML shell with strict security headers.
 * @param {{ title?: string, basePath?: string }} options
 * @returns {Response}
 */
export function createAdminHtmlResponse(options) {
  const html = renderAdminHtml(options);
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; form-action 'self'; object-src 'none'; base-uri 'self'",
    },
  });
}

/**
 * Serve one of the strictly allowlisted Admin client assets (`tokens.css`, `admin.css`, `admin-app.js`).
 * Rejects any path traversal or dotfile attempt with `403 Forbidden`, and unknown assets with `404 Not Found`.
 *
 * @param {string} rawAssetPath
 * @param {any} ctx
 * @returns {Response}
 */
export function createAdminAssetResponse(rawAssetPath, ctx) {
  const rawUrl = String(ctx?.rawUrl || ctx?.url?.pathname || '');
  const rawPathname = extractRawPathname(rawUrl);
  const assetStr = String(rawAssetPath || '');
  let decodedAsset = assetStr;
  try {
    decodedAsset = decodeURIComponent(assetStr);
  } catch {
    throw new ForbiddenException('Forbidden asset path');
  }

  if (
    hasUnsafePath(rawPathname) ||
    hasUnsafeApiPath(rawPathname) ||
    hasUnsafePath(assetStr) ||
    hasUnsafeApiPath(assetStr) ||
    hasUnsafePath(decodedAsset) ||
    assetStr.includes('/') ||
    assetStr.includes('\\') ||
    decodedAsset.includes('/') ||
    decodedAsset.includes('\\') ||
    assetStr.startsWith('.') ||
    decodedAsset.startsWith('.') ||
    assetStr.includes('\0') ||
    decodedAsset.includes('\0')
  ) {
    throw new ForbiddenException('Forbidden asset path');
  }

  const registry = getAssetRegistry();
  const asset = registry.get(assetStr);
  if (!asset) {
    throw new NotFoundException(`Admin asset "${assetStr}" not found.`);
  }

  return new Response(asset.body, {
    status: 200,
    headers: {
      'Content-Type': asset.contentType,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
