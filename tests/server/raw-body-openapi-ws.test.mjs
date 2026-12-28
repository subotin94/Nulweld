import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import {
  createServer,
  defineController,
  defineModule,
  defineGateway,
  route,
  OpenApiModule,
  generateOpenApiDocument,
  WS_OPCODES,
  computeWebSocketAccept,
  encodeWsFrame,
} from '../../packages/server/index.js';
import { s } from '../../packages/schema/index.js';

const SECRET = 'whsec_test';

describe('@nulweld/server � opt-in raw request body (HMAC)', () => {
  const sign = (buf) => crypto.createHmac('sha256', SECRET).update(buf).digest('hex');
  const HmacGuard = {
    canActivate(ctx) {
      if (!ctx.rawBody) return false;
      const given = Buffer.from(ctx.headers['x-signature'] || '', 'hex');
      const expected = Buffer.from(sign(ctx.rawBody), 'hex');
      return given.length === expected.length && crypto.timingSafeEqual(given, expected);
    },
  };
  const Hooks = defineController('/hooks', {
    setup() {
      return {
        signed: route.post('/signed', {
          rawBody: true,
          guards: [HmacGuard],
          handler: (ctx) => ({ len: ctx.rawBody.length, parsed: ctx.body, isBuffer: Buffer.isBuffer(ctx.rawBody) }),
        }),
        small: route.post('/small', { rawBody: { maxBytes: 8 }, handler: (ctx) => ({ n: ctx.rawBody.length }) }),
        plain: route.post('/plain', { handler: (ctx) => ({ raw: ctx.rawBody === undefined, body: ctx.body }) }),
      };
    },
  });

  it('exposes exact bytes to guards + handler, still parses JSON, and is off by default', async () => {
    const app = await createServer(defineModule({ name: 'RawApp', controllers: [Hooks] }));
    try {
      const body = '{"a":1,  "b":"�"}'; // whitespace/unicode must survive byte-exact
      const ok = await app.fetch('/hooks/signed', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-signature': sign(Buffer.from(body)) },
        body,
      });
      assert.equal(ok.status, 200);
      assert.deepEqual(await ok.json(), { len: Buffer.byteLength(body), parsed: { a: 1, b: '�' }, isBuffer: true });

      const bad = await app.fetch('/hooks/signed', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-signature': sign(Buffer.from('other')) },
        body,
      });
      assert.equal(bad.status, 403);

      const tooBig = await app.fetch('/hooks/small', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ x: 'y'.repeat(50) }) });
      assert.equal(tooBig.status, 413);

      const plain = await app.fetch('/hooks/plain', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"k":1}' });
      assert.deepEqual(await plain.json(), { raw: true, body: { k: 1 } });
    } finally {
      await app.close();
    }
  });
});

describe('@nulweld/server � OpenAPI 3.1 export', () => {
  const Body = s.object({ name: s.string(), qty: s.number().int() });
  const Orders = defineController('/orders', {
    name: 'OrdersController',
    tags: ['Orders'],
    setup() {
      return {
        create: route.post('/', { summary: 'Create order', status: 201, body: Body, response: s.object({ id: s.string() }), roles: ['admin'], handler: () => ({ id: '1' }) }),
        get: route.get('/:id', { summary: 'Get order', public: true, params: s.object({ id: s.string().uuid() }), query: s.object({ expand: s.string().optional() }), handler: () => ({}) }),
        hidden: route.get('/secret', { meta: { openapi: false }, handler: () => ({}) }),
      };
    },
  });

  it('generates paths, params, bodies, responses, security from route metadata + schema', async () => {
    const app = await createServer(defineModule({ name: 'OaApp', controllers: [Orders], imports: [OpenApiModule.forRoot({ info: { title: 'T', version: '9.9.9' } })] }));
    try {
      const res = await app.fetch('/openapi.json');
      assert.equal(res.status, 200);
      const doc = await res.json();
      assert.equal(doc.openapi, '3.1.0');
      assert.deepEqual(doc.info, { title: 'T', version: '9.9.9' });
      const create = doc.paths['/orders'].post;
      assert.equal(create.summary, 'Create order');
      assert.deepEqual(create.tags, ['Orders']);
      assert.equal(create.requestBody.content['application/json'].schema.properties.qty.type, 'integer');
      assert.ok(create.responses['201'].content['application/json'].schema.properties.id);
      assert.deepEqual(create.security, [{ bearerAuth: [] }]);
      assert.ok(doc.components.securitySchemes.bearerAuth);
      const get = doc.paths['/orders/{id}'].get;
      assert.deepEqual(get.parameters.find((p) => p.name === 'id'), { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } });
      assert.equal(get.parameters.find((p) => p.name === 'expand').in, 'query');
      assert.equal(get.security, undefined);
      assert.equal(doc.paths['/orders/secret'], undefined);
      assert.equal(doc.paths['/openapi.json'], undefined);
      assert.deepEqual(app.getOpenApiDocument({ info: { title: 'X' } }).info.title, 'X');
    } finally {
      await app.close();
    }
  });

  it('is not mounted unless opted in and honours a custom path / enabled:false', async () => {
    const plain = await createServer(defineModule({ name: 'A', controllers: [Orders] }));
    assert.equal((await plain.fetch('/openapi.json')).status, 404);
    await plain.close();
    const custom = await createServer(defineModule({ name: 'B', controllers: [Orders], imports: [OpenApiModule.forRoot({ path: '/docs/api.json' })] }));
    assert.equal((await custom.fetch('/docs/api.json')).status, 200);
    await custom.close();
    const off = await createServer(defineModule({ name: 'C', controllers: [Orders], imports: [OpenApiModule.forRoot({ enabled: false })] }));
    assert.equal((await off.fetch('/openapi.json')).status, 404);
    await off.close();
    assert.equal(generateOpenApiDocument([]).openapi, '3.1.0');
  });
});

function connectWs({ port, path }) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.createConnection({ port, host: '127.0.0.1' }, () => {
      const [p, headers = ''] = path.split('|');
      socket.write(`GET ${p} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${headers ? headers + '\r\n' : ''}\r\n`);
    });
    let buf = Buffer.alloc(0);
    let up = false;
    const frames = [];
    const waiters = [];
    const push = (f) => (waiters.length ? waiters.shift()(f) : frames.push(f));
    let raw = Buffer.alloc(0);
    const parseFrames = () => {
      while (raw.length >= 2) {
        const op = raw[0] & 0x0f;
        let len = raw[1] & 0x7f;
        let off = 2;
        if (len === 126) { if (raw.length < 4) return; len = raw.readUInt16BE(2); off = 4; }
        if (raw.length < off + len) return;
        const payload = raw.subarray(off, off + len);
        raw = raw.subarray(off + len);
        push({ opcode: op, text: op === WS_OPCODES.TEXT ? payload.toString('utf8') : null, closeCode: op === WS_OPCODES.CLOSE && payload.length >= 2 ? payload.readUInt16BE(0) : null, closeReason: op === WS_OPCODES.CLOSE ? payload.subarray(2).toString('utf8') : null });
      }
    };
    socket.on('data', (chunk) => {
      if (!up) {
        buf = Buffer.concat([buf, chunk]);
        const sep = buf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const head = buf.subarray(0, sep).toString();
        const rest = buf.subarray(sep + 4);
        up = true;
        const status = Number(head.split(' ')[1]);
        if (status !== 101) return resolve({ status, socket });
        assert.ok(head.includes(computeWebSocketAccept(key)));
        raw = Buffer.from(rest);
        resolve({
          status, socket,
          sendText: (t) => socket.write(encodeWsFrame(WS_OPCODES.TEXT, t, { mask: true })),
          next: (ms = 2000) => new Promise((res, rej) => {
            if (frames.length) return res(frames.shift());
            const tm = setTimeout(() => rej(new Error('timeout waiting for frame')), ms);
            waiters.push((f) => { clearTimeout(tm); res(f); });
          }),
        });
        parseFrames();
      } else {
        raw = Buffer.concat([raw, chunk]);
        parseFrames();
      }
    });
    socket.once('error', reject);
  });
}

describe('@nulweld/server � WebSocket handshake auth (Bearer or ?token=), custom close code, {event,data} routing', () => {
  const USERS = { good: { id: 'u1' }, other: { id: 'u2' } };
  const Gw = defineGateway('/ws/app', {
    heartbeatIntervalMs: 0,
    authenticate: (token) => USERS[token] || null,
    onConnect(client) { client.send({ event: 'ready', data: { user: client.user?.id ?? null } }); },
    events: {
      echo: (client, data) => data,
      whoami: (client) => ({ id: client.user?.id }),
      silent: () => undefined,
      boom: () => { throw new Error('x'); },
    },
  });

  it('accepts Bearer header and ?token=, rejects others with close 4001 + reason', async () => {
    const app = await createServer(defineModule({ name: 'WsApp2', gateways: [Gw] }));
    const info = await app.listen(0, '127.0.0.1');
    try {
      const viaHeader = await connectWs({ port: info.port, path: '/ws/app|Authorization: Bearer good' });
      assert.equal(viaHeader.status, 101);
      assert.deepEqual(JSON.parse((await viaHeader.next()).text), { event: 'ready', data: { user: 'u1' } });

      const viaQuery = await connectWs({ port: info.port, path: '/ws/app?token=other' });
      assert.equal(viaQuery.status, 101);
      assert.deepEqual(JSON.parse((await viaQuery.next()).text), { event: 'ready', data: { user: 'u2' } });

      for (const p of ['/ws/app', '/ws/app?token=nope', '/ws/app|Authorization: Bearer nope', '/ws/app|Authorization: Basic good']) {
        const bad = await connectWs({ port: info.port, path: p });
        assert.equal(bad.status, 101);
        const f = await bad.next();
        assert.equal(f.opcode, WS_OPCODES.CLOSE);
        assert.equal(f.closeCode, 4001);
        assert.equal(f.closeReason, 'Unauthorized');
        bad.socket.destroy();
      }

      // {event,data} routing
      viaHeader.sendText(JSON.stringify({ event: 'echo', data: { n: 1 } }));
      assert.deepEqual(JSON.parse((await viaHeader.next()).text), { event: 'echo', data: { n: 1 } });
      viaHeader.sendText(JSON.stringify({ event: 'whoami' }));
      assert.deepEqual(JSON.parse((await viaHeader.next()).text), { event: 'whoami', data: { id: 'u1' } });
      viaHeader.sendText(JSON.stringify({ event: 'nope', data: 1 }));
      assert.deepEqual(JSON.parse((await viaHeader.next()).text), { event: 'error', data: { message: 'Unknown event: nope' } });
      viaHeader.sendText(JSON.stringify({ event: 'constructor', data: 1 }));
      assert.match(JSON.parse((await viaHeader.next()).text).data.message, /Unknown event/);
      viaHeader.sendText('not json');
      assert.match(JSON.parse((await viaHeader.next()).text).data.message, /Invalid message/);
      viaHeader.sendText(JSON.stringify({ event: 'silent' }));
      viaHeader.sendText(JSON.stringify({ event: 'boom' }));
      viaHeader.sendText(JSON.stringify({ event: 'echo', data: 'after' }));
      assert.deepEqual(JSON.parse((await viaHeader.next()).text), { event: 'echo', data: 'after' });
      viaHeader.socket.destroy();
      viaQuery.socket.destroy();
    } finally {
      await app.close();
    }
  });

  it('supports custom auth close code/reason and token query param name', async () => {
    const G = defineGateway('/ws/c', { heartbeatIntervalMs: 0, authenticate: () => false, authCloseCode: 4003, authCloseReason: 'Nope', tokenQueryParam: 'access_token' });
    const app = await createServer(defineModule({ name: 'WsApp3', gateways: [G] }));
    const info = await app.listen(0, '127.0.0.1');
    try {
      const c = await connectWs({ port: info.port, path: '/ws/c?access_token=x' });
      const f = await c.next();
      assert.equal(f.closeCode, 4003);
      assert.equal(f.closeReason, 'Nope');
      c.socket.destroy();
    } finally {
      await app.close();
    }
  });
});
