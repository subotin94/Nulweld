// @ts-check
import { AsyncLocalStorage } from 'node:async_hooks';
import { resolveEntityMetadata } from './entity.js';
import { isSqlFragment, compileSql } from './sql-tag.js';
import { createSqliteDriver } from './drivers/sqlite-driver.js';
import { createPostgresDriver } from './drivers/postgres-driver.js';
import { createMysqlDriver } from './drivers/mysql-driver.js';
import { EntityManager } from './repository.js';
import { TransactionHandle } from './transaction.js';
import { isRetryableTransactionError, resolveRetryOptions, jitteredDelay } from './tx-options.js';
import { SOFT_DELETE_SCOPE } from './scopes.js';
import { synchronizeSchema } from './schema-builder.js';
import { MigrationRunner, runSeeders } from './migrations.js';
import { publishQueryEvent } from './diagnostics.js';
import { OrmError } from './errors.js';

/**
 * Central database connection, metadata registry, transaction coordinator,
 * scope/subscriber hub, and migration/seeder entrypoint for `@nulweld/orm`.
 */
export class DataSource {
  /**
   * @param {{
   *   type: 'sqlite' | 'postgres' | 'mysql' | 'custom',
   *   name?: string,
   *   driver?: any,
   *   dialect?: any,
   *   database?: string,
   *   filename?: string,
   *   url?: string,
   *   host?: string,
   *   port?: number,
   *   user?: string,
   *   username?: string,
   *   password?: string,
   *   ssl?: boolean | Record<string, unknown>,
   *   pool?: Record<string, unknown>,
   *   wal?: boolean,
   *   foreignKeys?: boolean,
   *   busyTimeoutMs?: number,
   *   maxCachedStatements?: number,
   *   maxPreparedStatements?: number,
   *   entities?: any[],
   *   subscribers?: any[],
   *   scopes?: Record<string, any>,
   *   migrations?: any[],
   *   synchronize?: boolean,
   *   allowUnsafeProductionSync?: boolean,
   *   namingStrategy?: 'snake_case' | 'asis',
   *   logging?: boolean | ((event: any) => void),
   * }} options
   */
  constructor(options) {
    if (!options || typeof options !== 'object') {
      throw new OrmError('DataSource requires an options object.');
    }
    this.options = { ...options };
    this.name = options.name ?? 'default';
    this.type = options.type ?? (options.driver ? 'custom' : 'sqlite');
    /** @type {'snake_case' | 'asis'} */
    this.namingStrategy = options.namingStrategy ?? 'snake_case';
    this.logging = options.logging ?? false;

    this.driver = this._createDriver(options);
    this.dialect = options.dialect ?? this.driver.dialect;

    /** @type {AsyncLocalStorage<{ conn: any, manager: EntityManager, savepointDepth: number }>} */
    this._txStorage = new AsyncLocalStorage();

    /** @type {Map<any, any>} */
    this._entityRegistry = new Map();
    /** @type {Map<string, any>} */
    this._entityByName = new Map();
    /** @type {any[]} */
    this._entitiesList = [];

    /** @type {Map<string, any>} */
    this.scopes = new Map();
    this.scopes.set('softDelete', SOFT_DELETE_SCOPE);
    if (options.scopes && typeof options.scopes === 'object') {
      for (const [scopeName, scopeDef] of Object.entries(options.scopes)) {
        this.scopes.set(scopeName, scopeDef);
      }
    }

    /** @type {any[]} */
    this.subscribers = Array.isArray(options.subscribers) ? options.subscribers.slice() : [];
    /** @type {any[]} */
    this.migrations = Array.isArray(options.migrations) ? options.migrations.slice() : [];

    this._initialized = false;
    this._destroyed = false;
    this.manager = new EntityManager(this, null);

    if (Array.isArray(options.entities)) {
      for (const entity of options.entities) {
        this.registerEntity(entity);
      }
    }
  }

  /**
   * Instantiates the appropriate DatabaseDriver based on `options.type`.
   * @param {Record<string, any>} options
   */
  _createDriver(options) {
    if (options.driver) {
      return options.driver;
    }
    switch (this.type) {
      case 'sqlite':
        return createSqliteDriver({
          database: options.database ?? options.filename ?? ':memory:',
          wal: options.wal,
          foreignKeys: options.foreignKeys,
          busyTimeoutMs: options.busyTimeoutMs,
          maxCachedStatements: options.maxCachedStatements ?? options.maxPreparedStatements,
          acquireTimeoutMs: options.acquireTimeoutMs ?? options.pool?.acquireTimeoutMs,
        });
      case 'postgres':
        return createPostgresDriver({
          url: options.url,
          host: options.host,
          port: options.port,
          socketPath: options.socketPath,
          database: options.database,
          user: options.user ?? options.username,
          password: options.password,
          ssl: options.ssl,
          connectTimeoutMs: options.connectTimeoutMs,
          cancelGraceMs: options.cancelGraceMs,
          applicationName: options.applicationName,
          typeParsers: options.typeParsers,
          onNotice: options.onNotice,
          onNotification: options.onNotification,
          keepAlive: options.keepAlive,
          ...(options.pool || {}),
          acquireTimeoutMs: options.pool?.acquireTimeoutMs ?? options.acquireTimeoutMs,
        });
      case 'mysql': {
        const mysqlMaxCachedStatements =
          options.pool?.maxCachedStatements ??
          options.pool?.maxPreparedStatements ??
          options.maxCachedStatements ??
          options.maxPreparedStatements;
        return createMysqlDriver({
          url: options.url,
          host: options.host,
          port: options.port,
          socketPath: options.socketPath,
          database: options.database,
          user: options.user ?? options.username,
          password: options.password,
          ssl: options.ssl,
          connectTimeoutMs: options.connectTimeoutMs,
          allowPublicKeyRetrieval: options.allowPublicKeyRetrieval,
          charset: options.charset,
          timezone: options.timezone,
          keepAlive: options.keepAlive,
          ...(options.pool || {}),
          acquireTimeoutMs: options.pool?.acquireTimeoutMs ?? options.acquireTimeoutMs,
          maxCachedStatements: mysqlMaxCachedStatements,
        });
      }
      case 'custom':
        throw new OrmError('DataSource with type: "custom" requires a `driver` instance.');
      default:
        throw new OrmError(`Unsupported DataSource type: "${this.type}".`);
    }
  }

  get isInitialized() {
    return this._initialized;
  }

  /**
   * Returns all registered normalized EntityMetadata objects.
   */
  get entities() {
    return this._entitiesList.slice();
  }

  /**
   * Registers an entity definition or `@Entity()` class on this DataSource.
   * @param {any} entityOrClass
   */
  registerEntity(entityOrClass) {
    const meta = resolveEntityMetadata(entityOrClass, this.namingStrategy);
    if (!this._entityRegistry.has(meta)) {
      this._entitiesList.push(meta);
    }
    this._entityRegistry.set(entityOrClass, meta);
    this._entityRegistry.set(meta, meta);
    if (meta.target) {
      this._entityRegistry.set(meta.target, meta);
    }
    this._entityByName.set(meta.name, meta);
    this._entityByName.set(meta.table, meta);
    return meta;
  }

  /**
   * Resolves EntityMetadata by entity definition, decorated class, entity name, or table name.
   * Auto-normalizes unregistered entities on demand so ad-hoc repository lookups stay smooth.
   * @param {any} entityOrName
   */
  getEntityMetadata(entityOrName) {
    if (typeof entityOrName === 'string') {
      const found = this._entityByName.get(entityOrName);
      if (!found) {
        throw new OrmError(`Entity "${entityOrName}" is not registered on DataSource "${this.name}".`);
      }
      return found;
    }
    const existing = this._entityRegistry.get(entityOrName);
    if (existing) {
      existing.ensureRelationsFinalized();
      return existing;
    }
    const meta = this.registerEntity(entityOrName);
    meta.ensureRelationsFinalized();
    return meta;
  }

  /**
   * Connects the underlying driver, finalizes entity relations, and optionally runs `synchronize`.
   */
  async initialize() {
    if (this._initialized) return this;
    this._destroyed = false;
    await this.driver.connect();
    for (const meta of this._entitiesList) {
      meta.ensureRelationsFinalized();
    }
    this._initialized = true;
    if (this.options.synchronize) {
      try {
        await this.synchronize();
      } catch (err) {
        this._initialized = false;
        await this.driver.close().catch(() => {});
        throw err;
      }
    }
    return this;
  }

  /** Alias for `initialize()`. */
  async connect() {
    return this.initialize();
  }

  /**
   * Closes the driver connection pool cleanly.
   */
  async destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._initialized = false;
    await this.driver?.close?.();
  }

  /** Alias for `destroy()`. */
  async close() {
    return this.destroy();
  }

  /**
   * Returns a Repository<T> for the given entity (automatically enlists in active ambient transactions).
   * @template [T=Record<string, any>]
   * @param {any} entity
   */
  getRepository(entity) {
    return this.manager.getRepository(entity);
  }

  /**
   * Returns whether the current async execution context is inside an ambient transaction.
   */
  get isInTransaction() {
    return this._txStorage.getStore() !== undefined;
  }

  /**
   * Returns the active ambient transaction connection (if inside `dataSource.transaction()`).
   */
  _getAmbientConnection() {
    return this._txStorage.getStore()?.conn ?? null;
  }

  /**
   * Executes a SQL string or `sql` tagged template, automatically using any active ambient transaction.
   * @param {string | import('./sql-tag.js').SqlFragment} sqlOrFragment
   * @param {unknown[]} [params]
   * @param {Record<string, unknown>} [opts]
   */
  async query(sqlOrFragment, params = [], opts = {}) {
    if (isSqlFragment(sqlOrFragment)) {
      const compiled = compileSql(sqlOrFragment, this.dialect, 1);
      return this._runQuery(compiled.text, compiled.params, opts);
    }
    return this._runQuery(String(sqlOrFragment), params, opts);
  }

  /**
   * Executes a non-SELECT statement or `sql` tagged template.
   * @param {string | import('./sql-tag.js').SqlFragment} sqlOrFragment
   * @param {unknown[]} [params]
   * @param {Record<string, unknown>} [opts]
   */
  async execute(sqlOrFragment, params = [], opts = {}) {
    if (isSqlFragment(sqlOrFragment)) {
      const compiled = compileSql(sqlOrFragment, this.dialect, 1);
      return this._runExecute(compiled.text, compiled.params, opts);
    }
    return this._runExecute(String(sqlOrFragment), params, opts);
  }

  /**
   * Instrumented query execution with `nulweld:orm:query` diagnostics_channel publishing.
   * @param {string} sql
   * @param {unknown[]} params
   * @param {Record<string, any>} [opts]
   */
  async _runQuery(sql, params, opts = {}) {
    const conn = opts.connection ?? this._getAmbientConnection();
    const target = conn ?? this.driver;
    const start = performance.now();
    try {
      const res = await target.query(sql, params, opts);
      publishQueryEvent(
        {
          sql,
          params,
          durationMs: performance.now() - start,
          dialect: this.dialect.name,
          rowCount: res.rowCount ?? res.rows?.length ?? 0,
          entity: opts.entity,
          operation: opts.operation ?? 'query',
          inTransaction: Boolean(conn),
        },
        this.logging
      );
      return res;
    } catch (error) {
      publishQueryEvent(
        {
          sql,
          params,
          durationMs: performance.now() - start,
          dialect: this.dialect.name,
          entity: opts.entity,
          operation: opts.operation ?? 'query',
          inTransaction: Boolean(conn),
          error,
        },
        this.logging
      );
      throw error;
    }
  }

  /**
   * Instrumented execute helper with `nulweld:orm:query` diagnostics_channel publishing.
   * @param {string} sql
   * @param {unknown[]} params
   * @param {Record<string, any>} [opts]
   */
  async _runExecute(sql, params, opts = {}) {
    const conn = opts.connection ?? this._getAmbientConnection();
    const target = conn ?? this.driver;
    const start = performance.now();
    try {
      const res = await target.execute(sql, params, opts);
      publishQueryEvent(
        {
          sql,
          params,
          durationMs: performance.now() - start,
          dialect: this.dialect.name,
          rowCount: res.rowCount ?? 0,
          entity: opts.entity,
          operation: opts.operation ?? 'execute',
          inTransaction: Boolean(conn),
        },
        this.logging
      );
      return res;
    } catch (error) {
      publishQueryEvent(
        {
          sql,
          params,
          durationMs: performance.now() - start,
          dialect: this.dialect.name,
          entity: opts.entity,
          operation: opts.operation ?? 'execute',
          inTransaction: Boolean(conn),
          error,
        },
        this.logging
      );
      throw error;
    }
  }

  /**
   * Executes `fn` inside a SQL SAVEPOINT on an already-open transaction state,
   * releasing the savepoint on both commit and rollback to prevent savepoint stack leaks.
   *
   * Savepoints on one connection form a stack, so two nested transactions started concurrently
   * from the same scope (`Promise.all([tx(a), tx(b)])`) cannot overlap: releasing the first would
   * destroy the second, and a failing one could leave its writes in the outer transaction. Sibling
   * savepoints are therefore run one at a time, in call order. Each savepoint body runs in its own
   * scope, so a transaction nested inside it starts immediately instead of queueing behind its parent.
   * @template R
   * @param {{ conn: any, manager: EntityManager, savepointDepth: number, _spRoot?: any, _spTail?: Promise<void> }} state
   * @param {(manager: EntityManager) => Promise<R>} fn
   * @returns {Promise<R>}
   */
  async _runSavepoint(state, fn) {
    const root = state._spRoot ?? state;
    const previous = state._spTail ?? Promise.resolve();
    /** @type {() => void} */
    let releaseTurn = () => {};
    state._spTail = new Promise((resolve) => {
      releaseTurn = resolve;
    });
    await previous;
    try {
      root.savepointDepth += 1;
      const spName = `sp_${root.savepointDepth}`;
      const scope = {
        conn: state.conn,
        manager: state.manager,
        _spRoot: root,
        /** @type {Promise<void> | undefined} */
        _spTail: undefined,
        get savepointDepth() {
          return root.savepointDepth;
        },
        set savepointDepth(value) {
          root.savepointDepth = value;
        },
      };
      await state.conn.savepoint(spName);
      try {
        const result = await this._txStorage.run(scope, () => fn(state.manager));
        await state.conn.releaseSavepoint(spName);
        return result;
      } catch (err) {
        try {
          await state.conn.rollbackToSavepoint(spName);
        } catch {
          // ignore secondary rollback failure
        }
        try {
          await state.conn.releaseSavepoint(spName);
        } catch {
          // ignore secondary releaseSavepoint failure
        }
        throw err;
      }
    } finally {
      releaseTurn();
    }
  }

  /**
   * Runs `fn` inside an AsyncLocalStorage ambient transaction.
   * Nested `dataSource.transaction()` calls automatically use SQL `SAVEPOINT`s!
   * All nested repository/service calls automatically enlist in the active transaction.
   *
   * @template R
   * @param {(manager: EntityManager) => Promise<R>} fn
   * @param {Record<string, unknown>} [opts]
   * @returns {Promise<R>}
   */
  async transaction(fn, opts = {}) {
    const existing = this._txStorage.getStore();
    if (existing) {
      // Nested transaction -> SAVEPOINT!
      return this._runSavepoint(existing, fn);
    }
    const retry = resolveRetryOptions(opts?.retry);
    if (!retry) return this._transactionOnce(fn, opts);
    for (let attempt = 0; ; attempt++) {
      try {
        return await this._transactionOnce(fn, opts);
      } catch (err) {
        if (attempt >= retry.retries || !isRetryableTransactionError(err)) throw err;
        const delay = jitteredDelay(retry, attempt);
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  /**
   * One outermost transaction attempt (no retry).
   * @param {(manager: EntityManager) => Promise<any>} fn
   * @param {Record<string, unknown>} opts
   */
  async _transactionOnce(fn, opts) {

    const conn = await this.driver.acquireConnection();
    const txManager = new EntityManager(this, conn);
    const state = { conn, manager: txManager, savepointDepth: 0 };

    let txErr = null;
    let begun = false;
    try {
      await conn.begin(opts);
      begun = true;
      const result = await this._txStorage.run(state, () => fn(txManager));
      await conn.commit();
      return result;
    } catch (err) {
      txErr = err;
      if (begun) {
        try {
          await conn.rollback();
        } catch {
          // ignore secondary rollback failure
        }
      }
      throw err;
    } finally {
      txManager._invalidate();
      try {
        await this.driver.releaseConnection(conn);
      } catch (releaseErr) {
        if (!txErr) throw releaseErr;
      }
    }
  }

  /**
   * Opens an explicit disposable transaction (`await using tx = await dataSource.beginTransaction()`).
   * Automatically rolls back on `[Symbol.asyncDispose]()` if `commit()` was not called.
   *
   * @param {Record<string, unknown>} [opts]
   * @returns {Promise<TransactionHandle>}
   */
  async beginTransaction(opts = {}) {
    const conn = await this.driver.acquireConnection();
    try {
      await conn.begin(opts);
    } catch (err) {
      await this.driver.releaseConnection(conn);
      throw err;
    }
    const txManager = new EntityManager(this, conn);
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      await this.driver.releaseConnection(conn);
    };
    return new TransactionHandle(this, conn, txManager, release);
  }

  /**
   * Synchronizes entity schemas to the database (blocked in production unless explicitly overridden).
   * @param {{ dropUnusedColumns?: boolean }} [opts]
   */
  synchronize(opts = {}) {
    return synchronizeSchema(this, opts);
  }

  /**
   * Runs pending migrations registered on this DataSource (or explicitly passed).
   * @param {{ migrations?: any[], to?: string, skipChecksumValidation?: boolean }} [opts]
   */
  runMigrations(opts = {}) {
    const runner = new MigrationRunner(this, opts.migrations ?? this.migrations);
    return runner.up(opts);
  }

  /**
   * Reverts the last applied migration(s).
   * @param {{ migrations?: any[], steps?: number }} [opts]
   */
  revertLastMigration(opts = {}) {
    const runner = new MigrationRunner(this, opts.migrations ?? this.migrations);
    return runner.down(opts);
  }

  /**
   * Returns migration status (`{ applied, pending }`).
   * @param {{ migrations?: any[] }} [opts]
   */
  getMigrationStatus(opts = {}) {
    const runner = new MigrationRunner(this, opts.migrations ?? this.migrations);
    return runner.status();
  }

  /**
   * Runs idempotent seeders against this DataSource.
   * @param {any[]} seeders
   * @param {Record<string, any>} [opts]
   */
  runSeeders(seeders, opts = {}) {
    return runSeeders(this, seeders, opts);
  }

  /**
   * Checks database connectivity (used by HealthModule `/health/ready`).
   */
  ping() {
    return this.driver.ping();
  }

  /**
   * Registers an EntitySubscriber dynamically.
   * @param {any} subscriber
   */
  addSubscriber(subscriber) {
    this.subscribers.push(subscriber);
    return this;
  }

  /**
   * Removes an EntitySubscriber.
   * @param {any} subscriber
   */
  removeSubscriber(subscriber) {
    const idx = this.subscribers.indexOf(subscriber);
    if (idx !== -1) this.subscribers.splice(idx, 1);
    return this;
  }

  /**
   * Registers or replaces a named automatic query scope.
   * @param {string} name
   * @param {any} scope
   */
  registerScope(name, scope) {
    this.scopes.set(name, scope);
    return this;
  }

  /**
   * Checks whether any subscriber matches a given hook + entity.
   * @param {string} hookName
   * @param {any} entityMeta
   */
  _hasSubscribersFor(hookName, entityMeta) {
    for (const sub of this.subscribers) {
      if (typeof sub?.[hookName] !== 'function') continue;
      if (this._subscriberMatches(sub, entityMeta)) return true;
    }
    return false;
  }

  /**
   * Checks whether a subscriber listens to `entityMeta`.
   * @param {any} sub
   * @param {any} entityMeta
   */
  _subscriberMatches(sub, entityMeta) {
    if (typeof sub.listenTo !== 'function') return true;
    const targets = sub.listenTo();
    if (!targets) return true;
    const list = Array.isArray(targets) ? targets : [targets];
    return list.some((t) => {
      if (t === entityMeta || t === entityMeta.source || t === entityMeta.target) return true;
      if (typeof t === 'string') return t === entityMeta.name || t === entityMeta.table;
      try {
        return resolveEntityMetadata(t, this.namingStrategy).table === entityMeta.table;
      } catch {
        return false;
      }
    });
  }

  /**
   * Invokes matching entity subscribers for a lifecycle event.
   * @param {string} hookName
   * @param {any} entityMeta
   * @param {any} entity
   * @param {EntityManager} manager
   * @param {any} [criteria]
   */
  async _emitSubscriber(hookName, entityMeta, entity, manager, criteria) {
    for (const sub of this.subscribers) {
      if (typeof sub?.[hookName] !== 'function') continue;
      if (!this._subscriberMatches(sub, entityMeta)) continue;
      await sub[hookName]({
        entity,
        metadata: entityMeta,
        entityMeta,
        manager,
        dataSource: this,
        criteria,
      });
    }
  }

  /**
   * Returns a serializable graph of all registered entities, columns, relations, and indexes
   * for `@nulweld/devtools` and `@nulweld/admin`.
   */
  getEntityGraph() {
    return {
      dataSource: this.name,
      dialect: this.dialect.name,
      entities: this._entitiesList.map((m) => m.describe()),
    };
  }

  async [Symbol.asyncDispose]() {
    await this.destroy();
  }

  [Symbol.dispose]() {
    this._initialized = false;
    if (typeof this.driver?.[Symbol.dispose] === 'function') {
      this.driver[Symbol.dispose]();
    } else if (typeof this.driver?.close === 'function') {
      this.driver.close();
    }
  }
}

/**
 * Factory helper for creating a DataSource.
 * @param {ConstructorParameters<typeof DataSource>[0]} options
 */
export function createDataSource(options) {
  return new DataSource(options);
}
