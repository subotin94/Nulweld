// @ts-check

// Metadata symbols
export {
  ENTITY_META,
  COLUMNS_META,
  RELATIONS_META,
  INDEXES_META,
  COLUMN_BUILDER_BRAND,
  RELATION_BUILDER_BRAND,
  ENTITY_DEF_BRAND,
  isColumnBuilder,
  isRelationBuilder,
  isEntityTarget,
} from './metadata.js';

// Entity modeling & column/relation builders
export {
  ColumnBuilder,
  EntityMetadata,
  col,
  index,
  oneToOne,
  manyToOne,
  oneToMany,
  manyToMany,
  defineEntity,
  resolveEntityMetadata,
  getRepositoryToken,
  serializeColumnValue,
  hydrateColumnValue,
  hydrateEntityRow,
} from './entity.js';

export { entityToSchema } from './schema-interop.js';

// TypeORM-style Entity, Column, Relation & Index Decorators
export {
  Entity,
  PrimaryGeneratedColumn,
  PrimaryColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  DeleteDateColumn,
  VersionColumn,
  Index,
  Unique,
  ManyToOne,
  OneToMany,
  OneToOne,
  ManyToMany,
  JoinColumn,
  JoinTable,
} from './decorators.js';

// Core Data Mapper & Query Engine
export { DataSource, createDataSource } from './data-source.js';
export { EntityManager, Repository } from './repository.js';
export { QueryBuilder, WriteQueryBuilder, Brackets, isBrackets } from './query-builder.js';
export { TransactionHandle } from './transaction.js';
export { isRetryableTransactionError, MAX_TRANSACTION_RETRIES } from './tx-options.js';

// Auto-parameterized sql tagged template & typed filter operators
export { sql, SqlFragment, isSqlFragment, compileSql } from './sql-tag.js';
export {
  eq,
  ne,
  gt,
  gte,
  lt,
  lte,
  inList,
  notIn,
  like,
  ilike,
  between,
  isNull,
  isNotNull,
  not,
  or,
  and,
  isFilterOperator,
  isLogicalOperator,
} from './operators.js';
export { compileWhere } from './where-compiler.js';

// Automatic Scopes
export { SOFT_DELETE_SCOPE, isScopeDisabled } from './scopes.js';

// Dialects & Drivers (built-in SQLite + PostgreSQL + MySQL + external pool adapters)
export { SqliteDialect, createSqliteDialect } from './dialects/sqlite-dialect.js';
export { PostgresDialect, createPostgresDialect } from './dialects/postgres-dialect.js';
export { MysqlDialect, createMysqlDialect } from './dialects/mysql-dialect.js';
export { SqliteDriver, createSqliteDriver } from './drivers/sqlite-driver.js';
export { PostgresDriver, createPostgresDriver, PostgresError } from './drivers/postgres-driver.js';
export { MysqlDriver, createMysqlDriver, MysqlError } from './drivers/mysql-driver.js';
export {
  adaptPgPool,
  createPgPoolDriver,
  adaptMysql2Pool,
  createMysql2Driver,
} from './drivers/adapters.js';

// Schema Builder, Introspection, Synchronize, Migrations & Seeders
export {
  SchemaBuilder,
  TableBuilder,
  buildColumnDdl,
  introspectDatabase,
  buildSnapshotFromEntities,
  diffSnapshots,
  synchronizeSchema,
} from './schema-builder.js';
export {
  MigrationRunner,
  computeMigrationChecksum,
  generateMigration,
  runSeeders,
} from './migrations.js';

// Diagnostics & Utilities
export { ORM_QUERY_CHANNEL, subscribeOrmQueries } from './diagnostics.js';
export {
  generateUuidV7,
  generateUuidV4,
  toSnakeCase,
  sha256,
  escapeRegExp,
  isError,
} from './utils.js';

// Errors
export {
  OrmError,
  EntityNotFoundError,
  OptimisticLockError,
  QueryError,
  MigrationError,
  TransactionError,
  ScopeError,
  ProductionSyncError,
} from './errors.js';
