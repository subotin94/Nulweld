#!/usr/bin/env node
/**
 * Refuses a Nulweld deploy that would collide with another PM2 app or checkout
 * on the same machine (e.g. another API/web service or a staging checkout
 * sharing the same PM2 app name or listen port).
 *
 * Reads `pm2 jlist` JSON from stdin and, when safe, prints "<appName> <port>"
 * for `scripts/deploy-demo.sh`. Never prints secret env values.
 *
 * Usage:
 *   pm2 jlist | node scripts/check-pm2-target.mjs [--ecosystem ecosystem.config.cjs] [--cwd /path/to/deploy]
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Resolve symlinks when a directory already exists; fall back to `path.resolve`
 * so first-time deploys into a not-yet-created `DEPLOY_DIR` compare cleanly.
 * @param {string} dir
 * @returns {string}
 */
export function realDir(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function sameDir(a, b) {
  const ra = realDir(a);
  const rb = realDir(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

const NON_LISTEN_PORT_KEYS = new Set([
  'DB_PORT',
  'DATABASE_PORT',
  'PG_PORT',
  'POSTGRES_PORT',
  'MYSQL_PORT',
  'REDIS_PORT',
  'SMTP_PORT',
  'MAIL_PORT',
  'PROXY_PORT',
  'UPSTREAM_PORT',
  'DEBUG_PORT',
]);

/**
 * Resolve the first non-empty trimmed listen port from a PM2 environment object.
 * @param {Record<string, any> | undefined} env
 * @returns {string}
 */
export function resolveTargetPort(env) {
  for (const candidate of [env?.PORT, env?.NULWELD_DEMO_PORT]) {
    if (candidate !== undefined && candidate !== null && String(candidate).trim() !== '') {
      return String(candidate).trim();
    }
  }
  return '';
}

/**
 * Extract numeric listen ports from a PM2 process environment (`PORT` and custom `*_PORT` vars).
 * @param {Record<string, any>} running
 * @returns {Set<string>}
 */
function extractRunningPorts(running) {
  const ports = new Set();
  for (const [key, value] of Object.entries(running)) {
    if (key !== 'PORT' && (!key.endsWith('_PORT') || NON_LISTEN_PORT_KEYS.has(key))) continue;
    if (value === undefined || value === null) continue;
    const trimmed = String(value).trim();
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isInteger(num) && num >= 1 && num <= 65535) {
        ports.add(String(num));
      }
    }
  }
  return ports;
}

/**
 * Inspect running PM2 processes for app-name or port collisions against `target`.
 * @param {{ name: string, env: Record<string, any> }} target
 * @param {Array<Record<string, any>>} processes
 * @param {string} cwd
 * @returns {string[]}
 */
export function findDeployConflicts(target, processes, cwd) {
  const conflicts = [];
  const targetName = String(target?.name || '').trim();
  const targetPort = resolveTargetPort(target?.env);
  const targetPortNum = /^\d+$/.test(targetPort) ? Number(targetPort) : NaN;
  const validPortKey =
    Number.isInteger(targetPortNum) && targetPortNum >= 1 && targetPortNum <= 65535
      ? String(targetPortNum)
      : '';

  if (!targetName) {
    conflicts.push('PM2_APP_NAME must not be empty.');
  } else if (/\s/.test(targetName)) {
    conflicts.push('PM2_APP_NAME must not contain whitespace.');
  }

  if (!validPortKey) {
    conflicts.push(`Invalid target PORT "${targetPort}": expected an integer between 1 and 65535.`);
  }

  for (const proc of Array.isArray(processes) ? processes : []) {
    const running = proc?.pm2_env || {};
    const dir = typeof running.pm_cwd === 'string' ? running.pm_cwd.trim() : '';
    const isSameCheckout = dir ? sameDir(dir, cwd) : false;
    const dirLabel = dir || 'unknown cwd';

    if (proc.name === targetName) {
      if (isSameCheckout) continue;
      conflicts.push(
        `PM2 app "${proc.name}" already runs from ${dirLabel}. Set a different PM2_APP_NAME or deploy to that directory.`,
      );
    }

    const owner = `"${proc.name}" (${dirLabel})`;
    const runningPorts = extractRunningPorts(running);

    if (validPortKey && runningPorts.has(validPortKey)) {
      if (proc.name === targetName && isSameCheckout) continue;
      conflicts.push(
        `Port ${validPortKey} belongs to ${owner}. Set a different PORT, or delete that PM2 app if it is a leftover.`,
      );
    }
  }

  return conflicts;
}

function parseCliArgs(argv) {
  const opts = {
    ecosystem: 'ecosystem.config.cjs',
    cwd: process.cwd(),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--ecosystem' && argv[i + 1]) opts.ecosystem = argv[++i];
    else if (arg.startsWith('--ecosystem=')) opts.ecosystem = arg.slice('--ecosystem='.length);
    else if (arg === '--cwd' && argv[i + 1]) opts.cwd = argv[++i];
    else if (arg.startsWith('--cwd=')) opts.cwd = arg.slice('--cwd='.length);
  }
  return opts;
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  const invokedPath = path.resolve(process.argv[1]);
  try {
    const realSelf = fs.realpathSync(selfPath);
    const realInvoked = fs.realpathSync(invokedPath);
    return process.platform === 'win32'
      ? realSelf.toLowerCase() === realInvoked.toLowerCase()
      : realSelf === realInvoked;
  } catch {
    return import.meta.url === pathToFileURL(invokedPath).href;
  }
}

if (isExecutedDirectly()) {
  const opts = parseCliArgs(process.argv.slice(2));
  const require = createRequire(import.meta.url);
  const ecoPath = path.resolve(opts.ecosystem);
  const ecosystem = require(ecoPath);
  const app = ecosystem?.apps?.[0];
  if (!app) {
    console.error(`No app entry found in ${ecoPath}`);
    process.exit(1);
  }

  const target = { name: app.name, env: app.env_production || app.env || {} };
  const rawStdin = fs.readFileSync(0, 'utf8').trim();
  const processes = rawStdin ? JSON.parse(rawStdin) : [];
  const conflicts = findDeployConflicts(target, processes, opts.cwd);

  if (conflicts.length > 0) {
    for (const conflict of conflicts) {
      console.error(conflict);
    }
    process.exit(1);
  }

  const targetPort = resolveTargetPort(target.env);
  console.log(`${String(target.name).trim()} ${Number(targetPort)}`);
}
