import type { DataSource, EntityMetadata, Repository } from '../orm/index.js';
import type { DynamicModule, ExecutionContext, InjectionToken, Logger, ModuleRef } from '../server/index.js';

export declare const ADMIN_OPTIONS: InjectionToken<AdminModuleOptions>;
export declare const ADMIN_RESOURCE_BRAND: unique symbol;

export declare class AdminSecurityError extends Error {
  readonly code: string;
  constructor(message: string, code?: string);
}

export type AdminPermissionCheck =
  | boolean
  | ((ctx: ExecutionContext) => boolean | Promise<boolean>);

export interface AdminResourcePermissions {
  canView?: AdminPermissionCheck;
  canCreate?: AdminPermissionCheck;
  canEdit?: AdminPermissionCheck;
  canDelete?: AdminPermissionCheck;
  canRestore?: AdminPermissionCheck;
}

export interface AdminResourceHooks<T = Record<string, any>> {
  beforeCreate?: (data: Partial<T>, ctx: ExecutionContext) => Partial<T> | void | Promise<Partial<T> | void>;
  afterCreate?: (record: T, ctx: ExecutionContext) => void | Promise<void>;
  beforeUpdate?: (data: Partial<T>, ctx: ExecutionContext, existing: T) => Partial<T> | void | Promise<Partial<T> | void>;
  afterUpdate?: (record: T, ctx: ExecutionContext, before: T) => void | Promise<void>;
  beforeDelete?: (record: T, ctx: ExecutionContext) => void | Promise<void>;
  afterDelete?: (record: T, ctx: ExecutionContext) => void | Promise<void>;
  beforeRestore?: (record: T, ctx: ExecutionContext) => void | Promise<void>;
  afterRestore?: (record: T, ctx: ExecutionContext) => void | Promise<void>;
}

export interface AdminActionContext<T = Record<string, any>> {
  id?: string | number | bigint;
  ids?: Array<string | number | bigint>;
  record?: T;
  records?: T[];
  payload?: any;
  ctx: ExecutionContext;
  dataSource: DataSource;
  repository: Repository<T>;
  resource: NormalizedAdminResource;
}

export interface AdminActionConfig<T = Record<string, any>> {
  id: string;
  label: string;
  scope?: 'row' | 'bulk';
  icon?: string;
  variant?: 'default' | 'primary' | 'danger' | 'warning' | 'success';
  confirm?: string | boolean;
  allowDeleted?: boolean;
  maxBulkIds?: number;
  permission?: boolean | ((ctx: ExecutionContext) => boolean | Promise<boolean>);
  handler: (params: AdminActionContext<T>) => any | Promise<any>;
}

export type AdminFieldWidget =
  | 'text'
  | 'textarea'
  | 'number'
  | 'select'
  | 'checkbox'
  | 'date'
  | 'datetime'
  | 'json'
  | 'email'
  | 'url'
  | 'relation'
  | 'readonly';

export interface AdminFieldOption {
  label: string;
  value: any;
}

export interface AdminFieldConfig {
  label?: string;
  widget?: AdminFieldWidget | string;
  options?: Array<string | number | AdminFieldOption>;
  placeholder?: string;
  helpText?: string;
  cellComponent?: string;
  inputComponent?: string;
  sortable?: boolean;
  filterable?: boolean;
  readOnly?: boolean;
}

export interface AdminResourceConfig<T = Record<string, any>> {
  slug?: string;
  label?: string;
  singularLabel?: string;
  icon?: string;
  description?: string;
  displayField?: keyof T & string | string;
  hiddenFields?: Array<(keyof T & string) | string>;
  readOnlyFields?: Array<(keyof T & string) | string>;
  searchableFields?: Array<(keyof T & string) | string>;
  listColumns?: Array<(keyof T & string) | string>;
  defaultSort?: {
    field: (keyof T & string) | string;
    dir?: 'ASC' | 'DESC';
  };
  permissions?: AdminResourcePermissions;
  hooks?: AdminResourceHooks<T>;
  actions?: Array<AdminActionConfig<T>>;
  fields?: Record<string, AdminFieldConfig>;
}

export interface AdminResourceDescriptor<T = Record<string, any>> {
  readonly [ADMIN_RESOURCE_BRAND]: true;
  readonly entity: any;
  readonly config: AdminResourceConfig<T>;
}

export interface AdminPageConfig {
  id: string;
  label: string;
  icon?: string;
  description?: string;
  component: string;
  permission?: AdminPermissionCheck;
}

export interface AdminAuditEntry {
  actor: Record<string, any> | null;
  resource: string;
  entity: string;
  action: 'create' | 'update' | 'delete' | 'restore' | 'export' | `action:${string}`;
  recordId: any;
  before: Record<string, any> | Array<Record<string, any>> | null;
  after: any;
  soft?: boolean;
  timestamp: string;
  requestId: string | null;
}

export type AdminGuardLike =
  | (new (...args: any[]) => { canActivate(ctx: ExecutionContext): boolean | Promise<boolean> })
  | { canActivate(ctx: ExecutionContext): boolean | Promise<boolean> }
  | ((ctx: ExecutionContext) => boolean | Promise<boolean>);

export interface AdminModuleOptions {
  path?: string;
  title?: string;
  authGuard?: AdminGuardLike | AdminGuardLike[];
  allowUnauthenticatedDevOnly?: boolean;
  protectUi?: boolean;
  resources?: Array<AdminResourceDescriptor<any> | EntityMetadata | (new (...args: any[]) => any)>;
  pages?: AdminPageConfig[];
  onAudit?: (entry: AdminAuditEntry) => void | Promise<void>;
  dataSource?: DataSource;
  defaultPageSize?: number;
  maxPageSize?: number;
  maxPage?: number;
  maxBulkIds?: number;
  maxExportRows?: number;
  allowedOrigins?: string[];
  trustProxy?: boolean;
  globalPrefix?: string;
  imports?: any[];
  global?: boolean;
}

export interface NormalizedAdminResource {
  entity: any;
  entityMeta: EntityMetadata;
  slug: string;
  name: string;
  table: string;
  schema: string | null;
  label: string;
  singularLabel: string;
  icon: string;
  description: string;
  pkCol: any;
  deletedAtCol: any | null;
  deletedAtHidden: boolean;
  versionCol: any | null;
  versionHidden: boolean;
  softDelete: boolean;
  versioned: boolean;
  displayField: string;
  hiddenFields: Set<string>;
  hiddenColumnNames: Set<string>;
  readOnlyFields: Set<string>;
  visibleReadOnlyFields: string[];
  visibleColumns: any[];
  visibleColumnNames: string[];
  visibleColumnSet: Set<string>;
  sortableColumnSet: Set<string>;
  filterableColumnSet: Set<string>;
  searchableFields: string[];
  listColumns: string[];
  defaultSort: { field: string; dir: 'ASC' | 'DESC' };
  fields: Record<string, any>;
  permissions: AdminResourcePermissions;
  hasPermissionsConfig: boolean;
  hooks: AdminResourceHooks;
  actions: Array<any>;
  actionsById: Map<string, any>;
  createSchema: any;
  updateSchema: any;
  createStripSet: Set<string>;
  updateStripSet: Set<string>;
}

export interface AdminRelationLabel {
  id: any;
  label: string;
  slug: string;
  relation: string;
}

export interface AdminMetaRelationDescriptor {
  name: string;
  kind: string;
  foreignKey: string | null;
  isOwning: boolean;
  targetName: string | null;
  targetSlug: string | null;
  targetLabel: string | null;
  targetDisplayField: string | null;
  targetReferencedColumn: string | null;
  [key: string]: any;
}

export interface AdminMetaResponse {
  title: string;
  basePath: string;
  defaultPageSize: number;
  maxPageSize: number;
  user: Record<string, any> | null;
  resources: Array<{
    slug: string;
    name: string;
    table: string;
    label: string;
    singularLabel: string;
    icon: string;
    description: string;
    primaryKey: string;
    displayField: string;
    softDelete: boolean;
    deletedAtField: string | null;
    versioned: boolean;
    listColumns: string[];
    searchableFields: string[];
    readOnlyFields: string[];
    defaultSort: { field: string; dir: 'ASC' | 'DESC' };
    columns: Array<Record<string, any>>;
    relations: Array<AdminMetaRelationDescriptor>;
    fields: Record<string, any>;
    schema: {
      create: Record<string, any>;
      update: Record<string, any>;
    };
    permissions: {
      canView: boolean;
      canCreate: boolean;
      canEdit: boolean;
      canDelete: boolean;
      canRestore: boolean;
    };
    actions: Array<{
      id: string;
      label: string;
      scope: 'row' | 'bulk';
      icon: string | null;
      variant: string;
      confirm: string | null;
      allowDeleted?: boolean;
    }>;
  }>;
  pages: Array<{
    id: string;
    label: string;
    icon: string;
    description: string;
    component: string;
  }>;
}

export interface AdminListResponse<T = Record<string, any>> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  sortBy: string;
  sortDir: 'ASC' | 'DESC';
  withDeleted: boolean;
  relationLabels: Record<string, Record<string, AdminRelationLabel>>;
}

export interface AdminRecordResponse<T = Record<string, any>> {
  data: T;
  relationLabels: Record<string, Record<string, AdminRelationLabel>>;
}

export interface AdminDeleteResponse<T = Record<string, any>> {
  deleted: true;
  soft: boolean;
  id: any;
  data: T | null;
}

export interface AdminRestoreResponse<T = Record<string, any>> {
  restored: true;
  id: any;
  data: T;
}

export interface AdminActionResponse {
  ok: true;
  actionId: string;
  scope: 'row' | 'bulk';
  id?: any;
  ids?: any[];
  count?: number;
  result: any;
}

export declare function defineAdminResource<T = Record<string, any>>(
  entity: any,
  config?: AdminResourceConfig<T>
): AdminResourceDescriptor<T>;

export declare function normalizeAdminResource(rawResource: any): NormalizedAdminResource;

export declare function buildAdminSchemas(
  entityMeta: EntityMetadata,
  hiddenFields: Set<string>,
  readOnlyFields: Set<string>
): { createSchema: any; updateSchema: any };

export declare function sanitizeRecordForResponse<T = Record<string, any>>(
  resource: NormalizedAdminResource,
  record: any
): T | null;

export declare function escapeCsvCell(value: unknown): string;

export declare function serializeRecordsToCsv(
  resource: NormalizedAdminResource,
  records: Array<Record<string, any>>
): string;

export declare function assertAdminAuthConfig(options: {
  authGuard?: any;
  allowUnauthenticatedDevOnly?: boolean;
}): void;

export declare function assertAdminMutationCsrf(
  ctx: ExecutionContext,
  options?: { allowedOrigins?: string[]; trustProxy?: boolean }
): void;

export declare function assertSafeSlug(value: string, label?: string): string;
export declare function assertSafeComponentUrl(rawUrl: string, label?: string): string;

export declare function renderAdminHtml(options?: {
  title?: string;
  basePath?: string;
}): string;

export declare function escapeHtml(value: unknown): string;
export declare function safeInlineJson(data: unknown): string;

export declare function createAdminController(options?: {
  path?: string;
  title?: string;
  authGuard?: any;
  allowUnauthenticatedDevOnly?: boolean;
  protectUi?: boolean;
}): any;

export declare class AdminService {
  constructor(
    options?: AdminModuleOptions,
    injectedDataSource?: DataSource | null,
    moduleRef?: ModuleRef | null,
    logger?: Logger | null
  );
  readonly options: AdminModuleOptions;
  readonly basePath: string;
  readonly title: string;
  readonly defaultPageSize: number;
  readonly maxPageSize: number;
  readonly maxPage: number;
  readonly maxBulkIds: number;
  readonly maxExportRows: number;
  readonly onAudit: ((entry: AdminAuditEntry) => void | Promise<void>) | null;
  readonly resources: NormalizedAdminResource[];
  readonly resourcesBySlug: Map<string, NormalizedAdminResource>;
  readonly resourcesByTable: Map<string, NormalizedAdminResource[]>;
  readonly resourcesByEntityName: Map<string, NormalizedAdminResource[]>;
  readonly pages: Array<any>;
  onModuleInit(): void;
  getDataSource(): DataSource;
  getResourceOrFail(rawSlug: string): NormalizedAdminResource;
  evaluatePermission(
    resource: NormalizedAdminResource,
    permKey: keyof AdminResourcePermissions,
    ctx: ExecutionContext
  ): Promise<boolean>;
  assertPermission(
    resource: NormalizedAdminResource,
    permKey: keyof AdminResourcePermissions,
    ctx: ExecutionContext
  ): Promise<void>;
  evaluateActionPermission(
    resource: NormalizedAdminResource,
    action: any,
    ctx: ExecutionContext
  ): Promise<boolean>;
  getMeta(ctx: ExecutionContext): Promise<AdminMetaResponse>;
  list(rawSlug: string, ctx: ExecutionContext): Promise<AdminListResponse>;
  exportRecords(rawSlug: string, ctx: ExecutionContext): Promise<Response>;
  getOne(rawSlug: string, rawId: string, ctx: ExecutionContext): Promise<AdminRecordResponse>;
  create(rawSlug: string, ctx: ExecutionContext): Promise<AdminRecordResponse>;
  update(rawSlug: string, rawId: string, ctx: ExecutionContext): Promise<AdminRecordResponse>;
  remove(rawSlug: string, rawId: string, ctx: ExecutionContext): Promise<AdminDeleteResponse>;
  restore(rawSlug: string, rawId: string, ctx: ExecutionContext): Promise<AdminRestoreResponse>;
  executeAction(rawSlug: string, rawActionId: string, ctx: ExecutionContext): Promise<AdminActionResponse>;
}

/**
 * Opt-in RBAC-protected Fluent Admin panel for `@nulweld/orm` entities.
 * Always configure `authGuard` (mandatory in production) and `hiddenFields` / `readOnlyFields`.
 * @example
 * ```ts
 * AdminModule.forRoot({
 *   path: '/admin',
 *   authGuard: JwtAuthGuard,
 *   resources: [defineAdminResource(UserEntity, { hiddenFields: ['passwordHash'], readOnlyFields: ['id'] })],
 * })
 * ```
 */
export declare const AdminModule: {
  forRoot(options?: AdminModuleOptions): DynamicModule;
};
