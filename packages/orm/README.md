# `@nulweld/orm`

[Website & Docs](https://nulweld.dev/docs/orm-database) · [npm (`@nulweld/orm`)](https://www.npmjs.com/package/@nulweld/orm) · [GitHub Repository](https://github.com/subotin94/Nulweld) · [Issues](https://github.com/subotin94/Nulweld/issues)

**Zero-dependency, TypeORM-inspired Data Mapper ORM for Node.js 24 LTS — fluent entities, batched N+1-free relations, `QueryBuilder`, auto-parameterized `sql` tag, `AsyncLocalStorage` ambient transactions with savepoints, migrations, seeders, and built-in SQLite, PostgreSQL & MySQL drivers.**

- **0 External Dependencies** (`dependencies: {}`, `devDependencies: {}`, `engines.node >= 24.0.0`, peer `@nulweld/schema`)
- **Zero-Compile Native TypeScript** — `defineEntity()` + `col.*` runs directly under Node type stripping (plus built-in TypeORM-style decorators exported directly from `@nulweld/orm` and re-exported by `@nulweld/server/decorators`)
- **Built-in SQLite (`node:sqlite`), PostgreSQL (PG v3 wire protocol), & MySQL wire drivers** — plus zero-dep adapters for external `pg` and `mysql2/promise` pools
- **Production Safety** — parameterized SQL everywhere, `select(false)` hidden columns, optimistic locking, fail-closed scopes, and fail-closed `synchronize` protection outside explicit development/test `NODE_ENV`

---

## Installation

```bash
npm install @nulweld/orm @nulweld/schema
```

---

## Quick Start (`node:sqlite`)

```ts
import {
  DataSource,
  defineEntity,
  col,
  eq,
  index,
  type InferEntity,
} from '@nulweld/orm';

export const UserEntity = defineEntity({
  name: 'User',
  table: 'users',
  columns: {
    id: col.uuid().primaryKey().generated('uuidv7'),
    email: col.varchar(160).notNull().unique(),
    fullName: col.varchar(160).notNull(),
    passwordHash: col.varchar(255).notNull().select(false),
    active: col.boolean().default(true),
    createdAt: col.createdAt(),
    updatedAt: col.updatedAt(),
  },
  indexes: () => [index('idx_users_active', ['active'])],
});

export type User = InferEntity<typeof UserEntity>;

const dataSource = new DataSource({
  type: 'sqlite',
  database: ':memory:', // or './data/app.sqlite' (auto-enables WAL mode)
  wal: true,
  foreignKeys: true,
  busyTimeoutMs: 5000,
  entities: [UserEntity],
  synchronize: process.env.NODE_ENV === 'development',
});

await dataSource.initialize();

const users = dataSource.getRepository(UserEntity);
const created = await users.insert({
  email: 'ada@nulweld.dev',
  fullName: 'Ada Lovelace',
  passwordHash: 'scrypt$...',
});

// `passwordHash` is omitted automatically; opt in explicitly via `addSelect`
const found = await users.findOne({
  where: { email: eq('ada@nulweld.dev') },
  addSelect: ['passwordHash'],
});

await dataSource.destroy();
```

---

## Drivers & External Pool Adapters

### Built-In Zero-Dep Drivers

#### SQLite (`node:sqlite` `DatabaseSync`)

```ts
const sqliteDs = new DataSource({
  type: 'sqlite',
  database: './data/app.sqlite', // ':memory:' or file path
  wal: true,                     // PRAGMA journal_mode = WAL (file DBs)
  foreignKeys: true,             // PRAGMA foreign_keys = ON
  busyTimeoutMs: 5000,           // PRAGMA busy_timeout
  maxCachedStatements: 128,      // LRU prepared statement cache
  entities: [UserEntity],
});
```

#### PostgreSQL (Built-In PG v3 Wire Protocol, SCRAM-SHA-256 & MD5, TLS, Pooling)

```ts
const pgDs = new DataSource({
  type: 'postgres',
  url: process.env.DATABASE_URL, // or host, port (5432), user, password, database
  ssl: { rejectUnauthorized: true },
  pool: {
    min: 2,
    max: 10,
    idleTimeoutMs: 30_000,
    acquireTimeoutMs: 10_000,
  },
  entities: [UserEntity],
});
```

#### MySQL (Built-In MySQL Wire Protocol, `caching_sha2_password` & `mysql_native_password`, TLS, Pooling)

```ts
const mysqlDs = new DataSource({
  type: 'mysql',
  host: '127.0.0.1',
  port: 3306,
  user: 'app',
  password: process.env.MYSQL_PASSWORD,
  database: 'nulweld_app',
  ssl: { mode: 'prefer' },
  pool: { min: 1, max: 10, idleTimeoutMs: 30_000 },
  entities: [UserEntity],
});
```

### External Pool Adapters (`pg` & `mysql2/promise`)

Already running `pg.Pool` or `mysql2/promise`? Adapt an existing pool with zero static dependencies in `@nulweld/orm`:

```ts
import { DataSource, adaptPgPool, adaptMysql2Pool } from '@nulweld/orm';

// External node-postgres pool (alias: createPgPoolDriver)
const pgDataSource = new DataSource({
  type: 'custom',
  driver: adaptPgPool(existingPgPool),
  entities: [UserEntity],
});

// External mysql2/promise pool (alias: createMysql2Driver)
const mysqlDataSource = new DataSource({
  type: 'custom',
  driver: adaptMysql2Pool(existingMysql2Pool),
  entities: [UserEntity],
});
```

---

## Entity & Relation Modeling

By default, `camelCase` property names map to `snake_case` SQL columns (`namingStrategy: 'snake_case'`, overridable to `'asis'` or per-column via `.columnName('...')`).

### Column Builders (`col.*`)

| Column Builder | Modifiers |
| --- | --- |
| `col.uuid()`, `col.int()`, `col.bigint()`, `col.float()`, `col.decimal(p, s)` | `.primaryKey()`, `.autoIncrement()`, `.generated('uuidv4' \| 'uuidv7' \| 'increment')` |
| `col.varchar(len)`, `col.text()`, `col.boolean()`, `col.json<T>()`, `col.blob()` | `.nullable()`, `.notNull()`, `.unique()`, `.default(valOrFn)` |
| `col.date()`, `col.datetime()`, `col.timestamp()`, `col.enum(values)` | `.columnName(sqlName)`, `.select(false)`, `.comment(text)` |
| `col.createdAt()`, `col.updatedAt()`, `col.deletedAt()`, `col.version()` | Automatic lifecycle timestamps, soft-delete, and optimistic locking |

### Explicit Relations (`oneToOne`, `manyToOne`, `oneToMany`, `manyToMany`)

Owning `manyToOne` / `oneToOne` relations automatically synthesize their foreign-key column (`foreignKey`, defaulting to `${relationName}Id`) if not explicitly declared. Relations are loaded explicitly in batches (`WHERE fk IN (...)`) — zero implicit N+1 lazy promises and zero Cartesian row explosion.

```ts
import { defineEntity, col, index, type EntityMetadata } from '@nulweld/orm';

export const CustomerEntity: EntityMetadata<any, any> = defineEntity({
  name: 'Customer',
  table: 'customers',
  columns: {
    id: col.uuid().primaryKey().generated('uuidv7'),
    company: col.varchar(160).notNull(),
  },
  relations: (r) => ({
    orders: r.oneToMany(() => OrderEntity, { mappedBy: 'customer' }),
  }),
});

export const OrderEntity: EntityMetadata<any, any> = defineEntity({
  name: 'Order',
  table: 'orders',
  columns: {
    id: col.uuid().primaryKey().generated('uuidv7'),
    orderNumber: col.varchar(64).notNull().unique(),
    status: col.enum(['draft', 'confirmed', 'shipped', 'cancelled'] as const).default('draft'),
    totalAmount: col.decimal(12, 2).default('0.00'),
    version: col.version(),
    createdAt: col.createdAt(),
    updatedAt: col.updatedAt(),
    deletedAt: col.deletedAt(),
  },
  relations: (r) => ({
    customer: r.manyToOne(() => CustomerEntity, {
      foreignKey: 'customerId',
      onDelete: 'RESTRICT',
      nullable: false,
    }),
  }),
  indexes: () => [index('idx_orders_status', ['status'])],
});

// Derive a @nulweld/schema ObjectSchema directly from any entity:
const CreateOrderPayload = OrderEntity.toSchema().omit(['id', 'version', 'createdAt', 'updatedAt', 'deletedAt']);
```

---

## Repository, `QueryBuilder` & `sql` Tagged Template

### `Repository<T>` & Typed Filter Operators

Filter operators: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `inList`, `notIn`, `like`, `ilike`, `between`, `isNull`, `isNotNull`, `not`, `or`, `and`.

```ts
import { eq, gte, inList, or, ilike } from '@nulweld/orm';

const ordersRepo = dataSource.getRepository(OrderEntity);

// Paginated query with batched relation loading
const [orders, total] = await ordersRepo.findAndCount({
  where: or(
    { status: inList(['draft', 'confirmed']) },
    { orderNumber: ilike('ORD-2026-%') },
  ),
  relations: { customer: true },
  order: { createdAt: 'DESC' },
  skip: 0,
  take: 20,
});

// CRUD writes: create, save, insert, update, upsert, delete, softDelete, restore
await ordersRepo.upsert(
  { orderNumber: 'ORD-2026-1001', customerId, status: 'confirmed' },
  ['orderNumber'],
);
```

### `QueryBuilder<T>`

```ts
const [rows, count] = await ordersRepo
  .createQueryBuilder('o')
  .leftJoinAndSelect('o.customer', 'c')
  .where({ status: eq('confirmed') })
  .andWhere('o.totalAmount >= :min', { min: 500 })
  .orderBy('o.createdAt', 'DESC')
  .skip(0)
  .take(25)
  .getManyAndCount();
```

Write builders use the same aliases and `:named` parameters:

```ts
await ordersRepo.createQueryBuilder('o').update().set({ status: 'archived' }).where('o.createdAt < :cutoff', { cutoff }).execute(); // { affected }
await ordersRepo.createQueryBuilder('o').delete().where('o.status = :s', { s: 'void' }).execute();
await ordersRepo.createQueryBuilder().insert().values([{ ... }, { ... }]).execute(); // { affected, identifiers, entities }
```

`update()` and `delete()` refuse to run without a `WHERE` (use `.where('1 = 1')` to target every row on purpose). They select the matching primary keys first and then write through the repository inside a transaction, so scopes, soft-delete filtering, hooks, version and `updatedAt` columns behave exactly like `repo.update()` / `repo.delete()`. For very large sets a raw `sql` statement is faster.

### Auto-Parameterized `sql` Tagged Template

Every interpolated `${value}` compiles to a dialect-native bound parameter (`?` on SQLite/MySQL, `$1` on PostgreSQL). Identifiers use `sql.ident(...)` and lists use `sql.join(...)`:

```ts
import { sql } from '@nulweld/orm';

const ids = ['ord-1', 'ord-2'];
const result = await dataSource.query(
  sql`SELECT ${sql.ident('o', 'id')}, ${sql.ident('o', 'order_number')}
      FROM ${sql.ident('orders')} AS o
      WHERE o.id IN (${sql.join(ids, ', ')}) AND o.status = ${'confirmed'}`,
);
```

---

## `AsyncLocalStorage` Ambient Transactions & `await using`

### Ambient Transactions with Automatic Nested Savepoints

`dataSource.transaction()` stores the active transaction connection in `AsyncLocalStorage`, so any repository or service method called inside the callback automatically joins the same transaction — no manual `manager` plumbing required. Nested `dataSource.transaction()` calls automatically create, release, or roll back SQL `SAVEPOINT`s:

```ts
await dataSource.transaction(async () => {
  const order = await ordersRepo.insert({
    orderNumber: 'ORD-2026-2001',
    customerId,
    status: 'draft',
  });

  // Nested transaction -> SAVEPOINT sp_1
  await dataSource.transaction(async () => {
    await itemsRepo.insert({ orderId: order.id, sku: 'CNC-SP-400', quantity: 2, unitPrice: '1850.00' });
  });
});
```

### Row Locking, Isolation Levels `READ ONLY` & Deadlock Retry

```ts
await dataSource.transaction(
  async (manager) => {
    // pessimistic_write => FOR UPDATE, pessimistic_read => FOR SHARE (MySQL/PostgreSQL; ignored on SQLite)
    const acct = await manager
      .getRepository(Account)
      .createQueryBuilder('a')
      .where('a.id = :id', { id })
      .setLock('pessimistic_write') // optional: { onLocked: 'skip_locked' | 'nowait' }
      .getOne();
    // ...
  },
  {
    isolationLevel: 'SERIALIZABLE', // READ COMMITTED | REPEATABLE READ | SERIALIZABLE
    readOnly: false, // true => READ ONLY transaction
    retry: true, // bounded retry: max 3 retries, jittered; or { retries, baseDelayMs, maxDelayMs }
  }
);
```

`retry` re-runs the callback on MySQL 1213 (deadlock) / 1205 (lock wait timeout) and PostgreSQL 40P01 / 40001 / 55P03 � keep the callback free of non-idempotent side effects. It applies to the outermost `transaction()` only. `beginTransaction({ isolationLevel, readOnly })` accepts the same isolation options.

### Explicit Resource Disposal (`await using`)

`TransactionHandle`, `DataSource`, and `EntityManager` all implement `[Symbol.asyncDispose]()` (Node 24+):

```ts
{
  await using tx = await dataSource.beginTransaction();
  const repo = tx.getRepository(OrderEntity);
  await repo.insert({ orderNumber: 'ORD-2026-2002', customerId });
  await tx.commit();
  // If an error is thrown before commit(), [Symbol.asyncDispose]() rolls back automatically.
}
```

---

## Soft-Deletes, Optimistic Locking, Scopes & Subscribers

- **Soft-Deletes (`col.deletedAt()`):** Built-in `SOFT_DELETE_SCOPE` filters out deleted rows (`deleted_at IS NULL`) automatically. Use `repo.softDelete(id)`, `repo.restore(id)`, and `{ withDeleted: true }` to query trash.
- **Optimistic Locking (`col.version()`):** Saving with an expected `version` executes `WHERE id = ? AND version = ?` and increments `version`. Concurrent modifications throw `OptimisticLockError` (HTTP `409`).
- **Custom Fail-Closed Scopes:** Register multi-tenant or domain scopes via `scopes` in `DataSourceOptions` or `dataSource.registerScope(name, scope)` with `failClosed: true` (throws `ScopeError` when tenant context is missing; bypass explicitly via `{ unscoped: ['tenant'] }` or `{ unscoped: true }`).
- **Entity Subscribers:** Hook `beforeInsert`, `afterInsert`, `beforeUpdate`, `afterUpdate`, `beforeRemove`, `afterRemove`, `beforeSoftRemove`, `afterSoftRemove`, and `afterLoad` (scoped via optional `listenTo()`).
- **Diagnostics Channel:** Subscribe to `'nulweld:orm:query'` via `subscribeOrmQueries((event) => { ... })` (`ORM_QUERY_CHANNEL`) for query duration, SQL, dialect, row count, and transaction telemetry.

---

## Schema Sync, Migrations & Seeders

> **Production Safety:** `synchronize: true` is **hard-blocked** (throws `ProductionSyncError`) unless `NODE_ENV` is explicitly `development`, `dev`, `test`, `testing` or `local` — an unset `NODE_ENV`, `staging` and typos all count as production — or `allowUnsafeProductionSync: true` is explicitly passed. Use migrations in production.

### Migrations (`SchemaBuilder` & `MigrationRunner`)

```ts
import type { MigrationDefinition } from '@nulweld/orm';

export const CreateOrdersTable: MigrationDefinition = {
  name: '20260415120000_create_orders',
  async up(schema) {
    schema.createTable('orders', (t) => {
      t.uuid('id').primaryKey();
      t.varchar('order_number', 64).notNull().unique();
      t.createdAt();
    });
  },
  async down(schema) {
    schema.dropTable('orders', { ifExists: true });
  },
};
```

`MigrationRunner` tracks applied migrations in `_nulweld_migrations` with SHA-256 checksum verification (`computeMigrationChecksum`) and supports `up({ to? })`, `down({ steps? })`, and `status()`. Generate migrations from entities against `.nulweld-orm-snapshot.json` or live DB (`--from-db`) using `generateMigration()` or `@nulweld/cli`:

```bash
npx nulweld db:generate create_orders --config ./db.config.ts
npx nulweld db:migrate --config ./db.config.ts
npx nulweld db:status --config ./db.config.ts
npx nulweld db:revert --config ./db.config.ts --steps 1
npx nulweld db:seed --config ./db.config.ts
```

### Idempotent Seeders (`runSeeders`)

```ts
await dataSource.runSeeders(
  [
    {
      name: 'SeedDefaultUsers',
      once: true,
      async run({ getRepository }) {
        const repo = getRepository(UserEntity);
        // insert default rows...
      },
    },
  ],
  { trackExecuted: true, transactional: true },
);
```

---

## Optional Decorator Support

Prefer TypeORM-style decorated classes? `@nulweld/orm` exports all entity, column, relation, and index decorators directly (and shares the same `Symbol.for('nulweld.*')` metadata with `@nulweld/server/decorators`), normalizing decorated classes into identical `EntityMetadata` via `resolveEntityMetadata()`:

```ts
import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  DeleteDateColumn,
  VersionColumn,
} from '@nulweld/orm';

@Entity('orders')
export class Order {
  @PrimaryGeneratedColumn('uuidv7')
  id!: string;

  @Column('varchar', { length: 64, unique: true })
  orderNumber!: string;

  @VersionColumn()
  version!: number;

  @CreateDateColumn()
  createdAt!: Date;

  @DeleteDateColumn()
  deletedAt!: Date | null;
}
```

Run decorated `.ts` files directly with `node --import @nulweld/server/register server.ts` or `npx nulweld server server.ts --decorators`.

---

## Documentation & Links

- Full ORM guide (relations, scopes, transactions, migrations, drivers): [ORM Guide](../../docs/ORM_GUIDE.md)
- Concise AI / API quick reference: [`AGENTS.md`](./AGENTS.md)
