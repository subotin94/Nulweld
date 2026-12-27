import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import * as webPkg from '../../packages/core/index.js';
import * as routerPkg from '../../packages/router/index.js';
import * as i18nPkg from '../../packages/i18n/index.js';
import * as httpPkg from '../../packages/http/index.js';
import * as uiPkg from '../../packages/components/index.js';
import * as serverPkg from '../../packages/server/index.js';
import { MockDocument, parseSsrHtmlInto } from './_mock-dom.mjs';

const {
  Component,
  Signal,
  Computed,
  Injectable,
  createApp,
  createContext,
  createId,
  createToken,
  getContext,
  h,
  hydrate,
  inject,
  render,
  renderToString,
  runInInjectionContext,
  signal,
  ssrSignal,
  __applyClassDecorators,
  __applyMemberDecorators,
} = webPkg;

describe('Unified inject() across @nulweld/web & @nulweld/server and zero use* hook surface', () => {
  it('resolves tokens, @Injectable() services, contexts, and optional/defaultValue in Class Component field initializers & constructors (mount, SSR, hydrate)', () => {
    const CONFIG_TOKEN = createToken('CONFIG');
    const MISSING_TOKEN = createToken('MISSING');
    const ThemeCtx = createContext('light');

    class CounterServiceBase {
      config = inject(CONFIG_TOKEN);
      count = 1;
      bump() {
        this.count += this.config.step;
      }
    }
    __applyMemberDecorators([Signal()], CounterServiceBase.prototype, 'count', undefined);
    const CounterService = __applyClassDecorators([Injectable()], CounterServiceBase);

    class DashboardWidgetBase extends Component {
      // Angular-style field-initializer inject() directly in Class Component!
      counter = inject(CounterService);
      theme = inject(ThemeCtx);
      optMissing = inject(MISSING_TOKEN, { optional: true });
      fallbackVal = inject(MISSING_TOKEN, { defaultValue: 'fallback-ok' });
      fieldId = createId();

      constructor(props) {
        super(props);
        this.fromCtor = inject(CONFIG_TOKEN).label;
      }

      render() {
        return h(
          'section',
          { id: this.fieldId, 'data-theme': this.theme },
          `${this.fromCtor}|${this.counter.count}|${String(this.optMissing)}|${this.fallbackVal}`,
        );
      }
    }
    const DashboardWidget = __applyClassDecorators([Component()], DashboardWidgetBase);

    const Root = () => h(ThemeCtx.Provider, { value: 'dark' }, h(DashboardWidget));

    const app = createApp(Root).provide(CONFIG_TOKEN, { label: 'ERP', step: 5 });

    // 1. SSR renders deterministically with inject() & createId()
    const ssrHtml = app.renderToString();
    assert.equal(ssrHtml, '<section id=":r0:" data-theme="dark">ERP|1|undefined|fallback-ok</section>');

    // 2. Hydration reuses exact DOM node and preserves live reactivity
    const doc = new MockDocument();
    const container = doc.createElement('div');
    parseSsrHtmlInto(container, ssrHtml);
    const existingSection = container.firstChild;

    app.mount(container, { hydrate: true });
    assert.strictEqual(container.firstChild, existingSection);
    assert.equal(existingSection.textContent, 'ERP|1|undefined|fallback-ok');

    app.inject(CounterService).bump();
    assert.equal(existingSection.textContent, 'ERP|6|undefined|fallback-ok');

    app.unmount();

    // 3. Missing non-optional token throws clearly
    class MissingWidget extends Component {
      bad = inject(MISSING_TOKEN);
      render() {
        return h('div', null, String(this.bad));
      }
    }
    assert.throws(() => renderToString(createApp(MissingWidget)), /No provider found/);
  });

  it('shares the synchronous injector stack between @nulweld/web and @nulweld/server with identical optional/defaultValue semantics', () => {
    const SHARED_TOKEN = createToken('SHARED_SVC');
    const ABSENT_TOKEN = createToken('ABSENT_SVC');
    const resolver = (token, opts) => {
      if (token === SHARED_TOKEN) return 'shared-instance';
      if (opts?.optional) return undefined;
      throw new Error(`No provider found for ${String(token)}`);
    };

    // Server runInInjectionContext -> readable by BOTH @nulweld/server inject() AND @nulweld/web inject()
    const fromServerCtx = serverPkg.runInInjectionContext(resolver, () => ({
      serverVal: serverPkg.inject(SHARED_TOKEN),
      webVal: inject(SHARED_TOKEN),
      serverOpt: serverPkg.inject(ABSENT_TOKEN, { optional: true }),
      webOpt: inject(ABSENT_TOKEN, { optional: true }),
      serverDef: serverPkg.inject(ABSENT_TOKEN, { defaultValue: 'srv-default' }),
      webDef: inject(ABSENT_TOKEN, { defaultValue: 'web-default' }),
    }));
    assert.deepEqual(fromServerCtx, {
      serverVal: 'shared-instance',
      webVal: 'shared-instance',
      serverOpt: undefined,
      webOpt: undefined,
      serverDef: 'srv-default',
      webDef: 'web-default',
    });

    // Web runInInjectionContext -> readable by BOTH @nulweld/web inject() AND @nulweld/server inject()
    const fromWebCtx = runInInjectionContext(resolver, () => ({
      webVal: inject(SHARED_TOKEN),
      serverVal: serverPkg.inject(SHARED_TOKEN),
      serverOpt: serverPkg.inject(ABSENT_TOKEN, { optional: true }),
      serverDef: serverPkg.inject(ABSENT_TOKEN, { defaultValue: 42 }),
    }));
    assert.deepEqual(fromWebCtx, {
      webVal: 'shared-instance',
      serverVal: 'shared-instance',
      serverOpt: undefined,
      serverDef: 42,
    });

    // Outside any injection context: optional/defaultValue work cleanly, required throws
    assert.equal(inject(ABSENT_TOKEN, { optional: true }), undefined);
    assert.equal(inject(ABSENT_TOKEN, { defaultValue: 'outside-web' }), 'outside-web');
    assert.throws(() => inject(ABSENT_TOKEN), /injection context/i);

    assert.equal(serverPkg.inject(ABSENT_TOKEN, { optional: true }), undefined);
    assert.equal(serverPkg.inject(ABSENT_TOKEN, { defaultValue: 'outside-srv' }), 'outside-srv');
    assert.throws(() => serverPkg.inject(ABSENT_TOKEN), /runInInjectionContext/i);

    // Invalid arguments to runInInjectionContext throw TypeError identically on both web and server
    assert.throws(() => runInInjectionContext(null, () => {}), TypeError);
    assert.throws(() => runInInjectionContext(resolver, null), TypeError);
    assert.throws(() => serverPkg.runInInjectionContext(null, () => {}), TypeError);
    assert.throws(() => serverPkg.runInInjectionContext(resolver, null), TypeError);
    assert.throws(() => getContext(createContext('x')), /component during construction or render/);
  });

  it('does not let an outer runInInjectionContext() shadow component/app inject() during render or SSR, and preserves inject()/getContext() in onChanges() updates', () => {
    const APP_TOKEN = createToken('INNER_APP_TOKEN');
    const OUTER_TOKEN = createToken('OUTER_SERVER_TOKEN');
    const ThemeCtx = createContext('light');
    const UndefCtx = createContext(undefined);

    function FnChild() {
      const fromWeb = inject(APP_TOKEN);
      const fromServer = serverPkg.inject(APP_TOKEN);
      const theme = inject(ThemeCtx);
      const undefFallback = inject(UndefCtx, { defaultValue: 'ctx-fallback' });
      assert.strictEqual(fromWeb, fromServer);
      return h('span', { class: 'fn' }, `${fromWeb}|${theme}|${undefFallback}`);
    }

    const changeLog = [];
    class ClassChild extends Component {
      ctorFallback = inject(UndefCtx, { defaultValue: 'ctx-fallback' });

      onChanges(changes) {
        changeLog.push({
          first: changes.step.firstChange,
          val: changes.step.currentValue,
          tok: inject(APP_TOKEN),
          ctx: getContext(ThemeCtx),
        });
      }

      render() {
        return h(
          'div',
          { class: 'cls' },
          `${inject(APP_TOKEN)}|${this.ctorFallback}|${this.props.step}`,
          h(FnChild),
        );
      }
    }

    const stepSig = signal(1);
    const Root = () =>
      h(
        ThemeCtx.Provider,
        { value: 'dark' },
        h(ClassChild, { step: stepSig.value }),
      );

    const app = createApp(Root).provide(APP_TOKEN, 'app-service');
    const outerResolver = (tok) => {
      if (tok === OUTER_TOKEN) return 'outer-only';
      throw new Error(`Outer resolver should not shadow inner web app for ${String(tok)}`);
    };

    // 1. SSR inside an active server runInInjectionContext resolves inner web app & context
    const ssrHtml = serverPkg.runInInjectionContext(outerResolver, () => app.renderToString());
    assert.equal(
      ssrHtml,
      '<div class="cls">app-service|ctx-fallback|1<span class="fn">app-service|dark|ctx-fallback</span></div>',
    );

    // 2. Client mount inside an outer runInInjectionContext + prop update onChanges()
    changeLog.length = 0;
    const doc = new MockDocument();
    const container = doc.createElement('div');
    serverPkg.runInInjectionContext(outerResolver, () => {
      app.mount(container);
    });
    assert.equal(changeLog.length, 1);
    assert.deepEqual(changeLog[0], { first: true, val: 1, tok: 'app-service', ctx: 'dark' });

    stepSig.value = 2;
    assert.equal(changeLog.length, 2);
    assert.deepEqual(changeLog[1], { first: false, val: 2, tok: 'app-service', ctx: 'dark' });
    assert.equal(
      container.textContent,
      'app-service|ctx-fallback|2app-service|dark|ctx-fallback',
    );
    app.unmount();
  });

  it('exports ZERO frontend use* hooks across @nulweld/web, @nulweld/router, @nulweld/i18n, @nulweld/http, and @nulweld/components', () => {
    const packagesToAudit = [
      ['@nulweld/web', webPkg],
      ['@nulweld/router', routerPkg],
      ['@nulweld/i18n', i18nPkg],
      ['@nulweld/http', httpPkg],
      ['@nulweld/components', uiPkg],
    ];

    for (const [pkgName, mod] of packagesToAudit) {
      const useExports = Object.keys(mod).filter((key) => /^use[A-Z]/.test(key));
      assert.deepEqual(useExports, [], `${pkgName} must not export React-style use* hooks, found: ${useExports.join(', ')}`);
    }

    // Confirm replacement primitives & DI tokens are exported
    assert.equal(typeof inject, 'function');
    assert.equal(typeof runInInjectionContext, 'function');
    assert.equal(typeof getContext, 'function');
    assert.equal(typeof createId, 'function');
    assert.equal(typeof ssrSignal, 'function');
    assert.equal(typeof routerPkg.ROUTER_TOKEN, 'symbol');
    assert.equal(typeof i18nPkg.I18N_TOKEN, 'symbol');
    assert.equal(typeof httpPkg.HTTP_TOKEN, 'symbol');
    assert.equal(typeof httpPkg.TYPED_HTTP_TOKEN, 'symbol');
    assert.equal(typeof uiPkg.THEME_TOKEN, 'symbol');
    assert.equal(typeof uiPkg.DIALOG_TOKEN, 'symbol');
    assert.equal(typeof uiPkg.TOAST_TOKEN, 'symbol');
  });
});
