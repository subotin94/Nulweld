import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function parsePort(rawPort: string | undefined, defaultPort = 3000): number {
  if (rawPort === undefined) return defaultPort;
  const trimmed = rawPort.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid PORT "${rawPort}": expected an integer between 0 and 65535.`);
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT "${rawPort}": expected an integer between 0 and 65535.`);
  }
  return port;
}

export async function startFullstackServer() {
  // Only load the runtime TS/decorator hook when running raw TypeScript sources directly (not AOT dist/server/*.js)
  if (import.meta.url.endsWith('.ts') || import.meta.url.endsWith('.mts')) {
    await import('../../packages/server/register.mjs');
  }
  const host = String(process.env.HOST || '127.0.0.1').trim() || '127.0.0.1';
  const port = parsePort(process.env.PORT, 3000);
  const [{ createFullstackApp, resolveJwtSecret }, { resolveDatabasePath }, { isProductionPosture }] =
    await Promise.all([
      import('./app.module.ts'),
      import('./db.config.ts'),
      import('./env.ts'),
    ]);
  const isProd = isProductionPosture(process.env, host);
  // Fail fast in production posture if JWT_SECRET is missing, short, or default
  resolveJwtSecret(process.env.JWT_SECRET);

  const database = resolveDatabasePath(process.env.DATABASE_PATH);

  const renderModeEnv = String(process.env.NULWELD_RENDER_MODE || '').trim().toLowerCase();
  const renderMode =
    renderModeEnv === 'ssr' || renderModeEnv === 'spa' || renderModeEnv === 'api-only'
      ? renderModeEnv
      : undefined;

  const { app, seedResult } = await createFullstackApp({
    database,
    seed: !isProd,
    accessLog: true,
    shutdownHooks: true,
    renderMode,
    webRoot: process.env.NULWELD_WEB_DIR || undefined,
  });

  const info = await app.listen({ port, host });
  const baseUrl = `http://${host}:${info.port}`;
  const wsUrl = `ws://${host}:${info.port}/ws/orders`;

  const managedByDev = process.env.NULWELD_MANAGED_BY_DEV === '1';

  app.logger.info('ERP API listening', {
    url: baseUrl,
    database,
    seeded: seedResult,
  });

  if (!managedByDev) {
    const rows: Array<{ label: string; value: string; accent?: 'cyan' | 'green' | 'yellow' | 'dim' }> = [
      { label: 'API Base', value: `${baseUrl}/api`, accent: 'cyan' },
      ...(!isProd ? [{ label: 'DevTools UI', value: `${baseUrl}/__devtools`, accent: 'cyan' as const }] : []),
      { label: 'Admin Panel', value: `${baseUrl}/admin`, accent: 'cyan' },
      { label: 'Health Ready', value: `${baseUrl}/health/ready`, accent: 'green' },
      { label: 'WebSocket', value: wsUrl, accent: 'cyan' },
      { label: 'SSE Stream', value: `${baseUrl}/api/orders/stream`, accent: 'cyan' },
      { label: 'SQLite DB', value: database, accent: 'dim' },
      ...(!isProd
        ? [{ label: 'Demo Logins', value: 'admin@nulweld.dev / Admin123!  |  viewer@nulweld.dev / Viewer123!', accent: 'yellow' as const }]
        : []),
    ];
    app.logger.banner('Nulweld ERP API Ready', rows, { subtitle: isProd ? 'production' : 'development' });
  }

  return { app, info };
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  startFullstackServer().catch((err) => {
    console.error('[erp-api] Failed to start server:', err);
    process.exit(1);
  });
}
