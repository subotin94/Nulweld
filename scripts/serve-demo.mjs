#!/usr/bin/env node
/**
 * Zero-dependency production static/SPA server for the Nulweld website (`apps/demo`).
 *
 * Serves the content-hashed build from `dist/apps/demo/` using `@nulweld/server`:
 * - `WebAppModule` (`mode: 'spa'`) with `Cache-Control: public, max-age=31536000, immutable`
 *   on Merkle-hashed JS/CSS assets, `no-cache` on `index.html`, ETag/304, and SPA history fallback.
 * - `HealthModule` (`/health/live` & `/health/ready` verifying `dist/apps/demo/index.html`).
 * - `securityHeaders` with exact SHA-256 CSP hashes for `<script type="importmap">`.
 * - Graceful SIGINT/SIGTERM shutdown for PM2 zero-downtime reloads.
 *
 * Usage:
 *   node scripts/serve-demo.mjs [--port 3004] [--host 127.0.0.1] [--dir dist/apps/demo] [--site-url https://nulweld.dev]
 *
 * Environment variables:
 *   PORT | NULWELD_DEMO_PORT   Listen port (default: 3004)
 *   HOST                       Bind address (default: 127.0.0.1)
 *   DEMO_DIST_DIR              Built static root (default: dist/apps/demo)
 *   SITE_URL                   Canonical public origin for SSR SEO/sitemap/robots (e.g. https://nulweld.dev)
 *   NODE_ENV                   Set to 'production' for JSON logging & HSTS
 *   DISABLE_HSTS               Set to 'true' or '1' to omit Strict-Transport-Security
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  HealthModule,
  WebAppModule,
  compress,
  computeImportMapCspHashes,
  createServer,
  defineModule,
  hasUnsafePath,
  securityHeaders,
} from '../packages/server/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..');

export const DEFAULT_DEMO_PORT = 3004;
export const DEFAULT_DEMO_HOST = '127.0.0.1';
export const DEFAULT_DEMO_DIST_REL = 'dist/apps/demo';
export const DEFAULT_DRAIN_TIMEOUT_MS = 3500;

const CANONICAL_TEXT_PATHS = new Set(['/llms.txt', '/llms-full.txt']);
const DEFAULT_DOCS_CANONICAL_PATH = '/docs/getting-started';

/**
 * Validate and normalize an explicit public `siteUrl` into a safe origin (`https://nulweld.dev`)
 * suitable for HTTP `Link: <...>; rel="canonical"` headers. Returns `null` if unset or unsafe.
 * @param {string | undefined | null} rawSiteUrl
 * @returns {string | null}
 */
export function normalizeCanonicalSiteOrigin(rawSiteUrl) {
  if (!rawSiteUrl || typeof rawSiteUrl !== 'string') return null;
  const trimmed = rawSiteUrl.trim();
  if (!trimmed || /[\r\n\x00-\x1f\x7f<>]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Resolve a single-hop canonical `301` redirect target for demo SEO URL normalization:
 * - `/index.html` (or `/index.html/`) -> `/`
 * - `/docs` (or `/docs/`) -> `/docs/getting-started` (deduplicates `/docs` vs first guide)
 * - Trailing slashes on non-root paths (`/components/`, `/docs/orm-database/`) -> without trailing slash
 *
 * Fails closed (returns `null`, delegating to `WebAppModule` security/403/404 handling) on:
 * - path traversal, encoded slashes, colons, backslashes, null/control chars (`hasUnsafePath`)
 * - protocol-relative or repeated slashes (`//evil.com/`)
 * - dotfiles/dotdirs (`/.env/`, `/.ssr/`)
 * - `/health` and `/health/*` operational probes
 *
 * @param {string} rawUrl
 * @param {URL | null | undefined} parsedUrl
 * @returns {string | null}
 */
export function resolveDemoSeoRedirect(rawUrl, parsedUrl) {
  const rawStr = String(rawUrl || parsedUrl?.pathname || '/');
  const withoutOrigin = /^https?:\/\//i.test(rawStr)
    ? (rawStr.replace(/^https?:\/\/[^/?#\\]+/i, '') || '/')
    : rawStr;
  const rawPath = withoutOrigin.split(/[?#]/, 1)[0];

  if (!rawPath || !rawPath.startsWith('/')) return null;
  if (rawPath.startsWith('//') || rawPath.includes('//')) return null;
  if (/[\x00-\x1f\x7f]/.test(rawPath) || hasUnsafePath(rawPath)) return null;

  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (/[\x00-\x1f\x7f]/.test(decoded)) return null;

  const rawSegments = rawPath.split('/').filter(Boolean);
  const decodedSegments = decoded.split('/').filter(Boolean);
  if (
    rawSegments.some((seg) => seg.startsWith('.')) ||
    decodedSegments.some((seg) => seg.startsWith('.'))
  ) {
    return null;
  }
  if (decoded === '/health' || decoded.startsWith('/health/')) {
    return null;
  }

  let target = null;
  const decodedLower = decoded.toLowerCase();
  if (decodedLower === '/index.html' || decodedLower === '/index.html/') {
    target = '/';
  } else if (decoded === '/docs' || decoded === '/docs/') {
    target = DEFAULT_DOCS_CANONICAL_PATH;
  } else if (rawPath.length > 1 && rawPath.endsWith('/')) {
    target = rawPath.slice(0, -1);
  }

  if (!target) return null;
  if (target !== '/' && (!target.startsWith('/') || target.startsWith('//'))) {
    return null;
  }

  const search = typeof parsedUrl?.search === 'string' ? parsedUrl.search : '';
  if (/[\r\n\x00-\x1f\x7f]/.test(search)) return null;
  return `${target}${search}`;
}

/**
 * Return the first candidate that is non-null, non-undefined, and non-empty when trimmed.
 * Prevents empty env strings like `PORT=""` from shadowing fallback vars like `NULWELD_DEMO_PORT`.
 * @param {...unknown} values
 * @returns {string | undefined}
 */
export function pickFirstNonEmpty(...values) {
  for (const val of values) {
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      return String(val).trim();
    }
  }
  return undefined;
}

/**
 * Format an HTTP display URL for banners, bracketing IPv6 hosts and normalizing wildcard binds.
 * @param {string} host
 * @param {number} port
 * @returns {string}
 */
export function formatDisplayUrl(host, port) {
  const raw = String(host || DEFAULT_DEMO_HOST).trim();
  let displayHost = raw;
  if (raw === '0.0.0.0') {
    displayHost = '127.0.0.1';
  } else if (raw === '::' || raw === '[::]') {
    displayHost = '[::1]';
  } else if (raw.includes(':') && !raw.startsWith('[')) {
    displayHost = `[${raw}]`;
  }
  return `http://${displayHost}:${port}`;
}

/**
 * Parse and strictly validate a TCP listen port (0..65535).
 * @param {string | number | undefined} rawPort
 * @param {number} [defaultPort]
 * @returns {number}
 */
export function parsePort(rawPort, defaultPort = DEFAULT_DEMO_PORT) {
  if (rawPort === undefined || rawPort === null || String(rawPort).trim() === '') {
    return defaultPort;
  }
  const trimmed = String(rawPort).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid PORT "${rawPort}": expected an integer between 0 and 65535.`);
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT "${rawPort}": expected an integer between 0 and 65535.`);
  }
  return port;
}

/**
 * Parse CLI arguments for `scripts/serve-demo.mjs`.
 * Throws on unknown flags or missing option values.
 * @param {string[]} argv
 */
export function parseServeArgs(argv) {
  /** @type {{ port: string | undefined, host: string | undefined, dir: string | undefined, help: boolean, siteUrl?: string }} */
  const opts = {
    port: undefined,
    host: undefined,
    dir: undefined,
    help: false,
  };

  const readRequiredValue = (flag, idx) => {
    if (idx + 1 >= argv.length) {
      throw new Error(`Missing value for ${flag}.`);
    }
    const val = argv[idx + 1];
    if (val === undefined || val === '' || val.startsWith('-')) {
      throw new Error(`Missing or invalid value for ${flag}: "${val ?? ''}".`);
    }
    return val;
  };

  const readInlineValue = (flag, raw) => {
    const val = raw.slice(flag.length + 1);
    if (!val) {
      throw new Error(`Missing value for ${flag}.`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--port') {
      opts.port = readRequiredValue('--port', i);
      i++;
    } else if (arg.startsWith('--port=')) {
      opts.port = readInlineValue('--port', arg);
    } else if (arg === '--host') {
      opts.host = readRequiredValue('--host', i);
      i++;
    } else if (arg.startsWith('--host=')) {
      opts.host = readInlineValue('--host', arg);
    } else if (arg === '--dir') {
      opts.dir = readRequiredValue('--dir', i);
      i++;
    } else if (arg.startsWith('--dir=')) {
      opts.dir = readInlineValue('--dir', arg);
    } else if (arg === '--site-url') {
      opts.siteUrl = readRequiredValue('--site-url', i);
      i++;
    } else if (arg.startsWith('--site-url=')) {
      opts.siteUrl = readInlineValue('--site-url', arg);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

/**
 * Create a configured `@nulweld/server` instance hosting the built Nulweld website.
 * Automatically activates framework Runtime SSR + SEO + ETag caching when `.ssr/ssr-manifest.json`
 * is present (with Brotli/Gzip `compress()`), falling back to `spa` mode for static-only builds.
 * @param {{
 *   distDir?: string,
 *   siteUrl?: string,
 *   accessLog?: boolean,
 *   shutdownHooks?: boolean,
 *   drainTimeoutMs?: number,
 *   logger?: Record<string, any>,
 *   enableHsts?: boolean,
 *   maxAge?: number,
 * }} [options]
 */
export async function createDemoServer(options = {}) {
  const resolvedDistDir = path.resolve(
    options.distDir || process.env.DEMO_DIST_DIR || path.join(DEFAULT_ROOT_DIR, DEFAULT_DEMO_DIST_REL),
  );
  const indexHtmlPath = path.join(resolvedDistDir, 'index.html');

  if (!fs.existsSync(indexHtmlPath) || !fs.statSync(indexHtmlPath).isFile()) {
    throw new Error(
      `Demo production build not found at "${indexHtmlPath}". Run "npm run build" first.`,
    );
  }

  const isStrictlyInsideDir = (baseDir, targetPath) => {
    const rel = path.relative(baseDir, targetPath);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return false;
    }
    return true;
  };

  // Detect Nulweld standalone SSR build manifest (`dist/apps/demo/.ssr/ssr-manifest.json`)
  // Strictly enforce lexical + realpathSync containment inside `.ssr/` before loading.
  let ssrEntryPath = null;
  const ssrManifestPath = path.join(resolvedDistDir, '.ssr', 'ssr-manifest.json');
  if (fs.existsSync(ssrManifestPath) && fs.statSync(ssrManifestPath).isFile()) {
    try {
      const ssrManifest = JSON.parse(fs.readFileSync(ssrManifestPath, 'utf8'));
      if (typeof ssrManifest?.ssrEntry === 'string' && ssrManifest.ssrEntry.trim()) {
        const ssrBaseDir = path.dirname(ssrManifestPath);
        const candidate = path.resolve(ssrBaseDir, ssrManifest.ssrEntry.trim());
        if (isStrictlyInsideDir(ssrBaseDir, candidate) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          const realSsrBaseDir = fs.realpathSync(ssrBaseDir);
          const realCandidate = fs.realpathSync(candidate);
          if (isStrictlyInsideDir(realSsrBaseDir, realCandidate) && fs.statSync(realCandidate).isFile()) {
            ssrEntryPath = realCandidate;
          }
        }
      }
    } catch {
      // Ignore malformed/escaping SSR manifest and fall back cleanly to SPA mode
    }
  }
  const renderMode = ssrEntryPath ? 'ssr' : 'spa';

  const buildCspHeader = (hashes) =>
    [
      "default-src 'self'",
      `script-src ${["'self'", ...hashes].join(' ')}`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "font-src 'self' data:",
      "connect-src 'self'",
      "frame-ancestors 'self'",
      "object-src 'none'",
      "base-uri 'self'",
    ].join('; ');

  const initialStat = fs.statSync(indexHtmlPath);
  const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8').replace(/\r\n?/g, '\n');
  const importMapHashes = computeImportMapCspHashes(indexHtml);
  let cachedStatKey = `${initialStat.size}:${initialStat.mtimeMs}:${initialStat.ctimeMs}:${initialStat.ino}`;
  let cachedCsp = buildCspHeader(importMapHashes);

  async function resolveCurrentCsp() {
    try {
      const st = await fs.promises.stat(indexHtmlPath);
      const nextKey = `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`;
      if (nextKey !== cachedStatKey) {
        const freshHtml = (await fs.promises.readFile(indexHtmlPath, 'utf8')).replace(/\r\n?/g, '\n');
        const freshHashes = computeImportMapCspHashes(freshHtml);
        cachedStatKey = nextKey;
        cachedCsp = buildCspHeader(freshHashes);
      }
    } catch {
      // Keep last valid CSP during brief atomic file replacement
    }
    return cachedCsp;
  }

  const isProd = ['production', 'prod'].includes(String(process.env.NODE_ENV || '').trim().toLowerCase());
  const disableHsts = /^(?:1|true|yes)$/i.test(String(process.env.DISABLE_HSTS || '').trim());
  const enableHsts = options.enableHsts ?? (isProd && !disableHsts);
  const configuredSiteUrl = pickFirstNonEmpty(options.siteUrl, process.env.SITE_URL);
  const canonicalSiteOrigin = normalizeCanonicalSiteOrigin(configuredSiteUrl);

  const DemoWebModule = defineModule({
    name: 'NulweldDemoServerModule',
    imports: [
      HealthModule.forRoot({
        path: '/health',
        indicators: [
          {
            name: 'assets',
            check: async () => {
              try {
                await fs.promises.access(indexHtmlPath, fs.constants.R_OK);
                return { status: 'up', details: { entry: 'index.html' } };
              } catch {
                return { status: 'down', error: 'Built index.html is not readable' };
              }
            },
          },
        ],
      }),
      WebAppModule.forRoot({
        mode: renderMode,
        root: resolvedDistDir,
        ...(ssrEntryPath
          ? {
              ssrEntry: ssrEntryPath,
              ssrStateMode: 'json',
              ssrHeaders: {
                'cache-control': 'public, max-age=0, must-revalidate',
              },
              ssrCache: {
                ttlMs: 30_000,
                maxEntries: 256,
                varyByCookies: ['nw-theme', 'nw-locale'],
              },
              seo: {
                siteUrl: configuredSiteUrl,
                robots: { allow: ['/'], disallow: ['/health/'] },
              },
            }
          : {}),
        prefix: '/',
        index: 'index.html',
        maxAge: options.maxAge ?? 3600,
        exclude: ['/health/*'],
      }),
    ],
  });

  const app = await createServer(DemoWebModule, {
    logger: options.logger ?? { context: 'NulweldDemo', level: 'info' },
    accessLog: options.accessLog ?? true,
    shutdownHooks: options.shutdownHooks ?? true,
    drainTimeoutMs: options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS,
    autoInit: false,
  });

  app.use(compress());

  app.use(async function dynamicImportMapCspMiddleware(ctx, next) {
    const res = await next();
    if (res instanceof Response) {
      const headers = new Headers(res.headers);
      if (!headers.has('content-security-policy')) {
        const ct = (headers.get('content-type') || '').toLowerCase();
        const csp = ct.includes('text/html') ? await resolveCurrentCsp() : cachedCsp;
        headers.set('Content-Security-Policy', csp);
      }
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }
    if (!ctx.responseHeaders.has('content-security-policy')) {
      const ct = String(ctx.responseHeaders.get('content-type') || '').toLowerCase();
      const csp = ct.includes('text/html') ? await resolveCurrentCsp() : cachedCsp;
      ctx.responseHeaders.set('Content-Security-Policy', csp);
    }
    return res;
  });

  app.use(
    securityHeaders({
      frameOptions: 'SAMEORIGIN',
      contentSecurityPolicy: false,
      hsts: enableHsts ? { maxAge: 31_536_000, includeSubDomains: true } : false,
    }),
  );

  app.use(async function demoSeoCanonicalMiddleware(ctx, next) {
    if (ctx.method === 'GET' || ctx.method === 'HEAD') {
      const redirectLocation = resolveDemoSeoRedirect(ctx.rawUrl || ctx.url.pathname, ctx.url);
      if (redirectLocation) {
        return new Response(null, {
          status: 301,
          headers: {
            Location: redirectLocation,
            'Cache-Control': 'public, max-age=3600',
          },
        });
      }
    }

    const res = await next();
    if (
      canonicalSiteOrigin &&
      (ctx.method === 'GET' || ctx.method === 'HEAD') &&
      CANONICAL_TEXT_PATHS.has(ctx.url.pathname) &&
      res instanceof Response &&
      (res.status === 200 || res.status === 304) &&
      !res.headers.has('link')
    ) {
      const headers = new Headers(res.headers);
      headers.set('Link', `<${canonicalSiteOrigin}${ctx.url.pathname}>; rel="canonical"`);
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }
    return res;
  });

  await app.init();
  return { app, distDir: resolvedDistDir, importMapHashes, mode: renderMode };
}

/**
 * Boot and listen on the configured host/port.
 * @param {{
 *   distDir?: string,
 *   host?: string,
 *   port?: number | string,
 *   siteUrl?: string,
 *   enableHsts?: boolean,
 *   maxAge?: number,
 *   drainTimeoutMs?: number,
 *   logger?: Record<string, any>,
 *   accessLog?: boolean,
 *   shutdownHooks?: boolean,
 *   silent?: boolean,
 * }} [options]
 */
export async function startDemoServer(options = {}) {
  const host = pickFirstNonEmpty(options.host, process.env.HOST) ?? DEFAULT_DEMO_HOST;
  const port = parsePort(
    pickFirstNonEmpty(options.port, process.env.PORT, process.env.NULWELD_DEMO_PORT),
    DEFAULT_DEMO_PORT,
  );
  const { app, distDir } = await createDemoServer({
    distDir: options.distDir,
    siteUrl: options.siteUrl,
    enableHsts: options.enableHsts,
    maxAge: options.maxAge,
    drainTimeoutMs: options.drainTimeoutMs,
    logger: options.logger,
    accessLog: options.accessLog ?? true,
    shutdownHooks: options.shutdownHooks ?? true,
  });

  const info = await app.listen({ port, host });
  const baseUrl = formatDisplayUrl(host, info.port);
  const isProd = ['production', 'prod'].includes(String(process.env.NODE_ENV || '').trim().toLowerCase());

  app.logger.info('Nulweld website listening', {
    host,
    port: info.port,
    distDir,
  });

  if (!options.silent) {
    app.logger.banner(
      'Nulweld Website Ready',
      [
        { label: 'Site URL', value: baseUrl, accent: 'cyan' },
        { label: 'Health Live', value: `${baseUrl}/health/live`, accent: 'green' },
        { label: 'Health Ready', value: `${baseUrl}/health/ready`, accent: 'green' },
        { label: 'Static Root', value: distDir, accent: 'dim' },
      ],
      { subtitle: isProd ? 'production' : 'preview' },
    );
  }

  return { app, info, distDir };
}

function matchesSelfPath(candidatePath, selfPath) {
  if (!candidatePath) return false;
  const resolved = path.resolve(candidatePath);
  try {
    const realSelf = fs.realpathSync(selfPath);
    const realCandidate = fs.realpathSync(resolved);
    return process.platform === 'win32'
      ? realSelf.toLowerCase() === realCandidate.toLowerCase()
      : realSelf === realCandidate;
  } catch {
    return import.meta.url === pathToFileURL(resolved).href;
  }
}

function isExecutedDirectly() {
  const selfPath = fileURLToPath(import.meta.url);
  return (
    matchesSelfPath(process.argv[1], selfPath) ||
    matchesSelfPath(process.env.pm_exec_path, selfPath)
  );
}

if (isExecutedDirectly()) {
  let opts;
  try {
    opts = parseServeArgs(process.argv.slice(2));
  } catch (err) {
    console.error('[nulweld-demo] Invalid arguments:', err?.message || err);
    process.exit(1);
  }
  if (opts.help) {
    console.log(`
Nulweld Website Production Server

Usage:
  node scripts/serve-demo.mjs [--port 3004] [--host 127.0.0.1] [--dir dist/apps/demo] [--site-url https://nulweld.dev]
`);
    process.exit(0);
  }

  startDemoServer({
    port: opts.port,
    host: opts.host,
    distDir: opts.dir,
    siteUrl: opts.siteUrl,
  }).catch((err) => {
    console.error('[nulweld-demo] Failed to start server:', err?.message || err);
    process.exit(1);
  });
}
