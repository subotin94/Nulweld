import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function startFullstackServer() {
  // Only load the runtime TS/decorator hook when running raw TypeScript sources directly (not AOT dist/server/*.js)
  if (import.meta.url.endsWith('.ts') || import.meta.url.endsWith('.mts')) {
    await import('../../packages/server/register.mjs');
  }
  const isProd = process.env.NODE_ENV === 'production';
  const [{ createFullstackApp, resolveJwtSecret }, { resolveDatabasePath }] = await Promise.all([
    import('./app.module.ts'),
    import('./db.config.ts'),
  ]);
  // Fail fast in production if JWT_SECRET is missing, short, or default
  resolveJwtSecret(process.env.JWT_SECRET);

  const port = Number(process.env.PORT ?? 4000);
  const host = String(process.env.HOST || '127.0.0.1');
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

  app.logger.info('Nulweld Full-Stack Server listening', {
    url: baseUrl,
    database,
    seeded: seedResult,
  });

  console.log('');
  console.log('  Nulweld Full-Stack Server Ready');
  console.log(`  API Base:      ${baseUrl}/api`);
  if (!isProd) {
    console.log(`  DevTools UI:   ${baseUrl}/__devtools`);
  }
  console.log(`  Admin Panel:   ${baseUrl}/admin`);
  console.log(`  Health Ready:  ${baseUrl}/health/ready`);
  console.log(`  WebSocket:     ${wsUrl}`);
  console.log(`  SSE Stream:    ${baseUrl}/api/orders/stream`);
  console.log(`  SQLite DB:     ${database}`);
  if (!isProd) {
    console.log('  Demo Logins:   admin@nulweld.dev / Admin123!  |  viewer@nulweld.dev / Viewer123!');
  }
  console.log('');

  return { app, info };
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  startFullstackServer().catch((err) => {
    console.error('[demo-fullstack] Failed to start server:', err);
    process.exit(1);
  });
}
