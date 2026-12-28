import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  h,
  html,
  Fragment,
  Component,
  signal,
  computed,
  effect,
  createId,
  onInit,
  onMount,
  afterViewInit,
  onCleanup,
  onDestroy,
  createContext,
  getContext,
  Show,
  For,
  Portal,
  ErrorBoundary,
  render,
  renderToString,
  hydrate,
} from '../../packages/core/index.js';
import * as vdomFacade from '../../packages/core/vdom.js';
import { ROOTS, rerenderComponent, rerenderBoundaryChildren } from '../../packages/core/reconciler.js';
import { MockDocument, parseSsrHtmlInto } from './_mock-dom.mjs';

describe('@nulweld/web — deterministic IDs & lifecycle helpers (createId, onMount, onCleanup)', () => {
  it('createId produces hydration-deterministic :r<n>: IDs in Class Components matching SSR in-place and avoids collisions on dynamic client mounts', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const showModal = signal(false);

    class Field extends Component {
      id = createId();
      render() {
        return html`<div class="field"><label htmlFor=${this.id}>${this.props.label}</label><input id=${this.id} /></div>`;
      }
    }

    class DynamicModal extends Component {
      modalId = createId();
      render() {
        return html`<dialog id=${this.modalId} open>Modal</dialog>`;
      }
    }

    function FormPage() {
      return html`
        <form>
          <${Field} label="Email" />
          <${Field} label="Name" />
          ${showModal.value ? html`<${DynamicModal} />` : null}
        </form>
      `;
    }

    // Outside component still yields a valid unique ID
    assert.match(createId(), /^:r\d+:$/);

    // 1. Two independent SSR passes produce identical deterministic :r0: / :r1: IDs
    const ssr1 = renderToString(h(FormPage));
    const ssr2 = renderToString(h(FormPage));
    assert.equal(ssr1, ssr2);
    assert.ok(ssr1.includes('for=":r0:"') && ssr1.includes('id=":r0:"'));
    assert.ok(ssr1.includes('for=":r1:"') && ssr1.includes('id=":r1:"'));

    // 2. Hydration matches exact SSR IDs and reuses existing DOM nodes without mismatch
    parseSsrHtmlInto(container, ssr1);
    const existingForm = container.firstChild;
    const existingInputs = existingForm.querySelectorAll('input');

    hydrate(h(FormPage), container);
    assert.strictEqual(container.firstChild, existingForm, 'hydrate must reuse SSR form node with matching createId()');
    assert.strictEqual(container.querySelectorAll('input')[0], existingInputs[0]);
    assert.equal(existingInputs[0].getAttribute('id'), ':r0:');
    assert.equal(existingInputs[1].getAttribute('id'), ':r1:');

    // 3. Post-hydration dynamic mount allocates a non-colliding :r<n>: ID!
    showModal.value = true;
    const dialog = container.querySelector('dialog');
    assert.ok(dialog);
    const modalId = dialog.getAttribute('id');
    assert.match(modalId, /^:r\d+:$/);
    assert.notEqual(modalId, ':r0:');
    assert.notEqual(modalId, ':r1:');

    // Existing hydrated fields keep their exact original IDs across re-renders
    assert.equal(existingInputs[0].getAttribute('id'), ':r0:');
    assert.equal(existingInputs[1].getAttribute('id'), ':r1:');

    render(null, container);
  });

  it('onMount runs once post-commit with optional cleanup, and onCleanup always invokes latest closure once on unmount (both SSR no-ops)', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const log = [];
    const tick = signal(0);

    function LifecycleDemo({ label }) {
      const t = tick.value;
      onMount(() => {
        log.push(`mount:${label}:${t}`);
        return () => log.push(`mount-cleanup:${label}`);
      });
      onCleanup(() => {
        log.push(`cleanup-latest:${label}:${t}`);
      });
      onCleanup(() => {
        log.push('cleanup-second');
      });
      return html`<div>${label}:${t}</div>`;
    }

    assert.throws(() => onMount(() => {}), /must be called inside a functional component/);
    assert.throws(() => onCleanup(() => {}), /must be called inside a functional component/);

    // SSR: neither onMount nor onCleanup executes
    assert.equal(renderToString(h(LifecycleDemo, { label: 'SSR' })), '<div>SSR:0</div>');
    assert.deepEqual(log, []);

    // Client mount: only onMount runs
    render(h(LifecycleDemo, { label: 'A' }), container);
    assert.deepEqual(log, ['mount:A:0']);

    // Re-renders via signal and props: neither onMount nor onCleanup re-runs
    tick.value = 5;
    render(h(LifecycleDemo, { label: 'B' }), container);
    assert.deepEqual(log, ['mount:A:0']);

    // Unmount: runs onMount cleanup + both onCleanup callbacks with latest closure ('B', 5)
    render(null, container);
    assert.deepEqual(log, ['mount:A:0', 'mount-cleanup:A', 'cleanup-latest:B:5', 'cleanup-second']);

    // Works after hydrate too
    log.length = 0;
    const hydContainer = doc.createElement('div');
    parseSsrHtmlInto(hydContainer, '<div>H:5</div>');
    hydrate(h(LifecycleDemo, { label: 'H' }), hydContainer);
    assert.deepEqual(log, ['mount:H:5']);
    render(null, hydContainer);
    assert.deepEqual(log, ['mount:H:5', 'mount-cleanup:H', 'cleanup-latest:H:5', 'cleanup-second']);
  });
});

describe('@nulweld/web — declarative primitives (Show, For, Portal, ErrorBoundary)', () => {
  it('Show supports reactive signals, fallback, render-prop narrowing, and fine-grained updates in DOM and SSR', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const user = signal(null);
    let parentRenders = 0;

    function Page() {
      parentRenders++;
      return h(
        'section',
        null,
        h(
          Show,
          { when: user, fallback: h('em', null, 'Guest') },
          (u) => h('strong', null, `Hello ${u.name}`),
        ),
      );
    }

    // SSR with falsy signal
    assert.equal(renderToString(h(Page)), '<section><em>Guest</em></section>');

    parentRenders = 0;
    render(h(Page), container);
    assert.equal(container.textContent, 'Guest');
    assert.equal(parentRenders, 1);

    // Updating signal re-renders ONLY Show, NOT Page!
    user.value = { name: 'Ada' };
    assert.equal(container.textContent, 'Hello Ada');
    assert.equal(parentRenders, 1, 'Show must track signal inside its own scope without re-rendering parent');

    user.value = { name: 'Grace' };
    assert.equal(container.textContent, 'Hello Grace');
    assert.equal(parentRenders, 1);

    // SSR with truthy signal
    assert.equal(renderToString(h(Page)), '<section><strong>Hello Grace</strong></section>');

    // Static boolean Show with plain VNode children
    const plain = renderToString(h(Show, { when: true }, h('span', null, 'Visible')));
    assert.equal(plain, '<span>Visible</span>');

    render(null, container);
    assert.equal(user._subs.size, 0);
  });

  it('For renders reactive keyed lists via keyFn preserving DOM identity, handles empty fallback, and works in SSR/hydration', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const items = signal([
      { id: 'a', label: 'Alpha' },
      { id: 'b', label: 'Beta' },
      { id: 'c', label: 'Gamma' },
    ]);

    function ListView() {
      return h(
        'ul',
        null,
        h(
          For,
          { each: items, keyFn: (item) => item.id, fallback: h('li', { class: 'empty' }, 'No items') },
          (item, idx) => h('li', { 'data-id': item.id }, `${idx}:${item.label}`),
        ),
      );
    }

    // SSR + Hydration
    const ssrHtml = renderToString(h(ListView));
    assert.equal(
      ssrHtml,
      '<ul><li data-id="a">0:Alpha</li><li data-id="b">1:Beta</li><li data-id="c">2:Gamma</li></ul>',
    );
    parseSsrHtmlInto(container, ssrHtml);
    const initialUl = container.firstChild;
    const initialLiB = initialUl.childNodes[1];

    hydrate(h(ListView), container);
    assert.strictEqual(container.firstChild, initialUl);
    assert.strictEqual(container.firstChild.childNodes[1], initialLiB);

    // Reorder: keyFn auto-keying MUST preserve exact DOM node identity for 'b'!
    items.value = [
      { id: 'c', label: 'Gamma' },
      { id: 'b', label: 'Beta' },
      { id: 'a', label: 'Alpha' },
    ];
    assert.strictEqual(initialUl.childNodes[1], initialLiB, 'For with keyFn must reuse exact keyed DOM node');
    assert.deepEqual(
      initialUl.childNodes.map((n) => n.getAttribute('data-id')),
      ['c', 'b', 'a'],
    );

    // Empty array renders fallback
    items.value = [];
    assert.equal(initialUl.childNodes.length, 1);
    assert.equal(initialUl.firstChild.getAttribute('class'), 'empty');
    assert.equal(initialUl.textContent, 'No items');

    render(null, container);
    assert.equal(items._subs.size, 0);
  });

  it('Portal mounts into target element/selector/body preserving Context & Signals, emits empty SSR, and hydrates cleanly without leaking on mismatch', () => {
    const doc = new MockDocument();
    const appRoot = doc.createElement('div');
    appRoot.setAttribute('id', 'app');
    const modalRoot = doc.createElement('div');
    modalRoot.setAttribute('id', 'modal-root');
    const altRoot = doc.createElement('div');
    altRoot.setAttribute('id', 'alt-root');
    doc.body.appendChild(appRoot);
    doc.body.appendChild(modalRoot);
    doc.body.appendChild(altRoot);

    const ThemeCtx = createContext('light');
    const count = signal(1);
    const targetSig = signal('#modal-root');

    function ModalBody() {
      const theme = getContext(ThemeCtx);
      return html`<div class="modal" data-theme=${theme}>Count=${count.value}</div>`;
    }

    function App() {
      return h(
        ThemeCtx.Provider,
        { value: 'dark' },
        h(
          'main',
          null,
          h('span', { id: 'before' }, 'Before'),
          h(Portal, { target: targetSig.value }, h(ModalBody)),
          h('span', { id: 'after' }, 'After'),
        ),
      );
    }

    // 1. SSR emits '' for Portal
    const ssr = renderToString(h(App));
    assert.equal(ssr, '<main><span id="before">Before</span><span id="after">After</span></main>');

    // 2. Hydration mismatch does NOT leak portal DOM nodes or signal scopes into modalRoot
    parseSsrHtmlInto(appRoot, '<section>Wrong SSR</section>');
    hydrate(h(App), appRoot);
    assert.equal(modalRoot.childNodes.length, 1, 'fallback render after mismatch must mount portal exactly once');
    assert.equal(modalRoot.firstChild.getAttribute('data-theme'), 'dark');
    assert.equal(modalRoot.textContent, 'Count=1');
    assert.equal(count._subs.size, 1);
    render(null, appRoot);
    assert.equal(modalRoot.childNodes.length, 0, 'unmount must remove portaled DOM nodes');
    assert.equal(count._subs.size, 0);

    // 3. Matching SSR hydration reuses parent DOM in-place and mounts portal into #modal-root
    parseSsrHtmlInto(appRoot, ssr);
    const existingMain = appRoot.firstChild;
    hydrate(h(App), appRoot);
    assert.strictEqual(appRoot.firstChild, existingMain);
    assert.equal(modalRoot.childNodes.length, 1);
    assert.equal(modalRoot.textContent, 'Count=1');

    // Signal reactivity works inside portaled subtree
    count.value = 42;
    assert.equal(modalRoot.textContent, 'Count=42');

    // Switching Portal target moves children cleanly from #modal-root to #alt-root
    targetSig.value = altRoot;
    assert.equal(modalRoot.childNodes.length, 0);
    assert.equal(altRoot.childNodes.length, 1);
    assert.equal(altRoot.textContent, 'Count=42');

    // target={null} safely renders nothing
    targetSig.value = null;
    assert.equal(altRoot.childNodes.length, 0);

    // Default target (undefined) mounts into doc.body
    targetSig.value = undefined;
    const bodyModal = doc.body.querySelector('.modal');
    assert.ok(bodyModal);
    assert.strictEqual(bodyModal.parentNode, doc.body);

    render(null, appRoot);
    assert.equal(doc.body.querySelector('.modal'), null);
    assert.equal(count._subs.size, 0);
  });

  it('ErrorBoundary catches mount, prop-update, signal-rerender, computed-child, and SSR errors with rollback, reset(), and resetKeys', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const shouldCrash = signal(true);
    const healthySig = signal('ok');
    const errors = [];
    let siblingEffectRan = false;
    let capturedReset = null;

    function HealthySibling() {
      onMount(() => {
        siblingEffectRan = true;
      });
      return html`<span class="healthy">${healthySig.value}</span>`;
    }

    function FlakyChild() {
      if (shouldCrash.value) {
        throw new Error('child-exploded');
      }
      return html`<p class="recovered">Recovered:${healthySig.value}</p>`;
    }

    function Page({ resetKey = 1 }) {
      return html`
        <div class="shell">
          <span id="left">L</span>
          <${ErrorBoundary}
            resetKeys=${[resetKey]}
            onError=${(err, info) => errors.push({ msg: err.message, phase: info.phase })}
            fallback=${(err, reset) => {
              capturedReset = reset;
              return html`<div class="fb">Err:${err.message}</div>`;
            }}
          >
            <${HealthySibling} />
            <${FlakyChild} />
          <//>
          <span id="right">R</span>
        </div>
      `;
    }

    // 1. SSR catches child throw, calls onError({ phase: 'ssr' }), and renders fallback
    const ssrHtml = renderToString(h(Page));
    assert.equal(
      ssrHtml,
      '<div class="shell"><span id="left">L</span><div class="fb">Err:child-exploded</div><span id="right">R</span></div>',
    );
    assert.deepEqual(errors, [{ msg: 'child-exploded', phase: 'ssr' }]);

    // 2a. Hydration of SSR fallback hydrates in place when throwing child is reached during hydration
    const hydDoc = new MockDocument();
    const hydContainer = hydDoc.createElement('div');
    const hydErrors = [];
    function SingleCrashPage() {
      return html`
        <div class="shell">
          <${ErrorBoundary}
            onError=${(err, info) => hydErrors.push({ msg: err.message, phase: info.phase })}
            fallback=${(err) => html`<div class="fb">Err:${err.message}</div>`}
          >
            <${FlakyChild} />
          <//>
        </div>
      `;
    }
    const singleSsr = renderToString(h(SingleCrashPage));
    assert.equal(singleSsr, '<div class="shell"><div class="fb">Err:child-exploded</div></div>');
    hydErrors.length = 0;
    parseSsrHtmlInto(hydContainer, singleSsr);
    const existingHydShell = hydContainer.firstChild;
    const existingHydFb = hydContainer.querySelector('.fb');
    hydrate(h(SingleCrashPage), hydContainer);
    assert.strictEqual(hydContainer.firstChild, existingHydShell, 'hydrated ErrorBoundary must reuse SSR shell');
    assert.strictEqual(hydContainer.querySelector('.fb'), existingHydFb, 'hydrated ErrorBoundary must reuse SSR fallback DOM');
    assert.deepEqual(hydErrors, [{ msg: 'child-exploded', phase: 'mount' }]);
    render(null, hydContainer);

    // 2b. Mount of multi-child [HealthySibling, FlakyChild] rolls back HealthySibling DOM, scope, and queued onMount
    errors.length = 0;
    render(h(Page), container);
    const existingShell = container.firstChild;
    assert.equal(container.querySelector('.fb').textContent, 'Err:child-exploded');
    assert.equal(container.querySelector('.healthy'), null, 'failed boundary sibling DOM must be rolled back');
    assert.equal(siblingEffectRan, false, 'failed boundary child effects must NOT run');
    assert.equal(healthySig._subs.size, 0, 'failed boundary child scopes must be disposed');
    assert.deepEqual(errors, [{ msg: 'child-exploded', phase: 'mount' }]);

    // 3. Calling reset() recovers cleanly in exact sibling order [L, healthy + recovered, R]
    shouldCrash.value = false;
    capturedReset();
    assert.equal(container.querySelector('.fb'), null);
    assert.equal(container.querySelector('.healthy').textContent, 'ok');
    assert.equal(container.querySelector('.recovered').textContent, 'Recovered:ok');
    assert.equal(siblingEffectRan, true);
    assert.deepEqual(
      existingShell.childNodes.map((n) => n.getAttribute('id') || n.getAttribute('class')),
      ['left', 'healthy', 'recovered', 'right'],
    );

    // 4. Signal-triggered rerender crash inside FlakyChild is caught by ErrorBoundary!
    errors.length = 0;
    shouldCrash.value = true;
    assert.equal(container.querySelector('.fb').textContent, 'Err:child-exploded');
    assert.equal(container.querySelector('.healthy'), null, 'old boundary children must be unmounted on error');
    assert.equal(healthySig._subs.size, 0, 'old boundary child signal scopes must be disposed');
    assert.deepEqual(errors, [{ msg: 'child-exploded', phase: 'update' }]);

    // 5. Changing resetKeys auto-resets the ErrorBoundary!
    shouldCrash.value = false;
    render(h(Page, { resetKey: 2 }), container);
    assert.equal(container.querySelector('.fb'), null);
    assert.equal(container.querySelector('.recovered').textContent, 'Recovered:ok');

    // 6. Throwing computed passed directly as ErrorBoundary child is caught
    const badComputed = computed(() => {
      throw new Error('computed-fail');
    });
    const compSsr = renderToString(
      h(ErrorBoundary, { fallback: (e) => h('span', null, `Caught:${e.message}`) }, badComputed),
    );
    assert.equal(compSsr, '<span>Caught:computed-fail</span>');

    // 7. Throwing inside inner fallback propagates to outer ErrorBoundary (no infinite loop)
    const nestedContainer = doc.createElement('div');
    render(
      h(
        ErrorBoundary,
        { fallback: (e) => h('p', { id: 'outer-fb' }, `Outer:${e.message}`) },
        h(
          ErrorBoundary,
          {
            fallback: () => {
              throw new Error('inner-fallback-boom');
            },
          },
          h(() => {
            throw new Error('inner-child-boom');
          }),
        ),
      ),
      nestedContainer,
    );
    assert.equal(nestedContainer.querySelector('#outer-fb').textContent, 'Outer:inner-fallback-boom');

    render(null, container);
    render(null, nestedContainer);
  });

  it('tracks direct Signal and Computed children reactively inside ErrorBoundary (client + hydrate) and catches late Computed throws', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const msg = signal('hello');
    const failLate = signal(false);
    const derived = computed(() => {
      if (failLate.value) throw new Error('late-computed-boom');
      return `msg:${msg.value}`;
    });
    const caught = [];
    let resetFn = null;

    // 1. Direct signal child updates DOM reactively and cleans up subscription on unmount
    render(
      h(ErrorBoundary, { fallback: h('span', null, 'err') }, msg),
      container,
    );
    assert.equal(container.textContent, 'hello');
    assert.equal(msg._subs.size, 1);
    msg.value = 'world';
    assert.equal(container.textContent, 'world');
    render(null, container);
    assert.equal(msg._subs.size, 0);

    // 2. Direct computed child transitions from healthy -> throwing on signal update and is caught!
    render(
      h(
        ErrorBoundary,
        {
          onError: (e, info) => caught.push(`${info.phase}:${e.message}`),
          fallback: (e, reset) => {
            resetFn = reset;
            return h('strong', { id: 'late-fb' }, `Caught:${e.message}`);
          },
        },
        derived,
      ),
      container,
    );
    assert.equal(container.textContent, 'msg:world');
    msg.value = 'again';
    assert.equal(container.textContent, 'msg:again');

    failLate.value = true;
    assert.equal(container.querySelector('#late-fb').textContent, 'Caught:late-computed-boom');
    assert.deepEqual(caught, ['update:late-computed-boom']);

    // Reset after fixing signal recovers reactivity!
    failLate.value = false;
    resetFn();
    assert.equal(container.textContent, 'msg:again');
    msg.value = 'recovered';
    assert.equal(container.textContent, 'msg:recovered');
    render(null, container);
    assert.equal(msg._subs.size, 0);

    // 3. Hydrated direct signal child inside ErrorBoundary stays reactive
    const hydContainer = doc.createElement('div');
    const ssr = renderToString(h(ErrorBoundary, { fallback: 'err' }, msg));
    assert.equal(ssr, 'recovered');
    parseSsrHtmlInto(hydContainer, ssr);
    hydrate(h(ErrorBoundary, { fallback: 'err' }, msg), hydContainer);
    msg.value = 'hydrated-live';
    assert.equal(hydContainer.textContent, 'hydrated-live');
    render(null, hydContainer);
    assert.equal(msg._subs.size, 0);

    // 4. Child component reading a late-throwing computed inside ErrorBoundary is also caught cleanly,
    // while the same component WITHOUT an ErrorBoundary still surfaces the error (never silently swallowed).
    const compCaught = [];
    function Reader() {
      return h('em', null, derived.value);
    }
    render(
      h(
        ErrorBoundary,
        {
          onError: (e, info) => compCaught.push(`${info.phase}:${e.message}`),
          fallback: (e) => h('b', { id: 'comp-late-fb' }, e.message),
        },
        h(Reader),
      ),
      container,
    );
    assert.equal(container.textContent, 'msg:hydrated-live');
    failLate.value = true;
    assert.equal(container.querySelector('#comp-late-fb').textContent, 'late-computed-boom');
    assert.deepEqual(compCaught, ['update:late-computed-boom']);
    render(null, container);

    failLate.value = false;
    render(h(Reader), container);
    assert.equal(container.textContent, 'msg:hydrated-live');
    assert.throws(() => {
      failLate.value = true;
    }, /late-computed-boom/);
    render(null, container);
    assert.equal(msg._subs.size, 0);
  });

  it('catches deferred Portal throws inside enclosing ErrorBoundary during hydrate() and restores commitEffects on uncaught portal/ref throws', () => {
    const doc = new MockDocument();
    const appRoot = doc.createElement('div');
    const modalRoot = doc.createElement('div');
    modalRoot.setAttribute('id', 'portal-err-target');
    doc.body.appendChild(appRoot);
    doc.body.appendChild(modalRoot);

    const errors = [];
    const skippedRef = { current: null };

    function BoomPortalChild() {
      throw new Error('portal-hydrate-boom');
    }

    function TreeWithBoundary() {
      return h(
        'section',
        null,
        h(
          ErrorBoundary,
          {
            onError: (e, info) => errors.push(`${info.phase}:${e.message}`),
            fallback: (e) => h('p', { id: 'portal-fb' }, `PortalCaught:${e.message}`),
          },
          h('span', { ref: skippedRef }, 'before-portal'),
          h(Portal, { target: modalRoot }, h(BoomPortalChild)),
        ),
      );
    }

    // SSR emits empty for Portal so SSR renders <span>before-portal</span>
    const ssr = renderToString(h(TreeWithBoundary));
    assert.equal(ssr, '<section><span>before-portal</span></section>');
    parseSsrHtmlInto(appRoot, ssr);

    // hydrate() mounts deferred Portal, catches BoomPortalChild inside ErrorBoundary, rolls back sibling + skips rolled-back ref!
    hydrate(h(TreeWithBoundary), appRoot);
    assert.equal(appRoot.querySelector('#portal-fb').textContent, 'PortalCaught:portal-hydrate-boom');
    assert.equal(appRoot.querySelector('span'), null);
    assert.equal(modalRoot.childNodes.length, 0);
    assert.equal(skippedRef.current, null);
    assert.deepEqual(errors, ['mount:portal-hydrate-boom']);
    render(null, appRoot);

    // Uncaught deferred Portal throw (no ErrorBoundary) still restores commitEffects cleanly for subsequent renders
    const badRoot = doc.createElement('div');
    doc.body.appendChild(badRoot);
    parseSsrHtmlInto(badRoot, '<div>ok</div>');
    assert.throws(
      () =>
        hydrate(
          h('div', null, 'ok', h(Portal, { target: modalRoot }, h(BoomPortalChild))),
          badRoot,
        ),
      /portal-hydrate-boom/,
    );

    let afterEffectRan = false;
    const goodRoot = doc.createElement('div');
    function GoodAfter() {
      onMount(() => {
        afterEffectRan = true;
      });
      return h('span', null, 'healthy');
    }
    render(h(GoodAfter), goodRoot);
    assert.equal(goodRoot.textContent, 'healthy');
    assert.equal(afterEffectRan, true);
    render(null, goodRoot);
  });

  it('escalates inner ErrorBoundary fallback throws to outer ErrorBoundary on signal rerender and on reset()', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const crashChild = signal(false);
    const crashInnerFallback = signal(false);
    const outerLog = [];
    let innerReset = null;

    function InnerChild() {
      if (crashChild.value) throw new Error('inner-signal-boom');
      return h('span', { id: 'ok-child' }, 'OK');
    }

    function NestedTree() {
      return h(
        ErrorBoundary,
        {
          onError: (e, info) => outerLog.push(`outer:${info.phase}:${e.message}`),
          fallback: (e) => h('div', { id: 'outer-caught' }, `OuterCaught:${e.message}`),
        },
        h(
          ErrorBoundary,
          {
            fallback: (e, reset) => {
              innerReset = reset;
              if (crashInnerFallback.value) {
                throw new Error(`inner-fb-boom:${e.message}`);
              }
              return h('div', { id: 'inner-caught' }, `InnerCaught:${e.message}`);
            },
          },
          h(InnerChild),
        ),
      );
    }

    // 1. Signal-triggered rerender crash where inner fallback throws -> escalates cleanly to outer boundary!
    render(h(NestedTree), container);
    assert.equal(container.querySelector('#ok-child').textContent, 'OK');

    crashInnerFallback.value = true;
    crashChild.value = true;
    assert.equal(
      container.querySelector('#outer-caught').textContent,
      'OuterCaught:inner-fb-boom:inner-signal-boom',
    );
    assert.deepEqual(outerLog, ['outer:update:inner-fb-boom:inner-signal-boom']);
    render(null, container);

    // 2. reset() on inner boundary where child still throws and inner fallback now throws -> escalates to outer boundary!
    outerLog.length = 0;
    crashInnerFallback.value = false;
    crashChild.value = true;
    render(h(NestedTree), container);
    assert.equal(container.querySelector('#inner-caught').textContent, 'InnerCaught:inner-signal-boom');

    crashInnerFallback.value = true;
    innerReset();
    assert.equal(
      container.querySelector('#outer-caught').textContent,
      'OuterCaught:inner-fb-boom:inner-signal-boom',
    );
    assert.deepEqual(outerLog, ['outer:update:inner-fb-boom:inner-signal-boom']);
    render(null, container);
  });

  it('preserves clean exports on packages/core/vdom.js facade with zero use* hooks', () => {
    const expected = [
      'Fragment',
      'VNODE_BRAND',
      'APP_BRAND',
      'PORTAL_TYPE',
      'ERROR_BOUNDARY_TYPE',
      'isUnsafeUrl',
      'escapeHtml',
      'escapeAttr',
      'adoptStylesheet',
      'releaseStylesheets',
      'h',
      'isVNode',
      'createContext',
      'AppContext',
      'isRenderingSSR',
      'inject',
      'runInInjectionContext',
      'getContext',
      'createId',
      'getSsrState',
      'ssrSignal',
      'isServer',
      'isBrowser',
      'onInit',
      'onChanges',
      'afterViewInit',
      'afterViewChecked',
      'onDestroy',
      'onMount',
      'onCleanup',
      'Show',
      'For',
      'Portal',
      'ErrorBoundary',
      'render',
      'hydrate',
      'renderToString',
      'serializeStyle',
      'neutralizeRawText',
    ];
    for (const key of expected) {
      assert.ok(key in vdomFacade, `vdom.js facade missing export: ${key}`);
    }
    const removed = [
      'useState',
      'useEffect',
      'useMemo',
      'useCallback',
      'useRef',
      'useContext',
      'useSignal',
      'useComputed',
      'useId',
      'useSsrState',
    ];
    for (const key of removed) {
      assert.equal(key in vdomFacade, false, `vdom.js facade must not export removed hook: ${key}`);
    }
  });

  it('batches reactive updates inside createErrorBoundaryReset() without double-rendering or duplicating DOM', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const fail = signal(true);
    const val = signal(0);
    let resetFn = null;
    let initRuns = 0;

    function Recoverable() {
      if (fail.value) throw new Error('fail-first');
      onInit(() => {
        initRuns++;
        val.value = 99;
      });
      return h('span', { id: 'ok' }, String(val.value));
    }

    render(
      h(
        ErrorBoundary,
        {
          fallback: (_err, reset) => {
            resetFn = reset;
            return h('em', null, 'fallback');
          },
        },
        h(Recoverable),
      ),
      container,
    );
    assert.equal(container.textContent, 'fallback');

    fail.value = false;
    resetFn();
    assert.equal(initRuns, 1);
    assert.equal(container.childNodes.length, 1);
    assert.equal(container.querySelector('#ok').textContent, '99');

    render(null, container);
    assert.equal(val._subs.size, 0);
  });

  it('does not leave ROOTS in half-hydrated state and rolls back components + portals on uncaught Portal error during hydrate() (M-19)', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const portalTarget1 = doc.createElement('div');
    const portalTarget2 = doc.createElement('div');
    doc.body.appendChild(container);
    doc.body.appendChild(portalTarget1);
    doc.body.appendChild(portalTarget2);

    const liveSig = signal('v1');
    let initCleaned = 0;
    let portalSig = signal('p1');

    function HydratedComp() {
      onInit(() => () => {
        initCleaned++;
      });
      return h('span', { id: 'inner' }, liveSig.value);
    }
    function HealthyPortalChild() {
      return h('em', null, portalSig.value);
    }
    function BoomPortalChild() {
      throw new Error('uncaught-portal-hydrate-boom');
    }

    const ssr = renderToString(h('div', null, h(HydratedComp)));
    assert.equal(ssr, '<div><span id="inner">v1</span></div>');
    parseSsrHtmlInto(container, ssr);
    const originalDiv = container.firstChild;

    assert.throws(() => {
      hydrate(
        h(
          'div',
          null,
          h(HydratedComp),
          h(Portal, { target: portalTarget1 }, h(HealthyPortalChild)),
          h(Portal, { target: portalTarget2 }, h('b', null, 'partial'), h(BoomPortalChild)),
        ),
        container,
      );
    }, /uncaught-portal-hydrate-boom/);

    // Components and mounted portals must be rolled back completely
    assert.equal(liveSig._subs.size, 0, 'hydrated component scope must be disposed on uncaught portal error');
    assert.equal(portalSig._subs.size, 0, 'earlier portal component scope must be disposed on uncaught portal error');
    assert.equal(initCleaned, 1, 'hydrated component onInit cleanup must run on rollback');
    assert.equal(portalTarget1.childNodes.length, 0, 'earlier mounted portal DOM must be removed on rollback');
    assert.equal(portalTarget2.childNodes.length, 0, 'partial throwing portal DOM must be removed on rollback');

    // ROOTS must NOT be committed in half-hydrated state: a subsequent clean hydrate() reuses SSR DOM & attaches listeners!
    let clicks = 0;
    hydrate(
      h('div', { onClick: () => { clicks++; } }, h(HydratedComp)),
      container,
    );
    assert.strictEqual(container.firstChild, originalDiv, 'clean retry hydrate() must reuse existing SSR DOM in place');
    originalDiv.dispatchEvent('click');
    assert.equal(clicks, 1, 'event listener must attach cleanly on retry hydrate()');

    render(null, container);
    assert.equal(liveSig._subs.size, 0);
  });

  it('unmounts ErrorBoundary fallback on subsequent uncaught Portal throw during hydrate() and isolates throwing callback refs (H-3)', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const portalTarget1 = doc.createElement('div');
    const portalTarget2 = doc.createElement('div');
    doc.body.appendChild(container);
    doc.body.appendChild(portalTarget1);
    doc.body.appendChild(portalTarget2);

    // 1. Portal 1 throws inside ErrorBoundary (mounting reactive FallbackComp), then Portal 2 throws uncaught
    const fbSig = signal(0);
    let fbDestroyed = 0;

    function FallbackComp() {
      onDestroy(() => {
        fbDestroyed++;
      });
      return h('span', { id: 'fb-span' }, `fallback-${fbSig.value}`);
    }
    function BoomPortal1() {
      throw new Error('portal-1-boom');
    }
    function BoomPortal2() {
      throw new Error('portal-2-uncaught-boom');
    }
    function TwoPortalsTree() {
      return h(
        'div',
        null,
        h(
          ErrorBoundary,
          { fallback: () => h(FallbackComp) },
          h('p', null, 'inner'),
          h(Portal, { target: portalTarget1 }, h(BoomPortal1)),
        ),
        h(Portal, { target: portalTarget2 }, h(BoomPortal2)),
      );
    }

    const ssr = renderToString(h(TwoPortalsTree));
    assert.equal(ssr, '<div><p>inner</p></div>');
    parseSsrHtmlInto(container, ssr);

    assert.throws(() => hydrate(h(TwoPortalsTree), container), /portal-2-uncaught-boom/);
    assert.equal(fbDestroyed, 1, 'ErrorBoundary fallback must be unmounted on subsequent uncaught portal rollback');
    assert.equal(fbSig._subs.size, 0, 'ErrorBoundary fallback signal subscriptions must be disposed on rollback');
    assert.equal(container.querySelector('#fb-span'), null, 'ErrorBoundary fallback DOM must be removed on rollback');

    // Mutating fallback signal must not resurrect or re-render rolled-back fallback
    fbSig.value = 1;
    assert.equal(container.querySelector('#fb-span'), null);

    // 2. Throwing callback ref during hydrate() must NOT skip remaining refs, commitEffects, or flushPending()
    const refContainer = doc.createElement('div');
    doc.body.appendChild(refContainer);
    const reactiveSig = signal('before');
    let secondRefEl = null;
    let onMountCalled = false;
    let afterViewInitCalled = false;

    function HydrateRefTree() {
      onMount(() => {
        onMountCalled = true;
        reactiveSig.value = 'after-flush';
      });
      afterViewInit(() => {
        afterViewInitCalled = true;
      });
      return h(
        'div',
        null,
        h('span', {
          id: 'r1',
          ref: () => {
            throw new Error('hydrate-ref1-boom');
          },
        }, 'one'),
        h('em', {
          id: 'r2',
          ref: (el) => {
            secondRefEl = el;
          },
        }, reactiveSig.value),
      );
    }

    const refSsr = renderToString(h(HydrateRefTree));
    assert.equal(refSsr, '<div><span id="r1">one</span><em id="r2">before</em></div>');
    parseSsrHtmlInto(refContainer, refSsr);
    const existingEm = refContainer.querySelector('#r2');

    assert.throws(() => hydrate(h(HydrateRefTree), refContainer), /hydrate-ref1-boom/);
    assert.strictEqual(secondRefEl, existingEm, 'remaining hydrated refs must still run after earlier ref throws');
    assert.equal(onMountCalled, true, 'onMount commitEffect must still run when an earlier hydrated ref throws');
    assert.equal(afterViewInitCalled, true, 'afterViewInit commitEffect must still run when an earlier hydrated ref throws');
    assert.equal(existingEm.textContent, 'after-flush', 'flushPending() must still flush signal updates from commitEffects');

    render(null, refContainer);
    assert.equal(reactiveSig._subs.size, 0);
  });

  it('H-4: hydrate() batches hydratedRefs inside commitDepth so a callback ref writing a signal does not duplicate onMount/afterViewInit or expose null refs', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    doc.body.appendChild(container);

    const status = signal('initial');
    const secondRef = { current: null };
    let onMountCalls = 0;
    let afterViewInitCalls = 0;
    const refsSeenInOnMount = [];
    const refsSeenInAfterViewInit = [];

    function HydratedRefSignalComp() {
      onMount(() => {
        onMountCalls++;
        refsSeenInOnMount.push(secondRef.current);
      });
      afterViewInit(() => {
        afterViewInitCalls++;
        refsSeenInAfterViewInit.push(secondRef.current);
      });
      return h(
        'div',
        null,
        h('button', {
          id: 'btn',
          ref: (el) => {
            if (el) {
              status.value = 'updated-from-ref';
            }
          },
        }, 'go'),
        h('span', { id: 'label', ref: secondRef }, status.value),
      );
    }

    const ssr = renderToString(h(HydratedRefSignalComp));
    assert.equal(ssr, '<div><button id="btn">go</button><span id="label">initial</span></div>');
    parseSsrHtmlInto(container, ssr);
    const spanEl = container.querySelector('#label');

    hydrate(h(HydratedRefSignalComp), container);

    assert.equal(onMountCalls, 1, 'onMount must run exactly once during hydrate() even when a callback ref writes a signal');
    assert.equal(afterViewInitCalls, 1, 'afterViewInit must run exactly once during hydrate() even when a callback ref writes a signal');
    assert.deepEqual(refsSeenInOnMount, [spanEl], 'later refs must already be attached when onMount runs');
    assert.deepEqual(refsSeenInAfterViewInit, [spanEl], 'later refs must already be attached when afterViewInit runs');
    assert.equal(spanEl.textContent, 'updated-from-ref', 'signal write from callback ref must flush cleanly after commit effects');

    render(null, container);
    assert.equal(status._subs.size, 0);
  });

  it('M-2: ErrorBoundary isolates throwing unmountInstance cleanups during escalateBoundaryError, reset(), and resetKeys recovery', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');

    // 1. escalateBoundaryError (child throws on reactive update while sibling cleanup throws on unmount)
    const shouldCrash = signal(false);
    let resetFn = null;

    function ThrowingCleanupChild() {
      onCleanup(() => {
        throw new Error('child-unmount-boom');
      });
      return h('span', { id: 'cleanup-child' }, 'alive');
    }

    function CrashingSibling() {
      if (shouldCrash.value) {
        throw new Error('sibling-update-boom');
      }
      return h('em', null, 'ok');
    }

    function ThrowingCleanupFallback({ reset }) {
      resetFn = reset;
      onCleanup(() => {
        throw new Error('fallback-unmount-boom');
      });
      return h('div', { id: 'fb' }, 'recovered-fallback');
    }

    const resetKey = signal(0);
    function Host() {
      return h(
        ErrorBoundary,
        {
          resetKeys: [resetKey.value],
          fallback: (_err, reset) => h(ThrowingCleanupFallback, { reset }),
        },
        h(ThrowingCleanupChild),
        h(CrashingSibling),
      );
    }

    render(h(Host), container);
    assert.equal(container.textContent, 'aliveok');

    // Trigger reactive crash in CrashingSibling -> escalateBoundaryError must survive ThrowingCleanupChild's throwing cleanup
    shouldCrash.value = true;
    assert.equal(container.textContent, 'recovered-fallback', 'ErrorBoundary must still render fallback when oldChild cleanup throws');

    // 2. reset() must survive ThrowingCleanupFallback's throwing cleanup and remount healthy children
    shouldCrash.value = false;
    assert.doesNotThrow(() => resetFn(), 'ErrorBoundary reset() must isolate throwing fallback unmount cleanup');
    assert.equal(container.textContent, 'aliveok');

    // 3. resetKeys change must survive ThrowingCleanupFallback's throwing cleanup and remount healthy children
    shouldCrash.value = true;
    assert.equal(container.textContent, 'recovered-fallback');
    shouldCrash.value = false;
    assert.doesNotThrow(() => {
      resetKey.value = 1;
    }, 'ErrorBoundary resetKeys recovery must isolate throwing fallback unmount cleanup');
    assert.equal(container.textContent, 'aliveok');

    try {
      render(null, container);
    } catch {
      // ThrowingCleanupChild's own cleanup throws on final teardown
    }
  });

  it('M-2: failed render(), hydrate(), rerenderComponent(), and ErrorBoundary commits flush queued external reactive updates without masking primary errors', () => {
    const doc = new MockDocument();
    const ext = signal(0);
    const observed = [];
    const disposeExt = effect(() => {
      observed.push(ext.value);
    });
    assert.deepEqual(observed, [0]);

    try {
      // 1. Failed initial render()
      const c1 = doc.createElement('div');
      function RenderBoom() {
        ext.value = 1;
        throw new Error('primary-render-mount-boom');
      }
      assert.throws(() => render(h(RenderBoom), c1), /primary-render-mount-boom/);
      assert.deepEqual(observed, [0, 1], 'failed initial render() must flush external pendingQueue');

      // 2. Failed update render()
      render(h('div', null, 'ok'), c1);
      function PatchBoom() {
        ext.value = 2;
        throw new Error('primary-render-patch-boom');
      }
      assert.throws(() => render(h(PatchBoom), c1), /primary-render-patch-boom/);
      assert.deepEqual(observed, [0, 1, 2], 'failed update render() must flush external pendingQueue');
      render(null, c1);

      // 3. Failed hydrate() (non-mismatch throw)
      const c2 = doc.createElement('div');
      parseSsrHtmlInto(c2, '<div><span>ok</span></div>');
      function HydrateBoom() {
        ext.value = 3;
        throw new Error('primary-hydrate-boom');
      }
      assert.throws(() => hydrate(h('div', null, h(HydrateBoom)), c2), /primary-hydrate-boom/);
      assert.deepEqual(observed, [0, 1, 2, 3], 'failed hydrate() must flush external pendingQueue');

      // 4. Failed hydrate() (strict mismatch throw)
      const c3 = doc.createElement('div');
      parseSsrHtmlInto(c3, '<div><p>wrong</p></div>');
      function MutateBeforeMismatch() {
        ext.value = 4;
        return h('span', null, 'expected');
      }
      assert.throws(
        () => hydrate(h('div', null, h(MutateBeforeMismatch)), c3, { strict: true }),
        /Element mismatch/,
      );
      assert.deepEqual(observed, [0, 1, 2, 3, 4], 'strict hydrate mismatch must flush external pendingQueue');

      // 5. Failed hydrate() (deferred Portal throw) — must flush external queue AND NOT run discarded hydrate commitEffects
      const c4 = doc.createElement('div');
      const portalTarget = doc.createElement('div');
      doc.body.appendChild(c4);
      doc.body.appendChild(portalTarget);
      let discardedMountEffectRan = false;
      function DiscardedHydratedComp() {
        onMount(() => {
          discardedMountEffectRan = true;
        });
        return h('span', null, 'ok');
      }
      function PortalBoom() {
        ext.value = 5;
        throw new Error('primary-hydrate-portal-boom');
      }
      parseSsrHtmlInto(c4, '<div><span>ok</span></div>');
      assert.throws(
        () => hydrate(h('div', null, h(DiscardedHydratedComp), h(Portal, { target: portalTarget }, h(PortalBoom))), c4),
        /primary-hydrate-portal-boom/,
      );
      assert.equal(discardedMountEffectRan, false, 'discarded hydration commitEffects must not execute during error-exit flush');
      assert.deepEqual(observed, [0, 1, 2, 3, 4, 5], 'failed hydrate() portal mount must flush external pendingQueue');

      // 6. Failed rerenderComponent() direct error exit (batchDepth === 0 && !isFlushing)
      const c5 = doc.createElement('div');
      let crashComp = false;
      function DirectCompBoom() {
        if (crashComp) {
          ext.value = 6;
          throw new Error('primary-rerender-comp-boom');
        }
        return h('span', null, 'idle');
      }
      render(h(DirectCompBoom), c5);
      const compInst = ROOTS.get(c5).instance;
      crashComp = true;
      assert.throws(() => {
        rerenderComponent(compInst);
      }, /primary-rerender-comp-boom/);
      assert.deepEqual(observed, [0, 1, 2, 3, 4, 5, 6], 'failed rerenderComponent() must flush external pendingQueue');
      render(null, c5);

      // 7. Failed rerenderBoundaryChildren() direct error exit (batchDepth === 0 && !isFlushing)
      const c6 = doc.createElement('div');
      let crashBoundary = false;
      function BoundaryChildBoom() {
        if (crashBoundary) {
          throw new Error('boundary-child-boom');
        }
        return h('span', null, 'ok');
      }
      render(
        h(
          ErrorBoundary,
          {
            fallback: () => {
              ext.value = 7;
              throw new Error('primary-boundary-fb-boom');
            },
          },
          h(BoundaryChildBoom),
        ),
        c6,
      );
      const boundaryInst = ROOTS.get(c6).instance.child;
      assert.equal(boundaryInst.kind, 'error-boundary');
      crashBoundary = true;
      assert.throws(() => {
        rerenderBoundaryChildren(boundaryInst);
      }, /primary-boundary-fb-boom/);
      assert.deepEqual(observed, [0, 1, 2, 3, 4, 5, 6, 7], 'failed rerenderBoundaryChildren() must flush external pendingQueue');
      render(null, c6);

      // 8. Failed createErrorBoundaryReset() (reset() child throws AND fallback now throws)
      const c7 = doc.createElement('div');
      let resetFn = null;
      let throwInFallback = false;
      function AlwaysBoom() {
        throw new Error('always-boom');
      }
      render(
        h(
          ErrorBoundary,
          {
            fallback: (_err, reset) => {
              resetFn = reset;
              if (throwInFallback) {
                ext.value = 8;
                throw new Error('primary-reset-fb-boom');
              }
              return h('em', null, 'fb');
            },
          },
          h(AlwaysBoom),
        ),
        c7,
      );
      throwInFallback = true;
      assert.throws(() => resetFn(), /primary-reset-fb-boom/);
      assert.deepEqual(observed, [0, 1, 2, 3, 4, 5, 6, 7, 8], 'failed ErrorBoundary reset() must flush external pendingQueue');
      render(null, c7);

      // 9. Error thrown inside queued external effect during error-exit flush must NOT mask the primary render error
      const boomExt = signal(0);
      const disposeBoomExt = effect(() => {
        if (boomExt.value > 0) {
          throw new Error('secondary-flush-error');
        }
      });
      try {
        const c8 = doc.createElement('div');
        function PrimaryBoom() {
          boomExt.value = 1;
          throw new Error('primary-must-win');
        }
        assert.throws(() => render(h(PrimaryBoom), c8), /primary-must-win/);
      } finally {
        disposeBoomExt();
      }

      // 10. Subsequent external signal updates continue flushing normally (batchDepth === 0)
      ext.value = 9;
      assert.deepEqual(observed, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    } finally {
      disposeExt();
    }
    assert.equal(ext._subs.size, 0);
  });

  it('L-1: Portal target-switch unmount completes teardown of all old siblings when an earlier child cleanup throws and rethrows first error', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const targetA = doc.createElement('div');
    const targetB = doc.createElement('div');
    doc.body.appendChild(container);
    doc.body.appendChild(targetA);
    doc.body.appendChild(targetB);

    const liveSig = signal('v1');
    const cleaned = [];
    const thirdRef = { current: null };

    function Child1() {
      onDestroy(() => {
        cleaned.push('c1');
        throw new Error('portal-c1-boom');
      });
      return h('span', { id: 'p1' }, 'one');
    }
    function Child2() {
      onDestroy(() => {
        cleaned.push('c2');
        throw new Error('portal-c2-boom');
      });
      return h('span', { id: 'p2' }, 'two');
    }
    function Child3() {
      onDestroy(() => {
        cleaned.push('c3');
      });
      return h('span', { id: 'p3', ref: thirdRef }, liveSig.value);
    }

    render(
      h('div', null, h(Portal, { target: targetA }, h(Child1), h(Child2), h(Child3))),
      container,
    );
    assert.equal(targetA.childNodes.length, 3);
    assert.equal(liveSig._subs.size, 1);
    assert.ok(thirdRef.current);

    // Switching portal target from targetA -> targetB must tear down ALL 3 old children and rethrow first error
    assert.throws(() => {
      render(
        h('div', null, h(Portal, { target: targetB }, h('em', { id: 'new-p' }, 'fresh'))),
        container,
      );
    }, /portal-c1-boom/);

    assert.deepEqual(cleaned, ['c1', 'c2', 'c3'], 'all old portal siblings must complete teardown even when earlier ones throw');
    assert.equal(liveSig._subs.size, 0, 'later portal child reactive scope must be disposed');
    assert.equal(thirdRef.current, null, 'later portal child ref must be cleared to null');
    assert.equal(targetA.childNodes.length, 0, 'all old portal DOM nodes must be removed from previous target');
    assert.equal(targetB.childNodes.length, 0, 'new portal children must not mount after teardown throw');

    // Subsequent render targeting targetB mounts cleanly without double-unmounting old children
    render(
      h('div', null, h(Portal, { target: targetB }, h('em', { id: 'new-p' }, 'fresh'))),
      container,
    );
    assert.deepEqual(cleaned, ['c1', 'c2', 'c3']);
    assert.equal(targetB.childNodes.length, 1);
    assert.equal(targetB.querySelector('#new-p').textContent, 'fresh');

    render(null, container);
    assert.equal(targetB.childNodes.length, 0);
  });
});
