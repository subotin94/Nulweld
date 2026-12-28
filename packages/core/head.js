// @ts-check
/**
 * Reactive Document Head & SEO Manager for `@nulweld/web`.
 * Works identically in SSR (`renderToString()`) and browser SPA navigations (`applyToDocument()`).
 * Zero external dependencies. Zero `node:*` imports.
 */

import { signal, computed, effect, batch } from './signals.js';
import { createToken } from './app.js';
import { inject, isRenderingSSR } from './vdom.js';
import { coerceAttrString } from './dom-utils.js';

export const HEAD_TOKEN = createToken('@nulweld/head');

const SAFE_ATTR_NAME_RE = /^[a-z][a-z0-9:_-]*$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const SAFE_HEAD_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|x-icon);base64,/i;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const UNSAFE_HTTP_EQUIV = new Set(['refresh', 'set-cookie']);
const URL_META_KEYS = new Set([
  'og:url',
  'og:image',
  'og:image:url',
  'og:image:secure_url',
  'og:audio',
  'og:video',
  'twitter:image',
  'twitter:image:src',
  'twitter:player',
]);

/** @param {unknown} value */
function escapeHtmlText(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** @param {unknown} value */
function escapeHtmlAttr(value) {
  return escapeHtmlText(value).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * Coerce a head string field once safely, returning `''` for nullish/empty/hostile values.
 * @param {unknown} value
 * @returns {string}
 */
function coerceHeadString(value) {
  if (value === undefined || value === null || value === '' || value === false) return '';
  const str = coerceAttrString(value);
  return str === null ? '' : str;
}

/**
 * Validate a head URL (`link.href`, `canonical`, `og:url`, `og:image`, `twitter:image`, etc.).
 * Rejects control chars `[\x00-\x1f\x7f]`, protocol-relative `//`, `/\`, `\`, unknown schemes,
 * and `data:` URLs outside the safe base64 raster/icon allowlist (blocking `svg+xml`).
 * @param {unknown} raw
 * @returns {boolean}
 */
function isSafeHeadHref(raw) {
  const rawStr = typeof raw === 'string' ? raw : coerceAttrString(raw);
  if (rawStr === null || CONTROL_CHARS_RE.test(rawStr)) return false;
  const s = rawStr.trim();
  if (!s) return false;
  if (s.startsWith('//') || s.startsWith('/\\') || s.startsWith('\\')) return false;
  const compact = s.replace(/\s+/g, '');
  if (compact.startsWith('//') || compact.startsWith('/\\') || compact.startsWith('\\')) return false;
  if (SCHEME_RE.test(compact)) {
    if (/^data:/i.test(compact)) {
      return SAFE_HEAD_DATA_IMAGE_RE.test(s);
    }
    return /^https?:\/\//i.test(s);
  }
  return true;
}

/**
 * Check whether an already-lowercased `<html>` attribute name is safe to emit.
 * Blocks `on*` event handlers, `style`, prototype keys, and invalid attribute tokens.
 * @param {string} attrLower
 * @returns {boolean}
 */
function isSafeHtmlAttrName(attrLower) {
  if (!SAFE_ATTR_NAME_RE.test(attrLower)) return false;
  if (FORBIDDEN_KEYS.has(attrLower)) return false;
  if (/^on/i.test(attrLower) || attrLower === 'style') return false;
  return true;
}

/**
 * Serialize JSON-LD safely for embedding inside `<script type="application/ld+json">`.
 * Escapes `<`, `>`, `&`, `\u2028`, `\u2029` to prevent `</script>` breakout.
 * @param {any} data
 * @returns {string | null}
 */
export function serializeJsonLd(data) {
  if (data === null || data === undefined) return null;
  let json;
  try {
    json = JSON.stringify(data);
  } catch {
    return null;
  }
  if (!json) return null;
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Resolve a potentially root-relative URL against `siteUrl`.
 * Validates safety and rejects unknown schemes BEFORE prepending `siteUrl`.
 * @param {string | undefined} href
 * @param {string | undefined} siteUrl
 * @returns {string | undefined}
 */
function resolveAbsoluteUrl(href, siteUrl) {
  if (!href) return undefined;
  const raw = typeof href === 'string' ? href : coerceAttrString(href);
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!isSafeHeadHref(trimmed)) return undefined;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^data:/i.test(trimmed)) return trimmed;
  if (SCHEME_RE.test(trimmed.replace(/\s+/g, ''))) return undefined;
  if (!siteUrl) return trimmed;
  const rawBase = typeof siteUrl === 'string' ? siteUrl : coerceAttrString(siteUrl);
  if (rawBase === null) return undefined;
  const base = rawBase.trim().replace(/\/+$/, '');
  if (!base) return trimmed;
  if (!/^https?:\/\//i.test(base) || !isSafeHeadHref(base)) return undefined;
  if (trimmed.startsWith('/')) return `${base}${trimmed}`;
  return `${base}/${trimmed}`;
}

/**
 * Case-insensitively merge `htmlAttrs` maps without retaining prototype keys or duplicates.
 * @param {Record<string, string | undefined | null> | undefined} prev
 * @param {Record<string, string | undefined | null> | undefined} next
 * @returns {Record<string, string | undefined | null>}
 */
function mergeHtmlAttrsMap(prev, next) {
  /** @type {Record<string, string | undefined | null>} */
  const acc = Object.create(null);
  if (prev && typeof prev === 'object') {
    for (const [rawKey, val] of Object.entries(prev)) {
      const k = rawKey.toLowerCase();
      if (FORBIDDEN_KEYS.has(k)) continue;
      acc[k] = val;
    }
  }
  if (next && typeof next === 'object') {
    for (const [rawKey, val] of Object.entries(next)) {
      const k = rawKey.toLowerCase();
      if (FORBIDDEN_KEYS.has(k)) continue;
      if (val === undefined || val === null) {
        delete acc[k];
      } else {
        acc[k] = val;
      }
    }
  }
  return { ...acc };
}

/**
 * @typedef {{
 *   name?: string,
 *   property?: string,
 *   httpEquiv?: string,
 *   content: string,
 * }} HeadMetaEntry
 *
 * @typedef {{
 *   rel: string,
 *   href: string,
 *   hreflang?: string,
 *   type?: string,
 *   sizes?: string,
 *   as?: string,
 *   crossorigin?: string,
 *   media?: string,
 * }} HeadLinkEntry
 *
 * @typedef {{
 *   title?: string,
 *   titleTemplate?: string | ((title: string) => string),
 *   rawTitle?: boolean,
 *   description?: string,
 *   canonical?: string,
 *   robots?: string,
 *   siteUrl?: string,
 *   siteName?: string,
 *   og?: {
 *     title?: string,
 *     description?: string,
 *     type?: string,
 *     url?: string,
 *     image?: string,
 *     imageAlt?: string,
 *     siteName?: string,
 *     locale?: string,
 *   },
 *   twitter?: {
 *     card?: 'summary' | 'summary_large_image' | 'app' | 'player' | string,
 *     title?: string,
 *     description?: string,
 *     image?: string,
 *     imageAlt?: string,
 *     site?: string,
 *     creator?: string,
 *   },
 *   meta?: HeadMetaEntry[],
 *   link?: HeadLinkEntry[],
 *   jsonLd?: Record<string, any> | Array<Record<string, any>>,
 *   htmlAttrs?: Record<string, string | undefined | null>,
 * }} HeadInput
 */

/**
 * Merge head layers (`defaults`, `route`, `page`) into a normalized, deduplicated descriptor.
 * @param {HeadInput} defaults
 * @param {HeadInput | null} routePatch
 * @param {HeadInput | null} pagePatch
 */
function resolveHeadDescriptor(defaults, routePatch, pagePatch) {
  const layers = [defaults, routePatch, pagePatch].filter(Boolean);

  let siteUrl = '';
  let siteName = '';
  /** @type {string | ((t: string) => string) | undefined} */
  let titleTemplate = undefined;
  let rawTitle = false;
  let title = '';
  let description = '';
  let canonical = '';
  let robots = '';

  /** @type {Record<string, string>} */
  const og = Object.create(null);
  /** @type {Record<string, string>} */
  const twitter = Object.create(null);
  /** @type {Map<string, HeadMetaEntry>} */
  const metaMap = new Map();
  /** @type {Map<string, HeadLinkEntry>} */
  const linkMap = new Map();
  /** @type {Array<Record<string, any>>} */
  let jsonLd = [];
  /** @type {Record<string, string>} */
  const htmlAttrs = Object.create(null);

  for (let i = 0; i < layers.length; i++) {
    const layer = /** @type {HeadInput} */ (layers[i]);
    if (layer.siteUrl !== undefined) siteUrl = coerceHeadString(layer.siteUrl);
    if (layer.siteName !== undefined) siteName = coerceHeadString(layer.siteName);
    if (layer.titleTemplate !== undefined) titleTemplate = layer.titleTemplate;
    if (layer.rawTitle !== undefined) rawTitle = Boolean(layer.rawTitle);
    if (layer.title !== undefined) title = coerceHeadString(layer.title);
    if (layer.description !== undefined) description = coerceHeadString(layer.description);
    if (layer.canonical !== undefined) canonical = coerceHeadString(layer.canonical);
    if (layer.robots !== undefined) robots = coerceHeadString(layer.robots);

    if (layer.og && typeof layer.og === 'object') {
      for (const [k, v] of Object.entries(layer.og)) {
        if (FORBIDDEN_KEYS.has(k)) continue;
        if (v === undefined || v === null) continue;
        const str = coerceAttrString(v);
        if (str !== null && str.trim() !== '') {
          og[k] = str;
        }
      }
    }
    if (layer.twitter && typeof layer.twitter === 'object') {
      for (const [k, v] of Object.entries(layer.twitter)) {
        if (FORBIDDEN_KEYS.has(k)) continue;
        if (v === undefined || v === null) continue;
        const str = coerceAttrString(v);
        if (str !== null && str.trim() !== '') {
          twitter[k] = str;
        }
      }
    }
    if (Array.isArray(layer.meta)) {
      for (let j = 0; j < layer.meta.length; j++) {
        const m = layer.meta[j];
        if (!m || typeof m !== 'object' || m.content === undefined || m.content === null) continue;
        const name = m.name !== undefined && m.name !== null ? coerceAttrString(m.name) : '';
        const property = m.property !== undefined && m.property !== null ? coerceAttrString(m.property) : '';
        const httpEquiv = m.httpEquiv !== undefined && m.httpEquiv !== null ? coerceAttrString(m.httpEquiv) : '';
        const content = coerceAttrString(m.content);
        if (name === null || property === null || httpEquiv === null || content === null) continue;

        const httpLower = httpEquiv.trim().toLowerCase();
        if (httpLower) {
          const httpNorm = httpLower.replace(/[\x00-\x20\x7f]+/g, '');
          if (UNSAFE_HTTP_EQUIV.has(httpNorm)) continue;
        }

        const propLower = property.trim().toLowerCase();
        const nameLower = name.trim().toLowerCase();
        if (
          (propLower && URL_META_KEYS.has(propLower)) ||
          (nameLower && URL_META_KEYS.has(nameLower))
        ) {
          if (!isSafeHeadHref(content)) continue;
        }

        const key = propLower
          ? `prop:${propLower}`
          : nameLower
            ? `name:${nameLower}`
            : httpLower
              ? `http:${httpLower}`
              : `idx:${i}:${j}`;

        /** @type {HeadMetaEntry} */
        const entry = { content };
        if (name) entry.name = name;
        if (property) entry.property = property;
        if (httpEquiv) entry.httpEquiv = httpEquiv;
        metaMap.set(key, entry);
      }
    }
    if (Array.isArray(layer.link)) {
      for (let j = 0; j < layer.link.length; j++) {
        const l = layer.link[j];
        if (!l || typeof l !== 'object') continue;
        const rel = l.rel !== undefined && l.rel !== null ? coerceAttrString(l.rel) : '';
        const href = l.href !== undefined && l.href !== null ? coerceAttrString(l.href) : '';
        if (!rel || !href) continue;
        if (!isSafeHeadHref(href)) continue;

        const hreflang = l.hreflang !== undefined && l.hreflang !== null ? coerceAttrString(l.hreflang) : undefined;
        const type = l.type !== undefined && l.type !== null ? coerceAttrString(l.type) : undefined;
        const sizes = l.sizes !== undefined && l.sizes !== null ? coerceAttrString(l.sizes) : undefined;
        const asAttr = l.as !== undefined && l.as !== null ? coerceAttrString(l.as) : undefined;
        const crossorigin =
          l.crossorigin !== undefined && l.crossorigin !== null ? coerceAttrString(l.crossorigin) : undefined;
        const media = l.media !== undefined && l.media !== null ? coerceAttrString(l.media) : undefined;
        if (
          hreflang === null ||
          type === null ||
          sizes === null ||
          asAttr === null ||
          crossorigin === null ||
          media === null
        ) {
          continue;
        }

        const relLower = rel.trim().toLowerCase();
        const hreflangLower = hreflang ? hreflang.trim().toLowerCase() : '';
        const key =
          relLower === 'canonical'
            ? 'rel:canonical'
            : hreflangLower
              ? `rel:${relLower}:${hreflangLower}`
              : `rel:${relLower}:${href}`;

        /** @type {HeadLinkEntry} */
        const entry = { rel, href };
        if (hreflang) entry.hreflang = hreflang;
        if (type) entry.type = type;
        if (sizes) entry.sizes = sizes;
        if (asAttr) entry.as = asAttr;
        if (crossorigin !== undefined) entry.crossorigin = crossorigin;
        if (media) entry.media = media;
        linkMap.set(key, entry);
      }
    }
    if (layer.jsonLd !== undefined) {
      if (Array.isArray(layer.jsonLd)) {
        jsonLd = layer.jsonLd.filter((x) => x && typeof x === 'object');
      } else if (layer.jsonLd && typeof layer.jsonLd === 'object') {
        jsonLd = [layer.jsonLd];
      } else {
        jsonLd = [];
      }
    }
    if (layer.htmlAttrs && typeof layer.htmlAttrs === 'object') {
      for (const [rawKey, rawVal] of Object.entries(layer.htmlAttrs)) {
        const k = rawKey.toLowerCase();
        if (!isSafeHtmlAttrName(k)) continue;
        if (rawVal === undefined || rawVal === null) {
          delete htmlAttrs[k];
        } else {
          const strVal = coerceAttrString(rawVal);
          if (strVal !== null) {
            htmlAttrs[k] = strVal;
          }
        }
      }
    }
  }

  let formattedTitle = title;
  if (formattedTitle && !rawTitle && titleTemplate) {
    if (typeof titleTemplate === 'function') {
      formattedTitle = coerceHeadString(titleTemplate(formattedTitle));
    } else if (typeof titleTemplate === 'string') {
      formattedTitle = titleTemplate.includes('%s')
        ? titleTemplate.replace('%s', () => formattedTitle)
        : `${formattedTitle} ${titleTemplate}`;
    }
  }

  // Synthesize shorthand meta tags (lower precedence than explicit meta entries with same key)
  const setMetaDefault = (key, entry) => {
    if (!metaMap.has(key) && entry.content) {
      metaMap.set(key, entry);
    }
  };

  if (description) {
    setMetaDefault('name:description', { name: 'description', content: description });
  }
  if (robots) {
    setMetaDefault('name:robots', { name: 'robots', content: robots });
  }

  const resolvedCanonical = resolveAbsoluteUrl(canonical, siteUrl);
  if (resolvedCanonical && !linkMap.has('rel:canonical')) {
    linkMap.set('rel:canonical', { rel: 'canonical', href: resolvedCanonical });
  }

  const ogTitle = og.title || formattedTitle;
  const ogDesc = og.description || description;
  const ogUrl = resolveAbsoluteUrl(og.url || canonical, siteUrl);
  const ogImage = resolveAbsoluteUrl(og.image, siteUrl);
  const ogSiteName = og.siteName || siteName;

  if (ogTitle) setMetaDefault('prop:og:title', { property: 'og:title', content: ogTitle });
  if (ogDesc) setMetaDefault('prop:og:description', { property: 'og:description', content: ogDesc });
  if (og.type) setMetaDefault('prop:og:type', { property: 'og:type', content: og.type });
  if (ogUrl) setMetaDefault('prop:og:url', { property: 'og:url', content: ogUrl });
  if (ogImage) setMetaDefault('prop:og:image', { property: 'og:image', content: ogImage });
  if (og.imageAlt) setMetaDefault('prop:og:image:alt', { property: 'og:image:alt', content: og.imageAlt });
  if (ogSiteName) setMetaDefault('prop:og:site_name', { property: 'og:site_name', content: ogSiteName });
  if (og.locale) setMetaDefault('prop:og:locale', { property: 'og:locale', content: og.locale });

  const twCard = twitter.card || (ogImage ? 'summary_large_image' : '');
  const twTitle = twitter.title || ogTitle;
  const twDesc = twitter.description || ogDesc;
  const twImage = resolveAbsoluteUrl(twitter.image || (ogImage ? og.image : undefined), siteUrl);

  if (twCard) setMetaDefault('name:twitter:card', { name: 'twitter:card', content: twCard });
  if (twTitle) setMetaDefault('name:twitter:title', { name: 'twitter:title', content: twTitle });
  if (twDesc) setMetaDefault('name:twitter:description', { name: 'twitter:description', content: twDesc });
  if (twImage) setMetaDefault('name:twitter:image', { name: 'twitter:image', content: twImage });
  if (twitter.imageAlt || og.imageAlt) {
    setMetaDefault('name:twitter:image:alt', { name: 'twitter:image:alt', content: twitter.imageAlt || og.imageAlt });
  }
  if (twitter.site) setMetaDefault('name:twitter:site', { name: 'twitter:site', content: twitter.site });
  if (twitter.creator) setMetaDefault('name:twitter:creator', { name: 'twitter:creator', content: twitter.creator });

  return {
    title: formattedTitle,
    meta: [...metaMap.values()],
    link: [...linkMap.values()],
    jsonLd,
    htmlAttrs: { ...htmlAttrs },
  };
}

/**
 * Create a reactive Nulweld document head & SEO plugin (`app.use(createHead({ ... }))`).
 * Automatically renders deduplicated escaped tags in SSR and syncs `document.head` in browsers.
 * @param {HeadInput} [defaults]
 */
export function createHead(defaults = {}) {
  const baseDefaults = signal(defaults || {});
  const routePatch = signal(/** @type {HeadInput | null} */ (null));
  const pagePatch = signal(/** @type {HeadInput | null} */ (null));
  /** @type {WeakMap<object, Set<string>>} */
  const appliedHtmlAttrs = new WeakMap();
  const resolvedDescriptor = computed(() =>
    resolveHeadDescriptor(baseDefaults.value, routePatch.value, pagePatch.value),
  );

  function resolve() {
    return resolvedDescriptor.value;
  }

  /**
   * Render all head tags to an escaped HTML string suitable for `<!--ssr-head-->`.
   * @returns {string}
   */
  function renderToString() {
    const desc = resolve();
    /** @type {string[]} */
    const lines = [];

    if (desc.title) {
      lines.push(`<title>${escapeHtmlText(desc.title)}</title>`);
    }

    for (let i = 0; i < desc.meta.length; i++) {
      const m = desc.meta[i];
      /** @type {string[]} */
      const attrs = [];
      if (m.name) attrs.push(`name="${escapeHtmlAttr(m.name)}"`);
      if (m.property) attrs.push(`property="${escapeHtmlAttr(m.property)}"`);
      if (m.httpEquiv) attrs.push(`http-equiv="${escapeHtmlAttr(m.httpEquiv)}"`);
      attrs.push(`content="${escapeHtmlAttr(m.content)}"`);
      attrs.push('data-nw-head="1"');
      lines.push(`<meta ${attrs.join(' ')} />`);
    }

    for (let i = 0; i < desc.link.length; i++) {
      const l = desc.link[i];
      /** @type {string[]} */
      const attrs = [`rel="${escapeHtmlAttr(l.rel)}"`, `href="${escapeHtmlAttr(l.href)}"`];
      if (l.hreflang) attrs.push(`hreflang="${escapeHtmlAttr(l.hreflang)}"`);
      if (l.type) attrs.push(`type="${escapeHtmlAttr(l.type)}"`);
      if (l.sizes) attrs.push(`sizes="${escapeHtmlAttr(l.sizes)}"`);
      if (l.as) attrs.push(`as="${escapeHtmlAttr(l.as)}"`);
      if (l.crossorigin !== undefined && l.crossorigin !== null) {
        attrs.push(`crossorigin="${escapeHtmlAttr(l.crossorigin)}"`);
      }
      if (l.media) attrs.push(`media="${escapeHtmlAttr(l.media)}"`);
      attrs.push('data-nw-head="1"');
      lines.push(`<link ${attrs.join(' ')} />`);
    }

    for (let i = 0; i < desc.jsonLd.length; i++) {
      const payload = serializeJsonLd(desc.jsonLd[i]);
      if (payload) {
        lines.push(`<script type="application/ld+json" data-nw-head="1">${payload}</script>`);
      }
    }

    return lines.join('\n    ');
  }

  /**
   * Return resolved root `<html>` attributes (`lang`, `class`, `dir`, etc.).
   * @returns {Record<string, string>}
   */
  function getHtmlAttrs() {
    return resolve().htmlAttrs;
  }

  /**
   * Remove managed `[data-nw-head="1"]` nodes and tracked `<html>` attributes from `doc`.
   * @param {any} doc
   */
  function cleanupDocument(doc) {
    if (!doc) return;
    if (doc.head) {
      const rawChildren = doc.head.childNodes || doc.head.children;
      if (rawChildren && rawChildren.length > 0) {
        const snapshot = Array.from(rawChildren);
        for (let i = 0; i < snapshot.length; i++) {
          const node = snapshot[i];
          if (
            node &&
            node.nodeType === 1 &&
            typeof node.getAttribute === 'function' &&
            node.getAttribute('data-nw-head') === '1' &&
            node.parentNode
          ) {
            node.parentNode.removeChild(node);
          }
        }
      } else if (typeof doc.head.querySelectorAll === 'function') {
        const existing = doc.head.querySelectorAll('[data-nw-head="1"]');
        for (let i = 0; i < existing.length; i++) {
          const node = existing[i];
          if (node && node.parentNode) {
            node.parentNode.removeChild(node);
          }
        }
      }
    }
    if (doc.documentElement) {
      const tracked = appliedHtmlAttrs.get(doc);
      if (tracked) {
        if (typeof doc.documentElement.removeAttribute === 'function') {
          for (const attr of tracked) {
            doc.documentElement.removeAttribute(attr);
          }
        }
        appliedHtmlAttrs.delete(doc);
      }
    }
  }

  /**
   * Synchronize resolved head tags onto a browser `Document`.
   * @param {any} [doc]
   */
  function applyToDocument(doc = typeof document !== 'undefined' ? document : null) {
    if (!doc || !doc.head) return;
    const desc = resolve();

    if (desc.title) {
      doc.title = desc.title;
    }

    if (doc.documentElement) {
      const prevTracked = appliedHtmlAttrs.get(doc);
      /** @type {Set<string>} */
      const nextTracked = new Set();
      for (const [rawKey, v] of Object.entries(desc.htmlAttrs)) {
        const k = rawKey.toLowerCase();
        if (k === 'class') {
          // Do not clobber active theme classes managed by THEME_TOKEN
          continue;
        }
        nextTracked.add(k);
        if (typeof doc.documentElement.setAttribute === 'function') {
          doc.documentElement.setAttribute(k, v);
        }
      }
      if (prevTracked) {
        for (const prevKey of prevTracked) {
          if (!nextTracked.has(prevKey) && typeof doc.documentElement.removeAttribute === 'function') {
            doc.documentElement.removeAttribute(prevKey);
          }
        }
      }
      appliedHtmlAttrs.set(doc, nextTracked);
    }

    // Build active key sets for safe, selector-free deduplication of static fallback tags
    /** @type {Set<string>} */
    const activeMetaNames = new Set();
    /** @type {Set<string>} */
    const activeMetaProps = new Set();
    /** @type {Set<string>} */
    const activeMetaHttpEquiv = new Set();
    for (let i = 0; i < desc.meta.length; i++) {
      const m = desc.meta[i];
      if (m.name) activeMetaNames.add(m.name.trim().toLowerCase());
      if (m.property) activeMetaProps.add(m.property.trim().toLowerCase());
      if (m.httpEquiv) activeMetaHttpEquiv.add(m.httpEquiv.trim().toLowerCase());
    }
    const hasCanonical = desc.link.some((l) => l.rel.trim().toLowerCase() === 'canonical');

    // Remove previously managed head nodes and deduplicate matching static fallback tags safely
    const rawChildren = doc.head.childNodes || doc.head.children;
    if (rawChildren && rawChildren.length > 0) {
      const snapshot = Array.from(rawChildren);
      for (let i = 0; i < snapshot.length; i++) {
        const node = snapshot[i];
        if (!node || node.nodeType !== 1 || typeof node.getAttribute !== 'function') continue;
        if (node.getAttribute('data-nw-head') === '1') {
          if (node.parentNode) node.parentNode.removeChild(node);
          continue;
        }
        const tag = String(node.localName || node.tagName || '').toLowerCase();
        if (tag === 'meta') {
          const nameAttr = node.getAttribute('name');
          const propAttr = node.getAttribute('property');
          const httpAttr = node.getAttribute('http-equiv');
          if (
            (nameAttr && activeMetaNames.has(String(nameAttr).trim().toLowerCase())) ||
            (propAttr && activeMetaProps.has(String(propAttr).trim().toLowerCase())) ||
            (httpAttr && activeMetaHttpEquiv.has(String(httpAttr).trim().toLowerCase()))
          ) {
            if (node.parentNode) node.parentNode.removeChild(node);
          }
        } else if (tag === 'link' && hasCanonical) {
          const relAttr = node.getAttribute('rel');
          if (relAttr && String(relAttr).trim().toLowerCase() === 'canonical') {
            if (node.parentNode) node.parentNode.removeChild(node);
          }
        }
      }
    } else if (typeof doc.head.querySelectorAll === 'function') {
      const existing = doc.head.querySelectorAll('[data-nw-head="1"]');
      for (let i = 0; i < existing.length; i++) {
        const node = existing[i];
        if (node && node.parentNode) {
          node.parentNode.removeChild(node);
        }
      }
    }

    if (typeof doc.createElement !== 'function') return;

    for (let i = 0; i < desc.meta.length; i++) {
      const m = desc.meta[i];
      const el = doc.createElement('meta');
      if (m.name) el.setAttribute('name', m.name);
      if (m.property) el.setAttribute('property', m.property);
      if (m.httpEquiv) el.setAttribute('http-equiv', m.httpEquiv);
      el.setAttribute('content', m.content);
      el.setAttribute('data-nw-head', '1');
      doc.head.appendChild(el);
    }

    for (let i = 0; i < desc.link.length; i++) {
      const l = desc.link[i];
      const el = doc.createElement('link');
      el.setAttribute('rel', l.rel);
      el.setAttribute('href', l.href);
      if (l.hreflang) el.setAttribute('hreflang', l.hreflang);
      if (l.type) el.setAttribute('type', l.type);
      if (l.sizes) el.setAttribute('sizes', l.sizes);
      if (l.as) el.setAttribute('as', l.as);
      if (l.crossorigin !== undefined && l.crossorigin !== null) {
        el.setAttribute('crossorigin', l.crossorigin);
      }
      if (l.media) el.setAttribute('media', l.media);
      el.setAttribute('data-nw-head', '1');
      doc.head.appendChild(el);
    }

    for (let i = 0; i < desc.jsonLd.length; i++) {
      const payload = serializeJsonLd(desc.jsonLd[i]);
      if (!payload) continue;
      const el = doc.createElement('script');
      el.setAttribute('type', 'application/ld+json');
      el.setAttribute('data-nw-head', '1');
      el.textContent = payload;
      doc.head.appendChild(el);
    }
  }

  const head = {
    name: '@nulweld/head',
    version: '0.1.0',

    /** Update base defaults (e.g., siteUrl or htmlAttrs on locale/theme change). @param {HeadInput} patch */
    setDefaults(patch) {
      if (!patch || typeof patch !== 'object') return;
      const prev = baseDefaults.peek();
      /** @type {HeadInput} */
      const next = {
        ...prev,
        ...patch,
      };
      if (prev.htmlAttrs || patch.htmlAttrs) {
        next.htmlAttrs = mergeHtmlAttrsMap(prev.htmlAttrs, patch.htmlAttrs);
      }
      if (prev.og || patch.og) {
        next.og = {
          ...(prev.og || {}),
          ...(patch.og || {}),
        };
      }
      if (prev.twitter || patch.twitter) {
        next.twitter = {
          ...(prev.twitter || {}),
          ...(patch.twitter || {}),
        };
      }
      baseDefaults.value = next;
    },

    /**
     * Set active route head metadata (called automatically by `@nulweld/router`).
     * @param {HeadInput | null} patch
     * @param {{ preservePage?: boolean }} [options]
     */
    setRoute(patch, options) {
      batch(() => {
        routePatch.value = patch || null;
        if (!options || !options.preservePage) {
          pagePatch.value = null;
        }
      });
    },

    /** Set or override active page head metadata from a component. @param {HeadInput | null} patch */
    set(patch) {
      pagePatch.value = patch || null;
    },

    /** Clear imperative page override. */
    reset() {
      pagePatch.value = null;
    },

    resolve,
    renderToString,
    getHtmlAttrs,
    applyToDocument,

    /** @param {any} app */
    install(app) {
      app.provide(HEAD_TOKEN, head);
      app._head = head;

      if (app._router && typeof app._router._syncHead === 'function') {
        app._router._syncHead(head);
      }

      if (typeof app.onMount === 'function') {
        app.onMount(() => {
          const doc = app._document || (typeof document !== 'undefined' ? document : null);
          if (!doc || isRenderingSSR()) {
            return;
          }
          const dispose = effect(() => {
            applyToDocument(doc);
          });
          return () => {
            dispose();
            cleanupDocument(doc);
          };
        });
      }
    },
  };

  return head;
}

/**
 * Convenience helper to update page head metadata from within any component or injection context.
 * @param {HeadInput | null} patch
 */
export function setHead(patch) {
  const head = inject(HEAD_TOKEN, { optional: true });
  if (head && typeof head.set === 'function') {
    head.set(patch);
  }
}
