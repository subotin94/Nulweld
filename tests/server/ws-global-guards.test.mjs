import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';

import {
  AuthGuard,
  AuthModule,
  JwtService,
  createServer,
  defineController,
  defineGateway,
  defineModule,
  route,
} from '../../packages/server/index.js';

const SECRET = 'ws-global-guards-test-secret-0123456789abcdef';

function rawRequest(port, request, waitMs = 250) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    let buf = '';
    socket.on('data', (d) => (buf += d.toString('latin1')));
    socket.on('close', () => resolve(buf));
    socket.on('error', () => resolve(buf));
    socket.write(request);
    setTimeout(() => socket.destroy(), waitMs);
  });
}

function upgrade(port, path, extraHeaders = '') {
  const key = crypto.randomBytes(16).toString('base64');
  return rawRequest(
    port,
    `GET ${path} HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${extraHeaders}\r\n`,
  );
}

const statusLine = (response) => response.split('\r\n')[0];

async function startApp({ globalGuards }) {
  const connected = { feed: 0, open: 0, ticketed: 0 };
  const Api = defineController('/api', {
    setup() {
      return { x: route.get('/x', () => 'ok') };
    },
  });
  const Feed = defineGateway('/ws/feed', {
    heartbeatIntervalMs: 0,
    onConnect(client) {
      connected.feed++;
      client.send('private-feed-data');
    },
  });
  const Open = defineGateway('/ws/open', {
    heartbeatIntervalMs: 0,
    public: true,
    onConnect() {
      connected.open++;
    },
  });
  const Ticketed = defineGateway('/ws/ticketed', {
    heartbeatIntervalMs: 0,
    authenticate: (token) => (token === 'good-ticket' ? { id: 'u1' } : null),
    onConnect() {
      connected.ticketed++;
    },
  });
  const app = await createServer(
    defineModule({
      name: 'WsGuards',
      controllers: [Api],
      gateways: [Feed, Open, Ticketed],
      imports: [AuthModule.forRoot({ jwt: { secret: SECRET } })],
    }),
    { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
  );
  // Registered after createServer on purpose: global guards added late must still apply to upgrades.
  app.useGlobalGuards(...globalGuards);
  const info = await app.listen(0, '127.0.0.1');
  return { app, port: info.port, connected };
}

describe('WebSocket upgrades run global guards', () => {
  it('rejects an unauthenticated upgrade when a global AuthGuard is registered', async () => {
    const { app, port, connected } = await startApp({ globalGuards: [AuthGuard] });
    try {
      assert.match(statusLine(await rawRequest(port, 'GET /api/x HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')), / 401 /);
      const response = await upgrade(port, '/ws/feed');
      assert.match(statusLine(response), / 401 /);
      assert.ok(!response.includes('private-feed-data'), 'gateway data must not reach an unauthenticated client');
      assert.equal(connected.feed, 0);
    } finally {
      await app.close();
    }
  });

  it('accepts the upgrade once the global AuthGuard is satisfied', async () => {
    const { app, port, connected } = await startApp({ globalGuards: [AuthGuard] });
    try {
      const token = app.get(JwtService).sign({ sub: 'u1' });
      const response = await upgrade(port, '/ws/feed', `Authorization: Bearer ${token}\r\n`);
      assert.match(statusLine(response), / 101 /);
      assert.equal(connected.feed, 1);
    } finally {
      await app.close();
    }
  });

  it('lets `public: true` gateways through public-aware global guards', async () => {
    const { app, port, connected } = await startApp({ globalGuards: [AuthGuard] });
    try {
      assert.match(statusLine(await upgrade(port, '/ws/open')), / 101 /);
      assert.equal(connected.open, 1);
    } finally {
      await app.close();
    }
  });

  it('leaves handshake `authenticate` gateways working under a global AuthGuard, still failing closed', async () => {
    const { app, port, connected } = await startApp({ globalGuards: [AuthGuard] });
    try {
      assert.match(statusLine(await upgrade(port, '/ws/ticketed?token=good-ticket')), / 101 /);
      assert.equal(connected.ticketed, 1);
      // A bad ticket completes the handshake and is then closed with the auth close code: no onConnect.
      await upgrade(port, '/ws/ticketed?token=bad-ticket');
      await upgrade(port, '/ws/ticketed');
      assert.equal(connected.ticketed, 1);
    } finally {
      await app.close();
    }
  });

  it('applies non-public-aware global guards to every gateway, including public ones', async () => {
    const { app, port, connected } = await startApp({ globalGuards: [() => false] });
    try {
      for (const path of ['/ws/feed', '/ws/open', '/ws/ticketed?token=good-ticket']) {
        assert.match(statusLine(await upgrade(port, path)), / 403 /, path);
      }
      assert.deepEqual(connected, { feed: 0, open: 0, ticketed: 0 });
    } finally {
      await app.close();
    }
  });

  it('keeps gateways open when no global guard is registered', async () => {
    const { app, port, connected } = await startApp({ globalGuards: [] });
    try {
      assert.match(statusLine(await upgrade(port, '/ws/feed')), / 101 /);
      assert.equal(connected.feed, 1);
    } finally {
      await app.close();
    }
  });
});
