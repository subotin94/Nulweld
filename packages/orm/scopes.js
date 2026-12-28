// @ts-check
import { isNull, isFilterOperator, isLogicalOperator } from './operators.js';
import { isSqlFragment } from './sql-tag.js';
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
 * Checks whether a named scope is disabled by query options (`withDeleted`, `unscoped`, `withoutScopes`).
 * @param {string} scopeName
 * @param {{ withDeleted?: boolean, unscoped?: boolean | string[], withoutScopes?: boolean | string[] }} [options]
 * @returns {boolean}
 */
export function isScopeDisabled(scopeName, options = {}) {
  if (!options) return false;
  if (scopeName === 'softDelete' && options.withDeleted === true) {
    return true;
  }
  if (options.unscoped === true || options.withoutScopes === true) {
    return true;
  }
  if (Array.isArray(options.unscoped) && options.unscoped.includes(scopeName)) {
    return true;
  }
  if (Array.isArray(options.withoutScopes) && options.withoutScopes.includes(scopeName)) {
    return true;
  }
  return false;
}

/**
 * Recursively validates a column predicate value inside a fail-closed scope condition.
 * @param {string} scopeName
 * @param {any} entityMeta
 * @param {string} key
 * @param {unknown} val
 * @param {boolean} strict
 * @param {boolean} [negated=false]
 */
function validateScopeColumnValue(scopeName, entityMeta, key, val, strict, negated = false) {
  const colDef = entityMeta.getColumn?.(key);
  const disallowNull = strict || Boolean(colDef && !colDef.nullable);
  if (val === undefined || (disallowNull && val === null)) {
    throw new ScopeError(
      scopeName,
      `Scope "${scopeName}" failed closed: missing value for "${key}" on entity "${entityMeta.name}".`
    );
  }
  if (isFilterOperator(val)) {
    const opObj = /** @type {any} */ (val);
    if (opObj.op === 'isNull' || opObj.op === 'isNotNull') {
      return;
    }
    if (opObj.op === 'not') {
      validateScopeColumnValue(scopeName, entityMeta, key, opObj.value, strict, !negated);
      return;
    }
    if (opObj.op === 'between') {
      if (
        !Array.isArray(opObj.value) ||
        opObj.value.length !== 2 ||
        opObj.value[0] === undefined ||
        opObj.value[1] === undefined ||
        opObj.value[0] === null ||
        opObj.value[1] === null
      ) {
        throw new ScopeError(
          scopeName,
          `Scope "${scopeName}" failed closed: missing bound value in "between" for "${key}" on entity "${entityMeta.name}".`
        );
      }
      return;
    }
    if (opObj.op === 'in' || opObj.op === 'notIn') {
      if (!Array.isArray(opObj.value)) {
        throw new ScopeError(
          scopeName,
          `Scope "${scopeName}" failed closed: invalid list value for "${key}" on entity "${entityMeta.name}".`
        );
      }
      if (opObj.value.length === 0 && (opObj.op === 'notIn' || negated)) {
        throw new ScopeError(
          scopeName,
          `Scope "${scopeName}" failed closed: empty "${opObj.op}" list for "${key}" on entity "${entityMeta.name}" would produce an unrestricted predicate.`
        );
      }
      for (const elem of opObj.value) {
        if (elem === undefined || (disallowNull && elem === null)) {
          throw new ScopeError(
            scopeName,
            `Scope "${scopeName}" failed closed: missing list element for "${key}" on entity "${entityMeta.name}".`
          );
        }
      }
      return;
    }
    if (opObj.op === 'eq' || opObj.op === 'ne') {
      if (opObj.value === undefined || (disallowNull && opObj.value === null)) {
        throw new ScopeError(
          scopeName,
          `Scope "${scopeName}" failed closed: missing value in "${opObj.op}" for "${key}" on entity "${entityMeta.name}".`
        );
      }
      return;
    }
    if (opObj.value === undefined || opObj.value === null) {
      throw new ScopeError(
        scopeName,
        `Scope "${scopeName}" failed closed: missing value in "${opObj.op}" for "${key}" on entity "${entityMeta.name}".`
      );
    }
  }
}

/**
 * Recursively validates a fail-closed scope condition (objects, arrays, LogicalOperators,
 * FilterOperators, SqlFragments) so missing context or empty predicates never fail open.
 * @param {string} scopeName
 * @param {any} entityMeta
 * @param {any} cond
 * @param {boolean} strict
 */
function validateScopeCondition(scopeName, entityMeta, cond, strict) {
  if (cond === undefined || cond === null) {
    throw new ScopeError(
      scopeName,
      `Scope "${scopeName}" failed closed: missing scope context for entity "${entityMeta.name}".`
    );
  }

  if (isSqlFragment(cond)) {
    let hasContent = false;
    for (const seg of cond.segments) {
      if (seg.type === 'raw') {
        if (seg.text.trim().length > 0) hasContent = true;
      } else if (seg.type === 'ident') {
        hasContent = true;
      } else if (seg.type === 'param') {
        hasContent = true;
        if (seg.value === undefined || (strict && seg.value === null)) {
          throw new ScopeError(
            scopeName,
            `Scope "${scopeName}" failed closed: missing SqlFragment parameter for entity "${entityMeta.name}".`
          );
        }
      }
    }
    if (!hasContent) {
      throw new ScopeError(
        scopeName,
        `Scope "${scopeName}" failed closed: empty SqlFragment for entity "${entityMeta.name}".`
      );
    }
    return;
  }

  if (Array.isArray(cond)) {
    if (cond.length === 0) {
      throw new ScopeError(
        scopeName,
        `Scope "${scopeName}" failed closed: empty condition array for entity "${entityMeta.name}".`
      );
    }
    for (const item of cond) {
      validateScopeCondition(scopeName, entityMeta, item, strict);
    }
    return;
  }

  if (isLogicalOperator(cond)) {
    if (!Array.isArray(cond.conditions) || cond.conditions.length === 0) {
      throw new ScopeError(
        scopeName,
        `Scope "${scopeName}" failed closed: empty ${cond.logic} condition for entity "${entityMeta.name}".`
      );
    }
    for (const item of cond.conditions) {
      validateScopeCondition(scopeName, entityMeta, item, strict);
    }
    return;
  }

  if (typeof cond !== 'object') {
    throw new ScopeError(
      scopeName,
      `Scope "${scopeName}" failed closed: invalid condition for entity "${entityMeta.name}".`
    );
  }

  const entries = Object.entries(cond);
  if (entries.length === 0) {
    throw new ScopeError(
      scopeName,
      `Scope "${scopeName}" failed closed: empty condition object for entity "${entityMeta.name}".`
    );
  }

  for (const [k, v] of entries) {
    if (k === '$or' || k === '$and') {
      if (!Array.isArray(v) || v.length === 0) {
        throw new ScopeError(
          scopeName,
          `Scope "${scopeName}" failed closed: empty "${k}" condition for entity "${entityMeta.name}".`
        );
      }
      for (const item of v) {
        validateScopeCondition(scopeName, entityMeta, item, strict);
      }
      continue;
    }
    validateScopeColumnValue(scopeName, entityMeta, k, v, strict);
  }
}

/**
 * Resolves all active automatic scope WHERE entries (preserving scope name, builtIn, and failClosed flags)
 * for an entity & query options. Enforces recursive fail-closed validation.
 *
 * @param {Map<string, any>} scopesMap
 * @param {any} entityMeta
 * @param {{ withDeleted?: boolean, unscoped?: boolean | string[], withoutScopes?: boolean | string[] }} [options]
 * @returns {Array<{ scopeName: string, builtIn: boolean, failClosed: boolean, condition: any }>}
 */
export function collectScopeWhereEntries(scopesMap, entityMeta, options = {}) {
  /** @type {Array<{ scopeName: string, builtIn: boolean, failClosed: boolean, condition: any }>} */
  const entries = [];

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

    const builtIn = Boolean(scope.builtIn);
    const failClosed = scope.failClosed !== false && !builtIn;
    const strict = scope.failClosed === 'strict';

    if (cond === undefined || cond === null) {
      if (failClosed) {
        throw new ScopeError(
          scopeName,
          `Scope "${scopeName}" failed closed: missing scope context for entity "${entityMeta.name}".`
        );
      }
      continue;
    }

    if (failClosed) {
      validateScopeCondition(scopeName, entityMeta, cond, strict);
    }

    entries.push({ scopeName, builtIn, failClosed, condition: cond });
  }

  return entries;
}

/**
 * Resolves all active automatic scope WHERE predicates for an entity & query options.
 * Enforces fail-closed semantics: if a non-built-in scope throws or returns an empty/undefined
 * predicate (including arrays, LogicalOperators, empty objects, or FilterOperators), throws `ScopeError`.
 *
 * @param {Map<string, any>} scopesMap
 * @param {any} entityMeta
 * @param {{ withDeleted?: boolean, unscoped?: boolean | string[], withoutScopes?: boolean | string[] }} [options]
 * @returns {any[]}
 */
export function collectScopeWhereConditions(scopesMap, entityMeta, options = {}) {
  return collectScopeWhereEntries(scopesMap, entityMeta, options).map((e) => e.condition);
}

/**
 * Extracts column names constrained by top-level/AND equality predicates from a scope WHERE condition,
 * their expected equality values, all columns referenced anywhere in the scope, and whether non-equality/complex predicates exist.
 *
 * @param {any} cond
 * @param {any} entityMeta
 * @returns {{ eqColumns: Set<string>, eqValues: Map<string, unknown[]>, referencedColumns: Set<string>, hasComplexPredicate: boolean }}
 */
export function inspectScopeConditionColumns(cond, entityMeta) {
  /** @type {Set<string>} */
  const eqColumns = new Set();
  /** @type {Map<string, unknown[]>} */
  const eqValues = new Map();
  /** @type {Set<string>} */
  const referencedColumns = new Set();
  let hasComplexPredicate = false;

  /**
   * @param {any} node
   * @param {boolean} underAndOnly
   */
  function visit(node, underAndOnly) {
    if (!node) return;
    if (isSqlFragment(node)) {
      hasComplexPredicate = true;
      return;
    }
    if (Array.isArray(node)) {
      if (node.length !== 1) hasComplexPredicate = true;
      for (const item of node) visit(item, underAndOnly && node.length === 1);
      return;
    }
    if (isLogicalOperator(node)) {
      const isAnd = node.logic === 'AND' || node.conditions.length === 1;
      if (!isAnd) hasComplexPredicate = true;
      for (const item of node.conditions) visit(item, underAndOnly && isAnd);
      return;
    }
    if (typeof node !== 'object') {
      hasComplexPredicate = true;
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (v === undefined) continue;
      if (k === '$and' && Array.isArray(v)) {
        for (const item of v) visit(item, underAndOnly);
        continue;
      }
      if (k === '$or' && Array.isArray(v)) {
        if (v.length !== 1) hasComplexPredicate = true;
        for (const item of v) visit(item, underAndOnly && v.length === 1);
        continue;
      }
      const colDef = entityMeta.getColumn(k);
      if (!colDef) continue;
      referencedColumns.add(colDef.columnName);
      const isEquality =
        !isFilterOperator(v) || (/** @type {any} */ (v).op === 'eq');
      const eqVal = isFilterOperator(v) ? /** @type {any} */ (v).value : v;
      if (underAndOnly && isEquality && eqVal !== null && eqVal !== undefined) {
        eqColumns.add(colDef.columnName);
        let vals = eqValues.get(colDef.columnName);
        if (!vals) {
          vals = [];
          eqValues.set(colDef.columnName, vals);
        }
        vals.push(eqVal);
      } else {
        hasComplexPredicate = true;
      }
    }
  }

  visit(cond, true);
  return { eqColumns, eqValues, referencedColumns, hasComplexPredicate };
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

    const prevEntries = new Map(Object.entries(current));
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
    const strict = scope.failClosed === 'strict';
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
        const colDef = entityMeta.getColumn?.(k);
        const disallowNull = strict || Boolean(colDef && !colDef.nullable);
        const isMissing = v === undefined || (disallowNull && v === null);
        if (!isMissing) continue;
        const hadKey = prevEntries.has(k);
        const prevVal = prevEntries.get(k);
        if (
          !hadKey ||
          prevVal !== v ||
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
