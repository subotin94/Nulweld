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
    return text.replace(/<!--/g, '<\\!--').replace(/<\/(script)/gi, '<\\/$1');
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
 * @param {string | null} selectValue
 * @param {'html' | 'svg' | 'math' | 'math-text' | 'math-annotation-xml' | 'escape-all' | 'select'} [namespace='html']
 * @returns {string}
 */
export function ssrRenderNode(item, context, selectValue, namespace = 'html') {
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
      out += ssrRenderNode(item[i], context, selectValue, namespace);
    }
    return out;
  }
  if (item && typeof item === 'object' && item[APP_BRAND] && typeof item._createRootVNode === 'function') {
    if (typeof item._runInitHooks === 'function') {
      item._runInitHooks();
    }
    return ssrRenderNode(item._createRootVNode(), context, selectValue, namespace);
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
        out += ssrRenderNode(item.children[i], context, selectValue, namespace);
      }
      return out;
    } catch (err) {
      if (typeof onError === 'function') {
        untrack(() => onError(err, { phase: 'ssr' }));
      }
      const fbVNode = typeof fallback === 'function' ? fallback(err, () => {}) : fallback;
      return ssrRenderNode(fbVNode, context, selectValue, namespace);
    }
  }

  // Fragment
  if (item.type === Fragment) {
    let out = '';
    for (let i = 0; i < item.children.length; i++) {
      out += ssrRenderNode(item.children[i], context, selectValue, namespace);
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
      out += ssrRenderNode(item.children[i], childContext, selectValue, namespace);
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
    return ssrRenderNode(rendered, context, selectValue, namespace);
  }

  // Host Element
  const tag = String(item.type);
  if (!VALID_TAG_RE.test(tag)) {
    throw new Error(`Invalid HTML tag name: "${tag}"`);
  }
  const tagLower = tag.toLowerCase();
  /** @type {'html' | 'svg' | 'math' | 'math-text' | 'math-annotation-xml' | 'escape-all' | 'select'} */
  let childNamespace = namespace;
  if (namespace === 'escape-all') {
    childNamespace = 'escape-all';
  } else if (namespace === 'select') {
    if (HTML_ESCAPE_ALL_CONTAINERS.has(tagLower)) {
      childNamespace = 'escape-all';
    } else {
      childNamespace = 'select';
    }
  } else if (namespace === 'html') {
    if (tagLower === 'svg') {
      childNamespace = 'svg';
    } else if (tagLower === 'math') {
      childNamespace = 'math';
    } else if (HTML_ESCAPE_ALL_CONTAINERS.has(tagLower)) {
      childNamespace = 'escape-all';
    } else if (tagLower === 'select') {
      childNamespace = 'select';
    }
  } else if (namespace === 'math-text') {
    if (tagLower === 'mglyph' || tagLower === 'malignmark' || tagLower === 'math') {
      childNamespace = 'math';
    } else if (tagLower === 'svg') {
      childNamespace = 'svg';
    } else if (HTML_ESCAPE_ALL_CONTAINERS.has(tagLower)) {
      childNamespace = 'escape-all';
    } else if (tagLower === 'select') {
      childNamespace = 'select';
    } else {
      childNamespace = 'html';
    }
  } else if (namespace === 'svg') {
    if (SVG_HTML_INTEGRATION_TAGS.has(tagLower)) {
      childNamespace = 'html';
    }
  } else if (namespace === 'math') {
    if (MATH_TEXT_INTEGRATION_TAGS.has(tagLower)) {
      childNamespace = 'math-text';
    } else if (tagLower === 'annotation-xml') {
      childNamespace = isMathAnnotationXmlHtmlIntegrationPoint(item.props)
        ? 'html'
        : 'math-annotation-xml';
    }
  } else if (namespace === 'math-annotation-xml') {
    if (tagLower === 'svg') {
      childNamespace = 'svg';
    } else if (MATH_TEXT_INTEGRATION_TAGS.has(tagLower)) {
      childNamespace = 'math-text';
    } else if (tagLower === 'annotation-xml') {
      childNamespace = isMathAnnotationXmlHtmlIntegrationPoint(item.props)
        ? 'html'
        : 'math-annotation-xml';
    } else {
      childNamespace = 'math';
    }
  }

  let attrs = '';
  let textareaValue = null;
  let nextSelectValue = selectValue;

  if (tagLower === 'select' && 'value' in item.props && item.props.value != null) {
    nextSelectValue = String(item.props.value);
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
  } else if (
    ((namespace === 'html' || namespace === 'math-text') && (tagLower === 'style' || tagLower === 'script')) ||
    (namespace === 'select' && tagLower === 'script')
  ) {
    let rawBody = '';
    for (let i = 0; i < item.children.length; i++) {
      rawBody += ssrCollectRawText(item.children[i], context);
    }
    body = neutralizeRawText(rawBody, tagLower);
  } else {
    for (let i = 0; i < item.children.length; i++) {
      body += ssrRenderNode(item.children[i], context, nextSelectValue, childNamespace);
    }
  }

  return `<${tag}${attrs}>${body}</${tag}>`;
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
