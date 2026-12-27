// Zero-dependency consolidated Mock DOM for @nulweld/components interactive & hydration tests.
// Features: event bubbling, activeElement tracking, disabled control click suppression,
// strict DOMTokenList whitespace validation, native <dialog> showModal()/close()/:modal
// semantics, and dual CSS-selector + predicate querying.

const NON_BUBBLING_EVENTS = new Set([
  'focus',
  'blur',
  'mouseenter',
  'mouseleave',
  'close',
  'cancel',
]);

const DISABLEABLE_TAGS = new Set(['button', 'input', 'select', 'textarea', 'fieldset', 'option']);

function makeDomException(message, name) {
  if (typeof DOMException === 'function') {
    return new DOMException(message, name);
  }
  const err = new Error(message);
  err.name = name;
  return err;
}

function validateClassToken(token) {
  const str = String(token);
  if (str.length === 0) {
    throw makeDomException('The token provided must not be empty.', 'SyntaxError');
  }
  if (/[\t\n\f\r ]/.test(str)) {
    throw makeDomException(
      `The token provided ('${str}') contains HTML space characters, which are not valid in tokens.`,
      'InvalidCharacterError',
    );
  }
  return str;
}

function containsNode(ancestor, target) {
  let curr = target;
  while (curr) {
    if (curr === ancestor) return true;
    curr = curr.parentNode;
  }
  return false;
}

function matchesSimpleSelector(el, selector) {
  const s = selector.trim();
  if (!s) return false;
  if (s === ':modal') {
    return el.localName === 'dialog' && Boolean(el._isModal);
  }
  if (s.startsWith('#')) {
    return el.getAttribute('id') === s.slice(1);
  }
  if (s.startsWith('.')) {
    const classes = s.slice(1).split('.').filter(Boolean);
    return classes.every((c) => el.classList.contains(c));
  }
  // Support tag[attr="val"][attr2="val2"] (e.g. link[rel="stylesheet"][href="..."])
  const attrRe = /^([a-zA-Z0-9_-]*)((?:\[[^\]]+\])+)$/;
  const attrMatch = s.match(attrRe);
  if (attrMatch) {
    const [, tagPart, attrsPart] = attrMatch;
    if (tagPart && el.localName !== tagPart.toLowerCase()) return false;
    for (const m of attrsPart.matchAll(/\[([^=\]]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g)) {
      const attrName = m[1].trim();
      const expected = m[2] ?? m[3] ?? m[4];
      if (expected === undefined) {
        if (!el.hasAttribute(attrName)) return false;
      } else if (el.getAttribute(attrName) !== expected) {
        return false;
      }
    }
    return true;
  }
  // Support tag.class1.class2
  if (s.includes('.')) {
    const [tagPart, ...classes] = s.split('.');
    if (tagPart && el.localName !== tagPart.toLowerCase()) return false;
    return classes.every((c) => el.classList.contains(c));
  }
  return el.localName === s.toLowerCase();
}

export class MockClassList {
  constructor(el) {
    this._el = el;
    this._set = new Set();
  }

  _sync() {
    const val = [...this._set].join(' ');
    this._el._className = val;
    if (val) {
      this._el._attrs.set('class', val);
    } else {
      this._el._attrs.delete('class');
    }
  }

  _resetFromString(str) {
    this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
  }

  get length() {
    return this._set.size;
  }

  add(...tokens) {
    const validated = tokens.map(validateClassToken);
    for (const t of validated) this._set.add(t);
    this._sync();
  }

  remove(...tokens) {
    const validated = tokens.map(validateClassToken);
    for (const t of validated) this._set.delete(t);
    this._sync();
  }

  toggle(token, force) {
    const t = validateClassToken(token);
    if (force === true) {
      this._set.add(t);
      this._sync();
      return true;
    }
    if (force === false) {
      this._set.delete(t);
      this._sync();
      return false;
    }
    if (this._set.has(t)) {
      this._set.delete(t);
      this._sync();
      return false;
    }
    this._set.add(t);
    this._sync();
    return true;
  }

  contains(token) {
    return this._set.has(String(token));
  }

  [Symbol.iterator]() {
    return this._set.values();
  }
}

class MockStyleDeclaration {
  constructor(el) {
    this._el = el;
    this._props = new Map();
  }

  setProperty(name, value) {
    const str = String(value);
    if (str === '') {
      this._props.delete(name);
    } else {
      this._props.set(name, str);
    }
    this._syncAttr();
  }

  removeProperty(name) {
    this._props.delete(name);
    this._syncAttr();
  }

  getPropertyValue(name) {
    return this._props.get(name) ?? '';
  }

  get cssText() {
    const parts = [];
    for (const [k, v] of this._props) {
      parts.push(`${k}: ${v}`);
    }
    return parts.join('; ');
  }

  _clear() {
    this._props.clear();
  }

  _syncAttr() {
    const css = this.cssText;
    if (css) {
      this._el._attrs.set('style', css);
    } else {
      this._el._attrs.delete('style');
    }
  }
}

class MockNode {
  constructor(nodeType, nodeName, ownerDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
  }

  get firstChild() {
    return this.childNodes[0] ?? null;
  }

  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
      ? this.parentNode.childNodes[idx + 1]
      : null;
  }

  get previousSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
  }

  contains(other) {
    return containsNode(this, other);
  }

  appendChild(child) {
    return this.insertBefore(child, null);
  }

  insertBefore(child, ref = null) {
    if (child.nodeType === 11) {
      for (const c of [...child.childNodes]) {
        this.insertBefore(c, ref);
      }
      return child;
    }
    const doc = this.ownerDocument;
    if (child.parentNode && doc && doc.activeElement && containsNode(child, doc.activeElement)) {
      doc.activeElement = null;
    }
    if (child.parentNode) {
      const oldIdx = child.parentNode.childNodes.indexOf(child);
      if (oldIdx !== -1) child.parentNode.childNodes.splice(oldIdx, 1);
    }
    child.parentNode = this;
    if (ref === null || ref === undefined) {
      this.childNodes.push(child);
    } else {
      const idx = this.childNodes.indexOf(ref);
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
    }
    return child;
  }

  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx === -1) return child;
    const doc = this.ownerDocument;
    if (doc && doc.activeElement && containsNode(child, doc.activeElement)) {
      doc.activeElement = null;
    }
    this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  replaceChild(next, prev) {
    const idx = this.childNodes.indexOf(prev);
    if (idx === -1) return prev;
    if (next.parentNode) next.parentNode.removeChild(next);
    const doc = this.ownerDocument;
    if (doc && doc.activeElement && containsNode(prev, doc.activeElement)) {
      doc.activeElement = null;
    }
    prev.parentNode = null;
    next.parentNode = this;
    this.childNodes[idx] = next;
    return prev;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
}

export class MockTextNode extends MockNode {
  constructor(text, ownerDocument) {
    super(3, '#text', ownerDocument);
    this.nodeValue = String(text ?? '');
  }

  get textContent() {
    return this.nodeValue;
  }

  set textContent(val) {
    this.nodeValue = String(val ?? '');
  }

  splitText(offset) {
    const rest = this.nodeValue.slice(offset);
    this.nodeValue = this.nodeValue.slice(0, offset);
    const next = this.ownerDocument.createTextNode(rest);
    if (this.parentNode) {
      this.parentNode.insertBefore(next, this.nextSibling);
    }
    return next;
  }
}

export class MockCommentNode extends MockNode {
  constructor(text, ownerDocument) {
    super(8, '#comment', ownerDocument);
    this.nodeValue = String(text ?? '');
    this.data = this.nodeValue;
  }
}

export class MockDocumentFragment extends MockNode {
  constructor(ownerDocument) {
    super(11, '#document-fragment', ownerDocument);
  }
}

export class MockElement extends MockNode {
  constructor(tagName, ownerDocument, namespaceURI = 'http://www.w3.org/1999/xhtml') {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = namespaceURI === 'http://www.w3.org/2000/svg' ? tagName : tagName.toUpperCase();
    this.localName = tagName.toLowerCase();
    this.namespaceURI = namespaceURI;
    this._attrs = new Map();
    this.attrs = this._attrs;
    this._listeners = new Map();
    this.style = new MockStyleDeclaration(this);
    this.dataset = {};
    this._className = '';
    this.classList = new MockClassList(this);
    this._value = '';
    this.checked = false;
    this.disabled = false;
    this.indeterminate = false;
    this.selected = false;
    this.open = false;
    this.readOnly = false;
    this.required = false;
    this.focused = false;
    this._isModal = false;
    this.modalOpened = false;
    this.showModalCount = 0;
    this.closeCount = 0;

    if (this.localName === 'dialog') {
      this.showModal = () => {
        if (this.open) {
          throw makeDomException(
            'Failed to execute \'showModal\' on \'HTMLDialogElement\': The element already has an \'open\' attribute, and therefore cannot be opened modally.',
            'InvalidStateError',
          );
        }
        this.open = true;
        this._isModal = true;
        this.modalOpened = true;
        this.showModalCount++;
        this._attrs.set('open', '');
      };
      this.close = () => {
        const wasOpen = this.open;
        this.open = false;
        this._isModal = false;
        this.closeCount++;
        this._attrs.delete('open');
        if (wasOpen) {
          this.dispatchEvent({ type: 'close', bubbles: false });
        }
      };
    }
  }

  get innerHTML() {
    throw new Error('SECURITY VIOLATION: innerHTML getter should not be needed by runtime');
  }

  set innerHTML(_val) {
    throw new Error('SECURITY VIOLATION: innerHTML must NEVER be assigned by runtime!');
  }

  get value() {
    return this._value;
  }

  set value(val) {
    this._value = String(val ?? '');
  }

  get id() {
    return this._attrs.get('id') ?? '';
  }

  set id(val) {
    this.setAttribute('id', val);
  }

  get className() {
    return this._className;
  }

  set className(val) {
    const str = String(val || '');
    this._className = str;
    this.classList._resetFromString(str);
    if (str) this._attrs.set('class', str);
    else this._attrs.delete('class');
  }

  get textContent() {
    let out = '';
    for (const c of this.childNodes) {
      if (c.nodeType === 3) out += c.nodeValue;
      else if (c.nodeType === 1) out += c.textContent;
    }
    return out;
  }

  set textContent(val) {
    while (this.childNodes.length > 0) {
      this.removeChild(this.childNodes[0]);
    }
    const str = String(val ?? '');
    if (str.length > 0) {
      this.appendChild(this.ownerDocument.createTextNode(str));
    }
  }

  setAttribute(name, value) {
    const str = String(value);
    this._attrs.set(name, str);
    if (name === 'class') {
      this._className = str;
      this.classList._resetFromString(str);
    } else if (name === 'style') {
      this.style._clear();
      for (const decl of str.split(';')) {
        const idx = decl.indexOf(':');
        if (idx !== -1) {
          const k = decl.slice(0, idx).trim();
          const v = decl.slice(idx + 1).trim();
          if (k) this.style._props.set(k, v);
        }
      }
    } else if (name === 'value') {
      this._value = str;
    } else if (name === 'open') {
      this.open = true;
    } else if (name === 'disabled') {
      this.disabled = true;
    } else if (name === 'checked') {
      this.checked = true;
    }
  }

  getAttribute(name) {
    if (name === 'class') return this._attrs.has('class') ? this._className : null;
    return this._attrs.has(name) ? this._attrs.get(name) : null;
  }

  hasAttribute(name) {
    return this._attrs.has(name);
  }

  removeAttribute(name) {
    this._attrs.delete(name);
    if (name === 'class') {
      this._className = '';
      this.classList._resetFromString('');
    } else if (name === 'style') {
      this.style._clear();
    } else if (name === 'open') {
      this.open = false;
      this._isModal = false;
    } else if (name === 'disabled') {
      this.disabled = false;
    } else if (name === 'checked') {
      this.checked = false;
    }
  }

  focus() {
    if (this.disabled && DISABLEABLE_TAGS.has(this.localName)) return;
    this.focused = true;
    if (this.ownerDocument) {
      const prev = this.ownerDocument.activeElement;
      if (prev && prev !== this) prev.focused = false;
      this.ownerDocument.activeElement = this;
    }
  }

  blur() {
    this.focused = false;
    if (this.ownerDocument && this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = null;
    }
  }

  matches(selector) {
    return matchesSimpleSelector(this, selector);
  }

  closest(selector) {
    let node = this;
    while (node && node.nodeType === 1) {
      if (node.matches(selector)) return node;
      node = node.parentNode;
    }
    return null;
  }

  addEventListener(type, fn, capture = false) {
    const cap = Boolean(capture);
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    const list = this._listeners.get(type);
    if (!list.some((l) => l.fn === fn && l.capture === cap)) {
      list.push({ fn, capture: cap });
    }
  }

  removeEventListener(type, fn, capture = false) {
    const cap = Boolean(capture);
    const list = this._listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((l) => l.fn === fn && l.capture === cap);
    if (idx !== -1) list.splice(idx, 1);
  }

  dispatchEvent(eventOrType) {
    const base =
      typeof eventOrType === 'string'
        ? { type: eventOrType }
        : { ...eventOrType };

    const type = base.type;
    // Real browser behavior: disabled native controls suppress click events
    if (type === 'click' && this.disabled && DISABLEABLE_TAGS.has(this.localName)) {
      return false;
    }

    const bubbles = base.bubbles !== undefined ? Boolean(base.bubbles) : !NON_BUBBLING_EVENTS.has(type);
    const evt = {
      defaultPrevented: false,
      propagationStopped: false,
      bubbles,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.propagationStopped = true;
      },
      ...base,
      target: base.target ?? this,
      currentTarget: this,
    };

    let node = this;
    while (node) {
      evt.currentTarget = node;
      const list = [...(node._listeners?.get(type) || [])];
      for (const l of list) {
        l.fn(evt);
      }
      if (!bubbles || evt.propagationStopped) break;
      node = node.parentNode;
    }

    // Bubble up to document listeners if still propagating and attached to document
    if (
      bubbles &&
      !evt.propagationStopped &&
      this.ownerDocument &&
      containsNode(this.ownerDocument.documentElement, this)
    ) {
      evt.currentTarget = this.ownerDocument;
      this.ownerDocument._invokeListeners(evt);
    }

    return !evt.defaultPrevented;
  }

  querySelectorAll(selectorOrPred) {
    const pred =
      typeof selectorOrPred === 'function'
        ? selectorOrPred
        : (el) => matchesSimpleSelector(el, selectorOrPred);
    const results = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (pred(child)) results.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return results;
  }

  querySelector(selectorOrPred) {
    return this.querySelectorAll(selectorOrPred)[0] ?? null;
  }

  findAll(pred, out = []) {
    if (pred(this)) out.push(this);
    for (const c of this.childNodes) {
      if (c.nodeType === 1) c.findAll(pred, out);
    }
    return out;
  }

  findOne(pred) {
    return this.findAll(pred)[0] ?? null;
  }
}

export class MockDocument {
  constructor() {
    this.documentElement = new MockElement('html', this);
    this.head = new MockElement('head', this);
    this.body = new MockElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = null;
    this._listeners = new Map();
  }

  createElement(tag) {
    return new MockElement(tag, this);
  }

  createElementNS(ns, tag) {
    return new MockElement(tag, this, ns);
  }

  createTextNode(text) {
    return new MockTextNode(text, this);
  }

  createComment(text) {
    return new MockCommentNode(text, this);
  }

  createDocumentFragment() {
    return new MockDocumentFragment(this);
  }

  getElementById(id) {
    const target = String(id);
    return this.documentElement.querySelector((el) => el.getAttribute('id') === target);
  }

  querySelector(selectorOrPred) {
    return this.documentElement.querySelector(selectorOrPred);
  }

  querySelectorAll(selectorOrPred) {
    return this.documentElement.querySelectorAll(selectorOrPred);
  }

  addEventListener(type, fn, capture = false) {
    const cap = Boolean(capture);
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    const list = this._listeners.get(type);
    if (!list.some((l) => l.fn === fn && l.capture === cap)) {
      list.push({ fn, capture: cap });
    }
  }

  removeEventListener(type, fn, capture = false) {
    const cap = Boolean(capture);
    const list = this._listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((l) => l.fn === fn && l.capture === cap);
    if (idx !== -1) list.splice(idx, 1);
  }

  _invokeListeners(evt) {
    const list = [...(this._listeners.get(evt.type) || [])];
    for (const l of list) {
      l.fn(evt);
    }
  }

  dispatchEvent(eventOrType) {
    const base = typeof eventOrType === 'string' ? { type: eventOrType } : { ...eventOrType };
    const evt = {
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.propagationStopped = true;
      },
      target: base.target ?? this.body,
      currentTarget: this,
      ...base,
    };
    this._invokeListeners(evt);
    return !evt.defaultPrevented;
  }

  dispatchDocEvent(evt) {
    return this.dispatchEvent(evt);
  }
}

export function createMockDOM() {
  const document = new MockDocument();
  const root = document.createElement('div');
  document.body.appendChild(root);
  return {
    doc: document,
    document,
    documentElement: document.documentElement,
    head: document.head,
    body: document.body,
    root,
    MockElement,
  };
}

export async function withMockDOM(fn) {
  const prevDoc = globalThis.document;
  const dom = createMockDOM();
  globalThis.document = /** @type {any} */ (dom.document);
  try {
    return await fn(dom);
  } finally {
    if (prevDoc === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = prevDoc;
    }
  }
}

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

function decodeEntities(str) {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

export function parseSsrHtmlInto(container, htmlStr) {
  const doc = container.ownerDocument;
  while (container.firstChild) {
    container.removeChild(container.firstChild);
  }

  const stack = [container];
  let pos = 0;
  const len = htmlStr.length;

  while (pos < len) {
    const lt = htmlStr.indexOf('<', pos);
    if (lt === -1) {
      const text = decodeEntities(htmlStr.slice(pos));
      if (text) stack[stack.length - 1].appendChild(doc.createTextNode(text));
      break;
    }
    if (lt > pos) {
      const text = decodeEntities(htmlStr.slice(pos, lt));
      if (text) stack[stack.length - 1].appendChild(doc.createTextNode(text));
    }

    if (htmlStr.startsWith('<!--', lt)) {
      const end = htmlStr.indexOf('-->', lt + 4);
      const commentText = end === -1 ? htmlStr.slice(lt + 4) : htmlStr.slice(lt + 4, end);
      stack[stack.length - 1].appendChild(doc.createComment(commentText));
      pos = end === -1 ? len : end + 3;
      continue;
    }

    const gt = htmlStr.indexOf('>', lt);
    if (gt === -1) break;
    const inside = htmlStr.slice(lt + 1, gt).trim();
    pos = gt + 1;

    if (inside.startsWith('/')) {
      if (stack.length > 1) stack.pop();
      continue;
    }

    const selfClose = inside.endsWith('/');
    const content = selfClose ? inside.slice(0, -1).trim() : inside;
    const spaceIdx = content.search(/\s/);
    const tag = spaceIdx === -1 ? content : content.slice(0, spaceIdx);
    const attrStr = spaceIdx === -1 ? '' : content.slice(spaceIdx + 1);

    const el = doc.createElement(tag);
    const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*"([^"]*)")?/g;
    let m;
    while ((m = attrRe.exec(attrStr)) !== null) {
      const attrName = m[1];
      const attrVal = m[2] !== undefined ? decodeEntities(m[2]) : '';
      el.setAttribute(attrName, attrVal);
      if (attrName === 'value') el._value = attrVal;
      if (attrName === 'checked') el.checked = true;
      if (attrName === 'disabled') el.disabled = true;
      if (attrName === 'selected') el.selected = true;
    }

    stack[stack.length - 1].appendChild(el);
    if (!selfClose && !VOID_TAGS.has(tag.toLowerCase())) {
      stack.push(el);
    }
  }
}
