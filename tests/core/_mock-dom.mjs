// Zero-dependency minimal DOM implementation for running browser VDOM,
// hydration, focus-preservation, and app-plugin tests purely under `node --test`.

class MockStyleDeclaration {
  constructor(el) {
    this._el = el;
    this._props = new Map();
    this._priorities = new Map();
  }

  setProperty(name, value, priority = '') {
    const str = String(value);
    if (str === '') {
      this._props.delete(name);
      this._priorities.delete(name);
    } else if (/\s*!\s*important\s*$/i.test(str)) {
      // Simulate real browser CSSOM behavior: `!important` inside value string is rejected unless passed via 3rd `priority` arg!
      return;
    } else {
      this._props.set(name, str);
      if (priority === 'important') {
        this._priorities.set(name, 'important');
      } else {
        this._priorities.delete(name);
      }
    }
    this._syncAttr();
  }

  removeProperty(name) {
    this._props.delete(name);
    this._priorities.delete(name);
    this._syncAttr();
  }

  getPropertyValue(name) {
    return this._props.get(name) ?? '';
  }

  getPropertyPriority(name) {
    return this._priorities.get(name) ?? '';
  }

  get length() {
    return this._props.size;
  }

  item(index) {
    let i = 0;
    for (const k of this._props.keys()) {
      if (i === index) return k;
      i++;
    }
    return '';
  }

  get cssText() {
    const parts = [];
    for (const [k, v] of this._props) {
      const prio = this._priorities.get(k);
      parts.push(prio ? `${k}: ${v} !${prio}` : `${k}: ${v}`);
    }
    return parts.join('; ');
  }

  _clear() {
    this._props.clear();
    this._priorities.clear();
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
  constructor(nodeType, ownerDocument) {
    this.nodeType = nodeType;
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
}

export class MockTextNode extends MockNode {
  constructor(text, ownerDocument) {
    super(3, ownerDocument);
    this.nodeValue = String(text);
  }

  get textContent() {
    return this.nodeValue;
  }

  set textContent(val) {
    this.nodeValue = String(val);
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
    super(8, ownerDocument);
    this.nodeValue = String(text);
  }
}

function containsNode(ancestor, target) {
  let curr = target;
  while (curr) {
    if (curr === ancestor) return true;
    curr = curr.parentNode;
  }
  return false;
}

export class MockElement extends MockNode {
  constructor(tagName, ownerDocument, namespaceURI = 'http://www.w3.org/1999/xhtml') {
    super(1, ownerDocument);
    this.tagName = namespaceURI === 'http://www.w3.org/2000/svg' ? tagName : tagName.toUpperCase();
    this.localName = tagName.toLowerCase();
    this.namespaceURI = namespaceURI;
    this._attrs = new Map();
    this._nsAttrs = new Map();
    this.style = new MockStyleDeclaration(this);
    this._listeners = [];
    this._value = '';
    this.checked = false;
    this.disabled = false;
    this.selected = false;
    this.open = false;
    this.readOnly = false;
    this.required = false;
    this.insertBeforeCount = 0;
  }

  get value() {
    if (this.localName === 'select') {
      return this._value;
    }
    return this._value;
  }

  set value(val) {
    const str = String(val);
    if (this.localName === 'select') {
      // Simulate real browser behavior: setting select.value only sticks if a matching <option> exists!
      const options = this.querySelectorAll('option');
      const match = options.find((opt) => (opt.getAttribute('value') ?? opt.textContent) === str);
      if (match) {
        this._value = str;
        for (const opt of options) {
          opt.selected = opt === match;
        }
      } else {
        this._value = '';
      }
    } else {
      this._value = str;
    }
  }

  // Security trap: core VDOM must NEVER assign innerHTML
  get innerHTML() {
    throw new Error('SECURITY VIOLATION: innerHTML getter should not be needed by core runtime');
  }

  set innerHTML(_val) {
    throw new Error('SECURITY VIOLATION: innerHTML must NEVER be assigned by core runtime!');
  }

  get textContent() {
    let out = '';
    for (const child of this.childNodes) {
      if (child.nodeType === 3) out += child.nodeValue;
      else if (child.nodeType === 1) out += child.textContent;
    }
    return out;
  }

  set textContent(val) {
    while (this.childNodes.length > 0) {
      this.removeChild(this.childNodes[0]);
    }
    const str = String(val);
    if (str.length > 0) {
      this.appendChild(this.ownerDocument.createTextNode(str));
    }
  }

  get id() {
    return this._attrs.get('id') ?? '';
  }

  set id(val) {
    this.setAttribute('id', val);
  }

  get className() {
    return this._attrs.get('class') ?? '';
  }

  setAttribute(name, value) {
    const str = String(value);
    this._attrs.set(name, str);
    if (name === 'style') {
      this.style._clear();
      for (const decl of str.split(';')) {
        const idx = decl.indexOf(':');
        if (idx !== -1) {
          const k = decl.slice(0, idx).trim();
          let v = decl.slice(idx + 1).trim();
          if (k) {
            if (/\s*!\s*important\s*$/i.test(v)) {
              v = v.replace(/\s*!\s*important\s*$/i, '').trim();
              if (v) {
                this.style._props.set(k, v);
                this.style._priorities.set(k, 'important');
              }
            } else if (v) {
              this.style._props.set(k, v);
              this.style._priorities.delete(k);
            }
          }
        }
      }
    }
  }

  getAttribute(name) {
    return this._attrs.has(name) ? this._attrs.get(name) : null;
  }

  hasAttribute(name) {
    return this._attrs.has(name);
  }

  removeAttribute(name) {
    this._attrs.delete(name);
    if (name === 'style') {
      this.style._clear();
    }
  }

  setAttributeNS(ns, qualifiedName, value) {
    const localName = qualifiedName.includes(':') ? qualifiedName.split(':')[1] : qualifiedName;
    const str = String(value);
    this._nsAttrs.set(`${ns}|${localName}`, { ns, qualifiedName, localName, value: str });
    this._attrs.set(qualifiedName, str);
  }

  getAttributeNS(ns, localName) {
    const entry = this._nsAttrs.get(`${ns}|${localName}`);
    return entry ? entry.value : null;
  }

  removeAttributeNS(ns, localName) {
    const entry = this._nsAttrs.get(`${ns}|${localName}`);
    if (entry) {
      this._attrs.delete(entry.qualifiedName);
      this._nsAttrs.delete(`${ns}|${localName}`);
    }
  }

  insertBefore(node, refNode = null) {
    this.insertBeforeCount++;
    // Simulate real browser behavior: moving an element containing activeElement blurs focus!
    const doc = this.ownerDocument;
    if (node.parentNode && doc && doc.activeElement && containsNode(node, doc.activeElement)) {
      doc.activeElement = null;
    }
    if (node.parentNode) {
      const oldIdx = node.parentNode.childNodes.indexOf(node);
      if (oldIdx !== -1) node.parentNode.childNodes.splice(oldIdx, 1);
    }
    node.parentNode = this;
    if (refNode === null || refNode === undefined) {
      this.childNodes.push(node);
    } else {
      const refIdx = this.childNodes.indexOf(refNode);
      if (refIdx === -1) {
        this.childNodes.push(node);
      } else {
        this.childNodes.splice(refIdx, 0, node);
      }
    }
    return node;
  }

  appendChild(node) {
    return this.insertBefore(node, null);
  }

  removeChild(node) {
    const idx = this.childNodes.indexOf(node);
    if (idx === -1) return node;
    const doc = this.ownerDocument;
    if (doc && doc.activeElement && containsNode(node, doc.activeElement)) {
      doc.activeElement = null;
    }
    this.childNodes.splice(idx, 1);
    node.parentNode = null;
    return node;
  }

  focus() {
    if (this.ownerDocument) {
      this.ownerDocument.activeElement = this;
    }
  }

  blur() {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = null;
    }
  }

  addEventListener(type, fn, capture = false) {
    const cap = Boolean(capture);
    if (!this._listeners.some((l) => l.type === type && l.fn === fn && l.capture === cap)) {
      this._listeners.push({ type, fn, capture: cap });
    }
  }

  removeEventListener(type, fn, capture = false) {
    const cap = Boolean(capture);
    const idx = this._listeners.findIndex((l) => l.type === type && l.fn === fn && l.capture === cap);
    if (idx !== -1) {
      this._listeners.splice(idx, 1);
    }
  }

  dispatchEvent(evt) {
    const eventObj = typeof evt === 'string'
      ? { type: evt, target: this, currentTarget: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }
      : Object.assign(evt, { target: evt.target ?? this, currentTarget: this });
    const matching = this._listeners.filter((l) => l.type === eventObj.type);
    for (const l of matching) {
      l.fn(eventObj);
    }
    return !eventObj.defaultPrevented;
  }

  get listenerCount() {
    return this._listeners.length;
  }

  querySelectorAll(selector) {
    const results = [];
    const match = (el) => {
      if (selector.startsWith('#')) {
        return el.getAttribute('id') === selector.slice(1);
      }
      if (selector.startsWith('.')) {
        const cls = (el.getAttribute('class') ?? '').split(/\s+/);
        return cls.includes(selector.slice(1));
      }
      return el.localName === selector.toLowerCase();
    };
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (match(child)) results.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return results;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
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

  getElementById(id) {
    const target = String(id);
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (child.getAttribute('id') === target) return child;
          const found = walk(child);
          if (found) return found;
        }
      }
      return null;
    };
    return walk(this.documentElement);
  }

  querySelector(selector) {
    return this.documentElement.querySelector(selector);
  }

  querySelectorAll(selector) {
    return this.documentElement.querySelectorAll(selector);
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

/**
 * Parse simple SSR HTML strings into MockElement / MockTextNode trees for hydration testing.
 * Mirrors HTML parser behavior by merging adjacent text segments into a single MockTextNode.
 */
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
