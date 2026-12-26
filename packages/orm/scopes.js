// @ts-check
import { isNull } from './operators.js';
import { ScopeError } from './errors.js';

/**
 * Built-in automatic soft-delete scope (`deleted_at IS NULL`).
 */
export const SOFT_DELETE_SCOPE = Object.freeze({
  name: 'softDelete',
  builtIn: true,
  /** @param {any} entity */
  appliesTo(entity) {
    return Boolean(entity.getDeletedAtColumn());
  },
  /** @param {any} entity */
  where(entity) {
    const col = entity.getDeletedAtColumn();
    if (!col) return null;
    return { [col.propertyName]: isNull() };
  },
});

/**
 * Checks whether a named scope is disabled by query options (`withDeleted`, `unscoped`).
 * @param {string} scopeName
 * @param {{ withDeleted?: boolean, unscoped?: boolean | string[] }} [options]
 * @returns {boolean}
 */
export function isScopeDisabled(scopeName, options = {}) {
  if (!options) return false;
  if (scopeName === 'softDelete' && options.withDeleted === true) {
    return true;
  }
  if (options.unscoped === true) {
    return true;
  }
  if (Array.isArray(options.unscoped) && options.unscoped.includes(scopeName)) {
    return true;
  }
  return false;
}

/**
 * Resolves all active automatic scope WHERE predicates for an entity & query options.
 * Enforces fail-closed semantics: if a non-built-in scope throws or returns an object with
 * `undefined` values (e.g. missing tenant context), throws `ScopeError`.
 *
 * @param {Map<string, any>} scopesMap
 * @param {any} entityMeta
 * @param {{ withDeleted?: boolean, unscoped?: boolean | string[] }} [options]
 * @returns {any[]}
 */
export function collectScopeWhereConditions(scopesMap, entityMeta, options = {}) {
  /** @type {any[]} */
  const conditions = [];

  for (const [scopeName, scope] of scopesMap.entries()) {
    if (isScopeDisabled(scopeName, options)) continue;
    if (typeof scope.appliesTo === 'function' && !scope.appliesTo(entityMeta)) continue;
    if (typeof scope.where !== 'function') continue;

    let cond;
    try {
      cond = scope.where(entityMeta);
    } catch (err) {
      if (err instanceof ScopeError) throw err;
      throw new ScopeError(
        scopeName,
        `Scope "${scopeName}" failed closed for entity "${entityMeta.name}": ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      );
    }

    const failClosed = scope.failClosed !== false && !scope.builtIn;
    if (cond === undefined || cond === null) {
      if (failClosed) {
        throw new ScopeError(
          scopeName,
          `Scope "${scopeName}" failed closed: missing scope context for entity "${entityMeta.name}".`
        );
      }
      continue;
    }

    if (failClosed && typeof cond === 'object' && !Array.isArray(cond)) {
      for (const [k, v] of Object.entries(cond)) {
        if (v === undefined || (scope.failClosed === 'strict' && v === null)) {
          throw new ScopeError(
            scopeName,
            `Scope "${scopeName}" failed closed: missing value for "${k}" on entity "${entityMeta.name}".`
          );
        }
      }
    }

    conditions.push(cond);
  }

  return conditions;
}

/**
 * Applies active scope mutation hooks (`beforeInsert` / `beforeUpdate`) to a row object.
 * Enforces fail-closed semantics when scope context is missing.
 *
 * @param {Map<string, any>} scopesMap
 * @param {any} entityMeta
 * @param {'beforeInsert' | 'beforeUpdate'} hookName
 * @param {Record<string, any>} row
 * @param {{ withDeleted?: boolean, unscoped?: boolean | string[] }} [options]
 * @returns {Record<string, any>}
 */
export function applyScopeMutationHook(scopesMap, entityMeta, hookName, row, options = {}) {
  let current = row;
  for (const [scopeName, scope] of scopesMap.entries()) {
    if (isScopeDisabled(scopeName, options)) continue;
    if (typeof scope.appliesTo === 'function' && !scope.appliesTo(entityMeta)) continue;
    const fn = scope[hookName];
    if (typeof fn !== 'function') continue;

    let next;
    try {
      next = fn(current, entityMeta);
    } catch (err) {
      if (err instanceof ScopeError) throw err;
      throw new ScopeError(
        scopeName,
        `Scope "${scopeName}" ${hookName} failed closed for entity "${entityMeta.name}": ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      );
    }

    const failClosed = scope.failClosed !== false && !scope.builtIn;
    if (!next || typeof next !== 'object') {
      if (failClosed) {
        throw new ScopeError(
          scopeName,
          `Scope "${scopeName}" ${hookName} failed closed: returned invalid row for "${entityMeta.name}".`
        );
      }
      continue;
    }

    if (failClosed) {
      for (const [k, v] of Object.entries(next)) {
        if (v !== undefined) continue;
        const colDef = entityMeta.getColumn?.(k);
        if (
          !Object.prototype.hasOwnProperty.call(current, k) ||
          current[k] !== undefined ||
          (colDef && !colDef.nullable)
        ) {
          throw new ScopeError(
            scopeName,
            `Scope "${scopeName}" ${hookName} failed closed: missing value for "${k}" on "${entityMeta.name}".`
          );
        }
      }
    }

    current = next;
  }
  return current;
}
