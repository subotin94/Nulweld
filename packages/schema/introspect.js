// @ts-check
/**
 * Schema introspection helpers for `describeSchema()` and `toJsonSchema()`.
 * Produces JSON-serializable descriptors for `@nulweld/devtools` / `@nulweld/admin`
 * and JSON Schema 2020-12 / OpenAPI 3.1 compatible schema objects.
 */

import { defineSafeProperty, isForbiddenKey, toSerializableValue } from './compat.js';

/**
 * Attaches common metadata (`description`, `example`, `meta`) to a schema descriptor.
 * @param {Record<string, unknown>} desc
 * @param {{ description?: string, example?: unknown, hasExample?: boolean, meta?: Record<string, unknown> }} meta
 * @returns {Record<string, unknown>}
 */
export function applyDescriptorMeta(desc, meta) {
  if (!meta) return desc;
  if (meta.description !== undefined) {
    desc.description = meta.description;
  }
  if (meta.hasExample) {
    const serialized = toSerializableValue(meta.example);
    if (serialized !== undefined) {
      desc.example = serialized;
    }
  }
  if (meta.meta && Object.keys(meta.meta).length > 0) {
    const serializedMeta = toSerializableValue(meta.meta);
    if (serializedMeta && typeof serializedMeta === 'object') {
      const existing =
        desc.meta && typeof desc.meta === 'object'
          ? /** @type {Record<string, unknown>} */ (desc.meta)
          : {};
      /** @type {Record<string, unknown>} */
      const merged = {};
      for (const k of Object.keys(existing)) {
        if (!isForbiddenKey(k)) defineSafeProperty(merged, k, existing[k]);
      }
      const next = /** @type {Record<string, unknown>} */ (serializedMeta);
      for (const k of Object.keys(next)) {
        if (!isForbiddenKey(k)) defineSafeProperty(merged, k, next[k]);
      }
      desc.meta = merged;
    }
  }
  return desc;
}

/**
 * Attaches common JSON Schema 2020-12 / OpenAPI 3.1 annotations (`description`, `examples`).
 * @param {Record<string, unknown>} jsonSchema
 * @param {{ description?: string, example?: unknown, hasExample?: boolean, meta?: Record<string, unknown> }} meta
 * @returns {Record<string, unknown>}
 */
export function applyJsonSchemaMeta(jsonSchema, meta) {
  if (!meta) return jsonSchema;
  if (meta.description !== undefined) {
    jsonSchema.description = meta.description;
  }
  if (meta.hasExample) {
    const serialized = toSerializableValue(meta.example);
    if (serialized !== undefined) {
      jsonSchema.examples = [serialized];
    }
  }
  return jsonSchema;
}

/**
 * Applies nullable representation to a JSON Schema 2020-12 / OpenAPI 3.1 object.
 * @param {Record<string, unknown>} jsonSchema
 * @returns {Record<string, unknown>}
 */
export function makeJsonSchemaNullable(jsonSchema) {
  if (typeof jsonSchema.type === 'string') {
    if (jsonSchema.type === 'null') return jsonSchema;
    const clone = Object.assign({}, jsonSchema);
    clone.type = [jsonSchema.type, 'null'];
    if (Array.isArray(clone.enum) && !clone.enum.includes(null)) {
      clone.enum = [...clone.enum, null];
    }
    return clone;
  }
  if (Array.isArray(jsonSchema.type)) {
    if (jsonSchema.type.includes('null')) return jsonSchema;
    const clone = Object.assign({}, jsonSchema);
    clone.type = [...jsonSchema.type, 'null'];
    if (Array.isArray(clone.enum) && !clone.enum.includes(null)) {
      clone.enum = [...clone.enum, null];
    }
    return clone;
  }
  if (Array.isArray(jsonSchema.anyOf)) {
    const hasNull = jsonSchema.anyOf.some(
      (branch) => branch && typeof branch === 'object' && branch.type === 'null',
    );
    if (hasNull) return jsonSchema;
    const clone = Object.assign({}, jsonSchema);
    clone.anyOf = [...jsonSchema.anyOf, { type: 'null' }];
    return clone;
  }
  return {
    anyOf: [jsonSchema, { type: 'null' }],
  };
}
