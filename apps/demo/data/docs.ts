export type DocCategory = 'Start' | 'Frontend' | 'Full-Stack' | 'Operations';

export type DocDemoId =
  | 'signals-counter'
  | 'core-primitives'
  | 'frontend-di'
  | 'schema-dto'
  | 'i18n-intl'
  | 'ui-overlays'
  | 'pipeline-simulator';

export interface DocCodeBlock {
  readonly title: string;
  readonly language: 'tsx' | 'ts' | 'scss' | 'bash' | 'json' | 'html';
  readonly source: string;
}

export interface DocCallout {
  readonly status: 'info' | 'success' | 'warning' | 'danger';
  readonly title: string;
  readonly body: string;
}

export interface DocApiRow {
  readonly api: string;
  readonly signature: string;
  readonly notes: string;
}

export interface DocSection {
  readonly id: string;
  readonly heading: string;
  readonly paragraphs: readonly string[];
  readonly code?: DocCodeBlock;
  readonly callout?: DocCallout;
  readonly demoId?: DocDemoId;
  readonly apiTable?: readonly DocApiRow[];
}

export interface DocArticle {
  readonly slug: string;
  readonly category: DocCategory;
  readonly title: string;
  readonly summary: string;
  readonly icon: string;
  readonly badge: string;
  readonly playgroundTab?: 'signals' | 'schema' | 'pipeline' | 'tokens' | 'architecture';
  readonly sections: readonly DocSection[];
}

export const DOC_CATEGORIES: readonly DocCategory[] = ['Start', 'Frontend', 'Full-Stack', 'Operations'];

export const DOC_ARTICLES: readonly DocArticle[] = [
  // =========================================================================
  // 1. Getting Started
  // =========================================================================
  {
    slug: 'getting-started',
    category: 'Start',
    title: 'Getting Started',
    summary:
      'Scaffold a zero-dependency frontend or full-stack workspace in seconds with native browser Import Maps, on-the-fly TSX & SCSS compilation, and Node 24+.',
    icon: 'zap',
    badge: 'Quickstart',
    playgroundTab: 'architecture',
    sections: [
      {
        id: 'prerequisites',
        heading: 'Zero-Install Philosophy & Prerequisites',
        paragraphs: [
          'Nulweld runs directly on modern web standards: native ES Modules, browser Import Maps, CSS Cascade Layers (@layer), native <dialog>, Intl formatters, and Node.js 24 LTS built-ins (stripTypeScriptTypes, node:sqlite, node:http, node:test).',
          'There is no node_modules directory, no lockfile churn, and no bundler cold start. Every official package under packages/ ships zero-compile ESM .js + .d.ts files so browsers and Node execute your source directly.',
        ],
        callout: {
          status: 'success',
          title: 'Verified Zero Dependencies',
          body: 'Run `npm run audit` at any time to verify 0 external dependencies, 0 node_modules, 0 lockfiles, and strict Browser vs Node runtime import boundaries.',
        },
      },
      {
        id: 'scaffold',
        heading: 'Create a New Workspace',
        paragraphs: [
          'Use the built-in zero-dependency CLI scaffolder to bootstrap an `apps/` + `libs/` workspace with either a static TSX + SCSS frontend app, a Node 24 API backend, or a complete full-stack application with SQLite ORM, NestJS-style controllers, DevTools, and shared DTOs.',
        ],
        code: {
          title: 'Terminal',
          language: 'bash',
          source: `# Scaffold a zero-dep frontend workspace (TSX + Signals + Nulweld UI)
npx nulweld init my-app --preset frontend

# Or scaffold a complete full-stack workspace (Server + ORM + Shared DTO + Web)
npx nulweld init my-saas --preset fullstack --render ssr

# Generate a full-stack vertical slice (DTO + @Entity + Service + Controller + Test)
npx nulweld g resource invoices --project api

# Inside this monorepo, start immediately with zero npm install:
npm start                 # Flagship docs & 38-component showcase on :4200
npm run start:fullstack   # Full-stack ERP demo (:4200) + API/WS proxy (:3000)
npm run dev:all           # Multi-app workspace dev watcher (all apps + shared libs)`,
        },
      },
      {
        id: 'import-maps',
        heading: 'Browser Import Maps & Microkernel Bootstrap',
        paragraphs: [
          'Browser applications resolve bare `@nulweld/*` and `@workspace/*` specifiers using a standard `<script type="importmap">` declared in `nulweld.json` and `index.html`. Plugins attach cleanly to `createApp()` via Symbol DI tokens.',
        ],
        code: {
          title: 'app.tsx',
          language: 'tsx',
          source: `import { Component, createApp } from '@nulweld/web';
import { createRouter, RouterView } from '@nulweld/router';
import { createI18n } from '@nulweld/i18n';
import { nulweldComponents, NcDialogHost, NcToastHost } from '@nulweld/components';

@Component()
class App extends Component {
  render() {
    return (
      <div class="app-shell">
        <RouterView />
        <NcDialogHost />
        <NcToastHost position="bottom-right" />
      </div>
    );
  }
}

createApp(App)
  .use(createI18n({ locale: 'en', messages }))
  .use(createRouter({ mode: 'history', routes }))
  .use(nulweldComponents({ theme: 'default' }))
  .mount('#app');`,
        },
        demoId: 'ui-overlays',
      },
    ],
  },

  // =========================================================================
  // 2. Core Signals, Components & Primitives
  // =========================================================================
  {
    slug: 'core-signals',
    category: 'Frontend',
    title: 'Core Signals, Components & Primitives',
    summary:
      'Fine-grained reactivity with signal(), computed(), effect(), batch(), untrack(), Class Components (@Component, @Signal, @Computed, @Effect), control-flow primitives, lifecycle hooks, html`` templates, and SSR hydration.',
    icon: 'cube',
    badge: '@nulweld/web',
    playgroundTab: 'signals',
    sections: [
      {
        id: 'signals-reactivity',
        heading: 'Fine-Grained Signals, Subscriptions & Batching',
        paragraphs: [
          'Signals track reads dynamically inside `computed()` derivations, `effect()` reactions, and component render passes. Diamond dependencies evaluate glitch-free, `batch()` coalesces multiple writes into a single flush, and `untrack()` reads a signal without subscribing.',
          'Create standalone reactive stores with `signal()` and `computed()`, subscribe directly via `sig.subscribe((next, prev) => ...)`, or decorate class fields with `@Signal` and `@Computed` inside `@Component` classes — with zero React-style `use*` hooks or hook-order rules.',
        ],
        code: {
          title: 'counter.tsx',
          language: 'tsx',
          source: `import { signal, computed, effect, batch, untrack } from '@nulweld/web';

const price = signal(49);
const qty = signal(3);
const auditTag = signal('v1');
const total = computed(() => price.value * qty.value);

const stopEffect = effect(() => {
  const tag = untrack(() => auditTag.value); // read without tracking
  console.log(\`[\${tag}] Total updated:\`, total.value);
});

const unsub = total.subscribe((next, prev) => {
  console.debug('Delta:', next - prev);
});

// Single flush even though two signals change
batch(() => {
  price.value = 59;
  qty.value = 5;
});
stopEffect();
unsub();`,
        },
        demoId: 'signals-counter',
      },
      {
        id: 'class-components',
        heading: 'First-Class Decorated Class Components',
        paragraphs: [
          'Prefer object-oriented architecture with dependency injection? Nulweld natively compiles `@Component`, `@Signal`, `@Computed`, `@Effect`, `@Injectable`, and `@Inject` in browser `.tsx` files without `reflect-metadata`. `@Component({ styles: [...] })` can also adopt component stylesheets idempotently.',
        ],
        code: {
          title: 'capacity-card.tsx',
          language: 'tsx',
          source: `import { Component, Signal, Computed, Effect } from '@nulweld/web';
import { NcButton, NcProgressBar } from '@nulweld/components';

@Component()
export class CapacityCard extends Component<{ max?: number }> {
  @Signal() replicas: number = 3;

  @Computed()
  get utilization(): number {
    const cap = this.props.max ?? 12;
    return Math.min(100, Math.round((this.replicas / cap) * 100));
  }

  @Effect()
  logScaling() {
    if (this.replicas > 10) console.info('High capacity mode:', this.replicas);
    return () => { /* optional cleanup before next re-run or unmount */ };
  }

  render() {
    return (
      <div>
        <NcButton onClick={() => this.replicas++}>Scale +1 ({this.replicas})</NcButton>
        <NcProgressBar value={this.utilization} showValue />
      </div>
    );
  }
}`,
        },
      },
      {
        id: 'declarative-primitives',
        heading: 'Control Flow, Portals, ErrorBoundary & Lifecycle',
        paragraphs: [
          '`@nulweld/web` ships ergonomic declarative primitives and Angular-inspired lifecycle hooks that work seamlessly across client rendering, SSR (`renderToString`), and hydration:',
        ],
        apiTable: [
          {
            api: '<Show when={cond} fallback={...}>',
            signature: 'when: T | ReadonlySignal<T>',
            notes: 'Conditionally renders children or render-prop (val) => VNode without falsy leaks.',
          },
          {
            api: '<For each={items} keyFn={...}>',
            signature: 'each: readonly T[] | ReadonlySignal<...>',
            notes: 'Keyed LIS list renderer with automatic empty fallback support.',
          },
          {
            api: '<Portal target={el}>',
            signature: 'target?: Element | string | null',
            notes: 'Mounts children outside parent overflow while preserving Context and Signals; SSR-safe.',
          },
          {
            api: '<ErrorBoundary fallback={...}>',
            signature: 'fallback: VNodeChild | (err, reset) => VNodeChild',
            notes: 'Catches sync throws during mount, update, signal rerender, and SSR with resetKeys support.',
          },
          {
            api: 'createId()',
            signature: '() => string',
            notes: 'Returns hydration-deterministic ":r<n>:" IDs for accessible label/control wiring in Class Component fields.',
          },
          {
            api: 'inject(token, options?)',
            signature: '<T>(token, { optional?, defaultValue? }) => T',
            notes: 'Unified Angular-style DI resolver for tokens, @Injectable services, and Context objects (see Frontend DI guide).',
          },
          {
            api: 'onChanges / onInit / afterViewInit / afterViewChecked / onDestroy',
            signature: 'Component methods & standalone hooks',
            notes: 'onInit & onChanges run in both SSR and client; view & destroy hooks run post-commit on client.',
          },
          {
            api: 'html`...`',
            signature: 'Cached htm-style tagged template',
            notes: 'Zero-build alternative to TSX supporting spreads, dynamic tags, fragments, and comment stripping.',
          },
          {
            api: 'getSsrState / ssrSignal / isServer / isBrowser',
            signature: 'SSR state transfer & runtime guards',
            notes: 'Hydrates signals cleanly from window.__NULWELD_SSR_STATE__ on the client or renderToString({ ssrState }).',
          },
        ],
        code: {
          title: 'primitives.tsx',
          language: 'tsx',
          source: `import { Component, Signal, ErrorBoundary, Show, For, Portal, createId } from '@nulweld/web';
import { NcAlert, NcButton } from '@nulweld/components';

@Component()
class SafeWidget extends Component<{ items: readonly { id: string; label: string }[] }> {
  private readonly inputId = createId();
  @Signal() visible: boolean = true;
  @Signal() showOverlay: boolean = false;

  onDestroy() {
    console.debug('SafeWidget unmounted');
  }

  render() {
    return (
      <ErrorBoundary
        fallback={(err, reset) => (
          <NcAlert status="danger" title="Recovered from render error">
            <span>{String(err)}</span>
            <NcButton size="sm" onClick={reset}>Retry</NcButton>
          </NcAlert>
        )}
      >
        <label for={this.inputId}>Items</label>
        <Show when={this.visible} fallback={<p>Hidden</p>}>
          <For each={this.props.items} keyFn={(item) => item.id} fallback={<p>Empty</p>}>
            {(item) => <div>{item.label}</div>}
          </For>
        </Show>
        <Show when={this.showOverlay}>
          <Portal target="body">
            <div class="floating-banner">Mounted directly into document.body with Context intact</div>
          </Portal>
        </Show>
      </ErrorBoundary>
    );
  }
}`,
        },
        demoId: 'core-primitives',
      },
      {
        id: 'ssr-hydration',
        heading: 'SSR, Hydration & Single-Port Hosting',
        paragraphs: [
          'Call `app.renderToString({ ssrState })` on Node 24 to emit XSS-escaped HTML with deterministic `createId()` sequences and hydrated `ssrSignal()` / `getSsrState()` state, then attach interactivity on the client via `app.mount("#app", { hydrate: true })`.',
          'Mount `WebAppModule.forRoot({ mode: "spa", root })` or `WebAppModule.forRootAsync(...)` in `@nulweld/server` to serve hashed assets and SPA/SSR pages on a single port alongside your API routes.',
        ],
        code: {
          title: 'lifecycle-and-ssr.tsx',
          language: 'tsx',
          source: `import { Component, ssrSignal, createApp, getSsrState } from '@nulweld/web';

@Component()
export class OrdersView extends Component<{ tenant: string }> {
  private readonly orders = ssrSignal<string[]>('orders', []);

  onChanges(changes: Record<string, { currentValue: unknown }>) {
    if (changes.tenant) console.debug('Tenant changed:', changes.tenant.currentValue);
  }
  onInit() { /* runs once on both SSR and client */ }
  afterViewInit() { /* DOM and refs are mounted/hydrated */ }
  onDestroy() { /* cleanup timers or subscriptions */ }

  render() {
    return <section data-tenant={this.props.tenant}>{this.orders.value.length} orders</section>;
  }
}

if (typeof document !== 'undefined') {
  createApp(() => <OrdersView tenant="acme" />)
    .mount('#app', { hydrate: Boolean(getSsrState(undefined)) });
}`,
        },
      },
    ],
  },

  // =========================================================================
  // 3. Frontend DI, Context & Microkernel Plugins (NEW!)
  // =========================================================================
  {
    slug: 'frontend-di-plugins',
    category: 'Frontend',
    title: 'Frontend DI, Context & Custom Plugins',
    summary:
      'Share reactive @Injectable() stores across components via unified inject(), scope subtree values with createContext()/getContext(), and package reusable capabilities as microkernel plugins.',
    icon: 'layers',
    badge: '@nulweld/web DI',
    sections: [
      {
        id: 'injectable-stores',
        heading: 'Unified inject(), @Injectable() Stores & createToken()',
        paragraphs: [
          '`@nulweld/web` and `@nulweld/server` share the exact same synchronous DI stack (`Symbol.for("nulweld.di.injectorStack")`). Mark any frontend store class with `@Injectable()` to use lazy singletons, or bind custom configuration values using `createToken<T>()` + `app.provide()`.',
          'Inside Class Components, resolve dependencies cleanly via field initializers (`private readonly store = inject(CartStore)`) or `@Inject(CartStore)` decorators. Optional dependencies never crash when you pass `{ optional: true, defaultValue }`.',
        ],
        code: {
          title: 'stores/cart.store.tsx',
          language: 'tsx',
          source: `import {
  Component, Injectable, Inject, Signal, Computed, createToken, inject, createApp,
} from '@nulweld/web';

export const CURRENCY_TOKEN = createToken<string>('app.currency');

@Injectable()
export class CartStore {
  private readonly currency = inject(CURRENCY_TOKEN, { optional: true, defaultValue: 'EUR' });
  @Signal() items: Array<{ sku: string; price: number }> = [];

  @Computed()
  get totalFormatted(): string {
    const sum = this.items.reduce((acc, item) => acc + item.price, 0);
    return \`\${sum.toFixed(2)} \${this.currency}\`;
  }

  add(sku: string, price: number) {
    this.items = [...this.items, { sku, price }];
  }
}

@Component()
export class CartBadge extends Component {
  @Inject(CartStore) private readonly cart!: CartStore;

  render() {
    return <span>{this.cart.items.length} items · {this.cart.totalFormatted}</span>;
  }
}

createApp(CartBadge).provide(CURRENCY_TOKEN, 'USD').mount('#app');`,
        },
        demoId: 'frontend-di',
      },
      {
        id: 'context-providers',
        heading: 'Scoped Subtrees with createContext() & getContext()',
        paragraphs: [
          'When state should be scoped to a specific component subtree (such as `FieldContext` inside `NcField`, or a nested wizard/tenant density setting) instead of the global app container, use `createContext(defaultValue)` and `<Ctx.Provider value={...}>`.',
          'Descendant components read the nearest ancestor value via `getContext(Ctx)` — or even `inject(Ctx)` since `inject()` resolves both DI tokens and Context objects uniformly.',
        ],
        code: {
          title: 'density-context.tsx',
          language: 'tsx',
          source: `import { createContext, getContext, Component } from '@nulweld/web';

export const DensityContext = createContext<'comfortable' | 'compact'>('comfortable');

@Component()
class ToolbarItem extends Component {
  render() {
    const density = getContext(DensityContext);
    return <span class={\`toolbar-item--\${density}\`}>Density: {density}</span>;
  }
}

export function CompactPanel() {
  return (
    <DensityContext.Provider value="compact">
      <ToolbarItem />
    </DensityContext.Provider>
  );
}`,
        },
      },
      {
        id: 'custom-plugins',
        heading: 'Authoring Microkernel Plugins & UI Services',
        paragraphs: [
          'A Nulweld plugin is a plain object `{ name, version?, styles?, install(app, options) }` passed to `app.use(plugin, options)`. Stylesheets declared in `styles` are adopted idempotently, and any function returned from `install()` automatically runs as teardown during `app.unmount()`.',
          'Use `runInInjectionContext(resolver, fn)` whenever you need to run helper factories outside a component render pass.',
        ],
        code: {
          title: 'plugins/analytics.plugin.ts',
          language: 'ts',
          source: `import { createToken, type ResolvePlugin } from '@nulweld/web';

export interface AnalyticsService {
  track(event: string, payload?: Record<string, unknown>): void;
}

export const ANALYTICS_TOKEN = createToken<AnalyticsService>('app.analytics');

export function createAnalyticsPlugin(opts: { endpoint: string }): ResolvePlugin {
  return {
    name: 'my-app-analytics',
    version: '1.0.0',
    install(app) {
      const queue: unknown[] = [];
      const timer = setInterval(() => { queue.length = 0; }, 10_000);

      app.provide(ANALYTICS_TOKEN, {
        track(event, payload) {
          queue.push({ event, payload, at: Date.now(), endpoint: opts.endpoint });
        },
      });

      // Automatically invoked on app.unmount()
      return () => clearInterval(timer);
    },
  };
}`,
        },
      },
    ],
  },

  // =========================================================================
  // 4. Router, i18n & Typed HTTP RPC
  // =========================================================================
  {
    slug: 'router-i18n-http',
    category: 'Frontend',
    title: 'Router Guards, i18n & Typed HTTP RPC',
    summary:
      'Build multi-page SPAs with nested layouts, frontend beforeEnter navigation guards, abortable loaders, reactive native Intl localization, HTTP interceptors, and end-to-end typed RPC.',
    icon: 'globe',
    badge: '@nulweld/router · i18n · http',
    sections: [
      {
        id: 'spa-router',
        heading: 'Nested Layouts, Route Guards (beforeEnter) & Abortable Loaders',
        paragraphs: [
          '`@nulweld/router` supports `history`, `hash`, and SSR `memory` modes. Routes can nest `children` inside shared `layout` wrappers, lazy-load ES Modules via `load: () => import(...)`, merge `meta` objects from parent to child, and attach abortable `loader({ params, signal })` functions that automatically cancel superseded navigations.',
          'Protect client routes with synchronous or async `beforeEnter(to, from)` guards: return `true`/`undefined` to allow, `false` to cancel navigation, or a path string (e.g. `"/login"`) to redirect cleanly.',
        ],
        code: {
          title: 'router.ts',
          language: 'ts',
          source: `import { createRouter } from '@nulweld/router';
import { authStore } from './stores/auth.ts';
import { AppShellLayout } from './layouts/app-shell.tsx';

const requireAuth = (to: { fullPath: string }) => {
  if (!authStore.isAuthenticated.peek()) {
    return \`/login?next=\${encodeURIComponent(to.fullPath)}\`;
  }
  return true;
};

export const router = createRouter({
  mode: 'history',
  routes: [
    { path: '/login', load: () => import('./pages/login.tsx') },
    {
      path: '/workspace',
      layout: AppShellLayout,
      beforeEnter: requireAuth,
      meta: { section: 'workspace' },
      children: [
        { path: '', load: () => import('./pages/dashboard.tsx') },
        {
          path: 'projects/:id',
          meta: { requiresAdmin: true },
          beforeEnter: (to) => (authStore.hasRole('ADMIN') ? true : '/workspace'),
          loader: async ({ params, signal }) => {
            const res = await fetch(\`/api/projects/\${params.id}\`, { signal });
            if (!res.ok) throw new Error(\`HTTP \${res.status}\`);
            return res.json();
          },
          load: () => import('./pages/project-detail.tsx'),
        },
      ],
    },
  ],
});`,
        },
        apiTable: [
          { api: 'beforeEnter(to, from)', signature: 'boolean | string | void | Promise<...>', notes: 'Runs parent-to-child; false cancels navigation, string redirects.' },
          { api: 'loader({ params, query, signal })', signature: 'Promise<T>', notes: 'Auto-aborted via AbortSignal if a newer navigation supersedes it; exposes route.data/loading/error.' },
          { api: 'layout + children', signature: 'Nested shell composition', notes: 'Wraps matched child components inside persistent parent layouts.' },
          { api: '<Link to activeClass exact>', signature: 'Accessible SPA anchor', notes: 'Sets aria-current="page" when active; preserves Ctrl/Cmd/middle-click.' },
        ],
      },
      {
        id: 'reactive-i18n',
        heading: 'Zero-Bundle Reactive i18n',
        paragraphs: [
          '`@nulweld/i18n` stores the active locale in a Signal and delegates date, number, and currency formatting to the platform `Intl` API — zero moment.js or locale data bloat.',
        ],
        code: {
          title: 'i18n-example.tsx',
          language: 'tsx',
          source: `import { inject } from '@nulweld/web';
import { I18N_TOKEN } from '@nulweld/i18n';

function PriceSummary({ amount }: { amount: number }) {
  const { t, formatCurrency, formatDate } = inject(I18N_TOKEN);
  return (
    <div>
      <p>{t('CHECKOUT.TOTAL')}: {formatCurrency(amount, 'EUR')}</p>
      <small>{formatDate(new Date(), { dateStyle: 'medium' })}</small>
    </div>
  );
}`,
        },
        demoId: 'i18n-intl',
      },
      {
        id: 'typed-http',
        heading: 'HTTP Interceptors, HttpError & Typed Full-Stack RPC',
        paragraphs: [
          '`createHttpClient()` wraps native browser `fetch` with `AbortController` timeouts, `onRequest` auth header injection, `onError` telemetry hooks, and structured `HttpError` instances that automatically extract RFC 9457 `detail`/`title` messages.',
          '`createTypedClient<AppRoutes>()` layers a zero-dep RPC proxy on top supporting explicit route maps, live `@nulweld/server` `getRouteManifest()` introspection, or zero-config `import type { AppRoutes }` contracts.',
        ],
        code: {
          title: 'api-client.ts',
          language: 'ts',
          source: `import { createHttpClient, createTypedClient, HttpError } from '@nulweld/http';
import type { CreateOrderDto } from '@workspace/erp-shared';

export const http = createHttpClient({
  baseUrl: '/api',
  timeoutMs: 10_000,
  onRequest(config) {
    const token = sessionStorage.getItem('jwt');
    if (token) config.headers['Authorization'] = \`Bearer \${token}\`;
  },
  onError(err, config) {
    console.warn(\`[HTTP \${err.status}] \${config.method} \${err.url}\`, err.message);
  },
});

export const api = createTypedClient({
  client: http,
  routes: {
    orders: {
      list: 'GET /orders',
      getOne: 'GET /orders/:id',
      create: { method: 'POST', path: '/orders', body: {} as CreateOrderDto },
    },
  },
});

try {
  const order = await api.orders.getOne({ params: { id: 'ord_42' }, query: { expand: 'items' } });
  console.log(order);
} catch (err) {
  if (err instanceof HttpError && err.status === 401) {
    // Redirect to login or refresh session
  }
}`,
        },
      },
    ],
  },

  // =========================================================================
  // 5. UI Design System & 38 Components (NEW!)
  // =========================================================================
  {
    slug: 'ui-design-system',
    category: 'Frontend',
    title: 'Nulweld Components (Nc*) & Fluent Tokens',
    summary:
      'Use all 38 zero-dependency Nulweld Components (Nc*), Signal prop unwrapping, FieldContext form wiring, and 775 Light/Dark CSS custom properties.',
    icon: 'palette',
    badge: '@nulweld/components · styles',
    playgroundTab: 'tokens',
    sections: [
      {
        id: 'component-families',
        heading: '38 Zero-Dependency Nulweld Components (Nc*)',
        paragraphs: [
          '`@nulweld/components` ships the complete **Nulweld Components** library — 38 Fluent `Nc*` components covering Layout & Navigation (`NcNavbar`, `NcLayout`, `NcTabs`, `NcAccordion`, `NcMenu`, `NcBreadcrumb`, `NcStepper`, `NcDivider`), Form Controls (`NcButton`, `NcField`, `NcInput`, `NcSelect`, `NcAutocomplete`, `NcDatepicker`, `NcCheckbox`, `NcToggle`, `NcRadioGroup`, `NcSlider`, `NcFileUpload`), Data & Performance (`NcCard`, `NcTable`, `NcPaginator`, `NcTree`, `NcVirtualScroll`, `NcInfiniteScroll`, `NcIcon`, `NcAvatar`), Feedback (`NcAlert`, `NcBadge`, `NcChip`, `NcSpinner`, `NcProgressBar`, `NcSkeleton`, `NcEmptyState`), and Overlays (`NcDialogHost`, `NcDrawer`, `NcPopover`, `NcToastHost`, `NcTooltip`) — all built directly on the same 775 Fluent Light/Dark design tokens.',
          'Every component is browser-safe, SSR-safe (`renderToString` works in Node 24 without a DOM), unwraps reactive `Signal` props directly, and generates hydration-deterministic ARIA IDs via `createId()`.',
        ],
        apiTable: [
          { api: 'NcDrawer', signature: 'placement: right|left|top|bottom, size: sm|md|lg|full', notes: 'Native <dialog> top-layer slide-over panel with focus trap, Escape & backdrop close.' },
          { api: 'NcBreadcrumb', signature: 'items, separator, maxItems, onNavigate', notes: 'Semantic <nav><ol> trail with URL sanitization, collapse ellipsis & aria-current="page".' },
          { api: 'NcPopover', signature: 'trigger, title, content, placement, triggerMode', notes: 'Interactive anchored card with click/hover trigger, fixed-overlay escape & render-prop close().' },
          { api: 'NcSkeleton', signature: 'variant: text|circle|rect|card, lines, loading', notes: 'Reduced-motion-aware shimmer placeholders with loading={false} content passthrough.' },
          { api: 'NcAvatar / NcAvatarGroup', signature: 'name, src, size, shape, status, presence, max', notes: 'Auto-initials derivation, broken-image fallback, presence indicator & +N overflow stack.' },
          { api: 'NcStepper', signature: 'steps, activeStep, orientation, clickable, linear', notes: 'Horizontal/vertical multi-step progress & wizard with keyboard navigation & error state.' },
          { api: 'NcDivider', signature: 'orientation, variant, label, labelAlign, spacing', notes: 'Horizontal or vertical solid/dashed/dotted separator with role="separator".' },
          { api: 'NcEmptyState', signature: 'icon, title, description, status, compact, actions', notes: 'Structured zero-data / empty-search panel with semantic icon ring and CTA slot.' },
        ],
      },
      {
        id: 'forms-and-tokens',
        heading: 'FieldContext Forms, CSS @layer Cascade & Theme Switching',
        paragraphs: [
          'Wrap any input, select, autocomplete, or datepicker in `<NcField label="..." required error={...}>` and `FieldContext` automatically wires `aria-labelledby`, `aria-describedby`, and `aria-invalid` with zero manual ID plumbing.',
          'All `@nulweld/styles` rules live inside `@layer nc.reset, nc.tokens, nc.base, nc.components;`, so unlayered app `.scss` overrides them cleanly without `!important`. Reference `var(--...)` tokens from `tokens.css` so Light (`.nc-theme-default`) and Dark (`.nc-theme-dark`) modes stay 100% consistent.',
        ],
        code: {
          title: 'profile-drawer.tsx',
          language: 'tsx',
          source: `import { Component, Signal, inject } from '@nulweld/web';
import {
  NcButton, NcField, NcInput, NcDrawer, NcAvatar, NcDivider, THEME_TOKEN,
} from '@nulweld/components';

@Component()
export class ProfileDrawer extends Component {
  private readonly theme = inject(THEME_TOKEN);
  @Signal() open: boolean = false;
  @Signal() displayName: string = 'Ada Lovelace';

  render() {
    return (
      <>
        <NcButton variant="outline" onClick={() => { this.open = true; }}>
          <NcAvatar name={this.displayName} size="xs" presence="online" />
          <span>Edit Profile</span>
        </NcButton>

        <NcDrawer
          open={this.open}
          title="Profile Settings"
          onClose={() => { this.open = false; }}
        >
          <NcField label="Display Name" required>
            <NcInput value={this.displayName} onInput={(e: any) => { this.displayName = e.target.value; }} />
          </NcField>
          <NcDivider label="Appearance" spacing="md" />
          <NcButton size="sm" variant="outline" onClick={() => this.theme.toggleTheme()}>
            Current theme: {this.theme.theme.value}
          </NcButton>
        </NcDrawer>
      </>
    );
  }
}`,
        },
      },
    ],
  },

  // =========================================================================
  // 6. Isomorphic Schema & DTO Validation
  // =========================================================================
  {
    slug: 'schema-validation',
    category: 'Full-Stack',
    title: 'Isomorphic Schema & DTO Validation',
    summary:
      'Validate payloads once across browser forms and Node 24 HTTP controllers using fluent s.* schemas or class-validator DTO decorators with Standard Schema v1 and JSON Schema export.',
    icon: 'shield',
    badge: '@nulweld/schema',
    playgroundTab: 'schema',
    sections: [
      {
        id: 'dto-decorators',
        heading: 'Class-Validator & Class-Transformer DTOs',
        paragraphs: [
          'Author a single TypeScript DTO class inside `libs/` with `@Trim`, `@IsString`, `@MinLength`, `@IsEmail`, `@IsEnum`, `@ToNumber`, `@Default`, `@ValidateNested`, `@Type`, `@Expose`, and `@Exclude`. Use `plainToInstance()`, `validate()`, and `instanceToPlain()` identically in browser TSX forms and `@nulweld/server` controllers.',
          'Prototype-polluting keys (`__proto__`, `constructor`, `prototype`) are stripped/rejected automatically across all modes (`strip`, `strict`, `passthrough`).',
        ],
        code: {
          title: 'libs/shared/release.dto.ts',
          language: 'ts',
          source: `import {
  IsString, MinLength, IsEmail, IsEnum, ToNumber, IsInt, Min, Max, Trim,
  ValidateNested, Type, Exclude, plainToInstance, instanceToPlain, validate, classToSchema,
} from '@nulweld/schema';

export class MetadataDto {
  @Trim() @IsString() @MinLength(2)
  region!: string;
}

export class ReleaseDto {
  @Trim() @IsString() @MinLength(3)
  service!: string;

  @Trim() @IsEmail()
  ownerEmail!: string;

  @IsEnum(['staging', 'canary', 'production'] as const)
  channel: 'staging' | 'canary' | 'production' = 'staging';

  @ToNumber() @IsInt() @Min(1) @Max(64)
  replicas: number = 2;

  @ValidateNested() @Type(() => MetadataDto)
  meta?: MetadataDto;

  @Exclude()
  internalSecret?: string;
}

const dto = plainToInstance(ReleaseDto, payload);
const errors = await validate(dto);
const safeWireJson = instanceToPlain(dto); // omits internalSecret
const jsonSchema = classToSchema(ReleaseDto).toJsonSchema();`,
        },
        demoId: 'schema-dto',
      },
      {
        id: 'fluent-schemas',
        heading: 'Fluent s.* Builders, Refinements & Standard Schema v1',
        paragraphs: [
          'Every fluent schema (`s.object`, `s.string`, `s.coerce.number`, `s.discriminatedUnion`, `.refine()`, `.superRefine()`, `.pipe()`) implements **Standard Schema v1** (`~standard`) and exports Draft 2020-12 JSON Schema / OpenAPI 3.1 for DevTools Try-It-Out forms.',
        ],
        code: {
          title: 'config.schema.ts',
          language: 'ts',
          source: `import { s } from '@nulweld/schema';

export const WebhookEventSchema = s.discriminatedUnion('type', [
  s.object({ type: s.literal('deploy.started'), releaseId: s.string().uuid() }),
  s.object({ type: s.literal('deploy.failed'), releaseId: s.string().uuid(), reason: s.string().min(1) }),
]);

export const EnvSchema = s.object({
  NODE_ENV: s.enum(['development', 'test', 'production'] as const).default('development'),
  PORT: s.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_PATH: s.string().min(1).default('./data/app.sqlite'),
}).strict();

const parsed = EnvSchema.safeParse(process.env);`,
        },
      },
    ],
  },

  // =========================================================================
  // 7. Backend Server Kernel (DI, Modules, Controllers, Config & Lifecycle)
  // =========================================================================
  {
    slug: 'server-kernel',
    category: 'Full-Stack',
    title: 'Backend Server Kernel & DI Modules',
    summary:
      'NestJS-inspired Node 24 backend framework featuring strict DI encapsulation, provider scopes, RequestContext ALS, Radix+URLPattern routing, ConfigModule, 5-phase lifecycle, and WebAppModule SSR/SPA hosting.',
    icon: 'server',
    badge: '@nulweld/server',
    sections: [
      {
        id: 'di-encapsulation',
        heading: 'Strict DI Encapsulation, Scopes & RequestContext',
        paragraphs: [
          '`@nulweld/server` enforces strict module encapsulation at boot: a module can only inject providers declared in its own `providers`, exported by directly imported modules, or exported by `@Global()` modules — violations fail fast with `DiEncapsulationError`.',
          'Prefer `Scope.SINGLETON` providers combined with `inject(RequestContext)` (`AsyncLocalStorage` exposing `requestId`, `traceId`, `user`, `tenantId`, `signal`, `startTime`, `store`) to avoid `Scope.REQUEST` contagion. Use `forwardRef(() => Target)` for legitimate circular module/provider references.',
        ],
        code: {
          title: 'server/orders.module.ts',
          language: 'ts',
          source: `import {
  Module, Injectable, Scope, inject, RequestContext, ConfigModule, ConfigService,
} from '@nulweld/server';
import { s } from '@nulweld/schema';

const EnvSchema = s.object({
  PORT: s.coerce.number().int().default(3000),
  JWT_SECRET: s.string().min(32),
});

@Injectable({ scope: Scope.SINGLETON })
export class AuditContextService {
  private readonly reqCtx = inject(RequestContext);
  private readonly config = inject(ConfigService);

  snapshot() {
    return {
      requestId: this.reqCtx.requestId,
      tenantId: this.reqCtx.tenantId,
      actor: this.reqCtx.user?.id ?? 'anonymous',
      port: this.config.getOrThrow('PORT'),
    };
  }
}

@Module({
  imports: [ConfigModule.forRoot({ schema: EnvSchema, global: true })],
  providers: [AuditContextService],
  exports: [AuditContextService],
})
export class AuditModule {}`,
        },
      },
      {
        id: 'modules-controllers',
        heading: 'Controllers, Parameter Decorators & Zero-Compile Parity',
        paragraphs: [
          'Author endpoints using NestJS-style `@Controller`, `@Get`/`@Post`/`@Patch`/`@Delete`, `@Param`, `@Query`, `@Body`, `@Headers`, `@Req`, `@Ctx`, `@HttpCode`, `@Header`, and `@Version` decorators — OR use zero-compile `defineController()` + `route.get()`/`route.post()` with identical runtime metadata.',
          'The router combines a per-method Radix tree with `URLPattern` for regex constraints, automatic `404` / `405` + `Allow` headers, and automatic `HEAD -> GET` fallback.',
        ],
        code: {
          title: 'server/projects.controller.ts',
          language: 'ts',
          source: `import {
  Controller, Get, Post, Param, Query, Body, HttpCode, Header, Version,
  UseGuards, AuthGuard, RequirePermissions, UuidPipe, ParseIntPipe, DefaultValuePipe,
} from '@nulweld/server';
import { ReleaseDto } from '../shared/release.dto.ts';

@Controller('/api/releases')
@UseGuards(AuthGuard)
export class ReleasesController {
  @Get('/')
  @Version('1')
  list(@Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number) {
    return { items: [], limit };
  }

  @Get('/:id')
  getOne(@Param('id', UuidPipe) id: string) {
    return { id };
  }

  @Post('/')
  @HttpCode(201)
  @Header('X-Release-Queue', 'enabled')
  @RequirePermissions('releases.write')
  create(@Body(ReleaseDto) dto: ReleaseDto) {
    return { status: 'queued', release: dto };
  }
}`,
        },
      },
      {
        id: 'lifecycle-ssr-hosting',
        heading: '5-Phase Backend Lifecycle & WebAppModule (SPA / SSR)',
        paragraphs: [
          'Providers, controllers, modules, and gateways participate in a deterministic 5-phase lifecycle: `onModuleInit()` -> `onApplicationBootstrap()` -> traffic -> `beforeApplicationShutdown(signal)` -> `onModuleDestroy()` -> `onApplicationShutdown(signal)` (in reverse topological order).',
          'Mount `WebAppModule.forRoot()` or `WebAppModule.forRootAsync()` to serve hashed static assets together with SPA index fallback or DI-powered `.tsx` SSR on a single Node port without shadowing API routes.',
        ],
        code: {
          title: 'server/app.module.ts',
          language: 'ts',
          source: `import { createApp } from '@nulweld/web';
import {
  Module, WebAppModule, OnModuleInit, OnApplicationShutdown,
} from '@nulweld/server';
import { OrdersView } from '../web/orders.tsx';

@Module({
  imports: [
    WebAppModule.forRootAsync({
      inject: [OrdersService],
      useFactory: (orders: OrdersService) => ({
        mode: 'ssr',
        root: './dist',
        render: async (ctx) => {
          const state = { orders: await orders.list(), path: ctx.pathname };
          return { html: createApp(OrdersView).renderToString({ ssrState: state }), state };
        },
      }),
    }),
  ],
})
export class AppModule implements OnModuleInit, OnApplicationShutdown {
  onModuleInit() { /* warm caches or check connections before listening */ }
  onApplicationShutdown(signal?: string) { /* final teardown after in-flight drain */ }
}`,
        },
      },
    ],
  },

  // =========================================================================
  // 8. Backend Services, Providers & Scopes
  // =========================================================================
  {
    slug: 'backend-services-di',
    category: 'Full-Stack',
    title: 'Backend Services, Providers & Scopes',
    summary:
      'Complete guide to @nulweld/server services and dependency injection: @Injectable(), constructor DI vs inject(), Scope.SINGLETON / TRANSIENT / REQUEST, scope-contagion rules, RequestContext ALS, custom providers, ModuleRef, forwardRef(), and testing overrides.',
    icon: 'layers',
    badge: 'Services & DI',
    sections: [
      {
        id: 'authoring-services',
        heading: 'Authoring Services (@Injectable, Constructor DI, inject() & defineService)',
        paragraphs: [
          'Backend services encapsulate domain logic, repository coordination, external API calls, and shared business rules. Register any service class inside a module’s `providers` array and expose it to importing modules via `exports`.',
          '`@nulweld/server` supports **four interoperable injection styles** with zero `reflect-metadata`: TypeScript constructor parameter-type DI (lowered automatically by `@nulweld/server/register` and AOT builds), explicit `@Inject(TOKEN)` + `@Optional()` decorators, Angular-style synchronous `inject(Token, { optional?, defaultValue? })` in field initializers/constructors, and zero-compile `static inject = [...]` or `defineService()`.',
        ],
        code: {
          title: 'server/billing.service.ts',
          language: 'ts',
          source: `import {
  Injectable, Inject, Optional, Logger, ConfigService,
  createToken, defineService, inject,
} from '@nulweld/server';
import { getRepositoryToken, type Repository } from '@nulweld/orm';
import { InvoiceEntity } from './invoice.entity.ts';

export const STRIPE_KEY = createToken<string>('STRIPE_KEY');
export const TELEMETRY_CLIENT = createToken<{ track(ev: string): void }>('TELEMETRY_CLIENT');

// 1. Class service combining constructor DI, @Inject/@Optional, and inject()
@Injectable()
export class BillingService {
  private readonly logger = inject(Logger).child('BillingService');
  private readonly config = inject(ConfigService);

  constructor(
    @Inject(getRepositoryToken(InvoiceEntity))
    private readonly invoices: Repository<InvoiceEntity>,
    @Inject(STRIPE_KEY)
    private readonly stripeKey: string,
    @Optional() @Inject(TELEMETRY_CLIENT)
    private readonly telemetry?: { track(ev: string): void },
  ) {}

  async createInvoice(customerId: string, amountCents: number) {
    const invoice = await this.invoices.save({
      customerId,
      amountCents,
      currency: this.config.get('DEFAULT_CURRENCY') ?? 'EUR',
    });
    this.logger.info('Invoice created', { invoiceId: invoice.id, hasKey: Boolean(this.stripeKey) });
    this.telemetry?.track('invoice.created');
    return invoice;
  }
}

// 2. Zero-compile functional factory service via defineService()
export const ClockService = defineService({
  name: 'ClockService',
  setup() {
    return { nowIso: () => new Date().toISOString() };
  },
});`,
        },
      },
      {
        id: 'provider-scopes',
        heading: 'Provider Scopes: SINGLETON, TRANSIENT & REQUEST',
        paragraphs: [
          'Every provider in `@nulweld/server` has an explicit lifecycle scope configured via `@Injectable({ scope })`, `defineService({ scope, ... })`, or `{ provide, useClass/useFactory, scope }`.',
          '`Scope.SINGLETON` (the default) creates one shared instance per application container and participates in all 5 module lifecycle hooks. `Scope.TRANSIENT` constructs a brand-new instance on every injection or `moduleRef.resolve()` call. `Scope.REQUEST` creates **one isolated instance per incoming HTTP request**, cached inside Node’s `AsyncLocalStorage` (`RequestContext`) and garbage-collected automatically when the request completes.',
        ],
        apiTable: [
          {
            api: 'Scope.SINGLETON',
            signature: '@Injectable() (default)',
            notes: 'One instance per container; runs onModuleInit -> onApplicationShutdown; zero per-request allocation.',
          },
          {
            api: 'Scope.TRANSIENT',
            signature: '@Injectable({ scope: Scope.TRANSIENT })',
            notes: 'Fresh instance on every injection or await moduleRef.resolve(Token); never cached.',
          },
          {
            api: 'Scope.REQUEST',
            signature: '@Injectable({ scope: Scope.REQUEST })',
            notes: 'One instance per HTTP request stored in RequestContext ALS; deduplicates concurrent async resolves in the same request.',
          },
          {
            api: 'RequestContext (ALS)',
            signature: 'inject(RequestContext) inside SINGLETON',
            notes: 'Recommended anti-contagion alternative: O(1) per-request state inside stateless SINGLETON services.',
          },
        ],
        callout: {
          status: 'warning',
          title: 'Strict Request-Scope Contagion Protection',
          body: 'Injecting a `Scope.REQUEST` provider directly into a `Scope.SINGLETON` service or controller fails fast with `DI Scope Error` instead of silently leaking request state across users. From a `SINGLETON`, resolve per-request providers explicitly via `await this.moduleRef.resolve(MyRequestService)` (or use `RequestContext` ALS). A `Scope.REQUEST` provider or `@Injectable({ scope: Scope.REQUEST })` guard/interceptor/pipe can inject other `Scope.REQUEST` providers directly.',
        },
        code: {
          title: 'server/request-scope.service.ts',
          language: 'ts',
          source: `import {
  Injectable, Controller, Get, Scope, ModuleRef, RequestContext, inject,
} from '@nulweld/server';

// Fresh instance created on EVERY injection / resolve()
@Injectable({ scope: Scope.TRANSIENT })
export class CorrelationNonce {
  readonly id = crypto.randomUUID();
}

// One isolated instance per HTTP request (cached in AsyncLocalStorage)
@Injectable({ scope: Scope.REQUEST })
export class RequestAuditBuffer {
  private readonly reqCtx = inject(RequestContext);
  private readonly events: string[] = [];

  record(action: string) {
    this.events.push(\`[\${this.reqCtx.requestId}] \${action}\`);
  }

  flush() {
    return {
      requestId: this.reqCtx.requestId,
      tenantId: this.reqCtx.tenantId,
      events: [...this.events],
    };
  }
}

// Another REQUEST-scoped provider CAN directly inject RequestAuditBuffer
@Injectable({ scope: Scope.REQUEST })
export class RequestCheckoutUnit {
  constructor(private readonly audit: RequestAuditBuffer) {}

  step(name: string) {
    this.audit.record(name);
    return this.audit.flush();
  }
}

// SINGLETON controller resolves REQUEST / TRANSIENT providers cleanly via ModuleRef
@Controller('/api/checkout')
export class CheckoutController {
  constructor(private readonly moduleRef: ModuleRef) {}

  @Get('/trace')
  async trace() {
    const n1 = await this.moduleRef.resolve(CorrelationNonce);
    const n2 = await this.moduleRef.resolve(CorrelationNonce); // n1.id !== n2.id

    // Both resolves within the same HTTP request return the EXACT same RequestAuditBuffer!
    const unit = await this.moduleRef.resolve(RequestCheckoutUnit);
    const audit = await this.moduleRef.resolve(RequestAuditBuffer);
    audit.record('controller.enter');

    return {
      transientDistinct: n1.id !== n2.id,
      audit: unit.step('unit.complete'),
    };
  }
}`,
        },
      },
      {
        id: 'request-context-als',
        heading: 'Anti-Contagion Per-Request State with RequestContext (ALS)',
        paragraphs: [
          'In high-throughput APIs, keeping services `Scope.SINGLETON` and injecting the globally provided `RequestContext` avoids creating a fresh DI subgraph on every request. `RequestContext` wraps Node’s built-in `AsyncLocalStorage`, so every awaited database query, `EventBus` listener, and `Logger` call inside the same request automatically sees the exact same request metadata.',
        ],
        apiTable: [
          {
            api: 'reqCtx.requestId / traceId',
            signature: 'readonly string | undefined',
            notes: 'Propagated from X-Request-Id (or generated UUID) and automatically attached to logs & RFC 9457 errors.',
          },
          {
            api: 'reqCtx.user / tenantId',
            signature: 'getter / setter',
            notes: 'Populated by AuthGuard or custom tenant guards; read safely anywhere downstream.',
          },
          {
            api: 'reqCtx.signal',
            signature: 'readonly AbortSignal | undefined',
            notes: 'Aborts automatically if the client disconnects — forward straight into downstream fetch() or SQL calls.',
          },
          {
            api: 'reqCtx.get(k) / set(k, v)',
            signature: '(key: any, value?: any)',
            notes: 'Per-request scratchpad Map (reqCtx.store) for caching decoded headers, flags, or request-local state.',
          },
        ],
        code: {
          title: 'server/tenant-context.service.ts',
          language: 'ts',
          source: `import { Injectable, RequestContext, Logger, inject } from '@nulweld/server';

const FEATURE_FLAGS_KEY = Symbol('request.featureFlags');

@Injectable() // Scope.SINGLETON — zero per-request allocation!
export class UpstreamProxyService {
  private readonly reqCtx = inject(RequestContext);
  private readonly logger = inject(Logger).child('UpstreamProxy');

  setFlags(flags: Set<string>) {
    this.reqCtx.set(FEATURE_FLAGS_KEY, flags);
  }

  async fetchProfile(endpoint: string) {
    const flags = this.reqCtx.get<Set<string>>(FEATURE_FLAGS_KEY);
    this.logger.info('Calling upstream', {
      tenantId: this.reqCtx.tenantId,
      actor: this.reqCtx.user?.id,
      betaEnabled: Boolean(flags?.has('beta')),
    });

    // Forward per-request AbortSignal so client disconnects cancel upstream I/O
    const res = await fetch(endpoint, {
      signal: this.reqCtx.signal,
      headers: { 'X-Request-Id': this.reqCtx.requestId ?? '' },
    });
    return res.json();
  }
}`,
        },
      },
      {
        id: 'custom-providers',
        heading: 'Custom Providers, Tokens & Dynamic Modules (forRoot / forRootAsync)',
        paragraphs: [
          'When wiring interfaces, configuration objects, async SDK clients, or swappable implementations, register custom providers behind a typed `createToken<T>()` Symbol. Modules stay strictly encapsulated: only tokens listed in `exports` (or declared in a `@Global()` module) are visible to consumers.',
        ],
        apiTable: [
          {
            api: 'Class shorthand',
            signature: 'providers: [OrdersService]',
            notes: 'Registers class under its own constructor token using its @Injectable({ scope }) metadata.',
          },
          {
            api: 'ClassProvider',
            signature: '{ provide: TOKEN, useClass: Impl, scope? }',
            notes: 'Binds an implementation class behind an abstract class or Symbol token; supports per-registration scope override.',
          },
          {
            api: 'ValueProvider',
            signature: '{ provide: TOKEN, useValue: value }',
            notes: 'Injects a static configuration object, constant, or pre-built mock instance.',
          },
          {
            api: 'FactoryProvider',
            signature: '{ provide: TOKEN, inject?, useFactory, scope? }',
            notes: 'Supports sync or async factories, { token, optional: true } deps, and synchronous inject() inside useFactory.',
          },
          {
            api: 'ExistingProvider',
            signature: '{ provide: ALIAS, useExisting: TARGET }',
            notes: 'Zero-overhead alias pointing to another visible provider token (cycle-checked at boot).',
          },
        ],
        code: {
          title: 'server/mailer.module.ts',
          language: 'ts',
          source: `import {
  Module, Injectable, Inject, ConfigService, Scope, createToken,
  type DynamicModule,
} from '@nulweld/server';

export interface MailerConfig { from: string; apiKey: string; }
export const MAILER_CONFIG = createToken<MailerConfig>('MAILER_CONFIG');
export const MAILER_TRANSPORT = createToken<{ send(to: string, body: string): Promise<void> }>('MAILER_TRANSPORT');
export const AUDIT_HOOK = createToken<(msg: string) => void>('AUDIT_HOOK');
export const PRIMARY_MAILER = createToken<MailerService>('PRIMARY_MAILER');

@Injectable()
export class MailerService {
  constructor(
    @Inject(MAILER_CONFIG) private readonly cfg: MailerConfig,
    @Inject(MAILER_TRANSPORT) private readonly transport: { send(to: string, body: string): Promise<void> },
  ) {}

  sendWelcome(email: string) {
    return this.transport.send(email, \`Welcome from \${this.cfg.from}\`);
  }
}

@Module({})
export class MailerModule {
  static forRootAsync(opts: {
    imports?: any[];
    inject?: any[];
    useFactory: (...args: any[]) => MailerConfig | Promise<MailerConfig>;
    global?: boolean;
  }): DynamicModule {
    return {
      module: MailerModule,
      global: opts.global,
      imports: opts.imports ?? [],
      providers: [
        { provide: MAILER_CONFIG, inject: opts.inject ?? [], useFactory: opts.useFactory },
        {
          provide: MAILER_TRANSPORT,
          scope: Scope.SINGLETON,
          inject: [MAILER_CONFIG, { token: AUDIT_HOOK, optional: true }],
          useFactory: async (cfg: MailerConfig, audit?: (msg: string) => void) => ({
            async send(to: string, body: string) {
              audit?.(\`mail:\${cfg.from}->\${to}:\${body.length}b\`);
            },
          }),
        },
        MailerService,
        { provide: PRIMARY_MAILER, useExisting: MailerService },
      ],
      // MAILER_CONFIG stays private to MailerModule!
      exports: [MailerService, PRIMARY_MAILER],
    };
  }
}`,
        },
      },
      {
        id: 'module-ref-cycles-testing',
        heading: 'ModuleRef, forwardRef() Circular Dependencies & Testing Overrides',
        paragraphs: [
          'Use `ModuleRef` for dynamic runtime lookups: `moduleRef.get(Token, { strict?, optional? })` retrieves an already-initialized singleton synchronously (strictly respecting module encapsulation by default), whereas `await moduleRef.resolve(Token)` handles `Scope.REQUEST`, `Scope.TRANSIENT`, and async `useFactory` providers.',
          'Break intentional circular references between two services (or two modules) with `forwardRef(() => Target)` — non-deferred cycles fail fast at boot with `CircularDependencyError`. In tests, swap any real service or token cleanly using `createTestingModule().overrideProvider(Token).useValue/useClass/useFactory(...)` without opening TCP ports.',
        ],
        code: {
          title: 'server/services-advanced.test.ts',
          language: 'ts',
          source: `import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Injectable, Inject, forwardRef, Scope, ModuleRef } from '@nulweld/server';
import { createTestingModule } from '@nulweld/server/testing';

// 1. Breaking a mutual circular dependency with forwardRef()
@Injectable()
export class AccountsService {
  constructor(@Inject(forwardRef(() => BillingLedgerService)) private readonly ledger: BillingLedgerService) {}
  tier(id: string) { return id.startsWith('ent_') ? 'enterprise' : 'standard'; }
  balance(id: string) { return this.ledger.computeFor(id); }
}

@Injectable()
export class BillingLedgerService {
  constructor(@Inject(forwardRef(() => AccountsService)) private readonly accounts: AccountsService) {}
  computeFor(id: string) { return this.accounts.tier(id) === 'enterprise' ? 5000 : 100; }
}

// 2. Socketless provider override & REQUEST-scope verification in node:test
@Injectable({ scope: Scope.REQUEST })
export class RequestTag {
  readonly id = crypto.randomUUID();
}

describe('Backend Services & Scopes', () => {
  it('resolves forwardRef cycles and overrides providers cleanly', async () => {
    await using mod = await createTestingModule({
      providers: [AccountsService, BillingLedgerService, RequestTag],
    })
      .overrideProvider(BillingLedgerService)
      .useValue({ computeFor: () => 9999 })
      .compile();

    assert.equal(mod.get(AccountsService).balance('ent_1'), 9999);

    const ref = mod.get(ModuleRef);
    const t1 = await ref.resolve(RequestTag);
    assert.ok(t1.id.length > 0);
  });
});`,
        },
      },
    ],
  },

  // =========================================================================
  // 9. Middleware, Custom Guards, Interceptors, Pipes & Exception Filters
  // =========================================================================
  {
    slug: 'middleware-guards-pipeline',
    category: 'Full-Stack',
    title: 'Middleware, Custom Guards, Pipes & Filters',
    summary:
      'Master the complete 7-stage @nulweld/server request pipeline: global & module middleware, custom CanActivate guards with @SetMetadata & DI, async onion interceptors, built-in/custom pipes, and RFC 9457 exception filters.',
    icon: 'shield',
    badge: 'Request Pipeline',
    playgroundTab: 'pipeline',
    sections: [
      {
        id: 'pipeline-overview',
        heading: 'The 7-Stage Request Execution Pipeline',
        paragraphs: [
          'Every incoming HTTP request (live socket OR socketless `app.fetch()`) flows through a deterministic 7-stage pipeline: `1. RequestContext (ALS)` -> `2. Middleware` -> `3. Route Match (404/405)` -> `4. Guards (global -> controller -> route)` -> `5. Interceptors (before)` -> `6. Pipes & Schema Validation` -> `7. Handler -> Interceptors (after)`.',
          'Any thrown error in stages 2–7 routes cleanly through Exception Filters (`route -> controller -> global -> DefaultExceptionFilter`) and serializes as **RFC 9457 `application/problem+json`** with `requestId` and `instance`.',
        ],
        demoId: 'pipeline-simulator',
      },
      {
        id: 'middleware',
        heading: 'Global & Module-Scoped Middleware',
        paragraphs: [
          'Middleware uses pure async `(ctx: ExecutionContext, next: () => Promise<any>)` signatures and supports `path` and `exclude` patterns (strings, wildcards, RegExp, or arrays). Register middleware globally via `app.use(fn, opts)` or scope it inside `@Module({ middleware: [...] })` / `defineModule({ middleware })`.',
        ],
        code: {
          title: 'server/timing.middleware.ts',
          language: 'ts',
          source: `import { Module, createServer, type ExecutionContext } from '@nulweld/server';

export async function responseTimeMiddleware(ctx: ExecutionContext, next: () => Promise<unknown>) {
  const start = performance.now();
  const res = await next();
  ctx.setHeader('X-Response-Time', \`\${(performance.now() - start).toFixed(1)}ms\`);
  ctx.setHeader('X-Request-Id', ctx.requestId);
  return res;
}

// 1. Global registration with path/exclude filtering:
const server = await createServer(AppModule, { autoInit: false });
server.use(responseTimeMiddleware, { path: '/api/*', exclude: ['/api/health/*'] });

// 2. Or module-scoped middleware declared directly in @Module:
@Module({
  middleware: [
    { use: responseTimeMiddleware, path: '/api/orders/*', exclude: ['/api/orders/public'] },
  ],
  controllers: [OrdersController],
})
export class OrdersModule {}`,
        },
      },
      {
        id: 'custom-guards',
        heading: 'Custom Guards (CanActivate), @SetMetadata & RBAC',
        paragraphs: [
          'Guards decide whether a request may reach the route handler. Return `true` to allow, `false` to auto-throw `403 ForbiddenException`, or throw a specific `HttpException` (such as `401 UnauthorizedException`).',
          'Combine `@Injectable()` class guards (with full DI access via `inject()`), `@SetMetadata(key, value)` + `ctx.getMetadata(key)` for declarative custom policies (tenant isolation, API keys, feature flags, ownership checks), and built-in `AuthGuard` + `@Public()` / `@RequireRoles()` / `@RequirePermissions()` / `@RequireAnyPermission()`. Attach guards via `app.useGlobalGuards(...)`, controller `@UseGuards(...)`, or route-level `@UseGuards(...)`.',
        ],
        code: {
          title: 'server/custom-guards.ts',
          language: 'ts',
          source: `import {
  Injectable, Controller, Get, Post, UseGuards, SetMetadata, Public,
  AuthGuard, RequirePermissions, ForbiddenException, UnauthorizedException,
  inject, ConfigService, type CanActivate, type ExecutionContext,
} from '@nulweld/server';

// 1. Custom metadata decorator + DI-enabled Feature Flag Guard
export const RequireFeature = (flag: string) => SetMetadata('featureFlag', flag);

@Injectable()
export class FeatureFlagGuard implements CanActivate {
  private readonly config = inject(ConfigService);

  canActivate(ctx: ExecutionContext): boolean {
    const requiredFlag = ctx.getMetadata<string>('featureFlag');
    if (!requiredFlag) return true;
    if (this.config.get(\`FEATURE_\${requiredFlag.toUpperCase()}\`) !== 'true') {
      throw new ForbiddenException(\`Feature "\${requiredFlag}" is disabled for this environment\`);
    }
    return true;
  }
}

// 2. Custom Tenant Header Guard (populates ctx.tenantId for ORM tenant scopes!)
@Injectable()
export class TenantHeaderGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const tenantId = ctx.getHeader('x-tenant-id')?.trim();
    if (!tenantId) throw new ForbiddenException('Missing required X-Tenant-Id header');
    ctx.tenantId = tenantId;
    return true;
  }
}

// 3. Lightweight functional API-Key guard
export const apiKeyGuard = (ctx: ExecutionContext) => {
  if (ctx.getHeader('x-api-key') !== process.env.WEBHOOK_API_KEY) {
    throw new UnauthorizedException('Invalid X-Api-Key');
  }
  return true;
};

@Controller('/api/billing')
@UseGuards(AuthGuard, TenantHeaderGuard, FeatureFlagGuard)
export class BillingController {
  @Get('/status')
  @Public() // bypasses AuthGuard while keeping route explicit
  status() { return { ok: true }; }

  @Post('/charge')
  @RequirePermissions('billing.write')
  @RequireFeature('instant_billing')
  charge() { return { charged: true }; }
}`,
        },
        callout: {
          status: 'info',
          title: 'Guard Execution Order',
          body: 'Guards execute strictly in `global -> controller -> route` order. If any guard returns `false` or throws, downstream guards, interceptors, pipes, and the handler never execute.',
        },
      },
      {
        id: 'interceptors-pipes',
        heading: 'Async Onion Interceptors & Built-in / Custom Pipes',
        paragraphs: [
          'Interceptors wrap route execution using pure `async`/`await` (zero RxJS required): run logic before `await next()`, inspect or wrap the returned value, or add response headers afterward. Attach with `@UseInterceptors(...)` or `app.useGlobalInterceptors(...)`.',
          'Pipes validate and transform incoming parameters, queries, and bodies (`@UsePipes(...)`, `app.useGlobalPipes(...)`, or inline inside `@Param("id", UuidPipe)`).',
        ],
        apiTable: [
          { api: 'ValidationPipe', signature: 'new ValidationPipe(schemaOrDto)', notes: 'Validates @nulweld/schema, class-validator DTOs, or Standard Schema v1 (~standard) -> 400 with issues.' },
          { api: 'UuidPipe', signature: '@Param("id", UuidPipe)', notes: 'Enforces RFC UUID format; throws 400 BadRequestException otherwise.' },
          { api: 'ParseIntPipe / ParseFloatPipe', signature: '@Query("page", ParseIntPipe)', notes: 'Strict numeric coercion rejecting NaN, Infinity, or trailing garbage.' },
          { api: 'ParseBoolPipe', signature: '@Query("active", ParseBoolPipe)', notes: 'Coerces true/false/1/0 strictly; rejects arbitrary strings with 400.' },
          { api: 'DefaultValuePipe(val)', signature: 'new DefaultValuePipe(20)', notes: 'Substitutes default value when input is undefined or null before downstream pipes run.' },
        ],
        code: {
          title: 'server/interceptors-and-pipes.ts',
          language: 'ts',
          source: `import {
  BadRequestException, type ResolveInterceptor, type PipeTransform, type ExecutionContext,
} from '@nulweld/server';

// Async Onion Interceptor: wraps JSON payloads in a uniform envelope
export class EnvelopeInterceptor implements ResolveInterceptor {
  async intercept(ctx: ExecutionContext, next: () => Promise<unknown>) {
    const start = performance.now();
    const data = await next();
    if (data instanceof Response) return data;
    return {
      data,
      meta: { requestId: ctx.requestId, durationMs: Number((performance.now() - start).toFixed(2)) },
    };
  }
}

// Custom Pipe: trims and enforces lowercase URL-safe slugs
export class SlugPipe implements PipeTransform<unknown, string> {
  transform(value: unknown): string {
    const slug = String(value ?? '').trim().toLowerCase();
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
      throw new BadRequestException(\`Invalid slug "\${slug}" (use lowercase letters, digits, and hyphens)\`);
    }
    return slug;
  }
}`,
        },
      },
      {
        id: 'exception-filters',
        heading: 'Exception Filters & RFC 9457 Problem Details',
        paragraphs: [
          'Every unhandled error passes through registered filters (`route -> controller -> global -> DefaultExceptionFilter`). Built-in exceptions serialize to RFC 9457 `application/problem+json` automatically, and `@nulweld/server` auto-maps `SchemaValidationError` -> `400`, `EntityNotFoundError` -> `404`, and `OptimisticLockError` -> `409`.',
        ],
        apiTable: [
          { api: 'BadRequestException / UnprocessableEntityException', signature: '400 / 422', notes: 'Validation or domain invariant errors (carries structured issues array).' },
          { api: 'UnauthorizedException / ForbiddenException', signature: '401 / 403', notes: 'AuthGuard failure (401) vs RBAC/Custom Guard/ScopeError denial (403).' },
          { api: 'NotFoundException / ConflictException', signature: '404 / 409', notes: 'Auto-mapped from ORM EntityNotFoundError (404) & OptimisticLockError (409).' },
          { api: 'PayloadTooLargeException / UnsupportedMediaTypeException', signature: '413 / 415', notes: 'Enforced by bodyParser() streaming limits and allowedContentTypes.' },
          { api: 'TooManyRequestsException', signature: '429 (retryAfterSec)', notes: 'Emits standard Retry-After header; used by rateLimit().' },
          { api: 'InternalServerErrorException / ServiceUnavailableException', signature: '500 / 503', notes: 'Hides internal stack details in production; 503 returned by /health/ready on failure.' },
        ],
        code: {
          title: 'server/domain-exception.filter.ts',
          language: 'ts',
          source: `import {
  UseFilters, HttpException, type ExceptionFilter, type ExecutionContext,
} from '@nulweld/server';

export class DomainErrorFilter implements ExceptionFilter {
  catch(error: unknown, ctx: ExecutionContext): Response | null {
    if (error instanceof Error && error.name === 'InsufficientStockError') {
      const httpErr = new HttpException(409, error.message, {
        type: 'https://nulweld.dev/errors/insufficient-stock',
      });
      return Response.json(
        { ...httpErr.toProblemDetails(ctx.pathname, ctx.requestId), retryable: true },
        { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
      );
    }
    return null; // delegate unhandled errors to DefaultExceptionFilter
  }
}`,
        },
      },
    ],
  },

  // =========================================================================
  // 9. Auth, Security, Realtime, Events, Scheduler & Testing (NEW!)
  // =========================================================================
  {
    slug: 'auth-security-realtime',
    category: 'Full-Stack',
    title: 'Auth, Security, Realtime & Testing',
    summary:
      'Harden APIs with securityHeaders(), cors(), csrf(), bodyParser(), rateLimit(), AuthModule (HS256/RS256/EdDSA JWT + scrypt), ship SSE & native RFC 6455 WebSockets, EventBus, cron jobs, health probes, and socketless tests.',
    icon: 'zap',
    badge: '@nulweld/server',
    sections: [
      {
        id: 'security-middleware',
        heading: 'Built-In Security Middleware Suite',
        paragraphs: [
          '`@nulweld/server` ships five pure Web-Standard security middlewares out of the box: `securityHeaders()`, `cors()`, `csrf()` (Fetch Metadata `Sec-Fetch-Site` + `Origin`/`Referer` + optional HMAC-SHA256 signed double-submit cookie), `bodyParser()` (strict streaming byte limits + recursive `__proto__`/`constructor`/`prototype` rejection), and `rateLimit()` (with pluggable `RateLimitStore`).',
        ],
        code: {
          title: 'server/main.ts',
          language: 'ts',
          source: `import {
  createServer, securityHeaders, cors, csrf, bodyParser, rateLimit, MemoryRateLimitStore,
} from '@nulweld/server';
import { AppModule } from './app.module.ts';

const server = await createServer(AppModule, { autoInit: false });
server.use(securityHeaders({ frameOptions: 'DENY', referrerPolicy: 'no-referrer' }));
server.use(cors({ origin: ['https://app.example.com'], credentials: true }));
server.use(csrf({
  secret: process.env.CSRF_SECRET,
  allowedOrigins: ['https://app.example.com'],
  skip: (ctx) => ctx.pathname.startsWith('/health'),
}));
server.use(bodyParser({ maxBytes: 1024 * 1024 }));
server.use(rateLimit({
  windowMs: 60_000,
  limit: 120,
  store: new MemoryRateLimitStore(), // swap for Redis/SQLite via RateLimitStore interface
  keyGenerator: (ctx) => ctx.user?.id || ctx.ip,
}));
await server.init();
await server.listen({ port: 3000, host: '127.0.0.1' });`,
        },
      },
      {
        id: 'auth-jwt-cookies',
        heading: 'AuthModule, JWT (HS256 / RS256 / EdDSA), Scrypt & Signed Cookies',
        paragraphs: [
          '`AuthModule.forRootAsync()` wires `JwtService` (strict `algorithms` allowlist immune to `alg:none` and key-confusion attacks), `PasswordService` (`crypto.scrypt` + `timingSafeEqual`), and HMAC-signed `HttpOnly` cookie helpers (`setSignedCookie` / `getSignedCookie`) — all built purely on `node:crypto`.',
        ],
        code: {
          title: 'server/auth.setup.ts',
          language: 'ts',
          source: `import {
  AuthModule, ConfigService, PasswordService, JwtService, setSignedCookie, inject,
} from '@nulweld/server';

export const AuthConfig = AuthModule.forRootAsync({
  global: true,
  inject: [ConfigService],
  useFactory: (config: ConfigService) => ({
    jwt: {
      algorithm: 'HS256',         // also supports 'RS256' and 'EdDSA'
      algorithms: ['HS256'],      // strict verification allowlist
      secret: config.getOrThrow('JWT_SECRET'),
      expiresIn: '8h',
    },
    cookieName: 'session_jwt',
    cookieSecret: config.get('COOKIE_SECRET'),
    validateUser: (payload) => ({
      ...payload,
      id: payload.sub,
      hasRole: (r: string) => payload.role === r,
      hasPermission: (p: string) => payload.permissions?.includes(p),
    }),
  }),
});

// Inside LoginController:
// const ok = await inject(PasswordService).verify(plainPassword, user.passwordHash);
// const token = await inject(JwtService).sign({ sub: user.id, role: user.role });
// setSignedCookie(ctx, 'session_jwt', token, cookieSecret, { httpOnly: true, sameSite: 'Lax' });`,
        },
      },
      {
        id: 'realtime-sse-ws',
        heading: 'Realtime: Server-Sent Events & Native RFC 6455 WebSockets',
        paragraphs: [
          'Stream live updates with `sse(asyncGenerator)` or mount full bidirectional RFC 6455 WebSocket gateways with `defineGateway()` supporting rooms, broadcast, upgrade guards, heartbeats, and `maxPayloadBytes` — zero `ws` or `socket.io`.',
        ],
        code: {
          title: 'server/realtime.ts',
          language: 'ts',
          source: `import { Controller, Get, sse, defineGateway, AuthGuard } from '@nulweld/server';

@Controller('/api/stream')
export class StreamController {
  @Get('/metrics')
  metrics() {
    return sse(async function* (signal) {
      let tick = 0;
      while (!signal.aborted) {
        yield { event: 'metric', id: String(++tick), data: { cpu: 14, tick } };
        await new Promise((r) => setTimeout(r, 1500));
      }
    }, { heartbeatMs: 15_000 });
  }
}

export const OrdersGateway = defineGateway('/ws/orders', {
  guards: [AuthGuard],
  maxPayloadBytes: 64 * 1024,
  onConnect(client, _gw) {
    client.join(\`tenant:\${client.user?.tenantId ?? 'default'}\`);
    client.sendJson({ type: 'welcome', userId: client.user?.id });
  },
  onMessage(client, msg, gw) {
    gw.broadcastToRoom(\`tenant:\${client.user?.tenantId ?? 'default'}\`, { type: 'echo', msg });
  },
});`,
        },
      },
      {
        id: 'events-scheduler-testing',
        heading: 'EventBus, SchedulerModule, HealthModule & Socketless Testing',
        paragraphs: [
          'Decouple modules with ALS-preserving `EventBus`, run non-overlapping intervals or 5-field cron jobs via `SchedulerModule`, expose Kubernetes `/health/live` & `/health/ready` probes via `HealthModule`, and execute fast socketless integration tests with `@nulweld/server/testing` (`createTestingModule()` + `app.fetch()` — zero open TCP ports!).',
        ],
        code: {
          title: 'server/orders.test.ts',
          language: 'ts',
          source: `import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestingModule } from '@nulweld/server/testing';
import { OrdersModule, OrdersService } from './orders.module.ts';

test('POST /api/orders returns 403 when TenantHeaderGuard rejects missing header', async () => {
  await using app = await createTestingModule({ imports: [OrdersModule] })
    .overrideProvider(OrdersService)
    .useValue({ list: async () => [{ id: 'ord-1' }] })
    .compile();

  // Executes the full 7-stage pipeline in-memory with zero TCP sockets
  const res = await app.fetch('/api/orders', { method: 'GET' });
  assert.equal(res.status, 403);
  const problem = await res.json();
  assert.equal(problem.status, 403);
  assert.ok(problem.requestId);
});`,
        },
      },
    ],
  },

  // =========================================================================
  // 10. Data Mapper ORM
  // =========================================================================
  {
    slug: 'orm-database',
    category: 'Full-Stack',
    title: 'Data Mapper ORM, Scopes & Migrations',
    summary:
      'Standalone TypeORM-inspired Data Mapper ORM for Node 24 with @Entity decorators, typed operators, batched relations, QueryBuilder, ALS transactions & SAVEPOINTs, optimistic locking, fail-closed tenant scopes, subscribers, and SQLite/PG/MySQL drivers.',
    icon: 'database',
    badge: '@nulweld/orm',
    sections: [
      {
        id: 'entities-relations',
        heading: 'Entities, Indexes, Relations, Soft Deletes & Optimistic Locking',
        paragraphs: [
          'Define database schemas with `@Entity`, `@PrimaryGeneratedColumn`, `@Column`, `@Index`, `@ManyToOne`, `@OneToMany`, `@ManyToMany`, `@CreateDateColumn`, `@DeleteDateColumn` (soft deletes), and `@VersionColumn` (automatic optimistic locking throwing `OptimisticLockError` -> HTTP `409`).',
          'Prefer zero-compile declarations? `defineEntity({ name, columns: { id: col.uuid().primaryKey(), ... }, relations })` emits the exact same `EntityMetadata` and converts cleanly to a `@nulweld/schema` validator via `entity.toSchema()`.',
        ],
        code: {
          title: 'server/entities.ts',
          language: 'ts',
          source: `import {
  Entity, PrimaryGeneratedColumn, Column, Index, ManyToOne, OneToMany,
  CreateDateColumn, DeleteDateColumn, VersionColumn,
} from '@nulweld/orm';

@Entity({ name: 'Workspace', table: 'workspaces' })
export class WorkspaceEntity {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column('varchar', { length: 120, unique: true }) slug!: string;
  @OneToMany(() => DeploymentEntity, (d) => d.workspace) deployments?: DeploymentEntity[];
}

@Entity({ name: 'Deployment', table: 'deployments' })
@Index('idx_deployments_tenant_status', ['tenantId', 'status'])
export class DeploymentEntity {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column('varchar', { length: 64 }) tenantId!: string;
  @Column('varchar', { length: 32, default: 'queued' }) status!: string;
  @Column('text', { select: false, nullable: true }) internalAuditNote?: string;
  @ManyToOne(() => WorkspaceEntity, (w) => w.deployments) workspace!: WorkspaceEntity;
  @VersionColumn() version!: number;
  @CreateDateColumn() createdAt!: Date;
  @DeleteDateColumn() deletedAt?: Date | null;
}`,
        },
      },
      {
        id: 'transactions-queries',
        heading: 'Typed Operators, Batched Relations, QueryBuilder & ALS Transactions',
        paragraphs: [
          'Every repository query, typed filter operator (`eq`, `ne`, `gt`, `inList`, `ilike`, `between`, `or`, `and`), `QueryBuilder` predicate, and `sql` tagged template is strictly parameterized. Explicit `relations: { workspace: true }` uses batched `WHERE fk IN (...)` loading with zero N+1 queries.',
          '`AsyncLocalStorage` transactions propagate automatically across nested services, nested `transaction()` calls create SQL `SAVEPOINT`s, and `await using tx = await ds.beginTransaction()` auto-rolls back on exception.',
        ],
        code: {
          title: 'server/deploy.service.ts',
          language: 'ts',
          source: `import { DataSource, eq, inList, ilike, sql } from '@nulweld/orm';
import { DeploymentEntity } from './entities.ts';

export async function promoteDeployment(ds: DataSource, id: string) {
  return ds.transaction(async () => {
    const repo = ds.getRepository(DeploymentEntity);
    const current = await repo.findOne({
      where: { id: eq(id), status: inList(['queued', 'canary']) },
      relations: { workspace: true }, // batched IN (...) load — zero N+1
    });
    if (!current) return null;
    current.status = 'active';
    await repo.save(current); // auto-checks & increments @VersionColumn

    // Or build complex aggregations with QueryBuilder:
    const recent = await repo
      .createQueryBuilder('d')
      .where({ status: ilike('act%') })
      .orderBy('d.createdAt', 'DESC')
      .take(10)
      .getMany();

    // Safe auto-parameterized raw SQL when needed:
    const counts = await ds.query(sql\`SELECT count(*) AS total FROM deployments WHERE status = \${'active'}\`);
    return { current, recent, counts };
  });
}`,
        },
      },
      {
        id: 'scopes-subscribers-drivers',
        heading: 'Fail-Closed Multi-Tenant Scopes, Entity Subscribers & Drivers',
        paragraphs: [
          'Attach automatic **Query Scopes** (like built-in `softDelete` or a custom `tenant` scope reading `RequestContext.tenantId`) so every query automatically appends `WHERE tenant_id = ?` and fails closed with `ScopeError` (HTTP `403`) if tenant context is missing. Bypass explicitly only via `{ unscoped: ["tenant"] }`.',
          'Hook into entity lifecycles with **Entity Subscribers** (`beforeInsert`, `afterUpdate`, `afterSoftRemove`, `afterLoad`). Run zero-dep built-in drivers (`SqliteDriver` via `node:sqlite`, `PostgresDriver` v3 wire protocol, `MysqlDriver`) or plug external pools via `adaptPgPool()` / `adaptMysql2Pool()`.',
        ],
        code: {
          title: 'server/orm.config.ts',
          language: 'ts',
          source: `import { DataSource, ScopeError, eq } from '@nulweld/orm';
import { requestContextStorage } from '@nulweld/server';
import { DeploymentEntity, WorkspaceEntity } from './entities.ts';

export const dataSource = new DataSource({
  type: 'sqlite', // or 'postgres' | 'mysql'
  database: './data/app.sqlite',
  entities: [WorkspaceEntity, DeploymentEntity],
  scopes: {
    tenant: {
      appliesTo: (meta) => meta.hasColumn('tenantId'),
      where: () => {
        const tenantId = requestContextStorage.getStore()?.tenantId;
        if (!tenantId) throw new ScopeError('tenant', 'Missing tenant context');
        return { tenantId: eq(tenantId) };
      },
    },
  },
  subscribers: [
    {
      listenTo: () => DeploymentEntity,
      afterInsert: ({ entity }) => console.info('[ORM] Deployment created:', entity.id),
    },
  ],
});`,
        },
        callout: {
          status: 'warning',
          title: 'Production Safety',
          body: 'Schema auto-synchronization (`synchronize: true`) is hard-blocked when `NODE_ENV === "production"` (`ProductionSyncError`). Generate and run checksum-verified migrations via `nulweld db:generate` and `nulweld db:migrate`.',
        },
      },
    ],
  },

  // =========================================================================
  // 11. DevTools & RBAC Admin Panel
  // =========================================================================
  {
    slug: 'devtools-admin',
    category: 'Operations',
    title: 'DevTools & RBAC Admin Panel',
    summary:
      'Inspect live HTTP routes, ORM entity graphs, and DI containers at /__devtools, and mount a security-hardened, extendable Fluent Admin CRUD panel at /admin.',
    icon: 'settings',
    badge: '@nulweld/devtools · admin',
    sections: [
      {
        id: 'devtools-portal',
        heading: 'Interactive DevTools Portal (/__devtools)',
        paragraphs: [
          'Register `DevToolsModule` in your `@nulweld/server` application to unlock a zero-dependency Nulweld UI Fluent Light/Dark developer portal featuring a schema-driven **API Explorer** with live Try-It-Out forms & persona switching, an interactive **ORM Entity & Relation Graph**, and a **DI Module Inspector**.',
          '`DevToolsModule` mounts zero routes when `NODE_ENV === "production"` unless explicitly enabled, and respects global `AuthGuard` by default (`public: false`).',
        ],
        code: {
          title: 'server/devtools.config.ts',
          language: 'ts',
          source: `import { Module } from '@nulweld/server';
import { DevToolsModule } from '@nulweld/devtools';

@Module({
  imports: [
    DevToolsModule.forRoot({
      path: '/__devtools',
      title: 'Orders API DevTools',
      enabled: process.env.NODE_ENV !== 'production',
      protectUi: false, // keep /api/manifest.json guarded while allowing Bearer login UI
    }),
  ],
})
export class AppModule {}`,
        },
      },
      {
        id: 'admin-panel',
        heading: 'RBAC-Hardened & Extendable Admin Panel (/admin)',
        paragraphs: [
          '`AdminModule` generates full CRUD tables, search, filtering, sorting, pagination, soft-delete restore, custom row/bulk `actions`, lifecycle `hooks`, and custom same-origin `cellComponent` / `inputComponent` / `pages` modules.',
          'Security invariants are enforced strictly at the server boundary: `authGuard` is mandatory (`AdminSecurityError` if omitted), `hiddenFields` are omitted from SQL `SELECT` projections and responses, `readOnlyFields` are stripped before validation, and every mutation invokes `onAudit`.',
        ],
        code: {
          title: 'server/admin.config.ts',
          language: 'ts',
          source: `import { AdminModule, defineAdminResource } from '@nulweld/admin';
import { AuthGuard } from '@nulweld/server';
import { UserEntity } from './entities.ts';

export const AdminConfig = AdminModule.forRoot({
  path: '/admin',
  authGuard: AuthGuard,
  resources: [
    defineAdminResource(UserEntity, {
      hiddenFields: ['passwordHash'],
      readOnlyFields: ['id', 'createdAt', 'updatedAt'],
      searchableFields: ['email', 'fullName'],
      permissions: {
        canView: (ctx) => Boolean(ctx.user?.hasRole?.('ADMIN')),
        canDelete: (ctx) => Boolean(ctx.user?.hasPermission?.('users.delete')),
      },
      actions: [
        {
          id: 'reset-sessions',
          label: 'Revoke Sessions',
          scope: 'row',
          confirm: 'Revoke all active sessions for this user?',
          handler: async ({ record }) => ({ revokedFor: record.id }),
        },
      ],
    }),
  ],
  onAudit: (entry) => console.info('[AUDIT]', entry.action, entry.resource, entry.recordId),
});`,
        },
      },
    ],
  },

  // =========================================================================
  // 12. CLI, Workspace & Production Builds
  // =========================================================================
  {
    slug: 'cli-deployment',
    category: 'Operations',
    title: 'CLI, Workspace Graph & Production Builds',
    summary:
      'Master every @nulweld/cli command — workspace generators, affected task caching, multi-app dev watcher with code frames & CSS hot-swap, ahead-of-time builds, migrations, and zero-dep auditing.',
    icon: 'terminal',
    badge: '@nulweld/cli',
    sections: [
      {
        id: 'cli-commands',
        heading: 'Unified Zero-Dependency CLI Reference',
        paragraphs: [
          'All tooling runs directly on Node 24 built-in modules via `node packages/cli/nulweld.mjs` (or the `nulweld` bin). Machine-readable `--json` output is supported across `audit`, `lint`, `graph`, `show`, `db:status`, `generate`, and `ai`.',
        ],
        apiTable: [
          {
            api: 'nulweld init [dir]',
            signature: '[--preset fullstack|frontend|backend|empty] [--render ssr|spa|api-only] [--agents all|universal,claude,cursor,copilot] [--yes]',
            notes: 'Scaffolds audit-clean apps/ + libs/ workspaces with nulweld.json, tsconfig.json, and multi-agent consumer AI kit.',
          },
          {
            api: 'nulweld generate|g <app|lib|resource> <name>',
            signature: '[--type frontend|backend|fullstack] [--runtime isomorphic|browser|node] [--project <api>]',
            notes: 'Generates workspace apps, shared libs, or full CRUD vertical slices (DTO + @Entity + Service + Controller + Test).',
          },
          {
            api: 'nulweld run / run-many / affected',
            signature: '<project>:<target> | -t <build|test|lint|audit> [--base main] [--parallel N]',
            notes: 'Content-addressed cached task runner (.nulweld/cache) with dependency-graph ordering and git-diff filtering.',
          },
          {
            api: 'nulweld graph / show projects',
            signature: '[--format text|json|mermaid|html] [--affected]',
            notes: 'Visualizes project dependencies and verifies runtime boundaries across apps and shared libs.',
          },
          {
            api: 'nulweld dev [project[:port]...]',
            signature: '[--all] [--port 4200] [--api <entry>] [--api-port 3000] [--ssr] [--verbose]',
            notes: 'Graph-aware multi-app watcher with terminal code frames, Shadow DOM error overlay, CSS hot-swap, and Vite TTY shortcuts.',
          },
          {
            api: 'nulweld server <project|entry>',
            signature: '[--watch] [--port 3000] [--decorators]',
            notes: 'Runs a @nulweld/server backend with auto-loaded TypeScript decorator lowering and graph-aware watch restarts.',
          },
          {
            api: 'nulweld build [project|dir]',
            signature: '[--out dist] [--api <entry>]',
            notes: 'Emits Merkle-hashed production ESM, compiled CSS, rewritten Import Maps, and AOT-lowered backend JS.',
          },
          {
            api: 'nulweld db:*',
            signature: 'db:generate | db:migrate | db:revert | db:status | db:seed [--from-db]',
            notes: 'Zero-dep ORM migration generator (snapshot or live DB diff), runner, status checker, and seeder CLI.',
          },
          {
            api: 'nulweld audit [dir]',
            signature: '[--json] (exit code 0 on pass, 1 on violations)',
            notes: 'Enforces 0 external deps, 0 node_modules, 0 lockfiles, strict Browser/Node & workspace module boundaries.',
          },
        ],
      },
      {
        id: 'production-build',
        heading: 'Production Static & Full-Stack Deployment',
        paragraphs: [
          'Running `build` compiles every `.tsx`, `.ts`, and `.scss` file ahead of time, vendors local `@nulweld/*` runtime modules into `dist/`, verifies zero broken imports, and lowers backend TypeScript decorators into plain Node 24 JavaScript that starts with zero transpilers.',
        ],
        code: {
          title: 'Production Workflow',
          language: 'bash',
          source: `# 1. Verify zero-dep invariants and workspace boundaries
npm run audit

# 2. Run the entire zero-dep node:test suite (or affected tests only)
npm test
node packages/cli/nulweld.mjs affected -t test --base main

# 3. Build static frontend + AOT-lowered single-port backend into dist/
node packages/cli/nulweld.mjs build demo
node packages/cli/nulweld.mjs build erp-api`,
        },
      },
    ],
  },

  // =========================================================================
  // 13. AI Agents, Built-In MCP Server & llms.txt (NEW!)
  // =========================================================================
  {
    slug: 'ai-mcp-workflows',
    category: 'Operations',
    title: 'AI Tooling, Built-In MCP Server & llms.txt',
    summary:
      'Equip coding agents with first-class Nulweld context using nulweld ai init, the zero-dependency stdio MCP server (nulweld mcp), live DevTools introspection, and generated llms.txt / llms-full.txt manuals.',
    icon: 'code',
    badge: 'AI & MCP',
    sections: [
      {
        id: 'mcp-server',
        heading: 'Zero-Dependency Stdio MCP Server (nulweld mcp)',
        paragraphs: [
          '`@nulweld/cli` embeds a complete JSON-RPC 2.0 Model Context Protocol server (`nulweld mcp`) with zero external SDKs. Agents query your live workspace graph, search documentation, look up all 775 `@nulweld/styles` design tokens, run security/boundary audits, check ORM migration status, and inspect running `/__devtools` API manifests directly.',
        ],
        apiTable: [
          { api: 'nulweld_workspace_graph', signature: '{ affected?, base?, head? }', notes: 'Returns projects, runtime tags, dependencies, affected projects, and workspace boundary rules.' },
          { api: 'nulweld_docs', signature: '{ topic?, includeTypes?, query? }', notes: 'Reads root/package AGENTS.md manuals (and optional index.d.ts declarations via includeTypes) offline.' },
          { api: 'nulweld_ui_tokens', signature: '{ query?, kind?, limit? }', notes: 'Resolves all 38 @nulweld/components Nulweld Components (Nc*) with exact props and all 775 Light & Dark CSS tokens.' },
          { api: 'nulweld_audit', signature: '{ project?, dir? }', notes: 'Runs zero-dependency, security, and browser/Node boundary audit returning structured JSON.' },
          { api: 'nulweld_db_status', signature: '{ config? }', notes: 'Reports applied and pending @nulweld/orm database migrations.' },
          { api: 'nulweld_live_introspect', signature: '{ url?, path?, section?, bearerToken? }', notes: 'Fetches live loopback /__devtools/api/manifest.json (routes, schemas, ORM ER graph, DI modules).' },
          { api: 'nulweld_generate', signature: '{ generator, name, type?, render?, runtime?, project?, shared?, apply? }', notes: 'Dry-run preview by default (apply: false); setting apply: true writes scaffolded files and requires starting the MCP server with --allow-write.' },
        ],
      },
      {
        id: 'ai-kit-llms',
        heading: 'Multi-Agent Consumer AI Kit & Offline llms.txt Reference',
        paragraphs: [
          'Every project created by `nulweld init` scaffolds native rules and MCP configs for **all major coding agents** — `AGENTS.md` + `.agents/` + `.mcp.json` (Antigravity & Codex), `CLAUDE.md` + `.mcp.json` (Claude Code), `.cursor/rules/nulweld.mdc` + `.cursor/mcp.json` (Cursor), and `.github/copilot-instructions.md` + `.vscode/mcp.json` (VS Code / GitHub Copilot). Customize targets anytime with `--agents`, refresh existing files with `nulweld ai sync`, or regenerate `/llms.txt` and `/llms-full.txt` via `npm run sync:llms`.',
        ],
        code: {
          title: 'Terminal',
          language: 'bash',
          source: `# Add missing multi-agent consumer AI context (Antigravity, Claude Code, Cursor, Copilot, Codex)
npx nulweld ai init --strict-zero-dep

# Or target specific coding agents only
npx nulweld ai init --agents claude,cursor

# Refresh existing AI context files & merge nulweld MCP config
npx nulweld ai sync

# Load the reusable multi-agent plugin bundle directly in Claude Code
claude --plugin-dir ./plugins/nulweld

# Start the zero-dependency stdio MCP server (opt-in --allow-write for generators)
npx nulweld mcp --dir . --allow-write

# Regenerate /llms.txt and /llms-full.txt from docs/*.md + all 12 packages/*/AGENTS.md
npm run sync:llms`,
        },
      },
    ],
  },
];

export function findDocBySlug(slug: string | undefined): DocArticle | undefined {
  if (!slug) return undefined;
  return DOC_ARTICLES.find((d) => d.slug === slug);
}

export function getDocBySlug(slug: string | undefined): DocArticle {
  if (!slug) return DOC_ARTICLES[0];
  return findDocBySlug(slug) ?? DOC_ARTICLES[0];
}
