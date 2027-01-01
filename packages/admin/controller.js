// @ts-check
/**
 * `@nulweld/admin` HTTP controller factory (`createAdminController`) exposing:
 * - Fluent Admin SPA (`GET <path>`, `GET <path>/assets/*assetPath`)
 * - Guard-protected Admin REST API (`<path>/api/meta`, `<path>/api/resources/:slug`, etc.)
 * Zero external dependencies.
 */

import { defineController, inject, route } from '../server/index.js';
import { AdminService } from './service.js';
import {
  assertAdminAuthConfig,
  assertRequestPathSafe,
  buildAdminRouteGuards,
  normalizeAdminMountPath,
  resolveEffectiveBasePath,
} from './security.js';
import { createAdminAssetResponse, createAdminHtmlResponse } from './ui.js';

/**
 * Create the `@nulweld/admin` controller mounted at `options.path` (default `'/admin'`).
 * All `/api/**` routes are protected by the mandatory `authGuard` (unless explicitly
 * running with `allowUnauthenticatedDevOnly: true` outside production).
 *
 * @param {{
 *   path?: string,
 *   title?: string,
 *   authGuard?: any,
 *   allowUnauthenticatedDevOnly?: boolean,
 *   protectUi?: boolean,
 * }} [options]
 */
export function createAdminController(options = {}) {
  assertAdminAuthConfig(options);
  const basePath = normalizeAdminMountPath(options.path);
  const title = String(options.title || 'Nulweld Admin');
  const apiGuards = buildAdminRouteGuards(options.authGuard);
  const uiGuards = options.protectUi ? apiGuards : [];

  return defineController(basePath, {
    name: 'AdminController',
    tags: ['Admin'],
    setup() {
      const adminService = inject(AdminService);

      return {
        // ------------------------------------------------------------------
        // Nulweld UI Fluent Admin SPA & Allowlisted Assets
        // ------------------------------------------------------------------
        spaShell: route.get('/', {
          summary: 'Render Nulweld Admin Fluent SPA',
          guards: uiGuards,
          handler: (ctx) => {
            adminService._assertRuntimeAuthSafe();
            assertRequestPathSafe(ctx, { status: 'forbidden' });
            const effectiveBasePath = resolveEffectiveBasePath(ctx, basePath, '/');
            return createAdminHtmlResponse({ title, basePath: effectiveBasePath });
          },
        }),

        assets: route.get('/assets/*assetPath', {
          summary: 'Serve allowlisted Nulweld Admin static assets',
          guards: uiGuards,
          handler: (ctx) => {
            adminService._assertRuntimeAuthSafe();
            return createAdminAssetResponse(ctx.params.assetPath, ctx);
          },
        }),

        // ------------------------------------------------------------------
        // Auto-Generated Admin REST API (All guarded by `authGuard`)
        // ------------------------------------------------------------------
        getMeta: route.get('/api/meta', {
          summary: 'Introspect registered Admin resources, RBAC permissions, pages, and actions',
          guards: apiGuards,
          handler: (ctx) => adminService.getMeta(ctx),
        }),

        listResources: route.get('/api/resources/:slug', {
          summary: 'List paginated records for a registered Admin resource',
          guards: apiGuards,
          handler: (ctx) => adminService.list(ctx.params.slug, ctx),
        }),

        exportResources: route.get('/api/export/:slug', {
          summary: 'Export filtered records for a registered Admin resource as safe CSV or JSON',
          guards: apiGuards,
          handler: (ctx) => adminService.exportRecords(ctx.params.slug, ctx),
        }),

        createResource: route.post('/api/resources/:slug', {
          summary: 'Create a record for a registered Admin resource',
          status: 201,
          guards: apiGuards,
          handler: (ctx) => adminService.create(ctx.params.slug, ctx),
        }),

        getResourceOne: route.get('/api/resources/:slug/:id', {
          summary: 'Get a single record by primary key with safe projection and relation labels',
          guards: apiGuards,
          handler: (ctx) => adminService.getOne(ctx.params.slug, ctx.params.id, ctx),
        }),

        updateResource: route.patch('/api/resources/:slug/:id', {
          summary: 'Partially update a record for a registered Admin resource',
          guards: apiGuards,
          handler: (ctx) => adminService.update(ctx.params.slug, ctx.params.id, ctx),
        }),

        deleteResource: route.delete('/api/resources/:slug/:id', {
          summary: 'Soft-delete (if supported) or hard-delete a record',
          guards: apiGuards,
          handler: (ctx) => adminService.remove(ctx.params.slug, ctx.params.id, ctx),
        }),

        restoreResource: route.post('/api/resources/:slug/:id/restore', {
          summary: 'Restore a soft-deleted record',
          guards: apiGuards,
          handler: (ctx) => adminService.restore(ctx.params.slug, ctx.params.id, ctx),
        }),

        executeAction: route.post('/api/resources/:slug/actions/:actionId', {
          summary: 'Execute a custom row or bulk Admin action',
          guards: apiGuards,
          handler: (ctx) => adminService.executeAction(ctx.params.slug, ctx.params.actionId, ctx),
        }),
      };
    },
  });
}
