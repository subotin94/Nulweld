// @ts-check
import { signal, createToken, VERSION } from '../core/index.js';

export const I18N_TOKEN = createToken('@nulweld/i18n');

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * @param {any} val
 * @returns {boolean}
 */
function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Deep-merge dictionary `source` into `target` without prototype pollution or cyclic recursion.
 * @param {Record<string, any>} target
 * @param {Record<string, any>} source
 * @param {WeakSet<object>} [seen]
 * @returns {Record<string, any>}
 */
function deepMerge(target, source, seen = new WeakSet()) {
  if (!isPlainObject(source)) return target;
  if (seen.has(source)) return target;
  seen.add(source);
  try {
    for (const key of Object.keys(source)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const val = source[key];
      if (isPlainObject(val)) {
        if (!isPlainObject(target[key])) {
          target[key] = Object.create(null);
        }
        deepMerge(target[key], val, seen);
      } else if (val !== undefined) {
        target[key] = val;
      }
    }
  } finally {
    seen.delete(source);
  }
  return target;
}

/**
 * Safely convert an arbitrary interpolation value (including null-prototype objects) to string.
 * @param {unknown} val
 * @returns {string}
 */
function safeToString(val) {
  if (typeof val === 'string') return val;
  try {
    return String(val);
  } catch {
    return Object.prototype.toString.call(val);
  }
}

/**
 * HTML-escape an interpolated parameter string when `escapeValue: true` is enabled.
 * @param {string} str
 * @returns {string}
 */
function escapeHtmlValue(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const VALID_LOCALE_TAG_RE = /^[a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{1,8})*$/;

/**
 * Normalize a locale tag (convert POSIX `_` separators to BCP 47 `-` and trim whitespace).
 * @param {unknown} code
 * @returns {string}
 */
function normalizeLocaleTag(code) {
  return String(code ?? '').trim().replace(/_/g, '-');
}

/**
 * Append a locale tag and all its BCP 47 parent subtags (e.g. `zh-Hans-CN` -> `zh-Hans` -> `zh`)
 * into `out` without duplicates or prototype-pollution keys.
 * Subtag stripping only runs for syntactically valid BCP 47 / POSIX tags so malformed strings
 * like `"invalid_locale!"` fall through to `fallbackLocale` instead of matching a truncated prefix.
 * @param {unknown} rawCode
 * @param {string[]} out
 * @param {boolean} [intlOnly=false]
 */
function pushLocaleWithSubtags(rawCode, out, intlOnly = false) {
  const raw = String(rawCode ?? '').trim();
  if (!raw || FORBIDDEN_KEYS.has(raw)) return;
  const isWellFormed = VALID_LOCALE_TAG_RE.test(raw);
  if (intlOnly && !isWellFormed) return;
  if (!intlOnly && !out.includes(raw)) out.push(raw);
  if (!isWellFormed) return;
  const normalized = normalizeLocaleTag(raw);
  if (normalized && !FORBIDDEN_KEYS.has(normalized) && !out.includes(normalized)) {
    out.push(normalized);
  }
  let curr = normalized;
  while (curr) {
    const idx = curr.lastIndexOf('-');
    if (idx <= 0) break;
    curr = curr.slice(0, idx);
    if (curr && !FORBIDDEN_KEYS.has(curr) && !out.includes(curr)) {
      out.push(curr);
    }
  }
}

/**
 * Resolve fallback locale candidates from string, string[], or object-form `fallbackLocale`
 * using strict own-property checks so Object.prototype keys (`constructor`, `toString`,
 * `hasOwnProperty`, `__proto__`) can never leak or throw.
 * @param {string} activeLocale
 * @param {string | readonly string[] | Record<string, string | readonly string[]> | undefined} fallbackLocale
 * @param {boolean} [intlOnly=false]
 * @returns {string[]}
 */
function buildLocaleFallbackChain(activeLocale, fallbackLocale, intlOnly = false) {
  /** @type {string[]} */
  const candidates = [];

  /** @param {unknown} entry */
  const appendFallbackEntry = (entry) => {
    if (typeof entry === 'string') {
      pushLocaleWithSubtags(entry, candidates, intlOnly);
    } else if (Array.isArray(entry)) {
      for (let i = 0; i < entry.length; i++) {
        if (typeof entry[i] === 'string') {
          pushLocaleWithSubtags(entry[i], candidates, intlOnly);
        }
      }
    }
  };

  if (fallbackLocale && typeof fallbackLocale === 'object' && !Array.isArray(fallbackLocale)) {
    /** @type {string[]} */
    const lookupKeys = [];
    pushLocaleWithSubtags(activeLocale, lookupKeys, false);
    for (let i = 0; i < lookupKeys.length; i++) {
      const code = lookupKeys[i];
      if (FORBIDDEN_KEYS.has(code)) continue;
      if (intlOnly) {
        if (VALID_LOCALE_TAG_RE.test(code)) {
          const normalized = normalizeLocaleTag(code);
          if (normalized && !FORBIDDEN_KEYS.has(normalized) && !candidates.includes(normalized)) {
            candidates.push(normalized);
          }
        }
      } else if (!candidates.includes(code)) {
        candidates.push(code);
      }
      if (Object.prototype.hasOwnProperty.call(fallbackLocale, code)) {
        appendFallbackEntry(fallbackLocale[code]);
      }
    }
    if (Object.prototype.hasOwnProperty.call(fallbackLocale, 'default')) {
      appendFallbackEntry(fallbackLocale.default);
    }
  } else {
    pushLocaleWithSubtags(activeLocale, candidates, intlOnly);
    if (typeof fallbackLocale === 'string' || Array.isArray(fallbackLocale)) {
      appendFallbackEntry(fallbackLocale);
    }
  }

  return candidates;
}

/**
 * Resolve either a flat key (`dict['A.B']`) or nested dot-notation key (`dict.A.B`).
 * @param {Record<string, any> | undefined} obj
 * @param {string} path
 * @returns {any}
 */
function lookupPath(obj, path) {
  if (!obj || typeof obj !== 'object') return undefined;
  if (FORBIDDEN_KEYS.has(path)) return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, path)) {
    return obj[path];
  }
  const parts = path.split('.');
  let curr = obj;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (FORBIDDEN_KEYS.has(part)) return undefined;
    if (curr === null || typeof curr !== 'object' || !Object.prototype.hasOwnProperty.call(curr, part)) {
      return undefined;
    }
    curr = curr[part];
  }
  return curr;
}

/**
 * Interpolate `{{- rawParam}}`, `{{param}}`, and `{param}` placeholders in a message template.
 * @param {string} template
 * @param {Record<string, any> | undefined} params
 * @param {((str: string) => string) | null} [escaper=null]
 * @returns {string}
 */
function interpolate(template, params, escaper = null) {
  if (!params || typeof params !== 'object') return template;
  return template.replace(/{{-([^{}]+)}}|{{([^{}]+)}}|{([^{}]+)}/g, (match, rawUnescaped, doubleKey, singleKey) => {
    const isUnescaped = rawUnescaped !== undefined;
    const rawKey = (rawUnescaped ?? doubleKey ?? singleKey).trim();
    if (!rawKey) return match;
    const val = lookupPath(params, rawKey);
    if (val === undefined || val === null) return match;
    const str = safeToString(val);
    return !isUnescaped && escaper ? escaper(str) : str;
  });
}

/**
 * Resolve a translation value from a catalog with full BCP 47 subtag fallback
 * (e.g. `zh-Hans-CN` -> `zh-Hans` -> `zh`, `de_AT` -> `de-AT` -> `de`) and `fallbackLocale` chain.
 * @param {Record<string, Record<string, any>>} catalog
 * @param {string} activeLocale
 * @param {string | readonly string[] | Record<string, string | readonly string[]> | undefined} fallbackLocale
 * @param {string} key
 * @returns {string | null}
 */
function resolveMessage(catalog, activeLocale, fallbackLocale, key) {
  const candidates = buildLocaleFallbackChain(activeLocale, fallbackLocale);

  for (const code of candidates) {
    if (FORBIDDEN_KEYS.has(code)) continue;
    const dict = catalog[code];
    if (!dict) continue;
    const found = lookupPath(dict, key);
    if (typeof found === 'string' || typeof found === 'number' || typeof found === 'boolean') {
      return String(found);
    }
  }
  return null;
}

/**
 * Create a reactive, zero-dependency internationalization plugin for Nulweld.
 * @param {{
 *   locale?: string,
 *   fallbackLocale?: string | readonly string[] | Record<string, string | readonly string[]>,
 *   messages?: Record<string, Record<string, any>>,
 *   escapeValue?: boolean | ((value: string) => string),
 * }} [options]
 */
export function createI18n({ locale: initialLocale, fallbackLocale = 'en', messages = {}, escapeValue = false } = {}) {
  /** @type {Record<string, Record<string, any>>} */
  const catalog = Object.create(null);

  for (const code of Object.keys(messages || {})) {
    if (FORBIDDEN_KEYS.has(code)) continue;
    catalog[code] = deepMerge(Object.create(null), messages[code]);
  }

  /** @param {unknown} entry */
  const firstFallbackString = (entry) => {
    if (typeof entry === 'string') return entry;
    if (Array.isArray(entry)) {
      for (let i = 0; i < entry.length; i++) {
        if (typeof entry[i] === 'string' && entry[i]) {
          return entry[i];
        }
      }
    }
    return '';
  };

  const defaultInitialFallback =
    typeof fallbackLocale === 'string' || Array.isArray(fallbackLocale)
      ? firstFallbackString(fallbackLocale)
      : isPlainObject(fallbackLocale) && Object.prototype.hasOwnProperty.call(fallbackLocale, 'default')
        ? firstFallbackString(fallbackLocale.default)
        : '';
  const locale = signal(String(initialLocale || defaultInitialFallback || 'en'));
  const catalogVersion = signal(0);
  const escaper =
    typeof escapeValue === 'function'
      ? escapeValue
      : escapeValue === true
        ? escapeHtmlValue
        : null;

  /** @type {Map<string, Intl.NumberFormat | null>} */
  const numberFormatCache = new Map();
  /** @type {Map<string, Intl.DateTimeFormat | null>} */
  const dateFormatCache = new Map();

  /**
   * Canonicalize Intl options into a stable cache key, or return `null` when unserializable
   * so unserializable objects never collide with the no-options cache entry.
   * @param {any} opts
   * @returns {string | null}
   */
  function serializeFormatOpts(opts) {
    if (opts === undefined || opts === null) return '';
    if (typeof opts !== 'object') return null;
    const proto = Object.getPrototypeOf(opts);
    if (proto !== Object.prototype && proto !== null) return null;
    try {
      const keys = Object.keys(opts).sort();
      /** @type {Record<string, any>} */
      const sorted = {};
      for (let i = 0; i < keys.length; i++) {
        sorted[keys[i]] = opts[keys[i]];
      }
      return JSON.stringify(sorted);
    } catch {
      return null;
    }
  }

  function getLocaleCandidates(loc) {
    const chain = buildLocaleFallbackChain(loc, fallbackLocale, true);
    /** @type {string[]} */
    const bcp47 = [];
    for (let i = 0; i < chain.length; i++) {
      const tag = normalizeLocaleTag(chain[i]);
      if (tag && !bcp47.includes(tag)) {
        bcp47.push(tag);
      }
    }
    if (!bcp47.includes('en')) bcp47.push('en');
    return bcp47;
  }

  function getNumberFormatter(loc, opts) {
    const serialized = serializeFormatOpts(opts);
    const cacheKey = serialized !== null ? loc + '|' + serialized : null;
    if (cacheKey !== null && numberFormatCache.has(cacheKey)) {
      return numberFormatCache.get(cacheKey) ?? null;
    }
    /** @type {Intl.NumberFormat | null} */
    let fmt = null;
    for (const candidate of getLocaleCandidates(loc)) {
      try {
        fmt = new Intl.NumberFormat(candidate, opts);
        break;
      } catch {
        // try next fallback locale
      }
    }
    if (fmt && cacheKey !== null) {
      if (numberFormatCache.size >= 64) numberFormatCache.clear();
      numberFormatCache.set(cacheKey, fmt);
    }
    return fmt;
  }

  function getDateFormatter(loc, opts) {
    const serialized = serializeFormatOpts(opts);
    const cacheKey = serialized !== null ? loc + '|' + serialized : null;
    if (cacheKey !== null && dateFormatCache.has(cacheKey)) {
      return dateFormatCache.get(cacheKey) ?? null;
    }
    /** @type {Intl.DateTimeFormat | null} */
    let fmt = null;
    for (const candidate of getLocaleCandidates(loc)) {
      try {
        fmt = new Intl.DateTimeFormat(candidate, opts);
        break;
      } catch {
        // try next fallback locale
      }
    }
    if (fmt && cacheKey !== null) {
      if (dateFormatCache.size >= 64) dateFormatCache.clear();
      dateFormatCache.set(cacheKey, fmt);
    }
    return fmt;
  }

  function syncHtmlLang(code) {
    if (typeof document !== 'undefined' && document && document.documentElement) {
      try {
        document.documentElement.lang = code;
      } catch {
        // ignore read-only mock environments
      }
    }
  }

  /**
   * Switch the active locale reactively.
   * @param {string} code
   */
  function setLocale(code) {
    const next = String(code);
    locale.value = next;
    syncHtmlLang(next);
  }

  /**
   * Deep-merge additional translation messages into a locale dictionary.
   * @param {string} code
   * @param {Record<string, any>} dict
   */
  function addMessages(code, dict) {
    const loc = String(code);
    if (FORBIDDEN_KEYS.has(loc)) return;
    if (!catalog[loc]) {
      catalog[loc] = Object.create(null);
    }
    deepMerge(catalog[loc], dict);
    catalogVersion.value += 1;
  }

  /**
   * Translate a key (supports nested dot notation and `{{param}}` / `{param}` interpolation).
   * Reading `t(...)` inside a component automatically subscribes to locale and catalog updates.
   * @param {string} key
   * @param {Record<string, any>} [params]
   * @returns {string}
   */
  function t(key, params) {
    const active = locale.value;
    // Track catalog updates when addMessages() is called at runtime
    void catalogVersion.value;

    const k = String(key);
    const resolved = resolveMessage(catalog, active, fallbackLocale, k);
    if (resolved === null) return k;
    return interpolate(resolved, params, escaper);
  }

  /**
   * Format a numeric value using native `Intl.NumberFormat` for the active locale.
   * @param {number | bigint} val
   * @param {Intl.NumberFormatOptions} [opts]
   * @returns {string}
   */
  function formatNumber(val, opts) {
    const fmt = getNumberFormatter(locale.value, opts);
    if (!fmt) return String(val);
    try {
      return fmt.format(val);
    } catch {
      return String(val);
    }
  }

  /**
   * Format a currency value using native `Intl.NumberFormat` for the active locale.
   * @param {number | bigint} val
   * @param {string} currency
   * @param {Intl.NumberFormatOptions} [opts]
   * @returns {string}
   */
  function formatCurrency(val, currency, opts) {
    const fmt = getNumberFormatter(locale.value, {
      style: 'currency',
      currency,
      ...opts,
    });
    if (!fmt) {
      const cur = currency !== undefined && currency !== null ? String(currency) : '';
      return cur ? `${val} ${cur}` : String(val);
    }
    try {
      return fmt.format(val);
    } catch {
      const cur = currency !== undefined && currency !== null ? String(currency) : '';
      return cur ? `${val} ${cur}` : String(val);
    }
  }

  /**
   * Format a Date, timestamp, or ISO date string using native `Intl.DateTimeFormat`.
   * @param {Date | number | string | null | undefined} date
   * @param {Intl.DateTimeFormatOptions} [opts]
   * @returns {string}
   */
  function formatDate(date, opts) {
    const loc = locale.value;
    if (date === null || date === undefined || date === '') {
      return '';
    }
    const d = date instanceof Date ? date : new Date(date);
    if (Number.isNaN(d.getTime())) {
      return '';
    }
    const fmt = getDateFormatter(loc, opts);
    if (!fmt) {
      return d.toISOString();
    }
    try {
      return fmt.format(d);
    } catch {
      return d.toISOString();
    }
  }

  const i18n = {
    name: '@nulweld/i18n',
    version: VERSION,
    locale,
    get availableLocales() {
      void catalogVersion.value;
      return Object.keys(catalog);
    },
    setLocale,
    addMessages,
    t,
    formatNumber,
    formatCurrency,
    formatDate,
    /**
     * Install the i18n plugin into a Nulweld app instance.
     * @param {any} app
     */
    install(app) {
      app.provide(I18N_TOKEN, i18n);
      syncHtmlLang(locale.peek());
    },
  };

  return i18n;
}
