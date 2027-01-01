// @ts-check
import { DatabaseSync } from 'node:sqlite';
import { types } from 'node:util';
import { SqliteDialect } from '../dialects/sqlite-dialect.js';
import { QueryError, TransactionError } from '../errors.js';
import { assertSafeIdentifier, assertSafeKey } from '../utils.js';

/**
 * Normalizes JS parameters into SQLite-compatible binding values.
 * node:sqlite accepts null, number, bigint, string, Uint8Array/Buffer.
 * @param {unknown[] | undefined} params
 * @returns {any[]}
 */
function normalizeSqliteParams(params) {
  if (!params || params.length === 0) return [];
  const out = new Array(params.length);
  for (let i = 0; i < params.length; i += 1) {
    const v = params[i];
    if (v === undefined || v === null) {
      out[i] = null;
    } else if (typeof v === 'boolean') {
      out[i] = v ? 1 : 0;
    } else if (types.isDate(v)) {
      if (Number.isNaN(v.getTime())) {
        throw new RangeError('Cannot encode invalid Date parameter');
      }
      out[i] = v.toISOString();
    } else if (typeof v === 'number') {
      // node:sqlite binds JS number as REAL (double) (nodejs/node#63826).
      // Bind safe integers (excluding -0) as BigInt so SQLite preserves INTEGER storage class
      // (typeof(?), integer division, json_object); setReadBigInts(true) + normalizeSafeBigInt
      // transparently returns safe integers as JS number on read.
      out[i] = Number.isSafeInteger(v) && !Object.is(v, -0) ? BigInt(v) : v;
    } else if (typeof v === 'bigint' || typeof v === 'string' || ArrayBuffer.isView(v)) {
      out[i] = v;
    } else if (types.isArrayBuffer(v)) {
      out[i] = new Uint8Array(v);
    } else if (typeof v === 'object') {
      out[i] = JSON.stringify(v);
    } else {
      out[i] = String(v);
    }
  }
  return out;
}

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Converts a safe-range BigInt into a JS number; leaves out-of-range 64-bit BigInts intact.
 * @template T
 * @param {T} val
 * @returns {T | number}
 */
function normalizeSafeBigInt(val) {
  if (typeof val === 'bigint' && val >= MIN_SAFE_BIGINT && val <= MAX_SAFE_BIGINT) {
    return Number(val);
  }
  return val;
}

/**
 * Strips leading whitespace and SQL comments (`-- ...` and `/* ... *\/`) from a SQL string.
 * @param {string} sql
 * @returns {string}
 */
function stripLeadingSqlComments(sql) {
  let s = sql;
  while (true) {
    s = s.trimStart();
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n');
      if (nl === -1) return '';
      s = s.slice(nl + 1);
      continue;
    }
    if (s.startsWith('/*')) {
      const end = s.indexOf('*/', 2);
      if (end === -1) return '';
      s = s.slice(end + 2);
      continue;
    }
    return s;
  }
}

/**
 * Returns true if the SQL statement alters schema/attached DBs and should invalidate cached statements.
 * @param {string} sql
 * @returns {boolean}
 */
function shouldInvalidateStmtCache(sql) {
  const leading = stripLeadingSqlComments(sql);
  return /^(?:CREATE|ALTER|DROP|ATTACH|DETACH|VACUUM)(?:\s|;|$)/i.test(leading);
}

/**
 * Create a QueryError representing an aborted SQLite operation.
 * @param {AbortSignal} signal
 * @param {string} [sql]
 * @param {unknown[]} [params]
 * @returns {QueryError}
 */
function toSqliteAbortError(signal, sql, params) {
  const message =
    signal.reason instanceof Error
      ? signal.reason.message
      : typeof signal.reason === 'string'
        ? signal.reason
        : 'Query aborted via AbortSignal';
  return new QueryError(message, { sql, params, cause: signal.reason });
}

/**
 * Converts a node:sqlite null-prototype row object into a safe standard plain object.
 * Safe-range BigInts become JS numbers; out-of-range 64-bit BigInts stay exact BigInts.
 * @param {Record<string, unknown>} rawRow
 * @returns {Record<string, unknown>}
 */
function normalizeRow(rawRow) {
  /** @type {Record<string, unknown>} */
  const row = {};
  for (const key of Object.keys(rawRow)) {
    assertSafeKey(key);
    row[key] = normalizeSafeBigInt(rawRow[key]);
  }
  return row;
}

/**
 * Connection wrapper implementing DriverConnection for SqliteDriver.
 */
class SqliteConnection {
  /**
   * @param {SqliteDriver} driver
   */
  constructor(driver) {
    this._driver = driver;
    this._released = false;
    this._inTransaction = false;
  }

  _assertOpen() {
    if (this._released) {
      throw new TransactionError('Cannot use a released SQLite connection.');
    }
  }

  /**
   * @param {string} sql
   * @param {unknown[]} [params]
   * @param {Record<string, unknown>} [opts]
   */
  async query(sql, params = [], opts = {}) {
    this._assertOpen();
    return this._driver._runQueryDirect(sql, params, opts);
  }

  /**
   * @param {string} sql
   * @param {unknown[]} [params]
   * @param {Record<string, unknown>} [opts]
   */
  async execute(sql, params = [], opts = {}) {
    this._assertOpen();
    return this._driver._runExecuteDirect(sql, params, opts);
  }

  /**
   * @param {{ immediate?: boolean }} [opts]
   */
  async begin(opts = {}) {
    this._assertOpen();
    this._driver._execRaw(opts?.immediate ? 'BEGIN IMMEDIATE' : 'BEGIN');
    this._inTransaction = true;
  }

  async commit() {
    this._assertOpen();
    this._driver._execRaw('COMMIT');
    this._inTransaction = false;
  }

  async rollback() {
    this._assertOpen();
    try {
      this._driver._execRaw('ROLLBACK');
    } finally {
      this._inTransaction = false;
    }
  }

  /**
   * @param {string} name
   */
  async savepoint(name) {
    this._assertOpen();
    const safe = assertSafeIdentifier(name);
    this._driver._execRaw(`SAVEPOINT ${this._driver.dialect.quoteIdent(safe)}`);
  }

  /**
   * @param {string} name
   */
  async releaseSavepoint(name) {
    this._assertOpen();
    const safe = assertSafeIdentifier(name);
    this._driver._execRaw(`RELEASE SAVEPOINT ${this._driver.dialect.quoteIdent(safe)}`);
  }

  /**
   * @param {string} name
   */
  async rollbackToSavepoint(name) {
    this._assertOpen();
    const safe = assertSafeIdentifier(name);
    this._driver._execRaw(`ROLLBACK TO SAVEPOINT ${this._driver.dialect.quoteIdent(safe)}`);
  }

  async [Symbol.asyncDispose]() {
    if (!this._released) {
      this._driver.releaseConnection(this);
    }
  }

  [Symbol.dispose]() {
    if (!this._released) {
      this._driver.releaseConnection(this);
    }
  }
}

/**
 * Built-in zero-dependency SQLite driver backed by Node's native `node:sqlite` (`DatabaseSync`).
 * Supports `:memory:` and persistent file databases (WAL mode, foreign keys, busy timeout, LRU prepared statement cache).
 */
export class SqliteDriver {
  /**
   * @param {{
   *   database?: string,
   *   filename?: string,
   *   wal?: boolean,
   *   foreignKeys?: boolean,
   *   busyTimeoutMs?: number,
   *   maxCachedStatements?: number,
   *   maxPreparedStatements?: number,
   *   acquireTimeoutMs?: number,
   * }} [options]
   */
  constructor(options = {}) {
    const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
    if (typeof busyTimeoutMs !== 'number' || !Number.isFinite(busyTimeoutMs) || busyTimeoutMs < 0) {
      throw new RangeError(`Invalid SQLite busyTimeoutMs: ${busyTimeoutMs}`);
    }
    const maxCachedStatements = options.maxCachedStatements ?? options.maxPreparedStatements ?? 256;
    if (
      typeof maxCachedStatements !== 'number' ||
      !Number.isFinite(maxCachedStatements) ||
      !Number.isInteger(maxCachedStatements) ||
      maxCachedStatements < 0
    ) {
      throw new RangeError(`Invalid SQLite maxCachedStatements: ${maxCachedStatements}`);
    }
    const acquireTimeoutMs = options.acquireTimeoutMs ?? 30_000;
    if (typeof acquireTimeoutMs !== 'number' || !Number.isFinite(acquireTimeoutMs) || acquireTimeoutMs < 0) {
      throw new RangeError(`Invalid SQLite acquireTimeoutMs: ${acquireTimeoutMs}`);
    }
    this.options = {
      database: options.database ?? options.filename ?? ':memory:',
      wal: options.wal ?? true,
      foreignKeys: options.foreignKeys ?? true,
      busyTimeoutMs,
      maxCachedStatements,
      acquireTimeoutMs,
    };
    this.dialect = new SqliteDialect();
    /** @type {DatabaseSync | null} */
    this._db = null;
    /** @type {any} */
    this._totalChangesStmt = null;
    /** @type {Map<string, any>} */
    this._stmtCache = new Map();
    /** @type {boolean} */
    this._locked = false;
    /** @type {Array<{ resolve: (conn: SqliteConnection) => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout> | null, cleanupSignal?: () => void, signal?: AbortSignal, settled: boolean }>} */
    this._waitQueue = [];
  }

  get isConnected() {
    return this._db !== null;
  }

  /**
   * Returns current number of cached prepared statements.
   */
  get statementCacheSize() {
    return this._stmtCache.size;
  }

  /**
   * Opens the SQLite database and configures recommended pragmas.
   */
  async connect() {
    if (this._db) return;
    const dbPath = this.options.database;
    if (!Number.isFinite(this.options.busyTimeoutMs) || this.options.busyTimeoutMs < 0) {
      throw new RangeError(`Invalid SQLite busyTimeoutMs: ${this.options.busyTimeoutMs}`);
    }
    const db = new DatabaseSync(dbPath);
    try {
      // Explicitly apply both ON and OFF because node:sqlite compiles with SQLITE_DEFAULT_FOREIGN_KEYS=1.
      db.exec(this.options.foreignKeys ? 'PRAGMA foreign_keys = ON' : 'PRAGMA foreign_keys = OFF');
      if (this.options.busyTimeoutMs > 0) {
        db.exec(`PRAGMA busy_timeout = ${Math.trunc(this.options.busyTimeoutMs)}`);
      }
      const isMemory =
        dbPath === ':memory:' ||
        dbPath.startsWith('file::memory:') ||
        (dbPath.startsWith('file:') && /[?&]mode=memory(?:&|$)/i.test(dbPath));
      if (!isMemory && this.options.wal) {
        db.exec('PRAGMA journal_mode = WAL');
      }
      const totalChangesStmt = db.prepare('SELECT total_changes() AS tc');
      if (typeof totalChangesStmt.setReadBigInts === 'function') {
        totalChangesStmt.setReadBigInts(true);
      }
      this._totalChangesStmt = totalChangesStmt;
      this._db = db;
    } catch (err) {
      this._totalChangesStmt = null;
      try {
        db.close();
      } catch {
        // Ignore secondary close failure
      }
      throw err;
    }
  }

  /**
   * Closes the SQLite database and clears the prepared statement cache.
   */
  async close() {
    this._closeSync();
  }

  /**
   * Synchronous close helper for [Symbol.dispose]().
   */
  _closeSync() {
    this._stmtCache.clear();
    this._totalChangesStmt = null;
    if (this._db) {
      try {
        this._db.close();
      } finally {
        this._db = null;
      }
    }
    this._locked = false;
    const closeErr = new QueryError('SqliteDriver has been closed.');
    const queued = this._waitQueue.splice(0);
    for (const waiter of queued) {
      if (!waiter.settled) {
        waiter.settled = true;
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.cleanupSignal?.();
        waiter.reject(closeErr);
      }
    }
  }

  /**
   * Ensures database is connected before executing SQL.
   * @returns {DatabaseSync}
   */
  _requireDb() {
    if (!this._db) {
      throw new QueryError('SqliteDriver is not connected. Call connect() or dataSource.initialize() first.');
    }
    return this._db;
  }

  /**
   * Retrieves or compiles an LRU-cached prepared statement.
   * @param {string} sql
   * @returns {any}
   */
  _prepare(sql) {
    const db = this._requireDb();
    const cached = this._stmtCache.get(sql);
    if (cached) {
      // Refresh LRU order
      this._stmtCache.delete(sql);
      this._stmtCache.set(sql, cached);
      return cached;
    }
    const stmt = db.prepare(sql);
    if (typeof stmt.setReadBigInts === 'function') {
      stmt.setReadBigInts(true);
    }
    if (this.options.maxCachedStatements > 0) {
      if (this._stmtCache.size >= this.options.maxCachedStatements) {
        const oldestKey = this._stmtCache.keys().next().value;
        if (oldestKey !== undefined) {
          this._stmtCache.delete(oldestKey);
        }
      }
      this._stmtCache.set(sql, stmt);
    }
    return stmt;
  }

  /**
   * Clears cached prepared statements (e.g., after DDL schema alterations).
   */
  clearStatementCache() {
    this._stmtCache.clear();
  }

  /**
   * Executes a raw non-parameterized SQL statement (e.g., BEGIN/COMMIT/DDL).
   * @param {string} sql
   */
  _execRaw(sql) {
    const db = this._requireDb();
    try {
      db.exec(sql);
      if (shouldInvalidateStmtCache(sql)) {
        this._stmtCache.clear();
      }
    } catch (err) {
      throw new QueryError(`SQLite error: ${err instanceof Error ? err.message : String(err)}`, {
        sql,
        params: [],
        cause: err,
      });
    }
  }

  /**
   * Returns SQLite's cumulative connection-wide `total_changes()` count so non-DML statements
   * (DDL, PRAGMA, SELECT) never report stale `changes` from a prior write (nodejs/node#59764).
   * @returns {bigint}
   */
  _getTotalChanges() {
    if (!this._totalChangesStmt) return 0n;
    const row = this._totalChangesStmt.get();
    return row ? BigInt(row.tc ?? 0) : 0n;
  }

  /**
   * Internal query execution without acquiring the connection mutex (used by active connections & top-level queries).
   * @param {string} sql
   * @param {unknown[]} [params]
   * @param {Record<string, unknown>} [opts]
   * @returns {{ rows: Record<string, unknown>[], rowCount: number, insertId?: number | bigint, fields?: Array<{ name: string, type: string | null }> }}
   */
  _runQueryDirect(sql, params = [], opts = {}) {
    if (opts && /** @type {any} */ (opts).signal?.aborted) {
      throw toSqliteAbortError(/** @type {any} */ (opts).signal, sql, params);
    }
    const bound = normalizeSqliteParams(params);
    try {
      const stmt = this._prepare(sql);
      const cols = typeof stmt.columns === 'function' ? stmt.columns() : [];
      if (cols.length > 0) {
        const rawRows = stmt.all(...bound);
        const rows = rawRows.map((r) => normalizeRow(/** @type {Record<string, unknown>} */ (r)));
        const fields = cols.map((c) => ({ name: c.name, type: c.type ?? null }));
        return { rows, rowCount: rows.length, fields };
      }
      const totalBefore = this._getTotalChanges();
      const info = stmt.run(...bound);
      const totalAfter = this._getTotalChanges();
      const modified = totalAfter !== totalBefore;
      const rowCount = modified ? Number(info.changes ?? 0) : 0;
      const insertId = modified ? normalizeSafeBigInt(info.lastInsertRowid) : 0;
      // Clear cache after DDL/ATTACH/DETACH/VACUUM changes so SQLite schema cookies stay fresh
      if (shouldInvalidateStmtCache(sql)) {
        this._stmtCache.clear();
      }
      return { rows: [], rowCount, insertId, fields: [] };
    } catch (err) {
      throw new QueryError(`SQLite query failed: ${err instanceof Error ? err.message : String(err)}`, {
        sql,
        params,
        cause: err,
      });
    }
  }

  /**
   * Internal execute helper returning `{ rowCount, insertId }`.
   * @param {string} sql
   * @param {unknown[]} [params]
   * @param {Record<string, unknown>} [opts]
   * @returns {{ rowCount: number, insertId?: number | bigint }}
   */
  _runExecuteDirect(sql, params = [], opts = {}) {
    if (opts && /** @type {any} */ (opts).signal?.aborted) {
      throw toSqliteAbortError(/** @type {any} */ (opts).signal, sql, params);
    }
    const bound = normalizeSqliteParams(params);
    try {
      const stmt = this._prepare(sql);
      const totalBefore = this._getTotalChanges();
      const info = stmt.run(...bound);
      const totalAfter = this._getTotalChanges();
      const modified = totalAfter !== totalBefore;
      if (shouldInvalidateStmtCache(sql)) {
        this._stmtCache.clear();
      }
      return {
        rowCount: modified ? Number(info.changes ?? 0) : 0,
        insertId: modified ? normalizeSafeBigInt(info.lastInsertRowid) : 0,
      };
    } catch (err) {
      throw new QueryError(`SQLite execute failed: ${err instanceof Error ? err.message : String(err)}`, {
        sql,
        params,
        cause: err,
      });
    }
  }

  /**
   * Executes a parameterized query.
   * @param {string} sql
   * @param {unknown[]} [params]
   * @param {Record<string, unknown>} [opts]
   */
  async query(sql, params = [], opts = {}) {
    if (opts && /** @type {any} */ (opts).signal?.aborted) {
      throw toSqliteAbortError(/** @type {any} */ (opts).signal, sql, params);
    }
    if (!this._locked) {
      return this._runQueryDirect(sql, params, opts);
    }
    const conn = await this.acquireConnection(opts);
    try {
      return await conn.query(sql, params, opts);
    } finally {
      this.releaseConnection(conn);
    }
  }

  /**
   * Executes a parameterized non-SELECT statement.
   * @param {string} sql
   * @param {unknown[]} [params]
   * @param {Record<string, unknown>} [opts]
   */
  async execute(sql, params = [], opts = {}) {
    if (opts && /** @type {any} */ (opts).signal?.aborted) {
      throw toSqliteAbortError(/** @type {any} */ (opts).signal, sql, params);
    }
    if (!this._locked) {
      return this._runExecuteDirect(sql, params, opts);
    }
    const conn = await this.acquireConnection(opts);
    try {
      return await conn.execute(sql, params, opts);
    } finally {
      this.releaseConnection(conn);
    }
  }

  /**
   * Hands off lock ownership directly to the next unsettled queued waiter in FIFO order,
   * preventing synchronous lock-barging/starvation. Clears `_locked` only when no waiter remains.
   */
  _wakeNextWaiter() {
    while (this._waitQueue.length > 0) {
      const next = this._waitQueue.shift();
      if (!next || next.settled) continue;
      next.settled = true;
      if (next.timer) clearTimeout(next.timer);
      next.cleanupSignal?.();
      if (!this._db) {
        next.reject(new QueryError('SqliteDriver has been closed.'));
        continue;
      }
      if (next.signal?.aborted) {
        next.reject(toSqliteAbortError(next.signal));
        continue;
      }
      this._locked = true;
      next.resolve(new SqliteConnection(this));
      return;
    }
    this._locked = false;
  }

  /**
   * Acquires exclusive access to the SQLite connection (serializing concurrent transactions in FIFO order).
   * @param {{ signal?: AbortSignal, acquireTimeoutMs?: number }} [opts]
   * @returns {Promise<SqliteConnection>}
   */
  async acquireConnection(opts = {}) {
    this._requireDb();
    const signal = opts?.signal;
    if (signal?.aborted) {
      throw toSqliteAbortError(signal);
    }
    const timeoutMs =
      opts?.acquireTimeoutMs !== undefined ? opts.acquireTimeoutMs : this.options.acquireTimeoutMs;
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new RangeError(`Invalid SQLite acquireTimeoutMs: ${timeoutMs}`);
    }

    if (!this._locked) {
      this._locked = true;
      return new SqliteConnection(this);
    }

    const conn = await new Promise((resolve, reject) => {
      /** @type {{ resolve: (conn: SqliteConnection) => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout> | null, cleanupSignal?: () => void, signal?: AbortSignal, settled: boolean }} */
      const waiter = {
        resolve,
        reject,
        timer: null,
        signal,
        settled: false,
      };
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          waiter.cleanupSignal?.();
          const idx = this._waitQueue.indexOf(waiter);
          if (idx !== -1) this._waitQueue.splice(idx, 1);
          reject(new QueryError(`SQLite connection acquire timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      if (signal) {
        const onAbort = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          if (waiter.timer) clearTimeout(waiter.timer);
          const idx = this._waitQueue.indexOf(waiter);
          if (idx !== -1) this._waitQueue.splice(idx, 1);
          reject(toSqliteAbortError(signal));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanupSignal = () => signal.removeEventListener('abort', onAbort);
      }
      this._waitQueue.push(waiter);
    });

    if (!this._db) {
      this.releaseConnection(conn);
      this._requireDb();
    }
    if (signal?.aborted) {
      this.releaseConnection(conn);
      throw toSqliteAbortError(signal);
    }
    return conn;
  }

  /**
   * Releases an acquired connection and hands off lock ownership directly to the next FIFO waiter.
   * @param {SqliteConnection} conn
   */
  releaseConnection(conn) {
    if (!conn || conn._released) return;
    if (conn._inTransaction) {
      conn._inTransaction = false;
      try {
        if (this._db) {
          this._execRaw('ROLLBACK');
        }
      } catch {
        // Ignore if SQLite already auto-rolled-back
      }
    }
    conn._released = true;
    this._wakeNextWaiter();
  }

  /**
   * Pings the SQLite database.
   * @returns {Promise<boolean>}
   */
  async ping() {
    if (!this._db) return false;
    try {
      const res = await this.query('SELECT 1 AS ok');
      return res.rows.length === 1 && Number(res.rows[0].ok) === 1;
    } catch {
      return false;
    }
  }

  async [Symbol.asyncDispose]() {
    await this.close();
  }

  [Symbol.dispose]() {
    this._closeSync();
  }
}

/**
 * Factory for SqliteDriver.
 * @param {ConstructorParameters<typeof SqliteDriver>[0]} [options]
 * @returns {SqliteDriver}
 */
export function createSqliteDriver(options = {}) {
  return new SqliteDriver(options);
}
