// @ts-check
/**
 * Fast, cached htm-style tagged template compiler targeting `h()` and `Fragment`.
 * Zero external dependencies.
 */

import { h, Fragment } from './vdom.js';

/**
 * HTML void elements that self-close automatically without `/>`.
 */
const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

/**
 * Cache compiled template AST per TemplateStringsArray reference.
 * @type {WeakMap<TemplateStringsArray, TemplateNode[]>}
 */
const TEMPLATE_CACHE = new WeakMap();

/**
 * @typedef {{ kind: 'text', value: string }} TextNode
 * @typedef {{ kind: 'expr', index: number }} ExprNode
 * @typedef {{ kind: 'spread', index: number }} SpreadProp
 * @typedef {{ kind: 'static', name: string, value: string | boolean }} StaticProp
 * @typedef {{ kind: 'dynamic', name: string, index: number }} DynamicProp
 * @typedef {{ kind: 'interp', name: string, parts: Array<string | number> }} InterpProp
 * @typedef {SpreadProp | StaticProp | DynamicProp | InterpProp} PropSpec
 * @typedef {{ kind: 'element', tag: string | number | null, props: PropSpec[], children: TemplateNode[] }} ElementNode
 * @typedef {TextNode | ExprNode | ElementNode} TemplateNode
 */

/**
 * Normalize whitespace inside static text segments (JSX/htm style):
 * - Preserves inline spaces (`Hello ${name}`, `${a} ${b}`, `<a>1</a> <a>2</a>`).
 * - Collapses multiline indentation between tags/lines cleanly.
 * - Preserves whitespace verbatim inside `<pre>`.
 * @param {string} raw
 * @param {boolean} preserveWhitespace
 * @param {boolean} afterTag
 * @param {boolean} beforeTag
 * @returns {string}
 */
function normalizeText(raw, preserveWhitespace, afterTag, beforeTag) {
  if (!raw) return '';
  if (preserveWhitespace) return raw;
  if (!raw.includes('\n') && !raw.includes('\r')) {
    return raw;
  }
  // Pure whitespace containing a newline between two tags -> drop completely
  if (afterTag && beforeTag && /^\s+$/.test(raw)) {
    return '';
  }
  let text = raw;
  if (afterTag) {
    text = text.replace(/^[ \t]*[\r\n]\s*/, '');
  }
  if (beforeTag) {
    text = text.replace(/\s*[\r\n][ \t]*$/, '');
  }
  // Collapse remaining interior newlines + indentation into a single space
  text = text.replace(/\s*[\r\n]\s*/g, ' ');
  return text;
}

/**
 * Compile a tagged template's static string array into a reusable AST.
 * @param {TemplateStringsArray} statics
 * @returns {TemplateNode[]}
 */
function compileTemplate(statics) {
  /** @type {ElementNode} */
  const root = { kind: 'element', tag: null, props: [], children: [] };
  /** @type {ElementNode[]} */
  const stack = [root];

  let chunkIdx = 0;
  let pos = 0;
  const numChunks = statics.length;

  /** @returns {ElementNode} */
  const current = () => stack[stack.length - 1];

  /** @returns {boolean} */
  const inPreserveWhitespace = () => {
    for (let i = stack.length - 1; i >= 1; i--) {
      const tag = stack[i].tag;
      if (typeof tag === 'string') {
        const lower = tag.toLowerCase();
        if (lower === 'pre' || lower === 'textarea') return true;
      }
    }
    return false;
  };

  /** @returns {boolean} */
  const isAtHole = () => pos === statics[chunkIdx].length && chunkIdx < numChunks - 1;

  /** @returns {boolean} */
  const isAtEnd = () => chunkIdx >= numChunks || (chunkIdx === numChunks - 1 && pos >= statics[chunkIdx].length);

  /** Consume a dynamic interpolation hole and return its value index. */
  const consumeHole = () => {
    const idx = chunkIdx;
    chunkIdx++;
    pos = 0;
    return idx;
  };

  const skipWhitespace = () => {
    const str = statics[chunkIdx];
    while (pos < str.length) {
      const ch = str.charCodeAt(pos);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12) {
        pos++;
      } else {
        break;
      }
    }
  };

  /** Skip HTML comment starting right after `<!--`. */
  const skipComment = () => {
    while (chunkIdx < numChunks) {
      const str = statics[chunkIdx];
      const endIdx = str.indexOf('-->', pos);
      if (endIdx !== -1) {
        pos = endIdx + 3;
        return;
      }
      if (chunkIdx < numChunks - 1) {
        chunkIdx++;
        pos = 0;
      } else {
        pos = str.length;
        return;
      }
    }
  };

  /**
   * Push normalized static text to the current element.
   * @param {string} raw
   * @param {boolean} afterTag
   * @param {boolean} beforeTag
   */
  const pushText = (raw, afterTag, beforeTag) => {
    const text = normalizeText(raw, inPreserveWhitespace(), afterTag, beforeTag);
    if (text.length > 0) {
      current().children.push({ kind: 'text', value: text });
    }
  };

  let lastWasTag = true;

  while (!isAtEnd()) {
    const str = statics[chunkIdx];

    if (pos === str.length) {
      if (chunkIdx < numChunks - 1) {
        const exprIdx = consumeHole();
        current().children.push({ kind: 'expr', index: exprIdx });
        lastWasTag = false;
        continue;
      }
      break;
    }

    const lt = str.indexOf('<', pos);
    if (lt === -1) {
      const raw = str.slice(pos);
      pos = str.length;
      const beforeTag = chunkIdx === numChunks - 1;
      pushText(raw, lastWasTag, beforeTag);
      lastWasTag = false;
      continue;
    }

    // Check whether `<` actually starts a tag, closing tag, fragment, comment, or dynamic tag.
    const nextPos = lt + 1;
    const atHoleAfterLt = nextPos === str.length && chunkIdx < numChunks - 1;
    const nextChar = nextPos < str.length ? str[nextPos] : '';
    const isCommentStart = nextChar === '!' && str.startsWith('!--', nextPos);
    const isTagStart =
      atHoleAfterLt ||
      nextChar === '/' ||
      nextChar === '>' ||
      isCommentStart ||
      (nextChar >= 'a' && nextChar <= 'z') ||
      (nextChar >= 'A' && nextChar <= 'Z');

    if (!isTagStart) {
      // Literal `<` in text (e.g. `1 < 2`)
      const raw = str.slice(pos, lt + 1);
      pos = lt + 1;
      pushText(raw, lastWasTag, false);
      lastWasTag = false;
      continue;
    }

    // Flush any text before `<`
    if (lt > pos) {
      pushText(str.slice(pos, lt), lastWasTag, true);
    }
    pos = lt + 1;

    // 1. Comment `<!-- ... -->`
    if (str.startsWith('!--', pos)) {
      pos += 3;
      skipComment();
      lastWasTag = true;
      continue;
    }

    // 2. Fragment shorthand `<>`
    if (pos < str.length && str[pos] === '>') {
      pos++;
      /** @type {ElementNode} */
      const fragNode = { kind: 'element', tag: null, props: [], children: [] };
      current().children.push(fragNode);
      stack.push(fragNode);
      lastWasTag = true;
      continue;
    }

    // 3. Closing tag: `</tag>`, `<//>`, `</>`, `</${Comp}>`
    if (pos < str.length && str[pos] === '/') {
      pos++;
      // Handle `<//>`
      if (pos < str.length && str[pos] === '/') {
        pos++;
      }
      // Handle dynamic closing tag `</${Comp}>`
      if (isAtHole()) {
        consumeHole();
      }
      // Advance past closing tag name and `>`
      const closeStr = statics[chunkIdx];
      const gt = closeStr.indexOf('>', pos);
      let closeTagName = '';
      if (gt !== -1) {
        closeTagName = closeStr.slice(pos, gt).trim();
        pos = gt + 1;
      } else {
        pos = closeStr.length;
      }

      if (stack.length > 1) {
        if (!closeTagName) {
          // `<//>`, `</>`, or `</${Comp}>` pops the top element
          stack.pop();
        } else {
          // Find matching open tag (defensive against mismatched/extra closing tags)
          let matchIdx = -1;
          for (let i = stack.length - 1; i >= 1; i--) {
            if (stack[i].tag === closeTagName) {
              matchIdx = i;
              break;
            }
          }
          if (matchIdx !== -1) {
            stack.length = matchIdx;
          }
        }
      }
      lastWasTag = true;
      continue;
    }

    // 4. Opening tag: `<div ...>` or `<${Comp} ...>`
    /** @type {string | number} */
    let tag;
    if (isAtHole()) {
      tag = consumeHole();
    } else {
      const start = pos;
      while (pos < str.length) {
        const ch = str[pos];
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '/' || ch === '>') {
          break;
        }
        pos++;
      }
      tag = str.slice(start, pos);
    }

    /** @type {PropSpec[]} */
    const props = [];
    let selfClosing = false;

    // Parse attributes until `>` or `/>`
    while (!isAtEnd()) {
      skipWhitespace();
      if (isAtEnd()) break;

      const curStr = statics[chunkIdx];

      // Check self-closing `/>`
      if (pos < curStr.length && curStr[pos] === '/') {
        if (pos + 1 < curStr.length && curStr[pos + 1] === '>') {
          pos += 2;
          selfClosing = true;
          break;
        }
        pos++;
        continue;
      }

      // Check end of opening tag `>`
      if (pos < curStr.length && curStr[pos] === '>') {
        pos++;
        break;
      }

      // Check spread prop `...${obj}`
      if (curStr.startsWith('...', pos)) {
        pos += 3;
        if (isAtHole()) {
          const spreadIdx = consumeHole();
          props.push({ kind: 'spread', index: spreadIdx });
          continue;
        }
      }

      // Stray hole in attribute position (ignore gracefully)
      if (isAtHole()) {
        consumeHole();
        continue;
      }

      // Parse attribute name
      const nameStart = pos;
      while (pos < curStr.length) {
        const ch = curStr[pos];
        if (
          ch === '=' ||
          ch === ' ' ||
          ch === '\t' ||
          ch === '\n' ||
          ch === '\r' ||
          ch === '/' ||
          ch === '>' ||
          ch === '"' ||
          ch === "'"
        ) {
          break;
        }
        pos++;
      }
      const attrName = curStr.slice(nameStart, pos);
      if (!attrName) {
        pos++;
        continue;
      }

      skipWhitespace();

      // Check for `=`
      if (pos < statics[chunkIdx].length && statics[chunkIdx][pos] === '=') {
        pos++;
        skipWhitespace();

        const valStr = statics[chunkIdx];
        const quote = pos < valStr.length ? valStr[pos] : '';

        if (quote === '"' || quote === "'") {
          // Quoted attribute value (static, single dynamic, or interpolated)
          pos++;
          /** @type {Array<string | number>} */
          const parts = [];
          while (!isAtEnd()) {
            const s = statics[chunkIdx];
            const endQuote = s.indexOf(quote, pos);
            if (endQuote !== -1) {
              if (endQuote > pos) {
                parts.push(s.slice(pos, endQuote));
              }
              pos = endQuote + 1;
              break;
            }
            if (pos < s.length) {
              parts.push(s.slice(pos));
            }
            pos = s.length;
            if (isAtHole()) {
              parts.push(consumeHole());
            } else {
              break;
            }
          }

          if (parts.length === 0) {
            props.push({ kind: 'static', name: attrName, value: '' });
          } else if (parts.length === 1 && typeof parts[0] === 'string') {
            props.push({ kind: 'static', name: attrName, value: parts[0] });
          } else if (parts.length === 1 && typeof parts[0] === 'number') {
            props.push({ kind: 'dynamic', name: attrName, index: parts[0] });
          } else {
            props.push({ kind: 'interp', name: attrName, parts });
          }
        } else {
          // Unquoted attribute value (dynamic `${v}`, static `text`, or mixed `/orders/${id}`)
          /** @type {Array<string | number>} */
          const parts = [];
          while (!isAtEnd()) {
            if (isAtHole()) {
              parts.push(consumeHole());
              // Check if immediately followed by another unquoted char (e.g. `id=${a}-item`)
              const nextS = statics[chunkIdx];
              if (pos < nextS.length) {
                const c = nextS[pos];
                if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '>' || (c === '/' && nextS[pos + 1] === '>')) {
                  break;
                }
              }
              continue;
            }
            const s = statics[chunkIdx];
            const partStart = pos;
            while (pos < s.length) {
              const c = s[pos];
              if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '>') {
                break;
              }
              if (c === '/' && s[pos + 1] === '>') {
                break;
              }
              pos++;
            }
            if (pos > partStart) {
              parts.push(s.slice(partStart, pos));
            }
            if (!isAtHole()) {
              break;
            }
          }

          if (parts.length === 0) {
            props.push({ kind: 'static', name: attrName, value: '' });
          } else if (parts.length === 1 && typeof parts[0] === 'string') {
            props.push({ kind: 'static', name: attrName, value: parts[0] });
          } else if (parts.length === 1 && typeof parts[0] === 'number') {
            props.push({ kind: 'dynamic', name: attrName, index: parts[0] });
          } else {
            props.push({ kind: 'interp', name: attrName, parts });
          }
        }
      } else {
        // Boolean attribute (e.g. `disabled`, `checked`)
        props.push({ kind: 'static', name: attrName, value: true });
      }
    }

    /** @type {ElementNode} */
    const elNode = { kind: 'element', tag, props, children: [] };
    current().children.push(elNode);

    const isVoid = typeof tag === 'string' && VOID_ELEMENTS.has(tag.toLowerCase());
    if (!selfClosing && !isVoid) {
      stack.push(elNode);
    }
    lastWasTag = true;
  }

  return root.children;
}

/**
 * Evaluate a compiled AST node against runtime template values.
 * @param {TemplateNode} node
 * @param {unknown[]} values
 * @returns {any}
 */
function evaluateNode(node, values) {
  if (node.kind === 'text') {
    return node.value;
  }
  if (node.kind === 'expr') {
    return values[node.index];
  }

  const tag = node.tag === null ? Fragment : typeof node.tag === 'number' ? values[node.tag] : node.tag;

  /** @type {Record<string, any> | null} */
  let props = null;
  if (node.props.length > 0) {
    props = {};
    for (let i = 0; i < node.props.length; i++) {
      const spec = node.props[i];
      if (spec.kind === 'static') {
        props[spec.name] = spec.value;
      } else if (spec.kind === 'dynamic') {
        props[spec.name] = values[spec.index];
      } else if (spec.kind === 'spread') {
        const src = values[spec.index];
        if (src && typeof src === 'object') {
          Object.assign(props, src);
        }
      } else {
        let out = '';
        for (let j = 0; j < spec.parts.length; j++) {
          const part = spec.parts[j];
          if (typeof part === 'string') {
            out += part;
          } else {
            const val = values[part];
            if (val !== null && val !== undefined && val !== false) {
              out += String(val);
            }
          }
        }
        props[spec.name] = out;
      }
    }
  }

  if (node.children.length === 0) {
    return h(/** @type {any} */ (tag), props);
  }
  const children = new Array(node.children.length);
  for (let i = 0; i < node.children.length; i++) {
    children[i] = evaluateNode(node.children[i], values);
  }
  return h(/** @type {any} */ (tag), props, ...children);
}

/**
 * Tagged template literal compiling HTML-like syntax directly into `h()` VNodes.
 * Template AST is cached per call site (`TemplateStringsArray`).
 * @param {TemplateStringsArray} statics
 * @param {...unknown} values
 * @returns {any}
 */
export function html(statics, ...values) {
  let ast = TEMPLATE_CACHE.get(statics);
  if (!ast) {
    ast = compileTemplate(statics);
    TEMPLATE_CACHE.set(statics, ast);
  }
  if (ast.length === 0) return null;
  if (ast.length === 1) return evaluateNode(ast[0], values);
  const children = new Array(ast.length);
  for (let i = 0; i < ast.length; i++) {
    children[i] = evaluateNode(ast[i], values);
  }
  return h(Fragment, null, ...children);
}
