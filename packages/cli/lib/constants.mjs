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
  ['../router/index.js', '@nulweld/router'],
  ['../i18n/index.js', '@nulweld/i18n'],
  ['../http/index.js', '@nulweld/http'],
  ['../ui/index.js', '@nulweld/ui'],
  ['../schema/index.js', '@nulweld/schema'],
  ['../orm/index.js', '@nulweld/orm'],
  ['../server/index.js', '@nulweld/server'],
  ['../devtools/index.js', '@nulweld/devtools'],
  ['../admin/index.js', '@nulweld/admin'],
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
  'packages/ui/',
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
]);

export const HMR_CLIENT_SCRIPT = `<script type="module">
(() => {
  if (typeof EventSource === 'undefined') return;
  const es = new EventSource('/__nulweld_hmr');
  es.addEventListener('reload', () => location.reload());
})();
</script>`;
