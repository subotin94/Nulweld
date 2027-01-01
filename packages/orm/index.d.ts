import type { ObjectSchema } from '../schema/index.js';

export declare const ENTITY_META: unique symbol;
export declare const COLUMNS_META: unique symbol;
export declare const RELATIONS_META: unique symbol;
export declare const INDEXES_META: unique symbol;
export declare const COLUMN_BUILDER_BRAND: unique symbol;
export declare const RELATION_BUILDER_BRAND: unique symbol;
export declare const ENTITY_DEF_BRAND: unique symbol;
export declare const ORM_QUERY_CHANNEL: 'nulweld:orm:query';

// ============================================================================
// Shared Dialect & Driver Contracts
// ============================================================================

export type DialectName = 'sqlite' | 'postgres' | 'mysql' | string;

export interface ColumnMetadata {
  propertyName: string;
  columnName: string;
  kind: string;
  primary: boolean;
  autoIncrement: boolean;
  generated: 'uuidv4' | 'uuidv7' | 'increment' | 'now' | null;
  nullable: boolean;
  unique: boolean;
  hasDefault: boolean;
  defaultValue: unknown;
  select: boolean;
  length?: number;
  precision?: number;
  scale?: number;
  enumValues?: readonly string[];
  isCreatedAt: boolean;
  isUpdatedAt: boolean;
  isDeletedAt: boolean;
  isVersion: boolean;
  isForeignKey: boolean;
  references: {
    entity: string;
    table: string;
    schema?: string | null;
    column: string;
    property: string;
    onDelete: string | null;
    onUpdate: string | null;
  } | null;
  comment?: string;
  nativeType?: string;
}

export interface SqlDialect {
  readonly name: DialectName;
  readonly supportsReturning: boolean;
  readonly supportsTransactionalDdl: boolean;
  quoteIdent(name: string): string;
  placeholder(index1Based: number): string;
  mapColumnType(colDef: Partial<ColumnMetadata> & { kind?: string; type?: string }): string;
  autoIncrementClause(colDef: Partial<ColumnMetadata> & { kind?: string; type?: string }): string;
  upsertClause(conflictCols: string[], updateCols: string[], guardSql?: string | null): string;
  lockClause?(mode: 'pessimistic_write' | 'pessimistic_read', onLocked?: 'skip_locked' | 'nowait'): string;
  limitOffset(limit?: number | null, offset?: number | null): string;
  nowExpression(): string;
  currentSchemaIntrospectionSql(): string;
}

export interface QueryResult<TRow = Record<string, unknown>> {
  rows: TRow[];
  rowCount: number;
  insertId?: number | bigint;
  fields?: Array<{ name: string; type?: string | number | null }>;
}

export interface ExecuteResult {
  rowCount: number;
  insertId?: number | bigint;
}

export interface QueryOptions {
  signal?: AbortSignal;
  entity?: string;
  operation?: string;
  extended?: boolean;
  prepared?: boolean;
}

export interface DriverConnection {
  query<TRow = Record<string, unknown>>(sql: string, params?: unknown[], opts?: QueryOptions): Promise<QueryResult<TRow>>;
  execute(sql: string, params?: unknown[], opts?: QueryOptions): Promise<ExecuteResult>;
  begin(opts?: { isolationLevel?: string; [key: string]: unknown }): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  savepoint(name: string): Promise<void>;
  releaseSavepoint(name: string): Promise<void>;
  rollbackToSavepoint(name: string): Promise<void>;
  [Symbol.asyncDispose]?(): Promise<void>;
  [Symbol.dispose]?(): void;
}

export interface AcquireConnectionOptions {
  signal?: AbortSignal;
  acquireTimeoutMs?: number;
}

export interface DatabaseDriver {
  readonly dialect: SqlDialect;
  connect(): Promise<void>;
  close(): Promise<void>;
  query<TRow = Record<string, unknown>>(sql: string, params?: unknown[], opts?: QueryOptions): Promise<QueryResult<TRow>>;
  execute(sql: string, params?: unknown[], opts?: QueryOptions): Promise<ExecuteResult>;
  acquireConnection(opts?: AcquireConnectionOptions): Promise<DriverConnection>;
  releaseConnection(conn: DriverConnection): void | Promise<void>;
  ping(): Promise<boolean>;
  [Symbol.asyncDispose](): Promise<void>;
  [Symbol.dispose]?(): void;
}

// ============================================================================
// Column & Relation Builders + Entity Inference
// ============================================================================

export declare class ColumnBuilder<
  TValue = unknown,
  TNullable extends boolean = false,
  THasDefault extends boolean = false,
  TSelect extends boolean = true,
> {
  readonly _type?: TValue;
  readonly _nullable?: TNullable;
  readonly _hasDefault?: THasDefault;
  readonly _select?: TSelect;
  primaryKey(): ColumnBuilder<TValue, false, THasDefault, TSelect>;
  autoIncrement(): ColumnBuilder<TValue, TNullable, true, TSelect>;
  generated(strategy?: 'uuidv4' | 'uuidv7' | 'increment'): ColumnBuilder<TValue, TNullable, true, TSelect>;
  nullable<F extends boolean = true>(flag?: F): ColumnBuilder<TValue, F, THasDefault, TSelect>;
  notNull(): ColumnBuilder<TValue, false, THasDefault, TSelect>;
  unique(flag?: boolean): ColumnBuilder<TValue, TNullable, THasDefault, TSelect>;
  default(valueOrFn: TValue | (() => TValue)): ColumnBuilder<TValue, TNullable, true, TSelect>;
  columnName(name: string): ColumnBuilder<TValue, TNullable, THasDefault, TSelect>;
  select<F extends boolean = true>(flag?: F): ColumnBuilder<TValue, TNullable, THasDefault, F>;
  comment(text: string): ColumnBuilder<TValue, TNullable, THasDefault, TSelect>;
  toConfig(): Record<string, unknown>;
}

export declare const col: {
  readonly uuid: () => ColumnBuilder<string>;
  readonly int: () => ColumnBuilder<number>;
  readonly bigint: () => ColumnBuilder<bigint>;
  readonly float: () => ColumnBuilder<number>;
  readonly decimal: (precision?: number, scale?: number) => ColumnBuilder<string>;
  readonly varchar: (length?: number) => ColumnBuilder<string>;
  readonly text: () => ColumnBuilder<string>;
  readonly boolean: () => ColumnBuilder<boolean>;
  readonly json: <T = unknown>() => ColumnBuilder<T>;
  readonly blob: () => ColumnBuilder<Uint8Array>;
  readonly date: () => ColumnBuilder<Date>;
  readonly datetime: () => ColumnBuilder<Date>;
  readonly timestamp: () => ColumnBuilder<Date>;
  readonly enum: <const TValues extends readonly [string, ...string[]]>(values: TValues) => ColumnBuilder<TValues[number]>;
  readonly createdAt: () => ColumnBuilder<Date, false, true>;
  readonly updatedAt: () => ColumnBuilder<Date, false, true>;
  readonly deletedAt: () => ColumnBuilder<Date, true, true>;
  readonly version: () => ColumnBuilder<number, false, true>;
};

export type CascadeOption = boolean | Array<'insert' | 'update' | 'remove'>;

export interface RelationOptions {
  foreignKey?: string;
  joinColumn?: string;
  referencedColumnName?: string;
  mappedBy?: string;
  inverseSide?: string;
  owner?: boolean;
  joinTable?: string | { name?: string; schema?: string; joinColumn?: string; inverseJoinColumn?: string };
  onDelete?: 'CASCADE' | 'SET NULL' | 'RESTRICT' | 'NO ACTION' | string;
  onUpdate?: 'CASCADE' | 'SET NULL' | 'RESTRICT' | 'NO ACTION' | string;
  cascade?: CascadeOption;
  nullable?: boolean;
}

export interface RelationBuilder<TKind extends string = string, TTarget = any> {
  readonly kind: TKind;
  readonly target: () => TTarget;
  readonly foreignKey: string | null;
  readonly mappedBy: string | null;
  readonly joinTable: RelationOptions['joinTable'] | null;
  readonly onDelete: string | null;
  readonly onUpdate: string | null;
  readonly cascade: Set<string>;
  readonly nullable?: boolean;
}

export interface RelationHelpers {
  oneToOne<TTarget>(target: (() => TTarget) | TTarget, options?: RelationOptions): RelationBuilder<'oneToOne', TTarget>;
  manyToOne<TTarget>(target: (() => TTarget) | TTarget, options?: RelationOptions): RelationBuilder<'manyToOne', TTarget>;
  oneToMany<TTarget>(target: (() => TTarget) | TTarget, options?: RelationOptions): RelationBuilder<'oneToMany', TTarget>;
  manyToMany<TTarget>(target: (() => TTarget) | TTarget, options?: RelationOptions): RelationBuilder<'manyToMany', TTarget>;
}

export declare function oneToOne<TTarget>(target: (() => TTarget) | TTarget, options?: RelationOptions): RelationBuilder<'oneToOne', TTarget>;
export declare function manyToOne<TTarget>(target: (() => TTarget) | TTarget, options?: RelationOptions): RelationBuilder<'manyToOne', TTarget>;
export declare function oneToMany<TTarget>(target: (() => TTarget) | TTarget, options?: RelationOptions): RelationBuilder<'oneToMany', TTarget>;
export declare function manyToMany<TTarget>(target: (() => TTarget) | TTarget, options?: RelationOptions): RelationBuilder<'manyToMany', TTarget>;

export interface IndexDefinition {
  readonly name: string;
  readonly columns: string[];
  readonly unique: boolean;
  readonly where: string | SqlFragment | null;
}

export declare function index(name: string, columns: string[], options?: { unique?: boolean; where?: string | SqlFragment | null }): IndexDefinition;

export type InferColumnType<C> =
  C extends ColumnBuilder<infer V, infer N, any, any>
    ? N extends true
      ? V | null
      : V
    : unknown;

export type InferEntityColumns<TCols extends Record<string, ColumnBuilder<any, any, any, any>>> = {
  [K in keyof TCols]: InferColumnType<TCols[K]>;
};

export type InferEntity<TEntity> =
  TEntity extends EntityMetadata<infer TCols, any>
    ? InferEntityColumns<TCols> & Record<string, any>
    : TEntity extends new (...args: any[]) => infer TInst
      ? TInst
      : Record<string, any>;

export type InferInsert<TEntity> =
  TEntity extends EntityMetadata<infer TCols, any>
    ? {
        [K in keyof TCols as TCols[K] extends ColumnBuilder<any, true, any, any>
          ? never
          : TCols[K] extends ColumnBuilder<any, any, true, any>
            ? never
            : K]: InferColumnType<TCols[K]>;
      } & {
        [K in keyof TCols as TCols[K] extends ColumnBuilder<any, true, any, any>
          ? K
          : TCols[K] extends ColumnBuilder<any, any, true, any>
            ? K
            : never]?: InferColumnType<TCols[K]>;
      } & Record<string, any>
    : Partial<InferEntity<TEntity>>;

export declare class EntityMetadata<
  TCols extends Record<string, any> = Record<string, any>,
  TRels extends Record<string, any> = Record<string, any>,
> {
  readonly name: string;
  readonly table: string;
  readonly schema: string | null;
  readonly target: (new (...args: any[]) => any) | null;
  readonly namingStrategy: 'snake_case' | 'asis';
  readonly columns: Record<string, ColumnMetadata>;
  readonly relations: Record<string, any>;
  readonly indexes: Array<{ name: string; columns: string[]; columnNames: string[]; unique: boolean; where: string | SqlFragment | null }>;
  ensureRelationsFinalized(): void;
  getColumns(): ColumnMetadata[];
  getColumn(name: string): ColumnMetadata | null;
  hasColumn(name: string): boolean;
  getPrimaryColumns(): ColumnMetadata[];
  getPrimaryColumn(): ColumnMetadata;
  getDeletedAtColumn(): ColumnMetadata | null;
  getVersionColumn(): ColumnMetadata | null;
  getCreatedAtColumn(): ColumnMetadata | null;
  getUpdatedAtColumn(): ColumnMetadata | null;
  resolveRelation(relName: string): any;
  toSchema(options?: { includeHidden?: boolean }): ObjectSchema<any>;
  describe(): Record<string, any>;
}

export interface DefineEntityConfig<
  TCols extends Record<string, ColumnBuilder<any, any, any, any>>,
  TRels extends Record<string, RelationBuilder<any, any>> = Record<string, never>,
> {
  name: string;
  table?: string;
  schema?: string;
  columns: TCols;
  relations?: ((r: RelationHelpers) => TRels) | TRels;
  indexes?: (() => IndexDefinition[]) | IndexDefinition[];
  namingStrategy?: 'snake_case' | 'asis';
}

export type EntityTarget<T = any> =
  | EntityMetadata<any, any>
  | (new (...args: any[]) => T);

export declare function defineEntity<
  TCols extends Record<string, ColumnBuilder<any, any, any, any>>,
  TRels extends Record<string, RelationBuilder<any, any>> = Record<string, never>,
>(config: DefineEntityConfig<TCols, TRels>): EntityMetadata<TCols, TRels>;

export declare function resolveEntityMetadata(entityOrClass: EntityTarget, namingStrategy?: 'snake_case' | 'asis'): EntityMetadata;
export declare function getRepositoryToken<T = any>(entity: EntityTarget<T>, dataSourceName?: string): symbol;
export declare function entityToSchema(entityMeta: EntityMetadata, options?: { includeHidden?: boolean }): ObjectSchema<any>;
export declare function isColumnBuilder(value: unknown): value is ColumnBuilder<any, any, any, any>;
export declare function isRelationBuilder(value: unknown): value is RelationBuilder;
export declare function isEntityTarget(value: unknown): boolean;
export declare function serializeColumnValue(colDef: Partial<ColumnMetadata> & { kind: string }, value: unknown, dialect: Pick<SqlDialect, 'name'>): unknown;
export declare function hydrateColumnValue(colDef: Partial<ColumnMetadata> & { kind: string }, rawValue: unknown, opts?: { skipJsonParse?: boolean }): unknown;
export declare function hydrateEntityRow(
  meta: EntityMetadata,
  row: Record<string, unknown>,
  prefix?: string,
  opts?: { allowAllNull?: boolean; skipJsonParse?: boolean; decodedJsonFields?: Set<string> | null }
): any;

// ============================================================================
// TypeORM-style Entity, Column, Relation & Index Decorators
// ============================================================================

export interface EntityDecoratorOptions {
  name?: string;
  table?: string;
  schema?: string;
  namingStrategy?: 'snake_case' | 'asis';
}

export interface ColumnDecoratorOptions {
  type?: string;
  kind?: string;
  name?: string;
  columnName?: string;
  length?: number;
  precision?: number;
  scale?: number;
  nullable?: boolean;
  unique?: boolean;
  primary?: boolean;
  primaryKey?: boolean;
  autoIncrement?: boolean;
  generated?: 'uuid' | 'uuidv4' | 'uuidv7' | 'increment' | 'now' | null;
  default?: unknown;
  defaultValue?: unknown;
  select?: boolean;
  enum?: readonly string[];
  enumValues?: readonly string[];
  comment?: string;
  nativeType?: string;
}

export interface JoinColumnOptions {
  name?: string;
  foreignKey?: string;
  referencedColumnName?: string;
}

export interface JoinTableOptions {
  name?: string;
  schema?: string;
  joinColumn?: string;
  inverseJoinColumn?: string;
}

export declare function Entity(nameOrOptions?: string | EntityDecoratorOptions): ClassDecorator;
export declare function Entity(target: Function): void;

export declare function PrimaryGeneratedColumn(
  strategyOrOptions?: 'increment' | 'uuid' | 'uuidv4' | 'uuidv7' | (ColumnDecoratorOptions & { strategy?: 'increment' | 'uuid' | 'uuidv4' | 'uuidv7' }),
  extraOptions?: ColumnDecoratorOptions,
): PropertyDecorator;
export declare function PrimaryGeneratedColumn(target: object, propertyKey: string | symbol): void;

export declare function PrimaryColumn(
  typeOrOptions?: string | ColumnDecoratorOptions,
  extraOptions?: ColumnDecoratorOptions,
): PropertyDecorator;
export declare function PrimaryColumn(target: object, propertyKey: string | symbol): void;

export declare function Column(
  typeOrOptions?: string | ColumnDecoratorOptions | ColumnBuilder<any, any, any, any>,
  extraOptions?: ColumnDecoratorOptions,
): PropertyDecorator;
export declare function Column(target: object, propertyKey: string | symbol): void;

export declare function CreateDateColumn(options?: ColumnDecoratorOptions): PropertyDecorator;
export declare function CreateDateColumn(target: object, propertyKey: string | symbol): void;

export declare function UpdateDateColumn(options?: ColumnDecoratorOptions): PropertyDecorator;
export declare function UpdateDateColumn(target: object, propertyKey: string | symbol): void;

export declare function DeleteDateColumn(options?: ColumnDecoratorOptions): PropertyDecorator;
export declare function DeleteDateColumn(target: object, propertyKey: string | symbol): void;

export declare function VersionColumn(options?: ColumnDecoratorOptions): PropertyDecorator;
export declare function VersionColumn(target: object, propertyKey: string | symbol): void;

export declare function Index(
  nameOrColumnsOrOptions?: string | string[] | { name?: string; unique?: boolean; where?: string | SqlFragment | null },
  columnsOrOptions?: string[] | { name?: string; unique?: boolean; where?: string | SqlFragment | null },
  extraOptions?: { unique?: boolean; where?: string | SqlFragment | null },
): ClassDecorator & PropertyDecorator;
export declare function Index(target: object, propertyKey: string | symbol): void;

export declare function Unique(
  nameOrColumns?: string | string[],
  columns?: string[],
): ClassDecorator & PropertyDecorator;
export declare function Unique(target: object, propertyKey: string | symbol): void;

export declare function ManyToOne<TTarget = any>(
  targetFn: (() => TTarget) | TTarget,
  inverseSideOrOptions?: string | ((obj: any) => any) | RelationOptions,
  extraOptions?: RelationOptions,
): PropertyDecorator;

export declare function OneToMany<TTarget = any>(
  targetFn: (() => TTarget) | TTarget,
  inverseSideOrOptions?: string | ((obj: any) => any) | RelationOptions,
  extraOptions?: RelationOptions,
): PropertyDecorator;

export declare function OneToOne<TTarget = any>(
  targetFn: (() => TTarget) | TTarget,
  inverseSideOrOptions?: string | ((obj: any) => any) | RelationOptions,
  extraOptions?: RelationOptions,
): PropertyDecorator;

export declare function ManyToMany<TTarget = any>(
  targetFn: (() => TTarget) | TTarget,
  inverseSideOrOptions?: string | ((obj: any) => any) | RelationOptions,
  extraOptions?: RelationOptions,
): PropertyDecorator;

export declare function JoinColumn(nameOrOptions?: string | JoinColumnOptions): PropertyDecorator;
export declare function JoinColumn(target: object, propertyKey: string | symbol): void;

export declare function JoinTable(nameOrOptions?: string | JoinTableOptions): PropertyDecorator;
export declare function JoinTable(target: object, propertyKey: string | symbol): void;

// ============================================================================
// SQL Tagged Template & Filter Operators
// ============================================================================

export declare class SqlFragment {
  readonly segments: ReadonlyArray<{ type: 'raw'; text: string } | { type: 'param'; value: unknown } | { type: 'ident'; parts: string[] }>;
  compile(dialect: SqlDialect, startIndex?: number): { text: string; params: unknown[]; nextIndex: number };
}

export interface SqlTag {
  (strings: TemplateStringsArray, ...values: unknown[]): SqlFragment;
  ident(...parts: string[]): SqlFragment;
  raw(text: string): SqlFragment;
  join(items: readonly unknown[], separator?: string | SqlFragment): SqlFragment;
  readonly empty: SqlFragment;
}

export declare const sql: SqlTag;
export declare function isSqlFragment(value: unknown): value is SqlFragment;
export declare function compileSql(fragment: SqlFragment, dialect: SqlDialect, startIndex?: number): { text: string; params: unknown[]; nextIndex: number };

export interface FilterOperator<T = unknown> {
  readonly op: string;
  readonly value: T;
}

export interface LogicalOperator {
  readonly logic: 'OR' | 'AND';
  readonly conditions: WhereCondition<any>[];
}

export type WhereValue<T> = T | FilterOperator<any>;

export type WhereCondition<T = Record<string, any>> =
  | { [K in keyof T]?: WhereValue<T[K]> }
  | Record<string, any>
  | Array<WhereCondition<T>>
  | LogicalOperator
  | SqlFragment;

export declare function eq<T>(value: T): FilterOperator<T>;
export declare function ne<T>(value: T): FilterOperator<T>;
export declare function gt<T>(value: T): FilterOperator<T>;
export declare function gte<T>(value: T): FilterOperator<T>;
export declare function lt<T>(value: T): FilterOperator<T>;
export declare function lte<T>(value: T): FilterOperator<T>;
export declare function inList<T>(values: readonly T[]): FilterOperator<T[]>;
export declare function notIn<T>(values: readonly T[]): FilterOperator<T[]>;
export declare function like(pattern: string): FilterOperator<string>;
export declare function ilike(pattern: string): FilterOperator<string>;
export declare function between<T>(from: T, to: T): FilterOperator<[T, T]>;
export declare function isNull(): FilterOperator<null>;
export declare function isNotNull(): FilterOperator<null>;
export declare function not<T>(expr: WhereValue<T>): FilterOperator<WhereValue<T>>;
export declare function or<T = Record<string, any>>(...conditions: Array<WhereCondition<T> | Array<WhereCondition<T>>>): LogicalOperator;
export declare function and<T = Record<string, any>>(...conditions: Array<WhereCondition<T> | Array<WhereCondition<T>>>): LogicalOperator;
export declare function isFilterOperator(value: unknown): value is FilterOperator;
export declare function isLogicalOperator(value: unknown): value is LogicalOperator;
export declare function compileWhere(
  where: WhereCondition<any>,
  entityMeta: EntityMetadata,
  dialect: SqlDialect,
  options?: { alias?: string | null; startIndex?: number; rejectUndefined?: boolean }
): { sql: string; params: unknown[]; nextIndex: number };

// ============================================================================
// Scopes, Subscribers, QueryBuilder, Repository, EntityManager, DataSource
// ============================================================================

export interface QueryScope {
  appliesTo?: (entity: EntityMetadata) => boolean;
  where?: (entity: EntityMetadata) => WhereCondition<any> | null | undefined;
  beforeInsert?: (row: Record<string, any>, entity: EntityMetadata) => Record<string, any>;
  beforeUpdate?: (row: Record<string, any>, entity: EntityMetadata) => Record<string, any>;
  failClosed?: boolean | 'strict';
}

export declare const SOFT_DELETE_SCOPE: QueryScope;
export declare function isScopeDisabled(scopeName: string, options?: ScopeOptions): boolean;

export interface SubscriberEvent<T = Record<string, any>> {
  entity: T;
  metadata: EntityMetadata;
  entityMeta: EntityMetadata;
  manager: EntityManager;
  dataSource: DataSource;
  criteria?: unknown;
}

export interface EntitySubscriber<T = Record<string, any>> {
  listenTo?: () => EntityTarget<T> | EntityTarget<any>[] | string | string[];
  beforeInsert?: (event: SubscriberEvent<T>) => Promise<void> | void;
  afterInsert?: (event: SubscriberEvent<T>) => Promise<void> | void;
  beforeUpdate?: (event: SubscriberEvent<T>) => Promise<void> | void;
  afterUpdate?: (event: SubscriberEvent<T>) => Promise<void> | void;
  beforeRemove?: (event: SubscriberEvent<T>) => Promise<void> | void;
  afterRemove?: (event: SubscriberEvent<T>) => Promise<void> | void;
  beforeSoftRemove?: (event: SubscriberEvent<T>) => Promise<void> | void;
  afterSoftRemove?: (event: SubscriberEvent<T>) => Promise<void> | void;
  afterLoad?: (event: SubscriberEvent<T>) => Promise<void> | void;
}

export type RelationLoadSpec = Record<string, boolean | Record<string, any>> | string[];

export interface ScopeOptions {
  withDeleted?: boolean;
  unscoped?: boolean | string[];
  withoutScopes?: boolean | string[];
}

export interface MutationOptions extends ScopeOptions {
  allowEmptyCriteria?: boolean;
}

export interface FindOptions<T = Record<string, any>> extends ScopeOptions {
  where?: WhereCondition<T>;
  select?: Array<keyof T | string> | Record<string, boolean>;
  addSelect?: Array<keyof T | string>;
  relations?: RelationLoadSpec;
  order?: Partial<Record<keyof T | string, 'ASC' | 'DESC' | 'asc' | 'desc'>>;
  skip?: number;
  offset?: number;
  take?: number;
  limit?: number;
}

export interface WhereExpressionBuilder<T = Record<string, any>> {
  where(condition: string | WhereCondition<T> | SqlFragment | Brackets | ((qb: WhereExpressionBuilder<T>) => void), params?: Record<string, unknown>): this;
  andWhere(condition: string | WhereCondition<T> | SqlFragment | Brackets | ((qb: WhereExpressionBuilder<T>) => void), params?: Record<string, unknown>): this;
  orWhere(condition: string | WhereCondition<T> | SqlFragment | Brackets | ((qb: WhereExpressionBuilder<T>) => void), params?: Record<string, unknown>): this;
  setParameter(key: string, value: unknown): this;
  setParameters(params: Record<string, unknown>): this;
}

export declare class Brackets {
  readonly whereFactory: (qb: WhereExpressionBuilder<any>) => void;
  constructor(whereFactory: (qb: WhereExpressionBuilder<any>) => void);
}

export declare function isBrackets(value: unknown): value is Brackets;

export declare class QueryBuilder<T = Record<string, any>> {
  constructor(manager: EntityManager, entityMeta: EntityMetadata, alias?: string);
  select(fields: string | SqlFragment | Array<string | SqlFragment>): this;
  addSelect(fields: string | SqlFragment | Array<string | SqlFragment>): this;
  selectRaw(exprs: string | SqlFragment | Array<string | SqlFragment>): this;
  addSelectRaw(exprs: string | SqlFragment | Array<string | SqlFragment>): this;
  leftJoin(relationPath: string, alias: string, condition?: string | SqlFragment | null, params?: Record<string, unknown>): this;
  innerJoin(relationPath: string, alias: string, condition?: string | SqlFragment | null, params?: Record<string, unknown>): this;
  leftJoinAndSelect(relationPath: string, alias: string, condition?: string | SqlFragment | null, params?: Record<string, unknown>): this;
  innerJoinAndSelect(relationPath: string, alias: string, condition?: string | SqlFragment | null, params?: Record<string, unknown>): this;
  where(condition: string | WhereCondition<T> | SqlFragment | Brackets | ((qb: WhereExpressionBuilder<T>) => void), params?: Record<string, unknown>): this;
  andWhere(condition: string | WhereCondition<T> | SqlFragment | Brackets | ((qb: WhereExpressionBuilder<T>) => void), params?: Record<string, unknown>): this;
  orWhere(condition: string | WhereCondition<T> | SqlFragment | Brackets | ((qb: WhereExpressionBuilder<T>) => void), params?: Record<string, unknown>): this;
  orderBy(field: string | SqlFragment, direction?: 'ASC' | 'DESC' | 'asc' | 'desc'): this;
  addOrderBy(field: string | SqlFragment, direction?: 'ASC' | 'DESC' | 'asc' | 'desc'): this;
  groupBy(field: string | SqlFragment): this;
  addGroupBy(field: string | SqlFragment): this;
  having(condition: string | SqlFragment, params?: Record<string, unknown>): this;
  skip(n: number): this;
  offset(n: number): this;
  take(n: number): this;
  limit(n: number): this;
  /** Row lock: 'pessimistic_write' => FOR UPDATE, 'pessimistic_read' => FOR SHARE (MySQL/Postgres; SQLite ignores). */
  setLock(mode: 'pessimistic_write' | 'pessimistic_read' | null, opts?: { onLocked?: 'skip_locked' | 'nowait' }): this;
  withDeleted(): this;
  unscoped(scopes?: boolean | string[]): this;
  setParameter(key: string, value: unknown): this;
  setParameters(params: Record<string, unknown>): this;
  getSqlAndParameters(): { sql: string; params: unknown[] };
  getRawMany<TRow = Record<string, unknown>>(): Promise<TRow[]>;
  getRawOne<TRow = Record<string, unknown>>(): Promise<TRow | null>;
  getMany(): Promise<T[]>;
  getOne(): Promise<T | null>;
  getCount(): Promise<number>;
  getManyAndCount(): Promise<[T[], number]>;
  /** Start an UPDATE (requires a WHERE). Only on builders from `repo.createQueryBuilder()`. */
  update(values?: Partial<T>): WriteQueryBuilder<T>;
  /** Start a DELETE (requires a WHERE). Only on builders from `repo.createQueryBuilder()`. */
  delete(): WriteQueryBuilder<T>;
  /** Start an INSERT. Only on builders from `repo.createQueryBuilder()`. */
  insert(rows?: Partial<T> | Array<Partial<T>>): WriteQueryBuilder<T>;
}

/**
 * Write side of the QueryBuilder. UPDATE/DELETE resolve matching primary keys with the builder's
 * SELECT machinery (aliases, `:named` params, scopes, soft-delete) and run through the repository
 * in a transaction, so hooks, version and timestamp columns behave like `repo.update()` / `repo.delete()`.
 */
export declare class WriteQueryBuilder<T = Record<string, any>> {
  set(values: Partial<T>): this;
  values(rows: Partial<T> | Array<Partial<T>>): this;
  where(condition: string | WhereCondition<T> | SqlFragment | Brackets | ((qb: WhereExpressionBuilder<T>) => void), params?: Record<string, unknown>): this;
  andWhere(condition: string | WhereCondition<T> | SqlFragment | Brackets | ((qb: WhereExpressionBuilder<T>) => void), params?: Record<string, unknown>): this;
  orWhere(condition: string | WhereCondition<T> | SqlFragment | Brackets | ((qb: WhereExpressionBuilder<T>) => void), params?: Record<string, unknown>): this;
  setParameter(key: string, value: unknown): this;
  setParameters(params: Record<string, unknown>): this;
  withDeleted(): this;
  unscoped(scopes?: boolean | string[]): this;
  execute(): Promise<{ affected: number; identifiers?: Array<Record<string, unknown>>; entities?: T[] }>;
}

export declare class Repository<T = Record<string, any>> {
  readonly manager: EntityManager;
  readonly dataSource: DataSource;
  readonly metadata: EntityMetadata;
  readonly dialect: SqlDialect;
  create(partial?: Partial<T>): T;
  createQueryBuilder(alias?: string): QueryBuilder<T>;
  find(options?: FindOptions<T>): Promise<T[]>;
  findOne(options?: FindOptions<T>): Promise<T | null>;
  findOneBy(where: WhereCondition<T>, options?: Omit<FindOptions<T>, 'where'>): Promise<T | null>;
  findOneOrFail(options?: FindOptions<T>): Promise<T>;
  findAndCount(options?: FindOptions<T>): Promise<[T[], number]>;
  count(options?: Pick<FindOptions<T>, 'where' | 'withDeleted' | 'unscoped' | 'withoutScopes'>): Promise<number>;
  exists(options?: Pick<FindOptions<T>, 'where' | 'withDeleted' | 'unscoped' | 'withoutScopes'>): Promise<boolean>;
  save(entity: Partial<T>, options?: ScopeOptions): Promise<T>;
  save(entities: Array<Partial<T>>, options?: ScopeOptions): Promise<T[]>;
  insert(entity: Partial<T>, options?: ScopeOptions): Promise<T>;
  insert(entities: Array<Partial<T>>, options?: ScopeOptions): Promise<T[]>;
  update(criteria: string | number | bigint | Array<string | number | bigint> | WhereCondition<T>, partial: Partial<T>, options?: MutationOptions): Promise<{ affected: number }>;
  upsert(entity: Partial<T>, conflictPathsOrOpts: string[] | { conflictPaths: string[] }, options?: ScopeOptions): Promise<T | null>;
  upsert(entities: Array<Partial<T>>, conflictPathsOrOpts: string[] | { conflictPaths: string[] }, options?: ScopeOptions): Promise<Array<T | null>>;
  delete(criteria: string | number | bigint | Array<string | number | bigint> | WhereCondition<T>, options?: MutationOptions): Promise<{ affected: number }>;
  softDelete(criteria: string | number | bigint | Array<string | number | bigint> | WhereCondition<T>, options?: MutationOptions): Promise<{ affected: number }>;
  restore(criteria: string | number | bigint | Array<string | number | bigint> | WhereCondition<T>, options?: MutationOptions): Promise<{ affected: number }>;
}

export declare class EntityManager {
  readonly dataSource: DataSource;
  readonly dialect: SqlDialect;
  getRepository<TEntity extends EntityTarget>(entity: TEntity): Repository<InferEntity<TEntity>>;
  query<TRow = Record<string, unknown>>(sqlOrFragment: string | SqlFragment, params?: unknown[], opts?: QueryOptions): Promise<QueryResult<TRow>>;
  execute(sqlOrFragment: string | SqlFragment, params?: unknown[], opts?: QueryOptions): Promise<ExecuteResult>;
  transaction<R>(fn: (manager: EntityManager) => Promise<R>, opts?: TransactionOptions): Promise<R>;
  create<TEntity extends EntityTarget>(entity: TEntity, partial?: Partial<InferEntity<TEntity>>): InferEntity<TEntity>;
  find<TEntity extends EntityTarget>(entity: TEntity, options?: FindOptions<InferEntity<TEntity>>): Promise<Array<InferEntity<TEntity>>>;
  findOne<TEntity extends EntityTarget>(entity: TEntity, options?: FindOptions<InferEntity<TEntity>>): Promise<InferEntity<TEntity> | null>;
  findOneBy<TEntity extends EntityTarget>(entity: TEntity, where: WhereCondition<InferEntity<TEntity>>, options?: Omit<FindOptions<InferEntity<TEntity>>, 'where'>): Promise<InferEntity<TEntity> | null>;
  findOneOrFail<TEntity extends EntityTarget>(entity: TEntity, options?: FindOptions<InferEntity<TEntity>>): Promise<InferEntity<TEntity>>;
  findAndCount<TEntity extends EntityTarget>(entity: TEntity, options?: FindOptions<InferEntity<TEntity>>): Promise<[Array<InferEntity<TEntity>>, number]>;
  count<TEntity extends EntityTarget>(entity: TEntity, options?: FindOptions<InferEntity<TEntity>>): Promise<number>;
  exists<TEntity extends EntityTarget>(entity: TEntity, options?: FindOptions<InferEntity<TEntity>>): Promise<boolean>;
  save<TEntity extends EntityTarget>(entity: TEntity, data: Partial<InferEntity<TEntity>>, options?: ScopeOptions): Promise<InferEntity<TEntity>>;
  save<TEntity extends EntityTarget>(entity: TEntity, data: Array<Partial<InferEntity<TEntity>>>, options?: ScopeOptions): Promise<Array<InferEntity<TEntity>>>;
  insert<TEntity extends EntityTarget>(entity: TEntity, data: Partial<InferEntity<TEntity>>, options?: ScopeOptions): Promise<InferEntity<TEntity>>;
  insert<TEntity extends EntityTarget>(entity: TEntity, data: Array<Partial<InferEntity<TEntity>>>, options?: ScopeOptions): Promise<Array<InferEntity<TEntity>>>;
  update<TEntity extends EntityTarget>(entity: TEntity, criteria: any, partial: Partial<InferEntity<TEntity>>, options?: MutationOptions): Promise<{ affected: number }>;
  upsert<TEntity extends EntityTarget>(entity: TEntity, data: any, conflictPathsOrOpts: string[] | { conflictPaths: string[] }, options?: ScopeOptions): Promise<any>;
  delete<TEntity extends EntityTarget>(entity: TEntity, criteria: any, options?: MutationOptions): Promise<{ affected: number }>;
  softDelete<TEntity extends EntityTarget>(entity: TEntity, criteria: any, options?: MutationOptions): Promise<{ affected: number }>;
  restore<TEntity extends EntityTarget>(entity: TEntity, criteria: any, options?: MutationOptions): Promise<{ affected: number }>;
  createQueryBuilder<TEntity extends EntityTarget>(entity: TEntity, alias?: string): QueryBuilder<InferEntity<TEntity>>;
  [Symbol.asyncDispose](): Promise<void>;
  [Symbol.dispose](): void;
}

export declare class TransactionHandle {
  readonly manager: EntityManager;
  readonly isActive: boolean;
  readonly status: 'active' | 'committing' | 'committed' | 'rolled_back';
  getRepository<TEntity extends EntityTarget>(entity: TEntity): Repository<InferEntity<TEntity>>;
  query<TRow = Record<string, unknown>>(sqlOrFragment: string | SqlFragment, params?: unknown[], opts?: QueryOptions): Promise<QueryResult<TRow>>;
  execute(sqlOrFragment: string | SqlFragment, params?: unknown[], opts?: QueryOptions): Promise<ExecuteResult>;
  transaction<R>(fn: (manager: EntityManager) => Promise<R>): Promise<R>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
  [Symbol.dispose](): void;
}

export interface DataSourceOptions {
  type: 'sqlite' | 'postgres' | 'mysql' | 'custom';
  name?: string;
  driver?: DatabaseDriver;
  dialect?: SqlDialect;
  database?: string;
  filename?: string;
  url?: string;
  host?: string;
  port?: number;
  socketPath?: string;
  user?: string;
  username?: string;
  password?: string;
  ssl?: boolean | Record<string, unknown>;
  connectTimeoutMs?: number;
  acquireTimeoutMs?: number;
  cancelGraceMs?: number;
  allowPublicKeyRetrieval?: boolean;
  applicationName?: string;
  typeParsers?: Record<number, (raw: Buffer, formatCode: number) => any>;
  onNotice?: (notice: PostgresError) => void;
  onNotification?: (notification: { processId: number; channel: string; payload: string }) => void;
  charset?: string | number;
  timezone?: string;
  keepAlive?: boolean;
  pool?: Record<string, unknown>;
  wal?: boolean;
  foreignKeys?: boolean;
  busyTimeoutMs?: number;
  maxCachedStatements?: number;
  maxPreparedStatements?: number;
  entities?: EntityTarget[];
  subscribers?: EntitySubscriber[];
  scopes?: Record<string, QueryScope>;
  migrations?: MigrationDefinition[];
  synchronize?: boolean;
  allowUnsafeProductionSync?: boolean;
  namingStrategy?: 'snake_case' | 'asis';
  logging?: boolean | ((event: OrmQueryEvent) => void);
}

export declare class DataSource {
  readonly options: DataSourceOptions;
  readonly name: string;
  readonly type: 'sqlite' | 'postgres' | 'mysql' | 'custom';
  readonly namingStrategy: 'snake_case' | 'asis';
  logging: boolean | ((event: OrmQueryEvent) => void);
  readonly driver: DatabaseDriver;
  readonly dialect: SqlDialect;
  readonly manager: EntityManager;
  readonly scopes: Map<string, QueryScope>;
  readonly subscribers: EntitySubscriber[];
  readonly migrations: MigrationDefinition[];
  readonly isInitialized: boolean;
  readonly isInTransaction: boolean;
  readonly entities: EntityMetadata[];
  constructor(options: DataSourceOptions);
  registerEntity(entityOrClass: EntityTarget): EntityMetadata;
  getEntityMetadata(entityOrName: EntityTarget | string): EntityMetadata;
  initialize(): Promise<this>;
  connect(): Promise<this>;
  destroy(): Promise<void>;
  close(): Promise<void>;
  getRepository<TEntity extends EntityTarget>(entity: TEntity): Repository<InferEntity<TEntity>>;
  query<TRow = Record<string, unknown>>(sqlOrFragment: string | SqlFragment, params?: unknown[], opts?: QueryOptions): Promise<QueryResult<TRow>>;
  execute(sqlOrFragment: string | SqlFragment, params?: unknown[], opts?: QueryOptions): Promise<ExecuteResult>;
  transaction<R>(fn: (manager: EntityManager) => Promise<R>, opts?: TransactionOptions): Promise<R>;
  beginTransaction(opts?: Omit<TransactionOptions, 'retry'>): Promise<TransactionHandle>;
  synchronize(opts?: { dropUnusedColumns?: boolean }): Promise<{ executedStatements: number; diff: SchemaDiff }>;
  runMigrations(opts?: { migrations?: MigrationDefinition[]; to?: string; skipChecksumValidation?: boolean }): Promise<{ applied: Array<{ name: string; checksum: string; executionMs: number }> }>;
  revertLastMigration(opts?: { migrations?: MigrationDefinition[]; steps?: number }): Promise<{ reverted: Array<{ name: string; executionMs: number }> }>;
  getMigrationStatus(opts?: { migrations?: MigrationDefinition[] }): Promise<{ applied: Array<{ id: number; name: string; checksum: string; appliedAt: string; executionMs: number }>; pending: Array<{ name: string; checksum: string }> }>;
  runSeeders(seeders: SeederInput[], opts?: RunSeedersOptions): Promise<{ executed: string[]; skipped: string[] }>;
  ping(): Promise<boolean>;
  addSubscriber(subscriber: EntitySubscriber): this;
  removeSubscriber(subscriber: EntitySubscriber): this;
  registerScope(name: string, scope: QueryScope): this;
  getEntityGraph(): { dataSource: string; dialect: string; entities: Array<Record<string, any>> };
  [Symbol.asyncDispose](): Promise<void>;
  [Symbol.dispose](): void;
}

/**
 * Creates a DataSource connecting SQLite, PostgreSQL, or MySQL with zero external dependencies.
 * @example
 * ```ts
 * const ds = createDataSource({
 *   type: 'sqlite',
 *   database: './data/app.sqlite',
 *   entities: [TaskEntity],
 *   synchronize: process.env.NODE_ENV !== 'production',
 * });
 * await ds.initialize();
 * ```
 */
export declare function createDataSource(options: DataSourceOptions): DataSource;

// ============================================================================
// Dialects, Drivers & Adapters
// ============================================================================

export declare class SqliteDialect implements SqlDialect {
  readonly name: 'sqlite';
  readonly supportsReturning: true;
  readonly supportsTransactionalDdl: true;
  quoteIdent(name: string): string;
  placeholder(index1Based: number): string;
  mapColumnType(colDef: any): string;
  autoIncrementClause(colDef: any): string;
  upsertClause(conflictCols: string[], updateCols: string[]): string;
  lockClause(mode: 'pessimistic_write' | 'pessimistic_read', onLocked?: 'skip_locked' | 'nowait'): string;
  limitOffset(limit?: number | null, offset?: number | null): string;
  nowExpression(): string;
  currentSchemaIntrospectionSql(): string;
}
export declare function createSqliteDialect(): SqliteDialect;

export declare class PostgresDialect implements SqlDialect {
  readonly name: 'postgres';
  readonly supportsReturning: true;
  readonly supportsTransactionalDdl: true;
  quoteIdent(name: string): string;
  placeholder(index1Based: number): string;
  mapColumnType(colDef: any): string;
  autoIncrementClause(colDef: any): string;
  upsertClause(conflictCols: string[], updateCols: string[]): string;
  lockClause(mode: 'pessimistic_write' | 'pessimistic_read', onLocked?: 'skip_locked' | 'nowait'): string;
  limitOffset(limit?: number | null, offset?: number | null): string;
  nowExpression(): string;
  currentSchemaIntrospectionSql(): string;
}
export declare function createPostgresDialect(): PostgresDialect;

export declare class MysqlDialect implements SqlDialect {
  readonly name: 'mysql';
  readonly supportsReturning: false;
  readonly supportsTransactionalDdl: false;
  quoteIdent(name: string): string;
  placeholder(index1Based: number): string;
  mapColumnType(colDef: any): string;
  autoIncrementClause(colDef: any): string;
  upsertClause(conflictCols: string[], updateCols: string[], guardSql?: string | null): string;
  lockClause(mode: 'pessimistic_write' | 'pessimistic_read', onLocked?: 'skip_locked' | 'nowait'): string;
  limitOffset(limit?: number | null, offset?: number | null): string;
  nowExpression(): string;
  currentSchemaIntrospectionSql(): string;
}
export declare function createMysqlDialect(): MysqlDialect;

export interface SqliteDriverOptions {
  database?: string;
  filename?: string;
  wal?: boolean;
  foreignKeys?: boolean;
  busyTimeoutMs?: number;
  maxCachedStatements?: number;
  maxPreparedStatements?: number;
  acquireTimeoutMs?: number;
}

export interface DriverPoolStats {
  total: number;
  idle: number;
  active: number;
  waiting: number;
}

export interface PostgresDriverOptions {
  url?: string;
  host?: string;
  port?: number;
  socketPath?: string;
  database?: string;
  user?: string;
  username?: string;
  password?: string;
  ssl?: boolean | Record<string, unknown>;
  applicationName?: string;
  typeParsers?: Record<number, (raw: Buffer, formatCode: number) => any>;
  onNotice?: (notice: PostgresError) => void;
  onNotification?: (notification: { processId: number; channel: string; payload: string }) => void;
  min?: number;
  max?: number;
  idleTimeoutMs?: number;
  acquireTimeoutMs?: number;
  connectTimeoutMs?: number;
  cancelGraceMs?: number;
  keepAlive?: boolean;
  [key: string]: unknown;
}

export interface MysqlDriverOptions {
  url?: string;
  host?: string;
  port?: number;
  socketPath?: string;
  database?: string;
  user?: string;
  username?: string;
  password?: string;
  ssl?: boolean | Record<string, unknown>;
  allowPublicKeyRetrieval?: boolean;
  charset?: string | number;
  timezone?: string;
  min?: number;
  max?: number;
  idleTimeoutMs?: number;
  acquireTimeoutMs?: number;
  connectTimeoutMs?: number;
  keepAlive?: boolean;
  maxCachedStatements?: number;
  maxPreparedStatements?: number;
  [key: string]: unknown;
}

export declare class SqliteDriver implements DatabaseDriver {
  readonly dialect: SqliteDialect;
  readonly isConnected: boolean;
  readonly statementCacheSize: number;
  constructor(options?: SqliteDriverOptions);
  connect(): Promise<void>;
  close(): Promise<void>;
  clearStatementCache(): void;
  query<TRow = Record<string, unknown>>(sql: string, params?: unknown[], opts?: QueryOptions): Promise<QueryResult<TRow>>;
  execute(sql: string, params?: unknown[], opts?: QueryOptions): Promise<ExecuteResult>;
  acquireConnection(opts?: AcquireConnectionOptions): Promise<DriverConnection>;
  releaseConnection(conn: DriverConnection): void | Promise<void>;
  ping(): Promise<boolean>;
  [Symbol.asyncDispose](): Promise<void>;
  [Symbol.dispose](): void;
}
export declare function createSqliteDriver(options?: SqliteDriverOptions): SqliteDriver;

export declare class PostgresDriver implements DatabaseDriver {
  readonly dialect: PostgresDialect;
  readonly isConnected: boolean;
  readonly poolStats: DriverPoolStats;
  constructor(options?: string | PostgresDriverOptions);
  connect(): Promise<void>;
  close(): Promise<void>;
  query<TRow = Record<string, unknown>>(sql: string, params?: unknown[], opts?: QueryOptions): Promise<QueryResult<TRow>>;
  execute(sql: string, params?: unknown[], opts?: QueryOptions): Promise<ExecuteResult>;
  acquireConnection(opts?: AcquireConnectionOptions): Promise<DriverConnection>;
  releaseConnection(conn: DriverConnection): void | Promise<void>;
  ping(): Promise<boolean>;
  [Symbol.asyncDispose](): Promise<void>;
}
export declare function createPostgresDriver(options?: string | PostgresDriverOptions): PostgresDriver;

export declare class MysqlDriver implements DatabaseDriver {
  readonly dialect: MysqlDialect;
  readonly isConnected: boolean;
  readonly statementCacheSize: number;
  readonly poolStats: DriverPoolStats;
  constructor(options?: string | MysqlDriverOptions);
  connect(): Promise<void>;
  close(): Promise<void>;
  clearStatementCache(): void;
  query<TRow = Record<string, unknown>>(sql: string, params?: unknown[], opts?: QueryOptions): Promise<QueryResult<TRow>>;
  execute(sql: string, params?: unknown[], opts?: QueryOptions): Promise<ExecuteResult>;
  acquireConnection(opts?: AcquireConnectionOptions): Promise<DriverConnection>;
  releaseConnection(conn: DriverConnection): void | Promise<void>;
  ping(): Promise<boolean>;
  [Symbol.asyncDispose](): Promise<void>;
}
export declare function createMysqlDriver(options?: string | MysqlDriverOptions): MysqlDriver;

export declare function adaptPgPool(pool: any, options?: { dialect?: SqlDialect }): DatabaseDriver;
export declare const createPgPoolDriver: typeof adaptPgPool;
export declare function adaptMysql2Pool(pool: any, options?: { dialect?: SqlDialect }): DatabaseDriver;
export declare const createMysql2Driver: typeof adaptMysql2Pool;

// ============================================================================
// SchemaBuilder, Migrations & Seeders
// ============================================================================

export declare class TableBuilder {
  uuid(name: string): any;
  int(name: string): any;
  bigint(name: string): any;
  float(name: string): any;
  decimal(name: string, precision?: number, scale?: number): any;
  varchar(name: string, length?: number): any;
  text(name: string): any;
  boolean(name: string): any;
  json(name: string): any;
  blob(name: string): any;
  date(name: string): any;
  datetime(name: string): any;
  timestamp(name: string): any;
  enum(name: string, values: readonly string[]): any;
  createdAt(name?: string): any;
  updatedAt(name?: string): any;
  deletedAt(name?: string): any;
  version(name?: string): any;
  column(name: string, colDef: any): any;
  primaryKey(cols: string[]): this;
  foreignKey(column: string, refTable: string, refColumn: string, opts?: { onDelete?: string; onUpdate?: string; refSchema?: string | null; schema?: string | null }): this;
  index(name: string, columns: string[], opts?: { unique?: boolean; where?: string | SqlFragment | null }): this;
  unique(name: string, columns: string[], opts?: { where?: string | SqlFragment | null }): this;
}

export declare class SchemaBuilder {
  readonly dialect: SqlDialect;
  constructor(dialect: SqlDialect);
  createTable(tableName: string, builderOrCols: ((t: TableBuilder) => void) | Record<string, any>, opts?: { ifNotExists?: boolean; schema?: string | null }): this;
  dropTable(tableName: string, opts?: { ifExists?: boolean; schema?: string | null }): this;
  addColumn(tableName: string, colName: string, colDef: any, opts?: { schema?: string | null }): this;
  dropColumn(tableName: string, colName: string, opts?: { schema?: string | null }): this;
  addIndex(tableName: string, indexName: string, columns: string[], opts?: { unique?: boolean; ifNotExists?: boolean; where?: string | SqlFragment | null; schema?: string | null }): this;
  dropIndex(indexName: string, tableName?: string, opts?: { schema?: string | null }): this;
  raw(sqlOrFragment: string | SqlFragment, params?: unknown[]): this;
  toSql(): Array<{ sql: string; params: unknown[] }>;
  execute(executor: { execute(sql: string, params?: unknown[]): Promise<any> }): Promise<number>;
}

export interface SchemaSnapshot {
  version: number;
  dialect: string;
  defaultSchema?: string;
  tables: Record<string, any>;
}

export interface SchemaDiff {
  hasChanges: boolean;
  tablesToCreate: any[];
  tablesToDrop: string[];
  columnsToAdd: Array<{ table: string; tableKey: string; schema: string | null; column: any }>;
  columnsToDrop: Array<{ table: string; tableKey: string; schema: string | null; columnName: string }>;
  columnsToAlter: Array<{
    table: string;
    tableKey: string;
    schema: string | null;
    columnName: string;
    previous: any;
    column: any;
    changes: string[];
  }>;
  indexesToAdd: Array<{ table: string; tableKey: string; schema: string | null; index: any }>;
  indexesToDrop: Array<{ table: string; tableKey: string; schema: string | null; indexName: string }>;
  indexesToAlter: Array<{
    table: string;
    tableKey: string;
    schema: string | null;
    indexName: string;
    previous: any;
    index: any;
  }>;
}

export declare function buildColumnDdl(colDef: any, dialect: SqlDialect, opts?: { compositePk?: boolean; isAlter?: boolean }): string;
export declare function introspectDatabase(driver: DatabaseDriver, opts?: { schemas?: string[] }): Promise<SchemaSnapshot>;
export declare function buildSnapshotFromEntities(entities: EntityTarget[], dialect: SqlDialect, namingStrategy?: 'snake_case' | 'asis'): SchemaSnapshot;
export declare function diffSnapshots(fromSnapshot: SchemaSnapshot, toSnapshot: SchemaSnapshot): SchemaDiff;
export declare function synchronizeSchema(dataSource: DataSource, options?: { dropUnusedColumns?: boolean }): Promise<{ executedStatements: number; diff: SchemaDiff }>;

export interface MigrationContext {
  dataSource: DataSource;
  connection: DriverConnection;
  manager: EntityManager;
  dialect: SqlDialect;
  getRepository<TEntity extends EntityTarget>(entity: TEntity): Repository<InferEntity<TEntity>>;
  query<TRow = Record<string, unknown>>(sqlOrFragment: string | SqlFragment, params?: unknown[], opts?: QueryOptions): Promise<QueryResult<TRow>>;
  execute(sqlOrFragment: string | SqlFragment, params?: unknown[], opts?: QueryOptions): Promise<ExecuteResult>;
  /** Run the schema-builder statements queued so far. `query()` and `execute()` do this automatically; call it before using `manager` or `getRepository()` on a table created earlier in the same migration. */
  flush(): Promise<number | void>;
}

export interface MigrationDefinition {
  name: string;
  checksum?: string;
  up(schema: SchemaBuilder, ctx: MigrationContext): Promise<void> | void;
  down?(schema: SchemaBuilder, ctx: MigrationContext): Promise<void> | void;
}

export declare class MigrationRunner {
  constructor(dataSource: DataSource, migrations?: MigrationDefinition[]);
  status(): Promise<{ applied: Array<{ id: number; name: string; checksum: string; appliedAt: string; executionMs: number }>; pending: Array<{ name: string; checksum: string }> }>;
  up(options?: { to?: string; skipChecksumValidation?: boolean }): Promise<{ applied: Array<{ name: string; checksum: string; executionMs: number }> }>;
  down(options?: { steps?: number }): Promise<{ reverted: Array<{ name: string; executionMs: number }> }>;
}

export declare function computeMigrationChecksum(migration: MigrationDefinition): string;

export interface GenerateMigrationOptions {
  name: string;
  dataSource?: DataSource;
  entities?: EntityTarget[];
  dialect?: SqlDialect;
  namingStrategy?: 'snake_case' | 'asis';
  fromDb?: boolean;
  snapshotPath?: string;
  previousSnapshot?: SchemaSnapshot;
  outputDir?: string;
  writeSnapshot?: boolean;
  format?: 'ts' | 'mjs' | 'js';
  timestamp?: string;
}

export declare function generateMigration(options: GenerateMigrationOptions): Promise<{
  name: string;
  migrationName: string;
  filename: string;
  filePath: string | null;
  code: string;
  hasChanges: boolean;
  diff: SchemaDiff;
  snapshot: SchemaSnapshot;
}>;

export interface SeederContext {
  dataSource: DataSource;
  manager: EntityManager;
  getRepository<TEntity extends EntityTarget>(entity: TEntity): Repository<InferEntity<TEntity>>;
}

export type SeederInput =
  | { name: string; once?: boolean; run(ctx: SeederContext): Promise<void> | void }
  | ((ctx: SeederContext) => Promise<void> | void)
  | (new () => { name?: string; once?: boolean; run(ctx: SeederContext): Promise<void> | void });

export interface RunSeedersOptions {
  only?: string[];
  trackExecuted?: boolean;
  transactional?: boolean;
}

export declare function runSeeders(dataSource: DataSource, seeders: SeederInput[], options?: RunSeedersOptions): Promise<{ executed: string[]; skipped: string[] }>;

// ============================================================================
// Diagnostics, Utilities & Errors
// ============================================================================

export interface OrmQueryEvent {
  sql: string;
  params: unknown[];
  durationMs: number;
  dialect: string;
  rowCount?: number;
  entity?: string;
  operation?: string;
  inTransaction?: boolean;
  error?: unknown;
}

export declare function subscribeOrmQueries(listener: (message: OrmQueryEvent, name: string | symbol) => void): () => void;
export declare function generateUuidV7(): string;
export declare function generateUuidV4(): string;
export declare function toSnakeCase(input: string): string;
export declare function sha256(input: string): string;
export declare function escapeRegExp(value: string): string;
export declare function isError(value: unknown): value is Error;

export declare class OrmError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: Record<string, unknown>;
  constructor(
    message: string,
    options?: { code?: string; status?: number; cause?: unknown; details?: Record<string, unknown> }
  );
}
export declare class EntityNotFoundError extends OrmError {
  readonly entityName: string;
  readonly criteria?: unknown;
  constructor(entityName: string, criteria?: unknown);
}
export declare class OptimisticLockError extends OrmError {
  readonly entityName: string;
  readonly expectedVersion: number;
  readonly actualVersion: number | null;
  constructor(entityName: string, expectedVersion: number, actualVersion?: number | null);
}
export declare class QueryError extends OrmError {
  readonly sql: string;
  readonly params: unknown[];
  constructor(message: string, options?: { sql?: string; params?: unknown[]; cause?: unknown });
}
export declare class MigrationError extends OrmError {
  readonly migrationName: string | null;
  constructor(message: string, options?: { migrationName?: string; cause?: unknown });
}
export declare class TransactionError extends OrmError {
  constructor(message: string, options?: { cause?: unknown });
}
export declare class ScopeError extends OrmError {
  readonly scopeName: string;
  constructor(scopeName: string, message: string, options?: { cause?: unknown });
}
export declare class PostgresError extends Error {
  readonly severity?: string;
  readonly severityNonLocalized?: string;
  readonly code?: string;
  readonly detail?: string;
  readonly hint?: string;
  readonly position?: string;
  readonly internalPosition?: string;
  readonly internalQuery?: string;
  readonly where?: string;
  readonly schema?: string;
  readonly table?: string;
  readonly column?: string;
  readonly dataType?: string;
  readonly constraint?: string;
  readonly file?: string;
  readonly line?: string;
  readonly routine?: string;
  constructor(message: string, fields?: Record<string, string | undefined>);
}
export declare class MysqlError extends Error {
  readonly errno: number;
  readonly code: string;
  readonly sqlState?: string;
  constructor(message: string, info?: { errno?: number; sqlState?: string; code?: string });
}
export declare class ProductionSyncError extends OrmError {
  constructor();
}

/** Per-transaction options (MySQL / PostgreSQL; SQLite ignores isolation/readOnly). */
export interface TransactionOptions {
  isolationLevel?: 'READ UNCOMMITTED' | 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE' | (string & {});
  /** `READ ONLY` transaction access mode. */
  readOnly?: boolean;
  /** SQLite: `BEGIN IMMEDIATE`. */
  immediate?: boolean;
  /** Outermost `dataSource.transaction()` only: retry on MySQL 1213/1205 and Postgres 40P01/40001/55P03 (max 3 retries, jittered). The callback must be safe to re-run. */
  retry?: boolean | number | { retries?: number; baseDelayMs?: number; maxDelayMs?: number };
}
export declare const MAX_TRANSACTION_RETRIES: 3;
export declare function isRetryableTransactionError(err: unknown): boolean;
