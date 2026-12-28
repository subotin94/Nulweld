import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '@nulweld/web';
import { DIALOG_TOKEN, createDialogService, nulweldComponents } from '@nulweld/components';
import { withMockDOM } from '../../tests/ui/_mock-dom.mjs';
import { FullstackApp } from './app.tsx';
import { CreateOrderFormSchema, connectOrdersRealtime, setAuthToken } from './api.ts';

test('erp-web: renders FullstackApp SSR shell, conditionally hides /__devtools outside demoMode, and re-exports shared schema', () => {
  const prodHtml = createApp(FullstackApp)
    .use(nulweldComponents({ theme: 'default' }))
    .renderToString({ ssrState: { initialPath: '/', demoMode: false } });
  assert.ok(prodHtml.includes('Nulweld'), 'Expected rendered SSR markup from FullstackApp');
  assert.equal(prodHtml.includes('/__devtools'), false, 'DevTools link must not render when demoMode is false');

  const demoHtml = createApp(FullstackApp)
    .use(nulweldComponents({ theme: 'default' }))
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

test('erp-web: refreshData skips customers.list without customers.read, isolates customer failures, and signOut closes open dialogs (M-46)', async () => {
  const prevFetch = globalThis.fetch;
  const prevStorage = (globalThis as any).sessionStorage;
  const prevWebSocket = (globalThis as any).WebSocket;
  const prevEventSource = (globalThis as any).EventSource;

  const storageMap = new Map<string, string>();
  (globalThis as any).sessionStorage = {
    getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
    setItem: (k: string, v: string) => storageMap.set(k, String(v)),
    removeItem: (k: string) => storageMap.delete(k),
  };
  (globalThis as any).WebSocket = undefined;
  (globalThis as any).EventSource = undefined;

  const sampleOrder = {
    id: 'ord-1',
    orderNumber: 'ORD-2026-5001',
    customerId: 'cust-1',
    status: 'draft',
    totalAmount: '420.00',
    currency: 'EUR',
    notes: null,
    version: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    deletedAt: null,
    items: [],
  };

  let activeProfile: any = {
    id: 'user-orders-only',
    email: 'orders@nulweld.dev',
    fullName: 'Orders Only User',
    role: 'VIEWER',
    permissions: ['orders.read'],
    active: true,
  };
  let customersStatus = 200;
  const requestedUrls: string[] = [];

  globalThis.fetch = (async (input: any) => {
    const url = typeof input === 'string' ? input : String(input?.url || '');
    requestedUrls.push(url);
    if (url.includes('/api/auth/personas')) {
      return new Response(JSON.stringify({ demoMode: false, personas: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/api/auth/me')) {
      return new Response(JSON.stringify(activeProfile), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/api/orders/realtime-ticket')) {
      return new Response(JSON.stringify({ ticket: 'tkt', expiresIn: 30 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/api/orders')) {
      return new Response(
        JSON.stringify({ items: [sampleOrder], total: 1, page: 1, pageSize: 50 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('/api/customers')) {
      if (customersStatus !== 200) {
        return new Response(JSON.stringify({ status: customersStatus, detail: 'Forbidden' }), {
          status: customersStatus,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ items: [], total: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    await withMockDOM(async ({ root }) => {
      // 1. User lacking `customers.read`: refreshData fetches orders and never calls /api/customers
      storageMap.set('nulweld_demo_token', 'token-orders-only');
      const dialogSvc = createDialogService();
      const app = createApp(FullstackApp).use(nulweldComponents({ theme: 'default', stylesHref: null }));
      app.provide(DIALOG_TOKEN, dialogSvc);
      app.mount(root);

      await new Promise((r) => setTimeout(r, 40));
      assert.ok(
        requestedUrls.some((u) => u.includes('/api/orders')),
        'Expected /api/orders to be fetched',
      );
      assert.equal(
        requestedUrls.some((u) => u.includes('/api/customers')),
        false,
        'User without customers.read must NOT trigger /api/customers fetch',
      );
      assert.ok(root.textContent.includes('ORD-2026-5001'), 'Orders table must render orders cleanly');
      assert.equal(root.textContent.includes('API Error'), false, 'No API error alert should appear');

      // Open a dialog, then click Sign Out -> dialog.closeAll() must close it immediately
      dialogSvc.open({ title: 'Create New Order', content: 'Modal body' });
      assert.equal(dialogSvc.dialogs.value.length, 1);
      const signOutBtn = root.querySelectorAll('button').find((b) => b.textContent.includes('Sign Out'));
      assert.ok(signOutBtn, 'Sign Out button must be rendered when authenticated');
      signOutBtn.dispatchEvent({ type: 'click' });
      assert.equal(dialogSvc.dialogs.value.length, 0, 'signOut() must close all open dialogs');
      app.unmount();

      // 2. User WITH `customers.read` when /api/customers fails with 403 -> orders STILL load cleanly
      requestedUrls.length = 0;
      activeProfile = {
        ...activeProfile,
        id: 'user-with-cust',
        permissions: ['orders.read', 'customers.read'],
      };
      customersStatus = 403;
      storageMap.set('nulweld_demo_token', 'token-with-cust');
      const app2 = createApp(FullstackApp).use(nulweldComponents({ theme: 'default', stylesHref: null }));
      app2.mount(root);
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(requestedUrls.some((u) => u.includes('/api/customers')));
      assert.ok(root.textContent.includes('ORD-2026-5001'), 'Orders must still render if customers.list fails');
      assert.equal(root.textContent.includes('API Error'), false, 'Customer failure must not fail the orders view');
      app2.unmount();
    });
  } finally {
    setAuthToken(null);
    globalThis.fetch = prevFetch;
    if (prevStorage === undefined) delete (globalThis as any).sessionStorage;
    else (globalThis as any).sessionStorage = prevStorage;
    if (prevWebSocket === undefined) delete (globalThis as any).WebSocket;
    else (globalThis as any).WebSocket = prevWebSocket;
    if (prevEventSource === undefined) delete (globalThis as any).EventSource;
    else (globalThis as any).EventSource = prevEventSource;
  }
});

test('erp-web: M-29 & L-13 regressions — accessible Sign In NcField labels and graceful customer rendering without order metrics', async () => {
  // L-13: Signed-out SSR markup wraps Sign In inputs in NcField with explicit labels matching input ids
  const ssrHtml = createApp(FullstackApp)
    .use(nulweldComponents({ theme: 'default' }))
    .renderToString({ ssrState: { initialPath: '/', demoMode: false } });
  assert.match(ssrHtml, /<label[^>]*for="fs-login-email"[^>]*>Email/i, 'Sign In email must have explicit <label for="fs-login-email">');
  assert.match(ssrHtml, /<input[^>]*id="fs-login-email"[^>]*type="email"/i, 'Sign In email input must carry id="fs-login-email"');
  assert.match(ssrHtml, /<label[^>]*for="fs-login-password"[^>]*>Password/i, 'Sign In password must have explicit <label for="fs-login-password">');
  assert.match(ssrHtml, /<input[^>]*id="fs-login-password"[^>]*type="password"/i, 'Sign In password input must carry id="fs-login-password"');

  // M-29: CustomerSummary without orderCount/orderVolume renders cleanly for customers.read-only users
  const prevFetch = globalThis.fetch;
  const prevStorage = (globalThis as any).sessionStorage;
  const prevWebSocket = (globalThis as any).WebSocket;
  const prevEventSource = (globalThis as any).EventSource;

  const storageMap = new Map<string, string>();
  (globalThis as any).sessionStorage = {
    getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
    setItem: (k: string, v: string) => storageMap.set(k, String(v)),
    removeItem: (k: string) => storageMap.delete(k),
  };
  (globalThis as any).WebSocket = undefined;
  (globalThis as any).EventSource = undefined;

  const requestedUrls: string[] = [];
  globalThis.fetch = (async (input: any) => {
    const url = typeof input === 'string' ? input : String(input?.url || '');
    requestedUrls.push(url);
    if (url.includes('/api/auth/personas')) {
      return new Response(JSON.stringify({ demoMode: false, personas: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/api/auth/me')) {
      return new Response(
        JSON.stringify({
          id: 'user-cust-only',
          email: 'crm@nulweld.dev',
          fullName: 'CRM Viewer',
          role: 'VIEWER',
          permissions: ['customers.read'],
          active: true,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('/api/customers')) {
      return new Response(
        JSON.stringify({
          items: [
            {
              id: 'c-1',
              name: 'Ada Lovelace',
              email: 'ada@engines.example',
              company: 'Analytical Engines',
              tier: 'enterprise',
            },
          ],
          total: 1,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ status: 403, detail: 'Forbidden' }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    await withMockDOM(async ({ root }) => {
      storageMap.set('nulweld_demo_token', 'token-cust-only');
      const app = createApp(FullstackApp).use(nulweldComponents({ theme: 'default', stylesHref: null }));
      app.mount(root);
      await new Promise((r) => setTimeout(r, 40));

      assert.ok(requestedUrls.some((u) => u.includes('/api/customers')));
      assert.equal(
        requestedUrls.some((u) => u.includes('/api/orders')),
        false,
        'User lacking orders.read must not request /api/orders',
      );
      assert.ok(root.textContent.includes('Analytical Engines'), 'Customer directory must render customer company');
      assert.equal(root.textContent.includes('undefined'), false, 'Customer card must not render undefined orderCount');
      assert.equal(root.textContent.includes('order(s)'), false, 'Customer card must omit order count metrics when absent');
      assert.equal(root.textContent.includes('API Error'), false, 'No API Error alert should appear');
      app.unmount();
    });
  } finally {
    setAuthToken(null);
    globalThis.fetch = prevFetch;
    if (prevStorage === undefined) delete (globalThis as any).sessionStorage;
    else (globalThis as any).sessionStorage = prevStorage;
    if (prevWebSocket === undefined) delete (globalThis as any).WebSocket;
    else (globalThis as any).WebSocket = prevWebSocket;
    if (prevEventSource === undefined) delete (globalThis as any).EventSource;
    else (globalThis as any).EventSource = prevEventSource;
  }
});

test('erp-web: M-31 regression — persona switch does not coalesce onto prior session in-flight fetch and resets session UI state', async () => {
  const prevFetch = globalThis.fetch;
  const prevStorage = (globalThis as any).sessionStorage;
  const prevWebSocket = (globalThis as any).WebSocket;
  const prevEventSource = (globalThis as any).EventSource;

  const storageMap = new Map<string, string>();
  (globalThis as any).sessionStorage = {
    getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
    setItem: (k: string, v: string) => storageMap.set(k, String(v)),
    removeItem: (k: string) => storageMap.delete(k),
  };
  (globalThis as any).WebSocket = undefined;
  (globalThis as any).EventSource = undefined;

  const adminUser = {
    id: 'user-admin',
    email: 'admin@nulweld.dev',
    fullName: 'ERP Admin',
    role: 'ADMIN',
    permissions: ['orders.read', 'orders.write', 'orders.confirm', 'orders.delete', 'customers.read'],
    active: true,
  };
  const viewerUser = {
    id: 'user-viewer',
    email: 'viewer@nulweld.dev',
    fullName: 'ERP Viewer',
    role: 'VIEWER',
    permissions: ['orders.read'],
    active: true,
  };
  const adminOrder = {
    id: 'ord-admin-1',
    orderNumber: 'ORD-ADMIN-SECRET-99',
    customerId: 'cust-1',
    status: 'draft',
    totalAmount: '999.00',
    currency: 'EUR',
    notes: null,
    version: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    deletedAt: null,
    items: [],
  };
  const viewerOrder = {
    id: 'ord-viewer-1',
    orderNumber: 'ORD-VIEWER-PUBLIC-11',
    customerId: 'cust-2',
    status: 'confirmed',
    totalAmount: '120.00',
    currency: 'EUR',
    notes: null,
    version: 2,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    deletedAt: null,
    items: [],
  };

  let holdNextAdminOrders = false;
  let releaseHeldAdminOrders: (() => void) | null = null;
  const orderRequests: Array<{ url: string; auth: string }> = [];

  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : String(input?.url || '');
    const hdrs = new Headers(init?.headers || (typeof input !== 'string' ? input?.headers : undefined));
    const auth = hdrs.get('authorization') || '';

    if (url.includes('/api/auth/personas')) {
      return new Response(JSON.stringify({ demoMode: true, personas: ['admin', 'viewer'] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/api/auth/demo-login')) {
      const body = JSON.parse(String(init?.body || '{}'));
      const isViewer = body.persona === 'viewer';
      return new Response(
        JSON.stringify({
          accessToken: isViewer ? 'tok-viewer' : 'tok-admin',
          user: isViewer ? viewerUser : adminUser,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('/api/orders/realtime-ticket')) {
      return new Response(JSON.stringify({ ticket: 'tkt', expiresIn: 30 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/api/orders')) {
      orderRequests.push({ url, auth });
      if (auth.includes('tok-admin') && holdNextAdminOrders) {
        holdNextAdminOrders = false;
        await new Promise<void>((resolve) => {
          releaseHeldAdminOrders = resolve;
        });
      }
      const items = auth.includes('tok-viewer') ? [viewerOrder] : [adminOrder];
      return new Response(JSON.stringify({ items, total: items.length, page: 1, pageSize: 50 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/api/customers')) {
      return new Response(
        JSON.stringify({
          items: [{ id: 'cust-1', name: 'Alice', email: 'a@x.dev', company: 'AdminCorp', tier: 'enterprise' }],
          total: 1,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    await withMockDOM(async ({ root }) => {
      const dialogSvc = createDialogService();
      const app = createApp(FullstackApp).use(nulweldComponents({ theme: 'default', stylesHref: null }));
      app.provide(DIALOG_TOKEN, dialogSvc);
      app.mount(root);

      // Wait for auto demo-login as Admin + initial fetch
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(root.textContent.includes('ORD-ADMIN-SECRET-99'));
      assert.ok(root.textContent.includes('AdminCorp'));

      // Open a dialog, toggle Show Deleted ON, then trigger a slow in-flight Admin refresh
      dialogSvc.open({ title: 'Admin Create Modal', content: 'Draft form' });
      assert.equal(dialogSvc.dialogs.value.length, 1);

      const showDeletedToggle = root.querySelector('nc-toggle');
      assert.ok(showDeletedToggle, 'Show Deleted toggle must exist');
      holdNextAdminOrders = true;
      showDeletedToggle.dispatchEvent({ type: 'click' });
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(releaseHeldAdminOrders, 'Admin refresh fetch should now be held in flight');

      // Also verify coalescing case where includeDeleted matches (false -> switch while slow refresh(false) is in flight)
      // Switch to Viewer WHILE Admin fetch is still in flight
      const viewerBtn = root.querySelectorAll('button').find((b) => b.textContent.includes('Login as Viewer'));
      assert.ok(viewerBtn, 'Login as Viewer button must exist in demoMode');
      viewerBtn.dispatchEvent({ type: 'click' });
      await new Promise((r) => setTimeout(r, 40));

      // 1. Open dialog must have been closed on persona switch
      assert.equal(dialogSvc.dialogs.value.length, 0, 'Persona switch must close all open dialogs');

      // 2. Show Deleted toggle must have been reset to false
      assert.equal(
        root.querySelector('nc-toggle')?.getAttribute('aria-checked'),
        'false',
        'Persona switch must reset showDeleted to false',
      );

      // 3. Viewer must have issued its OWN /api/orders request (with tok-viewer & withDeleted=false)
      const viewerReq = orderRequests.find((r) => r.auth.includes('tok-viewer'));
      assert.ok(viewerReq, 'Viewer persona switch must NOT coalesce onto Admin in-flight fetch');
      assert.ok(viewerReq.url.includes('withDeleted=false'), 'Viewer fetch must request withDeleted=false');
      assert.ok(root.textContent.includes('ORD-VIEWER-PUBLIC-11'), 'Viewer orders must render cleanly');
      assert.equal(root.textContent.includes('AdminCorp'), false, 'Prior Admin customers must not leak into Viewer session');

      // 4. Now release Admin's stale in-flight fetch -> must NOT overwrite Viewer's orders
      releaseHeldAdminOrders!();
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(root.textContent.includes('ORD-VIEWER-PUBLIC-11'), 'Stale Admin fetch must not clobber Viewer orders');
      assert.equal(root.textContent.includes('ORD-ADMIN-SECRET-99'), false, 'Stale Admin order must not reappear');

      // 5. Repeat specifically when Admin's slow in-flight fetch has includeDeleted === false (exact coalescing bug)
      const adminBtn = root.querySelectorAll('button').find((b) => b.textContent.includes('Login as Admin'));
      assert.ok(adminBtn);
      adminBtn.dispatchEvent({ type: 'click' });
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(root.textContent.includes('ORD-ADMIN-SECRET-99'));

      releaseHeldAdminOrders = null;
      holdNextAdminOrders = true;
      const refreshBtn = root.querySelectorAll('button').find((b) => b.textContent.includes('Refresh'));
      assert.ok(refreshBtn);
      refreshBtn.dispatchEvent({ type: 'click' });
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(releaseHeldAdminOrders, 'Slow Admin refresh(false) must be in flight');

      const viewerCountBefore = orderRequests.filter((r) => r.auth.includes('tok-viewer')).length;
      const viewerBtn2 = root.querySelectorAll('button').find((b) => b.textContent.includes('Login as Viewer'));
      assert.ok(viewerBtn2);
      viewerBtn2.dispatchEvent({ type: 'click' });
      await new Promise((r) => setTimeout(r, 40));
      const viewerCountAfter = orderRequests.filter((r) => r.auth.includes('tok-viewer')).length;
      assert.equal(
        viewerCountAfter,
        viewerCountBefore + 1,
        'Viewer refreshData(false) must NOT coalesce onto prior Admin refreshData(false) in flight',
      );
      assert.ok(root.textContent.includes('ORD-VIEWER-PUBLIC-11'));
      releaseHeldAdminOrders!();
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(root.textContent.includes('ORD-VIEWER-PUBLIC-11'));

      app.unmount();
    });
  } finally {
    setAuthToken(null);
    globalThis.fetch = prevFetch;
    if (prevStorage === undefined) delete (globalThis as any).sessionStorage;
    else (globalThis as any).sessionStorage = prevStorage;
    if (prevWebSocket === undefined) delete (globalThis as any).WebSocket;
    else (globalThis as any).WebSocket = prevWebSocket;
    if (prevEventSource === undefined) delete (globalThis as any).EventSource;
    else (globalThis as any).EventSource = prevEventSource;
  }
});
