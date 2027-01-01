# `@nulweld/orm` (`packages/orm/`) — Agent API Reference

Zero-dependency, standalone TypeORM-inspired Data Mapper ORM for Node.js (`>=24.0.0`, pure ESM).

Import via `@nulweld/orm` or relative path `../orm/index.js`.

## 1. Entity Modeling (`entity.js`, `metadata.js`)

| Export | Signature | Behavior |
|---|---|---|
| `defineEntity` | `defineEntity({ name, table?, schema?, columns, relations?, indexes?, namingStrategy? }) => EntityMetadata` | Zero-compile primary entity definition API. Default column naming maps `camelCase` properties to `snake_case` SQL columns (override via `.columnName()`). |
| TypeORM-style Decorators (`decorators.js`) | `@Entity`, `@PrimaryGeneratedColumn`, `@PrimaryColumn`, `@Column`, `@CreateDateColumn`, `@UpdateDateColumn`, `@DeleteDateColumn`, `@VersionColumn`, `@Index`, `@Unique`, `@ManyToOne`, `@OneToMany`, `@OneToOne`, `@ManyToMany`, `@JoinColumn`, `@JoinTable` | Zero-dep class/property decorators writing directly to shared `Symbol.for('nulweld.*')` metadata (`ENTITY_META`, `COLUMNS_META`, `RELATIONS_META`, `INDEXES_META`). Works identically to `defineEntity(...)` with `DataSource`, `Repository`, `QueryBuilder`, migrations, and inheritance. |
| `col.*` | `uuid()`, `int()`, `bigint()`, `float()`, `decimal(p, s)`, `varchar(len)`, `text()`, `boolean()`, `json()`, `blob()`, `date()`, `datetime()`, `timestamp()`, `enum(values)`, `createdAt()`, `updatedAt()`, `deletedAt()`, `version()` | Immutable fluent column builders. Modifiers: `.primaryKey()`, `.autoIncrement()`, `.generated('uuidv4' \| 'uuidv7' \| 'increment')`, `.nullable()`, `.notNull()`, `.unique()`, `.default(valOrFn)`, `.columnName(sqlName)`, `.select(false)`, `.comment(text)`. |
| `oneToOne`, `manyToOne`, `oneToMany`, `manyToMany` | `(targetFn, opts?) => RelationBuilder` | Explicit relations (zero implicit lazy N+1 promises). Owning `manyToOne`/`oneToOne` auto-synthesizes its FK column (`foreignKey`, defaulting to `${relName}Id`) if not explicitly declared in `columns`. |
| `index` | `index(name, columns, { unique?, where? }?)` | Declares single or composite table indexes. |
| `entity.toSchema()` | `entity.toSchema({ includeHidden? }?) => ObjectSchema` | Converts entity columns into a `@nulweld/schema` `ObjectSchema` supporting `.pick()`, `.omit()`, `.partial()`, `.extend()`. |
| `resolveEntityMetadata` | `resolveEntityMetadata(EntityOrDecoratedClass, namingStrategy?) => EntityMetadata` | Normalizes both `defineEntity(...)` objects and `@Entity()`-decorated classes (via `Symbol.for('nulweld.entity' \| 'nulweld.columns' \| 'nulweld.relations' \| 'nulweld.indexes')`) into identical `EntityMetadata`. |
| `getRepositoryToken` | `getRepositoryToken(Entity, dataSourceName?) => symbol` | Deterministic DI token for `Repository<T>`. |
| `generateUuidV7` / `generateUuidV4` | `() => string` | Built-in RFC 9562 monotonic UUIDv7 & RFC 4122 UUIDv4 generators via `node:crypto`. |

## 2. DataSource, EntityManager & Repository (`data-source.js`, `repository.js`)

- **`new DataSource(options)`** (`createDataSource(options)`):
  - `type`: `'sqlite' | 'postgres' | 'mysql' | 'custom'`
  - `entities`, `subscribers`, `scopes`, `migrations`, `synchronize`, `allowUnsafeProductionSync`, `namingStrategy`, `logging`
  - Methods: `initialize()`, `destroy()`, `getRepository(Entity)`, `query(sqlOrFrag, params?)`, `execute(sqlOrFrag, params?)`, `transaction(fn)`, `beginTransaction()`, `synchronize()`, `runMigrations()`, `revertLastMigration()`, `getMigrationStatus()`, `runSeeders(seeders, opts?)`, `ping()`, `getEntityGraph()`, `[Symbol.asyncDispose]()`, `[Symbol.dispose]()`.
- **`Repository<T>`**:
  - Reads: `find(opts?)`, `findOne(opts?)`, `findOneBy(where, opts?)`, `findOneOrFail(opts?)`, `findAndCount(opts?)`, `count(opts?)`, `exists(opts?)`.
  - Writes: `create(partial?)`, `save(entityOrList, opts?)`, `insert(entityOrList, opts?)`, `update(criteria, partial, opts?)`, `upsert(entityOrList, conflictPaths, opts?)`, `delete(criteria, opts?)`, `softDelete(criteria, opts?)`, `restore(criteria, opts?)`.
  - Relations: Explicit batched loading via `relations: { customer: true, items: { product: true } }` (`WHERE fk IN (...)`, zero N+1, zero Cartesian explosion); supports cascade `insert`/`update` and `ManyToMany` join tables.
  - Hidden columns (`col.text().select(false)`): omitted from default `SELECT`; fetch explicitly via `select` or `addSelect`.
  - Optimistic Locking (`col.version()`): auto-increments version and appends `AND version = ?`, throwing `OptimisticLockError` (HTTP `409`) on version collision.

## 3. QueryBuilder, Operators & `sql` Template (`query-builder.js`, `operators.js`, `sql-tag.js`)

- **Typed Operators:** `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `inList`, `notIn`, `like`, `ilike`, `between`, `isNull`, `isNotNull`, `not`, `or`, `and`.
- **Write builders (`WriteQueryBuilder`):** `qb.update().set()`, `qb.delete()`, `qb.insert().values()` + `.where()`/`.andWhere()`/`.orWhere()` + `.execute()`; only from `repo.createQueryBuilder()`; UPDATE/DELETE require a WHERE, resolve primary keys via the SELECT path and write through the repository in a transaction (never build write SQL from the condition string directly).
- **`QueryBuilder<T>`:** `select`, `addSelect`, `leftJoin`, `innerJoin`, `leftJoinAndSelect`, `innerJoinAndSelect`, `where`, `andWhere`, `orWhere`, `orderBy`, `addOrderBy`, `groupBy`, `having`, `skip`/`offset`, `take`/`limit`, `withDeleted`, `unscoped`, `setLock(mode, { onLocked? })` (`'pessimistic_write'` => `FOR UPDATE`, `'pessimistic_read'` => `FOR SHARE`, MySQL/Postgres only; `skip_locked`/`nowait`), `getSqlAndParameters`, `getMany`, `getOne`, `getCount`, `getManyAndCount`, `getRawMany`, `getRawOne`.
- **`sql` Tagged Template:** ``sql`SELECT * FROM orders WHERE tenant_id = ${tenantId}` `` — every `${value}` is parameterized via `dialect.placeholder(i)`. Identifiers use `sql.ident('o', 'id')`; lists use `sql.join(values, ', ')`; trusted static SQL uses `sql.raw(...)`.

## 4. Transactions, Scopes, Subscribers & Telemetry (`transaction.js`, `scopes.js`, `diagnostics.js`)

- **Ambient Transactions:** `await dataSource.transaction(async (manager) => { ... })` propagates via `AsyncLocalStorage` across all nested repositories/services; nested `transaction()` calls automatically create and release/rollback SQL `SAVEPOINT`s.
- **Transaction options:** `transaction(fn, opts)` / `beginTransaction(opts)` take `{ isolationLevel, readOnly }` (MySQL: `SET TRANSACTION ISOLATION LEVEL x, READ ONLY`; Postgres: `BEGIN ISOLATION LEVEL x READ ONLY`; normalized in `tx-options.js`). `transaction(fn, { retry: true | n | { retries, baseDelayMs, maxDelayMs } })` retries the outermost transaction (max 3 retries, full jitter) on MySQL 1213/1205 and Postgres 40P01/40001/55P03 (`isRetryableTransactionError`).
- **Disposable Handle:** `await using tx = await dataSource.beginTransaction()` exposes `tx.getRepository(Entity)`, `tx.commit()`, `tx.rollback()`, and auto-rolls back in `[Symbol.asyncDispose]()` if uncommitted.
- **Automatic Query Scopes:** Built-in `softDelete` scope (`deleted_at IS NULL`, bypassed via `{ withDeleted: true }`) + custom fail-closed scopes (e.g. `tenant` scope throwing `ScopeError` when context is missing; bypassed explicitly via `{ unscoped: ['tenant'] }` or `{ unscoped: true }`).
- **Entity Subscribers:** `beforeInsert`, `afterInsert`, `beforeUpdate`, `afterUpdate`, `beforeRemove`, `afterRemove`, `beforeSoftRemove`, `afterSoftRemove`, `afterLoad` (optional `listenTo()` filter).
- **Observability:** Publishes query telemetry (`{ sql, params, durationMs, dialect, rowCount, entity, operation, inTransaction, error? }`) to `node:diagnostics_channel` channel `'nulweld:orm:query'` (`subscribeOrmQueries(fn)`).

## 5. Dialects, Drivers, Schema Sync, Migrations & Seeders

- **Built-in Drivers:** `SqliteDriver` (`node:sqlite` `DatabaseSync`, `:memory:` & file WAL mode, `PRAGMA foreign_keys = ON`, `busy_timeout`, LRU prepared statement cache), `PostgresDriver` (PG v3 wire protocol), `MysqlDriver` (MySQL wire protocol).
- **External Pool Adapters:** `adaptPgPool(pool)` / `createPgPoolDriver(pool)` and `adaptMysql2Pool(pool)` / `createMysql2Driver(pool)` (zero static imports).
- **`synchronize`:** Diffs live DB against entities and creates tables/columns/indexes in FK topological order. **Hard-blocked** (throws `ProductionSyncError`) unless `NODE_ENV` is explicitly `development`/`dev`/`test`/`testing`/`local` (fail-closed: unset, `staging` and typos count as production; an unset `NODE_ENV` under the Node test runner counts as test) or `allowUnsafeProductionSync: true`.
- **Migrations & Seeders:** `SchemaBuilder`, `MigrationRunner` (`_nulweld_migrations`, SHA-256 checksum verification, dialect lock, `up`, `down`, `status`), `generateMigration` (hybrid `.nulweld-orm-snapshot.json` or live-DB `--from-db` diff with automatic `up`/`down` codegen), and idempotent `runSeeders`.
