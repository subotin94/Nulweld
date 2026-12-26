// @ts-check
import { isFilterOperator, isLogicalOperator } from './operators.js';
import { isSqlFragment, compileSql } from './sql-tag.js';
import { serializeColumnValue } from './entity.js';
import { QueryError } from './errors.js';
import { assertSafeKey } from './utils.js';

/**
 * Generates a dialect-appropriate case-insensitive LIKE expression.
 * @param {string} colSql
 * @param {string} paramSql
 * @param {{ name: string }} dialect
 */
export function buildIlikeSql(colSql, paramSql, dialect) {
  if (dialect.name === 'postgres') {
    return `${colSql} ILIKE ${paramSql}`;
  }
  return `LOWER(${colSql}) LIKE LOWER(${paramSql})`;
}

/**
 * Compiles a single column + operator/value pair into SQL + params.
 * @param {any} colDef
 * @param {string} colSql
 * @param {unknown} expr
 * @param {any} dialect
 * @param {unknown[]} params
 * @param {{ idx: number }} state
 * @returns {string}
 */
function compileColumnPredicate(colDef, colSql, expr, dialect, params, state) {
  if (expr === undefined) {
    throw new QueryError(`Filter condition for column "${colDef.propertyName}" cannot be undefined.`);
  }
  if (expr === null) {
    return `${colSql} IS NULL`;
  }

  if (isFilterOperator(expr)) {
    const opObj = /** @type {any} */ (expr);
    switch (opObj.op) {
      case 'eq': {
        if (opObj.value === undefined) {
          throw new QueryError(`Filter operator "eq" for column "${colDef.propertyName}" requires a defined value.`);
        }
        if (opObj.value === null) return `${colSql} IS NULL`;
        const ph = dialect.placeholder(state.idx++);
        params.push(serializeColumnValue(colDef, opObj.value, dialect));
        return `${colSql} = ${ph}`;
      }
      case 'ne': {
        if (opObj.value === undefined) {
          throw new QueryError(`Filter operator "ne" for column "${colDef.propertyName}" requires a defined value.`);
        }
        if (opObj.value === null) return `${colSql} IS NOT NULL`;
        const ph = dialect.placeholder(state.idx++);
        params.push(serializeColumnValue(colDef, opObj.value, dialect));
        return `${colSql} != ${ph}`;
      }
      case 'gt': {
        if (opObj.value === undefined) {
          throw new QueryError(`Filter operator "gt" for column "${colDef.propertyName}" requires a defined value.`);
        }
        const ph = dialect.placeholder(state.idx++);
        params.push(serializeColumnValue(colDef, opObj.value, dialect));
        return `${colSql} > ${ph}`;
      }
      case 'gte': {
        if (opObj.value === undefined) {
          throw new QueryError(`Filter operator "gte" for column "${colDef.propertyName}" requires a defined value.`);
        }
        const ph = dialect.placeholder(state.idx++);
        params.push(serializeColumnValue(colDef, opObj.value, dialect));
        return `${colSql} >= ${ph}`;
      }
      case 'lt': {
        if (opObj.value === undefined) {
          throw new QueryError(`Filter operator "lt" for column "${colDef.propertyName}" requires a defined value.`);
        }
        const ph = dialect.placeholder(state.idx++);
        params.push(serializeColumnValue(colDef, opObj.value, dialect));
        return `${colSql} < ${ph}`;
      }
      case 'lte': {
        if (opObj.value === undefined) {
          throw new QueryError(`Filter operator "lte" for column "${colDef.propertyName}" requires a defined value.`);
        }
        const ph = dialect.placeholder(state.idx++);
        params.push(serializeColumnValue(colDef, opObj.value, dialect));
        return `${colSql} <= ${ph}`;
      }
      case 'in': {
        const list = opObj.value;
        if (!Array.isArray(list) || list.length === 0) {
          return '1 = 0';
        }
        const phs = list.map((v) => {
          if (v === undefined) {
            throw new QueryError(`Filter operator "inList" for column "${colDef.propertyName}" cannot contain undefined.`);
          }
          params.push(serializeColumnValue(colDef, v, dialect));
          return dialect.placeholder(state.idx++);
        });
        return `${colSql} IN (${phs.join(', ')})`;
      }
      case 'notIn': {
        const list = opObj.value;
        if (!Array.isArray(list) || list.length === 0) {
          return '1 = 1';
        }
        const phs = list.map((v) => {
          if (v === undefined) {
            throw new QueryError(`Filter operator "notIn" for column "${colDef.propertyName}" cannot contain undefined.`);
          }
          params.push(serializeColumnValue(colDef, v, dialect));
          return dialect.placeholder(state.idx++);
        });
        return `${colSql} NOT IN (${phs.join(', ')})`;
      }
      case 'like': {
        if (opObj.value === undefined) {
          throw new QueryError(`Filter operator "like" for column "${colDef.propertyName}" requires a defined value.`);
        }
        const ph = dialect.placeholder(state.idx++);
        params.push(String(opObj.value));
        return `${colSql} LIKE ${ph}`;
      }
      case 'ilike': {
        if (opObj.value === undefined) {
          throw new QueryError(`Filter operator "ilike" for column "${colDef.propertyName}" requires a defined value.`);
        }
        const ph = dialect.placeholder(state.idx++);
        params.push(String(opObj.value));
        return buildIlikeSql(colSql, ph, dialect);
      }
      case 'between': {
        if (!Array.isArray(opObj.value) || opObj.value.length !== 2 || opObj.value[0] === undefined || opObj.value[1] === undefined) {
          throw new QueryError(`Filter operator "between" for column "${colDef.propertyName}" requires two defined bounds.`);
        }
        const [from, to] = opObj.value;
        const ph1 = dialect.placeholder(state.idx++);
        const ph2 = dialect.placeholder(state.idx++);
        params.push(serializeColumnValue(colDef, from, dialect));
        params.push(serializeColumnValue(colDef, to, dialect));
        return `${colSql} BETWEEN ${ph1} AND ${ph2}`;
      }
      case 'isNull':
        return `${colSql} IS NULL`;
      case 'isNotNull':
        return `${colSql} IS NOT NULL`;
      case 'not': {
        if (opObj.value === undefined) {
          throw new QueryError(`Filter operator "not" for column "${colDef.propertyName}" requires a defined inner expression.`);
        }
        const inner = compileColumnPredicate(colDef, colSql, opObj.value, dialect, params, state);
        return `NOT (${inner})`;
      }
      default:
        throw new QueryError(`Unsupported filter operator: "${opObj.op}"`);
    }
  }

  // Plain equality value
  const ph = dialect.placeholder(state.idx++);
  params.push(serializeColumnValue(colDef, expr, dialect));
  return `${colSql} = ${ph}`;
}

/**
 * Compiles a structured WhereCondition (object, array of OR conditions, or()/and() operator, or SqlFragment)
 * into a 100% parameterized SQL predicate string + bound parameters.
 *
 * @param {any} where
 * @param {any} entityMeta
 * @param {any} dialect
 * @param {{ alias?: string | null, startIndex?: number }} [options]
 * @returns {{ sql: string, params: unknown[], nextIndex: number }}
 */
export function compileWhere(where, entityMeta, dialect, options = {}) {
  const alias = options.alias ?? null;
  const state = { idx: options.startIndex ?? 1 };
  /** @type {unknown[]} */
  const params = [];

  /**
   * @param {any} node
   * @returns {string}
   */
  function visit(node) {
    if (!node) return '';

    if (isSqlFragment(node)) {
      const compiled = compileSql(node, dialect, state.idx);
      state.idx = compiled.nextIndex;
      for (const p of compiled.params) params.push(p);
      return compiled.text ? `(${compiled.text})` : '';
    }

    if (Array.isArray(node)) {
      const parts = node.map((item) => visit(item)).filter(Boolean);
      if (parts.length === 0) return '';
      if (parts.length === 1) return parts[0];
      return `(${parts.map((p) => `(${p})`).join(' OR ')})`;
    }

    if (isLogicalOperator(node)) {
      const parts = node.conditions.map((c) => visit(c)).filter(Boolean);
      if (parts.length === 0) return '';
      if (parts.length === 1) return parts[0];
      const glue = node.logic === 'OR' ? ' OR ' : ' AND ';
      return `(${parts.map((p) => `(${p})`).join(glue)})`;
    }

    if (typeof node !== 'object') {
      throw new QueryError(`Invalid where condition: expected object, array, operator, or SqlFragment.`);
    }

    /** @type {string[]} */
    const clauses = [];
    for (const key of Object.keys(node)) {
      assertSafeKey(key);
      const val = node[key];
      if (val === undefined) continue;

      if (key === '$or' && Array.isArray(val)) {
        const sub = visit(val);
        if (sub) clauses.push(sub);
        continue;
      }
      if (key === '$and' && Array.isArray(val)) {
        const parts = val.map((item) => visit(item)).filter(Boolean);
        if (parts.length > 0) {
          clauses.push(`(${parts.join(' AND ')})`);
        }
        continue;
      }

      const colDef = entityMeta.getColumn(key);
      if (!colDef) {
        throw new QueryError(
          `Unknown column "${key}" in where condition for entity "${entityMeta.name}".`
        );
      }
      const quotedCol = dialect.quoteIdent(colDef.columnName);
      const colSql = alias ? `${dialect.quoteIdent(alias)}.${quotedCol}` : quotedCol;
      clauses.push(compileColumnPredicate(colDef, colSql, val, dialect, params, state));
    }

    return clauses.join(' AND ');
  }

  const sql = visit(where);
  return { sql, params, nextIndex: state.idx };
}
