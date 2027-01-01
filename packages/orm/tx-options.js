// @ts-check
/**
 * Shared transaction option helpers (isolation level, READ ONLY, retry classification).
 */

const ALLOWED = new Set(['READ UNCOMMITTED', 'READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE']);

/**
 * Normalizes `{ isolationLevel?, readOnly? }` transaction options. Accepts `read_committed`,
 * `READ-COMMITTED`, etc. Throws on unknown levels so no raw text ever reaches SQL.
 * @param {{ isolationLevel?: string, readOnly?: boolean } | undefined} opts
 * @returns {{ level: string | null, readOnly: boolean }}
 */
export function normalizeTransactionOptions(opts) {
  let level = null;
  if (opts?.isolationLevel) {
    level = String(opts.isolationLevel).toUpperCase().trim().replace(/[\s_-]+/g, ' ');
    if (!ALLOWED.has(level)) {
      throw new Error(`Invalid transaction isolation level: ${opts.isolationLevel}`);
    }
  }
  return { level, readOnly: opts?.readOnly === true };
}

/** Max retries allowed by the transaction runner (hard cap). */
export const MAX_TRANSACTION_RETRIES = 3;

const RETRY_MYSQL_ERRNO = new Set([1213, 1205]);
const RETRY_MYSQL_CODES = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);
// 40P01 deadlock_detected, 40001 serialization_failure, 55P03 lock_not_available
const RETRY_PG_CODES = new Set(['40P01', '40001', '55P03']);

/**
 * True for MySQL deadlock (1213) / lock-wait timeout (1205) and the PostgreSQL
 * deadlock (40P01), serialization failure (40001) and lock_not_available (55P03) errors.
 * Walks `err.cause`.
 * @param {any} err
 * @returns {boolean}
 */
export function isRetryableTransactionError(err) {
  for (let e = err, depth = 0; e && depth < 5; e = e.cause, depth++) {
    if (RETRY_MYSQL_ERRNO.has(Number(e.errno))) return true;
    if (typeof e.code === 'string' && (RETRY_MYSQL_CODES.has(e.code) || RETRY_PG_CODES.has(e.code))) {
      return true;
    }
    if (typeof e.sqlState === 'string' && RETRY_PG_CODES.has(e.sqlState) && e.sqlState !== '55P03') {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the `retry` transaction option: `true`, a number of retries, or `{ retries?, baseDelayMs?, maxDelayMs? }`.
 * @param {any} retry
 * @returns {{ retries: number, baseDelayMs: number, maxDelayMs: number } | null}
 */
export function resolveRetryOptions(retry) {
  if (!retry) return null;
  const o = typeof retry === 'number' ? { retries: retry } : retry === true ? {} : retry;
  const retries = Math.min(MAX_TRANSACTION_RETRIES, Math.max(0, Math.trunc(Number(o.retries ?? MAX_TRANSACTION_RETRIES))));
  if (!retries) return null;
  const rawBase = Number(o.baseDelayMs ?? 25);
  const baseDelayMs = Number.isFinite(rawBase) ? Math.max(0, rawBase) : 25;
  const rawMax = Number(o.maxDelayMs ?? 500);
  const maxDelayMs = Number.isFinite(rawMax) ? Math.max(baseDelayMs, rawMax) : Math.max(baseDelayMs, 500);
  return { retries, baseDelayMs, maxDelayMs };
}

/**
 * Full-jitter backoff delay for the given zero-based retry attempt.
 * @param {{ baseDelayMs: number, maxDelayMs: number }} r
 * @param {number} attempt
 */
export function jitteredDelay(r, attempt) {
  return Math.floor(Math.random() * Math.min(r.maxDelayMs, r.baseDelayMs * 2 ** attempt));
}
