import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createAppModule,
  createFullstackApp,
  isProductionPosture,
  resolveJwtSecret,
} from '../../apps/erp-api/app.module.ts';
import { UserEntity, OrderEntity, VIEWER_PERMISSIONS } from '../../apps/erp-api/entities.ts';
import { parsePort } from '../../apps/erp-api/main.ts';
import {
  MAX_SSE_SUBSCRIBERS_PER_USER,
  MAX_TICKETS_PER_USER,
  MAX_WS_CLIENTS,
  MAX_WS_CLIENTS_PER_USER,
  ORDER_CHANGED_EVENT,
  OrdersRealtimeHub,
} from '../../apps/erp-api/orders.gateway.ts';
import { DEMO_CREDENTIALS, seedDemoDatabase } from '../../apps/erp-api/seed.ts';
import { DataSource, eq } from '../../packages/orm/index.js';
import {
  JwtService,
  PasswordService,
  computeWebSocketAccept,
  createServer,
  encodeWsFrame,
  WS_OPCODES,
} from '../../packages/server/index.js';
import { compileTsx } from '../../packages/cli/tsx-compiler.mjs';
import { compileScss } from '../../packages/cli/scss-compiler.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

/**
 * Minimal zero-dependency RFC 6455 WebSocket client over `node:net` for E2E verification.
 */
async function connectRawWebSocket({ host, port, pathWithQuery, headers = {} }) {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString('base64');
    const expectedAccept = computeWebSocketAccept(wsKey);
    const socket = net.connect({ host, port });
    let headerBuf = Buffer.alloc(0);
    let upgraded = false;
    let recvBuf = Buffer.alloc(0);
    const messages = [];
    const waiters = [];
    let closeInfo = null;
    const closeWaiters = [];

    const notifyClosed = (info) => {
      if (closeInfo !== null) return;
      closeInfo = info;
      while (closeWaiters.length > 0) {
        const w = closeWaiters.shift();
        w.resolve(closeInfo);
      }
    };

    const flushWaiters = () => {
      while (waiters.length > 0 && messages.length > 0) {
        const w = waiters.shift();
        w.resolve(messages.shift());
      }
    };

    const parseFrames = () => {
      while (recvBuf.length >= 2) {
        const b0 = recvBuf[0];
        const b1 = recvBuf[1];
        const opcode = b0 & 0x0f;
        let payloadLen = b1 & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (recvBuf.length < 4) return;
          payloadLen = recvBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (recvBuf.length < 10) return;
          payloadLen = Number(recvBuf.readBigUInt64BE(2));
          offset = 10;
        }
        if (recvBuf.length < offset + payloadLen) return;
        const payload = recvBuf.subarray(offset, offset + payloadLen);
        recvBuf = recvBuf.subarray(offset + payloadLen);

        if (opcode === WS_OPCODES.TEXT) {
          const text = payload.toString('utf8');
          try {
            messages.push(JSON.parse(text));
          } catch {
            messages.push(text);
          }
          flushWaiters();
        } else if (opcode === WS_OPCODES.PING) {
          socket.write(encodeWsFrame(WS_OPCODES.PONG, payload, { mask: true }));
        } else if (opcode === WS_OPCODES.CLOSE) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
          notifyClosed({ code, reason });
        }
      }
    };

    socket.once('close', () => {
      notifyClosed({ code: 1006, reason: '' });
    });

    socket.once('error', (err) => {
      if (!upgraded) reject(err);
    });

    socket.once('connect', () => {
      const extraHeaders = Object.entries(headers)
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join('');
      socket.write(
        `GET ${pathWithQuery} HTTP/1.1\r\n` +
          `Host: ${host}:${port}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${wsKey}\r\n` +
          `Sec-WebSocket-Version: 13\r\n` +
          extraHeaders +
          '\r\n'
      );
    });

    socket.on('data', (chunk) => {
      if (!upgraded) {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const idx = headerBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const rawHead = headerBuf.subarray(0, idx).toString('utf8');
        const remainder = headerBuf.subarray(idx + 4);
        const statusLine = rawHead.split('\r\n')[0] || '';
        const statusMatch = /^HTTP\/1\.1\s+(\d+)/.exec(statusLine);
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0;

        if (statusCode !== 101) {
          socket.destroy();
          resolve({ upgraded: false, statusCode, rawHead });
          return;
        }

        const acceptMatch = /sec-websocket-accept:\s*([^\r\n]+)/i.exec(rawHead);
        if (!acceptMatch || acceptMatch[1].trim() !== expectedAccept) {
          socket.destroy();
          reject(new Error('Invalid Sec-WebSocket-Accept header'));
          return;
        }

        upgraded = true;
        if (remainder.length > 0) {
          recvBuf = Buffer.concat([recvBuf, remainder]);
          parseFrames();
        }

        resolve({
          upgraded: true,
          statusCode: 101,
          sendJson(obj) {
            socket.write(encodeWsFrame(WS_OPCODES.TEXT, JSON.stringify(obj), { mask: true }));
          },
          nextMessage(timeoutMs = 3000) {
            if (messages.length > 0) {
              return Promise.resolve(messages.shift());
            }
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                const idxW = waiters.indexOf(entry);
                if (idxW !== -1) waiters.splice(idxW, 1);
                rej(new Error(`Timed out waiting for WS message after ${timeoutMs}ms`));
              }, timeoutMs);
              const entry = {
                resolve: (msg) => {
                  clearTimeout(timer);
                  res(msg);
                },
              };
              waiters.push(entry);
            });
          },
          waitForClose(timeoutMs = 3000) {
            if (closeInfo !== null) {
              return Promise.resolve(closeInfo);
            }
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                const idxC = closeWaiters.indexOf(entry);
                if (idxC !== -1) closeWaiters.splice(idxC, 1);
                rej(new Error(`Timed out waiting for WS close after ${timeoutMs}ms`));
              }, timeoutMs);
              const entry = {
                resolve: (info) => {
                  clearTimeout(timer);
                  res(info);
                },
              };
              closeWaiters.push(entry);
            });
          },
          close() {
            if (!socket.destroyed) {
              try {
                socket.write(encodeWsFrame(WS_OPCODES.CLOSE, Buffer.alloc(0), { mask: true }));
              } catch {
                // ignore
              }
              socket.end();
              socket.destroy();
            }
          },
        });
      } else {
        recvBuf = Buffer.concat([recvBuf, chunk]);
        parseFrames();
      }
    });
  });
}

async function loginToken(app, email, password) {
  const res = await app.fetch('/api/auth/login', {
    method: 'POST',
    json: { email, password },
  });
  assert.equal(res.status, 200, `Login for ${email} should succeed`);
  const body = await res.json();
  assert.ok(body.accessToken, 'Login response must include accessToken');
  assert.equal(body.user.passwordHash, undefined, 'Login response must NEVER expose passwordHash');
  return body;
}

test('demo-fullstack: idempotent seeding, Auth & RBAC enforcement (401 & 403)', async () => {
  const auditEvents = [];
  const { app, dataSource, seedResult } = await createFullstackApp({
    database: ':memory:',
    logger: { level: 'silent' },
    onAudit: (entry) => auditEvents.push(entry),
  });

  try {
    assert.ok(seedResult);
    assert.equal(seedResult.usersCreated, 2);
    assert.equal(seedResult.customersCreated, 3);
    assert.equal(seedResult.ordersCreated, 3);

    // Re-running seed must be 100% idempotent
    const secondSeed = await seedDemoDatabase(dataSource, app.get(PasswordService));
    assert.equal(secondSeed.usersCreated, 0);
    assert.equal(secondSeed.customersCreated, 0);
    assert.equal(secondSeed.ordersCreated, 0);
    assert.equal(secondSeed.totalUsers, 2);
    assert.equal(secondSeed.totalCustomers, 3);
    assert.equal(secondSeed.totalOrders, 3);

    // 401 Unauthenticated checks across API, realtime, and Admin
    for (const url of ['/api/auth/me', '/api/orders', '/api/customers', '/api/orders/stream', '/admin/api/meta']) {
      const unauth = await app.fetch(url);
      assert.equal(unauth.status, 401, `Unauthenticated GET ${url} must return 401`);
    }

    // Wrong password returns 401
    const badLogin = await app.fetch('/api/auth/login', {
      method: 'POST',
      json: { email: DEMO_CREDENTIALS.admin.email, password: 'WrongPassword!' },
    });
    assert.equal(badLogin.status, 401);

    // Admin & Viewer login
    const adminAuth = await loginToken(app, DEMO_CREDENTIALS.admin.email, DEMO_CREDENTIALS.admin.password);
    const viewerAuth = await loginToken(app, DEMO_CREDENTIALS.viewer.email, DEMO_CREDENTIALS.viewer.password);

    assert.equal(adminAuth.user.role, 'ADMIN');
    assert.equal(viewerAuth.user.role, 'VIEWER');

    // GET /api/auth/me returns profile without passwordHash
    const meRes = await app.fetch('/api/auth/me', {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` },
    });
    assert.equal(meRes.status, 200);
    const me = await meRes.json();
    assert.equal(me.email, DEMO_CREDENTIALS.admin.email);
    assert.equal('passwordHash' in me, false);

    // Viewer can read orders & customers
    const viewerOrdersRes = await app.fetch('/api/orders', {
      headers: { Authorization: `Bearer ${viewerAuth.accessToken}` },
    });
    assert.equal(viewerOrdersRes.status, 200);
    const viewerOrders = await viewerOrdersRes.json();
    assert.equal(viewerOrders.items.length, 3);
    const existingOrder = viewerOrders.items[0];

    const viewerCustomersRes = await app.fetch('/api/customers', {
      headers: { Authorization: `Bearer ${viewerAuth.accessToken}` },
    });
    assert.equal(viewerCustomersRes.status, 200);
    const viewerCustomers = await viewerCustomersRes.json();
    assert.equal(viewerCustomers.items.length, 3);
    const firstCustomer = viewerCustomers.items[0];

    // Viewer receives 403 Forbidden on write/delete/confirm API endpoints
    const viewerCreateOrder = await app.fetch('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${viewerAuth.accessToken}` },
      json: {
        orderNumber: 'ORD-FORBIDDEN-1',
        customerId: firstCustomer.id,
        currency: 'EUR',
        items: [{ sku: 'X-1', description: 'Blocked item', quantity: 1, unitPrice: 100 }],
      },
    });
    assert.equal(viewerCreateOrder.status, 403);

    const viewerDeleteOrder = await app.fetch(`/api/orders/${existingOrder.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${viewerAuth.accessToken}` },
    });
    assert.equal(viewerDeleteOrder.status, 403);

    const viewerConfirmOrder = await app.fetch(`/api/orders/${existingOrder.id}/confirm`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${viewerAuth.accessToken}` },
      json: { version: existingOrder.version },
    });
    assert.equal(viewerConfirmOrder.status, 403);

    // Viewer receives 403 Forbidden on Admin Panel write actions & custom confirm-order action
    const viewerAdminCreate = await app.fetch('/admin/api/resources/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${viewerAuth.accessToken}` },
      json: { orderNumber: 'ORD-ADMIN-FORBIDDEN', customerId: firstCustomer.id, status: 'draft', totalAmount: '10.00' },
    });
    assert.equal(viewerAdminCreate.status, 403);

    const viewerAdminDelete = await app.fetch(`/admin/api/resources/orders/${existingOrder.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${viewerAuth.accessToken}` },
    });
    assert.equal(viewerAdminDelete.status, 403);

    const viewerAdminAction = await app.fetch('/admin/api/resources/orders/actions/confirm-order', {
      method: 'POST',
      headers: { Authorization: `Bearer ${viewerAuth.accessToken}` },
      json: { id: existingOrder.id },
    });
    assert.equal(viewerAdminAction.status, 403);
    assert.equal(auditEvents.length, 0);
  } finally {
    await app.close();
  }
});

test('demo-fullstack: full Order lifecycle (create -> relations -> confirm -> 409 lock -> soft-delete -> restore)', async () => {
  const { app } = await createFullstackApp({
    database: ':memory:',
    logger: { level: 'silent' },
  });

  try {
    const admin = await loginToken(app, DEMO_CREDENTIALS.admin.email, DEMO_CREDENTIALS.admin.password);
    const authHeaders = { Authorization: `Bearer ${admin.accessToken}` };

    const customersRes = await app.fetch('/api/customers', { headers: authHeaders });
    const { items: customers } = await customersRes.json();
    const customer = customers[0];
    assert.ok(customer?.id);

    // 1. Create order with 2 line items
    const createRes = await app.fetch('/api/orders', {
      method: 'POST',
      headers: authHeaders,
      json: {
        orderNumber: 'ORD-2026-9001',
        customerId: customer.id,
        currency: 'EUR',
        notes: 'E2E lifecycle test order',
        items: [
          { sku: 'TEST-SKU-1', description: 'Servo Drive Unit', quantity: 2, unitPrice: 450 },
          { sku: 'TEST-SKU-2', description: 'Shielded Cable 5m', quantity: 3, unitPrice: 50 },
        ],
      },
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.orderNumber, 'ORD-2026-9001');
    assert.equal(created.status, 'draft');
    assert.equal(created.version, 1);
    assert.equal(created.totalAmount, '1050.00');
    assert.equal(created.customer?.id, customer.id);
    assert.equal(created.items?.length, 2);

    // 2. List includes order with hydrated customer & items relations
    const listRes = await app.fetch('/api/orders', { headers: authHeaders });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    const found = listBody.items.find((o) => o.id === created.id);
    assert.ok(found, 'Created order must appear in GET /api/orders');
    assert.equal(found.customer?.company, customer.company);
    assert.equal(found.items?.length, 2);

    // 3. Confirm order with matching version 1 -> bumps to version 2
    const confirmRes = await app.fetch(`/api/orders/${created.id}/confirm`, {
      method: 'POST',
      headers: authHeaders,
      json: { version: 1 },
    });
    assert.equal(confirmRes.status, 200);
    const confirmed = await confirmRes.json();
    assert.equal(confirmed.status, 'confirmed');
    assert.equal(confirmed.version, 2);

    // 4. Stale optimistic lock version -> 409 Conflict
    const staleRes = await app.fetch(`/api/orders/${created.id}/confirm`, {
      method: 'POST',
      headers: authHeaders,
      json: { version: 1 },
    });
    assert.equal(staleRes.status, 409);
    const staleBody = await staleRes.json();
    assert.equal(staleBody.status, 409);

    // 5. Soft-delete removes from default queries, keeps in withDeleted=true
    const delRes = await app.fetch(`/api/orders/${created.id}`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(delRes.status, 200);
    const delBody = await delRes.json();
    assert.equal(delBody.deleted, true);
    assert.equal(delBody.soft, true);

    const missingRes = await app.fetch(`/api/orders/${created.id}`, { headers: authHeaders });
    assert.equal(missingRes.status, 404);

    const withDeletedRes = await app.fetch('/api/orders?withDeleted=true', { headers: authHeaders });
    const withDeletedBody = await withDeletedRes.json();
    const trashed = withDeletedBody.items.find((o) => o.id === created.id);
    assert.ok(trashed, 'Soft-deleted order must appear when withDeleted=true');
    assert.ok(trashed.deletedAt, 'Soft-deleted order must have deletedAt timestamp');

    // 6. Restore brings order back to active listings
    const restoreRes = await app.fetch(`/api/orders/${created.id}/restore`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(restoreRes.status, 200);
    const restored = await restoreRes.json();
    assert.equal(restored.id, created.id);
    assert.equal(restored.deletedAt, null);

    const restoredGet = await app.fetch(`/api/orders/${created.id}`, { headers: authHeaders });
    assert.equal(restoredGet.status, 200);
  } finally {
    await app.close();
  }
});

test('demo-fullstack: live WebSocket (/ws/orders) & SSE (/api/orders/stream) broadcasts on order changes', async () => {
  const { app, dataSource } = await createFullstackApp({
    database: ':memory:',
    logger: { level: 'silent' },
  });

  const info = await app.listen({ port: 0, host: '127.0.0.1' });
  const baseUrl = `http://127.0.0.1:${info.port}`;
  let wsClient = null;
  const sseAbort = new AbortController();

  try {
    const admin = await loginToken(app, DEMO_CREDENTIALS.admin.email, DEMO_CREDENTIALS.admin.password);
    const authHeaders = { Authorization: `Bearer ${admin.accessToken}` };

    // Unauthenticated WS upgrade is rejected with 401
    const unauthWs = await connectRawWebSocket({
      host: '127.0.0.1',
      port: info.port,
      pathWithQuery: '/ws/orders',
    });
    assert.equal(unauthWs.upgraded, false);
    assert.equal(unauthWs.statusCode, 401);

    // Raw ?token=<jwt> in URLs MUST be rejected with 401 on BOTH SSE and WebSocket
    const rawTokenSse = await fetch(`${baseUrl}/api/orders/stream?token=${encodeURIComponent(admin.accessToken)}`);
    assert.equal(rawTokenSse.status, 401);
    const rawTokenWs = await connectRawWebSocket({
      host: '127.0.0.1',
      port: info.port,
      pathWithQuery: `/ws/orders?token=${encodeURIComponent(admin.accessToken)}`,
    });
    assert.equal(rawTokenWs.upgraded, false);
    assert.equal(rawTokenWs.statusCode, 401);

    // Untrusted Origin header on WS upgrade MUST be rejected with 403 Forbidden (CSWSH protection)
    const ticketForOriginRes = await fetch(`${baseUrl}/api/orders/realtime-ticket`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(ticketForOriginRes.status, 200);
    const { ticket: originTicket } = await ticketForOriginRes.json();

    const evilOriginWs = await connectRawWebSocket({
      host: '127.0.0.1',
      port: info.port,
      pathWithQuery: `/ws/orders?ticket=${encodeURIComponent(originTicket)}`,
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(evilOriginWs.upgraded, false);
    assert.equal(evilOriginWs.statusCode, 403);

    const nullOriginWs = await connectRawWebSocket({
      host: '127.0.0.1',
      port: info.port,
      pathWithQuery: `/ws/orders?ticket=${encodeURIComponent(originTicket)}`,
      headers: { Origin: 'null' },
    });
    assert.equal(nullOriginWs.upgraded, false);
    assert.equal(nullOriginWs.statusCode, 403);

    // Active DB user without `orders.read` permission must get 403 on BOTH SSE and WebSocket (and ticket endpoint)
    const passwordService = app.get(PasswordService);
    const guestUser = await dataSource.getRepository(UserEntity).insert({
      email: 'guest@nulweld.dev',
      fullName: 'Guest User',
      role: 'VIEWER',
      permissions: [],
      passwordHash: await passwordService.hash('GuestPass123!'),
      active: true,
    });
    const jwtService = app.get(JwtService);
    const noPermToken = jwtService.sign({
      sub: guestUser.id,
      email: guestUser.email,
      fullName: guestUser.fullName,
      role: guestUser.role,
      permissions: [],
    });

    const noPermTicketRes = await fetch(`${baseUrl}/api/orders/realtime-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${noPermToken}` },
    });
    assert.equal(noPermTicketRes.status, 403);

    const noPermSseHeader = await fetch(`${baseUrl}/api/orders/stream`, {
      headers: { Authorization: `Bearer ${noPermToken}` },
    });
    assert.equal(noPermSseHeader.status, 403);

    const noPermWs = await connectRawWebSocket({
      host: '127.0.0.1',
      port: info.port,
      pathWithQuery: '/ws/orders',
      headers: { Authorization: `Bearer ${noPermToken}` },
    });
    assert.equal(noPermWs.upgraded, false);
    assert.equal(noPermWs.statusCode, 403);

    // 1. Issue a single-use realtime ticket and connect authenticated WebSocket client to /ws/orders
    const wsTicketRes = await fetch(`${baseUrl}/api/orders/realtime-ticket`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(wsTicketRes.status, 200);
    const { ticket: wsTicket } = await wsTicketRes.json();
    assert.ok(wsTicket && wsTicket.length >= 20);

    wsClient = await connectRawWebSocket({
      host: '127.0.0.1',
      port: info.port,
      pathWithQuery: `/ws/orders?ticket=${encodeURIComponent(wsTicket)}`,
      headers: { Origin: baseUrl },
    });
    assert.equal(wsClient.upgraded, true);
    const welcome = await wsClient.nextMessage(3000);
    assert.equal(welcome.type, 'connected');
    assert.equal(welcome.room, 'orders');
    assert.equal(welcome.user, undefined, 'Welcome frame must not broadcast user email PII');

    // Replaying the same single-use ticket MUST fail with 401
    const replayWs = await connectRawWebSocket({
      host: '127.0.0.1',
      port: info.port,
      pathWithQuery: `/ws/orders?ticket=${encodeURIComponent(wsTicket)}`,
    });
    assert.equal(replayWs.upgraded, false);
    assert.equal(replayWs.statusCode, 401);

    // Disallowed WS room subscription is rejected; allowlisted 'orders' room succeeds
    wsClient.sendJson({ type: 'subscribe', room: 'unlisted-secret-room' });
    const badRoomMsg = await wsClient.nextMessage(3000);
    assert.equal(badRoomMsg.type, 'error');
    assert.equal(badRoomMsg.code, 'INVALID_ROOM');

    wsClient.sendJson({ type: 'subscribe', room: 'orders' });
    const okRoomMsg = await wsClient.nextMessage(3000);
    assert.equal(okRoomMsg.type, 'subscribed');
    assert.equal(okRoomMsg.room, 'orders');

    // 2. Connect authenticated SSE client to /api/orders/stream (via single-use ticket)
    const sseTicketRes = await fetch(`${baseUrl}/api/orders/realtime-ticket`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(sseTicketRes.status, 200);
    const { ticket: sseTicket } = await sseTicketRes.json();

    const sseRes = await fetch(`${baseUrl}/api/orders/stream?ticket=${encodeURIComponent(sseTicket)}`, {
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/i);
    assert.ok(sseRes.body);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();

    const readSseUntil = async (needle, timeoutMs = 3000) => {
      let buffer = '';
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const chunkPromise = reader.read();
        const timeoutPromise = new Promise((_, rej) =>
          setTimeout(() => rej(new Error(`Timed out waiting for SSE "${needle}"`)), Math.max(50, deadline - Date.now()))
        );
        const { done, value } = await Promise.race([chunkPromise, timeoutPromise]);
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.includes(needle)) return buffer;
      }
      throw new Error(`SSE stream did not emit "${needle}". Received:\n${buffer}`);
    };

    const initialSse = await readSseUntil('event: connected');
    assert.match(initialSse, /event: connected/);

    // 3. Pick a draft order and confirm it over HTTP -> verify BOTH WS and SSE receive minimized (PII-free) live broadcast
    const ordersListRes = await fetch(`${baseUrl}/api/orders`, { headers: authHeaders });
    const ordersList = await ordersListRes.json();
    const draftOrder = ordersList.items.find((o) => o.status === 'draft');
    assert.ok(draftOrder, 'Seeded database must contain a draft order');

    const confirmRes = await fetch(`${baseUrl}/api/orders/${draftOrder.id}/confirm`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: draftOrder.version }),
    });
    assert.equal(confirmRes.status, 200);

    const wsEvent = await wsClient.nextMessage(3000);
    assert.equal(wsEvent.type, 'order.confirmed');
    assert.equal(wsEvent.orderId, draftOrder.id);
    assert.equal(wsEvent.status, 'confirmed');
    assert.equal(wsEvent.version, draftOrder.version + 1);
    assert.equal(wsEvent.actor, undefined, 'Broadcast must not leak actor email PII');
    assert.equal(wsEvent.order, undefined, 'Broadcast must not embed full customer/order PII');

    const ssePayload = await readSseUntil('event: order.confirmed');
    assert.match(ssePayload, /event: order\.confirmed/);
    assert.ok(ssePayload.includes(draftOrder.id));
    assert.equal(ssePayload.includes(DEMO_CREDENTIALS.admin.email), false, 'SSE broadcast must not leak actor email');

    await reader.cancel().catch(() => {});
  } finally {
    sseAbort.abort();
    if (wsClient) wsClient.close();
    await app.close();
  }
});

test('demo-fullstack: DevTools portal & manifest, Admin Panel RBAC/no passwordHash leak/custom action/audit, Health & web compilation', async () => {
  const erpDataDir = path.join(REPO_ROOT, 'apps', 'erp-api', 'data');
  const dataDirExistedBefore = fs.existsSync(erpDataDir);
  const capturedAudit = [];
  const { app, auditLog } = await createFullstackApp({
    database: ':memory:',
    devToolsEnabled: true,
    logger: { level: 'silent' },
    onAudit: (entry) => capturedAudit.push(entry),
  });

  try {
    const admin = await loginToken(app, DEMO_CREDENTIALS.admin.email, DEMO_CREDENTIALS.admin.password);
    const viewer = await loginToken(app, DEMO_CREDENTIALS.viewer.email, DEMO_CREDENTIALS.viewer.password);
    const adminHeaders = { Authorization: `Bearer ${admin.accessToken}` };
    const viewerHeaders = { Authorization: `Bearer ${viewer.accessToken}` };

    // 1. DevTools HTML & Introspection Manifest
    const devHtmlRes = await app.fetch('/__devtools');
    assert.equal(devHtmlRes.status, 200);
    assert.match(devHtmlRes.headers.get('content-type') || '', /text\/html/i);
    const devHtml = await devHtmlRes.text();
    assert.ok(devHtml.includes('Nulweld Full-Stack API Explorer'));

    const manifestRes = await app.fetch('/__devtools/api/manifest.json');
    assert.equal(manifestRes.status, 200);
    const manifest = await manifestRes.json();

    assert.ok(Array.isArray(manifest.routes) && manifest.routes.length >= 10);
    assert.ok(manifest.routes.some((r) => r.fullPath === '/api/auth/login' && r.method === 'POST'));
    assert.ok(manifest.routes.some((r) => r.fullPath === '/api/orders/:id/confirm' && r.method === 'POST'));
    assert.ok(manifest.routes.some((r) => r.fullPath === '/health/ready' && r.method === 'GET'));

    assert.equal(manifest.orm.connected, true);
    const entityNames = manifest.orm.entities.map((e) => e.name).sort();
    assert.deepEqual(entityNames, ['Customer', 'Order', 'OrderItem', 'User']);
    assert.ok(manifest.orm.relations.length >= 2);

    const moduleNames = manifest.di.modules.map((m) => m.name);
    for (const expectedMod of ['AppModule', 'OrdersModule', 'CustomersModule', 'DemoAuthModule', 'AdminModule', 'DevToolsModule']) {
      assert.ok(moduleNames.includes(expectedMod), `DI graph must include ${expectedMod}`);
    }

    // 2. Admin Panel HTML + /admin/api/meta
    const adminHtmlRes = await app.fetch('/admin');
    assert.equal(adminHtmlRes.status, 200);
    assert.match(adminHtmlRes.headers.get('content-type') || '', /text\/html/i);

    const adminMetaRes = await app.fetch('/admin/api/meta', { headers: adminHeaders });
    assert.equal(adminMetaRes.status, 200);
    const adminMeta = await adminMetaRes.json();
    const slugs = adminMeta.resources.map((r) => r.slug);
    assert.deepEqual(slugs, ['orders', 'customers', 'users']);

    const usersMeta = adminMeta.resources.find((r) => r.slug === 'users');
    assert.ok(usersMeta);
    assert.equal(
      usersMeta.columns.some((c) => c.propertyName === 'passwordHash' || c.name === 'passwordHash'),
      false,
      'passwordHash MUST NOT appear in /admin/api/meta columns',
    );

    const ordersMeta = adminMeta.resources.find((r) => r.slug === 'orders');
    assert.ok(ordersMeta.actions.some((a) => a.id === 'confirm-order'));
    assert.equal(ordersMeta.permissions.canCreate, true);

    const viewerMetaRes = await app.fetch('/admin/api/meta', { headers: viewerHeaders });
    assert.equal(viewerMetaRes.status, 200);
    const viewerMeta = await viewerMetaRes.json();
    const viewerOrdersMeta = viewerMeta.resources.find((r) => r.slug === 'orders');
    assert.equal(viewerOrdersMeta.permissions.canView, true);
    assert.equal(viewerOrdersMeta.permissions.canCreate, false);
    assert.equal(viewerOrdersMeta.permissions.canDelete, false);
    assert.equal(viewerOrdersMeta.actions.length, 0);

    // 3. /admin/api/resources/users MUST NEVER leak passwordHash
    const usersListRes = await app.fetch('/admin/api/resources/users', { headers: adminHeaders });
    assert.equal(usersListRes.status, 200);
    const usersRawText = await usersListRes.text();
    assert.equal(usersRawText.includes('passwordHash'), false, 'Response text must not contain passwordHash');
    assert.equal(usersRawText.includes('scrypt$'), false, 'Response text must not contain scrypt hashes');
    const usersBody = JSON.parse(usersRawText);
    assert.equal(usersBody.items.length, 2);
    for (const u of usersBody.items) {
      assert.equal('passwordHash' in u, false);
    }

    // Sorting/filtering by hidden field must be rejected with 400
    const probeSort = await app.fetch('/admin/api/resources/users?sortBy=passwordHash', { headers: adminHeaders });
    assert.equal(probeSort.status, 400);

    // 4. Execute custom row action `confirm-order` & verify onAudit fires
    const adminOrdersRes = await app.fetch('/admin/api/resources/orders', { headers: adminHeaders });
    const adminOrders = await adminOrdersRes.json();
    const draftOrder = adminOrders.items.find((o) => o.status === 'draft');
    assert.ok(draftOrder, 'Need a draft order for confirm-order custom action');

    const actionRes = await app.fetch('/admin/api/resources/orders/actions/confirm-order', {
      method: 'POST',
      headers: adminHeaders,
      json: { id: draftOrder.id },
    });
    assert.equal(actionRes.status, 200);
    const actionBody = await actionRes.json();
    assert.equal(actionBody.ok, true);
    assert.equal(actionBody.actionId, 'confirm-order');
    assert.equal(actionBody.scope, 'row');
    assert.equal(actionBody.result.status, 'confirmed');
    assert.equal(actionBody.result.version, draftOrder.version + 1);

    assert.equal(capturedAudit.length, 1);
    assert.equal(auditLog.length, 1);
    assert.equal(capturedAudit[0].action, 'action:confirm-order');
    assert.equal(capturedAudit[0].resource, 'orders');
    assert.equal(capturedAudit[0].recordId, draftOrder.id);
    assert.equal(capturedAudit[0].actor?.email, DEMO_CREDENTIALS.admin.email);
    assert.equal(capturedAudit[0].before?.status, 'draft');
    assert.equal(capturedAudit[0].after?.status, 'confirmed');

    // 4b. Admin `confirm-order` row action MUST reject cancelled orders with 400
    const anotherOrder = adminOrders.items.find((o) => o.id !== draftOrder.id);
    assert.ok(anotherOrder, 'Need a second order to test cancelled guard');
    const cancelPatchRes = await app.fetch(`/admin/api/resources/orders/${anotherOrder.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      json: { status: 'cancelled' },
    });
    assert.equal(cancelPatchRes.status, 200);

    const confirmCancelledRes = await app.fetch('/admin/api/resources/orders/actions/confirm-order', {
      method: 'POST',
      headers: adminHeaders,
      json: { id: anotherOrder.id },
    });
    assert.equal(confirmCancelledRes.status, 400);
    const stillCancelledRes = await app.fetch(`/admin/api/resources/orders/${anotherOrder.id}`, {
      headers: adminHeaders,
    });
    assert.equal((await stillCancelledRes.json()).data.status, 'cancelled');

    // 4c. Admin `POST /admin/api/resources/users` hashes password via beforeCreate & never leaks passwordHash
    const createUserRes = await app.fetch('/admin/api/resources/users', {
      method: 'POST',
      headers: adminHeaders,
      json: {
        email: 'operator@nulweld.dev',
        fullName: 'Sven Operator',
        role: 'VIEWER',
        active: true,
      },
    });
    assert.equal(createUserRes.status, 201);
    const createdUserRaw = await createUserRes.text();
    assert.equal(createdUserRaw.includes('passwordHash'), false);
    assert.equal(createdUserRaw.includes('scrypt$'), false);
    const createdUserBody = JSON.parse(createdUserRaw);
    assert.equal(createdUserBody.data.email, 'operator@nulweld.dev');
    assert.equal(createdUserBody.data.role, 'VIEWER');
    const createUserAudit = capturedAudit.find((e) => e.resource === 'users' && e.action === 'create');
    assert.ok(createUserAudit);
    assert.equal('passwordHash' in (createUserAudit.after || {}), false);

    // 4d. CORS hardening: untrusted origins are NOT reflected and credentials are disabled
    const evilCorsRes = await app.fetch('/api/auth/personas', {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(evilCorsRes.status, 200);
    assert.equal(evilCorsRes.headers.get('access-control-allow-origin'), null);
    assert.equal(evilCorsRes.headers.get('access-control-allow-credentials'), null);

    const devCorsRes = await app.fetch('/api/auth/personas', {
      headers: { Origin: 'http://127.0.0.1:3000' },
    });
    assert.equal(devCorsRes.status, 200);
    assert.equal(devCorsRes.headers.get('access-control-allow-origin'), 'http://127.0.0.1:3000');
    assert.equal(devCorsRes.headers.get('access-control-allow-credentials'), null);

    // 4e. Memory-mode imports & tests MUST NOT create stray apps/erp-api/data directory on disk
    if (!dataDirExistedBefore) {
      assert.equal(fs.existsSync(erpDataDir), false);
    }

    // 5. Health endpoints (/health/live and /health/ready)
    const liveRes = await app.fetch('/health/live');
    assert.equal(liveRes.status, 200);
    const liveBody = await liveRes.json();
    assert.equal(liveBody.status, 'ok');

    const readyRes = await app.fetch('/health/ready');
    assert.equal(readyRes.status, 200);
    const readyBody = await readyRes.json();
    assert.equal(readyBody.status, 'ok');
    assert.equal(readyBody.checks.database.status, 'up');

    // 6. Verify apps/erp-web/app.tsx, api.ts, and styles.scss compile cleanly
    const webDir = path.join(REPO_ROOT, 'apps', 'erp-web');
    const appTsxSource = fs.readFileSync(path.join(webDir, 'app.tsx'), 'utf8');
    const apiTsSource = fs.readFileSync(path.join(webDir, 'api.ts'), 'utf8');
    const stylesScssPath = path.join(webDir, 'styles.scss');
    const stylesScssSource = fs.readFileSync(stylesScssPath, 'utf8');

    // Security & lifecycle hygiene checks on browser code
    assert.equal(/\beval\s*\(|new\s+Function\s*\(|\binnerHTML\b/.test(appTsxSource), false);
    assert.equal(/\beval\s*\(|new\s+Function\s*\(|\binnerHTML\b/.test(apiTsSource), false);
    assert.equal(appTsxSource.includes('Admin123!'), false, 'app.tsx must NOT embed hardcoded demo passwords');
    assert.equal(appTsxSource.includes('Viewer123!'), false, 'app.tsx must NOT embed hardcoded demo passwords');
    assert.equal(apiTsSource.includes('?token='), false, 'api.ts must NOT pass JWTs via ?token= query strings');
    assert.ok(appTsxSource.includes('private realtimeHandle: RealtimeConnectionHandle | null = null;'), 'app.tsx must store realtime handle on FullstackApp instance');
    assert.ok(appTsxSource.includes('private active: boolean = true;'), 'app.tsx must store async unmount cancellation flag on FullstackApp instance');

    const compiledAppJs = compileTsx(appTsxSource, 'apps/erp-web/app.tsx');
    assert.ok(compiledAppJs.includes('import { h, Fragment } from "@nulweld/web"') || compiledAppJs.includes('h('));
    assert.ok(compiledAppJs.includes('Nulweld Full-Stack'));

    const compiledApiJs = compileTsx(apiTsSource, 'apps/erp-web/api.ts');
    assert.ok(compiledApiJs.includes('createTypedClient'));
    assert.ok(compiledApiJs.includes('CreateOrderFormSchema'));

    const compiledScss = compileScss(stylesScssSource, stylesScssPath, {
      rootDir: webDir,
    });
    assert.ok(compiledScss.css.includes('.fs-navbar'));
    assert.ok(compiledScss.css.includes('.fs-persona-bar'));
    assert.ok(compiledScss.css.includes('.fs-main-grid'));
    assert.ok(compiledScss.css.includes('@media (max-width: 900px)'));
  } finally {
    await app.close();
  }
});

test('demo-fullstack: production startup guards (JWT_SECRET, disabled demo seed/personas/demo-login)', async () => {
  const prevEnv = process.env.NODE_ENV;
  const prevSecret = process.env.JWT_SECRET;
  process.env.NODE_ENV = 'production';
  delete process.env.JWT_SECRET;

  try {
    // 1. Dynamic import of app.module.ts under NODE_ENV=production without JWT_SECRET in env must NOT throw at import time
    const freshMod = await import(`../../apps/erp-api/app.module.ts?prodImport=${Date.now()}`);
    assert.equal(typeof freshMod.createFullstackApp, 'function');
    assert.equal(freshMod.AppModule, null);

    // 2. Missing, short, or default dev JWT_SECRET throws immediately in production when booting
    assert.throws(() => resolveJwtSecret(), /JWT_SECRET/);
    assert.throws(() => resolveJwtSecret('too-short'), /JWT_SECRET/);
    assert.throws(() => resolveJwtSecret('nulweld-fullstack-demo-dev-secret-hs256-32bytes!'), /JWT_SECRET/);
    assert.throws(() => createAppModule(), /JWT_SECRET/);
    await assert.rejects(() => createFullstackApp({ database: ':memory:' }), /JWT_SECRET/);

    // 2. Explicit seed: true throws in production
    const strongSecret = 'prod-super-strong-hs256-secret-key-0123456789abcdef';
    await assert.rejects(
      () => createFullstackApp({ database: ':memory:', jwtSecret: strongSecret, seed: true }),
      /seeding/i,
    );

    // 3. Valid production startup succeeds with synchronize disabled, zero seeded demo accounts, demoMode: false, and demo-login blocked
    const { app, dataSource, seedResult } = await createFullstackApp({
      database: ':memory:',
      jwtSecret: strongSecret,
      logger: { level: 'silent' },
    });
    try {
      assert.equal(seedResult, null);
      assert.equal(dataSource.options.synchronize, false);
      await assert.rejects(() => seedDemoDatabase(dataSource), /production/i);

      // DevTools disabled by default in production
      assert.equal((await app.fetch('/__devtools')).status, 404);

      // /api/auth/personas returns demoMode: false and empty list
      const personasRes = await app.fetch('/api/auth/personas');
      assert.equal(personasRes.status, 200);
      const personasBody = await personasRes.json();
      assert.equal(personasBody.demoMode, false);
      assert.deepEqual(personasBody.personas, []);

      // /api/auth/demo-login strictly returns 403 in production
      const demoLoginRes = await app.fetch('/api/auth/demo-login', {
        method: 'POST',
        json: { persona: 'admin' },
      });
      assert.equal(demoLoginRes.status, 403);
    } finally {
      await app.close();
    }
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
  }
});

test('demo-fullstack: immediate DB user revocation, login rateLimit, strict order validation/transitions, and multi-currency customer stats', async () => {
  const { app, dataSource } = await createFullstackApp({
    database: ':memory:',
    loginRateLimitMax: 4,
    logger: { level: 'silent' },
  });

  try {
    const admin = await loginToken(app, DEMO_CREDENTIALS.admin.email, DEMO_CREDENTIALS.admin.password);
    const viewer = await loginToken(app, DEMO_CREDENTIALS.viewer.email, DEMO_CREDENTIALS.viewer.password);
    const adminHeaders = { Authorization: `Bearer ${admin.accessToken}` };
    const viewerHeaders = { Authorization: `Bearer ${viewer.accessToken}` };

    // 1. Deactivating viewer in DB immediately revokes their already-issued JWT across HTTP, Admin, and SSE
    assert.equal((await app.fetch('/api/orders', { headers: viewerHeaders })).status, 200);
    await dataSource.getRepository(UserEntity).update({ id: eq(viewer.user.id) }, { active: false });
    assert.equal((await app.fetch('/api/orders', { headers: viewerHeaders })).status, 401);
    assert.equal((await app.fetch('/admin/api/meta', { headers: viewerHeaders })).status, 401);
    assert.equal((await app.fetch('/api/orders/stream', { headers: viewerHeaders })).status, 401);

    // 2. Login rate limiting returns 429 Too Many Requests with Retry-After after exceeding limit
    let saw429 = false;
    for (let i = 0; i < 6; i++) {
      const r = await app.fetch('/api/auth/login', {
        method: 'POST',
        json: { email: DEMO_CREDENTIALS.admin.email, password: 'WrongPassword!' },
      });
      if (r.status === 429) {
        saw429 = true;
        assert.ok(r.headers.get('retry-after'));
        break;
      }
    }
    assert.equal(saw429, true, 'POST /api/auth/login must enforce rateLimit() and return 429');

    // 3. CreateOrderDto.totalAmount rejects negative, NaN, Infinity; ListOrdersQueryDto.page rejects overflow
    const customersBody = await (await app.fetch('/api/customers', { headers: adminHeaders })).json();
    const customer = customersBody.items[0];

    for (const badTotal of [-50, 'NaN', 'Infinity', '-1']) {
      const badOrder = await app.fetch('/api/orders', {
        method: 'POST',
        headers: adminHeaders,
        json: {
          orderNumber: `ORD-BAD-${String(badTotal)}`,
          customerId: customer.id,
          currency: 'EUR',
          totalAmount: badTotal,
        },
      });
      assert.equal(badOrder.status, 400, `Expected 400 for totalAmount=${String(badTotal)}`);
    }

    assert.equal((await app.fetch('/api/orders?page=1e21', { headers: adminHeaders })).status, 400);
    assert.equal((await app.fetch('/api/orders?page=100001', { headers: adminHeaders })).status, 400);

    // 4. Strict draft -> confirmed transition (cannot downgrade shipped -> confirmed or re-confirm confirmed) + block currency changes on non-draft orders
    const shippedOrder = await dataSource.getRepository(OrderEntity).insert({
      orderNumber: 'ORD-SHIPPED-1',
      customerId: customer.id,
      status: 'shipped',
      totalAmount: '500.00',
      currency: 'EUR',
    });

    const downgradeApi = await app.fetch(`/api/orders/${shippedOrder.id}/confirm`, {
      method: 'POST',
      headers: adminHeaders,
      json: { version: shippedOrder.version },
    });
    assert.equal(downgradeApi.status, 400);

    const downgradeAdmin = await app.fetch('/admin/api/resources/orders/actions/confirm-order', {
      method: 'POST',
      headers: adminHeaders,
      json: { id: shippedOrder.id },
    });
    assert.equal(downgradeAdmin.status, 400);

    // Block currency change on non-draft order (while allowing notes update)
    const currencyChangeDenied = await app.fetch(`/api/orders/${shippedOrder.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      json: { currency: 'USD' },
    });
    assert.equal(currencyChangeDenied.status, 400);

    const notesUpdateOk = await app.fetch(`/api/orders/${shippedOrder.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      json: { notes: 'Delivered to dock 4' },
    });
    assert.equal(notesUpdateOk.status, 200);

    // 5. CustomersService.list() preserves separate per-currency totals (never sums EUR + USD into one € total)
    await dataSource.getRepository(OrderEntity).insert({
      orderNumber: 'ORD-MIXED-USD-1',
      customerId: customer.id,
      status: 'draft',
      totalAmount: '250.00',
      currency: 'USD',
    });
    const refreshedCustomers = await (await app.fetch('/api/customers', { headers: adminHeaders })).json();
    const mixedCust = refreshedCustomers.items.find((c) => c.id === customer.id);
    assert.ok(mixedCust.orderTotalsByCurrency);
    assert.ok(Number(mixedCust.orderTotalsByCurrency.EUR) > 0);
    assert.equal(mixedCust.orderTotalsByCurrency.USD, '250.00');
    assert.equal(mixedCust.orderVolume, null, 'Mixed-currency customer must not sum EUR + USD into a single orderVolume');

    // Duplicate customer email returns 409 Conflict
    const dupCust = await app.fetch('/api/customers', {
      method: 'POST',
      headers: adminHeaders,
      json: {
        name: 'Dup User',
        email: customer.email,
        company: 'Dup Co',
        tier: 'standard',
      },
    });
    assert.equal(dupCust.status, 409);
  } finally {
    await app.close();
  }
});

test('demo-fullstack: WS proxied Origin handling (dev loopback 101, prod cross-port 403, untrusted/null 403)', async () => {
  const prevEnv = process.env.NODE_ENV;
  const { app } = await createFullstackApp({
    database: ':memory:',
    logger: { level: 'silent' },
  });
  const info = await app.listen({ port: 0, host: '127.0.0.1' });
  const baseUrl = `http://127.0.0.1:${info.port}`;
  const proxiedDevOrigin = info.port === 3000 ? 'http://127.0.0.1:3001' : 'http://127.0.0.1:3000';
  const openSockets = [];

  try {
    const admin = await loginToken(app, DEMO_CREDENTIALS.admin.email, DEMO_CREDENTIALS.admin.password);
    const authHeaders = { Authorization: `Bearer ${admin.accessToken}` };

    const issueTicket = async () => {
      const res = await fetch(`${baseUrl}/api/orders/realtime-ticket`, {
        method: 'POST',
        headers: authHeaders,
      });
      assert.equal(res.status, 200);
      return (await res.json()).ticket;
    };

    // 1. Dev mode: proxied loopback Origin (e.g. CLI dev proxy http://127.0.0.1:3000 -> Host 127.0.0.1:<port>) upgrades (101)
    process.env.NODE_ENV = 'development';
    const devProxiedTicket = await issueTicket();
    const devProxiedWs = await connectRawWebSocket({
      host: '127.0.0.1',
      port: info.port,
      pathWithQuery: `/ws/orders?ticket=${encodeURIComponent(devProxiedTicket)}`,
      headers: { Origin: proxiedDevOrigin },
    });
    openSockets.push(devProxiedWs);
    assert.equal(devProxiedWs.upgraded, true, 'Proxied dev loopback Origin must upgrade in non-production');
    const devWelcome = await devProxiedWs.nextMessage(3000);
    assert.equal(devWelcome.type, 'connected');

    // Non-browser client without Origin (using Authorization: Bearer) upgrades (101)
    const noOriginWs = await connectRawWebSocket({
      host: '127.0.0.1',
      port: info.port,
      pathWithQuery: '/ws/orders',
      headers: authHeaders,
    });
    openSockets.push(noOriginWs);
    assert.equal(noOriginWs.upgraded, true, 'Non-browser Bearer WS client without Origin must upgrade');

    // Untrusted and null Origins are always rejected with 403 in dev
    const devEvilWs = await connectRawWebSocket({
      host: '127.0.0.1',
      port: info.port,
      pathWithQuery: '/ws/orders',
      headers: { ...authHeaders, Origin: 'https://evil.example' },
    });
    assert.equal(devEvilWs.upgraded, false);
    assert.equal(devEvilWs.statusCode, 403);

    const devNullWs = await connectRawWebSocket({
      host: '127.0.0.1',
      port: info.port,
      pathWithQuery: '/ws/orders',
      headers: { ...authHeaders, Origin: 'null' },
    });
    assert.equal(devNullWs.upgraded, false);
    assert.equal(devNullWs.statusCode, 403);

    // 2. Production mode: cross-port loopback Origin MUST be rejected with 403, while exact same-origin upgrades (101)
    process.env.NODE_ENV = 'production';
    const prodProxiedWs = await connectRawWebSocket({
      host: '127.0.0.1',
      port: info.port,
      pathWithQuery: '/ws/orders',
      headers: { ...authHeaders, Origin: proxiedDevOrigin },
    });
    assert.equal(prodProxiedWs.upgraded, false, 'Cross-port loopback Origin must be rejected in production');
    assert.equal(prodProxiedWs.statusCode, 403);

    const prodEvilWs = await connectRawWebSocket({
      host: '127.0.0.1',
      port: info.port,
      pathWithQuery: '/ws/orders',
      headers: { ...authHeaders, Origin: 'https://evil.example' },
    });
    assert.equal(prodEvilWs.upgraded, false);
    assert.equal(prodEvilWs.statusCode, 403);

    const prodNullWs = await connectRawWebSocket({
      host: '127.0.0.1',
      port: info.port,
      pathWithQuery: '/ws/orders',
      headers: { ...authHeaders, Origin: 'null' },
    });
    assert.equal(prodNullWs.upgraded, false);
    assert.equal(prodNullWs.statusCode, 403);

    const prodSameOriginWs = await connectRawWebSocket({
      host: '127.0.0.1',
      port: info.port,
      pathWithQuery: '/ws/orders',
      headers: { ...authHeaders, Origin: baseUrl },
    });
    openSockets.push(prodSameOriginWs);
    assert.equal(prodSameOriginWs.upgraded, true, 'Exact same-origin WS upgrade must succeed in production');
    const prodWelcome = await prodSameOriginWs.nextMessage(3000);
    assert.equal(prodWelcome.type, 'connected');
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
    for (const ws of openSockets) {
      try {
        ws.close();
      } catch {}
    }
    await app.close();
  }
});

test('demo-fullstack: regression suite — bounds, integer cents, empty order rejection, optimistic PATCH, idempotent restore, and cross-resource RBAC gating', async () => {
  const { app, dataSource } = await createFullstackApp({
    database: ':memory:',
    logger: { level: 'silent' },
  });

  try {
    const admin = await loginToken(app, DEMO_CREDENTIALS.admin.email, DEMO_CREDENTIALS.admin.password);
    const adminHeaders = { Authorization: `Bearer ${admin.accessToken}` };
    const { items: customers } = await (await app.fetch('/api/customers', { headers: adminHeaders })).json();
    const customer = customers[0];

    // 1. Empty CreateOrderDto (neither items nor totalAmount) is rejected with 400 (no silent $0.00 fabrication)
    const emptyOrderRes = await app.fetch('/api/orders', {
      method: 'POST',
      headers: adminHeaders,
      json: {
        orderNumber: 'ORD-EMPTY-1',
        customerId: customer.id,
        currency: 'EUR',
      },
    });
    assert.equal(emptyOrderRes.status, 400);

    // 2. Non-existent customerId returns 404 inside transaction
    const missingCustRes = await app.fetch('/api/orders', {
      method: 'POST',
      headers: adminHeaders,
      json: {
        orderNumber: 'ORD-NO-CUST-1',
        customerId: '99999999-9999-4999-8999-999999999999',
        currency: 'EUR',
        totalAmount: 100,
      },
    });
    assert.equal(missingCustRes.status, 404);

    // 3. Upper bounds & computed total overflow (> 9_999_999_999.99) rejected with 400
    const overQty = await app.fetch('/api/orders', {
      method: 'POST',
      headers: adminHeaders,
      json: {
        orderNumber: 'ORD-OVER-QTY',
        customerId: customer.id,
        items: [{ sku: 'SKU-1', description: 'Too many units', quantity: 1_000_001, unitPrice: 1 }],
      },
    });
    assert.equal(overQty.status, 400);

    const overPrice = await app.fetch('/api/orders', {
      method: 'POST',
      headers: adminHeaders,
      json: {
        orderNumber: 'ORD-OVER-PRICE',
        customerId: customer.id,
        items: [{ sku: 'SKU-1', description: 'Too pricey', quantity: 1, unitPrice: 10_000_001 }],
      },
    });
    assert.equal(overPrice.status, 400);

    const overTotal = await app.fetch('/api/orders', {
      method: 'POST',
      headers: adminHeaders,
      json: {
        orderNumber: 'ORD-OVER-TOTAL',
        customerId: customer.id,
        totalAmount: 1_000_000_000,
      },
    });
    assert.equal(overTotal.status, 400);

    const overComputed = await app.fetch('/api/orders', {
      method: 'POST',
      headers: adminHeaders,
      json: {
        orderNumber: 'ORD-OVER-COMP',
        customerId: customer.id,
        items: [{ sku: 'SKU-1', description: 'Exceeds max computed total', quantity: 100_000, unitPrice: 200_000 }],
      },
    });
    assert.equal(overComputed.status, 400);

    // 4. Exact integer-cent arithmetic (0.10 + 0.20 === '0.30', 19.99 * 3 === '59.97')
    const centRes = await app.fetch('/api/orders', {
      method: 'POST',
      headers: adminHeaders,
      json: {
        orderNumber: 'ORD-CENTS-1',
        customerId: customer.id,
        currency: 'USD',
        items: [
          { sku: 'PEN-01', description: 'Ten cent washer', quantity: 1, unitPrice: 0.1 },
          { sku: 'PEN-02', description: 'Twenty cent bolt', quantity: 1, unitPrice: 0.2 },
          { sku: 'KIT-03', description: 'Three precision kits', quantity: 3, unitPrice: 19.99 },
        ],
      },
    });
    assert.equal(centRes.status, 201);
    const centOrder = await centRes.json();
    assert.equal(centOrder.totalAmount, '60.27');

    // 5. Optimistic concurrency on PATCH /api/orders/:id
    const patchOk = await app.fetch(`/api/orders/${centOrder.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      json: { notes: 'Versioned note', version: centOrder.version },
    });
    assert.equal(patchOk.status, 200);
    const patched = await patchOk.json();
    assert.equal(patched.version, centOrder.version + 1);
    assert.equal(patched.notes, 'Versioned note');

    const patchConflict = await app.fetch(`/api/orders/${centOrder.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      json: { notes: 'Stale write', version: centOrder.version },
    });
    assert.equal(patchConflict.status, 409);

    // 6. OrdersService.restore() on active (non-deleted) order short-circuits without emitting order.restored
    const busEvents = [];
    const unsub = app.eventBus.on(ORDER_CHANGED_EVENT, (evt) => busEvents.push(evt));
    try {
      const noopRestore = await app.fetch(`/api/orders/${centOrder.id}/restore`, {
        method: 'POST',
        headers: adminHeaders,
      });
      assert.equal(noopRestore.status, 200);
      assert.equal(
        busEvents.some((e) => e.type === 'order.restored'),
        false,
        'Restoring an already active order must not emit a spurious order.restored event',
      );
    } finally {
      unsub();
    }

    // 7. Cross-resource RBAC relation gating
    const passwordService = app.get(PasswordService);
    const jwtService = app.get(JwtService);
    const usersRepo = dataSource.getRepository(UserEntity);

    const ordersOnlyUser = await usersRepo.insert({
      email: 'orders-only@nulweld.dev',
      fullName: 'Orders Only',
      role: 'VIEWER',
      permissions: ['orders.read'],
      passwordHash: await passwordService.hash('OrdersOnly123!'),
      active: true,
    });
    const customersOnlyUser = await usersRepo.insert({
      email: 'customers-only@nulweld.dev',
      fullName: 'Customers Only',
      role: 'VIEWER',
      permissions: ['customers.read'],
      passwordHash: await passwordService.hash('CustomersOnly123!'),
      active: true,
    });

    const ordersOnlyHeaders = {
      Authorization: `Bearer ${jwtService.sign({ sub: ordersOnlyUser.id, email: ordersOnlyUser.email, role: 'VIEWER' })}`,
    };
    const customersOnlyHeaders = {
      Authorization: `Bearer ${jwtService.sign({ sub: customersOnlyUser.id, email: customersOnlyUser.email, role: 'VIEWER' })}`,
    };

    const restrictedList = await (await app.fetch('/api/orders', { headers: ordersOnlyHeaders })).json();
    assert.ok(restrictedList.items.length > 0);
    assert.equal(
      restrictedList.items[0].customer,
      undefined,
      'User without customers.read must not receive embedded customer relation on GET /api/orders',
    );
    const restrictedOrderOne = await (
      await app.fetch(`/api/orders/${centOrder.id}`, { headers: ordersOnlyHeaders })
    ).json();
    assert.equal(
      restrictedOrderOne.customer,
      undefined,
      'User without customers.read must not receive embedded customer relation on GET /api/orders/:id',
    );

    const restrictedCustomerOne = await (
      await app.fetch(`/api/customers/${customer.id}`, { headers: customersOnlyHeaders })
    ).json();
    assert.equal(
      restrictedCustomerOne.orders,
      undefined,
      'User without orders.read must not receive embedded orders relation on GET /api/customers/:id',
    );

    // Admin (has both read permissions) still receives embedded orders on GET /api/customers/:id
    const adminCustomerOne = await (
      await app.fetch(`/api/customers/${customer.id}`, { headers: adminHeaders })
    ).json();
    assert.ok(Array.isArray(adminCustomerOne.orders), 'Admin with orders.read should receive customer.orders');
  } finally {
    await app.close();
  }
});

test('demo-fullstack: production boot refuses a database that still holds a published demo credential', async () => {
  const fsMod = await import('node:fs');
  const osMod = await import('node:os');
  const pathMod = await import('node:path');
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'nulweld-demo-creds-'));
  const database = pathMod.join(dir, 'erp.sqlite');
  const prevEnv = process.env.NODE_ENV;
  const strongSecret = 'prod-super-strong-hs256-secret-key-0123456789abcdef';
  try {
    // 1. A development run seeds the published demo accounts into the file database.
    process.env.NODE_ENV = 'test';
    const dev = await createFullstackApp({ database });
    await dev.app.close();

    // 2. Restarting against the same file in production must refuse to boot.
    process.env.NODE_ENV = 'production';
    await assert.rejects(
      () => createFullstackApp({ database, jwtSecret: strongSecret }),
      /published demo password/,
    );
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
    fsMod.rmSync(dir, { recursive: true, force: true });
  }
});

test('demo-fullstack: regression suite — production posture (staging/PRODUCTION/non-loopback HOST), CORS allowlist, CSP/HSTS, PUBLIC_ORIGIN WS/SSE, and SSR fail-fast', async () => {
  // 1. Centralized posture checks
  assert.equal(isProductionPosture({ NODE_ENV: 'staging' }), true);
  assert.equal(isProductionPosture({ NODE_ENV: '  PRODUCTION  ' }), true);
  assert.equal(isProductionPosture({ NODE_ENV: 'prod' }), true);
  assert.equal(isProductionPosture({ NODE_ENV: 'uat' }), true);
  assert.equal(isProductionPosture({ HOST: '0.0.0.0' }), true);
  assert.equal(isProductionPosture({ NODE_ENV: 'development', HOST: '0.0.0.0' }), false);
  assert.equal(isProductionPosture({ NODE_ENV: 'test', HOST: '0.0.0.0' }), false);
  // Fail closed: an unset or unrecognised NODE_ENV is production even on loopback (same-host proxy).
  assert.equal(isProductionPosture({}), true);
  assert.equal(isProductionPosture({ HOST: '127.0.0.1' }), true);
  assert.equal(isProductionPosture({ NODE_ENV: 'live', HOST: '127.0.0.1' }), true);
  assert.equal(isProductionPosture({ NODE_ENV: 'qa' }), true);
  assert.equal(isProductionPosture({ NODE_ENV: 'local' }), false);
  // Unset NODE_ENV under the Node test runner counts as test.
  assert.equal(isProductionPosture({ NODE_TEST_CONTEXT: 'child-v8' }), false);

  // 2. PORT validation helper
  assert.equal(parsePort(undefined), 3000);
  assert.equal(parsePort('0'), 0);
  assert.equal(parsePort('4000'), 4000);
  assert.equal(parsePort('65535'), 65535);
  for (const badPort of ['', '   ', 'abc', '-1', '65536', '3000.5', 'NaN']) {
    assert.throws(() => parsePort(badPort), /Invalid PORT/);
  }

  // 3. SSR mode without compiled webDir/webRoot/NULWELD_WEB_DIR fails fast
  const prevWebDir = process.env.NULWELD_WEB_DIR;
  delete process.env.NULWELD_WEB_DIR;
  try {
    await assert.rejects(
      () => createFullstackApp({ database: ':memory:', renderMode: 'ssr', logger: { level: 'silent' } }),
      /SSR configuration error/i,
    );

    // Valid webDir with index.html succeeds and renders SSR HTML
    const tmpWebDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-ssr-web-'));
    try {
      fs.writeFileSync(
        path.join(tmpWebDir, 'index.html'),
        '<!doctype html><html><body><div id="app"><!--ssr-outlet--></div><!--ssr-state--></body></html>',
        'utf8',
      );
      const { app: ssrApp } = await createFullstackApp({
        database: ':memory:',
        renderMode: 'ssr',
        webDir: tmpWebDir,
        logger: { level: 'silent' },
      });
      try {
        const ssrRes = await ssrApp.fetch('/');
        assert.equal(ssrRes.status, 200);
        const ssrHtml = await ssrRes.text();
        assert.ok(ssrHtml.includes('Nulweld Full-Stack'));
        assert.ok(ssrRes.headers.get('content-security-policy')?.includes("default-src 'self'"));
      } finally {
        await ssrApp.close();
      }
    } finally {
      fs.rmSync(tmpWebDir, { recursive: true, force: true });
    }
  } finally {
    if (prevWebDir === undefined) delete process.env.NULWELD_WEB_DIR;
    else process.env.NULWELD_WEB_DIR = prevWebDir;
  }

  // 4. Staging posture fails closed on JWT_SECRET, CORS, DevTools, HSTS, and supports PUBLIC_ORIGIN WS
  const prevEnv = process.env.NODE_ENV;
  const prevSecret = process.env.JWT_SECRET;
  process.env.NODE_ENV = 'staging';
  delete process.env.JWT_SECRET;

  try {
    assert.throws(() => resolveJwtSecret(), /JWT_SECRET/);

    const strongSecret = 'staging-strong-hs256-secret-key-0123456789abcdef';
    // Production posture with unset CORS_ORIGINS blocks localhost CORS reflection and enables HSTS + CSP
    const { app: prodNoCors } = await createFullstackApp({
      database: ':memory:',
      jwtSecret: strongSecret,
      logger: { level: 'silent' },
    });
    try {
      const noCorsRes = await prodNoCors.fetch('/api/auth/personas', {
        headers: { Origin: 'http://127.0.0.1:4200' },
      });
      assert.equal(noCorsRes.status, 200);
      assert.equal(noCorsRes.headers.get('access-control-allow-origin'), null);
      assert.match(noCorsRes.headers.get('strict-transport-security') || '', /max-age=/i);
      assert.match(noCorsRes.headers.get('content-security-policy') || '', /default-src 'self'/i);
      assert.equal((await prodNoCors.fetch('/__devtools')).status, 404);
      assert.equal(
        (await prodNoCors.fetch('/api/auth/demo-login', { method: 'POST', json: { persona: 'admin' } })).status,
        403,
      );
    } finally {
      await prodNoCors.close();
    }

    // Production posture with explicit CORS_ORIGINS & PUBLIC_ORIGIN allows only configured proxy origin
    const { app: prodProxy, dataSource: prodDs } = await createFullstackApp({
      database: ':memory:',
      jwtSecret: strongSecret,
      synchronize: true,
      // In-memory database on purpose: synchronize in the production posture needs the explicit opt-in.
      allowUnsafeProductionSync: true,
      corsOrigins: ['https://erp.example.com'],
      publicOrigin: 'https://erp.example.com',
      logger: { level: 'silent' },
    });
    const info = await prodProxy.listen({ port: 0, host: '127.0.0.1' });
    let wsConn = null;
    try {
      const allowCors = await prodProxy.fetch('/api/auth/personas', {
        headers: { Origin: 'https://erp.example.com' },
      });
      assert.equal(allowCors.headers.get('access-control-allow-origin'), 'https://erp.example.com');
      const denyLocalCors = await prodProxy.fetch('/api/auth/personas', {
        headers: { Origin: 'http://localhost:4200' },
      });
      assert.equal(denyLocalCors.headers.get('access-control-allow-origin'), null);

      // Seed an active user directly so we can test WS upgrade with PUBLIC_ORIGIN behind TLS reverse proxy
      const pw = prodProxy.get(PasswordService);
      const jwt = prodProxy.get(JwtService);
      const user = await prodDs.getRepository(UserEntity).insert({
        email: 'proxy-user@erp.example.com',
        fullName: 'Proxy User',
        role: 'ADMIN',
        permissions: ['orders.read'],
        passwordHash: await pw.hash('ProxyPass123!'),
        active: true,
      });
      const token = jwt.sign({ sub: user.id, email: user.email, role: 'ADMIN' });

      wsConn = await connectRawWebSocket({
        host: '127.0.0.1',
        port: info.port,
        pathWithQuery: '/ws/orders',
        headers: { Authorization: `Bearer ${token}`, Origin: 'https://erp.example.com' },
      });
      assert.equal(wsConn.upgraded, true, 'PUBLIC_ORIGIN must be accepted on WS upgrade in production posture');

      const blockedWs = await connectRawWebSocket({
        host: '127.0.0.1',
        port: info.port,
        pathWithQuery: '/ws/orders',
        headers: { Authorization: `Bearer ${token}`, Origin: 'https://other.example.com' },
      });
      assert.equal(blockedWs.upgraded, false);
      assert.equal(blockedWs.statusCode, 403);
    } finally {
      if (wsConn) wsConn.close();
      await prodProxy.close();
    }
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
  }
});

test('demo-fullstack: regression suite — per-user ticket/SSE caps, SSE ticket retry omission, realtime rateLimit, login password bounds/dummy verify, Admin User hooks, and direct createServer EventBus wiring', async () => {
  const { app, dataSource } = await createFullstackApp({
    database: ':memory:',
    realtimeRateLimitMax: 40,
    logger: { level: 'silent' },
  });

  try {
    const admin = await loginToken(app, DEMO_CREDENTIALS.admin.email, DEMO_CREDENTIALS.admin.password);
    const viewer = await loginToken(app, DEMO_CREDENTIALS.viewer.email, DEMO_CREDENTIALS.viewer.password);
    const adminHeaders = { Authorization: `Bearer ${admin.accessToken}` };
    const viewerHeaders = { Authorization: `Bearer ${viewer.accessToken}` };

    // 1. Login max password length (128) rejected with 400
    const longPwRes = await app.fetch('/api/auth/login', {
      method: 'POST',
      json: { email: DEMO_CREDENTIALS.admin.email, password: 'a'.repeat(129) },
    });
    assert.equal(longPwRes.status, 400);

    // 2. Dummy scrypt verify runs for unknown email (timing equalization)
    const passwordService = app.get(PasswordService);
    const origVerify = passwordService.verify.bind(passwordService);
    let verifyCount = 0;
    passwordService.verify = async (...args) => {
      verifyCount += 1;
      return origVerify(...args);
    };
    try {
      const unknownLogin = await app.fetch('/api/auth/login', {
        method: 'POST',
        json: { email: 'nonexistent@nulweld.dev', password: 'SomePassword123!' },
      });
      assert.equal(unknownLogin.status, 401);
      assert.equal(verifyCount, 1, 'PasswordService.verify must run with dummy scrypt hash for unknown users');
    } finally {
      passwordService.verify = origVerify;
    }

    // 3. Per-user ticket cap evicts ONLY that user's own bucket, never another user's ticket
    const hub = app.get(OrdersRealtimeHub);
    const viewerTicket = hub.issueTicket(viewer.user.id).ticket;
    const adminTickets = [];
    for (let i = 0; i < MAX_TICKETS_PER_USER + 3; i++) {
      adminTickets.push(hub.issueTicket(admin.user.id).ticket);
    }
    assert.equal(hub.consumeTicket(adminTickets[0]), null, 'Oldest ticket in user own bucket should be evicted');
    assert.equal(hub.consumeTicket(adminTickets[adminTickets.length - 1]), admin.user.id);
    assert.equal(
      hub.consumeTicket(viewerTicket),
      viewer.user.id,
      'Another user ticket must NEVER be evicted by a different user issuing tickets',
    );

    // 4. Ticket-authenticated SSE omits `retry:` while Bearer SSE includes `retry: 3000`,
    //    and per-user SSE subscriber cap (MAX_SSE_SUBSCRIBERS_PER_USER) returns 429 on excess streams
    const adminStreams = [];
    const aborts = [];
    try {
      for (let i = 0; i < MAX_SSE_SUBSCRIBERS_PER_USER; i++) {
        const tRes = await app.fetch('/api/orders/realtime-ticket', { method: 'POST', headers: adminHeaders });
        assert.equal(tRes.status, 200);
        const { ticket } = await tRes.json();
        const ac = new AbortController();
        aborts.push(ac);
        const sRes = await app.fetch(`/api/orders/stream?ticket=${encodeURIComponent(ticket)}`, {
          signal: ac.signal,
        });
        assert.equal(sRes.status, 200);
        const reader = sRes.body.getReader();
        const firstChunk = await reader.read();
        const text = new TextDecoder().decode(firstChunk.value || new Uint8Array());
        if (i === 0) {
          assert.equal(text.includes('retry:'), false, 'Single-use ticket SSE must NOT emit retry directive');
        }
        adminStreams.push(reader);
      }

      // 6th concurrent SSE stream for Admin must return 429 Too Many Requests
      const excessRes = await app.fetch('/api/orders/stream', { headers: adminHeaders });
      assert.equal(excessRes.status, 429);

      // Viewer (different user) can still open a Bearer SSE stream (and receives retry: 3000)
      const viewerAbort = new AbortController();
      aborts.push(viewerAbort);
      const viewerSse = await app.fetch('/api/orders/stream', {
        headers: viewerHeaders,
        signal: viewerAbort.signal,
      });
      assert.equal(viewerSse.status, 200);
      const vReader = viewerSse.body.getReader();
      const vChunk = await vReader.read();
      const vText = new TextDecoder().decode(vChunk.value || new Uint8Array());
      assert.match(vText, /retry:\s*3000/, 'Bearer-authenticated SSE should still include retry: 3000');
      await vReader.cancel().catch(() => {});
    } finally {
      for (const ac of aborts) ac.abort();
      for (const r of adminStreams) await r.cancel().catch(() => {});
    }

    // 5. Admin UserEntity beforeCreate & beforeUpdate hooks: normalize email, reject unknown permissions, sync role permissions
    const badPermCreate = await app.fetch('/admin/api/resources/users', {
      method: 'POST',
      headers: adminHeaders,
      json: {
        email: '  BadPerms@Nulweld.DEV ',
        fullName: 'Bad Perm User',
        role: 'VIEWER',
        permissions: ['super.root.everything'],
        active: true,
      },
    });
    assert.equal(badPermCreate.status, 400);

    const normCreate = await app.fetch('/admin/api/resources/users', {
      method: 'POST',
      headers: adminHeaders,
      json: {
        email: '  Promoted@Nulweld.DEV  ',
        fullName: 'Role Sync User',
        role: 'ADMIN',
        active: true,
      },
    });
    assert.equal(normCreate.status, 201);
    const createdUser = (await normCreate.json()).data;
    assert.equal(createdUser.email, 'promoted@nulweld.dev');
    assert.ok(createdUser.permissions.includes('orders.delete'));

    // Demoting ADMIN -> VIEWER without explicit permissions automatically syncs to VIEWER_PERMISSIONS
    const demoteRes = await app.fetch(`/admin/api/resources/users/${createdUser.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      json: {
        email: '  DEMOTED@Nulweld.DEV ',
        role: 'VIEWER',
      },
    });
    assert.equal(demoteRes.status, 200);
    const demotedUser = (await demoteRes.json()).data;
    assert.equal(demotedUser.email, 'demoted@nulweld.dev');
    assert.deepEqual([...demotedUser.permissions].sort(), [...VIEWER_PERMISSIONS].sort());

    const badPermPatch = await app.fetch(`/admin/api/resources/users/${createdUser.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      json: { permissions: ['not.a.real.permission'] },
    });
    assert.equal(badPermPatch.status, 400);
  } finally {
    await app.close();
  }

  // 6. Rate-limiting on /api/orders/realtime-ticket returns 429
  const { app: rlApp } = await createFullstackApp({
    database: ':memory:',
    realtimeRateLimitMax: 2,
    logger: { level: 'silent' },
  });
  try {
    const admin = await loginToken(rlApp, DEMO_CREDENTIALS.admin.email, DEMO_CREDENTIALS.admin.password);
    const headers = { Authorization: `Bearer ${admin.accessToken}` };
    assert.equal((await rlApp.fetch('/api/orders/realtime-ticket', { method: 'POST', headers })).status, 200);
    assert.equal((await rlApp.fetch('/api/orders/realtime-ticket', { method: 'POST', headers })).status, 200);
    assert.equal((await rlApp.fetch('/api/orders/realtime-ticket', { method: 'POST', headers })).status, 429);
  } finally {
    await rlApp.close();
  }

  // 7. Direct createServer(createAppModule(...)) wires EventBus in RuntimeLifecycleHook for Admin confirm-order broadcasts
  const DirectModule = createAppModule({ database: ':memory:' });
  const directApp = await createServer(DirectModule, { logger: { level: 'silent' } });
  try {
    const ds = directApp.get(DataSource);
    const pw = directApp.get(PasswordService);
    await seedDemoDatabase(ds, pw);
    const admin = await loginToken(directApp, DEMO_CREDENTIALS.admin.email, DEMO_CREDENTIALS.admin.password);
    const headers = { Authorization: `Bearer ${admin.accessToken}` };
    const orders = (await (await directApp.fetch('/admin/api/resources/orders', { headers })).json()).items;
    const draft = orders.find((o) => o.status === 'draft');
    assert.ok(draft);

    const emitted = [];
    const unsub = directApp.eventBus.on(ORDER_CHANGED_EVENT, (evt) => emitted.push(evt));
    try {
      const res = await directApp.fetch('/admin/api/resources/orders/actions/confirm-order', {
        method: 'POST',
        headers,
        json: { id: draft.id },
      });
      assert.equal(res.status, 200);
      assert.equal(emitted.length, 1, 'Direct createServer(AppModule) must wire EventBus for Admin confirm-order');
      assert.equal(emitted[0].type, 'order.confirmed');
      assert.equal(emitted[0].orderId, draft.id);
    } finally {
      unsub();
    }
  } finally {
    await directApp.close();
  }
});

test('demo-fullstack: H-3 single-port CSP allows exact importmap SHA-256 hashes and emits zero unauthorized inline scripts (SPA + SSR)', async () => {
  const realWebIndexPath = path.join(REPO_ROOT, 'apps', 'erp-web', 'index.html');
  const realIndexHtml = fs.readFileSync(realWebIndexPath, 'utf8');
  const tmpWebDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-csp-web-'));

  const parseScriptSrcTokens = (cspHeader) => {
    const directives = String(cspHeader || '')
      .split(';')
      .map((d) => d.trim())
      .filter(Boolean);
    const scriptDirective = directives.find((d) => d.toLowerCase().startsWith('script-src'));
    assert.ok(scriptDirective, `CSP header must contain script-src directive, got: ${cspHeader}`);
    return scriptDirective.split(/\s+/).slice(1);
  };

  const inspectReturnedHtmlAgainstCsp = (html, cspHeader, modeLabel) => {
    const scriptTokens = parseScriptSrcTokens(cspHeader);
    assert.equal(scriptTokens.includes("'self'"), true, `${modeLabel}: script-src must include 'self'`);
    assert.equal(scriptTokens.includes("'unsafe-inline'"), false, `${modeLabel}: script-src must NEVER allow 'unsafe-inline'`);
    assert.equal(scriptTokens.includes("'unsafe-eval'"), false, `${modeLabel}: script-src must NEVER allow 'unsafe-eval'`);

    const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let importMapCount = 0;
    let jsonStateCount = 0;
    let match;
    while ((match = scriptRe.exec(html)) !== null) {
      const attrs = match[1] || '';
      const body = match[2] || '';
      const hasSrc = /\bsrc\s*=/i.test(attrs);
      const typeMatch = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
      const scriptType = (typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3] ?? '').trim().toLowerCase();

      if (hasSrc) {
        continue;
      }
      if (scriptType === 'importmap') {
        importMapCount += 1;
        const normalized = body.replace(/\r\n?/g, '\n');
        const expectedHash = `'sha256-${crypto.createHash('sha256').update(normalized, 'utf8').digest('base64')}'`;
        assert.ok(
          scriptTokens.includes(expectedHash),
          `${modeLabel}: script-src must include SHA-256 hash ${expectedHash} for <script type="importmap"> (got: ${scriptTokens.join(' ')})`,
        );
      } else if (scriptType === 'application/json') {
        jsonStateCount += 1;
        assert.doesNotThrow(() => JSON.parse(body), `${modeLabel}: JSON state script must contain valid JSON`);
      } else {
        assert.fail(
          `${modeLabel}: Found unauthorized executable inline <script${attrs}> in single-port HTML under strict CSP`,
        );
      }
    }

    assert.ok(importMapCount >= 1, `${modeLabel}: Expected at least one <script type="importmap"> block`);
    return { importMapCount, jsonStateCount };
  };

  try {
    fs.writeFileSync(path.join(tmpWebDir, 'index.html'), realIndexHtml, 'utf8');

    // 1. Single-port SPA mode
    const { app: spaApp } = await createFullstackApp({
      database: ':memory:',
      renderMode: 'spa',
      webDir: tmpWebDir,
      logger: { level: 'silent' },
    });
    try {
      const spaRes = await spaApp.fetch('/');
      assert.equal(spaRes.status, 200);
      const spaHtml = await spaRes.text();
      inspectReturnedHtmlAgainstCsp(spaHtml, spaRes.headers.get('content-security-policy'), 'SPA');
    } finally {
      await spaApp.close();
    }

    // 2. Single-port SSR mode (ssrStateMode: 'json')
    const { app: ssrApp } = await createFullstackApp({
      database: ':memory:',
      renderMode: 'ssr',
      webDir: tmpWebDir,
      logger: { level: 'silent' },
    });
    try {
      const ssrRes = await ssrApp.fetch('/');
      assert.equal(ssrRes.status, 200);
      const ssrHtml = await ssrRes.text();
      const { jsonStateCount } = inspectReturnedHtmlAgainstCsp(
        ssrHtml,
        ssrRes.headers.get('content-security-policy'),
        'SSR',
      );
      assert.ok(
        jsonStateCount >= 1 && ssrHtml.includes('type="application/json"'),
        'SSR mode must serialize hydration state inside <script type="application/json">',
      );
    } finally {
      await ssrApp.close();
    }
  } finally {
    fs.rmSync(tmpWebDir, { recursive: true, force: true });
  }
});

test('demo-fullstack: H-4 WebSocket global/per-user caps, disconnect cleanup, and Bearer upgrade rate limiting', async () => {
  assert.equal(MAX_WS_CLIENTS, 200);
  assert.equal(MAX_WS_CLIENTS_PER_USER, 5);

  // 1. Per-user (2) and global (3) WS caps + disconnect cleanup
  const { app } = await createFullstackApp({
    database: ':memory:',
    maxWsClients: 3,
    maxWsClientsPerUser: 2,
    realtimeRateLimitMax: 50,
    logger: { level: 'silent' },
  });
  const info = await app.listen({ port: 0, host: '127.0.0.1' });
  const openSockets = [];

  try {
    const admin = await loginToken(app, DEMO_CREDENTIALS.admin.email, DEMO_CREDENTIALS.admin.password);
    const viewer = await loginToken(app, DEMO_CREDENTIALS.viewer.email, DEMO_CREDENTIALS.viewer.password);
    const adminHeaders = { Authorization: `Bearer ${admin.accessToken}` };
    const viewerHeaders = { Authorization: `Bearer ${viewer.accessToken}` };
    const hub = app.get(OrdersRealtimeHub);

    const a1 = await connectRawWebSocket({ host: '127.0.0.1', port: info.port, pathWithQuery: '/ws/orders', headers: adminHeaders });
    const a2 = await connectRawWebSocket({ host: '127.0.0.1', port: info.port, pathWithQuery: '/ws/orders', headers: adminHeaders });
    openSockets.push(a1, a2);
    assert.equal(a1.upgraded, true);
    assert.equal(a2.upgraded, true);
    await a1.nextMessage(2000);
    await a2.nextMessage(2000);
    assert.equal(hub.getActiveWsClientCount(admin.user.id), 2);

    // 3rd concurrent WS connection for Admin exceeds maxWsClientsPerUser (2)
    const a3 = await connectRawWebSocket({ host: '127.0.0.1', port: info.port, pathWithQuery: '/ws/orders', headers: adminHeaders });
    assert.equal(a3.upgraded, false, 'Exceeding per-user WS cap must reject upgrade');
    assert.ok(a3.statusCode === 429 || a3.statusCode === 403, `Expected 429 or 403, got ${a3.statusCode}`);
    assert.throws(() => hub.assertWsCapacity(admin.user.id), /Maximum concurrent WebSocket connections per user/);

    // Viewer opens 1st connection -> brings global total to 3 (maxWsClients)
    const v1 = await connectRawWebSocket({ host: '127.0.0.1', port: info.port, pathWithQuery: '/ws/orders', headers: viewerHeaders });
    openSockets.push(v1);
    assert.equal(v1.upgraded, true);
    await v1.nextMessage(2000);
    assert.equal(hub.getActiveWsClientCount(), 3);

    // Viewer's 2nd connection exceeds global maxWsClients (3) even though viewer has only 1 (< 2)
    const v2 = await connectRawWebSocket({ host: '127.0.0.1', port: info.port, pathWithQuery: '/ws/orders', headers: viewerHeaders });
    assert.equal(v2.upgraded, false, 'Exceeding global WS cap must reject upgrade');
    assert.ok(v2.statusCode === 503 || v2.statusCode === 403, `Expected 503 or 403, got ${v2.statusCode}`);
    assert.throws(() => hub.assertWsCapacity(viewer.user.id), /Maximum concurrent WebSocket client limit/);

    // Closing one Admin socket frees the slot cleanly in onDisconnect
    a1.close();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(hub.getActiveWsClientCount(admin.user.id), 1);
    assert.equal(hub.getActiveWsClientCount(), 2);

    const v2Retry = await connectRawWebSocket({ host: '127.0.0.1', port: info.port, pathWithQuery: '/ws/orders', headers: viewerHeaders });
    openSockets.push(v2Retry);
    assert.equal(v2Retry.upgraded, true, 'Closing a socket must free WS capacity for new connections');
  } finally {
    for (const ws of openSockets) {
      try { ws.close(); } catch {}
    }
    await app.close();
  }

  // 2. Bearer WebSocket upgrade handshakes cannot bypass realtime rate limiting
  const { app: rlApp } = await createFullstackApp({
    database: ':memory:',
    realtimeRateLimitMax: 2,
    maxWsClientsPerUser: 10,
    logger: { level: 'silent' },
  });
  const rlInfo = await rlApp.listen({ port: 0, host: '127.0.0.1' });
  const rlSockets = [];
  try {
    const admin = await loginToken(rlApp, DEMO_CREDENTIALS.admin.email, DEMO_CREDENTIALS.admin.password);
    const headers = { Authorization: `Bearer ${admin.accessToken}` };

    const ws1 = await connectRawWebSocket({ host: '127.0.0.1', port: rlInfo.port, pathWithQuery: '/ws/orders', headers });
    const ws2 = await connectRawWebSocket({ host: '127.0.0.1', port: rlInfo.port, pathWithQuery: '/ws/orders', headers });
    rlSockets.push(ws1, ws2);
    assert.equal(ws1.upgraded, true);
    assert.equal(ws2.upgraded, true);

    const ws3 = await connectRawWebSocket({ host: '127.0.0.1', port: rlInfo.port, pathWithQuery: '/ws/orders', headers });
    assert.equal(ws3.upgraded, false, '3rd Bearer WS upgrade must be rate limited');
    assert.ok(ws3.statusCode === 429 || ws3.statusCode === 403, `Expected 429 or 403, got ${ws3.statusCode}`);
  } finally {
    for (const ws of rlSockets) {
      try { ws.close(); } catch {}
    }
    await rlApp.close();
  }
});

test('demo-fullstack: M-39 Admin user deactivation, permission downgrade, and deletion immediately revoke live WS, SSE, and pending tickets', async () => {
  const { app, dataSource } = await createFullstackApp({
    database: ':memory:',
    logger: { level: 'silent' },
  });
  const info = await app.listen({ port: 0, host: '127.0.0.1' });
  const baseUrl = `http://127.0.0.1:${info.port}`;
  const openSockets = [];
  const sseAborts = [];

  try {
    const admin = await loginToken(app, DEMO_CREDENTIALS.admin.email, DEMO_CREDENTIALS.admin.password);
    const viewer = await loginToken(app, DEMO_CREDENTIALS.viewer.email, DEMO_CREDENTIALS.viewer.password);
    const adminHeaders = { Authorization: `Bearer ${admin.accessToken}` };
    const viewerHeaders = { Authorization: `Bearer ${viewer.accessToken}` };

    // 1. Open live WS + live SSE + pending ticket for Viewer
    const viewerWs = await connectRawWebSocket({
      host: '127.0.0.1',
      port: info.port,
      pathWithQuery: '/ws/orders',
      headers: viewerHeaders,
    });
    openSockets.push(viewerWs);
    assert.equal(viewerWs.upgraded, true);
    await viewerWs.nextMessage(2000);

    const viewerSseAbort = new AbortController();
    sseAborts.push(viewerSseAbort);
    const viewerSseRes = await fetch(`${baseUrl}/api/orders/stream`, {
      headers: viewerHeaders,
      signal: viewerSseAbort.signal,
    });
    assert.equal(viewerSseRes.status, 200);
    const sseReader = viewerSseRes.body.getReader();
    const firstChunk = await sseReader.read();
    assert.equal(firstChunk.done, false);

    const ticketRes = await fetch(`${baseUrl}/api/orders/realtime-ticket`, {
      method: 'POST',
      headers: viewerHeaders,
    });
    assert.equal(ticketRes.status, 200);
    const { ticket: pendingTicket } = await ticketRes.json();

    // Admin deactivates Viewer via /admin/api/resources/users/:id
    const deactivateRes = await app.fetch(`/admin/api/resources/users/${viewer.user.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      json: { active: false },
    });
    assert.equal(deactivateRes.status, 200);

    // Live WS must close with code 4001 ('Session revoked')
    const closeInfo = await viewerWs.waitForClose(2000);
    assert.equal(closeInfo.code, 4001);
    assert.equal(closeInfo.reason, 'Session revoked');

    // Live SSE stream must terminate cleanly (done === true)
    const endRead = await Promise.race([
      sseReader.read(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('SSE stream did not terminate after revocation')), 2000)),
    ]);
    assert.equal(endRead.done, true, 'SSE stream must close immediately when user is deactivated via Admin');

    // Pending ticket must have been invalidated
    const hub = app.get(OrdersRealtimeHub);
    assert.equal(hub.consumeTicket(pendingTicket), null, 'Pending tickets must be revoked on user deactivation');

    // 2. Permission downgrade (removing orders.read) via Admin also revokes live WS
    const pw = app.get(PasswordService);
    const jwt = app.get(JwtService);
    const tempUser = await dataSource.getRepository(UserEntity).insert({
      email: 'downgrade-me@nulweld.dev',
      fullName: 'Downgrade User',
      role: 'VIEWER',
      permissions: ['orders.read', 'customers.read'],
      passwordHash: await pw.hash('TempPass123!'),
      active: true,
    });
    const tempToken = jwt.sign({ sub: tempUser.id, email: tempUser.email, role: 'VIEWER' });
    const tempWs = await connectRawWebSocket({
      host: '127.0.0.1',
      port: info.port,
      pathWithQuery: '/ws/orders',
      headers: { Authorization: `Bearer ${tempToken}` },
    });
    openSockets.push(tempWs);
    assert.equal(tempWs.upgraded, true);
    await tempWs.nextMessage(2000);

    const downgradeRes = await app.fetch(`/admin/api/resources/users/${tempUser.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      json: { permissions: ['customers.read'] },
    });
    assert.equal(downgradeRes.status, 200);
    const downgradeClose = await tempWs.waitForClose(2000);
    assert.equal(downgradeClose.code, 4001);

    // 3. Re-grant orders.read, connect WS, then DELETE user via Admin -> revokes live WS
    await app.fetch(`/admin/api/resources/users/${tempUser.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      json: { permissions: ['orders.read'] },
    });
    const tempWs2 = await connectRawWebSocket({
      host: '127.0.0.1',
      port: info.port,
      pathWithQuery: '/ws/orders',
      headers: { Authorization: `Bearer ${tempToken}` },
    });
    openSockets.push(tempWs2);
    assert.equal(tempWs2.upgraded, true);
    await tempWs2.nextMessage(2000);

    const delRes = await app.fetch(`/admin/api/resources/users/${tempUser.id}`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    assert.equal(delRes.status, 200);
    const delClose = await tempWs2.waitForClose(2000);
    assert.equal(delClose.code, 4001);
  } finally {
    for (const ac of sseAborts) ac.abort();
    for (const ws of openSockets) {
      try { ws.close(); } catch {}
    }
    await app.close();
  }
});

test('demo-fullstack: M-40 Admin OrderEntity enforces domain invariants & broadcasts realtime events; Apps Low rejects empty PATCH & gates withDeleted', async () => {
  const { app } = await createFullstackApp({
    database: ':memory:',
    logger: { level: 'silent' },
  });

  try {
    const admin = await loginToken(app, DEMO_CREDENTIALS.admin.email, DEMO_CREDENTIALS.admin.password);
    const viewer = await loginToken(app, DEMO_CREDENTIALS.viewer.email, DEMO_CREDENTIALS.viewer.password);
    const adminHeaders = { Authorization: `Bearer ${admin.accessToken}` };
    const viewerHeaders = { Authorization: `Bearer ${viewer.accessToken}` };

    const { items: customers } = await (await app.fetch('/api/customers', { headers: adminHeaders })).json();
    const customer = customers[0];

    const emitted = [];
    const unsub = app.eventBus.on(ORDER_CHANGED_EVENT, (evt) => emitted.push(evt));

    try {
      // 1. Admin OrderEntity beforeCreate rejects non-draft status and negative/oversized totalAmount
      const badStatusCreate = await app.fetch('/admin/api/resources/orders', {
        method: 'POST',
        headers: adminHeaders,
        json: {
          orderNumber: 'ORD-ADMIN-BAD-STATUS',
          customerId: customer.id,
          status: 'shipped',
          totalAmount: '100.00',
          currency: 'EUR',
        },
      });
      assert.equal(badStatusCreate.status, 400);

      const negTotalCreate = await app.fetch('/admin/api/resources/orders', {
        method: 'POST',
        headers: adminHeaders,
        json: {
          orderNumber: 'ORD-ADMIN-NEG',
          customerId: customer.id,
          status: 'draft',
          totalAmount: '-25.00',
          currency: 'EUR',
        },
      });
      assert.equal(negTotalCreate.status, 400);

      const overTotalCreate = await app.fetch('/admin/api/resources/orders', {
        method: 'POST',
        headers: adminHeaders,
        json: {
          orderNumber: 'ORD-ADMIN-OVER',
          customerId: customer.id,
          status: 'draft',
          totalAmount: '1000000000.00',
          currency: 'EUR',
        },
      });
      assert.equal(overTotalCreate.status, 400);

      // Valid Admin create succeeds and emits order.created
      const createRes = await app.fetch('/admin/api/resources/orders', {
        method: 'POST',
        headers: adminHeaders,
        json: {
          orderNumber: 'ORD-ADMIN-LIVE-1',
          customerId: customer.id,
          status: 'draft',
          totalAmount: '250.5',
          currency: 'EUR',
        },
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()).data;
      assert.equal(created.totalAmount, '250.50');
      assert.equal(emitted.at(-1)?.type, 'order.created');
      assert.equal(emitted.at(-1)?.orderId, created.id);

      // 2. Admin OrderEntity beforeUpdate rejects invalid transitions (draft -> shipped), negative total, and currency change on non-draft
      const skipToShipped = await app.fetch(`/admin/api/resources/orders/${created.id}`, {
        method: 'PATCH',
        headers: adminHeaders,
        json: { status: 'shipped' },
      });
      assert.equal(skipToShipped.status, 400);

      const negPatch = await app.fetch(`/admin/api/resources/orders/${created.id}`, {
        method: 'PATCH',
        headers: adminHeaders,
        json: { totalAmount: '-1.00' },
      });
      assert.equal(negPatch.status, 400);

      // Valid draft -> confirmed update succeeds and emits order.confirmed
      const confirmPatch = await app.fetch(`/admin/api/resources/orders/${created.id}`, {
        method: 'PATCH',
        headers: adminHeaders,
        json: { status: 'confirmed' },
      });
      assert.equal(confirmPatch.status, 200);
      assert.equal(emitted.at(-1)?.type, 'order.confirmed');
      assert.equal(emitted.at(-1)?.status, 'confirmed');

      // Cannot downgrade confirmed -> draft or change currency once confirmed
      const downgradeDraft = await app.fetch(`/admin/api/resources/orders/${created.id}`, {
        method: 'PATCH',
        headers: adminHeaders,
        json: { status: 'draft' },
      });
      assert.equal(downgradeDraft.status, 400);

      const changeCurrOnConfirmed = await app.fetch(`/admin/api/resources/orders/${created.id}`, {
        method: 'PATCH',
        headers: adminHeaders,
        json: { currency: 'USD' },
      });
      assert.equal(changeCurrOnConfirmed.status, 400);

      // 3. Admin soft-delete emits order.deleted, and restore emits order.restored
      const delRes = await app.fetch(`/admin/api/resources/orders/${created.id}`, {
        method: 'DELETE',
        headers: adminHeaders,
      });
      assert.equal(delRes.status, 200);
      assert.equal(emitted.at(-1)?.type, 'order.deleted');
      assert.equal(emitted.at(-1)?.orderId, created.id);

      const restoreRes = await app.fetch(`/admin/api/resources/orders/${created.id}/restore`, {
        method: 'POST',
        headers: adminHeaders,
      });
      assert.equal(restoreRes.status, 200);
      assert.equal(emitted.at(-1)?.type, 'order.restored');
      assert.equal(emitted.at(-1)?.orderId, created.id);

      // 4. Apps Low: OrdersService.update rejects empty PATCH payloads ({} and { version }) without version bump or event
      const beforeEmptyGet = await (await app.fetch(`/api/orders/${created.id}`, { headers: adminHeaders })).json();
      const eventsBeforeEmpty = emitted.length;

      const emptyPatch1 = await app.fetch(`/api/orders/${created.id}`, {
        method: 'PATCH',
        headers: adminHeaders,
        json: {},
      });
      assert.equal(emptyPatch1.status, 400);

      const emptyPatch2 = await app.fetch(`/api/orders/${created.id}`, {
        method: 'PATCH',
        headers: adminHeaders,
        json: { version: beforeEmptyGet.version },
      });
      assert.equal(emptyPatch2.status, 400);

      const afterEmptyGet = await (await app.fetch(`/api/orders/${created.id}`, { headers: adminHeaders })).json();
      assert.equal(afterEmptyGet.version, beforeEmptyGet.version, 'Empty PATCH must not bump optimistic lock version');
      assert.equal(emitted.length, eventsBeforeEmpty, 'Empty PATCH must not emit a spurious order.updated event');

      // 5. Apps Low: GET /api/orders?withDeleted=true is gated behind orders.write or orders.delete
      const viewerWithDeleted = await app.fetch('/api/orders?withDeleted=true', { headers: viewerHeaders });
      assert.equal(viewerWithDeleted.status, 403, 'Viewer without orders.write/orders.delete must get 403 on withDeleted=true');

      const viewerActiveOnly = await app.fetch('/api/orders?withDeleted=false', { headers: viewerHeaders });
      assert.equal(viewerActiveOnly.status, 200);

      const adminWithDeleted = await app.fetch('/api/orders?withDeleted=true', { headers: adminHeaders });
      assert.equal(adminWithDeleted.status, 200);
    } finally {
      unsub();
    }
  } finally {
    await app.close();
  }
});

test('demo-fullstack: H-15 regression — Admin Order PATCH enforces orders.confirm RBAC, locks totalAmount after draft, and emits order.confirmed', async () => {
  const { app, dataSource } = await createFullstackApp({
    database: ':memory:',
    logger: { level: 'silent' },
  });

  try {
    const admin = await loginToken(app, DEMO_CREDENTIALS.admin.email, DEMO_CREDENTIALS.admin.password);
    const adminHeaders = { Authorization: `Bearer ${admin.accessToken}` };

    const pw = app.get(PasswordService);
    const jwt = app.get(JwtService);
    const editorUser = await dataSource.getRepository(UserEntity).insert({
      email: 'admin-orders-editor@nulweld.dev',
      fullName: 'Orders Editor Without Confirm',
      role: 'VIEWER',
      permissions: ['admin.access', 'admin.orders.read', 'admin.orders.write'],
      passwordHash: await pw.hash('EditorPass123!'),
      active: true,
    });
    const editorToken = jwt.sign({
      sub: editorUser.id,
      email: editorUser.email,
      fullName: editorUser.fullName,
      role: editorUser.role,
      permissions: editorUser.permissions,
    });
    const editorHeaders = { Authorization: `Bearer ${editorToken}` };

    const { items: customers } = await (await app.fetch('/api/customers', { headers: adminHeaders })).json();
    const customer = customers[0];

    const emitted = [];
    const unsub = app.eventBus.on(ORDER_CHANGED_EVENT, (evt) => emitted.push(evt));

    try {
      // Create a fresh draft order via Admin
      const createRes = await app.fetch('/admin/api/resources/orders', {
        method: 'POST',
        headers: adminHeaders,
        json: {
          orderNumber: 'ORD-H15-RBAC-1',
          customerId: customer.id,
          status: 'draft',
          totalAmount: '150.00',
          currency: 'EUR',
        },
      });
      assert.equal(createRes.status, 201);
      const draft = (await createRes.json()).data;

      // 1. Editor with admin.orders.write (lacking orders.confirm) CANNOT confirm via PATCH
      const eventsBeforeBypass = emitted.length;
      const bypassConfirm = await app.fetch(`/admin/api/resources/orders/${draft.id}`, {
        method: 'PATCH',
        headers: editorHeaders,
        json: { status: 'confirmed' },
      });
      assert.equal(bypassConfirm.status, 403, 'PATCH draft->confirmed without orders.confirm must return 403');
      assert.equal(emitted.length, eventsBeforeBypass, 'Blocked confirm PATCH must not emit realtime event');

      // Editor CAN still mutate totalAmount while order is in draft status
      const draftTotalUpdate = await app.fetch(`/admin/api/resources/orders/${draft.id}`, {
        method: 'PATCH',
        headers: editorHeaders,
        json: { totalAmount: '175.50' },
      });
      assert.equal(draftTotalUpdate.status, 200);
      assert.equal((await draftTotalUpdate.json()).data.totalAmount, '175.50');
      assert.equal(emitted.at(-1)?.type, 'order.updated');

      // 2. Admin WITH orders.confirm CAN confirm via PATCH and it MUST emit 'order.confirmed'
      const confirmRes = await app.fetch(`/admin/api/resources/orders/${draft.id}`, {
        method: 'PATCH',
        headers: adminHeaders,
        json: { status: 'confirmed' },
      });
      assert.equal(confirmRes.status, 200);
      assert.equal(emitted.at(-1)?.type, 'order.confirmed', 'Admin PATCH draft->confirmed must emit order.confirmed');
      assert.equal(emitted.at(-1)?.status, 'confirmed');

      // 3. Once confirmed, changing totalAmount MUST be rejected with 400
      const confirmedTotalPatch = await app.fetch(`/admin/api/resources/orders/${draft.id}`, {
        method: 'PATCH',
        headers: adminHeaders,
        json: { totalAmount: '999.00' },
      });
      assert.equal(confirmedTotalPatch.status, 400, 'Changing totalAmount on confirmed order must return 400');

      // Re-sending unchanged totalAmount alongside notes on a confirmed order remains allowed
      const sameTotalNotesPatch = await app.fetch(`/admin/api/resources/orders/${draft.id}`, {
        method: 'PATCH',
        headers: adminHeaders,
        json: { totalAmount: '175.50', notes: 'Confirmed note' },
      });
      assert.equal(sameTotalNotesPatch.status, 200);
      assert.equal(emitted.at(-1)?.type, 'order.updated');

      // 4. Transition confirmed -> shipped, then verify totalAmount mutation is rejected with 400
      const shipRes = await app.fetch(`/admin/api/resources/orders/${draft.id}`, {
        method: 'PATCH',
        headers: adminHeaders,
        json: { status: 'shipped' },
      });
      assert.equal(shipRes.status, 200);
      assert.equal(emitted.at(-1)?.type, 'order.updated');

      const shippedTotalPatch = await app.fetch(`/admin/api/resources/orders/${draft.id}`, {
        method: 'PATCH',
        headers: adminHeaders,
        json: { totalAmount: '1.00' },
      });
      assert.equal(shippedTotalPatch.status, 400, 'Changing totalAmount on shipped order must return 400');

      // 5. Create another draft, cancel it, then verify totalAmount mutation is rejected with 400
      const cancelOrderRes = await app.fetch('/admin/api/resources/orders', {
        method: 'POST',
        headers: adminHeaders,
        json: {
          orderNumber: 'ORD-H15-CANCEL-1',
          customerId: customer.id,
          status: 'draft',
          totalAmount: '80.00',
          currency: 'EUR',
        },
      });
      assert.equal(cancelOrderRes.status, 201);
      const cancelDraft = (await cancelOrderRes.json()).data;

      const cancelPatch = await app.fetch(`/admin/api/resources/orders/${cancelDraft.id}`, {
        method: 'PATCH',
        headers: adminHeaders,
        json: { status: 'cancelled' },
      });
      assert.equal(cancelPatch.status, 200);

      const cancelledTotalPatch = await app.fetch(`/admin/api/resources/orders/${cancelDraft.id}`, {
        method: 'PATCH',
        headers: adminHeaders,
        json: { totalAmount: '0.01' },
      });
      assert.equal(cancelledTotalPatch.status, 400, 'Changing totalAmount on cancelled order must return 400');
    } finally {
      unsub();
    }
  } finally {
    await app.close();
  }
});

test('demo-fullstack: M-29 regression — GET /api/customers gates order aggregate query & metrics on orders.read permission', async () => {
  const { app, dataSource } = await createFullstackApp({
    database: ':memory:',
    logger: { level: 'silent' },
  });

  try {
    const passwordService = app.get(PasswordService);
    const jwtService = app.get(JwtService);

    // Create an active user with ONLY `customers.read` (lacking `orders.read`)
    const crmUser = await dataSource.getRepository(UserEntity).insert({
      email: 'crm-only@nulweld.dev',
      fullName: 'CRM Only User',
      role: 'VIEWER',
      permissions: ['customers.read'],
      passwordHash: await passwordService.hash('CrmOnlyPass123!'),
      active: true,
    });
    const crmToken = jwtService.sign({
      sub: crmUser.id,
      email: crmUser.email,
      fullName: crmUser.fullName,
      role: crmUser.role,
      permissions: ['customers.read'],
    });

    // Spy on dataSource.query to verify the orders aggregate SQL is never executed without orders.read
    const executedSql = [];
    const origQuery = dataSource.query.bind(dataSource);
    dataSource.query = async (sql, params) => {
      executedSql.push(String(sql));
      return origQuery(sql, params);
    };

    try {
      const crmRes = await app.fetch('/api/customers', {
        headers: { Authorization: `Bearer ${crmToken}` },
      });
      assert.equal(crmRes.status, 200);
      const crmBody = await crmRes.json();
      assert.equal(crmBody.items.length, 3);
      for (const item of crmBody.items) {
        assert.equal('orderCount' in item, false, 'orderCount must be omitted without orders.read');
        assert.equal('orderVolume' in item, false, 'orderVolume must be omitted without orders.read');
        assert.equal('primaryCurrency' in item, false, 'primaryCurrency must be omitted without orders.read');
        assert.equal('orderTotalsByCurrency' in item, false, 'orderTotalsByCurrency must be omitted without orders.read');
      }
      assert.equal(
        executedSql.some((q) => /FROM\s+orders\b/i.test(q)),
        false,
        'Orders aggregate SQL must not execute when caller lacks orders.read',
      );

      // Contrast: user WITH both customers.read and orders.read receives full order summary metrics
      const viewerAuth = await loginToken(app, DEMO_CREDENTIALS.viewer.email, DEMO_CREDENTIALS.viewer.password);
      executedSql.length = 0;
      const viewerRes = await app.fetch('/api/customers', {
        headers: { Authorization: `Bearer ${viewerAuth.accessToken}` },
      });
      assert.equal(viewerRes.status, 200);
      const viewerBody = await viewerRes.json();
      assert.equal(viewerBody.items.length, 3);
      assert.ok(
        viewerBody.items.some((item) => typeof item.orderCount === 'number' && item.orderCount > 0),
        'Caller with orders.read should receive orderCount and volume metrics',
      );
      for (const item of viewerBody.items) {
        assert.equal('orderCount' in item, true);
        assert.equal('orderVolume' in item, true);
        assert.equal('primaryCurrency' in item, true);
        assert.equal('orderTotalsByCurrency' in item, true);
      }
      assert.equal(
        executedSql.some((q) => /FROM\s+orders\b/i.test(q)),
        true,
        'Orders aggregate SQL should execute when caller has orders.read',
      );
    } finally {
      dataSource.query = origQuery;
    }
  } finally {
    await app.close();
  }
});

test('L-15 regression: apps/erp-api/app.module.ts remains importable when NULWELD_RENDER_MODE=ssr without NULWELD_WEB_DIR while direct createAppModule() still fails fast', () => {
  const tmpWebDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-l15-ssr-'));
  try {
    fs.writeFileSync(
      path.join(tmpWebDir, 'index.html'),
      '<!doctype html><html><body><div id="app"><!--ssr-outlet--></div><!--ssr-state--></body></html>',
      'utf8',
    );

    const childEnv = { ...process.env, NULWELD_RENDER_MODE: 'ssr' };
    delete childEnv.NULWELD_WEB_DIR;

    const script = `
      import assert from 'node:assert/strict';
      const mod = await import('./apps/erp-api/app.module.ts');
      assert.equal(mod.AppModule, null, 'Default AppModule export should be null when SSR env lacks web root');
      assert.equal(mod.default, null);
      assert.equal(typeof mod.createAppModule, 'function');
      assert.equal(typeof mod.createFullstackApp, 'function');
      assert.throws(() => mod.createAppModule(), /SSR configuration error/i);
      const { app } = await mod.createFullstackApp({
        database: ':memory:',
        webDir: ${JSON.stringify(tmpWebDir)},
        logger: { level: 'silent' },
      });
      try {
        const res = await app.fetch('/');
        assert.equal(res.status, 200);
      } finally {
        await app.close();
      }
      console.log('L15_OK');
    `;

    const stdout = execFileSync(
      process.execPath,
      ['--import', './packages/server/register.mjs', '--input-type=module', '-e', script],
      { cwd: REPO_ROOT, env: childEnv, encoding: 'utf8' },
    );
    assert.ok(stdout.includes('L15_OK'), `Unexpected child output: ${stdout}`);
  } finally {
    fs.rmSync(tmpWebDir, { recursive: true, force: true });
  }
});
