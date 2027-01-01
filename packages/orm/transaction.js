// @ts-check
import { TransactionError } from './errors.js';

/**
 * Explicit disposable transaction handle returned by `dataSource.beginTransaction()`.
 * Supports Node 24 `await using tx = await dataSource.beginTransaction()` as well as
 * manual `try { ... await tx.commit(); } finally { await tx[Symbol.asyncDispose](); }`.
 * Automatically rolls back on dispose if neither `commit()` nor `rollback()` was called.
 */
export class TransactionHandle {
  /**
   * @param {any} dataSource
   * @param {any} conn
   * @param {any} manager
   * @param {() => void | Promise<void>} releaseFn
   */
  constructor(dataSource, conn, manager, releaseFn) {
    this._dataSource = dataSource;
    this._conn = conn;
    /** @type {any} */
    this.manager = manager;
    this._releaseFn = releaseFn;
    /** @type {'active' | 'committing' | 'committed' | 'rolled_back'} */
    this._state = 'active';
  }

  get isActive() {
    return this._state === 'active';
  }

  get status() {
    return this._state;
  }

  /**
   * Returns a Repository<T> bound exclusively to this transaction handle.
   * @param {any} entity
   */
  getRepository(entity) {
    return this.manager.getRepository(entity);
  }

  /**
   * Executes a query on this transaction connection.
   * @param {any} sqlOrFragment
   * @param {unknown[]} [params]
   * @param {Record<string, unknown>} [opts]
   */
  async query(sqlOrFragment, params, opts) {
    if (this._state !== 'active') {
      throw new TransactionError(`Cannot query on a ${this._state} transaction.`);
    }
    return this.manager.query(sqlOrFragment, params, opts);
  }

  /**
   * Executes a statement on this transaction connection.
   * @param {any} sqlOrFragment
   * @param {unknown[]} [params]
   * @param {Record<string, unknown>} [opts]
   */
  async execute(sqlOrFragment, params, opts) {
    if (this._state !== 'active') {
      throw new TransactionError(`Cannot execute on a ${this._state} transaction.`);
    }
    return this.manager.execute(sqlOrFragment, params, opts);
  }

  /**
   * Runs `fn` inside a nested SQL SAVEPOINT on this transaction handle.
   * Concurrent sibling savepoints serialize safely in call order.
   * @template R
   * @param {(manager: any) => Promise<R>} fn
   * @returns {Promise<R>}
   */
  async transaction(fn) {
    if (this._state !== 'active') {
      throw new TransactionError(`Cannot start a nested savepoint on a ${this._state} transaction.`);
    }
    return this.manager.transaction(fn);
  }

  /**
   * Commits the transaction and releases the underlying driver connection.
   * If `COMMIT` fails (e.g., deferred FK violation or SQLITE_BUSY), attempts `ROLLBACK`
   * before releasing the connection so pools and SQLite are never left in a dirty transaction state.
   */
  async commit() {
    if (this._state !== 'active') {
      throw new TransactionError(`Cannot commit transaction: already ${this._state}.`);
    }
    this._state = 'committing';
    let commitErr = null;
    try {
      await this._conn.commit();
      this._state = 'committed';
    } catch (err) {
      commitErr = err;
      this._state = 'rolled_back';
      try {
        await this._conn.rollback();
      } catch {
        // Ignore rollback failure if DB already aborted the transaction on commit error
      }
      throw err;
    } finally {
      this.manager?._invalidate?.();
      try {
        await this._releaseFn();
      } catch (releaseErr) {
        if (!commitErr) throw releaseErr;
      }
    }
  }

  /**
   * Rolls back the transaction and releases the underlying driver connection.
   */
  async rollback() {
    if (this._state === 'committing') {
      throw new TransactionError('Cannot rollback transaction: commit is already in progress.');
    }
    if (this._state !== 'active') {
      return;
    }
    this._state = 'rolled_back';
    let rollbackErr = null;
    try {
      await this._conn.rollback();
    } catch (err) {
      rollbackErr = err;
      throw err;
    } finally {
      this.manager?._invalidate?.();
      try {
        await this._releaseFn();
      } catch (releaseErr) {
        if (!rollbackErr) throw releaseErr;
      }
    }
  }

  /**
   * Node 24 `await using` hook: automatically rolls back if still active (e.g. error thrown or early return).
   */
  async [Symbol.asyncDispose]() {
    if (this._state === 'active') {
      await this.rollback();
    }
  }

  /**
   * Synchronous `using` fallback hook: triggers rollback and releases connection if still active.
   */
  [Symbol.dispose]() {
    if (this._state === 'active') {
      this._state = 'rolled_back';
      this.manager?._invalidate?.();
      try {
        const maybePromise = this._conn.rollback();
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise
            .then(
              () => this._releaseFn(),
              () => this._releaseFn()
            )
            .catch(() => {});
          return;
        }
      } catch {
        // ignore rollback error on sync dispose
      }
      try {
        const rel = this._releaseFn();
        if (rel && typeof rel.catch === 'function') {
          rel.catch(() => {});
        }
      } catch {
        // ignore release error on sync dispose
      }
    }
  }
}
