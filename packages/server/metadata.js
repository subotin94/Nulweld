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
  RAW_BODY: 'rawBody',
  REDIRECT: 'redirect',
  THROTTLE: 'throttle',
  SKIP_THROTTLE: 'skipThrottle',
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
 * Collect the constructor prototype chain ordered from base class -> derived class.
 * @param {any} target
 * @returns {any[]}
 */
function getConstructorChain(target) {
  const ctor = resolveMetaTarget(target);
  if (!ctor || (typeof ctor !== 'function' && typeof ctor !== 'object')) return [];
  if (typeof ctor !== 'function') return [ctor];
  /** @type {Function[]} */
  const chain = [];
  let cur = ctor;
  while (cur && cur !== Function.prototype && cur !== Object.prototype) {
    chain.unshift(cur);
    cur = Object.getPrototypeOf(cur);
  }
  return chain;
}

/**
 * Read own symbol metadata from a constructor or its prototype without walking inheritance.
 * @param {any} ctor
 * @param {symbol} sym
 * @returns {any}
 */
function getOwnCtorOrProtoMeta(ctor, sym) {
  const own = getOwnMeta(ctor, sym);
  if (own !== undefined) return own;
  if (ctor?.prototype) {
    return getOwnMeta(ctor.prototype, sym);
  }
  return undefined;
}

/**
 * Normalize an RBAC metadata value (array or single string) into a deduplicated list of non-empty strings.
 * @param {any} value
 * @returns {string[]}
 */
function normalizeRbacStrings(value) {
  const raw = Array.isArray(value)
    ? value.flat()
    : (typeof value === 'string' ? [value] : []);
  /** @type {string[]} */
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed && !out.includes(trimmed)) {
        out.push(trimmed);
      }
    }
  }
  return out;
}

/**
 * Read all route metadata entries across a controller class inheritance chain (base -> derived).
 * Subclass routes for the same `propertyKey` replace inherited route entries for that key,
 * while preserving all inherited routes on non-overridden methods.
 * @param {any} target
 * @returns {Array<any>}
 */
export function getRoutesMetadata(target) {
  if (!target) return [];
  const chain = getConstructorChain(target);
  /** @type {Array<any>} */
  let result = [];
  for (let i = 0; i < chain.length; i++) {
    const own = getOwnCtorOrProtoMeta(chain[i], ROUTES_META);
    if (!Array.isArray(own) || own.length === 0) continue;
    const overriddenKeys = new Set(own.map((r) => r?.propertyKey).filter((k) => k !== undefined));
    if (overriddenKeys.size > 0 && result.length > 0) {
      result = result.filter((r) => !overriddenKeys.has(r?.propertyKey));
    }
    result.push(...own);
  }
  return result;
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
 * Read sorted route parameter bindings for a controller method, walking base -> derived
 * so adding own params on a subclass method never shadows inherited method param bindings.
 * @param {any} target
 * @param {string | symbol} propertyKey
 * @returns {Array<{ index: number, type: string, data?: string, pipes?: any[] }>}
 */
export function getRouteParamsMetadata(target, propertyKey) {
  if (!target) return [];
  const chain = getConstructorChain(target);
  let raw = null;
  for (let i = 0; i < chain.length; i++) {
    const map = getOwnCtorOrProtoMeta(chain[i], ROUTE_PARAMS_META);
    if (map && typeof map === 'object' && Array.isArray(map[propertyKey])) {
      raw = map[propertyKey];
    }
  }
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
 * Normalize a single class's raw `INJECT_META` entry.
 * @param {any} raw
 * @returns {{ params: Record<number, { token?: any, optional?: boolean }>, properties: Record<string | symbol, { token?: any, optional?: boolean }> }}
 */
function normalizeRawInjectEntry(raw) {
  if (!raw || typeof raw !== 'object') return { params: {}, properties: {} };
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
 * Normalize constructor & property DI metadata attached via `Symbol.for('nulweld.inject')`,
 * walking the prototype chain base -> derived so subclass `@Inject` properties accumulate
 * instead of stripping superclass `@Inject` properties or inherited constructor params.
 * @param {any} target
 * @returns {{ params: Record<number, { token?: any, optional?: boolean }>, properties: Record<string | symbol, { token?: any, optional?: boolean }> }}
 */
export function getInjectMetadata(target) {
  /** @type {Record<number, { token?: any, optional?: boolean }>} */
  let params = {};
  /** @type {Record<string | symbol, { token?: any, optional?: boolean }>} */
  const properties = {};
  if (!target) return { params, properties };

  const chain = getConstructorChain(target);
  for (let i = 0; i < chain.length; i++) {
    const cls = chain[i];
    const raw = getOwnCtorOrProtoMeta(cls, INJECT_META);
    const parsed = normalizeRawInjectEntry(raw);

    const ownParamKeys = Object.keys(parsed.params);
    if (ownParamKeys.length > 0) {
      params = { ...parsed.params };
    } else if (
      i > 0 &&
      (getOwnMeta(cls, PARAM_TYPES_META) !== undefined ||
        Object.hasOwn(cls, '__nulweldParamTypes') ||
        Object.hasOwn(cls, 'inject'))
    ) {
      // Subclass declared its own constructor metadata: do not bleed superclass @Inject ctor params
      params = {};
    }

    for (const k of Object.keys(parsed.properties)) {
      properties[k] = parsed.properties[k];
    }
    for (const symKey of Object.getOwnPropertySymbols(parsed.properties)) {
      properties[symKey] = parsed.properties[symKey];
    }
  }

  return { params, properties };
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
 * Read pipeline items (guards, interceptors, pipes, filters) from a class or method,
 * walking the prototype chain base -> derived so subclass metadata adds to inherited items.
 * @param {any} target
 * @param {symbol} sym
 * @param {string | symbol} [propertyKey]
 * @returns {any[]}
 */
export function getPipelineMetadata(target, sym, propertyKey) {
  if (!target) return [];
  const chain = getConstructorChain(target);
  /** @type {any[]} */
  const out = [];
  for (let i = 0; i < chain.length; i++) {
    const raw = getOwnCtorOrProtoMeta(chain[i], sym);
    if (!raw) continue;
    if (Array.isArray(raw)) {
      if (propertyKey === undefined) out.push(...raw);
      continue;
    }
    if (propertyKey !== undefined) {
      const list = raw.methods?.[propertyKey];
      if (Array.isArray(list)) out.push(...list);
    } else if (Array.isArray(raw.class)) {
      out.push(...raw.class);
    }
  }
  return out;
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

  if (key === ROUTE_META_KEYS.PERMISSIONS && (Array.isArray(value) || typeof value === 'string')) {
    const clean = normalizeRbacStrings(value);
    if (clean.length === 0) return;
    const prev = normalizeRbacStrings(targetObj[key]);
    // Decorators execute bottom-to-top; prepending preserves source declaration order.
    targetObj[key] = [...new Set([...clean, ...prev])];
    return;
  }

  if (key === ROUTE_META_KEYS.ROLES && (Array.isArray(value) || typeof value === 'string')) {
    const clean = normalizeRbacStrings(value);
    if (clean.length === 0) return;
    const prevGroups = extractRbacGroups(targetObj, key, ROUTE_META_KEYS.ROLE_GROUPS);
    const nextGroups = [clean, ...prevGroups];
    targetObj[ROUTE_META_KEYS.ROLE_GROUPS] = nextGroups;
    targetObj[key] = [...new Set(nextGroups.flat())];
    return;
  }

  if (key === ROUTE_META_KEYS.ANY_PERMISSIONS && (Array.isArray(value) || typeof value === 'string')) {
    const clean = normalizeRbacStrings(value);
    if (clean.length === 0) return;
    const prevGroups = extractRbacGroups(targetObj, key, ROUTE_META_KEYS.ANY_PERMISSION_GROUPS);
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
 * Extract normalized RBAC OR-groups from a metadata record (handles arrays and single strings).
 * @param {Record<string, any>} meta
 * @param {string} flatKey
 * @param {string} groupKey
 * @returns {string[][]}
 */
export function extractRbacGroups(meta, flatKey, groupKey) {
  if (!meta || typeof meta !== 'object') return [];
  if (Array.isArray(meta[groupKey]) && meta[groupKey].length > 0) {
    return meta[groupKey]
      .map((g) => normalizeRbacStrings(g))
      .filter((g) => g.length > 0);
  }
  const clean = normalizeRbacStrings(meta[flatKey]);
  return clean.length > 0 ? [clean] : [];
}

/**
 * Merge a base custom metadata layer with an overlay layer (derived class or method),
 * cumulatively merging headers and RBAC constraint groups while stripping inherited
 * `isPublic: true` whenever the overlay declares RBAC metadata or `isPublic: false`.
 * @param {Record<string, any>} baseLayer
 * @param {Record<string, any>} overlayLayer
 * @returns {Record<string, any>}
 */
function mergeRouteMetaLayers(baseLayer, overlayLayer) {
  const base = baseLayer && typeof baseLayer === 'object' ? baseLayer : {};
  const overlay = overlayLayer && typeof overlayLayer === 'object' ? overlayLayer : {};
  const merged = { ...base, ...overlay };

  if (base[ROUTE_META_KEYS.HEADERS] || overlay[ROUTE_META_KEYS.HEADERS]) {
    merged[ROUTE_META_KEYS.HEADERS] = {
      ...(base[ROUTE_META_KEYS.HEADERS] || {}),
      ...(overlay[ROUTE_META_KEYS.HEADERS] || {}),
    };
  }

  const baseRoleGroups = extractRbacGroups(base, ROUTE_META_KEYS.ROLES, ROUTE_META_KEYS.ROLE_GROUPS);
  const overlayRoleGroups = extractRbacGroups(overlay, ROUTE_META_KEYS.ROLES, ROUTE_META_KEYS.ROLE_GROUPS);
  const roleGroups = [...baseRoleGroups, ...overlayRoleGroups];
  if (roleGroups.length > 0) {
    merged[ROUTE_META_KEYS.ROLE_GROUPS] = roleGroups;
    merged[ROUTE_META_KEYS.ROLES] = [...new Set(roleGroups.flat())];
  }

  const baseAnyPermGroups = extractRbacGroups(base, ROUTE_META_KEYS.ANY_PERMISSIONS, ROUTE_META_KEYS.ANY_PERMISSION_GROUPS);
  const overlayAnyPermGroups = extractRbacGroups(overlay, ROUTE_META_KEYS.ANY_PERMISSIONS, ROUTE_META_KEYS.ANY_PERMISSION_GROUPS);
  const anyPermGroups = [...baseAnyPermGroups, ...overlayAnyPermGroups];
  if (anyPermGroups.length > 0) {
    merged[ROUTE_META_KEYS.ANY_PERMISSION_GROUPS] = anyPermGroups;
    merged[ROUTE_META_KEYS.ANY_PERMISSIONS] = [...new Set(anyPermGroups.flat())];
  }

  const basePerms = normalizeRbacStrings(base[ROUTE_META_KEYS.PERMISSIONS]);
  const overlayPerms = normalizeRbacStrings(overlay[ROUTE_META_KEYS.PERMISSIONS]);
  if (basePerms.length > 0 || overlayPerms.length > 0) {
    merged[ROUTE_META_KEYS.PERMISSIONS] = [...new Set([...basePerms, ...overlayPerms])];
  }

  const overlayDeclaredRbac =
    overlayRoleGroups.length > 0 ||
    overlayPerms.length > 0 ||
    overlayAnyPermGroups.length > 0;
  if (overlay[ROUTE_META_KEYS.PUBLIC] === false) {
    merged[ROUTE_META_KEYS.PUBLIC] = false;
  } else if (overlay[ROUTE_META_KEYS.PUBLIC] !== true && overlayDeclaredRbac) {
    delete merged[ROUTE_META_KEYS.PUBLIC];
  }

  return merged;
}

/**
 * Read method-level custom metadata for `propertyKey` accumulated across base -> derived classes.
 * @param {any} target
 * @param {string | symbol} propertyKey
 * @returns {Record<string, any>}
 */
export function getMethodRouteCustomMeta(target, propertyKey) {
  if (!target || propertyKey === undefined) return {};
  const chain = getConstructorChain(target);
  /** @type {Record<string, any>} */
  let acc = {};
  for (let i = 0; i < chain.length; i++) {
    const raw = getOwnCtorOrProtoMeta(chain[i], ROUTE_META);
    const m = raw && typeof raw === 'object' ? raw.methods?.[propertyKey] : null;
    if (m && typeof m === 'object') {
      acc = mergeRouteMetaLayers(acc, m);
    }
  }
  return acc;
}

/**
 * Check whether a route metadata layer declares any RBAC constraint (`roles`, `permissions`, `anyPermissions`).
 * @param {Record<string, any> | null | undefined} layer
 * @returns {boolean}
 */
function layerDeclaresRbac(layer) {
  if (!layer || typeof layer !== 'object') return false;
  if (extractRbacGroups(layer, ROUTE_META_KEYS.ROLES, ROUTE_META_KEYS.ROLE_GROUPS).length > 0) return true;
  if (extractRbacGroups(layer, ROUTE_META_KEYS.ANY_PERMISSIONS, ROUTE_META_KEYS.ANY_PERMISSION_GROUPS).length > 0) return true;
  return normalizeRbacStrings(layer[ROUTE_META_KEYS.PERMISSIONS]).length > 0;
}

/**
 * Read merged class + method custom metadata from `Symbol.for('nulweld.routeMeta')`
 * across the entire prototype chain (`BaseClass -> BaseMethod -> ChildClass -> ChildMethod`),
 * matching `RouteRegistry._registerDecoratedController()` precedence so:
 * - Derived-class RBAC or `isPublic: false` locks down inherited base-method `@Public()`.
 * - Derived-class `@Public()` never weakens inherited base-method RBAC or `isPublic: false`
 *   unless a derived *method* explicitly declares `@Public()`.
 * @param {any} target
 * @param {string | symbol} [propertyKey]
 * @returns {Record<string, any>}
 */
export function getRouteCustomMeta(target, propertyKey) {
  if (!target) return {};
  const chain = getConstructorChain(target);
  if (propertyKey === undefined) {
    /** @type {Record<string, any>} */
    let classMeta = {};
    for (let i = 0; i < chain.length; i++) {
      const raw = getOwnCtorOrProtoMeta(chain[i], ROUTE_META);
      if (raw && typeof raw === 'object' && raw.classMeta && typeof raw.classMeta === 'object') {
        classMeta = mergeRouteMetaLayers(classMeta, raw.classMeta);
      }
    }
    return classMeta;
  }

  /** @type {Record<string, any>} */
  let combinedMeta = {};
  let hasMethodRestriction = false;
  for (let i = 0; i < chain.length; i++) {
    const raw = getOwnCtorOrProtoMeta(chain[i], ROUTE_META);
    if (!raw || typeof raw !== 'object') continue;
    const clsLayer = raw.classMeta && typeof raw.classMeta === 'object' ? raw.classMeta : null;
    if (clsLayer && Object.keys(clsLayer).length > 0) {
      let effectiveClsLayer = clsLayer;
      if (hasMethodRestriction && clsLayer[ROUTE_META_KEYS.PUBLIC] === true) {
        effectiveClsLayer = { ...clsLayer };
        delete effectiveClsLayer[ROUTE_META_KEYS.PUBLIC];
      }
      combinedMeta = mergeRouteMetaLayers(combinedMeta, effectiveClsLayer);
    }
    const methodLayer = raw.methods?.[propertyKey];
    if (methodLayer && typeof methodLayer === 'object' && Object.keys(methodLayer).length > 0) {
      const methodRestricts =
        methodLayer[ROUTE_META_KEYS.PUBLIC] === false ||
        layerDeclaresRbac(methodLayer);
      if (methodLayer[ROUTE_META_KEYS.PUBLIC] === true && !methodRestricts) {
        hasMethodRestriction = false;
      } else if (methodRestricts) {
        hasMethodRestriction = true;
      }
      combinedMeta = mergeRouteMetaLayers(combinedMeta, methodLayer);
    }
  }
  return combinedMeta;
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
