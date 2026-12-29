import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { effect, h, html, createApp, inject, renderToString } from '../../packages/core/index.js';
import {
  createRouter,
  RouterView,
  Link,
  ROUTER_TOKEN,
} from '../../packages/router/index.js';
import { VERSION as FRAMEWORK_VERSION } from '../../packages/core/index.js';

function renderAppToString(app) {
  return renderToString(app);
}

describe('@nulweld/router — route matching & resolution', () => {
  it('matches static routes, dynamic :params, query strings, and hash', () => {
    const Home = () => h('h1', null, 'Home');
    const OrderDetail = () => h('div', null, 'Detail');

    const router = createRouter({
      mode: 'memory',
      routes: [
        { path: '/', component: Home, meta: { title: 'Home' } },
        { path: '/orders/:id', component: OrderDetail, meta: { auth: true } },
        { path: '/orgs/:org/orders/:id', component: OrderDetail },
      ],
    });

    const m1 = router.resolve('/');
    assert.equal(m1.status, 200);
    assert.equal(m1.path, '/');
    assert.deepEqual(m1.params, {});
    assert.equal(m1.meta.title, 'Home');

    const m2 = router.resolve('/orders/ORD%2042?status=open&tag=a&tag=b#summary');
    assert.equal(m2.status, 200);
    assert.equal(m2.path, '/orders/ORD%2042');
    assert.deepEqual(m2.params, { id: 'ORD 42' });
    assert.deepEqual(m2.query, { status: 'open', tag: ['a', 'b'] });
    assert.equal(m2.hash, '#summary');
    assert.equal(m2.meta.auth, true);

    const m3 = router.resolve('/orgs/acme/orders/99');
    assert.equal(m3.status, 200);
    assert.deepEqual(m3.params, { org: 'acme', id: '99' });
  });

  it('ranks static > :param > wildcard regardless of declaration order', () => {
    const Wildcard = () => h('div', null, '404');
    const OrderParam = () => h('div', null, 'param');
    const OrderNew = () => h('div', null, 'new');
    const FilesWild = () => h('div', null, 'files');

    const router = createRouter({
      mode: 'memory',
      routes: [
        { path: '*', component: Wildcard, name: 'catchall' },
        { path: '/orders/:id', component: OrderParam, name: 'param' },
        { path: '/orders/new', component: OrderNew, name: 'new' },
        { path: '/files/*', component: FilesWild, name: 'files' },
      ],
    });

    assert.equal(router.resolve('/orders/new').route?.name, 'new');
    assert.equal(router.resolve('/orders/123').route?.name, 'param');
    assert.deepEqual(router.resolve('/files/docs/2026/spec.md').params, { '*': 'docs/2026/spec.md' });
    assert.equal(router.resolve('/files/docs/2026/spec.md').route?.name, 'files');
    assert.equal(router.resolve('/unknown/path').route?.name, 'catchall');
    assert.equal(router.resolve('/unknown/path').params['*'], 'unknown/path');
  });

  it('respects base path prefix on resolve and href', () => {
    const Page = () => h('div', null, 'Orders');
    const router = createRouter({
      mode: 'history',
      base: '/erp/',
      routes: [{ path: '/orders', component: Page }],
    });

    const match = router.resolve('/erp/orders?page=2');
    assert.equal(match.status, 200);
    assert.equal(match.path, '/orders');
    assert.equal(match.href, '/erp/orders?page=2');
    assert.deepEqual(match.query, { page: '2' });
  });

  it('returns status 404 when no route matches and supports fallback component', () => {
    const NotFound = () => h('section', null, 'Not Found');
    const router = createRouter({
      mode: 'memory',
      fallback: NotFound,
      routes: [{ path: '/', component: () => h('div', null, 'Home') }],
    });

    const m = router.resolve('/missing');
    assert.equal(m.status, 404);
    assert.equal(m.route, null);
    assert.equal(router.fallback, NotFound);
  });
});

describe('@nulweld/router — navigation, guards, lazy loading & loaders', () => {
  it('updates current signal reactively on push, replace, and back in memory/SSR mode', async () => {
    const Home = () => h('div', null, 'Home');
    const Orders = () => h('div', null, 'Orders');
    const Detail = () => h('div', null, 'Detail');

    const router = createRouter({
      mode: 'memory',
      routes: [
        { path: '/', component: Home },
        { path: '/orders', component: Orders },
        { path: '/orders/:id', component: Detail },
      ],
    });

    const seenPaths = [];
    const dispose = effect(() => {
      seenPaths.push(router.current.value.path);
    });

    await router.push('/orders');
    await router.push('/orders/7');
    await router.replace('/orders/8');
    await router.back();

    dispose();
    assert.deepEqual(seenPaths, ['/', '/orders', '/orders/7', '/orders/8', '/orders']);
    assert.equal(router.current.value.path, '/orders');
  });

  it('enforces sync & async beforeEnter guards (false cancels, string redirects)', async () => {
    let authed = false;
    const Home = () => h('div', null, 'Home');
    const Login = () => h('div', null, 'Login');
    const Admin = () => h('div', null, 'Admin');
    const Blocked = () => h('div', null, 'Blocked');

    const router = createRouter({
      mode: 'memory',
      routes: [
        { path: '/', component: Home },
        { path: '/login', component: Login },
        {
          path: '/admin',
          component: Admin,
          beforeEnter: async () => (authed ? true : '/login'),
        },
        {
          path: '/blocked',
          component: Blocked,
          beforeEnter: () => false,
        },
      ],
    });

    await router.push('/blocked');
    assert.equal(router.current.value.path, '/', 'returning false must cancel navigation');

    await router.push('/admin');
    assert.equal(router.current.value.path, '/login', 'returning string must redirect');

    authed = true;
    await router.push('/admin');
    assert.equal(router.current.value.path, '/admin');
  });

  it('supports lazy route loading with caching and loading state transitions', async () => {
    let loadCount = 0;
    const LazyPage = () => h('main', null, 'Lazy Content');

    const router = createRouter({
      mode: 'memory',
      routes: [
        { path: '/', component: () => h('div', null, 'Home') },
        {
          path: '/lazy',
          load: async () => {
            loadCount += 1;
            await new Promise((r) => setTimeout(r, 10));
            return { default: LazyPage };
          },
        },
      ],
    });

    const loadingStates = [];
    const dispose = effect(() => {
      loadingStates.push({
        path: router.current.value.path,
        loading: router.current.value.loading,
        hasComp: Boolean(router.current.value.component),
      });
    });

    await router.push('/lazy');
    assert.equal(loadCount, 1);
    assert.equal(router.current.value.component, LazyPage);
    assert.equal(router.current.value.loading, false);
    assert.equal(router.current.value.error, null);

    // Navigate away and back — lazy module should be cached
    await router.push('/');
    await router.push('/lazy');
    assert.equal(loadCount, 1, 'lazy route component should be cached after first load');

    dispose();
    assert.ok(
      loadingStates.some((s) => s.path === '/lazy' && s.loading === true),
      'should transition through loading: true while lazy loading'
    );
  });

  it('runs async loader(ctx), populates data/error, and cancels superseded navigations', async () => {
    let abortedFirst = false;

    const router = createRouter({
      mode: 'memory',
      routes: [
        { path: '/', component: () => h('div', null, 'Home') },
        {
          path: '/orders/:id',
          component: ({ data }) => h('div', null, data?.label ?? ''),
          loader: async ({ params, signal }) => {
            if (params.id === 'fail') {
              throw new Error('Order fetch failed');
            }
            if (params.id === 'slow') {
              await new Promise((resolve) => {
                signal.addEventListener('abort', () => {
                  abortedFirst = true;
                  resolve();
                });
                setTimeout(resolve, 80);
              });
              return { id: 'slow', label: 'Slow Order' };
            }
            await new Promise((r) => setTimeout(r, 10));
            return { id: params.id, label: `Order #${params.id}` };
          },
        },
      ],
    });

    // Race two navigations: slow first, fast second
    const p1 = router.push('/orders/slow');
    const p2 = router.push('/orders/42');
    await Promise.all([p1, p2]);

    assert.equal(abortedFirst, true, 'superseded loader AbortSignal should be aborted');
    assert.equal(router.current.value.path, '/orders/42');
    assert.deepEqual(router.current.value.data, { id: '42', label: 'Order #42' });
    assert.equal(router.current.value.loading, false);
    assert.equal(router.current.value.error, null);

    // Failing loader sets error cleanly without crashing
    await router.push('/orders/fail');
    assert.equal(router.current.value.loading, false);
    assert.ok(router.current.value.error instanceof Error);
    assert.equal(router.current.value.error.message, 'Order fetch failed');
  });
});

describe('@nulweld/router — plugin DI, nested layouts, RouterView & Link', () => {
  it('installs plugin, renders nested layout + RouterView, and wires Link activeClass & clicks', async () => {
    const OrdersLayout = ({ children }) => h('section', { class: 'orders-layout' }, children);
    const OrderDetail = () => {
      const route = inject(ROUTER_TOKEN).current.value;
      return h('article', null, `Order ${route.params.id}`);
    };
    const Home = () => h('main', null, 'Overview');
    const NotFound = () => h('div', { class: 'not-found' }, '404 Page');

    const router = createRouter({
      mode: 'memory',
      fallback: NotFound,
      routes: [
        { path: '/', component: Home },
        {
          path: '/orders',
          layout: OrdersLayout,
          children: [
            { path: '', component: () => h('ul', null, 'All Orders') },
            { path: ':id', component: OrderDetail },
          ],
        },
      ],
    });

    assert.equal(router.name, '@nulweld/router');
    assert.equal(router.version, FRAMEWORK_VERSION);

    const Shell = () =>
      h(
        'div',
        null,
        h(Link, { to: '/', class: 'nav', activeClass: 'is-active' }, 'Home'),
        h(Link, { to: '/orders', class: 'nav', activeClass: 'is-active' }, 'Orders'),
        h(Link, { to: '/orders', class: 'nav-exact', activeClass: 'is-exact', exact: true }, 'OrdersExact'),
        h(RouterView, null)
      );

    const app = createApp(Shell).use(router);
    assert.equal(app.inject(ROUTER_TOKEN), router);

    // Navigate to nested order detail route and verify SSR output
    await router.push('/orders/77');
    const htmlStr = renderAppToString(app, Shell);
    assert.ok(htmlStr.includes('class="orders-layout"'), 'should wrap child in layout');
    assert.ok(htmlStr.includes('Order 77'), 'should render OrderDetail via inject(ROUTER_TOKEN)');
    assert.ok(htmlStr.includes('class="nav is-active"'), '/orders link should be active on /orders/77');
    assert.ok(!htmlStr.includes('is-exact'), 'exact Link to /orders must not be active on /orders/77');
    assert.ok(!htmlStr.includes('href="/" class="nav is-active"'), 'root Link must not be active on /orders/77');

    // Verify Link click handler prevents default on left click and ignores ctrl/middle clicks
    let capturedLinkVnode = null;
    const CaptureLink = () => {
      capturedLinkVnode = Link({ to: '/orders/99', class: 'nav', children: 'Order 99' });
      return capturedLinkVnode;
    };
    const app2 = createApp(CaptureLink).use(router);
    renderAppToString(app2, CaptureLink);
    assert.ok(capturedLinkVnode && typeof capturedLinkVnode.props?.onClick === 'function');

    // Ctrl+click must NOT preventDefault or navigate
    let prevented = false;
    capturedLinkVnode.props.onClick({
      button: 0,
      ctrlKey: true,
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(prevented, false);
    assert.equal(router.current.value.path, '/orders/77');

    // Normal left-click MUST preventDefault and call router.push
    capturedLinkVnode.props.onClick({
      button: 0,
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.equal(router.current.value.path, '/orders/99');

    // Verify 404 fallback renders when unmatched
    await router.push('/no-such-route');
    const html404 = renderAppToString(app, Shell);
    assert.ok(html404.includes('404 Page'), 'should render fallback component on 404');
  });

  it('works seamlessly with html tagged templates, initialPath + isReady(), and loading/error views', async () => {
    const Detail = ({ data, params }) => html`<div class="detail">${params.id}: ${data.title}</div>`;
    const router = createRouter({
      mode: 'memory',
      initialPath: '/items/abc',
      routes: [
        {
          path: '/items/:id',
          load: async () => ({ default: Detail }),
          loader: async ({ params }) => ({ title: `Item-${params.id}` }),
        },
        {
          path: '/loop-a',
          beforeEnter: () => '/loop-b',
          component: () => html`<div>A</div>`,
        },
        {
          path: '/loop-b',
          beforeEnter: () => '/loop-a',
          component: () => html`<div>B</div>`,
        },
      ],
    });

    await router.isReady();

    const App = () => html`
      <nav><${Link} to="/items/abc" class="tab" activeClass="active">Item ABC<//></nav>
      <${RouterView}
        loading=${() => html`<span class="spinner">Loading...</span>`}
        error=${({ error }) => html`<p class="err">${error.message}</p>`}
      />
    `;
    const app = createApp(App).use(router);
    const rendered = renderToString(app);
    assert.ok(rendered.includes('class="tab active"'));
    assert.ok(rendered.includes('aria-current="page"'));
    assert.ok(rendered.includes('abc: Item-abc'));

    // Redirect loop must terminate safely with an error rendered via RouterView error prop
    await router.push('/loop-a');
    const errRendered = renderToString(app);
    assert.ok(errRendered.includes('redirect loop'));
  });

  it('throws a descriptive error if inject(ROUTER_TOKEN) is called without installing the plugin', () => {
    const Bad = () => {
      inject(ROUTER_TOKEN);
      return h('div', null, 'nope');
    };
    const app = createApp(Bad);
    assert.throws(() => renderToString(app), /No provider found/);
  });

  it('blocks initial beforeEnter auth guard bypass (sync deny, async pending/redirect, from === null) and resolves isReady() to RouteState on sync routes', async () => {
    let secretMounted = 0;
    const Secret = () => {
      secretMounted++;
      return h('div', null, 'TOP SECRET');
    };
    const Login = () => h('div', null, 'Login Page');
    const Home = () => h('div', null, 'Home');

    // 1. Sync initial beforeEnter returning false -> component MUST stay null and never render
    let seenSyncFrom = 'unset';
    const deniedRouter = createRouter({
      mode: 'memory',
      initialPath: '/secret',
      routes: [
        {
          path: '/secret',
          component: Secret,
          beforeEnter: (_to, from) => {
            seenSyncFrom = from;
            return false;
          },
        },
      ],
    });
    const deniedState = await deniedRouter.isReady();
    assert.equal(seenSyncFrom, null, 'initial beforeEnter must receive from === null');
    assert.equal(deniedState.component, null);
    assert.equal(deniedState.loading, false);
    const deniedHtml = renderToString(createApp(() => h(RouterView)).use(deniedRouter));
    assert.equal(secretMounted, 0, 'denied initial route component must never mount');
    assert.ok(!deniedHtml.includes('TOP SECRET'));

    // 2. Async initial beforeEnter -> starts with loading: true, component: null before guard settles
    let resolveGuard;
    let seenAsyncFrom = 'unset';
    const asyncRouter = createRouter({
      mode: 'memory',
      initialPath: '/secret',
      routes: [
        { path: '/login', component: Login },
        {
          path: '/secret',
          component: Secret,
          beforeEnter: (_to, from) => {
            seenAsyncFrom = from;
            return new Promise((r) => { resolveGuard = r; });
          },
        },
      ],
    });

    assert.equal(asyncRouter.current.value.loading, true);
    assert.equal(asyncRouter.current.value.component, null);
    assert.deepEqual(asyncRouter.current.value.layouts, []);
    const pendingHtml = renderToString(
      createApp(() => h(RouterView, { loading: h('span', null, 'Checking auth...') })).use(asyncRouter),
    );
    assert.equal(secretMounted, 0);
    assert.ok(pendingHtml.includes('Checking auth...'));

    resolveGuard('/login');
    const finalState = await asyncRouter.isReady();
    assert.equal(seenAsyncFrom, null);
    assert.equal(finalState.path, '/login');
    assert.equal(finalState.component, Login);
    assert.equal(secretMounted, 0);

    // 3. Sync initial route without guards/loaders -> isReady() MUST resolve to initial RouteState (not undefined)
    const syncRouter = createRouter({
      mode: 'memory',
      initialPath: '/',
      routes: [{ path: '/', component: Home }],
    });
    const readyState = await syncRouter.isReady();
    assert.ok(readyState && typeof readyState === 'object');
    assert.equal(readyState.path, '/');
    assert.equal(readyState.component, Home);
  });

  it('normalizes //evil.com, /\\evil.com, and /// safely and filters prototype keys in parseQuery', () => {
    const Home = () => h('div', null, 'Home');
    const Orders = () => h('div', null, 'Orders');
    const router = createRouter({
      mode: 'history',
      routes: [
        { path: '/', component: Home },
        { path: '/orders', component: Orders },
      ],
    });

    const mProtocolRel = router.resolve('//evil.com/phish?x=1');
    assert.equal(mProtocolRel.path, '/evil.com/phish');
    assert.equal(mProtocolRel.href, '/evil.com/phish?x=1');

    const mBackslash = router.resolve('/\\evil.com/phish');
    assert.equal(mBackslash.path, '/evil.com/phish');
    assert.equal(mBackslash.href, '/evil.com/phish');

    const mSlashes = router.resolve('///');
    assert.equal(mSlashes.path, '/');
    assert.equal(mSlashes.href, '/');

    // <Link to="///"> must NOT mark /orders as active
    router.push('/orders');
    const app = createApp(() => h(Link, { to: '///', activeClass: 'active' }, 'Root')).use(router);
    const linkHtml = renderToString(app);
    assert.ok(!linkHtml.includes('class="active"'));

    // parseQuery must filter __proto__, constructor, prototype
    const qMatch = router.resolve('/orders?__proto__=bad&constructor=bad&prototype=bad&safe=ok');
    assert.equal(Object.hasOwn(qMatch.query, '__proto__'), false);
    assert.equal(Object.hasOwn(qMatch.query, 'constructor'), false);
    assert.equal(Object.hasOwn(qMatch.query, 'prototype'), false);
    assert.equal(qMatch.query.safe, 'ok');
    assert.equal(({}).polluted, undefined);
  });

  it('prevents hash-mode double navigation aborting loaders, keeps back() memoryIndex synced on guard cancel, and clears activeAbort after settling', async () => {
    // 1. Memory mode back() cancelled by guard preserves memoryIndex
    let allowA = true;
    const memRouter = createRouter({
      mode: 'memory',
      initialPath: '/a',
      routes: [
        { path: '/a', component: () => h('div', null, 'A'), beforeEnter: () => allowA },
        { path: '/b', component: () => h('div', null, 'B') },
      ],
    });
    await memRouter.push('/b');
    assert.equal(memRouter.current.value.path, '/b');

    allowA = false;
    await memRouter.back();
    assert.equal(memRouter.current.value.path, '/b', 'cancelled back() must stay on /b');

    // Re-enabling guard and calling back() again must still reach /a (memoryIndex was NOT desynced!)
    allowA = true;
    await memRouter.back();
    assert.equal(memRouter.current.value.path, '/a');

    // 2. activeAbort cleared after loader settles (subsequent nav must NOT abort already-settled signal)
    let firstSignal = null;
    const abortRouter = createRouter({
      mode: 'memory',
      routes: [
        { path: '/', component: () => h('div', null, 'Home') },
        {
          path: '/item/:id',
          component: () => h('div', null, 'Item'),
          loader: async ({ params, signal }) => {
            if (params.id === '1') firstSignal = signal;
            return { id: params.id };
          },
        },
      ],
    });
    await abortRouter.push('/item/1');
    assert.ok(firstSignal);
    assert.equal(firstSignal.aborted, false);
    await abortRouter.push('/item/2');
    assert.equal(firstSignal.aborted, false, 'settled loader AbortSignal must not be aborted by later navigation');

    // 3. Hash mode programmatic push() suppresses hashchange echo (no double guard / no loader abort)
    const prevWindow = globalThis.window;
    const listeners = new Map();
    let currentHash = '#/';
    const fakeWindow = {
      location: {
        get hash() {
          return currentHash;
        },
        set hash(val) {
          currentHash = val;
          // Simulate browser firing hashchange on programmatic hash assignment
          const fns = listeners.get('hashchange') || [];
          for (const fn of fns) fn();
        },
        pathname: '/',
        search: '',
      },
      history: {
        replaceState(_s, _t, url) {
          if (typeof url === 'string' && url.startsWith('#')) currentHash = url;
        },
        pushState(_s, _t, url) {
          if (typeof url === 'string' && url.startsWith('#')) currentHash = url;
        },
        back() {},
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const arr = listeners.get(type) || [];
        const idx = arr.indexOf(fn);
        if (idx !== -1) arr.splice(idx, 1);
      },
    };

    globalThis.window = fakeWindow;
    try {
      let guardCalls = 0;
      let loaderAborted = false;
      let loaderRuns = 0;
      const hashRouter = createRouter({
        mode: 'hash',
        routes: [
          { path: '/', component: () => h('div', null, 'Home') },
          {
            path: '/orders/:id',
            component: () => h('div', null, 'Order'),
            beforeEnter: () => {
              guardCalls++;
              return true;
            },
            loader: async ({ params, signal }) => {
              loaderRuns++;
              signal.addEventListener('abort', () => { loaderAborted = true; });
              await new Promise((r) => setTimeout(r, 10));
              return { id: params.id };
            },
          },
        ],
      });

      const app = createApp(() => h(RouterView)).use(hashRouter);
      const state = await hashRouter.push('/orders/55');
      assert.equal(guardCalls, 1, 'hash mode push() must invoke beforeEnter only once');
      assert.equal(loaderRuns, 1, 'hash mode push() must invoke loader only once');
      assert.equal(loaderAborted, false, 'hash mode push() must not abort its own loader via hashchange echo');
      assert.deepEqual(state.data, { id: '55' });
      app.unmount();
    } finally {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
    }
  });

  it('does not leave loading:true stuck when a guard cancels during an in-flight async nav, merges nested loaders, skips <Link download>, and aborts pending on unmount', async () => {
    // 1. Guard cancellation during in-flight async loader must NOT abort or leave loading:true stuck
    let resolveSlow;
    const router = createRouter({
      mode: 'memory',
      routes: [
        { path: '/', component: () => h('div', null, 'Home') },
        {
          path: '/slow',
          component: () => h('div', null, 'Slow'),
          loader: () => new Promise((r) => { resolveSlow = r; }),
        },
        {
          path: '/blocked',
          component: () => h('div', null, 'Blocked'),
          beforeEnter: () => false,
        },
        {
          path: '/parent',
          loader: () => ({ parentVal: 'from-parent' }),
          children: [
            {
              path: 'child',
              component: () => h('div', null, 'Child'),
              loader: () => ({ childVal: 'from-child' }),
            },
          ],
        },
      ],
    });

    const slowNav = router.push('/slow');
    await Promise.resolve();
    assert.equal(router.current.value.loading, true);

    // Navigate to guard-blocked route while /slow is still loading
    await router.push('/blocked');
    // Now finish /slow loader -> router settles cleanly with loading: false
    resolveSlow({ ok: true });
    const settled = await slowNav;
    assert.equal(settled.path, '/slow');
    assert.equal(settled.loading, false);
    assert.equal(router.current.value.loading, false);

    // 2. Nested parent + child plain-object loaders merge cleanly
    const nested = await router.push('/parent/child');
    assert.deepEqual(nested.data, { parentVal: 'from-parent', childVal: 'from-child' });

    // 3. <Link download> renders download attribute and is NOT hijacked by SPA click handler
    const prevPath = router.current.value.path;
    const app = createApp(() => h(Link, { to: '/report.csv', download: 'report.csv' }, 'Download')).use(router);
    const linkHtml = renderToString(app);
    assert.ok(linkHtml.includes('download="report.csv"'));
    assert.ok(linkHtml.includes('href="/report.csv"'));
    assert.equal(router.current.value.path, prevPath);

    // 4. App unmount aborts any pending router loader signal
    let capturedSignal = null;
    const abortRouter = createRouter({
      mode: 'memory',
      routes: [
        { path: '/', component: () => h('div', null, 'Home') },
        {
          path: '/hang',
          component: () => h('div', null, 'Hang'),
          loader: ({ signal }) => {
            capturedSignal = signal;
            return new Promise(() => {});
          },
        },
      ],
    });
    const unmountApp = createApp(() => h(RouterView)).use(abortRouter);
    void abortRouter.push('/hang');
    await Promise.resolve();
    assert.ok(capturedSignal);
    assert.equal(capturedSignal.aborted, false);
    unmountApp.unmount();
    assert.equal(capturedSignal.aborted, true);
  });

  it('strips ASCII control chars, resolves dot-segments in parseLocation/normalizeBase, and guards history pushState/replaceState failures', async () => {
    const router = createRouter({
      mode: 'history',
      base: '/\t/erp/\r\n',
      routes: [
        { path: '/', component: () => h('div', null, 'Home') },
        { path: '/admin', component: () => h('div', null, 'Admin') },
        { path: '/orders/:id', component: () => h('div', null, 'Order') },
      ],
    });
    assert.equal(router.base, '/erp');

    // Control characters stripped before slash collapse (prevents /\t/evil.com open redirect)
    const ctrlRouter = createRouter({ mode: 'history', routes: [{ path: '/admin', component: () => h('div') }] });
    assert.equal(ctrlRouter.resolve('/\t/evil.com').path, '/evil.com');
    assert.equal(ctrlRouter.resolve('/\t/evil.com').href, '/evil.com');
    assert.equal(ctrlRouter.resolve('/\r\n/evil.com').path, '/evil.com');
    assert.equal(ctrlRouter.resolve('\x00//evil.com/phish').path, '/evil.com/phish');
    assert.equal(ctrlRouter.resolve('/\n\\evil.com').path, '/evil.com');

    // Dot-segments (. and ..) resolved with root-clamped stack
    assert.equal(ctrlRouter.resolve('/orders/../admin').path, '/admin');
    assert.equal(ctrlRouter.resolve('/orders/../admin').status, 200);
    assert.equal(ctrlRouter.resolve('/../../../admin').path, '/admin');
    assert.equal(ctrlRouter.resolve('/orders/./123').path, '/orders/123');
    assert.equal(router.resolve('/erp/orders/../admin').path, '/admin');
    assert.equal(router.resolve('/erp/orders/../admin').status, 200);

    // SecurityError thrown by history.pushState/replaceState does not crash navigation or guard cancel
    const prevWindow = globalThis.window;
    globalThis.window = /** @type {any} */ ({
      location: { pathname: '/', search: '', hash: '' },
      history: {
        pushState() {
          throw new DOMException('Blocked by sandbox', 'SecurityError');
        },
        replaceState() {
          throw new DOMException('Blocked by sandbox', 'SecurityError');
        },
        back() {},
      },
      addEventListener() {},
      removeEventListener() {},
    });
    try {
      const secRouter = createRouter({
        mode: 'history',
        routes: [
          { path: '/', component: () => h('div', null, 'Home') },
          { path: '/ok', component: () => h('div', null, 'OK') },
          { path: '/deny', component: () => h('div', null, 'Deny'), beforeEnter: () => false },
        ],
      });
      await secRouter.push('/ok');
      assert.equal(secRouter.current.value.path, '/ok');
      await secRouter.replace('/');
      assert.equal(secRouter.current.value.path, '/');
    } finally {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
    }
  });

  it('keeps router.isReady() pending on sync beforeEnter + async loader/lazy load, handles re-entrant sync guard navigation, and settles redirect loops', async () => {
    const Dash = () => h('div', null, 'Dashboard');
    let resolveLoader;

    // 1. Initial route combining sync beforeEnter + async loader: isReady() MUST wait for loader
    const router = createRouter({
      mode: 'memory',
      initialPath: '/dash',
      routes: [
        { path: '/', component: () => h('div', null, 'Home') },
        { path: '/login', component: () => h('div', null, 'Login') },
        { path: '/other', component: () => h('div', null, 'Other') },
        {
          path: '/dash',
          beforeEnter: () => true,
          load: async () => ({ default: Dash }),
          loader: () => new Promise((r) => { resolveLoader = r; }),
        },
      ],
    });

    let readySettled = false;
    const readyPromise = router.isReady().then((st) => {
      readySettled = true;
      return st;
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(readySettled, false, 'isReady() must NOT resolve before async loader completes');
    assert.equal(router.current.value.loading, true);

    resolveLoader({ metrics: 42 });
    const readyState = await readyPromise;
    assert.equal(readySettled, true);
    assert.equal(readyState.loading, false);
    assert.equal(readyState.component, Dash);
    assert.deepEqual(readyState.data, { metrics: 42 });

    // 2. Re-entrant router.replace() inside sync beforeEnter stops subsequent guards and ignores stale return value
    let secondGuardCalled = false;
    const reentrantRouter = createRouter({
      mode: 'memory',
      routes: [
        { path: '/', component: () => h('div', null, 'Home') },
        { path: '/login', component: () => h('div', null, 'Login') },
        { path: '/stale', component: () => h('div', null, 'Stale') },
        {
          path: '/parent',
          beforeEnter: () => {
            reentrantRouter.replace('/login');
            return '/stale';
          },
          children: [
            {
              path: 'child',
              component: () => h('div', null, 'Child'),
              beforeEnter: () => {
                secondGuardCalled = true;
                return true;
              },
            },
          ],
        },
      ],
    });
    await reentrantRouter.push('/parent/child');
    assert.equal(reentrantRouter.current.value.path, '/login');
    assert.equal(secondGuardCalled, false, 'superseded sync guard must not invoke next guard');

    // 3. Initial redirect loop settles isReady() with redirect loop error
    const loopRouter = createRouter({
      mode: 'memory',
      initialPath: '/a',
      routes: [
        { path: '/a', beforeEnter: () => '/b', component: () => h('div') },
        { path: '/b', beforeEnter: () => '/a', component: () => h('div') },
      ],
    });
    const loopState = await loopRouter.isReady();
    assert.ok(loopState.error instanceof Error);
    assert.match(loopState.error.message, /redirect loop/);
  });

  it('resets pendingHashEchoes on replaceState and caps pendingHashEchoes on synchronous hash push', async () => {
    const prevWindow = globalThis.window;
    const listeners = new Map();
    let currentHash = '#/';
    const fireHashChange = () => {
      for (const fn of listeners.get('hashchange') || []) fn();
    };
    const fakeWindow = {
      location: {
        get hash() {
          return currentHash;
        },
        set hash(val) {
          // Async browser behavior: does NOT fire hashchange synchronously
          currentHash = val;
        },
        pathname: '/',
        search: '',
      },
      history: {
        replaceState(_s, _t, url) {
          if (typeof url === 'string' && url.startsWith('#')) currentHash = url;
        },
        pushState(_s, _t, url) {
          if (typeof url === 'string' && url.startsWith('#')) currentHash = url;
        },
        back() {},
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const arr = listeners.get(type) || [];
        const idx = arr.indexOf(fn);
        if (idx !== -1) arr.splice(idx, 1);
      },
    };

    globalThis.window = /** @type {any} */ (fakeWindow);
    try {
      const hashRouter = createRouter({
        mode: 'hash',
        routes: [
          { path: '/', component: () => h('div', null, 'Home') },
          { path: '/a', component: () => h('div', null, 'A') },
          { path: '/b', component: () => h('div', null, 'B') },
        ],
      });
      const app = createApp(() => h(RouterView)).use(hashRouter);

      // 1. push('/a') then replace('/b') resets pendingHashEchoes so user navigating back to #/a is NOT swallowed
      await hashRouter.push('/a');
      await hashRouter.replace('/b');
      assert.equal(hashRouter.current.value.path, '/b');
      currentHash = '#/a';
      fireHashChange();
      assert.equal(hashRouter.current.value.path, '/a', 'user hashchange back to #/a after replaceState must not be swallowed');

      // 2. Multiple synchronous pushes cap pendingHashEchoes at 1
      await hashRouter.push('/b');
      await hashRouter.push('/a');
      await hashRouter.push('/b');
      // Single coalesced browser hashchange consumes the 1 pending echo
      fireHashChange();
      // Subsequent real hashchange to #/a works immediately
      currentHash = '#/a';
      fireHashChange();
      assert.equal(hashRouter.current.value.path, '/a');

      app.unmount();
    } finally {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
    }
  });

  it('keeps router.isReady() pending until in-flight loader finishes when a guard cancels a concurrent nav (M-18) and matches zero-segment :name* wildcards', async () => {
    // 1. M-18: cancelled navigation during in-flight loader must NOT resolve isReady() prematurely with loading:true
    let resolveSlow;
    let resolveAsyncGuard;
    const router = createRouter({
      mode: 'memory',
      routes: [
        { path: '/', component: () => h('div', null, 'Home') },
        {
          path: '/slow',
          component: () => h('div', null, 'Slow'),
          loader: () => new Promise((r) => { resolveSlow = r; }),
        },
        {
          path: '/sync-blocked',
          component: () => h('div', null, 'Blocked'),
          beforeEnter: () => false,
        },
        {
          path: '/redir-to-blocked',
          component: () => h('div', null, 'Redir'),
          beforeEnter: () => '/sync-blocked',
        },
        {
          path: '/async-blocked',
          component: () => h('div', null, 'AsyncBlocked'),
          beforeEnter: () => new Promise((r) => { resolveAsyncGuard = r; }),
        },
        { path: '/a/*', component: () => h('div', null, 'StarA') },
        { path: '/b/:rest*', component: () => h('div', null, 'StarB') },
      ],
    });

    const slowNav = router.push('/slow');
    await Promise.resolve();
    assert.equal(router.current.value.loading, true);

    // Sync guard cancellation while /slow is loading
    await router.push('/sync-blocked');
    let readySettled = false;
    const readyAfterSyncCancel = router.isReady().then((s) => {
      readySettled = true;
      return s;
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(readySettled, false, 'isReady() must stay pending after sync guard cancel during in-flight loader');

    // Sync redirect -> blocked while /slow is loading
    await router.push('/redir-to-blocked');
    let readyRedirSettled = false;
    const readyAfterRedirCancel = router.isReady().then((s) => {
      readyRedirSettled = true;
      return s;
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(readyRedirSettled, false, 'isReady() must stay pending after redirected guard cancel during in-flight loader');

    // Async guard cancellation while /slow is loading
    const asyncCancelPush = router.push('/async-blocked');
    let readyAsyncSettled = false;
    const readyDuringAsyncCancel = router.isReady().then((s) => {
      readyAsyncSettled = true;
      return s;
    });
    resolveAsyncGuard(false);
    await asyncCancelPush;
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(readyAsyncSettled, false, 'isReady() must stay pending after async guard cancel during in-flight loader');

    // Now finish /slow loader -> all isReady() callers settle cleanly with loading: false!
    resolveSlow({ ok: true });
    const [s1, s2, s3, s4] = await Promise.all([
      slowNav,
      readyAfterSyncCancel,
      readyAfterRedirCancel,
      readyDuringAsyncCancel,
    ]);
    for (const state of [s1, s2, s3, s4]) {
      assert.equal(state.path, '/slow');
      assert.equal(state.loading, false);
      assert.deepEqual(state.data, { ok: true });
    }

    // 2. Zero-segment `:name*` wildcard matches `/b` with `params.rest === ''` (matching `/a/*`)
    const matchA = router.resolve('/a');
    assert.equal(matchA.status, 200);
    assert.equal(matchA.params['*'], '');

    const matchBEmpty = router.resolve('/b');
    assert.equal(matchBEmpty.status, 200);
    assert.equal(matchBEmpty.params.rest, '');

    const matchBNested = router.resolve('/b/foo/bar');
    assert.equal(matchBNested.status, 200);
    assert.equal(matchBNested.params.rest, 'foo/bar');
  });

  it('H-5: prevents unhandledRejection when a sibling loader throws synchronously and aborts AbortController on loader failure', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      // 1. Parent loader returns a rejecting Promise while child loader throws synchronously
      let parentAborted = false;
      const syncSiblingRouter = createRouter({
        mode: 'memory',
        routes: [
          { path: '/', component: () => h('div', null, 'Home') },
          {
            path: '/fail-sibling',
            loader: ({ signal }) => {
              signal.addEventListener('abort', () => {
                parentAborted = true;
              });
              return Promise.reject(new Error('parent-async-fail'));
            },
            children: [
              {
                path: 'child',
                component: () => h('div', null, 'Child'),
                loader: () => {
                  throw new Error('child-sync-throw');
                },
              },
            ],
          },
        ],
      });

      const res1 = await syncSiblingRouter.push('/fail-sibling/child');
      assert.ok(res1.error instanceof Error);
      assert.equal(res1.loading, false);
      assert.equal(parentAborted, true, 'catch(err) must abort controller.signal on loader failure');

      // 2. Rejecting lazy load() + synchronously throwing loader() must not emit unhandledRejection
      const lazyAndSyncRouter = createRouter({
        mode: 'memory',
        routes: [
          { path: '/', component: () => h('div', null, 'Home') },
          {
            path: '/lazy-sync-throw',
            load: () => Promise.reject(new Error('lazy-chunk-fail')),
            loader: () => {
              throw new Error('sync-loader-boom');
            },
          },
        ],
      });

      const res2 = await lazyAndSyncRouter.push('/lazy-sync-throw');
      assert.ok(res2.error instanceof Error);
      assert.equal(res2.loading, false);

      // 3. Pending sibling loader receives abort signal when sibling loader rejects asynchronously
      let siblingSignal = null;
      const abortOnFailRouter = createRouter({
        mode: 'memory',
        routes: [
          { path: '/', component: () => h('div', null, 'Home') },
          {
            path: '/abort-sibling',
            loader: ({ signal }) => {
              siblingSignal = signal;
              return new Promise(() => {});
            },
            children: [
              {
                path: 'boom',
                component: () => h('div', null, 'Boom'),
                loader: async () => {
                  throw new Error('async-child-fail');
                },
              },
            ],
          },
        ],
      });

      const res3 = await abortOnFailRouter.push('/abort-sibling/boom');
      assert.ok(res3.error instanceof Error);
      assert.equal(res3.error.message, 'async-child-fail');
      assert.ok(siblingSignal);
      assert.equal(siblingSignal.aborted, true, 'in-flight sibling loader signal must be aborted on failure');

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(unhandled.length, 0, `Expected 0 unhandled rejections, got: ${unhandled.map(String).join(', ')}`);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
