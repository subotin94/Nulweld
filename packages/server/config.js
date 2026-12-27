// @ts-check
/**
 * `ConfigModule` & `ConfigService` — loads environment variables via Node 24's
 * `process.loadEnvFile()` (with safe fallback) and validates/coerces at boot
 * against a `@nulweld/schema` or Standard Schema v1 schema.
 * Zero external dependencies.
 */

import path from 'node:path';
import { loadEnvFileSafe } from './compat.js';
import { createToken } from './di.js';
import { defineModule } from './module.js';
import { isDtoClass, resolveDtoSchema } from './pipeline.js';

export const CONFIG_OPTIONS = createToken('CONFIG_OPTIONS');
const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');

/**
 * Typed configuration service populated and validated during module bootstrap.
 * Stores values behind a private field and redacts `toJSON()` / `util.inspect()` output
 * so secret config values never leak into structured logs or serialized diagnostics.
 * @template {Record<string, any>} [T=Record<string, any>]
 */
export class ConfigService {
  /** @type {Readonly<T>} */
  #values;

  /**
   * @param {T} values
   */
  constructor(values) {
    this.#values = Object.freeze({ ...values });
  }

  /**
   * Read a validated configuration value by key.
   * @template {keyof T} K
   * @param {K} key
   * @param {T[K]} [defaultValue]
   * @returns {T[K]}
   */
  get(key, defaultValue) {
    if (Object.prototype.hasOwnProperty.call(this.#values, key) && this.#values[key] !== undefined) {
      return this.#values[key];
    }
    return /** @type {any} */ (defaultValue);
  }

  /**
   * Read a required configuration value; throws if undefined/null.
   * @template {keyof T} K
   * @param {K} key
   * @returns {NonNullable<T[K]>}
   */
  getOrThrow(key) {
    const val = this.get(key);
    if (val === undefined || val === null) {
      throw new Error(`Missing required configuration key: "${String(key)}"`);
    }
    return /** @type {any} */ (val);
  }

  /**
   * Return a frozen snapshot of all validated configuration values.
   * @returns {Readonly<T>}
   */
  getAll() {
    return this.#values;
  }

  /**
   * Check whether a configuration key is defined.
   * @param {string} key
   * @returns {boolean}
   */
  has(key) {
    return Object.prototype.hasOwnProperty.call(this.#values, key) && this.#values[key] !== undefined;
  }

  /**
   * Redacted JSON representation listing configured key names only (never values).
   */
  toJSON() {
    return {
      keys: Object.keys(this.#values),
    };
  }

  /**
   * Redacted `util.inspect()` representation listing configured key names only (never values).
   */
  [INSPECT_CUSTOM]() {
    return `ConfigService { keys: [${Object.keys(this.#values).map((k) => JSON.stringify(k)).join(', ')}] }`;
  }
}

/**
 * Validate raw environment data against a `@nulweld/schema`, decorated DTO class,
 * or Standard Schema v1 schema. Throws a clear boot-time diagnostic listing every failing key.
 * @param {any} schema
 * @param {Record<string, any>} rawEnv
 * @returns {Promise<Record<string, any>>}
 */
async function validateConfigSchema(schema, rawEnv) {
  if (schema === undefined || schema === null) return { ...rawEnv };

  if (isDtoClass(schema)) {
    const compiled = resolveDtoSchema(schema);
    if (compiled) {
      schema = compiled;
    }
  }

  if (typeof schema.safeParse === 'function') {
    const res = await schema.safeParse(rawEnv);
    if (res && (res.ok || res.success)) return res.data;
    const issues = res?.issues || res?.error?.issues || [];
    const formatted = issues
      .map((i) => `  - ${(Array.isArray(i.path) && i.path.length ? i.path.join('.') : '<root>')}: ${i.message}`)
      .join('\n');
    const err = new Error(`ConfigModule validation failed at boot:\n${formatted || '  - Invalid configuration'}`);
    err.name = 'ConfigValidationError';
    /** @type {any} */ (err).issues = issues;
    throw err;
  }

  const std = schema['~standard'];
  if (std && std.version === 1 && typeof std.validate === 'function') {
    const res = await std.validate(rawEnv);
    if (res && Array.isArray(res.issues) && res.issues.length > 0) {
      const formatted = res.issues
        .map((i) => {
          const p = Array.isArray(i.path)
            ? i.path.map((seg) => (seg && typeof seg === 'object' && 'key' in seg ? seg.key : seg)).join('.')
            : '';
          return `  - ${p || '<root>'}: ${i.message}`;
        })
        .join('\n');
      const err = new Error(`ConfigModule validation failed at boot:\n${formatted}`);
      err.name = 'ConfigValidationError';
      /** @type {any} */ (err).issues = res.issues;
      throw err;
    }
    return res?.value ?? {};
  }

  if (typeof schema.parse === 'function') {
    return schema.parse(rawEnv);
  }

  throw new TypeError(
    'ConfigModule: unrecognized `schema` option. Expected a @nulweld/schema, Standard Schema v1 (`~standard`), decorated DTO class, or object with safeParse()/parse().'
  );
}

/**
 * Dynamic `ConfigModule` loading `.env` files via `process.loadEnvFile()` and
 * validating configuration against a schema before the server opens ports or DB pools.
 */
export const ConfigModule = {
  /**
   * @param {{
   *   envFilePath?: string | string[] | false,
   *   schema?: any,
   *   source?: Record<string, any>,
   *   defaults?: Record<string, any>,
   *   isGlobal?: boolean,
   *   global?: boolean,
   * }} [options]
   */
  forRoot(options = {}) {
    const isGlobal = options.global ?? options.isGlobal ?? true;
    return {
      module: defineModule({ name: 'ConfigModule', global: isGlobal }),
      global: isGlobal,
      providers: [
        { provide: CONFIG_OPTIONS, useValue: options },
        {
          provide: ConfigService,
          useFactory: async () => {
            if (options.envFilePath !== false && options.envFilePath) {
              const paths = Array.isArray(options.envFilePath)
                ? options.envFilePath
                : [options.envFilePath];
              for (const p of paths) {
                loadEnvFileSafe(path.resolve(p));
              }
            } else if (options.envFilePath === undefined && !options.source) {
              // Optionally load .env in cwd if present (silent no-op if absent)
              loadEnvFileSafe(path.resolve(process.cwd(), '.env'));
            }

            const baseSource = options.source ? { ...options.source } : { ...process.env };
            const merged = options.defaults ? { ...options.defaults, ...baseSource } : baseSource;
            const validated = await validateConfigSchema(options.schema, merged);
            return new ConfigService(validated);
          },
        },
      ],
      exports: [ConfigService, CONFIG_OPTIONS],
    };
  },
};
