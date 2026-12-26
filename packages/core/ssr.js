// @ts-check
/**
 * Pure String Server-Side Rendering (SSR) for `@nulweld/web`
 * (with XSS/CSS injection sanitization, Portal, ErrorBoundary, and deterministic `useId()`).
 * Zero external dependencies. Zero `node:*` imports.
 */

import { isSignal, untrack } from './signals.js';
import { isClassComponent } from './component.js';
import {
  Fragment,
  APP_BRAND,
  PORTAL_TYPE,
  ERROR_BOUNDARY_TYPE,
  VOID_ELEMENTS,
  BOOLEAN_ATTRS,
  VALID_TAG_RE,
  VALID_ATTR_RE,
  VALID_CSS_PROP_RE,
  UNSAFE_CSS_VALUE_RE,
  isForbiddenProp,
  coerceAttrString,
  isUrlAttr,
  isUnsafeUrlAttrValue,
  escapeHtml,
  escapeAttr,
  toCssPropName,
  formatCssValue,
  normalizeAttrName,
  isEventProp,
} from './dom-utils.js';
import { isVNode } from './vnode.js';
import { renderState, createClassComponentInstance } from './hooks.js';

/**
 * Neutralize raw text inside SSR `<style>` / `<script>` tags against closing-tag
 * and HTML comment breakouts without corrupting valid CSS/JS with HTML entities.
 * @param {string} text
 * @param {'style' | 'script'} tagLower
 * @returns {string}
 */
export function neutralizeRawText(text, tagLower) {
  if (!text) return '';
  if (tagLower === 'script') {
    return text.replace(/<!--/g, '<\\!--').replace(/<\/(script)/gi, '<\\/$1');
  }
  return text.replace(/<!--/g, '<\\!--').replace(/<\/(style)/gi, '<\\/$1');
}

/**
 * Serialize a `style` prop (string or object) into a safe CSS string,
 * rejecting invalid property names and CSS injection sequences (`;`, `{`, `}`, newlines, `url(`, etc.).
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
      if (!VALID_CSS_PROP_RE.test(prop) || !val || UNSAFE_CSS_VALUE_RE.test(val)) continue;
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
    if (!VALID_CSS_PROP_RE.test(cssProp) || UNSAFE_CSS_VALUE_RE.test(formatted)) continue;
    if (css.length > 0) css += ';';
    css += `${cssProp}:${formatted}`;
  }
  return css;
}

/**
 * Recursively collect raw unescaped text content for SSR `<style>` / `<script>` children.
 * @param {any} item
 * @param {Map<symbol, any>} context
 * @returns {string}
 */
function ssrCollectRawText(item, context) {
  if (isSignal(item)) {
    item = item.value;
  }
  if (item === null || item === undefined || typeof item === 'boolean') {
    return '';
  }
  if (typeof item === 'string' || typeof item === 'number' || typeof item === 'bigint') {
    return String(item);
  }
  if (Array.isArray(item)) {
    let out = '';
    for (let i = 0; i < item.length; i++) {
      out += ssrCollectRawText(item[i], context);
    }
    return out;
  }
  if (!isVNode(item)) {
    return String(item);
  }
  if (item.type === PORTAL_TYPE) {
    return '';
  }
  if (item.type === Fragment) {
    let out = '';
    for (let i = 0; i < item.children.length; i++) {
      out += ssrCollectRawText(item.children[i], context);
    }
    return out;
  }
  if (typeof item.type === 'function' && /** @type {any} */ (item.type)._contextId) {
    const ctxId = /** @type {any} */ (item.type)._contextId;
    const childContext = new Map(context);
    childContext.set(ctxId, item.props.value);
    let out = '';
    for (let i = 0; i < item.children.length; i++) {
      out += ssrCollectRawText(item.children[i], childContext);
    }
    return out;
  }
  if (typeof item.type === 'function') {
    const prevComp = renderState.currentComponent;
    const prevCtx = renderState.currentContext;
    renderState.currentComponent = null;
    renderState.currentContext = context;
    let rendered;
    try {
      if (isClassComponent(item.type)) {
        rendered = untrack(() => {
          const classInstance = createClassComponentInstance(item.type, item.props, context);
          return classInstance.render();
        });
      } else {
        rendered = untrack(() => item.type(item.props));
      }
    } finally {
      renderState.currentComponent = prevComp;
      renderState.currentContext = prevCtx;
    }
    return ssrCollectRawText(rendered, context);
  }
  return ssrRenderNode(item, context, null);
}

/**
 * Internal recursive SSR serializer.
 * @param {any} item
 * @param {Map<symbol, any>} context
 * @param {string | null} selectValue
 * @returns {string}
 */
export function ssrRenderNode(item, context, selectValue) {
  if (isSignal(item)) {
    item = item.value;
  }
  if (item === null || item === undefined || typeof item === 'boolean') {
    return '';
  }
  if (typeof item === 'string' || typeof item === 'number' || typeof item === 'bigint') {
    return escapeHtml(String(item));
  }
  if (Array.isArray(item)) {
    let out = '';
    for (let i = 0; i < item.length; i++) {
      out += ssrRenderNode(item[i], context, selectValue);
    }
    return out;
  }
  if (item && typeof item === 'object' && item[APP_BRAND] && typeof item._createRootVNode === 'function') {
    return ssrRenderNode(item._createRootVNode(), context, selectValue);
  }
  if (!isVNode(item)) {
    return escapeHtml(String(item));
  }

  // Portal renders nothing in SSR output
  if (item.type === PORTAL_TYPE) {
    return '';
  }

  // ErrorBoundary catches synchronous throws during SSR and renders fallback
  if (item.type === ERROR_BOUNDARY_TYPE) {
    const { fallback, onError } = item.props;
    try {
      let out = '';
      for (let i = 0; i < item.children.length; i++) {
        out += ssrRenderNode(item.children[i], context, selectValue);
      }
      return out;
    } catch (err) {
      if (typeof onError === 'function') {
        untrack(() => onError(err, { phase: 'ssr' }));
      }
      const fbVNode = typeof fallback === 'function' ? fallback(err, () => {}) : fallback;
      return ssrRenderNode(fbVNode, context, selectValue);
    }
  }

  // Fragment
  if (item.type === Fragment) {
    let out = '';
    for (let i = 0; i < item.children.length; i++) {
      out += ssrRenderNode(item.children[i], context, selectValue);
    }
    return out;
  }

  // Context Provider
  if (typeof item.type === 'function' && /** @type {any} */ (item.type)._contextId) {
    const ctxId = /** @type {any} */ (item.type)._contextId;
    const childContext = new Map(context);
    childContext.set(ctxId, item.props.value);
    let out = '';
    for (let i = 0; i < item.children.length; i++) {
      out += ssrRenderNode(item.children[i], childContext, selectValue);
    }
    return out;
  }

  // Functional or Class Component
  if (typeof item.type === 'function') {
    const prevComp = renderState.currentComponent;
    const prevCtx = renderState.currentContext;
    renderState.currentComponent = null;
    renderState.currentContext = context;
    let rendered;
    try {
      if (isClassComponent(item.type)) {
        rendered = untrack(() => {
          const classInstance = createClassComponentInstance(item.type, item.props, context);
          return classInstance.render();
        });
      } else {
        rendered = untrack(() => item.type(item.props));
      }
    } finally {
      renderState.currentComponent = prevComp;
      renderState.currentContext = prevCtx;
    }
    return ssrRenderNode(rendered, context, selectValue);
  }

  // Host Element
  const tag = String(item.type);
  if (!VALID_TAG_RE.test(tag)) {
    throw new Error(`Invalid HTML tag name: "${tag}"`);
  }
  const tagLower = tag.toLowerCase();

  let attrs = '';
  let textareaValue = null;
  let nextSelectValue = selectValue;

  if (tagLower === 'select' && 'value' in item.props && item.props.value != null) {
    nextSelectValue = String(item.props.value);
  }

  let optionHasSelectedProp = false;

  for (const rawKey in item.props) {
    if (isForbiddenProp(rawKey)) continue;
    if (isEventProp(rawKey)) continue;

    const val = item.props[rawKey];
    if (val === null || val === undefined || val === false) continue;

    if (rawKey.toLowerCase() === 'style') {
      const css = serializeStyle(val);
      if (css) {
        attrs += ` style="${escapeAttr(css)}"`;
      }
      continue;
    }

    const attrName = normalizeAttrName(rawKey);
    if (!VALID_ATTR_RE.test(attrName)) continue;

    const attrLower = attrName.toLowerCase();
    if (isEventProp(attrLower)) continue;
    if (isForbiddenProp(attrLower)) continue;

    // Security: block unsafe URL schemes (coerce once to prevent TOCTOU)
    if (isUrlAttr(tagLower, attrLower)) {
      const strVal = coerceAttrString(val);
      if (strVal === null || isUnsafeUrlAttrValue(tagLower, attrLower, strVal)) continue;
      attrs += ` ${attrName}="${escapeAttr(strVal)}"`;
      continue;
    }

    if (tagLower === 'textarea' && attrLower === 'value') {
      textareaValue = String(val);
      continue;
    }

    if (tagLower === 'select' && attrLower === 'value') {
      continue;
    }

    if (attrLower === 'selected') {
      optionHasSelectedProp = true;
    }

    if (BOOLEAN_ATTRS.has(attrLower)) {
      if (val) {
        attrs += ` ${attrLower}`;
      }
      continue;
    }

    if (attrName === 'class' && val === '') continue;

    if (val === true) {
      attrs += ` ${attrName}`;
    } else {
      attrs += ` ${attrName}="${escapeAttr(String(val))}"`;
    }
  }

  if (
    tagLower === 'option' &&
    !optionHasSelectedProp &&
    selectValue !== null &&
    item.props.value != null &&
    String(item.props.value) === selectValue
  ) {
    attrs += ' selected';
  }

  if (VOID_ELEMENTS.has(tagLower)) {
    return `<${tag}${attrs}>`;
  }

  let body = '';
  if (tagLower === 'textarea' && textareaValue !== null && item.children.length === 0) {
    body = escapeHtml(textareaValue);
  } else if (tagLower === 'style' || tagLower === 'script') {
    let rawBody = '';
    for (let i = 0; i < item.children.length; i++) {
      rawBody += ssrCollectRawText(item.children[i], context);
    }
    body = neutralizeRawText(rawBody, tagLower);
  } else {
    for (let i = 0; i < item.children.length; i++) {
      body += ssrRenderNode(item.children[i], context, nextSelectValue);
    }
  }

  return `<${tag}${attrs}>${body}</${tag}>`;
}

/**
 * Pure string Server-Side Rendering (SSR) working in Node without any DOM.
 * Automatically HTML-escapes all text & attribute values, blocks unsafe URLs,
 * and resets deterministic `useId()` counters per render pass.
 * @param {any} vnode
 * @returns {string}
 */
export function renderToString(vnode) {
  const prevSSR = renderState.isSSR;
  const prevComp = renderState.currentComponent;
  const prevCtx = renderState.currentContext;
  const prevDeterministic = renderState.inDeterministicIdPass;
  const prevHydrationIdCounter = renderState.hydrationIdCounter;

  renderState.isSSR = true;
  renderState.currentComponent = null;
  renderState.currentContext = new Map();
  renderState.inDeterministicIdPass = true;
  renderState.hydrationIdCounter = 0;
  try {
    return ssrRenderNode(vnode, renderState.currentContext, null);
  } finally {
    renderState.isSSR = prevSSR;
    renderState.currentComponent = prevComp;
    renderState.currentContext = prevCtx;
    renderState.inDeterministicIdPass = prevDeterministic;
    renderState.hydrationIdCounter = prevHydrationIdCounter;
  }
}
