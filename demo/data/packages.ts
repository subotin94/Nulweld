export type PackageLayer = 'browser' | 'isomorphic' | 'backend' | 'tooling';

export interface NulweldPackageMeta {
  readonly id: string;
  readonly name: string;
  readonly dir: string;
  readonly layer: PackageLayer;
  readonly runtime: 'Browser & SSR' | 'Isomorphic' | 'Node 24+' | 'CLI & Build';
  readonly icon: string;
  readonly badgeStatus: 'primary' | 'success' | 'info' | 'warning';
  readonly summary: string;
  readonly docSlug: string;
  readonly routeLink?: string;
  readonly keyExports: readonly string[];
  readonly dependsOn: readonly string[];
  readonly highlights: readonly string[];
}

export const NULWELD_PACKAGES: readonly NulweldPackageMeta[] = [
  {
    id: 'core',
    name: '@nulweld/web',
    dir: 'packages/core',
    layer: 'browser',
    runtime: 'Browser & SSR',
    icon: 'zap',
    badgeStatus: 'primary',
    summary:
      'Reactive runtime core: fine-grained Signals, keyed VDOM, Class Components & decorators, unified inject(), ErrorBoundary/Portal/Show/For, SSR & Hydration.',
    docSlug: 'core-signals',
    keyExports: [
      'signal',
      'computed',
      'effect',
      'batch',
      'createApp',
      'Component',
      '@Signal',
      '@Computed',
      'inject',
      'ErrorBoundary',
      'Portal',
      'Show',
      'For',
      'createId',
      'renderToString',
      'hydrate',
    ],
    dependsOn: [],
    highlights: ['0 external deps', 'Keyed LIS reconciliation', 'Deterministic SSR hydration'],
  },
  {
    id: 'router',
    name: '@nulweld/router',
    dir: 'packages/router',
    layer: 'browser',
    runtime: 'Browser & SSR',
    icon: 'globe',
    badgeStatus: 'info',
    summary:
      'Signal-reactive SPA router supporting history/hash/memory modes, dynamic params, nested layouts, async route loaders, and navigation guards.',
    docSlug: 'router-i18n-http',
    keyExports: ['createRouter', 'RouterView', 'Link', 'ROUTER_TOKEN'],
    dependsOn: ['core'],
    highlights: ['Lazy ESM code-splitting', 'Abortable loaders', 'SSR memory mode'],
  },
  {
    id: 'i18n',
    name: '@nulweld/i18n',
    dir: 'packages/i18n',
    layer: 'browser',
    runtime: 'Browser & SSR',
    icon: 'book',
    badgeStatus: 'info',
    summary:
      'Signal-reactive internationalization plugin with nested translation keys, interpolation, fallback locales, and native Intl currency/date/number formatters.',
    docSlug: 'router-i18n-http',
    keyExports: ['createI18n', 'I18N_TOKEN'],
    dependsOn: ['core'],
    highlights: ['Zero locale bundles', 'Instant reactive locale switching', 'Native Intl APIs'],
  },
  {
    id: 'http',
    name: '@nulweld/http',
    dir: 'packages/http',
    layer: 'browser',
    runtime: 'Browser & SSR',
    icon: 'code',
    badgeStatus: 'info',
    summary:
      'Native-fetch HTTP client and typed full-stack RPC proxy with AbortController timeouts, path interpolation, interceptors, and HttpError diagnostics.',
    docSlug: 'router-i18n-http',
    keyExports: ['createHttpClient', 'createTypedClient', 'HTTP_TOKEN', 'TYPED_HTTP_TOKEN', 'HttpError', 'interpolatePath'],
    dependsOn: ['core'],
    highlights: ['End-to-end typed RPC', 'AbortController timeouts', 'Zero axios/ky needed'],
  },
  {
    id: 'ui',
    name: '@nulweld/ui',
    dir: 'packages/ui',
    layer: 'browser',
    runtime: 'Browser & SSR',
    icon: 'cube',
    badgeStatus: 'primary',
    summary:
      '30 1:1 Fluent Nulweld UI components, Light/Dark ThemeService, native <dialog> modal host, and zero-CDK Toast/Select/Datepicker/Tree/VirtualScroll overlays.',
    docSlug: 'getting-started',
    routeLink: '/components',
    keyExports: [
      'nulweldUI',
      'THEME_TOKEN',
      'DIALOG_TOKEN',
      'TOAST_TOKEN',
      'RcButton',
      'RcTable',
      'RcAutocomplete',
      'RcDatepicker',
      'RcFileUpload',
      'RcTree',
      'RcVirtualScroll',
      'RcInfiniteScroll',
    ],
    dependsOn: ['core', 'styles'],
    highlights: ['30/30 Fluent parity', 'Signal prop unwrapping', 'WAI-ARIA keyboard nav'],
  },
  {
    id: 'styles',
    name: '@nulweld/styles',
    dir: 'packages/styles',
    layer: 'browser',
    runtime: 'Browser & SSR',
    icon: 'palette',
    badgeStatus: 'success',
    summary:
      'Pure native CSS design system compiled from @resolve-components/theme SCSS: 775 Fluent Light & Dark custom properties and 30 @layer component stylesheets.',
    docSlug: 'getting-started',
    routeLink: '/playground?tab=tokens',
    keyExports: ['nulweld-styles.css', 'tokens.css', 'bridge.css', 'components/rc-*.css'],
    dependsOn: [],
    highlights: ['775 CSS custom properties', '30 component stylesheets', 'CSS @layer cascade'],
  },
  {
    id: 'schema',
    name: '@nulweld/schema',
    dir: 'packages/schema',
    layer: 'isomorphic',
    runtime: 'Isomorphic',
    icon: 'shield',
    badgeStatus: 'success',
    summary:
      'Isomorphic runtime validation supporting both fluent s.* builders and class-validator/class-transformer DTO decorators, Standard Schema v1, and JSON Schema export.',
    docSlug: 'schema-validation',
    routeLink: '/playground?tab=schema',
    keyExports: [
      's',
      'plainToInstance',
      'validate',
      'classToSchema',
      '@IsString',
      '@MinLength',
      '@IsEnum',
      '@ValidateNested',
      '~standard',
    ],
    dependsOn: [],
    highlights: ['Browser + Node shared DTOs', 'Standard Schema v1', 'Draft 2020-12 JSON Schema'],
  },
  {
    id: 'server',
    name: '@nulweld/server',
    dir: 'packages/server',
    layer: 'backend',
    runtime: 'Node 24+',
    icon: 'server',
    badgeStatus: 'warning',
    summary:
      'NestJS-inspired Node 24 backend framework: DI modules, Radix+URLPattern router, HTTP/1.1 & HTTP/2, Guards/Pipes/Interceptors, JWT/RBAC, SSE, and RFC 6455 WebSockets.',
    docSlug: 'server-kernel',
    keyExports: [
      'createServer',
      '@Module',
      '@Controller',
      '@Injectable',
      '@Get',
      '@Post',
      'AuthModule',
      'HealthModule',
      'OrmModule',
      'securityHeaders',
      'rateLimit',
    ],
    dependsOn: ['schema', 'orm'],
    highlights: ['NestJS-style DI & Modules', 'Native RFC 6455 WebSockets', 'Zero express/fastify'],
  },
  {
    id: 'orm',
    name: '@nulweld/orm',
    dir: 'packages/orm',
    layer: 'backend',
    runtime: 'Node 24+',
    icon: 'database',
    badgeStatus: 'warning',
    summary:
      'TypeORM-inspired Data Mapper ORM for Node 24 with @Entity/@Column/@ManyToOne/@OneToMany decorators, QueryBuilder, parameterized sql tag, ALS transactions, and SQLite/PG/MySQL.',
    docSlug: 'orm-database',
    keyExports: [
      'DataSource',
      'Repository',
      '@Entity',
      '@Column',
      '@PrimaryGeneratedColumn',
      '@ManyToOne',
      '@OneToMany',
      'sql',
      'eq',
    ],
    dependsOn: [],
    highlights: ['Built-in node:sqlite driver', 'AsyncLocalStorage transactions', 'Parameterized SQL always'],
  },
  {
    id: 'devtools',
    name: '@nulweld/devtools',
    dir: 'packages/devtools',
    layer: 'backend',
    runtime: 'Node 24+',
    icon: 'layers',
    badgeStatus: 'info',
    summary:
      'Opt-in Nulweld UI Fluent Developer Portal mounted at /__devtools: interactive API Explorer with schema-driven Try-It-Out, ORM Entity Graph, and DI Module Inspector.',
    docSlug: 'devtools-admin',
    keyExports: ['DevToolsModule'],
    dependsOn: ['server', 'orm', 'schema', 'ui', 'styles'],
    highlights: ['Disabled in production by default', 'Live Try-It-Out forms', 'ORM relation graph'],
  },
  {
    id: 'admin',
    name: '@nulweld/admin',
    dir: 'packages/admin',
    layer: 'backend',
    runtime: 'Node 24+',
    icon: 'settings',
    badgeStatus: 'warning',
    summary:
      'Opt-in, security-hardened, extendable Nulweld UI Admin Database Panel at /admin with mandatory authGuard, server-side hiddenFields/readOnlyFields, and audit hooks.',
    docSlug: 'devtools-admin',
    keyExports: ['AdminModule', 'defineAdminResource'],
    dependsOn: ['server', 'orm', 'schema', 'ui', 'styles'],
    highlights: ['Mandatory RBAC authGuard', 'Field-level redaction', 'Audit trail hooks'],
  },
  {
    id: 'cli',
    name: '@nulweld/cli',
    dir: 'packages/cli',
    layer: 'tooling',
    runtime: 'CLI & Build',
    icon: 'terminal',
    badgeStatus: 'primary',
    summary:
      'Unified zero-dep CLI: project scaffolder (init), native TSX/Decorator & SCSS compilers, dev server + WS/API proxy, production build, db:* migrations, test runner, and audit.',
    docSlug: 'cli-deployment',
    keyExports: ['initProject', 'startDevServer', 'buildProject', 'auditProject', 'compileTsx', 'compileScss'],
    dependsOn: ['core', 'server', 'orm'],
    highlights: ['Zero Vite/Webpack/esbuild', 'Native TSX & SCSS compilers', 'Strict zero-dep auditor'],
  },
];

export function getPackageById(id: string): NulweldPackageMeta | undefined {
  return NULWELD_PACKAGES.find((p) => p.id === id);
}
