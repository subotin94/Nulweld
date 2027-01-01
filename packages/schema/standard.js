// @ts-check
/**
 * Standard Schema v1 (`~standard`) interoperability layer.
 * Enables seamless validation across `@nulweld/schema`, Zod, Valibot, ArkType,
 * and any Standard Schema v1 compliant validator.
 */

import { createIssue, SchemaValidationError } from './errors.js';

export const STANDARD_SCHEMA_VENDOR = '@nulweld/schema';

/**
 * Normalizes a Standard Schema v1 path array (which may contain plain keys or `{ key }` objects)
 * into `@nulweld/schema` `PathSegment[]`.
 * @param {readonly unknown[] | undefined} rawPath
 * @returns {(string | number)[]}
 */
function normalizeStandardPath(rawPath) {
  if (!Array.isArray(rawPath)) return [];
  /** @type {(string | number)[]} */
  const out = [];
  for (const seg of rawPath) {
    const key =
      seg !== null && typeof seg === 'object' && 'key' in seg
        ? /** @type {{ key: PropertyKey }} */ (seg).key
        : seg;
    if (typeof key === 'number') {
      out.push(key);
    } else if (typeof key === 'string') {
      out.push(key);
    } else if (typeof key === 'symbol') {
      out.push(String(key));
    } else if (key !== undefined && key !== null) {
      out.push(String(key));
    }
  }
  return out;
}

/**
 * Converts a Standard Schema v1 result into a `@nulweld/schema` `SafeParseResult`.
 * @template T
 * @param {{ value?: T, issues?: readonly { message: string, path?: readonly unknown[], code?: string }[] }} raw
 * @returns {{ ok: true, data: T } | { ok: false, issues: readonly import('./errors.js').SchemaIssue[] }}
 */
function normalizeStandardResult(raw) {
  if (!raw || typeof raw !== 'object') {
    const issues = [createIssue([], 'custom', 'Invalid Standard Schema validation result')];
    return makeFailureResult(issues);
  }
  if (raw.issues !== undefined) {
    if (!Array.isArray(raw.issues)) {
      const issues = [createIssue([], 'custom', 'Invalid Standard Schema validation result')];
      return makeFailureResult(issues);
    }
    const issues =
      raw.issues.length > 0
        ? raw.issues.map((issue) => {
            const obj = issue && typeof issue === 'object' ? issue : null;
            return createIssue(
              obj ? normalizeStandardPath(obj.path) : [],
              obj && typeof obj.code === 'string' ? obj.code : 'custom',
              obj && typeof obj.message === 'string' ? obj.message : 'Invalid input',
            );
          })
        : [createIssue([], 'custom', 'Validation failed')];
    return makeFailureResult(issues);
  }
  if (!('value' in raw)) {
    const issues = [createIssue([], 'custom', 'Invalid Standard Schema validation result')];
    return makeFailureResult(issues);
  }
  return { ok: true, data: /** @type {T} */ (raw.value) };
}

/**
 * Builds a failure result object matching `{ ok: false, issues }` with a lazy non-enumerable `.error` getter.
 * @param {readonly import('./errors.js').SchemaIssue[]} issues
 * @returns {{ ok: false, issues: readonly import('./errors.js').SchemaIssue[] }}
 */
export function makeFailureResult(issues) {
  const result = { ok: /** @type {const} */ (false), issues };
  Object.defineProperty(result, 'error', {
    get() {
      return new SchemaValidationError(issues);
    },
    enumerable: false,
    configurable: true,
  });
  return result;
}

/**
 * Creates the `'~standard'` property object for a `@nulweld/schema` schema instance.
 * @template Output
 * @param {{ safeParse: (input: unknown) => { ok: true, data: Output } | { ok: false, issues: readonly import('./errors.js').SchemaIssue[] } }} schema
 */
export function createStandardProps(schema) {
  return {
    version: /** @type {const} */ (1),
    vendor: STANDARD_SCHEMA_VENDOR,
    /**
     * @param {unknown} value
     * @returns {{ value: Output } | { issues: readonly { message: string, path: readonly (string | number)[], code: string }[] }}
     */
    validate(value) {
      const res = schema.safeParse(value);
      if (res.ok) {
        return { value: res.data };
      }
      return {
        issues: res.issues.map((issue) => ({
          message: issue.message,
          path: issue.path,
          code: issue.code,
        })),
      };
    },
  };
}

/**
 * Type guard checking whether a value implements the Standard Schema v1 protocol (`~standard`).
 * @param {unknown} value
 * @returns {value is { '~standard': { version: 1, vendor: string, validate: (value: unknown) => any } }}
 */
export function isStandardSchema(value) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    return false;
  }
  const std = /** @type {Record<string, unknown>} */ (value)['~standard'];
  return (
    typeof std === 'object' &&
    std !== null &&
    /** @type {Record<string, unknown>} */ (std).version === 1 &&
    typeof /** @type {Record<string, unknown>} */ (std).validate === 'function'
  );
}

/**
 * Validates `input` against any Standard Schema v1 compatible validator (including `@nulweld/schema`,
 * Zod, Valibot, ArkType, etc.). Returns synchronously when the validator is synchronous, or a Promise
 * when the validator returns a Promise/thenable.
 * @template [Output=unknown]
 * @param {{ '~standard': { version: 1, vendor: string, validate: (value: unknown) => any } }} schema
 * @param {unknown} input
 * @returns {{ ok: true, data: Output } | { ok: false, issues: readonly import('./errors.js').SchemaIssue[] } | Promise<{ ok: true, data: Output } | { ok: false, issues: readonly import('./errors.js').SchemaIssue[] }>}
 */
export function validateStandardSchema(schema, input) {
  if (!isStandardSchema(schema)) {
    throw new TypeError('Expected a Standard Schema v1 compatible schema');
  }
  const raw = schema['~standard'].validate(input);
  if (raw !== null && (typeof raw === 'object' || typeof raw === 'function') && typeof raw.then === 'function') {
    return Promise.resolve(raw).then((resolved) => normalizeStandardResult(resolved));
  }
  return normalizeStandardResult(raw);
}
