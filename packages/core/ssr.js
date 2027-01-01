// @ts-check
/**
 * Pure String Server-Side Rendering (SSR) for `@nulweld/web`
 * (with XSS/CSS injection sanitization, Portal, ErrorBoundary, and deterministic `createId()`).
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
  isEnumeratedBoolAttr,
  VALID_TAG_RE,
  VALID_ATTR_RE,
  isForbiddenProp,
  coerceAttrString,
  isUrlAttr,
  isUnsafeUrlAttrValue,
  escapeHtml,
  escapeAttr,
  serializeStyle,
  normalizeAttrName,
  isEventProp,
} from './dom-utils.js';
import { isVNode } from './vnode.js';
import {
  renderState,
  getSsrState,
  createClassComponentInstance,
  runClassInitLifecycle,
  pushContextInjectionFrame,
  popInjectionFrame,
} from './hooks.js';

const SVG_HTML_INTEGRATION_TAGS = new Set([
  'foreignobject',
  'desc',
  'title',
]);

const MATH_TEXT_INTEGRATION_TAGS = new Set([
  'mi',
  'mo',
  'mn',
  'ms',
  'mtext',
]);

const HTML_ESCAPE_ALL_CONTAINERS = new Set([
  'title',
  'textarea',
  'iframe',
  'xmp',
  'noembed',
  'noframes',
  'noscript',
]);

/**
 * HTML5 §13.2.6.5 start tags that break out of SVG/MathML foreign content back to HTML `"in body"`
 * in full-document parsing (while fragment parsing stays in foreign content).
 */
const FOREIGN_BREAKOUT_TAGS = new Set([
  'b', 'big', 'blockquote', 'body', 'br', 'center', 'code', 'dd', 'div', 'dl',
  'dt', 'em', 'embed', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'hr', 'i',
  'img', 'li', 'listing', 'menu', 'meta', 'nobr', 'ol', 'p', 'pre', 'ruby', 's',
  'small', 'span', 'strong', 'strike', 'sub', 'sup', 'table', 'tt', 'u', 'ul',
  'var',
]);

/**
 * HTML5 §13.2.6.4.16 / §13.2.6.4.17 start tags that pop `<select>` in `"in select"` / `"in select in table"`.
 */
const SELECT_BREAKOUT_TAGS = new Set([
  'select',
  'input',
  'keygen',
  'textarea',
  'caption',
  'table',
  'tbody',
  'tfoot',
  'thead',
  'tr',
  'td',
  'th',
]);

/**
 * Container start tags under `<select>` whose subtree must escape all raw text to prevent
 * parser-differential XSS across classic HTML5, Customizable `<select>`, `<template>`, and foreign content.
 */
const SELECT_ESCAPE_ALL_CONTAINERS = new Set([
  'svg',
  'math',
  'style',
  'template',
  ...HTML_ESCAPE_ALL_CONTAINERS,
]);

/**
 * Check whether an element start tag breaks out of SVG/MathML foreign content per WHATWG HTML5 §13.2.6.5:
 * any of the 44 breakout start tags, or `<font>` with an own non-nullish/non-false `color`, `face`, or `size` prop.
 * @param {string} tagLower
 * @param {Record<string, any> | null | undefined} props
 * @returns {boolean}
 */
function isForeignBreakoutTag(tagLower, props) {
  if (FOREIGN_BREAKOUT_TAGS.has(tagLower)) return true;
  if (tagLower !== 'font' || !props || typeof props !== 'object') return false;
  for (const key in props) {
    if (!Object.prototype.hasOwnProperty.call(props, key)) continue;
    const keyLower = key.toLowerCase();
    if (keyLower !== 'color' && keyLower !== 'face' && keyLower !== 'size') continue;
    const val = props[key];
    if (val !== null && val !== undefined && val !== false) {
      return true;
    }
  }
  return false;
}

/**
 * Check whether a MathML `<annotation-xml>` element is an HTML integration point per the HTML5 spec
 * (its `encoding` attribute matches `text/html` or `application/xhtml+xml` ASCII case-insensitively).
 * @param {Record<string, any> | null | undefined} props
 * @returns {boolean}
 */
function isMathAnnotationXmlHtmlIntegrationPoint(props) {
  if (!props || typeof props !== 'object') return false;
  for (const key in props) {
    if (!Object.prototype.hasOwnProperty.call(props, key)) continue;
    if (key.toLowerCase() !== 'encoding') continue;
    const val = props[key];
    if (val === null || val === undefined || val === false) continue;
    if (typeof val !== 'string') return false;
    return /^(?:text\/html|application\/xhtml\+xml)$/i.test(val);
  }
  return false;
}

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
    // `\u003c` is a valid escape inside both JS string literals and JSON strings. The previous
    // `<\!--` produced an invalid JSON escape, so JSON-LD / `application/json` payloads containing
    // `<!--` failed to parse. `<\/script` is valid in both.
    return text.replace(/<!--/g, '\\u003c!--').replace(/<\/(script)/gi, '<\\/$1');
  }
  return text.replace(/<!--/g, '<\\!--').replace(/<\/(style)/gi, '<\\/$1');
}

export { serializeStyle };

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
    const prevProps = renderState.currentProps;
    renderState.currentComponent = null;
    renderState.currentContext = context;
    renderState.currentProps = item.props;
    pushContextInjectionFrame(context);
    let rendered;
    try {
      if (isClassComponent(item.type)) {
        rendered = untrack(() => {
          const classInstance = createClassComponentInstance(item.type, item.props, context);
          runClassInitLifecycle(classInstance, item.props);
          return classInstance.render();
        });
      } else {
        rendered = untrack(() => item.type(item.props));
      }
    } finally {
      popInjectionFrame();
      renderState.currentComponent = prevComp;
      renderState.currentContext = prevCtx;
      renderState.currentProps = prevProps;
    }
    return ssrCollectRawText(rendered, context);
  }
  return ssrRenderNode(item, context, null, 'html');
}

/**
 * Internal recursive SSR serializer.
 * @param {any} item
 * @param {Map<symbol, any>} context
 * @param {string | Set<string> | null} selectValue
 * @param {'html' | 'svg' | 'math' | 'math-text' | 'math-annotation-xml' | 'escape-all' | 'select'} [namespace='html']
 * @param {{ brokenOut: boolean } | null} [foreignFrame=null]
 * @param {{ brokenOut: boolean } | null} [selectFrame=null]
 * @returns {string}
 */
export function ssrRenderNode(item, context, selectValue, namespace = 'html', foreignFrame = null, selectFrame = null) {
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
      out += ssrRenderNode(item[i], context, selectValue, namespace, foreignFrame, selectFrame);
    }
    return out;
  }
  if (item && typeof item === 'object' && item[APP_BRAND] && typeof item._createRootVNode === 'function') {
    if (typeof item._runInitHooks === 'function') {
      item._runInitHooks();
    }
    return ssrRenderNode(item._createRootVNode(), context, selectValue, namespace, foreignFrame, selectFrame);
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
    const prevForeignBroken = foreignFrame ? foreignFrame.brokenOut : false;
    const prevSelectBroken = selectFrame ? selectFrame.brokenOut : false;
    try {
      let out = '';
      for (let i = 0; i < item.children.length; i++) {
        out += ssrRenderNode(item.children[i], context, selectValue, namespace, foreignFrame, selectFrame);
      }
      return out;
    } catch (err) {
      if (foreignFrame) foreignFrame.brokenOut = prevForeignBroken;
      if (selectFrame) selectFrame.brokenOut = prevSelectBroken;
      if (typeof onError === 'function') {
        untrack(() => onError(err, { phase: 'ssr' }));
      }
      const fbVNode = typeof fallback === 'function' ? fallback(err, () => {}) : fallback;
      return ssrRenderNode(fbVNode, context, selectValue, namespace, foreignFrame, selectFrame);
    }
  }

  // Fragment
  if (item.type === Fragment) {
    let out = '';
    for (let i = 0; i < item.children.length; i++) {
      out += ssrRenderNode(item.children[i], context, selectValue, namespace, foreignFrame, selectFrame);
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
      out += ssrRenderNode(item.children[i], childContext, selectValue, namespace, foreignFrame, selectFrame);
    }
    return out;
  }

  // Functional or Class Component
  if (typeof item.type === 'function') {
    const prevComp = renderState.currentComponent;
    const prevCtx = renderState.currentContext;
    const prevProps = renderState.currentProps;
    renderState.currentComponent = null;
    renderState.currentContext = context;
    renderState.currentProps = item.props;
    pushContextInjectionFrame(context);
    let rendered;
    try {
      if (isClassComponent(item.type)) {
        rendered = untrack(() => {
          const classInstance = createClassComponentInstance(item.type, item.props, context);
          runClassInitLifecycle(classInstance, item.props);
          return classInstance.render();
        });
      } else {
        rendered = untrack(() => item.type(item.props));
      }
    } finally {
      popInjectionFrame();
      renderState.currentComponent = prevComp;
      renderState.currentContext = prevCtx;
      renderState.currentProps = prevProps;
    }
    return ssrRenderNode(rendered, context, selectValue, namespace, foreignFrame, selectFrame);
  }

  // Host Element
  const tag = String(item.type);
  if (!VALID_TAG_RE.test(tag)) {
    throw new Error(`Invalid HTML tag name: "${tag}"`);
  }
  const tagLower = tag.toLowerCase();
  /** @type {'html' | 'svg' | 'math' | 'math-text' | 'math-annotation-xml' | 'escape-all' | 'select'} */
  const effectiveNamespace =
    namespace === 'escape-all' ||
    (foreignFrame && foreignFrame.brokenOut) ||
    (selectFrame && selectFrame.brokenOut)
      ? 'escape-all'
      : namespace;
  /** @type {'html' | 'svg' | 'math' | 'math-text' | 'math-annotation-xml' | 'escape-all' | 'select'} */
  let childNamespace = effectiveNamespace;
  /** @type {{ brokenOut: boolean } | null} */
  let childForeignFrame = null;
  /** @type {{ brokenOut: boolean } | null} */
  let childSelectFrame = null;

  if (effectiveNamespace === 'escape-all') {
    childNamespace = 'escape-all';
  } else if (effectiveNamespace === 'select') {
    if (SELECT_BREAKOUT_TAGS.has(tagLower)) {
      if (selectFrame) {
        selectFrame.brokenOut = true;
      }
      childNamespace = 'escape-all';
    } else if (SELECT_ESCAPE_ALL_CONTAINERS.has(tagLower)) {
      childNamespace = 'escape-all';
    } else {
      childNamespace = 'select';
      childSelectFrame = selectFrame;
    }
  } else if (effectiveNamespace === 'html') {
    if (tagLower === 'svg') {
      childNamespace = 'svg';
      childForeignFrame = { brokenOut: false };
    } else if (tagLower === 'math') {
      childNamespace = 'math';
      childForeignFrame = { brokenOut: false };
    } else if (HTML_ESCAPE_ALL_CONTAINERS.has(tagLower)) {
      childNamespace = 'escape-all';
    } else if (tagLower === 'select') {
      childNamespace = 'select';
      childSelectFrame = { brokenOut: false };
    }
  } else if (effectiveNamespace === 'math-text') {
    if (tagLower === 'mglyph' || tagLower === 'malignmark' || tagLower === 'math') {
      childNamespace = 'math';
      childForeignFrame = { brokenOut: false };
    } else if (tagLower === 'svg') {
      childNamespace = 'svg';
      childForeignFrame = { brokenOut: false };
    } else if (HTML_ESCAPE_ALL_CONTAINERS.has(tagLower)) {
      childNamespace = 'escape-all';
    } else if (tagLower === 'select') {
      childNamespace = 'select';
      childSelectFrame = { brokenOut: false };
    } else {
      childNamespace = 'html';
    }
  } else if (effectiveNamespace === 'svg') {
    if (isForeignBreakoutTag(tagLower, item.props)) {
      if (foreignFrame) {
        foreignFrame.brokenOut = true;
      }
      childNamespace = 'escape-all';
    } else if (SVG_HTML_INTEGRATION_TAGS.has(tagLower)) {
      childNamespace = 'html';
    } else {
      childNamespace = 'svg';
      childForeignFrame = foreignFrame;
    }
  } else if (effectiveNamespace === 'math') {
    if (isForeignBreakoutTag(tagLower, item.props)) {
      if (foreignFrame) {
        foreignFrame.brokenOut = true;
      }
      childNamespace = 'escape-all';
    } else if (MATH_TEXT_INTEGRATION_TAGS.has(tagLower)) {
      childNamespace = 'math-text';
    } else if (tagLower === 'annotation-xml') {
      if (isMathAnnotationXmlHtmlIntegrationPoint(item.props)) {
        childNamespace = 'html';
      } else {
        childNamespace = 'math-annotation-xml';
        childForeignFrame = foreignFrame;
      }
    } else {
      childNamespace = 'math';
      childForeignFrame = foreignFrame;
    }
  } else if (effectiveNamespace === 'math-annotation-xml') {
    if (tagLower === 'svg') {
      childNamespace = 'svg';
      childForeignFrame = foreignFrame || { brokenOut: false };
    } else if (isForeignBreakoutTag(tagLower, item.props)) {
      if (foreignFrame) {
        foreignFrame.brokenOut = true;
      }
      childNamespace = 'escape-all';
    } else if (MATH_TEXT_INTEGRATION_TAGS.has(tagLower)) {
      childNamespace = 'math-text';
    } else if (tagLower === 'annotation-xml') {
      if (isMathAnnotationXmlHtmlIntegrationPoint(item.props)) {
        childNamespace = 'html';
      } else {
        childNamespace = 'math-annotation-xml';
        childForeignFrame = foreignFrame;
      }
    } else {
      childNamespace = 'math';
      childForeignFrame = foreignFrame;
    }
  }

  let attrs = '';
  let textareaValue = null;
  let nextSelectValue = selectValue;

  if (tagLower === 'select' && 'value' in item.props && item.props.value != null) {
    nextSelectValue = Array.isArray(item.props.value)
      ? new Set(item.props.value.map((v) => String(v)))
      : String(item.props.value);
  }

  let optionHasSelectedProp = false;

  for (const rawKey in item.props) {
    if (!Object.prototype.hasOwnProperty.call(item.props, rawKey)) continue;
    if (isForbiddenProp(rawKey)) continue;
    if (isEventProp(rawKey)) continue;

    const val = item.props[rawKey];
    if (val === null || val === undefined) continue;

    if (rawKey.toLowerCase() === 'style') {
      if (val === false) continue;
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

    if (isEnumeratedBoolAttr(attrLower)) {
      const strVal = typeof val === 'boolean' ? (val ? 'true' : 'false') : String(val);
      attrs += ` ${attrName}="${escapeAttr(strVal)}"`;
      continue;
    }

    if (val === false) continue;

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

  let body = '';
  if (VOID_ELEMENTS.has(tagLower)) {
    return `<${tag}${attrs}>`;
  }

  if (tagLower === 'textarea' && textareaValue !== null && item.children.length === 0) {
    body = escapeHtml(textareaValue);
  } else if (
    ((effectiveNamespace === 'html' || effectiveNamespace === 'math-text') && (tagLower === 'style' || tagLower === 'script')) ||
    (effectiveNamespace === 'select' && tagLower === 'script')
  ) {
    let rawBody = '';
    for (let i = 0; i < item.children.length; i++) {
      rawBody += ssrCollectRawText(item.children[i], context);
    }
    body = neutralizeRawText(rawBody, tagLower);
  } else {
    for (let i = 0; i < item.children.length; i++) {
      body += ssrRenderNode(item.children[i], context, nextSelectValue, childNamespace, childForeignFrame, childSelectFrame);
    }
  }

  if (tagLower === 'option' && !optionHasSelectedProp && selectValue !== null) {
    const optValue =
      item.props.value != null
        ? String(item.props.value)
        : body
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .replace(/&amp;/g, '&');
    const matches = selectValue instanceof Set ? selectValue.has(optValue) : optValue === selectValue;
    if (matches) {
      attrs += ' selected';
    }
  }

  return `<${tag}${attrs}>${body}</${tag}>`;
}

/**
 * Dry-run a subtree through the string renderer and return the application error it throws, if
 * any. Used by hydration to decide whether an ErrorBoundary's server markup is its fallback: the
 * string renderer creates no DOM and runs no effects, so the probe has no visible side effects.
 * @param {any} vnode
 * @param {Map<any, any>} context
 * @returns {{ threw: boolean, error: unknown }}
 */
export function probeRenderError(vnode, context) {
  const prevSSR = renderState.isSSR;
  const prevComp = renderState.currentComponent;
  const prevCtx = renderState.currentContext;
  const prevProps = renderState.currentProps;
  const prevSsrState = renderState.ssrState;
  const prevDeterministic = renderState.inDeterministicIdPass;
  const prevHydrationIdCounter = renderState.hydrationIdCounter;
  const clientSsrState = getSsrState(undefined);
  renderState.isSSR = true;
  renderState.ssrState = clientSsrState;
  renderState.currentComponent = null;
  renderState.currentContext = new Map(context);
  renderState.currentProps = null;
  try {
    ssrRenderNode(vnode, renderState.currentContext, null, 'html');
    return { threw: false, error: undefined };
  } catch (error) {
    return { threw: true, error };
  } finally {
    renderState.isSSR = prevSSR;
    renderState.ssrState = prevSsrState;
    renderState.currentComponent = prevComp;
    renderState.currentContext = prevCtx;
    renderState.currentProps = prevProps;
    renderState.inDeterministicIdPass = prevDeterministic;
    renderState.hydrationIdCounter = prevHydrationIdCounter;
  }
}

/**
 * Pure string Server-Side Rendering (SSR) working in Node without any DOM.
 * Automatically HTML-escapes all text & attribute values, blocks unsafe URLs,
 * resets deterministic `createId()` counters per render pass, and optionally exposes
 * `options.ssrState` to `getSsrState()` / `ssrSignal()` during the pass.
 * @param {any} vnode
 * @param {{ ssrState?: any }} [options]
 * @returns {string}
 */
export function renderToString(vnode, options) {
  const prevSSR = renderState.isSSR;
  const prevComp = renderState.currentComponent;
  const prevCtx = renderState.currentContext;
  const prevProps = renderState.currentProps;
  const prevSsrState = renderState.ssrState;
  const prevDeterministic = renderState.inDeterministicIdPass;
  const prevHydrationIdCounter = renderState.hydrationIdCounter;

  renderState.isSSR = true;
  renderState.currentComponent = null;
  renderState.currentContext = new Map();
  renderState.currentProps = null;
  renderState.ssrState = options && 'ssrState' in options ? options.ssrState : undefined;
  renderState.inDeterministicIdPass = true;
  renderState.hydrationIdCounter = 0;
  try {
    if (vnode && typeof vnode === 'object' && vnode[APP_BRAND]) {
      if (typeof vnode._runInitHooks === 'function') {
        vnode._runInitHooks();
      }
      if (vnode._router && typeof vnode._router._syncHead === 'function') {
        vnode._router._syncHead(vnode._head);
      }
    }
    return ssrRenderNode(vnode, renderState.currentContext, null, 'html');
  } finally {
    renderState.isSSR = prevSSR;
    renderState.currentComponent = prevComp;
    renderState.currentContext = prevCtx;
    renderState.currentProps = prevProps;
    renderState.ssrState = prevSsrState;
    renderState.inDeterministicIdPass = prevDeterministic;
    renderState.hydrationIdCounter = prevHydrationIdCounter;
  }
}
