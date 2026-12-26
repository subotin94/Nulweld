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
    /** @type {'active' | 'committed' | 'rolled_back'} */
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
   * Commits the transaction and releases the underlying driver connection.
   */
  async commit() {
    if (this._state !== 'active') {
      throw new TransactionError(`Cannot commit transaction: already ${this._state}.`);
    }
    this._state = 'committed';
    try {
      await this._conn.commit();
    } finally {
      await this._releaseFn();
    }
  }

  /**
   * Rolls back the transaction and releases the underlying driver connection.
   */
  async rollback() {
    if (this._state !== 'active') {
      return;
    }
    this._state = 'rolled_back';
    try {
      await this._conn.rollback();
    } finally {
      await this._releaseFn();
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
      try {
        const maybePromise = this._conn.rollback();
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(
            () => this._releaseFn(),
            () => this._releaseFn()
          );
          return;
        }
      } catch {
        // ignore rollback error on sync dispose
      }
      this._releaseFn();
    }
  }
}
