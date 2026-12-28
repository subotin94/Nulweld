'use strict';

/**
 * Zero-dependency PM2 ecosystem config for the Nulweld website (`apps/demo`).
 *
 * Defaults are defined inline below and can be overridden via process environment
 * variables (e.g. `PORT`, `HOST`, `PM2_APP_NAME`, `DEMO_DIST_DIR`, `SITE_URL`, `NODE_BIN`, `DISABLE_HSTS`).
 *
 * Usage:
 *   pm2 startOrReload ecosystem.config.cjs --env production --update-env
 */

const pick = (key, fallback) => {
  const val = process.env[key];
  return val !== undefined && String(val).trim() !== '' ? String(val).trim() : fallback;
};

const appName = pick('PM2_APP_NAME', 'nulweld-demo');
const port = pick('PORT', pick('NULWELD_DEMO_PORT', '3004'));
const host = pick('HOST', '127.0.0.1');
const distDir = pick('DEMO_DIST_DIR', 'dist/apps/demo');
const siteUrl = pick('SITE_URL', '');
const prodSiteUrl = pick('SITE_URL', 'https://nulweld.dev');
const disableHsts = pick('DISABLE_HSTS', '');
const nodeBin = pick('NODE_BIN', '');

module.exports = {
  apps: [
    {
      name: appName,
      script: 'scripts/serve-demo.mjs',
      cwd: __dirname,
      ...(nodeBin ? { interpreter: nodeBin } : {}),
      autorestart: true,
      // Exceeds scripts/serve-demo.mjs drainTimeoutMs (3500ms) so graceful shutdown completes before SIGKILL
      kill_timeout: 5000,
      listen_timeout: 10000,
      max_memory_restart: '256M',
      env: {
        NODE_ENV: 'development',
        HOST: '127.0.0.1',
        PORT: port,
        NULWELD_DEMO_PORT: port,
        DEMO_DIST_DIR: distDir,
        ...(siteUrl ? { SITE_URL: siteUrl } : {}),
      },
      env_production: {
        NODE_ENV: 'production',
        HOST: host,
        PORT: port,
        NULWELD_DEMO_PORT: port,
        DEMO_DIST_DIR: distDir,
        SITE_URL: prodSiteUrl,
        ...(disableHsts ? { DISABLE_HSTS: disableHsts } : {}),
      },
    },
  ],
};
