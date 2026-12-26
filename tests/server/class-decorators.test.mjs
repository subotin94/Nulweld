import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import '../../packages/server/register.mjs';
import {
  BadRequestException,
  ValidationPipe,
  createServer,
  validateWithSchema,
} from '../../packages/server/index.js';
import { DataSource, runSeeders } from '../../packages/orm/index.js';

const fixture = await import('./_class-decorators-fixture.ts');
const {
  CreateWidgetDto,
  ListWidgetsQueryDto,
  WidgetIdParamDto,
  WidgetsAppModule,
} = fixture;

describe('@nulweld/server — First-Class Decorated Classes, DTO Validation & RBAC Enforcement', () => {
  it('validates & transforms @Body/@Query/@Param DTO classes into real class instances, enforces RBAC with custom auth guards, and exposes DTO schemas in route manifest', async () => {
    const app = await createServer(WidgetsAppModule, {
      logger: { level: 'silent' },
      accessLog: false,
    });

    const adminUser = JSON.stringify({
      id: 'u-admin',
      role: 'ADMIN',
      permissions: ['widgets.read', 'widgets.write'],
    });
    const viewerUser = JSON.stringify({
      id: 'u-viewer',
      role: 'VIEWER',
      permissions: ['widgets.read'],
    });
    const noPermUser = JSON.stringify({
      id: 'u-guest',
      role: 'GUEST',
      permissions: [],
    });

    try {
      // 1. Public route succeeds with no auth
      const pingRes = await app.fetch('/api/widgets/public-ping');
      assert.equal(pingRes.status, 200);
      assert.deepEqual(await pingRes.json(), { ok: true });

      // 2. Missing user on @RequirePermissions route returns 401 (even with custom auth guard!)
      const unauthCreate = await app.fetch('/api/widgets', {
        method: 'POST',
        json: { name: 'Alpha', price: 25 },
      });
      assert.equal(unauthCreate.status, 401);

      // 3. Authenticated VIEWER lacking `widgets.write` gets 403 on @RequirePermissions('widgets.write')
      const forbiddenCreate = await app.fetch('/api/widgets', {
        method: 'POST',
        headers: { 'x-test-user': viewerUser },
        json: { name: 'Alpha', price: 25 },
      });
      assert.equal(forbiddenCreate.status, 403);

      // 4. Invalid DTO payload returns 400 with field-level RFC 9457 issues
      const invalidCreate = await app.fetch('/api/widgets', {
        method: 'POST',
        headers: { 'x-test-user': adminUser },
        json: {
          name: 'A', // MinLength(2)
          price: -5, // Min(0)
          tier: 'invalid-tier',
          tags: [{ label: 'x' }], // nested MinLength(2)
        },
      });
      assert.equal(invalidCreate.status, 400);
      const invalidBody = await invalidCreate.json();
      assert.ok(Array.isArray(invalidBody.issues) && invalidBody.issues.length >= 4);
      const issuePaths = invalidBody.issues.map((i) => i.path.join('.'));
      assert.ok(issuePaths.includes('name'));
      assert.ok(issuePaths.includes('price'));
      assert.ok(issuePaths.includes('tier'));
      assert.ok(issuePaths.includes('tags.0.label'));

      // 5. Valid DTO payload transforms, strips non-whitelisted props, passes instanceof CreateWidgetDto + nested WidgetTagDto, and inserts into ORM @Entity
      const createRes = await app.fetch('/api/widgets', {
        method: 'POST',
        headers: { 'x-test-user': adminUser },
        json: {
          name: '  Precision Widget  ',
          price: '49.5',
          tags: [{ label: '  cnc  ' }],
          injectedEvilProp: 'should-be-stripped',
        },
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal(created.isDtoInstance, true);
      assert.equal(created.firstTagIsInstance, true);
      assert.equal(created.widget.name, 'Precision Widget');
      assert.equal(created.widget.price, '49.50');
      assert.equal(created.widget.tier, 'standard');
      assert.equal(created.dtoKeys.includes('injectedEvilProp'), false);

      // 6. Strict ValidationPipe rejects unknown properties with 400
      const strictReject = await app.fetch('/api/widgets/strict', {
        method: 'POST',
        headers: { 'x-test-user': adminUser },
        json: { name: 'StrictWidget', price: 10, extraField: 'nope' },
      });
      assert.equal(strictReject.status, 400);

      const strictOk = await app.fetch('/api/widgets/strict', {
        method: 'POST',
        headers: { 'x-test-user': adminUser },
        json: { name: 'StrictWidget', price: 10 },
      });
      assert.equal(strictOk.status, 201);
      assert.equal((await strictOk.json()).isDtoInstance, true);

      // 7. @Query(ListWidgetsQueryDto) applies defaults, coerces numbers, returns instanceof ListWidgetsQueryDto
      const listRes = await app.fetch('/api/widgets?page=1&pageSize=5', {
        headers: { 'x-test-user': viewerUser },
      });
      assert.equal(listRes.status, 200);
      const listBody = await listRes.json();
      assert.equal(listBody.isDtoInstance, true);
      assert.equal(listBody.page, 1);
      assert.equal(listBody.pageSize, 5);
      assert.equal(listBody.total, 1);

      const badQuery = await app.fetch('/api/widgets?page=0', {
        headers: { 'x-test-user': viewerUser },
      });
      assert.equal(badQuery.status, 400);

      // 8. @Param(WidgetIdParamDto) validates UUID + @RequireAnyPermission enforces RBAC
      const noPermGet = await app.fetch(`/api/widgets/${created.widget.id}`, {
        headers: { 'x-test-user': noPermUser },
      });
      assert.equal(noPermGet.status, 403);

      const badParamGet = await app.fetch('/api/widgets/not-a-uuid', {
        headers: { 'x-test-user': viewerUser },
      });
      assert.equal(badParamGet.status, 400);

      const okGet = await app.fetch(`/api/widgets/${created.widget.id}`, {
        headers: { 'x-test-user': viewerUser },
      });
      assert.equal(okGet.status, 200);
      const okGetBody = await okGet.json();
      assert.equal(okGetBody.isParamDto, true);
      assert.equal(okGetBody.item.id, created.widget.id);

      // 9. @RequireRoles('ADMIN') enforces roles even with CustomHeaderAuthGuard
      const viewerDelete = await app.fetch(`/api/widgets/${created.widget.id}`, {
        method: 'DELETE',
        headers: { 'x-test-user': viewerUser },
      });
      assert.equal(viewerDelete.status, 403);

      const adminDelete = await app.fetch(`/api/widgets/${created.widget.id}`, {
        method: 'DELETE',
        headers: { 'x-test-user': adminUser },
      });
      assert.equal(adminDelete.status, 200);
      assert.equal((await adminDelete.json()).deleted, true);

      // 10. Controller-level @Public() MUST NOT bypass method-level @RequireRoles('ADMIN')
      assert.equal((await app.fetch('/api/mixed/open')).status, 200);
      assert.equal((await app.fetch('/api/mixed/locked')).status, 401);
      assert.equal(
        (await app.fetch('/api/mixed/locked', { headers: { 'x-test-user': viewerUser } })).status,
        403,
      );
      const lockedAdmin = await app.fetch('/api/mixed/locked', {
        headers: { 'x-test-user': adminUser },
      });
      assert.equal(lockedAdmin.status, 200);
      assert.deepEqual(await lockedAdmin.json(), { secret: 'admin-only' });

      // 11. Route manifest exposes compiled schema descriptors from @Body/@Query/@Param DTO classes
      const manifest = app.getRouteManifest();
      const postRoute = manifest.find((r) => r.method === 'POST' && r.fullPath === '/api/widgets');
      assert.ok(postRoute);
      assert.equal(postRoute.schemas.body?.kind, 'object');
      assert.equal(postRoute.schemas.body?.fields?.name?.kind, 'string');
      assert.equal(postRoute.schemas.body?.fields?.price?.kind, 'number');
      assert.deepEqual(postRoute.permissions, ['widgets.write']);

      const listRoute = manifest.find((r) => r.method === 'GET' && r.fullPath === '/api/widgets');
      assert.ok(listRoute);
      assert.equal(listRoute.schemas.query?.kind, 'object');
      assert.equal(listRoute.schemas.query?.fields?.page?.kind, 'number');

      const getRoute = manifest.find((r) => r.method === 'GET' && r.fullPath === '/api/widgets/:id');
      assert.ok(getRoute);
      assert.equal(getRoute.schemas.params?.kind, 'object');
      assert.equal(getRoute.schemas.params?.fields?.id?.constraints?.format, 'uuid');
    } finally {
      await app.close();
    }
  });

  it('supports validateWithSchema() and ValidationPipe directly with DTO classes', async () => {
    const valid = await validateWithSchema(CreateWidgetDto, { name: '  Gearbox  ', price: '120' }, 'body');
    assert.ok(valid instanceof CreateWidgetDto);
    assert.equal(valid.name, 'Gearbox');
    assert.equal(valid.price, 120);
    assert.equal(valid.tier, 'standard');

    const pipe = new ValidationPipe(CreateWidgetDto);
    const transformed = await pipe.transform({ name: 'Spindle', price: 300, tier: 'pro' }, { type: 'body' });
    assert.ok(transformed instanceof CreateWidgetDto);
    assert.equal(transformed.tier, 'pro');

    const metaPipe = new ValidationPipe({ forbidNonWhitelisted: true });
    await assert.rejects(
      () => metaPipe.transform({ name: 'Spindle', price: 300, bogus: 1 }, { type: 'body', metatype: CreateWidgetDto }),
      (err) => err instanceof BadRequestException && err.status === 400,
    );

    const queryInst = await validateWithSchema(ListWidgetsQueryDto, {}, 'query');
    assert.ok(queryInst instanceof ListWidgetsQueryDto);
    assert.equal(queryInst.page, 1);

    await assert.rejects(
      () => validateWithSchema(WidgetIdParamDto, { id: 'bad' }, 'params'),
      (err) => err instanceof BadRequestException && err.issues?.some((i) => i.path.join('.') === 'id'),
    );
  });

  it('runs demo-fullstack demoSeeder cleanly via @nulweld/orm runSeeders(ds, [demoSeeder])', async () => {
    const [{ DEMO_ENTITIES, UserEntity, CustomerEntity, OrderEntity, OrderItemEntity }, { demoSeeder }] =
      await Promise.all([
        import('../../demo-fullstack/server/entities.ts'),
        import('../../demo-fullstack/server/seed.ts'),
      ]);

    const ds = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      synchronize: true,
      entities: DEMO_ENTITIES,
    });
    await ds.initialize();
    try {
      const results = await runSeeders(ds, [demoSeeder]);
      assert.deepEqual(results.executed, ['DemoFullstackSeeder']);
      assert.deepEqual(results.skipped, []);
      assert.equal(await ds.getRepository(UserEntity).count(), 2);
      assert.equal(await ds.getRepository(CustomerEntity).count(), 3);
      assert.equal(await ds.getRepository(OrderEntity).count(), 3);
      assert.ok((await ds.getRepository(OrderItemEntity).count()) >= 3);
    } finally {
      await ds.destroy();
    }
  });
});
