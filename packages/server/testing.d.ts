import type {
  Constructor,
  CreateServerOptions,
  ExceptionFilterInput,
  GuardInput,
  InterceptorInput,
  Logger,
  MiddlewareInput,
  ModuleContainer,
  ModuleDefinition,
  ModuleGraph,
  ModuleRefType,
  PipeInput,
  ResolveServerApp,
  RouteManifestEntry,
  Token,
} from './index.js';

export interface TestingRequestResult<T = any> {
  status: number;
  ok: boolean;
  headers: Headers;
  text: string;
  json: T | null;
  body: T | string;
  response: Response;
}

export declare class TestingModule {
  readonly app: ResolveServerApp;
  readonly container: ModuleContainer;
  get<T>(token: Token<T>, opts?: { strict?: boolean; optional?: boolean }): T;
  resolve<T>(token: Token<T>, opts?: { optional?: boolean }): Promise<T>;
  createApp(): ResolveServerApp;
  fetch(requestOrPath: Request | string, init?: RequestInit & { json?: any }): Promise<Response>;
  request<T = any>(path: string, init?: RequestInit & { json?: any }): Promise<TestingRequestResult<T>>;
  getModuleGraph(): ModuleGraph;
  getRouteManifest(): RouteManifestEntry[];
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface OverrideBy {
  useValue(value: any): TestingModuleBuilder;
  useClass(ImplClass: Constructor): TestingModuleBuilder;
  useFactory(factory: (...deps: any[]) => any | Promise<any>, injectTokens?: Token[]): TestingModuleBuilder;
}

export declare class TestingModuleBuilder {
  overrideProvider(token: Token): OverrideBy;
  overrideGuard(guardToken: Token): OverrideBy;
  setLogger(logger: Logger): this;
  withOptions(opts: CreateServerOptions): this;
  use(middleware: MiddlewareInput, opts?: { path?: any; exclude?: any }): this;
  useGlobalGuards(...guards: GuardInput[]): this;
  useGlobalInterceptors(...interceptors: InterceptorInput[]): this;
  useGlobalPipes(...pipes: PipeInput[]): this;
  useGlobalFilters(...filters: ExceptionFilterInput[]): this;
  compile(): Promise<TestingModule>;
}

export declare function createTestingModule(moduleOrMetadata: ModuleRefType | ModuleDefinition): TestingModuleBuilder;
