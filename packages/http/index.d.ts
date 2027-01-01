import type { InjectionToken, ResolvePlugin, ResolveApp } from '../core/index.js';

export type ResponseType = 'auto' | 'json' | 'text' | 'blob' | 'arrayBuffer' | 'raw';
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

export type HttpHeadersInput =
  | Record<string, string | undefined | null>
  | Headers
  | ReadonlyArray<[string, string | undefined | null]>;

export interface HttpRetryOptions {
  limit?: number;
  methods?: readonly string[];
  statusCodes?: readonly number[];
  delayMs?: number;
  maxDelayMs?: number;
  respectRetryAfter?: boolean;
}

export interface HttpSafeRedirectsOptions {
  maxRedirects?: number;
}

export interface HttpRequestConfig {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: any;
  timeoutMs: number;
  responseType: ResponseType;
  signal?: AbortSignal;
  credentials?: RequestCredentials;
  retry?: number | HttpRetryOptions;
  safeRedirects?: boolean | HttpSafeRedirectsOptions;
}

export interface HttpRequestOptions {
  method?: string;
  headers?: HttpHeadersInput;
  body?: any;
  params?: Record<string, any>;
  query?: Record<string, any>;
  timeoutMs?: number;
  responseType?: ResponseType;
  signal?: AbortSignal;
  credentials?: RequestCredentials;
  retry?: number | HttpRetryOptions;
  safeRedirects?: boolean | HttpSafeRedirectsOptions;
}

export interface HttpClientOptions {
  baseUrl?: string;
  headers?: HttpHeadersInput;
  timeoutMs?: number;
  credentials?: RequestCredentials;
  retry?: number | HttpRetryOptions;
  safeRedirects?: boolean | HttpSafeRedirectsOptions;
  onRequest?: (config: HttpRequestConfig) => HttpRequestConfig | void | Promise<HttpRequestConfig | void>;
  onError?: (error: HttpError, config: HttpRequestConfig) => void | Promise<void>;
  fetch?: typeof globalThis.fetch;
}

/** Brand present on every `HttpError` (`Symbol.for('nulweld.http.HttpError')`). */
export declare const HTTP_ERROR_BRAND: unique symbol;

export declare class HttpError extends Error {
  readonly name: 'HttpError';
  readonly status: number;
  readonly statusText: string;
  readonly body: any;
  readonly url: string;
  readonly cause?: any;
  constructor(info?: {
    message?: string;
    status?: number;
    statusText?: string;
    body?: any;
    url?: string;
    cause?: any;
  });
}

export interface HttpClientPlugin extends ResolvePlugin {
  readonly name: '@nulweld/http';
  readonly version: string;
  readonly baseUrl: string;
  install(app: ResolveApp): void;
  request<T = any>(path: string, opts?: HttpRequestOptions): Promise<T>;
  get<T = any>(path: string, opts?: Omit<HttpRequestOptions, 'method' | 'body'>): Promise<T>;
  post<T = any>(path: string, body?: any, opts?: Omit<HttpRequestOptions, 'method' | 'body'>): Promise<T>;
  put<T = any>(path: string, body?: any, opts?: Omit<HttpRequestOptions, 'method' | 'body'>): Promise<T>;
  patch<T = any>(path: string, body?: any, opts?: Omit<HttpRequestOptions, 'method' | 'body'>): Promise<T>;
  delete<T = any>(path: string, opts?: Omit<HttpRequestOptions, 'method'>): Promise<T>;
}

export declare const HTTP_TOKEN: InjectionToken<HttpClientPlugin>;
export declare const TYPED_HTTP_TOKEN: InjectionToken<TypedHttpClient<any>>;

export declare function createHttpClient(options?: HttpClientOptions): HttpClientPlugin;
export declare function interpolatePath(
  pathTemplate: string,
  params?: Record<string, string | number | boolean | null | undefined>,
  method?: string
): string;

// ============================================================================
// Typed Full-Stack RPC Client Types (`InferRoutes` & `TypedHttpClient<Routes>`)
// ============================================================================

type StripParamConstraint<S extends string> =
  S extends `${infer Name}(${string}` ? Name : S;

type ExtractSegmentParam<Seg extends string> =
  Seg extends `:${infer Raw}`
    ? Raw extends `${infer Opt}?`
      ? { [K in StripParamConstraint<Opt>]?: string | number }
      : { [K in StripParamConstraint<Raw>]: string | number }
    : Seg extends `*${infer Wild}`
      ? Wild extends ''
        ? { '*'?: string }
        : { [K in Wild]?: string }
      : {};

export type ExtractPathParams<Path extends string> =
  Path extends `/${infer Rest}`
    ? ExtractPathParams<Rest>
    : Path extends `${infer Seg}/${infer Rest}`
      ? ExtractSegmentParam<Seg> & ExtractPathParams<Rest>
      : Path extends ''
        ? {}
        : ExtractSegmentParam<Path>;

export type InferSchemaOutput<S> =
  S extends { _output: infer O }
    ? O
    : S extends { '~standard': { types?: { output: infer O } } }
      ? O
      : S extends { parse: (v: any) => infer O }
        ? O
        : any;

export interface RouteContract<
  TMethod extends string = HttpMethod,
  TPath extends string = string,
  TParams = Record<string, string | number>,
  TQuery = Record<string, any>,
  TBody = undefined,
  TResponse = any,
> {
  method: TMethod;
  path: TPath;
  params?: TParams;
  query?: TQuery;
  body?: TBody;
  response?: TResponse;
}

export interface RouteManifestItem {
  id?: string;
  module?: string;
  controller?: string;
  handler: string;
  method: string;
  path?: string;
  fullPath: string;
  [key: string]: any;
}

export type RouteDescriptorInput =
  | `${HttpMethod} ${string}`
  | {
      method: HttpMethod | string;
      path: string;
      fullPath?: string;
      headers?: HttpHeadersInput;
      timeoutMs?: number;
      responseType?: ResponseType;
      params?: any;
      query?: any;
      body?: any;
      response?: any;
    };

export interface RouteMap {
  [key: string]:
    | RouteDescriptorInput
    | { prefix: string; routes: RouteMap }
    | RouteMap;
}

type InferSingleRoute<R> =
  R extends {
    method: infer M extends string;
    path: infer P extends string;
    params?: infer PS;
    query?: infer QS;
    body?: infer BS;
    handler: (...args: any[]) => infer Ret;
  }
    ? {
        method: M;
        path: P;
        params: PS extends undefined ? ExtractPathParams<P> : InferSchemaOutput<PS>;
        query: QS extends undefined ? Record<string, any> : InferSchemaOutput<QS>;
        body: BS extends undefined ? undefined : InferSchemaOutput<BS>;
        response: Awaited<Ret>;
      }
    : R extends RouteContract<infer M, infer P, infer Params, infer Query, infer Body, infer Resp>
      ? {
          method: M;
          path: P;
          params: Params;
          query: Query;
          body: Body;
          response: Resp;
        }
      : R extends `${infer M extends HttpMethod} ${infer P}`
        ? {
            method: M;
            path: P;
            params: ExtractPathParams<P>;
            query: Record<string, any>;
            body: M extends 'GET' | 'HEAD' ? undefined : any;
            response: any;
          }
        : R extends { method: infer M extends string; path: infer P extends string }
          ? {
              method: M;
              path: P;
              params: ExtractPathParams<P>;
              query: Record<string, any>;
              body: M extends 'GET' | 'HEAD' ? undefined : any;
              response: any;
            }
          : never;

type InferControllerMap<C> =
  C extends { setup: () => infer Routes extends Record<string, any> }
    ? { [K in keyof Routes]: InferSingleRoute<Routes[K]> }
    : C extends { routes: infer Routes extends Record<string, any> }
      ? { [K in keyof Routes]: InferSingleRoute<Routes[K]> }
      : never;

type IsRouteLeaf<T> =
  T extends RouteDescriptorInput
    ? true
    : T extends { method: string; path: string }
      ? true
      : T extends { response: any; method?: string }
        ? true
        : false;

export type InferRoutes<T> =
  T extends { controllers: infer Controllers extends readonly any[] }
    ? {
        [K in keyof Controllers as Controllers[K] extends { prefix: string } ? string : never]: InferControllerMap<
          Controllers[K]
        >;
      }
    : T extends { prefix: string; setup?: () => any; routes?: any }
      ? InferControllerMap<T>
      : T extends Record<string, any>
        ? {
            [K in keyof T]: IsRouteLeaf<T[K]> extends true ? InferSingleRoute<T[K]> : InferRoutes<T[K]>;
          }
        : Record<string, any>;

type HasRequiredKeys<T> =
  [T] extends [undefined | never | void]
    ? false
    : keyof T extends never
      ? false
      : { [K in keyof T]-?: {} extends Pick<T, K> ? never : K }[keyof T] extends never
        ? false
        : true;

export interface TypedCallRequestMeta {
  headers?: HttpHeadersInput;
  timeoutMs?: number;
  responseType?: ResponseType;
  signal?: AbortSignal;
  credentials?: RequestCredentials;
  retry?: number | HttpRetryOptions;
  safeRedirects?: boolean | HttpSafeRedirectsOptions;
}

export type TypedCallInput<C> = TypedCallRequestMeta &
  (C extends { params: infer P }
    ? HasRequiredKeys<P> extends true
      ? { params: P }
      : { params?: P }
    : { params?: Record<string, string | number> }) &
  (C extends { query: infer Q }
    ? HasRequiredKeys<Q> extends true
      ? { query: Q }
      : { query?: Q }
    : { query?: Record<string, any> }) &
  (C extends { body: infer B }
    ? [B] extends [undefined | never | void]
      ? { body?: undefined }
      : HasRequiredKeys<B> extends true
        ? { body: B }
        : { body?: B }
    : { body?: any });

type EndpointResponse<C> = C extends { response: infer R } ? Awaited<R> : any;

export type TypedEndpointFn<C> = HasRequiredKeys<TypedCallInput<C>> extends true
  ? ((input: TypedCallInput<C>) => Promise<EndpointResponse<C>>) & {
      readonly method: string;
      readonly path: string;
    }
  : ((input?: TypedCallInput<C>) => Promise<EndpointResponse<C>>) & {
      readonly method: string;
      readonly path: string;
    };

type TypedClientNamespace<T> = {
  [K in keyof T]: IsRouteLeaf<T[K]> extends true
    ? TypedEndpointFn<T[K]>
    : T[K] extends Record<string, any>
      ? TypedClientNamespace<T[K]>
      : TypedEndpointFn<T[K]>;
};

export type TypedHttpClient<Routes extends Record<string, any> = Record<string, any>> =
  TypedClientNamespace<Routes> & {
    readonly name: string;
    readonly version: string;
    readonly $http: HttpClientPlugin;
    readonly http: HttpClientPlugin;
    readonly $routes: Record<string, any>;
    install(app: ResolveApp): void;
  };

export interface TypedClientOptions<Routes extends RouteMap = RouteMap> extends HttpClientOptions {
  name?: string;
  client?: HttpClientPlugin;
  routes?: Routes;
  manifest?: RouteManifestItem[] | { routes: RouteManifestItem[] };
  token?: InjectionToken<any>;
}

/**
 * Creates a zero-dependency typed RPC HTTP client with automatic path interpolation,
 * cross-origin auth-header stripping, and DI plugin support (`TYPED_HTTP_TOKEN`).
 * @example
 * ```ts
 * const api = createTypedClient<AppRoutes>({
 *   baseUrl: '/api',
 *   routes: { tasks: { list: { method: 'GET', path: '/tasks' }, create: { method: 'POST', path: '/tasks' } } },
 * });
 * const tasks = await api.tasks.list();
 * ```
 */
export declare function createTypedClient<
  Routes extends Record<string, any> = Record<string, any>,
>(options?: TypedClientOptions<any>): TypedHttpClient<Routes>;
