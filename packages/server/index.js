// @ts-check
/**
 * `@nulweld/server` — Zero-dependency NestJS-inspired backend framework for Node.js 24 LTS.
 * Pure ES Modules. Zero external dependencies.
 */

// Shared Metadata Registry
export {
  MODULE_META,
  CONTROLLER_META,
  ROUTES_META,
  INJECTABLE_META,
  INJECT_META,
  PARAM_TYPES_META,
  ROUTE_PARAMS_META,
  GUARDS_META,
  INTERCEPTORS_META,
  PIPES_META,
  FILTERS_META,
  ROUTE_META,
  GATEWAY_META,
  LIFECYCLE_META,
  ROUTE_META_KEYS,
} from './metadata.js';

// Node 22/24 Compat Helpers
export {
  ASYNC_DISPOSE,
  DISPOSE,
  escapeRegExp,
  isError,
  isProductionEnv,
  URLPatternCompat,
  createURLPattern,
  loadEnvFileSafe,
} from './compat.js';

// DI & RequestContext
export {
  Scope,
  createToken,
  forwardRef,
  isForwardRef,
  resolveForwardRef,
  tokenToString,
  defineService,
  Injectable,
  inject,
  runInInjectionContext,
  RequestContext,
  requestContextStorage,
  diResolveChannel,
} from './di.js';

// Module System & Container
export {
  defineModule,
  ModuleRef,
  ModuleContainer,
  DiEncapsulationError,
  CircularDependencyError,
} from './module.js';

// Controllers & Routing
export {
  Router,
  normalizePath,
  joinPaths,
  matchPathPattern,
} from './router.js';
export {
  defineController,
  route,
  RouteRegistry,
} from './controller.js';

// Request Pipeline, ExecutionContext & Pipes
export {
  ExecutionContext,
  RequestPipeline,
  ValidationPipe,
  UuidPipe,
  ParseIntPipe,
  ParseFloatPipe,
  ParseBoolPipe,
  DefaultValuePipe,
  validateWithSchema,
  isDtoClass,
  resolveDtoSchema,
  userHasRole,
  userHasPermission,
  enforceRouteRbac,
  parseCookies,
  serializeCookie,
  normalizeToResponse,
  httpRequestChannel,
} from './pipeline.js';

// RFC 9457 Exceptions & Filters
export {
  HttpException,
  BadRequestException,
  UnauthorizedException,
  ForbiddenException,
  NotFoundException,
  MethodNotAllowedException,
  ConflictException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
  UnprocessableEntityException,
  TooManyRequestsException,
  InternalServerErrorException,
  ServiceUnavailableException,
  DefaultExceptionFilter,
  normalizeToHttpException,
  exceptionToResponse,
  ERROR_FORMATS,
} from './exceptions.js';

// Styled Dev / JSON Prod Logger
export {
  Logger,
  redactSensitive,
  setLoggerContextProvider,
} from './logger.js';

// Transport Adapters
export {
  NodeHttpAdapter,
  incomingMessageToWebRequest,
  writeWebResponseToNode,
} from './http-adapter.js';
export { NodeHttp2Adapter } from './http2-adapter.js';

// Batteries-Included Modules
export { ConfigModule, ConfigService, CONFIG_OPTIONS } from './config.js';
export {
  DANGEROUS_KEYS,
  isDangerousKeyPath,
  assertNoPrototypePollution,
  safeJsonParse,
  safeParseSearchParams,
  readBoundedBody,
  parseRequestBody,
  bodyParser,
  securityHeaders,
  cors,
  csrf,
  MemoryRateLimitStore,
  rateLimit,
  resolveClientIp,
} from './security.js';
export { Throttle, SkipThrottle, ThrottleGuard, ThrottlerException } from './throttle.js';
export {
  AUTH_OPTIONS,
  AuthModule,
  JwtService,
  PasswordService,
  AuthGuard,
  Public,
  RequireRoles,
  RequirePermissions,
  RequireAnyPermission,
  signCookieValue,
  verifySignedCookie,
  setSignedCookie,
  getSignedCookie,
} from './auth.js';
export {
  sse,
  WS_OPCODES,
  computeWebSocketAccept,
  encodeWsFrame,
  WebSocketConnection,
  WebSocketGatewayRuntime,
  WebSocketServer,
  defineGateway,
  wsMessageChannel,
} from './realtime.js';
export { EventBus } from './events.js';
export {
  SCHEDULER_OPTIONS,
  SchedulerModule,
  SchedulerService,
  parseCronExpression,
  matchesCron,
  getNextCronDate,
} from './scheduler.js';
export { OpenApiModule, generateOpenApiDocument } from './openapi.js';
export {
  HEALTH_OPTIONS,
  HealthModule,
  HealthService,
} from './health.js';
export {
  METRICS_OPTIONS,
  PROMETHEUS_CONTENT_TYPE,
  DEFAULT_HISTOGRAM_BUCKETS,
  CounterMetric,
  GaugeMetric,
  HistogramMetric,
  MetricsRegistry,
  MetricsService,
  MetricsModule,
  createOpenTelemetryBridge,
} from './metrics.js';
export {
  ORM_OPTIONS,
  DATA_SOURCE_TOKEN,
  ENTITY_MANAGER_TOKEN,
  OrmModule,
  getOrmRepositoryToken,
} from './orm.js';
export {
  compress,
  negotiateEncoding,
  isCompressibleContentType,
} from './compress.js';
export {
  SSR_OPTIONS,
  WEB_APP_OPTIONS,
  StaticAssetsModule,
  SsrModule,
  WebAppModule,
  createStaticAssetsMiddleware,
  createSsrMiddleware,
  createWebAppMiddleware,
  buildSitemapXml,
  buildRobotsTxt,
  hasUnsafePath,
  resolveStaticSafePath,
  computeImportMapCspHashes,
  mergeCspScriptHashes,
} from './static-ssr.js';

// First-Class NestJS-Style Server Decorators
export {
  Module,
  Global,
  Inject,
  Optional,
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Head,
  Options,
  HttpCode,
  Header,
  Param,
  Query,
  Body,
  Headers,
  Req,
  Ctx,
  UseGuards,
  UseInterceptors,
  UsePipes,
  UseFilters,
  SetMetadata,
  RawBodyCapture,
  createParamDecorator,
  Redirect,
  applyDecorators,
  Version,
  OnModuleInit,
  OnInit,
  OnApplicationBootstrap,
  BeforeApplicationShutdown,
  OnModuleDestroy,
  OnDestroy,
  OnApplicationShutdown,
  __applyClassDecorators,
  __applyMemberDecorators,
  __applyParamDecorators,
} from './decorators.js';

// Application Factory
export { ResolveServerApp, createServer } from './app.js';
