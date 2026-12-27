import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AdminModule, defineAdminResource, type AdminAuditEntry } from '@nulweld/admin';
import { createApp } from '@nulweld/web';
import { DevToolsModule } from '@nulweld/devtools';
import { DataSource } from '@nulweld/orm';
import { s } from '@nulweld/schema';
import {
  AuthModule,
  BadRequestException,
  ConfigModule,
  EventBus,
  HealthModule,
  HealthService,
  Injectable,
  MemoryRateLimitStore,
  Module,
  OrmModule,
  PasswordService,
  WebAppModule,
  cors,
  createServer,
  rateLimit,
  securityHeaders,
  type LoggerOptions,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
  type ResolveServerApp,
} from '@nulweld/server';
import { nulweldUI } from '@nulweld/ui';
import { ALL_PERMISSIONS } from '@workspace/erp-shared';
import { FullstackApp } from '../erp-web/app.tsx';
import {
  AdminAuthGuard,
  DemoAuthModule,
  resolveActiveUserFromPayload,
  userHasPermission,
} from './auth.module.ts';
import { CustomersModule } from './customers.module.ts';
import { createDbOptions, ensureDatabaseDirectory } from './db.config.ts';
import {
  ADMIN_PERMISSIONS,
  CustomerEntity,
  OrderEntity,
  UserEntity,
  VIEWER_PERMISSIONS,
} from './entities.ts';
import { isProductionPosture, parseOriginList, toConnectSrcOrigins } from './env.ts';
import { ORDER_CHANGED_EVENT } from './orders.gateway.ts';
import { OrdersModule } from './orders.module.ts';
import { seedDemoDatabase, type SeedResult } from './seed.ts';

export { isProductionPosture };

const DEFAULT_DEV_JWT_SECRET = 'nulweld-fullstack-demo-dev-secret-hs256-32bytes!';
const MIN_PROD_JWT_SECRET_LENGTH = 32;
const ALLOWED_DEV_CORS_ORIGINS = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
const ALLOWED_PERMISSION_SET = new Set<string>(ALL_PERMISSIONS);
const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeAdminUserEmail(rawEmail: unknown): string {
  if (typeof rawEmail !== 'string') {
    throw new BadRequestException('Email must be a valid email address string.');
  }
  const normalized = rawEmail.trim().toLowerCase();
  if (!normalized || normalized.length > 160 || !BASIC_EMAIL_RE.test(normalized)) {
    throw new BadRequestException('Please provide a valid email address.');
  }
  return normalized;
}

function validateAdminUserPermissions(rawPermissions: unknown): string[] {
  if (!Array.isArray(rawPermissions)) {
    throw new BadRequestException('permissions must be an array of known permission strings.');
  }
  const out = new Set<string>();
  const invalid: string[] = [];
  for (const item of rawPermissions) {
    if (typeof item !== 'string' || !ALLOWED_PERMISSION_SET.has(item)) {
      invalid.push(String(item));
    } else {
      out.add(item);
    }
  }
  if (invalid.length > 0) {
    throw new BadRequestException(`Unknown or invalid permission(s): ${invalid.join(', ')}`);
  }
  return [...out];
}

/**
 * Resolve & validate JWT_SECRET.
 * Strictly throws in production posture (`production`/`prod`/`staging`/`uat` or non-loopback HOST
 * without explicit `NODE_ENV=development|test`) if `JWT_SECRET` is missing, shorter than 32 chars,
 * or still set to the committed development fallback secret.
 */
export function resolveJwtSecret(explicitSecret?: string): string {
  const isProd = isProductionPosture();
  const candidate = String(explicitSecret ?? process.env.JWT_SECRET ?? '').trim();
  if (isProd) {
    if (!candidate || candidate.length < MIN_PROD_JWT_SECRET_LENGTH || candidate === DEFAULT_DEV_JWT_SECRET) {
      throw new Error(
        `Security configuration error: JWT_SECRET must be explicitly set to a strong secret (>= ${MIN_PROD_JWT_SECRET_LENGTH} characters and not the default dev secret) in production posture.`,
      );
    }
    return candidate;
  }
  return candidate || DEFAULT_DEV_JWT_SECRET;
}

const AppConfigSchema = s.object({
  NODE_ENV: s.string().default('development'),
  HOST: s.string().default('127.0.0.1'),
  PORT: s.coerce.number().int().min(0).max(65535).default(3000),
  JWT_SECRET: s.string().min(16).default(DEFAULT_DEV_JWT_SECRET),
  DATABASE_PATH: s.string().default(':memory:'),
  CORS_ORIGINS: s.string().default(''),
  PUBLIC_ORIGIN: s.string().default(''),
  ALLOWED_REALTIME_ORIGINS: s.string().default(''),
});

export interface CreateFullstackAppOptions {
  database?: string;
  synchronize?: boolean;
  jwtSecret?: string;
  seed?: boolean;
  devToolsEnabled?: boolean;
  loginRateLimitMax?: number;
  loginRateLimitWindowMs?: number;
  realtimeRateLimitMax?: number;
  realtimeRateLimitWindowMs?: number;
  corsOrigins?: string | readonly string[];
  publicOrigin?: string;
  allowedRealtimeOrigins?: string | readonly string[];
  onAudit?: (entry: AdminAuditEntry) => void | Promise<void>;
  logger?: LoggerOptions;
  accessLog?: boolean;
  shutdownHooks?: boolean;
  renderMode?: 'spa' | 'ssr' | 'api-only';
  webRoot?: string;
  webDir?: string;
}

/**
 * Registers the live ORM database ping probe on `HealthService` (`/health/ready`).
 */
@Injectable()
class DatabaseHealthRegistrar implements OnModuleInit {
  constructor(
    private readonly healthService: HealthService,
    private readonly dataSource: DataSource,
  ) {}

  onModuleInit(): void {
    this.healthService.registerIndicator('database', async () => {
      const ok = await this.dataSource.ping();
      return ok
        ? { status: 'up', details: { dialect: this.dataSource.dialect.name } }
        : { status: 'down', error: 'Database ping returned false' };
    });
  }
}

/**
 * Create a root `@Module()` class wiring Config, ORM, Auth, Health, Customers, Orders,
 * DevTools (`/__devtools`), and RBAC-hardened Admin (`AdminModule` at `/admin`).
 */
export function createAppModule(
  opts: CreateFullstackAppOptions = {},
  runtimeHooks: {
    auditLog?: AdminAuditEntry[];
    eventBusRef?: { current: EventBus | null };
    dataSourceRef?: { current: DataSource | null };
    rateLimitStore?: MemoryRateLimitStore;
    rateLimitStores?: MemoryRateLimitStore[];
  } = {},
) {
  const dbOptions = createDbOptions({
    database: opts.database,
    synchronize: opts.synchronize,
  });
  const jwtSecret = resolveJwtSecret(opts.jwtSecret);
  const auditLog = runtimeHooks.auditLog ?? [];
  const eventBusRef = runtimeHooks.eventBusRef ?? { current: null };
  const dataSourceRef = runtimeHooks.dataSourceRef ?? { current: null };
  const rateLimitStores: MemoryRateLimitStore[] = [
    ...(runtimeHooks.rateLimitStore ? [runtimeHooks.rateLimitStore] : []),
    ...(runtimeHooks.rateLimitStores ?? []),
  ];
  const adminPasswordService = new PasswordService();

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const isProd = isProductionPosture();
  const envMode = String(process.env.NULWELD_RENDER_MODE || '').trim().toLowerCase();
  const builtWebDir = fs.existsSync(path.resolve(__dirname, '../client/index.html'))
    ? path.resolve(__dirname, '../client')
    : null;
  const resolvedRenderMode: 'spa' | 'ssr' | 'api-only' =
    opts.renderMode ??
    (envMode === 'ssr' || envMode === 'spa' || envMode === 'api-only'
      ? envMode
      : builtWebDir
        ? 'spa'
        : 'api-only');
  const explicitWebDir = String(opts.webRoot ?? opts.webDir ?? process.env.NULWELD_WEB_DIR ?? '').trim() || null;
  const resolvedWebRoot = explicitWebDir ?? builtWebDir;

  if (resolvedRenderMode === 'ssr') {
    if (!resolvedWebRoot || !fs.existsSync(path.join(resolvedWebRoot, 'index.html'))) {
      throw new Error(
        'SSR configuration error: renderMode="ssr" requires a compiled web root containing index.html ' +
          '(pass options.webDir/webRoot, set NULWELD_WEB_DIR, or build the client bundle via `node packages/cli/nulweld.mjs build erp-api`).',
      );
    }
  }

  const resolvedCorsOrigins = parseOriginList(opts.corsOrigins ?? process.env.CORS_ORIGINS);
  const resolvedPublicOrigin = parseOriginList(opts.publicOrigin ?? process.env.PUBLIC_ORIGIN)[0] ?? '';
  const resolvedRealtimeOrigins = parseOriginList(
    opts.allowedRealtimeOrigins ?? process.env.ALLOWED_REALTIME_ORIGINS,
  );

  @Injectable()
  class RuntimeLifecycleHook implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy, OnApplicationShutdown {
    constructor(
      private readonly ds: DataSource,
      private readonly eventBus: EventBus,
    ) {}

    onModuleInit(): void {
      dataSourceRef.current = this.ds;
      eventBusRef.current = this.eventBus;
    }

    onApplicationBootstrap(): void {
      // Application module graph, routes, WebSocket gateways, and WebAppModule are ready
    }

    onModuleDestroy(): void {
      dataSourceRef.current = null;
      eventBusRef.current = null;
      for (const store of rateLimitStores) {
        store.close();
      }
    }

    onApplicationShutdown(_signal?: string): void {
      // Final teardown completed after in-flight traffic drained and module resources closed
    }
  }

  const recordAudit = async (entry: AdminAuditEntry) => {
    auditLog.push(entry);
    if (auditLog.length > 500) {
      auditLog.shift();
    }
    if (typeof opts.onAudit === 'function') {
      await opts.onAudit(entry);
    }
  };

  @Module({
    name: 'AppModule',
    imports: [
      ConfigModule.forRoot({
        envFilePath: false,
        global: true,
        source: {
          NODE_ENV: process.env.NODE_ENV || 'development',
          HOST: process.env.HOST || '127.0.0.1',
          PORT: process.env.PORT || '3000',
          JWT_SECRET: jwtSecret,
          DATABASE_PATH: dbOptions.database || ':memory:',
          CORS_ORIGINS: resolvedCorsOrigins.join(','),
          PUBLIC_ORIGIN: resolvedPublicOrigin,
          ALLOWED_REALTIME_ORIGINS: resolvedRealtimeOrigins.join(','),
        },
        schema: AppConfigSchema,
      }),
      OrmModule.forRoot(dbOptions),
      AuthModule.forRoot({
        global: true,
        jwt: {
          algorithm: 'HS256',
          secret: jwtSecret,
          expiresIn: '12h',
          issuer: 'nulweld-demo',
        },
        validateUser: (payload) => resolveActiveUserFromPayload(dataSourceRef.current, payload),
      }),
      HealthModule.forRoot({
        path: '/health',
      }),
      DemoAuthModule,
      CustomersModule,
      OrdersModule,
      DevToolsModule.forRoot({
        path: '/__devtools',
        enabled: opts.devToolsEnabled ?? !isProd,
        title: 'Nulweld Full-Stack API Explorer',
      }),
      AdminModule.forRoot({
        path: '/admin',
        title: 'Nulweld Full-Stack Admin',
        authGuard: AdminAuthGuard,
        onAudit: recordAudit,
        resources: [
          defineAdminResource(OrderEntity, {
            label: 'Orders',
            singularLabel: 'Order',
            icon: 'file-text',
            description: 'Customer orders with optimistic locking and soft-delete restore',
            displayField: 'orderNumber',
            readOnlyFields: ['id', 'version', 'createdAt', 'updatedAt', 'deletedAt'],
            searchableFields: ['orderNumber', 'status', 'notes'],
            listColumns: ['orderNumber', 'status', 'totalAmount', 'currency', 'version', 'createdAt'],
            defaultSort: { field: 'createdAt', dir: 'DESC' },
            permissions: {
              canView: (ctx) => userHasPermission(ctx.user, 'admin.orders.read'),
              canCreate: (ctx) => userHasPermission(ctx.user, 'admin.orders.write'),
              canEdit: (ctx) => userHasPermission(ctx.user, 'admin.orders.write'),
              canDelete: (ctx) => userHasPermission(ctx.user, 'admin.orders.delete'),
              canRestore: (ctx) => userHasPermission(ctx.user, 'admin.orders.write'),
            },
            actions: [
              {
                id: 'confirm-order',
                label: 'Confirm Order',
                scope: 'row',
                icon: 'check',
                variant: 'success',
                confirm: 'Confirm this order and increment its optimistic lock version?',
                permission: (ctx) => userHasPermission(ctx.user, 'orders.confirm'),
                handler: async ({ id, record, repository }) => {
                  if (!record || record.deletedAt) {
                    throw new BadRequestException('Deleted orders cannot be confirmed');
                  }
                  if (record.status !== 'draft') {
                    throw new BadRequestException(
                      `Only draft orders can be confirmed (current status: "${record.status}").`,
                    );
                  }
                  const updated = await repository.save({
                    id,
                    status: 'confirmed',
                    version: record.version,
                  });
                  if (eventBusRef.current) {
                    eventBusRef.current.emit(ORDER_CHANGED_EVENT, {
                      type: 'order.confirmed',
                      orderId: updated.id,
                      orderNumber: updated.orderNumber,
                      status: updated.status,
                      version: updated.version,
                      timestamp: new Date().toISOString(),
                    });
                  }
                  return {
                    id: updated.id,
                    orderNumber: updated.orderNumber,
                    status: updated.status,
                    version: updated.version,
                  };
                },
              },
            ],
          }),
          defineAdminResource(CustomerEntity, {
            label: 'Customers',
            singularLabel: 'Customer',
            icon: 'person',
            description: 'B2B customer directory',
            displayField: 'company',
            readOnlyFields: ['id', 'createdAt', 'updatedAt', 'deletedAt'],
            searchableFields: ['name', 'email', 'company'],
            listColumns: ['company', 'name', 'email', 'tier', 'createdAt'],
            permissions: {
              canView: (ctx) => userHasPermission(ctx.user, 'admin.customers.read'),
              canCreate: (ctx) => userHasPermission(ctx.user, 'admin.customers.write'),
              canEdit: (ctx) => userHasPermission(ctx.user, 'admin.customers.write'),
              canDelete: (ctx) => userHasPermission(ctx.user, 'admin.customers.delete'),
              canRestore: (ctx) => userHasPermission(ctx.user, 'admin.customers.write'),
            },
          }),
          defineAdminResource(UserEntity, {
            label: 'Users',
            singularLabel: 'User',
            icon: 'shield',
            description: 'Application users and RBAC roles (passwordHash strictly hidden)',
            displayField: 'email',
            hiddenFields: ['passwordHash'],
            readOnlyFields: ['id', 'createdAt', 'updatedAt'],
            searchableFields: ['email', 'fullName'],
            listColumns: ['email', 'fullName', 'role', 'active', 'createdAt'],
            permissions: {
              canView: (ctx) => userHasPermission(ctx.user, 'admin.users.read'),
              canCreate: (ctx) => userHasPermission(ctx.user, 'admin.users.write'),
              canEdit: (ctx) => userHasPermission(ctx.user, 'admin.users.write'),
              canDelete: (ctx) => userHasPermission(ctx.user, 'admin.users.delete'),
            },
            hooks: {
              beforeCreate: async (data) => {
                const email = normalizeAdminUserEmail(data.email);
                const rawRole = data.role === undefined || data.role === null ? 'VIEWER' : data.role;
                if (rawRole !== 'ADMIN' && rawRole !== 'VIEWER') {
                  throw new BadRequestException(`Invalid user role "${String(rawRole)}". Expected "ADMIN" or "VIEWER".`);
                }
                const role = rawRole;
                const defaultPerms = role === 'ADMIN' ? [...ADMIN_PERMISSIONS] : [...VIEWER_PERMISSIONS];
                const hasExplicitPerms =
                  data.permissions !== undefined &&
                  data.permissions !== null &&
                  !(Array.isArray(data.permissions) && data.permissions.length === 0);
                const permissions = hasExplicitPerms
                  ? validateAdminUserPermissions(data.permissions)
                  : defaultPerms;
                const randomSecret = crypto.randomBytes(24).toString('base64url');
                const passwordHash = await adminPasswordService.hash(randomSecret);
                return {
                  ...data,
                  email,
                  role,
                  permissions,
                  passwordHash,
                };
              },
              beforeUpdate: async (patch, _ctx, before) => {
                const nextPatch = { ...patch };
                if (Object.prototype.hasOwnProperty.call(nextPatch, 'email')) {
                  nextPatch.email = normalizeAdminUserEmail(nextPatch.email);
                }
                const hasRoleChange = Object.prototype.hasOwnProperty.call(nextPatch, 'role');
                if (hasRoleChange) {
                  if (nextPatch.role !== 'ADMIN' && nextPatch.role !== 'VIEWER') {
                    throw new BadRequestException(
                      `Invalid user role "${String(nextPatch.role)}". Expected "ADMIN" or "VIEWER".`,
                    );
                  }
                }
                const hasExplicitPerms =
                  Object.prototype.hasOwnProperty.call(nextPatch, 'permissions') &&
                  nextPatch.permissions !== undefined;
                if (hasExplicitPerms) {
                  nextPatch.permissions = validateAdminUserPermissions(nextPatch.permissions);
                } else if (hasRoleChange && nextPatch.role !== before?.role) {
                  nextPatch.permissions =
                    nextPatch.role === 'ADMIN' ? [...ADMIN_PERMISSIONS] : [...VIEWER_PERMISSIONS];
                }
                return nextPatch;
              },
            },
            fields: {
              role: { widget: 'select', options: ['ADMIN', 'VIEWER'] },
            },
          }),
        ],
      }),
      ...(resolvedRenderMode === 'ssr' && resolvedWebRoot
        ? [
            WebAppModule.forRootAsync({
              inject: [DataSource],
              useFactory: (_ds: DataSource) => ({
                mode: 'ssr',
                root: resolvedWebRoot,
                templatePath: path.join(resolvedWebRoot, 'index.html'),
                render: async (ctx) => {
                  const state = {
                    demoMode: !isProd,
                    initialPath: ctx.pathname,
                  };
                  const html = createApp(FullstackApp)
                    .use(
                      nulweldUI({
                        theme: 'default',
                        stylesHref: '/packages/styles/nulweld-styles.css',
                      }),
                    )
                    .renderToString({ ssrState: state });
                  return { html, state };
                },
              }),
            }),
          ]
        : resolvedRenderMode === 'spa' && resolvedWebRoot
          ? [
              WebAppModule.forRoot({
                mode: 'spa',
                root: resolvedWebRoot,
                prefix: '/',
                index: 'index.html',
              }),
            ]
          : []),
    ],
    providers: [DatabaseHealthRegistrar, RuntimeLifecycleHook],
  })
  class FullstackAppModule {}

  return FullstackAppModule;
}

export interface FullstackAppInstance {
  app: ResolveServerApp;
  dataSource: DataSource;
  seedResult: SeedResult | null;
  auditLog: AdminAuditEntry[];
}

/**
 * Create, initialize, and optionally seed a complete Nulweld Full-Stack server instance.
 * Supports `{ database: ':memory:' }` for isolated, socketless E2E tests without polluting disk.
 */
export async function createFullstackApp(
  opts: CreateFullstackAppOptions = {},
): Promise<FullstackAppInstance> {
  const isProd = isProductionPosture();
  // Enforce strong JWT_SECRET immediately on startup
  resolveJwtSecret(opts.jwtSecret);
  if (isProd && opts.seed === true) {
    throw new Error('Demo database seeding is strictly forbidden in production posture.');
  }

  const auditLog: AdminAuditEntry[] = [];
  const eventBusRef: { current: EventBus | null } = { current: null };
  const dataSourceRef: { current: DataSource | null } = { current: null };
  const loginRateLimitStore = new MemoryRateLimitStore();
  const realtimeRateLimitStore = new MemoryRateLimitStore();

  const dbOptions = createDbOptions({
    database: opts.database,
    synchronize: opts.synchronize,
  });
  if (typeof dbOptions.database === 'string') {
    ensureDatabaseDirectory(dbOptions.database);
  }

  const explicitCorsOrigins = parseOriginList(opts.corsOrigins ?? process.env.CORS_ORIGINS);
  const explicitCorsSet = new Set(explicitCorsOrigins);
  const publicAndRealtimeOrigins = parseOriginList([
    opts.publicOrigin ?? process.env.PUBLIC_ORIGIN ?? '',
    ...parseOriginList(opts.allowedRealtimeOrigins ?? process.env.ALLOWED_REALTIME_ORIGINS),
    ...explicitCorsOrigins,
  ]);
  const cspConnectOrigins = toConnectSrcOrigins(publicAndRealtimeOrigins);

  const RootModule = createAppModule(opts, {
    auditLog,
    eventBusRef,
    dataSourceRef,
    rateLimitStores: [loginRateLimitStore, realtimeRateLimitStore],
  });
  const app = await createServer(RootModule, {
    logger: opts.logger ?? { context: 'FullstackDemo', level: 'info' },
    accessLog: opts.accessLog ?? false,
    shutdownHooks: opts.shutdownHooks ?? false,
    autoInit: false,
  });

  app.use(
    securityHeaders({
      frameOptions: 'SAMEORIGIN',
      contentSecurityPolicy: {
        'default-src': ["'self'"],
        'script-src': ["'self'"],
        'style-src': ["'self'", "'unsafe-inline'"],
        'img-src': ["'self'", 'data:'],
        'font-src': ["'self'", 'data:'],
        'connect-src': ["'self'", ...cspConnectOrigins],
        'frame-ancestors': ["'self'"],
        'object-src': ["'none'"],
        'base-uri': ["'self'"],
      },
      hsts: isProd ? { maxAge: 31_536_000, includeSubDomains: true } : false,
    }),
  );

  const corsOriginOption = isProd
    ? explicitCorsSet.size > 0
      ? (reqOrigin: string) => explicitCorsSet.has(reqOrigin.trim().toLowerCase())
      : false
    : explicitCorsSet.size > 0
      ? (reqOrigin: string) => {
          const norm = reqOrigin.trim().toLowerCase();
          return ALLOWED_DEV_CORS_ORIGINS.test(norm) || explicitCorsSet.has(norm);
        }
      : ALLOWED_DEV_CORS_ORIGINS;

  app.use(
    cors({
      origin: corsOriginOption,
      credentials: false,
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id', 'X-Nulweld-Admin'],
    }),
  );
  app.use(
    rateLimit({
      windowMs: opts.loginRateLimitWindowMs ?? 60_000,
      max: opts.loginRateLimitMax ?? 20,
      store: loginRateLimitStore,
      skip: (ctx: any) => ctx.method !== 'POST',
      message: 'Too many login attempts. Please try again later.',
    }),
    { path: ['/api/auth/login', '/api/auth/demo-login'] },
  );
  app.use(
    rateLimit({
      windowMs: opts.realtimeRateLimitWindowMs ?? 60_000,
      max: opts.realtimeRateLimitMax ?? (isProd ? 30 : 120),
      store: realtimeRateLimitStore,
      skip: (ctx: any) => ctx.method === 'OPTIONS',
      message: 'Too many realtime connection requests. Please try again later.',
    }),
    { path: ['/api/orders/realtime-ticket', '/api/orders/stream'] },
  );

  await app.init();

  const dataSource = app.get<DataSource>(DataSource);
  dataSourceRef.current = dataSource;
  const passwordService = app.get<PasswordService>(PasswordService);

  let seedResult: SeedResult | null = null;
  const shouldSeed = isProd ? false : opts.seed !== false;
  if (shouldSeed) {
    seedResult = await seedDemoDatabase(dataSource, passwordService);
  }

  return {
    app,
    dataSource,
    seedResult,
    auditLog,
  };
}

function tryCreateDefaultAppModule() {
  if (isProductionPosture()) {
    try {
      resolveJwtSecret(process.env.JWT_SECRET);
    } catch {
      return null;
    }
  }
  return createAppModule();
}

export const AppModule = tryCreateDefaultAppModule();
export default AppModule;
