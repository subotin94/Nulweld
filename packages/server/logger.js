// @ts-check
/**
 * Styled Nulweld / NestJS-inspired ANSI Dev Logger & Structured JSON Prod Logger.
 * Automatically enriches entries with AsyncLocalStorage `requestId` & `traceId`,
 * redacts sensitive keys recursively, and formats HTTP latency bars & slow SQL queries.
 * Zero external dependencies.
 */

import { isError } from './compat.js';

const ANSI = Object.freeze({
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  gray: '\x1b[90m',
  bgRed: '\x1b[41m',
  bgGreen: '\x1b[42m',
  bgYellow: '\x1b[43m',
  bgBlue: '\x1b[44m',
  bgMagenta: '\x1b[45m',
  black: '\x1b[30m',
});

const LEVEL_PRIORITY = Object.freeze({
  debug: 10,
  sql: 15,
  info: 20,
  warn: 30,
  error: 40,
  silent: 99,
});

const DEFAULT_REDACT_KEYS = Object.freeze([
  'password',
  'passwordhash',
  'passphrase',
  'authorization',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'secret',
  'apikey',
  'api_key',
  'cookie',
  'set-cookie',
  'creditcard',
  'cvv',
  'ssn',
  'privatekey',
]);

/**
 * Optional ambient context provider (registered by `RequestContext` in `di.js`
 * so `logger.js` has zero circular imports).
 * @type {() => ({ requestId?: string, traceId?: string, tenantId?: string } | undefined)}
 */
let ambientContextGetter = () => undefined;

/**
 * Bind an AsyncLocalStorage context reader for automatic `requestId`/`traceId` log enrichment.
 * @param {() => ({ requestId?: string, traceId?: string, tenantId?: string } | undefined)} getter
 */
export function setLoggerContextProvider(getter) {
  ambientContextGetter = typeof getter === 'function' ? getter : () => undefined;
}

const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

/**
 * Strip ANSI escape sequences and C0/C1 control characters from untrusted log strings
 * to prevent terminal escape injection and log-line forging.
 * @param {unknown} value
 * @param {boolean} [allowNewline]
 * @returns {string}
 */
function sanitizeLogText(value, allowNewline = false) {
  let str = String(value ?? '').replace(ANSI_ESCAPE_RE, '');
  if (allowNewline) {
    str = str.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
  } else {
    str = str.replace(/[\r\n]+/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '');
  }
  return str;
}

/**
 * Format timestamp as `HH:MM:SS.mmm` for compact aligned dev logs.
 * @param {Date} date
 * @returns {string}
 */
function formatShortTime(date) {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

/**
 * Build a visual latency bar for HTTP access logs.
 * @param {number} durationMs
 * @param {boolean} useColor
 * @returns {string}
 */
function formatLatencyBar(durationMs, useColor) {
  const ms = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
  const blocks = Math.min(8, Math.max(1, Math.ceil(Math.log2(ms + 1))));
  const bar = '▪'.repeat(blocks) + '·'.repeat(Math.max(0, 8 - blocks));
  const label = ms < 10 ? `${ms.toFixed(1)}ms` : `${Math.round(ms)}ms`;
  if (!useColor) return `${bar} ${label}`;
  const color = ms >= 500 ? ANSI.red : ms >= 100 ? ANSI.yellow : ANSI.green;
  return `${color}${bar}${ANSI.reset} ${ANSI.dim}${label.padStart(6)}${ANSI.reset}`;
}

/**
 * Colorize HTTP method badge.
 * @param {string} method
 * @param {boolean} useColor
 * @returns {string}
 */
function formatHttpMethod(method, useColor) {
  const m = String(method || 'GET').toUpperCase().padEnd(6);
  if (!useColor) return m;
  switch (method.toUpperCase()) {
    case 'GET': return `${ANSI.cyan}${ANSI.bold}${m}${ANSI.reset}`;
    case 'POST': return `${ANSI.green}${ANSI.bold}${m}${ANSI.reset}`;
    case 'PUT':
    case 'PATCH': return `${ANSI.yellow}${ANSI.bold}${m}${ANSI.reset}`;
    case 'DELETE': return `${ANSI.red}${ANSI.bold}${m}${ANSI.reset}`;
    default: return `${ANSI.magenta}${ANSI.bold}${m}${ANSI.reset}`;
  }
}

/**
 * Colorize HTTP status code.
 * @param {number} status
 * @param {boolean} useColor
 * @returns {string}
 */
function formatHttpStatus(status, useColor) {
  const s = String(status);
  if (!useColor) return s;
  if (status >= 500) return `${ANSI.red}${ANSI.bold}${s}${ANSI.reset}`;
  if (status >= 400) return `${ANSI.yellow}${ANSI.bold}${s}${ANSI.reset}`;
  if (status >= 300) return `${ANSI.cyan}${s}${ANSI.reset}`;
  return `${ANSI.green}${ANSI.bold}${s}${ANSI.reset}`;
}

/**
 * Format level pill (`INF`, `WRN`, `ERR`, `DBG`, `SQL`).
 * @param {string} level
 * @param {boolean} useColor
 * @returns {string}
 */
function formatLevelPill(level, useColor) {
  switch (level) {
    case 'debug':
      return useColor ? `${ANSI.bgMagenta}${ANSI.white}${ANSI.bold} DBG ${ANSI.reset}` : 'DBG';
    case 'sql':
      return useColor ? `${ANSI.bgBlue}${ANSI.white}${ANSI.bold} SQL ${ANSI.reset}` : 'SQL';
    case 'warn':
      return useColor ? `${ANSI.bgYellow}${ANSI.black}${ANSI.bold} WRN ${ANSI.reset}` : 'WRN';
    case 'error':
      return useColor ? `${ANSI.bgRed}${ANSI.white}${ANSI.bold} ERR ${ANSI.reset}` : 'ERR';
    case 'info':
    default:
      return useColor ? `${ANSI.bgGreen}${ANSI.black}${ANSI.bold} INF ${ANSI.reset}` : 'INF';
  }
}

/**
 * Serialize an Error safely via `isError`.
 * @param {unknown} err
 * @returns {{ name: string, message: string, stack?: string, status?: number } | undefined}
 */
function serializeError(err) {
  if (!isError(err)) return undefined;
  const anyErr = /** @type {any} */ (err);
  /** @type {any} */
  const out = {
    name: err.name || 'Error',
    message: err.message,
  };
  if (typeof anyErr.status === 'number') out.status = anyErr.status;
  if (err.stack) out.stack = err.stack;
  return out;
}

/**
 * Recursively redact sensitive keys while protecting against circular references.
 * @param {any} value
 * @param {Set<string>} redactSet
 * @param {WeakSet<object>} [seen]
 * @returns {any}
 */
export function redactSensitive(value, redactSet, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return value;
  if (isError(value)) return serializeError(value);
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `<Buffer ${value.length}B>`;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitive(item, redactSet, seen));
  }

  /** @type {Record<string, any>} */
  const out = {};
  for (const key of Object.keys(value)) {
    const lower = key.toLowerCase();
    if (redactSet.has(lower)) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = redactSensitive(value[key], redactSet, seen);
    }
  }
  return out;
}

/**
 * Structured, ANSI-styled Nulweld Server Logger.
 */
export class Logger {
  /**
   * @param {{
   *   context?: string,
   *   level?: 'debug' | 'sql' | 'info' | 'warn' | 'error' | 'silent',
   *   format?: 'pretty' | 'json' | 'auto',
   *   colors?: boolean,
   *   redactKeys?: string[],
   *   slowSqlMs?: number,
   *   write?: (line: string, level: string) => void,
   * }} [options]
   */
  constructor(options = {}) {
    this.context = options.context || 'Nulweld';
    this.level = options.level || (process.env.LOG_LEVEL || 'info').toLowerCase();
    const fmt = options.format || 'auto';
    if (fmt === 'pretty' || fmt === 'json') {
      this.format = fmt;
    } else {
      this.format = process.env.NODE_ENV === 'production' ? 'json' : 'pretty';
    }
    this.colors = options.colors !== undefined
      ? Boolean(options.colors)
      : (this.format === 'pretty' && !process.env.NO_COLOR);
    this.slowSqlMs = typeof options.slowSqlMs === 'number' ? options.slowSqlMs : 100;
    this._redactKeys = new Set([
      ...DEFAULT_REDACT_KEYS,
      ...(Array.isArray(options.redactKeys) ? options.redactKeys.map((k) => String(k).toLowerCase()) : []),
    ]);
    this._write = typeof options.write === 'function'
      ? options.write
      : (line, lvl) => {
          const stream = lvl === 'error' || lvl === 'warn' ? process.stderr : process.stdout;
          stream.write(line + '\n');
        };
  }

  /**
   * Create a child logger scoped to a `[Context]` badge while sharing formatting/sink settings.
   * @param {string} context
   * @returns {Logger}
   */
  child(context) {
    const child = new Logger({
      context,
      level: /** @type {any} */ (this.level),
      format: /** @type {any} */ (this.format),
      colors: this.colors,
      slowSqlMs: this.slowSqlMs,
      write: this._write,
    });
    child._redactKeys = this._redactKeys;
    return child;
  }

  /**
   * @param {string} level
   * @returns {boolean}
   */
  isLevelEnabled(level) {
    const targetPrio = LEVEL_PRIORITY[level] ?? LEVEL_PRIORITY.info;
    const minPrio = LEVEL_PRIORITY[this.level] ?? LEVEL_PRIORITY.info;
    return targetPrio >= minPrio;
  }

  /**
   * Core emit routine.
   * @param {'debug' | 'sql' | 'info' | 'warn' | 'error'} level
   * @param {string} msg
   * @param {Record<string, any> | Error} [meta]
   */
  _emit(level, msg, meta) {
    if (!this.isLevelEnabled(level)) return;

    const now = new Date();
    const ambient = ambientContextGetter();
    let errObj;
    /** @type {Record<string, any>} */
    let cleanMeta = {};

    if (isError(meta)) {
      errObj = serializeError(meta);
    } else if (meta && typeof meta === 'object') {
      const redacted = redactSensitive(meta, this._redactKeys);
      if (redacted && typeof redacted === 'object') {
        if (meta.err && isError(meta.err)) {
          errObj = serializeError(meta.err);
          delete redacted.err;
        } else if (meta.error && isError(meta.error)) {
          errObj = serializeError(meta.error);
          delete redacted.error;
        }
        cleanMeta = redacted;
      }
    }

    const requestId = cleanMeta.requestId || ambient?.requestId;
    const traceId = cleanMeta.traceId || ambient?.traceId;
    const durationMs = typeof cleanMeta.durationMs === 'number' ? cleanMeta.durationMs : undefined;

    if (this.format === 'json') {
      /** @type {Record<string, any>} */
      const record = {
        timestamp: now.toISOString(),
        level,
        context: this.context,
        msg: String(msg),
      };
      if (requestId) record.requestId = requestId;
      if (traceId) record.traceId = traceId;
      if (durationMs !== undefined) record.durationMs = durationMs;
      if (errObj) record.err = errObj;
      for (const [k, v] of Object.entries(cleanMeta)) {
        if (!(k in record) && v !== undefined) {
          record[k] = v;
        }
      }
      this._write(JSON.stringify(record), level);
      return;
    }

    const c = this.colors;
    const ts = c ? `${ANSI.dim}${formatShortTime(now)}${ANSI.reset}` : formatShortTime(now);
    const pill = formatLevelPill(level, c);
    const safeCtx = sanitizeLogText(this.context);
    const ctxBadge = c
      ? `${ANSI.cyan}[${safeCtx}]${ANSI.reset}`
      : `[${safeCtx}]`;
    const safeReqId = requestId ? sanitizeLogText(String(requestId)).slice(0, 8) : '';
    const reqHash = safeReqId
      ? (c ? ` ${ANSI.gray}#${safeReqId}${ANSI.reset}` : ` #${safeReqId}`)
      : '';

    const extra = { ...cleanMeta };
    delete extra.requestId;
    delete extra.traceId;
    const extraKeys = Object.keys(extra).filter((k) => extra[k] !== undefined);
    const extraJson = extraKeys.length > 0 ? sanitizeLogText(JSON.stringify(extra)) : '';
    const extraStr = extraJson
      ? (c ? ` ${ANSI.dim}${extraJson}${ANSI.reset}` : ` ${extraJson}`)
      : '';

    const safeMsg = sanitizeLogText(msg);
    let line = `${ts} ${pill} ${ctxBadge}${reqHash} ${safeMsg}${extraStr}`;
    if (errObj && errObj.stack) {
      const safeStack = sanitizeLogText(errObj.stack, true);
      line += `\n${c ? ANSI.red : ''}${safeStack}${c ? ANSI.reset : ''}`;
    }
    this._write(line, level);
  }

  /** @param {string} msg @param {any} [meta] */
  debug(msg, meta) {
    this._emit('debug', msg, meta);
  }

  /** @param {string} msg @param {any} [meta] */
  info(msg, meta) {
    this._emit('info', msg, meta);
  }

  /** @param {string} msg @param {any} [meta] */
  log(msg, meta) {
    this._emit('info', msg, meta);
  }

  /** @param {string} msg @param {any} [meta] */
  warn(msg, meta) {
    this._emit('warn', msg, meta);
  }

  /** @param {string} msg @param {any} [meta] */
  error(msg, meta) {
    this._emit('error', msg, meta);
  }

  /**
   * Log an HTTP access line with method colors, status colors, and a latency bar.
   * @param {{ method: string, path: string, status: number, durationMs: number, requestId?: string, bytes?: number }} info
   */
  http(info) {
    if (!this.isLevelEnabled('info')) return;
    if (this.format === 'json') {
      this._emit('info', `${info.method} ${info.path} ${info.status}`, {
        method: info.method,
        path: info.path,
        status: info.status,
        durationMs: Number(info.durationMs?.toFixed?.(2) ?? info.durationMs ?? 0),
        requestId: info.requestId,
        bytes: info.bytes,
      });
      return;
    }

    const now = new Date();
    const c = this.colors;
    const ambient = ambientContextGetter();
    const requestId = info.requestId || ambient?.requestId;
    const ts = c ? `${ANSI.dim}${formatShortTime(now)}${ANSI.reset}` : formatShortTime(now);
    const pill = formatLevelPill(info.status >= 500 ? 'error' : info.status >= 400 ? 'warn' : 'info', c);
    const ctxBadge = c ? `${ANSI.cyan}[HTTP]${ANSI.reset}` : '[HTTP]';
    const safeReqId = requestId ? sanitizeLogText(String(requestId)).slice(0, 8) : '';
    const reqHash = safeReqId
      ? (c ? ` ${ANSI.gray}#${safeReqId}${ANSI.reset}` : ` #${safeReqId}`)
      : '';
    const methodPart = formatHttpMethod(sanitizeLogText(info.method), c);
    const statusPart = formatHttpStatus(info.status, c);
    const latencyPart = formatLatencyBar(info.durationMs, c);
    const safePath = sanitizeLogText(info.path);
    const line = `${ts} ${pill} ${ctxBadge}${reqHash} ${methodPart} ${safePath} ${statusPart} ${latencyPart}`;
    this._write(line, info.status >= 500 ? 'error' : 'info');
  }

  /**
   * Log a SQL query with bound params and slow-query highlighting.
   * @param {string} query
   * @param {{ params?: any[], durationMs?: number, slowThresholdMs?: number }} [meta]
   */
  sql(query, meta = {}) {
    const durationMs = typeof meta.durationMs === 'number' ? meta.durationMs : 0;
    const slowThreshold = typeof meta.slowThresholdMs === 'number' ? meta.slowThresholdMs : this.slowSqlMs;
    const isSlow = durationMs >= slowThreshold;
    const level = isSlow ? 'warn' : 'sql';
    if (!this.isLevelEnabled(level)) return;

    if (this.format === 'json') {
      this._emit(level, query, {
        params: meta.params,
        durationMs,
        slow: isSlow,
      });
      return;
    }

    const now = new Date();
    const c = this.colors;
    const ambient = ambientContextGetter();
    const requestId = ambient?.requestId;
    const ts = c ? `${ANSI.dim}${formatShortTime(now)}${ANSI.reset}` : formatShortTime(now);
    const pill = formatLevelPill('sql', c);
    const safeCtx = sanitizeLogText(this.context);
    const ctxBadge = c ? `${ANSI.cyan}[${safeCtx}]${ANSI.reset}` : `[${safeCtx}]`;
    const safeReqId = requestId ? sanitizeLogText(String(requestId)).slice(0, 8) : '';
    const reqHash = safeReqId
      ? (c ? ` ${ANSI.gray}#${safeReqId}${ANSI.reset}` : ` #${safeReqId}`)
      : '';
    const slowTag = isSlow
      ? (c ? ` ${ANSI.yellow}${ANSI.bold}[SLOW ${durationMs.toFixed(1)}ms]${ANSI.reset}` : ` [SLOW ${durationMs.toFixed(1)}ms]`)
      : (c ? ` ${ANSI.dim}(${durationMs.toFixed(1)}ms)${ANSI.reset}` : ` (${durationMs.toFixed(1)}ms)`);
    const redactedParams = Array.isArray(meta.params) && meta.params.length > 0
      ? ` ${c ? ANSI.dim : ''}params=${sanitizeLogText(JSON.stringify(redactSensitive(meta.params, this._redactKeys)))}${c ? ANSI.reset : ''}`
      : '';
    const safeQuery = sanitizeLogText(query);
    const sqlText = isSlow && c ? `${ANSI.yellow}${safeQuery}${ANSI.reset}` : safeQuery;
    this._write(`${ts} ${pill} ${ctxBadge}${reqHash}${slowTag} ${sqlText}${redactedParams}`, level);
  }
}
