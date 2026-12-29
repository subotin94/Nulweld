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
 * Deep-merge dictionary `source` into `target` without prototype pollution.
 * @param {Record<string, any>} target
 * @param {Record<string, any>} source
 * @returns {Record<string, any>}
 */
function deepMerge(target, source) {
  if (!isPlainObject(source)) return target;
  for (const key of Object.keys(source)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const val = source[key];
    if (isPlainObject(val)) {
      if (!isPlainObject(target[key])) {
        target[key] = Object.create(null);
      }
      deepMerge(target[key], val);
    } else if (val !== undefined) {
      target[key] = val;
    }
  }
  return target;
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
 * Interpolate `{{param}}` and `{param}` placeholders in a message template.
 * @param {string} template
 * @param {Record<string, any> | undefined} params
 * @returns {string}
 */
function interpolate(template, params) {
  if (!params || typeof params !== 'object') return template;
  return template.replace(/{{([^{}]+)}}|{([^{}]+)}/g, (match, doubleKey, singleKey) => {
    const rawKey = (doubleKey ?? singleKey).trim();
    if (!rawKey) return match;
    const val = lookupPath(params, rawKey);
    return val === undefined || val === null ? match : String(val);
  });
}

/**
 * Resolve a translation value from a catalog with region fallback (e.g. 'de-AT' -> 'de')
 * and fallbackLocale lookup.
 * @param {Record<string, Record<string, any>>} catalog
 * @param {string} activeLocale
 * @param {string} fallbackLocale
 * @param {string} key
 * @returns {string | null}
 */
function resolveMessage(catalog, activeLocale, fallbackLocale, key) {
  /** @type {string[]} */
  const candidates = [];
  if (activeLocale) {
    candidates.push(activeLocale);
    const dashIdx = activeLocale.indexOf('-');
    if (dashIdx > 0) candidates.push(activeLocale.slice(0, dashIdx));
  }
  if (fallbackLocale && !candidates.includes(fallbackLocale)) {
    candidates.push(fallbackLocale);
    const dashIdx = fallbackLocale.indexOf('-');
    if (dashIdx > 0) {
      const base = fallbackLocale.slice(0, dashIdx);
      if (!candidates.includes(base)) candidates.push(base);
    }
  }

  for (const code of candidates) {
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
 * @param {{ locale?: string, fallbackLocale?: string, messages?: Record<string, Record<string, any>> }} [options]
 */
export function createI18n({ locale: initialLocale, fallbackLocale = 'en', messages = {} } = {}) {
  /** @type {Record<string, Record<string, any>>} */
  const catalog = Object.create(null);

  for (const code of Object.keys(messages || {})) {
    if (FORBIDDEN_KEYS.has(code)) continue;
    catalog[code] = deepMerge(Object.create(null), messages[code]);
  }

  const locale = signal(String(initialLocale || fallbackLocale || 'en'));
  const catalogVersion = signal(0);

  /** @type {Map<string, Intl.NumberFormat | null>} */
  const numberFormatCache = new Map();
  /** @type {Map<string, Intl.DateTimeFormat | null>} */
  const dateFormatCache = new Map();

  function serializeFormatOpts(opts) {
    if (!opts) return '';
    try {
      return JSON.stringify(opts);
    } catch {
      return '';
    }
  }

  function getLocaleCandidates(loc) {
    const candidates = [];
    if (loc) candidates.push(loc);
    if (fallbackLocale && !candidates.includes(fallbackLocale)) candidates.push(fallbackLocale);
    if (!candidates.includes('en')) candidates.push('en');
    return candidates;
  }

  function getNumberFormatter(loc, opts) {
    const key = loc + '|' + serializeFormatOpts(opts);
    if (numberFormatCache.has(key)) {
      return numberFormatCache.get(key) ?? null;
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
    if (fmt) {
      if (numberFormatCache.size >= 64) numberFormatCache.clear();
      numberFormatCache.set(key, fmt);
    }
    return fmt;
  }

  function getDateFormatter(loc, opts) {
    const key = loc + '|' + serializeFormatOpts(opts);
    if (dateFormatCache.has(key)) {
      return dateFormatCache.get(key) ?? null;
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
    if (fmt) {
      if (dateFormatCache.size >= 64) dateFormatCache.clear();
      dateFormatCache.set(key, fmt);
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
    return interpolate(resolved, params);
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
   * @param {Date | number | string} date
   * @param {Intl.DateTimeFormatOptions} [opts]
   * @returns {string}
   */
  function formatDate(date, opts) {
    const loc = locale.value;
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
