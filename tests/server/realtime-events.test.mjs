import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import diagnostics_channel from 'node:diagnostics_channel';
import {
  EventBus,
  RequestContext,
  SchedulerModule,
  SchedulerService,
  WS_OPCODES,
  computeWebSocketAccept,
  createServer,
  defineController,
  defineGateway,
  defineModule,
  encodeWsFrame,
  getNextCronDate,
  inject,
  matchesCron,
  parseCronExpression,
  route,
  sse,
} from '../../packages/server/index.js';

/**
 * Minimal zero-dep RFC 6455 raw TCP client helper for verifying wire protocol compliance.
 */
function connectRawWs({ port, path = '/ws/orders', headers = {} }) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = computeWebSocketAccept(key);
    const socket = net.createConnection({ port, host: '127.0.0.1' }, () => {
      const extraHeaders = Object.entries(headers)
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join('');
      socket.write(
        `GET ${path} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${key}\r\n` +
          'Sec-WebSocket-Version: 13\r\n' +
          extraHeaders +
          '\r\n'
      );
    });

    let handshakeBuf = Buffer.alloc(0);
    let upgraded = false;
    let frameBuf = Buffer.alloc(0);
    const receivedFrames = [];
    const waiters = [];

    function parseServerFrames(chunk) {
      frameBuf = frameBuf.length === 0 ? chunk : Buffer.concat([frameBuf, chunk]);
      while (frameBuf.length >= 2) {
        const opcode = frameBuf[0] & 0x0f;
        let len = frameBuf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (frameBuf.length < 4) return;
          len = frameBuf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (frameBuf.length < 10) return;
          len = Number(frameBuf.readBigUInt64BE(2));
          offset = 10;
        }
        if (frameBuf.length < offset + len) return;
        const payload = frameBuf.subarray(offset, offset + len);
        frameBuf = frameBuf.subarray(offset + len);
        const frame = {
          opcode,
          payload,
          text: opcode === WS_OPCODES.TEXT ? payload.toString('utf8') : null,
          closeCode: opcode === WS_OPCODES.CLOSE && payload.length >= 2 ? payload.readUInt16BE(0) : null,
        };
        if (waiters.length > 0) {
          waiters.shift()(frame);
        } else {
          receivedFrames.push(frame);
        }
      }
    }

    socket.on('data', (chunk) => {
      if (!upgraded) {
        handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
        const sep = handshakeBuf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const headerText = handshakeBuf.subarray(0, sep).toString('utf8');
        const rest = handshakeBuf.subarray(sep + 4);
        const statusLine = headerText.split('\r\n', 1)[0];
        const statusCode = Number(statusLine.split(' ')[1]);
        upgraded = true;
        if (statusCode !== 101) {
          resolve({ statusCode, headerText, socket });
          return;
        }
        assert.ok(headerText.includes(`Sec-WebSocket-Accept: ${expectedAccept}`));
        if (rest.length > 0) parseServerFrames(rest);
        resolve({
          statusCode,
          socket,
          sendText: (text) => socket.write(encodeWsFrame(WS_OPCODES.TEXT, text, { mask: true })),
          sendRaw: (buf) => socket.write(buf),
          nextFrame: (timeoutMs = 2000) => {
            if (receivedFrames.length > 0) return Promise.resolve(receivedFrames.shift());
            return new Promise((res, rej) => {
              const t = setTimeout(() => rej(new Error('Timed out waiting for WS frame')), timeoutMs);
              waiters.push((f) => {
                clearTimeout(t);
                res(f);
              });
            });
          },
          close: () => {
            socket.write(encodeWsFrame(WS_OPCODES.CLOSE, Buffer.from([0x03, 0xe8]), { mask: true }));
            socket.end();
          },
        });
      } else {
        parseServerFrames(chunk);
      }
    });

    socket.once('error', reject);
  });
}

describe('@nulweld/server Realtime (SSE & RFC 6455 WebSockets), EventBus & Scheduler', () => {
  it('streams Server-Sent Events (SSE) with event formatting, heartbeats, and AbortSignal cleanup', async () => {
    let cleanedUp = false;
    const SseController = defineController('/events', {
      setup() {
        return {
          stream: route.get('/orders', ({ signal }) =>
            sse(
              async function* (streamSignal) {
                try {
                  yield { id: 1, event: 'order.created', data: { id: 'o1', total: 42 } };
                  yield { id: 2, event: 'order.shipped', data: 'line1\nline2' };
                  if (!streamSignal.aborted) {
                    yield 'plain-message';
                  }
                } finally {
                  cleanedUp = true;
                }
              },
              { signal, heartbeatMs: 0, retry: 3000 }
            )
          ),
        };
      },
    });

    const app = await createServer(defineModule({ name: 'SseApp', controllers: [SseController] }));
    try {
      const res = await app.fetch('/events/orders');
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
      assert.equal(res.headers.get('cache-control'), 'no-cache, no-transform');
      const body = await res.text();
      assert.match(body, /retry: 3000/);
      assert.match(body, /id: 1\nevent: order\.created\ndata: \{"id":"o1","total":42\}/);
      assert.match(body, /event: order\.shipped\ndata: line1\ndata: line2/);
      assert.match(body, /data: plain-message/);
      assert.equal(cleanedUp, true);
    } finally {
      await app.close();
    }
  });

  it('handles zero-dep RFC 6455 WebSocket gateways with guards, rooms, broadcast, fragmentation, ping/pong, and maxPayloadBytes', async () => {
    const wsEvents = [];
    const onWsDiag = (ev) => wsEvents.push(ev);
    diagnostics_channel.subscribe('nulweld:ws:message', onWsDiag);

    const WsAuthGuard = {
      canActivate(ctx) {
        if (ctx.query.token !== 'valid-ws-token') return false;
        ctx.user = { id: ctx.query.user || 'anon' };
        return true;
      },
    };

    const OrdersGateway = defineGateway('/ws/orders', {
      guards: [WsAuthGuard],
      maxPayloadBytes: 128,
      heartbeatIntervalMs: 0,
      onConnect(client) {
        client.send({ type: 'welcome', user: client.user.id });
      },
      onMessage(client, data, gw) {
        if (typeof data === 'string') {
          const msg = JSON.parse(data);
          if (msg.action === 'join') {
            client.join(msg.room);
            client.send({ type: 'joined', room: msg.room });
          } else if (msg.action === 'room-msg') {
            gw.to(msg.room).emit({ type: 'room-broadcast', text: msg.text, from: client.user.id });
          }
        }
      },
    });

    const app = await createServer(defineModule({ name: 'WsApp', gateways: [OrdersGateway] }));
    const info = await app.listen(0, '127.0.0.1');

    try {
      // 1. Unauthorized upgrade blocked with 403 BEFORE 101
      const denied = await connectRawWs({ port: info.port, path: '/ws/orders?token=bad' });
      assert.equal(denied.statusCode, 403);
      denied.socket.destroy();

      // 2. Two authorized clients connect, join room, broadcast
      const c1 = await connectRawWs({ port: info.port, path: '/ws/orders?token=valid-ws-token&user=alice' });
      const c2 = await connectRawWs({ port: info.port, path: '/ws/orders?token=valid-ws-token&user=bob' });
      assert.equal(c1.statusCode, 101);
      assert.equal(c2.statusCode, 101);

      assert.deepEqual(JSON.parse((await c1.nextFrame()).text), { type: 'welcome', user: 'alice' });
      assert.deepEqual(JSON.parse((await c2.nextFrame()).text), { type: 'welcome', user: 'bob' });

      c1.sendText(JSON.stringify({ action: 'join', room: 'vip' }));
      c2.sendText(JSON.stringify({ action: 'join', room: 'vip' }));
      assert.equal(JSON.parse((await c1.nextFrame()).text).type, 'joined');
      assert.equal(JSON.parse((await c2.nextFrame()).text).type, 'joined');

      // 3. Fragmented text frame (fin=false + continuation fin=true)
      const fragMsg = JSON.stringify({ action: 'room-msg', room: 'vip', text: 'fragmented-hello' });
      const mid = Math.floor(fragMsg.length / 2);
      c1.sendRaw(encodeWsFrame(WS_OPCODES.TEXT, fragMsg.slice(0, mid), { fin: false, mask: true }));
      c1.sendRaw(encodeWsFrame(WS_OPCODES.CONTINUATION, fragMsg.slice(mid), { fin: true, mask: true }));

      const recv1 = JSON.parse((await c1.nextFrame()).text);
      const recv2 = JSON.parse((await c2.nextFrame()).text);
      assert.equal(recv1.text, 'fragmented-hello');
      assert.equal(recv2.text, 'fragmented-hello');
      assert.equal(recv2.from, 'alice');

      // 4. Ping -> automatic Pong reply
      c1.sendRaw(encodeWsFrame(WS_OPCODES.PING, 'hi-ping', { mask: true }));
      const pong = await c1.nextFrame();
      assert.equal(pong.opcode, WS_OPCODES.PONG);
      assert.equal(pong.payload.toString('utf8'), 'hi-ping');

      // 5. Oversized payload (> 128 bytes) closed with 1009 Message Too Big
      c2.sendText('x'.repeat(256));
      const tooBigClose = await c2.nextFrame();
      assert.equal(tooBigClose.opcode, WS_OPCODES.CLOSE);
      assert.equal(tooBigClose.closeCode, 1009);

      // 6. Unmasked client frame rejected with 1002 Protocol Error
      const c3 = await connectRawWs({ port: info.port, path: '/ws/orders?token=valid-ws-token&user=eve' });
      await c3.nextFrame(); // welcome
      c3.sendRaw(encodeWsFrame(WS_OPCODES.TEXT, 'unmasked!', { mask: false }));
      const protoErr = await c3.nextFrame();
      assert.equal(protoErr.opcode, WS_OPCODES.CLOSE);
      assert.equal(protoErr.closeCode, 1002);

      assert.ok(wsEvents.length >= 3);
      c1.close();
      c2.socket.destroy();
      c3.socket.destroy();
    } finally {
      diagnostics_channel.unsubscribe('nulweld:ws:message', onWsDiag);
      await app.close();
    }
  });

  it('prevents WS post-close buffer growth on 1009/1002 and preserves pipelined head-before-data frame order during async onConnect', async () => {
    const receivedOrder = [];
    let releaseConnect;
    let capturedClient = null;

    const AsyncConnectGateway = defineGateway('/ws/ordered', {
      maxPayloadBytes: 16,
      heartbeatIntervalMs: 0,
      async onConnect(client) {
        capturedClient = client;
        await new Promise((resolve) => {
          releaseConnect = resolve;
        });
      },
      onMessage(_client, data) {
        receivedOrder.push(data);
      },
    });

    const app = await createServer(defineModule({ name: 'WsOrderApp', gateways: [AsyncConnectGateway] }));
    const info = await app.listen(0, '127.0.0.1');

    try {
      // 1. Pipelined FIRST frame inside upgrade `head` + SECOND frame arriving while async onConnect awaits
      const key = crypto.randomBytes(16).toString('base64');
      const firstFrame = encodeWsFrame(WS_OPCODES.TEXT, 'FIRST', { mask: true });
      const secondFrame = encodeWsFrame(WS_OPCODES.TEXT, 'SECOND', { mask: true });

      const sock = net.createConnection({ port: info.port, host: '127.0.0.1' }, () => {
        const upgradeReq = Buffer.from(
          `GET /ws/ordered HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${info.port}\r\n` +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Key: ${key}\r\n` +
            'Sec-WebSocket-Version: 13\r\n\r\n',
          'utf8'
        );
        // Send upgrade headers + FIRST frame together so FIRST lands in `head`
        sock.write(Buffer.concat([upgradeReq, firstFrame]));
      });

      await new Promise((resolve) => {
        sock.once('data', () => resolve()); // 101 Switching Protocols received
      });
      // Send SECOND frame BEFORE onConnect resolves
      sock.write(secondFrame);
      await new Promise((r) => setTimeout(r, 20));
      releaseConnect();
      await new Promise((r) => setTimeout(r, 30));

      assert.deepEqual(receivedOrder, ['FIRST', 'SECOND']);

      // 2. Oversized payload (> 16B) clears internal _recvBuf and ignores post-close chunks
      assert.ok(capturedClient);
      sock.write(encodeWsFrame(WS_OPCODES.TEXT, 'x'.repeat(64), { mask: true }));
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(capturedClient.readyState, 3);
      assert.equal(capturedClient._recvBuf.length, 0);

      // Direct post-close _onData call must NOT grow _recvBuf
      capturedClient._onData(Buffer.alloc(1024, 0x41), () => {}, () => {});
      assert.equal(capturedClient._recvBuf.length, 0);

      sock.destroy();
    } finally {
      await app.close();
    }
  });

  it('preserves AsyncLocalStorage RequestContext across EventBus emit() and emitAsync() listeners', async () => {
    const observed = [];

    class OrderControllerService {
      bus = inject(EventBus);
      reqCtx = inject(RequestContext);

      onModuleInit() {
        this.bus.on('order.placed', async (payload) => {
          await new Promise((r) => setTimeout(r, 10));
          observed.push({ id: payload.id, requestId: this.reqCtx.requestId });
        });
      }

      async place(id) {
        await this.bus.emitAsync('order.placed', { id });
        return { placed: id, requestId: this.reqCtx.requestId };
      }
    }

    const EvController = defineController('/ev', {
      setup() {
        const svc = inject(OrderControllerService);
        return {
          place: route.post('/:id', ({ params }) => svc.place(params.id)),
        };
      },
    });

    const app = await createServer(
      defineModule({ name: 'EvApp', controllers: [EvController], providers: [OrderControllerService] })
    );
    try {
      await Promise.all([
        app.fetch('/ev/1', { method: 'POST', headers: { 'x-request-id': 'ctx-one' } }),
        app.fetch('/ev/2', { method: 'POST', headers: { 'x-request-id': 'ctx-two' } }),
      ]);
      const byId = Object.fromEntries(observed.map((o) => [o.id, o.requestId]));
      assert.equal(byId['1'], 'ctx-one');
      assert.equal(byId['2'], 'ctx-two');
    } finally {
      await app.close();
    }
  });

  it('parses 5-field cron expressions, prevents overlapping runs, and aborts jobs on shutdown via SchedulerModule', async () => {
    // 1. 5-field cron parser & next date checks
    const every5 = parseCronExpression('*/5 9-17 * * 1-5');
    assert.equal(matchesCron(every5, new Date(2026, 0, 5, 10, 15)), true); // Mon Jan 5 2026 10:15
    assert.equal(matchesCron(every5, new Date(2026, 0, 5, 10, 16)), false);
    assert.equal(matchesCron(every5, new Date(2026, 0, 4, 10, 15)), false); // Sun Jan 4 2026
    const next = getNextCronDate('30 14 * * *', new Date(2026, 0, 5, 14, 0));
    assert.equal(next?.getHours(), 14);
    assert.equal(next?.getMinutes(), 30);
    assert.throws(() => parseCronExpression('* * *'), /expected 5 fields/);

    // 2. Non-overlap & AbortSignal cancellation on shutdown
    let releaseSlowJob;
    let abortedOnShutdown = false;

    const app = await createServer(
      defineModule({
        name: 'SchedApp',
        imports: [
          SchedulerModule.forRoot({
            jobs: [
              {
                name: 'slow-sync',
                intervalMs: 60_000,
                allowOverlap: false,
                handler: (signal) =>
                  new Promise((resolve) => {
                    signal.addEventListener('abort', () => {
                      abortedOnShutdown = true;
                      resolve('aborted');
                    });
                    releaseSlowJob = () => resolve('done');
                  }),
              },
            ],
          }),
        ],
      })
    );

    const scheduler = app.get(SchedulerService);
    const firstRun = scheduler.trigger('slow-sync');
    // Second concurrent trigger must skip due to allowOverlap: false
    const secondRun = await scheduler.trigger('slow-sync');
    assert.equal(secondRun.ran, false);
    assert.equal(secondRun.skipped, true);

    const jobsBeforeClose = scheduler.listJobs();
    assert.equal(jobsBeforeClose[0].skippedOverlaps, 1);

    // Shutdown aborts active job via AbortSignal
    await app.close('SIGTERM');
    await firstRun;
    assert.equal(abortedOnShutdown, true);
    assert.ok(typeof releaseSlowJob === 'function');
  });
});
