// @ts-check
/**
 * `SchedulerModule` & `SchedulerService` — Fixed intervals and standard 5-field cron jobs
 * (`minute hour dayOfMonth month dayOfWeek`) with `AbortSignal` shutdown cancellation
 * and non-overlapping execution (`allowOverlap: false` default).
 * Zero external dependencies.
 */

import { createToken } from './di.js';
import { defineModule } from './module.js';

export const SCHEDULER_OPTIONS = createToken('SCHEDULER_OPTIONS');
const MAX_TIMER_MS = 2_147_483_647;

const CRON_ALIASES = Object.freeze(
  Object.assign(Object.create(null), {
    '@yearly': '0 0 1 1 *',
    '@annually': '0 0 1 1 *',
    '@monthly': '0 0 1 * *',
    '@weekly': '0 0 * * 0',
    '@daily': '0 0 * * *',
    '@midnight': '0 0 * * *',
    '@hourly': '0 * * * *',
  })
);

/**
 * Parse a single 5-field cron segment (`*`, `* /5`, `1,15`, `1-5`, `1-10/2`).
 * @param {string} field
 * @param {number} min
 * @param {number} max
 * @param {string} label
 * @param {boolean} [mapSevenToZero]
 * @returns {{ values: Set<number>, wildcard: boolean }}
 */
function parseCronField(field, min, max, label, mapSevenToZero = false) {
  const trimmed = String(field || '').trim();
  if (!trimmed) {
    throw new TypeError(`Empty cron field for ${label}`);
  }
  const wildcard = trimmed === '*';
  /** @type {Set<number>} */
  const values = new Set();

  const normalizeNum = (n) => (mapSevenToZero && n === 7 ? 0 : n);

  for (const part of trimmed.split(',')) {
    const [rangePart, stepPart] = part.split('/');
    if (part.split('/').length > 2) {
      throw new TypeError(`Invalid cron expression segment "${part}" in ${label}`);
    }

    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) {
        throw new TypeError(`Invalid cron step "${stepPart}" in ${label}`);
      }
      step = Number.parseInt(stepPart, 10);
      if (step <= 0) {
        throw new TypeError(`Cron step must be > 0 in ${label}`);
      }
    }

    if (rangePart === '*') {
      for (let v = min; v <= max; v += step) {
        values.add(normalizeNum(v));
      }
      continue;
    }

    if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) {
        throw new TypeError(`Invalid cron range "${rangePart}" in ${label}`);
      }
      const start = Number.parseInt(bounds[0], 10);
      const end = Number.parseInt(bounds[1], 10);
      const upperLimit = mapSevenToZero ? 7 : max;
      if (start < min || end > upperLimit || start > end) {
        throw new TypeError(`Cron range "${rangePart}" out of bounds [${min}-${upperLimit}] in ${label}`);
      }
      for (let v = start; v <= end; v += step) {
        values.add(normalizeNum(v));
      }
      continue;
    }

    if (!/^\d+$/.test(rangePart)) {
      throw new TypeError(`Invalid cron value "${rangePart}" in ${label}`);
    }
    const single = Number.parseInt(rangePart, 10);
    const upperLimit = mapSevenToZero ? 7 : max;
    if (single < min || single > upperLimit) {
      throw new TypeError(`Cron value ${single} out of bounds [${min}-${upperLimit}] in ${label}`);
    }
    if (stepPart !== undefined) {
      const stepUpper = single > max ? upperLimit : max;
      for (let v = single; v <= stepUpper; v += step) {
        values.add(normalizeNum(v));
      }
    } else {
      values.add(normalizeNum(single));
    }
  }

  return { values, wildcard };
}

/**
 * Parse a standard 5-field cron expression (`min hour dom month dow`) or `@alias`.
 * @param {string} expression
 */
export function parseCronExpression(expression) {
  if (typeof expression !== 'string' || !expression.trim()) {
    throw new TypeError('Cron expression must be a non-empty string.');
  }
  const trimmed = expression.trim();
  const aliasKey = trimmed.toLowerCase();
  const normalized = Object.hasOwn(CRON_ALIASES, aliasKey) ? CRON_ALIASES[aliasKey] : trimmed;
  const fields = normalized.split(/\s+/);
  if (fields.length !== 5) {
    throw new TypeError(
      `Invalid cron expression "${expression}": expected 5 fields (minute hour dayOfMonth month dayOfWeek).`
    );
  }
  return {
    expression: normalized,
    minute: parseCronField(fields[0], 0, 59, 'minute'),
    hour: parseCronField(fields[1], 0, 23, 'hour'),
    dayOfMonth: parseCronField(fields[2], 1, 31, 'dayOfMonth'),
    month: parseCronField(fields[3], 1, 12, 'month'),
    dayOfWeek: parseCronField(fields[4], 0, 6, 'dayOfWeek', true),
  };
}

/**
 * Check whether a `Date` matches a parsed 5-field cron expression.
 * @param {ReturnType<typeof parseCronExpression>} parsed
 * @param {Date} date
 * @returns {boolean}
 */
export function matchesCron(parsed, date) {
  const min = date.getMinutes();
  const hr = date.getHours();
  const dom = date.getDate();
  const mon = date.getMonth() + 1;
  const dow = date.getDay();

  if (!parsed.minute.values.has(min)) return false;
  if (!parsed.hour.values.has(hr)) return false;
  if (!parsed.month.values.has(mon)) return false;

  const domMatch = parsed.dayOfMonth.values.has(dom);
  const dowMatch = parsed.dayOfWeek.values.has(dow);

  // Standard Vixie cron semantics: if both DOM and DOW are restricted, match either
  if (!parsed.dayOfMonth.wildcard && !parsed.dayOfWeek.wildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

const MAX_DAYS_IN_MONTH = Object.freeze([0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]);

/**
 * Compute the next matching `Date` after `fromDate` for a parsed 5-field cron expression.
 * Uses field-jumping (fast non-blocking even on impossible dates like Feb 31) and searches
 * up to 8 years ahead to cover non-leap century boundaries (e.g. 2096 -> 2104).
 * @param {ReturnType<typeof parseCronExpression> | string} exprOrParsed
 * @param {Date} [fromDate]
 * @returns {Date | null}
 */
export function getNextCronDate(exprOrParsed, fromDate = new Date()) {
  const parsed = typeof exprOrParsed === 'string' ? parseCronExpression(exprOrParsed) : exprOrParsed;

  // O(1) impossibility check when DOM is required (DOW is wildcard)
  if (parsed.dayOfWeek.wildcard) {
    let possible = false;
    for (const m of parsed.month.values) {
      const maxDom = MAX_DAYS_IN_MONTH[m] || 0;
      for (const d of parsed.dayOfMonth.values) {
        if (d <= maxDom) {
          possible = true;
          break;
        }
      }
      if (possible) break;
    }
    if (!possible) return null;
  }

  const sortedMinutes = [...parsed.minute.values].sort((a, b) => a - b);
  const sortedHours = [...parsed.hour.values].sort((a, b) => a - b);
  if (sortedMinutes.length === 0 || sortedHours.length === 0 || parsed.month.values.size === 0) {
    return null;
  }

  // Start strictly at the next whole minute in UTC epoch time so DST fall-back repeat hours
  // are never skipped and candidate progression is strictly monotonic.
  const startMs = Math.floor(fromDate.getTime() / 60_000) * 60_000 + 60_000;
  const candidate = new Date(startMs);

  const maxYear = fromDate.getFullYear() + 8;
  let guard = 0;

  while (candidate.getFullYear() <= maxYear && ++guard < 50_000) {
    const prevTime = candidate.getTime();
    const mon = candidate.getMonth() + 1;
    if (!parsed.month.values.has(mon)) {
      candidate.setMonth(candidate.getMonth() + 1, 1);
      candidate.setHours(0, 0, 0, 0);
      if (candidate.getTime() <= prevTime) candidate.setTime(prevTime + 60_000);
      continue;
    }

    const dom = candidate.getDate();
    const dow = candidate.getDay();
    const domMatch = parsed.dayOfMonth.values.has(dom);
    const dowMatch = parsed.dayOfWeek.values.has(dow);
    const dayOk = !parsed.dayOfMonth.wildcard && !parsed.dayOfWeek.wildcard
      ? (domMatch || dowMatch)
      : (domMatch && dowMatch);
    if (!dayOk) {
      candidate.setDate(candidate.getDate() + 1);
      candidate.setHours(0, 0, 0, 0);
      if (candidate.getTime() <= prevTime) candidate.setTime(prevTime + 60_000);
      continue;
    }

    const hr = candidate.getHours();
    if (!parsed.hour.values.has(hr)) {
      const nextHr = sortedHours.find((h) => h > hr);
      if (nextHr !== undefined) {
        candidate.setHours(nextHr, sortedMinutes[0], 0, 0);
        if (candidate.getTime() <= prevTime) {
          candidate.setTime(prevTime + 60 * 60_000);
        }
      } else {
        candidate.setDate(candidate.getDate() + 1);
        candidate.setHours(0, 0, 0, 0);
        if (candidate.getTime() <= prevTime) candidate.setTime(prevTime + 60_000);
      }
      continue;
    }

    const min = candidate.getMinutes();
    if (!parsed.minute.values.has(min)) {
      const nextMin = sortedMinutes.find((m) => m > min);
      if (nextMin !== undefined) {
        candidate.setTime(prevTime + (nextMin - min) * 60_000);
      } else {
        // Advance monotonically to the top of the next elapsed hour so DST fall-back
        // repeat hours (e.g. 01:40 EDT -> 01:00 EST) are visited instead of skipped.
        candidate.setTime(prevTime + (60 - min) * 60_000);
      }
      continue;
    }

    if (matchesCron(parsed, candidate)) {
      return candidate;
    }
    candidate.setTime(prevTime + 60_000);
  }

  return null;
}

/**
 * Background Job Scheduler supporting intervals & 5-field cron expressions with
 * non-overlapping execution and `AbortSignal` cancellation on application shutdown.
 */
export class SchedulerService {
  /**
   * @param {{ onError?: (error: unknown, job: { name: string, type: string }) => void }} [options]
   *   `onError` replaces the default `console.error` report for failed job runs.
   */
  constructor(options = {}) {
    /** @type {((error: unknown, job: { name: string, type: string }) => void) | null} */
    this._onError = typeof options.onError === 'function' ? options.onError : null;
    /** @type {Map<string, any>} */
    this._jobs = new Map();
    this._masterAbort = new AbortController();
    this._started = false;
    this._stopped = false;
  }

  /**
   * Register a fixed-interval job.
   * @param {string} name
   * @param {number} intervalMs
   * @param {(signal: AbortSignal) => any | Promise<any>} handler
   * @param {{ allowOverlap?: boolean, runImmediately?: boolean, autoStart?: boolean }} [options]
   */
  addInterval(name, intervalMs, handler, options = {}) {
    if (!name || typeof handler !== 'function') {
      throw new TypeError('addInterval(name, intervalMs, handler) requires a name and handler function.');
    }
    if (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs) || intervalMs <= 0 || intervalMs > MAX_TIMER_MS) {
      throw new RangeError(`Invalid intervalMs for job "${name}": ${intervalMs}`);
    }
    if (this._jobs.has(name)) {
      this.remove(name);
    }

    const job = {
      name,
      type: 'interval',
      intervalMs,
      handler,
      allowOverlap: Boolean(options.allowOverlap),
      runImmediately: Boolean(options.runImmediately),
      get running() {
        return this.activeRuns.size > 0;
      },
      runCount: 0,
      skippedOverlaps: 0,
      lastRunAt: null,
      lastError: null,
      timer: null,
      /** @type {Set<Promise<any>>} */
      activeRuns: new Set(),
      activePromise: null,
      abortController: new AbortController(),
    };

    this._jobs.set(name, job);
    if (this._started || options.autoStart) {
      this._startJob(job);
    }
    return job;
  }

  /**
   * Register a 5-field cron job (`*\/5 * * * *`).
   * @param {string} name
   * @param {string} expression
   * @param {(signal: AbortSignal) => any | Promise<any>} handler
   * @param {{ allowOverlap?: boolean, tickMs?: number, autoStart?: boolean }} [options]
   */
  addCron(name, expression, handler, options = {}) {
    if (!name || typeof handler !== 'function') {
      throw new TypeError('addCron(name, expression, handler) requires a name and handler function.');
    }
    const tickMs = options.tickMs ?? 1000;
    if (typeof tickMs !== 'number' || !Number.isFinite(tickMs) || tickMs <= 0 || tickMs > MAX_TIMER_MS) {
      throw new RangeError(`Invalid tickMs for cron job "${name}": ${String(tickMs)}`);
    }
    const parsed = parseCronExpression(expression);
    if (this._jobs.has(name)) {
      this.remove(name);
    }

    const job = {
      name,
      type: 'cron',
      expression: parsed.expression,
      parsed,
      tickMs,
      handler,
      allowOverlap: Boolean(options.allowOverlap),
      get running() {
        return this.activeRuns.size > 0;
      },
      runCount: 0,
      skippedOverlaps: 0,
      lastRunAt: null,
      lastMinuteKey: null,
      lastError: null,
      timer: null,
      /** @type {Set<Promise<any>>} */
      activeRuns: new Set(),
      activePromise: null,
      abortController: new AbortController(),
    };

    this._jobs.set(name, job);
    if (this._started || options.autoStart) {
      this._startJob(job);
    }
    return job;
  }

  /**
   * Manually trigger a registered job immediately (honoring `allowOverlap`).
   * @param {string} name
   * @returns {Promise<{ ran: boolean, skipped?: boolean, result?: any, error?: Error }>}
   */
  async trigger(name) {
    const job = this._jobs.get(name);
    if (!job) {
      throw new Error(`Scheduled job "${name}" does not exist.`);
    }
    return this._executeJob(job);
  }

  /**
   * Remove and cancel a scheduled job.
   * @param {string} name
   */
  remove(name) {
    const job = this._jobs.get(name);
    if (!job) return false;
    if (job.timer) {
      clearInterval(job.timer);
      job.timer = null;
    }
    if (!job.abortController.signal.aborted) {
      job.abortController.abort(new Error(`Scheduled job "${name}" removed`));
    }
    this._jobs.delete(name);
    return true;
  }

  /**
   * List metadata and runtime counters for all registered jobs.
   */
  listJobs() {
    return [...this._jobs.values()].map((j) => ({
      name: j.name,
      type: j.type,
      expression: j.expression || null,
      intervalMs: j.intervalMs || null,
      allowOverlap: j.allowOverlap,
      running: j.running,
      runCount: j.runCount,
      skippedOverlaps: j.skippedOverlaps,
      lastRunAt: j.lastRunAt,
      lastError: j.lastError ? String(j.lastError.message || j.lastError) : null,
    }));
  }

  /**
   * Start a single job's timer.
   * @param {any} job
   */
  _startJob(job) {
    if (this._stopped || job.timer) return;

    if (job.type === 'interval') {
      if (job.runImmediately) {
        this._executeJob(job).catch(() => {});
      }
      job.timer = setInterval(() => {
        this._executeJob(job).catch(() => {});
      }, job.intervalMs);
      job.timer.unref();
      return;
    }

    if (job.type === 'cron') {
      job.timer = setInterval(() => {
        const now = new Date();
        // Include timezone offset so DST fall-back wall-clock repeats produce distinct minute keys
        const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}@${now.getTimezoneOffset()}`;
        if (job.lastMinuteKey === minuteKey) return;
        if (matchesCron(job.parsed, now)) {
          job.lastMinuteKey = minuteKey;
          this._executeJob(job).catch(() => {});
        }
      }, job.tickMs);
      job.timer.unref();
    }
  }

  /**
   * Execute a job once, enforcing non-overlap and passing a linked `AbortSignal`.
   * Tracks all concurrent runs in `job.activeRuns` so `allowOverlap: true` maintains
   * accurate `running` state and `stopAll()` awaits every in-flight run.
   * @param {any} job
   */
  async _executeJob(job) {
    if (this._stopped || this._masterAbort.signal.aborted) {
      return { ran: false, skipped: true };
    }
    if (job.activeRuns.size > 0 && !job.allowOverlap) {
      job.skippedOverlaps += 1;
      return { ran: false, skipped: true };
    }

    const runAbort = new AbortController();
    const onMasterAbort = () => runAbort.abort(this._masterAbort.signal.reason);
    const onJobAbort = () => runAbort.abort(job.abortController.signal.reason);
    this._masterAbort.signal.addEventListener('abort', onMasterAbort, { once: true });
    job.abortController.signal.addEventListener('abort', onJobAbort, { once: true });

    job.lastRunAt = new Date().toISOString();

    /** @type {{ promise: Promise<any> | null }} */
    const runEntry = { promise: null };
    job.activeRuns.add(runEntry);
    let settled = false;

    const p = (async () => {
      try {
        const result = await job.handler(runAbort.signal);
        job.runCount += 1;
        job.lastError = null;
        return { ran: true, result };
      } catch (err) {
        job.runCount += 1;
        job.lastError = err;
        this._reportJobError(job, err, runAbort.signal);
        return { ran: true, error: /** @type {Error} */ (err) };
      } finally {
        settled = true;
        job.activeRuns.delete(runEntry);
        if (job.activePromise === runEntry.promise) {
          const remaining = [...job.activeRuns];
          job.activePromise = remaining.length > 0 ? remaining[remaining.length - 1].promise : null;
        }
        this._masterAbort.signal.removeEventListener('abort', onMasterAbort);
        job.abortController.signal.removeEventListener('abort', onJobAbort);
      }
    })();

    if (!settled) {
      runEntry.promise = p;
      job.activePromise = p;
    }
    return p;
  }

  /**
   * A failed run used to be recorded in `lastError` only, so a job that failed on every tick was
   * invisible unless something polled `listJobs()`. Report it; aborts caused by shutdown or
   * `remove()` are expected and stay quiet.
   * @param {any} job
   * @param {unknown} err
   * @param {AbortSignal} signal
   */
  _reportJobError(job, err, signal) {
    if (signal.aborted && (err === signal.reason || /** @type {any} */ (err)?.name === 'AbortError')) return;
    try {
      if (this._onError) {
        this._onError(err, { name: job.name, type: job.type });
      } else {
        console.error(`[nulweld] Scheduled job "${job.name}" failed:`, err);
      }
    } catch {
      // A throwing error reporter must never break the scheduler loop.
    }
  }

  onModuleInit() {
    this._started = true;
    for (const job of this._jobs.values()) {
      this._startJob(job);
    }
  }

  async beforeApplicationShutdown(signal) {
    await this.stopAll(signal || 'shutdown');
  }

  async onModuleDestroy() {
    await this.stopAll('destroy');
  }

  /**
   * Abort all running jobs, clear all timers, and wait briefly for clean exit.
   * @param {string} [reason]
   */
  async stopAll(reason = 'shutdown') {
    if (this._stopped) return;
    this._stopped = true;
    if (!this._masterAbort.signal.aborted) {
      this._masterAbort.abort(new Error(`Scheduler stopping: ${reason}`));
    }
    /** @type {Promise<any>[]} */
    const active = [];
    for (const job of this._jobs.values()) {
      if (job.timer) {
        clearInterval(job.timer);
        job.timer = null;
      }
      if (!job.abortController.signal.aborted) {
        job.abortController.abort(new Error(`Scheduler stopping: ${reason}`));
      }
      if (job.activeRuns && job.activeRuns.size > 0) {
        for (const runEntry of job.activeRuns) {
          if (runEntry && runEntry.promise) {
            active.push(runEntry.promise);
          }
        }
      } else if (job.activePromise) {
        active.push(job.activePromise);
      }
    }
    if (active.length > 0) {
      let timer;
      await Promise.race([
        Promise.allSettled(active),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 2000);
          timer.unref();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
  }
}

/**
 * Dynamic `SchedulerModule` registering `SchedulerService` and optional declarative jobs.
 */
export const SchedulerModule = {
  /**
   * @param {{
   *   jobs?: Array<{
   *     name: string,
   *     intervalMs?: number,
   *     cron?: string,
   *     allowOverlap?: boolean,
   *     runImmediately?: boolean,
   *     handler: (signal: AbortSignal) => any | Promise<any>,
   *   }>,
   *   global?: boolean,
   *   onError?: (error: unknown, job: { name: string, type: string }) => void,
   * }} [options]
   */
  forRoot(options = {}) {
    const isGlobal = options.global ?? true;
    return {
      module: defineModule({ name: 'SchedulerModule', global: isGlobal }),
      global: isGlobal,
      providers: [
        { provide: SCHEDULER_OPTIONS, useValue: options },
        {
          provide: SchedulerService,
          useFactory: () => {
            const svc = new SchedulerService({ onError: options.onError });
            for (const j of options.jobs || []) {
              if (typeof j.intervalMs === 'number') {
                svc.addInterval(j.name, j.intervalMs, j.handler, {
                  allowOverlap: j.allowOverlap,
                  runImmediately: j.runImmediately,
                });
              } else if (typeof j.cron === 'string') {
                svc.addCron(j.name, j.cron, j.handler, {
                  allowOverlap: j.allowOverlap,
                });
              }
            }
            return svc;
          },
        },
      ],
      exports: [SchedulerService, SCHEDULER_OPTIONS],
    };
  },
};
