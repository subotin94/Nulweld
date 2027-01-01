import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {
  AuthGuard,
  AuthModule,
  createServer,
  defineController,
  defineGateway,
  defineModule,
  resolveStaticSafePath,
  route,
} from '../../packages/server/index.js';
import { HttpError, HTTP_ERROR_BRAND } from '../../packages/http/index.js';
import { DataSource, ProductionSyncError, col, defineEntity } from '../../packages/orm/index.js';

const SECRET = 'batch6-review-regressions-secret-0123456789abcdef';
const tempDirs = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function upgrade(port, urlPath) {
  const key = crypto.randomBytes(16).toString('base64');
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    let buf = '';
    socket.on('data', (d) => (buf += d.toString('latin1')));
    socket.on('close', () => resolve(buf.split('\r\n')[0]));
    socket.on('error', () => resolve(buf.split('\r\n')[0]));
    socket.write(
      `GET ${urlPath} HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    setTimeout(() => socket.destroy(), 250);
  });
}

async function startWsApp(gateways) {
  const Api = defineController('/api', { setup: () => ({ x: route.get('/x', () => 'ok') }) });
  const app = await createServer(
    defineModule({
      name: 'Batch6Ws',
      controllers: [Api],
      gateways,
      imports: [AuthModule.forRoot({ jwt: { secret: SECRET } })],
    }),
    { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
  );
  return app;
}

describe('WebSocket gateway guards', () => {
  it("keeps a gateway's own AuthGuard enforced when the gateway also defines `authenticate`", async () => {
    let connected = 0;
    const Both = defineGateway('/ws/both', {
      heartbeatIntervalMs: 0,
      guards: [AuthGuard],
      authenticate: (token) => (token === 'good-ticket' ? { id: 'u1' } : null),
      onConnect() {
        connected++;
      },
    });
    const app = await startWsApp([Both]);
    try {
      const info = await app.listen(0, '127.0.0.1');
      // A valid ticket alone is not enough: the gateway listed AuthGuard on purpose.
      assert.match(await upgrade(info.port, '/ws/both?token=good-ticket'), / 401 /);
      assert.equal(connected, 0);
    } finally {
      await app.close();
    }
  });

  it('runs global guards on gateways added with app.registerGateway()', async () => {
    let connected = 0;
    const app = await startWsApp([]);
    try {
      app.useGlobalGuards(AuthGuard);
      app.registerGateway(
        defineGateway('/ws/dynamic', {
          heartbeatIntervalMs: 0,
          onConnect() {
            connected++;
          },
        }),
      );
      const info = await app.listen(0, '127.0.0.1');
      assert.match(await upgrade(info.port, '/ws/dynamic'), / 401 /);
      assert.equal(connected, 0);
    } finally {
      await app.close();
    }
  });
});

describe('HttpError passthrough', () => {
  it("treats only @nulweld/http's branded HttpError as an upstream failure", async () => {
    class AppHttpError extends Error {
      constructor(status, message, url) {
        super(message);
        this.name = 'HttpError';
        this.status = status;
        this.url = url;
      }
    }
    assert.equal(new HttpError({ status: 404 })[HTTP_ERROR_BRAND], true);
    const Api = defineController('/api', {
      setup: () => ({
        own: route.get('/own', (ctx) => {
          throw new AppHttpError(404, 'Order not found', ctx.pathname);
        }),
        upstream: route.get('/upstream', () => {
          throw new HttpError({ status: 404, statusText: 'Not Found', message: 'upstream detail', url: 'http://internal/x' });
        }),
      }),
    });
    const app = await createServer(defineModule({ name: 'Batch6Errors', controllers: [Api] }), {
      accessLog: false,
      shutdownHooks: false,
      logger: { level: 'silent' },
      exposeInternalErrors: false,
    });
    await app.init();
    try {
      const own = await app.fetch(new Request('http://localhost/api/own'));
      assert.equal(own.status, 404);
      assert.match(await own.text(), /Order not found/);
      const upstream = await app.fetch(new Request('http://localhost/api/upstream'));
      assert.equal(upstream.status, 502);
      assert.ok(!(await upstream.text()).includes('upstream detail'));
    } finally {
      await app.close();
    }
  });
});

describe('fail-closed synchronize and scaffolds', () => {
  async function withEnv(value, fn) {
    const prevEnv = process.env.NODE_ENV;
    const prevCtx = process.env.NODE_TEST_CONTEXT;
    delete process.env.NODE_TEST_CONTEXT;
    if (value === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = value;
    try {
      return await fn();
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
      if (prevCtx !== undefined) process.env.NODE_TEST_CONTEXT = prevCtx;
    }
  }
  const Thing = defineEntity({
    name: 'Batch6Thing',
    table: 'batch6_things',
    columns: { id: col.int().primaryKey().autoIncrement(), name: col.varchar(50).notNull() },
  });
  const makeDs = (extra = {}) =>
    new DataSource({ type: 'sqlite', database: ':memory:', entities: [Thing], synchronize: true, ...extra });

  it('blocks synchronize for unset, staging and mistyped NODE_ENV', async () => {
    for (const value of [undefined, '', 'staging', 'prodution']) {
      await withEnv(value, async () => {
        await assert.rejects(() => makeDs().initialize(), ProductionSyncError, `NODE_ENV=${String(value)}`);
        const allowed = makeDs({ allowUnsafeProductionSync: true });
        await allowed.initialize();
        await allowed.destroy();
      });
    }
  });

  it('allows synchronize for explicit non-production NODE_ENV values', async () => {
    for (const value of ['development', ' DEV ', 'test', 'local']) {
      await withEnv(value, async () => {
        const ds = makeDs();
        await ds.initialize();
        await ds.destroy();
      });
    }
  });

  it('scaffolds backends that use the fail-closed isProductionEnv() check', () => {
    const source = fs.readFileSync(new URL('../../packages/cli/lib/generate.mjs', import.meta.url), 'utf8');
    assert.ok(!source.includes("['production', 'prod'].includes("), 'no narrow NODE_ENV check is left in the templates');
    assert.ok(source.includes('const isProd = isProductionEnv();'));
  });
});

describe('resolveStaticSafePath', () => {
  it('rejects a dotfile requested through its Windows 8.3 short name', { skip: process.platform !== 'win32' }, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-short-name-'));
    tempDirs.push(root);
    fs.writeFileSync(path.join(root, '.env-production-secrets.txt'), 'SECRET=1');
    fs.writeFileSync(path.join(root, 'ok.txt'), 'ok');
    let shortName = null;
    try {
      const listing = execFileSync('cmd', ['/c', 'dir', '/x', root], { encoding: 'utf8' });
      const match = /(\S+~\d\S*)\s+\.env-production-secrets\.txt/i.exec(listing);
      shortName = match ? match[1] : null;
    } catch {
      shortName = null;
    }
    if (!shortName) {
      t.skip('8.3 short names are not generated on this volume');
      return;
    }
    assert.equal(resolveStaticSafePath(root, `/${shortName}`), null);
    assert.ok(resolveStaticSafePath(root, '/ok.txt'));
  });
});
