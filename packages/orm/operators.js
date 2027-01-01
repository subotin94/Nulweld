// @ts-check

const FILTER_OP_BRAND = Symbol.for('nulweld.orm.filterOp');
const LOGICAL_OP_BRAND = Symbol.for('nulweld.orm.logicalOp');

/**
 * @param {string} op
 * @param {unknown} value
 * @param {Record<string, unknown>} [extra]
 */
function makeOp(op, value, extra = {}) {
  return Object.freeze({
    [FILTER_OP_BRAND]: true,
    op,
    value,
    ...extra,
  });
}

/**
 * Checks whether a value is a typed column filter operator (eq, ne, gt, inList, etc.).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isFilterOperator(value) {
  return Boolean(value && typeof value === 'object' && /** @type {any} */ (value)[FILTER_OP_BRAND] === true);
}

/**
 * Checks whether a value is a logical group operator (or([...]), and([...])).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isLogicalOperator(value) {
  return Boolean(value && typeof value === 'object' && /** @type {any} */ (value)[LOGICAL_OP_BRAND] === true);
}

/** Equals operator (`=`). */
export function eq(value) {
  return makeOp('eq', value);
}

/** Not-equals operator (`!=`). */
export function ne(value) {
  return makeOp('ne', value);
}

/** Greater-than operator (`>`). */
export function gt(value) {
  return makeOp('gt', value);
}

/** Greater-than-or-equal operator (`>=`). */
export function gte(value) {
  return makeOp('gte', value);
}

/** Less-than operator (`<`). */
export function lt(value) {
  return makeOp('lt', value);
}

/** Less-than-or-equal operator (`<=`). */
export function lte(value) {
  return makeOp('lte', value);
}

/** `IN (...)` operator. Empty list evaluates safely to `1 = 0`. */
export function inList(values) {
  if (!Array.isArray(values)) {
    throw new TypeError('inList() requires an array of values');
  }
  return makeOp('in', values.slice());
}

/** `NOT IN (...)` operator. Empty list evaluates safely to `1 = 1`. */
export function notIn(values) {
  if (!Array.isArray(values)) {
    throw new TypeError('notIn() requires an array of values');
  }
  return makeOp('notIn', values.slice());
}

/** Case-sensitive `LIKE` operator. */
export function like(pattern) {
  return makeOp('like', pattern === undefined || pattern === null ? pattern : String(pattern));
}

/** Case-insensitive `ILIKE` operator (portable across Postgres, SQLite, MySQL). */
export function ilike(pattern) {
  return makeOp('ilike', pattern === undefined || pattern === null ? pattern : String(pattern));
}

/** `BETWEEN from AND to` operator. */
export function between(from, to) {
  return makeOp('between', [from, to]);
}

/** `IS NULL` operator. */
export function isNull() {
  return makeOp('isNull', null);
}

/** `IS NOT NULL` operator. */
export function isNotNull() {
  return makeOp('isNotNull', null);
}

/** Negates another filter operator or plain value (`NOT (...)`). */
export function not(expr) {
  return makeOp('not', expr);
}

/**
 * Logical `OR` across an array of WhereCondition objects (or spreads).
 * Supports both `or([condA, condB])` and `or(condA, condB)`.
 * @param {...any} args
 */
export function or(...args) {
  const conditions = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
  return Object.freeze({
    [LOGICAL_OP_BRAND]: true,
    logic: 'OR',
    conditions: conditions.slice(),
  });
}

/**
 * Logical `AND` across an array of WhereCondition objects (or spreads).
 * Supports both `and([condA, condB])` and `and(condA, condB)`.
 * @param {...any} args
 */
export function and(...args) {
  const conditions = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
  return Object.freeze({
    [LOGICAL_OP_BRAND]: true,
    logic: 'AND',
    conditions: conditions.slice(),
  });
}
