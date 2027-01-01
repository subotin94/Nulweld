# Driver Escape Hatch: Using `pg` or `mysql2` with `@nulweld/orm`

`@nulweld/orm` ships zero-dependency native drivers for SQLite, PostgreSQL, and MySQL — **and** first-class zero-overhead pool adapters (`adaptPgPool` and `adaptMysql2Pool`) so your team can run on battle-tested `pg` or `mysql2` on Day 1 and switch to native zero-dep drivers anytime without touching a single entity, repository, or service.

> **Note:** Core `@nulweld/*` packages have zero external dependencies. Consumer applications can freely install `pg` or `mysql2` with `npm install pg` or `npm install mysql2`.

---

## 1. PostgreSQL via `pg.Pool` (`adaptPgPool`)

```bash
npm install pg
```

```ts
import pg from 'pg';
import { adaptPgPool } from '@nulweld/orm';
import { OrmModule, isProductionEnv } from '@nulweld/server';
import { Order, OrderItem } from './entities/index.ts';

const pgPool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30_000,
  ssl: isProductionEnv() ? { rejectUnauthorized: true } : false,
});

// Plug directly into OrmModule.forRoot(...) — or `new DataSource({ ... })` standalone
export const DatabaseModule = OrmModule.forRoot({
  type: 'custom',
  driver: adaptPgPool(pgPool),
  entities: [Order, OrderItem],
  synchronize: false,
});
```

---

## 2. MySQL 8 via `mysql2/promise` (`adaptMysql2Pool`)

```bash
npm install mysql2
```

```ts
import mysql from 'mysql2/promise';
import { adaptMysql2Pool } from '@nulweld/orm';
import { OrmModule, isProductionEnv } from '@nulweld/server';
import { Order, OrderItem } from './entities/index.ts';

const mysql2Pool = mysql.createPool({
  uri: process.env.MYSQL_URL,
  connectionLimit: 20,
  waitForConnections: true,
  ssl: isProductionEnv() ? { rejectUnauthorized: true } : undefined,
});

export const DatabaseModule = OrmModule.forRoot({
  type: 'custom',
  driver: adaptMysql2Pool(mysql2Pool),
  entities: [Order, OrderItem],
  synchronize: false,
});
```

*(Aliases `createPgPoolDriver` and `createMysql2Driver` are also exported from `@nulweld/orm`.)*

---

## 3. Standalone `DataSource` (Scripts, Workers, Migrations)

```ts
import pg from 'pg';
import { DataSource, adaptPgPool } from '@nulweld/orm';
import { Order } from './entities/order.entity.ts';

// Fail-closed TLS check (matches `isProductionEnv()` from `@nulweld/server`;
// if `@nulweld/server` is installed, you can import `isProductionEnv()` directly)
const isProd = !['development', 'dev', 'test', 'testing', 'local'].includes(
  String(process.env.NODE_ENV ?? '').trim().toLowerCase()
);

await using ds = await new DataSource({
  type: 'custom',
  driver: adaptPgPool(
    new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      max: 10,
      ssl: isProd ? { rejectUnauthorized: true } : false,
    })
  ),
  entities: [Order],
}).initialize();

const orders = await ds.getRepository(Order).find({ take: 25 });
// Exiting the block calls ds.destroy() -> adaptPgPool.close() -> pgPool.end()
```

---

## 4. Switching Back to Native Zero-Dependency Drivers

Whenever you want to drop the external driver dependency, replace only the `OrmModule.forRoot` / `DataSource` driver block — zero repository, query, migration, or entity code changes required:

```ts
// PostgreSQL native zero-dep driver
OrmModule.forRoot({
  type: 'postgres',
  url: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: true },
  pool: { max: 20 },
  entities: [Order, OrderItem],
  synchronize: false,
});

// MySQL 8 native zero-dep driver (includes per-connection LRU prepared-statement caching)
OrmModule.forRoot({
  type: 'mysql',
  url: process.env.MYSQL_URL,
  ssl: { rejectUnauthorized: true },
  pool: { max: 20, maxCachedStatements: 128 },
  entities: [Order, OrderItem],
  synchronize: false,
});
```

---

## Behavior Parity Guaranteed by the Adapters

Both `adaptPgPool` and `adaptMysql2Pool` (`packages/orm/drivers/adapters.js`) implement the complete `@nulweld/orm` `DatabaseDriver` contract:

- **Dialects:** Automatically attach `createPostgresDialect()` (`$1, $2` + `RETURNING`) or `createMysqlDialect()` (`?` + backtick quoting).
- **Transactions & Savepoints:** `acquireConnection()`, `begin({ isolationLevel, readOnly })`, `commit()`, `rollback()`, `savepoint()`, `releaseSavepoint()`, and `rollbackToSavepoint()`.
- **Broken-connection safety:** Listens for socket `'error'` events on checked-out connections, automatically rolls back uncommitted transactions on release, and destroys broken connections instead of returning them to the pool.
- **Health & Lifecycle:** `ping()` executes `SELECT 1` for `HealthModule` readiness probes; `close()` / `[Symbol.asyncDispose]()` cleanly drains `pool.end()` on `SIGTERM`.
