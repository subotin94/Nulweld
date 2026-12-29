// @ts-check
/**
 * Styled Nulweld Vite-inspired Minimal-Luxe ANSI Dev Logger & Structured JSON Prod Logger.
 * Automatically enriches entries with AsyncLocalStorage `requestId` & `traceId`,
 * redacts sensitive keys recursively, formats colorized `key=value` metadata,
 * HTTP latency bars, slow SQL queries, and rounded startup banners.
 * Zero external dependencies.
 */

import { isError, isProductionEnv } from './compat.js';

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
  brightRed: '\x1b[91m',
  brightGreen: '\x1b[92m',
  brightYellow: '\x1b[93m',
  brightBlue: '\x1b[94m',
  brightMagenta: '\x1b[95m',
  brightCyan: '\x1b[96m',
});

const LEVEL_PRIORITY = Object.freeze({
  verbose: 5,
  debug: 10,
  sql: 15,
  info: 20,
  warn: 30,
  error: 40,
  fatal: 50,
  silent: 99,
});

/** NestJS level names accepted for `level` / `LOG_LEVEL` and mapped onto the native ones. */
const LEVEL_ALIASES = Object.freeze({
  log: 'info',
  warning: 'warn',
  trace: 'verbose',
  off: 'silent',
  none: 'silent',
});

/**
 * @param {unknown} level
 * @returns {string}
 */
function normalizeLevelName(level) {
  const name = String(level ?? '').trim().toLowerCase();
  return Object.hasOwn(LEVEL_ALIASES, name) ? LEVEL_ALIASES[name] : name;
}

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
  'cookie',
  'setcookie',
  'creditcard',
  'cvv',
  'ssn',
  'privatekey',
  'databaseurl',
]);

const DEFAULT_REDACT_SET = new Set(DEFAULT_REDACT_KEYS);

const SENSITIVE_KEY_PATTERNS = Object.freeze([
  'secret',
  'password',
  'passphrase',
  'token',
  'apikey',
  'privatekey',
  'authorization',
  'cookie',
  'databaseurl',
]);

const MAX_REDACT_DEPTH = 16;

/**
 * Normalize a key name for separator-insensitive redaction matching (`api_key`, `api-key` -> `apikey`).
 * @param {string} key
 * @returns {string}
 */
function normalizeRedactKey(key) {
  return String(key).toLowerCase().replace(/[-_]/g, '');
}

/**
 * Check whether an object key matches explicit redaction keys or sensitive patterns.
 * @param {string} key
 * @param {Set<string>} redactSet
 * @returns {boolean}
 */
function isSensitiveKey(key, redactSet) {
  const lower = String(key).toLowerCase();
  const normalized = normalizeRedactKey(key);
  if (redactSet && (redactSet.has(lower) || redactSet.has(normalized))) return true;
  for (let i = 0; i < SENSITIVE_KEY_PATTERNS.length; i++) {
    if (normalized.includes(SENSITIVE_KEY_PATTERNS[i])) return true;
  }
  return false;
}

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
    str = str
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '')
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
  } else {
    str = str.replace(/[\r\n]+/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '');
  }
  return str;
}

/**
 * Visible character length after stripping ANSI sequences.
 * @param {string} str
 * @returns {number}
 */
function visibleLength(str) {
  return String(str ?? '').replace(ANSI_ESCAPE_RE, '').length;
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
 * Format a compact human-readable byte count.
 * @param {number} bytes
 * @returns {string}
 */
function formatCompactBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}kB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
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
  const filled = '▪'.repeat(blocks);
  const empty = '·'.repeat(Math.max(0, 8 - blocks));
  const label = ms < 10 ? `${ms.toFixed(1)}ms` : `${Math.round(ms)}ms`;
  if (!useColor) return `${filled}${empty} ${label}`;
  const color = ms >= 500 ? ANSI.red : ms >= 100 ? ANSI.yellow : ANSI.green;
  return `${color}${filled}${ANSI.gray}${empty}${ANSI.reset} ${ANSI.dim}${label.padStart(6)}${ANSI.reset}`;
}

/**
 * Colorize HTTP method badge (Vite soft foreground style).
 * @param {string} method
 * @param {boolean} useColor
 * @returns {string}
 */
function formatHttpMethod(method, useColor) {
  const upper = String(method || 'GET').toUpperCase();
  const padded = upper.padEnd(6);
  if (!useColor) return padded;
  switch (upper) {
    case 'GET': return `${ANSI.cyan}${ANSI.bold}${padded}${ANSI.reset}`;
    case 'POST': return `${ANSI.green}${ANSI.bold}${padded}${ANSI.reset}`;
    case 'PUT':
    case 'PATCH': return `${ANSI.yellow}${ANSI.bold}${padded}${ANSI.reset}`;
    case 'DELETE': return `${ANSI.red}${ANSI.bold}${padded}${ANSI.reset}`;
    default: return `${ANSI.magenta}${ANSI.bold}${padded}${ANSI.reset}`;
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
 * Format minimal-luxe level badge (`● INF`, `▲ WRN`, `✖ ERR`, `◆ DBG`, `◈ SQL`).
 * @param {string} level
 * @param {boolean} useColor
 * @returns {string}
 */
function formatLevelBadge(level, useColor) {
  switch (level) {
    case 'verbose':
      return useColor ? `${ANSI.gray}◇ ${ANSI.bold}VRB${ANSI.reset}` : '◇ VRB';
    case 'fatal':
      return useColor ? `${ANSI.brightRed}✖ ${ANSI.bold}FTL${ANSI.reset}` : '✖ FTL';
    case 'debug':
      return useColor ? `${ANSI.magenta}◆ ${ANSI.bold}DBG${ANSI.reset}` : '◆ DBG';
    case 'sql':
      return useColor ? `${ANSI.brightBlue}◈ ${ANSI.bold}SQL${ANSI.reset}` : '◈ SQL';
    case 'warn':
      return useColor ? `${ANSI.yellow}▲ ${ANSI.bold}WRN${ANSI.reset}` : '▲ WRN';
    case 'error':
      return useColor ? `${ANSI.red}✖ ${ANSI.bold}ERR${ANSI.reset}` : '✖ ERR';
    case 'info':
    default:
      return useColor ? `${ANSI.green}● ${ANSI.bold}INF${ANSI.reset}` : '● INF';
  }
}

/**
 * Format a single metadata value into crisp colorized `key=value` representation.
 * @param {any} value
 * @param {boolean} useColor
 * @param {number} [depth]
 * @returns {string}
 */
function formatMetaValue(value, useColor, depth = 0) {
  if (value === null) return useColor ? `${ANSI.gray}null${ANSI.reset}` : 'null';
  if (value === undefined) return useColor ? `${ANSI.gray}undefined${ANSI.reset}` : 'undefined';

  if (typeof value === 'boolean') {
    return useColor ? `${ANSI.magenta}${value}${ANSI.reset}` : String(value);
  }
  if (typeof value === 'number') {
    return useColor ? `${ANSI.yellow}${value}${ANSI.reset}` : String(value);
  }
  if (typeof value === 'string') {
    const safe = sanitizeLogText(value);
    if (safe === '[REDACTED]') {
      return useColor ? `${ANSI.dim}${ANSI.magenta}[REDACTED]${ANSI.reset}` : '[REDACTED]';
    }
    const needsQuotes = safe.length === 0 || /[\s="'`{}[\],]/.test(safe);
    const rendered = needsQuotes ? JSON.stringify(safe) : safe;
    return useColor ? `${ANSI.white}${rendered}${ANSI.reset}` : rendered;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return useColor ? `${ANSI.gray}[]${ANSI.reset}` : '[]';
    if (depth >= 2) {
      let jsonStr;
      try {
        jsonStr = JSON.stringify(value);
      } catch {
        jsonStr = '[Unserializable]';
      }
      const safe = sanitizeLogText(jsonStr);
      return useColor ? `${ANSI.dim}${safe}${ANSI.reset}` : safe;
    }
    const items = value.map((v) => formatMetaValue(v, useColor, depth + 1)).join(useColor ? `${ANSI.gray}, ${ANSI.reset}` : ', ');
    return useColor ? `${ANSI.gray}[${ANSI.reset}${items}${ANSI.gray}]${ANSI.reset}` : `[${items}]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined);
    if (keys.length === 0) return useColor ? `${ANSI.gray}{}${ANSI.reset}` : '{}';
    if (depth >= 2) {
      let jsonStr;
      try {
        jsonStr = JSON.stringify(value);
      } catch {
        jsonStr = '[Unserializable]';
      }
      const safe = sanitizeLogText(jsonStr);
      return useColor ? `${ANSI.dim}${safe}${ANSI.reset}` : safe;
    }
    const inner = keys
      .map((k) => {
        const safeK = sanitizeLogText(k);
        const keyPart = useColor ? `${ANSI.gray}${safeK}=${ANSI.reset}` : `${safeK}=`;
        return `${keyPart}${formatMetaValue(value[k], useColor, depth + 1)}`;
      })
      .join(useColor ? `${ANSI.gray} ${ANSI.reset}` : ' ');
    return useColor ? `${ANSI.gray}{${ANSI.reset}${inner}${ANSI.gray}}${ANSI.reset}` : `{${inner}}`;
  }
  return sanitizeLogText(value);
}

/**
 * Format metadata record into clean aligned `key=value` pairs.
 * @param {Record<string, any>} meta
 * @param {boolean} useColor
 * @returns {string}
 */
function formatMetaPairs(meta, useColor) {
  const keys = Object.keys(meta).filter((k) => meta[k] !== undefined);
  if (keys.length === 0) return '';
  return keys
    .map((k) => {
      const safeKey = sanitizeLogText(k);
      const keyStr = useColor ? `${ANSI.dim}${safeKey}=${ANSI.reset}` : `${safeKey}=`;
      return `${keyStr}${formatMetaValue(meta[k], useColor, 0)}`;
    })
    .join(' ');
}

/**
 * Format an Error stack with dimmed Node internals and a subtle rail.
 * @param {string} stack
 * @param {boolean} useColor
 * @returns {string}
 */
function formatErrorStack(stack, useColor) {
  const safeStack = sanitizeLogText(stack, true);
  const lines = safeStack.split('\n');
  const rail = useColor ? `${ANSI.gray}│${ANSI.reset}` : '|';
  return lines
    .map((ln, idx) => {
      const trimmed = ln.trimEnd();
      if (idx === 0) {
        return `  ${rail} ${useColor ? `${ANSI.red}${ANSI.bold}${trimmed}${ANSI.reset}` : trimmed}`;
      }
      const isInternal = /\bnode:internal\/|\bnode:diagnostics_channel\b/.test(trimmed);
      if (!useColor) return `  ${rail} ${trimmed}`;
      return `  ${rail} ${isInternal ? ANSI.gray : ANSI.dim}${trimmed}${ANSI.reset}`;
    })
    .join('\n');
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
 * Recursively redact sensitive keys while protecting against circular references,
 * excessive nesting depth, DAG false-positives, and custom `toJSON`/function leaks.
 * @param {any} value
 * @param {Set<string>} redactSet
 * @param {WeakSet<object>} [seen]
 * @param {number} [depth]
 * @returns {any}
 */
export function redactSensitive(value, redactSet = DEFAULT_REDACT_SET, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'function') return undefined;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'symbol') return value.toString();
  if (typeof value !== 'object') return value;
  if (isError(value)) return serializeError(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  if (Buffer.isBuffer(value)) return `<Buffer ${value.length}B>`;
  if (depth > MAX_REDACT_DEPTH) return '[MaxDepth]';
  if (seen.has(value)) return '[Circular]';

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactSensitive(item, redactSet, seen, depth + 1));
    }

    /** @type {Record<string, any>} */
    const out = Object.create(null);
    for (const key of Object.keys(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (isSensitiveKey(key, redactSet)) {
        out[key] = '[REDACTED]';
        continue;
      }
      let propVal;
      try {
        propVal = value[key];
      } catch {
        out[key] = '[Unreadable]';
        continue;
      }
      if (typeof propVal === 'function') continue;
      out[key] = redactSensitive(propVal, redactSet, seen, depth + 1);
    }
    return out;
  } finally {
    // Remove non-circular DAG node on stack exit so shared references are not misreported as circular
    seen.delete(value);
  }
}

/**
 * Structured, Vite-inspired ANSI Dev Logger & JSON Prod Logger for `@nulweld/server`.
 */
export class Logger {
  /**
   * @param {{
   *   context?: string,
   *   level?: 'verbose' | 'debug' | 'sql' | 'info' | 'log' | 'warn' | 'error' | 'fatal' | 'silent',
   *   format?: 'pretty' | 'json' | 'auto',
   *   colors?: boolean,
   *   redactKeys?: string[],
   *   slowSqlMs?: number,
   *   write?: (line: string, level: string) => void,
   * }} [options]
   */
  constructor(options = {}) {
    this.context = options.context || 'Nulweld';
    this.level = normalizeLevelName(options.level || process.env.LOG_LEVEL || 'info');
    const fmt = options.format || 'auto';
    if (fmt === 'pretty' || fmt === 'json') {
      this.format = fmt;
    } else {
      this.format = isProductionEnv() ? 'json' : 'pretty';
    }
    if (options.colors !== undefined) {
      this.colors = Boolean(options.colors);
    } else if (this.format !== 'pretty') {
      this.colors = false;
    } else if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') {
      this.colors = false;
    } else if (process.env.FORCE_COLOR !== undefined) {
      this.colors = process.env.FORCE_COLOR !== '0' && process.env.FORCE_COLOR.toLowerCase() !== 'false';
    } else if (process.env.TERM === 'dumb') {
      this.colors = false;
    } else {
      this.colors = true;
    }
    this.slowSqlMs = typeof options.slowSqlMs === 'number' ? options.slowSqlMs : 100;
    const extraRedact = Array.isArray(options.redactKeys)
      ? options.redactKeys.flatMap((k) => [String(k).toLowerCase(), normalizeRedactKey(String(k))])
      : [];
    this._redactKeys = new Set([...DEFAULT_REDACT_KEYS, ...extraRedact]);
    this._write = typeof options.write === 'function'
      ? options.write
      : (line, lvl) => {
          const stream = lvl === 'error' || lvl === 'warn' || lvl === 'fatal' ? process.stderr : process.stdout;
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
    const targetPrio = LEVEL_PRIORITY[normalizeLevelName(level)] ?? LEVEL_PRIORITY.info;
    const minPrio = LEVEL_PRIORITY[normalizeLevelName(this.level)] ?? LEVEL_PRIORITY.info;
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
      let serialized;
      try {
        serialized = JSON.stringify(record);
      } catch {
        serialized = JSON.stringify({
          timestamp: record.timestamp,
          level: record.level,
          context: record.context,
          msg: record.msg,
          ...(requestId ? { requestId } : {}),
          ...(traceId ? { traceId } : {}),
          serializationError: true,
        });
      }
      this._write(serialized, level);
      return;
    }

    const c = this.colors;
    const ts = c ? `${ANSI.dim}${formatShortTime(now)}${ANSI.reset}` : formatShortTime(now);
    const badge = formatLevelBadge(level, c);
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
    const extraPairs = formatMetaPairs(extra, c);
    const extraStr = extraPairs ? `  ${extraPairs}` : '';

    const safeMsg = sanitizeLogText(msg);
    const styledMsg =
      !c
        ? safeMsg
        : level === 'error' || level === 'fatal'
          ? `${ANSI.brightRed}${safeMsg}${ANSI.reset}`
          : level === 'warn'
            ? `${ANSI.yellow}${safeMsg}${ANSI.reset}`
            : safeMsg;

    let line = `${ts}  ${badge}  ${ctxBadge}${reqHash} ${styledMsg}${extraStr}`;
    if (errObj && errObj.stack) {
      line += `\n${formatErrorStack(errObj.stack, c)}`;
    }
    this._write(line, level);
  }

  /** Most detailed level, below `debug` (NestJS `verbose`). @param {string} msg @param {any} [meta] */
  verbose(msg, meta) {
    this._emit('verbose', msg, meta);
  }

  /** @param {string} msg @param {any} [meta] */
  debug(msg, meta) {
    this._emit('debug', msg, meta);
  }

  /** Unrecoverable failure, above `error` (NestJS `fatal`). @param {string} msg @param {any} [meta] */
  fatal(msg, meta) {
    this._emit('fatal', msg, meta);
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
   * Render a Vite-style rounded startup banner card in pretty mode, or a structured JSON record in prod mode.
   * @param {string} title
   * @param {Array<[string, string] | { label: string, value: string, accent?: 'cyan' | 'green' | 'yellow' | 'dim' }>} rows
   * @param {{ subtitle?: string }} [opts]
   */
  banner(title, rows = [], opts = {}) {
    if (!this.isLevelEnabled('info')) return;
    const safeTitle = sanitizeLogText(title);
    const safeSubtitle = opts?.subtitle ? sanitizeLogText(opts.subtitle) : '';
    const normalized = rows
      .filter(Boolean)
      .map((r) =>
        Array.isArray(r)
          ? { label: sanitizeLogText(r[0]), value: sanitizeLogText(r[1]), accent: /** @type {const} */ ('cyan') }
          : { label: sanitizeLogText(r.label), value: sanitizeLogText(r.value), accent: r.accent || 'cyan' },
      );

    if (this.format === 'json') {
      /** @type {Record<string, any>} */
      const meta = Object.create(null);
      for (const r of normalized) {
        if (r.label && r.label !== '__proto__' && r.label !== 'constructor' && r.label !== 'prototype') {
          meta[r.label] = r.value;
        }
      }
      this._emit('info', safeTitle, meta);
      return;
    }

    const c = this.colors;
    const labelWidth = normalized.reduce((max, r) => Math.max(max, r.label.length), 0);
    const header = c
      ? `${ANSI.bold}${ANSI.brightCyan}◆ ${safeTitle}${ANSI.reset}${safeSubtitle ? `${ANSI.dim} · ${safeSubtitle}${ANSI.reset}` : ''}`
      : `◆ ${safeTitle}${safeSubtitle ? ` · ${safeSubtitle}` : ''}`;

    const body = normalized.map((r) => {
      const lbl = r.label.padEnd(labelWidth);
      const styledLabel = c ? `${ANSI.dim}${lbl}${ANSI.reset}` : lbl;
      let styledVal = r.value;
      if (c) {
        if (r.accent === 'green') styledVal = `${ANSI.green}${r.value}${ANSI.reset}`;
        else if (r.accent === 'yellow') styledVal = `${ANSI.yellow}${r.value}${ANSI.reset}`;
        else if (r.accent === 'dim') styledVal = `${ANSI.dim}${r.value}${ANSI.reset}`;
        else styledVal = `${ANSI.cyan}${r.value}${ANSI.reset}`;
      }
      const arrow = c ? `${ANSI.cyan}▸${ANSI.reset}` : '▸';
      return ` ${arrow} ${styledLabel}   ${styledVal}`;
    });

    let innerWidth = Math.max(52, visibleLength(header) + 4);
    for (const line of body) {
      innerWidth = Math.max(innerWidth, visibleLength(line) + 4);
    }

    const border = (s) => (c ? `${ANSI.gray}${s}${ANSI.reset}` : s);
    const topFill = Math.max(1, innerWidth - visibleLength(header) - 3);
    const out = [
      '',
      `  ${border('╭─')} ${header} ${border('─'.repeat(topFill) + '╮')}`,
      `  ${border('│')}${' '.repeat(innerWidth)}${border('│')}`,
    ];
    for (const line of body) {
      const pad = Math.max(0, innerWidth - 2 - visibleLength(line));
      out.push(`  ${border('│')} ${line}${' '.repeat(pad)} ${border('│')}`);
    }
    out.push(`  ${border('│')}${' '.repeat(innerWidth)}${border('│')}`);
    out.push(`  ${border('╰' + '─'.repeat(innerWidth) + '╯')}`);
    out.push('');
    this._write(out.join('\n'), 'info');
  }

  /**
   * Log an HTTP access line with method colors, status colors, and a latency bar.
   * @param {{ method: string, path: string, status: number, durationMs: number, requestId?: string, bytes?: number }} info
   */
  http(info) {
    const level = info.status >= 500 ? 'error' : info.status >= 400 ? 'warn' : 'info';
    if (!this.isLevelEnabled(level)) return;
    if (this.format === 'json') {
      this._emit(level, `${info.method} ${info.path} ${info.status}`, {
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
    const badge = formatLevelBadge(level, c);
    const ctxBadge = c ? `${ANSI.cyan}[HTTP]${ANSI.reset}` : '[HTTP]';
    const safeReqId = requestId ? sanitizeLogText(String(requestId)).slice(0, 8) : '';
    const reqHash = safeReqId
      ? (c ? ` ${ANSI.gray}#${safeReqId}${ANSI.reset}` : ` #${safeReqId}`)
      : '';
    const methodPart = formatHttpMethod(sanitizeLogText(info.method), c);
    const statusPart = formatHttpStatus(info.status, c);
    const latencyPart = formatLatencyBar(info.durationMs, c);
    const bytesStr =
      typeof info.bytes === 'number' && info.bytes >= 0
        ? (c ? ` ${ANSI.gray}${formatCompactBytes(info.bytes)}${ANSI.reset}` : ` ${formatCompactBytes(info.bytes)}`)
        : '';
    const safePath = sanitizeLogText(info.path);
    const line = `${ts}  ${badge}  ${ctxBadge}${reqHash} ${methodPart} ${safePath}  ${statusPart}  ${latencyPart}${bytesStr}`;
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
    const badge = formatLevelBadge(isSlow ? 'warn' : 'sql', c);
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
      ? `  ${c ? `${ANSI.dim}params=${ANSI.reset}` : 'params='}${formatMetaValue(redactSensitive(meta.params, this._redactKeys), c, 1)}`
      : '';
    const safeQuery = sanitizeLogText(query);
    const sqlText = isSlow && c ? `${ANSI.yellow}${safeQuery}${ANSI.reset}` : (c ? `${ANSI.white}${safeQuery}${ANSI.reset}` : safeQuery);
    this._write(`${ts}  ${badge}  ${ctxBadge}${reqHash}${slowTag} ${sqlText}${redactedParams}`, level);
  }
}
