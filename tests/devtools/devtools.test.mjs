// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AuthGuard,
  AuthModule,
  JwtService,
  OrmModule,
  Public,
  RequireAnyPermission,
  RequirePermissions,
  RequireRoles,
  Scope,
  createServer,
  defineController,
  defineModule,
  defineService,
  inject,
  route,
} from '../../packages/server/index.js';
import { s } from '../../packages/schema/index.js';
import {
  DataSource,
  col,
  defineEntity,
  index,
} from '../../packages/orm/index.js';
import { h, renderToString } from '../../packages/core/index.js';
import {
  DevToolsModule,
  DevToolsService,
  buildDevToolsManifest,
  createDevToolsAssetMiddleware,
  escapeHtml,
  isUnsafeAssetPath,
  renderDevToolsHtml,
  resolveDevToolsAsset,
  safeSerializeJson,
  sanitizeForJson,
  serveDevToolsAssetResponse,
} from '../../packages/devtools/index.js';
import {
  DevToolsApp,
  isSameOriginTarget,
  mergeHeadersCaseInsensitive,
  normalizeBearerToken,
} from '../../packages/devtools/client/app.js';
import {
  buildExampleValue,
  coerceFormInput,
  extractPathParamNames,
  extractPathParams,
  formatSchemaType,
  validateDescriptorValue,
} from '../../packages/devtools/client/schema-form.js';
import {
  buildResolvedUrl,
  generateCurlSnippet,
  generateFetchSnippet,
  generateNulweldHttpSnippet,
} from '../../packages/devtools/client/snippets.js';
import {
  computeDiGraphLayout,
  computeOrmGraphLayout,
} from '../../packages/devtools/client/graph-layout.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEVTOOLS_PKG_DIR = path.resolve(__dirname, '../../packages/devtools');

// ============================================================================
// Sample Domain Entities, Services, Controllers, and Migrations
// ============================================================================

function buildSampleEntities() {
  const ProfileEntity = defineEntity({
    name: 'Profile',
    table: 'profiles',
    columns: {
      id: col.uuid().primaryKey().generated('uuidv7'),
      bio: col.text().nullable(),
    },
    relations: (r) => ({
      customer: r.oneToOne(() => CustomerEntity, { mappedBy: 'profile' }),
    }),
  });

  const TagEntity = defineEntity({
    name: 'Tag',
    table: 'tags',
    columns: {
      id: col.uuid().primaryKey().generated('uuidv7'),
      slug: col.varchar(64).notNull().unique(),
    },
    relations: (r) => ({
      orders: r.manyToMany(() => OrderEntity, { mappedBy: 'tags' }),
    }),
  });

  const CustomerEntity = defineEntity({
    name: 'Customer',
    table: 'customers',
    columns: {
      id: col.uuid().primaryKey().generated('uuidv7'),
      email: col.varchar(160).notNull().unique(),
      fullName: col.varchar(120).notNull(),
      secretHash: col.text().nullable().select(false),
      createdAt: col.createdAt(),
    },
    relations: (r) => ({
      profile: r.oneToOne(() => ProfileEntity, { foreignKey: 'profileId', onDelete: 'SET NULL' }),
      orders: r.oneToMany(() => OrderEntity, { mappedBy: 'customer' }),
    }),
    indexes: () => [
      index('idx_customers_email', ['email'], { unique: true }),
    ],
  });

  const OrderEntity = defineEntity({
    name: 'Order',
    table: 'orders',
    columns: {
      id: col.uuid().primaryKey().generated('uuidv7'),
      orderNumber: col.varchar(64).notNull(),
      status: col.enum(['draft', 'confirmed', 'shipped']).default('draft'),
      totalAmount: col.decimal(12, 2).default('0.00'),
      notes: col.text().nullable(),
      version: col.version(),
      createdAt: col.createdAt(),
      updatedAt: col.updatedAt(),
      deletedAt: col.deletedAt(),
    },
    relations: (r) => ({
      customer: r.manyToOne(() => CustomerEntity, { foreignKey: 'customerId', onDelete: 'RESTRICT' }),
      tags: r.manyToMany(() => TagEntity, { joinTable: 'order_tags' }),
    }),
    indexes: () => [
      index('idx_orders_status', ['status']),
      index('uq_orders_number', ['orderNumber'], { unique: true }),
    ],
  });

  return { ProfileEntity, TagEntity, CustomerEntity, OrderEntity };
}

function buildSampleAppModule(devToolsOpts = {}, ormOpts = null) {
  const CreateOrderSchema = s.object({
    orderNumber: s.string().min(3).max(64).describe('Unique order reference').example('ORD-2026-001'),
    customerEmail: s.string().email().describe('Customer email address'),
    status: s.enum(['draft', 'confirmed', 'shipped']).default('draft'),
    priority: s.number().int().min(1).max(5).optional(),
    notes: s.string().nullable().optional(),
  });

  const ListOrdersQuery = s.object({
    page: s.coerce.number().int().min(1).default(1),
    pageSize: s.coerce.number().int().min(1).max(100).default(20),
    status: s.enum(['draft', 'confirmed', 'shipped']).optional(),
  });

  const OrderIdParams = s.object({
    id: s.string().uuid().describe('Order UUID'),
  });

  const HeadersSchema = s.object({
    'x-tenant-id': s.string().min(1).optional(),
  });

  class OrdersService {
    list() {
      return [{ id: '1', orderNumber: 'ORD-1' }];
    }
  }

  const RequestTrackerService = defineService({
    name: 'RequestTrackerService',
    scope: Scope.REQUEST,
    setup: () => ({ id: Math.random() }),
  });

  const TransientHelperService = defineService({
    name: 'TransientHelperService',
    scope: Scope.TRANSIENT,
    setup: () => ({ created: Date.now() }),
  });

  const OrdersController = defineController('/api/orders', {
    name: 'OrdersController',
    tags: ['Orders'],
    guards: [AuthGuard],
    setup() {
      const svc = inject(OrdersService);
      return {
        list: route.get('/', {
          summary: 'List orders',
          description: 'Returns paginated orders for the tenant.',
          query: ListOrdersQuery,
          headersSchema: HeadersSchema,
          guards: [RequirePermissions('orders.read')],
          handler: () => ({ items: svc.list(), total: 1 }),
        }),
        getOne: route.get('/:id', {
          summary: 'Get order by ID',
          params: OrderIdParams,
          guards: [RequireAnyPermission('orders.read', 'orders.admin')],
          handler: ({ params }) => ({ id: params.id }),
        }),
        create: route.post('/', {
          summary: 'Create order',
          status: 201,
          body: CreateOrderSchema,
          guards: [RequireRoles('ADMIN', 'OPERATOR'), RequirePermissions('orders.write')],
          handler: ({ body }) => ({ id: '01950a10-0000-7000-8000-000000000099', ...body }),
        }),
        remove: route.delete('/:id', {
          summary: 'Delete order',
          params: OrderIdParams,
          guards: [RequireRoles('ADMIN')],
          handler: ({ params }) => ({ deleted: params.id }),
        }),
      };
    },
  });

  const StatusController = defineController('/api/status', {
    name: 'StatusController',
    tags: ['System'],
    setup() {
      return {
        ping: route.get('/ping', {
          summary: 'Public health ping',
          public: true,
          guards: [Public()],
          handler: () => ({ ok: true }),
        }),
      };
    },
  });

  const OrdersModule = defineModule({
    name: 'OrdersModule',
    controllers: [OrdersController],
    providers: [OrdersService, RequestTrackerService, TransientHelperService],
    exports: [OrdersService],
  });

  const imports = [
    AuthModule.forRoot({ jwt: { secret: 'test-devtools-secret' } }),
    OrdersModule,
    DevToolsModule.forRoot(devToolsOpts),
  ];
  if (ormOpts) {
    imports.unshift(OrmModule.forRoot(ormOpts));
  }

  return defineModule({
    name: 'AppModule',
    imports,
    controllers: [StatusController],
  });
}

// ============================================================================
// 1. Production Safety Guard & Mounting Options
// ============================================================================

describe('DevToolsModule — Production Disabled-By-Default Guard & Mount Options', () => {
  it('mounts zero routes when NODE_ENV === "production" by default', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const AppModule = buildSampleAppModule();
      const app = await createServer(AppModule, { logger: { level: 'silent' } });
      try {
        const htmlRes = await app.fetch('/__devtools');
        assert.equal(htmlRes.status, 404);

        const manifestRes = await app.fetch('/__devtools/api/manifest.json');
        assert.equal(manifestRes.status, 404);

        const assetRes = await app.fetch('/__devtools/assets/devtools/client/app.js');
        assert.equal(assetRes.status, 404);

        // User routes still work normally
        const pingRes = await app.fetch('/api/status/ping');
        assert.equal(pingRes.status, 200);
      } finally {
        await app.close();
      }
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  it('mounts routes in production ONLY when enabled: true is explicitly passed', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const AppModule = buildSampleAppModule({ enabled: true, title: 'Prod Override Explorer' });
      const app = await createServer(AppModule, { logger: { level: 'silent' } });
      try {
        const htmlRes = await app.fetch('/__devtools');
        assert.equal(htmlRes.status, 200);
        const html = await htmlRes.text();
        assert.match(html, /Prod Override Explorer/);

        const manifestRes = await app.fetch('/__devtools/api/manifest.json');
        assert.equal(manifestRes.status, 200);
        const manifest = await manifestRes.json();
        assert.equal(manifest.meta.title, 'Prod Override Explorer');
      } finally {
        await app.close();
      }
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  it('mounts zero routes in development when enabled: false', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try {
      const AppModule = buildSampleAppModule({ enabled: false });
      const app = await createServer(AppModule, { logger: { level: 'silent' } });
      try {
        assert.equal((await app.fetch('/__devtools')).status, 404);
        assert.equal((await app.fetch('/__devtools/api/manifest.json')).status, 404);
      } finally {
        await app.close();
      }
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  it('does NOT bypass global AuthGuard when guards is omitted; requires explicit public: true opt-in', async () => {
    // 1. Without `public: true`, global AuthGuard MUST protect DevTools routes (401 unauthenticated, 200 with JWT)
    const GuardedApp = buildSampleAppModule({
      path: '/internal/docs',
      enabled: true,
      title: 'Guarded Custom Path Portal',
    });
    const app = await createServer(GuardedApp, { logger: { level: 'silent' }, autoInit: false });
    app.useGlobalGuards(AuthGuard);
    await app.init();

    try {
      assert.equal((await app.fetch('/api/orders')).status, 401);
      assert.equal((await app.fetch('/internal/docs')).status, 401);
      assert.equal((await app.fetch('/internal/docs/api/manifest.json')).status, 401);
      assert.equal((await app.fetch('/internal/docs/assets/devtools/client/app.js')).status, 401);
      assert.equal((await app.fetch('/internal/docs/client/app.js')).status, 401);

      const jwt = app.get(JwtService);
      const authHeader = { authorization: `Bearer ${jwt.sign({ sub: 'dev-1', role: 'ADMIN' })}` };

      const portalRes = await app.fetch('/internal/docs', { headers: authHeader });
      assert.equal(portalRes.status, 200);
      const html = await portalRes.text();
      assert.ok(html.includes('/internal/docs/assets/devtools/client/app.js'));
      assert.ok(html.includes('/internal/docs/api/manifest.json'));

      const manifestRes = await app.fetch('/internal/docs/api/manifest.json', { headers: authHeader });
      assert.equal(manifestRes.status, 200);
      const manifest = await manifestRes.json();
      assert.equal(manifest.meta.basePath, '/internal/docs');

      const cssRes = await app.fetch('/internal/docs/assets/devtools/client/devtools.css', { headers: authHeader });
      assert.equal(cssRes.status, 200);
    } finally {
      await app.close();
    }

    // 2. Explicit `public: true` opts DevTools into bypassing global AuthGuard
    const PublicApp = buildSampleAppModule({
      path: '/internal/docs',
      enabled: true,
      public: true,
      title: 'Explicit Public Portal',
    });
    const publicApp = await createServer(PublicApp, { logger: { level: 'silent' }, autoInit: false });
    publicApp.useGlobalGuards(AuthGuard);
    await publicApp.init();

    try {
      assert.equal((await publicApp.fetch('/api/orders')).status, 401);
      assert.equal((await publicApp.fetch('/internal/docs')).status, 200);
      assert.equal((await publicApp.fetch('/internal/docs/api/manifest.json')).status, 200);
    } finally {
      await publicApp.close();
    }
  });

  it('disables DevTools in DevToolsService.onModuleInit() when NODE_ENV flips to production after forRoot()', async () => {
    const prevEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'development';
      // Call forRoot() BEFORE NODE_ENV switches to production (simulates late .env load)
      const AppModule = buildSampleAppModule({ title: 'Late Prod Flip' });
      process.env.NODE_ENV = 'production';
      const app = await createServer(AppModule, { logger: { level: 'silent' } });
      try {
        assert.equal((await app.fetch('/__devtools')).status, 404);
        assert.equal((await app.fetch('/__devtools/api/manifest.json')).status, 404);
        assert.equal((await app.fetch('/__devtools/assets/devtools/client/app.js')).status, 404);
      } finally {
        await app.close();
      }
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  it('enforces custom guards option when provided to DevToolsModule.forRoot', async () => {
    const DenyGuard = { canActivate: () => false };
    const AppModule = buildSampleAppModule({
      enabled: true,
      guards: [DenyGuard],
    });
    const app = await createServer(AppModule, { logger: { level: 'silent' } });
    try {
      assert.equal((await app.fetch('/__devtools')).status, 403);
      assert.equal((await app.fetch('/__devtools/api/manifest.json')).status, 403);
      assert.equal((await app.fetch('/__devtools/assets/devtools/client/app.js')).status, 403);
      assert.equal((await app.fetch('/__devtools/client/app.js')).status, 403);
      // Traversal still returns 403 before route normalization
      assert.equal((await app.fetch('/__devtools/assets/../../package.json')).status, 403);
    } finally {
      await app.close();
    }
  });

  it('enforces app-wide global guards on /assets/* and /client/* without middleware bypass', async () => {
    const AppModule = buildSampleAppModule({ enabled: true });
    const app = await createServer(AppModule, { logger: { level: 'silent' }, autoInit: false });
    app.useGlobalGuards({ canActivate: () => false });
    await app.init();
    try {
      assert.equal((await app.fetch('/__devtools')).status, 403);
      assert.equal((await app.fetch('/__devtools/api/manifest.json')).status, 403);
      assert.equal((await app.fetch('/__devtools/assets/devtools/client/app.js')).status, 403);
      assert.equal((await app.fetch('/__devtools/client/app.js')).status, 403);
      assert.equal((await app.fetch('/__devtools/assets/styles/nulweld-styles.css')).status, 403);
    } finally {
      await app.close();
    }
  });
});

// ============================================================================
// 2. Live Manifest Introspection (Routes + Schemas + ORM + Migrations + DI)
// ============================================================================

describe('DevToolsModule — Live Introspection Manifest (/api/manifest.json)', () => {
  it('serializes routes, @nulweld/schema descriptors, RBAC metadata, ORM entities/relations/migrations, and DI graph', async () => {
    const { ProfileEntity, TagEntity, CustomerEntity, OrderEntity } = buildSampleEntities();

    const migration1 = {
      name: '20260101000001_init_schema',
      async up(schema) {
        schema.createTable('demo_audit', (t) => {
          t.int('id').primaryKey().autoIncrement();
          t.varchar('action', 64).notNull();
        });
      },
      async down(schema) {
        schema.dropTable('demo_audit');
      },
    };
    const migration2 = {
      name: '20260102000002_add_notes',
      async up(schema) {
        schema.addColumn('demo_audit', 'notes', { kind: 'text', nullable: true });
      },
      async down(schema) {
        schema.dropColumn('demo_audit', 'notes');
      },
    };

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      name: 'orders-db',
      entities: [ProfileEntity, TagEntity, CustomerEntity, OrderEntity],
      migrations: [migration1, migration2],
      synchronize: true,
    });
    await ds.initialize();
    // Apply only first migration so we observe 1 applied + 1 pending
    await ds.runMigrations({ to: '20260101000001_init_schema' });

    const AppModule = buildSampleAppModule(
      {
        enabled: true,
        title: 'Orders API Portal',
        personas: [{ label: 'Admin Dev', token: 'dev-jwt-token', headers: { 'X-Tenant-Id': 't1' } }],
      },
      { dataSource: ds, autoInitialize: false }
    );

    const app = await createServer(AppModule, { logger: { level: 'silent' } });
    try {
      const res = await app.fetch('/__devtools/api/manifest.json');
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /application\/json/);
      assert.equal(res.headers.get('cache-control'), 'no-store');

      const manifest = await res.json();

      // --- Meta & Personas ---
      assert.equal(manifest.meta.title, 'Orders API Portal');
      assert.equal(manifest.meta.basePath, '/__devtools');
      assert.equal(manifest.personas.length, 1);
      assert.equal(manifest.personas[0].label, 'Admin Dev');

      // --- Routes & Grouped Modules -> Controllers -> Routes ---
      assert.equal(manifest.routes.length, 5); // 4 OrdersController + 1 StatusController (DevToolsController excluded)
      assert.ok(manifest.routes.every((r) => r.controller !== 'DevToolsController'));

      const ordersGroup = manifest.routeGroups.find((g) => g.module === 'OrdersModule');
      assert.ok(ordersGroup);
      assert.equal(ordersGroup.routeCount, 4);
      assert.equal(ordersGroup.controllers[0].name, 'OrdersController');

      const createRoute = manifest.routes.find((r) => r.method === 'POST' && r.fullPath === '/api/orders');
      assert.ok(createRoute);
      assert.equal(createRoute.summary, 'Create order');
      assert.equal(createRoute.status, 201);
      assert.deepEqual(createRoute.tags, ['Orders']);
      assert.deepEqual(createRoute.roles, ['ADMIN', 'OPERATOR']);
      assert.deepEqual(createRoute.permissions, ['orders.write']);
      assert.ok(createRoute.guards.includes('AuthGuard'));
      assert.equal(createRoute.schemas.body.kind, 'object');
      assert.equal(createRoute.schemas.body.fields.orderNumber.kind, 'string');
      assert.equal(createRoute.schemas.body.fields.orderNumber.description, 'Unique order reference');
      assert.equal(createRoute.schemas.body.fields.orderNumber.example, 'ORD-2026-001');
      assert.equal(createRoute.schemas.body.fields.customerEmail.constraints.format, 'email');
      assert.deepEqual(createRoute.schemas.body.fields.status.values, ['draft', 'confirmed', 'shipped']);

      const listRoute = manifest.routes.find((r) => r.method === 'GET' && r.fullPath === '/api/orders');
      assert.ok(listRoute);
      assert.equal(listRoute.schemas.query.fields.page.coerce, true);
      assert.equal(listRoute.schemas.query.fields.page.default, 1);
      assert.equal(listRoute.schemas.headers.fields['x-tenant-id'].optional, true);

      const getOneRoute = manifest.routes.find((r) => r.method === 'GET' && r.fullPath === '/api/orders/:id');
      assert.ok(getOneRoute);
      assert.equal(getOneRoute.schemas.params.fields.id.constraints.format, 'uuid');
      assert.deepEqual(getOneRoute.anyPermissions, ['orders.read', 'orders.admin']);

      const pingRoute = manifest.routes.find((r) => r.fullPath === '/api/status/ping');
      assert.ok(pingRoute);
      assert.equal(pingRoute.isPublic, true);

      // --- ORM Entities, Column Flags, Relation Edges (1:1, N:1, 1:N, N:M), Migrations ---
      assert.equal(manifest.orm.connected, true);
      assert.equal(manifest.orm.dataSource, 'orders-db');
      assert.equal(manifest.orm.dialect, 'sqlite');
      assert.equal(manifest.orm.entities.length, 4);

      const orderEnt = manifest.orm.entities.find((e) => e.name === 'Order');
      assert.ok(orderEnt);
      assert.equal(orderEnt.table, 'orders');
      assert.equal(orderEnt.softDelete, true);
      assert.equal(orderEnt.versioned, true);

      const idCol = orderEnt.columns.find((c) => c.propertyName === 'id');
      assert.equal(idCol.primary, true);
      const fkCol = orderEnt.columns.find((c) => c.propertyName === 'customerId');
      assert.equal(fkCol.isForeignKey, true);
      assert.equal(fkCol.foreignKey, true);
      assert.equal(fkCol.references.table, 'customers');
      const statusCol = orderEnt.columns.find((c) => c.propertyName === 'status');
      assert.equal(statusCol.indexed, true);
      assert.ok(statusCol.indexNames.includes('idx_orders_status'));
      const notesCol = orderEnt.columns.find((c) => c.propertyName === 'notes');
      assert.equal(notesCol.nullable, true);
      const delCol = orderEnt.columns.find((c) => c.propertyName === 'deletedAt');
      assert.equal(delCol.softDelete, true);
      assert.equal(delCol.isDeletedAt, true);
      const verCol = orderEnt.columns.find((c) => c.propertyName === 'version');
      assert.equal(verCol.version, true);
      assert.equal(verCol.isVersion, true);

      const custEnt = manifest.orm.entities.find((e) => e.name === 'Customer');
      const emailCol = custEnt.columns.find((c) => c.propertyName === 'email');
      assert.equal(emailCol.unique, true);
      const hiddenCol = custEnt.columns.find((c) => c.propertyName === 'secretHash');
      assert.equal(hiddenCol.select, false);

      // All 4 relation cardinalities present in relation edges
      const cardinalities = new Set(manifest.orm.relations.map((e) => e.cardinality));
      assert.ok(cardinalities.has('1:1'), 'Expected 1:1 relation edge');
      assert.ok(cardinalities.has('N:1'), 'Expected N:1 relation edge');
      assert.ok(cardinalities.has('1:N'), 'Expected 1:N relation edge');
      assert.ok(cardinalities.has('N:M'), 'Expected N:M relation edge');

      // Migration status: 1 applied + 1 pending
      assert.equal(manifest.orm.migrations.available, true);
      assert.equal(manifest.orm.migrations.applied.length, 1);
      assert.equal(manifest.orm.migrations.applied[0].name, '20260101000001_init_schema');
      assert.equal(manifest.orm.migrations.pending.length, 1);
      assert.equal(manifest.orm.migrations.pending[0].name, '20260102000002_add_notes');
      assert.equal(manifest.orm.migrations.upToDate, false);

      // Apply remaining migration and verify live manifest reflects upToDate: true
      await ds.runMigrations();
      const res2 = await app.fetch('/__devtools/api/manifest.json');
      const manifest2 = await res2.json();
      assert.equal(manifest2.orm.migrations.applied.length, 2);
      assert.equal(manifest2.orm.migrations.pending.length, 0);
      assert.equal(manifest2.orm.migrations.upToDate, true);

      // --- DI Module Graph ---
      assert.equal(manifest.di.rootModule, 'AppModule');
      const ordersDi = manifest.di.modules.find((m) => m.name === 'OrdersModule');
      assert.ok(ordersDi);
      assert.equal(ordersDi.global, false);
      assert.ok(ordersDi.exports.includes('OrdersService'));
      assert.ok(ordersDi.controllers.some((c) => c.name === 'OrdersController' && c.prefix === '/api/orders'));

      const scopes = Object.fromEntries(ordersDi.providers.map((p) => [p.token, p.scope]));
      assert.equal(scopes.OrdersService, 'SINGLETON');
      assert.equal(scopes.RequestTrackerService, 'REQUEST');
      assert.equal(scopes.TransientHelperService, 'TRANSIENT');
      assert.ok(manifest.di.summary.scopes.SINGLETON >= 1);
      assert.equal(manifest.di.summary.scopes.REQUEST, 1);
      assert.equal(manifest.di.summary.scopes.TRANSIENT, 1);
      assert.ok(manifest.di.edges.some((e) => e.from === 'AppModule' && e.to === 'OrdersModule'));

      // --- Render all 3 Nulweld UI Tabs via renderToString and verify key UI markers ---
      const apiView = renderToString(h(DevToolsApp, { initialManifest: manifest, initialTab: 'api' }));
      assert.ok(apiView.includes('API Explorer'));
      assert.ok(apiView.includes('OrdersController'));
      assert.ok(apiView.includes('/api/orders'));
      assert.ok(apiView.includes('orders.write'));
      assert.ok(apiView.includes('Bearer Token'));
      assert.ok(apiView.includes('@nulweld/http'));

      const ormView = renderToString(h(DevToolsApp, { initialManifest: manifest, initialTab: 'orm' }));
      assert.ok(ormView.includes('Entity &amp; Relation Graph'));
      assert.ok(ormView.includes('orders-db'));
      assert.ok(ormView.includes('SOFT DEL'));
      assert.ok(ormView.includes('VER'));
      assert.ok(ormView.includes('IDX'));
      assert.ok(ormView.includes('1:1'));
      assert.ok(ormView.includes('N:1'));
      assert.ok(ormView.includes('1:N'));
      assert.ok(ormView.includes('N:M'));

      const diView = renderToString(h(DevToolsApp, { initialManifest: manifest, initialTab: 'di' }));
      assert.ok(diView.includes('DI Module Dependency Graph'));
      assert.ok(diView.includes('OrdersModule'));
      assert.ok(diView.includes('SINGLETON'));
      assert.ok(diView.includes('REQUEST'));
      assert.ok(diView.includes('TRANSIENT'));
      assert.ok(diView.includes('GLOBAL'));
    } finally {
      await app.close();
    }
  });

  it('supports explicit dataSource option and gracefully reports empty ORM when no DataSource exists', async () => {
    // 1. No ORM at all
    const NoOrmModule = buildSampleAppModule({ enabled: true });
    const app1 = await createServer(NoOrmModule, { logger: { level: 'silent' } });
    try {
      const m = await (await app1.fetch('/__devtools/api/manifest.json')).json();
      assert.equal(m.orm.connected, false);
      assert.deepEqual(m.orm.entities, []);
      assert.deepEqual(m.orm.relations, []);
    } finally {
      await app1.close();
    }

    // 2. Explicit DataSource passed directly to DevToolsModule.forRoot({ dataSource })
    const ItemEntity = defineEntity({
      name: 'Item',
      table: 'items',
      columns: { id: col.int().primaryKey().autoIncrement(), title: col.varchar(80).notNull() },
    });
    const standaloneDs = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [ItemEntity],
      synchronize: true,
    });
    await standaloneDs.initialize();

    const ExplicitDsModule = buildSampleAppModule({ enabled: true, dataSource: standaloneDs });
    const app2 = await createServer(ExplicitDsModule, { logger: { level: 'silent' } });
    try {
      const m = await (await app2.fetch('/__devtools/api/manifest.json')).json();
      assert.equal(m.orm.connected, true);
      assert.equal(m.orm.entities.length, 1);
      assert.equal(m.orm.entities[0].name, 'Item');
    } finally {
      await app2.close();
      await standaloneDs.destroy();
    }
  });

  it('automatically infers globalPrefix and sanitizes non-JSON metadata safely', async () => {
    const circular = { label: 'circ' };
    circular.self = circular;

    const WeirdController = defineController('/widgets', {
      name: 'WeirdController',
      setup: () => ({
        weird: route.get('/', {
          summary: 'Weird meta route',
          meta: { big: 42n, fn: () => {}, circular },
          handler: () => ({ ok: true }),
        }),
      }),
    });

    const AppModule = defineModule({
      name: 'PrefixedAppModule',
      imports: [DevToolsModule.forRoot({ enabled: true })],
      controllers: [WeirdController],
    });

    const app = await createServer(AppModule, {
      globalPrefix: '/v2',
      logger: { level: 'silent' },
    });
    try {
      const res = await app.fetch('/v2/__devtools/api/manifest.json');
      assert.equal(res.status, 200);
      const manifest = await res.json();
      assert.equal(manifest.meta.basePath, '/v2/__devtools');
      const r = manifest.routes.find((x) => x.controller === 'WeirdController');
      assert.ok(r);
      assert.equal(r.fullPath, '/v2/widgets');
      assert.equal(r.meta.big, '42');
      assert.equal(r.meta.circular.self, '[Circular]');

      // Prefixed traversal attempt still rejected with 403 before URL normalization
      const travRes = await app.fetch('/v2/__devtools/assets/../../etc/passwd');
      assert.equal(travRes.status, 403);
    } finally {
      await app.close();
    }
  });
  it('preserves shared DAG objects in sanitizeForJson while marking true cycles [Circular]', () => {
    const shared = { tag: 'shared-meta', nested: [1, 2] };
    const dag = { a: shared, b: shared, list: [shared, shared] };
    const sanitizedDag = sanitizeForJson(dag);
    assert.deepEqual(sanitizedDag, {
      a: { tag: 'shared-meta', nested: [1, 2] },
      b: { tag: 'shared-meta', nested: [1, 2] },
      list: [
        { tag: 'shared-meta', nested: [1, 2] },
        { tag: 'shared-meta', nested: [1, 2] },
      ],
    });

    const cyc = { name: 'root' };
    cyc.self = cyc;
    const sanitizedCyc = sanitizeForJson(cyc);
    assert.equal(sanitizedCyc.name, 'root');
    assert.equal(sanitizedCyc.self, '[Circular]');
  });

  it('infers globalPrefix accurately when DevToolsModule is mounted at path: "/"', async () => {
    const PingController = defineController('/ping', {
      name: 'PingController',
      setup: () => ({
        ping: route.get('/', { handler: () => ({ ok: true }) }),
      }),
    });
    const AppModule = defineModule({
      name: 'RootMountApp',
      imports: [DevToolsModule.forRoot({ path: '/', enabled: true, title: 'Root Prefixed Portal' })],
      controllers: [PingController],
    });

    const app = await createServer(AppModule, {
      globalPrefix: '/v2',
      logger: { level: 'silent' },
    });
    try {
      const htmlRes = await app.fetch('/v2');
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes('href="/v2/assets/styles/nulweld-styles.css"'));
      assert.ok(html.includes('src="/v2/assets/devtools/client/app.js"'));
      assert.ok(html.includes('/v2/api/manifest.json'));

      const manifestRes = await app.fetch('/v2/api/manifest.json');
      assert.equal(manifestRes.status, 200);
      const manifest = await manifestRes.json();
      assert.equal(manifest.meta.basePath, '/v2');
      assert.ok(manifest.routes.some((r) => r.fullPath === '/v2/ping'));
    } finally {
      await app.close();
    }
  });

  it('caches fallback route introspection so repeated manifest polls do not re-invoke controller.setup()', async () => {
    let setupCalls = 0;
    const CountingController = defineController('/api/count', {
      name: 'CountingController',
      setup() {
        setupCalls += 1;
        return {
          get: route.get('/', { handler: () => ({ setupCalls }) }),
        };
      },
    });
    const AppModule = defineModule({
      name: 'CountingApp',
      imports: [DevToolsModule.forRoot({ enabled: true })],
      controllers: [CountingController],
    });

    const app = await createServer(AppModule, { logger: { level: 'silent' } });
    try {
      assert.equal(setupCalls, 1); // initial server RouteRegistry compile
      await app.fetch('/__devtools/api/manifest.json');
      const afterFirstPoll = setupCalls;
      assert.equal(afterFirstPoll, 1); // reuses entry.setupResult — setup() is NEVER executed twice
      await app.fetch('/__devtools/api/manifest.json');
      await app.fetch('/__devtools/api/manifest.json');
      await app.fetch('/__devtools/api/manifest.json');
      assert.equal(setupCalls, 1); // zero additional setup() executions across polls
    } finally {
      await app.close();
    }
  });

  it('supports defaultTheme: "dark" and includeInternalRoutes: true', async () => {
    const AppModule = buildSampleAppModule({
      enabled: true,
      defaultTheme: 'dark',
      includeInternalRoutes: true,
    });
    const app = await createServer(AppModule, { logger: { level: 'silent' } });
    try {
      const html = await (await app.fetch('/__devtools')).text();
      assert.match(html, /class="nc-theme-dark"/);

      const manifest = await (await app.fetch('/__devtools/api/manifest.json')).json();
      assert.ok(manifest.routes.some((r) => r.controller === 'DevToolsController'));
    } finally {
      await app.close();
    }
  });
});

// ============================================================================
// 3. HTML Shell, CSS & Client ESM Asset Serving + Path-Traversal Protection
// ============================================================================

describe('DevToolsModule — HTML Shell, Nulweld UI Assets & Path-Traversal Security', () => {
  it('serves HTML shell, Nulweld Styles Fluent Light/Dark CSS, and client ESM assets cleanly', async () => {
    const AppModule = buildSampleAppModule({ enabled: true, title: 'Nulweld Portal' });
    const app = await createServer(AppModule, { logger: { level: 'silent' } });
    try {
      const htmlRes = await app.fetch('/__devtools');
      assert.equal(htmlRes.status, 200);
      assert.match(htmlRes.headers.get('content-type') || '', /text\/html/);
      assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(htmlRes.headers.get('x-frame-options'), 'SAMEORIGIN');
      const csp = htmlRes.headers.get('content-security-policy') || '';
      assert.match(csp, /script-src 'self'/);
      assert.match(csp, /connect-src 'self'(?:;|$)/);
      assert.doesNotMatch(csp, /connect-src[^;]*https?:/);
      assert.match(csp, /frame-ancestors 'self'/);

      const html = await htmlRes.text();
      assert.match(html, /class="nc-theme-default"/);
      assert.match(html, /styles\/nulweld-styles\.css/);
      assert.match(html, /devtools\/client\/devtools\.css/);
      assert.match(html, /devtools\/client\/app\.js/);
      assert.doesNotMatch(html, /https?:\/\/(?:cdn|unpkg|jsdelivr|fonts\.googleapis)/i);
      // Zero inline <script> bodies
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);

      // Resolve-styles Fluent Light & Dark CSS
      const stylesRes = await app.fetch('/__devtools/assets/styles/nulweld-styles.css');
      assert.equal(stylesRes.status, 200);
      assert.match(stylesRes.headers.get('content-type') || '', /text\/css/);
      const stylesCss = await stylesRes.text();
      assert.ok(stylesCss.includes('.nc-theme-default'));
      assert.ok(stylesCss.includes('.nc-theme-dark'));

      // DevTools stylesheet uses CSS custom properties
      const dtCssRes = await app.fetch('/__devtools/assets/devtools/client/devtools.css');
      assert.equal(dtCssRes.status, 200);
      const dtCss = await dtCssRes.text();
      assert.ok(dtCss.includes('var(--background-basic-color-1)'));
      assert.ok(dtCss.includes('.nc-theme-dark'));

      // Client ESM modules & sibling @nulweld/web / @nulweld/components
      for (const assetPath of [
        '/__devtools/assets/devtools/client/app.js',
        '/__devtools/assets/devtools/client/schema-form.js',
        '/__devtools/assets/devtools/client/snippets.js',
        '/__devtools/assets/devtools/client/graph-layout.js',
        '/__devtools/assets/core/index.js',
        '/__devtools/assets/components/index.js',
        '/__devtools/client/app.js',
      ]) {
        const r = await app.fetch(assetPath);
        assert.equal(r.status, 200, `Expected 200 for ${assetPath}`);
        assert.match(r.headers.get('content-type') || '', /text\/javascript/);
        assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      }

      // ETag 304 & HEAD support
      const first = await app.fetch('/__devtools/assets/devtools/client/snippets.js');
      const etag = first.headers.get('etag');
      assert.ok(etag);
      const cached = await app.fetch('/__devtools/assets/devtools/client/snippets.js', {
        headers: { 'if-none-match': etag },
      });
      assert.equal(cached.status, 304);

      const headRes = await app.fetch('/__devtools/assets/devtools/client/snippets.js', { method: 'HEAD' });
      assert.equal(headRes.status, 200);
      assert.equal(await headRes.text(), '');

      // Also verify Web Request object form (full URL in ctx.rawUrl)
      const fullReqRes = await app.fetch(new Request('http://nulweld.local/__devtools/assets/devtools/client/app.js'));
      assert.equal(fullReqRes.status, 200);

      // Unknown valid-scope .js returns 404
      const missingRes = await app.fetch('/__devtools/assets/devtools/client/nonexistent.js');
      assert.equal(missingRes.status, 404);
    } finally {
      await app.close();
    }
  });

  it('rejects all path-traversal, encoded traversal, null byte, dotfile, disallowed scope/extension, and symlink escapes with 403', async (t) => {
    const AppModule = buildSampleAppModule({ enabled: true });
    const app = await createServer(AppModule, { logger: { level: 'silent' } });
    try {
      const attackPaths = [
        '/__devtools/assets/../../package.json',
        '/__devtools/assets/devtools/client/../../../package.json',
        '/__devtools/assets/devtools/client/../index.js',
        '/__devtools/assets/devtools/client/%2e%2e/index.js',
        '/__devtools/assets/devtools/client/%252e%252e/index.js',
        '/__devtools/assets/devtools/client/..%5cindex.js',
        '/__devtools/assets/devtools/client/app.js%00.css',
        '/__devtools/assets/devtools/client/.env',
        '/__devtools/assets/devtools/client/%2eenv',
        '/__devtools/assets/devtools/client/%2esecret.js',
        '/__devtools/assets/devtools%2fclient/app.js',
        '/__devtools/assets/core/package.json',
        '/__devtools/assets/core/index.d.ts',
        '/__devtools/assets/core/AGENTS.md',
        '/__devtools/assets/server/index.js',
        '/__devtools/assets/orm/index.js',
        '/__devtools/client/../index.js',
        '/__devtools/client/%2e%2e/assets.js',
      ];

      for (const p of attackPaths) {
        const res = await app.fetch(p);
        assert.equal(res.status, 403, `Expected 403 Forbidden for attack path: ${p} (got ${res.status})`);
      }
    } finally {
      await app.close();
    }

    // Verify symlink & directory junction escape detection in resolveDevToolsAsset
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-dt-sym-'));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-dt-outside-'));
    const outsideFile = path.join(os.tmpdir(), `nulweld-dt-secret-${Date.now()}.js`);
    fs.writeFileSync(outsideFile, 'export const secret = "nope";', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'secret.js'), 'export const dirSecret = "nope";', 'utf8');
    const dirLinkPath = path.join(tmpRoot, 'escape-dir');
    const linkPath = path.join(tmpRoot, 'escape.js');
    try {
      // Directory symlink / Windows junction escape (works without Developer Mode / admin on Windows)
      const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
      fs.symlinkSync(outsideDir, dirLinkPath, dirLinkType);
      const dirRes = resolveDevToolsAsset('client/escape-dir/secret.js', { client: tmpRoot });
      assert.equal(dirRes.ok, false);
      assert.equal(dirRes.status, 403);

      let fileSymlinkCreated = false;
      try {
        fs.symlinkSync(outsideFile, linkPath);
        fileSymlinkCreated = true;
      } catch (err) {
        t.diagnostic(
          `File symlink creation unavailable (${err?.code || err?.message || err}); verified directory ${dirLinkType} escape instead`,
        );
      }
      if (fileSymlinkCreated) {
        const res = resolveDevToolsAsset('client/escape.js', { client: tmpRoot });
        assert.equal(res.ok, false);
        assert.equal(res.status, 403);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
      fs.rmSync(outsideFile, { force: true });
    }
  });
});

// ============================================================================
// 4. XSS Escaping of Title, Route, Schema, ORM, and DI Metadata
// ============================================================================

describe('DevTools — XSS Safety Across HTML Shell and All 3 Portal Views', () => {
  it('escapes malicious HTML/JS payloads in HTML shell title and config meta', () => {
    const payload = `"><script>alert('xss')</script><img src=x onerror=alert(1)>`;
    const html = renderDevToolsHtml({
      title: payload,
      basePath: '/__devtools',
    });

    assert.doesNotMatch(html, /<script>alert\(/i);
    assert.doesNotMatch(html, /<img\s+src=x/i);
    assert.ok(html.includes('&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;'));
    assert.ok(escapeHtml(`<>&"'`) === '&lt;&gt;&amp;&quot;&#39;');
    assert.ok(!safeSerializeJson({ a: '</script><script>evil()</script>' }).includes('</script>'));
  });

  it('escapes hostile XSS strings in routes, schemas, ORM entities/columns, and DI providers when rendering all 3 tabs', async () => {
    const xss1 = `<script>alert("route-xss")</script>`;
    const xss2 = `"><img src=x onerror=alert("schema-xss")>`;
    const xss3 = `</svg><svg onload=alert("orm-xss")>`;
    const xss4 = `<script>alert("di-xss")</script>`;

    const HostileEntity = defineEntity({
      name: `Hostile${xss3}`,
      table: `tbl_${xss3}`,
      columns: {
        id: col.uuid().primaryKey(),
        label: col.varchar(50).notNull(),
      },
    });

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [HostileEntity],
      synchronize: true,
    });
    await ds.initialize();

    const HostileSchema = s.object({
      name: s.string().describe(xss2).example(xss2),
    });

    const HostileController = defineController('/api/xss', {
      name: `Ctrl${xss1}`,
      tags: [xss1],
      setup: () => ({
        create: route.post('/', {
          summary: xss1,
          description: xss2,
          body: HostileSchema,
          permissions: [xss1],
          roles: [xss2],
          handler: () => ({ ok: true }),
        }),
      }),
    });

    const HostileModule = defineModule({
      name: `Mod${xss4}`,
      imports: [OrmModule.forRoot({ dataSource: ds, autoInitialize: false }), DevToolsModule.forRoot({ enabled: true, title: xss1 })],
      controllers: [HostileController],
      providers: [{ provide: `Token${xss4}`, useValue: 1 }],
    });

    const app = await createServer(HostileModule, { logger: { level: 'silent' } });
    try {
      const manifest = await (await app.fetch('/__devtools/api/manifest.json')).json();

      for (const tab of /** @type {const} */ (['api', 'orm', 'di'])) {
        const rendered = renderToString(
          h(DevToolsApp, { initialManifest: manifest, initialTab: tab })
        );
        assert.doesNotMatch(rendered, /<script>alert\(/i, `Unescaped <script> found in "${tab}" tab!`);
        assert.doesNotMatch(rendered, /<img\s+src=x\s+onerror=/i, `Unescaped <img onerror> found in "${tab}" tab!`);
        assert.doesNotMatch(rendered, /<svg\s+onload=/i, `Unescaped <svg onload> found in "${tab}" tab!`);
      }

      // Verify escaped representations actually rendered (content wasn't silently omitted)
      const apiHtml = renderToString(h(DevToolsApp, { initialManifest: manifest, initialTab: 'api' }));
      assert.ok(apiHtml.includes('&lt;script&gt;alert(&quot;route-xss&quot;)&lt;/script&gt;'));

      const ormHtml = renderToString(h(DevToolsApp, { initialManifest: manifest, initialTab: 'orm' }));
      assert.ok(ormHtml.includes('&lt;/svg&gt;&lt;svg onload=alert(&quot;orm-xss&quot;)&gt;'));

      const diHtml = renderToString(h(DevToolsApp, { initialManifest: manifest, initialTab: 'di' }));
      assert.ok(diHtml.includes('&lt;script&gt;alert(&quot;di-xss&quot;)&lt;/script&gt;'));
    } finally {
      await app.close();
    }
  });
});

// ============================================================================
// 5. Client Schema Validator, Snippets, and Graph Layout Unit Tests
// ============================================================================

describe('DevTools Client Utilities — Schema Validation, Snippets & Graph Layouts', () => {
  it('extracts path params, formats types, generates examples, and validates @nulweld/schema descriptors', () => {
    assert.deepEqual(extractPathParamNames('/api/orders/:orderId/items/:itemId/*rest'), ['orderId', 'itemId', 'rest']);

    const orderSchema = s.object({
      id: s.string().uuid(),
      email: s.string().email(),
      count: s.number().int().min(1).max(10),
      status: s.enum(['draft', 'paid']),
      tags: s.array(s.string().min(2)).min(1),
      note: s.string().nullable().optional(),
    });
    const desc = orderSchema.describeSchema();

    assert.match(formatSchemaType(desc.fields.id), /string \(uuid\)/);
    assert.match(formatSchemaType(desc.fields.count), /number \(int, >=1, <=10\)/);
    assert.match(formatSchemaType(desc.fields.status), /enum/);

    const example = buildExampleValue(desc);
    assert.equal(validateDescriptorValue(desc, example).ok, true);

    const invalid = validateDescriptorValue(desc, {
      id: 'not-a-uuid',
      email: 'bad-email',
      count: 1.5,
      status: 'unknown',
      tags: [],
    });
    assert.equal(invalid.ok, false);
    assert.ok(invalid.issues.length >= 5);

    assert.equal(coerceFormInput('42', { kind: 'number' }), 42);
    assert.equal(coerceFormInput('true', { kind: 'boolean' }), true);
    assert.equal(coerceFormInput('', { kind: 'string', optional: true }), undefined);
  });

  it('builds resolved URLs and copyable @nulweld/http, fetch, and shell-escaped curl snippets', () => {
    const resolved = buildResolvedUrl({
      fullPath: '/api/orders/:id',
      params: { id: 'ord/123' },
      query: { page: 2, empty: '' },
      origin: 'http://localhost:4000',
    });
    assert.equal(resolved.pathWithQuery, '/api/orders/ord%2F123?page=2');
    assert.equal(resolved.fullUrl, 'http://localhost:4000/api/orders/ord%2F123?page=2');
    assert.deepEqual(resolved.missingParams, []);

    const headers = { Authorization: 'Bearer tok', 'X-Quote': `O'Reilly` };
    const bodyText = JSON.stringify({ orderNumber: `ORD-'1` });

    const httpCode = generateNulweldHttpSnippet({
      method: 'POST',
      pathWithQuery: resolved.pathWithQuery,
      origin: 'http://localhost:4000',
      headers,
      bodyText,
    });
    assert.ok(httpCode.includes(`import { createHttpClient } from '@nulweld/http';`));
    assert.ok(httpCode.includes(`http.post(`));

    const fetchCode = generateFetchSnippet({
      method: 'POST',
      fullUrl: resolved.fullUrl,
      headers,
      bodyText,
    });
    assert.ok(fetchCode.includes('await fetch('));
    assert.ok(fetchCode.includes('"Content-Type": "application/json"'));

    const curlCode = generateCurlSnippet({
      method: 'POST',
      fullUrl: resolved.fullUrl,
      headers,
      bodyText,
    });
    assert.ok(curlCode.startsWith('curl -X POST '));
    // Single quote safely shell-escaped as '\''
    assert.ok(curlCode.includes(`O'\\''Reilly`));
  });

  it('computes deterministic SVG layouts for ORM ER graphs and DI module graphs', () => {
    const ormLayout = computeOrmGraphLayout(
      [
        { name: 'Category', table: 'categories', columns: [{ propertyName: 'id', kind: 'uuid', primary: true }] },
        { name: 'Order', table: 'orders', columns: [{ propertyName: 'id', kind: 'uuid', primary: true }] },
      ],
      [
        { id: 'self', fromEntity: 'Category', toEntity: 'Category', propertyName: 'parent', cardinality: 'N:1' },
        { id: 'c2o', fromEntity: 'Order', toEntity: 'Category', propertyName: 'category', cardinality: 'N:1' },
      ]
    );
    assert.equal(ormLayout.nodes.length, 2);
    assert.equal(ormLayout.edges.length, 2);
    assert.equal(ormLayout.edges[0].isSelf, true);
    assert.ok(ormLayout.width >= 640 && ormLayout.height >= 240);

    const diLayout = computeDiGraphLayout(
      [
        { name: 'AppModule', imports: ['OrdersModule'], global: false, providers: [], controllers: [] },
        { name: 'OrdersModule', imports: [], global: false, providers: [], controllers: [] },
        { name: 'ResolveCoreModule', imports: [], global: true, providers: [], controllers: [] },
      ],
      [{ from: 'AppModule', to: 'OrdersModule' }],
      'AppModule'
    );
    assert.equal(diLayout.nodes.length, 3);
    assert.equal(diLayout.edges.length, 1);
    assert.equal(diLayout.nodes.find((n) => n.name === 'AppModule').isRoot, true);
  });
});

// ============================================================================
// 6. Zero-Dependency, Browser Boundary & Static Security Audit
// ============================================================================

describe('DevTools Package — Zero-Dependency & Security Invariants', () => {
  it('enforces 0 external dependencies, engines.node >= 24.0.0, 0 eval/innerHTML, and 0 node:* imports in client/', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(DEVTOOLS_PKG_DIR, 'package.json'), 'utf8'));
    assert.deepEqual(pkg.dependencies, {});
    assert.deepEqual(pkg.devDependencies, {});
    assert.equal(pkg.engines.node, '>=24.0.0');
    assert.equal(pkg.scripts, undefined);
    for (const peer of Object.keys(pkg.peerDependencies || {})) {
      assert.ok(peer.startsWith('@nulweld/'), `Non-@resolve peerDependency found: ${peer}`);
    }

    // Scan every JS file under packages/devtools for forbidden APIs (`eval`, `new Function`, `innerHTML`, `document.write`)
    const allJsFiles = [
      path.join(DEVTOOLS_PKG_DIR, 'index.js'),
      path.join(DEVTOOLS_PKG_DIR, 'introspect.js'),
      path.join(DEVTOOLS_PKG_DIR, 'assets.js'),
      path.join(DEVTOOLS_PKG_DIR, 'client/app.js'),
      path.join(DEVTOOLS_PKG_DIR, 'client/schema-form.js'),
      path.join(DEVTOOLS_PKG_DIR, 'client/snippets.js'),
      path.join(DEVTOOLS_PKG_DIR, 'client/graph-layout.js'),
    ];

    for (const file of allJsFiles) {
      const raw = fs.readFileSync(file, 'utf8');
      // Strip block & line comments before scanning code tokens for forbidden sinks
      const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      assert.doesNotMatch(src, /\beval\s*\(/, `Forbidden eval() in ${file}`);
      assert.doesNotMatch(src, /\bnew\s+Function\s*\(/, `Forbidden new Function() in ${file}`);
      assert.doesNotMatch(src, /\.innerHTML\b|\.outerHTML\b|dangerouslySetInnerHTML|document\.write\s*\(/, `Forbidden DOM sink in ${file}`);
    }

    // Browser client files must have ZERO `node:*` imports
    for (const clientFile of ['app.js', 'schema-form.js', 'snippets.js', 'graph-layout.js']) {
      const src = fs.readFileSync(path.join(DEVTOOLS_PKG_DIR, 'client', clientFile), 'utf8');
      assert.doesNotMatch(src, /['"]node:/, `Forbidden node:* import in client/${clientFile}`);
    }
  });
});

// ============================================================================
// 7. Security & Client Hardening Regressions
// ============================================================================

describe('DevTools — Security & Client Hardening Regressions', () => {
  it('redacts sensitive route meta keys, strips persona secrets in production, and sanitizes migration error messages', async () => {
    const SecretMetaController = defineController('/api/secret-meta', {
      name: 'SecretMetaController',
      setup: () => ({
        check: route.get('/', {
          meta: {
            apiKey: 'live_api_key_999',
            nested: { password: 'raw-password', jwtSecret: 'super-secret', safeFlag: 'visible' },
          },
          handler: () => ({ ok: true }),
        }),
      }),
    });

    const failingDataSource = {
      isInitialized: true,
      name: 'broken-db',
      entities: [],
      getEntityGraph: () => ({ dataSource: 'broken-db', dialect: 'postgres', entities: [] }),
      getMigrationStatus: async () => {
        throw new Error('FATAL: password authentication failed for user "admin" at postgres://db.internal:5432/prod');
      },
    };

    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const AppModule = defineModule({
        name: 'RedactionApp',
        imports: [
          DevToolsModule.forRoot({
            enabled: true,
            dataSource: failingDataSource,
            personas: [
              {
                label: 'Prod Persona',
                token: 'eyJhbGciOiJIUzI1NiJ9.secret',
                headers: { Authorization: 'Bearer secret', 'X-Api-Key': 'key-123', 'X-Tenant-Id': 'tenant-a' },
              },
            ],
          }),
        ],
        controllers: [SecretMetaController],
      });

      const app = await createServer(AppModule, { logger: { level: 'silent' } });
      try {
        const res = await app.fetch('/__devtools/api/manifest.json');
        assert.equal(res.status, 200);
        const raw = await res.text();
        assert.equal(raw.includes('live_api_key_999'), false);
        assert.equal(raw.includes('raw-password'), false);
        assert.equal(raw.includes('super-secret'), false);
        assert.equal(raw.includes('eyJhbGciOiJIUzI1NiJ9.secret'), false);
        assert.equal(raw.includes('key-123'), false);
        assert.equal(raw.includes('postgres://db.internal'), false);

        const manifest = JSON.parse(raw);
        const routeEntry = manifest.routes.find((r) => r.controller === 'SecretMetaController');
        assert.equal(routeEntry.meta.apiKey, '[REDACTED]');
        assert.equal(routeEntry.meta.nested.password, '[REDACTED]');
        assert.equal(routeEntry.meta.nested.jwtSecret, '[REDACTED]');
        assert.equal(routeEntry.meta.nested.safeFlag, 'visible');

        assert.equal(manifest.personas[0].token, '');
        assert.deepEqual(manifest.personas[0].headers, { 'X-Tenant-Id': 'tenant-a' });
        assert.equal(manifest.orm.migrations.reason, 'Migration status unavailable');
      } finally {
        await app.close();
      }
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  it('rejects triple/multi-encoded traversal in assets.js', async () => {
    const AppModule = buildSampleAppModule({ enabled: true });
    const app = await createServer(AppModule, { logger: { level: 'silent' } });
    try {
      for (const multiEncoded of [
        '/__devtools/assets/devtools/client/%25252e%25252e/index.js',
        '/__devtools/assets/devtools/client/%2525252e%2525252e/index.js',
        '/__devtools/assets/devtools%25252fclient/app.js',
      ]) {
        const res = await app.fetch(multiEncoded);
        assert.equal(res.status, 403, `Expected 403 for ${multiEncoded}`);
      }
    } finally {
      await app.close();
    }
  });

  it('hardens buildResolvedUrl wildcards, generateCurlSnippet flags/quoting/CR-LF, and client auth/header/origin helpers', () => {
    // 1. Wildcard leading slashes never produce protocol-relative //attacker.example
    const wild = buildResolvedUrl({
      fullPath: '/*filepath',
      params: { filepath: '//attacker.example/steal' },
      origin: 'http://localhost:4000',
    });
    assert.equal(wild.pathWithQuery.startsWith('//'), false);
    assert.equal(wild.pathWithQuery, '/attacker.example/steal');

    const wild2 = buildResolvedUrl({
      fullPath: '/*filepath',
      params: { filepath: '/attacker.example/steal' },
    });
    assert.equal(wild2.pathWithQuery, '/attacker.example/steal');

    // 2. generateCurlSnippet: validates method, uses --data-raw (not -d), passes -- before URL, strips CR/LF
    const curl = generateCurlSnippet({
      method: 'POST; rm -rf /',
      fullUrl: 'http://localhost:4000/api/items\r\n--output /tmp/pwn',
      headers: {
        'X-Safe': 'ok\r\nX-Injected: bad',
        'Bad: Header': 'drop-me',
      },
      bodyText: '@/etc/passwd',
    });
    assert.ok(curl.startsWith('curl -X GET '), 'Invalid method must fall back to safe GET');
    assert.equal(curl.includes('rm -rf'), false);
    assert.equal(curl.includes('Bad: Header'), false);
    assert.equal(curl.includes('\r'), false);
    assert.ok(curl.includes(`  -- 'http://localhost:4000/api/items--output /tmp/pwn'`));

    const curlPost = generateCurlSnippet({
      method: 'POST',
      fullUrl: 'http://localhost:4000/api/items',
      headers: { Authorization: 'Bearer tok' },
      bodyText: '@/etc/passwd',
    });
    assert.ok(curlPost.includes('--data-raw \'@/etc/passwd\''));
    assert.equal(/\s-d\s/.test(curlPost), false, 'Must use --data-raw instead of -d');
    const dataIdx = curlPost.indexOf('--data-raw');
    const sepIdx = curlPost.indexOf(`-- 'http://localhost:4000/api/items'`);
    assert.ok(dataIdx > 0 && sepIdx > dataIdx, '-- URL must appear after all curl flags');

    // 3. Bearer Bearer normalization (including non-string event objects), case-insensitive header dedupe, and same-origin verification
    assert.equal(normalizeBearerToken('Bearer Bearer  eyJ.abc.def '), 'eyJ.abc.def');
    assert.equal(normalizeBearerToken('bearer my-tok'), 'my-tok');
    assert.equal(normalizeBearerToken(/** @type {any} */ ({ type: 'click' })), '');
    assert.equal(normalizeBearerToken(/** @type {any} */ (null)), '');

    // Verify navbar Refresh button invokes loadManifest via wrapper (never passing raw MouseEvent as overrideToken)
    const appSrc = fs.readFileSync(path.join(DEVTOOLS_PKG_DIR, 'client/app.js'), 'utf8');
    assert.equal(/onClick:\s*(?:this\.)?loadManifest\b/.test(appSrc), false, 'Refresh button must not pass MouseEvent directly to loadManifest');
    assert.ok(appSrc.includes('onClick: () => this.loadManifest()'));

    const merged = mergeHeadersCaseInsensitive(
      { authorization: 'Bearer old', 'x-tenant-id': 't1' },
      { Authorization: 'Bearer new' },
      { 'X-Tenant-Id': 't2' }
    );
    assert.deepEqual(merged, { Authorization: 'Bearer new', 'X-Tenant-Id': 't2' });

    assert.equal(isSameOriginTarget('/api/orders', 'http://localhost:4000'), true);
    assert.equal(isSameOriginTarget('//evil.example/api', 'http://localhost:4000'), false);
    assert.equal(isSameOriginTarget('https://evil.example/api', 'http://localhost:4000'), false);
  });

  it('normalizes NODE_ENV (prod/PRODUCTION/whitespace) and redacts personas in prod, staging, and uat', async () => {
    const prevEnv = process.env.NODE_ENV;
    try {
      for (const prodVal of ['prod', ' PRODUCTION ', 'Prod']) {
        process.env.NODE_ENV = prodVal;
        const AppModule = buildSampleAppModule();
        const app = await createServer(AppModule, { logger: { level: 'silent' } });
        try {
          assert.equal((await app.fetch('/__devtools')).status, 404, `Expected 404 for NODE_ENV=${prodVal}`);
        } finally {
          await app.close();
        }
      }

      // Redact persona Bearer tokens & sensitive headers in staging and uat too
      for (const envVal of ['staging', 'uat', 'PROD']) {
        process.env.NODE_ENV = envVal;
        const manifest = await buildDevToolsManifest({
          personas: [
            {
              label: 'Stage User',
              token: 'secret-jwt-token',
              headers: { Authorization: 'Bearer secret', 'X-Api-Key': 'k-secret', 'X-Tenant-Id': 't1' },
            },
          ],
        });
        assert.equal(manifest.personas[0].token, '', `Token must be redacted in ${envVal}`);
        assert.deepEqual(manifest.personas[0].headers, { 'X-Tenant-Id': 't1' });
      }
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  it('blocks intra-scope symlinks to denied files/extensions while allowing symlinked asset root directories', () => {
    const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-dt-sym2-'));
    const realRoot = path.join(baseTmp, 'real-scope');
    const symlinkedRoot = path.join(baseTmp, 'link-scope');
    fs.mkdirSync(realRoot, { recursive: true });
    fs.writeFileSync(path.join(realRoot, 'good.js'), 'export const ok = true;', 'utf8');
    fs.writeFileSync(path.join(realRoot, 'package.json'), '{"secret":true}', 'utf8');
    fs.writeFileSync(path.join(realRoot, 'types.d.ts'), 'export declare const x: number;', 'utf8');
    fs.writeFileSync(path.join(realRoot, 'README.md'), '# internal', 'utf8');

    try {
      let symlinksSupported = false;
      try {
        fs.symlinkSync(path.join(realRoot, 'package.json'), path.join(realRoot, 'alias-pkg.js'));
        fs.symlinkSync(path.join(realRoot, 'types.d.ts'), path.join(realRoot, 'alias-dts.js'));
        fs.symlinkSync(path.join(realRoot, 'README.md'), path.join(realRoot, 'alias-md.js'));
        fs.symlinkSync(realRoot, symlinkedRoot, 'junction');
        symlinksSupported = true;
      } catch {
        // Windows without Developer Mode may disallow file symlinks; still verify directory junction if possible
        try {
          if (!fs.existsSync(symlinkedRoot)) {
            fs.symlinkSync(realRoot, symlinkedRoot, 'junction');
          }
        } catch {
          // ignore
        }
      }

      if (fs.existsSync(symlinkedRoot)) {
        const viaLinkedRoot = resolveDevToolsAsset('client/good.js', { client: symlinkedRoot });
        assert.equal(viaLinkedRoot.ok, true, 'Valid asset under a symlinked deploy root must resolve cleanly');
      }

      if (symlinksSupported) {
        for (const alias of ['client/alias-pkg.js', 'client/alias-dts.js', 'client/alias-md.js']) {
          const res = resolveDevToolsAsset(alias, { client: realRoot });
          assert.equal(res.ok, false, `Intra-scope symlink ${alias} must be rejected`);
          assert.equal(res.status, 403);
        }
      }
    } finally {
      fs.rmSync(baseTmp, { recursive: true, force: true });
    }
  });

  it('does not interfere with unrelated custom-verb colon routes while still blocking colons on DevTools asset routes', async () => {
    const VerbController = defineController('/api', {
      name: 'VerbController',
      setup: () => ({
        cancelOrder: route.get('/orders/:id\\:cancel', { handler: ({ params }) => ({ cancelled: params.id }) }),
        cancelClient: route.get('/client/:id\\:cancel', { handler: ({ params }) => ({ client: params.id }) }),
      }),
    });

    const AppModule = defineModule({
      name: 'ColonVerbApp',
      imports: [DevToolsModule.forRoot({ path: '/', enabled: true })],
      controllers: [VerbController],
    });
    const app = await createServer(AppModule, { logger: { level: 'silent' } });
    try {
      const r1 = await app.fetch('/api/orders/42:cancel');
      assert.equal(r1.status, 200);
      assert.deepEqual(await r1.json(), { cancelled: '42' });

      const r2 = await app.fetch('/api/client/99:cancel');
      assert.equal(r2.status, 200);
      assert.deepEqual(await r2.json(), { client: '99' });

      const badAsset = await app.fetch('/assets/devtools/client/app.js:stream');
      assert.equal(badAsset.status, 403);
    } finally {
      await app.close();
    }
  });

  it('redacts ORM column defaultValue for select: false, sensitive column names, and nested JSON secret keys', async () => {
    const CredEntity = defineEntity({
      name: 'Credential',
      table: 'credentials',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        hiddenFlag: col.varchar(64).default('hidden_default_secret').select(false),
        passwordHash: col.varchar(128).default('pw_default_secret'),
        settings: col.json().default({ apiKey: 'nested_key_secret', theme: 'dark' }),
        publicLabel: col.varchar(64).default('visible_default'),
      },
    });
    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      entities: [CredEntity],
      synchronize: true,
    });
    await ds.initialize();
    try {
      const manifest = await buildDevToolsManifest({ dataSource: ds });
      const raw = JSON.stringify(manifest);
      assert.equal(raw.includes('hidden_default_secret'), false);
      assert.equal(raw.includes('pw_default_secret'), false);
      assert.equal(raw.includes('nested_key_secret'), false);

      const cols = manifest.orm.entities[0].columns;
      assert.equal(cols.find((c) => c.propertyName === 'hiddenFlag').defaultValue, '[REDACTED]');
      assert.equal(cols.find((c) => c.propertyName === 'passwordHash').defaultValue, '[REDACTED]');
      assert.deepEqual(cols.find((c) => c.propertyName === 'settings').defaultValue, {
        apiKey: '[REDACTED]',
        theme: 'dark',
      });
      assert.equal(cols.find((c) => c.propertyName === 'publicLabel').defaultValue, 'visible_default');
    } finally {
      await ds.destroy();
    }
  });

  it('supports protectUi: false so Bearer-only apps load UI shell & assets while keeping /api/manifest.json guarded', async () => {
    const AppModule = buildSampleAppModule({
      enabled: true,
      protectUi: false,
    });
    const app = await createServer(AppModule, { logger: { level: 'silent' }, autoInit: false });
    app.useGlobalGuards(AuthGuard);
    await app.init();

    try {
      assert.equal((await app.fetch('/__devtools')).status, 200);
      assert.equal((await app.fetch('/__devtools/assets/devtools/client/app.js')).status, 200);
      assert.equal((await app.fetch('/__devtools/client/app.js')).status, 200);
      assert.equal((await app.fetch('/__devtools/api/manifest.json')).status, 401);

      const jwt = app.get(JwtService);
      const okManifest = await app.fetch('/__devtools/api/manifest.json', {
        headers: { authorization: `Bearer ${jwt.sign({ sub: 'u1', role: 'ADMIN' })}` },
      });
      assert.equal(okManifest.status, 200);
    } finally {
      await app.close();
    }

    // Also verify custom guards still guard /api/manifest.json while allowing UI when protectUi: false
    const CustomGuardApp = buildSampleAppModule({
      enabled: true,
      guards: [{ canActivate: () => false }],
      protectUi: false,
    });
    const app2 = await createServer(CustomGuardApp, { logger: { level: 'silent' } });
    try {
      assert.equal((await app2.fetch('/__devtools')).status, 200);
      assert.equal((await app2.fetch('/__devtools/assets/devtools/client/app.js')).status, 200);
      assert.equal((await app2.fetch('/__devtools/api/manifest.json')).status, 403);
    } finally {
      await app2.close();
    }
  });

  it('hardens curl non-JSON body control/ANSI stripping, safeSerializeJson(undefined), segment-anchored buildResolvedUrl, and package metadata', () => {
    // 1. Non-JSON curl body strips ANSI/control chars and escapes CR/LF
    const rawCurl = generateCurlSnippet({
      method: 'POST',
      fullUrl: 'http://localhost:4000/api/raw',
      bodyText: 'line1\r\nline2\x1b[31mRED\x1b[0m\x07bell',
    });
    assert.equal(rawCurl.includes('\r'), false);
    assert.equal(/[\x00-\x09\x0b-\x1f\x7f]/.test(rawCurl), false);
    assert.ok(rawCurl.includes(`--data-raw 'line1\\r\\nline2REDbell'`));

    // 2. safeSerializeJson(undefined) returns 'null'
    assert.equal(safeSerializeJson(undefined), 'null');

    // 3. buildResolvedUrl handles segment-anchored :param, regex constraints, optional params, and literal colons
    const rVerb = buildResolvedUrl({
      fullPath: '/orders/:id:cancel',
      params: { id: '42', cancel: 'SHOULD_NOT_REPLACE' },
    });
    assert.equal(rVerb.pathWithQuery, '/orders/42:cancel');
    assert.deepEqual(rVerb.missingParams, []);

    const rRegexVerb = buildResolvedUrl({
      fullPath: '/orders/:id(\\d+):cancel',
      params: { id: '42' },
    });
    assert.equal(rRegexVerb.pathWithQuery, '/orders/42:cancel');
    assert.deepEqual(rRegexVerb.missingParams, []);

    const rStaticVerb = buildResolvedUrl({
      fullPath: '/orders/42:cancel',
      params: {},
    });
    assert.equal(rStaticVerb.pathWithQuery, '/orders/42:cancel');
    assert.deepEqual(rStaticVerb.missingParams, []);

    const rOptional = buildResolvedUrl({
      fullPath: '/orders/:id([0-9]+)?',
      params: {},
    });
    assert.equal(rOptional.pathWithQuery, '/orders');
    assert.deepEqual(rOptional.missingParams, []);

    // 4. package.json includes README.md and index.d.ts uses relative ../server/index.js import
    const pkg = JSON.parse(fs.readFileSync(path.join(DEVTOOLS_PKG_DIR, 'package.json'), 'utf8'));
    assert.ok(pkg.files.includes('README.md'));
    assert.equal(pkg.exports['./README.md'], './README.md');

    const dts = fs.readFileSync(path.join(DEVTOOLS_PKG_DIR, 'index.d.ts'), 'utf8');
    assert.equal(dts.includes(`from '@nulweld/server'`), false);
    assert.ok(dts.includes(`from '../server/index.js'`));
  });

  it('[H-6] recursively redacts sensitive defaults, examples, and meta inside r.schemas (params, query, body, headers, response)', async () => {
    const SensitiveBody = s.object({
      username: s.string().default('alice').example('alice').meta({ label: 'Login', apiKey: 'LEAK_META_API_KEY' }),
      password: s.string().default('LEAK_BODY_PW_DEFAULT').example('LEAK_BODY_PW_EXAMPLE').meta({ hint: 'LEAK_PW_META' }),
      nested: s.object({
        token: s.string().default('LEAK_NESTED_TOKEN').example('LEAK_NESTED_TOKEN_EX'),
        safeNote: s.string().example('visible-note'),
      }),
      settings: s.object({ mode: s.string() }).default({ mode: 'fast', secretKey: 'LEAK_OBJ_DEFAULT_SECRET' }),
    });
    const SensitiveQuery = s.object({
      accessToken: s.string().default('LEAK_QUERY_TOKEN').example('LEAK_QUERY_EX'),
      page: s.number().default(1),
    });
    const SensitiveHeaders = s.object({
      authorization: s.string().example('Bearer LEAK_AUTH_HEADER'),
      'x-api-key': s.string().default('LEAK_X_API_KEY'),
      'x-tenant-id': s.string().example('tenant-visible'),
    });
    const SensitiveParams = s.object({
      sessionId: s.string().example('LEAK_SESSION_PARAM'),
    });
    const SensitiveResponse = s.object({
      refreshSecret: s.string().example('LEAK_RESP_SECRET'),
      status: s.string().example('ok'),
    });

    const SecretSchemaCtrl = defineController('/api/auth-demo', {
      name: 'SecretSchemaCtrl',
      setup: () => ({
        login: route.post('/:sessionId', {
          params: SensitiveParams,
          query: SensitiveQuery,
          body: SensitiveBody,
          headersSchema: SensitiveHeaders,
          response: SensitiveResponse,
          handler: () => ({ ok: true }),
        }),
      }),
    });

    const AppMod = defineModule({
      name: 'SchemaRedactApp',
      imports: [DevToolsModule.forRoot({ enabled: true })],
      controllers: [SecretSchemaCtrl],
    });
    const app = await createServer(AppMod, { logger: { level: 'silent' } });
    try {
      const res = await app.fetch('/__devtools/api/manifest.json');
      assert.equal(res.status, 200);
      const raw = await res.text();
      for (const secret of [
        'LEAK_META_API_KEY',
        'LEAK_BODY_PW_DEFAULT',
        'LEAK_BODY_PW_EXAMPLE',
        'LEAK_PW_META',
        'LEAK_NESTED_TOKEN',
        'LEAK_NESTED_TOKEN_EX',
        'LEAK_OBJ_DEFAULT_SECRET',
        'LEAK_QUERY_TOKEN',
        'LEAK_QUERY_EX',
        'LEAK_AUTH_HEADER',
        'LEAK_X_API_KEY',
        'LEAK_SESSION_PARAM',
        'LEAK_RESP_SECRET',
      ]) {
        assert.equal(raw.includes(secret), false, `Secret "${secret}" leaked into manifest schemas!`);
      }

      const manifest = JSON.parse(raw);
      const r = manifest.routes.find((x) => x.controller === 'SecretSchemaCtrl');
      assert.equal(r.schemas.body.fields.username.default, 'alice');
      assert.equal(r.schemas.body.fields.username.example, 'alice');
      assert.equal(r.schemas.body.fields.username.meta.label, 'Login');
      assert.equal(r.schemas.body.fields.username.meta.apiKey, '[REDACTED]');
      assert.equal(r.schemas.body.fields.password.default, '[REDACTED]');
      assert.equal(r.schemas.body.fields.password.example, '[REDACTED]');
      assert.equal(r.schemas.body.fields.password.meta, '[REDACTED]');
      assert.equal(r.schemas.body.fields.nested.fields.token.default, '[REDACTED]');
      assert.equal(r.schemas.body.fields.nested.fields.token.example, '[REDACTED]');
      assert.equal(r.schemas.body.fields.nested.fields.safeNote.example, 'visible-note');
      assert.equal(r.schemas.body.fields.settings.default.secretKey, '[REDACTED]');
      assert.equal(r.schemas.body.fields.settings.default.mode, 'fast');
      assert.equal(r.schemas.query.fields.accessToken.default, '[REDACTED]');
      assert.equal(r.schemas.query.fields.page.default, 1);
      assert.equal(r.schemas.headers.fields.authorization.example, '[REDACTED]');
      assert.equal(r.schemas.headers.fields['x-api-key'].default, '[REDACTED]');
      assert.equal(r.schemas.headers.fields['x-tenant-id'].example, 'tenant-visible');
      assert.equal(r.schemas.params.fields.sessionId.example, '[REDACTED]');
      assert.equal(r.schemas.response.fields.refreshSecret.example, '[REDACTED]');
      assert.equal(r.schemas.response.fields.status.example, 'ok');

      // Also verify `examples` array on sensitive fields & nested JSON Schema `properties` via custom RouteRegistry
      const customManifest = await buildDevToolsManifest({
        routeRegistry: {
          getRouteManifest: () => [
            {
              id: 'POST:/api/custom',
              module: 'M',
              controller: 'C',
              handler: 'h',
              method: 'POST',
              path: '/api/custom',
              fullPath: '/api/custom',
              schemas: {
                body: {
                  type: 'object',
                  properties: {
                    secretToken: {
                      type: 'string',
                      default: 'LEAK_PROP_DEFAULT',
                      example: 'LEAK_PROP_EXAMPLE',
                      examples: ['LEAK_EX_1', 'LEAK_EX_2'],
                    },
                    label: {
                      type: 'string',
                      examples: ['safe-1', 'safe-2'],
                    },
                  },
                },
              },
            },
          ],
        },
      });
      const customRaw = JSON.stringify(customManifest);
      assert.equal(customRaw.includes('LEAK_PROP_DEFAULT'), false);
      assert.equal(customRaw.includes('LEAK_PROP_EXAMPLE'), false);
      assert.equal(customRaw.includes('LEAK_EX_1'), false);
      assert.equal(customRaw.includes('LEAK_EX_2'), false);
      assert.deepEqual(customManifest.routes[0].schemas.body.properties.secretToken.examples, ['[REDACTED]', '[REDACTED]']);
      assert.deepEqual(customManifest.routes[0].schemas.body.properties.label.examples, ['safe-1', 'safe-2']);
    } finally {
      await app.close();
    }
  });

  it('[H-7] bounds sanitizeForJson depth & DAG node budget, compacts Buffer/Uint8Array, and tolerates throwing getters', () => {
    // 1. Deep nesting (> 24) stops at [MaxDepth] without stack overflow
    let deep = /** @type {any} */ ({ ok: true });
    for (let i = 0; i < 40; i++) deep = { next: deep };
    const safeDeep = sanitizeForJson(deep);
    let cur = safeDeep;
    for (let i = 0; i < 24; i++) cur = cur.next;
    assert.equal(cur, '[MaxDepth]');

    // 2. Exponential shared DAG (2^24 virtual nodes) is capped cleanly by maxNodes budget
    let dag = /** @type {any} */ ({ v: 1 });
    for (let i = 0; i < 24; i++) dag = { a: dag, b: dag };
    const t0 = Date.now();
    const safeDag = sanitizeForJson(dag);
    assert.ok(Date.now() - t0 < 2000, 'Exponential DAG sanitization must stay bounded');
    assert.ok(JSON.stringify(safeDag).includes('[Truncated]'));

    // 3. Buffer / Uint8Array / ArrayBuffer serialize compactly
    const binOut = sanitizeForJson({
      buf: Buffer.alloc(128, 0x41),
      u8: new Uint8Array(64),
      ab: new ArrayBuffer(16),
    });
    assert.equal(binOut.buf, '[Binary: 128 bytes]');
    assert.equal(binOut.u8, '[Binary: 64 bytes]');
    assert.equal(binOut.ab, '[Binary: 16 bytes]');

    // 4. Throwing getters return [Unreadable] instead of crashing manifest generation
    const hostile = {
      ok: 'fine',
      get exploding() {
        throw new Error('getter explosion');
      },
    };
    const safeHostile = sanitizeForJson(hostile);
    assert.equal(safeHostile.ok, 'fine');
    assert.equal(safeHostile.exploding, '[Unreadable]');
  });

  it('[M-36] redacts persona secrets outside explicit local-dev allowlist and warns on unguarded enabled: true in production', async () => {
    const prevEnv = process.env.NODE_ENV;
    const prevWarn = console.warn;
    /** @type {string[]} */
    const warnings = [];
    console.warn = (...args) => warnings.push(args.map(String).join(' '));

    try {
      // Non-dev environments (including qa, preprod, preview, canary, staging, uat, production, unset) MUST redact!
      for (const envVal of [undefined, '', 'qa', 'preprod', 'preview', 'canary', 'staging', 'uat', 'production', 'prod']) {
        if (envVal === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = envVal;
        const m = await buildDevToolsManifest({
          personas: [
            {
              label: 'Operator',
              token: 'secret-jwt-123',
              headers: { Authorization: 'Bearer secret', 'X-Api-Key': 'k1', 'X-Tenant-Id': 't1' },
            },
          ],
        });
        assert.equal(m.personas[0].token, '', `Expected token redacted for NODE_ENV=${JSON.stringify(envVal)}`);
        assert.deepEqual(m.personas[0].headers, { 'X-Tenant-Id': 't1' });
      }

      // Explicit local-dev allowlist preserves persona tokens & headers
      for (const devEnv of ['development', 'dev', 'test', 'local', ' DEVELOPMENT ']) {
        process.env.NODE_ENV = devEnv;
        const m = await buildDevToolsManifest({
          personas: [
            {
              label: 'Local Dev',
              token: 'local-dev-jwt',
              headers: { 'X-Api-Key': 'dev-key', 'X-Tenant-Id': 't1' },
            },
          ],
        });
        assert.equal(m.personas[0].token, 'local-dev-jwt', `Expected token preserved for NODE_ENV=${JSON.stringify(devEnv)}`);
        assert.deepEqual(m.personas[0].headers, { 'X-Api-Key': 'dev-key', 'X-Tenant-Id': 't1' });
      }

      // Production warning when enabled: true without guards (and with public: true), suppressed when guards are supplied
      process.env.NODE_ENV = 'production';
      warnings.length = 0;
      DevToolsModule.forRoot({ enabled: true, public: true });
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /Security warning/i);
      assert.match(warnings[0], /production/i);

      warnings.length = 0;
      DevToolsModule.forRoot({ enabled: true, guards: [AuthGuard] });
      assert.equal(warnings.length, 0, 'No unguarded warning expected when explicit guards are configured');
    } finally {
      console.warn = prevWarn;
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  it('[M-37] short-circuits ALL HTTP methods and guarded DevTools routes directly to 404 after late NODE_ENV=production flip', async () => {
    const prevEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'development';
      const AppModule = buildSampleAppModule({
        guards: [AuthGuard],
      });
      process.env.NODE_ENV = 'production';
      const app = await createServer(AppModule, { logger: { level: 'silent' } });
      try {
        // Non-GET HTTP methods must return 404 (NOT 405 Method Not Allowed oracle!)
        assert.equal((await app.fetch('/__devtools', { method: 'POST' })).status, 404);
        assert.equal((await app.fetch('/__devtools/api/manifest.json', { method: 'DELETE' })).status, 404);
        assert.equal((await app.fetch('/__devtools', { method: 'OPTIONS' })).status, 404);

        // Guarded DevTools routes must return 404 BEFORE AuthGuard runs (NOT 401 oracle!)
        assert.equal((await app.fetch('/__devtools')).status, 404);
        assert.equal((await app.fetch('/__devtools/api/manifest.json')).status, 404);
        assert.equal((await app.fetch('/__devtools/assets/devtools/client/app.js')).status, 404);

        // Unrelated user routes continue working normally
        assert.equal((await app.fetch('/api/status/ping')).status, 200);
      } finally {
        await app.close();
      }
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  it('[M-38] fixes http.delete(url, { body }) & http.request body, strips C1/BiDi controls, and encodes ./.. path params', () => {
    // 1. http.delete with body uses options object `{ body: ... }` matching @nulweld/http signature
    const delSnippet = generateNulweldHttpSnippet({
      method: 'DELETE',
      pathWithQuery: '/api/items',
      bodyText: JSON.stringify({ ids: [1, 2] }),
    });
    assert.match(delSnippet, /http\.delete\("\/api\/items", \{\s*body:/);

    // Custom method fallback with body includes `body`
    const propfindSnippet = generateNulweldHttpSnippet({
      method: 'PROPFIND',
      pathWithQuery: '/api/dav',
      bodyText: JSON.stringify({ depth: 1 }),
    });
    assert.match(propfindSnippet, /http\.request\("\/api\/dav", \{\s*method: "PROPFIND",\s*body:/);

    // 2. C1 controls (\u0080-\u009f, including 8-bit CSI \u009b) and BiDi controls stripped in headers, URL, JSON & non-JSON curl bodies
    const curlJson = generateCurlSnippet({
      method: 'POST',
      fullUrl: 'http://localhost:4000/api/items\u202e\u009b31m',
      headers: { 'X-Test': 'ok\u009b31m\u202e\u2066\u200fval' },
      bodyText: JSON.stringify({ note: 'hi\u009b31m\u202e\u2066\u200fthere' }),
    });
    assert.equal(/[\u0080-\u009f\u200e-\u200f\u202a-\u202e\u2066-\u2069]/.test(curlJson), false);
    assert.ok(curlJson.includes(`'X-Test: okval'`));

    const curlRaw = generateCurlSnippet({
      method: 'POST',
      fullUrl: 'http://localhost:4000/api/raw',
      bodyText: 'hello\u009b31mRED\u009b0m\u202e\u2067world\u0085end',
    });
    assert.equal(/[\u0080-\u009f\u200e-\u200f\u202a-\u202e\u2066-\u2069]/.test(curlRaw), false);
    assert.ok(curlRaw.includes(`--data-raw 'helloREDworldend'`));

    // 3. buildResolvedUrl percent-encodes `.` (%2e) and `..` (%2e%2e) in :param and *wildcard segments
    const dotParam = buildResolvedUrl({ fullPath: '/api/orders/:id', params: { id: '.' } });
    assert.equal(dotParam.pathWithQuery, '/api/orders/%2e');
    const dotDotParam = buildResolvedUrl({ fullPath: '/api/orders/:id', params: { id: '..' } });
    assert.equal(dotDotParam.pathWithQuery, '/api/orders/%2e%2e');
    const wildDots = buildResolvedUrl({ fullPath: '/files/*path', params: { path: 'a/../b/./c' } });
    assert.equal(wildDots.pathWithQuery, '/files/a/%2e%2e/b/%2e/c');
  });

  it('[DevTools Lows] validates header names, clears copyTimer, supports optional :param? validation, handles case-insensitive HTTP URLs & RFC 9110 If-None-Match, and types DevToolsService runtimeState', async () => {
    // 1. mergeHeadersCaseInsensitive rejects invalid RFC 9110 header names
    const merged = mergeHeadersCaseInsensitive({
      'X-Valid-Header': 'ok',
      'Bad Header': 'drop',
      'Bad:Name': 'drop',
      'X\tTab': 'drop',
    });
    assert.deepEqual(merged, { 'X-Valid-Header': 'ok' });

    // 2. extractPathParams preserves optionality for :param? and :param(...)? and RouteInspector validates cleanly when empty
    const parsedParams = extractPathParams('/api/orders/:id?/items/:code([0-9]+)?/:reqId\\:cancel');
    assert.deepEqual(parsedParams, [
      { name: 'id', optional: true, wildcard: false },
      { name: 'code', optional: true, wildcard: false },
      { name: 'reqId', optional: false, wildcard: false },
    ]);

    const optionalRouteManifest = {
      meta: { title: 'Opt Param Test', basePath: '/__devtools', environment: 'test' },
      personas: [],
      routes: [
        {
          id: 'GET:/api/reports/:year?',
          module: 'AppModule',
          controller: 'ReportsController',
          handler: 'get',
          method: 'GET',
          path: '/:year?',
          fullPath: '/api/reports/:year?',
          status: 200,
          isPublic: true,
          roles: [],
          permissions: [],
          anyPermissions: [],
          guards: [],
          interceptors: [],
          pipes: [],
          filters: [],
          tags: [],
          schemas: { params: null, query: null, body: null, headers: null, response: null },
        },
      ],
      routeGroups: [],
      orm: { connected: false, entities: [], relations: [], migrations: { available: false, applied: [], pending: [], total: 0, upToDate: true } },
      di: { rootModule: 'AppModule', modules: [], edges: [], summary: { moduleCount: 0, globalModuleCount: 0, providerCount: 0, controllerCount: 0, scopes: {} } },
    };
    const renderedOpt = renderToString(h(DevToolsApp, { initialManifest: optionalRouteManifest, initialTab: 'api' }));
    assert.equal(
      renderedOpt.includes('Path parameter is required'),
      false,
      'Empty optional :year? path param must pass validation without error'
    );

    // 3. copyTimer tracked and cleared in RouteInspector._abortPending() / onDestroy()
    const appSrc = fs.readFileSync(path.join(DEVTOOLS_PKG_DIR, 'client/app.js'), 'utf8');
    assert.ok(appSrc.includes('copyTimer = null;'));
    assert.ok(appSrc.includes('clearTimeout(this.copyTimer);'));

    // 4. Case-insensitive HTTP:// URL in extractRawPathOnly (isUnsafeAssetPath + serveDevToolsAssetResponse)
    assert.equal(isUnsafeAssetPath('HTTP://NULWELD.LOCAL/__devtools/assets/devtools/client/app.js'), false);
    assert.equal(isUnsafeAssetPath('HTTPS://NULWELD.LOCAL/__devtools/assets/../../etc/passwd'), true);

    const upperUrlRes = await serveDevToolsAssetResponse(
      { rawUrl: 'HTTP://NULWELD.LOCAL/__devtools/assets/devtools/client/snippets.js', method: 'GET', request: { headers: new Headers() } },
      'devtools/client/snippets.js'
    );
    assert.equal(upperUrlRes.status, 200);
    const etag = upperUrlRes.headers.get('etag') || '';
    assert.ok(etag.startsWith('W/"'));
    const strongTag = etag.replace(/^W\//, '');

    // 5. RFC 9110 If-None-Match: `*`, strong tag matching weak tag, and comma-separated list -> 304; lowercase `w/` -> 200
    for (const inm of ['*', strongTag, `"other", ${etag}, "third"`, `"a,b", ${strongTag}`]) {
      const r304 = await serveDevToolsAssetResponse(
        { rawUrl: '/__devtools/assets/devtools/client/snippets.js', method: 'GET', request: { headers: new Headers({ 'if-none-match': inm }) } },
        'devtools/client/snippets.js'
      );
      assert.equal(r304.status, 304, `Expected 304 Not Modified for If-None-Match: ${inm}`);
    }
    const rBadWeak = await serveDevToolsAssetResponse(
      { rawUrl: '/__devtools/assets/devtools/client/snippets.js', method: 'GET', request: { headers: new Headers({ 'if-none-match': `w/${strongTag}` }) } },
      'devtools/client/snippets.js'
    );
    assert.equal(rBadWeak.status, 200, 'Malformed lowercase w/ ETag must not match');

    // 6. DevToolsService constructor accepts optional 3rd parameter `runtimeState?: { disabled: boolean }` in index.d.ts
    const dts = fs.readFileSync(path.join(DEVTOOLS_PKG_DIR, 'index.d.ts'), 'utf8');
    assert.match(dts, /constructor\([\s\S]*?runtimeState\?:\s*\{\s*disabled:\s*boolean\s*\}/);
  });

  it('[H-1] rewrites bare @nulweld/web and @nulweld/components ES module specifiers in served JS/MJS assets for standalone npm installs with exact GET/HEAD Content-Length and ETag', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-dt-h1-'));
    const clientDir = path.join(tmpRoot, 'devtools-client');
    const uiDir = path.join(tmpRoot, 'components');
    const uiComponentsDir = path.join(uiDir, 'components');
    const uiDeepDir = path.join(uiComponentsDir, 'deep');
    const coreDir = path.join(tmpRoot, 'core');

    fs.mkdirSync(clientDir, { recursive: true });
    fs.mkdirSync(uiDeepDir, { recursive: true });
    fs.mkdirSync(coreDir, { recursive: true });

    // Simulated packed devtools/client/app.js (single/double quotes, static/re-export/side-effect/dynamic,
    // comments, template/string literals, regex literals, and multi-byte UTF-8 glyphs)
    const packedAppJs = [
      `// Comment mentioning import { fake } from '@nulweld/web' must stay untouched`,
      `/* Block comment: export * from "@nulweld/components" */`,
      `import {`,
      `  h,`,
      `  createApp,`,
      `} from '@nulweld/web';`,
      `import {`,
      `  NcButton,`,
      `  NcInput,`,
      `} from "@nulweld/components";`,
      `import { signal } from '@nulweld/web/signals.js';`,
      `import { nulweldComponents } from "@nulweld/components/services.js";`,
      `import '@nulweld/web';`,
      `export { NcButton } from '@nulweld/components';`,
      `export * from "@nulweld/web";`,
      `import { helper } from './schema-form.js';`,
      `const re = /'/; import { computed } from '@nulweld/web';`,
      `export const loadLazy = () => Promise.all([import('@nulweld/components'), import("@nulweld/web"), import(\`@nulweld/web\`)]);`,
      `export const notDynamic = (obj) => obj.import('@nulweld/web');`,
      `export const snippet = \`import { h } from '@nulweld/web';\\nimport { NcButton } from "@nulweld/components";\`;`,
      `export const label = "Loading Nulweld Developer Portal… → from '@nulweld/web'";`,
      '',
    ].join('\n');

    const packedUiIndex = `export * from './services.js';\nexport { h } from '@nulweld/web';\n`;
    const packedUiServices = `import { signal, effect, createToken, inject } from '@nulweld/web';\nexport const ok = true;\n`;
    const packedUiBasic = `export { signal } from "@nulweld/web";\n`;
    const packedUiForm = `import { h } from '@nulweld/web';\nexport const Form = () => h('form');\n`;
    const packedUiButton = `import { h } from '@nulweld/web';\nexport const NcButton = () => h('button', null, 'OK…');\n`;
    const packedUiDeep = `import { h } from '@nulweld/web';\nexport const Deep = () => h('div');\n`;
    const packedCoreIndex = `export const h = () => null;\n`;
    const packedCoreVdom = `export { h } from '@nulweld/web';\n`;

    fs.writeFileSync(path.join(clientDir, 'app.js'), packedAppJs, 'utf8');
    fs.writeFileSync(path.join(uiDir, 'index.js'), packedUiIndex, 'utf8');
    fs.writeFileSync(path.join(uiDir, 'services.js'), packedUiServices, 'utf8');
    fs.writeFileSync(path.join(uiDir, 'basic-components.js'), packedUiBasic, 'utf8');
    fs.writeFileSync(path.join(uiDir, 'form-data-components.js'), packedUiForm, 'utf8');
    fs.writeFileSync(path.join(uiComponentsDir, 'button.js'), packedUiButton, 'utf8');
    fs.writeFileSync(path.join(uiDeepDir, 'nested.mjs'), packedUiDeep, 'utf8');
    fs.writeFileSync(path.join(coreDir, 'index.js'), packedCoreIndex, 'utf8');
    fs.writeFileSync(path.join(coreDir, 'vdom.js'), packedCoreVdom, 'utf8');

    const scopeMap = {
      'devtools/client': clientDir,
      client: clientDir,
      components: uiDir,
      core: coreDir,
    };

    try {
      const fetchAsset = (rawUrl, subPath, method = 'GET', extraHeaders = {}) =>
        serveDevToolsAssetResponse(
          {
            rawUrl,
            url: new URL(rawUrl, 'http://localhost'),
            method,
            request: { headers: new Headers(extraHeaders) },
          },
          subPath,
          scopeMap,
        );

      // 1. Canonical devtools/client/app.js under default & globalPrefix mounts
      for (const reqUrl of [
        '/__devtools/assets/devtools/client/app.js',
        '/v2/__devtools/assets/devtools/client/app.js',
        '/assets/devtools/client/app.js',
      ]) {
        const getRes = await fetchAsset(reqUrl, 'devtools/client/app.js', 'GET');
        assert.equal(getRes.status, 200);
        const body = await getRes.text();
        const expectedLen = Buffer.byteLength(body, 'utf8');
        assert.equal(Number(getRes.headers.get('content-length')), expectedLen);
        assert.notEqual(expectedLen, Buffer.byteLength(packedAppJs, 'utf8'), 'Rewritten length must differ from raw disk size');

        const headRes = await fetchAsset(reqUrl, 'devtools/client/app.js', 'HEAD');
        assert.equal(headRes.status, 200);
        assert.equal(await headRes.text(), '');
        assert.equal(Number(headRes.headers.get('content-length')), expectedLen, 'HEAD Content-Length must match rewritten UTF-8 byte length');
        assert.equal(headRes.headers.get('etag'), getRes.headers.get('etag'), 'HEAD and GET ETag must match');

        // Conditional 304 matches rewritten ETag
        const etag = getRes.headers.get('etag') || '';
        const res304 = await fetchAsset(reqUrl, 'devtools/client/app.js', 'GET', { 'if-none-match': etag });
        assert.equal(res304.status, 304);

        // Verify all real ESM imports/re-exports/dynamic imports were rewritten
        assert.ok(body.includes(`} from '../../core/index.js';`), 'Single-quoted static @nulweld/web must rewrite');
        assert.ok(body.includes(`} from "../../components/index.js";`), 'Double-quoted static @nulweld/components must rewrite');
        assert.ok(body.includes(`from '../../core/signals.js';`), 'Subpath @nulweld/web/* must rewrite');
        assert.ok(body.includes(`from "../../components/services.js";`), 'Subpath @nulweld/components/* must rewrite');
        assert.ok(body.includes(`import '../../core/index.js';`), 'Side-effect import must rewrite');
        assert.ok(body.includes(`export { NcButton } from '../../components/index.js';`), 'Named re-export must rewrite');
        assert.ok(body.includes(`export * from "../../core/index.js";`), 'Star re-export must rewrite');
        assert.ok(body.includes(`const re = /'/; import { computed } from '../../core/index.js';`), 'Import after regex literal must rewrite');
        assert.ok(
          body.includes(`import('../../components/index.js'), import("../../core/index.js"), import(\`../../core/index.js\`)`),
          'Dynamic import(...) with single/double/backtick quotes must rewrite',
        );
        assert.ok(body.includes(`import { helper } from './schema-form.js';`), 'Intra-package relative import must stay unchanged');

        // Comments, strings, template literals, and method calls MUST NOT be corrupted
        assert.ok(body.includes(`// Comment mentioning import { fake } from '@nulweld/web' must stay untouched`));
        assert.ok(body.includes(`/* Block comment: export * from "@nulweld/components" */`));
        assert.ok(body.includes(`obj.import('@nulweld/web')`));
        assert.ok(body.includes(`const snippet = \`import { h } from '@nulweld/web';\\nimport { NcButton } from "@nulweld/components";\`;`));
        assert.ok(body.includes(`"Loading Nulweld Developer Portal… → from '@nulweld/web'"`));

        // Verify resolved browser URLs point to valid asset paths for this mount prefix
        const baseAssetPrefix = reqUrl.slice(0, reqUrl.indexOf('/devtools/client/app.js'));
        assert.equal(new URL('../../core/index.js', `http://localhost${reqUrl}`).pathname, `${baseAssetPrefix}/core/index.js`);
        assert.equal(new URL('../../components/index.js', `http://localhost${reqUrl}`).pathname, `${baseAssetPrefix}/components/index.js`);
      }

      // 2. Legacy alias `/<basePath>/client/app.js` rewrites to `../assets/core/index.js` & `../assets/components/index.js`
      const legacyGet = await fetchAsset('/__devtools/client/app.js', 'client/app.js', 'GET');
      const legacyBody = await legacyGet.text();
      const legacyLen = Buffer.byteLength(legacyBody, 'utf8');
      assert.equal(legacyGet.status, 200);
      assert.equal(Number(legacyGet.headers.get('content-length')), legacyLen);
      assert.ok(legacyBody.includes(`} from '../assets/core/index.js';`));
      assert.ok(legacyBody.includes(`} from "../assets/components/index.js";`));
      assert.equal(new URL('../assets/core/index.js', 'http://localhost/__devtools/client/app.js').pathname, '/__devtools/assets/core/index.js');
      assert.equal(new URL('../assets/components/index.js', 'http://localhost/__devtools/client/app.js').pathname, '/__devtools/assets/components/index.js');

      const legacyHead = await fetchAsset('/__devtools/client/app.js', 'client/app.js', 'HEAD');
      assert.equal(legacyHead.status, 200);
      assert.equal(Number(legacyHead.headers.get('content-length')), legacyLen);
      assert.equal(legacyHead.headers.get('etag'), legacyGet.headers.get('etag'));

      // Direct /assets/client/app.js resolves within /assets/ -> ../core/index.js
      const assetsClientGet = await fetchAsset('/__devtools/assets/client/app.js', 'client/app.js', 'GET');
      const assetsClientBody = await assetsClientGet.text();
      assert.ok(assetsClientBody.includes(`} from '../core/index.js';`));
      assert.ok(assetsClientBody.includes(`} from "../components/index.js";`));
      assert.notEqual(assetsClientGet.headers.get('etag'), legacyGet.headers.get('etag'));

      // 3. @nulweld/components root files -> ../core/index.js
      for (const uiFile of ['components/index.js', 'components/services.js', 'components/basic-components.js', 'components/form-data-components.js']) {
        const res = await fetchAsset(`/__devtools/assets/${uiFile}`, uiFile, 'GET');
        assert.equal(res.status, 200);
        const text = await res.text();
        assert.ok(
          text.includes(`'../core/index.js'`) || text.includes(`"../core/index.js"`),
          `Expected ${uiFile} to rewrite @nulweld/web -> ../core/index.js`,
        );
        assert.equal(text.includes('@nulweld/web'), false, `Zero bare @nulweld/web should remain in ${uiFile}`);
        const head = await fetchAsset(`/__devtools/assets/${uiFile}`, uiFile, 'HEAD');
        assert.equal(Number(head.headers.get('content-length')), Buffer.byteLength(text, 'utf8'));
      }

      // 4. @nulweld/components/components/*.js -> ../../core/index.js (and deeper nested .mjs -> ../../../core/index.js)
      const btnGet = await fetchAsset('/__devtools/assets/components/components/button.js', 'components/components/button.js', 'GET');
      const btnText = await btnGet.text();
      assert.equal(btnGet.status, 200);
      assert.ok(btnText.includes(`from '../../core/index.js';`));
      assert.equal(Number(btnGet.headers.get('content-length')), Buffer.byteLength(btnText, 'utf8'));
      const btnHead = await fetchAsset('/__devtools/assets/components/components/button.js', 'components/components/button.js', 'HEAD');
      assert.equal(Number(btnHead.headers.get('content-length')), Buffer.byteLength(btnText, 'utf8'));

      const deepGet = await fetchAsset('/__devtools/assets/components/components/deep/nested.mjs', 'components/components/deep/nested.mjs', 'GET');
      const deepText = await deepGet.text();
      assert.equal(deepGet.status, 200);
      assert.ok(deepText.includes(`from '../../../core/index.js';`));

      // 5. Same-directory core/vdom.js -> ./index.js (valid browser relative URL, never bare "index.js")
      const coreVdomGet = await fetchAsset('/__devtools/assets/core/vdom.js', 'core/vdom.js', 'GET');
      const coreVdomText = await coreVdomGet.text();
      assert.ok(coreVdomText.includes(`from './index.js';`));

      // 6. Strict CSP & zero inline scripts invariant remains intact
      const html = renderDevToolsHtml({ basePath: '/__devtools' });
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('[M-18] styles select.nc-input and select.nc-input.nc-input-sm using only @nulweld/styles tokens with zero hardcoded colors and danger error state', () => {
    const devtoolsCss = fs.readFileSync(path.join(DEVTOOLS_PKG_DIR, 'client/devtools.css'), 'utf8');
    const tokensCss = fs.readFileSync(path.resolve(DEVTOOLS_PKG_DIR, '../styles/tokens.css'), 'utf8');

    // Collect every CSS custom property defined in @nulweld/styles/tokens.css
    const definedTokens = new Set();
    for (const m of tokensCss.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)) {
      definedTokens.add(m[1]);
    }
    assert.ok(definedTokens.size > 500, 'Expected tokens.css to define design tokens');

    // Strip CSS comments before checking rules & color literals
    const strippedCss = devtoolsCss.replace(/\/\*[\s\S]*?\*\//g, '');

    // Must define rules for select.nc-input, .nc-input-sm, focus/focus-visible, and danger error state
    assert.match(strippedCss, /select\.nc-input\s*\{/);
    assert.match(strippedCss, /select\.nc-input\.nc-input-sm\s*\{/);
    assert.match(strippedCss, /select\.nc-input:focus(?::not\(:disabled\))?/);
    assert.match(strippedCss, /select\.nc-input:focus-visible(?::not\(:disabled\))?/);
    assert.match(strippedCss, /select\.nc-input\.nc-input-danger\b/);

    // Every var(--...) token referenced in devtools.css must exist in tokens.css
    const missingTokens = [];
    for (const m of strippedCss.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)\s*(?:,|\))/g)) {
      if (!definedTokens.has(m[1])) {
        missingTokens.push(m[1]);
      }
    }
    assert.deepEqual(missingTokens, [], `devtools.css references undefined tokens: ${missingTokens.join(', ')}`);

    // Zero hardcoded hex/rgb/rgba/hsl/hsla color literals in devtools.css
    assert.doesNotMatch(
      strippedCss,
      /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(/i,
      'devtools.css must use ONLY @nulweld/styles CSS custom properties (zero hardcoded colors)',
    );

    // SchemaFieldControl renders <select> with nc-input-danger & aria-invalid="true" when error is present,
    // and clean nc-input nc-input-sm when valid
    const selectSchemaManifest = {
      meta: { title: 'Select Styling Test', basePath: '/__devtools', environment: 'test' },
      personas: [],
      routes: [
        {
          id: 'GET:/api/select-test',
          module: 'AppModule',
          controller: 'SelectController',
          handler: 'list',
          method: 'GET',
          path: '/',
          fullPath: '/api/select-test',
          status: 200,
          isPublic: true,
          roles: [],
          permissions: [],
          anyPermissions: [],
          guards: [],
          interceptors: [],
          pipes: [],
          filters: [],
          tags: [],
          schemas: {
            params: null,
            query: s
              .object({
                requiredStatus: s.enum(['draft', 'paid']),
                requiredActive: s.boolean(),
                optionalMode: s.enum(['fast', 'slow']).optional(),
              })
              .describeSchema(),
            body: null,
            headers: null,
            response: null,
          },
        },
      ],
      routeGroups: [],
      orm: { connected: false, entities: [], relations: [], migrations: { available: false, applied: [], pending: [], total: 0, upToDate: true } },
      di: { rootModule: 'AppModule', modules: [], edges: [], summary: { moduleCount: 0, globalModuleCount: 0, providerCount: 0, controllerCount: 0, scopes: {} } },
    };

    const rendered = renderToString(h(DevToolsApp, { initialManifest: selectSchemaManifest, initialTab: 'api' }));
    const selectTags = rendered.match(/<select\b[^>]*>/g) || [];
    assert.equal(selectTags.length, 3, `Expected 3 <select> controls (2 required errored + 1 optional valid), got ${selectTags.length}`);
    assert.match(selectTags[0], /class="nc-input nc-input-sm nc-input-danger"/);
    assert.match(selectTags[0], /aria-invalid="true"/);
    assert.match(selectTags[1], /class="nc-input nc-input-sm nc-input-danger"/);
    assert.match(selectTags[1], /aria-invalid="true"/);
    assert.match(selectTags[2], /class="nc-input nc-input-sm"/);
    assert.doesNotMatch(selectTags[2], /nc-input-danger/);
    assert.doesNotMatch(selectTags[2], /aria-invalid="true"/);
  });

  it('[M-20] caches rewritten JS/MJS assets with bounded LRU eviction and handles readFile ENOENT TOCTOU as 404', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-dt-m20-'));
    const clientDir = path.join(tmpRoot, 'client');
    const coreDir = path.join(tmpRoot, 'core');
    fs.mkdirSync(clientDir, { recursive: true });
    fs.mkdirSync(coreDir, { recursive: true });

    const appFile = path.join(clientDir, 'cached-app.js');
    const cssFile = path.join(clientDir, 'cached.css');
    fs.writeFileSync(appFile, `import { h } from '@nulweld/web';\nexport const v = 1;\n`, 'utf8');
    fs.writeFileSync(cssFile, `.dt-test { color: var(--text-basic-color); }\n`, 'utf8');
    fs.writeFileSync(path.join(coreDir, 'index.js'), 'export const h = () => null;\n', 'utf8');

    const scopeMap = {
      'devtools/client': clientDir,
      client: clientDir,
      core: coreDir,
    };

    const fetchAsset = (rawUrl, subPath, method = 'GET', extraHeaders = {}) =>
      serveDevToolsAssetResponse(
        {
          rawUrl,
          url: new URL(rawUrl, 'http://localhost'),
          method,
          request: { headers: new Headers(extraHeaders) },
        },
        subPath,
        scopeMap,
      );

    const origReadFile = fs.promises.readFile;
    /** @type {Map<string, number>} */
    const readCounts = new Map();
    let forceEnoentFor = /** @type {string | null} */ (null);

    try {
      fs.promises.readFile = async function patchedReadFile(filePath, ...rest) {
        const key = String(filePath);
        if (forceEnoentFor && key === forceEnoentFor) {
          const err = /** @type {any} */ (new Error(`ENOENT: ${key}`));
          err.code = 'ENOENT';
          throw err;
        }
        readCounts.set(key, (readCounts.get(key) || 0) + 1);
        return origReadFile.call(this, filePath, ...rest);
      };

      const reqUrl = '/__devtools/assets/devtools/client/cached-app.js';
      const subPath = 'devtools/client/cached-app.js';

      // 1. Cold GET reads once and rewrites
      const r1 = await fetchAsset(reqUrl, subPath, 'GET');
      assert.equal(r1.status, 200);
      const body1 = await r1.text();
      const etag1 = r1.headers.get('etag') || '';
      assert.ok(body1.includes(`from '../../core/index.js';`));
      assert.ok(etag1.startsWith('W/"'));
      assert.equal(readCounts.get(appFile), 1, 'Initial cold GET should read file once');

      // 2. Warm GET, HEAD, and conditional 304 must hit cache with 0 extra readFile calls
      const r2 = await fetchAsset(reqUrl, subPath, 'GET');
      assert.equal(r2.status, 200);
      assert.equal(await r2.text(), body1);
      assert.equal(r2.headers.get('etag'), etag1);
      assert.equal(Number(r2.headers.get('content-length')), Buffer.byteLength(body1, 'utf8'));

      const rHead = await fetchAsset(reqUrl, subPath, 'HEAD');
      assert.equal(rHead.status, 200);
      assert.equal(await rHead.text(), '');
      assert.equal(rHead.headers.get('etag'), etag1);
      assert.equal(Number(rHead.headers.get('content-length')), Buffer.byteLength(body1, 'utf8'));

      const r304 = await fetchAsset(reqUrl, subPath, 'GET', { 'if-none-match': etag1 });
      assert.equal(r304.status, 304);
      assert.equal(r304.headers.get('etag'), etag1);

      assert.equal(readCounts.get(appFile), 1, 'Warm GET/HEAD/304 must skip readFile and rewrite/hash');

      // 3. Updating file size/mtime invalidates cache entry cleanly
      const updatedSrc = `import { h } from '@nulweld/web';\nexport const v = 2222;\n`;
      fs.writeFileSync(appFile, updatedSrc, 'utf8');
      const rUpdated = await fetchAsset(reqUrl, subPath, 'GET');
      assert.equal(rUpdated.status, 200);
      const bodyUpdated = await rUpdated.text();
      assert.ok(bodyUpdated.includes('export const v = 2222;'));
      assert.notEqual(rUpdated.headers.get('etag'), etag1);
      assert.equal(readCounts.get(appFile), 2, 'Modified file must invalidate cache and re-read');

      // 4. Bounded eviction: serving 130 distinct JS files evicts oldest entry (`cached-app.js`)
      for (let i = 0; i < 130; i++) {
        const name = `evict-${i}.js`;
        fs.writeFileSync(path.join(clientDir, name), `import { h } from '@nulweld/web';\nexport const n = ${i};\n`, 'utf8');
        const res = await fetchAsset(`/__devtools/assets/devtools/client/${name}`, `devtools/client/${name}`, 'GET');
        assert.equal(res.status, 200);
      }
      const rAfterEvict = await fetchAsset(reqUrl, subPath, 'GET');
      assert.equal(rAfterEvict.status, 200);
      assert.equal(readCounts.get(appFile), 3, 'Oldest entry must be evicted once cache exceeds max entries');

      // 5. TOCTOU ENOENT between stat() and readFile() returns 404 (not 500) for both JS and non-JS assets
      const toctouJs = path.join(clientDir, 'toctou.js');
      fs.writeFileSync(toctouJs, `import { h } from '@nulweld/web';\n`, 'utf8');
      forceEnoentFor = toctouJs;
      const js404 = await fetchAsset('/__devtools/assets/devtools/client/toctou.js', 'devtools/client/toctou.js', 'GET');
      assert.equal(js404.status, 404);
      assert.equal(js404.headers.get('x-content-type-options'), 'nosniff');

      forceEnoentFor = cssFile;
      const css404 = await fetchAsset('/__devtools/assets/devtools/client/cached.css', 'devtools/client/cached.css', 'GET');
      assert.equal(css404.status, 404);
      assert.equal(css404.headers.get('x-content-type-options'), 'nosniff');
    } finally {
      fs.promises.readFile = origReadFile;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('[M-21] tokenizes regex literals starting template interpolations, ignores non-import object/export keys, and rewrites `import from from`', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-dt-m21-'));
    const clientDir = path.join(tmpRoot, 'client');
    const coreDir = path.join(tmpRoot, 'core');
    const compDir = path.join(tmpRoot, 'components');
    fs.mkdirSync(clientDir, { recursive: true });
    fs.mkdirSync(coreDir, { recursive: true });
    fs.mkdirSync(compDir, { recursive: true });

    const edgeCaseJs = [
      // 1. Regex literals starting template interpolations (quotes, backticks, braces, char classes)
      `const tplRegexes = \`\${/'/} \${/"/} \${/\`/} \${/}/} \${/[/]/}\`;`,
      `import { h } from '@nulweld/web';`,
      `const divAfterTpl = \`\${1}\` / 2;`,
      // 2. Object property `import:` + adjacent template interpolations must NOT falsely match static import
      `const obj = { import: \`\${from} \${'@nulweld/web'}\` };`,
      `const keepObj = { import: \`\${from} \${"@nulweld/components"}\` };`,
      // 3. Export clause mentioning `import` followed by newline (ASI) + interpolated template must NOT corrupt string
      `export { import as exportedImport }`,
      `const afterExport = \`\${from} \${'@nulweld/web'}\`;`,
      // 4. Default/namespace bindings named `from` must rewrite cleanly
      `import from from '@nulweld/web';`,
      `import from, { signal } from '@nulweld/web';`,
      `import * as from from '@nulweld/components';`,
      // 5. Dynamic import with interpolated template stays untouched while static template & nested dynamic import rewrite
      `const dynSkip = (x) => import(\`@nulweld/\${x}\`);`,
      `const dynStatic = () => import(\`@nulweld/web\`);`,
      `const dynNested = async () => \`\${await import('@nulweld/components')}\`;`,
      '',
    ].join('\n');

    fs.writeFileSync(path.join(clientDir, 'edge.js'), edgeCaseJs, 'utf8');
    fs.writeFileSync(path.join(coreDir, 'index.js'), 'export const h = () => null;\n', 'utf8');
    fs.writeFileSync(path.join(compDir, 'index.js'), 'export const NcButton = () => null;\n', 'utf8');

    const scopeMap = {
      'devtools/client': clientDir,
      core: coreDir,
      components: compDir,
    };

    try {
      const res = await serveDevToolsAssetResponse(
        {
          rawUrl: '/__devtools/assets/devtools/client/edge.js',
          url: new URL('http://localhost/__devtools/assets/devtools/client/edge.js'),
          method: 'GET',
          request: { headers: new Headers() },
        },
        'devtools/client/edge.js',
        scopeMap,
      );
      assert.equal(res.status, 200);
      const out = await res.text();

      // Regex starting `${/.../}` did not desync subsequent static import
      assert.ok(out.includes(`const tplRegexes = \`\${/'/} \${/"/} \${/\`/} \${/}/} \${/[/]/}\`;`));
      assert.ok(out.includes(`import { h } from '../../core/index.js';`));
      assert.ok(out.includes(`const divAfterTpl = \`\${1}\` / 2;`));

      // Runtime strings inside `{ import: `${from} ${'@nulweld/web'}` }` and after `export { import as ... }` preserved untouched
      assert.ok(out.includes(`const obj = { import: \`\${from} \${'@nulweld/web'}\` };`), 'Object literal `import:` template data string must not be corrupted');
      assert.ok(out.includes(`const keepObj = { import: \`\${from} \${"@nulweld/components"}\` };`), 'Double-quoted template data string must not be corrupted');
      assert.ok(out.includes(`const afterExport = \`\${from} \${'@nulweld/web'}\`;`), 'Template after export { import as ... } must not be corrupted');

      // `import from from ...` variants all rewritten cleanly
      assert.ok(out.includes(`import from from '../../core/index.js';`), '`import from from` must rewrite');
      assert.ok(out.includes(`import from, { signal } from '../../core/index.js';`), '`import from, { signal } from` must rewrite');
      assert.ok(out.includes(`import * as from from '../../components/index.js';`), '`import * as from from` must rewrite');

      // Dynamic import template handling preserved
      assert.ok(out.includes(`const dynSkip = (x) => import(\`@nulweld/\${x}\`);`), 'Interpolated dynamic import must not rewrite');
      assert.ok(out.includes(`const dynStatic = () => import(\`../../core/index.js\`);`), 'Static template dynamic import must rewrite');
      assert.ok(out.includes(`const dynNested = async () => \`\${await import('../../components/index.js')}\`;`), 'Dynamic import inside template interpolation must rewrite');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('[L-11] rewrites \\x/\\u-escaped bare specifiers and escapes CR/LF/LS/PS line terminators when re-emitting rewritten specifiers', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-dt-l11-'));
    const clientDir = path.join(tmpRoot, 'client');
    const coreDir = path.join(tmpRoot, 'core');
    const compDir = path.join(tmpRoot, 'components');
    fs.mkdirSync(clientDir, { recursive: true });
    fs.mkdirSync(coreDir, { recursive: true });
    fs.mkdirSync(compDir, { recursive: true });

    // File 1: Contains NO literal `@nulweld/web` or `@nulweld/components` — only `\x` / `\u` escaped specifiers
    const escapedSpecJs = [
      `import { h } from '@nulweld/\\x77eb';`,
      `import { NcButton } from "@nulweld/\\u0063omponents";`,
      `import { signal } from '\\x40nulweld/\\u{77}eb';`,
      `export const lazy = () => import(\`@nulweld/\\x77eb\`);`,
      '',
    ].join('\n');

    // File 2: Specifier query/hash suffixes containing decoded CR, LF, U+2028, U+2029 escapes
    const lineTermJs = [
      `import { a } from '@nulweld/web?v=1\\r\\n2\\u20283\\u20294';`,
      `import { b } from "@nulweld/components#s=1\\r\\n2\\u20283\\u20294";`,
      `export const c = () => import(\`@nulweld/web?t=1\\r\\n2\\u20283\\u20294\`);`,
      '',
    ].join('\n');

    fs.writeFileSync(path.join(clientDir, 'escaped.js'), escapedSpecJs, 'utf8');
    fs.writeFileSync(path.join(clientDir, 'lineterm.js'), lineTermJs, 'utf8');
    fs.writeFileSync(path.join(coreDir, 'index.js'), 'export const h = () => null;\n', 'utf8');
    fs.writeFileSync(path.join(compDir, 'index.js'), 'export const NcButton = () => null;\n', 'utf8');

    const scopeMap = {
      'devtools/client': clientDir,
      core: coreDir,
      components: compDir,
    };

    try {
      const resEsc = await serveDevToolsAssetResponse(
        {
          rawUrl: '/__devtools/assets/devtools/client/escaped.js',
          url: new URL('http://localhost/__devtools/assets/devtools/client/escaped.js'),
          method: 'GET',
          request: { headers: new Headers() },
        },
        'devtools/client/escaped.js',
        scopeMap,
      );
      assert.equal(resEsc.status, 200);
      const outEsc = await resEsc.text();
      assert.ok(outEsc.includes(`import { h } from '../../core/index.js';`), '\\x-escaped @nulweld/web must rewrite');
      assert.ok(outEsc.includes(`import { NcButton } from "../../components/index.js";`), '\\u-escaped @nulweld/components must rewrite');
      assert.ok(outEsc.includes(`import { signal } from '../../core/index.js';`), 'Leading \\x40 + \\u{77} specifier must rewrite');
      assert.ok(outEsc.includes(`import(\`../../core/index.js\`)`), 'Template \\x-escaped dynamic import must rewrite');

      const resLt = await serveDevToolsAssetResponse(
        {
          rawUrl: '/__devtools/assets/devtools/client/lineterm.js',
          url: new URL('http://localhost/__devtools/assets/devtools/client/lineterm.js'),
          method: 'GET',
          request: { headers: new Headers() },
        },
        'devtools/client/lineterm.js',
        scopeMap,
      );
      assert.equal(resLt.status, 200);
      const outLt = await resLt.text();
      assert.ok(outLt.includes(`import { a } from '../../core/index.js?v=1\\r\\n2\\u20283\\u20294';`));
      assert.ok(outLt.includes(`import { b } from "../../components/index.js#s=1\\r\\n2\\u20283\\u20294";`));
      assert.ok(outLt.includes(`import(\`../../core/index.js?t=1\\r\\n2\\u20283\\u20294\`)`));
      // Zero unescaped CR, U+2028, or U+2029 emitted anywhere, and exact line count preserved (3 statements + trailing newline)
      assert.equal(outLt.includes('\r'), false, 'No raw CR may be emitted in rewritten JS');
      assert.equal(outLt.includes('\u2028'), false, 'No raw U+2028 may be emitted in rewritten JS');
      assert.equal(outLt.includes('\u2029'), false, 'No raw U+2029 may be emitted in rewritten JS');
      assert.equal(outLt.split('\n').length, 4, 'No raw LF may break single-line import statements');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('[L-12] rejects trailing slashes and repeated slashes in DevTools asset paths with 404', async () => {
    // 1. Direct resolveDevToolsAsset rejections
    for (const badSubPath of [
      'devtools/client/app.js/',
      'devtools/client//app.js',
      'devtools/client/sub//app.js',
      '//devtools/client/app.js',
      'client/app.js/',
      'client//app.js',
    ]) {
      const res = resolveDevToolsAsset(badSubPath);
      assert.equal(res.ok, false, `Expected resolveDevToolsAsset("${badSubPath}") to fail`);
      assert.equal(res.status, 404, `Expected 404 for "${badSubPath}", got ${res.status}`);
    }

    // 2. Direct serveDevToolsAssetResponse rejections
    const directSlash = await serveDevToolsAssetResponse(
      { rawUrl: '/__devtools/assets/devtools/client/app.js/', method: 'GET', request: { headers: new Headers() } },
      'devtools/client/app.js/',
    );
    assert.equal(directSlash.status, 404);

    const directDouble = await serveDevToolsAssetResponse(
      { rawUrl: '/__devtools/assets/devtools/client//app.js', method: 'GET', request: { headers: new Headers() } },
      'devtools/client//app.js',
    );
    assert.equal(directDouble.status, 404);

    // 3. Full HTTP router end-to-end (must return 404 even after router normalizePath collapses slashes)
    const AppModule = buildSampleAppModule({ enabled: true });
    const app = await createServer(AppModule, { logger: { level: 'silent' } });
    try {
      for (const badUrl of [
        '/__devtools/assets/devtools/client/app.js/',
        '/__devtools/assets/devtools/client//app.js',
        '/__devtools/assets//devtools/client/app.js',
        '/__devtools/client/app.js/',
        '/__devtools/client//app.js',
        '/__devtools/assets/devtools/client/app.js/?v=1',
      ]) {
        const res = await app.fetch(badUrl);
        assert.equal(res.status, 404, `Expected 404 for non-canonical URL "${badUrl}", got ${res.status}`);
      }

      // Canonical URLs continue returning 200 OK
      assert.equal((await app.fetch('/__devtools/assets/devtools/client/app.js')).status, 200);
      assert.equal((await app.fetch('/__devtools/client/app.js')).status, 200);
    } finally {
      await app.close();
    }
  });

  it('[L-13] wires deterministic id/forId, required, and aria-describedby on SchemaFieldControl native <select> elements', () => {
    const a11yManifest = {
      meta: { title: 'A11y Select Test', basePath: '/__devtools', environment: 'test' },
      personas: [],
      routes: [
        {
          id: 'POST:/api/a11y-select',
          module: 'AppModule',
          controller: 'A11yController',
          handler: 'create',
          method: 'POST',
          path: '/',
          fullPath: '/api/a11y-select',
          status: 201,
          isPublic: true,
          roles: [],
          permissions: [],
          anyPermissions: [],
          guards: [],
          interceptors: [],
          pipes: [],
          filters: [],
          tags: [],
          schemas: {
            params: null,
            query: s
              .object({
                status: s.enum(['draft', 'paid']),
                active: s.boolean(),
                hintedMode: s.enum(['fast', 'slow']).optional().describe('Execution speed'),
                bareFlag: s.boolean().optional(),
              })
              .describeSchema(),
            body: s
              .object({
                status: s.enum(['draft', 'paid']).default('draft'),
              })
              .describeSchema(),
            headers: null,
            response: null,
          },
        },
      ],
      routeGroups: [],
      orm: { connected: false, entities: [], relations: [], migrations: { available: false, applied: [], pending: [], total: 0, upToDate: true } },
      di: { rootModule: 'AppModule', modules: [], edges: [], summary: { moduleCount: 0, globalModuleCount: 0, providerCount: 0, controllerCount: 0, scopes: {} } },
    };

    const html = renderToString(h(DevToolsApp, { initialManifest: a11yManifest, initialTab: 'api' }));
    const selectTags = html.match(/<select\b[^>]*>/g) || [];
    assert.equal(selectTags.length, 5, `Expected 5 <select> elements (4 query + 1 body), got ${selectTags.length}`);

    // 1. Required errored enum select (`query.status`)
    assert.match(selectTags[0], /\bid="dt-field-query-status"/);
    assert.match(selectTags[0], /\brequired\b/);
    assert.match(selectTags[0], /\baria-invalid="true"/);
    assert.match(selectTags[0], /\baria-describedby="dt-field-query-status-error"/);
    assert.ok(html.includes('for="dt-field-query-status"'), 'Label for must match enum select id');
    assert.ok(html.includes('id="dt-field-query-status-error"'), 'Error span id must match aria-describedby');

    // 2. Required errored boolean select (`query.active`)
    assert.match(selectTags[1], /\bid="dt-field-query-active"/);
    assert.match(selectTags[1], /\brequired\b/);
    assert.match(selectTags[1], /\baria-invalid="true"/);
    assert.match(selectTags[1], /\baria-describedby="dt-field-query-active-error"/);
    assert.ok(html.includes('for="dt-field-query-active"'), 'Label for must match boolean select id');
    assert.ok(html.includes('id="dt-field-query-active-error"'), 'Boolean error span id must match aria-describedby');

    // 3. Optional valid enum select with hint (`query.hintedMode`)
    assert.match(selectTags[2], /\bid="dt-field-query-hintedMode"/);
    assert.doesNotMatch(selectTags[2], /\brequired\b/);
    assert.doesNotMatch(selectTags[2], /\baria-invalid=/);
    assert.match(selectTags[2], /\baria-describedby="dt-field-query-hintedMode-hint"/);
    assert.ok(html.includes('for="dt-field-query-hintedMode"'));
    assert.ok(html.includes('id="dt-field-query-hintedMode-hint"'));

    // 4. Optional valid boolean select without hint (`query.bareFlag`) -> no dangling aria-describedby
    assert.match(selectTags[3], /\bid="dt-field-query-bareFlag"/);
    assert.doesNotMatch(selectTags[3], /\brequired\b/);
    assert.doesNotMatch(selectTags[3], /\baria-describedby=/);
    assert.ok(html.includes('for="dt-field-query-bareFlag"'));

    // 5. Same field name `status` in `body` section gets a distinct id (`dt-field-body-status`) + default hint
    assert.match(selectTags[4], /\bid="dt-field-body-status"/);
    assert.doesNotMatch(selectTags[4], /\brequired\b/);
    assert.match(selectTags[4], /\baria-describedby="dt-field-body-status-hint"/);
    assert.ok(html.includes('for="dt-field-body-status"'));
    assert.ok(html.includes('id="dt-field-body-status-hint"'));
  });
});

// ============================================================================
// 7. Review Findings Regressions (M-24, M-25, L-9, L-11)
// ============================================================================

describe('DevTools — Review Findings Regressions (M-24, M-25, L-9, L-11)', () => {
  it('[M-24] redacts sensitive const/value/values/enum across all JSON Schema subschema containers and isolates r.meta DAG budget from route fields', async () => {
    // Build a huge shared-reference DAG (>25k virtual nodes) for `r.meta` placed BEFORE guards/interceptors/pipes/filters
    let hugeMeta = /** @type {any} */ ({ leaf: 'ok', apiKey: 'LEAK_HUGE_META_KEY' });
    for (let i = 0; i < 18; i++) {
      hugeMeta = { left: hugeMeta, right: hugeMeta };
    }

    const customManifest = await buildDevToolsManifest({
      routeRegistry: {
        getRouteManifest: () => [
          {
            id: 'POST:/api/secure',
            module: 'SecModule',
            controller: 'SecController',
            handler: 'submit',
            method: 'POST',
            path: '/api/secure',
            fullPath: '/api/secure',
            meta: hugeMeta,
            guards: ['AuthGuard', 'RoleGuard'],
            interceptors: ['AuditInterceptor'],
            pipes: ['ValidationPipe'],
            filters: ['HttpExceptionFilter'],
            schemas: {
              body: {
                type: 'object',
                properties: {
                  apiKey: { type: 'string', const: 'LEAK_CONST' },
                  authToken: { kind: 'literal', value: 'LEAK_LITERAL_VAL' },
                  secretMode: { kind: 'enum', values: ['LEAK_V1', 'LEAK_V2'], enum: ['LEAK_E1', 'LEAK_E2'] },
                  role: { kind: 'enum', values: ['admin', 'user'], enum: ['admin', 'user'], const: 'admin' },
                  publicTag: { kind: 'literal', value: 'public-val' },
                },
                prefixItems: [
                  {
                    type: 'object',
                    properties: {
                      password: { type: 'string', const: 'LEAK_PREFIX_ITEM', default: 'LEAK_PREFIX_DEF' },
                    },
                  },
                ],
                not: {
                  type: 'object',
                  properties: {
                    sessionToken: { type: 'string', enum: ['LEAK_NOT_ENUM'] },
                  },
                },
                if: {
                  type: 'object',
                  properties: { secret: { const: 'LEAK_IF' } },
                },
                then: {
                  type: 'object',
                  properties: { apiKey: { default: 'LEAK_THEN' } },
                },
                else: {
                  type: 'object',
                  properties: { cookie: { example: 'LEAK_ELSE' } },
                },
                $defs: {
                  SecretCredential: { type: 'string', const: 'LEAK_DEFS_KEY' },
                  SafeObj: {
                    type: 'object',
                    properties: {
                      passwordHash: { type: 'string', default: 'LEAK_DEFS_PROP' },
                      label: { type: 'string', default: 'visible-label' },
                    },
                  },
                },
                definitions: {
                  JwtToken: { type: 'string', enum: ['LEAK_DEFINITIONS'] },
                },
                patternProperties: {
                  '^x-api-key$': { type: 'string', const: 'LEAK_PATTERN_PROP' },
                },
                dependentSchemas: {
                  password: {
                    type: 'object',
                    properties: {
                      salt: { type: 'string', const: 'LEAK_DEP_SCHEMA' },
                    },
                  },
                },
              },
            },
          },
        ],
      },
    });

    const serialized = JSON.stringify(customManifest);
    for (const secret of [
      'LEAK_HUGE_META_KEY',
      'LEAK_CONST',
      'LEAK_LITERAL_VAL',
      'LEAK_V1',
      'LEAK_V2',
      'LEAK_E1',
      'LEAK_E2',
      'LEAK_PREFIX_ITEM',
      'LEAK_PREFIX_DEF',
      'LEAK_NOT_ENUM',
      'LEAK_IF',
      'LEAK_THEN',
      'LEAK_ELSE',
      'LEAK_DEFS_KEY',
      'LEAK_DEFS_PROP',
      'LEAK_DEFINITIONS',
      'LEAK_PATTERN_PROP',
      'LEAK_DEP_SCHEMA',
    ]) {
      assert.equal(serialized.includes(secret), false, `Secret "${secret}" must NOT leak into DevTools manifest`);
    }

    const r = customManifest.routes[0];
    // Route top-level fields must NOT be truncated or dropped by a huge `r.meta` DAG
    assert.deepEqual(r.guards, ['AuthGuard', 'RoleGuard']);
    assert.deepEqual(r.interceptors, ['AuditInterceptor']);
    assert.deepEqual(r.pipes, ['ValidationPipe']);
    assert.deepEqual(r.filters, ['HttpExceptionFilter']);

    // Sensitive fields redacted cleanly
    const body = r.schemas.body;
    assert.equal(body.properties.apiKey.const, '[REDACTED]');
    assert.equal(body.properties.authToken.value, '[REDACTED]');
    assert.deepEqual(body.properties.secretMode.values, ['[REDACTED]', '[REDACTED]']);
    assert.deepEqual(body.properties.secretMode.enum, ['[REDACTED]', '[REDACTED]']);
    assert.equal(body.prefixItems[0].properties.password.const, '[REDACTED]');
    assert.deepEqual(body.not.properties.sessionToken.enum, ['[REDACTED]']);
    assert.equal(body.if.properties.secret.const, '[REDACTED]');
    assert.equal(body.then.properties.apiKey.default, '[REDACTED]');
    assert.equal(body.else.properties.cookie.example, '[REDACTED]');
    assert.equal(body.$defs.SecretCredential.const, '[REDACTED]');
    assert.equal(body.$defs.SafeObj.properties.passwordHash.default, '[REDACTED]');
    assert.equal(body.$defs.SafeObj.properties.label.default, 'visible-label');
    assert.deepEqual(body.definitions.JwtToken.enum, ['[REDACTED]']);
    assert.equal(body.patternProperties['^x-api-key$'].const, '[REDACTED]');
    assert.equal(body.dependentSchemas.password.properties.salt.const, '[REDACTED]');

    // Non-sensitive fields preserved
    assert.equal(body.properties.role.const, 'admin');
    assert.deepEqual(body.properties.role.values, ['admin', 'user']);
    assert.equal(body.properties.publicTag.value, 'public-val');
  });

  it('[M-25] blocks double-slash, percent-encoded prefix, and portal/manifest traversal paths with 403', async () => {
    const AppModule = buildSampleAppModule({ enabled: true });
    const app = await createServer(AppModule, { logger: { level: 'silent' } });
    try {
      // Double-slash and percent-encoded asset/client prefix traversal MUST return 403 (NOT 200!)
      assert.equal((await app.fetch('/__devtools//assets/../api/manifest.json')).status, 403);
      assert.equal((await app.fetch('/__devtools/%61ssets/../api/manifest.json')).status, 403);
      assert.equal((await app.fetch('/%5f%5fdevtools/assets/../api/manifest.json')).status, 403);
      assert.equal((await app.fetch('/__devtools//client/../api/manifest.json')).status, 403);
      assert.equal((await app.fetch('/__devtools/%63lient/../api/manifest.json')).status, 403);

      // Direct non-asset traversal normalizing into portal or manifest MUST return 403
      assert.equal((await app.fetch('/__devtools/foo/../api/manifest.json')).status, 403);
      assert.equal((await app.fetch('/__devtools/foo/..')).status, 403);

      // Clean portal, manifest, and non-traversal double-slash (404) behave normally
      assert.equal((await app.fetch('/__devtools')).status, 200);
      assert.equal((await app.fetch('/__devtools/api/manifest.json')).status, 200);
      assert.equal((await app.fetch('/__devtools//assets/devtools/client/app.js')).status, 404);
    } finally {
      await app.close();
    }

    // Also verify under a dotted server globalPrefix (`/api/v1.0`)
    const PrefixedApp = buildSampleAppModule({ enabled: true });
    const prefixedApp = await createServer(PrefixedApp, { globalPrefix: '/api/v1.0', logger: { level: 'silent' } });
    try {
      assert.equal((await prefixedApp.fetch('/api/v1.0/__devtools//assets/../api/manifest.json')).status, 403);
      assert.equal((await prefixedApp.fetch('/api/v1.0/__devtools/%61ssets/../api/manifest.json')).status, 403);
      assert.equal((await prefixedApp.fetch('/api/v1.0/__devtools/api/manifest.json')).status, 200);
    } finally {
      await prefixedApp.close();
    }
  });

  it('[L-9] late NODE_ENV=production disablement intercepts root-mounted DevTools under dotted globalPrefix without hijacking unrelated routes ending in /${basePath}', async () => {
    const prevEnv = process.env.NODE_ENV;
    const StatusController = defineController('/status', {
      name: 'StatusController',
      setup: () => ({
        ping: route.get('/ping', { public: true, handler: () => ({ ok: true }) }),
      }),
    });
    const UserDocsController = defineController('/users', {
      name: 'UserDocsController',
      setup: () => ({
        userDevtools: route.get('/:id/__devtools', {
          public: true,
          handler: (ctx) => ({ userId: ctx.params.id }),
        }),
      }),
    });

    try {
      // Case A: Late flip BEFORE createServer with root-mounted DevTools (`path: '/'`) + dotted `globalPrefix: '/api/v1.0'` + `AuthGuard`
      process.env.NODE_ENV = 'development';
      const RootPreInitMod = defineModule({
        name: 'RootPreInitMod',
        imports: [
          AuthModule.forRoot({ secret: 'l9-test-secret-key-32-chars-minimum!' }),
          DevToolsModule.forRoot({ path: '/', guards: [AuthGuard] }),
        ],
        controllers: [StatusController],
      });
      process.env.NODE_ENV = 'production';
      const appPre = await createServer(RootPreInitMod, { globalPrefix: '/api/v1.0', logger: { level: 'silent' } });
      try {
        assert.equal((await appPre.fetch('/api/v1.0')).status, 404, 'Root portal under /api/v1.0 must return 404 (not 401)');
        assert.equal((await appPre.fetch('/api/v1.0', { method: 'POST' })).status, 404, 'POST root portal must return 404 (not 405)');
        assert.equal((await appPre.fetch('/api/v1.0/api/manifest.json')).status, 404);
        assert.equal((await appPre.fetch('/api/v1.0/api/manifest.json', { method: 'DELETE' })).status, 404);
        assert.equal((await appPre.fetch('/api/v1.0/assets/devtools/client/app.js')).status, 404);
        assert.equal((await appPre.fetch('/api/v1.0/client/app.js')).status, 404);
        assert.equal((await appPre.fetch('/api/v1.0/status/ping')).status, 200);
        assert.equal((await appPre.fetch('/api/v1.0/status/ping', { method: 'POST' })).status, 405);
      } finally {
        await appPre.close();
      }

      // Case B: Late flip AFTER createServer with root-mounted DevTools (`path: '/'`) + dotted `globalPrefix: '/api/v1.0'` + `AuthGuard`
      process.env.NODE_ENV = 'development';
      const RootPostInitMod = defineModule({
        name: 'RootPostInitMod',
        imports: [
          AuthModule.forRoot({ secret: 'l9-test-secret-key-32-chars-minimum!' }),
          DevToolsModule.forRoot({ path: '/', guards: [AuthGuard] }),
        ],
        controllers: [StatusController],
      });
      const appPost = await createServer(RootPostInitMod, { globalPrefix: '/api/v1.0', logger: { level: 'silent' } });
      try {
        process.env.NODE_ENV = 'production';
        assert.equal((await appPost.fetch('/api/v1.0', { method: 'POST' })).status, 404, 'POST root portal after post-init flip must return 404 (not 405)');
        assert.equal((await appPost.fetch('/api/v1.0')).status, 404, 'GET root portal after post-init flip must return 404 (not 401)');
        assert.equal((await appPost.fetch('/api/v1.0/api/manifest.json', { method: 'DELETE' })).status, 404);
        assert.equal((await appPost.fetch('/api/v1.0/api/manifest.json')).status, 404);
        assert.equal((await appPost.fetch('/api/v1.0/assets/devtools/client/app.js')).status, 404);
        assert.equal((await appPost.fetch('/api/v1.0/status/ping')).status, 200);
        assert.equal((await appPost.fetch('/api/v1.0/status/ping', { method: 'POST' })).status, 405);
      } finally {
        await appPost.close();
      }

      // Case C: Unrelated user route ending in `/__devtools` must NOT be hijacked after post-init NODE_ENV=production flip
      process.env.NODE_ENV = 'development';
      const UnrelatedRouteMod = defineModule({
        name: 'UnrelatedRouteMod',
        imports: [
          AuthModule.forRoot({ secret: 'l9-test-secret-key-32-chars-minimum!' }),
          DevToolsModule.forRoot({ path: '/__devtools', guards: [AuthGuard] }),
        ],
        controllers: [UserDocsController],
      });
      const appUnrelated = await createServer(UnrelatedRouteMod, { logger: { level: 'silent' } });
      try {
        process.env.NODE_ENV = 'production';
        const userRes = await appUnrelated.fetch('/users/42/__devtools');
        assert.equal(userRes.status, 200, 'Unrelated route ending in /__devtools must NOT be hijacked');
        assert.deepEqual(await userRes.json(), { userId: '42' });
        assert.equal((await appUnrelated.fetch('/users/42/__devtools', { method: 'POST' })).status, 405);
        assert.equal((await appUnrelated.fetch('/__devtools')).status, 404);
        assert.equal((await appUnrelated.fetch('/__devtools', { method: 'POST' })).status, 404);
      } finally {
        await appUnrelated.close();
      }

      // Case D: Named `/__devtools` under dotted `globalPrefix: '/api/v1.0'` + unrelated `/api/v1.0/users/42/__devtools`
      process.env.NODE_ENV = 'development';
      const DottedNamedMod = defineModule({
        name: 'DottedNamedMod',
        imports: [
          AuthModule.forRoot({ secret: 'l9-test-secret-key-32-chars-minimum!' }),
          DevToolsModule.forRoot({ path: '/__devtools', guards: [AuthGuard] }),
        ],
        controllers: [UserDocsController],
      });
      const appDottedNamed = await createServer(DottedNamedMod, { globalPrefix: '/api/v1.0', logger: { level: 'silent' } });
      try {
        process.env.NODE_ENV = 'production';
        assert.equal((await appDottedNamed.fetch('/api/v1.0/__devtools')).status, 404);
        assert.equal((await appDottedNamed.fetch('/api/v1.0/__devtools', { method: 'POST' })).status, 404);
        assert.equal((await appDottedNamed.fetch('/api/v1.0/__devtools/api/manifest.json')).status, 404);
        const userRes = await appDottedNamed.fetch('/api/v1.0/users/42/__devtools');
        assert.equal(userRes.status, 200);
        assert.deepEqual(await userRes.json(), { userId: '42' });
      } finally {
        await appDottedNamed.close();
      }
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  it('[L-11] buildResolvedUrl handles optional *wildcard? parameters cleanly', () => {
    const omitted = buildResolvedUrl({ fullPath: '/files/*path?', params: {} });
    assert.equal(omitted.pathWithQuery, '/files');
    assert.deepEqual(omitted.missingParams, []);

    const filled = buildResolvedUrl({ fullPath: '/files/*path?', params: { path: 'a/b/c.txt' } });
    assert.equal(filled.pathWithQuery, '/files/a/b/c.txt');
    assert.deepEqual(filled.missingParams, []);

    const slashesOnly = buildResolvedUrl({ fullPath: '/files/*path?', params: { path: '///' } });
    assert.equal(slashesOnly.pathWithQuery, '/files');
    assert.deepEqual(slashesOnly.missingParams, []);

    const unnamedOmitted = buildResolvedUrl({ fullPath: '/files/*?', params: {} });
    assert.equal(unnamedOmitted.pathWithQuery, '/files');
    assert.deepEqual(unnamedOmitted.missingParams, []);

    const unnamedFilled = buildResolvedUrl({ fullPath: '/files/*?', params: { wildcard: 'docs/guide.md' } });
    assert.equal(unnamedFilled.pathWithQuery, '/files/docs/guide.md');
    assert.deepEqual(unnamedFilled.missingParams, []);

    const regexFilled = buildResolvedUrl({ fullPath: '/files/*path(.*)?', params: { path: 'x/y' } });
    assert.equal(regexFilled.pathWithQuery, '/files/x/y');
    assert.deepEqual(regexFilled.missingParams, []);

    const regexOmitted = buildResolvedUrl({ fullPath: '/files/*path(.*)?', params: {} });
    assert.equal(regexOmitted.pathWithQuery, '/files');
    assert.deepEqual(regexOmitted.missingParams, []);

    const rootOmitted = buildResolvedUrl({ fullPath: '/*path?', params: {} });
    assert.equal(rootOmitted.pathWithQuery, '/');
    assert.deepEqual(rootOmitted.missingParams, []);

    // Required wildcard still flags missingParams
    const requiredMissing = buildResolvedUrl({ fullPath: '/files/*path', params: {} });
    assert.equal(requiredMissing.pathWithQuery, '/files/*path');
    assert.deepEqual(requiredMissing.missingParams, ['path']);
  });
});

// ============================================================================
// 8. Review Findings Regressions (M-26, M-27, L-15)
// ============================================================================

describe('DevTools — Review Findings Regressions (M-26, M-27, L-15)', () => {
  it('[M-26] redacts direct sensitive schema keys, all 6 JSON Schema subschema containers, sensitive extra schema slots, sensitive ORM enumValues, and survives throwing kind getters', async () => {
    const throwingKindSchema = {
      type: 'object',
      get kind() {
        throw new Error('exploding kind getter');
      },
      value: { secretField: 'LEAK_THROWING_KIND_VAL' },
    };

    const fakeDataSource = {
      name: 'default',
      dialect: 'sqlite',
      entities: [
        {
          name: 'SecretVault',
          table: 'secret_vaults',
          schema: null,
          softDelete: false,
          versioned: false,
          columns: [
            {
              propertyName: 'id',
              columnName: 'id',
              kind: 'int',
              primary: true,
              nullable: false,
            },
            {
              propertyName: 'apiKeyTier',
              columnName: 'api_key_tier',
              kind: 'enum',
              nullable: false,
              enumValues: ['LEAK_ORM_ENUM_ALPHA', 'LEAK_ORM_ENUM_BETA'],
            },
            {
              propertyName: 'hiddenTier',
              columnName: 'hidden_tier',
              kind: 'enum',
              select: false,
              nullable: false,
              enumValues: ['LEAK_HIDDEN_ENUM_1'],
            },
            {
              propertyName: 'status',
              columnName: 'status',
              kind: 'enum',
              nullable: false,
              enumValues: ['draft', 'published'],
            },
          ],
          relations: [],
          indexes: [],
        },
      ],
      getEntityGraph() {
        return { entities: this.entities };
      },
    };

    const customManifest = await buildDevToolsManifest({
      dataSource: fakeDataSource,
      routeRegistry: {
        getRouteManifest: () => [
          {
            id: 'POST:/api/m26',
            module: 'M26Module',
            controller: 'M26Controller',
            handler: 'run',
            method: 'POST',
            path: '/api/m26',
            fullPath: '/api/m26',
            schemas: {
              body: {
                type: 'object',
                'x-api-key': 'LEAK_DIRECT_PRIMITIVE_KEY',
                authorization: { header: 'Bearer LEAK_DIRECT_AUTH_OBJ' },
                secret: 'LEAK_DIRECT_SECRET',
                properties: {
                  authToken: throwingKindSchema,
                  publicTag: { type: 'string', default: 'visible-tag' },
                },
                contains: {
                  type: 'object',
                  properties: { password: { type: 'string', const: 'LEAK_CONTAINS' } },
                },
                additionalItems: {
                  type: 'object',
                  properties: { apiKey: { type: 'string', default: 'LEAK_ADDITIONAL_ITEMS' } },
                },
                propertyNames: {
                  type: 'object',
                  properties: { secret: { type: 'string', enum: ['LEAK_PROPERTY_NAMES'] } },
                },
                unevaluatedProperties: {
                  type: 'object',
                  properties: { sessionToken: { type: 'string', example: 'LEAK_UNEVAL_PROPS' } },
                },
                unevaluatedItems: {
                  type: 'object',
                  properties: { credential: { type: 'string', const: 'LEAK_UNEVAL_ITEMS' } },
                },
                contentSchema: {
                  type: 'object',
                  properties: { jwt: { type: 'string', default: 'LEAK_CONTENT_SCHEMA' } },
                },
              },
              response: {
                type: 'object',
                unevaluatedProperties: false,
                additionalItems: false,
              },
              apiKey: {
                type: 'string',
                default: 'LEAK_EXTRA_SLOT_OBJ',
                const: 'LEAK_EXTRA_SLOT_CONST',
              },
              secretHeader: 'LEAK_EXTRA_SLOT_PRIM',
              customExtra: {
                type: 'string',
                default: 'visible-extra-default',
              },
            },
          },
        ],
      },
    });

    const serialized = JSON.stringify(customManifest);
    for (const secret of [
      'LEAK_DIRECT_PRIMITIVE_KEY',
      'LEAK_DIRECT_AUTH_OBJ',
      'LEAK_DIRECT_SECRET',
      'LEAK_THROWING_KIND_VAL',
      'LEAK_CONTAINS',
      'LEAK_ADDITIONAL_ITEMS',
      'LEAK_PROPERTY_NAMES',
      'LEAK_UNEVAL_PROPS',
      'LEAK_UNEVAL_ITEMS',
      'LEAK_CONTENT_SCHEMA',
      'LEAK_EXTRA_SLOT_OBJ',
      'LEAK_EXTRA_SLOT_CONST',
      'LEAK_EXTRA_SLOT_PRIM',
      'LEAK_ORM_ENUM_ALPHA',
      'LEAK_ORM_ENUM_BETA',
      'LEAK_HIDDEN_ENUM_1',
    ]) {
      assert.equal(serialized.includes(secret), false, `Secret "${secret}" must NOT leak into DevTools manifest`);
    }

    const r = customManifest.routes[0];
    const body = r.schemas.body;
    assert.equal(body['x-api-key'], '[REDACTED]');
    assert.equal(body.authorization, '[REDACTED]');
    assert.equal(body.secret, '[REDACTED]');
    assert.equal(body.properties.authToken.kind, '[Unreadable]');
    assert.equal(body.properties.authToken.value, '[REDACTED]');
    assert.equal(body.properties.publicTag.default, 'visible-tag');
    assert.equal(body.contains.properties.password.const, '[REDACTED]');
    assert.equal(body.additionalItems.properties.apiKey.default, '[REDACTED]');
    assert.deepEqual(body.propertyNames.properties.secret.enum, ['[REDACTED]']);
    assert.equal(body.unevaluatedProperties.properties.sessionToken.example, '[REDACTED]');
    assert.equal(body.unevaluatedItems.properties.credential.const, '[REDACTED]');
    assert.equal(body.contentSchema.properties.jwt.default, '[REDACTED]');
    assert.equal(r.schemas.response.unevaluatedProperties, false);
    assert.equal(r.schemas.response.additionalItems, false);
    assert.equal(r.schemas.apiKey.default, '[REDACTED]');
    assert.equal(r.schemas.apiKey.const, '[REDACTED]');
    assert.equal(r.schemas.secretHeader, '[REDACTED]');
    assert.equal(r.schemas.customExtra.default, 'visible-extra-default');

    // ORM enumValues redaction
    const ormCols = customManifest.orm.entities[0].columns;
    assert.deepEqual(ormCols.find((c) => c.propertyName === 'apiKeyTier').enumValues, ['[REDACTED]', '[REDACTED]']);
    assert.deepEqual(ormCols.find((c) => c.propertyName === 'hiddenTier').enumValues, ['[REDACTED]']);
    assert.deepEqual(ormCols.find((c) => c.propertyName === 'status').enumValues, ['draft', 'published']);
  });

  it('[M-27] late NODE_ENV=production prevents 405 oracle with root controller and does not hijack unprefixed SPA/static routes on root DevTools mount', async () => {
    const prevEnv = process.env.NODE_ENV;
    const RootHomeController = defineController('/', {
      name: 'RootHomeController',
      setup: () => ({
        home: route.get('/', { public: true, handler: () => ({ home: true }) }),
      }),
    });
    const StatusController = defineController('/status', {
      name: 'StatusController',
      setup: () => ({
        ping: route.get('/ping', { public: true, handler: () => ({ ok: true }) }),
      }),
    });

    try {
      // Case 1: Named DevTools (`/__devtools`) + RootController (`GET /`) + `globalPrefix: '/api'`
      // After late `NODE_ENV=production`, POST to `/api/__devtools*` MUST return 404 (NOT 405 oracle!)
      process.env.NODE_ENV = 'development';
      const WithRootCtrlMod = defineModule({
        name: 'WithRootCtrlMod',
        imports: [
          AuthModule.forRoot({ secret: 'm27-test-secret-key-32-chars-min!' }),
          DevToolsModule.forRoot({ path: '/__devtools', guards: [AuthGuard] }),
        ],
        controllers: [RootHomeController, StatusController],
      });
      const app1 = await createServer(WithRootCtrlMod, { globalPrefix: '/api', logger: { level: 'silent' } });
      try {
        process.env.NODE_ENV = 'production';
        assert.equal((await app1.fetch('/api/__devtools', { method: 'POST' })).status, 404, 'POST /api/__devtools must return 404 (not 405 oracle)');
        assert.equal((await app1.fetch('/api/__devtools/api/manifest.json', { method: 'POST' })).status, 404, 'POST /api/__devtools/api/manifest.json must return 404 (not 405)');
        assert.equal((await app1.fetch('/api/__devtools/assets/devtools/client/app.js', { method: 'POST' })).status, 404, 'POST /api/__devtools/assets/* must return 404 (not 405)');
        assert.equal((await app1.fetch('/api/__devtools')).status, 404, 'GET /api/__devtools must return 404 (not 401)');
        assert.equal((await app1.fetch('/api/__devtools/api/manifest.json')).status, 404);
        assert.equal((await app1.fetch('/api/__devtools/assets/devtools/client/app.js')).status, 404);

        // RootController at GET /api continues working normally (200 on GET, 405 on POST)
        const homeRes = await app1.fetch('/api');
        assert.equal(homeRes.status, 200);
        assert.deepEqual(await homeRes.json(), { home: true });
        assert.equal((await app1.fetch('/api', { method: 'POST' })).status, 405);
        assert.equal((await app1.fetch('/api/status/ping')).status, 200);
        assert.equal((await app1.fetch('/api/status/ping', { method: 'POST' })).status, 405);
      } finally {
        await app1.close();
      }

      // Case 2: Root-mounted DevTools (`path: '/'`) under server `globalPrefix: '/api'` (without repeating globalPrefix)
      // + unprefixed SPA/static middleware serving `GET /` and `GET /assets/main.js`
      process.env.NODE_ENV = 'development';
      const SpaStaticMod = defineModule({
        name: 'SpaStaticMod',
        middleware: [
          async (ctx, next) => {
            if (ctx.method === 'GET' && ctx.url.pathname === '/') {
              return new Response('<html><body>SPA HOME</body></html>', {
                status: 200,
                headers: { 'content-type': 'text/html; charset=utf-8' },
              });
            }
            if (ctx.method === 'GET' && ctx.url.pathname === '/assets/main.js') {
              return new Response('console.log("spa-bundle");', {
                status: 200,
                headers: { 'content-type': 'application/javascript; charset=utf-8' },
              });
            }
            return next();
          },
        ],
      });
      const RootMountSpaMod = defineModule({
        name: 'RootMountSpaMod',
        imports: [
          AuthModule.forRoot({ secret: 'm27-test-secret-key-32-chars-min!' }),
          DevToolsModule.forRoot({ path: '/', guards: [AuthGuard] }),
          SpaStaticMod,
        ],
        controllers: [StatusController],
      });
      const app2 = await createServer(RootMountSpaMod, { globalPrefix: '/api', logger: { level: 'silent' } });
      try {
        process.env.NODE_ENV = 'production';

        // Unprefixed SPA routes MUST NOT be hijacked to 404 before prefix is inferred!
        const spaHomeBefore = await app2.fetch('/');
        assert.equal(spaHomeBefore.status, 200, 'Unprefixed GET / SPA must NOT be hijacked to 404');
        assert.ok((await spaHomeBefore.text()).includes('SPA HOME'));

        const spaAssetBefore = await app2.fetch('/assets/main.js');
        assert.equal(spaAssetBefore.status, 200, 'Unprefixed GET /assets/main.js must NOT be hijacked to 404');
        assert.ok((await spaAssetBefore.text()).includes('spa-bundle'));

        // Prefixed disabled DevTools endpoints MUST return 404 (not 405, not 401)
        assert.equal((await app2.fetch('/api', { method: 'POST' })).status, 404, 'POST /api must return 404 (not 405)');
        assert.equal((await app2.fetch('/api/api/manifest.json', { method: 'DELETE' })).status, 404, 'DELETE /api/api/manifest.json must return 404 (not 405)');
        assert.equal((await app2.fetch('/api/assets/devtools/client/app.js', { method: 'POST' })).status, 404, 'POST /api/assets/* must return 404 (not 405)');
        assert.equal((await app2.fetch('/api')).status, 404, 'GET /api must return 404 (not 401)');
        assert.equal((await app2.fetch('/api/api/manifest.json')).status, 404);
        assert.equal((await app2.fetch('/api/assets/devtools/client/app.js')).status, 404);

        // Unprefixed SPA routes STILL return 200 AFTER inferredGlobalPrefix is cached
        const spaHomeAfter = await app2.fetch('/');
        assert.equal(spaHomeAfter.status, 200);
        const spaAssetAfter = await app2.fetch('/assets/main.js');
        assert.equal(spaAssetAfter.status, 200);

        // Non-DevTools controller under /api works normally
        assert.equal((await app2.fetch('/api/status/ping')).status, 200);
        assert.equal((await app2.fetch('/api/status/ping', { method: 'POST' })).status, 405);
      } finally {
        await app2.close();
      }

      // Case 3: Root-mounted DevTools (`path: '/'`) with NO globalPrefix (`''`) after post-init flip
      process.env.NODE_ENV = 'development';
      const UnprefixedRootMod = defineModule({
        name: 'UnprefixedRootMod',
        imports: [
          AuthModule.forRoot({ secret: 'm27-test-secret-key-32-chars-min!' }),
          DevToolsModule.forRoot({ path: '/', guards: [AuthGuard] }),
        ],
        controllers: [StatusController],
      });
      const app3 = await createServer(UnprefixedRootMod, { logger: { level: 'silent' } });
      try {
        process.env.NODE_ENV = 'production';
        assert.equal((await app3.fetch('/', { method: 'POST' })).status, 404, 'POST / on unprefixed root DevTools must return 404 (not 405)');
        assert.equal((await app3.fetch('/api/manifest.json', { method: 'DELETE' })).status, 404);
        assert.equal((await app3.fetch('/assets/devtools/client/app.js', { method: 'POST' })).status, 404);
        assert.equal((await app3.fetch('/')).status, 404, 'GET / on unprefixed root DevTools must return 404 (not 401)');
        assert.equal((await app3.fetch('/status/ping')).status, 200);
        assert.equal((await app3.fetch('/status/ping', { method: 'POST' })).status, 405);
      } finally {
        await app3.close();
      }
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  it('[L-15] buildResolvedUrl ignores Object.prototype properties for missing path/wildcard params', () => {
    // Missing :toString, :constructor, *valueOf must be flagged missing (never interpolated as native functions)
    const missing = buildResolvedUrl({
      fullPath: '/items/:toString/:constructor/*valueOf',
      params: {},
    });
    assert.deepEqual(missing.missingParams, ['toString', 'constructor', 'valueOf']);
    assert.equal(missing.pathWithQuery, '/items/:toString/:constructor/*valueOf');
    assert.equal(missing.pathWithQuery.includes('native%20code'), false);

    // Optional prototype-named params omitted cleanly when absent
    const optMissing = buildResolvedUrl({
      fullPath: '/items/:toString?/*constructor?',
      params: {},
    });
    assert.deepEqual(optMissing.missingParams, []);
    assert.equal(optMissing.pathWithQuery, '/items');

    // Explicit own properties with prototype-like names still interpolate normally
    const ownVals = buildResolvedUrl({
      fullPath: '/items/:toString/:constructor/*valueOf',
      params: { toString: 's1', constructor: 'c2', valueOf: 'a/b' },
    });
    assert.deepEqual(ownVals.missingParams, []);
    assert.equal(ownVals.pathWithQuery, '/items/s1/c2/a/b');

    // Null-prototype and null params objects work safely
    const nullProtoParams = Object.assign(Object.create(null), { id: '42' });
    const nullProtoRes = buildResolvedUrl({ fullPath: '/items/:id/:toString?', params: nullProtoParams });
    assert.deepEqual(nullProtoRes.missingParams, []);
    assert.equal(nullProtoRes.pathWithQuery, '/items/42');

    const nullRes = buildResolvedUrl({ fullPath: '/items/:id', params: /** @type {any} */ (null) });
    assert.deepEqual(nullRes.missingParams, ['id']);
  });

  it('[L-13] standalone createDevToolsAssetMiddleware({ basePath: "/" }) allows unrelated prefixed colon-verb routes while still blocking direct colons and prefixed traversal', async () => {
    const StandaloneVerbController = defineController('/', {
      name: 'StandaloneVerbController',
      setup: () => ({
        archiveAsset: route.get('/api/assets/:id\\:archive', {
          handler: ({ params }) => ({ archived: params.id }),
        }),
        cancelClient: route.get('/v1/client/:id\\:cancel', {
          handler: ({ params }) => ({ cancelled: params.id }),
        }),
        getVersionedAsset: route.get('/api/v1.0/assets/:id', {
          handler: ({ params }) => ({ item: params.id }),
        }),
      }),
    });

    const StandaloneMod = defineModule({
      name: 'StandaloneAssetMiddlewareMod',
      controllers: [StandaloneVerbController],
      middleware: [createDevToolsAssetMiddleware({ basePath: '/' })],
    });

    const app = await createServer(StandaloneMod, { logger: { level: 'silent' } });
    try {
      // 1. Unrelated prefixed colon-verb & encoded-colon routes MUST pass through to app routing (200, not 403!)
      const r1 = await app.fetch('/api/assets/42:archive');
      assert.equal(r1.status, 200, 'Prefixed /api/assets/42:archive must NOT be rejected with 403');
      assert.deepEqual(await r1.json(), { archived: '42' });

      const r2 = await app.fetch('/v1/client/99:cancel');
      assert.equal(r2.status, 200, 'Prefixed /v1/client/99:cancel must NOT be rejected with 403');
      assert.deepEqual(await r2.json(), { cancelled: '99' });

      const r3 = await app.fetch('/api/v1.0/assets/item%3a123');
      assert.equal(r3.status, 200, 'Prefixed encoded colon /api/v1.0/assets/item%3a123 must NOT be rejected with 403');
      assert.deepEqual(await r3.json(), { item: 'item:123' });

      // 2. Traversal on prefixed routes is STILL blocked with 403 before URL normalization
      assert.equal((await app.fetch('/api/assets/../../package.json')).status, 403);
      assert.equal((await app.fetch('/v1/client/%2e%2e/index.js')).status, 403);

      // 3. Direct DevTools asset & client paths STILL enforce full isUnsafeAssetPath (blocking colons with 403)
      assert.equal((await app.fetch('/assets/devtools/client/app.js:stream')).status, 403);
      assert.equal((await app.fetch('/client/app.js:stream')).status, 403);

      // 4. Valid direct DevTools asset is STILL served with 200
      const okAsset = await app.fetch('/assets/devtools/client/app.js');
      assert.equal(okAsset.status, 200);
    } finally {
      await app.close();
    }

    // 5. Explicit globalPrefix makes /v1/assets/* a DIRECT match -> colon MUST still be blocked with 403
    const explicitMw = createDevToolsAssetMiddleware({ basePath: '/', globalPrefix: '/v1' });
    let nextCalled = false;
    const directPrefixedRes = await explicitMw(
      { method: 'GET', rawUrl: '/v1/assets/42:archive', url: new URL('http://localhost/v1/assets/42:archive') },
      async () => {
        nextCalled = true;
        return new Response('ok', { status: 200 });
      }
    );
    assert.equal(directPrefixedRes.status, 403);
    assert.equal(nextCalled, false);
  });
});
