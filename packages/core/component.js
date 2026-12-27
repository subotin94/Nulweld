// @ts-check
/**
 * First-class Class Components, Reactive Member Decorators (`@Component`, `@Signal`,
 * `@Computed`, `@Effect`), Frontend DI Decorators (`@Injectable`, `@Inject`), and
 * Browser Decorator Runtime Appliers (`__applyClassDecorators`, `__applyMemberDecorators`,
 * `__applyParamDecorators`) for `@nulweld/web`.
 * Zero external dependencies. Zero `reflect-metadata`.
 */

import { signal, computed } from './signals.js';

// ---------------------------------------------------------------------------
// Shared Metadata Symbols (`Symbol.for(...)` for cross-package interoperability)
// ---------------------------------------------------------------------------

export const COMPONENT_META = Symbol.for('nulweld.web.component');
export const SIGNALS_META = Symbol.for('nulweld.web.signals');
export const COMPUTEDS_META = Symbol.for('nulweld.web.computeds');
export const EFFECTS_META = Symbol.for('nulweld.web.effects');

// Shared DI metadata symbols (100% aligned with `@nulweld/server`)
export const INJECTABLE_META = Symbol.for('nulweld.injectable');
export const INJECT_META = Symbol.for('nulweld.inject');
export const PARAM_TYPES_META = Symbol.for('nulweld.paramTypes');

/** Internal per-instance hidden symbols */
const SIGNAL_STORE = Symbol('nulweld.web.signalStore');
const COMPUTED_STORE = Symbol('nulweld.web.computedStore');
const PROPS_SIGNAL = Symbol('nulweld.web.propsSignal');
const WRAPPED_CLASS = Symbol('nulweld.web.wrappedClass');
export const VDOM_INSTANCE_LINK = Symbol('nulweld.web.vdomInstance');

const OWN_META_SYMBOLS = [
  COMPONENT_META,
  SIGNALS_META,
  COMPUTEDS_META,
  EFFECTS_META,
  INJECTABLE_META,
  INJECT_META,
  PARAM_TYPES_META,
];

// ---------------------------------------------------------------------------
// Internal Metadata Helpers
// ---------------------------------------------------------------------------

/**
 * Resolve a decorator target (constructor or prototype) to its class constructor.
 * @param {any} target
 * @returns {any}
 */
function resolveMetaTarget(target) {
  if (typeof target === 'function') return target;
  if (target && typeof target === 'object' && typeof target.constructor === 'function') {
    return target.constructor;
  }
  return target;
}

/**
 * Read own (non-inherited) metadata for `key` on `ctor`.
 * @param {any} ctor
 * @param {symbol} key
 * @returns {any}
 */
function getOwnMeta(ctor, key) {
  if (!ctor || (typeof ctor !== 'function' && typeof ctor !== 'object')) return undefined;
  return Object.prototype.hasOwnProperty.call(ctor, key) ? ctor[key] : undefined;
}

/**
 * Define own non-enumerable metadata on `ctor`.
 * @param {any} ctor
 * @param {symbol} key
 * @param {any} value
 */
function setOwnMeta(ctor, key, value) {
  Object.defineProperty(ctor, key, {
    value,
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

/**
 * Sync `static __nulweldParamTypes` emitted by `decorator-compiler.mjs`
 * onto `Symbol.for('nulweld.paramTypes')`.
 * @param {any} target
 */
function syncParamTypesMeta(target) {
  const ctor = resolveMetaTarget(target);
  if (
    ctor &&
    Object.prototype.hasOwnProperty.call(ctor, '__nulweldParamTypes') &&
    Array.isArray(ctor.__nulweldParamTypes) &&
    !getOwnMeta(ctor, PARAM_TYPES_META)
  ) {
    setOwnMeta(ctor, PARAM_TYPES_META, ctor.__nulweldParamTypes);
  }
}

/**
 * Collect the class constructor chain from base class to derived class.
 * @param {any} ctor
 * @returns {any[]}
 */
function getConstructorChain(ctor) {
  /** @type {any[]} */
  const chain = [];
  let cur = ctor;
  while (typeof cur === 'function' && cur !== Function.prototype && cur !== Object) {
    chain.push(cur);
    cur = Object.getPrototypeOf(cur);
  }
  chain.reverse();
  return chain;
}

/**
 * Detect whether a dual-mode decorator (`@Signal` vs `@Signal()`) was called directly
 * as a class/member/parameter decorator rather than as a decorator factory.
 * @param {any[]} args
 * @param {'class' | 'member' | 'param' | 'any'} kind
 * @returns {boolean}
 */
function isDirectDecoratorCall(args, kind) {
  if (args.length === 0) return false;
  const [target, propertyKey, descriptorOrIndex] = args;
  const isTargetObjOrFn =
    typeof target === 'function' ||
    (typeof target === 'object' && target !== null && typeof target.constructor === 'function' && target.constructor !== Object);

  if (!isTargetObjOrFn) return false;

  if (kind === 'class') {
    return typeof target === 'function' && args.length === 1;
  }
  if (kind === 'param') {
    return (
      args.length === 3 &&
      (propertyKey === undefined || typeof propertyKey === 'string' || typeof propertyKey === 'symbol') &&
      typeof descriptorOrIndex === 'number'
    );
  }
  if (kind === 'member') {
    return (
      args.length >= 2 &&
      (typeof propertyKey === 'string' || typeof propertyKey === 'symbol')
    );
  }
  if (typeof target === 'function' && args.length === 1) return true;
  if (args.length === 3 && typeof descriptorOrIndex === 'number') return true;
  if (args.length >= 2 && (typeof propertyKey === 'string' || typeof propertyKey === 'symbol')) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Browser Decorator Runtime Appliers (matches `decorator-compiler.mjs`)
// ---------------------------------------------------------------------------

/**
 * Apply class decorators in standard TypeScript bottom-to-top order.
 * Supports decorators returning a replacement class constructor.
 * @template {Function} T
 * @param {ReadonlyArray<Function>} decorators
 * @param {T} target
 * @returns {T}
 */
export function __applyClassDecorators(decorators, target) {
  let current = /** @type {any} */ (target);
  syncParamTypesMeta(current);
  if (Array.isArray(decorators)) {
    for (let i = decorators.length - 1; i >= 0; i--) {
      const dec = decorators[i];
      if (typeof dec !== 'function') continue;
      const result = dec(current);
      if (typeof result === 'function') {
        current = result;
      }
    }
  }
  syncParamTypesMeta(current);
  return current;
}

/**
 * Apply method, accessor, or field/property decorators in bottom-to-top order.
 * Applies descriptor mutations or returned replacement descriptors via `Object.defineProperty`.
 * @param {ReadonlyArray<Function>} decorators
 * @param {any} target
 * @param {string | symbol} propertyKey
 * @param {PropertyDescriptor | undefined} descriptor
 * @returns {PropertyDescriptor | undefined}
 */
export function __applyMemberDecorators(decorators, target, propertyKey, descriptor) {
  const isMethodOrAccessor = descriptor !== undefined;
  let desc = descriptor;
  if (Array.isArray(decorators)) {
    for (let i = decorators.length - 1; i >= 0; i--) {
      const dec = decorators[i];
      if (typeof dec !== 'function') continue;
      const result = isMethodOrAccessor
        ? dec(target, propertyKey, desc)
        : dec(target, propertyKey);
      if (isMethodOrAccessor && result && typeof result === 'object') {
        desc = result;
      }
    }
  }
  if (isMethodOrAccessor && desc) {
    Object.defineProperty(target, propertyKey, desc);
  }
  return desc;
}

/**
 * Apply constructor or method parameter decorators in bottom-to-top order.
 * @param {ReadonlyArray<Function>} decorators
 * @param {any} target
 * @param {string | symbol | undefined} propertyKey
 * @param {number} parameterIndex
 */
export function __applyParamDecorators(decorators, target, propertyKey, parameterIndex) {
  if (propertyKey === undefined) {
    syncParamTypesMeta(target);
  }
  if (Array.isArray(decorators)) {
    for (let i = decorators.length - 1; i >= 0; i--) {
      const dec = decorators[i];
      if (typeof dec !== 'function') continue;
      dec(target, propertyKey, parameterIndex);
    }
  }
}

// ---------------------------------------------------------------------------
// Per-Instance Signal Initialization & Metadata Readers
// ---------------------------------------------------------------------------

/**
 * Ensure an instance has a non-enumerable per-instance Signal store Map.
 * @param {any} instance
 * @returns {Map<string | symbol, any>}
 */
function ensureSignalStore(instance) {
  let store = instance[SIGNAL_STORE];
  if (!store) {
    store = new Map();
    Object.defineProperty(instance, SIGNAL_STORE, {
      value: store,
      enumerable: false,
      configurable: true,
    });
  }
  return store;
}

/**
 * Upgrade a single `@Signal()` property on `instance` into a per-instance fine-grained
 * Resolve signal backed by getter/setter (idempotent; restores reactivity when a subclass
 * field initializer overwrites an inherited signal accessor with a plain data descriptor).
 * @param {any} instance
 * @param {string | symbol} key
 * @param {{ hasDefault: boolean, defaultValue: any }} entry
 * @returns {boolean} True if the field was newly upgraded or restored from a data descriptor.
 */
function upgradeSignalField(instance, key, entry) {
  const store = ensureSignalStore(instance);
  if (store.has(key)) {
    const desc = Object.getOwnPropertyDescriptor(instance, key);
    if (desc && 'value' in desc) {
      const existingSig = store.get(key);
      existingSig.value = desc.value;
      Object.defineProperty(instance, key, {
        get() {
          return existingSig.value;
        },
        set(next) {
          existingSig.value = next;
        },
        enumerable: true,
        configurable: true,
      });
      return true;
    }
    return false;
  }

  let initialValue;
  if (Object.prototype.hasOwnProperty.call(instance, key)) {
    initialValue = instance[key];
  } else if (entry.hasDefault) {
    initialValue = typeof entry.defaultValue === 'function' ? entry.defaultValue() : entry.defaultValue;
  }

  const sig = signal(initialValue);
  store.set(key, sig);

  Object.defineProperty(instance, key, {
    get() {
      return sig.value;
    },
    set(next) {
      sig.value = next;
    },
    enumerable: true,
    configurable: true,
  });
  return true;
}

/**
 * Upgrade only `targetCtor`'s own `@Signal()` fields on `instance` (inheritance-safe
 * when called inside a class decorator wrapper right after `super()`).
 * @param {any} instance
 * @param {any} targetCtor
 * @param {boolean} [invalidateComputeds=true]
 * @returns {boolean}
 */
function initOwnSignals(instance, targetCtor, invalidateComputeds = true) {
  const ownMap = getOwnMeta(targetCtor, SIGNALS_META);
  if (!ownMap || ownMap.size === 0) return false;
  let upgraded = false;
  for (const [key, entry] of ownMap) {
    if (upgradeSignalField(instance, key, entry)) {
      upgraded = true;
    }
  }
  if (upgraded && invalidateComputeds) {
    invalidateInstanceComputeds(instance);
  }
  return upgraded;
}

/**
 * Upgrade all `@Signal()` fields along `targetCtor`'s constructor chain (base -> `targetCtor`)
 * and invalidate any `@Computed()` caches that may have been evaluated before signal upgrade.
 * @param {any} instance
 * @param {any} targetCtor
 * @returns {boolean}
 */
function initSignalsUpTo(instance, targetCtor) {
  const chain = getConstructorChain(targetCtor);
  let upgraded = false;
  for (let i = 0; i < chain.length; i++) {
    if (initOwnSignals(instance, chain[i], false)) {
      upgraded = true;
    }
  }
  if (upgraded) {
    invalidateInstanceComputeds(instance);
  }
  return upgraded;
}

/**
 * Upgrade all `@Signal()` fields along `instance.constructor`'s full prototype chain.
 * Safe and idempotent to call multiple times.
 * @param {any} instance
 */
export function initInstanceSignals(instance) {
  if (!instance || typeof instance !== 'object') return;
  initSignalsUpTo(instance, instance.constructor);
}

/**
 * Back a class component's `this.props` and `this.children` with a per-instance reactive signal
 * so `@Computed()` getters and `@Effect()` methods reading `this.props` react to prop updates.
 * Idempotent when called multiple times.
 * @param {any} instance
 * @param {any} initialProps
 */
export function initInstanceProps(instance, initialProps) {
  if (!instance || typeof instance !== 'object') return;
  const normalized = initialProps && typeof initialProps === 'object' ? initialProps : {};
  const existing = instance[PROPS_SIGNAL];
  if (existing) {
    existing._setSilent(normalized, null);
    return;
  }
  const propsSig = signal(normalized);
  Object.defineProperty(instance, PROPS_SIGNAL, {
    value: propsSig,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(instance, 'props', {
    get() {
      return propsSig.value;
    },
    set(next) {
      propsSig.value = next && typeof next === 'object' ? next : {};
    },
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(instance, 'children', {
    get() {
      return propsSig.value.children;
    },
    set(next) {
      const current = propsSig.peek();
      if (current && typeof current === 'object') {
        current.children = next;
      }
    },
    enumerable: true,
    configurable: true,
  });
}

/**
 * Update a class component's reactive `props` signal during VDOM patch without
 * re-scheduling `skipConsumer` (the component's own render scope).
 * @param {any} instance
 * @param {any} nextProps
 * @param {any} [skipConsumer=null]
 */
export function updateInstanceProps(instance, nextProps, skipConsumer = null) {
  if (!instance || typeof instance !== 'object') return;
  const normalized = nextProps && typeof nextProps === 'object' ? nextProps : {};
  const propsSig = instance[PROPS_SIGNAL];
  if (propsSig) {
    propsSig._setSilent(normalized, skipConsumer);
  } else {
    initInstanceProps(instance, normalized);
  }
}

/**
 * Invalidate all `@Computed()` caches on a class instance (e.g. on `forceUpdate()`
 * when plain non-signal class fields mutated).
 * @param {any} instance
 * @param {any} [skipConsumer=null]
 */
export function invalidateInstanceComputeds(instance, skipConsumer = null) {
  if (!instance || typeof instance !== 'object') return;
  const store = instance[COMPUTED_STORE];
  if (!store) return;
  for (const comp of store.values()) {
    if (comp && typeof comp._invalidate === 'function') {
      comp._invalidate(skipConsumer);
    }
  }
}

/**
 * Collect all `@Signal()` field entries along `ctor`'s inheritance chain.
 * @param {any} ctor
 * @returns {Map<string | symbol, { hasDefault: boolean, defaultValue: any }>}
 */
export function getSignalsMeta(ctor) {
  /** @type {Map<string | symbol, { hasDefault: boolean, defaultValue: any }>} */
  const merged = new Map();
  const chain = getConstructorChain(ctor);
  for (let i = 0; i < chain.length; i++) {
    const own = getOwnMeta(chain[i], SIGNALS_META);
    if (own) {
      for (const [k, v] of own) {
        merged.set(k, v);
      }
    }
  }
  return merged;
}

/**
 * Collect all `@Effect()` method names along `ctor`'s inheritance chain (base -> derived).
 * @param {any} ctor
 * @returns {Array<string | symbol>}
 */
export function getEffectsMeta(ctor) {
  /** @type {Set<string | symbol>} */
  const merged = new Set();
  const chain = getConstructorChain(ctor);
  for (let i = 0; i < chain.length; i++) {
    const own = getOwnMeta(chain[i], EFFECTS_META);
    if (own) {
      for (const key of own) {
        merged.add(key);
      }
    }
  }
  return Array.from(merged);
}

/**
 * Collect merged `@Component()` options along `ctor`'s inheritance chain.
 * @param {any} ctor
 * @returns {{ styles: string[], [key: string]: any } | null}
 */
export function getComponentMeta(ctor) {
  let found = false;
  /** @type {Record<string, any>} */
  const merged = {};
  /** @type {string[]} */
  const styles = [];
  const chain = getConstructorChain(ctor);
  for (let i = 0; i < chain.length; i++) {
    const own = getOwnMeta(chain[i], COMPONENT_META);
    if (own) {
      found = true;
      Object.assign(merged, own);
      if (Array.isArray(own.styles)) {
        for (let j = 0; j < own.styles.length; j++) {
          const href = own.styles[j];
          if (typeof href === 'string' && href && !styles.includes(href)) {
            styles.push(href);
          }
        }
      }
    }
  }
  if (!found) return null;
  merged.styles = styles;
  return /** @type {{ styles: string[], [key: string]: any }} */ (merged);
}

const REGEX_PREFIX_TOKENS = new Set([
  '', '(', '[', '{', ',', ';', ':', '?', '=', '!', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>', '=>',
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'in', 'instanceof', 'of', 'new', 'yield', 'await', 'do', 'else',
]);
const DISALLOWED_CTOR_PREV = new Set(['.', '?.', '#', 'static', 'get', 'set', 'async', '*', 'function', '=']);

/**
 * Advance past whitespace and JS line/block comments starting at `pos`.
 * @param {string} src
 * @param {number} pos
 * @returns {number}
 */
function skipWsAndComments(src, pos) {
  const len = src.length;
  let i = pos;
  while (i < len) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
      i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < len && src[i] !== '\n' && src[i] !== '\r') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < len - 1 && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i = i < len - 1 ? i + 2 : len;
      continue;
    }
    break;
  }
  return i;
}

/**
 * Scan a JS single/double quoted string literal starting at its opening quote.
 * @param {string} src
 * @param {number} start
 * @returns {number}
 */
function scanQuotedString(src, start) {
  const quote = src[start];
  const len = src.length;
  let i = start + 1;
  while (i < len) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    i++;
  }
  return len;
}

/**
 * Scan a JS regex literal starting at its opening `/` (respecting escapes and `[...]` classes).
 * @param {string} src
 * @param {number} start
 * @returns {number}
 */
function scanRegexLiteral(src, start) {
  const len = src.length;
  let i = start + 1;
  let inClass = false;
  while (i < len) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      i++;
      continue;
    }
    if (ch === ']' && inClass) {
      inClass = false;
      i++;
      continue;
    }
    if (ch === '/' && !inClass) {
      i++;
      while (i < len && /[A-Za-z]/.test(src[i])) i++;
      return i;
    }
    if (ch === '\n' || ch === '\r') {
      return i;
    }
    i++;
  }
  return len;
}

/**
 * Scan a template literal chunk starting right after `` ` `` or a closing `}` of `${...}`.
 * @param {string} src
 * @param {number} start
 * @returns {{ nextIndex: number, openedExpr: boolean }}
 */
function scanTemplateChunk(src, start) {
  const len = src.length;
  let i = start;
  while (i < len) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') {
      return { nextIndex: i + 1, openedExpr: false };
    }
    if (ch === '$' && src[i + 1] === '{') {
      return { nextIndex: i + 2, openedExpr: true };
    }
    i++;
  }
  return { nextIndex: len, openedExpr: false };
}

/**
 * Given `openParenIdx` pointing at `(`, find the index immediately after its matching `)`,
 * skipping comments, strings, regex literals, and nested template literals.
 * @param {string} src
 * @param {number} openParenIdx
 * @returns {number}
 */
function findMatchingParen(src, openParenIdx) {
  const len = src.length;
  let i = openParenIdx + 1;
  let parenDepth = 1;
  let braceDepth = 0;
  /** @type {number[]} */
  const templateBraceStack = [];
  let prevToken = '(';

  while (i < len) {
    i = skipWsAndComments(src, i);
    if (i >= len) return -1;
    const ch = src[i];

    if (ch === "'" || ch === '"') {
      i = scanQuotedString(src, i);
      prevToken = 'string';
      continue;
    }
    if (ch === '`') {
      const res = scanTemplateChunk(src, i + 1);
      i = res.nextIndex;
      if (res.openedExpr) {
        braceDepth++;
        templateBraceStack.push(braceDepth);
        prevToken = '{';
      } else {
        prevToken = 'string';
      }
      continue;
    }
    if (ch === '/' && REGEX_PREFIX_TOKENS.has(prevToken)) {
      i = scanRegexLiteral(src, i);
      prevToken = 'regex';
      continue;
    }
    if (ch === '{') {
      braceDepth++;
      prevToken = '{';
      i++;
      continue;
    }
    if (ch === '}') {
      if (templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === braceDepth) {
        templateBraceStack.pop();
        braceDepth--;
        const res = scanTemplateChunk(src, i + 1);
        i = res.nextIndex;
        if (res.openedExpr) {
          braceDepth++;
          templateBraceStack.push(braceDepth);
          prevToken = '{';
        } else {
          prevToken = 'string';
        }
        continue;
      }
      braceDepth--;
      prevToken = '}';
      i++;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      prevToken = '(';
      i++;
      continue;
    }
    if (ch === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        return i + 1;
      }
      prevToken = ')';
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(src[j])) j++;
      prevToken = src.slice(i, j);
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[0-9a-zA-Z_.]/.test(src[j])) j++;
      prevToken = 'number';
      i = j;
      continue;
    }
    if (ch === '=' && src[i + 1] === '>') {
      prevToken = '=>';
      i += 2;
      continue;
    }
    if ((ch === '+' && src[i + 1] === '+') || (ch === '-' && src[i + 1] === '-')) {
      prevToken = ch + ch;
      i += 2;
      continue;
    }
    if (ch === '?' && src[i + 1] === '.') {
      prevToken = '?.';
      i += 2;
      continue;
    }
    prevToken = ch;
    i++;
  }
  return -1;
}

/**
 * Detect whether a class constructor declares its own explicit `constructor(...)` method
 * rather than inheriting its superclass constructor.
 * Properly skips comments, strings, regex literals, nested template `${...}` expressions,
 * and ignores `static constructor()` or non-method calls like `field = constructor()`.
 * @param {Function} ctor
 * @returns {boolean}
 */
function hasExplicitClassConstructor(ctor) {
  let src;
  try {
    src = Function.prototype.toString.call(ctor).trim();
  } catch {
    return false;
  }
  if (!/^class(?:\s|\/|\{|$)/.test(src)) {
    return true;
  }

  const len = src.length;
  let i = 5; // after 'class'
  let inBody = false;
  let depth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  /** @type {number[]} */
  const templateBraceStack = [];
  let prevToken = 'class';

  while (i < len) {
    i = skipWsAndComments(src, i);
    if (i >= len) break;
    const ch = src[i];

    if (ch === "'" || ch === '"') {
      i = scanQuotedString(src, i);
      prevToken = 'string';
      continue;
    }
    if (ch === '`') {
      const res = scanTemplateChunk(src, i + 1);
      i = res.nextIndex;
      if (res.openedExpr) {
        depth++;
        templateBraceStack.push(depth);
        prevToken = '{';
      } else {
        prevToken = 'string';
      }
      continue;
    }
    if (ch === '/' && REGEX_PREFIX_TOKENS.has(prevToken)) {
      i = scanRegexLiteral(src, i);
      prevToken = 'regex';
      continue;
    }
    if (ch === '{') {
      if (!inBody && parenDepth === 0 && bracketDepth === 0) {
        inBody = true;
        depth = 1;
      } else {
        depth++;
      }
      prevToken = '{';
      i++;
      continue;
    }
    if (ch === '}') {
      if (templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === depth) {
        templateBraceStack.pop();
        depth--;
        const res = scanTemplateChunk(src, i + 1);
        i = res.nextIndex;
        if (res.openedExpr) {
          depth++;
          templateBraceStack.push(depth);
          prevToken = '{';
        } else {
          prevToken = 'string';
        }
        continue;
      }
      depth--;
      prevToken = '}';
      i++;
      if (inBody && depth === 0) break;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      prevToken = '(';
      i++;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
      prevToken = ')';
      i++;
      continue;
    }
    if (ch === '[') {
      bracketDepth++;
      prevToken = '[';
      i++;
      continue;
    }
    if (ch === ']') {
      if (bracketDepth > 0) bracketDepth--;
      prevToken = ']';
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(src[j])) j++;
      const word = src.slice(i, j);
      if (
        inBody &&
        depth === 1 &&
        parenDepth === 0 &&
        bracketDepth === 0 &&
        word === 'constructor' &&
        !DISALLOWED_CTOR_PREV.has(prevToken)
      ) {
        const afterWord = skipWsAndComments(src, j);
        if (src[afterWord] === '(') {
          const afterParams = findMatchingParen(src, afterWord);
          if (afterParams !== -1) {
            const afterClose = skipWsAndComments(src, afterParams);
            if (src[afterClose] === '{') {
              return true;
            }
          }
        }
      }
      prevToken = word;
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[0-9a-zA-Z_.]/.test(src[j])) j++;
      prevToken = 'number';
      i = j;
      continue;
    }
    if (ch === '=' && src[i + 1] === '>') {
      prevToken = '=>';
      i += 2;
      continue;
    }
    if ((ch === '+' && src[i + 1] === '+') || (ch === '-' && src[i + 1] === '-')) {
      prevToken = ch + ch;
      i += 2;
      continue;
    }
    if (ch === '?' && src[i + 1] === '.') {
      prevToken = '?.';
      i += 2;
      continue;
    }
    prevToken = ch;
    i++;
  }
  return false;
}

/**
 * Collect merged `@Inject()` parameter and property metadata along `ctor`'s inheritance chain.
 * Property injections inherit along the prototype chain; constructor parameter injections are
 * reset whenever a subclass declares its own constructor.
 * @param {any} ctor
 * @returns {{ params: Record<number, { token: any, optional?: boolean }>, properties: Record<string | symbol, { token: any, optional?: boolean }> }}
 */
export function getInjectMetadata(ctor) {
  /** @type {Record<number, { token: any, optional?: boolean }>} */
  let params = {};
  /** @type {Record<string | symbol, { token: any, optional?: boolean }>} */
  const properties = {};
  const chain = getConstructorChain(ctor);
  for (let i = 0; i < chain.length; i++) {
    const cls = chain[i];
    const isWrapped = Boolean(getOwnMeta(cls, WRAPPED_CLASS));
    const own = getOwnMeta(cls, INJECT_META);
    const hasOwnParamsMeta = Boolean(
      own && typeof own === 'object' && own.params && Object.keys(own.params).length > 0,
    );
    const hasOwnParamTypes = Boolean(
      getOwnMeta(cls, PARAM_TYPES_META) ||
      (Object.prototype.hasOwnProperty.call(cls, '__nulweldParamTypes') && Array.isArray(cls.__nulweldParamTypes)),
    );
    if (i > 0 && !isWrapped && (hasOwnParamsMeta || hasOwnParamTypes || hasExplicitClassConstructor(cls))) {
      params = {};
    }
    if (!own || typeof own !== 'object') continue;
    if (own.params && typeof own.params === 'object') {
      for (const idx of Object.keys(own.params)) {
        params[Number(idx)] = { ...own.params[idx] };
      }
    }
    if (own.properties && typeof own.properties === 'object') {
      for (const key of Reflect.ownKeys(own.properties)) {
        properties[key] = { ...own.properties[key] };
      }
    }
  }
  return { params, properties };
}

/**
 * Read constructor parameter type tokens emitted by `decorator-compiler.mjs`,
 * resetting inherited parameter types whenever a subclass declares its own constructor.
 * @param {any} ctor
 * @returns {any[]}
 */
export function getParamTypesMetadata(ctor) {
  if (!ctor) return [];
  /** @type {any[]} */
  let paramTypes = [];
  const chain = getConstructorChain(ctor);
  for (let i = 0; i < chain.length; i++) {
    const cls = chain[i];
    const isWrapped = Boolean(getOwnMeta(cls, WRAPPED_CLASS));
    const ownMeta = getOwnMeta(cls, PARAM_TYPES_META);
    const ownStatic =
      Object.prototype.hasOwnProperty.call(cls, '__nulweldParamTypes') &&
      Array.isArray(cls.__nulweldParamTypes)
        ? cls.__nulweldParamTypes
        : undefined;
    const ownTypes = Array.isArray(ownMeta) ? ownMeta : ownStatic;
    const ownInject = getOwnMeta(cls, INJECT_META);
    const hasOwnParamsMeta = Boolean(
      ownInject && typeof ownInject === 'object' && ownInject.params && Object.keys(ownInject.params).length > 0,
    );
    if (i > 0 && !isWrapped && (ownTypes !== undefined || hasOwnParamsMeta || hasExplicitClassConstructor(cls))) {
      paramTypes = [];
    }
    if (ownTypes !== undefined) {
      paramTypes = ownTypes;
    }
  }
  return paramTypes;
}

/**
 * Check whether a class constructor is decorated with `@Injectable()`.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isInjectable(value) {
  return typeof value === 'function' && Boolean(/** @type {any} */ (value)[INJECTABLE_META]);
}

/**
 * Wrap a class constructor so its own `@Signal()` fields upgrade immediately after `super()`
 * even when instantiated directly via `new MyService()` or `new MyComponent()`.
 * @param {any} Target
 * @returns {any}
 */
function wrapClassForSignals(Target) {
  if (typeof Target !== 'function') return Target;
  if (getOwnMeta(Target, WRAPPED_CLASS)) return Target;
  if (getSignalsMeta(Target).size === 0) return Target;

  class ReactiveWrapped extends Target {
    /** @param {...any} args */
    constructor(...args) {
      super(...args);
      initSignalsUpTo(this, Target);
    }
  }

  Object.defineProperty(ReactiveWrapped, 'name', {
    value: Target.name,
    configurable: true,
  });
  setOwnMeta(ReactiveWrapped, WRAPPED_CLASS, true);

  // Mirror own metadata symbols (except SIGNALS_META, kept on Target so chain walk runs once)
  for (let i = 0; i < OWN_META_SYMBOLS.length; i++) {
    const sym = OWN_META_SYMBOLS[i];
    if (sym === SIGNALS_META) continue;
    const val = getOwnMeta(Target, sym);
    if (val !== undefined) {
      setOwnMeta(ReactiveWrapped, sym, val);
    }
  }
  if (
    Object.prototype.hasOwnProperty.call(Target, '__nulweldParamTypes') &&
    Array.isArray(Target.__nulweldParamTypes)
  ) {
    Object.defineProperty(ReactiveWrapped, '__nulweldParamTypes', {
      value: Target.__nulweldParamTypes,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }

  return ReactiveWrapped;
}

// ---------------------------------------------------------------------------
// Component Base Class
// ---------------------------------------------------------------------------

/**
 * Base class implementation for Nulweld Class Components.
 * Exported as dual-mode `Component` supporting BOTH:
 * - `class Counter extends Component<Props> { ... }`
 * - `@Component()` / `@Component({ styles: [...] })` / `@Component`
 * @template {Record<string, any>} [P=Record<string, any>]
 */
class BaseComponent {
  /**
   * @param {P} [props]
   */
  constructor(props) {
    const initialProps = /** @type {P} */ (props && typeof props === 'object' ? props : {});
    initInstanceProps(this, initialProps);
    /** @type {any} Root DOM node rendered by this component (null before mount / after unmount / during SSR). */
    this.el = null;
    /** @type {any} */
    Object.defineProperty(this, VDOM_INSTANCE_LINK, {
      value: null,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }

  /**
   * Return VNode / TSX / `html` output for this component.
   * @returns {any}
   */
  render() {
    return null;
  }

  /**
   * Lifecycle hook called before initial `render()` (with `firstChange: true`)
   * and before every subsequent `render()` when input props change.
   * @param {Record<string, { previousValue: any, currentValue: any, firstChange: boolean }>} _changes
   * @param {P | undefined} [_prevProps]
   */
  onChanges(_changes, _prevProps) {}

  /**
   * Lifecycle hook called once during initialization before initial `render()`
   * (runs on both client/hydration and SSR). May optionally return a cleanup function
   * invoked on unmount (client only).
   * @returns {void | (() => void)}
   */
  onInit() {}

  /**
   * Lifecycle hook called once after initial DOM mount (or hydration) when `this.el`
   * and child refs are live. May optionally return a cleanup function invoked on unmount.
   * No-op during SSR.
   * @returns {void | (() => void)}
   */
  afterViewInit() {}

  /**
   * Lifecycle hook called after initial DOM mount/hydration and after each subsequent DOM update.
   * No-op during SSR.
   */
  afterViewChecked() {}

  /**
   * Lifecycle hook called once after initial DOM mount (or hydration).
   * May optionally return a cleanup function invoked automatically on unmount.
   * @returns {void | (() => void)}
   */
  onMount() {}

  /**
   * Lifecycle hook called after each subsequent DOM update with the previous props.
   * @param {P} _prevProps
   */
  onUpdate(_prevProps) {}

  /**
   * Lifecycle hook called right before the component unmounts from the DOM (Angular/NestJS-style).
   * No-op during SSR.
   */
  onDestroy() {}

  /**
   * Lifecycle hook called right before the component unmounts from the DOM.
   */
  onUnmount() {}

  /**
   * Schedule an immediate batched re-render of this component instance.
   */
  forceUpdate() {
    const inst = /** @type {any} */ (this)[VDOM_INSTANCE_LINK];
    invalidateInstanceComputeds(this, inst ? inst.scope : null);
    if (inst && typeof inst._scheduleUpdate === 'function') {
      inst._scheduleUpdate();
    }
  }
}

Object.defineProperty(BaseComponent, 'name', { value: 'Component', configurable: true });

/**
 * Check whether a class component instance overrides a lifecycle hook beyond
 * `BaseComponent.prototype`'s default no-op stub.
 * @param {any} instance
 * @param {string} methodName
 * @returns {boolean}
 */
export function hasCustomLifecycle(instance, methodName) {
  if (!instance || typeof instance[methodName] !== 'function') return false;
  return instance[methodName] !== /** @type {any} */ (BaseComponent.prototype)[methodName];
}

/**
 * Mark a class as a Nulweld Component.
 * Supports `@Component()`, `@Component({ styles: [...] })`, or bare `@Component`.
 * @param {any} [optionsOrTarget]
 */
export function ComponentDecorator(optionsOrTarget) {
  const apply = (/** @type {any} */ target, /** @type {Record<string, any>} */ opts) => {
    const ctor = resolveMetaTarget(target);
    const prev = getOwnMeta(ctor, COMPONENT_META) || {};
    const styles = Array.isArray(opts.styles)
      ? opts.styles.filter((s) => typeof s === 'string' && s.length > 0)
      : (prev.styles || []);
    setOwnMeta(ctor, COMPONENT_META, { ...prev, ...opts, styles });
    return wrapClassForSignals(ctor);
  };

  if (isDirectDecoratorCall(Array.from(arguments), 'class')) {
    return apply(optionsOrTarget, {});
  }
  const opts = optionsOrTarget && typeof optionsOrTarget === 'object' ? optionsOrTarget : {};
  return (/** @type {any} */ target) => apply(target, opts);
}

/**
 * Dual-mode `Component` export:
 * - Extend as a base class: `class Counter extends Component { ... }`
 * - Apply as a class decorator: `@Component()` / `@Component({ styles: [...] })` / `@Component`
 */
export const Component = /** @type {any} */ (
  new Proxy(BaseComponent, {
    apply(_target, _thisArg, argArray) {
      return ComponentDecorator(...argArray);
    },
  })
);

/**
 * Determine whether a VNode component `type` is a Resolve Class Component.
 * @param {unknown} type
 * @returns {boolean}
 */
export function isClassComponent(type) {
  if (typeof type !== 'function') return false;
  const fn = /** @type {any} */ (type);
  if (fn === Component || fn === BaseComponent) return true;
  if (fn.prototype && (fn.prototype instanceof BaseComponent || fn.prototype instanceof Component)) return true;
  if (fn[COMPONENT_META]) return true;
  return false;
}

/**
 * Field decorator turning a class property (`@Signal() count = 0;`) into a per-instance
 * fine-grained Resolve signal accessed directly as `this.count` without `.value`.
 * Works as `@Signal()`, `@Signal(defaultValue)`, or bare `@Signal`.
 * @param {...any} args
 */
export function Signal(...args) {
  const register = (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey, hasDefault, defaultValue) => {
    const ctor = resolveMetaTarget(target);
    let ownMap = getOwnMeta(ctor, SIGNALS_META);
    if (!ownMap) {
      ownMap = new Map();
      setOwnMeta(ctor, SIGNALS_META, ownMap);
    }
    ownMap.set(propertyKey, { hasDefault, defaultValue });

    // Define lazy prototype accessor fallback (for fields without ES class field initializers)
    if (target && typeof target === 'object') {
      Object.defineProperty(target, propertyKey, {
        get() {
          const store = ensureSignalStore(this);
          let sig = store.get(propertyKey);
          if (!sig) {
            const initVal = hasDefault
              ? (typeof defaultValue === 'function' ? defaultValue() : defaultValue)
              : undefined;
            sig = signal(initVal);
            store.set(propertyKey, sig);
          }
          return sig.value;
        },
        set(next) {
          const store = ensureSignalStore(this);
          let sig = store.get(propertyKey);
          if (!sig) {
            sig = signal(next);
            store.set(propertyKey, sig);
            return;
          }
          sig.value = next;
        },
        enumerable: true,
        configurable: true,
      });
    }
  };

  if (isDirectDecoratorCall(args, 'member')) {
    register(args[0], args[1], false, undefined);
    return;
  }

  const hasDefault = args.length > 0;
  const defaultValue = args[0];
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    register(target, propertyKey, hasDefault, defaultValue);
  };
}

/**
 * Getter decorator turning `get doubled() { return this.count * 2; }` into a per-instance
 * lazily-memoized `computed(...)` signal.
 * Works as `@Computed()` or bare `@Computed`.
 * @param {...any} args
 */
export function Computed(...args) {
  const apply = (
    /** @type {any} */ target,
    /** @type {string | symbol} */ propertyKey,
    /** @type {PropertyDescriptor | undefined} */ descriptor,
  ) => {
    const desc = descriptor || (target && Object.getOwnPropertyDescriptor(target, propertyKey));
    if (!desc || typeof desc.get !== 'function') {
      throw new TypeError(`@Computed() can only decorate a getter property ("${String(propertyKey)}").`);
    }
    const ctor = resolveMetaTarget(target);
    let ownSet = getOwnMeta(ctor, COMPUTEDS_META);
    if (!ownSet) {
      ownSet = new Set();
      setOwnMeta(ctor, COMPUTEDS_META, ownSet);
    }
    ownSet.add(propertyKey);

    const origGetter = desc.get;
    return {
      ...desc,
      get() {
        let store = /** @type {any} */ (this)[COMPUTED_STORE];
        if (!store) {
          store = new Map();
          Object.defineProperty(this, COMPUTED_STORE, {
            value: store,
            enumerable: false,
            configurable: true,
          });
        }
        let comp = store.get(origGetter);
        if (!comp) {
          comp = computed(() => origGetter.call(this));
          store.set(origGetter, comp);
        }
        return comp.value;
      },
    };
  };

  if (isDirectDecoratorCall(args, 'member')) {
    return apply(args[0], args[1], args[2]);
  }
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey, /** @type {PropertyDescriptor | undefined} */ descriptor) =>
    apply(target, propertyKey, descriptor);
}

/**
 * Method decorator automatically running the decorated method as a reactive `effect()`
 * when the component mounts and disposing it automatically on unmount.
 * Works as `@Effect()` or bare `@Effect`.
 * @param {...any} args
 */
export function Effect(...args) {
  const register = (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    const ctor = resolveMetaTarget(target);
    let ownSet = getOwnMeta(ctor, EFFECTS_META);
    if (!ownSet) {
      ownSet = new Set();
      setOwnMeta(ctor, EFFECTS_META, ownSet);
    }
    ownSet.add(propertyKey);
  };

  if (isDirectDecoratorCall(args, 'member')) {
    register(args[0], args[1]);
    return;
  }
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    register(target, propertyKey);
  };
}

/**
 * Mark a frontend service/store class as injectable so `app.provide(Store)` or
 * `app.inject(Store)` lazily instantiates it as a singleton and resolves its `@Inject()` deps.
 * Works as `@Injectable()`, `@Injectable(options)`, or bare `@Injectable`.
 * @param {any} [optionsOrTarget]
 */
export function Injectable(optionsOrTarget) {
  const apply = (/** @type {any} */ target, /** @type {Record<string, any>} */ opts) => {
    const ctor = resolveMetaTarget(target);
    syncParamTypesMeta(ctor);
    setOwnMeta(ctor, INJECTABLE_META, { scope: 'SINGLETON', ...opts });
    return wrapClassForSignals(ctor);
  };

  if (isDirectDecoratorCall(Array.from(arguments), 'class')) {
    return apply(optionsOrTarget, {});
  }
  const opts = optionsOrTarget && typeof optionsOrTarget === 'object' ? optionsOrTarget : {};
  return (/** @type {any} */ target) => apply(target, opts);
}

/**
 * Field or constructor parameter decorator resolving a DI token or `@Injectable()` service class
 * from the active Nulweld app context.
 * @param {any} token
 * @param {{ optional?: boolean }} [options]
 */
export function Inject(token, options) {
  const optional = Boolean(options && options.optional);
  return (
    /** @type {any} */ target,
    /** @type {string | symbol | undefined} */ propertyKey,
    /** @type {number | PropertyDescriptor | undefined} */ parameterIndexOrDescriptor,
  ) => {
    const ctor = resolveMetaTarget(target);
    let existing = getOwnMeta(ctor, INJECT_META);
    if (!existing || typeof existing !== 'object') {
      existing = { params: {}, properties: {} };
      setOwnMeta(ctor, INJECT_META, existing);
    }
    if (typeof parameterIndexOrDescriptor === 'number') {
      const prev = existing.params[parameterIndexOrDescriptor] || {};
      existing.params[parameterIndexOrDescriptor] = {
        ...prev,
        token,
        ...(optional ? { optional: true } : {}),
      };
    } else if (propertyKey !== undefined) {
      const prev = existing.properties[propertyKey] || {};
      existing.properties[propertyKey] = {
        ...prev,
        token,
        ...(optional ? { optional: true } : {}),
      };
    }
  };
}
