// @ts-check
/**
 * Controllers (`defineController`), Route builders (`route.get`/`post`/`put`/`patch`/`delete`/`head`/`options`),
 * Decorated Controller Registrar, and Introspectable `RouteRegistry` (`getRouteManifest()`).
 * Zero external dependencies.
 */

import {
  CONTROLLER_META,
  FILTERS_META,
  GUARDS_META,
  INTERCEPTORS_META,
  PIPES_META,
  ROUTE_META,
  ROUTE_META_KEYS,
  extractRbacGroups,
  getMeta,
  getOwnMeta,
  getPipelineMetadata,
  getRouteParamsMetadata,
  getRoutesMetadata,
  setOwnMeta,
} from './metadata.js';
import { Scope, runInInjectionContext } from './di.js';
import { Router, canonicalRouteSignature, joinPaths } from './router.js';
import { isDtoClass, resolveDtoSchema } from './pipeline.js';
import { generateOpenApiDocument } from './openapi.js';

const CONTROLLER_DESCRIPTOR_BRAND = Symbol.for('nulweld.controllerDescriptor');
const ROUTE_DESCRIPTOR_BRAND = Symbol.for('nulweld.routeDescriptor');

/**
 * Create a route builder for a given HTTP method.
 * @param {string} method
 */
function createRouteBuilder(method) {
  /**
   * @param {string} path
   * @param {Function | {
   *   summary?: string,
   *   description?: string,
   *   tags?: string[],
   *   status?: number,
   *   headers?: Record<string, string>,
   *   version?: string | string[],
   *   params?: any,
   *   query?: any,
   *   body?: any,
   *   headersSchema?: any,
   *   response?: any,
   *   guards?: any[],
   *   interceptors?: any[],
   *   pipes?: any[],
   *   filters?: any[],
   *   meta?: Record<string, any>,
   *   public?: boolean,
   *   rawBody?: boolean | { maxBytes?: number },
   *   roles?: string[],
   *   permissions?: string[],
   *   anyPermissions?: string[],
   *   handler: (ctx: any) => any,
   * }} configOrHandler
   */
  return function defineRoute(path, configOrHandler) {
    /** @type {any} */
    const config = typeof configOrHandler === 'function'
      ? { handler: configOrHandler }
      : configOrHandler;

    if (!config || typeof config.handler !== 'function') {
      throw new TypeError(`route.${method.toLowerCase()}("${path}") requires a handler function.`);
    }

    const normalizeRbacInput = (val) => {
      if (Array.isArray(val)) return val;
      if (typeof val === 'string' && val.trim()) return [val.trim()];
      return null;
    };
    const rolesList = normalizeRbacInput(config.roles);
    const permsList = normalizeRbacInput(config.permissions);
    const anyPermsList = normalizeRbacInput(config.anyPermissions);

    return {
      [ROUTE_DESCRIPTOR_BRAND]: true,
      method: method.toUpperCase(),
      path: path || '/',
      summary: config.summary,
      description: config.description,
      tags: Array.isArray(config.tags) ? [...config.tags] : undefined,
      status: config.status,
      headers: config.headers ? { ...config.headers } : undefined,
      version: config.version,
      params: config.params,
      query: config.query,
      body: config.body,
      headersSchema: config.headersSchema,
      response: config.response,
      guards: Array.isArray(config.guards) ? [...config.guards] : [],
      interceptors: Array.isArray(config.interceptors) ? [...config.interceptors] : [],
      pipes: Array.isArray(config.pipes) ? [...config.pipes] : [],
      filters: Array.isArray(config.filters) ? [...config.filters] : [],
      meta: {
        ...(config.meta || {}),
        ...(typeof config.public === 'boolean' ? { [ROUTE_META_KEYS.PUBLIC]: config.public } : {}),
        ...(config.rawBody ? { [ROUTE_META_KEYS.RAW_BODY]: config.rawBody } : {}),
        ...(rolesList ? { [ROUTE_META_KEYS.ROLES]: rolesList } : {}),
        ...(permsList ? { [ROUTE_META_KEYS.PERMISSIONS]: permsList } : {}),
        ...(anyPermsList ? { [ROUTE_META_KEYS.ANY_PERMISSIONS]: anyPermsList } : {}),
      },
      handler: config.handler,
    };
  };
}

export const route = Object.freeze({
  get: createRouteBuilder('GET'),
  post: createRouteBuilder('POST'),
  put: createRouteBuilder('PUT'),
  patch: createRouteBuilder('PATCH'),
  delete: createRouteBuilder('DELETE'),
  head: createRouteBuilder('HEAD'),
  options: createRouteBuilder('OPTIONS'),
});

/**
 * Define a zero-compile Nulweld Server controller (`defineController`).
 * @param {string} prefix
 * @param {{
 *   name?: string,
 *   tags?: string[],
 *   version?: string | string[],
 *   guards?: any[],
 *   interceptors?: any[],
 *   pipes?: any[],
 *   filters?: any[],
 *   meta?: Record<string, any>,
 *   setup?: () => Record<string, any>,
 *   routes?: Record<string, any>,
 * }} options
 */
export function defineController(prefix, options) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('defineController(prefix, options) requires an options object.');
  }
  if (typeof options.setup !== 'function' && (!options.routes || typeof options.routes !== 'object')) {
    throw new TypeError('defineController(prefix, options) requires either a setup() function or a routes object.');
  }

  const descriptor = {
    [CONTROLLER_DESCRIPTOR_BRAND]: true,
    prefix: prefix || '/',
    name: options.name || `Controller(${prefix || '/'})`,
    tags: Array.isArray(options.tags) ? [...options.tags] : [],
    version: options.version,
    guards: Array.isArray(options.guards) ? [...options.guards] : [],
    interceptors: Array.isArray(options.interceptors) ? [...options.interceptors] : [],
    pipes: Array.isArray(options.pipes) ? [...options.pipes] : [],
    filters: Array.isArray(options.filters) ? [...options.filters] : [],
    meta: options.meta ? { ...options.meta } : {},
    setup: options.setup,
    routes: options.routes,
    onModuleInit: options.onModuleInit,
    onInit: options.onInit,
    onApplicationBootstrap: options.onApplicationBootstrap,
    beforeApplicationShutdown: options.beforeApplicationShutdown,
    onModuleDestroy: options.onModuleDestroy,
    onDestroy: options.onDestroy,
    onApplicationShutdown: options.onApplicationShutdown,
  };

  setOwnMeta(descriptor, CONTROLLER_META, {
    prefix: descriptor.prefix,
    name: descriptor.name,
    tags: descriptor.tags,
    version: descriptor.version,
    guards: descriptor.guards,
    interceptors: descriptor.interceptors,
    pipes: descriptor.pipes,
    filters: descriptor.filters,
    meta: descriptor.meta,
  });

  return descriptor;
}

/**
 * Extract human-readable name for a guard/interceptor/pipe/filter.
 * @param {any} item
 * @returns {string}
 */
function componentName(item) {
  if (!item) return 'Unknown';
  if (typeof item === 'function') return item.displayName || item.name || 'AnonymousFn';
  if (typeof item === 'object') return item.name || item.constructor?.name || 'AnonymousObj';
  return String(item);
}

/**
 * Serialize a schema (supports `@nulweld/schema`'s `describeSchema()` / `toJsonSchema()`
 * or any Standard Schema v1 object) for `@nulweld/devtools`.
 * @param {any} schema
 */
function describeAttachedSchema(schema) {
  if (!schema) return null;
  if (isDtoClass(schema)) {
    const compiled = resolveDtoSchema(schema);
    if (compiled && typeof compiled.describeSchema === 'function') {
      return compiled.describeSchema();
    }
  }
  if (typeof schema.describeSchema === 'function') {
    return schema.describeSchema();
  }
  if (typeof schema.toJsonSchema === 'function') {
    return schema.toJsonSchema();
  }
  if (schema['~standard']) {
    return {
      kind: 'standard-schema',
      vendor: schema['~standard'].vendor || 'unknown',
      version: schema['~standard'].version || 1,
    };
  }
  return null;
}

/**
 * Find a schema or decorated DTO class attached to a whole-object route parameter binding
 * (e.g. `@Body(CreateOrderDto)`, `@Query(ListOrdersQueryDto)`, `@Param(OrderIdParamDto)`,
 * or `@Body(new ValidationPipe(CreateOrderDto))`) for DevTools introspection.
 * @param {any[] | null | undefined} paramBindings
 * @param {'param' | 'query' | 'body' | 'headers'} bindingType
 */
function findBindingSchema(paramBindings, bindingType) {
  if (!Array.isArray(paramBindings)) return null;
  for (const b of paramBindings) {
    if (!b || b.type !== bindingType || b.data) continue;
    for (const pipe of b.pipes || []) {
      if (!pipe) continue;
      if (isDtoClass(pipe) || typeof pipe.describeSchema === 'function' || typeof pipe.toJsonSchema === 'function' || pipe['~standard']) {
        return pipe;
      }
      if (typeof pipe === 'object' && pipe.schema) {
        return pipe.schema;
      }
    }
  }
  return null;
}

/**
 * Read own symbol metadata from a constructor or its prototype without walking inheritance.
 * @param {any} cls
 * @param {symbol} sym
 * @returns {any}
 */
function getOwnCtorOrProtoMeta(cls, sym) {
  const own = getOwnMeta(cls, sym);
  if (own !== undefined) return own;
  return cls?.prototype ? getOwnMeta(cls.prototype, sym) : undefined;
}

/**
 * Read own pipeline items (guards, interceptors, pipes, filters) declared directly on `cls`
 * (class-level when `propertyKey === undefined`, or method-level for `propertyKey`).
 * @param {any} cls
 * @param {symbol} sym
 * @param {string | symbol} [propertyKey]
 * @returns {any[]}
 */
function getOwnPipelineItems(cls, sym, propertyKey) {
  const raw = getOwnCtorOrProtoMeta(cls, sym);
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return propertyKey === undefined ? raw : [];
  }
  if (propertyKey !== undefined) {
    const list = raw.methods?.[propertyKey];
    return Array.isArray(list) ? list : [];
  }
  return Array.isArray(raw.class) ? raw.class : [];
}

/**
 * Read own custom route metadata declared directly on `cls`
 * (class-level when `propertyKey === undefined`, or method-level for `propertyKey`).
 * @param {any} cls
 * @param {string | symbol} [propertyKey]
 * @returns {Record<string, any>}
 */
function getOwnRouteMeta(cls, propertyKey) {
  const raw = getOwnCtorOrProtoMeta(cls, ROUTE_META);
  if (!raw || typeof raw !== 'object') return {};
  if (propertyKey !== undefined) {
    const m = raw.methods?.[propertyKey];
    return m && typeof m === 'object' ? m : {};
  }
  return raw.classMeta && typeof raw.classMeta === 'object' ? raw.classMeta : {};
}

/**
 * Inspect guards attached to a route to extract declarative RBAC metadata (e.g.
 * `guards: [RequirePermissions('orders.read')]`, `guards: [RequireRoles('ADMIN')]`, `guards: [Public()]`).
 * Preserves each `RequireRoles` / `RequireAnyPermission` guard as a separate AND-ed constraint group.
 * Never sets `isPublic: true` when `meta.isPublic === false` or when RBAC constraints are present
 * without explicit `meta.isPublic === true`.
 * @param {any[]} guards
 * @param {Record<string, any>} meta
 */
function mergeGuardMetadata(guards, meta) {
  const out = { ...meta };
  const roleGroups = extractRbacGroups(meta, ROUTE_META_KEYS.ROLES, ROUTE_META_KEYS.ROLE_GROUPS);
  const anyPermGroups = extractRbacGroups(meta, ROUTE_META_KEYS.ANY_PERMISSIONS, ROUTE_META_KEYS.ANY_PERMISSION_GROUPS);
  const perms = Array.isArray(meta[ROUTE_META_KEYS.PERMISSIONS])
    ? [...new Set(meta[ROUTE_META_KEYS.PERMISSIONS].filter(Boolean))]
    : (typeof meta[ROUTE_META_KEYS.PERMISSIONS] === 'string' && meta[ROUTE_META_KEYS.PERMISSIONS].trim()
      ? [meta[ROUTE_META_KEYS.PERMISSIONS].trim()]
      : []);

  let hasPublicGuard = false;
  for (const g of guards) {
    if (!g) continue;
    if (g.isPublic || g[ROUTE_META_KEYS.PUBLIC]) {
      hasPublicGuard = true;
    }
    if (Array.isArray(g.requiredRoles) && g.requiredRoles.length > 0) {
      const clean = [...new Set(g.requiredRoles.filter(Boolean))];
      if (clean.length > 0) roleGroups.push(clean);
    }
    if (Array.isArray(g.requiredPermissions) && g.requiredPermissions.length > 0) {
      for (const p of g.requiredPermissions) {
        if (p && !perms.includes(p)) perms.push(p);
      }
    }
    if (Array.isArray(g.requiredAnyPermissions) && g.requiredAnyPermissions.length > 0) {
      const clean = [...new Set(g.requiredAnyPermissions.filter(Boolean))];
      if (clean.length > 0) anyPermGroups.push(clean);
    }
  }

  const hasRbac = roleGroups.length > 0 || perms.length > 0 || anyPermGroups.length > 0;
  if (
    hasPublicGuard &&
    meta[ROUTE_META_KEYS.PUBLIC] !== false &&
    (!hasRbac || meta[ROUTE_META_KEYS.PUBLIC] === true)
  ) {
    out[ROUTE_META_KEYS.PUBLIC] = true;
  }

  if (roleGroups.length > 0) {
    out[ROUTE_META_KEYS.ROLE_GROUPS] = roleGroups;
    out[ROUTE_META_KEYS.ROLES] = [...new Set(roleGroups.flat())];
  }
  if (perms.length > 0) {
    out[ROUTE_META_KEYS.PERMISSIONS] = perms;
  }
  if (anyPermGroups.length > 0) {
    out[ROUTE_META_KEYS.ANY_PERMISSION_GROUPS] = anyPermGroups;
    out[ROUTE_META_KEYS.ANY_PERMISSIONS] = [...new Set(anyPermGroups.flat())];
  }
  return out;
}

/**
 * Check whether a merged metadata layer declares any RBAC constraint (`roles`, `permissions`, `anyPermissions`).
 * @param {Record<string, any> | null | undefined} layer
 * @returns {boolean}
 */
function layerDeclaresRbac(layer) {
  if (!layer || typeof layer !== 'object') return false;
  if (extractRbacGroups(layer, ROUTE_META_KEYS.ROLES, ROUTE_META_KEYS.ROLE_GROUPS).length > 0) return true;
  if (extractRbacGroups(layer, ROUTE_META_KEYS.ANY_PERMISSIONS, ROUTE_META_KEYS.ANY_PERMISSION_GROUPS).length > 0) return true;
  const perms = layer[ROUTE_META_KEYS.PERMISSIONS];
  if (Array.isArray(perms)) {
    return perms.some((x) => typeof x === 'string' && x.trim().length > 0);
  }
  return typeof perms === 'string' && perms.trim().length > 0;
}

/**
 * Merge controller-level and method-level metadata while:
 * 1. Keeping class-level and method-level RBAC constraint groups separate (AND across scopes, OR within each group)
 *    so method-level `@RequireRoles('SUPERADMIN')` inside a class-level `@RequireRoles('ADMIN')` never widens access.
 * 2. Ensuring route-level RBAC declarations (`roles`/`permissions`/`anyPermissions` or `public: false`) override
 *    any inherited controller-level `isPublic: true`.
 * @param {Record<string, any>} classLevel
 * @param {Record<string, any>} methodLevel
 * @returns {Record<string, any>}
 */
function mergeClassAndMethodMeta(classLevel, methodLevel) {
  const combined = { ...classLevel, ...methodLevel };
  if (classLevel[ROUTE_META_KEYS.HEADERS] || methodLevel[ROUTE_META_KEYS.HEADERS]) {
    combined[ROUTE_META_KEYS.HEADERS] = {
      ...(classLevel[ROUTE_META_KEYS.HEADERS] || {}),
      ...(methodLevel[ROUTE_META_KEYS.HEADERS] || {}),
    };
  }

  const classRoleGroups = extractRbacGroups(classLevel, ROUTE_META_KEYS.ROLES, ROUTE_META_KEYS.ROLE_GROUPS);
  const methodRoleGroups = extractRbacGroups(methodLevel, ROUTE_META_KEYS.ROLES, ROUTE_META_KEYS.ROLE_GROUPS);
  const combinedRoleGroups = [...classRoleGroups, ...methodRoleGroups];
  if (combinedRoleGroups.length > 0) {
    combined[ROUTE_META_KEYS.ROLE_GROUPS] = combinedRoleGroups;
    combined[ROUTE_META_KEYS.ROLES] = [...new Set(combinedRoleGroups.flat())];
  }

  const classAnyPermGroups = extractRbacGroups(classLevel, ROUTE_META_KEYS.ANY_PERMISSIONS, ROUTE_META_KEYS.ANY_PERMISSION_GROUPS);
  const methodAnyPermGroups = extractRbacGroups(methodLevel, ROUTE_META_KEYS.ANY_PERMISSIONS, ROUTE_META_KEYS.ANY_PERMISSION_GROUPS);
  const combinedAnyPermGroups = [...classAnyPermGroups, ...methodAnyPermGroups];
  if (combinedAnyPermGroups.length > 0) {
    combined[ROUTE_META_KEYS.ANY_PERMISSION_GROUPS] = combinedAnyPermGroups;
    combined[ROUTE_META_KEYS.ANY_PERMISSIONS] = [...new Set(combinedAnyPermGroups.flat())];
  }

  const normalizePerms = (v) =>
    Array.isArray(v)
      ? v.filter((x) => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
      : (typeof v === 'string' && v.trim().length > 0 ? [v.trim()] : []);
  const classPerms = normalizePerms(classLevel[ROUTE_META_KEYS.PERMISSIONS]);
  const methodPerms = normalizePerms(methodLevel[ROUTE_META_KEYS.PERMISSIONS]);
  if (classPerms.length > 0 || methodPerms.length > 0) {
    combined[ROUTE_META_KEYS.PERMISSIONS] = [...new Set([...classPerms, ...methodPerms])];
  }

  const methodDeclaredRbac =
    methodRoleGroups.length > 0 ||
    methodPerms.length > 0 ||
    methodAnyPermGroups.length > 0;

  if (methodLevel[ROUTE_META_KEYS.PUBLIC] === false) {
    combined[ROUTE_META_KEYS.PUBLIC] = false;
  } else if (methodLevel[ROUTE_META_KEYS.PUBLIC] !== true && methodDeclaredRbac) {
    delete combined[ROUTE_META_KEYS.PUBLIC];
  }
  return combined;
}

/**
 * Normalize version prefix(es): `'1'` -> `['/v1']`, `['1', '2']` -> `['/v1', '/v2']`, undefined -> `['']`.
 * @param {string | string[] | undefined} version
 * @param {string} [versionPrefix]
 * @returns {string[]}
 */
function resolveVersionPrefixes(version, versionPrefix = 'v') {
  if (!version) return [''];
  const list = Array.isArray(version) ? version : [version];
  return list.map((v) => `/${versionPrefix}${String(v).replace(/^v/i, '')}`);
}

/**
 * Central Route Registry compiling both `defineController()` and `@Controller` classes
 * into the Radix/URLPattern Router and exposing `getRouteManifest()` for `@nulweld/devtools`.
 */
export class RouteRegistry {
  /**
   * @param {{
   *   globalPrefix?: string,
   *   versionPrefix?: string,
   *   onDuplicateRoute?: 'overwrite' | 'warn' | 'error',
   *   logger?: { warn?: (msg: string, meta?: any) => void },
   * }} [options]
   */
  constructor(options = {}) {
    this.globalPrefix = options.globalPrefix || '';
    this.versionPrefix = options.versionPrefix || 'v';
    const dupMode = options.onDuplicateRoute ?? 'overwrite';
    if (dupMode !== 'overwrite' && dupMode !== 'warn' && dupMode !== 'error') {
      throw new TypeError(`Invalid onDuplicateRoute "${String(dupMode)}": expected "overwrite", "warn", or "error".`);
    }
    this.onDuplicateRoute = dupMode;
    this.logger = options.logger || null;
    /** @type {(() => any[]) | null} */
    this.getGlobalGuards = null;
    /** @type {number | null} */
    this.defaultPostStatus = null;
    this.router = new Router();
    /** @type {Array<any>} */
    this.routes = [];
  }

  /**
   * Register all controllers from a compiled `ModuleContainer`.
   * @param {import('./module.js').ModuleContainer} container
   */
  registerFromContainer(container) {
    for (const entry of container.controllerEntries) {
      this.registerController(entry.controllerDef, entry.instance, entry.moduleNode, container, entry.setupResult);
    }
  }

  /**
   * Register a single controller (`defineController` descriptor or decorated `@Controller` class).
   * @param {any} controllerDef
   * @param {any} instance
   * @param {any} moduleNode
   * @param {import('./module.js').ModuleContainer} container
   * @param {any} [precomputedSetup]
   */
  registerController(controllerDef, instance, moduleNode, container, precomputedSetup = undefined) {
    if (controllerDef && controllerDef[CONTROLLER_DESCRIPTOR_BRAND]) {
      this._registerFunctionalController(controllerDef, moduleNode, container, precomputedSetup);
      return;
    }
    if (typeof controllerDef === 'function') {
      this._registerDecoratedController(controllerDef, instance, moduleNode);
      return;
    }
    throw new TypeError(`Invalid controller registered in module "${moduleNode?.name}": ${String(controllerDef)}`);
  }

  /**
   * Register routes from a `defineController(prefix, { setup })` descriptor.
   * @param {any} ctrl
   * @param {any} moduleNode
   * @param {import('./module.js').ModuleContainer} container
   * @param {any} [precomputedSetup]
   */
  _registerFunctionalController(ctrl, moduleNode, container, precomputedSetup = undefined) {
    const ctrlStack = [{ token: ctrl, name: ctrl.name || 'Controller', scope: Scope.SINGLETON }];
    const routeMap = precomputedSetup !== undefined
      ? precomputedSetup
      : typeof ctrl.setup === 'function'
        ? runInInjectionContext((t, o) => container.resolveSync(t, moduleNode, o, ctrlStack), () => ctrl.setup())
        : ctrl.routes;

    if (!routeMap || typeof routeMap !== 'object') return;

    for (const [handlerName, routeDef] of Object.entries(routeMap)) {
      if (!routeDef || !routeDef[ROUTE_DESCRIPTOR_BRAND]) continue;

      const version = routeDef.version ?? ctrl.version;
      const versionPrefixes = resolveVersionPrefixes(version, this.versionPrefix);

      const combinedGuards = [...ctrl.guards, ...routeDef.guards];
      const combinedInterceptors = [...ctrl.interceptors, ...routeDef.interceptors];
      const combinedPipes = [...ctrl.pipes, ...routeDef.pipes];
      const combinedFilters = [...routeDef.filters, ...ctrl.filters];
      const combinedTags = [...new Set([...(ctrl.tags || []), ...(routeDef.tags || [])])];
      const classMeta = mergeGuardMetadata(ctrl.guards, ctrl.meta || {});
      const routeMeta = mergeGuardMetadata(routeDef.guards, routeDef.meta || {});
      const combinedMeta = mergeClassAndMethodMeta(classMeta, routeMeta);

      for (const vp of versionPrefixes) {
        const fullPath = joinPaths(this.globalPrefix, vp, ctrl.prefix, routeDef.path);
        const compiledRoute = {
          id: `${routeDef.method}:${fullPath}`,
          moduleName: moduleNode?.name || 'Root',
          moduleNode,
          controllerName: ctrl.name,
          handlerName,
          method: routeDef.method,
          path: routeDef.path,
          fullPath,
          version: version || null,
          summary: routeDef.summary || `${ctrl.name}.${handlerName}`,
          description: routeDef.description || '',
          tags: combinedTags,
          status: routeDef.status ?? combinedMeta[ROUTE_META_KEYS.STATUS] ?? 200,
          hasExplicitStatus: (routeDef.status ?? combinedMeta[ROUTE_META_KEYS.STATUS]) !== undefined,
          headers: {
            ...(combinedMeta[ROUTE_META_KEYS.HEADERS] || {}),
            ...(routeDef.headers || {}),
          },
          guards: combinedGuards,
          interceptors: combinedInterceptors,
          pipes: combinedPipes,
          filters: combinedFilters,
          meta: combinedMeta,
          schemas: {
            params: routeDef.params || null,
            query: routeDef.query || null,
            body: routeDef.body || null,
            headers: routeDef.headersSchema || null,
            response: routeDef.response || null,
          },
          paramBindings: null,
          handler: routeDef.handler,
        };

        this._upsertRoute(compiledRoute);
      }
    }
  }

  /**
   * Insert or replace an existing compiled route with the same `METHOD` and canonical
   * structural path signature (`/users/:id` collides with `/users/:userId`) so
   * `this.routes`, `getRouteManifest()`, `getOpenApiDocument()`, and `this.router` stay deduplicated.
   * Honors `onDuplicateRoute` (`'overwrite' | 'warn' | 'error'`).
   * @param {any} compiledRoute
   */
  _upsertRoute(compiledRoute) {
    const sig = canonicalRouteSignature(compiledRoute.fullPath);
    const existingIdx = this.routes.findIndex(
      (r) => r.method === compiledRoute.method && canonicalRouteSignature(r.fullPath) === sig
    );
    if (existingIdx !== -1) {
      const existing = this.routes[existingIdx];
      if (this.onDuplicateRoute === 'error') {
        throw new Error(
          `Duplicate route registration: ${compiledRoute.method} ${compiledRoute.fullPath} ` +
            `conflicts with existing ${existing.controllerName}.${existing.handlerName} (${existing.fullPath}).`
        );
      }
      if (this.onDuplicateRoute === 'warn' && typeof this.logger?.warn === 'function') {
        this.logger.warn(
          `Duplicate route ${compiledRoute.method} ${compiledRoute.fullPath} overwrote ${existing.controllerName}.${existing.handlerName} (${existing.fullPath}).`
        );
      }
      this.routes[existingIdx] = compiledRoute;
    } else {
      this.routes.push(compiledRoute);
    }
    this.router.add(compiledRoute.method, compiledRoute.fullPath, compiledRoute);
  }

  /**
   * Register routes from a `@Controller(...)` decorated class.
   * Reads `CONTROLLER_META`, `ROUTES_META`, `ROUTE_PARAMS_META`, `ROUTE_META`,
   * `GUARDS_META`, `INTERCEPTORS_META`, `PIPES_META`, `FILTERS_META`.
   * @param {Function} ControllerClass
   * @param {any} instance
   * @param {any} moduleNode
   */
  _registerDecoratedController(ControllerClass, instance, moduleNode) {
    // Walk inheritance chain (base -> derived) for @Controller(...) options so subclass
    // @Controller('/child') never silently strips base @Controller({ guards, meta, ... })
    /** @type {Function[]} */
    const ctorChain = [];
    let curCls = ControllerClass;
    while (curCls && curCls !== Function.prototype && curCls !== Object.prototype) {
      ctorChain.unshift(curCls);
      curCls = Object.getPrototypeOf(curCls);
    }
    const ctrlMeta = getMeta(ControllerClass, CONTROLLER_META) || { prefix: '/' };
    const prefix = ctrlMeta.prefix || '/';
    const controllerName = ctrlMeta.name || ControllerClass.name || 'AnonymousController';
    const routesMeta = getRoutesMetadata(ControllerClass);

    /** @type {any[]} */
    const ctrlOptGuards = [];
    /** @type {any[]} */
    const ctrlOptInterceptors = [];
    /** @type {any[]} */
    const ctrlOptPipes = [];
    /** @type {any[]} */
    const ctrlOptFilters = [];
    /** @type {any} */
    let ctrlOptVersion = undefined;
    /** @type {Map<Function, Record<string, any>>} */
    const classMetaLayers = new Map();
    for (const cls of ctorChain) {
      const ownCtrl = getOwnCtorOrProtoMeta(cls, CONTROLLER_META);
      const ownCtrlGuards = ownCtrl && typeof ownCtrl === 'object' && Array.isArray(ownCtrl.guards)
        ? ownCtrl.guards
        : [];
      const ownCtrlMeta = ownCtrl && typeof ownCtrl === 'object' && ownCtrl.meta && typeof ownCtrl.meta === 'object'
        ? ownCtrl.meta
        : {};
      if (ownCtrl && typeof ownCtrl === 'object') {
        if (ownCtrlGuards.length > 0) ctrlOptGuards.push(...ownCtrlGuards);
        if (Array.isArray(ownCtrl.interceptors)) ctrlOptInterceptors.push(...ownCtrl.interceptors);
        if (Array.isArray(ownCtrl.pipes)) ctrlOptPipes.push(...ownCtrl.pipes);
        if (Array.isArray(ownCtrl.filters)) ctrlOptFilters.push(...ownCtrl.filters);
        if (ownCtrl.version !== undefined) ctrlOptVersion = ownCtrl.version;
      }
      const ownClassGuards = getOwnPipelineItems(cls, GUARDS_META);
      const ownClassCustomMeta = getOwnRouteMeta(cls);
      const ownAllClassGuards = [...ownCtrlGuards, ...ownClassGuards];
      const hasCtrlMeta = Object.keys(ownCtrlMeta).length > 0;
      const hasCustomMeta = Object.keys(ownClassCustomMeta).length > 0;
      if (ownAllClassGuards.length > 0 || hasCtrlMeta || hasCustomMeta) {
        const ownClassMeta = hasCtrlMeta && hasCustomMeta
          ? mergeClassAndMethodMeta(ownCtrlMeta, ownClassCustomMeta)
          : hasCustomMeta
            ? ownClassCustomMeta
            : ownCtrlMeta;
        classMetaLayers.set(cls, mergeGuardMetadata(ownAllClassGuards, ownClassMeta));
      }
    }

    const classGuards = [
      ...ctrlOptGuards,
      ...getPipelineMetadata(ControllerClass, GUARDS_META),
    ];
    const classInterceptors = [
      ...ctrlOptInterceptors,
      ...getPipelineMetadata(ControllerClass, INTERCEPTORS_META),
    ];
    const classPipes = [
      ...ctrlOptPipes,
      ...getPipelineMetadata(ControllerClass, PIPES_META),
    ];
    const classFilters = [
      ...ctrlOptFilters,
      ...getPipelineMetadata(ControllerClass, FILTERS_META),
    ];

    for (const r of routesMeta) {
      const propertyKey = r.propertyKey;
      const paramBindings = getRouteParamsMetadata(ControllerClass, propertyKey);

      const methodGuards = getPipelineMetadata(ControllerClass, GUARDS_META, propertyKey);
      const methodInterceptors = getPipelineMetadata(ControllerClass, INTERCEPTORS_META, propertyKey);
      const methodPipes = getPipelineMetadata(ControllerClass, PIPES_META, propertyKey);
      const methodFilters = getPipelineMetadata(ControllerClass, FILTERS_META, propertyKey);

      const combinedGuards = [...classGuards, ...methodGuards];
      const combinedInterceptors = [...classInterceptors, ...methodInterceptors];
      const combinedPipes = [...classPipes, ...methodPipes];
      const combinedFilters = [...methodFilters, ...classFilters];
      const combinedTags = [...new Set([...(ctrlMeta.tags || []), ...(r.tags || [])])];

      /** @type {Record<string, any>} */
      let combinedMeta = {};
      let hasMethodRestriction = false;
      for (const cls of ctorChain) {
        const clsLayer = classMetaLayers.get(cls);
        if (clsLayer) {
          let effectiveClsLayer = clsLayer;
          if (hasMethodRestriction && clsLayer[ROUTE_META_KEYS.PUBLIC] === true) {
            effectiveClsLayer = { ...clsLayer };
            delete effectiveClsLayer[ROUTE_META_KEYS.PUBLIC];
          }
          combinedMeta = mergeClassAndMethodMeta(combinedMeta, effectiveClsLayer);
        }
        const ownMethodGuards = getOwnPipelineItems(cls, GUARDS_META, propertyKey);
        const ownMethodCustomMeta = getOwnRouteMeta(cls, propertyKey);
        if (ownMethodGuards.length > 0 || Object.keys(ownMethodCustomMeta).length > 0) {
          const methodLayer = mergeGuardMetadata(ownMethodGuards, ownMethodCustomMeta);
          const methodRestricts =
            methodLayer[ROUTE_META_KEYS.PUBLIC] === false ||
            layerDeclaresRbac(methodLayer);
          if (methodLayer[ROUTE_META_KEYS.PUBLIC] === true && !methodRestricts) {
            hasMethodRestriction = false;
          } else if (methodRestricts) {
            hasMethodRestriction = true;
          }
          combinedMeta = mergeClassAndMethodMeta(combinedMeta, methodLayer);
        }
      }

      const version = r.version ?? combinedMeta[ROUTE_META_KEYS.VERSION] ?? ctrlOptVersion ?? ctrlMeta.version;
      const versionPrefixes = resolveVersionPrefixes(version, this.versionPrefix);

      const methodFn = instance?.[propertyKey];
      if (typeof methodFn !== 'function') {
        throw new Error(
          `Route handler "${String(propertyKey)}" is not a function on controller "${controllerName}".`
        );
      }

      for (const vp of versionPrefixes) {
        const fullPath = joinPaths(this.globalPrefix, vp, prefix, r.path || '/');
        const compiledRoute = {
          id: `${String(r.method).toUpperCase()}:${fullPath}`,
          moduleName: moduleNode?.name || 'Root',
          moduleNode,
          controllerName,
          handlerName: String(propertyKey),
          method: String(r.method).toUpperCase(),
          path: r.path || '/',
          fullPath,
          version: version || null,
          summary: r.summary || `${controllerName}.${String(propertyKey)}`,
          description: r.description || '',
          tags: combinedTags,
          status: r.status ?? combinedMeta[ROUTE_META_KEYS.STATUS] ?? 200,
          hasExplicitStatus: (r.status ?? combinedMeta[ROUTE_META_KEYS.STATUS]) !== undefined,
          headers: {
            ...(combinedMeta[ROUTE_META_KEYS.HEADERS] || {}),
            ...(r.headers || {}),
          },
          guards: combinedGuards,
          interceptors: combinedInterceptors,
          pipes: combinedPipes,
          filters: combinedFilters,
          meta: combinedMeta,
          schemas: {
            params: r.paramsSchema || r.params || null,
            query: r.querySchema || r.query || null,
            body: r.bodySchema || r.body || null,
            headers: r.headersSchema || null,
            response: r.responseSchema || r.response || null,
          },
          paramBindings: paramBindings.length > 0 ? paramBindings : null,
          handler: (ctx, resolvedArgs) => {
            if (Array.isArray(resolvedArgs)) {
              return methodFn.apply(instance, resolvedArgs);
            }
            return methodFn.call(instance, ctx);
          },
        };

        this._upsertRoute(compiledRoute);
      }
    }
  }

  /**
   * Add a standalone route directly (used by built-in modules like HealthModule or Static/SSR).
   * @param {any} routeDef
   */
  addRawRoute(routeDef) {
    const fullPath = joinPaths(routeDef.fullPath || routeDef.path);
    const compiled = {
      id: `${routeDef.method.toUpperCase()}:${fullPath}`,
      moduleName: routeDef.moduleName || 'ResolveCoreModule',
      moduleNode: routeDef.moduleNode || null,
      controllerName: routeDef.controllerName || 'InternalController',
      handlerName: routeDef.handlerName || 'handle',
      method: routeDef.method.toUpperCase(),
      path: routeDef.path || fullPath,
      fullPath,
      version: routeDef.version || null,
      summary: routeDef.summary || '',
      description: routeDef.description || '',
      tags: routeDef.tags || [],
      status: routeDef.status ?? 200,
      hasExplicitStatus: routeDef.status !== undefined && routeDef.status !== null,
      headers: routeDef.headers || {},
      guards: routeDef.guards || [],
      interceptors: routeDef.interceptors || [],
      pipes: routeDef.pipes || [],
      filters: routeDef.filters || [],
      meta: routeDef.meta || {},
      schemas: routeDef.schemas || { params: null, query: null, body: null, headers: null, response: null },
      paramBindings: null,
      handler: routeDef.handler,
    };
    this._upsertRoute(compiled);
  }

  /**
   * OpenAPI 3.1 document generated from route metadata and `@nulweld/schema` schemas.
   * @param {Parameters<typeof generateOpenApiDocument>[1]} [options]
   */
  getOpenApiDocument(options) {
    return generateOpenApiDocument(this.routes, {
      globalGuards: typeof this.getGlobalGuards === 'function' ? this.getGlobalGuards() : undefined,
      defaultPostStatus: this.defaultPostStatus ?? undefined,
      ...(options || {}),
    });
  }

  /**
   * Return a JSON-serializable manifest of every registered route for `@nulweld/devtools`.
   */
  getRouteManifest() {
    return this.routes.map((r) => ({
      id: r.id,
      module: r.moduleName,
      controller: r.controllerName,
      handler: r.handlerName,
      method: r.method,
      path: r.path,
      fullPath: r.fullPath,
      version: r.version,
      summary: r.summary,
      description: r.description,
      tags: r.tags,
      status: r.status,
      isPublic: Boolean(r.meta[ROUTE_META_KEYS.PUBLIC]),
      roles: r.meta[ROUTE_META_KEYS.ROLES] || [],
      permissions: r.meta[ROUTE_META_KEYS.PERMISSIONS] || [],
      anyPermissions: r.meta[ROUTE_META_KEYS.ANY_PERMISSIONS] || [],
      meta: r.meta,
      guards: r.guards.map(componentName),
      interceptors: r.interceptors.map(componentName),
      pipes: r.pipes.map(componentName),
      filters: r.filters.map(componentName),
      schemas: {
        params: describeAttachedSchema(r.schemas.params || findBindingSchema(r.paramBindings, 'param')),
        query: describeAttachedSchema(r.schemas.query || findBindingSchema(r.paramBindings, 'query')),
        body: describeAttachedSchema(r.schemas.body || findBindingSchema(r.paramBindings, 'body')),
        headers: describeAttachedSchema(r.schemas.headers || findBindingSchema(r.paramBindings, 'headers')),
        response: describeAttachedSchema(r.schemas.response),
      },
    }));
  }
}
