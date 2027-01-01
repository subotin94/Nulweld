// @ts-check
/**
 * `AdminModule.forRoot(...)` dynamic module integrating `@nulweld/admin` into `@nulweld/server`.
 * Enforces mandatory `authGuard` (or explicit non-production `allowUnauthenticatedDevOnly: true`)
 * immediately at configuration time AND on module initialization.
 * Zero external dependencies.
 */

import { DataSource } from '../orm/index.js';
import {
  DATA_SOURCE_TOKEN,
  Logger,
  ModuleRef,
  assertNoPrototypePollution,
  defineModule,
} from '../server/index.js';
import { createAdminController } from './controller.js';
import { ADMIN_OPTIONS, AdminService } from './service.js';
import {
  AdminSecurityError,
  assertAdminAuthConfig,
  createAdminPathSafetyMiddleware,
  normalizeAdminMountPath,
  normalizeOriginString,
} from './security.js';
import { normalizeAdminPages, normalizeAdminResource } from './resource.js';

/**
 * Dynamic NestJS-style `AdminModule` for `@nulweld/server`.
 */
export const AdminModule = {
  /**
   * Configure and mount the Nulweld Admin panel & REST API.
   *
   * @param {{
   *   path?: string,
   *   title?: string,
   *   authGuard?: any,
   *   allowUnauthenticatedDevOnly?: boolean,
   *   protectUi?: boolean,
   *   resources?: any[],
   *   pages?: Array<{
   *     id: string,
   *     label: string,
   *     icon?: string,
   *     description?: string,
   *     component: string,
   *     permission?: boolean | ((ctx: any) => boolean | Promise<boolean>),
   *   }>,
   *   onAudit?: (entry: any) => void | Promise<void>,
   *   dataSource?: any,
   *   defaultPageSize?: number,
   *   maxPageSize?: number,
   *   maxPage?: number,
   *   maxBulkIds?: number,
   *   maxExportRows?: number,
   *   allowedOrigins?: string[],
   *   trustProxy?: boolean,
   *   globalPrefix?: string,
   *   imports?: any[],
   *   global?: boolean,
   * }} [options]
   */
  forRoot(options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('AdminModule.forRoot(options) requires an options object.');
    }
    assertNoPrototypePollution(options, 'AdminModule.forRoot options');

    // Enforce non-negotiable mandatory authGuard invariant immediately!
    assertAdminAuthConfig(options);

    /** @type {string[]} */
    const normalizedAllowedOrigins = [];
    if (options.allowedOrigins !== undefined) {
      if (!Array.isArray(options.allowedOrigins)) {
        throw new AdminSecurityError(
          'Invalid `allowedOrigins` option: expected an array of HTTP(S) origin strings.',
          'ADMIN_INVALID_ALLOWED_ORIGINS'
        );
      }
      for (const rawOrigin of options.allowedOrigins) {
        const norm = normalizeOriginString(rawOrigin);
        if (!norm) {
          throw new AdminSecurityError(
            `Invalid entry in \`allowedOrigins\`: "${String(rawOrigin)}". Expected an explicit HTTP(S) origin (e.g. "https://admin.example.com").`,
            'ADMIN_INVALID_ALLOWED_ORIGINS'
          );
        }
        if (!normalizedAllowedOrigins.includes(norm)) {
          normalizedAllowedOrigins.push(norm);
        }
      }
    }

    const normalizedOptions = {
      path: normalizeAdminMountPath(options.path),
      title: String(options.title || 'Nulweld Admin'),
      authGuard: Array.isArray(options.authGuard) ? Object.freeze([...options.authGuard]) : options.authGuard,
      allowUnauthenticatedDevOnly: Boolean(options.allowUnauthenticatedDevOnly),
      protectUi: Boolean(options.protectUi),
      resources: Array.isArray(options.resources) ? [...options.resources] : [],
      pages: Array.isArray(options.pages) ? [...options.pages] : [],
      onAudit: options.onAudit,
      dataSource: options.dataSource,
      defaultPageSize: options.defaultPageSize,
      maxPageSize: options.maxPageSize,
      maxPage: options.maxPage,
      maxBulkIds: options.maxBulkIds,
      maxExportRows: options.maxExportRows,
      allowedOrigins: normalizedAllowedOrigins,
      trustProxy: Boolean(options.trustProxy),
      globalPrefix: typeof options.globalPrefix === 'string' ? options.globalPrefix : undefined,
    };

    // Fail fast at config time if any resource or page config has invalid slugs, component URLs, or hidden PK
    const seenSlugs = new Set();
    for (const rawRes of normalizedOptions.resources) {
      const res = normalizeAdminResource(rawRes);
      if (seenSlugs.has(res.slug)) {
        throw new Error(`Duplicate admin resource slug "${res.slug}".`);
      }
      seenSlugs.add(res.slug);
    }
    normalizeAdminPages(normalizedOptions.pages);

    const adminController = createAdminController(normalizedOptions);
    const pathSafetyMiddleware = createAdminPathSafetyMiddleware(normalizedOptions.path, {
      globalPrefix: normalizedOptions.globalPrefix,
    });
    const isGlobal = Boolean(options.global);

    const adminServiceProvider = normalizedOptions.dataSource
      ? {
          provide: AdminService,
          inject: [
            ADMIN_OPTIONS,
            { token: ModuleRef, optional: true },
            { token: Logger, optional: true },
          ],
          useFactory: (opts, moduleRef, logger) =>
            new AdminService(opts, opts?.dataSource ?? null, moduleRef, logger),
        }
      : {
          provide: AdminService,
          inject: [
            ADMIN_OPTIONS,
            { token: DATA_SOURCE_TOKEN, optional: true },
            { token: DataSource, optional: true },
            { token: ModuleRef, optional: true },
            { token: Logger, optional: true },
          ],
          useFactory: (opts, dataSourceByToken, dataSourceByClass, moduleRef, logger) =>
            new AdminService(
              opts,
              dataSourceByToken || dataSourceByClass || null,
              moduleRef,
              logger
            ),
        };

    return {
      module: defineModule({
        name: 'AdminModule',
        global: isGlobal,
      }),
      global: isGlobal,
      imports: Array.isArray(options.imports) ? [...options.imports] : [],
      controllers: [adminController],
      middleware: [pathSafetyMiddleware],
      providers: [
        { provide: ADMIN_OPTIONS, useValue: normalizedOptions },
        adminServiceProvider,
      ],
      exports: [ADMIN_OPTIONS, AdminService],
    };
  },
};
