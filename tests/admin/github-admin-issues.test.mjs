/**
 * Regression test suite for `@nulweld/admin` grounded in real-world upstream GitHub issues
 * and security advisories across AdminJS, ActiveAdmin, RailsAdmin, and Django Admin.
 *
 * Upstream issues & advisories covered:
 * - SoftwareBrothers/adminjs#1447 (CSRF protection on mutating endpoints incl. Referer defense-in-depth)
 * - SoftwareBrothers/adminjs#1794 (Date-picker / date cell timezone off-by-one shift to previous day)
 * - activeadmin/activeadmin CVE-2023-51763 / GHSA-xhvv-3jww-c487 (CSV formula injection `=`, `+`, `-`, `@`, `\t`, `\r`, `\n`)
 * - activeadmin/activeadmin CVE-2023-50448 / GHSA-356j-hg45-x525 (CSV export leaking hidden / unauthorized fields)
 * - activeadmin/activeadmin#8721 & railsadminteam/rails_admin#3754 (malformed/negative pagination & HPP filter params)
 * - railsadminteam/rails_admin GHSA-qm4x-chm3-xppc (export RBAC bypass) & railsadminteam/rails_admin#3681 (UTF-8 CSV export)
 * - Mass assignment of auto-generated primary keys on POST (bare entity registration without explicit readOnlyFields)
 * - Multi-encoded traversal & double-encoded slash bypass in API path/route-segment/asset guards
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { col, defineEntity, DataSource } from '../../packages/orm/index.js';
import { AuthGuard, AuthModule, JwtService, OrmModule } from '../../packages/server/index.js';
import { createTestingModule } from '../../packages/server/testing.js';
import {
  ADMIN_OPTIONS,
  AdminModule,
  AdminSecurityError,
  AdminService,
  createAdminController,
  defineAdminResource,
  escapeCsvCell,
  serializeRecordsToCsv,
} from '../../packages/admin/index.js';
import {
  assertAdminMutationCsrf,
  assertSafeRouteSegment,
  hasUnsafeApiPath,
  normalizeAdminMountPath,
} from '../../packages/admin/security.js';
import { createAdminAssetResponse, createAdminHtmlResponse } from '../../packages/admin/ui.js';
import { formatDisplayValue, toDateInputValue } from '../../packages/admin/client/admin-app.js';

const JWT_SECRET = 'github-admin-issues-test-secret-32-chars!!';

describe('@nulweld/admin — Real-World GitHub Issue & Advisory Regressions', () => {
  // --------------------------------------------------------------------------
  // 1. Mass Assignment of Auto-Generated Primary Keys on POST
  //    Ref: SoftwareBrothers/adminjs & Rails/Django Admin mass-assignment advisories
  // --------------------------------------------------------------------------
  it('automatically treats auto-increment and generated primary keys as readOnly on POST while keeping natural PKs writable', async () => {
    const AutoIntEntity = defineEntity({
      name: 'Ticket',
      table: 'tickets',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        title: col.varchar(120).notNull(),
        internalNote: col.varchar(120).default('default-note'),
      },
    });

    const AutoUuidEntity = defineEntity({
      name: 'Invoice',
      table: 'invoices',
      columns: {
        id: col.uuid().primaryKey().generated('uuid'),
        reference: col.varchar(64).notNull(),
      },
    });

    const NaturalPkEntity = defineEntity({
      name: 'CountryCode',
      table: 'country_codes',
      columns: {
        code: col.varchar(8).primaryKey(),
        name: col.varchar(64).notNull(),
      },
    });

    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          synchronize: true,
          entities: [AutoIntEntity, AutoUuidEntity, NaturalPkEntity],
        }),
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          // Bare entity registration (no explicit readOnlyFields: ['id']) + snake_case DB column readOnly check
          resources: [
            defineAdminResource(AutoIntEntity, { readOnlyFields: ['internalNote'] }),
            AutoUuidEntity,
            NaturalPkEntity,
          ],
        }),
      ],
    }).compile();

    try {
      // 1a. Auto-increment int PK cannot be forged on POST even when readOnlyFields omits 'id'
      const postTicket = await mod.request('/admin/api/resources/tickets', {
        method: 'POST',
        json: {
          id: 999999,
          title: 'Legit ticket',
          internalNote: 'attacker-prop',
          internal_note: 'attacker-db-col',
        },
      });
      assert.equal(postTicket.status, 201);
      assert.notEqual(postTicket.json.data.id, 999999, 'Auto-increment PK must be stripped on POST');
      assert.equal(postTicket.json.data.id, 1);
      assert.equal(postTicket.json.data.internalNote, 'default-note');

      // 1b. Generated UUID PK cannot be forged on POST even when bare entity is registered
      const forgedUuid = '00000000-0000-4000-8000-000000000099';
      const postInv = await mod.request('/admin/api/resources/invoices', {
        method: 'POST',
        json: { id: forgedUuid, reference: 'INV-001' },
      });
      assert.equal(postInv.status, 201);
      assert.notEqual(postInv.json.data.id, forgedUuid, 'Generated UUID PK must be stripped on POST');

      // 1c. Meta marks auto-generated PKs readOnly while natural PKs stay writable on create
      const metaRes = await mod.request('/admin/api/meta');
      assert.equal(metaRes.status, 200);
      const ticketsMeta = metaRes.json.resources.find((r) => r.slug === 'tickets');
      const invoicesMeta = metaRes.json.resources.find((r) => r.slug === 'invoices');
      const countriesMeta = metaRes.json.resources.find((r) => r.slug === 'country_codes');
      assert.ok(ticketsMeta.readOnlyFields.includes('id'));
      assert.ok(invoicesMeta.readOnlyFields.includes('id'));
      assert.equal(countriesMeta.readOnlyFields.includes('code'), false);

      // 1d. Natural non-generated PK remains writable on POST and immutable on PATCH
      const postCountry = await mod.request('/admin/api/resources/country_codes', {
        method: 'POST',
        json: { code: 'US', name: 'United States' },
      });
      assert.equal(postCountry.status, 201);
      assert.equal(postCountry.json.data.code, 'US');

      const patchCountry = await mod.request('/admin/api/resources/country_codes/US', {
        method: 'PATCH',
        json: { code: 'CA', name: 'USA' },
      });
      assert.equal(patchCountry.status, 200);
      assert.equal(patchCountry.json.data.code, 'US', 'Natural PK must still be immutable on PATCH');
      assert.equal(patchCountry.json.data.name, 'USA');
    } finally {
      await mod.close();
    }
  });

  // --------------------------------------------------------------------------
  // 2. Multi-Encoded Path Traversal & Double-Encoded Slash Bypass + CSP form-action
  //    Ref: path-traversal hardening in admin API & asset endpoints
  // --------------------------------------------------------------------------
  it('blocks double-encoded slashes (%252f), 5x+ multi-encoded traversal, and sets form-action self in CSP', () => {
    // Double-encoded slash & backslash must be caught by hasUnsafeApiPath and assertSafeRouteSegment
    assert.equal(hasUnsafeApiPath('/admin/api/resources/users/foo%252fbar'), true);
    assert.equal(hasUnsafeApiPath('/admin/api/resources/users/foo%255cbar'), true);
    assert.equal(hasUnsafeApiPath('/admin/api/resources/users/foo%2500bar'), true);
    // 5x-encoded `..` must NOT slip past the decode loop
    assert.equal(hasUnsafeApiPath('/admin/api/resources/users/%252525252e%252525252e/secret'), true);
    assert.equal(hasUnsafeApiPath('/admin/api/resources/users/urn:order:123'), false);

    assert.throws(() => assertSafeRouteSegment('foo%252fbar', 'record id'));
    assert.throws(() => assertSafeRouteSegment('%252525252e%252525252e', 'record id'));

    // Direct createAdminAssetResponse rejects double-encoded traversal with 403 (not 404)
    assert.throws(
      () => createAdminAssetResponse('%252e%252e%252fpackage.json', { rawUrl: '/admin/assets/%252e%252e%252fpackage.json' }),
      (err) => err && err.status === 403
    );

    // Admin SPA HTML CSP enforces `form-action 'self'`
    const htmlRes = createAdminHtmlResponse({ title: 'Admin', basePath: '/admin' });
    const csp = htmlRes.headers.get('content-security-policy') || '';
    assert.match(csp, /form-action 'self'/);
  });

  // --------------------------------------------------------------------------
  // 3. CSRF Protection — Cross-Origin / Malformed Referer Fallback When Origin Is Absent
  //    Ref: SoftwareBrothers/adminjs#1447 & Django CsrfViewMiddleware
  // --------------------------------------------------------------------------
  it('rejects cross-origin or malformed Referer on mutations when Origin is absent (adminjs#1447)', () => {
    const makeCtx = (headers) => {
      const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
      return {
        method: 'POST',
        url: new URL('https://admin.example.com/admin/api/resources/orders'),
        body: { title: 'x' },
        getHeader: (name) => lower[String(name).toLowerCase()] ?? null,
      };
    };

    // Cross-origin Referer with no Origin / Sec-Fetch-Site must be blocked (403)
    assert.throws(
      () =>
        assertAdminMutationCsrf(
          makeCtx({
            'content-type': 'application/json',
            referer: 'https://evil.example/csrf.html',
          })
        ),
      (err) => err && err.status === 403
    );

    // Malformed / javascript: Referer with no Origin must also be blocked (403)
    assert.throws(
      () =>
        assertAdminMutationCsrf(
          makeCtx({
            'content-type': 'application/json',
            referer: 'javascript:alert(1)',
          })
        ),
      (err) => err && err.status === 403
    );

    // Cross-origin Referer on cookie-authenticated request even with X-Nulweld-Admin: 1 must still be blocked
    assert.throws(
      () =>
        assertAdminMutationCsrf(
          makeCtx({
            'content-type': 'application/json',
            cookie: 'sid=abc',
            'x-nulweld-admin': '1',
            referer: 'https://evil.example/page',
          })
        ),
      (err) => err && err.status === 403
    );

    // Same-origin Referer with no cookies succeeds
    assert.doesNotThrow(() =>
      assertAdminMutationCsrf(
        makeCtx({
          'content-type': 'application/json',
          referer: 'https://admin.example.com/admin',
        })
      )
    );

    // Explicitly allowedOrigins Referer succeeds
    assert.doesNotThrow(() =>
      assertAdminMutationCsrf(
        makeCtx({
          'content-type': 'application/json',
          referer: 'https://portal.example.com/dashboard',
        }),
        { allowedOrigins: ['https://portal.example.com'] }
      )
    );

    // Cookie-authenticated mutation with same-origin Referer STILL requires X-Nulweld-Admin: 1 or Origin/Sec-Fetch-Site
    assert.throws(
      () =>
        assertAdminMutationCsrf(
          makeCtx({
            'content-type': 'application/json',
            cookie: 'sid=abc',
            referer: 'https://admin.example.com/admin',
          })
        ),
      (err) => err && err.status === 403
    );
  });

  // --------------------------------------------------------------------------
  // 4. Pagination & Query Parameter Pollution Hardening
  //    Ref: activeadmin/activeadmin#8721 & railsadminteam/rails_admin#3754
  // --------------------------------------------------------------------------
  it('rejects negative/zero/non-integer pageSize/limit, repeated HPP params, and excessive filter keys', async () => {
    const ItemEntity = defineEntity({
      name: 'Item',
      table: 'items',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        name: col.varchar(64).notNull(),
      },
    });

    const mod = await createTestingModule({
      imports: [
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [ItemEntity] }),
        AdminModule.forRoot({
          allowUnauthenticatedDevOnly: true,
          maxPageSize: 2,
          resources: [ItemEntity],
        }),
      ],
    }).compile();

    try {
      const ds = mod.get(DataSource);
      const repo = ds.getRepository(ItemEntity);
      await repo.insert({ name: 'One' });
      await repo.insert({ name: 'Two' });
      await repo.insert({ name: 'Three' });

      // Invalid / negative / zero / fractional / non-numeric pageSize & limit -> 400
      for (const qs of [
        'pageSize=0',
        'pageSize=-5',
        'pageSize=abc',
        'pageSize=1.5',
        'pageSize=1e30',
        'limit=0',
        'limit=-1',
        'limit=NaN',
      ]) {
        const res = await mod.request(`/admin/api/resources/items?${qs}`);
        assert.equal(res.status, 400, `Expected 400 for ?${qs}, got ${res.status}`);
      }

      // Repeated HPP query params -> 400
      for (const qs of [
        'page=1&page=2',
        'pageSize=1&pageSize=2',
        'limit=1&limit=2',
        'sortBy=id&sortBy=name',
        'sortDir=ASC&sortDir=DESC',
      ]) {
        const res = await mod.request(`/admin/api/resources/items?${qs}`);
        assert.equal(res.status, 400, `Expected 400 for repeated HPP ?${qs}, got ${res.status}`);
      }

      // Valid positive pageSize > maxPageSize is safely clamped to maxPageSize (2)
      const clamped = await mod.request('/admin/api/resources/items?limit=5000');
      assert.equal(clamped.status, 200);
      assert.equal(clamped.json.pageSize, 2);
      assert.equal(clamped.json.items.length, 2);

      // Excessive filter keys (> 50) rejected with 400
      const manyFilters = {};
      for (let i = 0; i < 55; i++) manyFilters[`col_${i}`] = 'x';
      const tooMany = await mod.request(
        `/admin/api/resources/items?filters=${encodeURIComponent(JSON.stringify(manyFilters))}`
      );
      assert.equal(tooMany.status, 400);
    } finally {
      await mod.close();
    }
  });

  // --------------------------------------------------------------------------
  // 5. RBAC-Protected CSV/JSON Export + OWASP CWE-1236 CSV Formula Injection Defense
  //    Ref: activeadmin CVE-2023-51763 (GHSA-xhvv-3jww-c487), activeadmin CVE-2023-50448
  //         (GHSA-356j-hg45-x525), rails_admin GHSA-qm4x-chm3-xppc & #3681
  // --------------------------------------------------------------------------
  it('neutralizes CSV formula injection (=, +, -, @, tab, CR, LF, leading whitespace) and enforces RBAC + hiddenFields + row cap on /api/export/:slug', async () => {
    // Unit-level OWASP CWE-1236 checks on escapeCsvCell()
    assert.equal(escapeCsvCell('=1+1'), `"'=1+1"`.slice(1, -1));
    assert.equal(escapeCsvCell(`=cmd|'/c calc'!A0`), `'=cmd|'/c calc'!A0`);
    assert.equal(escapeCsvCell('+2+3'), `'+2+3`);
    assert.equal(escapeCsvCell('-1+1'), `'-1+1`);
    assert.equal(escapeCsvCell('@SUM(A1:A2)'), `'@SUM(A1:A2)`);
    assert.equal(escapeCsvCell('\t=1+1'), `'\t=1+1`);
    assert.equal(escapeCsvCell('\r=1+1'), `"'` + '\r=1+1"');
    assert.equal(escapeCsvCell('\n+1+1'), `"'` + '\n+1+1"');
    assert.equal(escapeCsvCell('   =HYPERLINK("https://evil.example","Click")'), `"'   =HYPERLINK(""https://evil.example"",""Click"")"`);
    assert.equal(escapeCsvCell('\uFEFF=1+1'), `'\uFEFF=1+1`);
    assert.equal(escapeCsvCell(-42.5), '-42.5'); // pure finite number stays numeric
    assert.equal(escapeCsvCell('safe, "quoted"'), '"safe, ""quoted"""');

    const CustomerEntity = defineEntity({
      name: 'ExportCustomer',
      table: 'export_customers',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        name: col.varchar(128).notNull(),
        notes: col.text().nullable(),
        passwordHash: col.varchar(128).select(false).default('TOP_SECRET_HASH'),
        apiSecret: col.varchar(128).default('TOP_SECRET_API_KEY'),
      },
    });

    const audits = [];
    const mod = await createTestingModule({
      imports: [
        AuthModule.forRoot({ jwt: { secret: JWT_SECRET, algorithm: 'HS256', expiresIn: '1h' } }),
        OrmModule.forRoot({ type: 'sqlite', database: ':memory:', synchronize: true, entities: [CustomerEntity] }),
        AdminModule.forRoot({
          authGuard: AuthGuard,
          maxExportRows: 2,
          onAudit: (entry) => audits.push(entry),
          resources: [
            defineAdminResource(CustomerEntity, {
              slug: 'customers',
              hiddenFields: ['apiSecret'],
              permissions: {
                canView: (ctx) => ctx.user?.role === 'ADMIN',
              },
            }),
          ],
        }),
      ],
    }).compile();

    try {
      const ds = mod.get(DataSource);
      const jwt = mod.get(JwtService);
      const adminTok = `Bearer ${jwt.sign({ id: 'adm-1', role: 'ADMIN' })}`;
      const viewerTok = `Bearer ${jwt.sign({ id: 'usr-1', role: 'VIEWER' })}`;

      const repo = ds.getRepository(CustomerEntity);
      await repo.insert({ name: `=cmd|'/c calc'!A0`, notes: '+HYPERLINK("http://evil")', apiSecret: 'SECRET_1' });
      await repo.insert({ name: '@SUM(1+1)', notes: '\t-2+3', apiSecret: 'SECRET_2' });
      await repo.insert({ name: 'Normal Corp', notes: 'Safe note', apiSecret: 'SECRET_3' });

      // 1. Unauthenticated -> 401
      const unauth = await mod.request('/admin/api/export/customers');
      assert.equal(unauth.status, 401);

      // 2. Unauthorized role (canView: false) -> 403 (rails_admin GHSA-qm4x-chm3-xppc)
      const forbidden = await mod.request('/admin/api/export/customers', {
        headers: { authorization: viewerTok },
      });
      assert.equal(forbidden.status, 403);

      // 3. Unregistered entity -> 404
      const unknown = await mod.request('/admin/api/export/nonexistent', {
        headers: { authorization: adminTok },
      });
      assert.equal(unknown.status, 404);

      // 4. Hidden-field filter on export -> 400 (anti-enumeration)
      const hiddenFilter = await mod.request('/admin/api/export/customers?filter[apiSecret]=SECRET_1', {
        headers: { authorization: adminTok },
      });
      assert.equal(hiddenFilter.status, 400);

      // 5. Invalid format -> 400
      const badFmt = await mod.request('/admin/api/export/customers?format=xml', {
        headers: { authorization: adminTok },
      });
      assert.equal(badFmt.status, 400);

      // 6. CSV export: UTF-8 content-type (rails_admin#3681), capped at maxExportRows=2, zero hiddenFields, formulas neutralized
      const csvRes = await mod.request('/admin/api/export/customers?sortBy=id&sortDir=ASC', {
        headers: { authorization: adminTok },
      });
      assert.equal(csvRes.status, 200);
      assert.equal(csvRes.headers.get('content-type'), 'text/csv; charset=utf-8');
      assert.equal(csvRes.headers.get('content-disposition'), 'attachment; filename="customers.csv"');
      assert.equal(csvRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(csvRes.headers.get('x-admin-export-truncated'), 'true');
      assert.equal(csvRes.text.includes('passwordHash'), false, 'select(false) column must never leak to CSV');
      assert.equal(csvRes.text.includes('apiSecret'), false, 'hiddenFields column must never leak to CSV');
      assert.equal(csvRes.text.includes('SECRET_1'), false);
      assert.equal(csvRes.text.includes('TOP_SECRET_HASH'), false);

      const csvLines = csvRes.text.trim().split('\r\n');
      assert.equal(csvLines.length, 3, '1 header + 2 bounded rows (maxExportRows=2)');
      assert.equal(csvLines[0], 'id,name,notes');
      assert.ok(csvLines[1].includes(`'=cmd|'/c calc'!A0`), 'Leading = formula must be neutralized');
      assert.ok(csvLines[1].includes(`"'+HYPERLINK(""http://evil"")"`), 'Leading + formula must be neutralized');
      assert.ok(csvLines[2].includes(`'@SUM(1+1)`), 'Leading @ formula must be neutralized');
      assert.ok(csvLines[2].includes(`'\t-2+3`), 'Leading tab formula must be neutralized');

      // 7. JSON export also enforces hiddenFields & maxExportRows
      const jsonRes = await mod.request('/admin/api/export/customers?format=json&sortBy=id&sortDir=ASC', {
        headers: { authorization: adminTok },
      });
      assert.equal(jsonRes.status, 200);
      assert.equal(jsonRes.headers.get('content-disposition'), 'attachment; filename="customers.json"');
      assert.equal(jsonRes.json.count, 2);
      assert.equal(jsonRes.json.truncated, true);
      assert.equal(jsonRes.text.includes('SECRET_1'), false);
      assert.equal(jsonRes.text.includes('TOP_SECRET_HASH'), false);

      // 8. Audit trail recorded export actions
      const exportAudits = audits.filter((a) => a.action === 'export');
      assert.equal(exportAudits.length, 2);
      assert.equal(exportAudits[0].after.format, 'csv');
      assert.equal(exportAudits[1].after.format, 'json');

      // 9. Direct serializeRecordsToCsv strips hiddenFields even from raw entity objects
      const directCsv = serializeRecordsToCsv(
        {
          visibleColumns: [{ propertyName: 'id', columnName: 'id' }, { propertyName: 'name', columnName: 'name' }],
          hiddenFields: new Set(['apiSecret']),
          hiddenColumnNames: new Set(['api_secret']),
        },
        [{ id: 1, name: '=1+1', apiSecret: 'NEVER_LEAK' }]
      );
      assert.equal(directCsv.includes('NEVER_LEAK'), false);
      assert.ok(directCsv.includes("'=1+1"));
    } finally {
      await mod.close();
    }
  });

  // --------------------------------------------------------------------------
  // 6. Date Display Timezone Off-By-One Bug
  //    Ref: SoftwareBrothers/adminjs#1794 ("Date-Picker pick the previous date")
  // --------------------------------------------------------------------------
  it('preserves calendar dates without shifting backwards across UTC offsets (adminjs#1794)', () => {
    // Positive UTC offset ISO date-time string must NOT shift to previous day (2026-06-14)
    assert.equal(toDateInputValue('2026-06-15T00:00:00+02:00'), '2026-06-15');
    assert.equal(formatDisplayValue('2026-06-15T00:00:00+02:00', { kind: 'date' }), '2026-06-15');
    assert.equal(formatDisplayValue('2026-06-15', { kind: 'date' }), '2026-06-15');
    assert.equal(formatDisplayValue('2026-06-15T00:00:00.000Z', { kind: 'date' }), '2026-06-15');
  });

  // --------------------------------------------------------------------------
  // 7. [M-17] AdminModule.forRoot({ ..., global: true }) imported BEFORE OrmModule.forRoot()
  //    must resolve async DataSource cleanly without throwing synchronous inject() error
  // --------------------------------------------------------------------------
  it('[M-17] boots cleanly when AdminModule.forRoot({ global: true }) is imported before OrmModule.forRoot() / forRootAsync()', async () => {
    const OrderEntity = defineEntity({
      name: 'BootOrder',
      table: 'boot_orders',
      columns: {
        id: col.int().primaryKey().autoIncrement(),
        code: col.varchar(32).notNull(),
      },
    });

    const allowAllGuard = () => true;

    // 7a. AdminModule.forRoot({ global: true }) imported BEFORE OrmModule.forRoot()
    const modSyncOrm = await createTestingModule({
      imports: [
        AdminModule.forRoot({
          authGuard: allowAllGuard,
          global: true,
          resources: [OrderEntity],
        }),
        OrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          synchronize: true,
          entities: [OrderEntity],
        }),
      ],
    }).compile();

    try {
      const created = await modSyncOrm.request('/admin/api/resources/boot_orders', {
        method: 'POST',
        json: { code: 'ORD-001' },
      });
      assert.equal(created.status, 201);
      assert.equal(created.json.data.code, 'ORD-001');

      const listed = await modSyncOrm.request('/admin/api/resources/boot_orders');
      assert.equal(listed.status, 200);
      assert.equal(listed.json.total, 1);
      assert.equal(listed.json.items[0].code, 'ORD-001');
    } finally {
      await modSyncOrm.close();
    }

    // 7b. AdminModule.forRoot({ global: true }) imported BEFORE OrmModule.forRootAsync()
    const modAsyncOrm = await createTestingModule({
      imports: [
        AdminModule.forRoot({
          authGuard: allowAllGuard,
          global: true,
          resources: [OrderEntity],
        }),
        OrmModule.forRootAsync({
          useFactory: async () => {
            await Promise.resolve();
            return {
              type: 'sqlite',
              database: ':memory:',
              synchronize: true,
              entities: [OrderEntity],
            };
          },
        }),
      ],
    }).compile();

    try {
      const created = await modAsyncOrm.request('/admin/api/resources/boot_orders', {
        method: 'POST',
        json: { code: 'ORD-ASYNC' },
      });
      assert.equal(created.status, 201);
      assert.equal(created.json.data.code, 'ORD-ASYNC');
    } finally {
      await modAsyncOrm.close();
    }

    // 7c. Explicit dataSource option + global: true imported before OrmModule still prefers explicit DS
    const explicitDs = new DataSource({
      type: 'sqlite',
      database: ':memory:',
      synchronize: true,
      entities: [OrderEntity],
    });
    await explicitDs.initialize();
    const modExplicitDs = await createTestingModule({
      imports: [
        AdminModule.forRoot({
          authGuard: allowAllGuard,
          global: true,
          dataSource: explicitDs,
          resources: [OrderEntity],
        }),
        OrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          synchronize: true,
          entities: [OrderEntity],
        }),
      ],
    }).compile();

    try {
      const svc = modExplicitDs.get(AdminService);
      assert.equal(svc.getDataSource(), explicitDs);

      // 7d. Standalone `new AdminService(options)` remains backward-compatible outside DI
      const standaloneWithOptDs = new AdminService({
        path: '/admin',
        resources: [OrderEntity],
        dataSource: explicitDs,
      });
      assert.equal(standaloneWithOptDs.getDataSource(), explicitDs);

      const standaloneWithArgDs = new AdminService(
        { path: '/admin', resources: [OrderEntity] },
        explicitDs
      );
      assert.equal(standaloneWithArgDs.getDataSource(), explicitDs);

      const standaloneNoDs = new AdminService({ path: '/admin', resources: [OrderEntity] });
      assert.throws(() => standaloneNoDs.getDataSource(), /AdminModule requires a configured/);
    } finally {
      await modExplicitDs.close();
      await explicitDs.destroy();
    }
  });
});

describe('@nulweld/admin — Review Findings Regressions (M-22)', () => {
  it('[M-22] neutralizes C0/DEL control-character, zero-width, directional format, and whitespace-before-tab/CR/LF formula prefixes in escapeCsvCell()', () => {
    const formulaPayloads = [
      '\x00=1+1',
      '\x01+2+3',
      '\x0b-1+1',
      '\x1f@SUM(A1:A2)',
      '\x7f=cmd|\'/c calc\'!A0',
      '\u200c=1+1',
      '\u200d+1+1',
      '\u200e-1+1',
      '\u200f@SUM(1)',
      '\u202a=1+1',
      '\u202e=1+1',
      '\u2060=1+1',
      '\u2066+1+1',
      '\u2069-1+1',
      ' \t=1+1',
      '\u200c\t=1+1',
      ' \r=1+1',
      ' \n+1+1',
    ];

    for (const payload of formulaPayloads) {
      const encoded = escapeCsvCell(payload);
      const unwrapped = encoded.startsWith('"') && encoded.endsWith('"')
        ? encoded.slice(1, -1).replace(/""/g, '"')
        : encoded;
      assert.equal(
        unwrapped.startsWith(`'${payload}`),
        true,
        `CSV formula payload ${JSON.stringify(payload)} must be prefixed with single quote, got ${JSON.stringify(encoded)}`
      );
    }

    // Benign strings without formula triggers remain unprefixed
    assert.equal(escapeCsvCell('  normal text'), '  normal text');
    assert.equal(escapeCsvCell('\u200chello'), '\u200chello');
    assert.equal(escapeCsvCell('a=b'), 'a=b');
  });

  it('[L-12] validates mount paths in normalizeAdminMountPath(), AdminModule.forRoot(), createAdminController(), and AdminService', () => {
    const allowAllGuard = () => true;

    // 1. Non-string paths throw TypeError across all entry points
    for (const nonStringPath of [123, true, {}, ['/admin']]) {
      assert.throws(() => normalizeAdminMountPath(nonStringPath), TypeError);
      assert.throws(
        () => AdminModule.forRoot({ path: /** @type {any} */ (nonStringPath), authGuard: allowAllGuard }),
        TypeError
      );
      assert.throws(
        () => createAdminController({ path: /** @type {any} */ (nonStringPath), authGuard: allowAllGuard }),
        TypeError
      );
      assert.throws(
        () => new AdminService({ path: /** @type {any} */ (nonStringPath), resources: [] }),
        TypeError
      );
    }

    // 2. Unsafe mount paths throw AdminSecurityError across all entry points
    const unsafePaths = [
      '   ',
      '\u00a0',
      '/admin/../x',
      '/admin/%2e%2e/x',
      '/admin/%252e%252e/x',
      '/admin?foo=1',
      '/admin#section',
      'http://evil.com/admin',
      'javascript:alert(1)',
      '//evil.com/admin',
      '/admin//sub',
      '/admin\\sub',
      '\r\n/admin',
      '/admin\t',
      '/admin\x00',
      '/admin\x7f',
    ];
    for (const badPath of unsafePaths) {
      assert.throws(
        () => normalizeAdminMountPath(badPath),
        (err) => err instanceof AdminSecurityError && err.code === 'ADMIN_UNSAFE_MOUNT_PATH',
        `normalizeAdminMountPath(${JSON.stringify(badPath)}) must throw AdminSecurityError`
      );
      assert.throws(
        () => AdminModule.forRoot({ path: badPath, authGuard: allowAllGuard }),
        (err) => err instanceof AdminSecurityError && err.code === 'ADMIN_UNSAFE_MOUNT_PATH',
        `AdminModule.forRoot({ path: ${JSON.stringify(badPath)} }) must throw AdminSecurityError`
      );
      assert.throws(
        () => createAdminController({ path: badPath, authGuard: allowAllGuard }),
        (err) => err instanceof AdminSecurityError && err.code === 'ADMIN_UNSAFE_MOUNT_PATH',
        `createAdminController({ path: ${JSON.stringify(badPath)} }) must throw AdminSecurityError`
      );
      assert.throws(
        () => new AdminService({ path: badPath, resources: [] }),
        (err) => err instanceof AdminSecurityError && err.code === 'ADMIN_UNSAFE_MOUNT_PATH',
        `new AdminService({ path: ${JSON.stringify(badPath)} }) must throw AdminSecurityError`
      );
    }

    // 3. Valid mount paths normalize cleanly across all entry points
    const validCases = [
      [undefined, '/admin'],
      [null, '/admin'],
      ['', '/admin'],
      ['/admin', '/admin'],
      ['/ops/admin/', '/ops/admin'],
      ['/', '/'],
    ];
    for (const [input, expected] of validCases) {
      assert.equal(normalizeAdminMountPath(input), expected);

      const dynMod = AdminModule.forRoot({
        path: /** @type {any} */ (input),
        authGuard: allowAllGuard,
      });
      const optsProvider = dynMod.providers.find(
        (p) => p && typeof p === 'object' && 'provide' in p && p.provide === ADMIN_OPTIONS
      );
      assert.equal(optsProvider.useValue.path, expected);

      const ctrl = createAdminController({
        path: /** @type {any} */ (input),
        authGuard: allowAllGuard,
      });
      assert.equal(ctrl.prefix, expected);

      const svc = new AdminService({ path: /** @type {any} */ (input), resources: [] });
      assert.equal(svc.basePath, expected);
    }
  });
});
