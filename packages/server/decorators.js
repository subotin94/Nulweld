// @ts-check
/**
 * Runtime decorator factories and metadata appliers for `@nulweld/server` and `@nulweld/orm`.
 *
 * Writes exclusively to the shared `Symbol.for('nulweld.*')` metadata registry so
 * decorated classes work identically to `defineModule`, `defineController`, `defineService`,
 * and `defineEntity` with zero external dependencies.
 */

import {
  MODULE_META,
  CONTROLLER_META,
  ROUTES_META,
  INJECTABLE_META,
  INJECT_META,
  PARAM_TYPES_META,
  ROUTE_PARAMS_META,
  GUARDS_META,
  INTERCEPTORS_META,
  PIPES_META,
  FILTERS_META,
  ROUTE_META,
  ROUTE_META_KEYS,
  LIFECYCLE_META,
  resolveMetaTarget,
  getOwnMeta,
  setOwnMeta,
  mergeClassMeta,
  addRouteMetadata,
  addRouteParamMetadata,
  addInjectParamMetadata,
  addInjectPropertyMetadata,
  appendPipelineMetadata,
  setRouteCustomMeta,
  addLifecycleMetadata,
} from './metadata.js';
import { ForbiddenException, UnauthorizedException } from './exceptions.js';
import { userHasPermission, userHasRole } from './pipeline.js';

// Shared ORM metadata symbols (exact match with `@nulweld/orm`)
export const ENTITY_META = Symbol.for('nulweld.entity');
export const COLUMNS_META = Symbol.for('nulweld.columns');
export const RELATIONS_META = Symbol.for('nulweld.relations');
export const INDEXES_META = Symbol.for('nulweld.indexes');

// Re-export server metadata symbols for convenience
export {
  MODULE_META,
  CONTROLLER_META,
  ROUTES_META,
  INJECTABLE_META,
  INJECT_META,
  PARAM_TYPES_META,
  ROUTE_PARAMS_META,
  GUARDS_META,
  INTERCEPTORS_META,
  PIPES_META,
  FILTERS_META,
  ROUTE_META,
  LIFECYCLE_META,
};

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

/**
 * Detect whether a dual-mode decorator (`@Global` vs `@Global()`) was invoked directly
 * as a class/member/parameter decorator rather than as a factory call.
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
  // 'any'
  if (typeof target === 'function' && args.length === 1) return true;
  if (args.length === 3 && typeof descriptorOrIndex === 'number') return true;
  if (args.length >= 2 && (typeof propertyKey === 'string' || typeof propertyKey === 'symbol')) return true;
  return false;
}

/**
 * Sync `static __nulweldParamTypes` to `Symbol.for('nulweld.paramTypes')` if present.
 * @param {any} target
 */
function syncParamTypesMeta(target) {
  const ctor = resolveMetaTarget(target);
  if (
    ctor &&
    Object.hasOwn(ctor, '__nulweldParamTypes') &&
    Array.isArray(ctor.__nulweldParamTypes) &&
    !getOwnMeta(ctor, PARAM_TYPES_META)
  ) {
    setOwnMeta(ctor, PARAM_TYPES_META, ctor.__nulweldParamTypes);
  }
}

/**
 * Record an ORM column definition on the target class constructor (`Symbol.for('nulweld.columns')`).
 * @param {any} target
 * @param {string | symbol} propertyKey
 * @param {Record<string, any>} colDef
 */
function addOrmColumn(target, propertyKey, colDef) {
  const ctor = resolveMetaTarget(target);
  const existing = getOwnMeta(ctor, COLUMNS_META);
  const map = existing && typeof existing === 'object' ? existing : Object.create(null);
  const key = String(propertyKey);
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
    throw new TypeError(`Forbidden column property name: "${key}"`);
  }
  const prev = map[key] && typeof map[key] === 'object' ? map[key] : null;
  const isBuilder = Boolean(/** @type {any} */ (colDef)[Symbol.for('nulweld.orm.columnBuilder')]);
  map[key] = prev && !isBuilder
    ? { ...prev, ...colDef }
    : colDef;
  setOwnMeta(ctor, COLUMNS_META, map);
  return map;
}

/**
 * Record an ORM relation definition on the target class constructor (`Symbol.for('nulweld.relations')`).
 * @param {any} target
 * @param {string | symbol} propertyKey
 * @param {Record<string, any>} relDef
 */
function addOrmRelation(target, propertyKey, relDef) {
  const ctor = resolveMetaTarget(target);
  const existing = getOwnMeta(ctor, RELATIONS_META);
  const map = existing && typeof existing === 'object' ? existing : Object.create(null);
  const key = String(propertyKey);
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
    throw new TypeError(`Forbidden relation property name: "${key}"`);
  }
  map[key] = relDef;
  setOwnMeta(ctor, RELATIONS_META, map);
  return map;
}

/**
 * Record an ORM index definition on the target class constructor (`Symbol.for('nulweld.indexes')`).
 * @param {any} target
 * @param {{ name: string, columns: string[], unique?: boolean, where?: string | null }} idxDef
 */
function addOrmIndex(target, idxDef) {
  const ctor = resolveMetaTarget(target);
  const existing = getOwnMeta(ctor, INDEXES_META);
  const list = Array.isArray(existing) ? existing : [];
  list.push(idxDef);
  setOwnMeta(ctor, INDEXES_META, list);
  return list;
}

/**
 * Extract an inverse property name from either a string (`'order'`) or a TypeORM-style
 * selector arrow function (`(item) => item.order`) using a Proxy (zero `eval`/`new Function`).
 * @param {string | ((obj: any) => any) | undefined | null} inverseSide
 * @returns {string | null}
 */
function resolveInverseSide(inverseSide) {
  if (typeof inverseSide === 'string') return inverseSide;
  if (typeof inverseSide === 'function') {
    /** @type {string | null} */
    let accessed = null;
    const proxy = new Proxy(
      {},
      {
        get(_target, prop) {
          if (typeof prop === 'string' && accessed === null) {
            accessed = prop;
          }
          return undefined;
        },
      },
    );
    try {
      const result = inverseSide(proxy);
      if (typeof result === 'string') return result;
    } catch {
      // Ignore errors from complex selectors; fall back to first accessed property
    }
    return accessed;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Lowered Runtime Decorator Appliers (called by `decorator-compiler.mjs`)
// ---------------------------------------------------------------------------

/**
 * Apply an array of class decorators to `target` in standard TypeScript bottom-to-top order.
 * Supports decorators returning a replacement class constructor.
 * @template {Function} T
 * @param {Array<Function>} decorators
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
 * Apply an array of method, accessor, or field/property decorators in bottom-to-top order.
 * When `descriptor` is provided (method/accessor), applies any in-place mutation or returned
 * replacement descriptor via `Object.defineProperty`.
 * @param {Array<Function>} decorators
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
 * Apply an array of constructor or method parameter decorators in bottom-to-top order.
 * @param {Array<Function>} decorators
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
// Server Module & Dependency Injection Decorators
// ---------------------------------------------------------------------------

/**
 * Declares a Nulweld Server module (`Symbol.for('nulweld.module')`).
 * @param {{
 *   name?: string,
 *   imports?: any[],
 *   controllers?: any[],
 *   providers?: any[],
 *   exports?: any[],
 *   global?: boolean,
 * }} [metadata={}]
 */
export function Module(metadata = {}) {
  return (/** @type {any} */ target) => {
    const existing = getOwnMeta(resolveMetaTarget(target), MODULE_META);
    /** @type {Record<string, any>} */
    const patch = {
      name: metadata.name ?? existing?.name ?? target.name,
      ...metadata,
    };
    if (existing?.global && metadata.global === undefined) {
      patch.global = true;
    }
    mergeClassMeta(target, MODULE_META, patch);
  };
}

/**
 * Marks a `@Module()` class as global (`global: true`). Works as `@Global()` or bare `@Global`.
 * @param {...any} args
 */
export function Global(...args) {
  const apply = (/** @type {any} */ target) => {
    mergeClassMeta(target, MODULE_META, { global: true });
  };
  if (isDirectDecoratorCall(args, 'class')) {
    apply(args[0]);
    return;
  }
  return apply;
}

/**
 * Marks a class as DI-injectable (`Symbol.for('nulweld.injectable')`).
 * Works as `@Injectable()`, `@Injectable({ scope: 'REQUEST' })`, bare `@Injectable`,
 * or direct call `Injectable(MyService, { scope: 'REQUEST' })`.
 * @param {any} [optionsOrTarget]
 * @param {{ scope?: 'SINGLETON' | 'TRANSIENT' | 'REQUEST' }} [maybeOptions]
 */
export function Injectable(optionsOrTarget, maybeOptions) {
  if (typeof optionsOrTarget === 'function') {
    const opts = maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {};
    mergeClassMeta(optionsOrTarget, INJECTABLE_META, {
      ...opts,
      scope: opts.scope ?? 'SINGLETON',
    });
    return optionsOrTarget;
  }
  const opts = optionsOrTarget && typeof optionsOrTarget === 'object' ? optionsOrTarget : {};
  return (/** @type {any} */ target) => {
    if (typeof target === 'function') {
      mergeClassMeta(target, INJECTABLE_META, {
        ...opts,
        scope: opts.scope ?? 'SINGLETON',
      });
    }
    return target;
  };
}

/**
 * Declares an explicit DI injection token on a constructor parameter or class property.
 * @param {any} token
 */
export function Inject(token) {
  return (
    /** @type {any} */ target,
    /** @type {string | symbol | undefined} */ propertyKey,
    /** @type {number | PropertyDescriptor | undefined} */ parameterIndexOrDescriptor,
  ) => {
    if (typeof parameterIndexOrDescriptor === 'number') {
      addInjectParamMetadata(target, parameterIndexOrDescriptor, { token });
    } else if (propertyKey !== undefined) {
      addInjectPropertyMetadata(target, propertyKey, { token });
    }
  };
}

/**
 * Marks a constructor parameter or injected class property as optional.
 * Works as `@Optional()` or bare `@Optional`.
 * @param {...any} args
 */
export function Optional(...args) {
  const apply = (
    /** @type {any} */ target,
    /** @type {string | symbol | undefined} */ propertyKey,
    /** @type {number | PropertyDescriptor | undefined} */ parameterIndexOrDescriptor,
  ) => {
    if (typeof parameterIndexOrDescriptor === 'number') {
      addInjectParamMetadata(target, parameterIndexOrDescriptor, { optional: true });
    } else if (propertyKey !== undefined) {
      addInjectPropertyMetadata(target, propertyKey, { optional: true });
    }
  };
  if (isDirectDecoratorCall(args, 'param') || isDirectDecoratorCall(args, 'member')) {
    apply(args[0], args[1], args[2]);
    return;
  }
  return apply;
}

// ---------------------------------------------------------------------------
// Server Controller, Route & Response Decorators
// ---------------------------------------------------------------------------

/**
 * Declares an HTTP controller (`Symbol.for('nulweld.controller')`).
 * Supports `@Controller()`, `@Controller('/api/orders')`, or `@Controller({ prefix, tags, version, ... })`.
 * @param {string | {
 *   prefix?: string,
 *   path?: string,
 *   name?: string,
 *   tags?: string[],
 *   version?: string | string[],
 *   guards?: any[],
 *   interceptors?: any[],
 *   pipes?: any[],
 *   filters?: any[],
 *   meta?: Record<string, any>,
 * } | Function} [prefixOrOptions='']
 */
export function Controller(prefixOrOptions = '') {
  if (typeof prefixOrOptions === 'function' && arguments.length === 1) {
    mergeClassMeta(prefixOrOptions, CONTROLLER_META, {
      prefix: '',
      name: prefixOrOptions.name,
    });
    return;
  }
  return (/** @type {any} */ target) => {
    const opts = typeof prefixOrOptions === 'string'
      ? { prefix: prefixOrOptions }
      : (prefixOrOptions && typeof prefixOrOptions === 'object' ? prefixOrOptions : {});
    const prefix = opts.prefix ?? opts.path ?? '';
    mergeClassMeta(target, CONTROLLER_META, {
      ...opts,
      prefix,
      name: opts.name ?? target.name,
    });
  };
}

/**
 * Factory for HTTP method route decorators (`@Get`, `@Post`, `@Put`, `@Patch`, `@Delete`, `@Head`, `@Options`).
 * @param {string} httpMethod
 */
function createRouteDecorator(httpMethod) {
  /**
   * @param {string | Record<string, any>} [pathOrOptions='']
   * @param {Record<string, any>} [extraOptions]
   */
  return function routeDecorator(pathOrOptions = '', extraOptions) {
    return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
      const isObj = typeof pathOrOptions === 'object' && pathOrOptions !== null;
      const opts = isObj ? pathOrOptions : (extraOptions || {});
      const routePath = isObj ? (opts.path ?? '') : String(pathOrOptions ?? '');
      addRouteMetadata(target, {
        ...opts,
        method: httpMethod,
        path: routePath,
        propertyKey,
      });
    };
  };
}

export const Get = createRouteDecorator('GET');
export const Post = createRouteDecorator('POST');
export const Put = createRouteDecorator('PUT');
export const Patch = createRouteDecorator('PATCH');
export const Delete = createRouteDecorator('DELETE');
export const Head = createRouteDecorator('HEAD');
export const Options = createRouteDecorator('OPTIONS');

/**
 * Sets the default HTTP response status code for a route handler (`@HttpCode(201)`).
 * @param {number} statusCode
 */
export function HttpCode(statusCode) {
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    setRouteCustomMeta(target, ROUTE_META_KEYS.STATUS, statusCode, propertyKey);
  };
}

const SAFE_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const UNSAFE_HEADER_VALUE_RE = /[\r\n\0]/;

/**
 * Sets a default HTTP response header on a controller or route handler (`@Header('Cache-Control', 'no-store')`).
 * Validates header name (RFC 9110 token) and rejects CR/LF/NUL characters in the value to prevent header injection.
 * @param {string} name
 * @param {string} value
 */
export function Header(name, value) {
  if (typeof name !== 'string' || !SAFE_HEADER_NAME_RE.test(name)) {
    throw new TypeError(`@Header(): invalid HTTP header name "${String(name)}".`);
  }
  const strVal = String(value);
  if (UNSAFE_HEADER_VALUE_RE.test(strVal)) {
    throw new TypeError(`@Header("${name}"): header value contains forbidden CR, LF, or NUL characters.`);
  }
  return (/** @type {any} */ target, /** @type {string | symbol | undefined} */ propertyKey) => {
    setRouteCustomMeta(target, ROUTE_META_KEYS.HEADERS, { [name]: strVal }, propertyKey);
  };
}

// ---------------------------------------------------------------------------
// Server Route Parameter Decorators
// ---------------------------------------------------------------------------

/**
 * Factory for parameter extractor decorators (`@Param`, `@Query`, `@Body`, `@Headers`).
 * Supports `@Param()`, `@Param('id')`, `@Param('id', Pipe1, Pipe2)`, or `@Body(SchemaOrPipe)`.
 * @param {'param' | 'query' | 'body' | 'headers'} paramType
 */
function createRouteParamDecorator(paramType) {
  /**
   * @param {...any} args
   */
  return function paramDecorator(...args) {
    if (isDirectDecoratorCall(args, 'param')) {
      addRouteParamMetadata(args[0], args[1], { index: args[2], type: paramType });
      return;
    }

    /** @type {string | undefined} */
    let data;
    /** @type {any[]} */
    let pipes = [];
    if (args.length > 0) {
      if (typeof args[0] === 'string') {
        data = args[0];
        pipes = args.slice(1).filter(Boolean);
      } else {
        pipes = args.filter(Boolean);
      }
    }

    return (
      /** @type {any} */ target,
      /** @type {string | symbol} */ propertyKey,
      /** @type {number} */ parameterIndex,
    ) => {
      /** @type {{ index: number, type: string, data?: string, pipes?: any[] }} */
      const def = { index: parameterIndex, type: paramType };
      if (data !== undefined) def.data = data;
      if (pipes.length > 0) def.pipes = pipes;
      addRouteParamMetadata(target, propertyKey, def);
    };
  };
}

export const Param = createRouteParamDecorator('param');
export const Query = createRouteParamDecorator('query');
export const Body = createRouteParamDecorator('body');
export const Headers = createRouteParamDecorator('headers');

/**
 * Injects the Web `Request` instance into a controller handler parameter.
 * Works as `@Req()` or bare `@Req`.
 * @param {...any} args
 */
export function Req(...args) {
  if (isDirectDecoratorCall(args, 'param')) {
    addRouteParamMetadata(args[0], args[1], { index: args[2], type: 'req' });
    return;
  }
  return (
    /** @type {any} */ target,
    /** @type {string | symbol} */ propertyKey,
    /** @type {number} */ parameterIndex,
  ) => {
    addRouteParamMetadata(target, propertyKey, { index: parameterIndex, type: 'req' });
  };
}

/**
 * Injects the `ExecutionContext` into a controller handler parameter.
 * Works as `@Ctx()` or bare `@Ctx`.
 * @param {...any} args
 */
export function Ctx(...args) {
  if (isDirectDecoratorCall(args, 'param')) {
    addRouteParamMetadata(args[0], args[1], { index: args[2], type: 'ctx' });
    return;
  }
  return (
    /** @type {any} */ target,
    /** @type {string | symbol} */ propertyKey,
    /** @type {number} */ parameterIndex,
  ) => {
    addRouteParamMetadata(target, propertyKey, { index: parameterIndex, type: 'ctx' });
  };
}

/**
 * Build a custom route parameter decorator (NestJS `createParamDecorator`).
 * `factory(data, ctx)` returns the value injected into the handler parameter; it may be async.
 * Pipes passed after `data` run on that value, like `@Param('id', ParseIntPipe)`.
 *
 *   const CurrentUser = createParamDecorator((field, ctx) => (field ? ctx.user?.[field] : ctx.user));
 *   list(@CurrentUser() user, @CurrentUser('id') userId) {}
 *
 * @template TData
 * @param {(data: TData, ctx: import('./pipeline.js').ExecutionContext) => any} factory
 * @returns {(data?: TData, ...pipes: any[]) => ParameterDecorator}
 */
export function createParamDecorator(factory) {
  if (typeof factory !== 'function') {
    throw new TypeError('createParamDecorator(factory) expects a function `(data, ctx) => value`.');
  }
  return function customParamDecorator(data, ...pipes) {
    const activePipes = pipes.flat().filter(Boolean);
    return (
      /** @type {any} */ target,
      /** @type {string | symbol} */ propertyKey,
      /** @type {number} */ parameterIndex,
    ) => {
      /** @type {{ index: number, type: string, factory: Function, data?: any, pipes?: any[] }} */
      const def = { index: parameterIndex, type: 'custom', factory };
      if (data !== undefined) def.data = data;
      if (activePipes.length > 0) def.pipes = activePipes;
      addRouteParamMetadata(target, propertyKey, def);
    };
  };
}

// ---------------------------------------------------------------------------
// Server Pipeline & Authorization Metadata Decorators
// ---------------------------------------------------------------------------

/**
 * Answer a route with a redirect (`@Redirect('/login')`, `@Redirect('https://example.com', 301)`).
 * The handler may override either part by returning `{ url, statusCode }`. Default status is 302.
 * Targets must be a site-relative path or an absolute http(s) URL.
 * @param {string} [url]
 * @param {number} [status]
 */
export function Redirect(url, status) {
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    setRouteCustomMeta(target, ROUTE_META_KEYS.REDIRECT, { url, status }, propertyKey);
  };
}

/**
 * Compose several class/method decorators into one (NestJS `applyDecorators`).
 * @param {...Function} decorators
 */
export function applyDecorators(...decorators) {
  const list = decorators.flat().filter((d) => typeof d === 'function');
  return (/** @type {any} */ target, /** @type {any} */ propertyKey, /** @type {any} */ descriptor) => {
    for (let i = list.length - 1; i >= 0; i--) {
      list[i](target, propertyKey, descriptor);
    }
  };
}

/**
 * Attaches one or more guards to a controller class or route method.
 * @param {...any} guards
 */
export function UseGuards(...guards) {
  const flat = guards.flat().filter(Boolean);
  return (/** @type {any} */ target, /** @type {string | symbol | undefined} */ propertyKey) => {
    appendPipelineMetadata(target, GUARDS_META, flat, propertyKey);
  };
}

/**
 * Attaches one or more interceptors to a controller class or route method.
 * @param {...any} interceptors
 */
export function UseInterceptors(...interceptors) {
  const flat = interceptors.flat().filter(Boolean);
  return (/** @type {any} */ target, /** @type {string | symbol | undefined} */ propertyKey) => {
    appendPipelineMetadata(target, INTERCEPTORS_META, flat, propertyKey);
  };
}

/**
 * Attaches one or more pipes to a controller class or route method.
 * @param {...any} pipes
 */
export function UsePipes(...pipes) {
  const flat = pipes.flat().filter(Boolean);
  return (/** @type {any} */ target, /** @type {string | symbol | undefined} */ propertyKey) => {
    appendPipelineMetadata(target, PIPES_META, flat, propertyKey);
  };
}

/**
 * Attaches one or more exception filters to a controller class or route method.
 * @param {...any} filters
 */
export function UseFilters(...filters) {
  const flat = filters.flat().filter(Boolean);
  return (/** @type {any} */ target, /** @type {string | symbol | undefined} */ propertyKey) => {
    appendPipelineMetadata(target, FILTERS_META, flat, propertyKey);
  };
}

/**
 * Attaches arbitrary key/value route metadata readable via `ctx.getMetadata(key)`.
 * @param {string} key
 * @param {any} value
 */
export function SetMetadata(key, value) {
  return (/** @type {any} */ target, /** @type {string | symbol | undefined} */ propertyKey) => {
    setRouteCustomMeta(target, key, value, propertyKey);
  };
}

/**
 * Opt this route in to raw request body capture: `ctx.rawBody` (Buffer) is available to guards, pipes and
 * the handler (e.g. HMAC webhook signature verification). `@RawBodyCapture()` or `@RawBodyCapture({ maxBytes })`.
 * @param {{ maxBytes?: number }} [options]
 */
export function RawBodyCapture(options) {
  return SetMetadata(ROUTE_META_KEYS.RAW_BODY, options && typeof options === 'object' ? options : true);
}

/**
 * Marks a controller or route as publicly accessible (bypasses `AuthGuard`).
 * Works as `@Public()` or bare `@Public`.
 * @param {...any} args
 */
export function Public(...args) {
  /** @type {any} */
  const apply = (/** @type {any} */ target, /** @type {string | symbol | undefined} */ propertyKey) => {
    setRouteCustomMeta(target, ROUTE_META_KEYS.PUBLIC, true, propertyKey);
  };
  apply.displayName = 'Public';
  apply.isPublic = true;
  apply[ROUTE_META_KEYS.PUBLIC] = true;
  apply.canActivate = () => true;
  if (isDirectDecoratorCall(args, 'any')) {
    apply(args[0], args[1]);
    return;
  }
  return apply;
}

/**
 * Normalize and validate RBAC string arguments, throwing `TypeError` when zero valid strings are supplied.
 * @param {string} fnName
 * @param {any[]} args
 * @returns {string[]}
 */
function normalizeRequiredRbacArgs(fnName, args) {
  const flat = [...new Set(
    args
      .flat(Infinity)
      .filter((x) => typeof x === 'string')
      .map((x) => x.trim())
      .filter(Boolean)
  )];
  if (flat.length === 0) {
    throw new TypeError(`${fnName}() requires at least one non-empty string.`);
  }
  return flat;
}

/**
 * Requires the authenticated user to hold at least one of the given role(s).
 * Works both as `@RequireRoles(...)` decorator (enforced by `RequestPipeline` even with custom auth guards)
 * and as a guard entry in `guards: [RequireRoles(...)]`.
 * @param {...(string | string[])} roles
 */
export function RequireRoles(...roles) {
  const flat = normalizeRequiredRbacArgs('RequireRoles', roles);
  /** @type {any} */
  const apply = (/** @type {any} */ target, /** @type {string | symbol | undefined} */ propertyKey) => {
    setRouteCustomMeta(target, ROUTE_META_KEYS.ROLES, flat, propertyKey);
  };
  apply.displayName = `RequireRoles(${flat.join(',')})`;
  apply.requiredRoles = flat;
  apply.canActivate = (/** @type {any} */ ctx) => {
    if (ctx.getMetadata(ROUTE_META_KEYS.PUBLIC)) return true;
    const user = ctx.user;
    if (!user) throw new UnauthorizedException('Authentication required');
    if (!flat.some((r) => userHasRole(user, r))) {
      throw new ForbiddenException(`Missing required role (one of: ${flat.join(', ')})`);
    }
    return true;
  };
  return apply;
}

/**
 * Requires the authenticated user to hold ALL specified permissions.
 * Works both as `@RequirePermissions(...)` decorator (enforced by `RequestPipeline` even with custom auth guards)
 * and as a guard entry in `guards: [RequirePermissions(...)]`.
 * @param {...(string | string[])} permissions
 */
export function RequirePermissions(...permissions) {
  const flat = normalizeRequiredRbacArgs('RequirePermissions', permissions);
  /** @type {any} */
  const apply = (/** @type {any} */ target, /** @type {string | symbol | undefined} */ propertyKey) => {
    setRouteCustomMeta(target, ROUTE_META_KEYS.PERMISSIONS, flat, propertyKey);
  };
  apply.displayName = `RequirePermissions(${flat.join(',')})`;
  apply.requiredPermissions = flat;
  apply.canActivate = (/** @type {any} */ ctx) => {
    if (ctx.getMetadata(ROUTE_META_KEYS.PUBLIC)) return true;
    const user = ctx.user;
    if (!user) throw new UnauthorizedException('Authentication required');
    const missing = flat.filter((p) => !userHasPermission(user, p));
    if (missing.length > 0) {
      throw new ForbiddenException(`Missing required permission(s): ${missing.join(', ')}`);
    }
    return true;
  };
  return apply;
}

/**
 * Requires the authenticated user to hold AT LEAST ONE of the specified permissions.
 * Works both as `@RequireAnyPermission(...)` decorator (enforced by `RequestPipeline` even with custom auth guards)
 * and as a guard entry in `guards: [RequireAnyPermission(...)]`.
 * @param {...(string | string[])} permissions
 */
export function RequireAnyPermission(...permissions) {
  const flat = normalizeRequiredRbacArgs('RequireAnyPermission', permissions);
  /** @type {any} */
  const apply = (/** @type {any} */ target, /** @type {string | symbol | undefined} */ propertyKey) => {
    setRouteCustomMeta(target, ROUTE_META_KEYS.ANY_PERMISSIONS, flat, propertyKey);
  };
  apply.displayName = `RequireAnyPermission(${flat.join(',')})`;
  apply.requiredAnyPermissions = flat;
  apply.canActivate = (/** @type {any} */ ctx) => {
    if (ctx.getMetadata(ROUTE_META_KEYS.PUBLIC)) return true;
    const user = ctx.user;
    if (!user) throw new UnauthorizedException('Authentication required');
    if (!flat.some((p) => userHasPermission(user, p))) {
      throw new ForbiddenException(`Missing required permission (any of: ${flat.join(', ')})`);
    }
    return true;
  };
  return apply;
}

// ---------------------------------------------------------------------------
// ORM Entity, Column, Relation & Index Decorators
// ---------------------------------------------------------------------------

/**
 * Marks a class as an `@nulweld/orm` database entity (`Symbol.for('nulweld.entity')`).
 * Supports `@Entity()`, `@Entity('orders')`, `@Entity({ name, table, schema })`, or bare `@Entity`.
 * @param {string | { name?: string, table?: string, schema?: string } | Function} [nameOrOptions]
 */
export function Entity(nameOrOptions) {
  if (typeof nameOrOptions === 'function' && arguments.length === 1) {
    mergeClassMeta(nameOrOptions, ENTITY_META, { name: nameOrOptions.name });
    return;
  }
  return (/** @type {any} */ target) => {
    const opts = typeof nameOrOptions === 'string'
      ? { table: nameOrOptions }
      : (nameOrOptions && typeof nameOrOptions === 'object' ? nameOrOptions : {});
    mergeClassMeta(target, ENTITY_META, {
      ...opts,
      name: opts.name ?? target.name,
    });
  };
}

/**
 * Declares an ORM table column (`Symbol.for('nulweld.columns')`).
 * Supports `@Column()`, `@Column('varchar')`, `@Column('varchar', { length: 64 })`,
 * `@Column({ type: 'decimal', precision: 12, scale: 2 })`, or `@Column(col.varchar(64))`.
 * @param {string | Record<string, any>} [typeOrOptions]
 * @param {Record<string, any>} [extraOptions]
 */
export function Column(typeOrOptions, extraOptions) {
  if (isDirectDecoratorCall(Array.from(arguments), 'member')) {
    addOrmColumn(arguments[0], arguments[1], {});
    return;
  }
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    let colDef;
    if (typeOrOptions && typeof typeOrOptions === 'object' && /** @type {any} */ (typeOrOptions)[Symbol.for('nulweld.orm.columnBuilder')]) {
      colDef = typeOrOptions;
    } else if (typeof typeOrOptions === 'string') {
      colDef = { ...(extraOptions || {}), type: typeOrOptions };
    } else {
      colDef = { ...(typeOrOptions || {}) };
    }
    addOrmColumn(target, propertyKey, colDef);
  };
}

/**
 * Declares an ORM primary key column (non-generated unless configured).
 * @param {string | Record<string, any>} [typeOrOptions]
 * @param {Record<string, any>} [extraOptions]
 */
export function PrimaryColumn(typeOrOptions, extraOptions) {
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    const base = typeof typeOrOptions === 'string'
      ? { ...(extraOptions || {}), type: typeOrOptions }
      : { ...(typeOrOptions || {}) };
    addOrmColumn(target, propertyKey, {
      type: 'text',
      ...base,
      primary: true,
      nullable: false,
    });
  };
}

/**
 * Declares an auto-generated ORM primary key column.
 * Supports `@PrimaryGeneratedColumn()`, `@PrimaryGeneratedColumn('increment')`,
 * `@PrimaryGeneratedColumn('uuid' | 'uuidv4' | 'uuidv7')`, or an options object.
 * @param {'increment' | 'uuid' | 'uuidv4' | 'uuidv7' | Record<string, any>} [strategyOrOptions='increment']
 * @param {Record<string, any>} [extraOptions]
 */
export function PrimaryGeneratedColumn(strategyOrOptions = 'increment', extraOptions) {
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    const isObj = typeof strategyOrOptions === 'object' && strategyOrOptions !== null;
    const opts = isObj ? strategyOrOptions : (extraOptions || {});
    const strategy = isObj ? (opts.strategy ?? opts.generated ?? 'increment') : strategyOrOptions;

    if (strategy === 'uuid' || strategy === 'uuidv7' || strategy === 'uuidv4') {
      addOrmColumn(target, propertyKey, {
        ...opts,
        type: opts.type ?? 'uuid',
        primary: true,
        nullable: false,
        generated: strategy === 'uuid' ? 'uuidv7' : strategy,
      });
    } else {
      addOrmColumn(target, propertyKey, {
        ...opts,
        type: opts.type ?? 'int',
        primary: true,
        nullable: false,
        autoIncrement: true,
        generated: 'increment',
      });
    }
  };
}

/**
 * Declares an automatic creation timestamp column (`createdAt`).
 * Works as `@CreateDateColumn()`, `@CreateDateColumn(options)`, or bare `@CreateDateColumn`.
 * @param {...any} args
 */
export function CreateDateColumn(...args) {
  if (isDirectDecoratorCall(args, 'member')) {
    addOrmColumn(args[0], args[1], {
      type: 'timestamp',
      nullable: false,
      isCreatedAt: true,
      generated: 'now',
    });
    return;
  }
  const opts = args[0] && typeof args[0] === 'object' ? args[0] : {};
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    addOrmColumn(target, propertyKey, {
      ...opts,
      type: opts.type ?? 'timestamp',
      nullable: opts.nullable ?? false,
      isCreatedAt: true,
      generated: opts.generated ?? 'now',
    });
  };
}

/**
 * Declares an automatic update timestamp column (`updatedAt`).
 * Works as `@UpdateDateColumn()`, `@UpdateDateColumn(options)`, or bare `@UpdateDateColumn`.
 * @param {...any} args
 */
export function UpdateDateColumn(...args) {
  if (isDirectDecoratorCall(args, 'member')) {
    addOrmColumn(args[0], args[1], {
      type: 'timestamp',
      nullable: false,
      isUpdatedAt: true,
      generated: 'now',
    });
    return;
  }
  const opts = args[0] && typeof args[0] === 'object' ? args[0] : {};
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    addOrmColumn(target, propertyKey, {
      ...opts,
      type: opts.type ?? 'timestamp',
      nullable: opts.nullable ?? false,
      isUpdatedAt: true,
      generated: opts.generated ?? 'now',
    });
  };
}

/**
 * Declares a soft-delete timestamp column (`deletedAt`).
 * Works as `@DeleteDateColumn()`, `@DeleteDateColumn(options)`, or bare `@DeleteDateColumn`.
 * @param {...any} args
 */
export function DeleteDateColumn(...args) {
  if (isDirectDecoratorCall(args, 'member')) {
    addOrmColumn(args[0], args[1], {
      type: 'timestamp',
      nullable: true,
      isDeletedAt: true,
    });
    return;
  }
  const opts = args[0] && typeof args[0] === 'object' ? args[0] : {};
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    addOrmColumn(target, propertyKey, {
      ...opts,
      type: opts.type ?? 'timestamp',
      nullable: opts.nullable ?? true,
      isDeletedAt: true,
    });
  };
}

/**
 * Declares an optimistic-locking version column (`isVersion: true`, default `1`).
 * Works as `@VersionColumn()`, `@VersionColumn(options)`, or bare `@VersionColumn`.
 * @param {...any} args
 */
export function VersionColumn(...args) {
  if (isDirectDecoratorCall(args, 'member')) {
    addOrmColumn(args[0], args[1], {
      type: 'int',
      nullable: false,
      default: 1,
      isVersion: true,
    });
    return;
  }
  const opts = args[0] && typeof args[0] === 'object' ? args[0] : {};
  return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
    addOrmColumn(target, propertyKey, {
      ...opts,
      type: 'int',
      nullable: false,
      default: opts.default ?? 1,
      isVersion: true,
    });
  };
}

/**
 * Dual-context `@Version` decorator:
 * - On an entity **field** (`propertyKey !== undefined && descriptor === undefined`):
 *   declares an ORM optimistic-locking version column (equivalent to `@VersionColumn()`).
 * - On a **controller class** or **route method**:
 *   sets the HTTP API version metadata (`@Version('1')`, `@Version(['1', '2'])`).
 * @param {any} [versionOrOptions]
 */
export function Version(versionOrOptions) {
  if (isDirectDecoratorCall(Array.from(arguments), 'member') && arguments[2] === undefined) {
    addOrmColumn(arguments[0], arguments[1], {
      type: 'int',
      nullable: false,
      default: 1,
      isVersion: true,
    });
    return;
  }
  return (
    /** @type {any} */ target,
    /** @type {string | symbol | undefined} */ propertyKey,
    /** @type {PropertyDescriptor | undefined} */ descriptor,
  ) => {
    if (propertyKey !== undefined && descriptor === undefined) {
      const opts = versionOrOptions && typeof versionOrOptions === 'object' && !Array.isArray(versionOrOptions)
        ? versionOrOptions
        : {};
      addOrmColumn(target, propertyKey, {
        ...opts,
        type: 'int',
        nullable: false,
        default: opts.default ?? 1,
        isVersion: true,
      });
    } else {
      setRouteCustomMeta(target, ROUTE_META_KEYS.VERSION, versionOrOptions, propertyKey);
    }
  };
}

/**
 * Factory for ORM relation decorators (`@ManyToOne`, `@OneToMany`, `@OneToOne`, `@ManyToMany`).
 * Supports:
 * - `@ManyToOne(() => Customer, { foreignKey: 'customerId', onDelete: 'RESTRICT' })`
 * - `@ManyToOne(() => Customer, (c) => c.orders, { onDelete: 'RESTRICT' })`
 * - `@OneToMany(() => OrderItem, 'order', { cascade: ['insert', 'update'] })`
 * @param {'oneToOne' | 'manyToOne' | 'oneToMany' | 'manyToMany'} kind
 */
function createRelationDecorator(kind) {
  /**
   * @param {(() => any) | any} targetFn
   * @param {string | ((obj: any) => any) | Record<string, any>} [inverseSideOrOptions]
   * @param {Record<string, any>} [extraOptions]
   */
  return function relationDecorator(targetFn, inverseSideOrOptions, extraOptions) {
    return (/** @type {any} */ target, /** @type {string | symbol} */ propertyKey) => {
      /** @type {Record<string, any>} */
      let opts = {};
      /** @type {string | null} */
      let mappedBy = null;

      if (typeof inverseSideOrOptions === 'string' || typeof inverseSideOrOptions === 'function') {
        mappedBy = resolveInverseSide(/** @type {string | ((obj: any) => any)} */ (inverseSideOrOptions));
        opts = extraOptions && typeof extraOptions === 'object' ? { ...extraOptions } : {};
      } else if (inverseSideOrOptions && typeof inverseSideOrOptions === 'object') {
        opts = { ...inverseSideOrOptions };
      }

      if (mappedBy && !opts.mappedBy && !opts.inverseSide) {
        opts.mappedBy = mappedBy;
      }

      addOrmRelation(target, propertyKey, {
        ...opts,
        kind,
        target: typeof targetFn === 'function' ? targetFn : () => targetFn,
      });
    };
  };
}

export const ManyToOne = createRelationDecorator('manyToOne');
export const OneToMany = createRelationDecorator('oneToMany');
export const OneToOne = createRelationDecorator('oneToOne');
export const ManyToMany = createRelationDecorator('manyToMany');

/**
 * Declares a database index on an entity class or column property (`Symbol.for('nulweld.indexes')`).
 * Supports:
 * - Class-level: `@Index('idx_name', ['colA', 'colB'], { unique: true })`
 * - Class-level (auto-named): `@Index(['colA', 'colB'], { unique: true })`
 * - Property-level: `@Index()`, `@Index({ unique: true })`, `@Index('idx_email', { unique: true })`
 * @param {any} [nameOrColumnsOrOptions]
 * @param {any} [columnsOrOptions]
 * @param {Record<string, any>} [extraOptions]
 */
export function Index(nameOrColumnsOrOptions, columnsOrOptions, extraOptions) {
  if (isDirectDecoratorCall(Array.from(arguments), 'member')) {
    const target = arguments[0];
    const propertyKey = String(arguments[1]);
    const ctor = resolveMetaTarget(target);
    addOrmIndex(target, {
      name: `idx_${String(ctor.name || 'entity').toLowerCase()}_${propertyKey}`,
      columns: [propertyKey],
      unique: false,
      where: null,
    });
    return;
  }

  return (/** @type {any} */ target, /** @type {string | symbol | undefined} */ propertyKey) => {
    const ctor = resolveMetaTarget(target);
    const entityTag = String(ctor.name || 'entity').toLowerCase();

    if (propertyKey !== undefined) {
      // Property-level `@Index()`, `@Index({ unique: true })`, `@Index('idx_name', { unique: true })`
      const prop = String(propertyKey);
      let name = `idx_${entityTag}_${prop}`;
      /** @type {Record<string, any>} */
      let opts = {};
      if (typeof nameOrColumnsOrOptions === 'string') {
        name = nameOrColumnsOrOptions;
        if (columnsOrOptions && typeof columnsOrOptions === 'object') opts = columnsOrOptions;
      } else if (nameOrColumnsOrOptions && typeof nameOrColumnsOrOptions === 'object') {
        opts = nameOrColumnsOrOptions;
      }
      addOrmIndex(target, {
        name,
        columns: [prop],
        unique: Boolean(opts.unique),
        where: opts.where ?? null,
      });
      return;
    }

    // Class-level `@Index('name', ['a', 'b'], opts)` or `@Index(['a', 'b'], opts)`
    /** @type {string} */
    let name;
    /** @type {string[]} */
    let columns;
    /** @type {Record<string, any>} */
    let opts = {};

    if (typeof nameOrColumnsOrOptions === 'string') {
      name = nameOrColumnsOrOptions;
      columns = Array.isArray(columnsOrOptions) ? columnsOrOptions.slice() : [];
      opts = extraOptions && typeof extraOptions === 'object' ? extraOptions : {};
    } else if (Array.isArray(nameOrColumnsOrOptions)) {
      columns = nameOrColumnsOrOptions.slice();
      opts = columnsOrOptions && typeof columnsOrOptions === 'object' ? columnsOrOptions : {};
      name = opts.name ?? `idx_${entityTag}_${columns.join('_')}`;
    } else {
      throw new TypeError('@Index() at class level requires a column list, e.g. @Index("idx_name", ["colA", "colB"])');
    }

    addOrmIndex(target, {
      name,
      columns,
      unique: Boolean(opts.unique),
      where: opts.where ?? null,
    });
  };
}

// ---------------------------------------------------------------------------
// Server Lifecycle Method Decorators
// ---------------------------------------------------------------------------

/**
 * Factory creating a dual-mode lifecycle method decorator (`@OnModuleInit` or `@OnModuleInit()`).
 * @param {'onModuleInit' | 'onApplicationBootstrap' | 'beforeApplicationShutdown' | 'onModuleDestroy' | 'onApplicationShutdown'} phase
 */
function createLifecycleDecorator(phase) {
  return function lifecycleDecorator(target, propertyKey) {
    if (isDirectDecoratorCall(Array.from(arguments), 'member')) {
      addLifecycleMetadata(target, phase, propertyKey);
      return;
    }
    return (/** @type {any} */ proto, /** @type {string | symbol} */ key) => {
      addLifecycleMetadata(proto, phase, key);
    };
  };
}

export const OnModuleInit = createLifecycleDecorator('onModuleInit');
export const OnInit = OnModuleInit;
export const OnApplicationBootstrap = createLifecycleDecorator('onApplicationBootstrap');
export const BeforeApplicationShutdown = createLifecycleDecorator('beforeApplicationShutdown');
export const OnModuleDestroy = createLifecycleDecorator('onModuleDestroy');
export const OnDestroy = OnModuleDestroy;
export const OnApplicationShutdown = createLifecycleDecorator('onApplicationShutdown');
