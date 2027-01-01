// @ts-check
import { isSqlFragment, compileSql } from './sql-tag.js';
import { compileWhere } from './where-compiler.js';
import { collectScopeWhereEntries } from './scopes.js';
import {
  hydrateColumnValue,
  hydrateEntityRow,
  extractDecodedJsonFields,
  serializeColumnValue,
} from './entity.js';
import { QueryError, ScopeError } from './errors.js';
import {
  assertSafeIdentifier,
  assertSafeKey,
  quoteTableName,
  serializePkPart,
  toSafePlainObject,
} from './utils.js';

const RAW_SELECT_BRAND = Symbol('nulweld.orm.rawSelect');
const BRACKETS_BRAND = Symbol.for('nulweld.orm.brackets');

/**
 * Groups nested WHERE conditions in parentheses (`(a = 1 OR b = 2)`) inside `QueryBuilder`
 * while preserving the parent builder's joined table aliases, parameter binding sequence,
 * and outer parameter scope.
 */
export class Brackets {
  /**
   * @param {(qb: any) => void} whereFactory
   */
  constructor(whereFactory) {
    if (typeof whereFactory !== 'function') {
      throw new TypeError('Brackets(whereFactory) requires a callback function');
    }
    this[BRACKETS_BRAND] = true;
    this.whereFactory = whereFactory;
    Object.freeze(this);
  }
}

/**
 * Checks whether a value is a `Brackets` grouping wrapper.
 * @param {unknown} value
 * @returns {value is Brackets}
 */
export function isBrackets(value) {
  return Boolean(value && typeof value === 'object' && /** @type {any} */ (value)[BRACKETS_BRAND] === true);
}

/**
 * Validates an ORDER BY sort direction against strict `'ASC'` / `'DESC'` allowlist.
 * @param {unknown} direction
 * @returns {'ASC' | 'DESC'}
 */
function normalizeOrderDirection(direction) {
  if (typeof direction !== 'string') {
    throw new QueryError(`Invalid ORDER BY direction: expected "ASC" or "DESC" (got ${typeof direction}).`);
  }
  const upper = direction.trim().toUpperCase();
  if (upper !== 'ASC' && upper !== 'DESC') {
    throw new QueryError(`Invalid ORDER BY direction "${direction}": expected "ASC" or "DESC".`);
  }
  return /** @type {'ASC' | 'DESC'} */ (upper);
}

const SAFE_AGGREGATE_SELECT_RE =
  /^(COUNT|SUM|AVG|MIN|MAX)\(\s*(\*|(?:(DISTINCT)\s+)?([A-Za-z_][A-Za-z0-9_$]*)(?:\.([A-Za-z_][A-Za-z0-9_$]*))?)\s*\)(?:\s+AS\s+([A-Za-z_][A-Za-z0-9_$]*))?$/i;

const SAFE_ALIASED_COL_RE =
  /^([A-Za-z_][A-Za-z0-9_$]*)(?:\.([A-Za-z_][A-Za-z0-9_$]*))?\s+AS\s+([A-Za-z_][A-Za-z0-9_$]*)$/i;

const IN_LHS_BOUNDARY_KEYWORDS = new Set([
  'AND',
  'OR',
  'NOT',
  'WHERE',
  'ON',
  'HAVING',
  'WHEN',
  'THEN',
  'ELSE',
]);

/**
 * Sanitizes an entity table name into a safe default QueryBuilder alias (e.g. `order-items` -> `order_items`).
 * @param {string} tableName
 * @returns {string}
 */
function sanitizeDefaultAlias(tableName) {
  let cleaned = String(tableName || 't').replace(/[^A-Za-z0-9_$]/g, '_');
  if (!/^[A-Za-z_]/.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  return assertSafeIdentifier(cleaned);
}

/**
 * Finds the start index of the LHS SQL expression immediately preceding `[NOT] IN (` in `str`.
 * Handles quoted identifiers (`"a"."b"`, `` `a`.`b` ``), casts (`::text`), function calls (`LOWER("a"."b")`),
 * compound expressions (`a + b`, `a || b`), and `CASE ... END` expressions.
 * @param {string} str
 * @returns {number}
 */
function findInLhsStart(str) {
  let end = str.length;
  while (end > 0 && /\s/.test(str[end - 1])) end -= 1;
  let pos = end;
  let depth = 0;
  let caseDepth = 0;

  while (pos > 0) {
    const ch = str[pos - 1];
    if (ch === ')') {
      depth += 1;
      pos -= 1;
      continue;
    }
    if (ch === '(') {
      if (depth === 0 && caseDepth === 0) break;
      if (depth > 0) depth -= 1;
      pos -= 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch;
      pos -= 1;
      while (pos > 0) {
        if (str[pos - 1] === q) {
          if (pos - 2 >= 0 && str[pos - 2] === q) {
            pos -= 2;
          } else {
            pos -= 1;
            break;
          }
        } else {
          pos -= 1;
        }
      }
      continue;
    }
    if (depth > 0) {
      pos -= 1;
      continue;
    }
    if (ch === ',' || ch === ';') {
      if (caseDepth === 0) break;
      pos -= 1;
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let wordStart = pos;
      while (wordStart > 0 && /[A-Za-z0-9_$]/.test(str[wordStart - 1])) {
        wordStart -= 1;
      }
      const word = str.slice(wordStart, pos).toUpperCase();
      const prevChar = wordStart > 0 ? str[wordStart - 1] : '';
      const nextChar = pos < str.length ? str[pos] : '';
      const isStandaloneWord =
        prevChar !== '.' && nextChar !== '.' && prevChar !== ':' && !/[A-Za-z0-9_$]/.test(prevChar);
      if (isStandaloneWord) {
        if (word === 'END') {
          caseDepth += 1;
          pos = wordStart;
          continue;
        }
        if (word === 'CASE') {
          if (caseDepth > 0) caseDepth -= 1;
          pos = wordStart;
          continue;
        }
        if (caseDepth === 0 && IN_LHS_BOUNDARY_KEYWORDS.has(word)) {
          let afterKw = pos;
          while (afterKw < end && /\s/.test(str[afterKw])) afterKw += 1;
          return afterKw;
        }
      }
      pos = wordStart;
      continue;
    }
    pos -= 1;
  }
  while (pos < end && /\s/.test(str[pos])) pos += 1;
  return pos;
}

/**
 * Extracts a normalized composite PK key from a raw joined row using hydrated PK column values.
 * @param {any} meta
 * @param {Record<string, unknown>} row
 * @param {string} prefix
 * @returns {{ present: boolean, nullPk: boolean, key: string | null }}
 */
function extractRowPkKey(meta, row, prefix) {
  const pkCols = meta.getPrimaryColumns();
  if (pkCols.length === 0) return { present: false, nullPk: false, key: null };
  /** @type {string[]} */
  const parts = [];
  let anyPresent = false;
  let anyNonNull = false;
  for (const pkCol of pkCols) {
    const rawKey = `${prefix}${pkCol.columnName}`;
    if (Object.prototype.hasOwnProperty.call(row, rawKey)) {
      anyPresent = true;
    }
    const rawVal = row[rawKey];
    if (rawVal !== null && rawVal !== undefined) {
      anyNonNull = true;
    }
    const hydratedVal = hydrateColumnValue(pkCol, rawVal);
    parts.push(serializePkPart(hydratedVal));
  }
  if (!anyPresent) return { present: false, nullPk: false, key: null };
  if (!anyNonNull) return { present: true, nullPk: true, key: null };
  return {
    present: true,
    nullPk: false,
    key: parts.length === 1 ? parts[0] : parts.join('\u001f'),
  };
}

/**
 * Extracts a normalized composite PK key from an already-hydrated entity object.
 * @param {any} meta
 * @param {Record<string, unknown>} entity
 * @returns {string}
 */
function extractEntityPkKey(meta, entity) {
  const pkCols = meta.getPrimaryColumns();
  if (pkCols.length === 0) return '';
  const parts = pkCols.map((pkCol) => serializePkPart(entity[pkCol.propertyName]));
  return parts.length === 1 ? parts[0] : parts.join('\u001f');
}

/**
 * Translates an alias-qualified expression like `o.totalAmount >= :min AND o.status = :status`
 * into dialect-quoted SQL with positional/numbered placeholders while skipping string literals.
 *
 * @param {string} expr
 * @param {Map<string, any>} aliasMap - alias -> EntityMetadata
 * @param {Record<string, unknown>} paramsMap
 * @param {any} dialect
 * @param {unknown[]} outParams
 * @param {{ idx: number }} state
 * @returns {string}
 */
function translateExpression(expr, aliasMap, paramsMap, dialect, outParams, state) {
  let out = '';
  let i = 0;
  const len = expr.length;

  while (i < len) {
    const ch = expr[i];

    // Preserve single-quoted SQL string literals verbatim
    if (ch === "'") {
      let j = i + 1;
      while (j < len) {
        if (expr[j] === "'" && expr[j + 1] === "'") {
          j += 2;
        } else if (expr[j] === "'") {
          j += 1;
          break;
        } else {
          j += 1;
        }
      }
      out += expr.slice(i, j);
      i = j;
      continue;
    }

    // Preserve double-quoted identifiers verbatim (including SQL-escaped `""`)
    if (ch === '"') {
      let j = i + 1;
      while (j < len) {
        if (expr[j] === '"' && expr[j + 1] === '"') {
          j += 2;
        } else if (expr[j] === '"') {
          j += 1;
          break;
        } else {
          j += 1;
        }
      }
      out += expr.slice(i, j);
      i = j;
      continue;
    }

    // Preserve backtick-quoted identifiers verbatim (including MySQL-escaped `` `` ``)
    if (ch === '`') {
      let j = i + 1;
      while (j < len) {
        if (expr[j] === '`' && expr[j + 1] === '`') {
          j += 2;
        } else if (expr[j] === '`') {
          j += 1;
          break;
        } else {
          j += 1;
        }
      }
      out += expr.slice(i, j);
      i = j;
      continue;
    }

    // Named parameter `:paramName` or spread list `:...paramName` (not Postgres `::type` cast)
    if (ch === ':' && expr[i - 1] !== ':' && expr[i + 1] !== ':') {
      const isSpread = expr.slice(i + 1, i + 4) === '...';
      const nameStart = isSpread ? i + 4 : i + 1;
      if (/[A-Za-z_]/.test(expr[nameStart] ?? '')) {
        let j = nameStart;
        while (j < len && /[A-Za-z0-9_$]/.test(expr[j])) j += 1;
        const paramName = expr.slice(nameStart, j);
        if (!Object.prototype.hasOwnProperty.call(paramsMap, paramName)) {
          throw new QueryError(
            `Missing QueryBuilder parameter ":${isSpread ? '...' : ''}${paramName}" in expression: ${expr}`
          );
        }
        const val = paramsMap[paramName];
        const insideSoleInList =
          /\s+(?:NOT\s+)?IN\s*\(\s*$/i.test(out) && /^\s*\)/.test(expr.slice(j));
        const shouldExpand = isSpread || (Array.isArray(val) && insideSoleInList);
        if (shouldExpand) {
          if (!Array.isArray(val)) {
            throw new QueryError(
              `Spread parameter ":...${paramName}" requires an array value in expression: ${expr}`
            );
          }
          if (val.length === 0) {
            // Case 1: preceded by comma in a multi-item IN (...) list -> strip trailing comma
            const leadingCommaMatch = /,\s*$/.exec(out);
            if (leadingCommaMatch) {
              out = out.slice(0, leadingCommaMatch.index);
              i = j;
              continue;
            }
            // Case 2: followed by comma in a multi-item IN (...) list -> consume comma
            const trailingCommaMatch = /^\s*,\s*/.exec(expr.slice(j));
            if (trailingCommaMatch) {
              i = j + trailingCommaMatch[0].length;
              continue;
            }
            // Case 3: sole element in `[NOT] IN (:...ids)` -> collapse whole predicate
            const closeMatch = /^\s*\)/.exec(expr.slice(j));
            const inMatch = /\s+(NOT\s+)?IN\s*\(\s*$/i.exec(out);
            if (closeMatch && inMatch) {
              const isNotIn = Boolean(inMatch[1]);
              const beforeIn = out.slice(0, inMatch.index);
              const lhsStart = findInLhsStart(beforeIn);
              out = beforeIn.slice(0, lhsStart) + (isNotIn ? '(1 = 1)' : '(1 = 0)');
              i = j + closeMatch[0].length;
              continue;
            }
            throw new QueryError(
              `Empty array parameter ":${isSpread ? '...' : ''}${paramName}" can only be expanded inside an IN (...) list.`
            );
          } else {
            const phs = val.map((item) => {
              if (item === undefined) {
                throw new QueryError(
                  `Spread parameter ":...${paramName}" cannot contain undefined in expression: ${expr}`
                );
              }
              outParams.push(item);
              return dialect.placeholder(state.idx++);
            });
            out += phs.join(', ');
          }
        } else {
          if (val === undefined) {
            throw new QueryError(
              `QueryBuilder parameter ":${paramName}" cannot be undefined in expression: ${expr}`
            );
          }
          outParams.push(val);
          out += dialect.placeholder(state.idx++);
        }
        i = j;
        continue;
      }
    }

    // Alias-qualified identifier `alias.propName`
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < len && /[A-Za-z0-9_$]/.test(expr[j])) j += 1;
      const ident = expr.slice(i, j);
      if (expr[j] === '.' && /[A-Za-z_]/.test(expr[j + 1] ?? '') && aliasMap.has(ident)) {
        let k = j + 1;
        while (k < len && /[A-Za-z0-9_$]/.test(expr[k])) k += 1;
        const propOrCol = expr.slice(j + 1, k);
        const meta = aliasMap.get(ident);
        const colDef = meta.getColumn(propOrCol);
        const colName = colDef ? colDef.columnName : propOrCol;
        out += `${dialect.quoteIdent(ident)}.${dialect.quoteIdent(colName)}`;
        i = k;
        continue;
      }
      out += ident;
      i = j;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Fluent SQL QueryBuilder<T> with safe parameter binding, alias resolution,
 * relation joins (leftJoin/innerJoin/leftJoinAndSelect/innerJoinAndSelect),
 * automatic scopes, soft-delete handling, and hydration.
 */
export class QueryBuilder {
  /**
   * @param {any} manager
   * @param {any} entityMeta
   * @param {string} [alias]
   */
  constructor(manager, entityMeta, alias) {
    this._manager = manager;
    this._dataSource = manager.dataSource;
    this._dialect = manager.dataSource.dialect;
    this._entityMeta = entityMeta;
    this._entityMeta.ensureRelationsFinalized();
    this._alias = alias !== undefined && alias !== null && alias !== ''
      ? assertSafeIdentifier(alias)
      : sanitizeDefaultAlias(entityMeta.table);

    /** @type {Map<string, any>} */
    this._aliasMap = new Map([[this._alias, this._entityMeta]]);

    /** @type {Array<{ type: 'LEFT' | 'INNER', parentAlias: string, relationName: string, alias: string, resolved: any, select: boolean, extraCondition?: string | null, extraParams?: Record<string, unknown> }>} */
    this._joins = [];

    /** @type {string[] | null} */
    this._explicitSelects = null;
    /** @type {string[]} */
    this._addedSelects = [];
    /** @type {Array<{ connector: 'AND' | 'OR', condition: any, params?: Record<string, unknown> }>} */
    this._wheres = [];
    /** @type {Array<{ field: string, direction: 'ASC' | 'DESC' }>} */
    this._orderBys = [];
    /** @type {string[]} */
    this._groupBys = [];
    /** @type {Array<{ condition: any, params?: Record<string, unknown> }>} */
    this._havings = [];
    /** @type {Record<string, unknown>} */
    this._parameters = Object.create(null);

    /** @type {number | null} */
    this._skip = null;
    /** @type {number | null} */
    this._take = null;
    this._withDeleted = false;
    /** @type {{ mode: 'pessimistic_write' | 'pessimistic_read', onLocked?: 'skip_locked' | 'nowait' } | null} */
    this._lock = null;
    /** @type {boolean | string[]} */
    this._unscoped = false;
    /** @type {any} Set by `Repository#createQueryBuilder()`; required by the write builders. */
    this._repository = null;
  }

  /**
   * Start an UPDATE: `qb.update().set({ status: 'paid' }).where('o.total > :min', { min: 10 }).execute()`.
   * @param {Record<string, unknown>} [values] Shorthand for `.set(values)`.
   * @returns {WriteQueryBuilder}
   */
  update(values) {
    const wqb = new WriteQueryBuilder(this, 'update');
    return values !== undefined ? wqb.set(values) : wqb;
  }

  /**
   * Start a DELETE: `qb.delete().where('o.status = :s', { s: 'void' }).execute()`.
   * @returns {WriteQueryBuilder}
   */
  delete() {
    return new WriteQueryBuilder(this, 'delete');
  }

  /**
   * Start an INSERT: `qb.insert().values([{ ... }, { ... }]).execute()`.
   * @param {Record<string, unknown> | Array<Record<string, unknown>>} [rows] Shorthand for `.values(rows)`.
   * @returns {WriteQueryBuilder}
   */
  insert(rows) {
    const wqb = new WriteQueryBuilder(this, 'insert');
    return rows !== undefined ? wqb.values(rows) : wqb;
  }

  /**
   * Replaces selected columns. Accepts safe column identifiers (`'o.id'`, `'o.status'`),
   * simple aggregates (`'COUNT(*) AS cnt'`), or parameterized `SqlFragment`s (`sql\`...\``).
   * For arbitrary trusted raw SQL expressions, use `selectRaw()`.
   * @param {any | any[]} fields
   */
  select(fields) {
    const list = Array.isArray(fields) ? fields : [fields];
    this._explicitSelects = list.slice();
    return this;
  }

  /**
   * Appends extra columns to selection (e.g. selecting a `select(false)` column like `'u.passwordHash'`)
   * or parameterized `SqlFragment`s (`sql\`...\``).
   * @param {any | any[]} fields
   */
  addSelect(fields) {
    const list = Array.isArray(fields) ? fields : [fields];
    for (const f of list) this._addedSelects.push(f);
    return this;
  }

  /**
   * Explicitly replaces selection with trusted raw SQL expressions (or `SqlFragment`s).
   * @param {string | any | Array<string | any>} exprs
   */
  selectRaw(exprs) {
    const list = Array.isArray(exprs) ? exprs : [exprs];
    this._explicitSelects = list.map((e) => (isSqlFragment(e) ? e : { [RAW_SELECT_BRAND]: true, sql: String(e) }));
    return this;
  }

  /**
   * Explicitly appends trusted raw SQL expressions (or `SqlFragment`s) to the SELECT list.
   * @param {string | any | Array<string | any>} exprs
   */
  addSelectRaw(exprs) {
    const list = Array.isArray(exprs) ? exprs : [exprs];
    for (const e of list) {
      this._addedSelects.push(isSqlFragment(e) ? e : { [RAW_SELECT_BRAND]: true, sql: String(e) });
    }
    return this;
  }

  /**
   * Internal join helper.
   * @param {'LEFT' | 'INNER'} type
   * @param {string} relationPath - e.g. `'o.customer'` or `'customer'`
   * @param {string} alias
   * @param {boolean} andSelect
   * @param {string | null} [condition]
   * @param {Record<string, unknown>} [params]
   */
  _addJoin(type, relationPath, alias, andSelect, condition = null, params = undefined) {
    const safeAlias = assertSafeIdentifier(alias);
    if (this._aliasMap.has(safeAlias)) {
      throw new QueryError(
        `Duplicate QueryBuilder alias "${safeAlias}". Each joined relation must use a unique alias.`
      );
    }
    const parts = String(relationPath).split('.');
    const parentAlias = parts.length === 2 ? parts[0] : this._alias;
    const relationName = parts.length === 2 ? parts[1] : parts[0];

    const parentMeta = this._aliasMap.get(parentAlias);
    if (!parentMeta) {
      throw new QueryError(`Unknown join parent alias "${parentAlias}" in "${relationPath}".`);
    }
    const resolved = parentMeta.resolveRelation(relationName);
    if (!resolved) {
      throw new QueryError(`Unknown relation "${relationName}" on entity "${parentMeta.name}".`);
    }

    const safeParams = params !== undefined ? toSafePlainObject(params) : undefined;
    this._aliasMap.set(safeAlias, resolved.targetMeta);
    this._joins.push({
      type,
      parentAlias,
      relationName,
      alias: safeAlias,
      resolved,
      select: andSelect,
      extraCondition: condition,
      extraParams: safeParams,
    });
    return this;
  }

  leftJoin(relationPath, alias, condition, params) {
    return this._addJoin('LEFT', relationPath, alias, false, condition, params);
  }

  innerJoin(relationPath, alias, condition, params) {
    return this._addJoin('INNER', relationPath, alias, false, condition, params);
  }

  leftJoinAndSelect(relationPath, alias, condition, params) {
    return this._addJoin('LEFT', relationPath, alias, true, condition, params);
  }

  innerJoinAndSelect(relationPath, alias, condition, params) {
    return this._addJoin('INNER', relationPath, alias, true, condition, params);
  }

  /**
   * Replaces WHERE clauses with a new condition.
   * Accepts a string with `:named` params, a structured WhereCondition object, or a `SqlFragment`.
   * @param {any} condition
   * @param {Record<string, unknown>} [params]
   */
  where(condition, params) {
    const safeParams = params !== undefined ? toSafePlainObject(params) : undefined;
    this._wheres = [{ connector: 'AND', condition, params: safeParams }];
    return this;
  }

  /**
   * Appends an AND WHERE condition.
   * @param {any} condition
   * @param {Record<string, unknown>} [params]
   */
  andWhere(condition, params) {
    const safeParams = params !== undefined ? toSafePlainObject(params) : undefined;
    this._wheres.push({ connector: 'AND', condition, params: safeParams });
    return this;
  }

  /**
   * Appends an OR WHERE condition.
   * @param {any} condition
   * @param {Record<string, unknown>} [params]
   */
  orWhere(condition, params) {
    const safeParams = params !== undefined ? toSafePlainObject(params) : undefined;
    this._wheres.push({ connector: 'OR', condition, params: safeParams });
    return this;
  }

  /**
   * Sets ORDER BY clause (replaces previous orderings).
   * @param {string} field
   * @param {'ASC' | 'DESC' | 'asc' | 'desc'} [direction='ASC']
   */
  orderBy(field, direction = 'ASC') {
    const dir = normalizeOrderDirection(direction);
    this._orderBys = [{ field, direction: dir }];
    return this;
  }

  /**
   * Appends an ORDER BY clause.
   * @param {string} field
   * @param {'ASC' | 'DESC' | 'asc' | 'desc'} [direction='ASC']
   */
  addOrderBy(field, direction = 'ASC') {
    const dir = normalizeOrderDirection(direction);
    this._orderBys.push({ field, direction: dir });
    return this;
  }

  /**
   * @param {string} field
   */
  groupBy(field) {
    this._groupBys = [field];
    return this;
  }

  /**
   * @param {string} field
   */
  addGroupBy(field) {
    this._groupBys.push(field);
    return this;
  }

  /**
   * @param {any} condition
   * @param {Record<string, unknown>} [params]
   */
  having(condition, params) {
    const safeParams = params !== undefined ? toSafePlainObject(params) : undefined;
    this._havings.push({ condition, params: safeParams });
    return this;
  }

  /**
   * @param {number} n
   */
  skip(n) {
    const num = Number(n);
    if (!Number.isFinite(num)) {
      throw new RangeError(`skip() requires a finite number (got ${n})`);
    }
    this._skip = Math.max(0, Math.trunc(num));
    return this;
  }

  /**
   * @param {number} n
   */
  offset(n) {
    return this.skip(n);
  }

  /**
   * @param {number} n
   */
  take(n) {
    const num = Number(n);
    if (!Number.isFinite(num)) {
      throw new RangeError(`take() requires a finite number (got ${n})`);
    }
    this._take = Math.max(0, Math.trunc(num));
    return this;
  }

  /**
   * @param {number} n
   */
  limit(n) {
    return this.take(n);
  }

  /**
   * Row locking for transactional reads. `pessimistic_write` => `FOR UPDATE`, `pessimistic_read` =>
   * `FOR SHARE` (MySQL / PostgreSQL; ignored on SQLite). Optional `onLocked`: `'skip_locked'` | `'nowait'`.
   * Run inside `dataSource.transaction()` so the lock is held until commit. Pass `null` to clear.
   * @param {'pessimistic_write' | 'pessimistic_read' | null} mode
   * @param {{ onLocked?: 'skip_locked' | 'nowait' }} [opts]
   */
  setLock(mode, opts = {}) {
    if (mode === null || mode === undefined) {
      this._lock = null;
      return this;
    }
    if (mode !== 'pessimistic_write' && mode !== 'pessimistic_read') {
      throw new RangeError(`setLock() mode must be 'pessimistic_write' or 'pessimistic_read' (got ${mode})`);
    }
    const onLocked = opts?.onLocked;
    if (onLocked !== undefined && onLocked !== 'skip_locked' && onLocked !== 'nowait') {
      throw new RangeError(`setLock() onLocked must be 'skip_locked' or 'nowait' (got ${onLocked})`);
    }
    this._lock = { mode, onLocked };
    return this;
  }

  /**
   * Disables the built-in soft-delete filter for this query.
   */
  withDeleted() {
    this._withDeleted = true;
    return this;
  }

  /**
   * Disables specific automatic scopes (e.g. `unscoped(['tenant'])`) or all scopes (`unscoped()`).
   * @param {boolean | string[]} [scopes=true]
   */
  unscoped(scopes = true) {
    this._unscoped = scopes;
    return this;
  }

  /**
   * @param {string} key
   * @param {unknown} value
   */
  setParameter(key, value) {
    assertSafeKey(key);
    this._parameters[key] = value;
    return this;
  }

  /**
   * @param {Record<string, unknown>} params
   */
  setParameters(params) {
    if (!params || typeof params !== 'object') return this;
    for (const key of Object.keys(params)) {
      assertSafeKey(key);
      this._parameters[key] = params[key];
    }
    return this;
  }

  /**
   * Resolves a field reference like `'o.createdAt'`, `'createdAt'`, a safe select alias, or a parameterized `SqlFragment`.
   * Rejects unsafe characters to prevent SQL injection via ORDER BY / GROUP BY.
   * @param {string | import('./sql-tag.js').SqlFragment} field
   * @param {unknown[]} [outParams]
   * @param {{ idx: number }} [state]
   */
  _resolveFieldRef(field, outParams, state) {
    if (isSqlFragment(field)) {
      const startIndex = state ? state.idx : 1;
      const compiled = compileSql(field, this._dialect, startIndex);
      if (outParams) {
        for (const p of compiled.params) outParams.push(p);
      }
      if (state) {
        state.idx = compiled.nextIndex;
      }
      return compiled.text;
    }
    const trimmed = String(field).trim();
    const parts = trimmed.split('.');
    if (parts.length === 2 && this._aliasMap.has(parts[0])) {
      const meta = this._aliasMap.get(parts[0]);
      const colDef = meta.getColumn(parts[1]);
      const colName = colDef ? colDef.columnName : assertSafeIdentifier(parts[1]);
      return `${this._dialect.quoteIdent(parts[0])}.${this._dialect.quoteIdent(colName)}`;
    }
    const colDef = this._entityMeta.getColumn(trimmed);
    if (colDef) {
      return `${this._dialect.quoteIdent(this._alias)}.${this._dialect.quoteIdent(colDef.columnName)}`;
    }
    return this._dialect.quoteIdent(assertSafeIdentifier(trimmed));
  }

  /**
   * Validate and compile a single entry for `SELECT` (column identifier, safe aggregate,
   * parameterized `SqlFragment`, or explicit `selectRaw`/`addSelectRaw`).
   * Rejects raw SQL injection payloads in plain `select()`/`addSelect()` strings.
   * @param {any} expr
   * @param {boolean} rawMode
   * @param {Set<string>} includedRootCols
   * @param {boolean} skipDuplicates
   * @param {unknown[]} params
   * @param {{ idx: number }} state
   * @returns {string | null}
   */
  _compileSelectEntry(expr, rawMode, includedCols, skipDuplicates, params, state) {
    const d = this._dialect;

    if (isSqlFragment(expr)) {
      const compiled = compileSql(expr, d, state.idx);
      for (const p of compiled.params) params.push(p);
      state.idx = compiled.nextIndex;
      return compiled.text;
    }

    if (expr && typeof expr === 'object' && expr[RAW_SELECT_BRAND]) {
      return String(expr.sql).trim();
    }

    const trimmed = String(expr).trim();
    if (!trimmed) {
      throw new QueryError('Empty expression passed to select() / addSelect().');
    }
    if (/[;\0]|--|\/\*|\*\//.test(trimmed)) {
      throw new QueryError(
        `Unsafe SQL expression in select()/addSelect(): "${trimmed}". Use sql\`...\` or selectRaw() for trusted raw expressions.`
      );
    }

    // 1. Safe aggregate expression: COUNT(*), SUM(alias.col) AS total, COUNT(DISTINCT u.id) AS cnt
    const aggMatch = SAFE_AGGREGATE_SELECT_RE.exec(trimmed);
    if (aggMatch) {
      const fnName = aggMatch[1].toUpperCase();
      const rawArg = aggMatch[2];
      const hasDistinct = Boolean(aggMatch[3]);
      const id1 = aggMatch[4];
      const id2 = aggMatch[5];
      const outAlias = aggMatch[6];

      let compiledArg;
      if (rawArg === '*') {
        compiledArg = '*';
      } else if (id2) {
        assertSafeIdentifier(id1);
        assertSafeIdentifier(id2);
        const meta = this._aliasMap.get(id1);
        const colDef = meta ? meta.getColumn(id2) : null;
        const colName = colDef ? colDef.columnName : id2;
        compiledArg = `${hasDistinct ? 'DISTINCT ' : ''}${d.quoteIdent(id1)}.${d.quoteIdent(colName)}`;
      } else {
        assertSafeIdentifier(id1);
        const colDef = this._entityMeta.getColumn(id1);
        const colRef = colDef
          ? `${d.quoteIdent(this._alias)}.${d.quoteIdent(colDef.columnName)}`
          : d.quoteIdent(id1);
        compiledArg = `${hasDistinct ? 'DISTINCT ' : ''}${colRef}`;
      }
      const baseExpr = `${fnName}(${compiledArg})`;
      return outAlias ? `${baseExpr} AS ${d.quoteIdent(assertSafeIdentifier(outAlias))}` : baseExpr;
    }

    // 2. Column with explicit alias: `u.email AS userEmail` or `email AS userEmail`
    const aliasedMatch = SAFE_ALIASED_COL_RE.exec(trimmed);
    if (aliasedMatch) {
      const id1 = aliasedMatch[1];
      const id2 = aliasedMatch[2];
      const outAlias = assertSafeIdentifier(aliasedMatch[3]);
      if (id2) {
        assertSafeIdentifier(id1);
        assertSafeIdentifier(id2);
        const meta = this._aliasMap.get(id1);
        const colDef = meta ? meta.getColumn(id2) : null;
        const colName = colDef ? colDef.columnName : id2;
        return `${d.quoteIdent(id1)}.${d.quoteIdent(colName)} AS ${d.quoteIdent(outAlias)}`;
      }
      assertSafeIdentifier(id1);
      const colDef = this._entityMeta.getColumn(id1);
      const colRef = colDef
        ? `${d.quoteIdent(this._alias)}.${d.quoteIdent(colDef.columnName)}`
        : d.quoteIdent(id1);
      return `${colRef} AS ${d.quoteIdent(outAlias)}`;
    }

    // 3. Qualified column `alias.prop`
    const parts = trimmed.split('.');
    if (parts.length === 2) {
      const [tblAlias, rawCol] = parts;
      assertSafeIdentifier(tblAlias);
      assertSafeIdentifier(rawCol);
      if (this._aliasMap.has(tblAlias)) {
        const meta = this._aliasMap.get(tblAlias);
        const colDef = meta.getColumn(rawCol);
        const colName = colDef ? colDef.columnName : rawCol;
        const colKey = `${tblAlias}:${colDef ? colDef.propertyName : colName}`;
        if (skipDuplicates && includedCols.has(colKey)) {
          return null;
        }
        const outAlias = rawMode
          ? tblAlias === this._alias
            ? colName
            : `${tblAlias}_${colName}`
          : `${tblAlias}__${colName}`;
        includedCols.add(colKey);
        return `${d.quoteIdent(tblAlias)}.${d.quoteIdent(colName)} AS ${d.quoteIdent(outAlias)}`;
      }
      return `${d.quoteIdent(tblAlias)}.${d.quoteIdent(rawCol)}`;
    }

    // 4. Unqualified root entity column or plain SQL identifier
    const safeIdent = assertSafeIdentifier(trimmed);
    const colDef = this._entityMeta.getColumn(safeIdent);
    if (colDef) {
      const colKey = `${this._alias}:${colDef.propertyName}`;
      if (skipDuplicates && includedCols.has(colKey)) {
        return null;
      }
      const outAlias = rawMode ? colDef.columnName : `${this._alias}__${colDef.columnName}`;
      includedCols.add(colKey);
      return `${d.quoteIdent(this._alias)}.${d.quoteIdent(colDef.columnName)} AS ${d.quoteIdent(outAlias)}`;
    }
    return d.quoteIdent(safeIdent);
  }

  /**
   * Builds SELECT columns list and alias prefix map for entity hydration.
   * @param {boolean} rawMode
   * @param {unknown[]} params
   * @param {{ idx: number }} state
   * @param {{ requireRootPk?: boolean }} [extraOpts]
   * @returns {{ selectParts: string[], internalRootPkProps: Set<string> }}
   */
  _buildSelectList(rawMode, params, state, extraOpts = {}) {
    const d = this._dialect;
    /** @type {string[]} */
    const selectParts = [];
    /** @type {Set<string>} */
    const includedCols = new Set();
    /** @type {Set<string>} */
    const internalRootPkProps = new Set();
    /** @type {Map<string, Set<string>>} */
    const internalJoinedPkProps = new Map();

    if (this._explicitSelects) {
      for (const expr of this._explicitSelects) {
        const part = this._compileSelectEntry(expr, rawMode, includedCols, false, params, state);
        if (part) selectParts.push(part);
      }
    } else {
      // Default selectable columns of root entity
      for (const colDef of this._entityMeta.getColumns()) {
        if (colDef.select === false) continue;
        const outAlias = rawMode ? colDef.columnName : `${this._alias}__${colDef.columnName}`;
        selectParts.push(
          `${d.quoteIdent(this._alias)}.${d.quoteIdent(colDef.columnName)} AS ${d.quoteIdent(outAlias)}`
        );
        includedCols.add(`${this._alias}:${colDef.propertyName}`);
      }
    }

    // Add columns for every `*JoinAndSelect` join (tracked in includedCols so addSelect deduplicates cleanly)
    let hasSelectedJoins = false;
    for (const join of this._joins) {
      if (!join.select) continue;
      hasSelectedJoins = true;
      const targetMeta = join.resolved.targetMeta;
      for (const colDef of targetMeta.getColumns()) {
        if (colDef.select === false) continue;
        const colKey = `${join.alias}:${colDef.propertyName}`;
        if (includedCols.has(colKey)) continue;
        const outAlias = rawMode ? `${join.alias}_${colDef.columnName}` : `${join.alias}__${colDef.columnName}`;
        selectParts.push(
          `${d.quoteIdent(join.alias)}.${d.quoteIdent(colDef.columnName)} AS ${d.quoteIdent(outAlias)}`
        );
        includedCols.add(colKey);
      }
    }

    // Add any explicit `addSelect(...)` columns (e.g. `select(false)` passwordHash on root or joined alias!)
    for (const expr of this._addedSelects) {
      const part = this._compileSelectEntry(expr, rawMode, includedCols, true, params, state);
      if (part) selectParts.push(part);
    }

    // When hydrating joined relations, non-selected to-many joins, or two-phase paginated rows and
    // root or joined PK columns were omitted (either by explicit `.select()` or by `.select(false)`
    // hidden PKs), fetch them internally for deduplication & ordering, then strip them before returning.
    const hasToManyJoin = this._joins.some(
      (j) => j.resolved.kind === 'oneToMany' || j.resolved.kind === 'manyToMany'
    );
    if (!rawMode && (hasSelectedJoins || hasToManyJoin || extraOpts.requireRootPk)) {
      for (const pkCol of this._entityMeta.getPrimaryColumns()) {
        const colKey = `${this._alias}:${pkCol.propertyName}`;
        if (includedCols.has(colKey)) continue;
        const outAlias = `${this._alias}__${pkCol.columnName}`;
        selectParts.push(
          `${d.quoteIdent(this._alias)}.${d.quoteIdent(pkCol.columnName)} AS ${d.quoteIdent(outAlias)}`
        );
        includedCols.add(colKey);
        internalRootPkProps.add(pkCol.propertyName);
      }
      if (hasSelectedJoins) {
        for (const join of this._joins) {
          if (!join.select) continue;
          const targetMeta = join.resolved.targetMeta;
          for (const pkCol of targetMeta.getPrimaryColumns()) {
            const colKey = `${join.alias}:${pkCol.propertyName}`;
            if (includedCols.has(colKey)) continue;
            const outAlias = `${join.alias}__${pkCol.columnName}`;
            selectParts.push(
              `${d.quoteIdent(join.alias)}.${d.quoteIdent(pkCol.columnName)} AS ${d.quoteIdent(outAlias)}`
            );
            includedCols.add(colKey);
            let set = internalJoinedPkProps.get(join.alias);
            if (!set) {
              set = new Set();
              internalJoinedPkProps.set(join.alias, set);
            }
            set.add(pkCol.propertyName);
          }
        }
      }
    }

    return { selectParts, internalRootPkProps, internalJoinedPkProps };
  }

  /**
   * Compiles a list of WHERE clauses (supporting strings, `SqlFragment`, structured `WhereCondition`,
   * `Brackets`, and nested callback functions `(subQb) => ...`).
   * @param {Array<{ connector: 'AND' | 'OR', condition: any, params?: Record<string, unknown> }>} items
   * @param {unknown[]} params
   * @param {{ idx: number }} state
   * @param {Record<string, unknown>} baseParameters
   * @param {boolean} rejectUndefinedWhere
   * @returns {string}
   */
  _compileWhereItems(items, params, state, baseParameters, rejectUndefinedWhere) {
    const d = this._dialect;
    let combined = '';
    for (const item of items) {
      let part = '';
      if (typeof item.condition === 'string') {
        const merged = { ...baseParameters, ...(item.params || {}) };
        part = translateExpression(item.condition, this._aliasMap, merged, d, params, state);
      } else if (isSqlFragment(item.condition)) {
        const compiled = compileSql(item.condition, d, state.idx);
        part = compiled.text;
        for (const p of compiled.params) params.push(p);
        state.idx = compiled.nextIndex;
      } else if (isBrackets(item.condition) || typeof item.condition === 'function') {
        const factory = isBrackets(item.condition) ? item.condition.whereFactory : item.condition;
        /** @type {Array<{ connector: 'AND' | 'OR', condition: any, params?: Record<string, unknown> }>} */
        const subWheres = [];
        /** @type {Record<string, unknown>} */
        const subParams = { ...baseParameters, ...(item.params || {}) };
        const subQb = {
          where(cond, p) {
            const safeP = p !== undefined ? toSafePlainObject(p) : undefined;
            subWheres.length = 0;
            subWheres.push({ connector: 'AND', condition: cond, params: safeP });
            return subQb;
          },
          andWhere(cond, p) {
            const safeP = p !== undefined ? toSafePlainObject(p) : undefined;
            subWheres.push({ connector: 'AND', condition: cond, params: safeP });
            return subQb;
          },
          orWhere(cond, p) {
            const safeP = p !== undefined ? toSafePlainObject(p) : undefined;
            subWheres.push({ connector: 'OR', condition: cond, params: safeP });
            return subQb;
          },
          setParameter(k, v) {
            assertSafeKey(k);
            subParams[k] = v;
            return subQb;
          },
          setParameters(p) {
            if (!p || typeof p !== 'object') return subQb;
            for (const k of Object.keys(p)) {
              assertSafeKey(k);
              subParams[k] = p[k];
            }
            return subQb;
          },
        };
        factory(subQb);
        part = this._compileWhereItems(subWheres, params, state, subParams, rejectUndefinedWhere);
      } else if (item.condition && typeof item.condition === 'object') {
        const compiled = compileWhere(item.condition, this._entityMeta, d, {
          alias: this._alias,
          startIndex: state.idx,
          rejectUndefined: rejectUndefinedWhere,
        });
        part = compiled.sql;
        for (const p of compiled.params) params.push(p);
        state.idx = compiled.nextIndex;
      } else {
        throw new QueryError(
          'Invalid QueryBuilder where() condition: expected string, object, SqlFragment, Brackets, or callback function.'
        );
      }
      if (!part || !part.trim()) continue;
      if (!combined) {
        combined = `(${part})`;
      } else {
        combined = `(${combined} ${item.connector} (${part}))`;
      }
    }
    return combined;
  }

  /**
   * Builds JOIN, WHERE, GROUP BY, HAVING, ORDER BY, LIMIT/OFFSET SQL fragments.
   * @param {{
   *   countOnly?: boolean,
   *   rawMode?: boolean,
   *   takeOverride?: number | null,
   *   pkPageOnly?: boolean,
   *   pkFilter?: unknown[][],
   *   rejectUndefinedWhere?: boolean,
   * }} [opts]
   */
  _buildSql(opts = {}) {
    const d = this._dialect;
    /** @type {unknown[]} */
    const params = [];
    const state = { idx: 1 };
    const scopeOpts = { withDeleted: this._withDeleted, unscoped: this._unscoped };

    // Compile SELECT list first so any SqlFragment parameters keep exact lexical order ($1, $2, ...)
    const selectBuilt =
      opts.countOnly || opts.pkPageOnly
        ? { selectParts: [], internalRootPkProps: new Set(), internalJoinedPkProps: new Map() }
        : this._buildSelectList(Boolean(opts.rawMode), params, state, {
            requireRootPk: Array.isArray(opts.pkFilter) && opts.pkFilter.length > 0,
          });
    const selectCols = selectBuilt.selectParts;
    const internalRootPkProps = selectBuilt.internalRootPkProps;
    const internalJoinedPkProps = selectBuilt.internalJoinedPkProps;

    // FROM
    const fromClause = `FROM ${quoteTableName(d, this._entityMeta.table, this._entityMeta.schema)} AS ${d.quoteIdent(this._alias)}`;

    // JOINs
    /** @type {string[]} */
    const joinClauses = [];
    let jtCounter = 0;

    for (const join of this._joins) {
      const r = join.resolved;
      const targetTable = quoteTableName(d, r.targetMeta.table, r.targetMeta.schema);
      const targetAlias = d.quoteIdent(join.alias);
      const parentAlias = d.quoteIdent(join.parentAlias);

      // Collect soft-delete/tenant scopes for joined table to include in ON clause (safe for LEFT JOIN)
      const joinedScopeEntries = collectScopeWhereEntries(
        this._dataSource.scopes,
        r.targetMeta,
        scopeOpts
      );
      /** @type {string[]} */
      const extraOnParts = [];
      for (const sc of joinedScopeEntries) {
        const compiled = compileWhere(sc.condition, r.targetMeta, d, {
          alias: join.alias,
          startIndex: state.idx,
        });
        if (!compiled.sql) {
          if (sc.failClosed) {
            throw new ScopeError(
              sc.scopeName,
              `Scope "${sc.scopeName}" failed closed: compiled to empty SQL predicate for joined entity "${r.targetMeta.name}".`
            );
          }
          continue;
        }
        extraOnParts.push(`(${compiled.sql})`);
        for (const p of compiled.params) params.push(p);
        state.idx = compiled.nextIndex;
      }
      if (join.extraCondition) {
        if (isSqlFragment(join.extraCondition)) {
          const compiled = compileSql(join.extraCondition, d, state.idx);
          if (compiled.text.trim()) {
            extraOnParts.push(`(${compiled.text})`);
            for (const p of compiled.params) params.push(p);
            state.idx = compiled.nextIndex;
          }
        } else {
          const merged = { ...this._parameters, ...(join.extraParams || {}) };
          const translated = translateExpression(join.extraCondition, this._aliasMap, merged, d, params, state);
          if (translated.trim()) {
            extraOnParts.push(`(${translated})`);
          }
        }
      }

      if (r.kind === 'manyToOne' || (r.kind === 'oneToOne' && r.isOwning)) {
        const onParts = [
          `${parentAlias}.${d.quoteIdent(r.fkCol.columnName)} = ${targetAlias}.${d.quoteIdent(r.targetPk.columnName)}`,
          ...extraOnParts,
        ];
        joinClauses.push(`${join.type} JOIN ${targetTable} AS ${targetAlias} ON ${onParts.join(' AND ')}`);
      } else if (r.kind === 'oneToMany' || (r.kind === 'oneToOne' && !r.isOwning)) {
        const onParts = [
          `${targetAlias}.${d.quoteIdent(r.inverseFkCol.columnName)} = ${parentAlias}.${d.quoteIdent(r.sourcePk.columnName)}`,
          ...extraOnParts,
        ];
        joinClauses.push(`${join.type} JOIN ${targetTable} AS ${targetAlias} ON ${onParts.join(' AND ')}`);
      } else if (r.kind === 'manyToMany') {
        do {
          jtCounter += 1;
        } while (this._aliasMap.has(`__jt_${jtCounter}`));
        const jtAlias = d.quoteIdent(`__jt_${jtCounter}`);
        const jtTable = quoteTableName(d, r.joinTableName, r.joinTableSchema);
        joinClauses.push(
          `${join.type} JOIN ${jtTable} AS ${jtAlias} ON ${jtAlias}.${d.quoteIdent(r.joinColumn)} = ${parentAlias}.${d.quoteIdent(r.sourcePk.columnName)}`
        );
        const onParts = [
          `${targetAlias}.${d.quoteIdent(r.targetPk.columnName)} = ${jtAlias}.${d.quoteIdent(r.inverseJoinColumn)}`,
          ...extraOnParts,
        ];
        joinClauses.push(`${join.type} JOIN ${targetTable} AS ${targetAlias} ON ${onParts.join(' AND ')}`);
      }
    }

    // Automatic scopes on root entity
    const scopeEntries = collectScopeWhereEntries(this._dataSource.scopes, this._entityMeta, scopeOpts);
    /** @type {string[]} */
    const scopeSqlParts = [];
    for (const sc of scopeEntries) {
      const compiled = compileWhere(sc.condition, this._entityMeta, d, {
        alias: this._alias,
        startIndex: state.idx,
      });
      if (!compiled.sql) {
        if (sc.failClosed) {
          throw new ScopeError(
            sc.scopeName,
            `Scope "${sc.scopeName}" failed closed: compiled to empty SQL predicate for entity "${this._entityMeta.name}".`
          );
        }
        continue;
      }
      scopeSqlParts.push(`(${compiled.sql})`);
      for (const p of compiled.params) params.push(p);
      state.idx = compiled.nextIndex;
    }

    // User WHERE clauses
    const userWhereSql = this._compileWhereItems(
      this._wheres,
      params,
      state,
      this._parameters,
      Boolean(opts.rejectUndefinedWhere)
    );
    const hasUserWhere = Boolean(userWhereSql);

    const allWhereParts = [...scopeSqlParts];
    if (userWhereSql) allWhereParts.push(userWhereSql);
    if (Array.isArray(opts.pkFilter) && opts.pkFilter.length > 0) {
      const pkCols = this._entityMeta.getPrimaryColumns();
      if (pkCols.length === 1) {
        const pkCol = pkCols[0];
        const phs = opts.pkFilter.map((tuple) => {
          params.push(serializeColumnValue(pkCol, tuple[0], d));
          return d.placeholder(state.idx++);
        });
        allWhereParts.push(
          `${d.quoteIdent(this._alias)}.${d.quoteIdent(pkCol.columnName)} IN (${phs.join(', ')})`
        );
      } else if (pkCols.length > 1) {
        const orParts = opts.pkFilter.map((tuple) => {
          const andParts = pkCols.map((pkCol, i) => {
            params.push(serializeColumnValue(pkCol, tuple[i], d));
            return `${d.quoteIdent(this._alias)}.${d.quoteIdent(pkCol.columnName)} = ${d.placeholder(state.idx++)}`;
          });
          return `(${andParts.join(' AND ')})`;
        });
        allWhereParts.push(`(${orParts.join(' OR ')})`);
      }
    }
    const whereClause = allWhereParts.length > 0 ? `WHERE ${allWhereParts.join(' AND ')}` : '';

    const groupClause =
      this._groupBys.length > 0
        ? `GROUP BY ${this._groupBys.map((f) => this._resolveFieldRef(f, params, state)).join(', ')}`
        : '';

    let havingClause = '';
    if (this._havings.length > 0) {
      const hParts = this._havings
        .map((h) => {
          let part = '';
          if (typeof h.condition === 'string') {
            const merged = { ...this._parameters, ...(h.params || {}) };
            part = translateExpression(h.condition, this._aliasMap, merged, d, params, state);
          } else if (isSqlFragment(h.condition)) {
            const compiled = compileSql(h.condition, d, state.idx);
            for (const p of compiled.params) params.push(p);
            state.idx = compiled.nextIndex;
            part = compiled.text;
          }
          return part.trim() ? `(${part})` : '';
        })
        .filter(Boolean);
      if (hParts.length > 0) {
        havingClause = `HAVING ${hParts.join(' AND ')}`;
      }
    }

    if (opts.countOnly) {
      if (this._groupBys.length > 0 || this._havings.length > 0) {
        const innerSql = ['SELECT 1', fromClause, ...joinClauses, whereClause, groupClause, havingClause]
          .filter(Boolean)
          .join(' ');
        const sql = `SELECT COUNT(*) AS ${d.quoteIdent('cnt')} FROM (${innerSql}) AS ${d.quoteIdent('__cnt_sub')}`;
        return { sql, params };
      }
      const pkCols = this._entityMeta.getPrimaryColumns();
      if (this._joins.length > 0 && pkCols.length > 1) {
        const pkList = pkCols
          .map((pk) => `${d.quoteIdent(this._alias)}.${d.quoteIdent(pk.columnName)}`)
          .join(', ');
        const innerSql = [`SELECT DISTINCT ${pkList}`, fromClause, ...joinClauses, whereClause]
          .filter(Boolean)
          .join(' ');
        const sql = `SELECT COUNT(*) AS ${d.quoteIdent('cnt')} FROM (${innerSql}) AS ${d.quoteIdent('__cnt_sub')}`;
        return { sql, params };
      }
      const countExpr =
        this._joins.length > 0 && pkCols.length === 1
          ? `COUNT(DISTINCT ${d.quoteIdent(this._alias)}.${d.quoteIdent(pkCols[0].columnName)})`
          : 'COUNT(*)';
      const sql = [`SELECT ${countExpr} AS ${d.quoteIdent('cnt')}`, fromClause, ...joinClauses, whereClause]
        .filter(Boolean)
        .join(' ');
      return { sql, params };
    }

    if (opts.pkPageOnly) {
      const pkCols = this._entityMeta.getPrimaryColumns();
      const pkSelectList = pkCols
        .map((pk, i) => `${d.quoteIdent(this._alias)}.${d.quoteIdent(pk.columnName)} AS ${d.quoteIdent(`__pk_${i}`)}`)
        .join(', ');
      /** @type {string[]} */
      const groupByExprs = pkCols.map((pk) => `${d.quoteIdent(this._alias)}.${d.quoteIdent(pk.columnName)}`);
      const groupBySet = new Set(groupByExprs);

      /** @type {Set<string>} */
      const toOneAliases = new Set([this._alias]);
      for (const join of this._joins) {
        if (
          toOneAliases.has(join.parentAlias) &&
          (join.resolved.kind === 'manyToOne' || join.resolved.kind === 'oneToOne')
        ) {
          toOneAliases.add(join.alias);
        }
      }

      let pkOrderClause = '';
      if (this._orderBys.length > 0) {
        const orderExprs = this._orderBys.map((o) => {
          const expr = this._resolveFieldRef(o.field, params, state);
          let isToOneField = false;
          if (typeof o.field === 'string') {
            if (!o.field.includes('.')) {
              isToOneField = true;
            } else {
              const aliasPart = o.field.split('.')[0];
              if (toOneAliases.has(aliasPart)) isToOneField = true;
            }
          }
          if (isToOneField) {
            if (!groupBySet.has(expr)) {
              groupBySet.add(expr);
              groupByExprs.push(expr);
            }
            return `${expr} ${o.direction}`;
          }
          const aggFn = o.direction === 'DESC' ? 'MAX' : 'MIN';
          return `${aggFn}(${expr}) ${o.direction}`;
        });
        pkOrderClause = `ORDER BY ${orderExprs.join(', ')}`;
      }

      const effectiveTake = opts.takeOverride !== undefined ? opts.takeOverride : this._take;
      const pkLimitClause = d.limitOffset(effectiveTake, this._skip);
      const sql = [
        `SELECT ${pkSelectList}`,
        fromClause,
        ...joinClauses,
        whereClause,
        `GROUP BY ${groupByExprs.join(', ')}`,
        pkOrderClause,
        pkLimitClause,
      ]
        .filter(Boolean)
        .join(' ');
      return { sql, params, hasToManyJoin: true };
    }

    const selectClause = `SELECT ${selectCols.join(', ')}`;

    const orderClause =
      this._orderBys.length > 0
        ? `ORDER BY ${this._orderBys.map((o) => `${this._resolveFieldRef(o.field, params, state)} ${o.direction}`).join(', ')}`
        : '';

    const hasToManyJoin = this._joins.some(
      (j) => j.resolved.kind === 'oneToMany' || j.resolved.kind === 'manyToMany'
    );

    const effectiveTake = opts.takeOverride !== undefined ? opts.takeOverride : this._take;

    // If there are no to-many joins (or in rawMode), apply SQL LIMIT/OFFSET directly;
    // with to-many joins in entity mode, two-phase pagination applies LIMIT/OFFSET in phase 1!
    const limitClause =
      opts.rawMode || (!hasToManyJoin && !opts.pkFilter) ? d.limitOffset(effectiveTake, this._skip) : '';

    const sql = [
      selectClause,
      fromClause,
      ...joinClauses,
      whereClause,
      groupClause,
      havingClause,
      orderClause,
      limitClause,
      this._lock && d.lockClause ? d.lockClause(this._lock.mode, this._lock.onLocked) : '',
    ]
      .filter(Boolean)
      .join(' ');

    return { sql, params, hasToManyJoin, hasUserWhere, internalRootPkProps, internalJoinedPkProps };
  }

  /**
   * Returns the generated SQL and bound parameters (useful for debugging & tests).
   */
  getSqlAndParameters() {
    const { sql, params } = this._buildSql({ rawMode: false });
    return { sql, params };
  }

  /**
   * Executes the query and returns raw database rows without entity hydration.
   */
  async getRawMany() {
    const { sql, params } = this._buildSql({ rawMode: true });
    const res = await this._manager._execQuery(sql, params, {
      entity: this._entityMeta.name,
      operation: 'queryBuilder.getRawMany',
    });
    return res.rows;
  }

  /**
   * Executes the query and returns the first raw row or null.
   */
  async getRawOne() {
    const effectiveTake = this._take !== null ? Math.min(this._take, 1) : 1;
    const { sql, params } = this._buildSql({ rawMode: true, takeOverride: effectiveTake });
    const res = await this._manager._execQuery(sql, params, {
      entity: this._entityMeta.name,
      operation: 'queryBuilder.getRawOne',
    });
    return res.rows[0] ?? null;
  }

  /**
   * Hydrates raw joined rows into deduplicated root entities with nested joined relations.
   * @param {Record<string, unknown>[]} rawRows
   * @param {boolean} hasToManyJoin
   * @param {number | null | undefined} [takeOverride]
   * @param {Set<string> | null} [decodedJsonFields]
   * @param {{ skipPaginationSlice?: boolean, pkOrderMap?: Map<string, number> }} [hydrateOpts]
   */
  async _hydrateJoinedRows(
    rawRows,
    hasToManyJoin,
    takeOverride,
    decodedJsonFields = null,
    hydrateOpts = {}
  ) {
    const rootPrefix = `${this._alias}__`;
    /** @type {Map<unknown, any>} */
    const rootMap = new Map();
    /** @type {WeakMap<object, Map<string, Map<string, any>>>} */
    const childSeen = new WeakMap();
    /** @type {WeakMap<object, Array<{ meta: any, entity: any }>>} */
    const rootJoinedEntities = new WeakMap();

    const selectedJoins = this._joins.filter((j) => j.select);

    for (let rowIndex = 0; rowIndex < rawRows.length; rowIndex += 1) {
      const row = rawRows[rowIndex];
      const rootPkInfo = extractRowPkKey(this._entityMeta, row, rootPrefix);
      // If PK columns were not selected (e.g. `.select(['u.email'])`), keep every row distinct instead of collapsing!
      const rootKey = rootPkInfo.present && !rootPkInfo.nullPk ? rootPkInfo.key : Symbol(rowIndex);
      let root = rootMap.get(rootKey);
      if (!root) {
        root = hydrateEntityRow(this._entityMeta, row, rootPrefix, {
          allowAllNull: true,
          decodedJsonFields,
        });
        // Initialize joined relation slots
        for (const join of selectedJoins) {
          const isMany = join.resolved.kind === 'oneToMany' || join.resolved.kind === 'manyToMany';
          if (join.parentAlias === this._alias) {
            root[join.relationName] = isMany ? [] : null;
          }
        }
        rootMap.set(rootKey, root);
        rootJoinedEntities.set(root, []);
      }

      const joinedForRoot = rootJoinedEntities.get(root);

      // Hydrate joined entities for this row
      /** @type {Map<string, any>} */
      const aliasObjects = new Map([[this._alias, root]]);

      for (const join of selectedJoins) {
        const parentObj = aliasObjects.get(join.parentAlias);
        if (!parentObj) continue;
        const targetMeta = join.resolved.targetMeta;
        const joinPrefix = `${join.alias}__`;
        const childPkInfo = extractRowPkKey(targetMeta, row, joinPrefix);
        if (!childPkInfo.present || childPkInfo.nullPk || childPkInfo.key === null) continue;
        const childKey = childPkInfo.key;

        const isMany = join.resolved.kind === 'oneToMany' || join.resolved.kind === 'manyToMany';
        if (isMany) {
          if (!Array.isArray(parentObj[join.relationName])) {
            parentObj[join.relationName] = [];
          }
          let byAlias = childSeen.get(parentObj);
          if (!byAlias) {
            byAlias = new Map();
            childSeen.set(parentObj, byAlias);
          }
          let seenMap = byAlias.get(join.alias);
          if (!seenMap) {
            seenMap = new Map();
            byAlias.set(join.alias, seenMap);
          }
          let childObj = seenMap.get(childKey);
          if (!childObj) {
            childObj = hydrateEntityRow(targetMeta, row, joinPrefix, { decodedJsonFields });
            if (childObj) {
              // Initialize nested relation slots for downstream joins rooted at this alias
              for (const subJoin of selectedJoins) {
                if (subJoin.parentAlias === join.alias) {
                  const subIsMany = subJoin.resolved.kind === 'oneToMany' || subJoin.resolved.kind === 'manyToMany';
                  childObj[subJoin.relationName] = subIsMany ? [] : null;
                }
              }
              seenMap.set(childKey, childObj);
              parentObj[join.relationName].push(childObj);
              joinedForRoot?.push({ meta: targetMeta, entity: childObj, alias: join.alias });
            }
          }
          if (childObj) {
            aliasObjects.set(join.alias, childObj);
          }
        } else {
          if (!parentObj[join.relationName]) {
            const childObj = hydrateEntityRow(targetMeta, row, joinPrefix, { decodedJsonFields });
            if (childObj) {
              for (const subJoin of selectedJoins) {
                if (subJoin.parentAlias === join.alias) {
                  const subIsMany = subJoin.resolved.kind === 'oneToMany' || subJoin.resolved.kind === 'manyToMany';
                  childObj[subJoin.relationName] = subIsMany ? [] : null;
                }
              }
              parentObj[join.relationName] = childObj;
              joinedForRoot?.push({ meta: targetMeta, entity: childObj, alias: join.alias });
            }
          }
          if (parentObj[join.relationName]) {
            aliasObjects.set(join.alias, parentObj[join.relationName]);
          }
        }
      }
    }

    let entities = Array.from(rootMap.values());
    if (hydrateOpts.pkOrderMap && hydrateOpts.pkOrderMap.size > 0) {
      const orderMap = hydrateOpts.pkOrderMap;
      entities.sort((a, b) => {
        const ka = extractEntityPkKey(this._entityMeta, a);
        const kb = extractEntityPkKey(this._entityMeta, b);
        const ia = orderMap.has(ka) ? /** @type {number} */ (orderMap.get(ka)) : Number.MAX_SAFE_INTEGER;
        const ib = orderMap.has(kb) ? /** @type {number} */ (orderMap.get(kb)) : Number.MAX_SAFE_INTEGER;
        return ia - ib;
      });
    }
    const effectiveTake = takeOverride !== undefined ? takeOverride : this._take;
    if (!hydrateOpts.skipPaginationSlice && hasToManyJoin && (this._skip !== null || effectiveTake !== null)) {
      const start = this._skip ?? 0;
      const end = effectiveTake !== null ? start + effectiveTake : undefined;
      entities = entities.slice(start, end);
    }

    // Strip any root/joined PK columns fetched internally solely for join deduplication / pagination ordering
    if (hydrateOpts.internalRootPkProps && hydrateOpts.internalRootPkProps.size > 0) {
      for (const ent of entities) {
        for (const prop of hydrateOpts.internalRootPkProps) {
          delete ent[prop];
        }
      }
    }
    if (hydrateOpts.internalJoinedPkProps && hydrateOpts.internalJoinedPkProps.size > 0) {
      for (const ent of entities) {
        const joinedList = rootJoinedEntities.get(ent);
        if (!joinedList) continue;
        for (const item of joinedList) {
          const stripProps = hydrateOpts.internalJoinedPkProps.get(item.alias);
          if (!stripProps) continue;
          for (const prop of stripProps) {
            delete item.entity[prop];
          }
        }
      }
    }

    // Trigger afterLoad subscribers on joined entities and root entities
    for (const ent of entities) {
      const joinedList = rootJoinedEntities.get(ent);
      if (joinedList) {
        for (const item of joinedList) {
          await this._dataSource._emitSubscriber('afterLoad', item.meta, item.entity, this._manager);
        }
      }
      await this._dataSource._emitSubscriber('afterLoad', this._entityMeta, ent, this._manager);
    }
    return entities;
  }

  /**
   * Checks whether two-phase PK pagination should be used for a to-many joined query.
   * @param {number | null} effectiveTake
   * @returns {boolean}
   */
  _shouldUseTwoPhasePagination(effectiveTake) {
    const hasToManyJoin = this._joins.some(
      (j) => j.resolved.kind === 'oneToMany' || j.resolved.kind === 'manyToMany'
    );
    return (
      hasToManyJoin &&
      (this._skip !== null || effectiveTake !== null) &&
      this._entityMeta.getPrimaryColumns().length > 0 &&
      this._groupBys.length === 0 &&
      this._havings.length === 0
    );
  }

  /**
   * Executes two-phase pagination for to-many joins:
   * Phase 1 fetches only the paginated page of distinct root PKs using SQL LIMIT/OFFSET.
   * Phase 2 fetches joined rows solely for those root PKs, preserving Phase 1 ordering.
   * @param {number | null} effectiveTake
   * @param {string} operation
   */
  async _executePaginatedToMany(effectiveTake, operation) {
    if (effectiveTake !== null && effectiveTake <= 0) {
      return [];
    }
    const pkCols = this._entityMeta.getPrimaryColumns();
    const phase1 = this._buildSql({ rawMode: false, pkPageOnly: true, takeOverride: effectiveTake });
    const pkRes = await this._manager._execQuery(phase1.sql, phase1.params, {
      entity: this._entityMeta.name,
      operation: `${operation}.pageIds`,
    });
    if (pkRes.rows.length === 0) {
      return [];
    }

    /** @type {unknown[][]} */
    const pkTuples = [];
    /** @type {Map<string, number>} */
    const pkOrderMap = new Map();
    for (let i = 0; i < pkRes.rows.length; i += 1) {
      const row = pkRes.rows[i];
      const tuple = pkCols.map((pkCol, idx) => hydrateColumnValue(pkCol, row[`__pk_${idx}`]));
      const parts = tuple.map((v) => serializePkPart(v));
      const key = parts.length === 1 ? parts[0] : parts.join('\u001f');
      if (!pkOrderMap.has(key)) {
        pkOrderMap.set(key, pkTuples.length);
        pkTuples.push(tuple);
      }
    }

    const chunkSize = pkCols.length > 1 ? Math.max(1, Math.floor(400 / pkCols.length)) : 400;
    /** @type {Record<string, unknown>[]} */
    const allRows = [];
    /** @type {Set<string> | null} */
    let decodedJsonFields = null;
    /** @type {Set<string> | undefined} */
    let internalRootPkProps;
    /** @type {Map<string, Set<string>> | undefined} */
    let internalJoinedPkProps;

    for (let start = 0; start < pkTuples.length; start += chunkSize) {
      const chunk = pkTuples.slice(start, start + chunkSize);
      const phase2 = this._buildSql({ rawMode: false, pkFilter: chunk });
      if (!internalRootPkProps) internalRootPkProps = phase2.internalRootPkProps;
      if (!internalJoinedPkProps) internalJoinedPkProps = phase2.internalJoinedPkProps;
      const res = await this._manager._execQuery(phase2.sql, phase2.params, {
        entity: this._entityMeta.name,
        operation,
      });
      if (!decodedJsonFields) {
        decodedJsonFields = extractDecodedJsonFields(res.fields);
      }
      for (const r of res.rows) {
        allRows.push(r);
      }
    }

    return this._hydrateJoinedRows(allRows, true, effectiveTake, decodedJsonFields, {
      skipPaginationSlice: true,
      pkOrderMap,
      internalRootPkProps,
      internalJoinedPkProps,
    });
  }

  /**
   * Executes the query and returns hydrated entities.
   */
  async getMany() {
    if (this._shouldUseTwoPhasePagination(this._take)) {
      return this._executePaginatedToMany(this._take, 'queryBuilder.getMany');
    }
    const { sql, params, hasToManyJoin, internalRootPkProps, internalJoinedPkProps } = this._buildSql({ rawMode: false });
    const res = await this._manager._execQuery(sql, params, {
      entity: this._entityMeta.name,
      operation: 'queryBuilder.getMany',
    });
    return this._hydrateJoinedRows(
      res.rows,
      Boolean(hasToManyJoin),
      undefined,
      extractDecodedJsonFields(res.fields),
      { internalRootPkProps, internalJoinedPkProps }
    );
  }

  /**
   * Executes the query and returns the first hydrated entity or `null`.
   */
  async getOne() {
    const effectiveTake = this._take !== null ? Math.min(this._take, 1) : 1;
    if (this._shouldUseTwoPhasePagination(effectiveTake)) {
      const items = await this._executePaginatedToMany(effectiveTake, 'queryBuilder.getOne');
      return items[0] ?? null;
    }
    const { sql, params, hasToManyJoin, internalRootPkProps, internalJoinedPkProps } = this._buildSql({
      rawMode: false,
      takeOverride: effectiveTake,
    });
    const res = await this._manager._execQuery(sql, params, {
      entity: this._entityMeta.name,
      operation: 'queryBuilder.getOne',
    });
    const items = await this._hydrateJoinedRows(
      res.rows,
      Boolean(hasToManyJoin),
      effectiveTake,
      extractDecodedJsonFields(res.fields),
      { internalRootPkProps, internalJoinedPkProps }
    );
    return items[0] ?? null;
  }

  /**
   * Executes a COUNT query matching the builder's joins and filters.
   * @returns {Promise<number>}
   */
  async getCount() {
    const { sql, params } = this._buildSql({ countOnly: true });
    const res = await this._manager._execQuery(sql, params, {
      entity: this._entityMeta.name,
      operation: 'queryBuilder.getCount',
    });
    return Number(res.rows[0]?.cnt ?? 0);
  }

  /**
   * Executes both `getMany()` and `getCount()` returning `[entities, totalCount]`.
   * @returns {Promise<[any[], number]>}
   */
  async getManyAndCount() {
    const items = await this.getMany();
    const total = await this.getCount();
    return [items, total];
  }
}

const WRITE_PK_CHUNK = 500;

/**
 * Write side of the QueryBuilder (`insert` / `update` / `delete`), created by
 * `qb.insert()`, `qb.update()` and `qb.delete()`.
 *
 * UPDATE and DELETE resolve the matching primary keys with the builder's own SELECT machinery
 * (aliases, `:named` parameters, joins, scopes and soft-delete filtering all apply), then run the
 * write through the repository inside a transaction. That keeps hooks, version and `updatedAt`
 * columns and tenant scopes identical to `repo.update()` / `repo.delete()` on every dialect.
 */
export class WriteQueryBuilder {
  /**
   * @param {QueryBuilder} qb
   * @param {'insert' | 'update' | 'delete'} kind
   */
  constructor(qb, kind) {
    if (!qb._repository) {
      throw new QueryError('Write query builders must be created from a repository: use repo.createQueryBuilder().');
    }
    this._qb = qb;
    this._kind = kind;
    /** @type {Record<string, unknown> | null} */
    this._set = null;
    /** @type {Array<Record<string, unknown>> | null} */
    this._values = null;
    this._single = false;
  }

  /**
   * Column values for an UPDATE (entity property names).
   * @param {Record<string, unknown>} values
   */
  set(values) {
    this._assertKind('update', 'set');
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      throw new QueryError('update().set(values) expects an object of property values.');
    }
    const safeValues = toSafePlainObject(values);
    this._set = { ...(this._set || {}), ...safeValues };
    return this;
  }

  /**
   * Row or rows for an INSERT (entity property names).
   * @param {Record<string, unknown> | Array<Record<string, unknown>>} rows
   */
  values(rows) {
    this._assertKind('insert', 'values');
    this._single = !Array.isArray(rows);
    const list = Array.isArray(rows) ? rows : [rows];
    if (list.some((row) => !row || typeof row !== 'object' || Array.isArray(row))) {
      throw new QueryError('insert().values(rows) expects an object or an array of objects.');
    }
    this._values = list;
    return this;
  }

  /** @param {any} condition @param {Record<string, unknown>} [params] */
  where(condition, params) {
    this._assertFilterable('where');
    this._qb.where(condition, params);
    return this;
  }

  /** @param {any} condition @param {Record<string, unknown>} [params] */
  andWhere(condition, params) {
    this._assertFilterable('andWhere');
    this._qb.andWhere(condition, params);
    return this;
  }

  /** @param {any} condition @param {Record<string, unknown>} [params] */
  orWhere(condition, params) {
    this._assertFilterable('orWhere');
    this._qb.orWhere(condition, params);
    return this;
  }

  /** @param {string} key @param {unknown} value */
  setParameter(key, value) {
    this._qb.setParameter(key, value);
    return this;
  }

  /** @param {Record<string, unknown>} params */
  setParameters(params) {
    this._qb.setParameters(params);
    return this;
  }

  /** Disables built-in soft-delete filtering for this write query. */
  withDeleted() {
    this._qb.withDeleted();
    return this;
  }

  /**
   * Disables specific automatic scopes (e.g. `unscoped(['tenant'])`) or all scopes (`unscoped()`).
   * @param {boolean | string[]} [scopes=true]
   */
  unscoped(scopes = true) {
    this._qb.unscoped(scopes);
    return this;
  }

  /**
   * @param {string} kind
   * @param {string} method
   */
  _assertKind(kind, method) {
    if (this._kind !== kind) {
      throw new QueryError(`${method}() is only available on ${kind}() query builders.`);
    }
  }

  /** @param {string} method */
  _assertFilterable(method) {
    if (this._kind === 'insert') {
      throw new QueryError(`${method}() is not available on insert() query builders.`);
    }
  }

  /**
   * Run the statement.
   * @returns {Promise<{ affected: number, identifiers?: Array<Record<string, unknown>>, entities?: any[] }>}
   */
  async execute() {
    const qb = this._qb;
    const repo = qb._repository;
    const meta = qb._entityMeta;
    const pkCols = meta.getPrimaryColumns();
    const pkOf = (entity) => Object.fromEntries(pkCols.map((c) => [c.propertyName, entity[c.propertyName]]));
    /** @type {Record<string, any>} */
    const scopeOpts = {};
    if (qb._withDeleted) scopeOpts.withDeleted = true;
    if (qb._unscoped) scopeOpts.unscoped = qb._unscoped;

    if (this._kind === 'insert') {
      if (!this._values || this._values.length === 0) {
        throw new QueryError('insert() needs .values(rows) before .execute().');
      }
      const inserted = await repo.insert(this._values, scopeOpts);
      const entities = Array.isArray(inserted) ? inserted : [inserted];
      return { affected: entities.length, identifiers: entities.map(pkOf), entities };
    }

    if (this._kind === 'update' && (!this._set || Object.keys(this._set).length === 0)) {
      throw new QueryError('update() needs .set(values) before .execute().');
    }
    if (qb._wheres.length === 0) {
      // Fail closed: a forgotten WHERE must not rewrite or empty a table.
      throw new QueryError(
        `${this._kind}() query builders require a WHERE clause; use .where('1 = 1') to target every row on purpose.`
      );
    }
    // Fail closed if WHERE compiled to an empty predicate (e.g. `{}`, `{ id: undefined }`, `''`, `'   '`, `or()`, `sql.empty`)
    const prebuilt = qb._buildSql({ rawMode: false, rejectUndefinedWhere: true });
    if (!prebuilt.hasUserWhere) {
      throw new QueryError(
        `${this._kind}() query builders require a non-empty WHERE clause; use .where('1 = 1') to target every row on purpose.`
      );
    }
    if (pkCols.length === 0) {
      throw new QueryError(`Entity "${meta.name}" has no primary key; ${this._kind}() query builders need one.`);
    }

    return qb._manager.transaction(async () => {
      const prevSelects = qb._explicitSelects;
      let matches;
      try {
        matches = await qb
          .select(pkCols.map((c) => `${qb._alias}.${c.propertyName}`))
          .getMany();
      } finally {
        qb._explicitSelects = prevSelects;
      }
      if (matches.length === 0) return { affected: 0 };

      const scalarPk =
        pkCols.length === 1 &&
        matches.every((m) => ['string', 'number', 'bigint'].includes(typeof m[pkCols[0].propertyName]));
      const keys = scalarPk ? matches.map((m) => m[pkCols[0].propertyName]) : matches.map(pkOf);

      let affected = 0;
      for (let i = 0; i < keys.length; i += WRITE_PK_CHUNK) {
        const chunk = keys.slice(i, i + WRITE_PK_CHUNK);
        const res =
          this._kind === 'update'
            ? await repo.update(chunk, this._set, scopeOpts)
            : await repo.delete(chunk, scopeOpts);
        affected += Number(res?.affected ?? 0);
      }
      return { affected };
    });
  }
}
