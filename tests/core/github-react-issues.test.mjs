import fs from 'node:fs';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  h,
  Fragment,
  Component,
  Signal,
  Effect,
  Portal,
  ErrorBoundary,
  signal,
  computed,
  effect,
  batch,
  onMount,
  afterViewInit,
  afterViewChecked,
  render,
  renderToString,
  hydrate,
  __applyClassDecorators,
  __applyMemberDecorators,
} from '../../packages/core/index.js';
import { MockDocument, parseSsrHtmlInto } from './_mock-dom.mjs';

describe('@nulweld/web — upstream React / Preact / Solid / Signals GitHub issue regressions', () => {
  it('preactjs/preact#5327: recovers cleanly after an uncaught render() throws mid-patch without reusing dead unmounted instances or passing detached insertBefore anchors', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');

    // Enforce real browser DOM insertBefore invariant: refNode MUST be a child of parentNode
    const origInsertBefore = container.insertBefore.bind(container);
    container.insertBefore = (node, refNode = null) => {
      if (refNode !== null && refNode !== undefined && refNode.parentNode !== container) {
        throw new DOMException(
          "Failed to execute 'insertBefore' on 'Node': The node before which the new node is to be inserted is not a child of this node.",
          'NotFoundError',
        );
      }
      return origInsertBefore(node, refNode);
    };

    const liveSig = signal('v1');
    function LiveBox({ tag, label }) {
      return h(tag, { id: 'box' }, `${label}:${liveSig.value}`);
    }
    function Boom({ boom }) {
      if (boom) throw new Error('mid-patch-boom');
      return h('b', { id: 'boom-ok' }, 'ok');
    }
    function App({ boxTag, label, boom }) {
      return h(
        Fragment,
        null,
        h(LiveBox, { tag: boxTag, label }),
        h(Boom, { boom }),
        h('i', { id: 'tail' }, 'z'),
      );
    }

    // 1. Initial good render
    render(h(App, { boxTag: 'span', label: 'A', boom: false }), container);
    assert.equal(container.textContent, 'A:v1okz');
    assert.equal(container.childNodes.length, 3);
    assert.equal(liveSig._subs.size, 1);

    // 2. Patch replaces <span> with <p> inside LiveBox (unmounting <span>, mounting <p>),
    // then sibling Boom throws -> rollbackCreated() unmounts <p>, leaving LiveBox.child unmounted.
    assert.throws(() => {
      render(h(App, { boxTag: 'p', label: 'B', boom: true }), container);
    }, /mid-patch-boom/);

    // 3. Recovery render with same <p> tag MUST mount a fresh live <p> into container (not reuse dead unmounted <p>)
    render(h(App, { boxTag: 'p', label: 'C', boom: false }), container);
    assert.equal(container.childNodes.length, 3, 'must render exactly one copy of the tree with zero duplicates');
    assert.equal(container.childNodes[0].localName, 'p');
    assert.equal(container.textContent, 'C:v1okz');

    // Verify reactive signal subscription on recovered tree is alive
    liveSig.value = 'v2';
    assert.equal(container.textContent, 'C:v2okz');

    // 4. Also test incompatible tag replacement after rollback (forces patchInstance replaceAnchor path)
    assert.throws(() => {
      render(h(App, { boxTag: 'section', label: 'D', boom: true }), container);
    }, /mid-patch-boom/);
    assert.doesNotThrow(() => {
      render(h(App, { boxTag: 'article', label: 'E', boom: false }), container);
    }, 'replaceAnchor must never pass a detached DOM node to parentDom.insertBefore()');
    assert.equal(container.childNodes.length, 3);
    assert.equal(container.childNodes[0].localName, 'article');
    assert.equal(container.textContent, 'E:v2okz');

    render(null, container);
    assert.equal(liveSig._subs.size, 0);
  });

  it('preactjs/preact#4737: re-syncs enclosing <select value> when a nested child component independently adds matching <option> via signal', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const items = signal([
      { id: 'a', label: 'Alpha' },
      { id: 'b', label: 'Beta' },
    ]);
    const selected = signal('c');

    function OptionList() {
      return h(
        Fragment,
        null,
        ...items.value.map((item) => h('option', { key: item.id, value: item.id }, item.label)),
      );
    }

    function Form() {
      return h(
        'select',
        { id: 'picker', value: selected.value },
        h('optgroup', { label: 'Items' }, h(OptionList)),
      );
    }

    render(h(Form), container);
    const select = container.querySelector('#picker');
    // Initially 'c' does not exist in DOM options yet
    assert.equal(select.value, '');

    // Independently update OptionList's signal (Form itself does NOT re-render!)
    items.value = [
      { id: 'a', label: 'Alpha' },
      { id: 'b', label: 'Beta' },
      { id: 'c', label: 'Gamma' },
    ];
    assert.equal(select.value, 'c', 'enclosing <select> must sync .value when child component mounts matching <option>');

    render(null, container);
    assert.equal(items._subs.size, 0);
    assert.equal(selected._subs.size, 0);
  });

  it('preactjs/preact#1562: supports <select multiple value={[...]}> in DOM render, reactive patch, hydrate, and SSR (including implicit option text value)', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const picked = signal(['a', 'Gamma']);

    function MultiSelect() {
      return h(
        'select',
        { id: 'multi', multiple: true, value: picked.value },
        h('option', { value: 'a' }, 'Alpha'),
        h('option', { value: 'b' }, 'Beta'),
        h('option', null, 'Gamma'),
      );
    }

    // 1. SSR marks all matching options selected (including option without explicit value prop)
    const ssr = renderToString(h(MultiSelect));
    assert.equal(
      ssr,
      '<select id="multi" multiple><option value="a" selected>Alpha</option><option value="b">Beta</option><option selected>Gamma</option></select>',
    );

    // 2. Hydration preserves multi-select selections
    parseSsrHtmlInto(container, ssr);
    hydrate(h(MultiSelect), container);
    const getSelected = (el) => el.querySelectorAll('option').map((o) => o.selected);
    assert.deepEqual(getSelected(container.querySelector('#multi')), [true, false, true]);

    // 3. Reactive update changes selected array
    picked.value = ['b'];
    assert.deepEqual(getSelected(container.querySelector('#multi')), [false, true, false]);

    // 4. Client render from scratch
    render(null, container);
    picked.value = ['a', 'b'];
    render(h(MultiSelect), container);
    assert.deepEqual(getSelected(container.querySelector('#multi')), [true, true, false]);

    render(null, container);
    assert.equal(picked._subs.size, 0);
  });

  it('facebook/react controlled <input type="range" value max>: applies type/min/max/step before value and checked on <input>', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');

    // Simulate real browser range clamping: setting .value before max clamps to default max=100
    const origCreate = doc.createElement.bind(doc);
    doc.createElement = (tag) => {
      const el = origCreate(tag);
      if (tag.toLowerCase() === 'input') {
        let clampedVal = '';
        Object.defineProperty(el, 'value', {
          get() {
            return clampedVal;
          },
          set(v) {
            if (el.getAttribute('type') === 'range') {
              const min = el.hasAttribute('min') ? Number(el.getAttribute('min')) : 0;
              const max = el.hasAttribute('max') ? Number(el.getAttribute('max')) : 100;
              const num = Number(v);
              clampedVal = String(Math.min(max, Math.max(min, Number.isFinite(num) ? num : min)));
            } else {
              clampedVal = String(v);
            }
          },
          configurable: true,
        });
      }
      return el;
    };

    // Intentionally pass `value` BEFORE `type`, `min`, `max`
    render(h('input', { value: 150, type: 'range', min: 0, max: 200 }), container);
    assert.equal(container.firstChild.value, '150', 'value must be applied after type/min/max so range input is not clamped to 100');

    render(h('input', { value: 250, type: 'range', min: 0, max: 300 }), container);
    assert.equal(container.firstChild.value, '250');

    render(null, container);
  });

  it('preactjs/preact#5287 & #4436 (React 19): stores callback ref cleanup per-instance so shared refs and remounts clean up each element exactly once', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const log = [];

    const makeRef = () => (el) => {
      log.push(`attach:${el ? el.textContent : 'null'}`);
      if (!el) return;
      const label = el.textContent;
      return () => log.push(`cleanup:${label}`);
    };

    // 1. Same callback ref mounted again after unmount -> cleanup runs ONCE, never twice, and ref(null) is NOT called
    const ref1 = makeRef();
    render(h('p', { ref: ref1 }, 'A'), container);
    render(null, container);
    render(h('p', { ref: ref1 }, 'B'), container);
    assert.deepEqual(log, ['attach:A', 'cleanup:A', 'attach:B']);
    render(null, container);
    assert.deepEqual(log, ['attach:A', 'cleanup:A', 'attach:B', 'cleanup:B']);

    // 2. Single callback ref shared across multiple list items -> each element gets its own isolated cleanup
    log.length = 0;
    const shared = makeRef();
    render(
      h('ul', null, h('li', { ref: shared }, 'Item1'), h('li', { ref: shared }, 'Item2')),
      container,
    );
    assert.deepEqual(log, ['attach:Item1', 'attach:Item2']);
    render(null, container);
    assert.deepEqual(log, ['attach:Item1', 'attach:Item2', 'cleanup:Item1', 'cleanup:Item2']);

    // 3. Ref prop swap runs old cleanup once and attaches new ref
    log.length = 0;
    const refA = makeRef();
    const refB = makeRef();
    render(h('span', { ref: refA }, 'Swap'), container);
    render(h('span', { ref: refB }, 'Swap'), container);
    assert.deepEqual(log, ['attach:Swap', 'cleanup:Swap', 'attach:Swap']);
    render(null, container);
    assert.deepEqual(log, ['attach:Swap', 'cleanup:Swap', 'attach:Swap', 'cleanup:Swap']);

    // 4. Hydration also captures per-instance callback ref cleanup
    log.length = 0;
    const hydRef = makeRef();
    parseSsrHtmlInto(container, '<div>Hyd</div>');
    hydrate(h('div', { ref: hydRef }, 'Hyd'), container);
    assert.deepEqual(log, ['attach:Hyd']);
    render(null, container);
    assert.deepEqual(log, ['attach:Hyd', 'cleanup:Hyd']);

    // 5. Class Component callback ref cleanup also runs per-instance without calling ref(null)
    const clsRefLog = [];
    class RefTarget extends Component {
      render() {
        return h('div', null, 'cls');
      }
    }
    const clsRef = (inst) => {
      clsRefLog.push(inst ? 'attach-cls' : 'null-cls');
      if (!inst) return;
      return () => clsRefLog.push('cleanup-cls');
    };
    render(h(RefTarget, { ref: clsRef }), container);
    render(null, container);
    assert.deepEqual(clsRefLog, ['attach-cls', 'cleanup-cls']);

    // 6. Classic callback ref returning void still receives ref(null) on unmount (backwards compatibility)
    const classicCalls = [];
    const classicRef = (el) => {
      classicCalls.push(el ? el.localName : null);
    };
    render(h('em', { ref: classicRef }, 'classic'), container);
    render(null, container);
    assert.deepEqual(classicCalls, ['em', null]);
  });

  it('preactjs/preact#4992, #4721, #278 & #4574: preserves SVG namespace in root SVG containers, <Portal> into <g> vs <foreignObject>, and maps SVG camelCase attrs', () => {
    const doc = new MockDocument();
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const HTML_NS = 'http://www.w3.org/1999/xhtml';

    // 1. Direct render() into an <svg> container creates children in SVG_NS
    const svgRoot = doc.createElementNS(SVG_NS, 'svg');
    render(
      h('g', null, h('rect', { width: 10, height: 10, fillOpacity: 0.5, clipPath: 'url(#c)', textAnchor: 'middle' })),
      svgRoot,
    );
    const g = svgRoot.firstChild;
    const rect = g.firstChild;
    assert.equal(g.namespaceURI, SVG_NS);
    assert.equal(rect.namespaceURI, SVG_NS);
    assert.equal(rect.getAttribute('fill-opacity'), '0.5');
    assert.equal(rect.getAttribute('clip-path'), 'url(#c)');
    assert.equal(rect.getAttribute('text-anchor'), 'middle');
    render(null, svgRoot);

    // 2. Portal into <g> creates SVG children; Portal into <foreignObject> creates HTML children!
    const host = doc.createElement('div');
    const portalSvgG = doc.createElementNS(SVG_NS, 'g');
    const portalForeignObj = doc.createElementNS(SVG_NS, 'foreignObject');
    doc.body.appendChild(host);
    doc.body.appendChild(portalSvgG);
    doc.body.appendChild(portalForeignObj);

    render(
      h(
        'div',
        null,
        h(Portal, { target: portalSvgG }, h('circle', { cx: 5, cy: 5, r: 4, strokeOpacity: 0.8 })),
        h(Portal, { target: portalForeignObj }, h('div', { className: 'html-in-fo' }, 'HTML')),
      ),
      host,
    );
    assert.equal(portalSvgG.firstChild.namespaceURI, SVG_NS, 'Portal into SVG <g> must create SVG elements');
    assert.equal(portalSvgG.firstChild.getAttribute('stroke-opacity'), '0.8');
    assert.equal(portalForeignObj.firstChild.namespaceURI, HTML_NS, 'Portal into SVG <foreignObject> must create HTML elements');
    assert.equal(portalForeignObj.firstChild.getAttribute('class'), 'html-in-fo');
    render(null, host);

    // 3. SSR serializes camelCase SVG attributes to kebab-case and index.d.ts includes SVG href/clipPath/fillOpacity
    const ssrSvg = renderToString(
      h(
        'svg',
        { viewBox: '0 0 24 24' },
        h('path', { d: 'M0 0', clipRule: 'evenodd', fillOpacity: 0.4, strokeMiterlimit: 4, vectorEffect: 'non-scaling-stroke' }),
      ),
    );
    assert.ok(ssrSvg.includes('viewBox="0 0 24 24"'));
    assert.ok(ssrSvg.includes('clip-rule="evenodd"'));
    assert.ok(ssrSvg.includes('fill-opacity="0.4"'));
    assert.ok(ssrSvg.includes('stroke-miterlimit="4"'));
    assert.ok(ssrSvg.includes('vector-effect="non-scaling-stroke"'));

    const coreDts = fs.readFileSync(new URL('../../packages/core/index.d.ts', import.meta.url), 'utf8');
    assert.match(coreDts, /interface SVGAttributes[\s\S]*?href\?: string;/);
    assert.match(coreDts, /interface SVGAttributes[\s\S]*?clipPath\?: string;/);
    assert.match(coreDts, /interface SVGAttributes[\s\S]*?fillOpacity\?: string \| number;/);
  });

  it('facebook/react ErrorBoundary lifecycle & preactjs/preact#5346: catches onMount/afterViewInit/onUpdate/@Effect throws and falsy throws across render, update, and hydrate', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const errors = [];
    let fallbackMounted = false;

    // 1. Functional component throwing inside onMount() during mount
    function BadMountFn() {
      onMount(() => {
        throw new Error('fn-onmount-boom');
      });
      return h('span', null, 'child');
    }
    function FallbackWithMount({ message }) {
      afterViewInit(() => {
        fallbackMounted = true;
      });
      return h('p', { id: 'fb' }, `Caught:${message}`);
    }

    render(
      h(
        ErrorBoundary,
        {
          onError: (err, info) => errors.push(`${info.phase}:${err.message}`),
          fallback: (err) => h(FallbackWithMount, { message: err.message }),
        },
        h(BadMountFn),
      ),
      container,
    );
    assert.equal(container.querySelector('#fb').textContent, 'Caught:fn-onmount-boom');
    assert.equal(fallbackMounted, true, 'fallback post-commit afterViewInit must run after escalating lifecycle throw');
    assert.deepEqual(errors, ['mount:fn-onmount-boom']);
    render(null, container);

    // 2. Class component throwing inside @Effect() on BOTH reactive signal update AND initial mount
    const trigger = signal(false);
    let clsFallbackMounted = false;
    class ClassLifecycleBoomBase extends Component {
      count = 0;
      watchTrigger() {
        if (trigger.value) {
          throw new Error('class-effect-update-boom');
        }
      }
      render() {
        return h('div', { id: 'cls' }, `c=${this.count}`);
      }
    }
    __applyMemberDecorators([Signal()], ClassLifecycleBoomBase.prototype, 'count', undefined);
    __applyMemberDecorators(
      [Effect()],
      ClassLifecycleBoomBase.prototype,
      'watchTrigger',
      Object.getOwnPropertyDescriptor(ClassLifecycleBoomBase.prototype, 'watchTrigger'),
    );
    const ClassLifecycleBoom = __applyClassDecorators([Component()], ClassLifecycleBoomBase);

    function ClsFallback({ message }) {
      afterViewInit(() => {
        clsFallbackMounted = true;
      });
      return h('strong', { id: 'cls-fb' }, message);
    }

    errors.length = 0;
    render(
      h(
        ErrorBoundary,
        {
          onError: (err, info) => errors.push(`${info.phase}:${err.message}`),
          fallback: (err) => h(ClsFallback, { message: err.message }),
        },
        h(ClassLifecycleBoom),
      ),
      container,
    );
    assert.equal(container.querySelector('#cls').textContent, 'c=0');

    // Triggering the reactive @Effect() throw on signal update is caught by ErrorBoundary!
    trigger.value = true;
    assert.equal(container.querySelector('#cls-fb').textContent, 'class-effect-update-boom');
    assert.equal(clsFallbackMounted, true, 'fallback afterViewInit must run after reactive @Effect() escalation');
    assert.deepEqual(errors, ['update:class-effect-update-boom']);
    assert.equal(trigger._subs.size, 0, 'unmounted class @Effect() subscription must be disposed');
    render(null, container);

    // Also verify class @Effect() throwing on initial mount (trigger already true) is caught!
    errors.length = 0;
    render(
      h(
        ErrorBoundary,
        {
          onError: (err, info) => errors.push(`${info.phase}:${err.message}`),
          fallback: (err) => h('strong', { id: 'cls-mount-fb' }, err.message),
        },
        h(ClassLifecycleBoom),
      ),
      container,
    );
    assert.equal(container.querySelector('#cls-mount-fb').textContent, 'class-effect-update-boom');
    assert.deepEqual(errors, ['mount:class-effect-update-boom']);
    assert.equal(trigger._subs.size, 0);
    render(null, container);
    trigger.value = false;

    // Functional afterViewChecked() throwing during reactive signal update is caught by ErrorBoundary
    errors.length = 0;
    const step = signal(0);
    function UpdateLifecycleBoom() {
      const s = step.value;
      afterViewChecked(() => {
        if (s > 0) throw new Error('afterViewChecked-update-boom');
      });
      return h('span', { id: 'step' }, String(s));
    }
    render(
      h(
        ErrorBoundary,
        {
          onError: (err, info) => errors.push(`${info.phase}:${err.message}`),
          fallback: (err) => h('em', { id: 'upd-fb' }, err.message),
        },
        h(UpdateLifecycleBoom),
      ),
      container,
    );
    assert.equal(container.querySelector('#step').textContent, '0');
    step.value = 1;
    assert.equal(container.querySelector('#upd-fb').textContent, 'afterViewChecked-update-boom');
    assert.deepEqual(errors, ['update:afterViewChecked-update-boom']);
    render(null, container);

    // 3. Hydrated component throwing in afterViewInit() is caught by enclosing ErrorBoundary
    errors.length = 0;
    function HydrateMountBoom() {
      afterViewInit(() => {
        throw new Error('hydrate-mount-boom');
      });
      return h('span', null, 'ssr-ok');
    }
    const ssrTree = h(
      ErrorBoundary,
      {
        onError: (err, info) => errors.push(`${info.phase}:${err.message}`),
        fallback: (err) => h('b', { id: 'hyd-fb' }, err.message),
      },
      h(HydrateMountBoom),
    );
    const ssr = renderToString(ssrTree);
    assert.equal(ssr, '<span>ssr-ok</span>');
    parseSsrHtmlInto(container, ssr);
    hydrate(ssrTree, container);
    assert.equal(container.querySelector('#hyd-fb').textContent, 'hydrate-mount-boom');
    assert.deepEqual(errors, ['mount:hydrate-mount-boom']);
    render(null, container);

    // 4. preactjs/preact#5346: throwing falsy values (null, undefined, 0, '') is caught cleanly by ErrorBoundary
    for (const falsyErr of [null, undefined, 0, '']) {
      render(
        h(
          ErrorBoundary,
          { fallback: (err) => h('span', { id: 'falsy-fb' }, `falsy:${String(err)}`) },
          h(() => {
            throw falsyErr;
          }),
        ),
        container,
      );
      assert.equal(container.querySelector('#falsy-fb').textContent, `falsy:${String(falsyErr)}`);
      render(null, container);
    }
  });

  it('preactjs/signals#995 & solidjs/solid#4365: recovers from interrupted computed refresh and caught dynamic cycles without getting stuck or glitching', () => {
    // 1. preactjs/signals#995: stack overflow interrupting computed._refresh() never leaves _computing stuck
    const s = signal(0);
    const prev = computed(() => s.value);
    const top = computed(() => prev.value + 1);
    assert.equal(top.value, 1);

    const readDeep = (n) => (n > 0 ? readDeep(n - 1) : top.value);
    let overflowed = false;
    for (let pad = 1000; pad < 30000; pad += 500) {
      s.value++;
      try {
        readDeep(pad);
      } catch (err) {
        if (err instanceof RangeError) {
          overflowed = true;
          break;
        }
      }
    }
    assert.equal(overflowed, true, 'test should trigger a real stack overflow during nested read');
    s.value++;
    assert.equal(top.value, s.value + 1, 'computed must never get stuck throwing Cycle detected after interrupted refresh');
    s.value++;
    assert.equal(top.value, s.value + 1);

    // 2. Caught dynamic cycle inside effect() (only reading `a.value`, NOT reading `toggle` directly)
    // must keep subscription alive and recover even when `a` returns its exact pre-cycle value!
    const toggle = signal(false);
    const a = computed(() => (toggle.value ? b.value : 42));
    const b = computed(() => (toggle.value ? a.value : 0));
    const seen = [];
    const dispose = effect(() => {
      try {
        seen.push(a.value);
      } catch (err) {
        seen.push(`caught:${err.message}`);
      }
    });
    assert.deepEqual(seen, [42]);

    toggle.value = true;
    assert.equal(seen.length, 2);
    assert.match(seen[1], /caught:Cycle detected/);

    // Breaking the cycle back to pre-cycle value 42 must notify the catching effect!
    toggle.value = false;
    assert.deepEqual(seen, [42, seen[1], 42], 'catching effect must recover after dynamic cycle breaks');

    dispose();
    assert.equal(toggle._subs.size, 0);
    assert.equal(a._subs.size, 0);

    // 3. Nested batching + diamond dependency glitch-freedom
    const x = signal(1);
    const left = computed(() => x.value * 2);
    const right = computed(() => x.value * 3);
    const sum = computed(() => left.value + right.value);
    const observed = [];
    const d2 = effect(() => observed.push(sum.value));
    batch(() => {
      x.value = 2;
      batch(() => {
        x.value = 4;
      });
      assert.deepEqual(observed, [5], 'nested batch must not flush before outermost batch exits');
    });
    assert.deepEqual(observed, [5, 20], 'diamond computed must flush once with zero intermediate glitches');
    d2();
  });

  it('M-14: catches throwing @Effect() cleanup functions in <ErrorBoundary> on reactive updates (mount & hydrate) and untracks boundary escalation', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const step = signal(0);
    const fbSignal = signal('fallback-live');
    const errors = [];
    let bodyRuns = 0;
    let fallbackAfterViewInitRan = false;

    class CleanupBoomBase extends Component {
      watchStep() {
        const cur = step.value;
        bodyRuns++;
        return () => {
          if (cur === 0) {
            throw new Error('effect-cleanup-update-boom');
          }
        };
      }
      render() {
        return h('div', { id: 'cleanup-target' }, 'ok');
      }
    }
    __applyMemberDecorators(
      [Effect()],
      CleanupBoomBase.prototype,
      'watchStep',
      Object.getOwnPropertyDescriptor(CleanupBoomBase.prototype, 'watchStep'),
    );
    const CleanupBoom = __applyClassDecorators([Component()], CleanupBoomBase);

    function FallbackView({ message }) {
      afterViewInit(() => {
        fallbackAfterViewInitRan = true;
      });
      return h('strong', { id: 'cleanup-fb' }, `${message}:${fbSignal.value}`);
    }

    // 1. Client render: reactive update triggers throwing @Effect() cleanup -> caught by ErrorBoundary
    render(
      h(
        ErrorBoundary,
        {
          onError: (err, info) => errors.push(`${info.phase}:${err.message}`),
          fallback: (err) => h(FallbackView, { message: err.message }),
        },
        h(CleanupBoom),
      ),
      container,
    );
    assert.equal(container.querySelector('#cleanup-target').textContent, 'ok');
    assert.equal(bodyRuns, 1);

    step.value = 1;
    assert.equal(container.querySelector('#cleanup-fb').textContent, 'effect-cleanup-update-boom:fallback-live');
    assert.equal(fallbackAfterViewInitRan, true, 'fallback post-commit hooks must flush after cleanup escalation');
    assert.deepEqual(errors, ['update:effect-cleanup-update-boom']);
    assert.equal(bodyRuns, 1, 'disposed @Effect() body must not re-run after its cleanup escalated to ErrorBoundary');
    assert.equal(step._subs.size, 0, 'escalated @Effect() subscription must be disposed');
    render(null, container);
    assert.equal(fbSignal._subs.size, 0);

    // 2. Hydrated class component: reactive update triggers throwing @Effect() cleanup -> caught by ErrorBoundary
    step.value = 0;
    bodyRuns = 0;
    errors.length = 0;
    fallbackAfterViewInitRan = false;
    const hydTree = h(
      ErrorBoundary,
      {
        onError: (err, info) => errors.push(`${info.phase}:${err.message}`),
        fallback: (err) => h(FallbackView, { message: err.message }),
      },
      h(CleanupBoom),
    );
    const ssr = renderToString(hydTree);
    assert.equal(ssr, '<div id="cleanup-target">ok</div>');
    parseSsrHtmlInto(container, ssr);
    hydrate(hydTree, container);
    assert.equal(bodyRuns, 1);

    step.value = 1;
    assert.equal(container.querySelector('#cleanup-fb').textContent, 'effect-cleanup-update-boom:fallback-live');
    assert.equal(fallbackAfterViewInitRan, true, 'hydrated fallback post-commit hooks must flush after cleanup escalation');
    assert.deepEqual(errors, ['update:effect-cleanup-update-boom']);
    assert.equal(bodyRuns, 1);
    assert.equal(step._subs.size, 0);
    render(null, container);
    assert.equal(fbSignal._subs.size, 0);

    // 3. Unmounting a component with a throwing @Effect() cleanup must NOT escalate to ErrorBoundary
    step.value = 0;
    errors.length = 0;
    render(
      h(
        ErrorBoundary,
        {
          onError: (err, info) => errors.push(`${info.phase}:${err.message}`),
          fallback: () => h('b', null, 'should-not-render'),
        },
        h(CleanupBoom),
      ),
      container,
    );
    assert.throws(() => render(null, container), /effect-cleanup-update-boom/);
    assert.deepEqual(errors, [], 'unmount cleanup throw must not be routed to ErrorBoundary');
    assert.equal(step._subs.size, 0);

    // 4. Without an ErrorBoundary, throwing @Effect() cleanup still propagates on reactive update
    step.value = 0;
    render(h(CleanupBoom), container);
    assert.throws(() => {
      step.value = 1;
    }, /effect-cleanup-update-boom/);
    render(null, container);
    assert.equal(step._subs.size, 0);

    // 5. Fallback reading a signal during @Effect() body escalation must NOT leak subscription onto the dead @Effect()
    const bodyBoomSig = signal(false);
    const extraSig = signal('initial');
    let extraReadsInFallback = 0;
    class BodyBoomBase extends Component {
      watch() {
        if (bodyBoomSig.value) {
          throw new Error('body-boom');
        }
      }
      render() {
        return h('span', null, 'alive');
      }
    }
    __applyMemberDecorators(
      [Effect()],
      BodyBoomBase.prototype,
      'watch',
      Object.getOwnPropertyDescriptor(BodyBoomBase.prototype, 'watch'),
    );
    const BodyBoom = __applyClassDecorators([Component()], BodyBoomBase);

    render(
      h(
        ErrorBoundary,
        {
          fallback: () => {
            extraReadsInFallback++;
            return h('p', { id: 'untracked-fb' }, extraSig.value);
          },
        },
        h(BodyBoom),
      ),
      container,
    );
    bodyBoomSig.value = true;
    assert.equal(container.querySelector('#untracked-fb').textContent, 'initial');
    assert.equal(extraReadsInFallback, 1);
    assert.equal(extraSig._subs.size, 0, 'escalateBoundaryError must run inside untrack()');
    render(null, container);
    assert.equal(bodyBoomSig._subs.size, 0);
  });

  it('H-6: recovers chained computed() consumers and cycle-catching computed() nodes across dynamic cycles without crashing or unsubscribing', () => {
    // 1. Chained computed() consumer (c -> a <-> b, d -> c) recovers even when returning pre-cycle value
    const toggle = signal(false);
    const a = computed(() => (toggle.value ? b.value : 42));
    const b = computed(() => (toggle.value ? a.value : 0));
    const c = computed(() => a.value + 1);
    const d = computed(() => c.value * 2);

    const caughtSeen = [];
    const dCaught = effect(() => {
      try {
        caughtSeen.push(d.value);
      } catch (err) {
        caughtSeen.push(`caught:${err.message}`);
      }
    });
    assert.deepEqual(caughtSeen, [86]);

    toggle.value = true;
    assert.equal(caughtSeen.length, 2);
    assert.match(caughtSeen[1], /caught:Cycle detected/);

    // Breaking cycle back to exact pre-cycle values (42 -> 43 -> 86) must notify chained consumer!
    toggle.value = false;
    assert.deepEqual(caughtSeen, [86, caughtSeen[1], 86]);
    dCaught();
    assert.equal(toggle._subs.size, 0);
    assert.equal(a._subs.size, 0);
    assert.equal(c._subs.size, 0);
    assert.equal(d._subs.size, 0);

    // 2. Active cycle-catching computed() stays subscribed and recovers cleanly without crashing
    const safeSeen = [];
    const safe = computed(() => {
      try {
        return a.value;
      } catch {
        return 'fallback';
      }
    });
    const dSafe = effect(() => {
      safeSeen.push(safe.value);
    });
    assert.deepEqual(safeSeen, [42]);

    toggle.value = true;
    assert.deepEqual(safeSeen, [42, 'fallback']);

    toggle.value = false;
    assert.deepEqual(safeSeen, [42, 'fallback', 42]);

    dSafe();
    assert.equal(toggle._subs.size, 0);
    assert.equal(a._subs.size, 0);
    assert.equal(safe._subs.size, 0);

    // 3. Inactive (unobserved) cycle-catching computed() recovers after cycle breaks, and can be subscribed mid-cycle
    const toggle2 = signal(false);
    const a2 = computed(() => (toggle2.value ? b2.value : 7));
    const b2 = computed(() => (toggle2.value ? a2.value : 0));
    const safe2 = computed(() => {
      try {
        return a2.value;
      } catch {
        return 'fb2';
      }
    });
    assert.equal(safe2.value, 7);
    toggle2.value = true;
    assert.equal(safe2.value, 'fb2');
    toggle2.value = false;
    assert.equal(safe2.value, 7);

    // Subscribing to safe2 mid-cycle after a2 has pre-cycle deps must not crash and must recover
    toggle2.value = true;
    const midCycleSeen = [];
    const dMid = effect(() => {
      midCycleSeen.push(safe2.value);
    });
    assert.deepEqual(midCycleSeen, ['fb2']);
    toggle2.value = false;
    assert.deepEqual(midCycleSeen, ['fb2', 7]);
    dMid();
    assert.equal(toggle2._subs.size, 0);
    assert.equal(a2._subs.size, 0);
    assert.equal(safe2._subs.size, 0);

    // 4. Cycle member catching its own cycle does NOT create a persistent cycle edge in _deps/_subs
    const toggle3 = signal(false);
    const m2 = computed(() => (toggle3.value ? m1.value : 10));
    const m1 = computed(() => {
      try {
        return m2.value + 1;
      } catch {
        return 'self-fb';
      }
    });
    const mSeen = [];
    const dMember = effect(() => {
      mSeen.push(m1.value);
    });
    assert.deepEqual(mSeen, [11]);
    toggle3.value = true;
    assert.deepEqual(mSeen, [11, 'self-fb']);
    // Must not introduce a cyclic _deps/_subs edge between m1 and m2
    assert.equal(m1._deps.has(m2) && m2._deps.has(m1), false, 'must never create cyclic _deps edge');
    toggle3.value = false;
    assert.equal(m2.value, 10, 'm2 recovers cleanly without infinite recursion');
    dMember();
    assert.equal(toggle3._subs.size, 0);
    assert.equal(m1._subs.size, 0);
    assert.equal(m2._subs.size, 0);

    // 5. Uncaught chained computed() consumer also recovers cleanly after dynamic cycle breaks
    const toggle4 = signal(false);
    const a4 = computed(() => (toggle4.value ? b4.value : 5));
    const b4 = computed(() => (toggle4.value ? a4.value : 0));
    const c4 = computed(() => a4.value * 10);
    const uncaughtSeen = [];
    const dUncaught = effect(() => {
      uncaughtSeen.push(c4.value);
    });
    assert.deepEqual(uncaughtSeen, [50]);
    assert.throws(() => {
      toggle4.value = true;
    }, /Cycle detected/);
    toggle4.value = false;
    assert.deepEqual(uncaughtSeen, [50, 50]);
    dUncaught();
    assert.equal(toggle4._subs.size, 0);
    assert.equal(a4._subs.size, 0);
    assert.equal(c4._subs.size, 0);
  });

  it('L-5: re-entrant unmount or ref swap inside a cleanup-returning callback ref invokes cleanup() once and never ref(null)', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');

    // 1. Re-entrant unmount inside cleanup-returning callback ref during render() (on mounted root)
    const events1 = [];
    const ref1 = (el) => {
      events1.push(el ? 'attach' : 'null');
      if (el) {
        render(null, container);
      }
      return () => {
        events1.push('cleanup');
      };
    };
    render(h('div', null, 'seed'), container);
    render(h('div', { ref: ref1 }, 'hi'), container);
    assert.deepEqual(events1, ['attach', 'cleanup'], 'must invoke cleanup() once and never ref(null)');

    // 2. Re-entrant unmount inside legacy (non-cleanup) callback ref during render()
    const events2 = [];
    const ref2 = (el) => {
      events2.push(el ? 'attach' : 'null');
      if (el) {
        render(null, container);
      }
    };
    render(h('div', null, 'seed'), container);
    render(h('div', { ref: ref2 }, 'legacy'), container);
    assert.deepEqual(events2, ['attach', 'null'], 'legacy ref must still receive ref(null) once on re-entrant unmount');

    // 3. Re-entrant unmount inside cleanup-returning callback ref during hydrate()
    const events3 = [];
    const ref3 = (el) => {
      events3.push(el ? 'attach' : 'null');
      if (el) {
        render(null, container);
      }
      return () => {
        events3.push('cleanup');
      };
    };
    const tree3 = h('div', { ref: ref3 }, 'hyd');
    parseSsrHtmlInto(container, renderToString(tree3));
    hydrate(tree3, container);
    assert.deepEqual(events3, ['attach', 'cleanup'], 'hydrated cleanup ref must invoke cleanup() once and never ref(null)');

    // 4. Re-entrant ref replacement inside cleanup-returning callback ref during render()
    const events4 = [];
    const replacementRef = (el) => {
      events4.push(el ? 'refB:attach' : 'refB:null');
      return () => {
        events4.push('refB:cleanup');
      };
    };
    const initialRef = (el) => {
      events4.push(el ? 'refA:attach' : 'refA:null');
      if (el) {
        render(h('div', { ref: replacementRef }, 'swapped'), container);
      }
      return () => {
        events4.push('refA:cleanup');
      };
    };
    render(h('div', null, 'seed'), container);
    render(h('div', { ref: initialRef }, 'initial'), container);
    assert.deepEqual(events4, ['refA:attach', 'refB:attach', 'refA:cleanup']);
    render(null, container);
    assert.deepEqual(events4, ['refA:attach', 'refB:attach', 'refA:cleanup', 'refB:cleanup']);
  });
});
