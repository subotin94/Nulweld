import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  h,
  html,
  signal,
  Component,
  Signal,
  Effect,
  Injectable,
  createToken,
  createApp,
  inject,
  afterViewInit,
  onDestroy,
  renderToString,
  __applyClassDecorators,
  __applyMemberDecorators,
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
      name: '@nulweld/components',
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

  it('rolls back earlier @Effect() disposers when a later @Effect() throws inside app.inject()', () => {
    const watched = signal(0);
    let firstRuns = 0;
    let firstCleanups = 0;

    class BrokenServiceBase {
      firstEffect() {
        void watched.value;
        firstRuns++;
        return () => {
          firstCleanups++;
        };
      }
      secondEffect() {
        throw new Error('service-effect-boom');
      }
    }
    __applyMemberDecorators(
      [Effect()],
      BrokenServiceBase.prototype,
      'firstEffect',
      Object.getOwnPropertyDescriptor(BrokenServiceBase.prototype, 'firstEffect'),
    );
    __applyMemberDecorators(
      [Effect()],
      BrokenServiceBase.prototype,
      'secondEffect',
      Object.getOwnPropertyDescriptor(BrokenServiceBase.prototype, 'secondEffect'),
    );
    const BrokenService = __applyClassDecorators([Injectable()], BrokenServiceBase);

    const app = createApp(() => h('div', null, 'ok')).provide(BrokenService);
    assert.throws(() => app.inject(BrokenService), /service-effect-boom/);
    assert.equal(firstRuns, 1);
    assert.equal(firstCleanups, 1, 'first effect cleanup must run during rollback');
    assert.equal(watched._subs.size, 0, 'rolled-back service effect must unsubscribe from signals');

    // Signal update must not trigger rolled-back effect
    watched.value = 1;
    assert.equal(firstRuns, 1);
  });

  it('completes all teardown steps in app.unmount() even when multiple cleanups throw and rethrows first error', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const log = [];

    class SvcBase {
      watch() {
        return () => {
          log.push('service-cleanup');
          throw new Error('service-cleanup-boom');
        };
      }
    }
    __applyMemberDecorators(
      [Effect()],
      SvcBase.prototype,
      'watch',
      Object.getOwnPropertyDescriptor(SvcBase.prototype, 'watch'),
    );
    const Svc = __applyClassDecorators([Injectable()], SvcBase);

    const plugin = {
      name: '@nulweld/teardown-plugin',
      version: '1.0.0',
      styles: ['/teardown.css'],
      install() {
        return () => {
          log.push('plugin-cleanup');
        };
      },
    };

    function Root() {
      inject(Svc);
      onDestroy(() => {
        log.push('comp-destroy');
        throw new Error('comp-destroy-boom');
      });
      return h('div', null, 'live');
    }

    const app = createApp(Root)
      .use(plugin)
      .provide(Svc)
      .onDestroy(() => {
        log.push('app-destroy-1');
      })
      .onDestroy(() => {
        log.push('app-destroy-2');
        throw new Error('app-destroy-boom');
      });

    app.mount(container);
    assert.equal(doc.head.querySelectorAll('link').length, 1);

    assert.throws(() => app.unmount(), /comp-destroy-boom/);
    assert.equal(container.childNodes.length, 0);
    assert.equal(doc.head.querySelectorAll('link').length, 0, 'stylesheets must still be released');
    assert.deepEqual(log, [
      'comp-destroy',
      'app-destroy-2',
      'app-destroy-1',
      'service-cleanup',
      'plugin-cleanup',
    ]);
  });

  it('unmounts previous container (and releases stylesheets across documents) on remount, and restarts cached singleton service @Effect() after unmount', () => {
    const doc1 = new MockDocument();
    const doc2 = new MockDocument();
    const container1 = doc1.createElement('div');
    const container2 = doc2.createElement('div');
    doc1.body.appendChild(container1);
    doc2.body.appendChild(container2);

    const log = [];
    let svcEffectRuns = 0;
    let svcEffectCleanups = 0;

    class CounterStoreBase {
      count = 1;
      track() {
        const val = this.count;
        svcEffectRuns++;
        return () => {
          void val;
          svcEffectCleanups++;
        };
      }
    }
    __applyMemberDecorators([Signal()], CounterStoreBase.prototype, 'count', undefined);
    __applyMemberDecorators(
      [Effect()],
      CounterStoreBase.prototype,
      'track',
      Object.getOwnPropertyDescriptor(CounterStoreBase.prototype, 'track'),
    );
    const CounterStore = __applyClassDecorators([Injectable()], CounterStoreBase);

    const stylePlugin = {
      name: '@nulweld/remount-styles',
      version: '1.0.0',
      styles: ['/remount.css'],
      install() {},
    };

    function Root() {
      const store = inject(CounterStore);
      onDestroy(() => log.push('root-unmounted'));
      return h('span', null, `val=${store.count}`);
    }

    const app = createApp(Root).use(stylePlugin).provide(CounterStore);

    // 1. Mount on container1 (doc1)
    app.mount(container1);
    assert.equal(container1.textContent, 'val=1');
    assert.equal(doc1.head.querySelectorAll('link').length, 1);
    assert.equal(svcEffectRuns, 1);

    // 2. Mount directly onto container2 (doc2) -> unmounts container1 & moves stylesheets to doc2
    app.mount(container2);
    assert.deepEqual(log, ['root-unmounted']);
    assert.equal(container1.childNodes.length, 0);
    assert.equal(doc1.head.querySelectorAll('link').length, 0);
    assert.equal(container2.textContent, 'val=1');
    assert.equal(doc2.head.querySelectorAll('link').length, 1);

    // 3. Unmount disposes cached singleton service @Effect(), and remount restarts it!
    app.unmount();
    assert.equal(svcEffectCleanups, 1);
    const store = app.inject(CounterStore);
    store.count = 2; // while unmounted, effect is disposed -> no run
    assert.equal(svcEffectRuns, 1);

    app.mount(container2);
    assert.equal(container2.textContent, 'val=2');
    assert.equal(svcEffectRuns, 2, 'cached singleton service @Effect() must restart on remount');

    store.count = 3;
    assert.equal(container2.textContent, 'val=3');
    assert.equal(svcEffectRuns, 3);
    assert.equal(svcEffectCleanups, 2);

    app.unmount();
    assert.equal(svcEffectCleanups, 3);
  });

  it('tracks per-hook completion in app.onInit() so a throwing hook can be retried without re-running completed hooks', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const calls = [];
    let failSecond = true;

    const app = createApp(() => h('div', null, 'ready'))
      .onInit(() => {
        calls.push('init-1');
        return () => calls.push('cleanup-1');
      })
      .onInit(() => {
        calls.push('init-2');
        if (failSecond) throw new Error('init-2-failed');
        return () => calls.push('cleanup-2');
      })
      .onInit(() => {
        calls.push('init-3');
      });

    assert.throws(() => app.mount(container), /init-2-failed/);
    assert.deepEqual(calls, ['init-1', 'init-2']);

    // Retry succeeds: init-1 is NOT re-run, init-2 retries, init-3 runs!
    failSecond = false;
    app.mount(container);
    assert.deepEqual(calls, ['init-1', 'init-2', 'init-2', 'init-3']);
    assert.equal(container.textContent, 'ready');

    app.unmount();
    assert.deepEqual(calls, ['init-1', 'init-2', 'init-2', 'init-3', 'cleanup-2', 'cleanup-1']);
  });

  it('disposes replaced singleton @Effect()s on app.provide() and untracks lazy service construction during render (M-17)', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    doc.body.appendChild(container);

    // 1. Replacing an active singleton service via app.provide() disposes its @Effect()s immediately
    //    and removes them from serviceCleanups so unmount does not double-dispose
    const watched = signal(1);
    let effectRuns = 0;
    let effectCleanups = 0;

    class StoreBase {
      watch() {
        void watched.value;
        effectRuns++;
        return () => {
          effectCleanups++;
        };
      }
    }
    __applyMemberDecorators(
      [Effect()],
      StoreBase.prototype,
      'watch',
      Object.getOwnPropertyDescriptor(StoreBase.prototype, 'watch'),
    );
    const Store = __applyClassDecorators([Injectable()], StoreBase);

    const app = createApp(() => {
      inject(Store);
      return h('div', null, 'ok');
    }).provide(Store);

    app.mount(container);
    assert.equal(effectRuns, 1);
    assert.equal(effectCleanups, 0);
    assert.equal(watched._subs.size, 1);

    // Replace Store with a plain mock value -> old singleton @Effect() MUST be disposed immediately!
    app.provide(Store, { mock: true });
    assert.equal(effectCleanups, 1, 'replaced singleton @Effect() cleanup must run immediately on app.provide()');
    assert.equal(watched._subs.size, 0, 'replaced singleton @Effect() must unsubscribe from signals');
    watched.value = 2;
    assert.equal(effectRuns, 1, 'replaced singleton @Effect() must not fire after replacement');

    app.unmount();
    assert.equal(effectCleanups, 1, 'app.unmount() must not double-dispose already-replaced singleton @Effect()');

    // Also test replacing via app.provide(Store) class reset after unmount + remount
    app.provide(Store);
    app.mount(container);
    assert.equal(effectRuns, 2);
    app.unmount();
    assert.equal(effectCleanups, 2);
    app.mount(container);
    assert.equal(effectRuns, 3);
    // Replace with fresh class provider while mounted -> disposes restarted effect!
    app.provide(Store);
    assert.equal(effectCleanups, 3);
    assert.equal(watched._subs.size, 0);
    app.unmount();
    assert.equal(effectCleanups, 3);

    // 2. Lazy @Injectable() service construction inside component render() must NOT leak signal tracking
    const ctorSig = signal('init');
    const depSig = signal('dep-init');
    let renderCount = 0;

    class DepSvcBase {
      constructor() {
        this.snap = depSig.value;
      }
    }
    const DepSvc = __applyClassDecorators([Injectable()], DepSvcBase);

    class LazySvcBase {
      constructor() {
        this.dep = inject(DepSvc);
        this.ctorSnap = ctorSig.value;
      }
    }
    const LazySvc = __applyClassDecorators([Injectable()], LazySvcBase);

    function Consumer() {
      renderCount++;
      const svc = inject(LazySvc);
      return h('span', null, `${svc.ctorSnap}:${svc.dep.snap}`);
    }

    const app2 = createApp(Consumer).provide(DepSvc).provide(LazySvc);
    app2.mount(container);
    assert.equal(renderCount, 1);
    assert.equal(container.textContent, 'init:dep-init');
    assert.equal(ctorSig._subs.size, 0, 'lazy service constructor signal read must not subscribe rendering component');
    assert.equal(depSig._subs.size, 0, 'transitive lazy dependency signal read must not subscribe rendering component');

    ctorSig.value = 'changed';
    depSig.value = 'dep-changed';
    assert.equal(renderCount, 1, 'updating signals read only during lazy service construction must not re-render component');
    app2.unmount();
  });

  it('rolls back newly added serviceCleanups by identity and does not resurrect replaced deferred services on mount failure (M-3)', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    doc.body.appendChild(container);

    // 1. Replacing an existing active service via app.provide() while mounting a new service before mount throws:
    //    length of serviceCleanups stays unchanged, yet the new service's @Effect() MUST still be disposed on rollback!
    const sigA = signal(1);
    const sigB = signal(1);
    let runsA = 0;
    let cleanupsA = 0;
    let runsB = 0;
    let cleanupsB = 0;

    class SvcABase {
      watch() {
        void sigA.value;
        runsA++;
        return () => {
          cleanupsA++;
        };
      }
    }
    __applyMemberDecorators(
      [Effect()],
      SvcABase.prototype,
      'watch',
      Object.getOwnPropertyDescriptor(SvcABase.prototype, 'watch'),
    );
    const SvcA = __applyClassDecorators([Injectable()], SvcABase);

    class SvcBBase {
      watch() {
        void sigB.value;
        runsB++;
        return () => {
          cleanupsB++;
        };
      }
    }
    __applyMemberDecorators(
      [Effect()],
      SvcBBase.prototype,
      'watch',
      Object.getOwnPropertyDescriptor(SvcBBase.prototype, 'watch'),
    );
    const SvcB = __applyClassDecorators([Injectable()], SvcBBase);

    let failMount = true;
    /** @type {any} */
    let app1;
    function Root1() {
      if (failMount) {
        // Splices SvcA's disposer out of serviceCleanups (len 1 -> 0)
        app1.provide(SvcA, { mocked: true });
        // Pushes SvcB's disposer into serviceCleanups (len 0 -> 1 == prevLen!)
        inject(SvcB);
        throw new Error('mount-rollback-boom');
      }
      return h('div', null, 'ok');
    }

    app1 = createApp(Root1).provide(SvcA).provide(SvcB);
    // Pre-activate SvcA before mount so serviceCleanups starts at length 1
    app1.inject(SvcA);
    assert.equal(runsA, 1);
    assert.equal(cleanupsA, 0);

    assert.throws(() => app1.mount(container), /mount-rollback-boom/);
    assert.equal(cleanupsA, 1, 'replaced SvcA effect must be disposed');
    assert.equal(runsB, 1);
    assert.equal(cleanupsB, 1, 'newly created SvcB effect during failed mount must be rolled back even when length did not grow');
    assert.equal(sigB._subs.size, 0, 'rolled-back SvcB effect must unsubscribe from signals');

    sigB.value = 2;
    assert.equal(runsB, 1, 'rolled-back SvcB effect must not fire while unmounted');

    // Subsequent clean mount restarts SvcB cleanly and never resurrects replaced SvcA
    failMount = false;
    app1.mount(container);
    assert.equal(runsA, 1, 'replaced SvcA must not resurrect on retry mount');
    assert.equal(runsB, 2, 'SvcB must restart on retry mount');
    app1.unmount();
    assert.equal(cleanupsB, 2);

    // 2. Replacing a DEFERRED singleton service (from SSR or prior unmount) during a failing mount
    //    must NOT re-queue the dead replaced service into deferredServiceEffects!
    const sigDef = signal(1);
    let runsDef = 0;
    let cleanupsDef = 0;
    class DeferredSvcBase {
      watch() {
        void sigDef.value;
        runsDef++;
        return () => {
          cleanupsDef++;
        };
      }
    }
    __applyMemberDecorators(
      [Effect()],
      DeferredSvcBase.prototype,
      'watch',
      Object.getOwnPropertyDescriptor(DeferredSvcBase.prototype, 'watch'),
    );
    const DeferredSvc = __applyClassDecorators([Injectable()], DeferredSvcBase);

    let phase = 'ssr';
    /** @type {any} */
    let app2;
    function Root2() {
      if (phase === 'ssr') {
        inject(DeferredSvc);
        return h('div', null, 'ssr');
      }
      if (phase === 'fail-replace') {
        app2.provide(DeferredSvc, { replaced: true });
        throw new Error('deferred-replace-boom');
      }
      return h('div', null, 'clean');
    }

    app2 = createApp(Root2).provide(DeferredSvc);
    // SSR creates DeferredSvc and queues it in deferredServiceEffects
    assert.equal(app2.renderToString(), '<div>ssr</div>');
    assert.equal(runsDef, 0);

    // Failing mount starts pendingDeferred (runsDef=1), then Root2 replaces DeferredSvc (cleanupsDef=1) and throws
    phase = 'fail-replace';
    assert.throws(() => app2.mount(container), /deferred-replace-boom/);
    assert.equal(runsDef, 1);
    assert.equal(cleanupsDef, 1);
    assert.equal(sigDef._subs.size, 0);

    // Next clean mount MUST NOT resurrect the replaced dead DeferredSvc!
    phase = 'clean';
    app2.mount(container);
    assert.equal(runsDef, 1, 'replaced dead deferred service must NOT resurrect on subsequent mount');
    assert.equal(sigDef._subs.size, 0);
    app2.unmount();
  });

  it('M-3: failed same-container app.mount() tears down live VDOM tree, drains afterViewCleanups, and resets afterViewActive', () => {
    const doc = new MockDocument();
    const container1 = doc.createElement('div');
    const container2 = doc.createElement('div');
    doc.body.appendChild(container1);
    doc.body.appendChild(container2);

    const liveSig = signal('v1');
    let shouldFail = false;
    let compDestroyed = 0;
    let viewMounts = 0;
    let viewCleanups = 0;

    function Root() {
      if (shouldFail) {
        throw new Error('remount-same-container-boom');
      }
      onDestroy(() => {
        compDestroyed++;
      });
      return h('span', null, liveSig.value);
    }

    const app = createApp(Root).onMount(() => {
      viewMounts++;
      return () => {
        viewCleanups++;
      };
    });

    // 1. Initial mount succeeds
    app.mount(container1);
    assert.equal(container1.textContent, 'v1');
    assert.equal(liveSig._subs.size, 1);
    assert.equal(viewMounts, 1);
    assert.equal(viewCleanups, 0);
    assert.equal(compDestroyed, 0);

    // 2. Same-container remount throws -> must tear down existing VDOM tree, clean up afterViewCleanups, and reset afterViewActive
    shouldFail = true;
    assert.throws(() => app.mount(container1), /remount-same-container-boom/);
    assert.equal(compDestroyed, 1, 'existing live VDOM tree must be unmounted on failed same-container remount');
    assert.equal(liveSig._subs.size, 0, 'existing component reactive scope must be disposed');
    assert.equal(container1.childNodes.length, 0, 'container DOM must be cleaned up');
    assert.equal(viewCleanups, 1, 'afterViewCleanups from prior mount must be drained');

    // 3. Subsequent mount on another container MUST re-run afterViewInit/onMount hooks (afterViewActive was reset)
    shouldFail = false;
    app.mount(container2);
    assert.equal(container2.textContent, 'v1');
    assert.equal(viewMounts, 2, 'afterViewInit/onMount hooks must run again after failed same-container remount');
    assert.equal(liveSig._subs.size, 1);

    app.unmount();
    assert.equal(compDestroyed, 2);
    assert.equal(viewCleanups, 2);
    assert.equal(liveSig._subs.size, 0);
  });

  it('L-2: stops invoking remaining afterViewInit hooks after an earlier hook calls app.unmount() and runs returned cleanup immediately', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    doc.body.appendChild(container);

    let hook0Ran = 0;
    let hook0Cleaned = 0;
    let hook1Ran = 0;
    let hook1Cleaned = 0;
    let hook2Ran = 0;

    /** @type {any} */
    let app;
    app = createApp(() => h('div', null, 'self-unmount'))
      .onMount(() => {
        hook0Ran++;
        return () => {
          hook0Cleaned++;
        };
      })
      .onMount(() => {
        hook1Ran++;
        app.unmount();
        return () => {
          hook1Cleaned++;
        };
      })
      .onMount(() => {
        hook2Ran++;
      });

    app.mount(container);

    assert.equal(hook0Ran, 1);
    assert.equal(hook0Cleaned, 1, 'earlier hook cleanup must run during app.unmount()');
    assert.equal(hook1Ran, 1);
    assert.equal(hook1Cleaned, 1, 'cleanup returned by unmounting hook must be invoked immediately');
    assert.equal(hook2Ran, 0, 'remaining afterViewInit hooks must NOT run after app.unmount()');

    // Subsequent unmount must not double-run hook1's cleanup
    app.unmount();
    assert.equal(hook1Cleaned, 1);
  });
});
