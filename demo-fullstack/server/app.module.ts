import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AdminModule, defineAdminResource, type AdminAuditEntry } from '../../packages/admin/index.js';
import { createApp } from '../../packages/core/index.js';
import { DevToolsModule } from '../../packages/devtools/index.js';
import { DataSource } from '../../packages/orm/index.js';
import { s } from '../../packages/schema/index.js';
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
} from '../../packages/server/index.js';
import { nulweldUI } from '../../packages/ui/index.js';
import { FullstackApp } from '../web/app.tsx';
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
import { ORDER_CHANGED_EVENT } from './orders.gateway.ts';
import { OrdersModule } from './orders.module.ts';
import { seedDemoDatabase, type SeedResult } from './seed.ts';

const DEFAULT_DEV_JWT_SECRET = 'nulweld-fullstack-demo-dev-secret-hs256-32bytes!';
const MIN_PROD_JWT_SECRET_LENGTH = 32;
const ALLOWED_DEV_CORS_ORIGINS = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;

/**
 * Resolve & validate JWT_SECRET.
 * Strictly throws when `NODE_ENV === 'production'` if `JWT_SECRET` is missing, shorter than 32 chars,
 * or still set to the committed development fallback secret.
 */
export function resolveJwtSecret(explicitSecret?: string): string {
  const isProd = process.env.NODE_ENV === 'production';
  const candidate = String(explicitSecret ?? process.env.JWT_SECRET ?? '').trim();
  if (isProd) {
    if (!candidate || candidate.length < MIN_PROD_JWT_SECRET_LENGTH || candidate === DEFAULT_DEV_JWT_SECRET) {
      throw new Error(
        `Security configuration error: JWT_SECRET must be explicitly set to a strong secret (>= ${MIN_PROD_JWT_SECRET_LENGTH} characters and not the default dev secret) when NODE_ENV === "production".`,
      );
    }
    return candidate;
  }
  return candidate || DEFAULT_DEV_JWT_SECRET;
}

const AppConfigSchema = s.object({
  NODE_ENV: s.string().default('development'),
  HOST: s.string().default('127.0.0.1'),
  PORT: s.coerce.number().int().min(0).max(65535).default(4000),
  JWT_SECRET: s.string().min(16).default(DEFAULT_DEV_JWT_SECRET),
  DATABASE_PATH: s.string().default(':memory:'),
});

export interface CreateFullstackAppOptions {
  database?: string;
  synchronize?: boolean;
  jwtSecret?: string;
  seed?: boolean;
  devToolsEnabled?: boolean;
  loginRateLimitMax?: number;
  loginRateLimitWindowMs?: number;
  onAudit?: (entry: AdminAuditEntry) => void | Promise<void>;
  logger?: LoggerOptions;
  accessLog?: boolean;
  shutdownHooks?: boolean;
  renderMode?: 'spa' | 'ssr' | 'api-only';
  webRoot?: string;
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
  const rateLimitStore = runtimeHooks.rateLimitStore ?? null;
  const adminPasswordService = new PasswordService();

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const isProd = process.env.NODE_ENV === 'production';
  const envMode = String(process.env.NULWELD_RENDER_MODE || '').trim().toLowerCase();
  const builtWebDir = fs.existsSync(path.resolve(__dirname, '../client/index.html'))
    ? path.resolve(__dirname, '../client')
    : null;
  const devWebDir = path.resolve(__dirname, '../web');
  const resolvedRenderMode: 'spa' | 'ssr' | 'api-only' =
    opts.renderMode ??
    (envMode === 'ssr' || envMode === 'spa' || envMode === 'api-only'
      ? envMode
      : builtWebDir
        ? 'spa'
        : 'api-only');
  const resolvedWebRoot =
    opts.webRoot ??
    process.env.NULWELD_WEB_DIR ??
    (resolvedRenderMode === 'ssr' ? (builtWebDir ?? devWebDir) : builtWebDir);

  @Injectable()
  class RuntimeLifecycleHook implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy, OnApplicationShutdown {
    constructor(private readonly ds: DataSource) {}

    onModuleInit(): void {
      dataSourceRef.current = this.ds;
    }

    onApplicationBootstrap(): void {
      // Application module graph, routes, WebSocket gateways, and WebAppModule are ready
    }

    onModuleDestroy(): void {
      dataSourceRef.current = null;
      if (rateLimitStore) {
        rateLimitStore.close();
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
          PORT: process.env.PORT || '4000',
          JWT_SECRET: jwtSecret,
          DATABASE_PATH: dbOptions.database || ':memory:',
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
        enabled: opts.devToolsEnabled ?? (process.env.NODE_ENV !== 'production'),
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
                const role = data.role === 'ADMIN' ? 'ADMIN' : 'VIEWER';
                const defaultPerms = role === 'ADMIN' ? [...ADMIN_PERMISSIONS] : [...VIEWER_PERMISSIONS];
                const permissions =
                  Array.isArray(data.permissions) && data.permissions.length > 0
                    ? data.permissions
                    : defaultPerms;
                const randomSecret = crypto.randomBytes(24).toString('base64url');
                const passwordHash = await adminPasswordService.hash(randomSecret);
                return {
                  ...data,
                  role,
                  permissions,
                  passwordHash,
                };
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
  const isProd = process.env.NODE_ENV === 'production';
  // Enforce strong JWT_SECRET immediately on startup
  resolveJwtSecret(opts.jwtSecret);
  if (isProd && opts.seed === true) {
    throw new Error('Demo database seeding is strictly forbidden when NODE_ENV === "production".');
  }

  const auditLog: AdminAuditEntry[] = [];
  const eventBusRef: { current: EventBus | null } = { current: null };
  const dataSourceRef: { current: DataSource | null } = { current: null };
  const loginRateLimitStore = new MemoryRateLimitStore();

  const dbOptions = createDbOptions({
    database: opts.database,
    synchronize: opts.synchronize,
  });
  if (typeof dbOptions.database === 'string') {
    ensureDatabaseDirectory(dbOptions.database);
  }

  const RootModule = createAppModule(opts, {
    auditLog,
    eventBusRef,
    dataSourceRef,
    rateLimitStore: loginRateLimitStore,
  });
  const app = await createServer(RootModule, {
    logger: opts.logger ?? { context: 'FullstackDemo', level: 'info' },
    accessLog: opts.accessLog ?? false,
    shutdownHooks: opts.shutdownHooks ?? false,
    autoInit: false,
  });

  app.use(securityHeaders({ frameOptions: 'SAMEORIGIN' }));
  app.use(
    cors({
      origin: ALLOWED_DEV_CORS_ORIGINS,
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

  await app.init();
  eventBusRef.current = app.eventBus;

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
  if (process.env.NODE_ENV === 'production') {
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
