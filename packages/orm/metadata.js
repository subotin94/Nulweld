// @ts-check

/**
 * Shared metadata symbols honored across @nulweld/orm and @nulweld/server decorators.
 * Uses Symbol.for(...) so decorator registrations in separate module graphs match identically.
 */
export const ENTITY_META = Symbol.for('nulweld.entity');
export const COLUMNS_META = Symbol.for('nulweld.columns');
export const RELATIONS_META = Symbol.for('nulweld.relations');
export const INDEXES_META = Symbol.for('nulweld.indexes');
export const COLUMN_BUILDER_BRAND = Symbol.for('nulweld.orm.columnBuilder');
export const RELATION_BUILDER_BRAND = Symbol.for('nulweld.orm.relationBuilder');
export const ENTITY_DEF_BRAND = Symbol.for('nulweld.orm.entityDefinition');

/**
 * Checks whether a value is a ColumnBuilder created via col.*.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isColumnBuilder(value) {
  return Boolean(value && typeof value === 'object' && /** @type {any} */ (value)[COLUMN_BUILDER_BRAND] === true);
}

/**
 * Checks whether a value is a RelationBuilder created via oneToOne/manyToOne/oneToMany/manyToMany.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isRelationBuilder(value) {
  return Boolean(value && typeof value === 'object' && /** @type {any} */ (value)[RELATION_BUILDER_BRAND] === true);
}

/**
 * Checks whether a value is a defineEntity() result or decorated entity class.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isEntityTarget(value) {
  if (!value) return false;
  if (typeof value === 'object' && /** @type {any} */ (value)[ENTITY_DEF_BRAND] === true) return true;
  if (typeof value === 'function') {
    return Boolean(
      (Object.hasOwn(value, ENTITY_META) && /** @type {any} */ (value)[ENTITY_META]) ||
        (value.prototype && Object.hasOwn(value.prototype, ENTITY_META) && /** @type {any} */ (value).prototype[ENTITY_META])
    );
  }
  return false;
}
