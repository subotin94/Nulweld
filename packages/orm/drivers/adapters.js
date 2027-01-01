// @ts-check
import { createPostgresDialect } from '../dialects/postgres-dialect.js';
import { createMysqlDialect } from '../dialects/mysql-dialect.js';
import { assertSafeIdentifier } from '../utils.js';

import { normalizeTransactionOptions } from '../tx-options.js';

/**
 * Adapts an external `pg.Pool` (or compatible object with `.query`, `.connect`, `.end`)
 * into a `@nulweld/orm` `DatabaseDriver` with zero static external dependencies.
 *
 * @param {any} pool
 * @param {{ dialect?: any }} [options]
 */
export function adaptPgPool(pool, options = {}) {
  if (!pool || typeof pool.query !== 'function') {
    throw new TypeError('adaptPgPool(pool) requires an object with a query(sql, params) method');
  }
  const dialect = options.dialect ?? createPostgresDialect();

  /** @param {any} client */
  function wrapClient(client) {
    const onClientError = () => {
      conn._broken = true;
    };
    const conn = {
      _released: false,
      _inTransaction: false,
      _broken: false,
      _rawClient: client,
      _detachErrorListener() {
        if (typeof client.removeListener === 'function') {
          client.removeListener('error', onClientError);
        } else if (typeof client.off === 'function') {
          client.off('error', onClientError);
        }
      },
      _assertActive() {
        if (this._released) {
          throw new Error('Cannot use a PostgreSQL connection after it has been released');
        }
      },
      async query(sql, params = []) {
        this._assertActive();
        const res = await client.query(sql, params);
        return {
          rows: res.rows ?? [],
          rowCount: res.rowCount ?? (res.rows ? res.rows.length : 0),
          fields: res.fields,
        };
      },
      async execute(sql, params = []) {
        this._assertActive();
        const res = await client.query(sql, params);
        return {
          rowCount: res.rowCount ?? 0,
        };
      },
      /** @param {{ isolationLevel?: string }} [beginOpts] */
      async begin(beginOpts) {
        this._assertActive();
        const { level, readOnly } = normalizeTransactionOptions(beginOpts);
        await client.query(['BEGIN', level ? `ISOLATION LEVEL ${level}` : '', readOnly ? 'READ ONLY' : ''].filter(Boolean).join(' '));
        this._inTransaction = true;
      },
      async commit() {
        this._assertActive();
        await client.query('COMMIT');
        this._inTransaction = false;
      },
      async rollback() {
        this._assertActive();
        try {
          await client.query('ROLLBACK');
        } catch (err) {
          this._broken = true;
          throw err;
        } finally {
          this._inTransaction = false;
        }
      },
      async savepoint(name) {
        this._assertActive();
        await client.query(`SAVEPOINT ${dialect.quoteIdent(assertSafeIdentifier(name))}`);
      },
      async releaseSavepoint(name) {
        this._assertActive();
        await client.query(`RELEASE SAVEPOINT ${dialect.quoteIdent(assertSafeIdentifier(name))}`);
      },
      async rollbackToSavepoint(name) {
        this._assertActive();
        await client.query(`ROLLBACK TO SAVEPOINT ${dialect.quoteIdent(assertSafeIdentifier(name))}`);
      },
      async [Symbol.asyncDispose]() {
        return driver.releaseConnection(this);
      },
    };
    if (typeof client.on === 'function') {
      client.on('error', onClientError);
    }
    return conn;
  }

  let closed = false;
  const driver = {
    dialect,
    async connect() {
      // External pool connects lazily or is already initialized
    },
    async close() {
      if (closed) return;
      closed = true;
      if (typeof pool.end === 'function') {
        await pool.end();
      }
    },
    async query(sql, params = []) {
      const res = await pool.query(sql, params);
      return {
        rows: res.rows ?? [],
        rowCount: res.rowCount ?? (res.rows ? res.rows.length : 0),
        fields: res.fields,
      };
    },
    async execute(sql, params = []) {
      const res = await pool.query(sql, params);
      return {
        rowCount: res.rowCount ?? 0,
      };
    },
    async acquireConnection() {
      if (typeof pool.connect !== 'function') {
        throw new TypeError('pg Pool does not expose connect() for transaction checkout');
      }
      const client = await pool.connect();
      return wrapClient(client);
    },
    releaseConnection(conn) {
      if (!conn || conn._released) return;
      conn._released = true;
      const raw = conn._rawClient;
      const detach = () => {
        if (typeof conn._detachErrorListener === 'function') {
          conn._detachErrorListener();
        }
      };
      if (!raw || typeof raw.release !== 'function') {
        detach();
        return;
      }
      if (conn._broken) {
        conn._inTransaction = false;
        detach();
        raw.release(true);
        return;
      }
      if (conn._inTransaction) {
        conn._inTransaction = false;
        return Promise.resolve()
          .then(() => raw.query('ROLLBACK'))
          .then(
            () => {
              const broken = Boolean(conn._broken);
              detach();
              if (broken) raw.release(true);
              else raw.release();
            },
            () => {
              conn._broken = true;
              detach();
              raw.release(true);
            }
          );
      }
      detach();
      raw.release();
    },
    async ping() {
      try {
        await pool.query('SELECT 1');
        return true;
      } catch {
        return false;
      }
    },
    async [Symbol.asyncDispose]() {
      await this.close();
    },
  };
  return driver;
}

/**
 * Adapts an external `mysql2/promise` Pool (or compatible object with `.execute`/`.query`, `.getConnection`, `.end`)
 * into a `@nulweld/orm` `DatabaseDriver` with zero static external dependencies.
 *
 * @param {any} pool
 * @param {{ dialect?: any }} [options]
 */
export function adaptMysql2Pool(pool, options = {}) {
  if (!pool || (typeof pool.execute !== 'function' && typeof pool.query !== 'function')) {
    throw new TypeError('adaptMysql2Pool(pool) requires an object with execute() or query()');
  }
  const dialect = options.dialect ?? createMysqlDialect();

  /**
   * @param {any} target
   * @param {string} sql
   * @param {unknown[]} params
   */
  async function runOn(target, sql, params) {
    const hasParams = Array.isArray(params) && params.length > 0;
    let boundParams = params;
    if (hasParams) {
      // mysql2 v3+ rejects `undefined` in execute() bind parameters (sidorares/node-mysql2#4122).
      // Normalize undefined (including sparse-array holes) -> null without mutating caller array
      // to match native Nulweld drivers.
      for (let i = 0; i < params.length; i++) {
        if (params[i] === undefined) {
          boundParams = Array.from(params, (v) => (v === undefined ? null : v));
          break;
        }
      }
    }
    const fn = hasParams
      ? typeof target.execute === 'function'
        ? target.execute.bind(target)
        : target.query.bind(target)
      : typeof target.query === 'function'
        ? target.query.bind(target)
        : target.execute.bind(target);
    const [result, fields] = await fn(sql, boundParams);
    if (Array.isArray(result)) {
      return { rows: result, rowCount: result.length, fields };
    }
    return {
      rows: [],
      rowCount: Number(result?.affectedRows ?? 0),
      insertId: result?.insertId,
      fields,
    };
  }

  /** @param {any} conn */
  function wrapConn(conn) {
    const onConnError = () => {
      wrapped._broken = true;
    };
    const wrapped = {
      _released: false,
      _inTransaction: false,
      _broken: false,
      _rawConn: conn,
      _detachErrorListener() {
        if (typeof conn.removeListener === 'function') {
          conn.removeListener('error', onConnError);
        } else if (typeof conn.off === 'function') {
          conn.off('error', onConnError);
        }
      },
      _assertActive() {
        if (this._released) {
          throw new Error('Cannot use a MySQL connection after it has been released');
        }
      },
      async query(sql, params = []) {
        this._assertActive();
        return runOn(conn, sql, params);
      },
      async execute(sql, params = []) {
        this._assertActive();
        const res = await runOn(conn, sql, params);
        return { rowCount: res.rowCount, insertId: res.insertId };
      },
      /** @param {{ isolationLevel?: string }} [beginOpts] */
      async begin(beginOpts) {
        this._assertActive();
        const { level, readOnly } = normalizeTransactionOptions(beginOpts);
        const modes = [level ? `ISOLATION LEVEL ${level}` : '', readOnly ? 'READ ONLY' : ''].filter(Boolean);
        if (modes.length) {
          await conn.query(`SET TRANSACTION ${modes.join(', ')}`);
        }
        try {
          if (typeof conn.beginTransaction === 'function') {
            await conn.beginTransaction();
          } else {
            await conn.query('START TRANSACTION');
          }
        } catch (err) {
          if (modes.length) {
            this._broken = true;
          }
          throw err;
        }
        this._inTransaction = true;
      },
      async commit() {
        this._assertActive();
        if (typeof conn.commit === 'function') {
          await conn.commit();
        } else {
          await conn.query('COMMIT');
        }
        this._inTransaction = false;
      },
      async rollback() {
        this._assertActive();
        try {
          if (typeof conn.rollback === 'function') {
            await conn.rollback();
          } else {
            await conn.query('ROLLBACK');
          }
        } catch (err) {
          this._broken = true;
          throw err;
        } finally {
          this._inTransaction = false;
        }
      },
      async savepoint(name) {
        this._assertActive();
        await conn.query(`SAVEPOINT ${dialect.quoteIdent(assertSafeIdentifier(name))}`);
      },
      async releaseSavepoint(name) {
        this._assertActive();
        await conn.query(`RELEASE SAVEPOINT ${dialect.quoteIdent(assertSafeIdentifier(name))}`);
      },
      async rollbackToSavepoint(name) {
        this._assertActive();
        await conn.query(`ROLLBACK TO SAVEPOINT ${dialect.quoteIdent(assertSafeIdentifier(name))}`);
      },
      async [Symbol.asyncDispose]() {
        return driver.releaseConnection(this);
      },
    };
    if (typeof conn.on === 'function') {
      conn.on('error', onConnError);
    }
    return wrapped;
  }

  let closed = false;
  const driver = {
    dialect,
    async connect() {
      // Pool connects lazily
    },
    async close() {
      if (closed) return;
      closed = true;
      if (typeof pool.end === 'function') {
        await pool.end();
      }
    },
    async query(sql, params = []) {
      return runOn(pool, sql, params);
    },
    async execute(sql, params = []) {
      const res = await runOn(pool, sql, params);
      return { rowCount: res.rowCount, insertId: res.insertId };
    },
    async acquireConnection() {
      if (typeof pool.getConnection !== 'function') {
        throw new TypeError('mysql2 Pool does not expose getConnection() for transaction checkout');
      }
      const conn = await pool.getConnection();
      return wrapConn(conn);
    },
    releaseConnection(conn) {
      if (!conn || conn._released) return;
      conn._released = true;
      const raw = conn._rawConn;
      const detach = () => {
        if (typeof conn._detachErrorListener === 'function') {
          conn._detachErrorListener();
        }
      };
      if (!raw || (typeof raw.release !== 'function' && typeof raw.destroy !== 'function')) {
        detach();
        return;
      }
      const destroyOrRelease = () => {
        detach();
        if (typeof raw.destroy === 'function') raw.destroy();
        else if (typeof raw.release === 'function') raw.release();
      };
      if (conn._broken) {
        conn._inTransaction = false;
        destroyOrRelease();
        return;
      }
      if (conn._inTransaction) {
        conn._inTransaction = false;
        const doRollback = typeof raw.rollback === 'function'
          ? () => raw.rollback()
          : () => raw.query('ROLLBACK');
        return Promise.resolve()
          .then(doRollback)
          .then(
            () => {
              if (conn._broken) {
                destroyOrRelease();
              } else {
                detach();
                raw.release();
              }
            },
            () => {
              conn._broken = true;
              destroyOrRelease();
            }
          );
      }
      detach();
      raw.release();
    },
    async ping() {
      try {
        await runOn(pool, 'SELECT 1', []);
        return true;
      } catch {
        return false;
      }
    },
    async [Symbol.asyncDispose]() {
      await this.close();
    },
  };
  return driver;
}

export const createPgPoolDriver = adaptPgPool;
export const createMysql2Driver = adaptMysql2Pool;
