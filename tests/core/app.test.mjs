import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  html,
  signal,
  createToken,
  createApp,
  inject,
  afterViewInit,
  renderToString,
} from '../../packages/core/index.js';
import { MockDocument, parseSsrHtmlInto } from './_mock-dom.mjs';

describe('app — microkernel DI, plugin lifecycle, and idempotent style adoption', () => {
  it('creates unique DI tokens and provides/injects services across component tree', () => {
    const t1 = createToken('service');
    const t2 = createToken('service');
    assert.equal(typeof t1, 'symbol');
    assert.notEqual(t1, t2);

    const MISSING = createToken('missing');
    const doc = new MockDocument();
    const rootEl = doc.createElement('div');
    doc.body.appendChild(rootEl);

    function Child() {
      const svc = inject(t1);
      const fallback = inject(MISSING, { defaultValue: 'default-val' });
      return html`<div>${svc.label}:${fallback}</div>`;
    }

    const app = createApp(Child).provide(t1, { label: 'orders-api' });
    assert.equal(app.inject(t1).label, 'orders-api');
    assert.equal(app.inject(MISSING, 'fb'), 'fb');
    assert.throws(() => app.inject(MISSING), /No provider found/);

    app.mount(rootEl);
    assert.equal(rootEl.textContent, 'orders-api:default-val');

    app.unmount();
    assert.equal(rootEl.childNodes.length, 0);
  });

  it('installs plugins with options, deduplicates by name, exposes app.plugins, and runs cleanups in LIFO order', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    doc.body.appendChild(container);

    const TOKEN_A = createToken('A');
    const TOKEN_B = createToken('B');
    const events = [];

    const pluginA = {
      name: '@nulweld/plugin-a',
      version: '1.0.0',
      install(app, opts) {
        events.push(`install:A:${opts.flag}`);
        app.provide(TOKEN_A, opts.flag);
        return () => events.push('cleanup:A');
      },
    };

    const pluginB = {
      name: '@nulweld/plugin-b',
      version: '2.1.0',
      install(app) {
        events.push('install:B');
        app.provide(TOKEN_B, app.inject(TOKEN_A) + '-B');
        return () => events.push('cleanup:B');
      },
    };

    function Root() {
      const b = inject(TOKEN_B);
      afterViewInit(() => {
        events.push('component:mount');
        return () => events.push('component:unmount');
      });
      return html`<span>${b}</span>`;
    }

    const app = createApp(Root)
      .use(pluginA, { flag: 'ok' })
      .use(pluginA, { flag: 'duplicate-ignored' }) // idempotent dedupe by name
      .use(pluginB);

    assert.equal(app.plugins.length, 2);
    assert.deepEqual(
      app.plugins.map((p) => `${p.name}@${p.version}`),
      ['@nulweld/plugin-a@1.0.0', '@nulweld/plugin-b@2.1.0'],
    );

    app.mount(container);
    assert.equal(container.textContent, 'ok-B');

    app.unmount();
    // Component unmounts first, then plugin cleanups in reverse (LIFO) order
    assert.deepEqual(events, [
      'install:A:ok',
      'install:B',
      'component:mount',
      'component:unmount',
      'cleanup:B',
      'cleanup:A',
    ]);

    // Second unmount is a safe no-op
    app.unmount();
    assert.equal(events.length, 6);
  });

  it('adopts plugin styles idempotently via <link rel="stylesheet"> (deduped by href), blocks unsafe style URLs, and cleans up on unmount', () => {
    const doc = new MockDocument();
    const container1 = doc.createElement('div');
    const container2 = doc.createElement('div');
    doc.body.appendChild(container1);
    doc.body.appendChild(container2);

    const uiPlugin = {
      name: '@nulweld/ui',
      version: '0.1.0',
      styles: [
        '/packages/styles/nulweld-styles.css',
        '/packages/styles/nulweld-styles.css', // duplicate within same plugin
        'javascript:alert(1)', // malicious URL must be ignored
      ],
      install() {},
    };

    const extraPlugin = {
      name: '@nulweld/extra',
      version: '0.1.0',
      styles: [
        '/packages/styles/nulweld-styles.css', // duplicate across plugins
        '/extra.css',
      ],
      install() {},
    };

    const app1 = createApp(() => html`<p>App 1</p>`).use(uiPlugin).use(extraPlugin);
    app1.mount(container1);

    const getLinks = () => doc.head.querySelectorAll('link').map((l) => l.getAttribute('href'));
    assert.deepEqual(getLinks(), [
      '/packages/styles/nulweld-styles.css',
      '/extra.css',
    ]);

    // Mounting a second app with the same stylesheet reuses the single <link>
    const app2 = createApp(() => html`<p>App 2</p>`).use(uiPlugin);
    app2.mount(container2);
    assert.deepEqual(getLinks(), [
      '/packages/styles/nulweld-styles.css',
      '/extra.css',
    ]);

    // Unmounting app1 removes /extra.css (refcount 0) but keeps shared nulweld-styles.css (refcount 1)
    app1.unmount();
    assert.deepEqual(getLinks(), ['/packages/styles/nulweld-styles.css']);

    // Unmounting app2 releases nulweld-styles.css as well
    app2.unmount();
    assert.deepEqual(getLinks(), []);
  });

  it('supports mounting via CSS selector, hydrating via mount(target, { hydrate: true }), and reactive signals inside mounted app', () => {
    const doc = new MockDocument();
    const appRoot = doc.createElement('div');
    appRoot.setAttribute('id', 'app');
    doc.body.appendChild(appRoot);

    const prevDocument = globalThis.document;
    globalThis.document = doc;
    try {
      const STORE = createToken('store');
      const count = signal(7);

      function Root() {
        const s = inject(STORE);
        return html`<button onClick=${() => { s.value += 1; }}>Val: ${s.value}</button>`;
      }

      const app = createApp(Root).provide(STORE, count);
      const ssr = renderToString(app);
      assert.equal(ssr, '<button>Val: 7</button>');

      parseSsrHtmlInto(appRoot, ssr);
      const existingBtn = appRoot.firstChild;

      app.mount('#app', { hydrate: true });
      assert.equal(appRoot.firstChild, existingBtn);

      existingBtn.dispatchEvent('click');
      assert.equal(existingBtn.textContent, 'Val: 8');

      app.unmount();
      assert.equal(count._subs.size, 0);
    } finally {
      if (prevDocument === undefined) {
        delete globalThis.document;
      } else {
        globalThis.document = prevDocument;
      }
    }
  });

  it('installs multiple distinct anonymous plugins (deduped by identity) and rolls back state if install() throws', () => {
    const T1 = createToken('T1');
    const T2 = createToken('T2');
    let p1Installs = 0;
    let p2Installs = 0;

    const anon1 = {
      install(app) {
        p1Installs++;
        app.provide(T1, 'one');
      },
    };
    const anon2 = {
      install(app) {
        p2Installs++;
        app.provide(T2, 'two');
      },
    };

    const app = createApp(() => html`<div />`)
      .use(anon1)
      .use(anon1) // same anonymous object -> idempotent
      .use(anon2); // distinct anonymous object -> must ALSO install!

    assert.equal(p1Installs, 1);
    assert.equal(p2Installs, 1);
    assert.equal(app.inject(T1), 'one');
    assert.equal(app.inject(T2), 'two');

    // Rollback on install() throw allows retry without leaving stale plugin/styles
    const doc = new MockDocument();
    const root = doc.createElement('div');
    doc.body.appendChild(root);
    app.mount(root);

    let shouldFail = true;
    const flakyPlugin = {
      name: '@nulweld/flaky',
      version: '1.0.0',
      styles: ['/flaky.css'],
      install(a) {
        if (shouldFail) throw new Error('install-failed');
        a.provide(createToken('ok'), true);
      },
    };

    assert.throws(() => app.use(flakyPlugin), /install-failed/);
    assert.equal(app.plugins.some((p) => p.name === '@nulweld/flaky'), false);
    assert.equal(doc.head.querySelectorAll('link').length, 0);

    // Retry succeeds after failure was rolled back
    shouldFail = false;
    app.use(flakyPlugin);
    assert.equal(app.plugins.some((p) => p.name === '@nulweld/flaky'), true);
    assert.equal(doc.head.querySelectorAll('link').length, 1);

    app.unmount();
  });
});
