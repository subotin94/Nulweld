import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  Component,
  ErrorBoundary,
  Inject,
  Injectable,
  Signal,
  createApp,
  getSsrState,
  h,
  hydrate,
  isBrowser,
  isServer,
  onChanges,
  onDestroy,
  onInit,
  afterViewInit,
  afterViewChecked,
  render,
  renderToString,
  signal,
  ssrSignal,
  SSR_STATE_KEY,
} from '../../packages/core/index.js';
import { MockDocument } from './_mock-dom.mjs';

function installMockDom() {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const document = new MockDocument();
  const window = { document };
  globalThis.document = document;
  globalThis.window = window;
  return {
    document,
    window,
    cleanup() {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    },
  };
}

let cleanupDom = null;
afterEach(() => {
  if (cleanupDom) {
    cleanupDom();
    cleanupDom = null;
  }
  if (typeof globalThis.window !== 'undefined') {
    delete globalThis.window[SSR_STATE_KEY];
  }
});

describe('@nulweld/web — Angular-inspired Frontend Lifecycle Hooks & SSR State', () => {
  it('executes functional onChanges, onInit, afterViewInit, afterViewChecked, and onDestroy in deterministic order', () => {
    const dom = installMockDom();
    cleanupDom = dom.cleanup;
    const container = dom.document.createElement('div');
    const log = [];

    const bonus = signal(0);

    function CounterView(props) {
      onChanges((changes, prevProps) => {
        log.push({
          hook: 'onChanges',
          keys: Object.keys(changes).sort(),
          countChange: changes.count,
          prevCount: prevProps?.count,
        });
      });

      onInit(() => {
        log.push({ hook: 'onInit', initialCount: props.count });
        bonus.value = 10;
        return () => log.push({ hook: 'onInit:cleanup' });
      });

      afterViewInit(() => {
        log.push({ hook: 'afterViewInit', text: container.textContent });
        return () => log.push({ hook: 'afterViewInit:cleanup' });
      });

      afterViewChecked(() => {
        log.push({ hook: 'afterViewChecked', text: container.textContent });
      });

      onDestroy(() => {
        log.push({ hook: 'onDestroy', lastCount: props.count, lastBonus: bonus.peek() });
      });

      return h('span', null, `${props.label}:${props.count + bonus.value}`);
    }

    // 1. Initial mount
    render(h(CounterView, { label: 'A', count: 1 }), container);
    assert.equal(container.textContent, 'A:11');
    assert.deepEqual(
      log.map((e) => e.hook),
      ['onChanges', 'onInit', 'afterViewInit', 'afterViewChecked'],
    );
    assert.equal(log[0].countChange.firstChange, true);
    assert.equal(log[0].countChange.previousValue, undefined);
    assert.equal(log[0].countChange.currentValue, 1);

    // 2. Same props -> onChanges does NOT fire, afterViewChecked DOES fire
    log.length = 0;
    render(h(CounterView, { label: 'A', count: 1 }), container);
    assert.deepEqual(log.map((e) => e.hook), ['afterViewChecked']);

    // 3. Prop change -> onChanges fires before render with firstChange: false
    log.length = 0;
    render(h(CounterView, { label: 'A', count: 5 }), container);
    assert.equal(container.textContent, 'A:15');
    assert.deepEqual(log.map((e) => e.hook), ['onChanges', 'afterViewChecked']);
    assert.deepEqual(log[0].keys, ['count']);
    assert.deepEqual(log[0].countChange, {
      previousValue: 1,
      currentValue: 5,
      firstChange: false,
    });
    assert.equal(log[0].prevCount, 1);

    // 4. Unmount -> runs onInit cleanup, afterViewInit cleanup, and latest-closure onDestroy
    log.length = 0;
    render(null, container);
    assert.ok(log.some((e) => e.hook === 'onInit:cleanup'));
    assert.ok(log.some((e) => e.hook === 'afterViewInit:cleanup'));
    const destroyEntry = log.find((e) => e.hook === 'onDestroy');
    assert.ok(destroyEntry);
    assert.equal(destroyEntry.lastCount, 5);
    assert.equal(destroyEntry.lastBonus, 10);
  });

  it('executes Class Component onChanges, onInit, afterViewInit, afterViewChecked, and onDestroy across mount, update, signal rerender, SSR, and hydrate', () => {
    const dom = installMockDom();
    cleanupDom = dom.cleanup;
    const events = [];

    class PanelComponent extends Component {
      constructor(props) {
        super(props);
        this.extra = 0;
      }

      onChanges(changes, prevProps) {
        events.push(`onChanges:${Object.keys(changes).sort().join(',')}:first=${Boolean(changes.title?.firstChange)}:prev=${prevProps?.title ?? 'none'}`);
      }

      onInit() {
        this.extra = 100;
        events.push(`onInit:${this.props.title}`);
        return () => events.push('onInit:cleanup');
      }

      afterViewInit() {
        events.push(`afterViewInit:${this.el?.tagName}`);
        return () => events.push('afterViewInit:cleanup');
      }

      afterViewChecked() {
        events.push(`afterViewChecked:${this.el?.textContent}`);
      }

      onDestroy() {
        events.push(`onDestroy:${this.props.title}`);
      }

      render() {
        return h('section', null, `${this.props.title}#${this.extra}`);
      }
    }

    // 1. SSR runs onChanges + onInit (reflecting state initialized in onInit) and skips DOM/destroy hooks
    const ssrHtml = renderToString(h(PanelComponent, { title: 'SSR' }));
    assert.equal(ssrHtml, '<section>SSR#100</section>');
    assert.deepEqual(events, ['onChanges:title:first=true:prev=none', 'onInit:SSR']);

    // 2. Hydration reuses SSR DOM and runs onChanges -> onInit -> afterViewInit -> afterViewChecked
    events.length = 0;
    const container = dom.document.createElement('div');
    const existingSection = dom.document.createElement('section');
    existingSection.appendChild(dom.document.createTextNode('SSR#100'));
    container.appendChild(existingSection);

    hydrate(h(PanelComponent, { title: 'SSR' }), container);
    assert.equal(container.firstChild, existingSection);
    assert.deepEqual(events, [
      'onChanges:title:first=true:prev=none',
      'onInit:SSR',
      'afterViewInit:SECTION',
      'afterViewChecked:SSR#100',
    ]);

    // 3. Prop update triggers onChanges(first=false) before render, then afterViewChecked
    events.length = 0;
    render(h(PanelComponent, { title: 'Updated' }), container);
    assert.equal(container.textContent, 'Updated#100');
    assert.deepEqual(events, [
      'onChanges:title:first=false:prev=SSR',
      'afterViewChecked:Updated#100',
    ]);

    // 4. Unmount fires cleanups and onDestroy
    events.length = 0;
    render(null, container);
    assert.deepEqual(events, ['afterViewInit:cleanup', 'onInit:cleanup', 'onDestroy:Updated']);
  });

  it('supports app-level onInit, afterViewInit, and onDestroy hooks plus SSR/client ssrSignal hydration', () => {
    assert.equal(isServer(), true);
    assert.equal(isBrowser(), false);

    const appEvents = [];
    class SharedView extends Component {
      items = ssrSignal('items', ['fallback']);

      onInit() {
        appEvents.push(`comp:onInit:${this.items.peek().join(',')}`);
      }

      afterViewInit() {
        appEvents.push('comp:afterViewInit');
      }

      onDestroy() {
        appEvents.push('comp:onDestroy');
      }

      render() {
        return h('ul', null, this.items.value.map((x) => h('li', { key: x }, x)));
      }
    }

    // 1. Server render with ssrState
    const serverApp = createApp(SharedView)
      .onInit(() => appEvents.push('app:onInit'))
      .afterViewInit(() => appEvents.push('app:afterViewInit'))
      .onDestroy(() => appEvents.push('app:onDestroy'));

    const html = serverApp.renderToString({ ssrState: { items: ['alpha', 'beta'] } });
    assert.equal(html, '<ul><li>alpha</li><li>beta</li></ul>');
    assert.deepEqual(appEvents, ['app:onInit', 'comp:onInit:alpha,beta']);

    // 2. Client hydration reading window.__NULWELD_SSR_STATE__
    const dom = installMockDom();
    cleanupDom = dom.cleanup;
    assert.equal(isServer(), false);
    assert.equal(isBrowser(), true);

    globalThis.window[SSR_STATE_KEY] = { items: ['alpha', 'beta'], secret: 'ok' };
    // Prototype-pollution keys safely ignored
    assert.equal(getSsrState('safe-fallback', { key: '__proto__' }), 'safe-fallback');
    assert.equal(getSsrState('safe-fallback', { key: 'constructor' }), 'safe-fallback');
    assert.equal(getSsrState('none', { key: 'secret', consume: true }), 'ok');
    assert.equal(getSsrState('none', { key: 'secret' }), 'none');

    const root = dom.document.createElement('div');
    const ul = dom.document.createElement('ul');
    for (const txt of ['alpha', 'beta']) {
      const li = dom.document.createElement('li');
      li.appendChild(dom.document.createTextNode(txt));
      ul.appendChild(li);
    }
    root.appendChild(ul);

    appEvents.length = 0;
    const clientApp = createApp(SharedView)
      .onInit(() => {
        appEvents.push('app:onInit');
        return () => appEvents.push('app:onInit:cleanup');
      })
      .afterViewInit(() => {
        appEvents.push('app:afterViewInit');
        return () => appEvents.push('app:afterViewInit:cleanup');
      })
      .onDestroy(() => appEvents.push('app:onDestroy'));

    clientApp.mount(root, { hydrate: true });
    assert.equal(root.firstChild, ul, 'Hydration should reuse existing SSR <ul> node');
    assert.deepEqual(appEvents, [
      'app:onInit',
      'comp:onInit:alpha,beta',
      'comp:afterViewInit',
      'app:afterViewInit',
    ]);

    appEvents.length = 0;
    clientApp.unmount();
    assert.deepEqual(appEvents, [
      'comp:onDestroy',
      'app:onDestroy',
      'app:afterViewInit:cleanup',
      'app:onInit:cleanup',
    ]);
  });

  it('batches re-entrant signal/@Signal/forceUpdate writes during onInit and onChanges without duplicating DOM or clobbering state', () => {
    const dom = installMockDom();
    cleanupDom = dom.cleanup;

    // 1. Signal write inside functional onInit must NOT run onInit twice or duplicate DOM nodes
    let initCount = 0;
    const valSig = signal(0);
    const SignalInInit = () => {
      onInit(() => {
        initCount++;
        valSig.value = 42;
      });
      return h('span', null, String(valSig.value));
    };
    const root1 = dom.document.createElement('div');
    render(h(SignalInInit), root1);
    assert.equal(initCount, 1);
    assert.equal(root1.childNodes.length, 1);
    assert.equal(root1.textContent, '42');
    render(null, root1);

    // 2. Signal write inside functional onChanges on mount & prop update preserves new value and single DOM node
    const mirroredSig = signal(0);
    const Derived = ({ input }) => {
      onChanges((changes) => {
        if (changes.input) mirroredSig.value = changes.input.currentValue * 10;
      });
      return h('p', null, `${input}:${mirroredSig.value}`);
    };
    const root2 = dom.document.createElement('div');
    render(h(Derived, { input: 1 }), root2);
    assert.equal(root2.childNodes.length, 1);
    assert.equal(root2.textContent, '1:10');
    render(h(Derived, { input: 3 }), root2);
    assert.equal(root2.childNodes.length, 1);
    assert.equal(root2.textContent, '3:30');
    render(null, root2);

    // 3. @Signal write inside class onChanges + this.forceUpdate() inside class onInit
    let checkedCalls = 0;
    class ReactiveClass extends Component {
      count = 0;
      onInit() {
        this.forceUpdate();
      }
      onChanges(changes) {
        if (changes.seed) this.count = changes.seed.currentValue;
      }
      afterViewChecked() {
        checkedCalls++;
      }
      render() {
        return h('b', null, String(this.count));
      }
    }
    Signal()(ReactiveClass.prototype, 'count');
    const root3 = dom.document.createElement('div');
    render(h(ReactiveClass, { seed: 7 }), root3);
    assert.equal(root3.childNodes.length, 1);
    assert.equal(root3.textContent, '7');
    const checksAfterMount = checkedCalls;
    render(h(ReactiveClass, { seed: 9 }), root3);
    assert.equal(root3.childNodes.length, 1);
    assert.equal(root3.textContent, '9');
    assert.equal(checkedCalls, checksAfterMount + 1);
    render(null, root3);
  });

  it('cleans up functional onInit on initial-render throw and hydration mismatch fallback', () => {
    const dom = installMockDom();
    cleanupDom = dom.cleanup;

    // 1. Initial-render throw cleans up functional onInit
    let throwCleaned = 0;
    const Boom = () => {
      onInit(() => () => {
        throwCleaned++;
      });
      throw new Error('render-boom');
    };
    const root1 = dom.document.createElement('div');
    render(
      h(ErrorBoundary, { fallback: (error) => h('div', null, error.message) }, h(Boom)),
      root1,
    );
    assert.equal(throwCleaned, 1);
    assert.equal(root1.textContent, 'render-boom');
    render(null, root1);

    // 2. Hydration mismatch fallback invokes first functional onInit cleanup before fresh render
    let hydInit = 0;
    let hydCleaned = 0;
    const HydComp = () => {
      onInit(() => {
        hydInit++;
        return () => {
          hydCleaned++;
        };
      });
      return h('section', null, 'expected');
    };
    const root2 = dom.document.createElement('div');
    root2.appendChild(dom.document.createElement('span')); // mismatch: <span> vs <section>
    hydrate(h(HydComp), root2);
    assert.equal(hydInit, 2);
    assert.equal(hydCleaned, 1);
    render(null, root2);
    assert.equal(hydCleaned, 2);
  });

  it('runs app.onInit inside SSR context for app.renderToString({ ssrState }), defers app.afterViewInit, clones ssrSignal, isolates throwing onDestroy, and scopes subclass @Inject', () => {
    // 1. app.renderToString({ ssrState }) exposes isServer() & getSsrState() inside app.onInit without leaking cleanups
    let sawServerInAppInit = false;
    let sawSsrVal = null;
    let leakedSsrCleanup = 0;
    const ssrApp = createApp(() => h('div', null, 'ok')).onInit(() => {
      sawServerInAppInit = isServer();
      sawSsrVal = getSsrState('missing', { key: 'user' });
      return () => {
        leakedSsrCleanup++;
      };
    });
    assert.equal(ssrApp.renderToString({ ssrState: { user: 'ada' } }), '<div>ok</div>');
    assert.equal(sawServerInAppInit, true);
    assert.equal(sawSsrVal, 'ada');
    ssrApp.unmount();
    assert.equal(leakedSsrCleanup, 0);

    // 2. app.afterViewInit registered during mount waits until render finishes; mount throw rolls back
    const dom = installMockDom();
    cleanupDom = dom.cleanup;
    const order = [];
    const root = dom.document.createElement('div');
    let appRef = null;
    const ChildComp = () => {
      appRef.afterViewInit(() => order.push('late-afterViewInit'));
      order.push('render-body');
      return h('div', null, 'mounted');
    };
    appRef = createApp(ChildComp);
    appRef.mount(root);
    assert.deepEqual(order, ['render-body', 'late-afterViewInit']);
    appRef.unmount();

    // 3. ssrSignal clones mutable array/object so mutations do not corrupt window.__NULWELD_SSR_STATE__
    globalThis.window[SSR_STATE_KEY] = { items: ['a', 'b'] };
    let capturedSig = null;
    class SsrList extends Component {
      items = ssrSignal('items', []);
      render() {
        capturedSig = this.items;
        return h('div', null, this.items.value.join(','));
      }
    }
    const r3 = dom.document.createElement('div');
    render(h(SsrList), r3);
    capturedSig.value.push('mutated');
    assert.deepEqual(globalThis.window[SSR_STATE_KEY].items, ['a', 'b']);
    render(null, r3);

    // 4. Throwing onDestroy in parent still unmounts child & invokes child onDestroy
    let childDestroyed = 0;
    const Inner = () => {
      onDestroy(() => {
        childDestroyed++;
      });
      return h('span', null, 'inner');
    };
    class ThrowingParent extends Component {
      onDestroy() {
        throw new Error('destroy-boom');
      }
      render() {
        return h(Inner);
      }
    }
    const r4 = dom.document.createElement('div');
    render(h(ThrowingParent), r4);
    assert.throws(() => render(null, r4), /destroy-boom/);
    assert.equal(childDestroyed, 1);

    // 5. Subclass declaring its own constructor does not inherit base @Inject() params
    class DepA {}
    class BaseSvc {
      constructor(a) {
        this.a = a;
      }
    }
    Injectable()(BaseSvc);
    Inject(DepA)(BaseSvc, undefined, 0);
    class SubSvc extends BaseSvc {
      constructor() {
        super('own');
      }
    }
    const diApp = createApp(() => h('div', null, 'di'));
    diApp.provide(DepA, new DepA());
    const subInstance = diApp.inject(SubSvc);
    assert.equal(subInstance.a, 'own');
  });

  it('handles cyclic graphs and skips forbidden prototype keys in cloneSsrStateValue() fallback', () => {
    const dom = installMockDom();
    cleanupDom = dom.cleanup;

    // Include a function so structuredClone throws and triggers the fallback cloner
    const cyclicObj = Object.assign(JSON.parse('{"label":"ok","__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2}}'), {
      nonCloneable: () => 'fn',
    });
    cyclicObj.self = cyclicObj;
    const cyclicArr = [() => 'arrFn'];
    cyclicArr.push(cyclicArr);
    cyclicObj.arr = cyclicArr;

    globalThis.window[SSR_STATE_KEY] = { payload: cyclicObj };

    const cloned = getSsrState(null, { key: 'payload', clone: true });
    assert.notStrictEqual(cloned, cyclicObj);
    assert.equal(cloned.label, 'ok');
    assert.strictEqual(cloned.self, cloned, 'fallback cloner must preserve object cycles without stack overflow');
    assert.strictEqual(cloned.arr[1], cloned.arr, 'fallback cloner must preserve array cycles without stack overflow');
    assert.equal(Object.prototype.hasOwnProperty.call(cloned, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(cloned, 'constructor'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(cloned, 'prototype'), false);
    assert.equal(({}).polluted, undefined);
    assert.equal(cloned.polluted, undefined);

    const sig = ssrSignal('payload', null);
    assert.strictEqual(sig.value.self, sig.value);
    assert.equal(sig.value.polluted, undefined);
  });

  it('hydrates CSP-safe JSON <script type="application/json"> SSR state with sanitization and consume semantics', () => {
    const dom = installMockDom();
    cleanupDom = dom.cleanup;

    // 1. Primary id #__NULWELD_SSR_STATE__ with prototype-pollution payload and per-key + root consume
    const scriptEl = dom.document.createElement('script');
    scriptEl.setAttribute('id', SSR_STATE_KEY);
    scriptEl.setAttribute('type', '  Application/JSON  ');
    scriptEl.textContent =
      '{"user":"ada","count":42,"nested":{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"ok":true},"__proto__":{"rootPolluted":true}}';
    dom.document.head.appendChild(scriptEl);

    assert.equal(getSsrState('fb', { key: '__proto__' }), 'fb');
    assert.equal(getSsrState('fb', { key: 'constructor' }), 'fb');
    const nested = getSsrState(null, { key: 'nested' });
    assert.equal(nested.ok, true);
    assert.equal(Object.prototype.hasOwnProperty.call(nested, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(nested, 'constructor'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(nested, 'prototype'), false);
    assert.equal(({}).polluted, undefined);
    assert.equal(({}).rootPolluted, undefined);

    // ssrSignal reads from JSON script seamlessly
    const countSig = ssrSignal('count', 0);
    assert.equal(countSig.value, 42);

    // Per-key consume mutates cached object so subsequent read returns fallback (does not re-parse DOM text)
    assert.equal(getSsrState('missing', { key: 'user', consume: true }), 'ada');
    assert.equal(getSsrState('missing', { key: 'user' }), 'missing');

    // Root consume clears cached state so subsequent reads do not re-read stale JSON script
    const full = getSsrState(null, { consume: true });
    assert.equal(full.count, 42);
    assert.equal(getSsrState('gone'), 'gone');
    assert.equal(getSsrState('gone', { key: 'count' }), 'gone');

    // 2. Fallback id #__nulweld_ssr_state works when primary id is absent (or non-JSON/non-script)
    dom.document.head.removeChild(scriptEl);
    const badPrimary = dom.document.createElement('script');
    badPrimary.setAttribute('id', SSR_STATE_KEY);
    badPrimary.setAttribute('type', 'text/javascript');
    badPrimary.textContent = '{"ignored":true}';
    dom.document.head.appendChild(badPrimary);

    const fallbackScript = dom.document.createElement('script');
    fallbackScript.setAttribute('id', '__nulweld_ssr_state');
    fallbackScript.setAttribute('type', 'application/json');
    fallbackScript.textContent = '{"theme":"dark"}';
    dom.document.head.appendChild(fallbackScript);

    assert.equal(getSsrState('light', { key: 'theme' }), 'dark');

    // 3. window[SSR_STATE_KEY] takes precedence over JSON script (100% backwards compatibility)
    globalThis.window[SSR_STATE_KEY] = { theme: 'high-contrast' };
    assert.equal(getSsrState('light', { key: 'theme' }), 'high-contrast');
    delete globalThis.window[SSR_STATE_KEY];

    // 4. Malformed JSON or non-script element gracefully falls back
    dom.document.head.removeChild(badPrimary);
    dom.document.head.removeChild(fallbackScript);
    const brokenScript = dom.document.createElement('script');
    brokenScript.setAttribute('id', SSR_STATE_KEY);
    brokenScript.setAttribute('type', 'application/json');
    brokenScript.textContent = '{not-valid-json';
    dom.document.head.appendChild(brokenScript);
    assert.equal(getSsrState('safe-fallback'), 'safe-fallback');
  });

  it('completes all mount/afterViewInit hooks before running onUpdate when child onMount writes a parent-read signal (render + hydrate)', () => {
    const dom = installMockDom();
    cleanupDom = dom.cleanup;

    for (const mode of ['render', 'hydrate']) {
      const log = [];
      const shared = signal('initial');

      class ChildComp extends Component {
        onMount() {
          log.push('Child.onMount');
          shared.value = 'from-child';
        }
        afterViewInit() {
          log.push('Child.afterViewInit');
        }
        render() {
          return h('span', null, 'child');
        }
      }

      class ParentComp extends Component {
        onMount() {
          log.push('Parent.onMount');
        }
        afterViewInit() {
          log.push('Parent.afterViewInit');
        }
        onUpdate() {
          log.push(`Parent.onUpdate:${shared.peek()}`);
        }
        render() {
          return h('div', null, h('em', null, shared.value), h(ChildComp));
        }
      }

      const container = dom.document.createElement('div');
      if (mode === 'hydrate') {
        const div = dom.document.createElement('div');
        const em = dom.document.createElement('em');
        em.appendChild(dom.document.createTextNode('initial'));
        const span = dom.document.createElement('span');
        span.appendChild(dom.document.createTextNode('child'));
        div.appendChild(em);
        div.appendChild(span);
        container.appendChild(div);
        hydrate(h(ParentComp), container);
      } else {
        render(h(ParentComp), container);
      }

      assert.equal(container.querySelector('em').textContent, 'from-child');
      assert.deepEqual(
        log,
        [
          'Child.onMount',
          'Child.afterViewInit',
          'Parent.onMount',
          'Parent.afterViewInit',
          'Parent.onUpdate:from-child',
        ],
        `Lifecycle hooks must not invert during ${mode}()`,
      );
      render(null, container);
    }
  });
});
