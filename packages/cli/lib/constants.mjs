/**
 * Shared constants, MIME tables, security headers, audit boundaries,
 * and path anchors for `@nulweld/cli`. Zero external dependencies.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** `packages/cli` directory */
export const CLI_PACKAGE_DIR = path.resolve(__dirname, '..');
/** `packages` directory containing sibling `@nulweld/*` packages */
export const CLI_PACKAGES_DIR = path.resolve(__dirname, '../..');
/** Monorepo root directory (ancestor containing root `nulweld.json`) */
export const CLI_REPO_ROOT = path.resolve(__dirname, '../../..');

export const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.jsx': 'text/javascript; charset=utf-8',
  '.ts': 'text/javascript; charset=utf-8',
  '.mts': 'text/javascript; charset=utf-8',
  '.tsx': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.scss': 'text/css; charset=utf-8',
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
  '.md': 'text/markdown; charset=utf-8',
  '.wasm': 'application/wasm',
};

export const WATCHED_EXTENSIONS = new Set([
  '.tsx',
  '.ts',
  '.mts',
  '.jsx',
  '.js',
  '.mjs',
  '.scss',
  '.css',
  '.html',
  '.htm',
  '.json',
  '.svg',
]);

export const KNOWN_FILE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.json',
  '.css',
  '.scss',
  '.sass',
  '.html',
  '.htm',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.map',
  '.txt',
  '.xml',
  '.wasm',
  '.pdf',
  '.mp4',
  '.webm',
  '.mp3',
  '.wav',
]);

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
};

export const FORBIDDEN_LOCKFILES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'npm-shrinkwrap.json',
  '.pnp.cjs',
  '.pnp.loader.mjs',
  'deno.lock',
]);

export const FORBIDDEN_VENDOR_FILES = new Set([
  'package.json',
  ...FORBIDDEN_LOCKFILES,
]);

export const MAX_VENDOR_REDIRECTS = 5;
export const MAX_VENDOR_DOWNLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
export const SAFE_VENDOR_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.(?:js|mjs|ts|tsx|css|scss|json)$/i;

export const FORBIDDEN_DEP_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'bundledDependencies',
  'bundleDependencies',
  'overrides',
  'resolutions',
];

export const FORBIDDEN_INSTALL_SCRIPTS = [
  'preinstall',
  'install',
  'postinstall',
  'preprepare',
  'prepare',
  'postprepare',
  'prepublish',
  'prepublishOnly',
];

export const NON_RESOURCE_LINK_RELS = new Set([
  'canonical',
  'alternate',
  'author',
  'help',
  'license',
  'prev',
  'next',
]);

export const INTERNAL_PACKAGE_REWRITES = new Map([
  ['../core/index.js', '@nulweld/web'],
  ['../../core/index.js', '@nulweld/web'],
  ['../router/index.js', '@nulweld/router'],
  ['../../router/index.js', '@nulweld/router'],
  ['../i18n/index.js', '@nulweld/i18n'],
  ['../../i18n/index.js', '@nulweld/i18n'],
  ['../http/index.js', '@nulweld/http'],
  ['../../http/index.js', '@nulweld/http'],
  ['../components/index.js', '@nulweld/components'],
  ['../../components/index.js', '@nulweld/components'],
  ['../schema/index.js', '@nulweld/schema'],
  ['../../schema/index.js', '@nulweld/schema'],
  ['../orm/index.js', '@nulweld/orm'],
  ['../../orm/index.js', '@nulweld/orm'],
  ['../server/index.js', '@nulweld/server'],
  ['../../server/index.js', '@nulweld/server'],
  ['../devtools/index.js', '@nulweld/devtools'],
  ['../../devtools/index.js', '@nulweld/devtools'],
  ['../admin/index.js', '@nulweld/admin'],
  ['../../admin/index.js', '@nulweld/admin'],
]);

export const FULLSTACK_PROXY_PREFIXES = ['/api', '/__devtools', '/admin', '/health', '/ws'];
export const WS_PROXY_PREFIXES = ['/ws'];
export const SERVER_WATCH_EXTENSIONS = new Set(['.ts', '.mts', '.tsx', '.jsx', '.js', '.mjs', '.json', '.env']);

export const BROWSER_ONLY_PREFIXES = [
  'packages/core/',
  'packages/router/',
  'packages/i18n/',
  'packages/http/',
  'packages/schema/',
  'packages/components/',
  'packages/styles/',
  'demo/',
  'demo-fullstack/web/',
  'web/',
  'src/',
];

export const NODE_BACKEND_PREFIXES = [
  'packages/orm/',
  'packages/server/',
  'packages/cli/',
  'packages/devtools/',
  'packages/admin/',
  'demo-fullstack/server/',
  'server/',
  'tests/',
];

export const OFFICIAL_NULWELD_BACKEND_PACKAGES = new Set([
  '@nulweld/orm',
  '@nulweld/server',
  '@nulweld/server/decorators',
  '@nulweld/server/register',
  '@nulweld/server/testing',
  '@nulweld/server/metadata',
  '@nulweld/devtools',
  '@nulweld/admin',
  '@nulweld/cli',
]);

export const BOOLEAN_CLI_FLAGS = new Set([
  'watch',
  'decorators',
  'no-decorators',
  'ssr',
  'minify',
  'no-minify',
  'yes',
  'non-interactive',
  'no-interactive',
  'from-db',
  'force',
  'help',
  'silent',
  'skip-cache',
  'affected',
  'json',
  'fix',
  'all',
  'verbose',
  'ai',
  'no-ai',
  'mcp',
  'no-mcp',
  'strict-zero-dep',
  'allow-write',
  'dry-run',
  'npm',
  'no-npm',
  'allow-nulweld-npm',
]);

export const HMR_CLIENT_SCRIPT = `<script type="module" id="__nulweld_hmr_client">
(() => {
  if (typeof EventSource === 'undefined') return;
  const OVERLAY_ID = '__nulweld_error_overlay';

  function clearOverlay() {
    const existing = document.getElementById(OVERLAY_ID);
    if (existing) existing.remove();
  }

  function showOverlay(payload) {
    clearOverlay();
    const host = document.createElement('div');
    host.id = OVERLAY_ID;
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(9,13,22,0.82);backdrop-filter:blur(6px);';
    const shadow = host.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    styleEl.textContent = [
      ':host { all: initial; font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif; color: #e2e8f0; }',
      '.card { width: min(860px, 94vw); max-height: 86vh; overflow: auto; background: #0f172a; border: 1px solid #ef4444; border-top: 4px solid #ef4444; border-radius: 12px; box-shadow: 0 24px 64px rgba(0,0,0,0.55); }',
      '.head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 20px; border-bottom: 1px solid #1e293b; }',
      '.badge { display: inline-flex; align-items: center; gap: 8px; font-weight: 700; font-size: 14px; color: #fca5a5; }',
      '.proj { font-size: 12px; padding: 2px 8px; border-radius: 999px; background: rgba(239,68,68,0.16); color: #fecaca; border: 1px solid rgba(239,68,68,0.35); }',
      '.close { background: #1e293b; color: #cbd5e1; border: 1px solid #334155; border-radius: 6px; padding: 5px 10px; font-size: 12px; cursor: pointer; }',
      '.close:hover { background: #334155; color: #fff; }',
      '.body { padding: 18px 20px; display: grid; gap: 14px; }',
      '.file { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; color: #38bdf8; word-break: break-all; }',
      '.msg { font-size: 15px; line-height: 1.5; color: #f8fafc; white-space: pre-wrap; margin: 0; }',
      '.frame { margin: 0; padding: 12px 0; background: #020617; border: 1px solid #1e293b; border-radius: 8px; overflow-x: auto; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; line-height: 1.55; }',
      '.row { display: flex; padding: 0 14px; white-space: pre; color: #94a3b8; }',
      '.row.active { background: rgba(239,68,68,0.18); color: #f8fafc; font-weight: 600; }',
      '.ln { min-width: 38px; padding-right: 12px; text-align: right; color: #64748b; user-select: none; }',
      '.row.active .ln { color: #f87171; }',
      '.foot { padding: 10px 20px; border-top: 1px solid #1e293b; font-size: 12px; color: #64748b; display: flex; justify-content: space-between; }',
    ].join('\\n');

    const card = document.createElement('div');
    card.className = 'card';

    const head = document.createElement('div');
    head.className = 'head';
    const badgeWrap = document.createElement('div');
    badgeWrap.className = 'badge';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = String(payload?.kind || 'Build Error');
    badgeWrap.appendChild(titleSpan);
    if (payload?.project) {
      const projSpan = document.createElement('span');
      projSpan.className = 'proj';
      projSpan.textContent = String(payload.project);
      badgeWrap.appendChild(projSpan);
    }
    const closeBtn = document.createElement('button');
    closeBtn.className = 'close';
    closeBtn.type = 'button';
    closeBtn.textContent = 'Dismiss (Esc)';
    closeBtn.addEventListener('click', clearOverlay);
    head.append(badgeWrap, closeBtn);

    const body = document.createElement('div');
    body.className = 'body';
    if (payload?.file) {
      const fileEl = document.createElement('div');
      fileEl.className = 'file';
      const loc = payload.line ? ':' + payload.line + (payload.column ? ':' + payload.column : '') : '';
      fileEl.textContent = String(payload.file) + loc;
      body.appendChild(fileEl);
    }
    const msgEl = document.createElement('p');
    msgEl.className = 'msg';
    msgEl.textContent = String(payload?.message || 'Compilation failed');
    body.appendChild(msgEl);

    if (Array.isArray(payload?.frame) && payload.frame.length > 0) {
      const frameEl = document.createElement('div');
      frameEl.className = 'frame';
      for (const entry of payload.frame) {
        const row = document.createElement('div');
        row.className = entry.active ? 'row active' : 'row';
        const ln = document.createElement('span');
        ln.className = 'ln';
        ln.textContent = String(entry.line ?? '');
        const code = document.createElement('span');
        code.textContent = String(entry.text ?? '');
        row.append(ln, code);
        frameEl.appendChild(row);
      }
      body.appendChild(frameEl);
    } else if (payload?.detail) {
      const detailEl = document.createElement('pre');
      detailEl.className = 'frame';
      detailEl.style.padding = '12px 14px';
      detailEl.style.color = '#cbd5e1';
      detailEl.style.whiteSpace = 'pre-wrap';
      detailEl.textContent = String(payload.detail);
      body.appendChild(detailEl);
    }

    const foot = document.createElement('div');
    foot.className = 'foot';
    const hint = document.createElement('span');
    hint.textContent = 'Fix the error and save — overlay clears automatically.';
    const brand = document.createElement('span');
    brand.textContent = 'Nulweld Dev';
    foot.append(hint, brand);

    card.append(head, body, foot);
    shadow.append(styleEl, card);
    (document.body || document.documentElement).appendChild(host);
  }

  const pendingSwaps = new WeakMap();
  let swapSeq = 0;

  function swapStylesheets(files, shouldClearError = true) {
    if (shouldClearError !== false) clearOverlay();
    const list = Array.isArray(files) ? files : [];
    const links = Array.from(document.querySelectorAll('link[rel="stylesheet"]:not([data-nulweld-hmr-pending])'));
    if (links.length === 0) return false;
    const stamp = String(Date.now()) + '-' + String(++swapSeq);
    const decodePath = (p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    };
    const parseSameOrigin = (href) => {
      try {
        const u = new URL(href, location.href);
        if (u.origin !== location.origin) return null;
        return u;
      } catch {
        return null;
      }
    };
    const targets = new Set(list.map((f) => decodePath(String(f || '')).replace(/\\.(scss|css)$/i, '')));
    let matched = 0;
    for (const link of links) {
      const href = link.getAttribute('href') || '';
      if (!href || href.startsWith('data:')) continue;
      const url = parseSameOrigin(href);
      if (!url) continue;
      const stem = decodePath(url.pathname).replace(/\\.(scss|css)$/i, '');
      if (targets.size === 0 || targets.has(stem)) {
        matched++;
        const prevPending = pendingSwaps.get(link);
        if (prevPending) {
          prevPending.cancel();
        }
        url.searchParams.set('_hmr', stamp);
        const clone = link.cloneNode(true);
        clone.setAttribute('data-nulweld-hmr-pending', '1');
        clone.setAttribute('href', url.pathname + url.search);
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (pendingSwaps.get(link)?.clone === clone) {
            pendingSwaps.delete(link);
          }
          clone.removeAttribute('data-nulweld-hmr-pending');
          if (link.parentNode) link.remove();
        };
        const cancel = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clone.removeEventListener('load', finish);
          clone.removeEventListener('error', finish);
          if (pendingSwaps.get(link)?.clone === clone) {
            pendingSwaps.delete(link);
          }
          if (clone.parentNode) clone.remove();
        };
        const timer = setTimeout(finish, 2000);
        clone.addEventListener('load', finish, { once: true });
        clone.addEventListener('error', finish, { once: true });
        pendingSwaps.set(link, { clone, cancel });
        link.after(clone);
      }
    }
    return matched > 0;
  }

  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') clearOverlay();
  });

  let es = null;
  const closeEs = () => {
    if (!es) return;
    try { es.close(); } catch {}
    es = null;
  };
  function connect() {
    closeEs();
    es = new EventSource('/__nulweld_hmr');
    es.addEventListener('reload', () => {
      clearOverlay();
      closeEs();
      location.reload();
    });
    es.addEventListener('css', (ev) => {
      try {
        const data = JSON.parse(ev.data || '{}');
        if (!swapStylesheets(data.files, data.clearError)) {
          closeEs();
          location.reload();
        }
      } catch {
        closeEs();
        location.reload();
      }
    });
    es.addEventListener('error', (ev) => {
      if (!ev || typeof ev.data !== 'string' || !ev.data) return;
      try {
        showOverlay(JSON.parse(ev.data));
      } catch {}
    });
    es.addEventListener('clear-error', () => clearOverlay());
  }
  window.addEventListener('pagehide', closeEs);
  window.addEventListener('pageshow', (ev) => {
    if (ev.persisted) connect();
  });
  connect();
})();
</script>`;
