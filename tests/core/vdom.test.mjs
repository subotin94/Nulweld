import fs from 'node:fs';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  h,
  html,
  Fragment,
  Component,
  Portal,
  ErrorBoundary,
  Signal,
  Computed,
  Effect,
  signal,
  computed,
  batch,
  onInit,
  onDestroy,
  afterViewInit,
  createContext,
  getContext,
  inject,
  render,
  renderToString,
  hydrate,
  __applyClassDecorators,
  __applyMemberDecorators,
} from '../../packages/core/index.js';
import { MockDocument, parseSsrHtmlInto } from './_mock-dom.mjs';
import { hydrateNode } from '../../packages/core/hydrate.js';
import { patchStyle } from '../../packages/core/dom-utils.js';

describe('vdom — mount, patch, props, Class Components, auto-tracking signals, keyed diff & hydration', () => {
  it('mounts, updates, handles props (class/className, style, booleans, form value, events, refs), and cleans up on unmount', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const inputRef = { current: null };
    const cbRefCalls = [];
    let clicks = 0;

    render(
      html`
        <div className="box" style=${{ color: 'red', marginTop: 8, '--accent': '#0078d4' }}>
          <input ref=${inputRef} type="text" value="hello" required readOnly />
          <select value="b">
            <option value="a">A</option>
            <option value="b">B</option>
          </select>
          <input type="checkbox" checked=${true} disabled=${true} />
          <button ref=${(el) => cbRefCalls.push(el)} onClick=${() => { clicks++; }}>Go</button>
          <svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" /></svg>
        </div>
      `,
      container,
    );

    const box = container.firstChild;
    assert.equal(box.getAttribute('class'), 'box');
    assert.equal(box.style.getPropertyValue('color'), 'red');
    assert.equal(box.style.getPropertyValue('margin-top'), '8px');
    assert.equal(box.style.getPropertyValue('--accent'), '#0078d4');

    assert.equal(inputRef.current.localName, 'input');
    assert.equal(inputRef.current.value, 'hello');
    assert.equal(inputRef.current.required, true);
    assert.equal(inputRef.current.readOnly, true);

    const select = box.querySelector('select');
    assert.equal(select.value, 'b');

    const checkbox = box.querySelectorAll('input')[1];
    assert.equal(checkbox.checked, true);
    assert.equal(checkbox.disabled, true);

    const btn = box.querySelector('button');
    assert.equal(cbRefCalls.length, 1);
    assert.equal(cbRefCalls[0], btn);
    assert.equal(btn.listenerCount, 1);
    btn.dispatchEvent('click');
    assert.equal(clicks, 1);

    const svg = box.querySelector('svg');
    assert.equal(svg.namespaceURI, 'http://www.w3.org/2000/svg');
    assert.equal(svg.firstChild.namespaceURI, 'http://www.w3.org/2000/svg');

    // Patch: update style (remove marginTop, change color), swap string style, update handler
    let clicks2 = 0;
    render(
      html`
        <div class="box-2" style=${{ color: 'blue' }}>
          <input ref=${inputRef} type="text" value="updated" required=${false} readOnly=${false} />
          <select value="a">
            <option value="a">A</option>
            <option value="b">B</option>
          </select>
          <input type="checkbox" checked=${false} disabled=${false} />
          <button ref=${(el) => cbRefCalls.push(el)} onClick=${() => { clicks2++; }}>Go</button>
          <svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" /></svg>
        </div>
      `,
      container,
    );

    assert.equal(box.getAttribute('class'), 'box-2');
    assert.equal(box.style.getPropertyValue('color'), 'blue');
    assert.equal(box.style.getPropertyValue('margin-top'), '');
    assert.equal(inputRef.current.value, 'updated');
    assert.equal(inputRef.current.required, false);
    assert.equal(select.value, 'a');
    assert.equal(checkbox.checked, false);
    assert.equal(checkbox.disabled, false);

    // Event listener reused without churn (still 1 listener)
    assert.equal(btn.listenerCount, 1);
    btn.dispatchEvent('click');
    assert.equal(clicks, 1);
    assert.equal(clicks2, 1);

    // Unmount cleans up listeners, refs, and DOM
    render(null, container);
    assert.equal(container.childNodes.length, 0);
    assert.equal(btn.listenerCount, 0);
    assert.equal(inputRef.current, null);
    assert.equal(cbRefCalls[cbRefCalls.length - 1], null);
  });

  it('supports Class Component @Signal, @Computed, @Effect, signal(), computed(), and auto-batched event handlers', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');

    let renderCount = 0;
    let memoRuns = 0;
    const effectLog = [];

    class CounterBase extends Component {
      a = 1;
      b = 10;
      localSig = signal(5);
      localComp = computed(() => this.localSig.value * 2);
      renderRef = { current: 0 };

      get memoVal() {
        memoRuns++;
        return this.a * 100;
      }

      watchA() {
        const cur = this.a;
        effectLog.push(`mount:${cur}`);
        return () => effectLog.push(`cleanup:${cur}`);
      }

      render() {
        renderCount++;
        this.renderRef.current++;
        return html`
          <div>
            <span id="out">${this.a}-${this.b}-${this.memoVal}-${this.localComp.value}-${this.renderRef.current}</span>
            <button id="both" onClick=${() => { this.a += 1; this.b += 1; }}>Both</button>
            <button id="onlyB" onClick=${() => { this.b += 1; }}>OnlyB</button>
            <button id="sig" onClick=${() => { this.localSig.value += 1; }}>Sig</button>
          </div>
        `;
      }
    }
    __applyMemberDecorators([Signal()], CounterBase.prototype, 'a', undefined);
    __applyMemberDecorators([Signal()], CounterBase.prototype, 'b', undefined);
    __applyMemberDecorators([Computed()], CounterBase.prototype, 'memoVal', Object.getOwnPropertyDescriptor(CounterBase.prototype, 'memoVal'));
    __applyMemberDecorators([Effect()], CounterBase.prototype, 'watchA', Object.getOwnPropertyDescriptor(CounterBase.prototype, 'watchA'));
    const Counter = __applyClassDecorators([Component()], CounterBase);

    render(h(Counter), container);
    assert.equal(container.querySelector('#out').textContent, '1-10-100-10-1');
    assert.equal(renderCount, 1);
    assert.equal(memoRuns, 1);
    assert.deepEqual(effectLog, ['mount:1']);

    // Two @Signal writes inside one click handler coalesce into ONE render
    container.querySelector('#both').dispatchEvent('click');
    assert.equal(renderCount, 2);
    assert.equal(memoRuns, 2);
    assert.equal(container.querySelector('#out').textContent, '2-11-200-10-2');
    assert.deepEqual(effectLog, ['mount:1', 'cleanup:1', 'mount:2']);

    // Changing only `b` does NOT recompute `memoVal` or re-run `a`-dependent @Effect
    container.querySelector('#onlyB').dispatchEvent('click');
    assert.equal(renderCount, 3);
    assert.equal(memoRuns, 2);
    assert.equal(container.querySelector('#out').textContent, '2-12-200-10-3');
    assert.deepEqual(effectLog, ['mount:1', 'cleanup:1', 'mount:2']);

    // Updating local signal() re-renders component via auto-tracking
    container.querySelector('#sig').dispatchEvent('click');
    assert.equal(renderCount, 4);
    assert.equal(container.querySelector('#out').textContent, '2-12-200-12-4');

    // Unmount runs final effect cleanup
    render(null, container);
    assert.deepEqual(effectLog, ['mount:1', 'cleanup:1', 'mount:2', 'cleanup:2']);
  });

  it('auto-tracks signals per component: updates ONLY reading component, prevents zombie children, and cleans up on unmount', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');

    const count = signal(0);
    const other = signal('init');
    let parentRenders = 0;
    let counterRenders = 0;
    let siblingRenders = 0;

    function CounterLeaf() {
      counterRenders++;
      return html`<span id="c">${count.value}</span>`;
    }

    function SiblingLeaf() {
      siblingRenders++;
      return html`<span id="s">${other.value}</span>`;
    }

    function Parent() {
      parentRenders++;
      return html`<div><${CounterLeaf} /><${SiblingLeaf} /></div>`;
    }

    render(h(Parent), container);
    assert.equal(parentRenders, 1);
    assert.equal(counterRenders, 1);
    assert.equal(siblingRenders, 1);

    // Updating `count` re-renders ONLY CounterLeaf
    count.value = 5;
    assert.equal(container.querySelector('#c').textContent, '5');
    assert.equal(parentRenders, 1);
    assert.equal(counterRenders, 2);
    assert.equal(siblingRenders, 1);

    // Unmount releases signal subscriptions completely
    render(null, container);
    assert.equal(count._subs.size, 0);
    assert.equal(other._subs.size, 0);

    // Zombie-child safety: Parent hides Child when `user.value` becomes null;
    // Child reads `user.value.name` — must NOT crash when `user.value` becomes null!
    const user = signal({ name: 'Ada' });
    let childRuns = 0;
    function UserBadge() {
      childRuns++;
      return html`<p>${user.value.name}</p>`;
    }
    function UserShell() {
      return html`<div>${user.value ? html`<${UserBadge} />` : html`<em>Guest</em>`}</div>`;
    }

    render(h(UserShell), container);
    assert.equal(container.textContent, 'Ada');
    assert.equal(childRuns, 1);

    // Parent updates first (depth 0) and unmounts UserBadge (depth 1) before Child can crash
    user.value = null;
    assert.equal(container.textContent, 'Guest');
    assert.equal(childRuns, 1);
    assert.equal(user._subs.size, 1); // only UserShell subscribed

    render(null, container);
    assert.equal(user._subs.size, 0);
  });

  it('preserves exact sibling insertion order when a component toggles between null and DOM', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const show = signal(false);

    function Middle() {
      return show.value ? html`<span id="mid">M</span>` : null;
    }

    function App() {
      return html`<div><span id="a">A</span><${Middle} /><span id="b">B</span></div>`;
    }

    render(h(App), container);
    assert.equal(container.textContent, 'AB');

    show.value = true;
    assert.equal(container.textContent, 'AMB');

    show.value = false;
    assert.equal(container.textContent, 'AB');
  });

  it('supports createContext and getContext / inject (default, nested providers, dynamic updates, explicit undefined)', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');

    const ThemeCtx = createContext('default-theme');

    function Display() {
      const val = getContext(ThemeCtx);
      const viaInject = inject(ThemeCtx);
      assert.strictEqual(val, viaInject);
      return html`<span>${String(val)}</span>`;
    }

    // Default value when no Provider exists
    render(h(Display), container);
    assert.equal(container.textContent, 'default-theme');

    // Nested Providers + dynamic update
    const mode = signal('light');
    function App() {
      return html`
        <${ThemeCtx.Provider} value=${mode.value}>
          <div id="outer"><${Display} /></div>
          <${ThemeCtx.Provider} value=${undefined}>
            <div id="inner"><${Display} /></div>
          <//>
        <//>
      `;
    }

    render(h(App), container);
    assert.equal(container.querySelector('#outer').textContent, 'light');
    assert.equal(container.querySelector('#inner').textContent, 'undefined');

    mode.value = 'dark';
    assert.equal(container.querySelector('#outer').textContent, 'dark');
    assert.equal(container.querySelector('#inner').textContent, 'undefined');
  });

  it('keyed reconciliation preserves DOM node identity, component state, and input focus across prepend/filter/reorder', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');

    const items = signal([
      { id: 'a', label: 'Alpha' },
      { id: 'b', label: 'Beta' },
      { id: 'c', label: 'Gamma' },
      { id: 'd', label: 'Delta' },
    ]);

    class Row extends Component {
      note = signal(this.props.item.label);
      render() {
        return html`
          <li data-id=${this.props.item.id}>
            <input value=${this.note.value} onInput=${(e) => { this.note.value = e.target.value; }} />
          </li>
        `;
      }
    }

    function List() {
      return html`
        <ul>
          ${items.value.map((item) => html`<${Row} key=${item.id} item=${item} />`)}
        </ul>
      `;
    }

    render(h(List), container);
    const ul = container.querySelector('ul');
    const getNodes = () => Object.fromEntries(
      ul.childNodes.map((li) => [li.getAttribute('data-id'), li]),
    );
    const initialNodes = getNodes();

    // Focus the input inside row 'b'
    const inputB = initialNodes.b.querySelector('input');
    inputB.focus();
    assert.equal(doc.activeElement, inputB);

    // 1. Prepend new item 'x': LIS keeps a,b,c,d stationary -> inputB keeps focus!
    items.value = [{ id: 'x', label: 'Xray' }, ...items.value];
    assert.deepEqual(ul.childNodes.map((n) => n.getAttribute('data-id')), ['x', 'a', 'b', 'c', 'd']);
    assert.equal(ul.childNodes[2], initialNodes.b);
    assert.equal(doc.activeElement, inputB);

    // 2. Filter out 'x', 'a', 'd' leaving ['b', 'c']: LIS keeps b,c stationary -> inputB STILL has focus!
    items.value = [
      { id: 'b', label: 'Beta' },
      { id: 'c', label: 'Gamma' },
    ];
    assert.deepEqual(ul.childNodes.map((n) => n.getAttribute('data-id')), ['b', 'c']);
    assert.equal(ul.childNodes[0], initialNodes.b);
    assert.equal(ul.childNodes[1], initialNodes.c);
    assert.equal(doc.activeElement, inputB);

    // 3. Reorder ['c', 'b']: reuses exact DOM nodes (===) and internal Row state
    items.value = [
      { id: 'c', label: 'Gamma' },
      { id: 'b', label: 'Beta' },
    ];
    assert.deepEqual(ul.childNodes.map((n) => n.getAttribute('data-id')), ['c', 'b']);
    assert.equal(ul.childNodes[0], initialNodes.c);
    assert.equal(ul.childNodes[1], initialNodes.b);
  });

  it('hydrates SSR DOM in place (reusing nodes, splitting merged text, attaching events/signals/refs) and falls back cleanly on mismatch', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');

    const count = signal(1);
    const btnRef = { current: null };
    let hydratedEffectRan = false;

    function Page() {
      afterViewInit(() => {
        hydratedEffectRan = true;
      });
      return html`
        <main>
          <p>Count is ${count.value}!</p>
          <button ref=${btnRef} onClick=${() => { count.value += 1; }}>Inc</button>
        </main>
      `;
    }

    // 1. Server renders HTML -> load into container
    const ssrHtml = renderToString(h(Page));
    assert.equal(ssrHtml, '<main><p>Count is 1!</p><button>Inc</button></main>');
    parseSsrHtmlInto(container, ssrHtml);

    const existingMain = container.firstChild;
    const existingP = existingMain.childNodes[0];
    const existingBtn = existingMain.childNodes[1];
    // Confirm SSR parser produced a single merged text node "Count is 1!"
    assert.equal(existingP.childNodes.length, 1);
    assert.equal(existingP.firstChild.nodeValue, 'Count is 1!');

    // 2. Hydrate -> MUST reuse exact DOM nodes!
    hydrate(h(Page), container);
    assert.equal(container.firstChild, existingMain);
    assert.equal(container.firstChild.childNodes[0], existingP);
    assert.equal(container.firstChild.childNodes[1], existingBtn);
    assert.equal(btnRef.current, existingBtn);
    assert.equal(hydratedEffectRan, true);

    // 3. Click event & reactive signal update work live on the hydrated DOM
    existingBtn.dispatchEvent('click');
    assert.equal(count.value, 2);
    assert.equal(existingP.textContent, 'Count is 2!');

    render(null, container);
    assert.equal(count._subs.size, 0);

    // 4. Mismatch fallback: wrong SSR DOM falls back cleanly to client render with zero leaked scopes
    const badContainer = doc.createElement('div');
    parseSsrHtmlInto(badContainer, '<section><span>Stale SSR</span></section>');
    const staleSection = badContainer.firstChild;

    hydrate(h(Page), badContainer);
    assert.notEqual(badContainer.firstChild, staleSection);
    assert.equal(badContainer.firstChild.localName, 'main');
    assert.equal(badContainer.querySelector('p').textContent, 'Count is 2!');
    // Only ONE active subscription on `count` (partial failed hydration scope was disposed)
    assert.equal(count._subs.size, 1);

    badContainer.querySelector('button').dispatchEvent('click');
    assert.equal(badContainer.querySelector('p').textContent, 'Count is 3!');
    render(null, badContainer);
    assert.equal(count._subs.size, 0);
  });

  it('preserves uncontrolled input/checkbox/dialog DOM state when optional props are undefined across re-renders', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const tick = signal(0);

    function Wrapper({ value, checked, open }) {
      void tick.value;
      return html`
        <div>
          <input id="txt" type="text" value=${value} />
          <input id="chk" type="checkbox" checked=${checked} />
          <dialog id="dlg" open=${open}>Modal</dialog>
        </div>
      `;
    }

    render(h(Wrapper, {}), container);
    const txt = container.querySelector('#txt');
    const chk = container.querySelector('#chk');
    const dlg = container.querySelector('#dlg');

    // Simulate user typing, checking, and imperative dialog.showModal()
    txt.value = 'typed by user';
    chk.checked = true;
    dlg.open = true;

    // Trigger re-render while optional props remain undefined
    tick.value = 1;
    assert.equal(txt.value, 'typed by user');
    assert.equal(chk.checked, true);
    assert.equal(dlg.open, true);
  });

  it('does not freeze components after non-batched async signal updates', async () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    let externalSetter = null;
    let renders = 0;

    class AsyncCounter extends Component {
      count = signal(0);
      render() {
        renders++;
        externalSetter = (next) => {
          this.count.value = typeof next === 'function' ? next(this.count.peek()) : next;
        };
        return html`
          <div>
            <span id="val">${this.count.value}</span>
            <button id="inc" onClick=${() => { this.count.value += 1; }}>+</button>
          </div>
        `;
      }
    }

    render(h(AsyncCounter), container);
    assert.equal(container.querySelector('#val').textContent, '0');
    assert.equal(renders, 1);

    // Non-batched updates outside event handler (simulating fetch().then / setTimeout / WS)
    await Promise.resolve();
    externalSetter(1);
    assert.equal(container.querySelector('#val').textContent, '1');
    assert.equal(renders, 2);

    externalSetter(2);
    assert.equal(container.querySelector('#val').textContent, '2');
    assert.equal(renders, 3);

    externalSetter((c) => c + 10);
    assert.equal(container.querySelector('#val').textContent, '12');
    assert.equal(renders, 4);

    // Subsequent batched click handler must also work
    container.querySelector('#inc').dispatchEvent('click');
    assert.equal(container.querySelector('#val').textContent, '13');
    assert.equal(renders, 5);

    render(null, container);
  });

  it('creates <foreignObject> in SVG namespace and its children in HTML namespace', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');

    render(
      h(
        'svg',
        { viewBox: '0 0 100 100' },
        h(
          'foreignObject',
          { x: 0, y: 0, width: 100, height: 100 },
          h(
            'div',
            { id: 'html-child' },
            h('svg', { id: 'nested-svg' }, h('circle', { cx: 5, cy: 5, r: 4 })),
          ),
        ),
      ),
      container,
    );

    const outerSvg = container.firstChild;
    const fo = outerSvg.firstChild;
    const htmlDiv = fo.firstChild;
    const nestedSvg = htmlDiv.firstChild;
    const circle = nestedSvg.firstChild;

    assert.equal(outerSvg.namespaceURI, 'http://www.w3.org/2000/svg');
    assert.equal(fo.namespaceURI, 'http://www.w3.org/2000/svg', '<foreignObject> itself must be in SVG namespace');
    assert.equal(htmlDiv.namespaceURI, 'http://www.w3.org/1999/xhtml', 'children of <foreignObject> must be in HTML namespace');
    assert.equal(nestedSvg.namespaceURI, 'http://www.w3.org/2000/svg');
    assert.equal(circle.namespaceURI, 'http://www.w3.org/2000/svg');
  });

  it('hydrates controlled <textarea value={...} /> in place without mismatch fallback', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const text = signal('Initial notes');

    function Editor() {
      return html`<div><textarea id="notes" value=${text.value}></textarea></div>`;
    }

    const ssrHtml = renderToString(h(Editor));
    assert.equal(ssrHtml, '<div><textarea id="notes">Initial notes</textarea></div>');

    parseSsrHtmlInto(container, ssrHtml);
    const existingDiv = container.firstChild;
    const existingTextarea = existingDiv.firstChild;

    hydrate(h(Editor), container);
    assert.strictEqual(container.firstChild, existingDiv, 'must reuse SSR wrapper div');
    assert.strictEqual(container.firstChild.firstChild, existingTextarea, 'must reuse SSR <textarea> node');
    assert.equal(existingTextarea.value, 'Initial notes');

    text.value = 'Updated notes';
    assert.equal(existingTextarea.value, 'Updated notes');
    render(null, container);

    // Mismatched SSR textarea text still triggers clean mismatch fallback
    const badContainer = doc.createElement('div');
    parseSsrHtmlInto(badContainer, '<div><textarea id="notes">Stale text</textarea></div>');
    const staleTa = badContainer.firstChild.firstChild;
    hydrate(h(Editor), badContainer);
    assert.notStrictEqual(badContainer.firstChild.firstChild, staleTa);
    assert.equal(badContainer.querySelector('#notes').value, 'Updated notes');
    render(null, badContainer);
  });

  it('cleans up createdComponents and does not corrupt commitDepth when hydrate() throws a non-mismatch error', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const sig = signal(1);

    function Healthy() {
      return html`<span>${sig.value}</span>`;
    }
    function Crasher() {
      throw new Error('render-crash-in-hydrate');
    }
    function BrokenTree() {
      return html`<div><${Healthy} /><${Crasher} /></div>`;
    }

    parseSsrHtmlInto(container, '<div><span>1</span><p>x</p></div>');
    assert.throws(() => hydrate(h(BrokenTree), container), /render-crash-in-hydrate/);
    assert.equal(sig._subs.size, 0, 'partial component scopes created before hydrate crash must be disposed');

    // Subsequent render() must still flush commit effects normally (commitDepth must be 0, not -1)
    let effectRan = false;
    function Good() {
      afterViewInit(() => {
        effectRan = true;
      });
      return html`<p>recovered</p>`;
    }
    const okContainer = doc.createElement('div');
    render(h(Good), okContainer);
    assert.equal(okContainer.textContent, 'recovered');
    assert.equal(effectRan, true);
    render(null, okContainer);
  });

  it('does not flush commit effects after a render crash', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    let siblingEffectRan = false;

    function SiblingWithEffect() {
      afterViewInit(() => {
        siblingEffectRan = true;
      });
      return html`<span>ok</span>`;
    }
    function Bomb() {
      throw new Error('boom-mid-render');
    }

    assert.throws(() => {
      render(h('div', null, h(SiblingWithEffect), h(Bomb)), container);
    }, /boom-mid-render/);

    assert.equal(siblingEffectRan, false, 'effects from a failed render pass must not execute');
  });

  it('handles duplicate keys in patchChildren without leaking DOM nodes or signal scopes', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const sig = signal('v1');
    const list = signal(['dup', 'dup', 'other']);

    function Item({ idx }) {
      return html`<li data-idx=${idx}>${sig.value}</li>`;
    }
    function List() {
      return html`<ul>${list.value.map((k, idx) => h(Item, { key: k, idx }))}</ul>`;
    }

    render(h(List), container);
    assert.equal(container.querySelector('ul').childNodes.length, 3);
    assert.equal(sig._subs.size, 3);

    // Shrink list to a single item -> BOTH duplicate-key instances must be unmounted cleanly
    list.value = ['other'];
    assert.equal(container.querySelector('ul').childNodes.length, 1);
    assert.equal(sig._subs.size, 1, 'duplicate keyed children must not leak reactive scopes');

    list.value = [];
    assert.equal(container.querySelector('ul').childNodes.length, 0);
    assert.equal(sig._subs.size, 0);
  });

  it('recomputes @Computed() on prop, @Signal, and external signal changes', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const base = signal(10);
    let setBonus = null;

    class CalcBase extends Component {
      bonus = 1;
      get total() {
        return base.value * this.props.factor + this.bonus;
      }
      render() {
        setBonus = (next) => { this.bonus = next; };
        return html`<span id="total">${this.total}</span>`;
      }
    }
    __applyMemberDecorators([Signal()], CalcBase.prototype, 'bonus', undefined);
    __applyMemberDecorators([Computed()], CalcBase.prototype, 'total', Object.getOwnPropertyDescriptor(CalcBase.prototype, 'total'));
    const Calc = __applyClassDecorators([Component()], CalcBase);

    render(h(Calc, { factor: 2 }), container);
    assert.equal(container.querySelector('#total').textContent, '21');

    // Prop change must invalidate @Computed
    render(h(Calc, { factor: 5 }), container);
    assert.equal(container.querySelector('#total').textContent, '51');

    // @Signal change must invalidate @Computed
    setBonus(7);
    assert.equal(container.querySelector('#total').textContent, '57');

    // External signal change continues to work
    base.value = 20;
    assert.equal(container.querySelector('#total').textContent, '107');

    render(null, container);
  });

  it('does not eagerly dereference signal children on custom components inside h()', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const secret = signal('hidden');
    const when = signal(false);
    let parentRenders = 0;

    function Show({ when: visible, children }) {
      return visible ? h('span', { id: 'shown' }, children) : null;
    }
    function Parent() {
      parentRenders++;
      return h('div', null, h(Show, { when: when.value }, secret));
    }

    render(h(Parent), container);
    assert.equal(parentRenders, 1);
    assert.equal(secret._subs.size, 0, 'Parent must NOT subscribe to signal passed into hidden <Show>');

    secret.value = 'changed-while-hidden';
    assert.equal(parentRenders, 1, 'updating hidden signal must not re-render Parent');

    when.value = true;
    assert.equal(parentRenders, 2);
    assert.equal(container.querySelector('#shown').textContent, 'changed-while-hidden');

    // Now updating `secret` should re-render Show, NOT Parent!
    secret.value = 'live-update';
    assert.equal(container.querySelector('#shown').textContent, 'live-update');
    assert.equal(parentRenders, 2, 'signal child on custom component should track inside child, not parent');

    render(null, container);
    assert.equal(secret._subs.size, 0);
  });

  it('maps SVG camelCase attributes, uses setAttributeNS for xlink:href, supports !important in patchStyle, and defers patchChildren refs until attached', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');

    render(
      h(
        'div',
        { style: { color: 'red !important', padding: 8 } },
        h(
          'svg',
          { viewBox: '0 0 24 24' },
          h('path', {
            d: 'M0 0',
            fillRule: 'evenodd',
            strokeWidth: 2,
            strokeLinecap: 'round',
            strokeLinejoin: 'bevel',
            strokeDasharray: '4 2',
            strokeDashoffset: 1,
          }),
          h('use', { 'xlink:href': '#icon-star' }),
        ),
      ),
      container,
    );

    const box = container.firstChild;
    assert.equal(box.style.getPropertyValue('color'), 'red');
    assert.equal(box.style.getPropertyPriority('color'), 'important');
    assert.equal(box.style.getPropertyValue('padding'), '8px');

    const pathEl = box.querySelector('path');
    assert.equal(pathEl.getAttribute('fill-rule'), 'evenodd');
    assert.equal(pathEl.getAttribute('stroke-width'), '2');
    assert.equal(pathEl.getAttribute('stroke-linecap'), 'round');
    assert.equal(pathEl.getAttribute('stroke-linejoin'), 'bevel');
    assert.equal(pathEl.getAttribute('stroke-dasharray'), '4 2');
    assert.equal(pathEl.getAttribute('stroke-dashoffset'), '1');

    const useEl = box.querySelector('use');
    assert.equal(useEl.getAttributeNS('http://www.w3.org/1999/xlink', 'href'), '#icon-star');

    // SSR emits kebab-case SVG attributes too
    const ssr = renderToString(h('svg', null, h('path', { fillRule: 'evenodd', strokeWidth: 3 })));
    assert.ok(ssr.includes('fill-rule="evenodd"'));
    assert.ok(ssr.includes('stroke-width="3"'));

    // Deferred callback ref in patchChildren sees attached parentNode
    const items = signal(['a']);
    let attachedOnRef = false;
    function List() {
      return h(
        'ul',
        null,
        ...items.value.map((k) =>
          h('li', {
            key: k,
            ref: k === 'b' ? (el) => { if (el) attachedOnRef = el.parentNode !== null; } : null,
          }, k),
        ),
      );
    }
    const listContainer = doc.createElement('div');
    render(h(List), listContainer);
    items.value = ['a', 'b'];
    assert.equal(attachedOnRef, true, 'callback ref in patchChildren must run after node is attached to parentDom');
    render(null, listContainer);
    render(null, container);
  });

  it('replaces single-child and root instances when key changes (canReuse checks key) and preserves shared refs across incompatible replacement', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const sharedRef = { current: null };
    const refEvents = [];
    let mounts = 0;
    let destroys = 0;

    function KeyedBox({ label }) {
      onInit(() => {
        mounts++;
      });
      onDestroy(() => {
        destroys++;
      });
      return h('div', { ref: sharedRef }, label);
    }

    // 1. Key change on single root component must unmount old & mount fresh without clobbering shared ref to null
    render(h(KeyedBox, { key: 'a', label: 'First' }), container);
    const firstDiv = sharedRef.current;
    assert.ok(firstDiv);
    assert.equal(mounts, 1);
    assert.equal(destroys, 0);

    render(h(KeyedBox, { key: 'b', label: 'Second' }), container);
    assert.equal(mounts, 2, 'changing key must mount a fresh component instance');
    assert.equal(destroys, 1, 'changing key must unmount previous component instance');
    assert.ok(sharedRef.current, 'shared ref must point to new DOM node, not be clobbered to null');
    assert.notStrictEqual(sharedRef.current, firstDiv);
    assert.equal(sharedRef.current.textContent, 'Second');

    // 2. Incompatible tag replacement with shared callback ref clears old (null) BEFORE setting new element
    const cbRef = (el) => refEvents.push(el ? el.localName : null);
    render(h('div', { ref: cbRef }, 'd'), container);
    render(h('span', { ref: cbRef }, 's'), container);
    assert.deepEqual(refEvents, ['div', null, 'span']);

    // 3. Key 0 vs unkeyed (null) must NOT reuse
    const kContainer = doc.createElement('div');
    render(h('input', { key: 0 }), kContainer);
    const inputZero = kContainer.firstChild;
    render(h('input', null), kContainer);
    assert.notStrictEqual(kContainer.firstChild, inputZero);

    render(null, kContainer);
    render(null, container);
  });

  it('rolls back sibling scopes, stylesheets, portals, and onInit cleanups when initial render() throws without an ErrorBoundary', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const portalTarget = doc.createElement('div');
    doc.body.appendChild(container);
    doc.body.appendChild(portalTarget);

    const liveSig = signal('v1');
    let initCleaned = 0;

    class StyledSiblingBase extends Component {
      onInit() {
        return () => {
          initCleaned++;
        };
      }
      render() {
        return h('span', null, liveSig.value);
      }
    }
    const StyledSibling = __applyClassDecorators([Component({ styles: ['/rollback-test.css'] })], StyledSiblingBase);

    function Bomb() {
      throw new Error('initial-render-boom');
    }

    assert.throws(() => {
      render(
        h(
          Fragment,
          null,
          h(StyledSibling),
          h(Portal, { target: portalTarget }, h('p', null, 'portaled')),
          h(Bomb),
        ),
        container,
      );
    }, /initial-render-boom/);

    assert.equal(container.childNodes.length, 0, 'container must be cleared on initial render failure');
    assert.equal(portalTarget.childNodes.length, 0, 'portal children must be rolled back');
    assert.equal(liveSig._subs.size, 0, 'sibling signal scopes must be disposed');
    assert.equal(initCleaned, 1, 'sibling onInit cleanup must run');
    assert.equal(doc.head.querySelectorAll('link').length, 0, 'adopted stylesheets must be released');

    // Subsequent render into same container works cleanly
    render(h('div', null, 'recovered'), container);
    assert.equal(container.textContent, 'recovered');
    render(null, container);
  });

  it('completes all teardown across element/fragment/portal unmount when a ref or child throws, and runs all commitEffects + flushPending on throw', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const portalTarget = doc.createElement('div');
    doc.body.appendChild(container);
    doc.body.appendChild(portalTarget);

    // 1. Throwing element ref(null) still removes listeners, unmounts children, and detaches DOM
    let childDestroyed = 0;
    let clicks = 0;
    function Child({ id }) {
      onDestroy(() => {
        childDestroyed++;
        if (id === 1) throw new Error('child-1-destroy-boom');
      });
      return h('em', null, String(id));
    }

    const throwingRef = (el) => {
      if (el === null) throw new Error('ref-null-boom');
    };
    render(
      h('div', { ref: throwingRef, onClick: () => { clicks++; } }, h(Child, { id: 1 }), h(Child, { id: 2 })),
      container,
    );
    const el = container.firstChild;
    assert.equal(el.listenerCount, 1);

    assert.throws(() => render(null, container), /ref-null-boom/);
    assert.equal(el.listenerCount, 0, 'event listeners must still be removed');
    assert.equal(childDestroyed, 2, 'all children must still be unmounted');
    assert.equal(container.childNodes.length, 0, 'DOM must still be detached');
    el.dispatchEvent('click');
    assert.equal(clicks, 0);

    // 2. Fragment and Portal unmount complete all remaining children before rethrowing first error
    childDestroyed = 0;
    render(
      h(
        Fragment,
        null,
        h(Child, { id: 1 }),
        h(Child, { id: 2 }),
        h(Portal, { target: portalTarget }, h(Child, { id: 1 }), h(Child, { id: 2 })),
      ),
      container,
    );
    assert.throws(() => render(null, container), /child-1-destroy-boom/);
    assert.equal(childDestroyed, 4);
    assert.equal(portalTarget.childNodes.length, 0);

    // 3. flushCommitEffects runs remaining post-commit hooks and flushPending() even when an earlier hook throws
    const reactiveSig = signal('initial');
    let secondHookRan = false;
    function FirstThrows() {
      afterViewInit(() => {
        throw new Error('commit-hook-boom');
      });
      return h('span', null, 'a');
    }
    function SecondUpdatesSignal() {
      afterViewInit(() => {
        secondHookRan = true;
        reactiveSig.value = 'flushed';
      });
      return h('span', { id: 'sig-out' }, reactiveSig.value);
    }
    assert.throws(() => {
      render(h('div', null, h(FirstThrows), h(SecondUpdatesSignal)), container);
    }, /commit-hook-boom/);
    assert.equal(secondHookRan, true, 'subsequent commit hooks must still execute');
    assert.equal(container.querySelector('#sig-out').textContent, 'flushed', 'flushPending() must still run in finally');
    render(null, container);
  });

  it('buffers hydration events so ErrorBoundary rollback and failed hydration leave zero zombie event listeners', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');

    // 1. ErrorBoundary rollback during hydrate must NOT leak normal-branch listener onto reused fallback DOM
    let badClicks = 0;
    let fallbackClicks = 0;
    function BoomAfterButton() {
      throw new Error('hydrate-boundary-boom');
    }
    function BoundaryTree() {
      return h(
        'div',
        null,
        h(
          ErrorBoundary,
          {
            fallback: () => h('button', { id: 'btn', onClick: () => { fallbackClicks++; } }, 'Fallback'),
          },
          h('button', { id: 'btn', onClick: () => { badClicks++; } }, 'Fallback'),
          h(BoomAfterButton),
        ),
      );
    }

    parseSsrHtmlInto(container, '<div><button id="btn">Fallback</button></div>');
    const existingBtn = container.querySelector('#btn');
    hydrate(h(BoundaryTree), container);
    assert.strictEqual(container.querySelector('#btn'), existingBtn);
    assert.equal(existingBtn.listenerCount, 1);
    existingBtn.dispatchEvent('click');
    assert.equal(badClicks, 0, 'rolled-back branch event handler must never be attached');
    assert.equal(fallbackClicks, 1);
    render(null, container);

    // 2. Uncaught non-mismatch error during hydrate leaves 0 listeners on SSR DOM
    const errContainer = doc.createElement('div');
    parseSsrHtmlInto(errContainer, '<div><button id="b">Hi</button><span>x</span></div>');
    const rawBtn = errContainer.querySelector('#b');
    assert.throws(() => {
      hydrate(
        h('div', null, h('button', { id: 'b', onClick: () => {} }, 'Hi'), h(BoomAfterButton)),
        errContainer,
      );
    }, /hydrate-boundary-boom/);
    assert.equal(rawBtn.listenerCount, 0, 'failed hydrate must not leave event listeners on SSR DOM');
  });

  it('handles enumerated boolean attrs, pointercapture event names, case-insensitive STYLE patching, and index.d.ts/AGENTS.md contracts', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');

    // 1. Enumerated boolean attributes serialize true/false as "true"/"false" in DOM
    render(
      h('div', {
        'aria-hidden': true,
        'aria-expanded': false,
        draggable: false,
        spellcheck: true,
        contentEditable: false,
      }),
      container,
    );
    const el = container.firstChild;
    assert.equal(el.getAttribute('aria-hidden'), 'true');
    assert.equal(el.getAttribute('aria-expanded'), 'false');
    assert.equal(el.getAttribute('draggable'), 'false');
    assert.equal(el.getAttribute('spellcheck'), 'true');
    assert.equal(el.getAttribute('contenteditable'), 'false');

    // null/undefined removes them
    render(
      h('div', {
        'aria-hidden': null,
        draggable: undefined,
      }),
      container,
    );
    assert.equal(el.hasAttribute('aria-hidden'), false);
    assert.equal(el.hasAttribute('draggable'), false);

    // 2. onGotPointerCapture / onLostPointerCapture keep full event name (non-capture), while *CaptureCapture sets capture: true
    let gotBubble = 0;
    let lostBubble = 0;
    let gotCap = 0;
    let lostCap = 0;
    render(
      h('div', {
        onGotPointerCapture: () => { gotBubble++; },
        onLostPointerCapture: () => { lostBubble++; },
        onGotPointerCaptureCapture: () => { gotCap++; },
        onLostPointerCaptureCapture: () => { lostCap++; },
      }),
      container,
    );
    const pEl = container.firstChild;
    assert.ok(pEl._listeners.some((l) => l.type === 'gotpointercapture' && l.capture === false));
    assert.ok(pEl._listeners.some((l) => l.type === 'lostpointercapture' && l.capture === false));
    assert.ok(pEl._listeners.some((l) => l.type === 'gotpointercapture' && l.capture === true));
    assert.ok(pEl._listeners.some((l) => l.type === 'lostpointercapture' && l.capture === true));
    pEl.dispatchEvent('gotpointercapture');
    pEl.dispatchEvent('lostpointercapture');
    assert.equal(gotBubble, 1);
    assert.equal(lostBubble, 1);
    assert.equal(gotCap, 1);
    assert.equal(lostCap, 1);

    // 3. Case-insensitive STYLE -> style patching removes stale properties cleanly
    render(h('div', { STYLE: { color: 'red', fontWeight: 'bold' } }), container);
    assert.equal(container.firstChild.style.getPropertyValue('color'), 'red');
    assert.equal(container.firstChild.style.getPropertyValue('font-weight'), 'bold');

    render(h('div', { style: { color: 'blue' } }), container);
    assert.equal(container.firstChild.style.getPropertyValue('color'), 'blue');
    assert.equal(container.firstChild.style.getPropertyValue('font-weight'), '', 'stale font-weight from uppercase STYLE must be removed');

    render(null, container);

    // 4. Verify index.d.ts and packages/core/AGENTS.md declarations
    const dts = fs.readFileSync(new URL('../../packages/core/index.d.ts', import.meta.url), 'utf8');
    assert.ok(dts.includes('export function Portal(props?: PortalProps): VNode<any>;'));
    assert.ok(dts.includes('Iterable<T>'));
    assert.ok(dts.includes('{ resolve(): ProviderToken<T> }'));
    assert.ok(dts.includes('srcSet?: string;') && dts.includes('srcset?: string;') && dts.includes('sizes?: string;'));

    const agentsMd = fs.readFileSync(new URL('../../packages/core/AGENTS.md', import.meta.url), 'utf8');
    assert.ok(agentsMd.includes('Node 24 `stripTypeScriptTypes`'));
    assert.ok(!agentsMd.includes('Node 22'));

    // 5. Verify DOMEventAttributes & router/i18n .d.ts declarations
    for (const evtProp of [
      'onGotPointerCapture',
      'onLostPointerCapture',
      'onContextMenu',
      'onDragStart',
      'onDrop',
      'onCopy',
      'onPaste',
      'onAnimationEnd',
      'onTransitionEnd',
    ]) {
      assert.ok(dts.includes(`${evtProp}?:`), `packages/core/index.d.ts missing ${evtProp}`);
    }
    const routerDts = fs.readFileSync(new URL('../../packages/router/index.d.ts', import.meta.url), 'utf8');
    assert.ok(routerDts.includes('readonly current: ReadonlySignal<RouteState>;'));
    assert.ok(routerDts.includes('export declare function RouterView(props?: RouterViewProps): VNodeChild;'));
    const i18nDts = fs.readFileSync(new URL('../../packages/i18n/index.d.ts', import.meta.url), 'utf8');
    assert.ok(i18nDts.includes('readonly locale: ReadonlySignal<string>;'));
  });

  it('rolls back newly created sibling reactive scopes, stylesheets, portals, and onInit cleanups on uncaught update-time throws without ErrorBoundary (M-15)', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const portalTarget = doc.createElement('div');
    doc.body.appendChild(container);
    doc.body.appendChild(portalTarget);

    const trigger = signal(false);
    const leakedSig = signal('v1');
    let initCleaned = 0;

    class NewSiblingBase extends Component {
      onInit() {
        return () => {
          initCleaned++;
        };
      }
      render() {
        return h('span', null, leakedSig.value);
      }
    }
    const NewSibling = __applyClassDecorators([Component({ styles: ['/update-rollback.css'] })], NewSiblingBase);

    function BoomOnUpdate() {
      throw new Error('update-child-boom');
    }

    // 1. Signal-triggered rerenderComponent() without ErrorBoundary
    function ReactiveHost() {
      if (!trigger.value) {
        return h('p', null, 'idle');
      }
      return h(
        Fragment,
        null,
        h(NewSibling),
        h(Portal, { target: portalTarget }, h('b', null, 'portaled')),
        h(BoomOnUpdate),
      );
    }

    render(h(ReactiveHost), container);
    assert.equal(container.textContent, 'idle');
    assert.equal(leakedSig._subs.size, 0);

    assert.throws(() => {
      trigger.value = true;
    }, /update-child-boom/);

    assert.equal(leakedSig._subs.size, 0, 'newly created sibling reactive scope must be rolled back on uncaught rerenderComponent throw');
    assert.equal(initCleaned, 1, 'newly created sibling onInit cleanup must run on rollback');
    assert.equal(portalTarget.childNodes.length, 0, 'newly created portal children must be rolled back');
    assert.equal(doc.head.querySelectorAll('link').length, 0, 'newly adopted stylesheets must be released on rollback');
    render(null, container);

    // 2. Root render() update (patching existing root) without ErrorBoundary
    initCleaned = 0;
    const root2 = doc.createElement('div');
    doc.body.appendChild(root2);
    render(h('div', null, h('p', null, 'v1')), root2);
    assert.throws(() => {
      render(
        h('div', null, h(NewSibling), h(Portal, { target: portalTarget }, h('i', null, 'p2')), h(BoomOnUpdate)),
        root2,
      );
    }, /update-child-boom/);

    assert.equal(leakedSig._subs.size, 0, 'newly created sibling scope must be rolled back on uncaught root render() update throw');
    assert.equal(initCleaned, 1);
    assert.equal(portalTarget.childNodes.length, 0);
    assert.equal(doc.head.querySelectorAll('link').length, 0);
    render(null, root2);
  });

  it('keeps kebab-case unitless CSS props unitless, uses hasOwnProperty in patchProps, and blocks prototype keys', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');

    // Kebab-case unitless CSS props stay unitless in BOTH DOM and SSR
    const styleObj = {
      'z-index': 10,
      'line-height': 1.5,
      'font-weight': 700,
      'flex-grow': 2,
      'margin-top': 12,
    };
    const ssr = renderToString(h('div', { style: styleObj }, 'css'));
    assert.equal(
      ssr,
      '<div style="z-index:10;line-height:1.5;font-weight:700;flex-grow:2;margin-top:12px">css</div>',
    );

    render(h('div', { style: styleObj }, 'css'), container);
    const styled = container.firstChild;
    assert.equal(styled.style.getPropertyValue('z-index'), '10');
    assert.equal(styled.style.getPropertyValue('line-height'), '1.5');
    assert.equal(styled.style.getPropertyValue('font-weight'), '700');
    assert.equal(styled.style.getPropertyValue('flex-grow'), '2');
    assert.equal(styled.style.getPropertyValue('margin-top'), '12px');

    // Forbidden __proto__ / constructor / prototype keys are blocked in DOM & SSR, and inherited prototype props are ignored
    const hostileProps = JSON.parse('{"__proto__":"bad","constructor":"bad","prototype":"bad","data-ok":"yes"}');
    const ssrSafe = renderToString(h('div', hostileProps, 'safe'));
    assert.equal(ssrSafe, '<div data-ok="yes">safe</div>');

    render(h('div', hostileProps, 'safe'), container);
    assert.equal(container.firstChild.getAttribute('data-ok'), 'yes');
    assert.equal(container.firstChild.hasAttribute('__proto__'), false);
    assert.equal(container.firstChild.hasAttribute('constructor'), false);
    assert.equal(container.firstChild.hasAttribute('prototype'), false);

    // Patching with an inherited-prototype prop object ignores non-own keys
    const protoParent = { 'data-inherited': 'nope' };
    const childProps = Object.create(protoParent);
    childProps['data-own'] = 'ok';
    render(h('div', childProps, 'own'), container);
    assert.equal(container.firstChild.getAttribute('data-own'), 'ok');
    assert.equal(container.firstChild.hasAttribute('data-inherited'), false);
    render(null, container);
  });

  it('tracks refApplied on failed-mount rollback and defers moved shared refs in patchMatchedInstance (M-2)', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');

    // 1. Failed-mount rollback must NOT invoke ref(null) for unapplied element or class component refs
    const elRefCalls = [];
    const childElRefCalls = [];
    const clsRefCalls = [];
    function Bomb() {
      throw new Error('mount-fail-ref-boom');
    }
    class ParentClass extends Component {
      render() {
        return h('section', null, h(Bomb));
      }
    }

    assert.throws(() => {
      render(
        h(
          'div',
          { ref: (el) => elRefCalls.push(el) },
          h('span', { ref: (el) => childElRefCalls.push(el) }, 'ok'),
          h(Bomb),
        ),
        container,
      );
    }, /mount-fail-ref-boom/);
    assert.deepEqual(elRefCalls, [], 'unapplied parent element ref must not receive ref(null) on rollback');
    assert.deepEqual(childElRefCalls, [], 'unapplied child element ref must not receive ref(null) on rollback');

    assert.throws(() => {
      render(h(ParentClass, { ref: (inst) => clsRefCalls.push(inst) }), container);
    }, /mount-fail-ref-boom/);
    assert.deepEqual(clsRefCalls, [], 'unapplied class component ref must not receive ref(null) on rollback');

    // 2. Moving a shared ref from an unmounted later sibling to an earlier reused sibling must not clobber ref to null
    const sharedObj = { current: null };
    const siblingEvents = [];
    const siblingCb = (el) => siblingEvents.push(el ? el.getAttribute('id') : null);

    render(
      h('div', null, h('div', { key: 'a', id: 'a' }), h('span', { key: 'b', id: 'b', ref: sharedObj })),
      container,
    );
    assert.equal(sharedObj.current.getAttribute('id'), 'b');

    render(
      h('div', null, h('div', { key: 'a', id: 'a', ref: sharedObj })),
      container,
    );
    assert.ok(sharedObj.current, 'shared object ref moved from unmounted sibling must not be clobbered to null');
    assert.equal(sharedObj.current.getAttribute('id'), 'a');
    render(null, container);
    assert.equal(sharedObj.current, null);

    // 3. Moving a shared callback ref between two reused siblings clears old (null) BEFORE attaching new
    render(
      h('div', null, h('div', { key: 'a', id: 'a' }), h('div', { key: 'b', id: 'b', ref: siblingCb })),
      container,
    );
    render(
      h('div', null, h('div', { key: 'a', id: 'a', ref: siblingCb }), h('div', { key: 'b', id: 'b' })),
      container,
    );
    assert.deepEqual(siblingEvents, ['b', null, 'a']);
    render(null, container);
    assert.deepEqual(siblingEvents, ['b', null, 'a', null]);

    // 4. Moving a shared ref from child up to reused parent clears child BEFORE attaching parent
    const pcEvents = [];
    const pcCb = (el) => pcEvents.push(el ? el.getAttribute('id') : null);
    render(
      h('div', { id: 'parent' }, h('span', { id: 'child', ref: pcCb })),
      container,
    );
    render(
      h('div', { id: 'parent', ref: pcCb }, h('span', { id: 'child' })),
      container,
    );
    assert.deepEqual(pcEvents, ['child', null, 'parent']);
    render(null, container);
    assert.deepEqual(pcEvents, ['child', null, 'parent', null]);

    // 5. Moving a shared ref between reused Class Component siblings clears old BEFORE attaching new
    const clsEvents = [];
    const clsCb = (inst) => clsEvents.push(inst ? inst.props.name : null);
    class Box extends Component {
      render() {
        return h('div', null, this.props.name);
      }
    }
    render(
      h('div', null, h(Box, { key: 'x', name: 'X' }), h(Box, { key: 'y', name: 'Y', ref: clsCb })),
      container,
    );
    render(
      h('div', null, h(Box, { key: 'x', name: 'X', ref: clsCb }), h(Box, { key: 'y', name: 'Y' })),
      container,
    );
    assert.deepEqual(clsEvents, ['Y', null, 'X']);
    render(null, container);
    assert.deepEqual(clsEvents, ['Y', null, 'X', null]);
  });

  it('L-1: h() does not flatten or stringify children for custom components while preserving Context.Provider flattening', () => {
    const sym = Symbol('custom-child');
    const nullProto = Object.create(null);
    nullProto.tag = 'ok';

    let toStringCalls = 0;
    const trackedObj = {
      toString() {
        toStringCalls++;
        return 'stringified';
      },
    };

    function Custom(props) {
      return h('span', null, typeof props.children);
    }

    // Symbol and null-prototype object children must NOT throw TypeError in h() for custom components
    const vSym = h(Custom, null, sym);
    assert.strictEqual(vSym.props.children, sym);
    assert.deepEqual(vSym.children, []);

    const vNullProto = h(Custom, null, nullProto);
    assert.strictEqual(vNullProto.props.children, nullProto);
    assert.deepEqual(vNullProto.children, []);

    const vPropsChild = h(Custom, { children: nullProto });
    assert.strictEqual(vPropsChild.props.children, nullProto);
    assert.deepEqual(vPropsChild.children, []);

    // Custom component must not invoke toString() on object/render-prop children
    const vTracked = h(Custom, null, trackedObj);
    assert.strictEqual(vTracked.props.children, trackedObj);
    assert.equal(toStringCalls, 0, 'h() must not stringify children for custom components');

    // Host element still flattens and stringifies children
    const vHost = h('div', null, trackedObj);
    assert.equal(toStringCalls, 1);
    assert.deepEqual(vHost.children, ['stringified']);

    // Context.Provider still flattens children into vnode.children
    const Ctx = createContext('d');
    const vCtx = h(Ctx.Provider, { value: 'x' }, ['a', ['b', null, false, 3]]);
    assert.deepEqual(vCtx.children, ['a', 'b', '3']);
  });

  it('Gap #25: hydrate() restores CSP-stripped object & string style props via CSSOM without thrashing matching SSR styles', () => {
    const doc = new MockDocument();

    // Helper to instrument an element's style/attribute writes
    const spyElement = (el) => {
      const log = { setProperty: [], removeProperty: [], setAttributeStyle: 0, removeAttributeStyle: 0 };
      const origSetProp = el.style.setProperty.bind(el.style);
      const origRemProp = el.style.removeProperty.bind(el.style);
      const origSetAttr = el.setAttribute.bind(el);
      const origRemAttr = el.removeAttribute.bind(el);
      el.style.setProperty = (k, v, p) => {
        log.setProperty.push([k, v, p ?? '']);
        return origSetProp(k, v, p);
      };
      el.style.removeProperty = (k) => {
        log.removeProperty.push(k);
        return origRemProp(k);
      };
      el.setAttribute = (k, v) => {
        if (String(k).toLowerCase() === 'style') log.setAttributeStyle++;
        return origSetAttr(k, v);
      };
      el.removeAttribute = (k) => {
        if (String(k).toLowerCase() === 'style') log.removeAttributeStyle++;
        return origRemAttr(k);
      };
      return log;
    };

    // 1. Strict CSP scenario: SSR HTML had inline `style="..."` attributes stripped before reaching browser
    const container1 = doc.createElement('div');
    const heroSlide = doc.createElement('div');
    const canvas = doc.createElement('div');
    const icon = doc.createElement('span');
    const badge = doc.createElement('div');
    const upperStyled = doc.createElement('div');
    heroSlide.appendChild(canvas);
    heroSlide.appendChild(icon);
    heroSlide.appendChild(badge);
    heroSlide.appendChild(upperStyled);
    container1.appendChild(heroSlide);

    const heroSpy = spyElement(heroSlide);
    const canvasSpy = spyElement(canvas);
    const iconSpy = spyElement(icon);
    const badgeSpy = spyElement(badge);

    const widthSig = signal(640);
    let refSawStyle = false;
    let afterViewSawStyle = false;

    function CspPage() {
      afterViewInit(() => {
        afterViewSawStyle = canvas.style.getPropertyValue('width') === '640px';
      });
      return h(
        'div',
        {
          style: {
            animationDelay: '-4.5s',
            opacity: 0.75,
            '--hero-glow': 'gold',
            backgroundImage: 'url(https://evil.test/blocked.png)',
          },
        },
        h('div', {
          ref: (el) => {
            if (el) refSawStyle = el.style.getPropertyValue('width') === '640px';
          },
          style: {
            width: widthSig.value,
            height: 480,
            left: '12px',
            top: 0,
          },
        }),
        h('span', {
          style: {
            width: 48,
            height: 48,
            borderColor: '#d4af37 !important',
          },
        }),
        h('div', {
          style: 'width: 32px; animation-delay: -2s; border-color: gold !important; --custom: 8px; background: url(https://evil.test/x)',
        }),
        h('div', {
          STYLE: { color: 'crimson', padding: 6 },
        }),
      );
    }

    hydrate(h(CspPage), container1, { strict: true });

    // Reused exact SSR nodes
    assert.equal(container1.firstChild, heroSlide);
    // All CSP-stripped object styles applied purely via CSSOM (`setProperty`, ZERO `setAttribute('style', ...)`)
    assert.equal(heroSpy.setAttributeStyle, 0, 'Object style hydration must use CSSOM setProperty, never setAttribute');
    assert.equal(canvasSpy.setAttributeStyle, 0);
    assert.equal(iconSpy.setAttributeStyle, 0);
    assert.equal(badgeSpy.setAttributeStyle, 0, 'String style hydration must also use CSP-safe CSSOM setProperty');

    assert.equal(heroSlide.style.getPropertyValue('animation-delay'), '-4.5s');
    assert.equal(heroSlide.style.getPropertyValue('opacity'), '0.75');
    assert.equal(heroSlide.style.getPropertyValue('--hero-glow'), 'gold');
    assert.equal(heroSlide.style.getPropertyValue('background-image'), '', 'Unsafe url() must stay blocked during hydration');

    assert.equal(canvas.style.getPropertyValue('width'), '640px');
    assert.equal(canvas.style.getPropertyValue('height'), '480px');
    assert.equal(canvas.style.getPropertyValue('left'), '12px');
    assert.equal(canvas.style.getPropertyValue('top'), '0');

    assert.equal(icon.style.getPropertyValue('width'), '48px');
    assert.equal(icon.style.getPropertyValue('height'), '48px');
    assert.equal(icon.style.getPropertyValue('border-color'), '#d4af37');
    assert.equal(icon.style.getPropertyPriority('border-color'), 'important');

    assert.equal(badge.style.getPropertyValue('width'), '32px');
    assert.equal(badge.style.getPropertyValue('animation-delay'), '-2s');
    assert.equal(badge.style.getPropertyValue('border-color'), 'gold');
    assert.equal(badge.style.getPropertyPriority('border-color'), 'important');
    assert.equal(badge.style.getPropertyValue('--custom'), '8px');
    assert.equal(badge.style.getPropertyValue('background'), '', 'Unsafe url() in string style must stay blocked');

    assert.equal(upperStyled.style.getPropertyValue('color'), 'crimson');
    assert.equal(upperStyled.style.getPropertyValue('padding'), '6px');
    assert.equal(refSawStyle, true, 'ref callback must observe hydrated styles already applied');
    assert.equal(afterViewSawStyle, true, 'afterViewInit must observe hydrated styles already applied');

    // Subsequent reactive signal update patches hydrated styles cleanly
    widthSig.value = 960;
    assert.equal(canvas.style.getPropertyValue('width'), '960px');
    assert.equal(canvas.style.getPropertyValue('height'), '480px');
    render(null, container1);

    // 2. Non-CSP SSR scenario: already-matching SSR inline styles MUST NOT cause redundant CSSOM/attribute thrash
    const container2 = doc.createElement('div');
    const matchObjEl = doc.createElement('div');
    matchObjEl.setAttribute('style', 'width:640px;height:480px;--custom:gold');
    const matchStrEl = doc.createElement('span');
    matchStrEl.setAttribute('style', 'color:red;width:48px');
    matchObjEl.appendChild(matchStrEl);
    container2.appendChild(matchObjEl);

    const matchObjSpy = spyElement(matchObjEl);
    const matchStrSpy = spyElement(matchStrEl);

    hydrate(
      h(
        'div',
        { style: { width: 640, height: 480, '--custom': 'gold' } },
        h('span', { style: 'color: red; width: 48px' }),
      ),
      container2,
      { strict: true },
    );

    assert.equal(matchObjSpy.setProperty.length, 0, 'Matching SSR object styles must not thrash setProperty');
    assert.equal(matchObjSpy.removeProperty.length, 0);
    assert.equal(matchObjSpy.setAttributeStyle, 0);
    assert.equal(matchObjSpy.removeAttributeStyle, 0);
    assert.equal(matchStrSpy.setProperty.length, 0, 'Matching SSR string styles must not thrash setProperty');
    assert.equal(matchStrSpy.setAttributeStyle, 0);
    render(null, container2);

    // 3. Strict hydration mismatch rollback: earlier sibling styles MUST NOT leak when a later sibling mismatches
    const container3 = doc.createElement('div');
    const firstEl = doc.createElement('div');
    const wrongSibling = doc.createElement('p');
    container3.appendChild(firstEl);
    container3.appendChild(wrongSibling);

    assert.throws(
      () =>
        hydrate(
          h(Fragment, null, h('div', { style: { width: 200 } }), h('span', null, 'expected-span')),
          container3,
          { strict: true },
        ),
      /Element mismatch/,
    );
    assert.equal(firstEl.style.getPropertyValue('width'), '', 'Failed strict hydrate must not mutate earlier sibling styles');

    // 4. ErrorBoundary hydration catch: styles queued before throw are discarded; fallback styles apply cleanly
    const container4 = doc.createElement('div');
    const fbEl = doc.createElement('div');
    fbEl.appendChild(doc.createTextNode('fallback'));
    container4.appendChild(fbEl);

    function ThrowingAfterSibling() {
      throw new Error('boom-mid-tree');
    }

    hydrate(
      h(
        ErrorBoundary,
        { fallback: () => h('div', { style: { borderColor: 'amber' } }, 'fallback') },
        h(Fragment, null, h('div', { style: { width: 999 } }, 'fallback'), h(ThrowingAfterSibling)),
      ),
      container4,
      { strict: true },
    );
    assert.equal(fbEl.style.getPropertyValue('width'), '', 'Rolled-back branch style must not leak onto ErrorBoundary fallback');
    assert.equal(fbEl.style.getPropertyValue('border-color'), 'amber');
    render(null, container4);
  });

  it('H-1: hydrate() restores SSR string styles under real-browser strict CSP (intact style attr + empty CSSOM) with zero writes on matching non-CSP SSR', () => {
    const doc = new MockDocument();
    const spyElement = (el) => {
      const log = { setProperty: [], removeProperty: [], setAttributeStyle: 0, removeAttributeStyle: 0 };
      const origSetProp = el.style.setProperty.bind(el.style);
      const origRemProp = el.style.removeProperty.bind(el.style);
      const origSetAttr = el.setAttribute.bind(el);
      const origRemAttr = el.removeAttribute.bind(el);
      el.style.setProperty = (k, v, p) => {
        log.setProperty.push([k, v, p ?? '']);
        return origSetProp(k, v, p);
      };
      el.style.removeProperty = (k) => {
        log.removeProperty.push(k);
        return origRemProp(k);
      };
      el.setAttribute = (k, v) => {
        if (String(k).toLowerCase() === 'style') log.setAttributeStyle++;
        return origSetAttr(k, v);
      };
      el.removeAttribute = (k) => {
        if (String(k).toLowerCase() === 'style') log.removeAttributeStyle++;
        return origRemAttr(k);
      };
      return log;
    };

    // 1. Real-browser strict CSP (`style-src-attr 'none'`): browser keeps `getAttribute('style') === sanitized` verbatim while CSSOM stays empty
    const container1 = doc.createElement('div');
    const cspStrEl = doc.createElement('div');
    cspStrEl._attrs.set('style', 'color:red;width:48px;border-color:gold ! important');
    assert.equal(cspStrEl.getAttribute('style'), 'color:red;width:48px;border-color:gold ! important');
    assert.equal(cspStrEl.style.getPropertyValue('color'), '', 'CSSOM must start empty under strict CSP');

    const cspDupEl = doc.createElement('span');
    cspDupEl._attrs.set('style', 'color:green;color:blue');
    cspStrEl.appendChild(cspDupEl);
    container1.appendChild(cspStrEl);

    const cspStrSpy = spyElement(cspStrEl);
    const cspDupSpy = spyElement(cspDupEl);

    hydrate(
      h(
        'div',
        { style: 'color: red; width: 48px; border-color: gold ! important' },
        h('span', { style: 'color: green; color: blue' }),
      ),
      container1,
      { strict: true },
    );

    assert.equal(cspStrSpy.setAttributeStyle, 0, 'Strict CSP string hydration must never call setAttribute("style", ...)');
    assert.equal(cspStrSpy.removeProperty.length, 0);
    assert.equal(cspStrEl.style.getPropertyValue('color'), 'red');
    assert.equal(cspStrEl.style.getPropertyValue('width'), '48px');
    assert.equal(cspStrEl.style.getPropertyValue('border-color'), 'gold');
    assert.equal(cspStrEl.style.getPropertyPriority('border-color'), 'important');

    // Last-wins Map: duplicate declaration writes only the winning value once
    assert.equal(cspDupSpy.setAttributeStyle, 0);
    assert.deepEqual(cspDupSpy.setProperty, [['color', 'blue', '']]);
    assert.equal(cspDupEl.style.getPropertyValue('color'), 'blue');
    render(null, container1);

    // 2. Non-CSP matching SSR (including `! important`, shorthand `margin:10px`, and case-sensitive `--HeroGlow`) performs ZERO writes
    const container2 = doc.createElement('div');
    const matchEl = doc.createElement('div');
    matchEl.setAttribute('style', 'border-color:#d4af37 ! important;margin:10px;--HeroGlow:gold');
    const matchStrEl = doc.createElement('span');
    matchStrEl.setAttribute('style', 'color:red !important;padding:4px');
    matchEl.appendChild(matchStrEl);
    container2.appendChild(matchEl);

    // Verify MockElement.setAttribute parsed `! important` / `!important` into CSSOM priorities (L-4)
    assert.equal(matchEl.style.getPropertyValue('border-color'), '#d4af37');
    assert.equal(matchEl.style.getPropertyPriority('border-color'), 'important');
    assert.equal(matchStrEl.style.getPropertyValue('color'), 'red');
    assert.equal(matchStrEl.style.getPropertyPriority('color'), 'important');

    const matchSpy = spyElement(matchEl);
    const matchStrSpy = spyElement(matchStrEl);

    hydrate(
      h(
        'div',
        { style: { borderColor: '#d4af37 ! important', margin: '10px', '--HeroGlow': 'gold' } },
        h('span', { style: 'color: red !important; padding: 4px' }),
      ),
      container2,
      { strict: true },
    );

    assert.equal(matchSpy.setProperty.length, 0);
    assert.equal(matchSpy.removeProperty.length, 0);
    assert.equal(matchSpy.setAttributeStyle, 0);
    assert.equal(matchSpy.removeAttributeStyle, 0);
    assert.equal(matchStrSpy.setProperty.length, 0);
    assert.equal(matchStrSpy.removeProperty.length, 0);
    assert.equal(matchStrSpy.setAttributeStyle, 0);
    assert.equal(matchStrSpy.removeAttributeStyle, 0);
    render(null, container2);
  });

  it('H-2: patchStyle uses CSP-safe CSSOM for string styles on client render(), reactive updates, and non-strict hydration fallback', () => {
    const doc = new MockDocument();
    let totalStyleAttrWrites = 0;
    const origCreateEl = doc.createElement.bind(doc);
    doc.createElement = (tag) => {
      const el = origCreateEl(tag);
      const origSetAttr = el.setAttribute.bind(el);
      el.setAttribute = (k, v) => {
        if (String(k).toLowerCase() === 'style') totalStyleAttrWrites++;
        return origSetAttr(k, v);
      };
      return el;
    };

    // 1. Client render() + reactive string -> string -> object -> string -> unsafe-only updates
    const container = doc.createElement('div');
    const styleSig = signal('color: red; padding: 8px; --gap: 4px');

    function ReactiveStyled() {
      return h('div', { style: styleSig.value }, 'box');
    }

    render(h(ReactiveStyled), container);
    const box = container.firstChild;
    assert.equal(totalStyleAttrWrites, 0);
    assert.equal(box.style.getPropertyValue('color'), 'red');
    assert.equal(box.style.getPropertyValue('padding'), '8px');
    assert.equal(box.style.getPropertyValue('--gap'), '4px');

    // Reactive string -> string (prunes padding, updates color, preserves --gap)
    styleSig.value = 'color: blue ! important; --gap: 4px';
    assert.equal(totalStyleAttrWrites, 0);
    assert.equal(box.style.getPropertyValue('color'), 'blue');
    assert.equal(box.style.getPropertyPriority('color'), 'important');
    assert.equal(box.style.getPropertyValue('padding'), '');
    assert.equal(box.style.getPropertyValue('--gap'), '4px');

    // Reactive string -> object
    styleSig.value = { color: 'green', marginTop: 12 };
    assert.equal(totalStyleAttrWrites, 0);
    assert.equal(box.style.getPropertyValue('color'), 'green');
    assert.equal(box.style.getPropertyPriority('color'), '');
    assert.equal(box.style.getPropertyValue('margin-top'), '12px');
    assert.equal(box.style.getPropertyValue('--gap'), '');

    // Reactive object -> string (prunes margin-top)
    styleSig.value = 'color: green; opacity: 0.5';
    assert.equal(totalStyleAttrWrites, 0);
    assert.equal(box.style.getPropertyValue('color'), 'green');
    assert.equal(box.style.getPropertyValue('opacity'), '0.5');
    assert.equal(box.style.getPropertyValue('margin-top'), '');

    // Reactive string -> all-unsafe string clears style
    styleSig.value = 'background: url(https://evil.test/x)';
    assert.equal(totalStyleAttrWrites, 0);
    assert.equal(box.style.getPropertyValue('color'), '');
    assert.equal(box.style.getPropertyValue('opacity'), '');
    assert.equal(box.hasAttribute('style'), false);
    render(null, container);

    // 2. Non-strict hydrate() mismatch fallback with string style uses zero setAttribute('style', ...)
    const fbContainer = doc.createElement('div');
    fbContainer.appendChild(doc.createElement('p'));
    let mismatchSeen = false;
    hydrate(
      h('section', { style: 'color: navy; padding: 6px; border-color: gold ! important' }, 'recovered'),
      fbContainer,
      { onMismatch: () => { mismatchSeen = true; } },
    );
    assert.equal(mismatchSeen, true);
    assert.equal(totalStyleAttrWrites, 0, 'Non-strict hydration fallback must never call setAttribute("style", ...)');
    assert.equal(fbContainer.firstChild.style.getPropertyValue('color'), 'navy');
    assert.equal(fbContainer.firstChild.style.getPropertyValue('padding'), '6px');
    assert.equal(fbContainer.firstChild.style.getPropertyValue('border-color'), 'gold');
    assert.equal(fbContainer.firstChild.style.getPropertyPriority('border-color'), 'important');
    render(null, fbContainer);

    // 3. Non-CSSOM fallback (element without style.setProperty) still sanitizes strings and objects (including L-1)
    const attrs = new Map();
    const nonCssomEl = {
      style: {},
      setAttribute(k, v) { attrs.set(k, v); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
    };
    patchStyle(nonCssomEl, undefined, 'color: red /*; font-family: "Segoe UI", sans-serif; --bad: "unclosed');
    assert.equal(attrs.get('style'), 'font-family:"Segoe UI", sans-serif');
    patchStyle(nonCssomEl, undefined, {
      color: 'red /*',
      background: 'green "unclosed',
      fontFamily: "'Noto Sans', sans-serif",
    });
    assert.equal(nonCssomEl.style.color, '');
    assert.equal(nonCssomEl.style.background, '');
    assert.equal(nonCssomEl.style.fontFamily, "'Noto Sans', sans-serif");
  });

  it('M-1: syncHydratedStyle prunes stale/tampered SSR inline styles on omitted/undefined object keys, omitted string keys, explicit style: undefined, empty {}, and CSSOM-only elements', () => {
    const doc = new MockDocument();
    const spyElement = (el) => {
      const log = { setProperty: [], removeProperty: [], setAttributeStyle: 0, removeAttributeStyle: 0 };
      const origSetProp = el.style.setProperty.bind(el.style);
      const origRemProp = el.style.removeProperty.bind(el.style);
      const origSetAttr = el.setAttribute.bind(el);
      const origRemAttr = el.removeAttribute.bind(el);
      el.style.setProperty = (k, v, p) => {
        log.setProperty.push([k, v, p ?? '']);
        return origSetProp(k, v, p);
      };
      el.style.removeProperty = (k) => {
        log.removeProperty.push(k);
        return origRemProp(k);
      };
      el.setAttribute = (k, v) => {
        if (String(k).toLowerCase() === 'style') log.setAttributeStyle++;
        return origSetAttr(k, v);
      };
      el.removeAttribute = (k) => {
        if (String(k).toLowerCase() === 'style') log.removeAttributeStyle++;
        return origRemAttr(k);
      };
      return log;
    };

    const container = doc.createElement('div');
    const objOmitEl = doc.createElement('div');
    objOmitEl.setAttribute('style', 'color:red;padding:8px;width:100px;background:url(https://evil.test/x)');
    const strOmitEl = doc.createElement('div');
    strOmitEl.setAttribute('style', 'color:blue;padding:12px;margin:4px');
    const explicitUndefEl = doc.createElement('div');
    explicitUndefEl.setAttribute('style', 'color:crimson');
    const emptyObjEl = doc.createElement('div');
    emptyObjEl.setAttribute('style', 'opacity:0.5');
    const cleanEmptyEl = doc.createElement('div');
    const cssomOnlyEl = doc.createElement('div');
    cssomOnlyEl.style._props.set('color', 'teal');
    cssomOnlyEl.style._props.set('padding', '6px');
    // Intentionally no `style` attribute on cssomOnlyEl
    assert.equal(cssomOnlyEl.getAttribute('style'), null);
    assert.equal(cssomOnlyEl.style.length, 2);

    const root = doc.createElement('section');
    root.appendChild(objOmitEl);
    root.appendChild(strOmitEl);
    root.appendChild(explicitUndefEl);
    root.appendChild(emptyObjEl);
    root.appendChild(cleanEmptyEl);
    root.appendChild(cssomOnlyEl);
    container.appendChild(root);

    const objSpy = spyElement(objOmitEl);
    const strSpy = spyElement(strOmitEl);
    const cleanSpy = spyElement(cleanEmptyEl);

    hydrate(
      h(
        'section',
        null,
        h('div', { style: { color: 'red', width: undefined, background: 'url(https://evil.test/x)' } }),
        h('div', { style: 'color: blue' }),
        h('div', { style: undefined }),
        h('div', { style: {} }),
        h('div', { style: {} }),
        h('div', { style: { color: 'teal' } }),
      ),
      container,
      { strict: true },
    );

    // Object style: pruned padding, width (explicit undefined), and tampered background; untouched color (0 setProperty!)
    assert.equal(objOmitEl.style.getPropertyValue('color'), 'red');
    assert.equal(objOmitEl.style.getPropertyValue('padding'), '');
    assert.equal(objOmitEl.style.getPropertyValue('width'), '');
    assert.equal(objOmitEl.style.getPropertyValue('background'), '');
    assert.equal(objSpy.setProperty.length, 0);
    assert.deepEqual(objSpy.removeProperty.sort(), ['background', 'padding', 'width']);

    // String style: pruned padding and margin; untouched color (0 setProperty!)
    assert.equal(strOmitEl.style.getPropertyValue('color'), 'blue');
    assert.equal(strOmitEl.style.getPropertyValue('padding'), '');
    assert.equal(strOmitEl.style.getPropertyValue('margin'), '');
    assert.equal(strSpy.setProperty.length, 0);
    assert.deepEqual(strSpy.removeProperty.sort(), ['margin', 'padding']);

    // Explicit `style: undefined` and `style: {}` cleared stale SSR style attribute
    assert.equal(explicitUndefEl.hasAttribute('style'), false);
    assert.equal(explicitUndefEl.style.getPropertyValue('color'), '');
    assert.equal(emptyObjEl.hasAttribute('style'), false);
    assert.equal(emptyObjEl.style.getPropertyValue('opacity'), '');

    // Clean element with empty `{}` had zero DOM writes
    assert.equal(cleanSpy.setProperty.length, 0);
    assert.equal(cleanSpy.removeProperty.length, 0);
    assert.equal(cleanSpy.setAttributeStyle, 0);
    assert.equal(cleanSpy.removeAttributeStyle, 0);

    // CSSOM-only element pruned omitted `padding` while keeping `color`
    assert.equal(cssomOnlyEl.style.getPropertyValue('color'), 'teal');
    assert.equal(cssomOnlyEl.style.getPropertyValue('padding'), '');

    render(null, container);
  });

  it('M-2: hydrate() pre-extracts style plans inside ErrorBoundary and isolates post-commit DOM style/event errors', () => {
    const doc = new MockDocument();

    // 1. Throwing getter on style object inside ErrorBoundary is caught and rolls back earlier sibling styles/events
    const container1 = doc.createElement('div');
    const firstEl = doc.createElement('div');
    firstEl.appendChild(doc.createTextNode('a'));
    const secondEl = doc.createElement('span');
    secondEl.appendChild(doc.createTextNode('b'));
    container1.appendChild(firstEl);
    container1.appendChild(secondEl);

    let caughtErr = null;
    let leakedClicks = 0;
    const throwingStyle = {};
    Object.defineProperty(throwingStyle, 'color', {
      enumerable: true,
      get() {
        throw new Error('style-getter-boom');
      },
    });

    hydrate(
      h(
        ErrorBoundary,
        {
          onError: (err) => { caughtErr = err; },
          fallback: () =>
            h(Fragment, null, h('div', { style: { color: 'green' } }, 'a'), h('span', null, 'b')),
        },
        h(
          Fragment,
          null,
          h('div', { style: { width: 999 }, onClick: () => { leakedClicks++; } }, 'a'),
          h('span', { style: throwingStyle }, 'b'),
        ),
      ),
      container1,
      { strict: true },
    );

    assert.ok(caughtErr instanceof Error && caughtErr.message === 'style-getter-boom');
    assert.equal(firstEl.style.getPropertyValue('width'), '', 'Earlier sibling style must roll back when style getter throws');
    assert.equal(firstEl.style.getPropertyValue('color'), 'green');
    firstEl.dispatchEvent('click');
    assert.equal(leakedClicks, 0, 'Earlier sibling event listener must roll back when style getter throws');
    render(null, container1);

    // 2. Throwing Proxy `ownKeys` on style inside ErrorBoundary is caught cleanly
    const container2 = doc.createElement('div');
    const proxyEl = doc.createElement('div');
    proxyEl.appendChild(doc.createTextNode('fb'));
    container2.appendChild(proxyEl);
    const throwingProxy = new Proxy({}, {
      ownKeys() {
        throw new Error('proxy-ownkeys-boom');
      },
    });
    hydrate(
      h(
        ErrorBoundary,
        { fallback: () => h('div', { style: { opacity: 0.9 } }, 'fb') },
        h('div', { style: throwingProxy }, 'fb'),
      ),
      container2,
      { strict: true },
    );
    assert.equal(proxyEl.style.getPropertyValue('opacity'), '0.9');
    render(null, container2);

    // 3. Mutable style object is snapshotted during hydrateNode before later siblings run
    const container3 = doc.createElement('div');
    const snapEl = doc.createElement('div');
    const mutEl = doc.createElement('span');
    container3.appendChild(snapEl);
    container3.appendChild(mutEl);
    const sharedStyle = { color: 'purple' };
    function Mutator() {
      sharedStyle.color = 'mutated-later';
      return h('span', null);
    }
    hydrate(
      h(Fragment, null, h('div', { style: sharedStyle }), h(Mutator)),
      container3,
      { strict: true },
    );
    assert.equal(snapEl.style.getPropertyValue('color'), 'purple');
    render(null, container3);

    // 4. Post-commit DOM error in hydratedStyles / hydratedEvents is isolated per-entry so remaining styles, events, refs, and effects still run
    const container4 = doc.createElement('div');
    const badStyleEl = doc.createElement('div');
    const badEventEl = doc.createElement('button');
    const goodEl = doc.createElement('span');
    container4.appendChild(badStyleEl);
    container4.appendChild(badEventEl);
    container4.appendChild(goodEl);

    badStyleEl.style.setProperty = () => {
      throw new Error('dom-style-write-failed');
    };
    badEventEl.addEventListener = () => {
      throw new Error('dom-event-attach-failed');
    };

    let goodClicks = 0;
    const goodRef = { current: null };
    let afterViewRan = false;

    function IsolatedTree() {
      afterViewInit(() => {
        afterViewRan = true;
      });
      return h(
        Fragment,
        null,
        h('div', { style: { color: 'red' } }),
        h('button', { onClick: () => {} }),
        h('span', { style: { color: 'blue' }, onClick: () => { goodClicks++; }, ref: goodRef }),
      );
    }

    assert.throws(
      () => hydrate(h(IsolatedTree), container4, { strict: true }),
      /dom-style-write-failed/,
    );
    assert.equal(goodEl.style.getPropertyValue('color'), 'blue', 'Remaining hydrated styles must still apply');
    goodEl.dispatchEvent('click');
    assert.equal(goodClicks, 1, 'Remaining hydrated events must still attach');
    assert.equal(goodRef.current, goodEl, 'Hydrated refs must still apply');
    assert.equal(afterViewRan, true, 'afterViewInit effects must still run');
    render(null, container4);
  });

  it('M-3: applyCssProperty unconditionally calls removeProperty on reactive shorthand removal even when getPropertyValue returns "" (mixed-priority longhands)', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const marginSig = signal('10px');

    function Box() {
      return h('div', { style: { margin: marginSig.value, marginTop: '20px !important' } });
    }

    render(h(Box), container);
    const el = container.firstChild;

    // Simulate real browser CSSOM shorthand behavior where mixed-priority longhands make getPropertyValue('margin') === ''
    const removed = [];
    const origGetProp = el.style.getPropertyValue.bind(el.style);
    const origRemProp = el.style.removeProperty.bind(el.style);
    el.style._props.set('margin-right', '10px');
    el.style._props.set('margin-bottom', '10px');
    el.style._props.set('margin-left', '10px');
    el.style.getPropertyValue = (name) => (name === 'margin' ? '' : origGetProp(name));
    el.style.removeProperty = (name) => {
      removed.push(name);
      if (name === 'margin') {
        origRemProp('margin-top');
        origRemProp('margin-right');
        origRemProp('margin-bottom');
        origRemProp('margin-left');
      }
      return origRemProp(name);
    };

    // Reactive removal to null MUST still invoke removeProperty('margin') despite getPropertyValue('margin') === ''
    marginSig.value = null;
    assert.ok(removed.includes('margin'), 'Reactive update must call removeProperty("margin") even when getPropertyValue returns ""');
    assert.equal(el.style.getPropertyValue('margin-right'), '');
    assert.equal(el.style.getPropertyValue('margin-bottom'), '');
    assert.equal(el.style.getPropertyValue('margin-left'), '');

    // Reactive removal via empty `! important` also calls removeProperty('margin')
    removed.length = 0;
    marginSig.value = '8px';
    el.style._props.set('margin-left', '8px');
    marginSig.value = '! important';
    assert.ok(removed.includes('margin'), 'Reactive "! important" empty value must invoke removeProperty("margin")');
    assert.equal(el.style.getPropertyValue('margin-left'), '');
    render(null, container);
  });

  it('L-3: hydrateNode() defaults hydratedStyles to a buffer (never eager DOM mutation) and coalesces mixed-case style + STYLE props', () => {
    const doc = new MockDocument();

    // 1. Direct hydrateNode() without explicit hydratedStyles arg buffers styles instead of mutating DOM eagerly
    const container1 = doc.createElement('div');
    const targetEl = doc.createElement('div');
    container1.appendChild(targetEl);
    hydrateNode(
      h('div', { style: { color: 'magenta', width: 120 } }),
      container1,
      { node: container1.firstChild },
      new Map(),
      false,
      0,
      null,
      [],
      [],
      [],
    );
    assert.equal(targetEl.style.getPropertyValue('color'), '', 'Default hydrateNode() must buffer styles, not mutate DOM eagerly');
    assert.equal(targetEl.style.getPropertyValue('width'), '');

    // 2. Mixed-case style + STYLE coalesces to one winning entry and rolls back cleanly on ErrorBoundary catch
    const container2 = doc.createElement('div');
    const mixedEl = doc.createElement('div');
    container2.appendChild(mixedEl);
    const bufferedStyles = [];
    hydrateNode(
      h('div', { style: { color: 'red', width: 200 }, STYLE: { color: 'blue' } }),
      container2,
      { node: container2.firstChild },
      new Map(),
      false,
      0,
      null,
      [],
      [],
      [],
      [],
      bufferedStyles,
    );
    assert.equal(bufferedStyles.length, 1, 'Mixed-case style + STYLE must coalesce into a single buffered entry');

    // Full hydrate() applies ONLY the winning STYLE prop (`color: blue`) and never leaks losing `width: 200px`
    hydrate(
      h('div', { style: { color: 'red', width: 200 }, STYLE: { color: 'blue' } }),
      container2,
      { strict: true },
    );
    assert.equal(mixedEl.style.getPropertyValue('color'), 'blue');
    assert.equal(mixedEl.style.getPropertyValue('width'), '');
    render(null, container2);
  });
});
