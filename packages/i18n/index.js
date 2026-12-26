// @ts-check
import { signal, createToken, useInject } from '../core/index.js';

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
  return template.replace(/{{\s*([^{}]+?)\s*}}|{\s*([^{}]+?)\s*}/g, (match, doubleKey, singleKey) => {
    const rawKey = (doubleKey ?? singleKey).trim();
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

  /** @type {Map<string, Intl.NumberFormat>} */
  const numberFormatCache = new Map();
  /** @type {Map<string, Intl.DateTimeFormat>} */
  const dateFormatCache = new Map();

  function getNumberFormatter(loc, opts) {
    const key = loc + '|' + (opts ? JSON.stringify(opts) : '');
    let fmt = numberFormatCache.get(key);
    if (!fmt) {
      if (numberFormatCache.size >= 64) numberFormatCache.clear();
      fmt = new Intl.NumberFormat(loc, opts);
      numberFormatCache.set(key, fmt);
    }
    return fmt;
  }

  function getDateFormatter(loc, opts) {
    const key = loc + '|' + (opts ? JSON.stringify(opts) : '');
    let fmt = dateFormatCache.get(key);
    if (!fmt) {
      if (dateFormatCache.size >= 64) dateFormatCache.clear();
      fmt = new Intl.DateTimeFormat(loc, opts);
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
    return getNumberFormatter(locale.value, opts).format(val);
  }

  /**
   * Format a currency value using native `Intl.NumberFormat` for the active locale.
   * @param {number | bigint} val
   * @param {string} currency
   * @param {Intl.NumberFormatOptions} [opts]
   * @returns {string}
   */
  function formatCurrency(val, currency, opts) {
    return getNumberFormatter(locale.value, {
      style: 'currency',
      currency,
      ...opts,
    }).format(val);
  }

  /**
   * Format a Date, timestamp, or ISO date string using native `Intl.DateTimeFormat`.
   * @param {Date | number | string} date
   * @param {Intl.DateTimeFormatOptions} [opts]
   * @returns {string}
   */
  function formatDate(date, opts) {
    const d = date instanceof Date ? date : new Date(date);
    return getDateFormatter(locale.value, opts).format(d);
  }

  const i18n = {
    name: '@nulweld/i18n',
    version: '0.1.0',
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

/**
 * Retrieve the active i18n service from app DI context.
 */
export function useI18n() {
  const i18n = useInject(I18N_TOKEN, null);
  if (!i18n) {
    throw new Error('useI18n() requires createI18n() to be installed via app.use(i18n).');
  }
  return i18n;
}
