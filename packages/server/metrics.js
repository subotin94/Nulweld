// @ts-check
/**
 * `MetricsRegistry`, `MetricsService`, `MetricsModule`, and `createOpenTelemetryBridge`:
 * Zero-dependency Prometheus text exposition (v0.0.4), bounded-cardinality label protection,
 * built-in Node.js runtime & event-loop lag telemetry (`node:perf_hooks`), automatic
 * `node:diagnostics_channel` instrumentation (`nulweld:http:request`, `nulweld:orm:query`,
 * `nulweld:ws:message`), ORM pool stats, and a duck-typed OpenTelemetry bridge.
 * Zero external dependencies.
 */

import diagnostics_channel from 'node:diagnostics_channel';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { DISPOSE } from './compat.js';
import { createToken, inject } from './di.js';
import { defineModule } from './module.js';
import { defineController, route } from './controller.js';
import { ROUTE_META_KEYS } from './metadata.js';
import { DATA_SOURCE_TOKEN } from './orm.js';
import { DANGEROUS_KEYS } from './security.js';

export const METRICS_OPTIONS = createToken('METRICS_OPTIONS');

export const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

export const DEFAULT_HISTOGRAM_BUCKETS = Object.freeze([
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
]);

const DEFAULT_MAX_SERIES_PER_METRIC = 500;
const DEFAULT_MAX_LABEL_VALUE_LENGTH = 1024;
const OVERFLOW_LABEL_VALUE = '__overflow__';
const UNMATCHED_ROUTE_LABEL = '__unmatched__';

const HTTP_CHANNEL = 'nulweld:http:request';
const ORM_CHANNEL = 'nulweld:orm:query';
const WS_CHANNEL = 'nulweld:ws:message';
const DEFAULT_OTEL_CHANNELS = Object.freeze([HTTP_CHANNEL, ORM_CHANNEL, WS_CHANNEL]);

const METRIC_NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const MAX_METRIC_NAME_LENGTH = 256;
const MAX_LABEL_NAME_LENGTH = 128;

const KNOWN_SQL_VERBS = new Set([
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'REPLACE',
  'MERGE',
  'CREATE',
  'ALTER',
  'DROP',
  'TRUNCATE',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
  'PRAGMA',
  'SHOW',
  'EXPLAIN',
  'WITH',
  'CALL',
]);

// ============================================================================
// Validation & Prometheus Text Format 0.0.4 Escaping
// ============================================================================

/**
 * Validate a Prometheus metric name per the Prometheus data model (`[a-zA-Z_:][a-zA-Z0-9_:]*`).
 * @param {string} name
 * @returns {string}
 */
function assertValidMetricName(name) {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name.length > MAX_METRIC_NAME_LENGTH ||
    !METRIC_NAME_RE.test(name)
  ) {
    throw new TypeError(
      `Invalid Prometheus metric name "${String(name)}". Must match ${METRIC_NAME_RE} (1..${MAX_METRIC_NAME_LENGTH} chars).`
    );
  }
  return name;
}

/**
 * Validate a metric prefix (empty string allowed, otherwise must be a valid metric name prefix).
 * @param {string} prefix
 * @returns {string}
 */
function assertValidPrefix(prefix) {
  if (prefix === '' || prefix === undefined) return '';
  if (typeof prefix !== 'string' || prefix.length > 64 || !METRIC_NAME_RE.test(prefix)) {
    throw new TypeError(
      `Invalid Prometheus metric prefix "${String(prefix)}". Must be empty or match ${METRIC_NAME_RE}.`
    );
  }
  return prefix;
}

/**
 * Validate a Prometheus label name (`[a-zA-Z_][a-zA-Z0-9_]*`, rejecting reserved `__*` and dangerous keys).
 * @param {string} name
 * @param {{ forbidLe?: boolean }} [opts]
 * @returns {string}
 */
function assertValidLabelName(name, opts) {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name.length > MAX_LABEL_NAME_LENGTH ||
    !LABEL_NAME_RE.test(name)
  ) {
    throw new TypeError(
      `Invalid Prometheus label name "${String(name)}". Must match ${LABEL_NAME_RE} (1..${MAX_LABEL_NAME_LENGTH} chars).`
    );
  }
  if (DANGEROUS_KEYS.has(name)) {
    throw new TypeError(`Forbidden Prometheus label name "${name}".`);
  }
  if (name.startsWith('__')) {
    throw new TypeError(`Prometheus label name "${name}" cannot start with reserved "__" prefix.`);
  }
  if (opts?.forbidLe && name === 'le') {
    throw new TypeError('Histogram label name "le" is reserved by Prometheus.');
  }
  return name;
}

/**
 * Validate a positive integer cardinality cap.
 * @param {number | undefined} value
 * @param {number} fallback
 * @returns {number}
 */
function normalizeMaxSeries(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new RangeError(`maxSeriesPerMetric must be a positive integer >= 1 (received ${String(value)}).`);
  }
  return value;
}

/**
 * Validate and normalize histogram upper-bound buckets (strictly finite, sorted ascending, deduplicated).
 * @param {readonly number[] | undefined} rawBuckets
 * @returns {readonly number[]}
 */
function normalizeHistogramBuckets(rawBuckets) {
  if (rawBuckets === undefined) return DEFAULT_HISTOGRAM_BUCKETS;
  if (!Array.isArray(rawBuckets) || rawBuckets.length === 0) {
    throw new TypeError('Histogram buckets must be a non-empty array of finite numbers.');
  }
  /** @type {number[]} */
  const cleaned = [];
  for (let i = 0; i < rawBuckets.length; i++) {
    const b = rawBuckets[i];
    if (typeof b !== 'number' || Number.isNaN(b)) {
      throw new TypeError(`Invalid histogram bucket value: ${String(b)}`);
    }
    if (b === Infinity) continue; // +Inf is always emitted automatically
    if (!Number.isFinite(b)) {
      throw new TypeError(`Histogram bucket must be a finite number: ${String(b)}`);
    }
    cleaned.push(b);
  }
  if (cleaned.length === 0) {
    throw new TypeError('Histogram buckets must include at least one finite upper bound.');
  }
  cleaned.sort((a, b) => a - b);
  /** @type {number[]} */
  const deduped = [];
  for (let i = 0; i < cleaned.length; i++) {
    if (i === 0 || cleaned[i] !== cleaned[i - 1]) {
      deduped.push(cleaned[i]);
    }
  }
  return Object.freeze(deduped);
}

/**
 * Escape a Prometheus label value per exposition format 0.0.4 (`\`, `"`, `\n`).
 * Bare `\r` is stripped so it never corrupts line framing or creates invalid `\r` escapes.
 * @param {unknown} raw
 * @param {number} [maxLength]
 * @returns {string}
 */
function escapeLabelValue(raw, maxLength = DEFAULT_MAX_LABEL_VALUE_LENGTH) {
  let str = raw === null || raw === undefined ? '' : String(raw);
  if (str.length > maxLength) {
    str = str.slice(0, maxLength);
  }
  return str
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, '\\n')
    .replace(/\r/g, '');
}

/**
 * Escape `# HELP` description text per exposition format 0.0.4 (`\` and `\n`).
 * @param {string} help
 * @returns {string}
 */
function escapeHelpText(help) {
  return String(help)
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/\r/g, '');
}

/**
 * Format a JS numeric value into Prometheus 0.0.4 text syntax.
 * @param {number} value
 * @returns {string}
 */
function formatPromValue(value) {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return '+Inf';
  if (value === -Infinity) return '-Inf';
  if (Object.is(value, -0)) return '0';
  return String(value);
}

/**
 * Extract a safe bounded SQL operation verb from a SQL string when `event.operation` is absent.
 * @param {unknown} sql
 * @returns {string}
 */
function extractSqlVerb(sql) {
  if (typeof sql !== 'string') return 'other';
  let s = sql.trimStart();
  while (s.startsWith('--') || s.startsWith('/*')) {
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n');
      if (nl === -1) return 'other';
      s = s.slice(nl + 1).trimStart();
    } else {
      const end = s.indexOf('*/', 2);
      if (end === -1) return 'other';
      s = s.slice(end + 2).trimStart();
    }
  }
  const match = /^[A-Za-z]+/.exec(s);
  if (!match) return 'other';
  const upper = match[0].toUpperCase();
  return KNOWN_SQL_VERBS.has(upper) ? upper.toLowerCase() : 'other';
}

/**
 * Normalize metric factory arguments supporting both:
 *   `registry.counter(name, help?, options?)` and `registry.counter({ name, help?, labelNames?, ... })`.
 * @param {string | Record<string, any>} nameOrOptions
 * @param {string | Record<string, any>} [helpOrOptions]
 * @param {Record<string, any>} [maybeOptions]
 * @returns {Record<string, any>}
 */
function parseMetricArgs(nameOrOptions, helpOrOptions, maybeOptions) {
  if (nameOrOptions && typeof nameOrOptions === 'object') {
    return { ...nameOrOptions };
  }
  if (helpOrOptions && typeof helpOrOptions === 'object') {
    return { ...helpOrOptions, name: nameOrOptions };
  }
  return {
    ...(maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {}),
    name: nameOrOptions,
    ...(typeof helpOrOptions === 'string' ? { help: helpOrOptions } : {}),
  };
}

// ============================================================================
// Base Metric with Bounded-Cardinality Series Store
// ============================================================================

/**
 * @template TEntry
 */
class BaseMetric {
  /**
   * @param {{
   *   name: string,
   *   help?: string,
   *   type: 'counter' | 'gauge' | 'histogram',
   *   labelNames?: readonly string[],
   *   maxSeries: number,
   *   maxLabelValueLength: number,
   *   forbidLe?: boolean,
   *   collect?: (metric: any) => void,
   * }} config
   */
  constructor(config) {
    this.name = assertValidMetricName(config.name);
    this.help = typeof config.help === 'string' ? config.help : '';
    this.type = config.type;
    this.maxSeries = config.maxSeries;
    this.maxLabelValueLength = config.maxLabelValueLength;
    this._forbidLe = Boolean(config.forbidLe);
    this._collect = typeof config.collect === 'function' ? config.collect : null;

    /** @type {string[]} */
    const declared = [];
    /** @type {Set<string>} */
    const seen = new Set();
    if (Array.isArray(config.labelNames)) {
      for (let i = 0; i < config.labelNames.length; i++) {
        const ln = assertValidLabelName(config.labelNames[i], { forbidLe: this._forbidLe });
        if (!seen.has(ln)) {
          seen.add(ln);
          declared.push(ln);
        }
      }
    }
    this.labelNames = Object.freeze(declared);
    this._declaredLabelSet = seen;

    this._overflowKey =
      declared.length > 0
        ? declared.map((k) => `${k}="${OVERFLOW_LABEL_VALUE}"`).join(',')
        : `overflow="${OVERFLOW_LABEL_VALUE}"`;

    /** @type {Map<string, TEntry>} */
    this._series = new Map();
    this._overflowCount = 0;
  }

  /** Number of currently tracked label series (strictly bounded to `<= maxSeries + 1`). */
  get seriesCount() {
    return this._series.size;
  }

  /** Total observations redirected into the `__overflow__` bucket due to cardinality cap. */
  get overflowCount() {
    return this._overflowCount;
  }

  /** Clear all recorded label series and reset overflow tracking. */
  reset() {
    this._series.clear();
    this._overflowCount = 0;
  }

  /**
   * Subclasses override this to construct a fresh series entry.
   * @returns {TEntry}
   */
  _createInitialValue() {
    throw new Error('Not implemented');
  }

  /**
   * Validate and serialize a label object into its canonical Prometheus label key string.
   * @param {Record<string, unknown> | undefined | null} labels
   * @returns {string}
   */
  _canonicalizeLabels(labels) {
    if (labels === undefined || labels === null) {
      if (this.labelNames.length === 0) return '';
      return this.labelNames.map((k) => `${k}=""`).join(',');
    }
    if (typeof labels !== 'object' || Array.isArray(labels)) {
      throw new TypeError(`Metric "${this.name}" labels must be a plain object.`);
    }

    const keys = Object.keys(labels);
    if (this.labelNames.length > 0) {
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (!this._declaredLabelSet.has(k)) {
          throw new TypeError(
            `Metric "${this.name}" received undeclared label "${k}". Declared labels: [${this.labelNames.join(', ')}].`
          );
        }
      }
      /** @type {string[]} */
      const parts = new Array(this.labelNames.length);
      for (let i = 0; i < this.labelNames.length; i++) {
        const k = this.labelNames[i];
        const v = Object.prototype.hasOwnProperty.call(labels, k) ? labels[k] : '';
        parts[i] = `${k}="${escapeLabelValue(v, this.maxLabelValueLength)}"`;
      }
      return parts.join(',');
    }

    if (keys.length === 0) return '';
    keys.sort();
    /** @type {string[]} */
    const parts = new Array(keys.length);
    for (let i = 0; i < keys.length; i++) {
      const k = assertValidLabelName(keys[i], { forbidLe: this._forbidLe });
      parts[i] = `${k}="${escapeLabelValue(labels[k], this.maxLabelValueLength)}"`;
    }
    return parts.join(',');
  }

  /**
   * Look up or allocate a series entry while enforcing `maxSeries` cardinality protection.
   * Any distinct series beyond `maxSeries` is mapped into a single `__overflow__` bucket.
   * @param {Record<string, unknown> | undefined | null} labels
   * @returns {TEntry}
   */
  _resolveSeries(labels) {
    const key = this._canonicalizeLabels(labels);
    const existing = this._series.get(key);
    if (existing !== undefined) return existing;

    const hasOverflow = this._series.has(this._overflowKey);
    const normalCount = hasOverflow ? this._series.size - 1 : this._series.size;
    if (key === this._overflowKey || normalCount >= this.maxSeries) {
      if (key !== this._overflowKey) {
        this._overflowCount += 1;
      }
      let overflowEntry = this._series.get(this._overflowKey);
      if (overflowEntry === undefined) {
        overflowEntry = this._createInitialValue();
        this._series.set(this._overflowKey, overflowEntry);
      }
      return overflowEntry;
    }

    const fresh = this._createInitialValue();
    this._series.set(key, fresh);
    return fresh;
  }

  /**
   * Run optional per-metric scrape collector safely.
   */
  _runCollector() {
    if (!this._collect) return;
    try {
      this._collect(this);
    } catch {
      // Never let a single failing collector break the entire /metrics scrape
    }
  }
}

/**
 * Monotonically increasing Prometheus Counter metric.
 * @extends {BaseMetric<{ value: number }>}
 */
export class CounterMetric extends BaseMetric {
  /**
   * @param {ConstructorParameters<typeof BaseMetric>[0]} config
   */
  constructor(config) {
    super({ ...config, type: 'counter', forbidLe: false });
  }

  _createInitialValue() {
    return { value: 0 };
  }

  /**
   * Increment the counter by `value` (default `1`). Counters cannot decrease.
   * Supports `inc()`, `inc(5)`, `inc({ method: 'GET' })`, `inc({ method: 'GET' }, 5)`.
   * @param {Record<string, unknown> | number} [labelsOrValue]
   * @param {number} [value]
   */
  inc(labelsOrValue, value) {
    /** @type {Record<string, unknown> | undefined} */
    let labels;
    /** @type {number} */
    let delta;

    if (labelsOrValue === undefined) {
      delta = 1;
    } else if (typeof labelsOrValue === 'number') {
      delta = labelsOrValue;
    } else {
      labels = labelsOrValue;
      delta = value === undefined ? 1 : value;
    }

    if (typeof delta !== 'number' || !Number.isFinite(delta) || delta < 0) {
      throw new RangeError(`Counter "${this.name}" increment must be a non-negative finite number (received ${String(delta)}).`);
    }

    const entry = this._resolveSeries(labels);
    entry.value += delta;
  }

  /**
   * Read the current counter value for the given label set (or `0` if unseen).
   * @param {Record<string, unknown>} [labels]
   * @returns {number}
   */
  get(labels) {
    const key = this._canonicalizeLabels(labels);
    const entry = this._series.get(key);
    return entry ? entry.value : 0;
  }

  /**
   * Render Prometheus 0.0.4 text lines for this counter.
   * @returns {string}
   */
  renderPrometheus() {
    this._runCollector();
    /** @type {string[]} */
    const lines = [];
    if (this.help) {
      lines.push(`# HELP ${this.name} ${escapeHelpText(this.help)}`);
    }
    lines.push(`# TYPE ${this.name} counter`);
    for (const [key, entry] of this._series) {
      lines.push(key ? `${this.name}{${key}} ${formatPromValue(entry.value)}` : `${this.name} ${formatPromValue(entry.value)}`);
    }
    return lines.join('\n');
  }
}

/**
 * Prometheus Gauge metric supporting arbitrary set/inc/dec/timer operations.
 * @extends {BaseMetric<{ value: number }>}
 */
export class GaugeMetric extends BaseMetric {
  /**
   * @param {ConstructorParameters<typeof BaseMetric>[0]} config
   */
  constructor(config) {
    super({ ...config, type: 'gauge', forbidLe: false });
  }

  _createInitialValue() {
    return { value: 0 };
  }

  /**
   * Set the gauge to an exact value. Supports `set(42)` or `set({ state: 'idle' }, 42)`.
   * @param {Record<string, unknown> | number} labelsOrValue
   * @param {number} [value]
   */
  set(labelsOrValue, value) {
    /** @type {Record<string, unknown> | undefined} */
    let labels;
    /** @type {number} */
    let num;

    if (typeof labelsOrValue === 'number') {
      num = labelsOrValue;
    } else {
      labels = labelsOrValue;
      num = /** @type {number} */ (value);
    }

    if (typeof num !== 'number' || !Number.isFinite(num)) {
      throw new RangeError(`Gauge "${this.name}" value must be a finite number (received ${String(num)}).`);
    }

    const entry = this._resolveSeries(labels);
    entry.value = num;
  }

  /**
   * Increment the gauge by `value` (default `1`).
   * @param {Record<string, unknown> | number} [labelsOrValue]
   * @param {number} [value]
   */
  inc(labelsOrValue, value) {
    /** @type {Record<string, unknown> | undefined} */
    let labels;
    /** @type {number} */
    let delta;

    if (labelsOrValue === undefined) {
      delta = 1;
    } else if (typeof labelsOrValue === 'number') {
      delta = labelsOrValue;
    } else {
      labels = labelsOrValue;
      delta = value === undefined ? 1 : value;
    }

    if (typeof delta !== 'number' || !Number.isFinite(delta)) {
      throw new RangeError(`Gauge "${this.name}" increment must be a finite number (received ${String(delta)}).`);
    }

    const entry = this._resolveSeries(labels);
    entry.value += delta;
  }

  /**
   * Decrement the gauge by `value` (default `1`).
   * @param {Record<string, unknown> | number} [labelsOrValue]
   * @param {number} [value]
   */
  dec(labelsOrValue, value) {
    /** @type {Record<string, unknown> | undefined} */
    let labels;
    /** @type {number} */
    let delta;

    if (labelsOrValue === undefined) {
      delta = 1;
    } else if (typeof labelsOrValue === 'number') {
      delta = labelsOrValue;
    } else {
      labels = labelsOrValue;
      delta = value === undefined ? 1 : value;
    }

    if (typeof delta !== 'number' || !Number.isFinite(delta)) {
      throw new RangeError(`Gauge "${this.name}" decrement must be a finite number (received ${String(delta)}).`);
    }

    const entry = this._resolveSeries(labels);
    entry.value -= delta;
  }

  /**
   * Set the gauge to the current Unix timestamp in seconds.
   * @param {Record<string, unknown>} [labels]
   */
  setToCurrentTime(labels) {
    const nowSec = Date.now() / 1000;
    if (labels !== undefined) {
      this.set(labels, nowSec);
    } else {
      this.set(nowSec);
    }
  }

  /**
   * Start a high-resolution timer; invoking the returned function sets the gauge to elapsed seconds.
   * @param {Record<string, unknown>} [startLabels]
   * @returns {(endLabels?: Record<string, unknown>) => number}
   */
  startTimer(startLabels) {
    const start = performance.now();
    return (endLabels) => {
      const elapsedSec = Math.max(0, (performance.now() - start) / 1000);
      if (startLabels || endLabels) {
        this.set({ ...(startLabels || {}), ...(endLabels || {}) }, elapsedSec);
      } else {
        this.set(elapsedSec);
      }
      return elapsedSec;
    };
  }

  /**
   * Read the current gauge value for the given label set (`undefined` if unset).
   * @param {Record<string, unknown>} [labels]
   * @returns {number | undefined}
   */
  get(labels) {
    const key = this._canonicalizeLabels(labels);
    const entry = this._series.get(key);
    return entry ? entry.value : undefined;
  }

  /**
   * Render Prometheus 0.0.4 text lines for this gauge.
   * @returns {string}
   */
  renderPrometheus() {
    this._runCollector();
    /** @type {string[]} */
    const lines = [];
    if (this.help) {
      lines.push(`# HELP ${this.name} ${escapeHelpText(this.help)}`);
    }
    lines.push(`# TYPE ${this.name} gauge`);
    for (const [key, entry] of this._series) {
      lines.push(key ? `${this.name}{${key}} ${formatPromValue(entry.value)}` : `${this.name} ${formatPromValue(entry.value)}`);
    }
    return lines.join('\n');
  }
}

/**
 * Prometheus Histogram metric with cumulative bucket counters, `_sum`, and `_count`.
 * @extends {BaseMetric<{ bucketHits: Float64Array, sum: number, count: number }>}
 */
export class HistogramMetric extends BaseMetric {
  /**
   * @param {ConstructorParameters<typeof BaseMetric>[0] & { buckets?: readonly number[] }} config
   */
  constructor(config) {
    super({ ...config, type: 'histogram', forbidLe: true });
    this.buckets = normalizeHistogramBuckets(config.buckets);
  }

  _createInitialValue() {
    return {
      bucketHits: new Float64Array(this.buckets.length),
      sum: 0,
      count: 0,
    };
  }

  /**
   * Observe a sample value in the histogram. Supports `observe(0.12)` or `observe({ method: 'GET' }, 0.12)`.
   * @param {Record<string, unknown> | number} labelsOrValue
   * @param {number} [value]
   */
  observe(labelsOrValue, value) {
    /** @type {Record<string, unknown> | undefined} */
    let labels;
    /** @type {number} */
    let sample;

    if (typeof labelsOrValue === 'number') {
      sample = labelsOrValue;
    } else {
      labels = labelsOrValue;
      sample = /** @type {number} */ (value);
    }

    if (typeof sample !== 'number' || !Number.isFinite(sample)) {
      throw new RangeError(`Histogram "${this.name}" sample must be a finite number (received ${String(sample)}).`);
    }

    const entry = this._resolveSeries(labels);
    for (let i = 0; i < this.buckets.length; i++) {
      if (sample <= this.buckets[i]) {
        entry.bucketHits[i] += 1;
        break;
      }
    }
    entry.sum += sample;
    entry.count += 1;
  }

  /**
   * Start a high-resolution timer; invoking the returned function observes elapsed seconds.
   * @param {Record<string, unknown>} [startLabels]
   * @returns {(endLabels?: Record<string, unknown>) => number}
   */
  startTimer(startLabels) {
    const start = performance.now();
    return (endLabels) => {
      const elapsedSec = Math.max(0, (performance.now() - start) / 1000);
      if (startLabels || endLabels) {
        this.observe({ ...(startLabels || {}), ...(endLabels || {}) }, elapsedSec);
      } else {
        this.observe(elapsedSec);
      }
      return elapsedSec;
    };
  }

  /**
   * Inspect cumulative buckets, sum, and count for a given label set.
   * @param {Record<string, unknown>} [labels]
   * @returns {{ count: number, sum: number, buckets: Record<string, number> } | undefined}
   */
  get(labels) {
    const key = this._canonicalizeLabels(labels);
    const entry = this._series.get(key);
    if (!entry) return undefined;
    /** @type {Record<string, number>} */
    const cumulativeBuckets = {};
    let cumulative = 0;
    for (let i = 0; i < this.buckets.length; i++) {
      cumulative += entry.bucketHits[i];
      cumulativeBuckets[formatPromValue(this.buckets[i])] = cumulative;
    }
    cumulativeBuckets['+Inf'] = entry.count;
    return {
      count: entry.count,
      sum: entry.sum,
      buckets: cumulativeBuckets,
    };
  }

  /**
   * Render Prometheus 0.0.4 text lines for this histogram.
   * @returns {string}
   */
  renderPrometheus() {
    this._runCollector();
    /** @type {string[]} */
    const lines = [];
    if (this.help) {
      lines.push(`# HELP ${this.name} ${escapeHelpText(this.help)}`);
    }
    lines.push(`# TYPE ${this.name} histogram`);
    for (const [key, entry] of this._series) {
      let cumulative = 0;
      const prefixLabels = key ? `${key},` : '';
      for (let i = 0; i < this.buckets.length; i++) {
        cumulative += entry.bucketHits[i];
        lines.push(`${this.name}_bucket{${prefixLabels}le="${formatPromValue(this.buckets[i])}"} ${formatPromValue(cumulative)}`);
      }
      lines.push(`${this.name}_bucket{${prefixLabels}le="+Inf"} ${formatPromValue(entry.count)}`);
      lines.push(key ? `${this.name}_sum{${key}} ${formatPromValue(entry.sum)}` : `${this.name}_sum ${formatPromValue(entry.sum)}`);
      lines.push(key ? `${this.name}_count{${key}} ${formatPromValue(entry.count)}` : `${this.name}_count ${formatPromValue(entry.count)}`);
    }
    return lines.join('\n');
  }
}

// ============================================================================
// MetricsRegistry
// ============================================================================

/**
 * Zero-dependency Prometheus metrics registry with strict name/label validation,
 * exposition format 0.0.4 escaping, and bounded label-series cardinality protection.
 */
export class MetricsRegistry {
  /**
   * @param {{
   *   prefix?: string,
   *   maxSeriesPerMetric?: number,
   *   maxLabelValueLength?: number,
   *   histogramBuckets?: readonly number[],
   * }} [options]
   */
  constructor(options = {}) {
    this.prefix = assertValidPrefix(options.prefix ?? '');
    this.maxSeriesPerMetric = normalizeMaxSeries(options.maxSeriesPerMetric, DEFAULT_MAX_SERIES_PER_METRIC);
    this.maxLabelValueLength =
      typeof options.maxLabelValueLength === 'number' && Number.isInteger(options.maxLabelValueLength) && options.maxLabelValueLength >= 16
        ? options.maxLabelValueLength
        : DEFAULT_MAX_LABEL_VALUE_LENGTH;
    this.defaultHistogramBuckets = normalizeHistogramBuckets(options.histogramBuckets);

    /** @type {Map<string, CounterMetric | GaugeMetric | HistogramMetric>} */
    this._metrics = new Map();
    /** @type {Set<() => void>} */
    this._collectors = new Set();
  }

  /** Standard Prometheus text exposition Content-Type header value. */
  get contentType() {
    return PROMETHEUS_CONTENT_TYPE;
  }

  /**
   * Resolve a metric name, applying the registry's default prefix unless `noPrefix: true` is specified.
   * @param {string} name
   * @param {boolean} [noPrefix]
   * @returns {string}
   */
  _resolveName(name, noPrefix = false) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new TypeError('Metric name must be a non-empty string.');
    }
    const full = !noPrefix && this.prefix && !name.startsWith(this.prefix)
      ? `${this.prefix}${name}`
      : name;
    return assertValidMetricName(full);
  }

  /**
   * Verify that an already-registered metric matches the requested `type` and `labelNames` set.
   * @param {CounterMetric | GaugeMetric | HistogramMetric} existing
   * @param {'counter' | 'gauge' | 'histogram'} expectedType
   * @param {readonly string[] | undefined} requestedLabelNames
   * @param {{ forbidLe?: boolean }} [opts]
   */
  _assertCompatibleMetric(existing, expectedType, requestedLabelNames, opts) {
    if (existing.type !== expectedType) {
      throw new Error(`Metric "${existing.name}" is already registered with type "${existing.type}".`);
    }
    /** @type {Set<string>} */
    const requestedSet = new Set();
    if (Array.isArray(requestedLabelNames)) {
      for (let i = 0; i < requestedLabelNames.length; i++) {
        requestedSet.add(assertValidLabelName(requestedLabelNames[i], opts));
      }
    }
    let matches = requestedSet.size === existing.labelNames.length;
    if (matches) {
      for (let i = 0; i < existing.labelNames.length; i++) {
        if (!requestedSet.has(existing.labelNames[i])) {
          matches = false;
          break;
        }
      }
    }
    if (!matches) {
      throw new Error(
        `Metric "${existing.name}" is already registered with labelNames [${existing.labelNames.join(', ')}], ` +
          `which conflicts with [${[...requestedSet].join(', ')}].`
      );
    }
  }

  /**
   * Register (or retrieve an existing matching) Counter metric.
   * @param {string | { name: string, help?: string, labelNames?: readonly string[], maxSeries?: number, maxSeriesPerMetric?: number, noPrefix?: boolean, collect?: (m: CounterMetric) => void }} nameOrOptions
   * @param {string | { help?: string, labelNames?: readonly string[], maxSeries?: number, maxSeriesPerMetric?: number, noPrefix?: boolean, collect?: (m: CounterMetric) => void }} [helpOrOptions]
   * @param {{ labelNames?: readonly string[], maxSeries?: number, maxSeriesPerMetric?: number, noPrefix?: boolean, collect?: (m: CounterMetric) => void }} [maybeOptions]
   * @returns {CounterMetric}
   */
  counter(nameOrOptions, helpOrOptions, maybeOptions) {
    const cfg = parseMetricArgs(nameOrOptions, helpOrOptions, maybeOptions);
    const fullName = this._resolveName(cfg.name, Boolean(cfg.noPrefix));
    const existing = this._metrics.get(fullName);
    if (existing) {
      this._assertCompatibleMetric(existing, 'counter', cfg.labelNames);
      return /** @type {CounterMetric} */ (existing);
    }
    const metric = new CounterMetric({
      name: fullName,
      help: cfg.help,
      type: 'counter',
      labelNames: cfg.labelNames,
      maxSeries: normalizeMaxSeries(cfg.maxSeries ?? cfg.maxSeriesPerMetric, this.maxSeriesPerMetric),
      maxLabelValueLength: this.maxLabelValueLength,
      collect: cfg.collect,
    });
    this._metrics.set(fullName, metric);
    return metric;
  }

  /**
   * Register (or retrieve an existing matching) Gauge metric.
   * @param {string | { name: string, help?: string, labelNames?: readonly string[], maxSeries?: number, maxSeriesPerMetric?: number, noPrefix?: boolean, collect?: (m: GaugeMetric) => void }} nameOrOptions
   * @param {string | { help?: string, labelNames?: readonly string[], maxSeries?: number, maxSeriesPerMetric?: number, noPrefix?: boolean, collect?: (m: GaugeMetric) => void }} [helpOrOptions]
   * @param {{ labelNames?: readonly string[], maxSeries?: number, maxSeriesPerMetric?: number, noPrefix?: boolean, collect?: (m: GaugeMetric) => void }} [maybeOptions]
   * @returns {GaugeMetric}
   */
  gauge(nameOrOptions, helpOrOptions, maybeOptions) {
    const cfg = parseMetricArgs(nameOrOptions, helpOrOptions, maybeOptions);
    const fullName = this._resolveName(cfg.name, Boolean(cfg.noPrefix));
    const existing = this._metrics.get(fullName);
    if (existing) {
      this._assertCompatibleMetric(existing, 'gauge', cfg.labelNames);
      return /** @type {GaugeMetric} */ (existing);
    }
    const metric = new GaugeMetric({
      name: fullName,
      help: cfg.help,
      type: 'gauge',
      labelNames: cfg.labelNames,
      maxSeries: normalizeMaxSeries(cfg.maxSeries ?? cfg.maxSeriesPerMetric, this.maxSeriesPerMetric),
      maxLabelValueLength: this.maxLabelValueLength,
      collect: cfg.collect,
    });
    this._metrics.set(fullName, metric);
    return metric;
  }

  /**
   * Register (or retrieve an existing matching) Histogram metric.
   * @param {string | { name: string, help?: string, labelNames?: readonly string[], buckets?: readonly number[], maxSeries?: number, maxSeriesPerMetric?: number, noPrefix?: boolean, collect?: (m: HistogramMetric) => void }} nameOrOptions
   * @param {string | { help?: string, labelNames?: readonly string[], buckets?: readonly number[], maxSeries?: number, maxSeriesPerMetric?: number, noPrefix?: boolean, collect?: (m: HistogramMetric) => void }} [helpOrOptions]
   * @param {{ labelNames?: readonly string[], buckets?: readonly number[], maxSeries?: number, maxSeriesPerMetric?: number, noPrefix?: boolean, collect?: (m: HistogramMetric) => void }} [maybeOptions]
   * @returns {HistogramMetric}
   */
  histogram(nameOrOptions, helpOrOptions, maybeOptions) {
    const cfg = parseMetricArgs(nameOrOptions, helpOrOptions, maybeOptions);
    const fullName = this._resolveName(cfg.name, Boolean(cfg.noPrefix));
    const existing = this._metrics.get(fullName);
    if (existing) {
      this._assertCompatibleMetric(existing, 'histogram', cfg.labelNames, { forbidLe: true });
      return /** @type {HistogramMetric} */ (existing);
    }
    const metric = new HistogramMetric({
      name: fullName,
      help: cfg.help,
      type: 'histogram',
      labelNames: cfg.labelNames,
      buckets: cfg.buckets ?? this.defaultHistogramBuckets,
      maxSeries: normalizeMaxSeries(cfg.maxSeries ?? cfg.maxSeriesPerMetric, this.maxSeriesPerMetric),
      maxLabelValueLength: this.maxLabelValueLength,
      collect: cfg.collect,
    });
    this._metrics.set(fullName, metric);
    return metric;
  }

  /**
   * Register a scrape-time collector hook executed atomically before rendering metrics.
   * @param {() => void} fn
   * @returns {() => void} Unregister callback
   */
  addCollector(fn) {
    if (typeof fn !== 'function') {
      throw new TypeError('addCollector(fn) requires a function.');
    }
    this._collectors.add(fn);
    return () => {
      this._collectors.delete(fn);
    };
  }

  /** @param {() => void} fn */
  removeCollector(fn) {
    return this._collectors.delete(fn);
  }

  /** @param {string} name */
  getMetric(name) {
    return this._metrics.get(name) ?? (this.prefix ? this._metrics.get(`${this.prefix}${name}`) : undefined);
  }

  /** @param {string} name */
  hasMetric(name) {
    return this.getMetric(name) !== undefined;
  }

  /** @param {string} name */
  removeMetric(name) {
    if (this._metrics.delete(name)) return true;
    if (this.prefix) return this._metrics.delete(`${this.prefix}${name}`);
    return false;
  }

  /** Reset values on all registered metrics without unregistering them. */
  resetMetrics() {
    for (const metric of this._metrics.values()) {
      metric.reset();
    }
  }

  /** Remove all registered metrics and collectors. */
  clear() {
    this._metrics.clear();
    this._collectors.clear();
  }

  /**
   * Render all registered metrics in Prometheus text exposition format 0.0.4.
   * @returns {string}
   */
  renderPrometheus() {
    for (const collector of this._collectors) {
      try {
        collector();
      } catch {
        // Isolate collector faults so healthy metrics always render
      }
    }

    /** @type {string[]} */
    const blocks = [];
    for (const metric of this._metrics.values()) {
      const rendered = metric.renderPrometheus();
      if (rendered) blocks.push(rendered);
    }
    return blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
  }
}

// ============================================================================
// DataSource Pool Inspection Helper
// ============================================================================

/**
 * Safely inspect connection pool stats on `@nulweld/orm` native drivers (`poolStats`),
 * custom DataSources (`getPoolStats()`), or adapted external pools (`pg.Pool` / `mysql2`).
 * @param {any} ds
 * @returns {{ total: number, active: number, idle: number, waiting: number } | null}
 */
function readDataSourcePoolStats(ds) {
  if (!ds || typeof ds !== 'object') return null;
  /** @type {any} */
  let raw = null;
  try {
    if (typeof ds.getPoolStats === 'function') {
      raw = ds.getPoolStats();
    } else if (ds.poolStats && typeof ds.poolStats === 'object') {
      raw = ds.poolStats;
    } else if (typeof ds.driver?.getPoolStats === 'function') {
      raw = ds.driver.getPoolStats();
    } else if (ds.driver?.poolStats && typeof ds.driver.poolStats === 'object') {
      raw = ds.driver.poolStats;
    } else if (ds.driver?.pool && typeof ds.driver.pool === 'object') {
      raw = ds.driver.pool;
    } else if (typeof ds.totalCount === 'number' || typeof ds.idleCount === 'number') {
      raw = ds;
    }
  } catch {
    return null;
  }

  if (!raw || typeof raw !== 'object') return null;

  if (typeof raw.total === 'number' || typeof raw.active === 'number' || typeof raw.idle === 'number') {
    const idle = Number.isFinite(raw.idle) ? raw.idle : 0;
    const total = Number.isFinite(raw.total)
      ? raw.total
      : (Number.isFinite(raw.active) ? raw.active : 0) + idle;
    const active = Number.isFinite(raw.active) ? raw.active : Math.max(0, total - idle);
    const waiting = Number.isFinite(raw.waiting) ? raw.waiting : 0;
    return { total, active, idle, waiting };
  }

  if (typeof raw.totalCount === 'number' || typeof raw.idleCount === 'number') {
    const total = Number.isFinite(raw.totalCount) ? raw.totalCount : 0;
    const idle = Number.isFinite(raw.idleCount) ? raw.idleCount : 0;
    const active = Math.max(0, total - idle);
    const waiting = Number.isFinite(raw.waitingCount) ? raw.waitingCount : 0;
    return { total, active, idle, waiting };
  }

  // mysql2 pool internal fallback
  if (raw._allConnections && Array.isArray(raw._allConnections)) {
    const total = raw._allConnections.length;
    const idle = Array.isArray(raw._freeConnections) ? raw._freeConnections.length : 0;
    const waiting = Array.isArray(raw._connectionQueue) ? raw._connectionQueue.length : 0;
    return { total, active: Math.max(0, total - idle), idle, waiting };
  }

  return null;
}

// ============================================================================
// MetricsService
// ============================================================================

/**
 * Injectable observability service managing a `MetricsRegistry`, automatic
 * `node:diagnostics_channel` subscriptions (`nulweld:http:request`, `nulweld:orm:query`,
 * `nulweld:ws:message`), Node.js memory & event-loop lag gauges, and ORM DataSource pool stats.
 */
export class MetricsService {
  /**
   * @param {{
   *   prefix?: string,
   *   collectDefaultMetrics?: boolean,
   *   collectDiagnostics?: boolean,
   *   maxSeriesPerMetric?: number,
   *   maxLabelValueLength?: number,
   *   histogramBuckets?: readonly number[],
   *   eventLoopResolutionMs?: number,
   *   normalizePath?: (pathname: string, event: any) => string,
   *   dataSource?: any | any[],
   *   registry?: MetricsRegistry,
   * }} [options]
   */
  constructor(options = {}) {
    this.prefix = assertValidPrefix(options.prefix ?? 'nulweld_');
    this._collectDefaultMetrics = options.collectDefaultMetrics !== false;
    this._collectDiagnostics = options.collectDiagnostics !== false;
    this._normalizePath = typeof options.normalizePath === 'function' ? options.normalizePath : null;
    this._closed = false;

    this.registry =
      options.registry instanceof MetricsRegistry
        ? options.registry
        : new MetricsRegistry({
            prefix: '',
            maxSeriesPerMetric: options.maxSeriesPerMetric,
            maxLabelValueLength: options.maxLabelValueLength,
            histogramBuckets: options.histogramBuckets,
          });

    const buckets = normalizeHistogramBuckets(options.histogramBuckets);

    /** @type {Array<{ channel: string, listener: (msg: any, name: string | symbol) => void }>} */
    this._channelSubscriptions = [];
    /** @type {Array<() => void>} */
    this._collectorRemovers = [];
    /** @type {ReturnType<typeof monitorEventLoopDelay> | null} */
    this._eventLoopMonitor = null;
    this._eventLoopMonitorEnabled = false;
    /** @type {Map<any, { name: string }>} */
    this._dataSources = new Map();

    // Built-in diagnostics metrics
    /** @type {CounterMetric | null} */
    this.httpRequestsTotal = null;
    /** @type {HistogramMetric | null} */
    this.httpRequestDurationSeconds = null;
    /** @type {CounterMetric | null} */
    this.ormQueriesTotal = null;
    /** @type {HistogramMetric | null} */
    this.ormQueryDurationSeconds = null;
    /** @type {CounterMetric | null} */
    this.wsMessagesTotal = null;
    /** @type {CounterMetric | null} */
    this.wsMessageBytesTotal = null;

    // Built-in Node.js runtime metrics
    /** @type {GaugeMetric | null} */
    this.processResidentMemoryBytes = null;
    /** @type {GaugeMetric | null} */
    this.nodejsHeapSizeUsedBytes = null;
    /** @type {GaugeMetric | null} */
    this.nodejsEventloopLagP50Seconds = null;
    /** @type {GaugeMetric | null} */
    this.nodejsEventloopLagP99Seconds = null;

    // Built-in ORM DataSource pool metrics (lazily registered on first registerDataSource)
    /** @type {GaugeMetric | null} */
    this.ormPoolConnections = null;
    /** @type {GaugeMetric | null} */
    this.ormDataSourceUp = null;
    /** @type {(() => void) | null} */
    this._removeDataSourceCollector = null;

    try {
      if (this._collectDiagnostics) {
        this._setupDiagnostics(buckets);
      }

      if (this._collectDefaultMetrics) {
        const resMs =
          typeof options.eventLoopResolutionMs === 'number' &&
          Number.isInteger(options.eventLoopResolutionMs) &&
          options.eventLoopResolutionMs >= 1
            ? options.eventLoopResolutionMs
            : 20;
        this._setupDefaultNodeMetrics(resMs);
      }

      if (options.dataSource) {
        const list = Array.isArray(options.dataSource) ? options.dataSource : [options.dataSource];
        for (const ds of list) {
          if (ds) this.registerDataSource(ds);
        }
      }
    } catch (err) {
      this.onModuleDestroy();
      throw err;
    }
  }

  /** Whether this service has been closed/destroyed via `onModuleDestroy()`. */
  get isClosed() {
    return this._closed;
  }

  /** Whether the `perf_hooks.monitorEventLoopDelay()` histogram is currently active. */
  get isEventLoopMonitorEnabled() {
    return this._eventLoopMonitorEnabled;
  }

  /** Standard Prometheus text exposition Content-Type header value. */
  get contentType() {
    return this.registry.contentType;
  }

  /**
   * Subscribe to `nulweld:http:request`, `nulweld:orm:query`, and `nulweld:ws:message`.
   * @param {readonly number[]} buckets
   */
  _setupDiagnostics(buckets) {
    const p = this.prefix;

    this.httpRequestsTotal = this.registry.counter(`${p}http_requests_total`, 'Total HTTP requests handled', {
      labelNames: ['method', 'path', 'status'],
      noPrefix: true,
    });
    this.httpRequestDurationSeconds = this.registry.histogram(
      `${p}http_request_duration_seconds`,
      'HTTP request duration in seconds',
      {
        labelNames: ['method', 'path'],
        buckets,
        noPrefix: true,
      }
    );

    this.ormQueriesTotal = this.registry.counter(`${p}orm_queries_total`, 'Total ORM queries executed', {
      labelNames: ['dialect', 'operation', 'entity', 'status'],
      noPrefix: true,
    });
    this.ormQueryDurationSeconds = this.registry.histogram(
      `${p}orm_query_duration_seconds`,
      'ORM query duration in seconds',
      {
        labelNames: ['dialect', 'operation', 'entity'],
        buckets,
        noPrefix: true,
      }
    );

    this.wsMessagesTotal = this.registry.counter(`${p}ws_messages_total`, 'Total WebSocket messages received', {
      labelNames: ['gateway', 'path', 'type'],
      noPrefix: true,
    });
    this.wsMessageBytesTotal = this.registry.counter(
      `${p}ws_message_bytes_total`,
      'Total WebSocket message payload bytes received',
      {
        labelNames: ['gateway', 'path', 'type'],
        noPrefix: true,
      }
    );

    const onHttpRequest = (msg) => {
      if (this._closed || !msg || typeof msg !== 'object') return;
      try {
        const method = String(msg.method || 'UNKNOWN').toUpperCase();
        const rawPath = typeof msg.pathname === 'string' ? msg.pathname : (typeof msg.path === 'string' ? msg.path : '/');
        const matchedRoute = typeof msg.route === 'string' && msg.route.length > 0 ? msg.route : null;
        const defaultLabelPath = matchedRoute ?? (msg.route === null ? UNMATCHED_ROUTE_LABEL : rawPath);
        let labelPath = defaultLabelPath;
        if (this._normalizePath) {
          try {
            const normalized = this._normalizePath(rawPath, msg);
            if (typeof normalized === 'string' && normalized.length > 0) labelPath = normalized;
          } catch {
            labelPath = defaultLabelPath;
          }
        }
        const status = String(msg.status ?? 0);
        this.httpRequestsTotal?.inc({ method, path: labelPath, status });

        if (typeof msg.durationMs === 'number' && Number.isFinite(msg.durationMs) && msg.durationMs >= 0) {
          this.httpRequestDurationSeconds?.observe({ method, path: labelPath }, msg.durationMs / 1000);
        }
      } catch {
        // Isolate telemetry faults so diagnostics_channel never triggers uncaughtException
      }
    };

    const onOrmQuery = (msg) => {
      if (this._closed || !msg || typeof msg !== 'object') return;
      try {
        const dialect = String(msg.dialect || 'unknown');
        const operation = typeof msg.operation === 'string' && msg.operation.length > 0
          ? msg.operation
          : extractSqlVerb(msg.sql);
        const entity = typeof msg.entity === 'string' && msg.entity.length > 0 ? msg.entity : 'raw';
        const status = msg.error ? 'error' : 'ok';

        this.ormQueriesTotal?.inc({ dialect, operation, entity, status });

        if (typeof msg.durationMs === 'number' && Number.isFinite(msg.durationMs) && msg.durationMs >= 0) {
          this.ormQueryDurationSeconds?.observe({ dialect, operation, entity }, msg.durationMs / 1000);
        }
      } catch {
        // Isolate telemetry faults so diagnostics_channel never triggers uncaughtException
      }
    };

    const onWsMessage = (msg) => {
      if (this._closed || !msg || typeof msg !== 'object') return;
      try {
        const gateway = typeof msg.gateway === 'string' && msg.gateway.length > 0 ? msg.gateway : 'default';
        const path = typeof msg.path === 'string' && msg.path.length > 0 ? msg.path : '/';
        const type = msg.isBinary ? 'binary' : 'text';

        this.wsMessagesTotal?.inc({ gateway, path, type });

        if (typeof msg.bytes === 'number' && Number.isFinite(msg.bytes) && msg.bytes >= 0) {
          this.wsMessageBytesTotal?.inc({ gateway, path, type }, msg.bytes);
        }
      } catch {
        // Isolate telemetry faults so diagnostics_channel never triggers uncaughtException
      }
    };

    this._subscribeChannel(HTTP_CHANNEL, onHttpRequest);
    this._subscribeChannel(ORM_CHANNEL, onOrmQuery);
    this._subscribeChannel(WS_CHANNEL, onWsMessage);
  }

  /**
   * @param {string} channelName
   * @param {(msg: any, name: string | symbol) => void} listener
   */
  _subscribeChannel(channelName, listener) {
    diagnostics_channel.subscribe(channelName, listener);
    this._channelSubscriptions.push({ channel: channelName, listener });
  }

  /**
   * Configure standard Node.js runtime gauges using `process.memoryUsage()` and `perf_hooks.monitorEventLoopDelay()`.
   * @param {number} resolutionMs
   */
  _setupDefaultNodeMetrics(resolutionMs) {
    this.processResidentMemoryBytes = this.registry.gauge(
      'process_resident_memory_bytes',
      'Resident memory size in bytes',
      { noPrefix: true }
    );
    this.nodejsHeapSizeUsedBytes = this.registry.gauge(
      'nodejs_heap_size_used_bytes',
      'Process heap space used in bytes',
      { noPrefix: true }
    );
    this.nodejsEventloopLagP50Seconds = this.registry.gauge(
      'nodejs_eventloop_lag_p50_seconds',
      '50th percentile of recorded event loop delay in seconds',
      { noPrefix: true }
    );
    this.nodejsEventloopLagP99Seconds = this.registry.gauge(
      'nodejs_eventloop_lag_p99_seconds',
      '99th percentile of recorded event loop delay in seconds',
      { noPrefix: true }
    );

    if (typeof monitorEventLoopDelay === 'function') {
      const eld = monitorEventLoopDelay({ resolution: resolutionMs });
      eld.enable();
      this._eventLoopMonitor = eld;
      this._eventLoopMonitorEnabled = true;
    }

    const collectDefault = () => {
      if (this._closed) return;
      const mem = process.memoryUsage();
      this.processResidentMemoryBytes?.set(mem.rss);
      this.nodejsHeapSizeUsedBytes?.set(mem.heapUsed);

      if (this._eventLoopMonitor && this._eventLoopMonitorEnabled) {
        const p50Ns = this._eventLoopMonitor.percentile(50);
        const p99Ns = this._eventLoopMonitor.percentile(99);
        this.nodejsEventloopLagP50Seconds?.set(Number.isFinite(p50Ns) && p50Ns > 0 ? p50Ns / 1e9 : 0);
        this.nodejsEventloopLagP99Seconds?.set(Number.isFinite(p99Ns) && p99Ns > 0 ? p99Ns / 1e9 : 0);
      } else {
        this.nodejsEventloopLagP50Seconds?.set(0);
        this.nodejsEventloopLagP99Seconds?.set(0);
      }
    };

    // Prime initial sample values so gauges exist immediately even before first scrape
    collectDefault();
    this._collectorRemovers.push(this.registry.addCollector(collectDefault));
  }

  /**
   * Register an `@nulweld/orm` `DataSource` (or pool-exposing object) for scrape-time
   * pool & connectivity gauge reporting.
   * @param {any} dataSource
   * @param {string} [name]
   * @returns {() => void} Unregister callback
   */
  registerDataSource(dataSource, name) {
    if (!dataSource || typeof dataSource !== 'object') {
      throw new TypeError('registerDataSource(dataSource) requires a DataSource or pool object.');
    }
    const dsName = typeof name === 'string' && name.length > 0
      ? name
      : (typeof dataSource.name === 'string' && dataSource.name.length > 0 ? dataSource.name : 'default');

    this._dataSources.set(dataSource, { name: dsName });

    if (!this.ormPoolConnections) {
      const p = this.prefix;
      this.ormPoolConnections = this.registry.gauge(
        `${p}orm_pool_connections`,
        'ORM driver connection pool counts by state',
        { labelNames: ['datasource', 'dialect', 'state'], noPrefix: true }
      );
      this.ormDataSourceUp = this.registry.gauge(
        `${p}orm_datasource_up`,
        'Whether the registered ORM DataSource is initialized/connected (1 = up, 0 = down)',
        { labelNames: ['datasource', 'dialect'], noPrefix: true }
      );

      const collectDataSources = () => {
        if (this._closed) return;
        for (const [ds, meta] of this._dataSources) {
          const dialect = String(ds.dialect?.name || ds.type || 'unknown');
          const isUp =
            typeof ds.isInitialized === 'boolean'
              ? ds.isInitialized
              : (typeof ds.driver?.isConnected === 'boolean' ? ds.driver.isConnected : true);
          this.ormDataSourceUp?.set({ datasource: meta.name, dialect }, isUp ? 1 : 0);

          const pool = readDataSourcePoolStats(ds);
          if (pool) {
            this.ormPoolConnections?.set({ datasource: meta.name, dialect, state: 'total' }, pool.total);
            this.ormPoolConnections?.set({ datasource: meta.name, dialect, state: 'active' }, pool.active);
            this.ormPoolConnections?.set({ datasource: meta.name, dialect, state: 'idle' }, pool.idle);
            this.ormPoolConnections?.set({ datasource: meta.name, dialect, state: 'waiting' }, pool.waiting);
          }
        }
      };

      this._removeDataSourceCollector = this.registry.addCollector(collectDataSources);
      this._collectorRemovers.push(this._removeDataSourceCollector);
    }

    return () => {
      this.unregisterDataSource(dataSource);
    };
  }

  /**
   * Unregister a previously registered `DataSource`.
   * @param {any} dataSource
   * @returns {boolean}
   */
  unregisterDataSource(dataSource) {
    const removed = this._dataSources.delete(dataSource);
    if (removed) {
      this.ormPoolConnections?.reset();
      this.ormDataSourceUp?.reset();
    }
    return removed;
  }

  /**
   * Register (or retrieve) a custom Counter metric (automatically applying `this.prefix` unless `noPrefix: true`).
   * @param {Parameters<MetricsRegistry['counter']>[0]} nameOrOptions
   * @param {Parameters<MetricsRegistry['counter']>[1]} [helpOrOptions]
   * @param {Parameters<MetricsRegistry['counter']>[2]} [maybeOptions]
   * @returns {CounterMetric}
   */
  counter(nameOrOptions, helpOrOptions, maybeOptions) {
    const cfg = parseMetricArgs(nameOrOptions, helpOrOptions, maybeOptions);
    if (!cfg.noPrefix && this.prefix && typeof cfg.name === 'string' && !cfg.name.startsWith(this.prefix)) {
      cfg.name = `${this.prefix}${cfg.name}`;
    }
    cfg.noPrefix = true;
    return this.registry.counter(cfg);
  }

  /**
   * Register (or retrieve) a custom Gauge metric (automatically applying `this.prefix` unless `noPrefix: true`).
   * @param {Parameters<MetricsRegistry['gauge']>[0]} nameOrOptions
   * @param {Parameters<MetricsRegistry['gauge']>[1]} [helpOrOptions]
   * @param {Parameters<MetricsRegistry['gauge']>[2]} [maybeOptions]
   * @returns {GaugeMetric}
   */
  gauge(nameOrOptions, helpOrOptions, maybeOptions) {
    const cfg = parseMetricArgs(nameOrOptions, helpOrOptions, maybeOptions);
    if (!cfg.noPrefix && this.prefix && typeof cfg.name === 'string' && !cfg.name.startsWith(this.prefix)) {
      cfg.name = `${this.prefix}${cfg.name}`;
    }
    cfg.noPrefix = true;
    return this.registry.gauge(cfg);
  }

  /**
   * Register (or retrieve) a custom Histogram metric (automatically applying `this.prefix` unless `noPrefix: true`).
   * @param {Parameters<MetricsRegistry['histogram']>[0]} nameOrOptions
   * @param {Parameters<MetricsRegistry['histogram']>[1]} [helpOrOptions]
   * @param {Parameters<MetricsRegistry['histogram']>[2]} [maybeOptions]
   * @returns {HistogramMetric}
   */
  histogram(nameOrOptions, helpOrOptions, maybeOptions) {
    const cfg = parseMetricArgs(nameOrOptions, helpOrOptions, maybeOptions);
    if (!cfg.noPrefix && this.prefix && typeof cfg.name === 'string' && !cfg.name.startsWith(this.prefix)) {
      cfg.name = `${this.prefix}${cfg.name}`;
    }
    cfg.noPrefix = true;
    return this.registry.histogram(cfg);
  }

  /**
   * Render all metrics in Prometheus exposition format 0.0.4.
   * @returns {string}
   */
  render() {
    return this.registry.renderPrometheus();
  }

  /**
   * NestJS/Nulweld lifecycle hook: unsubscribe all `diagnostics_channel` listeners
   * and disable `monitorEventLoopDelay()` cleanly so zero listeners or native handles leak.
   */
  onModuleDestroy() {
    if (this._closed) return;
    this._closed = true;

    for (let i = 0; i < this._channelSubscriptions.length; i++) {
      const sub = this._channelSubscriptions[i];
      try {
        diagnostics_channel.unsubscribe(sub.channel, sub.listener);
      } catch {
        // ignore already unsubscribed
      }
    }
    this._channelSubscriptions.length = 0;

    if (this._eventLoopMonitor) {
      try {
        this._eventLoopMonitor.disable();
      } catch {
        // ignore
      }
      this._eventLoopMonitor = null;
      this._eventLoopMonitorEnabled = false;
    }

    for (let i = 0; i < this._collectorRemovers.length; i++) {
      try {
        this._collectorRemovers[i]();
      } catch {
        // ignore
      }
    }
    this._collectorRemovers.length = 0;
    this._removeDataSourceCollector = null;
    this._dataSources.clear();
  }

  /** Alias for `onModuleDestroy()`. */
  close() {
    this.onModuleDestroy();
  }

  /** Node 24 `using` explicit resource management support. */
  [DISPOSE]() {
    this.onModuleDestroy();
  }
}

// ============================================================================
// MetricsModule
// ============================================================================

/**
 * Dynamic `MetricsModule` exposing Prometheus metrics at `GET /metrics` (configurable).
 *
 * Security-by-default:
 * - Explicit `guards` are enforced; when `guards` are supplied without `public: true`,
 *   `isPublic` is NOT set (matching `HealthModule` H-8).
 * - When `public` is omitted and no `guards` are set, `isPublic` is NOT set, so global
 *   guards (such as `app.useGlobalGuards(AuthGuard)`) protect `/metrics` by default
 *   unless `public: true` is explicitly opted in.
 */
export const MetricsModule = {
  /**
   * @param {{
   *   path?: string,
   *   prefix?: string,
   *   collectDefaultMetrics?: boolean,
   *   collectDiagnostics?: boolean,
   *   guards?: any[],
   *   public?: boolean,
   *   maxSeriesPerMetric?: number,
   *   maxLabelValueLength?: number,
   *   histogramBuckets?: readonly number[],
   *   eventLoopResolutionMs?: number,
   *   normalizePath?: (pathname: string, event: any) => string,
   *   dataSource?: any | any[],
   *   registry?: MetricsRegistry,
   *   enabled?: boolean,
   *   global?: boolean,
   * }} [options]
   */
  forRoot(options = {}) {
    const rawPath = typeof options.path === 'string' && options.path.trim() ? options.path.trim() : '/metrics';
    const metricsPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    const isGlobal = options.global ?? true;
    const guards = Array.isArray(options.guards) ? [...options.guards] : [];
    const hasExplicitPublic = typeof options.public === 'boolean';
    const explicitPublic = hasExplicitPublic ? options.public : undefined;

    const controllers =
      options.enabled === false
        ? []
        : [
            defineController('/', {
              name: 'MetricsController',
              tags: ['Metrics'],
              guards,
              meta: hasExplicitPublic ? { [ROUTE_META_KEYS.PUBLIC]: explicitPublic } : {},
              setup() {
                const metricsService = inject(MetricsService);
                return {
                  scrape: route.get(metricsPath, {
                    summary: 'Prometheus metrics exposition',
                    ...(hasExplicitPublic ? { public: explicitPublic } : {}),
                    meta: { openapi: false },
                    headers: { 'cache-control': 'no-store' },
                    handler: () =>
                      new Response(metricsService.render(), {
                        status: 200,
                        headers: {
                          'content-type': metricsService.contentType,
                          'cache-control': 'no-store',
                        },
                      }),
                  }),
                };
              },
            }),
          ];

    return {
      module: defineModule({ name: 'MetricsModule', global: isGlobal }),
      global: isGlobal,
      controllers,
      providers: [
        { provide: METRICS_OPTIONS, useValue: options },
        {
          provide: MetricsService,
          inject: options.dataSource === undefined ? [{ token: DATA_SOURCE_TOKEN, optional: true }] : [],
          useFactory: (injectedDs) => {
            const ds = options.dataSource !== undefined ? options.dataSource : injectedDs;
            return new MetricsService({
              prefix: options.prefix,
              collectDefaultMetrics: options.collectDefaultMetrics,
              collectDiagnostics: options.collectDiagnostics,
              maxSeriesPerMetric: options.maxSeriesPerMetric,
              maxLabelValueLength: options.maxLabelValueLength,
              histogramBuckets: options.histogramBuckets,
              eventLoopResolutionMs: options.eventLoopResolutionMs,
              normalizePath: options.normalizePath,
              dataSource: ds,
              registry: options.registry,
            });
          },
        },
        {
          provide: MetricsRegistry,
          inject: [MetricsService],
          useFactory: (svc) => svc.registry,
        },
      ],
      exports: [MetricsService, MetricsRegistry, METRICS_OPTIONS],
    };
  },
};

// ============================================================================
// OpenTelemetry Duck-Typed Bridge (`createOpenTelemetryBridge`)
// ============================================================================

const OTEL_SPAN_KIND_SERVER = 1;
const OTEL_SPAN_KIND_CLIENT = 2;
const OTEL_SPAN_KIND_CONSUMER = 4;
const OTEL_SPAN_STATUS_ERROR = 2;

/**
 * Resolve the list of `diagnostics_channel` names requested for the OpenTelemetry bridge.
 * @param {readonly string[] | { http?: boolean, orm?: boolean, ws?: boolean } | undefined} channels
 * @returns {string[]}
 */
function resolveBridgeChannels(channels) {
  if (channels === undefined) return [...DEFAULT_OTEL_CHANNELS];
  if (Array.isArray(channels)) {
    return [...new Set(channels.filter((c) => typeof c === 'string' && c.length > 0))];
  }
  if (channels && typeof channels === 'object') {
    /** @type {string[]} */
    const out = [];
    if (channels.http !== false) out.push(HTTP_CHANNEL);
    if (channels.orm !== false) out.push(ORM_CHANNEL);
    if (channels.ws !== false) out.push(WS_CHANNEL);
    return out;
  }
  throw new TypeError('createOpenTelemetryBridge: `channels` must be an array of channel names or { http?, orm?, ws? }.');
}

/**
 * Emit a completed duck-typed OpenTelemetry span given name, options, timing, and optional error.
 * Supports standard `@opentelemetry/api` `tracer.startSpan()` (and falls back to `startActiveSpan()`).
 * @param {any} tracer
 * @param {{
 *   name: string,
 *   kind: number,
 *   attributes: Record<string, string | number | boolean>,
 *   durationMs?: number,
 *   error?: unknown,
 *   errorMessage?: string,
 * }} spec
 */
function emitOtelSpan(tracer, spec) {
  if (!tracer || typeof tracer !== 'object') return;
  const endTime = Date.now();
  const durationMs =
    typeof spec.durationMs === 'number' && Number.isFinite(spec.durationMs) && spec.durationMs >= 0
      ? spec.durationMs
      : 0;
  const startTime = endTime - durationMs;

  const spanOpts = {
    kind: spec.kind,
    startTime,
    attributes: spec.attributes,
  };

  /** @param {any} span */
  const finalizeSpan = (span) => {
    if (!span || typeof span !== 'object') return;
    try {
      if (spec.error || spec.errorMessage) {
        if (spec.error && typeof span.recordException === 'function') {
          span.recordException(spec.error);
        }
        if (typeof span.setStatus === 'function') {
          const msg =
            spec.errorMessage ||
            (spec.error instanceof Error ? spec.error.message : String(spec.error));
          span.setStatus({ code: OTEL_SPAN_STATUS_ERROR, message: msg });
        }
      }
    } finally {
      if (typeof span.end === 'function') {
        span.end(endTime);
      }
    }
  };

  if (typeof tracer.startSpan === 'function') {
    const span = tracer.startSpan(spec.name, spanOpts);
    finalizeSpan(span);
  } else if (typeof tracer.startActiveSpan === 'function') {
    tracer.startActiveSpan(spec.name, spanOpts, (span) => {
      finalizeSpan(span);
    });
  }
}

/**
 * Serialize an OpenTelemetry metric attribute bag into a bijective, collision-free lookup key
 * for bounded-cardinality tracking.
 * @param {Record<string, string | number | boolean>} attrs
 * @returns {string}
 */
function serializeOtelAttrKey(attrs) {
  const keys = Object.keys(attrs);
  keys.sort();
  let out = '';
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = String(attrs[k]);
    out += `${k.length}:${k}=${v.length}:${v};`;
  }
  return out;
}

/**
 * Create a bounded-cardinality attribute gate for a single OpenTelemetry Meter instrument.
 * Tracks at most `maxSeries` distinct attribute combinations and collapses any excess
 * combinations into a single `overflowAttrs` series.
 * @param {number} maxSeries
 * @param {Record<string, string | number | boolean>} overflowAttrs
 */
function createOtelSeriesGate(maxSeries, overflowAttrs) {
  /** @type {Set<string>} */
  const seen = new Set();
  const frozenOverflow = Object.freeze({ ...overflowAttrs });
  const overflowKey = serializeOtelAttrKey(frozenOverflow);
  /** @param {Record<string, string | number | boolean>} attrs */
  return (attrs) => {
    const key = serializeOtelAttrKey(attrs);
    if (seen.has(key)) return attrs;
    if (key === overflowKey) return frozenOverflow;
    if (seen.size >= maxSeries) return frozenOverflow;
    seen.add(key);
    return attrs;
  };
}

/**
 * Zero-dependency bridge connecting Nulweld's `node:diagnostics_channel` telemetry
 * (`nulweld:http:request`, `nulweld:orm:query`, `nulweld:ws:message`) to any standard
 * OpenTelemetry `Tracer` and/or `Meter` duck-typed instance.
 *
 * Returns `{ close(), [Symbol.dispose](), closed, channels }`.
 *
 * @param {{
 *   tracer?: {
 *     startSpan?: (name: string, options?: Record<string, any>) => any,
 *     startActiveSpan?: (name: string, options?: Record<string, any>, fn?: (span: any) => any) => any,
 *   },
 *   meter?: {
 *     createCounter?: (name: string, options?: { description?: string, unit?: string }) => { add: (value: number, attributes?: Record<string, any>) => void },
 *     createHistogram?: (name: string, options?: { description?: string, unit?: string }) => { record: (value: number, attributes?: Record<string, any>) => void },
 *   },
 *   channels?: readonly string[] | { http?: boolean, orm?: boolean, ws?: boolean },
 *   includeSql?: boolean,
 *   normalizePath?: (pathname: string, event: any) => string,
 *   maxSeriesPerMetric?: number,
 *   onError?: (error: unknown, channel: string) => void,
 * }} [options]
 */
export function createOpenTelemetryBridge(options = {}) {
  const tracer = options.tracer ?? null;
  const meter = options.meter ?? null;
  const includeSql = Boolean(options.includeSql);
  const normalizePath = typeof options.normalizePath === 'function' ? options.normalizePath : null;
  const maxSeries = normalizeMaxSeries(options.maxSeriesPerMetric, DEFAULT_MAX_SERIES_PER_METRIC);
  const onError = typeof options.onError === 'function' ? options.onError : null;
  const channelList = resolveBridgeChannels(options.channels);

  /** @type {Array<{ channel: string, listener: (msg: any, name: string | symbol) => void }>} */
  const subscriptions = [];
  let closed = false;

  const hasTracer = Boolean(tracer && (typeof tracer.startSpan === 'function' || typeof tracer.startActiveSpan === 'function'));
  const hasMeter = Boolean(meter && (typeof meter.createCounter === 'function' || typeof meter.createHistogram === 'function'));

  // Create OTel Meter instruments only for enabled channels
  const enabledSet = new Set(channelList);
  const httpCounter =
    hasMeter && enabledSet.has(HTTP_CHANNEL) && typeof meter?.createCounter === 'function'
      ? meter.createCounter('http.server.requests', { description: 'Total HTTP requests handled', unit: '{request}' })
      : null;
  const httpDuration =
    hasMeter && enabledSet.has(HTTP_CHANNEL) && typeof meter?.createHistogram === 'function'
      ? meter.createHistogram('http.server.request.duration', { description: 'HTTP request duration in seconds', unit: 's' })
      : null;

  const ormCounter =
    hasMeter && enabledSet.has(ORM_CHANNEL) && typeof meter?.createCounter === 'function'
      ? meter.createCounter('db.client.operations', { description: 'Total ORM database operations', unit: '{operation}' })
      : null;
  const ormDuration =
    hasMeter && enabledSet.has(ORM_CHANNEL) && typeof meter?.createHistogram === 'function'
      ? meter.createHistogram('db.client.operation.duration', { description: 'ORM database operation duration in seconds', unit: 's' })
      : null;

  const wsCounter =
    hasMeter && enabledSet.has(WS_CHANNEL) && typeof meter?.createCounter === 'function'
      ? meter.createCounter('ws.server.messages', { description: 'Total WebSocket messages received', unit: '{message}' })
      : null;
  const wsBytesCounter =
    hasMeter && enabledSet.has(WS_CHANNEL) && typeof meter?.createCounter === 'function'
      ? meter.createCounter('ws.server.message.bytes', { description: 'Total WebSocket message bytes received', unit: 'By' })
      : null;

  const gateHttpCounter = httpCounter
    ? createOtelSeriesGate(maxSeries, {
        'http.request.method': OVERFLOW_LABEL_VALUE,
        'http.route': OVERFLOW_LABEL_VALUE,
        'http.response.status_code': OVERFLOW_LABEL_VALUE,
      })
    : null;
  const gateHttpDuration = httpDuration
    ? createOtelSeriesGate(maxSeries, {
        'http.request.method': OVERFLOW_LABEL_VALUE,
        'http.route': OVERFLOW_LABEL_VALUE,
      })
    : null;
  const gateOrmCounter = ormCounter
    ? createOtelSeriesGate(maxSeries, {
        'db.system': OVERFLOW_LABEL_VALUE,
        'db.operation.name': OVERFLOW_LABEL_VALUE,
        'db.collection.name': OVERFLOW_LABEL_VALUE,
      })
    : null;
  const gateOrmDuration = ormDuration
    ? createOtelSeriesGate(maxSeries, {
        'db.system': OVERFLOW_LABEL_VALUE,
        'db.operation.name': OVERFLOW_LABEL_VALUE,
        'db.collection.name': OVERFLOW_LABEL_VALUE,
      })
    : null;
  const gateWsCounter = wsCounter
    ? createOtelSeriesGate(maxSeries, {
        'messaging.system': 'websocket',
        'messaging.destination.name': OVERFLOW_LABEL_VALUE,
        'nulweld.ws.gateway': OVERFLOW_LABEL_VALUE,
        'nulweld.ws.type': OVERFLOW_LABEL_VALUE,
      })
    : null;
  const gateWsBytes = wsBytesCounter
    ? createOtelSeriesGate(maxSeries, {
        'messaging.system': 'websocket',
        'messaging.destination.name': OVERFLOW_LABEL_VALUE,
        'nulweld.ws.gateway': OVERFLOW_LABEL_VALUE,
        'nulweld.ws.type': OVERFLOW_LABEL_VALUE,
      })
    : null;

  /** @type {Map<string, any>} */
  const customCounters = new Map();

  if (hasTracer || hasMeter) {
    for (const ch of channelList) {
      /** @type {(msg: any) => void} */
      let listener;

      if (ch === HTTP_CHANNEL) {
        listener = (msg) => {
          if (closed || !msg || typeof msg !== 'object') return;
          try {
            const method = String(msg.method || 'UNKNOWN').toUpperCase();
            const pathname = typeof msg.pathname === 'string' ? msg.pathname : (typeof msg.path === 'string' ? msg.path : '/');
            const matchedRoute = typeof msg.route === 'string' && msg.route.length > 0 ? msg.route : null;
            const status = typeof msg.status === 'number' ? msg.status : 0;
            const durationMs = typeof msg.durationMs === 'number' && Number.isFinite(msg.durationMs) ? Math.max(0, msg.durationMs) : 0;

            /** @type {Record<string, string | number | boolean>} */
            const attrs = {
              'http.request.method': method,
              'url.path': pathname,
              'http.response.status_code': status,
            };
            if (matchedRoute) attrs['http.route'] = matchedRoute;
            if (typeof msg.requestId === 'string' && msg.requestId) attrs['nulweld.request_id'] = msg.requestId;
            if (typeof msg.traceId === 'string' && msg.traceId) attrs['nulweld.trace_id'] = msg.traceId;

            if (hasTracer) {
              emitOtelSpan(tracer, {
                name: `${method} ${matchedRoute || pathname}`,
                kind: OTEL_SPAN_KIND_SERVER,
                attributes: attrs,
                durationMs,
                errorMessage: status >= 500 ? `HTTP ${status}` : undefined,
              });
            }

            if (hasMeter) {
              let metricRoute = matchedRoute ?? UNMATCHED_ROUTE_LABEL;
              if (normalizePath) {
                try {
                  const normalized = normalizePath(pathname, msg);
                  if (typeof normalized === 'string' && normalized.length > 0) {
                    metricRoute = normalized;
                  }
                } catch {
                  metricRoute = matchedRoute ?? UNMATCHED_ROUTE_LABEL;
                }
              }
              if (typeof httpCounter?.add === 'function' && gateHttpCounter) {
                const metricAttrs = gateHttpCounter({
                  'http.request.method': method,
                  'http.route': metricRoute,
                  'http.response.status_code': status,
                });
                httpCounter.add(1, metricAttrs);
              }
              if (typeof httpDuration?.record === 'function' && gateHttpDuration) {
                const durationAttrs = gateHttpDuration({
                  'http.request.method': method,
                  'http.route': metricRoute,
                });
                httpDuration.record(durationMs / 1000, durationAttrs);
              }
            }
          } catch (err) {
            onError?.(err, ch);
          }
        };
      } else if (ch === ORM_CHANNEL) {
        listener = (msg) => {
          if (closed || !msg || typeof msg !== 'object') return;
          try {
            const dialect = String(msg.dialect || 'unknown');
            const operation =
              typeof msg.operation === 'string' && msg.operation.length > 0
                ? msg.operation
                : extractSqlVerb(msg.sql);
            const entity = typeof msg.entity === 'string' && msg.entity.length > 0 ? msg.entity : 'raw';
            const durationMs = typeof msg.durationMs === 'number' && Number.isFinite(msg.durationMs) ? Math.max(0, msg.durationMs) : 0;

            /** @type {Record<string, string | number | boolean>} */
            const attrs = {
              'db.system': dialect,
              'db.operation.name': operation,
              'db.collection.name': entity,
            };
            if (typeof msg.inTransaction === 'boolean') attrs['db.in_transaction'] = msg.inTransaction;
            if (typeof msg.rowCount === 'number' && Number.isFinite(msg.rowCount)) attrs['db.row_count'] = msg.rowCount;
            if (includeSql && typeof msg.sql === 'string') {
              attrs['db.query.text'] = msg.sql.length > 1024 ? msg.sql.slice(0, 1024) : msg.sql;
            }

            if (hasTracer) {
              emitOtelSpan(tracer, {
                name: `db.${dialect}.${operation}`,
                kind: OTEL_SPAN_KIND_CLIENT,
                attributes: attrs,
                durationMs,
                error: msg.error,
              });
            }

            if (hasMeter) {
              if (typeof ormCounter?.add === 'function' && gateOrmCounter) {
                const metricAttrs = gateOrmCounter({
                  'db.system': dialect,
                  'db.operation.name': operation,
                  'db.collection.name': entity,
                  ...(msg.error ? { 'error.type': msg.error instanceof Error ? msg.error.name : 'Error' } : {}),
                });
                ormCounter.add(1, metricAttrs);
              }
              if (typeof ormDuration?.record === 'function' && gateOrmDuration) {
                const durationAttrs = gateOrmDuration({
                  'db.system': dialect,
                  'db.operation.name': operation,
                  'db.collection.name': entity,
                });
                ormDuration.record(durationMs / 1000, durationAttrs);
              }
            }
          } catch (err) {
            onError?.(err, ch);
          }
        };
      } else if (ch === WS_CHANNEL) {
        listener = (msg) => {
          if (closed || !msg || typeof msg !== 'object') return;
          try {
            const gateway = typeof msg.gateway === 'string' && msg.gateway.length > 0 ? msg.gateway : 'default';
            const path = typeof msg.path === 'string' && msg.path.length > 0 ? msg.path : '/';
            const isBinary = Boolean(msg.isBinary);
            const bytes = typeof msg.bytes === 'number' && Number.isFinite(msg.bytes) ? Math.max(0, msg.bytes) : 0;

            /** @type {Record<string, string | number | boolean>} */
            const attrs = {
              'messaging.system': 'websocket',
              'messaging.destination.name': path,
              'messaging.operation.name': 'receive',
              'messaging.message.body.size': bytes,
              'nulweld.ws.gateway': gateway,
              'nulweld.ws.is_binary': isBinary,
            };

            if (hasTracer) {
              emitOtelSpan(tracer, {
                name: `ws.message ${path}`,
                kind: OTEL_SPAN_KIND_CONSUMER,
                attributes: attrs,
                durationMs: 0,
              });
            }

            if (hasMeter) {
              const metricAttrs = {
                'messaging.system': 'websocket',
                'messaging.destination.name': path,
                'nulweld.ws.gateway': gateway,
                'nulweld.ws.type': isBinary ? 'binary' : 'text',
              };
              if (typeof wsCounter?.add === 'function' && gateWsCounter) {
                wsCounter.add(1, gateWsCounter(metricAttrs));
              }
              if (typeof wsBytesCounter?.add === 'function' && gateWsBytes) {
                wsBytesCounter.add(bytes, gateWsBytes(metricAttrs));
              }
            }
          } catch (err) {
            onError?.(err, ch);
          }
        };
      } else {
        // Generic custom diagnostics_channel bridge
        if (hasMeter && typeof meter?.createCounter === 'function') {
          customCounters.set(
            ch,
            meter.createCounter(`nulweld.channel.${ch.replace(/[^a-zA-Z0-9._-]/g, '_')}.events`, {
              description: `Events published on diagnostics channel ${ch}`,
            })
          );
        }
        listener = (msg) => {
          if (closed) return;
          try {
            const durationMs =
              msg && typeof msg === 'object' && typeof msg.durationMs === 'number' && Number.isFinite(msg.durationMs)
                ? Math.max(0, msg.durationMs)
                : 0;
            const attrs = { 'nulweld.channel': ch };
            if (hasTracer) {
              emitOtelSpan(tracer, {
                name: ch,
                kind: 0,
                attributes: attrs,
                durationMs,
                error: msg && typeof msg === 'object' ? msg.error : undefined,
              });
            }
            const c = customCounters.get(ch);
            if (typeof c?.add === 'function') {
              c.add(1, attrs);
            }
          } catch (err) {
            onError?.(err, ch);
          }
        };
      }

      diagnostics_channel.subscribe(ch, listener);
      subscriptions.push({ channel: ch, listener });
    }
  }

  const close = () => {
    if (closed) return;
    closed = true;
    for (let i = 0; i < subscriptions.length; i++) {
      const sub = subscriptions[i];
      try {
        diagnostics_channel.unsubscribe(sub.channel, sub.listener);
      } catch {
        // ignore
      }
    }
    subscriptions.length = 0;
  };

  return {
    close,
    [DISPOSE]: close,
    get closed() {
      return closed;
    },
    channels: Object.freeze([...channelList]),
  };
}
