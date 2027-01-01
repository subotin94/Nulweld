// @ts-check
/**
 * `@nulweld/admin` — Opt-in, security-hardened, extendable Nulweld UI Fluent Admin Database Panel
 * for `@nulweld/server`, `@nulweld/orm`, and `@nulweld/schema`.
 * Pure ES Modules. Zero external dependencies.
 */

export { AdminModule } from './module.js';
export { AdminService, ADMIN_OPTIONS } from './service.js';
export {
  ADMIN_RESOURCE_BRAND,
  defineAdminResource,
  normalizeAdminResource,
  buildAdminSchemas,
  sanitizeRecordForResponse,
  escapeCsvCell,
  serializeRecordsToCsv,
} from './resource.js';
export {
  AdminSecurityError,
  assertAdminAuthConfig,
  assertAdminMutationCsrf,
  assertSafeComponentUrl,
  assertSafeSlug,
} from './security.js';
export { createAdminController } from './controller.js';
export {
  renderAdminHtml,
  escapeHtml,
  safeInlineJson,
} from './ui.js';
