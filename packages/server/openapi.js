// @ts-check
/**
 * OpenAPI 3.1 document export generated from controller/route metadata (`RouteRegistry`)
 * and `@nulweld/schema` (`toJsonSchema()`, JSON Schema 2020-12 as used by OpenAPI 3.1).
 * Opt-in: `OpenApiModule.forRoot({ path: '/openapi.json', info })` or `app.getOpenApiDocument()`.
 * Zero external dependencies.
 */

import { defineModule } from './module.js';
import { defineController, route as routeBuilder } from './controller.js';
import {
  DefaultValuePipe,
  ParseBoolPipe,
  ParseFloatPipe,
  ParseIntPipe,
  UuidPipe,
  isDtoClass,
  resolveDtoSchema,
} from './pipeline.js';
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
 * Infer a JSON Schema descriptor and optionality from individual param binding pipes
 * (e.g. `@Query('page', new DefaultValuePipe(1), ParseIntPipe)`, `@Param('id', UuidPipe)`).
 * @param {any[] | undefined} pipes
 * @returns {{ schema: Record<string, any>, hasDefault: boolean }}
 */
function inferPipeParameterSchema(pipes) {
  /** @type {Record<string, any>} */
  let schema = { type: 'string' };
  let hasDefault = false;
  let defaultVal;
  let hasDefaultVal = false;

  for (const pipe of pipes || []) {
    if (!pipe) continue;
    if (pipe instanceof DefaultValuePipe) {
      hasDefault = true;
      defaultVal = pipe.defaultValue;
      hasDefaultVal = true;
      continue;
    }
    if (pipe === ParseIntPipe || pipe instanceof ParseIntPipe) {
      schema = { type: 'integer' };
      continue;
    }
    if (pipe === ParseFloatPipe || pipe instanceof ParseFloatPipe) {
      schema = { type: 'number' };
      continue;
    }
    if (pipe === ParseBoolPipe || pipe instanceof ParseBoolPipe) {
      schema = { type: 'boolean' };
      continue;
    }
    if (pipe === UuidPipe || pipe instanceof UuidPipe) {
      schema = { type: 'string', format: 'uuid' };
      continue;
    }
    const candidate = typeof pipe === 'object' && pipe.schema ? pipe.schema : pipe;
    const js = toJsonSchema(candidate);
    if (js) {
      schema = js;
    }
  }

  if (hasDefaultVal && defaultVal !== undefined) {
    schema = { ...schema, default: defaultVal };
  }
  return { schema, hasDefault };
}

/**
 * Extract individual named `@Param('id', ...)`, `@Query('q', ...)`, and `@Headers('x-key', ...)`
 * parameter bindings so decorated controller endpoints emit complete OpenAPI parameters (`nestjs/swagger#30`).
 * @param {any[] | null | undefined} bindings
 * @param {'param' | 'query' | 'headers'} type
 * @returns {Map<string, { name: string, in: 'path' | 'query' | 'header', required: boolean, schema: Record<string, any> }>}
 */
function extractNamedBindingParameters(bindings, type) {
  /** @type {Map<string, { name: string, in: 'path' | 'query' | 'header', required: boolean, schema: Record<string, any> }>} */
  const map = new Map();
  if (!Array.isArray(bindings)) return map;
  const where = type === 'param' ? 'path' : type === 'headers' ? 'header' : 'query';
  for (const b of bindings) {
    if (!b || b.type !== type || !b.data) continue;
    const name = String(b.data);
    if (!name || map.has(name)) continue;
    const { schema, hasDefault } = inferPipeParameterSchema(b.pipes);
    map.set(name, {
      name,
      in: where,
      required: where === 'path' ? true : !hasDefault && Boolean(b.pipes?.some((p) => p && !(p instanceof DefaultValuePipe))),
      schema,
    });
  }
  return map;
}

/**
 * `/orders/:id((?:[0-9]+|abc))/*rest` => `/orders/{id}/{rest}`; returns path param names in order.
 * Handles nested parentheses inside regex constraints cleanly.
 * @param {string} fullPath
 */
function toOpenApiPath(fullPath) {
  /** @type {string[]} */
  const names = [];
  let out = '';
  let i = 0;
  const len = fullPath.length;
  while (i < len) {
    const ch = fullPath[i];
    if (ch === ':') {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(fullPath.slice(i + 1));
      if (m) {
        const name = m[0];
        names.push(name);
        out += `{${name}}`;
        i += 1 + name.length;
        // Skip optional balanced parenthesized regex constraint `(...)`
        if (i < len && fullPath[i] === '(') {
          let depth = 0;
          let escaped = false;
          while (i < len) {
            const c = fullPath[i++];
            if (escaped) {
              escaped = false;
              continue;
            }
            if (c === '\\') {
              escaped = true;
              continue;
            }
            if (c === '(') depth++;
            else if (c === ')') {
              depth--;
              if (depth === 0) break;
            }
          }
        }
        // Skip optional `?` / `+` / `*` quantifier immediately following param
        if (i < len && (fullPath[i] === '?' || fullPath[i] === '+' || fullPath[i] === '*')) {
          i++;
        }
        continue;
      }
    } else if (ch === '*') {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(fullPath.slice(i + 1));
      const name = m ? m[0] : 'wildcard';
      names.push(name);
      out += `{${name}}`;
      i += 1 + (m ? m[0].length : 0);
      continue;
    }
    out += ch;
    i++;
  }
  return { path: out || '/', names };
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
 *   globalGuards?: any[],
 *   defaultPostStatus?: number,
 * }} [options]
 */
export function generateOpenApiDocument(routes, options = {}) {
  /** @type {Record<string, any>} */
  const paths = {};
  const tagSet = new Set();
  let usesBearer = false;
  const usedIds = new Set();
  const excluded = new Set(options.excludePaths || []);
  const globalGuards = Array.isArray(options.globalGuards) ? options.globalGuards : [];
  const hasGlobalAuthGuard = globalGuards.some(
    (g) => (g?.name || g?.constructor?.name || '') === 'AuthGuard'
  );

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

    const namedParamBindings = extractNamedBindingParameters(bindings, 'param');
    const namedQueryBindings = extractNamedBindingParameters(bindings, 'query');
    const namedHeaderBindings = extractNamedBindingParameters(bindings, 'headers');

    const pathParams = names.map((n) => ({
      name: n,
      in: 'path',
      required: true,
      schema: paramsJs?.properties?.[n] || namedParamBindings.get(n)?.schema || { type: 'string' },
    }));

    const queryParams = objectToParameters(queryJs, 'query');
    const queryParamNames = new Set(queryParams.map((p) => p.name));
    for (const [name, paramDef] of namedQueryBindings.entries()) {
      if (!queryParamNames.has(name)) {
        queryParams.push(paramDef);
        queryParamNames.add(name);
      }
    }

    const headerParams = objectToParameters(headersJs, 'header');
    const headerParamNames = new Set(headerParams.map((p) => p.name.toLowerCase()));
    for (const [name, paramDef] of namedHeaderBindings.entries()) {
      if (!headerParamNames.has(name.toLowerCase())) {
        headerParams.push(paramDef);
        headerParamNames.add(name.toLowerCase());
      }
    }

    const parameters = [...pathParams, ...queryParams, ...headerParams];

    const baseOpId = `${r.controllerName || 'route'}_${r.handlerName || method}`.replace(/[^A-Za-z0-9_]/g, '_');
    let opId = baseOpId;
    for (let i = 2; usedIds.has(opId); i++) opId = `${baseOpId}_${i}`;
    usedIds.add(opId);

    const resolvedStatus =
      r.method === 'POST' && !r.hasExplicitStatus && typeof options.defaultPostStatus === 'number'
        ? options.defaultPostStatus
        : (r.status ?? 200);
    const status = String(resolvedStatus);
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
    const hasAuthGuard =
      hasGlobalAuthGuard ||
      (r.guards || []).some((g) => (g?.name || g?.constructor?.name || '') === 'AuthGuard');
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
                ctx.routeRegistry
                  ? ctx.routeRegistry.getOpenApiDocument({
                      info: options.info,
                      servers: options.servers,
                      exclude: options.exclude,
                      excludePaths: [path],
                    })
                  : generateOpenApiDocument([], {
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
