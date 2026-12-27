export type DocCategory = 'Start' | 'Frontend' | 'Full-Stack' | 'Operations';

export type DocDemoId =
  | 'signals-counter'
  | 'core-primitives'
  | 'schema-dto'
  | 'i18n-intl'
  | 'ui-overlays';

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
  readonly playgroundTab?: 'signals' | 'schema' | 'tokens' | 'architecture';
  readonly sections: readonly DocSection[];
}

export const DOC_CATEGORIES: readonly DocCategory[] = ['Start', 'Frontend', 'Full-Stack', 'Operations'];

export const DOC_ARTICLES: readonly DocArticle[] = [
  {
    slug: 'getting-started',
    category: 'Start',
    title: 'Getting Started',
    summary:
      'Scaffold a zero-dependency frontend or full-stack app in seconds with native browser Import Maps, on-the-fly TSX & SCSS compilation, and Node 24+.',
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
        heading: 'Create a New Project',
        paragraphs: [
          'Use the built-in zero-dependency CLI scaffolder to bootstrap either a static TSX + SCSS frontend app or a full-stack application with SQLite ORM, NestJS-style backend, DevTools, and shared DTOs.',
        ],
        code: {
          title: 'Terminal',
          language: 'bash',
          source: `# Scaffold a zero-dep frontend app (TSX + Signals + Nulweld UI)
npx nulweld init my-app --preset frontend

# Or scaffold a complete full-stack app (Server + ORM + Shared DTO + Web)
npx nulweld init my-saas --preset fullstack

# Inside this monorepo, start immediately with zero npm install:
npm start                 # Flagship docs & component showcase on :4200
npm run start:fullstack   # Full-stack ERP demo (:4200) + API/WS proxy (:3000)
npm run dev:all           # Multi-app workspace dev watcher (all apps + shared libs)`,
        },
      },
      {
        id: 'import-maps',
        heading: 'Browser Import Maps & Microkernel Bootstrap',
        paragraphs: [
          'Browser applications resolve bare @nulweld/* specifiers using a standard <script type="importmap"> declared in nulweld.json and index.html. Plugins attach cleanly to createApp() via Symbol DI tokens.',
        ],
        code: {
          title: 'app.tsx',
          language: 'tsx',
          source: `import { createApp } from '@nulweld/web';
import { createRouter, RouterView } from '@nulweld/router';
import { createI18n } from '@nulweld/i18n';
import { nulweldUI, RcDialogHost, RcToastHost } from '@nulweld/ui';

function App() {
  return (
    <div class="app-shell">
      <RouterView />
      <RcDialogHost />
      <RcToastHost position="bottom-right" />
    </div>
  );
}

createApp(App)
  .use(createI18n({ locale: 'en', messages }))
  .use(createRouter({ mode: 'history', routes }))
  .use(nulweldUI({ theme: 'default' }))
  .mount('#app');`,
        },
        demoId: 'ui-overlays',
      },
    ],
  },
  {
    slug: 'core-signals',
    category: 'Frontend',
    title: 'Core Signals, Components & Primitives',
    summary:
      'Fine-grained reactivity with signal(), computed(), effect(), batch(), Class Components (@Component, @Signal, @Computed, @Effect), unified inject(), declarative control-flow primitives, lifecycle hooks, and SSR hydration.',
    icon: 'cube',
    badge: '@nulweld/web',
    playgroundTab: 'signals',
    sections: [
      {
        id: 'signals-reactivity',
        heading: 'Fine-Grained Signals & Batching',
        paragraphs: [
          'Signals track reads dynamically inside computed() derivations, effect() reactions, and component render passes. Diamond dependencies evaluate glitch-free, and batch() coalesces multiple writes into a single flush.',
          'Create standalone reactive stores with signal() and computed(), or decorate class properties with @Signal and @Computed inside @Component classes — with zero React-style use* hooks or hook-order rules.',
        ],
        code: {
          title: 'counter.tsx',
          language: 'tsx',
          source: `import { signal, computed, effect, batch } from '@nulweld/web';

const price = signal(49);
const qty = signal(3);
const total = computed(() => price.value * qty.value);

const stop = effect(() => {
  console.log('Total updated:', total.value);
});

// Single flush even though two signals change
batch(() => {
  price.value = 59;
  qty.value = 5;
});
stop();`,
        },
        demoId: 'signals-counter',
      },
      {
        id: 'class-components',
        heading: 'First-Class Decorated Class Components',
        paragraphs: [
          'Prefer object-oriented architecture with dependency injection? Nulweld natively compiles @Component, @Signal, @Computed, @Effect, @Injectable, and @Inject in browser .tsx files without reflect-metadata.',
        ],
        code: {
          title: 'capacity-card.tsx',
          language: 'tsx',
          source: `import { Component, Signal, Computed, Effect } from '@nulweld/web';
import { RcButton, RcProgressBar } from '@nulweld/ui';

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
  }

  render() {
    return (
      <div>
        <RcButton onClick={() => this.replicas++}>Scale +1 ({this.replicas})</RcButton>
        <RcProgressBar value={this.utilization} showValue />
      </div>
    );
  }
}`,
        },
      },
      {
        id: 'declarative-primitives',
        heading: 'Control Flow, Portals, ErrorBoundary, DI & Lifecycle',
        paragraphs: [
          '@nulweld/web provides ergonomic declarative primitives, unified inject() DI (shared with @nulweld/server), and lifecycle hooks that work seamlessly across client rendering, SSR (renderToString), and hydration:',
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
            notes: 'Keyed list renderer with automatic empty fallback support.',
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
            api: 'inject(token, options?)',
            signature: '<T>(token, { optional?, defaultValue? }) => T',
            notes: 'Unified Angular-style DI resolver for tokens, @Injectable services, and Context objects — identical API in @nulweld/web and @nulweld/server.',
          },
          {
            api: 'createId()',
            signature: '() => string',
            notes: 'Returns hydration-deterministic ":r<n>:" IDs for accessible label/control wiring in Class Component fields.',
          },
          {
            api: 'onInit / onChanges / afterViewInit / afterViewChecked / onDestroy',
            signature: 'Angular-inspired component & app lifecycle methods/hooks',
            notes: 'Works as Class Component methods and standalone lifecycle hooks (plus app.onInit/afterViewInit/onDestroy); onInit & onChanges run in SSR and client while view/destroy hooks run post-commit on client.',
          },
          {
            api: 'onMount / onCleanup',
            signature: 'Mount & unmount lifecycle aliases',
            notes: 'Ergonomic aliases for afterViewInit/onDestroy (SSR no-ops).',
          },
          {
            api: 'getSsrState / ssrSignal / isServer / isBrowser',
            signature: 'SSR state transfer & runtime guards',
            notes: 'Hydrates signals cleanly from window.__NULWELD_SSR_STATE__ on the client or renderToString(..., { ssrState }) on the server.',
          },
        ],
        code: {
          title: 'primitives.tsx',
          language: 'tsx',
          source: `import { Component, Signal, ErrorBoundary, Show, For, Portal, createId } from '@nulweld/web';
import { RcAlert, RcButton } from '@nulweld/ui';

@Component()
class SafeWidget extends Component<{ items: readonly { id: string; label: string }[] }> {
  private readonly inputId = createId();
  @Signal() visible: boolean = true;

  onDestroy() {
    console.debug('SafeWidget unmounted');
  }

  render() {
    return (
      <ErrorBoundary
        fallback={(err, reset) => (
          <RcAlert status="danger" title="Recovered from render error">
            <span>{String(err)}</span>
            <RcButton size="sm" onClick={reset}>Retry</RcButton>
          </RcAlert>
        )}
      >
        <label for={this.inputId}>Items</label>
        <Show when={this.visible} fallback={<p>Hidden</p>}>
          <For each={this.props.items} keyFn={(item) => item.id} fallback={<p>Empty</p>}>
            {(item) => <div>{item.label}</div>}
          </For>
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
        heading: 'SSR, Hydration & Single-Port Backend Hosting',
        paragraphs: [
          'Call app.renderToString({ ssrState }) on Node 24 to emit XSS-escaped HTML with deterministic createId() sequences and hydrated ssrSignal() / getSsrState() state, then attach interactivity on the client via app.mount("#app", { hydrate: true }).',
          'Mount WebAppModule.forRoot({ mode: "spa", root }) or WebAppModule.forRootAsync({ inject: [...], useFactory: (...) => ({ mode: "ssr", root, render }) }) in @nulweld/server to serve hashed assets and SPA/SSR pages on a single port alongside your API routes.',
        ],
        code: {
          title: 'lifecycle-and-ssr.tsx',
          language: 'tsx',
          source: `import {
  Component,
  ssrSignal,
  createApp,
  getSsrState,
} from '@nulweld/web';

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
  {
    slug: 'router-i18n-http',
    category: 'Frontend',
    title: 'Router, i18n & Typed HTTP RPC',
    summary:
      'Build multi-page SPAs with lazy route loaders, reactive native Intl localization, and end-to-end typed RPC calls powered purely by browser Fetch.',
    icon: 'globe',
    badge: '@nulweld/router · i18n · http',
    sections: [
      {
        id: 'spa-router',
        heading: 'Signal-Reactive SPA Router',
        paragraphs: [
          '@nulweld/router supports history, hash, and SSR memory modes. Routes can declare lazy ES Module imports, abortable data loaders, nested layouts, and async beforeEnter guards.',
        ],
        code: {
          title: 'router.ts',
          language: 'ts',
          source: `import { createRouter } from '@nulweld/router';

export const router = createRouter({
  mode: 'history',
  routes: [
    { path: '/', load: () => import('./pages/home.tsx') },
    {
      path: '/projects/:id',
      beforeEnter: (to) => (to.params.id ? true : '/'),
      loader: async ({ params, signal }) => {
        const res = await fetch(\`/api/projects/\${params.id}\`, { signal });
        return res.json();
      },
      load: () => import('./pages/project-detail.tsx'),
    },
  ],
});`,
        },
      },
      {
        id: 'reactive-i18n',
        heading: 'Zero-Bundle Reactive i18n',
        paragraphs: [
          '@nulweld/i18n stores the active locale in a Signal and delegates date, number, and currency formatting to the platform Intl API — zero moment.js or locale data bloat.',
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
        heading: 'Native Fetch & Typed Full-Stack RPC Client',
        paragraphs: [
          'createTypedClient<AppRoutes>() wraps the browser Fetch API with path parameter interpolation, AbortController timeouts, auth interceptors, and structured HttpError handling.',
        ],
        code: {
          title: 'api-client.ts',
          language: 'ts',
          source: `import { createTypedClient } from '@nulweld/http';

const api = createTypedClient({
  baseUrl: '/api',
  timeoutMs: 8000,
  routes: {
    listProjects: 'GET /projects',
    getProject: 'GET /projects/:id',
    createProject: 'POST /projects',
  },
});

const project = await api.getProject({ params: { id: 'proj_42' } });
const created = await api.createProject({ body: { name: 'Edge Runtime' } });`,
        },
      },
    ],
  },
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
        heading: 'Class-Validator & Transformer DTOs',
        paragraphs: [
          'Author a single TypeScript DTO class with @IsString, @MinLength, @IsEmail, @IsEnum, @ToNumber, @Trim, and @ValidateNested. Use plainToInstance() and validate() identically in browser TSX forms and @nulweld/server controllers.',
          'Prototype-polluting keys (__proto__, constructor, prototype) are stripped automatically during coercion and parsing.',
        ],
        code: {
          title: 'shared/release.dto.ts',
          language: 'ts',
          source: `import {
  IsString, MinLength, IsEmail, IsEnum, ToNumber, IsInt, Min, Max, Trim,
  plainToInstance, validate, classToSchema,
} from '@nulweld/schema';

export class ReleaseDto {
  @Trim() @IsString() @MinLength(3)
  service!: string;

  @Trim() @IsEmail()
  ownerEmail!: string;

  @IsEnum(['staging', 'canary', 'production'] as const)
  channel: 'staging' | 'canary' | 'production' = 'staging';

  @ToNumber() @IsInt() @Min(1) @Max(64)
  replicas: number = 2;
}

const dto = plainToInstance(ReleaseDto, payload);
const errors = await validate(dto);
const jsonSchema = classToSchema(ReleaseDto).toJsonSchema();`,
        },
        demoId: 'schema-dto',
      },
      {
        id: 'fluent-schemas',
        heading: 'Fluent s.* Schemas & Standard Schema v1',
        paragraphs: [
          'Every fluent schema (s.object, s.string, s.coerce.number, s.discriminatedUnion, etc.) implements Standard Schema v1 (~standard) and exports Draft 2020-12 JSON Schema for DevTools Try-It-Out forms and OpenAPI generation.',
        ],
        code: {
          title: 'config.schema.ts',
          language: 'ts',
          source: `import { s } from '@nulweld/schema';

export const EnvSchema = s.object({
  NODE_ENV: s.enum(['development', 'test', 'production']).default('development'),
  PORT: s.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_PATH: s.string().min(1).default('./data/app.sqlite'),
});

const parsed = EnvSchema.safeParse(process.env);`,
        },
      },
    ],
  },
  {
    slug: 'server-kernel',
    category: 'Full-Stack',
    title: 'Backend Server Kernel',
    summary:
      'NestJS-inspired Node 24 backend framework featuring DI modules, Radix+URLPattern routing, Guards, Pipes, Interceptors, JWT/RBAC auth, SSE, RFC 6455 WebSockets, and built-in security middleware.',
    icon: 'server',
    badge: '@nulweld/server',
    sections: [
      {
        id: 'modules-controllers',
        heading: 'DI Modules, Controllers & Parameter Decorators',
        paragraphs: [
          '@nulweld/server brings familiar @Module, @Controller, @Injectable, @Get/@Post/@Patch/@Delete, @Body, @Param, @Query, and @UseGuards ergonomics to Node 24 LTS with zero external runtime packages.',
          'Validation pipes automatically inspect @nulweld/schema DTOs and return structured HTTP 400 diagnostics on invalid input.',
        ],
        code: {
          title: 'server/projects.controller.ts',
          language: 'ts',
          source: `import {
  Controller, Get, Post, Param, Body, UseGuards, AuthGuard, RequirePermissions,
} from '@nulweld/server';
import { ReleaseDto } from '../shared/release.dto.ts';

@Controller('/api/releases')
@UseGuards(AuthGuard)
export class ReleasesController {
  @Get('/')
  list() {
    return { items: [], total: 0 };
  }

  @Post('/')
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
          'Providers, controllers, modules, and gateways participate in a deterministic 5-phase lifecycle: onModuleInit() (or onInit()) → onApplicationBootstrap() → traffic → beforeApplicationShutdown(signal) → onModuleDestroy() (or onDestroy()) → onApplicationShutdown(signal), supported via interfaces, @OnModuleInit/@OnApplicationBootstrap/@OnApplicationShutdown decorators, defineModule/defineController/defineService options, and fluent app.* hooks.',
          'Use WebAppModule (forRoot / forRootAsync) to serve hashed frontend assets together with either SPA index fallback or DI-powered .tsx SSR on the same Node port — with zero index.html or API route shadowing.',
        ],
        code: {
          title: 'server/app.module.ts',
          language: 'ts',
          source: `import { createApp } from '@nulweld/web';
import {
  Module,
  WebAppModule,
  OnModuleInit,
  OnApplicationShutdown,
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
  onModuleInit() { /* runs before routes start */ }
  onApplicationShutdown(signal?: string) { /* final teardown after draining */ }
}`,
        },
      },
      {
        id: 'realtime-security',
        heading: 'WebSockets, SSE, Health & Security Middleware',
        paragraphs: [
          'Ship real-time streams with native RFC 6455 WebSocket gateways and Server-Sent Events without ws or socket.io. Protect every endpoint with built-in securityHeaders(), cors(), rateLimit(), and /health/live + /health/ready probes.',
        ],
        code: {
          title: 'server/main.ts',
          language: 'ts',
          source: `import { createServer, securityHeaders, cors, rateLimit } from '@nulweld/server';
import { AppModule } from './app.module.ts';

const server = await createServer(AppModule, { autoInit: false });
server.use(securityHeaders());
server.use(cors({ origin: ['http://localhost:4200'] }));
server.use(rateLimit({ windowMs: 60_000, max: 120 }));
await server.init();

await server.listen({ port: 3000, host: '127.0.0.1' });`,
        },
      },
    ],
  },
  {
    slug: 'orm-database',
    category: 'Full-Stack',
    title: 'Data Mapper ORM',
    summary:
      'Standalone TypeORM-inspired Data Mapper ORM for Node 24 with @Entity/@Column/@ManyToOne/@OneToMany decorators, QueryBuilder, parameterized sql tag, ALS transactions, migrations, and SQLite/PostgreSQL/MySQL.',
    icon: 'database',
    badge: '@nulweld/orm',
    sections: [
      {
        id: 'entities-relations',
        heading: 'Entities, Indexes & Relations',
        paragraphs: [
          'Define strongly typed database schemas using @Entity, @PrimaryGeneratedColumn, @Column, @Index, @ManyToOne, @OneToMany, @CreateDateColumn, and @DeleteDateColumn. On Node 24, SQLite works out of the box via built-in node:sqlite with zero native addons.',
        ],
        code: {
          title: 'server/entities.ts',
          language: 'ts',
          source: `import {
  Entity, PrimaryGeneratedColumn, Column, Index, ManyToOne, OneToMany, CreateDateColumn,
} from '@nulweld/orm';

@Entity({ name: 'Workspace', table: 'workspaces' })
export class WorkspaceEntity {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column('varchar', { length: 120, unique: true }) slug!: string;
  @OneToMany(() => DeploymentEntity, (d) => d.workspace) deployments?: DeploymentEntity[];
}

@Entity({ name: 'Deployment', table: 'deployments' })
@Index('idx_deployments_status', ['status'])
export class DeploymentEntity {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column('varchar', { length: 32, default: 'queued' }) status!: string;
  @ManyToOne(() => WorkspaceEntity, (w) => w.deployments) workspace!: WorkspaceEntity;
  @CreateDateColumn() createdAt!: Date;
}`,
        },
      },
      {
        id: 'transactions-queries',
        heading: 'Parameterized QueryBuilder & ALS Transactions',
        paragraphs: [
          'Every repository call, QueryBuilder predicate, and `sql` tagged template is strictly parameterized against SQL injection. AsyncLocalStorage transactions propagate seamlessly across nested service methods.',
        ],
        code: {
          title: 'server/deploy.service.ts',
          language: 'ts',
          source: `import { DataSource, eq, sql } from '@nulweld/orm';
import { DeploymentEntity } from './entities.ts';

export async function promoteDeployment(ds: DataSource, id: string) {
  return ds.transaction(async () => {
    const repo = ds.getRepository(DeploymentEntity);
    const current = await repo.findOne({ where: { id: eq(id) } });
    if (!current) return null;
    current.status = 'active';
    await repo.save(current);
    // Safe parameterized raw SQL when needed:
    return ds.query(sql\`SELECT count(*) AS total FROM deployments WHERE status = \${'active'}\`);
  });
}`,
        },
        callout: {
          status: 'warning',
          title: 'Production Safety',
          body: 'Schema auto-synchronization (`synchronize: true`) is disabled in production by default. Generate and run deterministic migrations via `db:generate` and `db:migrate`.',
        },
      },
    ],
  },
  {
    slug: 'devtools-admin',
    category: 'Operations',
    title: 'DevTools & RBAC Admin Panel',
    summary:
      'Inspect live HTTP routes, ORM entity graphs, and DI containers at /__devtools, and mount a security-hardened Fluent Admin CRUD panel at /admin.',
    icon: 'settings',
    badge: '@nulweld/devtools · admin',
    sections: [
      {
        id: 'devtools-portal',
        heading: 'Interactive DevTools Portal (/__devtools)',
        paragraphs: [
          'Register DevToolsModule in your @nulweld/server application to unlock a zero-dependency Nulweld UI Fluent Light/Dark developer portal featuring a schema-driven API Explorer with live Try-It-Out forms, an interactive ORM Entity & Relation Graph, and a DI Module Inspector.',
          'DevToolsModule automatically disables itself when NODE_ENV === "production" unless explicitly opted in.',
        ],
        code: {
          title: 'server/app.module.ts',
          language: 'ts',
          source: `import { Module } from '@nulweld/server';
import { DevToolsModule } from '@nulweld/devtools';

@Module({
  imports: [
    DevToolsModule.forRoot({
      path: '/__devtools',
      enabled: process.env.NODE_ENV !== 'production',
    }),
  ],
})
export class AppModule {}`,
        },
      },
      {
        id: 'admin-panel',
        heading: 'RBAC-Hardened Admin Database Panel (/admin)',
        paragraphs: [
          'AdminModule provides full CRUD views, search, sorting, pagination, and custom actions built on Nulweld UI. Security invariants are enforced at the server boundary: authGuard is mandatory, hiddenFields (such as passwordHash) are redacted before serialization, readOnlyFields cannot be mutated, and every write triggers your onAudit hook.',
        ],
        code: {
          title: 'server/admin.config.ts',
          language: 'ts',
          source: `import { AdminModule, defineAdminResource } from '@nulweld/admin';
import { UserEntity } from './entities.ts';
import { AdminAuthGuard } from './auth.guard.ts';

export const AdminConfig = AdminModule.forRoot({
  path: '/admin',
  authGuard: AdminAuthGuard,
  resources: [
    defineAdminResource(UserEntity, {
      hiddenFields: ['passwordHash'],
      readOnlyFields: ['id', 'createdAt', 'updatedAt'],
      searchableFields: ['email', 'fullName'],
    }),
  ],
  onAudit: (entry) => console.info('[AUDIT]', entry.action, entry.resource, entry.recordId),
});`,
        },
      },
    ],
  },
  {
    slug: 'cli-deployment',
    category: 'Operations',
    title: 'CLI, Compilers & Production Builds',
    summary:
      'Master every @nulweld/cli command — from project scaffolding and hot-reloading full-stack dev to ahead-of-time production builds, database migrations, and zero-dep auditing.',
    icon: 'terminal',
    badge: '@nulweld/cli',
    sections: [
      {
        id: 'cli-commands',
        heading: 'Unified Zero-Dependency CLI Reference',
        paragraphs: [
          'All tooling runs directly on Node 24 built-in modules via node packages/cli/nulweld.mjs (or the nulweld bin).',
        ],
        apiTable: [
          {
            api: 'nulweld init [dir]',
            signature: '[--preset fullstack|frontend|backend|empty] [--render ssr|spa|api-only] [--name <pkg>] [--yes] [--force]',
            notes: 'Interactive TTY wizard (or scripted flags) scaffolding audit-clean fullstack, frontend, backend, or empty workspace projects.',
          },
          {
            api: 'nulweld generate|g <app|lib> <name>',
            signature: '[--type frontend|backend|fullstack] [--runtime isomorphic|browser|node]',
            notes: 'Generates new workspace applications and shared libraries wired into nulweld.json and tsconfig.json.',
          },
          {
            api: 'nulweld run / run-many / affected',
            signature: '<project>:<target> | -t <build|test|lint|audit> [--projects a,b] [--base main] [--parallel N]',
            notes: 'Cached workspace task runner with dependency-graph ordering and git-diff affected project filtering.',
          },
          {
            api: 'nulweld graph',
            signature: '[--format text|json|mermaid|html] [--out <file>]',
            notes: 'Visualizes workspace project dependencies and runtime boundaries in text, JSON, Mermaid, or HTML.',
          },
          {
            api: 'nulweld dev [project[:port]...]',
            signature: '[--all] [--port 4200] [--api <entry>] [--api-port 3000] [--ssr] [--proxy <url>] [--verbose]',
            notes: 'Workspace-graph multi-app dev watcher with compile-on-save code frames, CSS hot-swap, browser error overlay, and interactive TTY shortcuts.',
          },
          {
            api: 'nulweld server <project|entry>',
            signature: '[--watch] [--port 3000] [--decorators] [--verbose]',
            notes: 'Runs a @nulweld/server backend with auto-loaded TypeScript decorator lowering and graph-aware watch restarts.',
          },
          {
            api: 'nulweld build [dir]',
            signature: '[--out dist] [--api <entry>]',
            notes: 'Emits standalone production ESM, compiled CSS, rewritten Import Maps, and optional lowered API bundle.',
          },
          {
            api: 'nulweld db:*',
            signature: 'db:generate | db:migrate | db:revert | db:status | db:seed',
            notes: 'Zero-dep ORM migration generator, runner, status checker, and seeder CLI.',
          },
          {
            api: 'nulweld audit [dir]',
            signature: 'Exit code 0 on pass, 1 on violations',
            notes: 'Enforces 0 external deps, 0 node_modules, 0 lockfiles, and strict Browser/Node runtime boundaries.',
          },
        ],
      },
      {
        id: 'production-build',
        heading: 'Production Static & Full-Stack Deployment',
        paragraphs: [
          'Running build compiles every .tsx, .ts, and .scss file ahead of time, vendors local @nulweld/* runtime modules into dist/, verifies zero broken imports, and optionally lowers your backend TypeScript decorators into pure Node 24 JavaScript.',
        ],
        code: {
          title: 'Production Workflow',
          language: 'bash',
          source: `# 1. Verify zero-dep invariants and runtime boundaries
npm run audit

# 2. Run the entire zero-dep node:test suite
npm test

# 3. Build static frontend + lowered backend API into dist/apps/*
node packages/cli/nulweld.mjs build demo
node packages/cli/nulweld.mjs build erp-api`,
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
