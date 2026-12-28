// @ts-check
/**
 * OpenAPI 3.1 document export generated from controller/route metadata (`RouteRegistry`)
 * and `@nulweld/schema` (`toJsonSchema()`, JSON Schema 2020-12 as used by OpenAPI 3.1).
 * Opt-in: `OpenApiModule.forRoot({ path: '/openapi.json', info })` or `app.getOpenApiDocument()`.
 * Zero external dependencies.
 */

import { defineModule } from './module.js';
import { defineController, route as routeBuilder } from './controller.js';
import { isDtoClass, resolveDtoSchema } from './pipeline.js';
import { ROUTE_META_KEYS } from './metadata.js';

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Convert any attached schema (`@nulweld/schema`, DTO class, `{ schema }` pipe) to a JSON Schema object, or null.
 * @param {any} schema
 * @returns {Record<string, any> | null}
 */
function toJsonSchema(schema) {
  if (!schema) return null;
  try {
    let target = schema;
    if (isDtoClass(target)) target = resolveDtoSchema(target);
    if (target && typeof target.toJsonSchema === 'function') {
      const js = target.toJsonSchema();
      if (js && typeof js === 'object') {
        const { $schema: _omit, ...rest } = js;
        return rest;
      }
    }
  } catch {
    // fall through: schema not representable
  }
  return null;
}

/**
 * First whole-target schema bound via `@Body(Dto)` / `@Query(Dto)` / `@Param(Dto)` style param bindings.
 * @param {any[] | null | undefined} bindings
 * @param {string} type
 */
function bindingSchema(bindings, type) {
  if (!Array.isArray(bindings)) return null;
  for (const b of bindings) {
    if (!b || b.type !== type || b.data) continue;
    for (const pipe of b.pipes || []) {
      if (!pipe) continue;
      if (isDtoClass(pipe) || typeof pipe.toJsonSchema === 'function') return pipe;
      if (typeof pipe === 'object' && pipe.schema) return pipe.schema;
    }
  }
  return null;
}

/**
 * `/orders/:id/*rest` => `/orders/{id}/{rest}`; returns path param names in order.
 * @param {string} fullPath
 */
function toOpenApiPath(fullPath) {
  /** @type {string[]} */
  const names = [];
  const path = fullPath
    .replace(/:([A-Za-z_][A-Za-z0-9_]*)(\([^)]*\))?\??/g, (_m, n) => {
      names.push(n);
      return `{${n}}`;
    })
    .replace(/\*([A-Za-z_][A-Za-z0-9_]*)?/g, (_m, n) => {
      const name = n || 'wildcard';
      names.push(name);
      return `{${name}}`;
    });
  return { path: path || '/', names };
}

/**
 * @param {Record<string, any> | null} objSchema
 * @param {'query' | 'header' | 'path'} where
 * @param {Set<string>} [only]
 */
function objectToParameters(objSchema, where, only) {
  if (!objSchema || objSchema.type !== 'object' || !objSchema.properties) return [];
  const required = new Set(objSchema.required || []);
  return Object.entries(objSchema.properties)
    .filter(([name]) => !only || only.has(name))
    .map(([name, schema]) => ({
      name,
      in: where,
      required: where === 'path' ? true : required.has(name),
      schema,
    }));
}

/**
 * Build an OpenAPI 3.1 document from compiled routes.
 * @param {any[]} routes `RouteRegistry.routes`
 * @param {{
 *   info?: { title?: string, version?: string, description?: string },
 *   servers?: Array<{ url: string, description?: string }>,
 *   exclude?: (route: any) => boolean,
 *   excludePaths?: string[],
 * }} [options]
 */
export function generateOpenApiDocument(routes, options = {}) {
  /** @type {Record<string, any>} */
  const paths = {};
  const tagSet = new Set();
  let usesBearer = false;
  const usedIds = new Set();
  const excluded = new Set(options.excludePaths || []);

  for (const r of routes || []) {
    if (!r || r.method === 'HEAD' || r.method === 'OPTIONS') continue;
    if (r.meta?.openapi === false || excluded.has(r.fullPath) || options.exclude?.(r)) continue;
    const { path, names } = toOpenApiPath(r.fullPath);
    const method = String(r.method).toLowerCase();
    const bindings = r.paramBindings;

    const paramsJs = toJsonSchema(r.schemas?.params || bindingSchema(bindings, 'param'));
    const queryJs = toJsonSchema(r.schemas?.query || bindingSchema(bindings, 'query'));
    const headersJs = toJsonSchema(r.schemas?.headers || bindingSchema(bindings, 'headers'));
    const bodyJs = toJsonSchema(r.schemas?.body || bindingSchema(bindings, 'body'));
    const responseJs = toJsonSchema(r.schemas?.response);

    const pathParams = names.map((n) => ({
      name: n,
      in: 'path',
      required: true,
      schema: paramsJs?.properties?.[n] || { type: 'string' },
    }));
    const parameters = [
      ...pathParams,
      ...objectToParameters(queryJs, 'query'),
      ...objectToParameters(headersJs, 'header'),
    ];

    let opId = `${r.controllerName || 'route'}_${r.handlerName || method}`.replace(/[^A-Za-z0-9_]/g, '_');
    for (let i = 2; usedIds.has(opId); i++) opId = `${opId.replace(/_\d+$/, '')}_${i}`;
    usedIds.add(opId);

    const status = String(r.status ?? 200);
    /** @type {Record<string, any>} */
    const op = {
      operationId: opId,
      ...(r.summary ? { summary: r.summary } : {}),
      ...(r.description ? { description: r.description } : {}),
      ...(r.tags?.length ? { tags: [...r.tags] } : {}),
      ...(parameters.length ? { parameters } : {}),
      responses: {
        [status]:
          status === '204'
            ? { description: 'No Content' }
            : {
                description: 'Successful response',
                ...(responseJs ? { content: { 'application/json': { schema: responseJs } } } : {}),
              },
        default: {
          description: 'Error (RFC 9457 problem details)',
          content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } } },
        },
      },
    };
    if (bodyJs && BODY_METHODS.has(r.method)) {
      op.requestBody = { required: true, content: { 'application/json': { schema: bodyJs } } };
    }
    const isPublic = Boolean(r.meta?.[ROUTE_META_KEYS.PUBLIC]);
    const protectedByRbac =
      (r.meta?.[ROUTE_META_KEYS.ROLES] || []).length > 0 ||
      (r.meta?.[ROUTE_META_KEYS.PERMISSIONS] || []).length > 0 ||
      (r.meta?.[ROUTE_META_KEYS.ANY_PERMISSIONS] || []).length > 0;
    const hasAuthGuard = (r.guards || []).some(
      (g) => (g?.name || g?.constructor?.name || '') === 'AuthGuard'
    );
    if (!isPublic && (protectedByRbac || hasAuthGuard)) {
      op.security = [{ bearerAuth: [] }];
      usesBearer = true;
    }
    for (const t of r.tags || []) tagSet.add(t);
    (paths[path] ||= {})[method] = op;
  }

  /** @type {Record<string, any>} */
  const doc = {
    openapi: '3.1.0',
    info: {
      title: options.info?.title || 'Nulweld API',
      version: options.info?.version || '0.0.0',
      ...(options.info?.description ? { description: options.info.description } : {}),
    },
    ...(options.servers?.length ? { servers: options.servers } : {}),
    ...(tagSet.size ? { tags: [...tagSet].sort().map((name) => ({ name })) } : {}),
    paths,
    components: {
      schemas: {
        ProblemDetails: {
          type: 'object',
          properties: {
            type: { type: 'string' },
            title: { type: 'string' },
            status: { type: 'integer' },
            detail: { type: 'string' },
            instance: { type: 'string' },
            requestId: { type: 'string' },
          },
        },
      },
      ...(usesBearer ? { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } } : {}),
    },
  };
  return doc;
}

/**
 * Opt-in OpenAPI 3.1 JSON endpoint (`GET /openapi.json` by default). Not mounted unless you import it.
 * In production, pass `guards` or `enabled: false`.
 */
export const OpenApiModule = {
  /**
   * @param {{
   *   path?: string,
   *   info?: { title?: string, version?: string, description?: string },
   *   servers?: Array<{ url: string, description?: string }>,
   *   exclude?: (route: any) => boolean,
   *   guards?: any[],
   *   public?: boolean,
   *   enabled?: boolean,
   * }} [options]
   */
  forRoot(options = {}) {
    const path = options.path || '/openapi.json';
    const guards = Array.isArray(options.guards) ? [...options.guards] : [];
    const isPublic = typeof options.public === 'boolean' ? options.public : guards.length === 0;
    const controllers = options.enabled === false ? [] : [
      defineController('/', {
        name: 'OpenApiController',
        guards,
        setup() {
          return {
            document: routeBuilder.get(path, {
              summary: 'OpenAPI 3.1 document',
              public: isPublic,
              meta: { openapi: false },
              headers: { 'cache-control': 'no-store' },
              handler: (ctx) =>
                generateOpenApiDocument(ctx.routeRegistry?.routes || [], {
                  info: options.info,
                  servers: options.servers,
                  exclude: options.exclude,
                  excludePaths: [path],
                }),
            }),
          };
        },
      }),
    ];
    return {
      module: defineModule({ name: 'OpenApiModule' }),
      controllers,
    };
  },
};
