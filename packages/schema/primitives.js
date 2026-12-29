// @ts-check
/**
 * Primitive and coercion schemas:
 * `string`, `number`, `bigint`, `boolean`, `date`, `literal`, `enum`,
 * `unknown`, `any`, `void`, plus `coerce.*`.
 */

import { BaseSchema, PARSE_FAIL, cloneMeta, parseOk } from './base.js';
import {
  countDecimals,
  describeValueType,
  escapeRegExp,
  scanForbiddenKeys,
  toSerializableValue,
} from './compat.js';

/**
 * @typedef {import('./base.js').ParseContext} ParseContext
 * @typedef {import('./base.js').SchemaMeta} SchemaMeta
 */

// ---------------------------------------------------------------------------
// Validation Helpers (Zero-ReDoS, Linear Time)
// ---------------------------------------------------------------------------

// Practical RFC 5322 email check without catastrophic backtracking
const EMAIL_RE =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

// Accepts RFC 4122 / RFC 9562 (including UUIDv4, UUIDv7, nil UUID)
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Strict ISO 8601 date-time with timezone offset (Z or ±HH:MM)
const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-](\d{2}):(\d{2}))$/;

/**
 * @param {string} val
 * @returns {boolean}
 */
function isValidEmail(val) {
  if (val.length > 254) return false;
  const atIdx = val.indexOf('@');
  if (atIdx <= 0 || atIdx > 64) return false;
  const local = val.slice(0, atIdx);
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) {
    return false;
  }
  return EMAIL_RE.test(val);
}

const DEFAULT_URL_PROTOCOLS = Object.freeze(['http:', 'https:']);
const URL_UNSAFE_CHARS_RE = /[\s\x00-\x1f\x7f]/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const HOST_PORT_RE = /^(?:localhost|[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+):\d+(?:[/?#]|$)/i;
const URL_TLD_RE = /^(?:[a-z]{2,}|xn--[a-z0-9-]{2,})$/i;

/**
 * Normalizes a protocol allowlist (accepting `'http'` or `'http:'`).
 * @param {readonly string[] | undefined} protocols
 * @returns {readonly string[]}
 */
function normalizeUrlProtocols(protocols) {
  if (!Array.isArray(protocols) || protocols.length === 0) {
    return DEFAULT_URL_PROTOCOLS;
  }
  return protocols.map((p) => {
    const lower = String(p).toLowerCase();
    return lower.endsWith(':') ? lower : `${lower}:`;
  });
}

/**
 * @param {string} val
 * @param {{ protocols?: readonly string[], require_tld?: boolean, require_protocol?: boolean }} [opts]
 * @returns {boolean}
 */
function isValidUrl(val, opts = {}) {
  if (typeof val !== 'string' || val.length === 0 || URL_UNSAFE_CHARS_RE.test(val)) {
    return false;
  }
  const allowed = normalizeUrlProtocols(opts.protocols);
  const hasExplicitScheme = URL_SCHEME_RE.test(val) && !HOST_PORT_RE.test(val);
  let candidate = val;
  if (!hasExplicitScheme) {
    if (opts.require_protocol !== false) {
      return false;
    }
    if (val.startsWith('/') || val.startsWith('\\')) {
      return false;
    }
    candidate = 'http://' + val;
  }
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return false;
  }
  const proto = parsed.protocol.toLowerCase();
  if (!allowed.includes(proto)) {
    return false;
  }
  if ((proto === 'http:' || proto === 'https:') && !parsed.hostname) {
    return false;
  }
  if (opts.require_tld === true) {
    if (parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')) {
      return false;
    }
    const host = parsed.hostname.endsWith('.') ? parsed.hostname.slice(0, -1) : parsed.hostname;
    const parts = host.split('.');
    if (
      parts.length < 2 ||
      parts.some((p) => p.length === 0) ||
      !URL_TLD_RE.test(parts[parts.length - 1])
    ) {
      return false;
    }
  }
  return true;
}

/**
 * @param {number} year
 * @param {number} month 1..12
 * @returns {number}
 */
function daysInMonth(year, month) {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) {
    return 30;
  }
  return 31;
}

/**
 * @param {string} val
 * @returns {boolean}
 */
function isValidIsoDateTime(val) {
  const m = ISO_DATETIME_RE.exec(val);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > daysInMonth(year, month)) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (m[8] !== 'Z') {
    const tzHour = Number(m[9]);
    const tzMinute = Number(m[10]);
    if (tzHour > 23 || tzMinute > 59) return false;
  }
  return true;
}

/**
 * Floating-point-safe divisibility check (`val % step === 0`).
 * @param {number} val
 * @param {number} step
 * @returns {boolean}
 */
function isMultipleOf(val, step) {
  if (!Number.isFinite(val) || !Number.isFinite(step) || step === 0) return false;
  const decCount = Math.max(countDecimals(val), countDecimals(step));
  if (decCount === 0) {
    return val % step === 0;
  }
  const scale = 10 ** decCount;
  if (Number.isFinite(val * scale) && Number.isFinite(step * scale)) {
    const valInt = Math.round(val * scale);
    const stepInt = Math.round(step * scale);
    if (stepInt !== 0) {
      return valInt % stepInt === 0;
    }
  }
  const rem = Math.abs(val % step);
  const absStep = Math.abs(step);
  const eps = Number.EPSILON * Math.max(Math.abs(val), absStep) * 16;
  return rem <= eps || Math.abs(rem - absStep) <= eps;
}

// ---------------------------------------------------------------------------
// StringSchema
// ---------------------------------------------------------------------------

/**
 * @typedef {
 *   | { kind: 'trim' }
 *   | { kind: 'toLowerCase' }
 *   | { kind: 'toUpperCase' }
 *   | { kind: 'min', value: number, message?: string }
 *   | { kind: 'max', value: number, message?: string }
 *   | { kind: 'length', value: number, message?: string }
 *   | { kind: 'email', message?: string }
 *   | { kind: 'uuid', message?: string }
 *   | { kind: 'url', protocols?: readonly string[], require_tld?: boolean, require_protocol?: boolean, message?: string }
 *   | { kind: 'regex', regex: RegExp, message?: string }
 *   | { kind: 'startsWith', value: string, message?: string }
 *   | { kind: 'endsWith', value: string, message?: string }
 *   | { kind: 'isoDateTime', message?: string }
 * } StringCheck
 */

/**
 * @template [Input=string]
 * @extends {BaseSchema<string, Input>}
 */
export class StringSchema extends BaseSchema {
  /**
   * @param {{ coerce?: boolean, checks?: StringCheck[], meta?: SchemaMeta }} [opts]
   */
  constructor(opts = {}) {
    super('string', opts.meta);
    /** @type {boolean} */
    this._coerce = Boolean(opts.coerce);
    /** @type {StringCheck[]} */
    this._checks = Array.isArray(opts.checks) ? opts.checks.slice() : [];
  }

  /**
   * @param {StringCheck} check
   * @returns {StringSchema<Input>}
   */
  _addCheck(check) {
    return new StringSchema({
      coerce: this._coerce,
      checks: this._checks.concat(check),
      meta: cloneMeta(this._meta),
    });
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (
      new StringSchema({
        coerce: this._coerce,
        checks: this._checks.slice(),
        meta: nextMeta,
      })
    );
  }

  /**
   * @param {number} n
   * @param {string} [message]
   */
  min(n, message) {
    return this._addCheck({ kind: 'min', value: n, message });
  }

  /**
   * @param {number} n
   * @param {string} [message]
   */
  max(n, message) {
    return this._addCheck({ kind: 'max', value: n, message });
  }

  /**
   * @param {number} n
   * @param {string} [message]
   */
  length(n, message) {
    return this._addCheck({ kind: 'length', value: n, message });
  }

  /**
   * @param {string} [message]
   */
  nonempty(message) {
    return this._addCheck({
      kind: 'min',
      value: 1,
      message: message ?? 'String must not be empty',
    });
  }

  /**
   * @param {string} [message]
   */
  email(message) {
    return this._addCheck({ kind: 'email', message });
  }

  /**
   * @param {string} [message]
   */
  uuid(message) {
    return this._addCheck({ kind: 'uuid', message });
  }

  /**
   * Validates URL syntax and protocol allowlist (defaults to `http:` and `https:` only).
   * @param {string | { protocols?: readonly string[], require_tld?: boolean, require_protocol?: boolean, message?: string }} [messageOrOptions]
   * @param {string} [message]
   */
  url(messageOrOptions, message) {
    if (messageOrOptions && typeof messageOrOptions === 'object') {
      const opts = messageOrOptions;
      return this._addCheck({
        kind: 'url',
        protocols: Array.isArray(opts.protocols) ? opts.protocols.slice() : undefined,
        require_tld: opts.require_tld,
        require_protocol: opts.require_protocol,
        message: message ?? (typeof opts.message === 'string' ? opts.message : undefined),
      });
    }
    return this._addCheck({
      kind: 'url',
      message: typeof messageOrOptions === 'string' ? messageOrOptions : message,
    });
  }

  /**
   * @param {RegExp} re
   * @param {string} [message]
   */
  regex(re, message) {
    if (!(re instanceof RegExp)) {
      throw new TypeError('regex() expects a RegExp instance');
    }
    return this._addCheck({ kind: 'regex', regex: re, message });
  }

  trim() {
    return this._addCheck({ kind: 'trim' });
  }

  toLowerCase() {
    return this._addCheck({ kind: 'toLowerCase' });
  }

  toUpperCase() {
    return this._addCheck({ kind: 'toUpperCase' });
  }

  /**
   * @param {string} prefix
   * @param {string} [message]
   */
  startsWith(prefix, message) {
    return this._addCheck({ kind: 'startsWith', value: String(prefix), message });
  }

  /**
   * @param {string} suffix
   * @param {string} [message]
   */
  endsWith(suffix, message) {
    return this._addCheck({ kind: 'endsWith', value: String(suffix), message });
  }

  /**
   * @param {string} [message]
   */
  isoDateTime(message) {
    return this._addCheck({ kind: 'isoDateTime', message });
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {import('./base.js').InternalParseResult<string>}
   */
  _parse(input, ctx) {
    /** @type {string} */
    let val;
    if (this._coerce) {
      if (typeof input === 'string') {
        val = input;
      } else if (
        (typeof input === 'number' && !Number.isNaN(input)) ||
        typeof input === 'boolean' ||
        typeof input === 'bigint'
      ) {
        val = String(input);
      } else {
        ctx.addIssue({
          code: 'invalid_type',
          message: `Expected string, received ${describeValueType(input)}`,
        });
        return PARSE_FAIL;
      }
    } else if (typeof input === 'string') {
      val = input;
    } else {
      ctx.addIssue({
        code: 'invalid_type',
        message: `Expected string, received ${describeValueType(input)}`,
      });
      return PARSE_FAIL;
    }

    const beforeIssues = ctx.issues.length;
    for (const check of this._checks) {
      switch (check.kind) {
        case 'trim':
          val = val.trim();
          break;
        case 'toLowerCase':
          val = val.toLowerCase();
          break;
        case 'toUpperCase':
          val = val.toUpperCase();
          break;
        case 'min':
          if (val.length < check.value) {
            ctx.addIssue({
              code: 'too_small',
              message:
                check.message ??
                `String must contain at least ${check.value} character${check.value === 1 ? '' : 's'}`,
            });
          }
          break;
        case 'max':
          if (val.length > check.value) {
            ctx.addIssue({
              code: 'too_big',
              message:
                check.message ??
                `String must contain at most ${check.value} character${check.value === 1 ? '' : 's'}`,
            });
          }
          break;
        case 'length':
          if (val.length !== check.value) {
            ctx.addIssue({
              code: val.length < check.value ? 'too_small' : 'too_big',
              message:
                check.message ??
                `String must contain exactly ${check.value} character${check.value === 1 ? '' : 's'}`,
            });
          }
          break;
        case 'email':
          if (!isValidEmail(val)) {
            ctx.addIssue({
              code: 'invalid_string',
              message: check.message ?? 'Invalid email address',
            });
          }
          break;
        case 'uuid':
          if (!UUID_RE.test(val)) {
            ctx.addIssue({
              code: 'invalid_string',
              message: check.message ?? 'Invalid UUID',
            });
          }
          break;
        case 'url':
          if (
            !isValidUrl(val, {
              protocols: check.protocols,
              require_tld: check.require_tld,
              require_protocol: check.require_protocol,
            })
          ) {
            ctx.addIssue({
              code: 'invalid_string',
              message: check.message ?? 'Invalid URL',
            });
          }
          break;
        case 'regex': {
          const flags = check.regex.flags.replace(/[gy]/g, '');
          const safeRe = flags === check.regex.flags ? check.regex : new RegExp(check.regex.source, flags);
          if (!safeRe.test(val)) {
            ctx.addIssue({
              code: 'invalid_string',
              message: check.message ?? 'String does not match required pattern',
            });
          }
          break;
        }
        case 'startsWith':
          if (!val.startsWith(check.value)) {
            ctx.addIssue({
              code: 'invalid_string',
              message: check.message ?? `String must start with "${check.value}"`,
            });
          }
          break;
        case 'endsWith':
          if (!val.endsWith(check.value)) {
            ctx.addIssue({
              code: 'invalid_string',
              message: check.message ?? `String must end with "${check.value}"`,
            });
          }
          break;
        case 'isoDateTime':
          if (!isValidIsoDateTime(val)) {
            ctx.addIssue({
              code: 'invalid_string',
              message: check.message ?? 'Invalid ISO 8601 date-time string',
            });
          }
          break;
      }
    }

    if (ctx.issues.length > beforeIssues) {
      return PARSE_FAIL;
    }
    return parseOk(val);
  }

  /** @override */
  _describe() {
    /** @type {Record<string, unknown>} */
    const constraints = {};
    /** @type {string[]} */
    const transforms = [];
    for (const check of this._checks) {
      switch (check.kind) {
        case 'trim':
        case 'toLowerCase':
        case 'toUpperCase':
          transforms.push(check.kind);
          break;
        case 'min':
          constraints.minLength =
            typeof constraints.minLength === 'number'
              ? Math.max(constraints.minLength, check.value)
              : check.value;
          break;
        case 'max':
          constraints.maxLength =
            typeof constraints.maxLength === 'number'
              ? Math.min(constraints.maxLength, check.value)
              : check.value;
          break;
        case 'length':
          constraints.length = check.value;
          constraints.minLength =
            typeof constraints.minLength === 'number'
              ? Math.max(constraints.minLength, check.value)
              : check.value;
          constraints.maxLength =
            typeof constraints.maxLength === 'number'
              ? Math.min(constraints.maxLength, check.value)
              : check.value;
          break;
        case 'email':
          constraints.format = 'email';
          break;
        case 'uuid':
          constraints.format = 'uuid';
          break;
        case 'url':
          constraints.format = 'uri';
          if (Array.isArray(check.protocols) && check.protocols.length > 0) {
            constraints.protocols = check.protocols.slice();
          }
          break;
        case 'isoDateTime':
          constraints.format = 'date-time';
          break;
        case 'regex':
          constraints.pattern = check.regex.source;
          if (check.regex.flags) constraints.patternFlags = check.regex.flags;
          break;
        case 'startsWith':
          constraints.startsWith = check.value;
          break;
        case 'endsWith':
          constraints.endsWith = check.value;
          break;
      }
    }
    if (transforms.length > 0) {
      constraints.transforms = transforms;
    }

    /** @type {Record<string, unknown>} */
    const desc = {
      kind: 'string',
      optional: false,
      nullable: false,
    };
    if (this._coerce) desc.coerce = true;
    if (Object.keys(constraints).length > 0) desc.constraints = constraints;
    return desc;
  }

  /** @override */
  _toJsonSchema() {
    /** @type {Record<string, unknown>} */
    const js = { type: 'string' };
    /** @type {string[]} */
    const patterns = [];

    for (const check of this._checks) {
      switch (check.kind) {
        case 'min':
          js.minLength =
            typeof js.minLength === 'number' ? Math.max(js.minLength, check.value) : check.value;
          break;
        case 'max':
          js.maxLength =
            typeof js.maxLength === 'number' ? Math.min(js.maxLength, check.value) : check.value;
          break;
        case 'length':
          js.minLength =
            typeof js.minLength === 'number' ? Math.max(js.minLength, check.value) : check.value;
          js.maxLength =
            typeof js.maxLength === 'number' ? Math.min(js.maxLength, check.value) : check.value;
          break;
        case 'email':
          js.format = 'email';
          break;
        case 'uuid':
          js.format = 'uuid';
          break;
        case 'url':
          js.format = 'uri';
          break;
        case 'isoDateTime':
          js.format = 'date-time';
          break;
        case 'regex':
          patterns.push(check.regex.source);
          break;
        case 'startsWith':
          patterns.push(`^${escapeRegExp(check.value)}`);
          break;
        case 'endsWith':
          patterns.push(`${escapeRegExp(check.value)}$`);
          break;
      }
    }

    if (patterns.length === 1) {
      js.pattern = patterns[0];
    } else if (patterns.length > 1) {
      js.allOf = patterns.map((p) => ({ pattern: p }));
    }

    return js;
  }
}

// ---------------------------------------------------------------------------
// NumberSchema
// ---------------------------------------------------------------------------

/**
 * @typedef {
 *   | { kind: 'int', message?: string }
 *   | { kind: 'min', value: number, message?: string }
 *   | { kind: 'max', value: number, message?: string }
 *   | { kind: 'positive', message?: string }
 *   | { kind: 'nonnegative', message?: string }
 *   | { kind: 'negative', message?: string }
 *   | { kind: 'nonpositive', message?: string }
 *   | { kind: 'finite', message?: string }
 *   | { kind: 'multipleOf', value: number, message?: string }
 * } NumberCheck
 */

/**
 * @template [Input=number]
 * @extends {BaseSchema<number, Input>}
 */
export class NumberSchema extends BaseSchema {
  /**
   * @param {{ coerce?: boolean, allowInfinity?: boolean, checks?: NumberCheck[], meta?: SchemaMeta }} [opts]
   */
  constructor(opts = {}) {
    super('number', opts.meta);
    /** @type {boolean} */
    this._coerce = Boolean(opts.coerce);
    /** @type {boolean} */
    this._allowInfinity = Boolean(opts.allowInfinity);
    /** @type {NumberCheck[]} */
    this._checks = Array.isArray(opts.checks) ? opts.checks.slice() : [];
  }

  /**
   * @param {NumberCheck} check
   * @returns {NumberSchema<Input>}
   */
  _addCheck(check) {
    return new NumberSchema({
      coerce: this._coerce,
      allowInfinity: this._allowInfinity,
      checks: this._checks.concat(check),
      meta: cloneMeta(this._meta),
    });
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (
      new NumberSchema({
        coerce: this._coerce,
        allowInfinity: this._allowInfinity,
        checks: this._checks.slice(),
        meta: nextMeta,
      })
    );
  }

  /** @param {string} [message] */
  int(message) {
    return this._addCheck({ kind: 'int', message });
  }

  /**
   * @param {number} n
   * @param {string} [message]
   */
  min(n, message) {
    return this._addCheck({ kind: 'min', value: n, message });
  }

  /**
   * @param {number} n
   * @param {string} [message]
   */
  max(n, message) {
    return this._addCheck({ kind: 'max', value: n, message });
  }

  /** @param {string} [message] */
  positive(message) {
    return this._addCheck({ kind: 'positive', message });
  }

  /** @param {string} [message] */
  nonnegative(message) {
    return this._addCheck({ kind: 'nonnegative', message });
  }

  /** @param {string} [message] */
  negative(message) {
    return this._addCheck({ kind: 'negative', message });
  }

  /** @param {string} [message] */
  nonpositive(message) {
    return this._addCheck({ kind: 'nonpositive', message });
  }

  /** @param {string} [message] */
  finite(message) {
    return new NumberSchema({
      coerce: this._coerce,
      allowInfinity: false,
      checks: this._checks.concat({ kind: 'finite', message }),
      meta: cloneMeta(this._meta),
    });
  }

  /** Opt in to allowing `Infinity` and `-Infinity` (rejected by default). */
  allowInfinity() {
    return new NumberSchema({
      coerce: this._coerce,
      allowInfinity: true,
      checks: this._checks.filter((c) => c.kind !== 'finite'),
      meta: cloneMeta(this._meta),
    });
  }

  /**
   * @param {number} step
   * @param {string} [message]
   */
  multipleOf(step, message) {
    if (typeof step !== 'number' || !Number.isFinite(step) || step <= 0) {
      throw new RangeError('multipleOf() requires a positive finite number');
    }
    return this._addCheck({ kind: 'multipleOf', value: step, message });
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {import('./base.js').InternalParseResult<number>}
   */
  _parse(input, ctx) {
    /** @type {number} */
    let val;
    if (this._coerce) {
      if (typeof input === 'number') {
        val = input;
      } else if (typeof input === 'string') {
        const trimmed = input.trim();
        if (trimmed.length === 0) {
          ctx.addIssue({
            code: 'invalid_type',
            message: 'Expected number, received empty string',
          });
          return PARSE_FAIL;
        }
        val = Number(trimmed);
      } else if (typeof input === 'boolean') {
        val = input ? 1 : 0;
      } else if (typeof input === 'bigint') {
        val = Number(input);
      } else {
        ctx.addIssue({
          code: 'invalid_type',
          message: `Expected number, received ${describeValueType(input)}`,
        });
        return PARSE_FAIL;
      }
      if (Number.isNaN(val)) {
        ctx.addIssue({
          code: 'invalid_type',
          message: `Expected number, received ${describeValueType(input)}`,
        });
        return PARSE_FAIL;
      }
    } else if (typeof input === 'number' && !Number.isNaN(input)) {
      val = input;
    } else {
      ctx.addIssue({
        code: 'invalid_type',
        message: `Expected number, received ${describeValueType(input)}`,
      });
      return PARSE_FAIL;
    }

    if (!Number.isFinite(val) && !this._allowInfinity) {
      const finiteCheck = this._checks.find((c) => c.kind === 'finite');
      ctx.addIssue({
        code: 'not_finite',
        message: finiteCheck?.message ?? 'Number must be finite',
      });
      return PARSE_FAIL;
    }

    const beforeIssues = ctx.issues.length;
    for (const check of this._checks) {
      switch (check.kind) {
        case 'int':
          if (!Number.isInteger(val)) {
            ctx.addIssue({
              code: 'invalid_type',
              message: check.message ?? 'Expected integer',
            });
          }
          break;
        case 'min':
          if (val < check.value) {
            ctx.addIssue({
              code: 'too_small',
              message: check.message ?? `Number must be greater than or equal to ${check.value}`,
            });
          }
          break;
        case 'max':
          if (val > check.value) {
            ctx.addIssue({
              code: 'too_big',
              message: check.message ?? `Number must be less than or equal to ${check.value}`,
            });
          }
          break;
        case 'positive':
          if (!(val > 0)) {
            ctx.addIssue({
              code: 'too_small',
              message: check.message ?? 'Number must be greater than 0',
            });
          }
          break;
        case 'nonnegative':
          if (!(val >= 0)) {
            ctx.addIssue({
              code: 'too_small',
              message: check.message ?? 'Number must be greater than or equal to 0',
            });
          }
          break;
        case 'negative':
          if (!(val < 0)) {
            ctx.addIssue({
              code: 'too_big',
              message: check.message ?? 'Number must be less than 0',
            });
          }
          break;
        case 'nonpositive':
          if (!(val <= 0)) {
            ctx.addIssue({
              code: 'too_big',
              message: check.message ?? 'Number must be less than or equal to 0',
            });
          }
          break;
        case 'finite':
          if (!Number.isFinite(val)) {
            ctx.addIssue({
              code: 'not_finite',
              message: check.message ?? 'Number must be finite',
            });
          }
          break;
        case 'multipleOf':
          if (!isMultipleOf(val, check.value)) {
            ctx.addIssue({
              code: 'not_multiple_of',
              message: check.message ?? `Number must be a multiple of ${check.value}`,
            });
          }
          break;
      }
    }

    if (ctx.issues.length > beforeIssues) {
      return PARSE_FAIL;
    }
    return parseOk(val);
  }

  /** @override */
  _describe() {
    /** @type {Record<string, unknown>} */
    const constraints = {};
    for (const check of this._checks) {
      switch (check.kind) {
        case 'int':
          constraints.integer = true;
          break;
        case 'min':
          constraints.min =
            typeof constraints.min === 'number'
              ? Math.max(constraints.min, check.value)
              : check.value;
          break;
        case 'max':
          constraints.max =
            typeof constraints.max === 'number'
              ? Math.min(constraints.max, check.value)
              : check.value;
          break;
        case 'positive':
          constraints.exclusiveMin = 0;
          break;
        case 'nonnegative':
          constraints.min =
            typeof constraints.min === 'number' ? Math.max(constraints.min, 0) : 0;
          break;
        case 'negative':
          constraints.exclusiveMax = 0;
          break;
        case 'nonpositive':
          constraints.max =
            typeof constraints.max === 'number' ? Math.min(constraints.max, 0) : 0;
          break;
        case 'finite':
          constraints.finite = true;
          break;
        case 'multipleOf':
          constraints.multipleOf = check.value;
          break;
      }
    }
    /** @type {Record<string, unknown>} */
    const desc = {
      kind: 'number',
      optional: false,
      nullable: false,
    };
    if (this._coerce) desc.coerce = true;
    if (Object.keys(constraints).length > 0) desc.constraints = constraints;
    return desc;
  }

  /** @override */
  _toJsonSchema() {
    let isInt = false;
    /** @type {Record<string, unknown>} */
    const js = { type: 'number' };
    for (const check of this._checks) {
      switch (check.kind) {
        case 'int':
          isInt = true;
          break;
        case 'min':
          js.minimum =
            typeof js.minimum === 'number' ? Math.max(js.minimum, check.value) : check.value;
          break;
        case 'max':
          js.maximum =
            typeof js.maximum === 'number' ? Math.min(js.maximum, check.value) : check.value;
          break;
        case 'positive':
          js.exclusiveMinimum = 0;
          break;
        case 'nonnegative':
          js.minimum = typeof js.minimum === 'number' ? Math.max(js.minimum, 0) : 0;
          break;
        case 'negative':
          js.exclusiveMaximum = 0;
          break;
        case 'nonpositive':
          js.maximum = typeof js.maximum === 'number' ? Math.min(js.maximum, 0) : 0;
          break;
        case 'multipleOf':
          js.multipleOf = check.value;
          break;
      }
    }
    if (isInt) {
      js.type = 'integer';
    }
    return js;
  }
}

// ---------------------------------------------------------------------------
// BigIntSchema
// ---------------------------------------------------------------------------

/**
 * @typedef {
 *   | { kind: 'min', value: bigint, message?: string }
 *   | { kind: 'max', value: bigint, message?: string }
 *   | { kind: 'positive', message?: string }
 *   | { kind: 'nonnegative', message?: string }
 *   | { kind: 'negative', message?: string }
 *   | { kind: 'nonpositive', message?: string }
 *   | { kind: 'multipleOf', value: bigint, message?: string }
 * } BigIntCheck
 */

/**
 * @template [Input=bigint]
 * @extends {BaseSchema<bigint, Input>}
 */
export class BigIntSchema extends BaseSchema {
  /**
   * @param {{ coerce?: boolean, checks?: BigIntCheck[], meta?: SchemaMeta }} [opts]
   */
  constructor(opts = {}) {
    super('bigint', opts.meta);
    /** @type {boolean} */
    this._coerce = Boolean(opts.coerce);
    /** @type {BigIntCheck[]} */
    this._checks = Array.isArray(opts.checks) ? opts.checks.slice() : [];
  }

  /**
   * @param {BigIntCheck} check
   * @returns {BigIntSchema<Input>}
   */
  _addCheck(check) {
    return new BigIntSchema({
      coerce: this._coerce,
      checks: this._checks.concat(check),
      meta: cloneMeta(this._meta),
    });
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (
      new BigIntSchema({
        coerce: this._coerce,
        checks: this._checks.slice(),
        meta: nextMeta,
      })
    );
  }

  /**
   * @param {bigint} n
   * @param {string} [message]
   */
  min(n, message) {
    return this._addCheck({ kind: 'min', value: BigInt(n), message });
  }

  /**
   * @param {bigint} n
   * @param {string} [message]
   */
  max(n, message) {
    return this._addCheck({ kind: 'max', value: BigInt(n), message });
  }

  /** @param {string} [message] */
  positive(message) {
    return this._addCheck({ kind: 'positive', message });
  }

  /** @param {string} [message] */
  nonnegative(message) {
    return this._addCheck({ kind: 'nonnegative', message });
  }

  /** @param {string} [message] */
  negative(message) {
    return this._addCheck({ kind: 'negative', message });
  }

  /** @param {string} [message] */
  nonpositive(message) {
    return this._addCheck({ kind: 'nonpositive', message });
  }

  /**
   * @param {bigint} step
   * @param {string} [message]
   */
  multipleOf(step, message) {
    const val = BigInt(step);
    if (val <= 0n) {
      throw new RangeError('multipleOf() requires a positive bigint');
    }
    return this._addCheck({ kind: 'multipleOf', value: val, message });
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {import('./base.js').InternalParseResult<bigint>}
   */
  _parse(input, ctx) {
    /** @type {bigint} */
    let val;
    if (this._coerce) {
      if (typeof input === 'bigint') {
        val = input;
      } else if (typeof input === 'number' && Number.isInteger(input)) {
        val = BigInt(input);
      } else if (typeof input === 'string' && input.trim().length > 0) {
        try {
          val = BigInt(input.trim());
        } catch {
          ctx.addIssue({
            code: 'invalid_type',
            message: `Expected bigint, received ${describeValueType(input)}`,
          });
          return PARSE_FAIL;
        }
      } else if (typeof input === 'boolean') {
        val = input ? 1n : 0n;
      } else {
        ctx.addIssue({
          code: 'invalid_type',
          message: `Expected bigint, received ${describeValueType(input)}`,
        });
        return PARSE_FAIL;
      }
    } else if (typeof input === 'bigint') {
      val = input;
    } else {
      ctx.addIssue({
        code: 'invalid_type',
        message: `Expected bigint, received ${describeValueType(input)}`,
      });
      return PARSE_FAIL;
    }

    const beforeIssues = ctx.issues.length;
    for (const check of this._checks) {
      switch (check.kind) {
        case 'min':
          if (val < check.value) {
            ctx.addIssue({
              code: 'too_small',
              message: check.message ?? `BigInt must be greater than or equal to ${check.value}`,
            });
          }
          break;
        case 'max':
          if (val > check.value) {
            ctx.addIssue({
              code: 'too_big',
              message: check.message ?? `BigInt must be less than or equal to ${check.value}`,
            });
          }
          break;
        case 'positive':
          if (!(val > 0n)) {
            ctx.addIssue({
              code: 'too_small',
              message: check.message ?? 'BigInt must be greater than 0',
            });
          }
          break;
        case 'nonnegative':
          if (!(val >= 0n)) {
            ctx.addIssue({
              code: 'too_small',
              message: check.message ?? 'BigInt must be greater than or equal to 0',
            });
          }
          break;
        case 'negative':
          if (!(val < 0n)) {
            ctx.addIssue({
              code: 'too_big',
              message: check.message ?? 'BigInt must be less than 0',
            });
          }
          break;
        case 'nonpositive':
          if (!(val <= 0n)) {
            ctx.addIssue({
              code: 'too_big',
              message: check.message ?? 'BigInt must be less than or equal to 0',
            });
          }
          break;
        case 'multipleOf':
          if (val % check.value !== 0n) {
            ctx.addIssue({
              code: 'not_multiple_of',
              message: check.message ?? `BigInt must be a multiple of ${check.value}`,
            });
          }
          break;
      }
    }

    if (ctx.issues.length > beforeIssues) {
      return PARSE_FAIL;
    }
    return parseOk(val);
  }

  /** @override */
  _describe() {
    /** @type {Record<string, unknown>} */
    const constraints = {};
    /** @type {bigint | null} */
    let minVal = null;
    /** @type {bigint | null} */
    let maxVal = null;
    for (const check of this._checks) {
      if (check.kind === 'min') {
        minVal = minVal === null || check.value > minVal ? check.value : minVal;
      } else if (check.kind === 'max') {
        maxVal = maxVal === null || check.value < maxVal ? check.value : maxVal;
      } else if (check.kind === 'positive') {
        constraints.exclusiveMin = '0';
      } else if (check.kind === 'nonnegative') {
        minVal = minVal === null || 0n > minVal ? 0n : minVal;
      } else if (check.kind === 'negative') {
        constraints.exclusiveMax = '0';
      } else if (check.kind === 'nonpositive') {
        maxVal = maxVal === null || 0n < maxVal ? 0n : maxVal;
      } else if (check.kind === 'multipleOf') {
        constraints.multipleOf = check.value.toString();
      }
    }
    if (minVal !== null) constraints.min = minVal.toString();
    if (maxVal !== null) constraints.max = maxVal.toString();
    /** @type {Record<string, unknown>} */
    const desc = {
      kind: 'bigint',
      optional: false,
      nullable: false,
    };
    if (this._coerce) desc.coerce = true;
    if (Object.keys(constraints).length > 0) desc.constraints = constraints;
    return desc;
  }

  /** @override */
  _toJsonSchema() {
    /** @type {Record<string, unknown>} */
    const js = { type: 'integer', format: 'int64' };
    /** @param {bigint} b */
    const toSafeNumber = (b) =>
      b >= BigInt(Number.MIN_SAFE_INTEGER) && b <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(b)
        : null;
    for (const check of this._checks) {
      switch (check.kind) {
        case 'min': {
          const n = toSafeNumber(check.value);
          if (n !== null) {
            js.minimum = typeof js.minimum === 'number' ? Math.max(js.minimum, n) : n;
          }
          break;
        }
        case 'max': {
          const n = toSafeNumber(check.value);
          if (n !== null) {
            js.maximum = typeof js.maximum === 'number' ? Math.min(js.maximum, n) : n;
          }
          break;
        }
        case 'positive':
          js.exclusiveMinimum = 0;
          break;
        case 'nonnegative':
          js.minimum = typeof js.minimum === 'number' ? Math.max(js.minimum, 0) : 0;
          break;
        case 'negative':
          js.exclusiveMaximum = 0;
          break;
        case 'nonpositive':
          js.maximum = typeof js.maximum === 'number' ? Math.min(js.maximum, 0) : 0;
          break;
        case 'multipleOf': {
          const n = toSafeNumber(check.value);
          if (n !== null) {
            js.multipleOf = n;
          }
          break;
        }
      }
    }
    return js;
  }
}

// ---------------------------------------------------------------------------
// BooleanSchema
// ---------------------------------------------------------------------------

const TRUTHY_STRINGS = new Set(['true', '1', 'yes', 'on']);
const FALSY_STRINGS = new Set(['false', '0', 'no', 'off', '']);

/**
 * @template [Input=boolean]
 * @extends {BaseSchema<boolean, Input>}
 */
export class BooleanSchema extends BaseSchema {
  /**
   * @param {{ coerce?: boolean, meta?: SchemaMeta }} [opts]
   */
  constructor(opts = {}) {
    super('boolean', opts.meta);
    /** @type {boolean} */
    this._coerce = Boolean(opts.coerce);
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (
      new BooleanSchema({ coerce: this._coerce, meta: nextMeta })
    );
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {import('./base.js').InternalParseResult<boolean>}
   */
  _parse(input, ctx) {
    if (typeof input === 'boolean') {
      return parseOk(input);
    }
    if (this._coerce) {
      if (typeof input === 'string') {
        const norm = input.trim().toLowerCase();
        if (TRUTHY_STRINGS.has(norm)) return parseOk(true);
        if (FALSY_STRINGS.has(norm)) return parseOk(false);
      } else if (typeof input === 'number') {
        if (input === 1) return parseOk(true);
        if (input === 0) return parseOk(false);
      }
    }
    ctx.addIssue({
      code: 'invalid_type',
      message: `Expected boolean, received ${describeValueType(input)}`,
    });
    return PARSE_FAIL;
  }

  /** @override */
  _describe() {
    /** @type {Record<string, unknown>} */
    const desc = {
      kind: 'boolean',
      optional: false,
      nullable: false,
    };
    if (this._coerce) desc.coerce = true;
    return desc;
  }

  /** @override */
  _toJsonSchema() {
    return { type: 'boolean' };
  }
}

// ---------------------------------------------------------------------------
// DateSchema
// ---------------------------------------------------------------------------

/**
 * @typedef {
 *   | { kind: 'min', value: Date, message?: string }
 *   | { kind: 'max', value: Date, message?: string }
 * } DateCheck
 */

/**
 * @template [Input=Date]
 * @extends {BaseSchema<Date, Input>}
 */
export class DateSchema extends BaseSchema {
  /**
   * @param {{ coerce?: boolean, checks?: DateCheck[], meta?: SchemaMeta }} [opts]
   */
  constructor(opts = {}) {
    super('date', opts.meta);
    /** @type {boolean} */
    this._coerce = Boolean(opts.coerce);
    /** @type {DateCheck[]} */
    this._checks = Array.isArray(opts.checks) ? opts.checks.slice() : [];
  }

  /**
   * @param {DateCheck} check
   * @returns {DateSchema<Input>}
   */
  _addCheck(check) {
    return new DateSchema({
      coerce: this._coerce,
      checks: this._checks.concat(check),
      meta: cloneMeta(this._meta),
    });
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (
      new DateSchema({
        coerce: this._coerce,
        checks: this._checks.slice(),
        meta: nextMeta,
      })
    );
  }

  /**
   * @param {Date | string | number} date
   * @param {string} [message]
   */
  min(date, message) {
    const d = date instanceof Date ? new Date(date.getTime()) : new Date(date);
    if (Number.isNaN(d.getTime())) {
      throw new RangeError('DateSchema.min() requires a valid Date');
    }
    return this._addCheck({ kind: 'min', value: d, message });
  }

  /**
   * @param {Date | string | number} date
   * @param {string} [message]
   */
  max(date, message) {
    const d = date instanceof Date ? new Date(date.getTime()) : new Date(date);
    if (Number.isNaN(d.getTime())) {
      throw new RangeError('DateSchema.max() requires a valid Date');
    }
    return this._addCheck({ kind: 'max', value: d, message });
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {import('./base.js').InternalParseResult<Date>}
   */
  _parse(input, ctx) {
    /** @type {Date} */
    let val;
    if (input instanceof Date) {
      if (Number.isNaN(input.getTime())) {
        ctx.addIssue({ code: 'invalid_date', message: 'Invalid date' });
        return PARSE_FAIL;
      }
      val = input;
    } else if (this._coerce) {
      if (typeof input === 'string') {
        if (input.trim().length === 0) {
          ctx.addIssue({ code: 'invalid_date', message: 'Invalid date' });
          return PARSE_FAIL;
        }
        val = new Date(input);
      } else if (typeof input === 'number' && Number.isFinite(input)) {
        val = new Date(input);
      } else {
        ctx.addIssue({
          code: 'invalid_date',
          message: `Expected date, received ${describeValueType(input)}`,
        });
        return PARSE_FAIL;
      }
      if (Number.isNaN(val.getTime())) {
        ctx.addIssue({ code: 'invalid_date', message: 'Invalid date' });
        return PARSE_FAIL;
      }
    } else {
      ctx.addIssue({
        code: 'invalid_type',
        message: `Expected Date, received ${describeValueType(input)}`,
      });
      return PARSE_FAIL;
    }

    const beforeIssues = ctx.issues.length;
    for (const check of this._checks) {
      if (check.kind === 'min' && val.getTime() < check.value.getTime()) {
        ctx.addIssue({
          code: 'too_small',
          message:
            check.message ?? `Date must be on or after ${check.value.toISOString()}`,
        });
      } else if (check.kind === 'max' && val.getTime() > check.value.getTime()) {
        ctx.addIssue({
          code: 'too_big',
          message:
            check.message ?? `Date must be on or before ${check.value.toISOString()}`,
        });
      }
    }

    if (ctx.issues.length > beforeIssues) {
      return PARSE_FAIL;
    }
    return parseOk(val);
  }

  /** @override */
  _describe() {
    /** @type {Record<string, unknown>} */
    const constraints = {};
    /** @type {Date | null} */
    let minDate = null;
    /** @type {Date | null} */
    let maxDate = null;
    for (const check of this._checks) {
      if (check.kind === 'min') {
        if (minDate === null || check.value.getTime() > minDate.getTime()) {
          minDate = check.value;
        }
      } else if (check.kind === 'max') {
        if (maxDate === null || check.value.getTime() < maxDate.getTime()) {
          maxDate = check.value;
        }
      }
    }
    if (minDate !== null) constraints.min = minDate.toISOString();
    if (maxDate !== null) constraints.max = maxDate.toISOString();
    /** @type {Record<string, unknown>} */
    const desc = {
      kind: 'date',
      optional: false,
      nullable: false,
    };
    if (this._coerce) desc.coerce = true;
    if (Object.keys(constraints).length > 0) desc.constraints = constraints;
    return desc;
  }

  /** @override */
  _toJsonSchema() {
    return { type: 'string', format: 'date-time' };
  }
}

// ---------------------------------------------------------------------------
// LiteralSchema
// ---------------------------------------------------------------------------

/**
 * @template {string | number | boolean | bigint | null | undefined} T
 * @extends {BaseSchema<T, T>}
 */
export class LiteralSchema extends BaseSchema {
  /**
   * @param {T} value
   * @param {SchemaMeta} [meta]
   */
  constructor(value, meta) {
    super('literal', meta);
    /** @type {T} */
    this.value = value;
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (new LiteralSchema(this.value, nextMeta));
  }

  /** @override */
  isOptional() {
    return this.value === undefined;
  }

  /** @override */
  isNullable() {
    return this.value === null;
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {import('./base.js').InternalParseResult<T>}
   */
  _parse(input, ctx) {
    if (input === this.value) {
      return parseOk(/** @type {T} */ (input));
    }
    ctx.addIssue({
      code: 'invalid_literal',
      message: `Expected literal ${JSON.stringify(toSerializableValue(this.value) ?? String(this.value))}, received ${describeValueType(input)}`,
    });
    return PARSE_FAIL;
  }

  /** @override */
  _describe() {
    return {
      kind: 'literal',
      value: toSerializableValue(this.value),
      optional: this.value === undefined,
      nullable: this.value === null,
    };
  }

  /** @override */
  _toJsonSchema() {
    if (this.value === null) {
      return { type: 'null' };
    }
    const serialized = toSerializableValue(this.value);
    if (serialized === undefined) {
      return {};
    }
    return { const: serialized };
  }
}

// ---------------------------------------------------------------------------
// EnumSchema
// ---------------------------------------------------------------------------

/**
 * @template {string | number} T
 * @extends {BaseSchema<T, T>}
 */
/**
 * Describe a rejected input for an error message without walking it: untrusted input can be
 * arbitrarily deep or cyclic, and serialising it recursively overflowed the stack (a RangeError
 * escaping `safeParse`, i.e. a 500 instead of a 400). Only primitives are echoed, and truncated.
 * @param {unknown} input
 * @returns {string}
 */
function describeReceivedValue(input) {
  if (typeof input === 'string') {
    return JSON.stringify(input.length > 100 ? `${input.slice(0, 100)}...` : input);
  }
  if (input === null || typeof input === 'boolean' || (typeof input === 'number' && Number.isFinite(input))) {
    return JSON.stringify(input);
  }
  if (typeof input === 'bigint') return JSON.stringify(input.toString());
  return JSON.stringify(describeValueType(input));
}

export class EnumSchema extends BaseSchema {
  /**
   * @param {readonly T[]} values
   * @param {SchemaMeta} [meta]
   */
  constructor(values, meta) {
    if (!Array.isArray(values) || values.length === 0) {
      throw new TypeError('s.enum() requires a non-empty array of values');
    }
    super('enum', meta);
    /** @type {readonly T[]} */
    this.values = Object.freeze(values.slice());
    /** @type {readonly T[]} */
    this.options = this.values;
    /** @type {Set<T>} */
    this._valueSet = new Set(this.values);
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (new EnumSchema(this.values, nextMeta));
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {import('./base.js').InternalParseResult<T>}
   */
  _parse(input, ctx) {
    if (this._valueSet.has(/** @type {T} */ (input))) {
      return parseOk(/** @type {T} */ (input));
    }
    ctx.addIssue({
      code: 'invalid_enum_value',
      message: `Expected one of ${this.values.map((v) => JSON.stringify(toSerializableValue(v) ?? String(v))).join(', ')}, received ${describeReceivedValue(input)}`,
    });
    return PARSE_FAIL;
  }

  /** @override */
  _describe() {
    return {
      kind: 'enum',
      values: this.values.slice(),
      optional: false,
      nullable: false,
    };
  }

  /** @override */
  _toJsonSchema() {
    const allStrings = this.values.every((v) => typeof v === 'string');
    const allNumbers = !allStrings && this.values.every((v) => typeof v === 'number');
    /** @type {Record<string, unknown>} */
    const js = { enum: this.values.slice() };
    if (allStrings) js.type = 'string';
    else if (allNumbers) js.type = 'number';
    return js;
  }
}

// ---------------------------------------------------------------------------
// UnknownSchema, AnySchema, VoidSchema
// ---------------------------------------------------------------------------

/**
 * @extends {BaseSchema<unknown, unknown>}
 */
export class UnknownSchema extends BaseSchema {
  /** @param {SchemaMeta} [meta] */
  constructor(meta) {
    super('unknown', meta);
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (new UnknownSchema(nextMeta));
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {import('./base.js').InternalParseResult<unknown>}
   */
  _parse(input, ctx) {
    if (scanForbiddenKeys(input, ctx)) {
      return PARSE_FAIL;
    }
    return parseOk(input);
  }

  /** @override */
  _describe() {
    return { kind: 'unknown', optional: false, nullable: false };
  }

  /** @override */
  _toJsonSchema() {
    return {};
  }
}

/**
 * @extends {BaseSchema<any, any>}
 */
export class AnySchema extends BaseSchema {
  /** @param {SchemaMeta} [meta] */
  constructor(meta) {
    super('any', meta);
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (new AnySchema(nextMeta));
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {import('./base.js').InternalParseResult<any>}
   */
  _parse(input, ctx) {
    if (scanForbiddenKeys(input, ctx)) {
      return PARSE_FAIL;
    }
    return parseOk(input);
  }

  /** @override */
  _describe() {
    return { kind: 'any', optional: false, nullable: false };
  }

  /** @override */
  _toJsonSchema() {
    return {};
  }
}

/**
 * @extends {BaseSchema<void, void>}
 */
export class VoidSchema extends BaseSchema {
  /** @param {SchemaMeta} [meta] */
  constructor(meta) {
    super('void', meta);
  }

  /**
   * @override
   * @param {SchemaMeta} nextMeta
   * @returns {this}
   */
  _clone(nextMeta) {
    return /** @type {this} */ (new VoidSchema(nextMeta));
  }

  /** @override */
  isOptional() {
    return true;
  }

  /**
   * @override
   * @param {unknown} input
   * @param {ParseContext} ctx
   * @returns {import('./base.js').InternalParseResult<void>}
   */
  _parse(input, ctx) {
    if (input === undefined) {
      return parseOk(undefined);
    }
    ctx.addIssue({
      code: 'invalid_type',
      message: `Expected undefined (void), received ${describeValueType(input)}`,
    });
    return PARSE_FAIL;
  }

  /** @override */
  _describe() {
    return { kind: 'void', optional: true, nullable: false };
  }

  /** @override */
  _toJsonSchema() {
    return {};
  }
}
