import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '@nulweld/web';
import { nulweldUI } from '@nulweld/ui';
import { FullstackApp } from './app.tsx';
import { CreateOrderFormSchema, connectOrdersRealtime, setAuthToken } from './api.ts';

test('erp-web: renders FullstackApp SSR shell, conditionally hides /__devtools outside demoMode, and re-exports shared schema', () => {
  const prodHtml = createApp(FullstackApp)
    .use(nulweldUI({ theme: 'default' }))
    .renderToString({ ssrState: { initialPath: '/', demoMode: false } });
  assert.ok(prodHtml.includes('Nulweld'), 'Expected rendered SSR markup from FullstackApp');
  assert.equal(prodHtml.includes('/__devtools'), false, 'DevTools link must not render when demoMode is false');

  const demoHtml = createApp(FullstackApp)
    .use(nulweldUI({ theme: 'default' }))
    .renderToString({ ssrState: { initialPath: '/', demoMode: true } });
  assert.ok(demoHtml.includes('/__devtools'), 'DevTools link should render when demoMode is true');

  const res = CreateOrderFormSchema.safeParse({
    orderNumber: 'ORD-2026-2001',
    customerId: '11111111-1111-4111-8111-111111111111',
    currency: 'USD',
    sku: 'SKU-42',
    description: 'Precision Servo',
    quantity: 3,
    unitPrice: 99.5,
  });
  assert.equal(res.ok, true);

  const overMax = CreateOrderFormSchema.safeParse({
    orderNumber: 'ORD-2026-2002',
    customerId: '11111111-1111-4111-8111-111111111111',
    currency: 'USD',
    sku: 'SKU-42',
    description: 'Precision Servo',
    quantity: 1_000_001,
    unitPrice: 99.5,
  });
  assert.equal(overMax.ok, false);
});

test('erp-web: connectOrdersRealtime reconnects SSE with fresh tickets and halts on 401/403', async () => {
  const prevFetch = globalThis.fetch;
  const prevEventSource = globalThis.EventSource;
  const prevWebSocket = globalThis.WebSocket;
  const prevSetTimeout = globalThis.setTimeout;

  const createdSources: Array<{ url: string; closed: boolean; emit: (type: string) => void }> = [];
  let ticketCalls = 0;

  class MockEventSource {
    url: string;
    closed = false;
    listeners = new Map<string, Set<(ev: any) => void>>();
    constructor(url: string) {
      this.url = url;
      createdSources.push({
        url,
        get closed() {
          return self.closed;
        },
        emit: (type: string) => {
          for (const fn of this.listeners.get(type) || []) fn({});
        },
      });
      const self = this;
    }
    addEventListener(type: string, fn: (ev: any) => void) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type)!.add(fn);
    }
    close() {
      this.closed = true;
    }
  }

  let mode: 'ok' | 'unauth' = 'ok';
  globalThis.fetch = (async () => {
    ticketCalls += 1;
    if (mode === 'unauth') {
      return new Response(JSON.stringify({ status: 401, detail: 'Unauthorized' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ticket: `ticket-${ticketCalls}`, expiresIn: 30 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  globalThis.EventSource = MockEventSource as unknown as typeof EventSource;
  (globalThis as any).WebSocket = undefined;
  // Speed up exponential backoff timer during test
  globalThis.setTimeout = ((fn: (...args: any[]) => void) => prevSetTimeout(fn, 10)) as typeof setTimeout;
  setAuthToken('dummy-token');

  try {
    const statuses: string[] = [];
    const handle = connectOrdersRealtime('dummy-token', {
      onStatusChange: (s) => statuses.push(s.sse),
      onOrderEvent: () => {},
    });

    await new Promise((r) => prevSetTimeout(r, 30));
    assert.equal(createdSources.length, 1);
    assert.ok(createdSources[0].url.includes('ticket-1'));

    // Simulate connected, then dropped SSE stream -> must close old EventSource and reconnect with fresh ticket-2
    createdSources[0].emit('connected');
    assert.equal(statuses[statuses.length - 1], 'connected');
    createdSources[0].emit('error');
    assert.equal(createdSources[0].closed, true);

    await new Promise((r) => prevSetTimeout(r, 50));
    assert.equal(createdSources.length, 2, 'SSE must reconnect with a fresh ticket after error');
    assert.ok(createdSources[1].url.includes('ticket-2'));

    // Now revoke auth (401) and drop stream -> must halt reconnects without creating a 3rd EventSource
    mode = 'unauth';
    const callsBeforeRevoke = ticketCalls;
    createdSources[1].emit('error');
    await new Promise((r) => prevSetTimeout(r, 80));
    assert.equal(createdSources.length, 2, 'SSE must halt reconnecting on 401/403');
    assert.equal(ticketCalls, callsBeforeRevoke + 1, 'Should not keep polling ticket endpoint after 401');

    handle.close();
  } finally {
    setAuthToken(null);
    globalThis.fetch = prevFetch;
    globalThis.EventSource = prevEventSource;
    globalThis.WebSocket = prevWebSocket;
    globalThis.setTimeout = prevSetTimeout;
  }
});
