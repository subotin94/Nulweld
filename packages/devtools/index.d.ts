import type {
  DynamicModule,
  ExecutionContext,
  GuardInput,
  InjectionToken,
  MiddlewareFn,
  ModuleContainer,
  ModuleGraph,
  ModuleRef,
  RouteManifestEntry,
  RouteRegistry,
} from '../server/index.js';

export interface DevToolsPersona {
  label: string;
  token?: string;
  headers?: Record<string, string>;
  description?: string;
}

export interface DevToolsModuleOptions {
  /** Base URL mount path (default: `'/__devtools'`). */
  path?: string;
  /**
   * Enable or disable DevTools routes.
   * Defaults to `process.env.NODE_ENV !== 'production'` (disabled in production by default).
   */
  enabled?: boolean;
  /** Portal title shown in navbar and HTML `<title>` (default: `'Nulweld API Explorer'`). */
  title?: string;
  /** Optional `@nulweld/orm` `DataSource` (also auto-discovered from DI container when omitted). */
  dataSource?: any;
  /** Optional explicit `@nulweld/server` `RouteRegistry` instance. */
  routeRegistry?: RouteRegistry | null;
  /** Optional global route prefix hint (auto-inferred from matched route path when omitted). */
  globalPrefix?: string;
  /** Optional API version prefix (default: `'v'`). */
  versionPrefix?: string;
  /** Include DevTools' own internal routes in the manifest (default: `false`). */
  includeInternalRoutes?: boolean;
  /** Optional preset authentication personas for quick switching in the Global Auth bar. */
  personas?: DevToolsPersona[];
  /** Default Fluent theme (`'default'` for Light or `'dark'` for Dark). */
  defaultTheme?: 'default' | 'dark';
  /** Optional custom guards protecting DevTools routes (global guards still apply unless `public: true`). */
  guards?: GuardInput[];
  /** Explicitly mark DevTools routes as public (`isPublic: true`) to bypass global `AuthGuard` (default: `false`). */
  public?: boolean;
  /**
   * Apply guards and global auth to the portal HTML shell & static assets (default: `true`).
   * Set to `false` for Bearer-only apps so the built-in auth screen can load while `/api/manifest.json` remains guarded.
   */
  protectUi?: boolean;
  /** Register `DevToolsModule` as a global module (default: `false`). */
  global?: boolean;
}

export interface DevToolsRouteControllerGroup {
  name: string;
  routes: RouteManifestEntry[];
}

export interface DevToolsRouteModuleGroup {
  module: string;
  routeCount: number;
  controllers: DevToolsRouteControllerGroup[];
}

export interface DevToolsOrmColumnDescriptor {
  propertyName: string;
  columnName: string;
  kind: string;
  primary: boolean;
  foreignKey: boolean;
  isForeignKey: boolean;
  unique: boolean;
  nullable: boolean;
  indexed: boolean;
  indexNames: string[];
  softDelete: boolean;
  isDeletedAt: boolean;
  version: boolean;
  isVersion: boolean;
  isCreatedAt: boolean;
  isUpdatedAt: boolean;
  autoIncrement: boolean;
  generated: string | null;
  hasDefault: boolean;
  defaultValue?: unknown;
  select: boolean;
  length: number | null;
  precision: number | null;
  scale: number | null;
  enumValues: string[] | null;
  references: {
    entity: string;
    table: string;
    column: string;
    property: string;
    onDelete: string | null;
    onUpdate: string | null;
  } | null;
}

export type RelationCardinality = '1:1' | 'N:1' | '1:N' | 'N:M' | string;

export interface DevToolsOrmRelationDescriptor {
  propertyName: string;
  kind: 'oneToOne' | 'manyToOne' | 'oneToMany' | 'manyToMany' | string;
  cardinality: RelationCardinality;
  targetName: string | null;
  targetTable: string | null;
  isOwning: boolean;
  foreignKey: string | null;
  mappedBy: string | null;
  onDelete: string | null;
  onUpdate: string | null;
  cascade: string[];
}

export interface DevToolsOrmRelationEdge {
  id: string;
  fromEntity: string;
  fromTable: string;
  toEntity: string | null;
  toTable: string | null;
  propertyName: string;
  kind: 'oneToOne' | 'manyToOne' | 'oneToMany' | 'manyToMany' | string;
  cardinality: RelationCardinality;
  isOwning: boolean;
  foreignKey: string | null;
  mappedBy: string | null;
  onDelete: string | null;
  onUpdate: string | null;
  cascade: string[];
}

export interface DevToolsOrmIndexDescriptor {
  name: string;
  columns: string[];
  columnNames: string[];
  unique: boolean;
}

export interface DevToolsOrmEntityDescriptor {
  name: string;
  table: string;
  schema: string | null;
  softDelete: boolean;
  versioned: boolean;
  columns: DevToolsOrmColumnDescriptor[];
  relations: DevToolsOrmRelationDescriptor[];
  indexes: DevToolsOrmIndexDescriptor[];
}

export interface DevToolsMigrationStatus {
  available: boolean;
  applied: Array<{
    id?: number;
    name: string;
    checksum?: string;
    appliedAt?: string;
    executionMs?: number;
  }>;
  pending: Array<{
    name: string;
    checksum?: string;
  }>;
  total: number;
  upToDate: boolean;
  reason?: string | null;
}

export interface DevToolsOrmManifest {
  connected: boolean;
  dataSource: string | null;
  dialect: string | null;
  entities: DevToolsOrmEntityDescriptor[];
  relations: DevToolsOrmRelationEdge[];
  migrations: DevToolsMigrationStatus;
}

export interface DevToolsDiManifest extends ModuleGraph {
  edges: Array<{ from: string; to: string }>;
  summary: {
    moduleCount: number;
    globalModuleCount: number;
    providerCount: number;
    controllerCount: number;
    scopes: Record<string, number>;
  };
}

export interface DevToolsManifest {
  meta: {
    title: string;
    basePath: string;
    generatedAt: string;
    nodeVersion: string;
    environment: string;
  };
  personas: DevToolsPersona[];
  routes: RouteManifestEntry[];
  routeGroups: DevToolsRouteModuleGroup[];
  orm: DevToolsOrmManifest;
  di: DevToolsDiManifest;
}

export declare const DEVTOOLS_OPTIONS: InjectionToken<Required<Pick<DevToolsModuleOptions, 'path' | 'enabled' | 'title'>> & DevToolsModuleOptions>;
export declare const DEVTOOLS_INTERNAL_CONTROLLER: symbol;

export declare class DevToolsService {
  readonly options: DevToolsModuleOptions;
  readonly container: ModuleContainer | null;
  constructor(
    options: DevToolsModuleOptions,
    moduleRef?: ModuleRef | null,
    runtimeState?: { disabled: boolean }
  );
  onModuleInit(): void;
  isRuntimeDisabled(): boolean;
  getManifest(ctx?: ExecutionContext | null): Promise<DevToolsManifest>;
  renderHtml(ctx?: ExecutionContext | null): string;
}

export declare const DevToolsModule: {
  forRoot(options?: DevToolsModuleOptions): DynamicModule;
};

export declare function buildDevToolsManifest(options?: {
  container?: ModuleContainer | null;
  routeRegistry?: RouteRegistry | null;
  precomputedRoutes?: { routes: RouteManifestEntry[]; routeGroups: DevToolsRouteModuleGroup[] } | null;
  dataSource?: any;
  title?: string;
  basePath?: string;
  globalPrefix?: string;
  versionPrefix?: string;
  includeInternalRoutes?: boolean;
  personas?: DevToolsPersona[];
}): Promise<DevToolsManifest>;

export declare function collectRouteManifest(
  container: ModuleContainer | null,
  options?: {
    routeRegistry?: RouteRegistry | null;
    globalPrefix?: string;
    versionPrefix?: string;
    includeInternalRoutes?: boolean;
  }
): { routes: RouteManifestEntry[]; routeGroups: DevToolsRouteModuleGroup[] };

export declare function groupRoutesByModuleAndController(routes: RouteManifestEntry[]): DevToolsRouteModuleGroup[];
export declare function collectOrmMetadata(dataSource: any | null): Promise<DevToolsOrmManifest>;
export declare function collectDiGraph(container: ModuleContainer | null): DevToolsDiManifest;
export declare function resolveDataSource(container: ModuleContainer | null, explicitDataSource?: any): any | null;
export declare function formatRelationCardinality(kind: string): RelationCardinality;
export declare function sanitizeForJson<T = unknown>(
  value: T,
  seen?: WeakSet<object>,
  opts?: { redactSensitive?: boolean; maxDepth?: number; maxNodes?: number }
): any;

export declare function escapeHtml(input: unknown): string;
export declare function safeSerializeJson(value: unknown): string;
export declare function isUnsafeAssetPath(rawInput: string): boolean;
export declare function renderDevToolsHtml(options?: {
  title?: string;
  basePath?: string;
  manifestPath?: string;
  defaultTheme?: 'default' | 'dark';
}): string;
export declare function resolveDevToolsAsset(
  rawAssetSubpath: string,
  scopeMap?: Record<string, string>
): { ok: true; filePath: string; ext: string } | { ok: false; status: 403 | 404; reason: string };
export declare function serveDevToolsAssetResponse(
  ctx: ExecutionContext,
  rawSubPath: string,
  scopeMap?: Record<string, string>
): Promise<Response>;
export declare function createDevToolsAssetMiddleware(options?: {
  basePath?: string;
  globalPrefix?: string;
  rejectTraversalOnly?: boolean;
}): MiddlewareFn;
