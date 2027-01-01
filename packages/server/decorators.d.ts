/**
 * TypeScript declarations for `@nulweld/server/decorators` — runtime decorator
 * factories and metadata appliers for `@nulweld/server` and `@nulweld/orm`.
 */

// ---------------------------------------------------------------------------
// Shared Metadata Symbols (`Symbol.for('nulweld.*')`)
// ---------------------------------------------------------------------------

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
export declare const LIFECYCLE_META: unique symbol;

export declare const ENTITY_META: unique symbol;
export declare const COLUMNS_META: unique symbol;
export declare const RELATIONS_META: unique symbol;
export declare const INDEXES_META: unique symbol;

// ---------------------------------------------------------------------------
// Decorator & Option Types
// ---------------------------------------------------------------------------

export type Constructor<T = any> = abstract new (...args: any[]) => T;
export type InjectionScope = 'SINGLETON' | 'TRANSIENT' | 'REQUEST';

export interface ModuleDecoratorMetadata {
  name?: string;
  imports?: any[];
  controllers?: any[];
  providers?: any[];
  exports?: any[];
  global?: boolean;
  middleware?: any[];
  gateways?: any[];
}

export interface InjectableDecoratorOptions {
  scope?: InjectionScope;
  [key: string]: any;
}

export interface ControllerDecoratorOptions {
  prefix?: string;
  path?: string;
  name?: string;
  tags?: string[];
  version?: string | string[];
  guards?: any[];
  interceptors?: any[];
  pipes?: any[];
  filters?: any[];
  meta?: Record<string, any>;
}

export interface RouteDecoratorOptions {
  path?: string;
  status?: number;
  headers?: Record<string, string>;
  version?: string | string[];
  summary?: string;
  description?: string;
  tags?: string[];
  [key: string]: any;
}

export interface EntityDecoratorOptions {
  name?: string;
  table?: string;
  schema?: string;
}

export interface ColumnDecoratorOptions {
  type?: string;
  kind?: string;
  primary?: boolean;
  primaryKey?: boolean;
  autoIncrement?: boolean;
  generated?: 'uuidv7' | 'uuidv4' | 'uuid' | 'increment' | 'now' | null;
  nullable?: boolean;
  unique?: boolean;
  default?: unknown;
  defaultValue?: unknown;
  columnName?: string;
  name?: string;
  length?: number;
  precision?: number;
  scale?: number;
  enum?: readonly string[];
  enumValues?: readonly string[];
  select?: boolean;
  isCreatedAt?: boolean;
  isUpdatedAt?: boolean;
  isDeletedAt?: boolean;
  isVersion?: boolean;
  comment?: string;
  [key: string]: any;
}

export type PrimaryGeneratedStrategy = 'increment' | 'uuid' | 'uuidv4' | 'uuidv7';

export interface PrimaryGeneratedColumnOptions extends ColumnDecoratorOptions {
  strategy?: PrimaryGeneratedStrategy;
}

export interface RelationDecoratorOptions {
  foreignKey?: string;
  joinColumn?: string;
  mappedBy?: string;
  inverseSide?: string;
  owner?: boolean;
  joinTable?: string | { name?: string; joinColumn?: string; inverseJoinColumn?: string };
  onDelete?: string;
  onUpdate?: string;
  cascade?: boolean | Array<'insert' | 'update' | 'remove'>;
  nullable?: boolean;
  [key: string]: any;
}

export interface IndexDecoratorOptions {
  name?: string;
  unique?: boolean;
  where?: string | null;
}

export type ClassOrMethodDecorator = ClassDecorator & MethodDecorator;

export interface PublicDecorator extends ClassOrMethodDecorator {
  displayName?: string;
  isPublic: true;
  canActivate(ctx: any): boolean;
}

export interface RolesDecorator extends ClassOrMethodDecorator {
  displayName?: string;
  requiredRoles: string[];
  canActivate(ctx: any): boolean;
}

export interface PermissionsDecorator extends ClassOrMethodDecorator {
  displayName?: string;
  requiredPermissions: string[];
  canActivate(ctx: any): boolean;
}

export interface AnyPermissionDecorator extends ClassOrMethodDecorator {
  displayName?: string;
  requiredAnyPermissions: string[];
  canActivate(ctx: any): boolean;
}

// ---------------------------------------------------------------------------
// Lowered Runtime Decorator Appliers
// ---------------------------------------------------------------------------

export declare function __applyClassDecorators<T extends Function>(
  decorators: ReadonlyArray<Function>,
  target: T,
): T;

export declare function __applyMemberDecorators(
  decorators: ReadonlyArray<Function>,
  target: any,
  propertyKey: string | symbol,
  descriptor: PropertyDescriptor | undefined,
): PropertyDescriptor | undefined;

export declare function __applyParamDecorators(
  decorators: ReadonlyArray<Function>,
  target: any,
  propertyKey: string | symbol | undefined,
  parameterIndex: number,
): void;

// ---------------------------------------------------------------------------
// Server Module & Dependency Injection Decorators
// ---------------------------------------------------------------------------

/**
 * Declares a NestJS-inspired Nulweld server module wiring imports, controllers, providers, and exports.
 * @example
 * ```ts
 * @Module({
 *   imports: [OrmModule.forFeature([TaskEntity])],
 *   controllers: [TasksController],
 *   providers: [TasksService],
 * })
 * export class TasksModule {}
 * ```
 */
export declare function Module(metadata?: ModuleDecoratorMetadata): ClassDecorator;

export declare function Global(): ClassDecorator;
export declare function Global(target: Function): void;

export declare function Injectable(options?: InjectableDecoratorOptions): ClassDecorator;
export declare function Injectable<T extends Function>(target: T, options?: InjectableDecoratorOptions): T;

export declare function Inject(token: any): ParameterDecorator & PropertyDecorator;

export declare function Optional(): ParameterDecorator & PropertyDecorator;
export declare function Optional(
  target: any,
  propertyKey: string | symbol | undefined,
  parameterIndexOrDescriptor?: number | PropertyDescriptor,
): void;

// ---------------------------------------------------------------------------
// Server Controller, Route & Response Decorators
// ---------------------------------------------------------------------------

/**
 * Marks a class as an HTTP route controller with an optional route prefix.
 * @example
 * ```ts
 * @Controller('/api/tasks')
 * export class TasksController {
 *   constructor(@Inject(TasksService) private readonly tasks: TasksService) {}
 *   @Get() list() { return this.tasks.findAll(); }
 *   @Post() create(@Body(CreateTaskDto, new ValidationPipe({ whitelist: true })) dto: CreateTaskDto) {
 *     return this.tasks.create(dto);
 *   }
 * }
 * ```
 */
export declare function Controller(prefixOrOptions?: string | ControllerDecoratorOptions): ClassDecorator;
export declare function Controller(target: Function): void;

export declare function Get(
  pathOrOptions?: string | RouteDecoratorOptions,
  extraOptions?: RouteDecoratorOptions,
): MethodDecorator;
export declare function Post(
  pathOrOptions?: string | RouteDecoratorOptions,
  extraOptions?: RouteDecoratorOptions,
): MethodDecorator;
export declare function Put(
  pathOrOptions?: string | RouteDecoratorOptions,
  extraOptions?: RouteDecoratorOptions,
): MethodDecorator;
export declare function Patch(
  pathOrOptions?: string | RouteDecoratorOptions,
  extraOptions?: RouteDecoratorOptions,
): MethodDecorator;
export declare function Delete(
  pathOrOptions?: string | RouteDecoratorOptions,
  extraOptions?: RouteDecoratorOptions,
): MethodDecorator;
export declare function Head(
  pathOrOptions?: string | RouteDecoratorOptions,
  extraOptions?: RouteDecoratorOptions,
): MethodDecorator;
export declare function Options(
  pathOrOptions?: string | RouteDecoratorOptions,
  extraOptions?: RouteDecoratorOptions,
): MethodDecorator;

export declare function HttpCode(statusCode: number): MethodDecorator;
export declare function Header(name: string, value: string): ClassOrMethodDecorator;

// ---------------------------------------------------------------------------
// Server Route Parameter Decorators
// ---------------------------------------------------------------------------

export declare function Param(data?: string, ...pipes: any[]): ParameterDecorator;
export declare function Param(...pipes: any[]): ParameterDecorator;
export declare function Param(target: any, propertyKey: string | symbol, parameterIndex: number): void;

export declare function Query(data?: string, ...pipes: any[]): ParameterDecorator;
export declare function Query(...pipes: any[]): ParameterDecorator;
export declare function Query(target: any, propertyKey: string | symbol, parameterIndex: number): void;

export declare function Body(data?: string, ...pipes: any[]): ParameterDecorator;
export declare function Body(...pipes: any[]): ParameterDecorator;
export declare function Body(target: any, propertyKey: string | symbol, parameterIndex: number): void;

export declare function Headers(data?: string, ...pipes: any[]): ParameterDecorator;
export declare function Headers(...pipes: any[]): ParameterDecorator;
export declare function Headers(target: any, propertyKey: string | symbol, parameterIndex: number): void;

export declare function Req(): ParameterDecorator;
export declare function Req(target: any, propertyKey: string | symbol, parameterIndex: number): void;

export declare function Ctx(): ParameterDecorator;
export declare function Ctx(target: any, propertyKey: string | symbol, parameterIndex: number): void;

// ---------------------------------------------------------------------------
// Server Pipeline & Authorization Metadata Decorators
// ---------------------------------------------------------------------------

export declare function UseGuards(...guards: any[]): ClassOrMethodDecorator;
export declare function UseInterceptors(...interceptors: any[]): ClassOrMethodDecorator;
export declare function UsePipes(...pipes: any[]): ClassOrMethodDecorator;
export declare function UseFilters(...filters: any[]): ClassOrMethodDecorator;
/** Opt this route in to raw body capture: `ctx.rawBody` (Buffer) for HMAC verification. */
export declare function RawBodyCapture(options?: { maxBytes?: number }): ClassOrMethodDecorator;
export declare function SetMetadata(key: string, value: any): ClassOrMethodDecorator;
/**
 * Build a custom route parameter decorator (NestJS `createParamDecorator`): `factory(data, ctx)`
 * returns the injected value (may be async); pipes passed after `data` run on it.
 */
export declare function createParamDecorator<TData = any, TResult = any>(
  factory: (data: TData, ctx: any) => TResult | Promise<TResult>,
): (data?: TData, ...pipes: any[]) => ParameterDecorator;
/** Answer with a redirect (default 302). The handler may return `{ url, statusCode }` to override. */
export declare function Redirect(url?: string, status?: number): MethodDecorator;
/** Compose several class/method decorators into one. */
export declare function applyDecorators(...decorators: Array<ClassDecorator | MethodDecorator | PropertyDecorator>): ClassDecorator & MethodDecorator & PropertyDecorator;

export declare function Public(): PublicDecorator;
export declare function Public(target: any, propertyKey?: string | symbol, descriptor?: PropertyDescriptor): void;

export declare function RequireRoles(...roles: Array<string | string[]>): RolesDecorator;
export declare function RequirePermissions(...permissions: Array<string | string[]>): PermissionsDecorator;
export declare function RequireAnyPermission(...permissions: Array<string | string[]>): AnyPermissionDecorator;

// ---------------------------------------------------------------------------
// ORM Entity, Column, Relation & Index Decorators
// ---------------------------------------------------------------------------

export declare function Entity(nameOrOptions?: string | EntityDecoratorOptions): ClassDecorator;
export declare function Entity(target: Function): void;

export declare function Column(
  typeOrOptions?: string | ColumnDecoratorOptions,
  extraOptions?: ColumnDecoratorOptions,
): PropertyDecorator;
export declare function Column(target: any, propertyKey: string | symbol): void;

export declare function PrimaryColumn(
  typeOrOptions?: string | ColumnDecoratorOptions,
  extraOptions?: ColumnDecoratorOptions,
): PropertyDecorator;

export declare function PrimaryGeneratedColumn(
  strategyOrOptions?: PrimaryGeneratedStrategy | PrimaryGeneratedColumnOptions,
  extraOptions?: PrimaryGeneratedColumnOptions,
): PropertyDecorator;

export declare function CreateDateColumn(options?: ColumnDecoratorOptions): PropertyDecorator;
export declare function CreateDateColumn(target: any, propertyKey: string | symbol): void;

export declare function UpdateDateColumn(options?: ColumnDecoratorOptions): PropertyDecorator;
export declare function UpdateDateColumn(target: any, propertyKey: string | symbol): void;

export declare function DeleteDateColumn(options?: ColumnDecoratorOptions): PropertyDecorator;
export declare function DeleteDateColumn(target: any, propertyKey: string | symbol): void;

export declare function VersionColumn(options?: ColumnDecoratorOptions): PropertyDecorator;
export declare function VersionColumn(target: any, propertyKey: string | symbol): void;

export declare function Version(
  versionOrOptions?: string | string[] | ColumnDecoratorOptions,
): ClassDecorator & MethodDecorator & PropertyDecorator;
export declare function Version(target: any, propertyKey: string | symbol): void;

export declare function ManyToOne<T = any>(
  targetFn: (() => Constructor<T> | any) | any,
  inverseSideOrOptions?: string | ((obj: T) => any) | RelationDecoratorOptions,
  extraOptions?: RelationDecoratorOptions,
): PropertyDecorator;

export declare function OneToMany<T = any>(
  targetFn: (() => Constructor<T> | any) | any,
  inverseSideOrOptions?: string | ((obj: T) => any) | RelationDecoratorOptions,
  extraOptions?: RelationDecoratorOptions,
): PropertyDecorator;

export declare function OneToOne<T = any>(
  targetFn: (() => Constructor<T> | any) | any,
  inverseSideOrOptions?: string | ((obj: T) => any) | RelationDecoratorOptions,
  extraOptions?: RelationDecoratorOptions,
): PropertyDecorator;

export declare function ManyToMany<T = any>(
  targetFn: (() => Constructor<T> | any) | any,
  inverseSideOrOptions?: string | ((obj: T) => any) | RelationDecoratorOptions,
  extraOptions?: RelationDecoratorOptions,
): PropertyDecorator;

export declare function Index(
  name: string,
  columns: string[],
  options?: IndexDecoratorOptions,
): ClassDecorator;
export declare function Index(
  columns: string[],
  options?: IndexDecoratorOptions,
): ClassDecorator;
export declare function Index(
  nameOrOptions?: string | IndexDecoratorOptions,
  options?: IndexDecoratorOptions,
): PropertyDecorator;
export declare function Index(target: any, propertyKey: string | symbol): void;

// ---------------------------------------------------------------------------
// Server Lifecycle Interfaces & Method Decorators
// ---------------------------------------------------------------------------

export interface OnModuleInit {
  onModuleInit(): void | Promise<void>;
}
export declare function OnModuleInit(): MethodDecorator;
export declare function OnModuleInit(target: any, propertyKey: string | symbol, descriptor?: PropertyDescriptor): void;

export interface OnInit {
  onInit(): void | Promise<void>;
}
export declare function OnInit(): MethodDecorator;
export declare function OnInit(target: any, propertyKey: string | symbol, descriptor?: PropertyDescriptor): void;

export interface OnApplicationBootstrap {
  onApplicationBootstrap(): void | Promise<void>;
}
export declare function OnApplicationBootstrap(): MethodDecorator;
export declare function OnApplicationBootstrap(target: any, propertyKey: string | symbol, descriptor?: PropertyDescriptor): void;

export interface BeforeApplicationShutdown {
  beforeApplicationShutdown(signal?: string): void | Promise<void>;
}
export declare function BeforeApplicationShutdown(): MethodDecorator;
export declare function BeforeApplicationShutdown(target: any, propertyKey: string | symbol, descriptor?: PropertyDescriptor): void;

export interface OnModuleDestroy {
  onModuleDestroy(): void | Promise<void>;
}
export declare function OnModuleDestroy(): MethodDecorator;
export declare function OnModuleDestroy(target: any, propertyKey: string | symbol, descriptor?: PropertyDescriptor): void;

export interface OnDestroy {
  onDestroy(): void | Promise<void>;
}
export declare function OnDestroy(): MethodDecorator;
export declare function OnDestroy(target: any, propertyKey: string | symbol, descriptor?: PropertyDescriptor): void;

export interface OnApplicationShutdown {
  onApplicationShutdown(signal?: string): void | Promise<void>;
}
export declare function OnApplicationShutdown(): MethodDecorator;
export declare function OnApplicationShutdown(target: any, propertyKey: string | symbol, descriptor?: PropertyDescriptor): void;
