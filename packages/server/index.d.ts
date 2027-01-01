import type { AsyncLocalStorage } from 'node:async_hooks';
import type { KeyObject } from 'node:crypto';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import type { Http2SecureServer, Http2Server } from 'node:http2';
import type { Socket } from 'node:net';
import type { OnModuleInit, BeforeApplicationShutdown, OnModuleDestroy } from './decorators.js';

// ============================================================================
// Metadata Symbols
// ============================================================================

export declare const MODULE_META: unique symbol;
export declare const CONTROLLER_META: unique symbol;
export declare const ROUTES_META: unique symbol;
export declare const INJECTABLE_META: unique symbol;
export declare const INJECT_META: unique symbol;
export declare const PARAM_TYPES_META: unique symbol;
export declare const ROUTE_PARAMS_META: unique symbol;
export declare const GUARDS_META: unique symbol;
export declare const INTERCEPTORS_META: unique symbol;
export declare const PIPES_META: unique symbol;
export declare const FILTERS_META: unique symbol;
export declare const ROUTE_META: unique symbol;
export declare const GATEWAY_META: unique symbol;
export declare const LIFECYCLE_META: unique symbol;
export declare const ROUTE_META_KEYS: {
  readonly PUBLIC: 'isPublic';
  readonly ROLES: 'roles';
  readonly ROLE_GROUPS: 'roleGroups';
  readonly PERMISSIONS: 'permissions';
  readonly ANY_PERMISSIONS: 'anyPermissions';
  readonly ANY_PERMISSION_GROUPS: 'anyPermissionGroups';
  readonly STATUS: 'status';
  readonly HEADERS: 'headers';
  readonly VERSION: 'version';
  readonly RAW_BODY: 'rawBody';
  readonly REDIRECT: 'redirect';
  readonly THROTTLE: 'throttle';
  readonly SKIP_THROTTLE: 'skipThrottle';
};

// ============================================================================
// Node 22/24 Compat
// ============================================================================

export declare const ASYNC_DISPOSE: typeof Symbol.asyncDispose;
export declare const DISPOSE: typeof Symbol.dispose;
export declare function escapeRegExp(value: string): string;
export declare function isError(value: unknown): value is Error;
export declare function isProductionEnv(): boolean;
export declare class URLPatternCompat {
  pathname: string;
  constructor(init: string | { pathname?: string }, baseURL?: string);
  exec(input: string | { pathname?: string }, baseURL?: string): { pathname: { input: string; groups: Record<string, string | undefined> } } | null;
  test(input: string | { pathname?: string }, baseURL?: string): boolean;
}
export declare function createURLPattern(init: string | { pathname?: string }, baseURL?: string): URLPatternCompat;
export declare function loadEnvFileSafe(filePath: string): boolean;

// ============================================================================
// DI Container & Module System
// ============================================================================

export type ProviderScope = 'SINGLETON' | 'TRANSIENT' | 'REQUEST';
export declare const Scope: {
  readonly SINGLETON: 'SINGLETON';
  readonly TRANSIENT: 'TRANSIENT';
  readonly REQUEST: 'REQUEST';
};

export interface InjectionToken<T = any> extends Symbol {
  readonly __resolveTokenType?: T;
}

export type Constructor<T = any> = new (...args: any[]) => T;
export type AbstractConstructor<T = any> = abstract new (...args: any[]) => T;
export type Token<T = any> = InjectionToken<T> | Constructor<T> | AbstractConstructor<T> | string | symbol | ForwardRef<Token<T>>;

export interface ForwardRef<T = any> {
  resolve(): T;
}

export declare function createToken<T = any>(description?: string): InjectionToken<T>;
export declare function forwardRef<T>(fn: () => T): ForwardRef<T>;
export declare function isForwardRef(value: unknown): value is ForwardRef;
export declare function resolveForwardRef<T>(value: T | ForwardRef<T>): T;
export declare function tokenToString(token: unknown): string;

export interface ClassProvider<T = any> {
  provide: Token<T>;
  useClass: Constructor<T>;
  scope?: ProviderScope;
}

export interface ValueProvider<T = any> {
  provide: Token<T>;
  useValue: T;
}

export interface FactoryProvider<T = any> {
  provide: Token<T>;
  useFactory: (...deps: any[]) => T | Promise<T>;
  inject?: Array<Token | { token: Token; optional?: boolean }>;
  scope?: ProviderScope;
}

export interface ExistingProvider<T = any> {
  provide: Token<T>;
  useExisting: Token<T>;
}

export interface ServiceDescriptor<T = any> {
  readonly provide: InjectionToken<T>;
  readonly name: string;
  readonly scope: ProviderScope;
  readonly useFactory: () => T | Promise<T>;
}

export type Provider<T = any> =
  | Constructor<T>
  | ServiceDescriptor<T>
  | ClassProvider<T>
  | ValueProvider<T>
  | FactoryProvider<T>
  | ExistingProvider<T>;

export interface LifecycleHooksOptions {
  onModuleInit?: () => void | Promise<void>;
  onInit?: () => void | Promise<void>;
  onApplicationBootstrap?: () => void | Promise<void>;
  beforeApplicationShutdown?: (signal?: string) => void | Promise<void>;
  onModuleDestroy?: () => void | Promise<void>;
  onDestroy?: () => void | Promise<void>;
  onApplicationShutdown?: (signal?: string) => void | Promise<void>;
}

export declare function defineService<T>(config: {
  name?: string;
  token?: InjectionToken<T>;
  scope?: ProviderScope;
  setup: () => T | Promise<T>;
} & LifecycleHooksOptions): ServiceDescriptor<T>;
export declare function defineService<T extends Constructor>(
  ServiceClass: T,
  options?: { scope?: ProviderScope }
): T;

export declare function Injectable(options?: { scope?: ProviderScope }): ClassDecorator;
export declare function Injectable<T extends Constructor>(target: T, options?: { scope?: ProviderScope }): T;

export declare function inject<T>(token: Token<T>): T;
export declare function inject<T, D = T>(token: Token<T>, options: { optional?: boolean; defaultValue: D }): T | D;
export declare function inject<T>(token: Token<T>, options: { optional: true }): T | undefined;
export declare function inject<T>(token: Token<T>, options?: { optional?: boolean; defaultValue?: T }): T;
export declare function runInInjectionContext<T>(
  resolver: (token: any, opts?: { optional?: boolean; defaultValue?: any }) => any,
  fn: () => T
): T;

export interface RequestContextStore {
  requestId: string;
  traceId?: string;
  user?: any;
  tenantId?: string;
  signal?: AbortSignal;
  startTime: number;
  method?: string;
  pathname?: string;
  store: Map<any, any>;
  requestScopedInstances: Map<any, any>;
  requestScopedPending?: Map<any, Promise<any>>;
}

export declare const requestContextStorage: AsyncLocalStorage<RequestContextStore>;

export declare class RequestContext {
  run<T>(initial: Partial<RequestContextStore> & { requestId: string }, fn: () => T): T;
  readonly current: RequestContextStore | undefined;
  readonly requestId: string | undefined;
  readonly traceId: string | undefined;
  user: any;
  tenantId: string | undefined;
  readonly signal: AbortSignal | undefined;
  readonly startTime: number | undefined;
  readonly store: Map<any, any> | undefined;
  get<T = any>(key: any): T | undefined;
  set(key: any, value: any): void;
}

export interface ModuleDefinition<
  Controllers extends readonly any[] = readonly any[],
  Imports extends readonly any[] = readonly any[],
> extends LifecycleHooksOptions {
  name?: string;
  imports?: Imports;
  controllers?: Controllers;
  providers?: Provider[];
  exports?: Array<Provider | Token | ModuleRefType>;
  global?: boolean;
  middleware?: MiddlewareInput[];
  gateways?: GatewayDescriptor[];
}

export interface DynamicModule<
  Controllers extends readonly any[] = readonly any[],
  Imports extends readonly any[] = readonly any[],
> extends ModuleDefinition<Controllers, Imports> {
  module: ModuleDescriptor | Constructor;
}

export interface ModuleDescriptor<
  Controllers extends readonly any[] = readonly any[],
  Imports extends readonly any[] = readonly any[],
> extends Required<Pick<ModuleDefinition<Controllers, Imports>, 'name' | 'imports' | 'controllers' | 'providers' | 'exports' | 'global' | 'middleware' | 'gateways'>> {}

export type ModuleRefType = ModuleDescriptor | DynamicModule | Constructor | ForwardRef<any> | Promise<DynamicModule>;

export declare function defineModule<
  const Controllers extends readonly any[] = readonly any[],
  const Imports extends readonly any[] = readonly any[],
>(definition: ModuleDefinition<Controllers, Imports>): ModuleDescriptor<Controllers, Imports>;

export declare class DiEncapsulationError extends Error {
  token?: string;
  requestingModule?: string;
  definingModule?: string;
}

export declare class CircularDependencyError extends Error {
  cycle: string[];
}

export declare class ModuleRef {
  get<T>(token: Token<T>, opts?: { strict?: boolean; optional?: boolean }): T;
  resolve<T>(token: Token<T>, opts?: { optional?: boolean }): Promise<T>;
}

export interface ModuleGraphNode {
  id: string;
  name: string;
  global: boolean;
  imports: string[];
  exports: string[];
  providers: Array<{ token: string; kind: string; scope: ProviderScope; exported: boolean }>;
  controllers: Array<{ name: string; prefix: string }>;
}

export interface ModuleGraph {
  rootModule: string | null;
  modules: ModuleGraphNode[];
}

export type LifecyclePhase =
  | 'onModuleInit'
  | 'onApplicationBootstrap'
  | 'beforeApplicationShutdown'
  | 'onModuleDestroy'
  | 'onApplicationShutdown';

export declare class ModuleContainer {
  logger: Logger;
  requestContext: RequestContext;
  constructor(options?: { logger?: Logger; overrides?: Map<any, any>; coreProviders?: any[] });
  registerAppLifecycleHook(phase: LifecyclePhase, fn: (arg?: any) => void | Promise<void>): void;
  compile(RootModule: ModuleRefType): Promise<void>;
  bootstrap(): Promise<void>;
  shutdown(signal?: string): Promise<void>;
  get<T>(token: Token<T>, opts?: { moduleNode?: any; strict?: boolean; optional?: boolean }): T;
  resolveSync<T>(token: Token<T>, requestingModule: any, opts?: { optional?: boolean }): T;
  resolveAsync<T>(token: Token<T>, requestingModule: any, opts?: { optional?: boolean }): Promise<T>;
  resolvePipelineComponent(item: any, moduleNode?: any, opts?: { isGlobal?: boolean }): any;
  resolvePipelineComponentAsync(item: any, moduleNode?: any, opts?: { isGlobal?: boolean }): Promise<any>;
  getModuleGraph(): ModuleGraph;
}

// ============================================================================
// Schema Inference & Route Typing (`InferRoutes<typeof AppModule>`)
// ============================================================================

export type InferSchemaOutput<S> =
  S extends { _output: infer O } ? O
  : S extends { '~standard': { types?: { output: infer O } } } ? O
  : S extends { parse: (v: any) => infer O } ? O
  : S extends abstract new (...args: any[]) => infer I ? I
  : any;

export interface RouteDescriptor<
  Method extends string = string,
  Path extends string = string,
  ParamsSchema = undefined,
  QuerySchema = undefined,
  BodySchema = undefined,
  Return = any,
> {
  readonly method: Method;
  readonly path: Path;
  readonly summary?: string;
  readonly description?: string;
  readonly tags?: string[];
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly version?: string | string[];
  readonly params?: ParamsSchema;
  readonly query?: QuerySchema;
  readonly body?: BodySchema;
  readonly headersSchema?: any;
  readonly response?: any;
  readonly guards: GuardInput[];
  readonly interceptors: InterceptorInput[];
  readonly pipes: PipeInput[];
  readonly filters: ExceptionFilterInput[];
  readonly meta: Record<string, any>;
  readonly handler: (ctx: TypedExecutionContext<
    ParamsSchema extends undefined ? Record<string, string> : InferSchemaOutput<ParamsSchema>,
    QuerySchema extends undefined ? Record<string, string | string[]> : InferSchemaOutput<QuerySchema>,
    BodySchema extends undefined ? any : InferSchemaOutput<BodySchema>
  >) => Return;
}

export interface RouteConfig<ParamsSchema, QuerySchema, BodySchema, Return> {
  summary?: string;
  description?: string;
  tags?: string[];
  status?: number;
  headers?: Record<string, string>;
  version?: string | string[];
  params?: ParamsSchema;
  query?: QuerySchema;
  body?: BodySchema;
  headersSchema?: any;
  response?: any;
  guards?: GuardInput[];
  interceptors?: InterceptorInput[];
  pipes?: PipeInput[];
  filters?: ExceptionFilterInput[];
  meta?: Record<string, any>;
  public?: boolean;
  /** Capture the raw request bytes as `ctx.rawBody` (available to guards/pipes/handler) for HMAC verification. */
  rawBody?: boolean | { maxBytes?: number };
  roles?: string | string[];
  permissions?: string | string[];
  anyPermissions?: string | string[];
  handler: (ctx: TypedExecutionContext<
    ParamsSchema extends undefined ? Record<string, string> : InferSchemaOutput<ParamsSchema>,
    QuerySchema extends undefined ? Record<string, string | string[]> : InferSchemaOutput<QuerySchema>,
    BodySchema extends undefined ? any : InferSchemaOutput<BodySchema>
  >) => Return;
}

export type RouteBuilderFn<Method extends string> = {
  <Path extends string, Return = any>(
    path: Path,
    handler: (ctx: ExecutionContext) => Return
  ): RouteDescriptor<Method, Path, undefined, undefined, undefined, Return>;
  <Path extends string, ParamsSchema = undefined, QuerySchema = undefined, BodySchema = undefined, Return = any>(
    path: Path,
    config: RouteConfig<ParamsSchema, QuerySchema, BodySchema, Return>
  ): RouteDescriptor<Method, Path, ParamsSchema, QuerySchema, BodySchema, Return>;
};

export declare const route: {
  readonly get: RouteBuilderFn<'GET'>;
  readonly post: RouteBuilderFn<'POST'>;
  readonly put: RouteBuilderFn<'PUT'>;
  readonly patch: RouteBuilderFn<'PATCH'>;
  readonly delete: RouteBuilderFn<'DELETE'>;
  readonly head: RouteBuilderFn<'HEAD'>;
  readonly options: RouteBuilderFn<'OPTIONS'>;
};

export type ControllerSetupResult<
  Routes extends Record<string, any> = Record<string, any>,
> = Routes & LifecycleHooksOptions;

export interface ControllerDescriptor<
  Prefix extends string = string,
  Routes extends Record<string, any> = Record<string, any>,
> extends LifecycleHooksOptions {
  readonly prefix: Prefix;
  readonly name: string;
  readonly tags: string[];
  readonly version?: string | string[];
  readonly guards: GuardInput[];
  readonly interceptors: InterceptorInput[];
  readonly pipes: PipeInput[];
  readonly filters: ExceptionFilterInput[];
  readonly meta: Record<string, any>;
  readonly setup?: () => ControllerSetupResult<Routes>;
  readonly routes?: Routes;
}

export declare function defineController<
  const Prefix extends string,
  Routes extends Record<string, any> = Record<string, any>,
>(
  prefix: Prefix,
  options: LifecycleHooksOptions & {
    name?: string;
    tags?: string[];
    version?: string | string[];
    guards?: GuardInput[];
    interceptors?: InterceptorInput[];
    pipes?: PipeInput[];
    filters?: ExceptionFilterInput[];
    meta?: Record<string, any>;
    setup?: () => ControllerSetupResult<Routes>;
    routes?: Routes;
  }
): ControllerDescriptor<Prefix, Routes>;

export type InferRouteContract<R> =
  R extends RouteDescriptor<infer M, infer P, infer PS, infer QS, infer BS, infer Ret>
    ? {
        method: M;
        path: P;
        params: PS extends undefined ? Record<string, string> : InferSchemaOutput<PS>;
        query: QS extends undefined ? Record<string, any> : InferSchemaOutput<QS>;
        body: BS extends undefined ? undefined : InferSchemaOutput<BS>;
        response: Awaited<Ret>;
      }
    : never;

export type InferControllerRoutes<C> =
  C extends ControllerDescriptor<infer _Prefix, infer Routes>
    ? { [K in keyof Routes as Routes[K] extends RouteDescriptor<any, any, any, any, any, any> ? K : never]: InferRouteContract<Routes[K]> }
    : Record<string, any>;

export type InferRoutes<M> =
  M extends ModuleDescriptor<infer Controllers, infer _Imports>
    ? { [K in keyof Controllers as Controllers[K] extends ControllerDescriptor<any, any> ? string : never]: InferControllerRoutes<Controllers[K]> }
    : Record<string, any>;

// ============================================================================
// Router, ExecutionContext, Pipeline, Guards, Interceptors, Pipes, Filters
// ============================================================================

export declare function normalizePath(rawPath: string): string;
export declare function joinPaths(...parts: Array<string | undefined | null>): string;
export declare function matchPathPattern(
  pattern: string | RegExp | { test(x: any): boolean } | Array<any>,
  pathname: string,
  opts?: { exactRoot?: boolean }
): boolean;

export declare class Router {
  add(method: string, rawPath: string, routeRecord: any): void;
  match(method: string, rawPathname: string):
    | { matched: true; route: any; params: Record<string, string>; isHeadFallback: boolean }
    | { matched: false; status: 400; badUrl: true; allowedMethods: string[]; message?: string }
    | { matched: false; status: 404 | 405; allowedMethods: string[] };
}

export interface RouteManifestEntry {
  id: string;
  module: string;
  controller: string;
  handler: string;
  method: string;
  path: string;
  fullPath: string;
  version: string | string[] | null;
  summary: string;
  description: string;
  tags: string[];
  status: number;
  isPublic: boolean;
  roles: string[];
  permissions: string[];
  anyPermissions: string[];
  meta: Record<string, any>;
  guards: string[];
  interceptors: string[];
  pipes: string[];
  filters: string[];
  schemas: {
    params: any;
    query: any;
    body: any;
    headers: any;
    response: any;
  };
}

export declare class RouteRegistry {
  globalPrefix: string;
  versionPrefix: string;
  onDuplicateRoute: 'overwrite' | 'warn' | 'error';
  router: Router;
  routes: any[];
  constructor(options?: {
    globalPrefix?: string;
    versionPrefix?: string;
    onDuplicateRoute?: 'overwrite' | 'warn' | 'error';
    logger?: { warn?: (msg: string, meta?: any) => void };
  });
  registerFromContainer(container: ModuleContainer): void;
  registerController(controllerDef: any, instance: any, moduleNode: any, container: ModuleContainer, precomputedSetup?: any): void;
  addRawRoute(routeDef: any): void;
  getRouteManifest(): RouteManifestEntry[];
  getOpenApiDocument(options?: OpenApiOptions): OpenApiDocument;
}

export interface CookieOptions {
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  path?: string;
  domain?: string;
  maxAge?: number;
  expires?: Date;
}

export declare class ExecutionContext<
  Params = Record<string, any>,
  Query = Record<string, any>,
  Body = any,
> {
  readonly request: Request;
  readonly method: string;
  readonly url: URL;
  readonly rawUrl: string;
  readonly pathname: string;
  readonly requestId: string;
  readonly traceId?: string;
  readonly signal: AbortSignal;
  readonly ip: string;
  params: Params;
  query: Query;
  body: Body;
  readonly rawHeaders: Headers;
  /** Raw request body bytes; set only on routes that opt in with `rawBody` / `@RawBodyCapture()`. */
  rawBody?: Buffer;
  /** Route registry (used by OpenAPI export). */
  readonly routeRegistry: RouteRegistry;
  headers: Record<string, string>;
  cookies: Record<string, string>;
  readonly responseHeaders: Headers;
  status: number | null;
  route: any;
  meta: Record<string, any>;
  readonly state: Map<any, any>;
  user: any;
  tenantId: string | undefined;
  constructor(init: {
    request: Request;
    url: URL;
    rawUrl?: string;
    requestId: string;
    traceId?: string;
    signal: AbortSignal;
    ip?: string;
    query: Query;
    cookies: Record<string, string>;
    bodyOptions?: BodyParserOptions;
  });
  getHeader(name: string): string | null;
  setHeader(name: string, value: string): this;
  appendHeader(name: string, value: string): this;
  setStatus(code: number): this;
  /** Parse the request body now (once) and return it, e.g. from a guard that needs `ctx.body`. */
  readBody(): Promise<any>;
  setCookie(name: string, value: string, options?: CookieOptions): this;
  getMetadata<T = any>(key: string): T;
  getHandler(): Function | undefined;
  getRoute(): any;
}

export type TypedExecutionContext<P, Q, B> = ExecutionContext<P, Q, B>;

export type MiddlewareFn = (ctx: ExecutionContext, next: () => Promise<any>) => any | Promise<any>;
export type MiddlewareInput = MiddlewareFn | { use: MiddlewareFn; path?: any; exclude?: any };

export interface CanActivate {
  canActivate(ctx: ExecutionContext): boolean | Promise<boolean>;
}
export type GuardInput = CanActivate | Constructor<CanActivate> | ((ctx: ExecutionContext) => boolean | Promise<boolean>);

export interface ResolveInterceptor {
  intercept(ctx: ExecutionContext, next: () => Promise<any>): any | Promise<any>;
}
export type InterceptorInput = ResolveInterceptor | Constructor<ResolveInterceptor> | ((ctx: ExecutionContext, next: () => Promise<any>) => any | Promise<any>);

export interface PipeTransform<TIn = any, TOut = any> {
  transform(value: TIn, meta?: { type?: string; data?: string; schema?: any; metatype?: any }): TOut | Promise<TOut>;
}
export type PipeInput = PipeTransform | Constructor<PipeTransform> | Constructor<any> | ((value: any, meta?: any) => any) | { safeParse?: Function; '~standard'?: any };

export interface ExceptionFilter {
  catchTypes?: Array<Constructor<Error>>;
  catch(exception: unknown, ctx: ExecutionContext): Response | any | Promise<Response | any>;
}
export type ExceptionFilterInput = ExceptionFilter | Constructor<ExceptionFilter> | ((exception: unknown, ctx: ExecutionContext) => Response | any);

export interface ValidationPipeOptions {
  /** Accepted for NestJS compatibility. Validated values are always returned transformed (DTO instances, coerced schema output). */
  transform?: boolean;
  whitelist?: boolean;
  forbidNonWhitelisted?: boolean;
  groups?: readonly string[];
}

export declare class ValidationPipe implements PipeTransform {
  schema: any;
  options?: ValidationPipeOptions;
  constructor(schemaOrOptions?: any, options?: ValidationPipeOptions);
  transform(value: any, meta?: { type?: string; data?: string; schema?: any; metatype?: any }): Promise<any>;
}
export declare class UuidPipe implements PipeTransform<string, string> {
  transform(value: string, meta?: any): string;
}
export declare class ParseIntPipe implements PipeTransform<string | number, number> {
  transform(value: string | number, meta?: any): number;
}
export declare class ParseFloatPipe implements PipeTransform<string | number, number> {
  transform(value: string | number, meta?: any): number;
}
export declare class ParseBoolPipe implements PipeTransform<string | boolean, boolean> {
  transform(value: string | boolean, meta?: any): boolean;
}
export declare class DefaultValuePipe<T = any> implements PipeTransform<T | undefined | null, T> {
  constructor(defaultValue: T);
  transform(value: T | undefined | null): T;
}

export declare function validateWithSchema(
  schema: any,
  value: any,
  targetLabel?: string,
  options?: ValidationPipeOptions,
): Promise<any>;
export declare function isDtoClass(candidate: unknown): boolean;
export declare function resolveDtoSchema(dtoClass: any, options?: ValidationPipeOptions): any | null;
export declare function userHasRole(user: any, role: string): boolean;
export declare function userHasPermission(user: any, permission: string): boolean;
export declare function enforceRouteRbac(ctx: ExecutionContext): void;
export declare function parseCookies(cookieHeader: string | null): Record<string, string>;
export declare function serializeCookie(name: string, value: string, options?: CookieOptions): string;
export declare function normalizeToResponse(
  result: any,
  ctx: ExecutionContext,
  route: any,
  isHeadFallback: boolean,
  options?: { drainCtxHeaders?: boolean },
): Response;

export declare class RequestPipeline {
  middlewares: Array<{ fn: MiddlewareFn; path?: any; exclude?: any }>;
  globalGuards: GuardInput[];
  globalInterceptors: InterceptorInput[];
  globalPipes: PipeInput[];
  globalFilters: ExceptionFilterInput[];
  constructor(options: {
    container: ModuleContainer;
    routeRegistry: RouteRegistry;
    logger: Logger;
    exposeInternalErrors?: boolean;
    accessLog?: boolean;
    bodyOptions?: BodyParserOptions;
  });
  useMiddleware(middleware: MiddlewareInput, opts?: { path?: any; exclude?: any }): void;
  close(): Promise<void>;
  handle(request: Request, transportMeta?: { ip?: string; rawUrl?: string }): Promise<Response>;
}

// ============================================================================
// RFC 9457 Exceptions
// ============================================================================

export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance?: string;
  requestId?: string;
  issues?: Array<{ path?: any[]; code?: string; message: string }>;
  [key: string]: any;
}

export interface HttpExceptionOptions {
  title?: string;
  type?: string;
  issues?: Array<{ path?: any[]; code?: string; message: string }>;
  headers?: Record<string, string>;
  extensions?: Record<string, any>;
  /** Exact response body to send instead of the generated one (JSON-serialised unless a string). */
  body?: unknown;
  cause?: unknown;
}

export declare class HttpException extends Error {
  readonly status: number;
  readonly statusCode: number;
  readonly title: string;
  readonly detail: string;
  readonly type: string;
  readonly issues?: Array<{ path?: any[]; code?: string; message: string }>;
  readonly headers: Record<string, string>;
  readonly extensions?: Record<string, any>;
  readonly body?: unknown;
  constructor(status: number, detail?: string, options?: HttpExceptionOptions);
  toProblemDetails(meta?: { instance?: string; requestId?: string }): ProblemDetails;
  /** NestJS default error body: `{ message, error, statusCode }` (`message` is an array for validation failures). */
  toNestBody(): { message?: string | string[]; error?: string; statusCode: number };
}

export declare class BadRequestException extends HttpException { constructor(detail?: string, options?: HttpExceptionOptions); }
export declare class UnauthorizedException extends HttpException { constructor(detail?: string, options?: HttpExceptionOptions); }
export declare class ForbiddenException extends HttpException { constructor(detail?: string, options?: HttpExceptionOptions); }
export declare class NotFoundException extends HttpException { constructor(detail?: string, options?: HttpExceptionOptions); }
export declare class MethodNotAllowedException extends HttpException { constructor(detail?: string, allowOrOptions?: string[] | HttpExceptionOptions); }
export declare class ConflictException extends HttpException { constructor(detail?: string, options?: HttpExceptionOptions); }
export declare class PayloadTooLargeException extends HttpException { constructor(detail?: string, options?: HttpExceptionOptions); }
export declare class UnsupportedMediaTypeException extends HttpException { constructor(detail?: string, options?: HttpExceptionOptions); }
export declare class UnprocessableEntityException extends HttpException { constructor(detail?: string, options?: HttpExceptionOptions); }
export declare class TooManyRequestsException extends HttpException { constructor(detail?: string, retryAfterOrOptions?: number | HttpExceptionOptions); }
export declare class InternalServerErrorException extends HttpException { constructor(detail?: string, options?: HttpExceptionOptions); }
export declare class ServiceUnavailableException extends HttpException { constructor(detail?: string, options?: HttpExceptionOptions); }
export declare class DefaultExceptionFilter implements ExceptionFilter {
  constructor(options?: { exposeInternalErrors?: boolean; errorFormat?: ErrorFormat });
  catch(exception: unknown, ctx: { pathname?: string; requestId?: string }): Response;
}
/** `problem`: RFC 9457 problem details (default). `nest`: NestJS `{ message, error, statusCode }`. */
export type ErrorFormat = 'problem' | 'nest';
export declare const ERROR_FORMATS: readonly ErrorFormat[];
export declare function normalizeToHttpException(err: unknown, options?: { exposeInternalErrors?: boolean }): HttpException;
export declare function exceptionToResponse(err: unknown, meta?: { instance?: string; requestId?: string; exposeInternalErrors?: boolean; errorFormat?: ErrorFormat }): Response;

// ============================================================================
// Logger
// ============================================================================

/** `log` is accepted as an alias of `info` (NestJS naming). */
export type LogLevel = 'verbose' | 'debug' | 'sql' | 'info' | 'log' | 'warn' | 'error' | 'fatal' | 'silent';

export interface LoggerOptions {
  context?: string;
  level?: LogLevel;
  format?: 'pretty' | 'json' | 'auto';
  colors?: boolean;
  redactKeys?: string[];
  slowSqlMs?: number;
  write?: (line: string, level: string) => void;
}

export declare class Logger {
  context: string;
  level: string;
  format: 'pretty' | 'json';
  colors: boolean;
  slowSqlMs: number;
  constructor(options?: LoggerOptions);
  child(context: string): Logger;
  isLevelEnabled(level: string): boolean;
  verbose(msg: string, meta?: Record<string, any> | Error): void;
  debug(msg: string, meta?: Record<string, any> | Error): void;
  fatal(msg: string, meta?: Record<string, any> | Error): void;
  info(msg: string, meta?: Record<string, any> | Error): void;
  log(msg: string, meta?: Record<string, any> | Error): void;
  warn(msg: string, meta?: Record<string, any> | Error): void;
  error(msg: string, meta?: Record<string, any> | Error): void;
  http(info: { method: string; path: string; status: number; durationMs: number; requestId?: string; bytes?: number }): void;
  sql(query: string, meta?: { params?: any[]; durationMs?: number; slowThresholdMs?: number }): void;
  banner(
    title: string,
    rows?: Array<[string, string] | { label: string; value: string; accent?: 'cyan' | 'green' | 'yellow' | 'dim' }>,
    opts?: { subtitle?: string }
  ): void;
}

export declare function redactSensitive(value: any, redactSet?: Set<string>): any;
export declare function setLoggerContextProvider(getter: () => ({ requestId?: string; traceId?: string; tenantId?: string } | undefined)): void;

// ============================================================================
// HTTP/1.1 & HTTP/2 Adapters
// ============================================================================

export interface TlsOptions {
  key: string | Buffer;
  cert: string | Buffer;
  ca?: string | Buffer;
}

export interface ListenInfo {
  port: number;
  host: string;
  url: string;
  server: Server | HttpsServer | Http2Server | Http2SecureServer;
}

export declare class NodeHttpAdapter {
  server: Server | HttpsServer | null;
  protocol: 'http' | 'https';
  constructor(options?: { tls?: TlsOptions; keepAliveTimeout?: number; headersTimeout?: number; requestTimeout?: number; maxHeaderSize?: number });
  onUpgrade(handler: (req: IncomingMessage, socket: Socket, head: Buffer) => boolean | void | Promise<boolean | void>): void;
  listen(handler: (request: Request, meta: { ip: string; rawUrl?: string }) => Promise<Response>, opts?: { port?: number; host?: string }): Promise<ListenInfo>;
  close(opts?: { drainTimeoutMs?: number }): Promise<void>;
}

export declare class NodeHttp2Adapter {
  server: Http2Server | Http2SecureServer | null;
  protocol: 'http' | 'https';
  constructor(options?: { tls?: TlsOptions; allowHTTP1?: boolean });
  listen(handler: (request: Request, meta: { ip: string; rawUrl?: string }) => Promise<Response>, opts?: { port?: number; host?: string }): Promise<ListenInfo>;
  close(opts?: { drainTimeoutMs?: number }): Promise<void>;
}

export declare function incomingMessageToWebRequest(req: IncomingMessage, protocol?: string, res?: ServerResponse): { request: Request; abortController: AbortController; ip: string };
export declare function writeWebResponseToNode(webResponse: Response, res: ServerResponse, options?: { closeConnection?: boolean }): Promise<void>;

// ============================================================================
// Config, Security, Auth, Realtime, Events, Scheduler, Health, ORM, Static/SSR
// ============================================================================

export declare const CONFIG_OPTIONS: InjectionToken<any>;
export declare class ConfigService<T extends Record<string, any> = Record<string, any>> {
  constructor(values: T);
  get<K extends keyof T>(key: K): T[K];
  get<K extends keyof T>(key: K, defaultValue: T[K]): T[K];
  getOrThrow<K extends keyof T>(key: K): NonNullable<T[K]>;
  getAll(): Readonly<T>;
  has(key: string): boolean;
  toJSON(): { keys: string[] };
}
export declare const ConfigModule: {
  forRoot(options?: {
    envFilePath?: string | string[] | false;
    schema?: any;
    source?: Record<string, any>;
    defaults?: Record<string, any>;
    global?: boolean;
    isGlobal?: boolean;
  }): DynamicModule;
};

export declare const DANGEROUS_KEYS: ReadonlySet<string>;
export declare function isDangerousKeyPath(key: string): boolean;
export declare function assertNoPrototypePollution(value: any, source?: string): void;
export declare function safeJsonParse(rawText: string, source?: string): any;
export declare function safeParseSearchParams(searchParams: URLSearchParams, source?: string): Record<string, string | string[]>;
export declare function readBoundedBody(request: Request, maxBytes: number): Promise<Uint8Array>;
export interface BodyParserOptions {
  maxBytes?: number;
  maxJsonBytes?: number;
  maxTextBytes?: number;
  maxUrlencodedBytes?: number;
  maxMultipartBytes?: number;
  maxMultipartParts?: number;
  allowedContentTypes?: string[];
  strictContentType?: boolean;
}
export declare function parseRequestBody(request: Request, options?: BodyParserOptions): Promise<any>;
export declare function bodyParser(options?: BodyParserOptions): MiddlewareFn;
export declare function securityHeaders(options?: {
  contentTypeOptions?: string | false;
  frameOptions?: 'DENY' | 'SAMEORIGIN' | false;
  referrerPolicy?: string | false;
  crossOriginOpenerPolicy?: string | false;
  crossOriginResourcePolicy?: string | false;
  dnsPrefetchControl?: 'off' | 'on' | false;
  contentSecurityPolicy?: string | Record<string, string | string[] | boolean> | false;
  hsts?: boolean | { maxAge?: number; includeSubDomains?: boolean; preload?: boolean };
  permissionsPolicy?: string | false;
}): MiddlewareFn;
export declare function cors(options?: {
  origin?: string | string[] | RegExp | boolean | ((origin: string, ctx: ExecutionContext) => boolean | string | Promise<boolean | string>);
  methods?: string[];
  allowedHeaders?: string[];
  exposedHeaders?: string[];
  credentials?: boolean;
  allowNullOrigin?: boolean;
  maxAge?: number;
}): MiddlewareFn;
export interface CsrfOptions {
  secret?: string | Buffer;
  cookieName?: string;
  headerName?: string;
  bodyField?: string;
  safeMethods?: string[];
  allowedOrigins?: string | string[] | RegExp | ((origin: string, ctx: ExecutionContext) => boolean | Promise<boolean>);
  allowSameSite?: boolean;
  requireOrigin?: boolean;
  trustProxy?: boolean | number;
  cookieOptions?: CookieOptions;
  bodyOptions?: BodyParserOptions;
  skip?: (ctx: ExecutionContext) => boolean | Promise<boolean>;
}
export type CsrfMiddleware = MiddlewareFn & {
  generateToken?: () => string;
  verifyToken?: (token: string) => boolean;
};
export declare function csrf(options?: CsrfOptions): CsrfMiddleware;
export interface RateLimitStore {
  increment(key: string, windowMs: number, limit?: number): { count: number; resetTime: number; saturated?: boolean } | Promise<{ count: number; resetTime: number; saturated?: boolean }>;
  close?(): void;
}
/** Client address behind trusted proxies (Express `trust proxy` semantics). */
export declare function resolveClientIp(
  socketIp: string | null | undefined,
  forwardedFor: string | null | undefined,
  trustProxy: boolean | number | ((ip: string, hopIndex: number) => boolean) | undefined,
): string;

export interface ThrottleOptions {
  /** Requests allowed per window. */
  limit: number;
  /** Window in milliseconds (`ttl` and `windowMs` are accepted aliases). */
  ttlMs?: number;
  ttl?: number;
  windowMs?: number;
}
/** Per-client, per-handler rate limit enforced by `ThrottleGuard`. */
export declare function Throttle(options: ThrottleOptions | { default: ThrottleOptions }): ClassDecorator & MethodDecorator;
/** Exempt a controller or handler from `ThrottleGuard` (`@SkipThrottle(false)` re-enables it). */
export declare function SkipThrottle(skip?: boolean): ClassDecorator & MethodDecorator;
export declare class ThrottlerException extends TooManyRequestsException {
  constructor(detail?: string, options?: HttpExceptionOptions);
}
export interface ThrottleGuardOptions {
  /** Default limit for routes without `@Throttle()`. Default 120. */
  limit?: number;
  /** Default window in milliseconds. Default 60000. */
  ttlMs?: number;
  ttl?: number;
  store?: RateLimitStore;
  keyGenerator?: (ctx: ExecutionContext) => string;
  trustProxy?: boolean | number | ((ip: string, hopIndex: number) => boolean);
  skipIf?: (ctx: ExecutionContext) => boolean | Promise<boolean>;
  maxKeys?: number;
  message?: string;
}
export declare class ThrottleGuard implements CanActivate {
  readonly defaults: { limit: number; ttlMs: number };
  constructor(options?: ThrottleGuardOptions);
  canActivate(ctx: ExecutionContext): Promise<boolean>;
  onModuleDestroy(): void;
}

export declare class MemoryRateLimitStore implements RateLimitStore {
  maxKeys: number;
  maxKeyLength: number;
  constructor(options?: { cleanupIntervalMs?: number; maxKeys?: number; maxEntries?: number; maxKeyLength?: number; limit?: number });
  increment(key: string, windowMs: number, limit?: number): { count: number; resetTime: number; saturated?: boolean };
  resetKey(key: string): void;
  prune(): void;
  close(): void;
}
export declare function rateLimit(options?: {
  windowMs?: number;
  limit?: number;
  max?: number;
  trustProxy?: boolean | number | ((ip: string, hopIndex: number) => boolean);
  maxKeys?: number;
  maxKeyLength?: number;
  store?: RateLimitStore;
  keyGenerator?: (ctx: ExecutionContext) => string;
  skip?: (ctx: ExecutionContext) => boolean | Promise<boolean>;
  message?: string;
}): MiddlewareFn & { store: RateLimitStore; close(): void };

export type JwtAlgorithm = 'HS256' | 'RS256' | 'EdDSA';
export interface JwtOptions {
  algorithm?: JwtAlgorithm;
  algorithms?: JwtAlgorithm[];
  secret?: string | Buffer | KeyObject;
  privateKey?: string | Buffer | KeyObject;
  publicKey?: string | Buffer | KeyObject;
  expiresIn?: number | string;
  issuer?: string;
  audience?: string | string[];
  clockToleranceSec?: number;
}
export declare const AUTH_OPTIONS: InjectionToken<any>;
export declare class JwtService {
  algorithm: JwtAlgorithm;
  algorithms: JwtAlgorithm[];
  constructor(options?: JwtOptions);
  sign(payload: Record<string, any>, options?: Partial<JwtOptions> & { notBefore?: number | string; subject?: string; jwtid?: string; kid?: string; noTimestamp?: boolean }): string;
  verify<T extends Record<string, any> = Record<string, any>>(token: string, options?: Partial<JwtOptions> & { ignoreExpiration?: boolean }): T;
  decode(token: string): { header: any; payload: any } | null;
}
export declare class PasswordService {
  constructor(options?: { N?: number; r?: number; p?: number; keyLength?: number; saltBytes?: number; maxmem?: number });
  hash(password: string): Promise<string>;
  verify(password: string, storedHash: string): Promise<boolean>;
}
export declare function signCookieValue(value: string, secret: string | Buffer, cookieName?: string): string;
export declare function verifySignedCookie(signedValue: string | undefined, secret: string | Buffer, cookieName?: string): string | null;
export declare function setSignedCookie(ctx: ExecutionContext, name: string, value: string, secret: string | Buffer, options?: CookieOptions): void;
export declare function getSignedCookie(ctx: ExecutionContext, name: string, secret: string | Buffer): string | null;

export interface GuardAndDecorator extends CanActivate {
  (target: any, propertyKey?: string | symbol, descriptor?: PropertyDescriptor): void;
  displayName?: string;
  isPublic?: boolean;
  requiredRoles?: string[];
  requiredPermissions?: string[];
  requiredAnyPermissions?: string[];
}
export declare function Public(): GuardAndDecorator;
export declare function Public(target: any, propertyKey?: string | symbol, descriptor?: PropertyDescriptor): void;
export declare function RequireRoles(...roles: Array<string | string[]>): GuardAndDecorator;
export declare function RequirePermissions(...permissions: Array<string | string[]>): GuardAndDecorator;
export declare function RequireAnyPermission(...permissions: Array<string | string[]>): GuardAndDecorator;
export declare class AuthGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): Promise<boolean>;
}
export declare const AuthModule: {
  forRoot(options?: {
    jwt?: JwtOptions;
    password?: ConstructorParameters<typeof PasswordService>[0];
    cookieName?: string;
    cookieSecret?: string | Buffer;
    validateUser?: (payload: any, ctx: ExecutionContext) => any | Promise<any>;
    global?: boolean;
  }): DynamicModule;
  forRootAsync(options: {
    imports?: ModuleRefType[];
    inject?: Token[];
    useFactory: (...args: any[]) => any | Promise<any>;
    global?: boolean;
  }): DynamicModule;
};

export interface SseEvent {
  id?: string | number;
  event?: string;
  data?: any;
  retry?: number;
  comment?: string;
}
export declare function sse(
  source: AsyncIterable<SseEvent | string | any> | ((signal: AbortSignal) => AsyncIterable<SseEvent | string | any>),
  options?: { signal?: AbortSignal; heartbeatMs?: number; headers?: Record<string, string>; retry?: number; exposeErrors?: boolean }
): Response;

export declare const WS_OPCODES: {
  readonly CONTINUATION: 0;
  readonly TEXT: 1;
  readonly BINARY: 2;
  readonly CLOSE: 8;
  readonly PING: 9;
  readonly PONG: 10;
};
export declare function computeWebSocketAccept(key: string): string;
export declare function encodeWsFrame(opcode: number, payload?: Buffer | Uint8Array | string, options?: { fin?: boolean; mask?: boolean }): Buffer;

export declare class WebSocketConnection {
  readonly id: string;
  readonly socket: Socket;
  readonly request: Request;
  readonly params: Record<string, string>;
  readonly query: Record<string, any>;
  readonly rooms: Set<string>;
  user: any;
  isAlive: boolean;
  readyState: number;
  send(data: string | Buffer | Uint8Array | Record<string, any>): void;
  sendJson(obj: any): void;
  ping(payload?: string | Buffer | Uint8Array): void;
  pong(payload?: string | Buffer | Uint8Array): void;
  join(room: string): void;
  leave(room: string): void;
  close(code?: number, reason?: string, options?: { destroy?: boolean; closeTimeoutMs?: number }): void;
}

export declare class WebSocketGatewayRuntime {
  readonly path: string;
  readonly name: string;
  readonly clients: Set<WebSocketConnection>;
  readonly rooms: Map<string, Set<WebSocketConnection>>;
  /** `true` when the gateway was defined with `public: true`. */
  readonly isPublic: boolean;
  /** Supplies the app's global guards, which run before gateway guards on every upgrade. */
  getGlobalGuards: (() => GuardInput[]) | null;
  constructor(definition: GatewayDescriptor, moduleNode: any, container: ModuleContainer, precomputedHandlers?: any);
  match(pathname: string): Record<string, string> | null;
  handleUpgrade(req: IncomingMessage, socket: Socket, head: Buffer, params: Record<string, string>): Promise<void>;
  join(client: WebSocketConnection, room: string): void;
  leave(client: WebSocketConnection, room: string): void;
  broadcast(data: any, opts?: { exclude?: WebSocketConnection }): void;
  broadcastToRoom(room: string, data: any, opts?: { exclude?: WebSocketConnection }): void;
  to(room: string): { emit(data: any, opts?: { exclude?: WebSocketConnection }): void; broadcast(data: any, opts?: { exclude?: WebSocketConnection }): void };
  close(): void;
}

export interface GatewayDescriptor {
  readonly path: string;
  readonly name: string;
  readonly guards: GuardInput[];
  readonly allowedOrigins?: string | string[] | RegExp | boolean | ((origin: string, req: IncomingMessage) => boolean);
  readonly trustProxy?: boolean | number;
  readonly maxPayloadBytes: number;
  readonly maxFragments: number;
  readonly maxBufferedBytes: number;
  readonly heartbeatIntervalMs: number;
}
export declare function defineGateway(
  path: string,
  options: LifecycleHooksOptions & {
    name?: string;
    guards?: GuardInput[];
    /**
     * Mark the upgrade like a `@Public()` route. Global guards (`app.useGlobalGuards`) run on every
     * upgrade; public-aware ones such as `AuthGuard` let a public gateway through.
     */
    public?: boolean;
    allowedOrigins?: string | string[] | RegExp | boolean | ((origin: string, req: IncomingMessage) => boolean);
    trustProxy?: boolean | number;
    maxPayloadBytes?: number;
    maxFragments?: number;
    maxBufferedBytes?: number;
    heartbeatIntervalMs?: number;
    /**
     * Handshake auth. Receives the token from `Authorization: Bearer <token>` or `?token=` (see `tokenQueryParam`)
     * and returns the user (truthy) or a falsy value to reject. A rejected client completes the WebSocket handshake
     * and is then closed with `authCloseCode` (default 4001) and `authCloseReason` (default 'Unauthorized').
     */
    authenticate?: (token: string | null, ctx: ExecutionContext) => any;
    authCloseCode?: number;
    authCloseReason?: string;
    tokenQueryParam?: string;
    /** `{event, data}` JSON routing. A defined return value is sent back as `{event, data: result}`. */
    events?: Record<string, (client: WebSocketConnection, data: any, gw: WebSocketGatewayRuntime) => any>;
    setup?: () => LifecycleHooksOptions & {
      onConnect?: (client: WebSocketConnection, gw: WebSocketGatewayRuntime) => any;
      onMessage?: (client: WebSocketConnection, data: string | Buffer, gw: WebSocketGatewayRuntime) => any;
      onDisconnect?: (client: WebSocketConnection, info: { code: number; reason: string }, gw: WebSocketGatewayRuntime) => any;
      onError?: (client: WebSocketConnection, err: Error, gw: WebSocketGatewayRuntime) => any;
    };
    onConnect?: (client: WebSocketConnection, gw: WebSocketGatewayRuntime) => any;
    onMessage?: (client: WebSocketConnection, data: string | Buffer, gw: WebSocketGatewayRuntime) => any;
    onDisconnect?: (client: WebSocketConnection, info: { code: number; reason: string }, gw: WebSocketGatewayRuntime) => any;
    onError?: (client: WebSocketConnection, err: Error, gw: WebSocketGatewayRuntime) => any;
  }
): GatewayDescriptor;
export declare class WebSocketServer {
  gateways: WebSocketGatewayRuntime[];
  addGateway(gateway: WebSocketGatewayRuntime): void;
  handleUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): boolean;
  close(): void;
}

export declare class EventBus {
  constructor(options?: { onError?: (err: unknown, event: string | symbol, payload: any) => void });
  setErrorHandler(fn: ((err: unknown, event: string | symbol, payload: any) => void) | null): void;
  on<T = any>(event: string | symbol, handler: (payload: T) => any): () => void;
  once<T = any>(event: string | symbol, handler: (payload: T) => any): () => void;
  off(event: string | symbol, handler?: Function): void;
  emit<T = any>(event: string | symbol, payload: T, options?: { onError?: (err: unknown, event: string | symbol, payload: any) => void }): boolean;
  emitAsync<T = any>(event: string | symbol, payload: T): Promise<any[]>;
  listenerCount(event: string | symbol): number;
  clear(): void;
}

export declare const SCHEDULER_OPTIONS: InjectionToken<any>;
export declare function parseCronExpression(expression: string): any;
export declare function matchesCron(parsed: any, date: Date): boolean;
export declare function getNextCronDate(exprOrParsed: string | any, fromDate?: Date): Date | null;
export declare class SchedulerService implements OnModuleInit, BeforeApplicationShutdown, OnModuleDestroy {
  constructor(options?: { onError?: (error: unknown, job: { name: string; type: string }) => void });
  addInterval(name: string, intervalMs: number, handler: (signal: AbortSignal) => any | Promise<any>, options?: { allowOverlap?: boolean; runImmediately?: boolean; autoStart?: boolean }): any;
  addCron(name: string, expression: string, handler: (signal: AbortSignal) => any | Promise<any>, options?: { allowOverlap?: boolean; tickMs?: number; autoStart?: boolean }): any;
  trigger(name: string): Promise<{ ran: boolean; skipped?: boolean; result?: any; error?: Error }>;
  remove(name: string): boolean;
  listJobs(): Array<{ name: string; type: string; expression: string | null; intervalMs: number | null; allowOverlap: boolean; running: boolean; runCount: number; skippedOverlaps: number; lastRunAt: string | null; lastError: string | null }>;
  onModuleInit(): void;
  beforeApplicationShutdown(signal?: string): Promise<void>;
  onModuleDestroy(): Promise<void>;
  stopAll(reason?: string): Promise<void>;
}
export declare const SchedulerModule: {
  forRoot(options?: {
    jobs?: Array<{ name: string; intervalMs?: number; cron?: string; allowOverlap?: boolean; runImmediately?: boolean; handler: (signal: AbortSignal) => any | Promise<any> }>;
    global?: boolean;
    /** Called for every failed job run instead of the default `console.error` report. */
    onError?: (error: unknown, job: { name: string; type: string }) => void;
  }): DynamicModule;
};

export declare const HEALTH_OPTIONS: InjectionToken<any>;
export declare class HealthService {
  constructor(options?: { timeoutMs?: number; exposeDetails?: boolean; indicators?: Array<{ name: string; check: (signal: AbortSignal) => any | Promise<any> }> });
  registerIndicator(name: string, checkFn: (signal: AbortSignal) => any | Promise<any>): void;
  unregisterIndicator(name: string): void;
  checkLiveness(): { status: 'ok'; uptimeSec: number; timestamp: string };
  checkReadiness(): Promise<{ ok: boolean; body: { status: 'ok' | 'error'; checks: Record<string, any>; timestamp: string } }>;
}
export declare const HealthModule: {
  forRoot(options?: {
    path?: string;
    livePath?: string;
    readyPath?: string;
    timeoutMs?: number;
    exposeDetails?: boolean;
    indicators?: Array<{ name: string; check: (signal: AbortSignal) => any | Promise<any> }>;
    guards?: GuardInput[];
    public?: boolean;
    global?: boolean;
  }): DynamicModule;
};

export type MetricLabels = Record<string, string | number | boolean | null | undefined>;

export interface MetricOptions<TMetric = any> {
  name?: string;
  help?: string;
  labelNames?: readonly string[];
  maxSeries?: number;
  maxSeriesPerMetric?: number;
  noPrefix?: boolean;
  collect?: (metric: TMetric) => void;
}

export interface HistogramMetricOptions extends MetricOptions<HistogramMetric> {
  buckets?: readonly number[];
}

export interface MetricsRegistryOptions {
  prefix?: string;
  maxSeriesPerMetric?: number;
  maxLabelValueLength?: number;
  histogramBuckets?: readonly number[];
}

export interface MetricsModuleOptions {
  path?: string;
  prefix?: string;
  collectDefaultMetrics?: boolean;
  collectDiagnostics?: boolean;
  guards?: GuardInput[];
  public?: boolean;
  maxSeriesPerMetric?: number;
  maxLabelValueLength?: number;
  histogramBuckets?: readonly number[];
  eventLoopResolutionMs?: number;
  normalizePath?: (pathname: string, event: any) => string;
  dataSource?: any | any[];
  registry?: MetricsRegistry;
  enabled?: boolean;
  global?: boolean;
}

export interface OpenTelemetrySpanLike {
  recordException?: (exception: unknown) => void;
  setStatus?: (status: { code: number; message?: string }) => void;
  end?: (endTime?: number) => void;
}

export interface OpenTelemetryTracerLike {
  startSpan?: (name: string, options?: { kind?: number; startTime?: number; attributes?: Record<string, string | number | boolean> }) => OpenTelemetrySpanLike;
  startActiveSpan?: (
    name: string,
    options: { kind?: number; startTime?: number; attributes?: Record<string, string | number | boolean> },
    fn: (span: OpenTelemetrySpanLike) => any
  ) => any;
}

export interface OpenTelemetryMeterLike {
  createCounter?: (name: string, options?: { description?: string; unit?: string }) => {
    add: (value: number, attributes?: Record<string, string | number | boolean>) => void;
  };
  createHistogram?: (name: string, options?: { description?: string; unit?: string }) => {
    record: (value: number, attributes?: Record<string, string | number | boolean>) => void;
  };
}

export interface OpenTelemetryBridgeOptions {
  tracer?: OpenTelemetryTracerLike;
  meter?: OpenTelemetryMeterLike;
  channels?: readonly string[] | { http?: boolean; orm?: boolean; ws?: boolean };
  includeSql?: boolean;
  normalizePath?: (pathname: string, event: any) => string;
  maxSeriesPerMetric?: number;
  onError?: (error: unknown, channel: string) => void;
}

export interface OpenTelemetryBridgeHandle {
  close(): void;
  [Symbol.dispose](): void;
  readonly closed: boolean;
  readonly channels: readonly string[];
}

export declare const METRICS_OPTIONS: InjectionToken<MetricsModuleOptions>;
export declare const PROMETHEUS_CONTENT_TYPE: 'text/plain; version=0.0.4; charset=utf-8';
export declare const DEFAULT_HISTOGRAM_BUCKETS: readonly number[];

export declare class CounterMetric {
  readonly name: string;
  readonly help: string;
  readonly type: 'counter';
  readonly labelNames: readonly string[];
  readonly maxSeries: number;
  readonly seriesCount: number;
  readonly overflowCount: number;
  inc(value?: number): void;
  inc(labels: MetricLabels, value?: number): void;
  get(labels?: MetricLabels): number;
  reset(): void;
  renderPrometheus(): string;
}

export declare class GaugeMetric {
  readonly name: string;
  readonly help: string;
  readonly type: 'gauge';
  readonly labelNames: readonly string[];
  readonly maxSeries: number;
  readonly seriesCount: number;
  readonly overflowCount: number;
  set(value: number): void;
  set(labels: MetricLabels, value: number): void;
  inc(value?: number): void;
  inc(labels: MetricLabels, value?: number): void;
  dec(value?: number): void;
  dec(labels: MetricLabels, value?: number): void;
  setToCurrentTime(labels?: MetricLabels): void;
  startTimer(startLabels?: MetricLabels): (endLabels?: MetricLabels) => number;
  get(labels?: MetricLabels): number | undefined;
  reset(): void;
  renderPrometheus(): string;
}

export declare class HistogramMetric {
  readonly name: string;
  readonly help: string;
  readonly type: 'histogram';
  readonly labelNames: readonly string[];
  readonly buckets: readonly number[];
  readonly maxSeries: number;
  readonly seriesCount: number;
  readonly overflowCount: number;
  observe(value: number): void;
  observe(labels: MetricLabels, value: number): void;
  startTimer(startLabels?: MetricLabels): (endLabels?: MetricLabels) => number;
  get(labels?: MetricLabels): { count: number; sum: number; buckets: Record<string, number> } | undefined;
  reset(): void;
  renderPrometheus(): string;
}

export declare class MetricsRegistry {
  readonly prefix: string;
  readonly maxSeriesPerMetric: number;
  readonly maxLabelValueLength: number;
  readonly defaultHistogramBuckets: readonly number[];
  readonly contentType: 'text/plain; version=0.0.4; charset=utf-8';
  constructor(options?: MetricsRegistryOptions);
  counter(name: string, help?: string | MetricOptions<CounterMetric>, options?: MetricOptions<CounterMetric>): CounterMetric;
  counter(options: MetricOptions<CounterMetric> & { name: string }): CounterMetric;
  gauge(name: string, help?: string | MetricOptions<GaugeMetric>, options?: MetricOptions<GaugeMetric>): GaugeMetric;
  gauge(options: MetricOptions<GaugeMetric> & { name: string }): GaugeMetric;
  histogram(name: string, help?: string | HistogramMetricOptions, options?: HistogramMetricOptions): HistogramMetric;
  histogram(options: HistogramMetricOptions & { name: string }): HistogramMetric;
  addCollector(fn: () => void): () => void;
  removeCollector(fn: () => void): boolean;
  getMetric(name: string): CounterMetric | GaugeMetric | HistogramMetric | undefined;
  hasMetric(name: string): boolean;
  removeMetric(name: string): boolean;
  resetMetrics(): void;
  clear(): void;
  renderPrometheus(): string;
}

export declare class MetricsService implements OnModuleDestroy {
  readonly prefix: string;
  readonly registry: MetricsRegistry;
  readonly isClosed: boolean;
  readonly isEventLoopMonitorEnabled: boolean;
  readonly contentType: 'text/plain; version=0.0.4; charset=utf-8';
  readonly httpRequestsTotal: CounterMetric | null;
  readonly httpRequestDurationSeconds: HistogramMetric | null;
  readonly ormQueriesTotal: CounterMetric | null;
  readonly ormQueryDurationSeconds: HistogramMetric | null;
  readonly wsMessagesTotal: CounterMetric | null;
  readonly wsMessageBytesTotal: CounterMetric | null;
  readonly processResidentMemoryBytes: GaugeMetric | null;
  readonly nodejsHeapSizeUsedBytes: GaugeMetric | null;
  readonly nodejsEventloopLagP50Seconds: GaugeMetric | null;
  readonly nodejsEventloopLagP99Seconds: GaugeMetric | null;
  readonly ormPoolConnections: GaugeMetric | null;
  readonly ormDataSourceUp: GaugeMetric | null;
  constructor(options?: Omit<MetricsModuleOptions, 'path' | 'guards' | 'public' | 'enabled' | 'global'>);
  registerDataSource(dataSource: any, name?: string): () => void;
  unregisterDataSource(dataSource: any): boolean;
  counter(name: string, help?: string | MetricOptions<CounterMetric>, options?: MetricOptions<CounterMetric>): CounterMetric;
  counter(options: MetricOptions<CounterMetric> & { name: string }): CounterMetric;
  gauge(name: string, help?: string | MetricOptions<GaugeMetric>, options?: MetricOptions<GaugeMetric>): GaugeMetric;
  gauge(options: MetricOptions<GaugeMetric> & { name: string }): GaugeMetric;
  histogram(name: string, help?: string | HistogramMetricOptions, options?: HistogramMetricOptions): HistogramMetric;
  histogram(options: HistogramMetricOptions & { name: string }): HistogramMetric;
  render(): string;
  onModuleDestroy(): void;
  close(): void;
  [Symbol.dispose](): void;
}

export declare const MetricsModule: {
  forRoot(options?: MetricsModuleOptions): DynamicModule;
};

export declare function createOpenTelemetryBridge(options?: OpenTelemetryBridgeOptions): OpenTelemetryBridgeHandle;

export declare const ORM_OPTIONS: InjectionToken<any>;
export declare const DATA_SOURCE_TOKEN: InjectionToken<any>;
export declare const ENTITY_MANAGER_TOKEN: InjectionToken<any>;
export declare function getOrmRepositoryToken(entity: any, dataSourceName?: string): symbol | string;
export declare const OrmModule: {
  forRoot(options?: Record<string, any>): DynamicModule;
  forRootAsync(options: {
    name?: string;
    imports?: ModuleRefType[];
    inject?: Token[];
    useFactory: (...args: any[]) => Record<string, any> | Promise<Record<string, any>>;
    DataSourceClass?: any;
    global?: boolean;
  }): DynamicModule;
  forFeature(entities: any[], dataSourceOrOptions?: string | Record<string, any>): DynamicModule;
};

export declare function hasUnsafePath(rawUrlPath: string): boolean;
export declare function resolveStaticSafePath(rootDir: string, rawUrlPath: string, options?: { allowDotfiles?: boolean }): string | null;
export declare function computeImportMapCspHashes(html: string): string[];
export declare function mergeCspScriptHashes(csp: string, hashes: readonly string[]): string;
export declare function mergeCspScriptHashes(
  csp: Record<string, string | string[] | boolean>,
  hashes: readonly string[],
): Record<string, string | string[] | boolean>;
export declare function createStaticAssetsMiddleware(options: {
  root: string;
  prefix?: string;
  index?: string | false;
  spaFallback?: boolean;
  immutablePattern?: RegExp;
  maxAge?: number;
  dotfiles?: 'deny' | 'ignore';
  headers?: Record<string, string>;
}): MiddlewareFn;
export declare const StaticAssetsModule: {
  forRoot(options: Parameters<typeof createStaticAssetsMiddleware>[0]): DynamicModule;
};

export interface CompressOptions {
  threshold?: number;
  brotli?: boolean;
  gzip?: boolean;
  brotliQuality?: number;
  gzipLevel?: number;
  filter?: (ctx: ExecutionContext, response: Response) => boolean;
}
export declare function compress(options?: CompressOptions): MiddlewareFn;
export declare function negotiateEncoding(
  header: string | null | undefined,
  supported: { brotli: boolean; gzip: boolean },
): 'br' | 'gzip' | null;
export declare function isCompressibleContentType(contentType?: string | null): boolean;

export interface SitemapRouteEntry {
  path: string;
  lastmod?: string;
  changefreq?: 'always' | 'hourly' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'never' | string;
  priority?: number;
}

export interface WebAppRobotsOptions {
  allow?: string[];
  disallow?: string[];
  sitemap?: boolean | string;
}

export interface WebAppSeoOptions {
  siteUrl?: string;
  sitemap?:
    | false
    | {
        routes:
          | Array<string | SitemapRouteEntry>
          | ((ctx: ExecutionContext) => Array<string | SitemapRouteEntry> | Promise<Array<string | SitemapRouteEntry>>);
      };
  robots?: false | WebAppRobotsOptions;
}

export interface WebAppSsrCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  varyByCookies?: string[];
  varyByHeaders?: string[];
}

export declare function buildSitemapXml(
  siteUrl: string,
  routes: Array<string | SitemapRouteEntry>,
): string;
export declare function buildRobotsTxt(
  siteUrl: string,
  options?: WebAppRobotsOptions,
): string;

export declare const SSR_OPTIONS: InjectionToken<SsrModuleOptions>;
export declare const WEB_APP_OPTIONS: InjectionToken<WebAppModuleOptions>;

export interface SsrRenderResult {
  html: string;
  head?: string;
  htmlAttrs?: Record<string, string | null | undefined>;
  state?: any;
  status?: number;
  headers?: Record<string, string>;
}

export type SsrRenderFn = (
  ctx: ExecutionContext,
  meta?: { siteUrl: string },
) => string | SsrRenderResult | Response | null | undefined | Promise<string | SsrRenderResult | Response | null | undefined>;

export interface SsrModuleOptions {
  render: SsrRenderFn;
  template?: string;
  templatePath?: string;
  cacheTemplate?: boolean;
  ssrStateKey?: string;
  ssrStateMode?: 'script' | 'json';
  afterRoutes?: boolean;
  path?: any;
  exclude?: any[];
  headers?: Record<string, string>;
  seo?: { siteUrl?: string };
  trustProxy?: boolean;
}

export interface SsrModuleAsyncOptions {
  imports?: ModuleRefType[];
  inject?: Array<Token | { token: Token; optional?: boolean }>;
  useFactory: (...deps: any[]) => SsrModuleOptions | Promise<SsrModuleOptions>;
}

export declare function createSsrMiddleware(options: SsrModuleOptions): MiddlewareFn;
export declare const SsrModule: {
  forRoot(options: SsrModuleOptions): DynamicModule;
  forRootAsync(options: SsrModuleAsyncOptions): DynamicModule;
};

export interface WebAppModuleOptions {
  mode?: 'spa' | 'ssr' | 'auto';
  root?: string;
  prefix?: string;
  index?: string;
  exclude?: any[];
  immutablePattern?: RegExp;
  maxAge?: number;
  dotfiles?: 'deny' | 'ignore';
  headers?: Record<string, string>;
  render?: SsrRenderFn;
  ssrEntry?: string;
  template?: string;
  templatePath?: string;
  cacheTemplate?: boolean;
  ssrStateKey?: string;
  ssrStateMode?: 'script' | 'json';
  ssrHeaders?: Record<string, string>;
  seo?: WebAppSeoOptions;
  ssrCache?: boolean | WebAppSsrCacheOptions;
  trustProxy?: boolean;
}

export interface WebAppModuleAsyncOptions {
  imports?: ModuleRefType[];
  inject?: Array<Token | { token: Token; optional?: boolean }>;
  useFactory: (...deps: any[]) => WebAppModuleOptions | Promise<WebAppModuleOptions>;
}

export declare function createWebAppMiddleware(options: WebAppModuleOptions): MiddlewareFn;
/**
 * Hosts a Nulweld SPA or SSR frontend on the same port as `@nulweld/server`.
 * @example
 * ```ts
 * WebAppModule.forRoot({
 *   mode: 'ssr',
 *   root: './dist/client',
 *   render: async (ctx) => ({ html: await renderToString(h(App, {})), state: { user: ctx.user } }),
 * })
 * ```
 */
export declare const WebAppModule: {
  forRoot(options: WebAppModuleOptions): DynamicModule;
  forRootAsync(options: WebAppModuleAsyncOptions): DynamicModule;
};

// Diagnostics channels
export declare const diResolveChannel: import('node:diagnostics_channel').Channel;
export declare const httpRequestChannel: import('node:diagnostics_channel').Channel;
export declare const wsMessageChannel: import('node:diagnostics_channel').Channel;

// ============================================================================
// ResolveServerApp & createServer
// ============================================================================

export interface CreateServerOptions {
  adapter?: 'http' | 'http2' | NodeHttpAdapter | NodeHttp2Adapter;
  tls?: TlsOptions;
  globalPrefix?: string;
  versionPrefix?: string;
  /** Duplicate route handling policy: `'overwrite'` (default), `'warn'`, or `'error'`. */
  onDuplicateRoute?: 'overwrite' | 'warn' | 'error';
  logger?: Logger | LoggerOptions;
  accessLog?: boolean;
  exposeInternalErrors?: boolean;
  bodyOptions?: BodyParserOptions;
  shutdownHooks?: boolean;
  drainTimeoutMs?: number;
  /** Extra time after `drainTimeoutMs` before a signal-driven shutdown that has not finished forces `process.exit(1)`. Default 10000. */
  shutdownTimeoutMs?: number;
  /** Error body format of the default exception filter. Default `'problem'` (RFC 9457). */
  errorFormat?: ErrorFormat;
  /** Status of a successful POST that sets none itself, e.g. `201` for NestJS parity. Default: 200. */
  postStatus?: number;
  /** Derive `ctx.ip` from `X-Forwarded-For`: `true`/`1` trusts the nearest proxy, a number that many hops, a function decides per hop. Default: off. */
  trustProxy?: boolean | number | ((ip: string, hopIndex: number) => boolean);
  /** Parse the body before guards on routes that declare one (`@Body`, body schema). Default false: guards call `await ctx.readBody()` when they need it. */
  parseBodyBeforeGuards?: boolean;
  overrides?: Map<any, any>;
  autoInit?: boolean;
}

export declare class ResolveServerApp {
  readonly logger: Logger;
  readonly eventBus: EventBus;
  readonly container: ModuleContainer;
  readonly routeRegistry: RouteRegistry;
  readonly pipeline: RequestPipeline;
  readonly adapter: NodeHttpAdapter | NodeHttp2Adapter;
  readonly wsServer: WebSocketServer;
  readonly url: string | null;
  readonly port: number | null;
  constructor(rootModule: ModuleRefType, options?: CreateServerOptions);
  init(): Promise<this>;
  use(middleware: MiddlewareInput, opts?: { path?: any; exclude?: any }): this;
  useGlobalGuards(...guards: GuardInput[]): this;
  useGlobalInterceptors(...interceptors: InterceptorInput[]): this;
  useGlobalPipes(...pipes: PipeInput[]): this;
  useGlobalFilters(...filters: ExceptionFilterInput[]): this;
  onModuleInit(fn: () => void | Promise<void>): this;
  onInit(fn: () => void | Promise<void>): this;
  onApplicationBootstrap(fn: () => void | Promise<void>): this;
  onBootstrap(fn: () => void | Promise<void>): this;
  beforeApplicationShutdown(fn: (signal?: string) => void | Promise<void>): this;
  onModuleDestroy(fn: () => void | Promise<void>): this;
  onDestroy(fn: () => void | Promise<void>): this;
  onApplicationShutdown(fn: (signal?: string) => void | Promise<void>): this;
  onShutdown(fn: (signal?: string) => void | Promise<void>): this;
  registerGateway(gatewayDef: GatewayDescriptor): WebSocketGatewayRuntime;
  enableShutdownHooks(signals?: string[]): this;
  fetch(requestOrPath: Request | string, init?: RequestInit & { json?: any }, transportMeta?: { ip?: string; rawUrl?: string }): Promise<Response>;
  listen(portOrOptions?: number | { port?: number; host?: string }, host?: string): Promise<ListenInfo>;
  get<T>(token: Token<T>, opts?: { strict?: boolean; optional?: boolean }): T;
  resolve<T>(token: Token<T>, opts?: { optional?: boolean }): Promise<T>;
  getModuleGraph(): ModuleGraph;
  getRouteManifest(): RouteManifestEntry[];
  getOpenApiDocument(options?: OpenApiOptions): OpenApiDocument;
  close(signal?: string): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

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
  Version,
  OnModuleInit,
  OnInit,
  OnApplicationBootstrap,
  BeforeApplicationShutdown,
  OnModuleDestroy,
  OnDestroy,
  OnApplicationShutdown,
  SetMetadata,
  RawBodyCapture,
  createParamDecorator,
  Redirect,
  applyDecorators,
  __applyClassDecorators,
  __applyMemberDecorators,
  __applyParamDecorators,
} from './decorators.js';
export type {
  ModuleDecoratorMetadata,
  InjectableDecoratorOptions,
  ControllerDecoratorOptions,
  RouteDecoratorOptions,
  ClassOrMethodDecorator,
} from './decorators.js';

export declare function createServer(AppModule: ModuleRefType, options?: CreateServerOptions): Promise<ResolveServerApp>;

export interface OpenApiOptions {
  info?: { title?: string; version?: string; description?: string };
  servers?: Array<{ url: string; description?: string }>;
  exclude?: (route: any) => boolean;
  excludePaths?: string[];
  globalGuards?: GuardInput[];
  defaultPostStatus?: number;
}
export interface OpenApiDocument {
  openapi: '3.1.0';
  info: { title: string; version: string; description?: string };
  servers?: Array<{ url: string; description?: string }>;
  tags?: Array<{ name: string }>;
  paths: Record<string, Record<string, any>>;
  components: { schemas: Record<string, any>; securitySchemes?: Record<string, any> };
}
/** Build an OpenAPI 3.1 document from `RouteRegistry.routes`. */
export declare function generateOpenApiDocument(routes: any[], options?: OpenApiOptions): OpenApiDocument;
/** Opt-in module serving the OpenAPI 3.1 JSON document (default `GET /openapi.json`). */
export declare const OpenApiModule: {
  forRoot(options?: OpenApiOptions & { path?: string; guards?: GuardInput[]; public?: boolean; enabled?: boolean }): any;
};
