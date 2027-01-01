// @ts-check
/**
 * Zero-dependency TypeScript decorator & constructor parameter-type compiler
 * for `@nulweld/server` and `@nulweld/orm`.
 *
 * Real lexer + recursive-descent class/decorator lowering, followed by Node's
 * built-in `stripTypeScriptTypes` (`mode: 'strip'`).
 * Zero external dependencies, zero `eval` / `new Function`.
 */

import { stripTypeScriptTypes } from 'node:module';

// ---------------------------------------------------------------------------
// Lexer Tables & Character Utilities
// ---------------------------------------------------------------------------

/** Keywords after which a regex literal `/` can start an expression operand.
 * Note: contextual `of` is ONLY tagged `type: 'keyword'` by `JsLexState` inside a `for (...)` header.
 */
const EXPR_START_KEYWORDS = new Set([
  'return', 'yield', 'await', 'throw', 'case', 'default', 'else', 'do',
  'in', 'of', 'instanceof', 'typeof', 'void', 'delete', 'new', 'extends',
]);

/** Control-flow keywords whose `(...)` header can precede a statement/expression directly. */
const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

/** All JS/TS keywords recognized as `type: 'keyword'` by `JsLexState` (excluding contextual `of`). */
const LEX_KEYWORDS = new Set([
  'return', 'yield', 'await', 'throw', 'case', 'default', 'else', 'do',
  'in', 'instanceof', 'typeof', 'void', 'delete', 'new', 'extends',
  'if', 'while', 'for', 'with', 'switch', 'catch', 'try', 'finally',
  'const', 'let', 'var', 'export', 'import', 'class', 'function', 'async',
  'break', 'continue', 'debugger', 'as', 'satisfies',
]);

/** Pure string or number literal computed property key (safe to evaluate without hoisting). */
const PURE_LITERAL_KEY_RE = /^(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|\d+(?:\.\d+)?)$/;

/** Punctuators after which a regex literal `/` can start an expression operand. */
const EXPR_START_PUNCTS = new Set([
  '(', '[', '{', ',', ':', '?', '=', '=>', ';',
  '&&', '||', '??', '!', '~',
  '+', '-', '*', '/', '%', '**',
  '|', '&', '^', '==', '!=', '===', '!==',
  '<', '>', '<=', '>=', '<<', '>>', '>>>',
  '+=', '-=', '*=', '/=', '%=', '**=',
  '&&=', '||=', '??=', '&=', '|=', '^=', '<<=', '>>=', '>>>=',
  '...',
]);

/** Punctuators after which `class` / `@Dec class` begins a class expression (not declaration). */
const CLASS_EXPR_PREV_PUNCTS = new Set([
  '=', '(', '[', ',', ':', '?', '=>', '&&', '||', '??', '!', '~',
  '+', '-', '*', '/', '%', '**', '|', '&', '^', '==', '!=', '===', '!==',
  '+=', '-=', '*=', '/=', '%=', '**=', '&&=', '||=', '??=', '...',
]);

/** Keywords after which `class` / `@Dec class` begins a class expression (not declaration). */
const CLASS_EXPR_PREV_KEYWORDS = new Set([
  'return', 'yield', 'await', 'throw', 'new', 'extends', 'in', 'of', 'typeof', 'void', 'delete',
]);

/** Multi-character punctuators ordered longest-first. */
const MULTI_PUNCTS = [
  '>>>=', '===', '!==', '>>>', '<<=', '>>=', '**=', '&&=', '||=', '??=', '...',
  '=>', '<=', '>=', '==', '!=', '&&', '||', '??', '?.', '++', '--',
  '<<', '>>', '**', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
];

/** Class member modifier keywords (disambiguated via lookahead). */
const MEMBER_MODIFIERS = new Set([
  'public', 'private', 'protected', 'readonly', 'static',
  'abstract', 'override', 'declare', 'accessor', 'async', 'get', 'set',
]);

/** Constructor parameter property modifiers. */
const PARAM_PROP_MODIFIERS = new Set([
  'public', 'private', 'protected', 'readonly', 'override',
]);

/** TypeScript primitives & non-runtime utility/global interfaces excluded from `__nulweldParamTypes`. */
const NON_RUNTIME_TYPES = new Set([
  // TS primitives & special types
  'string', 'number', 'boolean', 'bigint', 'symbol', 'void', 'never',
  'unknown', 'any', 'object', 'null', 'undefined', 'true', 'false', 'this',
  // TS built-in type-only utilities & interfaces
  'Partial', 'Required', 'Readonly', 'Record', 'Pick', 'Omit', 'Exclude',
  'Extract', 'NonNullable', 'Parameters', 'ConstructorParameters', 'ReturnType',
  'InstanceType', 'ThisParameterType', 'OmitThisParameter', 'ThisType',
  'Awaited', 'Uppercase', 'Lowercase', 'Capitalize', 'Uncapitalize', 'NoInfer',
  'PromiseLike', 'ArrayLike', 'Iterable', 'AsyncIterable', 'Iterator',
  'AsyncIterator', 'IterableIterator', 'AsyncIterableIterator', 'Generator',
  'AsyncGenerator', 'ReadonlyArray', 'ReadonlyMap', 'ReadonlySet', 'PropertyKey',
  'IteratorResult', 'IteratorYieldResult', 'IteratorReturnResult',
  'Disposable', 'AsyncDisposable', 'TemplateStringsArray', 'IArguments',
  'ImportMeta', 'CallableFunction', 'NewableFunction', 'ConcatArray', 'FlatArray',
  'PropertyDescriptor', 'PropertyDescriptorMap', 'TypedPropertyDescriptor',
  'ClassDecorator', 'PropertyDecorator', 'MethodDecorator', 'ParameterDecorator',
  'PromiseConstructorLike', 'ArrayBufferView', 'ArrayBufferLike', 'BufferSource',
  // Standard Web / Fetch / Node global type-only interfaces (no runtime constructor)
  'RequestInit', 'ResponseInit', 'HeadersInit', 'BodyInit', 'RequestInfo',
  'ErrorOptions', 'EventInit', 'EventListener', 'EventListenerObject',
  'EventListenerOrEventListenerObject', 'AddEventListenerOptions', 'EventListenerOptions',
  'TextDecodeOptions', 'TextDecoderOptions', 'QueuingStrategy',
  'UnderlyingSource', 'UnderlyingSink', 'Transformer', 'StreamPipeOptions',
  'URLSearchParamsInit', 'CryptoKeyPair', 'JsonWebKey',
  'RsaHashedKeyGenParams', 'EcKeyGenParams', 'KeyFormat', 'KeyUsage', 'AlgorithmIdentifier',
]);

const VALID_TYPE_PATH_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/;
const INJECT_DECORATOR_RE = /^(?:[A-Za-z_$][A-Za-z0-9_$]*\.)*Inject\s*(?:<[^>]*>)?\s*\(/;

/**
 * @param {number} code
 */
function isIdentStart(code) {
  return (
    (code >= 65 && code <= 90) ||  // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 ||                 // _
    code === 36 ||                 // $
    (code >= 128 && code !== 0xfeff && code !== 0x2028 && code !== 0x2029)
  );
}

/**
 * @param {number} code
 */
function isIdentPart(code) {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

/**
 * @param {number} code
 */
function isWhitespace(code) {
  return (
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 13 ||
    code === 11 ||
    code === 12 ||
    code === 0xfeff ||
    code === 0x2028 ||
    code === 0x2029
  );
}

/**
 * Recognize all four ECMAScript LineTerminator code units: `\n`, `\r`, `\u2028`, `\u2029`.
 * @param {number} code
 */
function isLineBreak(code) {
  return code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
}

/**
 * Compute 1-based `{ line, col }` for a character offset in `source`.
 * @param {string} source
 * @param {number} offset
 * @returns {{ line: number, col: number }}
 */
function getLineCol(source, offset) {
  let line = 1;
  let lastLineStart = 0;
  const limit = Math.min(offset, source.length);
  for (let i = 0; i < limit; i++) {
    const ch = source.charCodeAt(i);
    if (ch === 10 || ch === 0x2028 || ch === 0x2029) {
      line++;
      lastLineStart = i + 1;
    } else if (ch === 13) {
      if (i + 1 < limit && source.charCodeAt(i + 1) === 10) i++;
      line++;
      lastLineStart = i + 1;
    }
  }
  return { line, col: limit - lastLineStart + 1 };
}

/**
 * Return a string containing only the `\n` characters present in `text` so line numbers stay intact.
 * @param {string} text
 * @returns {string}
 */
function preserveNewlines(text) {
  let nl = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 10 || ch === 0x2028 || ch === 0x2029) nl += '\n';
    else if (ch === 13) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) i++;
      nl += '\n';
    }
  }
  return nl;
}

/**
 * Check if `src.slice(start, end)` contains any line break.
 * @param {string} src
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
function hasNewlineBetween(src, start, end) {
  for (let i = start; i < end; i++) {
    if (isLineBreak(src.charCodeAt(i))) return true;
  }
  return false;
}

/**
 * Skip a single- or double-quoted string starting at `p`.
 * @param {string} src
 * @param {number} p
 * @param {number} [end]
 * @returns {number}
 */
function skipString(src, p, end = src.length) {
  const quote = src.charCodeAt(p);
  p++;
  while (p < end) {
    const ch = src.charCodeAt(p);
    if (ch === 92) { // \
      p += 2;
      continue;
    }
    if (ch === quote) return p + 1;
    p++;
  }
  return end;
}

/**
 * Skip a regex literal starting at `/` at index `p`.
 * @param {string} src
 * @param {number} p
 * @param {number} [end]
 * @returns {number}
 */
function skipRegex(src, p, end = src.length) {
  p++; // consume opening /
  let inClass = false;
  while (p < end) {
    const ch = src.charCodeAt(p);
    if (ch === 92) {
      p += 2;
      continue;
    }
    if (isLineBreak(ch)) break;
    if (ch === 91) inClass = true;
    else if (ch === 93) inClass = false;
    else if (ch === 47 && !inClass) {
      p++;
      while (p < end && isIdentPart(src.charCodeAt(p))) p++;
      return p;
    }
    p++;
  }
  return p;
}

/**
 * Skip a template literal starting at `` ` `` at index `p`, balancing nested `${...}`.
 * @param {string} src
 * @param {number} p
 * @param {number} [end]
 * @returns {number}
 */
function skipTemplate(src, p, end = src.length) {
  p++; // consume opening `
  while (p < end) {
    const ch = src.charCodeAt(p);
    if (ch === 92) {
      p += 2;
      continue;
    }
    if (ch === 96) return p + 1;
    if (ch === 36 && p + 1 < end && src.charCodeAt(p + 1) === 123) { // ${
      const afterExpr = scanBalanced(src, p + 1, 123, 125, end, 'expr');
      if (afterExpr === -1) return end;
      p = afterExpr;
      continue;
    }
    p++;
  }
  return end;
}

/**
 * Skip whitespace and JS comments starting at `p`.
 * @param {string} src
 * @param {number} p
 * @param {number} [end]
 * @returns {number}
 */
function skipWsAndComments(src, p, end = src.length) {
  while (p < end) {
    const ch = src.charCodeAt(p);
    if (isWhitespace(ch)) {
      p++;
      continue;
    }
    if (ch === 47 && p + 1 < end) {
      const next = src.charCodeAt(p + 1);
      if (next === 47) { // //
        p += 2;
        while (p < end && !isLineBreak(src.charCodeAt(p))) p++;
        continue;
      }
      if (next === 42) { // /* ... */
        p += 2;
        while (p + 1 < end && !(src.charCodeAt(p) === 42 && src.charCodeAt(p + 1) === 47)) p++;
        p = Math.min(p + 2, end);
        continue;
      }
    }
    break;
  }
  return p;
}

/** Keywords that trigger JS restricted-production ASI immediately on a following newline. */
const RESTRICTED_ASI_KEYWORDS = new Set(['return', 'throw', 'break', 'continue', 'yield']);

/** Keywords that start/continue a statement or expression and never end a statement before a newline. */
const NON_STMT_END_KEYWORDS = new Set([
  'const', 'let', 'var', 'if', 'else', 'for', 'while', 'do', 'switch', 'case',
  'default', 'try', 'catch', 'finally', 'new', 'typeof', 'void', 'delete',
  'in', 'of', 'instanceof', 'await', 'import', 'export', 'class', 'function',
  'async', 'extends', 'implements', 'as', 'satisfies',
]);

/** Punctuators that continue the previous expression across a newline inside a block. */
const CONTINUES_PREV_PUNCTS = new Set([
  ';', '{', ',', ':', '(', '[', '=>', '?', '=', '.', '?.', '!', '~', '...',
  '+', '-', '*', '/', '%', '**', '&', '|', '^', '&&', '||', '??',
  '==', '!=', '===', '!==', '<', '>', '<=', '>=', '<<', '>>', '>>>',
  '+=', '-=', '*=', '/=', '%=', '**=', '&&=', '||=', '??=', '&=', '|=', '^=', '<<=', '>>=', '>>>=',
]);

/** Keywords that can continue a previous expression/statement on the next line without `;`. */
const CONTINUES_NEXT_KEYWORDS = new Set([
  'else', 'catch', 'finally', 'in', 'instanceof', 'as', 'satisfies',
]);

/**
 * Shared JS/TS lexical context tracker for accurate:
 * - regex literal vs division `/` disambiguation (contextual `of`, `}` after block vs object/fn/class expr, postfix `!`)
 * - statement vs expression `:` disambiguation (`case x:`, `default:`, `lbl:` vs `{ k: v }` / `a ? b : c`)
 * - class/function declaration vs expression disambiguation
 * - template `${ ... }` interpolation nesting
 */
class JsLexState {
  /**
   * @param {'block' | 'expr' | 'class'} [initialKind='block']
   */
  constructor(initialKind = 'block') {
    /** @type {{ type: string, value: string, parenKind?: string, closedKind?: string, colonKind?: string, postfixBang?: boolean }} */
    this.prev = { type: 'start', value: '' };
    this.hadNewline = false;

    const rootKind = initialKind === 'expr' ? 'expr' : 'block';
    this.rootFrame = {
      delim: 'root',
      kind: rootKind,
      isStmtBlock: initialKind === 'block',
      isTypeLiteral: false,
      isTemplate: false,
      isClassBody: initialKind === 'class',
      hasSemi: false,
      fnIsExpr: false,
      ternaryDepth: 0,
      inCaseClause: false,
    };

    /** @type {Array<{ delim: string, kind: string, isStmtBlock: boolean, isTypeLiteral: boolean, isTemplate: boolean, isClassBody: boolean, hasSemi: boolean, fnIsExpr: boolean, ternaryDepth: number, inCaseClause: boolean }>} */
    this.stack = [];

    /** @type {{ isExpr: boolean, stackDepth: number, afterParams: boolean, inReturnType: boolean, typeComplete: boolean } | null} */
    this.pendingFunc = null;
    /** @type {{ isExpr: boolean, stackDepth: number } | null} */
    this.pendingClass = null;

    this.prevWasFor = false;
    this.prevWasAsync = false;
    this.beforeAsyncExprCtx = false;
    this.prevWasExport = false;
    this.prevIdentStartedStmt = false;
  }

  noteNewline() {
    this.hadNewline = true;
  }

  topFrame() {
    return this.stack.length > 0 ? this.stack[this.stack.length - 1] : this.rootFrame;
  }

  isInsideClassBody() {
    const top = this.topFrame();
    return Boolean(top.isClassBody);
  }

  hasTypeLiteralAncestor() {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      if (this.stack[i].isTypeLiteral) return true;
    }
    return false;
  }

  prevCanEndStatement() {
    const prev = this.prev;
    if (
      prev.type === 'ident' ||
      prev.type === 'number' ||
      prev.type === 'string' ||
      prev.type === 'template' ||
      prev.type === 'regex'
    ) {
      return true;
    }
    if (prev.type === 'keyword') {
      return !NON_STMT_END_KEYWORDS.has(prev.value);
    }
    if (prev.type === 'punct') {
      if (prev.value === ')') {
        return (
          prev.parenKind !== 'control' &&
          prev.parenKind !== 'for' &&
          prev.parenKind !== 'switch' &&
          prev.parenKind !== 'catch'
        );
      }
      if (prev.value === ']' || prev.value === '++' || prev.value === '--') return true;
      if (prev.value === '!' && prev.postfixBang) return true;
      if (prev.value === '}') return prev.closedKind === 'expr';
      return !CONTINUES_PREV_PUNCTS.has(prev.value);
    }
    return false;
  }

  isAtStatementStart() {
    const top = this.topFrame();
    if (top.isClassBody) return false;
    if (top.delim !== 'root' && top.delim !== '{') return false;
    if (!top.isStmtBlock) return false;
    const prev = this.prev;
    if (prev.type === 'start') return true;
    if (prev.type === 'punct') {
      if (prev.value === ';' || prev.value === '{') return true;
      if (prev.value === '}' && prev.closedKind === 'block') return true;
      if (prev.value === ':' && prev.colonKind === 'stmt') return true;
      if (prev.value === ')' && (prev.parenKind === 'control' || prev.parenKind === 'for')) return true;
    }
    if (prev.type === 'keyword' && (prev.value === 'else' || prev.value === 'do')) return true;
    if (this.hadNewline && this.prevCanEndStatement()) return true;
    return false;
  }

  /**
   * Whether a `class`, `function`, or `@Dec class` starting at the current position
   * is in an expression context rather than a statement/declaration context.
   * @returns {boolean}
   */
  isExprContextBeforeDecl() {
    const prev = this.prev;
    if (prev.type === 'start') {
      return this.rootFrame.kind === 'expr' && this.stack.length === 0;
    }
    if (prev.type === 'keyword') {
      if (this.hadNewline && RESTRICTED_ASI_KEYWORDS.has(prev.value)) {
        return false;
      }
      return CLASS_EXPR_PREV_KEYWORDS.has(prev.value);
    }
    if (prev.type === 'punct') {
      if (prev.value === ':') {
        return prev.colonKind !== 'stmt';
      }
      if (prev.value === '!' && prev.postfixBang) {
        return false;
      }
      return CLASS_EXPR_PREV_PUNCTS.has(prev.value);
    }
    return false;
  }

  /**
   * Whether a `/` at the current position begins a RegExp literal (true) rather than division (false).
   * @returns {boolean}
   */
  canStartRegex() {
    const prev = this.prev;
    if (prev.type === 'start') return true;
    if (prev.type === 'keyword') {
      return EXPR_START_KEYWORDS.has(prev.value);
    }
    if (prev.type === 'punct') {
      if (prev.value === ')') {
        return prev.parenKind === 'control' || prev.parenKind === 'for';
      }
      if (prev.value === '}') {
        return prev.closedKind === 'block';
      }
      if (prev.value === '!' && prev.postfixBang) {
        return false;
      }
      return EXPR_START_PUNCTS.has(prev.value);
    }
    return false;
  }

  /**
   * Record a non-identifier literal (`string`, `template`, `regex`, `number`).
   * @param {string} type
   */
  onLiteral(type) {
    if (this.pendingFunc && this.pendingFunc.afterParams && !this.pendingFunc.inReturnType) {
      this.pendingFunc = null;
    }
    if (this.pendingFunc && this.pendingFunc.inReturnType && this.stack.length === this.pendingFunc.stackDepth) {
      this.pendingFunc.typeComplete = true;
    }
    this.prev = { type, value: '' };
    this.hadNewline = false;
    this.prevWasFor = false;
    this.prevWasAsync = false;
    this.prevWasExport = false;
    this.prevIdentStartedStmt = false;
  }

  /**
   * Record an identifier or keyword token.
   * @param {string} word
   * @param {boolean} isProp
   */
  onIdent(word, isProp) {
    const top = this.topFrame();
    const prev = this.prev;

    if (isProp) {
      if (this.pendingFunc && this.pendingFunc.afterParams && !this.pendingFunc.inReturnType) {
        this.pendingFunc = null;
      }
      if (this.pendingFunc && this.pendingFunc.inReturnType && this.stack.length === this.pendingFunc.stackDepth) {
        this.pendingFunc.typeComplete = true;
      }
      this.prev = { type: 'ident', value: word };
      this.hadNewline = false;
      this.prevWasFor = false;
      this.prevWasAsync = false;
      this.prevWasExport = false;
      this.prevIdentStartedStmt = false;
      return this.prev;
    }

    const startedStmt = this.isAtStatementStart();

    if (this.pendingFunc && this.pendingFunc.afterParams && !this.pendingFunc.inReturnType) {
      this.pendingFunc = null;
    }

    if (this.pendingFunc && this.pendingFunc.inReturnType && this.stack.length === this.pendingFunc.stackDepth) {
      if (this.hadNewline && this.pendingFunc.typeComplete && word !== 'extends' && word !== 'is') {
        this.pendingFunc = null;
      } else {
        this.pendingFunc.typeComplete =
          word !== 'extends' && word !== 'is' && word !== 'asserts' &&
          word !== 'keyof' && word !== 'typeof' && word !== 'readonly' && word !== 'infer';
      }
    }

    // Contextual `of`: ONLY a keyword directly inside a `for (...)` header before `;` after an LHS target
    if (word === 'of') {
      const isForOf =
        top.delim === '(' &&
        top.kind === 'for' &&
        !top.hasSemi &&
        (
          prev.type === 'ident' ||
          (prev.type === 'punct' && (prev.value === ']' || prev.value === '}' || prev.value === ')'))
        );
      this.prev = isForOf ? { type: 'keyword', value: 'of' } : { type: 'ident', value: 'of' };
      this.hadNewline = false;
      this.prevWasFor = false;
      this.prevWasAsync = false;
      this.prevWasExport = false;
      this.prevIdentStartedStmt = !isForOf && startedStmt;
      return this.prev;
    }

    if (word === 'async') {
      this.beforeAsyncExprCtx = this.isExprContextBeforeDecl();
      this.prevWasAsync = true;
      this.prevWasFor = false;
      this.prevWasExport = false;
      this.prevIdentStartedStmt = startedStmt;
      this.prev = { type: 'keyword', value: 'async' };
      this.hadNewline = false;
      return this.prev;
    }

    if (word === 'function') {
      const isExpr = (this.prevWasAsync && !this.hadNewline)
        ? this.beforeAsyncExprCtx
        : this.isExprContextBeforeDecl();
      this.pendingFunc = {
        isExpr,
        stackDepth: this.stack.length,
        afterParams: false,
        inReturnType: false,
        typeComplete: false,
      };
      this.prev = { type: 'keyword', value: 'function' };
      this.hadNewline = false;
      this.prevWasFor = false;
      this.prevWasAsync = false;
      this.prevWasExport = false;
      this.prevIdentStartedStmt = false;
      return this.prev;
    }

    if (word === 'class') {
      const isExpr = this.isExprContextBeforeDecl();
      this.pendingClass = {
        isExpr,
        stackDepth: this.stack.length,
      };
      this.prev = { type: 'keyword', value: 'class' };
      this.hadNewline = false;
      this.prevWasFor = false;
      this.prevWasAsync = false;
      this.prevWasExport = false;
      this.prevIdentStartedStmt = false;
      return this.prev;
    }

    if (word === 'for') {
      this.prevWasFor = true;
      this.prevWasAsync = false;
      this.prevWasExport = false;
      this.prevIdentStartedStmt = false;
      this.prev = { type: 'keyword', value: 'for' };
      this.hadNewline = false;
      return this.prev;
    }

    if (word === 'await') {
      // Preserve `prevWasFor` across `for await (`
      this.prevWasAsync = false;
      this.prevWasExport = false;
      this.prevIdentStartedStmt = false;
      this.prev = { type: 'keyword', value: 'await' };
      this.hadNewline = false;
      return this.prev;
    }

    if (word === 'case' || (word === 'default' && !this.prevWasExport)) {
      if ((top.delim === 'root' || top.delim === '{') && top.isStmtBlock && !top.isClassBody) {
        top.inCaseClause = true;
      }
    }

    this.prevWasExport = word === 'export';
    this.prevWasFor = false;
    this.prevWasAsync = false;

    if (LEX_KEYWORDS.has(word)) {
      this.prev = { type: 'keyword', value: word };
      this.prevIdentStartedStmt = false;
    } else {
      this.prev = { type: 'ident', value: word };
      this.prevIdentStartedStmt = startedStmt;
    }
    this.hadNewline = false;
    return this.prev;
  }

  /**
   * Record an opening `{` (or `${` when `isTemplateExpr` is true).
   * @param {boolean} [isTemplateExpr=false]
   * @param {'block' | 'expr' | 'class' | 'type' | null} [forcedKind=null]
   * @returns {'block' | 'expr'}
   */
  onOpenBrace(isTemplateExpr = false, forcedKind = null) {
    if (isTemplateExpr) {
      this.stack.push({
        delim: '{',
        kind: 'expr',
        isStmtBlock: false,
        isTypeLiteral: false,
        isTemplate: true,
        isClassBody: false,
        hasSemi: false,
        fnIsExpr: false,
        ternaryDepth: 0,
        inCaseClause: false,
      });
      this.prev = { type: 'punct', value: '{' };
      this.hadNewline = false;
      this.prevWasFor = false;
      this.prevWasAsync = false;
      this.prevWasExport = false;
      this.prevIdentStartedStmt = false;
      return 'expr';
    }

    const top = this.topFrame();
    const prev = this.prev;
    /** @type {'block' | 'expr'} */
    let kind = 'expr';
    let isStmtBlock = false;
    let isClassBody = false;
    let isTypeLiteral = false;

    if (forcedKind !== null) {
      if (forcedKind === 'class') {
        kind = 'block';
        isClassBody = true;
      } else if (forcedKind === 'type') {
        kind = 'expr';
        isTypeLiteral = true;
      } else {
        kind = forcedKind;
        isStmtBlock = forcedKind === 'block';
      }
    } else if (top.isTypeLiteral || this.hasTypeLiteralAncestor()) {
      kind = 'expr';
      isTypeLiteral = true;
    } else if (this.pendingClass && this.stack.length === this.pendingClass.stackDepth) {
      kind = this.pendingClass.isExpr ? 'expr' : 'block';
      isClassBody = true;
      this.pendingClass = null;
    } else if (this.pendingFunc && this.stack.length === this.pendingFunc.stackDepth && this.pendingFunc.afterParams) {
      if (this.pendingFunc.inReturnType && !this.pendingFunc.typeComplete) {
        // Object literal return type `: { a: number }` — NOT the function body
        kind = 'expr';
        isTypeLiteral = true;
      } else {
        kind = this.pendingFunc.isExpr ? 'expr' : 'block';
        isStmtBlock = true;
        this.pendingFunc = null;
      }
    } else if (prev.type === 'punct' && prev.value === '=>') {
      kind = 'block';
      isStmtBlock = true;
    } else if (
      prev.type === 'punct' &&
      prev.value === ')' &&
      (prev.parenKind === 'control' || prev.parenKind === 'for' || prev.parenKind === 'switch' || prev.parenKind === 'catch')
    ) {
      kind = 'block';
      isStmtBlock = true;
    } else if (
      prev.type === 'punct' &&
      prev.value === ')' &&
      top.delim === '{' &&
      ((!top.isStmtBlock && !top.isTemplate && !top.isTypeLiteral) || top.isClassBody)
    ) {
      kind = 'block';
      isStmtBlock = true;
    } else if (
      (prev.type === 'keyword' || prev.type === 'ident') &&
      (
        prev.value === 'else' ||
        prev.value === 'do' ||
        prev.value === 'try' ||
        prev.value === 'catch' ||
        prev.value === 'finally' ||
        (prev.value === 'static' && top.isClassBody)
      )
    ) {
      kind = 'block';
      isStmtBlock = true;
    } else if (
      (top.delim === 'root' || top.delim === '{') &&
      top.isStmtBlock &&
      !top.isClassBody
    ) {
      if (prev.type === 'start') {
        kind = 'block';
        isStmtBlock = true;
      } else if (prev.type === 'punct') {
        if (prev.value === ';' || prev.value === '{') {
          kind = 'block';
          isStmtBlock = true;
        } else if (prev.value === '}' && prev.closedKind === 'block') {
          kind = 'block';
          isStmtBlock = true;
        } else if (prev.value === ':' && prev.colonKind === 'stmt') {
          kind = 'block';
          isStmtBlock = true;
        } else if (this.hadNewline && this.prevCanEndStatement()) {
          kind = 'block';
          isStmtBlock = true;
        }
      } else if (this.hadNewline && this.prevCanEndStatement()) {
        kind = 'block';
        isStmtBlock = true;
      }
    }

    this.stack.push({
      delim: '{',
      kind,
      isStmtBlock,
      isTypeLiteral,
      isTemplate: false,
      isClassBody,
      hasSemi: false,
      fnIsExpr: false,
      ternaryDepth: 0,
      inCaseClause: false,
    });
    this.prev = { type: 'punct', value: '{' };
    this.hadNewline = false;
    this.prevWasFor = false;
    this.prevWasAsync = false;
    this.prevWasExport = false;
    this.prevIdentStartedStmt = false;
    return kind;
  }

  /**
   * Record a closing `}` and return the popped frame (or `null`).
   */
  onCloseBrace() {
    let closed = null;
    if (this.stack.length > 0 && this.stack[this.stack.length - 1].delim === '{') {
      closed = this.stack.pop();
    }
    if (this.pendingFunc && this.pendingFunc.stackDepth > this.stack.length) {
      this.pendingFunc = null;
    }
    if (this.pendingClass && this.pendingClass.stackDepth > this.stack.length) {
      this.pendingClass = null;
    }
    if (this.pendingFunc && this.pendingFunc.inReturnType && this.stack.length === this.pendingFunc.stackDepth) {
      this.pendingFunc.typeComplete = true;
    }
    const closedKind = closed ? closed.kind : 'expr';
    this.prev = { type: 'punct', value: '}', closedKind };
    this.hadNewline = false;
    this.prevWasFor = false;
    this.prevWasAsync = false;
    this.prevWasExport = false;
    this.prevIdentStartedStmt = false;
    return closed;
  }

  /**
   * Record any punctuator other than `{` / `}` (including multi-char punctuators).
   * @param {string} sym
   */
  onPunct(sym) {
    const top = this.topFrame();
    const prev = this.prev;

    if (sym === '(') {
      let kind = 'expr';
      let fnIsExpr = false;
      if (this.prevWasFor) {
        kind = 'for';
      } else if (prev.type === 'keyword' && (prev.value === 'if' || prev.value === 'while' || prev.value === 'with')) {
        kind = 'control';
      } else if (prev.type === 'keyword' && prev.value === 'switch') {
        kind = 'switch';
      } else if (prev.type === 'keyword' && prev.value === 'catch') {
        kind = 'catch';
      } else if (this.pendingFunc && this.stack.length === this.pendingFunc.stackDepth && !this.pendingFunc.afterParams) {
        kind = 'fn_params';
        fnIsExpr = this.pendingFunc.isExpr;
      } else if (this.pendingFunc && this.pendingFunc.afterParams && !this.pendingFunc.inReturnType) {
        this.pendingFunc = null;
      }
      if (this.pendingFunc && this.pendingFunc.inReturnType && this.stack.length === this.pendingFunc.stackDepth) {
        this.pendingFunc.typeComplete = false;
      }
      this.stack.push({
        delim: '(',
        kind,
        isStmtBlock: false,
        isTypeLiteral: false,
        isTemplate: false,
        isClassBody: false,
        hasSemi: false,
        fnIsExpr,
        ternaryDepth: 0,
        inCaseClause: false,
      });
      this.prev = { type: 'punct', value: '(' };
      this.hadNewline = false;
      this.prevWasFor = false;
      this.prevWasAsync = false;
      this.prevWasExport = false;
      this.prevIdentStartedStmt = false;
      return;
    }

    if (sym === ')') {
      let popped = null;
      if (this.stack.length > 0 && this.stack[this.stack.length - 1].delim === '(') {
        popped = this.stack.pop();
      }
      const parenKind = popped ? popped.kind : 'expr';
      const newTop = this.topFrame();
      if (parenKind === 'fn_params' && this.pendingFunc && this.stack.length === this.pendingFunc.stackDepth) {
        this.pendingFunc.afterParams = true;
      } else if (
        parenKind === 'expr' &&
        !this.pendingFunc &&
        newTop.delim === '{' &&
        ((!newTop.isStmtBlock && !newTop.isTemplate && !newTop.isTypeLiteral) || newTop.isClassBody)
      ) {
        this.pendingFunc = {
          isExpr: false,
          stackDepth: this.stack.length,
          afterParams: true,
          inReturnType: false,
          typeComplete: false,
        };
      } else if (this.pendingFunc && this.pendingFunc.inReturnType && this.stack.length === this.pendingFunc.stackDepth) {
        this.pendingFunc.typeComplete = true;
      }
      this.prev = { type: 'punct', value: ')', parenKind };
      this.hadNewline = false;
      this.prevWasFor = false;
      this.prevWasAsync = false;
      this.prevWasExport = false;
      this.prevIdentStartedStmt = false;
      return;
    }

    if (sym === '[') {
      if (this.pendingFunc && this.pendingFunc.afterParams && !this.pendingFunc.inReturnType) {
        this.pendingFunc = null;
      }
      if (this.pendingFunc && this.pendingFunc.inReturnType && this.stack.length === this.pendingFunc.stackDepth) {
        this.pendingFunc.typeComplete = false;
      }
      this.stack.push({
        delim: '[',
        kind: 'expr',
        isStmtBlock: false,
        isTypeLiteral: false,
        isTemplate: false,
        isClassBody: false,
        hasSemi: false,
        fnIsExpr: false,
        ternaryDepth: 0,
        inCaseClause: false,
      });
      this.prev = { type: 'punct', value: '[' };
      this.hadNewline = false;
      this.prevWasFor = false;
      this.prevWasAsync = false;
      this.prevWasExport = false;
      this.prevIdentStartedStmt = false;
      return;
    }

    if (sym === ']') {
      if (this.stack.length > 0 && this.stack[this.stack.length - 1].delim === '[') {
        this.stack.pop();
      }
      if (this.pendingFunc && this.pendingFunc.inReturnType && this.stack.length === this.pendingFunc.stackDepth) {
        this.pendingFunc.typeComplete = true;
      }
      this.prev = { type: 'punct', value: ']' };
      this.hadNewline = false;
      this.prevWasFor = false;
      this.prevWasAsync = false;
      this.prevWasExport = false;
      this.prevIdentStartedStmt = false;
      return;
    }

    if (sym === ':') {
      /** @type {'stmt' | 'expr'} */
      let colonKind = 'expr';
      if (
        this.pendingFunc &&
        this.pendingFunc.afterParams &&
        !this.pendingFunc.inReturnType &&
        this.stack.length === this.pendingFunc.stackDepth
      ) {
        this.pendingFunc.inReturnType = true;
        this.pendingFunc.typeComplete = false;
        colonKind = 'expr';
      } else if (top.ternaryDepth > 0) {
        top.ternaryDepth--;
        colonKind = 'expr';
      } else if (top.inCaseClause) {
        top.inCaseClause = false;
        colonKind = 'stmt';
      } else if (
        this.prevIdentStartedStmt &&
        !top.isClassBody &&
        (top.delim === 'root' || top.delim === '{') &&
        top.isStmtBlock
      ) {
        colonKind = 'stmt';
      }
      if (this.pendingFunc && this.pendingFunc.inReturnType && this.stack.length === this.pendingFunc.stackDepth) {
        this.pendingFunc.typeComplete = false;
      }
      this.prev = { type: 'punct', value: ':', colonKind };
      this.hadNewline = false;
      this.prevWasFor = false;
      this.prevWasAsync = false;
      this.prevWasExport = false;
      this.prevIdentStartedStmt = false;
      return;
    }

    if (sym === '?') {
      top.ternaryDepth++;
      if (this.pendingFunc && this.pendingFunc.afterParams && !this.pendingFunc.inReturnType) {
        this.pendingFunc = null;
      }
      if (this.pendingFunc && this.pendingFunc.inReturnType && this.stack.length === this.pendingFunc.stackDepth) {
        this.pendingFunc.typeComplete = false;
      }
      this.prev = { type: 'punct', value: '?' };
      this.hadNewline = false;
      this.prevWasFor = false;
      this.prevWasAsync = false;
      this.prevWasExport = false;
      this.prevIdentStartedStmt = false;
      return;
    }

    if (sym === ';') {
      if (top.delim === '(' && top.kind === 'for') {
        top.hasSemi = true;
      }
      top.ternaryDepth = 0;
      top.inCaseClause = false;
      if (this.pendingFunc && this.pendingFunc.stackDepth === this.stack.length) {
        this.pendingFunc = null;
      }
      if (this.pendingClass && this.pendingClass.stackDepth === this.stack.length) {
        this.pendingClass = null;
      }
      this.prev = { type: 'punct', value: ';' };
      this.hadNewline = false;
      this.prevWasFor = false;
      this.prevWasAsync = false;
      this.prevWasExport = false;
      this.prevIdentStartedStmt = false;
      return;
    }

    if (sym === ',') {
      top.ternaryDepth = 0;
      if (this.pendingFunc && this.pendingFunc.afterParams && !this.pendingFunc.inReturnType) {
        this.pendingFunc = null;
      }
      this.prev = { type: 'punct', value: ',' };
      this.hadNewline = false;
      this.prevWasFor = false;
      this.prevWasAsync = false;
      this.prevWasExport = false;
      this.prevIdentStartedStmt = false;
      return;
    }

    if (sym === '!') {
      const postfixBang = !this.canStartRegex();
      if (this.pendingFunc && this.pendingFunc.afterParams && !this.pendingFunc.inReturnType) {
        this.pendingFunc = null;
      }
      this.prev = { type: 'punct', value: '!', postfixBang };
      this.hadNewline = false;
      this.prevWasFor = false;
      this.prevWasAsync = false;
      this.prevWasExport = false;
      this.prevIdentStartedStmt = false;
      return;
    }

    if (sym === '=' && this.pendingFunc && this.pendingFunc.stackDepth === this.stack.length) {
      this.pendingFunc = null;
    } else if (this.pendingFunc && this.pendingFunc.afterParams && !this.pendingFunc.inReturnType) {
      this.pendingFunc = null;
    }

    if (this.pendingFunc && this.pendingFunc.inReturnType && this.stack.length === this.pendingFunc.stackDepth) {
      if (sym === '=>' || sym === '|' || sym === '&' || sym === '<') {
        this.pendingFunc.typeComplete = false;
      } else if (sym === '>' || sym === '>>' || sym === '>>>') {
        this.pendingFunc.typeComplete = true;
      }
    }

    this.prev = { type: 'punct', value: sym };
    this.hadNewline = false;
    this.prevWasFor = false;
    this.prevWasAsync = false;
    this.prevWasExport = false;
    this.prevIdentStartedStmt = false;
  }
}

/**
 * Scan balanced delimiters (`(...)`, `{...}`, `[...]`, `<...>`) starting AT `openCode`.
 * Handles strings, template literals, comments, regexes (via `JsLexState`), and `=>` when scanning `<...>`.
 * Returns index immediately after matching closer, or -1 if unbalanced.
 * @param {string} src
 * @param {number} p
 * @param {number} openCode
 * @param {number} closeCode
 * @param {number} [end]
 * @param {'block' | 'expr' | 'class'} [initialBraceKind='block']
 * @returns {number}
 */
function scanBalanced(src, p, openCode, closeCode, end = src.length, initialBraceKind = 'block') {
  if (p >= end || src.charCodeAt(p) !== openCode) return -1;
  let depth = 1;
  const lex = new JsLexState(openCode === 123 ? initialBraceKind : 'expr');
  if (openCode === 123) {
    lex.onOpenBrace(false, initialBraceKind);
  } else if (openCode === 40) {
    lex.onPunct('(');
  } else if (openCode === 91) {
    lex.onPunct('[');
  } else {
    lex.onPunct(src[p]);
  }
  p++;

  while (p < end) {
    const ch = src.charCodeAt(p);
    if (isWhitespace(ch)) {
      if (isLineBreak(ch)) lex.noteNewline();
      p++;
      continue;
    }
    if (ch === 34 || ch === 39) {
      p = skipString(src, p, end);
      lex.onLiteral('string');
      continue;
    }
    if (ch === 96) {
      p = skipTemplate(src, p, end);
      lex.onLiteral('template');
      continue;
    }
    if (ch === 47 && p + 1 < end) {
      const next = src.charCodeAt(p + 1);
      if (next === 47 || next === 42) {
        const commentEnd = skipWsAndComments(src, p, end);
        if (hasNewlineBetween(src, p, commentEnd)) lex.noteNewline();
        p = commentEnd;
        continue;
      }
      if (openCode !== 60 && lex.canStartRegex()) {
        p = skipRegex(src, p, end);
        lex.onLiteral('regex');
        continue;
      }
    }
    if (ch === openCode) {
      depth++;
      if (ch === 123) lex.onOpenBrace(false);
      else lex.onPunct(src[p]);
      p++;
      continue;
    }
    if (ch === closeCode) {
      // Ignore `>` in `=>` when balancing angle brackets `<...>`
      if (openCode === 60 && p > 0 && src.charCodeAt(p - 1) === 61) {
        lex.onPunct('=>');
        p++;
        continue;
      }
      depth--;
      if (ch === 125) lex.onCloseBrace();
      else lex.onPunct(src[p]);
      p++;
      if (depth === 0) return p;
      continue;
    }
    if (ch === 123) {
      lex.onOpenBrace(false);
      p++;
      continue;
    }
    if (ch === 125) {
      lex.onCloseBrace();
      p++;
      continue;
    }
    if (isIdentStart(ch)) {
      const s = p;
      p++;
      while (p < end && isIdentPart(src.charCodeAt(p))) p++;
      const word = src.slice(s, p);
      const isProp = lex.prev.type === 'punct' && (lex.prev.value === '.' || lex.prev.value === '?.');
      lex.onIdent(word, isProp);
      continue;
    }
    if (ch >= 48 && ch <= 57) {
      p++;
      while (p < end) {
        const nc = src.charCodeAt(p);
        if (isIdentPart(nc) || nc === 46) {
          if ((nc === 101 || nc === 69) && (src.charCodeAt(p + 1) === 43 || src.charCodeAt(p + 1) === 45)) {
            p += 2;
            continue;
          }
          p++;
        } else break;
      }
      lex.onLiteral('number');
      continue;
    }
    let mp = '';
    for (let i = 0; i < MULTI_PUNCTS.length; i++) {
      if (src.startsWith(MULTI_PUNCTS[i], p)) {
        mp = MULTI_PUNCTS[i];
        break;
      }
    }
    if (mp) {
      lex.onPunct(mp);
      p += mp.length;
      continue;
    }
    lex.onPunct(src[p]);
    p++;
  }
  return -1;
}

/**
 * Whether `lex`'s previous token can legally precede a TypeScript generic `<...>` argument/parameter list.
 * Numeric, string, template, and regex literals can never take generic type arguments.
 * @param {JsLexState | null | undefined} lex
 * @returns {boolean}
 */
function canPrecedeTypeArgsInExpr(lex) {
  if (!lex) return true;
  const t = lex.prev.type;
  return t !== 'number' && t !== 'string' && t !== 'template' && t !== 'regex';
}

/**
 * Attempt to scan a TypeScript generic type-argument / type-parameter list `<...>` inside an
 * expression context (e.g. `new Map<\n K, { a: string; b: Map<X, Y>; }\n>()`, `fn<T>()`,
 * `sql<Row>\`...\``, `foo as Map<\n K, V\n>`, `<T = string>(x: T) => x`).
 * Returns the index immediately after the matching `>`, or `-1` when `<` is a comparison / shift
 * operator rather than a valid generic angle-bracket list.
 * @param {string} src
 * @param {number} ltPos
 * @param {number} end
 * @param {Set<number> | null} [failedLt=null]
 * @returns {number}
 */
function scanTypeArgumentsInExpr(src, ltPos, end, failedLt = null) {
  if (ltPos >= end || src.charCodeAt(ltPos) !== 60) return -1;
  if (failedLt && failedLt.has(ltPos)) return -1;
  // Reject `<=` and `<<`
  const nextCh = ltPos + 1 < end ? src.charCodeAt(ltPos + 1) : -1;
  if (nextCh === 61 || nextCh === 60) {
    if (failedLt) failedLt.add(ltPos);
    return -1;
  }

  let p = ltPos + 1;
  /** @type {Array<{ pos: number, topLevel: boolean, condExtendsDepth: number, condQuestionDepth: number, inInfer: boolean }>} */
  const angleStack = [{ pos: ltPos, topLevel: true, condExtendsDepth: 0, condQuestionDepth: 0, inInfer: false }];
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let hasAnyContent = false;
  let sawTopLevelEquals = false;
  let sawTopLevelTypeAtom = false;
  let prevWasLiteral = false;
  let prevWasDot = false;

  const fail = () => {
    if (failedLt) {
      failedLt.add(ltPos);
      for (let i = 0; i < angleStack.length; i++) {
        if (angleStack[i].topLevel) failedLt.add(angleStack[i].pos);
      }
    }
    return -1;
  };

  while (p < end) {
    const ch = src.charCodeAt(p);
    if (isWhitespace(ch)) {
      p = skipWsAndComments(src, p, end);
      continue;
    }
    if (ch === 34 || ch === 39) {
      if (paren === 0 && brace === 0 && bracket === 0 && sawTopLevelTypeAtom) return fail();
      p = skipString(src, p, end);
      hasAnyContent = true;
      if (paren === 0 && brace === 0 && bracket === 0) {
        sawTopLevelTypeAtom = true;
        prevWasLiteral = true;
        prevWasDot = false;
      }
      continue;
    }
    if (ch === 96) {
      if (paren === 0 && brace === 0 && bracket === 0 && sawTopLevelTypeAtom) return fail();
      p = skipTemplate(src, p, end);
      hasAnyContent = true;
      if (paren === 0 && brace === 0 && bracket === 0) {
        sawTopLevelTypeAtom = true;
        prevWasLiteral = true;
        prevWasDot = false;
      }
      continue;
    }
    if (ch === 47 && p + 1 < end) {
      const nc = src.charCodeAt(p + 1);
      if (nc === 47 || nc === 42) {
        p = skipWsAndComments(src, p, end);
        continue;
      }
      if (paren === 0 && brace === 0 && bracket === 0) return fail();
    }

    if (ch === 40) {
      hasAnyContent = true;
      paren++;
      if (paren === 1 && brace === 0 && bracket === 0) {
        prevWasLiteral = false;
        prevWasDot = false;
      }
      p++;
      continue;
    }
    if (ch === 41) {
      if (paren === 0) return fail();
      paren--;
      if (paren === 0 && brace === 0 && bracket === 0) {
        sawTopLevelTypeAtom = true;
        prevWasLiteral = false;
        prevWasDot = false;
      }
      p++;
      continue;
    }
    if (ch === 123) {
      hasAnyContent = true;
      brace++;
      if (brace === 1 && paren === 0 && bracket === 0) {
        prevWasLiteral = false;
        prevWasDot = false;
      }
      p++;
      continue;
    }
    if (ch === 125) {
      if (brace === 0) return fail();
      brace--;
      if (paren === 0 && brace === 0 && bracket === 0) {
        sawTopLevelTypeAtom = true;
        prevWasLiteral = false;
        prevWasDot = false;
      }
      p++;
      continue;
    }
    if (ch === 91) {
      hasAnyContent = true;
      bracket++;
      if (bracket === 1 && paren === 0 && brace === 0) {
        prevWasLiteral = false;
        prevWasDot = false;
      }
      p++;
      continue;
    }
    if (ch === 93) {
      if (bracket === 0) return fail();
      bracket--;
      if (paren === 0 && brace === 0 && bracket === 0) {
        sawTopLevelTypeAtom = true;
        prevWasLiteral = false;
        prevWasDot = false;
      }
      p++;
      continue;
    }

    if (ch === 60) {
      const nc = p + 1 < end ? src.charCodeAt(p + 1) : -1;
      const isTop = paren === 0 && brace === 0 && bracket === 0;
      if (isTop && (nc === 61 || nc === 60 || prevWasLiteral)) return fail();
      hasAnyContent = true;
      angleStack.push({ pos: p, topLevel: isTop, condExtendsDepth: 0, condQuestionDepth: 0, inInfer: false });
      if (isTop) {
        sawTopLevelTypeAtom = false;
        prevWasLiteral = false;
        prevWasDot = false;
      }
      p++;
      continue;
    }
    if (ch === 62) {
      if (p > 0 && src.charCodeAt(p - 1) === 61) {
        // Ignore `>` in `=>` function type arrow
        if (paren === 0 && brace === 0 && bracket === 0) {
          sawTopLevelTypeAtom = false;
          prevWasLiteral = false;
          prevWasDot = false;
        }
        p++;
        continue;
      }
      const closedFrame = angleStack.pop();
      p++;
      if (paren === 0 && brace === 0 && bracket === 0 && closedFrame && closedFrame.condQuestionDepth > 0) {
        return fail();
      }
      if (angleStack.length === 0) {
        if (!hasAnyContent || paren !== 0 || brace !== 0 || bracket !== 0) return fail();
        const afterGenWs = skipWsAndComments(src, p, end);
        if (sawTopLevelEquals) {
          // Only valid for generic arrow type parameters `<T = Default>(...) => ...`
          if (afterGenWs >= end || src.charCodeAt(afterGenWs) !== 40) return fail();
          const afterParams = scanBalanced(src, afterGenWs, 40, 41, end);
          if (afterParams === -1) return fail();
          const afterParamsWs = skipWsAndComments(src, afterParams, end);
          if (afterParamsWs >= end) return fail();
          const ac = src.charCodeAt(afterParamsWs);
          if (ac === 58) return p;
          if (ac === 61 && src.charCodeAt(afterParamsWs + 1) === 62) return p;
          return fail();
        }
        if (afterGenWs >= end) return p;
        const ac = src.charCodeAt(afterGenWs);
        if (
          ac === 40 || ac === 96 || ac === 59 || ac === 44 ||
          ac === 41 || ac === 93 || ac === 125 || ac === 46 ||
          ac === 91 || ac === 124 || ac === 38 || ac === 58 ||
          (ac === 63 && (src.charCodeAt(afterGenWs + 1) === 46 || src.charCodeAt(afterGenWs + 1) === 63)) || // `?.`, `??`
          (ac === 61 && (src.charCodeAt(afterGenWs + 1) === 62 || src.charCodeAt(afterGenWs + 1) === 61)) || // `=>`, `==`, `===`
          (ac === 33 && src.charCodeAt(afterGenWs + 1) === 61) || // `!=`, `!==`
          hasNewlineBetween(src, p, afterGenWs)
        ) {
          return p;
        }
        // Postfix TS non-null assertion `!` (reject prefix `!flag` / `!/regex/` / `!0`)
        if (ac === 33) {
          const afterBang = skipWsAndComments(src, afterGenWs + 1, end);
          if (afterBang >= end || hasNewlineBetween(src, afterGenWs + 1, afterBang)) return p;
          const bc = src.charCodeAt(afterBang);
          if (
            bc === 46 || bc === 40 || bc === 91 || bc === 59 || bc === 44 ||
            bc === 41 || bc === 93 || bc === 125 || bc === 58 || bc === 63 ||
            bc === 38 || bc === 124 || bc === 61 || bc === 33 || bc === 43 ||
            bc === 45 || bc === 42 || bc === 37 || bc === 94 || bc === 60 || bc === 62
          ) {
            return p;
          }
          if (isIdentStart(bc)) {
            let bw = afterBang + 1;
            while (bw < end && isIdentPart(src.charCodeAt(bw))) bw++;
            const bword = src.slice(afterBang, bw);
            if (bword === 'as' || bword === 'satisfies' || bword === 'in' || bword === 'instanceof') {
              return p;
            }
          }
          return fail();
        }
        // Type assertion / satisfies directly after generic type (`raw as Map<K, V> satisfies ...`, `... as ...`)
        if (isIdentStart(ac)) {
          let wEnd = afterGenWs + 1;
          while (wEnd < end && isIdentPart(src.charCodeAt(wEnd))) wEnd++;
          const nextWord = src.slice(afterGenWs, wEnd);
          if (nextWord === 'as' || nextWord === 'satisfies') {
            return p;
          }
        }
        return fail();
      }
      if (paren === 0 && brace === 0 && bracket === 0) {
        sawTopLevelTypeAtom = true;
        prevWasLiteral = false;
        prevWasDot = false;
      }
      continue;
    }

    if (paren === 0 && brace === 0 && bracket === 0) {
      const topAngle = angleStack[angleStack.length - 1];
      // Semicolon at top-level of `<...>` is never a TS type argument (object types live inside `{...}`)
      if (ch === 59) return fail();
      // Reject expression-only binary/assignment/update operators at top-level
      if (
        (ch === 38 && src.charCodeAt(p + 1) === 38) || // `&&`
        (ch === 124 && src.charCodeAt(p + 1) === 124) || // `||`
        (ch === 61 && src.charCodeAt(p + 1) === 61) || // `==`
        (ch === 33 && src.charCodeAt(p + 1) === 61) || // `!=`
        (ch === 63 && src.charCodeAt(p + 1) === 63) || // `??`
        ch === 43 || // `+`, `++`, `+=` (never valid at top level of TS type arguments)
        (ch === 45 && (src.charCodeAt(p + 1) === 45 || src.charCodeAt(p + 1) === 61)) || // `--`, `-=`
        ch === 42 || ch === 37 || ch === 94 || ch === 126 || ch === 33 // `*`, `%`, `^`, `~`, `!`
      ) {
        return fail();
      }
      // Unary negative numeric literal `-1` only when `!sawTopLevelTypeAtom`
      if (ch === 45) {
        if (sawTopLevelTypeAtom) return fail();
        const afterMinus = skipWsAndComments(src, p + 1, end);
        if (afterMinus >= end) return fail();
        const mc = src.charCodeAt(afterMinus);
        if (!(mc >= 48 && mc <= 57)) return fail();
        hasAnyContent = true;
        sawTopLevelTypeAtom = false;
        prevWasLiteral = false;
        prevWasDot = false;
        p++;
        continue;
      }
      if (ch === 61) {
        if (src.charCodeAt(p + 1) === 62) {
          // `=>` function type arrow
          hasAnyContent = true;
          sawTopLevelTypeAtom = false;
          prevWasLiteral = false;
          prevWasDot = false;
          topAngle.inInfer = false;
          p += 2;
          continue;
        }
        // Single `=` is valid as a default type parameter `<T = Default>` (including nested `<T = Default>(x: T) => T`)
        if (angleStack.length < 1 || !sawTopLevelTypeAtom || topAngle.condQuestionDepth > 0) return fail();
        hasAnyContent = true;
        if (angleStack.length === 1) sawTopLevelEquals = true;
        sawTopLevelTypeAtom = false;
        prevWasLiteral = false;
        prevWasDot = false;
        topAngle.condExtendsDepth = 0;
        topAngle.inInfer = false;
        p++;
        continue;
      }
      if (ch === 63) {
        // Conditional type `?` is only valid after `extends` in the current angle frame
        if (topAngle.condExtendsDepth <= 0) return fail();
        topAngle.condExtendsDepth--;
        topAngle.condQuestionDepth++;
        topAngle.inInfer = false;
        hasAnyContent = true;
        sawTopLevelTypeAtom = false;
        prevWasLiteral = false;
        prevWasDot = false;
        p++;
        continue;
      }
      if (ch === 58) {
        // Conditional type `:` is only valid after a matching conditional `?` in the current angle frame
        if (topAngle.condQuestionDepth <= 0) return fail();
        topAngle.condQuestionDepth--;
        topAngle.inInfer = false;
        hasAnyContent = true;
        sawTopLevelTypeAtom = false;
        prevWasLiteral = false;
        prevWasDot = false;
        p++;
        continue;
      }
      if (isIdentStart(ch)) {
        const s = p;
        p++;
        while (p < end && isIdentPart(src.charCodeAt(p))) p++;
        const word = src.slice(s, p);
        hasAnyContent = true;
        if (prevWasDot) {
          sawTopLevelTypeAtom = true;
          prevWasLiteral = false;
          prevWasDot = false;
          continue;
        }
        if (word === 'extends') {
          if (!sawTopLevelTypeAtom) return fail();
          if (topAngle.inInfer) {
            topAngle.inInfer = false;
          } else {
            topAngle.condExtendsDepth++;
          }
          sawTopLevelTypeAtom = false;
          prevWasLiteral = false;
          prevWasDot = false;
          continue;
        }
        if (word === 'is') {
          sawTopLevelTypeAtom = false;
          prevWasLiteral = false;
          prevWasDot = false;
          continue;
        }
        const isTypePrefix =
          word === 'keyof' || word === 'typeof' || word === 'readonly' ||
          word === 'infer' || word === 'unique' || word === 'new' ||
          word === 'abstract' || word === 'const' || word === 'out' ||
          word === 'in' || word === 'asserts';
        if (isTypePrefix) {
          if (sawTopLevelTypeAtom) return fail();
          if (word === 'infer') topAngle.inInfer = true;
          sawTopLevelTypeAtom = false;
          prevWasLiteral = false;
          prevWasDot = false;
        } else {
          if (sawTopLevelTypeAtom) return fail();
          sawTopLevelTypeAtom = true;
          prevWasLiteral = false;
          prevWasDot = false;
        }
        continue;
      }
      if (ch >= 48 && ch <= 57) {
        if (sawTopLevelTypeAtom) return fail();
        hasAnyContent = true;
        p++;
        while (p < end) {
          const nc = src.charCodeAt(p);
          if (isIdentPart(nc) || nc === 46) {
            if ((nc === 101 || nc === 69) && (src.charCodeAt(p + 1) === 43 || src.charCodeAt(p + 1) === 45)) {
              p += 2;
              continue;
            }
            p++;
          } else {
            break;
          }
        }
        sawTopLevelTypeAtom = true;
        prevWasLiteral = true;
        prevWasDot = false;
        continue;
      }
      // Valid top-level type punctuation: `,`, `|`, `&`, `.`
      if (ch === 44 || ch === 124 || ch === 38 || ch === 46) {
        if (ch === 44) {
          if (topAngle.condQuestionDepth > 0) return fail();
          topAngle.condExtendsDepth = 0;
        }
        if (ch !== 46) {
          topAngle.inInfer = false;
        }
        hasAnyContent = true;
        sawTopLevelTypeAtom = false;
        prevWasLiteral = false;
        prevWasDot = ch === 46;
        p++;
        continue;
      }
      return fail();
    }

    p++;
  }

  return fail();
}

/**
 * Determine whether `code` contains an `await` expression evaluated in its outer
 * enclosing scope (ignoring `await` inside nested `function`/`=>` bodies, class bodies,
 * comments, strings, regexes, property names `.await`, or object keys `{ await: ... }`).
 * Enters template literal `${ ... }` expressions because `await` there executes in outer scope.
 * @param {string} code
 * @returns {boolean}
 */
function containsOuterAwait(code) {
  if (typeof code !== 'string' || !code.includes('await')) return false;

  const len = code.length;
  let p = 0;
  const lex = new JsLexState('expr');

  const skipArrowExprBody = () => {
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let ternary = 0;
    const bodyLex = new JsLexState('expr');
    while (p < len) {
      const ch = code.charCodeAt(p);
      if (isWhitespace(ch)) {
        if (isLineBreak(ch)) bodyLex.noteNewline();
        p++;
        continue;
      }
      if (ch === 34 || ch === 39) {
        p = skipString(code, p, len);
        bodyLex.onLiteral('string');
        continue;
      }
      if (ch === 96) {
        p = skipTemplate(code, p, len);
        bodyLex.onLiteral('template');
        continue;
      }
      if (ch === 47 && p + 1 < len) {
        const next = code.charCodeAt(p + 1);
        if (next === 47 || next === 42) {
          const ce = skipWsAndComments(code, p, len);
          if (hasNewlineBetween(code, p, ce)) bodyLex.noteNewline();
          p = ce;
          continue;
        }
        if (bodyLex.canStartRegex()) {
          p = skipRegex(code, p, len);
          bodyLex.onLiteral('regex');
          continue;
        }
      }
      if (paren === 0 && bracket === 0 && brace === 0) {
        if (ch === 44 || ch === 59 || ch === 41 || ch === 93 || ch === 125) return; // , ; ) ] }
        if (ch === 58 && ternary === 0) return; // : ending outer ternary branch
      }
      if (ch === 40) { paren++; bodyLex.onPunct('('); p++; continue; }
      if (ch === 41) { if (paren > 0) paren--; bodyLex.onPunct(')'); p++; continue; }
      if (ch === 91) { bracket++; bodyLex.onPunct('['); p++; continue; }
      if (ch === 93) { if (bracket > 0) bracket--; bodyLex.onPunct(']'); p++; continue; }
      if (ch === 123) { brace++; bodyLex.onOpenBrace(false); p++; continue; }
      if (ch === 125) { if (brace > 0) brace--; bodyLex.onCloseBrace(); p++; continue; }
      if (isIdentStart(ch)) {
        const s = p;
        p++;
        while (p < len && isIdentPart(code.charCodeAt(p))) p++;
        const word = code.slice(s, p);
        const isProp = bodyLex.prev.type === 'punct' && (bodyLex.prev.value === '.' || bodyLex.prev.value === '?.');
        bodyLex.onIdent(word, isProp);
        continue;
      }
      if (ch >= 48 && ch <= 57) {
        p++;
        while (p < len && (isIdentPart(code.charCodeAt(p)) || code.charCodeAt(p) === 46)) p++;
        bodyLex.onLiteral('number');
        continue;
      }
      let mp = '';
      for (let i = 0; i < MULTI_PUNCTS.length; i++) {
        if (code.startsWith(MULTI_PUNCTS[i], p)) {
          mp = MULTI_PUNCTS[i];
          break;
        }
      }
      if (mp) {
        bodyLex.onPunct(mp);
        p += mp.length;
        continue;
      }
      if (paren === 0 && bracket === 0 && brace === 0) {
        if (ch === 63) ternary++;
        else if (ch === 58 && ternary > 0) ternary--;
      }
      bodyLex.onPunct(code[p]);
      p++;
    }
  };

  const scanTemplateText = () => {
    while (p < len) {
      const tc = code.charCodeAt(p);
      if (tc === 92) { p += 2; continue; }
      if (tc === 96) { p++; lex.onLiteral('template'); return; }
      if (tc === 36 && p + 1 < len && code.charCodeAt(p + 1) === 123) {
        p += 2;
        lex.onOpenBrace(true);
        return;
      }
      p++;
    }
  };

  while (p < len) {
    const ch = code.charCodeAt(p);
    if (isWhitespace(ch)) {
      if (isLineBreak(ch)) lex.noteNewline();
      p++;
      continue;
    }
    if (ch === 34 || ch === 39) {
      p = skipString(code, p, len);
      lex.onLiteral('string');
      continue;
    }
    if (ch === 96) {
      p++;
      scanTemplateText();
      continue;
    }
    if (ch === 47 && p + 1 < len) {
      const next = code.charCodeAt(p + 1);
      if (next === 47 || next === 42) {
        const ce = skipWsAndComments(code, p, len);
        if (hasNewlineBetween(code, p, ce)) lex.noteNewline();
        p = ce;
        continue;
      }
      if (lex.canStartRegex()) {
        p = skipRegex(code, p, len);
        lex.onLiteral('regex');
        continue;
      }
    }
    // Arrow function `=> { ... }` or `=> expr`: skip entire body so inner `await` is ignored
    if (ch === 61 && p + 1 < len && code.charCodeAt(p + 1) === 62) {
      p = skipWsAndComments(code, p + 2, len);
      if (p < len && code.charCodeAt(p) === 123) {
        const afterBlock = scanBalanced(code, p, 123, 125, len, 'block');
        p = afterBlock === -1 ? len : afterBlock;
        lex.onLiteral('ident');
      } else {
        skipArrowExprBody();
        lex.onLiteral('ident');
      }
      continue;
    }
    if (ch === 123) {
      const kind = lex.onOpenBrace(false);
      if (kind === 'block') {
        // Inside an expression, a block `{ ... }` is a function/method/arrow body — skip it completely
        const afterBlock = scanBalanced(code, p, 123, 125, len, 'block');
        lex.onCloseBrace();
        p = afterBlock === -1 ? len : afterBlock;
        continue;
      }
      p++;
      continue;
    }
    if (ch === 125) {
      p++;
      const closed = lex.onCloseBrace();
      if (closed && closed.isTemplate) {
        scanTemplateText();
      }
      continue;
    }
    if (isIdentStart(ch)) {
      const s = p;
      p++;
      while (p < len && isIdentPart(code.charCodeAt(p))) p++;
      const word = code.slice(s, p);
      const isProp = lex.prev.type === 'punct' && (lex.prev.value === '.' || lex.prev.value === '?.');
      if (!isProp) {
        // Check `function ... { ... }` — skip params and body
        if (word === 'function') {
          let q = skipWsAndComments(code, p, len);
          if (q < len && code.charCodeAt(q) === 42) q = skipWsAndComments(code, q + 1, len);
          if (q < len && isIdentStart(code.charCodeAt(q))) {
            while (q < len && isIdentPart(code.charCodeAt(q))) q++;
            q = skipWsAndComments(code, q, len);
          }
          if (q < len && code.charCodeAt(q) === 60) {
            const ag = scanBalanced(code, q, 60, 62, len);
            if (ag !== -1) q = skipWsAndComments(code, ag, len);
          }
          if (q < len && code.charCodeAt(q) === 40) {
            const ap = scanBalanced(code, q, 40, 41, len);
            if (ap !== -1) {
              q = skipWsAndComments(code, ap, len);
              // Optional TS return type before `{`
              while (q < len && code.charCodeAt(q) !== 123) {
                const qc = code.charCodeAt(q);
                if (qc === 34 || qc === 39) { q = skipString(code, q, len); continue; }
                if (qc === 96) { q = skipTemplate(code, q, len); continue; }
                if (qc === 40) { const e = scanBalanced(code, q, 40, 41, len); q = e === -1 ? len : e; continue; }
                if (qc === 60) { const e = scanBalanced(code, q, 60, 62, len); q = e === -1 ? len : e; continue; }
                if (qc === 91) { const e = scanBalanced(code, q, 91, 93, len); q = e === -1 ? len : e; continue; }
                if (qc === 123) break;
                q++;
              }
              if (q < len && code.charCodeAt(q) === 123) {
                const ab = scanBalanced(code, q, 123, 125, len, 'block');
                p = ab === -1 ? len : ab;
                lex.onLiteral('ident');
                continue;
              }
            }
          }
        }
        // Check `class ... { ... }` — note: `extends` expression IS in outer scope, so only skip class body when `{` is reached!
        if (word === 'await') {
          const afterAw = skipWsAndComments(code, p, len);
          const top = lex.topFrame();
          const isObjKey =
            top.delim === '{' &&
            !top.isStmtBlock &&
            !top.isTemplate &&
            !top.isClassBody &&
            afterAw < len &&
            (code.charCodeAt(afterAw) === 58 || code.charCodeAt(afterAw) === 40) &&
            (lex.prev.type === 'punct' && (lex.prev.value === '{' || lex.prev.value === ','));
          if (!isObjKey) {
            return true;
          }
        }
      }
      lex.onIdent(word, isProp);
      // Skip nested class bodies (after `class [Name] [extends ...]` reaches `{`)
      if (!isProp && word === 'class') {
        // Scan extends expression for `await` recursively, then skip `{ ... }` class body!
        let q = skipWsAndComments(code, p, len);
        if (q < len && isIdentStart(code.charCodeAt(q))) {
          let r = q + 1;
          while (r < len && isIdentPart(code.charCodeAt(r))) r++;
          const nextW = code.slice(q, r);
          if (nextW !== 'extends' && nextW !== 'implements') {
            q = skipWsAndComments(code, r, len);
          }
        }
        if (q < len && code.charCodeAt(q) === 60) {
          const ag = scanBalanced(code, q, 60, 62, len);
          if (ag !== -1) q = skipWsAndComments(code, ag, len);
        }
        // Scan to class body `{`
        const hdrStart = q;
        let hAngle = 0; let hParen = 0; let hBracket = 0; let hBrace = 0;
        while (q < len) {
          const qc = code.charCodeAt(q);
          if (qc === 34 || qc === 39) { q = skipString(code, q, len); continue; }
          if (qc === 96) { q = skipTemplate(code, q, len); continue; }
          if (qc === 47 && q + 1 < len && (code.charCodeAt(q + 1) === 47 || code.charCodeAt(q + 1) === 42)) {
            q = skipWsAndComments(code, q, len);
            continue;
          }
          if (hAngle === 0 && hParen === 0 && hBracket === 0 && hBrace === 0 && qc === 123) break;
          if (qc === 60) hAngle++;
          else if (qc === 62) { if (q > 0 && code.charCodeAt(q - 1) === 61) { q++; continue; } if (hAngle > 0) hAngle--; }
          else if (qc === 40) hParen++;
          else if (qc === 41) { if (hParen > 0) hParen--; }
          else if (qc === 91) hBracket++;
          else if (qc === 93) { if (hBracket > 0) hBracket--; }
          else if (qc === 123) hBrace++;
          else if (qc === 125) { if (hBrace > 0) hBrace--; }
          q++;
        }
        if (q < len && code.charCodeAt(q) === 123) {
          if (containsOuterAwait(code.slice(hdrStart, q))) return true;
          const bodyEnd = scanBalanced(code, q, 123, 125, len, 'class');
          p = bodyEnd === -1 ? len : bodyEnd;
          lex.pendingClass = null;
          lex.onLiteral('ident');
          continue;
        }
      }
      continue;
    }
    if (ch >= 48 && ch <= 57) {
      p++;
      while (p < len && (isIdentPart(code.charCodeAt(p)) || code.charCodeAt(p) === 46)) p++;
      lex.onLiteral('number');
      continue;
    }
    let mp = '';
    for (let i = 0; i < MULTI_PUNCTS.length; i++) {
      if (code.startsWith(MULTI_PUNCTS[i], p)) {
        mp = MULTI_PUNCTS[i];
        break;
      }
    }
    if (mp) {
      lex.onPunct(mp);
      p += mp.length;
      continue;
    }
    lex.onPunct(code[p]);
    p++;
  }
  return false;
}

/**
 * Peek the next non-whitespace/non-comment token in `expr` starting at `start`.
 * @param {string} expr
 * @param {number} start
 * @param {number} len
 * @returns {{ type: string, value: string }}
 */
function peekNextToken(expr, start, len) {
  const q = skipWsAndComments(expr, start, len);
  if (q >= len) return { type: 'eof', value: '' };
  const ch = expr.charCodeAt(q);
  if (isIdentStart(ch)) {
    let r = q + 1;
    while (r < len && isIdentPart(expr.charCodeAt(r))) r++;
    return { type: 'ident', value: expr.slice(q, r) };
  }
  if (ch === 34 || ch === 39) return { type: 'string', value: '' };
  if (ch === 96) return { type: 'template', value: '`' };
  if (ch >= 48 && ch <= 57) return { type: 'number', value: '' };
  for (let i = 0; i < MULTI_PUNCTS.length; i++) {
    if (expr.startsWith(MULTI_PUNCTS[i], q)) {
      return { type: 'punct', value: MULTI_PUNCTS[i] };
    }
  }
  return { type: 'punct', value: expr[q] };
}

/** Identifier tokens inside a TS type literal that precede a member name or type operand and never end a member. */
const TYPE_MEMBER_NON_END_IDENTS = new Set([
  'readonly', 'get', 'set', 'static', 'public', 'private', 'protected',
  'abstract', 'override', 'async', 'keyof', 'infer', 'unique', 'is', 'asserts', 'out',
]);

/** Type-operator identifiers that keep a `typeExprCtx` (`as` / `satisfies` / param / return type) expecting a type. */
const TYPE_EXPR_CONTINUES_IDENTS = new Set([
  'extends', 'keyof', 'typeof', 'readonly', 'infer', 'unique', 'new', 'abstract',
  'is', 'asserts', 'in', 'out',
]);

/**
 * Collapse a JS/TS expression onto a single line safely so post-class decorator
 * calls never shift line numbers of subsequent classes in the same file.
 * Strips `//` comments, collapses multiline `/* ... *\/` comments, preserves
 * strings, regexes, and template literals untouched, and inserts ASI semicolons
 * inside multiline statement blocks (`=> { ... }`, `function() { ... }`, method blocks)
 * and multiline semicolon-free TypeScript object type literals (`{ a: number\n b: string }`).
 * @param {string} expr
 * @returns {string}
 */
function collapseInlineJs(expr) {
  let out = '';
  const len = expr.length;
  let p = 0;
  const lex = new JsLexState('expr');
  /** @type {Set<number>} */
  const failedLt = new Set();
  let typeAngleEnd = 0;
  /** @type {{ stackDepth: number, typeComplete: boolean, condExtends: number, condQuestion: number, stopOnArrow: boolean, forPendingFunc: boolean } | null} */
  let typeExprCtx = null;

  const prevCanEndTypeMember = () => {
    const prev = lex.prev;
    if (prev.type === 'number' || prev.type === 'string' || prev.type === 'template') return true;
    if (prev.type === 'keyword') return prev.value === 'void';
    if (prev.type === 'ident') return !TYPE_MEMBER_NON_END_IDENTS.has(prev.value);
    if (prev.type === 'punct') {
      return (
        prev.value === ')' || prev.value === ']' || prev.value === '}' ||
        prev.value === '>' || prev.value === '>>' || prev.value === '>>>'
      );
    }
    return false;
  };

  const shouldInsertTypeMemberSemi = (nextStart) => {
    const top = lex.topFrame();
    if (top.delim !== '{' || !top.isTypeLiteral) return false;
    if (out.trimEnd().endsWith(';') || out.trimEnd().endsWith(',')) return false;
    if (!prevCanEndTypeMember()) return false;

    const next = peekNextToken(expr, nextStart, len);
    if (next.type === 'eof') return false;
    if (next.type === 'ident' && (next.value === 'extends' || next.value === 'is')) {
      return false;
    }
    if (next.type === 'punct') {
      if (
        next.value === '}' || next.value === ',' || next.value === ';' ||
        next.value === ')' || next.value === ']' ||
        next.value === '>' || next.value === '>>' || next.value === '>>>' ||
        next.value === '|' || next.value === '&' || next.value === '=>' ||
        next.value === '?' || next.value === ':' || next.value === '.' ||
        next.value === '?.' || next.value === '='
      ) {
        return false;
      }
      if (next.value === '<') {
        const q = skipWsAndComments(expr, nextStart, len);
        const afterAngle = scanBalanced(expr, q, 60, 62, len);
        if (afterAngle === -1) return false;
        const afterAngleWs = skipWsAndComments(expr, afterAngle, len);
        return afterAngleWs < len && expr.charCodeAt(afterAngleWs) === 40;
      }
    }
    return true;
  };

  const shouldInsertAsiSemi = (nextStart) => {
    const top = lex.topFrame();
    if (top.delim === '{' && top.isTypeLiteral) {
      return shouldInsertTypeMemberSemi(nextStart);
    }
    if (top.delim !== '{' || !top.isStmtBlock || top.isClassBody) return false;
    if (out.trimEnd().endsWith(';')) return false;

    const next = peekNextToken(expr, nextStart, len);
    if (next.type === 'eof') return false;
    if (next.type === 'punct' && (next.value === '}' || next.value === ';' || next.value === ')' || next.value === ']' || next.value === ',')) {
      return false;
    }

    // Restricted productions (`return\n`, `throw\n`, `break\n`, `continue\n`, `yield\n`)
    if (lex.prev.type === 'keyword' && RESTRICTED_ASI_KEYWORDS.has(lex.prev.value)) {
      return true;
    }

    if (!lex.prevCanEndStatement()) return false;

    // Restricted production: newline before `++` or `--` always triggers ASI
    if (next.type === 'punct' && (next.value === '++' || next.value === '--')) {
      return true;
    }

    // Check if next token continues the previous expression across the newline
    if (next.type === 'ident' && CONTINUES_NEXT_KEYWORDS.has(next.value)) {
      return false;
    }
    if (next.type === 'punct') {
      const continuesNext =
        next.value === '.' || next.value === '?.' || next.value === '?' || next.value === ':' ||
        next.value === '(' || next.value === '[' || next.value === '=>' ||
        next.value === '+' || next.value === '-' || next.value === '*' || next.value === '/' ||
        next.value === '%' || next.value === '**' || next.value === '&&' || next.value === '||' ||
        next.value === '??' || next.value === '&' || next.value === '|' || next.value === '^' ||
        next.value === '==' || next.value === '!=' || next.value === '===' || next.value === '!==' ||
        next.value === '<' || next.value === '>' || next.value === '<=' || next.value === '>=' ||
        next.value === '<<' || next.value === '>>' || next.value === '>>>' ||
        next.value === '=' || next.value === '+=' || next.value === '-=' || next.value === '*=' ||
        next.value === '/=' || next.value === '%=' || next.value === '**=' ||
        next.value === '&&=' || next.value === '||=' || next.value === '??=';
      if (continuesNext) return false;
    }
    if (next.type === 'template') return false; // tagged template `fn\n\`...\``

    return true;
  };

  /**
   * Update `typeExprCtx` after processing punctuator `sym` located at `symPos`.
   * @param {string} sym
   * @param {number} symPos
   * @param {{ type: string, value: string }} prevTok
   * @param {{ delim: string, ternaryDepth: number, inCaseClause: boolean, isTypeLiteral: boolean }} topBefore
   */
  const updateTypeExprOnPunct = (sym, symPos, prevTok, topBefore) => {
    if (sym === ':') {
      if (lex.pendingFunc && lex.pendingFunc.inReturnType && lex.stack.length === lex.pendingFunc.stackDepth) {
        typeExprCtx = {
          stackDepth: lex.stack.length,
          typeComplete: false,
          condExtends: 0,
          condQuestion: 0,
          stopOnArrow: false,
          forPendingFunc: true,
        };
        return;
      }
      if (
        topBefore.delim === '(' &&
        !lex.hasTypeLiteralAncestor() &&
        (topBefore.ternaryDepth === 0 || (topBefore.ternaryDepth === 1 && prevTok.type === 'punct' && prevTok.value === '?'))
      ) {
        if (topBefore.ternaryDepth === 1) topBefore.ternaryDepth = 0;
        typeExprCtx = {
          stackDepth: lex.stack.length,
          typeComplete: false,
          condExtends: 0,
          condQuestion: 0,
          stopOnArrow: false,
          forPendingFunc: false,
        };
        return;
      }
      if (
        prevTok.type === 'punct' &&
        prevTok.value === ')' &&
        topBefore.ternaryDepth === 0 &&
        !topBefore.inCaseClause &&
        !topBefore.isTypeLiteral &&
        !lex.hasTypeLiteralAncestor() &&
        !typeExprCtx
      ) {
        typeExprCtx = {
          stackDepth: lex.stack.length,
          typeComplete: false,
          condExtends: 0,
          condQuestion: 0,
          stopOnArrow: true,
          forPendingFunc: false,
        };
        return;
      }
    }

    if (!typeExprCtx) return;
    if (lex.stack.length < typeExprCtx.stackDepth) {
      typeExprCtx = null;
      return;
    }
    if (lex.stack.length !== typeExprCtx.stackDepth) return;
    if (symPos < typeAngleEnd) {
      if (sym === '>' || sym === '>>' || sym === '>>>') {
        typeExprCtx.typeComplete = true;
      }
      return;
    }

    if (sym === ')' || sym === ']') {
      typeExprCtx.typeComplete = true;
      return;
    }
    if (sym === '(' || sym === '[') {
      return;
    }
    if (sym === '|' || sym === '&' || sym === '<' || sym === '.') {
      typeExprCtx.typeComplete = false;
      return;
    }
    if (sym === '>' || sym === '>>' || sym === '>>>') {
      typeExprCtx.typeComplete = true;
      return;
    }
    if (sym === '=>') {
      if (typeExprCtx.stopOnArrow) {
        typeExprCtx = null;
      } else {
        typeExprCtx.typeComplete = false;
      }
      return;
    }
    if (sym === '?') {
      if (typeExprCtx.condExtends > 0) {
        typeExprCtx.condExtends--;
        typeExprCtx.condQuestion++;
        typeExprCtx.typeComplete = false;
      } else {
        typeExprCtx = null;
      }
      return;
    }
    if (sym === ':') {
      if (typeExprCtx.condQuestion > 0) {
        typeExprCtx.condQuestion--;
        typeExprCtx.typeComplete = false;
      } else {
        typeExprCtx = null;
      }
      return;
    }
    if (sym === '-' && !typeExprCtx.typeComplete) {
      return;
    }
    typeExprCtx = null;
  };

  const readTemplateChunk = () => {
    let chunk = '';
    while (p < len) {
      const tc = expr.charCodeAt(p);
      if (tc === 92) {
        chunk += expr.slice(p, p + 2);
        p = Math.min(p + 2, len);
        continue;
      }
      if (tc === 96) {
        chunk += '`';
        p++;
        lex.onLiteral('template');
        if (typeExprCtx && lex.stack.length === typeExprCtx.stackDepth) {
          typeExprCtx.typeComplete = true;
        }
        return chunk;
      }
      if (tc === 36 && p + 1 < len && expr.charCodeAt(p + 1) === 123) {
        chunk += '${';
        p += 2;
        lex.onOpenBrace(true);
        return chunk;
      }
      // Escape raw newlines inside template literal as `\n` / `\u2028` / `\u2029` so the collapsed line stays 1 line!
      if (tc === 10) {
        chunk += '\\n';
        p++;
        continue;
      }
      if (tc === 13) {
        if (p + 1 < len && expr.charCodeAt(p + 1) === 10) p++;
        chunk += '\\n';
        p++;
        continue;
      }
      if (tc === 0x2028) {
        chunk += '\\u2028';
        p++;
        continue;
      }
      if (tc === 0x2029) {
        chunk += '\\u2029';
        p++;
        continue;
      }
      chunk += expr[p++];
    }
    return chunk;
  };

  while (p < len) {
    const ch = expr.charCodeAt(p);
    if (isLineBreak(ch)) {
      if (ch === 13 && p + 1 < len && expr.charCodeAt(p + 1) === 10) p++;
      p++;
      if (shouldInsertAsiSemi(p)) {
        out += '; ';
        lex.onPunct(';');
        if (typeExprCtx && lex.stack.length === typeExprCtx.stackDepth) {
          typeExprCtx = null;
        }
      } else {
        lex.noteNewline();
        if (!out.endsWith(' ')) out += ' ';
      }
      continue;
    }
    if (ch === 32 || ch === 9 || ch === 12 || ch === 0xfeff) {
      out += expr[p++];
      continue;
    }
    if (ch === 47 && p + 1 < len) {
      const next = expr.charCodeAt(p + 1);
      if (next === 47) {
        p += 2;
        while (p < len && !isLineBreak(expr.charCodeAt(p))) p++;
        continue;
      }
      if (next === 42) {
        const cStart = p;
        p += 2;
        while (p + 1 < len && !(expr.charCodeAt(p) === 42 && expr.charCodeAt(p + 1) === 47)) p++;
        p = Math.min(p + 2, len);
        if (hasNewlineBetween(expr, cStart, p)) {
          if (shouldInsertAsiSemi(p)) {
            out += '; ';
            lex.onPunct(';');
            if (typeExprCtx && lex.stack.length === typeExprCtx.stackDepth) {
              typeExprCtx = null;
            }
          } else {
            lex.noteNewline();
            if (!out.endsWith(' ')) out += ' ';
          }
        } else if (!out.endsWith(' ')) {
          out += ' ';
        }
        continue;
      }
      if (lex.canStartRegex()) {
        const endR = skipRegex(expr, p, len);
        out += expr.slice(p, endR);
        p = endR;
        lex.onLiteral('regex');
        continue;
      }
    }
    if (ch === 34 || ch === 39) {
      const endS = skipString(expr, p, len);
      out += expr.slice(p, endS);
      p = endS;
      lex.onLiteral('string');
      if (typeExprCtx && lex.stack.length === typeExprCtx.stackDepth) {
        typeExprCtx.typeComplete = true;
      }
      continue;
    }
    if (ch === 96) {
      p++;
      out += '`' + readTemplateChunk();
      continue;
    }
    if (ch === 123) {
      const isPendingFuncBody = Boolean(
        lex.pendingFunc &&
        lex.stack.length === lex.pendingFunc.stackDepth &&
        lex.pendingFunc.afterParams &&
        (!lex.pendingFunc.inReturnType || lex.pendingFunc.typeComplete),
      );
      if (isPendingFuncBody && typeExprCtx && typeExprCtx.forPendingFunc && lex.stack.length === typeExprCtx.stackDepth) {
        typeExprCtx = null;
      }
      const inTypeContext =
        !isPendingFuncBody &&
        (p < typeAngleEnd || typeExprCtx !== null || lex.hasTypeLiteralAncestor());
      lex.onOpenBrace(false, inTypeContext ? 'type' : null);
      out += '{';
      p++;
      continue;
    }
    if (ch === 125) {
      out += '}';
      p++;
      const closed = lex.onCloseBrace();
      if (typeExprCtx) {
        if (lex.stack.length < typeExprCtx.stackDepth) {
          typeExprCtx = null;
        } else if (lex.stack.length === typeExprCtx.stackDepth) {
          typeExprCtx.typeComplete = true;
        }
      }
      if (closed && closed.isTemplate) {
        out += readTemplateChunk();
      }
      continue;
    }
    if (ch >= 48 && ch <= 57) {
      const s = p;
      p++;
      while (p < len) {
        const nc = expr.charCodeAt(p);
        if (isIdentPart(nc) || nc === 46) {
          if ((nc === 101 || nc === 69) && (expr.charCodeAt(p + 1) === 43 || expr.charCodeAt(p + 1) === 45)) {
            p += 2;
            continue;
          }
          p++;
        } else break;
      }
      out += expr.slice(s, p);
      lex.onLiteral('number');
      if (typeExprCtx && lex.stack.length === typeExprCtx.stackDepth) {
        typeExprCtx.typeComplete = true;
      }
      continue;
    }
    if (isIdentStart(ch)) {
      const s = p;
      p++;
      while (p < len && isIdentPart(expr.charCodeAt(p))) p++;
      const word = expr.slice(s, p);
      out += word;
      const isProp = lex.prev.type === 'punct' && (lex.prev.value === '.' || lex.prev.value === '?.');
      const prevBeforeIdent = lex.prev;
      const topBeforeIdent = lex.topFrame();
      lex.onIdent(word, isProp);
      if (s >= typeAngleEnd) {
        if (!isProp && (word === 'as' || word === 'satisfies')) {
          const nextTok = peekNextToken(expr, p, len);
          const isObjMemberName =
            topBeforeIdent.delim === '{' &&
            !topBeforeIdent.isStmtBlock &&
            !topBeforeIdent.isTemplate &&
            prevBeforeIdent.type === 'punct' &&
            (prevBeforeIdent.value === '{' || prevBeforeIdent.value === ',') &&
            nextTok.type === 'punct' &&
            (nextTok.value === ':' || nextTok.value === ',' || nextTok.value === '}' || nextTok.value === '(');
          if (
            !isObjMemberName &&
            nextTok.type !== 'eof' &&
            !(nextTok.type === 'punct' && (
              nextTok.value === ':' || nextTok.value === ',' || nextTok.value === '}' ||
              nextTok.value === ')' || nextTok.value === ']' || nextTok.value === ';'
            ))
          ) {
            typeExprCtx = {
              stackDepth: lex.stack.length,
              typeComplete: false,
              condExtends: 0,
              condQuestion: 0,
              stopOnArrow: false,
              forPendingFunc: false,
            };
          }
        } else if (typeExprCtx && lex.stack.length === typeExprCtx.stackDepth) {
          if (isProp) {
            typeExprCtx.typeComplete = true;
          } else if (word === 'extends') {
            typeExprCtx.condExtends++;
            typeExprCtx.typeComplete = false;
          } else if (word === 'instanceof' || (word === 'in' && typeExprCtx.typeComplete)) {
            typeExprCtx = null;
          } else if (TYPE_EXPR_CONTINUES_IDENTS.has(word)) {
            typeExprCtx.typeComplete = false;
          } else if (typeExprCtx.typeComplete) {
            typeExprCtx = null;
          } else {
            typeExprCtx.typeComplete = true;
          }
        }
      }
      continue;
    }
    if (ch === 60 && p >= typeAngleEnd && canPrecedeTypeArgsInExpr(lex) && !failedLt.has(p)) {
      const afterGen = scanTypeArgumentsInExpr(expr, p, len, failedLt);
      if (afterGen !== -1) {
        typeAngleEnd = afterGen;
      }
    }
    const symPos = p;
    const prevBeforePunct = lex.prev;
    const topBeforePunct = lex.topFrame();
    let mp = '';
    for (let i = 0; i < MULTI_PUNCTS.length; i++) {
      if (expr.startsWith(MULTI_PUNCTS[i], p)) {
        mp = MULTI_PUNCTS[i];
        break;
      }
    }
    if (mp) {
      out += mp;
      p += mp.length;
      lex.onPunct(mp);
      updateTypeExprOnPunct(mp, symPos, prevBeforePunct, topBeforePunct);
      continue;
    }
    const c = expr[p++];
    out += c;
    if (!isWhitespace(ch)) {
      lex.onPunct(c);
      updateTypeExprOnPunct(c, symPos, prevBeforePunct, topBeforePunct);
    }
  }
  return out.trim();
}

// ---------------------------------------------------------------------------
// Fast-Path Bailout Checks
// ---------------------------------------------------------------------------

/**
 * Fast-path check: returns `true` iff `source` contains at least one `@` token
 * in JS/TS code (outside strings, comments, template literal text, and regex literals).
 * @param {string} source
 * @returns {boolean}
 */
export function hasCodeDecorator(source) {
  if (typeof source !== 'string' || !source.includes('@')) return false;

  const len = source.length;
  let p = 0;
  const lex = new JsLexState('block');

  const scanTemplateText = () => {
    while (p < len) {
      const tc = source.charCodeAt(p);
      if (tc === 92) { p += 2; continue; }
      if (tc === 96) { p++; lex.onLiteral('template'); return; }
      if (tc === 36 && p + 1 < len && source.charCodeAt(p + 1) === 123) {
        p += 2;
        lex.onOpenBrace(true);
        return;
      }
      p++;
    }
  };

  while (p < len) {
    const ch = source.charCodeAt(p);
    if (isWhitespace(ch)) {
      if (isLineBreak(ch)) lex.noteNewline();
      p++;
      continue;
    }

    // `@` in code!
    if (ch === 64) return true;

    // Comments or regex
    if (ch === 47 && p + 1 < len) {
      const next = source.charCodeAt(p + 1);
      if (next === 47) {
        p += 2;
        while (p < len && !isLineBreak(source.charCodeAt(p))) p++;
        continue;
      }
      if (next === 42) {
        const cStart = p;
        p += 2;
        while (p + 1 < len && !(source.charCodeAt(p) === 42 && source.charCodeAt(p + 1) === 47)) p++;
        p = Math.min(p + 2, len);
        if (hasNewlineBetween(source, cStart, p)) lex.noteNewline();
        continue;
      }
      if (lex.canStartRegex()) {
        p = skipRegex(source, p, len);
        lex.onLiteral('regex');
        continue;
      }
    }

    if (ch === 34 || ch === 39) {
      p = skipString(source, p, len);
      lex.onLiteral('string');
      continue;
    }

    if (ch === 96) {
      p++;
      scanTemplateText();
      continue;
    }

    if (ch === 123) {
      lex.onOpenBrace(false);
      p++;
      continue;
    }

    if (ch === 125) {
      p++;
      const closed = lex.onCloseBrace();
      if (closed && closed.isTemplate) {
        scanTemplateText();
      }
      continue;
    }

    if (isIdentStart(ch)) {
      const start = p;
      p++;
      while (p < len && isIdentPart(source.charCodeAt(p))) p++;
      const word = source.slice(start, p);
      const isProp = lex.prev.type === 'punct' && (lex.prev.value === '.' || lex.prev.value === '?.');
      lex.onIdent(word, isProp);
      continue;
    }

    if (ch >= 48 && ch <= 57) {
      p++;
      while (p < len) {
        const nc = source.charCodeAt(p);
        if (isIdentPart(nc) || nc === 46) {
          if ((nc === 101 || nc === 69) && (source.charCodeAt(p + 1) === 43 || source.charCodeAt(p + 1) === 45)) {
            p += 2;
            continue;
          }
          p++;
        } else break;
      }
      lex.onLiteral('number');
      continue;
    }

    let mp = '';
    for (let i = 0; i < MULTI_PUNCTS.length; i++) {
      if (source.startsWith(MULTI_PUNCTS[i], p)) {
        mp = MULTI_PUNCTS[i];
        break;
      }
    }
    if (mp) {
      p += mp.length;
      lex.onPunct(mp);
      continue;
    }

    lex.onPunct(source[p++]);
  }

  return false;
}

/**
 * Inspect a constructor parameter list slice `source.slice(start, end)` to detect
 * TypeScript constructor parameter properties (`public`, `private`, `protected`,
 * `readonly`, `override` before a parameter identifier).
 * @param {string} source
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
function paramListHasParamProperty(source, start, end) {
  let p = start;
  while (p < end) {
    p = skipWsAndComments(source, p, end);
    if (p >= end) break;
    if (source.charCodeAt(p) === 44) {
      p++;
      continue;
    }
    // Skip any leading parameter decorators (`@Dec(...)`)
    while (p < end && source.charCodeAt(p) === 64) {
      p = skipWsAndComments(source, p + 1, end);
      if (p < end && source.charCodeAt(p) === 40) {
        const ap = scanBalanced(source, p, 40, 41, end);
        p = ap === -1 ? end : ap;
      } else {
        while (p < end && isIdentPart(source.charCodeAt(p))) p++;
      }
      while (p < end) {
        const n = skipWsAndComments(source, p, end);
        if (n >= end) break;
        const nc = source.charCodeAt(n);
        if (nc === 46) {
          p = skipWsAndComments(source, n + 1, end);
          while (p < end && isIdentPart(source.charCodeAt(p))) p++;
        } else if (nc === 40) {
          const ap = scanBalanced(source, n, 40, 41, end);
          p = ap === -1 ? end : ap;
        } else if (nc === 60) {
          const ag = scanBalanced(source, n, 60, 62, end);
          if (ag === -1) break;
          p = ag;
        } else if (nc === 91) {
          const ab = scanBalanced(source, n, 91, 93, end);
          p = ab === -1 ? end : ab;
        } else {
          break;
        }
      }
      p = skipWsAndComments(source, p, end);
    }

    // Check if the parameter starts with a parameter property modifier followed by an identifier
    if (p < end && isIdentStart(source.charCodeAt(p))) {
      let q = p + 1;
      while (q < end && isIdentPart(source.charCodeAt(q))) q++;
      const word = source.slice(p, q);
      if (PARAM_PROP_MODIFIERS.has(word)) {
        const afterMod = skipWsAndComments(source, q, end);
        if (afterMod < end && isIdentStart(source.charCodeAt(afterMod))) {
          return true;
        }
      }
    }

    // Advance to next top-level `,` (tracking `<...>` only in TS type annotation before `=`,
    // and skipping regexes / generic calls in default value expressions after `=`)
    let angle = 0;
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    let inDefaultExpr = false;
    /** @type {JsLexState | null} */
    let exprLex = null;
    /** @type {Set<number>} */
    const failedLt = new Set();
    while (p < end) {
      const ch = source.charCodeAt(p);
      if (isWhitespace(ch)) {
        if (isLineBreak(ch) && exprLex) exprLex.noteNewline();
        p++;
        continue;
      }
      if (ch === 34 || ch === 39) {
        p = skipString(source, p, end);
        if (exprLex) exprLex.onLiteral('string');
        continue;
      }
      if (ch === 96) {
        p = skipTemplate(source, p, end);
        if (exprLex) exprLex.onLiteral('template');
        continue;
      }
      if (ch === 47 && p + 1 < end) {
        const next = source.charCodeAt(p + 1);
        if (next === 47 || next === 42) {
          const cs = p;
          p = skipWsAndComments(source, p, end);
          if (exprLex && hasNewlineBetween(source, cs, p)) exprLex.noteNewline();
          continue;
        }
        if (inDefaultExpr && exprLex && exprLex.canStartRegex()) {
          p = skipRegex(source, p, end);
          exprLex.onLiteral('regex');
          continue;
        }
      }
      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
        if (ch === 44) {
          p++;
          break;
        }
        if (!inDefaultExpr && ch === 61 && source.charCodeAt(p + 1) !== 62) {
          inDefaultExpr = true;
          exprLex = new JsLexState('expr');
          p++;
          continue;
        }
      }
      if (!inDefaultExpr) {
        if (ch === 60) angle++;
        else if (ch === 62) {
          if (p > 0 && source.charCodeAt(p - 1) === 61) { p++; continue; }
          if (angle > 0) angle--;
        } else if (ch === 40) paren++;
        else if (ch === 41) { if (paren > 0) paren--; }
        else if (ch === 123) brace++;
        else if (ch === 125) { if (brace > 0) brace--; }
        else if (ch === 91) bracket++;
        else if (ch === 93) { if (bracket > 0) bracket--; }
        p++;
      } else {
        if (
          ch === 60 &&
          paren === 0 && brace === 0 && bracket === 0 &&
          canPrecedeTypeArgsInExpr(exprLex) &&
          !failedLt.has(p)
        ) {
          const afterGen = scanTypeArgumentsInExpr(source, p, end, failedLt);
          if (afterGen !== -1) {
            if (exprLex) {
              if (hasNewlineBetween(source, p, afterGen)) exprLex.noteNewline();
              exprLex.onIdent('__generic__', false);
            }
            p = afterGen;
            continue;
          }
        }
        if (ch === 40) { paren++; exprLex?.onPunct('('); p++; continue; }
        if (ch === 41) { if (paren > 0) paren--; exprLex?.onPunct(')'); p++; continue; }
        if (ch === 123) { brace++; exprLex?.onOpenBrace(false); p++; continue; }
        if (ch === 125) { if (brace > 0) brace--; exprLex?.onCloseBrace(); p++; continue; }
        if (ch === 91) { bracket++; exprLex?.onPunct('['); p++; continue; }
        if (ch === 93) { if (bracket > 0) bracket--; exprLex?.onPunct(']'); p++; continue; }
        if (isIdentStart(ch)) {
          const s = p;
          p++;
          while (p < end && isIdentPart(source.charCodeAt(p))) p++;
          const word = source.slice(s, p);
          const isProp = exprLex?.prev.type === 'punct' && (exprLex.prev.value === '.' || exprLex.prev.value === '?.');
          exprLex?.onIdent(word, Boolean(isProp));
          continue;
        }
        if (ch >= 48 && ch <= 57) {
          p++;
          while (p < end) {
            const nc = source.charCodeAt(p);
            if (isIdentPart(nc) || nc === 46) {
              if ((nc === 101 || nc === 69) && (source.charCodeAt(p + 1) === 43 || source.charCodeAt(p + 1) === 45)) {
                p += 2;
                continue;
              }
              p++;
            } else break;
          }
          exprLex?.onLiteral('number');
          continue;
        }
        let mp = '';
        for (let i = 0; i < MULTI_PUNCTS.length; i++) {
          if (source.startsWith(MULTI_PUNCTS[i], p)) {
            mp = MULTI_PUNCTS[i];
            break;
          }
        }
        if (mp) {
          exprLex?.onPunct(mp);
          p += mp.length;
          continue;
        }
        exprLex?.onPunct(source[p]);
        p++;
      }
    }
  }
  return false;
}

/**
 * Fast-path check: returns `true` iff `source` contains at least one TypeScript
 * constructor parameter property (`constructor(public|private|protected|readonly|override x)`)
 * in JS/TS code (outside strings, comments, templates, and regexes).
 * @param {string} source
 * @returns {boolean}
 */
export function hasParameterProperties(source) {
  if (typeof source !== 'string' || !source.includes('constructor')) return false;
  if (
    !source.includes('public') &&
    !source.includes('private') &&
    !source.includes('protected') &&
    !source.includes('readonly') &&
    !source.includes('override')
  ) {
    return false;
  }

  const len = source.length;
  let p = 0;
  const lex = new JsLexState('block');

  const scanTemplateText = () => {
    while (p < len) {
      const tc = source.charCodeAt(p);
      if (tc === 92) { p += 2; continue; }
      if (tc === 96) { p++; lex.onLiteral('template'); return; }
      if (tc === 36 && p + 1 < len && source.charCodeAt(p + 1) === 123) {
        p += 2;
        lex.onOpenBrace(true);
        return;
      }
      p++;
    }
  };

  while (p < len) {
    const ch = source.charCodeAt(p);
    if (isWhitespace(ch)) {
      if (isLineBreak(ch)) lex.noteNewline();
      p++;
      continue;
    }
    if (ch === 47 && p + 1 < len) {
      const next = source.charCodeAt(p + 1);
      if (next === 47) {
        p += 2;
        while (p < len && !isLineBreak(source.charCodeAt(p))) p++;
        continue;
      }
      if (next === 42) {
        const cStart = p;
        p += 2;
        while (p + 1 < len && !(source.charCodeAt(p) === 42 && source.charCodeAt(p + 1) === 47)) p++;
        p = Math.min(p + 2, len);
        if (hasNewlineBetween(source, cStart, p)) lex.noteNewline();
        continue;
      }
      if (lex.canStartRegex()) {
        p = skipRegex(source, p, len);
        lex.onLiteral('regex');
        continue;
      }
    }
    if (ch === 34 || ch === 39) {
      p = skipString(source, p, len);
      lex.onLiteral('string');
      continue;
    }
    if (ch === 96) {
      p++;
      scanTemplateText();
      continue;
    }
    if (ch === 123) {
      lex.onOpenBrace(false);
      p++;
      continue;
    }
    if (ch === 125) {
      p++;
      const closed = lex.onCloseBrace();
      if (closed && closed.isTemplate) {
        scanTemplateText();
      }
      continue;
    }
    if (isIdentStart(ch)) {
      const s = p;
      p++;
      while (p < len && isIdentPart(source.charCodeAt(p))) p++;
      const word = source.slice(s, p);
      const isProp = lex.prev.type === 'punct' && (lex.prev.value === '.' || lex.prev.value === '?.');
      if (!isProp && word === 'constructor') {
        const afterCtor = skipWsAndComments(source, p, len);
        if (afterCtor < len && source.charCodeAt(afterCtor) === 40) {
          const afterParen = scanBalanced(source, afterCtor, 40, 41, len);
          if (afterParen !== -1 && paramListHasParamProperty(source, afterCtor + 1, afterParen - 1)) {
            return true;
          }
        }
      }
      lex.onIdent(word, isProp);
      continue;
    }
    if (ch >= 48 && ch <= 57) {
      p++;
      while (p < len) {
        const nc = source.charCodeAt(p);
        if (isIdentPart(nc) || nc === 46) {
          if ((nc === 101 || nc === 69) && (source.charCodeAt(p + 1) === 43 || source.charCodeAt(p + 1) === 45)) {
            p += 2;
            continue;
          }
          p++;
        } else break;
      }
      lex.onLiteral('number');
      continue;
    }
    let mp = '';
    for (let i = 0; i < MULTI_PUNCTS.length; i++) {
      if (source.startsWith(MULTI_PUNCTS[i], p)) {
        mp = MULTI_PUNCTS[i];
        break;
      }
    }
    if (mp) {
      p += mp.length;
      lex.onPunct(mp);
      continue;
    }
    lex.onPunct(source[p++]);
  }
  return false;
}

/**
 * Fast-path check: returns `true` iff `source` contains a TC39 auto-accessor class field
 * (`accessor [no LineTerminator] name`) inside a class body in code.
 * @param {string} source
 * @returns {boolean}
 */
function hasCodeAccessorField(source) {
  if (typeof source !== 'string' || !source.includes('accessor') || !source.includes('class')) {
    return false;
  }

  const len = source.length;
  let p = 0;
  const lex = new JsLexState('block');

  const scanTemplateText = () => {
    while (p < len) {
      const tc = source.charCodeAt(p);
      if (tc === 92) { p += 2; continue; }
      if (tc === 96) { p++; lex.onLiteral('template'); return; }
      if (tc === 36 && p + 1 < len && source.charCodeAt(p + 1) === 123) {
        p += 2;
        lex.onOpenBrace(true);
        return;
      }
      p++;
    }
  };

  while (p < len) {
    const ch = source.charCodeAt(p);
    if (isWhitespace(ch)) {
      if (isLineBreak(ch)) lex.noteNewline();
      p++;
      continue;
    }
    if (ch === 47 && p + 1 < len) {
      const next = source.charCodeAt(p + 1);
      if (next === 47) {
        p += 2;
        while (p < len && !isLineBreak(source.charCodeAt(p))) p++;
        continue;
      }
      if (next === 42) {
        const cStart = p;
        p += 2;
        while (p + 1 < len && !(source.charCodeAt(p) === 42 && source.charCodeAt(p + 1) === 47)) p++;
        p = Math.min(p + 2, len);
        if (hasNewlineBetween(source, cStart, p)) lex.noteNewline();
        continue;
      }
      if (lex.canStartRegex()) {
        p = skipRegex(source, p, len);
        lex.onLiteral('regex');
        continue;
      }
    }
    if (ch === 34 || ch === 39) {
      p = skipString(source, p, len);
      lex.onLiteral('string');
      continue;
    }
    if (ch === 96) {
      p++;
      scanTemplateText();
      continue;
    }
    if (ch === 123) {
      lex.onOpenBrace(false);
      p++;
      continue;
    }
    if (ch === 125) {
      p++;
      const closed = lex.onCloseBrace();
      if (closed && closed.isTemplate) {
        scanTemplateText();
      }
      continue;
    }
    if (isIdentStart(ch)) {
      const s = p;
      p++;
      while (p < len && isIdentPart(source.charCodeAt(p))) p++;
      const word = source.slice(s, p);
      const isProp = lex.prev.type === 'punct' && (lex.prev.value === '.' || lex.prev.value === '?.');
      if (!isProp && word === 'accessor' && lex.isInsideClassBody()) {
        const afterAcc = skipWsAndComments(source, p, len);
        if (afterAcc < len && !hasNewlineBetween(source, p, afterAcc)) {
          const nc = source.charCodeAt(afterAcc);
          if (
            isIdentStart(nc) ||
            nc === 35 || // #private
            nc === 91 || // [computed]
            nc === 34 || // "str"
            nc === 39 || // 'str'
            (nc >= 48 && nc <= 57)
          ) {
            return true;
          }
        }
      }
      lex.onIdent(word, isProp);
      continue;
    }
    if (ch >= 48 && ch <= 57) {
      p++;
      while (p < len) {
        const nc = source.charCodeAt(p);
        if (isIdentPart(nc) || nc === 46) {
          if ((nc === 101 || nc === 69) && (source.charCodeAt(p + 1) === 43 || source.charCodeAt(p + 1) === 45)) {
            p += 2;
            continue;
          }
          p++;
        } else break;
      }
      lex.onLiteral('number');
      continue;
    }
    let mp = '';
    for (let i = 0; i < MULTI_PUNCTS.length; i++) {
      if (source.startsWith(MULTI_PUNCTS[i], p)) {
        mp = MULTI_PUNCTS[i];
        break;
      }
    }
    if (mp) {
      p += mp.length;
      lex.onPunct(mp);
      continue;
    }
    lex.onPunct(source[p++]);
  }
  return false;
}

/**
 * Fast-path check: returns `true` iff `source` requires compiler lowering before
 * Node's `strip-only` TypeScript execution — because it contains decorators (`@`),
 * constructor parameter properties (`public`/`private`/`protected`/`readonly`/`override`),
 * or TC39 auto-accessor class fields (`accessor x = ...`).
 * @param {string} source
 * @returns {boolean}
 */
export function needsDecoratorTransform(source) {
  return (
    hasCodeDecorator(source) ||
    hasParameterProperties(source) ||
    hasCodeAccessorField(source)
  );
}

// ---------------------------------------------------------------------------
// Top-Level Binding & Type-Only Import Analysis
// ---------------------------------------------------------------------------

/**
 * Scan top-level tokens to classify:
 * - `typeOnlyImports`: bindings imported with `import type ...` or `import { type X }`
 * - `localTypeDecls`: local `interface X` / `type X = ...`
 * - `valueBindings`: runtime top-level value bindings (`import { X }`, `class X`, `function X`, `const/let/var X`)
 * @param {string} src
 * @returns {{ typeOnlyImports: Set<string>, localTypeDecls: Set<string>, valueBindings: Set<string> }}
 */
function analyzeTopLevelBindings(src) {
  /** @type {Set<string>} */
  const typeOnlyImports = new Set();
  /** @type {Set<string>} */
  const localTypeDecls = new Set();
  /** @type {Set<string>} */
  const valueBindings = new Set();
  /** @type {Array<{ type: string, value: string, depth: number }>} */
  const tokens = [];

  const len = src.length;
  let p = 0;
  let braceDepth = 0;
  const lex = new JsLexState('block');

  const scanTpl = () => {
    while (p < len) {
      const tc = src.charCodeAt(p);
      if (tc === 92) { p += 2; continue; }
      if (tc === 96) { p++; lex.onLiteral('template'); return; }
      if (tc === 36 && p + 1 < len && src.charCodeAt(p + 1) === 123) {
        p += 2;
        lex.onOpenBrace(true);
        braceDepth++;
        return;
      }
      p++;
    }
  };

  while (p < len) {
    const ch = src.charCodeAt(p);
    if (isWhitespace(ch)) {
      if (isLineBreak(ch)) lex.noteNewline();
      p++;
      continue;
    }
    if (ch === 47 && p + 1 < len) {
      const next = src.charCodeAt(p + 1);
      if (next === 47) {
        p += 2;
        while (p < len && !isLineBreak(src.charCodeAt(p))) p++;
        continue;
      }
      if (next === 42) {
        const cStart = p;
        p += 2;
        while (p + 1 < len && !(src.charCodeAt(p) === 42 && src.charCodeAt(p + 1) === 47)) p++;
        p = Math.min(p + 2, len);
        if (hasNewlineBetween(src, cStart, p)) lex.noteNewline();
        continue;
      }
      if (lex.canStartRegex()) {
        p = skipRegex(src, p, len);
        lex.onLiteral('regex');
        continue;
      }
    }
    if (ch === 34 || ch === 39) {
      p = skipString(src, p, len);
      lex.onLiteral('string');
      if (braceDepth === 0) tokens.push({ type: 'string', value: '', depth: 0 });
      continue;
    }
    if (ch === 96) {
      p++;
      scanTpl();
      continue;
    }
    if (ch === 123) {
      if (braceDepth <= 1) tokens.push({ type: 'punct', value: '{', depth: braceDepth });
      braceDepth++;
      lex.onOpenBrace(false);
      p++;
      continue;
    }
    if (ch === 125) {
      p++;
      const closed = lex.onCloseBrace();
      if (braceDepth > 0) braceDepth--;
      if (closed && closed.isTemplate) {
        scanTpl();
      } else {
        if (braceDepth <= 1) tokens.push({ type: 'punct', value: '}', depth: braceDepth });
      }
      continue;
    }
    if (isIdentStart(ch)) {
      const s = p;
      p++;
      while (p < len && isIdentPart(src.charCodeAt(p))) p++;
      const word = src.slice(s, p);
      if (braceDepth <= 1) {
        tokens.push({ type: 'ident', value: word, depth: braceDepth });
      }
      const isProp = lex.prev.type === 'punct' && (lex.prev.value === '.' || lex.prev.value === '?.');
      lex.onIdent(word, isProp);
      continue;
    }
    if (ch >= 48 && ch <= 57) {
      p++;
      while (p < len) {
        const nc = src.charCodeAt(p);
        if (isIdentPart(nc) || nc === 46) {
          if ((nc === 101 || nc === 69) && (src.charCodeAt(p + 1) === 43 || src.charCodeAt(p + 1) === 45)) {
            p += 2;
            continue;
          }
          p++;
        } else break;
      }
      lex.onLiteral('number');
      continue;
    }
    let mp = '';
    for (let i = 0; i < MULTI_PUNCTS.length; i++) {
      if (src.startsWith(MULTI_PUNCTS[i], p)) {
        mp = MULTI_PUNCTS[i];
        break;
      }
    }
    if (mp) {
      if (braceDepth <= 1) tokens.push({ type: 'punct', value: mp, depth: braceDepth });
      lex.onPunct(mp);
      p += mp.length;
      continue;
    }
    const sym = src[p++];
    if (braceDepth <= 1) tokens.push({ type: 'punct', value: sym, depth: braceDepth });
    lex.onPunct(sym);
  }

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.depth !== 0 || tok.type !== 'ident') continue;

    // `import [type] ... from '...'`
    if (tok.value === 'import') {
      let j = i + 1;
      if (j >= tokens.length || tokens[j].value === '(' || tokens[j].type === 'string') continue;

      let wholeImportIsType = false;
      if (
        tokens[j].type === 'ident' &&
        tokens[j].value === 'type' &&
        tokens[j + 1] &&
        tokens[j + 1].value !== 'from' &&
        tokens[j + 1].value !== ','
      ) {
        wholeImportIsType = true;
        j++;
      }

      const targetSet = wholeImportIsType ? typeOnlyImports : valueBindings;

      while (j < tokens.length) {
        const t = tokens[j];
        if (t.depth === 0 && t.type === 'ident' && t.value === 'from') break;
        if (t.depth === 0 && t.value === ';') break;
        if (t.value === '*') {
          if (tokens[j + 1]?.value === 'as' && tokens[j + 2]?.type === 'ident') {
            targetSet.add(tokens[j + 2].value);
            j += 3;
            continue;
          }
        } else if (t.value === '{') {
          j++;
          while (j < tokens.length && tokens[j].value !== '}') {
            if (tokens[j].type === 'ident') {
              let specIsType = wholeImportIsType;
              if (
                !wholeImportIsType &&
                tokens[j].value === 'type' &&
                tokens[j + 1]?.type === 'ident' &&
                tokens[j + 1]?.value !== 'as'
              ) {
                specIsType = true;
                j++;
              }
              const specName = tokens[j].value;
              const dest = specIsType ? typeOnlyImports : valueBindings;
              if (tokens[j + 1]?.value === 'as' && tokens[j + 2]?.type === 'ident') {
                dest.add(tokens[j + 2].value);
                j += 3;
                continue;
              }
              dest.add(specName);
            }
            j++;
          }
        } else if (t.depth === 0 && t.type === 'ident') {
          targetSet.add(t.value);
        }
        j++;
      }
      i = j;
      continue;
    }

    // `interface Name` / `type Name = ...`
    if (tok.value === 'interface' || tok.value === 'type') {
      const next = tokens[i + 1];
      if (next && next.depth === 0 && next.type === 'ident') {
        if (tok.value === 'interface' || tokens[i + 2]?.value === '=' || tokens[i + 2]?.value === '<') {
          localTypeDecls.add(next.value);
        }
      }
      continue;
    }

    // `class Name` / `function Name`
    if (tok.value === 'class' || tok.value === 'function') {
      let j = i + 1;
      if (tokens[j]?.value === '*') j++;
      if (tokens[j]?.depth === 0 && tokens[j]?.type === 'ident' && tokens[j].value !== 'extends' && tokens[j].value !== 'implements') {
        valueBindings.add(tokens[j].value);
      }
      continue;
    }

    // `const` / `let` / `var`
    if (tok.value === 'const' || tok.value === 'let' || tok.value === 'var') {
      let j = i + 1;
      if (j >= tokens.length) continue;
      if (tokens[j].type === 'ident') {
        valueBindings.add(tokens[j].value);
      } else if (tokens[j].value === '{') {
        j++;
        while (j < tokens.length && tokens[j].value !== '}') {
          if (tokens[j].type === 'ident') {
            if (tokens[j + 1]?.value === ':' && tokens[j + 2]?.type === 'ident') {
              valueBindings.add(tokens[j + 2].value);
              j += 3;
              continue;
            }
            valueBindings.add(tokens[j].value);
          }
          j++;
        }
      } else if (tokens[j].value === '[') {
        j++;
        while (j < tokens.length && tokens[j].value !== ']') {
          if (tokens[j].type === 'ident') valueBindings.add(tokens[j].value);
          j++;
        }
      }
    }
  }

  return { typeOnlyImports, localTypeDecls, valueBindings };
}

// ---------------------------------------------------------------------------
// TypeScript Parameter Type -> Runtime DI Token Resolver
// ---------------------------------------------------------------------------

/**
 * Strip JS comments from a TypeScript type snippet.
 * @param {string} raw
 * @returns {string}
 */
function stripTypeComments(raw) {
  let out = '';
  let p = 0;
  const len = raw.length;
  while (p < len) {
    const ch = raw.charCodeAt(p);
    if (ch === 34 || ch === 39) {
      const e = skipString(raw, p, len);
      out += raw.slice(p, e);
      p = e;
      continue;
    }
    if (ch === 47 && p + 1 < len) {
      const next = raw.charCodeAt(p + 1);
      if (next === 47) {
        p += 2;
        while (p < len && !isLineBreak(raw.charCodeAt(p))) p++;
        out += ' ';
        continue;
      }
      if (next === 42) {
        p += 2;
        while (p + 1 < len && !(raw.charCodeAt(p) === 42 && raw.charCodeAt(p + 1) === 47)) p++;
        p = Math.min(p + 2, len);
        out += ' ';
        continue;
      }
    }
    out += raw[p++];
  }
  return out.trim();
}

/**
 * Split a type string on top-level occurrences of `sepChar` (e.g. `|` or `&`).
 * @param {string} text
 * @param {number} sepCode
 * @returns {string[]}
 */
function splitTopLevelType(text, sepCode) {
  /** @type {string[]} */
  const parts = [];
  let start = 0;
  let angle = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 34 || ch === 39) { i = skipString(text, i, len) - 1; continue; }
    if (ch === 60) angle++;
    else if (ch === 62) {
      if (i > 0 && text.charCodeAt(i - 1) === 61) continue;
      if (angle > 0) angle--;
    } else if (ch === 40) paren++;
    else if (ch === 41) { if (paren > 0) paren--; }
    else if (ch === 123) brace++;
    else if (ch === 125) { if (brace > 0) brace--; }
    else if (ch === 91) bracket++;
    else if (ch === 93) { if (bracket > 0) bracket--; }
    else if (ch === sepCode && angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

/**
 * Unwrap redundant outer parentheses from a TS type string, e.g. `(OrdersService)`.
 * @param {string} t
 * @returns {string}
 */
function unwrapOuterParens(t) {
  let cur = t.trim();
  while (cur.startsWith('(') && cur.endsWith(')')) {
    const matchEnd = scanBalanced(cur, 0, 40, 41, cur.length);
    if (matchEnd === cur.length) {
      cur = cur.slice(1, -1).trim();
    } else {
      break;
    }
  }
  return cur;
}

/**
 * Resolve a constructor parameter's TypeScript type expression to a runtime token expression
 * for `static __nulweldParamTypes = [...]`, or `'undefined'` for primitives / unions /
 * explicit `@Inject(...)` / type-only imports.
 * @param {{
 *   name: string,
 *   typeText: string,
 *   hasInject: boolean,
 *   offset: number,
 * }} param
 * @param {{
 *   className: string,
 *   classTypeParams?: Set<string>,
 *   filename: string,
 *   source: string,
 *   typeOnlyImports: Set<string>,
 *   localTypeDecls: Set<string>,
 *   valueBindings: Set<string>,
 *   warnings: string[],
 *   onWarning?: (msg: string) => void,
 * }} ctx
 * @returns {string}
 */
function resolveParamTypeToken(param, ctx) {
  if (param.hasInject) return 'undefined';
  if (!param.typeText) return 'undefined';

  let t = unwrapOuterParens(stripTypeComments(param.typeText));
  if (!t) return 'undefined';

  // Handle nullable unions like `OrdersService | null | undefined`
  const unionParts = splitTopLevelType(t, 124).filter(Boolean); // `|`
  if (unionParts.length > 1) {
    const nonNullish = unionParts.filter((part) => {
      const p = unwrapOuterParens(part);
      return p !== 'null' && p !== 'undefined' && p !== 'void';
    });
    if (nonNullish.length !== 1) return 'undefined';
    t = unwrapOuterParens(nonNullish[0]);
  }

  // Reject intersections, tuples, object literals, arrays, function types, literals
  if (splitTopLevelType(t, 38).length > 1) return 'undefined'; // `&`
  if (t.endsWith('[]')) return 'undefined';
  const first = t.charCodeAt(0);
  if (first === 123 || first === 91 || first === 40 || first === 34 || first === 39 || first === 96 || (first >= 48 && first <= 57)) {
    return 'undefined';
  }
  if (t.includes('=>')) return 'undefined';

  // Strip trailing generic type arguments `<...>` if any (e.g. `MyGenericService<Order>`)
  let base = t;
  const ltIdx = t.indexOf('<');
  if (ltIdx !== -1) {
    const afterArgs = scanBalanced(t, ltIdx, 60, 62, t.length);
    if (afterArgs !== t.length) return 'undefined';
    base = t.slice(0, ltIdx).trim();
  }

  if (!VALID_TYPE_PATH_RE.test(base)) return 'undefined';

  const rootIdent = base.split('.')[0];
  if (NON_RUNTIME_TYPES.has(base) || NON_RUNTIME_TYPES.has(rootIdent)) {
    return 'undefined';
  }
  if (ctx.classTypeParams && ctx.classTypeParams.has(rootIdent)) {
    return 'undefined';
  }

  if (ctx.typeOnlyImports.has(rootIdent) && !ctx.valueBindings.has(rootIdent)) {
    const { line, col } = getLineCol(ctx.source, param.offset);
    const msg =
      `[${ctx.filename}:${line}:${col}] Constructor parameter '${param.name || '<destructured>'}' ` +
      `of class '${ctx.className}' uses type-only import '${base}'. ` +
      `Change 'import type { ${rootIdent} }' to a value import or add '@Inject(TOKEN)' for runtime DI.`;
    ctx.warnings.push(msg);
    if (typeof ctx.onWarning === 'function') ctx.onWarning(msg);
    return 'undefined';
  }

  if (ctx.localTypeDecls.has(rootIdent) && !ctx.valueBindings.has(rootIdent)) {
    return 'undefined';
  }

  return base;
}

// ---------------------------------------------------------------------------
// Recursive-Descent Decorator & Class Lowering Transformer
// ---------------------------------------------------------------------------

class DecoratorTransformer {
  /**
   * @param {string} source
   * @param {{
   *   filename?: string,
   *   onWarning?: (msg: string) => void,
   * }} [options]
   */
  constructor(source, options = {}) {
    this.src = source;
    this.len = source.length;
    this.filename = options.filename ?? 'input.ts';
    this.onWarning = options.onWarning;

    const bindings = analyzeTopLevelBindings(source);
    this.typeOnlyImports = bindings.typeOnlyImports;
    this.localTypeDecls = bindings.localTypeDecls;
    this.valueBindings = bindings.valueBindings;

    /** @type {string[]} */
    this.warnings = [];
    this.transformed = false;
    this.usesClassHelper = false;
    this.usesMemberHelper = false;
    this.usesParamHelper = false;
    this.anonCounter = 0;
    this.keyCounter = 0;
    this.accCounter = 0;
  }

  /**
   * @param {string} message
   * @param {number} offset
   * @returns {never}
   */
  syntaxError(message, offset) {
    const { line, col } = getLineCol(this.src, offset);
    throw new SyntaxError(`${this.filename}:${line}:${col}: ${message}`);
  }

  /**
   * Transform the whole file.
   * @returns {{
   *   code: string,
   *   transformed: boolean,
   *   usesClassHelper: boolean,
   *   usesMemberHelper: boolean,
   *   usesParamHelper: boolean,
   *   warnings: string[],
   * }}
   */
  transformAll() {
    const code = this.transformRange(0, this.len);
    return {
      code,
      transformed: this.transformed,
      usesClassHelper: this.usesClassHelper,
      usesMemberHelper: this.usesMemberHelper,
      usesParamHelper: this.usesParamHelper,
      warnings: this.warnings,
    };
  }

  /**
   * Scan and transform JS/TS code in `this.src.slice(start, end)`.
   * @param {number} start
   * @param {number} end
   * @param {'block' | 'expr'} [initialKind='block']
   * @returns {string}
   */
  transformRange(start, end, initialKind = 'block') {
    const src = this.src;
    let out = '';
    let p = start;
    const lex = new JsLexState(initialKind);

    const scanTemplateRemainder = () => {
      let chunk = '';
      while (p < end) {
        const tc = src.charCodeAt(p);
        if (tc === 92) {
          chunk += src.slice(p, Math.min(p + 2, end));
          p = Math.min(p + 2, end);
          continue;
        }
        if (tc === 96) {
          chunk += '`';
          p++;
          lex.onLiteral('template');
          return chunk;
        }
        if (tc === 36 && p + 1 < end && src.charCodeAt(p + 1) === 123) {
          chunk += '${';
          p += 2;
          lex.onOpenBrace(true);
          return chunk;
        }
        chunk += src[p++];
      }
      return chunk;
    };

    while (p < end) {
      const tokStart = p;
      const ch = src.charCodeAt(p);

      // Whitespace
      if (isWhitespace(ch)) {
        while (p < end && isWhitespace(src.charCodeAt(p))) {
          if (isLineBreak(src.charCodeAt(p))) lex.noteNewline();
          p++;
        }
        out += src.slice(tokStart, p);
        continue;
      }

      // Comments or regex
      if (ch === 47 && p + 1 < end) {
        const next = src.charCodeAt(p + 1);
        if (next === 47) {
          p += 2;
          while (p < end && !isLineBreak(src.charCodeAt(p))) p++;
          out += src.slice(tokStart, p);
          continue;
        }
        if (next === 42) {
          p += 2;
          while (p + 1 < end && !(src.charCodeAt(p) === 42 && src.charCodeAt(p + 1) === 47)) p++;
          p = Math.min(p + 2, end);
          if (hasNewlineBetween(src, tokStart, p)) lex.noteNewline();
          out += src.slice(tokStart, p);
          continue;
        }
        if (lex.canStartRegex()) {
          p = skipRegex(src, p, end);
          out += src.slice(tokStart, p);
          lex.onLiteral('regex');
          continue;
        }
      }

      // String literal
      if (ch === 34 || ch === 39) {
        p = skipString(src, p, end);
        out += src.slice(tokStart, p);
        lex.onLiteral('string');
        continue;
      }

      // Template literal
      if (ch === 96) {
        p++;
        out += '`' + scanTemplateRemainder();
        continue;
      }

      // Leading `@Decorator` before a class declaration/expression!
      if (ch === 64) {
        const isExprContext = lex.isExprContextBeforeDecl();
        const res = this.parseClassConstruct(p, end, { isExpression: isExprContext });
        out += res.code;
        p = res.nextPos;
        lex.prev = isExprContext
          ? { type: 'punct', value: ')', parenKind: 'expr' }
          : { type: 'punct', value: '}', closedKind: 'block' };
        lex.hadNewline = false;
        lex.pendingClass = null;
        lex.prevIdentStartedStmt = false;
        continue;
      }

      // Braces
      if (ch === 123) {
        lex.onOpenBrace(false);
        out += '{';
        p++;
        continue;
      }
      if (ch === 125) {
        out += '}';
        p++;
        const closed = lex.onCloseBrace();
        if (closed && closed.isTemplate) {
          out += scanTemplateRemainder();
        }
        continue;
      }

      // Identifiers & keywords (intercept `export [default] [@Dec] [abstract] class`, `abstract class`, `class`)
      if (isIdentStart(ch)) {
        const wordStart = p;
        p++;
        while (p < end && isIdentPart(src.charCodeAt(p))) p++;
        const word = src.slice(wordStart, p);
        const isProp = lex.prev.type === 'punct' && (lex.prev.value === '.' || lex.prev.value === '?.');

        if (!isProp && (word === 'export' || word === 'abstract' || word === 'class')) {
          if (this.looksLikeClassStart(wordStart, end)) {
            const isExprContext = word === 'class' && lex.isExprContextBeforeDecl();
            const res = this.parseClassConstruct(wordStart, end, { isExpression: isExprContext });
            out += res.code;
            p = res.nextPos;
            lex.prev = isExprContext
              ? { type: 'punct', value: '}', closedKind: 'expr' }
              : { type: 'punct', value: '}', closedKind: 'block' };
            lex.hadNewline = false;
            lex.pendingClass = null;
            lex.prevIdentStartedStmt = false;
            continue;
          }
        }

        out += word;
        lex.onIdent(word, isProp);
        continue;
      }

      // Number literal
      if (ch >= 48 && ch <= 57) {
        p++;
        while (p < end) {
          const nc = src.charCodeAt(p);
          if (isIdentPart(nc) || nc === 46) {
            if ((nc === 101 || nc === 69) && (src.charCodeAt(p + 1) === 43 || src.charCodeAt(p + 1) === 45)) {
              p += 2;
              continue;
            }
            p++;
          } else break;
        }
        out += src.slice(tokStart, p);
        lex.onLiteral('number');
        continue;
      }

      // Multi-char punctuator
      let mp = '';
      for (let i = 0; i < MULTI_PUNCTS.length; i++) {
        if (src.startsWith(MULTI_PUNCTS[i], p)) {
          mp = MULTI_PUNCTS[i];
          break;
        }
      }
      if (mp) {
        out += mp;
        p += mp.length;
        lex.onPunct(mp);
        continue;
      }

      // Single-char punctuator
      const single = src[p++];
      out += single;
      lex.onPunct(single);
    }

    return out;
  }

  /**
   * Lookahead check: does `start` begin `[export [default]] [@Dec...] [abstract] class`?
   * @param {number} start
   * @param {number} end
   * @returns {boolean}
   */
  looksLikeClassStart(start, end) {
    const src = this.src;
    let p = start;

    const readWord = () => {
      if (p >= end || !isIdentStart(src.charCodeAt(p))) return '';
      const s = p;
      let q = p + 1;
      while (q < end && isIdentPart(src.charCodeAt(q))) q++;
      return src.slice(s, q);
    };

    const isClassKeywordAt = (pos) => {
      const afterClass = skipWsAndComments(src, pos + 5, end);
      if (afterClass >= end) return false;
      const nextCh = src.charCodeAt(afterClass);
      return nextCh === 123 || nextCh === 60 || isIdentStart(nextCh);
    };

    const w1 = readWord();
    if (w1 === 'export') {
      p = skipWsAndComments(src, p + 6, end);
      const w2 = readWord();
      if (w2 === 'default') {
        p = skipWsAndComments(src, p + 7, end);
      }
      // Optional decorators after `export [default]`
      while (p < end && src.charCodeAt(p) === 64) {
        const dec = this.scanSingleDecorator(p, end);
        p = skipWsAndComments(src, dec.end, end);
      }
      const w3 = readWord();
      if (w3 === 'abstract') {
        p = skipWsAndComments(src, p + 8, end);
        return readWord() === 'class' && isClassKeywordAt(p);
      }
      return w3 === 'class' && isClassKeywordAt(p);
    }

    if (w1 === 'abstract') {
      p = skipWsAndComments(src, p + 8, end);
      return readWord() === 'class' && isClassKeywordAt(p);
    }

    return w1 === 'class' && isClassKeywordAt(p);
  }

  /**
   * Scan a single decorator starting at `@` (`@Ident`, `@ns.Dec(args)`, `@Dec<T>(args)`, `@(expr)`).
   * Returns `{ expr, start, end }` where `expr` is the JS/TS expression AFTER `@`.
   * @param {number} atPos
   * @param {number} end
   * @returns {{ expr: string, start: number, end: number }}
   */
  scanSingleDecorator(atPos, end) {
    const src = this.src;
    if (atPos >= end || src.charCodeAt(atPos) !== 64) {
      this.syntaxError('Expected decorator starting with "@"', atPos);
    }
    let p = skipWsAndComments(src, atPos + 1, end);
    const exprStart = p;

    if (p >= end) {
      this.syntaxError('Unexpected end of input after "@"', atPos);
    }

    const ch = src.charCodeAt(p);
    if (ch === 40) {
      // Parenthesized decorator `@(expr)`
      const afterParen = scanBalanced(src, p, 40, 41, end);
      if (afterParen === -1) this.syntaxError('Unterminated parenthesized decorator', p);
      p = afterParen;
    } else if (isIdentStart(ch)) {
      p++;
      while (p < end && isIdentPart(src.charCodeAt(p))) p++;
    } else {
      this.syntaxError(`Unexpected token '${src[p]}' after '@'`, p);
    }

    // Consume chained member accesses `.foo`, `[expr]`, optional generic `<T>(...)`, and calls `(...)`
    while (p < end) {
      const next = skipWsAndComments(src, p, end);
      if (next >= end) break;
      const nc = src.charCodeAt(next);

      // `.ident`
      if (nc === 46) {
        const afterDot = skipWsAndComments(src, next + 1, end);
        if (afterDot < end && isIdentStart(src.charCodeAt(afterDot))) {
          p = afterDot + 1;
          while (p < end && isIdentPart(src.charCodeAt(p))) p++;
          continue;
        }
        break;
      }

      // `[computed]` (only if on the same line, to avoid eating `[computedMember]()` of next class member!)
      if (nc === 91 && !hasNewlineBetween(src, p, next)) {
        const afterBracket = scanBalanced(src, next, 91, 93, end);
        if (afterBracket === -1) this.syntaxError('Unterminated computed access in decorator', next);
        p = afterBracket;
        continue;
      }

      // Optional TS generic type arguments `<...>` followed immediately by `(`
      if (nc === 60 && !hasNewlineBetween(src, p, next)) {
        const afterAngle = scanBalanced(src, next, 60, 62, end);
        if (afterAngle !== -1) {
          const afterGenericWs = skipWsAndComments(src, afterAngle, end);
          if (afterGenericWs < end && src.charCodeAt(afterGenericWs) === 40) {
            const afterCall = scanBalanced(src, afterGenericWs, 40, 41, end);
            if (afterCall === -1) this.syntaxError('Unterminated decorator call arguments', afterGenericWs);
            p = afterCall;
            continue;
          }
        }
        break;
      }

      // Call arguments `(...)` (allow same-line or immediate call; do NOT eat parens on next line if not a call? Wait: `@Dec\n(arg)` is rare, `@Dec(\n arg\n)` has `(` on same line)
      if (nc === 40 && !hasNewlineBetween(src, p, next)) {
        const afterCall = scanBalanced(src, next, 40, 41, end);
        if (afterCall === -1) this.syntaxError('Unterminated decorator call arguments', next);
        p = afterCall;
        continue;
      }

      break;
    }

    const rawExpr = this.transformRange(exprStart, p, 'expr');
    return {
      expr: collapseInlineJs(rawExpr),
      start: atPos,
      end: p,
    };
  }

  /**
   * Parse and lower a class declaration or class expression (with optional leading/member/param decorators).
   * @param {number} start
   * @param {number} end
   * @param {{ isExpression: boolean }} opts
   * @returns {{ code: string, nextPos: number }}
   */
  parseClassConstruct(start, end, opts) {
    const src = this.src;
    let p = start;

    /** @type {Array<{ expr: string, start: number, end: number }>} */
    const classDecorators = [];
    let leadingNewlines = '';

    // 1. Collect leading decorators BEFORE `export` / `abstract` / `class`
    while (p < end) {
      const wsEnd = skipWsAndComments(src, p, end);
      if (wsEnd < end && src.charCodeAt(wsEnd) === 64) {
        leadingNewlines += preserveNewlines(src.slice(p, wsEnd));
        const dec = this.scanSingleDecorator(wsEnd, end);
        classDecorators.push(dec);
        leadingNewlines += preserveNewlines(src.slice(dec.start, dec.end));
        p = dec.end;
      } else {
        if (classDecorators.length > 0) {
          leadingNewlines += preserveNewlines(src.slice(p, wsEnd));
          p = wsEnd;
        }
        break;
      }
    }

    const readWordAt = (pos) => {
      if (pos >= end || !isIdentStart(src.charCodeAt(pos))) return '';
      let q = pos + 1;
      while (q < end && isIdentPart(src.charCodeAt(q))) q++;
      return src.slice(pos, q);
    };

    // 2. Parse optional `export [default]`
    let isExport = false;
    let isDefault = false;
    if (readWordAt(p) === 'export') {
      isExport = true;
      p += 6;
      const afterExp = skipWsAndComments(src, p, end);
      leadingNewlines += preserveNewlines(src.slice(p, afterExp));
      p = afterExp;
      if (readWordAt(p) === 'default') {
        isDefault = true;
        p += 7;
        const afterDef = skipWsAndComments(src, p, end);
        leadingNewlines += preserveNewlines(src.slice(p, afterDef));
        p = afterDef;
      }
    }

    // 3. Collect decorators placed AFTER `export [default]` (ES/TS 5 syntax: `export @Dec class Foo`)
    while (p < end && src.charCodeAt(p) === 64) {
      const dec = this.scanSingleDecorator(p, end);
      classDecorators.push(dec);
      leadingNewlines += preserveNewlines(src.slice(dec.start, dec.end));
      const afterDec = skipWsAndComments(src, dec.end, end);
      leadingNewlines += preserveNewlines(src.slice(dec.end, afterDec));
      p = afterDec;
    }

    // 4. Optional `abstract`
    let isAbstract = false;
    const abstractStart = p;
    if (readWordAt(p) === 'abstract') {
      isAbstract = true;
      p += 8;
      const afterAbs = skipWsAndComments(src, p, end);
      p = afterAbs;
    }

    // 5. Expect `class`
    const classKwStart = p;
    if (readWordAt(p) !== 'class') {
      this.syntaxError(`Expected 'class' after decorator(s)`, p);
    }
    p += 5;

    // 6. Optional class name
    const beforeNameWs = p;
    p = skipWsAndComments(src, p, end);
    let className = '';
    const candidateName = readWordAt(p);
    if (candidateName && candidateName !== 'extends' && candidateName !== 'implements') {
      className = candidateName;
      p += className.length;
    }

    // 7. Scan class header (`<TypeParams>`, `extends ...`, `implements ...`) up to `{`
    const headerStart = p;
    /** @type {Set<string>} */
    const classTypeParams = new Set();
    const afterNameWs = skipWsAndComments(src, headerStart, end);
    if (afterNameWs < end && src.charCodeAt(afterNameWs) === 60) {
      const afterGeneric = scanBalanced(src, afterNameWs, 60, 62, end);
      if (afterGeneric !== -1) {
        const inner = stripTypeComments(src.slice(afterNameWs + 1, afterGeneric - 1));
        for (const rawParam of splitTopLevelType(inner, 44)) {
          let part = rawParam.trim();
          // Strip TS 5.0+ variance / const modifiers (`const`, `in`, `out`)
          while (true) {
            const modMatch = /^(const|in|out)\s+/.exec(part);
            if (!modMatch) break;
            part = part.slice(modMatch[0].length).trim();
          }
          const nameMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)/.exec(part);
          if (nameMatch) {
            classTypeParams.add(nameMatch[1]);
          }
        }
      }
    }

    let hasSuperClass = false;
    let extendsExprStart = -1;
    let extendsExprEnd = -1;
    let headerAngle = 0;
    let headerParen = 0;
    let headerBracket = 0;
    let headerBrace = 0;
    const headerLex = new JsLexState('expr');

    while (p < end) {
      const ch = src.charCodeAt(p);
      if (isWhitespace(ch)) {
        if (isLineBreak(ch)) headerLex.noteNewline();
        p++;
        continue;
      }
      if (ch === 34 || ch === 39) {
        p = skipString(src, p, end);
        headerLex.onLiteral('string');
        continue;
      }
      if (ch === 96) {
        p = skipTemplate(src, p, end);
        headerLex.onLiteral('template');
        continue;
      }
      if (ch === 47) {
        if (p + 1 < end && (src.charCodeAt(p + 1) === 47 || src.charCodeAt(p + 1) === 42)) {
          const cStart = p;
          p = skipWsAndComments(src, p, end);
          if (hasNewlineBetween(src, cStart, p)) headerLex.noteNewline();
          continue;
        }
        if (headerAngle === 0 && headerLex.canStartRegex()) {
          p = skipRegex(src, p, end);
          headerLex.onLiteral('regex');
          continue;
        }
      }
      if (headerAngle === 0 && headerParen === 0 && headerBracket === 0 && headerBrace === 0) {
        if (ch === 123) break; // opening `{` of class body!
      }
      if (isIdentStart(ch)) {
        const ws = p;
        let q = p + 1;
        while (q < end && isIdentPart(src.charCodeAt(q))) q++;
        const w = src.slice(ws, q);
        if (headerAngle === 0 && headerParen === 0 && headerBracket === 0 && headerBrace === 0) {
          if (w === 'extends') {
            hasSuperClass = true;
            extendsExprStart = q;
          } else if (w === 'implements' && hasSuperClass && extendsExprEnd === -1) {
            extendsExprEnd = ws;
          }
        }
        const isProp = headerLex.prev.type === 'punct' && (headerLex.prev.value === '.' || headerLex.prev.value === '?.');
        headerLex.onIdent(w, isProp);
        p = q;
        continue;
      }
      if (ch >= 48 && ch <= 57) {
        p++;
        while (p < end && (isIdentPart(src.charCodeAt(p)) || src.charCodeAt(p) === 46)) p++;
        headerLex.onLiteral('number');
        continue;
      }
      if (ch === 60) {
        headerAngle++;
        headerLex.onPunct('<');
      } else if (ch === 62) {
        if (p > 0 && src.charCodeAt(p - 1) === 61) {
          headerLex.onPunct('=>');
          p++;
          continue;
        }
        if (headerAngle > 0) headerAngle--;
        headerLex.onPunct('>');
      } else if (ch === 40) {
        headerParen++;
        headerLex.onPunct('(');
      } else if (ch === 41) {
        if (headerParen > 0) headerParen--;
        headerLex.onPunct(')');
      } else if (ch === 91) {
        headerBracket++;
        headerLex.onPunct('[');
      } else if (ch === 93) {
        if (headerBracket > 0) headerBracket--;
        headerLex.onPunct(']');
      } else if (ch === 123) {
        headerBrace++;
        headerLex.onOpenBrace(false);
      } else if (ch === 125) {
        if (headerBrace > 0) headerBrace--;
        headerLex.onCloseBrace();
      } else {
        let mp = '';
        for (let mi = 0; mi < MULTI_PUNCTS.length; mi++) {
          if (src.startsWith(MULTI_PUNCTS[mi], p)) {
            mp = MULTI_PUNCTS[mi];
            break;
          }
        }
        if (mp) {
          headerLex.onPunct(mp);
          p += mp.length;
          continue;
        }
        headerLex.onPunct(src[p]);
      }
      p++;
    }

    if (p >= end || src.charCodeAt(p) !== 123) {
      this.syntaxError(`Expected '{' for class body`, classKwStart);
    }

    const bodyOpenPos = p;
    if (hasSuperClass && extendsExprStart !== -1 && extendsExprEnd === -1) {
      extendsExprEnd = bodyOpenPos;
    }

    const bodyCloseAfter = scanBalanced(src, bodyOpenPos, 123, 125, end, 'class');
    if (bodyCloseAfter === -1) {
      this.syntaxError(`Unterminated class body for '${className || '<anonymous>'}'`, bodyOpenPos);
    }
    const bodyClosePos = bodyCloseAfter - 1;

    // Transform any nested decorated classes inside the `extends` expression and detect outer `await`
    let headerSuffix = src.slice(headerStart, bodyOpenPos); // `<T> extends Base implements I `
    let extendsTransformed = false;
    let extendsHasAwait = false;
    if (hasSuperClass && extendsExprStart !== -1 && extendsExprEnd > extendsExprStart) {
      const rawExtends = src.slice(extendsExprStart, extendsExprEnd);
      const transformedExtends = this.transformRange(extendsExprStart, extendsExprEnd, 'expr');
      if (transformedExtends !== rawExtends) {
        extendsTransformed = true;
        headerSuffix =
          src.slice(headerStart, extendsExprStart) +
          transformedExtends +
          src.slice(extendsExprEnd, bodyOpenPos);
      }
      extendsHasAwait = containsOuterAwait(transformedExtends);
    }

    // Synthesize an internal name when anonymous (`export default class {}` or `@Dec class {}`)
    const syntheticName = !className;
    const targetIdent = className || `__nulweld_class_${this.anonCounter++}`;

    // 8. Parse and transform the class body!
    const bodyResult = this.parseClassBody(bodyOpenPos + 1, bodyClosePos, {
      classIdent: targetIdent,
      classTypeParams,
      hasSuperClass,
      hasClassDecorators: classDecorators.length > 0,
    });

    const hasAnyDecorationOrTransform =
      classDecorators.length > 0 ||
      bodyResult.hasMemberDecorators ||
      bodyResult.hasParamDecorators ||
      bodyResult.hasParamProps ||
      bodyResult.hasAccessorFields ||
      bodyResult.hasNestedTransforms ||
      extendsTransformed;

    // If this plain class has zero decorators, param props, accessors, or nested transforms, emit verbatim
    if (!hasAnyDecorationOrTransform) {
      return {
        code: src.slice(start, bodyOpenPos + 1) + bodyResult.bodyCode + '}',
        nextPos: bodyCloseAfter,
      };
    }

    this.transformed = true;

    // Static `__nulweldParamTypes` emitted at top of class body (on opening `{` line to keep line numbers exact)
    const staticParamTypesStmt = bodyResult.emitParamTypes
      ? ` static __nulweldParamTypes = [${bodyResult.paramTypeTokens.join(', ')}];`
      : '';

    // Assemble post-class decoration statements in standard TS order:
    // 1. Instance member param & member decorators (already ordered in bodyResult.instanceRegs)
    // 2. Static member param & member decorators (bodyResult.staticRegs)
    // 3. Constructor param decorators (bodyResult.ctorParamRegs)
    // 4. Class decorators (`Target = __applyClassDecorators([...], Target)`)
    /** @type {string[]} */
    const postStmts = [
      ...bodyResult.instanceRegs,
      ...bodyResult.staticRegs,
      ...bodyResult.ctorParamRegs,
    ];

    if (bodyResult.emitParamTypes && classDecorators.length === 0) {
      postStmts.push(
        `Object.defineProperty(${targetIdent}, Symbol.for('nulweld.paramTypes'), { value: ${targetIdent}.__nulweldParamTypes, writable: true, enumerable: false, configurable: true })`,
      );
    }

    if (classDecorators.length > 0) {
      this.usesClassHelper = true;
      const decList = classDecorators.map((d) => d.expr).join(', ');
      postStmts.push(`${targetIdent} = __applyClassDecorators([${decList}], ${targetIdent})`);
    }

    const hoistedKeyDecls = bodyResult.hoistedKeys.map((k) =>
      k.initExpr !== undefined ? `let ${k.varName} = (${k.initExpr});` : `let ${k.varName};`,
    );
    const hoistedPrefix = hoistedKeyDecls.length > 0 ? `${hoistedKeyDecls.join(' ')} ` : '';

    const abstractPrefix = isAbstract ? src.slice(abstractStart, classKwStart) : '';
    const wsBeforeHeader = src.slice(beforeNameWs, headerStart);
    const needsTrailingSpace =
      headerSuffix.length > 0 &&
      isIdentStart(headerSuffix.charCodeAt(0)) &&
      (wsBeforeHeader.length === 0 || !isWhitespace(wsBeforeHeader.charCodeAt(wsBeforeHeader.length - 1)));
    const nameSegment = syntheticName
      ? ` ${targetIdent}${wsBeforeHeader}${needsTrailingSpace ? ' ' : ''}`
      : wsBeforeHeader;

    // Case A: Class expression (`const C = @Dec() class Foo { ... }` or `const C = class { constructor(public x: number) {} }`)
    if (opts.isExpression && !isExport) {
      if (postStmts.length === 0 && hoistedKeyDecls.length === 0) {
        // No decorators or hoisted keys — emit class expression directly (preserves anonymous form & outer await)
        const exprName = syntheticName ? wsBeforeHeader : nameSegment;
        return {
          code: `${leadingNewlines}class${exprName}${headerSuffix}{${staticParamTypesStmt}${bodyResult.bodyCode}}`,
          nextPos: bodyCloseAfter,
        };
      }
      const classDecl = `${hoistedPrefix}class${nameSegment}${headerSuffix}{${staticParamTypesStmt}${bodyResult.bodyCode}}`;
      const regChain = postStmts.length > 0 ? ` ${postStmts.join('; ')};` : '';
      const needsAsyncIife =
        extendsHasAwait ||
        bodyResult.hasOuterAwait ||
        classDecorators.some((d) => containsOuterAwait(d.expr));
      if (needsAsyncIife) {
        return {
          code: `(await (async () => { ${leadingNewlines}${classDecl}${regChain} return ${targetIdent}; })())`,
          nextPos: bodyCloseAfter,
        };
      }
      return {
        code: `(() => { ${leadingNewlines}${classDecl}${regChain} return ${targetIdent}; })()`,
        nextPos: bodyCloseAfter,
      };
    }

    // Case B: `export default [abstract] class [Name] { ... }`
    if (isExport && isDefault) {
      const classDecl = `${leadingNewlines}${hoistedPrefix}${abstractPrefix}class${nameSegment}${headerSuffix}{${staticParamTypesStmt}${bodyResult.bodyCode}}`;
      const regChain = postStmts.length > 0 ? ` ${postStmts.join('; ')};` : '';
      return {
        code: `${classDecl}${regChain} export default ${targetIdent};`,
        nextPos: bodyCloseAfter,
      };
    }

    // Case C: `export [abstract] class Name { ... }` or `[abstract] class Name { ... }`
    const exportPrefix = isExport ? 'export ' : '';
    const classDecl = `${leadingNewlines}${hoistedPrefix}${exportPrefix}${abstractPrefix}class${nameSegment}${headerSuffix}{${staticParamTypesStmt}${bodyResult.bodyCode}}`;
    const regChain = postStmts.length > 0 ? ` ${postStmts.join('; ')};` : '';
    return {
      code: `${classDecl}${regChain}`,
      nextPos: bodyCloseAfter,
    };
  }

  /**
   * Parse and transform every member inside a class body `src.slice(bodyStart, bodyEnd)`.
   * Uses two-phase chunk assembly so parameter properties and initialized instance fields
   * are ordered cleanly regardless of whether the constructor appears before or after fields.
   * @param {number} bodyStart
   * @param {number} bodyEnd
   * @param {{ classIdent: string, classTypeParams?: Set<string>, hasSuperClass: boolean, hasClassDecorators: boolean }} ctx
   */
  parseClassBody(bodyStart, bodyEnd, ctx) {
    const src = this.src;
    let p = bodyStart;

    /**
     * @type {Array<
     *   | { kind: 'raw', text: string }
     *   | { kind: 'constructor', prefix: string, bodyInner: string, propAssignments: string[] }
     *   | {
     *       kind: 'instanceFieldInit',
     *       rawEmitted: string,
     *       replacementWhenLowered: string,
     *       assignStmt: string,
     *       deferredComputedHoist?: {
     *         existingVar: string | null,
     *         rawKeyInner: string,
     *         collapsedKey: string,
     *         hasAwait: boolean,
     *         decNewlines: string,
     *         fieldNewlines: string,
     *         collapsedInit: string,
     *       },
     *     }
     * >}
     */
    const parts = [];

    /** @type {string[]} */
    const instanceRegs = [];
    /** @type {string[]} */
    const staticRegs = [];
    /** @type {string[]} */
    const ctorParamRegs = [];
    /** @type {Array<{ varName: string, initExpr?: string }>} */
    const hoistedKeys = [];

    let hasMemberDecorators = false;
    let hasParamDecorators = false;
    let hasParamProps = false;
    let hasAccessorFields = false;
    let hasNestedTransforms = false;
    let hasOuterAwait = false;

    /** @type {Array<any> | null} */
    let ctorParsedParams = null;

    /**
     * Pending decorators collected from TypeScript method/constructor overload signatures
     * (`!hasBody`), carried forward onto the matching implementation member.
     * @type {Map<string, { memberDecorators: Array<{ expr: string, start: number, end: number }>, paramDecorators: Map<number, Array<{ expr: string, start: number, end: number }>> }>}
     */
    const pendingOverloadDecorators = new Map();

    const readIdent = (pos) => {
      if (pos >= bodyEnd || !isIdentStart(src.charCodeAt(pos))) return '';
      let q = pos + 1;
      while (q < bodyEnd && isIdentPart(src.charCodeAt(q))) q++;
      return src.slice(pos, q);
    };

    while (p < bodyEnd) {
      const wsStart = p;
      p = skipWsAndComments(src, p, bodyEnd);
      if (p > wsStart) {
        parts.push({ kind: 'raw', text: src.slice(wsStart, p) });
      }
      if (p >= bodyEnd) break;

      // Stray empty semicolon in class body
      if (src.charCodeAt(p) === 59) {
        parts.push({ kind: 'raw', text: ';' });
        p++;
        continue;
      }

      // Static initialization block `static { ... }`
      if (readIdent(p) === 'static') {
        const afterStatic = skipWsAndComments(src, p + 6, bodyEnd);
        if (afterStatic < bodyEnd && src.charCodeAt(afterStatic) === 123) {
          const blockEnd = scanBalanced(src, afterStatic, 123, 125, bodyEnd, 'block');
          if (blockEnd === -1) this.syntaxError('Unterminated static block', afterStatic);
          const innerTransformed = this.transformRange(afterStatic + 1, blockEnd - 1);
          if (innerTransformed !== src.slice(afterStatic + 1, blockEnd - 1)) {
            hasNestedTransforms = true;
          }
          parts.push({ kind: 'raw', text: src.slice(p, afterStatic + 1) + innerTransformed + '}' });
          p = blockEnd;
          continue;
        }
      }

      // 1. Collect member decorators (`@Dec(...)`)
      /** @type {Array<{ expr: string, start: number, end: number }>} */
      const memberDecorators = [];
      let decNewlines = '';
      while (p < bodyEnd && src.charCodeAt(p) === 64) {
        const dec = this.scanSingleDecorator(p, bodyEnd);
        memberDecorators.push(dec);
        if (containsOuterAwait(dec.expr)) hasOuterAwait = true;
        decNewlines += preserveNewlines(src.slice(dec.start, dec.end));
        const afterDec = skipWsAndComments(src, dec.end, bodyEnd);
        decNewlines += preserveNewlines(src.slice(dec.end, afterDec));
        p = afterDec;
      }

      if (p >= bodyEnd) {
        if (decNewlines) parts.push({ kind: 'raw', text: decNewlines });
        break;
      }

      const memberStart = p;

      // 2. Parse member modifiers (disambiguated via lookahead so methods named `get()`, `set()`, `accessor()`, etc. work!)
      let isStatic = false;
      let isGetter = false;
      let isSetter = false;
      let isAbstract = false;
      let isDeclare = false;
      let isAsync = false;
      let isGenerator = false;
      let isAccessor = false;

      while (p < bodyEnd) {
        const ch = src.charCodeAt(p);
        if (ch === 42) { // generator `*`
          isGenerator = true;
          p = skipWsAndComments(src, p + 1, bodyEnd);
          continue;
        }
        const word = readIdent(p);
        if (!word || !MEMBER_MODIFIERS.has(word)) break;

        // Disambiguate modifier vs member name using next non-ws token
        const afterWord = skipWsAndComments(src, p + word.length, bodyEnd);
        if (afterWord >= bodyEnd) break;
        // Per ECMAScript / TS grammar, `accessor` and `async` have `[no LineTerminator here]` before the property name
        if ((word === 'accessor' || word === 'async') && hasNewlineBetween(src, p + word.length, afterWord)) {
          break;
        }
        const nc = src.charCodeAt(afterWord);
        const nextStartsMember =
          isIdentStart(nc) ||
          nc === 35 || // #private
          nc === 91 || // [computed]
          nc === 34 || // "str"
          nc === 39 || // 'str'
          (word !== 'accessor' && nc === 42) || // *gen
          (nc >= 48 && nc <= 57); // numeric key
        if (!nextStartsMember) break;

        if (word === 'static') isStatic = true;
        else if (word === 'get') isGetter = true;
        else if (word === 'set') isSetter = true;
        else if (word === 'abstract') isAbstract = true;
        else if (word === 'declare') isDeclare = true;
        else if (word === 'async') isAsync = true;
        else if (word === 'accessor') isAccessor = true;

        p = afterWord;
      }

      // 3. Parse member name (identifier, `#private`, `[computed]`, `'str'`, `"str"`, number)
      const nameStart = p;
      let nameEnd = p;
      let memberName = '';
      let keyExpr = '';
      let rawComputedInner = '';
      let transformedComputedInner = '';
      let isComputed = false;
      let isIndexSignature = false;

      const nameCh = src.charCodeAt(p);
      if (nameCh === 91) { // `[computed]` or TS index signature `[key: string]: any`
        const afterBracket = scanBalanced(src, p, 91, 93, bodyEnd);
        if (afterBracket === -1) this.syntaxError('Unterminated computed property name', p);
        const inside = src.slice(p + 1, afterBracket - 1).trim();
        // Distinguish TS index signature `[k: string]: V` (contains top-level `:` inside brackets)
        const colonSplit = splitTopLevelType(inside, 58);
        if (colonSplit.length > 1 && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(colonSplit[0])) {
          isIndexSignature = true;
        } else {
          isComputed = true;
          memberName = inside;
          rawComputedInner = src.slice(p + 1, afterBracket - 1);
          transformedComputedInner = this.transformRange(p + 1, afterBracket - 1, 'expr');
          if (transformedComputedInner !== rawComputedInner) {
            hasNestedTransforms = true;
          }
          keyExpr = collapseInlineJs(transformedComputedInner);
          if (containsOuterAwait(transformedComputedInner)) {
            hasOuterAwait = true;
          }
        }
        p = afterBracket;
        nameEnd = afterBracket;
      } else if (nameCh === 34 || nameCh === 39) {
        const strEnd = skipString(src, p, bodyEnd);
        memberName = src.slice(p, strEnd);
        keyExpr = memberName;
        p = strEnd;
        nameEnd = strEnd;
      } else if (nameCh === 35) { // `#privateField`
        p++;
        while (p < bodyEnd && isIdentPart(src.charCodeAt(p))) p++;
        memberName = src.slice(nameStart, p);
        keyExpr = JSON.stringify(memberName);
        nameEnd = p;
        if (memberDecorators.length > 0) {
          this.syntaxError(
            `Decorators on private class member '${memberName}' are not supported; use TypeScript 'private ${memberName.slice(1)}' instead`,
            memberStart,
          );
        }
      } else if (isIdentStart(nameCh)) {
        p++;
        while (p < bodyEnd && isIdentPart(src.charCodeAt(p))) p++;
        memberName = src.slice(nameStart, p);
        keyExpr = JSON.stringify(memberName);
        nameEnd = p;
      } else if (nameCh >= 48 && nameCh <= 57) {
        p++;
        while (p < bodyEnd && (isIdentPart(src.charCodeAt(p)) || src.charCodeAt(p) === 46)) p++;
        memberName = src.slice(nameStart, p);
        keyExpr = memberName;
        nameEnd = p;
      } else {
        this.syntaxError(`Unexpected token '${src[p]}' in class body`, p);
      }

      // Skip optional `?` or `!` after member name
      let afterName = skipWsAndComments(src, p, bodyEnd);
      if (afterName < bodyEnd && (src.charCodeAt(afterName) === 63 || src.charCodeAt(afterName) === 33)) {
        p = afterName + 1;
        afterName = skipWsAndComments(src, p, bodyEnd);
      }

      // Check whether this member is a METHOD / CONSTRUCTOR / ACCESSOR (followed by `(` or `<...>` then `(`)
      let paramListOpenPos = -1;
      if (!isIndexSignature && afterName < bodyEnd) {
        const ac = src.charCodeAt(afterName);
        if (ac === 40) { // `(`
          paramListOpenPos = afterName;
        } else if (ac === 60) { // `<TypeParams>(`
          const afterGen = scanBalanced(src, afterName, 60, 62, bodyEnd);
          if (afterGen !== -1) {
            const afterGenWs = skipWsAndComments(src, afterGen, bodyEnd);
            if (afterGenWs < bodyEnd && src.charCodeAt(afterGenWs) === 40) {
              paramListOpenPos = afterGenWs;
            }
          }
        }
      }

      if (paramListOpenPos !== -1) {
        if (isAccessor) {
          this.syntaxError(`'accessor' modifier cannot be applied to a method '${memberName}'`, memberStart);
        }

        // ---- METHOD / CONSTRUCTOR / GETTER / SETTER ----
        const paramListAfterClose = scanBalanced(src, paramListOpenPos, 40, 41, bodyEnd);
        if (paramListAfterClose === -1) {
          this.syntaxError(`Unterminated parameter list for '${memberName}'`, paramListOpenPos);
        }

        const isConstructor =
          !isStatic && !isComputed && !isGetter && !isSetter && !isAsync && !isGenerator &&
          memberName === 'constructor';

        const parsedParams = this.parseParameterList(
          paramListOpenPos + 1,
          paramListAfterClose - 1,
          { isConstructor },
        );

        for (const param of parsedParams.params) {
          for (const d of param.decorators) {
            if (containsOuterAwait(d.expr)) hasOuterAwait = true;
          }
        }

        // Scan optional return type annotation up to `{`, `;`, or ASI newline
        let retEnd = skipWsAndComments(src, paramListAfterClose, bodyEnd);
        if (retEnd < bodyEnd && src.charCodeAt(retEnd) === 58) { // `:`
          retEnd = this.scanReturnTypeEnd(retEnd + 1, bodyEnd);
        }

        const bodyStartCheck = skipWsAndComments(src, retEnd, bodyEnd);
        const hasBody = bodyStartCheck < bodyEnd && src.charCodeAt(bodyStartCheck) === 123;
        const overloadKey = isConstructor
          ? 'ctor'
          : `${isStatic ? 'static:' : 'inst:'}${isGetter ? 'get:' : isSetter ? 'set:' : ''}${keyExpr}`;

        if (memberName.startsWith('#') && parsedParams.params.some((param) => param.decorators.length > 0)) {
          this.syntaxError(
            `Parameter decorators on private class method '${memberName}' are not supported; use TypeScript 'private ${memberName.slice(1)}' instead`,
            memberStart,
          );
        }

        if (!hasBody) {
          // Abstract method or TypeScript overload signature without `{ ... }`
          // Carry forward overload signature decorators onto the matching method implementation!
          if (!isAbstract && (memberDecorators.length > 0 || parsedParams.params.some((param) => param.decorators.length > 0))) {
            let bucket = pendingOverloadDecorators.get(overloadKey);
            if (!bucket) {
              bucket = { memberDecorators: [], paramDecorators: new Map() };
              pendingOverloadDecorators.set(overloadKey, bucket);
            }
            if (memberDecorators.length > 0) {
              bucket.memberDecorators.push(...memberDecorators);
            }
            for (const param of parsedParams.params) {
              if (param.decorators.length > 0) {
                const prevParamDecs = bucket.paramDecorators.get(param.runtimeIndex) || [];
                prevParamDecs.push(...param.decorators);
                bucket.paramDecorators.set(param.runtimeIndex, prevParamDecs);
              }
            }
          }
          let sigEnd = retEnd;
          if (bodyStartCheck < bodyEnd && src.charCodeAt(bodyStartCheck) === 59) {
            sigEnd = bodyStartCheck + 1;
          }
          parts.push({
            kind: 'raw',
            text:
              decNewlines +
              src.slice(memberStart, paramListOpenPos + 1) +
              parsedParams.emittedParams +
              src.slice(paramListAfterClose - 1, sigEnd),
          });
          p = sigEnd;
          continue;
        }

        // Merge any pending decorators carried from preceding TS overload signature(s)
        const pendingOverload = pendingOverloadDecorators.get(overloadKey);
        if (pendingOverload) {
          pendingOverloadDecorators.delete(overloadKey);
          if (pendingOverload.memberDecorators.length > 0) {
            memberDecorators.unshift(...pendingOverload.memberDecorators);
          }
          for (const [idx, decs] of pendingOverload.paramDecorators.entries()) {
            const targetParam = parsedParams.params.find((param) => param.runtimeIndex === idx);
            if (targetParam) {
              targetParam.decorators.unshift(...decs);
            } else {
              parsedParams.params.push({
                name: '',
                runtimeIndex: idx,
                isParamProp: false,
                typeText: '',
                hasInject: decs.some((d) => INJECT_DECORATOR_RE.test(d.expr)),
                decorators: [...decs],
                offset: memberStart,
              });
            }
          }
        }

        const methodBodyCloseAfter = scanBalanced(src, bodyStartCheck, 123, 125, bodyEnd, 'block');
        if (methodBodyCloseAfter === -1) {
          this.syntaxError(`Unterminated method body for '${memberName}'`, bodyStartCheck);
        }

        const rawBodyInner = src.slice(bodyStartCheck + 1, methodBodyCloseAfter - 1);
        const transformedBodyInner = this.transformRange(bodyStartCheck + 1, methodBodyCloseAfter - 1);
        if (transformedBodyInner !== rawBodyInner) {
          hasNestedTransforms = true;
        }

        if (isConstructor) {
          const propAssignments = parsedParams.params
            .filter((param) => param.isParamProp && param.name)
            .map((param) => `this.${param.name} = ${param.name};`);

          if (propAssignments.length > 0) {
            hasParamProps = true;
          }

          ctorParsedParams = parsedParams.params;

          for (const param of parsedParams.params) {
            if (param.decorators.length > 0) {
              hasParamDecorators = true;
              this.usesParamHelper = true;
              const decList = param.decorators.map((d) => d.expr).join(', ');
              ctorParamRegs.push(
                `__applyParamDecorators([${decList}], ${ctx.classIdent}, undefined, ${param.runtimeIndex})`,
              );
            }
          }

          parts.push({
            kind: 'constructor',
            prefix:
              decNewlines +
              src.slice(memberStart, paramListOpenPos + 1) +
              parsedParams.emittedParams +
              src.slice(paramListAfterClose - 1, bodyStartCheck + 1),
            bodyInner: transformedBodyInner,
            propAssignments,
          });
        } else {
          // Regular method / getter / setter
          const targetExpr = isStatic ? ctx.classIdent : `${ctx.classIdent}.prototype`;
          const regBucket = isStatic ? staticRegs : instanceRegs;
          const hasMethodParamDecorators = parsedParams.params.some((param) => param.decorators.length > 0);
          const hasAnyMethodDec = memberDecorators.length > 0 || hasMethodParamDecorators;

          // Hoist non-literal computed property key into a temporary variable so it is evaluated ONCE
          let effectiveKeyExpr = keyExpr;
          let emittedMemberHeader = src.slice(memberStart, paramListOpenPos + 1);
          if (isComputed && hasAnyMethodDec && !PURE_LITERAL_KEY_RE.test(keyExpr)) {
            const hoistedVar = `__nulweld_key_${this.keyCounter++}`;
            hoistedKeys.push({ varName: hoistedVar });
            effectiveKeyExpr = hoistedVar;
            emittedMemberHeader =
              src.slice(memberStart, nameStart) +
              `[${hoistedVar} = (${transformedComputedInner})]` +
              src.slice(nameEnd, paramListOpenPos + 1);
          } else if (isComputed && transformedComputedInner !== rawComputedInner) {
            emittedMemberHeader =
              src.slice(memberStart, nameStart) +
              `[${transformedComputedInner}]` +
              src.slice(nameEnd, paramListOpenPos + 1);
          }

          for (const param of parsedParams.params) {
            if (param.decorators.length > 0) {
              hasParamDecorators = true;
              this.usesParamHelper = true;
              const decList = param.decorators.map((d) => d.expr).join(', ');
              regBucket.push(
                `__applyParamDecorators([${decList}], ${targetExpr}, ${effectiveKeyExpr}, ${param.runtimeIndex})`,
              );
            }
          }

          if (memberDecorators.length > 0) {
            hasMemberDecorators = true;
            this.usesMemberHelper = true;
            const decList = memberDecorators.map((d) => d.expr).join(', ');
            regBucket.push(
              `__applyMemberDecorators([${decList}], ${targetExpr}, ${effectiveKeyExpr}, Object.getOwnPropertyDescriptor(${targetExpr}, ${effectiveKeyExpr}))`,
            );
          }

          parts.push({
            kind: 'raw',
            text:
              decNewlines +
              emittedMemberHeader +
              parsedParams.emittedParams +
              src.slice(paramListAfterClose - 1, bodyStartCheck + 1) +
              transformedBodyInner +
              '}',
          });
        }

        p = methodBodyCloseAfter;
        continue;
      }

      // ---- FIELD / PROPERTY / AUTO-ACCESSOR / INDEX SIGNATURE ----
      const fieldEnd = this.scanFieldEnd(afterName, bodyEnd);
      const rawField = src.slice(memberStart, fieldEnd);
      const eqPos = this.findFieldInitializerEquals(afterName, fieldEnd);
      const hasTrailingSemi = fieldEnd > 0 && src.charCodeAt(fieldEnd - 1) === 59;
      const initEnd = (eqPos !== -1 && hasTrailingSemi) ? fieldEnd - 1 : fieldEnd;
      let initTransformed = '';
      if (eqPos !== -1) {
        const initRaw = src.slice(eqPos + 1, initEnd);
        initTransformed = this.transformRange(eqPos + 1, initEnd, 'expr');
        if (initTransformed !== initRaw) {
          hasNestedTransforms = true;
        }
      }

      // Handle TC39 auto-accessor fields (`accessor x = init;`, `static accessor y = 1;`, `@Dec() accessor z = 2;`)
      if (isAccessor && !isIndexSignature) {
        if (isDeclare) {
          this.syntaxError(`'declare' modifier cannot be used with 'accessor'`, memberStart);
        }
        if (isAbstract) {
          // `abstract accessor x: T;` is erased completely by stripTypeScriptTypes
          parts.push({ kind: 'raw', text: decNewlines + rawField });
          p = fieldEnd;
          continue;
        }

        hasAccessorFields = true;
        const accField = `#__nulweld_acc_${this.accCounter++}`;
        const staticPrefix = isStatic ? 'static ' : '';
        const fieldNewlines = preserveNewlines(rawField);
        const collapsedInit = eqPos !== -1 ? collapseInlineJs(initTransformed) : '';

        let effectiveKeyExpr = keyExpr;
        let getterName = memberName;
        let setterName = memberName;
        if (isComputed) {
          if (!PURE_LITERAL_KEY_RE.test(keyExpr)) {
            const hoistedVar = `__nulweld_key_${this.keyCounter++}`;
            hoistedKeys.push({ varName: hoistedVar });
            effectiveKeyExpr = hoistedVar;
            getterName = `[${hoistedVar} = (${keyExpr})]`;
            setterName = `[${hoistedVar}]`;
          } else {
            getterName = `[${keyExpr}]`;
            setterName = `[${keyExpr}]`;
          }
        }

        if (memberDecorators.length > 0) {
          hasMemberDecorators = true;
          this.usesMemberHelper = true;
          const targetExpr = isStatic ? ctx.classIdent : `${ctx.classIdent}.prototype`;
          const regBucket = isStatic ? staticRegs : instanceRegs;
          const decList = memberDecorators.map((d) => d.expr).join(', ');
          regBucket.push(
            `__applyMemberDecorators([${decList}], ${targetExpr}, ${effectiveKeyExpr}, Object.getOwnPropertyDescriptor(${targetExpr}, ${effectiveKeyExpr}))`,
          );
        }

        const initPart = eqPos !== -1 ? ` = (${collapsedInit})` : '';
        const rawEmitted =
          `${decNewlines}${staticPrefix}${accField}${initPart}; ` +
          `${staticPrefix}get ${getterName}() { return this.${accField}; } ` +
          `${staticPrefix}set ${setterName}(__v) { this.${accField} = __v; }${fieldNewlines}`;

        if (!isStatic && eqPos !== -1) {
          const replacementWhenLowered =
            `${decNewlines}${accField}; ` +
            `get ${getterName}() { return this.${accField}; } ` +
            `set ${setterName}(__v) { this.${accField} = __v; }${fieldNewlines}`;
          parts.push({
            kind: 'instanceFieldInit',
            rawEmitted,
            replacementWhenLowered,
            assignStmt: `this.${accField} = (${collapsedInit});`,
          });
        } else {
          parts.push({ kind: 'raw', text: rawEmitted });
        }

        p = fieldEnd;
        continue;
      }

      // Regular field / property / index signature
      const isDecoratedField = memberDecorators.length > 0 && !isIndexSignature;
      const isComputedNonLiteral = isComputed && !PURE_LITERAL_KEY_RE.test(keyExpr);
      const isLowerableInstanceInit =
        eqPos !== -1 && !isStatic && !isDeclare && !isAbstract && !isIndexSignature;

      let effectiveKeyExpr = keyExpr;
      /** @type {string | null} */
      let hoistedFieldVar = null;
      if (isDecoratedField && isComputedNonLiteral) {
        hoistedFieldVar = `__nulweld_key_${this.keyCounter++}`;
        effectiveKeyExpr = hoistedFieldVar;
        if (!isLowerableInstanceInit) {
          hoistedKeys.push({ varName: hoistedFieldVar });
        }
      }

      // Build `rawEmitted` (used when this field stays as an ES2022 class field)
      let emittedField = rawField;
      const keyReplacement = hoistedFieldVar
        ? `[${hoistedFieldVar} = (${transformedComputedInner})]`
        : (isComputed && transformedComputedInner !== rawComputedInner ? `[${transformedComputedInner}]` : null);
      if (keyReplacement !== null || eqPos !== -1) {
        const beforeInit = keyReplacement !== null
          ? src.slice(memberStart, nameStart) + keyReplacement + src.slice(nameEnd, eqPos !== -1 ? eqPos + 1 : fieldEnd)
          : src.slice(memberStart, eqPos !== -1 ? eqPos + 1 : fieldEnd);
        const initAndSemi = eqPos !== -1
          ? initTransformed + (hasTrailingSemi ? ';' : '')
          : '';
        emittedField = beforeInit + initAndSemi;
      }

      if (isDecoratedField) {
        hasMemberDecorators = true;
        this.usesMemberHelper = true;
        const targetExpr = isStatic ? ctx.classIdent : `${ctx.classIdent}.prototype`;
        const regBucket = isStatic ? staticRegs : instanceRegs;
        const decList = memberDecorators.map((d) => d.expr).join(', ');
        regBucket.push(
          `__applyMemberDecorators([${decList}], ${targetExpr}, ${effectiveKeyExpr}, undefined)`,
        );
      }

      if (isLowerableInstanceInit) {
        const fieldNewlines = preserveNewlines(rawField);
        const collapsedInit = collapseInlineJs(initTransformed);
        if (isComputedNonLiteral) {
          parts.push({
            kind: 'instanceFieldInit',
            rawEmitted: decNewlines + emittedField,
            replacementWhenLowered: '',
            assignStmt: '',
            deferredComputedHoist: {
              existingVar: hoistedFieldVar,
              rawKeyInner: transformedComputedInner,
              collapsedKey: keyExpr,
              hasAwait: containsOuterAwait(transformedComputedInner),
              decNewlines,
              fieldNewlines,
              collapsedInit,
            },
          });
        } else {
          let replacementWhenLowered = decNewlines + fieldNewlines;
          let assignStmt;
          if (memberName.startsWith('#')) {
            replacementWhenLowered = `${decNewlines}${memberName};${fieldNewlines}`;
            assignStmt = `this.${memberName} = (${collapsedInit});`;
          } else if (!isComputed && isIdentStart(memberName.charCodeAt(0))) {
            assignStmt = `this.${memberName} = (${collapsedInit});`;
          } else {
            const accessKey = isComputed ? keyExpr : memberName;
            assignStmt = `this[${accessKey}] = (${collapsedInit});`;
          }
          parts.push({
            kind: 'instanceFieldInit',
            rawEmitted: decNewlines + emittedField,
            replacementWhenLowered,
            assignStmt,
          });
        }
      } else {
        parts.push({ kind: 'raw', text: decNewlines + emittedField });
      }

      p = fieldEnd;
    }

    // Phase 2: Assemble body, lowering initialized instance fields into the constructor when parameter properties exist
    /** @type {string[]} */
    const loweredFieldAssigns = [];
    if (hasParamProps) {
      for (const part of parts) {
        if (part.kind !== 'instanceFieldInit') continue;
        if (part.deferredComputedHoist) {
          const d = part.deferredComputedHoist;
          const varName = d.existingVar ?? `__nulweld_key_${this.keyCounter++}`;
          if (d.hasAwait) {
            hoistedKeys.push({ varName, initExpr: d.collapsedKey });
            part.replacementWhenLowered = d.decNewlines + d.fieldNewlines;
          } else {
            hoistedKeys.push({ varName });
            part.replacementWhenLowered = `${d.decNewlines}static { ${varName} = (${d.collapsedKey}); }${d.fieldNewlines}`;
          }
          part.assignStmt = `this[${varName}] = (${d.collapsedInit});`;
        }
        loweredFieldAssigns.push(part.assignStmt);
      }
    } else {
      for (const part of parts) {
        if (part.kind === 'instanceFieldInit' && part.deferredComputedHoist?.existingVar) {
          hoistedKeys.push({ varName: part.deferredComputedHoist.existingVar });
        }
      }
    }

    let bodyOut = '';
    for (const part of parts) {
      if (part.kind === 'raw') {
        bodyOut += part.text;
      } else if (part.kind === 'instanceFieldInit') {
        bodyOut += hasParamProps ? part.replacementWhenLowered : part.rawEmitted;
      } else if (part.kind === 'constructor') {
        const allInits = hasParamProps
          ? [...part.propAssignments, ...loweredFieldAssigns]
          : [];
        const finalBodyInner = allInits.length > 0
          ? insertParamPropAssignments(part.bodyInner, allInits.join(' '), ctx.hasSuperClass)
          : part.bodyInner;
        bodyOut += part.prefix + finalBodyInner + '}';
      }
    }

    const hasAnyDecorator =
      ctx.hasClassDecorators || hasMemberDecorators || hasParamDecorators;
    const shouldEmitParamTypes =
      ctorParsedParams !== null && (ctorParsedParams.length > 0 || ctx.hasSuperClass) && hasAnyDecorator;

    const paramTypeTokens = shouldEmitParamTypes
      ? ctorParsedParams.map((param) =>
          resolveParamTypeToken(param, {
            className: ctx.classIdent,
            classTypeParams: ctx.classTypeParams,
            filename: this.filename,
            source: this.src,
            typeOnlyImports: this.typeOnlyImports,
            localTypeDecls: this.localTypeDecls,
            valueBindings: this.valueBindings,
            warnings: this.warnings,
            onWarning: this.onWarning,
          }),
        )
      : [];

    return {
      bodyCode: bodyOut,
      instanceRegs,
      staticRegs,
      ctorParamRegs,
      hoistedKeys,
      hasMemberDecorators,
      hasParamDecorators,
      hasParamProps,
      hasAccessorFields,
      hasNestedTransforms,
      hasOuterAwait,
      emitParamTypes: shouldEmitParamTypes,
      paramTypeTokens,
    };
  }

  /**
   * Parse a constructor or method parameter list inside `(...)`.
   * Strips parameter decorators and (on constructors) parameter property modifiers
   * while preserving type annotations, default values, and exact newline counts.
   * @param {number} start
   * @param {number} end
   * @param {{ isConstructor: boolean }} opts
   */
  parseParameterList(start, end, opts) {
    const src = this.src;
    /** @type {Array<{
     *   name: string,
     *   runtimeIndex: number,
     *   isParamProp: boolean,
     *   typeText: string,
     *   hasInject: boolean,
     *   decorators: Array<{ expr: string, start: number, end: number }>,
     *   offset: number,
     * }>} */
    const params = [];
    let emitted = '';
    let p = start;
    let runtimeIndex = 0;
    let rawParamPos = 0;

    while (p < end) {
      const wsStart = p;
      p = skipWsAndComments(src, p, end);
      emitted += src.slice(wsStart, p);
      if (p >= end) break;

      // Trailing comma
      if (src.charCodeAt(p) === 44) {
        emitted += ',';
        p++;
        continue;
      }

      const paramStart = p;

      // 1. Collect parameter decorators (`@Param('id')`, `@Inject(TOKEN)`, `@Optional()`, ...)
      /** @type {Array<{ expr: string, start: number, end: number }>} */
      const paramDecorators = [];
      while (p < end && src.charCodeAt(p) === 64) {
        const dec = this.scanSingleDecorator(p, end);
        paramDecorators.push(dec);
        emitted += preserveNewlines(src.slice(dec.start, dec.end));
        const afterDec = skipWsAndComments(src, dec.end, end);
        emitted += preserveNewlines(src.slice(dec.end, afterDec));
        p = afterDec;
      }

      // 2. Collect parameter property modifiers (`public`, `private`, `protected`, `readonly`, `override`)
      let isParamProp = false;
      if (opts.isConstructor) {
        while (p < end && isIdentStart(src.charCodeAt(p))) {
          let q = p + 1;
          while (q < end && isIdentPart(src.charCodeAt(q))) q++;
          const word = src.slice(p, q);
          if (!PARAM_PROP_MODIFIERS.has(word)) break;
          // Make sure it's actually a modifier (followed by identifier or another modifier, NOT `:`, `=`, `,`, `?`, `)`)
          const afterMod = skipWsAndComments(src, q, end);
          if (afterMod >= end || !isIdentStart(src.charCodeAt(afterMod))) break;
          isParamProp = true;
          emitted += preserveNewlines(src.slice(p, afterMod));
          p = afterMod;
        }
      }

      // 3. Scan the rest of this parameter up to top-level `,` or `end`
      const coreStart = p;
      let paramName = '';
      let isThisParam = false;
      let isRest = false;

      if (src.startsWith('...', p)) {
        isRest = true;
        p = skipWsAndComments(src, p + 3, end);
      }

      const bCh = p < end ? src.charCodeAt(p) : -1;
      if (bCh === 123 || bCh === 91) {
        // Destructured parameter `{ a, b }` or `[a, b]`
        const closeCode = bCh === 123 ? 125 : 93;
        const afterPattern = scanBalanced(src, p, bCh, closeCode, end, 'expr');
        p = afterPattern === -1 ? end : afterPattern;
      } else if (bCh !== -1 && isIdentStart(bCh)) {
        const ns = p;
        p++;
        while (p < end && isIdentPart(src.charCodeAt(p))) p++;
        paramName = src.slice(ns, p);
        if (!opts.isConstructor && rawParamPos === 0 && !isRest && paramName === 'this') {
          isThisParam = true;
        }
      }

      // Optional `?`
      p = skipWsAndComments(src, p, end);
      if (p < end && src.charCodeAt(p) === 63) {
        p = skipWsAndComments(src, p + 1, end);
      }

      // Optional `: TypeAnnotation`
      let typeText = '';
      if (p < end && src.charCodeAt(p) === 58) {
        const typeStart = p + 1;
        p = this.scanUntilParamDelim(typeStart, end, /* stopOnEquals */ true);
        typeText = src.slice(typeStart, p).trim();
      }

      // Optional `= DefaultValue`
      let paramEnd = p;
      const afterTypeWs = skipWsAndComments(src, p, end);
      if (afterTypeWs < end && src.charCodeAt(afterTypeWs) === 61) {
        paramEnd = this.scanUntilParamDelim(afterTypeWs + 1, end, /* stopOnEquals */ false);
        const initTransformed = this.transformRange(afterTypeWs + 1, paramEnd, 'expr');
        emitted += src.slice(coreStart, afterTypeWs + 1) + initTransformed;
      } else {
        paramEnd = this.scanUntilParamDelim(p, end, /* stopOnEquals */ false);
        emitted += src.slice(coreStart, paramEnd);
      }

      rawParamPos++;
      if (!isThisParam) {
        const hasInject = paramDecorators.some((d) => INJECT_DECORATOR_RE.test(d.expr));
        params.push({
          name: paramName,
          runtimeIndex,
          isParamProp,
          typeText,
          hasInject,
          decorators: paramDecorators,
          offset: paramStart,
        });
        runtimeIndex++;
      }

      p = paramEnd;
      if (p < end && src.charCodeAt(p) === 44) {
        emitted += ',';
        p++;
      }
    }

    return { params, emittedParams: emitted };
  }

  /**
   * Scan inside a parameter list until top-level `,` (or `=` when `stopOnEquals` is true) or `end`.
   * Tracks `<...>` nesting strictly in TS type-annotation mode (`stopOnEquals === true`),
   * and only skips genuine generic call type arguments (`fn<A, B>()`) in expression mode so
   * `<` comparison operators (`a: boolean = 1 < 2, b = 3`) never swallow subsequent parameters.
   * @param {number} p
   * @param {number} end
   * @param {boolean} stopOnEquals
   * @returns {number}
   */
  scanUntilParamDelim(p, end, stopOnEquals) {
    const src = this.src;
    let angle = 0;
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    const exprLex = stopOnEquals ? null : new JsLexState('expr');
    if (exprLex) exprLex.onPunct('=');
    /** @type {Set<number> | null} */
    const failedLt = stopOnEquals ? null : new Set();

    while (p < end) {
      const ch = src.charCodeAt(p);
      if (isWhitespace(ch)) {
        if (exprLex && isLineBreak(ch)) exprLex.noteNewline();
        p++;
        continue;
      }
      if (ch === 34 || ch === 39) {
        p = skipString(src, p, end);
        if (exprLex) exprLex.onLiteral('string');
        continue;
      }
      if (ch === 96) {
        p = skipTemplate(src, p, end);
        if (exprLex) exprLex.onLiteral('template');
        continue;
      }
      if (ch === 47) {
        if (p + 1 < end && (src.charCodeAt(p + 1) === 47 || src.charCodeAt(p + 1) === 42)) {
          const cStart = p;
          p = skipWsAndComments(src, p, end);
          if (exprLex && hasNewlineBetween(src, cStart, p)) exprLex.noteNewline();
          continue;
        }
        if (exprLex && exprLex.canStartRegex()) {
          p = skipRegex(src, p, end);
          exprLex.onLiteral('regex');
          continue;
        }
      }
      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
        if (ch === 44) return p; // `,`
        if (stopOnEquals && ch === 61 && src.charCodeAt(p + 1) !== 62) return p; // `=` not `=>`
      }
      if (stopOnEquals) {
        if (ch === 60) angle++;
        else if (ch === 62) {
          if (p > 0 && src.charCodeAt(p - 1) === 61) { p++; continue; }
          if (angle > 0) angle--;
        } else if (ch === 40) paren++;
        else if (ch === 41) { if (paren > 0) paren--; }
        else if (ch === 123) brace++;
        else if (ch === 125) { if (brace > 0) brace--; }
        else if (ch === 91) bracket++;
        else if (ch === 93) { if (bracket > 0) bracket--; }
        p++;
      } else {
        // Expression mode (default parameter value): handle `new Map<string, number>()` without
        // misinterpreting comparison operators like `1 < 2`, and skip regex literals like `/a, b/`.
        if (isIdentStart(ch)) {
          const ws = p;
          let q = p + 1;
          while (q < end && isIdentPart(src.charCodeAt(q))) q++;
          const word = src.slice(ws, q);
          const isProp = exprLex.prev.type === 'punct' && (exprLex.prev.value === '.' || exprLex.prev.value === '?.');
          exprLex.onIdent(word, isProp);
          p = q;
          continue;
        }
        if (ch >= 48 && ch <= 57) {
          p++;
          while (p < end) {
            const nc = src.charCodeAt(p);
            if (isIdentPart(nc) || nc === 46) {
              if ((nc === 101 || nc === 69) && (src.charCodeAt(p + 1) === 43 || src.charCodeAt(p + 1) === 45)) {
                p += 2;
                continue;
              }
              p++;
            } else break;
          }
          exprLex.onLiteral('number');
          continue;
        }
        if (
          ch === 60 &&
          paren === 0 && brace === 0 && bracket === 0 &&
          canPrecedeTypeArgsInExpr(exprLex) &&
          !(failedLt && failedLt.has(p))
        ) {
          const afterGen = scanTypeArgumentsInExpr(src, p, end, failedLt);
          if (afterGen !== -1) {
            if (hasNewlineBetween(src, p, afterGen)) exprLex.noteNewline();
            exprLex.onIdent('__generic__', false);
            p = afterGen;
            continue;
          }
        }
        if (ch === 40) { paren++; exprLex.onPunct('('); p++; continue; }
        if (ch === 41) { if (paren > 0) paren--; exprLex.onPunct(')'); p++; continue; }
        if (ch === 123) { brace++; exprLex.onOpenBrace(false); p++; continue; }
        if (ch === 125) { if (brace > 0) brace--; exprLex.onCloseBrace(); p++; continue; }
        if (ch === 91) { bracket++; exprLex.onPunct('['); p++; continue; }
        if (ch === 93) { if (bracket > 0) bracket--; exprLex.onPunct(']'); p++; continue; }
        let mp = '';
        for (let mi = 0; mi < MULTI_PUNCTS.length; mi++) {
          if (src.startsWith(MULTI_PUNCTS[mi], p)) {
            mp = MULTI_PUNCTS[mi];
            break;
          }
        }
        if (mp) {
          exprLex.onPunct(mp);
          p += mp.length;
          continue;
        }
        exprLex.onPunct(src[p]);
        p++;
      }
    }
    return end;
  }

  /**
   * Scan a method return type annotation after `:` until the method body `{`, `;`, or ASI newline.
   * Handles object return types like `method(): { a: number; b: string } { ... }`.
   * @param {number} p
   * @param {number} end
   * @returns {number}
   */
  scanReturnTypeEnd(p, end) {
    const src = this.src;
    let angle = 0;
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    let lastNonWs = p;
    let prevTokenWasTypeComplete = false;

    while (p < end) {
      const ch = src.charCodeAt(p);
      const isCommentStart =
        ch === 47 &&
        p + 1 < end &&
        (src.charCodeAt(p + 1) === 47 || src.charCodeAt(p + 1) === 42);
      if (isWhitespace(ch) || isCommentStart) {
        const wsStart = p;
        p = skipWsAndComments(src, p, end);
        if (
          angle === 0 && paren === 0 && brace === 0 && bracket === 0 &&
          prevTokenWasTypeComplete &&
          hasNewlineBetween(src, wsStart, p)
        ) {
          if (p >= end) return lastNonWs;
          const nc = src.charCodeAt(p);
          // Method body `{` on next line or continuation operator `|`/`&`/`?`/`:`/`.`/`<`
          // Note: `[` after a newline never continues a TS ArrayType/IndexedAccessType (`[no LineTerminator here]`).
          if (nc === 123) return p;
          if (nc !== 124 && nc !== 38 && nc !== 63 && nc !== 58 && nc !== 46 && nc !== 60) {
            return lastNonWs;
          }
        }
        continue;
      }
      if (ch === 34 || ch === 39) {
        p = skipString(src, p, end);
        lastNonWs = p;
        prevTokenWasTypeComplete = true;
        continue;
      }
      if (ch === 96) {
        p = skipTemplate(src, p, end);
        lastNonWs = p;
        prevTokenWasTypeComplete = true;
        continue;
      }
      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
        if (ch === 59) return p; // `;`
        if (ch === 123) {
          // Disambiguate `{` starting a method body vs `{` starting an object return type literal!
          // If the previous token already completed a type (`Promise<void>`, `string`, `}`, `]`, `)`),
          // then `{` begins the method body!
          if (prevTokenWasTypeComplete) return p;
          brace++;
          p++;
          lastNonWs = p;
          continue;
        }
      }
      if (ch === 60) { angle++; prevTokenWasTypeComplete = false; }
      else if (ch === 62) {
        if (p > 0 && src.charCodeAt(p - 1) === 61) { // `=>`
          prevTokenWasTypeComplete = false;
          p++;
          lastNonWs = p;
          continue;
        }
        if (angle > 0) angle--;
        prevTokenWasTypeComplete = angle === 0;
      } else if (ch === 40) { paren++; prevTokenWasTypeComplete = false; }
      else if (ch === 41) { if (paren > 0) paren--; prevTokenWasTypeComplete = paren === 0; }
      else if (ch === 123) { brace++; prevTokenWasTypeComplete = false; }
      else if (ch === 125) { if (brace > 0) brace--; prevTokenWasTypeComplete = brace === 0; }
      else if (ch === 91) { bracket++; prevTokenWasTypeComplete = false; }
      else if (ch === 93) { if (bracket > 0) bracket--; prevTokenWasTypeComplete = bracket === 0; }
      else if (ch === 124 || ch === 38 || ch === 58 || ch === 63 || ch === 44) {
        prevTokenWasTypeComplete = false;
      } else if (isIdentStart(ch)) {
        const s = p;
        p++;
        while (p < end && isIdentPart(src.charCodeAt(p))) p++;
        const w = src.slice(s, p);
        prevTokenWasTypeComplete = w !== 'extends' && w !== 'is' && w !== 'asserts' && w !== 'keyof' && w !== 'typeof' && w !== 'readonly' && w !== 'infer';
        lastNonWs = p;
        continue;
      } else {
        prevTokenWasTypeComplete = true;
      }
      p++;
      lastNonWs = p;
    }
    return lastNonWs;
  }

  /**
   * Scan to the end of a class field/property declaration (supporting `: Type`, `= Init`,
   * multiline object types/initializers, and ASI newline termination without `;`).
   * @param {number} p
   * @param {number} end
   * @returns {number}
   */
  scanFieldEnd(p, end) {
    const src = this.src;
    let inType = false;
    let inInit = false;
    let angle = 0;
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    let lastNonWs = p;
    let prevContinues = false;
    /** @type {JsLexState | null} */
    let initLex = null;
    /** @type {Set<number>} */
    const failedLt = new Set();

    if (p < end && src.charCodeAt(p) === 58) { // `:`
      inType = true;
      p++;
      prevContinues = true;
    } else if (p < end && src.charCodeAt(p) === 61) { // `=`
      inInit = true;
      initLex = new JsLexState('expr');
      p++;
      prevContinues = true;
    } else if (p < end && src.charCodeAt(p) === 59) { // `;`
      return p + 1;
    } else {
      // Bare field like `id;` or `id\n`
      return p;
    }

    while (p < end) {
      const ch = src.charCodeAt(p);
      const isCommentStart =
        ch === 47 &&
        p + 1 < end &&
        (src.charCodeAt(p + 1) === 47 || src.charCodeAt(p + 1) === 42);
      if (isWhitespace(ch) || isCommentStart) {
        const wsStart = p;
        p = skipWsAndComments(src, p, end);
        const hadNl = hasNewlineBetween(src, wsStart, p);
        if (hadNl && initLex) initLex.noteNewline();
        if (
          angle === 0 && paren === 0 && brace === 0 && bracket === 0 &&
          !prevContinues &&
          hadNl
        ) {
          if (p >= end) return lastNonWs;
          const nc = src.charCodeAt(p);
          if (inType) {
            // Type continues across newline if next char is `|`, `&`, `=`, `?`, `:`, `<`, `.`
            // Note: `[` after a newline never continues a TS ArrayType/IndexedAccessType (`[no LineTerminator here]`).
            if (nc === 61 && src.charCodeAt(p + 1) !== 62) {
              inType = false;
              inInit = true;
              initLex = new JsLexState('expr');
              p++;
              prevContinues = true;
              lastNonWs = p;
              continue;
            }
            if (nc !== 124 && nc !== 38 && nc !== 63 && nc !== 58 && nc !== 60 && nc !== 46) {
              return lastNonWs;
            }
          } else if (inInit) {
            // Initializer continues across newline only on explicit continuation operators
            const continuesNext =
              nc === 46 || // `.`
              (nc === 63 && (src.charCodeAt(p + 1) === 46 || src.charCodeAt(p + 1) === 63)) || // `?.`, `??`
              nc === 63 || nc === 58 || // `?`, `:`
              nc === 43 || nc === 45 || nc === 42 || nc === 47 || nc === 37 || // + - * / %
              nc === 60 || nc === 62 || nc === 94 || // <, >, ^, <=, >=, <<, >>, >>>
              nc === 38 || nc === 124 || // `&`, `&&`, `|`, `||`
              (nc === 61 && src.charCodeAt(p + 1) === 61) || // `==`, `===`
              (nc === 33 && src.charCodeAt(p + 1) === 61); // `!=`, `!==`
            if (!continuesNext) {
              return lastNonWs;
            }
          }
        }
        continue;
      }

      if (ch === 34 || ch === 39) {
        p = skipString(src, p, end);
        lastNonWs = p;
        prevContinues = false;
        if (initLex) initLex.onLiteral('string');
        continue;
      }
      if (ch === 96) {
        p = skipTemplate(src, p, end);
        lastNonWs = p;
        prevContinues = false;
        if (initLex) initLex.onLiteral('template');
        continue;
      }
      if (ch === 47 && inInit && initLex && initLex.canStartRegex()) {
        p = skipRegex(src, p, end);
        lastNonWs = p;
        prevContinues = false;
        initLex.onLiteral('regex');
        continue;
      }

      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
        if (ch === 59) return p + 1; // `;`
        if (inType && ch === 61 && src.charCodeAt(p + 1) !== 62) {
          inType = false;
          inInit = true;
          initLex = new JsLexState('expr');
          p++;
          prevContinues = true;
          lastNonWs = p;
          continue;
        }
      }

      if (
        inInit &&
        ch === 60 &&
        paren === 0 && brace === 0 && bracket === 0 &&
        canPrecedeTypeArgsInExpr(initLex) &&
        !failedLt.has(p)
      ) {
        const afterGen = scanTypeArgumentsInExpr(src, p, end, failedLt);
        if (afterGen !== -1) {
          const afterGenWs = skipWsAndComments(src, afterGen, end);
          const nextAfterGen = afterGenWs < end ? src.charCodeAt(afterGenWs) : -1;
          if (initLex) {
            if (hasNewlineBetween(src, p, afterGen)) initLex.noteNewline();
            initLex.onIdent('__generic__', false);
          }
          p = afterGen;
          lastNonWs = afterGen;
          prevContinues = nextAfterGen === 40 || nextAfterGen === 96;
          continue;
        }
      }

      if (inType && ch === 60) { angle++; prevContinues = true; }
      else if (inType && ch === 62) {
        if (p > 0 && src.charCodeAt(p - 1) === 61) { prevContinues = true; p++; lastNonWs = p; continue; }
        if (angle > 0) angle--;
        prevContinues = false;
      } else if (ch === 40) {
        paren++;
        prevContinues = true;
        if (initLex) initLex.onPunct('(');
      } else if (ch === 41) {
        if (paren > 0) paren--;
        prevContinues = false;
        if (initLex) initLex.onPunct(')');
      } else if (ch === 123) {
        brace++;
        prevContinues = true;
        if (initLex) initLex.onOpenBrace(false);
      } else if (ch === 125) {
        if (brace > 0) brace--;
        prevContinues = false;
        if (initLex) initLex.onCloseBrace();
      } else if (ch === 91) {
        bracket++;
        prevContinues = true;
        if (initLex) initLex.onPunct('[');
      } else if (ch === 93) {
        if (bracket > 0) bracket--;
        prevContinues = false;
        if (initLex) initLex.onPunct(']');
      } else if (isIdentStart(ch)) {
        const s = p;
        p++;
        while (p < end && isIdentPart(src.charCodeAt(p))) p++;
        const w = src.slice(s, p);
        if (initLex) {
          const isProp = initLex.prev.type === 'punct' && (initLex.prev.value === '.' || initLex.prev.value === '?.');
          initLex.onIdent(w, isProp);
        }
        prevContinues = inType
          ? (w === 'extends' || w === 'keyof' || w === 'typeof' || w === 'readonly' || w === 'infer')
          : (
              w === 'new' || w === 'typeof' || w === 'await' || w === 'void' ||
              w === 'in' || w === 'instanceof' || w === 'as' || w === 'satisfies' ||
              w === 'delete' || w === 'return' || w === 'throw' || w === 'yield' ||
              w === 'case' || w === 'else' || w === 'do'
            );
        lastNonWs = p;
        continue;
      } else if (inInit && ch >= 48 && ch <= 57) {
        p++;
        while (p < end) {
          const nc = src.charCodeAt(p);
          if (isIdentPart(nc) || nc === 46) {
            if ((nc === 101 || nc === 69) && (src.charCodeAt(p + 1) === 43 || src.charCodeAt(p + 1) === 45)) {
              p += 2;
              continue;
            }
            p++;
          } else break;
        }
        if (initLex) initLex.onLiteral('number');
        prevContinues = false;
        lastNonWs = p;
        continue;
      } else if (inInit) {
        let mp = '';
        for (let i = 0; i < MULTI_PUNCTS.length; i++) {
          if (src.startsWith(MULTI_PUNCTS[i], p)) {
            mp = MULTI_PUNCTS[i];
            break;
          }
        }
        if (mp) {
          if (initLex) initLex.onPunct(mp);
          prevContinues = mp !== '++' && mp !== '--';
          p += mp.length;
          lastNonWs = p;
          continue;
        }
        const sym = src[p];
        if (initLex) initLex.onPunct(sym);
        const isPrefixBang = ch === 33 && !(initLex && initLex.prev.postfixBang);
        prevContinues =
          isPrefixBang ||
          ch === 124 || ch === 38 || ch === 63 || ch === 58 || ch === 44 ||
          ch === 61 || ch === 43 || ch === 45 || ch === 42 || ch === 47 || ch === 37 ||
          ch === 46 || ch === 126 || ch === 60 || ch === 62 || ch === 94;
      } else {
        const isArrow = ch === 62 && p > 0 && src.charCodeAt(p - 1) === 61;
        const isPrefixOrNotEqBang =
          ch === 33 && (prevContinues || (p + 1 < end && src.charCodeAt(p + 1) === 61));
        prevContinues =
          isArrow ||
          isPrefixOrNotEqBang ||
          ch === 124 || ch === 38 || ch === 63 || ch === 58 || ch === 44 ||
          ch === 61 || ch === 43 || ch === 45 || ch === 42 || ch === 47 || ch === 37 ||
          ch === 46 || ch === 126;
      }

      p++;
      lastNonWs = p;
    }

    return lastNonWs;
  }

  /**
   * Locate the top-level `=` of a field initializer in `src.slice(start, end)`, or -1 if none.
   * @param {number} start
   * @param {number} end
   * @returns {number}
   */
  findFieldInitializerEquals(start, end) {
    const src = this.src;
    let p = start;
    let angle = 0;
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    while (p < end) {
      const ch = src.charCodeAt(p);
      if (ch === 34 || ch === 39) { p = skipString(src, p, end); continue; }
      if (ch === 96) { p = skipTemplate(src, p, end); continue; }
      if (ch === 47 && p + 1 < end && (src.charCodeAt(p + 1) === 47 || src.charCodeAt(p + 1) === 42)) {
        p = skipWsAndComments(src, p, end);
        continue;
      }
      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
        if (ch === 61 && src.charCodeAt(p + 1) !== 62) return p;
      }
      if (ch === 60) angle++;
      else if (ch === 62) {
        if (p > 0 && src.charCodeAt(p - 1) === 61) { p++; continue; }
        if (angle > 0) angle--;
      } else if (ch === 40) paren++;
      else if (ch === 41) { if (paren > 0) paren--; }
      else if (ch === 123) brace++;
      else if (ch === 125) { if (brace > 0) brace--; }
      else if (ch === 91) bracket++;
      else if (ch === 93) { if (bracket > 0) bracket--; }
      p++;
    }
    return -1;
  }
}

// ---------------------------------------------------------------------------
// Constructor Parameter Property Assignment Injector (`super()`-aware)
// ---------------------------------------------------------------------------

/**
 * Insert parameter property assignments (`this.x = x; ...`) into a constructor body.
 * When `hasSuperClass` is true, inserts immediately after each `super(...)` call
 * at constructor scope (skipping `super.method()`, comments, strings, and nested
 * functions/classes/arrows). When `hasSuperClass` is false (or no `super(...)` exists),
 * inserts at the very start of the constructor body on the same line.
 * @param {string} bodyInner
 * @param {string} assignments
 * @param {boolean} hasSuperClass
 * @returns {string}
 */
function insertParamPropAssignments(bodyInner, assignments, hasSuperClass) {
  if (!hasSuperClass) {
    return ` ${assignments}${bodyInner}`;
  }

  /** @type {Array<{ start: number, pos: number, needsLeadingSemi: boolean, wrapBlock: boolean }>} */
  const insertPoints = [];
  const len = bodyInner.length;
  let p = 0;
  const lex = new JsLexState('block');

  while (p < len) {
    const ch = bodyInner.charCodeAt(p);
    if (isWhitespace(ch)) {
      if (isLineBreak(ch)) lex.noteNewline();
      p++;
      continue;
    }

    if (ch === 47 && p + 1 < len) {
      const next = bodyInner.charCodeAt(p + 1);
      if (next === 47 || next === 42) {
        const cs = p;
        p = skipWsAndComments(bodyInner, p, len);
        if (hasNewlineBetween(bodyInner, cs, p)) lex.noteNewline();
        continue;
      }
      if (lex.canStartRegex()) {
        p = skipRegex(bodyInner, p, len);
        lex.onLiteral('regex');
        continue;
      }
    }
    if (ch === 34 || ch === 39) {
      p = skipString(bodyInner, p, len);
      lex.onLiteral('string');
      continue;
    }
    if (ch === 96) {
      p = skipTemplate(bodyInner, p, len);
      lex.onLiteral('template');
      continue;
    }

    // Skip nested `=> { ... }` arrow function bodies
    if (ch === 61 && p + 1 < len && bodyInner.charCodeAt(p + 1) === 62) {
      p = skipWsAndComments(bodyInner, p + 2, len);
      if (p < len && bodyInner.charCodeAt(p) === 123) {
        const afterArrow = scanBalanced(bodyInner, p, 123, 125, len, 'block');
        p = afterArrow === -1 ? len : afterArrow;
      }
      lex.prev = { type: 'punct', value: '}', closedKind: 'block' };
      lex.hadNewline = false;
      continue;
    }

    if (ch === 123) {
      lex.onOpenBrace(false);
      p++;
      continue;
    }
    if (ch === 125) {
      lex.onCloseBrace();
      p++;
      continue;
    }

    if (isIdentStart(ch)) {
      const s = p;
      p++;
      while (p < len && isIdentPart(bodyInner.charCodeAt(p))) p++;
      const word = bodyInner.slice(s, p);
      const isProp = lex.prev.type === 'punct' && (lex.prev.value === '.' || lex.prev.value === '?.');

      // Skip nested `function ... { ... }` and `class ... { ... }` (ignoring `{ class: '...' }` / `{ function: '...' }` property keys)
      if (!isProp && (word === 'function' || word === 'class')) {
        const afterKw = skipWsAndComments(bodyInner, p, len);
        const afterCh = afterKw < len ? bodyInner.charCodeAt(afterKw) : 0;
        const isRealDecl =
          word === 'class'
            ? (afterCh === 123 || isIdentStart(afterCh))
            : (afterCh === 40 || afterCh === 42 || isIdentStart(afterCh));
        if (isRealDecl) {
          let q = p;
          while (q < len) {
            const qc = bodyInner.charCodeAt(q);
            if (qc === 34 || qc === 39) { q = skipString(bodyInner, q, len); continue; }
            if (qc === 96) { q = skipTemplate(bodyInner, q, len); continue; }
            if (qc === 47 && q + 1 < len && (bodyInner.charCodeAt(q + 1) === 47 || bodyInner.charCodeAt(q + 1) === 42)) {
              q = skipWsAndComments(bodyInner, q, len);
              continue;
            }
            if (qc === 40) {
              const ap = scanBalanced(bodyInner, q, 40, 41, len);
              q = ap === -1 ? len : ap;
              continue;
            }
            if (qc === 123) {
              const ab = scanBalanced(bodyInner, q, 123, 125, len, word === 'class' ? 'class' : 'block');
              q = ab === -1 ? len : ab;
              break;
            }
            q++;
          }
          p = q;
          lex.prev = { type: 'punct', value: '}', closedKind: lex.isExprContextBeforeDecl() ? 'expr' : 'block' };
          lex.hadNewline = false;
          continue;
        }
      }

      // Found `super(...)` constructor call (NOT `super.method()`!)
      if (!isProp && word === 'super') {
        const afterSuper = skipWsAndComments(bodyInner, p, len);
        if (afterSuper < len && bodyInner.charCodeAt(afterSuper) === 40) {
          const afterCall = scanBalanced(bodyInner, afterSuper, 40, 41, len);
          if (afterCall !== -1) {
            const atStmtStart = lex.isAtStatementStart();
            const wrapBlock =
              (lex.prev.type === 'punct' && lex.prev.value === ')' && (lex.prev.parenKind === 'control' || lex.prev.parenKind === 'for')) ||
              (lex.prev.type === 'keyword' && (lex.prev.value === 'else' || lex.prev.value === 'do'));
            const afterCallWs = skipWsAndComments(bodyInner, afterCall, len);
            const hasNlAfterCall = hasNewlineBetween(bodyInner, afterCall, afterCallWs);
            const nextCh = afterCallWs < len ? bodyInner.charCodeAt(afterCallWs) : -1;

            let isExprContinuation = false;
            if (nextCh === 46 || nextCh === 63 || nextCh === 58 || nextCh === 44 || nextCh === 41 || nextCh === 93 || nextCh === 38 || nextCh === 124 || nextCh === 94 || nextCh === 42 || nextCh === 37 || nextCh === 61 || nextCh === 60 || nextCh === 62) {
              isExprContinuation = true;
            } else if (!hasNlAfterCall && (nextCh === 91 || nextCh === 40 || nextCh === 43 || nextCh === 45 || nextCh === 47 || nextCh === 33)) {
              isExprContinuation = true;
            } else if (nextCh !== -1 && isIdentStart(nextCh)) {
              let kq = afterCallWs + 1;
              while (kq < len && isIdentPart(bodyInner.charCodeAt(kq))) kq++;
              const nextWord = bodyInner.slice(afterCallWs, kq);
              if (nextWord === 'in' || nextWord === 'instanceof' || nextWord === 'as' || nextWord === 'satisfies') {
                isExprContinuation = true;
              }
            }

            const isExprPos = !atStmtStart || isExprContinuation;
            if (isExprPos) {
              insertPoints.push({
                start: s,
                pos: afterCall,
                needsLeadingSemi: false,
                wrapBlock: false,
                exprPos: true,
              });
              p = afterCall;
              lex.prev = { type: 'punct', value: ')', parenKind: 'expr' };
              lex.hadNewline = false;
              continue;
            }

            if (afterCallWs < len && bodyInner.charCodeAt(afterCallWs) === 59) {
              insertPoints.push({
                start: s,
                pos: afterCallWs + 1,
                needsLeadingSemi: false,
                wrapBlock,
                exprPos: false,
              });
              p = afterCallWs + 1;
            } else {
              insertPoints.push({
                start: s,
                pos: afterCall,
                needsLeadingSemi: true,
                wrapBlock,
                exprPos: false,
              });
              p = afterCall;
            }
            lex.onPunct(';');
            continue;
          }
        }
      }

      lex.onIdent(word, isProp);
      continue;
    }

    if (ch >= 48 && ch <= 57) {
      p++;
      while (p < len && (isIdentPart(bodyInner.charCodeAt(p)) || bodyInner.charCodeAt(p) === 46)) p++;
      lex.onLiteral('number');
      continue;
    }

    let mp = '';
    for (let i = 0; i < MULTI_PUNCTS.length; i++) {
      if (bodyInner.startsWith(MULTI_PUNCTS[i], p)) {
        mp = MULTI_PUNCTS[i];
        break;
      }
    }
    if (mp) {
      lex.onPunct(mp);
      p += mp.length;
      continue;
    }

    lex.onPunct(bodyInner[p++]);
  }

  if (insertPoints.length === 0) {
    return ` ${assignments}${bodyInner}`;
  }

  // Apply insertions from right to left so offsets stay valid
  let out = bodyInner;
  for (let i = insertPoints.length - 1; i >= 0; i--) {
    const pt = insertPoints[i];
    if (pt.exprPos) {
      const superCall = out.slice(pt.start, pt.pos);
      out = out.slice(0, pt.start) + `((__nw_s) => { ${assignments} return __nw_s; })(${superCall})` + out.slice(pt.pos);
    } else if (pt.wrapBlock) {
      const superStmt = out.slice(pt.start, pt.pos);
      const sep = pt.needsLeadingSemi ? '; ' : ' ';
      out = out.slice(0, pt.start) + `{ ${superStmt}${sep}${assignments} }` + out.slice(pt.pos);
    } else {
      const snippet = pt.needsLeadingSemi ? `; ${assignments}` : ` ${assignments}`;
      out = out.slice(0, pt.pos) + snippet + out.slice(pt.pos);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Auto-Import Injection (Hoisted ESM Import Preserving Line Numbers)
// ---------------------------------------------------------------------------

/**
 * Append a hoisted ESM `import { ... } from '...'` at the end of the compiled module
 * (before any trailing `//# sourceURL=` comment) so original line numbers remain exact!
 * @param {string} code
 * @param {string[]} names
 * @param {string} importSource
 * @returns {string}
 */
function appendRuntimeHelperImports(code, names, importSource) {
  if (names.length === 0) return code;
  const importLine = `import { ${names.join(', ')} } from ${JSON.stringify(importSource)};\n`;
  const sourceUrlIdx = code.lastIndexOf('\n//# sourceURL=');
  if (sourceUrlIdx !== -1) {
    const before = code.slice(0, sourceUrlIdx);
    const after = code.slice(sourceUrlIdx);
    const sep = before.endsWith('\n') ? '' : '\n';
    return `${before}${sep}${importLine}${after}`;
  }
  const sep = code.endsWith('\n') ? '' : '\n';
  return `${code}${sep}${importLine}`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Transform TypeScript decorators, constructor parameter properties, and
 * constructor parameter type metadata WITHOUT stripping TypeScript types.
 * Returns detailed metadata about what was transformed and any warnings.
 * @param {string} source
 * @param {{ filename?: string, onWarning?: (msg: string) => void }} [options]
 * @returns {{
 *   code: string,
 *   transformed: boolean,
 *   usesClassHelper: boolean,
 *   usesMemberHelper: boolean,
 *   usesParamHelper: boolean,
 *   warnings: string[],
 * }}
 */
export function transformDecoratorsDetailed(source, options = {}) {
  if (typeof source !== 'string') {
    throw new TypeError('transformDecoratorsDetailed(source) expects a string');
  }
  if (!needsDecoratorTransform(source)) {
    return {
      code: source,
      transformed: false,
      usesClassHelper: false,
      usesMemberHelper: false,
      usesParamHelper: false,
      warnings: [],
    };
  }
  const transformer = new DecoratorTransformer(source, options);
  return transformer.transformAll();
}

/**
 * Transform TypeScript decorators, constructor parameter properties, and
 * constructor parameter type metadata WITHOUT running `stripTypeScriptTypes`.
 * Fast-paths untouched when no `@` appears outside strings/comments/regexes.
 * @param {string} source
 * @param {{ filename?: string, onWarning?: (msg: string) => void }} [options]
 * @returns {string}
 */
export function transformDecorators(source, options = {}) {
  return transformDecoratorsDetailed(source, options).code;
}

/**
 * Compile a decorated TypeScript module to runnable Node ESM JavaScript:
 * 1. Fast-path bailout check when no `@` exists outside strings/comments/regexes.
 * 2. Lower class/method/field/parameter decorators, parameter properties, and `static __nulweldParamTypes`.
 * 3. Strip TypeScript types via Node built-in `stripTypeScriptTypes(code, { mode: 'strip', sourceUrl })`.
 * 4. Append hoisted ESM imports for any used `__apply*Decorators` helpers not already declared.
 *
 * @param {string} source
 * @param {string} [filename='input.ts']
 * @param {{
 *   importSource?: string,
 *   autoImport?: boolean,
 *   stripTypes?: boolean,
 *   onWarning?: (msg: string) => void,
 * }} [options]
 * @returns {string}
 */
export function compileDecorators(source, filename = 'input.ts', options = {}) {
  if (typeof source !== 'string') {
    throw new TypeError('compileDecorators(source) expects a string');
  }

  const importSource = options.importSource ?? new URL('./decorators.js', import.meta.url).href;
  const autoImport = options.autoImport !== false;
  const shouldStrip = options.stripTypes !== false;

  const result = transformDecoratorsDetailed(source, {
    filename,
    onWarning: options.onWarning,
  });

  let js = shouldStrip
    ? stripTypeScriptTypes(result.code, { mode: 'strip', sourceUrl: filename })
    : result.code;

  if (autoImport && (result.usesClassHelper || result.usesMemberHelper || result.usesParamHelper)) {
    const { valueBindings } = analyzeTopLevelBindings(js);
    /** @type {string[]} */
    const needed = [];
    if (result.usesClassHelper && !valueBindings.has('__applyClassDecorators')) {
      needed.push('__applyClassDecorators');
    }
    if (result.usesMemberHelper && !valueBindings.has('__applyMemberDecorators')) {
      needed.push('__applyMemberDecorators');
    }
    if (result.usesParamHelper && !valueBindings.has('__applyParamDecorators')) {
      needed.push('__applyParamDecorators');
    }
    js = appendRuntimeHelperImports(js, needed, importSource);
  }

  return js;
}
