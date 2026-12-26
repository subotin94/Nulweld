// @ts-check
/**
 * Shared metadata symbols and helpers for `@nulweld/server`.
 * Uses `Symbol.for('nulweld.*')` so both zero-compile `define*()` APIs and
 * optional `@nulweld/server/register` decorators write to the exact same registry.
 */

export const MODULE_META = Symbol.for('nulweld.module');
export const CONTROLLER_META = Symbol.for('nulweld.controller');
export const ROUTES_META = Symbol.for('nulweld.routes');
export const INJECTABLE_META = Symbol.for('nulweld.injectable');
export const INJECT_META = Symbol.for('nulweld.inject');
export const PARAM_TYPES_META = Symbol.for('nulweld.paramTypes');
export const ROUTE_PARAMS_META = Symbol.for('nulweld.routeParams');
export const GUARDS_META = Symbol.for('nulweld.guards');
export const INTERCEPTORS_META = Symbol.for('nulweld.interceptors');
export const PIPES_META = Symbol.for('nulweld.pipes');
export const FILTERS_META = Symbol.for('nulweld.filters');
export const ROUTE_META = Symbol.for('nulweld.routeMeta');
export const GATEWAY_META = Symbol.for('nulweld.gateway');
export const LIFECYCLE_META = Symbol.for('nulweld.lifecycle');

export const ROUTE_META_KEYS = Object.freeze({
  PUBLIC: 'isPublic',
  ROLES: 'roles',
  ROLE_GROUPS: 'roleGroups',
  PERMISSIONS: 'permissions',
  ANY_PERMISSIONS: 'anyPermissions',
  ANY_PERMISSION_GROUPS: 'anyPermissionGroups',
  STATUS: 'status',
  HEADERS: 'headers',
  VERSION: 'version',
});

/**
 * Normalize a class or prototype target to its constructor when possible.
 * @param {any} target
 * @returns {any}
 */
export function resolveMetaTarget(target) {
  if (!target) return target;
  if (typeof target === 'function') return target;
  if (typeof target === 'object' && typeof target.constructor === 'function' && target.constructor !== Object) {
    return target.constructor;
  }
  return target;
}

/**
 * Read own symbol metadata from target (without accidentally mutating inherited superclass metadata).
 * @param {any} target
 * @param {symbol} sym
 * @returns {any}
 */
export function getOwnMeta(target, sym) {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return undefined;
  return Object.prototype.hasOwnProperty.call(target, sym) ? target[sym] : undefined;
}

/**
 * Read metadata checking constructor own property, prototype own property, and inherited chain.
 * @param {any} target
 * @param {symbol} sym
 * @returns {any}
 */
export function getMeta(target, sym) {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return undefined;
  const ctor = resolveMetaTarget(target);
  if (ctor && Object.prototype.hasOwnProperty.call(ctor, sym)) return ctor[sym];
  if (ctor && ctor.prototype && Object.prototype.hasOwnProperty.call(ctor.prototype, sym)) {
    return ctor.prototype[sym];
  }
  return ctor ? ctor[sym] : target[sym];
}

/**
 * Define or replace own symbol metadata on target.
 * @param {any} target
 * @param {symbol} sym
 * @param {any} value
 */
export function setOwnMeta(target, sym, value) {
  const ctor = resolveMetaTarget(target);
  if (!ctor) return;
  Object.defineProperty(ctor, sym, {
    value,
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

/**
 * Merge a plain object patch into class-level symbol metadata.
 * @param {any} target
 * @param {symbol} sym
 * @param {Record<string, any>} patch
 */
export function mergeClassMeta(target, sym, patch) {
  const ctor = resolveMetaTarget(target);
  const existing = getOwnMeta(ctor, sym);
  const next = existing && typeof existing === 'object' ? { ...existing, ...patch } : { ...patch };
  setOwnMeta(ctor, sym, next);
  return next;
}

/**
 * Register a route definition on a controller class (`Symbol.for('nulweld.routes')`).
 * @param {any} target
 * @param {{
 *   method: string,
 *   path: string,
 *   propertyKey: string | symbol,
 *   status?: number,
 *   headers?: Record<string, string>,
 *   version?: string | string[],
 *   summary?: string,
 *   description?: string,
 *   tags?: string[],
 * }} routeDef
 */
export function addRouteMetadata(target, routeDef) {
  const ctor = resolveMetaTarget(target);
  const existing = getOwnMeta(ctor, ROUTES_META);
  const list = Array.isArray(existing) ? existing : [];
  list.push(routeDef);
  setOwnMeta(ctor, ROUTES_META, list);
  return list;
}

/**
 * Read all route metadata entries from a decorated controller class (including prototype fallback).
 * @param {any} target
 * @returns {Array<any>}
 */
export function getRoutesMetadata(target) {
  if (!target) return [];
  const ctor = resolveMetaTarget(target);
  const own = getOwnMeta(ctor, ROUTES_META);
  if (Array.isArray(own)) return own;
  const protoOwn = ctor?.prototype ? getOwnMeta(ctor.prototype, ROUTES_META) : undefined;
  if (Array.isArray(protoOwn)) return protoOwn;
  const inherited = ctor?.[ROUTES_META];
  return Array.isArray(inherited) ? inherited : [];
}

/**
 * Record a parameter binding (`@Param`, `@Query`, `@Body`, `@Headers`, `@Req`, `@Ctx`) on a controller method.
 * @param {any} target
 * @param {string | symbol} propertyKey
 * @param {{ index: number, type: string, data?: string, pipes?: any[] }} paramDef
 */
export function addRouteParamMetadata(target, propertyKey, paramDef) {
  const ctor = resolveMetaTarget(target);
  const existing = getOwnMeta(ctor, ROUTE_PARAMS_META);
  const map = existing && typeof existing === 'object' ? existing : {};
  const list = Array.isArray(map[propertyKey]) ? map[propertyKey] : [];
  list.push(paramDef);
  map[propertyKey] = list;
  setOwnMeta(ctor, ROUTE_PARAMS_META, map);
  return list;
}

/**
 * Read sorted route parameter bindings for a controller method.
 * @param {any} target
 * @param {string | symbol} propertyKey
 * @returns {Array<{ index: number, type: string, data?: string, pipes?: any[] }>}
 */
export function getRouteParamsMetadata(target, propertyKey) {
  if (!target) return [];
  const ctor = resolveMetaTarget(target);
  const fromCtor = getOwnMeta(ctor, ROUTE_PARAMS_META)?.[propertyKey];
  const fromProto = ctor?.prototype ? getOwnMeta(ctor.prototype, ROUTE_PARAMS_META)?.[propertyKey] : undefined;
  const raw = fromCtor || fromProto || ctor?.[ROUTE_PARAMS_META]?.[propertyKey];
  if (!Array.isArray(raw)) return [];
  return [...raw].sort((a, b) => a.index - b.index);
}

/**
 * Record constructor parameter DI metadata (`@Inject(token)`, `@Optional()`).
 * Safe regardless of decorator order.
 * @param {any} target
 * @param {number} index
 * @param {{ token?: any, optional?: boolean }} patch
 */
export function addInjectParamMetadata(target, index, patch) {
  const ctor = resolveMetaTarget(target);
  const existing = getOwnMeta(ctor, INJECT_META);
  const meta = existing && typeof existing === 'object'
    ? existing
    : { params: {}, properties: {} };
  if (!meta.params) meta.params = {};
  if (!meta.properties) meta.properties = {};
  meta.params[index] = { ...(meta.params[index] || {}), ...patch };
  setOwnMeta(ctor, INJECT_META, meta);
  return meta;
}

/**
 * Record property/field DI metadata (`@Inject(token)` on a class field).
 * @param {any} target
 * @param {string | symbol} propertyKey
 * @param {{ token?: any, optional?: boolean }} patch
 */
export function addInjectPropertyMetadata(target, propertyKey, patch) {
  const ctor = resolveMetaTarget(target);
  const existing = getOwnMeta(ctor, INJECT_META);
  const meta = existing && typeof existing === 'object'
    ? existing
    : { params: {}, properties: {} };
  if (!meta.params) meta.params = {};
  if (!meta.properties) meta.properties = {};
  meta.properties[propertyKey] = { ...(meta.properties[propertyKey] || {}), ...patch };
  setOwnMeta(ctor, INJECT_META, meta);
  return meta;
}

/**
 * Normalize constructor & property DI metadata attached via `Symbol.for('nulweld.inject')`.
 * Supports `{ params, properties }` as well as legacy array/map formats.
 * @param {any} target
 * @returns {{ params: Record<number, { token?: any, optional?: boolean }>, properties: Record<string | symbol, { token?: any, optional?: boolean }> }}
 */
export function getInjectMetadata(target) {
  const empty = { params: {}, properties: {} };
  if (!target) return empty;
  const ctor = resolveMetaTarget(target);
  const raw = getOwnMeta(ctor, INJECT_META)
    ?? (ctor?.prototype ? getOwnMeta(ctor.prototype, INJECT_META) : undefined)
    ?? ctor?.[INJECT_META];
  if (!raw || typeof raw !== 'object') return empty;
  if (Array.isArray(raw)) {
    /** @type {Record<number, { token?: any, optional?: boolean }>} */
    const params = {};
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] !== undefined) {
        params[i] = typeof raw[i] === 'object' && raw[i] !== null && ('token' in raw[i] || 'optional' in raw[i])
          ? raw[i]
          : { token: raw[i] };
      }
    }
    return { params, properties: {} };
  }
  return {
    params: raw.params && typeof raw.params === 'object' ? raw.params : {},
    properties: raw.properties && typeof raw.properties === 'object' ? raw.properties : {},
  };
}

/**
 * Append pipeline items (guards, interceptors, pipes, filters) to class or method metadata.
 * @param {any} target
 * @param {symbol} sym
 * @param {any[]} items
 * @param {string | symbol} [propertyKey]
 */
export function appendPipelineMetadata(target, sym, items, propertyKey) {
  const ctor = resolveMetaTarget(target);
  const existing = getOwnMeta(ctor, sym);
  const bucket = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? existing
    : { class: Array.isArray(existing) ? [...existing] : [], methods: {} };
  if (!Array.isArray(bucket.class)) bucket.class = [];
  if (!bucket.methods || typeof bucket.methods !== 'object') bucket.methods = {};

  if (propertyKey !== undefined) {
    const prev = Array.isArray(bucket.methods[propertyKey]) ? bucket.methods[propertyKey] : [];
    // Decorators run bottom-to-top; prepend or push? Preserve declaration order when stacked:
    // Calling appendPipelineMetadata appends in call order; single @UseGuards(A, B) keeps [A, B].
    bucket.methods[propertyKey] = [...items, ...prev];
  } else {
    bucket.class = [...items, ...bucket.class];
  }
  setOwnMeta(ctor, sym, bucket);
  return bucket;
}

/**
 * Read pipeline items (guards, interceptors, pipes, filters) from a class or method.
 * @param {any} target
 * @param {symbol} sym
 * @param {string | symbol} [propertyKey]
 * @returns {any[]}
 */
export function getPipelineMetadata(target, sym, propertyKey) {
  if (!target) return [];
  const ctor = resolveMetaTarget(target);
  const raw = getOwnMeta(ctor, sym)
    ?? (ctor?.prototype ? getOwnMeta(ctor.prototype, sym) : undefined)
    ?? ctor?.[sym];
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return propertyKey === undefined ? [...raw] : [];
  }
  if (propertyKey !== undefined) {
    const list = raw.methods?.[propertyKey];
    return Array.isArray(list) ? [...list] : [];
  }
  return Array.isArray(raw.class) ? [...raw.class] : [];
}

/**
 * Apply a single metadata key/value patch onto a class or method metadata target,
 * accumulating stacked headers and RBAC constraints instead of overwriting.
 * @param {Record<string, any>} targetObj
 * @param {string} key
 * @param {any} value
 */
function applyCustomMetaValue(targetObj, key, value) {
  if (key === ROUTE_META_KEYS.HEADERS && typeof value === 'object' && value !== null) {
    targetObj[key] = {
      ...(targetObj[key] || {}),
      ...value,
    };
    return;
  }

  if (key === ROUTE_META_KEYS.PERMISSIONS && Array.isArray(value)) {
    const clean = [...new Set(value.filter(Boolean))];
    if (clean.length === 0) return;
    const prev = Array.isArray(targetObj[key]) ? targetObj[key] : [];
    // Decorators execute bottom-to-top; prepending preserves source declaration order.
    targetObj[key] = [...new Set([...clean, ...prev])];
    return;
  }

  if (key === ROUTE_META_KEYS.ROLES && Array.isArray(value)) {
    const clean = [...new Set(value.filter(Boolean))];
    if (clean.length === 0) return;
    const prevGroups = Array.isArray(targetObj[ROUTE_META_KEYS.ROLE_GROUPS])
      ? targetObj[ROUTE_META_KEYS.ROLE_GROUPS]
      : (Array.isArray(targetObj[key]) && targetObj[key].length > 0 ? [[...targetObj[key]]] : []);
    const nextGroups = [clean, ...prevGroups];
    targetObj[ROUTE_META_KEYS.ROLE_GROUPS] = nextGroups;
    targetObj[key] = [...new Set(nextGroups.flat())];
    return;
  }

  if (key === ROUTE_META_KEYS.ANY_PERMISSIONS && Array.isArray(value)) {
    const clean = [...new Set(value.filter(Boolean))];
    if (clean.length === 0) return;
    const prevGroups = Array.isArray(targetObj[ROUTE_META_KEYS.ANY_PERMISSION_GROUPS])
      ? targetObj[ROUTE_META_KEYS.ANY_PERMISSION_GROUPS]
      : (Array.isArray(targetObj[key]) && targetObj[key].length > 0 ? [[...targetObj[key]]] : []);
    const nextGroups = [clean, ...prevGroups];
    targetObj[ROUTE_META_KEYS.ANY_PERMISSION_GROUPS] = nextGroups;
    targetObj[key] = [...new Set(nextGroups.flat())];
    return;
  }

  targetObj[key] = value;
}

/**
 * Set custom route metadata (`@SetMetadata`, `@Public`, `@RequireRoles`, `@RequirePermissions`, `@HttpCode`, `@Header`, `@Version`).
 * @param {any} target
 * @param {string} key
 * @param {any} value
 * @param {string | symbol} [propertyKey]
 */
export function setRouteCustomMeta(target, key, value, propertyKey) {
  const ctor = resolveMetaTarget(target);
  const existing = getOwnMeta(ctor, ROUTE_META);
  const bucket = existing && typeof existing === 'object'
    ? existing
    : { classMeta: {}, methods: {} };
  if (!bucket.classMeta) bucket.classMeta = {};
  if (!bucket.methods) bucket.methods = {};

  if (propertyKey !== undefined) {
    if (!bucket.methods[propertyKey]) bucket.methods[propertyKey] = {};
    applyCustomMetaValue(bucket.methods[propertyKey], key, value);
  } else {
    applyCustomMetaValue(bucket.classMeta, key, value);
  }
  setOwnMeta(ctor, ROUTE_META, bucket);
  return bucket;
}

/**
 * Extract normalized RBAC OR-groups from a metadata record.
 * @param {Record<string, any>} meta
 * @param {string} flatKey
 * @param {string} groupKey
 * @returns {string[][]}
 */
export function extractRbacGroups(meta, flatKey, groupKey) {
  if (!meta || typeof meta !== 'object') return [];
  if (Array.isArray(meta[groupKey]) && meta[groupKey].length > 0) {
    return meta[groupKey]
      .filter((g) => Array.isArray(g) && g.length > 0)
      .map((g) => [...new Set(g.filter(Boolean))]);
  }
  if (Array.isArray(meta[flatKey]) && meta[flatKey].length > 0) {
    const clean = [...new Set(meta[flatKey].filter(Boolean))];
    return clean.length > 0 ? [clean] : [];
  }
  return [];
}

/**
 * Read merged class + method custom metadata from `Symbol.for('nulweld.routeMeta')`.
 * @param {any} target
 * @param {string | symbol} [propertyKey]
 * @returns {Record<string, any>}
 */
export function getRouteCustomMeta(target, propertyKey) {
  if (!target) return {};
  const ctor = resolveMetaTarget(target);
  const raw = getOwnMeta(ctor, ROUTE_META)
    ?? (ctor?.prototype ? getOwnMeta(ctor.prototype, ROUTE_META) : undefined)
    ?? ctor?.[ROUTE_META];
  if (!raw || typeof raw !== 'object') return {};
  const classMeta = raw.classMeta && typeof raw.classMeta === 'object' ? raw.classMeta : {};
  const methodMeta = propertyKey !== undefined && raw.methods?.[propertyKey]
    ? raw.methods[propertyKey]
    : {};
  const mergedHeaders = (classMeta.headers || methodMeta.headers)
    ? { ...(classMeta.headers || {}), ...(methodMeta.headers || {}) }
    : undefined;
  const merged = { ...classMeta, ...methodMeta };
  if (mergedHeaders) merged.headers = mergedHeaders;

  const roleGroups = [
    ...extractRbacGroups(classMeta, ROUTE_META_KEYS.ROLES, ROUTE_META_KEYS.ROLE_GROUPS),
    ...extractRbacGroups(methodMeta, ROUTE_META_KEYS.ROLES, ROUTE_META_KEYS.ROLE_GROUPS),
  ];
  if (roleGroups.length > 0) {
    merged[ROUTE_META_KEYS.ROLE_GROUPS] = roleGroups;
    merged[ROUTE_META_KEYS.ROLES] = [...new Set(roleGroups.flat())];
  }

  const anyPermGroups = [
    ...extractRbacGroups(classMeta, ROUTE_META_KEYS.ANY_PERMISSIONS, ROUTE_META_KEYS.ANY_PERMISSION_GROUPS),
    ...extractRbacGroups(methodMeta, ROUTE_META_KEYS.ANY_PERMISSIONS, ROUTE_META_KEYS.ANY_PERMISSION_GROUPS),
  ];
  if (anyPermGroups.length > 0) {
    merged[ROUTE_META_KEYS.ANY_PERMISSION_GROUPS] = anyPermGroups;
    merged[ROUTE_META_KEYS.ANY_PERMISSIONS] = [...new Set(anyPermGroups.flat())];
  }

  const classPerms = Array.isArray(classMeta[ROUTE_META_KEYS.PERMISSIONS]) ? classMeta[ROUTE_META_KEYS.PERMISSIONS] : [];
  const methodPerms = Array.isArray(methodMeta[ROUTE_META_KEYS.PERMISSIONS]) ? methodMeta[ROUTE_META_KEYS.PERMISSIONS] : [];
  if (classPerms.length > 0 || methodPerms.length > 0) {
    merged[ROUTE_META_KEYS.PERMISSIONS] = [...new Set([...classPerms, ...methodPerms])];
  }

  return merged;
}

/**
 * Record a decorated lifecycle hook method (`@OnModuleInit`, `@OnInit`, `@OnApplicationBootstrap`,
 * `@BeforeApplicationShutdown`, `@OnModuleDestroy`, `@OnDestroy`, `@OnApplicationShutdown`)
 * on a class constructor (`Symbol.for('nulweld.lifecycle')`).
 * @param {any} target
 * @param {string} phase
 * @param {string | symbol} propertyKey
 */
export function addLifecycleMetadata(target, phase, propertyKey) {
  const ctor = resolveMetaTarget(target);
  const existing = getOwnMeta(ctor, LIFECYCLE_META);
  /** @type {Record<string, Array<string | symbol>>} */
  const map = existing && typeof existing === 'object' ? { ...existing } : {};
  const prev = Array.isArray(map[phase]) ? [...map[phase]] : [];
  if (!prev.includes(propertyKey)) {
    prev.push(propertyKey);
  }
  map[phase] = prev;
  setOwnMeta(ctor, LIFECYCLE_META, map);
  return map;
}

/**
 * Read decorated lifecycle hook method keys for a given phase across a class prototype chain.
 * @param {any} target
 * @param {string} phase
 * @returns {Array<string | symbol>}
 */
export function getLifecycleMetadata(target, phase) {
  if (!target) return [];
  const ctor = resolveMetaTarget(target);
  /** @type {Array<string | symbol>} */
  const out = [];
  /** @type {Function[]} */
  const chain = [];
  let cur = typeof ctor === 'function' ? ctor : null;
  while (cur && cur !== Function.prototype && cur !== Object.prototype) {
    chain.unshift(cur);
    cur = Object.getPrototypeOf(cur);
  }
  for (let i = 0; i < chain.length; i++) {
    const meta = getOwnMeta(chain[i], LIFECYCLE_META);
    const list = meta && typeof meta === 'object' ? meta[phase] : null;
    if (Array.isArray(list)) {
      for (let j = 0; j < list.length; j++) {
        if (!out.includes(list[j])) out.push(list[j]);
      }
    }
  }
  return out;
}
