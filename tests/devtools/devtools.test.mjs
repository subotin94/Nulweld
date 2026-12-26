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
  escapeHtml,
  renderDevToolsHtml,
  resolveDevToolsAsset,
  safeSerializeJson,
  sanitizeForJson,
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
      assert.equal(afterFirstPoll, 2); // compiled once for DevTools fallback cache
      await app.fetch('/__devtools/api/manifest.json');
      await app.fetch('/__devtools/api/manifest.json');
      await app.fetch('/__devtools/api/manifest.json');
      assert.equal(setupCalls, afterFirstPoll); // zero additional setup() executions across polls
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
      assert.match(html, /class="rc-theme-dark"/);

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
      assert.match(html, /class="rc-theme-default"/);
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
      assert.ok(stylesCss.includes('.rc-theme-default'));
      assert.ok(stylesCss.includes('.rc-theme-dark'));

      // DevTools stylesheet uses CSS custom properties
      const dtCssRes = await app.fetch('/__devtools/assets/devtools/client/devtools.css');
      assert.equal(dtCssRes.status, 200);
      const dtCss = await dtCssRes.text();
      assert.ok(dtCss.includes('var(--background-basic-color-1)'));
      assert.ok(dtCss.includes('.rc-theme-dark'));

      // Client ESM modules & sibling @nulweld/web / @nulweld/ui
      for (const assetPath of [
        '/__devtools/assets/devtools/client/app.js',
        '/__devtools/assets/devtools/client/schema-form.js',
        '/__devtools/assets/devtools/client/snippets.js',
        '/__devtools/assets/devtools/client/graph-layout.js',
        '/__devtools/assets/core/index.js',
        '/__devtools/assets/ui/index.js',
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

  it('rejects all path-traversal, encoded traversal, null byte, dotfile, disallowed scope/extension, and symlink escapes with 403', async () => {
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

    // Verify symlink escape detection in resolveDevToolsAsset
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-dt-sym-'));
    const outsideFile = path.join(os.tmpdir(), `nulweld-dt-secret-${Date.now()}.js`);
    fs.writeFileSync(outsideFile, 'export const secret = "nope";', 'utf8');
    const linkPath = path.join(tmpRoot, 'escape.js');
    try {
      let symlinkCreated = false;
      try {
        fs.symlinkSync(outsideFile, linkPath);
        symlinkCreated = true;
      } catch {
        // Windows without Developer Mode may forbid symlink creation; skip symlink assertion only then
      }
      if (symlinkCreated) {
        const res = resolveDevToolsAsset('client/escape.js', { client: tmpRoot });
        assert.equal(res.ok, false);
        assert.equal(res.status, 403);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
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
});
