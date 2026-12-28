import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  h,
  html,
  Fragment,
  Component,
  Signal,
  Computed,
  Effect,
  Injectable,
  Inject,
  createApp,
  createToken,
  inject,
  render,
  renderToString,
  hydrate,
  isClassComponent,
  isInjectable,
  __applyClassDecorators,
  __applyMemberDecorators,
  __applyParamDecorators,
} from '../../packages/core/index.js';
import { jsx, jsxs, jsxDEV, Fragment as JsxFragment } from '../../packages/core/jsx-runtime.js';
import { compileDecorators } from '../../packages/server/decorator-compiler.mjs';
import { MockDocument, parseSsrHtmlInto } from './_mock-dom.mjs';

const CORE_URL = new URL('../../packages/core/index.js', import.meta.url).href;

describe('@nulweld/web Class Components, Reactive Decorators, DI & jsx-runtime', () => {
  it('supports dual-mode Component base class + @Component(), @Signal() per-instance isolation, and fine-grained re-renders', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    /** @type {Record<string, number>} */
    const renders = { a: 0, b: 0 };
    /** @type {Record<string, any>} */
    const refs = { a: { current: null }, b: { current: null } };

    class CounterBase extends Component {
      count = 0;

      increment() {
        this.count += this.props.step ?? 1;
      }

      render() {
        renders[this.props.id] = (renders[this.props.id] || 0) + 1;
        return h(
          'div',
          { id: `counter-${this.props.id}` },
          h('span', { class: 'val' }, String(this.count)),
          h('button', { onClick: () => this.increment() }, '+'),
        );
      }
    }
    __applyMemberDecorators([Signal()], CounterBase.prototype, 'count', undefined);
    const Counter = __applyClassDecorators([Component()], CounterBase);

    assert.equal(isClassComponent(Counter), true);
    assert.equal(isClassComponent(() => null), false);

    render(
      h(
        Fragment,
        null,
        h(Counter, { id: 'a', step: 1, ref: refs.a }),
        h(Counter, { id: 'b', step: 5, ref: refs.b }),
      ),
      container,
    );

    assert.ok(refs.a.current instanceof Counter);
    assert.ok(refs.b.current instanceof Counter);
    assert.notStrictEqual(refs.a.current, refs.b.current);
    assert.equal(renders.a, 1);
    assert.equal(renders.b, 1);

    const counterA = container.querySelector('#counter-a');
    const counterB = container.querySelector('#counter-b');
    const valA = counterA.querySelector('.val');
    const valB = counterB.querySelector('.val');
    const btnA = counterA.querySelector('button');
    const btnB = counterB.querySelector('button');

    assert.equal(valA.textContent, '0');
    assert.equal(valB.textContent, '0');

    // Updating instance A must ONLY re-render instance A (isolated signal state!)
    btnA.dispatchEvent('click');
    assert.equal(valA.textContent, '1');
    assert.equal(valB.textContent, '0');
    assert.equal(renders.a, 2);
    assert.equal(renders.b, 1);

    // Updating instance B directly via property setter must ONLY re-render instance B
    btnB.dispatchEvent('click');
    assert.equal(valA.textContent, '1');
    assert.equal(valB.textContent, '5');
    assert.equal(renders.a, 2);
    assert.equal(renders.b, 2);

    render(null, container);
    assert.equal(refs.a.current, null);
    assert.equal(refs.b.current, null);
  });

  it('memoizes @Computed() lazily per-instance and auto-disposes @Effect() with cleanups', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    let computeCalls = 0;
    /** @type {string[]} */
    const effectLog = [];

    class PriceCardBase extends Component {
      price = 10;
      qty = 2;
      label = 'Order';

      get total() {
        computeCalls++;
        return this.price * this.qty;
      }

      watchTotal() {
        const snapshot = this.total;
        effectLog.push(`run:${snapshot}`);
        return () => {
          effectLog.push(`cleanup:${snapshot}`);
        };
      }

      render() {
        return h('section', null, `${this.label}:${this.total}`);
      }
    }

    __applyMemberDecorators([Signal()], PriceCardBase.prototype, 'price', undefined);
    __applyMemberDecorators([Signal()], PriceCardBase.prototype, 'qty', undefined);
    __applyMemberDecorators([Signal()], PriceCardBase.prototype, 'label', undefined);
    __applyMemberDecorators(
      [Computed()],
      PriceCardBase.prototype,
      'total',
      Object.getOwnPropertyDescriptor(PriceCardBase.prototype, 'total'),
    );
    __applyMemberDecorators(
      [Effect()],
      PriceCardBase.prototype,
      'watchTotal',
      Object.getOwnPropertyDescriptor(PriceCardBase.prototype, 'watchTotal'),
    );
    const PriceCard = __applyClassDecorators([Component()], PriceCardBase);

    const ref = { current: null };
    render(h(PriceCard, { ref }), container);

    assert.equal(container.textContent, 'Order:20');
    assert.equal(computeCalls, 1); // Computed once and cached between render() and @Effect()!
    assert.deepEqual(effectLog, ['run:20']);

    // Reading computed again without dep change does NOT recompute
    assert.equal(ref.current.total, 20);
    assert.equal(computeCalls, 1);

    // Mutating unrelated signal (`label`) re-renders without recomputing `total` or re-running `watchTotal`
    ref.current.label = 'Invoice';
    assert.equal(container.textContent, 'Invoice:20');
    assert.equal(computeCalls, 1);
    assert.deepEqual(effectLog, ['run:20']);

    // Mutating tracked signal (`qty`) recomputes `total`, updates DOM, and cleans up + re-runs `@Effect()`
    ref.current.qty = 3;
    assert.equal(container.textContent, 'Invoice:30');
    assert.equal(computeCalls, 2);
    assert.deepEqual(effectLog, ['run:20', 'cleanup:20', 'run:30']);

    // Unmount disposes `@Effect()` and runs its final cleanup
    render(null, container);
    assert.deepEqual(effectLog, ['run:20', 'cleanup:20', 'run:30', 'cleanup:30']);
  });

  it('invokes onMount (with cleanup & this.el), onUpdate(prevProps), onUnmount, forceUpdate(), children, and @Component({ styles })', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    /** @type {string[]} */
    const log = [];

    class PanelBase extends Component {
      manualVersion = 1;

      onMount() {
        log.push(`mount:${this.el?.localName}:${this.props.title}`);
        return () => {
          log.push(`mountCleanup:${this.props.title}`);
        };
      }

      onUpdate(prevProps) {
        log.push(`update:${prevProps.title}->${this.props.title}:v${this.manualVersion}`);
      }

      onUnmount() {
        log.push(`unmount:${this.el?.localName}`);
      }

      render() {
        return h('article', { 'data-v': this.manualVersion }, this.props.title, ' - ', this.children);
      }
    }
    const Panel = __applyClassDecorators(
      [Component({ styles: ['/styles/panel.css', 'javascript:alert(1)'] })],
      PanelBase,
    );

    const ref = { current: null };
    render(h(Panel, { title: 'A', ref }, 'Body'), container);

    assert.equal(container.textContent, 'A - Body');
    assert.equal(ref.current.el.localName, 'article');
    assert.deepEqual(log, ['mount:article:A']);

    // Safe stylesheet adopted, unsafe javascript: URL blocked
    const links = doc.head.querySelectorAll('link');
    assert.equal(links.length, 1);
    assert.equal(links[0].getAttribute('href'), '/styles/panel.css');

    // Prop update triggers onUpdate(prevProps)
    render(h(Panel, { title: 'B', ref }, 'Body2'), container);
    assert.equal(container.textContent, 'B - Body2');
    assert.deepEqual(log, ['mount:article:A', 'update:A->B:v1']);

    // Manual forceUpdate() re-renders non-signal state and invokes onUpdate
    ref.current.manualVersion = 2;
    ref.current.forceUpdate();
    assert.equal(ref.current.el.getAttribute('data-v'), '2');
    assert.deepEqual(log, ['mount:article:A', 'update:A->B:v1', 'update:B->B:v2']);

    // Unmount runs mountCleanup, onUnmount (with el still set), clears el, and removes adopted style
    render(null, container);
    assert.deepEqual(log, [
      'mount:article:A',
      'update:A->B:v1',
      'update:B->B:v2',
      'mountCleanup:B',
      'unmount:article',
    ]);
    assert.equal(ref.current, null);
    assert.equal(doc.head.querySelectorAll('link').length, 0);
  });

  it('auto-instantiates @Injectable() singletons, resolves @Inject() deps across Class & functional components, and detects DI cycles', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    const PREFIX_TOKEN = createToken('PREFIX');
    const OPTIONAL_TOKEN = createToken('OPTIONAL');

    let storeConstructs = 0;

    class LoggerServiceBase {
      prefix = '';
      format(msg) {
        return `[${this.prefix}] ${msg}`;
      }
    }
    __applyMemberDecorators([Inject(PREFIX_TOKEN)], LoggerServiceBase.prototype, 'prefix', undefined);
    const LoggerService = __applyClassDecorators([Injectable()], LoggerServiceBase);

    class OrdersStoreBase {
      items = ['ORD-1'];
      logger = null;

      get summary() {
        return this.logger.format(`${this.items.length} orders`);
      }

      add(code) {
        this.items = [...this.items, code];
      }

      constructor() {
        storeConstructs++;
      }
    }
    __applyMemberDecorators([Signal()], OrdersStoreBase.prototype, 'items', undefined);
    __applyMemberDecorators([Inject(LoggerService)], OrdersStoreBase.prototype, 'logger', undefined);
    __applyMemberDecorators(
      [Computed()],
      OrdersStoreBase.prototype,
      'summary',
      Object.getOwnPropertyDescriptor(OrdersStoreBase.prototype, 'summary'),
    );
    const OrdersStore = __applyClassDecorators([Injectable()], OrdersStoreBase);

    assert.equal(isInjectable(OrdersStore), true);
    assert.equal(isInjectable(class Plain {}), false);

    class OrdersViewBase extends Component {
      store = null;
      opt = 'untouched';

      render() {
        return h(
          'div',
          { id: 'class-view' },
          `${this.store.summary}|opt=${String(this.opt)}`,
        );
      }
    }
    __applyMemberDecorators([Inject(OrdersStore)], OrdersViewBase.prototype, 'store', undefined);
    __applyMemberDecorators([Inject(OPTIONAL_TOKEN, { optional: true })], OrdersViewBase.prototype, 'opt', undefined);
    const OrdersView = __applyClassDecorators([Component()], OrdersViewBase);

    function FunctionalBadge() {
      const store = inject(OrdersStore);
      return h('span', { id: 'fn-view' }, String(store.items.length));
    }

    function Root() {
      return h('main', null, h(OrdersView, null), h(FunctionalBadge, null));
    }

    const app = createApp(Root)
      .provide(PREFIX_TOKEN, 'ERP')
      .provide(OrdersStore); // LoggerService auto-instantiated lazily too!

    app.mount(container);

    assert.equal(storeConstructs, 1);
    assert.equal(container.querySelector('#class-view').textContent, '[ERP] 1 orders|opt=undefined');
    assert.equal(container.querySelector('#fn-view').textContent, '1');

    // Mutating `@Signal()` inside the shared `@Injectable()` store reactively updates BOTH views!
    const store = app.inject(OrdersStore);
    store.add('ORD-2');
    assert.equal(storeConstructs, 1); // singleton preserved!
    assert.equal(container.querySelector('#class-view').textContent, '[ERP] 2 orders|opt=undefined');
    assert.equal(container.querySelector('#fn-view').textContent, '2');

    // SSR also resolves DI cleanly
    const ssrHtml = app.renderToString();
    assert.equal(ssrHtml, '<main><div id="class-view">[ERP] 2 orders|opt=undefined</div><span id="fn-view">2</span></main>');

    app.unmount();

    // Circular DI detection throws clearly
    class CycleABase {}
    class CycleBBase {}
    const CycleA = __applyClassDecorators([Injectable()], CycleABase);
    const CycleB = __applyClassDecorators([Injectable()], CycleBBase);
    __applyMemberDecorators([Inject(CycleB)], CycleA.prototype, 'b', undefined);
    __applyMemberDecorators([Inject(CycleA)], CycleB.prototype, 'a', undefined);

    const cycleApp = createApp(() => null).provide(CycleA).provide(CycleB);
    assert.throws(() => cycleApp.inject(CycleA), /Circular dependency detected/);
  });

  it('renders Class Components in SSR renderToString() without running effects/mount, and hydrates in place cleanly', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');
    let mounts = 0;
    let effectRuns = 0;
    let clicks = 0;

    class HydrateWidgetBase extends Component {
      count = 5;

      get label() {
        return `Count=${this.count}`;
      }

      onMount() {
        mounts++;
      }

      track() {
        void this.count;
        effectRuns++;
      }

      render() {
        return h(
          'button',
          {
            id: 'hyd-btn',
            onClick: () => {
              clicks++;
              this.count++;
            },
          },
          this.label,
        );
      }
    }
    __applyMemberDecorators([Signal()], HydrateWidgetBase.prototype, 'count', undefined);
    __applyMemberDecorators(
      [Computed()],
      HydrateWidgetBase.prototype,
      'label',
      Object.getOwnPropertyDescriptor(HydrateWidgetBase.prototype, 'label'),
    );
    __applyMemberDecorators(
      [Effect()],
      HydrateWidgetBase.prototype,
      'track',
      Object.getOwnPropertyDescriptor(HydrateWidgetBase.prototype, 'track'),
    );
    const HydrateWidget = __applyClassDecorators([Component()], HydrateWidgetBase);

    // 1. SSR renders HTML cleanly with zero lifecycle/effect side effects
    const ssrHtml = renderToString(h(HydrateWidget, null));
    assert.equal(ssrHtml, '<button id="hyd-btn">Count=5</button>');
    assert.equal(mounts, 0);
    assert.equal(effectRuns, 0);

    // 2. Hydrate reuses exact SSR DOM node, runs onMount & @Effect(), and makes @Signal() live!
    parseSsrHtmlInto(container, ssrHtml);
    const originalBtn = container.firstChild;

    const ref = { current: null };
    hydrate(h(HydrateWidget, { ref }), container);

    assert.strictEqual(container.firstChild, originalBtn);
    assert.strictEqual(ref.current.el, originalBtn);
    assert.equal(mounts, 1);
    assert.equal(effectRuns, 1);

    originalBtn.dispatchEvent('click');
    assert.equal(clicks, 1);
    assert.equal(originalBtn.textContent, 'Count=6');
    assert.equal(effectRuns, 2);

    render(null, container);

    // 3. Mismatch fallback recovers cleanly without leaking scopes or double-mounting
    const badContainer = doc.createElement('div');
    parseSsrHtmlInto(badContainer, '<section>Wrong</section>');
    const stale = badContainer.firstChild;
    const prevMounts = mounts;
    hydrate(h(HydrateWidget, null), badContainer);
    assert.notStrictEqual(badContainer.firstChild, stale);
    assert.equal(badContainer.firstChild.localName, 'button');
    assert.equal(badContainer.firstChild.textContent, 'Count=5');
    assert.equal(mounts, prevMounts + 1);
    render(null, badContainer);
  });

  it('supports automatic JSX runtime (@nulweld/web/jsx-runtime: jsx, jsxs, jsxDEV, Fragment)', () => {
    assert.strictEqual(JsxFragment, Fragment);

    class Greeting extends Component {
      render() {
        return jsxs('section', {
          class: 'greet',
          children: [
            jsx('h2', { children: `Hi ${this.props.name}` }, 'title'),
            jsxDEV('p', { children: this.children }, 'body'),
          ],
        });
      }
    }

    const tree = jsx(
      JsxFragment,
      {
        children: jsx(Greeting, { name: 'Ada', children: 'Welcome!' }, 'g1'),
      },
    );

    assert.equal(renderToString(tree), '<section class="greet"><h2>Hi Ada</h2><p>Welcome!</p></section>');
  });

  it('executes real TypeScript decorated @Component/@Signal/@Computed/@Effect/@Injectable/@Inject via packages/server/register.mjs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-core-dec-'));
    try {
      const tsFile = path.join(dir, 'counter-app.ts');
      const tsSource = `
        import {
          h,
          Component,
          Signal,
          Computed,
          Effect,
          Injectable,
          Inject,
          createToken,
        } from ${JSON.stringify(CORE_URL)};

        export const APP_TITLE = createToken<string>('APP_TITLE');

        @Injectable()
        export class SharedCounterStore {
          @Signal() value: number = 10;

          @Computed()
          get tripled(): number {
            return this.value * 3;
          }

          bump(delta: number): void {
            this.value += delta;
          }
        }

        export interface CounterProps {
          label: string;
        }

        @Component()
        export class BaseWidget extends Component<CounterProps> {
          @Signal() active: boolean = true;
        }

        @Component()
        export class CounterWidget extends BaseWidget {
          @Inject(SharedCounterStore) store!: SharedCounterStore;
          @Inject(APP_TITLE) appTitle!: string;

          @Signal() localClicks: number = 0;

          observed: number[] = [];
          disposedCount: number = 0;

          @Computed()
          get headline(): string {
            return \`\${this.appTitle}:\${this.props.label}:\${this.store.tripled + this.localClicks}\`;
          }

          @Effect()
          recordChanges() {
            const current = this.store.value + this.localClicks;
            this.observed.push(current);
            return () => {
              this.disposedCount++;
            };
          }

          render() {
            return h(
              'div',
              { 'data-active': String(this.active) },
              h('h1', null, this.headline),
              h('button', { onClick: () => { this.localClicks += 1; } }, 'Click'),
            );
          }
        }
      `;

      // Verify compileDecorators with browser importSource = CORE_URL uses ONLY @nulweld/web helpers!
      const compiledBrowserJs = compileDecorators(tsSource, 'counter-app.ts', {
        importSource: '@nulweld/web',
      });
      assert.ok(compiledBrowserJs.includes('__applyClassDecorators'));
      assert.ok(compiledBrowserJs.includes('__applyMemberDecorators'));
      assert.ok(!compiledBrowserJs.includes('@nulweld/server'));

      // Execute real decorated .ts module live through packages/server/register.mjs loader hook
      fs.writeFileSync(tsFile, tsSource, 'utf8');
      const mod = await import(pathToFileURL(tsFile).href);

      const doc = new MockDocument();
      const container = doc.createElement('div');
      const widgetRef = { current: null };

      const app = createApp(() => h(mod.CounterWidget, { label: 'Live', ref: widgetRef }))
        .provide(mod.APP_TITLE, 'Nulweld')
        .provide(mod.SharedCounterStore);

      app.mount(container);

      assert.equal(container.querySelector('h1').textContent, 'Nulweld:Live:30');
      assert.equal(container.querySelector('div').getAttribute('data-active'), 'true');
      assert.deepEqual(widgetRef.current.observed, [10]);

      // Click button -> updates local @Signal()
      container.querySelector('button').dispatchEvent('click');
      assert.equal(container.querySelector('h1').textContent, 'Nulweld:Live:31');
      assert.deepEqual(widgetRef.current.observed, [10, 11]);
      assert.equal(widgetRef.current.disposedCount, 1);

      // Update inherited BaseWidget @Signal()
      widgetRef.current.active = false;
      assert.equal(container.querySelector('div').getAttribute('data-active'), 'false');

      // Update shared @Injectable() store @Signal() -> updates @Computed() & re-renders component
      app.inject(mod.SharedCounterStore).bump(2);
      assert.equal(container.querySelector('h1').textContent, 'Nulweld:Live:37');
      assert.deepEqual(widgetRef.current.observed, [10, 11, 13]);

      // Unmount cleans up @Effect()
      const inst = widgetRef.current;
      app.unmount();
      assert.equal(inst.disposedCount, 3);
      assert.equal(inst.el, null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports repeated non-batched forceUpdate(), reactive prop/@Computed updates, subclass super.prop @Computed, and skips @Injectable @Effect during SSR', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');

    // 1. Repeated non-batched forceUpdate() + prop-reactive @Computed() + subclass super.prop @Computed()
    class BaseBadge extends Component {
      prefix = 'Base';
      manual = 1;

      get label() {
        return `${this.prefix}:${this.props.name}:${this.manual}`;
      }
    }
    __applyMemberDecorators([Signal()], BaseBadge.prototype, 'prefix', undefined);
    __applyMemberDecorators(
      [Computed()],
      BaseBadge.prototype,
      'label',
      Object.getOwnPropertyDescriptor(BaseBadge.prototype, 'label'),
    );
    const WrappedBase = __applyClassDecorators([Component()], BaseBadge);

    class SubBadge extends WrappedBase {
      get label() {
        return `[${super.label}]`;
      }

      render() {
        return h('p', { id: 'sub' }, this.label);
      }
    }
    __applyMemberDecorators(
      [Computed()],
      SubBadge.prototype,
      'label',
      Object.getOwnPropertyDescriptor(SubBadge.prototype, 'label'),
    );
    const FinalSub = __applyClassDecorators([Component()], SubBadge);

    const ref = { current: null };
    render(h(FinalSub, { name: 'Alpha', ref }), container);
    assert.equal(container.querySelector('#sub').textContent, '[Base:Alpha:1]');

    // Prop update must refresh @Computed() through base + subclass without stale cache or false cycle
    render(h(FinalSub, { name: 'Beta', ref }), container);
    assert.equal(container.querySelector('#sub').textContent, '[Base:Beta:1]');

    // Multiple non-batched forceUpdate() calls must all update (never freeze after 1st!)
    ref.current.manual = 2;
    ref.current.forceUpdate();
    assert.equal(container.querySelector('#sub').textContent, '[Base:Beta:2]');

    ref.current.manual = 3;
    ref.current.forceUpdate();
    assert.equal(container.querySelector('#sub').textContent, '[Base:Beta:3]');

    ref.current.prefix = 'Next';
    assert.equal(container.querySelector('#sub').textContent, '[Next:Beta:3]');
    render(null, container);

    // 2. @Injectable() @Effect() MUST NOT run or leak subscriptions during SSR
    let serviceEffectRuns = 0;
    let serviceEffectCleanups = 0;
    class TelemetryStoreBase {
      ticks = 0;
      watchTicks() {
        void this.ticks;
        serviceEffectRuns++;
        return () => {
          serviceEffectCleanups++;
        };
      }
    }
    __applyMemberDecorators([Signal()], TelemetryStoreBase.prototype, 'ticks', undefined);
    __applyMemberDecorators(
      [Effect()],
      TelemetryStoreBase.prototype,
      'watchTicks',
      Object.getOwnPropertyDescriptor(TelemetryStoreBase.prototype, 'watchTicks'),
    );
    const TelemetryStore = __applyClassDecorators([Injectable()], TelemetryStoreBase);

    function SsrRoot() {
      const store = inject(TelemetryStore);
      return h('span', null, `ticks=${store.ticks}`);
    }

    const ssrApp = createApp(SsrRoot).provide(TelemetryStore);
    assert.equal(ssrApp.renderToString(), '<span>ticks=0</span>');
    assert.equal(serviceEffectRuns, 0, '@Injectable() @Effect() must NOT run during SSR');

    // Mounting the same app later activates deferred service effects and cleans them up on unmount
    const mountContainer = doc.createElement('div');
    ssrApp.mount(mountContainer);
    assert.equal(serviceEffectRuns, 1);
    ssrApp.inject(TelemetryStore).ticks = 1;
    assert.equal(serviceEffectRuns, 2);
    assert.equal(serviceEffectCleanups, 1);
    ssrApp.unmount();
    assert.equal(serviceEffectCleanups, 2);
  });

  it('preserves reactivity when a subclass overrides an inherited @Signal() field and when @Computed() is read in field initializers/constructor', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');

    // 1. Subclass overriding inherited @Signal() field (with and without @Component decorator)
    class BaseCounterBase extends Component {
      count = 1;
      get doubled() {
        return this.count * 2;
      }
      render() {
        return h('span', { id: 'val' }, `${this.count}:${this.doubled}`);
      }
    }
    __applyMemberDecorators([Signal()], BaseCounterBase.prototype, 'count', undefined);
    __applyMemberDecorators(
      [Computed()],
      BaseCounterBase.prototype,
      'doubled',
      Object.getOwnPropertyDescriptor(BaseCounterBase.prototype, 'doubled'),
    );
    const BaseCounter = __applyClassDecorators([Component()], BaseCounterBase);

    class SubCounterPlain extends BaseCounter {
      count = 10;
    }

    const plainRef = { current: null };
    render(h(SubCounterPlain, { ref: plainRef }), container);
    assert.equal(container.querySelector('#val').textContent, '10:20');
    plainRef.current.count = 15;
    assert.equal(container.querySelector('#val').textContent, '15:30');
    render(null, container);

    // Direct standalone instantiation of decorated @Injectable() subclass overriding inherited @Signal()
    class BaseStoreBase {
      level = 1;
    }
    __applyMemberDecorators([Signal()], BaseStoreBase.prototype, 'level', undefined);
    const BaseStore = __applyClassDecorators([Injectable()], BaseStoreBase);

    class SubStoreBase extends BaseStore {
      level = 5;
      get scaled() {
        return this.level * 10;
      }
    }
    __applyMemberDecorators(
      [Computed()],
      SubStoreBase.prototype,
      'scaled',
      Object.getOwnPropertyDescriptor(SubStoreBase.prototype, 'scaled'),
    );
    const SubStore = __applyClassDecorators([Injectable()], SubStoreBase);

    const store = new SubStore();
    assert.equal(store.level, 5);
    assert.equal(store.scaled, 50);
    store.level = 9;
    assert.equal(store.scaled, 90);

    // 2. Reading @Computed() in a class field initializer or constructor must NOT freeze it
    class EarlyReadBase extends Component {
      count = 2;
      initialSnapshot = this.doubled;
      constructor(props) {
        super(props);
        this.ctorSnapshot = this.doubled;
      }
      get doubled() {
        return this.count * 2;
      }
      render() {
        return h('p', { id: 'early' }, `${this.initialSnapshot}|${this.ctorSnapshot}|${this.doubled}`);
      }
    }
    __applyMemberDecorators([Signal()], EarlyReadBase.prototype, 'count', undefined);
    __applyMemberDecorators(
      [Computed()],
      EarlyReadBase.prototype,
      'doubled',
      Object.getOwnPropertyDescriptor(EarlyReadBase.prototype, 'doubled'),
    );
    const EarlyRead = __applyClassDecorators([Component()], EarlyReadBase);

    const earlyRef = { current: null };
    render(h(EarlyRead, { ref: earlyRef }), container);
    assert.equal(container.querySelector('#early').textContent, '4|4|4');
    earlyRef.current.count = 7;
    assert.equal(container.querySelector('#early').textContent, '4|4|14');
    render(null, container);
  });

  it('resets inherited constructor __nulweldParamTypes on subclasses that declare an explicit constructor', () => {
    class DepA {}
    class DepB {}

    class BaseSvcBase {
      static __nulweldParamTypes = [DepA];
      tag = 'base';
      constructor(a) {
        this.a = a;
      }
    }
    __applyMemberDecorators([Signal()], BaseSvcBase.prototype, 'tag', undefined);
    const BaseSvc = __applyClassDecorators([Injectable()], BaseSvcBase);

    // Subclass without explicit constructor inherits BaseSvc's param types
    class InheritedCtorSvc extends BaseSvc {}

    // Subclass WITH explicit zero-arg constructor (and @Signal/@Injectable wrapper) must NOT inherit DepA
    class ExplicitZeroArgSvcBase extends BaseSvc {
      extra = 1;
      constructor() {
        super('manual-a');
      }
    }
    __applyMemberDecorators([Signal()], ExplicitZeroArgSvcBase.prototype, 'extra', undefined);
    const ExplicitZeroArgSvc = __applyClassDecorators([Injectable()], ExplicitZeroArgSvcBase);

    // Subclass with its own explicit constructor + param types gets its own DepB
    class OwnParamSvcBase extends BaseSvc {
      static __nulweldParamTypes = [DepB];
      constructor(b) {
        super('custom-a');
        this.b = b;
      }
    }
    const OwnParamSvc = __applyClassDecorators([Injectable()], OwnParamSvcBase);

    const depA = new DepA();
    const depB = new DepB();

    const appNoDepA = createApp(() => h('div', null, 'ok')).provide(DepB, depB);
    // Explicit zero-arg constructor succeeds even when DepA is NOT provided!
    const zeroInst = appNoDepA.inject(ExplicitZeroArgSvc);
    assert.equal(zeroInst.a, 'manual-a');

    // OwnParamSvc resolves DepB without trying to inject DepA
    const ownInst = appNoDepA.inject(OwnParamSvc);
    assert.equal(ownInst.a, 'custom-a');
    assert.strictEqual(ownInst.b, depB);

    // InheritedCtorSvc still inherits DepA
    const appWithDepA = createApp(() => h('div', null, 'ok')).provide(DepA, depA);
    const inhInst = appWithDepA.inject(InheritedCtorSvc);
    assert.strictEqual(inhInst.a, depA);

    // Hardened hasExplicitClassConstructor edge cases:
    // a) static constructor() is NOT an instance constructor -> still inherits BaseSvc DepA!
    class StaticCtorSvc extends BaseSvc {
      static constructor() {
        return 'static-only';
      }
    }
    assert.strictEqual(appWithDepA.inject(StaticCtorSvc).a, depA);

    // b) field initializer calling constructor() / containing regex or nested template with "constructor()" -> still inherits DepA!
    const constructor = () => 'val';
    class FieldTrapSvc extends BaseSvc {
      re = /constructor() {}/;
      tmpl = `prefix ${{ k: 1 }} constructor() {}`;
      // Literal non-method call expression to `constructor()`
      x = constructor();
      static check() {
        return this.constructor();
      }
    }
    const trapInst = appWithDepA.inject(FieldTrapSvc);
    assert.strictEqual(trapInst.a, depA);
    assert.equal(trapInst.x, 'val');

    // c) regex literal containing } or " BEFORE a real explicit constructor -> still detects explicit constructor!
    class RegexBeforeCtorSvc extends BaseSvc {
      braceRe = /}/;
      quoteRe = /"/;
      tmplWithBrace = `${{ nested: `a}b` }}`;
      constructor(re = /[)]/, t = `${{ a: 1 }}`) {
        super(`regex-ok:${re.source}:${t}`);
      }
    }
    const regexInst = appNoDepA.inject(RegexBeforeCtorSvc);
    assert.equal(regexInst.a, 'regex-ok:[)]:[object Object]');
  });

  it('M-3: honors @Signal(defaultValue) and factory defaults on ES2022 class fields without initializer (including subclass overrides)', () => {
    const doc = new MockDocument();
    const container = doc.createElement('div');

    // 1. ES2022 class fields without initializer (`count; items;`) define own `{ value: undefined }` before upgrade
    class UninitBase extends Component {
      count;
      items;
      explicitZero = 0;
      explicitFalse = false;
      explicitEmpty = '';
      explicitNull = null;
      ctorAssigned;

      constructor(props) {
        super(props);
        this.ctorAssigned = 0;
      }

      get summary() {
        return `${this.count}:${this.items.join(',')}:${this.explicitZero}:${this.explicitFalse}:${this.explicitEmpty}:${this.explicitNull}:${this.ctorAssigned}`;
      }

      render() {
        return h('span', { id: 'm3' }, this.summary);
      }
    }
    __applyMemberDecorators([Signal(42)], UninitBase.prototype, 'count', undefined);
    __applyMemberDecorators([Signal(() => ['a', 'b'])], UninitBase.prototype, 'items', undefined);
    __applyMemberDecorators([Signal(99)], UninitBase.prototype, 'explicitZero', undefined);
    __applyMemberDecorators([Signal(true)], UninitBase.prototype, 'explicitFalse', undefined);
    __applyMemberDecorators([Signal('fallback')], UninitBase.prototype, 'explicitEmpty', undefined);
    __applyMemberDecorators([Signal('non-null')], UninitBase.prototype, 'explicitNull', undefined);
    __applyMemberDecorators([Signal(77)], UninitBase.prototype, 'ctorAssigned', undefined);
    __applyMemberDecorators(
      [Computed()],
      UninitBase.prototype,
      'summary',
      Object.getOwnPropertyDescriptor(UninitBase.prototype, 'summary'),
    );
    const UninitComp = __applyClassDecorators([Component()], UninitBase);

    // Direct instantiation verifies defaults + per-instance factory isolation + falsy non-undefined initializers win
    const instA = new UninitComp();
    const instB = new UninitComp();
    assert.equal(instA.count, 42);
    assert.deepEqual(instA.items, ['a', 'b']);
    assert.notStrictEqual(instA.items, instB.items, 'factory default must allocate a fresh value per instance');
    assert.equal(instA.explicitZero, 0);
    assert.equal(instA.explicitFalse, false);
    assert.equal(instA.explicitEmpty, '');
    assert.equal(instA.explicitNull, null);
    assert.equal(instA.ctorAssigned, 0);

    // Mounted reactivity works identically
    const refObj = { current: null };
    render(h(UninitComp, { ref: refObj }), container);
    assert.equal(container.querySelector('#m3').textContent, '42:a,b:0:false::null:0');
    refObj.current.count = 100;
    refObj.current.items = ['x'];
    assert.equal(container.querySelector('#m3').textContent, '100:x:0:false::null:0');
    render(null, container);

    // 2. Subclass overriding inherited @Signal(defaultValue) with uninitialized ES2022 field restores default & reactivity
    class BaseStoreBase {
      level;
      tags;
      kept;
    }
    __applyMemberDecorators([Signal(10)], BaseStoreBase.prototype, 'level', undefined);
    __applyMemberDecorators([Signal(() => ['base'])], BaseStoreBase.prototype, 'tags', undefined);
    __applyMemberDecorators([Signal(5)], BaseStoreBase.prototype, 'kept', undefined);
    const BaseStore = __applyClassDecorators([Injectable()], BaseStoreBase);

    class SubStoreBase extends BaseStore {
      level; // re-decorated with new @Signal(42) default
      tags;  // re-decorated with new factory default
      kept;  // plain uninitialized field override (no @Signal on subclass -> inherits BaseStore default 5)
      get doubledLevel() {
        return this.level * 2;
      }
    }
    __applyMemberDecorators([Signal(42)], SubStoreBase.prototype, 'level', undefined);
    __applyMemberDecorators([Signal(() => ['sub'])], SubStoreBase.prototype, 'tags', undefined);
    __applyMemberDecorators(
      [Computed()],
      SubStoreBase.prototype,
      'doubledLevel',
      Object.getOwnPropertyDescriptor(SubStoreBase.prototype, 'doubledLevel'),
    );
    const SubStore = __applyClassDecorators([Injectable()], SubStoreBase);

    const s1 = new SubStore();
    const s2 = new SubStore();
    assert.equal(s1.level, 42, 'subclass @Signal(42) on uninitialized field must override base default');
    assert.deepEqual(s1.tags, ['sub'], 'subclass @Signal(factory) on uninitialized field must resolve factory');
    assert.notStrictEqual(s1.tags, s2.tags, 'subclass factory default must allocate a fresh value per instance');
    assert.equal(s1.kept, 5, 'subclass plain uninitialized field override must preserve inherited @Signal(5) default');
    assert.equal(s1.doubledLevel, 84);
    s1.level = 15;
    assert.equal(s1.doubledLevel, 30, 'restored subclass signal must remain reactive');

    // Subclass overriding inherited @Signal(10) with explicit falsy value 0 keeps 0
    class ZeroOverrideBase extends BaseStore {
      level = 0;
    }
    const ZeroOverride = __applyClassDecorators([Injectable()], ZeroOverrideBase);
    const z = new ZeroOverride();
    assert.equal(z.level, 0);
  });
});
