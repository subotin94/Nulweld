import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http2 from 'node:http2';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  AuthGuard,
  AuthModule,
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  JwtService,
  NodeHttp2Adapter,
  Post,
  Public,
  RequireAnyPermission,
  RequirePermissions,
  RequireRoles,
  SchedulerModule,
  SchedulerService,
  SetMetadata,
  SsrModule,
  StaticAssetsModule,
  UseGuards,
  ValidationPipe,
  assertNoPrototypePollution,
  createServer,
  createStaticAssetsMiddleware,
  defineController,
  defineModule,
  route,
} from '../../packages/server/index.js';
import { getRouteCustomMeta } from '../../packages/server/metadata.js';
import { createTestingModule } from '../../packages/server/testing.js';
import { IsString, MinLength } from '../../packages/schema/index.js';

function sendRawHttp1(port, payload) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const chunks = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('Raw HTTP/1.1 request timed out'));
    }, 5000);
    timer.unref();
    socket.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.on('connect', () => {
      socket.write(payload);
    });
    socket.on('data', (c) => chunks.push(c));
    socket.on('close', () => {
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(raw);
      resolve({ statusCode: m ? Number(m[1]) : 0, raw });
    });
  });
}

describe('@nulweld/server — Code Review Regression Fixes (H-4, H-5, M-9, M-10, L-6..L-8)', () => {
  // ==========================================================================
  // H-4: Subclass @Public() vs inherited base-method RBAC / isPublic:false
  //      + metadata.js:getRouteCustomMeta() precedence parity
  // ==========================================================================
  it('H-4: subclass @Public() / @UseGuards(Public()) never overrides inherited base-method RBAC or isPublic:false, while subclass method @Public() and H-7 ChildClass lockdown both work in RouteRegistry and getRouteCustomMeta()', async () => {
    const JWT_SECRET = 'h4-inherited-rbac-precedence-secret-0123456789';

    class BaseRestrictedMethods {
      rolesOnly() {
        return { endpoint: 'rolesOnly' };
      }
      permsOnly() {
        return { endpoint: 'permsOnly' };
      }
      anyPermsOnly() {
        return { endpoint: 'anyPermsOnly' };
      }
      guardRolesOnly() {
        return { endpoint: 'guardRolesOnly' };
      }
      explicitPrivate() {
        return { endpoint: 'explicitPrivate' };
      }
      unrestricted() {
        return { endpoint: 'unrestricted' };
      }
    }
    Get('/roles')(BaseRestrictedMethods.prototype, 'rolesOnly', Object.getOwnPropertyDescriptor(BaseRestrictedMethods.prototype, 'rolesOnly'));
    RequireRoles('ADMIN')(BaseRestrictedMethods.prototype, 'rolesOnly', Object.getOwnPropertyDescriptor(BaseRestrictedMethods.prototype, 'rolesOnly'));

    Get('/perms')(BaseRestrictedMethods.prototype, 'permsOnly', Object.getOwnPropertyDescriptor(BaseRestrictedMethods.prototype, 'permsOnly'));
    RequirePermissions('audit.read')(BaseRestrictedMethods.prototype, 'permsOnly', Object.getOwnPropertyDescriptor(BaseRestrictedMethods.prototype, 'permsOnly'));

    Get('/any-perms')(BaseRestrictedMethods.prototype, 'anyPermsOnly', Object.getOwnPropertyDescriptor(BaseRestrictedMethods.prototype, 'anyPermsOnly'));
    RequireAnyPermission('billing.read', 'billing.write')(BaseRestrictedMethods.prototype, 'anyPermsOnly', Object.getOwnPropertyDescriptor(BaseRestrictedMethods.prototype, 'anyPermsOnly'));

    Get('/guard-roles')(BaseRestrictedMethods.prototype, 'guardRolesOnly', Object.getOwnPropertyDescriptor(BaseRestrictedMethods.prototype, 'guardRolesOnly'));
    UseGuards(RequireRoles('ADMIN'))(BaseRestrictedMethods.prototype, 'guardRolesOnly', Object.getOwnPropertyDescriptor(BaseRestrictedMethods.prototype, 'guardRolesOnly'));

    Get('/private')(BaseRestrictedMethods.prototype, 'explicitPrivate', Object.getOwnPropertyDescriptor(BaseRestrictedMethods.prototype, 'explicitPrivate'));
    SetMetadata('isPublic', false)(BaseRestrictedMethods.prototype, 'explicitPrivate', Object.getOwnPropertyDescriptor(BaseRestrictedMethods.prototype, 'explicitPrivate'));

    Get('/open')(BaseRestrictedMethods.prototype, 'unrestricted', Object.getOwnPropertyDescriptor(BaseRestrictedMethods.prototype, 'unrestricted'));

    // Child A: class-level @Public() + @Header(...)
    class ChildClassPublic extends BaseRestrictedMethods {}
    Controller('/child-public')(ChildClassPublic);
    Public()(ChildClassPublic);
    Header('x-child-layer', 'present')(ChildClassPublic);

    // Child B: class-level @UseGuards(Public())
    class ChildClassGuardPublic extends BaseRestrictedMethods {}
    Controller('/child-guard-public')(ChildClassGuardPublic);
    UseGuards(Public())(ChildClassGuardPublic);

    // Child C: class-level @Public() + explicit subclass METHOD @Public() on rolesOnly
    class ChildMethodOverridePublic extends BaseRestrictedMethods {
      rolesOnly() {
        return { endpoint: 'rolesOnly-overridden-public' };
      }
    }
    Controller('/child-method-public')(ChildMethodOverridePublic);
    Public()(ChildMethodOverridePublic);
    Public()(
      ChildMethodOverridePublic.prototype,
      'rolesOnly',
      Object.getOwnPropertyDescriptor(ChildMethodOverridePublic.prototype, 'rolesOnly'),
    );

    // Inverse H-7 parity check for getRouteCustomMeta(): BaseMethod @Public() + ChildClass @RequireRoles / isPublic:false
    class BasePublicMethod {
      secret() {
        return { ok: true };
      }
    }
    Get('/secret')(BasePublicMethod.prototype, 'secret', Object.getOwnPropertyDescriptor(BasePublicMethod.prototype, 'secret'));
    Public()(BasePublicMethod.prototype, 'secret', Object.getOwnPropertyDescriptor(BasePublicMethod.prototype, 'secret'));

    class ChildLocksDownRoles extends BasePublicMethod {}
    Controller('/lock-roles')(ChildLocksDownRoles);
    RequireRoles('ADMIN')(ChildLocksDownRoles);

    class ChildLocksDownPrivate extends BasePublicMethod {}
    Controller('/lock-private')(ChildLocksDownPrivate);
    SetMetadata('isPublic', false)(ChildLocksDownPrivate);

    // Verify metadata.js:getRouteCustomMeta() matches RouteRegistry semantics in BOTH directions
    const metaRoles = getRouteCustomMeta(ChildClassPublic, 'rolesOnly');
    assert.notEqual(metaRoles.isPublic, true, 'getRouteCustomMeta must not let ChildClass @Public() override BaseMethod @RequireRoles');
    assert.deepEqual(metaRoles.roles, ['ADMIN']);
    assert.equal(metaRoles.headers?.['x-child-layer'], 'present', 'non-public class metadata still merges');

    const metaPerms = getRouteCustomMeta(ChildClassPublic, 'permsOnly');
    assert.notEqual(metaPerms.isPublic, true);
    assert.deepEqual(metaPerms.permissions, ['audit.read']);

    const metaAnyPerms = getRouteCustomMeta(ChildClassPublic, 'anyPermsOnly');
    assert.notEqual(metaAnyPerms.isPublic, true);
    assert.deepEqual(metaAnyPerms.anyPermissions, ['billing.read', 'billing.write']);

    const metaPrivate = getRouteCustomMeta(ChildClassPublic, 'explicitPrivate');
    assert.equal(metaPrivate.isPublic, false, 'getRouteCustomMeta must preserve BaseMethod isPublic:false against ChildClass @Public()');

    const metaUnrestricted = getRouteCustomMeta(ChildClassPublic, 'unrestricted');
    assert.equal(metaUnrestricted.isPublic, true, 'ChildClass @Public() applies to non-restricted inherited methods');

    const metaMethodOverride = getRouteCustomMeta(ChildMethodOverridePublic, 'rolesOnly');
    assert.equal(metaMethodOverride.isPublic, true, 'explicit ChildMethod @Public() clears inherited method restriction');

    // Inverse precedence in getRouteCustomMeta() (H-7 parity)
    const metaLockRoles = getRouteCustomMeta(ChildLocksDownRoles, 'secret');
    assert.notEqual(metaLockRoles.isPublic, true, 'getRouteCustomMeta must let ChildClass @RequireRoles lock down BaseMethod @Public()');
    assert.deepEqual(metaLockRoles.roles, ['ADMIN']);

    const metaLockPrivate = getRouteCustomMeta(ChildLocksDownPrivate, 'secret');
    assert.equal(metaLockPrivate.isPublic, false, 'getRouteCustomMeta must let ChildClass isPublic:false lock down BaseMethod @Public()');

    // Full runtime pipeline verification
    const app = await createServer(
      defineModule({
        name: 'H4PrecedenceApp',
        imports: [AuthModule.forRoot({ jwt: { secret: JWT_SECRET } })],
        controllers: [
          ChildClassPublic,
          ChildClassGuardPublic,
          ChildMethodOverridePublic,
          ChildLocksDownRoles,
          ChildLocksDownPrivate,
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );
    app.useGlobalGuards(AuthGuard);

    const jwt = app.get(JwtService);
    const basicToken = jwt.sign({ sub: 'u1', roles: ['USER'], permissions: [] });
    const adminToken = jwt.sign({ sub: 'a1', roles: ['ADMIN'], permissions: ['audit.read', 'billing.read'] });

    try {
      // Unauthenticated requests to ALL inherited restricted methods under @Public() / @UseGuards(Public()) child classes MUST be 401
      for (const prefix of ['/child-public', '/child-guard-public']) {
        for (const sub of ['/roles', '/perms', '/any-perms', '/guard-roles', '/private']) {
          const res = await app.fetch(`${prefix}${sub}`);
          assert.equal(res.status, 401, `Unauthenticated GET ${prefix}${sub} must be 401, got ${res.status}`);
        }
        // Unrestricted inherited method becomes public via ChildClass @Public()
        const openRes = await app.fetch(`${prefix}/open`);
        assert.equal(openRes.status, 200, `GET ${prefix}/open should be public (200), got ${openRes.status}`);
      }

      // Non-privileged authenticated user gets 403 on RBAC endpoints and 200 on auth-only /private
      for (const prefix of ['/child-public', '/child-guard-public']) {
        for (const sub of ['/roles', '/perms', '/any-perms', '/guard-roles']) {
          const res = await app.fetch(`${prefix}${sub}`, {
            headers: { authorization: `Bearer ${basicToken}` },
          });
          assert.equal(res.status, 403, `USER GET ${prefix}${sub} must be 403, got ${res.status}`);
        }
        const privRes = await app.fetch(`${prefix}/private`, {
          headers: { authorization: `Bearer ${basicToken}` },
        });
        assert.equal(privRes.status, 200);
        if (prefix === '/child-public') {
          assert.equal(privRes.headers.get('x-child-layer'), 'present');
        }
      }

      // Privileged ADMIN user succeeds on all restricted endpoints
      for (const prefix of ['/child-public', '/child-guard-public']) {
        for (const sub of ['/roles', '/perms', '/any-perms', '/guard-roles', '/private']) {
          const res = await app.fetch(`${prefix}${sub}`, {
            headers: { authorization: `Bearer ${adminToken}` },
          });
          assert.equal(res.status, 200, `ADMIN GET ${prefix}${sub} must be 200, got ${res.status}`);
        }
      }

      // Explicit ChildMethod @Public() opens ONLY that overridden method; other inherited restricted methods stay protected
      assert.equal((await app.fetch('/child-method-public/roles')).status, 200);
      assert.equal((await app.fetch('/child-method-public/perms')).status, 401);
      assert.equal((await app.fetch('/child-method-public/private')).status, 401);

      // H-7 ChildClass lockdown still works at runtime
      assert.equal((await app.fetch('/lock-roles/secret')).status, 401);
      assert.equal((await app.fetch('/lock-roles/secret', { headers: { authorization: `Bearer ${basicToken}` } })).status, 403);
      assert.equal((await app.fetch('/lock-roles/secret', { headers: { authorization: `Bearer ${adminToken}` } })).status, 200);
      assert.equal((await app.fetch('/lock-private/secret')).status, 401);
      assert.equal((await app.fetch('/lock-private/secret', { headers: { authorization: `Bearer ${basicToken}` } })).status, 200);
    } finally {
      await app.close();
    }
  });

  // ==========================================================================
  // H-5: ValidationPipe options (forbidNonWhitelisted, groups, whitelist:false,
  //      custom subclass) when DTO precedes ValidationPipe WITHOUT global ValidationPipe
  //      (both @Body decorators AND defineController route pipes)
  // ==========================================================================
  it('H-5: honors ValidationPipe options (forbidNonWhitelisted, groups, whitelist:false, custom subclass) when DTO precedes ValidationPipe without a global ValidationPipe (decorated @Body and defineController)', async () => {
    class ItemDto {
      name;
      code;
    }
    IsString()(ItemDto.prototype, 'name');
    MinLength(2)(ItemDto.prototype, 'name');
    IsString({ groups: ['admin'] })(ItemDto.prototype, 'code');
    MinLength(5, { groups: ['admin'] })(ItemDto.prototype, 'code');

    let customBodyPipeCalls = 0;
    let customFnPipeCalls = 0;

    class CustomBodyValidationPipe extends ValidationPipe {
      async transform(value, meta) {
        customBodyPipeCalls++;
        const validated = await super.transform(value, meta);
        validated.taggedByCustom = true;
        return validated;
      }
    }

    class CustomFnValidationPipe extends ValidationPipe {
      async transform(value, meta) {
        customFnPipeCalls++;
        const validated = await super.transform(value, meta);
        validated.taggedByCustom = true;
        return validated;
      }
    }

    class DecoratedItemCtrl {
      strict(dto) {
        return { isDto: dto instanceof ItemDto, name: dto.name, keys: Object.keys(dto) };
      }
      grouped(dto) {
        return { isDto: dto instanceof ItemDto, name: dto.name, code: dto.code };
      }
      passthrough(dto) {
        return { isDto: dto instanceof ItemDto, name: dto.name, extra: dto.extra };
      }
      custom(dto) {
        return { isDto: dto instanceof ItemDto, name: dto.name, tagged: dto.taggedByCustom };
      }
    }
    Controller('/dec-items')(DecoratedItemCtrl);

    Post('/strict')(DecoratedItemCtrl.prototype, 'strict', Object.getOwnPropertyDescriptor(DecoratedItemCtrl.prototype, 'strict'));
    Body(ItemDto, new ValidationPipe({ forbidNonWhitelisted: true }))(DecoratedItemCtrl.prototype, 'strict', 0);

    Post('/grouped')(DecoratedItemCtrl.prototype, 'grouped', Object.getOwnPropertyDescriptor(DecoratedItemCtrl.prototype, 'grouped'));
    Body(ItemDto, new ValidationPipe({ groups: ['admin'] }))(DecoratedItemCtrl.prototype, 'grouped', 0);

    Post('/passthrough')(DecoratedItemCtrl.prototype, 'passthrough', Object.getOwnPropertyDescriptor(DecoratedItemCtrl.prototype, 'passthrough'));
    Body(ItemDto, new ValidationPipe({ whitelist: false }))(DecoratedItemCtrl.prototype, 'passthrough', 0);

    Post('/custom')(DecoratedItemCtrl.prototype, 'custom', Object.getOwnPropertyDescriptor(DecoratedItemCtrl.prototype, 'custom'));
    Body(ItemDto, new CustomBodyValidationPipe({ forbidNonWhitelisted: true }))(DecoratedItemCtrl.prototype, 'custom', 0);

    // Functional defineController routes WITHOUT global ValidationPipe and WITHOUT `body:` schema key
    const FnItemCtrl = defineController('/fn-items', {
      routes: {
        strictDtoFirst: route.post('/strict-dto-first', {
          pipes: [ItemDto, new ValidationPipe({ forbidNonWhitelisted: true })],
          handler: (ctx) => ({ isDto: ctx.body instanceof ItemDto, name: ctx.body.name }),
        }),
        strictPipeFirst: route.post('/strict-pipe-first', {
          pipes: [new ValidationPipe({ forbidNonWhitelisted: true }), ItemDto],
          handler: (ctx) => ({ isDto: ctx.body instanceof ItemDto, name: ctx.body.name }),
        }),
        grouped: route.post('/grouped', {
          pipes: [ItemDto, new ValidationPipe({ groups: ['admin'] })],
          handler: (ctx) => ({ isDto: ctx.body instanceof ItemDto, name: ctx.body.name, code: ctx.body.code }),
        }),
        passthrough: route.post('/passthrough', {
          pipes: [ItemDto, new ValidationPipe({ whitelist: false })],
          handler: (ctx) => ({ isDto: ctx.body instanceof ItemDto, name: ctx.body.name, extra: ctx.body.extra }),
        }),
        custom: route.post('/custom', {
          pipes: [ItemDto, new CustomFnValidationPipe({ forbidNonWhitelisted: true })],
          handler: (ctx) => ({ isDto: ctx.body instanceof ItemDto, name: ctx.body.name, tagged: ctx.body.taggedByCustom }),
        }),
      },
    });

    // Intentionally NO app.useGlobalPipes(new ValidationPipe(...))!
    const app = await createServer(
      defineModule({ name: 'H5ValPipeApp', controllers: [DecoratedItemCtrl, FnItemCtrl] }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    try {
      // 1. Decorated @Body(ItemDto, new ValidationPipe({ forbidNonWhitelisted: true }))
      const decStrictBad = await app.fetch('/dec-items/strict', {
        method: 'POST',
        json: { name: 'Bolt', evilExtra: 123 },
      });
      assert.equal(decStrictBad.status, 400, 'forbidNonWhitelisted must reject extra keys without global ValidationPipe');
      const decStrictOk = await app.fetch('/dec-items/strict', {
        method: 'POST',
        json: { name: 'Bolt' },
      });
      assert.equal(decStrictOk.status, 200);
      assert.deepEqual(await decStrictOk.json(), { isDto: true, name: 'Bolt', keys: ['name', 'code'] });

      // 2. Decorated @Body(ItemDto, new ValidationPipe({ groups: ['admin'] }))
      const decGrpBad = await app.fetch('/dec-items/grouped', {
        method: 'POST',
        json: { name: 'Bolt', code: 'ab' },
      });
      assert.equal(decGrpBad.status, 400, 'groups: ["admin"] must enforce admin-group MinLength(5) on code');
      const decGrpOk = await app.fetch('/dec-items/grouped', {
        method: 'POST',
        json: { name: 'Bolt', code: 'ADMIN-01' },
      });
      assert.equal(decGrpOk.status, 200);
      assert.deepEqual(await decGrpOk.json(), { isDto: true, name: 'Bolt', code: 'ADMIN-01' });

      // 3. Decorated @Body(ItemDto, new ValidationPipe({ whitelist: false }))
      const decPass = await app.fetch('/dec-items/passthrough', {
        method: 'POST',
        json: { name: 'Bolt', extra: 'kept' },
      });
      assert.equal(decPass.status, 200);
      assert.deepEqual(await decPass.json(), { isDto: true, name: 'Bolt', extra: 'kept' });

      // 4. Decorated @Body(ItemDto, new CustomBodyValidationPipe({ forbidNonWhitelisted: true }))
      const decCustomBad = await app.fetch('/dec-items/custom', {
        method: 'POST',
        json: { name: 'Bolt', evilExtra: true },
      });
      assert.equal(decCustomBad.status, 400, 'Custom ValidationPipe subclass must receive unstripped body and reject unknown keys');
      const decCustomOk = await app.fetch('/dec-items/custom', {
        method: 'POST',
        json: { name: 'Bolt' },
      });
      assert.equal(decCustomOk.status, 200);
      assert.deepEqual(await decCustomOk.json(), { isDto: true, name: 'Bolt', tagged: true });
      assert.equal(customBodyPipeCalls, 2, 'CustomBodyValidationPipe.transform must execute on each request');

      // 5. defineController pipes: [ItemDto, new ValidationPipe({ forbidNonWhitelisted: true })]
      assert.equal(
        (await app.fetch('/fn-items/strict-dto-first', { method: 'POST', json: { name: 'Nut', extra: 1 } })).status,
        400,
      );
      const fnDtoFirstOk = await app.fetch('/fn-items/strict-dto-first', { method: 'POST', json: { name: 'Nut' } });
      assert.equal(fnDtoFirstOk.status, 200);
      assert.deepEqual(await fnDtoFirstOk.json(), { isDto: true, name: 'Nut' });

      // 6. defineController pipes: [new ValidationPipe({ forbidNonWhitelisted: true }), ItemDto]
      assert.equal(
        (await app.fetch('/fn-items/strict-pipe-first', { method: 'POST', json: { name: 'Nut', extra: 1 } })).status,
        400,
      );
      const fnPipeFirstOk = await app.fetch('/fn-items/strict-pipe-first', { method: 'POST', json: { name: 'Nut' } });
      assert.equal(fnPipeFirstOk.status, 200);
      assert.deepEqual(await fnPipeFirstOk.json(), { isDto: true, name: 'Nut' });

      // 7. defineController groups & whitelist: false & custom subclass
      assert.equal(
        (await app.fetch('/fn-items/grouped', { method: 'POST', json: { name: 'Nut', code: '12' } })).status,
        400,
      );
      const fnGrpOk = await app.fetch('/fn-items/grouped', {
        method: 'POST',
        json: { name: 'Nut', code: 'ADM-999' },
      });
      assert.equal(fnGrpOk.status, 200);
      assert.deepEqual(await fnGrpOk.json(), { isDto: true, name: 'Nut', code: 'ADM-999' });

      const fnPass = await app.fetch('/fn-items/passthrough', {
        method: 'POST',
        json: { name: 'Nut', extra: 'preserved' },
      });
      assert.equal(fnPass.status, 200);
      assert.deepEqual(await fnPass.json(), { isDto: true, name: 'Nut', extra: 'preserved' });

      assert.equal(
        (await app.fetch('/fn-items/custom', { method: 'POST', json: { name: 'Nut', evil: true } })).status,
        400,
      );
      const fnCustomOk = await app.fetch('/fn-items/custom', { method: 'POST', json: { name: 'Nut' } });
      assert.equal(fnCustomOk.status, 200);
      assert.deepEqual(await fnCustomOk.json(), { isDto: true, name: 'Nut', tagged: true });
      assert.equal(customFnPipeCalls, 2);
    } finally {
      await app.close();
    }
  });

  // ==========================================================================
  // M-9: SsrModule path/exclude matching resolves `..` and guards `%2f`/`%5c`
  //      while cleanly delegating excluded API routes with `%2F` params to next()
  // ==========================================================================
  it('M-9: SsrModule fails closed on traversal/backslash/encoded-slash bypasses in path & exclude, while delegating legitimate %2F API routes to next()', async () => {
    const renderedPaths = [];

    const ApiCtrl = defineController('/api', {
      routes: {
        item: route.get('/items/:id', (ctx) => ({ apiItem: ctx.params.id })),
      },
    });

    const scopedApp = await createServer(
      defineModule({
        name: 'M9ScopedSsrApp',
        imports: [
          SsrModule.forRoot({
            path: '/public/*',
            exclude: ['/admin/*', '/api/*'],
            render: (ctx) => {
              renderedPaths.push(ctx.pathname);
              return { html: `<p>SSR:${ctx.pathname}</p>` };
            },
          }),
        ],
        controllers: [ApiCtrl],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    const globalRendered = [];
    const globalApp = await createServer(
      defineModule({
        name: 'M9GlobalSsrApp',
        imports: [
          SsrModule.forRoot({
            exclude: ['/admin/*', '/api/*'],
            render: (ctx) => {
              globalRendered.push(ctx.pathname);
              return { html: `<p>GLOBAL:${ctx.pathname}</p>` };
            },
          }),
        ],
        controllers: [ApiCtrl],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );

    try {
      // Traversal / encoded-slash / backslash bypass attempts MUST NOT invoke render()
      const scopedBypassPaths = [
        '/public/x/..%2fadmin/panel',
        '/public/..%2fsecret',
        '/public/%2e%2e/admin/panel',
        '/public/foo%5cbar',
        '/public/foo%00bar',
        '/public/%ZZ',
      ];
      for (const p of scopedBypassPaths) {
        const res = await scopedApp.fetch(p);
        assert.equal(res.status, 404, `Scoped SSR bypass ${p} must delegate to next() (404), got ${res.status}`);
      }
      assert.deepEqual(renderedPaths, [], 'None of the scoped bypass attempts may invoke render()');

      const globalBypassPaths = [
        '/x/..%2fadmin/panel',
        '/public/x/..%2fadmin/panel',
        '/api%5csecret',
        '/admin%2fpanel',
        '/%61dmin/panel',
        'http://nulweld.local\\api\\secret',
      ];
      for (const p of globalBypassPaths) {
        const res = await globalApp.fetch(p);
        assert.equal(res.status, 404, `Global SSR bypass ${p} must delegate to next() (404), got ${res.status}`);
      }
      assert.deepEqual(globalRendered, [], 'None of the global bypass attempts may invoke render()');

      // Legitimate excluded API route carrying %2F param delegates cleanly to next() (200, NOT blanket 403!)
      const apiRes1 = await scopedApp.fetch('/api/items/a%2Fb');
      assert.equal(apiRes1.status, 200);
      assert.deepEqual(await apiRes1.json(), { apiItem: 'a/b' });

      const apiRes2 = await globalApp.fetch('/api/items/a%2Fb');
      assert.equal(apiRes2.status, 200);
      assert.deepEqual(await apiRes2.json(), { apiItem: 'a/b' });
      assert.deepEqual(globalRendered, []);

      // Legitimate SSR page under /public/* still renders normally
      const okRes = await scopedApp.fetch('/public/docs/intro');
      assert.equal(okRes.status, 200);
      assert.match(await okRes.text(), /SSR:\/public\/docs\/intro/);
      assert.deepEqual(renderedPaths, ['/public/docs/intro']);
    } finally {
      await scopedApp.close();
      await globalApp.close();
    }
  });

  // ==========================================================================
  // M-10: Origin-stripping regex preserves leading `\` so app.fetch(),
  //       extractRawPathFromUrl(), HTTP/1.1 & HTTP/2 trigger hasUnsafePath()
  // ==========================================================================
  it('M-10: origin-stripping regex stops at backslash so http://host\\path preserves leading backslash and triggers 403 in StaticAssetsModule', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nulweld-m10-'));
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<h1>INDEX</h1>', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'secret.txt'), 'TOP_SECRET', 'utf8');

    let capturedRawUrl = null;
    const app = await createServer(
      defineModule({
        name: 'M10BackslashApp',
        imports: [
          StaticAssetsModule.forRoot({
            root: tmpDir,
          }),
        ],
      }),
      { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
    );
    // Inspect ctx.rawUrl set by app.fetch() before static middleware executes
    app.pipeline.middlewares.unshift({
      fn: (ctx, next) => {
        capturedRawUrl = ctx.rawUrl;
        return next();
      },
    });

    const { port } = await app.listen(0, '127.0.0.1');
    try {
      // 1. Socketless app.fetch() with absolute URL containing leading `\` after authority
      const fetchRes = await app.fetch('http://nulweld.local\\secret.txt');
      assert.equal(capturedRawUrl, '\\secret.txt', 'app.fetch() must preserve leading backslash in ctx.rawUrl');
      assert.equal(fetchRes.status, 403, `Expected 403 for http://nulweld.local\\secret.txt, got ${fetchRes.status}`);

      // 2. Direct createStaticAssetsMiddleware with unstripped absolute ctx.rawUrl exercises extractRawPathFromUrl()
      const staticMw = createStaticAssetsMiddleware({ root: tmpDir });
      const directRes = await staticMw(
        {
          method: 'GET',
          rawUrl: 'http://nulweld.local\\secret.txt',
          url: new URL('http://nulweld.local/secret.txt'),
          request: new Request('http://nulweld.local/secret.txt'),
        },
        async () => new Response('delegated', { status: 404 }),
      );
      assert.equal(directRes.status, 403, 'extractRawPathFromUrl must preserve leading backslash and return 403');

      // 3. Live HTTP/1.1 rejects raw backslash URL (400 from Node HTTP parser or 403 from StaticAssetsModule — never 200!)
      const rawRes = await sendRawHttp1(
        port,
        `GET http://127.0.0.1:${port}\\secret.txt HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
      );
      assert.ok(
        rawRes.statusCode === 400 || rawRes.statusCode === 403,
        `Expected 400 or 403 for raw HTTP/1.1 backslash URL, got ${rawRes.statusCode}`,
      );

      // 4. Live HTTP/2 (h2c) adapter with absolute-form backslash `:path` must never serve 200
      const h2App = await createServer(
        defineModule({
          name: 'M10BackslashH2App',
          imports: [StaticAssetsModule.forRoot({ root: tmpDir })],
        }),
        { adapter: new NodeHttp2Adapter(), accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
      );
      const h2Info = await h2App.listen(0, '127.0.0.1');
      try {
        const h2Outcome = await new Promise((resolve) => {
          const client = http2.connect(h2Info.url);
          client.on('error', () => resolve({ status: 0, rejected: true }));
          const req = client.request({
            ':method': 'GET',
            ':authority': `127.0.0.1:${h2Info.port}`,
            ':path': `http://127.0.0.1:${h2Info.port}\\secret.txt`,
          });
          let status = 0;
          let rejected = false;
          req.on('response', (hdrs) => {
            status = Number(hdrs[':status'] || 0);
          });
          req.on('error', () => {
            rejected = true;
          });
          req.on('close', () => {
            client.close();
            resolve({ status, rejected: rejected || req.rstCode !== 0 });
          });
          req.end();
        });
        assert.ok(
          h2Outcome.rejected || h2Outcome.status === 400 || h2Outcome.status === 403,
          `Expected HTTP/2 backslash URL to be rejected or 400/403, got ${JSON.stringify(h2Outcome)}`,
        );
      } finally {
        await h2App.close({ drainTimeoutMs: 500 });
      }

      // 5. Normal legitimate static file still returns 200
      const okRes = await app.fetch('http://nulweld.local/secret.txt');
      assert.equal(okRes.status, 200);
      assert.equal(await okRes.text(), 'TOP_SECRET');
    } finally {
      await app.close({ drainTimeoutMs: 500 });
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // ==========================================================================
  // L-6: assertNoPrototypePollution() checks own dangerous keys on Arrays
  //      and avoids byte-by-byte scanning of TypedArrays / Buffers / ArrayBuffers
  // ==========================================================================
  it('L-6: assertNoPrototypePollution rejects own dangerous keys on arrays and checks TypedArrays/Buffers in O(1)', () => {
    // 1. Array with own __proto__, constructor, prototype
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const poisonedArr = [1, 2, 3];
      Object.defineProperty(poisonedArr, key, {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
      });
      assert.throws(
        () => assertNoPrototypePollution(poisonedArr, 'test array'),
        (err) => err instanceof BadRequestException && err.message.includes(`"${key}"`),
        `Array with own "${key}" must be rejected`,
      );
    }

    // 2. Large Buffer / Uint8Array / ArrayBuffer / DataView pass quickly without byte-index enumeration
    const bigBuf = Buffer.alloc(4 * 1024 * 1024);
    const bigU8 = new Uint8Array(4 * 1024 * 1024);
    const bigAb = new ArrayBuffer(4 * 1024 * 1024);
    const dv = new DataView(bigAb);

    const t0 = performance.now();
    assert.doesNotThrow(() => assertNoPrototypePollution({ bigBuf, bigU8, bigAb, dv }, 'binary payload'));
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 200, `Binary view check must be O(1) (took ${elapsedMs.toFixed(1)}ms)`);

    // 3. TypedArray / Buffer with own dangerous property is still rejected in O(1)
    const poisonedBuf = Buffer.alloc(16);
    Object.defineProperty(poisonedBuf, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });
    assert.throws(
      () => assertNoPrototypePollution(poisonedBuf, 'buffer'),
      (err) => err instanceof BadRequestException && err.message.includes('"__proto__"'),
    );
  });

  // ==========================================================================
  // L-7: SchedulerService.addInterval() / addCron() reject > 2^31 - 1 ms
  // ==========================================================================
  it('L-7: SchedulerService.addInterval() and addCron() reject intervals/tickMs exceeding 2^31 - 1 ms with RangeError', async () => {
    const MAX_TIMER_MS = 2_147_483_647;
    const scheduler = new SchedulerService();
    try {
      // Boundary value MAX_TIMER_MS is valid
      assert.doesNotThrow(() => scheduler.addInterval('max-ok', MAX_TIMER_MS, () => {}));
      assert.doesNotThrow(() => scheduler.addCron('max-cron-ok', '* * * * *', () => {}, { tickMs: MAX_TIMER_MS }));

      // Exceeding MAX_TIMER_MS throws RangeError (preventing 1ms busy-loop clamping)
      assert.throws(
        () => scheduler.addInterval('overflow-1', MAX_TIMER_MS + 1, () => {}),
        RangeError,
      );
      assert.throws(
        () => scheduler.addInterval('overflow-huge', 1e12, () => {}),
        RangeError,
      );
      assert.throws(
        () => scheduler.addCron('overflow-cron', '* * * * *', () => {}, { tickMs: MAX_TIMER_MS + 1 }),
        RangeError,
      );

      // SchedulerModule.forRoot propagates RangeError for overflowing declarative job
      await assert.rejects(
        () =>
          createServer(
            defineModule({
              name: 'L7OverflowMod',
              imports: [
                SchedulerModule.forRoot({
                  jobs: [{ name: 'bad', intervalMs: MAX_TIMER_MS + 1, handler: () => {} }],
                }),
              ],
            }),
            { accessLog: false, shutdownHooks: false, logger: { level: 'silent' } },
          ),
        RangeError,
      );
    } finally {
      await scheduler.stopAll('test-cleanup');
    }
  });

  // ==========================================================================
  // L-8: TestingModuleBuilder.compile() closes partially initialized resources
  //      when app.init() fails
  // ==========================================================================
  it('L-8: TestingModuleBuilder.compile() closes partially initialized providers and middlewares when app.init() throws', async () => {
    let resourceInitialized = false;
    let resourceDestroyed = false;
    let middlewareClosed = false;

    class ResourceProvider {
      onModuleInit() {
        resourceInitialized = true;
      }
      onModuleDestroy() {
        resourceDestroyed = true;
      }
    }

    class FailingProvider {
      onModuleInit() {
        throw new Error('simulated init failure');
      }
    }

    const closeableMw = (ctx, next) => next();
    closeableMw[Symbol.for('nulweld.middleware.close')] = () => {
      middlewareClosed = true;
    };

    const builder = createTestingModule({
      name: 'L8PartialInitMod',
      providers: [ResourceProvider, FailingProvider],
    })
      .withOptions({ accessLog: false, logger: { level: 'silent' } })
      .use(closeableMw);

    await assert.rejects(() => builder.compile(), /simulated init failure/);
    assert.equal(resourceInitialized, true, 'First provider should have initialized before failure');
    assert.equal(resourceDestroyed, true, 'Partially initialized provider must be destroyed on failed compile()');
    assert.equal(middlewareClosed, true, 'Registered middleware cleanup hook must run on failed compile()');
  });
});
