import type {
  ReadonlySignal,
  InjectionToken,
  ResolvePlugin,
  ResolveApp,
  AnchorHTMLAttributes,
  ComponentType,
  HeadInput,
  VNode,
  VNodeChild,
} from '../core/index.js';

export type RouterMode = 'history' | 'hash' | 'memory';

export interface RouteMatch {
  path: string;
  fullPath: string;
  href: string;
  params: Record<string, string>;
  query: Record<string, string | string[]>;
  hash: string;
  meta: Record<string, any>;
  matched: RouteConfig[];
  route: RouteConfig | null;
  status: number;
}

export interface RouteState extends RouteMatch {
  component: ComponentType<any> | null;
  layouts: Array<ComponentType<any>>;
  data: any;
  loading: boolean;
  error: any;
}

export interface RouteComponentProps<
  TData = any,
  TParams extends Record<string, string> = Record<string, string>,
> {
  route: RouteState;
  params: TParams;
  query: Record<string, string | string[]>;
  data: TData;
  loading: boolean;
  error: any;
  children?: any;
}

export interface RouteLayoutProps<
  TData = any,
  TParams extends Record<string, string> = Record<string, string>,
> {
  route: RouteState;
  params: TParams;
  query: Record<string, string | string[]>;
  data: TData;
  children?: any;
}

export interface LoaderContext {
  path: string;
  fullPath: string;
  params: Record<string, string>;
  query: Record<string, string | string[]>;
  hash: string;
  meta: Record<string, any>;
  signal: AbortSignal;
  router: RouterPlugin;
}

export type RouteGuard = (
  to: RouteMatch,
  from: RouteState | null,
) => boolean | string | void | Promise<boolean | string | void>;

export type RouteHeadResolver = HeadInput | ((route: RouteState) => HeadInput | null | undefined);

export interface RouteConfig {
  path: string;
  name?: string;
  component?: ComponentType<any>;
  layout?: ComponentType<any>;
  load?: () => Promise<{ default: ComponentType<any> } | ComponentType<any>>;
  loader?: (ctx: LoaderContext) => any | Promise<any>;
  beforeEnter?: RouteGuard;
  children?: RouteConfig[];
  meta?: Record<string, any>;
  head?: RouteHeadResolver;
}

export interface RouterOptions {
  routes: RouteConfig[];
  base?: string;
  mode?: RouterMode;
  fallback?: ComponentType<any> | null;
  fallbackHead?: RouteHeadResolver | null;
  initialPath?: string;
  viewTransitions?: boolean;
}

export interface RouterPlugin extends ResolvePlugin {
  readonly name: '@nulweld/router';
  readonly version: string;
  readonly routes: RouteConfig[];
  readonly base: string;
  readonly mode: RouterMode;
  readonly fallback: ComponentType<any> | null;
  readonly current: ReadonlySignal<RouteState>;
  install(app: ResolveApp): void | (() => void);
  push(path: string): Promise<RouteState>;
  replace(path: string): Promise<RouteState>;
  back(): Promise<RouteState> | void;
  resolve(path: string): RouteMatch;
  prefetch(path: string): Promise<void>;
  isReady(): Promise<RouteState>;
}

export interface RouterViewProps {
  key?: string | number | null;
  fallback?: ComponentType<any> | null;
  loading?: ComponentType<{ route: RouteState }> | VNodeChild;
  error?: ComponentType<{ error: any; route: RouteState }> | VNodeChild;
  children?: any;
}

export interface LinkProps extends Omit<AnchorHTMLAttributes, 'href' | 'children'> {
  to: string;
  activeClass?: string;
  exact?: boolean;
  replace?: boolean;
  prefetch?: 'hover' | 'none';
  children?: any;
  [attr: string]: any;
}

export declare const ROUTER_TOKEN: InjectionToken<RouterPlugin>;

export declare function createRouter(options: RouterOptions): RouterPlugin;
export declare function RouterView(props?: RouterViewProps): VNodeChild;
export declare function Link(props: LinkProps): VNode;
