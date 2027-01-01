// @ts-check
/**
 * Core VDOM symbols, XSS/CSS sanitization helpers, DOM attribute/style/event patching,
 * stylesheet adoption, and portal target resolution for `@nulweld/web`.
 * Zero external dependencies. Zero `node:*` imports.
 */

import { batch } from './signals.js';

export const Fragment = Symbol.for('@nulweld/web.Fragment');
export const VNODE_BRAND = Symbol.for('@nulweld/web.vnode');
export const APP_BRAND = Symbol.for('@nulweld/web.app');
export const PORTAL_TYPE = Symbol.for('@nulweld/web.Portal');
export const ERROR_BOUNDARY_TYPE = Symbol.for('@nulweld/web.ErrorBoundary');

export const SVG_NS = 'http://www.w3.org/2000/svg';
export const XLINK_NS = 'http://www.w3.org/1999/xlink';

export const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

export const BOOLEAN_ATTRS = new Set([
  'disabled', 'checked', 'open', 'selected', 'readonly', 'required',
  'multiple', 'hidden', 'autofocus', 'novalidate', 'controls', 'loop',
  'muted', 'playsinline', 'defer', 'async', 'inert', 'reversed',
  'ismap', 'itemscope', 'nomodule', 'formnovalidate',
]);

export const ENUMERATED_BOOL_ATTRS = new Set([
  'draggable',
  'spellcheck',
  'contenteditable',
]);

/**
 * Check whether an attribute (normalized lowercase) is an HTML/ARIA enumerated
 * boolean attribute where JS booleans must serialize as `"true"` / `"false"`.
 * @param {string} attrLower
 * @returns {boolean}
 */
export function isEnumeratedBoolAttr(attrLower) {
  return attrLower.startsWith('aria-') || ENUMERATED_BOOL_ATTRS.has(attrLower);
}

/** Map React-style prop aliases to standard HTML/SVG attribute names. */
export const ATTR_ALIASES = new Map([
  ['className', 'class'],
  ['htmlFor', 'for'],
  ['readOnly', 'readonly'],
  ['tabIndex', 'tabindex'],
  ['autoFocus', 'autofocus'],
  ['autoComplete', 'autocomplete'],
  ['noValidate', 'novalidate'],
  ['maxLength', 'maxlength'],
  ['minLength', 'minlength'],
  ['colSpan', 'colspan'],
  ['rowSpan', 'rowspan'],
  ['contentEditable', 'contenteditable'],
  ['formAction', 'formaction'],
  ['formNoValidate', 'formnovalidate'],
  ['srcSet', 'srcset'],
  ['fillRule', 'fill-rule'],
  ['fillOpacity', 'fill-opacity'],
  ['clipPath', 'clip-path'],
  ['clipRule', 'clip-rule'],
  ['strokeWidth', 'stroke-width'],
  ['strokeOpacity', 'stroke-opacity'],
  ['strokeLinecap', 'stroke-linecap'],
  ['strokeLinejoin', 'stroke-linejoin'],
  ['strokeMiterlimit', 'stroke-miterlimit'],
  ['strokeDasharray', 'stroke-dasharray'],
  ['strokeDashoffset', 'stroke-dashoffset'],
  ['stopColor', 'stop-color'],
  ['stopOpacity', 'stop-opacity'],
  ['textAnchor', 'text-anchor'],
  ['dominantBaseline', 'dominant-baseline'],
  ['pointerEvents', 'pointer-events'],
  ['vectorEffect', 'vector-effect'],
  ['shapeRendering', 'shape-rendering'],
  ['paintOrder', 'paint-order'],
  ['floodColor', 'flood-color'],
  ['floodOpacity', 'flood-opacity'],
  ['colorInterpolationFilters', 'color-interpolation-filters'],
  ['xlinkHref', 'xlink:href'],
]);

/** Map normalized lowercase boolean attr names to camelCase DOM property names where needed. */
export const BOOL_DOM_PROPS = new Map([
  ['readonly', 'readOnly'],
  ['autofocus', 'autofocus'],
  ['novalidate', 'noValidate'],
]);

export const URL_ATTRS = new Set([
  'href',
  'src',
  'action',
  'formaction',
  'xlink:href',
  'poster',
  'codebase',
  'ping',
  'srcset',
]);

export const FORBIDDEN_PROPS = new Set([
  'dangerouslySetInnerHTML',
  'innerHTML',
  'outerHTML',
  'srcdoc',
  'key',
  'ref',
  'children',
]);

export const FORBIDDEN_PROPS_LOWER = new Set([
  'dangerouslysetinnerhtml',
  'innerhtml',
  'outerhtml',
  'srcdoc',
  '__proto__',
  'constructor',
  'prototype',
]);

export const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,/i;
export const VALID_CSS_PROP_RE = /^(?:--[a-zA-Z0-9_-]+|[a-z-]+)$/;
export const UNSAFE_CSS_PROPS = new Set(['behavior', '-moz-binding']);
export const UNSAFE_CSS_VALUE_RE =
  /[;{}\r\n\0\\]|\/\*|(?:url|expression|image-set|-webkit-image-set|image|src)\s*\(|@import|(?:javascript|behavior|-moz-binding)\s*:/i;
export const IMPORTANT_RE = /\s*!\s*important\s*$/i;

export const UNITLESS_CSS_PROPS = new Set([
  'animationIterationCount', 'aspectRatio', 'borderImageOutset', 'borderImageSlice',
  'borderImageWidth', 'boxFlex', 'boxFlexGroup', 'boxOrdinalGroup', 'columnCount',
  'columns', 'flex', 'flexGrow', 'flexPositive', 'flexShrink', 'flexNegative',
  'flexOrder', 'fontWeight', 'gridArea', 'gridColumn', 'gridColumnEnd',
  'gridColumnStart', 'gridRow', 'gridRowEnd', 'gridRowStart', 'lineClamp',
  'lineHeight', 'opacity', 'order', 'orphans', 'scale', 'tabSize', 'widows',
  'zIndex', 'zoom', 'fillOpacity', 'floodOpacity', 'stopOpacity', 'strokeDasharray',
  'strokeDashoffset', 'strokeMiterlimit', 'strokeOpacity', 'strokeWidth',
]);

const UNITLESS_CSS_PROPS_KEBAB = new Set(
  Array.from(UNITLESS_CSS_PROPS, (p) => p.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())),
);

export const VALID_TAG_RE = /^[a-zA-Z][a-zA-Z0-9:-]*$/;
export const VALID_ATTR_RE = /^[a-zA-Z_:][a-zA-Z0-9_.:-]*$/;

// ---------------------------------------------------------------------------
// Security & Serialization Helpers
// ---------------------------------------------------------------------------

/**
 * Check whether a prop name is forbidden (blocks `innerHTML`/`outerHTML`/`dangerouslySetInnerHTML`/`srcdoc`
 * case-insensitively and internal VNode props `key`/`ref`/`children`).
 * @param {string} name
 * @returns {boolean}
 */
export function isForbiddenProp(name) {
  return FORBIDDEN_PROPS.has(name) || FORBIDDEN_PROPS_LOWER.has(name.toLowerCase());
}

/**
 * Safely coerce an arbitrary attribute value to string once, failing closed on hostile objects.
 * @param {unknown} value
 * @returns {string | null}
 */
export function coerceAttrString(value) {
  if (typeof value === 'string') return value;
  try {
    return String(value);
  } catch {
    return null;
  }
}

/**
 * Reject dangerous URL schemes (`javascript:`, `vbscript:`, and all `data:` URLs except
 * an explicit safe raster image allowlist) even for non-string values or obfuscated whitespace/control chars.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isUnsafeUrl(value) {
  if (value === null || value === undefined) return false;
  const str = coerceAttrString(value);
  if (str === null) return true;
  const normalized = str.replace(/[\u0000-\u0020\u007F]+/g, '').toLowerCase();
  if (normalized.startsWith('javascript:') || normalized.startsWith('vbscript:')) {
    return true;
  }
  if (normalized.startsWith('data:')) {
    return !SAFE_DATA_IMAGE_RE.test(normalized);
  }
  return false;
}

/**
 * Validate every candidate URL in an HTML `srcset` attribute string.
 * @param {string} str
 * @returns {boolean}
 */
export function isUnsafeSrcset(str) {
  let i = 0;
  const len = str.length;
  while (i < len) {
    while (i < len && (str[i] === ',' || /[\t\n\f\r ]/.test(str[i]))) i++;
    if (i >= len) break;

    const urlStart = i;
    while (i < len && !/[\t\n\f\r ]/.test(str[i])) i++;
    let url = str.slice(urlStart, i);

    if (url.endsWith(',')) {
      url = url.replace(/,+$/, '');
    } else {
      let inParens = false;
      while (i < len) {
        const ch = str[i];
        if (ch === '(') inParens = true;
        else if (ch === ')') inParens = false;
        else if (ch === ',' && !inParens) {
          i++;
          break;
        }
        i++;
      }
    }

    if (url && isUnsafeUrl(url)) {
      return true;
    }
    if (url.includes(',')) {
      const normalized = url.replace(/[\u0000-\u0020\u007F]+/g, '').toLowerCase();
      if (!SAFE_DATA_IMAGE_RE.test(normalized)) {
        const parts = url.split(',');
        for (let j = 0; j < parts.length; j++) {
          if (parts[j] && isUnsafeUrl(parts[j])) return true;
        }
      }
    }
  }
  return false;
}

/**
 * Determine whether `(tagLower, attrLower)` is a URL-bearing attribute.
 * @param {string} tagLower
 * @param {string} attrLower
 * @returns {boolean}
 */
export function isUrlAttr(tagLower, attrLower) {
  return URL_ATTRS.has(attrLower) || (attrLower === 'data' && tagLower === 'object');
}

/**
 * Check whether a pre-coerced attribute string is unsafe for the given URL attribute.
 * @param {string} _tagLower
 * @param {string} attrLower
 * @param {string} strVal
 * @returns {boolean}
 */
export function isUnsafeUrlAttrValue(_tagLower, attrLower, strVal) {
  if (attrLower === 'srcset') {
    return isUnsafeSrcset(strVal);
  }
  if (attrLower === 'ping') {
    if (isUnsafeUrl(strVal)) return true;
    const tokens = strVal.trim().split(/[\t\n\f\r ]+/);
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i] && isUnsafeUrl(tokens[i])) return true;
    }
    return false;
  }
  return isUnsafeUrl(strVal);
}

/**
 * HTML-escape text content for safe SSR serialization.
 * @param {string} str
 * @returns {string}
 */
export function escapeHtml(str) {
  let out = '';
  let last = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    let rep;
    if (ch === 38) rep = '&amp;';       // &
    else if (ch === 60) rep = '&lt;';   // <
    else if (ch === 62) rep = '&gt;';   // >
    else if (ch === 34) rep = '&quot;'; // "
    else if (ch === 39) rep = '&#39;';  // '
    else continue;
    if (i > last) out += str.slice(last, i);
    out += rep;
    last = i + 1;
  }
  if (last === 0) return str;
  if (last < str.length) out += str.slice(last);
  return out;
}

/**
 * Escape HTML attribute values (same full 5-char entity set).
 * @param {string} str
 * @returns {string}
 */
export function escapeAttr(str) {
  return escapeHtml(str);
}

/**
 * Convert camelCase CSS property name to kebab-case (preserving `--custom-props`).
 * @param {string} name
 * @returns {string}
 */
export function toCssPropName(name) {
  if (name.startsWith('--')) return name;
  return name.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
}

/**
 * Format a CSS property value (adding `px` to non-zero numbers for dimensional properties).
 * @param {string} prop
 * @param {unknown} val
 * @returns {string}
 */
export function formatCssValue(prop, val) {
  if (val === null || val === undefined || val === false) return '';
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return '';
    if (val === 0 || prop.startsWith('--') || UNITLESS_CSS_PROPS_KEBAB.has(toCssPropName(prop))) {
      return String(val);
    }
    return `${val}px`;
  }
  const str = coerceAttrString(val);
  return str === null ? '' : str;
}

/**
 * Normalize an attribute name using standard aliases while preserving SVG case-sensitivity.
 * @param {string} name
 * @returns {string}
 */
export function normalizeAttrName(name) {
  return ATTR_ALIASES.get(name) ?? name;
}

/**
 * Determine if a prop name represents an event listener (`onClick`, `onclick`, etc.).
 * @param {string} name
 * @returns {boolean}
 */
export function isEventProp(name) {
  return name.length > 2 && (name[0] === 'o' || name[0] === 'O') && (name[1] === 'n' || name[1] === 'N');
}

/**
 * Extract DOM event name and capture flag from an `on*` prop name.
 * @param {string} propName
 * @returns {{ eventName: string, capture: boolean }}
 */
export function parseEventProp(propName) {
  let raw = propName.slice(2);
  let capture = false;
  const rawLower = raw.toLowerCase();
  if (
    raw.length > 7 &&
    raw.endsWith('Capture') &&
    rawLower !== 'gotpointercapture' &&
    rawLower !== 'lostpointercapture'
  ) {
    capture = true;
    raw = raw.slice(0, -7);
  }
  let eventName = raw.toLowerCase();
  if (eventName === 'doubleclick') eventName = 'dblclick';
  return { eventName, capture };
}

// ---------------------------------------------------------------------------
// DOM Attribute, Style, Ref, Event & Stylesheet Helpers
// ---------------------------------------------------------------------------

/**
 * Set a DOM attribute, using `setAttributeNS` with XLink namespace for `xlink:href`.
 * @param {any} el
 * @param {string} attrName
 * @param {string} value
 */
export function setDomAttr(el, attrName, value) {
  if (attrName.toLowerCase() === 'xlink:href' && typeof el.setAttributeNS === 'function') {
    el.setAttributeNS(XLINK_NS, 'xlink:href', value);
  } else {
    el.setAttribute(attrName, value);
  }
}

/**
 * Remove a DOM attribute (including XLink namespaced attribute for `xlink:href`).
 * @param {any} el
 * @param {string} attrName
 */
export function removeDomAttr(el, attrName) {
  if (attrName.toLowerCase() === 'xlink:href' && typeof el.removeAttributeNS === 'function') {
    el.removeAttributeNS(XLINK_NS, 'href');
  }
  el.removeAttribute(attrName);
}

/**
 * Determine whether a DOM container element renders its direct children in the SVG namespace.
 * `<foreignObject>` itself lives in `SVG_NS` but switches its descendants back to HTML.
 * @param {any} el
 * @returns {boolean}
 */
export function isSvgContainer(el) {
  if (!el || typeof el !== 'object') return false;
  return (
    String(el.namespaceURI || '') === SVG_NS &&
    String(el.localName || el.tagName || '').toLowerCase() !== 'foreignobject'
  );
}

/**
 * Create a DOM element in the right namespace (HTML or SVG).
 * @param {any} doc
 * @param {string} tag
 * @param {boolean} isSvg
 */
export function createDomElement(doc, tag, isSvg) {
  if (isSvg && typeof doc.createElementNS === 'function') {
    return doc.createElementNS(SVG_NS, tag);
  }
  return doc.createElement(tag);
}

/**
 * Resolve a `<Portal target={...}>` target into a DOM container element (or null).
 * Defaults to `doc.body` when `target` is omitted/`undefined`.
 * @param {any} target
 * @param {any} doc
 * @returns {any}
 */
export function resolvePortalTarget(target, doc) {
  if (target === null) return null;
  if (typeof target === 'string') {
    if (doc && typeof doc.querySelector === 'function') {
      return doc.querySelector(target);
    }
    return null;
  }
  if (target && typeof target === 'object' && typeof target.insertBefore === 'function') {
    return target;
  }
  return doc ? doc.body || null : null;
}

/**
 * Attach or clear a DOM ref (object `{ current }` or callback function).
 * Returns any cleanup function produced by a callback ref when attaching.
 * @param {any} ref
 * @param {any} value
 * @returns {(() => void) | undefined}
 */
export function applyRef(ref, value) {
  if (!ref) return undefined;
  if (typeof ref === 'function') {
    const res = ref(value);
    return typeof res === 'function' ? res : undefined;
  }
  if (typeof ref === 'object' && 'current' in ref) {
    ref.current = value;
  }
  return undefined;
}

/**
 * Detach a previously applied ref: invokes its per-instance cleanup function if one was
 * returned on attach (React 19 / Preact ref cleanup semantics), otherwise calls `applyRef(ref, null)`.
 * @param {any} ref
 * @param {(() => void) | null | undefined} cleanup
 */
export function detachRef(ref, cleanup) {
  if (typeof cleanup === 'function') {
    cleanup();
  } else if (ref) {
    applyRef(ref, null);
  }
}

/**
 * Apply or update a single DOM event listener using a stable proxy wrapper
 * batched via `batch()` so multiple updates in one handler coalesce into one render.
 * @param {any} el
 * @param {string} propName
 * @param {unknown} nextHandler
 */
export function setEventProp(el, propName, nextHandler) {
  const { eventName, capture } = parseEventProp(propName);
  const key = capture ? `${eventName}:capture` : eventName;
  /** @type {Map<string, { fn: Function, proxy: Function, eventName: string, capture: boolean }>} */
  let map = el._rcEvents;

  if (typeof nextHandler !== 'function') {
    if (map && map.has(key)) {
      const entry = map.get(key);
      if (entry) {
        el.removeEventListener(entry.eventName, entry.proxy, entry.capture);
        map.delete(key);
      }
    }
    return;
  }

  if (!map) {
    map = new Map();
    el._rcEvents = map;
  }

  const existing = map.get(key);
  if (existing) {
    existing.fn = nextHandler;
    return;
  }

  const entry = {
    fn: nextHandler,
    eventName,
    capture,
    /** @param {any} evt */
    proxy(evt) {
      return batch(() => entry.fn(evt));
    },
  };
  map.set(key, entry);
  el.addEventListener(eventName, entry.proxy, capture);
}

/**
 * Remove all tracked event listeners from a DOM element during unmount.
 * @param {any} el
 */
export function removeAllEventListeners(el) {
  /** @type {Map<string, { fn: Function, proxy: Function, eventName: string, capture: boolean }> | undefined} */
  const map = el._rcEvents;
  if (!map) return;
  for (const entry of map.values()) {
    el.removeEventListener(entry.eventName, entry.proxy, entry.capture);
  }
  map.clear();
}

/**
 * Return `true` if a CSS value contains unbalanced single or double quotes
 * (which could swallow subsequent declarations in serialized inline `style` attributes).
 * Note: backslashes are rejected independently by `UNSAFE_CSS_VALUE_RE`.
 * @param {string} val
 * @returns {boolean}
 */
export function hasUnbalancedCssQuotes(val) {
  let quote = 0; // 0 = none, 34 = ", 39 = '
  for (let i = 0; i < val.length; i++) {
    const ch = val.charCodeAt(i);
    if (quote === 0) {
      if (ch === 34 || ch === 39) {
        quote = ch;
      }
    } else if (ch === quote) {
      quote = 0;
    }
  }
  return quote !== 0;
}

/**
 * Check whether a trimmed CSS property value contains unsafe CSS tokens,
 * unclosed comments (`/*`), or unbalanced quotes (`"` / `'`).
 * @param {string} val
 * @returns {boolean}
 */
function isUnsafeCssValue(val) {
  return UNSAFE_CSS_VALUE_RE.test(val) || hasUnbalancedCssQuotes(val);
}

/**
 * Check whether a trimmed CSS value reduces to empty after stripping `!important`.
 * @param {string} val
 * @returns {boolean}
 */
function isEmptyImportantValue(val) {
  return IMPORTANT_RE.test(val) && val.replace(IMPORTANT_RE, '').trim() === '';
}

/**
 * Parse a CSS style string into a sanitized last-wins `Map<cssProp, value>`.
 * Enforces the exact same validation rules as `serializeStyle()`.
 * @param {string} styleStr
 * @returns {Map<string, string>}
 */
function parseSanitizedStyleString(styleStr) {
  /** @type {Map<string, string>} */
  const map = new Map();
  const parts = styleStr.split(';');
  for (let i = 0; i < parts.length; i++) {
    const decl = parts[i].trim();
    if (!decl) continue;
    const colonIdx = decl.indexOf(':');
    if (colonIdx <= 0) continue;
    const prop = decl.slice(0, colonIdx).trim();
    const val = decl.slice(colonIdx + 1).trim();
    if (
      !VALID_CSS_PROP_RE.test(prop) ||
      UNSAFE_CSS_PROPS.has(prop) ||
      !val ||
      isUnsafeCssValue(val) ||
      isEmptyImportantValue(val)
    ) {
      continue;
    }
    map.set(prop, val);
  }
  return map;
}

/**
 * Extract normalized CSS property names from a raw inline `style` string into `outSet`,
 * preserving shorthand names and case-sensitive `--custom-props` while lowercasing standard properties.
 * @param {string} cssText
 * @param {Set<string>} outSet
 */
function collectStylePropNamesFromString(cssText, outSet) {
  const parts = cssText.split(';');
  for (let i = 0; i < parts.length; i++) {
    const decl = parts[i];
    const colonIdx = decl.indexOf(':');
    if (colonIdx <= 0) continue;
    const rawProp = decl.slice(0, colonIdx).trim();
    if (!rawProp) continue;
    outSet.add(rawProp.startsWith('--') ? rawProp : rawProp.toLowerCase());
  }
}

/**
 * Collect existing CSS property names from an element's `style` attribute when present
 * (preserving shorthands such as `margin` so matching SSR shorthands are never thrashed),
 * falling back to CSSOM enumeration when no `style` attribute string is present.
 * @param {any} el
 * @returns {Set<string>}
 */
function collectExistingStylePropNames(el) {
  /** @type {Set<string>} */
  const names = new Set();
  const attr = typeof el.getAttribute === 'function' ? el.getAttribute('style') : null;
  if (typeof attr === 'string' && attr.length > 0) {
    collectStylePropNamesFromString(attr, names);
    return names;
  }
  const styleDecl = el.style;
  if (styleDecl && typeof styleDecl.length === 'number' && styleDecl.length > 0) {
    for (let i = 0; i < styleDecl.length; i++) {
      const name = typeof styleDecl.item === 'function' ? styleDecl.item(i) : styleDecl[i];
      if (typeof name === 'string' && name) {
        names.add(name.startsWith('--') ? name : name.toLowerCase());
      }
    }
  }
  return names;
}

/**
 * Check whether a DOM element currently has a `style` attribute.
 * @param {any} el
 * @returns {boolean}
 */
function hasStyleAttribute(el) {
  if (typeof el.hasAttribute === 'function') {
    return el.hasAttribute('style');
  }
  if (typeof el.getAttribute === 'function') {
    return el.getAttribute('style') !== null;
  }
  return false;
}

/**
 * Serialize a `style` prop (string or object) into a safe CSS string,
 * rejecting invalid property names and CSS injection sequences (`;`, `{`, `}`, newlines, `/*`, unbalanced quotes, `url(`, etc.).
 * @param {unknown} style
 * @returns {string}
 */
export function serializeStyle(style) {
  if (typeof style === 'string') {
    const parts = style.split(';');
    let css = '';
    for (let i = 0; i < parts.length; i++) {
      const decl = parts[i].trim();
      if (!decl) continue;
      const colonIdx = decl.indexOf(':');
      if (colonIdx <= 0) continue;
      const prop = decl.slice(0, colonIdx).trim();
      const val = decl.slice(colonIdx + 1).trim();
      if (
        !VALID_CSS_PROP_RE.test(prop) ||
        UNSAFE_CSS_PROPS.has(prop) ||
        !val ||
        isUnsafeCssValue(val) ||
        isEmptyImportantValue(val)
      ) {
        continue;
      }
      if (css.length > 0) css += ';';
      css += `${prop}:${val}`;
    }
    return css;
  }
  if (!style || typeof style !== 'object') return '';
  const keys = Object.keys(style);
  let css = '';
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const val = /** @type {Record<string, any>} */ (style)[key];
    const formatted = formatCssValue(key, val).trim();
    if (!formatted) continue;
    const cssProp = toCssPropName(key);
    if (
      !VALID_CSS_PROP_RE.test(cssProp) ||
      UNSAFE_CSS_PROPS.has(cssProp) ||
      isUnsafeCssValue(formatted) ||
      isEmptyImportantValue(formatted)
    ) {
      continue;
    }
    if (css.length > 0) css += ';';
    css += `${cssProp}:${formatted}`;
  }
  return css;
}

/**
 * Apply or remove a single sanitized CSS property on a CSSStyleDeclaration via CSSOM,
 * skipping redundant writes when the current value and priority already match.
 * @param {any} styleDecl
 * @param {string} cssName
 * @param {string} formatted
 * @param {boolean} [alwaysRemove=false]
 */
function applyCssProperty(styleDecl, cssName, formatted, alwaysRemove = false) {
  const trimmed = formatted.trim();
  const isUnsafe = trimmed !== '' && isUnsafeCssValue(trimmed);
  const canRead = typeof styleDecl.getPropertyValue === 'function';
  const curVal = canRead ? styleDecl.getPropertyValue(cssName) : null;
  const curPrio =
    canRead && typeof styleDecl.getPropertyPriority === 'function'
      ? styleDecl.getPropertyPriority(cssName)
      : '';

  if (trimmed === '' || isUnsafe) {
    if (alwaysRemove || !canRead || curVal !== '') {
      styleDecl.removeProperty(cssName);
    }
    return;
  }

  if (IMPORTANT_RE.test(trimmed)) {
    const cleanVal = trimmed.replace(IMPORTANT_RE, '').trim();
    if (cleanVal === '') {
      if (alwaysRemove || !canRead || curVal !== '') {
        styleDecl.removeProperty(cssName);
      }
      return;
    }
    if (!canRead || curVal !== cleanVal || curPrio !== 'important') {
      styleDecl.setProperty(cssName, cleanVal, 'important');
    }
    return;
  }

  if (!canRead || curVal !== trimmed || curPrio !== '') {
    styleDecl.setProperty(cssName, trimmed);
  }
}

/**
 * Patch the `style` attribute/object on a DOM element using CSP-safe CSSOM (`el.style.setProperty`)
 * whenever CSSOM is available, enforcing the same CSS property/value sanitization as SSR `serializeStyle()`.
 * @param {any} el
 * @param {unknown} prevStyle
 * @param {unknown} nextStyle
 */
export function patchStyle(el, prevStyle, nextStyle) {
  if (nextStyle === prevStyle) return;

  if (nextStyle == null || nextStyle === false || nextStyle === '') {
    el.removeAttribute('style');
    return;
  }

  const alwaysRemove = prevStyle !== undefined;

  if (typeof nextStyle === 'string') {
    if (el.style && typeof el.style.setProperty === 'function') {
      const nextMap = parseSanitizedStyleString(nextStyle);
      if (nextMap.size === 0) {
        el.removeAttribute('style');
        if (typeof el.style.length === 'number' && el.style.length > 0) {
          const remaining = collectExistingStylePropNames(el);
          for (const prop of remaining) {
            el.style.removeProperty(prop);
          }
        }
        return;
      }

      const staleCandidates = collectExistingStylePropNames(el);
      if (typeof prevStyle === 'string') {
        collectStylePropNamesFromString(prevStyle, staleCandidates);
      } else if (prevStyle && typeof prevStyle === 'object') {
        const prevKeys = Object.keys(prevStyle);
        for (let i = 0; i < prevKeys.length; i++) {
          const cssName = toCssPropName(prevKeys[i]);
          if (cssName) staleCandidates.add(cssName);
        }
      }
      for (const prop of staleCandidates) {
        if (!nextMap.has(prop)) {
          el.style.removeProperty(prop);
        }
      }
      for (const [prop, val] of nextMap) {
        applyCssProperty(el.style, prop, val, alwaysRemove);
      }
      return;
    }

    const sanitized = serializeStyle(nextStyle);
    if (sanitized) {
      el.setAttribute('style', sanitized);
    } else {
      el.removeAttribute('style');
    }
    return;
  }

  if (typeof nextStyle === 'object') {
    if (typeof prevStyle === 'string') {
      el.removeAttribute('style');
    } else if (prevStyle && typeof prevStyle === 'object') {
      const prevKeys = Object.keys(prevStyle);
      for (let i = 0; i < prevKeys.length; i++) {
        const key = prevKeys[i];
        if (!Object.prototype.hasOwnProperty.call(nextStyle, key)) {
          const cssName = toCssPropName(key);
          if (el.style && typeof el.style.removeProperty === 'function') {
            el.style.removeProperty(cssName);
          } else if (el.style) {
            el.style[key] = '';
          }
        }
      }
    }

    const nextKeys = Object.keys(nextStyle);
    for (let i = 0; i < nextKeys.length; i++) {
      const key = nextKeys[i];
      const val = /** @type {Record<string, any>} */ (nextStyle)[key];
      const prevVal =
        prevStyle && typeof prevStyle === 'object' && Object.prototype.hasOwnProperty.call(prevStyle, key)
          ? /** @type {Record<string, any>} */ (prevStyle)[key]
          : undefined;
      if (val === prevVal) continue;
      const cssName = toCssPropName(key);
      if (!VALID_CSS_PROP_RE.test(cssName) || UNSAFE_CSS_PROPS.has(cssName)) continue;
      const formatted = formatCssValue(key, val);
      if (el.style && typeof el.style.setProperty === 'function') {
        applyCssProperty(el.style, cssName, formatted, alwaysRemove);
      } else if (el.style) {
        const trimmed = formatted.trim();
        const isUnsafe = trimmed !== '' && isUnsafeCssValue(trimmed);
        const nextCssVal = isUnsafe ? '' : trimmed;
        if (el.style[key] !== nextCssVal) {
          el.style[key] = nextCssVal;
        }
      }
    }
  }
}

const HYDRATED_STYLE_PLAN = Symbol('nulweld.hydratedStylePlan');

/**
 * @typedef {{
 *   [HYDRATED_STYLE_PLAN]: true,
 *   clear: boolean,
 *   props: Map<string, string> | null,
 *   fallbackCss: string,
 *   fallbackObj: Array<[string, string]> | null,
 * }} HydratedStylePlan
 */

/**
 * Pre-extract and snapshot a sanitized hydration style plan during `hydrateNode()`
 * so throwing getters/Proxies are caught by enclosing `<ErrorBoundary>` with full rollback
 * and mutable style objects are snapshotted at render time.
 * @param {unknown} styleVal
 * @returns {HydratedStylePlan}
 */
export function prepareHydratedStyle(styleVal) {
  if (styleVal === undefined || styleVal === null || styleVal === false || styleVal === '') {
    return {
      [HYDRATED_STYLE_PLAN]: true,
      clear: true,
      props: null,
      fallbackCss: '',
      fallbackObj: null,
    };
  }

  if (typeof styleVal === 'string') {
    const props = parseSanitizedStyleString(styleVal);
    if (props.size === 0) {
      return {
        [HYDRATED_STYLE_PLAN]: true,
        clear: true,
        props: null,
        fallbackCss: '',
        fallbackObj: null,
      };
    }
    let fallbackCss = '';
    for (const [prop, val] of props) {
      if (fallbackCss.length > 0) fallbackCss += ';';
      fallbackCss += `${prop}:${val}`;
    }
    return {
      [HYDRATED_STYLE_PLAN]: true,
      clear: false,
      props,
      fallbackCss,
      fallbackObj: null,
    };
  }

  if (typeof styleVal === 'object') {
    const keys = Object.keys(styleVal);
    /** @type {Map<string, string>} */
    const props = new Map();
    /** @type {Map<string, [string, string]>} */
    const fallbackMap = new Map();
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const val = /** @type {Record<string, any>} */ (styleVal)[key];
      const cssProp = toCssPropName(key);
      if (!VALID_CSS_PROP_RE.test(cssProp) || UNSAFE_CSS_PROPS.has(cssProp)) continue;
      const formatted = formatCssValue(key, val).trim();
      if (!formatted || isUnsafeCssValue(formatted) || isEmptyImportantValue(formatted)) {
        props.delete(cssProp);
        fallbackMap.delete(cssProp);
        continue;
      }
      props.set(cssProp, formatted);
      fallbackMap.set(cssProp, [key, formatted]);
    }
    if (props.size === 0) {
      return {
        [HYDRATED_STYLE_PLAN]: true,
        clear: true,
        props: null,
        fallbackCss: '',
        fallbackObj: null,
      };
    }
    return {
      [HYDRATED_STYLE_PLAN]: true,
      clear: false,
      props,
      fallbackCss: '',
      fallbackObj: Array.from(fallbackMap.values()),
    };
  }

  return {
    [HYDRATED_STYLE_PLAN]: true,
    clear: true,
    props: null,
    fallbackCss: '',
    fallbackObj: null,
  };
}

/**
 * Sync a hydrated element's `style` prop (or pre-extracted `HydratedStylePlan`) onto an existing SSR
 * DOM element using CSP-safe CSSOM (`el.style.setProperty`), pruning stale/omitted SSR properties
 * while performing ZERO writes when non-CSP SSR styles already match and restoring inline styles
 * blocked by strict CSP (`style-src-attr 'none'`).
 * @param {any} el
 * @param {unknown} styleValOrPlan
 */
export function syncHydratedStyle(el, styleValOrPlan) {
  const plan =
    styleValOrPlan && typeof styleValOrPlan === 'object' && HYDRATED_STYLE_PLAN in styleValOrPlan
      ? /** @type {HydratedStylePlan} */ (styleValOrPlan)
      : prepareHydratedStyle(styleValOrPlan);

  const hasCssom = Boolean(el.style && typeof el.style.setProperty === 'function');

  if (plan.clear || !plan.props || plan.props.size === 0) {
    if (hasStyleAttribute(el)) {
      el.removeAttribute('style');
    } else if (hasCssom && typeof el.style.length === 'number' && el.style.length > 0) {
      const existing = collectExistingStylePropNames(el);
      for (const prop of existing) {
        el.style.removeProperty(prop);
      }
    }
    return;
  }

  if (hasCssom) {
    const desiredProps = plan.props;
    const existingProps = collectExistingStylePropNames(el);
    for (const prop of existingProps) {
      if (!desiredProps.has(prop)) {
        el.style.removeProperty(prop);
      }
    }
    for (const [prop, val] of desiredProps) {
      applyCssProperty(el.style, prop, val, false);
    }
    return;
  }

  if (plan.fallbackObj) {
    if (hasStyleAttribute(el)) {
      const existingProps = collectExistingStylePropNames(el);
      let hasStale = false;
      for (const prop of existingProps) {
        if (!plan.props.has(prop)) {
          hasStale = true;
          break;
        }
      }
      if (hasStale) {
        el.removeAttribute('style');
      }
    }
    if (el.style) {
      for (let i = 0; i < plan.fallbackObj.length; i++) {
        const [key, val] = plan.fallbackObj[i];
        if (el.style[key] !== val) {
          el.style[key] = val;
        }
      }
    }
    return;
  }

  if (typeof el.getAttribute === 'function' && el.getAttribute('style') === plan.fallbackCss) {
    return;
  }
  if (plan.fallbackCss) {
    el.setAttribute('style', plan.fallbackCss);
  } else if (hasStyleAttribute(el)) {
    el.removeAttribute('style');
  }
}

/**
 * Set or remove a single non-event, non-style DOM prop/attribute safely.
 * @param {any} el
 * @param {string} tagLower
 * @param {string} rawName
 * @param {unknown} nextVal
 * @param {unknown} prevVal
 */
export function setSingleProp(el, tagLower, rawName, nextVal, prevVal) {
  if (isForbiddenProp(rawName)) return;

  if (isEventProp(rawName)) {
    setEventProp(el, rawName, nextVal);
    return;
  }

  if (rawName.toLowerCase() === 'style') {
    patchStyle(el, prevVal, nextVal);
    return;
  }

  const attrName = normalizeAttrName(rawName);
  const attrLower = attrName.toLowerCase();

  // Security: block dangerous URL schemes on URL attributes (coerce once to prevent TOCTOU)
  if (isUrlAttr(tagLower, attrLower)) {
    if (nextVal == null || nextVal === false) {
      removeDomAttr(el, attrName);
      return;
    }
    const strVal = coerceAttrString(nextVal);
    if (strVal === null || isUnsafeUrlAttrValue(tagLower, attrLower, strVal)) {
      removeDomAttr(el, attrName);
      return;
    }
    setDomAttr(el, attrName, strVal);
    return;
  }

  // Class handling (works on both HTML & SVG elements)
  if (attrName === 'class') {
    if (nextVal == null || nextVal === false || nextVal === '') {
      el.removeAttribute('class');
    } else {
      el.setAttribute('class', String(nextVal));
    }
    return;
  }

  // Form element `value` syncing (preserve uncontrolled state when value is explicitly omitted/undefined)
  if (attrLower === 'value' && (tagLower === 'input' || tagLower === 'textarea' || tagLower === 'select' || tagLower === 'option')) {
    if (nextVal === undefined) {
      if (prevVal !== undefined) {
        el.removeAttribute('value');
      }
      return;
    }
    if (tagLower === 'select' && Array.isArray(nextVal)) {
      // Multi-select array values are synced against child <option> elements in `syncSelectValue()`
      return;
    }
    const strVal = nextVal == null ? '' : String(nextVal);
    if (tagLower === 'option') {
      el.value = strVal;
      el.setAttribute('value', strVal);
    } else {
      if (el.value !== strVal) {
        el.value = strVal;
      }
      if (nextVal == null) {
        el.removeAttribute('value');
      }
    }
    return;
  }

  // Boolean attributes (`disabled`, `checked`, `open`, `selected`, `readonly`, `required`, etc.)
  if (BOOLEAN_ATTRS.has(attrLower)) {
    if (nextVal === undefined && prevVal === undefined) {
      return;
    }
    const boolVal = Boolean(nextVal);
    const domProp = BOOL_DOM_PROPS.get(attrLower) ?? attrLower;
    if (domProp in el || attrLower === 'checked' || attrLower === 'disabled' || attrLower === 'selected' || attrLower === 'open' || attrLower === 'readonly' || attrLower === 'required') {
      el[domProp] = boolVal;
    }
    if (boolVal) {
      el.setAttribute(attrName, '');
    } else {
      el.removeAttribute(attrName);
    }
    return;
  }

  // Enumerated boolean attributes (`aria-*`, `draggable`, `spellcheck`, `contenteditable`)
  if (isEnumeratedBoolAttr(attrLower)) {
    if (nextVal === null || nextVal === undefined) {
      el.removeAttribute(attrName);
    } else if (typeof nextVal === 'boolean') {
      el.setAttribute(attrName, nextVal ? 'true' : 'false');
    } else {
      el.setAttribute(attrName, String(nextVal));
    }
    return;
  }

  // Standard HTML / SVG / data-* attributes
  if (nextVal === null || nextVal === undefined || nextVal === false) {
    el.removeAttribute(attrName);
  } else if (nextVal === true) {
    el.setAttribute(attrName, '');
  } else {
    el.setAttribute(attrName, String(nextVal));
  }
}

/**
 * Diff and apply props between `prevProps` and `nextProps` on a DOM element.
 * @param {any} el
 * @param {string} tagLower
 * @param {Record<string, any>} prevProps
 * @param {Record<string, any>} nextProps
 */
export function patchProps(el, tagLower, prevProps, nextProps) {
  const hasOwn = Object.prototype.hasOwnProperty;
  let hasNextStyle = false;
  for (const key in nextProps) {
    if (!hasOwn.call(nextProps, key)) continue;
    if (key.toLowerCase() === 'style') {
      hasNextStyle = true;
      break;
    }
  }
  /** @type {unknown} */
  let prevStyleVal = undefined;
  let hasPrevStyle = false;

  for (const key in prevProps) {
    if (!hasOwn.call(prevProps, key)) continue;
    if (isForbiddenProp(key)) continue;
    const isStyle = key.toLowerCase() === 'style';
    if (isStyle) {
      prevStyleVal = prevProps[key];
      hasPrevStyle = true;
    }
    if (!hasOwn.call(nextProps, key)) {
      if (key === 'class' && hasOwn.call(nextProps, 'className')) continue;
      if (key === 'className' && hasOwn.call(nextProps, 'class')) continue;
      if (isStyle && hasNextStyle) continue;
      setSingleProp(el, tagLower, key, undefined, prevProps[key]);
    }
  }
  /** @type {Array<[string, unknown, unknown]> | null} */
  let deferredInputProps = null;
  for (const key in nextProps) {
    if (!hasOwn.call(nextProps, key)) continue;
    if (isForbiddenProp(key)) continue;
    const nextVal = nextProps[key];
    const keyLower = key.toLowerCase();
    const prevVal = keyLower === 'style'
      ? (hasOwn.call(prevProps, key) ? prevProps[key] : (hasPrevStyle ? prevStyleVal : undefined))
      : (hasOwn.call(prevProps, key) ? prevProps[key] : undefined);
    const isControlledSync =
      (key === 'value' && nextVal !== undefined && (tagLower === 'input' || tagLower === 'textarea' || tagLower === 'select')) ||
      (key === 'checked' && nextVal !== undefined);
    if (nextVal !== prevVal || isControlledSync) {
      // Apply `<input>` `value`/`checked` after `type`/`min`/`max`/`step` so range/number inputs never clamp prematurely
      if (tagLower === 'input' && (keyLower === 'value' || keyLower === 'checked')) {
        if (!deferredInputProps) deferredInputProps = [];
        deferredInputProps.push([key, nextVal, prevVal]);
        continue;
      }
      setSingleProp(el, tagLower, key, nextVal, prevVal);
    }
  }
  if (deferredInputProps) {
    for (let i = 0; i < deferredInputProps.length; i++) {
      const [key, nextVal, prevVal] = deferredInputProps[i];
      setSingleProp(el, tagLower, key, nextVal, prevVal);
    }
  }
}

/**
 * Sync `<select>` value (single or `<select multiple value={[...]}>`) after its `<option>`
 * children are mounted or updated.
 * @param {any} el
 * @param {Record<string, any>} props
 */
export function syncSelectValue(el, props) {
  if (!('value' in props) || props.value === undefined) return;
  const val = props.value;
  if (Array.isArray(val)) {
    const selectedSet = new Set(val.map((v) => String(v)));
    const options = typeof el.querySelectorAll === 'function' ? el.querySelectorAll('option') : [];
    for (let i = 0; i < options.length; i++) {
      const opt = options[i];
      const hasAttr = typeof opt.hasAttribute === 'function' && opt.hasAttribute('value');
      const optVal = hasAttr ? opt.getAttribute('value') : (opt.textContent ?? opt.value ?? '');
      opt.selected = selectedSet.has(String(optVal));
    }
    return;
  }
  const strVal = val == null ? '' : String(val);
  if (el.value !== strVal) {
    el.value = strVal;
  }
}

/**
 * Reference-counted stylesheet links adopted per Document so multiple apps, plugins,
 * and `@Component({ styles })` classes share stylesheets idempotently and clean up safely.
 * @type {WeakMap<any, Map<string, { link: any, count: number, created: boolean }>>}
 */
const ADOPTED_STYLES = new WeakMap();

/**
 * Idempotently adopt a stylesheet URL into `doc.head` via `<link rel="stylesheet">`.
 * Deduped by exact `href`; blocks unsafe URL schemes.
 * @param {any} doc
 * @param {string} href
 * @param {string} ownerName
 * @param {Set<string>} ownerAdoptedHrefs
 */
export function adoptStylesheet(doc, href, ownerName, ownerAdoptedHrefs) {
  if (!doc || !doc.head || typeof href !== 'string' || !href) return;
  if (isUnsafeUrl(href)) return;
  if (ownerAdoptedHrefs.has(href)) return;

  let docMap = ADOPTED_STYLES.get(doc);
  if (!docMap) {
    docMap = new Map();
    ADOPTED_STYLES.set(doc, docMap);
  }

  const existingRecord = docMap.get(href);
  if (existingRecord) {
    existingRecord.count++;
    ownerAdoptedHrefs.add(href);
    return;
  }

  const headChildren = doc.head.childNodes || [];
  let preExistingLink = null;
  for (let i = 0; i < headChildren.length; i++) {
    const child = headChildren[i];
    if (
      child &&
      child.nodeType === 1 &&
      String(child.tagName).toLowerCase() === 'link' &&
      String(child.getAttribute?.('rel') ?? '').toLowerCase() === 'stylesheet' &&
      child.getAttribute?.('href') === href
    ) {
      preExistingLink = child;
      break;
    }
  }

  if (preExistingLink) {
    docMap.set(href, { link: preExistingLink, count: 1, created: false });
    ownerAdoptedHrefs.add(href);
    return;
  }

  const link = doc.createElement('link');
  link.setAttribute('rel', 'stylesheet');
  link.setAttribute('href', href);
  if (ownerName) {
    link.setAttribute('data-resolve-plugin', ownerName);
  }
  doc.head.appendChild(link);
  docMap.set(href, { link, count: 1, created: true });
  ownerAdoptedHrefs.add(href);
}

/**
 * Release all stylesheets adopted by a specific app or component owner on unmount.
 * @param {any} doc
 * @param {Set<string>} ownerAdoptedHrefs
 */
export function releaseStylesheets(doc, ownerAdoptedHrefs) {
  if (!doc || ownerAdoptedHrefs.size === 0) return;
  const docMap = ADOPTED_STYLES.get(doc);
  if (!docMap) {
    ownerAdoptedHrefs.clear();
    return;
  }
  for (const href of ownerAdoptedHrefs) {
    const rec = docMap.get(href);
    if (!rec) continue;
    rec.count--;
    if (rec.count <= 0) {
      if (rec.created && rec.link && rec.link.parentNode) {
        rec.link.parentNode.removeChild(rec.link);
      }
      docMap.delete(href);
    }
  }
  ownerAdoptedHrefs.clear();
}
