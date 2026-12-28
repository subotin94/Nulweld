import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  AdminModule,
  AdminSecurityError,
  AdminService,
  assertAdminMutationCsrf,
  assertSafeComponentUrl,
  createAdminController,
  defineAdminResource,
  renderAdminHtml,
  safeInlineJson,
} from '../../packages/admin/index.js';
import { coercePrimaryKey, sanitizeActionResult, serializeJsonValue } from '../../packages/admin/resource.js';
import { buildAdminRouteGuards } from '../../packages/admin/security.js';
import { createAdminAssetResponse } from '../../packages/admin/ui.js';
import {
  createAdminApiClient,
  fromDateTimeLocalValue,
  loadExtensionModule,
  mountAdminApp,
  mountExtensionComponent,
  resolveExtensionModuleUrl,
  sanitizeComponentUrl,
  toDateInputValue,
  toDateTimeLocalValue,
} from '../../packages/admin/client/admin-app.js';
import {
  AuthGuard,
  AuthModule,
  Injectable,
  JwtService,
  OrmModule,
  RequestContext,
  RequireRoles,
  Scope,
  createServer,
  defineController,
  defineModule,
  inject,
  route,
  runInInjectionContext,
} from '../../packages/server/index.js';
import { createTestingModule } from '../../packages/server/testing.js';
import {
  DataSource,
  col,
  defineEntity,
  subscribeOrmQueries,
} from '../../packages/orm/index.js';

// ============================================================================
// Test Entities
// ============================================================================

const CustomerEntity = defineEntity({
  name: 'Customer',
  table: 'customers',
  columns: {
    id: col.uuid().primaryKey().generated('uuidv7'),
    name: col.varchar(120).notNull(),
    email: col.varchar(160).notNull().unique(),
    secretNote: col.text().nullable(), // hidden in Admin config (NOT ORM select:false)
    active: col.boolean().default(true),
    createdAt: col.createdAt(),
    updatedAt: col.updatedAt(),
  },
});

const UserEntity = defineEntity({
  name: 'User',
  table: 'users',
  columns: {
    id: col.uuid().primaryKey().generated('uuidv7'),
    email: col.varchar(160).notNull().unique(),
    fullName: col.varchar(120).notNull(),
    role: col.enum(['ADMIN', 'OPERATOR', 'VIEWER']).default('VIEWER'),
    // Hidden ONLY via Admin hiddenFields (NOT .select(false) on ORM!) to verify SQL projection exclusion
    passwordHash: col.varchar(255).default('hash_default'),
    // Hidden via ORM .select(false) AND Admin hiddenFields
    refreshTokenHash: col.varchar(255).nullable().select(false),
    apiSecret: col.varchar(128).default('top_secret_api_key'),
    mfaEnabled: col.boolean().default(true),
    avatarUrl: col.varchar(255).nullable(),
    createdBy: col.varchar(64).nullable(),
    createdAt: col.createdAt(),
    updatedAt: col.updatedAt(),
    deletedAt: col.deletedAt(),
  },
});

const OrderEntity = defineEntity({
  name: 'Order',
  table: 'orders',
  columns: {
    id: col.uuid().primaryKey().generated('uuidv7'),
    orderNumber: col.varchar(32).notNull().unique(),
    status: col.enum(['draft', 'confirmed', 'shipped', 'cancelled']).default('draft'),
    totalAmount: col.decimal(12, 2).default('0.00'),
    notes: col.text().nullable(),
    createdAt: col.createdAt(),
    updatedAt: col.updatedAt(),
    deletedAt: col.deletedAt(),
  },
  relations: (r) => ({
    customer: r.manyToOne(() => CustomerEntity, { foreignKey: 'customerId' }),
    secretVault: r.manyToOne(() => SecretVaultEntity, { foreignKey: 'secretVaultId' }),
  }),
});

// Entity WITHOUT soft-delete for testing hard-delete behavior
const TagEntity = defineEntity({
  name: 'Tag',
  table: 'tags',
  columns: {
    id: col.int().primaryKey().autoIncrement(),
    name: col.varchar(50).notNull(),
    color: col.varchar(32).default('blue'),
  },
});

// Deliberately UNREGISTERED entity that exists in DB — must NEVER be reachable via Admin!
const SecretVaultEntity = defineEntity({
  name: 'SecretVault',
  table: 'secret_vaults',
  columns: {
    id: col.uuid().primaryKey().generated('uuidv7'),
    label: col.varchar(80).notNull(),
    masterKey: col.varchar(255).notNull(),
  },
});

// ============================================================================
// Helper: Build full Admin test app with JWT RBAC, hooks, actions & audit log
// ============================================================================

const JWT_SECRET = 'test-admin-jwt-secret-key-0123456789';

async function createAdminFixture(extraOptions = {}) {
  /** @type {any[]} */
  const auditLog = [];
  /** @type {string[]} */
  const hookEvents = [];

  const hasPerm = (ctx, perm) => {
    const perms = ctx?.user?.permissions;
    return Array.isArray(perms) && (perms.includes('*') || perms.includes(perm));
  };

  const userResource = defineAdminResource(UserEntity, {
    label: 'Users',
    icon: 'users',
    displayField: 'email',
    // Explicitly test hiddenFields (including ones mistakenly mentioned in listColumns/fields/searchableFields!)
    hiddenFields: ['passwordHash', 'refreshTokenHash', 'apiSecret'],
    readOnlyFields: ['id', 'role', 'createdBy', 'createdAt', 'updatedAt'],
    searchableFields: ['email', 'fullName', 'passwordHash'], // passwordHash MUST be stripped!
    listColumns: ['email', 'fullName', 'role', 'mfaEnabled', 'passwordHash', 'createdAt'], // passwordHash MUST be stripped!
    permissions: {
      canView: (ctx) => hasPerm(ctx, 'admin.users.read'),
      canCreate: (ctx) => hasPerm(ctx, 'admin.users.write'),
      canEdit: (ctx) => hasPerm(ctx, 'admin.users.write'),
      canDelete: (ctx) => hasPerm(ctx, 'admin.users.delete'),
      canRestore: (ctx) => hasPerm(ctx, 'admin.users.restore'),
    },
    hooks: {
      beforeCreate: async (data, ctx) => {
        hookEvents.push('beforeCreate');
        return { ...data, createdBy: ctx.user?.id || 'system' };
      },
      afterCreate: async (record) => {
        hookEvents.push(`afterCreate:${record.email}`);
      },
      beforeUpdate: async (data) => {
        hookEvents.push('beforeUpdate');
        return data;
      },
      afterUpdate: async (record, _ctx, before) => {
        hookEvents.push(`afterUpdate:${before.fullName}->${record.fullName}`);
      },
      beforeDelete: async (record) => {
        hookEvents.push(`beforeDelete:${record.email}`);
      },
      afterDelete: async (record) => {
        hookEvents.push(`afterDelete:${record.email}`);
      },
      beforeRestore: async (record) => {
        hookEvents.push(`beforeRestore:${record.email}`);
      },
      afterRestore: async (record) => {
        hookEvents.push(`afterRestore:${record.email}`);
      },
    },
    actions: [
      {
        id: 'reset-mfa',
        label: 'Reset MFA',
        scope: 'row',
        confirm: 'Reset MFA for this user?',
        permission: (ctx) => hasPerm(ctx, 'admin.users.mfa'),
        handler: async ({ id, record, repository, payload }) => {
          assert.equal('passwordHash' in record, false, 'Action handler record must not expose hiddenFields');
          assert.equal('apiSecret' in record, false);
          await repository.update(id, { mfaEnabled: false });
          return { reset: true, reason: payload?.reason || 'admin' };
        },
      },
      {
        id: 'bulk-disable-mfa',
        label: 'Disable MFA (Bulk)',
        scope: 'bulk',
        confirm: 'Disable MFA for all selected users?',
        handler: async ({ ids, records, repository }) => {
          for (const rec of records) {
            assert.equal('passwordHash' in rec, false);
            await repository.update(rec.id, { mfaEnabled: false });
          }
          return { updated: ids.length };
        },
      },
    ],
    fields: {
      role: { widget: 'select', options: ['ADMIN', 'OPERATOR', 'VIEWER'] },
      avatarUrl: { cellComponent: '/admin-custom/avatar-cell.js', inputComponent: '/admin-custom/avatar-input.js' },
      passwordHash: { label: 'SHOULD NEVER APPEAR' }, // must be purged from metadata
    },
  });

  const customerResource = defineAdminResource(CustomerEntity, {
    label: 'Customers',
    displayField: 'name',
    hiddenFields: ['secretNote'],
    permissions: {
      canView: (ctx) => hasPerm(ctx, 'admin.customers.read'),
      canCreate: (ctx) => hasPerm(ctx, 'admin.customers.write'),
      canEdit: (ctx) => hasPerm(ctx, 'admin.customers.write'),
      canDelete: (ctx) => hasPerm(ctx, 'admin.customers.delete'),
    },
  });

  const orderResource = defineAdminResource(OrderEntity, {
    label: 'Orders',
    searchableFields: ['orderNumber', 'notes'],
    permissions: {
      canView: (ctx) => hasPerm(ctx, 'admin.orders.read'),
      canCreate: (ctx) => hasPerm(ctx, 'admin.orders.write'),
      canEdit: (ctx) => hasPerm(ctx, 'admin.orders.write'),
      canDelete: (ctx) => hasPerm(ctx, 'admin.orders.delete'),
      canRestore: (ctx) => hasPerm(ctx, 'admin.orders.write'),
    },
  });

  const mod = await createTestingModule({
    imports: [
      AuthModule.forRoot({
        jwt: { secret: JWT_SECRET, algorithm: 'HS256', expiresIn: '1h' },
      }),
      OrmModule.forRoot({
        type: 'sqlite',
        database: ':memory:',
        synchronize: true,
        entities: [CustomerEntity, UserEntity, OrderEntity, TagEntity, SecretVaultEntity],
      }),
      AdminModule.forRoot({
        path: '/admin',
        title: 'Nulweld Admin Test',
        authGuard: AuthGuard,
        onAudit: async (entry) => {
          auditLog.push(entry);
        },
        resources: [userResource, customerResource, orderResource, TagEntity],
        pages: [
          {
            id: 'overview',
            label: 'Dashboard',
            component: '/admin-custom/dashboard-page.js',
          },
          {
            id: 'super-only',
            label: 'Super Admin Ops',
            component: '/admin-custom/super-ops.js',
            permission: (ctx) => hasPerm(ctx, 'admin.super'),
          },
        ],
        ...extraOptions,
      }),
    ],
  }).compile();

  const jwt = mod.get(JwtService);
  const ds = mod.get(DataSource);

  const signToken = (user) => `Bearer ${jwt.sign(user)}`;

  const tokens = {
    admin: signToken({
      id: 'usr-admin-1',
      email: 'root@nulweld.dev',
      role: 'ADMIN',
      passwordHash: 'should-never-leak-into-meta-or-audit',
      permissions: ['*'],
    }),
    operator: signToken({
      id: 'usr-op-1',
      email: 'op@nulweld.dev',
      role: 'OPERATOR',
      permissions: ['admin.users.read', 'admin.users.write', 'admin.orders.read', 'admin.orders.write', 'admin.customers.read'],
    }),
    viewer: signToken({
      id: 'usr-view-1',
      email: 'viewer@nulweld.dev',
      role: 'VIEWER',
      permissions: ['admin.users.read', 'admin.orders.read'],
    }),
    restricted: signToken({
      id: 'usr-none-1',
      email: 'nobody@nulweld.dev',
      role: 'GUEST',
      permissions: [],
    }),
  };

  // Seed initial records across all entities (including unregistered SecretVaultEntity!)
  const vault = await ds.getRepository(SecretVaultEntity).insert({
    label: 'Root HSM',
    masterKey: 'ULTRA_SECRET_MASTER_KEY_999',
  });

  const customerA = await ds.getRepository(CustomerEntity).insert({
    name: 'Acme Industries',
    email: 'billing@acme.test',
    secretNote: 'INTERNAL_CREDIT_RISK_SECRET',
    active: true,
  });

  const customerB = await ds.getRepository(CustomerEntity).insert({
    name: 'Globex Corp',
    email: 'ap@globex.test',
    secretNote: 'CONFIDENTIAL_DISCOUNT_TIER',
    active: false,
  });

  const userAlice = await ds.getRepository(UserEntity).insert({
    email: 'alice@nulweld.dev',
    fullName: 'Alice Anderson',
    role: 'ADMIN',
    passwordHash: 'scrypt$alice_super_secret_hash',
    refreshTokenHash: 'refresh_alice_secret',
    apiSecret: 'alice_private_api_secret',
    mfaEnabled: true,
  });

  const userBob = await ds.getRepository(UserEntity).insert({
    email: 'bob@nulweld.dev',
    fullName: 'Bob Builder',
    role: 'OPERATOR',
    passwordHash: 'scrypt$bob_super_secret_hash',
    refreshTokenHash: 'refresh_bob_secret',
    apiSecret: 'bob_private_api_secret',
    mfaEnabled: true,
  });

  const userCharlie = await ds.getRepository(UserEntity).insert({
    email: 'charlie@nulweld.dev',
    fullName: 'Charlie Chaplin',
    role: 'VIEWER',
    passwordHash: 'scrypt$charlie_super_secret_hash',
    refreshTokenHash: 'refresh_charlie_secret',
    apiSecret: 'charlie_private_api_secret',
    mfaEnabled: false,
  });

  const order1 = await ds.getRepository(OrderEntity).insert({
    orderNumber: 'ORD-1001',
    status: 'confirmed',
    totalAmount: '250.00',
    notes: 'Priority freight',
    customerId: customerA.id,
    secretVaultId: vault.id,
  });

  const order2 = await ds.getRepository(OrderEntity).insert({
    orderNumber: 'ORD-1002',
    status: 'shipped',
    totalAmount: '890.50',
    notes: 'Standard parcel',
    customerId: customerB.id,
  });

  const order3 = await ds.getRepository(OrderEntity).insert({
    orderNumber: 'ORD-1003',
    status: 'draft',
    totalAmount: '45.00',
    notes: 'Priority review needed',
    customerId: customerA.id,
  });

  const tag1 = await ds.getRepository(TagEntity).insert({ name: 'Urgent', color: 'red' });

  return {
    mod,
    ds,
    tokens,
    auditLog,
    hookEvents,
    seeded: { vault, customerA, customerB, userAlice, userBob, userCharlie, order1, order2, order3, tag1 },
  };
}

// ============================================================================
// 1. Mandatory authGuard & Bootstrap Security Invariants
// ============================================================================

describe('@nulweld/admin — Bootstrap & Security Invariants', () => {
  it('throws AdminSecurityError if authGuard is omitted', () => {
    assert.throws(
      () => AdminModule.forRoot({ resources: [TagEntity] }),
      (err) => err instanceof AdminSecurityError && err.code === 'ADMIN_MISSING_AUTH_GUARD'
    );
    assert.throws(
      () => AdminModule.forRoot(),
      (err) => err instanceof AdminSecurityError && err.code === 'ADMIN_MISSING_AUTH_GUARD'
    );
  });

  it('throws AdminSecurityError if authGuard is invalid', () => {
    assert.throws(
      () => AdminModule.forRoot({ authGuard: /** @type {any} */ ({}) }),
      (err) => err instanceof AdminSecurityError && err.code === 'ADMIN_INVALID_AUTH_GUARD'
    );
    assert.throws(
      () => AdminModule.forRoot({ authGuard: [] }),
      (err) => err instanceof AdminSecurityError && err.code === 'ADMIN_INVALID_AUTH_GUARD'
    );
  });

  it('refuses allowUnauthenticatedDevOnly: true when NODE_ENV === "production"', async () => {
    const prevEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      assert.throws(
        () =>
          AdminModule.forRoot({
            allowUnauthenticatedDevOnly: true,
            resources: [TagEntity],
          }),
        (err) => err instanceof AdminSecurityError && err.code === 'ADMIN_PROD_UNAUTHENTICATED_FORBIDDEN'
      );

      // Also verify onModuleInit catches NODE_ENV flipped to production AFTER forRoot()
      process.env.NODE_ENV = 'development';
      const dynamicMod = AdminModule.forRoot({
        allowUnauthenticatedDevOnly: true,
        resources: [TagEntity],
      });
      process.env.NODE_ENV = 'production';
      const AppMod = defineModule({
        name: 'ProdFlipApp',
        imports: [
          OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: false, entities: [TagEntity] }),
          dynamicMod,
        ],
      });
      await assert.rejects(
        () => createServer(AppMod, { accessLog: false }),
        (err) => err instanceof AdminSecurityError && err.code === 'ADMIN_PROD_UNAUTHENTICATED_FORBIDDEN'
      );
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  it('allows allowUnauthenticatedDevOnly: true outside production', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          resources: [TagEntity],
        }),
      ],
    }).compile();

    try {
      const res = await mod.request('/admin/api/meta');
      assert.equal(res.status, 200);
      assert.equal(res.json.resources.length, 1);
      assert.equal(res.json.resources[0].slug, 'tags');
    } finally {
      await mod.close();
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  it('supports plain function authGuard, guard instances, and guard arrays', async () => {
    const fnGuard = (ctx) => {
      if (ctx.getHeader('x-admin-key') !== 'secret-pass') return false;
      ctx.user = { id: 'fn-admin', role: 'ADMIN' };
      return true;
    };

    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
        AdminModule.forRoot({
          authGuard: [fnGuard, RequireRoles('ADMIN')],
          resources: [TagEntity],
        }),
      ],
    }).compile();

    try {
      const denied = await mod.request('/admin/api/meta');
      assert.equal(denied.status, 403);

      const ok = await mod.request('/admin/api/meta', {
        headers: { 'x-admin-key': 'secret-pass' },
      });
      assert.equal(ok.status, 200);
      assert.equal(ok.json.user.id, 'fn-admin');
    } finally {
      await mod.close();
    }
  });

  it('rejects unsafe slugs, hidden primary keys, and unsafe component URLs at config time', () => {
    assert.throws(
      () =>
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          resources: [defineAdminResource(TagEntity, { slug: '../etc/passwd' })],
        }),
      AdminSecurityError
    );

    assert.throws(
      () =>
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          resources: [defineAdminResource(TagEntity, { hiddenFields: ['id'] })],
        }),
      AdminSecurityError
    );

    assert.throws(
      () =>
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          resources: [
            defineAdminResource(TagEntity, {
              fields: { name: { cellComponent: 'javascript:alert(1)' } },
            }),
          ],
        }),
      AdminSecurityError
    );

    assert.throws(
      () =>
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          resources: [TagEntity],
          pages: [{ id: 'bad', label: 'Bad', component: 'https://evil.example/xss.js' }],
        }),
      AdminSecurityError
    );
  });
});

// ============================================================================
// 2. Explicit Resource Opt-In, hiddenFields SQL/JSON/Meta, readOnlyFields
// ============================================================================

describe('@nulweld/admin — Opt-In Registry, hiddenFields, & readOnlyFields', () => {
  it('returns 401 when unauthenticated on all Admin API routes', async () => {
    const { mod } = await createAdminFixture();
    try {
      for (const path of [
        '/admin/api/meta',
        '/admin/api/resources/users',
        '/admin/api/resources/tags',
      ]) {
        const res = await mod.request(path);
        assert.equal(res.status, 401, `Expected 401 on ${path}`);
      }
    } finally {
      await mod.close();
    }
  });

  it('returns 404 for unregistered database entities and never leaks them via meta or relations', async () => {
    const { mod, tokens, seeded } = await createAdminFixture();
    try {
      // Unregistered entity exists in SQLite (`secret_vaults`) but MUST return 404 across all verbs
      const listRes = await mod.request('/admin/api/resources/secret_vaults', {
        headers: { authorization: tokens.admin },
      });
      assert.equal(listRes.status, 404);

      const getRes = await mod.request(`/admin/api/resources/secret_vaults/${seeded.vault.id}`, {
        headers: { authorization: tokens.admin },
      });
      assert.equal(getRes.status, 404);

      const postRes = await mod.request('/admin/api/resources/secret_vaults', {
        method: 'POST',
        headers: { authorization: tokens.admin },
        json: { label: 'Injected', masterKey: 'x' },
      });
      assert.equal(postRes.status, 404);

      // Meta does NOT list secret_vaults
      const metaRes = await mod.request('/admin/api/meta', {
        headers: { authorization: tokens.admin },
      });
      assert.equal(metaRes.status, 200);
      assert.equal(metaRes.text.includes('secret_vaults'), false);
      assert.equal(metaRes.text.includes('SecretVault'), false);
      assert.equal(metaRes.text.includes('ULTRA_SECRET_MASTER_KEY_999'), false);

      // Order has relation to unregistered SecretVaultEntity — relationLabels MUST NOT query or leak it!
      const orderRes = await mod.request(`/admin/api/resources/orders/${seeded.order1.id}`, {
        headers: { authorization: tokens.admin },
      });
      assert.equal(orderRes.status, 200);
      assert.equal(orderRes.text.includes('Root HSM'), false);
      assert.equal(orderRes.text.includes('ULTRA_SECRET_MASTER_KEY_999'), false);
      // Registered Customer relation label IS resolved safely (without Customer's hidden secretNote!)
      assert.equal(orderRes.json.relationLabels.customerId[seeded.customerA.id].label, 'Acme Industries');
      assert.equal(orderRes.text.includes('INTERNAL_CREDIT_RISK_SECRET'), false);
    } finally {
      await mod.close();
    }
  });

  it('excludes hiddenFields from SQL SELECT queries, API responses, metadata, sorting, and filtering', async () => {
    const { mod, tokens, seeded } = await createAdminFixture();
    /** @type {string[]} */
    const executedSql = [];
    const unsubscribe = subscribeOrmQueries((evt) => {
      if (evt?.sql) executedSql.push(evt.sql);
    });

    try {
      // 1. Metadata MUST NOT mention any hidden field anywhere
      const metaRes = await mod.request('/admin/api/meta', {
        headers: { authorization: tokens.admin },
      });
      assert.equal(metaRes.status, 200);
      assert.equal(metaRes.text.includes('passwordHash'), false);
      assert.equal(metaRes.text.includes('refreshTokenHash'), false);
      assert.equal(metaRes.text.includes('apiSecret'), false);
      assert.equal(metaRes.text.includes('SHOULD NEVER APPEAR'), false);
      assert.equal(metaRes.text.includes('secretNote'), false);
      // Actor summary must also strip passwordHash from JWT payload!
      assert.equal(metaRes.text.includes('should-never-leak-into-meta-or-audit'), false);

      // 2. List query SQL SELECT must NEVER include hidden column names, and JSON must exclude them
      executedSql.length = 0;
      const listRes = await mod.request('/admin/api/resources/users', {
        headers: { authorization: tokens.admin },
      });
      assert.equal(listRes.status, 200);
      assert.equal(listRes.json.items.length, 3);
      for (const item of listRes.json.items) {
        assert.equal('passwordHash' in item, false);
        assert.equal('refreshTokenHash' in item, false);
        assert.equal('apiSecret' in item, false);
      }
      assert.equal(listRes.text.includes('scrypt$alice_super_secret_hash'), false);
      assert.equal(listRes.text.includes('alice_private_api_secret'), false);

      const selectQueries = executedSql.filter((q) => /^SELECT\b/i.test(q));
      assert.ok(selectQueries.length > 0, 'Expected SQL SELECT queries to be captured');
      for (const sql of selectQueries) {
        assert.equal(sql.includes('password_hash'), false, `SQL SELECT leaked password_hash: ${sql}`);
        assert.equal(sql.includes('refresh_token_hash'), false, `SQL SELECT leaked refresh_token_hash: ${sql}`);
        assert.equal(sql.includes('api_secret'), false, `SQL SELECT leaked api_secret: ${sql}`);
      }

      // 3. Single record GET SQL SELECT & JSON exclude hiddenFields
      executedSql.length = 0;
      const oneRes = await mod.request(`/admin/api/resources/users/${seeded.userAlice.id}`, {
        headers: { authorization: tokens.admin },
      });
      assert.equal(oneRes.status, 200);
      assert.equal(oneRes.json.data.email, 'alice@nulweld.dev');
      assert.equal('passwordHash' in oneRes.json.data, false);
      assert.equal('apiSecret' in oneRes.json.data, false);
      for (const sql of executedSql.filter((q) => /^SELECT\b/i.test(q))) {
        assert.equal(sql.includes('password_hash'), false);
        assert.equal(sql.includes('api_secret'), false);
      }

      // 4. Attempting to sort or filter by hiddenFields is strictly rejected (400)
      const badSort = await mod.request('/admin/api/resources/users?sortBy=passwordHash', {
        headers: { authorization: tokens.admin },
      });
      assert.equal(badSort.status, 400);

      const badFilterBracket = await mod.request('/admin/api/resources/users?filter[apiSecret]=alice_private_api_secret', {
        headers: { authorization: tokens.admin },
      });
      assert.equal(badFilterBracket.status, 400);

      const badFilterJson = await mod.request(
        `/admin/api/resources/users?filters=${encodeURIComponent(JSON.stringify({ passwordHash: 'x' }))}`,
        { headers: { authorization: tokens.admin } }
      );
      assert.equal(badFilterJson.status, 400);

      const badFilterDirect = await mod.request('/admin/api/resources/users?passwordHash=x', {
        headers: { authorization: tokens.admin },
      });
      assert.equal(badFilterDirect.status, 400);
    } finally {
      unsubscribe();
      await mod.close();
    }
  });

  it('strips readOnlyFields & hiddenFields server-side on POST and PATCH without clobbering defaults', async () => {
    const { mod, ds, tokens, seeded } = await createAdminFixture();
    try {
      // POST tries to escalate `role` (readOnly), forge `id` (readOnly), set `createdBy` (readOnly), and inject `passwordHash` (hidden)
      const forgedId = '00000000-0000-4000-8000-000000000001';
      const createRes = await mod.request('/admin/api/resources/users', {
        method: 'POST',
        headers: { authorization: tokens.admin },
        json: {
          id: forgedId,
          email: 'dave@nulweld.dev',
          fullName: 'Dave Developer',
          role: 'ADMIN',
          createdBy: 'spoofed-actor',
          passwordHash: 'attacker_injected_hash',
          apiSecret: 'attacker_secret',
        },
      });
      assert.equal(createRes.status, 201);
      assert.notEqual(createRes.json.data.id, forgedId, 'readOnly id must be stripped so DB generates it');
      assert.equal(createRes.json.data.role, 'VIEWER', 'readOnly role must be stripped so default VIEWER applies');
      assert.equal(createRes.json.data.createdBy, 'usr-admin-1', 'beforeCreate hook sets trusted server createdBy');
      assert.equal('passwordHash' in createRes.json.data, false);
      assert.equal('apiSecret' in createRes.json.data, false);

      // Verify in raw DB that attacker-supplied hidden fields were NOT written
      const rawRow = await ds.query('SELECT password_hash, api_secret, role FROM users WHERE id = ?', [
        createRes.json.data.id,
      ]);
      assert.equal(rawRow.rows[0].password_hash, 'hash_default');
      assert.equal(rawRow.rows[0].api_secret, 'top_secret_api_key');
      assert.equal(rawRow.rows[0].role, 'VIEWER');

      // PATCH tries to mutate readOnly `role` and hidden `apiSecret` alongside valid `fullName`
      const patchRes = await mod.request(`/admin/api/resources/users/${createRes.json.data.id}`, {
        method: 'PATCH',
        headers: { authorization: tokens.admin },
        json: {
          id: forgedId,
          fullName: 'Dave Senior',
          role: 'ADMIN',
          apiSecret: 'hacked_secret',
        },
      });
      assert.equal(patchRes.status, 200);
      assert.equal(patchRes.json.data.fullName, 'Dave Senior');
      assert.equal(patchRes.json.data.role, 'VIEWER', 'PATCH must strip readOnly role');
      assert.equal('apiSecret' in patchRes.json.data, false);

      const rawAfterPatch = await ds.query('SELECT api_secret, role FROM users WHERE id = ?', [
        createRes.json.data.id,
      ]);
      assert.equal(rawAfterPatch.rows[0].api_secret, 'top_secret_api_key');
      assert.equal(rawAfterPatch.rows[0].role, 'VIEWER');

      // PATCH on Order updating only `notes` MUST NOT clobber `status: 'confirmed'` back to default `'draft'`!
      const orderPatch = await mod.request(`/admin/api/resources/orders/${seeded.order1.id}`, {
        method: 'PATCH',
        headers: { authorization: tokens.admin },
        json: { notes: 'Updated freight instructions' },
      });
      assert.equal(orderPatch.status, 200);
      assert.equal(orderPatch.json.data.notes, 'Updated freight instructions');
      assert.equal(orderPatch.json.data.status, 'confirmed');
    } finally {
      await mod.close();
    }
  });
});

// ============================================================================
// 3. Per-Resource RBAC Enforcement (Server 403s + Meta Reflection)
// ============================================================================

describe('@nulweld/admin — Per-Resource & Action RBAC', () => {
  it('enforces canView/canCreate/canEdit/canDelete/canRestore and custom action permissions with 403 + reflects in meta', async () => {
    const { mod, tokens, seeded } = await createAdminFixture();
    try {
      // Viewer meta reflects exact permissions & omits unauthorized actions and super-only page
      const viewerMeta = await mod.request('/admin/api/meta', {
        headers: { authorization: tokens.viewer },
      });
      assert.equal(viewerMeta.status, 200);
      const usersMeta = viewerMeta.json.resources.find((r) => r.slug === 'users');
      assert.deepEqual(usersMeta.permissions, {
        canView: true,
        canCreate: false,
        canEdit: false,
        canDelete: false,
        canRestore: false,
      });
      assert.equal(usersMeta.actions.length, 0, 'Unauthorized actions must be hidden from viewer metadata');
      assert.equal(viewerMeta.json.pages.some((p) => p.id === 'super-only'), false);
      assert.equal(viewerMeta.json.pages.some((p) => p.id === 'overview'), true);

      // Viewer CAN read users, CANNOT create/edit/delete/restore/run actions
      assert.equal(
        (await mod.request('/admin/api/resources/users', { headers: { authorization: tokens.viewer } })).status,
        200
      );
      assert.equal(
        (await mod.request('/admin/api/resources/users', {
          method: 'POST',
          headers: { authorization: tokens.viewer },
          json: { email: 'x@y.dev', fullName: 'X' },
        })).status,
        403
      );
      assert.equal(
        (await mod.request(`/admin/api/resources/users/${seeded.userBob.id}`, {
          method: 'PATCH',
          headers: { authorization: tokens.viewer },
          json: { fullName: 'Blocked' },
        })).status,
        403
      );
      assert.equal(
        (await mod.request(`/admin/api/resources/users/${seeded.userBob.id}`, {
          method: 'DELETE',
          headers: { authorization: tokens.viewer },
        })).status,
        403
      );
      assert.equal(
        (await mod.request(`/admin/api/resources/users/${seeded.userBob.id}/restore`, {
          method: 'POST',
          headers: { authorization: tokens.viewer },
        })).status,
        403
      );
      assert.equal(
        (await mod.request('/admin/api/resources/users/actions/reset-mfa', {
          method: 'POST',
          headers: { authorization: tokens.viewer },
          json: { id: seeded.userBob.id },
        })).status,
        403
      );

      // Viewer lacks `admin.customers.read`: Orders GET must NOT resolve Customer relationLabels for viewer!
      const viewerOrder = await mod.request(`/admin/api/resources/orders/${seeded.order1.id}`, {
        headers: { authorization: tokens.viewer },
      });
      assert.equal(viewerOrder.status, 200);
      assert.equal(viewerOrder.json.relationLabels.customerId, undefined);

      // Restricted user (`canView: false`) gets 403 on list & single GET
      assert.equal(
        (await mod.request('/admin/api/resources/users', { headers: { authorization: tokens.restricted } })).status,
        403
      );
      assert.equal(
        (await mod.request(`/admin/api/resources/users/${seeded.userBob.id}`, {
          headers: { authorization: tokens.restricted },
        })).status,
        403
      );

      // Operator CAN edit users and run bulk-disable-mfa (falls back to canEdit),
      // CANNOT delete, restore, or run reset-mfa (requires admin.users.mfa)
      assert.equal(
        (await mod.request('/admin/api/resources/users/actions/reset-mfa', {
          method: 'POST',
          headers: { authorization: tokens.operator },
          json: { id: seeded.userBob.id },
        })).status,
        403
      );
      assert.equal(
        (await mod.request(`/admin/api/resources/users/${seeded.userBob.id}`, {
          method: 'DELETE',
          headers: { authorization: tokens.operator },
        })).status,
        403
      );
      const opBulkRes = await mod.request('/admin/api/resources/users/actions/bulk-disable-mfa', {
        method: 'POST',
        headers: { authorization: tokens.operator },
        json: { ids: [seeded.userBob.id] },
      });
      assert.equal(opBulkRes.status, 200);
    } finally {
      await mod.close();
    }
  });
});

// ============================================================================
// 4. Prototype Pollution & Path Traversal Safety
// ============================================================================

describe('@nulweld/admin — Prototype Pollution & Path Traversal Protection', () => {
  it('blocks prototype pollution in JSON bodies, query strings, filters, and route params', async () => {
    const { mod, tokens, seeded } = await createAdminFixture();
    try {
      // Raw JSON with __proto__
      const protoBodyRes = await mod.fetch('/admin/api/resources/users', {
        method: 'POST',
        headers: {
          authorization: tokens.admin,
          'content-type': 'application/json',
        },
        body: '{"email":"p@r.dev","fullName":"P","__proto__":{"pollutedAdmin":true}}',
      });
      assert.equal(protoBodyRes.status, 400);
      assert.equal(/** @type {any} */ ({}).pollutedAdmin, undefined);

      // constructor.prototype payload
      const ctorBodyRes = await mod.fetch(`/admin/api/resources/users/${seeded.userBob.id}`, {
        method: 'PATCH',
        headers: {
          authorization: tokens.admin,
          'content-type': 'application/json',
        },
        body: '{"constructor":{"prototype":{"pollutedAdmin":true}}}',
      });
      assert.equal(ctorBodyRes.status, 400);
      assert.equal(/** @type {any} */ ({}).pollutedAdmin, undefined);

      // Query string prototype pollution
      const protoQuery = await mod.request('/admin/api/resources/users?__proto__[x]=1', {
        headers: { authorization: tokens.admin },
      });
      assert.equal(protoQuery.status, 400);

      const protoFilters = await mod.request(
        `/admin/api/resources/users?filters=${encodeURIComponent('{"__proto__":{"x":1}}')}`,
        { headers: { authorization: tokens.admin } }
      );
      assert.equal(protoFilters.status, 400);

      // Route param prototype pollution
      const protoSlug = await mod.request('/admin/api/resources/__proto__', {
        headers: { authorization: tokens.admin },
      });
      assert.equal(protoSlug.status, 400);
    } finally {
      await mod.close();
    }
  });

  it('blocks path traversal across API endpoints and static assets', async () => {
    const { mod, tokens } = await createAdminFixture();
    try {
      const traversalAsset1 = await mod.request('/admin/assets/%2e%2e/package.json');
      assert.equal(traversalAsset1.status, 403);

      const traversalAsset2 = await mod.request('/admin/assets/..%2fpackage.json');
      assert.equal(traversalAsset2.status, 403);

      const traversalAsset3 = await mod.request('/admin/assets/..%5cpackage.json');
      assert.equal(traversalAsset3.status, 403);

      const traversalAssetLiteral = await mod.request('/admin/assets/../../../package.json');
      assert.equal(traversalAssetLiteral.status, 403);

      const dotfileAsset = await mod.request('/admin/assets/.env');
      assert.equal(dotfileAsset.status, 403);

      const unknownAsset = await mod.request('/admin/assets/does-not-exist.js');
      assert.equal(unknownAsset.status, 404);

      const traversalApiSlug = await mod.request('/admin/api/resources/..%2fsecret_vaults', {
        headers: { authorization: tokens.admin },
      });
      assert.equal(traversalApiSlug.status, 400);

      const traversalApiId = await mod.request('/admin/api/resources/users/..%2f..%2fetc', {
        headers: { authorization: tokens.admin },
      });
      assert.equal(traversalApiId.status, 400);
    } finally {
      await mod.close();
    }
  });
});

// ============================================================================
// 5. Full CRUD, Validation, Search, Sort, Filters, Pagination, Soft-Delete/Restore
// ============================================================================

describe('@nulweld/admin — Full CRUD, Querying, Soft-Delete & Hard-Delete', () => {
  it('supports search, allowlisted sorting, column filters, pagination, and validation via entity.toSchema()', async () => {
    const { mod, tokens } = await createAdminFixture();
    try {
      // Search across searchableFields (`orderNumber`, `notes`)
      const searchRes = await mod.request('/admin/api/resources/orders?search=priority', {
        headers: { authorization: tokens.admin },
      });
      assert.equal(searchRes.status, 200);
      assert.equal(searchRes.json.total, 2);
      assert.deepEqual(
        searchRes.json.items.map((o) => o.orderNumber).sort(),
        ['ORD-1001', 'ORD-1003']
      );

      // Column filter (`filter[status]=shipped`)
      const filterRes = await mod.request('/admin/api/resources/orders?filter[status]=shipped', {
        headers: { authorization: tokens.admin },
      });
      assert.equal(filterRes.status, 200);
      assert.equal(filterRes.json.total, 1);
      assert.equal(filterRes.json.items[0].orderNumber, 'ORD-1002');

      // JSON filters param + boolean coercion on customers
      const boolFilter = await mod.request(
        `/admin/api/resources/customers?filters=${encodeURIComponent(JSON.stringify({ active: true }))}`,
        { headers: { authorization: tokens.admin } }
      );
      assert.equal(boolFilter.status, 200);
      assert.equal(boolFilter.json.total, 1);
      assert.equal(boolFilter.json.items[0].name, 'Acme Industries');

      // Sorting + Pagination
      const page1 = await mod.request('/admin/api/resources/orders?sortBy=orderNumber&sortDir=DESC&page=1&pageSize=2', {
        headers: { authorization: tokens.admin },
      });
      assert.equal(page1.status, 200);
      assert.equal(page1.json.total, 3);
      assert.equal(page1.json.totalPages, 2);
      assert.deepEqual(
        page1.json.items.map((o) => o.orderNumber),
        ['ORD-1003', 'ORD-1002']
      );

      const page2 = await mod.request('/admin/api/resources/orders?sortBy=orderNumber&sortDir=DESC&page=2&pageSize=2', {
        headers: { authorization: tokens.admin },
      });
      assert.equal(page2.status, 200);
      assert.deepEqual(
        page2.json.items.map((o) => o.orderNumber),
        ['ORD-1001']
      );

      // Invalid sortBy / sortDir rejected with 400
      assert.equal(
        (await mod.request('/admin/api/resources/orders?sortBy=nonExistentCol', {
          headers: { authorization: tokens.admin },
        })).status,
        400
      );
      assert.equal(
        (await mod.request('/admin/api/resources/orders?sortDir=SIDEWAYS', {
          headers: { authorization: tokens.admin },
        })).status,
        400
      );

      // Schema validation failure on POST (invalid enum + too-long varchar)
      const invalidOrder = await mod.request('/admin/api/resources/orders', {
        method: 'POST',
        headers: { authorization: tokens.admin },
        json: {
          orderNumber: 'X'.repeat(40), // exceeds varchar(32)
          status: 'bogus_status',
        },
      });
      assert.equal(invalidOrder.status, 400);
      assert.ok(Array.isArray(invalidOrder.json.issues) && invalidOrder.json.issues.length >= 2);
    } finally {
      await mod.close();
    }
  });

  it('supports soft-delete, trash view (withDeleted/onlyDeleted), restore, and hard-delete', async () => {
    const { mod, tokens, seeded } = await createAdminFixture();
    try {
      // Soft-delete User Bob
      const delRes = await mod.request(`/admin/api/resources/users/${seeded.userBob.id}`, {
        method: 'DELETE',
        headers: { authorization: tokens.admin },
      });
      assert.equal(delRes.status, 200);
      assert.equal(delRes.json.deleted, true);
      assert.equal(delRes.json.soft, true);
      assert.ok(delRes.json.data.deletedAt);

      // Excluded from default list, visible with `withDeleted=true` and `onlyDeleted=true`
      const activeList = await mod.request('/admin/api/resources/users', {
        headers: { authorization: tokens.admin },
      });
      assert.equal(activeList.json.total, 2);
      assert.equal(activeList.json.items.some((u) => u.id === seeded.userBob.id), false);

      const trashList = await mod.request('/admin/api/resources/users?withDeleted=true', {
        headers: { authorization: tokens.admin },
      });
      assert.equal(trashList.json.total, 3);
      assert.equal(trashList.json.items.some((u) => u.id === seeded.userBob.id && u.deletedAt !== null), true);

      const onlyDeleted = await mod.request('/admin/api/resources/users?onlyDeleted=true', {
        headers: { authorization: tokens.admin },
      });
      assert.equal(onlyDeleted.json.total, 1);
      assert.equal(onlyDeleted.json.items[0].id, seeded.userBob.id);

      // Single GET hides soft-deleted row by default (404), reveals it with `withDeleted=true` (still excluding hiddenFields)
      assert.equal(
        (await mod.request(`/admin/api/resources/users/${seeded.userBob.id}`, {
          headers: { authorization: tokens.admin },
        })).status,
        404
      );
      const deletedDetail = await mod.request(`/admin/api/resources/users/${seeded.userBob.id}?withDeleted=true`, {
        headers: { authorization: tokens.admin },
      });
      assert.equal(deletedDetail.status, 200);
      assert.equal(deletedDetail.json.data.id, seeded.userBob.id);
      assert.equal('passwordHash' in deletedDetail.json.data, false);

      // Restore Bob
      const restoreRes = await mod.request(`/admin/api/resources/users/${seeded.userBob.id}/restore`, {
        method: 'POST',
        headers: { authorization: tokens.admin },
      });
      assert.equal(restoreRes.status, 200);
      assert.equal(restoreRes.json.restored, true);
      assert.equal(restoreRes.json.data.deletedAt, null);

      const afterRestore = await mod.request('/admin/api/resources/users', {
        headers: { authorization: tokens.admin },
      });
      assert.equal(afterRestore.json.total, 3);

      // Hard-delete entity WITHOUT deletedAt (`tags`)
      const tagDel = await mod.request(`/admin/api/resources/tags/${seeded.tag1.id}`, {
        method: 'DELETE',
        headers: { authorization: tokens.admin },
      });
      assert.equal(tagDel.status, 200);
      assert.equal(tagDel.json.deleted, true);
      assert.equal(tagDel.json.soft, false);

      const tagAfter = await mod.request(`/admin/api/resources/tags/${seeded.tag1.id}`, {
        headers: { authorization: tokens.admin },
      });
      assert.equal(tagAfter.status, 404);

      // Restore on non-soft-deletable entity returns 400
      const badRestore = await mod.request(`/admin/api/resources/tags/${seeded.tag1.id}/restore`, {
        method: 'POST',
        headers: { authorization: tokens.admin },
      });
      assert.equal(badRestore.status, 400);

      // Malformed integer PK & non-object body rejected with 400
      assert.equal(
        (await mod.request('/admin/api/resources/tags/not-an-integer', {
          headers: { authorization: tokens.admin },
        })).status,
        400
      );
      assert.equal(
        (await mod.request('/admin/api/resources/tags', {
          method: 'POST',
          headers: { authorization: tokens.admin },
          json: ['not', 'an', 'object'],
        })).status,
        400
      );
    } finally {
      await mod.close();
    }
  });

  it('supports standalone DataSource option and DI-injected custom guard classes from AppModule', async () => {
    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      synchronize: true,
      entities: [TagEntity],
    });
    await ds.initialize();
    await ds.getRepository(TagEntity).insert({ name: 'Priority', color: 'amber' });

    class ApiKeyValidator {
      isValid(key) {
        return key === 'di-guard-token';
      }
    }

    class CustomAppAdminGuard {
      static inject = [ApiKeyValidator];
      constructor(validator) {
        this.validator = validator;
      }
      canActivate(ctx) {
        if (!this.validator.isValid(ctx.getHeader('x-api-key'))) return false;
        ctx.user = { id: 'di-admin', role: 'ADMIN' };
        return true;
      }
    }

    const mod = await createTestingModule({
      imports: [
        AdminModule.forRoot({
          authGuard: CustomAppAdminGuard,
          dataSource: ds,
          resources: [TagEntity],
        }),
      ],
      providers: [ApiKeyValidator, CustomAppAdminGuard],
    }).compile();

    try {
      assert.equal((await mod.request('/admin/api/resources/tags')).status, 403);
      const ok = await mod.request('/admin/api/resources/tags', {
        headers: { 'x-api-key': 'di-guard-token' },
      });
      assert.equal(ok.status, 200);
      assert.equal(ok.json.total, 1);
      assert.equal(ok.json.items[0].name, 'Priority');
    } finally {
      await mod.close();
      await ds.destroy();
    }
  });
});

// ============================================================================
// 6. Custom Actions, Lifecycle Hooks, & Structured onAudit
// ============================================================================

describe('@nulweld/admin — Custom Actions, Hooks, & Audit Trail', () => {
  it('executes row/bulk actions, runs all lifecycle hooks, and emits sanitized onAudit entries', async () => {
    const { mod, tokens, auditLog, hookEvents, seeded } = await createAdminFixture();
    try {
      // Create
      const created = await mod.request('/admin/api/resources/users', {
        method: 'POST',
        headers: { authorization: tokens.admin },
        json: { email: 'eve@nulweld.dev', fullName: 'Eve Initial' },
      });
      assert.equal(created.status, 201);
      const eveId = created.json.data.id;

      // Update
      const updated = await mod.request(`/admin/api/resources/users/${eveId}`, {
        method: 'PATCH',
        headers: { authorization: tokens.admin },
        json: { fullName: 'Eve Updated' },
      });
      assert.equal(updated.status, 200);

      // Row action
      const rowAct = await mod.request('/admin/api/resources/users/actions/reset-mfa', {
        method: 'POST',
        headers: { authorization: tokens.admin },
        json: { id: eveId, payload: { reason: 'lost-device' } },
      });
      assert.equal(rowAct.status, 200);
      assert.deepEqual(rowAct.json.result, { reset: true, reason: 'lost-device' });

      // Bulk action
      const bulkAct = await mod.request('/admin/api/resources/users/actions/bulk-disable-mfa', {
        method: 'POST',
        headers: { authorization: tokens.admin },
        json: { ids: [seeded.userAlice.id, seeded.userBob.id] },
      });
      assert.equal(bulkAct.status, 200);
      assert.equal(bulkAct.json.count, 2);
      assert.deepEqual(bulkAct.json.result, { updated: 2 });

      // Unknown action returns 404; missing id / empty ids returns 400
      assert.equal(
        (await mod.request('/admin/api/resources/users/actions/does-not-exist', {
          method: 'POST',
          headers: { authorization: tokens.admin },
          json: { id: eveId },
        })).status,
        404
      );
      assert.equal(
        (await mod.request('/admin/api/resources/users/actions/reset-mfa', {
          method: 'POST',
          headers: { authorization: tokens.admin },
          json: {},
        })).status,
        400
      );
      assert.equal(
        (await mod.request('/admin/api/resources/users/actions/bulk-disable-mfa', {
          method: 'POST',
          headers: { authorization: tokens.admin },
          json: { ids: [] },
        })).status,
        400
      );
      assert.equal(
        (await mod.request('/admin/api/resources/users/actions/reset-mfa', {
          method: 'POST',
          headers: { authorization: tokens.admin },
          json: ['not', 'an', 'object'],
        })).status,
        400
      );

      // Soft-delete & Restore
      await mod.request(`/admin/api/resources/users/${eveId}`, {
        method: 'DELETE',
        headers: { authorization: tokens.admin },
      });
      await mod.request(`/admin/api/resources/users/${eveId}/restore`, {
        method: 'POST',
        headers: { authorization: tokens.admin },
      });

      // Verify hooks executed in exact order
      assert.deepEqual(hookEvents, [
        'beforeCreate',
        'afterCreate:eve@nulweld.dev',
        'beforeUpdate',
        'afterUpdate:Eve Initial->Eve Updated',
        'beforeDelete:eve@nulweld.dev',
        'afterDelete:eve@nulweld.dev',
        'beforeRestore:eve@nulweld.dev',
        'afterRestore:eve@nulweld.dev',
      ]);

      // Verify audit trail entries & zero hiddenField leakage
      assert.equal(auditLog.length, 6);
      assert.deepEqual(
        auditLog.map((e) => e.action),
        ['create', 'update', 'action:reset-mfa', 'action:bulk-disable-mfa', 'delete', 'restore']
      );

      const updateAudit = auditLog[1];
      assert.equal(updateAudit.actor.id, 'usr-admin-1');
      assert.equal(updateAudit.resource, 'users');
      assert.equal(updateAudit.recordId, eveId);
      assert.equal(updateAudit.before.fullName, 'Eve Initial');
      assert.equal(updateAudit.after.fullName, 'Eve Updated');
      assert.ok(updateAudit.timestamp);
      assert.ok(updateAudit.requestId);

      // Ensure NO audit log entry ever leaks hidden fields or actor passwordHash
      const auditSerialized = JSON.stringify(auditLog);
      assert.equal(auditSerialized.includes('passwordHash'), false);
      assert.equal(auditSerialized.includes('apiSecret'), false);
      assert.equal(auditSerialized.includes('refreshTokenHash'), false);
      assert.equal(auditSerialized.includes('should-never-leak-into-meta-or-audit'), false);
    } finally {
      await mod.close();
    }
  });
});

// ============================================================================
// 7. Fluent HTML SPA, Assets, XSS Escape, Zero-CDN, & Zero-Dep Manifest Audit
// ============================================================================

describe('@nulweld/admin — Fluent SPA HTML, Assets & Package Purity', () => {
  it('serves XSS-safe Fluent SPA HTML + Light/Dark tokens + browser-only client JS with zero external CDNs', async () => {
    const xssTitle = 'Resolve </script><img src=x onerror=alert(1)> Admin';
    const { mod, tokens } = await createAdminFixture({
      path: '/ops-admin',
      title: xssTitle,
    });

    try {
      const htmlRes = await mod.request('/ops-admin');
      assert.equal(htmlRes.status, 200);
      assert.match(htmlRes.headers.get('content-type') || '', /text\/html/);
      assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
      assert.match(htmlRes.headers.get('content-security-policy') || '', /script-src 'self'/);

      // Title is HTML-escaped and JSON-escaped (zero unescaped XSS breakout)
      assert.equal(htmlRes.text.includes('</script><img'), false);
      assert.ok(htmlRes.text.includes('&lt;/script&gt;&lt;img'));
      assert.ok(htmlRes.text.includes('/ops-admin/assets/tokens.css'));
      assert.ok(htmlRes.text.includes('/ops-admin/assets/admin.css'));
      assert.ok(htmlRes.text.includes('/ops-admin/assets/admin-app.js'));

      // HTML shell does NOT embed sensitive entity names or DB records
      assert.equal(htmlRes.text.includes('alice@nulweld.dev'), false);
      assert.equal(htmlRes.text.includes('passwordHash'), false);

      // Zero external CDN URLs
      assert.equal(/https?:\/\/(?:cdn|unpkg|jsdelivr|fonts\.google|cdnjs)/i.test(htmlRes.text), false);

      // Fluent Light/Dark tokens from @nulweld/styles
      const tokensRes = await mod.request('/ops-admin/assets/tokens.css');
      assert.equal(tokensRes.status, 200);
      assert.match(tokensRes.headers.get('content-type') || '', /text\/css/);
      assert.ok(tokensRes.text.includes('.nc-theme-default'));
      assert.ok(tokensRes.text.includes('.nc-theme-dark'));
      assert.ok(tokensRes.text.includes('--color-primary-default'));

      // Admin CSS
      const cssRes = await mod.request('/ops-admin/assets/admin.css');
      assert.equal(cssRes.status, 200);
      assert.ok(cssRes.text.includes('.ra-shell'));

      // Browser-only client JS (zero node:* imports, zero eval/new Function, zero innerHTML)
      const jsRes = await mod.request('/ops-admin/assets/admin-app.js');
      assert.equal(jsRes.status, 200);
      assert.match(jsRes.headers.get('content-type') || '', /text\/javascript/);
      assert.equal(/\bnode:[a-z]+/.test(jsRes.text), false, 'Client JS must not import node:*');
      assert.equal(/\beval\s*\(/.test(jsRes.text), false, 'Client JS must not use eval()');
      assert.equal(/\bnew\s+Function\b/.test(jsRes.text), false, 'Client JS must not use new Function()');
      assert.equal(/\.innerHTML\s*=/.test(jsRes.text), false, 'Client JS must not use innerHTML');

      // Custom mount path API works cleanly
      const metaRes = await mod.request('/ops-admin/api/meta', {
        headers: { authorization: tokens.admin },
      });
      assert.equal(metaRes.status, 200);
      assert.equal(metaRes.json.basePath, '/ops-admin');
      assert.equal(metaRes.json.resources.find((r) => r.slug === 'users').fields.avatarUrl.cellComponent, '/admin-custom/avatar-cell.js');
    } finally {
      await mod.close();
    }
  });

  it('enforces authGuard on UI shell & assets when protectUi: true is set', async () => {
    const { mod, tokens } = await createAdminFixture({ protectUi: true });
    try {
      assert.equal((await mod.request('/admin')).status, 401);
      assert.equal((await mod.request('/admin/assets/admin-app.js')).status, 401);

      const okHtml = await mod.request('/admin', { headers: { authorization: tokens.admin } });
      assert.equal(okHtml.status, 200);
    } finally {
      await mod.close();
    }
  });

  it('satisfies zero-dependency manifest & zero eval/new Function invariants', () => {
    const pkgPath = new URL('../../packages/admin/package.json', import.meta.url);
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

    assert.equal(pkg.name, '@nulweld/admin');
    assert.equal(pkg.type, 'module');
    assert.deepEqual(pkg.dependencies, {});
    assert.deepEqual(pkg.devDependencies, {});
    assert.equal(pkg.engines?.node, '>=24.0.0');
    assert.equal(pkg.scripts, undefined, 'Must have zero install/lifecycle scripts');
    for (const peer of Object.keys(pkg.peerDependencies || {})) {
      assert.ok(peer.startsWith('@nulweld/'), `Peer dependency "${peer}" must be scoped to @nulweld/*`);
    }

    // Verify zero eval / new Function across all source files in packages/admin/
    const adminFiles = [
      'index.js',
      'security.js',
      'resource.js',
      'service.js',
      'controller.js',
      'module.js',
      'ui.js',
      'client/admin-app.js',
    ];
    for (const rel of adminFiles) {
      const src = fs.readFileSync(new URL(`../../packages/admin/${rel}`, import.meta.url), 'utf8');
      assert.equal(/\beval\s*\(/.test(src), false, `${rel} must not contain eval()`);
      assert.equal(/\bnew\s+Function\b/.test(src), false, `${rel} must not contain new Function()`);
    }

    // Verify renderAdminHtml standalone helper works cleanly
    const standalone = renderAdminHtml({ title: 'Standalone <Admin>', basePath: '/admin' });
    assert.ok(standalone.includes('<title>Standalone &lt;Admin&gt;</title>'));
    assert.ok(AdminService);
  });
});

// ============================================================================
// 8. Verifier-2 Regression Suite (Falsy Guard, Request/globalPrefix, Sort/Filter,
//    Encoded Component URLs, Ad-Hoc Guard DI)
// ============================================================================

describe('@nulweld/admin — Security & Edge-Case Regressions', () => {
  it('fails closed (403) when authGuard returns undefined, null, 0, or empty string', async () => {
    for (const falsyGuard of [
      (ctx) => ctx.user?.isAdmin, // returns undefined when unauthenticated
      () => null,
      () => 0,
      () => '',
    ]) {
      const mod = await createTestingModule({
        imports: [
          OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
          AdminModule.forRoot({
            authGuard: falsyGuard,
            resources: [TagEntity],
          }),
        ],
      }).compile();
      try {
        assert.equal((await mod.request('/admin/api/meta')).status, 403);
        assert.equal((await mod.request('/admin/api/resources/tags')).status, 403);
      } finally {
        await mod.close();
      }
    }
  });

  it('blocks path traversal on full Request URLs and handles globalPrefix for traversal, HTML assets, and meta basePath', async () => {
    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
        AdminModule.forRoot({
          path: '/admin',
          allowUnauthenticatedDevOnly: true,
          resources: [TagEntity],
        }),
      ],
    })
      .withOptions({ globalPrefix: '/v1' })
      .compile();

    try {
      // Full Web Request with origin + encoded separator/dot traversal (WHATWG Request preserves %2f/%2e%2e%2f)
      const fullReqTraversal1 = await mod.fetch(new Request('http://nulweld.local/v1/admin/assets/..%2fpackage.json'));
      assert.equal(fullReqTraversal1.status, 403);
      const fullReqTraversal2 = await mod.fetch(new Request('http://nulweld.local/v1/admin/assets/%2e%2e%2fpackage.json'));
      assert.equal(fullReqTraversal2.status, 403);
      // Full URL string (matching raw HTTP/1.1 req.url before WHATWG dot-segment normalization)
      const fullUrlStringTraversal = await mod.fetch('http://nulweld.local/v1/admin/assets/%2e%2e/package.json');
      assert.equal(fullUrlStringTraversal.status, 403);

      // Prefixed literal dot-segment traversal
      const prefixedLiteral = await mod.request('/v1/admin/assets/../../../package.json');
      assert.equal(prefixedLiteral.status, 403);

      // Unprefixed full Request URL traversal on a non-prefixed app tested below too;
      // verify HTML & meta infer `/v1/admin` basePath under globalPrefix
      const htmlRes = await mod.request('/v1/admin');
      assert.equal(htmlRes.status, 200);
      assert.ok(htmlRes.text.includes('/v1/admin/assets/tokens.css'));
      assert.ok(htmlRes.text.includes('/v1/admin/assets/admin.css'));
      assert.ok(htmlRes.text.includes('/v1/admin/assets/admin-app.js'));
      assert.ok(htmlRes.text.includes('"basePath":"/v1/admin"'));

      const metaRes = await mod.request('/v1/admin/api/meta');
      assert.equal(metaRes.status, 200);
      assert.equal(metaRes.json.basePath, '/v1/admin');
    } finally {
      await mod.close();
    }

    // Also verify `path: '/'` + `globalPrefix: '/v2'` and full `Request` URL on default `/admin`
    const rootPrefixed = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
        AdminModule.forRoot({
          path: '/',
          allowUnauthenticatedDevOnly: true,
          resources: [TagEntity],
        }),
      ],
    })
      .withOptions({ globalPrefix: '/v2' })
      .compile();

    try {
      const html = await rootPrefixed.request('/v2');
      assert.equal(html.status, 200);
      assert.ok(html.text.includes('/v2/assets/tokens.css'));
      assert.ok(html.text.includes('"basePath":"/v2"'));

      const meta = await rootPrefixed.request('/v2/api/meta');
      assert.equal(meta.status, 200);
      assert.equal(meta.json.basePath, '/v2');
    } finally {
      await rootPrefixed.close();
    }

    const defaultApp = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
        AdminModule.forRoot({
          path: '/admin',
          allowUnauthenticatedDevOnly: true,
          resources: [TagEntity],
        }),
      ],
    }).compile();

    try {
      const fullReqDefault1 = await defaultApp.fetch(new Request('http://nulweld.local/admin/assets/..%2fpackage.json'));
      assert.equal(fullReqDefault1.status, 403);
      const fullReqDefault2 = await defaultApp.fetch('http://nulweld.local/admin/assets/%2e%2e/package.json');
      assert.equal(fullReqDefault2.status, 403);
    } finally {
      await defaultApp.close();
    }
  });

  it('enforces sortable: false, filterable: false, and non-sortable/non-filterable json columns server-side', async () => {
    const ItemEntity = defineEntity({
      name: 'Item',
      table: 'items',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        title: col.varchar(100).notNull(),
        notes: col.text().nullable(),
        metadata: col.json().nullable(),
      },
    });

    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [ItemEntity] }),
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          resources: [
            defineAdminResource(ItemEntity, {
              fields: {
                notes: { sortable: false, filterable: false },
              },
            }),
          ],
        }),
      ],
    }).compile();

    try {
      const ds = mod.get(DataSource);
      await ds.getRepository(ItemEntity).insert({ title: 'Widget', notes: 'hello', metadata: { k: 1 } });

      // Explicit sortable: false / filterable: false rejected with 400 across all query forms
      assert.equal((await mod.request('/admin/api/resources/items?sortBy=notes')).status, 400);
      assert.equal((await mod.request('/admin/api/resources/items?filter[notes]=hello')).status, 400);
      assert.equal((await mod.request('/admin/api/resources/items?filter.notes=hello')).status, 400);
      assert.equal((await mod.request('/admin/api/resources/items?notes=hello')).status, 400);
      assert.equal(
        (await mod.request(`/admin/api/resources/items?filters=${encodeURIComponent(JSON.stringify({ notes: 'hello' }))}`)).status,
        400
      );

      // JSON columns default to sortable: false / filterable: false and are enforced server-side
      assert.equal((await mod.request('/admin/api/resources/items?sortBy=metadata')).status, 400);
      assert.equal((await mod.request('/admin/api/resources/items?filter[metadata]=x')).status, 400);

      // Allowed sortable & filterable column still succeeds
      const ok = await mod.request('/admin/api/resources/items?sortBy=title&filter[title]=Widget');
      assert.equal(ok.status, 200);
      assert.equal(ok.json.total, 1);
    } finally {
      await mod.close();
    }
  });

  it('rejects encoded, double-encoded, backslash, null-byte, and control-char component URLs on both server and client', () => {
    const unsafeUrls = [
      '/admin-custom/%2e%2e/evil.js',
      '/admin-custom/%252e%252e/evil.js',
      '/admin-custom/foo%2fbar.js',
      '/admin-custom/foo%252fbar.js',
      '/admin-custom/foo%5cbar.js',
      '/admin-custom/foo%255cbar.js',
      '/admin-custom/foo%00.js',
      '/admin-custom/foo\nbar.js',
      '/admin-custom/../evil.js',
      'javascript:alert(1)',
      '//evil.example/xss.js',
    ];

    for (const bad of unsafeUrls) {
      assert.throws(() => assertSafeComponentUrl(bad), AdminSecurityError, `Server should reject ${JSON.stringify(bad)}`);
      assert.equal(sanitizeComponentUrl(bad), null, `Client should reject ${JSON.stringify(bad)}`);
    }

    assert.equal(assertSafeComponentUrl('/admin-custom/avatar-cell.js'), '/admin-custom/avatar-cell.js');
    assert.equal(sanitizeComponentUrl('/admin-custom/avatar-cell.js'), '/admin-custom/avatar-cell.js');
    assert.equal(assertSafeComponentUrl('./widgets/chart.js'), './widgets/chart.js');
    assert.equal(sanitizeComponentUrl('./widgets/chart.js'), './widgets/chart.js');
  });

  it('resolves static inject and __nulweldParamTypes on ad-hoc authGuard classes not listed in module providers', async () => {
    class SecretChecker {
      check(header) {
        return header === 'ad-hoc-secret';
      }
    }

    // NOT listed in providers — instantiated ad-hoc via AdminCompositeAuthGuard
    class AdHocStaticInjectGuard {
      static inject = [SecretChecker];
      constructor(checker) {
        this.checker = checker;
      }
      canActivate(ctx) {
        return Boolean(this.checker && this.checker.check(ctx.getHeader('x-secret')));
      }
    }

    class AdHocParamTypesGuard {
      static __nulweldParamTypes = [SecretChecker];
      constructor(checker) {
        this.checker = checker;
      }
      canActivate(ctx) {
        return Boolean(this.checker && this.checker.check(ctx.getHeader('x-secret')));
      }
    }

    for (const GuardCls of [AdHocStaticInjectGuard, AdHocParamTypesGuard]) {
      const mod = await createTestingModule({
        imports: [
          OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
          AdminModule.forRoot({
            authGuard: GuardCls,
            resources: [TagEntity],
          }),
        ],
        providers: [SecretChecker], // GuardCls intentionally omitted from providers!
      }).compile();

      try {
        assert.equal((await mod.request('/admin/api/meta')).status, 403);
      const ok = await mod.request('/admin/api/meta', {
        headers: { 'x-secret': 'ad-hoc-secret' },
      });
      assert.equal(ok.status, 200);
    } finally {
      await mod.close();
    }
    }
  });
});

// ============================================================================
// 9. CSRF, Fail-Closed RBAC, Meta Leakage, Oracle Removal, Constraints & Versioning
// ============================================================================

describe('@nulweld/admin — CSRF, Fail-Closed RBAC, Meta Privacy & Service Hardening', () => {
  it('enforces 415 on non-JSON mutating requests and CSRF checks on cookie-authenticated mutations', async () => {
    const mod = await createTestingModule({
      imports: [
        AuthModule.forRoot({
          jwt: { secret: JWT_SECRET, algorithm: 'HS256', expiresIn: '1h' },
          cookieName: 'admin_sid',
        }),
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
        AdminModule.forRoot({
          path: '/admin',
          authGuard: AuthGuard,
          resources: [TagEntity],
        }),
      ],
    }).compile();

    try {
      const jwt = mod.get(JwtService);
      const rawToken = jwt.sign({ id: 'cookie-admin', role: 'ADMIN' });
      const bearerHeader = `Bearer ${rawToken}`;
      const cookieHeader = `admin_sid=${encodeURIComponent(rawToken)}`;

      // 1. Non-JSON Content-Type rejected with 415 Unsupported Media Type on mutating requests (even with Bearer or Cookie)
      const formPost = await mod.fetch('http://nulweld.local/admin/api/resources/tags', {
        method: 'POST',
        headers: {
          cookie: cookieHeader,
          'content-type': 'application/x-www-form-urlencoded',
          origin: 'http://nulweld.local',
        },
        body: 'name=FormAttack&color=red',
      });
      assert.equal(formPost.status, 415);

      const textPost = await mod.fetch('http://nulweld.local/admin/api/resources/tags', {
        method: 'POST',
        headers: {
          authorization: bearerHeader,
          'content-type': 'text/plain',
        },
        body: '{"name":"Plain"}',
      });
      assert.equal(textPost.status, 415);

      const multipartBody = new FormData();
      multipartBody.append('name', 'MultipartAttack');
      const multipartPost = await mod.fetch('http://nulweld.local/admin/api/resources/tags', {
        method: 'POST',
        headers: { cookie: cookieHeader },
        body: multipartBody,
      });
      assert.equal(multipartPost.status, 415);

      // 2. Cookie-authenticated JSON mutation without X-Nulweld-Admin or same-origin Origin/Sec-Fetch-Site -> 403
      const cookieNoCsrf = await mod.fetch('http://nulweld.local/admin/api/resources/tags', {
        method: 'POST',
        headers: {
          cookie: cookieHeader,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name: 'NoCsrf', color: 'blue' }),
      });
      assert.equal(cookieNoCsrf.status, 403);

      // 3. Cross-origin Origin or Sec-Fetch-Site: cross-site rejected even with X-Nulweld-Admin: 1
      const crossOrigin = await mod.fetch('http://nulweld.local/admin/api/resources/tags', {
        method: 'POST',
        headers: {
          cookie: cookieHeader,
          'content-type': 'application/json',
          'x-nulweld-admin': '1',
          origin: 'https://evil.example',
        },
        body: JSON.stringify({ name: 'CrossOrigin', color: 'red' }),
      });
      assert.equal(crossOrigin.status, 403);

      const nullOrigin = await mod.fetch('http://nulweld.local/admin/api/resources/tags', {
        method: 'POST',
        headers: {
          cookie: cookieHeader,
          'content-type': 'application/json',
          'x-nulweld-admin': '1',
          origin: 'null',
        },
        body: JSON.stringify({ name: 'NullOrigin', color: 'red' }),
      });
      assert.equal(nullOrigin.status, 403);

      const crossSite = await mod.fetch('http://nulweld.local/admin/api/resources/tags', {
        method: 'POST',
        headers: {
          cookie: cookieHeader,
          'content-type': 'application/json',
          'x-nulweld-admin': '1',
          'sec-fetch-site': 'cross-site',
        },
        body: JSON.stringify({ name: 'CrossSite', color: 'red' }),
      });
      assert.equal(crossSite.status, 403);

      // 4. Cookie-authenticated JSON mutation WITH X-Nulweld-Admin: 1 succeeds
      const cookieWithHeader = await mod.fetch('http://nulweld.local/admin/api/resources/tags', {
        method: 'POST',
        headers: {
          cookie: cookieHeader,
          'content-type': 'application/json',
          'x-nulweld-admin': '1',
        },
        body: JSON.stringify({ name: 'CookieHeaderOk', color: 'green' }),
      });
      assert.equal(cookieWithHeader.status, 201);

      // 5. Cookie-authenticated JSON mutation WITH same-origin Origin & Sec-Fetch-Site succeeds
      const cookieSameOrigin = await mod.fetch('http://nulweld.local/admin/api/resources/tags', {
        method: 'POST',
        headers: {
          cookie: cookieHeader,
          'content-type': 'application/json',
          origin: 'http://nulweld.local',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ name: 'CookieSameOriginOk', color: 'teal' }),
      });
      assert.equal(cookieSameOrigin.status, 201);

      // 6. Programmatic Bearer-token JSON call (no cookie, no X-Nulweld-Admin) still succeeds
      const bearerOk = await mod.fetch('http://nulweld.local/admin/api/resources/tags', {
        method: 'POST',
        headers: {
          authorization: bearerHeader,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name: 'BearerProgrammaticOk', color: 'blue' }),
      });
      assert.equal(bearerOk.status, 201);
    } finally {
      await mod.close();
    }
  });

  it('fails closed on partial permissions, inherits canRestore from canEdit/canDelete, gates mutations on canView, rejects empty PATCH, and omits unviewable resources from /api/meta', async () => {
    const NoteEntity = defineEntity({
      name: 'Note',
      table: 'notes',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        title: col.varchar(100).notNull(),
        deletedAt: col.deletedAt(),
      },
    });

    const SecretDocEntity = defineEntity({
      name: 'SecretDoc',
      table: 'secret_docs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        body: col.varchar(100).notNull(),
        deletedAt: col.deletedAt(),
      },
    });

    const auditLog = [];
    const mod = await createTestingModule({
      imports: [
        AuthModule.forRoot({ jwt: { secret: JWT_SECRET, algorithm: 'HS256', expiresIn: '1h' } }),
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [NoteEntity, SecretDocEntity] }),
        AdminModule.forRoot({
          authGuard: AuthGuard,
          onAudit: (e) => auditLog.push(e),
          resources: [
            // Only canView & canEdit configured — canCreate/canDelete must fail closed, canRestore must inherit canEdit!
            defineAdminResource(NoteEntity, {
              permissions: {
                canView: () => true,
                canEdit: (ctx) => ctx.user?.role === 'ADMIN',
              },
            }),
            // Explicitly denies canView while allowing edit/delete/restore/action — canView gate MUST block all of them!
            defineAdminResource(SecretDocEntity, {
              permissions: {
                canView: () => false,
                canEdit: () => true,
                canDelete: () => true,
                canRestore: () => true,
              },
              actions: [
                {
                  id: 'peek',
                  label: 'Peek',
                  permission: () => true,
                  handler: ({ record }) => ({ leaked: record.body }),
                },
              ],
            }),
          ],
        }),
      ],
    }).compile();

    try {
      const ds = mod.get(DataSource);
      const jwt = mod.get(JwtService);
      const adminTok = `Bearer ${jwt.sign({ id: 'a1', role: 'ADMIN' })}`;
      const viewerTok = `Bearer ${jwt.sign({ id: 'v1', role: 'VIEWER' })}`;

      const note = await ds.getRepository(NoteEntity).insert({ title: 'First note' });
      const doc = await ds.getRepository(SecretDocEntity).insert({ body: 'Top Secret' });

      // Soft-delete note directly to test restore inheritance
      await ds.getRepository(NoteEntity).softDelete(note.id);

      // 1. Viewer cannot restore Note (canRestore inherits canEdit -> false, NOT unconditional true!)
      const viewerRestore = await mod.request(`/admin/api/resources/notes/${note.id}/restore`, {
        method: 'POST',
        headers: { authorization: viewerTok },
      });
      assert.equal(viewerRestore.status, 403);

      // 2. Admin CAN restore Note (canRestore inherits canEdit -> true)
      const adminRestore = await mod.request(`/admin/api/resources/notes/${note.id}/restore`, {
        method: 'POST',
        headers: { authorization: adminTok },
      });
      assert.equal(adminRestore.status, 200);

      // 3. Omitted canCreate and canDelete fail closed (403 even for admin!)
      assert.equal(
        (await mod.request('/admin/api/resources/notes', {
          method: 'POST',
          headers: { authorization: adminTok },
          json: { title: 'Blocked' },
        })).status,
        403
      );
      assert.equal(
        (await mod.request(`/admin/api/resources/notes/${note.id}`, {
          method: 'DELETE',
          headers: { authorization: adminTok },
        })).status,
        403
      );

      // 4. Empty PATCH {} rejected with 400 and does NOT emit audit entry
      const auditCountBefore = auditLog.length;
      const emptyPatch = await mod.request(`/admin/api/resources/notes/${note.id}`, {
        method: 'PATCH',
        headers: { authorization: adminTok },
        json: {},
      });
      assert.equal(emptyPatch.status, 400);
      assert.equal(auditLog.length, auditCountBefore);

      // 5. Resource with canView: false blocks update, remove, restore, and executeAction (403)
      assert.equal(
        (await mod.request(`/admin/api/resources/secret_docs/${doc.id}`, {
          method: 'PATCH',
          headers: { authorization: adminTok },
          json: { body: 'Overwrite' },
        })).status,
        403
      );
      assert.equal(
        (await mod.request(`/admin/api/resources/secret_docs/${doc.id}`, {
          method: 'DELETE',
          headers: { authorization: adminTok },
        })).status,
        403
      );
      assert.equal(
        (await mod.request(`/admin/api/resources/secret_docs/${doc.id}/restore`, {
          method: 'POST',
          headers: { authorization: adminTok },
        })).status,
        403
      );
      assert.equal(
        (await mod.request('/admin/api/resources/secret_docs/actions/peek', {
          method: 'POST',
          headers: { authorization: adminTok },
          json: { id: doc.id },
        })).status,
        403
      );

      // 6. GET /api/meta omits secret_docs completely (zero schema leakage)
      const metaRes = await mod.request('/admin/api/meta', { headers: { authorization: adminTok } });
      assert.equal(metaRes.status, 200);
      assert.equal(metaRes.json.resources.some((r) => r.slug === 'secret_docs'), false);
      assert.equal(metaRes.text.includes('SecretDoc'), false);
      assert.equal(metaRes.text.includes('secret_docs'), false);
    } finally {
      await mod.close();
    }

    // 7. Also verify viewer meta omits unviewable `customers` AND nulls out `targetName` on orders->customer relation
    const fixture = await createAdminFixture();
    try {
      const viewerMeta = await fixture.mod.request('/admin/api/meta', {
        headers: { authorization: fixture.tokens.viewer },
      });
      assert.equal(viewerMeta.status, 200);
      assert.equal(viewerMeta.json.resources.some((r) => r.slug === 'customers'), false);
      const ordersMeta = viewerMeta.json.resources.find((r) => r.slug === 'orders');
      const custRel = ordersMeta.relations.find((r) => r.name === 'customer');
      assert.equal(custRel.targetName, null);
      assert.equal(custRel.targetSlug, null);
      assert.equal(custRel.targetLabel, null);
      assert.equal(custRel.targetDisplayField, null);
    } finally {
      await fixture.mod.close();
    }
  });

  it('eliminates hidden-field enumeration oracle, caps bulk IDs & page, gates action withDeleted, strips hiddenFields from action results, maps DB conflicts to 409, validates createAdminController, and enforces versioned optimistic locking', async () => {
    // 1. Direct createAdminController() without authGuard throws AdminSecurityError
    assert.throws(
      () => createAdminController({}),
      (err) => err instanceof AdminSecurityError && err.code === 'ADMIN_MISSING_AUTH_GUARD'
    );

    const VersionedEntity = defineEntity({
      name: 'VersionedDoc',
      table: 'versioned_docs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        code: col.varchar(32).notNull().unique(),
        title: col.varchar(100).notNull(),
        secretToken: col.varchar(128).default('top_secret_val'),
        version: col.version(),
        deletedAt: col.deletedAt(),
      },
    });

    const auditLog = [];
    const mod = await createTestingModule({
      imports: [
        AuthModule.forRoot({ jwt: { secret: JWT_SECRET, algorithm: 'HS256', expiresIn: '1h' } }),
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [VersionedEntity] }),
        AdminModule.forRoot({
          authGuard: AuthGuard,
          maxBulkIds: 2,
          onAudit: (e) => auditLog.push(e),
          resources: [
            defineAdminResource(VersionedEntity, {
              hiddenFields: ['secretToken'],
              actions: [
                {
                  id: 'return-raw-entity',
                  label: 'Return Raw Entity',
                  scope: 'row',
                  handler: async ({ id, repository }) => {
                    // Intentionally return full raw DB row including hidden `secretToken`!
                    return repository.findOne({ where: { id } });
                  },
                },
                {
                  id: 'bulk-touch',
                  label: 'Bulk Touch',
                  scope: 'bulk',
                  handler: async ({ ids }) => ({ touched: ids.length }),
                },
                {
                  id: 'inspect-trashed',
                  label: 'Inspect Trashed',
                  scope: 'row',
                  allowDeleted: true,
                  handler: async ({ record }) => ({ id: record.id, wasDeleted: Boolean(record.deletedAt) }),
                },
              ],
            }),
          ],
        }),
      ],
    }).compile();

    try {
      const ds = mod.get(DataSource);
      const jwt = mod.get(JwtService);
      const tok = `Bearer ${jwt.sign({ id: 'adm', role: 'ADMIN' })}`;

      const d1 = await ds.getRepository(VersionedEntity).insert({ code: 'DOC-1', title: 'Alpha', secretToken: 'SHOULD_NEVER_ESCAPE' });
      const d2 = await ds.getRepository(VersionedEntity).insert({ code: 'DOC-2', title: 'Beta', secretToken: 'SECRET_2' });
      const d3 = await ds.getRepository(VersionedEntity).insert({ code: 'DOC-3', title: 'Gamma', secretToken: 'SECRET_3' });

      // 2. Hidden-field enumeration oracle eliminated (same 400 error template for hidden vs unknown)
      const hiddenSort = await mod.request('/admin/api/resources/versioned_docs?sortBy=secretToken', { headers: { authorization: tok } });
      const unknownSort = await mod.request('/admin/api/resources/versioned_docs?sortBy=doesNotExist', { headers: { authorization: tok } });
      assert.equal(hiddenSort.status, 400);
      assert.equal(unknownSort.status, 400);
      assert.equal(hiddenSort.json.detail.includes('hidden'), false);
      assert.equal(
        hiddenSort.json.detail.replace('secretToken', 'X'),
        unknownSort.json.detail.replace('doesNotExist', 'X')
      );

      const hiddenDirect = await mod.request('/admin/api/resources/versioned_docs?secretToken=x', { headers: { authorization: tok } });
      const unknownDirect = await mod.request('/admin/api/resources/versioned_docs?doesNotExist=x', { headers: { authorization: tok } });
      assert.equal(hiddenDirect.status, 400);
      assert.equal(unknownDirect.status, 400);
      assert.equal(hiddenDirect.json.detail.includes('hidden'), false);
      assert.equal(
        hiddenDirect.json.detail.replace('secretToken', 'X'),
        unknownDirect.json.detail.replace('doesNotExist', 'X')
      );

      // 3. Non-primitive filter object returns 400 (not 500)
      const objFilter = await mod.request(
        `/admin/api/resources/versioned_docs?filters=${encodeURIComponent(JSON.stringify({ code: { $ne: 'DOC-1' } }))}`,
        { headers: { authorization: tok } }
      );
      assert.equal(objFilter.status, 400);

      // 4. Overflowing page returns 400 (not 500)
      assert.equal((await mod.request('/admin/api/resources/versioned_docs?page=1e21', { headers: { authorization: tok } })).status, 400);
      assert.equal((await mod.request('/admin/api/resources/versioned_docs?page=9999999', { headers: { authorization: tok } })).status, 400);

      // 5. DB UNIQUE violation maps to 409 Conflict without leaking raw SQL
      const dupCreate = await mod.request('/admin/api/resources/versioned_docs', {
        method: 'POST',
        headers: { authorization: tok },
        json: { code: 'DOC-1', title: 'Duplicate' },
      });
      assert.equal(dupCreate.status, 409);
      assert.equal(/SQLITE|INSERT\s+INTO/i.test(dupCreate.text), false);

      // 6. Bulk action enforces maxBulkIds (configured to 2)
      const tooManyBulk = await mod.request('/admin/api/resources/versioned_docs/actions/bulk-touch', {
        method: 'POST',
        headers: { authorization: tok },
        json: { ids: [d1.id, d2.id, d3.id] },
      });
      assert.equal(tooManyBulk.status, 400);

      // 7. Action result strips hiddenFields from returned raw entity in BOTH response and audit log
      const rawRes = await mod.request('/admin/api/resources/versioned_docs/actions/return-raw-entity', {
        method: 'POST',
        headers: { authorization: tok },
        json: { id: d1.id },
      });
      assert.equal(rawRes.status, 200);
      assert.equal(rawRes.text.includes('SHOULD_NEVER_ESCAPE'), false);
      assert.equal('secretToken' in rawRes.json.result, false);
      assert.equal(JSON.stringify(auditLog).includes('SHOULD_NEVER_ESCAPE'), false);

      // 8. Action withDeleted: true denied on actions without allowDeleted: true, permitted on opt-in allowDeleted: true
      await ds.getRepository(VersionedEntity).softDelete(d2.id);
      const deniedDeleted = await mod.request('/admin/api/resources/versioned_docs/actions/return-raw-entity', {
        method: 'POST',
        headers: { authorization: tok },
        json: { id: d2.id, withDeleted: true },
      });
      assert.equal(deniedDeleted.status, 403);

      const allowedDeleted = await mod.request('/admin/api/resources/versioned_docs/actions/inspect-trashed', {
        method: 'POST',
        headers: { authorization: tok },
        json: { id: d2.id, withDeleted: true },
      });
      assert.equal(allowedDeleted.status, 200);
      assert.equal(allowedDeleted.json.result.wasDeleted, true);

      // 9. Versioned Admin PATCH enforces optimistic locking (increments version & rejects stale version with 409)
      const patchOk = await mod.request(`/admin/api/resources/versioned_docs/${d1.id}`, {
        method: 'PATCH',
        headers: { authorization: tok },
        json: { title: 'Alpha v2', version: 1 },
      });
      assert.equal(patchOk.status, 200);
      assert.equal(patchOk.json.data.version, 2);

      const patchStale = await mod.request(`/admin/api/resources/versioned_docs/${d1.id}`, {
        method: 'PATCH',
        headers: { authorization: tok },
        json: { title: 'Stale Write', version: 1 },
      });
      assert.equal(patchStale.status, 409);
    } finally {
      await mod.close();
    }

    // 10. Versioned resource with hidden version column still PATCHes cleanly without injecting `version: undefined`
    const HiddenVersionEntity = defineEntity({
      name: 'HiddenVersionDoc',
      table: 'hidden_version_docs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        title: col.varchar(100).notNull(),
        version: col.version(),
      },
    });
    const hvMod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [HiddenVersionEntity] }),
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          resources: [defineAdminResource(HiddenVersionEntity, { hiddenFields: ['version'] })],
        }),
      ],
    }).compile();
    try {
      const hvDs = hvMod.get(DataSource);
      const doc = await hvDs.getRepository(HiddenVersionEntity).insert({ title: 'Initial' });
      const hvPatch = await hvMod.request(`/admin/api/resources/hidden_version_docs/${doc.id}`, {
        method: 'PATCH',
        json: { title: 'Updated' },
      });
      assert.equal(hvPatch.status, 200);
      assert.equal(hvPatch.json.data.title, 'Updated');
      assert.equal('version' in hvPatch.json.data, false);
      const rawRow = await hvDs.query('SELECT version FROM hidden_version_docs WHERE id = ?', [doc.id]);
      assert.equal(Number(rawRow.rows[0].version), 2);
    } finally {
      await hvMod.close();
    }
  });
});

// ============================================================================
// 10. Client SPA (admin-app.js) Render, Focus, Race, Dirty-Patch & Extension Smoke Tests
// ============================================================================

describe('@nulweld/admin — Client SPA (admin-app.js) Smoke & Regression Tests', () => {
  function createMockDomEnv() {
    class MockClassList {
      constructor(el) {
        this.el = el;
        this.set = new Set();
      }
      toggle(name, force) {
        if (force === true) this.set.add(name);
        else if (force === false) this.set.delete(name);
        else if (this.set.has(name)) this.set.delete(name);
        else this.set.add(name);
      }
      contains(name) {
        return this.set.has(name);
      }
    }

    class MockNode {
      constructor(nodeType, tagName = '') {
        this.nodeType = nodeType;
        this.tagName = tagName.toUpperCase();
        this.children = [];
        this.parentNode = null;
        this.attributes = new Map();
        this.dataset = {};
        this.listeners = new Map();
        this.className = '';
        this.value = '';
        this.checked = false;
        this.disabled = false;
        this.selected = false;
        this._textContent = '';
        this.classList = new MockClassList(this);
      }
      get textContent() {
        if (this.children.length === 0) return this._textContent;
        return this.children.map((c) => c.textContent).join('');
      }
      set textContent(v) {
        this.children = [];
        this._textContent = String(v ?? '');
      }
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      }
      replaceChildren(...nodes) {
        for (const c of this.children) c.parentNode = null;
        this.children = [];
        this._textContent = '';
        for (const n of nodes) {
          if (n) this.appendChild(n);
        }
      }
      setAttribute(k, v) {
        this.attributes.set(k, String(v));
        if (k === 'class') this.className = String(v);
      }
      getAttribute(k) {
        return this.attributes.get(k) ?? null;
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(fn);
      }
      removeEventListener(type, fn) {
        this.listeners.get(type)?.delete(fn);
      }
      dispatch(type, evt = {}) {
        const eventObj = { target: this, currentTarget: this, preventDefault() {}, ...evt };
        for (const fn of this.listeners.get(type) || []) {
          fn(eventObj);
        }
      }
      findAll(pred, acc = []) {
        if (pred(this)) acc.push(this);
        for (const c of this.children) c.findAll(pred, acc);
        return acc;
      }
    }

    const store = new Map();
    const localStore = new Map();
    const doc = {
      documentElement: new MockNode(1, 'html'),
      createElement: (tag) => new MockNode(1, tag),
      createTextNode: (txt) => {
        const n = new MockNode(3);
        n._textContent = String(txt ?? '');
        return n;
      },
      createComment: (txt) => {
        const n = new MockNode(8);
        n._textContent = String(txt ?? '');
        return n;
      },
      getElementById: () => null,
      listeners: new Map(),
      addEventListener(t, fn) {
        if (!this.listeners.has(t)) this.listeners.set(t, new Set());
        this.listeners.get(t).add(fn);
      },
      removeEventListener(t, fn) {
        this.listeners.get(t)?.delete(fn);
      },
    };
    const storageApi = (map) => ({
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
    });

    return {
      MockNode,
      document: doc,
      sessionStorage: storageApi(store),
      localStorage: storageApi(localStore),
      rootEl: new MockNode(1, 'div'),
    };
  }

  it('sends X-Nulweld-Admin: 1 on mutations, converts datetime-local in local TZ, retries rejected extensions, and preserves this/(container,props) in mountExtensionComponent', async () => {
    // 1. datetime-local local timezone conversion round-trip
    const iso = '2026-06-15T14:30:00.000Z';
    const localStr = toDateTimeLocalValue(iso);
    assert.match(localStr, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    assert.equal(fromDateTimeLocalValue(localStr), iso);

    // 2. loadExtensionModule does NOT permanently cache rejected imports
    let attempts = 0;
    await assert.rejects(
      () =>
        loadExtensionModule('/admin-custom/flaky.js', async () => {
          attempts += 1;
          throw new Error('transient network failure');
        }),
      /transient network failure/
    );
    const loaded = await loadExtensionModule('/admin-custom/flaky.js', async () => {
      attempts += 1;
      return { default: () => 'ok' };
    });
    assert.equal(attempts, 2);
    assert.equal(typeof loaded.default, 'function');

    // 3. mountExtensionComponent preserves `this` binding and `(container, props)` arg order for `{ render(container, props) }`
    const env = createMockDomEnv();
    const host = env.document.createElement('div');
    let observedThis = null;
    let observedArgs = null;
    const objExtension = {
      tag: 'custom-widget',
      render(container, props) {
        observedThis = this;
        observedArgs = [container, props];
        container.textContent = `rendered:${this.tag}:${props.value}`;
      },
    };
    await mountExtensionComponent(host, '/admin-custom/obj-widget.js', { value: 42 }, async () => ({
      default: objExtension,
    }));
    assert.equal(observedThis, objExtension);
    assert.equal(observedArgs[0], host);
    assert.equal(observedArgs[1].value, 42);
    assert.equal(host.textContent, 'rendered:custom-widget:42');

    // 4. createAdminApiClient attaches X-Nulweld-Admin: 1 on mutating requests & normalizes Bearer token
    const prevFetch = globalThis.fetch;
    const prevSession = globalThis.sessionStorage;
    const captured = [];
    globalThis.sessionStorage = env.sessionStorage;
    env.sessionStorage.setItem('nulweld-admin-bearer-token', 'Bearer Bearer my-jwt-token');
    globalThis.fetch = async (url, init) => {
      captured.push({ url, init });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    try {
      const client = createAdminApiClient('/admin');
      await client.getMeta();
      await client.create('tags', { name: 'A' });
      await client.update('tags', 1, { name: 'B' });
      await client.remove('tags', 1);
      await client.restore('tags', 1);

      assert.equal(captured[0].init.headers['X-Nulweld-Admin'], undefined);
      assert.equal(captured[0].init.headers.Authorization, 'Bearer my-jwt-token');
      for (let i = 1; i <= 4; i++) {
        assert.equal(captured[i].init.headers['X-Nulweld-Admin'], '1');
        assert.equal(captured[i].init.headers.Authorization, 'Bearer my-jwt-token');
      }
    } finally {
      globalThis.fetch = prevFetch;
      globalThis.sessionStorage = prevSession;
    }
  });

  it('mounts Admin SPA, guards list races, preserves search input & drawer across refreshes/theme toggles, initializes create defaults, submits only dirty PATCH fields, hides actions on deleted rows, and resets state on Sign Out', async () => {
    const env = createMockDomEnv();
    const prevDoc = globalThis.document;
    const prevSession = globalThis.sessionStorage;
    const prevLocal = globalThis.localStorage;
    const prevFetch = globalThis.fetch;

    globalThis.document = /** @type {any} */ (env.document);
    globalThis.sessionStorage = /** @type {any} */ (env.sessionStorage);
    globalThis.localStorage = /** @type {any} */ (env.localStorage);
    env.sessionStorage.setItem('nulweld-admin-bearer-token', 'tok-123');

    const metaPayload = {
      title: 'Test Admin',
      basePath: '/admin',
      defaultPageSize: 25,
      maxPageSize: 100,
      user: { email: 'admin@test.dev' },
      pages: [],
      resources: [
        {
          slug: 'items',
          name: 'Item',
          table: 'items',
          label: 'Items',
          singularLabel: 'Item',
          icon: 'database',
          description: '',
          primaryKey: 'id',
          displayField: 'title',
          softDelete: true,
          deletedAtField: 'deletedAt',
          versioned: true,
          listColumns: ['id', 'title', 'status', 'active'],
          searchableFields: ['title'],
          readOnlyFields: ['id', 'version'],
          defaultSort: { field: 'id', dir: 'ASC' },
          columns: [
            { name: 'id', label: 'Id', kind: 'int', primary: true, readOnly: true, nullable: false, widget: 'readonly', sortable: true, filterable: true },
            { name: 'title', label: 'Title', kind: 'varchar', primary: false, readOnly: false, nullable: false, widget: 'text', sortable: true, filterable: true },
            {
              name: 'status',
              label: 'Status',
              kind: 'enum',
              primary: false,
              readOnly: false,
              nullable: false,
              widget: 'select',
              options: [{ label: 'draft', value: 'draft' }, { label: 'live', value: 'live' }],
              enumValues: ['draft', 'live'],
              sortable: true,
              filterable: true,
            },
            { name: 'active', label: 'Active', kind: 'boolean', primary: false, readOnly: false, nullable: false, widget: 'checkbox', sortable: true, filterable: true },
            { name: 'version', label: 'Version', kind: 'int', primary: false, readOnly: true, nullable: false, isVersion: true, widget: 'readonly' },
          ],
          relations: [],
          fields: {},
          schema: { create: { required: ['title', 'status', 'active'] }, update: {} },
          permissions: { canView: true, canCreate: true, canEdit: true, canDelete: true, canRestore: true },
          actions: [
            { id: 'publish', label: 'Publish', scope: 'row', variant: 'primary', confirm: null, allowDeleted: false },
            { id: 'audit-trash', label: 'Audit Trash', scope: 'row', variant: 'default', confirm: null, allowDeleted: true },
          ],
        },
      ],
    };

    const requests = [];
    let slowListResolve = null;
    let listCallCount = 0;

    globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), method: init?.method || 'GET', body: init?.body ? JSON.parse(String(init.body)) : null, signal: init?.signal });
      const u = String(url);
      if (u.endsWith('/api/meta')) {
        return new Response(JSON.stringify(metaPayload), { status: 200 });
      }
      if (u.includes('/api/resources/items/1') && (init?.method || 'GET') === 'GET') {
        return new Response(
          JSON.stringify({ data: { id: 1, title: 'Active Row', status: 'draft', active: true, version: 3, deletedAt: null }, relationLabels: {} }),
          { status: 200 }
        );
      }
      if (u.includes('/api/resources/items') && (init?.method || 'GET') === 'GET') {
        listCallCount += 1;
        if (listCallCount === 2) {
          // Intentionally slow request to test out-of-order race guard
          return new Promise((resolve) => {
            slowListResolve = () =>
              resolve(
                new Response(
                  JSON.stringify({
                    items: [{ id: 99, title: 'STALE_RACE_ROW', status: 'draft', active: false, version: 1, deletedAt: null }],
                    total: 1,
                    page: 1,
                    pageSize: 25,
                    totalPages: 1,
                    relationLabels: {},
                  }),
                  { status: 200 }
                )
              );
          });
        }
        return new Response(
          JSON.stringify({
            items: [
              { id: 1, title: 'Active Row', status: 'draft', active: true, version: 3, deletedAt: null },
              { id: 2, title: 'Deleted Row', status: 'draft', active: false, version: 1, deletedAt: '2026-01-01T00:00:00.000Z' },
            ],
            total: 2,
            page: 1,
            pageSize: 25,
            totalPages: 1,
            relationLabels: {},
          }),
          { status: 200 }
        );
      }
      if (u.includes('/api/resources/items') && init?.method === 'POST') {
        return new Response(JSON.stringify({ data: { id: 3, ...JSON.parse(String(init.body)), version: 1 }, relationLabels: {} }), { status: 201 });
      }
      if (u.includes('/api/resources/items/1') && init?.method === 'PATCH') {
        return new Response(JSON.stringify({ data: { id: 1, title: 'Edited Title', status: 'draft', active: true, version: 4 }, relationLabels: {} }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const app = mountAdminApp(/** @type {any} */ (env.rootEl), { title: 'Test Admin', basePath: '/admin' });
    try {
      // Wait for initial loadMeta + loadList microtasks
      await new Promise((r) => setTimeout(r, 20));

      // 1. Deleted row hides non-allowDeleted row actions ("Publish") and Edit/Delete, while showing Restore and allowDeleted action ("Audit Trash")
      const rows = env.rootEl.findAll((n) => n.tagName === 'TR');
      const deletedTr = rows.find((tr) => tr.className.includes('is-deleted'));
      assert.ok(deletedTr, 'Expected soft-deleted table row');
      const deletedButtons = deletedTr.findAll((n) => n.tagName === 'BUTTON').map((b) => b.textContent);
      assert.equal(deletedButtons.includes('Edit'), false);
      assert.equal(deletedButtons.includes('Delete'), false);
      assert.equal(deletedButtons.includes('Publish'), false);
      assert.equal(deletedButtons.includes('Restore'), true);
      assert.equal(deletedButtons.includes('Audit Trash'), true);

      // 2. Search input DOM node stays mounted across list refreshes (focus preserved!)
      const searchInputBefore = env.rootEl.findAll((n) => n.className.includes('ra-search-input'))[0];
      assert.ok(searchInputBefore);

      // Trigger slow request #2, then immediately supersede with request #3
      const slowPromise = app.loadList();
      const fastPromise = app.loadList();
      await fastPromise;
      // Now resolve slow request #2 AFTER #3 finished -> stale response MUST be ignored!
      if (slowListResolve) slowListResolve();
      await slowPromise;
      assert.equal(app.state.listData.items.some((r) => r.title === 'STALE_RACE_ROW'), false);

      const searchInputAfter = env.rootEl.findAll((n) => n.className.includes('ra-search-input'))[0];
      assert.equal(searchInputAfter, searchInputBefore, 'Search input element must NOT be recreated on list refresh');

      // 3. Create drawer initializes non-nullable <select> and <checkbox> defaults + theme toggle preserves open drawer DOM
      const newBtn = env.rootEl.findAll((n) => n.tagName === 'BUTTON' && n.textContent.includes('+ New Item'))[0];
      newBtn.dispatch('click');
      const createFormBefore = env.rootEl.findAll((n) => n.tagName === 'FORM' && n.className.includes('ra-drawer'))[0];
      assert.ok(createFormBefore);

      // Toggle theme while drawer is open -> drawer element MUST NOT be recreated!
      const themeBtn = env.rootEl.findAll((n) => n.tagName === 'BUTTON' && (n.textContent === 'Dark Mode' || n.textContent === 'Light Mode'))[0];
      themeBtn.dispatch('click');
      const createFormAfterTheme = env.rootEl.findAll((n) => n.tagName === 'FORM' && n.className.includes('ra-drawer'))[0];
      assert.equal(createFormAfterTheme, createFormBefore, 'Theme toggle must NOT destroy open drawer edits');

      // Fill ONLY title and submit -> status ('draft') and active (false) MUST be submitted from initialized defaults!
      const titleInput = createFormBefore.findAll((n) => n.tagName === 'INPUT' && n.getAttribute('type') === 'text')[0];
      titleInput.value = 'Created Item';
      titleInput.dispatch('input', { target: titleInput });
      createFormBefore.dispatch('submit');
      await new Promise((r) => setTimeout(r, 20));
      const postReq = requests.find((r) => r.method === 'POST' && r.url.endsWith('/api/resources/items'));
      assert.ok(postReq);
      assert.deepEqual(postReq.body, { title: 'Created Item', status: 'draft', active: false });

      // 4. Edit drawer submits ONLY dirty fields (+ version) on PATCH
      const activeTr = env.rootEl.findAll((n) => n.tagName === 'TR' && !n.className.includes('is-deleted'))[1];
      const editBtn = activeTr.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Edit')[0];
      editBtn.dispatch('click');
      await new Promise((r) => setTimeout(r, 20));
      const editForm = env.rootEl.findAll((n) => n.tagName === 'FORM' && n.className.includes('ra-drawer'))[0];
      assert.ok(editForm);
      const editTitleInput = editForm.findAll((n) => n.tagName === 'INPUT' && n.getAttribute('type') === 'text' && !n.disabled)[0];
      assert.ok(editTitleInput, 'Expected editable title input');
      editTitleInput.value = 'Edited Title';
      editTitleInput.dispatch('input', { target: editTitleInput });
      editForm.dispatch('submit');
      await new Promise((r) => setTimeout(r, 20));
      const patchReq = requests.find((r) => r.method === 'PATCH' && r.url.endsWith('/api/resources/items/1'));
      assert.ok(patchReq);
      assert.deepEqual(patchReq.body, { title: 'Edited Title', version: 3 });

      // 5. Sign Out resets ALL user-scoped state & closes overlays
      const signOutBtn = env.rootEl.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Sign Out')[0];
      signOutBtn.dispatch('click');
      assert.equal(app.state.meta, null);
      assert.equal(app.state.listData, null);
      assert.equal(app.state.activeId, null);
      assert.equal(app.state.drawer, null);
      assert.equal(app.state.search, '');
      assert.equal(app.state.selectedIds.size, 0);
      assert.equal(env.sessionStorage.getItem('nulweld-admin-bearer-token'), null);
    } finally {
      app.destroy();
      globalThis.document = prevDoc;
      globalThis.sessionStorage = prevSession;
      globalThis.localStorage = prevLocal;
      globalThis.fetch = prevFetch;
    }
  });
});

// ============================================================================
// 11. Code-Review Hardening Regressions (All Verified Findings)
// ============================================================================

describe('@nulweld/admin — Code-Review Hardening Regressions', () => {
  it('normalizes NODE_ENV (production/prod/case/whitespace) and enforces per-request production guard', async () => {
    const prevEnv = process.env.NODE_ENV;
    try {
      for (const prodVal of ['PRODUCTION', ' prod ', 'Prod', 'production']) {
        process.env.NODE_ENV = prodVal;
        assert.throws(
          () => AdminModule.forRoot({ allowUnauthenticatedDevOnly: true, resources: [TagEntity] }),
          (err) => err instanceof AdminSecurityError && err.code === 'ADMIN_PROD_UNAUTHENTICATED_FORBIDDEN',
          `Expected prod guard to reject NODE_ENV=${JSON.stringify(prodVal)}`
        );
      }

      // Start in development with allowUnauthenticatedDevOnly, then flip NODE_ENV to 'prod' at runtime
      process.env.NODE_ENV = 'development';
      const mod = await createTestingModule({
        imports: [
          OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
          AdminModule.forRoot({ allowUnauthenticatedDevOnly: true, resources: [TagEntity] }),
        ],
      }).compile();
      try {
        assert.equal((await mod.request('/admin/api/meta')).status, 200);

        process.env.NODE_ENV = ' prod ';
        assert.equal((await mod.request('/admin/api/meta')).status, 403);
        assert.equal((await mod.request('/admin/api/resources/tags')).status, 403);
        assert.equal((await mod.request('/admin')).status, 403);
        assert.equal((await mod.request('/admin/assets/admin-app.js')).status, 403);
      } finally {
        await mod.close();
      }
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  it('enforces fail-closed boolean/function RBAC on custom admin pages and rejects invalid permission types', async () => {
    for (const badPerm of ['admin', 123, {}, []]) {
      assert.throws(
        () =>
          AdminModule.forRoot({
            allowUnauthenticatedDevOnly: true,
            resources: [TagEntity],
            pages: [{ id: 'p', label: 'P', component: '/custom/p.js', permission: /** @type {any} */ (badPerm) }],
          }),
        (err) => err instanceof AdminSecurityError && err.code === 'ADMIN_INVALID_PAGE_PERMISSION'
      );
    }

    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          resources: [TagEntity],
          pages: [
            { id: 'hidden-bool', label: 'Hidden Bool', component: '/custom/hidden.js', permission: false },
            { id: 'visible-bool', label: 'Visible Bool', component: '/custom/visible.js', permission: true },
            { id: 'default-open', label: 'Default Open', component: '/custom/open.js' },
          ],
        }),
      ],
    }).compile();

    try {
      const meta = await mod.request('/admin/api/meta');
      assert.equal(meta.status, 200);
      const ids = meta.json.pages.map((p) => p.id);
      assert.equal(ids.includes('hidden-bool'), false, 'permission: false MUST fail closed and omit page');
      assert.equal(ids.includes('visible-bool'), true);
      assert.equal(ids.includes('default-open'), true);

      // Mutating a page permission to an unexpected type at runtime still fails closed
      const svc = mod.get(AdminService);
      svc.pages[1].permission = /** @type {any} */ ('unexpected');
      const meta2 = await mod.request('/admin/api/meta');
      assert.equal(meta2.json.pages.some((p) => p.id === 'visible-bool'), false);
    } finally {
      await mod.close();
    }
  });

  it('deduplicates bulk action IDs, passes only matchedIds to handler/audit/response, and throws 404 when 0 records match', async () => {
    /** @type {any[]} */
    const received = [];
    const auditLog = [];
    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [UserEntity] }),
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          onAudit: (e) => auditLog.push(e),
          resources: [
            defineAdminResource(UserEntity, {
              actions: [
                {
                  id: 'bulk-flag',
                  label: 'Bulk Flag',
                  scope: 'bulk',
                  handler: async ({ ids, records }) => {
                    received.push({ ids, recordIds: records.map((r) => r.id) });
                    return { matched: ids.length };
                  },
                },
              ],
            }),
          ],
        }),
      ],
    }).compile();

    try {
      const ds = mod.get(DataSource);
      const u1 = await ds.getRepository(UserEntity).insert({ email: 'b1@nulweld.dev', fullName: 'B1' });
      const u2 = await ds.getRepository(UserEntity).insert({ email: 'b2@nulweld.dev', fullName: 'B2' });
      await ds.getRepository(UserEntity).softDelete(u2.id);
      const ghostUuid = '00000000-0000-4000-8000-000000000999';

      // Duplicate + nonexistent + soft-deleted -> only u1 matches
      const res1 = await mod.request('/admin/api/resources/users/actions/bulk-flag', {
        method: 'POST',
        json: { ids: [u1.id, u1.id, u2.id, ghostUuid] },
      });
      assert.equal(res1.status, 200);
      assert.deepEqual(res1.json.ids, [u1.id]);
      assert.equal(res1.json.count, 1);
      assert.deepEqual(received[0], { ids: [u1.id], recordIds: [u1.id] });
      assert.deepEqual(auditLog[0].recordId, [u1.id]);

      // Zero matching records -> 404, handler NOT invoked, NO audit emitted
      const resEmpty = await mod.request('/admin/api/resources/users/actions/bulk-flag', {
        method: 'POST',
        json: { ids: [ghostUuid, u2.id] },
      });
      assert.equal(resEmpty.status, 404);
      assert.equal(received.length, 1);
      assert.equal(auditLog.length, 1);
    } finally {
      await mod.close();
    }
  });

  it('hides deletedAt metadata and rejects soft-delete queries/restore when deletedAt is in hiddenFields', async () => {
    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [UserEntity] }),
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          resources: [
            defineAdminResource(UserEntity, {
              hiddenFields: ['deletedAt', 'passwordHash'],
              actions: [
                { id: 'act-del', label: 'Act Del', scope: 'row', allowDeleted: true, handler: () => ({ ok: true }) },
              ],
            }),
          ],
        }),
      ],
    }).compile();

    try {
      const ds = mod.get(DataSource);
      const u = await ds.getRepository(UserEntity).insert({ email: 'hd@nulweld.dev', fullName: 'Hidden Del' });

      const meta = await mod.request('/admin/api/meta');
      assert.equal(meta.status, 200);
      const resMeta = meta.json.resources[0];
      assert.equal(resMeta.softDelete, false);
      assert.equal(resMeta.deletedAtField, null);
      assert.equal(resMeta.permissions.canRestore, false);
      assert.equal(resMeta.columns.some((c) => c.name === 'deletedAt' || c.isDeletedAt), false);
      assert.equal(resMeta.listColumns.includes('deletedAt'), false);
      assert.equal(resMeta.readOnlyFields.includes('deletedAt'), false);

      assert.equal((await mod.request('/admin/api/resources/users?onlyDeleted=true')).status, 400);
      assert.equal((await mod.request('/admin/api/resources/users?withDeleted=true')).status, 400);
      assert.equal((await mod.request(`/admin/api/resources/users/${u.id}?withDeleted=true`)).status, 400);

      // DELETE still soft-deletes in DB while presenting soft: false, data: null publicly
      const del = await mod.request(`/admin/api/resources/users/${u.id}`, { method: 'DELETE' });
      assert.equal(del.status, 200);
      assert.equal(del.json.soft, false);
      assert.equal(del.json.data, null);
      const rawDb = await ds.query('SELECT deleted_at FROM users WHERE id = ?', [u.id]);
      assert.ok(rawDb.rows[0].deleted_at, 'Row should still be soft-deleted in DB');

      assert.equal((await mod.request(`/admin/api/resources/users/${u.id}/restore`, { method: 'POST' })).status, 400);
      assert.equal(
        (await mod.request('/admin/api/resources/users/actions/act-del', {
          method: 'POST',
          json: { id: u.id, withDeleted: true },
        })).status,
        400
      );
    } finally {
      await mod.close();
    }
  });

  it('fails fast with AdminSecurityError on composite primary key entities', () => {
    const CompositeEntity = defineEntity({
      name: 'Membership',
      table: 'memberships',
      columns: {
        orgId: col.int().primaryKey(),
        userId: col.int().primaryKey(),
        role: col.varchar(32).default('member'),
      },
    });

    assert.throws(
      () => AdminModule.forRoot({ allowUnauthenticatedDevOnly: true, resources: [CompositeEntity] }),
      (err) => err instanceof AdminSecurityError && err.code === 'ADMIN_UNSUPPORTED_PRIMARY_KEY'
    );
  });

  it('supports allowedOrigins and trustProxy for reverse-proxy CSRF verification', async () => {
    assert.throws(
      () =>
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          allowedOrigins: ['*'],
          resources: [TagEntity],
        }),
      (err) => err instanceof AdminSecurityError && err.code === 'ADMIN_INVALID_ALLOWED_ORIGINS'
    );

    // 1. Default trustProxy: false ignores X-Forwarded-Proto/Host
    const noProxyMod = await createTestingModule({
      imports: [
        AuthModule.forRoot({ jwt: { secret: JWT_SECRET, algorithm: 'HS256', expiresIn: '1h' }, cookieName: 'sid' }),
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
        AdminModule.forRoot({ authGuard: AuthGuard, resources: [TagEntity] }),
      ],
    }).compile();
    try {
      const tok = noProxyMod.get(JwtService).sign({ id: 'a', role: 'ADMIN' });
      const spoofed = await noProxyMod.fetch('http://internal.local/admin/api/resources/tags', {
        method: 'POST',
        headers: {
          cookie: `sid=${encodeURIComponent(tok)}`,
          'content-type': 'application/json',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'admin.corp.example',
          origin: 'https://admin.corp.example',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ name: 'Spoofed' }),
      });
      assert.equal(spoofed.status, 403);
    } finally {
      await noProxyMod.close();
    }

    // 2. trustProxy: true honors X-Forwarded-Proto + X-Forwarded-Host behind TLS proxy
    const proxyMod = await createTestingModule({
      imports: [
        AuthModule.forRoot({ jwt: { secret: JWT_SECRET, algorithm: 'HS256', expiresIn: '1h' }, cookieName: 'sid' }),
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
        AdminModule.forRoot({ authGuard: AuthGuard, trustProxy: true, resources: [TagEntity] }),
      ],
    }).compile();
    try {
      const tok = proxyMod.get(JwtService).sign({ id: 'a', role: 'ADMIN' });
      const okProxy = await proxyMod.fetch('http://127.0.0.1:3000/admin/api/resources/tags', {
        method: 'POST',
        headers: {
          cookie: `sid=${encodeURIComponent(tok)}`,
          'content-type': 'application/json',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'admin.corp.example',
          origin: 'https://admin.corp.example',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ name: 'ViaProxy' }),
      });
      assert.equal(okProxy.status, 201);

      const evilProxy = await proxyMod.fetch('http://127.0.0.1:3000/admin/api/resources/tags', {
        method: 'POST',
        headers: {
          cookie: `sid=${encodeURIComponent(tok)}`,
          'content-type': 'application/json',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'admin.corp.example',
          origin: 'https://evil.example',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ name: 'EvilProxy' }),
      });
      assert.equal(evilProxy.status, 403);
    } finally {
      await proxyMod.close();
    }

    // 3. allowedOrigins explicitly permits listed origin while rejecting others
    const allowMod = await createTestingModule({
      imports: [
        AuthModule.forRoot({ jwt: { secret: JWT_SECRET, algorithm: 'HS256', expiresIn: '1h' }, cookieName: 'sid' }),
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
        AdminModule.forRoot({
          authGuard: AuthGuard,
          allowedOrigins: ['https://spa.corp.example'],
          resources: [TagEntity],
        }),
      ],
    }).compile();
    try {
      const tok = allowMod.get(JwtService).sign({ id: 'a', role: 'ADMIN' });
      const okAllow = await allowMod.fetch('http://127.0.0.1:3000/admin/api/resources/tags', {
        method: 'POST',
        headers: {
          cookie: `sid=${encodeURIComponent(tok)}`,
          'content-type': 'application/json',
          origin: 'https://spa.corp.example',
        },
        body: JSON.stringify({ name: 'ViaAllowedOrigin' }),
      });
      assert.equal(okAllow.status, 201);

      const badAllow = await allowMod.fetch('http://127.0.0.1:3000/admin/api/resources/tags', {
        method: 'POST',
        headers: {
          cookie: `sid=${encodeURIComponent(tok)}`,
          'content-type': 'application/json',
          origin: 'https://other.example',
        },
        body: JSON.stringify({ name: 'BlockedOrigin' }),
      });
      assert.equal(badAllow.status, 403);
    } finally {
      await allowMod.close();
    }
  });

  it('permits colon-containing record IDs and unrelated custom-verb app routes while still blocking colons on asset paths', async () => {
    const UrnEntity = defineEntity({
      name: 'UrnItem',
      table: 'urn_items',
      columns: {
        id: col.varchar(128).primaryKey(),
        label: col.varchar(80).notNull(),
      },
    });

    const CustomVerbCtrl = defineController('/api/orders', {
      name: 'CustomVerbCtrl',
      setup: () => ({
        cancel: route.get('/:id\\:cancel', {
          handler: ({ params }) => ({ cancelled: params.id }),
        }),
      }),
    });

    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [UrnEntity] }),
        AdminModule.forRoot({ allowUnauthenticatedDevOnly: true, resources: [UrnEntity] }),
      ],
      controllers: [CustomVerbCtrl],
    }).compile();

    try {
      const ds = mod.get(DataSource);
      await ds.getRepository(UrnEntity).insert({ id: 'urn:order:123', label: 'Colon PK' });

      const getUrn = await mod.request('/admin/api/resources/urn_items/urn:order:123');
      assert.equal(getUrn.status, 200);
      assert.equal(getUrn.json.data.label, 'Colon PK');

      const patchUrn = await mod.request('/admin/api/resources/urn_items/urn:order:123', {
        method: 'PATCH',
        json: { label: 'Colon PK Updated' },
      });
      assert.equal(patchUrn.status, 200);
      assert.equal(patchUrn.json.data.label, 'Colon PK Updated');

      // Unrelated custom-verb route with colon works untouched
      const verbRes = await mod.request('/api/orders/42:cancel');
      assert.equal(verbRes.status, 200);
      assert.equal(verbRes.json.cancelled, '42');

      // Filesystem asset route STILL blocks colons with 403
      const colonAsset = await mod.request('/admin/assets/admin-app.js:stream');
      assert.equal(colonAsset.status, 403);
    } finally {
      await mod.close();
    }
  });

  it('rejects repeated query params, handles null/empty array filters, caps & escapes LIKE search, validates typed scalars, and maps SQLSTATE 22P02', async () => {
    const TypedEntity = defineEntity({
      name: 'TypedRow',
      table: 'typed_rows',
      columns: {
        id: col.uuid().primaryKey().generated('uuidv7'),
        code: col.varchar(64).notNull(),
        status: col.enum(['open', 'closed']).default('open'),
        amount: col.decimal(10, 2).default('0.00'),
        dueDate: col.date().nullable(),
        notes: col.text().nullable(),
        createdAt: col.createdAt(),
      },
    });

    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TypedEntity] }),
        AdminModule.forRoot({ allowUnauthenticatedDevOnly: true, resources: [TypedEntity] }),
      ],
    }).compile();

    try {
      const ds = mod.get(DataSource);
      const repo = ds.getRepository(TypedEntity);
      await repo.insert({ code: 'R-1', status: 'open', amount: '10.00', dueDate: '2026-06-15', notes: '100% cotton' });
      await repo.insert({ code: 'R-2', status: 'closed', amount: '20.50', dueDate: '2026-07-01', notes: 'foo_bar' });
      await repo.insert({ code: 'R-3', status: 'open', amount: '30.00', dueDate: null, notes: null });
      await repo.insert({ code: 'R-4', status: 'open', amount: '40.00', dueDate: '2026-08-01', notes: 'bang!value' });

      // Default searchableFields excludes enum `status` (text-only: code, notes)
      const meta = await mod.request('/admin/api/meta');
      assert.deepEqual(meta.json.resources[0].searchableFields.sort(), ['code', 'notes']);

      // Repeated filters/search/q rejected with 400
      assert.equal((await mod.request('/admin/api/resources/typed_rows?search=a&search=b')).status, 400);
      assert.equal((await mod.request('/admin/api/resources/typed_rows?q=a&q=b')).status, 400);
      assert.equal((await mod.request('/admin/api/resources/typed_rows?filters={}&filters={}')).status, 400);

      // Array filter [] short-circuits to 0 rows; [null] matches NULL; ['foo_bar', null] matches both!
      const emptyArr = await mod.request(
        `/admin/api/resources/typed_rows?filters=${encodeURIComponent(JSON.stringify({ status: [] }))}`
      );
      assert.equal(emptyArr.status, 200);
      assert.equal(emptyArr.json.total, 0);
      assert.deepEqual(emptyArr.json.items, []);

      const nullOnly = await mod.request(
        `/admin/api/resources/typed_rows?filters=${encodeURIComponent(JSON.stringify({ notes: [null] }))}`
      );
      assert.equal(nullOnly.status, 200);
      assert.equal(nullOnly.json.total, 1);
      assert.equal(nullOnly.json.items[0].code, 'R-3');

      const mixedNull = await mod.request(
        `/admin/api/resources/typed_rows?filters=${encodeURIComponent(JSON.stringify({ notes: ['foo_bar', null] }))}`
      );
      assert.equal(mixedNull.status, 200);
      assert.deepEqual(
        mixedNull.json.items.map((r) => r.code).sort(),
        ['R-2', 'R-3']
      );

      // Search length cap (>200 -> 400)
      assert.equal((await mod.request(`/admin/api/resources/typed_rows?search=${'x'.repeat(201)}`)).status, 400);

      // SQL LIKE wildcards (`%`, `_`, `!`) escaped cleanly
      const pctSearch = await mod.request(`/admin/api/resources/typed_rows?search=${encodeURIComponent('%')}`);
      assert.equal(pctSearch.status, 200);
      assert.deepEqual(pctSearch.json.items.map((r) => r.code), ['R-1']);

      const underSearch = await mod.request('/admin/api/resources/typed_rows?search=_');
      assert.equal(underSearch.status, 200);
      assert.deepEqual(underSearch.json.items.map((r) => r.code), ['R-2']);

      const bangSearch = await mod.request('/admin/api/resources/typed_rows?search=!');
      assert.equal(bangSearch.status, 200);
      assert.deepEqual(bangSearch.json.items.map((r) => r.code), ['R-4']);

      // Malformed uuid PK & decimal/date/datetime filters return 400
      assert.equal((await mod.request('/admin/api/resources/typed_rows/not-a-valid-uuid')).status, 400);
      assert.equal((await mod.request('/admin/api/resources/typed_rows?filter[id]=not-a-uuid')).status, 400);
      assert.equal((await mod.request('/admin/api/resources/typed_rows?filter[amount]=abc')).status, 400);
      assert.equal((await mod.request('/admin/api/resources/typed_rows?filter[dueDate]=2026-02-30')).status, 400);
      assert.equal((await mod.request('/admin/api/resources/typed_rows?filter[createdAt]=not-a-timestamp')).status, 400);

      // Valid decimal & date filters succeed
      const validDec = await mod.request('/admin/api/resources/typed_rows?filter[amount]=20.50');
      assert.equal(validDec.status, 200);
      assert.equal(validDec.json.total, 1);

      const validDate = await mod.request('/admin/api/resources/typed_rows?filter[dueDate]=2026-06-15');
      assert.equal(validDate.status, 200);
      assert.equal(validDate.json.total, 1);

      // SQLSTATE 22P02 maps to 400 Bad Request
      const origFind = repo.findAndCount.bind(repo);
      const origGetRepo = ds.getRepository.bind(ds);
      ds.getRepository = (ent) => {
        const r = origGetRepo(ent);
        r.findAndCount = async () => {
          const err = new Error('invalid input syntax for type uuid');
          /** @type {any} */ (err).code = '22P02';
          throw err;
        };
        return r;
      };
      try {
        const pgErrRes = await mod.request('/admin/api/resources/typed_rows');
        assert.equal(pgErrRes.status, 400);
      } finally {
        ds.getRepository = origGetRepo;
        void origFind;
      }
    } finally {
      await mod.close();
    }
  });

  it('throws 404 when affected === 0 on update/delete/restore without phantom audits, and rejects restoring active records', async () => {
    const auditLog = [];
    const afterHooks = [];
    let deleteDuringBeforeUpdate = false;
    let deleteDuringBeforeDelete = false;
    let restoreDuringBeforeRestore = false;

    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [UserEntity] }),
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          onAudit: (e) => auditLog.push(e),
          resources: [
            defineAdminResource(UserEntity, {
              hooks: {
                beforeUpdate: async (data, _ctx, existing) => {
                  if (deleteDuringBeforeUpdate) {
                    await mod.get(DataSource).getRepository(UserEntity).delete(existing.id);
                  }
                  return data;
                },
                afterUpdate: () => {
                  afterHooks.push('afterUpdate');
                },
                beforeDelete: async (existing) => {
                  if (deleteDuringBeforeDelete) {
                    await mod.get(DataSource).getRepository(UserEntity).delete(existing.id);
                  }
                },
                afterDelete: () => {
                  afterHooks.push('afterDelete');
                },
                beforeRestore: async (existing) => {
                  if (restoreDuringBeforeRestore) {
                    await mod.get(DataSource).getRepository(UserEntity).restore(existing.id);
                  }
                },
                afterRestore: () => {
                  afterHooks.push('afterRestore');
                },
              },
            }),
          ],
        }),
      ],
    }).compile();

    try {
      const ds = mod.get(DataSource);
      const repo = ds.getRepository(UserEntity);
      const u1 = await repo.insert({ email: 'r1@nulweld.dev', fullName: 'Race 1' });
      const u2 = await repo.insert({ email: 'r2@nulweld.dev', fullName: 'Race 2' });
      const u3 = await repo.insert({ email: 'r3@nulweld.dev', fullName: 'Race 3' });

      // 1. Restoring an active (non-deleted) record returns 400 and emits no audit/hooks
      const activeRestore = await mod.request(`/admin/api/resources/users/${u1.id}/restore`, { method: 'POST' });
      assert.equal(activeRestore.status, 400);
      assert.equal(auditLog.length, 0);
      assert.equal(afterHooks.length, 0);

      // 2. Concurrent delete before repo.update -> affected === 0 -> 404, no afterUpdate, no audit
      deleteDuringBeforeUpdate = true;
      const raceUpdate = await mod.request(`/admin/api/resources/users/${u1.id}`, {
        method: 'PATCH',
        json: { fullName: 'Should Fail' },
      });
      deleteDuringBeforeUpdate = false;
      assert.equal(raceUpdate.status, 404);
      assert.equal(auditLog.length, 0);
      assert.equal(afterHooks.length, 0);

      // 3. Concurrent delete before repo.softDelete -> affected === 0 -> 404, no afterDelete, no audit
      deleteDuringBeforeDelete = true;
      const raceDelete = await mod.request(`/admin/api/resources/users/${u2.id}`, { method: 'DELETE' });
      deleteDuringBeforeDelete = false;
      assert.equal(raceDelete.status, 404);
      assert.equal(auditLog.length, 0);
      assert.equal(afterHooks.length, 0);

      // 4. Concurrent restore before repo.restore -> affected === 0 -> 404, no afterRestore, no audit
      await repo.softDelete(u3.id);
      restoreDuringBeforeRestore = true;
      const raceRestore = await mod.request(`/admin/api/resources/users/${u3.id}/restore`, { method: 'POST' });
      restoreDuringBeforeRestore = false;
      assert.equal(raceRestore.status, 404);
      assert.equal(auditLog.length, 0);
      assert.equal(afterHooks.length, 0);
    } finally {
      await mod.close();
    }
  });

  it('caches only SINGLETON unregistered guard classes, tightens CSP, handles safeInlineJson(undefined), uses pure CSS tokens, and exports README.md', async () => {
    let transientConstructions = 0;
    let singletonConstructions = 0;

    class TransientAdminGuard {
      constructor() {
        transientConstructions += 1;
      }
      canActivate() {
        return true;
      }
    }
    Injectable({ scope: Scope.TRANSIENT })(TransientAdminGuard);

    class SingletonAdminGuard {
      constructor() {
        singletonConstructions += 1;
      }
      canActivate() {
        return true;
      }
    }

    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
        AdminModule.forRoot({
          authGuard: [SingletonAdminGuard, TransientAdminGuard],
          resources: [TagEntity],
        }),
      ],
    }).compile();

    try {
      assert.equal((await mod.request('/admin/api/meta')).status, 200);
      assert.equal((await mod.request('/admin/api/meta')).status, 200);
      assert.equal(singletonConstructions, 1, 'SINGLETON unregistered guard should be cached');
      assert.equal(transientConstructions, 2, 'TRANSIENT unregistered guard must NOT be cached');

      // CSP includes object-src 'none' and base-uri 'self'
      const htmlRes = await mod.request('/admin');
      const csp = htmlRes.headers.get('content-security-policy') || '';
      assert.match(csp, /object-src 'none'/);
      assert.match(csp, /base-uri 'self'/);
    } finally {
      await mod.close();
    }

    // safeInlineJson(undefined) returns 'null' instead of throwing
    assert.equal(safeInlineJson(undefined), 'null');

    // admin.css uses pure var(--...) tokens (zero hardcoded rgba) and dark-mode-safe alert subtle tokens
    const adminCss = fs.readFileSync(new URL('../../packages/admin/client/admin.css', import.meta.url), 'utf8');
    assert.equal(/\brgba\s*\(/i.test(adminCss), false, 'admin.css must not contain hardcoded rgba() literals');
    assert.ok(adminCss.includes('--alert-success-subtle-background'));
    assert.ok(adminCss.includes('--alert-danger-subtle-background'));

    // package.json exports and files include README.md
    const pkg = JSON.parse(fs.readFileSync(new URL('../../packages/admin/package.json', import.meta.url), 'utf8'));
    assert.ok(pkg.files.includes('README.md'));
    assert.equal(pkg.exports['./README.md'], './README.md');
  });

  it('formats date inputs, preserves missing selected relation options, clamps paginator bounds/sizes, and resolves ./ extension URLs against basePath', async () => {
    assert.equal(toDateInputValue('2026-06-15T00:00:00.000Z'), '2026-06-15');
    assert.equal(toDateInputValue('2026-06-15'), '2026-06-15');
    assert.equal(resolveExtensionModuleUrl('./widgets/chart.js', '/ops-admin'), '/ops-admin/widgets/chart.js');
    assert.equal(resolveExtensionModuleUrl('/admin-custom/a.js', '/ops-admin'), '/admin-custom/a.js');

    const prevWin = globalThis.window;
    globalThis.window = /** @type {any} */ ({ location: { origin: 'https://admin.example.com' } });
    try {
      assert.equal(
        resolveExtensionModuleUrl('./widgets/chart.js', '/ops-admin'),
        'https://admin.example.com/ops-admin/widgets/chart.js'
      );
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }

    // Test date formatting, preserved relation option, and paginator bounds/dynamic page sizes in mounted SPA
    const env = (() => {
      class MockClassList {
        constructor() { this.set = new Set(); }
        toggle(name, force) {
          if (force === true) this.set.add(name);
          else if (force === false) this.set.delete(name);
          else if (this.set.has(name)) this.set.delete(name);
          else this.set.add(name);
        }
      }
      class MockNode {
        constructor(nodeType, tagName = '') {
          this.nodeType = nodeType;
          this.tagName = tagName.toUpperCase();
          this.children = [];
          this.attributes = new Map();
          this.dataset = {};
          this.listeners = new Map();
          this.className = '';
          this.value = '';
          this.checked = false;
          this.disabled = false;
          this.selected = false;
          this._textContent = '';
          this.classList = new MockClassList();
        }
        get textContent() {
          return this.children.length === 0 ? this._textContent : this.children.map((c) => c.textContent).join('');
        }
        set textContent(v) { this.children = []; this._textContent = String(v ?? ''); }
        appendChild(c) { this.children.push(c); return c; }
        replaceChildren(...ns) { this.children = []; this._textContent = ''; ns.forEach((n) => n && this.appendChild(n)); }
        setAttribute(k, v) { this.attributes.set(k, String(v)); if (k === 'class') this.className = String(v); }
        getAttribute(k) { return this.attributes.get(k) ?? null; }
        addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, new Set()); this.listeners.get(t).add(fn); }
        removeEventListener(t, fn) { this.listeners.get(t)?.delete(fn); }
        dispatch(t, evt = {}) { for (const fn of this.listeners.get(t) || []) fn({ target: this, currentTarget: this, preventDefault() {}, ...evt }); }
        findAll(pred, acc = []) { if (pred(this)) acc.push(this); for (const c of this.children) c.findAll(pred, acc); return acc; }
      }
      const doc = {
        documentElement: new MockNode(1, 'html'),
        createElement: (tag) => new MockNode(1, tag),
        createTextNode: (t) => { const n = new MockNode(3); n._textContent = String(t ?? ''); return n; },
        createComment: (t) => { const n = new MockNode(8); n._textContent = String(t ?? ''); return n; },
        getElementById: () => null,
        addEventListener() {},
        removeEventListener() {},
      };
      return { document: doc, rootEl: new MockNode(1, 'div') };
    })();

    const prevDoc = globalThis.document;
    const prevFetch = globalThis.fetch;
    globalThis.document = /** @type {any} */ (env.document);

    const meta = {
      title: 'SPA Bounds Test',
      basePath: '/admin',
      defaultPageSize: 15,
      maxPageSize: 40,
      user: { email: 'a@b.dev' },
      pages: [],
      resources: [
        {
          slug: 'orders',
          name: 'Order',
          table: 'orders',
          label: 'Orders',
          singularLabel: 'Order',
          primaryKey: 'id',
          displayField: 'code',
          softDelete: false,
          deletedAtField: null,
          versioned: false,
          listColumns: ['id', 'code', 'dueDate', 'customerId'],
          searchableFields: [],
          readOnlyFields: ['id'],
          defaultSort: { field: 'id', dir: 'ASC' },
          columns: [
            { name: 'id', label: 'ID', kind: 'int', primary: true, readOnly: true, nullable: false, widget: 'readonly', sortable: true },
            { name: 'code', label: 'Code', kind: 'varchar', primary: false, readOnly: false, nullable: false, widget: 'text', sortable: true },
            { name: 'dueDate', label: 'Due Date', kind: 'date', primary: false, readOnly: false, nullable: true, widget: 'date', sortable: true },
            {
              name: 'customerId',
              label: 'Customer',
              kind: 'int',
              primary: false,
              readOnly: false,
              nullable: true,
              widget: 'relation',
              relation: { targetSlug: 'customers', targetLabel: 'Customers', targetDisplayField: 'name' },
            },
          ],
          relations: [],
          fields: {},
          schema: { create: { required: ['code'] }, update: {} },
          permissions: { canView: true, canCreate: true, canEdit: true, canDelete: false, canRestore: false },
          actions: [],
        },
        {
          slug: 'customers',
          name: 'Customer',
          table: 'customers',
          label: 'Customers',
          singularLabel: 'Customer',
          primaryKey: 'id',
          displayField: 'name',
          softDelete: false,
          deletedAtField: null,
          versioned: false,
          listColumns: ['id', 'name'],
          searchableFields: [],
          readOnlyFields: ['id'],
          defaultSort: { field: 'id', dir: 'ASC' },
          columns: [
            { name: 'id', label: 'ID', kind: 'int', primary: true, readOnly: true, widget: 'readonly' },
            { name: 'name', label: 'Name', kind: 'varchar', primary: false, readOnly: false, widget: 'text' },
          ],
          relations: [],
          fields: {},
          schema: { create: {}, update: {} },
          permissions: { canView: true, canCreate: false, canEdit: false, canDelete: false, canRestore: false },
          actions: [],
        },
      ],
    };

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/api/meta')) return new Response(JSON.stringify(meta), { status: 200 });
      if (u.includes('/api/resources/orders/1')) {
        return new Response(
          JSON.stringify({
            data: { id: 1, code: 'O-1', dueDate: '2026-06-15T00:00:00.000Z', customerId: 999 },
            relationLabels: { customerId: { '999': { id: 999, label: 'Legacy Archived Customer', slug: 'customers', relation: 'customer' } } },
          }),
          { status: 200 }
        );
      }
      if (u.includes('/api/resources/customers')) {
        // Top-100 list does NOT include customerId 999!
        return new Response(
          JSON.stringify({ items: [{ id: 1, name: 'Active Cust' }], total: 1, page: 1, pageSize: 100, totalPages: 1, relationLabels: {} }),
          { status: 200 }
        );
      }
      // Return empty items on out-of-range page (e.g. total=15, page=2, totalPages=1)
      return new Response(
        JSON.stringify({
          items: [],
          total: 15,
          page: 2,
          pageSize: 15,
          totalPages: 1,
          relationLabels: {},
        }),
        { status: 200 }
      );
    };

    const app = mountAdminApp(/** @type {any} */ (env.rootEl), { title: 'SPA Bounds Test', basePath: '/admin' });
    try {
      await new Promise((r) => setTimeout(r, 25));

      // 1. Paginator clamps to 0–0 when items.length === 0 (never Showing 16–15) and clamps state.page to totalPages (1)
      const paginatorText = env.rootEl.findAll((n) => n.className.includes('ra-paginator'))[0].textContent;
      assert.ok(paginatorText.includes('Showing 0–0 of 15'), `Unexpected paginator text: ${paginatorText}`);
      assert.equal(app.state.page, 1);

      // 2. Dynamic page-size options bounded by maxPageSize (40) and include defaultPageSize (15)
      const sizeSelect = env.rootEl.findAll((n) => n.tagName === 'SELECT' && n.getAttribute('aria-label') === 'Rows per page')[0];
      const optionValues = sizeSelect.findAll((n) => n.tagName === 'OPTION').map((o) => Number(o.value));
      assert.deepEqual(optionValues, [10, 15, 25, 40]);

      // 3. Edit drawer formats date ISO string to YYYY-MM-DD & preserves relation option 999 absent from top-100!
      app.state.drawer = {
        mode: 'edit',
        record: { id: 1, code: 'O-1', dueDate: '2026-06-15T00:00:00.000Z', customerId: 999 },
        relationLabels: { customerId: { '999': { id: 999, label: 'Legacy Archived Customer', slug: 'customers', relation: 'customer' } } },
      };
      // Trigger overlay render via selectResource -> reopen? Actually open via Edit button by giving listData 1 item:
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes('/api/resources/orders/1')) {
          return new Response(
            JSON.stringify({
              data: { id: 1, code: 'O-1', dueDate: '2026-06-15T00:00:00.000Z', customerId: 999 },
              relationLabels: { customerId: { '999': { id: 999, label: 'Legacy Archived Customer', slug: 'customers', relation: 'customer' } } },
            }),
            { status: 200 }
          );
        }
        if (u.includes('/api/resources/customers')) {
          return new Response(
            JSON.stringify({ items: [{ id: 1, name: 'Active Cust' }], total: 1, page: 1, pageSize: 100, totalPages: 1, relationLabels: {} }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            items: [{ id: 1, code: 'O-1', dueDate: '2026-06-15T00:00:00.000Z', customerId: 999 }],
            total: 1,
            page: 1,
            pageSize: 15,
            totalPages: 1,
            relationLabels: {},
          }),
          { status: 200 }
        );
      };
      await app.loadList();
      const editBtn = env.rootEl.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Edit')[0];
      editBtn.dispatch('click');
      await new Promise((r) => setTimeout(r, 30));

      const dateInput = env.rootEl.findAll((n) => n.tagName === 'INPUT' && n.getAttribute('type') === 'date')[0];
      assert.ok(dateInput);
      assert.equal(dateInput.value, '2026-06-15');

      const relSelect = env.rootEl.findAll((n) => n.tagName === 'FORM' && n.className.includes('ra-drawer'))[0]
        .findAll((n) => n.tagName === 'SELECT')[0];
      const relOptions = relSelect.findAll((n) => n.tagName === 'OPTION');
      const preserved = relOptions.find((o) => o.value === '999');
      assert.ok(preserved, 'Current selected relation option 999 must be preserved when absent from top-100');
      assert.equal(preserved.selected, true);
      assert.equal(preserved.textContent, 'Legacy Archived Customer');
    } finally {
      app.destroy();
      globalThis.document = prevDoc;
      globalThis.fetch = prevFetch;
    }
  });
});

// ============================================================================
// 12. Code-Review Finding Regressions (H-5, M-31..M-35, & Low Fixes)
// ============================================================================

describe('@nulweld/admin — Review Findings Regressions (H-5, M-31..M-35, & Lows)', () => {
  it('[H-5] throws AdminSecurityError at config time on misconfigured action.permission and fails closed at runtime', async () => {
    for (const badPerm of ['canEdit', 123, {}, [], null]) {
      assert.throws(
        () =>
          AdminModule.forRoot({
            allowUnauthenticatedDevOnly: true,
            resources: [
              defineAdminResource(TagEntity, {
                actions: [
                  {
                    id: 'bad-act',
                    label: 'Bad Action',
                    permission: /** @type {any} */ (badPerm),
                    handler: () => ({ ok: true }),
                  },
                ],
              }),
            ],
          }),
        (err) => err instanceof AdminSecurityError && err.code === 'ADMIN_INVALID_ACTION_PERMISSION',
        `Expected ADMIN_INVALID_ACTION_PERMISSION for permission=${JSON.stringify(badPerm)}`
      );
    }

    // Valid boolean/function/undefined action permissions work and runtime mutation fails closed
    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          resources: [
            defineAdminResource(TagEntity, {
              actions: [
                { id: 'bool-deny', label: 'Bool Deny', permission: false, handler: () => ({ ok: true }) },
                { id: 'bool-allow', label: 'Bool Allow', permission: true, handler: () => ({ ok: true }) },
              ],
            }),
          ],
        }),
      ],
    }).compile();

    try {
      const ds = mod.get(DataSource);
      const t = await ds.getRepository(TagEntity).insert({ name: 'T1' });
      assert.equal(
        (await mod.request('/admin/api/resources/tags/actions/bool-deny', { method: 'POST', json: { id: t.id } })).status,
        403
      );
      assert.equal(
        (await mod.request('/admin/api/resources/tags/actions/bool-allow', { method: 'POST', json: { id: t.id } })).status,
        200
      );

      // Mutating action.permission to an unexpected type at runtime still fails closed
      const svc = mod.get(AdminService);
      svc.resourcesBySlug.get('tags').actionsById.get('bool-allow').permission = /** @type {any} */ ('unexpected');
      assert.equal(
        (await mod.request('/admin/api/resources/tags/actions/bool-allow', { method: 'POST', json: { id: t.id } })).status,
        403
      );
    } finally {
      await mod.close();
    }
  });

  it('[M-31] treats empty permissions: {} as fail-closed and rejects invalid permission configs/keys/types at config time', async () => {
    // Reject non-plain-object permissions
    for (const badPerms of [null, [], 'all', 42, true]) {
      assert.throws(
        () =>
          AdminModule.forRoot({
            allowUnauthenticatedDevOnly: true,
            resources: [defineAdminResource(TagEntity, { permissions: /** @type {any} */ (badPerms) })],
          }),
        (err) => err instanceof AdminSecurityError && err.code === 'ADMIN_INVALID_PERMISSIONS'
      );
    }

    // Reject unknown permission keys (typos like canRead)
    assert.throws(
      () =>
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          resources: [
            defineAdminResource(TagEntity, {
              permissions: /** @type {any} */ ({ canRead: () => true }),
            }),
          ],
        }),
      (err) => err instanceof AdminSecurityError && err.code === 'ADMIN_INVALID_PERMISSIONS'
    );

    // Reject non-boolean/non-function permission values
    for (const badVal of ['true', 1, {}, [], null]) {
      assert.throws(
        () =>
          AdminModule.forRoot({
            allowUnauthenticatedDevOnly: true,
            resources: [
              defineAdminResource(TagEntity, {
                permissions: /** @type {any} */ ({ canView: badVal }),
              }),
            ],
          }),
        (err) => err instanceof AdminSecurityError && err.code === 'ADMIN_INVALID_PERMISSIONS'
      );
    }

    // Empty `permissions: {}` MUST fail CLOSED across every operation and omit resource from /api/meta
    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [UserEntity] }),
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          resources: [defineAdminResource(UserEntity, { permissions: {} })],
        }),
      ],
    }).compile();

    try {
      const ds = mod.get(DataSource);
      const u = await ds.getRepository(UserEntity).insert({ email: 'closed@nulweld.dev', fullName: 'Closed' });

      const meta = await mod.request('/admin/api/meta');
      assert.equal(meta.status, 200);
      assert.equal(meta.json.resources.length, 0, 'permissions: {} must fail closed and omit resource from meta');

      assert.equal((await mod.request('/admin/api/resources/users')).status, 403);
      assert.equal((await mod.request(`/admin/api/resources/users/${u.id}`)).status, 403);
      assert.equal(
        (await mod.request('/admin/api/resources/users', {
          method: 'POST',
          json: { email: 'x@nulweld.dev', fullName: 'X' },
        })).status,
        403
      );
      assert.equal(
        (await mod.request(`/admin/api/resources/users/${u.id}`, {
          method: 'PATCH',
          json: { fullName: 'Mutated' },
        })).status,
        403
      );
      assert.equal((await mod.request(`/admin/api/resources/users/${u.id}`, { method: 'DELETE' })).status, 403);
      assert.equal((await mod.request(`/admin/api/resources/users/${u.id}/restore`, { method: 'POST' })).status, 403);
    } finally {
      await mod.close();
    }
  });

  it('[M-32] emits onAudit before throwing after* hooks, isolates snapshots from hook mutation, and audits soft: true when deletedAt is hidden', async () => {
    /** @type {any[]} */
    const auditLog = [];
    let shouldThrowAfter = false;

    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [UserEntity] }),
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          onAudit: (entry) => auditLog.push(entry),
          resources: [
            defineAdminResource(UserEntity, {
              slug: 'users-normal',
              hiddenFields: ['passwordHash'],
              hooks: {
                beforeUpdate: (_data, _ctx, before) => {
                  before.fullName = 'TAMPERED_BEFORE_UPDATE';
                },
                afterCreate: (record) => {
                  record.fullName = 'TAMPERED_AFTER_CREATE';
                  if (shouldThrowAfter) throw new Error('afterCreate boom');
                },
                afterUpdate: (record, _ctx, before) => {
                  record.fullName = 'TAMPERED_AFTER_UPDATE';
                  before.fullName = 'TAMPERED_AFTER_UPDATE_BEFORE';
                  if (shouldThrowAfter) throw new Error('afterUpdate boom');
                },
                afterDelete: (record) => {
                  record.fullName = 'TAMPERED_AFTER_DELETE';
                  if (shouldThrowAfter) throw new Error('afterDelete boom');
                },
                afterRestore: (record) => {
                  record.fullName = 'TAMPERED_AFTER_RESTORE';
                  if (shouldThrowAfter) throw new Error('afterRestore boom');
                },
              },
            }),
            defineAdminResource(UserEntity, {
              slug: 'users-hidden-del',
              hiddenFields: ['passwordHash', 'deletedAt'],
            }),
          ],
        }),
      ],
    }).compile();

    try {
      // 1. Snapshot mutation inside hooks never alters audit entry OR HTTP response body
      const c1 = await mod.request('/admin/api/resources/users-normal', {
        method: 'POST',
        json: { email: 'm32a@nulweld.dev', fullName: 'Clean Create' },
      });
      assert.equal(c1.status, 201);
      assert.equal(c1.json.data.fullName, 'Clean Create');
      assert.equal(auditLog[0].action, 'create');
      assert.equal(auditLog[0].after.fullName, 'Clean Create');

      const u1 = await mod.request(`/admin/api/resources/users-normal/${c1.json.data.id}`, {
        method: 'PATCH',
        json: { fullName: 'Clean Update' },
      });
      assert.equal(u1.status, 200);
      assert.equal(u1.json.data.fullName, 'Clean Update');
      assert.equal(auditLog[1].action, 'update');
      assert.equal(auditLog[1].before.fullName, 'Clean Create');
      assert.equal(auditLog[1].after.fullName, 'Clean Update');

      // 2. Throwing afterCreate/afterUpdate/afterDelete/afterRestore hooks STILL record audit entries!
      shouldThrowAfter = true;
      const cThrow = await mod.request('/admin/api/resources/users-normal', {
        method: 'POST',
        json: { email: 'm32b@nulweld.dev', fullName: 'Throw Create' },
      });
      assert.equal(cThrow.status, 500);
      assert.equal(auditLog.length, 3);
      assert.equal(auditLog[2].action, 'create');
      assert.equal(auditLog[2].after.fullName, 'Throw Create');
      const createdId = auditLog[2].recordId;

      const uThrow = await mod.request(`/admin/api/resources/users-normal/${createdId}`, {
        method: 'PATCH',
        json: { fullName: 'Throw Update' },
      });
      assert.equal(uThrow.status, 500);
      assert.equal(auditLog.length, 4);
      assert.equal(auditLog[3].action, 'update');
      assert.equal(auditLog[3].after.fullName, 'Throw Update');

      const dThrow = await mod.request(`/admin/api/resources/users-normal/${createdId}`, { method: 'DELETE' });
      assert.equal(dThrow.status, 500);
      assert.equal(auditLog.length, 5);
      assert.equal(auditLog[4].action, 'delete');
      assert.equal(auditLog[4].soft, true);

      const rThrow = await mod.request(`/admin/api/resources/users-normal/${createdId}/restore`, { method: 'POST' });
      assert.equal(rThrow.status, 500);
      assert.equal(auditLog.length, 6);
      assert.equal(auditLog[5].action, 'restore');
      assert.equal(auditLog[5].after.deletedAt, null);

      // 3. remove() when deletedAt is hidden: audit logs soft: true, HTTP response returns soft: false & data: null
      shouldThrowAfter = false;
      const dHidden = await mod.request(`/admin/api/resources/users-hidden-del/${c1.json.data.id}`, {
        method: 'DELETE',
      });
      assert.equal(dHidden.status, 200);
      assert.equal(dHidden.json.soft, false, 'HTTP response must hide soft-delete when deletedAt is hidden');
      assert.equal(dHidden.json.data, null);
      assert.equal(auditLog.length, 7);
      assert.equal(auditLog[6].action, 'delete');
      assert.equal(auditLog[6].soft, true, 'Audit entry must accurately record soft: true when DB soft-deleted');
    } finally {
      await mod.close();
    }
  });

  it('[M-33] _resolveRelationLabels hides soft-deleted target rows when target deletedAt is hidden', async () => {
    const SoftTarget = defineEntity({
      name: 'SoftTarget',
      table: 'soft_targets',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        name: col.varchar(80).notNull(),
        deletedAt: col.deletedAt(),
      },
    });
    const ChildItem = defineEntity({
      name: 'ChildItem',
      table: 'child_items',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        label: col.varchar(80).notNull(),
      },
      relations: (r) => ({
        target: r.manyToOne(() => SoftTarget, { foreignKey: 'targetId' }),
      }),
    });

    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [SoftTarget, ChildItem] }),
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          resources: [
            defineAdminResource(SoftTarget, { hiddenFields: ['deletedAt'] }),
            ChildItem,
          ],
        }),
      ],
    }).compile();

    try {
      const ds = mod.get(DataSource);
      const activeTarget = await ds.getRepository(SoftTarget).insert({ name: 'Active Target' });
      const deletedTarget = await ds.getRepository(SoftTarget).insert({ name: 'Secret Deleted Target' });
      await ds.getRepository(SoftTarget).softDelete(deletedTarget.id);

      await ds.getRepository(ChildItem).insert({ label: 'C1', targetId: activeTarget.id });
      await ds.getRepository(ChildItem).insert({ label: 'C2', targetId: deletedTarget.id });

      const listRes = await mod.request('/admin/api/resources/child_items');
      assert.equal(listRes.status, 200);
      assert.equal(listRes.json.relationLabels.targetId[String(activeTarget.id)].label, 'Active Target');
      assert.equal(
        listRes.json.relationLabels.targetId[String(deletedTarget.id)],
        undefined,
        'Soft-deleted target row must NOT be exposed in relationLabels when target deletedAt is hidden'
      );
      assert.equal(listRes.text.includes('Secret Deleted Target'), false);
    } finally {
      await mod.close();
    }
  });

  it('[M-34] serializeJsonValue and sanitizeActionResult cap maxDepth and shared DAG node budgets without leaking hidden fields', () => {
    // Deep nesting > 32
    let deep = /** @type {any} */ ({ leaf: 'ok' });
    for (let i = 0; i < 45; i++) {
      deep = { child: deep };
    }
    const serializedDeep = serializeJsonValue(deep);
    let cur = serializedDeep;
    for (let i = 0; i < 32; i++) cur = cur.child;
    assert.equal(cur, '[MaxDepth]');

    const fakeRes = { hiddenFields: new Set(['secretKey']), hiddenColumnNames: new Set(['secret_key']) };
    const sanitizedDeep = sanitizeActionResult(fakeRes, deep);
    let curAct = sanitizedDeep;
    for (let i = 0; i < 32; i++) curAct = curAct.child;
    assert.equal(curAct, '[MaxDepth]');

    // Exponential shared DAG (2^22 > 4M virtual nodes if uncapped) completes rapidly and truncates cleanly
    let dag = /** @type {any} */ ({ leaf: 1, secretKey: 'LEAK_FORBIDDEN' });
    for (let i = 0; i < 22; i++) {
      dag = { left: dag, right: dag };
    }
    const t0 = Date.now();
    const serDag = serializeJsonValue(dag);
    const actDag = sanitizeActionResult(fakeRes, dag);
    assert.ok(Date.now() - t0 < 2000, 'DAG serialization must be bounded by node budget');

    const serText = JSON.stringify(serDag);
    const actText = JSON.stringify(actDag);
    assert.ok(serText.includes('[Truncated]'), 'Expected [Truncated] marker in capped DAG serialization');
    assert.ok(actText.includes('[Truncated]'), 'Expected [Truncated] marker in capped action DAG sanitization');
    assert.equal(actText.includes('secretKey'), false, 'Hidden field key must never leak even under truncation');
    assert.equal(actText.includes('LEAK_FORBIDDEN'), false, 'Hidden field value must never leak');
  });

  it('[M-35 & Client Lows] cancels stale Edit getOne on switch/Sign Out/destroy, re-fetches clamped page after delete, coerces boolean/typed selects, and aborts relation pickers & toast timers', async () => {
    class MockClassList {
      constructor() { this.set = new Set(); }
      toggle(name, force) {
        if (force === true) this.set.add(name);
        else if (force === false) this.set.delete(name);
        else if (this.set.has(name)) this.set.delete(name);
        else this.set.add(name);
      }
    }
    class MockNode {
      constructor(nodeType, tagName = '') {
        this.nodeType = nodeType;
        this.tagName = tagName.toUpperCase();
        this.children = [];
        this.attributes = new Map();
        this.dataset = {};
        this.listeners = new Map();
        this.className = '';
        this.value = '';
        this.checked = false;
        this.disabled = false;
        this.selected = false;
        this._textContent = '';
        this.classList = new MockClassList();
      }
      get textContent() { return this.children.length === 0 ? this._textContent : this.children.map((c) => c.textContent).join(''); }
      set textContent(v) { this.children = []; this._textContent = String(v ?? ''); }
      appendChild(c) { this.children.push(c); return c; }
      replaceChildren(...ns) { this.children = []; this._textContent = ''; ns.forEach((n) => n && this.appendChild(n)); }
      setAttribute(k, v) { this.attributes.set(k, String(v)); if (k === 'class') this.className = String(v); }
      getAttribute(k) { return this.attributes.get(k) ?? null; }
      addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, new Set()); this.listeners.get(t).add(fn); }
      removeEventListener(t, fn) { this.listeners.get(t)?.delete(fn); }
      dispatch(t, evt = {}) { for (const fn of this.listeners.get(t) || []) fn({ target: this, currentTarget: this, preventDefault() {}, ...evt }); }
      findAll(pred, acc = []) { if (pred(this)) acc.push(this); for (const c of this.children) c.findAll(pred, acc); return acc; }
    }
    const store = new Map([['nulweld-admin-bearer-token', 'tok']]);
    const doc = {
      documentElement: new MockNode(1, 'html'),
      createElement: (tag) => new MockNode(1, tag),
      createTextNode: (t) => { const n = new MockNode(3); n._textContent = String(t ?? ''); return n; },
      createComment: (t) => { const n = new MockNode(8); n._textContent = String(t ?? ''); return n; },
      getElementById: () => null,
      addEventListener() {},
      removeEventListener() {},
    };
    const rootEl = new MockNode(1, 'div');

    const prevDoc = globalThis.document;
    const prevSession = globalThis.sessionStorage;
    const prevFetch = globalThis.fetch;
    globalThis.document = /** @type {any} */ (doc);
    globalThis.sessionStorage = /** @type {any} */ ({
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    });

    const meta = {
      title: 'Cancel & Coerce Test',
      basePath: '/admin',
      defaultPageSize: 1,
      maxPageSize: 25,
      user: { email: 'a@b.dev' },
      pages: [{ id: 'dash', label: 'Dash', component: '/custom/dash.js' }],
      resources: [
        {
          slug: 'tasks',
          name: 'Task',
          table: 'tasks',
          label: 'Tasks',
          singularLabel: 'Task',
          primaryKey: 'id',
          displayField: 'title',
          softDelete: false,
          deletedAtField: null,
          versioned: false,
          listColumns: ['id', 'title', 'enabled', 'priority'],
          searchableFields: [],
          readOnlyFields: ['id'],
          defaultSort: { field: 'id', dir: 'ASC' },
          columns: [
            { name: 'id', label: 'ID', kind: 'int', primary: true, readOnly: true, nullable: false, widget: 'readonly' },
            { name: 'title', label: 'Title', kind: 'varchar', primary: false, readOnly: false, nullable: false, widget: 'text' },
            {
              name: 'enabled',
              label: 'Enabled',
              kind: 'boolean',
              primary: false,
              readOnly: false,
              nullable: false,
              widget: 'select',
              options: [{ label: 'Yes', value: true }, { label: 'No', value: false }],
            },
            {
              name: 'priority',
              label: 'Priority',
              kind: 'int',
              primary: false,
              readOnly: false,
              nullable: false,
              widget: 'select',
              options: [{ label: 'Low', value: 1 }, { label: 'High', value: 2 }],
            },
            {
              name: 'ownerId',
              label: 'Owner',
              kind: 'int',
              primary: false,
              readOnly: false,
              nullable: true,
              widget: 'relation',
              relation: { targetSlug: 'owners', targetLabel: 'Owners', targetDisplayField: 'name' },
            },
          ],
          relations: [],
          fields: {},
          schema: { create: { required: ['title'] }, update: {} },
          permissions: { canView: true, canCreate: true, canEdit: true, canDelete: true, canRestore: false },
          actions: [],
        },
        {
          slug: 'owners',
          name: 'Owner',
          table: 'owners',
          label: 'Owners',
          singularLabel: 'Owner',
          primaryKey: 'id',
          displayField: 'name',
          softDelete: false,
          deletedAtField: null,
          versioned: false,
          listColumns: ['id', 'name'],
          searchableFields: [],
          readOnlyFields: ['id'],
          defaultSort: { field: 'id', dir: 'ASC' },
          columns: [
            { name: 'id', label: 'ID', kind: 'int', primary: true, readOnly: true, widget: 'readonly' },
            { name: 'name', label: 'Name', kind: 'varchar', primary: false, readOnly: false, widget: 'text' },
          ],
          relations: [],
          fields: {},
          schema: { create: {}, update: {} },
          permissions: { canView: true, canCreate: false, canEdit: false, canDelete: false, canRestore: false },
          actions: [],
        },
      ],
    };

    /** @type {Array<{ resolve: Function, signal?: AbortSignal }>} */
    const deferredGetOnes = [];
    /** @type {Array<AbortSignal | undefined>} */
    const relationSignals = [];
    /** @type {any[]} */
    const submittedBodies = [];
    /** @type {number[]} */
    const fetchedPages = [];

    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/api/meta')) return new Response(JSON.stringify(meta), { status: 200 });
      if (u.includes('/api/resources/owners')) {
        relationSignals.push(init?.signal);
        return new Promise(() => {}); // intentionally pending to test abort on drawer close!
      }
      if (/\/api\/resources\/tasks\/\d+$/.test(u) && (init?.method || 'GET') === 'GET') {
        const id = Number(u.split('/').pop());
        return new Promise((resolve) => {
          deferredGetOnes.push({
            signal: init?.signal,
            resolve: () =>
              resolve(
                new Response(
                  JSON.stringify({
                    data: { id, title: `Row ${id}`, enabled: true, priority: 1, ownerId: null },
                    relationLabels: {},
                  }),
                  { status: 200 }
                )
              ),
          });
        });
      }
      if (u.includes('/api/resources/tasks') && init?.method === 'POST') {
        submittedBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ data: { id: 9, ...JSON.parse(String(init.body)) }, relationLabels: {} }), { status: 201 });
      }
      if (u.includes('/api/resources/tasks')) {
        const parsed = new URL(u, 'http://localhost');
        const page = Number(parsed.searchParams.get('page') || 1);
        fetchedPages.push(page);
        if (page === 2) {
          // Simulate page 2 now empty after deleting last item on page 2 while total=1 remains on page 1
          return new Response(
            JSON.stringify({ items: [], total: 1, page: 2, pageSize: 1, totalPages: 1, relationLabels: {} }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            items: [
              { id: 1, title: 'Row 1', enabled: true, priority: 1, ownerId: null },
              { id: 2, title: 'Row 2', enabled: false, priority: 2, ownerId: null },
            ],
            total: 2,
            page: 1,
            pageSize: 1,
            totalPages: 2,
            relationLabels: {},
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const app = mountAdminApp(/** @type {any} */ (rootEl), { title: 'Test', basePath: '/admin' });
    try {
      await new Promise((r) => setTimeout(r, 20));
      app.selectResource('tasks');
      await new Promise((r) => setTimeout(r, 20));

      // 1. [M-35] Click Edit on Row 1 (slow), then click Edit on Row 2 (faster) -> Row 1 aborted & ignored!
      const editBtns = rootEl.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Edit');
      assert.equal(editBtns.length, 2);
      editBtns[0].dispatch('click');
      editBtns[1].dispatch('click');
      assert.equal(deferredGetOnes.length, 2);
      assert.equal(deferredGetOnes[0].signal?.aborted, true, 'Superseded Edit getOne must be aborted');
      assert.equal(deferredGetOnes[1].signal?.aborted, false);
      // Resolve Row 2 first, then stale Row 1
      deferredGetOnes[1].resolve();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(app.state.drawer?.record?.id, 2);
      deferredGetOnes[0].resolve();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(app.state.drawer?.record?.id, 2, 'Stale Row 1 getOne must not overwrite Row 2 drawer');

      // Closing the drawer MUST abort the in-flight relation-picker fetch!
      assert.ok(relationSignals.length >= 1);
      const latestRelSignal = relationSignals[relationSignals.length - 1];
      assert.equal(latestRelSignal?.aborted, false);
      const cancelBtn = rootEl.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Cancel')[0];
      cancelBtn.dispatch('click');
      assert.equal(latestRelSignal?.aborted, true, 'Closing drawer must abort in-flight relation-picker fetch');

      // 2. [M-35] Click Edit then Sign Out -> in-flight getOne aborted and drawer stays closed!
      const editBtnAgain = rootEl.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Edit')[0];
      editBtnAgain.dispatch('click');
      const thirdGetOne = deferredGetOnes[2];
      const signOutBtn = rootEl.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Sign Out')[0];
      signOutBtn.dispatch('click');
      assert.equal(thirdGetOne.signal?.aborted, true, 'Sign Out must abort in-flight Edit getOne');
      thirdGetOne.resolve();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(app.state.drawer, null, 'Stale getOne resolving after Sign Out must NOT reopen drawer');

      // Re-login to test page clamping re-fetch and boolean/typed select coercion
      store.set('nulweld-admin-bearer-token', 'tok');
      await app.reload();
      app.selectResource('tasks');
      await new Promise((r) => setTimeout(r, 20));

      // 3. [Client Low] Clamped page re-fetch: when state.page (2) > maxPage (1) and items is empty, re-fetches page 1 once!
      fetchedPages.length = 0;
      app.state.page = 2;
      await app.loadList();
      assert.deepEqual(fetchedPages, [2, 1], 'Deleting last item on page 2 must trigger a single bounded re-fetch of page 1');
      assert.equal(app.state.page, 1);
      assert.equal(app.state.listData.items.length, 2);

      // 4. [Client Low] <select> coerces boolean & typed int option values on submit
      const newBtn = rootEl.findAll((n) => n.tagName === 'BUTTON' && n.textContent.includes('+ New Task'))[0];
      newBtn.dispatch('click');
      const form = rootEl.findAll((n) => n.tagName === 'FORM' && n.className.includes('ra-drawer'))[0];
      const titleInput = form.findAll((n) => n.tagName === 'INPUT' && n.getAttribute('type') === 'text')[0];
      titleInput.value = 'Typed Select Task';
      titleInput.dispatch('input', { target: titleInput });
      const selects = form.findAll((n) => n.tagName === 'SELECT');
      // selects[0] = enabled (boolean select), selects[1] = priority (int select)
      selects[0].value = 'false';
      selects[0].dispatch('change', { target: selects[0] });
      selects[1].value = '2';
      selects[1].dispatch('change', { target: selects[1] });
      form.dispatch('submit');
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(submittedBodies.length, 1);
      assert.strictEqual(submittedBodies[0].enabled, false, 'Boolean <select> must submit boolean false, not string "false"');
      assert.strictEqual(submittedBodies[0].priority, 2, 'Typed <select> must submit number 2, not string "2"');
    } finally {
      app.destroy();
      globalThis.document = prevDoc;
      globalThis.sessionStorage = prevSession;
      globalThis.fetch = prevFetch;
    }
  });

  it('[Admin Lows] omits unauthorized non-owning relations, supports multi-slug/multi-schema lookup, tightens root mount path safety, extracts raw pathname in ui.js, rejects boolean/blank version locks, and exports complete types', async () => {
    // 1. Non-owning relations targeting unregistered or unauthorized entities are omitted from getMeta
    const ParentEntity = defineEntity({
      name: 'ParentRec',
      table: 'parent_recs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        name: col.varchar(80).notNull(),
      },
      relations: (r) => ({
        hiddenChildren: r.oneToMany(() => UnregChildEntity, { mappedBy: 'parent' }),
        restrictedChildren: r.oneToMany(() => RestrictedChildEntity, { mappedBy: 'parent' }),
        visibleChildren: r.oneToMany(() => VisibleChildEntity, { mappedBy: 'parent' }),
      }),
    });
    const UnregChildEntity = defineEntity({
      name: 'UnregChild',
      table: 'unreg_children',
      columns: { id: col.int().primaryKey().autoIncrement() },
      relations: (r) => ({ parent: r.manyToOne(() => ParentEntity, { foreignKey: 'parentId' }) }),
    });
    const RestrictedChildEntity = defineEntity({
      name: 'RestrictedChild',
      table: 'restricted_children',
      columns: { id: col.int().primaryKey().autoIncrement() },
      relations: (r) => ({ parent: r.manyToOne(() => ParentEntity, { foreignKey: 'parentId' }) }),
    });
    const VisibleChildEntity = defineEntity({
      name: 'VisibleChild',
      table: 'visible_children',
      columns: { id: col.int().primaryKey().autoIncrement() },
      relations: (r) => ({ parent: r.manyToOne(() => ParentEntity, { foreignKey: 'parentId' }) }),
    });

    // 2. Multi-slug registration of the same target entity (different canView predicates)
    const MultiTarget = defineEntity({
      name: 'Account',
      table: 'accounts',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        name: col.varchar(80).notNull(),
      },
    });
    const MultiChild = defineEntity({
      name: 'Ledger',
      table: 'ledgers',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        memo: col.varchar(80).notNull(),
      },
      relations: (r) => ({
        account: r.manyToOne(() => MultiTarget, { foreignKey: 'accountId' }),
      }),
    });

    // 3. Optimistic-lock entity for boolean/blank version check
    const VerEntity = defineEntity({
      name: 'VerItem',
      table: 'ver_items',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        title: col.varchar(80).notNull(),
        version: col.version(),
      },
    });

    // 4. Unrelated app route `/v1/assets/item:123` under root-mounted Admin (`path: '/'`)
    const UnrelatedCtrl = defineController('/v1/assets', {
      name: 'UnrelatedAssetsCtrl',
      setup: () => ({
        getItem: route.get('/:item', {
          handler: ({ params }) => ({ item: params.item }),
        }),
      }),
    });

    const mod = await createTestingModule({
      imports: [
        AuthModule.forRoot({ jwt: { secret: JWT_SECRET, algorithm: 'HS256', expiresIn: '1h' } }),
        OrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          synchronize: true,
          entities: [
            ParentEntity,
            UnregChildEntity,
            RestrictedChildEntity,
            VisibleChildEntity,
            MultiTarget,
            MultiChild,
            VerEntity,
          ],
        }),
        AdminModule.forRoot({
          path: '/',
          authGuard: AuthGuard,
          resources: [
            ParentEntity,
            defineAdminResource(RestrictedChildEntity, { permissions: { canView: false } }),
            VisibleChildEntity,
            defineAdminResource(MultiTarget, {
              slug: 'accounts-admin',
              permissions: { canView: (ctx) => ctx.user?.role === 'ADMIN' },
            }),
            defineAdminResource(MultiTarget, {
              slug: 'accounts-support',
              permissions: { canView: (ctx) => ctx.user?.role === 'SUPPORT' },
            }),
            MultiChild,
            VerEntity,
          ],
        }),
      ],
      controllers: [UnrelatedCtrl],
    }).compile();

    try {
      const ds = mod.get(DataSource);
      const jwt = mod.get(JwtService);
      const adminTok = `Bearer ${jwt.sign({ id: 'a1', role: 'ADMIN' })}`;
      const supportTok = `Bearer ${jwt.sign({ id: 's1', role: 'SUPPORT' })}`;

      // Non-owning relations to unregistered/unauthorized targets omitted from getMeta
      const meta = await mod.request('/api/meta', { headers: { authorization: adminTok } });
      assert.equal(meta.status, 200);
      const parentMeta = meta.json.resources.find((r) => r.slug === 'parent_recs');
      const relNames = parentMeta.relations.map((r) => r.name);
      assert.equal(relNames.includes('hiddenChildren'), false, 'Unregistered non-owning relation must be omitted');
      assert.equal(relNames.includes('restrictedChildren'), false, 'Unauthorized non-owning relation must be omitted');
      assert.equal(relNames.includes('visibleChildren'), true, 'Authorized non-owning relation must be preserved');

      // Multi-slug candidate selection resolves relation labels for BOTH ADMIN and SUPPORT!
      const acct = await ds.getRepository(MultiTarget).insert({ name: 'Treasury' });
      const ledger = await ds.getRepository(MultiChild).insert({ memo: 'Q1', accountId: acct.id });

      const adminLedger = await mod.request(`/api/resources/ledgers/${ledger.id}`, {
        headers: { authorization: adminTok },
      });
      assert.equal(adminLedger.status, 200);
      assert.equal(adminLedger.json.relationLabels.accountId[String(acct.id)].slug, 'accounts-admin');

      const supportLedger = await mod.request(`/api/resources/ledgers/${ledger.id}`, {
        headers: { authorization: supportTok },
      });
      assert.equal(supportLedger.status, 200);
      assert.equal(supportLedger.json.relationLabels.accountId[String(acct.id)].slug, 'accounts-support');

      // Schema-qualified keys prevent multi-schema collision in AdminService.resourcesByTable
      const svc = mod.get(AdminService);
      assert.ok(svc.resourcesByTable.has('.accounts'));
      assert.equal(svc.resourcesByTable.get('.accounts').length, 2);

      // Root-mounted Admin does NOT falsely reject unrelated `/v1/assets/item:123` with 403
      const unrelatedRes = await mod.request('/v1/assets/item:123');
      assert.equal(unrelatedRes.status, 200);
      assert.equal(unrelatedRes.json.item, 'item:123');
      // Root `/assets/...` STILL blocks colons with 403
      assert.equal((await mod.request('/assets/tokens.css:stream')).status, 403);

      // createAdminAssetResponse handles full http:// URL in ctx.rawUrl without false 403 on `http:` colon
      const directAsset = createAdminAssetResponse('tokens.css', {
        rawUrl: 'http://nulweld.local/admin/assets/tokens.css',
      });
      assert.equal(directAsset.status, 200);

      // Optimistic-lock version rejects booleans, empty/whitespace strings, and arrays with 400
      const vRow = await ds.getRepository(VerEntity).insert({ title: 'V1' });
      for (const badVersion of [true, false, '', '   ', [1]]) {
        const badPatch = await mod.request(`/api/resources/ver_items/${vRow.id}`, {
          method: 'PATCH',
          headers: { authorization: adminTok },
          json: { title: 'Updated', version: badVersion },
        });
        assert.equal(badPatch.status, 400, `Expected 400 for version=${JSON.stringify(badVersion)}`);
      }
    } finally {
      await mod.close();
    }

    // Verify multi-schema resources do not collide in resourcesByTable
    const SchemaA = defineEntity({
      name: 'InvoiceA',
      table: 'invoices',
      schema: 'sales',
      columns: { id: col.int().primaryKey().autoIncrement(), code: col.varchar(32).notNull() },
    });
    const SchemaB = defineEntity({
      name: 'InvoiceB',
      table: 'invoices',
      schema: 'archive',
      columns: { id: col.int().primaryKey().autoIncrement(), code: col.varchar(32).notNull() },
    });
    const multiSchemaMod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: false, entities: [SchemaA, SchemaB] }),
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          resources: [
            defineAdminResource(SchemaA, { slug: 'sales-invoices' }),
            defineAdminResource(SchemaB, { slug: 'archive-invoices' }),
          ],
        }),
      ],
    }).compile();
    try {
      const msSvc = multiSchemaMod.get(AdminService);
      assert.equal(msSvc.resourcesByTable.get('sales.invoices')?.[0]?.slug, 'sales-invoices');
      assert.equal(msSvc.resourcesByTable.get('archive.invoices')?.[0]?.slug, 'archive-invoices');
    } finally {
      await multiSchemaMod.close();
    }

    // Verify packages/admin/index.d.ts declarations
    const dts = fs.readFileSync(new URL('../../packages/admin/index.d.ts', import.meta.url), 'utf8');
    assert.ok(dts.includes('resourcesByTable: Map<string, NormalizedAdminResource[]>'));
    assert.ok(dts.includes('resourcesByEntityName: Map<string, NormalizedAdminResource[]>'));
    assert.ok(dts.includes('readonly onAudit:'));
    assert.ok(dts.includes('after: any;'));
    assert.ok(dts.includes('escapeHtml(value: unknown): string'));
  });
});

// ============================================================================
// 11. Review Findings Regressions (H-11, M-25, M-26, M-27, L-10)
// ============================================================================

describe('@nulweld/admin — Review Findings Regressions (H-11, M-25, M-26, M-27, L-10)', () => {
  function createSimpleMockDom() {
    class MockNode {
      constructor(nodeType, tagName = '') {
        this.nodeType = nodeType;
        this.tagName = tagName.toUpperCase();
        this.children = [];
        this.parentNode = null;
        this.attributes = new Map();
        this.listeners = new Map();
        this.dataset = {};
        this.className = '';
        this.value = '';
        this.checked = false;
        this.disabled = false;
        this.selected = false;
        this._textContent = '';
      }
      get textContent() {
        if (this.children.length === 0) return this._textContent;
        return this.children.map((c) => c.textContent).join('');
      }
      set textContent(v) {
        this.children = [];
        this._textContent = String(v ?? '');
      }
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      }
      replaceChildren(...nodes) {
        for (const c of this.children) c.parentNode = null;
        this.children = [];
        this._textContent = '';
        for (const n of nodes) {
          if (n) this.appendChild(n);
        }
      }
      setAttribute(k, v) {
        this.attributes.set(k, String(v));
        if (k === 'class') this.className = String(v);
      }
      getAttribute(k) {
        return this.attributes.get(k) ?? null;
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(fn);
      }
      removeEventListener(type, fn) {
        this.listeners.get(type)?.delete(fn);
      }
      dispatch(type, evt = {}) {
        const eventObj = { target: this, currentTarget: this, preventDefault() {}, ...evt };
        for (const fn of this.listeners.get(type) || []) {
          fn(eventObj);
        }
      }
      findAll(pred, acc = []) {
        if (pred(this)) acc.push(this);
        for (const c of this.children) c.findAll(pred, acc);
        return acc;
      }
    }

    const store = new Map();
    const localStore = new Map();
    const doc = {
      documentElement: new MockNode(1, 'html'),
      createElement: (tag) => new MockNode(1, tag),
      createTextNode: (txt) => {
        const n = new MockNode(3);
        n._textContent = String(txt ?? '');
        return n;
      },
      createComment: (txt) => {
        const n = new MockNode(8);
        n._textContent = String(txt ?? '');
        return n;
      },
      getElementById: () => null,
      listeners: new Map(),
      addEventListener(t, fn) {
        if (!this.listeners.has(t)) this.listeners.set(t, new Set());
        this.listeners.get(t).add(fn);
      },
      removeEventListener(t, fn) {
        this.listeners.get(t)?.delete(fn);
      },
    };
    const storageApi = (map) => ({
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
    });

    return {
      document: doc,
      sessionStorage: storageApi(store),
      localStorage: storageApi(localStore),
      rootEl: new MockNode(1, 'div'),
    };
  }

  it('[H-11] rejects captive Scope.REQUEST dependencies in singleton ad-hoc authGuard and respects inherited Scope.REQUEST / Scope.TRANSIENT on guard subclasses', async () => {
    // Shared REQUEST-scoped provider reading current request header
    let currentHeaderRole = 'none';
    class ReqRoleService {
      constructor() {
        this.reqCtx = inject(RequestContext);
        this.capturedRole = currentHeaderRole;
      }
    }
    Injectable({ scope: Scope.REQUEST })(ReqRoleService);

    // Vector A: Ad-hoc SINGLETON guard injecting REQUEST-scoped ReqRoleService MUST fail fast with DI Scope Error (500)
    class CaptiveSingletonGuard {
      constructor() {
        this.roleSvc = inject(ReqRoleService);
      }
      canActivate() {
        return this.roleSvc.capturedRole === 'admin';
      }
    }

    const captiveApp = await createServer(
      defineModule({
        name: 'CaptiveGuardApp',
        imports: [
          OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
          AdminModule.forRoot({
            authGuard: CaptiveSingletonGuard,
            resources: [TagEntity],
          }),
        ],
        providers: [ReqRoleService],
      }),
      { logger: { level: 'silent' }, exposeInternalErrors: true }
    );
    try {
      currentHeaderRole = 'admin';
      const r1 = await captiveApp.fetch('/admin/api/meta');
      assert.equal(r1.status, 500, 'Captive Scope.REQUEST dependency in singleton ad-hoc guard must fail fast with 500');
      const body1 = await r1.json();
      assert.match(
        String(body1.detail || body1.message || JSON.stringify(body1)),
        /DI Scope Error/i,
        'Scope mismatch error must NOT be masked by defaultMod fallback'
      );

      currentHeaderRole = 'guest';
      const r2 = await captiveApp.fetch('/admin/api/meta');
      assert.equal(r2.status, 500, 'Captive guard must not be cached across requests');
    } finally {
      await captiveApp.close();
    }

    // Vector B: Subclass inheriting @Injectable({ scope: Scope.REQUEST }) without re-decorating must NOT be cached as singleton
    let inheritedReqConstructions = 0;
    class BaseRequestGuard {
      constructor() {
        inheritedReqConstructions += 1;
        this.roleSvc = inject(ReqRoleService);
      }
      canActivate() {
        return this.roleSvc.capturedRole === 'admin';
      }
    }
    Injectable({ scope: Scope.REQUEST })(BaseRequestGuard);

    class SubRequestGuard extends BaseRequestGuard {}

    // Vector C: Subclass inheriting @Injectable({ scope: Scope.TRANSIENT }) must NOT be cached as singleton
    let inheritedTransientConstructions = 0;
    class BaseTransientGuard {
      constructor() {
        inheritedTransientConstructions += 1;
      }
      canActivate() {
        return true;
      }
    }
    Injectable({ scope: Scope.TRANSIENT })(BaseTransientGuard);

    class SubTransientGuard extends BaseTransientGuard {}

    const inheritedApp = await createServer(
      defineModule({
        name: 'InheritedScopeGuardApp',
        imports: [
          OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
          AdminModule.forRoot({
            authGuard: [SubRequestGuard, SubTransientGuard],
            resources: [TagEntity],
          }),
        ],
        providers: [ReqRoleService],
      }),
      { logger: { level: 'silent' } }
    );
    try {
      currentHeaderRole = 'admin';
      const req1 = await inheritedApp.fetch('/admin/api/meta');
      assert.equal(req1.status, 200, 'Admin request should pass inherited REQUEST-scoped guard');

      currentHeaderRole = 'guest';
      const req2 = await inheritedApp.fetch('/admin/api/meta');
      assert.equal(req2.status, 403, 'Guest request MUST be denied (must NOT reuse Request 1 guard instance!)');
      assert.equal(inheritedReqConstructions, 2, 'Inherited REQUEST-scoped guard must instantiate per request');
      assert.equal(inheritedTransientConstructions, 1, 'Transient guard should only run when prior guard passes');

      currentHeaderRole = 'admin';
      const req3 = await inheritedApp.fetch('/admin/api/meta');
      assert.equal(req3.status, 200);
      assert.equal(inheritedReqConstructions, 3);
      assert.equal(inheritedTransientConstructions, 2, 'Inherited TRANSIENT-scoped guard must NOT be cached');
    } finally {
      await inheritedApp.close();
    }
  });

  it('[M-25] rejects double-slash and percent-encoded prefix bypasses in createAdminPathSafetyMiddleware', async () => {
    const HealthController = defineController('/health', {
      name: 'HealthController',
      setup: () => ({
        ok: route.get('/', { handler: () => ({ ok: true }) }),
      }),
    });

    const app = await createServer(
      defineModule({
        name: 'AdminPathBypassApp',
        imports: [
          OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
          AdminModule.forRoot({
            path: '/admin',
            allowUnauthenticatedDevOnly: true,
            resources: [TagEntity],
          }),
        ],
        controllers: [HealthController],
      }),
      { logger: { level: 'silent' } }
    );
    try {
      assert.equal((await app.fetch('/health')).status, 200);
      // Percent-encoded and double-slash prefix bypasses MUST be rejected with 403 (NOT 200 /health!)
      assert.equal((await app.fetch('/%61dmin/assets/../../health')).status, 403);
      assert.equal((await app.fetch('//admin/assets/../../health')).status, 403);
      assert.equal((await app.fetch('/admin//assets/../../health')).status, 403);
      assert.equal((await app.fetch('/admin/%61ssets/../../health')).status, 403);
      assert.equal((await app.fetch('/%61dmin//%61ssets/../../health')).status, 403);
      assert.equal((await app.fetch('/%61dmin/assets/..%2fpackage.json')).status, 403);
      assert.equal((await app.fetch('/admin//assets/tokens.css:stream')).status, 403);
      assert.equal((await app.fetch('/admin/%61ssets/tokens.css:stream')).status, 403);
      assert.equal((await app.fetch('/%61dmin/%61pi/resources/..%2fsecret')).status, 400);
      assert.equal((await app.fetch('/admin//api/resources/..%2fsecret')).status, 400);
    } finally {
      await app.close();
    }

    // Dotted globalPrefix (e.g. /api/v1.0) without explicit AdminModule globalPrefix
    const prefixedApp = await createServer(
      defineModule({
        name: 'AdminDottedPrefixBypassApp',
        imports: [
          OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
          AdminModule.forRoot({
            path: '/admin',
            allowUnauthenticatedDevOnly: true,
            resources: [TagEntity],
          }),
        ],
        controllers: [HealthController],
      }),
      { globalPrefix: '/api/v1.0', logger: { level: 'silent' } }
    );
    try {
      assert.equal((await prefixedApp.fetch('/api/v1.0/health')).status, 200);
      assert.equal((await prefixedApp.fetch('/api/v1.0/%61dmin/assets/../../health')).status, 403);
      assert.equal((await prefixedApp.fetch('/api/v1.0//admin//assets/../../health')).status, 403);
    } finally {
      await prefixedApp.close();
    }
  });

  it('[M-26] sends null when selecting "— None —" on nullable int/float/datetime fields and guards null on non-nullable fields', async () => {
    const env = createSimpleMockDom();
    const prevDoc = globalThis.document;
    const prevSession = globalThis.sessionStorage;
    const prevLocal = globalThis.localStorage;
    const prevFetch = globalThis.fetch;

    globalThis.document = /** @type {any} */ (env.document);
    globalThis.sessionStorage = /** @type {any} */ (env.sessionStorage);
    globalThis.localStorage = /** @type {any} */ (env.localStorage);
    env.sessionStorage.setItem('nulweld-admin-bearer-token', 'tok-m26');

    const meta = {
      title: 'M-26 Admin',
      basePath: '/admin',
      defaultPageSize: 25,
      maxPageSize: 100,
      user: { email: 'admin@test.dev' },
      pages: [],
      resources: [
        {
          slug: 'jobs',
          name: 'Job',
          table: 'jobs',
          label: 'Jobs',
          singularLabel: 'Job',
          primaryKey: 'id',
          displayField: 'title',
          softDelete: false,
          deletedAtField: null,
          versioned: false,
          listColumns: ['id', 'title', 'ownerId', 'rating'],
          searchableFields: [],
          readOnlyFields: ['id'],
          defaultSort: { field: 'id', dir: 'ASC' },
          columns: [
            { name: 'id', label: 'ID', kind: 'int', primary: true, readOnly: true, nullable: false, widget: 'readonly' },
            { name: 'title', label: 'Title', kind: 'varchar', primary: false, readOnly: false, nullable: false, widget: 'text' },
            {
              name: 'ownerId',
              label: 'Owner',
              kind: 'int',
              primary: false,
              readOnly: false,
              nullable: true,
              widget: 'relation',
              relation: { targetSlug: 'owners', targetLabel: 'Owners', targetDisplayField: 'name' },
            },
            {
              name: 'rating',
              label: 'Rating',
              kind: 'float',
              primary: false,
              readOnly: false,
              nullable: true,
              widget: 'select',
              options: [{ label: '1.5', value: 1.5 }, { label: '2.5', value: 2.5 }],
            },
            {
              name: 'scheduledAt',
              label: 'Scheduled At',
              kind: 'datetime',
              primary: false,
              readOnly: false,
              nullable: true,
              widget: 'select',
              options: [{ label: 'Noon', value: '2026-06-15T12:00:00.000Z' }],
            },
            {
              name: 'runAt',
              label: 'Run At',
              kind: 'datetime',
              primary: false,
              readOnly: false,
              nullable: true,
              widget: 'datetime',
            },
            {
              name: 'requiredOwnerId',
              label: 'Required Owner',
              kind: 'int',
              primary: false,
              readOnly: false,
              nullable: false,
              widget: 'relation',
              relation: { targetSlug: 'owners', targetLabel: 'Owners', targetDisplayField: 'name' },
            },
          ],
          relations: [],
          fields: {},
          schema: { create: { required: ['title', 'requiredOwnerId'] }, update: {} },
          permissions: { canView: true, canCreate: true, canEdit: true, canDelete: false, canRestore: false },
          actions: [],
        },
        {
          slug: 'owners',
          name: 'Owner',
          table: 'owners',
          label: 'Owners',
          singularLabel: 'Owner',
          primaryKey: 'id',
          displayField: 'name',
          softDelete: false,
          deletedAtField: null,
          versioned: false,
          listColumns: ['id', 'name'],
          searchableFields: [],
          readOnlyFields: ['id'],
          defaultSort: { field: 'id', dir: 'ASC' },
          columns: [
            { name: 'id', label: 'ID', kind: 'int', primary: true, readOnly: true, nullable: false, widget: 'readonly' },
            { name: 'name', label: 'Name', kind: 'varchar', primary: false, readOnly: false, nullable: false, widget: 'text' },
          ],
          relations: [],
          fields: {},
          schema: { create: {}, update: {} },
          permissions: { canView: true, canCreate: false, canEdit: false, canDelete: false, canRestore: false },
          actions: [],
        },
      ],
    };

    const patches = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/api/meta')) return new Response(JSON.stringify(meta), { status: 200 });
      if (u.includes('/api/resources/owners')) {
        return new Response(
          JSON.stringify({ items: [{ id: 5, name: 'Alice' }, { id: 7, name: 'Bob' }], total: 2, page: 1, pageSize: 100, totalPages: 1, relationLabels: {} }),
          { status: 200 }
        );
      }
      if (u.includes('/api/resources/jobs/1') && (init?.method || 'GET') === 'GET') {
        return new Response(
          JSON.stringify({
            data: {
              id: 1,
              title: 'Job 1',
              ownerId: 5,
              rating: 1.5,
              scheduledAt: '2026-06-15T12:00:00.000Z',
              runAt: '2026-06-15T13:00:00.000Z',
              requiredOwnerId: 7,
            },
            relationLabels: { ownerId: { '5': { id: 5, label: 'Alice', slug: 'owners', relation: 'owner' } } },
          }),
          { status: 200 }
        );
      }
      if (u.includes('/api/resources/jobs/1') && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body));
        patches.push(body);
        return new Response(JSON.stringify({ data: { id: 1, ...body }, relationLabels: {} }), { status: 200 });
      }
      if (u.includes('/api/resources/jobs')) {
        return new Response(
          JSON.stringify({
            items: [{ id: 1, title: 'Job 1', ownerId: 5, rating: 1.5, scheduledAt: '2026-06-15T12:00:00.000Z', runAt: '2026-06-15T13:00:00.000Z', requiredOwnerId: 7 }],
            total: 1,
            page: 1,
            pageSize: 25,
            totalPages: 1,
            relationLabels: {},
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const app = mountAdminApp(/** @type {any} */ (env.rootEl), { title: 'M-26 Admin', basePath: '/admin' });
    try {
      await new Promise((r) => setTimeout(r, 25));
      const editBtn = env.rootEl.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Edit')[0];
      editBtn.dispatch('click');
      await new Promise((r) => setTimeout(r, 25));

      const form = env.rootEl.findAll((n) => n.tagName === 'FORM' && n.className.includes('ra-drawer'))[0];
      assert.ok(form);
      const selects = form.findAll((n) => n.tagName === 'SELECT');
      // selects[0] = ownerId (nullable int relation), selects[1] = rating (nullable float select),
      // selects[2] = scheduledAt (nullable datetime select), selects[3] = requiredOwnerId (non-nullable int relation)
      assert.equal(selects.length, 4);
      selects[0].value = '';
      selects[0].dispatch('change', { target: selects[0] });
      selects[1].value = '';
      selects[1].dispatch('change', { target: selects[1] });
      selects[2].value = '';
      selects[2].dispatch('change', { target: selects[2] });
      selects[3].value = '';
      selects[3].dispatch('change', { target: selects[3] });
      const dtInput = form.findAll((n) => n.tagName === 'INPUT' && n.getAttribute('type') === 'datetime-local')[0];
      assert.ok(dtInput);
      dtInput.value = '';
      dtInput.dispatch('input', { target: dtInput });

      form.dispatch('submit');
      await new Promise((r) => setTimeout(r, 25));

      assert.equal(patches.length, 1, 'Nullable fields cleared to — None — must submit cleanly');
      assert.strictEqual(patches[0].ownerId, null, 'Nullable int relation cleared to — None — must send null, not 0');
      assert.strictEqual(patches[0].rating, null, 'Nullable float select cleared to — None — must send null, not 0');
      assert.strictEqual(patches[0].scheduledAt, null, 'Nullable datetime select cleared to — None — must send null');
      assert.strictEqual(patches[0].runAt, null, 'Nullable datetime-local cleared to empty must send null');
      assert.equal(
        Object.prototype.hasOwnProperty.call(patches[0], 'requiredOwnerId'),
        false,
        'Non-nullable int relation set to null must NOT be coerced to 0'
      );
    } finally {
      app.destroy();
      globalThis.document = prevDoc;
      globalThis.sessionStorage = prevSession;
      globalThis.localStorage = prevLocal;
      globalThis.fetch = prevFetch;
    }
  });

  it('[M-27] masks versioned in getMeta when version column is hidden and removes "version" fallback in admin-app.js', async () => {
    // 1. Server side: hidden version column `rev` + unrelated editable visible column named `version`
    const ReleaseEntity = defineEntity({
      name: 'Release',
      table: 'releases',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        title: col.varchar(120).notNull(),
        version: col.varchar(32).default('1.0.0'),
        rev: col.version(),
      },
    });

    const app = await createServer(
      defineModule({
        name: 'HiddenVersionApp',
        imports: [
          OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [ReleaseEntity] }),
          AdminModule.forRoot({
            allowUnauthenticatedDevOnly: true,
            resources: [
              defineAdminResource(ReleaseEntity, {
                hiddenFields: ['rev'],
              }),
            ],
          }),
        ],
      }),
      { logger: { level: 'silent' } }
    );
    try {
      const metaRes = await app.fetch('/admin/api/meta');
      assert.equal(metaRes.status, 200);
      const metaJson = await metaRes.json();
      const relMeta = metaJson.resources.find((r) => r.slug === 'releases');
      assert.ok(relMeta);
      assert.equal(relMeta.versioned, false, 'getMeta() must mask versioned=false when version column is in hiddenFields');
      assert.equal(relMeta.columns.some((c) => c.name === 'rev' || c.isVersion), false);
    } finally {
      await app.close();
    }

    // 2. Client side: even if res.versioned were true without an isVersion column, must NOT clobber editable `version` field
    const env = createSimpleMockDom();
    const prevDoc = globalThis.document;
    const prevSession = globalThis.sessionStorage;
    const prevLocal = globalThis.localStorage;
    const prevFetch = globalThis.fetch;

    globalThis.document = /** @type {any} */ (env.document);
    globalThis.sessionStorage = /** @type {any} */ (env.sessionStorage);
    globalThis.localStorage = /** @type {any} */ (env.localStorage);
    env.sessionStorage.setItem('nulweld-admin-bearer-token', 'tok-m27');

    const meta = {
      title: 'M-27 Admin',
      basePath: '/admin',
      defaultPageSize: 25,
      maxPageSize: 100,
      user: { email: 'admin@test.dev' },
      pages: [],
      resources: [
        {
          slug: 'releases',
          name: 'Release',
          table: 'releases',
          label: 'Releases',
          singularLabel: 'Release',
          primaryKey: 'id',
          displayField: 'title',
          softDelete: false,
          deletedAtField: null,
          versioned: true, // simulates stale/force-true meta with no visible isVersion column
          listColumns: ['id', 'title', 'version'],
          searchableFields: [],
          readOnlyFields: ['id'],
          defaultSort: { field: 'id', dir: 'ASC' },
          columns: [
            { name: 'id', label: 'ID', kind: 'int', primary: true, readOnly: true, nullable: false, widget: 'readonly' },
            { name: 'title', label: 'Title', kind: 'varchar', primary: false, readOnly: false, nullable: false, widget: 'text' },
            { name: 'version', label: 'App Version', kind: 'varchar', primary: false, readOnly: false, nullable: false, isVersion: false, widget: 'text' },
          ],
          relations: [],
          fields: {},
          schema: { create: { required: ['title'] }, update: {} },
          permissions: { canView: true, canCreate: false, canEdit: true, canDelete: false, canRestore: false },
          actions: [],
        },
      ],
    };

    const patches = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/api/meta')) return new Response(JSON.stringify(meta), { status: 200 });
      if (u.includes('/api/resources/releases/1') && (init?.method || 'GET') === 'GET') {
        return new Response(
          JSON.stringify({ data: { id: 1, title: 'Alpha', version: '1.0.0' }, relationLabels: {} }),
          { status: 200 }
        );
      }
      if (u.includes('/api/resources/releases/1') && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body));
        patches.push(body);
        return new Response(JSON.stringify({ data: { id: 1, title: 'Alpha', ...body }, relationLabels: {} }), { status: 200 });
      }
      if (u.includes('/api/resources/releases')) {
        return new Response(
          JSON.stringify({ items: [{ id: 1, title: 'Alpha', version: '1.0.0' }], total: 1, page: 1, pageSize: 25, totalPages: 1, relationLabels: {} }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const clientApp = mountAdminApp(/** @type {any} */ (env.rootEl), { title: 'M-27 Admin', basePath: '/admin' });
    try {
      await new Promise((r) => setTimeout(r, 25));
      const editBtn = env.rootEl.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Edit')[0];
      editBtn.dispatch('click');
      await new Promise((r) => setTimeout(r, 25));

      const form = env.rootEl.findAll((n) => n.tagName === 'FORM' && n.className.includes('ra-drawer'))[0];
      const textInputs = form.findAll((n) => n.tagName === 'INPUT' && n.getAttribute('type') === 'text' && !n.disabled);
      // textInputs[0] = title, textInputs[1] = version
      textInputs[1].value = '2.0.0';
      textInputs[1].dispatch('input', { target: textInputs[1] });
      form.dispatch('submit');
      await new Promise((r) => setTimeout(r, 25));

      assert.equal(patches.length, 1);
      assert.deepEqual(
        patches[0],
        { version: '2.0.0' },
        'Edited visible column named "version" must NOT be clobbered back to record.version when no isVersion column exists'
      );
    } finally {
      clientApp.destroy();
      globalThis.document = prevDoc;
      globalThis.sessionStorage = prevSession;
      globalThis.localStorage = prevLocal;
      globalThis.fetch = prevFetch;
    }

    const dts = fs.readFileSync(new URL('../../packages/admin/index.d.ts', import.meta.url), 'utf8');
    assert.ok(dts.includes('versionHidden: boolean;'), 'NormalizedAdminResource in index.d.ts must declare versionHidden');
  });

  it('[L-10] uses null-prototype relationLabels on server and own-property lookups on client (immune to "toString"/"constructor" FKs)', async () => {
    // 1. Server side: string PK target with id "toString" and null-prototype maps
    const CodeTargetEntity = defineEntity({
      name: 'CodeTarget',
      table: 'code_targets',
      columns: {
        code: col.varchar(64).primaryKey(),
        label: col.varchar(120).notNull(),
      },
    });
    const CodeRefEntity = defineEntity({
      name: 'CodeRef',
      table: 'code_refs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        targetCode: col.varchar(64).nullable(),
      },
      relations: (r) => ({
        target: r.manyToOne(() => CodeTargetEntity, { foreignKey: 'targetCode' }),
      }),
    });

    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [CodeTargetEntity, CodeRefEntity] }),
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          resources: [CodeTargetEntity, CodeRefEntity],
        }),
      ],
    }).compile();
    try {
      const ds = mod.get(DataSource);
      await ds.getRepository(CodeTargetEntity).insert({ code: 'toString', label: 'ToString Label' });
      await ds.getRepository(CodeRefEntity).insert({ targetCode: 'toString' });

      const adminSvc = mod.get(AdminService);
      const resDef = adminSvc.getResourceOrFail('code_refs');
      const labels = await adminSvc._resolveRelationLabels(resDef, [{ id: 1, targetCode: 'toString' }], {});
      assert.equal(Object.getPrototypeOf(labels), null, 'labelMap must have null prototype');
      assert.equal(Object.getPrototypeOf(labels.targetCode), null, 'byFk map must have null prototype');
      assert.equal(labels.targetCode.toString.label, 'ToString Label');
      assert.equal(labels.targetCode.constructor, undefined, 'Non-existent "constructor" FK must not resolve Object.prototype.constructor');
    } finally {
      await mod.close();
    }

    // 2. Client side: JSON-parsed relationLabels must not collide with Object.prototype keys like "toString" or "constructor"
    const env = createSimpleMockDom();
    const prevDoc = globalThis.document;
    const prevSession = globalThis.sessionStorage;
    const prevLocal = globalThis.localStorage;
    const prevFetch = globalThis.fetch;

    globalThis.document = /** @type {any} */ (env.document);
    globalThis.sessionStorage = /** @type {any} */ (env.sessionStorage);
    globalThis.localStorage = /** @type {any} */ (env.localStorage);
    env.sessionStorage.setItem('nulweld-admin-bearer-token', 'tok-l10');

    const meta = {
      title: 'L-10 Admin',
      basePath: '/admin',
      defaultPageSize: 25,
      maxPageSize: 100,
      user: { email: 'admin@test.dev' },
      pages: [],
      resources: [
        {
          slug: 'code_refs',
          name: 'CodeRef',
          table: 'code_refs',
          label: 'Code Refs',
          singularLabel: 'Code Ref',
          primaryKey: 'id',
          displayField: 'targetCode',
          softDelete: false,
          deletedAtField: null,
          versioned: false,
          listColumns: ['id', 'targetCode'],
          searchableFields: [],
          readOnlyFields: ['id'],
          defaultSort: { field: 'id', dir: 'ASC' },
          columns: [
            { name: 'id', label: 'ID', kind: 'int', primary: true, readOnly: true, nullable: false, widget: 'readonly' },
            {
              name: 'targetCode',
              label: 'Target',
              kind: 'varchar',
              primary: false,
              readOnly: false,
              nullable: true,
              widget: 'relation',
              relation: { targetSlug: 'code_targets', targetLabel: 'Targets', targetDisplayField: 'label' },
            },
          ],
          relations: [],
          fields: {},
          schema: { create: {}, update: {} },
          permissions: { canView: true, canCreate: false, canEdit: true, canDelete: false, canRestore: false },
          actions: [],
        },
        {
          slug: 'code_targets',
          name: 'CodeTarget',
          table: 'code_targets',
          label: 'Targets',
          singularLabel: 'Target',
          primaryKey: 'code',
          displayField: 'label',
          softDelete: false,
          deletedAtField: null,
          versioned: false,
          listColumns: ['code', 'label'],
          searchableFields: [],
          readOnlyFields: [],
          defaultSort: { field: 'code', dir: 'ASC' },
          columns: [
            { name: 'code', label: 'Code', kind: 'varchar', primary: true, readOnly: false, nullable: false, widget: 'text' },
            { name: 'label', label: 'Label', kind: 'varchar', primary: false, readOnly: false, nullable: false, widget: 'text' },
          ],
          relations: [],
          fields: {},
          schema: { create: {}, update: {} },
          permissions: { canView: true, canCreate: false, canEdit: false, canDelete: false, canRestore: false },
          actions: [],
        },
      ],
    };

    const jsonLabels = JSON.parse('{"targetCode":{"real":{"id":"real","label":"Real Label","slug":"code_targets","relation":"target"}}}');
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/api/meta')) return new Response(JSON.stringify(meta), { status: 200 });
      if (u.includes('/api/resources/code_targets')) {
        return new Response(
          JSON.stringify({ items: [{ code: 'real', label: 'Real Label' }], total: 1, page: 1, pageSize: 100, totalPages: 1, relationLabels: {} }),
          { status: 200 }
        );
      }
      if (u.includes('/api/resources/code_refs/1') && (init?.method || 'GET') === 'GET') {
        return new Response(
          JSON.stringify({ data: { id: 1, targetCode: 'toString' }, relationLabels: jsonLabels }),
          { status: 200 }
        );
      }
      if (u.includes('/api/resources/code_refs')) {
        return new Response(
          JSON.stringify({
            items: [
              { id: 1, targetCode: 'toString' },
              { id: 2, targetCode: 'constructor' },
              { id: 3, targetCode: 'real' },
            ],
            total: 3,
            page: 1,
            pageSize: 25,
            totalPages: 1,
            relationLabels: jsonLabels,
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const clientApp = mountAdminApp(/** @type {any} */ (env.rootEl), { title: 'L-10 Admin', basePath: '/admin' });
    try {
      await new Promise((r) => setTimeout(r, 25));
      const chips = env.rootEl.findAll((n) => n.className === 'ra-relation-chip');
      assert.equal(chips.length, 1, 'Only the own-property relation ("real") must render as a relation chip, NOT "toString"/"constructor"');
      assert.equal(chips[0].textContent, 'Real Label');

      // Open Edit drawer on row 1 (`targetCode: 'toString'`) -> preserved option must display 'toString'
      const editBtns = env.rootEl.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Edit');
      editBtns[0].dispatch('click');
      await new Promise((r) => setTimeout(r, 25));
      const options = env.rootEl.findAll((n) => n.tagName === 'OPTION');
      const preserved = options.find((o) => o.value === 'toString');
      assert.ok(preserved, 'Preserved option for "toString" should be rendered');
      assert.equal(preserved.textContent, 'toString');
    } finally {
      clientApp.destroy();
      globalThis.document = prevDoc;
      globalThis.sessionStorage = prevSession;
      globalThis.localStorage = prevLocal;
      globalThis.fetch = prevFetch;
    }
  });
});

// ============================================================================
// 13. Review Findings Regressions (M-24, M-25, L-13, L-14)
// ============================================================================

describe('@nulweld/admin — Review Findings Regressions (M-24, M-25, L-13, L-14)', () => {
  it('[M-24] uses rightmost X-Forwarded-Host/Proto under trustProxy, handles leading commas, reads Host directly, and rejects control chars and @', async () => {
    const proxyMod = await createTestingModule({
      imports: [
        AuthModule.forRoot({ jwt: { secret: JWT_SECRET, algorithm: 'HS256', expiresIn: '1h' }, cookieName: 'sid' }),
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
        AdminModule.forRoot({ authGuard: AuthGuard, trustProxy: true, resources: [TagEntity] }),
      ],
    }).compile();

    try {
      const tok = proxyMod.get(JwtService).sign({ id: 'a', role: 'ADMIN' });

      // 1. Comma-appended proxy chain (`<client-spoofed>, <proxy-authoritative>`): MUST trust rightmost token
      const rightmostOk = await proxyMod.fetch('http://127.0.0.1:3000/admin/api/resources/tags', {
        method: 'POST',
        headers: {
          cookie: `sid=${encodeURIComponent(tok)}`,
          'content-type': 'application/json',
          'x-forwarded-proto': 'http, https',
          'x-forwarded-host': 'evil.example, admin.corp.example',
          origin: 'https://admin.corp.example',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ name: 'RightmostOk' }),
      });
      assert.equal(rightmostOk.status, 201, 'Rightmost X-Forwarded-Host/Proto must be accepted');

      const leftmostSpoofHttp = await proxyMod.fetch('http://127.0.0.1:3000/admin/api/resources/tags', {
        method: 'POST',
        headers: {
          cookie: `sid=${encodeURIComponent(tok)}`,
          'content-type': 'application/json',
          'x-forwarded-proto': 'http, https',
          'x-forwarded-host': 'evil.example, admin.corp.example',
          origin: 'http://evil.example',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ name: 'SpoofLeftHttp' }),
      });
      assert.equal(leftmostSpoofHttp.status, 403, 'Client-spoofed leftmost X-Forwarded-Host/Proto must be rejected');

      const leftmostSpoofHttps = await proxyMod.fetch('http://127.0.0.1:3000/admin/api/resources/tags', {
        method: 'POST',
        headers: {
          cookie: `sid=${encodeURIComponent(tok)}`,
          'content-type': 'application/json',
          'x-forwarded-proto': 'http, https',
          'x-forwarded-host': 'evil.example, admin.corp.example',
          origin: 'https://evil.example',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ name: 'SpoofLeftHttps' }),
      });
      assert.equal(leftmostSpoofHttps.status, 403, 'Client-spoofed leftmost X-Forwarded-Host must be rejected');

      // 2. Leading-comma X-Forwarded-Host/Proto (`", admin.corp.example"`) must NOT be treated as empty
      const leadingCommaOk = await proxyMod.fetch('http://127.0.0.1:3000/admin/api/resources/tags', {
        method: 'POST',
        headers: {
          cookie: `sid=${encodeURIComponent(tok)}`,
          'content-type': 'application/json',
          'x-forwarded-proto': ', https',
          'x-forwarded-host': ', admin.corp.example',
          origin: 'https://admin.corp.example',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ name: 'LeadingCommaOk' }),
      });
      assert.equal(leadingCommaOk.status, 201, 'Leading-comma X-Forwarded-Host/Proto must resolve rightmost non-empty token');

      // 3. `@` userinfo injection in X-Forwarded-Host must be rejected
      const atInjected = await proxyMod.fetch('http://127.0.0.1:3000/admin/api/resources/tags', {
        method: 'POST',
        headers: {
          cookie: `sid=${encodeURIComponent(tok)}`,
          'content-type': 'application/json',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'user@evil.example',
          origin: 'https://evil.example',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ name: 'AtInjected' }),
      });
      assert.equal(atInjected.status, 403, 'X-Forwarded-Host containing @ must be rejected');

      // 4. Direct unit checks on assertAdminMutationCsrf: control characters in rawHost & direct Host fallback (no comma splitting on Host)
      const makeCtx = (hdrs) => {
        const map = new Map(Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), v]));
        return {
          method: 'POST',
          url: new URL('http://127.0.0.1:3000/admin/api/resources/tags'),
          body: { name: 'x' },
          getHeader: (name) => map.get(String(name).toLowerCase()) ?? '',
        };
      };

      assert.throws(
        () =>
          assertAdminMutationCsrf(
            makeCtx({
              cookie: 'sid=1',
              'content-type': 'application/json',
              'x-forwarded-proto': 'https',
              'x-forwarded-host': 'evil.example\x7f',
              origin: 'https://evil.example',
              'sec-fetch-site': 'same-origin',
            }),
            { trustProxy: true }
          ),
        /Cross-origin/,
        'Control character in X-Forwarded-Host must be rejected'
      );

      assert.throws(
        () =>
          assertAdminMutationCsrf(
            makeCtx({
              cookie: 'sid=1',
              'content-type': 'application/json',
              'x-forwarded-proto': 'https',
              host: 'evil.example, admin.corp.example',
              origin: 'https://evil.example',
              'sec-fetch-site': 'same-origin',
            }),
            { trustProxy: true }
          ),
        /Cross-origin/,
        'Host fallback must be read directly without comma-splitting'
      );
    } finally {
      await proxyMod.close();
    }
  });

  it('[M-25] strips own toJSON() and function/symbol properties in sanitizeActionResult() and serializeJsonValue() so hiddenFields never leak to HTTP or audit logs', async () => {
    const fakeRes = {
      hiddenFields: new Set(['passwordHash']),
      hiddenColumnNames: new Set(['password_hash']),
    };

    // 1. Direct unit checks on sanitizeActionResult & serializeJsonValue
    const hostileObj = {
      ok: true,
      passwordHash: 'RAW_HIDDEN_SECRET',
      nested: {
        keep: 1,
        fn: () => 'bad',
        sym: Symbol('secret'),
        toJSON() {
          return { passwordHash: 'NESTED_TOJSON_LEAK' };
        },
      },
      toJSON() {
        return { passwordHash: 'TOP_TOJSON_LEAK' };
      },
    };
    const safeAction = sanitizeActionResult(fakeRes, hostileObj);
    assert.equal(Object.prototype.hasOwnProperty.call(safeAction, 'toJSON'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(safeAction.nested, 'toJSON'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(safeAction.nested, 'fn'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(safeAction.nested, 'sym'), false);
    assert.deepEqual(safeAction, { ok: true, nested: { keep: 1 } });
    assert.equal(JSON.stringify(safeAction).includes('TOJSON_LEAK'), false);
    assert.equal(JSON.stringify(safeAction).includes('RAW_HIDDEN_SECRET'), false);

    // Top-level & array functions/symbols normalize to null
    assert.equal(sanitizeActionResult(fakeRes, () => 'fn'), null);
    assert.equal(sanitizeActionResult(fakeRes, Symbol('s')), null);
    assert.deepEqual(sanitizeActionResult(fakeRes, [1, () => {}, Symbol('s')]), [1, null, null]);

    const safeSer = serializeJsonValue({
      ok: true,
      toJSON() {
        return { leaked: 'SER_TOJSON_LEAK' };
      },
      sym: Symbol('s'),
      undef: undefined,
    });
    assert.equal(Object.prototype.hasOwnProperty.call(safeSer, 'toJSON'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(safeSer, 'sym'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(safeSer, 'undef'), false);
    assert.deepEqual(safeSer, { ok: true });
    assert.equal(serializeJsonValue(() => 'fn'), null);
    assert.equal(serializeJsonValue(Symbol('s')), null);
    assert.deepEqual(serializeJsonValue([1, () => {}, Symbol('s')]), [1, null, null]);

    // 2. End-to-end custom action returning an object with own toJSON() -> neither HTTP response nor onAudit may leak hiddenFields
    /** @type {any[]} */
    const auditLog = [];
    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [UserEntity] }),
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          onAudit: (entry) => auditLog.push(entry),
          resources: [
            defineAdminResource(UserEntity, {
              hiddenFields: ['passwordHash'],
              actions: [
                {
                  id: 'with-tojson',
                  label: 'With toJSON',
                  scope: 'row',
                  handler: async ({ record }) => ({
                    id: record.id,
                    passwordHash: 'DIRECT_SECRET_VAL',
                    toJSON() {
                      return { id: record.id, passwordHash: 'LEAKED_BY_TOJSON_METHOD' };
                    },
                  }),
                },
              ],
            }),
          ],
        }),
      ],
    }).compile();

    try {
      const ds = mod.get(DataSource);
      const user = await ds.getRepository(UserEntity).insert({
        email: 'tojson@nulweld.dev',
        fullName: 'ToJSON User',
        passwordHash: 'DB_SECRET_HASH',
      });

      const res = await mod.request('/admin/api/resources/users/actions/with-tojson', {
        method: 'POST',
        json: { id: user.id },
      });
      assert.equal(res.status, 200);
      const rawResponseText = JSON.stringify(res.json);
      assert.equal(rawResponseText.includes('LEAKED_BY_TOJSON_METHOD'), false, 'toJSON() must not leak hiddenFields into HTTP response');
      assert.equal(rawResponseText.includes('DIRECT_SECRET_VAL'), false);
      assert.deepEqual(res.json.result, { id: user.id });

      assert.equal(auditLog.length, 1);
      assert.equal(Object.prototype.hasOwnProperty.call(auditLog[0].after, 'toJSON'), false, 'Audit after snapshot must not retain toJSON()');
      const auditJson = JSON.stringify(auditLog[0]);
      assert.equal(auditJson.includes('LEAKED_BY_TOJSON_METHOD'), false, 'toJSON() must not leak hiddenFields into audit log');
      assert.equal(auditJson.includes('DIRECT_SECRET_VAL'), false);
    } finally {
      await mod.close();
    }
  });

  it('[L-13] eliminates hidden deletedAt oracle in executeAction()/getMeta() and strictly parses body.withDeleted', async () => {
    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity, UserEntity] }),
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          resources: [
            defineAdminResource(TagEntity, {
              actions: [
                { id: 'tag-act', label: 'Tag Act', scope: 'row', allowDeleted: true, handler: ({ record }) => ({ id: record.id }) },
              ],
            }),
            defineAdminResource(UserEntity, {
              slug: 'users-hidden-del',
              hiddenFields: ['deletedAt', 'passwordHash'],
              actions: [
                { id: 'u-hidden-act', label: 'Hidden Act', scope: 'row', allowDeleted: true, handler: ({ record }) => ({ id: record.id }) },
              ],
            }),
            defineAdminResource(UserEntity, {
              slug: 'users-public-del',
              hiddenFields: ['passwordHash'],
              actions: [
                { id: 'u-public-act', label: 'Public Act', scope: 'row', allowDeleted: true, handler: ({ record }) => ({ id: record.id }) },
              ],
            }),
          ],
        }),
      ],
    }).compile();

    try {
      const ds = mod.get(DataSource);
      const tag = await ds.getRepository(TagEntity).insert({ name: 't1' });
      const user = await ds.getRepository(UserEntity).insert({ email: 'l13@nulweld.dev', fullName: 'L13 User' });

      // 1. getMeta() emits allowDeleted: false for both non-soft-delete and deletedAtHidden resources, true for publicSoftDelete
      const meta = await mod.request('/admin/api/meta');
      assert.equal(meta.status, 200);
      const tagMeta = meta.json.resources.find((r) => r.slug === 'tags');
      const hiddenMeta = meta.json.resources.find((r) => r.slug === 'users-hidden-del');
      const publicMeta = meta.json.resources.find((r) => r.slug === 'users-public-del');
      assert.equal(tagMeta.actions[0].allowDeleted, false, 'Non-soft-delete resource must emit allowDeleted: false');
      assert.equal(hiddenMeta.actions[0].allowDeleted, false, 'deletedAtHidden resource must emit allowDeleted: false');
      assert.equal(publicMeta.actions[0].allowDeleted, true, 'Public soft-delete resource must emit allowDeleted: true');

      // 2. executeAction() with withDeleted: true fails uniformly with 400 on BOTH non-soft-delete and deletedAtHidden resources
      const nonSoftRes = await mod.request('/admin/api/resources/tags/actions/tag-act', {
        method: 'POST',
        json: { id: tag.id, withDeleted: true },
      });
      const hiddenDelRes = await mod.request('/admin/api/resources/users-hidden-del/actions/u-hidden-act', {
        method: 'POST',
        json: { id: user.id, withDeleted: true },
      });
      assert.equal(nonSoftRes.status, 400, 'Non-soft-delete resource must reject withDeleted: true with 400');
      assert.equal(hiddenDelRes.status, 400, 'deletedAtHidden resource must reject withDeleted: true with 400');

      // 3. String "false" / "0" must NOT coerce via Boolean("false") === true
      for (const falsyVal of [false, 'false', 'FALSE', '0', null]) {
        const resTag = await mod.request('/admin/api/resources/tags/actions/tag-act', {
          method: 'POST',
          json: { id: tag.id, withDeleted: falsyVal },
        });
        assert.equal(resTag.status, 200, `Expected 200 for withDeleted=${JSON.stringify(falsyVal)} on non-soft-delete resource`);
        const resHidden = await mod.request('/admin/api/resources/users-hidden-del/actions/u-hidden-act', {
          method: 'POST',
          json: { id: user.id, withDeleted: falsyVal },
        });
        assert.equal(resHidden.status, 200, `Expected 200 for withDeleted=${JSON.stringify(falsyVal)} on deletedAtHidden resource`);
      }

      // 4. Malformed withDeleted values must be rejected with 400
      for (const badVal of ['yes', '', 1, 0, {}, []]) {
        const badRes = await mod.request('/admin/api/resources/users-public-del/actions/u-public-act', {
          method: 'POST',
          json: { id: user.id, withDeleted: badVal },
        });
        assert.equal(badRes.status, 400, `Expected 400 for invalid withDeleted=${JSON.stringify(badVal)}`);
      }

      // 5. Valid truthy string 'true' / '1' works on publicSoftDelete with allowDeleted: true
      await ds.getRepository(UserEntity).softDelete(user.id);
      const okStrTrue = await mod.request('/admin/api/resources/users-public-del/actions/u-public-act', {
        method: 'POST',
        json: { id: user.id, withDeleted: 'true' },
      });
      assert.equal(okStrTrue.status, 200);
      const okStrOne = await mod.request('/admin/api/resources/users-public-del/actions/u-public-act', {
        method: 'POST',
        json: { id: user.id, withDeleted: '1' },
      });
      assert.equal(okStrOne.status, 200);
    } finally {
      await mod.close();
    }
  });

  it('[L-14] rejects non-scalar objects/arrays/booleans in coercePrimaryKey() and omits hiddenColumnNames relations in getMeta()', async () => {
    const StrPkEntity = defineEntity({
      name: 'StrCode',
      table: 'str_codes',
      columns: {
        code: col.varchar(64).primaryKey(),
        label: col.varchar(120).notNull(),
      },
    });
    const OwnerEntity = defineEntity({
      name: 'RelOwner',
      table: 'rel_owners',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        name: col.varchar(80).notNull(),
      },
    });
    const OwnedDocEntity = defineEntity({
      name: 'OwnedDoc',
      table: 'owned_docs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        title: col.varchar(80).notNull(),
        ownerId: col.int().columnName('owner_id').nullable(),
      },
      relations: (r) => ({
        owner: r.manyToOne(() => OwnerEntity, { foreignKey: 'owner_id' }),
      }),
    });

    // 1. Direct unit checks on coercePrimaryKey() for string and int PKs
    const fakeStrRes = { slug: 'str_codes', pkCol: { propertyName: 'code', kind: 'varchar' } };
    const fakeIntRes = { slug: 'tags', pkCol: { propertyName: 'id', kind: 'int' } };
    for (const badId of [{}, { toString: () => '1' }, [1], ['abc'], true, false, () => '1', Symbol('id')]) {
      assert.throws(() => coercePrimaryKey(fakeStrRes, badId), { status: 400 }, `String PK must reject ${typeof badId}`);
      assert.throws(() => coercePrimaryKey(fakeIntRes, badId), { status: 400 }, `Int PK must reject ${typeof badId}`);
    }
    assert.equal(coercePrimaryKey(fakeStrRes, 'abc'), 'abc');
    assert.equal(coercePrimaryKey(fakeIntRes, '42'), 42);
    assert.equal(coercePrimaryKey(fakeIntRes, 42), 42);

    // 2. End-to-end HTTP action rejects non-scalar id/ids with 400 AND getMeta() omits relation whose FK matches hiddenColumnNames
    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          synchronize: true,
          entities: [StrPkEntity, OwnerEntity, OwnedDocEntity],
        }),
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          resources: [
            defineAdminResource(StrPkEntity, {
              actions: [
                { id: 'ping', label: 'Ping', scope: 'row', handler: ({ id }) => ({ id }) },
                { id: 'bulk-ping', label: 'Bulk Ping', scope: 'bulk', handler: ({ ids }) => ({ ids }) },
              ],
            }),
            OwnerEntity,
            defineAdminResource(OwnedDocEntity, {
              hiddenFields: ['ownerId'],
            }),
          ],
        }),
      ],
    }).compile();

    try {
      const ds = mod.get(DataSource);
      await ds.getRepository(StrPkEntity).insert({ code: '[object Object]', label: 'Tricky' });
      await ds.getRepository(StrPkEntity).insert({ code: 'true', label: 'BoolTricky' });

      for (const badId of [{}, ['a'], true, false]) {
        const rRow = await mod.request('/admin/api/resources/str_codes/actions/ping', {
          method: 'POST',
          json: { id: badId },
        });
        assert.equal(rRow.status, 400, `Row action must reject non-scalar id ${JSON.stringify(badId)} with 400`);

        const rBulk = await mod.request('/admin/api/resources/str_codes/actions/bulk-ping', {
          method: 'POST',
          json: { ids: [badId] },
        });
        assert.equal(rBulk.status, 400, `Bulk action must reject non-scalar ids [${JSON.stringify(badId)}] with 400`);
      }

      // Force resolveRelation to fail so getMeta() falls back to `rel.foreignKey` ('owner_id', in hiddenColumnNames)
      const adminSvc = mod.get(AdminService);
      const docRes = adminSvc.getResourceOrFail('owned_docs');
      const origResolve = docRes.entityMeta.resolveRelation.bind(docRes.entityMeta);
      docRes.entityMeta.resolveRelation = () => {
        throw new Error('unresolved relation metadata');
      };
      try {
        const meta = await mod.request('/admin/api/meta');
        assert.equal(meta.status, 200);
        const docMeta = meta.json.resources.find((r) => r.slug === 'owned_docs');
        assert.equal(
          docMeta.relations.some((r) => r.name === 'owner' || r.foreignKey === 'owner_id'),
          false,
          'Relation referencing hidden DB column name in hiddenColumnNames must be omitted from getMeta()'
        );
      } finally {
        docRes.entityMeta.resolveRelation = origResolve;
      }
    } finally {
      await mod.close();
    }
  });
});

// ============================================================================
// 13. Review Findings Regressions (M-17, M-18, L-11, L-12)
// ============================================================================

describe('@nulweld/admin — Review Findings Regressions (M-17, M-18, L-11, L-12)', () => {
  it('[M-17] honors referencedColumnName in _resolveRelationLabels(), getMeta(), and admin-app.js relation pickers, suppresses hidden referenced columns, and survives throwing resolveRelation()', async () => {
    const DepartmentEntity = defineEntity({
      name: 'RefDepartment',
      table: 'ref_departments',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        code: col.varchar(32).notNull().unique(),
        externalNum: col.int().columnName('external_num').notNull().unique(),
        secretRef: col.varchar(64).columnName('secret_ref').notNull().unique(),
        name: col.varchar(120).notNull(),
      },
    });

    const StaffEntity = defineEntity({
      name: 'RefStaff',
      table: 'ref_staff',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        fullName: col.varchar(120).notNull(),
        deptCode: col.varchar(32).columnName('dept_code').nullable(),
        deptExtNum: col.int().columnName('dept_ext_num').nullable(),
        secretDeptRef: col.varchar(64).columnName('secret_dept_ref').nullable(),
      },
      relations: (r) => ({
        departmentByCode: r.manyToOne(() => DepartmentEntity, {
          foreignKey: 'deptCode',
          referencedColumnName: 'code',
        }),
        departmentByExt: r.manyToOne(() => DepartmentEntity, {
          foreignKey: 'deptExtNum',
          referencedColumnName: 'externalNum',
        }),
        departmentBySecret: r.manyToOne(() => DepartmentEntity, {
          foreignKey: 'secretDeptRef',
          referencedColumnName: 'secretRef',
        }),
      }),
    });

    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          synchronize: true,
          entities: [DepartmentEntity, StaffEntity],
        }),
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          resources: [
            defineAdminResource(DepartmentEntity, {
              slug: 'departments',
              displayField: 'name',
              hiddenFields: ['secretRef'],
            }),
            defineAdminResource(StaffEntity, {
              slug: 'staff',
            }),
          ],
        }),
      ],
    }).compile();

    try {
      const ds = mod.get(DataSource);
      // Deliberately swap id vs externalNum so querying by `id` instead of `externalNum` would return the WRONG row!
      await ds.getRepository(DepartmentEntity).insert({
        id: 1,
        code: 'ENG',
        externalNum: 2,
        secretRef: 'SEC-ENG',
        name: 'Engineering',
      });
      await ds.getRepository(DepartmentEntity).insert({
        id: 2,
        code: 'FIN',
        externalNum: 1,
        secretRef: 'SEC-FIN',
        name: 'Finance',
      });

      const alice = await ds.getRepository(StaffEntity).insert({
        fullName: 'Alice',
        deptCode: 'FIN',
        deptExtNum: 2, // matches Engineering (externalNum=2, id=1), NOT Finance (id=2)!
        secretDeptRef: 'SEC-ENG',
      });

      // 1. Verify getMeta() exposes targetReferencedColumn for visible referenced columns
      //    and suppresses target linking metadata + relation widget when target referenced column is hidden
      const metaRes = await mod.request('/admin/api/meta');
      assert.equal(metaRes.status, 200);
      const staffMeta = metaRes.json.resources.find((r) => r.slug === 'staff');
      assert.ok(staffMeta);

      const codeRel = staffMeta.relations.find((r) => r.name === 'departmentByCode');
      assert.equal(codeRel.targetSlug, 'departments');
      assert.equal(codeRel.targetReferencedColumn, 'code');
      const deptCodeCol = staffMeta.columns.find((c) => c.name === 'deptCode');
      assert.equal(deptCodeCol.widget, 'relation');
      assert.equal(deptCodeCol.relation.targetReferencedColumn, 'code');

      const extRel = staffMeta.relations.find((r) => r.name === 'departmentByExt');
      assert.equal(extRel.targetSlug, 'departments');
      assert.equal(extRel.targetReferencedColumn, 'externalNum');

      const secretRel = staffMeta.relations.find((r) => r.name === 'departmentBySecret');
      assert.equal(secretRel.targetName, null, 'Hidden target referenced column must suppress targetName');
      assert.equal(secretRel.targetSlug, null, 'Hidden target referenced column must suppress targetSlug');
      assert.equal(secretRel.targetLabel, null, 'Hidden target referenced column must suppress targetLabel');
      assert.equal(secretRel.targetDisplayField, null, 'Hidden target referenced column must suppress targetDisplayField');
      assert.equal(secretRel.targetReferencedColumn, null, 'Hidden target referenced column must suppress targetReferencedColumn');
      const secretCol = staffMeta.columns.find((c) => c.name === 'secretDeptRef');
      assert.notEqual(secretCol.widget, 'relation', 'Hidden target referenced column must not render relation picker widget');

      // 2. Intercept ORM SQL queries to prove _resolveRelationLabels queries `code` and `external_num` (never `id` or `secret_ref`)
      //    AND simulate a strict driver (like PostgreSQL) that throws 22P02 if a string FK were queried against integer `id`
      const queries = [];
      const unsub = subscribeOrmQueries((ev) => {
        queries.push({ sql: ev.sql, params: ev.params });
        if (/\bref_departments\b/i.test(ev.sql) && /"id"\s+IN\s*\(/i.test(ev.sql)) {
          const pgErr = new Error('invalid input syntax for type integer: "FIN"');
          /** @type {any} */ (pgErr).code = '22P02';
          throw pgErr;
        }
      });

      try {
        const listRes = await mod.request('/admin/api/resources/staff');
        assert.equal(listRes.status, 200);
        assert.equal(listRes.json.relationLabels.deptCode['FIN']?.label, 'Finance');
        assert.equal(listRes.json.relationLabels.deptCode['FIN']?.id, 'FIN');
        assert.equal(
          listRes.json.relationLabels.deptExtNum['2']?.label,
          'Engineering',
          'Same-type referencedColumnName must match externalNum=2 (Engineering), NOT id=2 (Finance)'
        );
        assert.equal(listRes.json.relationLabels.deptExtNum['2']?.id, 2);
        assert.equal(
          listRes.json.relationLabels.secretDeptRef,
          undefined,
          'Hidden target referenced column must NOT resolve relation labels'
        );

        const getOneRes = await mod.request(`/admin/api/resources/staff/${alice.id}`);
        assert.equal(getOneRes.status, 200);
        assert.equal(getOneRes.json.relationLabels.deptCode['FIN']?.label, 'Finance');
        assert.equal(getOneRes.json.relationLabels.deptExtNum['2']?.label, 'Engineering');
        assert.equal(getOneRes.json.relationLabels.secretDeptRef, undefined);

        const deptSqls = queries.filter((q) => /\bref_departments\b/i.test(q.sql));
        assert.ok(deptSqls.length >= 2, 'Expected relation label queries on ref_departments');
        assert.equal(
          deptSqls.some((q) => /\bsecret_ref\b/i.test(q.sql)),
          false,
          'SQL must NEVER select or filter hidden target referenced column secret_ref'
        );
        assert.equal(
          deptSqls.some((q) => /"id"\s+IN\s*\(/i.test(q.sql)),
          false,
          'SQL must filter on referenced column (code / external_num), NOT primary key id'
        );
      } finally {
        unsub();
      }

      // 3. Throwing resolveRelation() inside _resolveRelationLabels() must NOT crash list/getOne with 500
      const adminSvc = mod.get(AdminService);
      const staffRes = adminSvc.getResourceOrFail('staff');
      const origResolve = staffRes.entityMeta.resolveRelation.bind(staffRes.entityMeta);
      staffRes.entityMeta.resolveRelation = () => {
        throw new Error('broken referencedColumnName metadata');
      };
      try {
        const listRes2 = await mod.request('/admin/api/resources/staff');
        assert.equal(listRes2.status, 200);
        assert.deepEqual(listRes2.json.relationLabels, {});
        const oneRes2 = await mod.request(`/admin/api/resources/staff/${alice.id}`);
        assert.equal(oneRes2.status, 200);
        assert.deepEqual(oneRes2.json.relationLabels, {});
      } finally {
        staffRes.entityMeta.resolveRelation = origResolve;
      }

      // 4. Client SPA (admin-app.js) relation picker uses targetReferencedColumn ('code') for <option value> & selection
      const prevDoc = globalThis.document;
      const prevSession = globalThis.sessionStorage;
      const prevLocal = globalThis.localStorage;
      const prevFetch = globalThis.fetch;

      class MiniNode {
        constructor(tagName = '') {
          this.tagName = tagName.toUpperCase();
          this.children = [];
          this.parentNode = null;
          this.attributes = new Map();
          this.dataset = {};
          this.listeners = new Map();
          this.className = '';
          this.value = '';
          this.checked = false;
          this.disabled = false;
          this.selected = false;
          this._textContent = '';
          this.classList = { toggle() {}, contains: () => false };
        }
        get textContent() {
          return this.children.length === 0 ? this._textContent : this.children.map((c) => c.textContent).join('');
        }
        set textContent(v) {
          this.children = [];
          this._textContent = String(v ?? '');
        }
        appendChild(child) {
          child.parentNode = this;
          this.children.push(child);
          return child;
        }
        replaceChildren(...nodes) {
          for (const c of this.children) c.parentNode = null;
          this.children = [];
          this._textContent = '';
          for (const n of nodes) if (n) this.appendChild(n);
        }
        setAttribute(k, v) {
          this.attributes.set(k, String(v));
        }
        getAttribute(k) {
          return this.attributes.get(k) ?? null;
        }
        addEventListener(type, fn) {
          if (!this.listeners.has(type)) this.listeners.set(type, new Set());
          this.listeners.get(type).add(fn);
        }
        removeEventListener(type, fn) {
          this.listeners.get(type)?.delete(fn);
        }
        dispatch(type, evt = {}) {
          const eventObj = { target: this, currentTarget: this, preventDefault() {}, ...evt };
          for (const fn of this.listeners.get(type) || []) fn(eventObj);
        }
        findAll(pred, acc = []) {
          if (pred(this)) acc.push(this);
          for (const c of this.children) c.findAll(pred, acc);
          return acc;
        }
      }

      const rootEl = new MiniNode('div');
      const sessMap = new Map();
      const locMap = new Map();
      const makeStore = (m) => ({
        getItem: (k) => (m.has(k) ? m.get(k) : null),
        setItem: (k, v) => m.set(k, String(v)),
        removeItem: (k) => m.delete(k),
      });
      globalThis.document = /** @type {any} */ ({
        documentElement: new MiniNode('html'),
        createElement: (tag) => new MiniNode(tag),
        createTextNode: (t) => {
          const n = new MiniNode('#text');
          n._textContent = String(t ?? '');
          return n;
        },
        createComment: (t) => {
          const n = new MiniNode('#comment');
          n._textContent = String(t ?? '');
          return n;
        },
        getElementById: () => null,
        addEventListener() {},
        removeEventListener() {},
      });
      globalThis.sessionStorage = /** @type {any} */ (makeStore(sessMap));
      globalThis.localStorage = /** @type {any} */ (makeStore(locMap));

      /** @type {Array<{ url: string, method: string, body: any }>} */
      const patchRequests = [];
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const method = init?.method || 'GET';
        if (method === 'PATCH') {
          patchRequests.push({ url: u, method, body: JSON.parse(String(init.body)) });
        }
        const res = await mod.request(u, {
          method,
          headers: init?.headers || {},
          body: init?.body,
        });
        return new Response(res.text, {
          status: res.status,
          headers: { 'content-type': 'application/json' },
        });
      };

      let appInstance = null;
      try {
        appInstance = mountAdminApp(rootEl, { title: 'RefTest', basePath: '/admin' });
        await new Promise((r) => setTimeout(r, 40));

        // Select the 'staff' resource and open Edit drawer on Alice
        await appInstance.selectResource('staff');
        await new Promise((r) => setTimeout(r, 40));

        const editBtn = rootEl.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Edit')[0];
        assert.ok(editBtn, 'Expected Edit button for Alice row');
        editBtn.dispatch('click');
        await new Promise((r) => setTimeout(r, 60));

        // Find the deptCode <select> in the drawer (first relation select with ENG / FIN options)
        const selects = rootEl.findAll((n) => n.tagName === 'SELECT');
        const deptSelect = selects.find((sel) => sel.children.some((opt) => opt.value === 'ENG' || opt.value === 'FIN'));
        assert.ok(deptSelect, 'Relation picker select must populate <option value> from targetReferencedColumn ("code")');

        const optPairs = deptSelect.children
          .filter((o) => o.value !== '')
          .map((o) => ({ value: o.value, text: o.textContent, selected: o.selected }));
        assert.deepEqual(optPairs, [
          { value: 'ENG', text: 'Engineering', selected: false },
          { value: 'FIN', text: 'Finance', selected: true },
        ]);

        // Change selection to 'ENG' and submit form -> PATCH must send deptCode: 'ENG' (not numeric PK '1')
        deptSelect.value = 'ENG';
        deptSelect.dispatch('change');
        const drawerForm = rootEl.findAll((n) => n.tagName === 'FORM')[0];
        assert.ok(drawerForm);
        drawerForm.dispatch('submit');
        await new Promise((r) => setTimeout(r, 40));

        assert.equal(patchRequests.length, 1);
        assert.deepEqual(patchRequests[0].body, { deptCode: 'ENG' });
      } finally {
        if (appInstance) appInstance.destroy();
        globalThis.document = prevDoc;
        globalThis.sessionStorage = prevSession;
        globalThis.localStorage = prevLocal;
        globalThis.fetch = prevFetch;
      }
    } finally {
      await mod.close();
    }
  });

  it('[M-18] enforces canView before action lookup in executeAction() to prevent action-existence oracle', async () => {
    const mod = await createTestingModule({
      imports: [
        AuthModule.forRoot({ jwt: { secret: 'm18-test-secret-key-32-chars-min!', algorithm: 'HS256', expiresIn: '1h' } }),
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
        AdminModule.forRoot({
          authGuard: AuthGuard,
          resources: [
            defineAdminResource(TagEntity, {
              slug: 'restricted_tags',
              permissions: {
                canView: (ctx) => ctx.user?.role === 'ADMIN',
                canEdit: true,
              },
              actions: [
                {
                  id: 'secret-action',
                  label: 'Secret Action',
                  scope: 'row',
                  permission: true,
                  handler: ({ record }) => ({ ok: true, id: record.id }),
                },
              ],
            }),
          ],
        }),
      ],
    }).compile();

    try {
      const ds = mod.get(DataSource);
      const jwt = mod.get(JwtService);
      const tag = await ds.getRepository(TagEntity).insert({ name: 'classified' });

      const viewerTok = `Bearer ${jwt.sign({ id: 'v1', role: 'VIEWER' })}`;
      const adminTok = `Bearer ${jwt.sign({ id: 'a1', role: 'ADMIN' })}`;

      // Non-viewable user MUST receive identical 403 for BOTH registered and unregistered actions (no 403 vs 404 oracle!)
      const existingAct = await mod.request('/admin/api/resources/restricted_tags/actions/secret-action', {
        method: 'POST',
        headers: { authorization: viewerTok },
        json: { id: tag.id },
      });
      const unknownAct = await mod.request('/admin/api/resources/restricted_tags/actions/nonexistent-action', {
        method: 'POST',
        headers: { authorization: viewerTok },
        json: { id: tag.id },
      });
      assert.equal(existingAct.status, 403);
      assert.equal(unknownAct.status, 403);
      assert.equal(existingAct.json.detail, unknownAct.json.detail);
      assert.equal(unknownAct.json.detail.includes('nonexistent-action'), false);

      // Authorized viewer still receives 404 for unknown action and 200 for real action
      const adminUnknown = await mod.request('/admin/api/resources/restricted_tags/actions/nonexistent-action', {
        method: 'POST',
        headers: { authorization: adminTok },
        json: { id: tag.id },
      });
      assert.equal(adminUnknown.status, 404);

      const adminExisting = await mod.request('/admin/api/resources/restricted_tags/actions/secret-action', {
        method: 'POST',
        headers: { authorization: adminTok },
        json: { id: tag.id },
      });
      assert.equal(adminExisting.status, 200);
      assert.equal(adminExisting.json.ok, true);
    } finally {
      await mod.close();
    }
  });

  it('[L-11] snapshots and freezes authGuard arrays in AdminModule.forRoot() and buildAdminRouteGuards() and fails closed on empty guard lists', async () => {
    const denyGuard = () => false;
    const allowGuard = () => true;

    // 1. Mutating caller's authGuard array after AdminModule.forRoot() must NOT fail open
    const callerGuards = [denyGuard];
    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [TagEntity] }),
        AdminModule.forRoot({
          authGuard: callerGuards,
          resources: [TagEntity],
        }),
      ],
    }).compile();

    // Mutate caller's array aggressively: empty it and also replace with an always-allow guard
    callerGuards.length = 0;
    callerGuards.push(allowGuard);

    try {
      const adminSvc = mod.get(AdminService);
      assert.equal(Object.isFrozen(adminSvc.options.authGuard), true, 'normalizedOptions.authGuard must be frozen');
      assert.equal(adminSvc.options.authGuard.length, 1);

      const metaRes = await mod.request('/admin/api/meta');
      assert.equal(metaRes.status, 403, 'Mutating caller authGuard array must NEVER bypass AdminModule auth');
      const listRes = await mod.request('/admin/api/resources/tags');
      assert.equal(listRes.status, 403);
    } finally {
      await mod.close();
    }

    // 2. Direct buildAdminRouteGuards() clones & freezes input array and fails closed on empty array
    const directGuards = [denyGuard];
    const [WrappedGuard] = buildAdminRouteGuards(directGuards);
    directGuards.length = 0;
    directGuards.push(allowGuard);

    const mockModuleRef = { get: () => null };
    const wrappedInstance = runInInjectionContext(() => mockModuleRef, () => new WrappedGuard());
    await assert.rejects(
      () => wrappedInstance.canActivate({}),
      (err) => err?.status === 403,
      'Mutating array passed to buildAdminRouteGuards() must not weaken guard enforcement'
    );

    const [EmptyGuard] = buildAdminRouteGuards([]);
    const emptyInstance = runInInjectionContext(() => mockModuleRef, () => new EmptyGuard());
    await assert.rejects(
      () => emptyInstance.canActivate({}),
      (err) => err?.status === 403,
      'Empty guard list in AdminCompositeAuthGuard must fail closed with 403'
    );
  });

  it('[L-12] maps database errors on pre-fetch and post-mutation lookups in update(), remove(), restore(), and executeAction() to 400 (never 500)', async () => {
    const SoftDocEntity = defineEntity({
      name: 'L12SoftDoc',
      table: 'l12_soft_docs',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        title: col.varchar(120).notNull(),
        deletedAt: col.deletedAt(),
      },
    });

    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [SoftDocEntity] }),
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          resources: [
            defineAdminResource(SoftDocEntity, {
              slug: 'soft_docs',
              actions: [
                { id: 'row-act', label: 'Row Act', scope: 'row', handler: ({ record }) => ({ id: record.id }) },
                { id: 'bulk-act', label: 'Bulk Act', scope: 'bulk', handler: ({ ids }) => ({ ids }) },
              ],
            }),
          ],
        }),
      ],
    }).compile();

    try {
      const ds = mod.get(DataSource);
      const repo = ds.getRepository(SoftDocEntity);
      const d1 = await repo.insert({ title: 'Doc 1' });
      const d2 = await repo.insert({ title: 'Doc 2' });
      await repo.softDelete(d2.id);

      const makePgSyntaxErr = () => {
        const err = new Error('invalid input syntax for type integer: "SQL_DETAIL_SECRET"');
        /** @type {any} */ (err).code = '22P02';
        return err;
      };

      const origGetRepo = ds.getRepository.bind(ds);
      const withPatchedRepo = async (patcher, fn) => {
        ds.getRepository = (entity) => {
          const r = origGetRepo(entity);
          return patcher(r);
        };
        try {
          await fn();
        } finally {
          ds.getRepository = origGetRepo;
        }
      };

      // 1. update() pre-fetch findOne DB error -> 400 (no raw SQL leak)
      await withPatchedRepo(
        (r) => Object.assign(Object.create(r), { findOne: async () => { throw makePgSyntaxErr(); } }),
        async () => {
          const res = await mod.request(`/admin/api/resources/soft_docs/${d1.id}`, {
            method: 'PATCH',
            json: { title: 'Updated' },
          });
          assert.equal(res.status, 400);
          assert.equal(res.text.includes('SQL_DETAIL_SECRET'), false);
        }
      );

      // 2. update() post-update re-fetch findOne DB error -> 400
      await withPatchedRepo(
        (r) => {
          let calls = 0;
          return Object.assign(Object.create(r), {
            findOne: async (opts) => {
              calls += 1;
              if (calls === 2) throw makePgSyntaxErr();
              return r.findOne(opts);
            },
          });
        },
        async () => {
          const res = await mod.request(`/admin/api/resources/soft_docs/${d1.id}`, {
            method: 'PATCH',
            json: { title: 'Updated 2' },
          });
          assert.equal(res.status, 400);
          assert.equal(res.text.includes('SQL_DETAIL_SECRET'), false);
        }
      );

      // 3. remove() pre-fetch findOne DB error -> 400
      await withPatchedRepo(
        (r) => Object.assign(Object.create(r), { findOne: async () => { throw makePgSyntaxErr(); } }),
        async () => {
          const res = await mod.request(`/admin/api/resources/soft_docs/${d1.id}`, {
            method: 'DELETE',
          });
          assert.equal(res.status, 400);
          assert.equal(res.text.includes('SQL_DETAIL_SECRET'), false);
        }
      );

      // 4. restore() pre-fetch findOne DB error -> 400
      await withPatchedRepo(
        (r) => Object.assign(Object.create(r), { findOne: async () => { throw makePgSyntaxErr(); } }),
        async () => {
          const res = await mod.request(`/admin/api/resources/soft_docs/${d2.id}/restore`, {
            method: 'POST',
            json: {},
          });
          assert.equal(res.status, 400);
          assert.equal(res.text.includes('SQL_DETAIL_SECRET'), false);
        }
      );

      // 5. restore() post-restore re-fetch findOne DB error -> 400
      await withPatchedRepo(
        (r) => {
          let calls = 0;
          return Object.assign(Object.create(r), {
            findOne: async (opts) => {
              calls += 1;
              if (calls === 2) throw makePgSyntaxErr();
              return r.findOne(opts);
            },
          });
        },
        async () => {
          const res = await mod.request(`/admin/api/resources/soft_docs/${d2.id}/restore`, {
            method: 'POST',
            json: {},
          });
          assert.equal(res.status, 400);
          assert.equal(res.text.includes('SQL_DETAIL_SECRET'), false);
        }
      );

      // 6. executeAction() bulk pre-fetch find DB error -> 400
      await withPatchedRepo(
        (r) => Object.assign(Object.create(r), { find: async () => { throw makePgSyntaxErr(); } }),
        async () => {
          const res = await mod.request('/admin/api/resources/soft_docs/actions/bulk-act', {
            method: 'POST',
            json: { ids: [d1.id] },
          });
          assert.equal(res.status, 400);
          assert.equal(res.text.includes('SQL_DETAIL_SECRET'), false);
        }
      );

      // 7. executeAction() row pre-fetch findOne DB error -> 400
      await withPatchedRepo(
        (r) => Object.assign(Object.create(r), { findOne: async () => { throw makePgSyntaxErr(); } }),
        async () => {
          const res = await mod.request('/admin/api/resources/soft_docs/actions/row-act', {
            method: 'POST',
            json: { id: d1.id },
          });
          assert.equal(res.status, 400);
          assert.equal(res.text.includes('SQL_DETAIL_SECRET'), false);
        }
      );
    } finally {
      await mod.close();
    }
  });
});
